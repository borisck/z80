// Unit tests for src/ui/registers.ts — the M7 register-pane diff + markup.
// Expectations come from the M7 spec (byte-split cells; .changed on every
// moved byte, A included; .pair warn on low-byte-alone moves with AF/AF'
// exempt; nothing highlighted on the first render), not from snapshotting
// the implementation.
import { describe, it, expect } from 'vitest';
import {
  regRows, regBytes, regHighlights, renderRegistersHtml,
  type RegSource,
} from '../src/ui/registers';

/** Zeroed register source; per-test overrides. */
function src(over: Partial<RegSource> = {}): RegSource {
  return {
    a: 0, f: 0, b: 0, c: 0, d: 0, e: 0, h: 0, l: 0,
    af2: 0, bc2: 0, de2: 0, hl2: 0, ...over,
  };
}

/** Snapshot of a zeroed (or overridden) source — the prevRegs shape. */
const snap = (over: Partial<RegSource> = {}): number[] => regBytes(regRows(src(over)));

describe('regRows', () => {
  it('lists the pairs in display order: primary set, then alternate set', () => {
    expect(regRows(src()).map((r) => r.label)).toEqual(
      ['AF', 'BC', 'DE', 'HL', "AF'", "BC'", "DE'", "HL'"]);
  });

  it('splits each pair into high/low bytes', () => {
    const rows = regRows(src({ b: 0x12, c: 0x34, hl2: 0xabcd }));
    expect(rows[1]).toEqual({ label: 'BC', hi: 0x12, lo: 0x34 });
    expect(rows[7]).toEqual({ label: "HL'", hi: 0xab, lo: 0xcd });
  });

  it("masks F/F' to the flag nibble", () => {
    const rows = regRows(src({ f: 0x4f, af2: 0x12ff }));
    expect(rows[0]!.lo).toBe(0x40); // f=0x4f displays as 0x40
    expect(rows[4]).toEqual({ label: "AF'", hi: 0x12, lo: 0xf0 });
  });
});

describe('regBytes', () => {
  it('flattens the rows high-then-low in display order (16 bytes)', () => {
    // f survives the & 0xf0 mask (0x20), so every position is verifiable.
    const bytes = regBytes(regRows(src({ a: 1, f: 0x20, b: 3, c: 4, d: 5, e: 6, h: 7, l: 8 })));
    expect(bytes).toEqual([1, 0x20, 3, 4, 5, 6, 7, 8, 0, 0, 0, 0, 0, 0, 0, 0]);
  });
});

describe('regHighlights', () => {
  it('highlights nothing when prev is null (first render after a load)', () => {
    const hl = regHighlights(regRows(src({ a: 0x3e })), null);
    expect(hl.changed.size).toBe(0);
    expect(hl.warned.size).toBe(0);
  });

  it('highlights nothing when no byte moved', () => {
    const hl = regHighlights(regRows(src()), snap());
    expect(hl.changed.size).toBe(0);
    expect(hl.warned.size).toBe(0);
  });

  it('marks a changed A byte — the M7 ask — without warning', () => {
    const hl = regHighlights(regRows(src({ a: 0x3e })), snap());
    expect(hl.changed).toEqual(new Set([0]));
    expect(hl.warned.size).toBe(0);
  });

  it('marks an F-only change without warning (flag-only edit)', () => {
    const hl = regHighlights(regRows(src({ f: 0x40 })), snap());
    expect(hl.changed).toEqual(new Set([1]));
    expect(hl.warned.size).toBe(0); // AF exempt even though F moved alone
  });

  it('warns when the low byte moved alone (inc c)', () => {
    const hl = regHighlights(regRows(src({ c: 1 })), snap());
    expect(hl.changed).toEqual(new Set([3]));
    expect(hl.warned).toEqual(new Set([3]));
  });

  it('marks a high-byte-only move changed, not warned (dec b)', () => {
    const hl = regHighlights(regRows(src({ b: 1 })), snap());
    expect(hl.changed).toEqual(new Set([2]));
    expect(hl.warned.size).toBe(0);
  });

  it('marks a full-pair move on both cells without warning (ld bc,nn)', () => {
    const hl = regHighlights(regRows(src({ b: 0x12, c: 0x34 })), snap());
    expect(hl.changed).toEqual(new Set([2, 3]));
    expect(hl.warned.size).toBe(0);
  });

  it("exempts AF' from the warning (A' or F' moving alone)", () => {
    const hi = regHighlights(regRows(src({ af2: 0x3e00 })), snap());
    expect(hi.changed).toEqual(new Set([8]));
    expect(hi.warned.size).toBe(0);
    const lo = regHighlights(regRows(src({ af2: 0x0040 })), snap());
    expect(lo.changed).toEqual(new Set([9]));
    expect(lo.warned.size).toBe(0);
  });

  it("warns on an alternate low-byte-alone move (dec h')", () => {
    const hl = regHighlights(regRows(src({ hl2: 1 })), snap());
    expect(hl.changed).toEqual(new Set([15]));
    expect(hl.warned).toEqual(new Set([15]));
  });

  it('marks every moved byte and warns only low-alone pairs', () => {
    // a=1 (byte 0), c=2 (byte 3), h=3 (byte 6): only BC's low byte moved alone.
    const hl = regHighlights(regRows(src({ a: 1, c: 2, h: 3 })), snap());
    expect(hl.changed).toEqual(new Set([0, 3, 6]));
    expect(hl.warned).toEqual(new Set([3]));
  });
});

describe('renderRegistersHtml', () => {
  const noHl = { changed: new Set<number>(), warned: new Set<number>() };

  it('renders one row per pair: name cell + two byte cells', () => {
    const html = renderRegistersHtml(regRows(src()), noHl);
    const row = (label: string): string =>
      `<tr><td class="name">${label}</td><td class="val">00</td><td class="val">00</td></tr>`;
    expect(html).toEqual(
      ['AF', 'BC', 'DE', 'HL', "AF'", "BC'", "DE'", "HL'"].map(row).join(''));
  });

  it('applies .changed to moved cells', () => {
    const rows = regRows(src({ b: 0x12, c: 0x34 }));
    const html = renderRegistersHtml(rows, regHighlights(rows, snap()));
    expect(html).toContain('<td class="val changed">12</td><td class="val changed">34</td>');
  });

  it('applies .pair to a warned low cell', () => {
    const rows = regRows(src({ c: 0x34 }));
    const html = renderRegistersHtml(rows, regHighlights(rows, snap()));
    expect(html).toContain('<td class="val pair">34</td>');
  });

  it('never stacks the classes — warn wins', () => {
    const rows = regRows(src({ c: 0x34 }));
    const html = renderRegistersHtml(rows, { changed: new Set([3]), warned: new Set([3]) });
    expect(html).toContain('<td class="val pair">34</td>');
    expect(html).not.toContain('changed">34');
  });

  it('formats bytes as two-digit lowercase hex', () => {
    const rows = regRows(src({ a: 0x0a, f: 0xf0 }));
    const html = renderRegistersHtml(rows, noHl);
    expect(html).toContain('<td class="val">0a</td><td class="val">f0</td>');
  });
});