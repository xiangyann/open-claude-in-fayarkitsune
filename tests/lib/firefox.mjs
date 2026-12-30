// A Firefox of its own for the tests: a normal window, with a throwaway profile and
// a copy of the add-on that talks to the test's own port, driven over
// WebDriver BiDi. BiDi's clicks and keys are real (isTrusted) input, so the
// parts only the user may press (the Stop button, Done, the recorder) can be
// tested. The Firefox you're using isn't touched.
//   FIREFOX=/path/to/firefox  another build than the installed one
//   HEADLESS=1                without a window (run.mjs --headless)
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { REPO, WebSocket, sleep } from "./common.mjs";

const EXTENSION_ID = "open-claude-in-fayarkitsune@anthropic";
const EXTENSION_UUID = "0f0e0d0c-1111-4222-8333-444455556666"; // moz-extension:// host in this profile

export function findFirefox() {
  const places = [
    process.env.FIREFOX,
    "C:/Program Files/Mozilla Firefox/firefox.exe",
    "C:/Program Files/Firefox Developer Edition/firefox.exe",
    "/Applications/Firefox.app/Contents/MacOS/firefox",
    "/usr/bin/firefox",
    "/snap/bin/firefox",
  ];
  return places.find((p) => p && fs.existsSync(p)) || null;
}

const PREFS = {
  "extensions.webextensions.uuids": JSON.stringify({ [EXTENSION_ID]: EXTENSION_UUID }),
  "browser.shell.checkDefaultBrowser": false,
  "browser.startup.homepage_override.mstone": "ignore",
  "browser.startup.page": 0,
  "browser.aboutwelcome.enabled": false,
  "datareporting.policy.dataSubmissionEnabled": false,
  "datareporting.healthreport.uploadEnabled": false,
  "toolkit.telemetry.enabled": false,
  "toolkit.telemetry.server": "",
  "app.normandy.enabled": false,
  "app.update.disabledForTesting": true,
  "extensions.update.enabled": false,
  "browser.sessionstore.resume_from_crash": false,
  "extensions.webextOptionalPermissionPrompts": false, // granted by the click alone
  "browser.download.folderList": 2,
  "browser.download.useDownloadDir": true,
  "browser.download.alwaysOpenPanel": false,
  // A window you cover with yours goes on as if it were in sight.
  "widget.windows.window_occlusion_tracking.enabled": false,
};

// A copy of the add-on for `port` (its own port is a constant).
function extensionFor(port, dir) {
  fs.cpSync(path.join(REPO, "extension"), dir, { recursive: true });
  const file = path.join(dir, "lib/server.js");
  const source = fs.readFileSync(file, "utf8");
  const patched = source.replace('"ws://127.0.0.1:18765"', `"ws://127.0.0.1:${port}"`);
  if (patched === source) throw new Error("SERVER_URL not found in lib/server.js");
  fs.writeFileSync(file, patched);
  return dir;
}

// prompts: true, the pages' own dialogs stay open until browser.answer
// (otherwise they're dismissed).
export async function startFirefox({ port, prompts = false }) {
  const exe = findFirefox();
  if (!exe) throw new Error("no Firefox found (set FIREFOX to its path)");
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "fayar-test-firefox-"));
  const profile = path.join(home, "profile");
  const downloads = path.join(home, "downloads");
  fs.mkdirSync(profile);
  fs.mkdirSync(downloads);
  fs.writeFileSync(path.join(profile, "user.js"), Object.entries({ ...PREFS, "browser.download.dir": downloads }).map(([k, v]) => `user_pref(${JSON.stringify(k)}, ${JSON.stringify(v)});`).join("\n"));
  const extension = extensionFor(port, path.join(home, "extension"));

  const child = spawn(exe, [
    ...(process.env.HEADLESS ? ["--headless"] : []), "--no-remote", "--wait-for-browser", "--profile", profile,
    "--remote-debugging-port", "0", "about:blank",
  ], { stdio: ["ignore", "pipe", "pipe"], env: { ...process.env, MOZ_CRASHREPORTER_DISABLE: "1", MOZ_REMOTE_ALLOW_SYSTEM_ACCESS: "1" } });
  let log = "";
  child.stdout.on("data", (d) => (log += d));
  child.stderr.on("data", (d) => (log += d));
  // The launcher and the browser it started (on Windows, two processes).
  const kill = () => {
    if (process.platform === "win32") spawnSync("taskkill", ["/PID", String(child.pid), "/T", "/F"]);
    else child.kill("SIGKILL");
  };
  // (Also when a test ends early: nothing is left running or on disk.)
  process.once("exit", () => {
    if (child.exitCode === null) kill();
    fs.rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  });
  // Firefox writes the port it took to its profile.
  let address = null;
  for (let i = 0; i < 300 && !address; i++) {
    try {
      const { ws_host: host, ws_port: at } = JSON.parse(fs.readFileSync(path.join(profile, "WebDriverBiDiServer.json"), "utf8"));
      address = `ws://${host}:${at}/session`;
    } catch {
      await sleep(100);
    }
  }
  if (!address) {
    kill();
    throw new Error(`Firefox didn't start${process.env.HEADLESS ? "" : " (without a screen, use --headless)"}: ${log.slice(-800)}`);
  }

  const ws = new WebSocket(address);
  await new Promise((resolve, reject) => ws.once("open", resolve).once("error", reject));
  const waiting = new Map();
  let ids = 0;
  ws.on("message", (data) => {
    const msg = JSON.parse(data);
    const call = waiting.get(msg.id);
    if (!call) return;
    waiting.delete(msg.id);
    if (msg.type === "error") call.reject(new Error(`${call.method}: ${msg.error}: ${msg.message}`));
    else call.resolve(msg.result);
  });
  const send = (method, params = {}) => new Promise((resolve, reject) => {
    const id = ++ids;
    const timer = setTimeout(() => {
      waiting.delete(id);
      reject(new Error(`${method}: Firefox didn't answer in 30 s (${JSON.stringify(params).slice(0, 300)})\n${log.slice(-600)}`));
    }, 30000);
    const settle = (f) => (value) => { clearTimeout(timer); f(value); };
    waiting.set(id, { resolve: settle(resolve), reject: settle(reject), method });
    ws.send(JSON.stringify({ id, method, params }));
  });

  await send("session.new", { capabilities: prompts ? { alwaysMatch: { unhandledPromptBehavior: { default: "ignore" } } } : {} });
  await send("webExtension.install", { extensionData: { type: "path", path: path.resolve(extension) } });

  const evaluate = async (context, expression) => {
    const r = await send("script.evaluate", {
      expression: `(async () => JSON.stringify(await (${expression})))()`, target: { context }, awaitPromise: true,
    });
    if (r.type === "exception") throw new Error(r.exceptionDetails.text);
    return r.result.value === undefined ? undefined : JSON.parse(r.result.value);
  };
  const browser = {
    send,
    downloads,
    get log() { return log; },
    extensionUrl: (page) => `moz-extension://${EXTENSION_UUID}/${page}`,
    async tabs() {
      return (await send("browsingContext.getTree", {})).contexts.map((c) => ({ context: c.context, url: c.url }));
    },
    // The BiDi context of the tab showing `url` (a string it contains).
    async tabAt(url, ms = 5000) {
      for (const end = Date.now() + ms; ;) {
        const tab = (await browser.tabs()).find((t) => t.url.includes(url));
        if (tab) return tab.context;
        if (Date.now() > end) throw new Error(`no tab shows ${url}: ${(await browser.tabs()).map((t) => t.url).join(", ")}`);
        await sleep(50);
      }
    },
    // Opens a tab of the user's, in the window of the tab `near` (without
    // one, in the window in front, which may be Claude's).
    async open(url, { background = false, near } = {}) {
      const { context } = await send("browsingContext.create", { type: "tab", background, ...(near ? { referenceContext: near } : {}) });
      if (url) await send("browsingContext.navigate", { context, url, wait: "complete" });
      return context;
    },
    go: (context, url) => send("browsingContext.navigate", { context, url, wait: "complete" }),
    activate: (context) => send("browsingContext.activate", { context }),
    close: (context) => send("browsingContext.close", { context }),
    // The context of the first frame in the page.
    frameIn: async (context) => (await send("browsingContext.getTree", { root: context })).contexts[0].children[0].context,
    // Runs an expression in the page (awaits a promise); JSON values only.
    eval: evaluate,
    // The same in Firefox's own window (gBrowser, menus): browser.xhtml.
    async chrome(expression) {
      const { contexts } = await send("browsingContext.getTree", { "moz:scope": "chrome" });
      return evaluate(contexts.find((c) => c.url.endsWith("/browser.xhtml")).context, expression);
    },
    // Where the middle of an element of the add-on's own is on the page (the
    // Stop button, Done): those are in closed shadow roots, which a page's
    // script can't enter. Null while it isn't there. `press` clicks it by
    // script: a click that isn't the user's.
    async inShadow(context, host, selector, { press = false } = {}) {
      const r = await send("script.evaluate", {
        expression: `document.querySelector(${JSON.stringify(host)})`, target: { context }, awaitPromise: false,
        serializationOptions: { maxDomDepth: 0, includeShadowTree: "all" },
      });
      const root = r.result?.value?.shadowRoot?.sharedId;
      if (!root) return null;
      const found = await send("script.callFunction", {
        functionDeclaration: `(root) => { const e = root.querySelector(${JSON.stringify(selector)}); if (!e) return "null"; if (${press}) e.click(); const r = e.getBoundingClientRect(); return JSON.stringify({ x: r.x + r.width / 2, y: r.y + r.height / 2, text: e.textContent, hidden: Boolean(e.hidden) }); }`,
        arguments: [{ sharedId: root }], target: { context }, awaitPromise: false,
      });
      if (found.type === "exception") throw new Error(found.exceptionDetails.text);
      return JSON.parse(found.result.value);
    },
    // Puts files into a file input, as the user's choice in the dialog.
    async choose(context, selector, files) {
      const { nodes } = await send("browsingContext.locateNodes", { context, locator: { type: "css", value: selector } });
      await send("input.setFiles", { context, element: { sharedId: nodes[0].sharedId }, files });
    },
    // Real clicks and keys.
    async click(context, x, y, { count = 1, button = 0, held = [] } = {}) {
      const actions = [{ type: "pointerMove", x: Math.round(x), y: Math.round(y) }];
      for (let i = 0; i < count; i++) actions.push({ type: "pointerDown", button }, { type: "pointerUp", button });
      try {
        const keys = (type) => held.map((value) => ({ type, value }));
        if (held.length) await send("input.performActions", { context, actions: [{ type: "key", id: "keys", actions: keys("keyDown") }] });
        await send("input.performActions", { context, actions: [{ type: "pointer", id: "mouse", actions }] });
        await send("input.releaseActions", { context });
      } catch (err) {
        // (The click closed the tab, or its window.)
        if ((await browser.tabs()).some((t) => t.context === context)) throw err;
      }
    },
    async clickOn(context, selector, options) {
      const r = await browser.eval(context, `(() => { const e = document.querySelector(${JSON.stringify(selector)}); e.scrollIntoView({ block: "center" }); const r = e.getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height / 2 }; })()`);
      await browser.click(context, r.x, r.y, options);
    },
    async drag(context, from, to) {
      const steps = Array.from({ length: 5 }, (_, i) => ({ type: "pointerMove", x: Math.round(from[0] + ((to[0] - from[0]) * (i + 1)) / 5), y: Math.round(from[1] + ((to[1] - from[1]) * (i + 1)) / 5), duration: 20 }));
      await send("input.performActions", { context, actions: [{ type: "pointer", id: "mouse", actions: [{ type: "pointerMove", x: from[0], y: from[1] }, { type: "pointerDown", button: 0 }, ...steps, { type: "pointerUp", button: 0 }] }] });
      await send("input.releaseActions", { context });
    },
    // held: keys (KEY) held down meanwhile.
    async type(context, text, { held = [] } = {}) {
      const actions = [...text].flatMap((value) => [{ type: "keyDown", value }, { type: "keyUp", value }]);
      const down = held.map((value) => ({ type: "keyDown", value }));
      const up = held.map((value) => ({ type: "keyUp", value }));
      await send("input.performActions", { context, actions: [{ type: "key", id: "keys", actions: [...down, ...actions, ...up] }] });
    },
    // Answers the page's open alert, confirm or prompt, waiting for it.
    async answer(context, accept, userText) {
      for (const end = Date.now() + 5000; ;) {
        try {
          return await send("browsingContext.handleUserPrompt", { context, accept, ...(userText === undefined ? {} : { userText }) });
        } catch (err) {
          if (Date.now() > end) throw err;
          await sleep(50);
        }
      }
    },
    async stop() {
      const gone = new Promise((resolve) => child.once("exit", resolve));
      send("browser.close").catch(() => {});
      await Promise.race([gone, sleep(5000)]);
      if (child.exitCode === null) kill();
      ws.terminate();
      // Windows holds on to the profile's files a moment longer.
      for (let i = 0; i < 20; i++) {
        try {
          fs.rmSync(home, { recursive: true, force: true });
          break;
        } catch {
          await sleep(250);
        }
      }
    },
  };
  return browser;
}
export const KEY = { Enter: "\uE007", Escape: "\uE00C", Tab: "\uE004", Shift: "\uE008", Control: "\uE009", Down: "\uE015" };
