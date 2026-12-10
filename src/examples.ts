// Built-in example library (PLAN M6). Each entry is a complete, self-contained
// program: it assembles cleanly with src/asm and demonstrates one feature of
// the CPU or the debugger. The UI (src/main.ts) offers them in a dropdown and
// the test suite (test/examples.test.ts) assembles and runs every one to its
// halt, so a broken example fails the suite instead of rotting silently.
//
// Console convention: the debugger maps the I/O port CONSOLE_PORT to its
// Console pane — every byte OUTed to that port appends one character to the
// pane; reads from the port return 0 (there is no keyboard). Use the
// register-indirect form OUT (C),A with BC = CONSOLE_PORT: per the Z80 manual
// the accumulator drives A8-A15 for OUT (n),A / IN A,(n), while the
// register-indirect and block forms take the high byte from B — so the
// indirect form is the one whose port address is the full 16-bit BC.
//
// The tokenizer has no string literals (tokens.ts), so the console example
// spells its characters as hex DB values.

export interface Example {
  /** Display name in the examples dropdown. */
  name: string;
  /** Full source, including its `org`. */
  code: string;
}

/** I/O port the debugger maps to its Console pane (see module header). */
export const CONSOLE_PORT = 0x0001;

export const EXAMPLES: readonly Example[] = [
  {
    name: 'Sum 1..10 (starter)',
    code: `\
; Sums 1..10 into HL, then halts.
; Expected: HL = 0037h (55) when the halt is reached.
        org 0x8000
start:  ld   hl, 0
        ld   bc, 10
loop:   add  hl, bc
        dec  bc
        ld   a, b
        or   c
        jr   nz, loop
        halt
`,
  },
  {
    name: 'Console hello',
    code: `\
; Prints a string through the console port: every OUT to port 0x0001 appends
; one character to the Console pane. OUT (C),A takes the port address from the
; full BC, so LD BC,1 selects 0x0001. Expected console output: HELLO, Z80!
        org 0x8000
start:  ld   hl, msg
        ld   bc, 1         ; B = 0, C = 1 → port 0x0001
next:   ld   a, (hl)
        or   a             ; sets Z when the byte is the terminator
        jr   z, done
        out  (c), a
        inc  hl
        jr   next
done:   halt
msg:    db 0x48, 0x45, 0x4c, 0x4c, 0x4f, 0x2c, 0x20  ; H  E  L  L  O  ,  (sp)
        db 0x5a, 0x38, 0x30, 0x21, 0x0d, 0x0a, 0x00  ; Z  8  0  !  CR LF NUL
`,
  },
  {
    name: 'BCD with DAA',
    code: `\
; BCD arithmetic with DAA: 47 + 28 = 75. The raw ADD gives 0x6F — not a valid
; BCD pair — and DAA corrects A to 0x75. Expected: A = 75h at the halt.
        org 0x8000
        ld   a, 0x47      ; 47 in BCD
        ld   b, 0x28      ; 28 in BCD
        add  a, b         ; A = 0x6F raw
        daa               ; A = 0x75 — the BCD-correct sum
        halt
`,
  },
  {
    name: 'Block copy (LDIR)',
    code: `\
; Block copy with LDIR (ED B0): copies BC bytes from (HL) to (DE), advancing
; HL, DE and BC. Expected at the halt: dst holds 1..8, BC = 0, HL/DE past it.
        org 0x8000
        ld   hl, src
        ld   de, dst
        ld   bc, 8
        ldir
        halt
src:    db 1, 2, 3, 4, 5, 6, 7, 8
dst:    ds 8
`,
  },
  {
    name: 'Subroutine (CALL/RET)',
    code: `\
; Subroutine demo: CALL adds BC to HL three times, returning through the
; stack. SP is parked clear of the program. Expected: HL = 012Ch (300) at
; the halt.
        org 0x8000
        ld   sp, 0x8400
        ld   hl, 0
        ld   bc, 100
        call addbc
        call addbc
        call addbc
        halt
addbc:  add  hl, bc
        ret
`,
  },
];