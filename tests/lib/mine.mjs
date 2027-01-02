// The Firefox you're using, with your profile and add-ons, instead of one of
// the tests' own (run.mjs --mine). Only what Claude itself can do, through the
// add-on's tools, in tabs the test opens and closes: no remote control, so the
// tests that click as the user, or change windows and settings, aren't run.
// It joins the MCP server your Claude app runs, as another session of Claude's.
import http from "node:http";
import net from "node:net";
import { sleep } from "./common.mjs";
import { startServer } from "./server.mjs";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const PORT = 18765; // the add-on's own

// What a page in a frame answers the page around it with (see `eval`).
const IN_FRAME = `<script>addEventListener("message", async (e) => { if (e.data?.run) e.source.postMessage({ ran: e.data.id, value: JSON.stringify(await (0, eval)("(async () => (" + e.data.run + "))()")) }, "*"); });</script>`;

export async function startMine({ pages, caps }) {
  await new Promise((resolve, reject) => {
    const probe = net.createConnection(PORT, "127.0.0.1", () => { probe.destroy(); resolve(); });
    probe.once("error", () => reject(new Error("--mine needs a Claude app running with the add-on's MCP server")));
  });
  const site = http.createServer(async (req, res) => {
    const url = new URL(req.url, "http://site");
    let page = pages[url.pathname];
    if (typeof page === "function") page = await page(url, req, res);
    if (res.writableEnded || (page === undefined && url.pathname in pages)) return;
    res.writeHead(page === undefined ? 404 : 200, { "content-type": "text/html; charset=utf-8" });
    res.end(page === undefined ? "not found" : req.headers["sec-fetch-dest"] === "iframe" ? page + IN_FRAME : page);
  });
  await new Promise((resolve) => site.listen(0, "127.0.0.1", resolve));
  const { port } = site.address();

  // (An empty home folder: the default port, and nothing of yours is read or
  // written.)
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "fayar-test-home-"));
  const server = await startServer(home, { caps });
  const ours = new Set(); // the tabs the test opened: no other is touched
  // The tests give points in the page's pixels, as in their own Firefox's small
  // window. Claude gives them in the screenshot's, which are fewer in a large
  // one (see viewOf in background.js).
  const fits = new Map(); // tab id -> the screenshot's pixels for one of the page's
  const inScreenshot = async (tabId, args) => {
    const given = ["coordinate", "start_coordinate", "region"].filter((key) => Array.isArray(args[key]));
    if (!given.length) return args;
    if (!fits.has(tabId)) {
      const [width, height] = await live.browser.eval(tabId, "[innerWidth, innerHeight]");
      fits.set(tabId, Math.min(1, 1568 / Math.max(width, height), Math.sqrt(1150000 / (width * height))));
    }
    return { ...args, ...Object.fromEntries(given.map((key) => [key, args[key].map((v) => Math.round(v * fits.get(tabId)))])) };
  };

  const live = {
    mine: true, server, home, pages,
    origin: `http://127.0.0.1:${port}`,
    other: `http://localhost:${port}`,
    async call(tool, args = {}, { ms = 90000 } = {}) {
      if (tool !== "tabs_create_mcp" && tool !== "tabs_context_mcp" && !ours.has(args.tabId)) {
        throw new Error(`${tool} for tab ${args.tabId}, which the test didn't open`);
      }
      const sent = await inScreenshot(args.tabId, args);
      const started = Date.now();
      const reply = await server.call(tool, sent, { ms });
      const content = reply?.result?.content || [];
      const text = reply ? content.filter((c) => c.type === "text").map((c) => c.text).join("\n") || JSON.stringify(reply.error ?? "") : "(no answer)";
      const opened = /in a new tab: tab (\d+)/.exec(text);
      if (opened && tool === "computer") ours.add(Number(opened[1]));
      if (tool === "tabs_close_mcp") ours.delete(args.tabId);
      return { text, error: !reply || Boolean(reply.error || reply.result?.isError), images: content.filter((c) => c.type === "image"), ms: Date.now() - started };
    },
    async tab(at) {
      const created = await live.call("tabs_create_mcp");
      const id = Number(/Tab ID: (\d+)/.exec(created.text)?.[1]);
      if (!id) throw new Error(`no tab: ${created.text}`);
      ours.add(id);
      const went = await live.call("navigate", { tabId: id, url: `${live.origin}${at}${at.includes("?") ? "&" : "?"}tab=${id}` });
      if (went.error) throw new Error(went.text);
      return { id, context: id };
    },
    async ref(tabId, query) {
      const found = await live.call("find", { tabId, query });
      const ref = /\[(ref_\w+)\]/.exec(found.text)?.[1];
      if (!ref) throw new Error(`"${query}" not found: ${found.text}`);
      return ref;
    },
    // (Of the tabs Claude may use, those of the test.)
    async tabs() {
      const { text } = await live.call("tabs_context_mcp");
      return JSON.parse(text.split("\n")[0]).availableTabs.filter((t) => ours.has(t.tabId)).map((t) => ({ id: t.tabId, url: t.url }));
    },
    async stop() {
      for (const tabId of [...ours]) await live.call("tabs_close_mcp", { tabId }).catch(() => {});
      await server.stop();
      site.closeAllConnections();
      site.close();
      fs.rmSync(home, { recursive: true, force: true });
    },
  };
  live.browser = {
    async tabAt(part, ms = 5000) {
      for (const end = Date.now() + ms; ;) {
        const tab = (await live.tabs()).find((t) => t.url.includes(part));
        if (tab) return tab.id;
        if (Date.now() > end) throw new Error(`no tab of the test's shows ${part}`);
        await sleep(100);
      }
    },
    // A context is a tab's id, or { frame: that id } for the frame in it.
    async eval(context, expression) {
      const tabId = context.frame ?? context;
      const text = context.frame === undefined
        ? `return JSON.stringify(await (async () => (${expression}))())`
        : `return await new Promise((resolve) => { const id = Math.random(); addEventListener("message", function got(e) { if (e.data?.ran !== id) return; removeEventListener("message", got); resolve(e.data.value); }); document.querySelector("iframe").contentWindow.postMessage({ run: ${JSON.stringify(expression)}, id }, "*"); })`;
      const r = await live.call("javascript_tool", { action: "javascript_exec", tabId, text });
      if (r.error) throw new Error(`${expression.slice(0, 100)}: ${r.text}`);
      const line = r.text.split("\n")[0];
      return line === "undefined" ? undefined : JSON.parse(line);
    },
    frameIn: async (context) => ({ frame: context }),
  };
  // Ending early, it still closes its tabs.
  const giveUp = async (err) => {
    console.error(err);
    await Promise.race([live.stop().catch(() => {}), sleep(10000)]);
    process.exit(1);
  };
  process.once("uncaughtException", giveUp);
  process.once("unhandledRejection", giveUp);
  return live;
}
