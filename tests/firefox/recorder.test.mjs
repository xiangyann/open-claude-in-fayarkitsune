// The recorder and the player in a real Firefox, on the pages that are hard
// for them: web components, frames, text editors, drawn checkboxes, slow
// servers, quick clicks, fields the page empties, and "show password".
import { check, done, same, show, sleep } from "../lib/common.mjs";
import { KEY } from "../lib/firefox.mjs";
import { html, startLive, startRecorder, until } from "../lib/live.mjs";

const live = await startLive({
  pages: {
    "/list": html("List", `<input id="item" aria-label="Item"><ul id="all"></ul><button id="plus" onclick="n.textContent = Number(n.textContent) + 1">+</button><b id="n">0</b>
      <script>item.onkeydown = (e) => { if (e.key === "Enter") { all.innerHTML += "<li>" + item.value + "</li>"; item.value = ""; } };</script>`),
    "/editor": html("Editor", `<div id="ed" contenteditable="true" aria-label="Message" style="border:1px solid;min-height:40px"></div><button id="send" onclick="out.textContent = ed.innerText">Send</button><p id="out"></p>`),
    "/drawn": (url) => html("Drawn", `<style>#agree { display: none } #box { display: inline-block; width: 20px; height: 20px; border: 1px solid } #agree:checked + #box { background: green }</style>
      <label id="label"><input type="checkbox" id="agree" ${url.search ? "checked" : ""}><span id="box"></span> Agree</label><button id="ok" onclick="this.textContent = 'Sent ' + agree.checked">Send</button>`),
    "/part": html("Part", `<p><button onclick="document.title = 'wrong'">Add</button></p><x-cart></x-cart><script>
      customElements.define("x-row", class extends HTMLElement { connectedCallback() { this.attachShadow({ mode: "open" }).innerHTML = "<p><button>Add</button></p>"; this.shadowRoot.querySelector("button").onclick = (e) => { e.target.dataset.hit = "yes"; document.title = "added " + this.id; }; } });
      customElements.define("x-cart", class extends HTMLElement { connectedCallback() { this.attachShadow({ mode: "open" }).innerHTML = '<x-row id="a"></x-row><x-row id="b"></x-row>'; } });</script>`),
    "/framed": html("Framed", `<iframe src="/inner" width="300" height="80"></iframe><p><button id="next">Next</button></p>`),
    "/inner": html("Inner", `<button id="in" onclick="this.textContent = 'Pressed'">In the frame</button>`),
    "/secret": html("Secret", `<form action="/after"><input id="user_password" name="user_password" type="password" aria-label="Secret"><button type="button" id="eye" onclick="user_password.type = 'text'">Show</button>
      <input id="odd" aria-label="Odd" type="password"><button type="button" id="eye2" onclick="odd.type = 'text'">Show it</button><button id="go">Go on</button></form>`),
    "/rows": (url) => html("Rows", `<button id="top" onclick="0">Top</button>` + Array.from({ length: Number(url.searchParams.get("n")) }, (_, i) => `<div class="r${url.searchParams.get("n")}"><button onclick="document.title = 'deleted ${i + 1}'">Delete</button></div>`).join("")),
    "/slow": html("Slow", `<form action="/order"><button id="buy">Buy</button></form>`),
    "/order": (url, req, res) => { setTimeout(() => { res.writeHead(302, { location: "/orders/1234" }); res.end(); }, 3200); },
    "/orders/1234": html("Order", `<button id="track" onclick="history.pushState(0, '', '/orders/1234/track')">Track</button>`),
    "/typed": html("Typed", `<p>Typed</p>`),
    "/after": html("After", "<p>After</p>"),
    "/worker/": html("Worker", `<a id="on" href="/worker/link">On</a>`),
    "/worker/sw.js": (url, req, res) => { res.writeHead(200, { "content-type": "text/javascript" }); res.end(`onactivate = (e) => e.waitUntil(clients.claim());
      onfetch = (e) => e.respondWith(new Response("<title>Offline</title><p>From the worker", { headers: { "content-type": "text/html" } }));`); },
  },
});
const { browser } = live;
const { user, userId, popup, record, play, page, info, startAt } = await startRecorder(live, "/after");
const badge = () => live.ext(`chrome.action.getBadgeText({ tabId: ${userId} })`);

// ================================================================ a field the page empties, quick clicks
let r = await record("Twice", "/list", async () => {
  await browser.clickOn(user, "#item");
  for (let i = 0; i < 2; i++) await browser.type(user, `milk${KEY.Enter}`);
  await browser.clickOn(user, "#plus", { count: 4 });
});
check("the same text typed twice is recorded twice; four quick clicks as four", same(r.steps, [["left_click", "Item"], ["fill", "Item", "milk"], ["key", "Item"], ["fill", "Item", "milk"], ["key", "Item"], ...Array(4).fill(["left_click", "+"])]), show(r.steps));
let p = await play("Twice");
check("... and played so", !p.error && await page(`all.innerText.trim() + " " + n.textContent`) === "milk\nmilk 4", `${p.text} / ${await page(`all.innerText + " " + n.textContent`)}`);
r = await record("Pair", "/list", () => browser.clickOn(user, "#plus", { count: 2 }));
check("two quick clicks are one double-click", same(r.steps, [["double_click", "+"]]), show(r.steps));

// ================================================================ a text editor
r = await record("Write", "/editor", async () => {
  await browser.clickOn(user, "#ed");
  await browser.type(user, "Hello there");
  await browser.clickOn(user, "#send");
});
check("text typed in an editor is recorded, by the editor's name", same(r.steps, [["left_click", "Message"], ["fill", "Message", "Hello there"], ["left_click", "Send"]]) && !r.profile.steps.some((s) => s.target?.text), show(r.profile?.steps));
p = await play("Write");
check("... and played", !p.error && await page("out.textContent") === "Hello there", `${p.text} / ${await page("out.textContent")}`);

// ================================================================ a checkbox hidden behind a drawn one
r = await record("Agree", "/drawn", async () => {
  await browser.clickOn(user, "#box");
  await browser.clickOn(user, "#ok");
});
check("a drawn checkbox: its value, not the click that changed it", same(r.steps, [["fill", "Agree", "true"], ["left_click", "Send"]]), show(r.steps));
for (const at of ["/drawn", "/drawn?on"]) {
  await startAt("Agree", at);
  p = await play("Agree");
  check(`... and played, ${at.endsWith("on") ? "also with it on already" : "with it off"}: it's on`, !p.error && await page("ok.textContent") === "Sent true", `${p.text} / ${await page("ok.textContent")}`);
}

// ================================================================ web components
const inRow = (id) => `document.querySelector("x-cart").shadowRoot.getElementById("${id}").shadowRoot.querySelector("button")`;
r = await record("Add", "/part", async () => {
  const at = await page(`(() => { const r = ${inRow("b")}.getBoundingClientRect(); return [r.x + r.width / 2, r.y + r.height / 2]; })()`);
  await browser.click(user, ...at);
});
p = await play("Add");
check("a button in a web component's shadow root, in another's, is found again: that one", !p.error && await page("document.title") === "added b", `${p.text} / ${await page("document.title")} / ${show(r.profile?.steps)}`);
await live.ext(`chrome.storage.local.get("profiles").then(({ profiles }) => { const t = profiles.find((p) => p.name === "Add").steps[1].target; t.css = "x-gone >>> button"; return chrome.storage.local.set({ profiles }); }).then(() => 1)`);
p = await play("Add");
check("... by its name too, not the page's own button of that name", !p.error && await page("document.title") === "added b", `${p.text} / ${await page("document.title")}`);

// ================================================================ fewer of the same button
r = await record("Delete third", "/rows?n=3", async () => {
  await browser.clickOn(user, ".r3:nth-of-type(3) button");
});
await startAt("Delete third", "/rows?n=2");
p = await play("Delete third");
check("the third of the same buttons, with only two there: stops, clicks none", p.error && /at step 2 of 2: no button "Delete" on the page/.test(p.text) && await page("document.title") === "Rows", `${p.text} / ${await page("document.title")}`);

// ================================================================ frames
r = await record("Outside", "/list", () => browser.clickOn(user, "#plus"));
check("a page without frames: nothing said about them", r.said === "Saved.", r.said);
r = await record("In a frame", "/framed", async () => {
  await browser.clickOn(await browser.frameIn(user), "#in");
  await until(async () => /frames isn't recorded/.test(await info()));
  check("a click in a frame: the popup says it isn't recorded", /^Recording this tab: 1 step so far\. This page has a frame .* what's done inside frames isn't recorded\.$/.test(await info()), await info());
  await browser.clickOn(user, "#next");
});
check("... and again when it's saved", same(r.steps, [["left_click", "Next"]]) && /^Saved\. This page has a frame/.test(r.said), `${show(r.steps)} / ${r.said}`);

// ================================================================ passwords shown as text
r = await record("Secret", "/secret", async () => {
  await browser.clickOn(user, "#eye");
  await browser.clickOn(user, "#user_password");
  await browser.type(user, "hunter2-not-real");
  await browser.clickOn(user, "#eye2");
  await browser.clickOn(user, "#odd");
  await browser.type(user, "hunter3-not-real");
  await browser.clickOn(user, "#eye");
});
check("a password shown as text isn't kept, whatever the field is called", !/hunter/.test(JSON.stringify(r.profile)) && r.steps.filter((s) => s[2] === "*").length === 2, show(r.steps));

// ================================================================ slow servers, addresses an app gives itself, REC
r = await record("Buy", "/slow", async () => {
  await browser.clickOn(user, "#buy");
  await until(async () => await page("document.title") === "Order", 8000);
  check("REC stays on over a page load", await until(async () => await badge() === "REC"), await badge());
  await sleep(2700); // (not right after the last step)
  await browser.clickOn(user, "#track");
  await sleep(200);
  await browser.go(user, `${live.origin}/typed`);
});
check("a form that takes long and an app's own address aren't pages the user opened; one from the address bar is", same(r.steps, [["left_click", "Buy"], ["left_click", "Track"], ["navigate", "/typed"]]), show(r.steps));
check("... REC goes with the recording", await until(async () => await badge() === ""), await badge());

// A site whose service worker answers for the server.
r = await record("Worker", "/worker/", async () => {
  await page(`navigator.serviceWorker.register("/worker/sw.js").then(() => new Promise((r) => { if (navigator.serviceWorker.controller) r(1); else navigator.serviceWorker.oncontrollerchange = () => r(1); }))`);
  await browser.clickOn(user, "#on");
  await until(async () => await page("document.title") === "Offline");
  await browser.go(user, `${live.origin}/worker/typed`);
});
check("a site with a service worker: the same", await page("document.title") === "Offline" && same(r.steps, [["left_click", "On"], ["navigate", "/worker/typed"]]), show(r.steps));

// ================================================================ the popup's list
check("the list isn't made anew while nothing in it changes", await browser.eval(popup.context, `(async () => { const b = document.querySelector("#list .primary"); b.focus(); await new Promise((r) => setTimeout(r, 1800)); return b.isConnected && document.activeElement === b; })()`));

await live.stop();
done();
process.exit();
