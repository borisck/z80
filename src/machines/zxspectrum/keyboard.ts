// ZX Spectrum 48K keyboard (PLAN-zxspectrum.md M12.1).
//
// Hardware model (cross-checked: ZOT spectrum-specs/keyboard.md, zx-rustrum
// machine.rs `keyboard()` — hardware-verified — and jsspeccy2 core/keyboard.js;
// all three agree):
//
//   - An 8 half-rows × 5 columns matrix. Half-row `n` is selected when address
//     line A(8+n) is LOW, i.e. when bit n of the port's HIGH byte is 0. The
//     classic row selectors are OUT (0xFEFE),A … OUT (0x7F7F),A.
//   - A port read ANDs the 5-bit column states of *every* selected half-row
//     (ghost-key semantics: several low address lines read simultaneously, and
//     the diodes wire-AND the columns). With no keys pressed every column reads
//     1, so the AND is 0x1F.
//   - The result is ORed with 0xA0 (D5 and D7 read 1); D6 is the EAR input.
//   - `IN A,(0FEh)` therefore reads the AND of all eight half-rows — a real
//     hardware quirk, not a simplification.
//
// Row → keys, bit 0 → bit 4 (ZOT keyboard.md ≡ jsspeccy2 key table):
//
//   row 0 (A8):  CAPS SHIFT  Z  X  C  V
//   row 1 (A9):  A  S  D  F  G
//   row 2 (A10): Q  W  E  R  T
//   row 3 (A11): 1  2  3  4  5
//   row 4 (A12): 0  9  8  7  6
//   row 5 (A13): P  O  I  U  Y
//   row 6 (A14): ENTER  L  K  J  H
//   row 7 (A15): SPACE  SYMBOL SHIFT  M  N  B

/** Number of half-rows (and keys per row is 5). */
export const KB_ROWS = 8;
/** Keys per half-row. */
export const KB_COLS = 5;

/**
 * Keyboard state: one byte per half-row, **bit clear = key pressed** (the wire
 * state the ULA would see). The UI maps physical keys to (row, col) via
 * KEY_ROWS/KEY_COLS below; everything else here is pure matrix semantics.
 */
export class Keyboard48 {
  /** Per-half-row wire state; 1 = no key, 0 = key pressed. */
  private readonly rows = new Uint8Array(KB_ROWS).fill((1 << KB_COLS) - 1);

  /**
   * EAR input level (port FE bit 6 on read). True = high. No tape connected →
   * high, which also makes the classic no-keys `IN A,(0FEh)` read 0xFF.
   * (Tape decoding and the issue-2/3 speaker→EAR feedback quirk are later
   * milestones; the level stays an exposed input until then.)
   */
  ear = true;

  /** Press or release the key at (row, col). Out-of-range indices are ignored. */
  setKey(row: number, col: number, down: boolean): void {
    if (row < 0 || row >= KB_ROWS || col < 0 || col >= KB_COLS) return;
    const bit = 1 << col;
    if (down) this.rows[row]! &= ~bit;
    else this.rows[row]! |= bit;
  }

  /** Release every key (used on machine reset / focus loss). */
  releaseAll(): void {
    this.rows.fill((1 << KB_COLS) - 1);
  }

  /** Full reset: every key up, EAR high (the no-tape default). */
  reset(): void {
    this.releaseAll();
    this.ear = true;
  }

  /**
   * Decode an I/O read at `port` (the ULA's keyboard answer): AND the selected
   * half-rows, force D5/D7, D6 = EAR. This is the value any even port read
   * returns (the ULA decodes on A0 low — zx-rustrum `port & 1 == 0`).
   */
  read(port: number): number {
    const p = port & 0xffff;
    let result = (1 << KB_COLS) - 1; // 0x1F: unpressed wire state
    for (let row = 0; row < KB_ROWS; row++) {
      if ((p & (1 << (8 + row))) === 0) {
        // A(8+row) low → this half-row is selected and contributes its columns.
        result &= this.rows[row]! & ((1 << KB_COLS) - 1);
      }
    }
    let v = result | 0xa0; // D5 = D7 = 1
    if (this.ear) v |= 0x40; // D6 = EAR
    return v & 0xff;
  }
}

/**
 * Physical-keyboard → matrix mapping for the UI. Keyed by DOM `KeyboardEvent`
 * values (`ev.key`, lowercased where letters are concerned is NOT done here —
 * the UI normalises). `caps` marks the key that also presses CAPS SHIFT.
 */
export interface KbMapping {
  row: number;
  col: number;
}

/** DOM key → matrix position. Symbol-shift and caps-shift combos are the UI's
 *  job (it presses the shift key alongside); this table is the raw matrix. */
export const KEY_MAP: Record<string, KbMapping> = {
  // row 0: CAPS SHIFT Z X C V
  'capslock': { row: 0, col: 0 },
  z: { row: 0, col: 1 },
  x: { row: 0, col: 2 },
  c: { row: 0, col: 3 },
  v: { row: 0, col: 4 },
  // row 1: A S D F G
  a: { row: 1, col: 0 },
  s: { row: 1, col: 1 },
  d: { row: 1, col: 2 },
  f: { row: 1, col: 3 },
  g: { row: 1, col: 4 },
  // row 2: Q W E R T
  q: { row: 2, col: 0 },
  w: { row: 2, col: 1 },
  e: { row: 2, col: 2 },
  r: { row: 2, col: 3 },
  t: { row: 2, col: 4 },
  // row 3: 1 2 3 4 5
  '1': { row: 3, col: 0 },
  '2': { row: 3, col: 1 },
  '3': { row: 3, col: 2 },
  '4': { row: 3, col: 3 },
  '5': { row: 3, col: 4 },
  // row 4: 0 9 8 7 6
  '0': { row: 4, col: 0 },
  '9': { row: 4, col: 1 },
  '8': { row: 4, col: 2 },
  '7': { row: 4, col: 3 },
  '6': { row: 4, col: 4 },
  // row 5: P O I U Y
  p: { row: 5, col: 0 },
  o: { row: 5, col: 1 },
  i: { row: 5, col: 2 },
  u: { row: 5, col: 3 },
  y: { row: 5, col: 4 },
  // row 6: ENTER L K J H
  enter: { row: 6, col: 0 },
  l: { row: 6, col: 1 },
  k: { row: 6, col: 2 },
  j: { row: 6, col: 3 },
  h: { row: 6, col: 4 },
  // row 7: SPACE SYMBOL SHIFT M N B
  ' ': { row: 7, col: 0 },
  shift: { row: 7, col: 1 }, // plain Shift = SYMBOL SHIFT on the Spectrum
  m: { row: 7, col: 2 },
  n: { row: 7, col: 3 },
  b: { row: 7, col: 4 },
};

/** CAPS SHIFT lives at (0,0) — exported for the UI's caps handling. */
export const CAPS_SHIFT: KbMapping = { row: 0, col: 0 };
/** SYMBOL SHIFT lives at (7,1). */
export const SYMBOL_SHIFT: KbMapping = { row: 7, col: 1 };