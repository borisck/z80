// Two-pass assembler for the Z80 step-through debugger (PLAN M2, substep 2).
//
// Builds on tokens.ts (substep 1), which is purely lexical; everything
// semantic lives here: statement grouping, label collection, expression
// evaluation, directives and instruction encoding. Instruction encodings
// follow the standard Z80 map (the same one src/cpu/*.ts executes); substep 3
// extracts the encoding knowledge into a shared opcode-table.ts for the
// disassembler, so keep encodeInstr()'s case order stable.
//
// Pipeline:
//   tokenize() → groupStatements() → parse operands once (phase A)
//   pass 1: define labels at their PC and lay out every statement. Lengths
//           are value-independent, so forward references only produce
//           placeholder bytes here; ORG/DS/EQU operands must resolve at
//           their own line.
//   pass 2: re-evaluate expressions against the completed symbol table and
//           emit bytes at the addresses pass 1 computed.
//
// Output: { bytes, origin, errors, labels, lineMap }. Errors carry 1-based line/col
// for the #asm-out pane. When errors is non-empty the byte output is
// best-effort (unencodable statements leave zero holes) and callers should
// not load it into the CPU.
//
// Syntax / simplifications (documented per PLAN convention):
// - One statement per line; a line may start with one or more `label:` tokens.
// - Directives: ORG, DB, DW, DL (define long: 4-byte little-endian constants),
//   DS [count[, fill]], EQU (`name EQU expr`). ORG/DS/EQU operands must be
//   resolvable at their own line; instruction operands may reference later
//   labels. DL semantics were agreed for this substep (PLAN leaves them open).
// - Expressions: integer arithmetic with + - * / ( ) and unary -, over
//   numbers (0x/0b/decimal) and label symbols. No $ literals, no strings,
//   no bit operators.
// - Labels are case-sensitive; mnemonics/directives/registers are not.
// - Operands: registers (A B C D E H L, pairs, IX/IY/SP/PC), memory in
//   parentheses ((HL) (BC) (DE) (C) (SP) (nn) (IX+d) (IY+d)), and immediate
//   expressions. Condition suffixes on JP/CALL/RET/JR join by position
//   (`jp z, target`). JR/DJNZ take a target *address*; the displacement is
//   computed and range-checked against it.
// - ORG gaps are zero-filled; ORG may not move backward. The symbol table
//   (EQU values included) is returned as `labels` for the disassembler (M3).
// - I and R are not tokenizer registers; `ld i,a` / `ld a,r` are recognized
//   from bare identifiers I/R in operand position (a label named I or R
//   would shadow them).

import { Token, tokenize } from './tokens';

/** One assembler diagnostic; line/col are 1-based for UI display. */
export interface AsmError { line: number; col: number; message: string; }

export interface AssembleOptions {
  /** Starting address when the source has no leading ORG. Default 0x8000. */
  origin?: number;
}

export interface AssembleResult {
  /** Program bytes; bytes[i] lives at origin + i. Zero holes appear where a
   *  statement failed to encode or an ORG gap was skipped. */
  bytes: number[];
  /** Address of bytes[0]. */
  origin: number;
  /** Diagnostics with source positions; empty means the output is loadable. */
  errors: AsmError[];
  /** Labels and EQU symbols → addresses/values (for the disassembler, M3). */
  labels: Map<string, number>;
  /** Statement-start address → 1-based source line, for statements that own
   *  at least one byte (instructions, DB/DW/DL, DS). Built in pass 1 from
   *  addrAt/lenAt/s.line; keys are unique (two byte-owning statements can
   *  never share a start address). Label-only lines, EQU/ORG, broken lines
   *  and operand-parse failures own no bytes and get no key. Built even when
   *  errors exist — a failed assemble never loads, so the map stays partial. */
  lineMap: Map<number, number>;
}

export const DEFAULT_ORIGIN = 0x8000;

// ---- expressions ------------------------------------------------------------

/** Parsed expression tree (numbers, label symbols, + - * / unary, parens). */
export type Ast =
  | { kind: 'num'; value: number; line: number; col: number }
  | { kind: 'sym'; name: string; line: number; col: number }
  | { kind: 'neg'; operand: Ast; line: number; col: number }
  | { kind: 'bin'; op: '+' | '-' | '*' | '/'; left: Ast; right: Ast; line: number; col: number };

type PushErr = (line: number, col: number, message: string) => void;

/** Mutable cursor over a token slice while parsing one expression. */
interface Cur { toks: Token[]; i: number; }

function pFactor(c: Cur): Ast | null {
  const t = c.toks[c.i];
  if (!t) return null;
  if (t.kind === 'number') {
    c.i++;
    return { kind: 'num', value: t.value ?? 0, line: t.line, col: t.col };
  }
  if (t.kind === 'identifier' || t.kind === 'label') {
    c.i++;
    return { kind: 'sym', name: t.text, line: t.line, col: t.col };
  }
  if (t.kind === 'punct' && t.text === '-') {
    c.i++;
    const operand = pFactor(c);
    return operand ? { kind: 'neg', operand, line: t.line, col: t.col } : null;
  }
  if (t.kind === 'punct' && t.text === '(') {
    c.i++;
    const inner = pExpr(c);
    const close = c.toks[c.i];
    if (!inner || !close || close.kind !== 'punct' || close.text !== ')') return null;
    c.i++;
    return inner;
  }
  return null;
}

function pTerm(c: Cur): Ast | null {
  let left = pFactor(c);
  if (!left) return null;
  for (;;) {
    const t = c.toks[c.i];
    if (t && t.kind === 'punct' && (t.text === '*' || t.text === '/')) {
      c.i++;
      const right = pFactor(c);
      if (!right) return null;
      left = { kind: 'bin', op: t.text === '*' ? '*' : '/', left, right, line: t.line, col: t.col };
    } else return left;
  }
}

function pExpr(c: Cur): Ast | null {
  let left = pTerm(c);
  if (!left) return null;
  for (;;) {
    const t = c.toks[c.i];
    if (t && t.kind === 'punct' && (t.text === '+' || t.text === '-')) {
      c.i++;
      const right = pTerm(c);
      if (!right) return null;
      left = { kind: 'bin', op: t.text === '+' ? '+' : '-', left, right, line: t.line, col: t.col };
    } else return left;
  }
}

/**
 * Parse tokens[from..to) as one expression. Returns null on failure (caller
 * reports at the offending token); `end` receives the index after the last
 * consumed token, equal to `to` when parsing succeeded.
 */
function parseExprRange(toks: Token[], from: number, to: number): { ast: Ast | null; end: number } {
  const c: Cur = { toks: toks.slice(from, to), i: 0 };
  const ast = pExpr(c);
  return { ast: ast && c.i === c.toks.length ? ast : null, end: from + c.i };
}

/**
 * Evaluate an expression against the symbol table. `strict` (pass 2) reports
 * undefined labels and division by zero; pass 1 stays quiet and yields null
 * so encoders can emit placeholder bytes without changing instruction length.
 */
function evalAst(ast: Ast, labels: Map<string, number>, strict: boolean, err: PushErr): number | null {
  switch (ast.kind) {
    case 'num': return ast.value;
    case 'sym': {
      const v = labels.get(ast.name);
      if (v === undefined) {
        if (strict) err(ast.line, ast.col, `undefined label '${ast.name}'`);
        return null;
      }
      return v;
    }
    case 'neg': {
      const v = evalAst(ast.operand, labels, strict, err);
      return v === null ? null : -v;
    }
    case 'bin': {
      const l = evalAst(ast.left, labels, strict, err);
      const r = evalAst(ast.right, labels, strict, err);
      if (l === null || r === null) return null;
      switch (ast.op) {
        case '+': return l + r;
        case '-': return l - r;
        case '*': return l * r;
        default:
          if (r === 0) {
            if (strict) err(ast.right.line, ast.right.col, 'division by zero');
            return null;
          }
          return Math.trunc(l / r);
      }
    }
  }
}

// ---- statements -------------------------------------------------------------

/** Condition suffixes accepted after JP/CALL/RET/JR → [cc code, parity bit]. */
const CONDITIONS: Record<string, readonly [number, number]> = {
  NZ: [0, 0], Z: [1, 0], NC: [2, 0], C: [3, 0],
  PO: [0, 1], PE: [1, 1], P: [2, 1], M: [3, 1],
};

const COND_MNEMONICS = new Set(['JP', 'CALL', 'RET', 'JR']);

/** One source line after grouping: optional labels + one instruction/directive. */
interface RawStmt {
  line: number;
  labels: string[];
  nameTok: Token | null;
  /** Condition suffix token, when one was joined to the mnemonic. */
  condTok: Token | null;
  /** Operand tokens (commas included); split further by parseOperands. */
  opToks: Token[];
  broken: boolean; // grouping failed; skip in both passes
}

/**
 * Split the token stream into lines and classify each line's tokens. Tokenizer
 * 'error' tokens are reported here and dropped. A line may start with one or
 * more `label:` tokens; the first non-label token must be a mnemonic,
 * directive or (for drift tolerance) a bare identifier.
 */
function groupStatements(tokens: Token[], err: PushErr): RawStmt[] {
  for (const t of tokens) {
    if (t.kind === 'error') err(t.line, t.col, `unexpected character '${t.text}'`);
  }
  const clean = tokens.filter((t) => t.kind !== 'error');

  const stmts: RawStmt[] = [];
  let i = 0;
  while (i < clean.length) {
    const line = clean[i]!.line;
    const lineToks: Token[] = [];
    while (i < clean.length && clean[i]!.line === line) lineToks.push(clean[i++]!);

    const stmt: RawStmt = { line, labels: [], nameTok: null, condTok: null, opToks: [], broken: false };
    let j = 0;
    while (j < lineToks.length && lineToks[j]!.kind === 'label') {
      stmt.labels.push(lineToks[j]!.text);
      j++;
      // The tokenizer emits the ':' after a label as separate punctuation.
      const c = lineToks[j];
      if (c && c.kind === 'punct' && c.text === ':') j++;
    }
    const head = lineToks[j];
    if (!head) {
      stmts.push(stmt); // label-only line: defines symbols, emits nothing
      continue;
    }
    // `name EQU expr`: the symbol name precedes the EQU directive without a
    // colon, so promote a leading identifier to a label when EQU follows.
    const after = lineToks[j + 1];
    if (head.kind === 'identifier' && after && after.kind === 'directive' &&
        after.text.toUpperCase() === 'EQU') {
      stmt.labels.push(head.text);
      stmt.nameTok = after;
      j += 2;
    } else if (head.kind !== 'mnemonic' && head.kind !== 'directive' && head.kind !== 'identifier') {
      err(head.line, head.col, `expected an instruction or directive, got '${head.text}'`);
      stmt.broken = true;
      stmts.push(stmt);
      continue;
    } else {
      stmt.nameTok = head;
      j++;
    }

    // Join a condition suffix to the mnemonic by position: `jp z, target`.
    // Single-letter conditions like `c` tokenize as registers, so accept
    // both kinds; anything that is not a condition name stays an operand.
    if (COND_MNEMONICS.has(head.text.toUpperCase())) {
      const o = lineToks[j];
      if (o && (o.kind === 'identifier' || o.kind === 'register') &&
          CONDITIONS[o.text.toUpperCase()]) {
        stmt.condTok = o;
        j++;
        // The comma that follows the condition belongs to the condition
        // syntax, not to the first operand: `jp z, target` → ops [target].
        const c = lineToks[j];
        if (c && c.kind === 'punct' && c.text === ',') j++;
      }
    }

    stmt.opToks = lineToks.slice(j);
    stmts.push(stmt);
  }
  return stmts;
}

// ---- operands (phase A) ------------------------------------------------------

/** One parsed operand: register, memory (parenthesized), immediate, condition. */
export type Operand =
  | { kind: 'reg'; upper: string; alt: boolean; tok: Token }
  | { kind: 'mem'; base: 'HL' | 'BC' | 'DE' | 'C' | 'SP' | 'IX' | 'IY' | 'NN'; disp?: Ast; tok: Token }
  | { kind: 'imm'; ast: Ast; tok: Token }
  | { kind: 'cc'; name: string; tok: Token };

/** Split operand tokens on top-level commas (expressions contain no commas). */
function splitOperands(toks: Token[]): Token[][] {
  const parts: Token[][] = [];
  let start = 0;
  for (let i = 0; i < toks.length; i++) {
    const t = toks[i]!;
    if (t.kind === 'punct' && t.text === ',') {
      parts.push(toks.slice(start, i));
      start = i + 1;
    }
  }
  parts.push(toks.slice(start));
  return parts;
}

const MEM_BASES = new Set(['HL', 'BC', 'DE', 'C', 'SP']);

/** Parse one comma-separated operand chunk; null on error (reported here). */
function parseOperandPart(part: Token[], at: Token, err: PushErr): Operand | null {
  if (part.length === 0) {
    err(at.line, at.col, 'empty operand');
    return null;
  }
  const head = part[0]!;

  // Plain register operand.
  if (part.length === 1 && head.kind === 'register') {
    const upper = head.text.toUpperCase();
    return { kind: 'reg', upper, alt: upper.endsWith("'"), tok: head };
  }

  // Parenthesized memory operand: (HL) (BC) (DE) (C) (SP) (nn) (IX+d) (IY+d).
  if (head.kind === 'punct' && head.text === '(') {
    let depth = 0, close = -1;
    for (let i = 0; i < part.length; i++) {
      const t = part[i]!;
      if (t.kind === 'punct' && t.text === '(') depth++;
      else if (t.kind === 'punct' && t.text === ')') {
        depth--;
        if (depth === 0) { close = i; break; }
      }
    }
    if (close < 0) {
      err(head.line, head.col, 'unbalanced parenthesis in memory operand');
      return null;
    }
    if (close !== part.length - 1) {
      // Tokens follow the ')' — this is an expression like `(3+4)*2`, not a
      // memory operand; fall through to the expression parser below.
      const { ast } = parseExprRange(part, 0, part.length);
      if (!ast) {
        err(head.line, head.col, 'malformed expression operand');
        return null;
      }
      return { kind: 'imm', ast, tok: head };
    }
    const inner = part.slice(1, close);
    if (inner.length === 0) {
      err(head.line, head.col, 'empty memory operand');
      return null;
    }
    const first = inner[0]!;
    if (first.kind === 'register') {
      const up = first.text.toUpperCase();
      if (up === 'IX' || up === 'IY') {
        if (inner.length === 1) return { kind: 'mem', base: up, tok: head }; // (IX) == (IX+0)
        const sign = inner[1];
        if (!sign || sign.kind !== 'punct' || (sign.text !== '+' && sign.text !== '-')) {
          err(sign ? sign.line : head.line, sign ? sign.col : head.col, `expected + or - after ${up}`);
          return null;
        }
        const { ast, end } = parseExprRange(inner, 2, inner.length);
        if (!ast) {
          err(inner[2]!.line, inner[2]!.col, 'malformed displacement expression');
          return null;
        }
        void end;
        const disp = sign.text === '-' ? { kind: 'neg' as const, operand: ast, line: sign.line, col: sign.col } : ast;
        return { kind: 'mem', base: up, disp, tok: head };
      }
      if (inner.length === 1 && MEM_BASES.has(up)) return { kind: 'mem', base: up as 'HL', tok: head };
      err(first.line, first.col, `invalid memory base '${first.text}'`);
      return null;
    }
    // General (expr) — an absolute address, e.g. (buffer+2).
    const { ast } = parseExprRange(inner, 0, inner.length);
    if (!ast) {
      err(inner[0]!.line, inner[0]!.col, 'malformed expression in memory operand');
      return null;
    }
    return { kind: 'mem', base: 'NN', disp: ast, tok: head };
  }

  // Immediate expression.
  const { ast } = parseExprRange(part, 0, part.length);
  if (!ast) {
    err(head.line, head.col, 'malformed expression operand');
    return null;
  }
  return { kind: 'imm', ast, tok: head };
}

/**
 * Parse a statement's operands. The condition token (if any) is prepended by
 * the caller as a 'cc' operand. Returns null when any chunk failed (errors
 * already reported) so both passes can skip the statement.
 */
function parseOperands(stmt: RawStmt, err: PushErr): Operand[] | null {
  const ops: Operand[] = [];
  if (stmt.condTok) {
    ops.push({ kind: 'cc', name: stmt.condTok.text.toUpperCase(), tok: stmt.condTok });
  }
  if (stmt.opToks.length === 0) return ops;
  for (const part of splitOperands(stmt.opToks)) {
    const op = parseOperandPart(part, stmt.nameTok ?? stmt.opToks[0]!, err);
    if (!op) return null;
    ops.push(op);
  }
  return ops;
}

// ---- encoding tables ---------------------------------------------------------

/** 8-bit register codes; F is deliberately absent (never an LD operand). */
const REG8: Record<string, number> = { B: 0, C: 1, D: 2, E: 3, H: 4, L: 5, A: 7 };
/** 16-bit pair selectors (BC/DE/HL/SP) as used across the opcode map. */
const PAIR: Record<string, number> = { BC: 0, DE: 1, HL: 2, SP: 3 };
/** ALU function codes shared by the A,r and A,n groups. */
const ALU_FN: Record<string, number> = { ADD: 0, ADC: 1, SUB: 2, SBC: 3, AND: 4, XOR: 5, OR: 6, CP: 7 };
/**
 * CB shift/rotate groups (opcode >> 3): 0 RLC, 1 RRC, 2 RL, 3 RR, 4 SLA,
 * 5 SRA, 6 SLL, 7 SRL. Note rows 0x30-0x37 are the undocumented SLL
 * ("shift left logical", bit 0 ← 1); 0x38-0x3F is SRL.
 */
const CB_SHIFT: Record<string, number> = { RLC: 0, RRC: 1, RL: 2, RR: 3, SLA: 4, SRA: 5, SLL: 6, SRL: 7 };

/** Single-byte instructions that take no operands. */
const SOLO: Record<string, number> = {
  NOP: 0x00, RLCA: 0x07, RRCA: 0x0f, RLA: 0x17, RRA: 0x1f,
  DAA: 0x27, CPL: 0x2f, SCF: 0x37, CCF: 0x3f, HALT: 0x76,
  DI: 0xf3, EI: 0xfb, EXX: 0xd9,
};

/** ED-prefixed instructions that take no operands (block moves, NEG, ...). */
const ED_SOLO: Record<string, number> = {
  NEG: 0x44, RETN: 0x45, RETI: 0x4d, RLD: 0x67, RRD: 0x6f,
  LDI: 0xa0, LDD: 0xa8, LDIR: 0xb0, LDDR: 0xb8,
  CPI: 0xa1, CPD: 0xa9, CPIR: 0xb1, CPDR: 0xb9,
  INI: 0xa2, IND: 0xaa, INIR: 0xb2, INDR: 0xba,
  OUTI: 0xa3, OUTD: 0xab, OTIR: 0xb3, OTDR: 0xbb,
};

/** Per-pass encoding context. Pass 1: lenient values, structural errors only.
 *  Pass 2: strict values, value errors only (structure already validated). */
interface EncCtx {
  labels: Map<string, number>;
  pass: 1 | 2;
  err: PushErr;
}

/** Register operand → 8-bit code (0-7, 6 = (HL)); F/alt/non-reg → undefined. */
function reg8Of(o: Operand | undefined): number | undefined {
  return o && o.kind === 'reg' && !o.alt ? REG8[o.upper] : undefined;
}

/** Register operand → pair selector (BC/DE/HL/SP); else undefined. */
function pairOf(o: Operand | undefined): number | undefined {
  return o && o.kind === 'reg' && !o.alt ? PAIR[o.upper] : undefined;
}

/** Register operand → index prefix byte, if it names IX or IY. */
function idxPrefixOf(o: Operand | undefined): 0xdd | 0xfd | null {
  if (!o || o.kind !== 'reg' || o.alt) return null;
  if (o.upper === 'IX') return 0xdd;
  if (o.upper === 'IY') return 0xfd;
  return null;
}

/** Immediate → byte value; pass 1 substitutes a placeholder when unresolved. */
function imm8(ast: Ast, ctx: EncCtx): number | null {
  const v = evalAst(ast, ctx.labels, ctx.pass === 2, ctx.err);
  if (v === null) return ctx.pass === 1 ? 0 : null;
  if (v < 0 || v > 0xff) {
    if (ctx.pass === 2) { ctx.err(ast.line, ast.col, `value ${v} out of range for a byte`); return null; }
    return v & 0xff;
  }
  return v;
}

/** Immediate → 16-bit value; pass 1 substitutes a placeholder when unresolved. */
function imm16(ast: Ast, ctx: EncCtx): number | null {
  const v = evalAst(ast, ctx.labels, ctx.pass === 2, ctx.err);
  if (v === null) return ctx.pass === 1 ? 0 : null;
  if (v < 0 || v > 0xffff) {
    if (ctx.pass === 2) { ctx.err(ast.line, ast.col, `value ${v} out of range for a word`); return null; }
    return v & 0xffff;
  }
  return v;
}

function push16(bytes: number[], v: number): void {
  bytes.push(v & 0xff, (v >> 8) & 0xff);
}

/** Immediate → 32-bit value; pass 1 substitutes a placeholder when unresolved. */
function imm32(ast: Ast, ctx: EncCtx): number | null {
  const v = evalAst(ast, ctx.labels, ctx.pass === 2, ctx.err);
  if (v === null) return ctx.pass === 1 ? 0 : null;
  if (v < -0x80000000 || v > 0x7fffffff) {
    if (ctx.pass === 2) { ctx.err(ast.line, ast.col, `value ${v} out of range for a long`); return null; }
    return v >>> 0;
  }
  return v;
}

function push32(bytes: number[], v: number): void {
  bytes.push(v & 0xff, (v >>> 8) & 0xff, (v >>> 16) & 0xff, (v >>> 24) & 0xff);
}

/** Immediate → signed 8-bit displacement byte; pass 1 masks, pass 2 checks. */
function disp8(ast: Ast, ctx: EncCtx): number | null {
  const v = evalAst(ast, ctx.labels, ctx.pass === 2, ctx.err);
  if (v === null) return ctx.pass === 1 ? 0 : null;
  if (v < -128 || v > 127) {
    if (ctx.pass === 2) { ctx.err(ast.line, ast.col, `value ${v} out of range for a signed byte`); return null; }
    return v & 0xff;
  }
  return v & 0xff;
}

/**
 * Compute a JR/DJNZ displacement byte from a target address. `at` is the
 * address of the next instruction. Range-checked in pass 2 only (pass 1 may
 * hold placeholder targets).
 */
function rel8(target: number, at: number, ast: Ast, ctx: EncCtx): number | null {
  const d = target - at;
  if (d < -128 || d > 127) {
    if (ctx.pass === 2) { ctx.err(ast.line, ast.col, `jump target out of range (-128..+127 from 0x${at.toString(16)})`); return null; }
    return d & 0xff;
  }
  return d & 0xff;
}

// ---- instruction encoding ----------------------------------------------------

/** Condition suffix resolved to opcode bits. */
interface Cond { name: string; code: number; parity: number; }

function condOf(tok: Token | null): Cond | null {
  if (!tok) return null;
  const c = CONDITIONS[tok.text.toUpperCase()];
  return c ? { name: tok.text.toUpperCase(), code: c[0], parity: c[1] } : null;
}

/** Index prefix implied by an (IX+d)/(IY+d) memory operand. */
function memIdx(o: Operand): 0xdd | 0xfd | null {
  if (o.kind !== 'mem') return null;
  if (o.base === 'IX') return 0xdd;
  if (o.base === 'IY') return 0xfd;
  return null;
}

/** Signed displacement byte of an (IX+d)/(IY+d) operand; null on failure. */
function idxDisp(o: Extract<Operand, { kind: 'mem' }>, ctx: EncCtx): number | null {
  const ast = o.disp;
  const v = ast ? evalAst(ast, ctx.labels, ctx.pass === 2, ctx.err) : 0;
  if (v === null) return ctx.pass === 1 ? 0 : null;
  if (v < -128 || v > 127) {
    if (ctx.pass === 2) { ctx.err(o.tok.line, o.tok.col, `displacement ${v} out of range for (IX+d)`); return null; }
    return v & 0xff;
  }
  return v & 0xff;
}

function isRegA(o: Operand | undefined): boolean {
  return !!o && o.kind === 'reg' && !o.alt && o.upper === 'A';
}

/**
 * Encode one instruction statement. `head` anchors structural errors; `cond`
 * is a joined condition suffix (already counted in `ops`). Returns null when
 * the statement cannot be encoded — in pass 2 value errors are reported via
 * ctx.err, structural mistakes surface in both passes and are deduped by the
 * caller's err().
 */
function encodeInstr(
  mn: string,
  head: Token,
  cond: Cond | null,
  ops: Operand[],
  pc: number,
  ctx: EncCtx,
): number[] | null {
  const bad = (msg: string, o?: Operand | Token): null => {
    const t: Token = o === undefined ? head : 'tok' in o ? o.tok : o;
    ctx.err(t.line, t.col, msg);
    return null;
  };
  const expect = (n: number): boolean => {
    if (ops.length !== n) {
      ctx.err(head.line, head.col, `${mn} expects ${n} operand${n === 1 ? '' : 's'}, got ${ops.length}`);
      return false;
    }
    return true;
  };
  const needImm = (o: Operand | undefined): Ast | null => {
    if (!o || o.kind !== 'imm') return bad('expected an expression operand', o);
    return o.ast;
  };
  /** Byte immediate from an operand (shape error reported, then value). */
  const immB = (o: Operand | undefined): number | null => {
    const a = needImm(o);
    return a === null ? null : imm8(a, ctx);
  };
  /** Word immediate from an operand. */
  const immW = (o: Operand | undefined): number | null => {
    const a = needImm(o);
    return a === null ? null : imm16(a, ctx);
  };

  // --- no-operand groups ---
  if (Object.prototype.hasOwnProperty.call(SOLO, mn)) {
    return expect(0) ? [SOLO[mn]!] : null;
  }
  if (Object.prototype.hasOwnProperty.call(ED_SOLO, mn)) {
    return expect(0) ? [0xed, ED_SOLO[mn]!] : null;
  }

  // --- IM n ---
  if (mn === 'IM') {
    if (!expect(1)) return null;
    const v = immB(ops[0]);
    if (v === null) return null;
    if (v > 2) return bad('IM takes 0, 1 or 2', ops[0]);
    return [0xed, v === 0 ? 0x46 : v === 1 ? 0x56 : 0x5e];
  }

  // --- EX AF,AF' / EX DE,HL / EX (SP),HL|IX|IY ---
  if (mn === 'EX') {
    if (!expect(2)) return null;
    const [a, b] = ops;
    if (!a || !b) return null;
    const isReg = (o: Operand, up: string): boolean => o.kind === 'reg' && o.upper === up && !o.alt;
    if (isReg(a, 'AF') && b.kind === 'reg' && b.alt && b.upper === "AF'") return [0x08];
    if (isReg(a, 'DE') && isReg(b, 'HL')) return [0xeb];
    if (a.kind === 'mem' && a.base === 'SP' && (isReg(b, 'HL') || isReg(b, 'IX') || isReg(b, 'IY'))) {
      const pre = idxPrefixOf(b);
      return pre === null ? [0xe3] : [pre, 0xe3];
    }
    return bad('unsupported EX form', a);
  }

  // --- LD (the big one) ---
  if (mn === 'LD') {
    if (!expect(2)) return null;
    const [d, s] = ops;
    if (!d || !s) return null;

    // I / R exchange forms (I and R are not tokenizer registers; a label
    // named I or R would shadow them — documented caveat).
    const sym = (o: Operand): string | null =>
      o.kind === 'imm' && o.ast.kind === 'sym' ? o.ast.name.toUpperCase() : null;
    if (isRegA(d) && (sym(s) === 'I' || sym(s) === 'R')) {
      return [0xed, sym(s) === 'I' ? 0x57 : 0x5f];
    }
    if ((sym(d) === 'I' || sym(d) === 'R') && isRegA(s)) {
      return [0xed, sym(d) === 'I' ? 0x47 : 0x4f];
    }

    // LD SP,IX / LD SP,IY / LD SP,HL (before the generic rr,nn form).
    if (d.kind === 'reg' && !d.alt && d.upper === 'SP') {
      const pre = idxPrefixOf(s);
      if (pre !== null) return [pre, 0xf9];
      if (s.kind === 'reg' && !s.alt && s.upper === 'HL') return [0xf9];
    }

    // LD IX,nn / LD IY,nn, LD (nn),IX|IY and LD IX|IY,(nn) — the indexed
    // counterparts of the rr,nn / (nn),rr / rr,(nn) groups (DD/FD 21/22/2a in
    // opcode-table.ts's INDEXED_16BIT; same encodings the CPU executes).
    const dPre = idxPrefixOf(d);
    const sPre = idxPrefixOf(s);
    if (dPre !== null && s.kind === 'imm') {
      const v = immW(s);
      if (v === null) return null;
      const out = [dPre, 0x21];
      push16(out, v);
      return out;
    }
    if (d.kind === 'mem' && d.base === 'NN' && sPre !== null) {
      if (!d.disp) return bad('LD (nn),… needs an address', d);
      const v = imm16(d.disp, ctx);
      if (v === null) return null;
      const out = [sPre, 0x22];
      push16(out, v);
      return out;
    }
    if (s.kind === 'mem' && s.base === 'NN' && dPre !== null) {
      if (!s.disp) return bad('LD …,(nn) needs an address', s);
      const v = imm16(s.disp, ctx);
      if (v === null) return null;
      const out = [dPre, 0x2a];
      push16(out, v);
      return out;
    }

    // LD rr,nn — only when the source is an immediate; `ld hl,(nn)` must
    // fall through to the memory form below.
    const dPair = pairOf(d);
    if (dPair !== undefined && s.kind === 'imm') {
      const v = immW(s);
      if (v === null) return null;
      const out = [0x01 + dPair * 0x10];
      push16(out, v);
      return out;
    }

    // LD (nn),rr and LD (nn),A — address lives in the memory operand.
    if (d.kind === 'mem' && d.base === 'NN') {
      if (!d.disp) return bad('LD (nn),… needs an address', d);
      const v = imm16(d.disp, ctx);
      if (v === null) return null;
      const p = pairOf(s);
      if (p !== undefined) {
        // HL is the odd one out: the canonical form is the shorter main-table
        // 0x22 nn nn (ED 63 is a duplicate of it); BC/DE/SP use ED 43/53/73.
        const out = p === 2 ? [0x22] : [0xed, 0x43 + p * 0x10];
        push16(out, v);
        return out;
      }
      if (isRegA(s)) {
        const out = [0x32];
        push16(out, v);
        return out;
      }
      return bad('LD (nn),… takes HL or A as source', s);
    }
    // LD rr,(nn) and LD A,(nn)
    if (s.kind === 'mem' && s.base === 'NN') {
      if (!s.disp) return bad('LD …,(nn) needs an address', s);
      const v = imm16(s.disp, ctx);
      if (v === null) return null;
      const p = pairOf(d);
      if (p !== undefined) {
        // Same HL exception: canonical LD HL,(nn) is the shorter 0x2a nn nn
        // (ED 6b is a duplicate of it); BC/DE/SP use ED 4b/5b/7b.
        const out = p === 2 ? [0x2a] : [0xed, 0x4b + p * 0x10];
        push16(out, v);
        return out;
      }
      if (isRegA(d)) {
        const out = [0x3a];
        push16(out, v);
        return out;
      }
      return bad('LD …,(nn) takes HL or A as destination', d);
    }

    // LD (BC),A / LD (DE),A and LD A,(BC) / LD A,(DE)
    if (d.kind === 'mem' && (d.base === 'BC' || d.base === 'DE') && isRegA(s)) {
      return [d.base === 'BC' ? 0x02 : 0x12];
    }
    if (isRegA(d) && s.kind === 'mem' && (s.base === 'BC' || s.base === 'DE')) {
      return [s.base === 'BC' ? 0x0a : 0x1a];
    }

    // (IX+d)/(IY+d) memory forms
    const dIdx = memIdx(d);
    const sIdx = memIdx(s);
    if (dIdx !== null && d.kind === 'mem') {
      const disp = idxDisp(d, ctx);
      if (disp === null) return null;
      const r = reg8Of(s);
      if (r !== undefined) return [dIdx, 0x70 | r, disp]; // LD (IX+d),r
      const v = immB(s); // LD (IX+d),n
      if (v === null) return null;
      return [dIdx, 0x36, disp, v];
    }
    if (sIdx !== null && s.kind === 'mem') {
      const disp = idxDisp(s, ctx);
      if (disp === null) return null;
      const r = reg8Of(d);
      if (r !== undefined) return [sIdx, 0x46 | r * 8, disp]; // LD r,(IX+d)
      return bad('LD …,(IX+d) needs a register destination', d);
    }

    // LD r,r' (code 6 = (HL) is handled below via memory operands)
    const dr = reg8Of(d), sr = reg8Of(s);
    if (dr !== undefined && sr !== undefined) return [0x40 | dr * 8 | sr];

    // LD r,n
    if (dr !== undefined && s.kind === 'imm') {
      const v = imm8(s.ast, ctx);
      if (v === null) return null;
      return [0x06 | dr * 8, v];
    }

    // LD (HL),r, LD (HL),n and LD r,(HL)
    if (d.kind === 'mem' && d.base === 'HL') {
      const r = reg8Of(s);
      if (r !== undefined) return [0x70 | r];
      if (s.kind === 'imm') {
        const v = imm8(s.ast, ctx);
        return v === null ? null : [0x36, v];
      }
      return bad('LD (HL),… needs a register or byte source', s);
    }
    if (s.kind === 'mem' && s.base === 'HL') {
      const r = reg8Of(d);
      return r === undefined ? bad('LD …,(HL) needs a register destination', d) : [0x46 | r * 8];
    }

    return bad('unsupported LD form', d);
  }

  // --- INC / DEC r|rr|(mem) ---
  if (mn === 'INC' || mn === 'DEC') {
    if (!expect(1)) return null;
    const o = ops[0];
    if (!o) return null;
    const inc = mn === 'INC';
    const pre = idxPrefixOf(o); // INC IX / DEC IX: prefix, no memory slot
    if (pre !== null) return [pre, inc ? 0x23 : 0x2b];
    const p = pairOf(o);
    if (p !== undefined) return [(inc ? 0x03 : 0x0b) + p * 0x10];
    const r = reg8Of(o);
    // INC r = 0x04+code*8, DEC r = 0x05+code*8 (the rrr field is bits 3-5;
    // 0x0B would collide with the DEC rr group, whose op&7 is 3).
    if (r !== undefined) return [(inc ? 0x04 : 0x05) + r * 8];
    if (o.kind === 'mem' && o.base === 'HL') return [inc ? 0x34 : 0x35];
    if (o.kind === 'mem' && (o.base === 'IX' || o.base === 'IY')) {
      const disp = idxDisp(o, ctx);
      if (disp === null) return null;
      const pre = memIdx(o);
      return pre === null ? null : [pre, inc ? 0x34 : 0x35, disp];
    }
    return bad('unsupported INC/DEC operand', o);
  }

  // --- ADD / ADC / SBC / SUB / AND / XOR / OR / CP ---
  const aluFn = ALU_FN[mn];
  if (aluFn !== undefined) {
    // Two-operand form `add a,r` / `sub c`-style one-operand form (A implied).
    let d: Operand | undefined;
    let s: Operand | undefined;
    if (ops.length === 2) {
      d = ops[0];
      s = ops[1];
      if (!d || !s) return null;
    } else if (ops.length === 1) {
      s = ops[0];
      if (!s) return null;
    } else {
      return bad(`${mn} expects 1 or 2 operands`, ops[0]);
    }
    // ADD HL,rr / ADD IX,rr (prefix) and ADC/SBC HL,rr (ED) — two operands.
    const dPre = d === undefined ? null : idxPrefixOf(d);
    const dHL = d !== undefined && d.kind === 'reg' && !d.alt && d.upper === 'HL';
    if (dPre !== null || dHL) {
      // ADD IX,IX / ADD IY,IY = DD/FD 29: the index registers have no pair
      // selector, so they are special-cased before the pair lookup.
      if (dPre !== null && s !== undefined && s.kind === 'reg' && !s.alt &&
          ((dPre === 0xdd && s.upper === 'IX') || (dPre === 0xfd && s.upper === 'IY'))) {
        if (mn !== 'ADD') return bad('no such ADC/SBC form', d);
        return [dPre, 0x29];
      }
      const p = pairOf(s);
      if (p === undefined) return bad(`${dPre !== null ? 'IX/IY' : 'HL'} pair expected`, s);
      if (dPre !== null) return mn === 'ADD' ? [dPre, 0x09 + p * 0x10] : bad('no such ADC/SBC form', d);
      if (mn === 'ADD') return [0x09 + p * 0x10];
      if (mn === 'ADC') return [0xed, 0x4a + p * 0x10];
      return [0xed, 0x42 + p * 0x10]; // SBC HL,rr
    }
    if (d !== undefined && !isRegA(d)) return bad('ALU operations take A as destination', d);
    if (s.kind === 'reg') {
      const sr = reg8Of(s);
      return sr === undefined ? bad('expected a register source', s) : [0x80 | aluFn * 8 | sr];
    }
    if (s.kind === 'mem' && s.base === 'HL') return [0x86 | aluFn * 8];
    if (s.kind === 'mem' && (s.base === 'IX' || s.base === 'IY')) {
      const disp = idxDisp(s, ctx);
      if (disp === null) return null;
      const pre = memIdx(s);
      return pre === null ? null : [pre, 0x86 | aluFn * 8, disp];
    }
    if (s.kind === 'imm') {
      const v = imm8(s.ast, ctx);
      return v === null ? null : [0xc6 | aluFn * 8, v];
    }
    return bad('unsupported ALU source', s);
  }

  // --- JP [cc,]nn / JP (HL) / JP (IX) / JP (IY) ---
  if (mn === 'JP') {
    if (cond) {
      if (!expect(2)) return null;
      const v = immW(ops[1]);
      if (v === null) return null;
      const out = [0xc2 + cond.parity * 0x20 + cond.code * 8];
      push16(out, v);
      return out;
    }
    if (!expect(1)) return null;
    const o = ops[0];
    if (!o) return null;
    if (o.kind === 'mem' && o.base === 'HL') return [0xe9];
    // JP (IX) / JP (IY) — the index forms of JP (HL). The bare (IX)/(IY)
    // memory spelling and the bare register spelling both encode; a
    // displacement ((IX+d)) is not part of the encoding and falls through to
    // immW's error path.
    const idxPre = o.kind === 'mem' && o.disp === undefined && (o.base === 'IX' || o.base === 'IY')
      ? (o.base === 'IX' ? 0xdd : 0xfd)
      : idxPrefixOf(o);
    if (idxPre !== null) return [idxPre, 0xe9];
    const v = immW(o);
    if (v === null) return null;
    const out = [0xc3];
    push16(out, v);
    return out;
  }

  // --- CALL [cc,]nn ---
  if (mn === 'CALL') {
    if (!expect(cond ? 2 : 1)) return null;
    const v = immW(cond ? ops[1] : ops[0]);
    if (v === null) return null;
    const out = [cond ? 0xc4 + cond.parity * 0x20 + cond.code * 8 : 0xcd];
    push16(out, v);
    return out;
  }

  // --- RET [cc] ---
  if (mn === 'RET') {
    if (!expect(cond ? 1 : 0)) return null;
    return [cond ? 0xc0 + cond.parity * 0x20 + cond.code * 8 : 0xc9];
  }

  // --- JR / DJNZ: target address → displacement from the next instruction ---
  if (mn === 'JR' || mn === 'DJNZ') {
    if (mn === 'JR' && cond?.parity) return bad('JR has no parity conditions', head);
    if (!expect(mn === 'JR' && cond ? 2 : 1)) return null;
    const ast = needImm(cond ? ops[1] : ops[0]);
    if (!ast) return null;
    const target = evalAst(ast, ctx.labels, ctx.pass === 2, ctx.err);
    if (target === null && ctx.pass === 2) return null; // undefined already reported
    const d = rel8(target ?? 0, pc + 2, ast, ctx);
    if (d === null) return null;
    // JR cc = 0x20 + cc*8 (NZ 0x20, Z 0x28, NC 0x30, C 0x38); plain JR 0x18.
    const op = mn === 'DJNZ' ? 0x10 : cond ? 0x20 + cond.code * 8 : 0x18;
    return [op, d];
  }

  // --- PUSH / POP qq|IX|IY ---
  if (mn === 'PUSH' || mn === 'POP') {
    if (!expect(1)) return null;
    const o = ops[0];
    if (!o) return null;
    const pre = idxPrefixOf(o);
    if (pre !== null) return [pre, mn === 'PUSH' ? 0xe5 : 0xe1];
    // AF shares pair code 3 with SP, but SP cannot be pushed/popped.
    if (o.kind === 'reg' && !o.alt && o.upper === 'AF') return [mn === 'PUSH' ? 0xf5 : 0xf1];
    if (o.kind === 'reg' && !o.alt && o.upper === 'SP') {
      return bad('PUSH/POP take BC, DE, HL, AF, IX or IY', o);
    }
    const p = pairOf(o);
    if (p === undefined) return bad('PUSH/POP take BC, DE, HL, AF, IX or IY', o);
    return [(mn === 'PUSH' ? 0xc5 : 0xc1) + p * 0x10];
  }

  // --- RST n ---
  if (mn === 'RST') {
    if (!expect(1)) return null;
    const ast = needImm(ops[0]);
    if (!ast) return null;
    const v = evalAst(ast, ctx.labels, ctx.pass === 2, ctx.err);
    if (v === null) return ctx.pass === 1 ? [0xc7] : null; // pass 1: fixed-length placeholder
    if ((v < 0 || v > 0x38) && ctx.pass === 2) {
      ctx.err(ast.line, ast.col, 'RST target must be 0x00..0x38');
      return null;
    }
    return [0xc7 | (v & 0x38)];
  }

  // --- OUT (n),A / OUT (C),r ---
  if (mn === 'OUT') {
    if (!expect(2)) return null;
    const [d, s] = ops;
    if (!d || !s) return null;
    if (d.kind === 'mem' && d.base === 'NN') {
      if (!isRegA(s)) return bad('OUT (nn) only works with A', s);
      if (!d.disp) return bad('OUT (nn) needs a port address', d);
      const v = imm8(d.disp, ctx);
      return v === null ? null : [0xd3, v];
    }
    if (d.kind === 'mem' && d.base === 'C') {
      const r = reg8Of(s);
      return r === undefined ? bad('OUT (C),r needs a register source', s) : [0xed, 0x41 | r * 8];
    }
    return bad('unsupported OUT form', d);
  }

  // --- IN A,(n) / IN r,(C) ---
  if (mn === 'IN') {
    if (!expect(2)) return null;
    const [d, s] = ops;
    if (!d || !s) return null;
    if (isRegA(d) && s.kind === 'mem' && s.base === 'NN') {
      if (!s.disp) return bad('IN A,(n) needs a port address', s);
      const v = imm8(s.disp, ctx);
      return v === null ? null : [0xdb, v];
    }
    if (s.kind === 'mem' && s.base === 'C') {
      const r = reg8Of(d);
      return r === undefined ? bad('IN r,(C) needs a register destination', d) : [0xed, 0x40 | r * 8];
    }
    return bad('unsupported IN form', d);
  }

  // --- BIT b,r / RES b,r / SET b,r and CB shifts ---
  const isBitOp = mn === 'BIT' || mn === 'RES' || mn === 'SET';
  if (isBitOp || CB_SHIFT[mn] !== undefined) {
    if (!expect(isBitOp ? 2 : 1)) return null;
    let bitV = 0;
    if (isBitOp) {
      const ast = needImm(ops[0]);
      if (!ast) return null;
      const v = evalAst(ast, ctx.labels, ctx.pass === 2, ctx.err);
      if (v === null) {
        if (ctx.pass === 2) return null; // undefined label already reported
        // pass 1: keep bitV = 0 so the instruction length stays correct
      } else if (v < 0 || v > 7) {
        ctx.err(ast.line, ast.col, 'bit index must be 0-7'); // structural: deduped across passes
        bitV = v & 7;
      } else {
        bitV = v;
      }
    }
    const o = isBitOp ? ops[1] : ops[0];
    if (!o) return null;
    if (o.kind === 'mem' && (o.base === 'IX' || o.base === 'IY')) {
      // DD/FD CB d op — the (IX+d)/(IY+d) slot, code 6.
      const disp = idxDisp(o, ctx);
      if (disp === null) return null;
      const pre = memIdx(o);
      if (pre === null) return null;
      const op = isBitOp
        ? (mn === 'BIT' ? 0x40 : mn === 'RES' ? 0x80 : 0xc0) | bitV * 8 | 6
        : CB_SHIFT[mn]! * 8 | 6;
      return [pre, 0xcb, disp, op];
    }
    if (o.kind === 'mem' && o.base === 'HL') {
      // (HL) slot, register code 6.
      const op = isBitOp
        ? (mn === 'BIT' ? 0x40 : mn === 'RES' ? 0x80 : 0xc0) | bitV * 8 | 6
        : CB_SHIFT[mn]! * 8 | 6;
      return [0xcb, op];
    }
    const r = reg8Of(o);
    if (r === undefined) return bad(`${mn} needs a register or (HL) operand`, o);
    const op = isBitOp
      ? (mn === 'BIT' ? 0x40 : mn === 'RES' ? 0x80 : 0xc0) | bitV * 8 | r
      : CB_SHIFT[mn]! * 8 | r;
    return [0xcb, op];
  }

  return bad(`unknown instruction '${mn}'`, ops[0]);
}

// ---- two-pass driver ---------------------------------------------------------

/**
 * Assemble Z80 source text. Two passes share one parsed AST per statement:
 * pass 1 defines labels/EQU symbols and lays out every statement (lengths are
 * value-independent, so forward references only become placeholder bytes),
 * pass 2 re-evaluates expressions against the finished symbol table and
 * writes bytes. Errors are deduped by line:col:message because structural
 * checks run in both passes. See the module header for syntax and its
 * simplifications.
 */
export function assemble(source: string, opts: AssembleOptions = {}): AssembleResult {
  const errors: AsmError[] = [];
  const seen = new Set<string>();
  const err: PushErr = (line, col, message) => {
    const key = `${line}:${col}:${message}`;
    if (!seen.has(key)) {
      seen.add(key);
      errors.push({ line, col, message });
    }
  };

  const stmts = groupStatements(tokenize(source), err);

  // Phase A: parse operands once; statements that fail here are skipped in
  // both passes (their structural errors are already reported).
  const parsed: (Operand[] | null)[] = stmts.map((s) =>
    s.broken || !s.nameTok ? null : parseOperands(s, err));

  // Data directive constants (DB/DW/DL), parsed once alongside operands.
  const datas: (Ast[] | null)[] = stmts.map((s) => {
    if (s.broken || !s.nameTok) return null;
    const mn = s.nameTok.text.toUpperCase();
    if (mn !== 'DB' && mn !== 'DW' && mn !== 'DL') return null;
    if (s.opToks.length === 0) {
      err(s.nameTok.line, s.nameTok.col, `${mn} needs at least one constant`);
      return null;
    }
    const out: Ast[] = [];
    for (const part of splitOperands(s.opToks)) {
      const { ast } = parseExprRange(part, 0, part.length);
      if (!ast) {
        const t = part[0] ?? s.nameTok;
        err(t.line, t.col, `malformed constant expression in ${mn}`);
        return null;
      }
      out.push(ast);
    }
    return out;
  });

  const labels = new Map<string, number>();
  const origin = opts.origin ?? DEFAULT_ORIGIN;

  // Pass 1: define labels/EQU symbols and lay out every statement.
  const addrAt: number[] = [];
  const lenAt: number[] = [];
  let pc = origin;
  for (let i = 0; i < stmts.length; i++) {
    const s = stmts[i]!;
    addrAt.push(pc);
    lenAt.push(0);

    // Labels are defined at the statement's address; label-only lines count,
    // and even broken lines keep their labels (the head token was the issue).
    for (const name of s.labels) {
      if (labels.has(name)) err(s.line, s.nameTok?.col ?? s.line, `duplicate label '${name}'`);
      labels.set(name, pc);
    }
    if (s.broken || !s.nameTok) continue; // broken line or label-only line

    const mn = s.nameTok.text.toUpperCase();

    if (mn === 'EQU') {
      // Value directive: the symbol takes the expression value, not the
      // address, and the expression must resolve at this line.
      const anchor = s.opToks[0] ?? s.nameTok;
      if (s.opToks.length === 0) {
        err(s.nameTok.line, s.nameTok.col, 'EQU expects an expression');
        continue;
      }
      const { ast } = parseExprRange(s.opToks, 0, s.opToks.length);
      if (!ast) {
        err(anchor.line, anchor.col, 'EQU expects an expression');
        continue;
      }
      const v = evalAst(ast, labels, true, err);
      if (v === null) continue; // undefined label already reported
      for (const name of s.labels) labels.set(name, v);
      continue;
    }

    if (mn === 'DB' || mn === 'DW' || mn === 'DL') {
      // Data directives: length depends only on the constant count, so
      // forward references are fine (values are filled in pass 2).
      const consts = datas[i];
      if (!consts) continue;
      lenAt[i] = consts.length * (mn === 'DB' ? 1 : mn === 'DW' ? 2 : 4);
      pc += lenAt[i]!;
      continue;
    }

    const ops = parsed[i];
    if (!ops) continue; // operand parse failed; skip the body

    if (mn === 'ORG') {
      const o0 = ops[0];
      if (ops.length !== 1 || !o0 || o0.kind !== 'imm') {
        err(s.nameTok.line, s.nameTok.col, 'ORG takes one address expression');
        continue;
      }
      const v = evalAst(o0.ast, labels, true, err); // must resolve at this line
      if (v === null) continue;
      if (v < pc) {
        err(s.nameTok.line, s.nameTok.col, 'ORG may not move backward');
        continue;
      }
      pc = v; // forward gap: zero-filled via the flat byte array in pass 2
      continue;
    }

    if (mn === 'DS') {
      // DS count[, fill]: count must resolve here; the fill value is written
      // in pass 2.
      const o0 = ops[0];
      if (ops.length < 1 || ops.length > 2 || !o0 || o0.kind !== 'imm' ||
          (ops.length === 2 && (ops[1]?.kind !== 'imm'))) {
        err(s.nameTok.line, s.nameTok.col, 'DS takes a count and an optional fill byte');
        continue;
      }
      const count = evalAst(o0.ast, labels, true, err);
      if (count === null) continue;
      if (count < 0) {
        err(s.nameTok.line, s.nameTok.col, 'DS count must not be negative');
        continue;
      }
      lenAt[i] = count; // reserves the gap so pass 2's fill lands in range
      pc += count;
      continue;
    }

    const bytes = encodeInstr(mn, s.nameTok, condOf(s.condTok), ops, pc, { labels, pass: 1, err });
    if (bytes) lenAt[i] = bytes.length;
    pc += lenAt[i]!;
  }

  // Line map (M8 substep A): statement-start address → 1-based source line,
  // for every statement that owns at least one byte. Built from pass 1's
  // addrAt/lenAt alongside s.line — equivalent to recording inside the loop,
  // which its many `continue` paths would fragment. Byte-owning statements
  // never share a start address (pc only advances, ORG only moves forward),
  // so the keys are unique. ORG/EQU/label-only/broken/parse-failed lines own
  // no bytes and contribute no key.
  const lineMap = new Map<number, number>();
  for (let i = 0; i < stmts.length; i++) {
    if (lenAt[i]! > 0) lineMap.set(addrAt[i]!, stmts[i]!.line);
  }

  // Flat byte array; zero-fill covers ORG gaps and unencodable holes.
  let maxAddr = origin - 1;
  for (let i = 0; i < stmts.length; i++) {
    maxAddr = Math.max(maxAddr, addrAt[i]! + lenAt[i]! - 1);
  }
  const size = maxAddr - origin + 1;
  const bytes: number[] = size > 0 ? new Array<number>(size).fill(0) : [];
  const put = (addr: number, b: number): void => {
    const idx = addr - origin;
    if (idx >= 0 && idx < bytes.length) bytes[idx] = b & 0xff;
  };

  // Pass 2: strict evaluation, emit bytes at the pass-1 addresses.
  const ctx: EncCtx = { labels, pass: 2, err };
  for (let i = 0; i < stmts.length; i++) {
    const s = stmts[i]!;
    if (s.broken || !s.nameTok) continue;
    const mn = s.nameTok.text.toUpperCase();
    const addr = addrAt[i]!;

    if (mn === 'ORG' || mn === 'EQU') continue; // resolved in pass 1

    if (mn === 'DB' || mn === 'DW' || mn === 'DL') {
      // Best effort: unresolved or out-of-range constants stay as zero holes.
      const consts = datas[i];
      if (!consts) continue;
      let k = 0;
      for (const ast of consts) {
        const v = mn === 'DB' ? imm8(ast, ctx) : mn === 'DW' ? imm16(ast, ctx) : imm32(ast, ctx);
        if (v !== null) {
          const out: number[] = [];
          if (mn === 'DB') out.push(v);
          else if (mn === 'DW') push16(out, v);
          else push32(out, v);
          for (let b = 0; b < out.length; b++) put(addr + k + b, out[b]!);
        }
        k += mn === 'DB' ? 1 : mn === 'DW' ? 2 : 4;
      }
      continue;
    }

    const ops = parsed[i];
    if (!ops) continue;

    if (mn === 'DS') {
      const o0 = ops[0];
      if (!o0 || o0.kind !== 'imm') continue;
      const count = evalAst(o0.ast, labels, true, err);
      if (count === null || count < 0) continue; // reported in pass 1
      let fill = 0;
      const o1 = ops[1];
      if (o1 && o1.kind === 'imm') {
        const f = imm8(o1.ast, ctx);
        if (f === null) continue;
        fill = f;
      }
      for (let k = 0; k < count; k++) put(addr + k, fill);
      continue;
    }

    const out = encodeInstr(mn, s.nameTok, condOf(s.condTok), ops, addr, ctx);
    if (!out) continue; // hole stays zero; the error is already reported
    for (let k = 0; k < out.length; k++) put(addr + k, out[k]!);
  }

  return { bytes, origin, errors, labels, lineMap };
}