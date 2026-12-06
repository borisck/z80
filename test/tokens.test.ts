// Unit tests for src/asm/tokens.ts — the lexical layer only. Semantic checks
// (statement grouping, label resolution, encoding) live in assembler.test.ts.
import { describe, it, expect } from 'vitest';
import {
  tokenize, isRegister, isDirective, isMnemonic,
  REGISTERS, DIRECTIVES, MNEMONICS, type Token,
} from '../src/asm/tokens';

/** Map tokens to `kind:text` for structural assertions. */
function kinds(source: string): string[] {
  return tokenize(source).map((t) => `${t.kind}:${t.text}`);
}

describe('tokenizer — vocabulary classification', () => {
  it('registers are case-insensitive, including alternates and index regs', () => {
    expect(kinds('ld a, bc')).toEqual(['mnemonic:ld', 'register:a', 'punct:,', 'register:bc']);
    expect(kinds("de' hl'")).toEqual(["register:de'", "register:hl'"]);
    expect(kinds('ld a, sp')).toContain('register:sp');
    // A' is not a register: the apostrophe breaks out as an error token
    expect(kinds("a'")).toEqual(['register:a', "error:'"]);
  });

  it('directives and mnemonics are keywords, case-insensitively', () => {
    expect(kinds('org 0x8000')).toEqual(['directive:org', 'number:0x8000']);
    expect(kinds('Db 1')).toEqual(['directive:Db', 'number:1']);
    expect(kinds('PUSH BC')).toEqual(['mnemonic:PUSH', 'register:BC']);
    expect(kinds('jr nz, loop')).toEqual(['mnemonic:jr', 'identifier:nz', 'punct:,', 'identifier:loop']);
  });

  it('words outside the vocabulary stay identifiers (the assembler fallback)', () => {
    // DAA/SCF/RLCA are absent from MNEMONICS — they must classify as
    // 'identifier' and only the assembler's fallback path accepts them.
    expect(kinds('daa')[0]).toBe('identifier:daa');
    expect(kinds('scf')[0]).toBe('identifier:scf');
    expect(kinds('rlca')[0]).toBe('identifier:rlca');
    expect(kinds('mylabel')[0]).toBe('identifier:mylabel');
  });

  it('the lookup helpers agree with the sets and ignore case', () => {
    expect(isRegister('a')).toBe(true);
    expect(isRegister('HL\'')).toBe(true);
    expect(isRegister('x')).toBe(false);
    expect(isDirective('equ')).toBe(true);
    expect(isDirective('db')).toBe(true);
    expect(isDirective('dl')).toBe(true); // DL is a directive per PLAN.md
    expect(isMnemonic('ldi')).toBe(true);
    expect(isMnemonic('ldaa')).toBe(false);
    expect(REGISTERS.has('AF')).toBe(true);
    expect(DIRECTIVES.size).toBe(6); // ORG DB DW DL DS EQU
    expect(MNEMONICS.has('SLL')).toBe(true); // undocumented CB 6
  });
});

describe('tokenizer — labels', () => {
  it('identifier + ":" is a label; the colon is still emitted', () => {
    expect(kinds('loop: djnz loop')).toEqual([
      'label:loop', 'punct::', 'mnemonic:djnz', 'identifier:loop',
    ]);
  });

  it('spaces/tabs between the identifier and ":" still make a label', () => {
    expect(kinds('loop\t: nop')[0]).toBe('label:loop');
    expect(kinds('skip : nop')[0]).toBe('label:skip');
  });

  it('a label may reuse a mnemonic or register word', () => {
    // The label check runs before the register/mnemonic checks.
    expect(kinds('ld: nop')[0]).toBe('label:ld');
    expect(kinds('a: nop')[0]).toBe('label:a');
  });

  it('an identifier without ":" is not a label', () => {
    expect(kinds('ld b, c')).toEqual(['mnemonic:ld', 'register:b', 'punct:,', 'register:c']);
  });
});

describe('tokenizer — numeric literals', () => {
  it('decimal, 0x hex and 0b binary carry their value', () => {
    const toks = tokenize('42 0x1f 0X1F 0b1010 0');
    expect(toks.map((t) => t.value)).toEqual([42, 0x1f, 0x1f, 0b1010, 0]);
    expect(toks.every((t) => t.kind === 'number')).toBe(true);
  });

  it('0x / 0b without digits become error tokens', () => {
    const toks = tokenize('0x 0b');
    expect(toks.map((t) => t.kind)).toEqual(['error', 'error']);
    expect(toks.map((t) => t.text)).toEqual(['0x', '0b']);
    expect(toks[0]!.value).toBeUndefined();
  });

  it('a number followed by an identifier char splits cleanly', () => {
    // 1F parses as decimal 1, then register F (hex prefixes only via 0x)
    expect(kinds('1F')).toEqual(['number:1', 'register:F']);
    expect(kinds('1Z')).toEqual(['number:1', 'identifier:Z']);
  });
});

describe('tokenizer — comments and whitespace', () => {
  it('comments run from ";" to end of line and are dropped', () => {
    expect(kinds('; comment\nnop ; trailing')).toEqual(['mnemonic:nop']);
  });

  it('comments do not swallow the rest of the file across lines', () => {
    expect(kinds('; a\n; b\nret')).toEqual(['mnemonic:ret']);
  });

  it('tabs, CR and blank lines only affect position', () => {
    const toks = tokenize('\tnop\r\n\tret');
    expect(toks.map((t) => t.text)).toEqual(['nop', 'ret']);
    expect(toks[0]).toMatchObject({ line: 1 });
    expect(toks[1]).toMatchObject({ line: 2, col: 2 });
  });

  it('CRLF line breaks increment the line counter', () => {
    const toks = tokenize('ld a,1\r\nld b,2');
    expect(toks[0]!.line).toBe(1);
    expect(toks.find((t) => t.text === 'b')!.line).toBe(2);
  });
});

describe('tokenizer — positions', () => {
  it('line and col are 1-based', () => {
    const toks = tokenize('  ld   a, 5');
    expect(toks[0]).toMatchObject({ text: 'ld', line: 1, col: 3 });
    expect(toks[1]).toMatchObject({ text: 'a', line: 1, col: 8 });
    expect(toks[2]).toMatchObject({ text: ',', line: 1, col: 9 });
  });

  it('col resets per line and tracks tabs literally', () => {
    const toks = tokenize('nop\n\tret');
    expect(toks[1]).toMatchObject({ text: 'ret', line: 2, col: 2 });
  });
});

describe('tokenizer — punctuation and errors', () => {
  it('every PUNCT character is a punct token', () => {
    expect(kinds(',:()+-*')).toEqual([
      'punct:,', 'punct::', 'punct:(', 'punct:)', 'punct:+', 'punct:-', 'punct:*',
    ]);
  });

  it('unknown characters become single error tokens, never throws', () => {
    const toks = tokenize('ld a = "x"');
    expect(toks.filter((t) => t.kind === 'error').map((t) => t.text)).toEqual(['=', '"', '"']);
    expect(toks[0]!.kind).toBe('mnemonic');
  });

  it('empty and whitespace-only input yields no tokens', () => {
    expect(tokenize('')).toEqual([]);
    expect(tokenize('   \n\t \n')).toEqual([]);
  });
});