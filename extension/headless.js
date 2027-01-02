// Headless browsing: a second Firefox without a window, which the MCP server
// starts for one Claude session (host/headless.js) and which runs a copy of
// this extension. In the user's Firefox, this file tells the server whether
// the user switched it on, and gives it the extension's files for that copy.
// In the copy (HEADLESS, lib/server.js), it closes that Firefox once its
// server is gone. Loaded after background.js, whose globals it uses.

// Every file of the extension but lib/server.js, which the server writes.
const EXTENSION_FILES = [
  "manifest.json",
  "background.js", "content.js", "headless.js", "profiles.js", "waits.js",
  "options.html", "options.js", "popup.html", "popup.js", "setup.html", "setup.js", "share.html", "share.js",
  "icons/icon16.png", "icons/icon48.png", "icons/icon128.png",
  "lib/blocked-sites.js", "lib/gif.js", "lib/headless-setting.js", "lib/js-source.js", "lib/keys.js",
  "lib/page-hooks.js", "lib/pattern-worker.js", "lib/redact.js", "lib/version.js",
];

// --- In the user's Firefox: asked by the server, not tools Claude sees ---
// (Their answers aren't text, so nothing in them is taken for a secret.)

toolHandlers.headless_state = async () => {
  await Promise.all([stateReady, blockedSitesReady]);
  const userScripts = await chrome.permissions.contains({ permissions: ["userScripts"] }).catch(() => false);
  return { content: [{ type: "headless_state", ...(await loadHeadless()), blockedSites, config: configForAll, userScripts }] };
};

toolHandlers.headless_files = async () => {
  if (!(await loadHeadless()).on) return errorResult("Error: headless browsing is switched off.");
  const files = await Promise.all(EXTENSION_FILES.map(async (path) => {
    const response = await fetch(chrome.runtime.getURL(path));
    return { path, data: bytesToBase64(new Uint8Array(await response.arrayBuffer())) };
  }));
  return { content: [{ type: "headless_files", files }] };
};

// What the user answered in the session, for the next times.
toolHandlers.headless_remember = async ({ permission, profile }) => {
  const now = await loadHeadless();
  if (!now.on) return errorResult("Error: headless browsing is switched off.");
  await chrome.storage.local.set({
    [HEADLESS_KEY]: cleanHeadless({ ...now, ...(permission === undefined ? {} : { permission }), ...(profile === undefined ? {} : { profile }) }),
  });
  return textResult("Kept.");
};

// Switched off, or a site blocked: headless browsers already running follow
// at once. Said on connecting too, for a change made while disconnected.
async function tellHeadless() {
  if (HEADLESS) return;
  const { on } = await loadHeadless();
  const { [BLOCKED_SITES_KEY]: stored } = await chrome.storage.local.get(BLOCKED_SITES_KEY);
  postToServer({ type: "headless_changed", on, blockedSites: cleanBlockedSites(stored) });
}

chrome.storage.onChanged.addListener((changes, area) => {
  if (area === "local" && (changes[HEADLESS_KEY] || changes[BLOCKED_SITES_KEY])) tellHeadless().catch(() => {});
});

// --- In the headless Firefox ---

// The user changed the blocked sites meanwhile (from the server).
function takeHeadlessSettings(msg) {
  if (HEADLESS) blockedSites = cleanBlockedSites(msg.blockedSites);
}

// Its server is gone (the session was ended by force, say): nobody can close
// this Firefox anymore, or see it. It ends with its last window. (On macOS it
// may stay: the next server to start one ends it, see endOrphan there.)
const HEADLESS_ALONE_MS = 15000;

function quitIfAlone() {
  if (!HEADLESS) return;
  setTimeout(async () => {
    if (serverSocket?.readyState === WebSocket.OPEN) return;
    for (const { id } of await chrome.windows.getAll()) chrome.windows.remove(id).catch(() => {});
  }, HEADLESS_ALONE_MS);
}
