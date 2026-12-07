# Z80 Web Step-Through Debugger — Project Plan

A browser-based Z80 emulator with an integrated assembler, disassembler, and a
step-through debugging UI. No backend: everything runs client-side; the only
"server" is a static dev server for live reload.

## Goals

1. **Correct Z80 CPU emulation** — full main opcode set, CB/ED/DD/FD prefixes,
   flags modeled accurately (including the undocumented X/Y bits where cheap).
2. **Two-way code flow** — user writes assembly in the left pane → assembled to
   bytes → executed → disassembled back in the memory pane, so stepping is
   readable.
3. **Interactive debugging** — step, run, reset, breakpoints (click-to-toggle in
   the memory view), live register/flag/memory state.

## Current State

| Area | Status |
|---|---|
| Tooling (`package.json`, `tsconfig.json`, esbuild + vitest) | ✅ done |
| Dev scripts (`scripts/build.mjs`, `scripts/serve.mjs`) | ✅ done |
| UI shell (`index.html` — 3-pane grid, dark theme, all controls) | ✅ done |
| CPU core (`src/cpu/cpu.ts` — state, register pairs, flags, ALU helpers, fetch/stack, dispatch in `step()`) | ✅ done |
| Opcode handlers (`src/cpu/opcodes.ts`, `cb.ts`, `ed.ts`, `idx.ts`) | ✅ done (M1 + post-M1/M2 fixes) |
| Entry point / UI wiring (`src/main.ts`) | ✅ done — M4 substeps A+B (load/render pipeline + interactive layer) |
| Assembler (`src/asm/`) | ✅ done — `tokens.ts`, `assembler.ts`, `opcode-table.ts` (M2) |
| Disassembler (`src/disasm.ts`) | ✅ done — `disasmOne()` (M3.1), label resolution (M3.2), `disasmRange()` (M3.3), all tested |
| M6 polish (shortcuts F5/F11, memory follows PC, localStorage source, example library + dropdown, console port → Console pane) | ✅ done (`src/main.ts`, `src/examples.ts`, `index.html`) |
| Tests (`test/`) | ✅ 1838 passing (CPU, assembler, opcode table, disasm M3.1–M3.3 + M5 exhaustive round-trip corpus + M6 example library) |

## Architecture

```
index.html ── loads /dist/bundle.js (esbuild, ESM)
                  │
src/main.ts ──────┼── wires DOM (#source, #asm-out, #registers, #flags,
                  │        #misc, #mem-view, #btn-*, #examples, #console,
                  │        #status) to the engine
                  │
src/examples.ts ─────── built-in example library + CONSOLE_PORT convention (M6)
src/asm/assembler.ts ── parses assembly text → { bytes, listing, errors }
src/asm/labels.ts      ── symbol table shared between assemble & disasm
src/disasm.ts ────────── bytes → mnemonic text (uses same tables as assembler
                         where possible, so output is consistent)
src/cpu/cpu.ts ───────── Z80 class: state + step() dispatch
src/cpu/opcodes.ts ──── execMain(cpu, op): main 256-opcode switch
src/cpu/cb.ts ───────── execCb(cpu): shifts/rotates/bit ops
src/cpu/ed.ts ──────── execEd(cpu): block/in/ld instructions
src/cpu/idx.ts ─────── execIndexed(cpu, 0xdd|0xfd): IX/IY re-execution
test/*.test.ts ─────── vitest suites (CPU, assembler, disassembler, examples)
```

Design rules:

- Handlers operate directly on public `Z80` members; `cpu.ts` provides helpers
  (`add/adc/sub/cp/and/or_/xor/inc/dec`, rotates, `daa/cpl/scf/ccf/neg`,
  `addhl`, `getReg(i)/setReg(i,v)`, `zpv`, `push/pop`, `fetch/fetch16`).
  *(Renamed from `r(i)/rw(i,v)` — the `r` method collided with the R-register
  field; `zpv` made public for CB/ED flag building.)*
- Every opcode handler returns its T-cost so `step()` can report cycles.
- Disassembly is the single source of truth for instruction *length* and
  *mnemonics*; the assembler's parser and the disassembler share one opcode
  table module to avoid drift.
- UI stays dumb: `main.ts` subscribes to buttons, calls engine APIs, then
  re-renders panes from CPU state. No state lives in the DOM.

## Milestones

### M1 — CPU handler modules (unblock the build)
- [x] `src/cpu/opcodes.ts` — `execMain(cpu, op)`: LD group, exchange/transpose,
      arithmetic (ADD/ADC/SUB/SBC/AND/OR/XOR/CP), INC/DEC, DAA/CPL/SCF/CCF,
      jumps/calls/returns/restarts, REL (DJNZ), stack (PUSH/POP), I/O (IN/OUT
      (n)), general block transfers. **Correction:** block instructions
      (LDI/LDD/LIR/LDIR/CPI/INx/OUTx...) are ED-prefixed on the real Z80
      (ED A0-EF etc.), not in the main table (0xA0-0xBF is AND/XOR/OR/CP);
      they are implemented in `ed.ts`. 0xCB/0xED/0xDD/0xFD handled by dispatch
      in `cpu.ts` (already written).
- [x] `src/cpu/cb.ts` — RLC/RL/RRC/RR/SLA/SRA/SRL/SLL + BIT/RES/SET for all r.
- [x] `src/cpu/ed.ts` — ADC/SBC block, NEG/RETN/RETI, IM 0/1/2, IN r,(C)/OUT
      (C),r, block search/transfer (LDI…LDDR, CPI…CDDR), LD (C)/I/R, LD A,I/R,
      RLD/RRD. Simplifications documented in the module header (no interrupt
      system: IM/RETN/RETI inert; LD A,I/R PV mirrors Z).
- [x] `src/cpu/idx.ts` — DD/FD prefix re-dispatch: re-execute op with
      D/H-indexed addressing and IX/IY arithmetic (INC/DEC/ADD 16-bit), plus
      DD CB / FD CB sub-prefix. Simplification documented in module header
      (DD/FD 76 = timing-only NOP; other ops delegate to execMain +4 T).
- [x] T-states: give each handler a cost (approximate is fine; document any
      simplifications). Costs follow commonly published tables; every
      simplification is noted in the respective module header.
- [x] *Post-M1 fixes (found during M2 verification):* `opcodes.ts` —
      `execLdR`/`execRn` encodings corrected; `ed.ts` — OUT (C),A is ED 79
      (not ED 71) and the IM table is ED 46/56/5E = modes 0/1/2; `cb.ts` —
      SLL/SRL group rows swapped to match hardware (0x30-0x37 = undocumented
      SLL, 0x38-0x3F = SRL); `idx.ts` — `execMainIdx` rewritten.
- [x] *Post-M1 fixes (found during M2 substep 3 table verification):*
      `assembler.ts` — JR cc base 0x20 (was 0x18, making `jr nz` unconditional)
      and DEC r uses 0x05+code*8 (the rrr field is bits 3-5); `opcodes.ts` —
      explicit RET / EX (SP),HL / JP (HL) cases (were falling through to the
      `op&7` dispatch); `ed.ts` + `assembler.ts` — CDDR typo → CPDR; `idx.ts` —
      DD CB / FD CB fetch order is displacement-then-op, `DD/FD B0`-style ALU
      opcodes no longer fetch a bogus displacement, DD/FD 76 consumes none,
      and DD 21 / DD 22 / FD 2A now operate on IX/IY (were LD BC,nn etc.).
- [x] *Post-M2 fixes (found while writing the M5 test suites):* `opcodes.ts` —
      `CALL nn` no longer falls through to the PUSH case (explicit fetch16 +
      push pc, 17 T); `EX AF,AF'` captures the old F before writing af2 so the
      flag register actually swaps. `idx.ts` — `ADD IX,IX` uses IX (was getPair
      = HL); `LD (IX+d),r` writes the indexed address (was `(HL)`); the
      `usesMemSlot` heuristic is now explicit so `DD 30/32/33/37` (JR NC /
      LD (nn),A / INC SP / SCF) delegate to `execMain` without fetching a bogus
      displacement. `ed.ts` — repeated blocks with a zero counter run exactly
      one iteration (16 T) instead of 65536/256 via do-while. `assembler.ts` —
      added the indexed 16-bit LD forms `LD IX,nn` / `LD (nn),IX` /
      `LD IX,(nn)` (DD/FD 21/22/2a) and `ADD IX,IX` / `ADD IY,IY` (DD/FD 29),
      which `INDEXED_16BIT` and the CPU already supported but `encodeInstr`
      could not emit; `LD (nn),HL` / `LD HL,(nn)` now use the canonical shorter
      main-table 0x22/0x2a instead of the ED 63/6b duplicates.

### M2 — Assembler
- [x] `src/asm/tokens.ts` — tokenizer (labels, mnemonics, registers, hex/bin
      literals, `,` `:` `;` comments, `DW/DL/DB` directives).
- [x] `src/asm/assembler.ts` — two-pass: collect labels (with PC), then emit
      bytes; `org`, `db/dw/dl/ds/equ`, forward references, expressions
      (`+ - * /`, parens, unary minus). Output: `{ bytes, origin, errors }`
      (plus a `labels` map reused by M3); errors carry line/column for UI
      display in `#asm-out`. Verified by a full-encoding smoke sweep.
- [x] `src/asm/opcode-table.ts` — shared table: opcode → mnemonic, operand
      encoding, length, flags affected. MAIN/CB/ED built programmatically with
      explicit irregular entries; lookup helpers + DD/FD disp/remap notes;
      simplifications documented in the module header. Verified by typecheck
      and an ad-hoc consistency sweep (~170 encodings vs `encodeInstr`,
      vocabulary vs `MNEMONICS`, flag masks vs the CPU handlers).

### M3 — Disassembler (`src/disasm.ts`)

Split into three substeps — single-instruction disassembly (decode + render),
label resolution, and the bulk/range API the memory pane needs. Each substep
runs the same three phases, so building, testing, and bug-fixing stay separate
and each substep is verifiable on its own before the next starts:

1. **Implement** (no tests) — build on the existing shared-table helpers
   (`mainEntry`/`cbEntry`/`edEntry`/`INDEXED_16BIT`/`indexedHasDisp`); never
   re-derive lengths or op semantics, or the table drift the shared module
   exists to prevent comes back. Exit = `npm run typecheck` green.
2. **Test** — write expectations from the spec (the opcode table, plus
   round-trip against the already-golden-tested assembler), *not* by
   snapshotting the implementation's output — that just freezes bugs. Tests
   accumulate into `test/disasm.test.ts`. Exit = suite passes, or a list of
   failures handed to phase 3.
3. **Fix** — triage each failure (disasm bug vs. wrong expectation, checked
   against hardware/table); fix src or tests; re-run until green.

- [x] **M3.1 — single-instruction disassembly (decode + render).**
      `disasmOne(read, addr)` → `{ text, len }`; the structured decode
      (`{ entry, operandBytes, len }`) stays internal since its only consumer
      is the renderer. MAIN lookup via `mainEntry()`; CB/ED paths via
      `cbEntry()`/`edEntry()` after the prefix byte; DD/FD paths composed from
      `INDEXED_16BIT`, `indexedHasDisp()` and the DD CB / FD CB sub-prefix
      (displacement fetched *before* the op byte, mirroring `execMainIdx()` in
      `idx.ts`). `len` always covers every prefix byte consumed. Render reg8
      names (code 6 = `(HL)`, `(IX+d)`/`(IY+d)` under a DD/FD prefix with the
      displacement byte rendered), pair names, cc names, bit indices,
      little-endian imm16, `rel8` target = addr + len + d, fixed tokens.
      Undefined opcodes render as raw hex bytes so the memory pane never shows
      a hole — including a lone prefix whose following byte is undefined.
      *Phase-2 focus:* golden single-instruction text from the table (incl.
      the irregular entries), rel8-base cases, DD CB displacement-before-op
      ordering, undefined / lone-prefix rendering.
      *Phase-2 result:* `test/disasm.test.ts` — 222 tests covering golden
      text + len for main/CB/ED (incl. the irregular entries and the ED 72/7a
      extensions), DD/FD forms (INDEXED_16BIT, (IX+d)/(IY+d) signed disp,
      delegated ops, DD 76 = NOP), DD CB disp-before-op, rel8 targets (incl.
      16-bit wrap and the prefixed-instruction base), undefined/lone-prefix
      raw rendering, and an assemble→disasm walk against the golden-tested
      assembler. First run: 14 failures — all wrong expectations (reg-field/
      cc/pair-code slips, two arithmetic slips, disasm output format used as
      assembler input); fixed against the table, no src changes, so phase 3
      was a no-op.
- [x] **M3.2 — label resolution.** Accept the optional `labels` map returned
      by `assemble()` (labels + EQU symbols); build an address→name reverse
      lookup and resolve every `addr:true` operand (JP/CALL nn, JR/DJNZ
      targets, LD (nn),…) to its label when known, hex otherwise. Hex format
      documented in the module header, consistent with the table's `00h`-style
      RST operands. *Phase-2 focus:* known label → name, unknown → hex, EQU
      symbols, and both labels-on / labels-off output modes.
      *Phase-1 result:* implemented — `disasmOne(read, addr, labels?)` takes
      the assembler's symbol table; an internal `labelIndex()` inverts it
      (16-bit masked; last definition wins on alias collisions) and every
      `addr:true` operand (imm16 + rel8) renders the label name when known,
      hex16 otherwise — the (nn) forms keep their parentheses. Labels-off
      output is byte-identical to M3.1: typecheck green, all 549 existing
      tests green, smoke-checked against an assembled program.
      *Phase-2 result:* `test/disasm.test.ts` — 75 new tests (297 in the
      file): JP/CALL bare + cc targets, JR/DJNZ rel8 targets (forward,
      backward, self-loop, 16-bit wrap, prefixed base), (nn) forms keeping
      parentheses (main 22/2a/32/3a + all eight ED pairs), LD rr,nn
      immediates (the table's ADDR16 flag), DD/FD indexed + delegated forms,
      unknown targets staying hex, EQU symbols (alone, expressions, mixed
      with labels), ports/RST/imm8 never resolving, alias collisions (last
      definition wins, incl. two labels on one line through the assembler)
      and 16-bit masking both ways, labels-off identical to M3.1 (no-arg ≡
      empty map), and an assemble→disasm label walk over a hand-computed
      program. First run: 1 failure — a wrong expectation (hand slip: `loop:`
      lands at 0x800b, not 0x800a, after the 3-byte `ld (buf),a`; the
      golden-tested assembler's `20 03`/`10 fe` encodings confirmed it).
      *Phase-3 result:* the single failure triaged as a wrong expectation
      (arithmetic in the test, src untouched per the assembler cross-check);
      fixed in the test, no src changes — phase 3 was a no-op, 624 tests +
      typecheck green.
- [x] **M3.3 — range API for the memory pane.** `disasmRange(read, start,
      end)` → `{ addr, text, len }[]` covering a window, so M4 can render the
      `.dis` column, mark instruction starts (highlight the one at PC) and
      tag already-run bytes (`.executed`). Memory access goes through a
      `read8`-style reader (callback or `Uint8Array`) rather than the `Z80`
      class directly, so tests can decode a plain assembled buffer.
      *Phase-1 result:* implemented — `disasmRange(read, start, end, labels?)`
      → `{ addr, text, len }[]` (new `RangeEntry`) covering the half-open
      window [start, end), 16-bit masked (wrapped windows included); every
      instruction that starts inside the window is included whole even when it
      straddles `end`; start === end → empty array. Readers now accept a
      callback or a plain `Uint8Array` image (past-the-end reads return 0) in
      both public APIs (`MemorySource`); the symbol table is inverted once per
      range via the shared `disasmIndexed()` core. Typecheck green, 624
      existing tests green, smoke-checked (buffer tiling ≡ disasmOne, straddle,
      wrap-around, jump-over termination, labels, Uint8Array form). Note for
      phase 2 / M5: the assembler accepts decimal/0x/0b literals only (no `h`
      suffix — tokens.ts), while disasm renders `05h`/`8000h`, so the
      re-assemble step needs number-format normalization — disasm text is not
      directly re-assemblable as-is.
      *Phase-2 focus:* a quick round-trip sanity pass (assemble → disassemble
      → re-assemble → identical bytes) plus window-boundary cases (an
      instruction straddling `end`); the exhaustive corpus stays in M5.
      *Phase-2 result:* `test/disasm.test.ts` — 13 new tests (310 in the
      file): window semantics (start === end → empty; whole-program window
      tiles exactly and ≡ disasmOne at every address; half-open sub-window;
      an instruction straddling `end` included whole once — incl. a window
      starting mid-instruction; wrapped windows (start > end) with 16-bit
      masked start/end and jump-over termination; reader forms (Uint8Array
      image ≡ callback, reads past the image end return 0); label resolution
      over a range (symbol table inverted once, sub-window, labels-off →
      hex16); and three round-trip sanity programs (main + flow control,
      CB/ED incl. ports/RST/IM, DD/FD indexed + (IX+d)/(IY+d) + DD CB):
      assemble → disasmRange tiling → number-format normalization
      (`NNh` → `0xNN`, the phase-1 note — tokens.ts accepts no `h` suffix) →
      re-assemble → identical bytes, with hand-computed encodings asserted
      against the golden-tested assembler. Delegated DD/FD ops (rendered
      unprefixed by design) and raw-byte undefined renderings are excluded
      from the byte-identical round-trip — not re-encodable; the exhaustive
      corpus stays in M5.
      *Phase-3 result:* first run: 5 failures — all wrong expectations (a
      hand-written displacement byte `0xfc` where the self-loop needed
      `-2 = 0xfe` — the golden-tested assembler confirmed `0xfe`; a
      mid-instruction window expected from a misread byte layout, replaced
      with one that actually straddles `end`; `LD HL,(nn)` expected without
      its parentheses); fixed in the tests, no src changes — phase 3 was a
      no-op, typecheck + 637 tests green.

### M4 — UI wiring (`src/main.ts`)
- [x] Load: prefill `#source` with a starter program (e.g. clear screen /
      simple loop), assemble, load at origin (default `0x8000`… or configurable
      `org`; start PC there), render initial state.
- [x] Buttons: `#btn-assemble` (assemble + reload), `#btn-reset` (CPU reset +
      reassemble), `#btn-step` (one `step()`, re-render), `#btn-run` (run until
      breakpoint / halt / N-step safety limit, then re-render).
- [x] Memory view `#mem-view`: render a window around PC (say 16 lines × 16
      bytes), address gutter, hex bytes (`.bytes .cur` for the byte under PC),
      ASCII + disassembly columns, `.mrow.pc` highlight, `.mrow.bp` breakpoint
      marker; click row toggles breakpoint.
- [x] Registers `#registers`: AF/BC/DE/HL (+ alternate set) with `td.pair`
      warning class when low byte of a pair changed; flags `#flags` with
      `.flag.set/.clear`; `#misc`: I, R, IM, SP, PC, halted, T-state counter.
- [x] `#status`: errors from assembler (line numbers) or "halted at 0x…".

Split into two substeps — A: load + render pipeline, B: interactive layer.
Both end with typecheck + build + the 637-test suite green and a headless
browser smoke pass (Playwright driving the real page; the script stays
outside the repo since DOM testing would need a new dependency).

*Substep A result:* `src/main.ts` — boot pipeline: starter program prefilled,
assembled, loaded at its origin, PC parked there, `renderAll()` over
registers/flags/misc/memory; the 16×16 memory window centred on PC renders
hex + ASCII + the `.dis` column from `disasmRange()`, with the executed/
breakpoint sets and `data-addr` row attributes pre-wired for B. No state
lives in the DOM (PLAN design rule).
*Substep B result:* button handlers (Assemble/Reset = reload via
`loadProgram()`; Step = one `step()`; Run = until breakpoint / halt /
100,000-step cap), `.executed` tagging per instruction (length from
`disasmOne()` — the shared table stays the single source of truth for
lengths), T-state accumulation, click-to-toggle breakpoints (delegated on
`#mem-view` so they survive re-renders), and the `td.pair` warning when a
pair's low byte moved alone since the previous render (AF exempt — its low
byte is F, and flag-only changes are the norm). Browser smoke: 37 checks —
step/run/breakpoint/halt/assembler-error paths, pair warning, executed
tagging, reset; first run: 3 failures, all wrong test expectations (fresh-CPU
register values after load/reset; the `.pc` row highlight is 16-byte
granular, not the PC itself), fixed in the test, no src changes. No engine
changes were needed — `step()`'s T-cost and `halted` covered everything.

### M5 — Tests
- [x] `test/cpu.test.ts` (+ `test/cpu-prefixes.test.ts`, `test/helpers.ts`) —
      hand-written golden sequences per opcode family (result + flags +
      T-costs); edge cases: DAA after subtraction, INC/DEC flags, block
      instructions with BC=0, DD/FD delegation, EX AF,AF' flag swap. Found the
      post-M1/post-M2 CPU fixes listed above.
- [x] `test/assembler.test.ts` (+ `test/tokens.test.ts`) — golden encodings
      for all three tables, labels, forward refs, expressions, directives,
      error reporting; tokenizer kinds/vocabulary.
- [x] `test/opcode-table.test.ts` — structural invariants (null sets, len vs
      operand bytes, flag groups, vocabulary gaps) and a CPU cross-check:
      every MAIN/CB/ED entry (plus DD/FD and DD CB forms) executes with a PC
      delta equal to the table's `len`.
- [x] `test/disasm.test.ts` — exhaustive assemble→disassemble round-trip
      corpus, extending the per-substep tests landed during M3: assemble →
      disassemble → re-assemble → identical bytes over a broad program set.
      Table-driven generators build byte streams from the shared opcode table
      (IMM 0xa5/0x1234 so byte-order bugs surface); every defined MAIN/CB/ED
      op plus DD/FD INDEXED_16BIT / (IX±d) / DD CB field-6 forms, rel8 and
      displacement boundaries, one broad combined program (tiling + whole-program
      re-assembly) and one raw/resync program. Documented exclusions asserted
      instead of byte-identity: delegated DD/FD ops (prefix lost on re-encode),
      DD/FD 76 (renders NOP), raw undefined renderings, ED 70 (no assembler
      syntax), ED 63/6b (re-encode to the canonical main 0x22/0x2a). 1194 new
      tests (1831 total); the 12 first-run failures were one wrong expectation
      (parenthesised immediates dropped for prefixed forms) fixed in the test,
      no src changes.

### M6 — Polish
- [x] Run-to-breakpoint with step-count cap (already covered by M4's `runToStop()` —
      breakpoint / halt / 100,000-step cap; kept synchronous, since even the full 100k
      steps with `.executed` tagging finish well inside a frame budget, so chunking was
      deemed unnecessary); keyboard shortcuts **F5 = run, F11 = step** (preventDefault
      suppresses the browser's reload/fullscreen; IME composition and modifier combos
      like Ctrl+F5 are left alone); memory window **follows PC** — it re-centres on the
      PC whenever it moves to a new 16-byte row, and keeps the user's scroll when the PC
      sits still and they have scrolled away (live when the viewport is short enough for
      the pane to overflow; at normal sizes the 16-row window never scrolls and the
      re-centring *is* the follow).
- [x] Persist source in `localStorage` (debounced 250 ms while editing, best-effort —
      storage failures are ignored so private mode still works) and restore it on boot.
      Small built-in example library in `src/examples.ts` — 5 programs (Sum 1..10
      starter, Console hello, BCD with DAA, Block copy LDIR, Subroutine CALL/RET) —
      offered via a header dropdown; the dropdown preselects the entry when the current
      source matches an example, and the starter now lives only in the library.
- [x] I/O port mapping: port `0x0001` (`CONSOLE_PORT`) is mapped to a new **Console
      pane** under the source editor — every `OUT` to it appends one character (buffer
      capped at 8192 chars, auto-scrolled, cleared on each program load) and reads from
      it return 0 (no keyboard); every other port keeps the core defaults. The overrides
      live on the CPU instance, so `cpu.reset()` never drops them. Note the core's
      `OUT (n),A` / `IN A,(n)` take the port as `(B << 8) | n`, so programs keep B = 0;
      the Console-hello example demonstrates the convention (the tokenizer has no string
      literals, so its message is hex `DB` values).
- [x] Tests + smoke: `test/examples.test.ts` — 7 new tests (1838 total): every example
      assembles cleanly, and each runs through the real engine to its halt with the
      result its header comment promises (HL = 55; the expected string OUTed to
      CONSOLE_PORT and nothing else; A = 0x75 after DAA; LDIR copies src→dst and zeroes
      BC; HL = 300 after three CALLs). Headless browser smoke pass (script kept outside
      the repo, M4 convention): 23 checks — boot/prefill, dropdown contents +
      preselection, console output via Run, F5/F11 (including no-reload markers and F5
      while the textarea has focus), PC-row centring, scroll-keep on breakpoint toggle
      in a short viewport, breakpoint clicks, localStorage persistence across reload,
      and example reselection. First run: 3 failures, all wrong test expectations (the
      PC row is the 8th row 1-based = index 0-based; the 16-row window does not overflow
      at 720p, so the scroll check needed a short viewport; Playwright's click
      auto-scrolls before dispatching, interfering with the scroll-keep check) — fixed
      in the smoke script, no src changes. Typecheck + build green throughout.

## Conventions

- TypeScript strict (`strict`, `noUncheckedIndexedAccess` on) — keep it that
  way; new code must typecheck with `npm run typecheck`.
- One module per concern; handler modules stay table/switch-driven, no classes
  inside them.
- `npm run build` = `tsc --noEmit && esbuild`; keep both green at every
  milestone.
- No runtime dependencies added without strong reason (esbuild/vitest/typescript
  only, for now).

## Immediate Next Step

M1 and M2 are done: CPU core + handlers (with post-M1/M2 encoding fixes),
tokenizer, two-pass assembler, and the shared opcode table all typecheck; the
table passed an ad-hoc consistency sweep against `encodeInstr`, `MNEMONICS`
and the CPU flag behaviour. M3.1 (single-instruction disassembly) is done —
implement → test → fix phases complete, 222 tests green with no src changes
in the fix phase. M3.2 (label resolution) is done — all three phases
complete: 75 new tests (624 total), the one first-run failure was a wrong
expectation fixed in the test with no src changes. M3.3 (range API) is done —
all three phases complete: `disasmRange()` implemented, 13 new tests
(637 total) covering window semantics, reader forms, label resolution and
the round-trip sanity pass; the five first-run failures were all wrong
expectations fixed in the tests, no src changes. M4 (UI wiring) is done —
substep A (load + render pipeline) and substep B (buttons, step/run,
breakpoints, executed tagging, td.pair warning), verified by a 37-check
headless browser smoke pass; typecheck + the 637-test suite stayed green
throughout and no engine changes were needed. M5's exhaustive disasm
round-trip corpus is done — 1194 new tests (1831 total) generated from the
shared opcode table; the 12 first-run failures were one wrong expectation
(parenthesised immediates dropped for prefixed DD/FD forms) fixed in the test,
no src changes. M6 polish is done — keyboard shortcuts (F5 = run, F11 = step),
memory window follows PC (re-centres on a new row, keeps the user's scroll when
the PC sits still), source persists in localStorage, a 5-program example library
(`src/examples.ts`) feeds a header dropdown, and I/O port 0x0001 is mapped to a
Console pane so programs can "print"; 7 new example tests (1838 total) run every
example to its halt, and a 23-check headless browser smoke pass verified the
interactive layer (first run: 3 failures, all wrong smoke expectations, fixed in
the script with no src changes). Typecheck + build stayed green throughout. All
milestones M1–M6 are complete — no open work items remain in this plan.