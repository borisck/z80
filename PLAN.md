# Z80 Step-Through Debugger — UI Improvement Plan (M7–M9)

Three UX improvements requested after M1–M6 are complete (full history in
DONE.md). All three live in the UI layer (`src/main.ts`, `index.html`); the
only engine touch is one additive assembler field in M8. The project's design
rules carry over: the UI stays dumb (no state in the DOM — every pane renders
from CPU state + the last assemble result via `renderAll()`), the disassembler
stays the single source of truth for instruction lengths, and every substep
ends with `npm run typecheck`, `npm run build` and `npm test` green.

## Current behaviour (verified in code)

### 1. Register highlighting — A gets nothing, HL gets almost nothing

`renderRegisters()` (`src/main.ts:134`) renders AF/BC/DE/HL plus the
alternate set as 16-bit pair cells. The only highlight is the `td.pair`
warning: it fires when a pair's **low byte moved alone** since the previous
render while the high byte didn't (the "meant the whole pair" slip, e.g.
`inc c` vs `ld bc,nn`), and **AF/AF' are exempt** — their low byte is F, and
flag-only changes are the norm.

Consequences, precisely:

- **A never gets any visual feedback.** AF is exempt from the warning, so
  `ld a,n` / `inc a` / `add b` just silently change the number.
- **HL is only highlighted on low-byte-only edits.** A full change
  (`ld hl,nn`) moves both bytes, so no warning fires and nothing is marked.
  (The request assumed HL lights up on every change; it doesn't — M7 fixes
  both cases with one mechanism.)
- The diff snapshot (`prevPairs`, 16-bit values) updates every render, so
  feedback covers exactly the changes since the previous render.

### 2. No current-instruction highlight in the source pane

The left pane is a plain `<textarea id="source">` — text inside a textarea
cannot be styled. PC highlighting exists only in the memory pane: the `.mrow.pc`
row tint and the `.cur` byte span (`renderMemory()`, `src/main.ts:219/225`).
The assembler returns `{ bytes, origin, errors, labels }`
(`src/asm/assembler.ts:55`) — **no address→line mapping** — so even with a
styled overlay there is nothing yet to map PC to a source line. Pass 1
already records per-statement `addrAt[i]` / `lenAt[i]` and every `RawStmt`
carries its 1-based `s.line`, so the mapping is cheap to add (M8 substep A).

### 3. SP / PC / T are a cramped dim one-liner

`renderMisc()` (`src/main.ts:171`) writes a single `textContent` string:
`I 00  R 00  IM 0  SP 8000  PC 8000  halted no  T 0`, styled `12px` in
`--dim` (`index.html:94`). Seven unrelated values in one undifferentiated
run of text; the CPU pane column is 340 px wide and the pane has vertical
room to spare — there is space for a proper labelled layout.

---

## M7 — Register change feedback (A and every byte)

**Goal:** any register byte that changed since the previous render is
visibly marked — A included — while keeping the existing half-pair warning.

### Design

- **Byte-split display.** Each pair row shows its two bytes as separate
  cells instead of one 4-digit hex cell:

  ```
  AF   3e  40        BC   00  0a
  ```

  (2-hex cells, small gap; monospace; same row rhythm as today.) This is
  what lets a highlight land on **A itself** rather than on the whole AF
  cell, whose other half (F) changes on nearly every arithmetic step.
- **Per-byte snapshot.** Replace `prevPairs` with `prevRegs`: the 8 primary
  bytes (A F B C D E H L) plus the 8 alternate bytes (from `af2/bc2/de2/hl2`,
  F' masked `& 0xf0` like `getReg` does), in fixed index order. `null` until
  the first render after a load, so loading never highlights (same rule as
  today). Snapshot updates every render.
- **`.changed` class** (accent blue, `--accent`) on every byte cell whose
  value differs from the snapshot. Applies to the alternate set too — after
  `ex af,af'` most cells light up at once, which is correct.
- **F byte:** also gets `.changed` like any other byte. Yes, this overlaps
  the flag chips below — accepted for consistency; the flags pane remains the
  detailed view. (If it proves noisy in practice, dimming F-only changes is
  a one-line follow-up, out of scope here.)
- **`.pair` warning kept, restyled:** same condition (low byte moved alone,
  high byte didn't, AF/AF' still exempt from the *warning*), but the warn
  colour now lands on the low-byte **cell** instead of the whole value cell.
  A warned low byte shows warn, not accent; the two classes never stack.
- AF/AF' stay exempt from the *warning* (flag-only edits are normal), but
  an A change is now clearly visible via `.changed` — that is the ask.

**Rejected alternative:** keeping the 4-digit pair cells and tinting the
whole AF cell when A changed. Rejected because F changes would either spam
the highlight (if F counts) or force a special case that hides *which* byte
moved (if F doesn't). Byte cells solve both and subsume the pair-warning
signal, which is retained for its explicit warning colour.

### Substeps (implement → test → fix phases per DONE.md convention)

- [x] **M7.1 — implement.** Rework `renderRegisters()` (byte-split rows,
      `prevRegs` snapshot, `.changed` + restyled `.pair`), CSS in
      `index.html` (`.byte` cells, `.changed`, `.pair` on cells). No engine
      changes. Exit: typecheck + build green, all 1838 tests green.
      *Result:* done — byte-split rows with two `.val` cells per pair,
      `prevRegs` 16-byte snapshot (F/F' masked `& 0xf0`), `.changed` (accent)
      on every moved byte cell, `.pair` warn kept on the low-byte cell with
      the classes never stacking (AF/AF' exempt from the warning);
      `table-layout: fixed` keeps the byte cells compact at the right edge.
      Typecheck + build + 1838 tests green.
- [x] **M7.2 — test.** The diff/markup logic was extracted from `main.ts`
      into a pure, DOM-free module (`src/ui/registers.ts`: `regRows`,
      `regBytes`, `regHighlights`, `renderRegistersHtml`) so it can be
      unit-tested in-repo — `main.ts` keeps the snapshot and the DOM wiring
      (design rule: state stays in the UI layer). `test/registers.test.ts` —
      19 tests written from the M7 spec: row order + F/F' masking, snapshot
      flattening, `prev === null` → no highlight (load), A-only and F-only
      changes mark `.changed` without warning, low-byte-alone moves warn
      (primary + alternate set), high-byte-only and full-pair moves mark
      changed without warning (`ld bc,nn` — invisible before M7), multi-byte
      diffs, and the markup rules (cell classes, two-digit hex, warn never
      stacks). First run: 2 failures — both wrong expectations (the `f: 2`
      case forgot the `& 0xf0` mask; H is byte 6, not 4 — a miscount), fixed
      in the test, no src changes. The Playwright smoke script stays outside
      the repo per the M4/M6 convention (visual pass done by hand).
- [x] **M7.3 — fix.** No-op — the two first-run failures were test-side
      expectations (above), triaged against the M7 spec before touching src;
      re-run green: typecheck + build + 1857 tests.

**Acceptance:** stepping through the BCD or Sum examples makes the affected
register cells light up on every step, A included; the `inc c`-vs-`ld bc,nn`
warning still fires as before; typecheck + build + suite green.

---

## M8 — Highlight the executing instruction's line in the source pane

**Goal:** the source line the PC points at (the next instruction to execute —
same semantics as the memory pane's `.pc` row) is highlighted in the left
pane, and follows PC as you step/run.

### Substep A — assembler line map (`src/asm/assembler.ts`)

- [x] **M8.1 — implement.** Add to `AssembleResult`:

      ```ts
      /** Statement-start address → 1-based source line, for statements
       *  that own at least one byte (instructions, DB/DW/DL, DS). Built in
       *  pass 1 from addrAt/lenAt/s.line; keys are unique (two byte-owning
       *  statements can never share a start address). */
      lineMap: Map<number, number>;
      ```

      Populated in the existing pass-1 loop (`addrAt`/`lenAt`/`s.line` are
      already there): record `addrAt[i] → s.line` whenever `lenAt[i] > 0`.
      Excluded: label-only lines, EQU/ORG, broken lines — they own no bytes.
      Built even when errors exist (harmless; a failed assemble never loads).
      No encoding changes; `labels`/`bytes` output untouched. Exit:
      typecheck green.
      *Result:* done — the map is built once after the pass-1 loop from
      `addrAt`/`lenAt`/`s.line` (equivalent to recording inside the loop,
      whose many `continue` paths would fragment it); byte-owning statements
      never share a start address, so keys are unique. Interface, return
      object and doc comment updated; no encoding changes. Typecheck green,
      194 assembler tests green.
- [x] **M8.2 — test.** `test/assembler.test.ts` additions, expectations from
      the directive semantics (not snapshots): a program with comments,
      label-only lines, `db`/`dw`/`dl`, `ds`, `equ`, `org` gap and forward
      refs — every byte-owning statement maps to its own line; no key for
      zero-length statements; keys unique; data directives map their start
      address; ORG gap produces no keys inside the gap. Error programs still
      return a (partial, consistent) map.
      *Result:* 7 tests in a dedicated `line map (M8)` block — origin-honouring
      absolute keys, every byte-owning statement on its own line (comments /
      label-only / EQU skipped; `db`/`dw`/`dl`/`ds` included), zero-length
      statements get no key (`org`, label-only, `ds 0`), no keys inside an ORG
      gap, forward refs don't shift the map, error programs return a partial
      consistent map (unencodable → no key, pass-1-length holes keep theirs,
      broken lines own nothing), keys unique. First run: all 7 green.
- [x] **M8.3 — fix.** Triage; re-run green.
      *Result:* no-op — first run green (201 assembler tests, 1870 total).

### Substep B — overlay highlight (`index.html`, `src/main.ts`)

- [x] **M8.4 — implement.** A textarea cannot show per-line styling, so use
      the standard **backdrop overlay**:

      - HTML: wrap the textarea —
        `<div id="source-wrap"><pre id="source-hl" aria-hidden="true"></pre>
        <textarea id="source" wrap="off" …></textarea></div>`. The textarea
        keeps its id and all existing wiring (save/persist/examples).
      - CSS: wrap is `position: relative` (replaces the textarea's `flex: 1`
        role); the `<pre>` is `position: absolute; inset: 0;
        overflow: hidden; pointer-events: none`, the textarea
        `position: absolute; inset: 0; background: transparent; color:
        var(--fg)`. Both share **identical** metrics: font
        `13px/1.5 ui-monospace, SFMono-Regular, Menlo, monospace`, padding
        `10px 12px`, `tab-size: 4`, `white-space: pre`, `wrap="off"` (no
        soft wrap — line numbers stay 1:1 with the textarea's). Put the
        shared font/padding in one CSS rule/class so they cannot drift.
      - Backdrop content: the current source text, HTML-escaped, with the
        target line wrapped in `<span class="cur-line">` — background
        `var(--pc)` (the same green tint as the memory pane's `.pc` row, so
        the two panes speak one visual language). Re-rendered on source
        input and on every `renderAll()`.
      - PC → line: `loadProgram()` stores `lineMap` + a sorted key array;
        `lineForPc(pc)` = largest key ≤ pc (binary search); **no highlight**
        when pc is outside `[origin, origin + progLen)` (halted past the
        end, or before the first byte-owning statement inside an ORG gap with
        nothing before it). Simplification (documented in code): pc inside a
        gap *after* the last statement highlights the preceding statement —
        fine at this scale; upgrade to addr+len ranges if it ever misleads.
      - Scroll sync: on textarea `scroll`, mirror `scrollTop/scrollLeft`
        onto the backdrop (its `overflow: hidden` still accepts programmatic
        scrolling).
      - Follow PC: when the highlighted **line changes**, scroll the textarea
        minimally so the line is fully visible (mirrors "memory window
        follows PC", M6). Same line → no scroll, so the user's position is
        kept otherwise.
      - Stale map: editing the source shifts lines, but the highlight still
        refers to the last *loaded* image until the next Assemble — same
        staleness as the memory pane, accepted and documented.
      Exit: typecheck + build green, all tests green.
      *Result:* done — textarea wrapped in `#source-wrap` with a transparent
      `<pre id="source-hl" aria-hidden="true">` beneath; one shared
      `#source, #source-hl` metrics rule (font/padding/tab-size/white-space)
      so the layers cannot drift; `.cur-line` tinted `var(--pc)` (the memory
      pane's green); `wrap="off"`. `loadProgram()` stores `lineMap` + sorted
      keys; `lineForPc()` binary-searches the largest key ≤ pc, null outside
      `[origin, origin + progLen)`; gap-after-last-statement simplification
      documented in code. Backdrop re-renders on source input and every
      `renderAll()`; follow-PC minimal auto-scroll only when the *line*
      changes; scroll mirrored via `syncSourceScroll()` (see M8.6). Stale-map
      caveat documented next to the state. Typecheck + build + 1870 tests green.
- [x] **M8.5 — test (browser smoke, script outside the repo).** Checks:
      after load, the first byte-owning line is highlighted (not line 1 when
      the program starts with comments); after Step, the highlight sits on
      the line of the instruction about to execute and matches the memory
      pane's `.pc` row address; after Run-to-breakpoint it sits on the
      breakpoint instruction's line; halt past the end → no highlight;
      typing keeps the overlay aligned (backdrop text ≡ textarea text) and
      horizontal scroll stays in sync; the line change auto-scrolls while a
      plain user scroll within the same line is preserved; the existing
      source-persistence/example-dropdown smoke checks still pass.
      *Result:* 30-check Playwright script (`/tmp/opencode/z80-m8-smoke/`,
      outside the repo per convention) covering every item: first
      byte-owning line on load (comments/org skipped), per-step highlight ↔
      memory-pane cross-check via the `.cur` PC byte inside the `.pc` row
      (the `.pc` class marks the 16-byte *row* containing the PC, so the
      check derives the exact PC address from it), breakpoint line after
      Run, no highlight past the end, typing alignment, horizontal +
      vertical + bottom-of-document scroll sync, auto-scroll on line change
      vs kept user scroll, and the M6 carry-overs (boot/prefill, dropdown,
      localStorage persistence, example reselection).
- [x] **M8.6 — fix.** Triage; re-run green.
      *Result:* first run: 3 failures. Two were wrong smoke expectations —
      the disassembly text is uppercase, and the step check conflated the PC
      with the 16-byte row address (replaced by the `.cur`-byte cross-pane
      check above). One was real, and triaging it exposed two genuine
      overlay defects: (1) the backdrop only caught up with the textarea's
      scroll through the async scroll event, leaving the tint a frame behind
      during the follow-PC scroll — fixed by syncing synchronously in
      `renderSourceHl()` via `syncSourceScroll()` (the listener remains for
      user scrolls); (2) the textarea reserves its trailing caret line, so
      its `scrollHeight` runs ~20 px taller than the `<pre>`'s for the same
      text and the mirrored scroll clamped one line short near the bottom —
      fixed with a conditional `#source-hl.tail::after` zero-width-space line
      box when the value ends in `\n` (pseudo-content stays out of
      `textContent`, so the text ≡ guarantee holds; scrollHeight parity
      verified for 0/1/2 trailing newlines). Re-run green: 30/30 checks;
      typecheck + build + 1870 tests green.

**Acceptance:** while stepping any example, the source pane shows a green
tinted line that tracks the memory pane's PC row instruction-for-instruction;
editing still works normally (caret, selection, tab, undo); typecheck +
build + suite + smoke green.

---

## M9 — Readable SP / PC / T panel

**Goal:** SP, PC and the T-state counter become scannable labelled values
instead of tokens inside a dim run of text; the pane has room for it.

### Design

- Replace the single `#misc` text line with a small **label/value grid**
  (CSS grid, two columns of pairs):

  ```
  SP   8000        PC   8000
  T    1234        halted  no
  I 00 · R 00 · IM 0        ← dim, smaller, unchanged in spirit
  ```

  - Labels: `--dim`, ~11 px; values: `--fg`, ~13 px monospace — the
    label/value contrast is what was missing.
  - **PC value in `--good` green**, matching the memory pane's PC highlight
    language (`.mrow.pc .addr`, `.cur`).
  - SP/PC keep 4-digit hex; T stays a plain decimal counter; I/R/IM/halted
    drop to a dim footer line (they change rarely and need less attention).
  - `renderMisc()` builds structured innerHTML from the same CPU fields;
    values are machine-generated (no user text), escaping stays as-is per
    convention.
- **Rejected alternative:** keeping the inline line but brightening the
  colours. Rejected: the ask is readability, and a grid gives stable
  label:value alignment the pane's spare height can afford.

### Substeps

- [x] **M9.1 — implement.** Rework `renderMisc()` + `#misc` CSS in
      `index.html`. No engine changes. Exit: typecheck + build + suite green.
      *Result:* done — following the M7 precedent, the markup moved into a
      pure module (`src/ui/misc.ts`: `renderMiscHtml(cpu, tStates)`; the Z80
      satisfies `MiscSource` structurally). `#misc` is now a two-column
      labelled value grid — SP | PC, T | halted (halted stays in the grid per
      the sketch, not the footer: it is worth watching when debugging a
      halt) — with a dim I/R/IM footer spanning the grid; labels 11px
      `--dim`, values 13px `--fg`, baseline-aligned flex pairs, PC value in
      `--good` green (the memory pane's PC language). Typecheck + build +
      suite green.
- [x] **M9.2 — test.** `test/misc.test.ts` — 6 tests written from the M9
      design: pair order + full markup, SP/PC four-digit lowercase hex, only
      the PC value carries the `pc` highlight class, T is a decimal counter
      (not hex), halted yes/no, I/R/IM footer with masked two-digit hex.
      First run green. The CSS colour mapping (`.val.pc` → `--good`) stays a
      one-rule visual; the browser smoke script stays outside the repo per
      the M4/M6 convention.
- [x] **M9.3 — fix.** No-op — first run green, nothing to triage
      (typecheck + build + 1863 tests).

**Acceptance:** SP, PC and T are identifiable at a glance with the PC value
visually tied to the memory pane's PC highlight; typecheck + build + suite
green.

---

## Suggested order

M7 and M9 both touch the CPU pane and are small — land them first (possibly
as one commit), then M8, which is the largest item (assembler field + overlay)
and fully independent of the other two. Each milestone ends green on
typecheck + build + vitest; smoke scripts stay outside the repo per the M4/M6
convention.

## Conventions (carry-over from DONE.md)

- TypeScript strict (`strict`, `noUncheckedIndexedAccess`) — keep it;
  `npm run typecheck` green at every substep.
- One module per concern; no new runtime dependencies.
- `npm run build` = `tsc --noEmit && esbuild`; keep green throughout.
- Tests written from spec (opcode table / directive semantics), not by
  snapshotting implementation output; first-run failures triaged before any
  src change.
- UI stays dumb: no state lives in the DOM; every pane renders from CPU state
  + the last assemble result.

## Out of scope (noted, not planned)

- Flag-pane redesign (M7's F-byte highlight overlaps it deliberately).
- Auto-scrolling the source pane *while typing* (only PC-driven line changes
  scroll).
- Instruction-boundary highlighting finer than whole source lines (one
  statement per line today, so line ≡ instruction).
- Highlighting *past* instructions (`.executed` stays memory-pane-only).