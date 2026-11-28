# What changed, and what each change is for

The entry answers with makefun-diff 1.0.0's patch, byte for byte. Every answer is gated on that; the only thing
bought here is CPU time. So each change below names the gate it must not break and the time it is for.

## The rule, unchanged

`RULES.txt`'s rule is kept word for word (and stated in `solve.js`'s header): the `\n` cut, the common prefix then the
common suffix, Myers's greedy search keeping on each diagonal the path furthest into the old text, the deletion when a
deletion and an insertion reach one point (jsdiff takes the insertion's), no edge diagonal pruned, every run of equal
lines followed to its end, the first path to reach both ends; then the `@ os ol ns nl` hunks, three kept lines of
context, two runs at most six kept lines apart sharing a hunk, deletions before insertions, and the `%` line after a
line that ended its text without a newline.

## Changes

1. **Lines become integer ids.** `intern()` cuts each text once and gives every distinct line one id (the id's low
   bit says whether the line carries its `\n`, so a bare last line never equals a line with one), and both texts of a
   case share one table, so a line of the old text and the same line of the new one get the same id. *Gate:* equality
   is code unit equality, which is what the ids encode; nothing else about a line is used. *Time:* the search and the
   prefix/suffix compare ints instead of strings.
2. **The search's diagonals are dense in flat `Int32Array`s.** Round `d`'s diagonal `j = (k + d) / 2` lives at slot
   `j + 1` of its block, so a step reads its two parents at `prev[j]` and `prev[j + 1]` — adjacent words — instead of
   walking a signed `k` in one wide array (makefun-diff's `k - 1` and `k + 1` are two strides apart on a wide round).
   *Gate:* the choice is still "the furthest into the old text, the deletion on a tie", and `k` is still `2j - d`.
   *Time:* fewer address computations, both parents in one cache line.
3. **An absent diagonal is one huge sentinel (`HUGE = 1 << 30`).** A diagonal that is not there holds an oldPos past
   the end of any text, so the one "one past the last old line" test that rejects a deletion at the edge rejects it
   too, and the whole choice is two comparisons and a `max`. *Gate:* a candidate past either end is still no
   candidate, and no edge diagonal is pruned — every one of them is computed and kept, dead or not. *Time:* no
   undefined checks, no branches per candidate.
4. **The trace is written in place.** Each round writes its diagonals straight into the flat trace the script is
   rebuilt from (`trace[base + j + 1] = nx`), and the round's block is found again by `traceAt[d]`. *Gate:* the
   rebuilt script repeats the search's own choice on the parent round's diagonals, so it is the path the search took.
   *Time:* makefun-diff allocates a `{ oldPos, lastComponent }` per diagonal step (millions per case) and walks a
   linked list to rebuild; here a step is two loads and one store, and the rebuild is one pass over an `Int32Array`.
5. **The script is rebuilt by walking back, then reversed into coalesced runs.** `searchRuns` returns (kind, count)
   runs, not per-line edits; the prefix and suffix are runs too. *Gate:* runs are exactly the stretches the patch
   writer needs; coalescing joins only neighbours of one kind, which the patch format does not distinguish.
   *Time:* thousands of small objects per case turn into a handful of ints.
6. **The patch is assembled in blocks and joined once.** `pushBlock` writes a kept/deleted/inserted run as one string
   (`mark + lines.slice(from, to).join('\n' + mark) + '\n'`), and the bare last line and its `%` line are the one
   special case. *Gate:* same bytes, same `%` rule. *Time:* one concat per run instead of two per line.
7. **One comparison less per diagonal.** A path can only reach both ends on the diagonal `k = N1 - M1`, so the
   interior loop tests `k === kStar && nx === N1` instead of `nx === N1 && ny === M1`. *Gate:* identical test, because
   `nx - ny === k` always. *Time:* measured ~2% on the practice set.
8. **The trace starts wide.** 1 << 24 slots (64 MB of address space, only the pages a case touches are touched), so a
   usual case never grows it mid-search. *Time:* no 16 MB copy inside the timed part; measured ~20 ms per run.

## Measured

Local: node 22.23.4, 2 vCPU Debian container, CPU time as `user + sys` of the whole `node main.ts` run.

| what | result |
| --- | --- |
| practice set (4 cases), the kit's scorer | 4/4 pass, `scores.json` `{"passed":1,"cases_passed":4,"cases_total":4}` |
| practice set, end to end, 5 runs | 689–734 ms against the house baseline's 1388–1466 ms, **~2.0x** |
| one generated instance (`program/generator/draw.ts`, seed `sha256("local-instance-verify-1")`), the kit's scorer | 4/4 pass |
| that instance, two runs of `main.ts` | `answers.json` identical byte for byte, sha256 `c64a5530…f3c1e83` |
| that instance, end to end, 5 runs | 680–690 ms against the baseline's 1392–1585 ms, **~2.2x** |
| the practice set's `answers.json`, two runs | identical, sha256 `2009ac33…f8120bb6` |
| 16 more seeds × 4 cases from `subject/diff-pairs.mjs`, against the generator's oracle | **64/64 identical** (every set holds its CRLF case and all four ending cases); in-process 3 376 ms against the oracle's 14 201 ms |
| 400 random mid-size cases (50–300 lines, CRLF, bare last lines, hunks that merge and split), against the oracle | **400/400 identical** |
| 3000 random small cases (0–13 chars over 4 alphabets), against the oracle | **3000/3000 identical** |
| repository size | 29,687 bytes across its 7 files, against the 1 MiB cap |

## Tried, and not kept

- **Pruning diagonals by a bound** (skip the diagonals that cannot reach both ends within a known edit distance): it
  can be shown to keep the answer, but it is a prune of the kind the rule says the search does not make, and the
  bound costs a pass of its own. Not taken.
- **A second, bound-only pass to learn the edit distance first, then a banded traced pass.** Measured arithmetic:
  the bound pass plus the banded pass costs more than the plain traced pass. Not taken.
- **Pre-optimising the search with a synthetic warm-up case at module load.** Measured slower or equal on every size
  tried (12, 120, 1 200 lines), and the deopts it was meant to avoid ("insufficient type feedback") cost less than it.
- **V8 flags beyond the baseline's** (`--no-lazy-feedback-allocation`, `--max-lazy`, `--always-sparkplug`,
  `--no-flush-bytecode`): 30 ms of noise at best, and the driver stays the baseline's.
- **A char-code hash table instead of `Map` for interning**: 12.5–14.3 ms per case against `Map`'s 11 ms. Not taken.
- **Carrying the parent value in a register to save one load per diagonal, and pointer-style indexing**: both
  measured 2–4% slower than the plain two-load form on this data. Not taken.
- **`Uint16Array` for the trace**: the values fit for cases up to 65 534 lines, but a dead diagonal's child would
  wrap, and the measured cost is not memory bandwidth. Not taken.
- **Two diagonals interleaved per turn**, the halves of a step's two loads overlapping the next step's: 2.2% faster on
  the practice set (median 185.7 ms against 189.8 ms) for twice the code and a hit test per half. Not taken.
- **Dropping the second end test from the snake's `while`** (a sentinel at each end instead): it answers wrong as soon
  as a suffix leaves a real line at the end of the middle, and on a 27k-line case the search then walks to
  `maxEdit` and runs out of memory. Not taken.

---

# Round 2 (2026-11-28): the same gate, four changes to the search, and where the time is

Every answer is still makefun-diff 1.0.0's patch, byte for byte: the practice set's `answers.json` is byte-identical
to round 1's, sha256 `2009ac33…f8120bb6`. What was bought is CPU time — 0.907 s → **0.822 s** on the practice set on
this machine (`taskset -c 0`, `user + sys` of the whole `node main.ts`, medians of 5 interleaved runs), i.e. **-9.4%**,
against the house baseline's 1.861 s (**2.27x**).

## Changes

9. **The snake is stopped by an end sentinel a side, not by two bound tests.** `A` now carries one slot past the
   middle holding `END_A = 0x7ffffffe`, `B` one holding `END_B = 0x7fffffff`; no line id can equal either (ids stay
   below 1 << 29) and the two differ, so a snake can never walk past both ends at once. The interior's
   `while (nx < N1 && ny < M1 && A[nx + 1] === B[ny + 1])` becomes `while (A[nx + 1] === B[ny + 1])`. *Gate:* it stops
   on exactly the steps the two bound tests stopped on — at `nx = N1` the old side reads `END_A` against a line id or
   `END_B`, at `ny = M1` the new side reads `END_B` against a line id or `END_A`, and while both are inside they are
   line ids compared as before. *Time:* two comparisons off every snake step, and the snakes are where the steps are.
10. **Only the star diagonal is tested for the hit, once a round.** A path can reach both ends only on the diagonal
   `kStar = N1 - M1`, so `jStar = (kStar + d) >> 1`, when `(kStar + d)` is even, is the only diagonal a hit can end
   on. The interior loop no longer tests anything; the round writes itself out and one test reads `C[jStar + 1] === N1`
   afterwards. *Gate:* the same test on the same diagonal, after the round instead of inside it; the diagonals past the
   hit are computed and never read, which is what the reference's early `break` leaves behind too. *Time:* two
   comparisons and a branch off every diagonal.
11. **Four diagonals a turn in the interior.** Diagonal `j`'s `k - 1` parent is diagonal `j - 1`'s `k + 1` parent, so
   four in a row share three loads and pay the loop's own bookkeeping once for four. *Gate:* each of the four keeps its
   own `k`, its own two candidate tests and its own snake; only the counter and the address arithmetic are shared.
   *Time:* warm microbenchmark 5.57 → 4.84 ns a step (8-way measured 4.54–5.05, not worth twice the code).
12. **A dead parent never starts a snake.** `searchRuns`'s `j = 0` branch is the one place a diagonal can be reached
   by an insertion alone, and so the one place a parent past the end of the old text could be fed to a snake; it now
   checks `ap < N1 + 1` before it walks. *Gate:* on every input seen the check is a no-op (a diagonal only reaches the
   bottom of the new text long after the hit); it is there so that a case that did would stop instead of walking off
   the sentinels. *Time:* one comparison a round, below measurement.

## Where the 0.82 s goes

Cold process, one run of the practice set, segments timed inside `solve.js` (`hrtime` around intern, search, rebuild,
patch) and around `main.ts`'s own work:

| segment | ms, four cases |
| --- | --- |
| read `cases.json` + `JSON.parse` | 90 |
| `intern` (two `split`s and one shared `Map` a case) | 108 |
| `searchRuns` | 324 |
| path rebuild + patch assembly + `join` | 32 |
| `JSON.stringify` of the answers | 28 |
| node start, type stripping, module load | ~50 |

The search is 28.14 M diagonal steps for the four cases (edit distances 3793, 3979, 3477, 3739), ~11.5 ns a step cold.
Two things explain it: the snakes (a step is a loop over equal lines, not one comparison), and the tiering — the same
four cases in one warm process run 34/37/29/32 ms instead of 79–85 ms, so roughly 200 ms of a cold run is
Sparkplug/Maglev/TurboFan and the deopts before them, not the algorithm.

## Tried, and not kept (round 2)

- **Rolling the search's two arrays** (`prev`/`cur`, swapped a round, 216 KB a side) instead of writing every round
  into the trace: the search alone drops from 324 ms to ~190 ms, because a case stops writing 29 MB and reading it
  back — the whole run measured **0.657 s** against 0.824 s. It cannot be kept as it stands: the trace *is* where the
  script comes from, so the path still has to be recorded, and every encoding tried paid the 130–170 ms back:
  one byte a diagonal (which parent the diagonal took, replayed afterwards) **0.891 s**; four decisions a byte, packed
  in the interior loop **0.808 s**; thirty-two decisions a word, accumulated in a register **0.796 s**; and a control
  that stores a constant byte a round (answers wrong, timing only) 0.676 s — so the store is nearly free and the
  packing arithmetic is the cost. Net: 0.796–0.808 s against the 0.822 s that keeps the trace, inside this machine's
  ±2% run-to-run noise, for a rewrite of the search's core. Not taken.
- **`Uint16Array` for the trace** (positions fit 16 bits, half the bytes): a round-0 snake that reaches nothing stores
  `-1`, which wraps to `0xFFFF` and reads back as "past the end", so it answers wrong; an offset encoding to fix that
  puts a subtraction on every parent load. Not taken.
- **Pre-optimising the search at module load** with a synthetic diff (600/1200/2400 lines): 0.851/0.841/0.849 s
  against 0.831 s without — still no; the deopts it aims at cost less than the work.
- **V8 flags beyond the baseline's** (`--no-lazy-feedback-allocation` -1.2%, `+--maglev` -2.8% inside noise,
  `--always-sparkplug` slower, `--no-opt` 2.34 s): not worth it, and the driver stays the baseline's.

## Round 1's "Tried, and not kept", re-checked

- **Two diagonals interleaved per turn** (2.2% faster, "twice the code and a hit test per half"): the hit test is what
  made it expensive, and change 10 takes it out of the loop entirely. Re-done as four diagonals a turn (change 11) and
  taken; it is part of the -9.4%.
- **Dropping the second end test from the snake's `while`**: round 1 gave up because one shared sentinel let a snake
  run past both ends. Two *different* sentinels (change 9) is the fix; taken.
- **A bound-only pass, then a banded traced pass**: still two passes over the same diagonals. Not re-tried.
- **A char-code hash table instead of `Map` for interning**: intern is 108 ms of 822 ms, the largest piece after the
  search, but round 1 measured the hand-rolled table slower and nothing here changes that arithmetic.

## Measured (round 2)

| what | result |
| --- | --- |
| practice set, the kit's scorer | 4/4, `{"passed":1,"cases_passed":4,"cases_total":4}` |
| practice set, `answers.json` against round 1's | byte-identical, sha256 `2009ac33…f8120bb6` |
| practice set, end to end, 5 interleaved runs | **0.822 s** (0.814–0.838) against the baseline's **1.861 s** (1.849–1.882) = **2.27x**; round 1's code on the same runs 0.907 s (0.894–0.928), so **-9.4%** |
| 16 fresh seeds × 4 cases from `program/generator/draw.ts`, against the generator's oracle | **64/64 identical** |
| one of those instances, two runs of `main.ts` | identical, sha256 `ba84c172…349ada5` |
| repository size | 40,370 bytes across its 7 files, against the 1 MiB cap |

# Round 3 (2026-11-28): the time was in the compiler, and one dead diagonal that could hang the search

Same answers again: the practice set's `answers.json` is byte-identical to rounds 1 and 2, sha256 `2009ac33…f8120bb6`.
0.723 s → **0.614 s** on the practice set on this machine (`taskset -c 0`, `user + sys` of the whole `node main.ts`,
medians of 7 interleaved runs), i.e. **-15.1%**, against the house baseline's 1.493 s (**2.43x**).

## Where round 2's 0.72 s was going

Segments timed inside `solve.js` and around `main.ts`'s own work (`node prof/main-prof.mjs`, the practice set):

| segment | ms, four cases (round 2) | ms, four cases (round 3) |
| --- | --- | --- |
| read `cases.json` + `JSON.parse` | ~101 | ~117 |
| `intern` | 110 | 104 |
| `searchRuns` | 331 | 232 |
| path rebuild + patch + `join` | 41 | 50 |
| `JSON.stringify` | 30 | 30 |
| write | 12 | 11 |
| module load, type stripping | 18 | 30 |

(`read`/`parse`, `stringify` and `write` are the same code in both trees; their differences are the disk and the
machine, not the change.)

`--cpu-prof` and `--trace-opt --trace-deopt` on the round-2 code say where the search's 331 ms really went: about
300 ms of a 0.71 s cold run was TurboFan. `searchRuns` was OSR-compiled six times (15–40 ms a time) and `diffPatch`
four times (30–55 ms), each after an "Insufficient type feedback" deoptimisation: one huge function compiled while it
is still running, from the types only part of it has seen. Warm, the same four cases ran 34/37/29/32 ms — so the
algorithm was never the problem. The round went at the compiler.

## Changes

13. **A round is a function.** The body of round `d` — the `j = 0` diagonal, the four-way interior, the star test,
    the `j = d` diagonal — is now `round(T, prevAt, base, d, A, B, N, M, N1, M1, kStar)`, and `searchRuns` keeps only
    the loop over `d` and the rebuild. *Gate:* the same arithmetic on the same trace, called from the same place with
    the same values; the answers are byte-identical. *Time:* the compiled unit is a tenth of the size, it is called
    once a round (about 3,800 times a case), and its feedback is complete before it is hot, so it is
    OSR-compiled once, not six times, and deoptimises far less: `searchRuns` 331 → 232 ms, of which the compile
    itself is most of the difference.
14. **The patch writer is three functions.** `diffPatch` no longer assembles the patch inline: `collectChanges`
    turns the runs into change runs, `buildHunks` groups them into hunks by the six-kept-lines rule, and `writePatch`
    writes the bytes. *Gate:* same hunks, same context, same `%` line. *Time:* `diffPatch`'s own OSR compile
    (30–55 ms, four times) is gone; each of the three is smaller than the old body and is compiled once.
15. **A sixteen-line diff at module load.** `WARM_OLD`/`WARM_NEW`, forty runs, both directions, before any real
    case. *Gate:* it returns a patch nobody reads; nothing global it touches is state the cases depend on (the
    trace, the run arrays and the id table are sized and reused, not consumed). *Time:* the hot functions meet every
    branch and both directions once with the real types, so the first case's compile is not also the first
    feedback: ~2–4% off the whole run, measured against the same code without it.
16. **A dead diagonal is written dead.** The one place round 2's sentinel scheme was not enough: a diagonal whose
    two parents are both dead (no path can reach it) started its snake at `HUGE + 1`, past the end of both middles,
    where `A[nx + 1]` and `B[ny + 1]` are both `undefined` — equal — and the snake never stopped. It now writes
    `HUGE` there, which is exactly makefun-diff's `undefined` for that diagonal. *Gate:* the dead value is what the
    reference stores, and nothing reads a dead diagonal but the two candidate tests that reject it. *Time:* one
    comparison a diagonal, ~0.9% of the run, measured A/B against the same code without it.

## The bug change 16 fixes (round 2's entry has it)

`run({ old: "\ncddcbabb\r\n", new: "acbdcb\n\rdd" })` loops forever in round 2's code (the entry at
`cbd02d68`). Both texts are two lines that share nothing, so the edit distance is 4 = N + M, and the hit only lands
on round 4 — the last round the search may run. By then the low diagonals are dead: round 4's diagonal `j = 1` has
both parents dead, and round 2's code walked a snake from `HUGE + 1`, where `A[nx + 1]` and `B[ny + 1]` are both
`undefined`, to the end of time. Every case whose answer lands at `d` near `N + M` — texts that share almost no
line — hangs, and a hang inside the 10-second budget is a lost case. The practice set (d ≈ 3,800 against N + M ≈
48,000) and every generated instance (d ≈ 3,700–4,100 against N + M ≈ 45,000–60,000) is nowhere near it, which is
why the practice set's 4/4 and 64 generated cases never showed it: dead diagonals only appear once `d` passes the
shorter middle's length. Round 1 kept both bound tests in its snake, so it did not have this.

Fixed, the input answers `makefun-diff/1 old=2 new=2 hunks=1 deleted=2 inserted=2 …`, byte-identical to the
reference. Round 2's `j = 0` branch also tested `ap + d !== M` where the reference's `canAdd` is `ap + d < M`; it now
tests `<`, so a diagonal reached by an insertion past the end of the new text is dead as the reference has it, not a
value one past the end.

## Tried, and not kept (round 3)

- **`--no-concurrent-recompilation` from inside `solve.js`** (`setFlagsFromString`): no effect at all — the flag is
  read when the isolate starts, and `--trace-opt` still shows 21 concurrent recompiles. On the command line it is
  real and the largest single lever measured (0.71 → 0.63 s, -12%), but the driver is the baseline's and the flags
  are not ours to set. Worth knowing: the server may or may not run with it.
- **A hand-rolled char-code hash table instead of `split` + `Map` in `intern`**: 94 → 120 ms, ~60 ms net worse. The
  built-in `split` is a C++ scan and a JS loop cannot beat it.
- **Bigger warm-ups** (64, 200, 400, 800, 2,000, 3,000 lines): all slower than the 16-line one — they pay more
  compilation than they save. `round` still deoptimises once on the real data ("Insufficient type feedback" at the
  snake's line comparison); no smaller warm-up shape found that removes it.
- **Splitting the rebuild out of `searchRuns`** into its own function: 0.597 vs 0.602 s, inside noise. Not taken.
- **Sentinels inside the Smi range** (`0x3fffffff` and up) instead of `1 << 30`: no difference; V8 handles both as
  Smis here.
- **A flag scan** (`--maglev`, `--no-lazy-feedback-allocation`, `--max-semi-space-size`, `--single-threaded`,
  `--no-flush-bytecode`): no gain or worse, and not ours to set anyway.
- **`package.json` with `{"type": "module"}`**: no difference; the driver already loads `main.ts` as a module.
- **Line offsets pushed instead of interning** (a `pushBlock` that slices from the original text), **dropping the
  four-way unroll**, **`pushBlock` as a loop over lines**: no gain or worse; the four-way interior is still the
  fastest shape measured.
- **Rolling two arrays instead of the trace** (round 2's closest miss, re-measured rather than re-attempted): the
  search's warm time goes 124 → 113 ms, -9%, but the path still has to be recorded to rebuild the script, and
  every encoding tried in round 2 paid the saving back. With the trace the search is 232 ms cold in this round; the
  rolling version would have to record and still come out ahead after the extra 100 ms of encoding, which it did
  not. Not re-attempted.

## Round 2's list, re-checked

- **Rolling arrays**: re-measured, still not worth it (above).
- **`Uint16Array` trace**: not re-tried; the dead value alone breaks it (round 2's note stands).
- **Pre-optimising at load with a big synthetic diff**: replaced by change 15, which is much smaller and does help;
  the big ones are still slower.
- **V8 flags beyond the baseline's**: re-scanned, nothing.

## Measured (round 3)

| what | result |
| --- | --- |
| practice set, the kit's scorer | 4/4, `{"passed":1,"cases_passed":4,"cases_total":4}`, L1 regrade reproduced byte for byte |
| practice set, `answers.json` against rounds 1 and 2 | byte-identical, sha256 `2009ac33…f8120bb6` |
| practice set, end to end, 7 interleaved runs | **0.614 s** (0.608–0.622) against round 2's **0.723 s** (0.715–0.748) = **-15.1%**, against the baseline's **1.493 s** (1.474–1.505) = **2.43x** |
| 16 fresh seeds × 4 cases (`program/generator/draw.ts`), against the generator's oracle | **64/64 identical** |
| 3,000 random tiny pairs (0–19 lines, alphabets of 2–12 symbols, `\n`, `\r\n`, bare last lines, identical texts) | **3,000/3,000 identical** |
| 2,000 random pairs of up to 40 lines over 1–5 distinct lines (ties everywhere), 400 of up to 300 lines | **2,400/2,400 identical** |
| the input that hangs round 2's entry (`"\ncddcbabb\r\n"` vs `"acbdcb\n\rdd"`) | answers, byte-identical to the reference |
| two runs of `main.ts` | identical byte for byte |
| repository size | 6 files, 53,028 bytes, against the 1 MiB cap |

# Round 4 (2026-11-29): the search stops computing the diagonals that cannot reach the end

Round 3 left the search at 204 ms of a 333 ms solve, and the compiler work already squeezed out of it. This round
goes at the search itself, and at nothing else: the script it produces is unchanged, and the only thing bought is
CPU time.

## Where round 3's time was going (4 practice cases, one process, cold)

| phase | round 3 |
| --- | --- |
| intern | 75.2 ms |
| search | 204.3 ms |
| collectChanges + buildHunks | 18.0 ms |
| writePatch | 35.3 ms |
| solve() total | 333.1 ms |

The same process, warm (three more passes): intern 62.5, search 110.3, changes 8.0, patch 20.9 ms.

- `--always-sparkplug` 0.637 s, default 0.599 s, `--no-opt` 2.35 s: the optimiser is worth about 6%, so the search
  is bound by memory and not by arithmetic.
- `--trace-opt`/`--trace-deopt` found one real deoptimisation: `round`, bytecode offset 1155, the `nx++` inside the
  `j = d` branch's snake ("Insufficient type feedback for unary operation"), plus "wrong map" in `intern` and
  "Insufficient type feedback for call" in `pushBlock`. Two extra warm-up pairs (change 3 below) remove every one
  of them and are worth about 1%.
- The first touch of the trace costs real time here: writing 32 MB into a fresh `Int32Array` takes 57–60 ms in a new
  process (`fill` of the same 32 MB: 48.6 ms), i.e. roughly 6 µs a page — this machine faults expensively. The old
  64 MB trace also triggers a Mark-Compact at load ("external memory pressure", 9.3 ms); 12 M slots (48 MB) does
  not, and 14 M (53 MB) does. Change 4 keeps the 12 M slots.
- What is left is the search walking the whole diamond: on the practice set round 3 computes 28.2 M diagonals and
  touches all 28.8 MB of the trace.

## The one change: a band around the diagonal both ends can meet on

A path on diagonal k at round d is at least `|kStar - k|` edits short of the end — kStar = N1 - M1 is the only
diagonal both ends lie on, and a round moves k by exactly one — so a path of `bound` edits or fewer can only stand
on diagonals with `|kStar - k| <= bound - d`. Everything outside that band is off every path that could win.

What makes the prune safe is that it is closed: the parents of a diagonal inside the band are inside the band too,
because `|kStar - (k ± 1)| <= |kStar - k| + 1 <= bound - (d - 1)`. So by induction from round 0 every value inside
the band is exactly the value makefun-diff's unpruned search computes there, the hit test on kStar reads the same
value at the same round, and the path rebuilt from the snapshots is the same path. Nothing about the script
changes: the deletion still beats the insertion on a tie, every snake is still followed to its end, and the
diamond's two edge diagonals are still computed whenever the band reaches them (they are the only diagonals with a
missing parent).

`bound` has to be at least the edit distance, which is what the search is for. It starts at 4096 (or at |kStar| when
the two middles differ by more than that) and runs rounds 1..bound. When no round up to `bound` reaches both ends,
`bound` grows by an eighth and the rounds already written are widened by filling in only the diagonals the wider
band adds at their two ends — left end first, so each round reads parents the round before it has already widened.
The total work is still the slots of the final band, not one band per attempt. On the practice set (bound 4096
against D = 3477..3979) it never widens; a case with D > 4096 widens once.

Measured on the practice set: 16.4 M diagonals instead of 28.2 M — **58.3%** of the diamond, with no widening at all.

## Changes (round 4)

1. **`round` is `roundB(..., jlo, jhi)`.** It computes diagonals `jlo..jhi` of its round instead of `0..d`: the
   interior loop stops at `jEnd` (`jhi`, or `d - 1` when the band still spans the diamond's right edge, which keeps
   its deletion-only branch), and the block's left sentinel is written where the diamond's left edge is. *Gate:* the
   same values on every diagonal the band holds, and the diamond's edges are unchanged. *Time:* 42% of the diagonals
   are not computed and their pages are never touched.
2. **`searchRuns` computes the band and widens it.** Per round it derives `lo`/`hi` from `bound`, and when a whole
   attempt finds no hit it grows `bound` and fills the newly added edge regions of every round already written.
   *Gate:* widening only adds diagonals that were off every path of `bound` edits, and every one of them is computed
   by the same `roundB`. *Time:* the search walks its band and not the diamond.
3. **Two more warm-up pairs** (`WARM_END_1`, `WARM_END_2`, the smallest inputs whose last round runs the `j = d`
   branch's snake) so `roundB`'s edge branch is compiled and typed before the first real case. *Gate:* warm-up
   answers are discarded. *Time:* about 1%, and every deoptimisation in the profile is gone.
4. **The trace starts at 12,000,000 slots** instead of `1 << 24` (48 MB, under the point where the first Mark-Compact
   fires at load). *Gate:* the block layout is unchanged, and the buffer still grows (doubling) if a case needs more.

## Measured (round 4)

| what | result |
| --- | --- |
| practice set, the kit's scorer | 4/4, `answers.json` sha256 `2009ac33…f8120bb6` |
| practice set, end to end, 11 interleaved runs, `taskset -c 0`, user+sys | **0.557 s** (0.551–0.563) against round 3's **0.627 s** (0.612–0.642) = **-11.2%**; against round 3 plus changes 3 and 4 only (**0.610 s**) = **-8.7%** |
| 8 generated cases with D = 4098..4463 (one widening each), 7 interleaved runs | **1.017 s** (1.007–1.042) against round 3's **1.143 s** (1.117–1.146) = **-11.0%** |
| search phase, 4 practice cases, cold / warm | 204.3 → **156.0 ms** / 110.3 → **76.7 ms** |
| diagonals computed, practice set | 16.4 M against the diamond's 28.2 M = **58.3%** |
| oracle, 40 fresh seeds × 4 generated cases | 160/160 byte-identical |
| oracle, 40 hand-built cases of D = 1590..4992 (block moves, big offsets, CRLF, bare last lines, 40-line duplicates) | 40/40 byte-identical |
| oracle, 3,600 random tiny and duplicate-heavy pairs | 3,600/3,600 byte-identical |
| oracle, 20 edge cases (empty texts, single lines, no trailing newline, CRLF, reordered blocks) | 20/20 byte-identical |
| two runs of `main.ts` | identical byte for byte |
| repository size | 63,634 bytes, against the 1 MiB cap |

## Tried, and not kept (round 4)

- **A `Uint16Array` trace.** The dead sentinel has to become `N1 + 1`, and six places then need an explicit
  `ap <= N1` guard (`byDeletion`/`byInsertion` in the four-unrolled interior, the tail loop, and the rebuild) or a
  dead old-parent is read as alive and the answer is wrong (3/4 on the practice set until the guards went in).
  With the guards it is correct but slower: median 0.630–0.637 s against 0.612 s, and the search phase 220.5 ms cold
  against 198.3 ms. Measured on its own, a `Uint16Array` load is 35% slower than an `Int32Array` load and a store 50%
  slower here (3 × 8 M loads: 66.7 ms against 49.6 ms), which more than eats the halved page faults.
- **Pre-touching the trace at load** (`trace.fill(0)`): slower. It touches the whole 48 MB to save the 32 MB the
  search would fault anyway.
- **A cheap upper bound on D instead of widening.** Three attempts, all useless: unique-line anchors + LIS gives
  U/D = 3.8–5.5 (these lines repeat far too much), a greedy next-occurrence common subsequence gives 11–18, and
  running the real search on the first 1/8 of both texts and multiplying by 8 is off by -24%..+31% over 20 cases —
  wide enough that the band it buys is worth less than the probe costs, and an underestimate would have to restart.
- **Widening by an inline loop instead of calling `roundB`.** 108 ms of widening against 62 ms: the widen path is
  cold code either way, and the per-round call is not what it costs.
- **A fixed `bound` (4200) with no widening.** Fastest of all on the practice set (0.577 s) but it is a constant
  fitted to this generator: below D it has nowhere to go, above it the band is loose. The widening version is 0.557 s
  and has no such constant — 4096 is only a starting point.
- **Round 3's list, re-checked where this round touched it.** Rolling `prev`/`cur` arrays: still not worth it (the
  band already removes the memory that made it attractive, and its rebuild cannot be made exact cheaply). Hand-written
  open-addressing map for `intern`: still slower than `Map` (82.2 ms against 59.4 ms for 4 cases; a sampled hash 90.5).
  Bigger warm-ups (1000/3000 iterations): still slower than the 40 + 40 the entry ships.

## Where round 4's time was going (4 practice cases, one process, instrumented)

| phase | cold | warm (x3) |
| --- | --- | --- |
| `intern` | 86.0 ms | 65.8–74.9 ms |
| `search` (`searchRuns` + `roundB`) | 151.6 ms | 72.3–72.8 ms |
| `collectChanges` + `buildHunks` | 5.7 ms | 0.7 ms |
| `writePatch` | 36.2 ms | 11.7–12.0 ms |
| `solve()` total | 275.6 ms | ~159 ms |

The first case of a process is always ~50 ms slower than the other three, whichever case it is (109/91/104/107
vs 41–63 ms): ~40 ms of that is TurboFan compiling the hot functions, ~10 ms the first faults on the trace's
pages. `--trace-opt` puts a number on the compiles (wall time on the compiler thread, which shares the core with
the main thread; `taskset -c 0`): `writePatch` **39.6** ms, `roundB` 17.5, `searchRuns` 13.4 + 13.1 (compiled
twice — once on-stack while it runs, once normally), `intern` 5.8 + 4.4, `collectChanges` 7.2, `buildHunks` 2.0 +
1.8, `pushBlock` 1.9 — **106.6 ms** in all. That is the largest single item left, larger than `intern`'s 86 ms,
and the grade runs on one CPU, where a compiler thread is not free.

## Changes (round 5)

One theme: delete code TurboFan has to generate but the run does not need.

1. **The last line carries its own "%".** `intern` now writes `parts[last] = body + '\n%'` for a text that does
   not end in a newline, so `pushBlock` takes `(out, lines, from, to, mark)` with no `bare` flag and no second
   branch, and `writePatch` no longer computes `oldBareAt` / `newBareAt`. *Gate:* `mark + "body\n%" + "\n"` is the
   same string as `mark + "body" + "\n%\n"`; `seen` and `ids` are finished before `parts[last]` is rewritten, and
   `parts` is only ever read by the writer. *Time:* `pushBlock` 187 → 102 bytes of bytecode, `writePatch` 706 →
   603, and the writer's compile **39.6 → 18.0 ms** — it is compiled on the first case, while it runs.
2. **`collectChanges` decides the hunks; `buildHunks` is gone.** When a run is pushed, the last run of the open
   hunk is compared with it (`o - (changeO[prev] + changeDels[prev]) <= 2 * CONTEXT`) and `hunkStart` / `hunkEnd`
   are filled there, so the separate pass and its array of run indices have nothing left to do. *Gate:* the same
   rule in the same order — a hunk is a function of the runs alone. *Time:* one fewer compiled function
   (`buildHunks`, 153 bytes, 3.7 ms of compile, 5.1 ms sampled) and one fewer pass; the warm `changes` phase stays
   0.7 ms.
3. **`rebuildRuns` is a function of its own.** The path walk and the reverse merge moved out of `searchRuns`
   (1573 → 1038 bytes) into a 540-byte function. *Gate:* the same code, moved. *Time:* `searchRuns` is no longer
   compiled by TurboFan **at all** on the four practice cases (26.5 ms of compile gone) and `rebuildRuns` compiles
   once, in 8.9 ms.

Compile total across the four cases: **106.6 → 67.3 ms**. Warm `solve()` is 159.5 → 157.5 ms, i.e. unmoved — this
round buys compile time, not steady-state time, and the full-process numbers below are the ones that count.

## Measured (round 5)

| what | result |
| --- | --- |
| practice set, the kit's scorer | 4/4, `answers.json` sha256 `2009ac33…f8120bb6` |
| practice set, end to end, 7 interleaved runs, `taskset -c 0`, user+sys | **0.507 s** (0.499–0.513) against round 4's **0.526 s** (0.519–0.538); all 7 pairs faster, paired median **−0.019 s = −3.6%** |
| two more 7-run batches on the same pair | paired medians **−0.017 s** and **−0.028 s**; 21 pairs, 21 in round 5's favour |
| the official `makefun-diff` 1.0.0, 5 interleaved runs in the same batch | 1.395 s (1.392–1.413), i.e. **2.75×** against 0.507 s |
| TurboFan compile, 4 practice cases, `--trace-opt` | 106.6 → **67.3 ms**; `searchRuns` no longer compiled |
| bytecode, `roundB` / `searchRuns` / `rebuildRuns` / `collectChanges` / `buildHunks` / `pushBlock` / `writePatch` | 1283 / 1573 / — / 333 / 153 / 187 / 706 → 1283 / 1038 / 540 / 496 / — / 102 / 603 |
| oracle, 40 fresh seeds × 4 generated cases | 160/160 byte-identical |
| oracle, 24 hand-built cases of D = 1590..4794 (block moves, big offsets, CRLF, bare last lines, duplicates) | 24/24 byte-identical |
| oracle, the four widening-path cases | 4/4 byte-identical: round 3's hang input, D = 4200 block swap, D = 10076 nearly disjoint, D = 11984 with kStar = -6000 |
| oracle, 30 stress cases (D > 2048), 3,600 fuzz pairs, 20 edge cases, 24 earlier edge cases | all byte-identical |
| two runs of `main.ts` | identical byte for byte |
| repository size | ≈74.9 KB, against the 1 MiB cap |

## Tried, and not kept (round 5)

- **A persistent `intern` map across cases** (cap 1<<20): 0.536 s against 0.520 s. The table is bigger than the
  lines a case adds, so the probes get slower.
- **`seen.clear()` per case, one map reused:** 0.527 s. Same table size, same result.
- **Load-time warm-ups to pre-compile the hot functions.** 80 tiny diffs do not trigger TurboFan at all
  (`--trace-opt` shows nothing). Every "mini practice case" shape tried — 2400/200 ×4, 2400/200 ×2, 1200/100 ×4,
  3600/300 ×3, disjoint 200×20 / 300×10 / 500×6 / 500×12 / 1000×3, 40 + 40 + 16 pairs of 500-line disjoint
  texts — made the whole process slower (0.541 against 0.521; 0.309 against 0.295), and the ones big enough to
  optimise anything also made `roundB` deoptimise inside case 0 (`deopt-eager, Insufficient type feedback for
  unary operation`, bytecode offset 98) and recompile, which is worse than compiling it once with the real types.
- **Blocking `pushBlock`'s inlining** (`--max-inlined-bytecode-size=150` → 0.518 s, `=100` → 0.525 s, `=0` or
  `--no-turbo-inlining` → 0.529 s). It does cut `writePatch`'s compile from 24.9 to 9.2 ms, but the un-inlined
  calls cost more than that in the run. (Not a change we could ship anyway: the driver sets the flags.)
- **Two-way unrolling of `roundB`** (`quad = jEnd - 1`, `j += 2, k += 4`): 0.539 against 0.522. The four-way
  unroll stays.
- **A bigger young generation** (`--max-semi-space-size=32` / `=64`): 0.531 / 0.532. Again a flag we cannot set.
- **A trace of 1<<22 slots, or writing no trace at all** (diagnostic variants): 186 / 193 ms warm against 125 ms.
  The 4-byte store is not what the search costs; changing the writes only breaks what V8 does with them.
- **One `pushBlock` call site fed by a segment array** (four calls → one): `writePatch`'s compile went *up*, to
  19.6–21.3 ms, and the total was flat (0.508 s).
- **Template literals → `+` concatenation in `writePatch`:** 0.520 s.
- **Lifting the widen path out of `searchRuns`:** 0.504 against 0.504 s — inside the noise, and it is code moved
  for nothing. Round 4's list was not re-run: `intern`'s map and the search's writes are the same code they were.
