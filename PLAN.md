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
| Entry point / UI wiring (`src/main.ts`) | ❌ missing — build expects it |
| Assembler (`src/asm/`) | ✅ done — `tokens.ts`, `assembler.ts`, `opcode-table.ts` (M2) |
| Disassembler (`src/disasm.ts`) | ❌ missing |
| Tests (`test/`) | ❌ missing |

## Architecture

```
index.html ── loads /dist/bundle.js (esbuild, ESM)
                  │
src/main.ts ──────┼── wires DOM (#source, #asm-out, #registers, #flags,
                  │        #misc, #mem-view, #btn-*, #status) to the engine
                  │
src/asm/assembler.ts ── parses assembly text → { bytes, listing, errors }
src/asm/labels.ts      ── symbol table shared between assemble & disasm
src/disasm.ts ────────── bytes → mnemonic text (uses same tables as assembler
                         where possible, so output is consistent)
src/cpu/cpu.ts ───────── Z80 class: state + step() dispatch
src/cpu/opcodes.ts ──── execMain(cpu, op): main 256-opcode switch
src/cpu/cb.ts ───────── execCb(cpu): shifts/rotates/bit ops
src/cpu/ed.ts ──────── execEd(cpu): block/in/ld instructions
src/cpu/idx.ts ─────── execIndexed(cpu, 0xdd|0xfd): IX/IY re-execution
test/*.test.ts ─────── vitest suites (CPU, assembler, disassembler)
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

Split into four substeps — decode core, operand rendering, label resolution,
and the bulk/range API the memory pane needs — so each stays small and is
verifiable on its own before the next one starts.

- [ ] **M3.1 — single-instruction decode.** `decodeAt(read, addr)` →
      structured result `{ entry, operandBytes, len }` (or an undefined
      marker): MAIN lookup via `mainEntry()`; CB/ED paths via
      `cbEntry()`/`edEntry()` after the prefix byte; DD/FD paths composed
      from `INDEXED_16BIT`, `indexedHasDisp()` and the DD CB / FD CB
      sub-prefix (displacement fetched *before* the op byte, mirroring
      `execMainIdx()` in `idx.ts`). `len` always covers every prefix byte
      consumed. Verified by an ad-hoc sweep of known encodings (same style
      as M2's table verification).
- [ ] **M3.2 — operand rendering.** Turn the structured decode into mnemonic
      text: reg8 names (code 6 = `(HL)`, `(IX+d)`/`(IY+d)` under a DD/FD
      prefix with the displacement byte rendered), pair names, cc names, bit
      indices, little-endian imm16, `rel8` target = PC + len + d, fixed
      tokens. Undefined opcodes render as raw hex bytes so the memory pane
      never shows a hole — including a lone prefix whose following byte is
      undefined.
- [ ] **M3.3 — label resolution.** Accept the optional `labels` map returned
      by `assemble()` (labels + EQU symbols); build an address→name reverse
      lookup and resolve every `addr:true` operand (JP/CALL nn, JR/DJNZ
      targets, LD (nn),…) to its label when known, hex otherwise. Hex format
      documented in the module header, consistent with the table's `00h`-style
      RST operands.
- [ ] **M3.4 — range API for the memory pane.** `disasmRange(read, start,
      end)` → `{ addr, text, len }[]` covering a window, so M4 can render the
      `.dis` column, mark instruction starts (highlight the one at PC) and
      tag already-run bytes (`.executed`). Memory access goes through a
      `read8`-style reader (callback or `Uint8Array`) rather than the `Z80`
      class directly, so tests can decode a plain assembled buffer. Quick
      sanity check against assembled programs here; the full
      assemble→disassemble round-trip corpus stays in M5.

### M4 — UI wiring (`src/main.ts`)
- [ ] Load: prefill `#source` with a starter program (e.g. clear screen /
      simple loop), assemble, load at origin (default `0x8000`… or configurable
      `org`; start PC there), render initial state.
- [ ] Buttons: `#btn-assemble` (assemble + reload), `#btn-reset` (CPU reset +
      reassemble), `#btn-step` (one `step()`, re-render), `#btn-run` (run until
      breakpoint / halt / N-step safety limit, then re-render).
- [ ] Memory view `#mem-view`: render a window around PC (say 16 lines × 16
      bytes), address gutter, hex bytes (`.bytes .cur` for the byte under PC),
      ASCII + disassembly columns, `.mrow.pc` highlight, `.mrow.bp` breakpoint
      marker; click row toggles breakpoint.
- [ ] Registers `#registers`: AF/BC/DE/HL (+ alternate set) with `td.pair`
      warning class when low byte of a pair changed; flags `#flags` with
      `.flag.set/.clear`; `#misc`: I, R, IM, SP, PC, halted, T-state counter.
- [ ] `#status`: errors from assembler (line numbers) or "halted at 0x…".

### M5 — Tests
- [ ] `test/cpu.test.ts` — hand-written golden sequences per opcode family
      (result + flags + T-costs); edge cases: DAA after subtraction, INC/DEC
      flags, block instructions with BC=0, stack wrap.
- [ ] `test/assembler.test.ts` — labels, forward refs, directives, error
      reporting.
- [ ] `test/disasm.test.ts` — round-trip: assemble → disassemble → compare
      mnemonics for a corpus of programs.

### M6 — Polish
- [ ] Run-to-breakpoint with step-count cap; keyboard shortcuts (F5 run,
      F11 step or similar); scroll memory to follow PC.
- [ ] Persist source in `localStorage`; small built-in example library.
- [ ] Optional: simple I/O port mapping (console output via `portOut`) so test
      programs can "print".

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
and the CPU flag behaviour. Next: **M3** — `src/disasm.ts`, split into four
substeps: decode core (M3.1), operand rendering (M3.2), label resolution
(M3.3), range API for `#mem-view` (M3.4). M4–M6 follow in order.