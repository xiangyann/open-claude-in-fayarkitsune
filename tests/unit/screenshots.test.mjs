// Screenshots never show a tab that isn't Claude's: what happens when the
// user switches tabs, moves the tab or takes it back while one is taken.
import { check, done, show } from "../lib/common.mjs";
import { loadWithTabs } from "../lib/background.mjs";

let id = 0;
// A shared tab 21 in the user's window 2, next to their own tab 30.
async function world({ inPlace = false } = {}) {
  const w = await loadWithTabs({ own: [11], shared: [21], other: [30] });
  w.tabs.get(30).active = true;
  if (!inPlace) w.handlers.capture = async () => { throw new Error("no size to draw at"); };
  // What a window shows is its active tab.
  w.shots = [];
  w.chrome.tabs.captureVisibleTab = async (windowId) => {
    const shown = [...w.tabs.values()].find((t) => t.windowId === windowId && t.active);
    w.shots.push(shown.id);
    return `data:image/jpeg;base64,TAB${shown.id}`;
  };
  const update = w.chrome.tabs.update;
  w.chrome.tabs.update = async (tabId, props) => {
    const tab = w.tabs.get(tabId);
    if (props.active && tab) for (const t of w.tabs.values()) if (t.windowId === tab.windowId) t.active = false;
    return update(tabId, props);
  };
  w.open();
  await w.settle();
  w.shoot = async (tabId = 21) => {
    const request = `s-${++id}`;
    w.bg.handleToolRequest(request, "computer", { tabId, action: "screenshot" }, w.bg.EXTENSION_VERSION, false, 60000);
    await w.settle(20000);
    const answer = w.answers(request)[0];
    const result = answer?.result;
    return { error: Boolean(answer?.error || result?.isError), text: answer?.error ?? result?.content?.filter((c) => c.type === "text").map((c) => c.text).join("\n") ?? "(no answer)", images: (result?.content || []).filter((c) => c.type === "image").map((c) => c.data) };
  };
  return w;
}
const activate = (w, tabId) => { for (const t of w.tabs.values()) if (t.windowId === w.tabs.get(tabId).windowId) t.active = t.id === tabId; };

// ---------- drawn in place ----------
let w = await world({ inPlace: true });
let r = await w.shoot();
check("in place: the user's window stays on their tab", r.images[0] === "SHOT" && w.tabs.get(30).active && !w.shots.length, show(r));
w.handlers.capture = async () => { w.bg.sharedTabs.delete(21); return "data:image/jpeg;base64,LATE"; };
r = await w.shoot();
check("taken back while it's drawn: no picture", r.error && !r.images.length, show(r));

// ---------- through the window ----------
w = await world();
r = await w.shoot();
check("when it can't be drawn in place: made active, then the window's tab", r.images[0] === "TAB21" && w.shots.join() === "21", show(r));

w = await world();
const visible = w.chrome.tabs.captureVisibleTab;
w.chrome.tabs.captureVisibleTab = async (windowId) => { activate(w, 30); return visible(windowId); };
r = await w.shoot();
check("the user switches tabs just before the capture: their tab's picture is dropped", r.error && !r.images.length && w.shots.includes(30) && /switched away or moved/.test(r.text), show(r));

w = await world();
w.chrome.tabs.captureVisibleTab = async (windowId) => { const shot = `data:image/jpeg;base64,TAB${windowId}`; w.tabs.get(21).windowId = 3; return shot; };
r = await w.shoot();
check("the tab moves to another window meanwhile: dropped", r.error && !r.images.length && /switched away or moved/.test(r.text), show(r));

w = await world();
w.chrome.tabs.captureVisibleTab = async () => { w.bg.sharedTabs.delete(21); return "data:image/jpeg;base64,TAB21"; };
r = await w.shoot();
check("the user stops sharing it meanwhile: dropped", r.error && !r.images.length, show(r));

w = await world();
w.chrome.tabs.update = async () => ({}); // something else keeps coming to the front
r = await w.shoot();
check("it can't be made the active tab: an error, nothing captured", r.error && !w.shots.length && /another tab kept becoming the active one/.test(r.text), show(r));

w = await world();
r = await w.shoot(30);
check("a tab that isn't shared: nothing is captured at all", r.error && !w.shots.length && !w.calls.some((c) => c[0] === "tabs.captureTab"), show(r));
done();
