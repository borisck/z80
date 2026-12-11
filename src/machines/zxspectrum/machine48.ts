// ZX Spectrum 48K machine (PLAN-zxspectrum.md M12.1) — the first real Machine:
// ROM slot + 48K RAM, the ULA timing engine with contention and the floating
// bus, the fetch-driven screen, the keyboard matrix and the beeper, wired into
// the Bus interface and a T-state run loop.
//
// Port decode (resolved; zx-rustrum machine.rs ≡ jsspeccy2 io_bus.js, both
// independent):
//   - ANY EVEN port (A0 low) is the ULA.
//   - OUT (even): bits 0-2 border (no bright), bit 3 MIC, bit 4 speaker.
//     Border/speaker latch at the access's T (waitCycles records it).
//   - IN  (even): keyboard matrix read — half-rows selected by the port's
//     high byte (bit n low → half-row n), AND of the selected rows, D5/D7 set,
//     D6 = EAR. `IN A,(0xFE)` with no keys and EAR high reads 0xFF.
//   - IN  (odd):  floating bus (ula.floatingRead — the ULA's fetch byte inside
//     the display windows, 0xFF outside; every odd port floats alike — the
//     M11.1 0x40-0x7F exclusion is dropped in M12.2: the high byte only
//     changes the contention timing, never the bus value; PLAN item #1).
//   - OUT (odd):  nothing claims it.
//
// No intAck(): the ULA puts nothing on the bus during the interrupt-acknowledge
// cycle, so the CPU's 0xFF default is the hardware answer.
//
// INT: M11's level-triggered contract — ula.serviceInt() asserts intLine at
// each frame boundary and it is held until the CPU accepts it.
//
// Frame output: the screen renders fetch-driven (renderUpTo after every CPU
// step, so mid-frame writes appear at the beam's position); at each frame
// boundary the machine composites 288×224 — the 256×192 display plus a 16-pixel
// border margin in the FE-latched colour (uniform per frame; per-scanline
// border splitting is deferred) — and hands it to host.putFrame().

import { Z80 } from '../../cpu/cpu';
import { Bus } from '../../cpu/bus';
import { Machine, MachineHost, registerMachine } from '../machine';
import { Mem48K } from './memory';
import { stubRom } from './rom';
import { UlaTiming } from './ula';
import { Screen48, SCREEN_W, SCREEN_H } from './screen';
import { Keyboard48 } from './keyboard';
import { Beeper48 } from './beeper';

/** Composited frame width: 256 display + 2×16 border. */
export const FRAME_W = SCREEN_W + 32;
/** Composited frame height: 192 display + 2×16 border. */
export const FRAME_H = SCREEN_H + 32;
/** Border margin in pixels (documented display choice). */
export const BORDER_MARGIN = 16;

/**
 * The 48K bus: memory through Mem48K, I/O through the ULA devices. Contention
 * and the floating bus come from UlaTiming; `waitCycles` also records the
 * access's absolute T (the phase T the CPU queries at) so the beeper's
 * transitions and floating-bus samples are timed at the access, not at the
 * instruction start.
 */
class Bus48 implements Bus {
  constructor(private readonly m: Machine48) {}

  read8(addr: number, _t: number): number {
    return this.m.mem.read8(addr);
  }

  write8(addr: number, v: number, _t: number): void {
    this.m.mem.write8(addr, v);
  }

  in8(port: number, _t: number): number {
    const p = port & 0xffff;
    if ((p & 1) === 0) return this.m.keyboard.read(p); // ULA decodes A0 low
    return this.m.ula.floatingRead(this.m.lastAccessT);
  }

  out8(port: number, v: number, _t: number): void {
    const p = port & 0xffff;
    if ((p & 1) !== 0) return; // nothing claims odd ports
    const m = this.m;
    m.border = v & 7;
    m.mic = (v & 8) !== 0;
    m.beeper.noteSpeaker(m.lastAccessT, (v & 0x10) !== 0);
  }

  waitCycles(kind: 'mem' | 'io', addr: number, t: number): number {
    this.m.lastAccessT = t; // the access's phase T (CPU polls before the access)
    return this.m.ula.waitCycles(kind, addr, t);
  }
}

/** The ZX Spectrum 48K. Registry id `zx-48k`. */
export class Machine48 implements Machine {
  readonly id = 'zx-48k';
  readonly name = 'ZX Spectrum 48K';
  readonly cpu = new Z80();
  readonly mem = new Mem48K();
  readonly ula = new UlaTiming('early');
  readonly screen: Screen48;
  readonly keyboard = new Keyboard48();
  readonly beeper = new Beeper48();
  readonly bus: Bus48;
  host: MachineHost | null = null;

  /** FE latch: border colour (bits 0-2), applied at frame composite. */
  border = 0;
  /** FE latch: MIC line (bit 3; active low on hardware — recorded, unused). */
  mic = false;
  /** Absolute T of the most recent bus access (set by waitCycles). */
  lastAccessT = 0;

  constructor(host: MachineHost | null = null) {
    this.host = host;
    this.screen = new Screen48(
      (a) => this.mem.read8(a),
      (t) => this.ula.frameT(t),
    );
    this.bus = new Bus48(this);
    this.cpu.bus = this.bus;
    // The floating bus reads the real fetch schedule (research item #1).
    this.ula.screenFetchByte = (t) => this.screen.ulaBusByte(t);
    this.screen.onFrame = () => this.emitFrame();
    // Boot with our stub ROM (white border proves "running"); the UI's ROM
    // slot replaces it with a user-supplied image. Nothing copyrighted ships.
    this.mem.loadRom(stubRom());
    this.reset();
  }

  reset(): void {
    this.cpu.reset(); // pc=0, tStates=0, lines/IFFs cleared
    this.mem.reset(); // RAM zeroed (deterministic power-on); ROM persists
    this.ula.reset(); // INT schedule restarts at t = off
    this.keyboard.reset(); // keys up, EAR high
    this.beeper.reset();
    this.screen.reset();
    this.border = 0;
    this.mic = false;
    this.lastAccessT = 0;
    this.emitFrame(); // show the initial (black) frame right away
  }

  /**
   * Load a user-supplied ROM image (exactly 16384 bytes) and reset. Returns
   * false — without touching the machine — when the size is wrong.
   */
  loadRom(bytes: Uint8Array): boolean {
    if (!this.mem.loadRom(bytes)) return false;
    this.reset();
    return true;
  }

  runToTStates(targetT: number): void {
    while (this.cpu.tStates < targetT) {
      this.ula.serviceInt(this.cpu, this.cpu.tStates);
      this.cpu.step();
      this.screen.renderUpTo(this.cpu.tStates);
    }
  }

  /** Composite the current frame (border + display) and hand it to the host. */
  private emitFrame(): void {
    this.host?.putFrame?.(this.composite(), FRAME_W, FRAME_H);
  }

  private composite(): Uint8Array {
    const out = new Uint8Array(FRAME_W * FRAME_H);
    out.fill(this.border & 7); // border: 8 colours, no bright
    const disp = this.screen.display;
    for (let y = 0; y < SCREEN_H; y++) {
      out.set(
        disp.subarray(y * SCREEN_W, (y + 1) * SCREEN_W),
        (y + BORDER_MARGIN) * FRAME_W + BORDER_MARGIN,
      );
    }
    return out;
  }
}

registerMachine('zx-48k', 'ZX Spectrum 48K', (host) => new Machine48(host));