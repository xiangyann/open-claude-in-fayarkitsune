// Headless browsing for real: the user's Firefox and the one the server
// starts beside it.
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { check, done, sleep, WebSocket } from "../lib/common.mjs";
import { html, startLive, until } from "../lib/live.mjs";
import { bodyOf, cfgDir, failed, startServer } from "../lib/server.mjs";

// (With --headless, the window for signing in doesn't show either.)
if (process.env.HEADLESS) process.env.MOZ_HEADLESS = "1";
const began = Date.now();
let answers = []; // the user's answers, in turn
const L = await startLive({
  caps: { elicitation: {} },
  userScripts: true,
  onElicit: async (params) => {
    const [question] = Object.keys(params.requestedSchema.properties);
    const answer = answers.shift();
    return answer ? { action: "accept", content: { [question]: answer } } : { action: "decline" };
  },
  pages: {
    "/a": html("Page A", `<h1>Hello headless</h1><button onclick="document.title='Clicked'">Press me</button><input aria-label="Name">`),
    "/csp": (url, req, res) => {
      res.setHeader("content-security-policy", "script-src 'none'");
      return html("Strict", "<p>strict page</p>");
    },
    "/cookie": (url, req, res) => {
      if (url.searchParams.has("set")) res.setHeader("set-cookie", "who=kept; Max-Age=86400; Path=/");
      return html("Cookie", `<p>${/who=kept/.test(req.headers.cookie) ? "welcome back" : "who are you"}</p>`);
    },
    "/upload": html("Upload", `<input type="file" aria-label="File" onchange="document.title='Got '+this.files[0].name">`),
  },
});
const headless = (action, args = {}) => L.call("headless_browser", { action, ...args });
const run = (...actions) => headless("run", { actions: actions.map(([name, input]) => ({ name, input })) });
const asked = () => L.server.elicits.length;
const options = await L.browser.open(L.browser.extensionUrl("options.html"));
const flip = () => L.browser.clickOn(options, "#headless");
const stored = () => L.ext(`chrome.storage.local.get("headless").then((s) => s.headless ?? null)`);
const tabIn = (text) => Number(/"tabId":(\d+)/.exec(text)?.[1]);

// --- off by default ---
check("the switch is off by default", await L.browser.eval(options, `document.querySelector("#headless").checked`) === false);
let r = await headless("start");
check("switched off: start is refused, without asking", r.error && /switched off/.test(r.text) && asked() === 0, r.text);
r = await L.call("set_config", { key: "headless", value: true });
check("set_config can't switch it on", r.error && (await stored()) === null, r.text);

// --- on: setup, permission, start ---
await flip();
await until(async () => (await stored())?.on);
answers = ["Empty each time (no logins, nothing remembered)", "This time only"];
r = await headless("start", { reason: "to read a page" });
check("start asks for the profile, then the permission", asked() === 2 && !r.error, r.text);
check("the permission prompt gives Claude's reason", /Claude says: to read a page/.test(L.server.elicits[1]?.params.message));
check("it starts with a tab", /running, with an empty profile/.test(r.text) && tabIn(r.text) > 0, r.text);
console.log(`(started in ${r.ms} ms)`);
let tab = tabIn(r.text);

r = await run(["navigate", { tabId: tab, url: `${L.origin}/a` }], ["get_page_text", { tabId: tab }], ["computer", { action: "screenshot", tabId: tab }]);
check("it opens and reads a page, and takes a screenshot", !r.error && /Hello headless/.test(r.text) && r.images.length === 1, r.text);
check("its results say they're headless", /\[headless 1\/3\] navigate/.test(r.text));
check("the user's Firefox shows none of it", !(await L.tabs()).some((t) => t.url.includes("/a")));
const ref = /\[(ref_\w+)\]/.exec((await run(["find", { tabId: tab, query: "Press me" }])).text)?.[1];
r = await run(["computer", { action: "left_click", tabId: tab, ref }], ["tabs_context_mcp", {}]);
check("a click works there", /Clicked/.test(r.text), r.text);
r = await run(["navigate", { tabId: tab, url: `${L.origin}/csp` }], ["javascript_tool", { action: "javascript_exec", tabId: tab, text: "document.title + 1" }]);
check("JavaScript works on a strict page, as the user allowed in their own", !r.error && /Strict1/.test(r.text), r.text);

r = await run(["request_user_action", { tabId: tab, message: "x" }]);
check("a step for the user is refused there", r.error && /can't see/.test(r.text), r.text);
r = await L.call("browser_batch", { actions: [{ name: "headless_browser", input: { action: "status" } }] });
check("browser_batch can't reach it", r.error, r.text);

// --- uploads ask, and say where ---
const file = path.join(L.home, "note.txt");
fs.writeFileSync(file, "hi");
await run(["navigate", { tabId: tab, url: `${L.origin}/upload` }]);
const input = /\[(ref_\w+)\]/.exec((await run(["find", { tabId: tab, query: "File" }])).text)?.[1];
answers = [];
r = await run(["file_upload", { tabId: tab, ref: input, paths: [file] }]);
check("an upload there asks the user, naming the headless Firefox", /headless Firefox/.test(L.server.elicits.at(-1).params.message) && /chose not to/.test(r.text), r.text);

// --- blocked sites, while it runs ---
await L.browser.eval(options, `(document.querySelector("textarea").value = "localhost", 1)`);
await L.browser.clickOn(options, "#save");
await sleep(500);
r = await run(["navigate", { tabId: tab, url: `${L.other}/a` }]);
check("a site the user blocks meanwhile is blocked there too", r.error && /blocked/.test(r.text), r.text);
r = await headless("start");
check("started again while running: says so, without asking", /already running/.test(r.text), r.text);

// --- closing ---
r = await headless("close");
check("close closes it", /Closed/.test(r.text), r.text);
r = await run(["tabs_context_mcp", {}]);
check("run after that says it isn't running", r.error && /isn't running/.test(r.text), r.text);
const before = asked();
answers = ["Don't allow"];
r = await headless("start");
check('"This time only" ended with it: asked again, and "Don\'t allow" starts nothing', asked() === before + 1 && /didn't allow/.test(r.text), r.text);

// --- its own profile, kept; always allowed ---
answers = ["Its own, kept (remembers sites you sign in to there)"];
r = await headless("setup");
check("setup changes the profile", /its own profile/.test(r.text) && (await stored()).profile === "kept", r.text);
answers = ["Always allow"];
r = await headless("start");
check("it starts with the kept profile", /its own profile/.test(r.text), r.text);
check('"Always allow" is kept with the switch', (await stored()).permission === "always");
check("the settings page says so", await until(() => L.browser.eval(options, `!document.querySelector("#headless-permission").hidden`)));
tab = tabIn(r.text);
await run(["navigate", { tabId: tab, url: `${L.origin}/cookie?set` }]);
await headless("close");
const count = asked();
r = await headless("start");
check('"Always allow": not asked again', asked() === count && !r.error, r.text);
tab = tabIn(r.text);
r = await run(["navigate", { tabId: tab, url: `${L.origin}/cookie` }], ["get_page_text", { tabId: tab }], ["navigate", { tabId: tab, url: `${L.origin}/csp` }], ["javascript_tool", { action: "javascript_exec", tabId: tab, text: "document.title + 1" }]);
check("the kept profile remembers its cookies", /welcome back/.test(r.text), r.text);
check("JavaScript works on a strict page in it the second time too", /Strict1/.test(r.text), r.text);
r = await run(["navigate", { tabId: tab, url: `${L.other}/a` }]);
check("a site blocked before the start is blocked", r.error && /blocked/.test(r.text), r.text);

// --- its connections are its own ---
const dir = path.join(cfgDir(L.home), "headless");
const url = /"(ws:[^"]+)"/.exec(fs.readFileSync(path.join(dir, "extension", "lib", "server.js"), "utf8"))[1];
const opens = (at, origin) => new Promise((resolve) => {
  const ws = new WebSocket(at, { origin });
  ws.once("open", () => { ws.terminate(); resolve(true); }).once("error", () => resolve(false));
});
check("another add-on can't connect as its extension without the secret address", !(await opens(url.replace(/[^/]+$/, ""), "moz-extension://x")) && !(await opens(`${url}x`, "moz-extension://x")));
check("nor a web page with it", !(await opens(url, "http://127.0.0.1")));
// (A connection that takes the extension's place for a moment: what it hears.)
await L.browser.eval(options, `(document.querySelector("textarea").value = "localhost\\nlater.example", 1)`);
await L.browser.clickOn(options, "#save");
await sleep(500);
const heard = await new Promise((resolve) => {
  const ws = new WebSocket(url, { origin: "moz-extension://x" });
  const lines = [];
  ws.on("message", (d) => lines.push(JSON.parse(d))).once("error", () => resolve(lines));
  setTimeout(() => { ws.terminate(); resolve(lines); }, 500);
});
check("connecting again, it's told the sites blocked since its start", heard.some((m) => m.type === "headless_settings" && m.blockedSites.domains.includes("later.example")), JSON.stringify(heard));
await sleep(3000); // the extension is back by then
const { ws_host: host, ws_port: port } = JSON.parse(fs.readFileSync(path.join(dir, "profile", "WebDriverBiDiServer.json"), "utf8"));
const remote = new WebSocket(`ws://${host}:${port}/session`);
const second = await new Promise((resolve) => remote.once("open", () => remote.send(JSON.stringify({ id: 1, method: "session.new", params: { capabilities: {} } }))).once("message", (d) => resolve(JSON.parse(d))).once("error", (err) => resolve({ type: "error", error: err.message })));
remote.terminate();
check("another program can't start a second remote session in it", second.type === "error", JSON.stringify(second));
check("a web page can't reach Firefox's remote port", !(await opens(`ws://${host}:${port}/session`, "http://127.0.0.1")));
await run(["navigate", { tabId: tab, url: `${L.origin}/a` }]);
r = await run(["javascript_tool", { action: "javascript_exec", tabId: tab, text: "navigator.webdriver" }]);
check("sites can tell it's automated, as the docs say", /true/.test(r.text), r.text);
check("the kept profile is marked as in use", fs.existsSync(path.join(cfgDir(L.home), "headless", "in-use.json")));

// --- switched off while it runs ---
await flip();
check("switching it off closes it", await until(() => !fs.existsSync(path.join(cfgDir(L.home), "headless", "in-use.json")), 10000));
r = await run(["tabs_context_mcp", {}]);
check("Claude is told why", r.error && /switched headless browsing off/.test(r.text), r.text);
check('switching it off forgets "Always allow", not the profile', JSON.stringify(await stored()) === JSON.stringify({ on: false, permission: null, profile: "kept" }), JSON.stringify(await stored()));

// --- signing in to sites in the kept profile ---
const lock = path.join(cfgDir(L.home), "headless", "in-use.json");
const lockIs = (what) => { try { return JSON.parse(fs.readFileSync(lock, "utf8")).what === what; } catch { return false; } };
const alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };
await flip();
await until(async () => (await stored())?.on);
r = await headless("sign_in");
check("sign_in opens a window with the kept profile", !r.error && lockIs("sign-in"), r.text);
const signIn = JSON.parse(fs.readFileSync(lock, "utf8")).pid;
const beforeSignIn = asked();
r = await headless("start");
check("while it's open, start says to close it, and doesn't ask", r.error && /still open/.test(r.text) && asked() === beforeSignIn, r.text);
spawnSync(process.platform === "win32" ? "taskkill" : "kill", process.platform === "win32" ? ["/PID", String(signIn), "/T", "/F"] : ["-9", String(signIn)]);
check("closed, it can start again", await until(() => !fs.existsSync(lock)));

// --- two sessions, and sessions that end ---
answers = ["This session"];
r = await headless("start");
check('"This session" starts it', !r.error, r.text);
let otherAsked = 0;
const otherSession = await startServer(L.home, { caps: { elicitation: {} }, onElicit: async () => (otherAsked++, { action: "accept", content: { permission: "This session" } }) });
const other = (args) => otherSession.call("headless_browser", args, { ms: 60000 });
r = await other({ action: "start" });
check("another session is asked for itself, and can't have the same profile at once", otherAsked === 1 && failed(r) && /Another Claude session/.test(bodyOf(r)), bodyOf(r));
await headless("close");
r = await other({ action: "start" });
check("once it's free, it can", !failed(r) && otherAsked === 1, bodyOf(r));
const { pid } = JSON.parse(fs.readFileSync(lock, "utf8"));
await flip();
check("switching it off closes another session's too", await until(() => !fs.existsSync(lock) && !alive(pid), 10000));
await flip();
await until(async () => (await stored())?.on);
r = await other({ action: "start" });
check("switched on again, that session is asked again", !failed(r) && otherAsked === 2, bodyOf(r));
const ended = JSON.parse(fs.readFileSync(lock, "utf8")).pid;
await otherSession.stop();
check("a session that ends closes its headless Firefox", await until(() => !fs.existsSync(lock) && !alive(ended), 10000));

const third = await startServer(L.home, { caps: { elicitation: {} }, onElicit: async () => ({ action: "accept", content: { permission: "This time only" } }) });
r = await third.call("headless_browser", { action: "start" }, { ms: 60000 });
const orphan = JSON.parse(fs.readFileSync(lock, "utf8")).pid;
check("a third session starts one", !failed(r) && alive(orphan), bodyOf(r));
third.kill("SIGKILL");
check("a session killed outright: its headless Firefox quits by itself", await until(() => !alive(orphan), 30000, 250));
r = await headless("start");
check("and the profile it had can be used again", !r.error, r.text);

await L.stop();
check("nothing is left in the temp folder", !fs.readdirSync(os.tmpdir()).some((name) => /^fayar-headless-/.test(name) && fs.existsSync(path.join(os.tmpdir(), name, "profile")) && fs.statSync(path.join(os.tmpdir(), name)).mtimeMs > began));
done();
process.exit();
