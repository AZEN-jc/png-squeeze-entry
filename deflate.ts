// Optimal-parse DEFLATE encoder (original implementation, zopfli-style).
// Takes raw (filtered) bytes, returns a zlib stream. Deterministic: every bound is a
// fixed constant, no clock, no environment, no randomness. Pure TypeScript, no imports.

const LENGTH_BASE = [3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67, 83, 99, 115, 131, 163, 195, 227, 258];
const LENGTH_EXTRA = [0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5, 0];
const DIST_BASE = [1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193, 257, 385, 513, 769, 1025, 1537, 2049, 3073, 4097, 6145, 8193, 12289, 16385, 24577];
const DIST_EXTRA = [0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6, 7, 7, 8, 8, 9, 9, 10, 10, 11, 11, 12, 12, 13, 13];

// Length symbol (257..285) and extra-bit count for a match length 3..258.
// (Uint16Array: symbols go up to 285, past a byte's range.)
const LEN_SYM = new Uint16Array(259);
const LEN_EXT = new Uint8Array(259);
for (let c = 0; c < 29; c++) {
  const base = LENGTH_BASE[c];
  const next = c === 28 ? 259 : LENGTH_BASE[c + 1];
  for (let l = base; l < next; l++) {
    LEN_SYM[l] = 257 + c;
    LEN_EXT[l] = LENGTH_EXTRA[c];
  }
}
// Distance symbol (0..29) and extra-bit count for a distance 1..32768.
const DIST_SYM = new Uint8Array(32769);
const DIST_EXT = new Uint8Array(32769);
for (let c = 0; c < 30; c++) {
  const base = DIST_BASE[c];
  const next = c === 29 ? 32769 : DIST_BASE[c + 1];
  for (let d = base; d < next; d++) {
    DIST_SYM[d] = c;
    DIST_EXT[d] = DIST_EXTRA[c];
  }
}

// Fixed Huffman code lengths (RFC 1951).
const FIXED_LIT_LEN = new Uint8Array(288);
for (let s = 0; s < 288; s++) FIXED_LIT_LEN[s] = s < 144 ? 8 : s < 256 ? 9 : s < 280 ? 7 : 8;
const FIXED_DIST_LEN = new Uint8Array(30);
FIXED_DIST_LEN.fill(5);

const MAX_BITS = 15;
const BLOCK_SIZE = 1048576;
const MAX_CHAIN = 256;
const HASH_BITS = 15;
const HASH_SIZE = 1 << HASH_BITS;
const HASH_MASK = HASH_SIZE - 1;

function hash3(data: Uint8Array, i: number): number {
  return ((data[i] * 31 + data[i + 1]) * 31 + data[i + 2]) & HASH_MASK;
}

// ---------- Adler-32 ----------
function adler32(data: Uint8Array): number {
  let a = 1;
  let b = 0;
  for (let i = 0; i < data.length; ) {
    const end = Math.min(data.length, i + 5552);
    for (; i < end; i++) {
      a += data[i];
      b += a;
    }
    a %= 65521;
    b %= 65521;
  }
  return ((b << 16) | a) >>> 0;
}

// ---------- Huffman code lengths, length-limited ----------
// Builds code lengths (0 = unused) for `freq` with no length over maxBits.
// Method: two-queue Huffman tree, then clamp + Kraft repair by lengthening the
// least frequent symbols at the longest lengths until the Kraft sum is exactly 1.
function buildLengths(freq: Uint32Array, maxBits: number): Uint8Array {
  const n = freq.length;
  const lengths = new Uint8Array(n);
  let used = 0;
  let only = -1;
  for (let s = 0; s < n; s++) {
    if (freq[s] > 0) {
      used++;
      only = s;
    }
  }
  if (used === 0) return lengths;
  if (used === 1) {
    lengths[only] = 1;
    return lengths;
  }
  // Leaves sorted by (freq asc, symbol asc). Node ids 0..used-1 are the leaves
  // in that order (node i holds symbol leaves[i]); internal nodes get ids
  // >= used, created in increasing-frequency order (two-queue merge).
  const leaves: number[] = [];
  for (let s = 0; s < n; s++) if (freq[s] > 0) leaves.push(s);
  leaves.sort((a, b) => freq[a] - freq[b] || a - b);
  const total = 2 * used - 1;
  const nodeFreq = new Float64Array(total);
  const nodeLeft = new Int32Array(total).fill(-1);
  const nodeRight = new Int32Array(total).fill(-1);
  for (let i = 0; i < used; i++) nodeFreq[i] = freq[leaves[i]];
  const leafQ: number[] = [];
  for (let i = 0; i < used; i++) leafQ.push(i);
  let li = 0;
  const intQ: number[] = [];
  let ii = 0;
  const takeSmallest = (): number => {
    const lf = li < leafQ.length ? nodeFreq[leafQ[li]] : Infinity;
    const inf = ii < intQ.length ? nodeFreq[intQ[ii]] : Infinity;
    if (lf <= inf) return leafQ[li++];
    return intQ[ii++];
  };
  let nid = used;
  while (nid < total) {
    const a = takeSmallest();
    const b = takeSmallest();
    nodeLeft[nid] = a;
    nodeRight[nid] = b;
    nodeFreq[nid] = nodeFreq[a] + nodeFreq[b];
    intQ.push(nid);
    nid++;
  }
  // Depths by walking from the root.
  const root = total - 1;
  const depth = new Int32Array(total);
  const stack: number[] = [root];
  depth[root] = 0;
  while (stack.length > 0) {
    const node = stack.pop() as number;
    const d = depth[node] + 1;
    const l = nodeLeft[node];
    const r = nodeRight[node];
    if (l >= 0) {
      depth[l] = d;
      stack.push(l);
      depth[r] = d;
      stack.push(r);
    }
  }
  for (let i = 0; i < used; i++) lengths[leaves[i]] = depth[i];
  // Length limiting (zlib's method): count codes per length, clamping the
  // over-long ones to maxBits. `overflow` counts every node of the tree
  // (leaves and internal nodes) deeper than maxBits: for a Huffman tree that
  // count is exactly twice the Kraft excess, so the rebalance below removes
  // exactly the excess. Lengths are then reassigned to symbols by frequency
  // (shortest lengths to the most frequent symbols).
  let maxLen = 0;
  for (let s = 0; s < n; s++) if (lengths[s] > maxLen) maxLen = lengths[s];
  if (maxLen <= maxBits) return lengths;
  const blCount = new Uint32Array(maxBits + 1);
  let overflow = 0;
  for (let node = 0; node < total; node++) {
    if (depth[node] > maxBits) overflow++;
  }
  for (let s = 0; s < n; s++) {
    if (lengths[s] > maxBits) blCount[maxBits]++;
    else if (lengths[s] > 0) blCount[lengths[s]]++;
  }
  while (overflow > 0) {
    let bits = maxBits - 1;
    while (bits > 0 && blCount[bits] === 0) bits--;
    if (bits === 0) break;
    blCount[bits]--;
    blCount[bits + 1] += 2;
    blCount[maxBits]--;
    overflow -= 2;
  }
  // Reassign: symbols by frequency descending get the shortest lengths.
  const order = leaves.slice().sort((a, b) => freq[b] - freq[a] || a - b);
  let at = 0;
  for (let bits = 1; bits <= maxBits; bits++) {
    for (let k = 0; k < blCount[bits]; k++) {
      if (at < order.length) lengths[order[at++]] = bits;
    }
  }
  // Any symbol not assigned (cannot happen for a valid count) keeps length 0.
  return lengths;
}

// Canonical Huffman codes from lengths: codes[s] is the code, lengths[s] its length.
function canonicalCodes(lengths: Uint8Array): Uint32Array {
  const n = lengths.length;
  const codes = new Uint32Array(n);
  const blCount = new Uint32Array(MAX_BITS + 1);
  for (let s = 0; s < n; s++) blCount[lengths[s]]++;
  blCount[0] = 0;
  let code = 0;
  const nextCode = new Uint32Array(MAX_BITS + 1);
  for (let bits = 1; bits <= MAX_BITS; bits++) {
    code = (code + blCount[bits - 1]) << 1;
    nextCode[bits] = code;
  }
  for (let s = 0; s < n; s++) {
    const len = lengths[s];
    if (len > 0) codes[s] = nextCode[len]++;
  }
  return codes;
}

// ---------- bit writer ----------
interface BitWriter {
  out: Uint8Array;
  pos: number;
  bitBuf: number;
  bitCnt: number;
}

function makeWriter(capacity: number): BitWriter {
  return { out: new Uint8Array(capacity), pos: 0, bitBuf: 0, bitCnt: 0 };
}

function writerGrow(w: BitWriter, need: number): void {
  if (w.pos + need > w.out.length) {
    const bigger = new Uint8Array(Math.max(w.out.length * 2, w.pos + need));
    bigger.set(w.out.subarray(0, w.pos));
    w.out = bigger;
  }
}

// Write `len` bits of `code`, LSB first (DEFLATE packs Huffman codes with their
// bits reversed: the code's most significant bit goes first into the stream,
// which is the same as writing the code's bits from high to low into the
// LSB-first accumulator).
function writeBits(w: BitWriter, code: number, len: number): void {
  w.bitBuf |= code << w.bitCnt;
  w.bitCnt += len;
  while (w.bitCnt >= 8) {
    writerGrow(w, 1);
    w.out[w.pos++] = w.bitBuf & 0xff;
    w.bitBuf >>>= 8;
    w.bitCnt -= 8;
  }
}

// A Huffman code must be written with its bits reversed relative to the
// accumulator: writeHuff emits the code so its first bit is the code's top bit.
function writeHuff(w: BitWriter, code: number, len: number): void {
  let rev = 0;
  for (let i = 0; i < len; i++) rev = (rev << 1) | ((code >> i) & 1);
  writeBits(w, rev, len);
}

function writerAlign(w: BitWriter): void {
  if (w.bitCnt > 0) {
    writerGrow(w, 1);
    w.out[w.pos++] = w.bitBuf & 0xff;
    w.bitBuf = 0;
    w.bitCnt = 0;
  }
}

function writerBytes(w: BitWriter): Uint8Array {
  return w.out.subarray(0, w.pos);
}

// ---------- code-length code (for dynamic blocks) ----------
const CL_ORDER = [16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15];

// Run-length encode the literal+distance code lengths into (symbol, extra)
// pairs for the code-length alphabet.
function rleLengths(lengths: Uint8Array): { sym: number; extra: number; extraBits: number }[] {
  const out: { sym: number; extra: number; extraBits: number }[] = [];
  let i = 0;
  const n = lengths.length;
  while (i < n) {
    const v = lengths[i];
    let j = i;
    while (j < n && lengths[j] === v) j++;
    let run = j - i;
    if (v === 0) {
      while (run >= 11) {
        const take = Math.min(run, 138);
        out.push({ sym: 18, extra: take - 11, extraBits: 7 });
        run -= take;
      }
      if (run >= 3) {
        out.push({ sym: 17, extra: run - 3, extraBits: 3 });
        run = 0;
      }
      while (run > 0) {
        out.push({ sym: 0, extra: 0, extraBits: 0 });
        run--;
      }
    } else {
      out.push({ sym: v, extra: 0, extraBits: 0 });
      run--;
      while (run >= 3) {
        const take = Math.min(run, 6);
        out.push({ sym: 16, extra: take - 3, extraBits: 2 });
        run -= take;
      }
      while (run > 0) {
        out.push({ sym: v, extra: 0, extraBits: 0 });
        run--;
      }
    }
    i = j;
  }
  return out;
}

// ---------- one block ----------
interface Parse {
  // tokens in order: literal (len 1, dist 0) or match (len >= 3, dist >= 1)
  lens: Uint16Array;
  dists: Uint16Array;
  count: number;
}

// Scratch for match candidates (reused, never allocated per position).
const MATCH_LENS = new Int32Array(8);
const MATCH_DISTS = new Int32Array(8);

// Longest match at absolute position i (block-relative chain in prev[]).
// Returns [len, dist] (len 0 when none). Chain walk capped at maxChain.
function longestMatch(
  data: Uint8Array, start: number, end: number, i: number,
  prev: Int32Array, maxChain: number,
): [number, number] {
  if (i + 3 > end) return [0, 0];
  let bestLen = 0;
  let bestDist = 0;
  let chain = 0;
  let cand = prev[i - start];
  const maxLen = Math.min(258, end - i);
  while (cand >= 0 && chain < maxChain) {
    const dist = i - start - cand;
    if (dist > 32768) break;
    chain++;
    // A match longer than bestLen must agree at offset bestLen: reject fast.
    if (bestLen >= 3 && data[start + cand + bestLen] !== data[i + bestLen]) {
      cand = prev[cand];
      continue;
    }
    if (data[start + cand] === data[i] && data[start + cand + 1] === data[i + 1] && data[start + cand + 2] === data[i + 2]) {
      let len = 3;
      while (len < maxLen && data[start + cand + len] === data[i + len]) len++;
      if (len > bestLen) {
        bestLen = len;
        bestDist = dist;
        if (len >= maxLen) break;
      }
    }
    // A match of 128 or more is good enough: stop searching after a few tries.
    if (bestLen >= 128 && chain >= 8) break;
    cand = prev[cand];
  }
  return [bestLen, bestDist];
}

// Find matches at absolute position i: walk the hash chain, keep the Pareto
// frontier (length strictly increasing with distance) in MATCH_LENS/DISTS.
// Returns the number of candidates (at most 8).
function findMatches(
  data: Uint8Array, start: number, end: number, i: number,
  prev: Int32Array, maxChain: number,
): number {
  let count = 0;
  if (i + 3 > end) return 0;
  let bestLen = 2;
  let chain = 0;
  let cand = prev[i - start];
  const maxLen = Math.min(258, end - i);
  while (cand >= 0 && chain < maxChain) {
    const dist = i - start - cand;
    if (dist > 32768) break;
    chain++;
    // A match longer than bestLen must agree at offset bestLen: reject fast.
    if (data[start + cand + bestLen] !== data[i + bestLen]) {
      cand = prev[cand];
      continue;
    }
    if (data[start + cand] === data[i] && data[start + cand + 1] === data[i + 1] && data[start + cand + 2] === data[i + 2]) {
      let len = 3;
      while (len < maxLen && data[start + cand + len] === data[i + len]) len++;
      if (len > bestLen) {
        if (count < 8) {
          MATCH_LENS[count] = len;
          MATCH_DISTS[count] = dist;
          count++;
        }
        bestLen = len;
        if (len >= maxLen) break;
      }
    }
    // A match of 128 or more is good enough: stop searching after a few tries.
    if (bestLen >= 128 && chain >= 8) break;
    cand = prev[cand];
  }
  return count;
}

// Greedy lazy-matching parse (fast): at each position take the longest match
// unless the next position has a longer one, in which case emit a literal.
function greedyParse(
  data: Uint8Array, start: number, end: number, prev: Int32Array, chain = 64,
): Parse {
  const n = end - start;
  const lens = new Uint16Array(n);
  const dists = new Uint16Array(n);
  let count = 0;
  let i = start;
  while (i < end) {
    const [len, dist] = longestMatch(data, start, end, i, prev, chain);
    if (len >= 3 && i + 1 < end) {
      const [nextLen] = longestMatch(data, start, end, i + 1, prev, chain);
      if (nextLen > len) {
        lens[count] = 1;
        dists[count] = 0;
        count++;
        i++;
        continue;
      }
    }
    if (len >= 3) {
      lens[count] = len;
      dists[count] = dist;
      count++;
      i += len;
    } else {
      lens[count] = 1;
      dists[count] = 0;
      count++;
      i++;
    }
  }
  return { lens, dists, count };
}

// Optimal-parse DP over one block with the given per-symbol bit costs.
// litCost: cost of each literal byte; lenCost[l]: cost of a match of length l
// (length symbol + extra bits); distCost[d]: cost of distance d.
function optimalParse(
  data: Uint8Array, start: number, end: number,
  litCost: Float64Array, lenCost: Float64Array, distCost: Float64Array,
  prev: Int32Array, maxChain: number,
): Parse {
  const n = end - start;
  const cost = new Float64Array(n + 1);
  cost.fill(Infinity);
  cost[0] = 0;
  const decLen = new Uint16Array(n + 1);
  const decDist = new Uint16Array(n + 1);
  for (let i = 0; i < n; i++) {
    const base = cost[i];
    if (base === Infinity) continue;
    const pos = start + i;
    // Literal.
    const lc = base + litCost[data[pos]];
    if (lc < cost[i + 1]) {
      cost[i + 1] = lc;
      decLen[i + 1] = 1;
      decDist[i + 1] = 0;
    }
    // Matches.
    if (i + 3 <= n) {
      const count = findMatches(data, start, end, pos, prev, maxChain);
      for (let k = 0; k < count; k++) {
        const len = MATCH_LENS[k];
        const mc = base + lenCost[len] + distCost[MATCH_DISTS[k]];
        if (mc < cost[i + len]) {
          cost[i + len] = mc;
          decLen[i + len] = len;
          decDist[i + len] = MATCH_DISTS[k];
        }
      }
    }
  }
  // Backtrack.
  const lens = new Uint16Array(n);
  const dists = new Uint16Array(n);
  let count = 0;
  let i = n;
  while (i > 0) {
    const len = decLen[i];
    const dist = decDist[i];
    lens[count] = len;
    dists[count] = dist;
    count++;
    i -= len;
  }
  // Reverse in place.
  for (let a = 0, b = count - 1; a < b; a++, b--) {
    const tl = lens[a];
    lens[a] = lens[b];
    lens[b] = tl;
    const td = dists[a];
    dists[a] = dists[b];
    dists[b] = td;
  }
  return { lens, dists, count };
}

// Symbol frequencies of a parse (literals 0..255, length codes 257..285,
// end 256, distances 0..29).
function parseFreqs(parse: Parse, data: Uint8Array, start: number): { lit: Uint32Array; dist: Uint32Array } {
  const lit = new Uint32Array(288);
  const dist = new Uint32Array(30);
  let pos = start;
  for (let t = 0; t < parse.count; t++) {
    const len = parse.lens[t];
    if (len === 1) lit[data[pos++]]++;
    else {
      lit[LEN_SYM[len]]++;
      dist[DIST_SYM[parse.dists[t]]]++;
      pos += len;
    }
  }
  lit[256]++; // end of block
  return { lit, dist };
}

// Cost tables (in bits) from Huffman lengths.
function costTables(litLen: Uint8Array, distLen: Uint8Array): {
  litCost: Float64Array; lenCost: Float64Array; distCost: Float64Array;
} {
  const litCost = new Float64Array(256);
  for (let b = 0; b < 256; b++) litCost[b] = litLen[b];
  const lenCost = new Float64Array(259);
  for (let l = 3; l <= 258; l++) lenCost[l] = litLen[LEN_SYM[l]] + LEN_EXT[l];
  const distCost = new Float64Array(32769);
  for (let d = 1; d <= 32768; d++) distCost[d] = distLen[DIST_SYM[d]] + DIST_EXT[d];
  return { litCost, lenCost, distCost };
}

// Emit one block's parse into the writer as a dynamic or fixed Huffman block,
// whichever is smaller; fall back to stored when both are larger than raw.
function emitBlock(
  w: BitWriter, data: Uint8Array, start: number, end: number,
  parse: Parse, isLast: boolean,
): void {
  const n = end - start;
  const { lit, dist } = parseFreqs(parse, data, start);
  // Trim trailing unused symbols for HLIT / HDIST.
  let hlit = 286;
  while (hlit > 257 && lit[hlit - 1] === 0) hlit--;
  let hdist = 30;
  while (hdist > 1 && dist[hdist - 1] === 0) hdist--;
  const litLen = buildLengths(lit, MAX_BITS);
  const distLen = buildLengths(dist, MAX_BITS);
  // A distance alphabet with no used symbol still needs one code of length 1.
  let distUsed = 0;
  for (let s = 0; s < 30; s++) if (dist[s] > 0) distUsed++;
  if (distUsed === 0) {
    distLen[0] = 1;
    hdist = 1;
  }
  const litCode = canonicalCodes(litLen);
  const distCode = canonicalCodes(distLen);

  // Bit cost of the parse under dynamic lengths.
  let dynBits = 0;
  {
    let pos = start;
    for (let t = 0; t < parse.count; t++) {
      const len = parse.lens[t];
      if (len === 1) dynBits += litLen[data[pos++]];
      else {
        dynBits += litLen[LEN_SYM[len]] + LEN_EXT[len] + distLen[DIST_SYM[parse.dists[t]]] + DIST_EXT[parse.dists[t]];
        pos += len;
      }
    }
    dynBits += litLen[256];
  }
  // Bit cost under fixed lengths.
  let fixBits = 0;
  {
    let pos = start;
    for (let t = 0; t < parse.count; t++) {
      const len = parse.lens[t];
      if (len === 1) fixBits += FIXED_LIT_LEN[data[pos++]];
      else {
        fixBits += FIXED_LIT_LEN[LEN_SYM[len]] + LEN_EXT[len] + 5 + DIST_EXT[parse.dists[t]];
        pos += len;
      }
    }
    fixBits += FIXED_LIT_LEN[256];
  }
  // Dynamic header cost: 3 + 5 + 5 + 4 + 3*HCLEN + RLE sequence bits.
  const allLens = new Uint8Array(hlit + hdist);
  allLens.set(litLen.subarray(0, hlit), 0);
  allLens.set(distLen.subarray(0, hdist), hlit);
  const rle = rleLengths(allLens);
  const clFreq = new Uint32Array(19);
  for (const e of rle) clFreq[e.sym]++;
  const clLen = buildLengths(clFreq, 7);
  const clCode = canonicalCodes(clLen);
  let hclen = 19;
  while (hclen > 4 && clLen[CL_ORDER[hclen - 1]] === 0) hclen--;
  let clBits = 0;
  for (const e of rle) clBits += clLen[e.sym] + e.extraBits;
  const dynTotal = 3 + 14 + 3 * hclen + clBits + dynBits;
  const fixTotal = 3 + fixBits;
  const storedBytes = 1 + 4 * Math.ceil(n / 65535) + n; // header byte + LEN/NLEN per chunk + data
  const storedTotal = storedBytes * 8;

  if (storedTotal <= Math.min(dynTotal, fixTotal)) {
    // Stored block(s).
    writeBits(w, isLast ? 1 : 0, 1);
    writeBits(w, 0, 2);
    writerAlign(w);
    let at = start;
    while (at < end || (at === start && n === 0)) {
      const chunkLen = Math.min(65535, end - at);
      const lastChunk = at + chunkLen >= end;
      writerGrow(w, 4 + chunkLen);
      w.out[w.pos++] = chunkLen & 0xff;
      w.out[w.pos++] = (chunkLen >>> 8) & 0xff;
      w.out[w.pos++] = ~chunkLen & 0xff;
      w.out[w.pos++] = (~chunkLen >>> 8) & 0xff;
      w.out.set(data.subarray(at, at + chunkLen), w.pos);
      w.pos += chunkLen;
      at += chunkLen;
      if (lastChunk) break;
    }
    return;
  }

  if (fixTotal <= dynTotal) {
    writeBits(w, isLast ? 1 : 0, 1);
    writeBits(w, 1, 2);
    const fixLitCode = canonicalCodes(FIXED_LIT_LEN);
    const fixDistCode = canonicalCodes(FIXED_DIST_LEN);
    let pos = start;
    for (let t = 0; t < parse.count; t++) {
      const len = parse.lens[t];
      if (len === 1) {
        const b = data[pos++];
        writeHuff(w, fixLitCode[b], FIXED_LIT_LEN[b]);
      } else {
        const sym = LEN_SYM[len];
        writeHuff(w, fixLitCode[sym], FIXED_LIT_LEN[sym]);
        const ext = LEN_EXT[len];
        if (ext > 0) writeBits(w, len - LENGTH_BASE[sym - 257], ext);
        const d = parse.dists[t];
        const dsym = DIST_SYM[d];
        writeHuff(w, fixDistCode[dsym], 5);
        const dext = DIST_EXT[d];
        if (dext > 0) writeBits(w, d - DIST_BASE[dsym], dext);
        pos += len;
      }
    }
    writeHuff(w, fixLitCode[256], FIXED_LIT_LEN[256]);
    return;
  }

  // Dynamic block.
  writeBits(w, isLast ? 1 : 0, 1);
  writeBits(w, 2, 2);
  writeBits(w, hlit - 257, 5);
  writeBits(w, hdist - 1, 5);
  writeBits(w, hclen - 4, 4);
  for (let k = 0; k < hclen; k++) writeBits(w, clLen[CL_ORDER[k]], 3);
  for (const e of rle) {
    writeHuff(w, clCode[e.sym], clLen[e.sym]);
    if (e.extraBits > 0) writeBits(w, e.extra, e.extraBits);
  }
  let pos = start;
  for (let t = 0; t < parse.count; t++) {
    const len = parse.lens[t];
    if (len === 1) {
      const b = data[pos++];
      writeHuff(w, litCode[b], litLen[b]);
    } else {
      const sym = LEN_SYM[len];
      writeHuff(w, litCode[sym], litLen[sym]);
      const ext = LEN_EXT[len];
      if (ext > 0) writeBits(w, len - LENGTH_BASE[sym - 257], ext);
      const d = parse.dists[t];
      const dsym = DIST_SYM[d];
      writeHuff(w, distCode[dsym], distLen[dsym]);
      const dext = DIST_EXT[d];
      if (dext > 0) writeBits(w, d - DIST_BASE[dsym], dext);
      pos += len;
    }
  }
  writeHuff(w, litCode[256], litLen[256]);
}

// TEMP DEBUG: parse a buffer the way deflateOptimal does (first block only).
export function debugParse(data: Uint8Array): { tokens: [number, number][]; fixed: boolean } {
  const start = 0;
  const end = Math.min(data.length, BLOCK_SIZE);
  const n = end - start;
  const prev = new Int32Array(n).fill(-1);
  const head = new Int32Array(HASH_SIZE).fill(-1);
  for (let i = 0; i + 3 <= n; i++) {
    const h = hash3(data, start + i);
    prev[i] = head[h];
    head[h] = i;
  }
  const parseA = greedyParse(data, start, end, prev);
  const freqA = parseFreqs(parseA, data, start);
  const litLenA = buildLengths(freqA.lit, MAX_BITS);
  const distLenA = buildLengths(freqA.dist, MAX_BITS);
  const dyn = costTables(litLenA, distLenA);
  const parseB = optimalParse(data, start, end, dyn.litCost, dyn.lenCost, dyn.distCost, prev, MAX_CHAIN);
  const tokens: [number, number][] = [];
  for (let t = 0; t < parseB.count; t++) tokens.push([parseB.lens[t], parseB.dists[t]]);
  return { tokens, fixed: true };
}

// ---------- top level ----------
// Greedy-only DEFLATE (no optimal-parse DP): fast lazy-matching parse with a
// long chain, then dynamic/fixed Huffman emission. Much faster than the DP
// path; quality is close to zlib level 9.
export function deflateGreedy(data: Uint8Array, chain = 1024): Uint8Array {
  const w = makeWriter(data.length + 1024);
  writerGrow(w, 2);
  w.out[w.pos++] = 0x78;
  w.out[w.pos++] = 0xda;
  const blocks = Math.max(1, Math.ceil(data.length / BLOCK_SIZE));
  for (let b = 0; b < blocks; b++) {
    const start = b * BLOCK_SIZE;
    const end = Math.min(data.length, start + BLOCK_SIZE);
    const isLast = b === blocks - 1;
    const n = end - start;
    const prev = new Int32Array(n).fill(-1);
    const head = new Int32Array(HASH_SIZE).fill(-1);
    for (let i = 0; i + 3 <= n; i++) {
      const h = hash3(data, start + i);
      prev[i] = head[h];
      head[h] = i;
    }
    const parse = greedyParse(data, start, end, prev, chain);
    emitBlock(w, data, start, end, parse, isLast);
  }
  writerAlign(w);
  const adler = adler32(data);
  writerGrow(w, 4);
  w.out[w.pos++] = (adler >>> 24) & 0xff;
  w.out[w.pos++] = (adler >>> 16) & 0xff;
  w.out[w.pos++] = (adler >>> 8) & 0xff;
  w.out[w.pos++] = adler & 0xff;
  return writerBytes(w);
}

// Compress `data` into a zlib stream with optimal-parse DEFLATE. `chain` is
// the hash-chain length the optimal parse may walk: longer chains find more
// matches but cost more time.
export function deflateOptimal(data: Uint8Array, chain = MAX_CHAIN): Uint8Array {
  const w = makeWriter(data.length + 1024);
  // zlib header: 0x78 0xDA (deflate, 32K window, level 9 hint).
  writerGrow(w, 2);
  w.out[w.pos++] = 0x78;
  w.out[w.pos++] = 0xda;
  const blocks = Math.max(1, Math.ceil(data.length / BLOCK_SIZE));
  for (let b = 0; b < blocks; b++) {
    const start = b * BLOCK_SIZE;
    const end = Math.min(data.length, start + BLOCK_SIZE);
    const isLast = b === blocks - 1;
    // Hash chains for this block: prev[i] = previous index with the same
    // 3-byte hash (built in one forward pass).
    const n = end - start;
    const prev = new Int32Array(n).fill(-1);
    const head = new Int32Array(HASH_SIZE).fill(-1);
    for (let i = 0; i + 3 <= n; i++) {
      const h = hash3(data, start + i);
      prev[i] = head[h];
      head[h] = i;
    }
    // Pass A: greedy lazy parse (fast) for the initial symbol frequencies.
    const parseA = greedyParse(data, start, end, prev);
    // Pass B: optimal parse under the Huffman lengths of pass A's parse.
    const freqA = parseFreqs(parseA, data, start);
    const litLenA = buildLengths(freqA.lit, MAX_BITS);
    const distLenA = buildLengths(freqA.dist, MAX_BITS);
    const dyn = costTables(litLenA, distLenA);
    const parseB = optimalParse(data, start, end, dyn.litCost, dyn.lenCost, dyn.distCost, prev, chain);
    emitBlock(w, data, start, end, parseB, isLast);
  }
  writerAlign(w);
  const adler = adler32(data);
  writerGrow(w, 4);
  w.out[w.pos++] = (adler >>> 24) & 0xff;
  w.out[w.pos++] = (adler >>> 16) & 0xff;
  w.out[w.pos++] = (adler >>> 8) & 0xff;
  w.out[w.pos++] = adler & 0xff;
  return writerBytes(w);
}
