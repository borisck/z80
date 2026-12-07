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
import { disasmOne, type Read8 } from '../src/disasm';
import { assemble } from '../src/asm/assembler';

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
    [[0xdd, 0xe9], 'JP (HL)', 2], // fixed token, not (IX+d)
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