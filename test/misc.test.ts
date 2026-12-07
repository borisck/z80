// Unit tests for src/ui/misc.ts — the M9 misc-footer markup. Expectations
// come from the M9 design (SP/PC/T/halted as labelled pairs in a grid, the
// PC value carrying the highlight class, decimal T, dim I/R/IM footer), not
// from snapshotting the implementation.
import { describe, it, expect } from 'vitest';
import { renderMiscHtml, type MiscSource } from '../src/ui/misc';

/** A misc source with fixed fields; per-test overrides. */
function src(over: Partial<MiscSource> = {}): MiscSource {
  return { i: 0, r: 0, im: 0, sp: 0x8000, pc: 0x8000, halted: false, ...over };
}

describe('renderMiscHtml', () => {
  it('renders the four labelled pairs in order, plus the footer', () => {
    expect(renderMiscHtml(src(), 0)).toEqual(
      '<span class="pair"><span class="lab">SP</span><span class="val">8000</span></span>' +
      '<span class="pair"><span class="lab">PC</span><span class="val pc">8000</span></span>' +
      '<span class="pair"><span class="lab">T</span><span class="val">0</span></span>' +
      '<span class="pair"><span class="lab">halted</span><span class="val">no</span></span>' +
      '<span class="foot">I 00 · R 00 · IM 0</span>');
  });

  it('formats SP/PC as four-digit lowercase hex', () => {
    const html = renderMiscHtml(src({ sp: 0x00ff, pc: 0x1234 }), 0);
    expect(html).toContain('<span class="val">00ff</span>');
    expect(html).toContain('<span class="val pc">1234</span>');
  });

  it('gives only the PC value the pc highlight class', () => {
    const html = renderMiscHtml(src({ sp: 0x1234, pc: 0x5678 }), 0);
    expect(html).toContain('<span class="lab">PC</span><span class="val pc">5678</span>');
    expect(html).toContain('<span class="lab">SP</span><span class="val">1234</span>');
  });

  it('renders T as a decimal counter, not hex', () => {
    expect(renderMiscHtml(src(), 255)).toContain('<span class="val">255</span>');
    expect(renderMiscHtml(src(), 100000)).toContain('>100000</span>');
  });

  it('renders halted as yes/no', () => {
    expect(renderMiscHtml(src({ halted: true }), 0)).toContain('<span class="val">yes</span>');
    expect(renderMiscHtml(src({ halted: false }), 0)).toContain('<span class="val">no</span>');
  });

  it('renders the I/R/IM footer with masked two-digit hex', () => {
    const html = renderMiscHtml(src({ i: 0x0a, r: 0xff, im: 2 }), 0);
    expect(html).toContain('<span class="foot">I 0a · R ff · IM 2</span>');
  });
});