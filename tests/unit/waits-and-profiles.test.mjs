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
  check("Stop, nothing running: forgotten after 30 s", !/pressed Stop/.test(answerText(m)), answerText(m));
  await w.message({ type: "userStop" }, w.fromPage(1, 5));
  await w.message({ type: "userStop" }, { frameId: 0, url: "https://x/" });
  m = await w.ask("get_page_text", { tabId: 1 });
  check("Stop: from a frame, or not from a tab: ignored", !/pressed Stop/.test(answerText(m)), answerText(m));
  await w.message({ type: "userStop" }, w.fromPage(1));
  m = await w.ask("tabs_release", { tabId: 1 });
  check("Stop: giving the tab back still works after Stop", !/pressed Stop/.test(answerText(m)), answerText(m));
  w.own(1);
  await w.settle(31000);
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
  await w.message({ type: "userAnswer", id: asked.id, outcome: "cant" }, w.fromPage(1));
  await w.settle(50);
  check("ask: Can't -> ask the user in the conversation", /^The user pressed "Can't" after 0 s: they couldn't or didn't want to do it\./.test(answerText(c.answer())), answerText(c.answer()));
  check("ask: no ref -> null ref sent (just the message)", asked.ref === null);

  c = w.call("request_user_action", { tabId: 1, message: "Sign in" }, { timeLeft: 315000 });
  await w.settle(100);
  w.ctx.chrome.tabs.onUpdated.emit(1, { status: "loading", url: "https://example.com/home" }, { id: 1, url: "https://example.com/home" });
  await w.settle(50);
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
  check("ask: the user pressing Stop ends it as stopped", /^The user pressed Stop in tab 1 while this was running/.test(answerText(c.answer())), answerText(c.answer()));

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

  const note = (step, session = "sess") => w.ctx.noteClaudeStep(1, { session, profileStep: step });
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
  check("save: answer lists the steps", /^Saved the profile "Search socks" \(4 steps\):\n1\. go to https:\/\/shop\.example\/\n2\. fill in textbox "Query"\n3\. press Enter in textbox "Query"\n4\. fill in textbox "Password" \(the user's own input\)$/.test(answerText(m)), answerText(m));
  m = await w.ask("record_profile", { action: "save", tabId: 1, name: "search SOCKS " });
  check("save: same name (any case) by Claude: replaced", /^Replaced the profile/.test(answerText(m)) && w.local.data.profiles.length === 1, answerText(m));

  // No navigate in this conversation: the page the first step was on.
  w.tabs.get(1).url = "https://wiki.example/page";
  note({ action: "left_click", target: anchor("Edit", { role: "link", tag: "a" }) }, "s2");
  await w.settle(20);
  m = await w.ask("record_profile", { action: "save", tabId: 1, name: "Edit page" }, 50, { session: "s2" });
  check("save: no navigate -> starts by going to the page it was on", same(w.local.data.profiles.at(-1)?.steps.map((s) => s.url || s.action), ["https://wiki.example/page", "left_click"]), show(w.local.data.profiles.at(-1)));

  // A user's profile of the same name isn't replaced by Claude's.
  w.local.data.profiles.push({ id: "u1", name: "Mine", by: "user", created: 1, steps: [{ action: "navigate", url: "https://a.example/" }, { action: "left_click", target: anchor("Go", { role: "button", tag: "button" }) }] });
  m = await w.ask("record_profile", { action: "save", tabId: 1, name: "MINE" }, 50, { session: "s2" });
  check("save: a name the user's profile has: refused", isErr(m) && /A profile the user recorded is already called "Mine"/.test(answerText(m)), answerText(m));
  m = await w.ask("record_profile", { action: "save", tabId: 1 }, 50, { session: "s2" });
  check("save: no name -> refused", isErr(m) && /name is required/.test(answerText(m)), answerText(m));

  m = await w.ask("record_profile", { action: "list" });
  check("list: each with author, steps, start, values, and a note for passwords", /- "search SOCKS" \(saved by Claude, 4 steps, starts at shop\.example; values it fills in: "socks"; needs the user for a password or code\): Searches the shop/.test(answerText(m)) && /- "Mine" \(recorded by the user, 2 steps, starts at a\.example\)/.test(answerText(m)), answerText(m));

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
  check("play: what it did isn't noted as Claude's own steps", !(w.p.claudeSteps.get(1) || []).some((e) => e.step.value === "shoes"));
  m = await w.ask("record_profile", { action: "play", tabId: 1, name: "Nope" });
  check("play: an unknown name lists the names", isErr(m) && /there's no profile called "Nope"\. The profiles: "search SOCKS", "Edit page", "Mine"\./.test(answerText(m)), answerText(m));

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

  const step = (s, tab = 1, frame = 0) => w.message({ type: "recordStep", step: s }, w.fromPage(tab, frame));
  await step({ action: "left_click", target: a("#one") });
  await step({ action: "left_click", target: a("#one") });
  await step({ action: "double_click", target: a("#one") });
  await step({ action: "fill", target: a("#q", { role: "textbox", tag: "input" }), value: "a" });
  await step({ action: "fill", target: a("#q", { role: "textbox", tag: "input" }), value: "ab" });
  await step({ action: "left_click", target: a("#two") }, 2);
  await step({ action: "left_click", target: a("#three") }, 1, 4);
  await step({ action: "left_click" });
  await step({ action: "fill", target: a("#pw", { role: "textbox", tag: "input", type: "password" }), sensitive: true, value: "hunter2" });
  // A page the user opens themselves (the address bar): after a quiet moment.
  w.ctx.chrome.tabs.onUpdated.emit(1, { url: "https://app.example/too-soon" }, {});
  await w.settle(3000);
  w.ctx.chrome.tabs.onUpdated.emit(1, { url: "https://app.example/typed" }, {});
  w.ctx.chrome.tabs.onUpdated.emit(1, { url: "https://app.example/typed" }, {});
  w.ctx.chrome.tabs.onUpdated.emit(1, { url: "about:blank" }, {});
  await w.settle(10);
  r = await w.message({ type: "profiles:state" }, w.fromPopup);
  check("state: recording here, with the step count", r?.recording?.here === true && r.recording.steps === 6, show(r?.recording));
  r = await w.message({ type: "profiles:stopRecording", save: true, name: "  " }, w.fromPopup);
  check("stop and save: a name is needed", /Give the profile a name/.test(r?.error), show(r));
  r = await w.message({ type: "profiles:stopRecording", save: true, name: "Flow", description: "Does it" }, w.fromPopup);
  const p = w.local.data.profiles?.[0];
  check("stop and save: saved, by the user", r?.ok && p?.by === "user" && p.name === "Flow", show(r));
  check("recorded: start page, a double-click (its clicks merged), the field's last value, the password without its value, the typed URL",
    same(p?.steps.map((s) => [s.action, s.target?.css || s.url, s.value ?? (s.sensitive ? "*" : null)]),
      [["navigate", "https://app.example/start", null], ["left_click", "#one", null], ["double_click", "#one", null], ["fill", "#q", "ab"], ["fill", "#pw", "*"], ["navigate", "https://app.example/typed", null]]),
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
  w.ctx.chrome.tabs.onUpdated.emit(2, { url: "https://mine.example/typed" }, {});
  await w.settle(3000);
  w.ctx.chrome.tabs.onUpdated.emit(2, { url: "https://mine.example/typed" }, {});
  await w.settle(10);
  r = await w.message({ type: "profiles:state" }, w.fromPopup);
  check("record: unshared meanwhile -> paused, steps not kept", r?.recording?.paused === true && r.recording.steps === 2, show(r?.recording));
  w.bg.sharedTabs.add(2);
  await step({ action: "left_click", target: a("#c") }, 2);
  r = await w.message({ type: "profiles:state" }, w.fromPopup);
  check("record: shared again -> goes on", r?.recording?.paused === false && r.recording.steps === 3, show(r?.recording));
  await w.message({ type: "profiles:stopRecording", save: false }, w.fromPopup);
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

  // A step that needs the user's own input: the popup says so to the user.
  w.share(2);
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
