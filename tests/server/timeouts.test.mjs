// Timeouts, late answers, concurrency (ids never crossed). (Waits out the 60 s timeout.)
import { check, done, sleep } from "../lib/common.mjs";
import { makeHome, startServer, fakeExt, text, failed, bodyOf, allText, testPort } from "../lib/server.mjs";
const port = testPort(0);
const S = await startServer(makeHome(port));
let mode = "echo";
const ext = await fakeExt(port, (m, e) => {
  if (mode === "silent") return;
  const tag = m.args?.query ?? m.args?.key ?? "";
  const delay = Math.floor(Math.random() * 120);
  setTimeout(() => e.answer(m.id, text(`${m.tool}:${tag}:${m.id}`)), delay);
});

// ---- concurrency: 60 interleaved calls, answers in random order
const N = 60;
const calls = Array.from({ length: N }, (_, i) => S.start(i % 2 ? "find" : "set_config", i % 2 ? { query: `q${i}`, tabId: 1 } : { key: `k${i}`, value: i }));
const res = await Promise.all(calls.map((c) => c.wait(20000)));
let crossed = 0, missing = 0;
res.forEach((r, i) => {
  if (!r) return missing++;
  const t = bodyOf(r);
  const want = i % 2 ? `find:q${i}:` : `set_config:k${i}:`;
  if (!t.startsWith(want)) crossed++;
});
check(`${N} concurrent calls all answered`, missing === 0, missing);
check("no answer crossed to another call", crossed === 0, crossed);
const ids = ext.reqs.map((m) => m.id);
check("request ids unique across the calls", new Set(ids).size === ids.length);
check("answers echo the id of their own request", res.every((r, i) => !r || bodyOf(r).endsWith(ext.reqs.find((m) => (i % 2 ? m.args?.query === `q${i}` : m.args?.key === `k${i}`))?.id)));
// answers delivered in reverse order
mode = "hold";
const held = [];
ext.ws.removeAllListeners("message");
const queue = [];
ext.ws.on("message", (d) => { const m = JSON.parse(d); if (m.type === "tool_request") queue.push(m); });
const hs = Array.from({ length: 10 }, (_, i) => S.start("find", { query: `r${i}`, tabId: 1 }));
await sleep(500);
check("10 held requests all reached the extension", queue.length === 10, queue.length);
for (const m of [...queue].reverse()) ext.answer(m.id, text(`ans:${m.args.query}`));
const hr = await Promise.all(hs.map((h) => h.wait(5000)));
check("answers in reverse order still reach the right callers", hr.every((r, i) => bodyOf(r) === `ans:r${i}`), hr.map(bodyOf).join());
// an answer for a different call's id can't satisfy another
queue.length = 0;
const p1 = S.start("find", { query: "one", tabId: 1 });
const p2 = S.start("find", { query: "two", tabId: 1 });
await sleep(300);
ext.answer(queue[1].id, text("for-two"));
const r2 = await p2.wait(3000);
const r1early = await p1.wait(300);
check("answering only the 2nd leaves the 1st pending", bodyOf(r2) === "for-two" && r1early === null);
ext.answer(queue[0].id, text("for-one"));
check("1st answered afterwards correctly", bodyOf(await p1.wait(3000)) === "for-one");

// ---- javascript_tool timeout argument: forwarded, server's own deadline unchanged
queue.length = 0;
const jt = S.start("javascript_tool", { action: "javascript_exec", text: "1", tabId: 1, timeout: 3 });
await sleep(300);
check("javascript_tool timeout arg forwarded; timeLeft is still the 60 s server budget", queue[0]?.args?.timeout === 3 && queue[0]?.timeLeft === 60000, JSON.stringify(queue[0]));
ext.answer(queue[0].id, text("jt"));
await jt.wait(2000);
const jt2 = S.start("javascript_tool", { action: "javascript_exec", text: "1", tabId: 1 });
await sleep(300);
check("javascript_tool without timeout: no timeout key sent", !("timeout" in queue[1].args), JSON.stringify(queue[1].args));
ext.answer(queue[1].id, text("jt2")); await jt2.wait(2000);

{
  // ---- the default timeout: extension never answers
  queue.length = 0;
  const t0 = Date.now();
  const slow = S.start("find", { query: "never", tabId: 1 });
  await sleep(300);
  const slowId = queue[0].id;
  const sr = await slow.wait(70000);
  const dt = (Date.now() - t0) / 1000;
  check("unanswered call ends by timeout at ~60 s", sr && dt > 58 && dt < 64, `${dt}s`);
  check("timeout is an isError result with the 'timed out after 60s' + unknown-outcome text", sr?.result?.isError && /^Error: Tool request timed out after 60s\. It may or may not have been done/.test(bodyOf(sr)), bodyOf(sr));
  // a late answer
  ext.answer(slowId, text("LATE"));
  await sleep(300);
  const fresh = S.start("find", { query: "fresh", tabId: 1 });
  await sleep(300);
  const fid = queue.at(-1).id;
  check("the next call has a new id", fid !== slowId);
  ext.answer(fid, text("fresh-ans"));
  check("late answer after the timeout is ignored; next call gets its own answer", bodyOf(await fresh.wait(3000)) === "fresh-ans");
  check("server still alive after the timeout", !S.exited);
}
// ---- no extension: immediate
ext.close(); await sleep(300);
const t1 = Date.now();
const ne = await S.call("find", { query: "x", tabId: 1 });
check("no extension: immediate 'not connected' error (<1 s)", failed(ne) && Date.now() - t1 < 1000 && /not connected/.test(allText(ne)), allText(ne));
await S.stop();
done();
process.exit();
