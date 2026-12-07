// Pure register-pane logic (M7) — no DOM, so the change-highlight diff and
// the cell markup are unit-testable (test/registers.test.ts); main.ts keeps
// the DOM wiring and the prevRegs snapshot (design rule: state lives in the
// UI layer, modules stay pure).
//
// Display: 8 rows (AF BC DE HL + the alternate set), each split into two
// byte cells so a change highlight lands on the byte that moved — A itself,
// not the flag-noisy AF pair. F/F' are masked & 0xf0 like getReg()/af.
//
// Highlights: every byte that moved since the previous render gets .changed
// (accent). The td.pair warning is kept — a pair whose LOW byte moved alone
// gets .pair (warn) on that low cell instead (the classes never stack);
// AF/AF' are exempt from the warning because their low byte is F and
// flag-only changes are the norm, not a warning signal.

/** One register row: pair label + its two bytes, high then low. */
export interface RegRow {
  readonly label: string;
  readonly hi: number;
  readonly lo: number;
}

/** The register state the pane renders — the Z80 class satisfies it. */
export interface RegSource {
  a: number; f: number;
  b: number; c: number; d: number; e: number; h: number; l: number;
  af2: number; bc2: number; de2: number; hl2: number;
}

/** Which byte cells to highlight, by byte index in display order
 *  (see regBytes()). */
export interface RegHighlights {
  readonly changed: Set<number>;
  readonly warned: Set<number>;
}

/** The 8 rows in display order: primary set, then alternate set. F/F' are
 *  masked & 0xf0 (the lower nibble of F is always 0 on hardware), so flag
 *  bits never fabricate a low-byte change. */
export function regRows(s: RegSource): RegRow[] {
  return [
    { label: 'AF', hi: s.a, lo: s.f & 0xf0 },
    { label: 'BC', hi: s.b, lo: s.c },
    { label: 'DE', hi: s.d, lo: s.e },
    { label: 'HL', hi: s.h, lo: s.l },
    { label: "AF'", hi: (s.af2 >> 8) & 0xff, lo: s.af2 & 0xf0 },
    { label: "BC'", hi: (s.bc2 >> 8) & 0xff, lo: s.bc2 & 0xff },
    { label: "DE'", hi: (s.de2 >> 8) & 0xff, lo: s.de2 & 0xff },
    { label: "HL'", hi: (s.hl2 >> 8) & 0xff, lo: s.hl2 & 0xff },
  ];
}

/** The 16 bytes in display order — the prevRegs snapshot shape: two bytes
 *  per row, high then low. */
export function regBytes(rows: ReadonlyArray<RegRow>): number[] {
  return rows.flatMap((r) => [r.hi, r.lo]);
}

/** Diff the current rows against the previous render's snapshot. changed =
 *  every byte that moved; warned = low bytes that moved alone while the high
 *  byte didn't (the "meant the whole pair" slip, e.g. `inc c` vs `ld bc,nn`).
 *  AF/AF' (rows 0/4) are exempt from the warning. prev === null (first
 *  render after a load) highlights nothing. */
export function regHighlights(
  rows: ReadonlyArray<RegRow>,
  prev: number[] | null,
): RegHighlights {
  const changed = new Set<number>();
  const warned = new Set<number>();
  if (prev === null) return { changed, warned };
  const bytes = regBytes(rows);
  bytes.forEach((v, i) => {
    if (prev[i] !== undefined && v !== prev[i]) changed.add(i);
  });
  rows.forEach((_, r) => {
    if (r === 0 || r === 4) return; // AF/AF' exempt from the warning
    const lo = r * 2 + 1;
    if (changed.has(lo) && !changed.has(lo - 1)) warned.add(lo);
  });
  return { changed, warned };
}

const hex2 = (v: number): string => (v & 0xff).toString(16).padStart(2, '0');

/** The register table markup: one row per pair, two byte cells. A warned low
 *  byte shows .pair (warn colour), otherwise a moved byte shows .changed
 *  (accent); the two classes never stack. */
export function renderRegistersHtml(
  rows: ReadonlyArray<RegRow>,
  hl: RegHighlights,
): string {
  const cls = (i: number): string =>
    hl.warned.has(i) ? ' pair' : hl.changed.has(i) ? ' changed' : '';
  return rows
    .map((r, i) =>
      `<tr><td class="name">${r.label}</td>` +
      `<td class="val${cls(i * 2)}">${hex2(r.hi)}</td>` +
      `<td class="val${cls(i * 2 + 1)}">${hex2(r.lo)}</td></tr>`)
    .join('');
}