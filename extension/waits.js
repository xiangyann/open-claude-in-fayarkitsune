// Waiting: for the page (wait_for), for the user (request_user_action), and the
// user stopping Claude (the Stop button on the glow). Also the sites the user
// blocked (lib/blocked-sites.js). Loaded after background.js, whose globals it
// uses: toolHandlers, runningRequests, stopReason, …

// --- Sites the user blocked ---

// What still works in a tab showing a blocked site: leaving it, closing it,
// giving it back, and showing it to the user.
const TOOLS_ON_BLOCKED_SITES = new Set(["navigate", "tabs_close_mcp", "tabs_release", "set_tab_focus"]);
const blockedSitesReady = loadBlockedSites();
chrome.storage.onChanged.addListener((changes, area) => {
  if (area === "local" && changes[BLOCKED_SITES_KEY]) blockedSites = cleanBlockedSites(changes[BLOCKED_SITES_KEY].newValue);
});

// --- The Stop button ---
// On the glow while Claude works in a tab (see content.js). Pressed, the calls
// running in that tab stop where they are (like a cancel), and say the user
// stopped them. Pressed while nothing runs there (the glow lingers a few
// seconds), the next call in the tab is the one stopped.

const STOP_HOLD_MS = 30000;
const stoppedTabs = new Map(); // tabId -> when Stop was pressed with nothing running there
const userPlaybacks = new Map(); // tabId -> the request of a profile the user plays there (profiles.js)

function stopTab(tabId) {
  let running = 0;
  for (const request of [...runningRequests.values(), ...userPlaybacks.values()]) {
    if (request.tabId !== tabId && request.playbackTab !== tabId) continue;
    request.cancelled = true;
    request.stoppedByUser = true;
    request.wake?.();
    running++;
  }
  if (running) stoppedTabs.delete(tabId);
  else stoppedTabs.set(tabId, Date.now());
  debugEvent("tool", tabId, `the user pressed Stop${running ? "" : " (nothing was running)"}`);
  setGlow(tabId, "remove");
}

function takeStop(tabId) {
  const at = stoppedTabs.get(tabId);
  stoppedTabs.delete(tabId);
  return at !== undefined && Date.now() - at < STOP_HOLD_MS;
}

function stoppedText(tabId, running) {
  const what = running
    ? `The user pressed Stop in tab ${tabId} while this was running, so it stopped there; part of it may have been done.`
    : `The user pressed Stop in tab ${tabId}, so this wasn't done.`;
  return `${what} Stop what you're doing, and ask the user how to go on before acting in this tab again.`;
}

chrome.runtime.onMessage.addListener((msg, sender) => {
  if (msg?.type !== "userStop" || !sender.tab || sender.frameId !== 0) return;
  stateReady.then(() => stopTab(sender.tab.id));
});

// Waits up to ms, waking early when the request is stopped or cancelled.
function waitFor(request, ms) {
  return new Promise((resolve) => {
    const timer = setTimeout(done, Math.max(0, ms));
    function done() {
      clearTimeout(timer);
      if (request.wake === done) request.wake = null;
      resolve();
    }
    request.wake = done;
    if (request.cancelled) done();
  });
}

const clampNumber = (value, fallback, min, max) => {
  const n = Number(value);
  return Number.isFinite(n) ? Math.min(Math.max(n, min), max) : fallback;
};

const secondsSince = (started) => Math.round((Date.now() - started) / 1000);

// --- wait_for ---
// A JavaScript check, run as javascript_tool runs it, again and again until
// it returns something. From here rather than in the page: it carries on
// through a reload or a navigation, and a background tab's slowed timers
// don't slow it.

const WAIT_DEFAULT_S = 120;
const WAIT_MAX_S = 600;
const WAIT_CHECK_MS = 10000; // one check gets this long at most

// Nothing yet: undefined, null, false, 0, "", [] and {}.
function emptyOutcome(outcome) {
  const packed = outcome?.ok;
  if (!packed || packed.undefined) return true;
  const value = packed.value;
  if (value === null || value === false || value === 0 || value === "") return true;
  if (Array.isArray(value)) return value.length === 0;
  if (typeof value === "object") return Object.keys(value).length === 0;
  return false;
}

toolHandlers.wait_for = async function (args, control, request) {
  const { tabId, text } = args;
  if (typeof text !== "string" || !text.trim()) return errorResult("Error: text (the check to run) is required.");
  const changed = args.until === "changed";
  const seconds = clampNumber(args.timeout, WAIT_DEFAULT_S, 1, WAIT_MAX_S);
  const interval = clampNumber(args.interval, 1, 0.25, 60) * 1000;
  const started = Date.now();
  const end = Math.min(started + seconds * 1000, request.deadline - 2000);
  let first = null;
  let checks = 0;
  let lastFailure = "";
  for (;;) {
    const reason = stopReason(tabId, request);
    if (reason) {
      if (request.stoppedByUser) throw new Error(reason);
      return errorResult(`Error: ${reason}, after ${secondsSince(started)} s of waiting (${checks} checks).`);
    }
    const checkEnd = Math.min(Date.now() + WAIT_CHECK_MS, request.deadline - 1000);
    let outcome;
    try {
      outcome = await Promise.race([runJavascript(tabId, text, checkEnd), sleep(Math.max(0, checkEnd - Date.now())).then(() => null)]);
    } catch (e) {
      // The page being replaced (a reload, a navigation): the next check runs
      // in the new one.
      outcome = { failed: errorText(e) };
    }
    checks++;
    if (outcome?.thrown !== undefined) {
      return errorResult(
        `Error: the check threw after ${secondsSince(started)} s (${checks} checks): ${redactErrorText(outcome.thrown)}. A check must not throw while there's nothing yet: use optional chaining (?.) and return nothing instead.`
      );
    }
    if (!outcome || outcome.timedOut) {
      lastFailure = `a check didn't finish within ${WAIT_CHECK_MS / 1000} s`;
    } else if (outcome.failed) {
      lastFailure = outcome.failed;
    } else if (!changed) {
      if (!emptyOutcome(outcome)) {
        const found = formatJavascriptOutcome(outcome);
        found.content[0].text = `After ${secondsSince(started)} s (${checks} checks):\n${found.content[0].text}`;
        return found;
      }
    } else {
      const key = JSON.stringify(outcome.ok ?? null);
      if (first === null) {
        first = { key, outcome };
      } else if (key !== first.key) {
        const before = formatJavascriptOutcome(first.outcome).content[0].text;
        const now = formatJavascriptOutcome(outcome).content[0].text;
        return textResult(`Changed after ${secondsSince(started)} s (${checks} checks).\nAt first: ${before}\nNow: ${now}`);
      }
    }
    // (The last check at the end itself: a short timeout gets its full time.)
    if (Date.now() >= end) break;
    await waitFor(request, Math.min(interval, end - Date.now()));
  }
  const what = changed ? (first ? "returned the same as at first" : "never ran") : "returned nothing";
  return textResult(
    `Timed out: after ${secondsSince(started)} s (${checks} checks) the check still ${what}${lastFailure ? `; the last check failed: ${lastFailure}` : ""}. Call wait_for again to keep waiting.`
  );
};

// --- request_user_action ---
// The user's turn: Claude outlines an element and says what it needs (solve a
// CAPTCHA, type a password), and waits while the user does it with their own
// mouse and keyboard. Claude learns how it ended, never what was typed.

const ASK_DEFAULT_S = 300;
const pendingAsks = new Map(); // id -> { tabId, resolve }

chrome.runtime.onMessage.addListener((msg, sender) => {
  if (msg?.type !== "userAnswer" || !sender.tab) return;
  const ask = pendingAsks.get(msg.id);
  if (!ask || ask.tabId !== sender.tab.id) return;
  if (["done", "cant", "clicked"].includes(msg.outcome)) ask.resolve({ outcome: msg.outcome });
});

toolHandlers.request_user_action = async function (args, control, request) {
  const { tabId } = args;
  const message = String(args.message ?? "").replace(/\s+/g, " ").trim().slice(0, 300);
  if (!message) return errorResult("Error: message is required: say what the user should do.");
  const seconds = clampNumber(args.timeout, ASK_DEFAULT_S, 5, WAIT_MAX_S);
  const started = Date.now();
  const end = Math.min(started + seconds * 1000, request.deadline - 2000);
  const frameId = args.ref ? refFrame(args.ref) : 0;
  const startUrl = control.tab.url;
  const id = crypto.randomUUID();
  let settle;
  const answered = new Promise((resolve) => {
    settle = resolve;
    pendingAsks.set(id, { tabId, resolve });
  });
  // The page loading something else (a sign-in form sent), or the tab going.
  const updated = (updatedId, info, tab) => {
    if (updatedId === tabId && info.status === "loading") settle({ outcome: "navigated", url: info.url || tab.url });
  };
  const removed = (removedId) => removedId === tabId && settle({ outcome: "closed" });
  chrome.tabs.onUpdated.addListener(updated);
  chrome.tabs.onRemoved.addListener(removed);
  let shownUI = false;
  try {
    // Where the user can see it: the tab selected, its window in front.
    await chrome.tabs.update(tabId, { active: true });
    await chrome.windows.update(control.tab.windowId, { focused: true }).catch(() => {});
    // Their turn: the page's dialogs are theirs to answer meanwhile.
    await callPageHooks(tabId, { answerUntil: 0, report: false });
    const resp = await sendContentMessage(
      tabId,
      { type: "askUser", id, ref: args.ref || null, message, endOnClick: Boolean(args.end_on_click) },
      stepTimeout(request),
      frameId
    );
    if (!resp || resp.error) return errorResult(`Error: ${String(resp?.error || "the page didn't show the request").replace(/\.$/, "")}.`);
    shownUI = true;
    debugEvent("tool", tabId, `waiting for the user${args.ref ? ` at ${args.ref}` : ""}`);
    // Until they answer, the page moves on, the time is up, or the call stops.
    const watch = (async () => {
      while (Date.now() < end && !stopReason(tabId, request)) await waitFor(request, Math.min(1000, end - Date.now()));
      return { outcome: stopReason(tabId, request) ? "stopped" : "timeout" };
    })();
    const { outcome, url } = await Promise.race([answered, watch]);
    const after = `after ${secondsSince(started)} s`;
    // Firefox says a tab is loading before it has the new address: wait a
    // moment for it.
    let loading = url && url !== startUrl ? url : null;
    for (let i = 0; outcome === "navigated" && !loading && i < 15; i++) {
      await sleep(100);
      const now = (await chrome.tabs.get(tabId).catch(() => null))?.url;
      if (now && now !== startUrl) loading = now;
    }
    switch (outcome) {
      case "done":
        return textResult(`The user pressed Done ${after}. Take a screenshot or read the page to see where things stand.`);
      case "clicked":
        return textResult(`The user clicked the outlined element ${after}. Take a screenshot or read the page to see where things stand.`);
      case "cant":
        return textResult(`The user pressed "Can't" ${after}: they couldn't or didn't want to do it. Ask them in the conversation how to go on.`);
      case "navigated":
        return textResult(`The page started loading ${loading || "again (the same address)"} ${after}, while the user was acting: they may have finished (a form sent, say). Take a screenshot to check.`);
      case "closed":
        return errorResult(`Tab ${tabId} was closed ${after}, while waiting for the user.`);
      case "timeout":
        return textResult(`No answer from the user within ${secondsSince(started)} s; the request was taken down. Ask them in the conversation whether they're done.`);
      default: {
        const reason = stopReason(tabId, request) || "the call stopped";
        if (request.stoppedByUser) throw new Error(reason);
        return errorResult(`Error: ${reason}, ${after} of waiting for the user.`);
      }
    }
  } finally {
    pendingAsks.delete(id);
    chrome.tabs.onUpdated.removeListener(updated);
    chrome.tabs.onRemoved.removeListener(removed);
    if (shownUI) sendContentMessage(tabId, { type: "askUserDone", id }, 2000, frameId).catch(() => {});
    // Dialogs are answered for Claude again, as before.
    const { kind } = await tabControl(tabId).catch(() => ({ kind: null }));
    if (kind) callPageHooks(tabId, { answerUntil: dialogDeadline(tabId, kind), report: false }).catch(() => {});
  }
};
