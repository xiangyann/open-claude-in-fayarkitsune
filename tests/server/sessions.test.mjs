// Primary / client behaviour, shutdown, takeover, and the primary's TCP robustness.
import net from "node:net";
import http from "node:http";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { check, done, sleep, VERSION, WebSocket } from "../lib/common.mjs";
import { makeHome, startServer, fakeExt, text, failed, allText, bodyOf, testPort } from "../lib/server.mjs";

const echo = (m, e) => {
  const a = m.args || {};
  if (a.hold) return;
  if (a.err) return e.fail(m.id, "bad thing: " + a.err);
  e.answer(m.id, text(`echo ${m.tool} ${a.tag ?? ""}`));
};
const pidOf = (port) => path.join(os.tmpdir(), `open-claude-in-fayarkitsune-mcp-${port}.pid`);
const rawClient = (port) => new Promise((resolve, reject) => {
  const sock = net.createConnection(port, "127.0.0.1");
  const c = { sock, lines: [], closed: false };
  let buf = "";
  sock.on("data", (d) => { buf += d; let i; while ((i = buf.indexOf("\n")) !== -1) { try { c.lines.push(JSON.parse(buf.slice(0, i))); } catch {} buf = buf.slice(i + 1); } });
  sock.on("close", () => (c.closed = true));
  sock.on("error", () => {});
  sock.once("connect", () => resolve(c));
  c.send = (o) => sock.write(JSON.stringify(o) + "\n");
  c.find = async (f, ms = 3000) => { const end = Date.now() + ms; while (Date.now() < end) { const m = c.lines.find(f); if (m) return m; await sleep(25); } return null; };
});

// --- 1. primary + two clients
async function scenario1() {
  const port = testPort(0);
  const A = await startServer(makeHome(port));
  check("first server is primary, writes a pidfile with its pid", A.err.includes(`listening on :${port}`) && fs.readFileSync(pidOf(port), "utf8").trim() === String(A.pid), A.err);
  const ext = await fakeExt(port, echo);
  const B = await startServer(makeHome(port));
  const C = await startServer(makeHome(port));
  check("second and third servers become clients", /in use/.test(B.err) && /in use/.test(C.err) && /Connected to primary/.test(B.err + ""), B.err + C.err);
  check("a client's start doesn't touch the primary's pidfile", fs.readFileSync(pidOf(port), "utf8").trim() === String(A.pid));
  ext.ws.send(JSON.stringify({ type: "headless_changed", on: false, blockedSites: { domains: ["a.example"] } }));
  await sleep(200);
  const late = await rawClient(port);
  late.send({ type: "client_hello" });
  const told = await late.find((m) => m.type === "headless_changed");
  check("a session that connects later hears about headless browsing switched off and blocked sites", told?.on === false && told.blockedSites?.domains?.[0] === "a.example" && late.lines[0]?.type === "client_ack", JSON.stringify(late.lines));
  late.sock.destroy();
  const mk = (X, tag) => X.call("set_config", { key: tag, value: tag });
  const outs = await Promise.all([mk(A, "A"), mk(B, "B"), mk(C, "C"), mk(B, "B2"), mk(C, "C2")]);
  const reqs = ext.reqs.filter((m) => m.tool === "set_config");
  const ids = reqs.map((m) => m.id);
  check("5 concurrent calls from 3 sessions: 5 distinct ids", new Set(ids).size === 5, ids.join());
  check("client ids are prefixed cXXXXXXXX-<clientId>_<n>; own ids XXXXXXXX-<n>", ids.filter((i) => /^c[0-9a-f]{8}-\d+_[0-9a-f]{8}-\d+$/.test(i)).length === 4 && ids.filter((i) => /^[0-9a-f]{8}-\d+$/.test(i)).length === 1, ids.join());
  check("every session got the answer to its own call", outs.every((o, i) => !failed(o)), JSON.stringify(outs).slice(0, 200));
  check("forwarded request keeps tool, args, serverVersion, timeLeft", (() => { const m = reqs.find((q) => q.args.key === "B"); return m && m.args.value === "B" && m.serverVersion === VERSION && m.timeLeft > 55000 && m.timeLeft <= 60000; })(), JSON.stringify(reqs.find((q) => q.args.key === "B")));
  // errors forwarded
  const e1 = await B.call("set_config", { key: "err", value: "x" });
  const rq = ext.reqs.at(-1);
  ext.fail(rq.id, "ignored late"); // an extra late failure for a finished id must be harmless
  check("answered fine", !failed(e1));
  ext.ws.removeAllListeners("message");
  ext.ws.on("message", (d) => { const m = JSON.parse(d); if (m.type === "tool_request") ext.reqs.push(m), (m.args.hold ? 0 : ext.fail(m.id, "boom from ext")); if (m.type === "tool_cancel") ext.cancels.push(m); });
  const e2 = await B.call("get_page_text", { tabId: 1 });
  check("tool_error is forwarded to a client as an error result", failed(e2) && /boom from ext/.test(allText(e2)), allText(e2));
  ext.ws.removeAllListeners("message");
  ext.ws.on("message", (d) => { const m = JSON.parse(d); if (m.type === "tool_request") { ext.reqs.push(m); echo(m, ext); } if (m.type === "tool_cancel") ext.cancels.push(m); });
  // batch through a client
  const bb = await B.call("browser_batch", { actions: [{ name: "get_config", input: {} }, { name: "tabs_create_mcp" }] });
  check("browser_batch works through a client", !failed(bb) && /\[2\/2\] tabs_create_mcp/.test(allText(bb)), allText(bb).slice(0, 200));
  // cancel from a client; hold tool: use a tool that the ext never answers
  ext.ws.removeAllListeners("message");
  const held = [];
  ext.ws.on("message", (d) => { const m = JSON.parse(d); if (m.type === "tool_request") { ext.reqs.push(m); if (m.args.key === "hold") held.push(m); else echo(m, ext); } if (m.type === "tool_cancel") ext.cancels.push(m); });
  const call = B.start("set_config", { key: "hold", value: 1 });
  for (let i = 0; i < 60 && !held.length; i++) await sleep(50);
  B.cancel(call.id);
  await sleep(500);
  check("client's cancel reaches the extension with the prefixed id", ext.cancels.some((c) => c.id === held[0]?.id), JSON.stringify(ext.cancels));
  ext.answer(held[0].id, text("late"));
  await sleep(100);
  check("a late answer after the cancel doesn't break anything", !!(await C.call("get_config", {})));
  // client exits with call running -> the primary cancels it in the extension
  held.length = 0; ext.cancels.length = 0;
  const call2 = C.start("set_config", { key: "hold", value: 2 });
  for (let i = 0; i < 60 && !held.length; i++) await sleep(50);
  await C.stop();
  await sleep(500);
  check("a client that exits: its running call is cancelled in the browser", ext.cancels.some((c) => c.id === held[0]?.id), JSON.stringify(ext.cancels) + " " + held.length);
  check("... and the primary still serves the others", !failed(await B.call("get_config", {})));
  // raw client
  const raw = await rawClient(port);
  raw.send({ type: "client_hello" });
  const ack = await raw.find((m) => m.type === "client_ack");
  check("raw client_hello gets client_ack with a clientId", !!ack?.clientId, JSON.stringify(raw.lines));
  raw.send({ type: "tool_request", id: 1, tool: "get_config", args: { tag: "raw" } });
  const resp = await raw.find((m) => m.id === 1);
  check("raw client's request answered with its own id (not the prefixed one)", resp?.type === "tool_response" && resp.id === 1 && /echo get_config/.test(resp.result.content[0].text), JSON.stringify(resp));
  raw.send({ type: "tool_request", id: 2, tool: "set_config", args: { key: "hold", value: 3 } });
  held.length = 0;
  for (let i = 0; i < 60 && !held.length; i++) await sleep(50);
  ext.cancels.length = 0;
  raw.sock.destroy();
  await sleep(500);
  check("raw client dropping its socket: running call cancelled", ext.cancels.some((c) => c.id === held[0]?.id), JSON.stringify(ext.cancels));
  // hello + request in one packet; junk lines between
  const raw2 = await rawClient(port);
  raw2.sock.write(JSON.stringify({ type: "client_hello" }) + "\n" + "garbage line\n" + JSON.stringify({ type: "tool_request", id: 9, tool: "get_config", args: {} }) + "\n");
  const resp2 = await raw2.find((m) => m.id === 9);
  check("hello and request in one TCP packet, with a junk line: still answered", resp2?.type === "tool_response", JSON.stringify(raw2.lines));
  // request without id is ignored, serverVersion absent -> "" is forwarded
  raw2.send({ type: "tool_request", id: 10, tool: "get_config", args: {} });
  await raw2.find((m) => m.id === 10);
  check("a request without serverVersion/timeLeft is forwarded with '' and 60000", ext.reqs.at(-1)?.serverVersion === "" && ext.reqs.at(-1)?.timeLeft === 60000, JSON.stringify(ext.reqs.at(-1)));
  raw2.sock.destroy();
  // no extension
  ext.close();
  await sleep(300);
  const n1 = await A.call("get_config", {});
  const n2 = await B.call("get_config", {});
  check("primary without extension: its own call errors clearly", failed(n1) && /Browser extension is not connected/.test(allText(n1)), allText(n1));
  check("primary without extension: client call errors clearly", failed(n2) && /Browser extension is not connected/.test(allText(n2)), allText(n2));
  const ext2 = await fakeExt(port, echo, { browserId: "other-profile" });
  check("a different browser can connect once the first is gone, and serves clients", !failed(await B.call("get_config", {})));
  ext2.close();
  await B.stop();
  await A.stop();
  check("primary's graceful exit removes its pidfile", !fs.existsSync(pidOf(port)));
}

// --- 2. primary quits with calls running
async function scenario2() {
  const port = testPort(1);
  const A = await startServer(makeHome(port));
  const held = [];
  const ext = await fakeExt(port, (m, e) => { if (m.args?.key === "hold") held.push(m); else echo(m, e); });
  const B = await startServer(makeHome(port));
  const callA = A.start("set_config", { key: "hold", value: "a" });
  const callB = B.start("set_config", { key: "hold", value: "b" });
  for (let i = 0; i < 80 && held.length < 2; i++) await sleep(50);
  check("two calls (own and a client's) are running in the browser", held.length === 2);
  A.stdin.end();
  // a client call during the closing window: it's open once A cancels its
  // calls (sent any earlier, this one could still arrive before the end of A's
  // input, and rightly be run)
  for (let i = 0; i < 1000 && !ext.cancels.length; i++) await sleep(2);
  const late = B.start("tabs_create_mcp", {});
  const lr = await late.wait(8000);
  check("a client call after the primary was told to quit is refused with an error", failed(lr), JSON.stringify(lr).slice(0, 300));
  check("... and never reaches the browser", !ext.reqs.some((m) => m.tool === "tabs_create_mcp"));
  const t0 = Date.now();
  for (let i = 0; i < 80 && ext.cancels.length < 2; i++) await sleep(25);
  check("quitting primary sends tool_cancel for its own and the client's running calls", held.every((h) => ext.cancels.some((c) => c.id === h.id)), JSON.stringify(ext.cancels) + " " + JSON.stringify(held.map((h) => h.id)));
  for (let i = 0; i < 80 && !A.exited; i++) await sleep(50);
  check("primary exits (code 0) after the cancels", A.exited && A.exitCode === 0, `exited=${A.exited} code=${A.exitCode}`);
  const rb = await callB.wait(8000);
  check("the client running call gets an error that says the outcome is unknown", failed(rb) && /disconnected/i.test(allText(rb)) && /check whether/i.test(allText(rb)), allText(rb));
  check("pidfile removed", !fs.existsSync(pidOf(port)));
  check("extension's socket closed by the exiting primary", ext.closed);
  // takeover
  const took = await B.waitErr(/took over/, 8000);
  check("the client takes over the port within ~2s+", took, B.err);
  const ext2 = await fakeExt(port, echo);
  const r = await B.call("get_config", {});
  check("after takeover the new primary serves a newly connected extension", !failed(r) && /echo get_config/.test(allText(r)), allText(r));
  check("the new primary's pidfile is its own", fs.readFileSync(pidOf(port), "utf8").trim() === String(B.pid));
  ext2.close();
  await B.stop();
}

// --- 3. hard-killed primary, two waiting clients
async function scenario3() {
  const port = testPort(2);
  const A = await startServer(makeHome(port));
  const held = [];
  const ext = await fakeExt(port, (m, e) => { if (m.args?.key === "hold") held.push(m); else echo(m, e); });
  const B = await startServer(makeHome(port));
  const C = await startServer(makeHome(port));
  const callB = B.start("set_config", { key: "hold", value: "b" });
  for (let i = 0; i < 60 && !held.length; i++) await sleep(50);
  A.kill(); // no chance to clean up
  const rb = await callB.wait(8000);
  check("primary killed: a client's running call fails with 'Primary MCP server disconnected'", failed(rb) && /Primary MCP server disconnected/.test(allText(rb)) && /check whether/i.test(allText(rb)), allText(rb));
  const r0 = await C.call("get_config", {});
  check("... and while nobody holds the port, a call errors rather than hanging", failed(r0), allText(r0));
  let end = Date.now() + 10000;
  while (Date.now() < end && !/took over/.test(B.err + C.err)) await sleep(100);
  await sleep(1500);
  const newPrimary = /took over/.test(B.err) ? "B" : /took over/.test(C.err) ? "C" : null;
  const both = /took over/.test(B.err) && /took over/.test(C.err);
  check("exactly one of the waiting clients takes over", newPrimary && !both, `B:${B.err}\nC:${C.err}`);
  const other = newPrimary === "B" ? C : B;
  check("the other one reconnects as a client of the new primary", /Connected to primary/.test(other.err.split("took over").pop()) || (other.err.match(/Connected to primary/g) || []).length >= 2, other.err);
  const ext2 = await fakeExt(port, echo);
  await sleep(300);
  const [x, y] = await Promise.all([B.call("get_config", {}), C.call("get_config", {})]);
  check("after the takeover both sessions reach the new extension", !failed(x) && !failed(y), allText(x) + allText(y));
  ext2.close();
  await Promise.all([B.stop(), C.stop()]);
  try { fs.unlinkSync(pidOf(port)); } catch {}
}

// --- 4. TCP / websocket robustness
async function scenario4() {
  const port = testPort(3);
  const A = await startServer(makeHome(port));
  const ext = await fakeExt(port, echo);
  const probe = async (bytes, waitMs) => {
    const c = await rawClient(port);
    if (bytes) c.sock.write(bytes);
    const end = Date.now() + waitMs;
    while (!c.closed && Date.now() < end) await sleep(25);
    return c;
  };
  let c = await probe("hello\n", 1500);
  check("junk (not JSON) is refused at once", c.closed);
  c = await probe('{"type":"nothello"}\n', 1500);
  check("JSON line other than client_hello is refused", c.closed);
  c = await probe("{not json}\n", 1500);
  check("broken JSON line is refused", c.closed);
  const t0 = Date.now();
  c = await probe(null, 2500);
  check("silent connection is closed after ~500 ms", c.closed && Date.now() - t0 < 1500, `${Date.now() - t0}`);
  c = await probe('{"type":"client_hel', 1500);
  check("a half client_hello line is closed after the timeout", c.closed);
  c = await probe("GE", 1500);
  check("'GE' then silence is closed", c.closed);
  const status = await new Promise((res) => { const rq = http.get({ port, host: "127.0.0.1", path: "/" }, (r) => { r.resume(); res(r.statusCode); }); rq.on("error", () => res(-1)); });
  check("plain HTTP GET gets 426", status === 426, `${status}`);
  // split GET
  const c2 = await rawClient(port);
  c2.sock.write("GE"); await sleep(100); c2.sock.write("T / HTTP/1.1\r\nHost: x\r\n\r\n");
  const gotHttp = await new Promise((res) => { let b = ""; c2.sock.on("data", (d) => { b += d; if (/426/.test(b)) res(true); }); setTimeout(() => res(/426/.test(b)), 1500); });
  check("a GET split across packets is still recognised", gotHttp);
  // ws origins
  const wsTry = (origin) => new Promise((res) => {
    const w = new WebSocket(`ws://127.0.0.1:${port}`, origin === null ? {} : { origin });
    w.on("unexpected-response", (rq, rs) => { res(`http ${rs.statusCode}`); rs.resume(); });
    w.on("open", () => { res("open"); w.terminate(); });
    w.on("error", () => {});
    setTimeout(() => res("timeout"), 3000);
  });
  check("web page origin rejected (403)", (await wsTry("https://evil.test")) === "http 403");
  check("no origin rejected (403)", (await wsTry(null)) === "http 403");
  check("origin 'moz-extension.evil.test' rejected", (await wsTry("http://moz-extension://x.evil")) === "http 403");
  // second browser
  const second = new WebSocket(`ws://127.0.0.1:${port}`, { origin: "moz-extension://second" });
  const code = await new Promise((res) => { second.on("close", (c) => res(c)); second.on("error", () => {}); setTimeout(() => res(-1), 3000); });
  check("a second extension is closed with 1008 and the first stays", code === 1008 && !failed(await A.call("get_config", {})), `${code}`);
  // the refused one sends a broken frame anyway (seen: it took the server down)
  const refused = net.createConnection(port, "127.0.0.1");
  refused.on("error", () => {});
  await new Promise((res) => refused.once("connect", res));
  refused.write(`GET / HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: ${Buffer.from("0123456789abcdef").toString("base64")}\r\nSec-WebSocket-Version: 13\r\nOrigin: moz-extension://third\r\n\r\n`);
  await sleep(200);
  refused.write(Buffer.from([0x81, 0x05, 0x68, 0x65, 0x6c, 0x6c, 0x6f])); // a text frame without its mask
  await sleep(400);
  check("a refused extension's broken frame doesn't take the server down", !A.exited && !failed(await A.call("get_config", {})));
  refused.destroy();
  // ext sends junk
  ext.ws.send("not json");
  ext.ws.send(JSON.stringify({ type: "heartbeat" }));
  ext.ws.send(JSON.stringify({ id: "nope", type: "tool_response", result: text("x") }));
  ext.ws.send(JSON.stringify({ type: "extension_hello" }));
  ext.ws.send(Buffer.from([1, 2, 3, 4]));
  ext.ws.send(JSON.stringify({ id: 5, type: "tool_response" }));
  ext.ws.send("null");
  ext.ws.send("[]");
  await sleep(200);
  const r = await A.call("get_config", {});
  check("junk from the extension doesn't hurt the server", !failed(r) && !A.exited, allText(r));
  // duplicate answer: first wins
  ext.ws.removeAllListeners("message");
  ext.ws.on("message", (d) => { const m = JSON.parse(d); if (m.type === "tool_request") { ext.answer(m.id, text("first")); ext.answer(m.id, text("second")); ext.fail(m.id, "third"); } });
  const d = await A.call("get_config", {});
  check("duplicate answers: the first one is used", bodyOf(d) === "first", bodyOf(d));
  // late id numbering: tool_response to a request id that's from another server
  ext.close();
  await sleep(200);
  const r2 = await A.call("get_config", {});
  check("server survives the extension leaving and says it's not connected", failed(r2) && /not connected/.test(allText(r2)));
  await A.stop();
}
// --- 5. a session's first line, even with a call waiting while it connects
async function scenario5() {
  const port = testPort(4);
  const lines = [];
  const fake = net.createServer((s) => { s.on("error", () => {}); s.on("data", (d) => lines.push(...d.toString().split("\n").filter(Boolean))); });
  await new Promise((r) => fake.listen(port, "127.0.0.1", r));
  const B = await startServer(makeHome(port));
  B.start("tabs_context_mcp", {});
  const end = Date.now() + 5000;
  while (lines.length < 2 && Date.now() < end) await sleep(25);
  check("a session's first line to the primary is client_hello, then its call", lines[0] && JSON.parse(lines[0]).type === "client_hello" && lines[1] && JSON.parse(lines[1]).tool === "tabs_context_mcp", lines.join(" | "));
  await B.stop();
  fake.close();
}
await Promise.all([scenario1(), scenario2(), scenario3(), scenario4(), scenario5()]);
done();
process.exit();
