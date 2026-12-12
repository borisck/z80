// 0xDD (IX) / 0xFD (IY) prefixes. The prefix byte is consumed by cpu.step();
// this module fetches the following opcode and:
// - handles the DD CB / FD CB sub-prefix (shifts/bits on (IX+d)/(IY+d));
// - re-executes 16-bit IX/IY ops (LD IX,nn / LD (nn),IX / LD IX,(nn) /
//   ADD IX,rr / INC / DEC / EX (SP) / PUSH / POP / JP (IX) / LD SP);
// - re-runs the main-table handler for the LD/ALU/INC/DEC/LD n groups with
//   register-code 6 remapped to (IX+d)/(IY+d);
// - delegates everything else to execMain unchanged.
//
// T-states: the explicit 16-bit cases below have their own published costs;
// instructions re-executed through execMainIdx (the LD/ALU/INC/DEC/LD n
// groups, including non-memory ops delegated within those ranges) cost the
// base cost + 4 T. Everything else is handed to execMain unchanged and keeps
// the unprefixed cost. Simplifications:
// - DD/FD + 0x76 (HALT): executed as a timing-only NOP (4 T); HALT is not
//   reachable through an index prefix on this model.
// - Undefined DD/FD opcodes fall through to execMain, which has a guard for
//   re-encountered prefixes and a NOP-ish default.

import { Z80, F_C, F_H, F_PV, F_X3, F_Y5, F_Z, F_S } from './cpu';
import { alu, execMain, getPair, regOrHL, setRegOrHL } from './opcodes';
import { shiftRotate } from './cb';

function signed(v: number): number {
  return v & 0x80 ? v - 0x100 : v;
}

/** ADD IX,rr / ADD IY,rr — same flags as ADD HL,rr but targeting ix/iy. */
function addhlIdx(cpu: Z80, prefix: 0xdd | 0xfd, rr: number): void {
  const idx = prefix === 0xdd ? cpu.ix : cpu.iy;
  const res = (idx + rr) & 0xffff;
  let fl = cpu.f & F_PV; // C rebuilt from this add (see Z80.addhl)
  if (((idx & 0x0fff) + (rr & 0x0fff)) > 0x0fff) fl |= F_H;
  if (idx + rr > 0xffff) fl |= F_C;
  if (prefix === 0xdd) cpu.ix = res; else cpu.iy = res;
  cpu.f = (fl & ~(F_X3 | F_Y5 | F_Z | F_S)) | cpu.xy(res & 0xff);
}

/** DD CB / FD CB: one shift/rotate/BIT/RES/SET on (IX+d)/(IY+d).
 *  Byte order is DD CB d op — the displacement precedes the op byte. */
function execCbIdx(cpu: Z80, prefix: 0xdd | 0xfd): number {
  const disp = signed(cpu.fetch());
  const cbOp = cpu.fetch();
  const addr = ((prefix === 0xdd ? cpu.ix : cpu.iy) + disp) & 0xffff;
  const v = cpu.read8(addr);

  if (cbOp < 0x40) {
    const { res, carry } = shiftRotate(cbOp >> 3, v, cpu.flag(F_C) ? 1 : 0);
    cpu.write8(addr, res);
    cpu.f = (carry ? F_C : 0) | cpu.zpv(res);
    return 23;
  }

  const bit = (cbOp >> 3) & 7;
  const mask = 1 << bit;
  const kind = cbOp >> 6; // 1 = BIT, 2 = RES, 3 = SET
  if (kind === 1) {
    let fl = cpu.f & F_C;
    fl |= F_H | cpu.xy(v);
    if ((v & mask) === 0) fl |= F_Z | F_PV;
    cpu.f = fl;
  } else {
    cpu.write8(addr, kind === 2 ? v & ~mask : v | mask);
  }
  return 23;
}

/** LD / ALU / INC / DEC / LD n groups with (IX+d) for the (HL) memory slot. */
function execMainIdx(cpu: Z80, prefix: 0xdd | 0xfd, op: number): number {
  // DD/FD 76: timing-only NOP — no displacement byte (see module header).
  if (op === 0x76) return 4;
  // Code 6 in either operand position means the (HL) slot, which becomes
  // (IX+d)/(IY+d); instructions without a memory slot behave as unprefixed.
  // Only the LD/ALU/INC/DEC/LD n groups have a slot: 0x34/0x35/0x36 (rrr
  // field 6), the LD group 0x40-0x7F, and ALU 0x80-0xBF with fn 6. Neighbours
  // like 0x30 (JR NC) / 0x32 (LD (nn),A) / 0x33 (INC SP) / 0x37 (SCF) share
  // the rrr-field value but are not memory ops — they must delegate.
  const usesMemSlot = op === 0x34 || op === 0x35 || op === 0x36 ||
    (op >= 0x80 && op <= 0xbf && (op & 7) === 6) ||
    (op >= 0x40 && op <= 0x7f && ((op & 7) === 6 || ((op >> 3) & 7) === 6));
  if (!usesMemSlot) {
    // Same semantics as the unprefixed instruction, +4 T for the prefix.
    return execMain(cpu, op) + 4;
  }
  const addr = ((prefix === 0xdd ? cpu.ix : cpu.iy) + signed(cpu.fetch())) & 0xffff;
  if (op === 0x34) { cpu.write8(addr, cpu.inc(cpu.read8(addr))); return 23; } // INC (IX+d)
  if (op === 0x35) { cpu.write8(addr, cpu.dec(cpu.read8(addr))); return 23; } // DEC (IX+d)
  if (op === 0x36) { cpu.write8(addr, cpu.fetch()); return 19; }              // LD (IX+d),n
  if (op >= 0x80) { // ALU A,(IX+d)
    alu(cpu, (op >> 3) & 7, cpu.read8(addr));
    return 19;
  }
  // LD group 0x40-0x7F with exactly one memory slot.
  if ((op & 7) === 6) {
    // LD r,(IX+d) — destination register is the rrr field, (op >> 3) & 7.
    setRegOrHL(cpu, (op >> 3) & 7, cpu.read8(addr));
    return 19;
  }
  // LD (IX+d),r — memory is the destination ((op >> 3) & 7 === 6),
  // source register is op & 7. Write through the indexed address directly:
  // setRegOrHL(cpu, 6, …) would target (HL) instead.
  cpu.write8(addr, regOrHL(cpu, op & 7));
  return 19;
}

/** Execute one instruction following a 0xDD (IX) or 0xFD (IY) prefix. */
export function execIndexed(cpu: Z80, prefix: 0xdd | 0xfd): number {
  const op = cpu.fetch();
  const getIdx = (): number => (prefix === 0xdd ? cpu.ix : cpu.iy);
  const setIdx = (v: number): void => { if (prefix === 0xdd) cpu.ix = v; else cpu.iy = v; };

  if (op === 0xcb) return execCbIdx(cpu, prefix); // DD CB / FD CB sub-prefix

  switch (op) {
    case 0x21: // LD IX,nn (10 T base + 4 prefix)
      setIdx(cpu.fetch16());
      return 14;
    case 0x22: { // LD (nn),IX (16 T base + 4 prefix)
      const nn = cpu.fetch16();
      cpu.write16(nn, getIdx());
      return 20;
    }
    case 0x2a: { // LD IX,(nn)
      const nn = cpu.fetch16();
      setIdx(cpu.read16(nn));
      return 20;
    }
    case 0x09: case 0x19: case 0x39: // ADD IX,BC / DE / SP
      addhlIdx(cpu, prefix, getPair(cpu, (op >> 4) & 3));
      return 15;
    case 0x29: // ADD IX,IX — the rrr field would select HL, not the index
      addhlIdx(cpu, prefix, getIdx());
      return 15;
    case 0x23: // INC IX (no flags)
      setIdx((getIdx() + 1) & 0xffff);
      return 23;
    case 0x2b: // DEC IX (no flags)
      setIdx((getIdx() - 1) & 0xffff);
      return 23;
    case 0xe1: { // POP IX
      setIdx(cpu.pop());
      return 14;
    }
    case 0xe3: { // EX (SP),IX
      const mem = cpu.read16(cpu.sp);
      cpu.write16(cpu.sp, getIdx());
      setIdx(mem);
      return 23;
    }
    case 0xe5: // PUSH IX
      cpu.push(getIdx());
      return 15;
    case 0xe9: // JP (IX) / JP (IY) — jump through the index register (8 T)
      cpu.pc = getIdx();
      return 8;
    case 0xf9: // LD SP,IX
      cpu.sp = getIdx();
      return 10;
  }

  if (op === 0x34 || op === 0x35 || op === 0x36 ||
      (op >= 0x40 && op <= 0x7f) || (op >= 0x80 && op <= 0xbf)) {
    return execMainIdx(cpu, prefix, op);
  }

  return execMain(cpu, op); // everything else: unaffected by the prefix
}