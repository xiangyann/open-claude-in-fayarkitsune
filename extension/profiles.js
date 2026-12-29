// Profiles: a flow done once in a tab, recorded, and played back later in one
// go. The user records their own with the toolbar popup (Record, then Stop)
// and plays them there; Claude lists and plays them with record_profile, and
// can save one from what it just did in a tab. Each step that acts on an
// element keeps an anchor (its role, name and where it was: see anchorOf in
// content.js) instead of a point or a ref, and playing finds the element again
// by it, waiting for it, and stops at the first step it can't match.
// Loaded after background.js and waits.js, whose globals it uses.

const PROFILES_KEY = "profiles"; // storage.local: the saved profiles
const RECORDING_KEY = "profileRecording"; // storage.session: the recording going on
const CLAUDE_STEPS_KEY = "claudeSteps"; // storage.session: what Claude did, by tab
const MAX_PROFILES = 100;
const MAX_STEPS = 200;
const MAX_CLAUDE_STEPS = 60; // kept for each tab
const STEP_WAIT_MS = 6000; // a step waits this long for its element
const USER_PLAY_MS = 600000; // a profile the user plays gets this long
const NAVIGATION_AFTER_STEP_MS = 2500; // a page load sooner than this after a step came from it

let recording = null; // { tabId, startUrl, steps, startedAt, lastStepAt }
const claudeSteps = new Map(); // tabId -> [{ session, url, step }]

const profilesReady = (async () => {
  try {
    const { [RECORDING_KEY]: rec, [CLAUDE_STEPS_KEY]: steps } = await chrome.storage.session.get([RECORDING_KEY, CLAUDE_STEPS_KEY]);
    if (rec && typeof rec.tabId === "number" && Array.isArray(rec.steps)) recording = rec;
    for (const [tabId, list] of Array.isArray(steps) ? steps : []) {
      if (typeof tabId === "number" && Array.isArray(list)) claudeSteps.set(tabId, list);
    }
  } catch {
    // (Nothing kept: nothing recording.)
  }
})();

const saveRecording = () => chrome.storage.session.set({ [RECORDING_KEY]: recording }).catch(() => {});
const saveClaudeSteps = () => chrome.storage.session.set({ [CLAUDE_STEPS_KEY]: [...claudeSteps] }).catch(() => {});

// --- Steps and profiles as stored ---
// Steps come from content scripts and from storage that an import filled:
// only known shapes, with bounded strings, are kept.

const text = (value, max) => (typeof value === "string" ? value.slice(0, max) : undefined);

function cleanAnchor(anchor) {
  if (!anchor || typeof anchor !== "object") return null;
  const out = {
    role: text(anchor.role, 40) || "",
    name: text(anchor.name, 200) || "",
    tag: (text(anchor.tag, 40) || "").toLowerCase(),
    css: text(anchor.css, 600) || "",
  };
  if (text(anchor.text, 200)) out.text = text(anchor.text, 200);
  if (text(anchor.type, 40)) out.type = text(anchor.type, 40);
  if (Number.isInteger(anchor.nth) && anchor.nth > 0 && anchor.nth < 1000) out.nth = anchor.nth;
  return out.tag ? out : null;
}

const CLICK_STEPS = new Set(["left_click", "double_click", "right_click", "triple_click"]);

function cleanStep(step) {
  if (!step || typeof step !== "object") return null;
  const { action } = step;
  if (action === "navigate") {
    const url = text(step.url, 4000);
    return url && /^https?:\/\//i.test(url) ? { action, url } : null;
  }
  const target = cleanAnchor(step.target);
  if (CLICK_STEPS.has(action)) return target ? { action, target } : null;
  if (action === "fill" || action === "type") {
    if (!target) return null;
    if (step.sensitive) return { action, target, sensitive: true };
    const key = action === "fill" ? "value" : "text";
    const value = text(step[key], 10000);
    return value === undefined ? null : { action, target, [key]: value };
  }
  if (action === "key") {
    const key = text(step.key, 200);
    if (!key) return null;
    const repeat = Number.isInteger(step.repeat) && step.repeat > 1 ? Math.min(step.repeat, 100) : undefined;
    return { action, key, ...(repeat ? { repeat } : {}), ...(target ? { target } : {}) };
  }
  return null;
}

function cleanProfile(profile) {
  if (!profile || typeof profile !== "object") return null;
  const name = text(profile.name, 80)?.trim();
  const steps = Array.isArray(profile.steps) ? profile.steps.map(cleanStep).filter(Boolean).slice(0, MAX_STEPS) : [];
  if (!name || !steps.length) return null;
  return {
    id: text(profile.id, 60) || crypto.randomUUID(),
    name,
    description: text(profile.description, 300)?.trim() || "",
    by: profile.by === "claude" ? "claude" : "user",
    created: Number.isFinite(profile.created) ? profile.created : Date.now(),
    steps,
  };
}

async function readProfiles() {
  try {
    const { [PROFILES_KEY]: list } = await chrome.storage.local.get(PROFILES_KEY);
    return Array.isArray(list) ? list.map(cleanProfile).filter(Boolean) : [];
  } catch {
    return [];
  }
}

async function writeProfiles(list) {
  await chrome.storage.local.set({ [PROFILES_KEY]: list.slice(0, MAX_PROFILES) });
}

// A profile by name (case and spaces don't matter).
const sameName = (a, b) => a.trim().toLowerCase() === b.trim().toLowerCase();

// Saves a profile, in place of one of the same name and author (unless
// replace is false: an import doesn't replace what's there).
async function storeProfile(profile, { replace = true } = {}) {
  const list = await readProfiles();
  const clash = list.find((p) => sameName(p.name, profile.name));
  if (clash && !replace) return { error: `A profile is already called "${clash.name}".` };
  if (clash && clash.by !== profile.by) {
    return { error: `A profile ${clash.by === "user" ? "the user recorded" : "Claude saved"} is already called "${clash.name}": choose another name.` };
  }
  if (!clash && list.length >= MAX_PROFILES) return { error: `There are ${MAX_PROFILES} profiles already: the user can delete some in the toolbar popup.` };
  // (Saved again without a description: the one it had stays.)
  const kept = { ...profile, id: clash?.id || profile.id, description: profile.description || clash?.description || "" };
  await writeProfiles(clash ? list.map((p) => (p === clash ? kept : p)) : [...list, kept]);
  return { profile: kept, replaced: Boolean(clash) };
}

function startUrlOf(profile) {
  return profile.steps.find((s) => s.action === "navigate")?.url || "";
}

const hostOf = (url) => (URL.canParse(url) ? new URL(url).host : url);

function describeStep(step) {
  const what = step.target ? `${step.target.role || step.target.tag}${step.target.name ? ` "${step.target.name.slice(0, 60)}"` : step.target.text ? ` "${step.target.text.slice(0, 60)}"` : ""}` : "";
  switch (step.action) {
    case "navigate": return `go to ${step.url}`;
    case "left_click": return `click ${what}`;
    case "double_click": return `double-click ${what}`;
    case "right_click": return `right-click ${what}`;
    case "triple_click": return `triple-click ${what}`;
    case "fill": return `fill in ${what}${step.sensitive ? " (the user's own input)" : ""}`;
    case "type": return `type into ${what}${step.sensitive ? " (the user's own input)" : ""}`;
    case "key": return `press ${step.key}${step.repeat ? ` ×${step.repeat}` : ""}${what ? ` in ${what}` : ""}`;
    default: return step.action;
  }
}

// --- Recording the user ---

// Recording and playing from the popup work only in tabs Claude can use (its
// group, or shared), like everything else the add-on does in a page.
const NOT_SHARED = "This tab isn't shared with Claude: share it first (Share this tab, or right-click the tab: Share Tab with Claude).";

function setRecordingBadge(tabId, on) {
  chrome.action.setBadgeText({ tabId, text: on ? "REC" : null }).catch(() => {});
  if (on) chrome.action.setBadgeBackgroundColor({ tabId, color: "#d70022" }).catch(() => {});
}

async function startRecording(tabId) {
  await profilesReady;
  if (recording) return { error: "Another recording is going on: stop it first." };
  const tab = await chrome.tabs.get(tabId).catch(() => null);
  if (!tab || !/^https?:\/\//i.test(tab.url || "")) return { error: "Only web pages can be recorded: open one in this tab first." };
  if (!isControlledNow(tabId)) return { error: NOT_SHARED };
  recording = { tabId, steps: [{ action: "navigate", url: tab.url }], startedAt: Date.now(), lastStepAt: Date.now() };
  await saveRecording();
  setRecordingBadge(tabId, true);
  chrome.tabs.sendMessage(tabId, { type: "record", on: true }, { frameId: 0 }).catch(() => {});
  return { ok: true };
}

async function stopRecording({ save, name, description }) {
  await profilesReady;
  if (!recording) return { error: "Nothing is being recorded." };
  const { tabId, steps } = recording;
  if (save) {
    const profile = cleanProfile({ name, description, by: "user", steps });
    if (!profile) return { error: name?.trim() ? "Nothing was recorded but the start page." : "Give the profile a name." };
    if (profile.steps.length < 2) return { error: "Nothing was recorded but the start page." };
    const stored = await storeProfile(profile);
    if (stored.error) return stored;
  }
  recording = null;
  await saveRecording();
  setRecordingBadge(tabId, false);
  chrome.tabs.sendMessage(tabId, { type: "record", on: false }, { frameId: 0 }).catch(() => {});
  return { ok: true };
}

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (!sender.tab || sender.frameId !== 0) return;
  if (msg?.type === "recordingState") {
    profilesReady.then(() => sendResponse({ recording: recording?.tabId === sender.tab.id }));
    return true;
  }
  if (msg?.type === "recordStep") {
    profilesReady.then(() => {
      if (recording?.tabId !== sender.tab.id || recording.steps.length >= MAX_STEPS) return;
      // (Unshared while it records: paused until it's shared again.)
      if (!isControlledNow(sender.tab.id)) return;
      const step = cleanStep(msg.step);
      if (!step) return;
      // A double-click's two clicks become the one step.
      if (step.action === "double_click") {
        const last = recording.steps.at(-1);
        if (last?.action === "left_click" && last.target.css === step.target.css) recording.steps.pop();
      }
      // A field filled in again: the last value is the one.
      const last = recording.steps.at(-1);
      if (step.action === "fill" && last?.action === "fill" && last.target.css === step.target.css) recording.steps.pop();
      recording.steps.push(step);
      recording.lastStepAt = Date.now();
      saveRecording();
    });
  }
});

// A page the user opened (the address bar, a bookmark), not one a recorded
// step loaded.
chrome.tabs.onUpdated.addListener((tabId, info) => {
  if (!info.url || recording?.tabId !== tabId || !isControlledNow(tabId)) return;
  if (Date.now() - recording.lastStepAt < NAVIGATION_AFTER_STEP_MS) return;
  if (!/^https?:\/\//i.test(info.url) || recording.steps.at(-1)?.url === info.url) return;
  if (recording.steps.length >= MAX_STEPS) return;
  recording.steps.push({ action: "navigate", url: info.url });
  recording.lastStepAt = Date.now();
  saveRecording();
});

chrome.tabs.onRemoved.addListener((tabId) => {
  if (claudeSteps.delete(tabId)) saveClaudeSteps();
});

// --- What Claude did (for record_profile's save) ---

// The focused element, where type and key go: { anchor, sensitive? }.
function focusAnchor(tabId) {
  return sendContentMessage(tabId, { type: "anchorOfFocus" }, 2000).catch(() => null);
}

// After a tool that set request.profileStep went well (see runInTab).
function noteClaudeStep(tabId, request) {
  const step = cleanStep(request.profileStep);
  if (!step) return;
  profilesReady.then(async () => {
    const url = (await chrome.tabs.get(tabId).catch(() => null))?.url || "";
    const list = [...(claudeSteps.get(tabId) || []), { session: request.session, url, step }].slice(-MAX_CLAUDE_STEPS);
    claudeSteps.set(tabId, list);
    saveClaudeSteps();
  });
}

// --- Playing ---

// The element a step is for, as a ref: waits for it to appear.
async function findStep(tabId, anchor, request) {
  const until = Math.min(Date.now() + STEP_WAIT_MS, request.deadline - 2000);
  let last = null;
  while (Date.now() < until) {
    const reason = stopReason(tabId, request);
    if (reason) return { error: reason };
    const left = until - Date.now();
    const resp = await sendContentMessage(tabId, { type: "findAnchor", anchor, waitMs: Math.min(left, 2000) }, left + 1000).catch(() => null);
    if (resp?.ref) return { ref: resp.ref };
    last = resp?.error || last;
    // (Not at once again: the page may be loading, its script not there yet,
    // or it answered before waiting.)
    await waitFor(request, Math.min(300, until - Date.now()));
  }
  return { error: last || `no element like ${describeStep({ action: "left_click", target: anchor }).slice(6)} appeared within ${STEP_WAIT_MS / 1000} s` };
}

const firstText = (result) => result?.content?.find((item) => item.type === "text")?.text || "";

// Runs a profile's steps in a tab, as the tools would, and says how far it
// got: { done } or { done, stoppedAt, why, needsUser? }.
async function playProfile(profile, tabId, request, control, values = {}) {
  const valueFor = (value) => (Object.hasOwn(values, value) ? String(values[value]) : value);
  const steps = profile.steps;
  for (let i = 0; i < steps.length; i++) {
    const step = steps[i];
    const reason = stopReason(tabId, request);
    if (reason) return { done: i, stoppedAt: i, why: reason };
    request.onStep?.(i, steps.length);
    // A site the user blocked is Claude's to keep away from, not the user's.
    if (!request.playbackTab) {
      const tab = await chrome.tabs.get(tabId).catch(() => null);
      const blocked = tab && blockedSiteOf(tab.url);
      if (blocked) return { done: i, stoppedAt: i, why: blockedSiteText(blocked, tabId).replace(/^Error: /, "") };
    }
    let result = null;
    if (step.action === "navigate") {
      result = await toolHandlers.navigate({ tabId, url: step.url }, control, request);
    } else {
      if ((step.action === "fill" || step.action === "type") && step.sensitive) {
        return { done: i, stoppedAt: i, needsUser: true, why: `this step needs the user's own input (${describeStep(step)}), which profiles don't keep` };
      }
      let ref = null;
      if (step.target) {
        const found = await findStep(tabId, step.target, request);
        if (found.error) return { done: i, stoppedAt: i, why: found.error };
        ref = found.ref;
      }
      if (CLICK_STEPS.has(step.action)) {
        result = await toolHandlers.computer({ tabId, action: step.action, ref }, control, request);
      } else if (step.action === "fill") {
        result = await toolHandlers.form_input({ tabId, ref, value: valueFor(step.value) }, control, request);
      } else {
        // Typing and keys go to the focused element: the step's own.
        if (ref) await sendContentMessage(tabId, { type: "focusRef", ref }, 2000).catch(() => null);
        result = step.action === "type"
          ? await toolHandlers.computer({ tabId, action: "type", text: valueFor(step.text) }, control, request)
          : await toolHandlers.computer({ tabId, action: "key", text: step.key, ...(step.repeat ? { repeat: step.repeat } : {}) }, control, request);
      }
    }
    if (result?.isError || /^Typed the first \d+ of|^Pressed \d+ of \d+ keys, then stopped/.test(firstText(result))) {
      return { done: i, stoppedAt: i, why: firstText(result).replace(/^Error: /, "") || "it failed" };
    }
  }
  return { done: steps.length };
}

function playedText(profile, outcome) {
  const total = profile.steps.length;
  if (outcome.stoppedAt === undefined) return `Played "${profile.name}": all ${total} steps.`;
  const at = outcome.stoppedAt;
  const doneText = at ? `Steps 1 to ${at} were done.` : "No step was done.";
  const next = outcome.needsUser
    ? "Ask the user to do this step themselves (request_user_action on that field, with a ref from find), then do the rest by hand."
    : "Look at the page (a screenshot) and do the rest by hand.";
  const rest = profile.steps.slice(at, at + 5).map((s, k) => `${at + k + 1}. ${describeStep(s)}`).join("\n");
  return `Stopped "${profile.name}" at step ${at + 1} of ${total}: ${outcome.why}. ${doneText} ${next}\nFrom there:\n${rest}${total - at > 5 ? "\n…" : ""}`;
}

// --- The user playing one (from the popup) ---

async function playForUser(profileId, tabId) {
  await profilesReady;
  if (userPlaybacks.has(tabId)) return { error: "A profile is already playing in this tab." };
  const profile = (await readProfiles()).find((p) => p.id === profileId);
  if (!profile) return { error: "That profile is gone." };
  const tab = await chrome.tabs.get(tabId).catch(() => null);
  if (!tab) return { error: "That tab is gone." };
  if (!isControlledNow(tabId)) return { error: NOT_SHARED };
  const request = {
    session: "user", serverVersion: null, resent: false, cancelled: false,
    deadline: Date.now() + USER_PLAY_MS, budget: USER_PLAY_MS, playbackTab: tabId, tabId,
    progress: { name: profile.name, step: 0, total: profile.steps.length },
  };
  request.onStep = (i, total) => {
    request.progress = { name: profile.name, step: i + 1, total };
    showPlaying();
  };
  const showPlaying = () => chrome.tabs.sendMessage(tabId, { type: "glow", mode: "show", label: `Playing "${profile.name}" (step ${request.progress.step} of ${request.progress.total})` }, { frameId: 0 }).catch(() => {});
  userPlaybacks.set(tabId, request);
  const keepGlowing = setInterval(showPlaying, 2000);
  (async () => {
    let outcome;
    try {
      outcome = await playProfile(profile, tabId, request, { tab, kind: ownTabs.has(tabId) ? "own" : "shared" });
    } catch (err) {
      outcome = { done: 0, stoppedAt: request.progress.step - 1, why: errorText(err) };
    } finally {
      clearInterval(keepGlowing);
      userPlaybacks.delete(tabId);
      setGlow(tabId, "remove");
    }
    lastUserPlay.set(tabId, { name: profile.name, text: request.stoppedByUser ? `Stopped "${profile.name}".` : playedForUser(profile, outcome), at: Date.now() });
  })();
  return { ok: true };
}

const lastUserPlay = new Map(); // tabId -> { name, text, at }: what the popup shows after

// How a playback went, for the popup (playedText is Claude's version: it
// also says what to do next).
function playedForUser(profile, outcome) {
  const total = profile.steps.length;
  if (outcome.stoppedAt === undefined) return `Played "${profile.name}": all ${total} steps.`;
  const at = outcome.stoppedAt;
  const why = outcome.needsUser
    ? `${describeStep(profile.steps[at])} needs your own input, which profiles don't keep. Do it yourself, then the rest`
    : outcome.why;
  return `Stopped "${profile.name}" at step ${at + 1} of ${total}: ${why}.`;
}

// --- record_profile (the tool) ---

toolHandlers.record_profile = async function (args, control, request) {
  await profilesReady;
  const profiles = await readProfiles();
  switch (args.action) {
    case "list": {
      if (!profiles.length) return textResult("No profiles saved yet. The user records one with the add-on's toolbar button (Record, then Stop); you can save one with action \"save\".");
      const lines = profiles.map((p) => {
        const values = p.steps.flatMap((s) => (s.action === "fill" ? [s.value] : s.action === "type" && s.text ? [s.text] : [])).filter(Boolean);
        const valuesNote = values.length ? `; values it fills in: ${values.slice(0, 8).map((v) => JSON.stringify(v.slice(0, 40))).join(", ")}` : "";
        const own = p.steps.some((s) => s.sensitive) ? "; needs the user for a password or code" : "";
        return `- "${p.name}" (${p.by === "user" ? "recorded by the user" : "saved by Claude"}, ${p.steps.length} steps, starts at ${hostOf(startUrlOf(p)) || "the current page"}${valuesNote}${own})${p.description ? `: ${p.description}` : ""}`;
      });
      return textResult(`Profiles (${profiles.length}):\n${lines.join("\n")}`);
    }
    case "play": {
      const name = String(args.name ?? "");
      const profile = profiles.find((p) => sameName(p.name, name));
      if (!profile) {
        return errorResult(`Error: there's no profile called "${name}". ${profiles.length ? `The profiles: ${profiles.map((p) => `"${p.name}"`).join(", ")}.` : "There are none yet."}`);
      }
      const values = args.values && typeof args.values === "object" ? args.values : {};
      const outcome = await playProfile(profile, args.tabId, request, control, values);
      request.profileStep = null; // (its last step isn't one of Claude's own to save)
      if (request.stoppedByUser) throw new Error("the user pressed Stop");
      const textOut = playedText(profile, outcome);
      return outcome.stoppedAt === undefined ? textResult(textOut) : errorResult(textOut);
    }
    case "save": {
      const name = String(args.name ?? "").trim();
      if (!name) return errorResult("Error: name is required to save a profile.");
      const mine = (claudeSteps.get(args.tabId) || []).filter((e) => e.session === request.session);
      // From the last page Claude went to with navigate; before any, the
      // page the first step was on.
      const from = mine.findLastIndex((e) => e.step.action === "navigate");
      const kept = mine.slice(Math.max(from, 0));
      if (!kept.length || (kept.length === 1 && kept[0].step.action === "navigate")) {
        return errorResult(`Error: nothing to save: you haven't clicked, typed or filled in anything in tab ${args.tabId} in this conversation${from >= 0 ? " since your last navigate there" : ""}.`);
      }
      const steps = kept.map((e) => e.step);
      if (steps[0].action !== "navigate" && /^https?:\/\//i.test(kept[0].url)) steps.unshift({ action: "navigate", url: kept[0].url });
      const profile = cleanProfile({ name, description: args.description, by: "claude", steps });
      if (!profile) return errorResult("Error: those steps can't be saved as a profile.");
      const stored = await storeProfile(profile);
      if (stored.error) return errorResult(`Error: ${stored.error}`);
      const listing = profile.steps.map((s, i) => `${i + 1}. ${describeStep(s)}`).join("\n");
      return textResult(`${stored.replaced ? "Replaced" : "Saved"} the profile "${profile.name}" (${profile.steps.length} steps):\n${listing}`);
    }
    default:
      return errorResult(`Error: action must be "list", "play" or "save".`);
  }
};

// --- The toolbar popup ---

function fromExtensionPage(sender) {
  return sender.id === chrome.runtime.id && typeof sender.url === "string" && sender.url.startsWith(chrome.runtime.getURL(""));
}

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (!msg?.type?.startsWith?.("profiles:") || !fromExtensionPage(sender)) return;
  (async () => {
    await profilesReady;
    switch (msg.type) {
      case "profiles:state": {
        const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
        const profiles = await readProfiles();
        const playing = tab && userPlaybacks.get(tab.id);
        return {
          tab: tab ? { id: tab.id, url: tab.url || "", title: tab.title || "", claude: isControlledNow(tab.id), shared: sharedTabs.has(tab.id) && !ownTabs.has(tab.id), shareable: isShareableUrl(tab.url) } : null,
          recording: recording ? { tabId: recording.tabId, steps: recording.steps.length, here: recording.tabId === tab?.id, paused: !isControlledNow(recording.tabId) } : null,
          playing: playing ? playing.progress : null,
          lastPlay: tab ? lastUserPlay.get(tab.id) || null : null,
          profiles: profiles.map((p) => ({ id: p.id, name: p.name, description: p.description, by: p.by, created: p.created, steps: p.steps.length, start: hostOf(startUrlOf(p)) })),
        };
      }
      case "profiles:record":
        return startRecording(msg.tabId);
      case "profiles:stopRecording":
        return stopRecording(msg);
      case "profiles:play":
        lastUserPlay.delete(msg.tabId);
        return playForUser(msg.id, msg.tabId);
      case "profiles:share": {
        // The user's own click in the popup, as with the tab's menu.
        if (isControlledNow(msg.tabId)) return { ok: true };
        const added = await shareTabs([msg.tabId]);
        return added.length ? { ok: true } : { error: "This tab can't be shared (only web pages can)." };
      }
      case "profiles:unshare":
        // (Not for tabs in Claude's group: the tab's menu moves those out.)
        await unshareTab(msg.tabId);
        return { ok: true };
      case "profiles:openSetup":
        await openSetupPage();
        return { ok: true };
      case "profiles:stopPlaying":
        stopTab(msg.tabId);
        return { ok: true };
      case "profiles:delete": {
        const list = await readProfiles();
        await writeProfiles(list.filter((p) => p.id !== msg.id));
        return { ok: true };
      }
      case "profiles:export": {
        const list = await readProfiles();
        const chosen = msg.id ? list.filter((p) => p.id === msg.id) : list;
        return { json: JSON.stringify({ format: "open-claude-in-fayarkitsune profiles", version: 1, profiles: chosen }, null, 2) };
      }
      case "profiles:import": {
        let data;
        try {
          data = JSON.parse(String(msg.json ?? ""));
        } catch {
          return { error: "That isn't a profiles file (not JSON)." };
        }
        const incoming = (Array.isArray(data?.profiles) ? data.profiles : []).map(cleanProfile).filter(Boolean);
        if (!incoming.length) return { error: "No profiles found in that file." };
        let added = 0;
        let skipped = 0;
        for (const profile of incoming) {
          const stored = await storeProfile({ ...profile, id: crypto.randomUUID() }, { replace: false });
          if (stored.error) skipped++;
          else added++;
        }
        return { added, skipped };
      }
      default:
        return { error: "unknown request" };
    }
  })().then(sendResponse, (err) => sendResponse({ error: errorText(err) }));
  return true;
});
