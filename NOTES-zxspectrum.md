# ZX Spectrum 48K — session findings (keyboard / K-L mode triage, JP (IX) fix)

Notes from the session that fixed "pressing keys after boot misbehaves" (M12
acceptance). Everything below was either **verified against the ROM bytes /
emulator in this session** or marked as such. Written for the next task —
start here before re-deriving anything.

---

## 1. The ROM under test — identity & hashes

File: `48.rom` at the repo root, **16384 bytes**, untracked (user-supplied;
PLAN-zxspectrum.md forbids committing copyrighted ROMs — keep it out of git;
`test/machine48-rom.test.ts` skips itself when the file is absent).

| Algorithm  | Value |
|------------|-------|
| SHA-256    | `d55daa439b673b0e3f5897f99ac37ecb45f974d1862b4dadb85dec34af99cb42` |
| SHA-1      | `5ea7c2b824672e914525d1d5c419d71b84a426a2` |
| MD5        | `4c42a2f075212361c3117015b107ff68` |
| CRC-32     | `ddee531f` |

- This is the **standard Issue 3 48K ROM** — byte-identical to the image
  distributed as `spectrum.rom`/`48.rom` by Fuse, FBNeo, Batocera/EmuELEC etc.,
  and to skoolkit's `ROM48`. Every skoolkit.ca disassembly reference and the
  torinak listing below apply byte-for-byte to this file.
- **If your copy hashes differently it is a different ROM issue (1/2) or is
  corrupt — re-verify every address in this file before trusting it.**
- Quick check: `sha256sum 48.rom` (expect the value above).
- Labelled disassembly listing: `http://torinak.com/~jb/zx/spectrum-48k-rom.asm`
  (Jan Bobrowski's transcription of the LOGAN/O'HARA disassembly). Was cached
  at `/tmp/opencode/zxrom/rom48.asm` — **/tmp is ephemeral; re-download if gone.**
- skoolkit URL convention: **UPPERCASE hex**, routine addresses only:
  `https://skoolkit.ca/disassemblies/rom/hex/asm/5C3B.html` works; lowercase
  404s; non-routine addresses (e.g. `1937.html`) 404.

## 2. The bug fixed this session: JP (IX) fall-through

- **Symptom**: after boot, first keypress goes wild — '5'/'d' → white screen +
  lockup; '1'/'4' → brief garbage then "reset".
- **Root cause**: `execIndexed` (`src/cpu/idx.ts`) had no `case 0xe9`, so
  `JP (IX)` (`DD E9`) fell through to `execMain(0xe9)` = `JP (HL)`. BEEPER
  (ROM 0x03B5) ends in `JP (IX)`; HL held 0x0032 → the first keypress jumped
  there and ran wild.
- **Fix**: `case 0xe9: cpu.pc = getIdx(); return 8;` in `execIndexed`, plus
  the opcode table (`INDEXED_16BIT`), disassembler and assembler. Files:
  `src/cpu/idx.ts`, `src/asm/opcode-table.ts`, `src/asm/assembler.ts`,
  `src/disasm.ts` (+ tests `cpu-prefixes`, `opcode-table`, `disasm`,
  `assembler`).
- **Verification lesson (do this again for any future fix)**: temporarily
  revert the fix and confirm the regression test FAILS, then restore. The
  first version of the machine-level regression test passed even with the bug
  re-introduced, because `pc <= 0x3fff` is too weak — the garbage target
  0x0032 is itself inside the ROM. The check that actually guards it: **the
  machine must still be decoding keys afterwards** (LAST-K must change).
- General Z80 note: `BIT n,(HL)` sets Z = (bit == 0), so `BIT 7,(HL); JR NZ`
  ⟺ "bit 7 is set".

## 3. Token table — fully parsed from ROM bytes (verified)

- `TOKEN_TABLE` @ **0x0095** (listing label). First byte is **0xBF**: a dummy
  zero-character entry that makes `PO_SEARCH`'s (0x0C41) 0-based entry
  counting land correctly (`inc a` then count bit-7-terminated entries).
- Spellings @ **0x0096–0x0204**: 91 entries, plain ASCII, **last character of
  each entry has bit 7 set** ("inverted character", per the listing comment).
  Token byte = `0xA5 + entry index`. `PO_TOKENS` (0x0C10) comment confirms:
  "Range +00 - +5A; RND - COPY".
- Complete table (byte → keyword), re-parsed from the ROM this session:

```
A5 RND    A6 INKEY$ A7 PI     A8 FN     A9 POINT  AA SCREEN$ AB ATTR
AC AT     AD TAB    AE VAL$   AF CODE   B0 VAL    B1 LEN     B2 SIN
B3 COS    B4 TAN    B5 ASN    B6 ACS    B7 ATN    B8 LN      B9 EXP
BA INT    BB SQR    BC SGN    BD ABS    BE PEEK   BF IN      C0 USR
C1 STR$   C2 CHR$   C3 NOT    C4 BIN    C5 OR     C6 AND     C7 <=
C8 >=     C9 <>     CA LINE   CB THEN   CC TO     CD STEP    CE DEF FN
CF CAT    D0 FORMAT D1 MOVE   D2 ERASE  D3 OPEN # D4 CLOSE # D5 MERGE
D6 VERIFY D7 BEEP   D8 CIRCLE D9 INK    DA PAPER  DB FLASH   DC BRIGHT
DD INVERSE DE OVER  DF OUT    E0 LPRINT E1 LLIST  E2 STOP    E3 READ
E4 DATA   E5 RESTORE E6 NEW   E7 BORDER E8 CONTINUE E9 DIM   EA REM
EB FOR    EC GO TO  ED GO SUB EE INPUT  EF LOAD  F0 LIST    F1 LET
F2 PAUSE  F3 NEXT    F4 POKE  F5 PRINT  F6 PLOT   F7 RUN     F8 SAVE
F9 RANDOMIZE FA IF   FB CLS   FC DRAW   FD CLEAR  FE RETURN  FF COPY
```

- **Corrections to earlier wrong claims** (they cost debugging time — don't
  repeat them): 0xA5 is **RND** (not '?'); 0xE9 is **DIM** (not CONTINUE —
  CONTINUE is 0xE8); 0xFF is **COPY** (not RETURN — RETURN is 0xFE).
  0xAB = ATTR really exists in the 48K ROM vocabulary (CAT/FORMAT/MOVE/ERASE/
  OPEN #/CLOSE #/ATTR are all present as tokens even though bare-48K execution
  can't use them all).
- Parse snippet if needed again: walk from 0x0096, each spelling ends at the
  first byte with bit 7 set; token = 0xA5 + index.

## 4. K/L mode keyboard behaviour (the core UX finding)

- A fresh boot sits in **K (keyword) mode**: FLAGS bit3 = 0, edit line empty
  ("at the beginning of a line"). In K mode **one unshifted letter key enters
  the keyword written on that key as a single token**: code = main code + 0xA5.
  All 26 verified against the table in §3 — they are exactly the white legends:
  a→NEW(E6) b→BORDER(E7) c→CONTINUE(E8) d→DIM(E9) e→REM(EA) f→FOR(EB)
  g→GO TO(EC) h→GO SUB(ED) i→INPUT(EE) j→LOAD(EF) k→LIST(F0) l→LET(F1)
  m→PAUSE(F2) n→NEXT(F3) o→POKE(F4) p→PRINT(F5) q→PLOT(F6) r→RUN(F7)
  s→SAVE(F8) t→RANDOMIZE(F9) u→IF(FA) v→CLS(FB) w→DRAW(FC) x→CLEAR(FD)
  y→RETURN(FE) z→COPY(FF).
- **Digits pass through unchanged** in both modes (K_DIGIT).
- After the first printable char renders, the machine switches to **L (letter)
  mode**: OUT_CHAR (0x1937) sets FLAGS bit2, OUT_CURS (0x18E1) copies bit2 →
  bit3 (and prints the K/L/C/E/G cursor letter). In L mode: unshifted letter =
  main code + 0x20 (lower case); CAPS SHIFT + letter = main code (upper case);
  **CAPS SHIFT + letter in K mode still gives the token** (the K-token jump
  precedes the shift checks in K_KLC_LET).
- K mode is re-entered at: beginning of a line, after THEN (0xCB), after a
  statement ':'. OUT_CHAR rules: THEN token or statement ':' → `RES 2` (K);
  '"'/INPUT mode/any other printable → `SET 2` (L); '"' also toggles FLAGS2
  bit2 (quote mode). Digits/control/space leave FLAGS untouched.
- Corroborated by: Sinclair manual (Hartnell), Wikipedia "Sinclair BASIC",
  World of Spectrum manual — all describe single-keystroke keyword entry and
  the K→L cursor change. **The emulator was right all along; the 'd'→0xE9
  behaviour is faithful.**
- K_DECODE (0x0333) register convention: E = main code, D = FLAGS, C = MODE,
  B = shift byte. Flow: `CP $3A; JR C` → K_DIGIT; `DEC C; JP M` → K_KLC_LET
  (MODE = 0); K_KLC_LET: `BIT 0,B; JR Z` → symbol-shift table ('e' @ 0x0229);
  `BIT 3,D; JR Z` → K_TOKENS (`ADD A,$A5`, K mode); else caps-lock/caps-shift
  check (`INC B; RET NZ` → main code); else `ADD A,$20` (lower case).
  Call site 0x0300–0x0302, return 0x0303. Six key tables @ 0x0205.

## 5. System variables — verified addresses & settled values

IY base = **0x5C3A** (ERR_NR; set by RAM_SET via `ld iy,ERR_NR`). IY offsets
(`d_` equates, decimal): FLAGS +1, TV_FLAG +2, MODE +7, DF_SZ +49, FLAGX +55
(= 0x37 → 0x5C71 — the listing's `+55` is decimal, NOT a typo), SCR_CT +82,
MEMBOT +88, KSTATE −58 (→ 0x5C00).

Verified addresses (absolute): LAST-K **5C08**, KSTATE0–7 **5C00–5C07**,
REPDEL 5C09 (=0x0523 after boot), CHARS **5C36**, FLAGS **5C3B**, TV-FLAG
**5C3C**, MODE **5C41**, CHANS var **5C4F**, CURCHL **5C51**, E-LINE **5C59**,
WORKSP 5C61, FLAGS2 **5C6A**, DF-SZ **5C6B**, UDG var **5C7B**, FLAGX **5C71**,
SCR-CT **5C8C**, ATTR_P 5C8D, ATTR_T 5C8F, MEMBOT **5C92**, RAMTOP **5CB2**,
AFTER_SYSVARS (channel area base) **5CB6**, edit-line buffer **5CCB**.

**Settled state at t = 6.5M T-states** (re-read from the emulator this
session — these are the authoritative values):

| Var | Value | | Var | Value |
|---|---|---|---|---|
| FLAGS (5C3B) | 0x00 | | E-LINE (5C59) | 0x5CCC |
| TV-FLAG (5C3C) | 0x21 | | edit-line buf (5CCB) | `80 0d 80 00` |
| MODE (5C41) | 0x00 | | WORKSP (5C61) | 0x5CCE |
| LAST-K (5C08) | 0x00 | | DF-SZ (5C6B) | 0x02 |
| KSTATE0–7 (5C00) | `ff ff 00 00 ff ff 00 00` | | FLAGS2 (5C6A) | 0x10 |
| CHARS (5C36) | 0x3C00 | | FLAGX (5C71) | 0x00 |
| CHANS (5C4F) | 0x5CB6 | | SCR-CT (5C8C) | 0x01 |
| CURCHL (5C51) | 0x5CB6 | | ATTR_P/T (5C8D/F) | 0x38 |
| **RAMTOP (5CB2)** | **0xFF57** | | UDG (5C7B) | **0xFF58** |
| cpu.pc | 0x0298 (inside KEY_SCAN, interrupt-driven) | | sp | 0xFF3E |

- **Correction**: an earlier session note claimed RAMTOP = 0x57FF. Wrong —
  it is **0xFF57** (UDG = 0xFF58). Mechanism (verified from ROM code): reset
  vector is `DI; XOR A; LD DE,0FFFF; JP START_NEW` (0x11CB); NEW's RAM check
  fills 0x4000–0xFFFF downward with 0x02 (terminates via `CP $3F` on H),
  verifies each byte upward, then the START path carves a 0xA8-byte UDG area
  (A–U glyphs copied from FONT) off the top: `UDG = top−0xA7`,
  `RAMTOP = top−0xA8`. With a fully working 0x4000–0xFFFF (as in this
  emulator — `Mem48K` maps all 48K there, `src/machines/zxspectrum/memory.ts`),
  top = 0xFFFF → the values above. Note UDG − RAMTOP = 1 always.
- After pressing 'd' at boot: FLAGS = 0x0C, edit line = `80 e9 0d 80`,
  LAST-K = 0xE9 (DIM token).
- E-LINE is a **16-bit little-endian** pointer: `read8(5C59)` gives only the
  low byte (0xCC settled) — reading it as a full pointer bit a test assertion
  once. Read both bytes.
- The 0x80 bytes around the edit line are RAM_SET's area end-markers
  (`ld (hl),0x80` … `ld (E_LINE),hl` → E-LINE points at the 0x0D).
- Open fidelity question (M13 material): whether real 48K hardware decodes
  0xC000–0xFFFF as (mirrored) RAM. This emulator maps real RAM there, so the
  RAM check finds top = 0xFFFF. If real hardware differs, RAMTOP/UDG settle
  differently — worth checking against a real-machine trace or Fuse before
  128K work.
- Unexplained minor: KSTATE1/KSTATE5 are also 0xFF settled although RAM_SET
  only decrements KSTATE0/KSTATE4 — something in the interrupt/KEY_SCAN path
  during boot writes them; not investigated.

## 6. ROM routine map (verified addresses)

| Routine | Addr | | Routine | Addr |
|---|---|---|---|---|
| START (reset vector) | 0000 | | KEYBOARD | 02BF |
| START_NEW | 11CB | | K_DECODE | 0333 (call 0300, ret 0303) |
| NEW | 11B7 | | KEY_SCAN | 028E |
| RAM_FILL | 11DC | | BEEPER | 03B5 (ends `JP (IX)` — the crash site) |
| RAM_DONE | 11EF | | PO_MSG | — |
| RAM_SET | 1219 | | PO_SCR | 0C55 |
| EDITOR | 0F2C | | PO_SEARCH | 0C41 |
| WAIT_KEY | 15D4 | | PO_TOKENS | 0C10 |
| KEY_INPUT | 10A8 | | PO_TABLE | 0C14 |
| ADD_CHAR | 0F81 | | TOKEN_TABLE | 0095 |
| ED_COPY | 111D | | CHAN_OPEN (`RES 1,FLAGS`) | @1646 |
| OUT_LINE | 1855 | | MAIN_1 / SET_MIN / MAIN_2 | — |
| OUT_LINE2 | 187D | | CLS_LOWER | — |
| OUT_CHAR | 1937 | | OUT_CURS | 18E1 |

## 7. Boot & keypress flows (verified)

**Boot**: reset → `DI; XOR A; LD DE,0FFFF; JP START_NEW` → border white,
I=0x3F → RAM check (fill 0x02 downward from 0xFFFF to 0x4000, verify upward,
find top) → START-only: P_RAMT = top, copy A–U glyphs to top−0xA8, UDG set,
RASP/PIP = 0x0040 → RAM_SET (1219): RAMTOP set, CHARS = FONT−256 = 0x3C00,
stack at RAMTOP (marker 0x3E), IM 1, IY = 5C3A, EI, CHANS = AFTER_SYSVARS
(0x15 bytes from CHANS_INIT @ 15AF), PROG/VARS/DATADD, edit line `80 0d 80`,
ATTR_P/T/BORDCR = 0x38, REPDEL = 0x0523, KSTATE0/4 ← 0xFF, streams (0x0E bytes
from STRMS), `SET 1,FLAGS` → CLS → PO_MSG prints "© 1982 Sinclair Research
Ltd" on row 23 (this copies charset glyphs into the pixel area) → TV-FLAG bit5
→ MAIN_1 → SET_MIN → MAIN_2 → CHAN_OPEN(K) (`RES 1,FLAGS` @ 1646) → EDITOR
(0F2C) → ED_LOOP → WAIT_KEY. **Settles by t ≈ 5.75M; 6.5M is the safe test
anchor.** 43 FLAGS writes happen during boot, none sets bit3 (all from the RAM
test, `SET 1`@1287, CHAN_OPEN, PO_ANY) → settled FLAGS = 0x00 = K mode.

**Keypress**: KEY_SCAN (028E, from the 50 Hz interrupt) → KEYBOARD (02BF:
`LD C,(IY+07)` MODE, `LD D,(IY+01)` FLAGS, `CALL 0333` K_DECODE, result →
LAST-K @ 5C08, `SET 5,(IY+01)`) → editor WAIT_KEY (15D4: sets TV-FLAG bit3
when bit5 = 0) → KEY_INPUT (10A8: ED_COPY if TV-FLAG bit3; consumes LAST-K,
`RES 5`; CLS_LOWER if TV-FLAG bit5) → ADD_CHAR (0F81) inserts the code → next
WAIT_KEY → ED_COPY re-renders the edit line + cursor (ED_COPY → OUT_LINE2 →
OUT_CHAR → RST $10; OUT_LINE3 does `RES 2,FLAGS`, sets bit2 only in INPUT
mode). BEEPER runs during keypress handling — its trailing `JP (IX)` was the
crash site (§2).

## 8. Display model (resolved — no contradiction)

- `screen.ts` is a **pure pixel map**: the ULA fetches raw bytes from
  0x4000–0x57FF with no charset lookup — correct hardware model. The ROM
  writes actual pixels (PO_MSG copies charset glyphs into the pixel area for
  the copyright line).
- The `0x02` fill writes seen during boot are the **RAM test**, not screen
  data.
- CHARS = 0x3C00: 128 chars × 8 bytes = 0x3C00–0x3FFF. Codes ≥ 0x80 are NOT
  charset indices: graphics 0x80–0x8F live at MEMBOT (5C92), UDG 0x90–0xA4 in
  the UDG area, tokens ≥ 0xA5 are keywords.

## 9. Test harness patterns (for the next machine-level task)

- `test/machine48-rom.test.ts` is the template: skip-if-no-ROM
  (`existsSync(new URL('../48.rom', import.meta.url))`), `bootSettled()` =
  `new Machine48(); loadRom(...); runToTStates(6_500_000)`.
- `pressKey`: hold ~300K T-states, release, settle +1.3M T (well under
  REPDEL = 35 frames, so no key repeat). KEY_MAP/CAPS_SHIFT/SYMBOL_SHIFT from
  `src/machines/zxspectrum/keyboard.ts` (note: 'capslock' key name, CAPS_SHIFT
  = {row:0,col:0}, SYMBOL_SHIFT = {row:7,col:1}, space = ' ').
- Headless tick loop used by scratch harnesses:
  `m.ula.serviceInt(m.cpu, m.cpu.tStates); m.cpu.step(); m.screen.renderUpTo(m.cpu.tStates)`.
- Edit-line reader: walk from E-LINE (16-bit!) until 0x0D.
- Current suite: **14 files, 1985 tests, all green**; `npm run typecheck`,
  `npm run build` (rebuilds `dist/bundle.js` — it goes stale after src fixes,
  always rebuild), `npm test`.
- **Derive expected values from the manual/ROM disassembly, never from
  emulator output** — then prove the test by reverting the fix.

## 10. Process lessons

1. **Revert-to-verify**: a regression test that passes with the bug re-introduced
   is not a regression test (the `pc <= 0x3fff` trap, §2).
2. **Compressed session notes contain errors.** Two found this session:
   "RAMTOP = 0x57FF" (actually 0xFF57, §5) and the "d_FLAGX equ +55 is a typo"
   claim (it isn't — +55 is decimal = 0x37). Re-read the ROM before trusting
   earlier notes.
3. Token-table off-by-ones are easy and costly: the 0xBF dummy entry at
   0x0095 shifts everything by one if missed (§3).
4. `/tmp` caches are ephemeral — the ROM listing will need re-downloading
   (§1).