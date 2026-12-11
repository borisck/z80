// ROM slot (PLAN-zxspectrum.md M12.1): a user-supplied ROM file, or a stub.
//
// No copyrighted ROM images are bundled (PLAN legal notes; research item #6 —
// OpenZXROM/OpenSE BASIC/OpticOS licenses unverified). The stub below is ours:
// it boots the machine to a stable, *visible* state without any third-party
// code.

import { ROM_SIZE } from './memory';

/**
 * The stub ROM (exactly ROM_SIZE bytes):
 *
 *   0000: 3E 07    LD A,07        ; border colour 7 (white)
 *   0002: D3 FE    OUT (FE),A     ; latch it — the screen shows a white border
 *   0004: F3       DI             ; interrupts off: nothing to service them
 *   0005: 18 FE    JR -2          ; spin forever at 0000
 *   0007: 00 ...   NOP sled (never reached while the JR spins)
 *
 * The white border is deliberate: with RAM zeroed the screen itself is black
 * (attribute 0 = black-on-black), so a white border is the at-a-glance "the
 * machine is running" signal for the browser smoke test. A real ROM replaces
 * the whole window via the ROM slot.
 */
export function stubRom(): Uint8Array {
  const rom = new Uint8Array(ROM_SIZE);
  rom[0] = 0x3e; // LD A,07
  rom[1] = 0x07;
  rom[2] = 0xd3; // OUT (FE),A
  rom[3] = 0xfe;
  rom[4] = 0xf3; // DI
  rom[5] = 0x18; // JR -2 → 0000
  rom[6] = 0xfe;
  return rom;
}