// Machine abstraction (PLAN-zxspectrum.md M10.1).
//
// A Machine is "a swappable computer": it owns a Z80, the Bus the CPU
// accesses through, and the devices/timing around them. The UI (or a
// headless test) implements MachineHost. A registry maps machine id →
// factory, so adding ZX81/MSX/CPC later is one module + one registry entry.
//
// M10 ships only the flat machine (the debugger's flat 64K memory) — it
// proves the interfaces and gives the M10 acceptance test (a headless flat
// machine servicing a synthetic 50 Hz INT, running an IM2 handler loop) a
// place to live. The ZX Spectrum machines land in M12.

import { Z80 } from '../cpu/cpu';
import { Bus, FlatBus } from '../cpu/bus';

/**
 * Host side of a machine: everything the UI or a headless driver provides.
 * All methods optional — headless tests pass a null host. putFrame becomes
 * load-bearing in M12 (Spectrum screen pane); the beeper audio sink and
 * keyboard-state feed join it there.
 */
export interface MachineHost {
  /** A full video frame is ready (row-major 8-bit pixels). */
  putFrame?(pixels: Uint8Array, width: number, height: number): void;
  /** Status line for the UI. */
  setStatus?(text: string): void;
}

/** One computer: CPU + bus + devices + reset/run. */
export interface Machine {
  /** Unique registry id. */
  readonly id: string;
  /** Human-readable name (UI dropdown). */
  readonly name: string;
  /** The CPU this machine drives. */
  readonly cpu: Z80;
  /** The bus the CPU accesses through (memory maps / devices live here). */
  readonly bus: Bus;
  /** UI/test host; null when headless. */
  host: MachineHost | null;
  /** Reset the whole machine (CPU, bus, devices, timing). */
  reset(): void;
  /**
   * Step the CPU until its T-counter reaches `targetT` (or beyond). A halted
   * CPU keeps burning 4 T per cycle, so INT/NMI can still wake it; the T
   * bound keeps the call finite.
   */
  runToTStates(targetT: number): void;
}

// ---- registry ---------------------------------------------------------------

interface RegistryEntry {
  name: string;
  create: (host: MachineHost | null) => Machine;
}

const registry = new Map<string, RegistryEntry>();

/** Register a machine factory under `id` (called at module load). */
export function registerMachine(
  id: string,
  name: string,
  create: (host: MachineHost | null) => Machine,
): void {
  registry.set(id, { name, create });
}

/** Instantiate the machine registered under `id`. Throws on unknown id. */
export function createMachine(id: string, host: MachineHost | null = null): Machine {
  const entry = registry.get(id);
  if (!entry) throw new Error(`unknown machine: ${id}`);
  return entry.create(host);
}

/** All registered machines (id + name), for the UI dropdown. */
export function listMachines(): Array<{ id: string; name: string }> {
  return [...registry.entries()].map(([id, entry]) => ({ id, name: entry.name }));
}

// ---- the flat machine --------------------------------------------------------

/**
 * The "flat" machine: the debugger's flat 64K memory modelled as a Machine.
 * Behaviour-identical to the pre-M10 debugger CPU (FlatBus over cpu.mem),
 * plus synthetic INT generation for headless tests:
 *
 *   const m = new FlatMachine();
 *   m.intPeriodT = 70000;          // 50 Hz at 3.5 MHz
 *   m.runToTStates(3 * 70000);     // three synthetic INTs serviced
 *
 * The INT line is level-triggered like the real /INT: asserted at each period
 * boundary and held until the CPU accepts it (set `intPeriodT` before running).
 */
export class FlatMachine implements Machine {
  readonly id = 'z80-flat';
  readonly name = 'Z80 debugger (flat memory)';
  readonly cpu: Z80;
  readonly bus: FlatBus;
  host: MachineHost | null = null;

  /** Synthetic INT period in T-states; 0 = manual requestInt() only. */
  intPeriodT = 0;
  private nextIntT = 0;

  constructor() {
    this.cpu = new Z80();
    this.bus = new FlatBus(this.cpu.mem);
    this.cpu.bus = this.bus;
  }

  reset(): void {
    this.cpu.reset(); // clears intLine/nmiLine/IFFs/T-counter
    this.nextIntT = 0;
  }

  /** Assert the INT line (held until the CPU accepts it). */
  requestInt(): void { this.cpu.intLine = true; }

  /** Assert the NMI line (accepted at the next instruction boundary). */
  requestNmi(): void { this.cpu.nmiLine = true; }

  runToTStates(targetT: number): void {
    while (this.cpu.tStates < targetT) {
      if (this.intPeriodT > 0 && this.cpu.tStates >= this.nextIntT) {
        this.requestInt();
        this.nextIntT += this.intPeriodT;
      }
      this.cpu.step();
    }
  }
}

registerMachine('z80-flat', 'Z80 debugger (flat memory)', (host) => {
  const m = new FlatMachine();
  m.host = host;
  return m;
});