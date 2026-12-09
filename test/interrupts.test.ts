// Interrupt system tests (PLAN-zxspectrum.md M10.2) — written from the Z80
// spec / Spectrum FAQ, not from implementation output:
//
// - INT acceptance happens at instruction boundaries; lines are level-
//   triggered and held until accepted; IFF1 gates INT, NMI is never masked
//   and takes priority when both are pending (Spectrum FAQ / Z80 manual).
// - IFF semantics: EI sets IFF1+IFF2, DI resets both (Zilog Z80 manual,
//   Z80CPU.book); INT acceptance resets both; NMI resets IFF1 only;
//   RETN/RETI copy IFF2→IFF1; EI's one-instruction delay (FAQ: an INT
//   coincident with a disabled EI "will not occur until after the
//   instruction following the EI").
// - Acknowledge sequences + T-costs (FAQ): IM1 = 13 (RST 0x38), IM2 = 19
//   (handler = word at I:bus-byte), NMI = 11 (RST 0x0066), IM0 = 1 T of ack
//   overhead + the bus opcode's own cost (RST byte → 12, the FAQ figure).
//   R increments once per acknowledge (the ack M1); the IM2 table read does
//   not. A bus without intAck yields 0xff ("systems that do not utilise this
//   feature end up with FFh" — Undocumented Z80).
// - HALT: 4 T per NOP-like cycle, woken by INT/NMI.
// - FlatMachine: the M10 acceptance test — a headless flat machine servicing
//   a synthetic 50 Hz INT and running an IM2 handler loop.

import { describe, it, expect } from 'vitest';
import { Z80 } from '../src/cpu/cpu';
import { FlatBus } from '../src/cpu/bus';
import { FlatMachine, createMachine, listMachines } from '../src/machines/machine';
import { run, ORG } from './helpers';

/** A Z80 with `program` loaded at ORG and optional setup, for manual stepping. */
function makeCpu(program: number[] = [], setup?: (cpu: Z80) => void): Z80 {
  const cpu = new Z80();
  cpu.pc = ORG;
  program.forEach((b, i) => cpu.write8((ORG + i) & 0xffff, b));
  setup?.(cpu);
  return cpu;
}

/**
 * FlatBus plus a programmed interrupt-acknowledge byte, logging the T-state
 * of every acknowledge access — the hook M11 uses to place contention waits
 * at the exact access.
 */
class VecBus extends FlatBus {
  ackByte = 0xff;
  ackT: number[] = [];
  intAck(t: number): number { this.ackT.push(t); return this.ackByte; }
}

describe('INT acceptance at instruction boundaries', () => {
  it('INT is ignored while IFF1 is clear; the line is held until accepted', () => {
    // Level-triggered: an INT asserted with interrupts masked stays pending
    // and is taken at the first boundary where IFF1 is set.
    const cpu = makeCpu([0x00, 0x00], (c) => { c.intLine = true; c.im = 1; });
    cpu.step(); // nop — IFF1 clear, INT not accepted
    expect(cpu.pc).toBe(ORG + 1);
    expect(cpu.intLine).toBe(true); // held, not lost
    cpu.iff1 = true;
    cpu.step(); // accepted at this boundary instead of the next instruction
    expect(cpu.pc).toBe(0x0038);
    expect(cpu.intLine).toBe(false);
  });

  it('an INT raised mid-instruction takes effect at the next boundary', () => {
    // A peripheral raises /INT while LD (nn),HL is executing: the
    // instruction runs to completion, acceptance happens after it.
    const cpu = new Z80();
    const flat = new FlatBus(cpu.mem);
    [0x22, 0x00, 0x21].forEach((b, i) => flat.write8((ORG + i) & 0xffff, b, 0));
    cpu.pc = ORG;
    cpu.bus = {
      read8: (a, t) => flat.read8(a, t),
      write8: (a, v, t) => {
        flat.write8(a, v, t);
        if ((a & 0xffff) === 0x2100) cpu.intLine = true; // /INT rises mid-flight
      },
      in8: (p, t) => flat.in8(p, t),
      out8: (p, v, t) => flat.out8(p, v, t),
    };
    cpu.hl = 0xabcd;
    cpu.im = 1; cpu.iff1 = true; cpu.sp = 0xd000;

    const t1 = cpu.step();
    expect(t1).toBe(16);                    // the instruction completed
    expect(cpu.pc).toBe(ORG + 3);
    expect(cpu.read8(0x2100)).toBe(0xcd);   // HL low byte written
    expect(cpu.intLine).toBe(true);         // latched...
    expect(cpu.iff1).toBe(true);            // ...and not yet accepted
    expect(cpu.step()).toBe(13);            // accepted at the next boundary
    expect(cpu.pc).toBe(0x0038);
    expect(cpu.intLine).toBe(false);
  });

  it('IM1 acknowledge — RST 0x38, 13 T, PC pushed, IFF1+IFF2 reset, R +1', () => {
    const { cpu, t } = run([0x00], {
      setup: (c) => { c.im = 1; c.iff1 = true; c.intLine = true; c.sp = 0xd000; c.r = 0x10; },
    });
    expect(t).toBe(13);                     // FAQ IM1 figure
    expect(cpu.pc).toBe(0x0038);
    expect(cpu.read16(cpu.sp)).toBe(ORG);   // the interrupted PC was pushed
    expect(cpu.sp).toBe(0xcffe);
    expect(cpu.iff1).toBe(false);
    expect(cpu.iff2).toBe(false);           // INT acceptance resets both
    expect(cpu.intLine).toBe(false);
    expect(cpu.r).toBe(0x11);               // R increments once (the ack M1)
  });
});

describe('EI one-instruction delay', () => {
  it('exactly one instruction runs between EI and INT acceptance', () => {
    // FAQ: an INT coincident with a disabled EI "will not occur until after
    // the instruction following the EI".
    const cpu = makeCpu([0xfb, 0x00, 0x00], (c) => { c.intLine = true; c.im = 1; });
    cpu.step(); // EI — INT pending, but IFF1 was clear when sampled
    expect(cpu.iff1).toBe(true);
    expect(cpu.pc).toBe(ORG + 1);
    expect(cpu.intLine).toBe(true);
    cpu.step(); // the instruction after EI — INT still blocked
    expect(cpu.pc).toBe(ORG + 2);
    expect(cpu.intLine).toBe(true);
    expect(cpu.step()).toBe(13); // accepted only now
    expect(cpu.pc).toBe(0x0038);
  });

  it('EI sets IFF1+IFF2; DI resets both (Zilog manual)', () => {
    const ei = makeCpu([0xfb]);
    ei.step();
    expect(ei.iff1).toBe(true);
    expect(ei.iff2).toBe(true);

    const di = makeCpu([0xf3], (c) => { c.iff1 = true; c.iff2 = true; });
    di.step();
    expect(di.iff1).toBe(false);
    expect(di.iff2).toBe(false);
  });

  it("NMI is accepted even during EI's delay — it is never masked", () => {
    const cpu = makeCpu([0xfb, 0x00]); // EI; nop
    cpu.step(); // EI (eiDelay set)
    cpu.nmiLine = true;
    expect(cpu.step()).toBe(11); // NMI, not blocked by the EI delay
    expect(cpu.pc).toBe(0x0066);
  });
});

describe('NMI', () => {
  it('acceptance — RST 0x0066, 11 T, PC pushed, IFF1 reset, IFF2 unchanged', () => {
    const cpu = makeCpu([], (c) => {
      c.iff1 = true; c.iff2 = true; c.nmiLine = true;
      c.sp = 0xd000; c.r = 0x10;
    });
    const t = cpu.step();
    expect(t).toBe(11);                     // FAQ NMI figure
    expect(cpu.pc).toBe(0x0066);
    expect(cpu.read16(cpu.sp)).toBe(ORG);
    expect(cpu.iff1).toBe(false);
    expect(cpu.iff2).toBe(true);            // NMI leaves IFF2 alone (FAQ)
    expect(cpu.nmiLine).toBe(false);
    expect(cpu.r).toBe(0x11);
  });

  it('is not masked — accepted with IFF1 clear', () => {
    const cpu = makeCpu([0x00], (c) => { c.nmiLine = true; c.sp = 0xd000; });
    cpu.step();
    expect(cpu.pc).toBe(0x0066);
  });

  it('takes priority over a pending INT, which is still serviced after', () => {
    const cpu = makeCpu([], (c) => {
      c.intLine = true; c.nmiLine = true;
      c.iff1 = true; c.iff2 = true; c.im = 1; c.sp = 0xd000;
    });
    expect(cpu.step()).toBe(11);            // NMI first
    expect(cpu.pc).toBe(0x0066);
    expect(cpu.intLine).toBe(true);         // INT waited, not lost
    expect(cpu.iff1).toBe(false);
    expect(cpu.iff2).toBe(true);
    // The handler re-enables interrupts (modelled directly — EI's delay would
    // only postpone the INT, which is not what this test is about).
    cpu.iff1 = true;
    expect(cpu.step()).toBe(13);            // INT now accepted
    expect(cpu.pc).toBe(0x0038);
    expect(cpu.intLine).toBe(false);
    // Stack: interrupted PC, then the NMI vector as the "interrupted" PC.
    expect(cpu.read16(0xcffc)).toBe(0x0066);
    expect(cpu.read16(0xcffe)).toBe(ORG);
  });
});

describe('HALT and interrupts', () => {
  it('a halted CPU burns 4 T per cycle until woken', () => {
    const cpu = makeCpu([0x76]);
    expect(cpu.step()).toBe(4);
    expect(cpu.halted).toBe(true);
    expect(cpu.step()).toBe(4);
    expect(cpu.tStates).toBe(8);
    expect(cpu.halted).toBe(true);
  });

  it('INT wakes the CPU out of HALT (ack sequence, not a 4 T cycle)', () => {
    const cpu = makeCpu([0x76], (c) => { c.sp = 0xd000; });
    cpu.step(); // halt
    cpu.iff1 = true; cpu.im = 1; cpu.intLine = true;
    expect(cpu.step()).toBe(13);
    expect(cpu.halted).toBe(false);
    expect(cpu.pc).toBe(0x0038);
  });

  it('NMI wakes the CPU even with IFF1 clear', () => {
    const cpu = makeCpu([0x76]);
    cpu.step(); // halt
    cpu.nmiLine = true;
    expect(cpu.step()).toBe(11);
    expect(cpu.halted).toBe(false);
    expect(cpu.pc).toBe(0x0066);
  });

  it("EI's delay defers the wake-up: EI; HALT executes, INT is taken after", () => {
    const cpu = makeCpu([0xfb, 0x76], (c) => { c.intLine = true; c.im = 1; c.sp = 0xd000; });
    cpu.step(); // EI — INT pending, IFF1 was clear
    expect(cpu.halted).toBe(false);
    cpu.step(); // eiDelay blocks INT → HALT executes
    expect(cpu.halted).toBe(true);
    expect(cpu.intLine).toBe(true);
    cpu.step(); // delay expired → INT accepted out of HALT
    expect(cpu.pc).toBe(0x0038);
    expect(cpu.halted).toBe(false);
  });
});

describe('IM0 / IM2 acknowledge sequences', () => {
  it('IM2 — handler from the I:bus-byte table, 19 T, R +1, ack byte seen at the current T', () => {
    const cpu = new Z80();
    const bus = new VecBus(cpu.mem);
    cpu.bus = bus;
    cpu.pc = ORG;
    [0x3e, 0x11].forEach((b, i) => cpu.write8((ORG + i) & 0xffff, b)); // LD A,n preamble
    cpu.step(); // run it first so the ack happens at a known non-zero T
    expect(cpu.tStates).toBe(7);
    cpu.r = 0x05; // known R before the acknowledge
    bus.ackT.length = 0;
    bus.ackByte = 0x40;
    cpu.i = 0x41;
    cpu.im = 2;
    cpu.write16(0x4140, 0x9000); // table entry at I:ackByte
    cpu.sp = 0xd000;
    cpu.intLine = true; cpu.iff1 = true;

    const t = cpu.step();
    expect(t).toBe(19);                     // FAQ IM2 figure
    expect(cpu.pc).toBe(0x9000);            // handler from the table
    expect(cpu.read16(cpu.sp)).toBe(ORG + 2); // interrupted PC pushed
    expect(cpu.iff1).toBe(false);
    expect(cpu.iff2).toBe(false);
    expect(cpu.intLine).toBe(false);
    expect(cpu.r).toBe(0x06);               // R +1: the ack M1 only — the
                                             // table read must not increment it
    expect(bus.ackT).toEqual([7]);          // intAck called once, at the
                                             // current T-state (M11 hook)
  });

  it('IM2 with a bus lacking intAck — the ack byte defaults to 0xff', () => {
    // "Systems that do not utilise this feature end up with FFh" — the
    // vector is I:0xFF.
    const cpu = makeCpu([], (c) => {
      c.im = 2; c.i = 0x40;
      c.write16(0x40ff, 0x8123);
      c.intLine = true; c.iff1 = true; c.sp = 0xd000;
    });
    cpu.step();
    expect(cpu.pc).toBe(0x8123);
  });

  it('IM0 — the bus byte executes as an opcode: RST → 12 T, PC pushed once', () => {
    const cpu = new Z80();
    const bus = new VecBus(cpu.mem);
    cpu.bus = bus;
    bus.ackByte = 0xc7; // RST 00h from the "peripheral"
    cpu.pc = ORG;
    cpu.im = 0; cpu.iff1 = true; cpu.intLine = true; cpu.sp = 0xd000;

    const t = cpu.step();
    expect(t).toBe(12);                     // 1 T ack overhead + RST's 11 T
                                             // (the FAQ's IM0 figure)
    expect(cpu.pc).toBe(0x0000);
    expect(cpu.read16(cpu.sp)).toBe(ORG);   // the single hardware push
    expect(cpu.iff1).toBe(false);
    expect(cpu.iff2).toBe(false);
  });

  it('IM0 operand fetches read memory at the interrupted PC (documented M10 simplification)', () => {
    // Real hardware has the peripheral feed operand bytes (M11/M12 refinement);
    // the M10 model fetches them from the interrupted PC instead.
    const cpu = new Z80();
    const bus = new VecBus(cpu.mem);
    cpu.bus = bus;
    bus.ackByte = 0x3e; // LD A,n
    cpu.pc = ORG;
    cpu.write8(ORG, 0x42);       // the "operand" at the interrupted PC
    cpu.write8(ORG + 1, 0x00);   // the interrupted instruction's next byte
    cpu.im = 0; cpu.iff1 = true; cpu.intLine = true; cpu.sp = 0xd000;

    const t = cpu.step();
    expect(t).toBe(1 + 7);       // ack overhead + LD A,n
    expect(cpu.a).toBe(0x42);
    expect(cpu.pc).toBe(ORG + 1);
  });
});

describe('RETN / RETI and reset', () => {
  it('RETN — pops PC, IFF1 ← IFF2 (both directions)', () => {
    const on = makeCpu([0xed, 0x45], (c) => {
      c.iff2 = true; c.sp = 0x3ffe; c.write16(0x3ffe, 0x1234);
    });
    expect(on.step()).toBe(14);
    expect(on.pc).toBe(0x1234);
    expect(on.iff1).toBe(true);

    const off = makeCpu([0xed, 0x45], (c) => {
      c.iff1 = true; c.iff2 = false; c.sp = 0x3ffe; c.write16(0x3ffe, 0x1234);
    });
    off.step();
    expect(off.iff1).toBe(false);
  });

  it('RETI — same flip-flop behaviour as RETN (daisy-chain is device work, M12)', () => {
    const cpu = makeCpu([0xed, 0x4d], (c) => {
      c.iff2 = true; c.sp = 0x3ffe; c.write16(0x3ffe, 0x5678);
    });
    expect(cpu.step()).toBe(14);
    expect(cpu.pc).toBe(0x5678);
    expect(cpu.iff1).toBe(true);
  });

  it('reset() clears the whole interrupt system', () => {
    const cpu = makeCpu([], (c) => {
      c.iff1 = true; c.iff2 = true; c.intLine = true; c.nmiLine = true;
      c.halted = true; c.tStates = 12345;
    });
    cpu.reset();
    expect(cpu.iff1).toBe(false);
    expect(cpu.iff2).toBe(false);
    expect(cpu.intLine).toBe(false);
    expect(cpu.nmiLine).toBe(false);
    expect(cpu.halted).toBe(false);
    expect(cpu.tStates).toBe(0);
    expect(cpu.eiDelay).toBe(0);
  });
});

describe('FlatMachine (M10 acceptance)', () => {
  it('registry — createMachine("z80-flat") / listMachines / unknown id throws', () => {
    const m = createMachine('z80-flat', null);
    expect(m.id).toBe('z80-flat');
    expect(m.cpu).toBeInstanceOf(Z80);
    expect(m.bus).toBeInstanceOf(FlatBus);
    expect(listMachines().some((e) => e.id === 'z80-flat')).toBe(true);
    expect(() => createMachine('no-such-machine')).toThrow(/unknown machine/);
  });

  it('services a synthetic 50 Hz INT and runs an IM2 handler loop', () => {
    const m = new FlatMachine();
    const cpu = m.cpu;
    // Main loop: EI; jr $
    cpu.pc = 0x8000;
    [0xfb, 0x18, 0xfe].forEach((b, i) => cpu.write8(0x8000 + i, b));
    // IM2 handler at 0x9000: count INTs at 0xc000, then EI + RETI
    const handler = [0x3a, 0x00, 0xc0, 0x3c, 0x32, 0x00, 0xc0, 0xfb, 0xed, 0x4d];
    handler.forEach((b, i) => cpu.write8(0x9000 + i, b));
    // FlatBus has no intAck → ack byte 0xff → vector I:0xFF = 0x40FF
    cpu.i = 0x40;
    cpu.write16(0x40ff, 0x9000);
    cpu.im = 2;
    cpu.sp = 0xd000;

    m.intPeriodT = 70000; // 50 Hz at 3.5 MHz (69888 T/frame is the real figure)
    m.runToTStates(3 * 70000);

    expect(cpu.read8(0xc000)).toBe(3); // three INTs serviced
    expect(cpu.intLine).toBe(false);
    expect(cpu.iff1).toBe(true);       // RETI restored the enable
    expect(cpu.halted).toBe(false);
  });
});