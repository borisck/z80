// UI wiring — PLAN.md M4 (substeps A + B) + M6 polish + M8 source highlight.
//
// Boots the debugger: restores the last source from localStorage (or the first
// built-in example), assembles it, loads the image at its origin, parks PC
// there, and renders the full state — registers (incl. the alternate set),
// flag chips, misc (I/R/IM/SP/PC/halted/T), the memory + disassembly window
// around PC, assembler output, console and status.
//
// Interactive layer (substep B): Assemble/Reset reload the program, Step runs
// one instruction, Run runs until a breakpoint, halt, or the step-limit safety
// cap; clicking a memory row toggles a breakpoint; executed instructions get
// tagged .executed as they run; and register changes are highlighted per byte
// (M7): registers render byte-split (two cells per pair), every byte cell
// that moved since the previous render gets .changed (accent) — A included —
// while a pair whose low byte moved alone still gets the td.pair warning
// (warn colour on the low cell; the classic "meant the whole pair" slip, e.g.
// `inc c` vs `inc bc`; AF/AF' are exempt from the warning — their low byte is
// F, and flag-only changes are the norm, not a warning signal).
//
// M6 polish: keyboard shortcuts (F5 = run, F11 = step); the memory window
// follows PC (re-centres when the PC moves to a new row, keeps the user's
// scroll while the PC sits still); the source persists in localStorage; a
// dropdown loads programs from the built-in example library (src/examples.ts);
// and I/O port CONSOLE_PORT is mapped to the Console pane, so example programs
// can "print" via OUT.
//
// M8: the source pane highlights the line the PC points at — the next
// instruction to execute, the same semantics as the memory pane's .pc row. A
// textarea cannot show per-line styling, so a transparent <pre> backdrop sits
// under it (identical metrics, one shared CSS rule) and tints the current
// line with the memory pane's --pc green. The PC→line mapping is the
// assembler's new lineMap (statement-start address → 1-based source line),
// binary-searched in lineForPc(); the highlight follows PC with a minimal
// scroll only when the *line* changes, and the backdrop mirrors the
// textarea's scroll. Editing keeps the overlay aligned (re-rendered on
// input); the map is stale until the next Assemble — same staleness as the
// memory pane.
//
// Design rules (PLAN): the UI stays dumb — no state lives in the DOM; every
// pane renders from CPU state + the last assemble result through renderAll().
// Instruction lengths and label names come from the shared opcode table via
// disasmOne()/disasmRange() (M3) — nothing is re-derived here.
//
// Number formats: register/flag/misc panes show bare lowercase hex (4 digits
// for 16-bit, 2 for 8-bit); the disassembly column keeps the table's
// '00h'/'8000h' style with label resolution (M3.2), as rendered by
// disasmRange().

import { Z80 } from './cpu/cpu';
import { assemble, DEFAULT_ORIGIN } from './asm/assembler';
import type { AssembleResult } from './asm/assembler';
import { disasmOne, disasmRange } from './disasm';
import type { RangeEntry } from './disasm';
import { EXAMPLES, CONSOLE_PORT } from './examples';
import { regRows, regBytes, regHighlights, renderRegistersHtml } from './ui/registers';
import { renderMiscHtml } from './ui/misc';

// ---- DOM ----------------------------------------------------------------------

function req<T extends HTMLElement>(selector: string): T {
  const el = document.querySelector(selector) as T | null;
  if (!el) throw new Error(`UI wiring: missing element ${selector}`);
  return el;
}

const sourceEl = req<HTMLTextAreaElement>('#source');
const sourceHlEl = req<HTMLElement>('#source-hl');
const asmOutEl = req<HTMLElement>('#asm-out');
const registersEl = req<HTMLTableElement>('#registers');
const flagsEl = req<HTMLElement>('#flags');
const miscEl = req<HTMLElement>('#misc');
const memViewEl = req<HTMLElement>('#mem-view');
const statusEl = req<HTMLElement>('#status');
const btnAssembleEl = req<HTMLButtonElement>('#btn-assemble');
const btnResetEl = req<HTMLButtonElement>('#btn-reset');
const btnStepEl = req<HTMLButtonElement>('#btn-step');
const btnRunEl = req<HTMLButtonElement>('#btn-run');
const examplesEl = req<HTMLSelectElement>('#examples');
const consoleEl = req<HTMLElement>('#console');

// ---- session state (no state lives in the DOM — PLAN design rule) ------------

const cpu = new Z80();

/** Symbol table from the last successful assemble (disasm label resolution). */
let labels: Map<string, number> = new Map();
/** Load address of the current image; PC starts there. */
let origin = DEFAULT_ORIGIN;
/** Length of the loaded program in bytes (the disasm sweep range). */
let progLen = 0;
/** Assembler line map (M8): statement-start address → 1-based source line of
 *  the loaded image, plus its keys sorted for the binary search in lineForPc().
 *  Updated on every successful load. Stale while the source is being edited —
 *  the highlight then still refers to the last *loaded* image until the next
 *  Assemble, the same staleness the memory pane has. */
let lineMap: Map<number, number> = new Map();
let lineMapKeys: number[] = [];
/** The source line (1-based) the backdrop currently highlights, or null.
 *  Drives the follow-PC scroll: only a *change* of line scrolls (M8). */
let lastHlLine: number | null = null;
/** Addresses of executed bytes (rendered via .executed); cleared on load.
 *  Marked as instructions execute — see markExecuted(). */
const executed = new Set<number>();
/** Breakpoint addresses (rendered via .bp row markers); toggled by clicking
 *  rows in #mem-view (wired at the bottom). */
const breakpoints = new Set<number>();
/** Accumulated T-states; step()/run accumulate them. */
let tStates = 0;
/** The 16 register bytes at the previous render, in display order —
 *  [A F B C D E H L, then A' F' B' C' D' E' H' L'] (F/F' masked & 0xf0 like
 *  getReg()/af). The .changed/.pair highlights diff against these. null until
 *  the first render after a load, so loading never highlights. */
let prevRegs: number[] | null = null;

// ---- console pane (M6) ---------------------------------------------------------

/** Console output buffer: bytes OUTed to CONSOLE_PORT accumulate here and are
 *  rendered as text. Capped so a chatty program can't grow it without bound
 *  (the oldest characters fall off the front). */
let consoleText = '';
const CONSOLE_MAX_CHARS = 8192;

/** Append one character to the console and keep the pane scrolled to it. */
function consolePrint(ch: string): void {
  consoleText += ch;
  if (consoleText.length > CONSOLE_MAX_CHARS) {
    consoleText = consoleText.slice(-CONSOLE_MAX_CHARS);
  }
  consoleEl.textContent = consoleText;
  consoleEl.scrollTop = consoleEl.scrollHeight;
}

/** Empty the console (called on every program load). */
function clearConsole(): void {
  consoleText = '';
  consoleEl.textContent = '';
}

// I/O port mapping (M6): the core's default bus discards OUTs and returns
// 0xff on INs; here CONSOLE_PORT becomes the Console pane — writes append a
// character, reads return 0 (no keyboard). Every other port keeps the core
// defaults, so stray OUTs are still ignored. The overrides live on the
// instance, so cpu.reset() never drops them.
cpu.portOut = (addr, v) => {
  if ((addr & 0xffff) === CONSOLE_PORT) consolePrint(String.fromCharCode(v & 0xff));
};
cpu.portIn = (addr) => ((addr & 0xffff) === CONSOLE_PORT ? 0x00 : 0xff);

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
  // Byte-split rows + per-byte change highlight (M7) — the pure logic lives
  // in src/ui/registers.ts (unit-tested in test/registers.test.ts); main.ts
  // keeps the snapshot (prevRegs) and the DOM assignment.
  const rows = regRows(cpu);
  registersEl.innerHTML = renderRegistersHtml(rows, regHighlights(rows, prevRegs));
  prevRegs = regBytes(rows);
}

function renderFlags(): void {
  flagsEl.innerHTML = FLAG_LABELS.map((lab, i) => {
    const set = (cpu.f & (1 << (7 - i))) !== 0;
    return `<div class="flag ${set ? 'set' : 'clear'}">` +
      `<div class="bit">${set ? 1 : 0}</div><div class="lab">${lab}</div></div>`;
  }).join('');
}

function renderMisc(): void {
  // Labelled value grid (M9) — the pure markup lives in src/ui/misc.ts
  // (unit-tested in test/misc.test.ts); main.ts keeps the DOM assignment.
  miscEl.innerHTML = renderMiscHtml(cpu, tStates);
}

/** Memory window: 16 rows × 16 bytes, centred so the PC row is row 8. */
const MEM_ROWS = 16;
const MEM_COLS = 16;

/** The 16-byte row the last render centred on. The window re-centres whenever
 *  the PC moves to a new row — that is how it "follows PC" (M6). When the PC
 *  stayed put and the user has scrolled away (say, to inspect other memory),
 *  their scroll position is kept instead of being reset under them. */
let lastCenterRow: number | null = null;

function renderMemory(): void {
  const pcRow = cpu.pc & 0xfff0;
  const start = (pcRow - (MEM_ROWS / 2 - 1) * MEM_COLS) & 0xffff;
  // Snapshot the scroll before innerHTML is replaced (which resets it): keep
  // it only when the PC didn't move to a new row and the user scrolled away.
  const savedTop = memViewEl.scrollTop;
  const keepScroll = lastCenterRow === pcRow && savedTop !== 0;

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
  memViewEl.scrollTop = keepScroll ? savedTop : 0; // 0 = the PC-centred window
  lastCenterRow = pcRow;
}

// ---- source backdrop (M8) ---------------------------------------------------------

/**
 * Source line (1-based) the PC points at — the next instruction to execute,
 * the same semantics as the memory pane's `.pc` row — or null when the PC is
 * outside `[origin, origin + progLen)` (halted past the end, or before the
 * first byte-owning statement inside an ORG gap with nothing before it).
 *
 * Simplification (documented per PLAN M8): a pc inside a gap *after* the last
 * statement highlights the preceding statement — the largest key ≤ pc; fine
 * at this scale, upgrade to addr+len ranges if it ever misleads.
 */
function lineForPc(pc: number): number | null {
  if (pc < origin || pc >= origin + progLen) return null;
  let lo = 0, hi = lineMapKeys.length - 1, found = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (lineMapKeys[mid]! <= pc) { found = mid; lo = mid + 1; }
    else hi = mid - 1;
  }
  return found < 0 ? null : lineMap.get(lineMapKeys[found]!) ?? null;
}

/** The #source-hl backdrop markup: the current source text, HTML-escaped,
 *  with the target line (1-based) wrapped in `<span class="cur-line">`.
 *  Values are machine-generated apart from the source text, which is escaped
 *  per convention; the span is added after escaping so it stays markup. */
function sourceHighlightHtml(text: string, line: number | null): string {
  const lines = text.split('\n');
  for (let i = 0; i < lines.length; i++) {
    const esc = escapeHtml(lines[i]!);
    lines[i] = line === i + 1 ? `<span class="cur-line">${esc}</span>` : esc;
  }
  return lines.join('\n');
}

/** Scroll the textarea just enough that the highlighted line is fully visible
 *  — the smallest delta up or down, no scroll when it already is. Geometry
 *  comes from the backdrop span: same metrics as the textarea by construction
 *  (shared CSS rule), and offsetTop is layout-based, so the pre's own
 *  (mirrored) scroll does not distort it. */
function ensureLineVisible(): void {
  const span = sourceHlEl.querySelector<HTMLElement>('.cur-line');
  if (!span) return;
  const lineTop = span.offsetTop;
  const lineBottom = lineTop + span.offsetHeight;
  const viewTop = sourceEl.scrollTop;
  const viewBottom = viewTop + sourceEl.clientHeight;
  let top = viewTop;
  if (lineTop < viewTop) top = lineTop;
  else if (lineBottom > viewBottom) top = lineBottom - sourceEl.clientHeight;
  if (top !== viewTop) sourceEl.scrollTop = top;
}

/** Mirror the textarea's scroll onto the backdrop. The backdrop's
 *  overflow: hidden still accepts programmatic scrolling. Called on user
 *  scroll (via the listener) AND synchronously after every backdrop render, so
 *  the follow-PC auto-scroll is aligned immediately — relying on the async
 *  scroll event alone would leave the tint a frame behind the text. */
function syncSourceScroll(): void {
  sourceHlEl.scrollTop = sourceEl.scrollTop;
  sourceHlEl.scrollLeft = sourceEl.scrollLeft;
}

/** Rebuild the backdrop: the source text with the PC's line tinted. Called
 *  from renderAll() and on source input. When the highlighted *line changes*
 *  (the PC moved to another statement), scroll minimally so the line is
 *  visible — mirrors "memory window follows PC" (M6). Same line → no scroll,
 *  so the user's position is kept otherwise (and typing never yanks it). */
function renderSourceHl(): void {
  const line = lineForPc(cpu.pc);
  const changed = line !== lastHlLine;
  lastHlLine = line;
  sourceHlEl.innerHTML = sourceHighlightHtml(sourceEl.value, line);
  // Mirror the textarea's trailing-caret-line quirk (see the .tail CSS rule).
  sourceHlEl.classList.toggle('tail', sourceEl.value.endsWith('\n'));
  if (changed && line !== null) ensureLineVisible();
  syncSourceScroll();
}

function renderAll(): void {
  renderRegisters();
  renderFlags();
  renderMisc();
  renderMemory();
  renderSourceHl();
}

// ---- load pipeline ----------------------------------------------------------------

// The starter program lives in the example library (src/examples.ts, M6); the
// dropdown and the boot path below share it, so there is exactly one copy.
const STARTER = EXAMPLES[0]!.code;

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
  lineMap = result.lineMap;
  lineMapKeys = [...result.lineMap.keys()].sort((a, b) => a - b);
  cpu.pc = origin;
  executed.clear();
  tStates = 0;
  prevRegs = null;
  clearConsole();      // console output belongs to the program that made it
  lastCenterRow = null; // force the memory window to re-centre on the new PC
  statusEl.textContent = `loaded ${progLen} bytes at ${hex4(origin)}`;
  renderAll();
}

// ---- execution control (substep B) -----------------------------------------------

/** Safety cap for Run: a runaway loop (`jr $`-style) can't hang the tab
 *  forever. Generous for a step-through debugger; kept synchronous — even the
 *  full 100k steps (with .executed tagging) finish well inside a frame budget,
 *  so chunking for responsiveness isn't needed. */
const RUN_STEP_LIMIT = 100_000;

/** Tag the bytes of the instruction at `addr` as executed. The length comes
 *  from the shared opcode table via disasmOne() — the disasm module is the
 *  single source of truth for instruction length (PLAN design rule). Tagged
 *  before the step, so a self-modifying write lands on the fetched bytes. */
function markExecuted(addr: number): void {
  const { len } = disasmOne(cpu.mem, addr);
  for (let k = 0; k < len; k++) executed.add((addr + k) & 0xffff);
}

/** One instruction: tag its bytes, accumulate T, report a halt. The caller
 *  re-renders. */
function stepOnce(): void {
  if (cpu.halted) {
    statusEl.textContent = 'CPU halted — assemble or reset to continue';
    return;
  }
  const pc = cpu.pc;
  markExecuted(pc);
  tStates += cpu.step();
  if (cpu.halted) statusEl.textContent = `halted at 0x${hex4(cpu.pc)}`;
}

/** Run until a breakpoint, halt, or RUN_STEP_LIMIT. Breakpoints are checked
 *  *before* each instruction, so a breakpointed instruction never executes.
 *  Ends with renderAll(). */
function runToStop(): void {
  if (cpu.halted) {
    statusEl.textContent = 'CPU halted — assemble or reset to continue';
    return;
  }
  let steps = 0;
  while (!cpu.halted && steps < RUN_STEP_LIMIT && !breakpoints.has(cpu.pc)) {
    markExecuted(cpu.pc);
    tStates += cpu.step();
    steps++;
  }
  if (cpu.halted) {
    statusEl.textContent = `halted at 0x${hex4(cpu.pc)} after ${steps} steps`;
  } else if (breakpoints.has(cpu.pc)) {
    statusEl.textContent = `breakpoint at 0x${hex4(cpu.pc)} after ${steps} steps`;
  } else {
    statusEl.textContent = `step limit (${RUN_STEP_LIMIT}) reached at PC 0x${hex4(cpu.pc)}`;
  }
  renderAll();
}

// ---- event wiring (substep B) --------------------------------------------------------

btnAssembleEl.addEventListener('click', loadProgram);
// PLAN: Reset = CPU reset + reassemble — which is exactly loadProgram().
btnResetEl.addEventListener('click', loadProgram);
btnStepEl.addEventListener('click', () => { stepOnce(); renderAll(); });
btnRunEl.addEventListener('click', runToStop);

// Breakpoints: click a memory row to toggle its address. Delegated on the
// container so the handler survives renderMemory()'s innerHTML rebuild; each
// row carries its address in data-addr.
memViewEl.addEventListener('click', (ev) => {
  const row = (ev.target as HTMLElement).closest('.mrow');
  const addrAttr = row?.getAttribute('data-addr');
  if (typeof addrAttr !== 'string') return;
  const addr = parseInt(addrAttr, 16);
  if (breakpoints.has(addr)) breakpoints.delete(addr);
  else breakpoints.add(addr);
  renderMemory();
});

// ---- M6: source persistence, example library, keyboard shortcuts --------------

const STORAGE_KEY = 'z80-step:source';

/** Last-saved source, or null when nothing is stored (or storage is
 *  unavailable — private mode, denied quota, …). */
function readSavedSource(): string | null {
  try {
    return localStorage.getItem(STORAGE_KEY);
  } catch {
    return null;
  }
}

function saveSource(): void {
  try {
    localStorage.setItem(STORAGE_KEY, sourceEl.value);
  } catch {
    // storage unavailable — persistence is best-effort, editing still works
  }
}

// Persist the source while it is edited (debounced so typing doesn't hammer
// localStorage); the boot path below restores it on the next visit.
let saveTimer: number | undefined;
sourceEl.addEventListener('input', () => {
  renderSourceHl(); // keep the backdrop aligned with the text (M8)
  window.clearTimeout(saveTimer);
  saveTimer = window.setTimeout(saveSource, 250);
});

// Scroll sync (M8): mirror the textarea's scroll onto the backdrop for user
// scrolls. Programmatic scrolls (the follow-PC auto-scroll) are synced
// synchronously inside renderSourceHl(), so the tint is never a frame behind.
sourceEl.addEventListener('scroll', syncSourceScroll);

// Example library dropdown: placeholder + one option per built-in example.
// Picking one replaces the source, persists it, and loads it immediately.
function initExamples(): void {
  const placeholder = document.createElement('option');
  placeholder.value = '';
  placeholder.textContent = 'Examples…';
  examplesEl.appendChild(placeholder);
  for (const ex of EXAMPLES) {
    const opt = document.createElement('option');
    opt.value = ex.name;
    opt.textContent = ex.name;
    examplesEl.appendChild(opt);
  }
}

examplesEl.addEventListener('change', () => {
  const ex = EXAMPLES.find((e) => e.name === examplesEl.value);
  if (!ex) return;
  sourceEl.value = ex.code;
  saveSource();
  loadProgram();
});

// Keyboard shortcuts (M6): F5 = run/continue, F11 = step — the debugger
// conventions. preventDefault suppresses the browser's own reload/fullscreen;
// neither key types into #source, so editing is unaffected. IME composition
// and modifier combos (Ctrl+F5 hard-reload & friends) are left alone.
window.addEventListener('keydown', (ev) => {
  if (ev.isComposing || ev.ctrlKey || ev.metaKey || ev.altKey) return;
  if (ev.key === 'F5') {
    ev.preventDefault();
    runToStop();
  } else if (ev.key === 'F11') {
    ev.preventDefault();
    stepOnce();
    renderAll();
  }
});

// ---- boot (module scripts are deferred, so the DOM is ready here) ----------------

initExamples();
const saved = readSavedSource();
sourceEl.value = saved ?? STARTER;
// Preselect the dropdown entry when the current source matches an example.
const matching = EXAMPLES.find((e) => e.code === sourceEl.value);
examplesEl.value = matching?.name ?? '';
loadProgram();