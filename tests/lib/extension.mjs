// The extension's sources in Node: pieces of them cut out by name and run in
// a vm context with stand-ins, a clock a test moves, and chrome-style events.
// (background.mjs loads the whole background instead.)
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { REPO } from "./common.mjs";

const read = (...p) => fs.readFileSync(path.join(REPO, ...p), "utf8").replace(/\r\n/g, "\n");
export const bg = read("extension", "background.js");
export const content = read("extension", "content.js");
export const lib = (name) => read("extension", "lib", name);
export const server = read("host", "mcp-server.js");

// --- slicing ---
export function take(src, start) {
  const from = src.indexOf(start);
  if (from < 0) throw new Error(`not found: ${start}`);
  const end = src.indexOf("\n}\n", from);
  if (end < 0) throw new Error(`no end for: ${start}`);
  return src.slice(from, end + 2);
}
export function between(src, start, end) {
  const from = src.indexOf(start);
  if (from < 0) throw new Error(`not found: ${start}`);
  const to = src.indexOf(end, from + start.length);
  if (to < 0) throw new Error(`not found: ${end}`);
  return src.slice(from, to);
}
// A statement from `start` to the first `endMarker` after it, inclusive.
export function stmt(src, start, endMarker = ";\n") {
  const from = src.indexOf(start);
  if (from < 0) throw new Error(`not found: ${start}`);
  const to = src.indexOf(endMarker, from);
  if (to < 0) throw new Error(`no end for: ${start}`);
  return src.slice(from, to + endMarker.length);
}
// A method of the toolHandlers object (2-space indent), up to its "  },".
export function method(src, start) {
  const from = src.indexOf(start);
  if (from < 0) throw new Error(`not found: ${start}`);
  const to = src.indexOf("\n  },\n", from);
  return src.slice(from, to + 5);
}

// --- contexts ---
export function context(extra = {}) {
  const ctx = {
    console, URL, atob, btoa, TextEncoder, TextDecoder, Blob, structuredClone,
    setTimeout, clearTimeout, setInterval, clearInterval, Date,
    ...extra,
  };
  vm.createContext(ctx);
  return ctx;
}
export const run = (ctx, code, filename = "slice.js") => vm.runInContext(code, ctx, { filename });

// --- fake clock (for code run in a vm context) ---
export function fakeClock(start = 1_750_000_000_000) {
  let now = start;
  let seq = 0;
  const timers = new Map();
  const RealDate = Date;
  class FakeDate extends RealDate {
    constructor(...a) {
      if (a.length) super(...a);
      else super(now);
    }
    static now() { return now; }
  }
  const setT = (fn, ms = 0, ...args) => {
    const id = ++seq;
    timers.set(id, { at: now + Math.max(0, Number(ms) || 0), fn, args });
    return id;
  };
  const clearT = (id) => { timers.delete(id); };
  const setI = (fn, ms, ...args) => {
    const id = ++seq;
    const arm = () => timers.set(id, { at: now + Math.max(1, ms), fn: () => { arm(); fn(...args); }, args: [] });
    arm();
    return id;
  };
  const flush = async () => { for (let i = 0; i < 8; i++) await new Promise((r) => setImmediate(r)); };
  async function advance(ms) {
    const end = now + ms;
    await flush();
    for (;;) {
      let next = null;
      for (const [id, t] of timers) {
        if (t.at <= end && (!next || t.at < next[1].at || (t.at === next[1].at && id < next[0]))) next = [id, t];
      }
      if (!next) break;
      timers.delete(next[0]);
      now = Math.max(now, next[1].at);
      next[1].fn(...next[1].args);
      await flush();
    }
    now = end;
    await flush();
  }
  return {
    Date: FakeDate, setTimeout: setT, clearTimeout: clearT, setInterval: setI, clearInterval: clearT,
    advance, flush, now: () => now, pending: () => timers.size,
    globals() { return { Date: FakeDate, setTimeout: setT, clearTimeout: clearT, setInterval: setI, clearInterval: clearT }; },
  };
}

// --- chrome-style event ---
export function makeEvent() {
  const listeners = new Set();
  return {
    listeners,
    addListener: (fn) => listeners.add(fn),
    removeListener: (fn) => listeners.delete(fn),
    hasListener: (fn) => listeners.has(fn),
    emit: (...args) => { for (const fn of [...listeners]) fn(...args); },
  };
}

// What a promise came to, as { value } or { error }.
export async function settled(promise) {
  try {
    return { value: await promise };
  } catch (error) {
    return { error };
  }
}

// Files of extension/lib, in order, in one context; `extra` runs after them.
export function loadLibs(files, extra = "", globals = {}) {
  const ctx = vm.createContext({ ...globals });
  for (const f of files) vm.runInContext(lib(f), ctx, { filename: f });
  if (extra) vm.runInContext(extra, ctx);
  return ctx;
}

// Random numbers from a seed (mulberry32), so a failure comes back.
export function makeRng(seed) {
  let a = seed >>> 0;
  const rng = () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  rng.int = (lo, hi) => lo + Math.floor(rng() * (hi - lo + 1)); // inclusive
  rng.pick = (arr) => arr[Math.floor(rng() * arr.length)];
  rng.bytes = (n) => Uint8Array.from({ length: n }, () => Math.floor(rng() * 256));
  return rng;
}
