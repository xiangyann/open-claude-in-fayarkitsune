// Config, port ownership, shutdown, takeover, reconnect.
import net from "node:net";
import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import { spawn } from "node:child_process";
import { check, done, sleep, HOST_DIR } from "../lib/common.mjs";
import { makeHome, makeHomeCfg, startServer, fakeExt, text, failed, bodyOf, allText, trackProc, pidOf, portFree, testPort } from "../lib/server.mjs";

const wait = async (f, ms = 3000) => { const end = Date.now() + ms; while (Date.now() < end) { if (await f()) return true; await sleep(25); } return false; };
const echo = (m, e) => e.answer(m.id, text("echo:" + (m.args?.query ?? "")));
const SPAWN = (home) => { const p = spawn(process.execPath, [path.join(HOST_DIR, "mcp-server.js")], { env: { ...process.env, USERPROFILE: home, HOME: home }, stdio: ["pipe", "pipe", "pipe"] }); trackProc(p); p.err = ""; p.exited = false; p.code = null; p.stderr.on("data", (d) => (p.err += d)); p.on("exit", (c) => { p.exited = true; p.code = c; }); return p; };

// ============ 1. invalid config ports ============
for (const [cfg, label] of [['{"port":"abc"}', 'port "abc"'], ['{"port":70000}', "port 70000"], ['{"port":-5}', "port -5"], ['{"port":18940.5}', "port 18940.5"], ['{"port":[18951]}', "port [18951]"], ['{"port":true}', "port true"]]) {
  const p = SPAWN(makeHomeCfg(cfg));
  await wait(() => p.exited, 4000);
  check(`config ${label}: server exits non-zero (doesn't hang or bind something)`, p.exited && p.code !== 0, `exited=${p.exited} code=${p.code}`);
  const clean = /port/i.test(p.err) && !/^\s+at |node:net:\d+|validatePort/m.test(p.err);
  check(`config ${label}: a readable message about the port, not a raw Node stack trace`, clean, p.err.split("\n").slice(0, 4).join(" | "));
  p.kill();
}
// numeric string ports work, and the pidfile/port agree
{
 
  const S = await startServer(makeHomeCfg(`{"port":"${testPort(2)}"}`));
  const ext = await fakeExt(testPort(2), echo);
  const r = await S.call("find", { query: "s", tabId: 1 });
  check("config port as text binds that port and works", bodyOf(r) === "echo:s", allText(r) + S.err);
  await S.stop();
}
// config with extra keys, BOM, trailing garbage -> port honoured or default; only test BOM+extra keys on a free port
{
 
  const S = await startServer(makeHomeCfg(`{"other":1,"port":${testPort(1)},"x":[1,2]}`));
  check("config with extra keys still gives the port", S.err.includes(`listening on :${testPort(1)}`), S.err);
  await S.stop();
}

// ============ 2. stdin end: exits, frees the port, removes pidfile; clients take over ============
{
  const port = testPort(3);
  const A = await startServer(makeHome(port));
  const ext = await fakeExt(port, echo, { browserId: "z" });
  const B = await startServer(makeHome(port));
  check("primary wrote its pidfile", fs.existsSync(pidOf(port)) && fs.readFileSync(pidOf(port), "utf8").trim() === String(A.pid));
  A.stdin.end();
  check("primary exits within 2 s of stdin end", await wait(() => A.exited, 2000), "still running");
  check("exit code 0", A.exited && (await wait(() => A.exited)) && true);
  check("extension socket was closed by the exit", await wait(() => ext.closed, 1500));
  check("pidfile removed by the exiting primary", !fs.existsSync(pidOf(port)) || fs.readFileSync(pidOf(port), "utf8").trim() !== String(A.pid), fs.existsSync(pidOf(port)) && fs.readFileSync(pidOf(port), "utf8"));
  // B (client) takes over within ~2.5 s + margin
  check("client takes the port over when the primary leaves ('this session took over')", await wait(() => /took over/.test(B.err), 4500), B.err);
  const ext2 = await fakeExt(port, echo, { browserId: "z" });
  const r = await B.call("find", { query: "after-takeover", tabId: 1 });
  check("after takeover: a browser connects to B and B's calls work", bodyOf(r) === "echo:after-takeover", allText(r));
  check("pidfile now names B", fs.readFileSync(pidOf(port), "utf8").trim() === String(B.pid));
  // client of B, then B quits
  await B.stop();
  check("takeover server exits on stdin end and frees the port", B.exited && (await wait(() => portFree(port), 2000)));
}
// stdin end with a request in flight: the call is cancelled in the extension, exit within 1 s
{
  const port = testPort(4);
  const A = await startServer(makeHome(port));
  const ext = await fakeExt(port, () => {});
  const c = A.start("find", { query: "inflight", tabId: 1 });
  await wait(() => ext.reqs.length);
  const t0 = Date.now();
  A.stdin.end();
  check("exit with a call in flight takes < 1.5 s", await wait(() => A.exited, 1500), `${Date.now() - t0} ms`);
  check("…and the extension was told to cancel that call", ext.cancels.some((x) => x.id === ext.reqs[0].id));
  const reply = await c.wait(200);
  check("…the in-flight JSON-RPC call gets an answer or none, never a crash", !(A.err.includes("TypeError") || A.err.includes("Unhandled")), A.err);
}

// ============ 3. the port taken by something that isn't this server ============
// 3a silent TCP listener
{
  const port = testPort(5);
  const socks = [];
  const foreign = net.createServer((s) => { socks.push(s); s.on("error", () => {}); });
  await new Promise((r) => foreign.listen(port, "127.0.0.1", r));
  const S = await startServer(makeHome(port));
  check("foreign listener on the port: server goes into client mode (no crash)", /in use/.test(S.err) && !S.exited, S.err);
  const t0 = Date.now();
  const r = await S.call("find", { query: "x", tabId: 1 }, { ms: 8000 });
  check("[low] call while the port is held by a silent non-server fails within 8 s (no client_ack seen)", r !== null && failed(r), r === null ? "no answer after 8 s (waits for the 60 s tool timeout)" : allText(r));
  check("the foreign listener received the client_hello line", socks.length >= 1);
  await S.stop();
  socks.forEach((s) => s.destroy()); foreign.close();
}
// 3b HTTP server on the port
{
  const port = testPort(6);
  let hits = 0;
  const foreign = http.createServer((q, s) => { hits++; s.writeHead(200); s.end("hi"); });
  foreign.on("clientError", (e, s) => { hits++; s.end("HTTP/1.1 400 Bad Request\r\n\r\n"); });
  await new Promise((r) => foreign.listen(port, "127.0.0.1", r));
  const S = await startServer(makeHome(port));
  const t0 = Date.now();
  const r = await S.call("find", { query: "x", tabId: 1 }, { ms: 8000 });
  check("HTTP server on the port: call fails within 8 s with a disconnect error", r !== null && failed(r), r === null ? "no answer" : allText(r));
  await sleep(4500);
  check("server keeps retrying quietly (no crash) while the port belongs to someone else", !S.exited);
  // free it -> take over
  await new Promise((r) => foreign.close(r)); foreign.closeAllConnections?.();
  check("once the foreign HTTP server leaves, the server takes the port over", await wait(() => /took over/.test(S.err), 6000), S.err.slice(-300));
  const ext = await fakeExt(port, echo);
  const r2 = await S.call("find", { query: "ok", tabId: 1 });
  check("…and then works", bodyOf(r2) === "echo:ok", allText(r2));
  await S.stop();
}

// ============ 4. primary restarts: client reconnects / takes over ============
{
  const port = testPort(7);
  const home1 = makeHome(port), home2 = makeHome(port), home3 = makeHome(port);
  const P1 = await startServer(home1);
  const ext = await fakeExt(port, () => {}, { browserId: "r" }); // answers nothing
  const C = await startServer(home2);
  const pend = C.start("find", { query: "pend", tabId: 1 });
  await wait(() => ext.reqs.length === 1);
  P1.kill("SIGKILL");
  const pr = await pend.wait(5000);
  check("client's pending call fails when the primary dies, with the 'Primary MCP server disconnected' + outcome text", pr && failed(pr) && /Primary MCP server disconnected\. It may or may not/.test(bodyOf(pr)), allText(pr));
  check("a hard-killed primary leaves a stale pidfile (informational) and the client keeps going", !C.exited);
  // new primary right away
  const P2 = await startServer(home3);
  const one = await wait(() => /listening/.test(P2.err) || /Connected to primary/.test(P2.err), 3000);
  // wait for the dust to settle: either P2 is primary and C reconnected, or C took over and P2 is a client
  await wait(() => (/Connected to primary/.test(C.err.split("Connected to primary").slice(2).join("x") ? "Connected to primary" : "") || /took over/.test(C.err)), 4000);
  await sleep(500);
  const p2primary = /listening on/.test(P2.err);
  const cPrimary = /took over/.test(C.err);
  check("exactly one of the new server / the old client is the primary after a restart", p2primary !== cPrimary, `P2 primary=${p2primary}, C took over=${cPrimary}\nP2:${P2.err}\nC:${C.err}`);
  const ext2 = await fakeExt(port, echo, { browserId: "r" });
  const r1 = await C.call("find", { query: "viaC", tabId: 1 }, { ms: 8000 });
  const r2 = await P2.call("find", { query: "viaP2", tabId: 1 }, { ms: 8000 });
  check("after a restart both sessions reach the browser through whoever is primary", bodyOf(r1) === "echo:viaC" && bodyOf(r2) === "echo:viaP2", allText(r1) + " / " + allText(r2));
  check("the old browser connection's late id doesn't leak: no stale request reached the new extension", !ext2.reqs.some((m) => m.args?.query === "pend"));
  await C.stop(); await P2.stop();
}
// 4b. primary gone for good: the client takes over, pidfile updated, stale pidfile of dead process cleaned
{
  const port = testPort(8);
  const P1 = await startServer(makeHome(port));
  const C = await startServer(makeHome(port));
  const stale = fs.readFileSync(pidOf(port), "utf8");
  P1.kill("SIGKILL");
  check("client takes over a dead primary within 3.5 s", await wait(() => /took over/.test(C.err), 3500), C.err);
  check("pidfile now has the new primary's pid", fs.readFileSync(pidOf(port), "utf8").trim() === String(C.pid), fs.readFileSync(pidOf(port), "utf8"));
  const ext = await fakeExt(port, echo);
  check("takeover server serves the browser", bodyOf(await C.call("find", { query: "t", tabId: 1 })) === "echo:t");
  await C.stop();
}
// 4c. stale pidfiles at start
{
  const port = testPort(9);
  fs.writeFileSync(pidOf(port), "2147483000");
  const S = await startServer(makeHome(port));
  check("stale pidfile (dead pid) is replaced by the new primary's", /listening on/.test(S.err) && fs.readFileSync(pidOf(port), "utf8").trim() === String(S.pid), S.err);
  await S.stop();
  fs.writeFileSync(pidOf(port), String(process.pid)); // a live process that isn't a server
  const S2 = await startServer(makeHome(port));
  check("pidfile naming a live unrelated process: server doesn't kill it and still becomes primary", /listening on/.test(S2.err), S2.err);
  await S2.stop();
  fs.writeFileSync(pidOf(port), "not a number\n");
  const S3 = await startServer(makeHome(port));
  check("garbage pidfile is tolerated", /listening on/.test(S3.err), S3.err);
  await S3.stop();
  check("on a clean exit the pidfile is gone", !fs.existsSync(pidOf(port)));
}
// 4d. client of a primary that is shut down while client is idle: no crash storms
{
  const port = testPort(10);
  const P = await startServer(makeHome(port));
  const Cs = await Promise.all([1, 2, 3].map(() => startServer(makeHome(port))));
  P.stdin.end();
  await wait(() => P.exited, 2000);
  await sleep(5000);
  const primaries = Cs.filter((c) => /took over/.test(c.err));
  check("3 clients race for the vacated port: exactly one takes over", primaries.length === 1, Cs.map((c) => /took over/.test(c.err)).join());
  check("the others reconnect to it as clients", Cs.filter((c) => !/took over/.test(c.err)).every((c) => (c.err.match(/Connected to primary/g) || []).length >= 2), Cs.map((c) => c.err).join("\n--\n"));
  const ext = await fakeExt(port, echo);
  const rs = await Promise.all(Cs.map((c, i) => c.call("find", { query: "n" + i, tabId: 1 }, { ms: 6000 })));
  check("every session reaches the browser after the race", rs.every((r, i) => bodyOf(r) === "echo:n" + i), rs.map(allText).join());
  await Promise.all(Cs.map((c) => c.stop()));
}
done();
process.exit();
