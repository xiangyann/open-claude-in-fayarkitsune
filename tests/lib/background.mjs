// Loads the whole background (all of manifest.json's background scripts, in
// order) into one vm context, with a fake Firefox: tabs, groups, storage, a
// WebSocket that records what's sent, page messages and executeScript answered
// by handlers a test sets, and a fake clock. Internals are read through
// world.bg (a script run after background.js can see its top-level
// let/const, as later <script>s do).
import vm from "node:vm";
import { webcrypto } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { REPO } from "./common.mjs";
import { bg, context, fakeClock, makeEvent } from "./extension.mjs";

const readExt = (f) => fs.readFileSync(path.join(REPO, "extension", f), "utf8").replace(/\r\n/g, "\n");
const BACKGROUND_SCRIPTS = JSON.parse(readExt("manifest.json")).background.scripts;

const EXPORTS = `
this.__bg = {
  handleToolRequest, cancelRequest, runTool, runInTab, versionMismatch, sendContentMessage, pageMessage, pointMessage,
  shownFrames, askFrames, refFrame, stepTimeout, stopReason, keyFrame, debugEvent, describeArguments, settingsFor,
  saveTabConfig, treeChanges, formatTabContext, tabLine, isShareableUrl, describeDialogs, dialogDeadline,
  filterByPattern, typingPause, jsTimeoutSeconds, formatJavascriptOutcome, errorText, isCspError, viewOf,
  networkIdle, forgetTab, unshareTab, sessionOf, callPageHooks, putFiles,
  toolHandlers, journal, runningRequests, networkRequests, pageOrigins, debugLog, configForTabs, ownTabs, sharedTabs,
  lastWorkAt, workingTabs, keyFrames, screenshotStore, lastScreenshots, lastTrees, checkedJson, server, reopenedTabs,
  SETTINGS, EXTENSION_VERSION, RELEASES_URL, TOOL_DEADLINE_MS,
  get configForAll() { return configForAll; },
  set configForAll(v) { configForAll = v; },
  get debugDropped() { return debugDropped; },
  get toolCallsRunning() { return toolCallsRunning; },
  get updateWaiting() { return updateWaiting; },
  set updateWaiting(v) { updateWaiting = v; },
  get serverSocket() { return serverSocket; },
  get claudeGroupId() { return claudeGroupId; },
  stateReady,
};`;

// A chrome-style API object: what `impl` has, and for anything else an event
// (names starting with "on") or an async function answering undefined.
function autoMock(impl = {}, path = "chrome") {
  const cache = new Map();
  return new Proxy(impl, {
    get(target, prop) {
      if (prop in target) return target[prop];
      if (typeof prop !== "string") return undefined;
      if (prop === "then") return undefined;
      if (!cache.has(prop)) {
        if (/^on[A-Z]/.test(prop)) cache.set(prop, makeEvent());
        else {
          const fn = async () => undefined;
          cache.set(prop, new Proxy(fn, {
            get(f, p) {
              if (p in f) return f[p];
              if (typeof p !== "string") return undefined;
              if (!f.__kids) f.__kids = autoMock({}, `${path}.${prop}`);
              return f.__kids[p];
            },
          }));
        }
      }
      return cache.get(prop);
    },
  });
}

function storageArea(data) {
  return {
    data,
    async get(keys) {
      if (keys === null || keys === undefined) return structuredClone(data);
      const list = typeof keys === "string" ? [keys] : Array.isArray(keys) ? keys : Object.keys(keys);
      const out = {};
      for (const k of list) if (k in data) out[k] = structuredClone(data[k]);
      return out;
    },
    async set(items) { for (const [k, v] of Object.entries(items)) data[k] = structuredClone(v); },
    async remove(keys) { for (const k of [].concat(keys)) delete data[k]; },
  };
}

export class FakeWebSocket {
  static CONNECTING = 0;
  static OPEN = 1;
  static CLOSING = 2;
  static CLOSED = 3;
  static all = [];
  constructor(url) {
    this.url = url;
    this.readyState = 0;
    this.sent = [];
    FakeWebSocket.all.push(this);
  }
  send(text) { this.sent.push(JSON.parse(text)); }
  close() { this.readyState = 3; }
}

// options: tabs: [{ id, windowId, groupId, url, title, active, status }],
// groups: [{ id, title, color, windowId }], local / session: initial storage,
// clock: false for real timers.
export async function loadBackground(options = {}) {
  const clock = options.clock === false ? null : fakeClock();
  const tabs = new Map((options.tabs || []).map((t) => [t.id, { windowId: 1, groupId: -1, url: "https://example.com/", title: "Example", active: false, status: "complete", index: 0, ...t }]));
  const groups = new Map((options.groups || []).map((g) => [g.id, { ...g }]));
  const local = storageArea({ storageVersion: 1, ...(options.local || {}) });
  const session = storageArea({ ...(options.session || {}) });
  const calls = []; // [api, ...args] of the calls a test may want to see
  const handlers = {
    // (tabId, message, options) -> answer (or a promise); throw to reject
    pageMessage: async () => undefined,
    // (details) -> results array
    script: null,
    zoom: 1,
    viewport: [1000, 800],
    pageHooks: () => ({ dialogs: [], dropped: 0 }),
  };
  const defaultScript = async (details) => {
    const name = details.func?.name;
    if (name === "installPageHooks") {
      const r = await handlers.pageHooks(details.args[0], details.target);
      return r === undefined ? [] : [{ result: r }];
    }
    if (details.files) return [{}];
    // viewOf's size read: () => [window.innerWidth, window.innerHeight]
    if (String(details.func).includes("innerWidth")) return [{ result: handlers.viewport }];
    if (String(details.func).includes("scrollX")) return [{ result: { scrollX: 0, scrollY: 0 } }];
    return [{}];
  };
  const noTab = (id) => Promise.reject(new Error(`Invalid tab ID: ${id}`));
  const chromeImpl = {
    runtime: autoMock({
      getURL: (p) => `moz-extension://test/${p}`,
      onMessage: makeEvent(),
      sendMessage: async () => undefined,
      reload() { calls.push(["runtime.reload"]); },
    }),
    tabs: autoMock({
      async get(id) {
        const t = tabs.get(id);
        return t ? { ...t } : noTab(id);
      },
      async query(q = {}) {
        return [...tabs.values()].filter((t) => Object.entries(q).every(([k, v]) => t[k] === v)).map((t) => ({ ...t }));
      },
      async sendMessage(tabId, message, opts) {
        calls.push(["tabs.sendMessage", tabId, message, opts]);
        return handlers.pageMessage(tabId, message, opts);
      },
      async getZoom() { return handlers.zoom; },
      async update(id, props) {
        calls.push(["tabs.update", id, props]);
        const t = tabs.get(id);
        if (!t) return noTab(id);
        Object.assign(t, props);
        return { ...t };
      },
      async remove(id) {
        calls.push(["tabs.remove", id]);
        tabs.delete(id);
      },
      async captureTab(tabId, opts) {
        calls.push(["tabs.captureTab", tabId, opts]);
        return handlers.capture ? handlers.capture(tabId, opts) : "data:image/jpeg;base64,SHOT";
      },
    }),
    tabGroups: autoMock({
      async get(id) {
        const g = groups.get(id);
        if (!g) throw new Error(`No group with id: ${id}`);
        return { ...g };
      },
      async query(q = {}) {
        return [...groups.values()].filter((g) => Object.entries(q).every(([k, v]) => g[k] === v)).map((g) => ({ ...g }));
      },
    }),
    scripting: autoMock({
      async executeScript(details) {
        calls.push(["scripting.executeScript", details]);
        return (handlers.script || defaultScript)(details, defaultScript);
      },
    }),
    storage: autoMock({ local, session }),
    permissions: autoMock({ contains: async () => true }),
  };
  const chrome = autoMock(chromeImpl);
  FakeWebSocket.all = [];
  const ctx = context({
    ...(clock ? clock.globals() : {}),
    chrome,
    browser: chrome,
    WebSocket: FakeWebSocket,
    crypto: webcrypto,
    structuredClone,
    performance,
    Worker: options.Worker || class { constructor() { throw new Error("no workers here"); } },
    queueMicrotask,
    Promise,
  });
  ctx.self = ctx;
  ctx.addEventListener = () => {};
  // The background's scripts, as the manifest lists them.
  for (const f of BACKGROUND_SCRIPTS) vm.runInContext(f === "background.js" ? bg : readExt(f), ctx, { filename: f });
  vm.runInContext(EXPORTS, ctx, { filename: "exports.js" });
  const B = ctx.__bg;
  await B.stateReady;
  if (clock) await clock.flush();
  const ws = FakeWebSocket.all[0];
  const world = {
    ctx, bg: B, clock, tabs, groups, local, session, calls, handlers, ws, chrome: chromeImpl,
    // Opens the connection to the server, as if it said hello with `version`.
    open(version = B.EXTENSION_VERSION) {
      ws.readyState = 1;
      if (version !== undefined) ws.onmessage({ data: JSON.stringify({ type: "server_hello", version }) });
    },
    sent: () => ws.sent,
    // The messages for request `id`.
    answers: (id) => ws.sent.filter((m) => m.id === id),
    // Makes tab ids Claude's own (in a "Claude" group) or shared.
    own(...ids) { for (const id of ids) B.ownTabs.add(id); },
    share(...ids) { for (const id of ids) B.sharedTabs.add(id); },
    // A tool handler for this test (not one of the real tools).
    tool(name, fn) { B.toolHandlers[name] = fn; },
    async settle(ms = 0) {
      if (clock) await clock.advance(ms);
      else await new Promise((r) => setTimeout(r, ms));
    },
  };
  return world;
}

// A group named "Claude" in window 1 with the given tabs as Claude's own, plus
// shared tabs; enough for tabControl to say "own" or "shared".
export async function loadWithTabs({ own = [], shared = [], other = [], ...rest } = {}) {
  const tabs = [
    ...own.map((id, i) => ({ id, windowId: 1, groupId: 7, index: i, active: i === 0 })),
    ...shared.map((id, i) => ({ id, windowId: 2, groupId: -1, index: i })),
    ...other.map((id, i) => ({ id, windowId: 2, groupId: -1, index: 10 + i })),
    ...(rest.tabs || []),
  ];
  const w = await loadBackground({
    ...rest,
    tabs,
    groups: [{ id: 7, title: "Claude", color: "orange", windowId: 1 }, ...(rest.groups || [])],
    local: { claudeGroupId: 7, ...(rest.local || {}) },
    session: { sharedTabIds: shared, ...(rest.session || {}) },
  });
  return w;
}
