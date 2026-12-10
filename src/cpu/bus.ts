// CPU ↔ machine bus (PLAN-zxspectrum.md M10.1).
//
// Every memory and I/O access the CPU makes goes through a Bus, so a machine
// can interpose bank switching, contention and devices between the CPU and
// RAM/ROM. The default bus (FlatBus) wraps the flat 64K array, which keeps
// the debugger's behaviour identical; the ZX Spectrum machine (M12) implements
// Bus with memory maps + the ULA instead.
//
// `t` is the current absolute T-state (the CPU's running counter). M10 buses
// ignore it — M11 uses it to place contention waits at the exact access
// (the machine can return wait cycles from these methods).

/**
 * The bus between the CPU and everything else. Implementations must mask
 * addresses/ports to 16 bits and values to 8 bits.
 */
export interface Bus {
  /** Read a byte from the memory space. */
  read8(addr: number, t: number): number;
  /** Write a byte to the memory space. */
  write8(addr: number, v: number, t: number): void;
  /** Read a byte from I/O space. */
  in8(port: number, t: number): number;
  /** Write a byte to I/O space. */
  out8(port: number, v: number, t: number): void;
  /**
   * Interrupt-acknowledge access: the byte the responding peripheral puts on
   * the data bus during the ack M1 cycle (the IM0 opcode / the IM2 low vector
   * byte). Optional — a bus without interrupt-capable peripherals omits it
   * and the CPU uses 0xff ("systems that do not utilise this feature end up
   * with FFh" — Undocumented Z80). The ack cycle happens in every INT mode;
   * the byte is only *used* in IM0/IM2.
   */
  intAck?(t: number): number;
  /**
   * Extra T-states the machine inserts at an access (contention). The CPU
   * polls this before every memory/IO access of an instruction, at the
   * access's absolute T-state (`t` = instruction-start T + the access-point
   * table's phase offsets, waits included — see access-table.ts). `kind`
   * distinguishes memory from I/O accesses; `addr` is the access address/port
   * as the CPU issued it. The returned wait is added to the access phase's
   * duration, so later access points shift accordingly.
   *
   * Optional: buses without it (FlatBus) get zero waits and the access-point
   * machinery stays completely inert — M10 behaviour is unchanged.
   */
  waitCycles?(kind: 'mem' | 'io', addr: number, t: number): number;
}

/**
 * Default bus: the flat 64K memory array. IN returns 0xff and OUT is
 * discarded — the historical Z80 defaults the handlers always relied on.
 */
export class FlatBus implements Bus {
  constructor(private readonly mem: Uint8Array) {}

  read8(addr: number, _t: number): number { return this.mem[addr & 0xffff]!; }

  write8(addr: number, v: number, _t: number): void { this.mem[addr & 0xffff] = v & 0xff; }

  in8(_port: number, _t: number): number { return 0xff; }

  out8(_port: number, _v: number, _t: number): void { /* discarded */ }
}