// Core Z80 CPU state and shared helpers.
// Handler modules (opcodes.ts, cb.ts, ed.ts, idx.ts) import type { Z80 } and
// operate on public members directly.

import { execMain } from './opcodes';
import { execCb } from './cb';
import { execEd } from './ed';
import { execIndexed } from './idx';
import { Bus, FlatBus } from './bus';
import { AccessPhase, AccessRow, MAIN_TABLE, CB_TABLE, ED_TABLE } from './access-table';

// 8-bit register codes used by r(i)/rw(i, v)
export const REG_B = 0, REG_C = 1, REG_D = 2, REG_E = 3, REG_H = 4, REG_L = 5;
export const REG_F = 6, REG_A = 7;

// Flag bit positions (bit 7 = sign down to bit 0 = carry)
export const F_C = 0x01, F_N = 0x02, F_PV = 0x04, F_X3 = 0x08;
export const F_H = 0x10, F_Y5 = 0x20, F_Z = 0x40, F_S = 0x80;

export class Z80 {
  mem = new Uint8Array(0x10000);

  // 8-bit registers
  a = 0; f = 0;
  b = 0; c = 0; d = 0; e = 0; h = 0; l = 0;

  // 16-bit registers
  ix = 0; iy = 0; sp = 0; pc = 0;
  i = 0; r = 0;
  im = 0; // interrupt mode 0/1/2

  // Alternate register set
  af2 = 0; bc2 = 0; de2 = 0; hl2 = 0;

  halted = false;

  // ---- machine bus + interrupt system (M10.1) ------------------------------
  /**
   * The bus every memory/IO access goes through. Default: the flat 64K array
   * (identical behaviour to pre-M10). A machine replaces this with its own
   * Bus (maps, ULA, devices).
   */
  bus: Bus = new FlatBus(this.mem);

  /** Absolute T-state counter; accumulated by step(), cleared by reset(). */
  tStates = 0;

  // Interrupt flip-flops and lines (PLAN-zxspectrum.md "CPU core changes").
  /** IFF1: maskable-interrupt enable sampled at instruction boundaries. */
  iff1 = false;
  /** IFF2: saved copy read by LD A,I / LD A,R (PV) and restored by RETN/RETI. */
  iff2 = false;
  /** Latched /INT line: set by the machine (e.g. ULA), cleared on acceptance. */
  intLine = false;
  /** Latched /NMI line: set by the machine, cleared on acceptance. */
  nmiLine = false;
  /**
   * EI's one-instruction delay: >0 blocks INT acceptance; decremented at the
   * end of every step(). EI sets it to 2 so that exactly one instruction
   * (the one after EI) executes before INTs are accepted — per the FAQ: an
   * INT coincident with a disabled EI "will not occur until after the
   * instruction following the EI".
   */
  eiDelay = 0;

  // ---- access plan (M11.1) ---------------------------------------------------
  /**
   * The current instruction's access-phase row (FAQ Instruction Breakdown,
   * transcribed in access-table.ts). Null while the plan machinery is inert —
   * i.e. whenever the bus has no waitCycles() (FlatBus, every pre-M11 machine):
   * planAccess() then never runs and behaviour is bit-identical to M10.
   */
  plan: AccessPhase[] | null = null;
  /** Index into plan of the phase being consumed next. */
  planCursor = 0;
  /** T offset (from planStepT) at which plan[planCursor] starts. */
  planOffset = 0;
  /** tStates at the start of the current step() — the plan's time origin. */
  planStepT = 0;
  /** Wait cycles the machine added during this step (folded into tStates). */
  planWaits = 0;
  /**
   * after hook of the last consumed access phase, invoked by fetch() with the
   * byte just fetched (runtime-only: installs rows keyed by CB/ED/indexed
   * opcodes; table data never sets it).
   */
  planPendingAfter: ((byte: number) => void) | undefined;

  constructor() {
    this.reset();
  }

  reset(): void {
    this.mem.fill(0);
    this.a = 0; this.f = 0;
    this.b = 0; this.c = 0; this.d = 0; this.e = 0; this.h = 0; this.l = 0;
    this.ix = 0; this.iy = 0; this.sp = 0; this.pc = 0;
    this.i = 0; this.r = 0; this.im = 0;
    this.af2 = 0; this.bc2 = 0; this.de2 = 0; this.hl2 = 0;
    this.halted = false;
    // Interrupt system (M10.1). The bus reference is left alone: FlatBus is
    // stateless over `mem` (already zeroed above); a machine's reset() resets
    // its own bus.
    this.tStates = 0;
    this.iff1 = false; this.iff2 = false;
    this.intLine = false; this.nmiLine = false;
    this.eiDelay = 0;
    // Access plan (M11.1): rebuilt at the start of every step().
    this.plan = null;
    this.planCursor = 0;
    this.planOffset = 0;
    this.planStepT = 0;
    this.planWaits = 0;
    this.planPendingAfter = undefined;
  }

  // ---- register-pair access ----------------------------------------------
  get bc(): number { return (this.b << 8) | this.c; }
  set bc(v: number) { this.b = (v >> 8) & 0xff; this.c = v & 0xff; }
  get de(): number { return (this.d << 8) | this.e; }
  set de(v: number) { this.d = (v >> 8) & 0xff; this.e = v & 0xff; }
  get hl(): number { return (this.h << 8) | this.l; }
  set hl(v: number) { this.h = (v >> 8) & 0xff; this.l = v & 0xff; }

  /** AF as 16 bits: A in the high byte, F (masked) in the low byte. */
  get af(): number { return (this.a << 8) | (this.f & 0xf0); }
  set af(v: number) { this.a = (v >> 8) & 0xff; this.f = v & 0xf0; }

  /** Read an 8-bit register by code (see REG_* constants). */
  getReg(i: number): number {
    switch (i) {
      case REG_B: return this.b;
      case REG_C: return this.c;
      case REG_D: return this.d;
      case REG_E: return this.e;
      case REG_H: return this.h;
      case REG_L: return this.l;
      case REG_F: return this.f & 0xf0;
      default: return this.a;
    }
  }

  /** Write an 8-bit register by code. Index 6 (F) writes only flag bits. */
  setReg(i: number, v: number): void {
    v &= 0xff;
    switch (i) {
      case REG_B: this.b = v; break;
      case REG_C: this.c = v; break;
      case REG_D: this.d = v; break;
      case REG_E: this.e = v; break;
      case REG_H: this.h = v; break;
      case REG_L: this.l = v; break;
      case REG_F: this.f = v & 0xf0; break; // low nibble is always 0
      default: this.a = v; break;
    }
  }

  // ---- flags --------------------------------------------------------------
  flag(bit: number): boolean { return (this.f & bit) !== 0; }

  /** X/Y flag bits copied from bits 3 and 5 of a result byte. */
  xy(v: number): number { return (v & F_X3) | ((v & 0x20) ? F_Y5 : 0); }

  /** Z/S/PV (+ undocumented X/Y) from a result byte, without touching C/N. */
  zpv(v: number): number {
    let fl = this.xy(v);
    if (v & 0x80) fl |= F_S;
    if (v === 0) fl |= F_Z;
    let p = 0, x = v;
    while (x) { p ^= x & 1; x >>= 1; }
    if (p === 0) fl |= F_PV;
    return fl;
  }

  // ---- memory (all access routed through the bus, M10.1) -------------------
  read8(addr: number): number { this.planAccess('mem', addr); return this.bus.read8(addr, this.tStates); }

  read16(addr: number): number {
    return this.read8(addr) | (this.read8((addr + 1) & 0xffff) << 8);
  }

  write8(addr: number, v: number): void { this.planAccess('mem', addr); this.bus.write8(addr, v, this.tStates); }

  write16(addr: number, v: number): void {
    this.write8(addr, v & 0xff);
    this.write8((addr + 1) & 0xffff, (v >> 8) & 0xff);
  }

  /**
   * I/O read; default implementation delegates to the bus (FlatBus: 0xff).
   * The debugger overrides this on the instance for its console port, so the
   * override keeps winning — machines with real devices install a Bus instead.
   */
  portIn(addr: number): number { this.planAccess('io', addr); return this.bus.in8(addr, this.tStates); }
  /** I/O write; default implementation delegates to the bus (FlatBus: discard). */
  portOut(addr: number, v: number): void { this.planAccess('io', addr); this.bus.out8(addr, v, this.tStates); }

  // ---- fetch / stack ------------------------------------------------------
  /** Fetch next byte, incrementing PC and the low 7 bits of R. */
  fetch(): number {
    const v = this.read8(this.pc);
    this.pc = (this.pc + 1) & 0xffff;
    this.r = (this.r & 0x80) | ((this.r + 1) & 0x7f);
    if (this.planPendingAfter) {
      const after = this.planPendingAfter;
      this.planPendingAfter = undefined;
      after(v); // install the row keyed by this byte (CB/ED/indexed opcodes)
    }
    return v;
  }

  fetch16(): number {
    const lo = this.fetch();
    const hi = this.fetch();
    return lo | (hi << 8);
  }

  push(v: number): void {
    this.sp = (this.sp - 1) & 0xffff;
    this.write8(this.sp, (v >> 8) & 0xff);
    this.sp = (this.sp - 1) & 0xffff;
    this.write8(this.sp, v & 0xff);
  }

  pop(): number {
    const lo = this.read8(this.sp);
    this.sp = (this.sp + 1) & 0xffff;
    const hi = this.read8(this.sp);
    this.sp = (this.sp + 1) & 0xffff;
    return lo | (hi << 8);
  }

  // ---- ALU helpers ---------------------------------------------------------
  /** ADD A, b */
  add(a: number, b: number): number {
    const res = (a + b) & 0xff;
    let fl = 0;
    if (((a & 0x0f) + (b & 0x0f)) > 0x0f) fl |= F_H;
    if (a + b > 0xff) fl |= F_C;
    if (((a ^ b) & 0x80) === 0 && ((a ^ res) & 0x80) !== 0) fl |= F_PV;
    this.f = fl | this.zpv(res);
    return res;
  }

  /** ADC A, b — carry taken from the current C flag. */
  adc(a: number, b: number): number {
    const cin = this.flag(F_C) ? 1 : 0;
    const res = (a + b + cin) & 0xff;
    let fl = 0;
    if (((a & 0x0f) + (b & 0x0f) + cin) > 0x0f) fl |= F_H;
    if (a + b + cin > 0xff) fl |= F_C;
    if (((a ^ b) & 0x80) === 0 && ((a ^ res) & 0x80) !== 0) fl |= F_PV;
    this.f = fl | this.zpv(res);
    return res;
  }

  /** SUB A, b (or SBC when borrowIn is 1). */
  sub(a: number, b: number, borrowIn: number = 0): number {
    const borrow = borrowIn & 1;
    const res = (a - b - borrow) & 0xff;
    let fl = F_N;
    if (((a & 0x0f) - (b & 0x0f) - borrow) < 0) fl |= F_H;
    if (a - b - borrow < 0) fl |= F_C;
    if (((a ^ b) & 0x80) !== 0 && ((a ^ res) & 0x80) !== 0) fl |= F_PV;
    this.f = fl | this.zpv(res);
    return res;
  }

  /** CP b — compares A with b, result discarded. */
  cp(a: number, b: number): number {
    this.sub(a, b, 0);
    return a;
  }

  and(a: number, b: number): number {
    const res = a & b;
    this.f = F_H | this.zpv(res); // H always set for logical ops
    return res;
  }

  or_(a: number, b: number): number {
    const res = a | b;
    this.f = this.zpv(res);
    return res;
  }

  xor(a: number, b: number): number {
    const res = a ^ b;
    this.f = this.zpv(res);
    return res;
  }

  inc(v: number): number {
    const res = (v + 1) & 0xff;
    let fl = this.f & (F_C | F_X3 | F_Y5); // preserve C, X, Y (Z/PV recomputed)
    if ((v & 0x0f) === 0x0f) fl |= F_H;
    if (res === 0x80) fl |= F_PV; // overflow only for 0x7f + 1
    this.f = fl | this.zpv(res);
    return res;
  }

  dec(v: number): number {
    const res = (v - 1) & 0xff;
    let fl = this.f & (F_C | F_X3 | F_Y5);
    if ((v & 0x0f) === 0) fl |= F_H;
    if (res === 0x7f) fl |= F_PV;
    this.f = fl | this.zpv(res);
    return res;
  }

  // ---- rotates (A only) ----------------------------------------------------
  rlca(): number {
    const res = ((this.a << 1) | (this.a >> 7)) & 0xff;
    this.f = (this.a & 0x80 ? F_C : 0) | this.xy(res);
    this.a = res;
    return res;
  }

  rrca(): number {
    const res = ((this.a >> 1) | (this.a << 7)) & 0xff;
    this.f = (this.a & 1 ? F_C : 0) | this.xy(res);
    this.a = res;
    return res;
  }

  rl(): number {
    const cin = this.flag(F_C) ? 1 : 0;
    const res = ((this.a << 1) | cin) & 0xff;
    this.f = (this.a & 0x80 ? F_C : 0) | this.xy(res);
    this.a = res;
    return res;
  }

  rr(): number {
    const cin = this.flag(F_C) ? 1 : 0;
    const res = ((this.a >> 1) | (cin << 7)) & 0xff;
    this.f = (this.a & 1 ? F_C : 0) | this.xy(res);
    this.a = res;
    return res;
  }

  // ---- misc arithmetic ------------------------------------------------------
  daa(): void {
    const n = this.flag(F_N);
    const h = this.flag(F_H);
    const cIn = this.flag(F_C);
    let add = 0;
    if (h || (this.a & 0x0f) > 9) add |= 0x06;
    if (cIn || this.a > 0x99) add |= 0x60;
    const a2 = (n ? this.a - add : this.a + add) & 0xff;
    let fl = this.zpv(a2);
    fl &= ~(F_H | F_N | F_C);
    if (n) fl |= F_N;
    if (cIn || this.a > 0x99) fl |= F_C;
    this.a = a2;
    this.f = fl;
  }

  cpl(): void {
    this.a = (~this.a) & 0xff;
    this.f = (this.f & (F_C | F_PV)) | F_H | F_N | this.xy(this.a);
  }

  scf(): void {
    this.f = (this.f & ~(F_H | F_N)) | F_C | this.xy(this.a);
  }

  ccf(): void {
    const c = this.flag(F_C) ? 0 : F_C;
    this.f = (this.f & ~(F_H | F_N | F_C)) | c | this.xy(this.a);
  }

  neg(): void {
    const res = (-this.a) & 0xff;
    let fl = F_N;
    if (res !== 0) fl |= F_C;
    if (res === 0x80) fl |= F_PV;
    this.f = fl | this.zpv(res);
    this.a = res;
  }

  /** ADD HL, rr */
  addhl(rr: number): void {
    const hl = this.hl;
    const res = (hl + rr) & 0xffff;
    // PV preserved; C/H/N are rebuilt from THIS add — C must be the carry-out
    // (a stale C=1 has to be cleared when there is no carry). Keeping the old
    // C (as `f & (F_C|F_PV)` did) makes trial-subtraction loops like the ROM's
    // OUT_SP_1 (add hl,bc / inc a / jr c) run away until an interrupt clears C.
    let fl = this.f & F_PV;
    if (((hl & 0x0fff) + (rr & 0x0fff)) > 0x0fff) fl |= F_H;
    if (hl + rr > 0xffff) fl |= F_C;
    this.hl = res;
    this.f = (fl & ~(F_X3 | F_Y5 | F_S | F_Z)) | this.xy(this.l);
  }

  // ---- access plan machinery (M11.1) -----------------------------------------
  /**
   * Start a new step's plan. Inert unless the bus implements waitCycles() —
   * FlatBus and every pre-M11 machine keep the M10 behaviour exactly (plan
   * stays null, planAccess() is a no-op, step() returns the handler's T).
   * The bootstrap phase covers the opcode fetch (4 T at PC); its after hook
   * installs the row for the fetched byte.
   */
  private planBegin(): void {
    this.planWaits = 0;
    this.planPendingAfter = undefined;
    if (!this.bus.waitCycles) { this.plan = null; return; }
    this.planStepT = this.tStates;
    this.planCursor = 0;
    this.planOffset = 0;
    this.plan = [{
      dur: 4, access: 'mem',
      after: (op: number) => this.planAfterOpcode(op),
    }];
  }

  /** Replace the plan wholesale (interrupt acceptances install their own rows). */
  private planInterrupt(row: AccessPhase[]): void {
    if (!this.bus.waitCycles) return; // planBegin left plan null
    this.plan = row;
    this.planCursor = 0;
    this.planOffset = 0;
    this.planPendingAfter = undefined;
  }

  /**
   * One bus access at `addr`: query the machine for wait cycles at the phase's
   * absolute T-state (planStepT + offset) and fold them into the plan's clock
   * so every later access point shifts accordingly. The address always comes
   * from the bus call itself, never from the table. The machine is asked about
   * the phase's declared kind (the table is the authority; M11.2 checks the
   * table against the handlers' real calls); `kind` is a defensive fallback.
   */
  private planAccess(kind: 'mem' | 'io', addr: number): void {
    const plan = this.plan;
    if (!plan || !this.bus.waitCycles) return;
    // Skip pure-time filler phases.
    while (this.planCursor < plan.length && !plan[this.planCursor]!.access) {
      this.planOffset += plan[this.planCursor]!.dur;
      this.planCursor++;
    }
    if (this.planCursor >= plan.length) return; // exhausted (block-instruction repeats, ...)
    const ph = plan[this.planCursor]!;
    const w = this.bus.waitCycles(ph.access ?? kind, addr, this.planStepT + this.planOffset);
    this.planOffset += ph.dur + w;
    this.planWaits += w;
    this.planCursor++;
    this.planPendingAfter = ph.after;
  }

  /**
   * Eager zero-duration fetch phase for the byte after a CB/ED prefix (or an
   * IM0 acknowledge prefix): the real fetch duration (row[1].dur — 4 T, or
   * 5 T for the ED LD A,I/R family) is added by the hook when the byte
   * arrives, then the row's tail is appended.
   */
  private eagerOp2Phase(tbl: AccessRow[]): AccessPhase {
    return {
      dur: 0, access: 'mem',
      after: (op2: number) => {
        const row = tbl[op2]!; // tables are dense: every byte has a row
        this.planOffset += row[1]!.dur;
        this.plan = this.plan!.slice(0, this.planCursor + 1).concat(row.slice(2));
      },
    };
  }

  /**
   * Bootstrap after hook: the opcode byte just fetched. Normal opcodes get
   * their main-table row (row[0] — the fetch phase that just happened — is
   * skipped via cursor = 1, corrected for rows whose fetch phase is not 4 T).
   * Prefix bytes install an eager fetch phase for the byte they introduce.
   */
  private planAfterOpcode(op: number): void {
    if (op === 0xcb || op === 0xed) {
      this.plan = [this.eagerOp2Phase(op === 0xcb ? CB_TABLE : ED_TABLE)];
      this.planCursor = 0;
      return; // planOffset kept: the op2 fetch starts where the prefix fetch ended
    }
    if (op === 0xdd || op === 0xfd) {
      this.plan = [{
        dur: 4, access: 'mem',
        after: (op2: number) => this.planAfterIndexedPrefix(op2),
      }];
      this.planCursor = 0;
      return;
    }
    const row = MAIN_TABLE[op]!;
    this.plan = row;
    this.planCursor = 1; // row[0] is the opcode-fetch phase that just happened
    this.planOffset += row[0]!.dur - 4; // bootstrap assumed a 4-T fetch phase
  }

  /**
   * The byte after a DD/FD prefix was fetched — mirrors execIndexed's
   * dispatch: the CB sub-prefix gets its indexed row, DD/FD 0x76 is a 4-T NOP
   * (no phases), the LD/ALU/INC/DEC/LD-n memory-slot cases get their indexed
   * rows, and everything else (the explicit 16-bit cases and plain
   * delegations) follows the main row minus its leading fetch phase.
   */
  private planAfterIndexedPrefix(op2: number): void {
    this.planCursor = 0;
    if (op2 === 0xcb) {
      // DD CB d op: disp fetch, op-byte fetch, (IX+d) read, and — for
      // everything but BIT — the (IX+d) write (FAQ "ii+n(write):3").
      this.plan = [
        { dur: 3, access: 'mem' }, // d
        {
          dur: 3, access: 'mem',
          after: (op3: number) => {
            if (op3 < 0x40 || op3 >= 0x80) this.plan!.push({ dur: 3, access: 'mem' });
          },
        },
        { dur: 1 }, { dur: 1 },
        { dur: 3, access: 'mem' }, // (IX+d) read
        { dur: 1 }, // FAQ "ii+n:1"
      ];
      return;
    }
    if (op2 === 0x76) { this.plan = []; return; } // DD/FD 76: timing-only NOP
    const usesMemSlot = op2 === 0x34 || op2 === 0x35 || op2 === 0x36 ||
      (op2 >= 0x80 && op2 <= 0xbf && (op2 & 7) === 6) ||
      (op2 >= 0x40 && op2 <= 0x7f && ((op2 & 7) === 6 || ((op2 >> 3) & 7) === 6));
    if (!usesMemSlot) {
      this.plan = MAIN_TABLE[op2]!.slice(1);
      return;
    }
    const F5: AccessPhase[] = [{ dur: 1 }, { dur: 1 }, { dur: 1 }, { dur: 1 }, { dur: 1 }];
    const d: AccessPhase = { dur: 3, access: 'mem' }; // the displacement fetch
    if (op2 === 0x36) {
      // LD (ii+n),n: fetch n, two filler T, then the write.
      this.plan = [d, { dur: 3, access: 'mem' }, { dur: 1 }, { dur: 1 }, { dur: 3, access: 'mem' }];
    } else if (op2 === 0x34 || op2 === 0x35) {
      // INC/DEC (ii+n): five filler T, read, one filler T, write.
      this.plan = [d, ...F5, { dur: 3, access: 'mem' }, { dur: 1 }, { dur: 3, access: 'mem' }];
    } else if (op2 >= 0x80 || (op2 & 7) === 6) {
      // ALU A,(ii+n) / LD r,(ii+n): five filler T, then the read.
      this.plan = [d, ...F5, { dur: 3, access: 'mem' }];
    } else {
      // LD (ii+n),r: five filler T, then the write.
      this.plan = [d, ...F5, { dur: 3, access: 'mem' }];
    }
  }

  /**
   * IM0 acknowledge: the opcode byte came from the interrupting device during
   * the ack M1 cycle (/IORQ, not /MREQ — never contended), not from a memory
   * fetch at PC. Plan: 1 T of pure-time ack overhead, then the opcode's row
   * with its leading fetch phase demoted to pure time. (A CB/ED/indexed ack
   * byte still fetches its second byte from memory at PC — the M10 model.)
   */
  private planAckOpcode(op: number): void {
    if (!this.bus.waitCycles) return;
    this.planCursor = 0;
    this.planOffset = 0;
    if (op === 0xcb || op === 0xed) {
      this.plan = [{ dur: 1 }, this.eagerOp2Phase(op === 0xcb ? CB_TABLE : ED_TABLE)];
      return;
    }
    if (op === 0xdd || op === 0xfd) {
      this.plan = [
        { dur: 1 },
        { dur: 4, access: 'mem', after: (op2: number) => this.planAfterIndexedPrefix(op2) },
      ];
      return;
    }
    const row = MAIN_TABLE[op]!;
    this.plan = [{ dur: 1 }, { dur: row[0]!.dur }, ...row.slice(1)];
  }

  // ---- dispatch --------------------------------------------------------------
  /**
   * Execute one instruction. Returns the number of T-states consumed.
   *
   * Interrupts are sampled at instruction boundaries (M10.1): NMI first (it
   * is not masked), then maskable INT when IFF1 is set and EI's one-
   * instruction delay has expired. An accepted INT/NMI replaces the next
   * instruction entirely. With no lines asserted (the debugger's case) this
   * is exactly the old fetch-dispatch path.
   */
  step(): number {
    this.planBegin();
    let t: number;
    if (this.nmiLine) {
      t = this.acceptNmi();
    } else if (this.intLine && this.iff1 && this.eiDelay === 0) {
      t = this.acceptInt();
    } else if (this.halted) {
      // HALT: NOP-like 4 T per cycle; INT/NMI above wake the CPU.
      t = 4;
    } else {
      const op = this.fetch();
      switch (op) {
        case 0xcb: t = this.execCbHandler(); break;
        case 0xed: t = this.execEdHandler(); break;
        case 0xdd: t = execIndexed(this, 0xdd); break;
        case 0xfd: t = execIndexed(this, 0xfd); break;
        default: t = execMain(this, op); break;
      }
    }
    // Waits the machine inserted (M11.1) extend this instruction's cost.
    const total = t + this.planWaits;
    if (this.eiDelay > 0) this.eiDelay--;
    this.tStates += total;
    return total;
  }

  private execCbHandler(): number { return execCb(this); }
  private execEdHandler(): number { return execEd(this); }

  // ---- interrupt acceptance (M10.1) ------------------------------------------
  /**
   * The byte a peripheral puts on the data bus during the acknowledge M1
   * cycle (the IM0 opcode / the IM2 low vector byte). A bus without
   * interrupt-capable peripherals (e.g. FlatBus) yields 0xff — "systems that
   * do not utilise this feature end up with FFh".
   */
  private intAckByte(): number {
    return this.bus.intAck ? this.bus.intAck(this.tStates) : 0xff;
  }

  /** R increments once per acknowledge (the ack M1 cycle) — FAQ. */
  private ackIncrementR(): void {
    this.r = (this.r & 0x80) | ((this.r + 1) & 0x7f);
  }

  /**
   * NMI: not maskable. IFF1 is reset, IFF2 is left unchanged (so the handler
   * can RETN to restore the interrupted program's state). PC is pushed,
   * vector 0x0066. 11 T per the FAQ (M1 5 + M2 3 + M3 3).
   */
  private acceptNmi(): number {
    // Access placement (approximation matching the 11-T total): ack M1 pure
    // time, then the two push writes as 3-T memory phases.
    this.planInterrupt([{ dur: 5 }, { dur: 3, access: 'mem' }, { dur: 3, access: 'mem' }]);
    this.nmiLine = false;
    this.iff1 = false;
    this.halted = false; // acceptance leaves the HALT state (wake-up path)
    this.ackIncrementR();
    this.push(this.pc);
    this.pc = 0x0066;
    return 11;
  }

  /**
   * Maskable INT acknowledge. Per the FAQ, "interrupt processing begins by
   * resetting IFF1 and IFF2"; the interrupting device's byte (if any) arrives
   * on the bus during the ack M1. T-costs per the FAQ: IM1 = 13, IM2 = 19.
   */
  private acceptInt(): number {
    this.intLine = false;
    this.iff1 = false;
    this.iff2 = false;
    this.halted = false; // acceptance leaves the HALT state (wake-up path)
    this.ackIncrementR();
    switch (this.im) {
      case 0: {
        // Opcode byte from the bus, executed as a normal opcode. Push-type
        // opcodes (RST/CALL) push the interrupted PC themselves — the single
        // push the hardware perform. Operand fetches read memory at the
        // interrupted PC (M10 simplification; devices feeding operand bytes
        // per the FAQ's CALL-nnnn breakdown are M11/M12 territory). 1 T of
        // ack overhead on top of the opcode's own cost (RST byte: 12 T, the
        // FAQ's IM0 figure).
        const byte = this.intAckByte();
        this.planAckOpcode(byte);
        return 1 + this.execAckOpcode(byte);
      }
      case 2: {
        // Vector = I : bus byte; the 16-bit table entry is the handler.
        // Placement (approximation, 19 T): ack M1 pure time, the two push
        // writes, then the vector lo/hi reads — the handler's call order.
        this.planInterrupt([
          { dur: 5 },
          { dur: 3, access: 'mem' }, { dur: 3, access: 'mem' },
          { dur: 3, access: 'mem' }, { dur: 3, access: 'mem' },
          { dur: 1 }, { dur: 1 },
        ]);
        const vec = this.intAckByte();
        const addr = (this.i << 8) | vec;
        this.push(this.pc);
        this.pc = this.read16(addr);
        return 19;
      }
      default: {
        // IM 1: RST 0x38. Placement (approximation, 13 T): ack M1 pure time,
        // the two push writes, then filler.
        this.planInterrupt([
          { dur: 5 },
          { dur: 3, access: 'mem' }, { dur: 3, access: 'mem' },
          { dur: 2 },
        ]);
        this.push(this.pc);
        this.pc = 0x0038;
        return 13;
      }
    }
  }

  /**
   * Dispatch an IM0 acknowledge byte through the normal opcode machinery
   * (PC unchanged — the byte came from the bus, not from memory).
   */
  private execAckOpcode(op: number): number {
    switch (op) {
      case 0xcb: return execCb(this);
      case 0xed: return execEd(this);
      case 0xdd: return execIndexed(this, 0xdd);
      case 0xfd: return execIndexed(this, 0xfd);
      default: return execMain(this, op);
    }
  }
}