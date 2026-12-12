// Real-ROM editor keyboard spec tests (K/L modes) — the behaviour behind the
// "pressing keys after boot" acceptance: a fresh boot sits at the beginning of
// the edit line, which is *K (keyword) mode*; there one unshifted letter key
// enters the keyword written on that key as a single token, and from then on
// the machine is in *L (letter) mode* where unshifted letters give lower case.
// Digits pass through in both modes.
//
// Every anchor below is hand-computed from the resolved research, never from
// emulator output:
//   - Sinclair manual (Appendix C / "Getting Started"): "K (keyword) mode
//     automatically replaces L mode when the machine is expecting a command or
//     program line … at the beginning of the line, or just after THEN, or just
//     after : … If unshifted, the next key will be interpreted as either a
//     keyword (written on the keys), or a digit." / "L (letter) mode normally
//     occurs at all other times. If unshifted, the next key will be interpreted
//     as the main symbol on that key, in lower case for letters."
//   - ROM disassembly: NEW (11B7) leaves FLAGS=0 after its RAM test (nothing
//     sets FLAGS bit3 before the first key), so a fresh boot is K mode;
//     K_DECODE (0333) takes the K_TOKENS path (final code = main code +$A5)
//     exactly when FLAGS bit3=0 (MODE=0, no SYMBOL SHIFT); OUT_CHAR (1937)
//     clears FLAGS bit2 for the THEN token ($CB) and a statement ':' and sets
//     it for every other printable code; OUT_CURS (18E1) copies bit2 into
//     bit3 ('K' vs 'L' cursor) when the edit line is re-rendered after the
//     keypress — so the *second* letter key decodes in L mode.
//   - Token table (0095): the first byte ($BF) is a step-over marker (PO_SEARCH
//     consumes it as a dummy entry); the 91 tokens then run $A5 (RND) to $FF
//     (COPY) — PO_TOKENS (0C10) documents the range "+00 - +5A; RND - COPY".
//     Hence 'd' (main code $44) + $A5 = $E9 = DIM, 'e' → $65 = 'e' lower case,
//     '1' → $31 (K_DIGIT passes digits through unshifted).
//
// The 48K ROM image is user-supplied (PLAN: "No copyrighted ROM images … in
// the repo"); these tests skip when 48.rom is absent at the repo root.

import { describe, it, expect } from 'vitest';
import { existsSync, readFileSync } from 'node:fs';
import { Machine48 } from '../src/machines/zxspectrum/machine48';
import { KEY_MAP, CAPS_SHIFT } from '../src/machines/zxspectrum/keyboard';
import { pixelAddr } from '../src/machines/zxspectrum/screen';

const ROM_URL = new URL('../48.rom', import.meta.url);
const romAvailable = existsSync(ROM_URL);

// System variables (48K ROM map).
const A_LAST_K = 0x5c08; // LAST-K: the final code of the last keypress
const A_FLAGS = 0x5c3b; // FLAGS (bit3: 0=K mode, 1=L mode)
const A_MODE = 0x5c41; // MODE (0 = K/L/C modes)
const A_E_LINE = 0x5c59; // E-LINE: pointer to the edit-line contents
const A_CHARS = 0x5c36; // CHARS: base of the character set in use (= FONT-$20*8)

/** Boot the real ROM to the settled editor (boot completes by ~5.75M T). */
function bootSettled(): Machine48 {
  const m = new Machine48();
  expect(m.loadRom(new Uint8Array(readFileSync(ROM_URL)))).toBe(true);
  m.runToTStates(6_500_000);
  return m;
}

/** One clean keypress: hold ~4 frames (well under REPDEL=35 frames), settle. */
function pressKey(m: Machine48, ch: string): void {
  const key = KEY_MAP[ch];
  expect(key, `KEY_MAP has '${ch}'`).toBeDefined();
  const from = m.cpu.tStates;
  m.keyboard.setKey(key!.row, key!.col, true);
  m.runToTStates(from + 300_000);
  m.keyboard.setKey(key!.row, key!.col, false);
  m.runToTStates(from + 1_300_000);
}

/** The edit-line contents up to (not including) the terminating $0D. */
function editLine(m: Machine48): number[] {
  const p = m.mem.read8(A_E_LINE) | (m.mem.read8(A_E_LINE + 1) << 8);
  const out: number[] = [];
  for (;;) {
    const c = m.mem.read8(p + out.length);
    if (c === 0x0d) break;
    out.push(c);
  }
  return out;
}

describe.skipIf(!romAvailable)('M12 — real-ROM editor keyboard (K/L modes)', () => {
  it('boots settled into K mode: FLAGS=0, MODE=0, empty edit line', () => {
    const m = bootSettled();
    expect(m.mem.read8(A_FLAGS)).toBe(0x00); // NEW's RAM test zeroes FLAGS
    expect(m.mem.read8(A_MODE)).toBe(0x00);
    expect(editLine(m)).toEqual([]); // the edit line holds only the $0D
  });

  it('the first letter key enters its keyword token, then switches to L mode', () => {
    const m = bootSettled();
    pressKey(m, 'd');
    // K mode: 'd' main code $44 → K_TOKENS → $44+$A5 = $E9 = DIM.
    expect(m.mem.read8(A_LAST_K)).toBe(0xe9);
    expect(editLine(m)).toEqual([0xe9]);
    // Rendering the token set FLAGS bit2 (OUT_CHAR) and OUT_CURS copied it
    // into bit3: the machine is now in L mode (the 'L' cursor).
    expect(m.mem.read8(A_FLAGS) & 0x08).toBe(0x08);
    // The second letter decodes in L mode: 'e' → $45+$20 = $65, lower case.
    pressKey(m, 'e');
    expect(m.mem.read8(A_LAST_K)).toBe(0x65);
    expect(editLine(m)).toEqual([0xe9, 0x65]);
  });

  it('digits pass through unchanged in K mode', () => {
    const m = bootSettled();
    pressKey(m, '1');
    expect(m.mem.read8(A_LAST_K)).toBe(0x31); // K_DIGIT: unshifted → main code
    expect(editLine(m)).toEqual([0x31]);
  });

  it('CAPS SHIFT + letter in L mode gives the upper-case main code', () => {
    const m = bootSettled();
    pressKey(m, 'd'); // enter K mode → DIM token, now L mode
    const key = KEY_MAP['d']!;
    const from = m.cpu.tStates;
    m.keyboard.setKey(CAPS_SHIFT.row, CAPS_SHIFT.col, true);
    m.keyboard.setKey(key.row, key.col, true);
    m.runToTStates(from + 300_000);
    m.keyboard.setKey(key.row, key.col, false);
    m.keyboard.setKey(CAPS_SHIFT.row, CAPS_SHIFT.col, false);
    m.runToTStates(from + 1_300_000);
    // L mode + CAPS SHIFT: K_KLC_LET returns the main code $44 = 'D'.
    expect(m.mem.read8(A_LAST_K)).toBe(0x44);
    expect(editLine(m)).toEqual([0xe9, 0x44]);
  });

  it('keypresses keep the machine alive in the ROM (JP (IX) regression)', () => {
    // The original crash: BEEPER (03B5) ends in JP (IX); execIndexed did not
    // handle main opcode $E9 and fell through to JP (HL), so the first
    // keypress jumped to garbage ($0032) and ran wild. The machine must
    // survive a burst of keys and keep decoding them correctly.
    const m = bootSettled();
    for (const ch of ['d', 'e', '1', '5', 'a', 'p', ' ']) pressKey(m, ch);
    expect(m.cpu.pc).toBeLessThanOrEqual(0x3fff); // still executing ROM
    // The machine must still be decoding keys. If it had crashed it would no
    // longer scan the keyboard and LAST-K would be stuck at the last code it
    // managed to decode. 'd' (K mode → DIM) left it in L mode, so 'r' now
    // decodes to its lower-case main code $52+$20 = $72.
    pressKey(m, 'r');
    expect(m.mem.read8(A_LAST_K)).toBe(0x72);
    const from = m.cpu.tStates;
    m.runToTStates(from + 1_000_000);
    expect(m.cpu.pc).toBeLessThanOrEqual(0x3fff);
    // E-LINE (16-bit, little-endian) still points into the edit-line buffer.
    const eLine = m.mem.read8(A_E_LINE) | (m.mem.read8(A_E_LINE + 1) << 8);
    expect(eLine).toBeGreaterThan(0x3fff);
  });

  it('re-lists the committed line with correct line-number digits (stale-C regression)', () => {
    // Regression for the "line-number digits print as random garbage" bug:
    // ADD HL,rr preserved the *stale* carry flag instead of the carry-out,
    // so the ROM's OUT_SP_1 trial-subtraction loop (add hl,bc / inc a /
    // jr c,OUT_SP_1) ran away until an interrupt happened to clear C, and
    // the printed "digit" was whatever A held — different on every ENTER.
    // Z80.addhl now rebuilds C from the add itself.
    //
    // Type "10 p" (p = PRINT token in K mode) and press ENTER; the committed
    // line is re-listed at the top of the screen. Row 0 layout, hand-computed
    // from the ROM: OUT_NUM_2 prints the line number in a 4-column field with
    // leading spaces ("  10"); OUT_LINE (1855) preloads D=$3E and prints the
    // '>' current-line marker after the number; then the body follows — the
    // typed space and the PRINT token expanded by PO_TABLE to "PRINT".
    const m = bootSettled();
    for (const ch of ['1', '0', ' ', 'p']) pressKey(m, ch);
    pressKey(m, 'enter');
    // Screen cells hold glyph pixel lines (the ROM's PR_ALL path composites
    // character forms into the pixel-addressed display region): a cell's 8
    // pixel bytes must equal the font glyph of the expected code. The font
    // sits at CHARS + code*8 (CHARS = FONT-$20*8, initialised by the ROM).
    const cell = (row: number, col: number): number[] => {
      const out: number[] = [];
      for (let y = 0; y < 8; y++) out.push(m.mem.read8(pixelAddr(row * 8 + y, col))!);
      return out;
    };
    const glyph = (code: number): number[] => {
      const base = m.mem.read8(A_CHARS)! | (m.mem.read8(A_CHARS + 1)! << 8);
      const out: number[] = [];
      for (let y = 0; y < 8; y++) out.push(m.mem.read8(base + code * 8 + y)!);
      return out;
    };
    expect(cell(0, 2)).toEqual(glyph(0x31)); // '1' — garbage before the fix
    expect(cell(0, 3)).toEqual(glyph(0x30)); // '0' — garbage before the fix
    expect(cell(0, 4)).toEqual(glyph(0x3e)); // '>' current-line marker
    expect(cell(0, 6)).toEqual(glyph(0x50)); // 'P' of the expanded PRINT
    expect(cell(0, 7)).toEqual(glyph(0x52)); // 'R'
    expect(cell(0, 8)).toEqual(glyph(0x49)); // 'I'
    expect(cell(0, 9)).toEqual(glyph(0x4e)); // 'N'
    expect(cell(0, 10)).toEqual(glyph(0x54)); // 'T'
  });
});
