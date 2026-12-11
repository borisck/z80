// Z80 disassembler — PLAN.md M3 substeps: 1 (M3.1, single-instruction decode +
// render), 2 (M3.2, label resolution), 3 (M3.3, the range API the memory pane
// needs).
//
// Public API: disasmOne(read, addr, labels?) → { text, len } for one
// instruction; disasmRange(read, start, end, labels?) → { addr, text, len }[]
// for every instruction that starts inside a window — M4 renders the `.dis`
// column from it, marks instruction starts (the one at PC), and tags
// already-run bytes. The structured decode (entry + op byte + operand bytes +
// prefix context) stays internal: its only consumer is the renderer below.
//
// Build-on-the-shared-table rule (PLAN convention): every length and every
// operand layout comes from src/asm/opcode-table.ts via mainEntry()/
// cbEntry()/edEntry() and the INDEXED_16BIT / indexedHasDisp() helpers —
// nothing is re-derived here, or the table drift the shared module exists to
// prevent comes back. The DD/FD path mirrors execIndexed()/execMainIdx()/
// execCbIdx() in cpu/idx.ts:
//   - DD/FD CB d op: displacement fetched BEFORE the op byte (4 bytes);
//   - DD/FD op with indexedHasDisp(op): displacement AFTER the op byte;
//   - DD/FD op in INDEXED_16BIT or delegated: prefix + op + immediates;
//   - len always covers every prefix byte consumed.
//
// Memory access goes through a read8-style reader — a callback (addr → byte,
// 16-bit wrapped like Z80.read8) or a plain Uint8Array image (reads past its
// end return 0) — rather than the Z80 class, so tests can decode a plain
// assembled buffer.
//
// Range semantics (M3.3): disasmRange(read, start, end) covers the half-open
// window [start, end) — addresses masked to 16 bits, so a wrapped window
// (start > end) works too. Every instruction that STARTS inside the window is
// included whole, even when its bytes run past `end` (the reader fetches them;
// an image is zero-filled beyond its end) — the window is never cut
// mid-instruction, so the pane's instruction-start markers stay valid. start ===
// end yields an empty array. The symbol table is inverted once for the whole
// range, not per instruction.
//
// Text / number formats (hex style follows the table's '00h'-style RST
// operands; label resolution layers names over these — see below):
//   - 8-bit immediates and raw bytes: two lowercase hex digits + 'h' (05h, 0ffh);
//   - 16-bit immediates / addresses: four lowercase hex digits + 'h' (8000h);
//   - rel8 renders as its TARGET address = addr + len + d (wrapped to 16 bits),
//     not as the displacement byte;
//   - bit indices render decimal (BIT 3,B);
//   - operands join with "," (no space after the comma): LD HL,8000h;
//   - reg8 code 6 renders (HL), or (IX+d)/(IY+d) under a DD/FD prefix with the
//     displacement shown signed: (IX+05h), (IX-03h), (IX+00h) for zero;
//   - undefined opcodes render as their raw bytes, space-separated (edh 71h),
//     so the memory pane never shows a hole — including a lone prefix whose
//     following byte is undefined.
//
// Label resolution (M3.2): the optional `labels` argument is the assembler's
// symbol table (labels + EQU symbols, name → address, as returned by
// assemble()). It is inverted into an address → name index — addresses masked
// to 16 bits, and when several names share one address the last definition
// wins (source order), so alias stacks like `start:`/`loop:` resolve to the
// name defined last. Every addr:true operand then renders its label name when
// the address is known and hex16 otherwise: JP/CALL nn (bare), JR/DJNZ targets
// (the rel8 target address, not the displacement byte), and the (nn)
// memory-transfer forms LD (nn),… / LD …,(nn) (parenthesised, as above) —
// including the DD/FD indexed forms LD IX,nn / LD (nn),IX / LD IX,(nn).
// Port bytes stay plain imm8 and RST targets are fixed tokens, so neither
// resolves. Without the map — or for an unknown address — output stays pure
// hex exactly as in M3.1.
//
// Presentation rules the table deliberately does not carry (its header leaves
// them to the disassembler; they affect rendering only, never lengths):
//   - addr:true operands render parenthesised for the (nn) memory-transfer
//     forms — main 22/2a/32/3a and ED 43/4b/53/5b/63/6b/73/7b (LD (nn),HL etc.)
//     — and bare for JP/CALL nn and JR/DJNZ targets. The opcode byte is the
//     only discriminator (0x21 LD HL,nn and 0x2a LD HL,(nn) have identical
//     operand shapes); the same bytes in the other table are either undefined
//     or carry no immediate, so one opcode-keyed set is safe;
//   - the port byte renders parenthesised for OUT (n),A (main D3) and
//     IN A,(n) (main DB), per the table's note on 0xD3;
//   - under a DD/FD prefix, pair fields with code 2 (the HL slot) and fixed
//     'HL' tokens render IX/IY — but only for INDEXED_16BIT ops, which is
//     exactly the set cpu/idx.ts special-cases (DD 29 → ADD IX,IX; DD E3 →
//     EX (SP),IX; DD F9 → LD SP,IX). Delegated ops keep the unprefixed text
//     (DD 01 → LD BC,nn; DD E9 → JP (HL)), matching execIndexed()'s fallthrough;
//   - DD/FD CB ops always target (IX+d)/(IY+d): execCbIdx() ignores the
//     register field, so the renderer ignores it too (assembler output always
//     has code 6 there);
//   - DD/FD 76 renders NOP, matching execMainIdx()'s timing-only NOP
//     (documented in idx.ts and in indexedHasDisp()'s docstring), not the
//     unprefixed HALT entry.
//
// Undefined-opcode lengths mirror the CPU's consumption, so a byte stream
// stays resynchronised: ED <undefined> and DD/FD <undefined> consume 2 bytes
// (execEd's default stub and execMain's prefix guard); the CB table has no
// undefined entries, so CB and DD CB always decode.

import {
  OpcodeEntry, Operand,
  mainEntry, cbEntry, edEntry,
  INDEXED_16BIT, indexedHasDisp,
} from './asm/opcode-table';

/** Memory reader: address → byte. The disassembler masks to 16 bits itself. */
export type Read8 = (addr: number) => number;

/**
 * Anything the public API accepts as memory: a reader callback (e.g. a bound
 * `cpu.read8`, or a window into a larger image) or a plain memory image. Reads
 * past the end of an image return 0.
 */
export type MemorySource = Read8 | Uint8Array;

/** One disassembled instruction. */
export interface DisasmResult {
  /** Mnemonic + operands text, or raw hex bytes when undefined. */
  text: string;
  /** Bytes consumed, every prefix included (the next instruction starts here). */
  len: number;
}

/** One instruction within a disasmRange() window (M3.3). */
export interface RangeEntry extends DisasmResult {
  /** Address the instruction starts at (16-bit masked). */
  addr: number;
}

/** Normalize either reader form to a callback. */
function toReader(source: MemorySource): Read8 {
  if (typeof source === 'function') return source;
  return (addr) => source[addr & 0xffff] ?? 0;
}

// ---- internal decode -----------------------------------------------------------

/** Which table an entry came from (the (nn)-form presentation set is main/ED). */
type Table = 'main' | 'cb' | 'ed';

/**
 * Structured decode — internal, consumed only by the renderer. `op` is the
 * effective op byte the table was looked up with (field extraction happens
 * there); `operandBytes` are the bytes after it, with the indexed displacement
 * (if any) split out into `disp`.
 */
interface Decoded {
  entry: OpcodeEntry;
  table: Table;
  op: number;
  operandBytes: number[];
  len: number;
  prefix: 0xdd | 0xfd | null;
  disp: number | null;
}

/** Raw-byte fallback for an undefined opcode. */
interface RawResult {
  text: string;
  len: number;
}

function hex8(v: number): string {
  return (v & 0xff).toString(16).padStart(2, '0') + 'h';
}

function hex16(v: number): string {
  return (v & 0xffff).toString(16).padStart(4, '0') + 'h';
}

function rawText(bytes: number[]): string {
  return bytes.map(hex8).join(' ');
}

function signed8(v: number): number {
  return v & 0x80 ? v - 0x100 : v;
}

/** Read `count` bytes starting at `at` (16-bit wrapped). */
function bytesFrom(read: Read8, at: number, count: number): number[] {
  const out: number[] = [];
  for (let k = 0; k < count; k++) out.push(read((at + k) & 0xffff) & 0xff);
  return out;
}

/**
 * Decode the instruction at `addr`. Returns a RawResult when the byte stream
 * holds an undefined opcode; the caller then renders the raw bytes.
 */
function decode(read: Read8, addr: number): Decoded | RawResult {
  const b0 = read(addr) & 0xff;

  if (b0 === 0xcb) {
    // CB <op>: every CB entry is defined; the bit/register fields live in the
    // op byte, so there are no operand bytes.
    const op = read((addr + 1) & 0xffff) & 0xff;
    const entry = cbEntry(op);
    if (!entry) return { text: rawText([b0, op]), len: 2 }; // unreachable today
    return { entry, table: 'cb', op, operandBytes: [], len: 2, prefix: null, disp: null };
  }

  if (b0 === 0xed) {
    const op = read((addr + 1) & 0xffff) & 0xff;
    const entry = edEntry(op);
    if (!entry) return { text: rawText([b0, op]), len: 2 };
    // ED entry lengths include the prefix; only the (nn) transfers (len 4)
    // carry operand bytes after the op byte.
    return {
      entry, table: 'ed', op,
      operandBytes: bytesFrom(read, addr + 2, entry.len - 2),
      len: entry.len, prefix: null, disp: null,
    };
  }

  if (b0 === 0xdd || b0 === 0xfd) {
    const prefix = b0 as 0xdd | 0xfd;
    const op = read((addr + 1) & 0xffff) & 0xff;

    if (op === 0xcb) {
      // DD CB d op / FD CB d op — displacement BEFORE the op byte (execCbIdx).
      const disp = read((addr + 2) & 0xffff) & 0xff;
      const cbOp = read((addr + 3) & 0xffff) & 0xff;
      const entry = cbEntry(cbOp);
      if (!entry) return { text: rawText([b0, 0xcb, disp, cbOp]), len: 4 }; // unreachable today
      return { entry, table: 'cb', op: cbOp, operandBytes: [], len: 4, prefix, disp };
    }

    const entry = mainEntry(op);
    if (!entry) {
      // DD/FD <undefined> (only the four prefix bytes can land here): the CPU
      // consumes prefix + byte and stops (execMain's prefix guard).
      return { text: rawText([b0, op]), len: 2 };
    }

    if (op === 0x76) {
      // DD/FD 76: timing-only NOP in the model (idx.ts) — never HALT.
      return {
        entry: { mn: 'NOP', len: 2, flags: 0, ops: [] },
        table: 'main', op, operandBytes: [], len: 2, prefix, disp: null,
      };
    }

    if (indexedHasDisp(op)) {
      // (IX+d)/(IY+d) memory slot: one displacement byte after the op byte,
      // then any immediates the entry already counts (only 0x36 has one, and
      // its displacement still precedes the immediate).
      const disp = read((addr + 2) & 0xffff) & 0xff;
      return {
        entry, table: 'main', op,
        // prefix + op + disp + the entry's own immediates (entry.len - 1).
        operandBytes: bytesFrom(read, addr + 3, entry.len - 1),
        len: entry.len + 2, prefix, disp,
      };
    }

    // INDEXED_16BIT register forms and everything delegated to execMain:
    // prefix + op + the entry's own immediates, no displacement.
    return {
      entry, table: 'main', op,
      operandBytes: bytesFrom(read, addr + 2, entry.len - 1),
      len: entry.len + 1, prefix, disp: null,
    };
  }

  // Main table: prefixes handled above, so a null here is a plain undefined op.
  const entry = mainEntry(b0);
  if (!entry) return { text: rawText([b0]), len: 1 };
  return {
    entry, table: 'main', op: b0,
    operandBytes: bytesFrom(read, addr + 1, entry.len - 1),
    len: entry.len, prefix: null, disp: null,
  };
}

// ---- rendering --------------------------------------------------------------------

const REG8_NAMES = ['B', 'C', 'D', 'E', 'H', 'L', '(HL)', 'A'];
const PAIR_NAMES = ['BC', 'DE', 'HL', 'SP'];

/**
 * Opcodes whose immediate operand renders inside parentheses: the (nn)
 * memory-transfer forms (main 22/2a/32/3a, ED 43/4b/53/5b/63/6b/73/7b) and
 * the port forms OUT (n),A / IN A,(n) (main D3/DB). See module header.
 */
const PARENS_IMM_OPS: ReadonlySet<number> = new Set([
  0x22, 0x2a, 0x32, 0x3a, 0xd3, 0xdb,
  0x43, 0x4b, 0x53, 0x5b, 0x63, 0x6b, 0x73, 0x7b,
]);

/** Render context shared by all operands of one instruction. */
interface RenderCtx {
  /** 0xDD (IX) / 0xFD (IY) when the instruction carries an index prefix. */
  prefix: 0xdd | 0xfd | null;
  /** Displacement byte for (IX+d)/(IY+d) rendering, when present. */
  disp: number | null;
  /** Address just past the instruction — the base for rel8 targets. */
  targetBase: number;
  /** True for INDEXED_16BIT ops under a prefix (the idx.ts special-case set). */
  indexed16: boolean;
  /** Address → label name index (M3.2); empty when labels are off. */
  labels: Map<number, string>;
}

/** Extract `bits` at `bit` from the op byte (LSB = 0). */
function field(op: number, bit: number, bits: number): number {
  return (op >> bit) & ((1 << bits) - 1);
}

function dispText(disp: number): string {
  const s = signed8(disp);
  return s < 0 ? `-${hex8(-s)}` : `+${hex8(s)}`;
}

/** Shared empty index for the labels-off case (never mutated). */
const NO_LABELS: Map<number, string> = new Map();

/**
 * Invert the assembler's symbol table (labels + EQU symbols, name → address)
 * into the address → name index the renderer resolves against (M3.2).
 * Addresses are masked to 16 bits; when several names share one address the
 * last definition wins (source order).
 */
function labelIndex(labels: Map<string, number>): Map<number, string> {
  const index = new Map<number, string>();
  for (const [name, addr] of labels) index.set(addr & 0xffff, name);
  return index;
}

/** Render an addr:true operand value: its label name when known, else hex16. */
function addrText(ctx: RenderCtx, v: number): string {
  return ctx.labels.get(v & 0xffff) ?? hex16(v);
}

/**
 * Render one operand. `nextByte` is the shared cursor over operandBytes —
 * operands consume immediate bytes strictly in table order.
 */
function renderOperand(op: Operand, d: Decoded, ctx: RenderCtx, nextByte: () => number): string {
  const idxName = ctx.prefix === 0xdd ? 'IX' : 'IY';
  switch (op.kind) {
    case 'reg8': {
      // DD/FD CB ops always target (IX+d)/(IY+d) — execCbIdx ignores the field.
      if (ctx.prefix !== null && d.table === 'cb' && ctx.disp !== null) {
        return `(${idxName}${dispText(ctx.disp)})`;
      }
      const code = field(d.op, op.bit ?? 0, op.bits ?? 3);
      if (code === 6) {
        if (ctx.prefix !== null && ctx.disp !== null) return `(${idxName}${dispText(ctx.disp)})`;
        return '(HL)';
      }
      return REG8_NAMES[code]!;
    }
    case 'pair': {
      const code = field(d.op, op.bit ?? 0, op.bits ?? 2);
      // LD IX,nn / INC IX / ADD IX,IX / POP IX …: the HL slot names the index.
      if (ctx.indexed16 && code === 2) return idxName;
      return PAIR_NAMES[code]!;
    }
    case 'cc': {
      const code = field(d.op, op.bit ?? 0, op.bits ?? 2);
      return op.names?.[code] ?? '?';
    }
    case 'bit':
      return String(field(d.op, op.bit ?? 0, op.bits ?? 3));
    case 'imm8': {
      const v = nextByte();
      return PARENS_IMM_OPS.has(d.op) && d.table === 'main' ? `(${hex8(v)})` : hex8(v);
    }
    case 'imm16': {
      const lo = nextByte();
      const hi = nextByte();
      const v = lo | (hi << 8);
      // addr:true immediates resolve to their label when one is known (M3.2);
      // the (nn) presentation set still wraps the result in parentheses.
      const text = op.addr ? addrText(ctx, v) : hex16(v);
      return PARENS_IMM_OPS.has(d.op) ? `(${text})` : text;
    }
    case 'rel8': {
      const target = (ctx.targetBase + signed8(nextByte())) & 0xffff;
      return op.addr ? addrText(ctx, target) : hex16(target);
    }
    case 'fixed':
      // Under a DD/FD prefix the HL slot of EX (SP),… / LD SP,… / JP (…)
      // names the index register (INDEXED_16BIT ops only — see module header).
      if (ctx.indexed16) {
        if (op.text === 'HL') return idxName;
        if (op.text === '(HL)') return `(${idxName})`;
      }
      return op.text ?? '?';
  }
}

function renderDecoded(d: Decoded, ctx: RenderCtx): string {
  let bi = 0;
  const nextByte = (): number => d.operandBytes[bi++]!;
  const parts = d.entry.ops.map((op) => renderOperand(op, d, ctx, nextByte));
  return d.entry.mn + (parts.length > 0 ? ' ' + parts.join(',') : '');
}

// ---- public API ---------------------------------------------------------------------

/**
 * Disassemble the single instruction at `addr` against a pre-built address →
 * name index (NO_LABELS for the labels-off case). Shared by disasmOne() and
 * disasmRange(), which inverts the symbol table once for the whole window.
 */
function disasmIndexed(read: Read8, addr: number, labels: Map<number, string>): DisasmResult {
  const at = addr & 0xffff;
  const result = decode(read, at);
  if (!('entry' in result)) return { text: result.text, len: result.len };

  const ctx: RenderCtx = {
    prefix: result.prefix,
    disp: result.disp,
    targetBase: (at + result.len) & 0xffff,
    indexed16: result.prefix !== null && INDEXED_16BIT.includes(result.op),
    labels,
  };
  return { text: renderDecoded(result, ctx), len: result.len };
}

/**
 * Disassemble the single instruction at `addr`. `read` fetches memory bytes
 * (reader callback or plain image); `len` covers every prefix byte consumed.
 * Undefined opcodes render as raw hex bytes (EDh 71h) so the memory pane never
 * shows a hole — including a lone prefix whose following byte is undefined.
 * The optional `labels` map is the assembler's symbol table (labels + EQU
 * symbols); every addr:true operand then renders its label name when the
 * target address is known and hex16 otherwise (M3.2 — see the module header
 * for the resolution rules).
 */
export function disasmOne(read: MemorySource, addr: number, labels?: Map<string, number>): DisasmResult {
  return disasmIndexed(toReader(read), addr, labels ? labelIndex(labels) : NO_LABELS);
}

/**
 * Disassemble every instruction that STARTS inside the half-open window
 * [start, end) (16-bit masked; a wrapped window — start > end — works too).
 * An instruction straddling `end` is included whole: its bytes past the window
 * are fetched through the reader, so the pane's instruction-start markers are
 * never cut mid-instruction. start === end yields an empty array. `labels`
 * works exactly as in disasmOne(); the symbol table is inverted once for the
 * whole range (M3.3 — see the module header for the range semantics).
 */
export function disasmRange(
  read: MemorySource,
  start: number,
  end: number,
  labels?: Map<string, number>,
): RangeEntry[] {
  const fetch = toReader(read);
  const index = labels ? labelIndex(labels) : NO_LABELS;
  const from = start & 0xffff;
  const size = ((end & 0xffff) - from) & 0xffff;
  const out: RangeEntry[] = [];
  let addr = from;
  let consumed = 0;
  // len is always ≥ 1 (even a raw undefined byte), so this terminates; the
  // consumed counter also bounds wrapped windows whose `end` a long
  // instruction could jump over.
  while (consumed < size) {
    const r = disasmIndexed(fetch, addr, index);
    out.push({ addr, text: r.text, len: r.len });
    addr = (addr + r.len) & 0xffff;
    consumed += r.len;
  }
  return out;
}