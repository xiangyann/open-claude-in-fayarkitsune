// The computer handler (coveredNote, request.gifStep) and runInTab (order of
// finish and addGifFrame, the page-tool rule for gif_creator export), and a
// recording end to end through runInTab.
import { check, same, show, done } from "../lib/common.mjs";
import { bg, lib, take, between, stmt, method, context, run, fakeClock, settled } from "../lib/extension.mjs";

const GIF_SECTION = between(bg, "// --- GIF recordings (gif_creator) ---", "// --- Page loads a click or a key starts ---");
const COMPUTER = method(bg, "  async computer(args, { kind }, request) {");
const GIF_HANDLER = method(bg, "  async gif_creator(args, control, request) {");

function world({ fit = 1 } = {}) {
  const clock = fakeClock();
  const log = [];
  const ctx = context({
    ...clock.globals(),
    controlled: new Set([1, 2]),
    isControlledNow(id) { return ctx.controlled.has(id); },
    canActIn(id, request) { return ctx.controlled.has(id) || (request?.playbackTab === id && id !== undefined); },
    async focusAnchor() { return null; }, noteClaudeStep() {}, blockedSiteOf() { return null; },
    TOOLS_ON_BLOCKED_SITES: new Set(["navigate", "tabs_close_mcp", "tabs_release", "set_tab_focus"]),
    TOOLS_AFTER_STOP: new Set(["tabs_close_mcp", "tabs_release", "set_tab_focus"]),
    blockedSitesReady: Promise.resolve(), takeStop: () => false, reopenedTabs: new Map(),
    debugEvent() {},
    settingsFor: () => ({ humanize: false, humanize_speed: "natural" }),
    view: { fit, zoom: 1, width: 1000, height: 800, imageWidth: Math.round(1000 * fit), imageHeight: Math.round(800 * fit) },
    async viewOf() { return ctx.view; },
    locate: null, // what locateRef answers
    async pageMessage(tabId, request, message, frameId = 0) {
      log.push(["page", message.type, frameId, message]);
      if (message.type === "locateRef") return { result: ctx.locate };
      return {};
    },
    pointReply: (message, frameId) => ({ hit: "button#buy", frameId }),
    async pointMessage(tabId, request, message, frameId = 0) {
      log.push(["point", message.type, frameId, message]);
      return ctx.pointReply(message, frameId);
    },
    watchNavigation: () => async () => "",
    keyFrames: new Map(),
    async openLinkInNewTab() { return { tab: { id: 9 }, where: "in Claude's tab group" }; },
    async sleep(ms) { log.push(["sleep", ms]); },
    shots: 0,
    async takeScreenshot(tabId, request, options) {
      log.push(["shot", tabId, options]);
      ctx.shots++;
      return { base64: `SHOT${ctx.shots}`, imageId: options?.keep === false ? null : `screenshot_${ctx.shots}`, view: { fit: 1, width: 1000, height: 800, imageWidth: 1000, imageHeight: 800 } };
    },
    lastScreenshots: new Map(),
    screenshotStore: new Map(),
    async keyFrame() { return 0; },
    async sendContentMessage(tabId, message) {
      log.push(["content", message.type]);
      if (message.type === "typeChar") return { inserted: true, editable: true };
      return {};
    },
    typingPause: () => 0,
    chrome: { scripting: { executeScript: async () => [{ result: { scrollX: 0, scrollY: 0 } }] }, runtime: { getURL: (p) => p }, tabs: { get: async (id) => ({ id, url: "https://a.example/" }) } },
    fetch: async () => { throw new Error("offline"); },
  });
  run(ctx, lib("keys.js"), "keys.js");
  run(ctx, [
    take(bg, "function textResult(text) {"),
    take(bg, "function errorResult(text) {"),
    take(bg, "function addNote(result, note) {"),
    stmt(bg, "const CONTENT_TIMEOUT_MS = "),
    take(bg, "function stepTimeout(request) {"),
    stmt(bg, "const TYPING_MARGIN_MS = ", "\n"),
    take(bg, "function refFrame(ref) {"),
    stmt(bg, "const CLICKS = {", "};\n"),
    GIF_SECTION,
    `const toolHandlers = {\n${COMPUTER}\n${GIF_HANDLER}\n};\nthis.handlers = toolHandlers;`,
  ].join("\n"), "computer.js");
  const request = (extra = {}) => ({ session: "s1", deadline: clock.now() + 55000, budget: 55000, cancelled: false, ...extra });
  const computer = async (args, req = request()) => ({ result: await ctx.handlers.computer({ tabId: 1, ...args }, { tab: { id: 1 }, kind: "own" }, req), req });
  return { ctx, clock, log, request, computer, recs: run(ctx, "gifRecordings") };
}
const text = (r) => r?.content?.find((i) => i.type === "text")?.text ?? "";
const NOTE = (who, ref = "ref_3") => `. Note: ${who} is on top of ${ref} at that point, so it received the input instead`;

// ---------------------------------------------------------------- coveredNote
{
  const w = world();
  w.ctx.locate = { x: 50, y: 60, coveredBy: "div.cookie-banner" };
  w.ctx.pointReply = () => ({ hit: "div.cookie-banner" });
  const { result } = await w.computer({ action: "left_click", ref: "ref_3" });
  const click = w.log.find((e) => e[0] === "point")?.[3];
  check("covered ref click: asks the page to clear a tooltip, naming the ref", click?.clearTooltip === true && click.ref === "ref_3", show(click));
  check("covered ref click: note names what covered it", text(result) === `Clicked at (50, 60)${NOTE("div.cookie-banner")}`, text(result));
}
{
  const w = world();
  w.ctx.locate = { x: 50, y: 60, coveredBy: "div[role=tooltip]" };
  w.ctx.pointReply = () => ({ hit: "button#buy", tooltipCleared: true, reachedRef: true });
  const { result } = await w.computer({ action: "left_click", ref: "ref_3" });
  check("tooltip cleared and the ref reached: no note", text(result) === "Clicked at (50, 60)", text(result));
}
{
  const w = world();
  w.ctx.locate = { x: 50, y: 60, coveredBy: "div[role=tooltip]" };
  w.ctx.pointReply = () => ({ hit: "span.overlay", tooltipCleared: true, reachedRef: false });
  const { result } = await w.computer({ action: "double_click", ref: "ref_3" });
  check("tooltip cleared, something else got it: note names what the click reached", text(result) === `Double-clicked at (50, 60)${NOTE("span.overlay")}`, text(result));
}
{
  const w = world();
  w.ctx.locate = { x: 50, y: 60 };
  const { result } = await w.computer({ action: "left_click", ref: "ref_3" });
  const click = w.log.find((e) => e[0] === "point")?.[3];
  check("uncovered ref: no tooltip clearing, no note", !("clearTooltip" in click) && !("ref" in click) && text(result) === "Clicked at (50, 60)", show(click) + " " + text(result));
}
{
  const w = world();
  w.ctx.locate = { x: 50, y: 60, coveredBy: "div.cookie-banner" };
  const { result } = await w.computer({ action: "hover", ref: "ref_3" });
  const move = w.log.find((e) => e[0] === "point")?.[3];
  check("covered ref hover: note names the cover, no tooltip clearing", text(result) === `Hovered at (50, 60)${NOTE("div.cookie-banner")}` && !("clearTooltip" in move), text(result));
}
{
  const w = world();
  w.ctx.locate = { x: 50, y: 60, coveredBy: "div.cookie-banner" };
  const { result } = await w.computer({ action: "left_click", coordinate: [10, 20], ref: "ref_3" });
  check("coordinate and ref: the coordinate wins, no locateRef, no note", !w.log.some((e) => e[1] === "locateRef") && text(result) === "Clicked at (10, 20)", text(result));
}
{
  const w = world();
  w.ctx.locate = { x: 50, y: 60, coveredBy: "div.cookie-banner" };
  const { result } = await w.computer({ action: "scroll", ref: "ref_3", scroll_direction: "down" });
  check("scroll by ref: no covered note", !text(result).includes("Note:"), text(result));
}
{
  const w = world();
  w.ctx.locate = { x: 5, y: 6, scrolled: true };
  const { result, req } = await w.computer({ action: "left_click", ref: "ref_f3_ab12_7" });
  const loc = w.log.find((e) => e[1] === "locateRef");
  const click = w.log.find((e) => e[0] === "point");
  check("frame ref: located and clicked in its frame", loc?.[2] === 3 && click?.[2] === 3, show([loc, click]));
  check("frame ref: answer says where by ref, with the scroll note", text(result) === "Clicked on ref_f3_ab12_7 (scrolled ref_f3_ab12_7 into view first)", text(result));
  check("frame ref: no click point for the GIF (not page coordinates)", req.gifStep.click === null && req.gifStep.label === "Click");
}
{
  const w = world();
  w.ctx.locate = { error: "ref_3 is not on the page anymore" };
  const a = (await w.computer({ action: "left_click", ref: "ref_3" })).result;
  w.ctx.locate = null;
  const b = (await w.computer({ action: "left_click", ref: "ref_3" })).result;
  check("ref errors: the page's error, or can't resolve", a.isError && text(a) === "Error: ref_3 is not on the page anymore" && b.isError && text(b).includes('Could not resolve ref "ref_3"'));
}

// ---------------------------------------------------------------- request.gifStep
{
  const w = world();
  const { req } = await w.computer({ action: "left_click", coordinate: [100, 200] });
  check("gifStep: click at a point", same(req.gifStep, { tabId: 1, label: "Click", click: [100, 200], drag: null }), show(req.gifStep));
}
{
  const w = world({ fit: 0.5 });
  const { req, result } = await w.computer({ action: "right_click", coordinate: [100, 50] });
  const click = w.log.find((e) => e[0] === "point")[3];
  check("gifStep (image scaled 0.5): click in screenshot pixels, page gets CSS pixels", same(req.gifStep.click, [100, 50]) && click.x === 200 && click.y === 100 && click.button === "right" && text(result) === "Right-clicked at (100, 50)", show([req.gifStep, click.x, click.y]));
}
{
  const w = world({ fit: 0.5 });
  w.ctx.locate = { x: 200, y: 100 };
  const { req, result } = await w.computer({ action: "triple_click", ref: "ref_3" });
  const click = w.log.find((e) => e[0] === "point")[3];
  check("gifStep (scaled, by ref): the ref's point in screenshot pixels", same(req.gifStep.click, [100, 50]) && click.x === 200 && click.clickCount === 3 && text(result) === "Triple-clicked at (100, 50)", show([req.gifStep, click]));
}
{
  const w = world();
  const { req } = await w.computer({ action: "hover", coordinate: [7, 8] });
  check("gifStep: hover has a point", req.gifStep.label === "Hover" && same(req.gifStep.click, [7, 8]));
}
{
  const w = world();
  const { req } = await w.computer({ action: "left_click_drag", start_coordinate: [10, 20], coordinate: [30, 40] });
  check("gifStep: drag path, no click", same(req.gifStep, { tabId: 1, label: "Drag", click: null, drag: [[10, 20], [30, 40]] }), show(req.gifStep));
}
{
  const w = world();
  const { req, result } = await w.computer({ action: "type", text: "hunter2" });
  check("gifStep: type is counted, never shown", req.gifStep.label === "Type 7 characters" && !JSON.stringify(req.gifStep).includes("hunter2") && req.gifStep.click === null && text(result) === 'Typed "hunter2"', show(req.gifStep));
}
{
  const w = world();
  const { req } = await w.computer({ action: "key", text: "a b Enter" });
  check("gifStep: keys with single characters only counted", req.gifStep.label === "Press 3 keys", req.gifStep.label);
}
{
  const w = world();
  const { req, result } = await w.computer({ action: "scroll", coordinate: [10, 10], scroll_direction: "up" });
  check("gifStep: scroll has a label but no click point", req.gifStep.label === "Scroll up" && req.gifStep.click === null && req.gifStep.drag === null);
  check("scroll: its own picture is in the result (the frame's)", result.content.some((i) => i.type === "image" && i.data === "SHOT1"));
}
{
  const w = world();
  const { req } = await w.computer({ action: "zoom", region: [0, 0, 100, 100] });
  check("gifStep: none for zoom", req.gifStep === undefined, show(req.gifStep));
}
{
  const w = world();
  const { req, result } = await w.computer({ action: "screenshot" });
  check("gifStep: screenshot has an empty label and its image", req.gifStep.label === "" && req.gifStep.click === null && result.content[1].data === "SHOT1");
}
{
  const w = world();
  const { req } = await w.computer({ action: "wait", duration: 45 });
  check("gifStep: wait label matches the capped wait", req.gifStep.label === "Wait 30 s" && w.log.some((e) => e[0] === "sleep" && e[1] === 30000));
}
{
  const w = world();
  const { req, result } = await w.computer({ action: "left_click" });
  check("gifStep: set even when the action fails (addGifFrame skips errors)", req.gifStep?.label === "Click" && result.isError);
}

// ---------------------------------------------------------------- runInTab
function tabWorld() {
  const clock = fakeClock();
  const log = [];
  const ctx = context({
    ...clock.globals(),
    tabs: new Map([[1, { id: 1, url: "https://a.example/", active: true }], [4, { id: 4, url: "moz-extension://abc/share.html", active: true }]]),
    kinds: new Map([[1, "own"], [4, "own"]]),
    async tabControl(id) { log.push("tabControl"); const tab = ctx.tabs.get(id) || null; return { tab, kind: tab ? ctx.kinds.get(id) ?? null : null }; },
    finishWith: (result) => result,
    async startPageWork(tabId, kind, request) {
      log.push("startPageWork");
      return async (result) => { log.push(result === null ? "finish(null)" : "finish"); return ctx.finishWith(result); };
    },
    reason: null,
    stopReason: () => ctx.reason,
    async showInClaudesWindow() { log.push("show"); },
    async addGifFrame(request, result) { log.push("addGifFrame"); ctx.framedWith = result; },
    // (Blocked sites and the Stop button.)
    TOOLS_ON_BLOCKED_SITES: new Set(["navigate", "tabs_close_mcp", "tabs_release", "set_tab_focus"]),
    TOOLS_AFTER_STOP: new Set(["tabs_close_mcp", "tabs_release", "set_tab_focus"]),
    blockedSitesReady: Promise.resolve(), blockedSiteOf: () => null, takeStop: () => false, noteClaudeStep() {},
    reopenedTabs: new Map(),
  });
  run(ctx, [
    take(bg, "function textResult(text) {"),
    take(bg, "function errorResult(text) {"),
    stmt(bg, "const TAB_TOOLS = new Set([", "]);\n"),
    stmt(bg, "const PAGE_TOOLS = new Set([", "]);\n"),
    take(bg, "async function runInTab(tool, handler, args, request) {"),
  ].join("\n"), "runInTab.js");
  const request = (extra = {}) => ({ session: "s1", deadline: clock.now() + 55000, budget: 55000, cancelled: false, ...extra });
  const handler = (result, gifStep = { tabId: 1, label: "Click" }) => async (args, control, request) => { log.push("handler"); if (gifStep) request.gifStep = gifStep; return result; };
  return { ctx, clock, log, request, handler };
}
{
  const w = tabWorld();
  const ok = { content: [{ type: "text", text: "Clicked" }] };
  const r = await w.ctx.runInTab("computer", w.handler(ok), { tabId: 1, action: "left_click" }, w.request());
  check("runInTab: page tool order: control, page work, control again, handler, finish, then the frame", same(w.log, ["tabControl", "startPageWork", "tabControl", "handler", "finish", "addGifFrame"]), show(w.log));
  check("runInTab: the result is returned", r === ok);
}
{
  const w = tabWorld();
  w.ctx.finishWith = () => ({ content: [{ type: "text", text: "The user took tab 1 back while this was running." }], isError: true });
  const r = await w.ctx.runInTab("computer", w.handler({ content: [{ type: "text", text: "Clicked" }] }), { tabId: 1 }, w.request());
  check("runInTab: the frame gets finish's result (a tab taken back is an error, so no frame)", w.ctx.framedWith?.isError === true && r.isError, show(w.ctx.framedWith));
}
{
  const w = tabWorld();
  await w.ctx.runInTab("computer", w.handler({ content: [] }, null), { tabId: 1 }, w.request());
  check("runInTab: no gifStep: no frame", !w.log.includes("addGifFrame"));
}
{
  const cases = [
    [{ action: "export", coordinate: [1, 2] }, true],
    [{ action: "export", ref: "ref_1" }, true],
    [{ action: "export", download: true }, false],
    [{ action: "start_recording" }, false],
    [{ action: "stop_recording", coordinate: [1, 2] }, false],
  ];
  const got = [];
  for (const [args, page] of cases) {
    const w = tabWorld();
    await w.ctx.runInTab("gif_creator", w.handler({ content: [] }, null), { tabId: 1, ...args }, w.request());
    got.push([args, w.log.includes("startPageWork"), w.log.includes("tabControl")]);
    if (w.log.includes("startPageWork") !== page) break;
  }
  check("runInTab: gif_creator works in the page only for an export onto it", got.length === cases.length && got.every(([, page], i) => page === cases[i][1]), show(got));
  check("runInTab: gif_creator always checks the tab (a tab tool)", got.every(([, , control]) => control));
}
{
  const w = tabWorld();
  const start = await w.ctx.runInTab("gif_creator", w.handler({ content: [{ type: "text", text: "Recording." }] }, null), { tabId: 4, action: "start_recording" }, w.request());
  const drop = await w.ctx.runInTab("gif_creator", w.handler({ content: [] }, null), { tabId: 4, action: "export", coordinate: [1, 2] }, w.request());
  const nav = await w.ctx.runInTab("navigate", w.handler({ content: [{ type: "text", text: "Navigated" }] }, null), { tabId: 4 }, w.request());
  check("runInTab: extension page: recording allowed, export onto it refused, navigate allowed", !start.isError && drop.isError && text(drop).includes("shows an extension page") && !nav.isError, show([start, drop, nav].map(text)));
}
{
  const w = tabWorld();
  w.ctx.kinds.set(1, null);
  const r = await w.ctx.runInTab("computer", w.handler({ content: [] }), { tabId: 1 }, w.request());
  const gone = await w.ctx.runInTab("computer", w.handler({ content: [] }), { tabId: 77 }, w.request());
  check("runInTab: refused tabs (not Claude's, gone): no page work, no handler", r.isError && text(r).includes("isn't in Claude's tab group") && gone.isError && text(gone).includes("Tab 77 doesn't exist anymore") && !w.log.includes("handler") && !w.log.includes("startPageWork"));
}
{
  const w = tabWorld();
  let taken = 0;
  w.ctx.tabControl = async (id) => { w.log.push("tabControl"); taken++; return { tab: { id, url: "https://a.example/", active: true }, kind: taken === 1 ? "own" : null }; };
  const r = await w.ctx.runInTab("computer", w.handler({ content: [] }), { tabId: 1 }, w.request());
  check("runInTab: taken back while the page work started: refused, cleaned up", r.isError && !w.log.includes("handler") && w.log.at(-1) === "finish(null)", show(w.log));
}
{
  const w = tabWorld();
  w.ctx.reason = "the call was cancelled";
  const r = await w.ctx.runInTab("computer", w.handler({ content: [] }), { tabId: 1 }, w.request());
  check("runInTab: cancelled before acting: 'wasn't done', cleaned up", text(r) === "Error: the call was cancelled, so this wasn't done." && !w.log.includes("handler") && w.log.at(-1) === "finish(null)", show(w.log));
}
{
  const w = tabWorld();
  const boom = async (args, control, request) => { request.gifStep = { tabId: 1 }; throw new Error("page went away"); };
  const r = await settled(w.ctx.runInTab("computer", boom, { tabId: 1 }, w.request()));
  check("runInTab: handler throws: thrown on, finish(null) for cleanup, no frame", r.error?.message === "page went away" && w.log.includes("finish(null)") && !w.log.includes("addGifFrame"), show(w.log));
}
{
  const w = tabWorld();
  const req = w.request({ deadline: w.clock.now() + 5000, budget: 5000 });
  const p = settled(w.ctx.runInTab("computer", async (a, c, request) => { request.gifStep = { tabId: 1 }; return new Promise(() => {}); }, { tabId: 1 }, req));
  await w.clock.advance(5000);
  const r = await p;
  check("runInTab: still running at the deadline: thrown with advice, cleaned up, no frame", /still running after 5 s/.test(r.error?.message) && w.log.includes("finish(null)") && !w.log.includes("addGifFrame"), show([r.error?.message, w.log]));
}
{
  const w = tabWorld();
  w.ctx.tabs.set(1, { id: 1, url: "https://a.example/", active: false });
  await w.ctx.runInTab("computer", w.handler({ content: [] }), { tabId: 1 }, w.request());
  const shared = tabWorld();
  shared.ctx.tabs.set(1, { id: 1, url: "https://a.example/", active: false });
  shared.ctx.kinds.set(1, "shared");
  await shared.ctx.runInTab("computer", shared.handler({ content: [] }), { tabId: 1 }, shared.request());
  check("runInTab: Claude's own inactive tab is shown, a shared one isn't", w.log.includes("show") && !shared.log.includes("show"));
}
{
  const w = tabWorld();
  const r = await w.ctx.runInTab("tabs_context_mcp", async () => { w.log.push("handler"); return { content: [] }; }, {}, w.request());
  check("runInTab: a tool without a tab: no tab checks", same(w.log, ["handler"]) && Array.isArray(r.content));
}

// ---------------------------------------------------------------- end to end
{
  // The real computer and gif_creator handlers and addGifFrame, through
  // runInTab with page work that checks the tab like finish does.
  const w = world();
  const log = [];
  Object.assign(w.ctx, {
    async tabControl(id) { return { tab: { id, url: "https://a.example/", active: true }, kind: w.ctx.controlled.has(id) ? "own" : null }; },
    async startPageWork(tabId) {
      return async (result) => (w.ctx.controlled.has(tabId) ? result : result && { content: [{ type: "text", text: `The user took tab ${tabId} back while this was running.` }], isError: true });
    },
    stopReason: () => null,
    async showInClaudesWindow() {},
  });
  w.ctx.encodeRecording = async (frames) => { log.push(frames.map((f) => ({ ...f }))); return { bytes: new Uint8Array(3000), width: 800, height: 500 }; };
  run(w.ctx, [
    stmt(bg, "const TAB_TOOLS = new Set([", "]);\n"),
    stmt(bg, "const PAGE_TOOLS = new Set([", "]);\n"),
    take(bg, "async function runInTab(tool, handler, args, request) {"),
  ].join("\n"));
  const call = (tool, args) => w.ctx.runInTab(tool, w.ctx.handlers[tool], { tabId: 1, ...args }, w.request());
  await call("computer", { action: "left_click", coordinate: [1, 1] }); // before recording
  await call("gif_creator", { action: "start_recording" });
  await call("computer", { action: "screenshot" });
  await call("computer", { action: "left_click", coordinate: [100, 200] });
  await call("computer", { action: "zoom", region: [0, 0, 10, 10] });
  await call("computer", { action: "type", text: "s3cret!" });
  await call("computer", { action: "left_click" }); // an error: no frame
  w.ctx.controlled.delete(1);
  w.ctx.finishTakenBack = await call("computer", { action: "left_click", coordinate: [5, 5] }); // taken back meanwhile
  w.ctx.controlled.add(1);
  await call("gif_creator", { action: "stop_recording" });
  await call("computer", { action: "left_click", coordinate: [3, 3] }); // after stopping
  const exported = await call("gif_creator", { action: "export", download: true, filename: "flow" });
  const frames = log[0] || [];
  check("end to end: frames for screenshot, click, typing only", same(frames.map((f) => f.label), ["", "Click", "Type 7 characters"]), show(frames.map((f) => f.label)));
  check("end to end: screenshot frame reuses its image; others take one", same(frames.map((f) => f.base64), ["SHOT1", "SHOT2", "SHOT4"]), show(frames.map((f) => f.base64)));
  check("end to end: click point kept for the overlay", same(frames[1]?.click, [100, 200]));
  check("end to end: what was typed is nowhere in the recording", !JSON.stringify(frames).includes("s3cret"));
  check("end to end: a tab taken back during the call: error, no frame", w.ctx.finishTakenBack.isError && frames.length === 3);
  check("end to end: export text", text(exported) === "Exported flow.gif (3 frames, 800x500, 3 KB).", text(exported));
}

done();
