// solve.js — a faster drop-in for makefun-diff 1.0.0 (MIT).
//
// run(input) returns, for every { old, new } of two strings, exactly the patch makefun-diff 1.0.0 returns,
// one JSON string: the same line counts, the same hunks, the same lines kept, deleted and inserted.
//
// The rule (makefun-diff 1.0.0's, kept word for word in its header):
//   Lines. A text is cut after every "\n" (the only separator; a "\r" is part of its line) and a last line
//   with no "\n" is a line too. Two lines are equal when they are the same code units, their "\n" (or its
//   absence) included.
//   The edit script. The lines both texts share at their start are kept, then the lines they share at their
//   end, of the lines left. Between them, Myers's greedy search runs from the first lines: for d = 0, 1, 2, ...
//   edits and each diagonal k = x - y from -d to d in steps of 2, the furthest point a path of d edits reaches
//   on k is one old line past the furthest (d-1)-point on k - 1 (a deletion) or one new line past the furthest
//   (d-1)-point on k + 1 (an insertion), whichever lies further into the old text, and the deletion when both
//   reach the same point; a move past the end of either text is no candidate, no edge diagonal is pruned, and
//   from that point the path keeps every line equal in both as far as it can. The first path to reach both
//   ends is the edit script.
//   The patch. A first line "makefun-diff/1 old=<N> new=<M> hunks=<H> deleted=<D> inserted=<I>", then each
//   hunk a line "@ <os> <ol> <ns> <nl>" and one line per line it covers: "=" and the line kept, "-" deleted,
//   "+" inserted; each run of changes lists its deletions before its insertions, a hunk shows up to 3 kept
//   lines before and after each change run and joins two runs at most 6 kept lines apart; a line that ends its
//   text without a newline is written with one and followed by a line "%". Identical texts are the first line
//   alone.
//
// Where the time goes in makefun-diff 1.0.0, and what this file does instead:
//   - it allocates a { oldPos, lastComponent } object for every diagonal step of the search (millions of them
//     on a 30k-line pair) and walks a linked list of components to rebuild the script. Here every line is
//     interned to an integer id once, the search keeps oldPos in flat Int32Arrays, and the script is rebuilt
//     from a per-round snapshot of the diagonals.
//   - its diagonals are addressed by the signed k (k - 1 and k + 1 in one stride-1 array), so the two reads
//     of a step are far apart whenever the round is wide. Here round d's diagonals are dense, j = (k + d) / 2,
//     and a step reads prev[j] and prev[j + 1] — adjacent words.
//   - it tests each candidate with a chain of undefined and end checks. Here an absent diagonal is a huge
//     oldPos, so the one "past the end of the old text" test that rejects a deletion at the edge rejects it
//     too, and the whole choice is two comparisons.
//   - it walks every snake with three tests per line. Here each text's middle ends in a sentinel that no line
//     can equal, and the two sentinels differ, so "past the end of either text" is one comparison: the snake
//     walks on the line comparison alone. A diagonal with both parents dead is the one place that is not
//     enough — its snake would start past both ends and never stop — so it is written dead, as makefun-diff's
//     undefined is, on a test a round.
//   - it tests "is this the end" on every diagonal. Here the search tests it once per round, on the one
//     diagonal both ends can meet on, after that round's diagonals are all written.
//   - it writes its patch through a per-line helper. Here the writer pushes one string per line and joins once.
//   - its one huge diffPatch and one huge search loop are compiled whole, on the first case, while they are
//     still running: V8's on-stack replacement has only seen part of the types by then, so it deoptimises and
//     recompiles them, several rounds of it per case. Here the per-round work is a function of its own and the
//     patch phases are functions of their own, so each is small enough to compile quickly and has been called
//     thousands of times, with every branch seen, before it is hot; a tiny diff at load gives them that first
//     pass of feedback.
// Everything else — the prefix and suffix, the tie-break (the deletion when both candidates reach one point),
// the hunk rule, the "%" marker — is makefun-diff 1.0.0's, unchanged.

export const FORMAT = 'makefun-diff/1';
export const CONTEXT = 3;

const KEEP = 0;
const DELETE = 1;
const INSERT = 2;

/**
 * An absent diagonal: an oldPos no real path can hold. It lies far past the end of any text, so the "one
 * past the last old line" test that rejects a deletion at the edge rejects it too, with no test of its own.
 */
const HUGE = 1 << 30;

/**
 * The two end-of-text sentinels the search walks its snakes into: one per text, distinct, and no line id is
 * either (ids are twice a line's number, plus its newline bit). A snake stops when either pointer reaches its
 * text's sentinel, which is exactly "the next line is past the end of that text".
 */
const END_A = 0x7ffffffe;
const END_B = 0x7fffffff;

// Scratch buffers, reused from one run() to the next. Nothing of one case's answer survives into another's:
// every search overwrites the slots it reads and every output string is built anew. The snapshot starts wide
// enough for an edit script of nearly 6,000 edits, so the usual case never grows it (its untouched pages are
// never touched, so the width costs nothing) and the search never pays for a copy mid-way.
let trace = new Int32Array(12000000);
let traceAt = new Int32Array(1 << 16);
let revKind = new Int32Array(1 << 14);
let revCount = new Int32Array(1 << 14);
let runKind = new Int32Array(1 << 14);
let runCount = new Int32Array(1 << 14);

/** A text's lines, each with its "\n" (the last one without, when the text does not end in one). */
export function tokenize(text) {
  const parts = text.split('\n');
  const last = parts.length - 1;
  const lines = [];
  for (let i = 0; i < last; i++) lines.push(`${parts[i]}\n`);
  if (parts[last] !== '') lines.push(parts[last]);
  return lines;
}

/**
 * A text's lines as integer ids: equal lines (the same code units, their "\n" or its absence included) get
 * one id. The id is the number `seen` gives a line's text times two, plus one when the line carries its
 * "\n" — so a last line with no newline never equals a line with one. Both texts of a case share one `seen`,
 * so a line of the old text and the same line of the new one carry the same id. One slot past the last line
 * is left for the search's end-of-text sentinel.
 */
function intern(text, seen) {
  const parts = text.split('\n');
  const last = parts.length - 1;
  const n = parts[last] === '' ? last : last + 1;
  const ids = new Int32Array(n + 1);
  for (let i = 0; i < last; i++) {
    const body = parts[i];
    let id = seen.get(body);
    if (id === undefined) {
      id = seen.size;
      seen.set(body, id);
    }
    ids[i] = (id << 1) | 1;
  }
  if (n > last) {
    const body = parts[last];
    let id = seen.get(body);
    if (id === undefined) {
      id = seen.size;
      seen.set(body, id);
    }
    ids[last] = id << 1;
    // The line that ends its text without a newline is written with one and followed by the "%" line; carrying
    // both in the stored line lets the writer emit it like any other line.
    parts[last] = body + '\n%';
  }
  return { parts, ids, n };
}

/** Grows the snapshot buffer to hold at least `need` ints. */
function growTrace(need) {
  let cap = trace.length;
  while (cap < need) cap *= 2;
  const next = new Int32Array(cap);
  next.set(trace);
  trace = next;
}

/**
 * One round of the search: round d's diagonals are written into the trace block at `base` from round d - 1's
 * block at `prevAt` (diagonal j at slot j + 1), and the return value is the j of the one diagonal both ends
 * can meet on when this round reaches both ends, or -1. `A` and `B` are the two middles, one line past each
 * end holding its sentinel.
 */
function roundB(T, prevAt, base, d, A, B, N, M, N1, M1, kStar, jlo, jhi) {
  T[base] = HUGE;
  let hit = -1;
  let nx;
  let ny;
  let j = jlo;
  let k = 2 * j - d;
  // The leftmost diagonal of the band: when the band still spans the diamond's left edge, no k - 1 path
  // exists, so only an insertion can reach it. Otherwise both its parents are inside the previous band.
  if (j === 0) {
    // Only an insertion into a parent inside both middles can reach this diagonal; a dead parent, or one
    // whose insertion would land past the end of the new text, leaves the diagonal dead like makefun-diff.
    const ap = T[prevAt + 1];
    if (ap + d < M && ap < N1 + 1) {
      nx = ap;
      ny = nx + d;
      while (A[nx + 1] === B[ny + 1]) {
        nx++;
        ny++;
      }
      T[base + 1] = nx;
      if (nx === N1 && ny === M1) hit = 0;
    } else {
      T[base + 1] = HUGE;
    }
    j = 1;
    k = 2 - d;
  }
  // The interior: both parents exist. Four diagonals a turn: each one's k - 1 parent is the one before
  // it's k + 1 parent, so the four share three loads, and the loop's own bookkeeping is paid once for four.
  const jEnd = jhi === d ? d - 1 : jhi;
  if (hit < 0 && j <= jEnd) {
    const quad = jEnd - 3;
    for (; j < quad; j += 4, k += 8) {
      const rp1 = T[prevAt + j];
      const ap1 = T[prevAt + j + 1];
      const xd1 = rp1 + 1;
      const bd1 = xd1 <= N1 ? xd1 : -2;
      const bi1 = ap1 - k <= M1 ? ap1 : -2;
      let n1 = bd1 >= bi1 ? xd1 : ap1;
      // Both parents dead: the diagonal is dead too, and a snake from past the end would never stop.
      if (n1 > N1) T[base + j + 1] = HUGE;
      else {
      let y1 = n1 - k;
      while (A[n1 + 1] === B[y1 + 1]) {
        n1++;
        y1++;
      }
      T[base + j + 1] = n1;
      }
      const ap2 = T[prevAt + j + 2];
      const k2 = k + 2;
      const xd2 = ap1 + 1;
      const bd2 = xd2 <= N1 ? xd2 : -2;
      const bi2 = ap2 - k2 <= M1 ? ap2 : -2;
      let n2 = bd2 >= bi2 ? xd2 : ap2;
      if (n2 > N1) T[base + j + 2] = HUGE;
      else {
      let y2 = n2 - k2;
      while (A[n2 + 1] === B[y2 + 1]) {
        n2++;
        y2++;
      }
      T[base + j + 2] = n2;
      }
      const ap3 = T[prevAt + j + 3];
      const k3 = k + 4;
      const xd3 = ap2 + 1;
      const bd3 = xd3 <= N1 ? xd3 : -2;
      const bi3 = ap3 - k3 <= M1 ? ap3 : -2;
      let n3 = bd3 >= bi3 ? xd3 : ap3;
      if (n3 > N1) T[base + j + 3] = HUGE;
      else {
      let y3 = n3 - k3;
      while (A[n3 + 1] === B[y3 + 1]) {
        n3++;
        y3++;
      }
      T[base + j + 3] = n3;
      }
      const ap4 = T[prevAt + j + 4];
      const k4 = k + 6;
      const xd4 = ap3 + 1;
      const bd4 = xd4 <= N1 ? xd4 : -2;
      const bi4 = ap4 - k4 <= M1 ? ap4 : -2;
      let n4 = bd4 >= bi4 ? xd4 : ap4;
      if (n4 > N1) T[base + j + 4] = HUGE;
      else {
      let y4 = n4 - k4;
      while (A[n4 + 1] === B[y4 + 1]) {
        n4++;
        y4++;
      }
      T[base + j + 4] = n4;
      }
    }
    for (; j <= jEnd; j++, k += 2) {
      const rp = T[prevAt + j];
      const ap = T[prevAt + j + 1];
      const xd = rp + 1;
      const byDeletion = xd <= N1 ? xd : -2;
      const byInsertion = ap - k <= M1 ? ap : -2;
      nx = byDeletion >= byInsertion ? xd : ap;
      if (nx > N1) T[base + j + 1] = HUGE;
      else {
        ny = nx - k;
        while (A[nx + 1] === B[ny + 1]) {
          nx++;
          ny++;
        }
        T[base + j + 1] = nx;
      }
    }
  }
  // The band's right end on the diamond's edge (diagonal d): no k + 1 path exists, only a deletion.
  if (jhi === d && hit < 0) {
    const rp = T[prevAt + d];
    nx = rp + 1;
    if (nx <= N1) {
      ny = nx - d;
      while (A[nx + 1] === B[ny + 1]) {
        nx++;
        ny++;
      }
      T[base + d + 1] = nx;
      if (nx === N1 && ny === M1) hit = d;
    } else {
      T[base + d + 1] = rp + 2;
    }
  }
  // The star diagonal of this round, when it is an interior one: the only one tested.
  if (((kStar + d) & 1) === 0) {
    const jStar = (kStar + d) >> 1;
    if (jStar >= 1 && jStar < d && T[base + jStar + 1] === N1) hit = jStar;
  }
  return hit;
}

/**
 * Walks the winning path back through the per-round snapshots, collecting its pieces in reverse: each step
 * repeats the search's own choice on the parent round's diagonals, so the path is the one the search took.
 * Then reverses into the forward script, coalescing runs of one kind. Cold-ish code, kept out of `searchRuns`
 * so the function the compiler optimises twice is smaller.
 */
function rebuildRuns(T, traceAt, foundD, foundJ, N1, M1) {
  const capacity = 2 * foundD + 4;
  if (revKind.length < capacity) {
    revKind = new Int32Array(capacity);
    revCount = new Int32Array(capacity);
  }
  let steps = 0;
  let x = N1;
  let d = foundD;
  let j = foundJ;
  while (d > 0) {
    const base = traceAt[d - 1];
    const rp = T[base + j];
    const ap2 = T[base + j + 1];
    const k = 2 * j - d;
    const xd = rp + 1;
    const byDeletion = xd <= N1 ? xd : -2;
    const byInsertion = ap2 - k <= M1 ? ap2 : -2;
    let start;
    let parent;
    let kind;
    if (byDeletion >= byInsertion) {
      parent = rp;
      start = xd;
      kind = DELETE;
      j--;
    } else {
      parent = ap2;
      start = ap2;
      kind = INSERT;
    }
    const snake = x - start;
    if (snake > 0) {
      revKind[steps] = KEEP;
      revCount[steps++] = snake;
    }
    revKind[steps] = kind;
    revCount[steps++] = 1;
    x = parent;
    d--;
  }
  if (x >= 0) {
    revKind[steps] = KEEP;
    revCount[steps++] = x + 1;
  }
  if (runKind.length < steps + 4) {
    runKind = new Int32Array(steps + 4);
    runCount = new Int32Array(steps + 4);
  }
  let runs = 0;
  for (let i = steps - 1; i >= 0; i--) {
    const kind = revKind[i];
    const count = revCount[i];
    if (runs > 0 && runKind[runs] === kind) runCount[runs] += count;
    else {
      runs++;
      runKind[runs] = kind;
      runCount[runs] = count;
    }
  }
  return runs;
}

/**
 * The runs of the edit script of a[aStart..aEnd) into b[bStart..bEnd), written to runKind/runCount from 1,
 * as (kind, count) in order. Returns how many runs were written. a[aEnd] and b[bEnd] must hold END_A and
 * END_B: the search reads one line past its middle and must stop there.
 *
 * The search is makefun-diff 1.0.0's: round d keeps, for every diagonal k = 2j - d, the path that reaches
 * furthest into the old text, a deletion beating an insertion when both reach one point, and follows every
 * run of equal lines as far as it goes. Round d's diagonals live dense in the trace itself, in one block per
 * round: diagonal j of round d sits at slot j + 1 of the round's block, with a HUGE at slot 0 and at slot
 * d + 2, so round d + 1 reads its two parents at prev[j] and prev[j + 1] without a bounds test of its own.
 * Every round's block is kept (traceAt[d] is where it starts), because the block of round d - 1 is what
 * rebuilds one step of the script once the search has reached both ends.
 *
 * A path can only reach both ends on the diagonal k = N1 - M1, so no other diagonal is tested, and the test
 * of that one is made once the round is written: a hit ends the round, and the diagonals past it in the same
 * round are only ever read by rounds that a hit rules out.
 */
function searchRuns(ai, aStart, aEnd, bi, bStart, bEnd) {
  const N = aEnd - aStart;
  const M = bEnd - bStart;
  const A = ai.subarray(aStart, aEnd + 1);
  const B = bi.subarray(bStart, bEnd + 1);
  const N1 = N - 1;
  const M1 = M - 1;

  // Round 0: the snake from (-1, -1) along diagonal 0.
  let x = -1;
  let y = -1;
  while (A[x + 1] === B[y + 1]) {
    x++;
    y++;
  }
  if (x === N1 && y === M1) {
    if (x < 0) return 0;
    runKind[1] = KEEP;
    runCount[1] = x + 1;
    return 1;
  }

  const maxEdit = N + M;
  if (traceAt.length < maxEdit + 2) traceAt = new Int32Array(maxEdit + 2);

  // Round 0 goes to the snapshot itself: slots 0..2 (HUGE, the end of the first snake, HUGE). Every later
  // round writes its diagonals straight into the snapshot, so the search never copies them.
  let T = trace;
  T[0] = HUGE;
  T[1] = x;
  T[2] = HUGE;
  traceAt[0] = 0;
  let prevAt = 0;
  let traced = 3;

  // The one diagonal the two ends meet on: a path can only reach both ends from it. A path on diagonal k at
  // round d is at least |kStar - k| edits short of the end, so only diagonals with |kStar - k| <= bound - d
  // can lie on a path of `bound` edits or fewer: the search computes that band and nothing else. `bound`
  // starts small and grows by half whenever a round at its end finds no hit; the rounds already written are
  // then widened by filling in only the diagonals the wider band adds, so the whole search still costs the
  // slots of its final band, not one band per attempt.
  const kStar = N1 - M1;
  let bound = kStar < 0 ? -kStar : kStar;
  bound = bound < 4096 ? 4096 : bound;
  bound += 2;
  if (bound > maxEdit) bound = maxEdit;
  let foundD = 0;
  let foundJ = 0;
  let dd = 1;
  for (;;) {
    const stop = bound < maxEdit ? bound : maxEdit;
    for (; dd <= stop; dd++) {
      const lo = -dd > kStar - (bound - dd) ? -dd : kStar - (bound - dd);
      const hi = dd < kStar + (bound - dd) ? dd : kStar + (bound - dd);
      const base = traced;
      const need = base + dd + 3;
      if (need > T.length) {
        growTrace(need);
        T = trace;
      }
      const hit = roundB(T, prevAt, base, dd, A, B, N, M, N1, M1, kStar,
        (lo + dd) >> 1, (hi + dd) >> 1);
      if (hit >= 0) {
        foundD = dd;
        foundJ = hit;
        break;
      }
      T[base + dd + 2] = HUGE;
      traceAt[dd] = base;
      prevAt = base;
      traced = base + dd + 3;
    }
    if (foundD !== 0) break;
    if (bound >= maxEdit) throw new Error('makefun-diff: the search ended without reaching both ends');
    // Widen: every round written so far gains the diagonals the new band adds at its two ends, left end
    // first, so each round reads parents that the round before it has already widened.
    const was = bound;
    bound = bound + (bound >> 3) + 64;
    if (bound > maxEdit) bound = maxEdit;
    for (let e = 1; e < dd; e++) {
      const lo0 = -e > kStar - (was - e) ? -e : kStar - (was - e);
      const hi0 = e < kStar + (was - e) ? e : kStar + (was - e);
      const lo1 = -e > kStar - (bound - e) ? -e : kStar - (bound - e);
      const hi1 = e < kStar + (bound - e) ? e : kStar + (bound - e);
      const a0 = (lo0 + e) >> 1;
      const b0 = (hi0 + e) >> 1;
      const a1 = (lo1 + e) >> 1;
      const b1 = (hi1 + e) >> 1;
      const base = traceAt[e];
      if (a1 < a0) roundB(T, traceAt[e - 1], base, e, A, B, N, M, N1, M1, kStar, a1, a0 - 1);
      if (b1 > b0) roundB(T, traceAt[e - 1], base, e, A, B, N, M, N1, M1, kStar, b0 + 1, b1);
    }
  }
  if (foundD === 0) throw new Error('makefun-diff: the search ended without reaching both ends');

  return rebuildRuns(T, traceAt, foundD, foundJ, N1, M1);
}

/**
 * Appends `mark` and each of lines[from..to) to out, one "\n" after each. Every line of a text carries its
 * "\n"; the intern step has already given a last line that ends its text without one its "\n" and its "%",
 * so no block here has to know which line is last. Runs of two lines and up are joined in one string.
 */
function pushBlock(out, lines, from, to, mark) {
  if (from >= to) return;
  const len = to - from;
  if (len === 1) out.push(mark + lines[from] + '\n');
  else out.push(mark + lines.slice(from, to).join('\n' + mark) + '\n');
}

/**
 * The change runs of the script: each a stretch of deletions and insertions between two kept lines, at old
 * line o and new line p, in four parallel arrays, with the deleted and inserted totals.
 */
function collectChanges(first, last) {
  const changeO = [];
  const changeP = [];
  const changeDels = [];
  const changeIns = [];
  const hunkStart = [];
  const hunkEnd = [];
  let o = 0;
  let p = 0;
  let deleted = 0;
  let inserted = 0;
  let hunk = -1;
  for (let i = first; i < last; i++) {
    const kind = runKind[i];
    const count = runCount[i];
    if (kind === KEEP) {
      o += count;
      p += count;
      continue;
    }
    const at = changeO.length - 1;
    let c;
    if (at >= 0 && changeO[at] + changeDels[at] === o && changeP[at] + changeIns[at] === p) {
      c = at;
    } else {
      c = changeO.length;
      changeO.push(o);
      changeP.push(p);
      changeDels.push(0);
      changeIns.push(0);
      // The hunk this run belongs to: a run at most 2 * CONTEXT kept lines after the last run of the open
      // hunk joins it, anything further starts a new one.
      if (hunk >= 0) {
        const prevChange = hunkEnd[hunk] - 1;
        if (o - (changeO[prevChange] + changeDels[prevChange]) <= 2 * CONTEXT) {
          hunkEnd[hunk] = c + 1;
        } else {
          hunk++;
          hunkStart.push(c);
          hunkEnd.push(c + 1);
        }
      } else {
        hunk = 0;
        hunkStart.push(c);
        hunkEnd.push(c + 1);
      }
    }
    if (kind === DELETE) {
      changeDels[c] += count;
      o += count;
      deleted += count;
    } else {
      changeIns[c] += count;
      p += count;
      inserted += count;
    }
  }
  return { changeO, changeP, changeDels, changeIns, hunkStart, hunkEnd, deleted, inserted };
}

/** The patch: the header, then each hunk's "@" line and the lines it covers. */
function writePatch(a, b, oldText, newText, n, m, changes) {
  const changeO = changes.changeO;
  const changeP = changes.changeP;
  const changeDels = changes.changeDels;
  const changeIns = changes.changeIns;
  const hunkStart = changes.hunkStart;
  const hunkEnd = changes.hunkEnd;

  const out = [`${FORMAT} old=${n} new=${m} hunks=${hunkStart.length} deleted=${changes.deleted} inserted=${changes.inserted}\n`];
  for (let h = 0; h < hunkStart.length; h++) {
    const firstChange = hunkStart[h];
    const lastChange = hunkEnd[h] - 1;
    const oldStart = Math.max(0, changeO[firstChange] - CONTEXT);
    const newStart = changeP[firstChange] - (changeO[firstChange] - oldStart);
    const after = Math.min(CONTEXT, n - (changeO[lastChange] + changeDels[lastChange]));
    const oldEnd = changeO[lastChange] + changeDels[lastChange] + after;
    const newEnd = changeP[lastChange] + changeIns[lastChange] + after;
    out.push(`@ ${oldStart + 1} ${oldEnd - oldStart} ${newStart + 1} ${newEnd - newStart}\n`);
    let at = oldStart;
    for (let c = firstChange; c <= lastChange; c++) {
      const delEnd = changeO[c] + changeDels[c];
      pushBlock(out, a, at, changeO[c], '=');
      pushBlock(out, a, changeO[c], delEnd, '-');
      pushBlock(out, b, changeP[c], changeP[c] + changeIns[c], '+');
      at = delEnd;
    }
    pushBlock(out, a, at, oldEnd, '=');
  }
  return out.join('');
}

/** makefun-diff 1.0.0's patch of input.old into input.new (the header). */
export function diffPatch(input) {
  if (input === null || typeof input !== 'object' || typeof input.old !== 'string' || typeof input.new !== 'string') {
    throw new TypeError('makefun-diff: the input is { old, new }, two strings');
  }
  const oldText = input.old;
  const newText = input.new;
  const seen = new Map();
  const oldSide = intern(oldText, seen);
  const newSide = intern(newText, seen);
  const a = oldSide.parts;
  const b = newSide.parts;
  const ai = oldSide.ids;
  const bi = newSide.ids;
  const n = oldSide.n;
  const m = newSide.n;

  // The common prefix, then the common suffix of what is left.
  let prefix = 0;
  while (prefix < n && prefix < m && ai[prefix] === bi[prefix]) prefix++;
  let suffix = 0;
  while (suffix < n - prefix && suffix < m - prefix && ai[n - 1 - suffix] === bi[m - 1 - suffix]) suffix++;

  // The search walks one line past each middle; both texts put a sentinel no line can equal there.
  const aEnd = n - suffix;
  const bEnd = m - suffix;
  ai[aEnd] = END_A;
  bi[bEnd] = END_B;

  const middle = searchRuns(ai, prefix, aEnd, bi, prefix, bEnd);
  let first = 1;
  let last = 1 + middle;
  if (prefix > 0) {
    runKind[0] = KEEP;
    runCount[0] = prefix;
    first = 0;
  }
  if (suffix > 0) {
    runKind[last] = KEEP;
    runCount[last] = suffix;
    last++;
  }

  const changes = collectChanges(first, last);
  return writePatch(a, b, oldText, newText, n, m, changes);
}


// A tiny diff, run at load: the hot functions meet every branch once, with the same types the real cases
// use, so V8 optimises them with complete feedback instead of deoptimising mid-case.
const WARM_OLD = 'a\nb\nc\nd\ne\nf\ng\nh\ni\nj\nk\nl\nm\nn\no\np\n';
const WARM_NEW = 'a\nb\nX\nd\ne\nf\ng\nh\ni\nj\nY\nl\nm\nn\no\np\nq';
for (let i = 0; i < 40; i++) diffPatch({ old: i % 2 === 0 ? WARM_OLD : WARM_NEW, new: i % 2 === 0 ? WARM_NEW : WARM_OLD });
// Two tiny pairs whose last-round snake runs the j = d branch's loop body, which the pair above never
// reaches: without them round's first real case deopts there for missing feedback.
const WARM_END_1 = { old: '\r\nb\na\r\n', new: 'b\nc\n\r' };
const WARM_END_2 = { old: 'a\na\nb\n\r\n', new: 'b\n\r\na' };
for (let i = 0; i < 40; i++) diffPatch(i % 2 === 0 ? WARM_END_1 : WARM_END_2);

/** makefun-diff 1.0.0's answer for one case's input. */
export function run(input) {
  return diffPatch(input);
}
