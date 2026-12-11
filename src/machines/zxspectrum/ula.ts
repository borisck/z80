// ULA timing core (PLAN-zxspectrum.md M11.1) — the 48K machine's frame
// scheduler, interrupt generator, memory/IO contention engine and floating
// bus. Engine only: the M12 machine wires this into its Bus and run loop;
// M11.2 tests it directly.
//
// Frame model (all facts per the plan's hardware reference and the c.s.s.
// 48K FAQ, both verified against worldofspectrum.org/faq/reference/48kreference.htm):
//
//   - 312 lines × 224 T = 69888 T per frame (≈50.08 Hz). A line = 128 T of
//     screen fetch + 24 T right border + 48 T h-retrace + 24 T left border.
//   - frameT is measured from the interrupt: the first screen byte (0x4000)
//     is displayed at frameT 14336, then 192 screen lines. 14336 = 64 × 224
//     exactly, so the INT is generated at the same within-line offset as the
//     first display byte, 64 lines earlier — frameT 0 (not a line boundary).
//   - Memory contention (0x4000-0x7FFF): during the 128-T screen-fetch portion
//     of each of the 192 screen lines — frameT windows [14335 + 224k,
//     14463 + 224k), k = 0..191 — an access's delay is 6,5,4,3,2,1,0,0 T per
//     8-T cycle from the window start (FAQ: "At cycle 14335 ... the delay is
//     6 cycles. At cycle 14336 the delay is 5 cycles, and so on"). No
//     contention during border/retrace.
//   - I/O contention: every transfer is 4 T; the FAQ's pattern table (port
//     high byte in 0x40-0x7F? × low bit) gives N/C steps; a "C:n" step takes
//     the memory-style delay for the *current* (already-advanced) absolute T
//     and then advances n; an "N:n" step only advances.
//   - Floating bus: a read of an unmapped port returns the ULA's current
//     fetch byte while the ULA fetches screen data, 0xFF otherwise. The exact
//     fetch schedule is resolved (research item #1): see Screen48.ulaBusByte —
//     the M12.1 machine supplies it through the screenFetchByte hook.
//   - Early/late variant (FAQ, May 2004 note): "Some machines use the timings
//     given in this FAQ, while others are one T state later for all timings"
//     — the `late` variant shifts every ULA event (INT assertion included)
//     one T later on the machine's absolute-T grid; structure relative to the
//     INT is unchanged.
//
// INT hold: the plan quotes a ~32 T hold as a research figure. This core uses
// the M10 level-triggered contract instead — intLine is asserted at the frame
// boundary and held until the CPU accepts it — because deasserting after a
// fixed width would lose interrupts for long interrupt-disabled sequences,
// which never happens on the real machine.
//
// NOT in this engine (wired by the M12.1 machine around it): the real
// display-fetch schedule (supplied via the screenFetchByte hook — Screen48),
// framebuffer/border output and flash, 128K/+2/+3 timing (different frame
// length, contention origin 14361/14365); the snow bug; keyboard/EAR.

/** T-states per frame: 312 lines × 224. */
export const FRAME_T = 69888;
/** T-states per line. */
export const LINE_T = 224;
/** Number of screen (non-border) lines per frame. */
export const SCREEN_LINES = 192;
/** Screen-fetch portion of a line, in T. */
export const SCREEN_WINDOW_T = 128;
/** frameT of the first contended cycle (48K; the 128K uses 14361). */
export const FIRST_CONTENTION_T = 14335;
/** frameT at which the first screen byte (0x4000) is displayed. */
export const FIRST_DISPLAY_BYTE_T = 14336;
/** Lines between the INT and the first displayed byte (14336 / 224). */
export const PRE_SCREEN_LINES = 64;

// Delay per T within an 8-T cycle of a contention window (FAQ table).
const CONTENTION_PATTERN = [6, 5, 4, 3, 2, 1, 0, 0];

export type UlaVariant = 'early' | 'late';

/**
 * The 48K ULA timing core. One instance per machine; the machine calls
 * `serviceInt()` from its run loop and exposes `waitCycles()`/`floatingRead()`
 * through its Bus (M12). M11.2 drives it directly with absolute T values.
 */
export class UlaTiming {
  readonly variant: UlaVariant;
  /** +1 T for the late variant (all ULA events one T later, INT included). */
  private readonly off: number;

  /**
   * Source of the byte the ULA is fetching, used for the floating bus. Called
   * only while the ULA fetches screen data (a contention window); returns the
   * fetch byte. The M12.1 machine replaces this with the real fetch schedule
   * (`Screen48.ulaBusByte` — phases 0-3 fetch pixel/attribute bytes, phases
   * 4-7 hold the last one, per the resolved research item #1). The default
   * below is a deterministic placeholder for standalone UlaTiming tests.
   * Set to null to disable floating-bus reads entirely (always 0xFF).
   */
  screenFetchByte: ((t: number) => number) | null = (t) => this.placeholderFetchByte(t);

  /** T at which the next frame's INT is asserted (held until accepted). */
  private nextIntT = 0;

  constructor(variant: UlaVariant = 'early') {
    this.variant = variant;
    this.off = variant === 'late' ? 1 : 0;
    this.reset();
  }

  reset(): void {
    // Frame 0's INT lands at t = off (early: immediately at t = 0, matching
    // FlatMachine's convention; a real machine would start mid-frame).
    this.nextIntT = this.off;
  }

  // ---- frame scheduler ------------------------------------------------------

  /** T relative to the most recent INT: frameT ∈ [0, 69888). */
  frameT(t: number): number {
    return (((t - this.off) % FRAME_T) + FRAME_T) % FRAME_T;
  }

  /** True while `t` falls in one of the 192 screen-fetch windows. */
  isScreenFetch(t: number): boolean {
    const ft = this.frameT(t);
    if (ft < FIRST_CONTENTION_T) return false;
    const k = Math.floor((ft - FIRST_CONTENTION_T) / LINE_T);
    if (k >= SCREEN_LINES) return false;
    return (ft - FIRST_CONTENTION_T - k * LINE_T) < SCREEN_WINDOW_T;
  }

  /**
   * Assert /INT at frame boundaries (level-triggered: the line stays asserted
   * until the CPU accepts it). `target` is anything with an `intLine` flag —
   * the machine passes its Z80. Call once per CPU step with the current
   * absolute T.
   */
  serviceInt(target: { intLine: boolean }, t: number): void {
    while (t >= this.nextIntT) {
      target.intLine = true;
      this.nextIntT += FRAME_T;
    }
  }

  // ---- memory contention ------------------------------------------------------

  /**
   * Raw contention delay at absolute T: 6,5,4,3,2,1,0,0 per 8-T cycle within
   * a screen window's 128-T portion, 0 elsewhere. No address check — this is
   * the delay a *contended* access (or an I/O pattern's C step) would take.
   */
  patternDelay(t: number): number {
    const ft = this.frameT(t);
    if (ft < FIRST_CONTENTION_T) return 0;
    const k = Math.floor((ft - FIRST_CONTENTION_T) / LINE_T);
    if (k >= SCREEN_LINES) return 0;
    const rel = ft - FIRST_CONTENTION_T - k * LINE_T;
    if (rel >= SCREEN_WINDOW_T) return 0;
    return CONTENTION_PATTERN[rel & 7]!;
  }

  /**
   * Contention delay for a memory access at `addr`/absolute T. 48K: only
   * 0x4000-0x7FFF contends (fixed map — no paging; the 128K's paged banks
   * and the +2A/+3 tables are later milestones).
   */
  memDelay(addr: number, t: number): number {
    const a = addr & 0xffff;
    if (a < 0x4000 || a > 0x7fff) return 0;
    return this.patternDelay(t);
  }

  // ---- I/O contention ----------------------------------------------------------

  /**
   * Wait cycles for a 4-T I/O transfer at `port`/absolute T, per the FAQ's
   * "Contended Input/Output" pattern table:
   *
   *   high byte in 0x40-0x7F?  low bit   pattern
   *   No                       reset     N:1, C:3   (e.g. the ULA port 0xFE)
   *   No                       set       N:4
   *   Yes                      reset     C:1, C:3
   *   Yes                      set       C:1, C:1, C:1, C:1
   *
   * "C:n" takes the memory-style delay for the current (already-advanced)
   * absolute T — the port's high byte makes the address appear on the data
   * bus and the ULA treats it as a contended access, and for even ports the
   * ULA must supply the result — then advances n T. "N:n" only advances.
   */
  ioWaits(port: number, t: number): number {
    const p = port & 0xffff;
    const inRange = (p >> 8) >= 0x40 && (p >> 8) <= 0x7f;
    const lowBitSet = (p & 1) === 1;
    // [contended, cycles] steps; each pattern sums to the 4-T transfer.
    const steps: Array<[boolean, number]> = inRange
      ? (lowBitSet ? [[true, 1], [true, 1], [true, 1], [true, 1]]
                   : [[true, 1], [true, 3]])
      : (lowBitSet ? [[false, 4]]
                   : [[false, 1], [true, 3]]);
    let waits = 0;
    let at = t;
    for (const [contended, n] of steps) {
      if (contended) waits += this.patternDelay(at);
      at += n;
    }
    return waits;
  }

  /**
   * Bus.waitCycles() implementation (M11.1 wires this through the machine's
   * Bus): the CPU polls it at each access-point-table phase; the returned
   * wait is folded into the instruction's T-cost.
   */
  waitCycles(kind: 'mem' | 'io', addr: number, t: number): number {
    return kind === 'mem' ? this.memDelay(addr, t) : this.ioWaits(addr, t);
  }

  // ---- floating bus -------------------------------------------------------------

  /**
   * Value a read of an *unmapped* port returns at absolute T. While the ULA
   * fetches screen data this is its current fetch byte (the resolved fetch
   * schedule — see Screen48.ulaBusByte), 0xFF otherwise. Every odd port
   * floats alike — no port argument: the M11.1 "high byte 0x40-0x7F never
   * floats" exclusion is dropped in M12.2. The hardware-sourced accounts all
   * agree: zx-rustrum's hardware-verified `floating_bus()` takes no port at
   * all, Ast Moore's floating-bus guide (tested on real hardware) reads
   * 0x40FF and notes the MSB "is not particularly important", and the c.s.s.
   * FAQ describes the 0x40-0x7F effect as the ULA introducing a *delay* —
   * the high byte only changes the contention timing (the C:1,C:1,C:1,C:1
   * I/O pattern, pinned in ioWaits), never the bus value. The machine
   * consults this only for ports no device claims.
   */
  floatingRead(t: number): number {
    if (!this.isScreenFetch(t)) return 0xff;
    return this.screenFetchByte ? this.screenFetchByte(t) & 0xff : 0xff;
  }

  /**
   * Deterministic placeholder for the ULA's fetch byte (M11.1 default, kept
   * for standalone UlaTiming tests): one "byte" per 2 T of the screen window —
   * the ULA fetches 64 bytes (32 display + 32 attribute) per 128-T line —
   * cycling 0x00-0xFF. The M12.1 machine replaces this hook with the real
   * fetch schedule (Screen48.ulaBusByte); this remains only as a fallback.
   */
  private placeholderFetchByte(t: number): number {
    const ft = this.frameT(t);
    const k = Math.floor((ft - FIRST_CONTENTION_T) / LINE_T);
    const rel = ft - FIRST_CONTENTION_T - k * LINE_T; // 0..127 within the window
    return (rel >> 1) & 0xff;
  }
}