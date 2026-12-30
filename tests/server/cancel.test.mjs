// notifications/cancelled, on the primary and through a client server.
import { check, done, sleep } from "../lib/common.mjs";
import { makeHome, startServer, fakeExt, text, failed, bodyOf, allText, testPort } from "../lib/server.mjs";
const port = testPort(0);
const A = await startServer(makeHome(port));
let silent = true;
const ext = await fakeExt(port, (m, e) => { if (!silent) e.answer(m.id, text("ans:" + (m.args?.query ?? ""))); }, { browserId: "x" });
const wait = async (f, ms = 3000) => { const end = Date.now() + ms; while (Date.now() < end) { if (f()) return true; await sleep(25); } return false; };

// 1. cancel in flight on the primary
let c = A.start("find", { query: "c1", tabId: 1 });
await wait(() => ext.reqs.length >= 1);
const id1 = ext.reqs.at(-1).id;
A.cancel(c.id, "user pressed stop");
check("extension gets tool_cancel with the request's id", await wait(() => ext.cancels.some((x) => x.id === id1)), JSON.stringify(ext.cancels));
check("tool_cancel has the expected shape {type,id} only", JSON.stringify(ext.cancels.at(-1)) === JSON.stringify({ type: "tool_cancel", id: id1 }), JSON.stringify(ext.cancels.at(-1)));
const rr = await c.wait(1000);
check("cancelled call gets no JSON-RPC response (SDK convention) and doesn't hang the server", rr === null, JSON.stringify(rr));
ext.answer(id1, text("late after cancel"));
await sleep(200);
check("a late answer for a cancelled call is dropped silently", !A.exited && !/late after cancel/.test(A.out));
// the server is still fine
silent = false;
let r = await A.call("find", { query: "after", tabId: 1 });
check("next call after a cancel works", bodyOf(r) === "ans:after", allText(r));
silent = true;

// 2. cancel of an already answered call: nothing sent
const before = ext.cancels.length;
silent = false;
c = A.start("find", { query: "done", tabId: 1 });
await c.wait();
A.cancel(c.id);
await sleep(300);
check("cancelling a finished call sends no tool_cancel", ext.cancels.length === before);
silent = true;
// 3. cancel for an unknown / weird request id
for (const requestId of [99999, "abc", null, -1, 0, { a: 1 }]) A.send({ method: "notifications/cancelled", params: { requestId } });
A.send({ method: "notifications/cancelled", params: {} });
A.send({ method: "notifications/cancelled" });
await sleep(300);
check("cancel for unknown/garbled ids: no tool_cancel, server alive", ext.cancels.length === before && !A.exited);
// 4. cancel twice
c = A.start("find", { query: "c4", tabId: 1 });
await wait(() => ext.reqs.at(-1).args.query === "c4");
const id4 = ext.reqs.at(-1).id;
const n4 = ext.cancels.length;
A.cancel(c.id); A.cancel(c.id);
await sleep(400);
check("double cancel sends one tool_cancel", ext.cancels.length === n4 + 1 && ext.cancels.at(-1).id === id4, JSON.stringify(ext.cancels.slice(n4)));
// 5. cancel two of three concurrent calls
const cs = ["a", "b", "c"].map((q) => A.start("find", { query: q, tabId: 1 }));
await wait(() => ext.reqs.at(-1).args.query === "c");
const ids = ext.reqs.slice(-3).map((m) => m.id);
const n5 = ext.cancels.length;
A.cancel(cs[0].id); A.cancel(cs[2].id);
await sleep(400);
const cancelled = ext.cancels.slice(n5).map((x) => x.id).sort();
check("only the two cancelled calls are cancelled in the extension", JSON.stringify(cancelled) === JSON.stringify([ids[0], ids[2]].sort()), JSON.stringify(cancelled));
ext.answer(ids[1], text("keep-b"));
check("the call that wasn't cancelled still gets its answer", bodyOf(await cs[1].wait(3000)) === "keep-b");
// 6. cancel inside browser_batch: the second call is never sent
const n6 = ext.reqs.length;
const b = A.start("browser_batch", { actions: [{ name: "find", input: { query: "b1", tabId: 1 } }, { name: "find", input: { query: "b2", tabId: 1 } }] });
await wait(() => ext.reqs.length === n6 + 1);
A.cancel(b.id);
await sleep(500);
check("cancelled batch: first call cancelled in the extension, second never sent", ext.reqs.length === n6 + 1 && ext.cancels.some((x) => x.id === ext.reqs[n6].id), `${ext.reqs.length - n6} sent`);
// 7. cancelled while the extension is away -> delivered on reconnect
const c7 = A.start("find", { query: "c7", tabId: 1 });
await wait(() => ext.reqs.at(-1).args.query === "c7");
const id7 = ext.reqs.at(-1).id;
ext.close();
await sleep(500);
A.cancel(c7.id);
await sleep(300);
const ext2 = await fakeExt(port, () => {}, { browserId: "x" });
check("a cancel made while the browser was disconnected is delivered when it returns", await wait(() => ext2.cancels.some((x) => x.id === id7), 2000), JSON.stringify(ext2.cancels));
check("…and the cancelled call isn't resent to the returning extension", await (async () => { await sleep(5800); return !ext2.reqs.some((m) => m.id === id7); })());

// 8. through a client server
const B = await startServer(makeHome(port));
check("B is a client", /Connected to primary/.test(B.err));
const cb = B.start("find", { query: "cl", tabId: 1 });
await wait(() => ext2.reqs.some((m) => m.args?.query === "cl"));
const fid = ext2.reqs.find((m) => m.args?.query === "cl").id;
check("client's request arrives with a prefixed id c<hex>-<n>_<n>", /^c[0-9a-f]{8}-\d+_[0-9a-f]{8}-\d+$/.test(fid), fid);
B.cancel(cb.id);
check("cancel from a client reaches the extension with the prefixed id", await wait(() => ext2.cancels.some((x) => x.id === fid)), JSON.stringify(ext2.cancels));
ext2.answer(fid, text("late"));
await sleep(200);
check("client: no response for the cancelled call, client alive", !B.exited && (await cb.wait(300)) === null);
// client quits with a call running: primary cancels it in the extension
const cb2 = B.start("find", { query: "cl2", tabId: 1 });
await wait(() => ext2.reqs.some((m) => m.args?.query === "cl2"));
const fid2 = ext2.reqs.find((m) => m.args?.query === "cl2").id;
await B.stop();
check("client quitting cancels its running call in the extension", await wait(() => ext2.cancels.some((x) => x.id === fid2), 2000), JSON.stringify(ext2.cancels));
// 9. primary quits with a running call: extension is told to cancel it
const cp = A.start("find", { query: "last", tabId: 1 });
await wait(() => ext2.reqs.some((m) => m.args?.query === "last"));
const lid = ext2.reqs.find((m) => m.args?.query === "last").id;
await A.stop();
check("primary shutting down sends tool_cancel for its running call before it exits", await wait(() => ext2.cancels.some((x) => x.id === lid), 1500), JSON.stringify(ext2.cancels.slice(-3)));
check("primary exits", A.exited);
done();
process.exit();
