// ULA timing core tests (PLAN-zxspectrum.md M11.2) — golden T-state traces
// computed by hand from the c.s.s. 48K FAQ tables, never from implementation
// output:
//
// - Frame geometry: 312 lines × 224 T = 69888 T per frame; a line = 128 T
//   screen fetch + 24 right border + 48 h-retrace + 24 left border; the first
//   screen byte (0x4000) is displayed at +14336 = 64 lines after the INT.
// - Memory contention: accesses to 0x4000-0x7FFF during the 128-T screen
//   window of each of the 192 screen lines (frameT [14335 + 224k,
//   14463 + 224k)) are delayed 6,5,4,3,2,1,0,0 T per 8-T cycle from the
//   window start (FAQ: "At cycle 14335 ... the delay is 6 cycles").
// - I/O contention: the FAQ's Contended Input/Output pattern table — four
//   patterns keyed by (port high byte in 0x40-0x7F?) × (low bit):
//   N:1,C:3 / N:4 / C:1,C:3 / C:1,C:1,C:1,C:1. A "C:n" step takes the
//   memory-style delay at the current (already-advanced) T and then advances
//   n; an "N:n" step only advances.
// - Instruction placement: the CPU polls the bus at each access phase's
//   absolute T = instruction-start T + FAQ Instruction Breakdown offsets
//   (access-table.ts): LD (HL),A = pc:4,hl:3 → the write at +4; INC (HL) =
//   pc:4,hl:3,filler:1,hl(write):3 → read at +4, write at +8+w1 (the first
//   access's waits shift the second); IN/OUT (n),A = pc:4,pc+1:3,IO → the
//   transfer at +7.
// - Floating bus: a read of an unmapped port returns the ULA's current fetch
//   byte during screen fetch, 0xFF otherwise; ports whose high byte is
//   0x40-0x7F never float (the address is decoded/treated as contended).
// - Interrupt phase: INT asserted at each frame boundary and held until
//   accepted; first screen byte at +14336; 69888 T frames. HALT2INT-style
//   golden: a CPU halted from T=0 wakes at the frame boundary (T=69888) and
//   accepts the IM1 acknowledge 13 T later — the wake lands exactly on the
//   ULA's frame grid.
// - Early/late variant (FAQ, May-2004 note): "others are one T state later
//   for all timings" — late(t) === early(t-1).
//
// Known handler-vs-FAQ-table T discrepancies (M11.1 notes; placement
// unaffected) are asserted as documented deviations in the last describe:
// ADD HL,dd (handler 6 vs FAQ 11), NEG (15 vs 8), IN/OUT (n),A (13 vs 11),
// DD CB BIT b,(ii+n) (23 vs 20).

import { describe, it, expect } from 'vitest';
import { Z80 } from '../src/cpu/cpu';
import { Bus } from '../src/cpu/bus';
import {
  UlaTiming, FRAME_T, LINE_T, SCREEN_LINES, SCREEN_WINDOW_T,
  FIRST_CONTENTION_T, FIRST_DISPLAY_BYTE_T, PRE_SCREEN_LINES,
} from '../src/machines/zxspectrum/ula';
import { MAIN_TABLE, ED_TABLE, rowT } from '../src/cpu/access-table';
import { ORG } from './helpers';

/** Absolute T of relative position `rel` within the k-th line's screen
 *  window (early variant: frameT === absolute T). Window k starts at
 *  14335 + 224k and spans 128 T. */
function tAt(rel: number, k = 0): number {
  return FIRST_CONTENTION_T + k * LINE_T + rel;
}

/**
 * Flat memory + the ULA contention engine + the floating bus — the minimal
 * M12-style wiring M11.2 tests against: waitCycles() delegates to the ULA at
 * the access's absolute T (the CPU's access-plan machinery polls it at each
 * access point), unmapped port reads float (0xFE stays the ULA port: no
 * keyboard matrix until M12), OUT is discarded (border latch is M12).
 */
class UlaBus implements Bus {
  readonly ula: UlaTiming;
  private readonly mem = new Uint8Array(0x10000);

  constructor(ula: UlaTiming) { this.ula = ula; }

  read8(addr: number, _t: number): number { return this.mem[addr & 0xffff]!; }
  write8(addr: number, v: number, _t: number): void { this.mem[addr & 0xffff] = v & 0xff; }
  in8(port: number, t: number): number {
    if ((port & 0xffff) === 0xfe) return 0xff; // ULA port: keyboard is M12
    return this.ula.floatingRead(t);
  }
  out8(_port: number, _v: number, _t: number): void { /* border latch: M12 */ }
  waitCycles(kind: 'mem' | 'io', addr: number, t: number): number {
    return this.ula.waitCycles(kind, addr, t);
  }
}

interface UlaCpuOpts {
  /** Absolute T the first instruction starts at (default 0). */
  t0?: number;
  variant?: 'early' | 'late';
  setup?: (cpu: Z80, bus: UlaBus, ula: UlaTiming) => void;
}

/** Z80 + UlaBus with `program` at ORG and the CPU's T clocked to `t0`. */
function makeUlaCpu(program: number[], opts: UlaCpuOpts = {}) {
  const ula = new UlaTiming(opts.variant ?? 'early');
  const bus = new UlaBus(ula);
  const cpu = new Z80();
  cpu.bus = bus;
  cpu.pc = ORG;
  program.forEach((b, i) => bus.write8((ORG + i) & 0xffff, b, 0));
  cpu.tStates = opts.t0 ?? 0;
  opts.setup?.(cpu, bus, ula);
  return { cpu, bus, ula };
}

/** One LD (HL),A (0x77) starting at absolute T `t0`: returns its T-cost. */
function stepLdHlA(t0: number, hl = 0x4000): number {
  const { cpu } = makeUlaCpu([0x77], { t0, setup: (c) => { c.a = 0x5a; c.hl = hl; } });
  return cpu.step();
}

/** One INC (HL) (0x34) starting at absolute T `t0`: returns its T-cost. */
function stepIncHl(t0: number, hl = 0x4000): number {
  const { cpu } = makeUlaCpu([0x34], { t0, setup: (c) => { c.hl = hl; } });
  return cpu.step();
}

// ---- frame geometry ------------------------------------------------------------

describe('frame geometry', () => {
  it('69888 T per frame = 312 lines × 224; first display byte at +14336 = 64 lines', () => {
    expect(FRAME_T).toBe(69888);
    expect(FRAME_T).toBe(312 * LINE_T);
    expect(LINE_T).toBe(224);
    // A line: 128 screen + 24 right border + 48 h-retrace + 24 left border.
    expect(SCREEN_WINDOW_T + 24 + 48 + 24).toBe(LINE_T);
    expect(FIRST_CONTENTION_T).toBe(14335); // first contended T (FAQ)
    expect(FIRST_DISPLAY_BYTE_T).toBe(14336);
    // 14336 = 64 × 224 exactly → INT sits at the same within-line offset as
    // the first display byte, 64 lines earlier (frameT 0, not a line edge).
    expect(PRE_SCREEN_LINES * LINE_T).toBe(FIRST_DISPLAY_BYTE_T);
    expect(FIRST_DISPLAY_BYTE_T - FIRST_CONTENTION_T).toBe(1);
  });

  it('frameT wraps at 69888 (absolute-T grid, mod frame)', () => {
    const ula = new UlaTiming('early');
    expect(ula.frameT(0)).toBe(0);
    expect(ula.frameT(69887)).toBe(69887);
    expect(ula.frameT(69888)).toBe(0);
    expect(ula.frameT(2 * FRAME_T + 100)).toBe(100);
  });

  it('exactly 192 × 128 = 24576 contended T per frame; windows [14335+224k, +128)', () => {
    const ula = new UlaTiming('early');
    let count = 0;
    for (let t = 0; t < FRAME_T; t++) if (ula.isScreenFetch(t)) count++;
    expect(count).toBe(SCREEN_LINES * SCREEN_WINDOW_T); // 24576
    expect(SCREEN_LINES).toBe(192);
    // Window edges: line 0 starts at the first contended T; each window is
    // 128 T followed by 96 T of border/retrace.
    expect(ula.isScreenFetch(14334)).toBe(false);
    expect(ula.isScreenFetch(14335)).toBe(true);
    expect(ula.isScreenFetch(14462)).toBe(true); // last T of line 0's window
    expect(ula.isScreenFetch(14463)).toBe(false); // border
    expect(ula.isScreenFetch(14558)).toBe(false);
    expect(ula.isScreenFetch(14559)).toBe(true); // line 1: 14335 + 224
    // Last window: k = 191 → [14335 + 191×224, +128) = [57119, 57247).
    expect(ula.isScreenFetch(57119)).toBe(true);
    expect(ula.isScreenFetch(57246)).toBe(true);
    expect(ula.isScreenFetch(57247)).toBe(false);
  });
});
// ---- memory contention: LD (HL),A ------------------------------------------------

describe('memory contention — LD (HL),A (pc:4, hl:3 → write at t0+4)', () => {
  // Hand-computed goldens, early variant. T = 7 (handler) + delay(write@t0+4);
  // delay = pattern[rel & 7] of the 6,5,4,3,2,1,0,0 table, rel = frameT-14335-224k.
  it('uncontended outside the screen windows (border/retrace, pre-screen)', () => {
    expect(stepLdHlA(0)).toBe(7);            // write @ frameT 4 — pre-screen
    expect(stepLdHlA(tAt(200))).toBe(7);     // write @ rel 200 ≥ 128 — border
  });

  it('contended at the pattern’s delays for writes across the 8-T cycle', () => {
    // write@14335 (rel 0)  → 6 → 13   (t0 = 14331)
    expect(stepLdHlA(14335 - 4)).toBe(13);
    // write@14336 (rel 1)  → 5 → 12
    expect(stepLdHlA(14336 - 4)).toBe(12);
    // write@14337 (rel 2)  → 4 → 11
    expect(stepLdHlA(14337 - 4)).toBe(11);
    // write@14338 (rel 3)  → 3 → 10
    expect(stepLdHlA(14338 - 4)).toBe(10);
    // write@14339 (rel 4)  → 2 →  9
    expect(stepLdHlA(14339 - 4)).toBe(9);
    // write@14340 (rel 5)  → 1 →  8
    expect(stepLdHlA(14340 - 4)).toBe(8);
    // write@14341 (rel 6)  → 0 →  7   (the pattern’s two zero slots)
    expect(stepLdHlA(14341 - 4)).toBe(7);
    // write@14342 (rel 7)  → 0 →  7
    expect(stepLdHlA(14342 - 4)).toBe(7);
  });

  it('no contention past the window end, and the pattern repeats each line', () => {
    // write@14463 = first T past line 0’s 128-T window (border) → 0.
    expect(stepLdHlA(14463 - 4)).toBe(7);
    // write@14567: line 1’s window starts at 14559; rel 8 → pattern[0] = 6,
    // same phase as rel 0 of line 0.
    expect(stepLdHlA(14567 - 4)).toBe(13);
    // ...and the last screen line contends like the first (rel 0).
    expect(stepLdHlA(57119 - 4)).toBe(13);
  });

  it('only 0x4000-0x7FFF contends — ROM and high RAM are never held', () => {
    // Same write T (14335, rel 0): contended RAM delays 6, ROM/high RAM 0.
    expect(stepLdHlA(14335 - 4, 0x4000)).toBe(13);
    expect(stepLdHlA(14335 - 4, 0x7fff)).toBe(13);
    expect(stepLdHlA(14335 - 4, 0x3fff)).toBe(7);  // ROM
    expect(stepLdHlA(14335 - 4, 0x8000)).toBe(7);  // high RAM
  });

  it('waits fold into step()’s return and the CPU’s T counter', () => {
    const { cpu } = makeUlaCpu([0x77], { t0: 14331, setup: (c) => { c.a = 0x5a; c.hl = 0x4000; } });
    const t = cpu.step();
    expect(t).toBe(13);                 // 7 + 6
    expect(cpu.tStates).toBe(14331 + 13);
    expect(cpu.read8(0x4000)).toBe(0x5a);
  });
});

// ---- memory contention: INC (HL) -------------------------------------------------

describe('memory contention — INC (HL) (pc:4, hl:3, filler:1, hl(write):3)', () => {
  // T = 11 + w1(read@t0+4) + w2(write@t0+8+w1): the read’s waits shift the
  // write’s query point — the second access sees a different pattern slot.
  it('uncontended outside the windows', () => {
    expect(stepIncHl(0)).toBe(11); // read @ 4, write @ 12
  });

  it('hand-computed contended traces', () => {
    // t0 = 14331: read@14335 (rel 0 → 6); write@14331+8+6 = 14345
    // (rel 10 → pattern[2] = 4) → 11 + 6 + 4 = 21.
    expect(stepIncHl(14331)).toBe(21);
    // t0 = 14336: read@14340 (rel 5 → 1); write@14336+8+1 = 14345 (rel 10 → 4)
    // → 11 + 1 + 4 = 16.
    expect(stepIncHl(14336)).toBe(16);
    // t0 = 14337: read@14341 (rel 6 → 0); write@14337+8+0 = 14345 (rel 10 → 4)
    // → 11 + 0 + 4 = 15.
    expect(stepIncHl(14337)).toBe(15);
  });

  it('DEC (HL) has the same shape', () => {
    const { cpu } = makeUlaCpu([0x35], { t0: 14331, setup: (c) => { c.hl = 0x4000; } });
    expect(cpu.step()).toBe(21); // identical placement to INC (HL)
  });
});

// ---- waitCycles dispatch ----------------------------------------------------------

describe('UlaTiming.waitCycles dispatch', () => {
  it('mem → the address-checked pattern delay; io → the I/O pattern table', () => {
    const ula = new UlaTiming('early');
    expect(ula.waitCycles('mem', 0x4000, tAt(0))).toBe(6);  // rel 0
    expect(ula.waitCycles('mem', 0x4000, tAt(6))).toBe(0);  // rel 6 → zero slot
    expect(ula.waitCycles('mem', 0x3fff, tAt(0))).toBe(0);  // ROM: never
    expect(ula.waitCycles('mem', 0x8000, tAt(0))).toBe(0);  // high RAM: never
    expect(ula.waitCycles('io', 0xfe, tAt(0))).toBe(5);     // N:1,C:3 → delay(t+1) = rel 1
    expect(ula.waitCycles('io', 0x40fe, tAt(0))).toBe(11);  // C:1,C:3 → 6 + 5
  });
});
// ---- I/O contention: the four FAQ patterns (unit) ---------------------------------

describe('I/O contention — the four FAQ patterns (ula.ioWaits)', () => {
  // Pattern table (FAQ Contended Input/Output), keyed by (high byte in
  // 0x40-0x7F?) × (low bit):   No/reset → N:1,C:3 · No/set → N:4 ·
  // Yes/reset → C:1,C:3 · Yes/set → C:1,C:1,C:1,C:1.
  // "C:n" = pattern delay at the current (already-advanced) T, then advance n;
  // "N:n" = advance only. Goldens at rel 8 (t = 14343; delays 6,5,4,3,...):
  it('N:1,C:3 (even, high byte outside 0x40-0x7F — e.g. the ULA port 0xFE)', () => {
    const ula = new UlaTiming('early');
    // delay(t+1) = delay(rel 9) = 5
    expect(ula.ioWaits(0x00fe, tAt(8))).toBe(5);
    expect(ula.ioWaits(0x00fe, tAt(0))).toBe(5);  // delay(rel 1) = 5
    expect(ula.ioWaits(0x00fe, tAt(6))).toBe(0);  // delay(rel 7) = 0
  });

  it('N:4 (odd, high byte outside — no contention ever)', () => {
    const ula = new UlaTiming('early');
    expect(ula.ioWaits(0x00ff, tAt(0))).toBe(0);
    expect(ula.ioWaits(0x00ff, tAt(8))).toBe(0);
    expect(ula.ioWaits(0x00ff, tAt(127))).toBe(0);
  });

  it('C:1,C:3 (even, high byte in 0x40-0x7F)', () => {
    const ula = new UlaTiming('early');
    // rel 0: delay(0) + delay(1) = 6 + 5 = 11
    expect(ula.ioWaits(0x40fe, tAt(0))).toBe(11);
    // rel 8: delay(8) + delay(9) = 6 + 5 = 11
    expect(ula.ioWaits(0x40fe, tAt(8))).toBe(11);
    // rel 6: delay(6) + delay(7) = 0 + 0 = 0 (the pattern’s zero slots)
    expect(ula.ioWaits(0x40fe, tAt(6))).toBe(0);
  });

  it('C:1,C:1,C:1,C:1 (odd, high byte in 0x40-0x7F)', () => {
    const ula = new UlaTiming('early');
    // rel 0: delay(0..3) = 6 + 5 + 4 + 3 = 18
    expect(ula.ioWaits(0x40ff, tAt(0))).toBe(18);
    // rel 8: delay(8..11) = 6 + 5 + 4 + 3 = 18
    expect(ula.ioWaits(0x40ff, tAt(8))).toBe(18);
    // rel 6: delay(6) + delay(7) + delay(8) + delay(9) = 0 + 0 + 6 + 5 = 11
    expect(ula.ioWaits(0x40ff, tAt(6))).toBe(11);
  });

  it('C steps past the window end take 0 (border/retrace is uncontended)', () => {
    const ula = new UlaTiming('early');
    // rel 125: 0x40FE → delay(125) + delay(126) = 1 + 0 = 1
    expect(ula.ioWaits(0x40fe, tAt(125))).toBe(1);
    // rel 125: 0x40FF → delay(125..128) = 1 + 0 + 0 + 0 = 1 (128 is past the
    // 128-T window — border)
    expect(ula.ioWaits(0x40ff, tAt(125))).toBe(1);
    // rel 127: both C steps land at/past the window end → 0
    expect(ula.ioWaits(0x40fe, tAt(127))).toBe(0);
    expect(ula.ioWaits(0x40ff, tAt(127))).toBe(0);
    expect(ula.ioWaits(0x00fe, tAt(127))).toBe(0); // N:1,C:3 → delay(128) = 0
  });

  it('outside the screen windows: every pattern is 0', () => {
    const ula = new UlaTiming('early');
    // frameT 60000 is past the last window (57247): border/retrace.
    for (const port of [0x00fe, 0x00ff, 0x40fe, 0x40ff]) {
      expect(ula.ioWaits(port, 60000)).toBe(0);
    }
  });

  it('the 0x40-0x7F high-byte boundary decides the pattern (at rel 8)', () => {
    const ula = new UlaTiming('early');
    expect(ula.ioWaits(0x3ffe, tAt(8))).toBe(5);  // high 0x3F: N:1,C:3 → 5
    expect(ula.ioWaits(0x3fff, tAt(8))).toBe(0);  // high 0x3F odd: N:4 → 0
    expect(ula.ioWaits(0x4000, tAt(8))).toBe(11); // high 0x40 even: C:1,C:3
    expect(ula.ioWaits(0x7fff, tAt(8))).toBe(18); // high 0x7F odd: C×4
    expect(ula.ioWaits(0x8000, tAt(8))).toBe(5);  // high 0x80: N:1,C:3 → 5
  });
});

// ---- I/O contention end-to-end -----------------------------------------------------

describe('I/O contention end-to-end (IN/OUT (n),A = pc:4, pc+1:3, IO → transfer at t0+7)', () => {
  it('OUT (FE),A — N:1,C:3 through the access plan', () => {
    // t0 = 14328 → IO @ 14335 (rel 0): wait = delay(14336) = 5 → 13 + 5 = 18.
    const { cpu } = makeUlaCpu([0xd3, 0xfe], { t0: 14328, setup: (c) => { c.a = 0x00; c.b = 0x34; } });
    expect(cpu.step()).toBe(18);
    // t0 = 14327 → IO @ 14334: the transfer *starts* one T before the window;
    // the C:3 step lands at 14335 (rel 0 → 6) → 13 + 6 = 19. The ULA holds
    // the access even though its first T is uncontended.
    const c2 = makeUlaCpu([0xd3, 0xfe], { t0: 14327, setup: (c) => { c.a = 0x00; c.b = 0x34; } });
    expect(c2.cpu.step()).toBe(19);
    // t0 = 14455 → IO @ 14462 (rel 127): C step at 14463 = border → 13.
    const c3 = makeUlaCpu([0xd3, 0xfe], { t0: 14455, setup: (c) => { c.a = 0x00; c.b = 0x34; } });
    expect(c3.cpu.step()).toBe(13);
  });

  it('OUT (40FE),A — C:1,C:3: 6 + 5 = 11 wait → 24', () => {
    const { cpu } = makeUlaCpu([0xd3, 0xfe], { t0: 14328, setup: (c) => { c.a = 0x40; } });
    expect(cpu.step()).toBe(13 + 11);
  });

  it('IN A,(40FF) — C:1,C:1,C:1,C:1: 6+5+4+3 = 18 wait → 31; value 0xFF (fetch-byte hook disabled)', () => {
    const { cpu } = makeUlaCpu([0xdb, 0xff], {
      t0: 14328,
      setup: (c, _bus, ula) => { c.a = 0x40; ula.screenFetchByte = null; },
    });
    expect(cpu.step()).toBe(13 + 18);
    expect(cpu.a).toBe(0xff);
  });

  it('IN A,(FF) — N:4: no wait even at peak contention → 13', () => {
    const { cpu } = makeUlaCpu([0xdb, 0xff], {
      t0: 14328,
      setup: (c, _bus, ula) => { c.a = 0x00; ula.screenFetchByte = null; },
    });
    expect(cpu.step()).toBe(13); // IO @ 14335 (rel 0) — the N:4 pattern never contends
    expect(cpu.a).toBe(0xff);
  });
});
// ---- floating bus ------------------------------------------------------------------

describe('floating bus (ula.floatingRead)', () => {
  it('0xFF outside the screen windows', () => {
    const ula = new UlaTiming('early');
    expect(ula.floatingRead(5000)).toBe(0xff);   // pre-screen border
    expect(ula.floatingRead(14334)).toBe(0xff);  // one T before window
    expect(ula.floatingRead(14463)).toBe(0xff);  // window end → border
    expect(ula.floatingRead(60000)).toBe(0xff);  // post-screen
  });

  it('during screen fetch: the ULA’s current fetch byte (placeholder: rel >> 1)', () => {
    const ula = new UlaTiming('early');
    // Placeholder fetches one byte per 2 T of the 128-T window: rel 0,1 → 0;
    // rel 2,3 → 1; ... rel 126,127 → 63.
    expect(ula.floatingRead(tAt(0))).toBe(0);
    expect(ula.floatingRead(tAt(1))).toBe(0);
    expect(ula.floatingRead(tAt(2))).toBe(1);
    expect(ula.floatingRead(tAt(8))).toBe(4);
    expect(ula.floatingRead(tAt(127))).toBe(63);
    // Line 1’s window restarts the fetch sequence (rel is per-window).
    expect(ula.floatingRead(tAt(0, 1))).toBe(0);
  });

  it('value range: any byte the ULA is fetching comes through; 0xFF otherwise', () => {
    const ula = new UlaTiming('early');
    // The plan describes a "mixture of 0xFF and screen/attribute bytes"; the
    // exact bit-level mix is a research item (M11.1 approximation). Whatever
    // the provider returns is the floating value — always 0..255.
    ula.screenFetchByte = () => 0xa5;
    expect(ula.floatingRead(tAt(50))).toBe(0xa5);
    ula.screenFetchByte = null; // disabled → always 0xFF
    expect(ula.floatingRead(tAt(50))).toBe(0xff);
    // Sweep: every T of a window floats to a valid byte; every T outside
    // floats to 0xFF.
    ula.screenFetchByte = null;
    for (let t = 0; t < FRAME_T; t++) {
      const v = ula.floatingRead(t);
      expect(v).toBeGreaterThanOrEqual(0);
      expect(v).toBeLessThanOrEqual(255);
      if (!ula.isScreenFetch(t)) expect(v).toBe(0xff);
    }
  });

  it('M12.2: the floating value is port-independent — the 0x40-0x7F high byte affects timing only', () => {
    // The exclusion is gone: floatingRead takes no port, so every odd port
    // floats the fetch byte alike. The high byte's only effect is the I/O
    // contention pattern (C:1,C:3 / N:4 / C:1,C:3 / C:1,C:1,C:1,C:1 — pinned
    // above); the end-to-end 0x40FF read lives in machine48.test.ts.
    const ula = new UlaTiming('early');
    ula.screenFetchByte = () => 0xa5;
    expect(ula.floatingRead(tAt(0))).toBe(0xa5);
    expect(ula.floatingRead(tAt(127))).toBe(0xa5);
  });
});

// ---- interrupt phase ---------------------------------------------------------------

describe('interrupt phase', () => {
  it('INT asserted at frame start, held until accepted (level-triggered)', () => {
    const ula = new UlaTiming('early');
    const target = { intLine: false };
    ula.serviceInt(target, 0);
    expect(target.intLine).toBe(true);    // frame 0’s INT at t = 0 (early)
    ula.serviceInt(target, 100);          // before the next boundary...
    expect(target.intLine).toBe(true);    // ...the line stays asserted
    ula.serviceInt(target, 69887);
    expect(target.intLine).toBe(true);
    ula.serviceInt(target, 69888);        // next frame boundary — idempotent
    expect(target.intLine).toBe(true);
  });

  it('first screen byte at +14336 is inside the first contention window', () => {
    const ula = new UlaTiming('early');
    // The first displayed byte (0x4000) appears at frameT 14336; the first
    // contended T is 14335 — the window opens one T before the picture.
    expect(ula.frameT(FIRST_DISPLAY_BYTE_T)).toBe(FIRST_DISPLAY_BYTE_T);
    expect(ula.isScreenFetch(FIRST_DISPLAY_BYTE_T)).toBe(true);
    expect(ula.isScreenFetch(FIRST_DISPLAY_BYTE_T - 1)).toBe(true);
    expect(ula.memDelay(0x4000, FIRST_DISPLAY_BYTE_T - 1)).toBe(6); // rel 0
    expect(ula.memDelay(0x4000, FIRST_DISPLAY_BYTE_T)).toBe(5);     // rel 1
  });

  it('late variant: INT and every ULA event shift +1 T (FAQ May-2004 note)', () => {
    const early = new UlaTiming('early');
    const late = new UlaTiming('late');
    expect(late.frameT(1)).toBe(0);
    expect(early.frameT(0)).toBe(0);
    // late(t) === early(t-1) at sampled points across the frame.
    for (const t of [100, 14336, 14337, 14400, 14463, 14464, 14559, 57247, 57248, FRAME_T + 1]) {
      expect(late.patternDelay(t)).toBe(early.patternDelay(t - 1));
      expect(late.isScreenFetch(t)).toBe(early.isScreenFetch(t - 1));
    }
    // INT assertion: early at t = 0, late at t = 1.
    const te = { intLine: false };
    const tl = { intLine: false };
    early.serviceInt(te, 0);
    late.serviceInt(tl, 0);
    expect(te.intLine).toBe(true);
    expect(tl.intLine).toBe(false); // late machine: not yet
    late.serviceInt(tl, 1);
    expect(tl.intLine).toBe(true);
  });
});
// ---- HALT wake timing --------------------------------------------------------------

describe('HALT wake timing (HALT2INT-style goldens)', () => {
  it('masked: HALT burns 4 T/cycle with the line held; acceptance at the next unmasked boundary', () => {
    const ula = new UlaTiming('early');
    const { cpu } = makeUlaCpu([0x76], { setup: (c) => { c.im = 1; c.sp = 0xd000; } });
    ula.serviceInt(cpu, 0); // INT asserted at t = 0 and held (iff1 clear)
    expect(cpu.intLine).toBe(true);

    expect(cpu.step()).toBe(4);  // t=0: HALT executes (INT masked) → halted
    expect(cpu.halted).toBe(true);
    expect(cpu.tStates).toBe(4);
    for (const t of [4, 8, 12]) { // halted cycles, line still held
      ula.serviceInt(cpu, cpu.tStates);
      expect(cpu.tStates).toBe(t);
      expect(cpu.step()).toBe(4);
    }
    expect(cpu.intLine).toBe(true); // held, never lost

    cpu.iff1 = true; // unmask: acceptance lands at the next boundary
    expect(cpu.tStates).toBe(16);
    expect(cpu.step()).toBe(13);   // IM1 acknowledge
    expect(cpu.tStates).toBe(29);
    expect(cpu.pc).toBe(0x0038);
    expect(cpu.halted).toBe(false);
    expect(cpu.read16(cpu.sp)).toBe(ORG + 1); // the interrupted PC (after HALT)
    expect(cpu.sp).toBe(0xcffe);
  });

  it('wake on arrival: halted from T=0, INT at the frame boundary T=69888, IM1 accepted 13 T later', () => {
    const ula = new UlaTiming('early');
    // Consume frame 0’s INT with a dummy target so the CPU’s line stays low
    // until the next boundary — the CPU reaches HALT with no INT pending.
    ula.serviceInt({ intLine: false }, 0);
    const { cpu } = makeUlaCpu([0x76], { setup: (c) => { c.im = 1; c.iff1 = true; c.sp = 0xd000; } });

    expect(cpu.step()).toBe(4); // t=0: HALT (no INT pending)
    expect(cpu.halted).toBe(true);
    let steps = 1;
    while (cpu.tStates < FRAME_T) {
      ula.serviceInt(cpu, cpu.tStates);
      expect(cpu.intLine).toBe(false); // nothing asserted before the boundary
      expect(cpu.step()).toBe(4);      // each HALT cycle burns exactly 4 T
      steps++;
    }
    expect(cpu.tStates).toBe(FRAME_T);
    expect(steps).toBe(FRAME_T / 4);   // 17472 steps of 4 T to the boundary

    ula.serviceInt(cpu, FRAME_T);      // INT asserted exactly at the boundary
    expect(cpu.intLine).toBe(true);
    expect(cpu.step()).toBe(13);       // wake + IM1 acknowledge
    expect(cpu.tStates).toBe(FRAME_T + 13); // 69901 — on the ULA’s frame grid
    expect(cpu.pc).toBe(0x0038);
    expect(cpu.halted).toBe(false);
  });
});

// ---- interrupt-driven frame counting -------------------------------------------------

describe('frame counting', () => {
  it('exactly 3 INT services over the first 2 frame periods (EI/HALT main loop + IM1 handler)', () => {
    // Main loop at ORG: EI; HALT; JP ORG. Handler at 0x38: EI; RETI.
    // Acceptances land just after each frame boundary (t = 0+ε, 69888+ε,
    // 2×69888+ε — the ε is the EI-delay/phase shift); over [0, 2×69888+100)
    // exactly 3 must be serviced — the M11 acceptance criterion.
    const ula = new UlaTiming('early');
    const { cpu, bus } = makeUlaCpu(
      [0xfb, 0x76, 0xc3, ORG & 0xff, (ORG >> 8) & 0xff],
      { setup: (c) => { c.im = 1; c.sp = 0xd000; } },
    );
    bus.write8(0x38, 0xfb, 0); bus.write8(0x39, 0xed, 0); bus.write8(0x3a, 0x4d, 0);

    let services = 0;
    let guard = 0;
    while (cpu.tStates < 2 * FRAME_T + 100) {
      if (++guard > 200000) throw new Error('frame loop made no progress');
      ula.serviceInt(cpu, cpu.tStates);
      const wasAsserted = cpu.intLine;
      cpu.step();
      if (wasAsserted && !cpu.intLine) services++; // accepted at this boundary
    }
    expect(services).toBe(3);
    expect(cpu.pc).toBeGreaterThan(0); // still alive
  });
});

// ---- access table vs handler T-costs ---------------------------------------------------

describe('access table vs handler T-costs (known FAQ discrepancies)', () => {
  // M11.1 flagged these; M11.2 pins them as documented deviations so a change
  // on either side trips a test. Handler runs below use uncontended addresses
  // (ORG/0x9000/stack 0xd000) so step() === the handler’s T-cost exactly.
  it('LD (HL),A / INC (HL) / LD (HL),n: FAQ row and handler agree', () => {
    expect(rowT(MAIN_TABLE[0x77]!)).toBe(7);   // pc:4, hl:3
    expect(rowT(MAIN_TABLE[0x34]!)).toBe(11);  // pc:4, hl:3, hl:1, hl(write):3
    expect(rowT(MAIN_TABLE[0x36]!)).toBe(10);  // pc:4, pc+1:3, hl:3
    expect(stepLdHlA(0, 0x9000)).toBe(7);
    expect(stepIncHl(0, 0x9000)).toBe(11);
    const { cpu } = makeUlaCpu([0x36, 0x5a], { setup: (c) => { c.hl = 0x9000; } });
    expect(cpu.step()).toBe(10);
  });

  it('IN A,(n) / OUT (n),A: FAQ row sums 11 T, handlers cost 13 T (documented)', () => {
    expect(rowT(MAIN_TABLE[0xdb]!)).toBe(11); // pc:4, pc+1:3, IO
    expect(rowT(MAIN_TABLE[0xd3]!)).toBe(11);
    const o = makeUlaCpu([0xd3, 0xfe], { setup: (c) => { c.a = 0x00; } });
    expect(o.cpu.step()).toBe(13);
    const i = makeUlaCpu([0xdb, 0xfe], { setup: (c) => { c.a = 0x00; } });
    expect(i.cpu.step()).toBe(13);
  });

  it('ADD HL,dd: FAQ row "pc:11" (11 T), handler costs 6 T (documented)', () => {
    expect(rowT(MAIN_TABLE[0x29]!)).toBe(11);
    const { cpu } = makeUlaCpu([0x29], { setup: (c) => { c.hl = 0x1234; } });
    expect(cpu.step()).toBe(6);
  });

  it('NEG: FAQ row "pc:4, pc+1:4" (8 T), handler costs 15 T (documented)', () => {
    expect(rowT(ED_TABLE[0x44]!)).toBe(8);
    const { cpu } = makeUlaCpu([0xed, 0x44]);
    expect(cpu.step()).toBe(15);
  });

  it('DD CB BIT b,(ii+n): handler 23 T, FAQ BIT row sums 20 (documented)', () => {
    // DD CB d 0x46 = BIT 0,(IX+d). The row placement is unaffected; only the
    // T-cost differs (all DD CB ops cost 23 in the handlers).
    const { cpu } = makeUlaCpu([0xdd, 0xcb, 0x00, 0x46], { setup: (c) => { c.ix = 0x9000; } });
    expect(cpu.step()).toBe(23);
  });
});
