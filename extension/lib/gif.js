// GIF encoding for gif_creator. All frames share one palette of up to 255
// colours (median cut over a sample of every frame's pixels); each frame after
// the first only carries the box that changed, with the pixels that didn't
// left transparent, so a recording of a page that barely moves stays small.
// Loaded as a plain script (see manifest.json): these are globals.

const GIF_KEEP = 255; // palette index of "as in the frame before" (transparent)

// Colours are counted by 15-bit key (5 bits a channel), with the actual
// colours' sums, so a palette entry is the mean of what it stands for.
function gifHistogram() {
  return {
    count: new Float64Array(32768),
    r: new Float64Array(32768),
    g: new Float64Array(32768),
    b: new Float64Array(32768),
  };
}

// Adds every `step`-th pixel of an RGBA image `width` pixels wide to the
// histogram. The step is made to share no factor with the width, so that the
// samples move across the columns from row to row instead of keeping to the
// same ones (a thin vertical line would never be sampled).
function gifSample(hist, rgba, step = 1, width = 0) {
  const gcd = (a, b) => (b ? gcd(b, a % b) : a);
  let s = Math.max(1, Math.round(Number(step)) || 1);
  while (width && s > 1 && gcd(s, width) !== 1) s++;
  const stride = 4 * s;
  for (let i = 0; i < rgba.length; i += stride) {
    const r = rgba[i], g = rgba[i + 1], b = rgba[i + 2];
    const key = ((r >> 3) << 10) | ((g >> 3) << 5) | (b >> 3);
    hist.count[key]++;
    hist.r[key] += r;
    hist.g[key] += g;
    hist.b[key] += b;
  }
}

const gifChannel = (key, c) => (c === 0 ? key >> 10 : c === 1 ? (key >> 5) & 31 : key & 31);

// Median cut: the box with the most pixels times its widest range is split at
// its weighted median along that channel, until there are `max` boxes or none
// can be split. Returns { palette: 256 RGB triples, size }.
function gifPalette(hist, max = 255) {
  const box = (keys) => {
    const lo = [31, 31, 31], hi = [0, 0, 0];
    let count = 0;
    for (const key of keys) {
      for (let c = 0; c < 3; c++) {
        const v = gifChannel(key, c);
        if (v < lo[c]) lo[c] = v;
        if (v > hi[c]) hi[c] = v;
      }
      count += hist.count[key];
    }
    const ranges = [0, 1, 2].map((c) => hi[c] - lo[c]);
    const channel = ranges.indexOf(Math.max(...ranges));
    return { keys, count, channel, score: ranges[channel] * count };
  };
  const used = [];
  for (let key = 0; key < 32768; key++) if (hist.count[key]) used.push(key);
  const boxes = [box(used.length ? used : [0])];
  while (boxes.length < max) {
    let best = -1;
    for (let i = 0; i < boxes.length; i++) {
      if (boxes[i].keys.length > 1 && boxes[i].score > 0 && (best < 0 || boxes[i].score > boxes[best].score)) best = i;
    }
    if (best < 0) break;
    const { keys, count, channel } = boxes[best];
    keys.sort((a, b) => gifChannel(a, channel) - gifChannel(b, channel));
    let half = 0, cut = 1;
    for (let i = 0; i < keys.length - 1; i++) {
      half += hist.count[keys[i]];
      cut = i + 1;
      if (half >= count / 2) break;
    }
    boxes.splice(best, 1, box(keys.slice(0, cut)), box(keys.slice(cut)));
  }
  const palette = new Uint8Array(256 * 3);
  boxes.forEach((b, i) => {
    let n = 0, r = 0, g = 0, bl = 0;
    for (const key of b.keys) {
      n += hist.count[key];
      r += hist.r[key];
      g += hist.g[key];
      bl += hist.b[key];
    }
    palette[i * 3] = n ? Math.round(r / n) : 0;
    palette[i * 3 + 1] = n ? Math.round(g / n) : 0;
    palette[i * 3 + 2] = n ? Math.round(bl / n) : 0;
  });
  return { palette, size: boxes.length };
}

// A function that turns an RGBA image into palette indices (the nearest
// colour, worked out once per 15-bit key).
function gifIndexer({ palette, size }) {
  const cache = new Int16Array(32768).fill(-1);
  const nearest = (key) => {
    const r = ((key >> 10) << 3) | 4, g = (((key >> 5) & 31) << 3) | 4, b = ((key & 31) << 3) | 4;
    let best = 0, bestDistance = Infinity;
    for (let i = 0; i < size; i++) {
      const dr = palette[i * 3] - r, dg = palette[i * 3 + 1] - g, db = palette[i * 3 + 2] - b;
      const distance = dr * dr + dg * dg + db * db;
      if (distance < bestDistance) {
        bestDistance = distance;
        best = i;
      }
    }
    return best;
  };
  return (rgba, out = new Uint8Array(rgba.length / 4)) => {
    for (let i = 0, p = 0; i < rgba.length; i += 4, p++) {
      const key = ((rgba[i] >> 3) << 10) | ((rgba[i + 1] >> 3) << 5) | (rgba[i + 2] >> 3);
      let index = cache[key];
      if (index < 0) index = cache[key] = nearest(key);
      out[p] = index;
    }
    return out;
  };
}

// LZW with 8-bit pixels, as GIF wants it: clear code 256, end 257, codes of
// 9 to 12 bits, packed least significant bit first, in sub-blocks of at most
// 255 bytes.
function gifLzw(indices) {
  const CLEAR = 256, END = 257;
  const out = [];
  let block = new Uint8Array(255), fill = 0;
  let bits = 0, bitCount = 0;
  const flushBlock = () => {
    out.push(fill, ...block.subarray(0, fill));
    fill = 0;
  };
  let size = 9;
  const emit = (code) => {
    bits |= code << bitCount;
    bitCount += size;
    while (bitCount >= 8) {
      block[fill++] = bits & 0xff;
      if (fill === 255) flushBlock();
      bits >>>= 8;
      bitCount -= 8;
    }
  };
  let table = new Map();
  let next = END + 1;
  emit(CLEAR);
  let prefix = indices[0];
  for (let i = 1; i < indices.length; i++) {
    const k = indices[i];
    const key = (prefix << 8) | k;
    const code = table.get(key);
    if (code !== undefined) {
      prefix = code;
      continue;
    }
    emit(prefix);
    if (next === 4096) {
      emit(CLEAR);
      table = new Map();
      next = END + 1;
      size = 9;
    } else {
      // The decoder, one code behind, widens when it reaches the same point.
      if (next >= 1 << size) size++;
      table.set(key, next++);
    }
    prefix = k;
  }
  emit(prefix);
  // The decoder, reading that last code, adds its entry and may widen: the
  // end code goes at its width.
  if (next >= 1 << size && size < 12) size++;
  emit(END);
  if (bitCount > 0) {
    block[fill++] = bits & 0xff;
    if (fill === 255) flushBlock();
  }
  if (fill) flushBlock();
  out.push(0); // block terminator
  return Uint8Array.from(out);
}

// Builds the file: new GifWriter(width, height, palette), then frame(indices,
// delayMs) for each frame (indices: width × height palette indices, never
// GIF_KEEP), then finish() for the bytes. Plays in a loop.
class GifWriter {
  constructor(width, height, palette) {
    this.width = width;
    this.height = height;
    this.palette = palette;
    this.frames = []; // { delay, left, top, w, h, data, keep }
    this.previous = null;
  }

  frame(indices, delayMs) {
    const { width, height } = this;
    const delay = Math.min(65535, Math.max(2, Math.round(delayMs / 10)));
    if (!this.previous) {
      this.frames.push({ delay, left: 0, top: 0, w: width, h: height, data: gifLzw(indices), keep: false });
      this.previous = Uint8Array.from(indices);
      return;
    }
    // Only the box around what changed, the rest of it transparent.
    const previous = this.previous;
    let x0 = width, y0 = height, x1 = -1, y1 = -1;
    for (let y = 0, p = 0; y < height; y++) {
      for (let x = 0; x < width; x++, p++) {
        if (indices[p] !== previous[p]) {
          if (x < x0) x0 = x;
          if (x > x1) x1 = x;
          if (y < y0) y0 = y;
          if (y > y1) y1 = y;
        }
      }
    }
    if (x1 < 0) {
      // Nothing changed: the frame before stays up longer.
      const last = this.frames[this.frames.length - 1];
      last.delay = Math.min(65535, last.delay + delay); // the field's 16 bits
      return;
    }
    const w = x1 - x0 + 1, h = y1 - y0 + 1;
    const part = new Uint8Array(w * h);
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        const p = (y0 + y) * width + x0 + x;
        part[y * w + x] = indices[p] === previous[p] ? GIF_KEEP : indices[p];
        previous[p] = indices[p];
      }
    }
    this.frames.push({ delay, left: x0, top: y0, w, h, data: gifLzw(part), keep: true });
  }

  finish() {
    const parts = [];
    const u16 = (v) => [v & 0xff, (v >> 8) & 0xff];
    parts.push(Uint8Array.from([
      ...[..."GIF89a"].map((c) => c.charCodeAt(0)),
      ...u16(this.width), ...u16(this.height),
      0xf7, 0, 0, // a global colour table of 256 entries
    ]));
    parts.push(this.palette);
    // Loop forever (the NETSCAPE2.0 application extension).
    parts.push(Uint8Array.from([0x21, 0xff, 0x0b, ...[..."NETSCAPE2.0"].map((c) => c.charCodeAt(0)), 3, 1, 0, 0, 0]));
    for (const f of this.frames) {
      // Graphic control: left in place (disposal 1); transparency for the
      // frames that carry only what changed.
      parts.push(Uint8Array.from([0x21, 0xf9, 4, (1 << 2) | (f.keep ? 1 : 0), ...u16(f.delay), GIF_KEEP, 0]));
      parts.push(Uint8Array.from([0x2c, ...u16(f.left), ...u16(f.top), ...u16(f.w), ...u16(f.h), 0, 8]));
      parts.push(f.data);
    }
    parts.push(Uint8Array.of(0x3b));
    const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
    let at = 0;
    for (const p of parts) {
      out.set(p, at);
      at += p.length;
    }
    return out;
  }
}
