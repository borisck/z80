// Unit tests for src/asm/opcode-table.ts — the shared table is the single
// source of truth for the M3 disassembler, so its structural invariants are
// pinned here, plus a CPU cross-check: every entry's `len` must equal the
// number of bytes the CPU actually consumes for that opcode (MAIN, CB, ED,
// and the composed DD/FD and DD CB forms).
import { describe, it, expect } from 'vitest';
import {
  MAIN, CB, ED, PREFIX_BYTES, INDEXED_16BIT,
  indexedHasDisp, mainEntry, cbEntry, edEntry,
  type OpcodeEntry,
} from '../src/asm/opcode-table';
import { MNEMONICS } from '../src/asm/tokens';
import {
  PortedZ80, returnTo, ORG,
  F_C, F_N, F_PV, F_X3, F_H, F_Y5, F_Z, F_S,
} from './helpers';

const F_ALL = F_C | F_N | F_PV | F_X3 | F_H | F_Y5 | F_Z | F_S;
/** INC/DEC r and the ED flag setters: C preserved. */
const F_KEEPC = F_N | F_H | F_PV | F_X3 | F_Y5 | F_Z | F_S;
/** ADD HL,rr: PV preserved. */
const F_ADDHL = F_C | F_H | F_N | F_X3 | F_Y5 | F_Z | F_S;
const F_CPL = F_H | F_N | F_X3 | F_Y5;
const F_SCFCCF = F_C | F_H | F_N | F_X3 | F_Y5;
const F_BIT = F_N | F_H | F_PV | F_X3 | F_Y5 | F_Z;
const F_BLOCK = F_N | F_PV;

const hex = (n: number): string => '0x' + n.toString(16).padStart(2, '0');

/** Bytes an entry's operands contribute after the opcode (and prefix). */
function operandBytes(e: OpcodeEntry): number {
  let n = 0;
  for (const o of e.ops) {
    if (o.kind === 'imm8' || o.kind === 'rel8') n += 1;
    else if (o.kind === 'imm16') n += 2;
  }
  return n;
}

describe('opcode-table — shape and lookup API', () => {
  it('all three tables have 256 slots', () => {
    expect(MAIN).toHaveLength(256);
    expect(CB).toHaveLength(256);
    expect(ED).toHaveLength(256);
  });

  it('PREFIX_BYTES are the four intercepted prefix bytes', () => {
    expect([...PREFIX_BYTES]).toEqual([0xcb, 0xdd, 0xed, 0xfd]);
  });

  it('lookup helpers mask to 0xFF and mirror the tables', () => {
    expect(mainEntry(0x1c3)).toBe(MAIN[0xc3]); // 0x1c3 & 0xff = 0xc3
    expect(cbEntry(0x107)).toBe(CB[0x07]);
    expect(edEntry(0x143)).toBe(ED[0x43]);
    expect(mainEntry(0xcb)).toBeNull(); // prefixes stay null in MAIN
    expect(mainEntry(0xdd)).toBeNull();
  });
});

describe('opcode-table — MAIN null set', () => {
  it('exactly the four prefix bytes are undefined', () => {
    const nulls: number[] = [];
    for (let op = 0; op < 256; op++) if (MAIN[op] === null) nulls.push(op);
    expect(nulls).toEqual([...PREFIX_BYTES]); // sorted: cb, dd, ed, fd
  });
});

describe('opcode-table — CB table', () => {
  it('is fully defined (all 256 slots)', () => {
    for (let op = 0; op < 256; op++) {
      expect(CB[op], `CB ${hex(op)}`).not.toBeNull();
    }
  });

  it('0x00-0x3F are the eight shift/rotate rows on the reg8 field', () => {
    const rows = ['RLC', 'RRC', 'RL', 'RR', 'SLA', 'SRA', 'SLL', 'SRL'];
    for (let op = 0; op < 0x40; op++) {
      const e = CB[op]!;
      expect(e.mn, `CB ${hex(op)}`).toBe(rows[op >> 3]!);
      expect(e.len).toBe(2);
      expect(e.flags).toBe(F_ALL); // shifts fully replace the flags in this model
      expect(e.ops).toHaveLength(1);
      expect(e.ops[0]).toEqual({ kind: 'reg8', bit: 0, bits: 3 });
    }
  });

  it('0x40-0xBF are BIT/RES/SET with bit in the opcode, register field last', () => {
    for (let op = 0x40; op <= 0xff; op++) {
      const e = CB[op]!;
      const kind = op >> 6; // 1 = BIT, 2 = RES, 3 = SET
      expect(e.mn, `CB ${hex(op)}`).toBe(kind === 1 ? 'BIT' : kind === 2 ? 'RES' : 'SET');
      expect(e.len).toBe(2);
      expect(e.flags, `CB ${hex(op)}`).toBe(kind === 1 ? F_BIT : 0);
      expect(e.ops).toHaveLength(2);
      expect(e.ops[0]).toEqual({ kind: 'bit', bit: 3, bits: 3 });
      expect(e.ops[1]).toEqual({ kind: 'reg8', bit: 0, bits: 3 });
    }
  });
});

describe('opcode-table — ED hole pattern', () => {
  it('0x00-0x3F, 0x7C-0x9F and 0xBC-0xFF are undefined', () => {
    for (let op = 0; op <= 0x3f; op++) expect(ED[op], `ED ${hex(op)}`).toBeNull();
    for (let op = 0x7c; op <= 0x9f; op++) expect(ED[op], `ED ${hex(op)}`).toBeNull();
    for (let op = 0xbc; op <= 0xff; op++) expect(ED[op], `ED ${hex(op)}`).toBeNull();
  });

  it('the 17 undefined slots inside 0x40-0x79 are exactly the documented ones', () => {
    // ED 7a/7b ARE defined here (model extension: ADC/SBC HL,SP and the
    // duplicate LD SP,(nn)); ED 70 is the flag-only IN (C); ED 71 (the real
    // hardware OUT (C),0) is deliberately absent — OUT (C),A is ED 79.
    const holes = new Set([
      0x4c, 0x4e, 0x54, 0x55, 0x5c, 0x5d,
      0x64, 0x65, 0x66, 0x6c, 0x6d, 0x6e,
      0x71, 0x74, 0x75, 0x76, 0x77,
    ]);
    for (let op = 0x40; op <= 0x79; op++) {
      expect(ED[op] !== null, `ED ${hex(op)}`).toBe(!holes.has(op));
    }
  });

  it('the block-instruction band 0xA0-0xBB is a 4×4 grid with gaps', () => {
    const blocks: Record<number, string> = {
      0xa0: 'LDI', 0xa8: 'LDD', 0xb0: 'LDIR', 0xb8: 'LDDR',
      0xa1: 'CPI', 0xa9: 'CPD', 0xb1: 'CPIR', 0xb9: 'CPDR',
      0xa2: 'INI', 0xaa: 'IND', 0xb2: 'INIR', 0xba: 'INDR',
      0xa3: 'OUTI', 0xab: 'OUTD', 0xb3: 'OTIR', 0xbb: 'OTDR',
    };
    for (let op = 0xa0; op <= 0xbb; op++) {
      const want = blocks[op];
      if (want === undefined) {
        expect(ED[op], `ED ${hex(op)}`).toBeNull();
      } else {
        expect(ED[op]?.mn, `ED ${hex(op)}`).toBe(want);
        expect(ED[op]?.len).toBe(2);
      }
    }
  });
});

describe('opcode-table — len invariant', () => {
  it('MAIN: len === 1 + operand bytes (no prefix)', () => {
    for (let op = 0; op < 256; op++) {
      const e = MAIN[op];
      if (!e) continue;
      expect(e.len, `MAIN ${hex(op)}`).toBe(1 + operandBytes(e));
    }
  });

  it('CB: every entry is exactly 2 bytes', () => {
    for (let op = 0; op < 256; op++) {
      expect(CB[op]?.len, `CB ${hex(op)}`).toBe(2);
    }
  });

  it('ED: len === 2, or 4 for the LD (nn),rr / LD rr,(nn) transfers', () => {
    for (let op = 0; op < 256; op++) {
      const e = ED[op];
      if (!e) continue;
      const hasImm16 = e.ops.some((o) => o.kind === 'imm16');
      expect(e.len, `ED ${hex(op)}`).toBe(hasImm16 ? 4 : 2);
    }
  });

  it('no entry exceeds 4 bytes', () => {
    for (const table of [MAIN, CB, ED]) {
      for (const e of table) {
        if (e) expect(e.len).toBeLessThanOrEqual(4);
      }
    }
  });
});

describe('opcode-table — operand shapes', () => {
  it('field operands carry position and width; cc names come in the two sets', () => {
    const nameSets = [['NZ', 'Z', 'NC', 'C'], ['PO', 'PE', 'P', 'M']];
    for (const table of [MAIN, CB, ED]) {
      for (const e of table) {
        if (!e) continue;
        for (const o of e.ops) {
          if (o.kind === 'reg8' || o.kind === 'bit') expect(o.bits).toBe(3);
          if (o.kind === 'pair' || o.kind === 'cc') expect(o.bits).toBe(2);
          if (o.kind === 'reg8' || o.kind === 'pair' || o.kind === 'cc' || o.kind === 'bit') {
            expect(typeof o.bit).toBe('number');
            expect(o.bit! >= 0 && o.bit! <= 7).toBe(true);
          }
          if (o.kind === 'cc') {
            const names = o.names;
            expect(names).toBeDefined();
            expect(nameSets.some((set) => set.every((v, i) => v === names![i]))).toBe(true);
          }
          if (o.kind === 'fixed') expect((o.text ?? '').length).toBeGreaterThan(0);
          if (o.kind === 'imm16' || o.kind === 'rel8') expect(o.addr).toBe(true);
          if (o.kind === 'imm8') expect(o.bit).toBeUndefined();
        }
      }
    }
  });

  it('RST targets are fixed operands 00h..38h matching the opcode', () => {
    for (let op = 0xc7; op <= 0xff; op += 8) {
      const e = MAIN[op];
      expect(e?.mn, `MAIN ${hex(op)}`).toBe('RST');
      expect(e?.ops).toHaveLength(1);
      const want = (op & 0x38).toString(16).padStart(2, '0') + 'h';
      expect(e?.ops[0]).toEqual({ kind: 'fixed', text: want });
    }
  });

  it('POP/PUSH AF use the fixed operand; other pairs use the field', () => {
    expect(MAIN[0xf1]?.ops[0]).toEqual({ kind: 'fixed', text: 'AF' });
    expect(MAIN[0xf5]?.ops[0]).toEqual({ kind: 'fixed', text: 'AF' });
    expect(MAIN[0xc1]?.ops[0]).toEqual({ kind: 'pair', bit: 4, bits: 2 });
    expect(MAIN[0xe5]?.ops[0]).toEqual({ kind: 'pair', bit: 4, bits: 2 });
  });
});

describe('opcode-table — mnemonic vocabulary', () => {
  // Documented in the table header: these six reach the assembler through the
  // identifier fallback because tokens.ts MNEMONICS lacks them.
  const VOCAB_GAPS = new Set(['DAA', 'SCF', 'RLCA', 'RRCA', 'RLA', 'RRA']);

  it('every table mnemonic is in MNEMONICS, except exactly the six gaps', () => {
    const seen = new Set<string>();
    for (const table of [MAIN, CB, ED]) {
      for (const e of table) if (e) seen.add(e.mn);
    }
    const missing = [...seen].filter((mn) => !MNEMONICS.has(mn));
    expect(new Set(missing)).toEqual(VOCAB_GAPS);
  });

  it('all six gap mnemonics really occur in the MAIN table', () => {
    const mns = new Set(MAIN.filter((e): e is OpcodeEntry => e !== null).map((e) => e.mn));
    for (const gap of VOCAB_GAPS) expect(mns.has(gap)).toBe(true);
  });
});

describe('opcode-table — flag groups', () => {
  it('no entry claims flag bits outside the F register', () => {
    for (const table of [MAIN, CB, ED]) {
      for (const e of table) {
        if (e) expect(e.flags & ~F_ALL, e.mn).toBe(0);
      }
    }
  });

  it('representative entries carry their documented flag group', () => {
    const tables = { MAIN, CB, ED } as const;
    const cases: Array<[keyof typeof tables, number, number, string]> = [
      ['MAIN', 0x00, 0, 'NOP'],
      ['MAIN', 0x76, 0, 'HALT'],
      ['MAIN', 0x08, F_ALL, "EX AF,AF' (model replaces every bit)"],
      ['MAIN', 0x07, F_ALL, 'RLCA'],
      ['MAIN', 0x27, F_ALL, 'DAA'],
      ['MAIN', 0x2f, F_CPL, 'CPL'],
      ['MAIN', 0x37, F_SCFCCF, 'SCF'],
      ['MAIN', 0x3f, F_SCFCCF, 'CCF'],
      ['MAIN', 0x04, F_KEEPC, 'INC b'],
      ['MAIN', 0x05, F_KEEPC, 'DEC b'],
      ['MAIN', 0x34, F_KEEPC, 'INC (HL)'],
      ['MAIN', 0x09, F_ADDHL, 'ADD HL,BC'],
      ['MAIN', 0x80, F_ALL, 'ADD A,B'],
      ['MAIN', 0xb6, F_ALL, 'OR (HL)'],
      ['MAIN', 0xc6, F_ALL, 'ADD A,n'],
      ['MAIN', 0x21, 0, 'LD HL,nn'],
      ['MAIN', 0x32, 0, 'LD (nn),A'],
      ['MAIN', 0xc9, 0, 'RET'],
      ['MAIN', 0xc5, 0, 'PUSH BC'],
      ['MAIN', 0xcd, 0, 'CALL nn'],
      ['MAIN', 0xe3, 0, 'EX (SP),HL'],
      ['MAIN', 0xd9, 0, 'EXX'],
      ['MAIN', 0xf3, 0, 'DI'],
      ['MAIN', 0xeb, 0, 'EX DE,HL'],
      ['CB', 0x07, F_ALL, 'RLC A'],
      ['CB', 0x47, F_BIT, 'BIT 0,A'],
      ['CB', 0x80, 0, 'RES 0,B'],
      ['CB', 0xc7, 0, 'SET 0,A'],
      ['ED', 0x40, F_KEEPC, 'IN B,(C)'],
      ['ED', 0x70, F_KEEPC, 'IN (C), flag-only form'],
      ['ED', 0x41, 0, 'OUT (C),B'],
      ['ED', 0x44, F_ALL, 'NEG'],
      ['ED', 0x45, 0, 'RETN'],
      ['ED', 0x46, 0, 'IM 0'],
      ['ED', 0x57, F_KEEPC, 'LD A,I'],
      ['ED', 0x67, F_KEEPC, 'RLD'],
      ['ED', 0x42, F_ALL, 'SBC HL,BC'],
      ['ED', 0x4a, F_ALL, 'ADC HL,BC'],
      ['ED', 0xa0, F_BLOCK, 'LDI'],
      ['ED', 0xb8, F_BLOCK, 'LDDR'],
      ['ED', 0xa1, F_ALL, 'CPI'],
      ['ED', 0xb2, F_BLOCK, 'INIR'],
      ['ED', 0xa3, F_BLOCK, 'OUTI'],
    ];
    for (const [which, op, want, label] of cases) {
      expect(tables[which][op]?.flags, label).toBe(want);
    }
  });
});

describe('opcode-table — DD/FD helpers', () => {
  it('INDEXED_16BIT is the documented list, all defined MAIN opcodes', () => {
    expect([...INDEXED_16BIT]).toEqual([
      0x09, 0x19, 0x21, 0x22, 0x23, 0x29, 0x2a, 0x2b, 0x39, 0xe1, 0xe3, 0xe5, 0xe9, 0xf9,
    ]);
    for (const op of INDEXED_16BIT) {
      expect(MAIN[op], hex(op)).not.toBeNull();
    }
  });

  it('no INDEXED_16BIT opcode takes a displacement', () => {
    for (const op of INDEXED_16BIT) {
      expect(indexedHasDisp(op), hex(op)).toBe(false);
    }
  });

  it('indexedHasDisp: memory-slot ops true, everything else false', () => {
    const withDisp = [
      0x34, 0x35, 0x36, // INC/DEC/LD n with (HL) slot
      0x46, 0x4e, 0x56, 0x5e, 0x66, 0x6e, 0x70, 0x71, 0x72, 0x73, 0x77, 0x7e, // LD group
      0x86, 0x8e, 0x96, 0x9e, 0xa6, 0xae, 0xb6, 0xbe, // ALU with fn 6
    ];
    const withoutDisp = [
      0x00, 0x09, 0x18, 0x19, 0x21, 0x22, 0x23, 0x29, 0x2a, 0x30, 0x32, 0x33, 0x37,
      0x39, 0x40, 0x47, 0x76, 0x7f, 0x87, 0xb0, 0xb7, 0xc3, 0xc6, 0xfe, 0xe1, 0xe3,
      0xe5, 0xf9,
    ];
    for (const op of withDisp) expect(indexedHasDisp(op), hex(op)).toBe(true);
    for (const op of withoutDisp) expect(indexedHasDisp(op), hex(op)).toBe(false);
  });

  it('displacement only where the CPU gate routes to execMainIdx', () => {
    // cpu/idx.ts routes 0x34-0x36 / 0x40-0x7F / 0x80-0xBF through
    // execMainIdx; outside that gate indexedHasDisp must stay false, or the
    // table and the CPU would disagree about the displacement byte.
    for (let op = 0; op < 256; op++) {
      const gated = (op >= 0x34 && op <= 0x36) || (op >= 0x40 && op <= 0xbf);
      if (!gated) expect(indexedHasDisp(op), hex(op)).toBe(false);
    }
  });
});

describe('opcode-table — CPU length sweep', () => {
  /** Fresh CPU with `bytes` loaded at ORG and PC pointing at them. */
  function load(bytes: number[]): PortedZ80 {
    const cpu = new PortedZ80();
    bytes.forEach((b, i) => cpu.write8((ORG + i) & 0xffff, b));
    cpu.pc = ORG;
    return cpu;
  }

  /**
   * Encode one instruction: prefix (if any), opcode, displacement (DD/FD
   * memory-slot forms), then immediate operands. imm16 targets ORG+totalLen
   * so jumps/calls land right after the instruction; rel8 is 0 (target =
   * next instruction); imm8 is 0.
   */
  function instrBytes(op: number, e: OpcodeEntry, prefix: number | null, totalLen: number): number[] {
    const bytes: number[] = [];
    if (prefix !== null) bytes.push(prefix);
    bytes.push(op);
    if (prefix !== null && indexedHasDisp(op)) bytes.push(0x03);
    for (const o of e.ops) {
      if (o.kind === 'imm8') bytes.push(0x00);
      else if (o.kind === 'imm16') bytes.push((ORG + totalLen) & 0xff, ((ORG + totalLen) >> 8) & 0xff);
      else if (o.kind === 'rel8') bytes.push(0x00);
    }
    return bytes;
  }

  /** Register state an opcode needs to execute cleanly from ORG. */
  function setupCpu(cpu: PortedZ80, mn: string, op: number, totalLen: number): void {
    if (mn === 'RET' || mn === 'RETN' || mn === 'RETI') returnTo(cpu, ORG + totalLen);
    else if (mn === 'CALL') cpu.sp = 0x3ffe; // push lands in a known region
    // JP (HL) / JP (IX) / JP (IY): sane jump target (IX/IY under a DD/FD
    // prefix, HL unprefixed).
    cpu.hl = op === 0xe9 ? ORG + totalLen : ORG;
    if (op === 0xe9) { cpu.ix = ORG + totalLen; cpu.iy = ORG + totalLen; }
  }

  it('every MAIN opcode consumes exactly `len` bytes', () => {
    let n = 0;
    for (let op = 0; op < 256; op++) {
      const e = MAIN[op];
      if (!e) continue;
      if (e.mn === 'RST') continue; // fixed targets 0x00-0x38, not ORG-relative
      const cpu = load(instrBytes(op, e, null, e.len));
      setupCpu(cpu, e.mn, op, e.len);
      const t = cpu.step();
      expect((cpu.pc - ORG) & 0xffff, `MAIN ${hex(op)}`).toBe(e.len);
      expect(t, `MAIN ${hex(op)}`).toBeGreaterThan(0);
      n++;
    }
    expect(n).toBe(244); // 252 defined − 8 RST
  });

  it('every CB opcode consumes exactly 2 bytes', () => {
    for (let op = 0; op < 256; op++) {
      const cpu = load([0xcb, op]);
      cpu.hl = ORG;
      cpu.step();
      expect((cpu.pc - ORG) & 0xffff, `CB ${hex(op)}`).toBe(2);
    }
  });

  it('every ED opcode consumes its `len` bytes (2, or 4 for (nn) transfers)', () => {
    let n = 0;
    for (let op = 0; op < 256; op++) {
      const e = ED[op];
      if (!e) continue;
      const bytes = [0xed, op];
      if (e.len === 4) bytes.push((ORG + 4) & 0xff, ((ORG + 4) >> 8) & 0xff);
      const cpu = load(bytes);
      setupCpu(cpu, e.mn, op, e.len);
      cpu.step();
      expect((cpu.pc - ORG) & 0xffff, `ED ${hex(op)}`).toBe(e.len);
      n++;
    }
    expect(n).toBe(59); // 43 in 0x40-0x7B + 16 block instructions
  });

  it('DD/FD-prefixed MAIN opcodes consume prefix + len + displacement', () => {
    for (const prefix of [0xdd, 0xfd] as const) {
      let n = 0;
      for (let op = 0; op < 256; op++) {
        const e = MAIN[op];
        if (!e) continue;
        if (e.mn === 'RST') continue; // delegated RST would jump to 0x00-0x38
        const disp = indexedHasDisp(op);
        const totalLen = 1 + e.len + (disp ? 1 : 0);
        const cpu = load(instrBytes(op, e, prefix, totalLen));
        setupCpu(cpu, e.mn, op, totalLen);
        cpu.step();
        expect((cpu.pc - ORG) & 0xffff, `${hex(prefix)} ${hex(op)}`).toBe(totalLen);
        n++;
      }
      expect(n, hex(prefix)).toBe(244);
    }
  });

  it('DD CB / FD CB forms consume 4 bytes (displacement before the op byte)', () => {
    for (const prefix of [0xdd, 0xfd] as const) {
      for (let op = 0; op < 256; op++) {
        const cpu = load([prefix, 0xcb, 0x03, op]);
        if (prefix === 0xdd) cpu.ix = ORG; else cpu.iy = ORG;
        cpu.step();
        expect((cpu.pc - ORG) & 0xffff, `${hex(prefix)} CB ${hex(op)}`).toBe(4);
      }
    }
  });
});