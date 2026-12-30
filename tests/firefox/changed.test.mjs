// Playing a profile on a page that isn't as it was: other rows in a list,
// slower to answer, asking something else, a switch that's on already, a
// field that holds something. It does the same as the user did, or stops.
import { check, done, same, show } from "../lib/common.mjs";
import { html, startLive, startRecorder, until } from "../lib/live.mjs";

let rows = ["Alpha", "Beta", "Gamma"];
let question = "Delete this draft?";
let mails = "false";
let held = "";
let busy = "";
const says = (what) => `onclick="document.title = '${what}'"`;
const live = await startLive({
  prompts: true,
  pages: {
    "/start": html("Start", "<p>Start</p>"),
    "/rows": () => html("Rows", `<table>${rows.map((r) => `<tr><td>${r}</td><td><button ${says(`edit ${r}`)}>Edit</button><button class="${r}" ${says(`deleted ${r}`)}>Delete</button></td></tr>`).join("")}</table>`),
    "/icons": () => html("Icons", rows.map((r) => `<div>${r} <button ${says(`edit ${r}`)}><svg width="16" height="16"></svg></button><button class="${r}" ${says(`deleted ${r}`)}><svg width="16" height="16"></svg></button></div>`).join("")),
    "/search": html("Search", `<input id="q" aria-label="Search"><div id="list"></div><script>
      const draw = (names) => { list.innerHTML = names.map((n) => '<p>' + n + ' <button onclick="document.title = \\'edit ' + n + '\\'">Edit</button></p>').join(""); };
      const all = ["Alice", "Bob", "Carol"]; let timer; draw(all);
      q.oninput = () => { clearTimeout(timer); timer = setTimeout(() => draw(all.filter((n) => n.startsWith(q.value))), 600); };</script>`),
    "/wizard": html("Wizard", `<h1 id="h">Step 1</h1><button id="next">Next</button><script>
      let step = 1; const from = []; next.onclick = () => { const now = step; from.push(now); setTimeout(() => { step = now + 1; h.textContent = "Step " + step; document.title = "from " + from.join(); }, 700); };</script>`),
    "/page1": html("Page1", `<button id="next" onclick="fetch('/slow').then(() => { location.href = '/page2'; })">Next</button>`),
    "/slow": async () => { await new Promise((resolve) => setTimeout(resolve, 900)); return html("Slow", ""); },
    "/page2": html("Page2", `<button id="next" ${says("done")}>Next</button>`),
    "/draft": () => html("Draft", `<button id="del" onclick="document.title = confirm('${question}') ? 'deleted' : 'kept'">Delete</button>`),
    "/leave": html("Leave", `<a id="go" href="/asks">Go</a>`),
    "/asks": html("Asks", `<button id="ok" onclick="document.title += ', done'">OK</button><script>setTimeout(() => { document.title = confirm("Keep draft 12?") ? "kept" : "dropped"; }, 600);</script>`),
    "/switch": () => html("Switch", `<button id="t" role="switch" aria-checked="${mails}" aria-label="Mails" onclick="this.ariaChecked = this.ariaChecked !== 'true'">o</button>`),
    "/name": () => html("Name", `<input id="n" aria-label="Name" value="${held}"><button id="ok" onclick="document.title = n.value">OK</button>`),
    "/day": () => html("Day", `<div style="height:260px;overflow:auto"><div id="day" role="grid" aria-label="Day" style="position:relative;width:300px;height:960px;background:#eee" onclick="document.title = 'at ' + Math.floor(event.offsetY / 40) + 'h'">${busy}</div></div>`),
    "/canvas": html("Canvas", `<canvas id="c" width="400" height="300" style="background:#eee" onclick="document.title = event.offsetX + ',' + event.offsetY"></canvas>`),
    "/menu": html("Menu", `<div id="m" style="width:200px"><span id="open">Tools</span></div><script>
      m.onmouseenter = () => { if (!m.querySelector("button")) m.insertAdjacentHTML("beforeend", '<p><button id="item" onclick="document.title = \\'item\\'">Item</button></p>'); };
      m.onmouseleave = () => m.querySelector("p")?.remove();</script>`),
    "/more": html("More", `<div id="box" style="height:120px;overflow:auto;border:1px solid"><div id="list" style="height:900px">List</div></div><script>
      box.onscroll = () => { if (box.scrollTop > 400 && !document.getElementById("more")) setTimeout(() => { if (!document.getElementById("more")) list.insertAdjacentHTML("afterend", '<button id="more" onclick="document.title = \\'more\\'">More</button>'); }, 200); };</script>`),
  },
});
const { browser } = live;
const { user, record, play, page } = await startRecorder(live, "/start");
const on = (selector, options) => browser.clickOn(user, selector, options);
const title = () => page("document.title");
const becomes = (wanted) => until(async () => await title() === wanted);
const at = async (selector, x, y) => {
  const [left, top] = await page(`(() => { const r = document.querySelector("${selector}").getBoundingClientRect(); return [r.x, r.y]; })()`);
  await browser.click(user, Math.round(left + x), Math.round(top + y));
};
let r;
let p;

// ================================================================ another list
for (const [name, path, what] of [["Rows", "/rows", "button"], ["Icons", "/icons", "icon"]]) {
  rows = ["Alpha", "Beta", "Gamma"];
  r = await record(name, path, () => on("button.Beta"));
  rows = ["New", "Alpha", "Beta", "Gamma"];
  p = await play(name);
  check(`${name}: the ${what} in the same row, wherever it is now`, !p.error && await title() === "deleted Beta", `${p.text} / ${await title()} / ${show(r.profile?.steps.at(-1).target)}`);
  rows = ["New", "Alpha", "Gamma"];
  p = await play(name);
  check(`${name}: ... without that row it stops, and presses nothing`, p.error && /at step 2 of 2: no button .*in the row "Beta/.test(p.text) && await title() === name, `${p.text} / ${await title()}`);
}

// ================================================================ a page that takes its time
r = await record("Search", "/search", async () => {
  await on("#q");
  await browser.type(user, "Bob");
  await until(() => page("document.querySelectorAll('button').length === 1"));
  await on("button");
});
p = await play("Search");
check("a list that's still to be filtered: waits for it", !p.error && await title() === "edit Bob", `${p.text} / ${await title()} / ${show(r.steps)}`);
await record("Wizard", "/wizard", async () => {
  for (const seen of ["from 1", "from 1,2", "from 1,2,3"]) {
    await on("#next");
    await becomes(seen);
  }
});
p = await play("Wizard");
check("the same button on each step of a wizard: each is waited for", !p.error && await becomes("from 1,2,3"), `${p.text} / ${await title()}`);
await record("Pages", "/page1", async () => {
  await on("#next");
  await becomes("Page2");
  await on("#next");
});
p = await play("Pages");
check("... and on the next page, though the old one is still there", !p.error && await title() === "done", `${p.text} / ${await title()}`);

// ================================================================ the page's questions
const clickOk = async (selector) => {
  const clicked = on(selector);
  await browser.answer(user, true);
  await clicked;
};
await record("Draft", "/draft", () => clickOk("#del"));
question = "Delete your account and everything in it?";
p = await play("Draft");
check("another question than the one the user said OK to gets Cancel, and stops it", p.error && /the page asked "Delete your account and everything in it\?", which the profile has no answer for, and got Cancel/.test(p.text) && await title() === "kept", `${p.text} / ${await title()}`);
question = "Delete this  draft?";
p = await play("Draft");
check("... the same one, its spaces aside, gets OK", !p.error && await title() === "deleted", `${p.text} / ${await title()}`);
r = await record("Leave", "/leave", async () => {
  await on("#go");
  await browser.answer(user, true);
  await becomes("kept");
  await on("#ok");
});
p = await play("Leave");
check("a question of the page a click leads to: answered there, before going on", !p.error && await title() === "kept, done", `${p.text} / ${await title()} / ${show(r.profile?.steps.map((s) => s.answers))}`);

// ================================================================ a switch, a field
await record("Switch", "/switch", () => on("#t"));
p = await play("Switch");
check("a switch is turned on", !p.error && await page("t.ariaChecked") === "true", p.text);
mails = "true";
p = await play("Switch");
check("... and left on if it's on already", !p.error && await page("t.ariaChecked") === "true", p.text);

// ================================================================ where in it
r = await record("Day", "/day", async () => {
  await page("(day.parentElement.scrollTop = 500, 1)");
  await at("#day", 100, 610);
});
check("(the user's own click)", await title() === "at 15h", await title());
p = await play("Day");
check("a click in a day of a calendar: at the same hour, scrolled there", !p.error && await title() === "at 15h", `${p.text} / ${await title()} / ${show(r.profile?.steps.at(-1).spot)}`);
busy = `<div style="position:absolute;top:580px;height:80px;width:300px;background:#8cf" role="button" tabindex="0">Lunch</div>`;
p = await play("Day");
check("... something else is there now: stops, without a click", p.error && /where it was clicked, there's .* now/.test(p.text) && await title() === "Day", `${p.text} / ${await title()}`);
await record("Canvas", "/canvas", () => at("#c", 30, 40));
const drawn = await title();
p = await play("Canvas");
check("a click on a canvas: at the same place", !p.error && await title() === drawn, `${p.text} / ${await title()}, not ${drawn}`);

// ================================================================ what only shows after something
await record("Menu", "/menu", async () => {
  await on("#open");
  await browser.click(user, 500, 400);
  await on("#open", { count: 0 }); // (only pointed at)
  await until(() => page("Boolean(document.getElementById('item'))"));
  await on("#item");
});
p = await play("Menu");
check("a menu a script opens under the mouse: it's pointed at again", !p.error && await title() === "item", `${p.text} / ${await title()}`);
r = await record("More", "/more", async () => {
  await page("(box.scrollTop = 800, 1)");
  await until(() => page("Boolean(document.getElementById('more'))"));
  await page("(box.scrollTop = 1000, 1)");
  await on("#more");
});
p = await play("More");
check("what a list adds as it's scrolled: it's scrolled again", !p.error && await title() === "more", `${p.text} / ${await title()} / ${show(r.profile?.steps.at(-1).scroll)}`);

// ================================================================ what Claude typed
// (Last: Claude's window is in front from here on.)
const t = await live.tab("/name");
await live.call("computer", { tabId: t.id, action: "left_click", ref: await live.ref(t.id, "Name") });
await live.call("computer", { tabId: t.id, action: "type", text: "Oslo" });
await live.call("computer", { tabId: t.id, action: "left_click", ref: await live.ref(t.id, "OK") });
await live.call("record_profile", { action: "save", tabId: t.id, name: "Claude's" });
held = "Bergen";
p = await live.call("record_profile", { action: "play", tabId: t.id, name: "Claude's" });
check("what Claude typed into an empty field replaces what's in it now", !p.error && await browser.eval(t.context, "document.title") === "Oslo", `${p.text} / ${await browser.eval(t.context, "document.title")}`);

await live.stop();
done();
process.exit();
