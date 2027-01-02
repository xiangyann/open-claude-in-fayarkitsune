// The headless Firefox is closed when nobody uses it: never while a run is
// still going on in it.
import path from "node:path";
import { pathToFileURL } from "node:url";
import { check, done, HOST_DIR, sleep } from "../lib/common.mjs";
import { between, context, run, server, take } from "../lib/extension.mjs";

const { headlessWith } = await import(pathToFileURL(path.join(HOST_DIR, "headless.js")));
const ends = [];
const ctx = context({
  headless: {}, headlessEnded: "", headlessIdleTimer: null, idle: 0,
  headlessUsed() { ctx.idle++; },
  inHeadless: { run: (browser, task) => task() },
  runBatch: () => new Promise((resolve) => ends.push(resolve)),
});
run(ctx, take(server, "async function runHeadless("));
const start = () => ctx.runHeadless({ actions: [{}] });
const long = start();
const short = start();
ends[1]();
await short;
check("one run ends while another goes on: not counted as unused", ctx.idle === 0);
ends[0]();
await long;
check("the last one ends: the time it's unused starts", ctx.idle === 1);

// Quitting while one is closing already: it's waited for.
{
  const log = [];
  let gone;
  const ctx = context({
    extensionConn: null, primarySocket: null, clientSockets: new Map(), pendingRequests: new Map(), mode: "client", headless: null,
    headlessClosed: () => new Promise((resolve) => (gone = resolve)),
    process: { exit: () => log.push("exit") },
  });
  run(ctx, take(server, "function finishShutdown("));
  ctx.finishShutdown();
  await sleep(20);
  check("quitting waits for a headless Firefox that's closing", log.length === 0);
  gone();
  await sleep(20);
  check("... and ends after it", log.join() === "exit");
}

// A Firefox left by a server that's gone is found by its own profile only.
{
  const list = [
    "  101 /Applications/Firefox.app/Contents/MacOS/firefox --headless --no-remote --wait-for-browser --profile /Users/a b/h/profile --remote-debugging-port 0 about:blank",
    "  102 /Applications/Firefox.app/Contents/MacOS/firefox --no-remote --wait-for-browser --profile /Users/a b/h/profile",
    "  103 /Applications/Firefox.app/Contents/MacOS/firefox --headless --no-remote --profile /Users/a b/h/profile2 --remote-debugging-port 0",
    "  104 grep --profile /Users/a b/h/profile", "",
  ].join("\n");
  check("only the headless Firefox with that profile", headlessWith("/Users/a b/h/profile", list).join() === "101");
}

// Quitting, a session that still waits for its headless Firefox to close
// mustn't take the port over.
{
  const closing = between(server, 'primarySocket.on("close", () => {', "\n  }\n");
  for (const [when, before, after] of [["already quitting", true, true], ["quitting before its turn", false, true], ["not quitting", false, false]]) {
    const timers = [];
    let listened = 0;
    let onClose = null;
    const ctx = context({
      shuttingDown: before, ackTimer: null, unanswered: false, acked: true, TCP_PORT: 1, UNKNOWN_OUTCOME: "", pendingRequests: new Map(),
      primarySocket: { on: (name, listener) => (onClose = listener) },
      clearTimeout() {}, setTimeout: (task) => timers.push(task), process: { stderr: { write() {} } },
      async listenAsPrimary() { listened++; return "listening"; }, connect() { listened++; },
    });
    run(ctx, closing);
    onClose();
    ctx.shuttingDown = after;
    for (const task of timers) await task();
    check(`the connection to the primary closes, ${when}: ${after ? "the port is left alone" : "takes over"}`, listened === (after ? 0 : 1), listened);
  }
}
done();
