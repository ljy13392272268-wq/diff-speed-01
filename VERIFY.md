# How this entry was checked, and what the numbers are

Machine: the Linux VM this round was built on, Node v22.23.4, `nproc` 2, every timing run pinned with
`taskset -c 0` and measured as the process's user+sys CPU (`bash`'s `time`), one process per run, no other node
process running. Round 3's own numbers (0.605 s) are from the machine that built round 3 and are not comparable with
the ones below; every comparison here was re-measured on this machine in the same session.

## The answer gate

- Practice set (4 cases, `kit/practice`): the kit's own scorer says `{"passed":1,"cases_passed":4,"cases_total":4}`,
  and `answers.json` hashes to `2009ac33d9bac5da22f5d97d0e39318ccd8efba1b2f37b4b6c18fa73f8120bb6` — the same hash as
  rounds 1–3. The run above was made from a fresh extraction of the delivered archive, not from the working tree.
- Oracle, 40 fresh generator seeds × 4 cases (160 cases, `program/generator/draw.ts`): **160/160 byte-identical** to
  the house `makefun-diff` 1.0.0 in `baselines/`.
- Oracle, 40 hand-built cases with D = 1590..4992 — block moves, block deletes, large offsets (|kStar| in the thousands),
  CRLF texts, bare last lines, and texts over a 40-line alphabet so ties and duplicates are everywhere: **40/40
  byte-identical**. 7 of them have D > 4096 and therefore take the widening path.
- Oracle, 3,600 random tiny pairs (0–19 lines over 2–12 symbols, and up to 300 lines over 1–5 distinct lines, mixed
  `\n`/`\r\n`, bare last lines, identical texts): **3,600/3,600 byte-identical**.
- Oracle, 20 edge cases (both texts empty, one empty, single line, no trailing newline on either side, CRLF against
  LF, reordered blocks, 3,000 lines with a repeated line): **20/20 byte-identical**.
- Two runs of `main.ts` on the practice set: **identical byte for byte** (`answers.json` sha256 the same twice).

## Timing, practice set, 11 interleaved runs

| entry | median | spread |
| --- | --- | --- |
| round 3 | 0.627 s | 0.612–0.642 |
| round 3 + the two small changes of this round (warm-up pair, 12 M trace) | 0.610 s | 0.605–0.626 |
| **this round** | **0.557 s** | 0.551–0.563 |

**-11.2% against round 3** (and -8.7% against round 3 with this round's two small changes). The spread of this
round's entry is 12 ms, so the difference is well outside the noise.

On a set of 8 generated cases with D = 4098..4463 — too big for the starting bound, so every one of them widens
once — 7 interleaved runs: **1.017 s** (1.007–1.042) against round 3's **1.143 s** (1.117–1.146), **-11.0%**.

## Where the time went

| phase, 4 practice cases | round 3 | this round |
| --- | --- | --- |
| intern | 75.2 ms | 89.6 ms (same code; the difference is when GC lands) |
| search (cold / warm) | 204.3 / 110.3 ms | **156.0 / 76.7 ms** |
| collectChanges + buildHunks | 18.0 ms | 8.0 ms |
| writePatch | 35.3 ms | 40.6 ms |
| solve() total (cold) | 333.1 ms | 294.6 ms |

The search computes 16.4 M diagonals on the practice set instead of the diamond's 28.2 M (58.3%), and touches 58.3%
of the trace's pages, which is where the rest of the whole-process gain comes from.

## The rules that did not move

- `main.ts` is byte-identical to round 3 (`sha256 410b161b…f6e2324b`), including its `setFlagsFromString` line; no
  V8 flag is set from `solve.js` and none can be passed on the command line.
- `solve.js` has no import, no clock, no random, no network, no environment read (`grep` for `Date`, `Math.random`,
  `require(`, `fetch(`, `process.env`, `import` returns nothing).
- `LICENSE`'s copyright line is `Copyright (c) 2026 ljy13392272268-wq`; `.makefun/owner.json` is untouched
  (`J5toD281hUZ2shg3eQc1Ac77JuXfZHtuPwVWkngPMy1g`).
- The script's semantics are unchanged: deletion beats insertion on a tie, every snake is followed to its end, no
  edge diagonal is skipped when the band reaches it, hunks merge at six kept lines, three lines of context, `%` after
  a line that ends its text without a newline, and identical texts still get the header alone.
- Repository size 63,634 bytes, well under the 1 MiB cap.
