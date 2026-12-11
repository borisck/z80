// Shared Z80 opcode table — PLAN.md M2 substep 3. One source of truth for
// opcode -> { mnemonic, length, flags, operand layout }, intended for the
// disassembler (M3) and kept consistent with:
//   - tokens.ts MNEMONICS (vocabulary),
//   - assembler.ts encodeInstr() (encodings),
//   - the CPU handlers cpu/{opcodes,cb,ed,idx}.ts (semantics and flags).
//
// Simplifications and conventions (project convention: documented here):
// - `flags` is a bitmask of the flag bits an instruction may *write*, using
//   the F_* bit positions imported from cpu/cpu.ts. "Write" includes bits
//   cleared by the model's full-flag replacements (e.g. RLCA clears N/PV/H/Z/S
//   every time), so several instructions legitimately show all 8 bits (F_ALL).
// - reg8 code 6 renders as (HL). Under a DD/FD prefix the same code becomes
//   (IX+d)/(IY+d) and the instruction gains a displacement byte after the
//   opcode — see indexedHasDisp()/INDEXED_16BIT below. Per-prefix tables are
//   deliberately not built; the disassembler composes them from the helpers.
// - `len` counts every prefix byte the lookup path consumes: CB/ED entries
//   include their 0xCB/0xED prefix (len 2); MAIN entries count 1-3 bytes with
//   no prefix (a DD/FD form adds 1 prefix byte plus 1 disp byte when
//   indexedHasDisp() says so; DD CB d op is 4 bytes total).
// - Undefined opcodes are null and should be rendered as raw bytes. The four
//   prefix bytes (CB/DD/ED/FD) are null in MAIN too — check PREFIX_BYTES
//   before doing a MAIN lookup.
// - Vocabulary gaps: DAA, SCF, RLCA, RRCA, RLA and RRA are not in tokens.ts
//   MNEMONICS (the assembler reaches them through its identifier fallback);
//   every other mnemonic in these tables is in MNEMONICS.
// - ED 70 is the flag-only "IN (C)" form the CPU executes but the assembler
//   has no syntax for; it is kept as mnemonic 'IN' with no operands.
// - ED 72/7a are model extensions: SBC/ADC HL,SP (real hardware leaves them
//   unassigned — SBC/ADC HL,rr exist only for BC/DE/HL). Kept consistent
//   across this table, the CPU's ed.ts and the assembler's `sbc hl,sp`.
// - Address-like immediates carry addr:true (JP nn, CALL nn, the JR/DJNZ
//   displacement, LD (nn),… / LD …,(nn)). Whether the renderer resolves them
//   to labels or wraps them in parentheses is the disassembler's call; the
//   table only marks the semantics. Port bytes (OUT (n),A / IN A,(n)) stay
//   plain imm8.
// - RST targets are fixed operands ('00h'…'38h'), not immediates.

import { F_C, F_N, F_PV, F_X3, F_H, F_Y5, F_Z, F_S } from '../cpu/cpu';

// ---- operand and entry types --------------------------------------------------

export type OperandKind =
  | 'reg8'   // B C D E H L (HL) A — field codes 0-7, code 6 = (HL)
  | 'pair'   // BC DE HL SP — field codes 0-3
  | 'cc'     // condition code 0-3, names per entry (NZ/Z/NC/C or PO/PE/P/M)
  | 'bit'    // bit index 0-7 (BIT/RES/SET first operand, encoded in the opcode)
  | 'imm8'   // one immediate byte following the opcode
  | 'imm16'  // two immediate bytes, little-endian
  | 'rel8'   // signed displacement byte; target = PC after instruction + d
  | 'fixed'; // literal token: (HL), A, (C), I, R, 08h, …

export interface Operand {
  kind: OperandKind;
  /** reg8/pair/cc/bit: bit offset (LSB = 0) of the field in the opcode byte. */
  bit?: number;
  /** reg8/bit: 3; pair/cc: 2. Immediates are byte-sized; fixed needs neither. */
  bits?: number;
  /** cc: the four condition names, indexed by field value 0-3. */
  names?: readonly string[];
  /** fixed: the literal token text. */
  text?: string;
  /** imm16/rel8: the immediate is a code address (label-resolvable). */
  addr?: boolean;
}

export interface OpcodeEntry {
  /** Uppercase mnemonic word (tokens.ts vocabulary, see header for gaps). */
  mn: string;
  /** Total instruction length in bytes, prefixes included (see header). */
  len: number;
  /** Bitmask of flag bits the instruction may write (F_* positions). */
  flags: number;
  /** Operands in source order, left to right. */
  ops: readonly Operand[];
}

// ---- flag groups shared by several instructions --------------------------------
// Derived instruction-by-instruction from the CPU handlers; the comment at
// each group names the derivations.

const F_ALL = F_C | F_N | F_PV | F_X3 | F_H | F_Y5 | F_Z | F_S;
/** ALU A,r / A,n and NEG: every flag bit replaced on each execution. */
const F_ALU = F_ALL;
/** INC r / DEC r and the ED flag setters (IN r,(C), LD A,I/R, RLD/RRD): C preserved. */
const F_KEEPC = F_N | F_H | F_PV | F_X3 | F_Y5 | F_Z | F_S;
/** ADD HL,rr: PV preserved, everything else written. */
const F_ADDHL = F_C | F_H | F_N | F_X3 | F_Y5 | F_Z | F_S;
/** CPL: H/N set, X/Y from the result; C/PV preserved, S/Z untouched. */
const F_CPL = F_H | F_N | F_X3 | F_Y5;
/** SCF/CCF: C written, H/N reset, X/Y from A; S/Z/PV untouched. */
const F_SCFCCF = F_C | F_H | F_N | F_X3 | F_Y5;
/** CB BIT b,r: C and S preserved, N reset, H set, X/Y from operand, Z/PV conditional. */
const F_BIT = F_N | F_H | F_PV | F_X3 | F_Y5 | F_Z;
/** LDI/LDD/INx/OUTx families: only N (reset) and P/V (counter) change. */
const F_BLOCK = F_N | F_PV;

// ---- operand builders ----------------------------------------------------------

const R8 = (bit: number): Operand => ({ kind: 'reg8', bit, bits: 3 });
const PAIR = (bit: number): Operand => ({ kind: 'pair', bit, bits: 2 });
const BITF = (bit: number): Operand => ({ kind: 'bit', bit, bits: 3 });
const CC = (bit: number, parity: boolean): Operand => ({
  kind: 'cc', bit, bits: 2,
  names: parity ? ['PO', 'PE', 'P', 'M'] : ['NZ', 'Z', 'NC', 'C'],
});
const IMM8 = (): Operand => ({ kind: 'imm8' });
const ADDR16 = (): Operand => ({ kind: 'imm16', addr: true });
const REL = (): Operand => ({ kind: 'rel8', addr: true });
const FIX = (text: string): Operand => ({ kind: 'fixed', text });
const NONE: readonly Operand[] = [];

const ALU_MN = ['ADD', 'ADC', 'SUB', 'SBC', 'AND', 'XOR', 'OR', 'CP'] as const;

function rstText(target: number): string {
  return target.toString(16).padStart(2, '0') + 'h';
}

function isPrefixByte(op: number): boolean {
  return op === 0xcb || op === 0xdd || op === 0xed || op === 0xfd;
}

// ---- main table ------------------------------------------------------------------

function buildMain(): (OpcodeEntry | null)[] {
  const t: (OpcodeEntry | null)[] = new Array(256).fill(null);
  const put = (op: number, mn: string, len: number, flags: number, ops: readonly Operand[] = NONE): void => {
    t[op] = { mn, len, flags, ops };
  };

  put(0x00, 'NOP', 1, 0);
  // Model quirk: EX AF,AF' replaces f with af2 & 0xf0 — every flag bit is
  // written (low nibble cleared), so F_ALL.
  put(0x08, 'EX', 1, F_ALL, [FIX('AF'), FIX("AF'")]);

  // 0x01-0x3B regular rows: LD rr,nn / INC rr / ADD HL,rr / DEC rr.
  for (let p = 0; p < 4; p++) {
    const b = p * 0x10;
    put(0x01 + b, 'LD', 3, 0, [PAIR(4), ADDR16()]);
    put(0x03 + b, 'INC', 1, 0, [PAIR(4)]);
    put(0x09 + b, 'ADD', 1, F_ADDHL, [FIX('HL'), PAIR(4)]);
    put(0x0b + b, 'DEC', 1, 0, [PAIR(4)]);
  }
  // 0x04-0x3D scattered: INC r / LD r,n / DEC r (rrr field = bits 3-5).
  for (let r = 0; r < 8; r++) {
    const b = r * 8;
    put(0x04 + b, 'INC', 1, F_KEEPC, [R8(3)]);
    put(0x05 + b, 'DEC', 1, F_KEEPC, [R8(3)]);
    put(0x06 + b, 'LD', 2, 0, [R8(3), IMM8()]);
  }

  // Accumulator rotates and flag ops (full flag replacement in the model).
  put(0x07, 'RLCA', 1, F_ALL);
  put(0x0f, 'RRCA', 1, F_ALL);
  put(0x17, 'RLA', 1, F_ALL);
  put(0x1f, 'RRA', 1, F_ALL);
  put(0x27, 'DAA', 1, F_ALL);
  put(0x2f, 'CPL', 1, F_CPL);
  put(0x37, 'SCF', 1, F_SCFCCF);
  put(0x3f, 'CCF', 1, F_SCFCCF);

  // Relative jumps: target addresses, displacement byte follows.
  put(0x10, 'DJNZ', 2, 0, [REL()]);
  put(0x18, 'JR', 2, 0, [REL()]);
  for (let c = 0; c < 4; c++) put(0x20 + c * 8, 'JR', 2, 0, [CC(3, false), REL()]);

  // (BC)/(DE) byte transfers and the (nn) forms.
  put(0x02, 'LD', 1, 0, [FIX('(BC)'), FIX('A')]);
  put(0x0a, 'LD', 1, 0, [FIX('A'), FIX('(BC)')]);
  put(0x12, 'LD', 1, 0, [FIX('(DE)'), FIX('A')]);
  put(0x1a, 'LD', 1, 0, [FIX('A'), FIX('(DE)')]);
  put(0x22, 'LD', 3, 0, [ADDR16(), PAIR(4)]); // LD (nn),HL
  put(0x2a, 'LD', 3, 0, [PAIR(4), ADDR16()]); // LD HL,(nn)
  put(0x32, 'LD', 3, 0, [ADDR16(), FIX('A')]); // LD (nn),A
  put(0x3a, 'LD', 3, 0, [FIX('A'), ADDR16()]); // LD A,(nn)

  // 0x40-0x7F: LD r,r' (code 6 = (HL)); 0x76 is HALT.
  put(0x76, 'HALT', 1, 0);
  for (let op = 0x40; op <= 0x7f; op++) {
    if (op === 0x76) continue;
    t[op] = { mn: 'LD', len: 1, flags: 0, ops: [R8(3), R8(0)] };
  }
  // 0x80-0xBF: ALU A,r (A is implicit in the encoding, printed for clarity).
  for (let op = 0x80; op <= 0xbf; op++) {
    t[op] = { mn: ALU_MN[(op >> 3) & 7]!, len: 1, flags: F_ALU, ops: [FIX('A'), R8(0)] };
  }

  // 0xC0-0xFF family: RET cc / POP qq / JP cc,nn / CALL cc,nn / PUSH qq /
  // ALU A,n / RST p. Bit 5 selects the PO/PE/P/M name set (parity family).
  for (let op = 0xc0; op <= 0xff; op++) {
    if (isPrefixByte(op)) continue; // CB/DD/ED/FD stay null
    const parity = (op & 0x20) !== 0;
    switch (op & 7) {
      case 0:
        t[op] = { mn: 'RET', len: 1, flags: 0, ops: [CC(3, parity)] };
        break;
      case 1:
        t[op] = { mn: 'POP', len: 1, flags: 0, ops: [((op >> 4) & 3) === 3 ? FIX('AF') : PAIR(4)] };
        break;
      case 2:
        t[op] = { mn: 'JP', len: 3, flags: 0, ops: [CC(3, parity), ADDR16()] };
        break;
      case 3:
        if (op === 0xc3) t[op] = { mn: 'JP', len: 3, flags: 0, ops: [ADDR16()] };
        break; // d3/db/e3/eb/f3/fb are the irregular members below
      case 4:
        t[op] = { mn: 'CALL', len: 3, flags: 0, ops: [CC(3, parity), ADDR16()] };
        break;
      case 5:
        t[op] = { mn: 'PUSH', len: 1, flags: 0, ops: [((op >> 4) & 3) === 3 ? FIX('AF') : PAIR(4)] };
        break;
      case 6:
        t[op] = { mn: ALU_MN[(op >> 3) & 7]!, len: 2, flags: F_ALU, ops: [FIX('A'), IMM8()] };
        break;
      default:
        t[op] = { mn: 'RST', len: 1, flags: 0, ops: [FIX(rstText(op & 0x38))] };
        break;
    }
  }

  // Irregular 0xC0-0xFF members (written after the family loop so they win):
  // the low-3-bit family slots contain these exceptions — 0xc9 RET in the POP
  // slot, 0xcd CALL nn in the PUSH slot, 0xd9 EXX in the POP slot, and the
  // port/EX/DI-EI group in the JP slot.
  put(0xc9, 'RET', 1, 0);
  put(0xcd, 'CALL', 3, 0, [ADDR16()]);
  put(0xd9, 'EXX', 1, 0); // shadow pair only — no flags
  put(0xd3, 'OUT', 2, 0, [IMM8(), FIX('A')]); // OUT (n),A — port byte renders parenthesised
  put(0xdb, 'IN', 2, 0, [FIX('A'), IMM8()]); // IN A,(n)
  put(0xe3, 'EX', 1, 0, [FIX('(SP)'), FIX('HL')]);
  put(0xe9, 'JP', 1, 0, [FIX('(HL)')]);
  put(0xeb, 'EX', 1, 0, [FIX('DE'), FIX('HL')]);
  put(0xf3, 'DI', 1, 0);
  put(0xf9, 'LD', 1, 0, [FIX('SP'), FIX('HL')]);
  put(0xfb, 'EI', 1, 0);

  return t;
}

/** Main opcode table, 0x00-0xFF. Null = undefined opcode or prefix byte. */
export const MAIN: readonly (OpcodeEntry | null)[] = buildMain();

// ---- CB table --------------------------------------------------------------------

const CB_SHIFT_MN = ['RLC', 'RRC', 'RL', 'RR', 'SLA', 'SRA', 'SLL', 'SRL'] as const;

function buildCb(): (OpcodeEntry | null)[] {
  const t: (OpcodeEntry | null)[] = new Array(256).fill(null);
  // 0x00-0x3F: shifts/rotates on the reg8 field (code 6 = (HL)). Rows
  // 0x30-0x37 are the undocumented SLL; flags fully replaced (F_ALL).
  for (let op = 0; op < 0x40; op++) {
    t[op] = { mn: CB_SHIFT_MN[op >> 3]!, len: 2, flags: F_ALL, ops: [R8(0)] };
  }
  // 0x40-0xBF: BIT/RES/SET b,r — bit index in bits 3-5, register in bits 0-2.
  // BIT writes Z/PV/H/X/Y/N (C and S preserved); RES/SET touch no flags.
  for (let op = 0x40; op <= 0xff; op++) {
    const kind = op >> 6; // 1 = BIT, 2 = RES, 3 = SET
    const mn = kind === 1 ? 'BIT' : kind === 2 ? 'RES' : 'SET';
    t[op] = { mn, len: 2, flags: kind === 1 ? F_BIT : 0, ops: [BITF(3), R8(0)] };
  }
  return t;
}

/** CB opcode table (after the 0xCB prefix byte). Null = undefined. */
export const CB: readonly (OpcodeEntry | null)[] = buildCb();

// ---- ED table --------------------------------------------------------------------

function buildEd(): (OpcodeEntry | null)[] {
  const t: (OpcodeEntry | null)[] = new Array(256).fill(null);
  const put = (op: number, mn: string, len: number, flags: number, ops: readonly Operand[] = NONE): void => {
    t[op] = { mn, len, flags, ops };
  };

  // IN r,(C): r = (op >> 3) & 7; S/Z/PV/H set from the data, N reset,
  // X/Y from the data, C preserved. ED 70 is the flag-only IN (C) form.
  for (const op of [0x40, 0x48, 0x50, 0x58, 0x60, 0x68, 0x78]) {
    put(op, 'IN', 2, F_KEEPC, [R8(3), FIX('(C)')]);
  }
  put(0x70, 'IN', 2, F_KEEPC); // no assembler syntax — see header
  // OUT (C),r: flags unaffected.
  for (const op of [0x41, 0x49, 0x51, 0x59, 0x61, 0x69, 0x79]) {
    put(op, 'OUT', 2, 0, [FIX('(C)'), R8(3)]);
  }

  // 16-bit arithmetic and (nn) transfers: pair field = (op >> 4) & 3.
  for (let p = 0; p < 4; p++) {
    const b = p * 0x10;
    put(0x42 + b, 'SBC', 2, F_ALU, [FIX('HL'), PAIR(4)]);
    put(0x4a + b, 'ADC', 2, F_ALU, [FIX('HL'), PAIR(4)]);
    put(0x43 + b, 'LD', 4, 0, [ADDR16(), PAIR(4)]); // LD (nn),rr
    put(0x4b + b, 'LD', 4, 0, [PAIR(4), ADDR16()]); // LD rr,(nn)
  }

  // Interrupt/control and special singles.
  put(0x44, 'NEG', 2, F_ALU);
  put(0x45, 'RETN', 2, 0); // IFF flip-flops not modelled: behaves as RET
  put(0x4d, 'RETI', 2, 0);
  put(0x46, 'IM', 2, 0, [FIX('0')]);
  put(0x56, 'IM', 2, 0, [FIX('1')]);
  put(0x5e, 'IM', 2, 0, [FIX('2')]);
  put(0x47, 'LD', 2, 0, [FIX('I'), FIX('A')]);
  put(0x4f, 'LD', 2, 0, [FIX('R'), FIX('A')]);
  put(0x57, 'LD', 2, F_KEEPC, [FIX('A'), FIX('I')]); // PV mirrors Z here
  put(0x5f, 'LD', 2, F_KEEPC, [FIX('A'), FIX('R')]);
  put(0x67, 'RLD', 2, F_KEEPC);
  put(0x6f, 'RRD', 2, F_KEEPC);

  // Block instructions: moves/I-O change only N and P/V; searches replace
  // every flag (the model recomputes them from the comparison each step).
  const blocks: readonly (readonly [number, string, number])[] = [
    [0xa0, 'LDI', F_BLOCK], [0xa8, 'LDD', F_BLOCK], [0xb0, 'LDIR', F_BLOCK], [0xb8, 'LDDR', F_BLOCK],
    [0xa1, 'CPI', F_ALU], [0xa9, 'CPD', F_ALU], [0xb1, 'CPIR', F_ALU], [0xb9, 'CPDR', F_ALU],
    [0xa2, 'INI', F_BLOCK], [0xaa, 'IND', F_BLOCK], [0xb2, 'INIR', F_BLOCK], [0xba, 'INDR', F_BLOCK],
    [0xa3, 'OUTI', F_BLOCK], [0xab, 'OUTD', F_BLOCK], [0xb3, 'OTIR', F_BLOCK], [0xbb, 'OTDR', F_BLOCK],
  ];
  for (const [op, mn, flags] of blocks) put(op, mn, 2, flags);

  return t;
}

/** ED opcode table (after the 0xED prefix byte). Null = undefined. */
export const ED: readonly (OpcodeEntry | null)[] = buildEd();

// ---- lookup API --------------------------------------------------------------------

/** The four bytes cpu.step() intercepts as prefixes; check these first. */
export const PREFIX_BYTES: readonly number[] = [0xcb, 0xdd, 0xed, 0xfd];

/** Main-table entry for `op` (mask to 0xFF), or null when undefined/prefix. */
export function mainEntry(op: number): OpcodeEntry | null {
  return MAIN[op & 0xff] ?? null;
}

/** CB-table entry for the byte after a 0xCB (or DD/FD CB) prefix. */
export function cbEntry(op: number): OpcodeEntry | null {
  return CB[op & 0xff] ?? null;
}

/** ED-table entry for the byte after a 0xED prefix. */
export function edEntry(op: number): OpcodeEntry | null {
  return ED[op & 0xff] ?? null;
}

// ---- DD/FD (IX/IY) prefix helpers --------------------------------------------------

/**
 * Main opcodes whose DD/FD form becomes an IX/IY *register* operation —
 * same length as the unprefixed opcode plus the prefix byte, no displacement:
 * 0x21/0x22/0x2a LD IX,nn / LD (nn),IX / LD IX,(nn); 0x09/0x19/0x29/0x39
 * ADD IX/IY,rr; 0x23/0x2B INC/DEC IX/IY; 0xE1 POP IX/IY; 0xE3 EX (SP),IX/IY;
 * 0xE5 PUSH IX/IY; 0xE9 JP (IX)/(IY); 0xF9 LD SP,IX/IY.
 */
export const INDEXED_16BIT: readonly number[] = [
  0x09, 0x19, 0x21, 0x22, 0x23, 0x29, 0x2a, 0x2b, 0x39, 0xe1, 0xe3, 0xe5, 0xe9, 0xf9,
];

/**
 * True when the DD/FD-prefixed main opcode `op` consumes a displacement byte
 * after the opcode (its (HL) slot becomes (IX+d)/(IY+d)): 0x34/0x35/0x36,
 * the 0x40-0x7F LD group with code 6 in either operand field (0x76 excepted —
 * a timing-only NOP under the prefix), and 0x80-0xBF ALU with (op & 7) === 6.
 * Mirrors execMainIdx() in cpu/idx.ts.
 */
export function indexedHasDisp(op: number): boolean {
  op &= 0xff;
  if (op === 0x76) return false;
  // ALU with the (HL) slot exists only in 0x80-0xBF; the 0xC0-0xFF siblings
  // with (op & 7) === 6 are ALU A,n (immediate) and take no displacement.
  if (op >= 0x80) return op <= 0xbf && (op & 7) === 6;
  if (op === 0x34 || op === 0x35 || op === 0x36) return true;
  return op >= 0x40 && ((op & 7) === 6 || ((op >> 3) & 7) === 6);
}