// 0xED prefix: IN/OUT (C), 16-bit ADC/SBC HL,rr, LD (nn),rr / rr,(nn),
// NEG/RETN/RETI, IM 0/1/2, LD I,A / R,A / A,I / A,R, RLD/RRD, and the block
// instructions (LDI/LDD/LDIR/LDDR, CPI/CPD/CPIR/CDDR, INI/IND/INIR/INDR,
// OUTI/OUTD/OTIR/OTDR) — on the real Z80 these live in the ED space, not the
// main table. cpu.step() fetches the 0xED byte; execEd() fetches the opcode.
//
// T-states: commonly published tables. Simplifications (documented per case):
// - Interrupt system (M10.1): IM sets `im`; RETN/RETI copy IFF2 to IFF1;
//   LD A,I / LD A,R put IFF2 in PV. The acknowledge sequences themselves live
//   in cpu.ts (step() samples the INT/NMI lines at instruction boundaries).
// - Block-instruction flags: P/V = (counter != 0) after decrement; N reset,
//   all other flags preserved (undocumented X/Y effects of LDI/INx/OUTx are
//   not modeled). Repeated forms cost 21 T per iteration except the last
//   (16 T); single-shot IND/OUTD use 16 T (some tables cite 18). A zero
//   counter still runs exactly one iteration (the real Z80 wraps it
//   afterwards); otherwise the loop runs until the counter reaches 0.
// - Undocumented X/Y: ADC/SBC HL,rr from bits 3/5 of the result's high byte;
//   CPI/CPD from bits 3/5 of the memory operand.

import { Z80, F_C, F_N, F_PV, F_H, F_Z, F_S } from './cpu';
import { getPair, setPair } from './opcodes';

/** 16-bit ADC (isSbc=false) / SBC HL,rr. */
function adcSbcHl(cpu: Z80, rr: number, isSbc: boolean): number {
  const hl = cpu.hl;
  const cin = cpu.flag(F_C) ? 1 : 0;
  const res = isSbc ? (hl - rr - cin) & 0xffff : (hl + rr + cin) & 0xffff;
  let fl = isSbc ? F_N : 0;
  if (isSbc) {
    if ((hl & 0x0fff) - (rr & 0x0fff) - cin < 0) fl |= F_H;
    if (hl - rr - cin < 0) fl |= F_C;
    if (((hl ^ rr) & 0x8000) !== 0 && ((hl ^ res) & 0x8000) !== 0) fl |= F_PV;
  } else {
    if ((hl & 0x0fff) + (rr & 0x0fff) + cin > 0x0fff) fl |= F_H;
    if (hl + rr + cin > 0xffff) fl |= F_C;
    if (((hl ^ rr) & 0x8000) === 0 && ((hl ^ res) & 0x8000) !== 0) fl |= F_PV;
  }
  if (res & 0x8000) fl |= F_S;
  if (res === 0) fl |= F_Z;
  fl |= cpu.xy((res >> 8) & 0xff); // undocumented X/Y from result high byte
  cpu.hl = res;
  cpu.f = fl;
  return 15;
}

// ---- block instruction steps -----------------------------------------------
// Each step performs one transfer/comparison/I-O move and updates the
// counter + P/V flag. LDI/LDD/CPI/CPD count BC; INx/OUTx count B.

/**
 * One LDI/LDD step: (DE) <- (HL), pointers move, BC--. The accumulator is
 * NOT touched — real-Z80 semantics. The Sinclair ROM's boot clear-loop keeps
 * its countdown in A across the LDIR; clobbering it there makes the boot
 * routine spin forever (never clears, never returns to print the copyright).
 */
function ldStep(cpu: Z80, dir: number): void {
  const v = cpu.read8(cpu.hl);
  cpu.write8(cpu.de, v);
  cpu.hl = (cpu.hl + dir) & 0xffff;
  cpu.de = (cpu.de + dir) & 0xffff;
  cpu.bc = (cpu.bc - 1) & 0xffff;
  cpu.f = (cpu.f & ~(F_N | F_PV)) | (cpu.bc !== 0 ? F_PV : 0);
}

/** One CPI/CPD step: compare A with (HL); returns true if they matched. */
function cpStep(cpu: Z80, dir: number): boolean {
  const m = cpu.read8(cpu.hl);
  const res = (cpu.a - m) & 0xff;
  let fl = F_N | cpu.xy(m); // X/Y from the memory operand (undocumented)
  if (((cpu.a & 0x0f) - (m & 0x0f)) < 0) fl |= F_H;
  if (cpu.a - m < 0) fl |= F_C;
  if (res & 0x80) fl |= F_S;
  if (res === 0) fl |= F_Z;
  cpu.hl = (cpu.hl + dir) & 0xffff;
  cpu.bc = (cpu.bc - 1) & 0xffff;
  cpu.f = (fl & ~F_PV) | (cpu.bc !== 0 ? F_PV : 0); // PV = BC!=0, parity lost
  return cpu.a === m;
}

/** One INI/IND step: input from port C into (HL), B--. */
function inStep(cpu: Z80, dir: number): void {
  const data = cpu.portIn((cpu.b << 8) | cpu.c);
  cpu.write8(cpu.hl, data);
  cpu.hl = (cpu.hl + dir) & 0xffff;
  cpu.b = (cpu.b - 1) & 0xff;
  cpu.f = (cpu.f & ~(F_N | F_PV)) | (cpu.b !== 0 ? F_PV : 0);
}

/** One OUTI/OUTD step: output (HL) to port C, B--. */
function outStep(cpu: Z80, dir: number): void {
  const data = cpu.read8(cpu.hl);
  cpu.portOut((cpu.b << 8) | cpu.c, data);
  cpu.hl = (cpu.hl + dir) & 0xffff;
  cpu.b = (cpu.b - 1) & 0xff;
  cpu.f = (cpu.f & ~(F_N | F_PV)) | (cpu.b !== 0 ? F_PV : 0);
}

/** Execute the byte following a 0xED prefix. Returns the T-state cost. */
export function execEd(cpu: Z80): number {
  const op = cpu.fetch();
  switch (op) {
    // --- IN r,(C) ---
    case 0x40: case 0x48: case 0x50: case 0x58:
    case 0x60: case 0x68: case 0x78: {
      const data = cpu.portIn((cpu.b << 8) | cpu.c);
      cpu.setReg((op >> 3) & 7, data);
      // Flags: S/Z/PV/H from data, N reset, C preserved, X/Y from data.
      cpu.f = (cpu.f & F_C) | F_H | cpu.zpv(data);
      return 12;
    }
    case 0x70: { // IN (C) — data discarded, flags still set from it
      const data = cpu.portIn((cpu.b << 8) | cpu.c);
      cpu.f = (cpu.f & F_C) | F_H | cpu.zpv(data);
      return 12;
    }
    // --- OUT (C),r --- (flags unaffected; A is ED 79, not ED 71)
    case 0x41: case 0x49: case 0x51: case 0x59:
    case 0x61: case 0x69: case 0x79: {
      cpu.portOut((cpu.b << 8) | cpu.c, cpu.getReg((op >> 3) & 7));
      return 12;
    }
    // --- SBC HL,rr / ADC HL,rr ---
    case 0x42: case 0x52: case 0x62: case 0x72: // SBC HL,rr
      return adcSbcHl(cpu, getPair(cpu, (op >> 4) & 3), true);
    case 0x4a: case 0x5a: case 0x6a: case 0x7a: // ADC HL,rr
      return adcSbcHl(cpu, getPair(cpu, (op >> 4) & 3), false);
    // --- LD (nn),rr / LD rr,(nn) ---
    case 0x43: case 0x53: case 0x63: case 0x73: {
      const nn = cpu.fetch16();
      cpu.write16(nn, getPair(cpu, (op >> 4) & 3));
      return 20;
    }
    case 0x4b: case 0x5b: case 0x6b: case 0x7b: {
      const nn = cpu.fetch16();
      setPair(cpu, (op >> 4) & 3, cpu.read16(nn));
      return 20;
    }
    // --- NEG / RETN / RETI / IM ---
    case 0x44: cpu.neg(); return 15;
    // RETN / RETI: pop PC, then copy IFF2 to IFF1 (the FAQ: "All the ED xx
    // RET? instructions copy IFF2 to IFF1, even RETI"). RETI's daisy-chain
    // end-of-interrupt signalling to peripheral logic is M12 (device) work.
    case 0x45: case 0x4d:
      cpu.pc = cpu.pop();
      cpu.iff1 = cpu.iff2;
      return 14;
    case 0x46: cpu.im = 0; return 8;
    case 0x56: cpu.im = 1; return 8;
    case 0x5e: cpu.im = 2; return 8;
    // --- LD I,A / LD R,A / LD A,I / LD A,R ---
    case 0x47: cpu.i = cpu.a; return 9;
    case 0x4f: cpu.r = cpu.a & 0xff; return 9;
    case 0x57: { // LD A,I — PV reflects IFF2 (the interrupt-enable state)
      cpu.a = cpu.i;
      cpu.f = (cpu.f & F_C) | (cpu.zpv(cpu.i) & ~F_PV) | (cpu.iff2 ? F_PV : 0);
      return 9;
    }
    case 0x5f: { // LD A,R — PV reflects IFF2 (the FAQ: both copy IFF2 to P/V)
      cpu.a = cpu.r;
      cpu.f = (cpu.f & F_C) | (cpu.zpv(cpu.r) & ~F_PV) | (cpu.iff2 ? F_PV : 0);
      return 9;
    }
    // --- RLD / RRD ---
    case 0x67: case 0x6f: {
      const m = cpu.read8(cpu.hl);
      const al = cpu.a & 0x0f;
      let res: number;
      if (op === 0x67) {
        // RLD: A_low -> M_high, M_high -> M_low, M_low -> A_low
        cpu.write8(cpu.hl, (al << 4) | (m >> 4));
        res = (cpu.a & 0xf0) | (m & 0x0f);
      } else {
        // RRD: A_low -> M_low, M_low -> M_high, M_high -> A_low
        cpu.write8(cpu.hl, (m & 0xf0) | al);
        res = (cpu.a & 0xf0) | (m >> 4);
      }
      cpu.a = res;
      cpu.f = (cpu.f & F_C) | cpu.zpv(res); // H = N = 0
      return 18;
    }
    // --- Block transfers: LDI/LDD/LDIR/LDDR ---
    case 0xa0: ldStep(cpu, +1); return 16; // LDI
    case 0xa8: ldStep(cpu, -1); return 16; // LDD
    case 0xb0: case 0xb8: { // LDIR / LDDR
      const dir = op === 0xb0 ? 1 : -1;
      const iters = cpu.bc === 0 ? 1 : cpu.bc; // zero counter: one iteration
      let t = 0;
      for (let i = 0; i < iters; i++) {
        ldStep(cpu, dir);
        t += i === iters - 1 ? 16 : 21;
      }
      return t;
    }
    // --- Block searches: CPI/CPD/CPIR/CDDR ---
    case 0xa1: cpStep(cpu, +1); return 16; // CPI
    case 0xa9: cpStep(cpu, -1); return 16; // CPD
    case 0xb1: case 0xb9: { // CPIR / CPDR
      const dir = op === 0xb1 ? 1 : -1;
      const iters = cpu.bc === 0 ? 1 : cpu.bc; // zero counter: one iteration
      let t = 0;
      for (let i = 0; i < iters; i++) {
        const matched = cpStep(cpu, dir);
        if (matched || i === iters - 1) { t += 16; break; }
        t += 21;
      }
      return t;
    }
    // --- Block input: INI/IND/INIR/INDR ---
    case 0xa2: inStep(cpu, +1); return 16; // INI
    case 0xaa: inStep(cpu, -1); return 16; // IND
    case 0xb2: case 0xba: { // INIR / INDR
      const dir = op === 0xb2 ? 1 : -1;
      const iters = cpu.b === 0 ? 1 : cpu.b; // zero counter: one iteration
      let t = 0;
      for (let i = 0; i < iters; i++) {
        inStep(cpu, dir);
        t += i === iters - 1 ? 16 : 21;
      }
      return t;
    }
    // --- Block output: OUTI/OUTD/OTIR/OTDR ---
    case 0xa3: outStep(cpu, +1); return 16; // OUTI
    case 0xab: outStep(cpu, -1); return 16; // OUTD
    case 0xb3: case 0xbb: { // OTIR / OTDR
      const dir = op === 0xb3 ? 1 : -1;
      const iters = cpu.b === 0 ? 1 : cpu.b; // zero counter: one iteration
      let t = 0;
      for (let i = 0; i < iters; i++) {
        outStep(cpu, dir);
        t += i === iters - 1 ? 16 : 21;
      }
      return t;
    }
    default:
      return 4; // undefined ED opcodes: timing-only stub
  }
}