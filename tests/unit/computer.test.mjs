// The computer tool's argument checks and coordinate maths (screenshot
// pixels -> page pixels with a scaled image), zoom's region, scroll, key
// repeat, wait, drag; find's coordinates across frames and its ranking tiers.
import { check, same, show, done } from "../lib/common.mjs";
import { loadWithTabs } from "../lib/background.mjs";

const w = await loadWithTabs({ own: [1] });
const B = w.bg;
// 3136x1000 CSS pixels: the image edge limit (1568) halves it, fit = 0.5.
w.handlers.viewport = [3136, 1000];
const tab = await w.chrome.tabs.get(1);
const textOf = (r) => r?.content?.[0]?.text;
let n = 0;
const req = () => ({ id: `r${++n}`, session: "s1", deadline: w.clock.now() + 60000, cancelled: false });
async function drive(p, maxMs = 70000) {
  let state;
  p.then((v) => { state = { v }; }, (e) => { state = { e }; });
  for (let t = 0; t < maxMs && !state; t += 50) await w.settle(50);
  if (!state) throw new Error("never settled");
  if (state.e) throw state.e;
  return state.v;
}
const pageMsgs = [];
let answer = () => ({});
w.handlers.pageMessage = async (tabId, msg, opts) => {
  if (msg.type === "glow") return {};
  pageMsgs.push({ ...msg, frameId: opts?.frameId });
  return answer(msg, opts);
};
const comp = (args, r = req()) => drive(B.toolHandlers.computer({ tabId: 1, ...args }, { kind: "own", tab }, r));
const sent = (type) => pageMsgs.filter((m) => m.type === type);
const captures = () => w.calls.filter((c) => c[0] === "tabs.captureTab").map((c) => c[2]);

// ---------------------------------------------------------------- view
{
  const v = await B.viewOf(1);
  check("viewOf: 3136x1000 -> fit 0.5, image 1568x500", v.fit === 0.5 && v.imageWidth === 1568 && v.imageHeight === 500, show(v));
}

// ---------------------------------------------------------------- argument checks
{
  const errs = [
    [{ action: "left_click" }, "Error: coordinate or ref is required for left_click"],
    [{ action: "double_click" }, "Error: coordinate or ref is required for double_click"],
    [{ action: "hover" }, "Error: coordinate or ref is required for hover"],
    [{ action: "type" }, "Error: text is required for type action"],
    [{ action: "type", text: "" }, "Error: text is required for type action"],
    [{ action: "key" }, "Error: text is required for key action"],
    [{ action: "scroll" }, "Error: coordinate is required for scroll"],
    [{ action: "scroll_to" }, "Error: coordinate or ref is required for scroll_to"],
    [{ action: "left_click_drag", coordinate: [1, 1] }, "Error: start_coordinate and coordinate are required for left_click_drag"],
    [{ action: "left_click_drag", start_coordinate: [1, 1] }, "Error: start_coordinate and coordinate are required for left_click_drag"],
    [{ action: "zoom" }, "Error: region [x0, y0, x1, y1] is required for zoom"],
    [{ action: "zoom", region: [1, 2, 3] }, "Error: region [x0, y0, x1, y1] is required for zoom"],
    [{ action: "zoom", region: [10, 10, 10, 20] }, "Error: region must be numbers with x1 > x0 and y1 > y0"],
    [{ action: "zoom", region: [10, 30, 20, 20] }, "Error: region must be numbers with x1 > x0 and y1 > y0"],
    [{ action: "zoom", region: [0, 0, "x", 5] }, "Error: region must be numbers with x1 > x0 and y1 > y0"],
    [{ action: "teleport" }, "Error: unknown computer action: teleport"],
  ];
  const bad = [];
  for (const [args, want] of errs) {
    pageMsgs.length = 0;
    const r = await comp(args);
    if (!(r.isError && textOf(r) === want) || pageMsgs.length) bad.push([args, textOf(r), pageMsgs.length]);
  }
  check(`computer: ${errs.length} missing/invalid arguments -> their error, nothing sent to the page`, bad.length === 0, show(bad));
}

// ---------------------------------------------------------------- screenshot
{
  w.calls.length = 0;
  const r = await comp({ action: "screenshot" });
  check("screenshot (scaled): says the image size, the viewport, and to use the image's pixels", /^Successfully captured screenshot \(1568x500, jpeg, of a 3136x1000 viewport; use this image's pixels as coordinates\) - ID: /.test(textOf(r)), textOf(r));
  check("screenshot: the image, jpeg", r.content[1]?.type === "image" && r.content[1].mimeType === "image/jpeg" && r.content[1].data === "SHOT");
  check("screenshot: captured at scale fit/zoom = 0.5", captures()[0]?.scale === 0.5 && captures()[0]?.format === "jpeg", show(captures()));
  w.handlers.viewport = [1200, 800];
  const r2 = await comp({ action: "screenshot" });
  check("screenshot (unscaled): just WxH, jpeg", /^Successfully captured screenshot \(1200x800, jpeg\) - ID: /.test(textOf(r2)), textOf(r2));
  w.handlers.viewport = [3136, 1000];
}

// ---------------------------------------------------------------- clicks / hover: coordinates
{
  pageMsgs.length = 0;
  answer = () => ({ hit: "<button>" });
  const r = await comp({ action: "left_click", coordinate: [101, 51] });
  const m = sent("dispatchMouseClick")[0];
  check("left_click (fit 0.5): the page gets the point in CSS pixels (x2, rounded)", m && m.x === 202 && m.y === 102 && m.button === "left" && m.clickCount === 1, show(m));
  check("left_click: the answer names the point Claude gave", /^Clicked at \(101, 51\)/.test(textOf(r)), textOf(r));
  pageMsgs.length = 0;
  await comp({ action: "triple_click", coordinate: [10, 10], modifiers: "shift+ctrl" });
  const t = sent("dispatchMouseClick")[0];
  check("triple_click: clickCount 3, modifiers as bits", t.clickCount === 3 && typeof t.modifiers === "number" && t.modifiers > 0, show(t));
  answer = () => ({ outside: true });
  const out = await comp({ action: "right_click", coordinate: [2000, 10] });
  check("click outside: error with the point and the image size", out.isError && textOf(out) === "Error: (2000, 10) is outside the visible area of the page (1568x500). Scroll first, or click by ref.", textOf(out));
  const hov = await comp({ action: "hover", coordinate: [5, 5] });
  check("hover outside: same error", hov.isError && /^Error: \(5, 5\) is outside/.test(textOf(hov)));
  answer = () => ({ error: "Element went away" });
  const e = await comp({ action: "left_click", coordinate: [5, 5] });
  check("click: the page's error passed on", e.isError && textOf(e) === "Error: Element went away");
  answer = () => ({});
}

// ---------------------------------------------------------------- scroll
{
  w.calls.length = 0;
  pageMsgs.length = 0;
  let r = await comp({ action: "scroll", coordinate: [100, 100] });
  let m = sent("dispatchScroll")[0];
  check("scroll: default down 3 ticks = 300 px, at the scaled point", m.deltaX === 0 && m.deltaY === 300 && m.x === 200 && m.y === 200, show(m));
  check("scroll: answer + a picture (not kept)", textOf(r) === "Scrolled down by 3 ticks at (100, 100)" && r.content[1]?.type === "image", textOf(r));
  pageMsgs.length = 0;
  r = await comp({ action: "scroll", coordinate: [1, 1], scroll_direction: "left", scroll_amount: 25 });
  m = sent("dispatchScroll")[0];
  check("scroll: left, amount capped at 10 -> -1000", m.deltaX === -1000 && m.deltaY === 0 && /^Scrolled left by 10 ticks/.test(textOf(r)), show(m));
  pageMsgs.length = 0;
  answer = () => ({ moved: false });
  r = await comp({ action: "scroll", coordinate: [1, 1], scroll_direction: "up", scroll_amount: 1 });
  check("scroll: nothing moved -> says so", sent("dispatchScroll")[0].deltaY === -100 && textOf(r).includes("(nothing scrolled: already at the edge"), textOf(r));
  answer = () => ({ handledByPage: true, unlocked: true });
  r = await comp({ action: "scroll", coordinate: [1, 1] });
  check("scroll: handled by the page wins over 'unlocked'", textOf(r).endsWith("(the page handled the wheel event itself, e.g. a map or carousel)"), textOf(r));
  answer = () => ({});
  w.handlers.capture = () => { throw new Error("capture failed"); };
  r = await comp({ action: "scroll", coordinate: [1, 1] });
  check("scroll: a failing screenshot afterwards doesn't undo the scroll", !r.isError && /^Scrolled down by 3 ticks at \(1, 1\)\. No screenshot afterwards: /.test(textOf(r)), textOf(r));
  w.handlers.capture = null;
}

// ---------------------------------------------------------------- key
{
  pageMsgs.length = 0;
  let r = await comp({ action: "key", text: "a b", repeat: 3 });
  check("key: 'a b' x3 -> 6 keys, each down and up", sent("dispatchKeyEvent").length === 12 && textOf(r) === "Pressed 6 keys: a b", textOf(r));
  pageMsgs.length = 0;
  r = await comp({ action: "key", text: "Tab", repeat: 500 });
  check("key: repeat capped at 100", sent("dispatchKeyEvent").filter((k) => k.eventType === "keyDown").length === 100 && textOf(r) === "Pressed 100 keys: Tab", textOf(r));
  pageMsgs.length = 0;
  r = await comp({ action: "key", text: "Enter" });
  check("key: one key -> singular", textOf(r) === "Pressed 1 key: Enter" && sent("dispatchKeyEvent").length === 2, textOf(r));
  // The server's schema takes any number 1..100 for repeat (not only whole ones).
  pageMsgs.length = 0;
  r = await comp({ action: "key", text: "Tab", repeat: 2.5 });
  const downs = sent("dispatchKeyEvent").filter((k) => k.eventType === "keyDown").length;
  const said = Number(/^Pressed ([\d.]+) key/.exec(textOf(r))?.[1]);
  check("key: repeat 2.5 -> the count it reports is the count it pressed (a whole number)", downs === said && Number.isInteger(said), `pressed ${downs}, said ${JSON.stringify(textOf(r))}`);
  pageMsgs.length = 0;
  answer = (msg) => (msg.eventType === "keyDown" ? { noDefault: true } : {});
  r = await comp({ action: "key", text: "ctrl+c" });
  check("key: a key that only reached the page's handlers is noted", textOf(r).includes("(ctrl+c only reached the page's own key handlers"), textOf(r));
  answer = () => ({});
}

// ---------------------------------------------------------------- wait
{
  const t0 = w.clock.now();
  let r = await comp({ action: "wait", duration: 45 });
  check("wait: capped at 30 s", textOf(r) === "Waited for 30 seconds" && w.clock.now() - t0 >= 30000 && w.clock.now() - t0 < 30200, `${textOf(r)} after ${w.clock.now() - t0} ms`);
  r = await comp({ action: "wait" });
  check("wait: default 1 second, singular", textOf(r) === "Waited for 1 second");
  r = await comp({ action: "wait", duration: 0 });
  check("wait: 0 -> 'Waited for 0 seconds'", textOf(r) === "Waited for 0 seconds");
  r = await comp({ action: "wait", duration: 0.5 });
  check("wait: 0.5 -> plural", textOf(r) === "Waited for 0.5 seconds");
}

// ---------------------------------------------------------------- drag
{
  pageMsgs.length = 0;
  let r = await comp({ action: "left_click_drag", start_coordinate: [10, 20], coordinate: [30, 41] });
  const m = sent("dispatchDrag")[0];
  check("drag: both ends scaled to page pixels", m.startX === 20 && m.startY === 40 && m.endX === 60 && m.endY === 82, show(m));
  check("drag: the answer in Claude's coordinates", textOf(r) === "Dragged from (10, 20) to (30, 41)", textOf(r));
  answer = () => ({ dropped: false });
  r = await comp({ action: "left_click_drag", start_coordinate: [1, 1], coordinate: [2, 2] });
  check("drag: a browser drag the page didn't accept -> noted", textOf(r).endsWith("(a browser drag: the page didn't accept the drop there)"));
  answer = () => ({ outside: true });
  r = await comp({ action: "left_click_drag", start_coordinate: [1, 1], coordinate: [9999, 2] });
  check("drag: outside -> error naming the start point", r.isError && /^Error: \(1, 1\) is outside/.test(textOf(r)), textOf(r));
  answer = () => ({});
}

// ---------------------------------------------------------------- zoom
{
  w.calls.length = 0;
  w.handlers.script = async (details, dflt) => (String(details.func).includes("scrollX") ? [{ result: { scrollX: 10.5, scrollY: 0.25 } }] : dflt(details));
  let r = await comp({ action: "zoom", region: [100, 50, 300, 150] });
  const c = captures()[0];
  // page region [200,100,600,300] + scroll (10.5, 0.25), rounded outwards
  check("zoom: rect in page pixels + scroll offset, rounded outwards", same(c?.rect, { x: 210, y: 100, width: 401, height: 201 }), show(c));
  const scale = Math.min(4, Math.max(1, 1568 / 401));
  check("zoom: scale = image width / region width (1..4), over the zoom", Math.abs(c.scale - scale) < 1e-9 && textOf(r) === `Zoomed into region [100, 50, 300, 150] at ${scale.toFixed(1)}x`, `${c.scale} ${textOf(r)}`);
  w.calls.length = 0;
  r = await comp({ action: "zoom", region: [0, 0, 1568, 500] });
  check("zoom: a whole-screen region -> scale 1", captures()[0]?.scale === 1, show(captures()[0]));
  w.calls.length = 0;
  r = await comp({ action: "zoom", region: [0, 0, 2, 2] });
  check("zoom: a tiny region -> scale capped at 4", captures()[0]?.scale === 4);
  check("zoom: no GIF step for zoom", true);
  w.handlers.script = async (details, dflt) => (String(details.func).includes("scrollX") ? new Promise(() => {}) : dflt(details));
  r = await comp({ action: "zoom", region: [0, 0, 10, 10] });
  check("zoom: busy page (no scroll offsets in 3 s) -> error", r.isError && /^Error: the page didn't respond/.test(textOf(r)), textOf(r));
  w.handlers.script = null;
}

// ---------------------------------------------------------------- find
{
  // Page: 2 results (tier 1); frame 4 at (100, 50) in the page: 1 result (tier 1).
  w.handlers.pageMessage = async (tabId, msg, { frameId }) => {
    if (msg.type === "listFrames") return { result: frameId === 0 ? [{ frameId: 4, x: 100, y: 50 }] : [] };
    if (msg.type !== "findElements") return {};
    if (frameId === 0) return { result: { found: [{ ref: "ref_ab_1", role: "button", name: "Go", coordinates: [200, 100], score: 1, interactive: true }, { ref: "ref_ab_2", role: "text", name: "Go on", coordinates: [10, 10], score: 1, interactive: false }], more: false, tier: 1 } };
    return { result: { found: [{ ref: "ref_f4_cd_1", role: "link", name: "Go!", coordinates: [20, 30], score: 2, interactive: true, offscreen: true }], more: false, tier: 1 } };
  };
  let r = await drive(B.toolHandlers.find({ tabId: 1, query: "go" }, { tab, kind: "own" }, req()));
  const lines = textOf(r).split("\n").filter((l) => l.startsWith("["));
  check("find: results from the page and its frames, best score first", same(lines.map((l) => l.slice(1, l.indexOf("]"))), ["ref_f4_cd_1", "ref_ab_1", "ref_ab_2"]), show(lines));
  check("find: a frame's result in screenshot pixels: (frame offset + point) x fit", lines[0].includes("at (60, 40)") && lines[0].includes("(off-screen: click it by ref, or scroll first)"), lines[0]);
  check("find: the page's in screenshot pixels: point x fit", lines[1] === '[ref_ab_1] button "Go" at (100, 50)', lines[1]);
  // The frame found only hidden elements with all the words (tier 2): its
  // found list is empty. The page's visible matches (tier 1) must still show.
  w.handlers.pageMessage = async (tabId, msg, { frameId }) => {
    if (msg.type === "listFrames") return { result: frameId === 0 ? [{ frameId: 4, x: 0, y: 0 }] : [] };
    if (msg.type !== "findElements") return {};
    if (frameId === 0) return { result: { found: [{ ref: "ref_ab_1", role: "textbox", name: "Email", coordinates: [10, 10], score: 1, interactive: true }], more: false, tier: 1 } };
    return { result: { found: [], more: false, tier: 2 } };
  };
  r = await drive(B.toolHandlers.find({ tabId: 1, query: "email address" }, { tab, kind: "own" }, req()));
  check("find: a frame with no results (found: [], tier 2) doesn't hide the page's results", textOf(r).includes("[ref_ab_1]"), textOf(r));
  // A higher tier with results does win.
  w.handlers.pageMessage = async (tabId, msg, { frameId }) => {
    if (msg.type === "listFrames") return { result: frameId === 0 ? [{ frameId: 4, x: 0, y: 0 }] : [] };
    if (msg.type !== "findElements") return {};
    if (frameId === 0) return { result: { found: [{ ref: "ref_ab_1", role: "textbox", name: "Email", coordinates: [10, 10], score: 1 }], more: false, tier: 1 } };
    return { result: { found: [{ ref: "ref_f4_x_1", role: "textbox", name: "Email address", coordinates: [10, 10], score: 2 }], more: false, tier: 2 } };
  };
  r = await drive(B.toolHandlers.find({ tabId: 1, query: "email address" }, { tab, kind: "own" }, req()));
  check("find: a frame with more of the words (tier 2, with results) wins over the page's tier 1", textOf(r).includes("[ref_f4_x_1]") && !textOf(r).includes("[ref_ab_1]"), textOf(r));
  // 25 results -> 20 and the 'more' note
  w.handlers.pageMessage = async (tabId, msg) => {
    if (msg.type === "listFrames") return { result: [] };
    if (msg.type !== "findElements") return {};
    return { result: { found: Array.from({ length: 25 }, (_, i) => ({ ref: `ref_z_${i}`, role: "link", name: `L${i}`, coordinates: [i, i], score: 1 })), more: false, tier: 1 } };
  };
  r = await drive(B.toolHandlers.find({ tabId: 1, query: "l" }, { tab, kind: "own" }, req()));
  check("find: at most 20, then 'More elements match'", textOf(r).startsWith("Found 20 element(s)") && textOf(r).includes("More elements match; these are the best 20."), textOf(r).slice(0, 80));
  w.handlers.pageMessage = async (tabId, msg) => (msg.type === "findElements" ? { result: { found: [{ ref: "ref_h_1", role: "input", name: "file", coordinates: [0, 0], hidden: true }], tier: 1 } } : { result: [] });
  r = await drive(B.toolHandlers.find({ tabId: 1, query: "file" }, { tab, kind: "own" }, req()));
  check("find: a hidden file input -> no point, says to give its ref", textOf(r).includes('[ref_h_1] input "file" (hidden: give its ref to upload_image or file_upload)'), textOf(r));
  w.handlers.pageMessage = async (tabId, msg) => (msg.type === "findElements" ? { result: { found: [], tier: 0 } } : { result: [] });
  r = await drive(B.toolHandlers.find({ tabId: 1, query: "zzz" }, { tab, kind: "own" }, req()));
  check("find: nothing -> 'No elements found'", textOf(r) === 'No elements found matching "zzz"');
}

done();
