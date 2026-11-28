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
