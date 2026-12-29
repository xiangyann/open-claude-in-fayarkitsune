// Runs the tests: every *.test.mjs in unit/, server/ and firefox/, several at
// a time, each in its own process with its own ports.
//   node tests/run.mjs                 all of them
//   node tests/run.mjs unit server     those folders
//   node tests/run.mjs --only=popup    files whose name has it
//   --list  only the names    --all  every check, not only the failures
//   --jobs=4    how many at a time (Firefox tests: at most 2)
//   --headless  the Firefox tests without windows
//   --mine      only the tests of Claude's tools, in the Firefox you're using
//               (see lib/mine.mjs), one at a time
// The server tests wait out real timeouts, so a full run takes over a minute.
import { spawn } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const args = process.argv.slice(2);
const flag = (name) => args.find((a) => a === `--${name}` || a.startsWith(`--${name}=`));
const value = (name) => flag(name)?.split("=")[1];
const folders = args.filter((a) => !a.startsWith("--"));
const only = value("only");
const jobs = Number(value("jobs")) || Math.max(2, Math.min(8, Math.floor(os.cpus().length / 2)));
const TIMEOUT_MS = 150_000;
const IN_MINE = ["keyboard.test.mjs", "mouse.test.mjs", "page.test.mjs"];

// Each file gets 20 ports in a row. Windows sets ranges aside (Hyper-V), and
// another run may be using some, so they're tried first.
const usable = (port) => new Promise((resolve) => {
  const probe = net.createServer().once("error", () => resolve(false));
  probe.listen(port, "127.0.0.1", () => probe.close(() => resolve(true)));
});
let nextPort = 19000 + (process.pid % 10) * 700;
async function freePorts() {
  for (;;) {
    const first = nextPort;
    nextPort += 20;
    const free = await Promise.all(Array.from({ length: 20 }, (_, i) => usable(first + i)));
    if (free.every(Boolean)) return first;
  }
}

const files = [];
for (const folder of ["unit", "server", "firefox"]) {
  if (flag("mine") ? folder !== "firefox" : folders.length && !folders.includes(folder)) continue;
  for (const f of fs.readdirSync(path.join(HERE, folder)).sort()) {
    if (f.endsWith(".test.mjs") && (!only || f.includes(only)) && (!flag("mine") || IN_MINE.includes(f))) files.push(`${folder}/${f}`);
  }
}
if (!files.length) {
  console.log("no test files match");
  process.exit(1);
}
if (flag("list")) {
  console.log(files.join("\n"));
  process.exit(0);
}

function run(file, firstPort) {
  return new Promise((resolve) => {
    const started = Date.now();
    const p = spawn(process.execPath, ["--max-old-space-size=2048", path.join(HERE, file)], {
      env: { ...process.env, TEST_PORTS: String(firstPort), ...(flag("headless") ? { HEADLESS: "1" } : {}), ...(flag("mine") ? { MY_FIREFOX: "1" } : {}) },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let out = "";
    let err = "";
    let timedOut = false;
    p.stdout.on("data", (d) => (out += d));
    p.stderr.on("data", (d) => (err += d));
    const timer = setTimeout(() => {
      timedOut = true;
      // With what it started (a server, a Firefox).
      if (process.platform === "win32") spawn("taskkill", ["/PID", String(p.pid), "/T", "/F"], { stdio: "ignore" });
      else p.kill();
    }, TIMEOUT_MS);
    p.on("close", (code) => {
      clearTimeout(timer);
      // (The checks counted here, not the DONE line's words: a crash after
      // some checks still shows how far it got.)
      const lines = out.split(/\r?\n/);
      const failures = lines.filter((l) => l.startsWith("FAIL  "));
      const passed = lines.filter((l) => l.startsWith("PASS  ")).length;
      const gaps = lines.filter((l) => l.startsWith("KNOWN ")).length;
      const finished = lines.some((l) => l.startsWith("DONE  "));
      const crashed = timedOut ? `stopped after ${TIMEOUT_MS / 1000} s` : !finished ? `ended early (exit code ${code})` : null;
      resolve({ file, passed, failures, gaps, crashed, lines, err, seconds: (Date.now() - started) / 1000 });
    });
  });
}

const results = [];
const queue = [...files];
let firefoxes = 0;
async function worker() {
  for (;;) {
    const at = queue.findIndex((file) => !file.startsWith("firefox/") || firefoxes < (flag("mine") ? 1 : 2));
    if (at < 0) {
      if (!queue.length) return;
      await new Promise((r) => setTimeout(r, 200));
      continue;
    }
    const [file] = queue.splice(at, 1);
    const isFirefox = file.startsWith("firefox/");
    if (isFirefox) firefoxes++;
    const r = await run(file, await freePorts());
    if (isFirefox) firefoxes--;
    results.push(r);
    const bad = r.crashed || r.failures.length;
    console.log(`${bad ? "✗" : "✓"} ${r.file}  ${r.passed} passed${r.failures.length ? `, ${r.failures.length} FAILED` : ""}${r.gaps ? `, ${r.gaps} known gaps` : ""}${r.crashed ? `, ${r.crashed.toUpperCase()}` : ""}  (${r.seconds.toFixed(1)} s)`);
    if (flag("all")) console.log(r.lines.map((l) => `    ${l}`).join("\n"));
    else for (const l of r.failures) console.log(`    ${l}`);
    if (r.crashed) {
      const err = r.err.trim().split("\n");
      const at = Math.max(0, err.findIndex((l) => /Error\b/.test(l)));
      console.log(`    ${err.slice(at, at + 14).join("\n    ")}`);
    }
  }
}
const started = Date.now();
await Promise.all(Array.from({ length: jobs }, worker));

const sum = (f) => results.reduce((n, r) => n + f(r), 0);
const failed = sum((r) => r.failures.length);
const crashed = results.filter((r) => r.crashed);
console.log(`\n${results.length} files, ${sum((r) => r.passed)} checks passed, ${failed} failed, ${sum((r) => r.gaps)} known gaps${crashed.length ? `, ${crashed.length} files didn't finish: ${crashed.map((r) => r.file).join(", ")}` : ""}  (${((Date.now() - started) / 1000).toFixed(0)} s)`);
process.exitCode = failed || crashed.length ? 1 : 0;
