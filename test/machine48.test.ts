// M12.1 machine-wiring tests (PLAN-zxspectrum.md M12). The machine glues the
// memory map, the ULA timing engine, the fetch-driven screen, the keyboard
// matrix and the beeper together; these tests pin the acceptance anchors
// against the *spec* (hand-computed from the resolved research, never from
// emulator output): the screen-address bijection, the fetch schedule's
// per-phase bus bytes, mid-frame write visibility, flash timing, the keyboard
// matrix decode (incl. ghost-key AND semantics), the FE-latch border/speaker,
// level-triggered INT acceptance, the ROM slot and the floating-bus wiring.
// The exhaustive fetch-schedule sweep, the per-row matrix decode and the
// floating-bus resolution are M12.2 (test/machine48-m12.test.ts; the
// 0x40-0x7F exclusion is dropped — see the last test below).

import { describe, it, expect } from 'vitest';
import { Machine48, FRAME_W, FRAME_H } from '../src/machines/zxspectrum/machine48';
import { stubRom } from '../src/machines/zxspectrum/rom';
import { pixelAddr, attrAddr } from '../src/machines/zxspectrum/screen';
import { KB_ROWS, KB_COLS, KEY_MAP, CAPS_SHIFT, SYMBOL_SHIFT } from '../src/machines/zxspectrum/keyboard';
import type { MachineHost } from '../src/machines/machine';

/** Frame collector for host.putFrame. */
interface FrameCap {
  frames: Array<{ px: Uint8Array; w: number; h: number }>;
}
function captureHost(cap: FrameCap): MachineHost {
  return {
    putFrame: (px, w, h) => { cap.frames.push({ px, w, h }); },
  };
}

/** A 16-KiB ROM image from leading bytes (zeros elsewhere). */
function romFrom(bytes: number[]): Uint8Array {
  const rom = new Uint8Array(0x4000);
  bytes.forEach((b, i) => { rom[i] = b; });
  return rom;
}

/** A machine booted with a custom ROM (loadRom resets it). */
function machineWithRom(bytes: number[]): Machine48 {
  const m = new Machine48();
  expect(m.loadRom(romFrom(bytes))).toBe(true);
  return m;
}

const FRAME_T = 69888;
const FIRST_WINDOW_T = 14335; // first pixel fetch (rel 0 of line 0)

describe('M12.1 — boot, frames and the border', () => {
  it('emits an initial black 288x224 frame at construction', () => {
    const cap: FrameCap = { frames: [] };
    new Machine48(captureHost(cap));
    expect(cap.frames.length).toBe(1);
    const f = cap.frames[0]!;
    expect(f.w).toBe(FRAME_W); // 256 + 2x16 border
    expect(f.h).toBe(FRAME_H); // 192 + 2x16
    expect(f.px.every((v) => v === 0)).toBe(true);
  });

  it('the stub ROM boots to a white border (the visible "running" signal)', () => {
    const cap: FrameCap = { frames: [] };
    const m = new Machine48(captureHost(cap));
    m.runToTStates(FRAME_T + 100); // past the first frame boundary
    expect(m.border).toBe(7); // LD A,07 / OUT (FE),A
    const last = cap.frames[cap.frames.length - 1]!;
    expect(last.px[0]).toBe(7); // border corner: white
    expect(last.px[16 * FRAME_W + 16]).toBe(0); // display origin: black (RAM zeroed)
  });

  it('composites the display at the 16-pixel border offset', () => {
    const cap: FrameCap = { frames: [] };
    const m = new Machine48(captureHost(cap));
    // Paint cell (0,0): pixel 0xFF (all ink) under attr ink=3 (magenta).
    m.mem.write8(pixelAddr(0, 0), 0xff);
    m.mem.write8(attrAddr(0, 0), 3);
    m.screen.renderUpTo(FRAME_T + FIRST_WINDOW_T + 2); // through the next frame's cell (0,0) fetch
    const last = cap.frames[cap.frames.length - 1]!;
    expect(last.px[16 * FRAME_W + 16]).toBe(3); // display cell (0,0)
    expect(last.px[16 * FRAME_W + 23]).toBe(3); // all 8 pixels of the cell
    expect(last.px[0]).toBe(0); // border stays the FE latch (0 — CPU never ran)
    expect(last.px[15 * FRAME_W + 16]).toBe(0); // border row above the display
    expect(last.px[16 * FRAME_W + 15]).toBe(0); // border column left of it
  });
});

describe('M12.1 — screen address layout (resolved research item #1)', () => {
  it('pixel/attribute addresses match the hardware layout', () => {
    expect(pixelAddr(0, 0)).toBe(0x4000);
    expect(pixelAddr(1, 0)).toBe(0x4100);
    expect(pixelAddr(8, 0)).toBe(0x4020);
    expect(pixelAddr(64, 0)).toBe(0x4800);
    expect(pixelAddr(191, 31)).toBe(0x57ff); // last pixel byte of the display
    expect(attrAddr(0, 0)).toBe(0x5800);
    expect(attrAddr(191, 31)).toBe(0x5aff); // last attribute byte
  });

  it('the 6144 pixel addresses are a bijection onto 0x4000-0x57FF', () => {
    const seen = new Set<number>();
    for (let y = 0; y < 192; y++) {
      for (let x = 0; x < 32; x++) {
        const a = pixelAddr(y, x);
        expect(a).toBeGreaterThanOrEqual(0x4000);
        expect(a).toBeLessThanOrEqual(0x57ff);
        seen.add(a);
      }
    }
    expect(seen.size).toBe(192 * 32);
  });

  it('the 768 attribute addresses are a bijection onto 0x5800-0x5AFF', () => {
    const seen = new Set<number>();
    for (let ay = 0; ay < 24; ay++) {
      for (let x = 0; x < 32; x++) {
        const a = attrAddr(ay * 8, x); // any of the 8 pixel rows a group shares
        expect(a).toBeGreaterThanOrEqual(0x5800);
        expect(a).toBeLessThanOrEqual(0x5aff);
        seen.add(a);
      }
    }
    expect(seen.size).toBe(24 * 32); // 8 pixel rows share one attribute byte
  });
});

describe('M12.1 — fetch-driven rendering', () => {
  it('renders cell (0,0) at its fetch phases with ink/paper from the attribute', () => {
    const m = new Machine48();
    // pixel 0b10101010 (bit 7 = leftmost): ink, paper, ink, ... under ink=2.
    m.mem.write8(pixelAddr(0, 0), 0xaa);
    m.mem.write8(attrAddr(0, 0), 0x02); // ink 2 (red), paper 0
    // renderUpTo is exclusive: the pair completes at the attr's T (rel 1),
    // so target rel 2 processes both fetches.
    m.screen.renderUpTo(FIRST_WINDOW_T + 2);
    for (let x = 0; x < 8; x++) {
      expect(m.screen.display[x]).toBe(x % 2 === 0 ? 2 : 0);
    }
  });

  it('bright applies to ink AND paper (freecores/jsspeccy cross-check)', () => {
    const m = new Machine48();
    m.mem.write8(pixelAddr(0, 0), 0x00); // all paper
    m.mem.write8(attrAddr(0, 0), 0x69); // bright, ink 1, paper 5 (bits 5-3)
    m.screen.renderUpTo(FIRST_WINDOW_T + 2);
    for (let x = 0; x < 8; x++) {
      expect(m.screen.display[x]).toBe(5 | 8); // bright paper, ink untouched
    }
  });

  it('a write BEFORE the cell fetch shows up at the right position', () => {
    const m = new Machine48();
    // Cell (0,5) is fetched at rel 18 (pixel) / 19 (attr) of line 0.
    m.mem.write8(pixelAddr(0, 5), 0xff);
    m.mem.write8(attrAddr(0, 5), 1);
    m.screen.renderUpTo(FIRST_WINDOW_T + 19); // through rel 18, before the attr
    expect(m.screen.display[5 * 8]).toBe(0); // not rendered yet
    m.screen.renderUpTo(FIRST_WINDOW_T + 20); // attr phase completes the pair
    for (let x = 0; x < 8; x++) expect(m.screen.display[5 * 8 + x]).toBe(1);
  });

  it('a write AFTER the cell fetch waits for the next frame (M12 acceptance)', () => {
    const m = new Machine48();
    m.screen.renderUpTo(FIRST_WINDOW_T + 2); // cell (0,0) fetched with zeros
    expect(m.screen.display[0]).toBe(0);
    m.mem.write8(pixelAddr(0, 0), 0xff);
    m.mem.write8(attrAddr(0, 0), 2);
    m.screen.renderUpTo(20000); // rest of frame 0: the stale cell stays
    expect(m.screen.display[0]).toBe(0);
    m.screen.renderUpTo(FRAME_T + FIRST_WINDOW_T + 2); // frame 1 re-fetches it
    expect(m.screen.display[0]).toBe(2);
  });

  it('flash swaps ink/paper on a 16-frame phase (32-frame period)', () => {
    const m = new Machine48();
    m.mem.write8(pixelAddr(0, 0), 0xff); // all ink...
    m.mem.write8(attrAddr(0, 0), 0x81); // ...flash, ink 1, paper 0
    const cell = () => m.screen.display[0];
    m.screen.renderUpTo(FIRST_WINDOW_T + 2); // frame 0: no swap
    expect(cell()).toBe(1);
    m.screen.renderUpTo(16 * FRAME_T + FIRST_WINDOW_T + 2); // flashPhase 16: swap
    expect(cell()).toBe(0); // ink and paper exchanged
    m.screen.renderUpTo(32 * FRAME_T + FIRST_WINDOW_T + 2); // flashPhase 0 again
    expect(cell()).toBe(1);
  });

  it('ulaBusByte: per-phase fetch bytes, idle holds the pair attribute, 0xFF outside', () => {
    const m = new Machine48();
    m.mem.write8(pixelAddr(0, 0), 0xa5);
    m.mem.write8(attrAddr(0, 0), 0x11);
    m.mem.write8(pixelAddr(0, 1), 0x3c);
    m.mem.write8(attrAddr(0, 1), 0x5c);
    const b = (t: number) => m.screen.ulaBusByte(t);
    expect(b(FIRST_WINDOW_T + 0)).toBe(0xa5); // pixel of col 0
    expect(b(FIRST_WINDOW_T + 1)).toBe(0x11); // attr of col 0
    expect(b(FIRST_WINDOW_T + 2)).toBe(0x3c); // pixel of col 1
    expect(b(FIRST_WINDOW_T + 3)).toBe(0x5c); // attr of col 1
    // Phases 4-7: the bus HOLDS the last fetched byte (attr of col 2g+1).
    for (let p = 4; p <= 7; p++) expect(b(FIRST_WINDOW_T + p)).toBe(0x5c);
    // Next group starts fresh: col 2's pixel byte, not the held attribute.
    m.mem.write8(pixelAddr(0, 2), 0x77);
    expect(b(FIRST_WINDOW_T + 8)).toBe(0x77);
    // Outside the window (before, at the far edge, after): 0xFF.
    expect(b(FIRST_WINDOW_T - 1)).toBe(0xff);
    expect(b(FIRST_WINDOW_T + 128)).toBe(0xff);
    expect(b(0)).toBe(0xff);
    expect(b(FRAME_T + FIRST_WINDOW_T - 1)).toBe(0xff);
  });
});

describe('M12.1 — keyboard matrix decode', () => {
  it('no keys + EAR high: every even port reads 0xFF (the classic anchor)', () => {
    const m = new Machine48();
    expect(m.keyboard.read(0xfe)).toBe(0xff);
    expect(m.keyboard.read(0x0000)).toBe(0xff);
    expect(m.bus.in8(0xfefe, 0)).toBe(0xff);
  });

  it('EAR low shows up as bit 6 clear', () => {
    const m = new Machine48();
    m.keyboard.ear = false;
    expect(m.keyboard.read(0xfe)).toBe(0xbf);
  });

  it('a pressed key clears its column bit (Z = row 0, col 1)', () => {
    const m = new Machine48();
    m.keyboard.setKey(0, 1, true);
    // Row 0 selected (A8 low in 0xFEFE's high byte): 0x1F & ~0x02 | 0xA0 | 0x40.
    expect(m.keyboard.read(0xfefe)).toBe(0xfd);
    expect(m.bus.in8(0xfefe, 0)).toBe(0xfd); // same through the machine bus
    m.keyboard.setKey(0, 1, false);
    expect(m.keyboard.read(0xfefe)).toBe(0xff);
  });

  it('D5 and D7 read 1 even with keys pressed', () => {
    const m = new Machine48();
    for (let c = 0; c < KB_COLS; c++) m.keyboard.setKey(0, c, true);
    const v = m.keyboard.read(0xfefe);
    expect(v & 0xa0).toBe(0xa0);
    expect(v & 0x1f).toBe(0); // every column of the selected row pressed
  });

  it('ghost-key AND semantics: several selected half-rows wire-AND', () => {
    const m = new Machine48();
    // Port 0x0000 selects ALL eight half-rows at once.
    m.keyboard.setKey(0, 1, true); // Z: row 0 -> 0x1d
    m.keyboard.setKey(2, 0, true); // Q: row 2 -> 0x1e
    expect(m.keyboard.read(0x0000)).toBe((0x1d & 0x1e) | 0xa0 | 0x40); // 0xfc
    // A single row alone does not produce the ghost: row 0 by itself keeps Q's bit.
    expect(m.keyboard.read(0xfefe)).toBe(0x1d | 0xa0 | 0x40);
  });

  it('KEY_MAP covers the matrix: 40 distinct in-range positions', () => {
    const positions = new Set<number>();
    for (const [key, pos] of Object.entries(KEY_MAP)) {
      expect(pos.row, key).toBeGreaterThanOrEqual(0);
      expect(pos.row).toBeLessThan(KB_ROWS);
      expect(pos.col, key).toBeGreaterThanOrEqual(0);
      expect(pos.col).toBeLessThan(KB_COLS);
      positions.add(pos.row * KB_COLS + pos.col);
    }
    expect(positions.size).toBe(Object.keys(KEY_MAP).length);
    expect(CAPS_SHIFT).toEqual({ row: 0, col: 0 });
    expect(SYMBOL_SHIFT).toEqual({ row: 7, col: 1 });
  });
});

describe('M12.1 — FE latch: border, MIC, speaker', () => {
  it('OUT (FE),A latches the border colour', () => {
    const m = machineWithRom([0x3e, 0x03, 0xd3, 0xfe, 0x76]); // LD A,3; OUT (FE),A; HALT
    m.runToTStates(50);
    expect(m.border).toBe(3);
  });

  it('only even ports drive the ULA: OUT (FF),A is claimed by nothing', () => {
    const m = machineWithRom([0x3e, 0x05, 0xd3, 0xff, 0x76]); // OUT (FF),A
    m.runToTStates(50);
    expect(m.border).toBe(0);
    expect(m.beeper.speaker).toBe(false);
  });

  it('OUT bit 3 latches MIC, bit 4 toggles the speaker (a transition is captured)', () => {
    const m = machineWithRom([0x3e, 0x18, 0xd3, 0xfe, 0x76]); // OUT (FE),A with MIC+speaker
    m.runToTStates(50);
    expect(m.mic).toBe(true);
    expect(m.beeper.speaker).toBe(true);
    const tr = m.beeper.drainTransitions();
    expect(tr.length).toBe(1);
    expect(tr[0]!.level).toBe(true);
    expect(tr[0]!.t).toBeGreaterThan(0); // timed at the access, not the instruction start
  });

  it('the beeper records only level CHANGES', () => {
    const m = new Machine48();
    expect(m.beeper.noteSpeaker(10, true)).toBe(true);
    expect(m.beeper.noteSpeaker(20, true)).toBe(false); // same level: no transition
    expect(m.beeper.noteSpeaker(30, false)).toBe(true);
    const tr = m.beeper.drainTransitions();
    expect(tr.map((x) => [x.t, x.level])).toEqual([[10, true], [30, false]]);
    expect(m.beeper.drainTransitions()).toEqual([]); // drained
  });
});

describe('M12.1 — interrupt wiring (level-triggered, ULA-scheduled)', () => {
  // Boot program at 0000 (IM 1 — the standard Z80 vector 0038; the ULA does
  // not override it, and this core has no intAck so IM 0 would fetch 0xFF):
  //   0000: 31 FF 7F  LD SP,7FFF
  //   0003: FB        EI            (iff1 on — with it)
  //   0004: ED 56     IM 1
  //   0006: 18 FE     JR -2         (spin)
  // Handler at 0038 (IM 1's fixed vector): LD A,2; OUT (FE),A; RET.
  function romWithBoot(boot: number[]): Uint8Array {
    const rom = new Uint8Array(0x4000);
    boot.forEach((b, i) => { rom[i] = b; });
    const handler = [0x3e, 0x02, 0xd3, 0xfe, 0xc9];
    handler.forEach((b, i) => { rom[0x38 + i] = b; });
    return rom;
  }
  const WITH_EI = [0x31, 0xff, 0x7f, 0xfb, 0xed, 0x56, 0x18, 0xfe];
  const WITHOUT_EI = [0x31, 0xff, 0x7f, 0xed, 0x56, 0x18, 0xfe];

  it('a level-triggered INT is accepted after EI+IM1 (the 0038 handler runs)', () => {
    const m = new Machine48();
    expect(m.loadRom(romWithBoot(WITH_EI))).toBe(true);
    m.runToTStates(FRAME_T + 100);
    expect(m.border).toBe(2); // the 0x0038 handler executed OUT (FE),2
  });

  it('without EI the INT is not accepted — and stays asserted (level-triggered)', () => {
    const m = new Machine48();
    expect(m.loadRom(romWithBoot(WITHOUT_EI))).toBe(true);
    m.runToTStates(FRAME_T + 100);
    expect(m.border).toBe(0); // handler never ran
    expect(m.cpu.intLine).toBe(true); // asserted at the frame boundary, held
  });
});

describe('M12.1 — ROM slot and memory map', () => {
  it('the stub ROM is exactly 16384 bytes and boots at PC 0', () => {
    expect(stubRom().length).toBe(0x4000);
    const m = new Machine48();
    expect(m.mem.romLoaded).toBe(true);
    expect(m.cpu.pc).toBe(0);
  });

  it('loadRom rejects any size but 16384 and leaves the machine alone', () => {
    const m = new Machine48();
    expect(m.loadRom(new Uint8Array(100))).toBe(false);
    expect(m.loadRom(new Uint8Array(0x8000))).toBe(false);
    expect(m.mem.read8(0)).toBe(0x3e); // stub intact
  });

  it('loadRom accepts a 16384-byte image and resets the machine', () => {
    const m = new Machine48();
    m.mem.write8(0x5000, 0xab); // dirty some RAM first
    expect(m.loadRom(romFrom([0xc3, 0x00, 0x40]))).toBe(true);
    expect(m.mem.read8(0)).toBe(0xc3);
    expect(m.mem.read8(0x5000)).toBe(0); // RAM zeroed by the reset
    expect(m.cpu.pc).toBe(0);
    expect(m.cpu.tStates).toBe(0);
  });

  it('writes to the ROM window are ignored; reset() keeps the ROM', () => {
    const m = new Machine48();
    m.mem.write8(0x0100, 0xff);
    expect(m.mem.read8(0x0100)).toBe(0x00); // stub's NOP sled, unwritable
    m.reset();
    expect(m.mem.read8(0)).toBe(0x3e); // ROM persists across reset
    expect(m.mem.read8(0x5000)).toBe(0); // RAM zeroed
  });
});

describe('M12.1 — floating bus wiring', () => {
  it('odd ports inside a window read the ULA fetch byte (via lastAccessT)', () => {
    const m = new Machine48();
    m.mem.write8(pixelAddr(0, 0), 0xa5);
    m.mem.write8(attrAddr(0, 1), 0x5c);
    m.lastAccessT = FIRST_WINDOW_T; // pixel phase of col 0
    expect(m.bus.in8(0x00ff, 0)).toBe(0xa5);
    m.lastAccessT = FIRST_WINDOW_T + 5; // idle phase: the bus holds the pair attr
    expect(m.bus.in8(0x00ff, 0)).toBe(0x5c);
  });

  it('odd ports outside the windows read 0xFF', () => {
    const m = new Machine48();
    m.lastAccessT = 100; // pre-screen
    expect(m.bus.in8(0x00ff, 0)).toBe(0xff);
    m.lastAccessT = FIRST_WINDOW_T + 128; // window end
    expect(m.bus.in8(0x00ff, 0)).toBe(0xff);
  });

  it('even ports decode the keyboard regardless of the fetch window', () => {
    const m = new Machine48();
    m.keyboard.setKey(0, 1, true); // Z
    m.lastAccessT = 100; // outside any window — still a keyboard read
    expect(m.bus.in8(0xfefe, 0)).toBe(0xfd);
  });

  it('every odd port floats alike — the 0x40-0x7F exclusion is dropped (M12.2)', () => {
    const m = new Machine48();
    m.mem.write8(pixelAddr(0, 0), 0xa5);
    m.lastAccessT = FIRST_WINDOW_T; // inside the window, pixel phase of col 0
    expect(m.bus.in8(0x00ff, 0)).toBe(0xa5);
    expect(m.bus.in8(0x40ff, 0)).toBe(0xa5); // the high byte no longer excludes
    expect(m.bus.in8(0x7fff, 0)).toBe(0xa5);
    m.lastAccessT = 100; // outside any window: 0xFF regardless of port
    expect(m.bus.in8(0x40ff, 0)).toBe(0xff);
  });
});