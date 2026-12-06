// Shared test helpers for the CPU suites.

import { Z80, F_C, F_N, F_PV, F_X3, F_H, F_Y5, F_Z, F_S } from '../src/cpu/cpu';

/** Test origin: programs are loaded here, away from the zero page. */
export const ORG = 0x8000;

/**
 * Z80 with a capturable I/O bus: portIn returns programmed values (0xff
 * default, like the real bus) and portOut records writes for assertions.
 */
export class PortedZ80 extends Z80 {
  ports = new Map<number, number>();
  outLog: Array<[number, number]> = [];

  override portIn(addr: number): number {
    return this.ports.get(addr & 0xffff) ?? 0xff;
  }
  override portOut(addr: number, v: number): void {
    this.outLog.push([addr & 0xffff, v & 0xff]);
  }
}

export interface RunOptions {
  /** Register/memory setup applied before the first step. */
  setup?: (cpu: PortedZ80) => void;
  /** How many step() calls to make (default 1). */
  steps?: number;
}

export interface RunResult {
  cpu: PortedZ80;
  /** Total T-states consumed by all steps. */
  t: number;
}

/**
 * Load `program` at ORG, apply `setup`, run `steps` instructions, and return
 * the CPU plus the total T-cost. The CPU's PC starts at ORG.
 */
export function run(program: number[], opts: RunOptions = {}): RunResult {
  const cpu = new PortedZ80();
  cpu.pc = ORG;
  program.forEach((b, i) => cpu.write8((ORG + i) & 0xffff, b));
  opts.setup?.(cpu);
  let t = 0;
  const steps = opts.steps ?? 1;
  for (let i = 0; i < steps; i++) t += cpu.step();
  return { cpu, t };
}

/**
 * Arrange the stack so that a RET/RETN/RETI (or a pushed return address)
 * lands at `target`: SP points at a preloaded 16-bit word.
 */
export function returnTo(cpu: PortedZ80, target: number): void {
  cpu.sp = 0x3ffe;
  cpu.mem[0x3ffe] = target & 0xff;
  cpu.mem[0x3fff] = (target >> 8) & 0xff;
}

/** Named flag bits, for golden comparisons that read well. */
export function flags(cpu: Z80): {
  C: boolean; N: boolean; PV: boolean; X3: boolean; H: boolean; Y5: boolean; Z: boolean; S: boolean;
} {
  return {
    C: (cpu.f & F_C) !== 0,
    N: (cpu.f & F_N) !== 0,
    PV: (cpu.f & F_PV) !== 0,
    X3: (cpu.f & F_X3) !== 0,
    H: (cpu.f & F_H) !== 0,
    Y5: (cpu.f & F_Y5) !== 0,
    Z: (cpu.f & F_Z) !== 0,
    S: (cpu.f & F_S) !== 0,
  };
}

/** Only the documented flags, ignoring the undocumented X/Y bits. */
export function docFlags(cpu: Z80): Record<string, boolean> {
  const f = flags(cpu);
  delete (f as Record<string, boolean>).X3;
  delete (f as Record<string, boolean>).Y5;
  return f;
}

export { F_C, F_N, F_PV, F_X3, F_H, F_Y5, F_Z, F_S };