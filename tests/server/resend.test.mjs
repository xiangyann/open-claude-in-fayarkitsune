// Resends after a browser disconnect, cancel while disconnected, and the 60 s timeout.
// (Slow: the scenarios wait 5-60 s; they run at the same time.)
import { check, done, sleep, VERSION } from "../lib/common.mjs";
import { makeHome, startServer, fakeExt, text, failed, allText, bodyOf, testPort } from "../lib/server.mjs";

const setup = async (port, { withClient = false, browserId = "b", hello = true } = {}) => {
  const A = await startServer(makeHome(port));
  const seen = [];
  const ext = await fakeExt(port, (m) => seen.push(m), { browserId, hello });
  const B = withClient ? await startServer(makeHome(port)) : null;
  return { A, B, ext, seen };
};
const waitFor = async (f, ms = 12000) => { const end = Date.now() + ms; while (Date.now() < end) { const v = f(); if (v) return v; await sleep(50); } return null; };

// a) same browser reconnects: resent once with the same id, answered
async function a() {
  const port = testPort(0);
  const { A, ext, seen } = await setup(port);
  const call = A.start("get_page_text", { tabId: 1 });
  await waitFor(() => seen.length);
  const first = seen[0];
  const t0 = Date.now();
  ext.close();
  await sleep(800);
  const reseen = [];
  const ext2 = await fakeExt(port, (m, e) => { reseen.push(m); e.answer(m.id, text("answered after resend")); }, { browserId: "b" });
  const r = await call.wait(12000);
  const dt = Date.now() - t0;
  check("a) resent after ~5 s to the same browser, same id, resent:true, answered", !failed(r) && bodyOf(r) === "answered after resend" && reseen.length === 1 && reseen[0].id === first.id && reseen[0].resent === true && reseen[0].tool === "get_page_text" && JSON.stringify(reseen[0].args) === JSON.stringify(first.args) && dt >= 4500 && dt < 8000, `${allText(r)} dt=${dt} ${JSON.stringify(reseen)}`);
  check("a) timeLeft shrinks (about 55 s)", reseen[0]?.timeLeft < 56500 && reseen[0].timeLeft > 50000, `${reseen[0]?.timeLeft}`);
  check("a) original request had resent unset and timeLeft 60000", first.resent === undefined && first.timeLeft === 60000);
  ext2.close(); await A.stop();
}
// b) different browser / no hello / not back
async function b() {
  const port = testPort(1);
  const { A, ext, seen } = await setup(port);
  const call = A.start("get_page_text", { tabId: 1 });
  await waitFor(() => seen.length);
  ext.close();
  await sleep(500);
  const re = [];
  const other = await fakeExt(port, (m) => re.push(m), { browserId: "other" });
  const r = await call.wait(12000);
  check("b) a different browserId: error 'Browser extension disconnected' with the unknown-outcome advice, no resend", failed(r) && /Browser extension disconnected/.test(allText(r)) && /check whether/i.test(allText(r)) && re.length === 0, `${allText(r)} re=${re.length}`);
  other.close(); await A.stop();
}
async function c() {
  const port = testPort(2);
  const { A, ext, seen } = await setup(port, { hello: false });
  const call = A.start("get_page_text", { tabId: 1 });
  await waitFor(() => seen.length);
  ext.close();
  await sleep(500);
  const re = [];
  const ext2 = await fakeExt(port, (m) => re.push(m), { browserId: "b" });
  const r = await call.wait(12000);
  check("c) a first connection that never said extension_hello isn't resent to", failed(r) && /Browser extension disconnected/.test(allText(r)) && re.length === 0, allText(r));
  ext2.close(); await A.stop();
}
async function d() {
  const port = testPort(3);
  const { A, ext, seen } = await setup(port);
  const call = A.start("get_page_text", { tabId: 1 });
  await waitFor(() => seen.length);
  const t0 = Date.now();
  ext.close();
  const r = await call.wait(12000);
  const dt = Date.now() - t0;
  check("d) never back: error after ~5 s", failed(r) && /Browser extension disconnected/.test(allText(r)) && dt >= 4500 && dt < 8000, `${allText(r)} ${dt}`);
  const r2 = await A.call("get_page_text", { tabId: 1 });
  check("d) the next call says it's not connected", failed(r2) && /not connected/.test(allText(r2)));
  await A.stop();
}
// e) at most 3 resends
async function e() {
  const port = testPort(4);
  const { A, ext, seen } = await setup(port);
  const call = A.start("get_page_text", { tabId: 1 });
  await waitFor(() => seen.length);
  let cur = ext; const resends = [];
  let outcome = null;
  call.wait(40000).then((r) => (outcome = r));
  for (let round = 0; round < 5 && !outcome; round++) {
    cur.close();
    await sleep(500);
    cur = await fakeExt(port, (m) => resends.push(m), { browserId: "b" });
    const n = resends.length;
    await waitFor(() => outcome || resends.length > n, 8000);
  }
  const r = outcome || (await call.wait(8000));
  check("e) resent at most 3 times, then the 4th drop is an error", failed(r) && /Browser extension disconnected/.test(allText(r)) && resends.length === 3 && resends.every((m, i) => m.resent && m.id === seen[0].id), `${allText(r)} resends=${resends.length}`);
  cur.close(); await A.stop();
}
// f) forwarded client call resent; and a different browser gives the client an error
async function f() {
  const port = testPort(5);
  const { A, B, ext, seen } = await setup(port, { withClient: true });
  const call = B.start("get_page_text", { tabId: 1 });
  await waitFor(() => seen.length);
  const first = seen[0];
  ext.close();
  await sleep(700);
  const re = [];
  const ext2 = await fakeExt(port, (m, e) => { re.push(m); e.answer(m.id, text("client answer after resend")); }, { browserId: "b" });
  const r = await call.wait(12000);
  check("f) a client's call is resent with its prefixed id and the answer reaches the client", !failed(r) && bodyOf(r) === "client answer after resend" && re.length === 1 && re[0].id === first.id && re[0].resent === true && re[0].serverVersion === VERSION, `${allText(r)} ${JSON.stringify(re)}`);
  // different browser
  const seen2 = [];
  ext2.ws.removeAllListeners("message");
  ext2.ws.on("message", (d) => { const m = JSON.parse(d); if (m.type === "tool_request") seen2.push(m); });
  const call2 = B.start("get_page_text", { tabId: 2 });
  await waitFor(() => seen2.length);
  ext2.close();
  await sleep(300);
  const other = await fakeExt(port, () => {}, { browserId: "different" });
  const r2 = await call2.wait(12000);
  check("f) client call, other browser reconnects: the client gets 'Browser extension disconnected'", failed(r2) && /Browser extension disconnected/.test(allText(r2)), allText(r2));
  other.close(); await B.stop(); await A.stop();
}
// g) cancel while the browser is away: delivered on reconnect, call not resent
async function g() {
  const port = testPort(6);
  const { A, ext, seen } = await setup(port);
  const call = A.start("get_page_text", { tabId: 1 });
  await waitFor(() => seen.length);
  ext.close();
  await sleep(500);
  A.cancel(call.id);
  await sleep(400);
  const re = [];
  const ext2 = await fakeExt(port, (m) => re.push(m), { browserId: "b" });
  await sleep(500);
  check("g) a cancel made while the browser was away is delivered when it returns", ext2.cancels.some((c) => c.id === seen[0].id), JSON.stringify(ext2.cancels));
  await sleep(5500);
  check("g) the cancelled call is not resent", re.length === 0, JSON.stringify(re));
  ext2.close(); await A.stop();
}
// h) the extension answers the old id on the new connection before the resend
async function h() {
  const port = testPort(7);
  const { A, ext, seen } = await setup(port);
  const call = A.start("get_page_text", { tabId: 1 });
  await waitFor(() => seen.length);
  ext.close();
  await sleep(500);
  const re = [];
  const ext2 = await fakeExt(port, (m) => re.push(m), { browserId: "b" });
  ext2.answer(seen[0].id, text("finished meanwhile"));
  const r = await call.wait(5000);
  check("h) the extension answering the original id on the new connection completes the call", !failed(r) && bodyOf(r) === "finished meanwhile", allText(r));
  await sleep(5500);
  check("h) and the call is not resent afterwards", re.length === 0, JSON.stringify(re));
  ext2.close(); await A.stop();
}
// j) a call made after the reconnect: the old connection's drop doesn't resend it
async function j() {
  const port = testPort(9);
  const { A, ext, seen } = await setup(port);
  ext.close();
  await sleep(300);
  const re = [];
  const ext2 = await fakeExt(port, (m, e) => { re.push(m); }, { browserId: "b" });
  const call = A.start("get_page_text", { tabId: 1 }); // goes out on the new connection
  await waitFor(() => re.length);
  await sleep(5500); // the old connection's 5 s timer fires
  check("j) a request sent after the reconnect is not sent a second time by the old drop", re.length === 1, JSON.stringify(re.map((m) => [m.id, m.resent])));
  ext2.answer(re[0].id, text("ok"));
  check("j) ... and it completes", !failed(await call.wait(3000)));
  ext2.close(); await A.stop();
}
// k) 60 s timeout
async function timeoutReal() {
  const port = testPort(14);
  const { A, B, ext, seen } = await setup(port, { withClient: true });
  const t0 = Date.now();
  const call = A.start("get_page_text", { tabId: 1 });
  const callB = B.start("get_page_text", { tabId: 2 });
  const r = await call.wait(70000);
  const dt = Date.now() - t0;
  check("k) no answer: the call fails after 60 s with the unknown-outcome advice", failed(r) && /timed out after 60s/.test(allText(r)) && /check whether/i.test(allText(r)) && dt >= 59000 && dt < 65000, `${allText(r)} ${dt}`);
  const rb = await callB.wait(70000);
  check("k) a client's call without answer also fails at about 60 s", failed(rb) && /timed out after 60s/.test(allText(rb)), allText(rb));
  ext.answer(seen[0].id, text("very late"));
  await sleep(200);
  check("k) a late answer afterwards is ignored; server still works", !!(await A.rpc("tools/list", {}))?.result);
  ext.close(); await B.stop(); await A.stop();
}
await Promise.all([a(), b(), c(), d(), e(), f(), g(), h(), j(), timeoutReal()]);
done();
process.exit();
