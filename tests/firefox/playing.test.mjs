// Recording and playing where a mistake does harm: secrets, the wrong
// button, steps that fall short, messages sent too early, text that would be
// lost, and the page's own questions. (The recorder's other pages are in
// recorder.test.mjs.)
import fs from "node:fs";
import path from "node:path";
import { check, done, same, show, sleep } from "../lib/common.mjs";
import { KEY } from "../lib/firefox.mjs";
import { html, startLive, startRecorder, until } from "../lib/live.mjs";

const deep = (inner) => "<div>".repeat(12) + inner + "</div>".repeat(12);
const sends = (box, text) => `<script>window.sent = []; ${box}.addEventListener("keydown", (e) => { if (e.key === "Enter" && !e.shiftKey) { e.preventDefault(); sent.push(${text}); ${text} = ""; } });</script>`;
let submitSays = "Ask";
const live = await startLive({
  prompts: true,
  pages: {
    "/start": html("Start", "<p>Start</p>"),
    "/login": html("Login", `<form onsubmit="return false"><input id="user" aria-label="User"><input id="pw" type="password" aria-label="Password"><button>Go</button></form>`),
    "/verify": html("Verify", `<form onsubmit="return false"><input id="c" name="otc" type="tel" autocomplete="off" placeholder="Code"><input id="odd" name="f2" aria-label="Six digits"><input id="n" name="f3" aria-label="Number"><button>Verify</button></form>`),
    "/icons": (url) => html("Icons", url.searchParams.get("v")
      ? `<div id="bar"><p><button onclick="document.title = 'deleted all'">Delete all</button></p><section><button onclick="document.title = 'icon'"><svg width="16" height="16"></svg></button></section></div>`
      : `<div id="bar"><button onclick="document.title = 'icon'"><svg width="16" height="16"></svg></button></div>`),
    "/twice": html("Twice", `<div class="A">${deep(`<button onclick="document.title = 'A'">Add</button><input aria-label="Name">`)}</div><div class="B">${deep(`<button onclick="document.title = 'B'">Add</button><input aria-label="Town">`)}</div><button id="go">Go</button>`),
    "/cover": (url) => html("Cover", `<button id="b" onclick="document.title = 'saved'">Save</button>${url.search ? `<div style="position:fixed;inset:0;background:#fff8" onclick="document.title = 'banner'">Cookies</div>` : ""}`),
    "/short": html("Short", `<input id="m" aria-label="Name"><input id="phone" aria-label="Phone"><button id="ok" onclick="document.title = m.value + '/' + phone.value">OK</button><script>
      m.oninput = () => { m.value = m.value.slice(0, 5); }; phone.onchange = () => { phone.value = phone.value.replace(/^(\\d{3})(\\d{3})(\\d{4})$/, "($1) $2-$3"); };</script>`),
    "/chat": html("Chat", `<div id="ed" contenteditable="true" aria-label="Message" style="border:1px solid;min-height:40px"></div>${sends("ed", "ed.innerText")}`),
    "/area": html("Area", `<textarea id="ta" aria-label="Message"></textarea><button id="other">Other</button>${sends("ta", "ta.value")}`),
    "/leaves": html("Leaves", `<textarea id="ta" aria-label="Prompt"></textarea><script>ta.addEventListener("keydown", (e) => { if (e.key === "Enter" && !e.shiftKey) { e.preventDefault(); location.href = "/answer?q=" + encodeURIComponent(ta.value); } });</script>`),
    "/answer": (url) => html(`Answer to ${url.searchParams.get("q")}`, "<p>Answer</p>"),
    "/submit": () => html("Submit", `<form action="/answer"><input id="q" name="q" aria-label="Question"><input id="go" type="submit" value="${submitSays}"></form>`),
    "/lines": html("Lines", `<textarea id="ta" aria-label="Note"></textarea><button id="other" onclick="document.title = JSON.stringify(ta.value)">Other</button>`),
    "/shadow": html("Shadow", `<x-f></x-f><script>customElements.define("x-f", class extends HTMLElement { connectedCallback() {
      const root = this.attachShadow({ mode: "open" });
      root.innerHTML = '<input id="a" aria-label="First"><input id="b" aria-label="Last"><input id="c" type="checkbox" aria-label="Agree"><button>Send</button>';
      root.querySelector("button").onclick = () => { document.title = [root.querySelector("#a").value, root.querySelector("#b").value, root.querySelector("#c").checked].join(" "); }; } });</script>`),
    "/note": (url) => html("Note", `<div id="ed" contenteditable="true" aria-label="Note" style="border:1px solid;min-height:40px">${url.search ? `<p>Hello <b>bold</b> <a href="/x">link</a></p>` : ""}</div><button id="bold">B</button><button id="send" onclick="document.title = 'sent'">Send</button>`),
    "/ask": (url) => html("Ask", `<button id="del" onclick="document.title = confirm('Delete it?') ? 'deleted' : 'kept'">Delete</button><button id="name" onclick="document.title = prompt('Your name?')">Name</button>
      <label id="l"><input type="checkbox" id="box" onclick="return confirm('Really?')"> Really</label>
      <button id="next" onclick="document.title += ', next'; ${url.search ? "confirm('And this?')" : ""}">Next</button>`),
    "/one": html("One", `<a href="/two">Two</a> <a href="/three">Three</a>`), "/two": html("Two", "<p>Two</p>"), "/three": html("Three", "<p>Three</p>"),
    "/rows": html("Rows", `${[1, 2, 3, 4].map((n) => `<div class="row" id="r${n}">Row ${n}</div>`).join("")}<script>const picked = new Set();
      document.onclick = (e) => { const id = e.target.id; if (!e.ctrlKey) picked.clear(); picked.add(id); document.title = [...picked].join(" "); };</script>`),
    "/city": html("City", `<input id="city" aria-label="City" role="combobox" autocomplete="off"><ul id="list"></ul><input id="file" type="file" aria-label="Photo"><button id="ok">OK</button><script>
      const all = ["Bergen", "Berlin", "Bern"]; let at = -1, shown = [];
      city.oninput = () => { at = -1; setTimeout(() => { shown = all.filter((c) => c.startsWith(city.value)); list.textContent = shown.join(" "); }, 150); };
      city.onkeydown = (e) => { if (e.key === "ArrowDown") { at = Math.min(at + 1, shown.length - 1); e.preventDefault(); } if (e.key === "Enter") { document.title = city.value = shown[at] ?? city.value; } };</script>`),
    "/order": html("Order", `<form onsubmit="return false"><p><input id="q1" aria-label="Quantity"></p><p><input id="q2" aria-label="Quantity"></p><button id="ok" onclick="document.title = q1.value + ' and ' + q2.value">Order</button></form>`),
  },
});
const { browser } = live;
const { user, record, play, page, info, startAt, profileOf } = await startRecorder(live, "/start");
const on = (selector, options) => browser.clickOn(user, selector, options);
const type = (text, options) => browser.type(user, text, options);
const title = () => page("document.title");
let r;
let p;

// ================================================================ secrets
r = await record("Verify", "/verify", async () => {
  for (const [selector, text] of [["#c", "482913"], ["#odd", "118822"], ["#n", "4111 1111 1111 1111"]]) {
    await on(selector);
    await type(text);
  }
  await on("button");
});
check("a one-time code and a card's number aren't kept, whatever their fields are called", r.steps.filter((s) => s.at(-1) === "*").length === 3 && !/482913|118822|4111/.test(JSON.stringify(r.profile)), show(r.steps));

// ================================================================ the right button
await record("Icon", "/icons", () => on("#bar button"));
p = await play("Icon");
check("a button without a name is found where it was", !p.error && await title() === "icon", p.text);
await startAt("Icon", "/icons?v=2");
p = await play("Icon");
check("... another button in its place isn't pressed", p.error && /no button where it was/.test(p.text) && await title() === "Icons", `${p.text} / ${await title()}`);
await record("Second", "/twice", () => on(".B button"));
p = await play("Second");
check("the second of two like buttons, deep in like blocks", !p.error && await title() === "B", `${p.text} / ${await title()}`);
r = await record("Both", "/twice", async () => {
  await on(".A input");
  await type(`Ann${KEY.Tab}`);
  await on(".B input");
  await type("Oslo");
  await on("#go");
});
check("fields in two like blocks are both kept", same(r.steps.filter((s) => s[0] === "fill"), [["fill", "Name", "Ann"], ["fill", "Town", "Oslo"]]), show(r.steps));

// ================================================================ steps that fall short
await record("Save it", "/cover", () => on("#b"));
await startAt("Save it", "/cover?banner");
p = await play("Save it");
check("a click that something on top got: stops there", p.error && /at step 2 of 2: .*is on top of it and got the click instead/.test(p.text), p.text);
await record("Short", "/short", async () => {
  await on("#m");
  await type("Ann");
  await on("#phone");
  await type("5551234567");
  await on("#ok");
});
p = await play("Short", { Ann: "Bea", 5551234567: "5559876543" });
check("a value the page only writes another way is fine", !p.error && await title() === "Bea/(555) 987-6543", `${p.text} / ${await title()}`);
p = await play("Short", { Ann: "Alexander" });
check("one that the page shortens stops it, before anything is sent", p.error && /the field holds "Alexa", not the profile's value/.test(p.text) && await title() === "Short", p.text);

// ================================================================ messages and lines
r = await record("Chat", "/chat", async () => {
  await on("#ed");
  await type("Hello");
  await type(KEY.Enter, { held: [KEY.Shift] });
  await type(`world${KEY.Enter}`);
});
p = await play("Chat");
check("a message with a line break is sent once, whole", !p.error && same(r.steps.slice(1), [["fill", "Message", "Hello\nworld"], ["key", "Message"]]) && same(await page("sent"), ["Hello\nworld"]), `${show(r.steps)} / ${p.text} / ${show(await page("sent"))}`);
r = await record("Area", "/area", async () => {
  await on("#ta");
  await type(`Hello there${KEY.Enter}Again${KEY.Enter}`);
  await on("#other");
});
p = await play("Area");
check("messages sent with Enter from a text box are recorded, and sent", !p.error && same(await page("sent"), ["Hello there", "Again"]), `${show(r.steps)} / ${p.text} / ${show(await page("sent"))}`);
r = await record("Leaves", "/leaves", async () => {
  await on("#ta");
  await type(`Why?${KEY.Enter}`);
  await until(async () => /^Answer/.test(await title()));
});
p = await play("Leaves");
check("... also where Enter leaves the page at once", !p.error && same(r.steps, [["left_click", "Prompt"], ["fill", "Prompt", "Why?"], ["key", "Prompt"]]) && await until(async () => await title() === "Answer to Why?"), `${show(r.steps)} / ${p.text} / ${await title()}`);
r = await record("Submit", "/submit", async () => {
  await on("#q");
  await type(`How?${KEY.Tab}${KEY.Enter}`);
  await until(async () => /^Answer/.test(await title()));
});
p = await play("Submit");
check("Enter on a form's Send button: the field, then the key on the button", !p.error && same(r.steps, [["left_click", "Question"], ["fill", "Question", "How?"], ["key", "Ask"]]) && await until(async () => await title() === "Answer to How?"), `${show(r.steps)} / ${p.text} / ${await title()}`);
submitSays = "Delete all";
p = await play("Submit");
check("... another button in its place isn't pressed", p.error && /no button "Ask"/.test(p.text) && await title() === "Submit", `${p.text} / ${await title()}`);
r = await record("Lines", "/lines", async () => {
  await on("#ta");
  await type(`one${KEY.Enter}two`);
  await sleep(400);
  await type(`${KEY.Enter}three`);
  await on("#other");
});
p = await play("Lines");
check("Enter that only makes a new line isn't a step", !p.error && same(r.steps, [["left_click", "Note"], ["fill", "Note", "one\ntwo\nthree"], ["left_click", "Other"]]) && await title() === '"one\\ntwo\\nthree"', `${show(r.steps)} / ${p.text}`);

// ================================================================ web components, editors
const inside = (selector) => page(`(() => { const r = document.querySelector("x-f").shadowRoot.querySelector("${selector}").getBoundingClientRect(); return [r.x + r.width / 2, r.y + r.height / 2]; })()`);
r = await record("Component", "/shadow", async () => {
  await browser.click(user, ...await inside("#a"));
  await type(`Ann${KEY.Tab}Lee`);
  await browser.click(user, ...await inside("#c"));
  await browser.click(user, ...await inside("button"));
});
p = await play("Component");
check("fields and a checkbox in a web component are recorded, and filled in", !p.error && await title() === "Ann Lee true", `${show(r.steps)} / ${p.text} / ${await title()}`);
r = await record("Write", "/note", async () => {
  await on("#ed");
  await type(`one${KEY.Enter}two`);
  await sleep(400);
  await on("#bold");
  await on("#ed");
  await type(" more");
  await on("#send");
});
p = await play("Write");
check("text written in an editor in two goes comes back once, with its lines", !p.error && r.steps.filter((s) => s[0] === "fill").length === 1 && (await page("ed.innerText")).trim().split(/\n+/).length === 2 && /more/.test(await page("ed.innerText")) && await title() === "sent", `${show(r.steps)} / ${p.text} / ${show(await page("ed.innerText"))}`);
await startAt("Write", "/note?full");
p = await play("Write");
check("... into an editor that holds something: stops, and leaves it as it is", p.error && /already holds something/.test(p.text) && /<b>bold<\/b> <a href/.test(await page("ed.innerHTML")) && await title() === "Note", `${p.text} / ${await page("ed.innerHTML")}`);
r = await record("Add", "/note?full", async () => {
  await on("#ed");
  await type("X");
  await on("#send");
});
check("writing in an editor that held something is left to the user, and said", r.steps.some((s) => s[0] === "fill" && s.at(-1) === "*") && /editor that already held something/.test(r.said), `${show(r.steps)} / ${r.said}`);

// ================================================================ the page's questions
const clickAnd = async (selector, accept, text) => {
  const clicked = on(selector);
  await browser.answer(user, accept, text);
  await clicked;
};
r = await record("Delete", "/ask", async () => {
  await clickAnd("#del", true);
  await on("#next");
});
check("the user's OK is kept with the click that led to the question", same(r.profile?.steps.map((s) => s.answers ?? null), [null, ["ok"], null]), show(r.profile?.steps));
p = await play("Delete");
check("... and given again", !p.error && await title() === "deleted, next", `${p.text} / ${await title()}`);
await startAt("Delete", "/ask?more");
p = await play("Delete");
check("a question the recording didn't have gets Cancel, and stops it", p.error && /at step 3 of 3: the page asked "And this\?", which the profile has no answer for, and got Cancel/.test(p.text), p.text);
r = await record("Tick", "/ask", async () => {
  await clickAnd("#box", true);
  await clickAnd("#del", false);
  await on("#next");
});
check("a question that comes before a checkbox changes: its answer goes with the checkbox", same(r.profile?.steps.slice(1).map((s) => [s.action, s.answers ?? null]), [["fill", ["ok"]], ["left_click", ["cancel"]], ["left_click", null]]), show(r.profile?.steps));
p = await play("Tick");
check("... played so, a Cancel too", !p.error && await page("box.checked") && await title() === "kept, next", `${p.text} / ${await title()}`);
r = await record("Name", "/ask", () => clickAnd("#name", true, "Ann-of-the-user"));
p = await play("Name");
check("a text the user answered with isn't kept: that step is theirs", !JSON.stringify(r.profile).includes("Ann-of") && p.error && /at step 2 of 2: this step needs the user's own input/.test(p.text), `${show(r.profile?.steps)} / ${p.text}`);

// ================================================================ back to a page
r = await record("Back", "/one", async () => {
  await on("a:nth-of-type(1)");
  await until(async () => await title() === "Two");
  await browser.send("browsingContext.traverseHistory", { context: user, delta: -1 });
  await until(async () => await title() === "One");
  await sleep(400);
  await on("a:nth-of-type(2)");
  await until(async () => await title() === "Three");
});
p = await play("Back");
check("going back is a step", !p.error && same(r.steps, [["left_click", "Two"], ["navigate", "/one"], ["left_click", "Three"]]) && await title() === "Three", `${show(r.steps)} / ${p.text}`);

// ================================================================ keys held, arrow keys, files
await record("Rows", "/rows", async () => {
  await on("#r1");
  for (const row of ["#r2", "#r4"]) await on(row, { held: [KEY.Control] });
});
p = await play("Rows");
check("clicks with Ctrl held are played with it", !p.error && await title() === "r1 r2 r4", `${p.text} / ${await title()}`);
const photo = path.join(live.home, "photo.png");
fs.writeFileSync(photo, "x");
r = await record("City", "/city", async () => {
  await on("#city");
  await type("Ber");
  await sleep(300);
  await type(`${KEY.Down}${KEY.Down}${KEY.Down}${KEY.Enter}`);
  await browser.choose(user, "#file", [photo]);
  await on("#ok");
});
check("a suggestion chosen with the arrow keys: the text, the keys and Enter; a chosen file is the user's step", same(r.profile?.steps.slice(2).map((s) => [s.action, s.value ?? s.key ?? "", s.repeat ?? 1, s.sensitive ?? false]), [["fill", "Ber", 1, false], ["key", "ArrowDown", 3, false], ["key", "Enter", 1, false], ["fill", "", 1, true], ["left_click", "", 1, false]]), show(r.profile?.steps));
p = await play("City");
check("... the same one is chosen, then it stops for the file", p.error && /at step 6 of 7: this step needs the user's own input \(fill in \w+ "Photo"/.test(p.text) && await page("city.value") === "Bern", `${p.text} / ${await page("city.value")}`);

// ================================================================ values by the field
await record("Order", "/order", async () => {
  for (const field of ["#q1", "#q2"]) {
    await on(field);
    await type("1");
  }
  await on("#ok");
});
p = await live.call("record_profile", { action: "list" });
check("list names the field of each value", /"1" \(Quantity\), "1" \(Quantity #2\)/.test(p.text), p.text);
p = await play("Order", { 1: "3" });
check("a value two fields hold: refused, with their names", p.error && /nothing was played.*"Quantity: 1", "Quantity #2: 1"/.test(p.text), p.text);
p = await play("Order", { "Quantity: 1": "3" });
check("... by the field's name, only that one changes", !p.error && await title() === "3 and 1", `${p.text} / ${await title()}`);

// ================================================================ what Claude did itself, saved
// (Last: Claude's window is in front from here on, and the popup acts on the
// window in front.)
const t = await live.tab("/login");
await live.call("computer", { tabId: t.id, action: "left_click", ref: await live.ref(t.id, "User") });
await live.call("computer", { tabId: t.id, action: "type", text: "alice\thunter2-fake" });
await live.call("record_profile", { action: "save", tabId: t.id, name: "Login" });
check("Claude's text that goes on into a password field isn't kept", await browser.eval(t.context, "pw.value") === "hunter2-fake" && !/hunter2|alice/.test(JSON.stringify(await profileOf("Login"))), show((await profileOf("Login"))?.steps));
// Claude's own: the answer it chose with handle_dialog.
await live.call("navigate", { tabId: t.id, url: `${live.origin}/ask` });
await live.call("handle_dialog", { tabId: t.id, accept: true });
await live.call("computer", { tabId: t.id, action: "left_click", ref: await live.ref(t.id, "Delete") });
await live.call("record_profile", { action: "save", tabId: t.id, name: "Claude deletes" });
p = await live.call("record_profile", { action: "play", tabId: t.id, name: "Claude deletes" });
check("an answer Claude chose is kept in what it saves", !p.error && await browser.eval(t.context, "document.title") === "deleted", p.text);
await live.call("navigate", { tabId: t.id, url: `${live.origin}/one` });
await live.call("computer", { tabId: t.id, action: "left_click", ref: await live.ref(t.id, "Two") });
await live.call("navigate", { tabId: t.id, url: "back" });
await live.call("computer", { tabId: t.id, action: "left_click", ref: await live.ref(t.id, "Three") });
p = await live.call("record_profile", { action: "save", tabId: t.id, name: "Claude's back" });
check("going back is a step for Claude too, and what came before it stays", /\n1\. go to [^\n]*\/one\n2\. click link "Two"\n3\. go to [^\n]*\/one\n4\. click link "Three"$/.test(p.text), p.text);

await live.stop();
done();
process.exit();
