// The whole thing running: the MCP server from host/, the add-on in a
// Firefox of its own, and a small web server with the pages a test needs.
// A test calls tools as Claude would and clicks as the user would.
import http from "node:http";
import { startFirefox } from "./firefox.mjs";
import { startMine } from "./mine.mjs";
import { makeHome, startServer, testPort } from "./server.mjs";
import { sleep } from "./common.mjs";

// Waits until `test` gives something truthy (or the time is up), and gives it.
export async function until(test, ms = 5000, every = 50) {
  for (const end = Date.now() + ms; ;) {
    let value;
    try {
      value = await test();
    } catch (err) {
      if (Date.now() > end) throw err;
    }
    if (value || Date.now() > end) return value;
    await sleep(every);
  }
}

export const html = (title, body) => `<!doctype html><html><head><meta charset="utf-8"><title>${title}</title></head><body style="font:16px sans-serif;margin:20px">${body}</body></html>`;

// pages: path -> the page's HTML, or (url, request, response) => HTML (or
// nothing, when it answers itself).
export async function startLive({ pages = {}, caps, onElicit, userScripts = false, prompts = false } = {}) {
  if (process.env.MY_FIREFOX) return startMine({ pages, caps });
  const site = http.createServer(async (req, res) => {
    const url = new URL(req.url, "http://site");
    let page = pages[url.pathname];
    if (typeof page === "function") page = await page(url, req, res);
    if (res.writableEnded || (page === undefined && url.pathname in pages)) return;
    res.writeHead(page === undefined ? 404 : 200, { "content-type": "text/html; charset=utf-8" });
    res.end(page ?? "not found");
  });
  await new Promise((resolve) => site.listen(testPort(1), "127.0.0.1", resolve));

  const home = makeHome(testPort(0));
  const server = await startServer(home, { caps, onElicit });
  let browser;
  try {
    browser = await startFirefox({ port: testPort(0), prompts });
  } catch (err) {
    await server.stop();
    site.close();
    throw err;
  }

  const live = {
    browser, server, home, pages,
    origin: `http://127.0.0.1:${testPort(1)}`,
    other: `http://localhost:${testPort(1)}`, // the same pages as another site
    // Calls a tool: { text, error, images, ms }.
    async call(tool, args = {}, { ms = 90000 } = {}) {
      const started = Date.now();
      return live.read(await server.call(tool, args, { ms }), started);
    },
    // Starts one without waiting for it; .done(ms) waits.
    start(tool, args = {}) {
      const started = Date.now();
      const call = server.start(tool, args);
      return { id: call.id, done: async (ms = 90000) => live.read(await call.wait(ms), started) };
    },
    read(reply, started) {
      const content = reply?.result?.content || [];
      return {
        text: reply ? content.filter((c) => c.type === "text").map((c) => c.text).join("\n") || JSON.stringify(reply.error ?? "") : "(no answer)",
        error: !reply || Boolean(reply.error || reply.result?.isError),
        images: content.filter((c) => c.type === "image"),
        ms: Date.now() - started,
      };
    },
    // A new tab of Claude's showing `path`: its id for the tools, and its
    // context for the user's clicks.
    async tab(path) {
      const created = await live.call("tabs_create_mcp");
      const id = Number(/Tab ID: (\d+)/.exec(created.text)?.[1]);
      if (!id) throw new Error(`no tab: ${created.text}`);
      const mark = `${path}${path.includes("?") ? "&" : "?"}tab=${id}`;
      const went = await live.call("navigate", { tabId: id, url: live.origin + mark });
      if (went.error) throw new Error(went.text);
      return { id, context: await browser.tabAt(mark) };
    },
    // The ref of the first thing `find` gives for `query`.
    async ref(tabId, query) {
      const found = await live.call("find", { tabId, query });
      const ref = /\[(ref_\w+)\]/.exec(found.text)?.[1];
      if (!ref) throw new Error(`"${query}" not found: ${found.text}`);
      return ref;
    },
    // An expression with the add-on's own rights (chrome.*, and `bg`, the
    // background's window), in its setup page.
    ext: (expression) => browser.eval(live.setup, `chrome.runtime.getBackgroundPage().then(async (bg) => (${expression}))`),
    tabs: () => live.ext("chrome.tabs.query({}).then((tabs) => tabs.map((t) => ({ id: t.id, url: t.url, windowId: t.windowId, index: t.index, groupId: t.groupId, active: t.active, pinned: t.pinned })))"),
    // The browser's id for the tab whose address has `part`.
    idOf: async (part) => (await until(async () => (await live.tabs()).find((t) => t.url.includes(part))))?.id,
    // The toolbar popup's page, for the tab in front in the window of tab
    // `tabId`: opened behind it, so that tab stays "this tab".
    async popup(tabId) {
      const id = await live.ext(`chrome.tabs.get(${tabId}).then((t) => chrome.tabs.create({ windowId: t.windowId, url: chrome.runtime.getURL("popup.html"), active: false })).then((t) => t.id)`);
      const context = await browser.tabAt("popup.html");
      await until(() => browser.eval(context, `Boolean(typeof state !== "undefined" && state)`));
      const shows = (selector) => browser.eval(context, `(() => { const e = document.querySelector(${JSON.stringify(selector)}); return Boolean(e && e.getClientRects().length); })()`);
      return {
        context, shows,
        text: (selector) => browser.eval(context, `document.querySelector(${JSON.stringify(selector)})?.innerText ?? null`),
        // A click by script: a tab that isn't in front takes no real ones.
        // (These buttons don't ask for the user's own click.)
        press: async (selector) => {
          if (!await until(() => shows(selector))) throw new Error(`the popup doesn't show ${selector}`);
          await browser.eval(context, `(document.querySelector(${JSON.stringify(selector)}).click(), 1)`);
        },
        close: () => live.ext(`chrome.tabs.remove(${id}).then(() => 1)`),
      };
    },
    // Right-clicks a tab: the add-on's items in its menu. With `pick`, clicks
    // that one. (Firefox closes a menu when another window comes to the front,
    // yours or another test's: then it's opened again.)
    menu: (tabId, pick = null) => browser.chrome(`(async () => {
      const { ExtensionParent } = ChromeUtils.importESModule("resource://gre/modules/ExtensionParent.sys.mjs");
      const tab = ExtensionParent.apiManager.global.tabTracker.getTab(${tabId});
      const win = tab.ownerDocument.defaultView;
      const menu = win.document.getElementById("tabContextMenu");
      const pause = (ms) => new Promise((r) => win.setTimeout(r, ms));
      for (let i = 0; i < 5 && menu.state !== "open"; i++) {
        const shown = new Promise((r) => menu.addEventListener("popupshown", r, { once: true }));
        tab.dispatchEvent(new win.MouseEvent("contextmenu", { bubbles: true, button: 2 }));
        await Promise.race([shown, pause(3000)]);
        await pause(400); // the add-on picks the items that fit once it's open
      }
      const own = [...menu.querySelectorAll('[id^="open-claude-in-fayarkitsune"]')].filter((e) => e.localName === "menuitem" && !e.hidden);
      const labels = own.map((e) => e.label);
      const item = own.find((e) => e.label === ${JSON.stringify(pick)});
      if (item) item.doCommand();
      menu.hidePopup();
      return labels;
    })()`),
    async stop() {
      await browser.stop();
      await server.stop();
      site.closeAllConnections();
      site.close();
    },
  };
  live.setup = await browser.tabAt("setup.html"); // opens by itself on install
  await until(() => browser.eval(live.setup, `document.readyState === "complete"`));
  const connected = await until(() => live.ext(`chrome.runtime.sendMessage({ type: "getConnectionStatus" }).then((s) => s.connected && s.serverVersion !== undefined)`), 20000);
  if (!connected) {
    await live.stop();
    throw new Error("the add-on didn't connect to the server");
  }
  if (userScripts) {
    // The Allow button on the setup page (Firefox wants the user's own click).
    await live.ext("chrome.tabs.getCurrent().then((t) => chrome.tabs.update(t.id, { active: true })).then(() => 1)");
    await browser.clickOn(live.setup, "#user-scripts button");
    if (!await until(() => live.ext(`chrome.permissions.contains({ permissions: ["userScripts"] })`))) throw new Error("userScripts wasn't granted");
  }
  return live;
}

// The user's own tab, shared, to record profiles in with the popup and to
// play them in.
export async function startRecorder(live, path) {
  const { browser } = live;
  const mark = `${path}?user`;
  const user = await browser.open(live.origin + mark);
  const userId = await live.idOf(mark);
  const popup = await live.popup(userId);
  await popup.press("#share-tab");
  await until(() => popup.shows("#shared"));
  const profileOf = (name) => live.ext(`chrome.storage.local.get("profiles").then((s) => (s.profiles || []).find((p) => p.name === ${JSON.stringify(name)}))`);
  return {
    user, userId, popup, profileOf,
    page: (expression) => browser.eval(user, expression),
    info: () => popup.text("#record-info"),
    // Records what `act` does on a page as the profile `name`: its steps, and
    // what the popup said at the end.
    async record(name, path, act) {
      await browser.go(user, live.origin + path);
      await until(async () => !await browser.eval(popup.context, `document.getElementById("start").disabled`));
      await popup.press("#start");
      await until(() => popup.shows("#record-on"));
      await sleep(150);
      await act();
      await sleep(400);
      await browser.eval(popup.context, `(document.getElementById("name").value = ${JSON.stringify(name)}, 1)`);
      await popup.press("#save");
      const said = await until(async () => await popup.shows("#record-idle") && popup.text("#record-message"));
      const profile = await profileOf(name);
      return { said, profile, steps: (profile?.steps || []).slice(1).map((s) => [s.action, s.target?.name || s.url?.replace(live.origin, "") || s.key, ...("value" in s ? [s.value] : []), ...(s.sensitive ? ["*"] : [])]) };
    },
    // Where a profile starts, for another state of the same page.
    startAt: (name, path) => live.ext(`chrome.storage.local.get("profiles").then(({ profiles }) => { profiles.find((p) => p.name === ${JSON.stringify(name)}).steps[0].url = ${JSON.stringify(live.origin + path)}; return chrome.storage.local.set({ profiles }); }).then(() => 1)`),
    play: (name, values) => live.call("record_profile", { action: "play", tabId: userId, name, ...(values ? { values } : {}) }),
  };
}
