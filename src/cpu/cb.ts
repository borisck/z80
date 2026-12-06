// 0xCB prefix: shifts/rotates (0x00-0x3F; rows 0x30-0x37 are the
// undocumented SLL) and BIT/RES/SET (0x40-0xFF).
// cpu.step() fetches the 0xCB byte; execCb() fetches the opcode byte.
//
// T-states (commonly published tables): register operand 8 T; (HL) operand
// 15 T for shifts/rotates/RES/SET and 12 T for BIT.

import { Z80, F_C, F_H, F_Z, F_PV } from './cpu';
import { regOrHL, setRegOrHL } from './opcodes';

/** Shift/rotate on one operand; returns the shifted-out carry bit. */
export function shiftRotate(group: number, v: number, carryIn: number): { res: number; carry: number } {
  switch (group) {
    case 0: { // RLC
      const carry = (v >> 7) & 1;
      return { res: ((v << 1) | carry) & 0xff, carry };
    }
    case 1: { // RRC
      const carry = v & 1;
      return { res: ((v >> 1) | (carry << 7)) & 0xff, carry };
    }
    case 2: { // RL — through the C flag
      return { res: ((v << 1) | carryIn) & 0xff, carry: (v >> 7) & 1 };
    }
    case 3: { // RR — through the C flag
      return { res: ((v >> 1) | (carryIn << 7)) & 0xff, carry: v & 1 };
    }
    case 4: // SLA
      return { res: (v << 1) & 0xff, carry: (v >> 7) & 1 };
    case 5: // SRA — keeps bit 7
      return { res: ((v >> 1) | (v & 0x80)) & 0xff, carry: v & 1 };
    case 6: // SLL (a.k.a. SL1, undocumented): shift left with bit 0 set to 1
      return { res: ((v << 1) | 1) & 0xff, carry: (v >> 7) & 1 };
    case 7: // SRL
      return { res: v >> 1, carry: v & 1 };
    default:
      return { res: v, carry: 0 }; // unreachable: op < 0x40 gives groups 0-7
  }
}

/** Execute the byte following a 0xCB prefix. Returns the T-state cost. */
export function execCb(cpu: Z80): number {
  const op = cpu.fetch();
  const code = op & 7; // 0-7: B C D E H L (HL) A
  const isHL = code === 6;

  if (op < 0x40) {
    // Shifts/rotates: group = op >> 3 (0 RLC, 1 RRC, 2 RL, 3 RR, 4 SLA,
    // 5 SRA, 6 SLL, 7 SRL). Flags: C = last bit shifted out, H = N = 0,
    // Z/S/PV (+ undocumented X/Y) from the result.
    const { res, carry } = shiftRotate(op >> 3, regOrHL(cpu, code), cpu.flag(F_C) ? 1 : 0);
    setRegOrHL(cpu, code, res);
    cpu.f = (carry ? F_C : 0) | cpu.zpv(res);
    return isHL ? 15 : 8;
  }

  const bit = (op >> 3) & 7;
  const mask = 1 << bit;
  const kind = op >> 6; // 1 = BIT, 2 = RES, 3 = SET
  const v = regOrHL(cpu, code);

  if (kind === 1) {
    // BIT b,(r): Z set iff the bit is clear (PV mirrors Z), H set, N reset,
    // C preserved, X/Y copied from bits 3/5 of the operand.
    let fl = cpu.f & F_C;
    fl |= F_H | cpu.xy(v);
    if ((v & mask) === 0) fl |= F_Z | F_PV;
    cpu.f = fl;
    return isHL ? 12 : 8;
  }

  // RES/SET: no flags affected.
  setRegOrHL(cpu, code, kind === 2 ? v & ~mask : v | mask);
  return isHL ? 15 : 8;
}