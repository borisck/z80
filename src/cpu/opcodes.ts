// Main opcode table (0x00-0xFF). The prefixes 0xCB/0xED/0xDD/0xFD never reach
// here — cpu.step() dispatches them to cb.ts / ed.ts / idx.ts.
//
// Notes:
// - T-states follow commonly published tables; where a cost varies with the
//   taken/not-taken outcome both values are used. Approximations are fine per
//   PLAN.md; anything simplified is noted at the case.
// - Block instructions (LDI/LDD/LDIR/LDDR, CPI/..., INI/..., OUTI/...) are
//   ED-prefixed on the real Z80 (ED A0-EF etc.) and live in ed.ts, not here.
// - Register codes 0-7: B C D E H L (HL) A. Code 6 means (HL) in every group
//   below — never the F register (F is only reachable via EX AF,AF').

import { Z80, F_C, F_PV, F_S, F_Z } from './cpu';

/** Read operand code 0-7 where 6 means (HL) instead of a register. */
export function regOrHL(cpu: Z80, code: number): number {
  return code === 6 ? cpu.read8(cpu.hl) : cpu.getReg(code);
}

/** Write operand code 0-7 where 6 means (HL) instead of a register. */
export function setRegOrHL(cpu: Z80, code: number, v: number): void {
  if (code === 6) cpu.write8(cpu.hl, v);
  else cpu.setReg(code, v);
}

/** 16-bit pair selected by the 0-3 encoding used in LD/INC/DEC/PUSH/... */
export function getPair(cpu: Z80, sel: number): number {
  switch (sel) {
    case 0: return cpu.bc;
    case 1: return cpu.de;
    case 2: return cpu.hl;
    default: return cpu.sp;
  }
}

export function setPair(cpu: Z80, sel: number, v: number): void {
  switch (sel) {
    case 0: cpu.bc = v; break;
    case 1: cpu.de = v; break;
    case 2: cpu.hl = v; break;
    default: cpu.sp = v; break;
  }
}

/**
 * Conditional-code check. cc 0-3: NZ/Z/NC/C, or PO/PE/P/M when `parity` is
 * set (the 0xE0-0xFF instruction family, i.e. bit 5 of the opcode set).
 */
export function condOk(cpu: Z80, cc: number, parity: boolean): boolean {
  switch (cc) {
    case 0: return parity ? !cpu.flag(F_PV) : !cpu.flag(F_Z); // PO / NZ
    case 1: return parity ? cpu.flag(F_PV) : cpu.flag(F_Z);   // PE / Z
    case 2: return parity ? !cpu.flag(F_S) : !cpu.flag(F_C);  // P  / NC
    default: return parity ? cpu.flag(F_S) : cpu.flag(F_C);   // M  / C
  }
}

function signed(v: number): number {
  return v & 0x80 ? v - 0x100 : v;
}

/** ALU operation shared by the "A,r" and "A,n" groups. fn 0-7 as per opcode. */
export function alu(cpu: Z80, fn: number, v: number): void {
  switch (fn) {
    case 0: cpu.a = cpu.add(cpu.a, v); break;
    case 1: cpu.a = cpu.adc(cpu.a, v); break;
    case 2: cpu.a = cpu.sub(cpu.a, v); break;
    case 3: cpu.a = cpu.sub(cpu.a, v, cpu.flag(F_C) ? 1 : 0); break; // SBC
    case 4: cpu.a = cpu.and(cpu.a, v); break;
    case 5: cpu.a = cpu.xor(cpu.a, v); break;
    case 6: cpu.a = cpu.or_(cpu.a, v); break;
    default: cpu.cp(cpu.a, v); break; // CP: result discarded
  }
}

/** 0x40-0x7F: LD r,r' and HALT. Encoding: 0x40 + dst*8 + src (code 6 = (HL)). */
function execLdR(cpu: Z80, op: number): number {
  if (op === 0x76) { cpu.halted = true; return 4; } // HALT
  const dst = (op >> 3) & 7, src = op & 7;
  setRegOrHL(cpu, dst, regOrHL(cpu, src));
  return src === 6 || dst === 6 ? 7 : 4;
}

/** 0x80-0xBF: ALU A,r. */
function execAluR(cpu: Z80, op: number): number {
  const code = op & 7;
  alu(cpu, (op >> 3) & 7, regOrHL(cpu, code));
  return code === 6 ? 7 : 4;
}

/**
 * Scattered 0x04-0x3C ops with (op & 7) in 4..6: INC r, DEC r, LD r,n.
 * The target register is the rrr field, (op >> 3) & 7 (code 6 = (HL));
 * op & 7 only selects the operation (4 = INC, 5 = DEC, 6 = LD n).
 */
function execRn(cpu: Z80, op: number): number {
  const reg = (op >> 3) & 7;
  const isHL = reg === 6;
  switch (op & 7) {
    case 4:
      setRegOrHL(cpu, reg, cpu.inc(regOrHL(cpu, reg)));
      return isHL ? 11 : 4;
    case 5:
      setRegOrHL(cpu, reg, cpu.dec(regOrHL(cpu, reg)));
      return isHL ? 11 : 4;
    default:
      setRegOrHL(cpu, reg, cpu.fetch()); // LD r,n
      return isHL ? 10 : 7;
  }
}

/** 0xC0-0xFF: RET/POP/JP/CALL/PUSH/ALU n/RST plus the irregular members. */
function execMisc(cpu: Z80, op: number): number {
  switch (op) {
    case 0xd3: { // OUT (n),A — Z80 manual: the accumulator drives A8-A15
      const n = cpu.fetch();
      cpu.portOut((cpu.a << 8) | n, cpu.a);
      return 13;
    }
    case 0xd9: { // EXX
      let t = cpu.bc; cpu.bc = cpu.bc2; cpu.bc2 = t;
      t = cpu.de; cpu.de = cpu.de2; cpu.de2 = t;
      t = cpu.hl; cpu.hl = cpu.hl2; cpu.hl2 = t;
      return 4;
    }
    case 0xdb: { // IN A,(n) — Z80 manual: the accumulator drives A8-A15
      const n = cpu.fetch();
      cpu.a = cpu.portIn((cpu.a << 8) | n); // port addressed before A is overwritten
      return 13;
    }
    case 0xeb: { // EX DE,HL
      const t = cpu.de; cpu.de = cpu.hl; cpu.hl = t;
      return 4;
    }
    case 0xc9: cpu.pc = cpu.pop(); return 10; // RET
    case 0xcd: { // CALL nn — sits in the PUSH slot (0xcd & 7 === 5)
      const nn = cpu.fetch16();
      cpu.push(cpu.pc);
      cpu.pc = nn;
      return 17;
    }
    case 0xe3: { // EX (SP),HL
      const mem = cpu.read16(cpu.sp);
      cpu.write16(cpu.sp, cpu.hl);
      cpu.hl = mem;
      return 19;
    }
    case 0xe9: cpu.pc = cpu.hl; return 4; // JP (HL)
    case 0xf3: // DI — maskable interrupts off; IFF2 cleared too
      cpu.iff1 = false; cpu.iff2 = false;
      return 4;
    case 0xf9: cpu.sp = cpu.hl; return 6; // LD SP,HL
    case 0xfb: // EI — enable after the next instruction: iff1/iff2 set now,
      cpu.iff1 = true; cpu.iff2 = true;
      cpu.eiDelay = 2; // step() decrements at the end of every instruction,
      return 4;        // so exactly one instruction runs before INTs are accepted
  }
  const cc = (op >> 3) & 3;
  const parity = (op & 0x20) !== 0; // 0xE0-0xFF family: PO/PE/P/M
  switch (op & 7) {
    case 0: // RET cc — 5 T not taken, 11 T taken
      if (!condOk(cpu, cc, parity)) return 5;
      cpu.pc = cpu.pop();
      return 11;
    case 1: { // POP qq
      const v = cpu.pop();
      const sel = (op >> 4) & 3;
      if (sel === 3) cpu.af = v;
      else setPair(cpu, sel, v);
      return 10;
    }
    case 2: // JP cc,nn — 10 T flat (simplification: taken/not taken)
      if (condOk(cpu, cc, parity)) cpu.pc = cpu.fetch16();
      else cpu.fetch16(); // operand still fetched (advances R)
      return 10;
    case 3: // JP nn (only 0xC3 remains after the irregular cases)
      cpu.pc = cpu.fetch16();
      return 10;
    case 4: // CALL cc,nn — 10 T not taken, 17 T taken
      if (!condOk(cpu, cc, parity)) { cpu.fetch16(); return 10; }
      // Fetch the operand before pushing (FAQ breakdown: pc+2 phases, then the
      // push) — after fetch16, PC is the return address.
      { const nn = cpu.fetch16(); cpu.push(cpu.pc); cpu.pc = nn; }
      return 17;
    case 5: { // PUSH qq
      const sel = (op >> 4) & 3;
      cpu.push(sel === 3 ? cpu.af : getPair(cpu, sel));
      return 11;
    }
    case 6: { // ALU A,n
      alu(cpu, (op >> 3) & 7, cpu.fetch());
      return 7;
    }
    default: // RST p — pushes PC, jumps to p*8
      cpu.push(cpu.pc);
      cpu.pc = op & 0x38;
      return 11;
  }
}

/** Execute one main-table opcode. Returns the T-state cost. */
export function execMain(cpu: Z80, op: number): number {
  // Prefixes are intercepted by cpu.step(); guard against direct calls.
  if (op === 0xcb || op === 0xed || op === 0xdd || op === 0xfd) return 4;
  if (op >= 0xc0) return execMisc(cpu, op);
  if (op >= 0x80) return execAluR(cpu, op);
  if (op >= 0x40) return execLdR(cpu, op);
  if ((op & 7) >= 4 && (op & 7) <= 6) return execRn(cpu, op);

  switch (op) {
    case 0x00: return 4; // NOP
    case 0x01: case 0x11: case 0x21: case 0x31: // LD rr,nn
      setPair(cpu, (op >> 4) & 3, cpu.fetch16());
      return 10;
    case 0x02: cpu.write8(cpu.bc, cpu.a); return 7;  // LD (BC),A
    case 0x12: cpu.write8(cpu.de, cpu.a); return 7;  // LD (DE),A
    case 0x03: case 0x13: case 0x23: case 0x33: { // INC rr (no flags)
      const s = (op >> 4) & 3;
      setPair(cpu, s, (getPair(cpu, s) + 1) & 0xffff);
      return 6;
    }
    case 0x07: cpu.rlca(); return 4;
    case 0x08: { // EX AF,AF' — swap both registers; f is masked to the
      // flag nibble (the model's low nibble is always 0).
      const t = cpu.a;
      const tf = cpu.f;
      cpu.a = (cpu.af2 >> 8) & 0xff;
      cpu.f = cpu.af2 & 0xf0;
      cpu.af2 = (t << 8) | (tf & 0xf0);
      return 4;
    }
    case 0x09: case 0x19: case 0x29: case 0x39: // ADD HL,rr
      cpu.addhl(getPair(cpu, (op >> 4) & 3));
      return 6;
    case 0x0a: cpu.a = cpu.read8(cpu.bc); return 7;  // LD A,(BC)
    case 0x1a: cpu.a = cpu.read8(cpu.de); return 7;  // LD A,(DE)
    case 0x0b: case 0x1b: case 0x2b: case 0x3b: { // DEC rr (no flags)
      const s = (op >> 4) & 3;
      setPair(cpu, s, (getPair(cpu, s) - 1) & 0xffff);
      return 6;
    }
    case 0x0f: cpu.rrca(); return 4;
    case 0x10: { // DJNZ n — 8 T not taken, 13 T taken
      const n = signed(cpu.fetch());
      cpu.b = (cpu.b - 1) & 0xff;
      if (cpu.b !== 0) { cpu.pc = (cpu.pc + n) & 0xffff; return 13; }
      return 8;
    }
    case 0x17: cpu.rl(); return 4;
    case 0x18: { // JR n
      const n = signed(cpu.fetch());
      cpu.pc = (cpu.pc + n) & 0xffff;
      return 12;
    }
    case 0x1f: cpu.rr(); return 4;
    case 0x20: case 0x28: case 0x30: case 0x38: { // JR cc,n — 7/12 T
      const n = cpu.fetch();
      if (condOk(cpu, (op >> 3) & 3, false)) {
        cpu.pc = (cpu.pc + signed(n)) & 0xffff;
        return 12;
      }
      return 7;
    }
    case 0x22: { const nn = cpu.fetch16(); cpu.write16(nn, cpu.hl); return 16; } // LD (nn),HL
    case 0x27: cpu.daa(); return 4;
    case 0x2a: { const nn = cpu.fetch16(); cpu.hl = cpu.read16(nn); return 16; } // LD HL,(nn)
    case 0x2f: cpu.cpl(); return 4;
    case 0x32: { const nn = cpu.fetch16(); cpu.write8(nn, cpu.a); return 13; }   // LD (nn),A
    case 0x37: cpu.scf(); return 4;
    case 0x3a: { const nn = cpu.fetch16(); cpu.a = cpu.read8(nn); return 13; }   // LD A,(nn)
    case 0x3f: cpu.ccf(); return 4;
    default: return 4; // unreachable: every non-prefix opcode is handled above
  }
}