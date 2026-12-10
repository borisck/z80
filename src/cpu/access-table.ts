// Per-instruction access-point table (PLAN-zxspectrum.md M11.1).
//
// Data transcription of the comp.sys Sinclair 48K FAQ "Instruction Breakdown"
// table (worldofspectrum.org/faq/reference/48kreference.htm). Notation:
//   pc:N  an N-T phase at the program counter (opcode/operand fetch)
//   hl:N / de:N / ii+n:N / sp:N ...  an N-T phase at the addressed memory
//   IO    a 4-T I/O transfer (the FAQ gives no number; I/O cycles are 4 T)
//   [..]  conditional / taken-path phases — modelled as trailing phases that
//         are simply never consumed when the branch is not taken
//   x N   N repeated phases
// A phase is either a bus access ('mem'/'io' — the FAQ's (write) markers are
// documentary: contention depends on the address, not the direction) or pure
// time filler. The CPU walks the row of the current instruction's byte path,
// querying the machine's waitCycles() at each access phase's absolute T-state;
// the row is the single source of truth for access *placement*. T-cost
// authority stays with the handlers' return values (M10 contract).
//
// FAQ quirks preserved verbatim (M11.2 consistency checks must tolerate):
// - "ADD HL,dd: pc:11" contradicts the published 6 T cost (handler: 6).
// - "BIT b,(ii+n)" row is missing its leading "pc:4" (sums to 20 with it).
// - NEG shares the 8-T "pc:4,pc+1:4" row; this NEG handler costs 15 T.
// - IN A,(n)/OUT (n),A: row sums to 11 T, handlers cost 13 T.
// - Undefined ED opcodes: 4-T handler stubs placed with the 8-T row.
// - ED repeat forms (LDIR/CPIR/...): the handlers loop internally, so only the
//   first iteration's accesses get phases (the FAQ's bracketed "x 5" filler is
//   the per-iteration cost); later iterations run with an exhausted plan.
// - LDI's (DE) write is the FAQ's first "de:1" (marked 'mem' here); the
//   second "de:1" is treated as filler.
// - DD CB BIT b,(ii+n): handler 23 T vs FAQ row sum 20 (shift/RES/SET: 23 ✓).
// - DD/FD delegation of pc:5 rows (DJNZ etc.) places the second fetch at 4 T.

export interface AccessPhase {
  /** T-states this phase consumes. */
  dur: number;
  /** Marks a bus access at the phase's start; absent = pure-time filler. */
  access?: 'mem' | 'io';
  /**
   * Runtime-only (never set by the table data): invoked by fetch() after this
   * phase is consumed, with the fetched byte. Used to install rows keyed by
   * the byte just fetched (the CB/ED opcode, the indexed opcode, ...).
   */
  after?: (byte: number) => void;
}

export type AccessRow = AccessPhase[];

const m = (dur: number): AccessPhase => ({ dur, access: 'mem' });
const io = (dur: number): AccessPhase => ({ dur, access: 'io' });
const f = (dur: number): AccessPhase => ({ dur });
const rep = (n: number, ph: AccessPhase): AccessPhase[] => {
  const r: AccessPhase[] = [];
  for (let i = 0; i < n; i++) r.push(ph);
  return r;
};

const PC4 = m(4); // the universal opcode-fetch phase (M1 = 4 T)

/** Total T of a row — for the M11.2 handler-vs-table consistency checks. */
export function rowT(row: AccessRow): number {
  let t = 0;
  for (const ph of row) t += ph.dur;
  return t;
}

// ---- main table --------------------------------------------------------------
function buildMain(): AccessRow[] {
  const T: AccessRow[] = [];
  const put = (op: number, row: AccessRow): void => { T[op] = row; };

  const R4: AccessRow = [PC4]; // pc:4 — no accesses beyond the opcode fetch
  const RSS: AccessRow = [PC4, m(3)]; // pc:4,ss:3 — one (HL)/(BC)/(DE) access
  const RN: AccessRow = [PC4, m(3)]; // pc:4,pc+1:3 — LD r,n / ALU A,n
  const RNN: AccessRow = [PC4, m(3), m(3)]; // pc:4,pc+1:3,pc+2:3 — nn operand
  const R6: AccessRow = [m(6)]; // pc:6 — INC/DEC rr, LD SP,HL
  const RPUSH: AccessRow = [m(5), m(3), m(3)]; // pc:5,sp-1:3,sp-2:3
  const RPOP: AccessRow = [PC4, m(3), m(3)]; // pc:4,sp:3,sp+1:3
  const CALLROW: AccessRow = [PC4, m(3), m(3), f(1), m(3), m(3)];
  const JRROW: AccessRow = [PC4, m(3), ...rep(5, f(1))];

  // LD rr,nn / JP nn / JP cc,nn (JP cc fetches the operand on both paths).
  for (const op of [0x01, 0x11, 0x21, 0x31, 0xc2, 0xca, 0xd2, 0xda,
                    0xe2, 0xea, 0xf2, 0xfa, 0xc3]) put(op, RNN);
  // LD (BC/DE),A and LD A,(BC/DE).
  for (const op of [0x02, 0x12, 0x0a, 0x1a]) put(op, RSS);
  // LD group 0x40-0x7F: (HL) slot in either operand position; 0x76 = HALT.
  for (let op = 0x40; op <= 0x7f; op++) {
    if (op !== 0x76 && ((op & 7) === 6 || ((op >> 3) & 7) === 6)) put(op, RSS);
  }
  // LD r,n (0x06..0x3E) and ALU A,n (0xC6..0xFE); ALU A,(HL) = RSS row.
  for (let op = 0x06; op <= 0x3e; op += 8) put(op, RN);
  for (let op = 0xc6; op <= 0xfe; op += 8) put(op, RN);
  for (let op = 0x86; op <= 0xbe; op += 8) put(op, RSS);
  // LD (HL),n: pc:4,pc+1:3,hl:3 (fetch n, then the write).
  put(0x36, [PC4, m(3), m(3)]);
  // INC/DEC rr, LD SP,HL.
  for (const op of [0x03, 0x13, 0x23, 0x33, 0x0b, 0x1b, 0x2b, 0x3b, 0xf9]) put(op, R6);
  // ADD HL,dd — FAQ row "pc:11" (handler: 6 T; quirk documented above).
  for (const op of [0x09, 0x19, 0x29, 0x39]) put(op, [m(11)]);
  // LD A,(nn) / LD (nn),A: pc:4,pc+1:3,pc+2:3,nn:3.
  for (const op of [0x32, 0x3a]) put(op, [PC4, m(3), m(3), m(3)]);
  // LD HL,(nn) / LD (nn),HL — unprefixed 0x22/0x2A only (ED forms differ).
  for (const op of [0x22, 0x2a]) put(op, [PC4, m(3), m(3), m(3), m(3)]);
  // INC/DEC (HL): pc:4,hl:3,hl:1,hl(write):3.
  for (const op of [0x34, 0x35]) put(op, [PC4, m(3), f(1), m(3)]);
  // RET cc: pc:5,[sp:3,sp+1:3] (bracket = taken path; not-taken stops early).
  for (const op of [0xc0, 0xc8, 0xd0, 0xd8, 0xe0, 0xe8, 0xf0, 0xf8]) put(op, [m(5), m(3), m(3)]);
  // POP qq / RET: skip the irregulars sharing the op&7===1 slots.
  for (let op = 0xc1; op <= 0xf9; op += 8) {
    if (op !== 0xd9 && op !== 0xe9 && op !== 0xf9) put(op, RPOP);
  }
  // PUSH qq (0xcd = CALL, 0xed/0xfd = prefixes — placed elsewhere / fallback).
  for (const op of [0xc5, 0xd5, 0xe5, 0xf5]) put(op, RPUSH);
  // CALL nn / CALL cc,nn: operand fetches, then the taken-path push.
  for (let op = 0xc4; op <= 0xfc; op += 8) put(op, CALLROW);
  put(0xcd, CALLROW);
  // RST n: same shape as PUSH.
  for (let op = 0xc7; op <= 0xff; op += 8) put(op, RPUSH);
  // JR n / JR cc,n: pc:4,pc+1:3,[pc+1:1 x 5].
  for (const op of [0x18, 0x20, 0x28, 0x30, 0x38]) put(op, JRROW);
  // DJNZ n: pc:5,pc+1:3,[pc+1:1 x 5].
  put(0x10, [m(5), m(3), ...rep(5, f(1))]);
  // EX (SP),HL: pc:4,sp:3,sp+1:4,sp(write):3,sp+1(write):3,sp+1(write):1 x 2.
  put(0xe3, [PC4, m(3), m(4), m(3), m(3), f(1), f(1)]);
  // IN A,(n) / OUT (n),A: pc:4,pc+1:3,IO (row 11 T; handlers 13 T).
  for (const op of [0xdb, 0xd3]) put(op, [PC4, m(3), io(4)]);
  // Everything else (NOP, EXX, rotates, LD r,r', ALU A,r, INC/DEC r, HALT,
  // prefix bytes, irregulars): pc:4 only.
  for (let op = 0; op < 256; op++) if (!T[op]) T[op] = R4;
  return T;
}
// ---- 0xCB table ---------------------------------------------------------------
// Rows are keyed by the byte fetched after the 0xCB prefix. Register operands:
// "pc:4,pc+1:4". (HL) operands add "hl:3,hl:1" and, for everything except BIT,
// "hl(write):3" (the FAQ's "sro (HL)" row covers the shift/rotate group).
function buildCb(): AccessRow[] {
  const T: AccessRow[] = [];
  const RREG: AccessRow = [PC4, m(4)];
  const RHL: AccessRow = [PC4, m(4), m(3), f(1), m(3)];
  const RHLBIT: AccessRow = [PC4, m(4), m(3), f(1)];
  for (let op = 0; op < 256; op++) {
    const isHL = (op & 7) === 6;
    const isBIT = op >= 0x40 && ((op >> 6) & 3) === 1;
    T[op] = isHL ? (isBIT ? RHLBIT : RHL) : RREG;
  }
  return T;
}

// ---- 0xED table ---------------------------------------------------------------
// Rows are keyed by the byte fetched after the 0xED prefix.
function buildEd(): AccessRow[] {
  const T: AccessRow[] = [];
  const put = (op: number, row: AccessRow): void => { T[op] = row; };

  const RIO: AccessRow = [PC4, m(4), io(4)]; // IN/OUT (C): pc:4,pc+1:4,IO
  const RADCSBC: AccessRow = [PC4, m(11)]; // ADC/SBC HL,rr: "pc:4,pc+1:11"
  const RLDNN: AccessRow = [PC4, m(4), m(3), m(3), m(3), m(3)]; // LD (nn),dd
  const R8: AccessRow = [PC4, m(4)]; // NEG / IM / undefined stubs
  const RAI: AccessRow = [PC4, m(5)]; // LD A,I / LD A,R / LD I,A / LD R,A
  const RRETN: AccessRow = [PC4, m(4), m(3), m(3)]; // RETN / RETI
  const RRLD: AccessRow = [PC4, m(4), m(3), f(1), f(1), f(1), f(1), m(3)];
  const RLDI: AccessRow = [PC4, m(4), m(3), m(3), m(1), f(1)]; // LDI/LDD family
  const RCPI: AccessRow = [PC4, m(4), m(3), f(1), f(1), f(1), f(1), f(1)];
  const RINI: AccessRow = [PC4, m(5), io(4), m(3)]; // INI/IND family
  const ROUT: AccessRow = [PC4, m(5), m(3), io(4)]; // OUTI/OUTD family

  for (const op of [0x40, 0x48, 0x50, 0x58, 0x60, 0x68, 0x70, 0x78]) put(op, RIO);
  for (const op of [0x41, 0x49, 0x51, 0x59, 0x61, 0x69, 0x79]) put(op, RIO);
  for (const op of [0x42, 0x52, 0x62, 0x72, 0x4a, 0x5a, 0x6a, 0x7a]) put(op, RADCSBC);
  for (const op of [0x43, 0x53, 0x63, 0x73, 0x4b, 0x5b, 0x6b, 0x7b]) put(op, RLDNN);
  for (const op of [0x44, 0x46, 0x56, 0x5e]) put(op, R8); // NEG, IM 0/1/2
  for (const op of [0x45, 0x4d]) put(op, RRETN);
  for (const op of [0x47, 0x4f, 0x57, 0x5f]) put(op, RAI);
  for (const op of [0x67, 0x6f]) put(op, RRLD); // RLD / RRD
  for (const op of [0xa0, 0xa8, 0xb0, 0xb8]) put(op, RLDI);
  for (const op of [0xa1, 0xa9, 0xb1, 0xb9]) put(op, RCPI);
  for (const op of [0xa2, 0xaa, 0xb2, 0xba]) put(op, RINI);
  for (const op of [0xa3, 0xab, 0xb3, 0xbb]) put(op, ROUT);
  // Undefined ED opcodes: the handler is a 4-T stub with no accesses; place the
  // fetch with the generic 8-T row (handler T-cost still wins).
  for (let op = 0; op < 256; op++) if (!T[op]) T[op] = R8;
  return T;
}

export const MAIN_TABLE: AccessRow[] = buildMain();
export const CB_TABLE: AccessRow[] = buildCb();
export const ED_TABLE: AccessRow[] = buildEd();
