// Whose tab is it: Claude's own group and window, tabs the user shares, and
// every way a tab goes from one to the other (the tab's menu, Claude's
// question in a window, dragging it), in a real Firefox.
import { check, done, same, show, sleep } from "../lib/common.mjs";
import { html, startLive, until } from "../lib/live.mjs";

const answers = [];
const live = await startLive({
  pages: { "/page": html("Page", "<h1>A page</h1>"), "/links": html("Links", `<a id="new" href="/page?from-link" target="_blank">New tab</a>`) },
  caps: { elicitation: { form: {} } },
  onElicit: async () => answers.shift() || { action: "decline" },
});
const { browser } = live;
const url = (name) => `${live.origin}/page?${name}`;
let mine; // the user's first tab: theirs open in its window
const open = async (name, near = mine?.context) => {
  const context = await browser.open(url(name), { near });
  return { context, id: await live.idOf(`page?${name}`) };
};
const tab = async (id) => (await live.tabs()).find((t) => t.id === id);
const canRead = async (id) => !(await live.call("get_page_text", { tabId: id })).error;
const listed = async () => JSON.parse((await live.call("tabs_context_mcp")).text.split("\n")[0]);
const SHARE = "Share Tab with Claude";
const UNSHARE = "Stop Sharing Tab with Claude";
const TO_CLAUDE = "Move Tab to Claude's Window";
const FROM_CLAUDE = "Move Tab Out of Claude's Group";

// ---------- a tab of the user's ----------
mine = await open("mine");
let r = await live.call("get_page_text", { tabId: mine.id });
check("the user's tab can't be read", r.error && !r.text.includes("A page"), r.text);
r = await live.call("tabs_context_mcp");
check("nor is it listed", !r.text.includes("page?mine"), r.text);
check("its menu offers sharing and moving it", same(await live.menu(mine.id), [SHARE, TO_CLAUDE]));
check("a Firefox page's menu offers nothing", same(await live.menu(await live.idOf("setup.html")), []));

await live.menu(mine.id, SHARE);
check("Share in the menu: Claude can read it", await until(() => canRead(mine.id)));
check("... it's listed as shared, and stays where it was", (await listed()).availableTabs.find((t) => t.tabId === mine.id)?.sharedByUser === true && (await tab(mine.id)).groupId === -1);
check("its menu now offers to stop, or to move it", same(await live.menu(mine.id), [UNSHARE, TO_CLAUDE]));
await live.menu(mine.id, UNSHARE);
check("Stop Sharing in the menu: Claude can't read it anymore", await until(async () => !await canRead(mine.id)));

// ---------- Claude's own window and group ----------
const own = await live.tab("/page?own");
const claudes = await tab(own.id);
const userWindow = (await tab(mine.id)).windowId;
check("Claude's tab: in a window of its own, in a group", claudes.windowId !== userWindow && claudes.groupId !== -1, show(claudes));
const group = await live.ext(`chrome.tabGroups.get(${claudes.groupId}).then((g) => [g.title, g.color])`);
check("... named Claude, orange", same(group, ["Claude", "orange"]), show(group));
const second = await live.tab("/page?second");
check("a second tab joins it", (await tab(second.id)).groupId === claudes.groupId);
check("Claude's tab's menu: out of the group, or not Claude's anymore", same(await live.menu(own.id), [UNSHARE, FROM_CLAUDE]));

// A link that opens a new tab from Claude's.
const links = await live.tab("/links");
r = await live.call("computer", { tabId: links.id, action: "left_click", ref: await live.ref(links.id, "New tab") });
const linked = await live.idOf("from-link");
check("a link that opens a new tab: it's Claude's, and Claude is told which", linked && await canRead(linked) && r.text.includes(String(linked)) && (await tab(linked)).groupId === claudes.groupId, r.text);

// ---------- there and back ----------
await open("left");
const moved = await open("moved");
await open("right");
const before = await tab(moved.id);
await live.menu(moved.id, TO_CLAUDE);
check("moved to Claude's window: in the group there, and Claude's", await until(async () => (await tab(moved.id)).groupId === claudes.groupId && (await tab(moved.id)).windowId === claudes.windowId) && await canRead(moved.id));
await live.menu(moved.id, FROM_CLAUDE);
const back = await until(async () => { const t = await tab(moved.id); return t.windowId === userWindow && t.groupId === -1 && t; });
check("moved out again: back in the user's window, at its old place", back && back.index === before.index, show([before, back]));
check("... and still shared", (await listed()).availableTabs.find((t) => t.tabId === moved.id)?.sharedByUser === true && await canRead(moved.id));

// Pinned: pinned again when it comes back.
const pinned = await open("pinned");
await live.ext(`chrome.tabs.update(${pinned.id}, { pinned: true }).then(() => 1)`);
await live.menu(pinned.id, TO_CLAUDE);
await until(async () => (await tab(pinned.id)).groupId === claudes.groupId);
check("a pinned tab can move to Claude too", (await tab(pinned.id)).groupId === claudes.groupId && !(await tab(pinned.id)).pinned);
await live.menu(pinned.id, FROM_CLAUDE);
check("... and is pinned again back home", await until(async () => { const t = await tab(pinned.id); return t.windowId === userWindow && t.pinned; }), show(await tab(pinned.id)));

// A tab in Claude's window, outside the group: back there, not into the group.
const guest = await open("guest", own.context);
await live.ext(`chrome.tabs.move(${guest.id}, { index: 0 }).then(() => 1)`);
await live.ext(`chrome.tabs.update(${guest.id}, { pinned: true }).then(() => 1)`);
await live.menu(guest.id, TO_CLAUDE);
await until(async () => (await tab(guest.id)).groupId === claudes.groupId);
await live.menu(guest.id, FROM_CLAUDE);
await until(async () => { const t = await tab(guest.id); return t.pinned && t.groupId === -1; });
await sleep(300);
check("from Claude's own window: back there, out of the group, and still shared", (await tab(guest.id)).windowId === claudes.windowId && (await tab(guest.id)).pinned && (await listed()).availableTabs.find((t) => t.tabId === guest.id)?.sharedByUser === true, show([await tab(guest.id), (await listed()).availableTabs]));

// ---------- the user takes one of Claude's ----------
await live.menu(second.id, UNSHARE);
check("Stop Sharing on Claude's own tab: out of the group, not Claude's, still open", await until(async () => (await tab(second.id)).groupId === -1) && !await canRead(second.id) && (await tab(second.id)).windowId === claudes.windowId);
await live.ext(`chrome.tabs.ungroup([${linked}]).then(() => 1)`); // as dragging it out does
check("dragged out of the group: not Claude's anymore", await until(async () => !await canRead(linked)));
await live.ext(`chrome.tabs.group({ groupId: ${claudes.groupId}, tabIds: [${linked}] }).then(() => 1)`);
check("dragged into the group: Claude's", await until(() => canRead(linked)));

// ---------- Claude asks for a tab ----------
const wanted = await open("wanted", moved.context); // (between others, so that its place says something)
let asking = live.start("tabs_request_access", { reason: "To read the <b>page</b>.", query: "wanted" });
let share = await browser.tabAt("share.html");
await until(() => browser.eval(share, `document.querySelectorAll("#tabs li").length > 0`));
const window1 = await browser.eval(share, `({ reason: document.getElementById("reason").textContent, first: document.querySelector("#tabs li").className, names: [...document.querySelectorAll(".tab-title")].length, picked: document.querySelectorAll("input:checked").length, off: document.getElementById("share").disabled, own: document.body.innerText.includes("page?own"), ids: [...document.querySelectorAll("#tabs input")].map((i) => Number(i.value)) })`);
check("the question: Claude's reason as text, the tab it means first, none picked for the user", window1.reason === "To read the <b>page</b>." && window1.first === "match" && window1.picked === 0 && window1.off === true && window1.ids[0] === wanted.id, show(window1));
check("... with neither Claude's tabs, shared ones nor Firefox's pages in the list", !window1.ids.includes(own.id) && !window1.ids.includes(moved.id) && window1.ids.length === (await live.tabs()).filter((t) => t.url.startsWith("http") && t.groupId === -1 && ![moved.id, pinned.id, guest.id].includes(t.id)).length, show(window1.ids));
await browser.clickOn(share, `input[value="${wanted.id}"]`);
await browser.clickOn(share, "#share");
r = await asking.done();
check("the user picks it: Claude gets that tab only", !r.error && r.text.includes(String(wanted.id)) && await canRead(wanted.id) && !await canRead(mine.id), r.text);

asking = live.start("tabs_request_access", { reason: "Again." });
share = await browser.tabAt("share.html");
await until(() => browser.eval(share, `document.querySelectorAll("#tabs li").length > 0`));
await browser.clickOn(share, "#decline");
r = await asking.done();
check("the user says no: Claude is told, nothing is shared", /declin|didn't share|chose not/i.test(r.text) && !await canRead(mine.id), r.text);
asking = live.start("tabs_request_access", {});
await browser.tabAt("share.html");
await sleep(300);
await live.ext(`chrome.tabs.query({ url: chrome.runtime.getURL("share.html") + "*" }).then(([t]) => chrome.windows.remove(t.windowId)).then(() => 1)`);
r = await asking.done(10000);
check("the user closes the window: the same as a no", /declin|didn't share|chose not/i.test(r.text), r.text);

// ---------- handing over ----------
const wantedBefore = await tab(wanted.id);
const inFront = async () => (await live.tabs()).filter((t) => t.active).map((t) => t.id).sort();
answers.push({ action: "accept", content: { move: true } });
r = await live.call("tabs_request_handover", { tabIds: [wanted.id] });
check("handover, with a yes: it moves to Claude's window", !r.error && (await tab(wanted.id)).groupId === claudes.groupId, r.text);
check("... and Claude is told how to give it back", /tabs_release/.test(r.text), r.text);
r = await live.call("tabs_request_handover", { tabIds: [mine.id] });
check("handover of a tab that isn't shared: refused", r.error && (await tab(mine.id)).windowId === userWindow, r.text);

// ---------- giving a handed-over tab back ----------
const front = await inFront();
r = await live.call("tabs_release", { tabId: wanted.id });
let given = await tab(wanted.id);
check("tabs_release of a handed-over tab: back in the user's window, at its place, in no group", !r.error && given.windowId === userWindow && given.index === wantedBefore.index && given.groupId === -1, show([r.text, wantedBefore, given]));
check("... no longer Claude's, nor shared", !await canRead(wanted.id) && !(await listed()).availableTabs.some((t) => t.tabId === wanted.id));
check("... and the user keeps looking at what they were", !given.active && same((await inFront()).filter((id) => front.includes(id) && id !== wanted.id), front.filter((id) => id !== wanted.id)), show([front, await inFront()]));
await sleep(500); // the browser's own word of the move comes later
check("... also a moment later", !await canRead(wanted.id));
r = await live.call("tabs_release", { tabId: wanted.id });
check("tabs_release again: it isn't Claude's to give", r.error && await tab(wanted.id), r.text);
r = await live.call("tabs_release", { tabId: own.id });
check("tabs_release of a tab Claude opened: refused, it stays", r.error && /one of Claude's own tabs/.test(r.text) && (await tab(own.id)).groupId === claudes.groupId, r.text);
await live.ext(`chrome.tabs.move(${mine.id}, { windowId: ${claudes.windowId}, index: -1 }).then(() => chrome.tabs.group({ groupId: ${claudes.groupId}, tabIds: [${mine.id}] })).then(() => 1)`);
await until(() => canRead(mine.id));
r = await live.call("tabs_release", { tabId: mine.id });
check("tabs_release of a tab the user dragged in: refused, and Claude isn't sent to close it", r.error && /leave it open/.test(r.text) && (await tab(mine.id)).groupId === claudes.groupId, r.text);
await live.ext(`chrome.tabs.ungroup([${mine.id}]).then(() => chrome.tabs.move(${mine.id}, { windowId: ${userWindow}, index: -1 })).then(() => 1)`);
await until(async () => !await canRead(mine.id));
// Its window closed meanwhile: it goes to another of the user's.
const alone = await open("alone");
await live.ext(`chrome.windows.create({ tabId: ${alone.id} }).then(() => 1)`);
const aloneWindow = (await tab(alone.id)).windowId;
await live.menu(alone.id, TO_CLAUDE);
await until(async () => (await tab(alone.id)).groupId === claudes.groupId);
r = await live.call("tabs_release", { tabId: alone.id });
given = await tab(alone.id);
check("tabs_release, its window gone: in another of the user's, not Claude's", !r.error && ![aloneWindow, claudes.windowId].includes(given.windowId) && given.groupId === -1 && !await canRead(alone.id), show([r.text, given]));

// ---------- closing and giving up ----------
r = await live.call("tabs_release", { tabId: moved.id });
check("tabs_release: Claude lets go of a shared tab", !r.error && !await canRead(moved.id) && await tab(moved.id), r.text);
r = await live.call("tabs_close_mcp", { tabId: mine.id });
check("Claude can't close the user's tab", r.error && await tab(mine.id), r.text);
r = await live.call("tabs_close_mcp", { tabIds: [own.id, links.id] });
check("Claude closes its own", !r.error && !await tab(own.id) && !await tab(links.id), r.text);

// ---------- the user's only tab, handed over ----------
// Every window of the user's is closed, so it gets a new one. (The setup page,
// which runs the checks, waits in Claude's window, outside the group.)
const keeper = await live.tab("/page?keeper");
const claudeWindow = (await tab(keeper.id)).windowId;
const setupId = await live.idOf("setup.html");
await live.ext(`chrome.tabs.move(${setupId}, { windowId: ${claudeWindow}, index: -1 }).then(() => 1)`);
const others = (await live.tabs()).filter((t) => t.windowId !== claudeWindow && t.id !== moved.id).map((t) => t.id);
await live.ext(`chrome.tabs.remove(${JSON.stringify(others)}).then(() => 1)`);
await live.menu(moved.id, TO_CLAUDE);
await until(async () => (await tab(moved.id)).windowId === claudeWindow);
check("the user's only tab, handed over: only Claude's window is left", (await live.tabs()).every((t) => t.windowId === claudeWindow), show(await live.tabs()));
r = await live.call("tabs_release", { tabId: moved.id });
given = await tab(moved.id);
check("... tabs_release: it gets a window of its own", !r.error && given.windowId !== claudeWindow && given.groupId === -1 && !await canRead(moved.id), show([r.text, given]));

await live.stop();
done();
process.exit();
