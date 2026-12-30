// Pages with a frame from another site, in a real Firefox: one the user
// blocked, one with an element the user is asked about; and what else depends
// on where a call ends up: links to blocked sites, waiting that lands on one,
// whose dialogs are whose while Claude waits, Stop in the middle of a drag,
// GIF recordings, the bar after Stop, a saved profile's start.
import { check, done, same, show, sleep } from "../lib/common.mjs";
import { html, startLive, until } from "../lib/live.mjs";

const live = await startLive({
  userScripts: true,
  prompts: true,
  pages: {
    "/shop": () => html("Shop", `<h1>Shop</h1><p><button id="own" onclick="this.textContent = 'Own pressed'">Own</button> <a id="out" target="_blank" href="${live.other}/pay?link">To the bank</a></p>
      <iframe id="f" src="${live.other}/pay" width="320" height="80"></iframe><p style="height:1500px">end</p>`),
    "/pay": html("Pay", `<button id="pay" onclick="this.textContent = 'Paid'; console.log('paid it')">Pay now</button> <input id="code" aria-label="Card code">`),
    "/turn": () => html("Turn", `<p>shop</p><script>setTimeout(() => { location.href = "${live.other}/balance"; }, 2500);</script>`),
    "/balance": html("Balance", `<p id="b">secret balance</p>`),
    "/late": html("Late", `<p id="p">0</p>`),
    "/toblocked": () => html("To blocked", `<a href="${live.other}/balance">Account</a>`),
    "/conf": html("Conf", `<button id="del" onclick="document.title = confirm('Delete it?') ? 'deleted' : 'kept'">Delete</button>`),
    "/framed": html("Framed", `<iframe src="/board" width="700" height="200" style="border:0"></iframe>`),
    "/board": html("Board", `<div id="card" style="position:absolute;left:20px;top:20px;width:60px;height:60px;background:orange">Card</div><div id="zone" style="position:absolute;left:560px;top:80px;width:120px;height:100px;background:#ddd">Zone</div>
      <script>window.log = []; card.onmousedown = () => log.push("down"); zone.onmouseup = () => log.push("dropped");</script>`),
    "/a": html("A", `<a href="/b">Next</a>`),
    "/b": html("B", `<button onclick="document.title = 'done'">Finish</button>`),
  },
});
const { browser } = live;
const ASK = "claude-mcp-ask";
const GLOW = "claude-mcp-glow";
const block = (...domains) => live.ext(`chrome.storage.local.set({ blockedSites: { categories: [], domains: ${JSON.stringify(domains)} } }).then(() => 1)`);

// ================================================================ a frame of a site the user blocks
const t = await live.tab("/shop");
const frame = await until(() => browser.frameIn(t.context));
const paid = () => browser.eval(frame, `document.getElementById("pay").textContent`);
const ref = await live.ref(t.id, "Pay now");
const codeRef = await live.ref(t.id, "Card code");
const at = await browser.eval(t.context, `(() => { const r = document.getElementById("f").getBoundingClientRect(); return [Math.round(r.x + 40), Math.round(r.y + 40)]; })()`);
check("not blocked: the frame is read", /Pay now/.test((await live.call("read_page", { tabId: t.id })).text));
await live.call("computer", { tabId: t.id, action: "left_click", ref: codeRef });
await block("localhost");
for (const [tool, args] of [["read_page", {}], ["get_page_text", {}], ["find", { query: "Pay now" }], ["read_console_messages", { pattern: "." }]]) {
  const r = await live.call(tool, { tabId: t.id, ...args });
  check(`blocked: ${tool} leaves it out`, !/Pay now|paid it/.test(r.text.replace('matching "Pay now"', "")), r.text.slice(0, 300)); // (find names what it looked for)
}
for (const [what, tool, args] of [
  ["a click by ref", "computer", { action: "left_click", ref }],
  ["a click at a point", "computer", { action: "left_click", coordinate: at }],
  ["a hover", "computer", { action: "hover", coordinate: at }],
  ["typing in the field clicked before", "computer", { action: "type", text: "4111" }],
  ["form_input", "form_input", { ref: codeRef, value: "4111" }],
  ["reading by ref", "read_page", { ref_id: ref }],
]) {
  const r = await live.call(tool, { tabId: t.id, ...args });
  check(`blocked: ${what} in it is refused`, r.error && /in a frame: localhost is a site the user blocked for Claude/.test(r.text), r.text);
}
await browser.eval(frame, `(setTimeout(() => alert("Balance: 1234")), fetch("/api-of-the-bank").then(() => 1))`);
await browser.eval(t.context, `(setTimeout(() => alert("Mine")), fetch("/api-of-the-shop").then(() => 1))`);
await sleep(200);
const heard = await live.call("computer", { tabId: t.id, action: "screenshot" });
check("blocked: what a dialog in it says isn't told, the page's own is", /alert "Mine"/.test(heard.text) && !/Balance/.test(heard.text), heard.text);
const asked = await live.call("read_network_requests", { tabId: t.id });
check("blocked: nor its requests", /api-of-the-shop/.test(asked.text) && !/api-of-the-bank|localhost/.test(asked.text), asked.text);
check("blocked: nothing happened in it", await paid() === "Pay now" && await browser.eval(frame, `document.getElementById("code").value`) === "");
let r = await live.call("computer", { tabId: t.id, action: "left_click", ref: await live.ref(t.id, "Own") });
check("... the page around it still works", !r.error && await browser.eval(t.context, `document.getElementById("own").textContent`) === "Own pressed", r.text);

// ================================================================ a link to one, waiting that lands on one
const before = (await live.tabs()).length;
r = await live.call("computer", { tabId: t.id, action: "left_click", ref: await live.ref(t.id, "To the bank") });
await sleep(300);
check("a link that opens one in a new tab: refused, nothing opened", r.error && /the link wasn't opened: localhost is a site the user blocked/.test(r.text) && (await live.tabs()).length === before, r.text);
const w = await live.tab("/turn");
r = await live.call("wait_for", { tabId: w.id, text: `document.querySelector("#b")?.textContent`, timeout: 20, interval: 0.25 });
check("wait_for ends when the tab goes to one, without reading it", r.error && /shows localhost, which is a site the user blocked/.test(r.text) && !/secret/.test(r.text), r.text);
// A GIF recording with a click that leads to one.
await live.call("navigate", { tabId: w.id, url: `${live.origin}/toblocked` });
await live.call("gif_creator", { action: "start_recording", tabId: w.id });
await live.call("computer", { tabId: w.id, action: "screenshot" });
r = await live.call("computer", { tabId: w.id, action: "left_click", ref: await live.ref(w.id, "Account") });
const landed = r.text;
r = await live.call("gif_creator", { action: "stop_recording", tabId: t.id });
check("a GIF recording has no picture of one", /localhost/.test(landed) && /1 frame\b/.test(r.text), `${landed} / ${r.text}`);
await live.call("gif_creator", { action: "clear", tabId: t.id });
await block();
r = await live.call("computer", { tabId: t.id, action: "left_click", ref });
check("taken off the list: the frame works again", !r.error && await paid() === "Paid", r.text);

// ================================================================ asking the user about an element in a frame
const call = live.start("request_user_action", { tabId: t.id, message: "Please type the code", ref: codeRef, timeout: 60 });
const card = await until(() => browser.inShadow(t.context, ASK, ".card"));
const ring = await until(() => browser.inShadow(frame, ASK, ".ring"));
const f = await browser.eval(t.context, `(() => { const r = document.getElementById("f").getBoundingClientRect(); return [r.top, r.bottom, innerHeight]; })()`);
check("the card is in the page itself, clear of the frame, with the outline in the frame", card && !card.hidden && (card.y > f[1] || card.y < f[0]) && !ring.hidden && (await browser.inShadow(frame, ASK, ".card")).hidden && (await browser.inShadow(t.context, ASK, ".ring")).hidden, show({ card, ring, f }));
const doneAt = await browser.inShadow(t.context, ASK, ".done");
await browser.click(t.context, doneAt.x, doneAt.y);
r = await call.done();
check("... its Done works, and both go", /^The user pressed Done/.test(r.text) && await until(async () => !await browser.eval(t.context, `Boolean(document.querySelector("${ASK}"))`) && !await browser.eval(frame, `Boolean(document.querySelector("${ASK}"))`)), r.text);
const clicked = live.start("request_user_action", { tabId: t.id, message: "Press it", ref, end_on_click: true, timeout: 60 });
await until(() => browser.inShadow(frame, ASK, ".ring"));
await browser.clickOn(frame, "#pay");
r = await clicked.done();
check("end_on_click works in a frame", /^The user clicked the outlined element/.test(r.text) && await until(async () => !await browser.eval(t.context, `Boolean(document.querySelector("${ASK}"))`)), r.text);

// ================================================================ Stop in the middle of a drag inside a frame
const drag = await live.tab("/framed");
const board = await until(() => browser.frameIn(drag.context));
const boardLog = () => browser.eval(board, "log.splice(0)");
await live.call("set_config", { key: "humanize", value: true, tabId: drag.id });
await live.call("set_config", { key: "humanize_speed", value: "relaxed", tabId: drag.id });
const across = { tabId: drag.id, action: "left_click_drag", start_coordinate: [58, 58], coordinate: [620, 130] };
r = await live.call("computer", across);
const whole = await boardLog();
check("a drag in a frame, at a human pace", !r.error && same(whole, ["down", "dropped"]), `${r.text} / ${show(whole)}`);
const dragging = live.start("computer", across);
await until(async () => (await browser.eval(board, "log.length")) > 0, 8000, 20);
const halt = await browser.inShadow(drag.context, GLOW, ".stop");
await browser.click(drag.context, halt.x, halt.y);
r = await dragging.done();
await sleep(1500);
const halted = await boardLog();
check("... the user's Stop ends it where it is: nothing is dropped", r.error && /The user pressed Stop/.test(r.text) && same(halted, ["down"]), `${r.text} / ${show(halted)}`);

// ================================================================ a shared tab: whose dialogs, the bar after Stop, where a profile starts
const user = await browser.open(`${live.origin}/late?user`);
const id = await live.idOf("/late?user");
const popup = await live.popup(id);
await popup.press("#share-tab");
await until(() => popup.shows("#shared"));
const usersOwn = async (accept) => {
  const clicked = browser.clickOn(user, "#del");
  await browser.answer(user, accept);
  await clicked;
  return browser.eval(user, "document.title");
};
await browser.go(user, `${live.origin}/conf`);
let wait = live.start("wait_for", { tabId: id, text: `document.querySelector("#never")`, timeout: 300 });
await sleep(1500);
check("while Claude waits in a shared tab, the user's own confirm is theirs", await usersOwn(true) === "deleted");
const stop = await until(() => browser.inShadow(user, GLOW, ".stop"));
await browser.click(user, stop.x, stop.y);
r = await wait.done();
const seen = [];
for (let i = 0; i < 12; i++) {
  seen.push(await browser.eval(user, `Boolean(document.querySelector("${GLOW}"))`));
  await sleep(100);
}
check("after Stop, the bar doesn't come back", r.error && /The user pressed Stop/.test(r.text) && seen.every((s) => !s), show(seen));
check("... and dialogs are the user's again soon", await browser.eval(user, `window[Symbol.for("claude-mcp-fayarkitsune.hooks")].answerUntil - Date.now()`) < 16000);

// The user's step for Claude, which goes on to another page.
await live.call("computer", { tabId: id, action: "screenshot" });
const step = live.start("request_user_action", { tabId: id, message: "Go on to the next page", timeout: 60 });
await until(() => browser.inShadow(user, ASK, ".card"));
r = await live.call("request_user_action", { tabId: id, message: "Something else", timeout: 60 });
check("a second request in the same tab is refused, the first stays", r.error && /already being asked/.test(r.text) && /Go on to the next page/.test((await browser.inShadow(user, ASK, ".card"))?.text), r.text);
await browser.go(user, `${live.origin}/conf?next`);
r = await step.done();
check("... and on the page their step leads to, a confirm is still theirs", /^The page started loading/.test(r.text) && await usersOwn(true) === "deleted", r.text);

await browser.go(user, `${live.origin}/a`);
await live.call("computer", { tabId: id, action: "left_click", ref: await live.ref(id, "Next") });
await until(async () => await browser.eval(user, "document.title") === "B");
await live.call("computer", { tabId: id, action: "left_click", ref: await live.ref(id, "Finish") });
r = await live.call("record_profile", { action: "save", tabId: id, name: "From A" });
check("a saved profile starts on the page the first action was on", /\n1\. go to http:[^\n]*\/a\n2\. click link "Next"\n3\. click button "Finish"$/.test(r.text), r.text);
r = await live.call("record_profile", { action: "play", tabId: id, name: "From A" });
check("... and plays", !r.error && await browser.eval(user, "document.title") === "done", r.text);

await live.stop();
done();
process.exit();
