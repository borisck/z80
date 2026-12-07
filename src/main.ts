// UI wiring — PLAN.md M4, substep A: initial load + render pipeline.
//
// Boots the debugger: prefills #source with a starter program, assembles it,
// loads the image at its origin, parks PC there, and renders the full state —
// registers (incl. the alternate set), flag chips, misc (I/R/IM/SP/PC/halted/
// T), the memory + disassembly window around PC, assembler output and status.
// Substep B adds the interactive layer on top: button handlers (assemble /
// reset / step / run), click-to-toggle breakpoints, .executed byte tagging as
// instructions run, and the td.pair change warning. The render hooks those
// need already exist here: the executed/breakpoint sets the memory renderer
// honors, and the data-addr attributes on every row.
//
// Design rules (PLAN): the UI stays dumb — no state lives in the DOM; every
// pane renders from CPU state + the last assemble result through renderAll().
// Instruction lengths and label names come from the shared opcode table via
// disasmRange() (M3.3) — nothing is re-derived here.
//
// Number formats: register/flag/misc panes show bare lowercase hex (4 digits
// for 16-bit, 2 for 8-bit); the disassembly column keeps the table's
// '00h'/'8000h' style with label resolution (M3.2), as rendered by
// disasmRange().

import { Z80 } from './cpu/cpu';
import { assemble, DEFAULT_ORIGIN } from './asm/assembler';
import type { AssembleResult } from './asm/assembler';
import { disasmRange } from './disasm';
import type { RangeEntry } from './disasm';

// ---- DOM ----------------------------------------------------------------------

function req<T extends HTMLElement>(selector: string): T {
  const el = document.querySelector(selector) as T | null;
  if (!el) throw new Error(`UI wiring: missing element ${selector}`);
  return el;
}

const sourceEl = req<HTMLTextAreaElement>('#source');
const asmOutEl = req<HTMLElement>('#asm-out');
const registersEl = req<HTMLTableElement>('#registers');
const flagsEl = req<HTMLElement>('#flags');
const miscEl = req<HTMLElement>('#misc');
const memViewEl = req<HTMLElement>('#mem-view');
const statusEl = req<HTMLElement>('#status');

// ---- session state (no state lives in the DOM — PLAN design rule) ------------

const cpu = new Z80();

/** Symbol table from the last successful assemble (disasm label resolution). */
let labels: Map<string, number> = new Map();
/** Load address of the current image; PC starts there. */
let origin = DEFAULT_ORIGIN;
/** Length of the loaded program in bytes (the disasm sweep range). */
let progLen = 0;
/** Addresses of executed bytes (rendered via .executed); cleared on load.
 *  Marking happens as instructions execute — M4 substep B. */
const executed = new Set<number>();
/** Breakpoint addresses (rendered via .bp row markers); click-toggling is
 *  substep B. */
const breakpoints = new Set<number>();
/** Accumulated T-states; step()/run accumulate them — substep B. */
let tStates = 0;

// ---- formatting helpers ---------------------------------------------------------

const hex2 = (v: number): string => (v & 0xff).toString(16).padStart(2, '0');
const hex4 = (v: number): string => (v & 0xffff).toString(16).padStart(4, '0');

/** Escape text that lands inside innerHTML (memory bytes, assembler messages). */
function escapeHtml(s: string): string {
  return s.replace(/[&<>]/g, (c) => (c === '&' ? '&amp;' : c === '<' ? '&lt;' : '&gt;'));
}

// ---- renderers --------------------------------------------------------------------

/** Flag chips, bit 7 → bit 0 (S Z Y H X V N C); X/Y are the undocumented bits. */
const FLAG_LABELS = ['S', 'Z', 'Y', 'H', 'X', 'V', 'N', 'C'] as const;

function renderRegisters(): void {
  const rows: ReadonlyArray<readonly [string, number]> = [
    ['AF', cpu.af], ['BC', cpu.bc], ['DE', cpu.de], ['HL', cpu.hl],
    ["AF'", cpu.af2], ["BC'", cpu.bc2], ["DE'", cpu.de2], ["HL'", cpu.hl2],
  ];
  registersEl.innerHTML = rows
    .map(([name, v]) => `<tr><td class="name">${name}</td><td class="val">${hex4(v)}</td></tr>`)
    .join('');
  // Substep B: td.pair warning class when a pair's low byte changed.
}

function renderFlags(): void {
  flagsEl.innerHTML = FLAG_LABELS.map((lab, i) => {
    const set = (cpu.f & (1 << (7 - i))) !== 0;
    return `<div class="flag ${set ? 'set' : 'clear'}">` +
      `<div class="bit">${set ? 1 : 0}</div><div class="lab">${lab}</div></div>`;
  }).join('');
}

function renderMisc(): void {
  miscEl.textContent =
    `I ${hex2(cpu.i)}  R ${hex2(cpu.r)}  IM ${cpu.im}  ` +
    `SP ${hex4(cpu.sp)}  PC ${hex4(cpu.pc)}  ` +
    `halted ${cpu.halted ? 'yes' : 'no'}  T ${tStates}`;
}

/** Memory window: 16 rows × 16 bytes, centred so the PC row is row 8. */
const MEM_ROWS = 16;
const MEM_COLS = 16;

function renderMemory(): void {
  const pcRow = cpu.pc & 0xfff0;
  const start = (pcRow - (MEM_ROWS / 2 - 1) * MEM_COLS) & 0xffff;

  // Instruction map: one linear sweep of the loaded program through the M3.3
  // range API — addr → the instruction that STARTS there. Rows outside the
  // program (or past an instruction's first byte) show no disassembly text;
  // their bytes still render, so the pane never shows a hole.
  const instrAt = new Map<number, RangeEntry>();
  if (progLen > 0) {
    const end = (origin + progLen) & 0xffff;
    for (const e of disasmRange((a) => cpu.read8(a), origin, end, labels)) {
      instrAt.set(e.addr, e);
    }
  }

  const rows: string[] = [];
  for (let r = 0; r < MEM_ROWS; r++) {
    const rowAddr = (start + r * MEM_COLS) & 0xffff;
    let bytes = '';
    let ascii = '';
    let isBpRow = false;
    let isExecRow = false;
    for (let k = 0; k < MEM_COLS; k++) {
      const addr = (rowAddr + k) & 0xffff;
      const b = cpu.read8(addr);
      if (k > 0) bytes += ' ';
      bytes += addr === cpu.pc ? `<span class="cur">${hex2(b)}</span>` : hex2(b);
      ascii += b >= 0x20 && b <= 0x7e ? escapeHtml(String.fromCharCode(b)) : '.';
      if (breakpoints.has(addr)) isBpRow = true;
      if (executed.has(addr)) isExecRow = true;
    }
    const dis = instrAt.get(rowAddr)?.text;
    const cls = 'mrow' + (rowAddr === pcRow ? ' pc' : '') +
      (isBpRow ? ' bp' : '') + (isExecRow ? ' executed' : '');
    rows.push(
      `<div class="${cls}" data-addr="${hex4(rowAddr)}">` +
      `<span class="addr">${hex4(rowAddr)}:</span>` +
      `<span class="bytes">${bytes}</span>` +
      `<span class="ascii">${ascii}</span>` +
      `<span class="dis">${dis === undefined ? '' : escapeHtml(dis)}</span>` +
      `</div>`,
    );
  }
  memViewEl.innerHTML = rows.join('');
}

function renderAll(): void {
  renderRegisters();
  renderFlags();
  renderMisc();
  renderMemory();
}

// ---- load pipeline ----------------------------------------------------------------

const STARTER = `\
; Z80 starter — sums 1..10 into HL, then halts.
; Expected: HL = 0037h (55) when the halt is reached.
; The buttons are wired in M4 substep B; the program loads on start.
        org 0x8000
start:  ld   hl, 0
        ld   bc, 10
loop:   add  hl, bc
        dec  bc
        ld   a, b
        or   c
        jr   nz, loop
        halt
`;

function renderAsmOut(result: AssembleResult): void {
  if (result.errors.length === 0) {
    asmOutEl.innerHTML =
      `<div class="ok">assembled OK — ${result.bytes.length} bytes at ${hex4(result.origin)}</div>`;
  } else {
    asmOutEl.innerHTML = result.errors
      .map((e) => `<div class="err">${e.line}:${e.col}: ${escapeHtml(e.message)}</div>`)
      .join('');
  }
}

/**
 * Assemble #source and — when it is clean — load it: fresh CPU, image at
 * result.origin, PC parked there, executed/T counters reset. On errors the
 * previous state is kept and the diagnostics go to #asm-out + #status (the
 * assembler's contract: never load a best-effort image).
 */
function loadProgram(): void {
  const result = assemble(sourceEl.value);
  renderAsmOut(result);
  if (result.errors.length > 0) {
    const n = result.errors.length;
    statusEl.textContent = `${n} assembler error${n === 1 ? '' : 's'} — program not loaded`;
    return;
  }
  cpu.reset();
  cpu.mem.set(result.bytes, result.origin);
  origin = result.origin;
  progLen = result.bytes.length;
  labels = result.labels;
  cpu.pc = origin;
  executed.clear();
  tStates = 0;
  statusEl.textContent = `loaded ${progLen} bytes at ${hex4(origin)}`;
  renderAll();
}

// ---- boot (module scripts are deferred, so the DOM is ready here) ----------------

sourceEl.value = STARTER;
loadProgram();