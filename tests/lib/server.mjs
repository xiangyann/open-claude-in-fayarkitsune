// The MCP server run for real, with a home folder of its own, and what talks
// to it: an app (JSON-RPC over stdio) and an extension (a WebSocket).
import { spawn } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { HOST_DIR, sleep, WebSocket } from "./common.mjs";

// This file's own ports: run.mjs gives each file a range, so files can run at
// the same time. Never the extension's 18765.
const FIRST_PORT = Number(process.env.TEST_PORTS) || 19000;
export function testPort(n) {
  if (n >= 20) throw new Error("a test file has 20 ports");
  pidfiles.add(pidOf(FIRST_PORT + n));
  return FIRST_PORT + n;
}

const homes = new Set();
const procs = new Set();
const pidfiles = new Set();
export function makeHome(port) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "fayar-test-home-"));
  homes.add(home);
  fs.mkdirSync(path.join(home, ".config", "open-claude-in-fayarkitsune"), { recursive: true });
  fs.writeFileSync(path.join(home, ".config", "open-claude-in-fayarkitsune", "config.json"), JSON.stringify({ port }));
  pidfiles.add(path.join(os.tmpdir(), `open-claude-in-fayarkitsune-mcp-${port}.pid`));
  return home;
}
export function cleanup() {
  for (const p of procs) { try { p.kill(); } catch {} }
  for (const f of pidfiles) { try { fs.unlinkSync(f); } catch {} }
  for (const h of homes) { try { fs.rmSync(h, { recursive: true, force: true }); } catch {} }
}
process.on("exit", cleanup);

// Starts a server. opts: caps (client capabilities), noInit, onElicit.
export async function startServer(home, opts = {}) {
  const p = spawn(process.execPath, [path.join(HOST_DIR, "mcp-server.js")], {
    env: { ...process.env, USERPROFILE: home, HOME: home },
    stdio: ["pipe", "pipe", "pipe"],
  });
  procs.add(p);
  p.out = ""; p.err = ""; p.msgs = []; p.elicits = []; p.exited = false;
  p.on("exit", () => { p.exited = true; });
  p.stderr.on("data", (d) => (p.err += d));
  // By default an elicitation is declined.
  p.onElicit = opts.onElicit || (async () => ({ action: "decline" }));
  let buf = "";
  p.stdout.on("data", (d) => {
    buf += d; p.out += d;
    let i;
    while ((i = buf.indexOf("\n")) !== -1) {
      const line = buf.slice(0, i); buf = buf.slice(i + 1);
      let m; try { m = JSON.parse(line); } catch { continue; }
      p.msgs.push(m);
      if (m.method && m.id !== undefined) serverRequest(m);
    }
  });
  async function serverRequest(m) {
    if (m.method === "ping") return p.send({ id: m.id, result: {} });
    if (m.method === "elicitation/create") {
      p.elicits.push(m);
      let r;
      try { r = await p.onElicit(m.params, m); } catch (e) { r = { __error: String(e) }; }
      if (r === undefined) return;
      if (r.__error) return p.send({ id: m.id, error: { code: -32603, message: r.__error } });
      return p.send({ id: m.id, result: r });
    }
    p.send({ id: m.id, error: { code: -32601, message: "no" } });
  }
  p.write = (obj) => { if (!p.stdin.destroyed && p.stdin.writable) p.stdin.write(JSON.stringify({ jsonrpc: "2.0", ...obj }) + "\n"); };
  p.send = p.write;
  let ids = 100;
  p.find = async (match, ms = 15000) => {
    const end = Date.now() + ms;
    while (Date.now() < end) { const m = p.msgs.find(match); if (m) return m; await sleep(25); }
    return null;
  };
  p.reply = (id, ms) => p.find((m) => m.id === id && !m.method && ("result" in m || "error" in m), ms);
  p.rpc = async (method, params, ms) => { const id = ++ids; p.send({ id, method, params }); return p.reply(id, ms); };
  // tools/call; returns the response message (or null)
  p.call = async (name, args, { meta, ms } = {}) => {
    const id = ++ids;
    p.send({ id, method: "tools/call", params: { name, arguments: args, ...(meta ? { _meta: meta } : {}) } });
    return p.reply(id, ms);
  };
  // start a call without waiting: returns {id, wait()}
  p.start = (name, args, meta) => {
    const id = ++ids;
    p.send({ id, method: "tools/call", params: { name, arguments: args, ...(meta ? { _meta: meta } : {}) } });
    return { id, wait: (ms) => p.reply(id, ms) };
  };
  p.cancel = (id, reason = "test") => p.send({ method: "notifications/cancelled", params: { requestId: id, reason } });
  p.waitErr = async (re, ms = 10000) => {
    const end = Date.now() + ms;
    while (Date.now() < end) { if (re.test(p.err)) return true; await sleep(25); }
    return false;
  };
  p.stop = async () => { try { p.stdin.end(); } catch {} const end = Date.now() + 3000; while (!p.exited && Date.now() < end) await sleep(25); if (!p.exited) p.kill(); };
  if (!opts.noInit) {
    await p.waitErr(/listening on|Connected to primary|Port \d+ in use/, 8000);
    const r = await p.rpc("initialize", { protocolVersion: "2025-06-18", capabilities: opts.caps || {}, clientInfo: { name: "t", version: "1" } });
    if (!r) throw new Error("no initialize reply; stderr: " + p.err);
    p.send({ method: "notifications/initialized" });
  }
  return p;
}

// A fake browser extension. handler(m, ext) is called for every tool_request.
// Returns ext: { ws, reqs, cancels, hello, close() , answer(id,result), fail(id,err) }
export function fakeExt(port, handler, { browserId = "b", hello = true, origin = "moz-extension://test" } = {}) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}`, origin ? { origin } : {});
    const ext = { ws, reqs: [], cancels: [], serverHello: null, closed: false, closeCode: null };
    ext.answer = (id, result) => ws.readyState === 1 && ws.send(JSON.stringify({ id, type: "tool_response", result }));
    ext.fail = (id, error) => ws.readyState === 1 && ws.send(JSON.stringify({ id, type: "tool_error", error }));
    ext.close = () => ws.terminate();
    ws.on("message", (d) => {
      const m = JSON.parse(d);
      if (m.type === "server_hello") ext.serverHello = m;
      else if (m.type === "tool_cancel") ext.cancels.push(m);
      else if (m.type === "tool_request") { ext.reqs.push(m); handler?.(m, ext); }
    });
    ws.on("error", (e) => { if (!ext.opened) reject(e); });
    ws.on("close", (code) => { ext.closed = true; ext.closeCode = code; });
    ws.once("open", () => {
      ext.opened = true;
      if (hello) ws.send(JSON.stringify({ type: "extension_hello", browserId }));
      setTimeout(() => resolve(ext), 150);
    });
  });
}
export const text = (t) => ({ content: [{ type: "text", text: t }] });
export const bodyOf = (r) => (r?.result?.content || []).map((c) => c.text ?? `<${c.type}>`).join("\n");
export const failed = (r) => Boolean(r?.error || r?.result?.isError);
export const allText = (r) => r?.error ? JSON.stringify(r.error) : bodyOf(r);

// Default extension behaviour used by several suites.
export function tabsContext(tabs) {
  return text(JSON.stringify({ availableTabs: tabs }) + "\n\nTab Context:\n- ...");
}

// A home whose config.json is `raw` (null: no file).
export function makeHomeCfg(raw) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "fayar-test-home-"));
  homes.add(home);
  fs.mkdirSync(path.join(home, ".config", "open-claude-in-fayarkitsune"), { recursive: true });
  if (raw !== null) fs.writeFileSync(path.join(home, ".config", "open-claude-in-fayarkitsune", "config.json"), raw);
  return home;
}
export const cfgDir = (home) => path.join(home, ".config", "open-claude-in-fayarkitsune");
export const pidOf = (port) => path.join(os.tmpdir(), `open-claude-in-fayarkitsune-mcp-${port}.pid`);
export function trackProc(p) { procs.add(p); }
export const json = (r) => { try { return JSON.parse(bodyOf(r)); } catch { return null; } };
export function portFree(port) {
  return new Promise((res) => {
    const s = net.createServer(); s.once("error", () => res(false));
    s.listen(port, "127.0.0.1", () => s.close(() => res(true)));
  });
}
// Echo extension: answers every call with its tool name and args as JSON text, unless args.hold.
export const echoJson = (m, e) => { if (m.args?.hold) return; e.answer(m.id, text(JSON.stringify({ tool: m.tool, args: m.args }))); };
export function rawWs(port, { origin = "moz-extension://raw" } = {}) {
  return new Promise((resolve) => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}`, origin === null ? {} : { origin });
    const o = { ws, msgs: [], closed: false, code: null, reason: "", err: null, opened: false };
    ws.on("message", (d, bin) => { try { o.msgs.push(JSON.parse(d.toString())); } catch {} });
    ws.on("close", (c, r) => { o.closed = true; o.code = c; o.reason = r.toString(); resolve(o); });
    ws.on("error", (e) => { o.err = e; });
    ws.on("unexpected-response", (req, res) => { o.status = res.statusCode; res.resume(); req.destroy(); resolve(o); });
    ws.on("open", () => { o.opened = true; setTimeout(() => resolve(o), 150); });
  });
}
