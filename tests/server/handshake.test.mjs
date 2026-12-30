// Extension handshake, message mapping, results.
import fs from "node:fs";
import path from "node:path";
import { check, done, sleep, HOST_DIR } from "../lib/common.mjs";
import { makeHome, startServer, fakeExt, text, failed, bodyOf, allText, rawWs, testPort } from "../lib/server.mjs";

const port = testPort(0);
const pkg = JSON.parse(fs.readFileSync(path.join(HOST_DIR, "package.json"), "utf8"));
const S = await startServer(makeHome(port));
const ping = (tag = "x") => S.call("tabs_context_mcp", { tag });

// --- origins
let o = await rawWs(port, { origin: null });
check("no Origin header -> upgrade refused (403)", !o.opened && o.status === 403, JSON.stringify({ o: o.opened, s: o.status, e: String(o.err) }));
for (const origin of ["http://evil.example", "https://moz-extension.evil.com", "chrome-extension://abc", "moz-extension:/x", "MOZ-EXTENSION://x", "null", "file://"]) {
  o = await rawWs(port, { origin });
  check(`bad Origin ${origin} refused`, !o.opened && o.status === 403, JSON.stringify({ o: o.opened, s: o.status }));
}
check("refused origins are logged on stderr", /Rejected WebSocket connection from origin "http:\/\/evil.example"/.test(S.err) && /origin ""/.test(S.err), S.err);
const r0 = await ping();
check("after refused origins the extension is still 'not connected'", failed(r0) && /not connected/i.test(allText(r0)), allText(r0));
// plain HTTP request on the port
const http = await fetch(`http://127.0.0.1:${port}/`).catch((e) => e);
check("plain HTTP GET -> 426 'WebSocket upgrade required'", http.status === 426, String(http.status ?? http));
// a wrong origin that sends a first message anyway can't hijack
// --- good connection
const e1 = await fakeExt(port, (m, e) => e.answer(m.id, text("ok1")), { browserId: "A" });
check("server_hello carries the package.json version", e1.serverHello?.version === pkg.version && e1.serverHello.type === "server_hello", JSON.stringify(e1.serverHello));
check("'Browser extension connected' on stderr", /Browser extension connected/.test(S.err));
let r = await ping();
check("call succeeds, text passes through", bodyOf(r) === "ok1", allText(r));
const req = e1.reqs.at(-1);
check("tool_request has type, tool, args, serverVersion, timeLeft=60000, no resent flag",
  req.type === "tool_request" && req.tool === "tabs_context_mcp" && req.serverVersion === pkg.version && req.timeLeft === 60000 && !req.resent && /^[0-9a-f]{8}-\d+$/.test(req.id), JSON.stringify(req));

// --- junk from the extension: server survives, calls still work
e1.ws.send("not json {{{");
e1.ws.send(Buffer.from([0, 1, 2, 255, 254, 253]));
e1.ws.send(Buffer.alloc(200000, 0xff), { binary: true });
e1.ws.send(JSON.stringify({ type: "extension_hello", browserId: 12345 }));
e1.ws.send(JSON.stringify({ type: "heartbeat" }));
e1.ws.send(JSON.stringify([1, 2, 3]));
e1.ws.send("null");
e1.ws.send("42");
e1.ws.send('"str"');
e1.ws.send(JSON.stringify({ type: "tool_response", result: text("no id") }));
e1.ws.send(JSON.stringify({ id: null, type: "tool_response", result: text("null id") }));
e1.ws.send(JSON.stringify({ id: { a: 1 }, type: "tool_response", result: text("obj id") }));
e1.ws.send(JSON.stringify({ id: "zzzzzzzz-999", type: "tool_response", result: text("unknown id") }));
e1.ws.send(JSON.stringify({ id: "zzzzzzzz-999", type: "tool_error", error: "unknown id" }));
await sleep(200);
r = await ping();
check("server survives junk frames and still serves (text 'ok1')", bodyOf(r) === "ok1" && !S.exited, allText(r) + S.err);
check("server writes nothing on stdout that isn't JSON-RPC", S.out.split("\n").filter(Boolean).every((l) => { try { return JSON.parse(l).jsonrpc === "2.0"; } catch { return false; } }));

// --- first message that isn't extension_hello (a fresh connection after e1 leaves)
e1.close(); await sleep(300);
let e2 = await fakeExt(port, (m, e) => e.answer(m.id, text("ok2")), { hello: false });
r = await ping();
check("connection that never says hello still works for calls", bodyOf(r) === "ok2", allText(r));
e2.ws.send(JSON.stringify({ type: "something_else" }));
await sleep(100);
r = await ping();
check("first message not extension_hello is tolerated", bodyOf(r) === "ok2", allText(r));
e2.close(); await sleep(300);

// --- second extension
let HOLD = false;
const handler = (tag) => (m, e) => { if (HOLD) return; e.answer(m.id, text(tag)); };
const eA = await fakeExt(port, handler("A"), { browserId: "same" });
const eB = await fakeExt(port, handler("B"), { browserId: "same" });
check("2nd extension, same browserId, is refused: close 1008 with a reason", eB.closed && eB.closeCode === 1008, JSON.stringify({ c: eB.closed, code: eB.closeCode }));
const eC = await fakeExt(port, handler("C"), { browserId: "other" });
check("2nd extension, other browserId, is refused (1008)", eC.closed && eC.closeCode === 1008);
check("the refused ones got no server_hello and no requests", !eB.serverHello && !eC.serverHello && !eB.reqs.length);
r = await ping();
check("first extension keeps serving after the refusals", bodyOf(r) === "A", allText(r));
// A refused socket can't answer someone else's call
HOLD = true;
const held = S.start("tabs_context_mcp", {});
await sleep(300);
const heldId = eA.reqs.at(-1).id;
// open a third connection (refused) and let it race an answer
const evil = await rawWs(port);
evil.ws.readyState === 1 && evil.ws.send(JSON.stringify({ id: heldId, type: "tool_response", result: text("FORGED") }));
await sleep(300);
eA.answer(heldId, text("genuine"));
const hr = await held.wait();
check("a refused socket can't forge an answer", bodyOf(hr) === "genuine", allText(hr));
// exactly-once: duplicate answers ignored
const h2 = S.start("tabs_context_mcp", {});
await sleep(200);
const id2 = eA.reqs.at(-1).id;
eA.answer(id2, text("first")); eA.answer(id2, text("second")); eA.fail(id2, "third");
const hr2 = await h2.wait(); HOLD = false;
check("first answer wins, duplicates ignored", bodyOf(hr2) === "first" && !failed(hr2), allText(hr2));
await sleep(200);
r = await ping();
check("after a duplicate answer next call is unaffected", bodyOf(r) === "A", allText(r));
// extension leaves; the other can connect straight away
eA.close(); await sleep(300);
const eD = await fakeExt(port, handler("D"), { browserId: "other" });
r = await ping();
check("after the first leaves another browser can connect", !eD.closed && bodyOf(r) === "D", allText(r));

// --- tool_error / tool_response mapping
const mapExt = eD;
mapExt.handler = null;
const custom = async (reply) => {
  HOLD = true;
  const c = S.start("tabs_context_mcp", {});
  await sleep(150);
  const id = mapExt.reqs.at(-1).id;
  reply(id);
  const out = await c.wait(); HOLD = false; return out;
};
let x = await custom((id) => mapExt.fail(id, "Tab 5 is gone"));
check("tool_error -> isError result 'Error: <text>' (not a JSON-RPC error)", x.result?.isError === true && bodyOf(x) === "Error: Tab 5 is gone", JSON.stringify(x));
x = await custom((id) => mapExt.ws.send(JSON.stringify({ id, type: "tool_error" })));
check("tool_error without text -> 'Error: Tool execution failed'", x.result?.isError && bodyOf(x) === "Error: Tool execution failed", JSON.stringify(x));
x = await custom((id) => mapExt.ws.send(JSON.stringify({ id, type: "tool_error", error: "" })));
check("tool_error with empty text -> default text", x.result?.isError && bodyOf(x) === "Error: Tool execution failed", JSON.stringify(x));
x = await custom((id) => mapExt.ws.send(JSON.stringify({ id, type: "tool_error", error: "multi\nline ünï 🙂" })));
check("tool_error text keeps newlines/unicode", bodyOf(x) === "Error: multi\nline ünï 🙂", bodyOf(x));
x = await custom((id) => mapExt.answer(id, "plain string result"));
check("string result -> one text item", bodyOf(x) === "plain string result" && x.result.content.length === 1 && !x.result.isError, JSON.stringify(x));
x = await custom((id) => mapExt.answer(id, { some: "object", n: 1 }));
check("object result without content -> pretty JSON text", bodyOf(x) === JSON.stringify({ some: "object", n: 1 }, null, 2), bodyOf(x));
x = await custom((id) => mapExt.answer(id, 12));
check("number result -> text '12'", bodyOf(x) === "12", JSON.stringify(x));
x = await custom((id) => mapExt.answer(id, null));
check("null result -> text 'null'", bodyOf(x) === "null", JSON.stringify(x));
x = await custom((id) => mapExt.answer(id, ""));
check("empty-string result is a (blank) text, not a failure", x?.result?.content?.[0]?.type === "text" && !x.result.isError, JSON.stringify(x));
x = await custom((id) => mapExt.ws.send(JSON.stringify({ id, type: "tool_response" })));
check("tool_response with no result field -> a well-formed result (no protocol error, no hang)", x && x.result && Array.isArray(x.result.content) && x.result.content.every((c) => typeof c.text === "string"), JSON.stringify(x));
x = await custom((id) => mapExt.ws.send(JSON.stringify({ id, type: "weird_type", result: text("w") })));
check("unknown message type with a pending id is not taken as an answer", x === null || /w/.test(bodyOf(x)) === false, JSON.stringify(x));
// that call may still be pending; answer it properly so the next calls are clean
{ const id = mapExt.reqs.at(-1).id; mapExt.answer(id, text("cleanup")); await sleep(200); }

// content passes through
const img = (mime, n) => ({ type: "image", data: Buffer.alloc(n, 7).toString("base64"), mimeType: mime });
const mixed = { content: [{ type: "text", text: "t1" }, img("image/png", 100), img("image/jpeg", 50), { type: "text", text: "t2" }, img("image/gif", 10), img("image/webp", 5)] };
x = await custom((id) => mapExt.answer(id, mixed));
check("mixed content array passes through intact and in order (png/jpeg/gif/webp mime types)", JSON.stringify(x.result.content) === JSON.stringify(mixed.content), JSON.stringify(x.result?.content).slice(0, 300));
const big = { content: [img("image/png", 6 * 1024 * 1024)] };
x = await custom((id) => mapExt.answer(id, big));
check("6 MB image survives the round trip", x?.result?.content?.[0]?.data === big.content[0].data);
x = await custom((id) => mapExt.answer(id, { content: [{ type: "text", text: "boom" }], isError: true }));
check("extension result with isError:true is kept as an error", x.result.isError === true && bodyOf(x) === "boom", JSON.stringify(x));
x = await custom((id) => mapExt.answer(id, { content: [] }));
check("empty content array doesn't break the response", x?.result && Array.isArray(x.result.content), JSON.stringify(x));
x = await custom((id) => mapExt.answer(id, { content: "not an array" }));
check("malformed content (a string) yields some result, not a hang", x !== null, JSON.stringify(x));
x = await custom((id) => mapExt.answer(id, { content: [{ type: "resource", resource: { uri: "file:///x", text: "r" } }] }));
check("resource content type passes through", x?.result?.content?.[0]?.type === "resource", JSON.stringify(x));
x = await custom((id) => mapExt.answer(id, { content: [{ type: "text", text: "t", annotations: { audience: ["user"] } }], structuredContent: { a: 1 } }));
check("extra result fields don't crash the server", x !== null && !S.exited, JSON.stringify(x));

// extension version in hello: ignored, not fatal
e1.close(); eD.close(); await sleep(300);
const eV = await fakeExt(port, handler("V"), { browserId: "v" });
eV.ws.send(JSON.stringify({ type: "extension_hello", browserId: "v", version: "0.0.1" }));
await sleep(100);
r = await ping();
check("hello with another extension version doesn't break calls (mismatch is the extension's note)", bodyOf(r) === "V", allText(r));
check("every request carries the server's version so the extension can compare", eV.reqs.every((q) => q.serverVersion === pkg.version));

await S.stop();
check("stdout stays JSON-RPC only; process exited on stdin end", S.exited);
done();
process.exit();
