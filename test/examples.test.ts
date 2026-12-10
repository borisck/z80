// M6 — the built-in example library (src/examples.ts). Every example must
// assemble cleanly and behave as its header comment promises: these tests run
// each one through the real engine (assemble → load → step to halt), so a
// broken example fails the suite instead of shipping to the dropdown.

import { describe, it, expect } from 'vitest';
import { EXAMPLES, CONSOLE_PORT } from '../src/examples';
import { assemble } from '../src/asm/assembler';
import type { AssembleResult } from '../src/asm/assembler';
import { PortedZ80 } from './helpers';

const STEP_CAP = 100_000;

interface Loaded {
  cpu: PortedZ80;
  result: AssembleResult;
  /** Bytes OUTed to any port, in order. */
  out: number[];
}

/** Assemble an example by name, load it at its origin, and step until the CPU
 *  halts (or the cap — a non-halting example fails the caller's assertion). */
function runExample(name: string): Loaded {
  const ex = EXAMPLES.find((e) => e.name === name);
  expect(ex, `example "${name}" exists`).toBeDefined();
  const result = assemble(ex?.code ?? '');
  expect(result.errors, `"${name}" assembles cleanly`).toEqual([]);
  const cpu = new PortedZ80();
  cpu.mem.set(result.bytes, result.origin);
  cpu.pc = result.origin;
  let steps = 0;
  while (!cpu.halted && steps < STEP_CAP) {
    cpu.step();
    steps++;
  }
  expect(cpu.halted, `"${name}" halts within ${STEP_CAP} steps`).toBe(true);
  return { cpu, result, out: cpu.outLog.map(([, v]) => v) };
}

describe('example library', () => {
  it('has non-empty, unique names and sources', () => {
    expect(EXAMPLES.length).toBeGreaterThan(0);
    const names = new Set<string>();
    for (const ex of EXAMPLES) {
      expect(ex.name.length, `name of "${ex.name}" is non-empty`).toBeGreaterThan(0);
      expect(ex.code.length, `"${ex.name}" has source`).toBeGreaterThan(0);
      names.add(ex.name);
    }
    expect(names.size).toBe(EXAMPLES.length);
  });

  it('assembles every example without errors', () => {
    for (const ex of EXAMPLES) {
      const result = assemble(ex.code);
      expect(result.errors, `"${ex.name}" assembles cleanly`).toEqual([]);
      expect(result.bytes.length, `"${ex.name}" produces bytes`).toBeGreaterThan(0);
    }
  });

  it('sum 1..10 ends with HL = 55', () => {
    const { cpu } = runExample('Sum 1..10 (starter)');
    expect(cpu.hl).toBe(55); // 0x37
  });

  it('console hello prints the expected string through CONSOLE_PORT', () => {
    const { cpu, out } = runExample('Console hello');
    // "HELLO, Z80!\r\n" — the terminator byte is never OUTed.
    const expected = [
      0x48, 0x45, 0x4c, 0x4c, 0x4f, 0x2c, 0x20, // H E L L O , (sp)
      0x5a, 0x38, 0x30, 0x21, 0x0d, 0x0a, //       Z 8 0 ! CR LF
    ];
    expect(out).toEqual(expected);
    // Every write went to the console port (OUT (C),A with BC = 1 → 0x0001).
    for (const [addr] of cpu.outLog) expect(addr).toBe(CONSOLE_PORT);
  });

  it('BCD with DAA ends with A = 0x75', () => {
    const { cpu } = runExample('BCD with DAA');
    expect(cpu.a).toBe(0x75); // 47 + 28 = 75 in BCD
  });

  it('block copy (LDIR) copies src to dst and zeroes BC', () => {
    const { cpu, result } = runExample('Block copy (LDIR)');
    const src = result.labels.get('src');
    const dst = result.labels.get('dst');
    expect(src).toBeDefined();
    expect(dst).toBeDefined();
    expect(Array.from(cpu.mem.subarray(dst!, dst! + 8))).toEqual([1, 2, 3, 4, 5, 6, 7, 8]);
    expect(cpu.bc).toBe(0);
    expect(cpu.hl).toBe((src! + 8) & 0xffff);
    expect(cpu.de).toBe((dst! + 8) & 0xffff);
  });

  it('subroutine (CALL/RET) ends with HL = 300', () => {
    const { cpu } = runExample('Subroutine (CALL/RET)');
    expect(cpu.hl).toBe(300); // 0x012C — three calls of addbc, HL += 100 each
  });
});