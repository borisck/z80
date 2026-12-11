// ZX Spectrum 48K display (PLAN-zxspectrum.md M12.1) — the ULA's fetch-driven
// renderer and the floating-bus byte source.
//
// Fetch schedule (research item #1, RESOLVED — cross-verified against
// zx-rustrum machine.rs `floating_bus` (hardware-verified), freecores ula.v,
// ZOT spectrum-specs, rustzx, jsspeccy2; all agree):
//
//   Anchor: the first screen byte (0x4000) is fetched at frameT 14335 (the
//   contention window start; it is *displayed* a T later, at 14336). Per line:
//
//     rel = frameT − 14335 − 224·line   (0..127 inside the 128-T window)
//     group = rel >> 3                  (0..15 — 16 groups per line)
//     phase = rel & 7                   (0..7  — T within the group)
//
//     phase 0: pixel byte  of column 2·group      (0x4000 + layout(y, 2g))
//     phase 1: attribute   of column 2·group      (0x5800 + (y>>3)·32 + 2g)
//     phase 2: pixel byte  of column 2·group+1
//     phase 3: attribute   of column 2·group+1
//     phase 4-7: idle — the bus HOLDS the last fetched byte (the attribute of
//       column 2·group+1), it does not read back 0xFF (zx-rustrum, hardware-
//       verified: "an IO read is stalled to a free slot before it samples, so
//       every such read landed in here").
//
//   16 groups × 4 fetches = 64 bytes per line (32 pixel + 32 attribute). ✓
//
//   Pixel address layout (bijection onto 0x4000-0x57FF, verified):
//     0x4000 | ((y & 0xC0) << 5) | ((y & 7) << 8) | ((y & 0x38) << 2) | x
//   Attribute address: 0x5800 + (y >> 3)·32 + x.   Bit 7 = LEFTMOST pixel.
//
//   Attribute byte: bit7 flash, bit6 bright, bits5-3 paper, bits2-0 ink.
//   Pixel bit = 1 → ink, bit = 0 → paper (freecores ula.v, jsspeccy2, the
//   space character 0x00 painting paper). Bright applies to BOTH ink and
//   paper (freecores `{AttrOut[6],AttrOut[2:0]}` / `{AttrOut[6],AttrOut[5:3]}`;
//   jsspeccy2's ink-only bright is rejected).
//
//   Flash: a 5-bit flashPhase counter, +1 per frame; ink/paper swap when
//   attr&0x80 && (flashPhase & 0x10) — a 32-frame period (jsspeccy2 ≡ rustzx ≡
//   ZEsarUX).
//
// Rendering is FETCH-DRIVEN: renderUpTo() walks every elapsed T-state and
// latches each byte at its own fetch phase, so a mid-frame write to screen
// memory shows up at exactly the position the beam had reached (M12
// acceptance). Cells are rendered when their attribute phase completes the
// pair; the pixel byte is latched one T earlier and never re-read.
//
// The display buffer holds 8-bit PALETTE INDICES 0-15 (0-7 normal, 8-15
// bright; bright black = index 8, rendered black by the UI palette). Turning
// indices into RGB is the host's job.

import { FIRST_CONTENTION_T, LINE_T, SCREEN_LINES, SCREEN_WINDOW_T } from './ula';

/** Display area width (pixels). */
export const SCREEN_W = 256;
/** Display area height (lines). */
export const SCREEN_H = 192;

/** Pixel-byte address of screen cell (y, x); bit 7 = leftmost pixel. */
export function pixelAddr(y: number, x: number): number {
  return 0x4000 | ((y & 0xc0) << 5) | ((y & 7) << 8) | ((y & 0x38) << 2) | (x & 0x1f);
}

/** Attribute-byte address of screen cell (y, x). */
export function attrAddr(y: number, x: number): number {
  return 0x5800 + (y >> 3) * 32 + (x & 0x1f);
}

/** The fetch slot (line, group, phase) a frameT falls in, or null (border). */
function fetchSlot(ft: number): { line: number; group: number; phase: number } | null {
  if (ft < FIRST_CONTENTION_T) return null;
  const k = Math.floor((ft - FIRST_CONTENTION_T) / LINE_T);
  if (k >= SCREEN_LINES) return null;
  const rel = ft - FIRST_CONTENTION_T - k * LINE_T;
  if (rel >= SCREEN_WINDOW_T) return null;
  return { line: k, group: rel >> 3, phase: rel & 7 };
}

/**
 * The 48K display: a 256×192 fetch-driven renderer. The machine constructs it
 * with a RAM read function and the ULA's frameT mapping, calls renderUpTo()
 * after every CPU step, and wires `ula.screenFetchByte = (t) => screen.ulaBusByte(t)`
 * for the floating bus.
 */
export class Screen48 {
  /** 256×192 palette indices (0-15), row-major. */
  readonly display = new Uint8Array(SCREEN_W * SCREEN_H);
  /** 5-bit frame counter; drives the flash swap (bit 0x10). */
  flashPhase = 0;
  /**
   * Fired at a frame boundary, BEFORE the new frame's cells render and AFTER
   * flashPhase has advanced: `display` holds the just-completed frame. The
   * machine composites it (border + display) and hands it to the host.
   */
  onFrame: (() => void) | null = null;

  /** Next absolute T-state to process. */
  private nextT = 0;
  /** frameT of the previous processed T (frame-wrap detection). */
  private lastFt = -1;
  /** Pixel byte latched at an even phase, awaiting its attribute phase. */
  private pendPix = 0;

  constructor(
    private readonly read8: (addr: number) => number,
    private readonly frameT: (t: number) => number,
  ) {}

  reset(): void {
    this.display.fill(0);
    this.flashPhase = 0;
    this.nextT = 0;
    this.lastFt = -1;
    this.pendPix = 0;
  }

  /**
   * Render every fetch phase up to (exclusive) absolute T `target`. Call after
   * each CPU step with the CPU's new tStates: the walk is per-T, so frame
   * wraps and flash transitions land at the right moment no matter how far
   * ahead the machine ran.
   */
  renderUpTo(target: number): void {
    while (this.nextT < target) {
      const t = this.nextT++;
      const ft = this.frameT(t);
      if (ft < this.lastFt) {
        // Frame boundary: the completed frame is in `display`; advance flash
        // for the new frame, then let the machine emit it.
        this.flashPhase = (this.flashPhase + 1) & 0x1f;
        this.onFrame?.();
      }
      this.lastFt = ft;
      this.renderSlot(ft);
    }
  }

  /**
   * The byte the ULA has on the data bus at absolute T — the floating-bus
   * source (`ula.screenFetchByte`). Reads memory live: the ULA fetched
   * whatever was in RAM at that moment. 0xFF outside the display windows.
   */
  ulaBusByte(t: number): number {
    const slot = fetchSlot(this.frameT(t));
    if (!slot) return 0xff;
    const { line, group, phase } = slot;
    // Phases 4-7: the bus holds the last fetched byte — the attribute of the
    // second cell of the group's pair (zx-rustrum, hardware-verified).
    if (phase >= 4) return this.read8(attrAddr(line, 2 * group + 1));
    const col = 2 * group + (phase >> 1);
    return this.read8((phase & 1) === 1 ? attrAddr(line, col) : pixelAddr(line, col));
  }

  /** Render the fetch at frameT `ft`, if any (idle phases do nothing). */
  private renderSlot(ft: number): void {
    const slot = fetchSlot(ft);
    if (!slot) return;
    const { line, group, phase } = slot;
    if (phase > 3) return; // idle: bus-hold only (ulaBusByte)
    const col = 2 * group + (phase >> 1);
    const byte = this.read8((phase & 1) === 1 ? attrAddr(line, col) : pixelAddr(line, col));
    if (phase & 1) this.renderCell(line, col, this.pendPix, byte);
    else this.pendPix = byte; // latched at phase 0/2, consumed at phase 1/3
  }

  /** Paint one 8-pixel cell: pix (bit 7 = leftmost) under attr. */
  private renderCell(line: number, col: number, pix: number, attr: number): void {
    const flash = (attr & 0x80) !== 0 && (this.flashPhase & 0x10) !== 0;
    let ink = attr & 0x07;
    let paper = (attr >> 3) & 0x07;
    if (flash) {
      const tmp = ink;
      ink = paper;
      paper = tmp;
    }
    const bright = (attr & 0x40) !== 0 ? 8 : 0; // bright black = index 8 (UI: black)
    const inkIdx = ink | bright;
    const paperIdx = paper | bright;
    const base = line * SCREEN_W + col * 8;
    for (let x = 0; x < 8; x++) {
      this.display[base + x] = ((pix >> (7 - x)) & 1) !== 0 ? inkIdx : paperIdx;
    }
  }
}