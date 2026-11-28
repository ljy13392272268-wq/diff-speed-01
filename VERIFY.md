# Verification — round 5

Only `solve.js` and `CHANGES.md` changed. `main.ts`, `LICENSE` and `.makefun/owner.json` are byte for byte the
files of commit 743d672a:

```
sha256  main.ts              410b161b4cdd6c8e269122d2d19612ecb5bfd34e6cc0a849e0dd52bff6e2324b
        LICENSE              Copyright (c) 2026 ljy13392272268-wq
        .makefun/owner.json  {"wallet": "J5toD281hUZ2shg3eQc1Ac77JuXfZHtuPwVWkngPMy1g"}
```

Everything below was run on the same machine: Node 22.23.4 (V8 12.4.254.21-node.57), Linux x86-64, one core
(`taskset -c 0` for every timed run), 2 GB.

## 1. The practice set

```
$ MAKEFUN_INPUT_DIR=kit/practice/input MAKEFUN_OUTPUT_DIR=out node main.ts
$ node tools/check.mjs out/answers.json kit/practice/reference/expected.json
{"sha256":"2009ac33d9bac5da22f5d97d0e39318ccd8efba1b2f37b4b6c18fa73f8120bb6","passed":4,"total":4,"fails":[]}
```

`answers.json` is byte-identical to the file round 4 produced.

## 2. Two runs are one run

Two separate `node main.ts` runs wrote `answers.json` files with the same sha256
(`2009ac33…f8120bb6`), i.e. `cmp` is silent. Nothing in `solve.js` reads a clock, a random source, the network or
the environment, and nothing is imported.

## 3. Against the house `makefun-diff` 1.0.0, byte for byte

| what | cases | result |
| --- | --- | --- |
| the generator (`streamFor(seed, 'case', k)` + `generate()`), 40 seeds not used before | 160 | 160/160 identical |
| hand-built large cases: block moves, big offsets, CRLF, bare last lines, 40-line duplicate pools, D = 1590..4794 | 24 | 24/24 identical |
| stress, D > 2048 | 30 | 30/30 identical |
| tiny and duplicate-heavy random pairs | 3,600 | 3,600/3,600 identical |
| edge cases (empty texts, one line, no trailing newline, `ab` vs `ab\n`, CRLF vs LF, reordered blocks) | 20 | 20/20 identical |
| the earlier edge set | 24 | 24/24 identical |

The four widening-path cases the handoff names, each run through both implementations in one process:

| case | D | result |
| --- | --- | --- |
| round 3's hang input, `old = "\ncddcbabb\r\n"`, `new = "acbdcb\n\rdd"` | 4 | identical |
| 2,100-line block swapped inside 12,000 lines | 4,200 | identical |
| two texts of 5,000 / 5,100 lines sharing 60 | 10,076 | identical |
| 9,000 lines against 3,000, kStar = −6,000 | 11,984 | identical |

The band starts at 4,096 edits and widens by `bound + (bound >> 3) + 64`; the last three cases each take several
widening rounds, and every widened diagonal is computed twice — once by the widening fill and once by the plain
round — and the two agree, or these answers would not match.

## 4. Time

Full process, `user + sys`, 7 interleaved runs per batch (`taskset -c 0`, one run per implementation per round),
three batches on the same two files:

```
batch   round 4 median   round 5 median   paired differences (round 4 − round 5, ms)
1       0.513 s          0.492 s          17  17  22  21  17  18  17
2       0.526 s          0.507 s          20  16  18  19  17  20  25
3       0.521 s          0.496 s          25  25  28  25  31  41  109
```

All 21 pairs favour round 5; the paired medians are 17, 19 and 28 ms, i.e. −3.3% to −5.4% of a run. Batch 3 ran
on exactly the `solve.js` in this zip and includes one round-4 run at 0.615 s, a machine hiccup; the paired
median is robust to it, the mean is not.

The official `makefun-diff` 1.0.0, timed in the same batch, is 1.395 s — 2.75× round 5. Round 4's note quotes
3.75× from a batch where the baseline measured 1.945 s; the multiple against the baseline moves with the machine,
so only same-batch numbers mean anything, and round 5's gain over round 4 is measured as a paired difference.

## 5. Size

The tree in this zip is ≈74.9 KB of files (≈75 KB with directory entries and block padding), against the 1 MiB cap.
