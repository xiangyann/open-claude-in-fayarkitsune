// The mouse in a real Firefox: clicks and what they focus and select, hover,
// dragging both ways, scrolling, and frames.
import { check, done, same, show, eq, sleep } from "../lib/common.mjs";
import { html, startLive } from "../lib/live.mjs";

const live = await startLive({
  pages: {
    "/clicks": html("Clicks", `<script>
        window.log = [];
        const TYPES = ["pointerover", "mouseover", "mouseenter", "pointerdown", "mousedown", "pointerup", "mouseup", "click", "dblclick", "contextmenu", "auxclick"];
        addEventListener("DOMContentLoaded", () => { const b = document.getElementById("target"); for (const type of TYPES) b.addEventListener(type, (e) => log.push(type + (e.detail && type.endsWith("click") ? e.detail : "") + (e.ctrlKey ? "+ctrl" : ""))); });
      </script>
      <p><button id="target">Target</button> <button id="keeps" onmousedown="event.preventDefault()">Keeps</button></p>
      <p><input id="words" value="alpha beta gamma" size="40" style="font:16px monospace"> <input id="mail" type="email" value="a@b.c" aria-label="mail"></p>
      <textarea id="lines" rows="3" cols="40" style="font:16px monospace">first line
second line</textarea>
      <p id="para">Some <b id="bold">bold words</b> in a paragraph.</p>
      <p><a id="away" href="/clicks?opened" target="_blank">Away</a></p>
      <div id="menu" onmouseenter="document.getElementById('sub').hidden = false" onmouseleave="document.getElementById('sub').hidden = true" style="width:120px;background:#eee">Menu<div id="sub" hidden>Sub item</div></div>`),
    "/drag": html("Drag", `
      <div id="card" draggable="true" style="width:80px;height:40px;background:#cde">Card</div>
      <div id="basket" style="width:200px;height:100px;background:#efe;margin-top:40px">Basket</div>
      <div id="wall" style="width:200px;height:60px;background:#fee;margin-top:20px">Wall</div>
      <div id="track" style="position:relative;width:300px;height:30px;background:#ddd;margin-top:20px"><div id="knob" style="position:absolute;left:0;width:30px;height:30px;background:#888"></div></div>
      <script>
        const el = (id) => document.getElementById(id);
        window.log = [];
        for (const type of ["dragstart", "dragend"]) el("card").addEventListener(type, (e) => { log.push(type); if (type === "dragstart") e.dataTransfer.setData("text/plain", "the card"); });
        el("basket").addEventListener("dragenter", () => log.push("enter"));
        el("basket").addEventListener("dragover", (e) => e.preventDefault());
        el("basket").addEventListener("drop", (e) => { e.preventDefault(); log.push("drop:" + e.dataTransfer.getData("text/plain")); });
        let from = null;
        el("knob").addEventListener("pointerdown", (e) => { from = e.clientX; });
        addEventListener("pointermove", (e) => { if (from !== null && e.buttons === 1) el("knob").style.left = Math.max(0, e.clientX - from) + "px"; });
        addEventListener("pointerup", () => { from = null; });
      </script>`),
    "/scroll": html("Scroll", `<div id="pane" style="width:300px;height:150px;overflow:auto;background:#eef"><div style="width:900px;height:900px">Pane</div></div>
      <div id="map" style="width:300px;height:100px;background:#dfd">Map</div><div style="height:3000px">Long</div><p id="bottom">Bottom</p>
      <script>window.turns = 0; document.getElementById("map").addEventListener("wheel", (e) => { e.preventDefault(); turns += Math.sign(e.deltaY); }, { passive: false });</script>`),
    "/locked": html("Locked", `<style>html, body { overflow: hidden !important; height: 100%; margin: 0 !important; }</style><div style="height:3000px">Long</div><div style="position:fixed;inset:0;background:rgba(0,0,0,.4)">Wall</div>`),
    "/framed": () => html("Framed", `<p>Above</p><iframe id="frame" src="${live.other}/inside" width="400" height="200" style="border:5px solid"></iframe>`),
    "/inside": html("Inside", `<button id="b" onclick="this.textContent = 'Pressed'">Press me</button><div style="height:2000px"></div>`),
  },
});
const { browser } = live;
let t = await live.tab("/clicks");
const act = (action, rest = {}) => live.call("computer", { tabId: t.id, action, ...rest });
const page = (expression) => browser.eval(t.context, expression);
const at = async (id, dx = 0.5, dy = 0.5) => {
  const [x, y, w, h] = await page(`(() => { const r = document.getElementById("${id}").getBoundingClientRect(); return [r.x, r.y, r.width, r.height]; })()`);
  return [Math.round(x + w * dx), Math.round(y + h * dy)];
};
const log = () => page("log.splice(0)");
const selected = (id) => page(`(() => { const e = document.getElementById("${id}"); return e.value.slice(e.selectionStart, e.selectionEnd); })()`);

// ================================================================ clicks
let r = await act("left_click", { coordinate: await at("target") });
let seen = await log();
check("a click: the events a mouse makes, in order", same(seen, ["pointerover", "mouseover", "mouseenter", "pointerdown", "mousedown", "pointerup", "mouseup", "click1"]), show(seen));
eq("... and it takes the focus", await page("document.activeElement.id"), "target");
await act("double_click", { coordinate: await at("target") });
seen = await log();
check("a double-click: two clicks, then dblclick", same(seen.filter((e) => /click/.test(e)), ["click1", "click2", "dblclick2"]) || same(seen.filter((e) => /click/.test(e)), ["click1", "click2", "dblclick"]), show(seen));
await act("right_click", { coordinate: await at("target") });
seen = await log();
check("a right click: the menu's event, no click", seen.includes("contextmenu") && !seen.some((e) => e.startsWith("click")), show(seen));
await act("left_click", { coordinate: await at("target"), modifiers: "ctrl" });
seen = await log();
check("ctrl+click tells the page so", seen.includes("click1+ctrl"), show(seen));
await act("left_click", { coordinate: await at("words") });
await act("left_click", { coordinate: await at("keeps") });
eq("a button that cancels mousedown leaves the focus where it was", await page("document.activeElement.id"), "words");
r = await act("left_click", { coordinate: [5, 5] });
check("a click on nothing says so", /Nothing was there but the page itself/.test(r.text), r.text);
r = await act("left_click", { coordinate: [90000, 5] });
check("a click outside the window is an error", r.error, r.text);

// ---------- what they select ----------
const width = await page(`(() => { const c = document.createElement("canvas").getContext("2d"); c.font = "16px monospace"; return c.measureText("x").width; })()`);
const [wx, wy] = await at("words", 0);
await act("double_click", { coordinate: [Math.round(wx + 3 + width * 7.5), wy] });
eq("a double-click selects the word", await selected("words"), "beta");
await act("type", { text: "B" });
eq("... and typing replaces it", await page(`document.getElementById("words").value`), "alpha B gamma");
await act("triple_click", { coordinate: await at("words") });
eq("a triple-click selects all of a field", await selected("words"), "alpha B gamma");
await act("triple_click", { coordinate: await at("lines", 0.1, 0.5) });
eq("... a line of a text box", await selected("lines"), "second line");
await act("triple_click", { coordinate: await at("mail") });
await act("type", { text: "z@z.z" });
eq("... and all of an email field, for typing to replace", await page(`document.getElementById("mail").value`), "z@z.z");
await act("triple_click", { coordinate: await at("bold") });
eq("... and the paragraph, in the page's text", (await page("getSelection().toString()")).trim(), "Some bold words in a paragraph.");

// ---------- links to new tabs, hover ----------
r = await act("left_click", { coordinate: await at("away") });
const opened = Number(/opens in a new tab: tab (\d+)/.exec(r.text)?.[1]);
const there = await live.call("get_page_text", { tabId: opened });
check("a link that opens a new tab: one Claude can use, and says which", opened && !there.error, `${r.text} / ${there.text}`);
await live.call("tabs_close_mcp", { tabId: opened });
await act("hover", { coordinate: await at("menu") });
check("hover opens a menu that opens on mouseenter", !await page(`document.getElementById("sub").hidden`));
await act("hover", { coordinate: await at("words") });
check("... and leaving closes it", await page(`document.getElementById("sub").hidden`));

// ================================================================ dragging
t = await live.tab("/drag");
r = await act("left_click_drag", { start_coordinate: await at("card"), coordinate: await at("basket") });
seen = await log();
check("dragging a draggable element: the browser's drag, with its data", same(seen, ["dragstart", "enter", "drop:the card", "dragend"]) && !/didn't accept/.test(r.text), `${r.text} ${show(seen)}`);
r = await act("left_click_drag", { start_coordinate: await at("card"), coordinate: await at("wall") });
seen = await log();
check("... where it can't be dropped: says so", /didn't accept the drop/.test(r.text) && !seen.some((e) => e.startsWith("drop")) && seen.at(-1) === "dragend", `${r.text} ${show(seen)}`);
const knob = await at("knob");
await act("left_click_drag", { start_coordinate: knob, coordinate: [knob[0] + 120, knob[1]] });
const knobAt = await page(`document.getElementById("knob").style.left`);
// (In a large window, a pixel of the screenshot is more than one of the page.)
check("dragging a slider's knob: it follows the mouse", Math.abs(parseFloat(knobAt) - 120) <= (live.mine ? 2 : 0), knobAt);

// ================================================================ scrolling
t = await live.tab("/scroll");
const pane = () => page(`[document.getElementById("pane").scrollLeft, document.getElementById("pane").scrollTop, scrollY]`);
r = await act("scroll", { coordinate: await at("pane"), scroll_direction: "down", scroll_amount: 2 });
check("scroll: the part of the page under the mouse, with a screenshot", same(await pane(), [0, 200, 0]) && r.images.length === 1, `${r.text} ${show(await pane())}`);
await act("scroll", { coordinate: await at("pane"), scroll_direction: "right", scroll_amount: 1 });
check("... sideways", same(await pane(), [100, 200, 0]), show(await pane()));
await act("scroll", { coordinate: await at("pane"), scroll_direction: "down", scroll_amount: 10 });
await act("scroll", { coordinate: await at("pane"), scroll_direction: "down", scroll_amount: 1 });
check("... at its end, the page around it", (await pane())[1] >= 740 && (await pane())[2] === 100, show(await pane()));
r = await act("scroll", { coordinate: await at("map"), scroll_direction: "down", scroll_amount: 1 });
check("a map takes the wheel itself: said, and nothing else scrolls", /handled the wheel event itself/.test(r.text) && await page("turns") === 1 && (await pane())[2] === 100, `${r.text} ${show(await pane())}`);
await page("(scrollTo(0, 0), 1)");
r = await act("scroll", { coordinate: await at("map", 0.5, 1.5), scroll_direction: "up", scroll_amount: 1 });
check("at the top, up: says nothing scrolled", /nothing scrolled/.test(r.text), r.text);
await act("scroll_to", { ref: await live.ref(t.id, "Bottom") });
check("scroll_to brings an element into view", await page(`(() => { const r = document.getElementById("bottom").getBoundingClientRect(); return r.top >= 0 && r.bottom <= innerHeight; })()`));

t = await live.tab("/locked");
r = await act("scroll", { coordinate: [200, 200], scroll_direction: "down", scroll_amount: 3 });
const scrolled = await page("scrollY + document.body.scrollTop");
check("a page with scrolling locked behind a wall: unlocked, and said", /had scrolling locked/.test(r.text) && scrolled === 300, `${r.text} ${scrolled}`);

// ================================================================ a frame of another site
t = await live.tab("/framed");
const inside = async (expression) => browser.eval(await browser.frameIn(t.context), expression);
const [fx, fy] = await at("frame", 0, 0);
const [bx, by] = await inside(`(() => { const r = document.getElementById("b").getBoundingClientRect(); return [r.x + r.width / 2, r.y + r.height / 2]; })()`);
await act("left_click", { coordinate: [Math.round(fx + 5 + bx), Math.round(fy + 5 + by)] });
await sleep(100);
eq("a click at a point in a frame reaches what's there", await inside(`document.getElementById("b").textContent`), "Pressed");
await act("scroll", { coordinate: await at("frame"), scroll_direction: "down", scroll_amount: 2 });
eq("scrolling over a frame scrolls its page", await inside("scrollY"), 200);

await live.stop();
done();
process.exit();
