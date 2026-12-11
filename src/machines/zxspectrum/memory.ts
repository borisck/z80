// 48K fixed memory map (PLAN-zxspectrum.md M12.1).
//
//   0x0000-0x3FFF  ROM  (16 KiB; writes ignored)
//   0x4000-0xFFFF  RAM  (48 KiB)
//
// No paging — the 128K/+2 bank switching is M13. Screen memory (0x4000-0x57FF)
// and attributes (0x5800-0x5AFF) are plain RAM here; the ULA fetches them
// directly (see screen.ts).

/** Size of the ROM window. */
export const ROM_SIZE = 0x4000;
/** First RAM address. */
export const RAM_BASE = 0x4000;

/**
 * The 48K memory: one ROM array + one RAM array, fixed map. `reset()` zeroes
 * RAM (a deterministic-power-on choice — real hardware RAM powers up with
 * garbage, but every test and the stub-ROM boot benefit from a known state);
 * the ROM is untouched by reset, so a loaded ROM survives.
 */
export class Mem48K {
  readonly rom = new Uint8Array(ROM_SIZE);
  readonly ram = new Uint8Array(0x10000 - RAM_BASE);
  /** True once a user ROM has been loaded (the stub counts as loaded). */
  romLoaded = false;

  read8(addr: number): number {
    const a = addr & 0xffff;
    return a < RAM_BASE ? this.rom[a]! : this.ram[a - RAM_BASE]!;
  }

  /** Writes to the ROM window are ignored (hardwired). */
  write8(addr: number, v: number): void {
    const a = addr & 0xffff;
    if (a >= RAM_BASE) this.ram[a - RAM_BASE] = v & 0xff;
  }

  /** Load a user-supplied ROM image. Returns false when the size is wrong
   *  (the ROM window is exactly 16384 bytes — anything else is not a 48K ROM). */
  loadRom(bytes: Uint8Array): boolean {
    if (bytes.length !== ROM_SIZE) return false;
    this.rom.set(bytes);
    this.romLoaded = true;
    return true;
  }

  reset(): void {
    this.ram.fill(0);
  }
}