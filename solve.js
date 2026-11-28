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
//   - it writes its patch through a per-line helper. Here the writer pushes one string per line and joins once.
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

// Scratch buffers, reused from one run() to the next. Nothing of one case's answer survives into another's:
// every search overwrites the slots it reads and every output string is built anew. The snapshot starts wide
// enough for an edit script of nearly 6,000 edits, so the usual case never grows it (its untouched pages are
// never touched, so the width costs nothing) and the search never pays for a copy mid-way.
let trace = new Int32Array(1 << 24);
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
 * so a line of the old text and the same line of the new one carry the same id.
 */
function intern(text, seen) {
  const parts = text.split('\n');
  const last = parts.length - 1;
  const n = parts[last] === '' ? last : last + 1;
  const ids = new Int32Array(n);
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
  }
  return { parts, ids };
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
 * The runs of the edit script of a[aStart..aEnd) into b[bStart..bEnd), written to runKind/runCount from 1,
 * as (kind, count) in order. Returns how many runs were written.
 *
 * The search is makefun-diff 1.0.0's: round d keeps, for every diagonal k = 2j - d, the path that reaches
 * furthest into the old text, a deletion beating an insertion when both reach one point, and follows every
 * run of equal lines as far as it goes. Round d's diagonals live dense in the trace itself, in one block per
 * round: diagonal j of round d sits at slot j + 1 of the round's block, with a HUGE at slot 0 and at slot
 * d + 2, so round d + 1 reads its two parents at prev[j] and prev[j + 1] without a bounds test of its own.
 * Every round's block is kept (traceAt[d] is where it starts), because the block of round d - 1 is what
 * rebuilds one step of the script once the search has reached both ends.
 */
function searchRuns(ai, aStart, aEnd, bi, bStart, bEnd) {
  const N = aEnd - aStart;
  const M = bEnd - bStart;
  const A = ai.subarray(aStart, aEnd);
  const B = bi.subarray(bStart, bEnd);
  const N1 = N - 1;
  const M1 = M - 1;

  // Round 0: the snake from (-1, -1) along diagonal 0.
  let x = -1;
  let y = -1;
  while (x < N1 && y < M1 && A[x + 1] === B[y + 1]) {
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
  trace[0] = HUGE;
  trace[1] = x;
  trace[2] = HUGE;
  traceAt[0] = 0;
  let prevAt = 0;
  let traced = 3;

  // The one diagonal the two ends meet on: a path can only reach both ends from it.
  const kStar = N1 - M1;
  let foundD = 0;
  let foundJ = 0;
  let foundX = 0;
  for (let d = 1; d <= maxEdit; d++) {
    const base = traced;
    if (base + d + 3 > trace.length) growTrace(base + d + 3);
    trace[base] = HUGE;
    let hit = -1;
    let hitX = 0;
    let nx;
    let ny;
    // j = 0 (diagonal -d): no k - 1 path exists, so only an insertion can reach it.
    let ap = trace[prevAt + 1];
    if (ap + d !== M) {
      nx = ap;
      ny = nx + d;
      while (nx < N1 && ny < M1 && A[nx + 1] === B[ny + 1]) {
        nx++;
        ny++;
      }
      trace[base + 1] = nx;
      if (nx === N1 && ny === M1) {
        hit = 0;
        hitX = nx;
      }
    } else {
      trace[base + 1] = trace[prevAt] + 1;
    }
    // The interior: both parents exist.
    if (hit < 0 && d > 1) {
      let k = -d + 2;
      for (let j = 1; j < d; j++, k += 2) {
        const rp = trace[prevAt + j];
        ap = trace[prevAt + j + 1];
        const xd = rp + 1;
        const byDeletion = xd <= N1 ? xd : -2;
        const byInsertion = ap - k <= M1 ? ap : -2;
        nx = byDeletion >= byInsertion ? xd : ap;
        ny = nx - k;
        while (nx < N1 && ny < M1 && A[nx + 1] === B[ny + 1]) {
          nx++;
          ny++;
        }
        trace[base + j + 1] = nx;
        if (k === kStar && nx === N1) {
          hit = j;
          hitX = nx;
          break;
        }
      }
    }
    // j = d (diagonal d): no k + 1 path exists, so only a deletion can reach it.
    if (hit < 0) {
      const rp = trace[prevAt + d];
      nx = rp + 1;
      if (nx <= N1) {
        ny = nx - d;
        while (nx < N1 && ny < M1 && A[nx + 1] === B[ny + 1]) {
          nx++;
          ny++;
        }
        trace[base + d + 1] = nx;
        if (nx === N1 && ny === M1) {
          hit = d;
          hitX = nx;
        }
      } else {
        trace[base + d + 1] = rp + 2;
      }
    }
    if (hit >= 0) {
      foundD = d;
      foundJ = hit;
      foundX = hitX;
      break;
    }
    trace[base + d + 2] = HUGE;
    traceAt[d] = base;
    prevAt = base;
    traced = base + d + 3;
  }
  if (foundD === 0) throw new Error('makefun-diff: the search ended without reaching both ends');

  // Walk the winning path back through the per-round snapshots, collecting its pieces in reverse. Each step
  // repeats the search's own choice on the parent round's diagonals, so the path is the one the search took.
  const capacity = 2 * foundD + 4;
  if (revKind.length < capacity) {
    revKind = new Int32Array(capacity);
    revCount = new Int32Array(capacity);
  }
  let steps = 0;
  x = foundX;
  let d = foundD;
  let j = foundJ;
  while (d > 0) {
    const base = traceAt[d - 1];
    const rp = trace[base + j];
    const ap2 = trace[base + j + 1];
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

  // Reverse into the forward script, coalescing runs of one kind.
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
 * Appends `mark` and each of lines[from..to) to out, one "\n" after each. Every line of a text carries its
 * "\n" except, when the text ends without one, its last line `bare` — written with a "\n" and followed by the
 * "%" line. Runs of two lines and up are joined in one string instead of one concat per line.
 */
function pushBlock(out, lines, from, to, mark, bare) {
  if (from >= to) return;
  if (bare >= 0 && to > bare) {
    if (from < bare) pushBlock(out, lines, from, bare, mark, -1);
    out.push(`${mark}${lines[bare]}\n%\n`);
    return;
  }
  const len = to - from;
  if (len === 1) out.push(mark + lines[from] + '\n');
  else if (len > 1) out.push(mark + lines.slice(from, to).join('\n' + mark) + '\n');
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
  const n = ai.length;
  const m = bi.length;

  // The common prefix, then the common suffix of what is left.
  let prefix = 0;
  while (prefix < n && prefix < m && ai[prefix] === bi[prefix]) prefix++;
  let suffix = 0;
  while (suffix < n - prefix && suffix < m - prefix && ai[n - 1 - suffix] === bi[m - 1 - suffix]) suffix++;

  const middle = searchRuns(ai, prefix, n - suffix, bi, prefix, m - suffix);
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

  // The change runs: each a stretch of deletions and insertions between two kept lines, at old line o and new line p.
  const changeO = [];
  const changeP = [];
  const changeDels = [];
  const changeIns = [];
  let o = 0;
  let p = 0;
  let deleted = 0;
  let inserted = 0;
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

  // The hunks: change runs at most 2 * CONTEXT kept lines apart share one.
  const hunkStart = [];
  const hunkEnd = [];
  let hunk = -1;
  for (let c = 0; c < changeO.length; c++) {
    if (hunk >= 0) {
      const prevChange = hunkEnd[hunk] - 1;
      if (changeO[c] - (changeO[prevChange] + changeDels[prevChange]) <= 2 * CONTEXT) {
        hunkEnd[hunk] = c + 1;
        continue;
      }
    }
    hunk++;
    hunkStart.push(c);
    hunkEnd.push(c + 1);
  }

  const out = [`${FORMAT} old=${n} new=${m} hunks=${hunkStart.length} deleted=${deleted} inserted=${inserted}\n`];
  const oldBareAt = n > 0 && oldText.charCodeAt(oldText.length - 1) !== 10 ? n - 1 : -1;
  const newBareAt = m > 0 && newText.charCodeAt(newText.length - 1) !== 10 ? m - 1 : -1;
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
      pushBlock(out, a, at, changeO[c], '=', oldBareAt);
      pushBlock(out, a, changeO[c], delEnd, '-', oldBareAt);
      pushBlock(out, b, changeP[c], changeP[c] + changeIns[c], '+', newBareAt);
      at = delEnd;
    }
    pushBlock(out, a, at, oldEnd, '=', oldBareAt);
  }
  return out.join('');
}

/** makefun-diff 1.0.0's answer for one case's input. */
export function run(input) {
  return diffPatch(input);
}
