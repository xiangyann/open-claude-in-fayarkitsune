// Profiles in a real Firefox: the popup's sharing, recording what the user
// really clicks and types, playing it back, export and import; and Claude's
// record_profile.
import fs from "node:fs";
import path from "node:path";
import { check, done, same, show, sleep } from "../lib/common.mjs";
import { KEY } from "../lib/firefox.mjs";
import { html, startLive, until } from "../lib/live.mjs";

const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
const NAME = `<label>Name <input name="name" id="name"></label>`;
const CITY = `<label>City <input name="city" id="city"></label>`;
const MORE = `<label><input type="checkbox" id="news" name="news"> News</label> <label>Size <select id="size" name="size"><option>S</option><option>M</option><option>L</option></select></label>`;
const live = await startLive({
  userScripts: true,
  pages: {
    // ?wrap: the same fields in other places, so only their names lead to them.
    "/form": (url) => html("Form", `<form action="/done">${url.searchParams.has("wrap") ? `<section><div><p>x</p><div>${CITY}</div></div><div>${MORE}</div><div>${NAME}</div></section><div><span></span><button>Send</button></div>` : `${NAME}${CITY}${MORE}<button>Send</button>`}</form>`),
    "/login": html("Login", `<form action="/done"><label>User <input name="name" id="user"></label><label>Password <input name="pw" id="pw" type="password"></label><button>Sign in</button></form>`),
    "/done": (url) => html("Done", `<h1 id="thanks">Thanks ${esc(url.searchParams.get("name"))} from ${esc(url.searchParams.get("city"))}, ${esc(url.searchParams.get("news") || "no")} news, size ${esc(url.searchParams.get("size"))}</h1>`),
    "/slow": html("Slow", `<p id="count">0</p>${Array.from({ length: 6 }, (_, i) => `<button onclick="document.getElementById('count').textContent=${i + 1}">Step ${i + 1}</button>`).join("")}`),
    "/other": html("Other", "<p>Other</p>"),
  },
});
const { browser } = live;
const thanks = (context) => browser.eval(context, `document.getElementById("thanks")?.textContent ?? null`).catch(() => null);
const stored = () => live.ext(`chrome.storage.local.get("profiles").then((s) => s.profiles || [])`);

// ================================================================ sharing in the popup
const user = await browser.open(`${live.origin}/form?user`);
const userId = await live.idOf("/form?user");
let popup = await live.popup(userId);
check("popup: connected, with the version", await until(async () => /^Connected to Claude \(add-on 2\./.test(await popup.text("#status"))), await popup.text("#status"));
check("popup: a tab that isn't shared: offers to share it, Record is off", await popup.shows("#share") && !await popup.shows("#shared") && await browser.eval(popup.context, `document.getElementById("start").disabled && /Share this tab/.test(document.getElementById("start").title)`));
await popup.press("#share-tab");
check("popup: shared: says so, offers to stop, Record is on", await until(async () => await popup.shows("#shared") && !await popup.shows("#share") && !await browser.eval(popup.context, `document.getElementById("start").disabled`)) && !(await live.call("get_page_text", { tabId: userId })).error);
await popup.press("#unshare-tab");
check("popup: Stop sharing: Claude can't use it anymore", await until(() => popup.shows("#share")) && (await live.call("get_page_text", { tabId: userId })).error);
await popup.press("#share-tab");
await until(() => popup.shows("#shared"));

// ================================================================ recording the user
await popup.press("#start");
check("popup: recording, from this page on", await until(async () => (await popup.text("#record-info")) === "Recording this tab: 1 step so far."), await popup.text("#record-info"));
const badge = () => live.ext(`chrome.action.getBadgeText({ tabId: ${userId} })`);
check("... with REC on the toolbar button", await badge() === "REC");
// What only a script does isn't the user's.
await browser.eval(user, `(document.getElementById("city").click(), document.getElementById("city").dispatchEvent(new Event("change", { bubbles: true })), 1)`);
await browser.clickOn(user, "#name");
await browser.type(user, "Zoë");
await browser.clickOn(user, "#city");
await browser.type(user, "Oslo");
await browser.clickOn(user, "#news");
await browser.eval(user, `(document.getElementById("size").focus(), 1)`);
await browser.type(user, "L"); // picks L in the list
await sleep(1200); // (lists take keys typed in a row together)
await browser.clickOn(user, "button");
await until(() => thanks(user));
check("the user's form was sent as usual", await thanks(user) === "Thanks Zoë from Oslo, on news, size L", await thanks(user));
// Claude's name for the profile is needed.
await popup.press("#save");
check("popup: saving without a name asks for one", await until(async () => (await popup.text("#record-message")) === "Give the profile a name."));
await browser.eval(popup.context, `(document.getElementById("name").value = "Send the form", document.getElementById("description").value = "Fills it in", 1)`);
await popup.press("#save");
await until(async () => (await stored()).length === 1);
let [profile] = await stored();
const steps = profile?.steps.map((s) => [s.action, s.target?.name || s.url?.replace(/^.*\//, "/"), s.value ?? s.key].filter((x) => x !== undefined));
check("the steps: what the user did, a field once with what it ended up holding", same(steps, [
  ["navigate", "/form?user"], ["left_click", "Name"], ["fill", "Name", "Zoë"], ["left_click", "City"], ["fill", "City", "Oslo"], ["fill", "News", "true"], ["fill", "Size", "L"], ["left_click", "Send"],
]), show(steps));
check("saved: by the user, with its description; REC is gone", profile.by === "user" && profile.description === "Fills it in" && await until(async () => await badge() === ""));

// ---------- played by the user ----------
await popup.press("#list .primary");
check("Play here: the form is filled in and sent again", await until(async () => (await popup.text("#last-play")) === `Played "Send the form": all 8 steps.`, 20000) && await thanks(user) === "Thanks Zoë from Oslo, on news, size L", `${await popup.text("#last-play")} / ${await thanks(user)}`);

// ---------- played by Claude, with other values, on a page that changed ----------
let r = await live.call("record_profile", { action: "list" });
check("record_profile list: what it fills in and who recorded it", /"Send the form" \(recorded by the user, 8 steps, starts at 127\.0\.0\.1:\d+; values it fills in: "Zoë" \(Name\), "Oslo" \(City\), "true" \(News\), "L" \(Size\)\): Fills it in/.test(r.text), r.text);
r = await live.call("record_profile", { action: "play", tabId: userId, name: "send THE form ", values: { Zoë: "Bea", L: "M" } });
check("record_profile play: with other values", /^Played "Send the form": all 8 steps\./.test(r.text) && await thanks(user) === "Thanks Bea from Oslo, on news, size M", `${r.text} / ${await thanks(user)}`);
await live.ext(`chrome.storage.local.get("profiles").then(({ profiles }) => { profiles[0].steps[0].url = "${live.origin}/form?wrap"; return chrome.storage.local.set({ profiles }); }).then(() => 1)`);
r = await live.call("record_profile", { action: "play", tabId: userId, name: "Send the form" });
check("the page moved its fields: found by name", /^Played/.test(r.text) && await thanks(user) === "Thanks Zoë from Oslo, on news, size L", `${r.text} / ${await thanks(user)}`);

// ================================================================ passwords, Enter, unsharing while it records
await browser.go(user, `${live.origin}/login`);
await until(async () => !await browser.eval(popup.context, `document.getElementById("start").disabled`));
await popup.press("#start");
await until(() => popup.shows("#record-on"));
await browser.clickOn(user, "#user");
await browser.type(user, "zoe");
await until(async () => /: 2 steps/.test(await popup.text("#record-info")));
await popup.press("#unshare-tab");
check("unshared while it records: paused, said so", await until(async () => /^Paused: the tab isn't shared/.test(await popup.text("#record-info"))), await popup.text("#record-info"));
await browser.clickOn(user, "button");
await until(() => thanks(user));
await browser.go(user, `${live.origin}/login`);
await sleep(500); // (Firefox tells of the page a moment later)
await popup.press("#share-tab");
await until(async () => /^Recording this tab/.test(await popup.text("#record-info")));
await browser.clickOn(user, "#pw");
await browser.type(user, "hunter2-not-real");
await browser.type(user, KEY.Enter);
await until(() => thanks(user));
await sleep(300);
await browser.eval(popup.context, `(document.getElementById("name").value = "Sign in", 1)`);
await popup.press("#save");
await until(async () => (await stored()).length === 2);
profile = (await stored()).find((p) => p.name === "Sign in");
check("a password isn't kept, only that there was one", !JSON.stringify(profile).includes("hunter2") && profile.steps.some((s) => s.action === "fill" && s.target.name === "Password" && s.sensitive === true && !("value" in s)), show(profile?.steps));
check("nothing is recorded while it isn't shared", !profile.steps.some((s) => s.target?.name === "Sign in"), show(profile?.steps.map((s) => [s.action, s.target?.name])));
check("Enter is, with the field it was pressed in", same([profile.steps.at(-1).action, profile.steps.at(-1).key, profile.steps.at(-1).target?.name], ["key", "Enter", "Password"]), show(profile.steps.at(-1)));
check("... and not the click Firefox makes of it on the form's button", profile.steps.filter((s) => s.action === "fill").length === 1 && profile.steps.length === 5, show(profile.steps.map((s) => [s.action, s.target?.name])));
r = await live.call("record_profile", { action: "play", tabId: userId, name: "Sign in" });
check("played by Claude: stops at the password, for the user", r.error && /needs the user's own input/.test(r.text) && /request_user_action/.test(r.text), r.text);

// ================================================================ stopping, one gone, one that doesn't fit
const make = (name, steps) => ({ name, by: "user", steps });
const button = (n) => ({ action: "left_click", target: { role: "button", name: `Step ${n}`, tag: "button", css: "nothing" } });
// Import is on the settings page (the popup closes when a file dialog opens).
await live.ext(`chrome.tabs.create({ url: chrome.runtime.getURL("options.html#profiles"), active: false }).then(() => 1)`);
const options = await browser.tabAt("options.html");
await until(() => browser.eval(options, `document.readyState === "complete"`));
// (As choosing a file in Import's dialog does.)
const imported = () => browser.eval(options, `document.getElementById("imported").textContent`);
const importFile = (text) => browser.eval(options, `(() => { const data = new DataTransfer(); data.items.add(new File([${JSON.stringify(text)}], "profiles.json")); const input = document.getElementById("file"); input.files = data.files; input.dispatchEvent(new Event("change")); return 1; })()`);
await importFile(JSON.stringify({ profiles: [
  make("Long", [{ action: "navigate", url: `${live.origin}/slow` }, button(1), button(2), button(9)]),
  make("Sign in", [{ action: "navigate", url: `${live.origin}/other` }]),
  { name: "Bad", steps: [{ action: "navigate", url: "javascript:alert(1)" }] },
] }));
check("Import: adds what's new, skips a name already taken and what isn't a profile", await until(async () => (await imported()) === "Imported 1 profile; 1 skipped (a name already taken)."), await imported());
await importFile("not json");
check("Import: a file that isn't one is refused", await until(async () => /isn't a profiles file/.test(await imported())), await imported());

r = await live.call("record_profile", { action: "play", tabId: userId, name: "Long" });
check("a step whose element isn't there: stops, says which and what's left", r.error && /^Stopped "Long" at step 4 of 4: no button "Step 9" on the page\. Steps 1 to 3 were done\./.test(r.text) && await browser.eval(user, `document.getElementById("count").textContent`) === "2", r.text);

const playLong = `(() => { const li = [...document.querySelectorAll("#list li")].find((e) => e.querySelector(".name").textContent === "Long"); li.querySelector(".primary").click(); return 1; })()`;
await browser.eval(popup.context, playLong);
await until(() => popup.shows("#playing"));
check("popup: says what's playing and how far it is", /^Playing "Long" here: step \d of 4\.$/.test(await popup.text("#playing-info")), await popup.text("#playing-info"));
await popup.press("#stop-playing");
check("Stop in the popup ends it", await until(async () => (await popup.text("#last-play")) === `Stopped "Long".`), await popup.text("#last-play"));
await browser.eval(popup.context, playLong);
await until(() => popup.shows("#playing"));
// (The glow shows the profile's name and a Stop button on the page itself.)
const stop = await until(async () => { const b = await browser.inShadow(user, "claude-mcp-glow", ".stop"); return b && (await browser.inShadow(user, "claude-mcp-glow", ".text")).text.startsWith('Playing "Long"') && b; });
await browser.click(user, stop.x, stop.y);
check("the Stop button on the page ends it too", await until(async () => (await popup.text("#last-play")) === `Stopped "Long".`), await popup.text("#last-play"));

// ================================================================ export, delete
await popup.press("#export-all");
const exported = await until(() => { const f = path.join(browser.downloads, "profiles.json"); return fs.existsSync(f) && fs.statSync(f).size > 0 && JSON.parse(fs.readFileSync(f, "utf8")); });
check("Export all: a file with every profile", same(exported?.profiles.map((p) => p.name), ["Send the form", "Sign in", "Long"]), show(exported));
const remove = `[...document.querySelectorAll("#list li")].at(-1).querySelector(".danger")`;
await browser.eval(popup.context, `(${remove}.click(), 1)`);
check("Delete asks once more", await browser.eval(popup.context, `${remove}.textContent`) === "Sure? Delete" && (await stored()).length === 3);
await browser.eval(popup.context, `(${remove}.click(), 1)`);
check("... then deletes it", await until(async () => (await stored()).length === 2) && !(await stored()).some((p) => p.name === "Long"));
await popup.press("#start");
await until(() => popup.shows("#record-on"));
await popup.press("#discard");
check("Discard: nothing is saved", await until(() => popup.shows("#record-idle")) && (await stored()).length === 2);

// ================================================================ Claude saves one
const mine = await live.tab("/form");
await live.call("form_input", { tabId: mine.id, ref: await live.ref(mine.id, "Name"), value: "Ann" });
await live.call("computer", { tabId: mine.id, action: "left_click", ref: await live.ref(mine.id, "City") });
await live.call("computer", { tabId: mine.id, action: "type", text: "Rome" });
await live.call("computer", { tabId: mine.id, action: "left_click", ref: await live.ref(mine.id, "Send button") });
await until(() => thanks(mine.context));
r = await live.call("record_profile", { action: "save", tabId: mine.id, name: "Claude's own", description: "Sends it" });
check("save: what Claude did since its last navigate", /^Saved the profile "Claude's own" \(5 steps\):\n1\. go to http:[^\n]*\/form\?tab=\d+\n2\. fill in textbox "Name"\n3\. click textbox "City"\n4\. type into textbox "City"\n5\. click button "Send"/.test(r.text), r.text);
r = await live.call("record_profile", { action: "play", tabId: mine.id, name: "Claude's own", values: { Ann: "Eva" } });
check("... and plays it", /^Played/.test(r.text) && /^Thanks Eva from Rome/.test(await thanks(mine.context)), `${r.text} / ${await thanks(mine.context)}`);
r = await live.call("record_profile", { action: "save", tabId: mine.id, name: "Sign in" });
check("Claude can't replace one the user recorded", r.error && /the user recorded is already called/.test(r.text), r.text);
await popup.close();
popup = await live.popup(mine.id);
check("popup in Claude's own tab: Record is on, no sharing to offer", !await popup.shows("#share") && !await popup.shows("#shared") && !await browser.eval(popup.context, `document.getElementById("start").disabled`));

await live.stop();
done();
process.exit();
