// Pure misc-footer logic (M9) — no DOM, unit-testable (test/misc.test.ts);
// main.ts keeps the DOM wiring. Replaces the old dim one-line text with a
// labelled value grid: SP | PC on row one, T | halted on row two, then a
// dim I/R/IM footer. The PC value carries --good green — the memory pane's
// PC highlight language (.mrow.pc .addr, .cur).

/** The misc state the footer renders — the Z80 class satisfies it. */
export interface MiscSource {
  i: number; r: number; im: number;
  sp: number; pc: number;
  halted: boolean;
}

const hex2 = (v: number): string => (v & 0xff).toString(16).padStart(2, '0');
const hex4 = (v: number): string => (v & 0xffff).toString(16).padStart(4, '0');

/** The #misc markup: four labelled value pairs (SP, PC, T, halted) as grid
 *  cells, then the dim I/R/IM footer spanning the grid. Values are
 *  machine-generated — no user-derived text lands here. */
export function renderMiscHtml(s: MiscSource, tStates: number): string {
  const pair = (lab: string, val: string, cls = ''): string =>
    `<span class="pair"><span class="lab">${lab}</span>` +
    `<span class="val${cls === '' ? '' : ' ' + cls}">${val}</span></span>`;
  return pair('SP', hex4(s.sp)) + pair('PC', hex4(s.pc), 'pc') +
    pair('T', String(tStates)) + pair('halted', s.halted ? 'yes' : 'no') +
    `<span class="foot">I ${hex2(s.i)} · R ${hex2(s.r)} · IM ${s.im}</span>`;
}