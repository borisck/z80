// Unit tests for src/asm/assembler.ts — golden encodings, label/expression
// semantics, directives and error reporting. Tokenizer-only concerns live in
// tokens.test.ts; structural opcode-table invariants in opcode-table.test.ts.
import { describe, it, expect } from 'vitest';
import { assemble, DEFAULT_ORIGIN, type AssembleResult } from '../src/asm/assembler';

/** Assemble at origin 0 and require a clean run; returns the byte list. */
function enc(source: string): number[] {
  const r = assemble(source, { origin: 0 });
  expect(r.errors, `unexpected errors for ${JSON.stringify(source)}`).toEqual([]);
  return r.bytes;
}

/** Assemble at origin 0, expecting failure; returns the result for assertions. */
function fail(source: string): AssembleResult {
  const r = assemble(source, { origin: 0 });
  expect(r.errors.length, `expected errors for ${JSON.stringify(source)}`).toBeGreaterThan(0);
  return r;
}

const messages = (r: AssembleResult): string[] => r.errors.map((e) => e.message);

describe('assembler — result shape', () => {
  it('defaults to origin 0x8000 when no ORG and no option', () => {
    const r = assemble('nop');
    expect(r.origin).toBe(DEFAULT_ORIGIN);
    expect(DEFAULT_ORIGIN).toBe(0x8000);
    expect(r.bytes).toEqual([0x00]);
    expect(r.errors).toEqual([]);
    expect(r.labels.size).toBe(0);
  });

  it('honours the origin option', () => {
    const r = assemble('nop', { origin: 0x4000 });
    expect(r.origin).toBe(0x4000);
    expect(r.bytes).toEqual([0x00]);
  });

  it('ignores comments', () => {
    expect(enc('nop ; hello\nret ; world')).toEqual([0x00, 0xc9]);
  });
});

describe('assembler — golden encodings (main table)', () => {
  const cases: Array<[string, number[]]> = [
    // no-operand group
    ['nop', [0x00]], ['halt', [0x76]], ['di', [0xf3]], ['ei', [0xfb]], ['exx', [0xd9]],
    ['rlca', [0x07]], ['rrca', [0x0f]], ['rla', [0x17]], ['rra', [0x1f]],
    ['daa', [0x27]], ['cpl', [0x2f]], ['scf', [0x37]], ['ccf', [0x3f]],
    // exchanges
    ['ex de,hl', [0xeb]], ["ex af,af'", [0x08]],
    ['ex (sp),hl', [0xe3]],
    // 8-bit loads
    ['ld a,5', [0x3e, 0x05]], ['ld b,a', [0x47]], ['ld (hl),5', [0x36, 0x05]],
    ['ld (hl),a', [0x77]], ['ld a,(hl)', [0x7e]],
    ['ld (bc),a', [0x02]], ['ld a,(bc)', [0x0a]],
    ['ld (de),a', [0x12]], ['ld a,(de)', [0x1a]],
    ['ld (0x1234),a', [0x32, 0x34, 0x12]], ['ld a,(0x1234)', [0x3a, 0x34, 0x12]],
    // 16-bit loads
    ['ld bc,1', [0x01, 0x01, 0x00]], ['ld hl,0x1234', [0x21, 0x34, 0x12]],
    ['ld (0x1234),hl', [0x22, 0x34, 0x12]], ['ld hl,(0x1234)', [0x2a, 0x34, 0x12]],
    // jumps and calls
    ['jp 0x1234', [0xc3, 0x34, 0x12]], ['jp z,0x1234', [0xca, 0x34, 0x12]],
    ['jp nz,0', [0xc2, 0x00, 0x00]], ['jp c,0', [0xda, 0x00, 0x00]],
    ['jp pe,0', [0xea, 0x00, 0x00]], ['jp m,0', [0xfa, 0x00, 0x00]],
    ['ret', [0xc9]], ['ret z', [0xc8]], ['ret po', [0xe0]], ['ret m', [0xf8]],
    ['call 0x1234', [0xcd, 0x34, 0x12]], ['call z,0x1234', [0xcc, 0x34, 0x12]],
    // stack
    ['push bc', [0xc5]], ['push de', [0xd5]], ['push hl', [0xe5]], ['push af', [0xf5]],
    ['pop bc', [0xc1]], ['pop de', [0xd1]], ['pop hl', [0xe1]], ['pop af', [0xf1]],
    // restarts and ports
    ['rst 0', [0xc7]], ['rst 8', [0xcf]], ['rst 0x10', [0xd7]], ['rst 0x38', [0xff]],
    ['out (0x34),a', [0xd3, 0x34]], ['in a,(0x34)', [0xdb, 0x34]],
    // inc/dec
    ['inc b', [0x04]], ['dec b', [0x05]], ['inc (hl)', [0x34]], ['dec (hl)', [0x35]],
    ['inc bc', [0x03]], ['inc hl', [0x23]], ['dec de', [0x1b]],
    // ALU
    ['add a,b', [0x80]], ['adc a,b', [0x88]], ['sub c', [0x91]], ['sbc a,d', [0x9a]],
    ['and e', [0xa3]], ['xor a', [0xaf]], ['or h', [0xb4]], ['cp l', [0xbd]],
    ['add hl,bc', [0x09]],
  ];
  for (const [src, bytes] of cases) {
    it(`${src} → ${bytes.map((b) => b.toString(16).padStart(2, '0')).join(' ')}`, () => {
      expect(enc(src)).toEqual(bytes);
    });
  }
});

describe('assembler — golden encodings (CB table)', () => {
  const cases: Array<[string, number[]]> = [
    ['rlc b', [0xcb, 0x00]], ['rlc a', [0xcb, 0x07]], ['rrc c', [0xcb, 0x09]],
    ['rl d', [0xcb, 0x12]], ['rr e', [0xcb, 0x1b]], ['sla h', [0xcb, 0x24]],
    ['sra l', [0xcb, 0x2d]], ['sll (hl)', [0xcb, 0x36]], ['srl a', [0xcb, 0x3f]],
    ['bit 7,a', [0xcb, 0x7f]], ['set 0,b', [0xcb, 0xc0]], ['res 3,(hl)', [0xcb, 0x9e]],
    // DD CB d op: displacement byte comes BEFORE the op byte
    ['bit 0,(ix+2)', [0xdd, 0xcb, 0x02, 0x46]],
    ['set 7,(iy+4)', [0xfd, 0xcb, 0x04, 0xfe]],
  ];
  for (const [src, bytes] of cases) {
    it(`${src} → ${bytes.map((b) => b.toString(16).padStart(2, '0')).join(' ')}`, () => {
      expect(enc(src)).toEqual(bytes);
    });
  }
});

describe('assembler — golden encodings (ED table)', () => {
  const cases: Array<[string, number[]]> = [
    ['im 0', [0xed, 0x46]], ['im 1', [0xed, 0x56]], ['im 2', [0xed, 0x5e]],
    ['neg', [0xed, 0x44]], ['retn', [0xed, 0x45]], ['reti', [0xed, 0x4d]],
    ['ld i,a', [0xed, 0x47]], ['ld r,a', [0xed, 0x4f]],
    ['ld a,i', [0xed, 0x57]], ['ld a,r', [0xed, 0x5f]],
    ['rld', [0xed, 0x67]], ['rrd', [0xed, 0x6f]],
    ['in b,(c)', [0xed, 0x40]], ['out (c),b', [0xed, 0x41]], ['out (c),a', [0xed, 0x79]],
    ['adc hl,bc', [0xed, 0x4a]], ['adc hl,de', [0xed, 0x5a]],
    ['sbc hl,hl', [0xed, 0x62]], ['sbc hl,sp', [0xed, 0x72]],
    ['ld (0x1234),bc', [0xed, 0x43, 0x34, 0x12]], ['ld bc,(0x1234)', [0xed, 0x4b, 0x34, 0x12]],
    ['ld (0x1234),de', [0xed, 0x53, 0x34, 0x12]], ['ld de,(0x1234)', [0xed, 0x5b, 0x34, 0x12]],
    ['ldi', [0xed, 0xa0]], ['ldd', [0xed, 0xa8]], ['ldir', [0xed, 0xb0]], ['lddr', [0xed, 0xb8]],
    ['cpi', [0xed, 0xa1]], ['cpd', [0xed, 0xa9]], ['cpir', [0xed, 0xb1]], ['cpdr', [0xed, 0xb9]],
    ['ini', [0xed, 0xa2]], ['ind', [0xed, 0xaa]], ['inir', [0xed, 0xb2]], ['indr', [0xed, 0xba]],
    ['outi', [0xed, 0xa3]], ['outd', [0xed, 0xab]], ['otir', [0xed, 0xb3]], ['otdr', [0xed, 0xbb]],
  ];
  for (const [src, bytes] of cases) {
    it(`${src} → ${bytes.map((b) => b.toString(16).padStart(2, '0')).join(' ')}`, () => {
      expect(enc(src)).toEqual(bytes);
    });
  }
});

describe('assembler — golden encodings (DD/FD indexed forms)', () => {
  const cases: Array<[string, number[]]> = [
    // 16-bit register forms (the post-test-fix additions: DD/FD 21/22/2a)
    ['ld ix,0x1234', [0xdd, 0x21, 0x34, 0x12]], ['ld iy,0x1234', [0xfd, 0x21, 0x34, 0x12]],
    ['ld (0x1234),ix', [0xdd, 0x22, 0x34, 0x12]], ['ld (0x1234),iy', [0xfd, 0x22, 0x34, 0x12]],
    ['ld ix,(0x1234)', [0xdd, 0x2a, 0x34, 0x12]], ['ld iy,(0x1234)', [0xfd, 0x2a, 0x34, 0x12]],
    ['add ix,bc', [0xdd, 0x09]], ['add iy,de', [0xfd, 0x19]],
    ['add ix,ix', [0xdd, 0x29]], ['inc ix', [0xdd, 0x23]], ['dec iy', [0xfd, 0x2b]],
    ['push ix', [0xdd, 0xe5]], ['pop iy', [0xfd, 0xe1]],
    ['ld sp,ix', [0xdd, 0xf9]], ['ld sp,iy', [0xfd, 0xf9]], ['ex (sp),ix', [0xdd, 0xe3]],
    ['jp (ix)', [0xdd, 0xe9]], ['jp (iy)', [0xfd, 0xe9]],
    ['jp ix', [0xdd, 0xe9]], ['jp iy', [0xfd, 0xe9]],
    // (IX+d)/(IY+d) memory forms
    ['ld a,(ix+5)', [0xdd, 0x7e, 0x05]], ['ld (iy-2),a', [0xfd, 0x77, 0xfe]],
    ['ld a,(ix-10)', [0xdd, 0x7e, 0xf6]], ['ld (ix+1),5', [0xdd, 0x36, 0x01, 0x05]],
    ['add a,(iy+2)', [0xfd, 0x86, 0x02]], ['inc (ix+3)', [0xdd, 0x34, 0x03]],
    ['dec (iy-1)', [0xfd, 0x35, 0xff]],
    // displacement from an expression
    ['ld a,(ix+2*3)', [0xdd, 0x7e, 0x06]],
  ];
  for (const [src, bytes] of cases) {
    it(`${src} → ${bytes.map((b) => b.toString(16).padStart(2, '0')).join(' ')}`, () => {
      expect(enc(src)).toEqual(bytes);
    });
  }
});

describe('assembler — JR / DJNZ displacements', () => {
  it('forward JR: rel from the next instruction', () => {
    // jr at 0x00 (2 bytes), nop at 0x02, skip at 0x03 → rel = +1
    expect(enc('jr skip\nnop\nskip: nop')).toEqual([0x18, 0x01, 0x00, 0x00]);
  });

  it('JR to the very next instruction → rel 0', () => {
    expect(enc('jr skip\nskip: nop')).toEqual([0x18, 0x00, 0x00]);
  });

  it('conditional JR keeps its condition opcode', () => {
    expect(enc('jr z,skip\nskip: nop')).toEqual([0x28, 0x00, 0x00]);
    expect(enc('jr nc,skip\nskip: nop')).toEqual([0x30, 0x00, 0x00]);
    expect(enc('jr c,skip\nskip: nop')).toEqual([0x38, 0x00, 0x00]);
  });

  it('backward DJNZ loop', () => {
    // ld b,2 at 0x00-0x01, loop at 0x02, djnz at 0x02-0x03, next at 0x04
    // → rel = 0x02 - 0x04 = -2 = 0xfe
    expect(enc('ld b,2\nloop: djnz loop')).toEqual([0x06, 0x02, 0x10, 0xfe]);
  });

  it('backward JR to its own label', () => {
    expect(enc('nop\nskip: jr skip')).toEqual([0x00, 0x18, 0xfe]);
  });

  it('target beyond +127 is reported against the next-instruction address', () => {
    const r = fail('jr far\n DS 200\nfar: nop');
    expect(messages(r)).toContain('jump target out of range (-128..+127 from 0x2)');
  });

  it('JR rejects parity conditions', () => {
    const r = fail('jr pe,0');
    expect(messages(r)).toContain('JR has no parity conditions');
  });
});

describe('assembler — labels and forward references', () => {
  it('forward reference: JP to a later label', () => {
    const r = assemble('jp target\ntarget: nop', { origin: 0 });
    expect(r.errors).toEqual([]);
    expect(r.bytes).toEqual([0xc3, 0x03, 0x00, 0x00]); // JP is 3 bytes; target lands at 0x03
    expect(r.labels.get('target')).toBe(3);
  });

  it('backward reference works the same', () => {
    const r = assemble('target: nop\njp target', { origin: 0 });
    expect(r.bytes).toEqual([0x00, 0xc3, 0x00, 0x00]);
    expect(r.labels.get('target')).toBe(0);
  });

  it('label arithmetic: jp target+2', () => {
    const r = assemble('jp target+2\ntarget: nop', { origin: 0 });
    expect(r.bytes).toEqual([0xc3, 0x05, 0x00, 0x00]); // target = 0x03, +2 = 0x05
  });

  it('several labels on one line share the address', () => {
    const r = assemble('a: b: nop', { origin: 0 });
    expect(r.labels.get('a')).toBe(0);
    expect(r.labels.get('b')).toBe(0);
    expect(r.bytes).toEqual([0x00]);
  });

  it('a label-only line defines the symbol and emits nothing', () => {
    const r = assemble('start:\nnop', { origin: 0 });
    expect(r.labels.get('start')).toBe(0);
    expect(r.bytes).toEqual([0x00]);
  });

  it('labels are case-sensitive', () => {
    const ok = assemble('Target: nop\njp Target', { origin: 0 });
    expect(ok.errors).toEqual([]);
    const bad = assemble('Target: nop\njp target', { origin: 0 });
    expect(messages(bad)).toContain("undefined label 'target'");
  });

  it('a broken line still defines its labels', () => {
    // '5' is not an instruction/directive — the statement breaks, but the
    // label prefix was already collected.
    const r = assemble('x: 5', { origin: 0 });
    expect(messages(r)).toContain("expected an instruction or directive, got '5'");
    expect(r.labels.get('x')).toBe(0);
    expect(r.bytes).toEqual([]);
  });
});

describe('assembler — expressions', () => {
  it('precedence: * before +, parens override', () => {
    expect(enc('ld a,2+3*4')).toEqual([0x3e, 0x0e]);
    expect(enc('ld a,(2+3)*4')).toEqual([0x3e, 0x14]);
  });

  it('unary minus and division', () => {
    expect(enc('ld a,10/2')).toEqual([0x3e, 0x05]);
    // Unary minus is valid in expressions (see (IX+d) displacements above)
    // but a negative *byte* immediate is rejected by the range check —
    // covered in the error-reporting suite.
    expect(enc('ld a,(ix-1)')).toEqual([0xdd, 0x7e, 0xff]);
  });

  it('division by zero is reported', () => {
    expect(messages(fail('ld a,1/0'))).toContain('division by zero');
  });

  it('hex, binary and decimal literals', () => {
    expect(enc('ld a,0x0f')).toEqual([0x3e, 0x0f]);
    expect(enc('ld a,0b1010')).toEqual([0x3e, 0x0a]);
    expect(enc('ld a,15')).toEqual([0x3e, 0x0f]);
  });
});

describe('assembler — directives', () => {
  it('DB emits one byte per constant, expressions included', () => {
    expect(enc('db 1,2,3')).toEqual([0x01, 0x02, 0x03]);
    expect(enc('db 0xff, 1+1')).toEqual([0xff, 0x02]);
  });

  it('DW is little-endian 16-bit', () => {
    expect(enc('dw 0x1234,0x5678')).toEqual([0x34, 0x12, 0x78, 0x56]);
  });

  it('DL is little-endian 32-bit', () => {
    expect(enc('dl 0x12345678')).toEqual([0x78, 0x56, 0x34, 0x12]);
  });

  it('data directives accept forward label references (pass 2 fills them)', () => {
    const r = assemble('dw tgt\ntgt EQU 0x1234', { origin: 0 });
    expect(r.errors).toEqual([]);
    expect(r.bytes).toEqual([0x34, 0x12]);
  });

  it('DS reserves zeros, or count × fill byte', () => {
    expect(enc('ds 4')).toEqual([0x00, 0x00, 0x00, 0x00]);
    expect(enc('ds 3,0xff')).toEqual([0xff, 0xff, 0xff]);
    expect(enc('ds 0')).toEqual([]);
    expect(enc('ds 1+1')).toEqual([0x00, 0x00]); // expression count
  });

  it('DS count may come from an EQU', () => {
    const r = assemble('n EQU 2\nds n', { origin: 0 });
    expect(r.errors).toEqual([]);
    expect(r.bytes).toEqual([0x00, 0x00]);
    expect(r.labels.get('n')).toBe(2);
  });

  it('EQU binds a value, not an address', () => {
    const r = assemble('base EQU 0x40\njp base', { origin: 0 });
    expect(r.errors).toEqual([]);
    expect(r.bytes).toEqual([0xc3, 0x40, 0x00]);
    expect(r.labels.get('base')).toBe(0x40);
  });

  it('EQU accepts expressions over earlier symbols', () => {
    // NB: single-letter names collide with registers ('a' tokenizes as a
    // register, not an identifier) — use real symbol names.
    const r = assemble('base EQU 3\ndoubled EQU base*2+1\ndb doubled', { origin: 0 });
    expect(r.errors).toEqual([]);
    expect(r.bytes).toEqual([0x07]);
  });

  it('ORG forward gap is zero-filled', () => {
    const r = assemble('org 0x10\nnop', { origin: 0 });
    expect(r.errors).toEqual([]);
    expect(r.bytes.length).toBe(0x11);
    expect(r.bytes[0x10]).toBe(0x00);
    expect(r.origin).toBe(0);
  });

  it('ORG takes a previously defined label', () => {
    const r = assemble('base EQU 0x20\norg base\nnop', { origin: 0 });
    expect(r.errors).toEqual([]);
    expect(r.bytes.length).toBe(0x21);
    expect(r.bytes[0x20]).toBe(0x00);
  });

  it('a program lays out contiguously across directives', () => {
    const r = assemble('org 0\nstart: db 0xaa\n ds 1\nloop: djnz loop', { origin: 0 });
    expect(r.errors).toEqual([]);
    expect(r.bytes).toEqual([0xaa, 0x00, 0x10, 0xfe]);
    expect(r.labels.get('start')).toBe(0);
    expect(r.labels.get('loop')).toBe(2);
  });
});

describe('assembler — error reporting', () => {
  it('unknown instruction (message uses the uppercased keyword)', () => {
    expect(messages(fail('foobar'))).toContain("unknown instruction 'FOOBAR'");
  });

  it('operand count mismatch', () => {
    expect(messages(fail('ld a'))).toContain('LD expects 2 operands, got 1');
    expect(messages(fail('nop 5'))).toContain('NOP expects 0 operands, got 1');
  });

  it('structural errors are deduped across the two passes', () => {
    expect(fail('ld a').errors.length).toBe(1);
  });

  it('a failed statement leaves a zero hole of its pass-1 length', () => {
    const r = fail('ld a,256\nnop');
    expect(messages(r)).toContain('value 256 out of range for a byte');
    expect(r.bytes).toEqual([0x00, 0x00, 0x00]); // imm8 masked in pass 1, hole in pass 2
  });

  it('range checks: byte, word, long, signed displacement', () => {
    expect(messages(fail('ld a,-200'))).toContain('value -200 out of range for a byte');
    expect(messages(fail('ld a,-1'))).toContain('value -1 out of range for a byte');
    expect(messages(fail('ld hl,0x12345'))).toContain('value 74565 out of range for a word');
    expect(messages(fail('dl 4294967296'))).toContain('value 4294967296 out of range for a long');
    expect(messages(fail('ld a,(ix+200)'))).toContain('displacement 200 out of range for (IX+d)');
  });

  it('undefined label in a strict position', () => {
    expect(messages(fail('jp nowhere'))).toContain("undefined label 'nowhere'");
  });

  it('duplicate label', () => {
    expect(messages(fail('x: nop\nx: nop'))).toContain("duplicate label 'x'");
  });

  it('unexpected character', () => {
    const r = fail('nop\nld a =');
    const err = r.errors.find((e) => e.message.startsWith('unexpected character'));
    expect(err).toBeDefined();
    expect(err!.message).toBe("unexpected character '='");
    expect(err!.line).toBe(2);
    expect(err!.col).toBe(6);
  });

  it('directive misuse', () => {
    expect(messages(fail('org'))).toContain('ORG takes one address expression');
    expect(messages(fail('org 0x10\norg 0x08'))).toContain('ORG may not move backward');
    expect(messages(fail('ds'))).toContain('DS takes a count and an optional fill byte');
    expect(messages(fail('ds -1'))).toContain('DS count must not be negative');
    expect(messages(fail('db'))).toContain('DB needs at least one constant');
    expect(messages(fail('foo EQU'))).toContain('EQU expects an expression');
  });

  it('operand-shape errors', () => {
    expect(messages(fail('im 3'))).toContain('IM takes 0, 1 or 2');
    expect(messages(fail('rst 0x40'))).toContain('RST target must be 0x00..0x38');
    expect(messages(fail('push sp'))).toContain('PUSH/POP take BC, DE, HL, AF, IX or IY');
    expect(messages(fail('ld (hl),ix'))).toContain('LD (HL),… needs a register or byte source');
  });
});

describe('assembler — case handling', () => {
  it('keywords and registers are case-insensitive', () => {
    expect(enc('LD A, 5')).toEqual([0x3e, 0x05]);
    expect(enc('PUSH BC')).toEqual([0xc5]);
    expect(enc('Db 1')).toEqual([0x01]);
    expect(enc('Jp Z,0x1234')).toEqual([0xca, 0x34, 0x12]);
    expect(enc('Ld A,(Ix+5)')).toEqual([0xdd, 0x7e, 0x05]);
  });

  it('label case is preserved in the symbol table', () => {
    const r = assemble('MyLabel: nop', { origin: 0 });
    expect(r.labels.has('MyLabel')).toBe(true);
    expect(r.labels.has('mylabel')).toBe(false);
  });
});

// M8 substep A: the line map the source-pane highlight (M8 substep B) maps
// PCs onto. Expectations come from the directive semantics — which statements
// own bytes and where pass 1 lays them out — not from the implementation.
describe('assembler — line map (M8)', () => {
  /** Assemble at origin 0 and require a clean run; returns the result. */
  function ok(source: string): AssembleResult {
    const r = assemble(source, { origin: 0 });
    expect(r.errors, `unexpected errors for ${JSON.stringify(source)}`).toEqual([]);
    return r;
  }

  /** Map entries sorted by address, for stable whole-map assertions. */
  const sorted = (m: Map<number, number>): Array<[number, number]> =>
    [...m.entries()].sort((a, b) => a[0] - b[0]);

  it('keys are absolute addresses honouring the origin', () => {
    const r = assemble('nop'); // default origin 0x8000
    expect(sorted(r.lineMap)).toEqual([[DEFAULT_ORIGIN, 1]]);
  });

  it('every byte-owning statement maps to its own line', () => {
    const r = ok([
      '; comment',             // 1 — comments own nothing
      'start:',                // 2 — label-only line
      '        nop',           // 3 — 1 byte  at 0
      'msg:    db 1, 2',       // 4 — 2 bytes at 1
      '        dw 0x1234',     // 5 — 2 bytes at 3
      '        dl 0x12345678', // 6 — 4 bytes at 5
      'n EQU 2',               // 7 — EQU owns no bytes
      '        ds n',          // 8 — 2 bytes at 9
      '        halt',          // 9 — 1 byte  at 11
    ].join('\n'));
    expect(sorted(r.lineMap)).toEqual([[0, 3], [1, 4], [3, 5], [5, 6], [9, 8], [11, 9]]);
  });

  it('gives no key to zero-length statements (ORG, label-only, DS 0)', () => {
    const r = ok([
      '        org 0x10',   // 1 — ORG owns no bytes
      'start:',             // 2 — label-only line
      '        nop',        // 3 — 1 byte at 0x10
      '        ds 0',       // 4 — zero-length DS owns nothing
      '        halt',       // 5 — 1 byte at 0x11
    ].join('\n'));
    expect(sorted(r.lineMap)).toEqual([[0x10, 3], [0x11, 5]]);
  });

  it('an ORG gap produces no keys inside the gap', () => {
    const r = ok([
      '        org 0',     // 1
      '        nop',       // 2 — at 0
      '        org 0x20',  // 3 — gap 1..0x1f
      '        halt',      // 4 — at 0x20
    ].join('\n'));
    expect(sorted(r.lineMap)).toEqual([[0, 2], [0x20, 4]]);
    expect(r.lineMap.has(0x10)).toBe(false); // nothing inside the gap
  });

  it('forward references do not shift the map', () => {
    const r = ok([
      '        jp target',  // 1 — 3 bytes at 0
      'target: nop',        // 2 — at 3
    ].join('\n'));
    expect(sorted(r.lineMap)).toEqual([[0, 1], [3, 2]]);
    expect(r.labels.get('target')).toBe(3);
  });

  it('error programs still return a partial, consistent map', () => {
    // Unencodable statement: no bytes, no key; the next statement takes its
    // address (pass 1 never advanced pc past the failure).
    const r1 = fail('foobar\nnop');
    expect(sorted(r1.lineMap)).toEqual([[0, 2]]);
    // Pass-1-length hole: the failed statement keeps its pass-1 length, so it
    // still owns (zero-filled) bytes and keeps its key.
    const r2 = fail('ld a,256\nnop');
    expect(sorted(r2.lineMap)).toEqual([[0, 1], [2, 2]]);
    // A broken line owns nothing at all.
    expect(sorted(fail('x: 5').lineMap)).toEqual([]);
  });

  it('keys are unique — one entry per byte-owning statement', () => {
    // Two data statements and an instruction never collapse: the map size is
    // the number of byte-owning statements, not the number of addresses.
    const r = ok('db 1,2\ndb 3\ndw 4');
    expect(r.lineMap.size).toBe(3);
    expect(sorted(r.lineMap)).toEqual([[0, 1], [2, 2], [3, 3]]);
  });
});