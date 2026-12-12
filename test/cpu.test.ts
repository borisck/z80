// CPU regression tests — main opcode table (src/cpu/opcodes.ts).
// Golden sequences per opcode family: result + flags + T-costs.
// See PLAN.md M5.

import { describe, it, expect } from 'vitest';
import { run, returnTo, flags, docFlags, ORG, F_C, F_Z, F_S, F_H, F_N, F_PV, PortedZ80 } from './helpers';

describe('8-bit loads (LD group)', () => {
  it('LD r,n — all eight register codes', () => {
    // 0x06 + r*8: B C D E H L (HL) A
    const cases: Array<[number, (c: PortedZ80) => number, number]> = [
      [0x06, (c) => c.b, 0x11],
      [0x0e, (c) => c.c, 0x22],
      [0x16, (c) => c.d, 0x33],
      [0x1e, (c) => c.e, 0x44],
      [0x26, (c) => c.h, 0x55],
      [0x2e, (c) => c.l, 0x66],
      [0x3e, (c) => c.a, 0x77],
    ];
    for (const [op, get, v] of cases) {
      const { cpu, t } = run([op, v]);
      expect(get(cpu), `op 0x${op.toString(16)}`).toBe(v);
      expect(t).toBe(7);
    }
    // LD (HL),n — 0x36, memory write, 10 T
    const { cpu, t } = run([0x36, 0x99], { setup: (c) => { c.hl = 0x2000; } });
    expect(cpu.read8(0x2000)).toBe(0x99);
    expect(t).toBe(10);
  });

  it('LD r,r\' — register-to-register including (HL) slots', () => {
    // LD B,C (0x41), LD D,A (0x57), LD H,L (0x65), LD L,H (0x6d), LD A,B (0x78)
    const { cpu } = run([0x41, 0x57, 0x65, 0x6d, 0x78], {
      steps: 5,
      setup: (c) => { c.b = 0x10; c.c = 0x20; c.d = 0x30; c.e = 0x40; c.h = 0x50; c.l = 0x60; c.a = 0x70; },
    });
    expect([cpu.b, cpu.c, cpu.d, cpu.a]).toEqual([0x20, 0x20, 0x70, 0x20]);
    expect(cpu.h).toBe(0x60); // LD H,L then LD L,H: both end at 0x60
    expect(cpu.l).toBe(0x60);

    // LD A,(HL) (0x7e) and LD (HL),B (0x70): 7 T each
    const r1 = run([0x7e], { setup: (c) => { c.hl = 0x2100; c.write8(0x2100, 0xab); c.b = 0x11; } });
    expect(r1.cpu.a).toBe(0xab);
    expect(r1.t).toBe(7);
    const r2 = run([0x70], { setup: (c) => { c.hl = 0x2100; c.b = 0xcd; } });
    expect(r2.cpu.read8(0x2100)).toBe(0xcd);
    expect(r2.t).toBe(7);
  });

  it('LD (BC),A / LD A,(BC) / LD (DE),A / LD A,(DE)', () => {
    const w = run([0x02], { setup: (c) => { c.bc = 0x2200; c.a = 0x5a; } });
    expect(w.cpu.read8(0x2200)).toBe(0x5a);
    expect(w.t).toBe(7);
    const rd = run([0x0a], { setup: (c) => { c.bc = 0x2200; c.write8(0x2200, 0xa5); } });
    expect(rd.cpu.a).toBe(0xa5);
    expect(rd.t).toBe(7);
    const wde = run([0x12], { setup: (c) => { c.de = 0x2300; c.a = 0x1f; } });
    expect(wde.cpu.read8(0x2300)).toBe(0x1f);
    const rde = run([0x1a], { setup: (c) => { c.de = 0x2300; c.write8(0x2300, 0x7e); } });
    expect(rde.cpu.a).toBe(0x7e);
    expect(rde.t).toBe(7);
  });

  it('LD (nn),HL / LD HL,(nn) / LD (nn),A / LD A,(nn)', () => {
    const wr = run([0x22, 0x00, 0x20], { setup: (c) => { c.hl = 0x3456; } });
    expect(wr.cpu.read16(0x2000)).toBe(0x3456);
    expect(wr.t).toBe(16);
    const rd = run([0x2a, 0x00, 0x20], { setup: (c) => { c.write16(0x2000, 0x9abc); } });
    expect(rd.cpu.hl).toBe(0x9abc);
    expect(rd.t).toBe(16);
    const wa = run([0x32, 0x00, 0x30], { setup: (c) => { c.a = 0xdd; } });
    expect(wa.cpu.read8(0x3000)).toBe(0xdd);
    expect(wa.t).toBe(13);
    const ra = run([0x3a, 0x00, 0x30], { setup: (c) => { c.write8(0x3000, 0x4c); } });
    expect(ra.cpu.a).toBe(0x4c);
    expect(ra.t).toBe(13);
  });
});

describe('16-bit ops', () => {
  it('LD rr,nn — all four pairs', () => {
    const { cpu, t } = run([0x01, 0x34, 0x12, 0x11, 0x54, 0x21, 0x21, 0x54, 0x32, 0x31, 0x00, 0x40], { steps: 4 });
    expect(cpu.bc).toBe(0x1234);
    expect(cpu.de).toBe(0x2154);
    expect(cpu.hl).toBe(0x3254);
    expect(cpu.sp).toBe(0x4000);
    expect(t).toBe(40); // 4 x 10 T
  });

  it('INC rr / DEC rr — no flags touched, wrap at 0xffff/0x0000', () => {
    const inc = run([0x03, 0x13, 0x23, 0x33], {
      steps: 4,
      setup: (c) => { c.bc = 0x0001; c.de = 0x0002; c.hl = 0x0003; c.sp = 0x0004; c.f = 0xa5; },
    });
    expect([inc.cpu.bc, inc.cpu.de, inc.cpu.hl, inc.cpu.sp]).toEqual([2, 3, 4, 5]);
    expect(inc.cpu.f).toBe(0xa5); // flags preserved
    expect(inc.t).toBe(24); // 4 x 6 T

    const wrap = run([0x23], { setup: (c) => { c.hl = 0xffff; } });
    expect(wrap.cpu.hl).toBe(0x0000);
    const dwrap = run([0x2b], { setup: (c) => { c.hl = 0x0000; } });
    expect(dwrap.cpu.hl).toBe(0xffff);
  });

  it('ADD HL,rr — H from bit 11, C from bit 16, PV/S/Z/X/Y per model', () => {
    // 0x0FFF + 2: H set, no C
    const h = run([0x09], { setup: (c) => { c.hl = 0x0fff; c.bc = 0x0002; } });
    expect(h.cpu.hl).toBe(0x1001);
    expect(docFlags(h.cpu)).toEqual({ C: false, N: false, PV: false, H: true, Z: false, S: false });
    expect(h.t).toBe(6);
    // 0xFFFF + 1: C set; Z/S/PV are untouched by ADD HL,rr in this model
    const c = run([0x09], { setup: (c2) => { c2.hl = 0xffff; c2.bc = 0x0001; } });
    expect(c.cpu.hl).toBe(0x0000);
    expect(docFlags(c.cpu).C).toBe(true);
    expect(docFlags(c.cpu).Z).toBe(false);
    // 0x1234 + 0 (ADD HL,BC with BC=0): nothing set
    const z = run([0x09], { setup: (c2) => { c2.hl = 0x1234; c2.bc = 0; } });
    expect(z.cpu.hl).toBe(0x1234);
    expect(docFlags(z.cpu)).toEqual({ C: false, N: false, PV: false, H: false, Z: false, S: false });
    // X3/Y5: result low byte 0x18 -> X3 set (bit 3), Y5 clear (bit 5)
    const xy = run([0x09], { setup: (c2) => { c2.hl = 0x0000; c2.bc = 0x0018; } });
    expect(flags(xy.cpu).X3).toBe(true); // bit 3 of 0x18
    expect(flags(xy.cpu).Y5).toBe(false); // bit 5 of 0x18 clear
  });

  it('ADD HL,rr — stale C is cleared by the carry-out (ROM digit-garbage regression)', () => {
    // The 48K ROM's OUT_SP_1 trial-subtraction loop is `add hl,bc / inc a /
    // jr c,OUT_SP_1` — it relies on C being THIS add's carry-out. Preserving
    // the incoming C (a stale C=1 from e.g. a preceding CP) made the loop run
    // away and print garbage line-number digits. C must be rebuilt from the
    // add; PV is the one flag ADD HL,rr carries over from the incoming F.
    const stale = run([0x09], { setup: (c2) => { c2.f = F_C; c2.hl = 0x000a; c2.bc = 0x0001; } });
    expect(stale.cpu.hl).toBe(0x000b);
    expect(docFlags(stale.cpu).C).toBe(false); // no carry-out → C cleared
    const staleCy = run([0x09], { setup: (c2) => { c2.f = F_C; c2.hl = 0xffff; c2.bc = 0x0001; } });
    expect(docFlags(staleCy.cpu).C).toBe(true); // carry-out → C stays set
    const pv = run([0x09], { setup: (c2) => { c2.f = F_C | F_PV; c2.hl = 0x000a; c2.bc = 0x0001; } });
    expect(docFlags(pv.cpu).PV).toBe(true); // PV preserved across ADD HL,rr
    expect(docFlags(pv.cpu).C).toBe(false);
  });
});

describe('INC r / DEC r', () => {
  it('INC r — flags: H on nibble overflow, PV only on 0x7f->0x80, C preserved', () => {
    const { cpu, t } = run([0x04], { setup: (c) => { c.b = 0x0f; c.f = F_C | F_Z; } });
    expect(cpu.b).toBe(0x10);
    expect(docFlags(cpu)).toEqual({ C: true, N: false, PV: false, H: true, Z: false, S: false });
    expect(t).toBe(4);

    // 0x7f + 1 -> PV set, S set
    const ov = run([0x34], { setup: (c) => { c.write8(0x2000, 0x7f); c.hl = 0x2000; } });
    expect(ov.cpu.read8(0x2000)).toBe(0x80);
    expect(docFlags(ov.cpu).PV).toBe(true);
    expect(docFlags(ov.cpu).S).toBe(true);
    expect(ov.t).toBe(11); // (HL) costs 11
  });

  it('DEC r — H on nibble borrow, PV on 0x80->0x7f', () => {
    const { cpu } = run([0x05], { setup: (c) => { c.b = 0x10; } });
    expect(cpu.b).toBe(0x0f);
    expect(docFlags(cpu).H).toBe(true);

    const pv = run([0x05], { setup: (c) => { c.b = 0x80; } });
    expect(pv.cpu.b).toBe(0x7f);
    expect(docFlags(pv.cpu).PV).toBe(true);
    expect(docFlags(pv.cpu).S).toBe(false);

    // 0x00 -> 0xff: S set, parity of 0xff (eight bits) sets PV via zpv
    const z = run([0x05], { setup: (c) => { c.b = 0x00; } });
    expect(z.cpu.b).toBe(0xff);
    expect(docFlags(z.cpu).S).toBe(true);
    expect(docFlags(z.cpu).PV).toBe(true);
  });
});

describe('ALU ops (A,r and A,n)', () => {
  it('ADD A,r / ADD A,n — H, C, PV golden', () => {
    const { cpu, t } = run([0x80], { setup: (c) => { c.a = 0x0f; c.b = 0x01; } }); // ADD A,B
    expect(cpu.a).toBe(0x10);
    expect(docFlags(cpu)).toEqual({ C: false, N: false, PV: false, H: true, Z: false, S: false });
    expect(t).toBe(4);

    // overflow: 0x7f + 1 -> PV, S (ADD A,L = 0x85)
    const ov = run([0x85], { setup: (c) => { c.a = 0x7f; c.l = 0x01; } });
    expect(ov.cpu.a).toBe(0x80);
    expect(docFlags(ov.cpu).PV).toBe(true);
    expect(docFlags(ov.cpu).S).toBe(true);

    // carry: 0xff + 2
    const cy = run([0xc6, 0x02], { setup: (c) => { c.a = 0xff; } });
    expect(cy.cpu.a).toBe(0x01);
    expect(docFlags(cy.cpu)).toEqual({ C: true, N: false, PV: false, H: true, Z: false, S: false });
    expect(cy.t).toBe(7);
  });

  it('ADC A,r takes the carry in', () => {
    const { cpu } = run([0x89], { setup: (c) => { c.a = 0x01; c.c = 0x01; c.f = F_C; } }); // ADC A,C
    expect(cpu.a).toBe(0x03);
    expect(docFlags(cpu).C).toBe(false);
  });

  it('SUB/CP — N set, borrow flags, CP keeps A', () => {
    const { cpu } = run([0x91], { setup: (c) => { c.a = 0x05; c.c = 0x0a; } }); // SUB C
    expect(cpu.a).toBe(0xfb);
    expect(docFlags(cpu)).toEqual({ C: true, N: true, PV: false, H: true, Z: false, S: true });

    // zero result: Z + PV (even parity) set
    const z = run([0xb8], { setup: (c) => { c.a = 0x20; c.b = 0x20; } }); // CP B
    expect(z.cpu.a).toBe(0x20); // CP leaves A untouched
    expect(docFlags(z.cpu)).toEqual({ C: false, N: true, PV: true, H: false, Z: true, S: false });

    // SBC uses carry: 0x10 - 0x01 with C set -> 0x0e
    const sbc = run([0xde, 0x01], { setup: (c) => { c.a = 0x10; c.f = F_C; } });
    expect(sbc.cpu.a).toBe(0x0e);
  });

  it('AND/OR/XOR — H set by AND only, C/N reset', () => {
    const a = run([0xa0], { setup: (c) => { c.a = 0b1100; c.b = 0b1010; } }); // AND B
    expect(a.cpu.a).toBe(0b1000);
    expect(docFlags(a.cpu)).toEqual({ C: false, N: false, PV: false, H: true, Z: false, S: false });

    const o = run([0xb0], { setup: (c) => { c.a = 0b1100; c.b = 0b1010; } }); // OR B
    expect(o.cpu.a).toBe(0b1110);
    expect(docFlags(o.cpu).H).toBe(false);

    const x = run([0xa8], { setup: (c) => { c.a = 0x55; c.b = 0x55; } }); // XOR B
    expect(x.cpu.a).toBe(0x00);
    expect(docFlags(x.cpu).Z).toBe(true);
    expect(docFlags(x.cpu).PV).toBe(true); // even parity of zero
  });

  it('ALU A,(HL) costs 7 T', () => {
    const { t } = run([0x86], { setup: (c) => { c.hl = 0x2000; c.a = 1; c.write8(0x2000, 2); } });
    expect(t).toBe(7);
  });
});

describe('accumulator rotates and flag ops', () => {
  it('RLCA/RRCA — carry out, Z/S/PV/X/Y from result, N/H/C otherwise clear', () => {
    const { cpu, t } = run([0x07], { setup: (c) => { c.a = 0x81; } });
    expect(cpu.a).toBe(0x03);
    expect(docFlags(cpu)).toEqual({ C: true, N: false, PV: false, H: false, Z: false, S: false });
    expect(t).toBe(4);

    const rr = run([0x0f], { setup: (c) => { c.a = 0x81; } });
    expect(rr.cpu.a).toBe(0xc0);
    expect(docFlags(rr.cpu).C).toBe(true);
    // S/Z/PV are untouched by the accumulator rotates in this model
    expect(docFlags(rr.cpu).S).toBe(false);
  });

  it('RLA/RRA rotate through C', () => {
    const rl = run([0x17], { setup: (c) => { c.a = 0x00; c.f = F_C; } });
    expect(rl.cpu.a).toBe(0x01);
    expect(docFlags(rl.cpu).C).toBe(false); // old bit 7 (0) shifted out

    const rr = run([0x1f], { setup: (c) => { c.a = 0x01; c.f = F_C; } });
    expect(rr.cpu.a).toBe(0x80);
    expect(docFlags(rr.cpu).C).toBe(true);
  });

  it('DAA after addition — BCD fixup', () => {
    // 0x28 + 0x18 = 0x40 with H; DAA adds 6 -> 0x46
    const { cpu, t } = run([0xc6, 0x18, 0x27], { setup: (c) => { c.a = 0x28; }, steps: 2 });
    expect(cpu.a).toBe(0x46);
    expect(docFlags(cpu)).toEqual({ C: false, N: false, PV: false, H: false, Z: false, S: false });
    // 0x46 carries neither undocumented bit (bit 3 / bit 5 both clear)
    expect(flags(cpu).X3).toBe(false);
    expect(flags(cpu).Y5).toBe(false);
    expect(t).toBe(11); // ADD A,n (7) + DAA (4)
  });

  it('DAA after addition — 0x99 + 1 wraps to 0x00 with carry', () => {
    const { cpu } = run([0xc6, 0x01, 0x27], { setup: (c) => { c.a = 0x99; }, steps: 3 });
    expect(cpu.a).toBe(0x00);
    expect(docFlags(cpu)).toEqual({ C: true, N: false, PV: true, H: false, Z: true, S: false });
  });

  it('DAA after subtraction — 0x00 - 1 -> 0x99 with C and N', () => {
    const { cpu } = run([0xd6, 0x01, 0x27], { setup: (c) => { c.a = 0x00; }, steps: 3 });
    expect(cpu.a).toBe(0x99);
    expect(docFlags(cpu)).toEqual({ C: true, N: true, PV: true, H: false, Z: false, S: true });
  });

  it('CPL — ones complement, H/N set, C/PV preserved', () => {
    const { cpu, t } = run([0x2f], { setup: (c) => { c.a = 0x00; c.f = F_C | F_PV; } });
    expect(cpu.a).toBe(0xff);
    expect(docFlags(cpu)).toEqual({ C: true, N: true, PV: true, H: true, Z: false, S: false });
    expect(t).toBe(4);
  });

  it('SCF/CCF — set/toggle C, reset H/N', () => {
    const scf = run([0x37], { setup: (c) => { c.f = F_H | F_N | F_Z; } });
    expect(docFlags(scf.cpu)).toEqual({ C: true, N: false, PV: false, H: false, Z: true, S: false });
    const ccf1 = run([0x3f], { setup: (c) => { c.f = 0; } });
    expect(docFlags(ccf1.cpu).C).toBe(true);
    const ccf2 = run([0x3f, 0x3f], { setup: (c) => { c.f = 0; }, steps: 2 });
    expect(docFlags(ccf2.cpu).C).toBe(false);
  });
});

describe('jumps, calls, returns', () => {
  it('JP nn / JP (HL)', () => {
    const { cpu, t } = run([0xc3, 0x00, 0x90]);
    expect(cpu.pc).toBe(0x9000);
    expect(t).toBe(10);
    const hl = run([0xe9], { setup: (c) => { c.hl = 0x1234; } });
    expect(hl.cpu.pc).toBe(0x1234);
    expect(hl.t).toBe(4);
  });

  it('JP cc,nn — taken and not taken (flat 10 T, operand always fetched)', () => {
    const taken = run([0xca, 0x00, 0x90], { setup: (c) => { c.f = F_Z; } });
    expect(taken.cpu.pc).toBe(0x9000);
    expect(taken.t).toBe(10);
    const notTaken = run([0xc2, 0x00, 0x90], { setup: (c) => { c.f = F_Z; } });
    expect(notTaken.cpu.pc).toBe(ORG + 3);
    expect(notTaken.t).toBe(10);
  });

  it('JR n — forward and backward', () => {
    const fwd = run([0x18, 0x05]);
    expect(fwd.cpu.pc).toBe(ORG + 2 + 5);
    expect(fwd.t).toBe(12);
    const bwd = run([0x18, 0xfc]);
    expect(bwd.cpu.pc).toBe(ORG + 2 - 4);
  });

  it('JR cc,n — 12 T taken / 7 T not taken', () => {
    // 0x28 = JR Z: taken when Z set
    const taken = run([0x28, 0x02], { setup: (c) => { c.f = F_Z; } });
    expect(taken.cpu.pc).toBe(ORG + 4);
    expect(taken.t).toBe(12);
    const notTaken = run([0x28, 0x02], { setup: (c) => { c.f = 0; } });
    expect(notTaken.cpu.pc).toBe(ORG + 2);
    expect(notTaken.t).toBe(7);
    // 0x30 = JR NC: taken when C clear
    const nc = run([0x30, 0x01], { setup: (c) => { c.f = 0; } });
    expect(nc.cpu.pc).toBe(ORG + 3);
  });

  it('DJNZ — loops while B != 0; 13 T taken / 8 T last', () => {
    // Program at ORG: djnz -2 (loop back to itself), B counts down from 3
    const { cpu, t } = run([0x10, 0xfe], { setup: (c) => { c.b = 3; }, steps: 3 });
    expect(cpu.b).toBe(0);
    expect(cpu.pc).toBe(ORG + 2); // fell through on the last iteration
    expect(t).toBe(13 + 13 + 8);
  });

  it('RET / RET cc — 10 T / 11 taken, 5 not taken', () => {
    const { cpu, t } = run([0xc9], { setup: (c) => { returnTo(c, 0x4000); } });
    expect(cpu.pc).toBe(0x4000);
    expect(t).toBe(10);
    const taken = run([0xc8], { setup: (c) => { c.f = F_Z; returnTo(c, 0x4000); } }); // RET Z
    expect(taken.cpu.pc).toBe(0x4000);
    expect(taken.t).toBe(11);
    const notTaken = run([0xc8], { setup: (c) => { c.f = 0; returnTo(c, 0x4000); } });
    expect(notTaken.cpu.pc).toBe(ORG + 1);
    expect(notTaken.t).toBe(5);
  });

  it('CALL nn — pushes return address, 17 T', () => {
    const { cpu, t } = run([0xcd, 0x00, 0x50], { setup: (c) => { c.sp = 0x2000; } });
    expect(cpu.pc).toBe(0x5000);
    expect(cpu.sp).toBe(0x1ffe);
    expect(cpu.read16(0x1ffe)).toBe(ORG + 3);
    expect(t).toBe(17);
  });

  it('CALL cc,nn — not taken costs 10 T and still fetches nn', () => {
    const { cpu, t } = run([0xc4, 0x00, 0x50], { setup: (c) => { c.sp = 0x2000; c.f = F_Z; } }); // CALL NZ
    expect(cpu.pc).toBe(ORG + 3);
    expect(cpu.sp).toBe(0x2000);
    expect(t).toBe(10);
  });

  it('CALL cc,nn — taken pushes the return address (past the operand)', () => {
    const { cpu, t } = run([0xc4, 0x00, 0x50], { setup: (c) => { c.sp = 0x2000; } }); // CALL NZ, taken
    expect(cpu.pc).toBe(0x5000);
    expect(cpu.sp).toBe(0x1ffe);
    expect(cpu.read16(0x1ffe)).toBe(ORG + 3);
    expect(t).toBe(17);
  });

  it('PUSH/POP qq — stack layout and SP movement', () => {
    const { cpu, t } = run([0xc5, 0xd1], { setup: (c) => { c.sp = 0x2000; c.bc = 0x1234; }, steps: 2 });
    expect(cpu.bc).toBe(0x1234);
    expect(cpu.sp).toBe(0x2000);
    expect(t).toBe(21); // 11 + 10

    // PUSH AF stores A in the high byte and (f & 0xf0) in the low
    const { cpu: c2 } = run([0xf5], { setup: (c) => { c.sp = 0x2000; c.a = 0xab; c.f = 0xc5; } });
    expect(c2.read16(0x1ffe)).toBe(0xabc0); // f & 0xf0 = 0xc0
  });

  it('PUSH AF / POP AF round-trip (f low nibble masked)', () => {
    const { cpu } = run([0xf5, 0xf1], {
      setup: (c) => { c.sp = 0x2000; c.a = 0xab; c.f = 0xc5; },
      steps: 2,
    });
    expect(cpu.a).toBe(0xab);
    expect(cpu.f).toBe(0xc0); // low nibble always cleared by the model
  });

  it('RST p — pushes PC, jumps to p*8... target is op & 0x38', () => {
    const { cpu, t } = run([0xcf], { setup: (c) => { c.sp = 0x2000; } }); // RST 8
    expect(cpu.pc).toBe(0x08);
    expect(cpu.read16(0x1ffe)).toBe(ORG + 1);
    expect(t).toBe(11);
    const r38 = run([0xff], { setup: (c) => { c.sp = 0x2000; } }); // RST 38h
    expect(r38.cpu.pc).toBe(0x38);
  });

  it('stack wraps at 0x0000', () => {
    const { cpu } = run([0xc5], { setup: (c) => { c.sp = 0x0000; c.bc = 0x1234; } });
    expect(cpu.sp).toBe(0xfffe);
    expect(cpu.read8(0xffff)).toBe(0x12);
    expect(cpu.read8(0xfffe)).toBe(0x34);
    const back = run([0xc5, 0xc1], { setup: (c) => { c.sp = 0x0000; c.bc = 0x1234; }, steps: 2 });
    expect(back.cpu.bc).toBe(0x1234);
    expect(back.cpu.sp).toBe(0x0000);
  });
});

describe('exchanges and misc', () => {
  it('EX AF,AF\' — model quirk: f becomes af2 & 0xf0 (low nibble cleared)', () => {
    const { cpu, t } = run([0x08], { setup: (c) => { c.a = 0x12; c.f = 0xd0; c.af2 = 0x3450; } });
    expect(cpu.a).toBe(0x34);
    expect(cpu.f).toBe(0x50);
    expect(cpu.af2).toBe(0x12d0); // old f kept in the high-nibble mask
    expect(t).toBe(4);
  });

  it('EXX swaps the shadow set only', () => {
    const { cpu } = run([0xd9], {
      setup: (c) => { c.bc = 1; c.bc2 = 2; c.de = 3; c.de2 = 4; c.hl = 5; c.hl2 = 6; },
    });
    expect([cpu.bc, cpu.bc2, cpu.de, cpu.de2, cpu.hl, cpu.hl2]).toEqual([2, 1, 4, 3, 6, 5]);
  });

  it('EX DE,HL and EX (SP),HL', () => {
    const { cpu } = run([0xeb], { setup: (c) => { c.de = 0x1111; c.hl = 0x2222; } });
    expect([cpu.de, cpu.hl]).toEqual([0x2222, 0x1111]);

    const ex = run([0xe3], { setup: (c) => { c.sp = 0x2000; c.hl = 0x3456; c.write16(0x2000, 0x1122); } });
    expect(ex.cpu.hl).toBe(0x1122);
    expect(ex.cpu.read16(0x2000)).toBe(0x3456);
    expect(ex.t).toBe(19);
  });

  it('LD SP,HL', () => {
    const { cpu, t } = run([0xf9], { setup: (c) => { c.hl = 0x1234; } });
    expect(cpu.sp).toBe(0x1234);
    expect(t).toBe(6);
  });

  it('HALT stops the CPU; further steps cost 4 T and change nothing', () => {
    const { cpu, t } = run([0x76, 0x00], { steps: 2 });
    expect(cpu.halted).toBe(true);
    expect(cpu.pc).toBe(ORG + 1); // HALT is one byte; the next step changes nothing
    expect(t).toBe(8);
    const pcAfter = cpu.pc;
    cpu.step();
    expect(cpu.pc).toBe(pcAfter);
  });

  it('DI/EI are timing-only in this model', () => {
    expect(run([0xf3]).t).toBe(4);
    expect(run([0xfb]).t).toBe(4);
  });
});

describe('I/O', () => {
  it('OUT (n),A / IN A,(n) — accumulator drives A8-A15, 13 T', () => {
    // Z80 CPU manual: for OUT (n),A and IN A,(n) the accumulator is placed on
    // the high-order address lines A8-A15; B is only used by the
    // register-indirect IN/OUT (C),r and the block-transfer instructions.
    // This is what makes Spectrum keyboard row select work: LD A,<row>;
    // IN A,(0xFE) accesses port <row>FE.
    const out = run([0xd3, 0x56], { setup: (c) => { c.b = 0x34; c.a = 0x7b; } });
    expect(out.cpu.outLog).toEqual([[0x7b56, 0x7b]]); // B = 0x34 must be ignored
    expect(out.t).toBe(13);
    const inn = run([0xdb, 0x56], { setup: (c) => { c.b = 0x34; c.a = 0x7b; c.ports.set(0x7b56, 0xa5); } });
    expect(inn.cpu.a).toBe(0xa5); // A is the port high byte before being overwritten
    expect(inn.t).toBe(13);
  });

  it('default bus: IN A,(n) returns 0xff, OUT is discarded', () => {
    const { cpu } = run([0xdb, 0x00]);
    expect(cpu.a).toBe(0xff);
  });
});

describe('R register and fetch', () => {
  it('fetch() increments the low 7 bits of R and preserves bit 7', () => {
    const { cpu } = run([0x00], { setup: (c) => { c.r = 0x80 | 0x7f; } });
    expect(cpu.r).toBe(0x80 | 0x00); // 0x7f + 1 wraps the 7-bit counter
    const { cpu: c2 } = run([0x00, 0x00], { setup: (c) => { c.r = 0x05; }, steps: 2 });
    expect(c2.r).toBe(0x07);
  });
});