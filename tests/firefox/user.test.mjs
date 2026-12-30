// What only the user can do, with real clicks: answering request_user_action,
// the Stop button, and the blocked sites page.
import { check, done, same, show, eq, sleep } from "../lib/common.mjs";
import { html, startLive, until } from "../lib/live.mjs";

const live = await startLive({
  userScripts: true,
  pages: {
    "/ask": html("Ask", `<p><button id="yes" onclick="this.textContent = 'Pressed'">Agree</button></p>
      <form action="/after"><label>Code <input name="code" id="code"></label><button id="go">Go on</button></form>
      <script>window.asked = []; setTimeout(() => { asked.push(1); }, 1);</script>`),
    "/after": html("After", "<p>After</p>"),
    "/modal": html("Modal", `<dialog id="d"><p>Prove you're human</p><input id="captcha" aria-label="Captcha"></dialog>`),
    "/statements": html("Statements", `<button id="open">Statement</button><script>document.getElementById("open").onclick = () => { location.href = URL.createObjectURL(new Blob(["<title>Statement</title><p>Balance 12345</p>"], { type: "text/html" })); };</script>`),
    "/work": html("Work", `<p id="n">0</p><textarea id="text" aria-label="text"></textarea>`),
  },
});
const { browser } = live;
const ASK = "claude-mcp-ask";
const GLOW = "claude-mcp-glow";
const onCard = (context, selector) => until(() => browser.inShadow(context, ASK, selector));
const press = async (context, host, selector) => {
  const at = await until(() => browser.inShadow(context, host, selector));
  if (!at) throw new Error(`${host} doesn't show ${selector}`);
  await browser.click(context, at.x, at.y);
};
const gone = (context, host) => until(async () => !await browser.eval(context, `Boolean(document.querySelector("${host}"))`));

// ================================================================ request_user_action
const t = await live.tab("/ask");
const ask = (rest = {}) => live.start("request_user_action", { tabId: t.id, message: "Please type the code,\n then press Done.", ...rest });
let call = ask({ ref: await live.ref(t.id, "Code") });
const card = await onCard(t.context, ".msg");
eq("the card says what Claude asks", card?.text, "Please type the code, then press Done.");
const ring = await browser.inShadow(t.context, ASK, ".ring");
const field = await browser.eval(t.context, `(() => { const r = document.getElementById("code").getBoundingClientRect(); return [r.x + r.width / 2, r.y + r.height / 2]; })()`);
check("... with an outline around the element", !ring.hidden && Math.abs(ring.x - field[0]) < 4 && Math.abs(ring.y - field[1]) < 4, show({ ring, field }));
await browser.clickOn(t.context, "#code");
await browser.type(t.context, "4711");
// (The page can't answer for the user: the card isn't open to it.)
check("the page can't get at the card", await browser.eval(t.context, `document.querySelector("${ASK}").shadowRoot === null`));
await browser.inShadow(t.context, ASK, ".done", { press: true });
await sleep(300);
check("... and Done takes only the user's own click", Boolean(await browser.inShadow(t.context, ASK, ".done")));
await press(t.context, ASK, ".done");
let r = await call.done();
check("Done: Claude is told, not what was typed", /^The user pressed Done after \d+ s/.test(r.text) && !r.text.includes("4711"), r.text);
check("... and the card goes", await gone(t.context, ASK));
eq("... what the user typed is in the page", await browser.eval(t.context, `document.getElementById("code").value`), "4711");

call = ask();
await press(t.context, ASK, ".cant");
r = await call.done();
check("Can't: Claude is told to ask", /^The user pressed "Can't"/.test(r.text) && !r.error, r.text);

call = ask({ ref: await live.ref(t.id, "Agree"), end_on_click: true });
await onCard(t.context, ".msg");
await browser.eval(t.context, `(document.getElementById("yes").click(), 1)`); // the page's own click
await sleep(300);
check("end_on_click: a click by a script isn't the user's", await browser.eval(t.context, `Boolean(document.querySelector("${ASK}"))`));
await browser.clickOn(t.context, "#yes");
r = await call.done();
check("... the user's own click ends it", /^The user clicked the outlined element/.test(r.text), r.text);

call = ask({ timeout: 5 });
r = await call.done();
check("no answer: ends when its time is up, and the card goes", /^No answer from the user within 5 s/.test(r.text) && await gone(t.context, ASK), r.text);

call = ask();
await onCard(t.context, ".msg");
await browser.clickOn(t.context, "#go");
r = await call.done();
check("a form the user sends ends it, with where the page went", /^The page started loading http[^ ]*\/after\?code=/.test(r.text), r.text);
await browser.eval(t.context, "(history.back(), 1)");
await until(() => browser.eval(t.context, `document.title === "Ask"`));
check("... back on that page, the card isn't there anymore", await gone(t.context, ASK));
r = await live.call("request_user_action", { tabId: t.id, message: "Look here", ref: "ref_999" });
check("an element that isn't there: an error at once", r.error && r.ms < 3000, r.text);

// A modal dialog of the page: everything outside it is out of reach.
const m = await live.tab("/modal");
const modal = (what) => browser.eval(m.context, `(d.${what}(), 1)`);
call = live.start("request_user_action", { tabId: m.id, message: "Solve it" });
await onCard(m.context, ".done");
await modal("showModal");
await sleep(400);
await press(m.context, ASK, ".done");
r = await call.done();
check("a dialog opens over the page: Done can still be pressed", /^The user pressed Done/.test(r.text), r.text);
call = live.start("request_user_action", { tabId: m.id, message: "Solve it" });
await onCard(m.context, ".cant");
await modal("close");
await sleep(400);
await press(m.context, ASK, ".cant");
r = await call.done();
check("... asked while it's open, and it closes: Can't too", /^The user pressed "Can't"/.test(r.text), r.text);
await modal("showModal");
call = live.start("wait_for", { tabId: m.id, text: "document.querySelector('#never')", timeout: 20 });
await sleep(1000);
await press(m.context, GLOW, ".stop");
r = await call.done();
check("... and Stop", r.error && /The user pressed Stop/.test(r.text), r.text);

// ================================================================ the Stop button
const w = await live.tab("/work");
await live.call("computer", { tabId: w.id, action: "left_click", ref: await live.ref(w.id, "text") });
call = live.start("computer", { tabId: w.id, action: "type", text: "x".repeat(600) });
await until(async () => (await browser.eval(w.context, `document.getElementById("text").value.length`)) > 5);
await browser.inShadow(w.context, GLOW, ".stop", { press: true }); // (not the user: nothing happens)
await sleep(300);
eq("the glow has a Stop button while Claude works, for the user's own click only", (await browser.inShadow(w.context, GLOW, ".stop"))?.text, "Stop");
await press(w.context, GLOW, ".stop");
r = await call.done();
const typed = await browser.eval(w.context, `document.getElementById("text").value.length`);
check("Stop: typing ends, and Claude is told to ask first", r.error && /^(Error: )?The user pressed Stop in tab \d+ while this was running/.test(r.text) && typed < 600, `${r.text} (${typed} typed)`);
r = await live.call("get_page_text", { tabId: w.id });
check("... the next call works again", !r.error, r.text);

// (The glow stays a few seconds after a call.)
await press(w.context, GLOW, ".stop");
await sleep(300);
r = await live.call("computer", { tabId: w.id, action: "type", text: "more" });
check("Stop between two calls stops the next one, before it does anything", r.error && /so this wasn't done/.test(r.text) && await browser.eval(w.context, `document.getElementById("text").value.length`) === typed, r.text);

await live.call("get_page_text", { tabId: w.id });
await press(w.context, GLOW, ".stop");
await sleep(300);
r = await live.call("navigate", { tabId: w.id, url: `${live.origin}/after` });
check("... and a navigate, which would take the page away", r.error && /so this wasn't done/.test(r.text) && await browser.eval(w.context, "document.title") === "Work", r.text);

call = live.start("wait_for", { tabId: w.id, text: "document.querySelector('#never')", timeout: 60 });
await sleep(1500);
await press(w.context, GLOW, ".stop");
r = await call.done();
check("Stop ends a wait at once", r.error && /The user pressed Stop/.test(r.text) && r.ms < 10000, `${r.text} (${r.ms} ms)`);

// Claude's own click at the button's place goes to what's under it.
await live.call("get_page_text", { tabId: w.id });
const stop = await until(() => browser.inShadow(w.context, GLOW, ".stop"));
await browser.eval(w.context, `(addEventListener("click", (e) => { window.hit = e.target.localName; }, { capture: true, once: true }), 1)`);
await live.call("computer", { tabId: w.id, action: "left_click", coordinate: [Math.round(stop.x), Math.round(stop.y)] });
r = await live.call("get_page_text", { tabId: w.id });
const hit = await browser.eval(w.context, "window.hit");
check("Claude can't press Stop itself: its click goes to the page under it", !r.error && hit && hit !== GLOW, `${r.text} / ${hit}`);

// ================================================================ the blocked sites page
await live.ext(`chrome.tabs.create({ url: chrome.runtime.getURL("options.html"), active: true }).then(() => 1)`);
const options = await browser.tabAt("options.html");
await until(() => browser.eval(options, `document.querySelectorAll("#categories input").length > 0`));
check("the options page: nothing blocked to begin with", await browser.eval(options, `!document.querySelector("#categories input:checked") && document.getElementById("domains").value === ""`));
await browser.clickOn(options, '#categories input[value="gambling"]');
await browser.clickOn(options, "#domains");
await browser.type(options, "https://www.LocalHost:80/x no@site!");
await browser.clickOn(options, "#save");
check("Save: tidied up, and says what isn't a site", await until(() => browser.eval(options, `document.getElementById("domains").value === "localhost" && !document.getElementById("saved").hidden && document.getElementById("invalid").textContent.includes("no@site!")`)), await browser.eval(options, `document.getElementById("domains").value + " / " + document.getElementById("invalid").textContent`));
r = await live.call("navigate", { tabId: w.id, url: `${live.other}/after` });
check("Claude can't open a site on the user's list", r.error && /localhost is a site the user blocked/.test(r.text), r.text);
r = await live.call("navigate", { tabId: w.id, url: "https://sports.bet365.com/" });
check("... nor one of a category, or its subdomains", r.error && /blocked category "Gambling"/.test(r.text), r.text);
// The user goes there in Claude's tab: Claude can only leave.
await browser.go(w.context, `${live.other}/after`);
r = await live.call("get_page_text", { tabId: w.id });
check("a tab that shows one: Claude can't read it", r.error && /shows localhost, which is a site the user blocked/.test(r.text) && !/After/.test(r.text), r.text);
r = await live.call("computer", { tabId: w.id, action: "screenshot" });
check("... or take a picture of it", r.error && !r.images.length, r.text);
r = await live.call("navigate", { tabId: w.id, url: `${live.origin}/after` });
check("... but can leave it", !r.error && !(await live.call("get_page_text", { tabId: w.id })).error, r.text);
// What a blocked site makes itself is its own too.
await browser.go(w.context, `${live.other}/statements`);
await browser.eval(w.context, `(document.getElementById("open").click(), 1)`);
await until(() => browser.eval(w.context, `document.title === "Statement"`));
r = await live.call("get_page_text", { tabId: w.id });
check("a document it made (blob:) is blocked too", r.error && /shows localhost, which is a site the user blocked/.test(r.text) && !/12345/.test(r.text), r.text);
r = await live.call("computer", { tabId: w.id, action: "screenshot" });
check("... also its picture", r.error && !r.images.length, r.text);
const saveSites = (text) => browser.eval(options, `(document.getElementById("domains").value = ${JSON.stringify(text)}, document.getElementById("save").click(), 1)`);
await saveSites("bücher.example\nnas");
check("a name with other letters, or without a dot, can be blocked", await until(async () => same(await live.ext(`chrome.storage.local.get("blockedSites").then((s) => s.blockedSites.domains)`), ["xn--bcher-kva.example", "nas"])), show(await live.ext(`chrome.storage.local.get("blockedSites")`)));
r = await live.call("navigate", { tabId: w.id, url: "https://bücher.example/" });
check("... and Claude can't open it", r.error && /xn--bcher-kva\.example is a site the user blocked/.test(r.text), r.text);
await saveSites("");
await until(() => live.ext(`chrome.storage.local.get("blockedSites").then((s) => s.blockedSites.domains.length === 0)`));
r = await live.call("navigate", { tabId: w.id, url: `${live.other}/after` });
check("taken off the list, it works at once", !r.error, r.text);
check("the category stays chosen", same(await live.ext(`chrome.storage.local.get("blockedSites").then((s) => s.blockedSites)`), { categories: ["gambling"], domains: [] }));

// ================================================================ the setup page
check("the setup page: connected, both permissions allowed", await until(() => browser.eval(live.setup, `/^Connected/.test(document.getElementById("connection").textContent) && document.querySelector("#site-access .status").textContent === "Allowed" && document.querySelector("#user-scripts .status").textContent === "Allowed"`)));

await live.stop();
done();
process.exit();
