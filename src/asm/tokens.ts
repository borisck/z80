// Tokenizer for the Z80 assembler (PLAN M2, substep 1).
//
// Converts assembly source text into a flat token stream. Purely lexical:
// no opcode knowledge lives here (encoding belongs to opcode-table.ts), so
// identifiers are classified only by the fixed vocabularies below plus label
// syntax. Statement boundaries are line-oriented: tokens carry 1-based
// line/col, and assembler.ts groups tokens into statements by line.
//
// Token kinds:
//   label       identifier followed by ':' — defines a symbol (also used for
//               words that collide with registers/mnemonics, e.g. `LD:`)
//   mnemonic    one of the Z80 instruction words (case-insensitive); condition
//               suffixes (Z/NZ/C/NC/PO/PE/P/M) stay 'identifier' — the
//               assembler joins them to the mnemonic by position
//   register    A F B C D E H L, pairs AF..HL (and alternates AF'..HL'),
//               IX IY SP PC
//   directive   ORG DB DW DL DS EQU. Per PLAN.md, DL is a directive keyword;
//               its semantics are defined in assembler.ts (substep 2). DS and
//               EQU are included as standard companions.
//   identifier  bare symbol: forward/backward reference, condition suffix, or
//               an unknown word (the assembler decides)
//   number      decimal, 0x-hex or 0b-binary; `value` holds the numeric value
//   punct       , : ( ) + - * /
//   error       unrecognized character — assembler.ts reports it as an
//               AsmError with the token's line/col
//
// Simplifications (documented per PLAN convention):
// - No string/char literals yet (DB "text" is not tokenizable; '"' errors).
// - No $-prefixed hex or H/B suffixes; only 0x/0b/decimal.
// - Keyword matching is case-insensitive; identifier text keeps its original
//   case (label case-sensitivity is an assembler policy decision).
// - tokenize() never throws; bad input becomes 'error' tokens.

/** Lexical categories a token can have. See module header. */
export type TokenKind =
  | 'label'
  | 'mnemonic'
  | 'register'
  | 'directive'
  | 'identifier'
  | 'number'
  | 'punct'
  | 'error';

export interface Token {
  kind: TokenKind;
  /** Original source text of the token (case preserved). */
  text: string;
  /** Numeric value; only present on 'number' tokens. */
  value?: number;
  /** 1-based line number. */
  line: number;
  /** 1-based column of the token's first character. */
  col: number;
}

/** 8/16-bit register names and alternate pairs (uppercase, apostrophe kept). */
export const REGISTERS: ReadonlySet<string> = new Set([
  'A', 'F', 'B', 'C', 'D', 'E', 'H', 'L',
  'AF', "AF'", 'BC', "BC'", 'DE', "DE'", 'HL', "HL'",
  'IX', 'IY', 'SP', 'PC',
]);

/** Assembler directives recognized as keywords. */
export const DIRECTIVES: ReadonlySet<string> = new Set([
  'ORG', 'DB', 'DW', 'DL', 'DS', 'EQU',
]);

/**
 * Z80 instruction words (main table, CB, ED and DD/FD forms — the opcode
 * table in substep 3 maps encodings to these same words). opcode-table.ts
 * should stay consistent with this list; the assembler accepts 'identifier'
 * tokens in mnemonic position as a fallback so drift is not fatal.
 */
export const MNEMONICS: ReadonlySet<string> = new Set([
  'ADD', 'ADC', 'AND', 'BIT', 'CALL', 'CCF', 'CP', 'CPD', 'CPDR', 'CPI',
  'CPIR', 'CPL', 'DEC', 'DI', 'DJNZ', 'EI', 'EX', 'EXX', 'HALT', 'IM',
  'IN', 'INC', 'IND', 'INDR', 'INI', 'INIR', 'JP', 'JR', 'LD', 'LDD', 'LDDR',
  'LDI', 'LDIR', 'NEG', 'NOP', 'OR', 'OUT', 'OUTD', 'OUTI', 'OTDR',
  'OTIR', 'POP', 'PUSH', 'RES', 'RET', 'RETI', 'RETN', 'RL', 'RLC', 'RLD',
  'RR', 'RRC', 'RRD', 'RST', 'SBC', 'SET', 'SLL', 'SLA', 'SRA', 'SRL',
  'SUB', 'XOR',
]);

/** Case-insensitive register lookup. */
export function isRegister(text: string): boolean {
  return REGISTERS.has(text.toUpperCase());
}

/** Case-insensitive directive lookup. */
export function isDirective(text: string): boolean {
  return DIRECTIVES.has(text.toUpperCase());
}

/** Case-insensitive mnemonic lookup. */
export function isMnemonic(text: string): boolean {
  return MNEMONICS.has(text.toUpperCase());
}

const IDENT_START = /[A-Za-z_]/;
const IDENT_CHAR = /[A-Za-z0-9_]/;
const DECIMAL_DIGIT = /[0-9]/;
const HEX_DIGIT = /[0-9a-fA-F]/;

/** Single-character punctuation understood by the tokenizer. */
const PUNCT = new Set([',', ':', '(', ')', '+', '-', '*', '/']);

function isIdentStart(ch: string): boolean {
  return IDENT_START.test(ch);
}

function isIdentChar(ch: string): boolean {
  return IDENT_CHAR.test(ch);
}

/**
 * Tokenize Z80 assembly source. Comments (`;` to end of line) and whitespace
 * are skipped; every other character yields exactly one token. Unknown
 * characters produce 'error' tokens rather than throwing, so the assembler
 * can report them with position info.
 */
export function tokenize(source: string): Token[] {
  const tokens: Token[] = [];
  const len = source.length;
  let i = 0;
  let line = 1;
  let lineStart = 0; // index of the first character of the current line

  const push = (kind: TokenKind, start: number, end: number, value?: number): void => {
    const tok: Token = {
      kind,
      text: source.slice(start, end),
      line,
      col: start - lineStart + 1,
    };
    if (value !== undefined) tok.value = value;
    tokens.push(tok);
  };

  while (i < len) {
    const ch = source[i]!;

    // line breaks and whitespace
    if (ch === '\n') {
      i++;
      line++;
      lineStart = i;
      continue;
    }
    if (ch === ' ' || ch === '\t' || ch === '\r') {
      i++;
      continue;
    }

    // comment: ';' runs to (not including) the end of the line
    if (ch === ';') {
      while (i < len && source[i] !== '\n') i++;
      continue;
    }

    const start = i;

    // identifier / label / register / directive / mnemonic
    if (isIdentStart(ch)) {
      let j = i;
      while (j < len && isIdentChar(source[j]!)) j++;
      let end = j;

      // alternate-register apostrophe: AF' BC' DE' HL'
      if (source[j] === "'") {
        const cand = source.slice(i, j).toUpperCase() + "'";
        if (REGISTERS.has(cand)) end = j + 1;
      }

      const text = source.slice(start, end);
      const upper = text.toUpperCase();

      // label? identifier followed by optional spaces/tabs then ':' on the
      // same line (the ':' itself is still emitted as punctuation)
      let k = end;
      while (k < len && (source[k] === ' ' || source[k] === '\t')) k++;
      const isLabel = source[k] === ':';

      let kind: TokenKind;
      if (isLabel) kind = 'label';
      else if (REGISTERS.has(upper)) kind = 'register';
      else if (DIRECTIVES.has(upper)) kind = 'directive';
      else if (MNEMONICS.has(upper)) kind = 'mnemonic';
      else kind = 'identifier';

      push(kind, start, end);
      i = end;
      continue;
    }

    // numeric literal: decimal, 0x hex, 0b binary
    if (DECIMAL_DIGIT.test(ch)) {
      if (ch === '0' && (source[i + 1] === 'x' || source[i + 1] === 'X')) {
        let j = i + 2;
        while (j < len && HEX_DIGIT.test(source[j]!)) j++;
        if (j === i + 2) {
          push('error', start, i + 2); // "0x" with no digits
        } else {
          push('number', start, j, parseInt(source.slice(i + 2, j), 16));
        }
        i = j;
        continue;
      }
      if (ch === '0' && (source[i + 1] === 'b' || source[i + 1] === 'B')) {
        let j = i + 2;
        while (j < len && (source[j] === '0' || source[j] === '1')) j++;
        if (j === i + 2) {
          push('error', start, i + 2); // "0b" with no digits
        } else {
          push('number', start, j, parseInt(source.slice(i + 2, j), 2));
        }
        i = j;
        continue;
      }
      let j = i;
      while (j < len && DECIMAL_DIGIT.test(source[j]!)) j++;
      push('number', start, j, parseInt(source.slice(start, j), 10));
      i = j;
      continue;
    }

    // punctuation
    if (PUNCT.has(ch)) {
      push('punct', start, start + 1);
      i++;
      continue;
    }

    // anything else is an error token (e.g. '"', '=', stray apostrophes)
    push('error', start, start + 1);
    i++;
  }

  return tokens;
}