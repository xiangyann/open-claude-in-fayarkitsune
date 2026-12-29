// The extension's connection to the server: its hello, trying again (less and
// less often), and calls whose server went away.
import { check, done, eq, show } from "../lib/common.mjs";
import { FakeWebSocket, loadWithTabs } from "../lib/background.mjs";

const w = await loadWithTabs({ own: [11] });
const sockets = () => FakeWebSocket.all;
const latest = () => sockets().at(-1);
const open = (ws) => { ws.readyState = 1; ws.onopen(); };
const close = (ws) => { ws.readyState = 3; ws.onclose(); };
const say = (ws, msg) => ws.onmessage({ data: typeof msg === "string" ? msg : JSON.stringify(msg) });

// ---------- hello ----------
eq("connects at startup, to this computer only", sockets().map((s) => s.url), ["ws://127.0.0.1:18765"]);
open(latest());
await w.settle();
const hello = latest().sent[0];
check("says which browser this is, and its version", hello?.type === "extension_hello" && hello.version === w.bg.EXTENSION_VERSION && typeof hello.browserId === "string" && hello.browserId.length > 10, show(hello));
check("the browser's id is kept", w.local.data.browserId === hello.browserId);
check("no version said yet: no warning", w.bg.versionMismatch() === null);
await w.settle(2100);
check("... none within 2 s: an older server", /older than 2\.0\.0/.test(w.bg.versionMismatch()), w.bg.versionMismatch());
say(latest(), "not json");
say(latest(), { type: "server_hello", version: w.bg.EXTENSION_VERSION });
check("the same version (a broken message before it doesn't matter)", w.bg.versionMismatch() === null);

// ---------- trying again ----------
close(latest());
check("closed: not connected, and says nothing about versions", w.bg.serverSocket === null && w.bg.versionMismatch() === null);
const gaps = [];
for (let i = 0; i < 6; i++) {
  const before = sockets().length;
  let waited = 0;
  while (sockets().length === before && waited < 30000) { await w.settle(500); waited += 500; }
  gaps.push(waited / 1000);
  close(latest()); // refused
}
eq("refused each time: tries after 1, 2, 4, 8, then every 10 s", gaps, [1, 2, 4, 8, 10, 10]);
await w.settle(10000);
open(latest());
say(latest(), { type: "server_hello", version: w.bg.EXTENSION_VERSION });
close(latest());
const count = sockets().length;
await w.settle(1000);
eq("after a good connection, soon again", sockets().length, count + 1);

// ---------- calls whose server went away ----------
open(latest());
say(latest(), { type: "server_hello", version: w.bg.EXTENSION_VERSION });
const seen = {};
w.tool("wait_here", async (args, control, request) => { seen[args.name] = request; await new Promise((resolve) => { seen[`${args.name}End`] = resolve; }); return { content: [{ type: "text", text: "finished" }] }; });
const ask = (id, name, resent = false) => say(latest(), { type: "tool_request", id, tool: "wait_here", args: { name }, serverVersion: w.bg.EXTENSION_VERSION, resent, timeLeft: 60000 });
ask("a", "a");
ask("b", "b");
await w.settle();
check("two calls run", seen.a && seen.b && !seen.a.cancelled);
close(latest());
await w.settle(1000);
open(latest());
say(latest(), { type: "server_hello", version: w.bg.EXTENSION_VERSION });
ask("a", "a", true); // sent again: this one is still wanted
await w.settle(30000);
check("the one sent again goes on", !seen.a.cancelled);
check("the one nobody asks for anymore is stopped", seen.b.cancelled);
const before = seen.a;
seen.aEnd();
await w.settle();
check("... and its answer comes once, on the new connection, without running it twice", seen.a === before && w.bg.serverSocket.sent.filter((m) => m.id === "a").length === 1 && w.bg.serverSocket.sent.find((m) => m.id === "a").result.content[0].text === "finished", show(w.bg.serverSocket.sent));
done();
