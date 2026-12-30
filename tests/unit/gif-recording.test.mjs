// GIF recording (gif_creator): labels, file names, pruning, dropping,
// addGifFrame, the gif_creator handler, base64 helpers, encodeRecording.
import { check, same, show, done } from "../lib/common.mjs";
import { bg, lib, server, take, between, method, context, run, fakeClock, settled } from "../lib/extension.mjs";

const GIF_SECTION = between(bg, "// --- GIF recordings (gif_creator) ---", "// --- Page loads a click or a key starts ---");
const HANDLER = method(bg, "  async gif_creator(args, control, request) {");

// urls: what the tab shows each time it's asked about.
function world({ clock = fakeClock(), controlled = [1, 2, 3], urls = [] } = {}) {
  const log = [];
  const ctx = context({
    ...clock.globals(),
    controlled: new Set(controlled),
    isControlledNow(id) { return ctx.controlled.has(id); },
    canActIn(id, request) { return ctx.controlled.has(id) || (request?.playbackTab === id && id !== undefined); },
    async focusAnchor() { return null; }, noteClaudeStep() {}, blockedSiteOf(url) { return /bank/.test(url) ? { site: "bank.example" } : null; },
    async sleep(ms) { log.push(["sleep", ms]); },
    async takeScreenshot(tabId, request, options) { log.push(["shot", tabId, options]); return { base64: `SHOT${tabId}`, imageId: null, view: {} }; },
    async putFiles(args, files, request) { log.push(["put", args, files]); return { content: [{ type: "text", text: `Dropped ${files[0].name} at (${args.coordinate}).` }] }; },
    chrome: { runtime: { getURL: (p) => `moz-extension://x/${p}` }, tabs: { get: async (id) => ({ id, url: urls.shift() ?? "https://a.example/" }) } },
    fetch: async () => { throw new Error("no fetch here"); },
  });
  run(ctx, [take(bg, "function textResult(text) {"), take(bg, "function errorResult(text) {"), take(bg, "function addNote(result, note) {")].join("\n"));
  run(ctx, GIF_SECTION, "gif-section.js");
  run(ctx, `const toolHandlers = {\n${HANDLER}\n};\nthis.handlers = toolHandlers;`, "gif-handler.js");
  const recs = run(ctx, "gifRecordings");
  const call = (args, request) => ctx.handlers.gif_creator({ tabId: 1, ...args }, { tab: { id: 1 }, kind: "own" }, request);
  return { ctx, clock, log, recs, call, MAX: run(ctx, "GIF_MAX_FRAMES") };
}
const req = (clock, extra = {}) => ({ session: "s1", deadline: clock.now() + 55000, budget: 55000, cancelled: false, ...extra });
const text = (r) => r?.content?.find((i) => i.type === "text")?.text ?? "";

// ---------------------------------------------------------------- gifLabel
{
  const { ctx } = world();
  const L = (action, args = {}) => ctx.gifLabel(action, args);
  check("gifLabel: clicks", L("left_click") === "Click" && L("right_click") === "Right-click" && L("double_click") === "Double-click" && L("triple_click") === "Triple-click");
  check("gifLabel: hover, drag, scroll_to", L("hover") === "Hover" && L("left_click_drag") === "Drag" && L("scroll_to") === "Scroll to");
  check("gifLabel: scroll direction, down by default", L("scroll", { scroll_direction: "up" }) === "Scroll up" && L("scroll") === "Scroll down");
  check("gifLabel: wait default 1 s, capped at 30 s like the handler", L("wait") === "Wait 1 s" && L("wait", { duration: 45 }) === "Wait 30 s" && L("wait", { duration: 0 }) === "Wait 0 s", `${L("wait")} / ${L("wait", { duration: 45 })} / ${L("wait", { duration: 0 })}`);
  const typed = L("type", { text: "hunter2" });
  check("gifLabel: type counts characters, never shows them", typed === "Type 7 characters" && !typed.includes("hunter"), typed);
  check("gifLabel: type counts code points (emoji = 1)", L("type", { text: "a😀" }) === "Type 2 characters", L("type", { text: "a😀" }));
  check("gifLabel: type without text", L("type", {}) === "Type 0 characters");
  check("gifLabel: named keys are shown", L("key", { text: "Enter" }) === "Press Enter" && L("key", { text: "ctrl+a  Tab" }) === "Press ctrl+a Tab", L("key", { text: "ctrl+a  Tab" }));
  check("gifLabel: single keys are only counted", L("key", { text: "a" }) === "Press 1 key" && L("key", { text: "p a s s" }) === "Press 4 keys");
  const mixed = L("key", { text: "Enter x Tab" });
  check("gifLabel: one single key among named ones hides them all", mixed === "Press 3 keys", mixed);
  const long = L("key", { text: "ArrowDown ArrowDown ArrowDown ArrowDown ArrowDown" });
  check("gifLabel: long key lists are cut to 30 characters", long.length <= "Press ".length + 30 && long.startsWith("Press ArrowDown"), long);
  check("gifLabel: screenshot, zoom, unknown: no label", L("screenshot") === "" && L("zoom") === "" && L("nope") === "");
  check("gifLabel: key with no text", L("key", {}) === "Press 0 keys" || L("key", {}) === "Press ", L("key", {}));

  // Keys that still spell text: content.js inserts a one-character key (after
  // parseKeyCombo) when no ctrl/alt/meta is held (keyDefault's default case).
  const kctx = context();
  run(kctx, lib("keys.js"));
  const types = (k) => { const p = kctx.parseKeyCombo(k); return [...p.key].length === 1 && !(p.modifiers & 7); };
  check("premise: 'shift+h' and an emoji key type a character in the page", types("shift+h") && kctx.parseKeyCombo("shift+h").key === "H" && types("😀") && !types("ctrl+a") && !types("Enter"));
  const shifted = L("key", { text: "shift+h shift+i" });
  check("gifLabel: shift+letter keys (which type 'HI') aren't shown", !/shift\+h/i.test(shifted), `label: ${shifted}`);
  const emoji = L("key", { text: "😀" });
  check("gifLabel: a single astral-plane character key isn't shown", !emoji.includes("😀"), `label: ${emoji}`);
}

// ---------------------------------------------------------------- gifFilename
{
  const { ctx } = world();
  const F = (n) => ctx.gifFilename(n);
  check("gifFilename: default has the time and .gif", /^recording-\d{4}-\d\d-\d\dT\d\d-\d\d-\d\d-\d{3}Z\.gif$/.test(F()), F());
  check("gifFilename: empty / blank / dots fall back to the default", [F(""), F("   "), F("..."), F(null)].every((n) => n.startsWith("recording-") && n.endsWith(".gif")), show([F(""), F("   "), F("...")]));
  check("gifFilename: .gif added once, any case kept", F("demo") === "demo.gif" && F("demo.gif") === "demo.gif" && F("Demo.GIF") === "Demo.GIF");
  check("gifFilename: path separators: only the last part", F("../../etc/passwd") === "passwd.gif" && F("C:\\Users\\x\\evil.gif") === "evil.gif" && F("a/b\\c") === "c.gif", show([F("../../etc/passwd"), F("C:\\Users\\x\\evil.gif"), F("a/b\\c")]));
  check("gifFilename: a trailing separator falls back to the default", F("dir/").startsWith("recording-"), F("dir/"));
  check("gifFilename: reserved characters become _", F('a<b>c:d"e|f?g*h') === "a_b_c_d_e_f_g_h.gif", F('a<b>c:d"e|f?g*h'));
  check("gifFilename: control characters become _", F("a\x00b\x1fc\nd") === "a_b_c_d.gif", show(F("a\x00b\x1fc\nd")));
  check("gifFilename: leading dots removed", F("...hidden") === "hidden.gif" && F(".gif") === "gif.gif", show([F("...hidden"), F(".gif")]));
  check("gifFilename: at most 100 characters before .gif", F("x".repeat(300)).length === 104 && F("x".repeat(300)).endsWith(".gif"));
  check("gifFilename: surrounding spaces trimmed", F("  my demo  ") === "my demo.gif", F("  my demo  "));
  const spacedDot = F(" .hidden");
  check("gifFilename: a name that is a dot file after trimming doesn't start with '.'", !spacedDot.startsWith("."), `" .hidden" -> "${spacedDot}"`);
  const cut = F("x".repeat(99) + "😀z");
  const lone = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(cut);
  check("gifFilename: the 100-character cut doesn't split a surrogate pair", !lone, `ends with ${show(cut.slice(-6))}`);
  // The MCP server reads the name back from the export's text.
  const re = /^Exported (.+)\.gif \(\d+ frames, /i;
  check("server's saveGif pattern is still the one tested here", server.includes(String.raw`/^Exported (.+)\.gif \(\d+ frames, /i`));
  const stem = re.exec(`Exported ${F("my (1 frames, demo")} (3 frames, 800x500, 12 KB).`)?.[1];
  check("gifFilename + saveGif: an odd name still round-trips to its stem", stem === "my (1 frames, demo", stem);
}

// ---------------------------------------------------------------- base64
{
  const { ctx } = world();
  const all = new Uint8Array(256).map((_, i) => i);
  check("base64: all byte values round-trip", same([...ctx.base64ToBytes(ctx.bytesToBase64(all))], [...all]));
  check("base64: matches Buffer's encoding", ctx.bytesToBase64(all) === Buffer.from(all).toString("base64"));
  const big = new Uint8Array(200_003);
  for (let i = 0; i < big.length; i++) big[i] = (i * 7919) & 255;
  const b64 = ctx.bytesToBase64(big);
  check("base64: > 0x8000 bytes (chunked) round-trip", b64 === Buffer.from(big).toString("base64") && Buffer.from(ctx.base64ToBytes(b64)).equals(Buffer.from(big)));
  check("base64: empty", ctx.bytesToBase64(new Uint8Array(0)) === "" && ctx.base64ToBytes("").length === 0);
}

// ---------------------------------------------------------------- prune / drop
{
  const { ctx, clock, recs } = world();
  const HOUR = 60 * 60 * 1000;
  recs.set("old", { recording: true, frames: [], dropped: 0, at: clock.now() - HOUR - 1 });
  recs.set("edge", { recording: false, frames: [], dropped: 0, at: clock.now() - HOUR });
  recs.set("new", { recording: true, frames: [], dropped: 0, at: clock.now() - 1000 });
  ctx.pruneGifRecordings();
  check("pruneGifRecordings: > 1 h untouched goes, exactly 1 h and newer stay", same([...recs.keys()], ["edge", "new"]), show([...recs.keys()]));
}
{
  const { ctx, recs } = world();
  const f = (tabId) => ({ tabId, base64: "x", label: "", click: null, drag: null });
  recs.set("a", { recording: true, frames: [f(1), f(2), f(1)], dropped: 0, at: 0 });
  recs.set("b", { recording: false, frames: [f(1), f(3)], dropped: 0, at: 0 });
  ctx.dropGifFrames(1);
  check("dropGifFrames: the tab's frames leave every recording", same(recs.get("a").frames.map((x) => x.tabId), [2]) && same(recs.get("b").frames.map((x) => x.tabId), [3]));
  ctx.dropGifFrames(99);
  check("dropGifFrames: unknown tab changes nothing", recs.get("a").frames.length === 1 && recs.get("b").frames.length === 1);
}

// ---------------------------------------------------------------- addGifFrame
{
  for (const [what, urls, shots] of [["before the picture", ["https://bank.example/"], 0], ["while it's taken", ["https://a.example/", "https://bank.example/"], 1]]) {
    const w = world({ urls });
    w.recs.set("s1", { recording: true, frames: [], dropped: 0, at: 0 });
    await w.ctx.addGifFrame({ ...req(w.clock), gifStep: { tabId: 1, label: "Click" } }, { content: [] });
    check(`addGifFrame: a site the user blocked, there ${what}: no frame`, w.recs.get("s1").frames.length === 0 && w.log.filter((l) => l[0] === "shot").length === shots, show(w.log));
  }
  const start = (w, extra = {}) => w.recs.set("s1", { recording: true, frames: [], dropped: 0, at: 0, ...extra });
  const step = { tabId: 1, label: "Click", click: [10, 20], drag: null };
  {
    const w = world();
    await w.ctx.addGifFrame({ ...req(w.clock), gifStep: step }, { content: [{ type: "text", text: "ok" }] });
    check("addGifFrame: no recording for the session: nothing, no screenshot", w.log.length === 0 && w.recs.size === 0);
  }
  {
    const w = world();
    start(w, { recording: false });
    await w.ctx.addGifFrame({ ...req(w.clock), gifStep: step }, { content: [] });
    check("addGifFrame: stopped recording: no frame", w.recs.get("s1").frames.length === 0 && w.log.length === 0);
  }
  {
    const w = world();
    start(w);
    await w.ctx.addGifFrame({ ...req(w.clock), gifStep: step }, { content: [{ type: "text", text: "Error" }], isError: true });
    check("addGifFrame: error results add no frame and take no picture", w.recs.get("s1").frames.length === 0 && w.log.length === 0);
  }
  {
    const w = world({ controlled: [] });
    start(w);
    await w.ctx.addGifFrame({ ...req(w.clock), gifStep: step }, { content: [] });
    check("addGifFrame: a tab that isn't Claude's: no frame", w.recs.get("s1").frames.length === 0 && w.log.length === 0);
  }
  {
    const w = world();
    start(w);
    await w.ctx.addGifFrame({ ...req(w.clock), session: "other", gifStep: step }, { content: [] });
    check("addGifFrame: another session's call doesn't add to this recording", w.recs.get("s1").frames.length === 0);
  }
  {
    const w = world();
    start(w);
    const result = { content: [{ type: "text", text: "shot" }, { type: "image", data: "IMAGEDATA", mimeType: "image/jpeg" }] };
    await w.ctx.addGifFrame({ ...req(w.clock), gifStep: step }, result);
    const fr = w.recs.get("s1").frames[0];
    check("addGifFrame: reuses the result's image, no screenshot", fr?.base64 === "IMAGEDATA" && w.log.length === 0, show(w.log));
    check("addGifFrame: frame keeps tab, label, click, drag", fr?.tabId === 1 && fr.label === "Click" && same(fr.click, [10, 20]) && fr.drag === null);
    check("addGifFrame: the recording is touched", w.recs.get("s1").at === w.clock.now());
  }
  {
    const w = world();
    start(w);
    await w.ctx.addGifFrame({ ...req(w.clock), gifStep: { tabId: 2 } }, { content: [{ type: "text", text: "Typed" }] });
    const fr = w.recs.get("s1").frames[0];
    check("addGifFrame: no image: settles 300 ms, then a screenshot kept out of the store", same(w.log.slice(0, 2), [["sleep", 300], ["shot", 2, { keep: false }]]), show(w.log));
    check("addGifFrame: frame from the screenshot, defaults for missing step fields", fr?.base64 === "SHOT2" && fr.label === "" && fr.click === null && fr.drag === null, show(fr));
  }
  {
    const w = world();
    start(w);
    await w.ctx.addGifFrame({ ...req(w.clock), gifStep: step }, undefined);
    check("addGifFrame: an undefined result (cleanup path) still gets a picture", w.recs.get("s1").frames.length === 1);
  }
  {
    const w = world();
    start(w);
    await w.ctx.addGifFrame({ ...req(w.clock), deadline: w.clock.now() + 2999, gifStep: step }, { content: [] });
    check("addGifFrame: < 3 s left: no picture of its own", w.log.length === 0 && w.recs.get("s1").frames.length === 0);
    await w.ctx.addGifFrame({ ...req(w.clock), deadline: w.clock.now() + 3000, gifStep: step }, { content: [] });
    check("addGifFrame: exactly 3 s left: still taken", w.recs.get("s1").frames.length === 1);
    await w.ctx.addGifFrame({ ...req(w.clock), deadline: w.clock.now() - 10, gifStep: step }, { content: [{ type: "image", data: "I" }] });
    check("addGifFrame: past the deadline, an image in the result is still used (no wait)", w.recs.get("s1").frames.length === 2);
  }
  {
    const w = world();
    start(w);
    w.ctx.takeScreenshot = async () => { throw new Error("the user took this tab back"); };
    const r = await settled(w.ctx.addGifFrame({ ...req(w.clock), gifStep: step }, { content: [] }));
    check("addGifFrame: a failed screenshot adds nothing and doesn't throw", !r.error && w.recs.get("s1").frames.length === 0);
  }
  {
    const w = world();
    start(w, { frames: Array.from({ length: 80 }, () => ({ tabId: 1 })) });
    await w.ctx.addGifFrame({ ...req(w.clock), gifStep: step }, { content: [] });
    check("addGifFrame: at GIF_MAX_FRAMES (80): counted as dropped, no screenshot", w.MAX === 80 && w.recs.get("s1").frames.length === 80 && w.recs.get("s1").dropped === 1 && w.log.length === 0);
  }
  {
    // A full recording the session still acts in (recording, frames
    // dropped) isn't one "untouched" for an hour.
    const w = world();
    start(w, { frames: Array.from({ length: 80 }, () => ({ tabId: 1 })), at: w.clock.now() });
    for (let minute = 0; minute < 70; minute += 10) {
      await w.clock.advance(10 * 60 * 1000);
      await w.ctx.addGifFrame({ ...req(w.clock), gifStep: step }, { content: [] });
      w.ctx.pruneGifRecordings(); // the keep-alive alarm
    }
    check("addGifFrame: a full recording still acted in isn't pruned as idle", w.recs.has("s1"), `dropped ${w.recs.get("s1")?.dropped ?? "(recording pruned after 60 min of actions)"}`);
  }
  // Re-checks after the screenshot's await.
  const during = async (change) => {
    const w = world();
    start(w);
    w.ctx.takeScreenshot = async () => { change(w); return { base64: "LATE" }; };
    const r = await settled(w.ctx.addGifFrame({ ...req(w.clock), gifStep: step }, { content: [] }));
    return { w, r };
  };
  {
    const { w, r } = await during((w) => { w.recs.get("s1").recording = false; });
    check("addGifFrame: stopped during the screenshot: no frame", !r.error && w.recs.get("s1").frames.length === 0);
  }
  {
    const { w, r } = await during((w) => { w.recs.delete("s1"); });
    check("addGifFrame: cleared during the screenshot: no frame, no throw", !r.error && !w.recs.has("s1"));
  }
  {
    const { w } = await during((w) => { w.recs.set("s1", { recording: true, frames: [], dropped: 0, at: 0 }); });
    check("addGifFrame: restarted during the screenshot: not put in the new recording", w.recs.get("s1").frames.length === 0);
  }
  {
    const { w } = await during((w) => { w.recs.get("s1").frames.push(...Array.from({ length: 80 }, () => ({ tabId: 3 }))); });
    check("addGifFrame: filled up during the screenshot: dropped, not an 81st", w.recs.get("s1").frames.length === 80 && w.recs.get("s1").dropped === 1);
  }
}

// addGifFrame with the real screenshot code: is the answer still sent by the
// call's deadline? (The guard keeps 3 s; a capture is given up on after 10 s.)
{
  const clock = fakeClock();
  const controlled = new Set([1]);
  let captures = 0;
  const ctx = context({
    ...clock.globals(),
    isControlledNow: (id) => controlled.has(id),
    canActIn: (id) => controlled.has(id),
    debugEvent() {}, setGlow() {},
    capturing: new Map(), screenshotStore: new Map(), blockedSiteOf: () => null,
    chrome: {
      tabs: {
        get: async (id) => ({ id, windowId: 7, active: true }),
        getZoom: async () => 1,
        sendMessage: async () => ({}),
        captureTab: () => { captures++; return new Promise(() => {}); }, // a busy page that doesn't render
        captureVisibleTab: () => new Promise(() => {}),
        update: async () => ({}),
      },
      scripting: { executeScript: async () => [{ result: [1280, 800] }] },
    },
  });
  run(ctx, [
    take(bg, "function stopReason(tabId, request) {"),
    between(bg, "// --- Screenshot helper ---", "function sleep(ms) {"),
    take(bg, "function sleep(ms) {"),
    GIF_SECTION,
  ].join("\n"));
  run(ctx, 'gifRecordings.set("s1", { recording: true, frames: [], dropped: 0, at: 0 });');
  const request = { session: "s1", deadline: clock.now() + 3100, cancelled: false, gifStep: { tabId: 1, label: "Click" } };
  let finishedAt = null;
  ctx.addGifFrame(request, { content: [{ type: "text", text: "Clicked" }] }).then(() => { finishedAt = clock.now(); });
  await clock.advance(20000);
  const late = finishedAt === null ? "never" : `${finishedAt - request.deadline} ms after the deadline`;
  check("(the capture was really attempted)", captures === 1, `captures: ${captures}`);
  check("addGifFrame (real takeScreenshot, capture hangs): done by the call's deadline", finishedAt !== null && finishedAt <= request.deadline, late);
}

// ---------------------------------------------------------------- gif_creator handler
{
  const w = world();
  const R = req(w.clock);
  const started = await w.call({ action: "start_recording" }, R);
  const rec = w.recs.get("s1");
  check("start_recording: answers and records", text(started).startsWith("Recording.") && text(started).includes("up to 80") && !started.isError && rec?.recording === true && rec.frames.length === 0 && rec.dropped === 0);
  rec.frames.push({ tabId: 1 }, { tabId: 1 });
  await w.call({ action: "start_recording" }, R);
  check("start_recording again: starts over", w.recs.get("s1").frames.length === 0 && w.recs.get("s1") !== rec);

  const none = await world().call({ action: "stop_recording" }, R);
  check("stop_recording with nothing: error, no 'from before'", none.isError && /nothing is being recorded\. Start with start_recording/.test(text(none)), text(none));

  w.recs.get("s1").frames.push({ tabId: 1 }, { tabId: 1 });
  const stopped = await w.call({ action: "stop_recording" }, R);
  check("stop_recording: keeps the frames, says how many", !stopped.isError && text(stopped).startsWith("Stopped recording: 2 frames.") && w.recs.get("s1").recording === false && w.recs.get("s1").frames.length === 2, text(stopped));
  const again = await w.call({ action: "stop_recording" }, R);
  check("stop_recording twice: error naming the kept frames", again.isError && text(again).includes("(2 frames from before are kept: export or clear them)"), text(again));

  w.recs.get("s1").frames = [{ tabId: 1 }];
  w.recs.get("s1").dropped = 3;
  const one = await w.call({ action: "clear" }, R);
  check("clear: singular frame, dropped count, recording gone", text(one) === "Discarded 1 frame (3 more weren't kept: at most 80)." && !w.recs.has("s1"), text(one));
  const empty = await w.call({ action: "clear" }, R);
  check("clear with nothing: no error", !empty.isError && text(empty) === "There were no frames to discard.");
  const unknown = await w.call({ action: "pause" }, R);
  check("unknown action: error", unknown.isError && text(unknown).includes("unknown gif_creator action: pause"));
}
{
  const w = world();
  const R = req(w.clock);
  check("sessions: each its own recording", (await w.call({ action: "start_recording" }, R), !w.recs.has("s2")) && (await w.call({ action: "stop_recording" }, { ...R, session: "s2" })).isError);
}
{
  // touched by any gif_creator call: an old recording that's stopped and
  // asked about doesn't get pruned right after.
  const w = world();
  w.recs.set("s1", { recording: false, frames: [{ tabId: 1 }], dropped: 0, at: w.clock.now() - 2 * 60 * 60 * 1000 });
  await w.call({ action: "stop_recording" }, req(w.clock));
  w.ctx.pruneGifRecordings();
  check("any gif_creator call touches the recording", w.recs.has("s1"));
}
{
  const w = world();
  const R = req(w.clock);
  const noFrames = await w.call({ action: "export", download: true }, R);
  w.recs.set("s1", { recording: true, frames: [], dropped: 0, at: 0 });
  const zero = await w.call({ action: "export", download: true }, R);
  check("export with no recording / no frames: error", noFrames.isError && zero.isError && text(zero).includes("there are no frames to export"));

  let encoded = null;
  w.ctx.encodeRecording = async (frames, options, request) => { encoded = { frames, options, request }; return { bytes: new Uint8Array([71, 73, 70, 56, 57, 97]), width: 800, height: 500 }; };
  w.recs.get("s1").frames.push({ tabId: 1, base64: "a" }, { tabId: 1, base64: "b" });
  const nowhere = await w.call({ action: "export" }, R);
  check("export without download/coordinate/ref: error, nothing encoded", nowhere.isError && text(nowhere).includes("set download: true") && encoded === null);

  const dl = await w.call({ action: "export", download: true, filename: "../my demo" }, R);
  const img = dl.content.find((i) => i.type === "image");
  check("export download: encodes the session's frames with {} options", encoded?.frames === w.recs.get("s1").frames && same(encoded.options, {}) && encoded.request === R);
  check("export download: text names file, frames, size, ≥1 KB", text(dl) === "Exported my demo.gif (2 frames, 800x500, 1 KB).", text(dl));
  check("export download: the GIF as an image item", img?.mimeType === "image/gif" && img.data === Buffer.from("GIF89a").toString("base64"));
  check("export while recording: recording goes on", w.recs.get("s1").recording === true && w.recs.get("s1").frames.length === 2);

  const opts = { quality: 5, showWatermark: false };
  await w.call({ action: "export", download: true, options: opts }, R);
  check("export: options passed through", encoded.options === opts);

  const dropped = await w.call({ action: "export", coordinate: [5, 6], filename: "x" }, R);
  const put = w.log.find((e) => e[0] === "put");
  check("export to a drop target: putFiles with the tab and point", same(put?.[1], { tabId: 1, coordinate: [5, 6] }) && put[2][0].name === "x.gif" && put[2][0].type === "image/gif" && put[2][0].data === img.data, show(put));
  check("export to a drop target: a note about the GIF after putFiles' answer", text(dropped).startsWith("Dropped x.gif") && text(dropped).includes("\n\nThe GIF: x.gif (2 frames, 800x500, 1 KB)."), text(dropped));
  check("export to a drop target: no image in the result", !dropped.content.some((i) => i.type === "image"));

  w.ctx.putFiles = async (args) => ({ content: [{ type: "text", text: "Error: no input" }], isError: true, args });
  const refFail = await w.call({ action: "export", ref: "ref_9" }, R);
  check("export to a file input: putFiles gets the ref; its error stands without a note", refFail.isError && refFail.args.ref === "ref_9" && !text(refFail).includes("The GIF"), text(refFail));

  // encodeRecording throws (deadline): the handler throws, runTool reports it.
  w.ctx.encodeRecording = async () => { throw new Error("it would take longer than a tool call may"); };
  const thrown = await settled(w.call({ action: "export", download: true }, R));
  check("export: an encoding failure is thrown (not swallowed)", /longer than a tool call/.test(thrown.error?.message));
}

// ---------------------------------------------------------------- encodeRecording
{
  const draws = [];
  class FakeCtx2D {
    constructor(canvas) { this.canvas = canvas; this.fillStyle = ""; this.strokeStyle = ""; this.globalAlpha = 1; this.color = 0; }
    fillRect(...a) { draws.push(["fillRect", ...a]); }
    drawImage(img, ...a) { draws.push(["drawImage", img.tag, ...a]); this.color = img.tag; }
    beginPath() {} moveTo(...a) { draws.push(["moveTo", ...a]); } lineTo(...a) { draws.push(["lineTo", ...a]); }
    stroke() {} closePath() {} fill() {}
    arc(...a) { draws.push(["arc", ...a]); }
    measureText(t) { return { width: t.length * 7 }; }
    fillText(t, ...a) { draws.push(["fillText", t, ...a]); }
    getImageData(x, y, w, h) {
      const data = new Uint8ClampedArray(w * h * 4);
      for (let i = 0; i < data.length; i += 4) { data[i] = (this.color * 40) & 255; data[i + 1] = (i / 4) % 200; data[i + 2] = 90; data[i + 3] = 255; }
      return { data };
    }
  }
  class FakeCanvas {
    constructor(w, h) { this.width = w; this.height = h; }
    getContext() { return new FakeCtx2D(this); }
  }
  const clock = fakeClock();
  const ctx = context({
    ...clock.globals(),
    OffscreenCanvas: FakeCanvas,
    // A "JPEG" here is the text "WxH#tag".
    async createImageBitmap(blob) {
      const [size, tag] = new TextDecoder().decode(await blob.arrayBuffer()).split("#");
      const [width, height] = size.split("x").map(Number);
      return { width, height, tag: Number(tag), close() {} };
    },
    fetch: async () => { throw new Error("offline"); },
    chrome: { runtime: { getURL: (p) => p } },
    isControlledNow: () => true, canActIn: () => true, sleep: async () => {}, takeScreenshot: async () => ({}),
  });
  run(ctx, lib("gif.js"), "gif.js");
  run(ctx, GIF_SECTION);
  const jpeg = (w, h, tag) => Buffer.from(`${w}x${h}#${tag}`).toString("base64");
  const steps = [];
  const sample = ctx.gifSample;
  ctx.gifSample = (h, d, s, wd) => { steps.push(s); return sample(h, d, s, wd); };

  // A small GIF reader: screen size, frames and their delays.
  const readGif = (bytes) => {
    const b = Buffer.from(bytes);
    const out = { sig: b.subarray(0, 6).toString("latin1"), width: b.readUInt16LE(6), height: b.readUInt16LE(8), frames: [], delays: [], trailer: false };
    let p = 13;
    if (b[10] & 0x80) p += 3 * (1 << ((b[10] & 7) + 1));
    const skipBlocks = () => { while (b[p] !== 0) p += b[p] + 1; p++; };
    while (p < b.length) {
      const t = b[p++];
      if (t === 0x3b) { out.trailer = true; break; }
      if (t === 0x21) {
        const label = b[p++];
        if (label === 0xf9) out.delays.push(b.readUInt16LE(p + 2));
        skipBlocks();
      } else if (t === 0x2c) {
        const flags = b[p + 8];
        out.frames.push({ w: b.readUInt16LE(p + 4), h: b.readUInt16LE(p + 6) });
        p += 9;
        if (flags & 0x80) p += 3 * (1 << ((flags & 7) + 1));
        p++; // LZW minimum code size
        skipBlocks();
      } else throw new Error(`bad block 0x${t.toString(16)} at ${p - 1}`);
    }
    return out;
  };

  const frames = [
    { tabId: 1, base64: jpeg(1600, 1000, 1), label: "", click: null, drag: null },
    { tabId: 1, base64: jpeg(1600, 1000, 2), label: "Click", click: [100, 200], drag: null },
    { tabId: 1, base64: jpeg(800, 1000, 3), label: "Drag", click: null, drag: [[0, 0], [400, 1000]] },
  ];
  const R = { deadline: clock.now() + 50000, cancelled: false };
  const { bytes, width, height } = await ctx.encodeRecording(frames, {}, R);
  const gif = readGif(bytes);
  check("encodeRecording: scaled to at most 800 wide (1600x1000 -> 800x500)", width === 800 && height === 500 && gif.width === 800 && gif.height === 500, `${width}x${height}`);
  check("encodeRecording: a valid GIF89a with one image per frame", gif.sig === "GIF89a" && gif.frames.length === 3 && gif.trailer, show(gif));
  check("encodeRecording: 1 s a frame, the last 2.5 s", same(gif.delays, [100, 100, 250]), show(gif.delays));
  const arcs = draws.filter((d) => d[0] === "arc");
  check("encodeRecording: click circle at the scaled point (100,200)->(50,100)", arcs.length === 2 && arcs.every((a) => a[1] === 50 && a[2] === 100 && a[3] === 14), show(arcs));
  const third = draws.filter((d) => d[0] === "drawImage" && d[1] === 3);
  check("encodeRecording: another size is fitted and centred (800x1000 in 800x500 -> 400x500 at x=200)", third.length === 2 && third.every((d) => d[2] === 200 && d[3] === 0 && d[4] === 400 && d[5] === 500), show(third));
  const moves = draws.filter((d) => d[0] === "moveTo");
  check("encodeRecording: drag path from the scaled start (200,0)", moves.some((m) => m[1] === 200 && m[2] === 0), show(moves));
  const labels = draws.filter((d) => d[0] === "fillText").map((d) => d[1]);
  check("encodeRecording: labels numbered, empty labels not drawn", same([...new Set(labels)], ["2/3  Click", "3/3  Drag"]), show(labels));
  const bars = draws.filter((d) => d[0] === "fillRect" && d[2] === 496 && d[4] === 4).map((d) => Math.round(d[3]));
  check("encodeRecording: progress bar grows per frame", same([...new Set(bars)], [267, 533, 800]), show(bars));
  check("encodeRecording: default quality samples every 10th pixel", steps.length === 3 && steps.every((s) => s === 10), show(steps));

  draws.length = 0;
  steps.length = 0;
  const small = await ctx.encodeRecording([frames[1]], { showClickIndicators: false, showActionLabels: false, showProgressBar: false, quality: 99 }, R);
  check("encodeRecording: no upscaling of a small first frame", (await ctx.encodeRecording([{ ...frames[0], base64: jpeg(400, 300, 1) }], {}, R)).width === 400);
  check("encodeRecording: overlays can be turned off", !draws.some((d) => d[0] === "arc" || d[0] === "fillText") && !draws.some((d) => d[0] === "fillRect" && d[4] === 4 && d[2] === small.height - 4));
  check("encodeRecording: quality clamped to 30", steps[0] === 30, show(steps));
  steps.length = 0;
  await ctx.encodeRecording([frames[1]], { quality: -4 }, R);
  await ctx.encodeRecording([frames[1]], { quality: "abc" }, R);
  check("encodeRecording: quality below 1 -> 1, not a number -> 10", steps[0] === 1 && steps[1] === 10, show(steps));

  const late = await settled(ctx.encodeRecording(frames, {}, { deadline: clock.now() + 1999, cancelled: false }));
  check("encodeRecording: within 2 s of the deadline: stops with advice", /record fewer frames/.test(late.error?.message), late.error?.message);
  const cancelled = await settled(ctx.encodeRecording(frames, {}, { deadline: clock.now() + 50000, cancelled: true }));
  check("encodeRecording: a cancelled call stops", cancelled.error?.message === "the call was cancelled", cancelled.error?.message);
}

done();
