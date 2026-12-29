// Network monitoring (the webRequest listeners) and read_network_requests;
// read_console_messages over the page hooks.
import { check, same, show, done } from "../lib/common.mjs";
import { loadWithTabs } from "../lib/background.mjs";

const w = await loadWithTabs({ own: [1], shared: [3], other: [9] });
const B = w.bg;
const wr = w.ctx.chrome.webRequest;
const textOf = (r) => r?.content?.[0]?.text;
let rid = 0;
const req = (tabId, url, extra = {}) => {
  const d = { tabId, url, method: "GET", type: "xmlhttprequest", requestId: String(++rid), ...extra };
  wr.onBeforeRequest.emit(d);
  return d;
};
const list = (tabId) => (B.networkRequests.get(tabId) || []).map((r) => r.url);
const readNet = (args) => B.toolHandlers.read_network_requests(args, {});

// ---------------------------------------------------------------- the listeners
{
  req(9, "https://other.example/a");
  check("listener: a tab Claude can't use isn't recorded", !B.networkRequests.has(9));
  req(-1, "https://bg.example/");
  check("listener: requests of no tab (tabId -1) aren't recorded", !B.networkRequests.has(-1));
  const page = req(1, "https://a.example/", { type: "main_frame" });
  req(1, "https://a.example/app.js", { type: "script" });
  const x = req(1, "https://api.example/x");
  check("listener: Claude's tab: recorded in order, pending", same(list(1), ["https://a.example/", "https://a.example/app.js", "https://api.example/x"]) && B.networkRequests.get(1)[2].status === 0);
  wr.onCompleted.emit({ tabId: 1, requestId: x.requestId, statusCode: 200, responseHeaders: [{ name: "Content-Type", value: "application/json; charset=utf-8" }] });
  const rx = B.networkRequests.get(1)[2];
  check("onCompleted: status and the mime type (without parameters)", rx.status === 200 && rx.mimeType === "application/json", show(rx));
  wr.onCompleted.emit({ tabId: 9, requestId: "nope", statusCode: 200 });
  check("onCompleted: a tab with nothing recorded stays unrecorded", !B.networkRequests.has(9));
  const y = req(1, "https://api.example/y");
  wr.onErrorOccurred.emit({ tabId: 1, requestId: y.requestId, error: "NS_ERROR_NET_RESET" });
  check("onErrorOccurred: status -1 and the error", B.networkRequests.get(1).at(-1).status === -1 && B.networkRequests.get(1).at(-1).error === "NS_ERROR_NET_RESET");
  // A redirect: the same request id, a new entry for the next hop.
  const r1 = req(1, "http://a.example/old", { type: "image" });
  wr.onBeforeRedirect.emit({ tabId: 1, requestId: r1.requestId, statusCode: 301 });
  wr.onBeforeRequest.emit({ ...r1, url: "https://a.example/new" });
  wr.onCompleted.emit({ tabId: 1, requestId: r1.requestId, statusCode: 200, responseHeaders: [] });
  const hops = B.networkRequests.get(1).filter((r) => r.requestId === r1.requestId);
  check("redirect: the first hop gets 301, the next hop 200", same(hops.map((h) => [h.url, h.status]), [["http://a.example/old", 301], ["https://a.example/new", 200]]), show(hops));
  // Same-site navigation keeps the list; another site's page starts it over.
  req(1, "https://a.example/page2", { type: "main_frame" });
  check("main_frame: same origin keeps earlier requests", list(1).length === 7, show(list(1)));
  const nav = req(1, "https://b.example/", { type: "main_frame" });
  check("main_frame: another origin starts the list over", same(list(1), ["https://b.example/"]), show(list(1)));
  // That navigation redirected to a third site: same request id, not started over.
  wr.onBeforeRedirect.emit({ tabId: 1, requestId: nav.requestId, statusCode: 302 });
  wr.onBeforeRequest.emit({ ...nav, url: "https://c.example/landing" });
  check("main_frame redirect (same request id) to another origin keeps the list", same(list(1), ["https://b.example/", "https://c.example/landing"]), show(list(1)));
  check("main_frame redirect: the page's origin is now the redirect's", B.pageOrigins.get(1).origin === "https://c.example");
  req(1, "https://c.example/next", { type: "main_frame" });
  check("main_frame: then a page of that origin keeps it", list(1).length === 3);
  req(1, "about:blank", { type: "main_frame" });
  check("main_frame: an unparsable/opaque url (about:blank) starts over too (origin 'null')", list(1).length === 1, show(list(1)));
  // The cap.
  for (let i = 0; i < 1005; i++) req(1, `https://b.example/r${i}`);
  const all = B.networkRequests.get(1);
  check("cap: 1000 kept, the oldest dropped", all.length === 1000 && all[0].url === "https://b.example/r5" && all.at(-1).url === "https://b.example/r1004", `${all.length} ${all[0].url}`);
  // A shared tab is recorded; forgetTab clears it.
  req(3, "https://s.example/");
  check("listener: a shared tab is recorded", list(3).length === 1);
  B.forgetTab(3);
  check("forgetTab: requests and the page origin forgotten", !B.networkRequests.has(3) && !B.pageOrigins.has(3));
  B.networkRequests.delete(1);
  B.pageOrigins.delete(1);
}

// ---------------------------------------------------------------- read_network_requests
{
  let r = await readNet({ tabId: 1 });
  check("read_network_requests: nothing -> 'No network requests matching the pattern.'", textOf(r) === "No network requests matching the pattern.");
  const a = req(1, "https://site.example/api/login?token=s3cr3tvalue", { method: "POST" });
  wr.onCompleted.emit({ tabId: 1, requestId: a.requestId, statusCode: 201, responseHeaders: [{ name: "content-type", value: "text/html" }] });
  const b = req(1, "https://site.example/img.png", { type: "image" });
  wr.onErrorOccurred.emit({ tabId: 1, requestId: b.requestId, error: "" });
  req(1, "https://site.example/api/slow");
  r = await readNet({ tabId: 1 });
  const lines = textOf(r).split("\n");
  check("read_network_requests: header with the count", lines[0] === "Network requests (3):", lines[0]);
  check("read_network_requests: method, url, status, mime type", lines[1].startsWith("POST https://site.example/api/login?") && lines[1].endsWith(" → 201 [text/html]"), lines[1]);
  check("read_network_requests: secrets in urls hidden", !textOf(r).includes("s3cr3tvalue"), lines[1]);
  check("read_network_requests: failed with no error text -> '→ failed'", lines[2] === "GET https://site.example/img.png → failed", lines[2]);
  check("read_network_requests: pending", lines[3] === "GET https://site.example/api/slow (pending)", lines[3]);
  r = await readNet({ tabId: 1, urlPattern: "/api/" });
  check("read_network_requests: urlPattern is a substring", textOf(r).startsWith("Network requests (2):"));
  r = await readNet({ tabId: 1, limit: 1 });
  check("read_network_requests: limit keeps the latest", textOf(r) === "Network requests (1):\nGET https://site.example/api/slow (pending)");
  r = await readNet({ tabId: 1, limit: 0 });
  check("read_network_requests: limit 0 -> default 100", textOf(r).startsWith("Network requests (3):"));
  // clear: "clear the network requests after reading to avoid duplicates on
  // subsequent calls". With a urlPattern or a limit, only some were read.
  r = await readNet({ tabId: 1, urlPattern: "img", clear: true });
  r = await readNet({ tabId: 1 });
  check("read_network_requests: clear with a urlPattern clears what was read, not the requests it didn't show", (textOf(r) || "").startsWith("Network requests (2):"), textOf(r));
  B.networkRequests.set(1, []);
  for (let i = 0; i < 5; i++) req(1, `https://site.example/n${i}`);
  await readNet({ tabId: 1, limit: 2, clear: true });
  r = await readNet({ tabId: 1 });
  check("read_network_requests: clear with limit 2 (of 5) leaves the 3 not read", (textOf(r) || "").startsWith("Network requests (3):"), textOf(r));
  B.networkRequests.set(1, []);
  req(1, "https://site.example/z");
  await readNet({ tabId: 1, clear: true });
  check("read_network_requests: clear after reading all empties the list", (B.networkRequests.get(1) || []).length === 0);
}

// ---------------------------------------------------------------- read_console_messages
{
  const calls = [];
  let pageLogs = [];
  let frameLogs = [];
  w.handlers.pageHooks = (args, target) => {
    calls.push({ args, target });
    if (args.read === "logs") return { logs: target.allFrames ? frameLogs : pageLogs };
    return { logs: [] };
  };
  const readCon = (args) => B.toolHandlers.read_console_messages(args, {});
  const log = (id, level, text, ts, url) => ({ id, level, text, timestamp: ts, url });
  pageLogs = [log(1, "log", "hello app", 10), log(2, "error", "Boom: failed", 30, "https://site.example/a.js?token=zzzsecret"), log(3, "trace", "odd level", 40)];
  frameLogs = [log(4, "warn", "frame says hi", 20), log(5, "exception", "Uncaught TypeError", 50)];
  w.ctx.Worker = class { constructor() { throw new Error("no workers"); } };
  let r = await readCon({ tabId: 1 });
  const lines = textOf(r).split("\n");
  check("read_console_messages: page and frame logs merged by time", lines[0] === "Console messages (5):" && same(lines.slice(1).map((l) => l.split(" ")[0]), ["[log]", "[warn]", "[error]", "[log]", "[exception]"]), show(lines));
  check("read_console_messages: unknown level -> log", lines[4] === "[log] odd level", lines[4]);
  check("read_console_messages: the url shown, its secrets hidden", lines[3].startsWith("[error] Boom: failed (https://site.example/a.js?") && !lines[3].includes("zzzsecret"), lines[3]);
  check("read_console_messages: asked to read logs without reporting, page and frames", calls.some((c) => c.args.read === "logs" && c.args.report === false && c.target.frameIds?.[0] === 0) && calls.some((c) => c.target.allFrames));
  r = await readCon({ tabId: 1, onlyErrors: true });
  check("read_console_messages: onlyErrors -> error and exception", textOf(r) === "Console messages (2):\n[error] Boom: failed (https://site.example/a.js?token=[hidden: value of token])\n[exception] Uncaught TypeError" || (textOf(r).startsWith("Console messages (2):") && /\[error\][^\n]*\n\[exception\]/.test(textOf(r))), textOf(r));
  r = await readCon({ tabId: 1, limit: 2 });
  check("read_console_messages: limit keeps the latest", /^Console messages \(2\):\n\[log\] odd level\n\[exception\]/.test(textOf(r)), textOf(r));
  r = await readCon({ tabId: 1, pattern: "hi" });
  check("read_console_messages: pattern (text search with no worker)", textOf(r) === "Console messages (1):\n[warn] frame says hi", textOf(r));
  r = await readCon({ tabId: 1, pattern: "nothing like it" });
  check("read_console_messages: nothing matches", textOf(r) === "No console messages matching the pattern.");
  // cut long text and long urls
  pageLogs = [log(1, "log", "L".repeat(5000), 1, "https://u/" + "p".repeat(3000))];
  frameLogs = [];
  r = await readCon({ tabId: 1 });
  const l = textOf(r).split("\n")[1];
  check("read_console_messages: text cut at 4100, url at 2000", l.includes("L".repeat(4100) + " (") && !l.includes("L".repeat(4101)) && l.endsWith("p".repeat(2000 - 10) + ")"), `${l.length}`);
  // clear: only the shown ones
  pageLogs = [log(11, "log", "keep me", 1), log(12, "error", "clear me", 2), log(13, "log", "and me", 3)];
  calls.length = 0;
  await readCon({ tabId: 1, limit: 2, clear: true });
  const clearCall = calls.find((c) => c.args.clearLogs);
  check("read_console_messages: clear asks the page to drop only the messages shown", same(clearCall?.args.clearLogs, [12, 13]) && clearCall.args.report === false, show(clearCall?.args));
  calls.length = 0;
  await readCon({ tabId: 1, pattern: "nope", clear: true });
  check("read_console_messages: clear with nothing shown asks nothing", !calls.some((c) => c.args.clearLogs));
  // busy page, page that can't be scripted
  w.handlers.pageHooks = () => new Promise(() => {});
  const pb = readCon({ tabId: 1 });
  await w.settle(3001);
  r = await pb;
  check("read_console_messages: page not answering in 3 s -> busy error", r.isError && /didn't answer in time/.test(textOf(r)), textOf(r));
  w.handlers.script = async () => { throw new Error("Missing host permission for the tab"); };
  r = await readCon({ tabId: 1 });
  check("read_console_messages: page can't be scripted -> says so", textOf(r) === "No console messages: Firefox doesn't let extensions script this page.", textOf(r));
  w.handlers.script = null;
  // A stuck pattern
  w.handlers.pageHooks = (args) => ({ logs: args.read === "logs" ? [log(1, "log", "aaaa", 1)] : [] });
  w.ctx.Worker = class { postMessage() {} terminate() {} };
  const pp = readCon({ tabId: 1, pattern: "(a+)+b" });
  await w.settle(2001);
  r = await pp;
  check("read_console_messages: a pattern that takes too long -> error", r.isError && /took too long to match/.test(textOf(r)), textOf(r));
}

done();
