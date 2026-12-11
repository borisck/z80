// M12.2 exhaustive-schedule and edge tests (PLAN-zxspectrum.md M12.2) — the
// remainder M12.1 reserved in its header: the exhaustive fetch-schedule sweep
// (every line, group and phase of all 192 lines — bus path and render path —
// against a synthetic memory pattern), the fetch-coverage invariant, the
// per-row matrix decode (every half-row's port high byte) and the
// floating-bus resolution end-to-end: IN A,(40FF) inside a window floats the
// fetch byte — the M11.1 0x40-0x7F exclusion is dropped; the high byte only
// buys the C-pattern wait, never a different value.
//
// All goldens are hand-computed from the resolved fetch schedule (PLAN
// "M12.1 research findings") and the FAQ contention table — never from
// emulator output. The synthetic pattern memory[a] = a & 0xff makes every
// expected byte a pure function of the address the schedule names.

import { describe, it, expect } from 'vitest';
import { Machine48 } from '../src/machines/zxspectrum/machine48';
import { Screen48, pixelAddr, attrAddr } from '../src/machines/zxspectrum/screen';
import { KB_ROWS, KB_COLS } from '../src/machines/zxspectrum/keyboard';

const FRAME_T = 69888;
const LINE_T = 224;
const FIRST_WINDOW_T = 14335; // first pixel fetch (rel 0 of line 0)

/** Fill the whole screen area with the synthetic pattern a & 0xff. */
function paintPattern(m: Machine48): void {
  for (let a = 0x4000; a <= 0x5aff; a++) m.mem.write8(a, a & 0xff);
}

describe('M12.2 — exhaustive fetch-schedule sweep (floating-bus path)', () => {
  it('every line/group/phase of all 192 lines floats the scheduled byte', () => {
    const m = new Machine48();
    paintPattern(m);
    // Through ula.floatingRead: the whole chain the CPU would see —
    // isScreenFetch → screenFetchByte hook → Screen48.ulaBusByte → mem.
    const b = (t: number) => m.ula.floatingRead(t);
    for (let line = 0; line < 192; line++) {
      const base = FIRST_WINDOW_T + line * LINE_T;
      for (let g = 0; g < 16; g++) {
        for (let p = 0; p < 8; p++) {
          const col = 2 * g + (p >> 1);
          const expected =
            p >= 4 ? attrAddr(line, 2 * g + 1) & 0xff      // idle: bus-hold
            : (p & 1) === 1 ? attrAddr(line, col) & 0xff   // attribute fetch
            : pixelAddr(line, col) & 0xff;                 // pixel fetch
          expect(b(base + g * 8 + p), `line ${line} group ${g} phase ${p}`).toBe(expected);
        }
      }
    }
  });

  it('every border T floats 0xFF (per-line samples + frame edges)', () => {
    const m = new Machine48();
    paintPattern(m);
    const b = (t: number) => m.ula.floatingRead(t);
    for (let line = 0; line < 192; line++) {
      const base = FIRST_WINDOW_T + line * LINE_T;
      expect(b(base + 128), `line ${line} rel 128`).toBe(0xff); // window end
      expect(b(base + 160)).toBe(0xff); // mid right border
      expect(b(base + 223)).toBe(0xff); // last T of the line
    }
    expect(b(0)).toBe(0xff);                   // frame start (pre-screen)
    expect(b(FIRST_WINDOW_T - 1)).toBe(0xff);  // one T before the first fetch
    expect(b(FRAME_T - 1)).toBe(0xff);         // frame end
    // Frame wrap: the schedule restarts at frameT 14335 next frame.
    expect(b(FRAME_T + FIRST_WINDOW_T)).toBe(pixelAddr(0, 0) & 0xff);
  });
});

describe('M12.2 — exhaustive fetch-schedule sweep (render path)', () => {
  it('a full frame renders every cell from exactly the scheduled bytes', () => {
    const m = new Machine48();
    paintPattern(m);
    m.screen.renderUpTo(FRAME_T); // one full frame; flashPhase stays 0
    for (let y = 0; y < 192; y++) {
      for (let x = 0; x < 32; x++) {
        const pix = pixelAddr(y, x) & 0xff;
        const attr = attrAddr(y, x) & 0xff;
        const ink = attr & 0x07;
        const paper = (attr >> 3) & 0x07;
        const bright = (attr & 0x40) !== 0 ? 8 : 0; // bright: ink AND paper
        for (let i = 0; i < 8; i++) {
          const want = ((pix >> (7 - i)) & 1) !== 0 ? ink | bright : paper | bright;
          expect(m.screen.display[y * 256 + x * 8 + i], `cell (${y},${x}) px ${i}`).toBe(want);
        }
      }
    }
  });
});

describe('M12.2 — fetch coverage invariant', () => {
  it('one frame reads each pixel address once and each attribute address eight times', () => {
    // Hand-computed from the schedule: 16 groups × 2 pixel fetches = 32
    // pixel bytes per line × 192 lines = 6144 reads — the pixel bijection
    // means each address exactly once. Attributes: 32 fetches per line ×
    // 192 = 6144 reads over 768 addresses (8 pixel rows share one) = 8×.
    const counts = new Map<number, number>();
    const screen = new Screen48(
      (a) => { counts.set(a, (counts.get(a) ?? 0) + 1); return a & 0xff; },
      (t) => t % FRAME_T, // early variant: frameT === t within the frame
    );
    screen.renderUpTo(FRAME_T);
    expect(counts.size).toBe(6144 + 768); // every screen byte touched, nothing else
    for (let y = 0; y < 192; y++) {
      for (let x = 0; x < 32; x++) {
        expect(counts.get(pixelAddr(y, x)), `pixel (${y},${x})`).toBe(1);
      }
    }
    for (let ay = 0; ay < 24; ay++) {
      for (let x = 0; x < 32; x++) {
        expect(counts.get(attrAddr(ay * 8, x)), `attr row ${ay} col ${x}`).toBe(8);
      }
    }
    for (const a of counts.keys()) {
      expect(a).toBeGreaterThanOrEqual(0x4000);
      expect(a).toBeLessThanOrEqual(0x5aff);
    }
  });
});

describe('M12.2 — keyboard row select: every half-row port', () => {
  // Half-row n is selected when bit n of the port's HIGH byte is low; the
  // classic selectors are 0xFE..0x7F (OUT (FEFE),A … OUT (7F7F),A). One key
  // pressed per row: the read is (0x1F & ~colBit) | 0xA0 | 0x40 —
  // hand-computed from the matrix model (ZOT keyboard.md ≡ zx-rustrum).
  const ROW_SEL = [0xfe, 0xfd, 0xfb, 0xf7, 0xef, 0xdf, 0xbf, 0x7f];
  const ROW_KEYS: Array<[number, number, string]> = [
    [0, 1, 'Z'], [1, 0, 'A'], [2, 0, 'Q'], [3, 2, '3'],
    [4, 2, '8'], [5, 2, 'I'], [6, 2, 'K'], [7, 2, 'M'],
  ];

  it('each of the eight selectors decodes its own half-row', () => {
    const m = new Machine48();
    for (let r = 0; r < KB_ROWS; r++) {
      const [row, col, name] = ROW_KEYS[r]!;
      m.keyboard.setKey(row, col, true);
      const port = (ROW_SEL[r]! << 8) | 0x00; // even → the ULA/keyboard path
      const want = ((0x1f & ~(1 << col)) | 0xa0 | 0x40) & 0xff;
      expect(m.keyboard.read(port), name).toBe(want);
      expect(m.bus.in8(port, 0), name).toBe(want); // same through the machine bus
      m.keyboard.setKey(row, col, false);
    }
  });

  it('no keys: every selector reads 0xFF (EAR high)', () => {
    const m = new Machine48();
    for (const sel of ROW_SEL) {
      expect(m.keyboard.read((sel << 8) | 0x00)).toBe(0xff);
    }
  });

  it('EAR low clears bit 6 for every selector', () => {
    const m = new Machine48();
    m.keyboard.ear = false;
    for (const sel of ROW_SEL) {
      expect(m.keyboard.read((sel << 8) | 0x00)).toBe(0xbf);
    }
  });

  it('a whole half-row pressed reads 0xE0 for its selector (D5/D7 = 1)', () => {
    const m = new Machine48();
    for (let r = 0; r < KB_ROWS; r++) {
      for (let c = 0; c < KB_COLS; c++) m.keyboard.setKey(r, c, true);
      expect(m.keyboard.read((ROW_SEL[r]! << 8) | 0x00)).toBe(0xe0);
      m.keyboard.releaseAll();
    }
  });

  it('two low address lines read two half-rows at once (wire-AND ghost)', () => {
    const m = new Machine48();
    // High byte 0xFC: bits 0 and 1 low → half-rows 0 AND 1 selected together.
    m.keyboard.setKey(0, 1, true); // Z: row 0 wire 0x1D
    m.keyboard.setKey(1, 4, true); // G: row 1 wire 0x0F
    expect(m.keyboard.read(0xfc00)).toBe((0x1d & 0x0f) | 0xa0 | 0x40); // 0xED
  });
});

describe('M12.2 — floating bus end-to-end (the 0x40-0x7F resolution)', () => {
  // Both programs are a pure NOP sled (0x00) with IN A,(0FFh) at pc 3582:
  // 3582 one-byte NOPs cost 4 T each, so the IN starts at t0 = 14328 and its
  // phases are PC 4 T (14328-14331), operand fetch 3 T (14332-14334, ROM —
  // uncontended), IO transfer at 14328+7 = 14335 = rel 0 of line 0 → phase
  // 0: the pixel byte of column 0 (0x4000), painted 0xA5. Reset zeroes A and
  // NOPs never touch it — the 0x00FF twin needs no preload; the 0x40FF test
  // preloads A = 0x40 (the accumulator drives the port's high byte).
  //
  // Timing goldens (M11, pinned in ula-timing.test.ts): IN A,(n) costs
  // 13 + wait. Port 0x40FF: high byte in 0x40-0x7F, odd → C:1,C:1,C:1,C:1
  // → patternDelay at rel 0,1,2,3 = 6+5+4+3 = 18 → 31 T. Port 0x00FF:
  // N:4 → no wait → 13 T. The M12.2 resolution: BOTH read 0xA5 — the
  // exclusion is gone; the high byte only changes the wait.

  it('IN A,(40FF) at rel 0 floats the fetch byte at the golden 31-T cost', () => {
    const m = new Machine48();
    const rom = new Uint8Array(0x4000); // zeros = NOP sled
    rom[3582] = 0xdb; rom[3583] = 0xff; // IN A,(0FFh) — after 3582 NOPs
    expect(m.loadRom(rom)).toBe(true);
    m.cpu.a = 0x40; // port 40FF: the high byte that used to be excluded
    m.mem.write8(pixelAddr(0, 0), 0xa5);
    m.runToTStates(14359);
    expect(m.cpu.a).toBe(0xa5);        // the fetch byte floats through 0x40FF
    expect(m.cpu.tStates).toBe(14359); // 14328 + 13 + 18 (C-pattern wait paid)
  });

  it('the uncontended twin: IN A,(00FF) at the same T floats 0xA5 with no wait', () => {
    const m = new Machine48();
    const rom = new Uint8Array(0x4000);
    rom[3582] = 0xdb; rom[3583] = 0xff; // IN A,(0FFh), A = 0 → port 00FF
    expect(m.loadRom(rom)).toBe(true);
    m.mem.write8(pixelAddr(0, 0), 0xa5);
    m.runToTStates(14341);
    expect(m.cpu.a).toBe(0xa5);           // same byte as the 0x40FF read...
    expect(m.cpu.tStates).toBe(14341);    // ...but N:4: 13 T, no wait
  });
});