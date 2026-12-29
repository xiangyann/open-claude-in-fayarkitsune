// Property-based tests for extension/lib/gif.js. Uses its own GIF/LZW decoder
// written from the GIF89a spec (it does not reuse the encoder's logic).
import { check, known, done } from "../lib/common.mjs";
import { loadLibs, makeRng } from "../lib/extension.mjs";

const lib = loadLibs(["gif.js"], `this.lib = { gifHistogram, gifSample, gifPalette, gifIndexer, gifLzw, GifWriter, GIF_KEEP };`);
const { gifHistogram, gifSample, gifPalette, gifIndexer, gifLzw, GifWriter, GIF_KEEP } = lib.lib;

// ---------- independent decoder ----------
// LZW decode of one image's data sub-blocks. Records where the code width
// grows and where CLEAR codes appear, as pixel counts, for boundary sweeps.
function lzwDecode(data, minCode, expectLen) {
  const clear = 1 << minCode, end = clear + 1;
  const prefix = new Int32Array(4096).fill(-1);
  const suffix = new Uint8Array(4096);
  for (let i = 0; i < clear; i++) suffix[i] = i;
  let next = end + 1, size = minCode + 1, prev = -1;
  const out = new Uint8Array(expectLen);
  let n = 0, bit = 0, codes = 0;
  const events = [];
  const totalBits = data.length * 8;
  const readCode = () => {
    if (bit + size > totalBits) return -1;
    let v = 0;
    for (let i = 0; i < size; i++, bit++) v |= ((data[bit >> 3] >> (bit & 7)) & 1) << i;
    return v;
  };
  const stringOf = (c) => {
    const s = [];
    while (c >= 0) { s.push(suffix[c]); c = prefix[c]; }
    return s.reverse();
  };
  for (;;) {
    const code = readCode();
    if (code < 0) throw new Error("data ended before the end code");
    codes++;
    if (code === clear) {
      next = end + 1; size = minCode + 1; prev = -1;
      events.push({ type: "clear", pixels: n });
      continue;
    }
    if (code === end) break;
    let str;
    if (prev < 0) {
      if (code >= clear) throw new Error("first code after a clear is not a literal");
      str = [code];
    } else if (code < next) {
      str = stringOf(code);
    } else if (code === next) {
      const ps = stringOf(prev);
      str = [...ps, ps[0]];
    } else {
      throw new Error(`code ${code} beyond the table (${next})`);
    }
    for (const c of str) {
      if (n >= expectLen) throw new Error("more pixels than the image holds");
      out[n++] = c;
    }
    if (prev >= 0 && next < 4096) {
      prefix[next] = prev;
      suffix[next] = str[0];
      next++;
      if (next >= 1 << size && size < 12) {
        size++;
        events.push({ type: "size", size, pixels: n });
      }
    }
    prev = code;
  }
  if (n !== expectLen) throw new Error(`decoded ${n} pixels, expected ${expectLen}`);
  return { indices: out, events, codes, bitsLeft: totalBits - bit };
}

function decodeGif(b) {
  let p = 0;
  const u8 = () => { if (p >= b.length) throw new Error(`read past end at ${p}`); return b[p++]; };
  const u16 = () => { const lo = u8(), hi = u8(); return lo | (hi << 8); };
  const sig = String.fromCharCode(...b.subarray(0, 6));
  p = 6;
  if (sig !== "GIF89a") throw new Error(`bad signature ${sig}`);
  const width = u16(), height = u16();
  const packed = u8(); u8(); u8();
  let gct = null;
  if (packed & 0x80) {
    const size = 3 * (2 << (packed & 7));
    gct = b.slice(p, p + size);
    p += size;
  }
  const subBlocks = () => {
    const parts = [];
    for (;;) {
      const len = u8();
      if (len === 0) break;
      parts.push(b.subarray(p, p + len));
      p += len;
    }
    return Uint8Array.from(parts.flatMap((x) => [...x]));
  };
  const g = { width, height, packed, gct, loop: null, frames: [], trailer: false, apps: [] };
  let gce = null;
  for (;;) {
    const intro = u8();
    if (intro === 0x3b) { g.trailer = true; break; }
    if (intro === 0x21) {
      const label = u8();
      if (label === 0xf9) {
        if (u8() !== 4) throw new Error("GCE block size is not 4");
        const pk = u8(), delay = u16(), tIndex = u8();
        if (u8() !== 0) throw new Error("GCE not terminated");
        gce = { disposal: (pk >> 2) & 7, transparent: pk & 1 ? tIndex : null, delay };
      } else if (label === 0xff) {
        const size = u8();
        const app = String.fromCharCode(...b.subarray(p, p + size));
        p += size;
        const data = subBlocks();
        g.apps.push({ app, data });
        if (app === "NETSCAPE2.0" && data[0] === 1) g.loop = data[1] | (data[2] << 8);
      } else {
        subBlocks();
      }
    } else if (intro === 0x2c) {
      const left = u16(), top = u16(), w = u16(), hh = u16();
      const pk = u8();
      if (pk & 0xc0) throw new Error("local colour table or interlace not expected");
      const minCode = u8();
      const data = subBlocks();
      const { indices, events, codes, bitsLeft } = lzwDecode(data, minCode, w * hh);
      g.frames.push({ left, top, w, h: hh, gce, indices, events, codes, bitsLeft, minCode });
      gce = null;
    } else {
      throw new Error(`unknown block 0x${intro.toString(16)} at ${p - 1}`);
    }
  }
  g.end = p;
  return g;
}

// The canvas after each frame, with disposal "do not dispose" and
// transparent pixels keeping what was there.
function composite(g) {
  const W = g.width;
  const canvas = new Uint8Array(W * g.height);
  return g.frames.map((f) => {
    const t = f.gce?.transparent ?? null;
    for (let y = 0; y < f.h; y++) {
      for (let x = 0; x < f.w; x++) {
        const v = f.indices[y * f.w + x];
        if (t !== null && v === t) continue;
        canvas[(f.top + y) * W + f.left + x] = v;
      }
    }
    return canvas.slice();
  });
}

// ---------- LZW: round trips and boundary sweeps ----------
function lzwRoundTrip(indices) {
  const bytes = gifLzw(indices);
  const data = [];
  let p = 0; // gifLzw returns sub-blocks only (no min code size byte)
  while (bytes[p] !== 0) {
    const len = bytes[p];
    for (let i = 1; i <= len; i++) data.push(bytes[p + i]);
    p += len + 1;
  }
  if (p !== bytes.length - 1) throw new Error("trailing bytes after the terminator");
  return lzwDecode(Uint8Array.from(data), 8, indices.length);
}
const tryRT = (x) => { try { return lzwRoundTrip(x).indices; } catch (e) { return null; } };
const same = (a, b) => a !== null && a.length === b.length && a.every((v, i) => v === b[i]);

{
  const rng = makeRng(101);
  // Tiny and short inputs, every length 1..40, a few alphabets.
  let ok = true, first = "";
  for (let len = 1; len <= 40 && ok; len++) {
    for (const alpha of [1, 2, 3, 256]) {
      const x = Uint8Array.from({ length: len }, () => rng.int(0, alpha - 1));
      const got = tryRT(x);
      if (!same(got, x)) { ok = false; first = `len ${len} alphabet ${alpha}`; break; }
    }
  }
  check("LZW round trip, lengths 1..40", ok, first);

  // Sweep random lengths of several alphabets/shapes.
  for (const [name, gen] of [
    ["binary noise", (r, n) => Uint8Array.from({ length: n }, () => r.int(0, 1))],
    ["256-symbol noise", (r, n) => Uint8Array.from({ length: n }, () => r.int(0, 255))],
    ["runs", (r, n) => { const a = new Uint8Array(n); let i = 0; while (i < n) { const v = r.int(0, 255), k = r.int(1, 300); for (let j = 0; j < k && i < n; j++) a[i++] = v; } return a; }],
    ["flat 0", (r, n) => new Uint8Array(n)],
  ]) {
    let ok2 = true, first2 = "";
    for (let t = 0; t < 25; t++) {
      const n = rng.int(1, 30000);
      const x = gen(rng, n);
      const got = tryRT(x);
      if (!same(got, x)) { ok2 = false; first2 = `${name} len ${n} trial ${t}`; break; }
    }
    check(`LZW round trip, 25 random lengths <=30000: ${name}`, ok2, first2);
  }

  // Code-width boundaries: take long streams, find where the decoder's code
  // width grows (9->10->11->12) and where a CLEAR happens, then round-trip
  // inputs one or two pixels either side of each of those points.
  const long = [
    ["binary", Uint8Array.from({ length: 60000 }, () => rng.int(0, 1))],
    ["256", Uint8Array.from({ length: 120000 }, () => rng.int(0, 255))],
  ];
  for (const [name, stream] of long) {
    let dec;
    try { dec = lzwDecode(Uint8Array.from(lzwBytesOf(stream)), 8, stream.length); } catch (e) { check(`LZW ${name}: stream decodes`, false, e.message); continue; }
    const sizes = new Set(dec.events.filter((e) => e.type === "size").map((e) => e.size));
    const clears = dec.events.filter((e) => e.type === "clear").length;
    check(`LZW ${name}: stream reaches widths 10, 11, 12`, [10, 11, 12].every((s) => sizes.has(s)), `widths seen ${[...sizes]}`);
    check(`LZW ${name}: stream has a mid-stream CLEAR (table full)`, clears >= 1, `clears ${clears}`);
    const points = [...new Set(dec.events.map((e) => e.pixels))];
    let bad = [];
    for (const P of points) {
      for (const L of [P - 1, P, P + 1, P + 2]) {
        if (L < 1 || L > stream.length) continue;
        const x = stream.slice(0, L);
        if (!same(tryRT(x), x)) bad.push(L);
      }
    }
    check(`LZW ${name}: round trips around ${points.length} width/CLEAR points`, bad.length === 0, `failing lengths ${bad.slice(0, 5)}`);
  }
}

// Helper for the sweep above: the raw LZW bytes of a stream as a flat list.
function lzwBytesOf(stream) {
  const bytes = gifLzw(stream);
  const data = [];
  let p = 0;
  while (bytes[p] !== 0) {
    for (let i = 1; i <= bytes[p]; i++) data.push(bytes[p + i]);
    p += bytes[p] + 1;
  }
  return data;
}

// ---------- GIF round trips, randomized ----------
function randomPalette(rng, k) {
  const pal = new Uint8Array(768);
  for (let i = 0; i < k * 3; i++) pal[i] = rng.int(0, 255);
  return pal;
}

function randomFrames(rng, W, H, K, count) {
  const n = W * H;
  const frames = [];
  let cur = Uint8Array.from({ length: n }, () => rng.int(0, K - 1));
  if (rng() < 0.3) cur.fill(rng.int(0, K - 1)); // flat start
  frames.push(cur);
  for (let f = 1; f < count; f++) {
    const next = cur.slice();
    const kind = rng();
    if (kind < 0.25) {
      // identical
    } else if (kind < 0.7) {
      const bw = rng.int(1, Math.min(10, W)), bh = rng.int(1, Math.min(10, H));
      const x0 = rng.int(0, W - bw), y0 = rng.int(0, H - bh);
      for (let y = y0; y < y0 + bh; y++) for (let x = x0; x < x0 + bw; x++) next[y * W + x] = rng.int(0, K - 1);
    } else if (kind < 0.8) {
      const p = rng.int(0, n - 1);
      next[p] = rng.int(0, K - 1);
    } else if (kind < 0.9) {
      for (let i = 0; i < n; i++) if (rng() < 0.05) next[i] = rng.int(0, K - 1);
    } else {
      for (let i = 0; i < n; i++) next[i] = rng.int(0, K - 1);
    }
    frames.push(next);
    cur = next;
  }
  return frames;
}

const SIZES = [1, 2, 3, 7, 16, 64, 100, 255, 256, 257, 513, 800];
for (let seed = 1; seed <= 120; seed++) {
  const rng = makeRng(seed * 7919);
  const W = rng() < 0.5 ? rng.pick(SIZES) : rng.int(1, 800);
  const H = Math.max(1, Math.min(600, rng() < 0.5 ? rng.pick(SIZES) : rng.int(1, 600)));
  const K = rng.pick([1, 2, 3, 17, 128, 254, 255]);
  const palette = randomPalette(rng, K);
  const count = rng.int(1, 6);
  const frames = randomFrames(rng, W, H, K, count);
  const delays = frames.map(() => rng.int(0, 5000));

  const w = new GifWriter(W, H, palette);
  frames.forEach((f, i) => w.frame(f, delays[i]));
  const bytes = w.finish();
  const tag = `seed ${seed} ${W}x${H} K=${K} frames=${count}`;

  let g;
  try {
    g = decodeGif(bytes);
  } catch (e) {
    check(`GIF decodes (${tag})`, false, e.message);
    continue;
  }
  check(`GIF decodes, trailer present, no trailing bytes (${tag})`, g.trailer && g.end === bytes.length);
  check(`header size and flags (${tag})`, g.width === W && g.height === H && g.packed === 0xf7 && g.gct && g.gct.every((v, i) => v === palette[i]));
  check(`NETSCAPE loop forever (${tag})`, g.loop === 0 && g.apps.some((a) => a.app === "NETSCAPE2.0"));

  // Expected emitted frames: each change makes one; identical frames fold their delay into the previous one.
  const exp = [];
  for (let i = 0; i < frames.length; i++) {
    const dc = Math.max(2, Math.round(delays[i] / 10));
    if (i === 0) { exp.push({ canvas: frames[i], delay: dc }); continue; }
    const prev = frames[i - 1];
    let changed = false;
    for (let p = 0; p < W * H; p++) if (prev[p] !== frames[i][p]) { changed = true; break; }
    if (changed) exp.push({ canvas: frames[i], delay: dc, changed: true });
    else exp[exp.length - 1].delay += dc;
  }
  check(`emitted frame count (${tag})`, g.frames.length === exp.length, `got ${g.frames.length} want ${exp.length}`);

  const canv = composite(g);
  let canvasOk = canv.length === exp.length;
  let canvasDetail = "";
  for (let i = 0; canvasOk && i < exp.length; i++) {
    if (!same(canv[i], exp[i].canvas)) { canvasOk = false; canvasDetail = `frame ${i}`; }
  }
  check(`decoded indices equal encoded indices (${tag})`, canvasOk, canvasDetail);

  let delayOk = true, boxOk = true, transOk = true, detail = "";
  for (let i = 0; i < g.frames.length; i++) {
    const f = g.frames[i];
    if (f.gce.delay !== exp[i].delay) { delayOk = false; detail = `frame ${i} delay ${f.gce.delay} want ${exp[i].delay}`; }
    if (f.gce.disposal !== 1) { transOk = false; detail = `disposal ${f.gce.disposal}`; }
    if (i === 0) {
      if (f.gce.transparent !== null || f.w !== W || f.h !== H || f.left || f.top) { boxOk = false; detail = "first frame not full"; }
      continue;
    }
    if (f.gce.transparent !== GIF_KEEP) { transOk = false; detail = `frame ${i} transparent index ${f.gce.transparent}`; }
    // The descriptor box must be the tight bounding box of the changed pixels.
    const prev = canv[i - 1];
    let x0 = W, y0 = H, x1 = -1, y1 = -1;
    for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
      if (prev[y * W + x] !== canv[i][y * W + x]) {
        if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y;
      }
    }
    if (x1 >= 0 && (f.left !== x0 || f.top !== y0 || f.w !== x1 - x0 + 1 || f.h !== y1 - y0 + 1)) {
      boxOk = false; detail = `frame ${i} box ${f.left},${f.top} ${f.w}x${f.h}`;
    }
    // Inside the box, unchanged pixels are transparent; changed ones never are.
    for (let y = 0; y < f.h; y++) for (let x = 0; x < f.w; x++) {
      const same_ = prev[(f.top + y) * W + f.left + x] === canv[i][(f.top + y) * W + f.left + x];
      const v = f.indices[y * f.w + x];
      if (same_ !== (v === GIF_KEEP)) { boxOk = false; detail = `frame ${i} pixel ${x},${y}`; }
      if (v === GIF_KEEP && !same_) { boxOk = false; }
    }
  }
  check(`frame delays incl. folded static frames (${tag})`, delayOk, detail);
  check(`disposal 1; keep frames transparent at index 255 (${tag})`, transOk, detail);
  check(`descriptor box is the tight changed box; unchanged pixels are 255 (${tag})`, boxOk, detail);
  check(`no pixel index 255 among changed pixels (${tag})`, g.frames.every((f) => f.indices.every((v, i) => v !== GIF_KEEP || f.gce.transparent === GIF_KEEP)));
}

// ---------- GIF special cases ----------
{
  const pal = randomPalette(makeRng(5), 2);
  // One pixel, one frame.
  const w1 = new GifWriter(1, 1, pal);
  w1.frame(Uint8Array.of(1), 100);
  const g1 = decodeGif(w1.finish());
  check("1x1 single frame decodes", g1.frames.length === 1 && g1.frames[0].indices[0] === 1 && g1.frames[0].gce.delay === 10);

  // No frames at all: still a valid file with a trailer.
  const w0 = new GifWriter(4, 3, pal);
  const g0 = decodeGif(w0.finish());
  check("zero frames: valid file, no frames", g0.frames.length === 0 && g0.trailer);

  // Delay clamp: 0 ms and 5 ms both become 2 (20 ms).
  const wc = new GifWriter(2, 1, pal);
  wc.frame(Uint8Array.of(0, 0), 0);
  wc.frame(Uint8Array.of(0, 1), 5);
  const gc = decodeGif(wc.finish());
  check("delay clamps to 2 cs (0 ms and 5 ms)", gc.frames[0].gce.delay === 2 && gc.frames[1].gce.delay === 2, `${gc.frames[0].gce.delay},${gc.frames[1].gce.delay}`);

  // Corner change on a full-size frame: a 1x1 box at the bottom right.
  const W = 800, H = 600;
  const base = new Uint8Array(W * H);
  const corner = base.slice(); corner[H * W - 1] = 3;
  const wk = new GifWriter(W, H, pal);
  wk.frame(base, 100);
  wk.frame(corner, 100);
  const gk = decodeGif(wk.finish());
  const fk = gk.frames[1];
  check("bottom-right corner change gives a 1x1 box at 799,599", fk && fk.left === 799 && fk.top === 599 && fk.w === 1 && fk.h === 1, JSON.stringify(fk && [fk.left, fk.top, fk.w, fk.h]));

  // Delay accumulation across many static frames: 700 frames of 1000 ms all
  // identical. Expected total 70000 cs; the 16-bit field can't hold that.
  const wa = new GifWriter(2, 2, pal);
  const still = Uint8Array.of(1, 2, 3, 0);
  for (let i = 0; i < 700; i++) wa.frame(still, 1000);
  const ga = decodeGif(wa.finish());
  known("static frames add up in the 16-bit delay (700 x 1000 ms = 70000 cs)", ga.frames[0].gce.delay === 70000, `delay field is ${ga.frames[0].gce.delay}`);

  // Palette of 255 entries with the largest index used: no clash with 255.
  const pal255 = randomPalette(makeRng(9), 255);
  const wm = new GifWriter(2, 1, pal255);
  wm.frame(Uint8Array.of(254, 0), 10);
  wm.frame(Uint8Array.of(254, 253), 10);
  const gm = decodeGif(wm.finish());
  check("index 254 is a real colour, box is only the second pixel", gm.frames[1].left === 1 && gm.frames[1].w === 1 && gm.frames[1].indices[0] === 253);
}

// ---------- palette, indexer, histogram ----------
const bytesOfRgba = (rng, n, pick) => {
  const a = new Uint8ClampedArray(n * 4);
  for (let i = 0; i < n; i++) {
    const [r, g, b] = pick(i);
    a[i * 4] = r; a[i * 4 + 1] = g; a[i * 4 + 2] = b; a[i * 4 + 3] = 255;
  }
  return a;
};
const keyOf = (r, g, b) => ((r >> 3) << 10) | ((g >> 3) << 5) | (b >> 3);

{
  // Exact palette: <=255 colours with distinct 15-bit keys come back exactly.
  let allExact = true, detail = "";
  for (let seed = 1; seed <= 40; seed++) {
    const rng = makeRng(1000 + seed);
    const K = rng.int(1, 255);
    const cols = [], used = new Set();
    while (cols.length < K) {
      const c = [rng.int(0, 255), rng.int(0, 255), rng.int(0, 255)];
      const k = keyOf(...c);
      if (used.has(k)) continue;
      used.add(k); cols.push(c);
    }
    const n = rng.int(K, 5000);
    const rgba = bytesOfRgba(rng, n, (i) => (i < K ? cols[i] : rng.pick(cols)));
    const hist = gifHistogram();
    gifSample(hist, rgba, 1, 0);
    const pal = gifPalette(hist, 255);
    const set = new Set();
    for (let i = 0; i < pal.size; i++) set.add(`${pal.palette[i * 3]},${pal.palette[i * 3 + 1]},${pal.palette[i * 3 + 2]}`);
    const want = new Set(cols.map((c) => c.join(",")));
    if (pal.size !== K || set.size !== want.size || [...want].some((c) => !set.has(c))) {
      allExact = false; detail = `seed ${seed}: K=${K} size=${pal.size}`; break;
    }
  }
  check("<=255 distinct 5-bit colours: palette is exactly those colours (40 seeds)", allExact, detail);

  // Thousands of colours: palette is full (255) and entries stay within the image's channel range.
  let fullOk = true, rangeOk = true, idxOk = true, dOk = true, detail2 = "";
  for (let seed = 1; seed <= 6; seed++) {
    const rng = makeRng(2000 + seed);
    const W = rng.pick([64, 200, 400]), H = rng.pick([50, 120]);
    const n = W * H;
    const rgba = bytesOfRgba(rng, n, () => [rng.int(0, 255), rng.int(0, 255), rng.int(0, 255)]);
    const lo = [255, 255, 255], hi = [0, 0, 0];
    for (let i = 0; i < n; i++) for (let c = 0; c < 3; c++) { lo[c] = Math.min(lo[c], rgba[i * 4 + c]); hi[c] = Math.max(hi[c], rgba[i * 4 + c]); }
    const hist = gifHistogram();
    gifSample(hist, rgba, 1, W);
    const pal = gifPalette(hist, 255);
    if (pal.size !== 255) { fullOk = false; detail2 = `seed ${seed} size ${pal.size}`; }
    for (let i = 0; i < pal.size; i++) for (let c = 0; c < 3; c++) {
      const v = pal.palette[i * 3 + c];
      if (v < lo[c] || v > hi[c]) { rangeOk = false; detail2 = `entry ${i} channel ${c}=${v} outside ${lo[c]}..${hi[c]}`; }
    }
    const idx = gifIndexer(pal)(rgba);
    const centreOf = (key) => [((key >> 10) << 3) | 4, (((key >> 5) & 31) << 3) | 4, ((key & 31) << 3) | 4];
    for (let p = 0; p < n; p++) {
      const v = idx[p];
      if (v >= pal.size || v === GIF_KEEP) { idxOk = false; detail2 = `pixel ${p} index ${v}`; break; }
      // Spec: nearest palette colour to the 15-bit cell centre (first on ties).
      const [cr, cg, cb] = centreOf(keyOf(rgba[p * 4], rgba[p * 4 + 1], rgba[p * 4 + 2]));
      let best = 0, bd = Infinity;
      for (let j = 0; j < pal.size; j++) {
        const dr = pal.palette[j * 3] - cr, dg = pal.palette[j * 3 + 1] - cg, db = pal.palette[j * 3 + 2] - cb;
        const d = dr * dr + dg * dg + db * db;
        if (d < bd) { bd = d; best = j; }
      }
      if (best !== v) { idxOk = false; detail2 = `pixel ${p} index ${v} want ${best}`; break; }
      // Within the cell's half-diagonal (6.93) on each side of the nearest colour.
      const dist = (a, b2) => Math.hypot(pal.palette[a * 3] - b2[0], pal.palette[a * 3 + 1] - b2[1], pal.palette[a * 3 + 2] - b2[2]);
      const pix = [rgba[p * 4], rgba[p * 4 + 1], rgba[p * 4 + 2]];
      let nearest = Infinity;
      for (let j = 0; j < pal.size; j++) nearest = Math.min(nearest, dist(j, pix));
      if (dist(v, pix) > nearest + 2 * Math.sqrt(3) * 4 + 1e-9) { dOk = false; detail2 = `pixel ${p} too far`; break; }
    }
  }
  check("thousands of colours: palette is full (255 entries)", fullOk, detail2);
  check("palette entries stay within the image's channel range", rangeOk, detail2);
  check("indexer: nearest to the cell centre, never 255, always < size", idxOk, detail2);
  check("indexer: within 2x half-cell diagonal of the nearest colour", dOk, detail2);
}

{
  // Single colour and empty histogram.
  const rgba = bytesOfRgba(null, 50, () => [10, 200, 33]);
  const hist = gifHistogram();
  gifSample(hist, rgba, 1, 5);
  const pal = gifPalette(hist, 255);
  check("one colour: size 1, exact colour", pal.size === 1 && pal.palette[0] === 10 && pal.palette[1] === 200 && pal.palette[2] === 33);
  check("one colour: every pixel index 0", gifIndexer(pal)(rgba).every((v) => v === 0));
  const empty = gifPalette(gifHistogram(), 255);
  check("empty histogram: size 1, no crash", empty.size === 1 && empty.palette.length === 768);
  check("max=2 caps the palette at 2 boxes", gifPalette(hist, 2).size <= 2);
  // Histogram totals.
  const rng = makeRng(77);
  const n = 3000;
  const img = bytesOfRgba(rng, n, () => [rng.int(0, 255), rng.int(0, 255), rng.int(0, 255)]);
  const hh = gifHistogram();
  gifSample(hh, img, 3, 0);
  const total = hh.count.reduce((a, b) => a + b, 0);
  check("histogram total = ceil(N/step) samples", total === Math.ceil(n / 3), `total ${total}`);
}

// ---------- gifSample, widths sharing factors with the step ----------
const gcd = (a, b) => (b ? gcd(b, a % b) : a);
const effStep = (step, width) => {
  let s = Math.max(1, Math.round(step));
  while (width && s > 1 && gcd(s, width) !== 1) s++;
  return s;
};
{
  let countsOk = true, detail = "";
  for (const width of [640, 480, 100, 7, 1, 12, 1000, 36]) {
    for (const step of [1, 2, 3, 4, 6, 8, 10, 12]) {
      const N = width * 9;
      const rgba = new Uint8ClampedArray(N * 4).fill(90);
      const hist = gifHistogram();
      gifSample(hist, rgba, step, width);
      const total = hist.count.reduce((a, b) => a + b, 0);
      const want = Math.ceil(N / effStep(step, width));
      if (total !== want) { countsOk = false; detail = `W=${width} step=${step}: ${total} want ${want}`; }
    }
  }
  check("gifSample sample counts match the coprime-step rule", countsOk, detail);

  // A 1-pixel vertical line must be sampled when the height allows it.
  let lineOk = true, lineDetail = "";
  for (const width of [640, 480, 100, 36]) {
    for (const step of [2, 3, 4, 6, 8, 12]) {
      const H = 200;
      for (const col of [0, 1, Math.floor(width / 2), width - 1]) {
        const rgba = new Uint8ClampedArray(width * H * 4);
        for (let y = 0; y < H; y++) rgba[(y * width + col) * 4] = 255;
        const hist = gifHistogram();
        gifSample(hist, rgba, step, width);
        const hits = hist.count[keyOf(255, 0, 0)] ?? 0;
        const s = effStep(step, width);
        const need = Math.floor(H / s);
        if (hits < need) { lineOk = false; lineDetail = `W=${width} step=${step} col=${col}: ${hits} < ${need}`; }
      }
    }
  }
  check("thin vertical line gets sampled when widths share factors with the step", lineOk, lineDetail);

  // Without the width the same line can be missed entirely (why the width is passed).
  const W = 640, H = 200;
  const rgba = new Uint8ClampedArray(W * H * 4);
  for (let y = 0; y < H; y++) rgba[(y * W + 1) * 4] = 255;
  const hist = gifHistogram();
  gifSample(hist, rgba, 4, 0);
  check("(control) without width, step 4 misses column 1 of a 640-wide image", (hist.count[keyOf(255, 0, 0)] ?? 0) === 0);

  // Probe: a non-number step (NaN) should not sample just one pixel.
  const big = new Uint8ClampedArray(100 * 4 * 50).fill(7);
  const hn = gifHistogram();
  gifSample(hn, big, NaN, 100);
  const tn = hn.count.reduce((a, b) => a + b, 0);
  check("gifSample(step = NaN) samples like step 1", tn === 5000, `sampled ${tn} of 5000`);
}

// ---------- performance ----------
{
  const rng = makeRng(31337);
  const W = 800, H = 600;
  const rgba = bytesOfRgba(rng, W * H, () => [rng.int(0, 255), rng.int(0, 255), rng.int(0, 255)]);
  const t0 = Date.now();
  const hist = gifHistogram();
  gifSample(hist, rgba, 2, W);
  const pal = gifPalette(hist, 255);
  const idx = gifIndexer(pal)(rgba);
  const w = new GifWriter(W, H, pal.palette);
  w.frame(idx, 100);
  w.frame(idx, 100);
  w.finish();
  const ms = Date.now() - t0;
  check("800x600 noise: palette + index + 2 frames under 5 s", ms < 5000, `${ms} ms`);
}

done();
