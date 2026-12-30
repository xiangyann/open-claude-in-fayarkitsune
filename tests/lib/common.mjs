// What every test uses: where the repo is, and check(), which counts.
//   REPO=/another/checkout  tests that one instead
import fs from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const REPO = path.resolve(process.env.REPO || path.join(path.dirname(fileURLToPath(import.meta.url)), "..", ".."));
export const HOST_DIR = path.join(REPO, "host");
// (The server's own copy of ws: the tests need no packages of their own.)
export const WebSocket = createRequire(path.join(HOST_DIR, "package.json"))("ws");
export const VERSION = JSON.parse(fs.readFileSync(path.join(HOST_DIR, "package.json"), "utf8")).version;
export const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

let passed = 0;
let failed = 0;
export function check(name, ok, detail = "") {
  if (ok) passed++;
  else failed++;
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${!ok && detail ? `  -- ${String(detail).slice(0, 500)}` : ""}`);
}
// A gap that is known and accepted: listed, not counted as a failure. Once it
// works, that is a failure, so the check gets turned into an ordinary one.
let gaps = 0;
export function known(name, ok, detail = "") {
  if (ok) return check(`${name} (listed as a known gap, but works: make it a check)`, false);
  gaps++;
  console.log(`KNOWN ${name}${detail ? `  -- ${String(detail).slice(0, 500)}` : ""}`);
}
export const eq = (name, got, want) => check(name, same(got, want), `got ${show(got)}, want ${show(want)}`);
export const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
export const show = (v) => JSON.stringify(v)?.slice(0, 400);

// The last line of every test file. run.mjs treats a file without it as
// crashed, so a test that ends early can't look like a pass.
export function done() {
  console.log(`DONE  ${passed} passed, ${failed} failed${gaps ? `, ${gaps} known gaps` : ""}`);
  process.exitCode = failed ? 1 : 0;
}
