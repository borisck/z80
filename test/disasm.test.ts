// Tests for src/disasm.ts — PLAN.md M3.1 phase 2 (single-instruction
// disassembly). Expectations here are written from the spec, never by
// snapshotting the implementation's output:
//   - byte streams: hand-written Z80 encodings, cross-checked against the
//     golden-tested assembler (test/assembler.test.ts);
//   - text: the format rules documented in src/disasm.ts's module header
//     (two-digit lowercase hex + 'h', four digits for 16-bit, signed
//     (IX+d)/(IY+d) displacements, comma-joined operands, rel8 rendered as
//     its TARGET address, raw hex bytes for undefined opcodes);
//   - len: the opcode table's len semantics (prefixes included) plus the
//     DD/FD composition rules (INDEXED_16BIT / indexedHasDisp / DD CB).
// Later M3 substeps accumulate their suites in this same file.
import { describe, it, expect } from 'vitest';
import { disasmOne, disasmRange, type Read8 } from '../src/disasm';
import { assemble } from '../src/asm/assembler';
import {
  mainEntry, cbEntry, edEntry, INDEXED_16BIT, indexedHasDisp,
  type Operand,
} from '../src/asm/opcode-table';

/** Programs are decoded here, away from the zero page (same as helpers.ORG). */
const ORG = 0x8000;

const hx = (b: number): string => b.toString(16).padStart(2, '0');
const stream = (bytes: number[]): string => bytes.map(hx).join(' ');

/** Reader over a Map of explicit address → byte entries (16-bit wrapped). */
function mapReader(entries: Array<[number, number]>): Read8 {
  const m = new Map<number, number>(entries);
  return (addr) => m.get(addr & 0xffff) ?? 0;
}

/** Reader over a contiguous program image at `origin`; gaps read as 0. */
function programReader(bytes: number[], origin: number): Read8 {
  const m = new Map<number, number>();
  bytes.forEach((b, i) => m.set((origin + i) & 0xffff, b));
  return (addr) => m.get(addr & 0xffff) ?? 0;
}

/** Disassemble `bytes` placed at `addr` (0x8000 by default). */
function one(bytes: number[], addr = ORG): ReturnType<typeof disasmOne> {
  return disasmOne(programReader(bytes, addr), addr);
}

describe('disasm — main table golden text', () => {
  // [bytes, expected text, expected len]. Encodings from the Z80 spec and the
  // assembler's golden table; text from the format rules above.
  const cases: Array<[number[], string, number]> = [
    // no-operand group
    [[0x00], 'NOP', 1],
    [[0x76], 'HALT', 1],
    [[0xf3], 'DI', 1],
    [[0xfb], 'EI', 1],
    [[0xd9], 'EXX', 1],
    [[0x07], 'RLCA', 1],
    [[0x0f], 'RRCA', 1],
    [[0x17], 'RLA', 1],
    [[0x1f], 'RRA', 1],
    [[0x27], 'DAA', 1],
    [[0x2f], 'CPL', 1],
    [[0x37], 'SCF', 1],
    [[0x3f], 'CCF', 1],
    // exchanges and misc singles
    [[0x08], "EX AF,AF'", 1],
    [[0xeb], 'EX DE,HL', 1],
    [[0xe3], 'EX (SP),HL', 1],
    [[0xe9], 'JP (HL)', 1],
    [[0xf9], 'LD SP,HL', 1],
    // 8-bit loads: immediates, register pairs with the (HL) slot, (nn) forms
    [[0x3e, 0x05], 'LD A,05h', 2],
    [[0x06, 0x0f], 'LD B,0fh', 2],
    [[0x0e, 0xff], 'LD C,ffh', 2],
    [[0x36, 0x10], 'LD (HL),10h', 2],
    [[0x47], 'LD B,A', 1],
    [[0x7e], 'LD A,(HL)', 1],
    [[0x77], 'LD (HL),A', 1],
    [[0x02], 'LD (BC),A', 1],
    [[0x0a], 'LD A,(BC)', 1],
    [[0x12], 'LD (DE),A', 1],
    [[0x1a], 'LD A,(DE)', 1],
    [[0x32, 0x34, 0x12], 'LD (1234h),A', 3],
    [[0x3a, 0x34, 0x12], 'LD A,(1234h)', 3],
    // 16-bit loads and pair ops (little-endian imm16)
    [[0x01, 0x34, 0x12], 'LD BC,1234h', 3],
    [[0x21, 0x00, 0x80], 'LD HL,8000h', 3],
    [[0x31, 0xff, 0xff], 'LD SP,ffffh', 3],
    [[0x22, 0x00, 0x40], 'LD (4000h),HL', 3],
    [[0x2a, 0x00, 0x40], 'LD HL,(4000h)', 3],
    [[0x03], 'INC BC', 1],
    [[0x0b], 'DEC BC', 1],
    [[0x13], 'INC DE', 1],
    [[0x1b], 'DEC DE', 1],
    [[0x23], 'INC HL', 1],
    [[0x2b], 'DEC HL', 1],
    [[0x33], 'INC SP', 1],
    [[0x3b], 'DEC SP', 1],
    [[0x09], 'ADD HL,BC', 1],
    [[0x19], 'ADD HL,DE', 1],
    [[0x29], 'ADD HL,HL', 1],
    [[0x39], 'ADD HL,SP', 1],
    // INC/DEC r (rrr field = bits 3-5)
    [[0x04], 'INC B', 1],
    [[0x0d], 'DEC C', 1],
    [[0x34], 'INC (HL)', 1],
    [[0x35], 'DEC (HL)', 1],
    [[0x3c], 'INC A', 1],
    // jumps, calls, returns — both cc name sets (parity bit selects PO/PE/P/M)
    [[0xc3, 0x00, 0x80], 'JP 8000h', 3],
    [[0xc2, 0x34, 0x12], 'JP NZ,1234h', 3],
    [[0xca, 0x34, 0x12], 'JP Z,1234h', 3],
    [[0xd2, 0x34, 0x12], 'JP NC,1234h', 3],
    [[0xda, 0x34, 0x12], 'JP C,1234h', 3],
    [[0xe2, 0x34, 0x12], 'JP PO,1234h', 3],
    [[0xea, 0x34, 0x12], 'JP PE,1234h', 3],
    [[0xf2, 0x34, 0x12], 'JP P,1234h', 3],
    [[0xfa, 0x34, 0x12], 'JP M,1234h', 3],
    [[0xc9], 'RET', 1],
    [[0xc0], 'RET NZ', 1],
    [[0xc8], 'RET Z', 1],
    [[0xd0], 'RET NC', 1],
    [[0xd8], 'RET C', 1],
    [[0xe0], 'RET PO', 1],
    [[0xe8], 'RET PE', 1],
    [[0xf0], 'RET P', 1],
    [[0xf8], 'RET M', 1],
    [[0xcd, 0x34, 0x12], 'CALL 1234h', 3],
    [[0xc4, 0x34, 0x12], 'CALL NZ,1234h', 3],
    [[0xcc, 0x34, 0x12], 'CALL Z,1234h', 3],
    [[0xdc, 0x34, 0x12], 'CALL C,1234h', 3],
    [[0xec, 0x34, 0x12], 'CALL PE,1234h', 3],
    [[0xfc, 0x34, 0x12], 'CALL M,1234h', 3],
    // stack: PUSH/POP AF use the fixed 'AF' token, not a pair name
    [[0xc5], 'PUSH BC', 1],
    [[0xd5], 'PUSH DE', 1],
    [[0xe5], 'PUSH HL', 1],
    [[0xf5], 'PUSH AF', 1],
    [[0xc1], 'POP BC', 1],
    [[0xd1], 'POP DE', 1],
    [[0xe1], 'POP HL', 1],
    [[0xf1], 'POP AF', 1],
    // restarts: fixed '00h'-style targets (op & 0x38)
    [[0xc7], 'RST 00h', 1],
    [[0xcf], 'RST 08h', 1],
    [[0xd7], 'RST 10h', 1],
    [[0xdf], 'RST 18h', 1],
    [[0xff], 'RST 38h', 1],
    // ports: the port byte renders parenthesised (main D3/DB only)
    [[0xd3, 0x34], 'OUT (34h),A', 2],
    [[0xdb, 0x00], 'IN A,(00h)', 2],
    // ALU A,r — A is implicit in the encoding, printed for clarity (the
    // table's entry carries the fixed 'A' token); register field = bits 0-2
    [[0x80], 'ADD A,B', 1],
    [[0x89], 'ADC A,C', 1],
    [[0x91], 'SUB A,C', 1],
    [[0x9f], 'SBC A,A', 1],
    [[0xa1], 'AND A,C', 1],
    [[0xa8], 'XOR A,B', 1],
    [[0xb0], 'OR A,B', 1],
    [[0xb9], 'CP A,C', 1],
    [[0xbe], 'CP A,(HL)', 1],
    // ALU A,n — bare immediate (C6 is not a port form)
    [[0xc6, 0x05], 'ADD A,05h', 2],
    [[0xce, 0x10], 'ADC A,10h', 2],
    [[0xd6, 0x00], 'SUB A,00h', 2],
    [[0xfe, 0xff], 'CP A,ffh', 2],
  ];
  for (const [bytes, text, len] of cases) {
    it(`${stream(bytes)} → ${text}`, () => {
      expect(one(bytes)).toEqual({ text, len });
    });
  }
});

describe('disasm — CB table golden text', () => {
  const cases: Array<[number[], string, number]> = [
    // shifts/rotates: mnemonic from op>>3, register from bits 0-2 (6 = (HL))
    [[0xcb, 0x00], 'RLC B', 2],
    [[0xcb, 0x06], 'RLC (HL)', 2],
    [[0xcb, 0x07], 'RLC A', 2],
    [[0xcb, 0x09], 'RRC C', 2],
    [[0xcb, 0x16], 'RL (HL)', 2],
    [[0xcb, 0x1e], 'RR (HL)', 2],
    [[0xcb, 0x24], 'SLA H', 2],
    [[0xcb, 0x2d], 'SRA L', 2],
    [[0xcb, 0x36], 'SLL (HL)', 2],
    [[0xcb, 0x3e], 'SRL (HL)', 2],
    [[0xcb, 0x3f], 'SRL A', 2],
    // BIT/RES/SET: bit index decimal from bits 3-5, register from bits 0-2
    [[0xcb, 0x46], 'BIT 0,(HL)', 2],
    [[0xcb, 0x58], 'BIT 3,B', 2],
    [[0xcb, 0x7f], 'BIT 7,A', 2],
    [[0xcb, 0x9e], 'RES 3,(HL)', 2],
    [[0xcb, 0xbf], 'RES 7,A', 2],
    [[0xcb, 0xc0], 'SET 0,B', 2],
    [[0xcb, 0xce], 'SET 1,(HL)', 2],
    [[0xcb, 0xff], 'SET 7,A', 2],
  ];
  for (const [bytes, text, len] of cases) {
    it(`${stream(bytes)} → ${text}`, () => {
      expect(one(bytes)).toEqual({ text, len });
    });
  }
});

describe('disasm — ED table golden text', () => {
  const cases: Array<[number[], string, number]> = [
    // IN r,(C) / OUT (C),r — r from bits 3-5; ED 70 is the flag-only IN (C)
    [[0xed, 0x40], 'IN B,(C)', 2],
    [[0xed, 0x78], 'IN A,(C)', 2],
    [[0xed, 0x70], 'IN', 2],
    [[0xed, 0x41], 'OUT (C),B', 2],
    [[0xed, 0x79], 'OUT (C),A', 2],
    // 16-bit arithmetic; the model extensions SBC/ADC HL,SP (ED 72/7a)
    [[0xed, 0x42], 'SBC HL,BC', 2],
    [[0xed, 0x72], 'SBC HL,SP', 2],
    [[0xed, 0x4a], 'ADC HL,BC', 2],
    [[0xed, 0x7a], 'ADC HL,SP', 2],
    // (nn) transfers: len 4, imm16 parenthesised, pair from bits 4-5
    [[0xed, 0x43, 0x34, 0x12], 'LD (1234h),BC', 4],
    [[0xed, 0x4b, 0x34, 0x12], 'LD BC,(1234h)', 4],
    [[0xed, 0x63, 0x34, 0x12], 'LD (1234h),HL', 4],
    [[0xed, 0x6b, 0x34, 0x12], 'LD HL,(1234h)', 4],
    [[0xed, 0x73, 0x34, 0x12], 'LD (1234h),SP', 4],
    [[0xed, 0x7b, 0x34, 0x12], 'LD SP,(1234h)', 4],
    // interrupt/control and special singles
    [[0xed, 0x44], 'NEG', 2],
    [[0xed, 0x45], 'RETN', 2],
    [[0xed, 0x4d], 'RETI', 2],
    [[0xed, 0x46], 'IM 0', 2],
    [[0xed, 0x56], 'IM 1', 2],
    [[0xed, 0x5e], 'IM 2', 2],
    [[0xed, 0x47], 'LD I,A', 2],
    [[0xed, 0x4f], 'LD R,A', 2],
    [[0xed, 0x57], 'LD A,I', 2],
    [[0xed, 0x5f], 'LD A,R', 2],
    [[0xed, 0x67], 'RLD', 2],
    [[0xed, 0x6f], 'RRD', 2],
    // block instructions: no operands
    [[0xed, 0xa0], 'LDI', 2],
    [[0xed, 0xa8], 'LDD', 2],
    [[0xed, 0xb0], 'LDIR', 2],
    [[0xed, 0xb8], 'LDDR', 2],
    [[0xed, 0xa1], 'CPI', 2],
    [[0xed, 0xa9], 'CPD', 2],
    [[0xed, 0xb1], 'CPIR', 2],
    [[0xed, 0xb9], 'CPDR', 2],
    [[0xed, 0xa2], 'INI', 2],
    [[0xed, 0xaa], 'IND', 2],
    [[0xed, 0xb2], 'INIR', 2],
    [[0xed, 0xba], 'INDR', 2],
    [[0xed, 0xa3], 'OUTI', 2],
    [[0xed, 0xab], 'OUTD', 2],
    [[0xed, 0xb3], 'OTIR', 2],
    [[0xed, 0xbb], 'OTDR', 2],
  ];
  for (const [bytes, text, len] of cases) {
    it(`${stream(bytes)} → ${text}`, () => {
      expect(one(bytes)).toEqual({ text, len });
    });
  }
});

describe('disasm — DD/FD forms', () => {
  const cases: Array<[number[], string, number]> = [
    // INDEXED_16BIT register forms: the HL slot names the index register
    [[0xdd, 0x21, 0x34, 0x12], 'LD IX,1234h', 4],
    [[0xfd, 0x21, 0x34, 0x12], 'LD IY,1234h', 4],
    [[0xdd, 0x22, 0x34, 0x12], 'LD (1234h),IX', 4],
    [[0xfd, 0x22, 0x34, 0x12], 'LD (1234h),IY', 4],
    [[0xdd, 0x2a, 0x34, 0x12], 'LD IX,(1234h)', 4],
    [[0xfd, 0x2a, 0x34, 0x12], 'LD IY,(1234h)', 4],
    [[0xdd, 0x09], 'ADD IX,BC', 2],
    [[0xdd, 0x19], 'ADD IX,DE', 2],
    [[0xdd, 0x29], 'ADD IX,IX', 2],
    [[0xfd, 0x39], 'ADD IY,SP', 2],
    [[0xdd, 0x23], 'INC IX', 2],
    [[0xfd, 0x2b], 'DEC IY', 2],
    [[0xdd, 0xe1], 'POP IX', 2],
    [[0xfd, 0xe5], 'PUSH IY', 2],
    [[0xdd, 0xe3], 'EX (SP),IX', 2],
    [[0xdd, 0xf9], 'LD SP,IX', 2],
    [[0xfd, 0xf9], 'LD SP,IY', 2],
    // (IX+d)/(IY+d) memory forms: displacement AFTER the op byte, signed
    [[0xdd, 0x34, 0x05], 'INC (IX+05h)', 3],
    [[0xfd, 0x35, 0xff], 'DEC (IY-01h)', 3],
    [[0xdd, 0x36, 0x01, 0x05], 'LD (IX+01h),05h', 4], // displacement precedes the immediate
    [[0xdd, 0x46, 0x00], 'LD B,(IX+00h)', 3], // zero displacement renders +00h
    [[0xdd, 0x7e, 0x05], 'LD A,(IX+05h)', 3],
    [[0xdd, 0x7e, 0xf6], 'LD A,(IX-0ah)', 3],
    [[0xfd, 0x77, 0xfe], 'LD (IY-02h),A', 3],
    [[0xfd, 0x86, 0x02], 'ADD A,(IY+02h)', 3],
    // delegated ops keep the unprefixed text and consume no displacement
    [[0xdd, 0x80], 'ADD A,B', 2], // reg field ≠ 6: no displacement fetched
    [[0xdd, 0x26, 0x05], 'LD H,05h', 3],
    [[0xdd, 0x3e, 0x05], 'LD A,05h', 3],
    [[0xdd, 0x01, 0x34, 0x12], 'LD BC,1234h', 4],
    [[0xdd, 0xe9], 'JP (IX)', 2], // index-register jump, not (IX+d)
    [[0xfd, 0xe9], 'JP (IY)', 2],
    [[0xdd, 0x76], 'NOP', 2], // timing-only NOP under the prefix, never HALT
    [[0xfd, 0x76], 'NOP', 2],
  ];
  for (const [bytes, text, len] of cases) {
    it(`${stream(bytes)} → ${text}`, () => {
      expect(one(bytes)).toEqual({ text, len });
    });
  }
});

describe('disasm — DD CB displacement-before-op ordering', () => {
  // DD/FD CB d op fetches the displacement BEFORE the op byte (mirroring
  // execCbIdx in cpu/idx.ts). The first case is the decisive one: if the
  // order were swapped, the op byte would read as 0xfd (undefined) and the
  // result would be raw bytes instead of BIT 0,(IX-03h).
  const cases: Array<[number[], string, number]> = [
    [[0xdd, 0xcb, 0xfd, 0x46], 'BIT 0,(IX-03h)', 4],
    [[0xfd, 0xcb, 0x04, 0xfe], 'SET 7,(IY+04h)', 4],
    [[0xdd, 0xcb, 0x46, 0x02], 'RLC (IX+46h)', 4], // register field ignored: always (IX+d)
  ];
  for (const [bytes, text, len] of cases) {
    it(`${stream(bytes)} → ${text}`, () => {
      expect(one(bytes)).toEqual({ text, len });
    });
  }
});

describe('disasm — rel8 targets (addr + len + d)', () => {
  const cases: Array<[number, Array<[number, number]>, string, number]> = [
    // [addr, memory entries, expected text, expected len]
    [0x8000, [[0x8000, 0x18], [0x8001, 0x02]], 'JR 8004h', 2], // forward
    [0x8000, [[0x8000, 0x18], [0x8001, 0x00]], 'JR 8002h', 2], // to the next instruction
    [0x8000, [[0x8000, 0x18], [0x8001, 0xfc]], 'JR 7ffeh', 2], // backward (-4)
    [0x8000, [[0x8000, 0x20], [0x8001, 0x80]], 'JR NZ,7f82h', 2], // -128
    [0x8010, [[0x8010, 0x10], [0x8011, 0xfe]], 'DJNZ 8010h', 2], // loop to self
    [0x8100, [[0x8100, 0x30], [0x8101, 0x7f]], 'JR NC,8181h', 2], // JR cc, +127
    [0x8000, [[0x8000, 0x10], [0x8001, 0x80]], 'DJNZ 7f82h', 2],
    // 16-bit wrap: target = (0xffff + 2 + 2) mod 0x10000
    [0xffff, [[0xffff, 0x18], [0x0000, 0x02]], 'JR 0003h', 2],
    // rel8 base includes the prefix: DD 18 is 3 bytes, target = addr + 3 + d
    [0x8000, [[0x8000, 0xdd], [0x8001, 0x18], [0x8002, 0x02]], 'JR 8005h', 3],
  ];
  for (const [addr, entries, text, len] of cases) {
    it(`${stream(entries.map(([a, b]) => b))} @${hx(addr)} → ${text}`, () => {
      expect(disasmOne(mapReader(entries), addr)).toEqual({ text, len });
    });
  }
});

describe('disasm — undefined opcodes and lone prefixes', () => {
  const cases: Array<[number[], string, number]> = [
    // ED with an undefined op: raw bytes, len 2 (mirrors the CPU's consumption)
    [[0xed, 0x71], 'edh 71h', 2],
    [[0xed, 0x74], 'edh 74h', 2],
    [[0xed, 0x7c], 'edh 7ch', 2],
    // a lone prefix whose following byte is also a prefix / undefined:
    // DD/FD consume prefix + byte and stop (execMain's prefix guard)
    [[0xdd, 0xdd], 'ddh ddh', 2],
    [[0xdd, 0xed], 'ddh edh', 2],
    [[0xfd, 0xfd], 'fdh fdh', 2],
    [[0xfd, 0xed], 'fdh edh', 2],
    [[0xed, 0xed], 'edh edh', 2],
    // the CB table has no undefined entries, so CB always decodes:
    // CB CB is SET 1,E (bit field 1, register field 3 = E)
    [[0xcb, 0xcb], 'SET 1,E', 2],
  ];
  for (const [bytes, text, len] of cases) {
    it(`${stream(bytes)} → ${text}`, () => {
      expect(one(bytes)).toEqual({ text, len });
    });
  }
});

describe('disasm — round-trip against the golden-tested assembler', () => {
  it('assemble → disasm walk matches hand-computed text', () => {
    const source = [
      'start: ld hl,0x1234',
      '       ld (hl),a',
      '       add hl,bc',
      '       djnz start',
      '       jr start',
      '       ld a,(hl)',
      '       inc de',
      '       nop',
    ].join('\n');
    const r = assemble(source, { origin: ORG });
    expect(r.errors).toEqual([]);
    // Hand-computed encodings: djnz at 0x8005 → d = 0x8000-0x8007 = -7 = 0xf9;
    // jr at 0x8007 → d = 0x8000-0x8009 = -9 = 0xf7.
    expect(r.bytes).toEqual([
      0x21, 0x34, 0x12, 0x77, 0x09, 0x10, 0xf9, 0x18, 0xf7, 0x7e, 0x13, 0x00,
    ]);

    const read = programReader(r.bytes, r.origin);
    const expected: Array<[string, number]> = [
      ['LD HL,1234h', 3],
      ['LD (HL),A', 1],
      ['ADD HL,BC', 1],
      ['DJNZ 8000h', 2],
      ['JR 8000h', 2],
      ['LD A,(HL)', 1],
      ['INC DE', 1],
      ['NOP', 1],
    ];
    let addr = r.origin;
    for (const [text, len] of expected) {
      expect(disasmOne(read, addr)).toEqual({ text, len });
      addr += len;
    }
    // The walk consumes exactly the program: every len lines up with the
    // instruction boundaries the assembler produced.
    expect(addr).toBe(r.origin + r.bytes.length);
  });

  it('db-injected undefined bytes render raw and keep the stream resynchronised', () => {
    const r = assemble('db 0xed, 0x71\ndb 0xdd, 0xdd', { origin: ORG });
    expect(r.errors).toEqual([]);
    expect(r.bytes).toEqual([0xed, 0x71, 0xdd, 0xdd]);
    const read = programReader(r.bytes, r.origin);
    expect(disasmOne(read, ORG)).toEqual({ text: 'edh 71h', len: 2 });
    expect(disasmOne(read, ORG + 2)).toEqual({ text: 'ddh ddh', len: 2 });
  });
});

// =============================================================================
// M3.2 phase 2 — label resolution
// =============================================================================
//
// Expectations are written from the spec, never by snapshotting the output:
//   - which operands resolve: the opcode table's ADDR16()/REL() flags mark the
//     addr:true operands (JP/CALL nn, JR/DJNZ targets, the (nn) memory-transfer
//     forms, LD rr,nn — the table gives it the same ADDR16 flag JP uses);
//     IMM8/FIX operands carry no flag, so ports, RST tokens and 8-bit
//     immediates never resolve;
//   - how they render: the label name replaces the hex16 value when the target
//     address is known; unknown addresses stay hex exactly as in M3.1; the
//     (nn) presentation set keeps its parentheses around the name; rel8 renders
//     its TARGET address (addr + len + d, wrapped) and that target resolves;
//   - resolution rules from src/disasm.ts's module header: addresses masked to
//     16 bits, last definition wins on alias collisions, EQU symbols resolve
//     like labels (they live in the same symbol table), and labels-off output
//     is byte-identical to M3.1.

/** Disassemble `bytes` placed at `addr` with a symbol table (labels on). */
function oneL(bytes: number[], labels: Map<string, number>, addr = ORG): ReturnType<typeof disasmOne> {
  return disasmOne(programReader(bytes, addr), addr, labels);
}

/** Disassemble an explicit entry stream at `addr` with a symbol table. */
function oneLE(addr: number, entries: Array<[number, number]>, labels: Map<string, number>): ReturnType<typeof disasmOne> {
  return disasmOne(mapReader(entries), addr, labels);
}

/**
 * Shared symbol table for the hand-written cases. Addresses chosen so every
 * expected text below is hand-computable: imm16 = lo | hi<<8, rel8 target =
 * addr + len + d.
 */
const SYMS: Map<string, number> = new Map([
  ['start', 0x8000],
  ['loop', 0x8004],
  ['near', 0x8010],
  ['buf', 0x1234],
  ['end', 0x4000],
]);

describe('disasm — label resolution: JP/CALL targets', () => {
  // JP/CALL nn carry ADDR16() (opcode-table.ts: the 0xC0-0xFF family loop,
  // case 2/3/4, plus the explicit 0xc3/0xcd entries) — the bare target renders
  // the label name when known. cc names follow the same parity-bit split as
  // M3.1 (op bit 5 selects PO/PE/P/M vs NZ/Z/NC/C; code = bits 3-4).
  const cases: Array<[number[], string]> = [
    [[0xc3, 0x00, 0x80], 'JP start'],
    [[0xc3, 0x04, 0x80], 'JP loop'],
    [[0xc3, 0x34, 0x12], 'JP buf'],
    [[0xc3, 0x00, 0x40], 'JP end'],
    [[0xc2, 0x00, 0x80], 'JP NZ,start'],
    [[0xca, 0x04, 0x80], 'JP Z,loop'],
    [[0xd2, 0x34, 0x12], 'JP NC,buf'],
    [[0xda, 0x00, 0x40], 'JP C,end'],
    [[0xe2, 0x00, 0x80], 'JP PO,start'],
    [[0xea, 0x04, 0x80], 'JP PE,loop'],
    [[0xf2, 0x34, 0x12], 'JP P,buf'],
    [[0xfa, 0x00, 0x40], 'JP M,end'],
    [[0xcd, 0x00, 0x80], 'CALL start'],
    [[0xcc, 0x04, 0x80], 'CALL Z,loop'],
    [[0xdc, 0x34, 0x12], 'CALL C,buf'],
    [[0xec, 0x00, 0x80], 'CALL PE,start'],
    [[0xfc, 0x04, 0x80], 'CALL M,loop'],
  ];
  for (const [bytes, text] of cases) {
    it(`${stream(bytes)} → ${text}`, () => {
      expect(oneL(bytes, SYMS)).toEqual({ text, len: bytes.length });
    });
  }
});

describe('disasm — label resolution: JR/DJNZ targets', () => {
  // REL operands carry addr:true, so the rel8 TARGET address (addr + len + d,
  // wrapped — not the displacement byte) resolves against the symbol table.
  const cases: Array<[number, Array<[number, number]>, string, number]> = [
    // forward: 0x8000 + 2 + 2 = 0x8004 = loop
    [0x8000, [[0x8000, 0x18], [0x8001, 0x02]], 'JR loop', 2],
    // backward: 0x8002 + 2 - 4 = 0x8000 = start
    [0x8002, [[0x8002, 0x18], [0x8003, 0xfc]], 'JR start', 2],
    [0x8000, [[0x8000, 0x20], [0x8001, 0x02]], 'JR NZ,loop', 2],
    [0x8000, [[0x8000, 0x38], [0x8001, 0x02]], 'JR C,loop', 2],
    // DJNZ at loop itself, d = -2: target = 0x8006 - 2 = 0x8004 (loop to self)
    [0x8004, [[0x8004, 0x10], [0x8005, 0xfe]], 'DJNZ loop', 2],
    [0x8000, [[0x8000, 0x10], [0x8001, 0x0e]], 'DJNZ near', 2], // 0x8002 + 14 = 0x8010
    // 16-bit wrap: (0xffff + 2 + 2) mod 0x10000 = 0x0003 = low
    [0xffff, [[0xffff, 0x18], [0x0000, 0x02]], 'JR low', 2],
    // the rel8 base includes the prefix: DD 18 is 3 bytes, target = 0x8003 + 1
    [0x8000, [[0x8000, 0xdd], [0x8001, 0x18], [0x8002, 0x01]], 'JR loop', 3],
  ];
  const WRAP: Map<string, number> = new Map([['low', 0x0003]]);
  for (const [addr, entries, text, len] of cases) {
    const labels = addr === 0xffff ? WRAP : SYMS;
    it(`${stream(entries.map(([a, b]) => b))} @${hx(addr)} → ${text}`, () => {
      expect(oneLE(addr, entries, labels)).toEqual({ text, len });
    });
  }
});

describe('disasm — label resolution: (nn) forms keep parentheses', () => {
  // The (nn) presentation set (main 22/2a/32/3a, ED 43/4b/53/5b/63/6b/73/7b)
  // wraps the resolved name in parentheses — the opcode byte discriminates, and
  // the same bytes elsewhere carry no immediate, so the wrap is unambiguous.
  const cases: Array<[number[], string]> = [
    [[0x22, 0x34, 0x12], 'LD (buf),HL'],
    [[0x22, 0x00, 0x80], 'LD (start),HL'],
    [[0x2a, 0x34, 0x12], 'LD HL,(buf)'],
    [[0x2a, 0x00, 0x40], 'LD HL,(end)'],
    [[0x32, 0x34, 0x12], 'LD (buf),A'],
    [[0x3a, 0x34, 0x12], 'LD A,(buf)'],
    [[0xed, 0x43, 0x34, 0x12], 'LD (buf),BC'],
    [[0xed, 0x4b, 0x34, 0x12], 'LD BC,(buf)'],
    [[0xed, 0x53, 0x34, 0x12], 'LD (buf),DE'],
    [[0xed, 0x5b, 0x34, 0x12], 'LD DE,(buf)'],
    [[0xed, 0x63, 0x34, 0x12], 'LD (buf),HL'],
    [[0xed, 0x6b, 0x34, 0x12], 'LD HL,(buf)'],
    [[0xed, 0x73, 0x34, 0x12], 'LD (buf),SP'],
    [[0xed, 0x7b, 0x34, 0x12], 'LD SP,(buf)'],
  ];
  for (const [bytes, text] of cases) {
    it(`${stream(bytes)} → ${text}`, () => {
      expect(oneL(bytes, SYMS)).toEqual({ text, len: bytes.length });
    });
  }
});

describe('disasm — label resolution: LD rr,nn immediates', () => {
  // The table gives every LD rr,nn the same ADDR16() operand JP/CALL use
  // (put(0x01 + b, 'LD', 3, 0, [PAIR(4), ADDR16()])), and the resolution rule
  // covers every addr:true operand — so these resolve like JP targets (as real
  // disassemblers also show `ld hl,buffer`), while imm8 never carries the flag.
  const cases: Array<[number[], string]> = [
    [[0x01, 0x00, 0x80], 'LD BC,start'],
    [[0x11, 0x04, 0x80], 'LD DE,loop'],
    [[0x21, 0x34, 0x12], 'LD HL,buf'],
    [[0x31, 0x00, 0x40], 'LD SP,end'],
  ];
  for (const [bytes, text] of cases) {
    it(`${stream(bytes)} → ${text}`, () => {
      expect(oneL(bytes, SYMS)).toEqual({ text, len: bytes.length });
    });
  }
});

describe('disasm — label resolution: DD/FD indexed forms', () => {
  // LD IX,nn / LD (nn),IX / LD IX,(nn) are INDEXED_16BIT entries reusing the
  // main 0x21/0x22/0x2a table rows, so their imm16 operands resolve the same
  // way; delegated ops (DD/FD + a non-indexed main opcode) keep the unprefixed
  // text and resolve their operands identically.
  const cases: Array<[number[], string]> = [
    [[0xdd, 0x21, 0x00, 0x80], 'LD IX,start'],
    [[0xfd, 0x21, 0x04, 0x80], 'LD IY,loop'],
    [[0xdd, 0x22, 0x34, 0x12], 'LD (buf),IX'],
    [[0xfd, 0x22, 0x34, 0x12], 'LD (buf),IY'],
    [[0xdd, 0x2a, 0x34, 0x12], 'LD IX,(buf)'],
    [[0xfd, 0x2a, 0x00, 0x40], 'LD IY,(end)'],
    [[0xdd, 0x01, 0x00, 0x80], 'LD BC,start'], // delegated: LD BC,nn text, resolved operand
    [[0xfd, 0x11, 0x04, 0x80], 'LD DE,loop'],
  ];
  for (const [bytes, text] of cases) {
    it(`${stream(bytes)} → ${text}`, () => {
      expect(oneL(bytes, SYMS)).toEqual({ text, len: bytes.length });
    });
  }
});

describe('disasm — label resolution: unknown targets stay hex', () => {
  // An address with no symbol renders exactly the M3.1 hex16 — the name only
  // replaces hex when the address is known.
  const cases: Array<[number[], string]> = [
    [[0xc3, 0x99, 0x99], 'JP 9999h'],
    [[0x22, 0x99, 0x99], 'LD (9999h),HL'],
    [[0x2a, 0x99, 0x99], 'LD HL,(9999h)'],
    [[0x21, 0x99, 0x99], 'LD HL,9999h'],
  ];
  for (const [bytes, text] of cases) {
    it(`${stream(bytes)} → ${text}`, () => {
      expect(oneL(bytes, SYMS)).toEqual({ text, len: bytes.length });
    });
  }

  it('an unknown rel8 target stays hex', () => {
    // 0x8000 + 2 + 6 = 0x8008 — no symbol there.
    expect(oneLE(0x8000, [[0x8000, 0x18], [0x8001, 0x06]], SYMS)).toEqual({ text: 'JR 8008h', len: 2 });
  });
});

describe('disasm — label resolution: EQU symbols', () => {
  it('an EQU symbol alone resolves like a label', () => {
    const r = assemble('buf equ 0x8010\njp buf', { origin: ORG });
    expect(r.errors).toEqual([]);
    expect(r.labels.get('buf')).toBe(0x8010);
    // jp buf at 0x8000 → c3 10 80.
    expect(r.bytes).toEqual([0xc3, 0x10, 0x80]);
    expect(disasmOne(programReader(r.bytes, r.origin), ORG, r.labels)).toEqual({ text: 'JP buf', len: 3 });
  });

  it('EQU expressions, mixed with labels and a port imm, resolve correctly', () => {
    const r = assemble([
      'buf   equ 0x8010',
      'port  equ 0x34',
      'half  equ buf/2',
      '      jp buf',
      '      call half',
      '      out (port),a',
      '      ld hl,buf',
    ].join('\n'), { origin: ORG });
    expect(r.errors).toEqual([]);
    expect(r.labels.get('buf')).toBe(0x8010);
    expect(r.labels.get('half')).toBe(0x4008); // 0x8010 / 2
    // Hand-computed encodings: jp buf at 0x8000 → c3 10 80; call half at
    // 0x8003 → cd 08 40 (0x4008 little-endian); out (port),a at 0x8006 →
    // d3 34; ld hl,buf at 0x8008 → 21 10 80.
    expect(r.bytes).toEqual([0xc3, 0x10, 0x80, 0xcd, 0x08, 0x40, 0xd3, 0x34, 0x21, 0x10, 0x80]);

    const read = programReader(r.bytes, r.origin);
    const expected: Array<[string, number]> = [
      ['JP buf', 3],
      ['CALL half', 3],
      ['OUT (34h),A', 2], // port byte is imm8 — never resolves
      ['LD HL,buf', 3],
    ];
    let addr = r.origin;
    for (const [text, len] of expected) {
      expect(disasmOne(read, addr, r.labels)).toEqual({ text, len });
      addr += len;
    }
    expect(addr).toBe(r.origin + r.bytes.length);
  });
});

describe('disasm — label resolution: ports, RST and imm8 never resolve', () => {
  // Only addr:true operands resolve. Port bytes are IMM8, RST targets are
  // fixed tokens, and ED (C) I/O carries no immediate — a symbol at the same
  // value must NOT leak into the rendering.
  const PSEUDO: Map<string, number> = new Map([
    ['p34', 0x0034],
    ['zero', 0x0000],
    ['v28', 0x0028],
  ]);
  const cases: Array<[number[], string]> = [
    [[0xd3, 0x34], 'OUT (34h),A'], // not OUT (p34),A
    [[0xdb, 0x34], 'IN A,(34h)'],
    [[0x3e, 0x34], 'LD A,34h'],    // imm8 operand: no addr flag
    [[0xc7], 'RST 00h'],           // fixed token, even with 'zero' at 0x0000
    [[0xef], 'RST 28h'],           // even with 'v28' at 0x0028
    [[0xed, 0x79], 'OUT (C),A'],   // no immediate at all
  ];
  for (const [bytes, text] of cases) {
    it(`${stream(bytes)} → ${text}`, () => {
      expect(oneL(bytes, PSEUDO)).toEqual({ text, len: bytes.length });
    });
  }
});

describe('disasm — label resolution: aliases and 16-bit masking', () => {
  it('several names at one address: the last definition wins', () => {
    const two: Map<string, number> = new Map([['first', 0x8000], ['second', 0x8000]]);
    expect(oneL([0xc3, 0x00, 0x80], two)).toEqual({ text: 'JP second', len: 3 });
    const three: Map<string, number> = new Map([['a1', 0x8000], ['a2', 0x8000], ['a3', 0x8000]]);
    expect(oneL([0xc3, 0x00, 0x80], three)).toEqual({ text: 'JP a3', len: 3 });
  });

  it('two labels on one line resolve to the last one', () => {
    const r = assemble('start: loop: nop\njr start', { origin: ORG });
    expect(r.errors).toEqual([]);
    expect(r.labels.get('start')).toBe(ORG);
    expect(r.labels.get('loop')).toBe(ORG);
    // jr start at 0x8001 → d = 0x8000 - 0x8003 = -3 = 0xfd; the target 0x8000
    // carries both names, and the last definition (loop) wins.
    expect(r.bytes).toEqual([0x00, 0x18, 0xfd]);
    expect(disasmOne(programReader(r.bytes, r.origin), ORG + 1, r.labels))
      .toEqual({ text: 'JR loop', len: 2 });
  });

  it('symbol values beyond 16 bits mask into range', () => {
    // Both mask directions of the documented rule: a label value above 0xffff
    // indexes its low 16 bits, and the operand lookup masks the same way.
    expect(oneL([0xc3, 0x00, 0x80], new Map([['high', 0x18000]])))
      .toEqual({ text: 'JP high', len: 3 }); // 0x18000 & 0xffff = 0x8000
    expect(oneL([0xc3, 0x00, 0x00], new Map([['low', 0x10000]])))
      .toEqual({ text: 'JP low', len: 3 }); // 0x10000 & 0xffff = 0x0000
  });

  it('an EQU value beyond 16 bits masks through the assembler', () => {
    const r = assemble('high equ 0x18000\njp 0x8000', { origin: ORG });
    expect(r.errors).toEqual([]);
    expect(r.labels.get('high')).toBe(0x18000);
    expect(r.bytes).toEqual([0xc3, 0x00, 0x80]);
    expect(disasmOne(programReader(r.bytes, r.origin), ORG, r.labels))
      .toEqual({ text: 'JP high', len: 3 });
  });
});

describe('disasm — labels-off output is M3.1-identical', () => {
  // The same instruction streams as the resolution blocks above, but without a
  // symbol table: every addr:true operand falls back to pure hex16, and an
  // empty map behaves exactly like the argument-less call.
  const cases: Array<[number[], string, number]> = [
    [[0xc3, 0x00, 0x80], 'JP 8000h', 3],
    [[0x22, 0x34, 0x12], 'LD (1234h),HL', 3],
    [[0x2a, 0x00, 0x40], 'LD HL,(4000h)', 3],
    [[0x21, 0x00, 0x80], 'LD HL,8000h', 3],
    [[0xdd, 0x21, 0x00, 0x80], 'LD IX,8000h', 4],
    [[0xed, 0x63, 0x34, 0x12], 'LD (1234h),HL', 4],
  ];
  for (const [bytes, text, len] of cases) {
    it(`${stream(bytes)} → ${text} (no labels)`, () => {
      expect(one(bytes)).toEqual({ text, len });
      expect(disasmOne(programReader(bytes, ORG), ORG, new Map())).toEqual({ text, len });
    });
  }
});

describe('disasm — label resolution over assembled programs', () => {
  it('assemble → disasm walk with labels matches hand-computed text', () => {
    const source = [
      'buf     equ 0x8100',
      'start:  ld hl,(buf)',
      '        jp start',
      '        jr nz,loop',
      '        ld (buf),a',
      'loop:   djnz loop',
      '        nop',
    ].join('\n');
    const r = assemble(source, { origin: ORG });
    expect(r.errors).toEqual([]);
    // Hand-computed encodings: ld hl,(buf) at 0x8000 → 2a 00 81; jp start at
    // 0x8003 → c3 00 80; jr nz,loop at 0x8006 → d = 0x800b - 0x8008 = 3 →
    // 20 03; ld (buf),a at 0x8008 → 32 00 81; djnz loop at 0x800b →
    // d = 0x800b - 0x800d = -2 = 0xfe → 10 fe; nop at 0x800d → 00.
    expect(r.bytes).toEqual([
      0x2a, 0x00, 0x81, 0xc3, 0x00, 0x80, 0x20, 0x03,
      0x32, 0x00, 0x81, 0x10, 0xfe, 0x00,
    ]);
    expect(r.labels.get('buf')).toBe(0x8100);
    expect(r.labels.get('start')).toBe(ORG);
    expect(r.labels.get('loop')).toBe(ORG + 0x0b);

    const read = programReader(r.bytes, r.origin);
    const expected: Array<[string, number]> = [
      ['LD HL,(buf)', 3],
      ['JP start', 3],
      ['JR NZ,loop', 2],
      ['LD (buf),A', 3],
      ['DJNZ loop', 2],
      ['NOP', 1],
    ];
    let addr = r.origin;
    for (const [text, len] of expected) {
      expect(disasmOne(read, addr, r.labels)).toEqual({ text, len });
      addr += len;
    }
    // The walk consumes exactly the program: every len lines up with the
    // instruction boundaries the assembler produced.
    expect(addr).toBe(r.origin + r.bytes.length);
  });
});

// =============================================================================
// M3.3 phase 2 — range API for the memory pane
// =============================================================================
//
// Expectations are written from the spec (the range semantics documented in
// src/disasm.ts's module header), never by snapshotting the implementation:
//   - coverage: disasmRange(read, start, end) covers the half-open window
//     [start, end), 16-bit masked — a wrapped window (start > end) works too;
//     every instruction that STARTS inside the window is included whole, even
//     when its bytes run past `end` (the reader fetches them; an image is
//     zero-filled beyond its end), so no entry is ever cut mid-instruction;
//   - start === end yields the empty array;
//   - readers: a callback or a plain Uint8Array image, both 16-bit indexed;
//   - labels: the symbol table is inverted once per range, and resolution
//     behaves exactly as in disasmOne() (M3.2 rules);
//   - round-trip: assemble → disasmRange → re-assemble → identical bytes,
//     with the number-format normalization the phase-1 note calls for (the
//     disassembler renders `05h`/`8000h`; tokens.ts accepts only
//     decimal/0x/0b, so `NNh` → `0xNN` before re-assembling). Delegated
//     DD/FD ops (which render unprefixed by design) and raw-byte undefined
//     renderings are excluded from the byte-identical round-trip — they are
//     not re-encodable, and the exhaustive corpus stays in M5.

describe('disasmRange — window semantics', () => {
  // Program 1 reused below: ld hl / ld (hl),a / add hl,bc / ld de / djnz /
  // jr nz / call / jp z / ret / nop — encodings hand-computed in the
  // round-trip suite; here only the byte layout matters.
  const prog = [
    0x21, 0x34, 0x12, // 0x8000 LD HL,1234h   (3)
    0x77,             // 0x8003 LD (HL),A     (1)
    0x09,             // 0x8004 ADD HL,BC     (1)
    0x11, 0x00, 0x80, // 0x8005 LD DE,8000h   (3)
    0x10, 0xfe,       // 0x8008 DJNZ 8008h    (2, d = -2)
    0x20, 0xf4,       // 0x800a JR NZ,8000h   (2)
    0xcd, 0x00, 0x80, // 0x800c CALL 8000h    (3)
    0xca, 0x08, 0x80, // 0x800f JP Z,8008h    (3)
    0xc9,             // 0x8012 RET           (1)
    0x00,             // 0x8013 NOP           (1)
  ];
  const read = programReader(prog, ORG);

  it('start === end yields the empty array', () => {
    expect(disasmRange(read, ORG, ORG)).toEqual([]);
    expect(disasmRange(read, 0x0000, 0x0000)).toEqual([]);
  });

  it('a window covering the whole program tiles it exactly', () => {
    const entries = disasmRange(read, ORG, ORG + prog.length);
    let addr = ORG;
    for (const e of entries) {
      expect(e.addr).toBe(addr);
      addr = (addr + e.len) & 0xffff;
    }
    expect(addr).toBe(ORG + prog.length);
    // Every entry agrees with disasmOne() at its address (same core, wired
    // through the range loop).
    for (const e of entries) {
      expect(disasmOne(read, e.addr)).toEqual({ text: e.text, len: e.len });
    }
    expect(entries.map((e) => e.text)).toEqual([
      'LD HL,1234h', 'LD (HL),A', 'ADD HL,BC', 'LD DE,8000h',
      'DJNZ 8008h', 'JR NZ,8000h', 'CALL 8000h', 'JP Z,8008h',
      'RET', 'NOP',
    ]);
  });

  it('a sub-window includes only instructions starting inside it', () => {
    // [0x8004, 0x800a): ADD HL,BC / LD DE,8000h / DJNZ 8008h — the JR at
    // 0x800a starts AT `end`, so it is outside the half-open window.
    const entries = disasmRange(read, 0x8004, 0x800a);
    expect(entries).toEqual([
      { addr: 0x8004, text: 'ADD HL,BC', len: 1 },
      { addr: 0x8005, text: 'LD DE,8000h', len: 3 },
      { addr: 0x8008, text: 'DJNZ 8008h', len: 2 },
    ]);
  });

  it('an instruction straddling end is included whole, once', () => {
    // [0x8000, 0x8002) cuts the 3-byte LD HL,1234h: the entry keeps its full
    // len (bytes past `end` are fetched), and the LD (HL),A at 0x8003 is not
    // decoded (it starts outside the window).
    expect(disasmRange(read, 0x8000, 0x8002)).toEqual([
      { addr: 0x8000, text: 'LD HL,1234h', len: 3 },
    ]);
    // Same for a window starting mid-instruction (0x8006 is the high byte of
    // LD DE,8000h — it decodes as whatever the bytes there spell: 0x00 = NOP,
    // 0x80 = ADD A,B), and the straddle rule applies at the far end.
    expect(disasmRange(read, 0x8006, 0x800b)).toEqual([
      { addr: 0x8006, text: 'NOP', len: 1 },
      { addr: 0x8007, text: 'ADD A,B', len: 1 },
      { addr: 0x8008, text: 'DJNZ 8008h', len: 2 },
      { addr: 0x800a, text: 'JR NZ,8000h', len: 2 }, // runs to 0x800c, past end
    ]);
  });

  it('a wrapped window (start > end) covers the 16-bit circle', () => {
    // LD HL,1234h laid out across the wrap: 0xffff:21, 0x0000:34, 0x0001:12,
    // then NOPs at 0x0002/0x0003.
    const wrap = mapReader([
      [0xffff, 0x21], [0x0000, 0x34], [0x0001, 0x12],
      [0x0002, 0x00], [0x0003, 0x00],
    ]);
    // [0xffff, 0x0003) = 4 bytes: the 3-byte instruction (straddling the
    // wrap) then one NOP.
    expect(disasmRange(wrap, 0xffff, 0x0003)).toEqual([
      { addr: 0xffff, text: 'LD HL,1234h', len: 3 },
      { addr: 0x0002, text: 'NOP', len: 1 },
    ]);
    // A size-1 window on a 3-byte instruction: the entry is included whole and
    // the consumed counter bounds the loop — no decoding past 0x0001.
    expect(disasmRange(wrap, 0xffff, 0x0000)).toEqual([
      { addr: 0xffff, text: 'LD HL,1234h', len: 3 },
    ]);
  });

  it('start/end are masked to 16 bits', () => {
    const a = disasmRange(read, ORG, ORG + 4);
    const b = disasmRange(read, 0x18000, 0x18004); // same addresses, masked
    expect(b).toEqual(a);
  });
});

describe('disasmRange — reader forms', () => {
  // The M3.3 contract: a callback (16-bit wrapped) or a plain Uint8Array image
  // (16-bit indexed, reads past its end return 0).
  const prog = [0x21, 0x34, 0x12, 0x77, 0x09, 0x00]; // LD HL / LD (HL),A / ADD / NOP
  const fromMap = programReader(prog, ORG);

  it('a Uint8Array image decodes identically to a callback reader', () => {
    const img = new Uint8Array(0x10000);
    img.set(prog, ORG);
    expect(disasmRange(img, ORG, ORG + prog.length))
      .toEqual(disasmRange(fromMap, ORG, ORG + prog.length));
  });

  it('reads past the end of an image return 0', () => {
    // A truncated LD HL,nn (image holds only the opcode + low byte): the
    // missing high byte reads as 0x00, so the instruction decodes whole.
    const img = Uint8Array.from([0x21, 0x34]);
    expect(disasmRange(img, 0, 1)).toEqual([
      { addr: 0, text: 'LD HL,0034h', len: 3 },
    ]);
  });
});

describe('disasmRange — label resolution over a range', () => {
  // The symbol table is inverted once for the whole window; resolution follows
  // the M3.2 rules exactly (known target → name, unknown → hex16, imm8/ports/
  // RST never resolve).
  const source = [
    'buf     equ 0x1234',
    'start:  ld hl,(buf)',
    '        jp start',
    '        jr nz,loop',
    '        ld (buf),a',
    'loop:   djnz loop',
    '        out (0x34),a',
    '        nop',
  ].join('\n');
  const r = assemble(source, { origin: ORG });
  expect(r.errors).toEqual([]);
  // Addresses: ld hl,(buf) 0x8000 (3) / jp start 0x8003 (3) / jr nz,loop
  // 0x8006 (2, d = 0x800b-0x8008 = 3) / ld (buf),a 0x8008 (3) / djnz loop
  // 0x800b (2, d = -2) / out (0x34),a 0x800d (2) / nop 0x800f (1).
  expect(r.bytes).toEqual([
    0x2a, 0x34, 0x12, 0xc3, 0x00, 0x80, 0x20, 0x03,
    0x32, 0x34, 0x12, 0x10, 0xfe, 0xd3, 0x34, 0x00,
  ]);
  const read = programReader(r.bytes, r.origin);

  it('labels resolve across the whole window', () => {
    const entries = disasmRange(read, r.origin, r.origin + r.bytes.length, r.labels);
    expect(entries.map((e) => e.text)).toEqual([
      'LD HL,(buf)', 'JP start', 'JR NZ,loop', 'LD (buf),A',
      'DJNZ loop', 'OUT (34h),A', 'NOP',
    ]);
  });

  it('a sub-window resolves the same way; unknown targets stay hex', () => {
    const entries = disasmRange(read, 0x8006, 0x800b, r.labels);
    expect(entries).toEqual([
      { addr: 0x8006, text: 'JR NZ,loop', len: 2 },
      { addr: 0x8008, text: 'LD (buf),A', len: 3 },
    ]);
    // Same bytes, no symbol table: pure hex16 (the (nn) form keeps its
    // parentheses; 0x1234 has no name when labels are off).
    expect(disasmRange(read, 0x8000, 0x8003)).toEqual([
      { addr: 0x8000, text: 'LD HL,(1234h)', len: 3 },
    ]);
  });
});

describe('disasmRange — round-trip: assemble → disasm → re-assemble', () => {
  // The quick sanity pass the PLAN asks for: over a set of assembled programs,
  // disasmRange tiles the program, every entry agrees with disasmOne(), and
  // the disassembled text — after number-format normalization (`05h` → `0x05`,
  // the M3.3 phase-1 note: tokens.ts accepts only decimal/0x/0b) — re-assembles
  // to identical bytes. Excluded by design: delegated DD/FD ops (rendered
  // unprefixed, so the prefix byte is not recoverable) and raw-byte undefined
  // renderings (not re-encodable); the exhaustive corpus stays in M5.

  /**
   * One round trip: assemble `source` (expecting the hand-computed
   * `expectedBytes`), walk disasmRange over the whole program, re-assemble the
   * normalized text at the same origin, and require identical bytes.
   */
  function roundTrip(source: string, expectedBytes: number[]): void {
    const r = assemble(source, { origin: ORG });
    expect(r.errors).toEqual([]);
    expect(r.bytes).toEqual(expectedBytes);

    const read = programReader(r.bytes, r.origin);
    const entries = disasmRange(read, r.origin, r.origin + r.bytes.length);

    // Tiling: the entries cover the program exactly, and each agrees with
    // disasmOne() at its address.
    let addr = r.origin;
    for (const e of entries) {
      expect(e.addr).toBe(addr);
      expect(disasmOne(read, e.addr)).toEqual({ text: e.text, len: e.len });
      addr = (addr + e.len) & 0xffff;
    }
    expect(addr).toBe(r.origin + r.bytes.length);

    // Re-assemble the normalized text at the same origin: identical bytes.
    const text = entries
      .map((e) => e.text.replace(/([0-9a-f]+)h\b/g, (_m, d: string) => `0x${d}`))
      .join('\n');
    const r2 = assemble(text, { origin: r.origin });
    expect(r2.errors).toEqual([]);
    expect(r2.bytes).toEqual(r.bytes);
  }

  it('main table + flow control (labels, jr/djnz, (nn) forms)', () => {
    // Hand-computed: djnz at 0x8008 → d = 0x8008-0x800a = -2 = 0xfe;
    // jr nz at 0x800a → d = 0x8000-0x800c = -12 = 0xf4.
    roundTrip(
      [
        'start:  ld hl,0x1234', // 21 34 12   @0x8000
        '        ld (hl),a',    // 77         @0x8003
        '        add hl,bc',    // 09         @0x8004
        '        ld de,0x8000', // 11 00 80   @0x8005
        'loop:   djnz loop',    // 10 fe      @0x8008
        '        jr nz,start',  // 20 f4      @0x800a
        '        call start',   // cd 00 80   @0x800c
        '        jp z,loop',    // ca 08 80   @0x800f
        '        ret',          // c9         @0x8012
        '        nop',          // 00         @0x8013
      ].join('\n'),
      [
        0x21, 0x34, 0x12, 0x77, 0x09, 0x11, 0x00, 0x80,
        0x10, 0xfe, 0x20, 0xf4, 0xcd, 0x00, 0x80, 0xca,
        0x08, 0x80, 0xc9, 0x00,
      ],
    );
  });

  it('CB shifts/bit ops + ED block/transfer/port instructions', () => {
    // Hand-computed: bit 3,(hl) = cb 40|3*8|6 = cb 5e; set 7,a = cb c0|7*8|7
    // = cb ff; sbc hl,sp = ed 42+3*10 = ed 72; ld (0x1234),bc = ed 43 34 12;
    // ld bc,(0x4000) = ed 4b 00 40; rst 0x10 = c7|0x10 = d7.
    roundTrip(
      [
        '        ld b,0x05',      // 06 05        @0x8000
        '        rlc b',          // cb 00        @0x8002
        '        bit 3,(hl)',     // cb 5e        @0x8004
        '        set 7,a',        // cb ff        @0x8006
        '        add a,b',        // 80           @0x8008
        '        cp (hl)',        // be           @0x8009
        '        in b,(c)',       // ed 40        @0x800a
        '        out (c),b',      // ed 41        @0x800c
        '        sbc hl,sp',      // ed 72        @0x800e
        '        adc hl,bc',      // ed 4a        @0x8010
        '        ld (0x1234),bc', // ed 43 34 12  @0x8012
        '        ld bc,(0x4000)', // ed 4b 00 40  @0x8016
        '        im 1',           // ed 56        @0x801a
        '        ldir',           // ed b0        @0x801c
        '        neg',            // ed 44        @0x801e
        '        out (0x34),a',   // d3 34        @0x8020
        '        in a,(0x00)',    // db 00        @0x8022
        '        rst 0x10',       // d7           @0x8024
        '        halt',           // 76           @0x8025
      ].join('\n'),
      [
        0x06, 0x05, 0xcb, 0x00, 0xcb, 0x5e, 0xcb, 0xff,
        0x80, 0xbe, 0xed, 0x40, 0xed, 0x41, 0xed, 0x72,
        0xed, 0x4a, 0xed, 0x43, 0x34, 0x12, 0xed, 0x4b,
        0x00, 0x40, 0xed, 0x56, 0xed, 0xb0, 0xed, 0x44,
        0xd3, 0x34, 0xdb, 0x00, 0xd7, 0x76,
      ],
    );
  });

  it('DD/FD indexed forms, (IX+d)/(IY+d) slots and DD CB ops', () => {
    // Hand-computed: dec (iy-0x01) = fd 35 ff; ld a,(ix-0x0a) = dd 7e f6;
    // bit 0,(ix-0x03) = dd cb fd 46 (displacement before the op byte);
    // rlc (ix+0x46) = dd cb 46 06 (register field ignored → code 6).
    roundTrip(
      [
        '        ld ix,0x1234',      // dd 21 34 12   @0x8000
        '        ld (0x4000),ix',    // dd 22 00 40   @0x8004
        '        ld iy,(0x4000)',    // fd 2a 00 40   @0x8008
        '        add ix,bc',         // dd 09         @0x800c
        '        add iy,iy',         // fd 29         @0x800e
        '        inc ix',            // dd 23         @0x8010
        '        dec iy',            // fd 2b         @0x8012
        '        pop ix',            // dd e1         @0x8014
        '        push iy',           // fd e5         @0x8016
        '        ex (sp),ix',        // dd e3         @0x8018
        '        ld sp,iy',          // fd f9         @0x801a
        '        inc (ix+0x05)',     // dd 34 05      @0x801c
        '        dec (iy-0x01)',     // fd 35 ff      @0x801f
        '        ld (ix+0x01),0x05', // dd 36 01 05   @0x8022
        '        ld b,(ix+0x00)',    // dd 46 00      @0x8026
        '        ld a,(ix-0x0a)',    // dd 7e f6      @0x8029
        '        ld (iy-0x02),a',    // fd 77 fe      @0x802c
        '        add a,(iy+0x02)',   // fd 86 02      @0x802f
        '        bit 0,(ix-0x03)',   // dd cb fd 46   @0x8032
        '        set 7,(iy+0x04)',   // fd cb 04 fe   @0x8036
        '        rlc (ix+0x46)',     // dd cb 46 06   @0x803a
        '        nop',               // 00            @0x803e
      ].join('\n'),
      [
        0xdd, 0x21, 0x34, 0x12, 0xdd, 0x22, 0x00, 0x40,
        0xfd, 0x2a, 0x00, 0x40, 0xdd, 0x09, 0xfd, 0x29,
        0xdd, 0x23, 0xfd, 0x2b, 0xdd, 0xe1, 0xfd, 0xe5,
        0xdd, 0xe3, 0xfd, 0xf9, 0xdd, 0x34, 0x05, 0xfd,
        0x35, 0xff, 0xdd, 0x36, 0x01, 0x05, 0xdd, 0x46,
        0x00, 0xdd, 0x7e, 0xf6, 0xfd, 0x77, 0xfe, 0xfd,
        0x86, 0x02, 0xdd, 0xcb, 0xfd, 0x46, 0xfd, 0xcb,
        0x04, 0xfe, 0xdd, 0xcb, 0x46, 0x06, 0x00,
      ],
    );
  });
});

// ============================================================================
// M5 — exhaustive assemble→disassemble round-trip corpus (PLAN M5, last item).
//
// The M3.3 roundTrip() above was the sanity pass; this corpus is exhaustive:
// every defined opcode of all three tables — plus the composed DD/FD and
// DD CB forms — is decoded from a byte stream built from the shared opcode
// table's field layout, and wherever the rendering is re-encodable the
// normalized text is re-assembled to identical bytes. On top of the
// per-opcode streams, one broad combined program round-trips as a whole
// (tiling + adjacency), and one program mixing the non-re-encodable forms
// checks tiling/resynchronisation only.
//
// Expectations are written from the spec, never snapshotted from the
// implementation:
//   - byte streams: built here from the shared table (the same table the CPU
//     and the golden-tested assembler are pinned against);
//   - expected text: composed here from the format rules in src/disasm.ts's
//     module header (uppercase mnemonics, comma-joined operands, lowercase
//     two/four-digit hex + 'h', signed (IX±d) displacements, parenthesised
//     (nn)/port operands, rel8 rendered as its target address, raw hex bytes
//     for undefined opcodes);
//   - len: the table's len semantics plus the DD/FD composition rules
//     (INDEXED_16BIT / indexedHasDisp / DD CB displacement-before-op).
//
// Documented exclusions from byte-identical re-encoding (PLAN M3.3):
//   - delegated DD/FD ops render unprefixed, so the prefix is not recoverable:
//     text/len are asserted and the re-encoding is asserted to produce the
//     unprefixed bytes (rel8 displacements recomputed for the shorter form);
//   - DD/FD 76 renders NOP (the model's timing-only NOP); `nop` re-encodes to
//     0x00, not DD 76;
//   - undefined ED slots and DD/FD + prefix-byte pairs render as raw bytes —
//     text/len (and tiling) only;
//   - ED 70 (the flag-only IN (C)): the assembler has no syntax for it;
//   - ED 63/6b (LD (nn),HL / LD HL,(nn)): the assembler emits the canonical
//     shorter main-table 0x22/0x2a — the re-encoding is asserted to be those.
// ============================================================================

/** Operand values chosen to exercise the render rules (low/high bytes differ). */
const IMMB = 0xa5;
const IMMW = 0x1234;

const REG8_NAMES = ['B', 'C', 'D', 'E', 'H', 'L', '(HL)', 'A'];
const PAIR_NAMES = ['BC', 'DE', 'HL', 'SP'];

/** Main-table opcodes whose immediate renders parenthesised (module header). */
const MAIN_PARENS8 = new Set([0xd3, 0xdb]);
const MAIN_PARENS16 = new Set([0x22, 0x2a, 0x32, 0x3a]);
const ED_PARENS16 = new Set([0x43, 0x4b, 0x53, 0x5b, 0x63, 0x6b, 0x73, 0x7b]);

/** Normalize a rendering for the assembler: 05h/8000h → 0x05/0x8000. */
function norm(text: string): string {
  return text.replace(/([0-9a-f]+)h\b/g, (_m, d: string) => `0x${d}`);
}

/** Field extraction, per the table's Operand.bit/bits semantics. */
function fld(op: number, o: Operand): number {
  return (op >> (o.bit ?? 0)) & ((1 << (o.bits ?? 3)) - 1);
}

/** Signed displacement rendering: +05h / -03h / +00h (module header). */
function dispText(d: number): string {
  const s = d & 0x80 ? d - 0x100 : d;
  return s < 0 ? `-${hx(-s)}h` : `+${hx(s)}h`;
}

/**
 * One corpus case: a byte stream, its spec-derived text and len, and the
 * bytes the normalized text must re-assemble to (default: `bytes` itself —
 * the delegated-DD/FD and canonical-form cases override it).
 */
interface CorpusCase {
  bytes: number[];
  text: string;
  len: number;
  reencoded?: number[];
}

/** Assemble one line at ORG (no errors allowed); returns its bytes. */
function asm1(text: string): number[] {
  const r = assemble(text, { origin: ORG });
  expect(r.errors).toEqual([]);
  return r.bytes;
}

/** Assert the full round trip: decode → text/len → normalize → re-assemble. */
function rt(c: CorpusCase): void {
  const d = one(c.bytes);
  expect(d.text).toBe(c.text);
  expect(d.len).toBe(c.len);
  expect(asm1(norm(d.text))).toEqual(c.reencoded ?? c.bytes);
}

/**
 * Corpus case for a MAIN-table entry. Without `ctx` this is the plain
 * rendering at ORG. With `ctx` (a DD/FD prefix) the stream carries the
 * prefix: INDEXED_16BIT ops render the HL slot as IX/IY, indexedHasDisp ops
 * gain a (IX±d) slot (displacement written after the op byte), and everything
 * else delegates to the plain rendering (the caller knows the prefix is lost).
 * Immediates use the IMMB/IMMW constants; rel8 uses d = 0, so the rendered
 * target is just addr + len.
 */
function mainCase(op: number, ctx?: { prefix: 0xdd | 0xfd; ix: string; disp?: number }): CorpusCase {
  const e = mainEntry(op)!;
  const indexed16 = ctx !== undefined && INDEXED_16BIT.includes(op);
  const hasDisp = ctx !== undefined && !indexed16 && indexedHasDisp(op);
  const bytes: number[] = [];
  if (ctx) bytes.push(ctx.prefix);
  bytes.push(op);
  if (hasDisp) bytes.push(ctx.disp ?? 0);
  const parts: string[] = [];
  for (const o of e.ops) {
    switch (o.kind) {
      case 'reg8': {
        const code = fld(op, o);
        if (code === 6) {
          parts.push(hasDisp ? `(${ctx!.ix}${dispText(ctx!.disp ?? 0)})` : '(HL)');
        } else {
          parts.push(REG8_NAMES[code]!);
        }
        break;
      }
      case 'pair': {
        const code = fld(op, o);
        parts.push(indexed16 && code === 2 ? ctx!.ix : PAIR_NAMES[code]!);
        break;
      }
      case 'cc':
        parts.push(o.names![fld(op, o)]!);
        break;
      case 'imm8': {
        bytes.push(IMMB);
        // The parens are a property of the rendering, not of the prefix:
        // indexed and delegated prefixed forms render through the same
        // main-table rules (LD (nn),IX, OUT (n),A, ...).
        parts.push(MAIN_PARENS8.has(op) ? `(${hx(IMMB)}h)` : `${hx(IMMB)}h`);
        break;
      }
      case 'imm16': {
        bytes.push(IMMW & 0xff, (IMMW >> 8) & 0xff);
        const t = `${hx((IMMW >> 8) & 0xff)}${hx(IMMW & 0xff)}h`;
        parts.push(MAIN_PARENS16.has(op) ? `(${t})` : t);
        break;
      }
      case 'rel8': {
        // d = 0; the target is addr + len (a prefixed rel8 op always delegates,
        // so its len is e.len + 1).
        bytes.push(0);
        const target = (ORG + e.len + (ctx ? 1 : 0)) & 0xffff;
        parts.push(`${hx((target >> 8) & 0xff)}${hx(target & 0xff)}h`);
        break;
      }
      case 'fixed': {
        // Under a prefix the HL slot of JP (HL) names the index register
        // (INDEXED_16BIT ops only — mirrors renderOperand in disasm.ts).
        let t = o.text!;
        if (indexed16 && t === 'HL') t = ctx!.ix;
        else if (indexed16 && t === '(HL)') t = `(${ctx!.ix})`;
        parts.push(t);
        break;
      }
      case 'bit':
        throw new Error('bit operands only occur in the CB table');
    }
  }
  return {
    bytes,
    text: e.mn + (parts.length > 0 ? ' ' + parts.join(',') : ''),
    len: e.len + (ctx ? 1 : 0) + (hasDisp ? 1 : 0),
  };
}

/**
 * Bytes the assembler produces when re-encoding a delegated DD/FD rendering:
 * the unprefixed encoding, with rel8 displacements recomputed from the
 * rendered target address. The unprefixed instruction is one byte shorter
 * than its DD/FD form, so for the d = 0 rendering the displacement becomes
 * d' = (ORG + e.len + 1) - (ORG + 2) = e.len - 1.
 */
function delegatedReencoded(op: number): number[] {
  const e = mainEntry(op)!;
  const bytes = [op];
  for (const o of e.ops) {
    if (o.kind === 'imm8') bytes.push(IMMB);
    else if (o.kind === 'imm16') bytes.push(IMMW & 0xff, (IMMW >> 8) & 0xff);
    else if (o.kind === 'rel8') {
      const target = (ORG + e.len + 1) & 0xffff;
      bytes.push((target - (ORG + 2)) & 0xff);
    }
  }
  return bytes;
}

/** Corpus case for a plain CB op (after the 0xCB prefix). */
function cbCase(op: number): CorpusCase {
  const e = cbEntry(op)!; // the CB table is fully defined
  const reg = REG8_NAMES[op & 7]!;
  const text = e.ops[0]!.kind === 'bit'
    ? `${e.mn} ${(op >> 3) & 7},${reg}`
    : `${e.mn} ${reg}`;
  return { bytes: [0xcb, op], text, len: 2 };
}

/**
 * Corpus case for a DD/FD CB d op: the displacement is fetched BEFORE the op
 * byte, and the register field is ignored — every op renders the (IX±d) slot.
 * The assembler always emits code 6 there, so ops with another register field
 * re-encode to the code-6 byte (the grouped suite below asserts that).
 */
function ddCbCase(prefix: 0xdd | 0xfd, ix: string, disp: number, cbOp: number): CorpusCase {
  const e = cbEntry(cbOp)!;
  const slot = `(${ix}${dispText(disp)})`;
  const text = e.ops[0]!.kind === 'bit'
    ? `${e.mn} ${(cbOp >> 3) & 7},${slot}`
    : `${e.mn} ${slot}`;
  return { bytes: [prefix, 0xcb, disp, cbOp], text, len: 4 };
}

/**
 * Corpus case for a defined ED op other than 0x70 (the flag-only IN (C) —
 * no assembler syntax, handled separately).
 */
function edCase(op: number): CorpusCase {
  const e = edEntry(op)!;
  const bytes = [0xed, op];
  const parts: string[] = [];
  for (const o of e.ops) {
    switch (o.kind) {
      case 'reg8':
        parts.push(REG8_NAMES[fld(op, o)]!);
        break;
      case 'pair':
        parts.push(PAIR_NAMES[fld(op, o)]!);
        break;
      case 'imm16': {
        bytes.push(IMMW & 0xff, (IMMW >> 8) & 0xff);
        const t = `${hx((IMMW >> 8) & 0xff)}${hx(IMMW & 0xff)}h`;
        parts.push(ED_PARENS16.has(op) ? `(${t})` : t);
        break;
      }
      case 'fixed':
        parts.push(o.text!);
        break;
      default:
        throw new Error(`ED table has no '${o.kind}' operands`);
    }
  }
  return {
    bytes,
    text: e.mn + (parts.length > 0 ? ' ' + parts.join(',') : ''),
    len: e.len,
  };
}

describe('M5 — exhaustive round-trip corpus', () => {
  // -- main table: every defined opcode -----------------------------------------
  describe('main table', () => {
    for (let op = 0; op <= 0xff; op++) {
      const e = mainEntry(op);
      if (!e) continue; // the four prefix bytes: covered by the CB/ED/DD suites
      it(`${hx(op)}h (${e.mn}): round-trips byte-identically`, () => {
        rt(mainCase(op));
      });
    }
  });

  // -- CB table: fully defined, all 256 slots ------------------------------------
  describe('CB table', () => {
    for (let op = 0; op <= 0xff; op++) {
      const e = cbEntry(op)!;
      it(`cb ${hx(op)}h (${e.mn}): round-trips byte-identically`, () => {
        rt(cbCase(op));
      });
    }
  });

  // -- ED table ------------------------------------------------------------------
  describe('ED table', () => {
    for (let op = 0; op <= 0xff; op++) {
      const e = edEntry(op);
      if (!e) continue; // undefined holes: the grouped raw-text suite below
      if (op === 0x70) {
        // The flag-only IN (C): the CPU executes it, the assembler has no
        // syntax for it — by design excluded from re-assembly.
        it('ed 70h (IN (C)): renders bare IN; no assembler syntax', () => {
          const d = one([0xed, 0x70]);
          expect(d.text).toBe('IN');
          expect(d.len).toBe(2);
          expect(assemble('in', { origin: ORG }).errors.length).toBeGreaterThan(0);
        });
        continue;
      }
      if (op === 0x63 || op === 0x6b) {
        // Canonical-form normalization: the assembler emits the shorter
        // main-table 0x22/0x2a for LD (nn),HL / LD HL,(nn) (the ED duplicates
        // are kept in the table/CPU but not re-emitted).
        const canonical = op === 0x63 ? 0x22 : 0x2a;
        it(`ed ${hx(op)}h (${e.mn}): re-encodes to the canonical main ${hx(canonical)}h`, () => {
          const c = edCase(op);
          const d = one(c.bytes);
          expect(d.text).toBe(c.text);
          expect(d.len).toBe(c.len);
          expect(asm1(norm(d.text))).toEqual([canonical, IMMW & 0xff, (IMMW >> 8) & 0xff]);
        });
        continue;
      }
      it(`ed ${hx(op)}h (${e.mn}): round-trips byte-identically`, () => {
        rt(edCase(op));
      });
    }

    it('every undefined ED slot renders raw (edh XXh), len 2', () => {
      for (let op = 0; op <= 0xff; op++) {
        if (edEntry(op)) continue;
        const d = one([0xed, op]);
        expect(d.text).toBe(`edh ${hx(op)}h`);
        expect(d.len).toBe(2);
      }
    });
  });

  // -- DD/FD forms ----------------------------------------------------------------
  describe('DD/FD forms', () => {
    for (const prefix of [0xdd, 0xfd] as const) {
      const ix = prefix === 0xdd ? 'IX' : 'IY';
      const p = prefix === 0xdd ? 'dd' : 'fd';

      // DD CB d op: field-6 ops round-trip byte-identically (the assembler
      // always emits code 6); the rest render the same text and re-encode to
      // code 6 (grouped below, one stream per prefix).
      for (let cbOp = 0; cbOp <= 0xff; cbOp++) {
        if ((cbOp & 7) !== 6) continue;
        it(`${p} cb ${hx(cbOp)}h: field-6 op round-trips byte-identically`, () => {
          rt(ddCbCase(prefix, ix, 0x05, cbOp));
        });
      }
      it(`${p} cb: non-6 register fields render (IX±d) and re-encode to code 6`, () => {
        for (let cbOp = 0; cbOp <= 0xff; cbOp++) {
          if ((cbOp & 7) === 6) continue;
          const c = ddCbCase(prefix, ix, 0xfb, cbOp);
          const d = one(c.bytes);
          expect(d.text).toBe(c.text);
          expect(d.len).toBe(4);
          expect(asm1(norm(d.text))).toEqual([prefix, 0xcb, 0xfb, (cbOp & 0xf8) | 6]);
        }
      });

      // Every main op under the prefix, classified per the decode order.
      for (let op = 0; op <= 0xff; op++) {
        if (op === 0xcb) continue; // DD CB suite above
        const e = mainEntry(op);

        if (!e) {
          // DD/FD + another prefix byte: the CPU consumes prefix + byte and
          // stops — rendered raw (not re-encodable).
          it(`${p} ${hx(op)}h: raw rendering after the prefix`, () => {
            const d = one([prefix, op]);
            expect(d.text).toBe(`${hx(prefix)}h ${hx(op)}h`);
            expect(d.len).toBe(2);
          });
          continue;
        }

        if (op === 0x76) {
          // DD/FD 76: the model's timing-only NOP — never HALT.
          it(`${p} 76h: renders NOP (timing-only), not HALT`, () => {
            const d = one([prefix, 0x76]);
            expect(d.text).toBe('NOP');
            expect(d.len).toBe(2);
            // Documented loss: the assembler's `nop` is 0x00, not DD 76.
            expect(asm1('nop')).toEqual([0x00]);
          });
          continue;
        }

        if (INDEXED_16BIT.includes(op)) {
          it(`${p} ${hx(op)}h (${e.mn}): ${ix} register form round-trips`, () => {
            rt(mainCase(op, { prefix, ix }));
          });
          continue;
        }

        if (indexedHasDisp(op)) {
          // Alternate the displacement sign so both render paths are covered.
          const disp = op % 2 === 0 ? 0x05 : 0xfb;
          it(`${p} ${hx(op)}h (${e.mn}): (IX±d) form round-trips`, () => {
            rt(mainCase(op, { prefix, ix, disp }));
          });
          continue;
        }

        // Delegated: rendered unprefixed (execIndexed's fallthrough) — the
        // prefix byte is lost on re-assembly, by design.
        it(`${p} ${hx(op)}h (${e.mn}): delegates to the unprefixed rendering`, () => {
          const c = mainCase(op, { prefix, ix });
          const d = one(c.bytes);
          expect(d.text).toBe(c.text);
          expect(d.len).toBe(e.len + 1);
          expect(asm1(norm(d.text))).toEqual(delegatedReencoded(op));
        });
      }
    }

    // -- boundary displacements --------------------------------------------------
    describe('boundary displacements', () => {
      // rel8 extremes: the target renders as an address, so any in-range d
      // re-encodes identically (the assembler recomputes d from the target).
      const relCases: Array<[number[], string]> = [
        [[0x18, 0x7f], 'JR 8081h'],   // d = +127
        [[0x18, 0x80], 'JR 7f82h'],   // d = -128
        [[0x10, 0x7f], 'DJNZ 8081h'],
        [[0x10, 0x80], 'DJNZ 7f82h'],
        [[0x20, 0x7f], 'JR NZ,8081h'],
        [[0x38, 0x80], 'JR C,7f82h'],
      ];
      for (const [bytes, text] of relCases) {
        it(`${text}: round-trips`, () => {
          const d = one(bytes);
          expect(d.text).toBe(text);
          expect(asm1(norm(d.text))).toEqual(bytes);
        });
      }

      // (IX+d)/(IY+d) extremes: +0 renders (IX+00h), +127 and -128 are the
      // signed-byte boundaries; both prefixes and both operand shapes.
      for (const op of [0x34, 0x36, 0x46, 0x7e, 0x86, 0xbe]) {
        for (const disp of [0x00, 0x7f, 0x80]) {
          for (const prefix of [0xdd, 0xfd] as const) {
            const ix = prefix === 0xdd ? 'IX' : 'IY';
            it(`${prefix === 0xdd ? 'dd' : 'fd'} ${hx(op)}h with d=${dispText(disp)}: round-trips`, () => {
              rt(mainCase(op, { prefix, ix, disp }));
            });
          }
        }
      }

      // DD CB with boundary displacements (field 6 → byte-identical).
      for (const prefix of [0xdd, 0xfd] as const) {
        for (const disp of [0x00, 0x7f, 0x80]) {
          const ix = prefix === 0xdd ? 'IX' : 'IY';
          it(`${prefix === 0xdd ? 'dd' : 'fd'} cb 06h with d=${dispText(disp)}: round-trips`, () => {
            rt(ddCbCase(prefix, ix, disp, 0x06));
          });
        }
      }
    });
  });

  // -- broad combined program ------------------------------------------------------
  describe('broad combined program', () => {
    it('every byte-identical form tiles, agrees with disasmOne, and re-assembles', () => {
      const cases: CorpusCase[] = [];
      for (let op = 0; op <= 0xff; op++) {
        if (mainEntry(op)) cases.push(mainCase(op));
      }
      for (let op = 0; op <= 0xff; op++) cases.push(cbCase(op));
      for (let op = 0; op <= 0xff; op++) {
        const e = edEntry(op);
        // The documented exceptions stay out: 0x70 (no syntax), 0x63/0x6b
        // (canonical main-table re-encoding).
        if (!e || op === 0x70 || op === 0x63 || op === 0x6b) continue;
        cases.push(edCase(op));
      }
      for (const prefix of [0xdd, 0xfd] as const) {
        const ix = prefix === 0xdd ? 'IX' : 'IY';
        for (let op = 0; op <= 0xff; op++) {
          if (op === 0xcb || !mainEntry(op) || op === 0x76) continue;
          if (INDEXED_16BIT.includes(op) || indexedHasDisp(op)) {
            cases.push(mainCase(op, { prefix, ix, disp: op % 2 === 0 ? 0x05 : 0xfb }));
          }
        }
        for (let cbOp = 0; cbOp <= 0xff; cbOp++) {
          if ((cbOp & 7) === 6) cases.push(ddCbCase(prefix, ix, 0x05, cbOp));
        }
      }

      const bytes = cases.flatMap((c) => c.bytes);
      const read = programReader(bytes, ORG);
      const entries = disasmRange(read, ORG, ORG + bytes.length);

      // Tiling: the entries cover the program exactly, and each agrees with
      // disasmOne() at its address.
      let addr = ORG;
      for (const e of entries) {
        expect(e.addr).toBe(addr);
        expect(disasmOne(read, e.addr)).toEqual({ text: e.text, len: e.len });
        addr = (addr + e.len) & 0xffff;
      }
      expect(addr).toBe(ORG + bytes.length);
      expect(entries.length).toBe(cases.length);

      // Re-assemble the normalized text at the same origin: identical bytes.
      const text = entries.map((e) => norm(e.text)).join('\n');
      const r2 = assemble(text, { origin: ORG });
      expect(r2.errors).toEqual([]);
      expect(r2.bytes).toEqual(bytes);
    });
  });

  // -- non-re-encodable forms: tiling and resync only ------------------------------
  describe('non-re-encodable forms', () => {
    it('raw bytes, DD/FD 76 and delegated ops keep the stream resynchronised', () => {
      const bytes = [
        0x21, 0x34, 0x12,          // ld hl,1234h
        0xed, 0x71,                // undefined ED slot → raw
        0x00,                      // nop
        0xdd, 0xdd,                // DD + prefix byte → raw
        0xdd, 0xed,                // DD + ED → raw
        0xfd, 0xfd,                // FD + prefix byte → raw
        0xdd, 0x76,                // DD 76 → NOP
        0xdd, 0x01, 0x34, 0x12,    // delegated LD BC,1234h
        0xcb, 0x00,                // rlc b
        0xed, 0x74,                // undefined ED slot → raw
        0x76,                      // halt
        0xdd, 0xcb, 0x05, 0x06,    // rlc (ix+05h)
      ];
      const expected = [
        { text: 'LD HL,1234h', len: 3 },
        { text: 'edh 71h', len: 2 },
        { text: 'NOP', len: 1 },
        { text: 'ddh ddh', len: 2 },
        { text: 'ddh edh', len: 2 },
        { text: 'fdh fdh', len: 2 },
        { text: 'NOP', len: 2 },
        { text: 'LD BC,1234h', len: 4 },
        { text: 'RLC B', len: 2 },
        { text: 'edh 74h', len: 2 },
        { text: 'HALT', len: 1 },
        { text: 'RLC (IX+05h)', len: 4 },
      ];
      const read = programReader(bytes, ORG);
      const entries = disasmRange(read, ORG, ORG + bytes.length);
      let addr = ORG;
      expect(entries.length).toBe(expected.length);
      for (let i = 0; i < expected.length; i++) {
        expect(entries[i]!.addr).toBe(addr);
        expect(entries[i]!.text).toBe(expected[i]!.text);
        expect(entries[i]!.len).toBe(expected[i]!.len);
        expect(disasmOne(read, addr)).toEqual({ text: entries[i]!.text, len: entries[i]!.len });
        addr = (addr + expected[i]!.len) & 0xffff;
      }
      expect(addr).toBe(ORG + bytes.length);
    });
  });
});