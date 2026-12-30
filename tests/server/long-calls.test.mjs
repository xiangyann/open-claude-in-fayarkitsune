// Calls that may take longer than the usual 60 s (wait_for,
// request_user_action, playing a profile): the time each gets, the progress
// notifications while one runs, in a batch and from a second session too.
// (Takes 65 s: one call really runs past 60 s.)
import { check, done, same, show } from "../lib/common.mjs";
import { bodyOf, fakeExt, makeHome, startServer, testPort, text } from "../lib/server.mjs";

const port = testPort(0);
const primary = await startServer(makeHome(port));
const later = new Map(); // tool -> ms before the browser answers
const ext = await fakeExt(port, (m, e) => setTimeout(() => e.answer(m.id, text(`done ${m.tool}`)), later.get(m.tool) ?? 0));

// The time a call gets, as the browser is told.
for (const [what, name, args, want] of [
  ["wait_for: 120 s, and 15 s to answer", "wait_for", { text: "x" }, 135000],
  ["wait_for 25 s: the usual 60 s", "wait_for", { text: "x", timeout: 25 }, 60000],
  ["wait_for 300 s", "wait_for", { text: "x", timeout: 300 }, 315000],
  ["wait_for: at most 600 s", "wait_for", { text: "x", timeout: 1e9 }, 615000],
  ["wait_for with a timeout below 0: the default", "wait_for", { text: "x", timeout: -5 }, 135000],
  ["request_user_action: 300 s", "request_user_action", { message: "m" }, 315000],
  ["playing a profile: 5 min", "record_profile", { action: "play", name: "n" }, 300000],
  ["listing the profiles: 60 s", "record_profile", { action: "list" }, 60000],
  ["another tool: 60 s", "get_page_text", {}, 60000],
]) {
  await primary.call(name, { tabId: 1, ...args });
  check(`time: ${what}`, ext.reqs.at(-1).timeLeft === want, ext.reqs.at(-1).timeLeft);
}

const progress = (token) => primary.msgs.filter((m) => m.method === "notifications/progress" && m.params?.progressToken === token).map((m) => m.params);
later.set("wait_for", 21500);
later.set("request_user_action", 65000);
const a = primary.start("wait_for", { tabId: 1, text: "x" }, { progressToken: "a" });
const quiet = primary.start("wait_for", { tabId: 1, text: "y" });
const batch = primary.start("browser_batch", { actions: [{ name: "computer", input: { tabId: 1, action: "left_click", coordinate: [1, 1] } }, { name: "wait_for", input: { tabId: 1, text: "z" } }] }, { progressToken: "batch" });
const long = primary.start("request_user_action", { tabId: 1, message: "Solve it" }, { progressToken: "long" });

const ra = await a.wait(40000);
const pa = progress("a");
check("progress: every 10 s while a call waits (2 in 21 s)", bodyOf(ra) === "done wait_for" && pa.length === 2, show(pa));
check("progress: rising, below the total, saying how long so far", pa[0]?.progress < pa[1]?.progress && pa[1]?.progress < (pa[1]?.total ?? 100) && /Still waiting \(10 s\)/.test(pa[0]?.message), show(pa));
await quiet.wait(10000);
check("progress: none for a call that didn't ask for it", primary.msgs.filter((m) => m.method === "notifications/progress").every((m) => ["a", "batch", "long"].includes(m.params?.progressToken)));
const rb = await batch.wait(15000);
const pb = progress("batch");
check("batch: the wait inside reports between its place and the next", pb.some((p) => p.total === 2 && p.progress > 1 && p.progress < 2 && /Still waiting/.test(p.message || "")), show(pb));
check("batch: ends with both answers", /done computer/.test(bodyOf(rb)) && /done wait_for/.test(bodyOf(rb)), bodyOf(rb));

later.set("wait_for", 0);
const client = await startServer(makeHome(port));
const rc = await client.call("wait_for", { tabId: 1, text: "c", timeout: 200 });
check("a second session's long call keeps its time through the first", bodyOf(rc) === "done wait_for" && ext.reqs.findLast((m) => m.args?.text === "c")?.timeLeft === 215000, show(rc));

const rl = await long.wait(60000);
check("a call past 60 s is answered, not timed out", bodyOf(rl) === "done request_user_action", show(rl));
check("... with progress all along (6 in 65 s)", progress("long").length === 6 && same(progress("long").map((p) => p.progress), progress("long").map((p) => p.progress).sort((x, y) => x - y)), show(progress("long")));

ext.close();
await client.stop();
await primary.stop();
done();
process.exit();
