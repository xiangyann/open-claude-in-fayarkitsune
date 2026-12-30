// Messages to the page: sendContentMessage (deadline, timeouts, expired /
// released, injecting content.js when there's none, frame routing),
// pageMessage, pointMessage's hops into frames, shownFrames, askFrames,
// keyFrame, and refFrame against the refs content.js makes.
import vm from "node:vm";
import { check, same, show, done } from "../lib/common.mjs";
import { content, settled } from "../lib/extension.mjs";
import { loadWithTabs } from "../lib/background.mjs";

const w = await loadWithTabs({ own: [1], shared: [3] });
const B = w.bg;
const sends = () => w.calls.filter((c) => c[0] === "tabs.sendMessage");
const injects = () => w.calls.filter((c) => c[0] === "scripting.executeScript" && c[1].files);
const reset = () => { w.calls.length = 0; };

// ---------------------------------------------------------------- sendContentMessage
{
  reset();
  w.handlers.pageMessage = async (tabId, msg) => ({ result: `pong ${msg.type}` });
  const r = await B.sendContentMessage(1, { type: "ping", x: 1 }, 5000, 4);
  const [, tabId, msg, opts] = sends()[0];
  check("sends to the tab, with the frame asked for", tabId === 1 && same(opts, { frameId: 4 }), show(opts));
  check("the message carries a deadline: now + timeout", msg.type === "ping" && msg.x === 1 && msg.deadline === w.clock.now() + 5000, show(msg));
  check("answers what the page answered", same(r, { result: "pong ping" }));
  reset();
  await B.sendContentMessage(1, { type: "ping" });
  check("defaults: frame 0, 20 s", same(sends()[0][3], { frameId: 0 }) && sends()[0][2].deadline === w.clock.now() + 20000);
}
{
  reset();
  w.handlers.pageMessage = () => new Promise(() => {});
  const p = settled(B.sendContentMessage(1, { type: "slow" }, 3000));
  await w.settle(2999);
  let state = "pending";
  p.then(() => { state = "done"; });
  await w.clock.flush();
  check("no answer: still waiting just before the timeout", state === "pending");
  await w.settle(2);
  const r = await p;
  check("no answer in time: rejects saying the page didn't respond within N s", /^The page didn't respond within 3 s: it may be busy/.test(r.error?.message || "") && !r.error.notDone && !r.error.unreachable, r.error?.message);
}
{
  w.handlers.pageMessage = async () => ({ error: "expired" });
  const a = await settled(B.sendContentMessage(1, { type: "x" }));
  check("page answers 'expired': not done", a.error?.notDone === true && /too busy to take this in time; it wasn't done/.test(a.error.message), a.error?.message);
  w.handlers.pageMessage = async () => ({ error: "released" });
  const b = await settled(B.sendContentMessage(1, { type: "x" }));
  check("page answers 'released': not done, the user took the tab back", b.error?.notDone === true && /user took this tab back/.test(b.error.message), b.error?.message);
  w.handlers.pageMessage = async () => ({ error: "something else" });
  const c = await settled(B.sendContentMessage(1, { type: "x" }));
  check("other errors in the answer are answers, for the tool to word", same(c.value, { error: "something else" }));
}
{
  // No content script: inject it into that frame, send again.
  reset();
  let n = 0;
  w.handlers.pageMessage = async () => {
    if (n++ === 0) throw new Error("Could not establish connection. Receiving end does not exist.");
    return { result: "after inject" };
  };
  const r = await B.sendContentMessage(1, { type: "x" }, 4000, 2);
  const inj = injects()[0]?.[1];
  check("no receiving end: content.js injected into that frame, at once", same(inj?.target, { tabId: 1, frameIds: [2] }) && same(inj.files, ["content.js"]) && inj.injectImmediately === true, show(inj));
  check("then sent again, with the same deadline", same(r, { result: "after inject" }) && sends().length === 2 && sends()[0][2].deadline === sends()[1][2].deadline, show(sends().map((s) => s[2].deadline)));
}
{
  reset();
  w.handlers.pageMessage = async () => { throw new Error("Receiving end does not exist."); };
  w.handlers.script = async (details, dflt) => {
    if (details.files) throw new Error("Missing host permission for the tab");
    return dflt(details);
  };
  const r = await settled(B.sendContentMessage(1, { type: "x" }, 4000));
  check("injecting fails: that error, marked unreachable (nothing was sent)", r.error?.unreachable === true && /Missing host permission/.test(r.error.message), r.error?.message);
  w.handlers.script = async (details, dflt) => (details.files ? new Promise(() => {}) : dflt(details));
  const p = settled(B.sendContentMessage(1, { type: "x" }, 4000));
  await w.settle(4001);
  const q = await p;
  check("injecting hangs: given up at the message's deadline, unreachable", q.error?.unreachable === true && /didn't respond within 4 s/.test(q.error.message), q.error?.message);
  w.handlers.script = null;
}
{
  reset();
  w.handlers.pageMessage = async () => { throw new Error("Message manager disconnected"); };
  const r = await settled(B.sendContentMessage(1, { type: "x" }));
  check("other failures (the page navigating away): thrown as they are, no injecting", r.error?.message === "Message manager disconnected" && !r.error.unreachable && injects().length === 0);
}

// ---------------------------------------------------------------- pageMessage
{
  reset();
  w.handlers.pageMessage = async () => ({ ok: 1 });
  const req = { deadline: w.clock.now() + 10000, cancelled: false };
  await B.pageMessage(1, req, { type: "a" }, 3);
  check("pageMessage: sent to the frame, timeout = the step's (time left - 1 s)", same(sends()[0][3], { frameId: 3 }) && sends()[0][2].deadline === w.clock.now() + 9000, show(sends()[0]));
  const cancelled = await settled(B.pageMessage(1, { deadline: w.clock.now() + 10000, cancelled: true }, { type: "a" }));
  const late = await settled(B.pageMessage(1, { deadline: w.clock.now(), cancelled: false }, { type: "a" }));
  const notClaudes = await settled(B.pageMessage(99, req, { type: "a" }));
  check("pageMessage: cancelled -> not sent, notDone", cancelled.error?.notDone && cancelled.error.message === "the call was cancelled, so this wasn't done");
  check("pageMessage: out of time -> not sent", late.error?.notDone && late.error.message === "the call ran out of time, so this wasn't done");
  check("pageMessage: not Claude's tab -> not sent", notClaudes.error?.notDone && notClaudes.error.message === "the user took this tab back, so this wasn't done");
  check("pageMessage: none of those reached the page", sends().length === 1);
}

// ---------------------------------------------------------------- pointMessage
{
  reset();
  const req = { deadline: w.clock.now() + 30000, cancelled: false };
  // The page says the point is in frame 5 (at 10,20 there), frame 5 says frame 9.
  w.handlers.pageMessage = async (tabId, msg, { frameId }) => {
    if (frameId === 0) return { intoFrame: { frameId: 5, x: 10, y: 20 }, tooltipCleared: true };
    if (frameId === 5) return { intoFrame: { frameId: 9, x: 1, y: 2 } };
    return { hit: `<button> in ${frameId} at ${msg.x},${msg.y}` };
  };
  const r = await B.pointMessage(1, req, { type: "dispatchMouseClick", x: 300, y: 400, button: "left" });
  const msgs = sends().map((s) => [s[3].frameId, s[2].x, s[2].y, s[2].button]);
  check("pointMessage: follows the page into frames, with each frame's point", same(msgs, [[0, 300, 400, "left"], [5, 10, 20, "left"], [9, 1, 2, "left"]]), show(msgs));
  check("pointMessage: answers with the frame it ended in, and that a tooltip was cleared on the way", r.frameId === 9 && r.hit === "<button> in 9 at 1,2" && r.tooltipCleared === true, show(r));
  check("pointMessage: the frame hops and the hit are in the debug log", B.debugLog.some((e) => e.text === "dispatchMouseClick: into frame 5") && B.debugLog.some((e) => e.text === "dispatchMouseClick in frame 9: <button> in 9 at 1,2"));
  w.handlers.pageMessage = async (tabId, msg, { frameId }) => ({ intoFrame: { frameId: frameId + 1, x: 0, y: 0 } });
  reset();
  const deep = await B.pointMessage(1, req, { type: "dispatchMouseMove", x: 1, y: 1 });
  check("pointMessage: frames nested deeper than MAX_FRAME_DEPTH (4): an error, after the page's message and 4 frames'", deep.error === "That point is inside frames nested too deep to reach." && sends().length === 5, show(deep));
  w.handlers.pageMessage = async (tabId, msg, { frameId }) => {
    if (frameId === 0) return { intoFrame: { frameId: 6, x: 0, y: 0 } };
    throw new Error("Receiving end does not exist");
  };
  w.handlers.script = async (details, dflt) => {
    if (details.files) throw new Error("Missing host permission for the tab");
    return dflt(details);
  };
  const unreachable = await B.pointMessage(1, req, { type: "dispatchMouseClick", x: 1, y: 1 });
  check("pointMessage: a frame Claude can't script: an error saying so", /^That point is inside a frame Claude can't reach \(Missing host permission/.test(unreachable.error || ""), show(unreachable));
  w.handlers.script = null;
  w.handlers.pageMessage = async () => { throw new Error("Message manager disconnected"); };
  const other = await settled(B.pointMessage(1, req, { type: "dispatchMouseClick", x: 1, y: 1 }));
  check("pointMessage: other failures are thrown", other.error?.message === "Message manager disconnected");
  w.handlers.pageMessage = async () => ({ outside: true });
  const out = await B.pointMessage(1, req, { type: "dispatchMouseClick", x: 1, y: 1 });
  check("pointMessage: outside -> passed on, frame 0", out.outside === true && out.frameId === 0 && !("tooltipCleared" in out));
}

// ---------------------------------------------------------------- shownFrames / askFrames
{
  reset();
  // Page: frames 1 (at 100,50) and 2 (at 0,500); frame 1 holds 3 (at 10,10); 3 holds 4; 4 holds 5; 5 holds 6 (a 5th level: too deep).
  const lists = { 0: [{ frameId: 1, x: 100, y: 50 }, { frameId: 2, x: 0, y: 500 }], 1: [{ frameId: 3, x: 10, y: 10 }], 3: [{ frameId: 4, x: 1, y: 1 }], 4: [{ frameId: 5, x: 1, y: 1 }], 5: [{ frameId: 6, x: 1, y: 1 }] };
  w.handlers.pageMessage = async (tabId, msg, { frameId }) => {
    if (frameId === 2) return new Promise(() => {}); // stuck
    return { result: lists[frameId] || [] };
  };
  const p = B.shownFrames(1);
  await w.settle(2001);
  await w.settle(2001);
  const frames = await p;
  check("shownFrames: all levels, in top-page coordinates", same(frames, [{ frameId: 1, x: 100, y: 50, top: 1 }, { frameId: 2, x: 0, y: 500, top: 2 }, { frameId: 3, x: 110, y: 60, top: 1 }, { frameId: 4, x: 111, y: 61, top: 1 }, { frameId: 5, x: 112, y: 62, top: 1 }]), show(frames));
  check("shownFrames: 4 levels of frames at most (frame 6 not listed), a stuck frame left out after 2 s", !frames.some((f) => f.frameId === 6));
  // A frame shownFrames lists (frame 5, 4 levels down: read_page / find show
  // its elements, with coordinates) can be reached by a click at a point.
  const chain = { 0: 1, 1: 3, 3: 4, 4: 5 };
  w.handlers.pageMessage = async (tabId, msg, { frameId }) => (frameId in chain ? { intoFrame: { frameId: chain[frameId], x: 1, y: 1 } } : { hit: `<button> in ${frameId}` });
  const deepClick = await B.pointMessage(1, { deadline: w.clock.now() + 30000 }, { type: "dispatchMouseClick", x: 113, y: 63 });
  check("pointMessage reaches every frame shownFrames lists: a click at a point in frame 5 (4 levels down) lands there", deepClick.frameId === 5 && !deepClick.error, show(deepClick));
  w.handlers.pageMessage = async (tabId, msg, { frameId }) => ({ result: frameId === 0 ? Array.from({ length: 30 }, (_, i) => ({ frameId: 100 + i, x: i, y: 0 })) : [{ frameId: frameId * 10, x: 0, y: 0 }] });
  const many = await B.shownFrames(1);
  check("shownFrames: at most 20 frames", many.length === 20 && many.every((f) => f.frameId >= 100 && f.frameId < 120), String(many.length));
  w.handlers.pageMessage = async (tabId, msg, { frameId }) => {
    if (frameId === 2) throw new Error("gone");
    return { result: `text of ${frameId}` };
  };
  const answers = await B.askFrames(1, [{ frameId: 1 }, { frameId: 2 }], { type: "getPageText" });
  check("askFrames: each frame's answer, null for one that failed", same(answers.map((a) => [a.frame.frameId, a.resp]), [[1, { result: "text of 1" }], [2, null]]), show(answers));
}

// ---------------------------------------------------------------- keyFrame
{
  w.handlers.pageMessage = async (tabId, msg, { frameId }) => (frameId === 4 ? { result: [] } : undefined);
  B.keyFrames.set(1, 4);
  check("keyFrame: the frame last clicked in, while it answers", await B.keyFrame(1) === 4 && B.keyFrames.get(1) === 4);
  w.handlers.pageMessage = async () => { throw new Error("gone"); };
  check("keyFrame: a frame that's gone: the page, and forgotten", await B.keyFrame(1) === 0 && !B.keyFrames.has(1));
  check("keyFrame: none set: the page, without asking", await B.keyFrame(3) === 0);
}

// ---------------------------------------------------------------- refFrame against the refs content.js makes
{
  // content.js's prefix, run with a chosen frame id and Math.random value.
  const prefixLine = content.split("\n").find((l) => l.includes("const refPrefix ="));
  const makeRef = (frameId, random, n) => {
    const sandbox = vm.createContext({ frameId, Math: Object.create(Math, { random: { value: () => random } }) });
    return vm.runInContext(`${prefixLine.trim().replace("const refPrefix =", "")}`, sandbox) + n;
  };
  check("content.js: a frame's refs start ref_f<frame>_", makeRef(3, 0.123, 7).startsWith("ref_f3_") && /^ref_[a-z0-9]{1,4}_7$/.test(makeRef(0, 0.123, 7)), makeRef(3, 0.123, 7));
  let wrong = [];
  let tried = 0;
  for (let i = 0; i < 4000; i++) {
    const random = i < 3000 ? Math.random() : (i - 2999) / 1001; // (not 0: see below)
    for (const frameId of [0, 1, 7, 12, 305]) {
      const ref = makeRef(frameId, random, 1 + (i % 50));
      tried++;
      if (B.refFrame(ref) !== frameId) wrong.push(`${ref} -> ${B.refFrame(ref)}`);
    }
  }
  check(`refFrame: the frame of every ref content.js makes (${tried} refs, randoms 0..1)`, wrong.length === 0, wrong.slice(0, 5).join(", "));
  // Random parts that start with f and digits (36-based: 0.4166... -> "f..." ).
  const fRandoms = [];
  for (let r = 0.41; r < 0.45 && fRandoms.length < 200; r += 0.0001) {
    const part = r.toString(36).slice(2, 6);
    if (/^f\d/.test(part)) fRandoms.push(r);
  }
  const misread = fRandoms.map((r) => makeRef(0, r, 3)).filter((ref) => B.refFrame(ref) !== 0);
  check(`refFrame: the page's own refs whose random part is f<digits>… are frame 0 (${fRandoms.length} of them)`, fRandoms.length > 20 && misread.length === 0, misread.slice(0, 5).join(", "));
  check("refFrame: ref_f12_ab3c_9 -> 12; ref_f12ab_9 -> 0; ref_f123_9 -> 0", B.refFrame("ref_f12_ab3c_9") === 12 && B.refFrame("ref_f12ab_9") === 0 && B.refFrame("ref_f123_9") === 0);
  check("refFrame: odd input -> 0", [undefined, null, "", "ref_f3", "ref_f3_x", "f3_ab_1", "REF_F3_AB_1", "ref_f3_ab_1 ", "ref_f-1_ab_1", 42].every((x) => B.refFrame(x) === 0));
  // (Math.random() returning exactly 0 would make an empty random part,
  // ref_f4__1, which refFrame reads as frame 0: possible in theory only.)
}

done();
