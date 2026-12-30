// Typing and keys in a real Firefox: what ends up in the fields, which events
// the page gets, and that a key does what it does in a browser.
import { check, done, same, show, eq } from "../lib/common.mjs";
import { html, startLive, until } from "../lib/live.mjs";

const LOG = `<script>
  window.log = [];
  const note = (e) => { if (e.target?.id) log.push(e.type + (e.key ? ":" + e.key : "")); };
  for (const type of ["keydown", "keypress", "keyup", "input", "change"]) addEventListener(type, note, true);
  const byId = (id) => document.getElementById(id);
</script>`;
const live = await startLive({
  pages: {
    "/fields": html("Fields", `${LOG}
      <p><input id="text" value="one two"> <input id="number" type="number" step="0.5"> <input id="email" type="email" value="a@b.c"> <input id="fixed" readonly value="fixed"> <input id="off" disabled></p>
      <p><textarea id="area" aria-label="area" rows="5" cols="30"></textarea></p>
      <div id="rich" contenteditable="true" style="border:1px solid;min-height:30px"></div>
      <p><select id="list"><option>a</option><option disabled>b</option><option>c</option></select>
      <label><input type="checkbox" id="box"> Box</label> <button id="button" type="button" onclick="this.dataset.n = (+this.dataset.n || 0) + 1">Press</button>
      <span id="hidden" style="display:none"><input id="unseen"></span> <a id="link" href="#hash">Link</a></p>
      <div id="shadow"></div>
      <script>
        // As React does: it only believes an input event when the value set
        // through the page isn't the one it has.
        const tracked = document.createElement("input"); tracked.id = "react"; tracked.setAttribute("aria-label", "react");
        document.body.append(tracked);
        const native = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value");
        let known = "";
        Object.defineProperty(tracked, "value", { get() { return native.get.call(this); }, set(v) { known = v; native.set.call(this, v); } });
        window.believed = [];
        tracked.addEventListener("input", () => { const v = native.get.call(tracked); if (v !== known) { known = v; believed.push(v); } });
        byId("shadow").attachShadow({ mode: "open" }).innerHTML = '<input id="inner" aria-label="inner">';
      </script>`),
    "/forms": html("Forms", `<script>window.sent = []; addEventListener("submit", (e) => { e.preventDefault(); sent.push(e.target.id + ":" + (e.submitter?.id ?? "")); });</script>
      <form id="one"><input id="q" aria-label="q"></form>
      <form id="two"><input id="a" aria-label="aa"><input id="b"></form>
      <form id="three"><input id="c" aria-label="cc"><input id="d"><button id="go">Go</button></form>
      <form id="four"><input id="e" aria-label="ee"><button disabled>No</button></form>
      <form id="five"><textarea id="t" aria-label="tt"></textarea><button>Yes</button></form>`),
    "/shortcuts": html("Shortcuts", `<script>window.got = []; addEventListener("keydown", (e) => { got.push(e.key); if (e.key === "j") e.preventDefault(); });</script><p>Text</p><div style="height:4000px"></div><input id="last">`),
    "/framed": () => html("Framed", `<input id="outer" aria-label="outer"><p><iframe id="frame" src="${live.other}/inside" width="400" height="150"></iframe></p>`),
    "/inside": html("Inside", `<input id="in" aria-label="inside field">`),
  },
});
const { browser } = live;

let t = await live.tab("/fields");
const act = (action, rest = {}) => live.call("computer", { tabId: t.id, action, ...rest });
const key = (text, rest) => act("key", { text, ...rest });
const page = (expression) => browser.eval(t.context, expression);
const value = (id) => page(`document.getElementById("${id}").value`);
const focus = (id, from, to = from) => page(`(() => { const e = document.getElementById("${id}"); e.focus(); if (${from} !== undefined) e.setSelectionRange(${from}, ${to}); log.length = 0; return 1; })()`);
const caret = (id) => page(`(() => { const e = document.getElementById("${id}"); return [e.selectionStart, e.selectionEnd]; })()`);
const active = () => page(`document.activeElement.id`);

// ================================================================ typing
await focus("text", 3);
let r = await act("type", { text: "s!" });
check("type: at the caret", await value("text") === "ones! two" && !r.error, `${r.text} / ${await value("text")}`);
const events = await page("log");
check("... key by key, with one change at the end", same(events, ["keydown:s", "keypress:s", "input", "keyup:s", "keydown:!", "keypress:!", "input", "keyup:!", "change"]), show(events));
await focus("text", 0, 5);
await act("type", { text: "X" });
eq("type: over the selection", await value("text"), "X two");
await focus("text", 5);
await act("type", { text: "ß字" });
eq("... letters no key makes, too", await value("text"), "X twoß字");
await focus("number");
await act("type", { text: "-1.5" });
eq("a number field keeps what isn't a number yet (-, 1.)", await value("number"), "-1.5");
await focus("email");
await act("type", { text: "om" });
eq("an email field: at the end", await value("email"), "a@b.com");
await focus("area");
await act("type", { text: "ab\r\ncd\nef" });
eq("a text box: new lines, however they're written", await value("area"), "ab\ncd\nef");
r = await live.call("form_input", { tabId: t.id, ref: await live.ref(t.id, "area"), value: "1\r\n2" });
check("form_input: Windows line ends are only line ends", await value("area") === "1\n2" && !/changed|instead|adjusted/i.test(r.text), r.text);
await page(`(document.getElementById("area").value = "ab\\ncd\\nef", 1)`);
await page(`(document.getElementById("rich").focus(), 1)`);
await act("type", { text: "Hi you" });
const rich = () => page(`document.getElementById("rich").innerText.replace(/\\u00a0/g, " ").trim()`);
eq("an editor the page focused itself, without a caret", await rich(), "Hi you");
await page(`(getSelection().removeAllRanges(), document.getElementById("text").focus(), 1)`);
await act("left_click", { coordinate: await page(`(() => { const r = document.getElementById("rich").getBoundingClientRect(); return [Math.round(r.right - 5), Math.round(r.y + 12)]; })()`) });
await act("type", { text: "!\nMore" });
await key("BackSpace");
eq("... and one clicked, with a new line", (await rich()).replace(/\n+/g, "\n"), "Hi you!\nMor");
await page(`(document.getElementById("react").focus(), 1)`);
await act("type", { text: "ab" });
check("a field a framework watches (React) sees each character", same(await page("believed"), ["a", "ab"]), show(await page("believed")));
await act("left_click", { ref: await live.ref(t.id, "inner") });
await act("type", { text: "deep" });
eq("a field in a shadow root", await page(`document.getElementById("shadow").shadowRoot.getElementById("inner").value`), "deep");
await focus("fixed");
r = await act("type", { text: "x" });
check("a read-only field: an error, and it stays as it was", r.error && await value("fixed") === "fixed", r.text);

// ================================================================ keys that edit
await page(`(document.getElementById("text").value = "one 😀 two", 1)`);
await focus("text", 6);
await key("BackSpace");
eq("Backspace takes a whole emoji", await value("text"), "one  two");
await focus("text", 0);
await key("Delete", { repeat: 4 });
eq("Delete, four times", await value("text"), " two");
check("... and the field gets its change event", (await page("log")).filter((e) => e === "change").length === 1, show(await page("log")));
await focus("text", 4);
await key("shift+ArrowLeft shift+ArrowLeft");
check("shift+arrow selects", same(await caret("text"), [2, 4]), show(await caret("text")));
await key("shift+Home");
check("shift+Home extends to the start", same(await caret("text"), [0, 4]), show(await caret("text")));
await key("ArrowRight");
check("an arrow drops the selection, at its end", same(await caret("text"), [4, 4]), show(await caret("text")));
await key("ctrl+a Backspace");
eq("ctrl+a, Backspace: empty", await value("text"), "");
await focus("email");
await key("ctrl+a");
await act("type", { text: "x@y.z" });
eq("ctrl+a and typing replaces, also in an email field", await value("email"), "x@y.z");
await focus("area", 4);
await key("ArrowUp");
check("ArrowUp in a text box: same column, a line up", same(await caret("area"), [1, 1]), show(await caret("area")));
await key("ArrowDown ArrowDown End");
check("ArrowDown twice, End: the end of the last line", same(await caret("area"), [8, 8]), show(await caret("area")));
await key("Home Enter");
eq("Enter in a text box: a new line at the caret", await value("area"), "ab\ncd\n\nef");

// ================================================================ keys that move and press
await focus("text");
await key("Tab");
eq("Tab: the next field", await active(), "number");
await key("Tab Tab Tab");
eq("... past the disabled one", await active(), "area");
await key("shift+Tab");
eq("shift+Tab: back", await active(), "fixed");
await focus("text", 0);
await page(`(document.getElementById("text").value = "abc", document.getElementById("number").focus(), 1)`);
await key("shift+Tab");
check("Tab into a field selects what's in it", same([await active(), ...await caret("text")], ["text", 0, 3]));
await page(`(document.getElementById("button").focus(), 1)`);
await key("Tab");
eq("Tab goes past what isn't shown", await active(), "link");
await page(`(document.getElementById("list").focus(), log.length = 0, 1)`);
await key("ArrowDown");
check("ArrowDown in a list: the next option that can be chosen, with its change", await value("list") === "c" && same((await page("log")).filter((e) => !e.startsWith("key")), ["input", "change"]), `${await value("list")} ${show(await page("log"))}`);
await page(`(document.getElementById("number").value = "2", document.getElementById("number").focus(), 1)`);
await key("ArrowUp");
eq("ArrowUp in a number field: a step up", await value("number"), "2.5");
await page(`(document.getElementById("box").focus(), 1)`);
await key("space");
eq("space ticks a checkbox", await page(`document.getElementById("box").checked`), true);
await page(`(document.getElementById("button").focus(), 1)`);
await key("space Enter");
eq("space and Enter press a button", await page(`document.getElementById("button").dataset.n`), "2");
await page(`(document.getElementById("link").focus(), 1)`);
await key("Enter");
eq("Enter follows a link", await page("location.hash"), "#hash");
r = await key("ctrl+c");
check("ctrl+c: says it only reached the page", /ctrl\+c\) only reached the page's own key handlers|ctrl\+c only reached/.test(r.text), r.text);

// ================================================================ Enter and forms
t = await live.tab("/forms");
const enter = async (name) => {
  await act("left_click", { ref: await live.ref(t.id, name) });
  const answer = await key("Enter");
  const sent = await page("sent.splice(0)");
  return { sent, text: answer.text };
};
let e = await enter("q");
check("Enter: a form with one field and no button is sent", same(e.sent, ["one:"]) && /Enter submitted the form/.test(e.text), show(e));
e = await enter("aa");
check("... with two fields and no button it isn't", same(e.sent, []) && !/submitted/.test(e.text), show(e));
e = await enter("cc");
check("... by its button, if there is one", same(e.sent, ["three:go"]), show(e));
e = await enter("ee");
check("... not when that's disabled", same(e.sent, []) && !/submitted/.test(e.text), show(e));
e = await enter("tt");
check("Enter in a text box doesn't send the form", same(e.sent, []) && await value("t") === "\n", show(e));
await act("left_click", { ref: await live.ref(t.id, "q") });
r = await act("type", { text: "ab\ncd" });
check("typing a new line in a form's field sends it, and stops there", same(await page("sent.splice(0)"), ["one:"]) && /^Typed the first 3 of 5 characters, then stopped: Enter submitted the form\. Still to type: "cd"/.test(r.text), r.text);

// ================================================================ no field: shortcuts and scrolling
t = await live.tab("/shortcuts");
r = await act("type", { text: "hello" });
check("typing with no field focused: one key, then an error", r.error && /^Sent the first key of "hello", but no text field had focus/.test(r.text) && same(await page("got.splice(0)"), ["h"]), r.text);
r = await act("type", { text: "jk" });
check("... says so when the page took it", r.error && /the page's own key handlers took it/.test(r.text) && same(await page("got.splice(0)"), ["j"]), r.text);
await key("PageDown");
const down = await page("scrollY");
await key("space");
const further = await page("scrollY");
await key("shift+space");
const back = await page("scrollY");
await key("End");
const end = await page("scrollY");
await key("Home");
check("PageDown, space, shift+space, End and Home scroll the page", down > 100 && further > down && back === down && end > 3000 && await page("scrollY") === 0, show([down, further, back, end]));

// ================================================================ a frame of another site
t = await live.tab("/framed");
await act("left_click", { ref: await live.ref(t.id, "inside field") });
await act("type", { text: "in here" });
await key("BackSpace");
const frame = async (expression) => browser.eval(await browser.frameIn(t.context), expression);
eq("after a click in a frame, typing and keys go there", await until(() => frame(`document.getElementById("in").value`)), "in her");
await act("left_click", { ref: await live.ref(t.id, "outer") });
await act("type", { text: "out" });
check("... and back in the page after a click there", await value("outer") === "out" && await frame(`document.getElementById("in").value`) === "in her");

await live.stop();
done();
process.exit();
