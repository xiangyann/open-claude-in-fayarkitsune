// A tab another add-on reopens (container add-ons): the new tab takes the old
// one's place only when it opens, in the same window and within seconds of the
// old one closing, the address the old one had just started to load.
import vm from "node:vm";
import { check, done, sleep } from "../lib/common.mjs";
import { between, bg } from "../lib/extension.mjs";

const section = between(bg, "// --- Tabs another add-on reopens ---", "// --- Network monitoring via webRequest ---");

function world() {
  const tabs = new Map(); // id -> { id, windowId, groupId }
  const GROUP = { id: 5, windowId: 1 };
  let onCreated = null, onUpdated = null;
  const grouped = [];
  const stores = new Map(); // tabId -> its container, kept after it closed
  const ctx = {
    setTimeout, clearTimeout, Date, Promise, console,
    GROUP_TITLE: "Claude", GROUP_COLOR: "orange",
    ownTabs: new Set(), sharedTabs: new Set(), configForTabs: new Map(), tabOrigins: new Map(),
    async pageMoved() {}, workMoved() {}, async hookReopened() {}, debugEvent() {}, saveTabConfig() {}, saveTabOrigins() {}, async saveSharedTabs() {},
    withGroupLock: (task) => task(),
    async findClaudeGroup() { return GROUP; },
    async rememberGroup() {},
    async tabControl(id) {
      const tab = tabs.get(id);
      if (!tab) return { tab: null, kind: null };
      if (tab.groupId === GROUP.id) { ctx.ownTabs.add(id); return { tab, kind: "own" }; }
      return { tab, kind: ctx.sharedTabs.has(id) ? "shared" : null };
    },
    chrome: {
      tabs: {
        onCreated: { addListener: (f) => (onCreated = f) },
        onUpdated: { addListener: (f) => (onUpdated = f) },
        async query() { return [{ id: 5000 }, ...tabs.values()]; },
        async get(id) { const t = tabs.get(id); if (!t) throw new Error(`Invalid tab ID: ${id}`); return t; },
        async move(id, { windowId }) { tabs.get(id).windowId = windowId; },
        async group({ groupId, tabIds }) { for (const id of tabIds) { tabs.get(id).groupId = groupId; grouped.push(id); } return groupId; },
      },
      tabGroups: { async update() {} },
    },
  };
  ctx.isControlledNow = (id) => ctx.ownTabs.has(id) || ctx.sharedTabs.has(id);
  vm.createContext(ctx);
  vm.runInContext(section + "\nthis.api = { notePageLoad, noteClosed, currentTabId, reopenedAs, reopenedTabs, reopenedIds, noteLinkTab };", ctx);
  const api = ctx.api;
  return {
    ctx, api, tabs, grouped, GROUP, stores,
    load(id, url) { api.notePageLoad(id, url, stores.get(id) ?? "firefox-default"); },
    update(id, info) { Object.assign(tabs.get(id), info); onUpdated(id, info); },
    // A new tab is in a container unless said otherwise (a container add-on's reopen).
    open(id, { windowId = 1, groupId = -1, url = "about:blank", store = "firefox-container-6", opener } = {}) { const t = { id, windowId, groupId, url, cookieStoreId: store, openerTabId: opener }; tabs.set(id, t); stores.set(id, store); onCreated(t); return t; },
    // As the onRemoved listener does: noted, then no longer Claude's.
    close(id, { isWindowClosing = false } = {}) { const t = tabs.get(id); tabs.delete(id); api.noteClosed(id, { windowId: t.windowId, isWindowClosing }); ctx.ownTabs.delete(id); ctx.sharedTabs.delete(id); },
    own(id, windowId = 1) { tabs.set(id, { id, windowId, groupId: GROUP.id, url: "https://www.google.com/" }); stores.set(id, "firefox-default"); ctx.ownTabs.add(id); },
    shared(id, windowId = 2) { tabs.set(id, { id, windowId, groupId: -1, url: "https://www.google.com/" }); stores.set(id, "firefox-default"); ctx.sharedTabs.add(id); },
  };
}

const ready = async (w) => { await sleep(0); return w; };
const U = "https://www.threads.com/@someone/post/abc";

// (Each waits seconds of its own, so they run at the same time.)
const running = [];
const together = (test) => running.push(test());

// 1. Facebook Container's order: the new tab opens and starts loading, then the old one closes.
together(async () => {
  const w = await ready(world());
  w.own(787);
  w.ctx.configForTabs.set(787, { humanize: true });
  w.load(787, U); // the load the container add-on stops
  w.open(788); // where the old one was; not in the group yet
  w.load(788, U);
  w.close(787);
  check("reopened: the old id stands for the new tab", (await w.api.currentTabId(787)) === 788);
  check("reopened: it joins Claude's group", w.tabs.get(788).groupId === w.GROUP.id && w.ctx.ownTabs.has(788));
  check("reopened: the tab's settings go with it", w.ctx.configForTabs.get(788)?.humanize === true);
  check("reopened: reopenedAs answers at once", (await w.api.reopenedAs(787)) === 788);
});

// 2. The other order: the old tab closes first.
together(async () => {
  const w = await ready(world());
  w.own(10);
  w.load(10, U);
  w.close(10);
  const asked = w.api.reopenedAs(10); // waits: it may yet be reopened
  await sleep(100);
  w.open(11, { groupId: 5 }); // Firefox put it in the group itself
  w.load(11, U);
  check("closed first, then reopened", (await asked) === 11 && (await w.api.currentTabId(10)) === 11);
  check("already in the group: not grouped again", !w.grouped.includes(11));
});

// 3. Chained: into the container and out again.
together(async () => {
  const w = await ready(world());
  w.own(1);
  w.load(1, U);
  w.open(2, { groupId: 5 }); w.load(2, U); w.close(1);
  await w.api.currentTabId(1);
  w.load(2, "https://example.com/");
  w.open(3, { groupId: 5, store: "firefox-default" }); w.load(3, "https://example.com/"); w.close(2);
  check("chained: the first id leads to the last tab", (await w.api.currentTabId(1)) === 3);
});

// 4. A shared tab's sharing goes with it.
together(async () => {
  const w = await ready(world());
  w.shared(20);
  w.load(20, U);
  w.open(21, { windowId: 2 }); w.load(21, U); w.close(20);
  check("shared: the new tab is shared", (await w.api.currentTabId(20)) === 21 && w.ctx.sharedTabs.has(21) && w.tabs.get(21).groupId === -1);
});

// 5. Not a reopen.
together(async () => {
  const w = await ready(world());
  w.own(30); w.load(30, U);
  w.open(31); w.load(31, "https://example.com/other");
  const t0 = Date.now();
  w.close(30);
  check("another address: not taken for it", (await w.api.reopenedAs(30)) === null && (await w.api.currentTabId(30)) === 30, `waited ${Date.now() - t0} ms`);
  check("and given up on within 6.5 s", Date.now() - t0 < 6500);
  check("and the new tab isn't Claude's", !w.ctx.ownTabs.has(31) && !w.ctx.sharedTabs.has(31));
});
together(async () => {
  const w = await ready(world());
  w.own(40); w.load(40, U);
  w.open(41, { windowId: 9 }); w.load(41, U); w.close(40);
  await sleep(50);
  check("another window: not taken for it", (await w.api.currentTabId(40)) === 40 && !w.ctx.sharedTabs.has(41) && !w.ctx.ownTabs.has(41));
});
together(async () => {
  const w = await ready(world());
  w.own(50); // nothing loading: closed by the user, say
  w.open(51, { windowId: 9 }); w.load(51, "https://www.google.com/"); w.close(50);
  const t0 = Date.now();
  check("closed while idle: not taken for it, and not waited for", (await w.api.reopenedAs(50)) === null && Date.now() - t0 < 100);
});
together(async () => {
  const w = await ready(world());
  w.own(52);
  w.open(53); w.load(53, "https://www.google.com/"); w.close(52);
  const t0 = Date.now();
  const r = await w.api.reopenedAs(52);
  check("closed while idle, a tab opened in its window: waited for, not taken", r === null && Date.now() - t0 < 6500 && !w.ctx.ownTabs.has(53), `${Date.now() - t0} ms`);
});
together(async () => {
  const w = await ready(world());
  w.tabs.set(60, { id: 60, windowId: 1, groupId: -1 }); // the user's own tab, not shared
  w.load(60, U);
  w.open(61); w.load(61, U); w.close(60);
  await sleep(50);
  check("the user's own tab: nothing taken over", (await w.api.currentTabId(60)) === 60 && !w.ctx.sharedTabs.has(61) && !w.ctx.ownTabs.has(61));
});
together(async () => {
  const w = await ready(world());
  w.own(70); w.load(70, U);
  w.open(71); w.load(71, U); w.close(70, { isWindowClosing: true });
  await sleep(50);
  check("its window closing: not a reopen", (await w.api.currentTabId(70)) === 70);
});
together(async () => {
  const w = await ready(world());
  w.own(80); w.load(80, U);
  w.close(80);
  await sleep(3200); // too late
  w.open(81); w.load(81, U);
  await sleep(50);
  check("opened too late: not a reopen", (await w.api.currentTabId(80)) === 80 && !w.ctx.ownTabs.has(81));
});
together(async () => {
  const w = await ready(world());
  w.own(90); w.load(90, U);
  await sleep(3200); // the load was a while ago
  w.open(91); w.load(91, U); w.close(90);
  await sleep(50);
  check("an old load: not a reopen", (await w.api.currentTabId(90)) === 90);
});

// 6. The old tab's load is reported only after it closed (Facebook Container
// leaving its container: seen live).
together(async () => {
  const w = await ready(world());
  w.own(5001); w.stores.set(5001, "firefox-container-6"); w.load(5001, "https://www.threads.com/");
  await sleep(10);
  w.open(5002, { store: "firefox-default" });
  w.close(5001); // its load to example.com not reported yet
  const asked = w.api.reopenedAs(5001);
  w.load(5001, "https://example.com/");
  w.load(5002, "https://example.com/");
  check("the old tab's load after it closed: still matched", (await asked) === 5002 && (await w.api.currentTabId(5001)) === 5002);
});
together(async () => {
  const w = await ready(world());
  w.own(5011);
  w.open(5012);
  w.load(5012, U);
  w.close(5011);
  w.load(5011, U); // the new tab's came first
  check("both loads after the close, new tab's first: matched", (await w.api.currentTabId(5011)) === 5012);
});
// 7. Its load unseen: the address it then shows.
together(async () => {
  const w = await ready(world());
  w.own(5101); w.load(5101, U);
  w.open(5102);
  w.close(5101);
  w.update(5102, { url: U });
  check("matched by the address it shows", (await w.api.currentTabId(5101)) === 5102);
});

// 7b. Not a container move: the same container, or not known.
together(async () => {
  const w = await ready(world());
  w.shared(5201); w.load(5201, U);
  w.open(5202, { windowId: 2, store: "firefox-default" }); // the user opens it again, or Reopen Closed Tab
  w.load(5202, U); w.close(5201);
  await sleep(50);
  check("same container: not taken for it", (await w.api.currentTabId(5201)) === 5201 && !w.ctx.sharedTabs.has(5202));
});
together(async () => {
  const w = await ready(world());
  w.own(5211); w.load(5211, U);
  w.open(5212, { store: null }); w.load(5212, U); w.close(5211);
  await sleep(50);
  check("container not known: not taken for it", (await w.api.currentTabId(5211)) === 5211);
});
together(async () => {
  const w = await ready(world());
  w.own(5221); w.load(5221, U);
  w.open(5222, { groupId: 5 }); w.load(5222, U); w.close(5221);
  await w.api.currentTabId(5221);
  check("the tab list's map: old id to the tab Claude can use", JSON.stringify(w.api.reopenedIds([5222])) === '{"5221":5222}' && w.api.reopenedIds([1]) === null);
});

// 8. The notes a call made with an old id gets (runTool, with the extension's own code).
together(async () => {
  const take = (start) => { const f = bg.indexOf(start); const e = bg.indexOf("\n}\n", f); if (f < 0) throw new Error(start); return bg.slice(f, e + 2); };
  const w = await ready(world());
  Object.assign(w.ctx, {
    TAB_TOOLS: new Set(["navigate"]),
    runInTab: async (tool, handler, args) => handler(args),
    errorResult: (text) => ({ content: [{ type: "text", text }], isError: true }),
  });
  vm.runInContext(take("function addNote(result, note) {") + take("async function runTool(tool, handler, args, request) {") + "\nthis.runTool = runTool;", w.ctx);
  const request = () => ({ deadline: Date.now() + 55000 });
  const reopen = async (oldId, newId) => {
    // Into the container, or out of it.
    const store = w.stores.get(oldId) === "firefox-default" ? "firefox-container-6" : "firefox-default";
    w.load(oldId, U); w.open(newId, { groupId: 5, store }); w.load(newId, U); w.close(oldId);
    await w.api.currentTabId(oldId);
  };
  w.own(1);
  await reopen(1, 2);
  let ranIn = null;
  const r1 = await w.ctx.runTool("navigate", async (args) => { ranIn = args.tabId; return { content: [{ type: "text", text: "Navigated." }] }; }, { tabId: 1 }, request());
  const t1 = r1.content[0].text;
  check("old id: runs in the new tab, told which to use", ranIn === 2 && /This ran in tab 2\. Tab 1 is now tab 2[\s\S]*Use tabId 2/.test(t1), t1);
  const r2 = await w.ctx.runTool("navigate", async () => { await reopen(2, 3); return { content: [{ type: "text", text: "Navigated.\n\nTab 2 is now tab 3: ... Use tabId 3 from now on." }] }; }, { tabId: 1 }, request());
  const t2 = r2.content[0].text;
  check("reopened again during the call: only the newest id to use", /This was for tab 2: tab 1 had been reopened as tab 2 before\.$/.test(t2) && !/Use tabId 2/.test(t2), t2);

  // A call that comes after the old tab closed, before the new one is matched.
  const U10 = "https://www.threads.com/@ten";
  w.own(10); w.load(10, U10);
  w.open(11, { groupId: 5 });
  w.close(10); // the new tab's load not reported yet
  setTimeout(() => w.load(11, U10), 50);
  ranIn = null;
  const r3 = await w.ctx.runTool("navigate", async (args) => { ranIn = args.tabId; return { content: [{ type: "text", text: "Navigated." }] }; }, { tabId: 10 }, request());
  check("a call while the reopen is being matched: runs in the new tab", ranIn === 11 && /This ran in tab 11/.test(r3.content[0].text), r3.content[0].text);

  // The new tab is gone too: no advice to use it.
  w.close(3);
  const r4 = await w.ctx.runTool("navigate", async (args) => ({ content: [{ type: "text", text: `Tab ${args.tabId} doesn't exist anymore.` }], isError: true }), { tabId: 1 }, request());
  const t4 = r4.content[0].text;
  check("the new tab gone: not told to use it", /This was for tab 3/.test(t4) && !/Use tabId 3/.test(t4), t4);

  // The upload check's answer gets no note (the server reads it).
  const r5 = await w.ctx.runTool("upload_files", async () => ({ content: [{ type: "text", text: '{"ok":true}' }] }), { tabId: 10, check: true }, request());
  check("the upload check's answer: no note", r5.content[0].text === '{"ok":true}', r5.content[0].text);
});

// 9. Copilot's review of rc.2.
together(async () => {
  // A new tab that closed is no candidate: the live one is taken.
  const w = await ready(world());
  w.own(6001); w.load(6001, U);
  w.open(6002); w.load(6002, U); w.close(6002); // opened and closed again
  w.open(6003, { groupId: 5 }); w.load(6003, U);
  w.close(6001);
  check("a new tab that closed again isn't taken for the reopen", (await w.api.currentTabId(6001)) === 6003);
});
together(async () => {
  // Reopened a dozen times: the first id still leads to the last tab.
  const w = await ready(world());
  w.own(7000);
  let store = "firefox-default";
  for (let id = 7000; id < 7012; id++) {
    const next = store === "firefox-default" ? "firefox-container-6" : "firefox-default";
    w.load(id, U); w.open(id + 1, { groupId: 5, store: next }); w.load(id + 1, U); w.close(id);
    await w.api.currentTabId(id);
    store = next;
  }
  check("12 reopens: the first id leads to the last tab", (await w.api.currentTabId(7000)) === 7012 && w.api.reopenedIds([7012])?.["7000"] === 7012);
});
together(async () => {
  const take = (start, end = "\n}\n") => { const f = bg.indexOf(start); const e = bg.indexOf(end, f); if (f < 0 || e < 0) throw new Error(start); return bg.slice(f, e + end.length); };
  const w = await ready(world());
  Object.assign(w.ctx, {
    TAB_TOOLS: new Set(["navigate", "tabs_close_mcp"]),
    runInTab: async (tool, handler, args) => handler(args),
    errorResult: (text) => ({ content: [{ type: "text", text }], isError: true }),
    textResult: (text) => ({ content: [{ type: "text", text }] }),
    tabLine: (t) => `tab ${t.id}\n`,
    moveTabsToClaude: async (ids) => ids.map((id) => ({ id })),
  });
  vm.runInContext(take("function addNote(result, note) {") + take("async function runTool(tool, handler, args, request) {") + "\nthis.runTool = runTool;", w.ctx);
  // The handover handler, out of the handlers' object.
  const handover = take("  async tabs_handover(args) {", "\n  },\n").replace("  async tabs_handover(args) {", "async function tabs_handover(args) {").replace(/\n  },\n$/, "\n}\n");
  vm.runInContext(handover + "\nthis.tabs_handover = tabs_handover;", w.ctx);
  w.shared(8000); w.load(8000, U);
  w.open(8001, { windowId: 2 }); w.load(8001, U); w.close(8000);
  await w.api.currentTabId(8000);

  // The settings tools resolve an old id too.
  let configTab = null;
  const rc = await w.ctx.runTool("set_config", async (args) => { configTab = args.tabId; return w.ctx.textResult("Set."); }, { tabId: 8000, key: "humanize", value: true }, { deadline: Date.now() + 55000 });
  check("set_config with an old id: for the new tab", configTab === 8001 && /This ran in tab 8001/.test(rc.content[0].text), rc.content[0].text);

  // Cancelled while the reopen was being matched: not started.
  w.own(8100); w.load(8100, U + "/c");
  w.open(8101, { groupId: 5 });
  w.close(8100);
  const request = { deadline: Date.now() + 55000, cancelled: false };
  setTimeout(() => { request.cancelled = true; w.load(8101, U + "/c"); }, 50);
  let closedTab = null;
  const rx = await w.ctx.runTool("tabs_close_mcp", async (args) => { closedTab = args.tabId; return w.ctx.textResult("Closed."); }, { tabId: 8100 }, request);
  check("cancelled during the wait: not done", closedTab === null && /cancelled, so this wasn't done/.test(rx.content[0].text), rx.content[0].text);

  // Handover with the id the user was asked about, the tab reopened meanwhile.
  const rh = await w.ctx.tabs_handover({ tabIds: [8000] });
  check("handover: a shared tab reopened during the prompt is handed over", !rh.isError && /tab 8001/.test(rh.content[0].text), rh.content[0].text);
});
together(async () => {
  // A journaled result is sent as it was kept, not redacted again.
  const take = (start) => { const f = bg.indexOf(start); const e = bg.indexOf("\n}\n", f); return bg.slice(f, e + 3); };
  const sent = [];
  const ctx = { postToServer: (m) => sent.push(m), sendResponse: () => sent.push("redacted again"), sendError: () => {}, textResult: (text) => ({ content: [{ type: "text", text }] }) };
  vm.createContext(ctx);
  vm.runInContext(take("function answerFromJournal(id, tool, args, seen) {") + "\nthis.answer = answerFromJournal;", ctx);
  const kept = { content: [{ type: "text", text: 'Created new tab. Tab ID: 1\n\n{"availableTabs":[{"tabId":1,"title":"First password=\'","url":"https://a.example/"}]}' }] };
  ctx.answer("x-1", "tabs_create_mcp", {}, { state: "done", result: kept });
  check("a journaled result: sent as kept", sent.length === 1 && sent[0].result === kept, JSON.stringify(sent).slice(0, 120));
});

// 10. A tab Claude's tab opened, reopened by a container add-on before it
// joined the group or the sharing (second review round of rc.2).
together(async () => {
  const w = await ready(world());
  const FB = "https://www.facebook.com/somepage";
  w.own(9000);
  // A link Claude's page opened: in the default container, not in the group yet.
  w.open(9001, { store: "firefox-default", opener: 9000, url: FB }); w.load(9001, FB);
  w.open(9002); w.load(9002, FB); // Facebook Container's tab
  w.close(9001);
  check("a link tab from Claude's tab, reopened at once: followed into the group", (await w.api.currentTabId(9001)) === 9002 && w.tabs.get(9002).groupId === w.GROUP.id);
});
together(async () => {
  const w = await ready(world());
  const FB = "https://www.facebook.com/other";
  w.shared(9100);
  // A link Claude's click opened from a shared tab (openLinkInNewTab).
  w.open(9101, { windowId: 2, store: "firefox-default", opener: 9100, url: FB }); w.api.noteLinkTab(9101, "shared"); w.load(9101, FB);
  w.open(9102, { windowId: 2 }); w.load(9102, FB); w.close(9101);
  check("a link tab Claude's click opened from a shared tab: the new tab is shared", (await w.api.currentTabId(9101)) === 9102 && w.ctx.sharedTabs.has(9102));
});
together(async () => {
  const w = await ready(world());
  const FB = "https://www.facebook.com/third";
  w.shared(9200);
  // A tab the page itself opened from a shared tab stays the user's.
  w.open(9201, { windowId: 2, store: "firefox-default", opener: 9200, url: FB }); w.load(9201, FB);
  w.open(9202, { windowId: 2 }); w.load(9202, FB); w.close(9201);
  await sleep(50);
  check("a tab a shared tab's page opened: not taken over", (await w.api.currentTabId(9201)) === 9201 && !w.ctx.sharedTabs.has(9202));
});

// 11. The new tab's address comes seconds later (its container's process
// starting first: seen live).
together(async () => {
  const w = await ready(world());
  const FB = "https://www.facebook.com/slow";
  w.own(9300); w.load(9300, FB);
  w.open(9301, { groupId: 5 }); // opens at once, loads only later
  w.close(9300);
  const asked = w.api.reopenedAs(9300);
  setTimeout(() => w.load(9301, FB), 4000);
  check("its address 4 s after the close: still matched", (await asked) === 9301);
});

await Promise.all(running);
done();
process.exit();
