// What the recorder takes from the user besides clicks and typing (shortcuts,
// right-clicks, fields filled by an add-on, lists of several), and what it
// can't take: said, not left out without a word.
import { check, done, same, show, sleep } from "../lib/common.mjs";
import { KEY } from "../lib/firefox.mjs";
import { html, startLive, startRecorder, until } from "../lib/live.mjs";

const live = await startLive({
  pages: {
    "/start": html("Start", "<p>Start</p>"),
    "/comment": html("Comment", `<textarea id="ta" aria-label="Comment"></textarea><script>ta.onkeydown = (e) => { if (e.key === "Enter" && e.ctrlKey) { document.title = "sent " + ta.value; ta.value = ""; } };</script>`),
    "/delete": html("Delete", `<ul><li id="r1">Row one</li><li id="r2">Row two</li></ul><script>let picked; document.onclick = (e) => { picked = e.target; };
      document.onkeydown = (e) => { if (e.key === "Delete" && picked) { document.title = "deleted " + picked.id; picked.remove(); } };</script>`),
    "/pinpad": html("Pinpad", `<p id="out">PIN</p><script>let pin = ""; document.onkeydown = (e) => { if (/^\\d$/.test(e.key)) pin += e.key; document.title = pin.length + " digits"; };</script>`),
    "/several": html("Several", `<select id="m" multiple size="4" aria-label="Colours"><option>Red</option><option>Green</option><option>Blue</option></select><button id="ok" onclick="document.title = [...m.selectedOptions].map((o) => o.value).join('+')">OK</button>`),
    "/signin": html("Signin", `<form onsubmit="document.title = 'in as ' + u.value; return false"><input id="u" aria-label="User"><input id="p" type="password" aria-label="Password"><button id="go">Go</button></form>`),
    "/account/step2": html("Step2", `<div>${[1, 2, 3, 4, 5, 6].map((n) => `<input id="d${n}" maxlength="1" size="1" aria-label="Box ${n}">`).join("")}</div><button id="go">Continue</button><script>
      document.oninput = (e) => e.target.nextElementSibling?.focus();</script>`),
    "/city": html("City", `<input id="city" aria-label="City" autocomplete="off"><ul id="list" style="min-height:60px"></ul><button id="ok" onclick="document.title = city.value">OK</button><script>
      list.onmousedown = (e) => e.preventDefault();
      city.oninput = () => { list.innerHTML = city.value ? ["Bergen", "Berlin"].filter((c) => c.startsWith(city.value)).map((c) => '<li role="option" id="' + c + '">' + c + '</li>').join("") : ""; };
      list.onclick = (e) => { city.value = e.target.textContent; list.innerHTML = ""; };</script>`),
    "/mention": html("Mention", `<textarea id="ta" role="combobox" aria-expanded="true" aria-label="Text"></textarea><script>
      const all = ["@anna", "@anton", "@antje"]; let at = -1; ta.oninput = () => { at = -1; };
      ta.onkeydown = (e) => { if (e.key === "ArrowDown") { at++; e.preventDefault(); } if (e.key === "Enter") { e.preventDefault(); document.title = ta.value = all.filter((n) => ta.value && n.startsWith(ta.value))[at] ?? "none"; } };</script>`),
    "/note": html("Note", `<textarea id="ta" aria-label="Note"></textarea><button id="other" onclick="document.title = JSON.stringify(ta.value)">Other</button>`),
    "/rename": html("Rename", `<p id="row" style="padding:20px;background:#eee">Row one</p><div id="m" hidden><button id="ren" onclick="document.title = 'renamed'">Rename</button></div><script>row.oncontextmenu = (e) => { e.preventDefault(); m.hidden = false; };</script>`),
    "/board": html("Board", `<div id="card" style="position:absolute;left:20px;top:80px;width:60px;height:60px;background:orange">Card</div><div id="zone" style="position:absolute;left:300px;top:80px;width:120px;height:100px;background:#ddd">Zone</div><button id="ok">OK</button><script>
      card.onmousedown = (e) => e.preventDefault(); zone.onmouseup = () => { document.title = "dropped"; };</script>`),
    "/report": html("Report", `<a id="a" target="_blank" href="/start?new">Open</a>`),
    "/hover": html("Hover", `<style>#m ul { display: none } #m:hover ul { display: block }</style><div id="m">Menu<ul style="margin:0"><li><button id="i">Item</button></li></ul></div>`),
    "/closed": html("Closed", `<x-c></x-c><script>customElements.define("x-c", class extends HTMLElement { connectedCallback() { this.attachShadow({ mode: "closed" }).innerHTML = '<input style="width:200px;height:30px">'; } });</script>`),
  },
});
const { browser } = live;
const { user, record, play, page } = await startRecorder(live, "/start");
const on = (selector, options) => browser.clickOn(user, selector, options);
const type = (text, options) => browser.type(user, text, options);
const title = () => page("document.title");
const DELETE = "\uE017";
const said = () => `${show(r.steps)} / ${r.said} / ${p?.text} / `;
let r;
let p;

// ================================================================ keys
r = await record("Comment", "/comment", async () => {
  await on("#ta");
  await type("Looks good");
  await type(KEY.Enter, { held: [KEY.Control] });
});
p = await play("Comment");
check("a text sent with Ctrl+Enter: the text, then the keys", !p.error && r.profile?.steps.at(-1).key === "ctrl+Enter" && await title() === "sent Looks good", said() + await title());
r = await record("Delete", "/delete", async () => {
  await on("#r2");
  await type(DELETE);
});
p = await play("Delete");
check("Delete outside a text field", !p.error && await title() === "deleted r2", said() + await title());
r = await record("Pinpad", "/pinpad", async () => {
  await on("#out");
  await type("4829");
});
check("a PIN typed where there's no field isn't kept, and it's said", await title() === "4 digits" && r.steps.length === 1 && /You typed where there's no text field/.test(r.said), said());

// ================================================================ fields
r = await record("Several", "/several", async () => {
  const [red, , blue] = await page(`[...document.querySelectorAll("option")].map((o) => { const r = o.getBoundingClientRect(); return [Math.round(r.x + 5), Math.round(r.y + r.height / 2)]; })`);
  await browser.click(user, ...red);
  await browser.click(user, ...blue, { held: [KEY.Control] });
  await on("#ok");
});
p = await play("Several");
check("a list with several options chosen: all of them", !p.error && await title() === "Red+Blue", said() + await title());
p = await play("Several", { "Red, Blue": "Green" });
check("... and another value for it replaces them", !p.error && await title() === "Green", p.text + await title());
r = await record("Signin", "/signin", async () => {
  await on("#u");
  await page(`(u.value = "alice", p.value = "pw-fake", 1)`); // (as a password manager does)
  await on("#go");
});
p = await play("Signin");
check("a sign-in filled in by something else: the name, and the password as the user's own", same(r.steps, [["left_click", "User"], ["fill", "User", "alice"], ["fill", "Password", "*"], ["left_click", "Go"]]) && !JSON.stringify(r.profile).includes("pw-fake") && p.error && /needs the user's own input/.test(p.text), said());
r = await record("Boxes", "/account/step2", async () => {
  await on("#d1");
  await type("482913");
  await on("#go");
});
check("a code in one-digit boxes isn't kept", r.steps.filter((s) => s.at(-1) === "*").length === 6 && !r.profile.steps.some((s) => "value" in s), said());
r = await record("City", "/city", async () => {
  await on("#city");
  await type("Be");
  await until(() => page("Boolean(document.getElementById('Berlin'))"));
  await on("#Berlin");
  await on("#ok");
});
p = await play("City");
check("a suggestion picked with the mouse: the text typed comes first", !p.error && same(r.steps[1], ["fill", "City", "Be"]) && await title() === "Berlin", said() + await title());
r = await record("Mention", "/mention", async () => {
  await on("#ta");
  await type(`@an${KEY.Down}${KEY.Down}${KEY.Enter}`);
  await sleep(400);
});
p = await play("Mention");
check("... with the arrow keys, in a text area", !p.error && r.steps[1]?.[0] === "fill" && await title() === "@anton", said() + await title());
r = await record("Note", "/note", async () => {
  await on("#ta");
  await type(`one${KEY.Enter}two`);
  await sleep(400);
  await page("(ta.setSelectionRange(2, 5), 1)");
  await type(KEY.Enter);
  await sleep(400);
  await on("#other");
});
p = await play("Note");
check("Enter over selected lines: the text as it is after", !p.error && await title() === '"on\\nwo"', said() + await title());

// ================================================================ the mouse
r = await record("Rename", "/rename", async () => {
  await on("#row", { button: 2 });
  await until(() => page("!m.hidden"));
  await on("#ren");
});
p = await play("Rename");
check("a right-click for the page's own menu", !p.error && r.steps[0]?.[0] === "right_click" && await title() === "renamed", said() + await title());
r = await record("Board", "/board", async () => {
  await browser.drag(user, [50, 110], [350, 130]);
  await on("#ok");
});
check("a drag isn't recorded, and it's said", await title() === "dropped" && /drags aren't recorded/.test(r.said), said());
r = await record("Hover", "/hover", async () => {
  await on("#m");
  await on("#i");
});
check("a menu that's shown by styles while the mouse is over it: playing can't, and it's said", /only shows while the mouse is over it/.test(r.said), said());
r = await record("Closed", "/closed", async () => {
  await on("x-c");
  await type("Ann");
});
check("a field add-ons can't read: it's said", /add-ons can't read/.test(r.said) && !r.steps.some((s) => s[0] === "key"), said());
r = await record("Plain", "/note", async () => {
  await on("#ta");
  await type("hi");
  await on("#other");
});
check("(a recording that holds everything says nothing)", r.said === "Saved.", r.said);
r = await record("Report", "/report", async () => {
  await on("#a");
  await sleep(500);
});
check("a link that opens a new tab: what's done there isn't recorded, and it's said", /what's done in other tabs isn't recorded/.test(r.said), said());

// What Claude dragged, in what it saves.
const t = await live.tab("/board");
await live.call("computer", { tabId: t.id, action: "left_click", ref: await live.ref(t.id, "OK") });
await live.call("computer", { tabId: t.id, action: "left_click_drag", start_coordinate: [50, 110], coordinate: [350, 130] });
r = await live.call("record_profile", { action: "save", tabId: t.id, name: "Claude's board" });
check("Claude's own drag: said when it saves", /It's incomplete: You dragged something once, which profiles don't keep/.test(r.text), r.text);

await live.stop();
done();
process.exit();
