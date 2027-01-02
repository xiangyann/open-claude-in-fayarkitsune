// In the whole background: blocked sites, the Stop
// button, wait_for, request_user_action, profiles (record_profile, the
// recorder, the popup's messages), long calls' budget, humanized typing.
import vm from "node:vm";
import { check, same, show, done } from "../lib/common.mjs";
import { loadWithTabs } from "../lib/background.mjs";

const text = (r) => r?.content?.find((i) => i.type === "text")?.text ?? "";
const answerText = (m) => (m?.type === "tool_error" ? m.error : text(m?.result));
const isErr = (m) => m?.type === "tool_error" || m?.result?.isError === true;
let seq = 0;

async function world(opts = {}) {
  const w = await loadWithTabs({ own: [1], other: [2], ...opts });
  w.open();
  w.chrome.runtime.id = "ext-id";
  w.p = vm.runInContext("({ claudeSteps, stoppedTabs, userPlaybacks })", w.ctx);
  // Starts a call; .answer() gives its answer once there.
  w.call = (tool, args, { session = "sess", timeLeft = 60000 } = {}) => {
    const id = `${session}-${++seq}`;
    w.bg.handleToolRequest(id, tool, args, w.bg.EXTENSION_VERSION, false, timeLeft);
    return { id, answer: () => w.answers(id)[0] };
  };
  w.ask = async (tool, args, ms = 50, opts2) => {
    const c = w.call(tool, args, opts2);
    await w.settle(ms);
    return c.answer();
  };
  // A message to the background's onMessage listeners; the first answer.
  w.message = async (msg, sender) => {
    let answer;
    let answered = false;
    let waiting = false;
    const reply = (r) => {
      if (!answered) {
        answered = true;
        answer = r;
      }
    };
    for (const fn of [...w.chrome.runtime.onMessage.listeners]) if (fn(msg, sender, reply) === true) waiting = true;
    for (let i = 0; waiting && !answered && i < 50; i++) await w.settle(5);
    await w.settle(1);
    return answer;
  };
  w.fromPage = (tabId, frameId = 0) => ({ tab: { id: tabId }, frameId, id: "ext-id", url: "https://example.com/" });
  w.fromPopup = { id: "ext-id", url: "moz-extension://test/popup.html" };
  w.page = (fn) => {
    const prev = w.handlers.pageMessage;
    w.handlers.pageMessage = async (tabId, msg, o) => (await fn(tabId, msg, o)) ?? prev(tabId, msg, o);
  };
  w.sentToPage = (type) => w.calls.filter((c) => c[0] === "tabs.sendMessage" && c[2]?.type === type);
  return w;
}

// ================================================================ long calls' budget
{
  const w = await world();
  const seen = {};
  for (const tool of ["wait_for", "request_user_action", "record_profile", "probe"]) {
    const keep = w.bg.toolHandlers[tool];
    w.tool(tool, async (args, control, request) => {
      seen[tool] = request.budget;
      return { content: [{ type: "text", text: "ok" }] };
    });
    w.call(tool, { tabId: 1, action: "list" }, { timeLeft: 615000 });
    await w.settle(20);
    if (keep) w.bg.toolHandlers[tool] = keep;
    else delete w.bg.toolHandlers[tool];
  }
  check("budget: wait_for / request_user_action / record_profile get up to 610 s", seen.wait_for === 610000 && seen.request_user_action === 610000 && seen.record_profile === 610000, show(seen));
  check("budget: other tools stay capped at 55 s whatever timeLeft says", seen.probe === 55000, show(seen));
}

// ================================================================ blocked sites
{
  const w = await world({ local: { blockedSites: { categories: ["money", "nope"], domains: ["https://www.Bank.example/login", "not a site", "*.corp.example"] } } });
  w.tabs.get(1).url = "https://online.bank.example/accounts";
  let m = await w.ask("read_page", { tabId: 1 });
  check("blocked: a tab showing a blocked site (a subdomain): refused", isErr(m) && /^Error: Tab 1 shows bank\.example, which is a site the user blocked for Claude in the add-on's settings/.test(answerText(m)), answerText(m));
  check("blocked: says not to get around it, and to tell the user", /Don't try to reach it another way; if the task needs it, tell the user\./.test(answerText(m)));
  check("blocked: the page wasn't read", !w.sentToPage("getAccessibilityTree").length && !w.sentToPage("readPage").length);
  for (const [tool, args] of [["set_tab_focus", { tabId: 1 }], ["tabs_release", { tabId: 1 }]]) {
    m = await w.ask(tool, args);
    check(`blocked: ${tool} still works in that tab`, !/blocked for Claude/.test(answerText(m)), answerText(m));
  }
  w.own(1);
  m = await w.ask("navigate", { tabId: 1, url: "https://pay.paypal.com/checkout" });
  check("blocked: navigate to a site of a chosen category: refused, naming the category", isErr(m) && /paypal\.com is a site the user blocked for Claude \(blocked category "Banks and payments"\)/.test(answerText(m)), answerText(m));
  check("blocked: ...before anything was opened", !w.calls.some((c) => c[0] === "tabs.update" && c[2]?.url));
  m = await w.ask("navigate", { tabId: 1, url: "https://x.corp.example/" });
  check("blocked: '*.corp.example' blocks its subdomains", isErr(m) && /corp\.example is a site the user blocked/.test(answerText(m)), answerText(m));
  m = await w.ask("navigate", { tabId: 1, url: "https://notbank.example/" });
  check("blocked: a name that only ends the same (notbank.example) isn't blocked", !/blocked for Claude/.test(answerText(m)), answerText(m));
  // A link that opens a new tab; a frame on another page.
  const link = await w.ctx.openLinkInNewTab(1, "own", "https://pay.bank.example/confirm?x=1").then(() => null, (err) => err);
  check("blocked: a link to one isn't opened in a new tab", /^the link wasn't opened: bank\.example is a site the user blocked/.test(link?.message) && !w.calls.some((c) => c[0] === "tabs.create"), link?.message);
  const sentTo = (frame) => w.calls.findLast((c) => c[0] === "tabs.sendMessage" && c[3]?.frameId === frame)?.[2];
  w.page((tabId, msg, { frameId }) => (frameId ? { blocked: "paypal.com" } : undefined));
  const inFrame = await w.bg.sendContentMessage(1, { type: "x" }, 2000, 3).then(() => null, (err) => err);
  check("blocked: a frame is given the list, and its refusal says which site", sentTo(3).blockedHosts.includes("bank.example") && sentTo(3).blockedHosts.includes("paypal.com") && inFrame?.notDone && /^that's in a frame: paypal\.com is a site the user blocked for Claude \(blocked category/.test(inFrame.message), inFrame?.message);
  await w.bg.sendContentMessage(1, { type: "x" }, 2000);
  check("blocked: ...the page itself isn't", !("blockedHosts" in sentTo(0)));
  w.bg.keyFrames.set(1, 3);
  m = await w.ask("computer", { tabId: 1, action: "type", text: "hi" });
  check("blocked: keys for a frame that shows one don't go to the page instead", isErr(m) && /in a frame: paypal\.com/.test(answerText(m)) && !w.sentToPage("typeChar").length, answerText(m));
  w.bg.keyFrames.delete(1);
  w.page(() => ({}));
  w.handlers.pageHooks = () => ({ logs: [{ id: "a", level: "log", text: "mine", url: "https://example.com/", timestamp: 1 }, { id: "b", level: "log", text: "secret", url: "https://bank.example/", timestamp: 2 }] });
  w.tabs.get(1).url = "https://example.com/";
  m = await w.ask("read_console_messages", { tabId: 1 });
  const framed = (url, extra) => w.ctx.chrome.webRequest.onBeforeRequest.emit({ tabId: 1, url, method: "GET", type: "xmlhttprequest", requestId: url, ...extra });
  framed("https://example.com/api/mine", { documentUrl: "https://example.com/" });
  framed("https://cdn.example.net/of-the-bank", { documentUrl: "https://bank.example/widget" });
  framed("https://bank.example/widget", { documentUrl: "https://example.com/" });
  const net = await w.ask("read_network_requests", { tabId: 1 });
  check("blocked: requests to one, and those of a frame that shows one, aren't listed", /api\/mine/.test(answerText(net)) && !/bank/.test(answerText(net)), answerText(net));
  const logs = w.handlers.pageHooks;
  w.handlers.pageHooks = (opts) => ({ dialogs: opts.report === false || opts.subframes ? [] : [{ type: "alert", message: "Mine", answer: "OK", url: "https://example.com/" }, { type: "alert", message: "Balance: 1234", answer: "OK", url: "https://bank.example/widget" }], dropped: 0 });
  const spoke = await w.ask("computer", { tabId: 1, action: "wait", duration: 0 }, 3000);
  check("blocked: nor what a dialog in such a frame says", /alert "Mine"/.test(answerText(spoke)) && !/Balance/.test(answerText(spoke)), answerText(spoke));
  w.handlers.pageHooks = logs;
  check("blocked: a frame's console messages are left out", /mine/.test(answerText(m)) && !/secret/.test(answerText(m)), answerText(m));
  w.handlers.pageHooks = () => ({ dialogs: [], dropped: 0 });
  // The options page saves a new list: the background follows.
  w.ctx.chrome.storage.onChanged.emit({ blockedSites: { newValue: { categories: [], domains: [] } } }, "local");
  w.tabs.get(1).url = "https://online.bank.example/accounts";
  m = await w.ask("get_page_text", { tabId: 1 });
  check("blocked: a cleared list takes effect at once (storage.onChanged)", !/blocked for Claude/.test(answerText(m)), answerText(m));
  w.ctx.chrome.storage.onChanged.emit({ blockedSites: { newValue: { domains: ["example.com"] } } }, "sync");
  w.tabs.get(1).url = "https://example.com/";
  m = await w.ask("get_page_text", { tabId: 1 });
  check("blocked: a change in another storage area is ignored", !/blocked for Claude/.test(answerText(m)), answerText(m));
}

// ================================================================ the Stop button
{
  const w = await world();
  // Nothing running: the next call in that tab isn't done, the one after is.
  await w.message({ type: "userStop" }, w.fromPage(1));
  check("Stop: the glow is taken down", w.sentToPage("glow").some((c) => c[1] === 1 && c[2].mode === "remove"));
  let m = await w.ask("get_page_text", { tabId: 1 });
  check("Stop, nothing running: the next call in the tab is refused", isErr(m) && /^The user pressed Stop in tab 1, so this wasn't done\. Stop what you're doing, and ask the user how to go on before acting in this tab again\./.test(answerText(m)), answerText(m));
  m = await w.ask("get_page_text", { tabId: 1 });
  check("Stop, nothing running: only that one call", !/pressed Stop/.test(answerText(m)), answerText(m));
  await w.message({ type: "userStop" }, w.fromPage(1));
  await w.settle(31000);
  m = await w.ask("get_page_text", { tabId: 1 });
  check("Stop, nothing running: the next call is refused however late it comes", /pressed Stop/.test(answerText(m)), answerText(m));
  await w.message({ type: "userStop" }, w.fromPage(1));
  m = await w.ask("navigate", { tabId: 1, url: "https://elsewhere.example/" });
  check("Stop, nothing running: a navigate doesn't take the page away", /^The user pressed Stop in tab 1, so this wasn't done/.test(answerText(m)) && w.tabs.get(1).url !== "https://elsewhere.example/", answerText(m));
  await w.message({ type: "userStop" }, w.fromPage(1, 5));
  await w.message({ type: "userStop" }, { frameId: 0, url: "https://x/" });
  m = await w.ask("get_page_text", { tabId: 1 });
  check("Stop: from a frame, or not from a tab: ignored", !/pressed Stop/.test(answerText(m)), answerText(m));
  await w.message({ type: "userStop" }, w.fromPage(1));
  m = await w.ask("tabs_release", { tabId: 1 });
  check("Stop: giving the tab back still works after Stop", !/pressed Stop/.test(answerText(m)), answerText(m));
  w.own(1);
  m = await w.ask("get_page_text", { tabId: 1 });
  check("Stop: ... and if it stays Claude's, the next call is still refused", /pressed Stop/.test(answerText(m)), answerText(m));
  // Running: wait_for stops at once, the answer says the user stopped it.
  w.ctx.runJavascript = async () => ({ ok: { undefined: true } });
  const c = w.call("wait_for", { tabId: 1, text: "x", timeout: 300 }, { timeLeft: 315000 });
  await w.settle(3000);
  check("(wait_for running)", c.answer() === undefined, show(c.answer()));
  await w.message({ type: "userStop" }, w.fromPage(1));
  await w.settle(20);
  check("Stop, running: the wait ends at once", !!c.answer(), "no answer");
  check("Stop, running: says the user stopped it in the middle", /^The user pressed Stop in tab 1 while this was running, so it stopped there; part of it may have been done\./.test(answerText(c.answer())), answerText(c.answer()));
  check("Stop, running: an error result", c.answer()?.result?.isError === true, show(c.answer()));
  check("Stop, running: the bar with its Stop button stays away", w.sentToPage("glow").at(-1)[2].mode === "remove", show(w.sentToPage("glow").slice(-3).map((k) => k[2])));
  m = await w.ask("get_page_text", { tabId: 1 });
  check("Stop, running: the next call isn't refused too", !/pressed Stop/.test(answerText(m)), answerText(m));
  // A call in another tab isn't stopped.
  w.share(2);
  const other = w.call("wait_for", { tabId: 2, text: "x", timeout: 3 }, { timeLeft: 20000 });
  await w.settle(500);
  await w.message({ type: "userStop" }, w.fromPage(1));
  await w.settle(4000);
  check("Stop: a call in another tab runs on", /^Timed out/.test(answerText(other.answer())), answerText(other.answer()));
}

// ================================================================ wait_for
{
  const w = await world();
  const seq_ = (values) => {
    let i = 0;
    const checks = [];
    w.ctx.runJavascript = async (tabId, code, deadline) => {
      checks.push({ tabId, code, at: w.clock.now(), deadline });
      const v = values[Math.min(i++, values.length - 1)];
      if (v instanceof Error) throw v;
      return v;
    };
    return checks;
  };
  const val = (value) => ({ ok: { value } });
  const nothing = { ok: { undefined: true } };

  let checks = seq_([nothing, val(null), val([]), val("hello")]);
  let c = w.call("wait_for", { tabId: 1, text: "document.title" }, { timeLeft: 135000 });
  await w.settle(5000);
  check("wait_for: returns once the check returns something", /^After 3 s \(4 checks\):\n/.test(answerText(c.answer())) && /hello/.test(answerText(c.answer())), answerText(c.answer()));
  check("wait_for: one check a second by default", same(checks.map((k) => k.at - checks[0].at), [0, 1000, 2000, 3000]), show(checks.map((k) => k.at)));
  check("wait_for: the check runs in the tab, as given", checks.every((k) => k.tabId === 1 && k.code === "document.title"));
  check("wait_for: each check gets at most 10 s", checks.every((k) => k.deadline - k.at <= 10000));

  seq_([nothing]);
  c = w.call("wait_for", { tabId: 1, text: "x", timeout: 5 }, { timeLeft: 20000 });
  await w.settle(7000);
  check("wait_for: timeout: says so, and to call again", answerText(c.answer()) === "Timed out: after 5 s (6 checks) the check still returned nothing. Call wait_for again to keep waiting.", answerText(c.answer()));
  check("wait_for: a timeout isn't an error", !isErr(c.answer()));

  checks = seq_([nothing]);
  c = w.call("wait_for", { tabId: 1, text: "x", timeout: 10, interval: 0.01 }, { timeLeft: 25000 });
  await w.settle(12000);
  check("wait_for: interval at least 0.25 s", checks.length <= 41 && checks.length >= 39, `${checks.length} checks`);
  checks = seq_([nothing]);
  c = w.call("wait_for", { tabId: 1, text: "x", timeout: 100000, interval: 120 }, { timeLeft: 615000 });
  await w.settle(601000);
  check("wait_for: timeout at most 600 s, interval at most 60 s", /^Timed out: after 600 s \(11 checks\)/.test(answerText(c.answer())), answerText(c.answer()));

  seq_([nothing]);
  c = w.call("wait_for", { tabId: 1, text: "x", timeout: 300 }, { timeLeft: 60000 });
  await w.settle(60000);
  check("wait_for: ends within the call's own time (an older server's 60 s)", /^Timed out: after 5[0-9] s/.test(answerText(c.answer())), answerText(c.answer()));

  seq_([nothing, { thrown: "TypeError: x is null" }]);
  c = w.call("wait_for", { tabId: 1, text: "x.y" }, { timeLeft: 135000 });
  await w.settle(3000);
  check("wait_for: a check that throws ends it, with advice", isErr(c.answer()) && /^Error: the check threw after 1 s \(2 checks\): TypeError: x is null\. A check must not throw while there's nothing yet: use optional chaining/.test(answerText(c.answer())), answerText(c.answer()));

  seq_([new Error("Frame with ID 0 was removed"), val(7)]);
  c = w.call("wait_for", { tabId: 1, text: "x" }, { timeLeft: 135000 });
  await w.settle(3000);
  check("wait_for: a check lost to a navigation is run again", /^After 1 s \(2 checks\)/.test(answerText(c.answer())), answerText(c.answer()));
  seq_([new Error("Frame with ID 0 was removed")]);
  c = w.call("wait_for", { tabId: 1, text: "x", timeout: 2 }, { timeLeft: 20000 });
  await w.settle(4000);
  check("wait_for: timing out after failed checks says what failed", /the last check failed: Frame with ID 0 was removed/.test(answerText(c.answer())), answerText(c.answer()));

  seq_([val("a"), val("a"), val("b")]);
  c = w.call("wait_for", { tabId: 1, text: "x", until: "changed" }, { timeLeft: 135000 });
  await w.settle(4000);
  check("wait_for changed: both values, once it changes", /^Changed after 2 s \(3 checks\)\.\nAt first: .*a.*\nNow: .*b/.test(answerText(c.answer())), answerText(c.answer()));
  seq_([val(0), val(0), val(0)]);
  c = w.call("wait_for", { tabId: 1, text: "x", until: "changed", timeout: 2 }, { timeLeft: 20000 });
  await w.settle(4000);
  check("wait_for changed: an empty first value counts; no change -> 'the same as at first'", /returned the same as at first/.test(answerText(c.answer())), answerText(c.answer()));

  const m = await w.ask("wait_for", { tabId: 1, text: "  " });
  check("wait_for: an empty check: refused", isErr(m) && /text \(the check to run\) is required/.test(answerText(m)), answerText(m));

  // Cancelled (the app stopped the call): wakes at once.
  seq_([nothing]);
  c = w.call("wait_for", { tabId: 1, text: "x", timeout: 300, interval: 60 }, { timeLeft: 315000 });
  await w.settle(1000);
  w.bg.cancelRequest(c.id);
  await w.settle(50);
  check("wait_for: a cancel wakes it at once (not after the 60 s interval)", !w.bg.runningRequests.has(c.id), show(w.bg.journal.get(c.id)));

  // emptyOutcome, all kinds.
  const E = w.ctx.emptyOutcome;
  const empties = [nothing, val(null), val(false), val(0), val(""), val([]), val({}), null, {}];
  const fulls = [val("0"), val(" "), val([0]), val({ a: null }), val(true), val(-1), val("NaN"), val([[]])];
  check("emptyOutcome: undefined, null, false, 0, \"\", [], {} are nothing yet", empties.every(E), show(empties.filter((e) => !E(e))));
  check("emptyOutcome: \"0\", \" \", [0], {a:null}, true, -1, \"NaN\", [[]] are something", fulls.every((f) => !E(f)), show(fulls.filter(E)));
}

// ---------------------------------------------------------------- wait_for: going to a blocked site
{
  const w = await world({ local: { blockedSites: { domains: ["bank.example"] } } });
  let runs = 0;
  w.ctx.runJavascript = async () => {
    // (It gets there while the third check runs.)
    if (++runs === 3) w.tabs.get(1).url = "https://bank.example/balance";
    return runs < 3 ? { ok: { undefined: true } } : { ok: { value: "secret balance" } };
  };
  const c = w.call("wait_for", { tabId: 1, text: "x" }, { timeLeft: 135000 });
  await w.settle(6000);
  check("wait_for: ends on a blocked site, without what it found there", isErr(c.answer()) && /Tab 1 shows bank\.example, which is a site the user blocked/.test(answerText(c.answer())) && !/secret/.test(answerText(c.answer())) && runs === 3, `${answerText(c.answer())} (${runs} checks)`);
}

// ================================================================ request_user_action
{
  const w = await world();
  let asked = null;
  w.page((tabId, msg) => {
    if (msg.type === "askUser") {
      asked = { tabId, ...msg };
      return { shown: true };
    }
    if (msg.type === "askUserDone") return {};
  });
  const hooks = [];
  w.handlers.pageHooks = (opts) => {
    hooks.push(opts);
    return { dialogs: [], dropped: 0 };
  };
  let c = w.call("request_user_action", { tabId: 1, message: "  Please   solve the\nCAPTCHA ", ref: "ref_ab_3", end_on_click: true }, { timeLeft: 315000 });
  await w.settle(100);
  check("ask: the tab is brought to the front", w.calls.some((k) => k[0] === "tabs.update" && k[1] === 1 && k[2].active === true));
  check("ask: the message (spaces tidied), the ref and end_on_click go to the page", asked?.message === "Please solve the CAPTCHA" && asked.ref === "ref_ab_3" && asked.endOnClick === true, show(asked));
  check("ask: dialogs are left to the user meanwhile (answerUntil 0)", hooks.some((h) => h?.answerUntil === 0), show(hooks));
  await w.message({ type: "userAnswer", id: asked.id, outcome: "done" }, w.fromPage(2));
  check("ask: an answer from another tab is ignored", c.answer() === undefined);
  await w.message({ type: "userAnswer", id: "other", outcome: "done" }, w.fromPage(1));
  await w.message({ type: "userAnswer", id: asked.id, outcome: "typed hunter2" }, w.fromPage(1));
  check("ask: an unknown id or outcome is ignored", c.answer() === undefined);
  await w.settle(4000);
  await w.message({ type: "userAnswer", id: asked.id, outcome: "done" }, w.fromPage(1));
  await w.settle(50);
  check("ask: Done -> says so, and to look", answerText(c.answer()) === "The user pressed Done after 4 s. Take a screenshot or read the page to see where things stand.", answerText(c.answer()));
  check("ask: the request is taken down", w.sentToPage("askUserDone").some((k) => k[2].id === asked.id));
  check("ask: dialogs are answered for Claude again after", hooks.at(-1)?.answerUntil > 0, show(hooks.at(-1)));

  c = w.call("request_user_action", { tabId: 1, message: "Sign in" }, { timeLeft: 315000 });
  await w.settle(100);
  const second = await w.ask("request_user_action", { tabId: 1, message: "Pay" }, 100, { session: "other", timeLeft: 315000 });
  check("ask: a second one in the tab is refused, and leaves the first alone", isErr(second) && /already being asked to do something in tab 1/.test(answerText(second)) && asked.message === "Sign in" && !c.answer(), answerText(second));
  await w.message({ type: "userAnswer", id: asked.id, outcome: "cant" }, w.fromPage(1));
  await w.settle(50);
  check("ask: Can't -> ask the user in the conversation", /^The user pressed "Can't" after 0 s: they couldn't or didn't want to do it\./.test(answerText(c.answer())), answerText(c.answer()));
  check("ask: no ref -> null ref sent (just the message)", asked.ref === null);

  c = w.call("request_user_action", { tabId: 1, message: "Sign in" }, { timeLeft: 315000 });
  await w.settle(100);
  w.ctx.chrome.tabs.onUpdated.emit(1, { status: "loading", url: "https://example.com/home" }, { id: 1, url: "https://example.com/home" });
  await w.settle(50);
  check("ask: ... the new page's dialogs are the user's for a while, then as before", w.bg.dialogDeadline(1, "own") === 0);
  await w.settle(16000);
  check("ask: ... (as before)", w.bg.dialogDeadline(1, "own") > 0 && hooks.at(-1)?.answerUntil > 0, show(hooks.at(-1)));
  check("ask: the page loading something else ends it, with the URL", /^The page started loading https:\/\/example\.com\/home after 0 s, while the user was acting/.test(answerText(c.answer())), answerText(c.answer()));

  c = w.call("request_user_action", { tabId: 1, message: "Solve it", timeout: 30 }, { timeLeft: 315000 });
  await w.settle(31000);
  check("ask: timeout -> 'no answer', not an error", /^No answer from the user within 30 s/.test(answerText(c.answer())) && !isErr(c.answer()), answerText(c.answer()));

  c = w.call("request_user_action", { tabId: 1, message: "Solve it" }, { timeLeft: 60000 });
  await w.settle(60000);
  check("ask: ends within the call's own time", /^No answer from the user within 5[0-9] s/.test(answerText(c.answer())), answerText(c.answer()));

  c = w.call("request_user_action", { tabId: 1, message: "Solve it" }, { timeLeft: 315000 });
  await w.settle(100);
  await w.message({ type: "userStop" }, w.fromPage(1));
  await w.settle(50);
  check("stop: every frame is told, to end a mouse movement there", w.calls.some((k) => k[0] === "tabs.sendMessage" && k[1] === 1 && k[2].type === "released" && k[3] === undefined));
  check("ask: the user pressing Stop ends it as stopped", /^The user pressed Stop in tab 1 while this was running/.test(answerText(c.answer())), answerText(c.answer()));

  // In a frame (3, inside frame 2 of the page).
  const parts = [];
  w.page((tabId, msg, { frameId }) => {
    if (msg.type === "listFrames") return { result: { 0: [{ frameId: 2, x: 0, y: 0 }], 2: [{ frameId: 3, x: 0, y: 0 }] }[frameId] || [] };
    if (msg.type === "askUser") parts.push([frameId, msg.part, msg.ref, msg.near ?? null]);
  });
  c = w.call("request_user_action", { tabId: 1, message: "Solve it", ref: "ref_f3_ab_1", end_on_click: true }, { timeLeft: 315000 });
  await w.settle(100);
  check("ask: an element in a frame is outlined there; the card is in the page, by that frame", same(parts, [[3, "outline", "ref_f3_ab_1", null], [0, "card", null, 2]]), show(parts));
  const before = w.sentToPage("askUserDone").length;
  await w.message({ type: "userAnswer", id: w.sentToPage("askUser").at(-1)[2].id, outcome: "done" }, w.fromPage(1));
  await w.settle(50);
  check("ask: ...both are taken down", /^The user pressed Done/.test(answerText(c.answer())) && same(w.sentToPage("askUserDone").slice(before).map((k) => k[3].frameId), [3, 0]), answerText(c.answer()));

  let m = await w.ask("request_user_action", { tabId: 1, message: "   " });
  check("ask: no message -> refused", isErr(m) && /message is required/.test(answerText(m)), answerText(m));
  w.page((tabId, msg) => (msg.type === "askUser" ? { error: "Element ref_zz_1 is no longer on the page. Use read_page or find again." } : undefined));
  m = await w.ask("request_user_action", { tabId: 1, message: "Click it", ref: "ref_zz_1" });
  check("ask: a stale ref -> the page's error", isErr(m) && /ref_zz_1 is no longer on the page/.test(answerText(m)), answerText(m));
  m = await w.ask("request_user_action", { tabId: 2, message: "Click it" });
  check("ask: only in Claude's tabs", isErr(m) && /isn't in Claude's tab group/.test(answerText(m)), answerText(m));
}

// ================================================================ profiles: what Claude did, save, play
{
  const w = await world();
  const anchor = (name, extra = {}) => ({ role: "textbox", name, tag: "input", css: `#${name.toLowerCase()}`, ...extra });
  let m = await w.ask("record_profile", { action: "list" });
  check("list: none yet, saying how to make one", /^No profiles saved yet\. The user records one with the add-on's toolbar button/.test(answerText(m)), answerText(m));
  check("list: needs no tab", !isErr(m));
  m = await w.ask("record_profile", { action: "save", tabId: 1, name: "Nothing" });
  check("save: nothing done yet -> refused", isErr(m) && /nothing to save/.test(answerText(m)), answerText(m));

  const note = (step, session = "sess", rest = {}) => w.ctx.noteClaudeStep(1, { session, profileStep: step, ...rest }, w.tabs.get(1).url);
  w.tabs.get(1).url = "https://shop.example/search";
  note({ action: "left_click", target: anchor("Old") });
  note({ action: "navigate", url: "https://shop.example/" });
  note({ action: "fill", target: anchor("Query"), value: "socks" });
  note({ action: "key", key: "Enter", target: anchor("Query") });
  note({ action: "fill", target: anchor("Password", { type: "password" }), sensitive: true });
  note({ action: "fill", target: anchor("Other") }, "another-session");
  note({ action: "evil", target: anchor("X") });
  note({ action: "navigate", url: "javascript:alert(1)" });
  await w.settle(20);
  m = await w.ask("record_profile", { action: "save", tabId: 1, name: "Search socks", description: "Searches the shop" });
  const saved = w.local.data.profiles?.[0];
  check("save: from Claude's last navigate on", saved && same(saved.steps.map((s) => s.action), ["navigate", "fill", "key", "fill"]), show(saved?.steps));
  check("save: another conversation's steps and unknown steps left out", !JSON.stringify(saved).includes("Other") && !JSON.stringify(saved).includes("evil") && !JSON.stringify(saved).includes("javascript:"));
  check("save: a password field: kept as 'sensitive', no value", saved?.steps[3]?.sensitive === true && !("value" in saved.steps[3]));
  check("save: by Claude, with name and description", saved?.by === "claude" && saved.name === "Search socks" && saved.description === "Searches the shop");
  check("save: answer lists the steps", /^Saved the profile "Search socks" \(4 steps\):\n1\. go to https:\/\/shop\.example\/\n2\. fill in textbox "Query"\n3\. press Enter in textbox "Query"\n4\. fill in textbox "Password" \(the user's own input\)\n/.test(answerText(m)), answerText(m));
  check("save: ... and how many actions no step could be made of", /It's incomplete: 2 of your actions \(.*\) couldn't be kept\. Tell the user/.test(answerText(m)), answerText(m));
  m = await w.ask("record_profile", { action: "save", tabId: 1, name: "search SOCKS " });
  check("save: same name (any case) by Claude: replaced", /^Replaced the profile/.test(answerText(m)) && w.local.data.profiles.length === 1, answerText(m));

  // No navigate in this conversation: the page the first step was on.
  w.tabs.get(1).url = "https://wiki.example/page";
  note({ action: "left_click", target: anchor("Edit", { role: "link", tag: "a" }) }, "s2");
  await w.settle(20);
  m = await w.ask("record_profile", { action: "save", tabId: 1, name: "Edit page" }, 50, { session: "s2" });
  check("save: no navigate -> starts by going to the page it was on", same(w.local.data.profiles.at(-1)?.steps.map((s) => s.url || s.action), ["https://wiki.example/page", "left_click"]), show(w.local.data.profiles.at(-1)));

  // What's left out is said: actions in frames, and what's older than is kept.
  note(null, "s3", { frameStep: true });
  await w.settle(20);
  m = await w.ask("record_profile", { action: "save", tabId: 1, name: "F" }, 50, { session: "s3" });
  check("save: only actions in frames -> refused, saying so", isErr(m) && /nothing to save.*1 of your actions was inside a frame/.test(answerText(m)), answerText(m));
  note({ action: "left_click", target: anchor("Edit") }, "s3");
  await w.settle(20);
  m = await w.ask("record_profile", { action: "save", tabId: 1, name: "F" }, 50, { session: "s3" });
  check("save: some in frames -> saved without them, saying so", /^Saved the profile "F" \(2 steps\)[^]*It's incomplete: 1 of your actions was inside a frame/.test(answerText(m)), answerText(m));
  for (let i = 0; i < 199; i++) note({ action: "left_click", target: anchor(`B${i}`) }, "s4");
  await w.settle(20);
  m = await w.ask("record_profile", { action: "save", tabId: 1, name: "Full" }, 50, { session: "s4" });
  check("save: 199 actions and the start page are kept", w.local.data.profiles.at(-1).steps.length === 200 && w.local.data.profiles.at(-1).steps.at(-1).target.name === "B198", show(w.local.data.profiles.at(-1).steps.length));
  note({ action: "left_click", target: anchor("Last") }, "s4");
  await w.settle(20);
  m = await w.ask("record_profile", { action: "save", tabId: 1, name: "Full" }, 50, { session: "s4" });
  check("save: more -> says the beginning is missing", /It's incomplete: Only your last 199 actions in the tab are remembered, so the beginning is missing\./.test(answerText(m)), answerText(m));
  w.local.data.profiles.splice(-2);
  note({ action: "left_click", target: anchor("Edit", { role: "link", tag: "a" }) }, "s2");

  // A user's profile of the same name isn't replaced by Claude's.
  w.local.data.profiles.push({ id: "u1", name: "Mine", by: "user", created: 1, steps: [{ action: "navigate", url: "https://a.example/" }, { action: "left_click", target: anchor("Go", { role: "button", tag: "button" }) }] });
  m = await w.ask("record_profile", { action: "save", tabId: 1, name: "MINE" }, 50, { session: "s2" });
  check("save: a name the user's profile has: refused", isErr(m) && /A profile the user recorded is already called "Mine"/.test(answerText(m)), answerText(m));
  m = await w.ask("record_profile", { action: "save", tabId: 1 }, 50, { session: "s2" });
  check("save: no name -> refused", isErr(m) && /name is required/.test(answerText(m)), answerText(m));

  m = await w.ask("record_profile", { action: "list" });
  check("list: each with author, steps, start, values, and a note for passwords", /- "search SOCKS" \(saved by Claude, 4 steps, starts at shop\.example; values it fills in: "socks" \(Query\); needs the user for a password, code, file or the like\): Searches the shop/.test(answerText(m)) && /- "Mine" \(recorded by the user, 2 steps, starts at a\.example\)/.test(answerText(m)), answerText(m));

  // Play: elements found again by anchor, values replaced, sensitive steps stop it.
  const found = [];
  const set = [];
  w.page((tabId, msg) => {
    if (msg.type === "findAnchor") {
      found.push(msg.anchor.name);
      return { ref: `ref_ab_${found.length}` };
    }
    if (msg.type === "setFormValue") {
      set.push([msg.ref, msg.value]);
      return { result: { success: true, value: msg.value } };
    }
    if (msg.type === "focusRef") return { focused: true };
  });
  w.bg.toolHandlers.navigate = async (args) => {
    set.push(["navigate", args.url]);
    return { content: [{ type: "text", text: `Navigated to ${args.url}` }] };
  };
  w.bg.toolHandlers.computer = async (args) => {
    set.push(["computer", args.action, args.text ?? args.ref]);
    return { content: [{ type: "text", text: "ok" }] };
  };
  m = await w.ask("record_profile", { action: "play", tabId: 1, name: "search socks", values: { socks: "shoes" } }, 4000);
  check("play: steps run in order; values replaced; keys go to the step's field", same(set, [["navigate", "https://shop.example/"], ["ref_ab_1", "shoes"], ["computer", "key", "Enter"]]), show(set));
  check("play: stops at the password step, saying the user must do it", isErr(m) && /^Stopped "search SOCKS" at step 4 of 4: this step needs the user's own input \(fill in textbox "Password" \(the user's own input\)\), which profiles don't keep\. Steps 1 to 3 were done\. Ask the user to do this step themselves \(request_user_action/.test(answerText(m)), answerText(m));
  check("play: what it did isn't noted as Claude's own steps", !(w.p.claudeSteps.get(1) || []).some((e) => e.step?.value === "shoes"));
  set.length = 0;
  m = await w.ask("record_profile", { action: "play", tabId: 1, name: "search socks", values: { sock: "shoes" } }, 4000);
  check("play: a value that names none of its own: nothing is played", isErr(m) && /^Error: nothing was played: "sock" in values.*Name them exactly like this: "socks"\./.test(answerText(m)) && !set.length, answerText(m));
  const { computer } = w.bg.toolHandlers;
  w.bg.toolHandlers.computer = async () => { throw new Error("The page didn't respond within 20 s."); };
  m = await w.ask("record_profile", { action: "play", tabId: 1, name: "search socks" }, 4000);
  check("play: a step that throws: says how far it got", isErr(m) && /^Stopped "search SOCKS" at step 3 of 4: The page didn't respond within 20 s\. Steps 1 to 2 were done\./.test(answerText(m)), answerText(m));
  w.bg.toolHandlers.computer = computer;
  m = await w.ask("record_profile", { action: "play", tabId: 1, name: "Nope" });
  check("play: an unknown name lists the names", isErr(m) && /there's no profile called "Nope"\. The profiles: "search SOCKS", "Edit page", "Mine"\./.test(answerText(m)), answerText(m));

  // The page's questions while one is played, and steps that fell short.
  const flow = { id: "q1", name: "Ask", by: "user", created: 1, steps: [{ action: "left_click", target: anchor("Delete"), answers: ["ok"], questions: ["Sure?"] }, { action: "left_click", target: anchor("Next"), modifiers: "ctrl" }] };
  w.local.data.profiles.push(flow);
  const hooked = [];
  let dialogs = [];
  w.handlers.pageHooks = (opts) => {
    hooked.push(opts);
    return { dialogs: opts.report === false || opts.subframes ? [] : dialogs.splice(0), dropped: 0, waiting: 0 };
  };
  const clicked = [];
  let short = null;
  w.bg.toolHandlers.computer = async (args, control, request) => {
    clicked.push([args.action, args.modifiers]);
    if (short) request.fellShort = short;
    else if (clicked.length === 1) dialogs = [{ type: "confirm", message: "Sure?", answer: "OK" }];
    return { content: [{ type: "text", text: "ok" }] };
  };
  m = await w.ask("record_profile", { action: "play", tabId: 1, name: "Ask" }, 4000);
  const armed = hooked.filter((h) => "nextAnswer" in h).map((h) => h.nextAnswer);
  check("play: the recorded answer is given to that step's question only", same(armed, [[{ accept: true, promptText: null, question: "Sure?" }], null]) && /^Played "Ask": all 2 steps\.\n*[^]*confirm "Sure\?": answered OK/.test(answerText(m)), `${show(armed)} ${answerText(m)}`);
  check("play: a click's modifiers are held", same(clicked, [["left_click", undefined], ["left_click", "ctrl"]]), show(clicked));
  dialogs = [];
  clicked.length = 0;
  w.bg.toolHandlers.computer = async () => {
    dialogs = [{ type: "confirm", message: "Really? token=abcdefghijklmnop1234", answer: "Cancel" }];
    clicked.push(1);
    return { content: [{ type: "text", text: "ok" }] };
  };
  m = await w.ask("record_profile", { action: "play", tabId: 1, name: "Ask" }, 4000);
  check("play: a question it has no answer for stops it, quoted", isErr(m) && clicked.length === 1 && /at step 1 of 2: the page asked "Really\? /.test(answerText(m)), answerText(m));
  w.bg.toolHandlers.computer = async (args, control, request) => {
    request.fellShort = "<div> is on top of it and got the click instead";
    return { content: [{ type: "text", text: "Clicked" }] };
  };
  dialogs = [];
  m = await w.ask("record_profile", { action: "play", tabId: 1, name: "Ask" }, 4000);
  check("play: a step that didn't do what it should stops it", isErr(m) && /at step 1 of 2: <div> is on top of it and got the click instead\. No step was done/.test(answerText(m)), answerText(m));
  flow.steps[0].answers = ["text"];
  m = await w.ask("record_profile", { action: "play", tabId: 1, name: "Ask" }, 4000);
  check("play: a question the user answered with a text of their own is left to them", isErr(m) && /at step 1 of 2: this step needs the user's own input/.test(answerText(m)), answerText(m));
  flow.steps[0] = { action: "fill", target: anchor("Text"), tooLong: true };
  m = await w.ask("record_profile", { action: "play", tabId: 1, name: "Ask" }, 4000);
  check("play: stops at a text too long to keep", isErr(m) && /at step 1 of 2: this step's text is too long to be kept/.test(answerText(m)), answerText(m));
  w.local.data.profiles.pop();
  w.bg.toolHandlers.computer = computer;

  w.page((tabId, msg) => (msg.type === "findAnchor" ? { error: `no button "Go" on the page` } : undefined));
  m = await w.ask("record_profile", { action: "play", tabId: 1, name: "Mine" }, 8000);
  check("play: an element that doesn't come: stops after ~6 s, says where", isErr(m) && /^Stopped "Mine" at step 2 of 2: no button "Go" on the page\. Steps 1 to 1 were done\. Look at the page \(a screenshot\) and do the rest by hand\.\nFrom there:\n2\. click button "Go"$/.test(answerText(m)), answerText(m));

  // A step on a site the user blocked.
  w.ctx.chrome.storage.onChanged.emit({ blockedSites: { newValue: { domains: ["shop.example"] } } }, "local");
  w.tabs.get(1).url = "https://wiki.example/";
  w.bg.toolHandlers.navigate = async (args) => {
    w.tabs.get(1).url = args.url;
    return { content: [{ type: "text", text: "ok" }] };
  };
  m = await w.ask("record_profile", { action: "play", tabId: 1, name: "Search socks" }, 3000);
  check("play: stops on reaching a blocked site", isErr(m) && /at step 2 of 4: Tab 1 shows shop\.example, which is a site the user blocked/.test(answerText(m)), answerText(m));
  w.ctx.chrome.storage.onChanged.emit({ blockedSites: { newValue: {} } }, "local");

  m = await w.ask("record_profile", { action: "dance", tabId: 1 });
  check("record_profile: an unknown action -> refused", isErr(m), answerText(m));
}

// ---------------------------------------------------------------- a code entered with keys
{
  const w = await world();
  const box = { role: "textbox", name: "Code", tag: "input", css: "#otp" };
  let focus = { anchor: box, sensitive: true };
  w.page((tabId, msg) => (msg.type === "anchorOfFocus" ? focus : msg.type === "dispatchKeyEvent" ? {} : undefined));
  const last = () => w.p.claudeSteps.get(1)?.at(-1)?.step;
  await w.ask("computer", { tabId: 1, action: "key", text: "4 8 1 5" }, 3000);
  check("key: into a password or code field: the step doesn't hold them", same(last(), { action: "type", target: box, sensitive: true }) && !/4 8 1 5/.test(show(w.session.data.claudeSteps)), show(last()));
  await w.ask("computer", { tabId: 1, action: "key", text: "shift+Tab Enter" }, 3000);
  check("key: ...Tab, Enter and Escape are kept", same(last(), { action: "key", key: "shift+Tab Enter", target: box }), show(last()));
  focus = { anchor: box };
  await w.ask("computer", { tabId: 1, action: "key", text: "a b" }, 3000);
  check("key: ...and any in another field", last()?.key === "a b", show(last()));
  // A page that takes the keys itself: a PIN pad.
  for (const [pad, keys] of [[{}, "4 8 2 1"], [{}, "7"], [{}, "p i n"], [{ anchor: { role: "button", name: "OK", tag: "button", css: "#ok" }, field: false }, "4 8"]]) {
    focus = pad;
    await w.ask("computer", { tabId: 1, action: "key", text: keys }, 3000);
    const entry = w.p.claudeSteps.get(1).at(-1);
    check(`key: "${keys}" outside a field isn't kept`, (pad.anchor ? entry.step?.sensitive === true : entry.lost === true) && !JSON.stringify(entry).includes(keys), show(entry));
  }
  focus = {};
  await w.ask("computer", { tabId: 1, action: "key", text: "g i ArrowDown" }, 3000);
  check("key: ... a shortcut is", last()?.key === "g i ArrowDown", show(last()));
  focus = { anchor: box };
  // Typed on from an ordinary field into a password.
  let typed = 0;
  w.page((tabId, msg) => (msg.type === "typeChar" ? { inserted: true, editable: true, ...(++typed > 4 ? { sensitive: true } : {}) } : msg.type === "dispatchKeyEvent" && msg.key === "z" ? { sensitive: true } : undefined));
  await w.ask("computer", { tabId: 1, action: "type", text: "Ann\tpw" }, 5000);
  check("type: on into a password with a Tab: the step doesn't hold the text", same(last(), { action: "type", target: box, sensitive: true }) && !/tpw/.test(show(w.session.data.claudeSteps)), show(last()));
  await w.ask("computer", { tabId: 1, action: "key", text: "a Tab z" }, 3000);
  check("key: ... nor the keys", same(last(), { action: "type", target: box, sensitive: true }), show(last()));
}

// ================================================================ the recorder and the popup
{
  const w = await world();
  const a = (css, extra = {}) => ({ role: "button", name: css, tag: "button", css, ...extra });
  let r = await w.message({ type: "profiles:state" }, w.fromPage(1));
  check("popup messages: from a web page: ignored", r === undefined, show(r));
  r = await w.message({ type: "profiles:state" }, { id: "other-ext", url: "moz-extension://other/popup.html" });
  check("popup messages: from another add-on: ignored", r === undefined, show(r));

  w.tabs.get(1).active = true;
  w.tabs.get(1).url = "https://app.example/start";
  w.ctx.chrome.tabs.query = async () => [{ ...w.tabs.get(1) }];
  r = await w.message({ type: "profiles:record", tabId: 1 }, w.fromPopup);
  check("record: starts in a web page's tab", r?.ok === true, show(r));
  check("record: the page is told to record", w.sentToPage("record").some((k) => k[1] === 1 && k[2].on === true));
  r = await w.message({ type: "profiles:record", tabId: 2 }, w.fromPopup);
  check("record: one recording at a time", /Another recording is going on/.test(r?.error), show(r));
  r = await w.message({ type: "recordingState" }, w.fromPage(1));
  check("record: a page loaded in that tab learns it's being recorded", r?.recording === true, show(r));
  r = await w.message({ type: "recordingState" }, w.fromPage(2));
  check("record: ...and one in another tab that it isn't", r?.recording === false, show(r));

  const step = (s, tab = 1, frame = 0, clicks = 1) => w.message({ type: "recordStep", step: s, clicks }, w.fromPage(tab, frame));
  // Firefox loads a page for `by` (a page's address), or for the user.
  const load = (tabId, url, by) => {
    w.ctx.chrome.webRequest.onBeforeRequest.emit({ tabId, url, type: "main_frame", requestId: url, ...(by ? { originUrl: by } : {}) });
    w.ctx.chrome.tabs.onUpdated.emit(tabId, { url }, {});
  };
  const click = (css, clicks) => step({ action: "left_click", target: a(css) }, 1, 0, clicks);
  // One click, then a double-click; four in a row; two on different elements.
  await click("#one", 1);
  await click("#one", 1);
  await click("#one", 2);
  await step({ action: "double_click", target: a("#one") });
  for (const n of [1, 2]) await click("#plus", n);
  await step({ action: "double_click", target: a("#plus") });
  for (const n of [3, 4]) await click("#plus", n);
  await click("#x", 1);
  await click("#y", 2);
  await step({ action: "double_click", target: a("#y") });
  await step({ action: "fill", target: a("#q", { role: "textbox", tag: "input" }), value: "a" });
  await step({ action: "fill", target: a("#q", { role: "textbox", tag: "input" }), value: "ab" });
  await step({ action: "left_click", target: a("#two") }, 2);
  await step({ action: "left_click", target: a("#three") }, 1, 4);
  await step({ action: "left_click" });
  await step({ action: "fill", target: a("#pw", { role: "textbox", tag: "input", type: "password" }), sensitive: true, value: "hunter2" });
  // Only a page the user opens themselves (the address bar): not one a page
  // loads, however late, nor an address an app gives itself.
  await w.settle(5000);
  load(1, "https://app.example/orders/1234", "https://app.example/start");
  w.ctx.chrome.tabs.onUpdated.emit(1, { url: "https://app.example/orders/1234#tab" }, {});
  load(2, "https://other.example/");
  load(1, "https://app.example/typed");
  w.ctx.chrome.tabs.onUpdated.emit(1, { url: "https://app.example/typed" }, {});
  w.ctx.chrome.tabs.onUpdated.emit(1, { url: "about:blank" }, {});
  await w.settle(10);
  const badges = [];
  w.chrome.action = { setBadgeText: async (b) => badges.push(b), setBadgeBackgroundColor: async () => {} };
  w.ctx.chrome.tabs.onUpdated.emit(1, { status: "loading" }, {});
  w.ctx.chrome.tabs.onUpdated.emit(2, { status: "loading" }, {});
  check("record: REC is put back on with each page (Firefox takes it off)", same(badges, [{ tabId: 1, text: "REC" }]), show(badges));
  r = await w.message({ type: "profiles:state" }, w.fromPopup);
  check("state: recording here, with the step count", r?.recording?.here === true && r.recording.steps === 12 && r.recording.note === "", show(r?.recording));
  await w.message({ type: "recordLeftOut", what: "frames" }, w.fromPage(2));
  r = await w.message({ type: "profiles:state" }, w.fromPopup);
  check("state: a frame used in another tab says nothing", r?.recording?.note === "", show(r?.recording));
  await w.message({ type: "recordLeftOut", what: "steps" }, w.fromPage(1));
  await w.message({ type: "recordLeftOut", what: "frames" }, w.fromPage(1));
  r = await w.message({ type: "profiles:state" }, w.fromPopup);
  check("state: one used in this tab: what's done there isn't recorded", /what's done inside frames isn't recorded/.test(r?.recording?.note), show(r?.recording));
  r = await w.message({ type: "profiles:stopRecording", save: true, name: "  " }, w.fromPopup);
  check("stop and save: a name is needed", /Give the profile a name/.test(r?.error), show(r));
  r = await w.message({ type: "profiles:stopRecording", save: true, name: "Flow", description: "Does it" }, w.fromPopup);
  const p = w.local.data.profiles?.[0];
  check("stop and save: saved, by the user", r?.ok && /inside frames isn't recorded/.test(r.note) && p?.by === "user" && p.name === "Flow", show(r));
  check("recorded: start page, a click and a double-click (its two clicks merged), four quick clicks as four, two on different elements as two, the field's last value, the password without its value, the typed URL",
    same(p?.steps.map((s) => [s.action, s.target?.css || s.url, s.value ?? (s.sensitive ? "*" : null)]),
      [["navigate", "https://app.example/start", null], ["left_click", "#one", null], ["double_click", "#one", null], ...["#plus", "#plus", "#plus", "#plus", "#x", "#y"].map((css) => ["left_click", css, null]), ["fill", "#q", "ab"], ["fill", "#pw", "*"], ["navigate", "https://app.example/typed", null]]),
    show(p?.steps));
  check("recorded: other tabs, frames and junk steps left out", !JSON.stringify(p).includes("#two") && !JSON.stringify(p).includes("#three"));
  check("recorded: a password's value never stored", !JSON.stringify(w.local.data).includes("hunter2") && !JSON.stringify(w.session.data).includes("hunter2"));
  check("stop: the page is told to stop recording", w.sentToPage("record").some((k) => k[1] === 1 && k[2].on === false));
  r = await w.message({ type: "profiles:stopRecording", save: false }, w.fromPopup);
  check("stop: nothing recording -> says so", /Nothing is being recorded/.test(r?.error), show(r));
  w.tabs.get(1).url = "about:addons";
  r = await w.message({ type: "profiles:record", tabId: 1 }, w.fromPopup);
  check("record: not in a Firefox page", /Only web pages can be recorded/.test(r?.error), show(r));

  // Only in tabs Claude can use: tab 2 is the user's, not shared.
  w.tabs.get(2).url = "https://mine.example/";
  w.ctx.chrome.tabs.query = async () => [{ ...w.tabs.get(2) }];
  r = await w.message({ type: "profiles:state" }, w.fromPopup);
  check("state: an unshared web tab -> not Claude's, shareable", r?.tab?.claude === false && r.tab.shareable === true, show(r?.tab));
  r = await w.message({ type: "profiles:record", tabId: 2 }, w.fromPopup);
  check("record: refused in a tab that isn't shared", /isn't shared with Claude: share it first/.test(r?.error) && !w.sentToPage("record").some((k) => k[1] === 2), show(r));
  r = await w.message({ type: "profiles:share", tabId: 2 }, { id: "ext-id", url: "https://evil.example/" });
  check("share: not from a web page", r === undefined && !w.bg.sharedTabs.has(2), show(r));
  r = await w.message({ type: "profiles:share", tabId: 2 }, w.fromPopup);
  check("share: the popup's button shares the tab", r?.ok === true && w.bg.sharedTabs.has(2), show(r));
  r = await w.message({ type: "profiles:share", tabId: 2 }, w.fromPopup);
  check("share: again -> still fine", r?.ok === true, show(r));
  r = await w.message({ type: "profiles:state" }, w.fromPopup);
  check("state: now Claude's", r?.tab?.claude === true && r.tab.shared === true, show(r?.tab));
  r = await w.message({ type: "profiles:unshare", tabId: 2 }, { id: "ext-id", url: "https://evil.example/" });
  check("unshare: not from a web page", r === undefined && w.bg.sharedTabs.has(2), show(r));
  r = await w.message({ type: "profiles:unshare", tabId: 2 }, w.fromPopup);
  check("unshare: the popup's button stops sharing", r?.ok === true && !w.bg.sharedTabs.has(2), show(r));
  r = await w.message({ type: "profiles:state" }, w.fromPopup);
  check("state: unshared again", r?.tab?.claude === false && r.tab.shared === false, show(r?.tab));
  await w.message({ type: "profiles:unshare", tabId: 1 }, w.fromPopup);
  check("unshare: a tab in Claude's group stays Claude's", w.bg.ownTabs.has(1));
  w.ctx.chrome.tabs.query = async () => [{ ...w.tabs.get(1) }];
  r = await w.message({ type: "profiles:state" }, w.fromPopup);
  check("state: Claude's own tab isn't 'shared'", r?.tab?.claude === true && r.tab.shared === false, show(r?.tab));
  w.ctx.chrome.tabs.query = async () => [{ ...w.tabs.get(2) }];
  await w.message({ type: "profiles:share", tabId: 2 }, w.fromPopup);
  r = await w.message({ type: "profiles:record", tabId: 2 }, w.fromPopup);
  check("record: works once shared", r?.ok === true, show(r));
  await step({ action: "left_click", target: a("#a") }, 2);
  await w.bg.unshareTab(2);
  await step({ action: "left_click", target: a("#b") }, 2);
  load(2, "https://mine.example/typed");
  await w.settle(10);
  r = await w.message({ type: "profiles:state" }, w.fromPopup);
  check("record: unshared meanwhile -> paused, steps not kept", r?.recording?.paused === true && r.recording.steps === 2, show(r?.recording));
  w.bg.sharedTabs.add(2);
  await step({ action: "left_click", target: a("#c") }, 2);
  r = await w.message({ type: "profiles:state" }, w.fromPopup);
  check("record: shared again -> goes on", r?.recording?.paused === false && r.recording.steps === 3, show(r?.recording));
  for (let i = 0; i < 198; i++) await step({ action: "left_click", target: a(`#n${i}`) }, 2);
  r = await w.message({ type: "profiles:state" }, w.fromPopup);
  check("record: the 201st step isn't kept, and it's said", r?.recording?.steps === 200 && /^Only the first 200 steps are kept/.test(r.recording.note), show(r?.recording));
  await w.message({ type: "profiles:stopRecording", save: false }, w.fromPopup);

  // What a step replaces, and what's added to the last one.
  await w.message({ type: "profiles:record", tabId: 2 }, w.fromPopup);
  const says = (msg) => w.message(msg, w.fromPage(2));
  const box = (css, extra = {}) => a(css, { role: "textbox", tag: "input", ...extra });
  const steps = () => w.local.data.profileRecording.steps.slice(1).map((s) => [s.action, s.target?.css ?? s.url ?? s.key, ...["value", "repeat", "modifiers", "answers", "tooLong"].filter((k) => k in s).map((k) => s[k])]);
  await says({ type: "recordStep", step: { action: "fill", target: box("", { name: "Name" }), value: "Ann" } });
  await says({ type: "recordStep", step: { action: "fill", target: box("", { name: "Town" }), value: "Oslo" } });
  await says({ type: "recordStep", step: { action: "fill", target: box("", { name: "Town", nth: 1 }), value: "Bergen" } });
  check("record: fields without a path are told apart by name and number", same(steps().map((s) => s[2]), ["Ann", "Oslo", "Bergen"]), show(steps()));
  await says({ type: "recordStep", step: { action: "left_click", target: a("#label"), modifiers: "ctrl" } });
  await says({ type: "recordAnswer", answer: "ok" });
  await says({ type: "recordAnswer", answer: "my secret" });
  await says({ type: "recordStep", instead: true, step: { action: "fill", target: box("#box", { type: "checkbox" }), value: "true" } });
  check("record: a checkbox's value takes the place of the click on its label, with the answer given to it; no other text", same(steps().at(-1), ["fill", "#box", "true", ["ok"]]) && steps().length === 4, show(steps()));
  await says({ type: "recordStep", step: { action: "fill", target: box("#ed"), value: "one" } });
  await says({ type: "recordStep", step: { action: "left_click", target: a("#bold"), modifiers: "ctrl+shift" } });
  await says({ type: "recordStep", again: true, step: { action: "fill", target: box("#ed"), value: "one two" } });
  check("record: an editor written in again: once, with all its text; a click's modifiers are kept", same(steps().slice(4), [["left_click", "#bold", "ctrl+shift"], ["fill", "#ed", "one two"]]), show(steps()));
  for (let i = 0; i < 3; i++) await says({ type: "recordStep", step: { action: "key", key: "ArrowDown", target: box("#q") } });
  for (let i = 0; i < 2; i++) await says({ type: "recordStep", step: { action: "key", key: "Enter", target: box("#q") } });
  check("record: an arrow key pressed three times is one step; Enter isn't", same(steps().slice(6), [["key", "#q", 3], ["key", "#q"], ["key", "#q"]]), show(steps()));
  w.ctx.chrome.webRequest.onBeforeRequest.emit({ tabId: 2, url: "https://mine.example/typed", type: "main_frame", requestId: "late" });
  w.ctx.chrome.tabs.onUpdated.emit(2, { url: "https://mine.example/app/given-before" }, {});
  w.ctx.chrome.tabs.onUpdated.emit(2, { url: "https://mine.example/typed" }, {});
  await w.settle(10);
  check("record: a page the user opens, though the one before still gave itself an address", same(steps().at(-1), ["navigate", "https://mine.example/typed"]), show(steps()));
  await says({ type: "recordStep", step: { action: "navigate", url: "https://mine.example/typed" } });
  check("record: a page both noticed and told is one step", steps().filter((s) => s[0] === "navigate").length === 1, show(steps()));
  w.ctx.chrome.tabs.onUpdated.emit(2, { url: "https://mine.example/late" }, {});
  w.ctx.chrome.webRequest.onBeforeRequest.emit({ tabId: 2, url: "https://mine.example/late", type: "main_frame", requestId: "later" });
  await w.settle(10);
  check("record: one whose request is told after the tab got there", same(steps().at(-1), ["navigate", "https://mine.example/late"]), show(steps()));
  const told = steps().length;
  w.ctx.chrome.tabs.onUpdated.emit(2, { url: "https://mine.example/linked" }, {});
  w.ctx.chrome.webRequest.onBeforeRequest.emit({ tabId: 2, url: "https://mine.example/linked", originUrl: "https://mine.example/late", type: "main_frame", requestId: "link" });
  await w.settle(10);
  check("... but not a link's", steps().length === told, show(steps()));
  await says({ type: "recordStep", step: { action: "fill", target: box("#long"), value: "x".repeat(10001) } });
  await says({ type: "recordLeftOut", what: "editors" });
  r = await w.message({ type: "profiles:state" }, w.fromPopup);
  check("record: a text that's too long, and an editor that held something: said", steps().at(-1)[2] === true && /^You wrote in an editor that already held something.* A text of more than 10000 characters isn't kept/.test(r?.recording?.note), show(r?.recording));

  // Keys outside text fields: an app's shortcuts, or a text.
  const press = (keys) => Promise.all([...keys].map((key) => says({ type: "recordStep", step: { action: "key", key } })));
  const keysNow = () => w.local.data.profileRecording.steps.filter((s) => s.action === "key" && !s.target).map((s) => s.key + (s.repeat || ""));
  await press("gi");
  await w.settle(4000);
  await press("jjj");
  check("record: a few letters outside a field are shortcuts; one again and again is one step", same(keysNow(), ["g", "i", "j3"]), show(keysNow()));
  await w.settle(4000);
  await press("hunter2");
  await w.settle(4000);
  await press("a1");
  r = await w.message({ type: "profiles:state" }, w.fromPopup);
  check("record: a text or a digit typed there isn't kept, and it's said", same(keysNow(), ["g", "i", "j3"]) && /You typed where there's no text field/.test(r?.recording?.note), `${show(keysNow())} ${show(r?.recording)}`);
  w.ctx.chrome.tabs.onCreated.emit({ id: 77, openerTabId: 2, url: "about:blank" });
  await w.settle(10);
  r = await w.message({ type: "profiles:state" }, w.fromPopup);
  check("record: a tab opened from the recorded one: what's done there isn't recorded", /A new tab was opened from this one/.test(r?.recording?.note), show(r?.recording));

  // An update of the add-on waits for it, and it outlasts one.
  const reloads = () => w.calls.filter((k) => k[0] === "runtime.reload").length;
  w.ctx.chrome.runtime.onUpdateAvailable.emit({});
  await w.settle(5000);
  check("update: waits for a recording", reloads() === 0);
  const stored = structuredClone(w.local.data);
  await w.message({ type: "profiles:stopRecording", save: false }, w.fromPopup);
  vm.runInContext("userPlaybacks", w.ctx).set(2, { tabId: 2 });
  await w.settle(5000);
  check("update: ... and for a profile the user plays", reloads() === 0);
  vm.runInContext("userPlaybacks", w.ctx).delete(2);
  vm.runInContext("reloadIfIdle()", w.ctx);
  await w.settle(5000);
  check("update: then it's applied", reloads() === 1, reloads());
  const after = await world({ local: stored, own: [2] });
  r = await after.message({ type: "recordingState" }, after.fromPage(2));
  check("record: goes on after the add-on was reloaded", r?.recording === true && vm.runInContext("recording.steps.length", after.ctx) === stored.profileRecording.steps.length, show(r));
  after.ctx.chrome.runtime.onStartup.emit();
  await after.settle(20);
  r = await after.message({ type: "recordingState" }, after.fromPage(2));
  const kept = await after.message({ type: "profiles:state" }, after.fromPopup);
  check("record: ... after Firefox was closed, another tab with that number isn't recorded, and the steps can be saved", r?.recording === false && /Firefox was closed since/.test(kept?.recording?.note) && (await after.message({ type: "profiles:stopRecording", save: true, name: "Kept" }, after.fromPopup))?.ok === true && after.local.data.profiles.some((x) => x.name === "Kept"), show(kept?.recording));

  w.tabs.get(2).url = "about:config";
  r = await w.message({ type: "profiles:share", tabId: 3 }, w.fromPopup);
  check("share: a tab that can't be shared -> says so", /can't be shared/.test(r?.error), show(r));

  // Export, import.
  r = await w.message({ type: "profiles:export" }, w.fromPopup);
  const exported = JSON.parse(r?.json || "{}");
  check("export: a JSON file with the profiles", exported.version === 1 && exported.profiles?.[0]?.name === "Flow", show(exported));
  r = await w.message({ type: "profiles:import", json: "not json" }, w.fromPopup);
  check("import: not JSON -> says so", /not JSON/.test(r?.error), show(r));
  r = await w.message({ type: "profiles:import", json: JSON.stringify({ profiles: [{ name: "x", steps: [{ action: "navigate", url: "file:///etc/passwd" }] }] }) }, w.fromPopup);
  check("import: steps that aren't allowed (file: URLs) -> nothing imported", /No profiles found/.test(r?.error), show(r));
  r = await w.message({ type: "profiles:import", json: JSON.stringify({ profiles: [...exported.profiles, { name: "New one", by: "claude", steps: [{ action: "navigate", url: "https://n.example/" }, { action: "key", key: "Escape", repeat: 500 }] }] }) }, w.fromPopup);
  check("import: a name already taken is skipped, a new one added", r?.added === 1 && r.skipped === 1, show(r));
  const imported = w.local.data.profiles.find((x) => x.name === "New one");
  check("import: repeat capped at 100, author kept", imported?.steps[1]?.repeat === 100 && imported.by === "claude", show(imported));
  r = await w.message({ type: "profiles:delete", id: imported?.id }, w.fromPopup);
  check("delete: removed", r?.ok && !w.local.data.profiles.some((x) => x.name === "New one"));
}

// ================================================================ the user playing a profile (popup)
{
  const w = await world();
  w.local.data.profiles = [{ id: "p1", name: "Fill form", by: "user", created: 1, steps: [
    { action: "fill", target: { role: "textbox", name: "Name", tag: "input", css: "#name" }, value: "Ann" },
    { action: "fill", target: { role: "textbox", name: "City", tag: "input", css: "#city" }, value: "Oslo" },
  ] }];
  const set = [];
  w.page((tabId, msg) => {
    if (msg.type === "findAnchor") return { ref: `ref_ab_${msg.anchor.css.slice(1)}` };
    if (msg.type === "setFormValue") {
      set.push([tabId, msg.ref, msg.value]);
      return { result: { success: true, value: msg.value } };
    }
  });
  // Tab 2 is the user's own: not until it's shared.
  let r = await w.message({ type: "profiles:play", id: "p1", tabId: 2 }, w.fromPopup);
  await w.settle(500);
  check("user play: refused in a tab that isn't shared", /isn't shared with Claude: share it first/.test(r?.error) && set.length === 0, show(r));
  w.share(2);
  r = await w.message({ type: "profiles:play", id: "p1", tabId: 2 }, w.fromPopup);
  check("user play: starts once shared", r?.ok === true, show(r));
  await w.settle(500);
  check("user play: runs in the shared tab", same(set, [[2, "ref_ab_name", "Ann"], [2, "ref_ab_city", "Oslo"]]), show(set));
  check("user play: shows the glow with what's playing", w.sentToPage("glow").some((k) => k[1] === 2 && /^Playing "Fill form" \(step \d of 2\)$/.test(k[2].label || "")), show(w.sentToPage("glow").map((k) => k[2])));
  w.ctx.chrome.tabs.query = async () => [{ ...w.tabs.get(2) }];
  r = await w.message({ type: "profiles:state" }, w.fromPopup);
  check("user play: the popup shows how it went", r?.lastPlay?.text === 'Played "Fill form": all 2 steps.', show(r?.lastPlay));
  // Stop while it plays.
  let release;
  w.page((tabId, msg) => (msg.type === "setFormValue" ? new Promise((res) => { release = () => res({ result: { success: true, value: msg.value } }); }) : undefined));
  r = await w.message({ type: "profiles:play", id: "p1", tabId: 2 }, w.fromPopup);
  await w.settle(100);
  r = await w.message({ type: "profiles:play", id: "p1", tabId: 2 }, w.fromPopup);
  check("user play: one at a time in a tab", /already playing/.test(r?.error), show(r));
  await w.message({ type: "userStop" }, w.fromPage(2));
  release?.();
  await w.settle(200);
  r = await w.message({ type: "profiles:state" }, w.fromPopup);
  check("user play: Stop on the glow stops it", r?.lastPlay?.text === 'Stopped "Fill form".' && !r.playing, show(r));
  check("user play: a Stop with nothing of Claude's running isn't kept for Claude's next call", !w.p.stoppedTabs.has(2));

  // Unshared while it plays: it stops there.
  release = null;
  const sentBefore = w.sentToPage("setFormValue").length;
  r = await w.message({ type: "profiles:play", id: "p1", tabId: 2 }, w.fromPopup);
  await w.settle(100);
  await w.bg.unshareTab(2);
  release?.();
  await w.settle(300);
  r = await w.message({ type: "profiles:state" }, w.fromPopup);
  check("user play: unsharing the tab stops it, said plainly",
    r?.lastPlay?.text === `Stopped "Fill form" at step 2 of 2: the tab isn't shared with Claude anymore.` && !r.playing, show(r?.lastPlay));
  const sentNow = w.sentToPage("setFormValue").slice(sentBefore);
  check("user play: ...and the second field wasn't filled", sentNow.length === 1 && sentNow[0][2].ref === "ref_ab_name", show(sentNow.map((k) => k[2].ref)));

  // The user's own profile on a site they blocked for Claude.
  w.share(2);
  w.ctx.chrome.storage.onChanged.emit({ blockedSites: { newValue: { domains: ["bank.example"] } } }, "local");
  w.local.data.profiles = [{ id: "p3", name: "Bank", by: "user", created: 1, steps: [{ action: "navigate", url: "https://bank.example/" }] }];
  r = await w.message({ type: "profiles:play", id: "p3", tabId: 2 }, w.fromPopup);
  await w.settle(11000);
  r = await w.message({ type: "profiles:state" }, w.fromPopup);
  check("user play: goes to a site they blocked for Claude", r?.lastPlay?.text === 'Played "Bank": all 1 steps.' && w.tabs.get(2).url === "https://bank.example/", show(r?.lastPlay));
  w.ctx.chrome.storage.onChanged.emit({ blockedSites: { newValue: {} } }, "local");
  w.tabs.get(2).url = "https://example.com/";

  // A step that needs the user's own input: the popup says so to the user.
  w.local.data.profiles = [{ id: "p2", name: "Sign in", by: "user", created: 1, steps: [
    { action: "fill", target: { role: "textbox", name: "Password", tag: "input", css: "#pw", type: "password" }, sensitive: true },
  ] }];
  w.page((tabId, msg) => (msg.type === "setFormValue" ? { result: { success: true, value: msg.value } } : undefined));
  r = await w.message({ type: "profiles:play", id: "p2", tabId: 2 }, w.fromPopup);
  await w.settle(300);
  r = await w.message({ type: "profiles:state" }, w.fromPopup);
  check("user play: a password step -> the user is told to do it themselves, no Claude wording",
    /^Stopped "Sign in" at step 1 of 1: .*needs your own input, which profiles don't keep\. Do it yourself, then the rest\.$/.test(r?.lastPlay?.text || "") && !/request_user_action|screenshot/.test(r.lastPlay.text), show(r?.lastPlay));
}

// ================================================================ profiles: two things at once, other tabs
{
  const w = await world({ own: [1, 9] });
  const target = (name) => ({ role: "button", name, tag: "button", css: `#${name}` });
  const profile = (id, name, steps) => ({ id, name, by: "user", created: 1, steps });
  const state = async () => w.message({ type: "profiles:state" }, w.fromPopup);
  w.ctx.chrome.tabs.query = async () => [{ ...w.tabs.get(1) }];
  const clicks = [];
  let found = () => ({ ref: "ref_ab_1" });
  w.page((tabId, msg) => {
    if (msg.type === "findAnchor") return found(tabId, msg);
    if (msg.type === "setFormValue") clicks.push([tabId, msg.value]);
    if (msg.type === "setFormValue") return { result: { success: true, value: msg.value, anchor: target("x") } };
    if (msg.type === "pageChanged") return { changed: true };
  });
  const fill = (name, value) => ({ action: "fill", target: target(name), value });

  // Play pressed twice.
  w.local.data.profiles = [profile("p1", "Twice", [fill("a", "1"), fill("b", "2")])];
  const both = [w.message({ type: "profiles:play", id: "p1", tabId: 1 }, w.fromPopup), w.message({ type: "profiles:play", id: "p1", tabId: 1 }, w.fromPopup)];
  const answers = await Promise.all(both);
  await w.settle(1000);
  check("Play pressed twice: played once", answers.filter((a) => a?.ok).length === 1 && answers.some((a) => /already playing/.test(a?.error)) && same(clicks, [[1, "1"], [1, "2"]]), `${show(answers)} ${show(clicks)}`);
  let r = await w.message({ type: "profiles:play", id: "gone", tabId: 1 }, w.fromPopup);
  check("one that can't start doesn't keep the tab", /gone/.test(r?.error) && !w.p.userPlaybacks.size, show(r));
  await w.message({ type: "profiles:stopPlaying", tabId: 1 }, w.fromPopup);
  check("the popup's Stop after it's over: nothing is kept for Claude's next call", !w.p.stoppedTabs.size);

  // A site the user blocked comes up between looking for the element and acting.
  w.ctx.chrome.storage.onChanged.emit({ blockedSites: { newValue: { domains: ["bank.example"] } } }, "local");
  clicks.length = 0;
  found = () => {
    w.tabs.get(1).url = "https://bank.example/";
    return { ref: "ref_ab_1" };
  };
  let m = await w.ask("record_profile", { action: "play", tabId: 1, name: "Twice" }, 2000);
  check("a blocked site that comes up during a step: stops before acting there", isErr(m) && /Stopped "Twice" at step 1 of 2: .*bank\.example/.test(answerText(m)) && !clicks.length, `${answerText(m)} ${show(clicks)}`);
  w.ctx.chrome.storage.onChanged.emit({ blockedSites: { newValue: {} } }, "local");
  w.tabs.get(1).url = "https://example.com/";
  found = () => ({ ref: "ref_ab_1" });

  // Changes at the same moment.
  await Promise.all(["A", "B", "C"].map((name) => w.ctx.storeProfile(w.ctx.cleanProfile(profile("", name, [fill("a", "1")])))).concat(w.message({ type: "profiles:delete", id: "p1" }, w.fromPopup)));
  check("profiles saved and deleted at the same moment: every change is kept", same(w.local.data.profiles.map((p) => p.name).sort(), ["A", "B", "C"]), show(w.local.data.profiles.map((p) => p.name)));
  const { get } = w.local;
  w.local.get = async () => { throw new Error("disk"); };
  const failed = await w.ctx.storeProfile(w.ctx.cleanProfile(profile("", "D", [fill("a", "1")]))).then(() => null, (err) => err);
  w.local.get = get;
  check("a list that can't be read isn't written over", failed && w.local.data.profiles.length === 3, show(w.local.data.profiles.length));

  // A name the user has already.
  const record = async () => {
    await w.message({ type: "profiles:record", tabId: 1 }, w.fromPopup);
    await w.message({ type: "recordStep", step: { action: "left_click", target: target("new") } }, w.fromPage(1));
  };
  const save = (extra) => w.message({ type: "profiles:stopRecording", save: true, name: " a", ...extra }, w.fromPopup);
  const stored = () => w.local.data.profiles.find((p) => p.name.toLowerCase() === "a");
  await record();
  r = await save();
  check("a recording under a name the user has: asked first, nothing replaced", r?.clash === true && /already have a profile called "a"\. Save again to replace it/.test(r.error) && stored().steps[0].action === "fill" && (await state()).recording, show(r));
  r = await save({ replace: true });
  check("... saved again: replaced", r?.ok && stored().steps.at(-1).action === "left_click" && w.local.data.profiles.length === 3, show(r));

  // Another add-on reopens the tab's page in a new one (a container add-on).
  const reopen = (from, to, url, groupId = w.tabs.get(from).groupId) => {
    const old = w.tabs.get(from);
    w.ctx.chrome.webRequest.onBeforeRequest.emit({ tabId: from, url, type: "main_frame", requestId: `r${from}`, cookieStoreId: "firefox-default" });
    w.tabs.delete(from);
    w.ctx.chrome.tabs.onRemoved.emit(from, { windowId: old.windowId, isWindowClosing: false });
    const tab = { ...old, id: to, url, groupId, cookieStoreId: "firefox-container-1", openerTabId: from };
    w.tabs.set(to, tab);
    w.ctx.chrome.tabs.onCreated.emit({ ...tab });
  };
  clicks.length = 0;
  let moved = false;
  w.local.data.profiles = [profile("p2", "Moves", [fill("a", "1"), { ...fill("b", "2"), wait: "page" }])];
  const { form_input: real } = w.bg.toolHandlers;
  w.bg.toolHandlers.form_input = async (args, ...rest) => {
    const result = await real(args, ...rest);
    if (!moved) {
      moved = true;
      reopen(1, 31, "https://www.facebook.com/");
    }
    return result;
  };
  m = await w.ask("record_profile", { action: "play", tabId: 1, name: "Moves" }, 20000);
  check("a page reopened in another tab: the profile goes on there", !isErr(m) && /^Played "Moves": all 2 steps\./.test(answerText(m)) && /Tab 1 is now tab 31/.test(answerText(m)) && same(clicks, [[1, "1"], [31, "2"]]), `${answerText(m)} ${show(clicks)}`);
  w.bg.toolHandlers.form_input = real;

  // Reopened between finding a field and typing in it; an alert there.
  const typed = [];
  const looked = [];
  const hooks = [];
  const { computer } = w.bg.toolHandlers;
  w.bg.toolHandlers.computer = async (args) => {
    typed.push([args.tabId, args.text]);
    return { content: [{ type: "text", text: "Typed" }] };
  };
  let focus = (tabId) => {
    if (tabId !== 31) return { focused: true };
    reopen(31, 41, "https://www.facebook.com/typing");
    throw new Error("no receiver");
  };
  w.page((tabId, msg) => {
    if (msg.type === "findAnchor") return looked.push(tabId), { ref: `ref_ab_${looked.length}` };
    if (msg.type === "focusRef") return focus(tabId, msg);
  });
  w.handlers.pageHooks = (settings, { tabId }) => {
    hooks.push([tabId, settings]);
    const alert = tabId === 41 && typed.length && !hooks.told;
    if (alert) hooks.told = true;
    return { dialogs: alert ? [{ type: "alert", message: "Payment declined", answer: "OK" }] : [], dropped: 0 };
  };
  w.local.data.profiles = [profile("p4", "Types", [{ action: "type", target: target("a"), text: "my address", answers: ["ok"], questions: ["Sure?"] }])];
  m = await w.ask("record_profile", { action: "play", tabId: 31, name: "Types" }, 30000);
  check("reopened before typing: the field is looked up again there", !isErr(m) && same(typed, [[41, "my address"]]) && same(looked, [31, 41]), `${answerText(m)} ${show(typed)} ${show(looked)}`);
  check("... the page there is given the step's answers", hooks.some(([tabId, s]) => tabId === 41 && s.nextAnswer?.[0]?.question === "Sure?"), show(hooks));
  check("... and Claude is told what it opened", /Payment declined/.test(answerText(m)) && /Tab 31 is now tab 41/.test(answerText(m)), answerText(m));
  focus = () => ({ focused: false });
  typed.length = 0;
  m = await w.ask("record_profile", { action: "play", tabId: 41, name: "Types" }, 30000);
  check("a field that's gone again each time: nothing is typed", isErr(m) && /the page kept changing/.test(answerText(m)) && !typed.length, answerText(m));
  w.bg.toolHandlers.computer = computer;

  // What's under way moves with the tab, before its new page asks anything.
  const nextAnswers = vm.runInContext("nextPageAnswers", w.ctx);
  const working = vm.runInContext("workingTabs", w.ctx);
  const request = { deadline: w.clock.now() + 200000 };
  const given = { answers: [{ accept: true, promptText: null, question: "Go on?" }], until: w.clock.now() + 20000 };
  nextAnswers.set(41, given);
  working.set(41, new Set([request]));
  hooks.length = 0;
  reopen(41, 51, "https://www.facebook.com/asks");
  await w.settle(50);
  const first = hooks.find(([tabId, s]) => tabId === 51 && s.nextAnswer);
  check("a page's recorded answers go with it to the new tab", first?.[1].nextAnswer[0].question === "Go on?" && !nextAnswers.has(41) && !nextAnswers.has(51), show(hooks));
  check("... as does the call working there, so its dialogs are answered until that's over", working.get(51)?.has(request) && !working.has(41) && w.ctx.dialogDeadline(51, "shared") > w.clock.now() + 190000);
  working.delete(51);

  // The new page starts while the tab is being taken over: the answers wait.
  nextAnswers.set(51, { ...given, until: w.clock.now() + 20000 });
  hooks.length = 0;
  w.p.stoppedTabs.add(51);
  w.ctx.chrome.tabs.group = async ({ groupId, tabIds }) => {
    await new Promise((resolve) => w.ctx.setTimeout(resolve, 20));
    for (const id of tabIds) w.tabs.get(id).groupId = groupId ?? 7;
    return groupId ?? 7;
  };
  reopen(51, 52, "https://www.facebook.com/early", -1);
  w.message({ type: "pageStarted" }, { ...w.fromPage(52), url: "https://www.facebook.com/early" });
  await w.settle(50);
  check("... and isn't hooked a second time, without them", hooks.filter(([tabId, s]) => tabId === 52 && !s.subframes).length === 1, show(hooks));
  check("a page that starts before its tab is Claude's again still gets the answers", hooks.some(([tabId, s]) => tabId === 52 && s.nextAnswer?.[0].question === "Go on?"), show(hooks));
  hooks.length = 0;
  vm.runInContext("takingOver", w.ctx).set(52, Promise.resolve("https://www.facebook.com/early"));
  w.message({ type: "pageStarted" }, { ...w.fromPage(52), url: "https://www.facebook.com/hop" });
  await w.settle(50);
  vm.runInContext("takingOver", w.ctx).delete(52);
  check("... but one it went on to at once is hooked too", hooks.some(([tabId]) => tabId === 52), show(hooks));
  check("a Stop waiting for the next call goes with the tab", w.p.stoppedTabs.has(52) && !w.p.stoppedTabs.has(51));
  m = await w.ask("get_page_text", { tabId: 51 });
  check("... and stops that call", isErr(m) && /pressed Stop/.test(answerText(m)), answerText(m));
  nextAnswers.set(52, { ...given, until: w.clock.now() - 1 });
  hooks.length = 0;
  w.message({ type: "pageStarted" }, w.fromPage(52));
  await w.settle(50);
  check("answers whose time is over aren't given to a later page", hooks.length && !hooks.some(([, s]) => s.nextAnswer) && !nextAnswers.size, show(hooks));

  // Stop pressed while a call that did its work is finishing.
  w.tool("computer", async () => ({ content: [{ type: "text", text: "Clicked" }] }));
  w.handlers.pageHooks = async () => {
    await new Promise((resolve) => w.ctx.setTimeout(resolve, 1000));
    return { dialogs: [], dropped: 0 };
  };
  const late = w.call("computer", { tabId: 52, action: "left_click", ref: "ref_ab_1" });
  await w.settle(1500);
  w.ctx.stopTab(52);
  await w.settle(3000);
  check("Stop as a call ends: that call's answer stands", /Clicked/.test(answerText(late.answer())) && !isErr(late.answer()), answerText(late.answer()));
  w.handlers.pageHooks = () => ({ dialogs: [], dropped: 0 });
  m = await w.ask("computer", { tabId: 52, action: "left_click", ref: "ref_ab_1" });
  check("... and the next one is stopped", isErr(m) && /pressed Stop/.test(answerText(m)), answerText(m));
  m = await w.ask("computer", { tabId: 52, action: "left_click", ref: "ref_ab_1" });
  check("... only that one", !isErr(m), answerText(m));

  // One press that stops two calls is told once.
  w.tool("computer", async (args, control, request) => {
    if (args.slow) await w.ctx.waitFor(request, 20000);
    return { content: [{ type: "text", text: "Clicked" }] };
  });
  w.handlers.pageHooks = async (settings) => {
    await new Promise((resolve) => w.ctx.setTimeout(resolve, 1000));
    return { dialogs: [], dropped: 0 };
  };
  const ending = w.call("computer", { tabId: 52, action: "left_click" });
  const going = w.call("computer", { tabId: 52, action: "left_click", slow: true });
  await w.settle(1500);
  w.ctx.stopTab(52);
  await w.settle(4000);
  w.handlers.pageHooks = () => ({ dialogs: [], dropped: 0 });
  m = await w.ask("computer", { tabId: 52, action: "left_click" });
  check("a Stop that one of two calls told of isn't told again", /pressed Stop/.test(answerText(going.answer())) && /Clicked/.test(answerText(ending.answer())) && !isErr(m), `${answerText(going.answer())} | ${answerText(ending.answer())} | ${answerText(m)}`);
  w.bg.toolHandlers.computer = computer;

  // The user's turn goes on in the new tab.
  w.page((tabId, msg) => (msg.type === "askUser" ? {} : undefined));
  const ask = w.call("request_user_action", { tabId: 52, message: "Sign in" }, { timeLeft: 315000 });
  await w.settle(500);
  reopen(52, 53, "https://www.facebook.com/login");
  await w.settle(3000);
  hooks.length = 0;
  w.handlers.pageHooks = (settings, { tabId }) => {
    hooks.push([tabId, settings]);
    return { dialogs: [], dropped: 0 };
  };
  check("request_user_action: a page reopened meanwhile isn't a closed tab", !isErr(ask.answer()) && /Tab 52 is now tab 53/.test(answerText(ask.answer())), answerText(ask.answer()));
  check("... and what that page asks is the user's to answer", w.ctx.dialogDeadline(53, "own") === 0);
  // The same after the call: a sign-in that goes on to another page yet.
  reopen(53, 54, "https://www.facebook.com/next");
  await w.settle(20000);
  check("... until their time is over", hooks.some(([tabId, s]) => tabId === 54 && s.answerUntil > w.clock.now()), show(hooks));
  reopen(54, 53, "https://www.facebook.com/home");
  await w.settle(3000);
  vm.runInContext("reopenedTabs", w.ctx).clear(); // (53 and 54 stood for each other)

  // Steps from before the tab closed, and one noted before it was matched.
  vm.runInContext('closedSteps.set(70, [{ step: "a" }, { step: "b" }]); claudeSteps.set(70, [{ step: "c" }])', w.ctx);
  await w.ctx.pageMoved(70, 71);
  check("what Claude did before and after the tab closed is known in the new one", w.p.claudeSteps.get(71).map((e) => e.step).join("") === "abc" && !w.p.claudeSteps.has(70), show(w.p.claudeSteps.get(71)));
  w.p.claudeSteps.delete(71);

  // An address too long to keep.
  const long = `https://long.example/x?state=${"a".repeat(4000)}`;
  const step = w.ctx.cleanStep({ action: "navigate", url: long });
  check("an address too long to keep isn't cut: the step says so", step.tooLong === true && step.url === "https://long.example/" && same(w.ctx.cleanStep(step), step), show(step));
  w.local.data.profiles = [profile("p5", "Long", [{ action: "navigate", url: long }, fill("a", "1")])];
  m = await w.ask("record_profile", { action: "play", tabId: 53, name: "Long" }, 2000);
  check("... and playing stops there", isErr(m) && /step 1 of 2: this step's address is too long/.test(answerText(m)) && w.tabs.get(53).url !== "https://long.example/", answerText(m));
  const { url: was } = w.tabs.get(53);
  w.tabs.get(53).url = long;
  r = await w.message({ type: "profiles:record", tabId: 53 }, w.fromPopup);
  check("... nor can a recording start there", /address is too long/.test(r?.error), show(r));
  w.tabs.get(53).url = was;

  // A playback of the user's whose tab is reopened during a step.
  w.page(() => undefined);
  let arrive;
  const { navigate } = w.bg.toolHandlers;
  w.bg.toolHandlers.navigate = () => new Promise((resolve) => (arrive = () => resolve({ content: [{ type: "text", text: "ok" }] })));
  w.local.data.profiles = [profile("p6", "Goes", [{ action: "navigate", url: "https://www.facebook.com/goes" }])];
  await w.message({ type: "profiles:play", id: "p6", tabId: 53 }, w.fromPopup);
  await w.settle(100);
  reopen(53, 61, "https://www.facebook.com/goes");
  await w.settle(100);
  r = await w.message({ type: "profiles:play", id: "p6", tabId: 61 }, w.fromPopup);
  check("a playback is known in the new tab at once", w.p.userPlaybacks.has(61) && !w.p.userPlaybacks.has(53) && /already playing/.test(r?.error), show(r));
  arrive();
  await w.settle(1000);
  check("... and gone once it's over", !w.p.userPlaybacks.size);
  w.bg.toolHandlers.navigate = navigate;
  reopen(61, 62, "https://www.facebook.com/back");
  await w.settle(3000);

  // A page that makes something else of a value.
  w.p.claudeSteps.clear();
  w.page((tabId, msg) => (msg.type === "setFormValue" ? { result: { success: true, value: "", adjusted: true, anchor: target("to") } } : undefined));
  await w.ask("form_input", { tabId: 62, ref: "ref_ab_1", value: "Alice" }, 500);
  m = await w.ask("record_profile", { action: "save", tabId: 62, name: "Chips" }, 500);
  check("a value the page cleared: the one asked for is kept, and the save says so", w.local.data.profiles.find((p) => p.name === "Chips")?.steps.at(-1).value === "Alice" && /The page made something else of a value/.test(answerText(m)), answerText(m));
  w.p.claudeSteps.clear();
  w.page((tabId, msg) => (msg.type === "setFormValue" ? { result: { success: true, value: "0", adjusted: true, anchor: target("amount") } } : undefined));
  await w.ask("form_input", { tabId: 62, ref: "ref_ab_1", value: "250" }, 500);
  check("... nor another number taken for the one meant", w.p.claudeSteps.get(62)?.at(-1)?.step.value === "250" && w.p.claudeSteps.get(62).at(-1).changed === true, show(w.p.claudeSteps.get(62)));
  // Playing leaves nothing among Claude's own steps.
  w.p.claudeSteps.clear();
  w.local.data.profiles = [profile("p8", "Plain", [fill("a", "1")])];
  w.page((tabId, msg) => (msg.type === "findAnchor" ? { ref: "ref_ab_1" } : msg.type === "setFormValue" ? { result: { success: true, value: msg.value } } : undefined));
  m = await w.ask("record_profile", { action: "play", tabId: 62, name: "Plain" }, 3000);
  check("playing: a step without an anchor isn't one Claude lost", !isErr(m) && !w.p.claudeSteps.get(62)?.length, show(w.p.claudeSteps.get(62)));
  // All the choices of a list that takes several.
  w.local.data.profiles = [profile("p7", "List", [{ action: "fill", target: target("cities"), value: "Paris", values: ["Paris"] }])];
  w.page((tabId, msg) => (msg.type === "findAnchor" ? { ref: "ref_ab_1" } : msg.type === "setFormValue" ? { result: { success: true, value: msg.value } } : undefined));
  m = await w.ask("record_profile", { action: "play", tabId: 62, name: "List", values: { Paris: "Tokyo, Oslo" } }, 3000);
  const sentList = w.sentToPage("setFormValue").at(-1)[2];
  check("another value for a list that takes several is all its choices", sentList.value === "Tokyo, Oslo" && sentList.choices === true, show(sentList));
  w.handlers.pageHooks = () => ({ dialogs: [], dropped: 0 });

  // A value the field changed.
  w.page((tabId, msg) => (msg.type === "setFormValue" ? { result: { success: true, value: "100", adjusted: true, clamped: true, anchor: target("size") } } : undefined));
  await w.ask("form_input", { tabId: 62, ref: "ref_ab_1", value: 150 }, 500);
  check("a value the field changed: the step has what it holds", w.p.claudeSteps.get(62)?.at(-1)?.step?.value === "100", show(w.p.claudeSteps.get(62)?.at(-1)));

  const { runJavascript } = w.ctx;
  const asked = [];
  w.ctx.runJavascript = async (tabId) => {
    asked.push(tabId);
    if (!w.tabs.has(tabId)) throw new Error("no tab");
    return { ok: { value: tabId === 54 ? "there" : null } };
  };
  const waiting = w.call("wait_for", { tabId: 62, text: "x", timeout: 30 });
  await w.settle(1500);
  reopen(62, 54, "https://www.facebook.com/two");
  await w.settle(8000);
  check("... wait_for too", /there/.test(answerText(waiting.answer())), `${answerText(waiting.answer())} ${show(asked)}`);
  w.ctx.runJavascript = runJavascript;

  await w.message({ type: "profiles:record", tabId: 54 }, w.fromPopup);
  await w.message({ type: "recordStep", step: { action: "left_click", target: target("one") } }, w.fromPage(54));
  w.handlers.pageHooks = (settings, { tabId }) => {
    if (tabId === 55) hooks.push([tabId, settings]);
    return { dialogs: [], dropped: 0 };
  };
  hooks.length = 0;
  reopen(54, 55, "https://www.facebook.com/three", -1);
  await w.settle(1); // (matched, but not in Claude's group yet)
  check("... a recorded tab's questions stay the user's from the start", w.tabs.get(55).groupId === -1 && w.ctx.dialogDeadline(55, "own") === 0);
  await w.settle(3000);
  await w.message({ type: "recordStep", step: { action: "left_click", target: target("two") } }, w.fromPage(55));
  const rec = w.local.data.profileRecording;
  check("... and its hooks never answer for the user", hooks.length && hooks.every(([, s]) => s.answerUntil === 0 && s.tellAnswers), show(hooks));
  check("... and a recording", rec?.tabId === 55 && rec.steps.at(-1).target?.name === "two" && !rec.newTab, show(rec));
  await w.message({ type: "profiles:stopRecording", save: false }, w.fromPopup);

  // Stopped while the tab is being taken over.
  await w.message({ type: "profiles:record", tabId: 55 }, w.fromPopup);
  const { get: getTab } = w.ctx.chrome.tabs;
  reopen(55, 56, "https://www.facebook.com/four");
  vm.runInContext('opening = "https://www.facebook.com/four"', w.ctx);
  w.ctx.chrome.tabs.get = async (id) => {
    if (id === 56) vm.runInContext("if (recording?.tabId === 56) recording = null", w.ctx);
    return getTab(id);
  };
  await w.settle(3000);
  w.ctx.chrome.tabs.get = getTab;
  check("a recording stopped while its tab is reopened: the old id still leads to the new one", (await w.ctx.currentTabId(55).catch(() => null)) === 56);
  reopen(56, 57, "https://www.facebook.com/five");
  await w.settle(3000);

  // What Claude did that no step can be made of.
  w.page((tabId, msg) => {
    if (msg.type === "typeChar") return { handled: true, editable: false };
    if (msg.type === "anchorOfFocus") return {};
    if (msg.type === "setFormValue") return { result: { success: true, value: msg.value, anchor: target("x") } };
  });
  w.p.claudeSteps.clear();
  await w.ask("form_input", { tabId: 57, ref: "ref_ab_1", value: "1" }, 500);
  await w.ask("computer", { tabId: 57, action: "type", text: "4" }, 2000);
  m = await w.ask("record_profile", { action: "save", tabId: 57, name: "Sheet" }, 500);
  check("save: typing that the page's own key handlers took is said to be missing", /1 of your actions .*couldn't be kept/.test(answerText(m)), answerText(m));
}

// ================================================================ humanized typing (the background's loop)
{
  const w = await world();
  const typed = [];
  w.page((tabId, msg) => {
    if (msg.type === "typeChar") {
      typed.push([msg.text, w.clock.now()]);
      return { inserted: true, editable: true };
    }
    if (msg.type === "anchorOfFocus") return {};
  });
  let c = w.call("computer", { tabId: 1, action: "type", text: "ab c." });
  await w.settle(3000);
  const gaps = typed.slice(1).map((t, i) => t[1] - typed[i][1]);
  check("type, humanize off: 10 ms between characters", gaps.length === 4 && gaps.every((g) => g === 10), show(gaps));
  w.bg.configForAll = { humanize: true, humanize_speed: "relaxed" };
  typed.length = 0;
  c = w.call("computer", { tabId: 1, action: "type", text: "hello world, this is typed." });
  await w.settle(40000);
  const hg = typed.slice(1).map((t, i) => t[1] - typed[i][1]);
  check("type, humanize relaxed: every gap within 165×0.55 .. 165×(1.45+1.5+6)", hg.length === 26 && hg.every((g) => g >= 90 && g <= Math.round(165 * 8.95)), show(hg));
  check("type, humanize: an uneven rhythm", new Set(hg).size > 8, show(hg));
  check("type, humanize: all of it typed", !isErr(c.answer()) && typed.map((t) => t[0]).join("") === "hello world, this is typed.", answerText(c.answer()));
}

// ================================================================ found in a real browser
{
  const w = await world();
  // Checks that take time, as real ones do: a short timeout still gets its last check.
  w.ctx.runJavascript = () => new Promise((r) => w.ctx.setTimeout(() => r({ ok: { undefined: true } }), 40));
  let c = w.call("wait_for", { tabId: 1, text: "x", timeout: 2 }, { timeLeft: 20000 });
  await w.settle(3000);
  check("wait_for (live): timeout 2 with slow checks waits the 2 s, a last check at the end", /^Timed out: after 2 s \(3 checks\)/.test(answerText(c.answer())), answerText(c.answer()));
  // The page loading: Firefox says "loading" before the new address is known.
  let asked = null;
  w.page((tabId, msg) => (msg.type === "askUser" ? ((asked = msg), { shown: true }) : msg.type === "askUserDone" ? {} : undefined));
  w.tabs.get(1).url = "http://127.0.0.1:8080/login";
  c = w.call("request_user_action", { tabId: 1, message: "Sign in" }, { timeLeft: 315000 });
  await w.settle(100);
  w.ctx.chrome.tabs.onUpdated.emit(1, { status: "loading" }, { ...w.tabs.get(1) });
  await w.settle(300);
  w.tabs.get(1).url = "http://127.0.0.1:8080/done?ok=1";
  await w.settle(2000);
  check("ask (live): the new address, once Firefox has it", /^The page started loading http:\/\/127\.0\.0\.1:8080\/done\?ok=1 after 0 s/.test(answerText(c.answer())), answerText(c.answer()));
  c = w.call("request_user_action", { tabId: 1, message: "Sign in" }, { timeLeft: 315000 });
  await w.settle(100);
  w.ctx.chrome.tabs.onUpdated.emit(1, { status: "loading" }, { ...w.tabs.get(1) });
  await w.settle(3000);
  check("ask (live): a reload of the same address says so", /^The page started loading again \(the same address\)/.test(answerText(c.answer())), answerText(c.answer()));
  w.page((tabId, msg) => (msg.type === "askUser" ? { error: "Element ref_zz_1 is no longer on the page. Use read_page or find again." } : undefined));
  const m = await w.ask("request_user_action", { tabId: 1, message: "Click it", ref: "ref_zz_1" });
  check("ask (live): the page's error with one full stop", /again\.$/.test(answerText(m)) && !/\.\.$/.test(answerText(m)), answerText(m));
}

done();
