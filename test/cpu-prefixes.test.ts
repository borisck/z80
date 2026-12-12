// CPU regression tests — prefix handlers: CB (src/cpu/cb.ts), ED
// (src/cpu/ed.ts) and DD/FD indexed (src/cpu/idx.ts).
// Golden sequences per family: result + flags + T-costs. See PLAN.md M5.

import { describe, it, expect } from 'vitest';
import { run, flags, docFlags, ORG, F_C, F_Z, F_S, F_H, F_N, F_PV, PortedZ80 } from './helpers';

describe('CB — shifts and rotates', () => {
  it('RLC/RRC on A — carry out, flags from result, H/N clear', () => {
    const { cpu, t } = run([0xcb, 0x07], { setup: (c) => { c.a = 0x81; } }); // RLC A
    expect(cpu.a).toBe(0x03);
    // 0x03 has even parity -> P/V set (CB shifts test parity of the result)
    expect(docFlags(cpu)).toEqual({ C: true, N: false, PV: true, H: false, Z: false, S: false });
    expect(t).toBe(8);

    const rr = run([0xcb, 0x0f], { setup: (c) => { c.a = 0x01; } }); // RRC A
    expect(rr.cpu.a).toBe(0x80);
    expect(docFlags(rr.cpu).C).toBe(true);
    expect(docFlags(rr.cpu).S).toBe(true);
    expect(docFlags(rr.cpu).PV).toBe(false); // odd parity of 0x80
  });

  it('SLA/SRA/SRL — S keeps bit 7, SRL never does, SLL sets bit 0', () => {
    const sla = run([0xcb, 0x20], { setup: (c) => { c.b = 0x41; } }); // SLA B
    expect(sla.cpu.b).toBe(0x82);
    expect(docFlags(sla.cpu).C).toBe(false);
    expect(docFlags(sla.cpu).S).toBe(true);
    expect(sla.t).toBe(8);

    const sra = run([0xcb, 0x28], { setup: (c) => { c.b = 0x81; } }); // SRA B
    expect(sra.cpu.b).toBe(0xc0); // bit 7 kept
    expect(docFlags(sra.cpu).C).toBe(true);

    const srl = run([0xcb, 0x38], { setup: (c) => { c.b = 0x81; } }); // SRL B
    expect(srl.cpu.b).toBe(0x40); // bit 7 cleared
    expect(docFlags(srl.cpu).C).toBe(true);

    const sll = run([0xcb, 0x30], { setup: (c) => { c.b = 0x81; } }); // SLL B (undocumented)
    expect(sll.cpu.b).toBe(0x03); // (0x81 << 1) | 1
    expect(docFlags(sll.cpu).C).toBe(true);
  });

  it('RL/RR through the carry flag', () => {
    const rl = run([0xcb, 0x10], { setup: (c) => { c.b = 0x00; c.f = F_C; } }); // RL B
    expect(rl.cpu.b).toBe(0x01);
    expect(docFlags(rl.cpu).C).toBe(false); // old bit 7 (0) out

    const rr = run([0xcb, 0x18], { setup: (c) => { c.b = 0x01; c.f = F_C; } }); // RR B
    expect(rr.cpu.b).toBe(0x80);
    expect(docFlags(rr.cpu).C).toBe(true);
  });

  it('shifts on (HL) — memory updated, 15 T', () => {
    const { cpu, t } = run([0xcb, 0x06], { setup: (c) => { c.hl = 0x2000; c.write8(0x2000, 0x81); } }); // RLC (HL)
    expect(cpu.read8(0x2000)).toBe(0x03);
    expect(t).toBe(15);
  });

  it('zero result sets Z and PV', () => {
    const { cpu } = run([0xcb, 0x38], { setup: (c) => { c.b = 0x01; } }); // SRL B -> 0
    expect(cpu.b).toBe(0x00);
    expect(docFlags(cpu).Z).toBe(true);
    expect(docFlags(cpu).PV).toBe(true); // even parity of zero
  });
});

describe('CB — BIT/RES/SET', () => {
  it('BIT b,r — Z set iff bit clear, PV mirrors Z, H set, N reset, C preserved', () => {
    const set = run([0xcb, 0x78], { setup: (c) => { c.b = 0x80; c.f = F_C | F_Z; } }); // BIT 7,B
    expect(docFlags(set.cpu)).toEqual({ C: true, N: false, PV: false, H: true, Z: false, S: false });
    expect(set.t).toBe(8);

    const clear = run([0xcb, 0x40], { setup: (c) => { c.b = 0x00; c.f = F_C; } }); // BIT 0,B
    expect(docFlags(clear.cpu)).toEqual({ C: true, N: false, PV: true, H: true, Z: true, S: false });

    // X/Y copied from the operand (bits 3/5 of B = 0x28 -> X3 + Y5)
    const xy = run([0xcb, 0x40], { setup: (c) => { c.b = 0x28; } }); // BIT 0,B on 0x28
    expect(flags(xy.cpu).X3).toBe(true);
    expect(flags(xy.cpu).Y5).toBe(true);
  });

  it('BIT b,(HL) costs 12 T', () => {
    const { t } = run([0xcb, 0x46], { setup: (c) => { c.hl = 0x2000; } }); // BIT 0,(HL)
    expect(t).toBe(12);
  });

  it('RES/SET — no flags affected', () => {
    const res = run([0xcb, 0x98], { setup: (c) => { c.b = 0xff; c.f = F_C | F_Z | F_S; } }); // RES 3,B
    expect(res.cpu.b).toBe(0xf7);
    expect(res.cpu.f).toBe(F_C | F_Z | F_S);
    expect(res.t).toBe(8);

    const set = run([0xcb, 0xe8], { setup: (c) => { c.b = 0x00; c.f = F_C | F_Z | F_S; } }); // SET 5,B
    expect(set.cpu.b).toBe(0x20);
    expect(set.cpu.f).toBe(F_C | F_Z | F_S);
  });

  it('SET 0,(HL) — memory write, 15 T', () => {
    const { cpu, t } = run([0xcb, 0xc6], { setup: (c) => { c.hl = 0x2000; c.write8(0x2000, 0x00); } });
    expect(cpu.read8(0x2000)).toBe(0x01);
    expect(t).toBe(15);
  });
});

describe('ED — 16-bit ADC/SBC HL,rr', () => {
  it('ADC HL,BC — carry in, H from bit 11, X/Y from result high byte', () => {
    const { cpu, t } = run([0xed, 0x4a], { setup: (c) => { c.hl = 0xffff; c.bc = 0x0001; c.f = F_C; } });
    expect(cpu.hl).toBe(0x0001);
    expect(docFlags(cpu)).toEqual({ C: true, N: false, PV: false, H: true, Z: false, S: false });
    expect(t).toBe(15);

    // no carry in: 0x1234 + 0x0001
    const plain = run([0xed, 0x4a], { setup: (c) => { c.hl = 0x1234; c.bc = 0x0001; } });
    expect(plain.cpu.hl).toBe(0x1235);
    expect(docFlags(plain.cpu).C).toBe(false);
    expect(docFlags(plain.cpu).H).toBe(false);
  });

  it('SBC HL,DE — borrow flags, N set, X/Y from result high byte', () => {
    const { cpu, t } = run([0xed, 0x52], { setup: (c) => { c.hl = 0x0000; c.de = 0x0001; } });
    expect(cpu.hl).toBe(0xffff);
    const f = flags(cpu);
    expect(docFlags(cpu)).toEqual({ C: true, N: true, PV: false, H: true, Z: false, S: true });
    expect(f.X3).toBe(true); // 0xff high byte -> bits 3 and 5
    expect(f.Y5).toBe(true);
    expect(t).toBe(15);
  });
});

describe('ED — transfers, neg, IM, I/R, RLD/RRD, IN/OUT (C)', () => {
  it('LD (nn),rr / LD rr,(nn) — 4 bytes, 20 T', () => {
    const wr = run([0xed, 0x43, 0x00, 0x20], { setup: (c) => { c.bc = 0x1234; } }); // LD (2000h),BC
    expect(wr.cpu.read16(0x2000)).toBe(0x1234);
    expect(wr.cpu.pc).toBe(ORG + 4);
    expect(wr.t).toBe(20);

    const rd = run([0xed, 0x6b, 0x00, 0x20], { setup: (c) => { c.write16(0x2000, 0x9abc); } }); // LD HL,(2000h)
    expect(rd.cpu.hl).toBe(0x9abc);
    expect(rd.t).toBe(20);
  });

  it('NEG — result + flags golden (0 -> Z/PV, 1 -> C, 0x80 -> PV)', () => {
    const one = run([0xed, 0x44], { setup: (c) => { c.a = 0x01; } });
    expect(one.cpu.a).toBe(0xff);
    expect(docFlags(one.cpu)).toEqual({ C: true, N: true, PV: true, H: false, Z: false, S: true });
    expect(one.t).toBe(15);

    const zero = run([0xed, 0x44], { setup: (c) => { c.a = 0x00; } });
    expect(zero.cpu.a).toBe(0x00);
    expect(docFlags(zero.cpu)).toEqual({ C: false, N: true, PV: true, H: false, Z: true, S: false });

    const m80 = run([0xed, 0x44], { setup: (c) => { c.a = 0x80; } });
    expect(m80.cpu.a).toBe(0x80);
    expect(docFlags(m80.cpu).PV).toBe(true);
    expect(docFlags(m80.cpu).C).toBe(true);
  });

  it('IM 0/1/2 set the mode register only', () => {
    expect(run([0xed, 0x46]).cpu.im).toBe(0);
    expect(run([0xed, 0x56]).cpu.im).toBe(1);
    expect(run([0xed, 0x5e]).cpu.im).toBe(2);
    expect(run([0xed, 0x46]).t).toBe(8);
  });

  it('LD I,A / LD A,I — PV reflects IFF2 (M10.1), 9 T', () => {
    const wr = run([0xed, 0x47], { setup: (c) => { c.a = 0x37; } });
    expect(wr.cpu.i).toBe(0x37);
    expect(wr.t).toBe(9);

    // I = 0: Z set; PV <- IFF2 (clear here) — parity no longer feeds PV
    const zero = run([0xed, 0x57], { setup: (c) => { c.i = 0x00; c.f = F_C; } });
    expect(zero.cpu.a).toBe(0x00);
    expect(docFlags(zero.cpu)).toEqual({ C: true, N: false, PV: false, H: false, Z: true, S: false });

    // I = 0x12 (even parity): PV still tracks IFF2, not parity
    const pv = run([0xed, 0x57], { setup: (c) => { c.i = 0x12; } });
    expect(docFlags(pv.cpu).PV).toBe(false);
    expect(docFlags(pv.cpu).Z).toBe(false);

    // IFF2 set -> PV set even for odd-parity I
    const iff = run([0xed, 0x57], { setup: (c) => { c.i = 0x13; c.iff2 = true; } });
    expect(docFlags(iff.cpu).PV).toBe(true);
    expect(docFlags(iff.cpu).Z).toBe(false);
  });

  it('LD R,A / LD A,R', () => {
    const wr = run([0xed, 0x4f], { setup: (c) => { c.a = 0x5a; } });
    expect(wr.cpu.r).toBe(0x5a);
    // LD A,R: the ED prefix and the opcode byte each increment R's low 7
    // bits, so R reads as 0xa5 + 2 = 0xa7 by execution time.
    const rd = run([0xed, 0x5f], { setup: (c) => { c.r = 0xa5; } });
    expect(rd.cpu.a).toBe(0xa7);
  });

  it('RLD / RRD — nibble rotates through A and (HL), 18 T', () => {
    const rld = run([0xed, 0x67], { setup: (c) => { c.a = 0x1f; c.hl = 0x2000; c.write8(0x2000, 0x34); } });
    expect(rld.cpu.read8(0x2000)).toBe(0xf3); // A_low -> M_high, M_high -> M_low, M_low -> A_low
    expect(rld.cpu.a).toBe(0x14);
    expect(docFlags(rld.cpu)).toEqual({ C: false, N: false, PV: true, H: false, Z: false, S: false });
    expect(rld.t).toBe(18);

    const rrd = run([0xed, 0x6f], { setup: (c) => { c.a = 0x1f; c.hl = 0x2000; c.write8(0x2000, 0x34); } });
    expect(rrd.cpu.read8(0x2000)).toBe(0x3f);
    expect(rrd.cpu.a).toBe(0x13);
  });

  it('IN r,(C) — data into r, flags from data, C preserved, 12 T', () => {
    const { cpu, t } = run([0xed, 0x40], {
      setup: (c) => { c.b = 0x34; c.c = 0x56; c.f = F_C; c.ports.set(0x3456, 0x00); },
    }); // IN B,(C)
    expect(cpu.b).toBe(0x00);
    expect(docFlags(cpu)).toEqual({ C: true, N: false, PV: true, H: true, Z: true, S: false });
    expect(t).toBe(12);

    // ED 70: IN (C) — data discarded, flags still set from it
    const disc = run([0xed, 0x70], { setup: (c) => { c.b = 0; c.c = 0x10; c.ports.set(0x0010, 0x80); } });
    expect(disc.cpu.a).toBe(0);
    expect(docFlags(disc.cpu).S).toBe(true);
  });

  it('OUT (C),r — port address (B<<8)|C, flags unaffected, 12 T', () => {
    const outB = run([0xed, 0x41], { setup: (c) => { c.b = 0x34; c.c = 0x56; c.d = 0x7b; } });
    expect(outB.cpu.outLog).toEqual([[0x3456, 0x34]]); // B register value
    expect(outB.cpu.f).toBe(0);
    expect(outB.t).toBe(12);
    // OUT (C),A is ED 79 (the post-M1 fix)
    const outA = run([0xed, 0x79], { setup: (c) => { c.b = 1; c.c = 2; c.a = 0xaa; } });
    expect(outA.cpu.outLog).toEqual([[0x0102, 0xaa]]);
  });
});

describe('ED — block instructions', () => {
  it('LDI — transfer, pointers move, BC--, PV = BC!=0, N reset, A and others preserved', () => {
    const { cpu, t } = run([0xed, 0xa0], {
      setup: (c) => {
        c.hl = 0x2000; c.de = 0x3000; c.bc = 3;
        c.a = 0x42; // block transfers must not touch the accumulator
        c.write8(0x2000, 0x5a);
        c.f = F_C | F_Z | F_S;
      },
    });
    expect(cpu.a).toBe(0x42); // LDI leaves A alone (real Z80)
    expect(cpu.read8(0x3000)).toBe(0x5a);
    expect(cpu.hl).toBe(0x2001);
    expect(cpu.de).toBe(0x3001);
    expect(cpu.bc).toBe(2);
    expect(docFlags(cpu)).toEqual({ C: true, N: false, PV: true, H: false, Z: true, S: true });
    expect(t).toBe(16);
  });

  it('LDIR — runs to BC=0; 21 T per iteration except the last (16 T)', () => {
    const { cpu, t } = run([0xed, 0xb0], {
      setup: (c) => {
        c.hl = 0x2000; c.de = 0x3000; c.bc = 3;
        c.a = 0x99; // the Sinclair boot clear-loop counts in A across LDIR
        c.write8(0x2000, 1); c.write8(0x2001, 2); c.write8(0x2002, 3);
      },
    });
    expect(cpu.a).toBe(0x99); // LDIR leaves A alone (real Z80)
    expect(cpu.bc).toBe(0);
    expect(cpu.read8(0x3000)).toBe(1);
    expect(cpu.read8(0x3002)).toBe(3);
    expect(docFlags(cpu).PV).toBe(false); // BC reached 0
    expect(t).toBe(21 + 21 + 16);
  });

  it('LDIR with BC=0 — do-while runs exactly one iteration (edge case)', () => {
    const { cpu, t } = run([0xed, 0xb0], {
      setup: (c) => { c.hl = 0x2000; c.de = 0x3000; c.bc = 0; c.write8(0x2000, 0x7e); },
    });
    expect(cpu.bc).toBe(0xffff); // wrapped after the single decrement
    expect(cpu.read8(0x3000)).toBe(0x7e);
    expect(docFlags(cpu).PV).toBe(true); // BC != 0 after the wrap
    expect(t).toBe(16);
  });

  it('CPI — compare, HL/BC move, PV = BC!=0', () => {
    const { cpu, t } = run([0xed, 0xa1], {
      setup: (c) => { c.a = 0x07; c.hl = 0x2000; c.bc = 2; c.write8(0x2000, 0x07); },
    });
    expect(cpu.hl).toBe(0x2001);
    expect(cpu.bc).toBe(1);
    expect(docFlags(cpu).Z).toBe(true); // matched
    expect(docFlags(cpu).PV).toBe(true); // BC != 0
    expect(t).toBe(16);
  });

  it('CPIR — stops on match or BC=0; 21 T per step except the last', () => {
    // data: 01 07 xx — A=07 matches on the second byte
    const { cpu, t } = run([0xed, 0xb1], {
      setup: (c) => {
        c.a = 0x07; c.hl = 0x2000; c.bc = 3;
        c.write8(0x2000, 0x01); c.write8(0x2001, 0x07); c.write8(0x2002, 0x07);
      },
    });
    expect(cpu.bc).toBe(1); // two comparisons
    expect(cpu.hl).toBe(0x2002);
    expect(docFlags(cpu).Z).toBe(true);
    expect(t).toBe(21 + 16);
  });

  it('INI/INIR — input into (HL), B countdown, 16/21+16 T', () => {
    const ini = run([0xed, 0xa2], {
      setup: (c) => { c.b = 2; c.c = 0x10; c.hl = 0x2000; c.ports.set(0x0210, 0xaa); },
    });
    expect(ini.cpu.read8(0x2000)).toBe(0xaa);
    expect(ini.cpu.hl).toBe(0x2001);
    expect(ini.cpu.b).toBe(1);
    expect(docFlags(ini.cpu).PV).toBe(true); // B != 0
    expect(ini.t).toBe(16);

    // INIR: the port address is BC, and B is the countdown — so the second
    // iteration reads port 0x0110, not 0x0210 (real-Z80 behaviour).
    const inir = run([0xed, 0xb2], {
      setup: (c) => {
        c.b = 2; c.c = 0x10; c.hl = 0x2000;
        c.ports.set(0x0210, 0x55); c.ports.set(0x0110, 0x66);
      },
    });
    expect(inir.cpu.b).toBe(0);
    expect(inir.cpu.read8(0x2000)).toBe(0x55);
    expect(inir.cpu.read8(0x2001)).toBe(0x66);
    expect(docFlags(inir.cpu).PV).toBe(false);
    expect(inir.t).toBe(21 + 16);
  });

  it('OTIR — outputs (HL) to port C, B countdown', () => {
    const { cpu, t } = run([0xed, 0xb3], {
      setup: (c) => {
        c.b = 2; c.c = 0x10; c.hl = 0x2000;
        c.write8(0x2000, 0x11); c.write8(0x2001, 0x22);
      },
    });
    // Same live-BC quirk as INIR: the port address follows the B countdown.
    expect(cpu.outLog).toEqual([[0x0210, 0x11], [0x0110, 0x22]]);
    expect(cpu.b).toBe(0);
    expect(t).toBe(21 + 16);
  });
});

describe('DD/FD — indexed addressing', () => {
  it('LD IX,nn / LD IY,nn — 14 T', () => {
    const { cpu, t } = run([0xdd, 0x21, 0x34, 0x12]);
    expect(cpu.ix).toBe(0x1234);
    expect(cpu.hl).toBe(0); // HL untouched
    expect(t).toBe(14);
    const iy = run([0xfd, 0x21, 0x00, 0x56]);
    expect(iy.cpu.iy).toBe(0x5600);
  });

  it('LD (nn),IX / LD IX,(nn) — 20 T', () => {
    const wr = run([0xdd, 0x22, 0x00, 0x20], { setup: (c) => { c.ix = 0x1234; } });
    expect(wr.cpu.read16(0x2000)).toBe(0x1234);
    expect(wr.t).toBe(20);
    const rd = run([0xdd, 0x2a, 0x00, 0x20], { setup: (c) => { c.write16(0x2000, 0x9abc); } });
    expect(rd.cpu.ix).toBe(0x9abc);
    expect(rd.t).toBe(20);
  });

  it('ADD IX,rr — 15 T, H/C from 16-bit add, flags like ADD HL,rr', () => {
    const { cpu, t } = run([0xdd, 0x29], { setup: (c) => { c.ix = 0x1234; } }); // ADD IX,IX
    expect(cpu.ix).toBe(0x2468);
    expect(t).toBe(15);

    const cy = run([0xdd, 0x29], { setup: (c) => { c.ix = 0xffff; } });
    expect(cy.cpu.ix).toBe(0xfffe);
    expect(docFlags(cy.cpu).C).toBe(true);
    expect(docFlags(cy.cpu).H).toBe(true);

    // Regression (stale carry): C must be THIS add's carry-out, never the
    // incoming C — same fix as Z80.addhl (see cpu.test.ts).
    const stale = run([0xdd, 0x09], { setup: (c) => { c.f = F_C; c.ix = 0x000a; c.bc = 0x0001; } });
    expect(stale.cpu.ix).toBe(0x000b);
    expect(docFlags(stale.cpu).C).toBe(false);
    const staleIy = run([0xfd, 0x09], { setup: (c) => { c.f = F_C; c.iy = 0x000a; c.bc = 0x0001; } });
    expect(staleIy.cpu.iy).toBe(0x000b);
    expect(docFlags(staleIy.cpu).C).toBe(false);
  });

  it('INC IX / DEC IX — no flags, wrap, 23 T', () => {
    const inc = run([0xdd, 0x23], { setup: (c) => { c.ix = 0x1234; c.f = 0xa5; } });
    expect(inc.cpu.ix).toBe(0x1235);
    expect(inc.cpu.f).toBe(0xa5);
    expect(inc.t).toBe(23);
    const wrap = run([0xdd, 0x2b], { setup: (c) => { c.ix = 0x0000; } });
    expect(wrap.cpu.ix).toBe(0xffff);
  });

  it('PUSH IX / POP IX / EX (SP),IX / LD SP,IX', () => {
    const push = run([0xdd, 0xe5], { setup: (c) => { c.sp = 0x2000; c.ix = 0x1234; } });
    expect(push.cpu.sp).toBe(0x1ffe);
    expect(push.cpu.read16(0x1ffe)).toBe(0x1234);
    expect(push.t).toBe(15);

    const pop = run([0xdd, 0xe1], { setup: (c) => { c.sp = 0x2000; c.write16(0x2000, 0x9abc); c.ix = 0; } });
    expect(pop.cpu.ix).toBe(0x9abc);
    expect(pop.cpu.sp).toBe(0x2002); // POP reads at SP, then advances past it
    expect(pop.t).toBe(14);

    const ex = run([0xdd, 0xe3], { setup: (c) => { c.sp = 0x2000; c.ix = 0x3456; c.write16(0x2000, 0x1122); } });
    expect(ex.cpu.ix).toBe(0x1122);
    expect(ex.cpu.read16(0x2000)).toBe(0x3456);
    expect(ex.t).toBe(23);

    const sp = run([0xdd, 0xf9], { setup: (c) => { c.ix = 0x1234; } });
    expect(sp.cpu.sp).toBe(0x1234);
    expect(sp.t).toBe(10);
  });

  it('JP (IX) / JP (IY) — jump through the index register, 8 T', () => {
    // The BEEPER path (ROM 03B5) ends in DD E9 / FD E9: a regression here
    // silently re-executes JP (HL) and derails the first keypress.
    const ix = run([0xdd, 0xe9], { setup: (c) => { c.ix = 0x1234; c.hl = 0x0032; } });
    expect(ix.cpu.pc).toBe(0x1234);
    expect(ix.cpu.hl).toBe(0x0032); // HL untouched — not JP (HL)
    expect(ix.t).toBe(8);

    const iy = run([0xfd, 0xe9], { setup: (c) => { c.iy = 0x5678; c.hl = 0x0032; } });
    expect(iy.cpu.pc).toBe(0x5678);
    expect(iy.cpu.hl).toBe(0x0032);
    expect(iy.t).toBe(8);
  });

  it('DD CB d op — displacement precedes the op byte; shifts on (IX+d)', () => {
    const { cpu, t } = run([0xdd, 0xcb, 0x02, 0x06], {
      setup: (c) => { c.ix = 0x1000; c.write8(0x1002, 0x81); },
    }); // RLC (IX+2)
    expect(cpu.read8(0x1002)).toBe(0x03);
    expect(docFlags(cpu).C).toBe(true);
    expect(t).toBe(23);
  });

  it('DD CB — BIT on (IX+d) with negative displacement wraps the index', () => {
    const { cpu } = run([0xdd, 0xcb, 0xfe, 0x46], {
      setup: (c) => { c.ix = 0x0000; c.write8(0xfffe, 0x00); },
    }); // BIT 0,(IX-2)
    expect(docFlags(cpu).Z).toBe(true);
    expect(docFlags(cpu).H).toBe(true);
  });

  it('DD CB — RES on (IY+d)', () => {
    const { cpu } = run([0xfd, 0xcb, 0x01, 0x9e], {
      setup: (c) => { c.iy = 0x2000; c.write8(0x2001, 0xff); },
    }); // RES 3,(IY+1)
    expect(cpu.read8(0x2001)).toBe(0xf7);
  });

  it('LD (IX+d),n / INC (IX+d) / DEC — memory slot ops, 19/23/23 T', () => {
    const ld = run([0xdd, 0x36, 0x05, 0x2a], { setup: (c) => { c.ix = 0x1000; } });
    expect(ld.cpu.read8(0x1005)).toBe(0x2a);
    expect(ld.t).toBe(19);

    const inc = run([0xdd, 0x34, 0x00], { setup: (c) => { c.ix = 0x1000; c.write8(0x1000, 0x7f); } });
    expect(inc.cpu.read8(0x1000)).toBe(0x80);
    expect(docFlags(inc.cpu).PV).toBe(true);
    expect(inc.t).toBe(23);

    const dec = run([0xdd, 0x35, 0x01], { setup: (c) => { c.ix = 0x1000; c.write8(0x1001, 0x00); } });
    expect(dec.cpu.read8(0x1001)).toBe(0xff);
    expect(dec.t).toBe(23);
  });

  it('LD r,(IX+d) / LD (IX+d),r — 19 T', () => {
    const rd = run([0xdd, 0x7e, 0x03], { setup: (c) => { c.ix = 0x1000; c.write8(0x1003, 0xab); } }); // LD A,(IX+3)
    expect(rd.cpu.a).toBe(0xab);
    expect(rd.t).toBe(19);

    const wr = run([0xdd, 0x77, 0x02], { setup: (c) => { c.ix = 0x1000; c.a = 0x5c; } }); // LD (IX+2),A
    expect(wr.cpu.read8(0x1002)).toBe(0x5c);
    expect(wr.t).toBe(19);
  });

  it('ALU A,(IX+d) — 19 T', () => {
    const { cpu, t } = run([0xdd, 0x86, 0x01], { setup: (c) => { c.ix = 0x1000; c.a = 0x10; c.write8(0x1001, 0x20); } });
    expect(cpu.a).toBe(0x30);
    expect(t).toBe(19);
  });

  it('prefix with a non-memory op delegates to execMain (+4 T), no displacement', () => {
    // DD B0 = OR B (the 6 is in the fn field, not a memory slot) — 4 + 4 T
    const { cpu, t } = run([0xdd, 0xb0], { setup: (c) => { c.a = 0b1100; c.b = 0b1010; } });
    expect(cpu.a).toBe(0b1110);
    expect(cpu.pc).toBe(ORG + 2); // no displacement byte consumed
    expect(t).toBe(8);

    // DD 21 is an indexed 16-bit op (handled above); DD 76 is a timing NOP
    const nop = run([0xdd, 0x76]);
    expect(nop.cpu.halted).toBe(false);
    expect(nop.cpu.pc).toBe(ORG + 2);
    expect(nop.t).toBe(4);
  });

  it('DD 30/32/33/37 — rrr-field-6 neighbours are NOT memory ops', () => {
    // These share the 0x34-0x37 rrr-field value but must delegate to the
    // unprefixed instruction: no displacement byte, no (IX+d) side effects.
    // The dispatch routes them straight to execMain, so they keep the
    // unprefixed T-cost (the +4 prefix surcharge only applies on the
    // execMainIdx re-execution path).
    // DD 30 = JR NC (taken, C clear): prefix + opcode + rel8 + rel
    const jr = run([0xdd, 0x30, 0x02], { setup: (c) => { c.f = 0; } });
    expect(jr.cpu.pc).toBe(ORG + 5);
    expect(jr.t).toBe(12);

    // DD 33 = INC SP, flags untouched
    const inc = run([0xdd, 0x33], { setup: (c) => { c.sp = 0x1234; c.f = 0xa5; } });
    expect(inc.cpu.sp).toBe(0x1235);
    expect(inc.cpu.f).toBe(0xa5);
    expect(inc.cpu.hl).toBe(0); // nothing written through (HL)
    expect(inc.t).toBe(6);

    // DD 37 = SCF
    const scf = run([0xdd, 0x37], { setup: (c) => { c.f = F_H | F_N; } });
    expect(docFlags(scf.cpu).C).toBe(true);
    expect(docFlags(scf.cpu).H).toBe(false);
    expect(scf.t).toBe(4);
  });

  it('LD (IX+d),n with a negative displacement wraps below 0x0000', () => {
    const { cpu } = run([0xdd, 0x36, 0xfe, 0x55], { setup: (c) => { c.ix = 0x0000; } });
    expect(cpu.read8(0xfffe)).toBe(0x55);
  });

  it('LD (IY+d),n', () => {
    const { cpu, t } = run([0xfd, 0x36, 0x02, 0x11], { setup: (c) => { c.iy = 0x2000; } });
    expect(cpu.read8(0x2002)).toBe(0x11);
    expect(t).toBe(19);
  });
});