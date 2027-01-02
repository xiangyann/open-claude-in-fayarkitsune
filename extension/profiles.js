// Profiles: a flow done once in a tab, recorded, and played back later in one
// go. The user records their own with the toolbar popup (Record, then Stop)
// and plays them there; Claude lists and plays them with record_profile, and
// can save one from what it just did in a tab. Each step that acts on an
// element keeps an anchor (its role, name and where it was: see anchorOf in
// content.js) instead of a point or a ref, and playing finds the element again
// by it, waiting for it, and stops at the first step it can't match.
// Loaded after background.js and waits.js, whose globals it uses.

const PROFILES_KEY = "profiles"; // storage.local: the saved profiles
const RECORDING_KEY = "profileRecording"; // storage.local: the recording going on
const CLAUDE_STEPS_KEY = "claudeSteps"; // storage.session: what Claude did, by tab
const MAX_PROFILES = 100;
const MAX_STEPS = 200;
const MAX_CLAUDE_STEPS = MAX_STEPS - 1; // kept for each tab (a profile's start page is one more)
const MAX_VALUE = 10000; // a longer text isn't kept
const MAX_URL = 4000; // nor a longer address
const STEP_WAIT_MS = 6000; // a step waits this long for its element
const LIST_WAIT_MS = 1000; // before an arrow key in a field just filled in: its suggestions come
const QUESTION_WAIT_MS = 3000; // a step's questions (confirm, prompt) come within this
const MAX_REACTION_MS = 10000; // the page gets this long at most to answer the step before
const TYPING_GAP_MS = 3000; // letters pressed faster than this outside a field are a text, not shortcuts
const USER_PLAY_MS = 600000; // a profile the user plays gets this long

let recording = null; // { tabId, steps, startedAt, full?, … }: the others, something was left out (LEFT_OUT); tabId -1, its tab went with a restart
const claudeSteps = new Map(); // tabId -> [{ session, url, step, drag?, back?, cut? }]: step null, in a frame, or a drag; back, by going back or forward; cut, older ones were dropped

const profilesReady = (async () => {
  try {
    const { [RECORDING_KEY]: rec } = await chrome.storage.local.get(RECORDING_KEY);
    const { [CLAUDE_STEPS_KEY]: steps } = await chrome.storage.session.get(CLAUDE_STEPS_KEY);
    if (rec && typeof rec.tabId === "number" && Array.isArray(rec.steps)) recording = rec;
    for (const [tabId, list] of Array.isArray(steps) ? steps : []) {
      if (typeof tabId === "number" && Array.isArray(list)) claudeSteps.set(tabId, list);
    }
  } catch {
    // (Nothing kept: nothing recording.)
  }
})();

// (In storage.local: an update of the add-on empties storage.session.)
const saveRecording = () => chrome.storage.local.set({ [RECORDING_KEY]: recording }).catch(() => {});
const saveClaudeSteps = () => chrome.storage.session.set({ [CLAUDE_STEPS_KEY]: [...claudeSteps] }).catch(() => {});

// After Firefox was closed, another tab may have the number of the one that
// was recorded: what's recorded can still be saved, but it doesn't go on.
chrome.runtime.onStartup.addListener(async () => {
  await profilesReady;
  if (!recording) return;
  const { tabId } = recording;
  recording.tabId = -1;
  saveRecording();
  if (tabId >= 0) endRecordingIn(tabId);
});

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
    // (Cut, it could lead somewhere else.)
    css: typeof anchor.css === "string" && anchor.css.length <= 2000 ? anchor.css : "",
  };
  if (text(anchor.text, 200)) out.text = text(anchor.text, 200);
  if (text(anchor.type, 40)) out.type = text(anchor.type, 40);
  if (Number.isInteger(anchor.nth) && anchor.nth > 0 && anchor.nth < 1000) out.nth = anchor.nth;
  if (anchor.hidden === true) out.hidden = true;
  if (text(anchor.row, 500)) out.row = text(anchor.row, 500);
  if (out.row && anchor.alone === true) out.alone = true;
  return out.tag ? out : null;
}

const CLICK_STEPS = new Set(["left_click", "double_click", "right_click", "triple_click"]);

const ANSWERS = new Set(["ok", "cancel", "text"]); // to a page's confirm or prompt; text: one the user typed
const SWITCHED = new Set(["true", "false"]); // what a click or a key on a switch left it at
const MODIFIER_KEYS = ["ctrl", "alt", "shift", "meta"];

// Besides what a step does, what playing it needs to know: wait, how long
// the page took to answer the step before (see letPageReact); hover and
// scroll, what brought its element up (see findStep); answers to the page's
// questions, with the questions, and how many of them (onNext, the last ones)
// were asked by the page it led to.
function cleanStep(step) {
  const out = cleanAction(step);
  if (!out) return null;
  if (step.wait === "page" || (step.wait >= 100 && step.wait <= MAX_REACTION_MS)) out.wait = step.wait;
  const hover = cleanAnchor(step.hover);
  if (hover) out.hover = hover;
  if (Number.isFinite(step.scroll?.top)) {
    const target = cleanAnchor(step.scroll.target);
    out.scroll = { top: step.scroll.top, ...(target ? { target } : {}) };
  }
  const given = (Array.isArray(step.answers) ? step.answers : []).map((answer, i) => [answer, text(step.questions?.[i], 200) ?? null])
    .filter(([answer]) => ANSWERS.has(answer)).slice(0, 20);
  if (given.length) {
    out.answers = given.map(([answer]) => answer);
    if (given.some(([, question]) => question !== null)) out.questions = given.map(([, question]) => question);
    if (Number.isInteger(step.onNext) && step.onNext > 0) out.onNext = Math.min(step.onNext, given.length);
  }
  return out;
}

function cleanAction(step) {
  if (!step || typeof step !== "object") return null;
  const { action } = step;
  if (action === "navigate") {
    const { url } = step;
    if (typeof url !== "string" || !/^https?:\/\//i.test(url)) return null;
    // (Cut, it would lead somewhere else: playing stops there.)
    if (step.tooLong || url.length > MAX_URL) return URL.canParse(url) ? { action, url: `${new URL(url).origin}/`, tooLong: true } : null;
    return { action, url };
  }
  const target = cleanAnchor(step.target);
  if (CLICK_STEPS.has(action)) {
    const held = modifierBits(text(step.modifiers, 40));
    const modifiers = MODIFIER_KEYS.filter((key) => held & modifierBits(key)).join("+");
    const spot = Array.isArray(step.spot) && step.spot.length === 2 && step.spot.every((part) => part >= 0 && part <= 1) ? step.spot : null;
    return target ? {
      action, target, ...(modifiers ? { modifiers } : {}), ...(spot ? { spot } : {}), ...(SWITCHED.has(step.state) ? { state: step.state } : {}),
    } : null;
  }
  // (A text that's too long isn't cut: playing stops there.)
  if (action === "fill" || action === "type") {
    if (!target) return null;
    if (step.sensitive) return { action, target, sensitive: true };
    const key = action === "fill" ? "value" : "text";
    const value = step[key];
    if (step.tooLong || value?.length > MAX_VALUE) return { action, target, tooLong: true };
    if (typeof value !== "string") return null;
    // (All the options chosen in a list that takes several.)
    const values = action === "fill" && Array.isArray(step.values) && step.values.length <= 1000 && step.values.every((v) => typeof v === "string") ? step.values : null;
    // (empty: nothing else was in the field.)
    return { action, target, [key]: value, ...(values ? { values } : {}), ...(action === "type" && step.empty === true ? { empty: true } : {}) };
  }
  if (action === "key") {
    const { key } = step;
    const on = target ? { target } : {};
    if (step.tooLong || key?.length > MAX_VALUE) return { action, tooLong: true, ...on };
    if (typeof key !== "string" || !key) return null;
    const repeat = Number.isInteger(step.repeat) && step.repeat > 1 ? Math.min(step.repeat, 100) : undefined;
    return { action, key, ...(repeat ? { repeat } : {}), ...on, ...(SWITCHED.has(step.state) ? { state: step.state } : {}) };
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

async function loadProfiles() {
  const { [PROFILES_KEY]: list } = await chrome.storage.local.get(PROFILES_KEY);
  return Array.isArray(list) ? list.map(cleanProfile).filter(Boolean) : [];
}

const readProfiles = () => loadProfiles().catch(() => []);

// One change at a time: each reads the whole list and writes it back.
// change(list) resolves to { list } to write, and what else it answers. (A
// list that can't be read isn't written over.)
let profilesLock = Promise.resolve();
function changeProfiles(change) {
  const run = profilesLock.then(async () => {
    const { list, ...answer } = change(await loadProfiles());
    if (list) await chrome.storage.local.set({ [PROFILES_KEY]: list.slice(0, MAX_PROFILES) });
    return answer;
  });
  profilesLock = run.catch(() => {});
  return run;
}

// A profile by name (case and spaces don't matter).
const sameName = (a, b) => a.trim().toLowerCase() === b.trim().toLowerCase();

// Saves a profile, in place of one of the same name and author (unless
// replace is false: then that's an error, with clash: true).
function storeProfile(profile, { replace = true } = {}) {
  return changeProfiles((list) => storedIn(list, profile, replace));
}

function storedIn(list, profile, replace) {
  const clash = list.find((p) => sameName(p.name, profile.name));
  if (clash && clash.by !== profile.by) {
    return { error: `A profile ${clash.by === "user" ? "the user recorded" : "Claude saved"} is already called "${clash.name}": choose another name.` };
  }
  if (clash && !replace) return { error: `A profile is already called "${clash.name}".`, clash: true };
  if (!clash && list.length >= MAX_PROFILES) return { error: `There are ${MAX_PROFILES} profiles already: the user can delete some in the toolbar popup.` };
  // (Saved again without a description: the one it had stays.)
  const kept = { ...profile, id: clash?.id || profile.id, description: profile.description || clash?.description || "" };
  return { list: clash ? list.map((p) => (p === clash ? kept : p)) : [...list, kept], profile: kept, replaced: Boolean(clash) };
}

// What a profile's steps don't hold because it was too long, if anything.
function tooLongNotes(steps) {
  const long = steps.filter((step) => step.tooLong);
  return [
    long.some((step) => step.action !== "navigate") ? `A text of more than ${MAX_VALUE} characters isn't kept: playing stops there.` : "",
    long.some((step) => step.action === "navigate") ? `An address of more than ${MAX_URL} characters isn't kept: playing stops there.` : "",
  ].filter(Boolean);
}

function startUrlOf(profile) {
  return profile.steps.find((s) => s.action === "navigate")?.url || "";
}

const hostOf = (url) => (URL.canParse(url) ? new URL(url).host : url);

function describeStep(step) {
  const answered = step.answers ? ` (then answer ${step.answers.map((answer) => (answer === "ok" ? "OK" : answer === "text" ? "with the user's own text" : "Cancel")).join(", ")})` : "";
  return describeAction(step) + answered;
}

function describeAction(step) {
  const named = step.target ? `${step.target.role || step.target.tag}${step.target.name ? ` "${step.target.name.slice(0, 60)}"` : step.target.text ? ` "${step.target.text.slice(0, 60)}"` : ""}` : "";
  const inRow = step.target?.row && !step.target.alone ? ` in the row "${step.target.row.slice(0, 60)}"` : "";
  const what = named + inRow;
  const held = step.modifiers ? `${step.modifiers}+` : "";
  const notKept = step.sensitive ? " (the user's own input)" : step.tooLong ? " (a text too long to keep)" : "";
  switch (step.action) {
    case "navigate": return step.tooLong ? `go to a page of ${hostOf(step.url)} (its address is too long to keep)` : `go to ${step.url}`;
    case "left_click": return `${held}click ${what}`;
    case "double_click": return `${held}double-click ${what}`;
    case "right_click": return `${held}right-click ${what}`;
    case "triple_click": return `${held}triple-click ${what}`;
    case "fill": return `fill in ${what}${notKept}`;
    case "type": return `type into ${what}${notKept}`;
    case "key": return `press ${step.tooLong ? "keys (too many to keep)" : step.key}${step.repeat ? ` ×${step.repeat}` : ""}${what ? ` in ${what}` : ""}`;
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

// The page stops recording (or, for a page of another tab, never should have).
function endRecordingIn(tabId) {
  setRecordingBadge(tabId, false);
  chrome.tabs.sendMessage(tabId, { type: "record", on: false }, { frameId: 0 }).catch(() => {});
  reconsiderTab(tabId); // (its questions: see dialogDeadline)
}

// Whether one is going on, for an update to wait for.
const isRecording = () => Boolean(recording) && isControlledNow(recording.tabId);

async function startRecording(tabId) {
  await profilesReady;
  if (recording) return { error: "Another recording is going on: stop it first." };
  const tab = await chrome.tabs.get(tabId).catch(() => null);
  if (!tab || !/^https?:\/\//i.test(tab.url || "")) return { error: "Only web pages can be recorded: open one in this tab first." };
  if (!isControlledNow(tabId)) return { error: NOT_SHARED };
  if (tab.url.length > MAX_URL) return { error: "This page's address is too long to keep in a profile: start from another page." };
  recording = { tabId, steps: [{ action: "navigate", url: tab.url }], startedAt: Date.now() };
  await saveRecording();
  setRecordingBadge(tabId, true);
  chrome.tabs.sendMessage(tabId, { type: "record", on: true }, { frameId: 0 }).catch(() => {});
  await reconsiderTab(tabId); // the page's questions are the user's now, and their answers are recorded
  return { ok: true };
}

// What a recording doesn't hold, if anything was left out: by the word it's
// told with (see tellLeftOut in content.js).
const LEFT_OUT = {
  full: `Only the first ${MAX_STEPS} steps are kept, the most a profile can have.`,
  frames: "This page has a frame (an embedded form, say) that was used: what's done inside frames isn't recorded.",
  editors: "You wrote in an editor that already held something: that text isn't kept, and playing stops there for you to write it.",
  drags: "You moved something with the mouse: drags aren't recorded.",
  newTab: "A new tab was opened from this one: what's done in other tabs isn't recorded.",
  hovers: "You used something that only shows while the mouse is over it: playing can't bring it up, and stops there.",
  closed: "You typed in a part of the page that add-ons can't read: that isn't recorded.",
  typed: "You typed where there's no text field: that isn't recorded.",
};

function recordingNote(left) {
  const { tabId, steps } = left;
  return [
    tabId < 0 ? "Firefox was closed since, so it can't go on: save what there is, or discard it." : "",
    ...Object.keys(LEFT_OUT).map((what) => (left[what] ? LEFT_OUT[what] : "")),
    ...tooLongNotes(steps),
  ].filter(Boolean).join(" ");
}

// replace: the user was told that they have one of that name, and saved again.
async function stopRecording({ save, name, description, replace }) {
  await profilesReady;
  if (!recording) return { error: "Nothing is being recorded." };
  const { tabId, steps } = recording;
  const note = recordingNote(recording);
  if (save) {
    const profile = cleanProfile({ name, description, by: "user", steps });
    if (!profile && !name?.trim()) return { error: "Give the profile a name." };
    if (!profile || profile.steps.length < 2) return { error: `Nothing was recorded but the start page.${note ? ` ${note}` : ""}` };
    const stored = await storeProfile(profile, { replace: replace === true });
    if (stored.clash) return { clash: true, error: `You already have a profile called "${profile.name}". Save again to replace it, or choose another name.` };
    if (stored.error) return stored;
  }
  recording = null;
  await saveRecording();
  if (tabId >= 0) endRecordingIn(tabId);
  reloadIfIdle();
  return { ok: true, note };
}

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (!sender.tab || sender.frameId !== 0) return;
  if (msg?.type === "recordingState") {
    profilesReady.then(() => {
      const here = recording?.tabId === sender.tab.id;
      sendResponse({ recording: here });
      if (here) reconsiderTab(sender.tab.id); // (a page gone back to forgot about its questions)
    });
    return true;
  }
  if (msg?.type === "recordStep") {
    profilesReady.then(() => {
      if (recording?.tabId !== sender.tab.id) return;
      // (Unshared while it records: paused until it's shared again.)
      if (!isControlledNow(sender.tab.id)) return;
      const step = cleanStep(msg.step);
      if (!step || recording.full) return;
      const { steps } = recording;
      const was = (back, action) => steps.at(-back)?.action === action && steps.at(-back).target.css === step.target.css;
      // In place of a step before it: what that waited for, it waits for.
      const takeOver = (old) => ["wait", "hover", "scroll"].forEach((key) => (old[key] === undefined ? delete step[key] : (step[key] = old[key])));
      const sameField = (other) => other?.action === "fill" && ["css", "name", "type", "nth"].every((key) => other.target[key] === step.target[key]);
      if (step.action === "double_click") {
        // A double-click's two clicks become the one step. (Without them, it
        // wasn't one on this element.)
        if (!was(1, "left_click") || !was(2, "left_click")) return;
        takeOver(steps.splice(-2)[0]);
      } else if (step.action === "left_click" && msg.clicks > 2 && was(1, "double_click")) {
        // One more click in a row: not a double-click, but that many clicks.
        takeOver(steps.at(-1));
        steps.splice(-1, 1, step, step);
      } else if (step.action === "fill" && sameField(steps.at(-1))) {
        takeOver(steps.pop()); // a field filled in again: the last value is the one
      } else if (step.action === "fill" && msg.instead && steps.at(-1)?.action === "left_click") {
        // A checkbox's own value, not the click that changed it: played with
        // the box as it should be already, that would change it back.
        const click = steps.pop();
        takeOver(click);
        for (const key of ["answers", "questions", "onNext"]) if (click[key]) step[key] = click[key];
      } else if (step.action === "fill" && msg.again) {
        // An editor written in again, all of its text with it.
        const before = steps.findLastIndex((other) => other.action === "fill" && other.target.css === step.target.css);
        if (before > 0) steps.splice(before, 1);
      } else if (step.action === "navigate" && isSamePage(steps.at(-1), step)) {
        return; // (noticed already: see onUpdated below)
      } else if (step.action === "key" && steps.at(-1)?.action === "key" && /^(shift\+)?(Arrow|Space$|Home$|End$)|^\D$/.test(step.key) &&
        steps.at(-1).key === step.key && steps.at(-1).target?.css === step.target?.css && !steps.at(-1).answers && (steps.at(-1).repeat || 1) < 100) {
        takeOver(steps.at(-1));
        step.repeat = (steps.pop().repeat || 1) + 1;
      } else if (isLetter(step)) {
        // Several in a row, or a digit: a text typed where there's no field (a
        // PIN pad, say), which may be secret, not shortcuts.
        const run = Date.now() - recording.typedAt < TYPING_GAP_MS ? recording.letters + 1 : 1;
        Object.assign(recording, { typedAt: Date.now(), letters: run });
        if (run > 2 || /\d/.test(step.key)) {
          for (let before = run > 3 ? 0 : run - 1; before && isLetter(steps.at(-1)); before--) steps.pop();
          Object.assign(recording, { letters: Math.max(run, 3), typed: true });
          saveRecording();
          return;
        }
      }
      addStep(step);
    });
  }
  // The user's answer to a question the last step led to.
  if (msg?.type === "recordAnswer") {
    profilesReady.then(() => {
      const last = recording?.steps.at(-1);
      if (recording?.tabId !== sender.tab.id || recording.full || !isControlledNow(sender.tab.id) || !ANSWERS.has(msg.answer)) return;
      const { answers = [], questions = [], onNext = 0 } = last;
      if (answers.length < 20) {
        Object.assign(last, { answers: [...answers, msg.answer], questions: [...questions, text(msg.question, 200) ?? null], onNext: msg.onNext === true ? onNext + 1 : 0 });
      }
      saveRecording();
    });
  }
  if (msg?.type === "recordLeftOut" && Object.hasOwn(LEFT_OUT, msg.what)) profilesReady.then(() => leaveOut(sender.tab.id, msg.what));
});

function leaveOut(tabId, what, value = true) {
  if (recording?.tabId !== tabId || recording[what] || !isControlledNow(tabId)) return;
  recording[what] = value;
  saveRecording();
}

chrome.tabs.onCreated.addListener((tab) => {
  if (tab.openerTabId === undefined || /^about:(newtab|home)/.test(tab.url || "")) return;
  profilesReady.then(() => leaveOut(tab.openerTabId, "newTab", tab.id));
});

// Whether the user records here, also in the new tab of one being reopened.
const isRecordedTab = (tabId) => Boolean(recording) && (recording.tabId === tabId || reopenedTabs.get(recording.tabId)?.tabId === tabId);

// Another add-on reopened a tab's page in a new tab (see takeOver in
// background.js): a recording goes on there, and what Claude did stays known.
async function pageMoved(oldId, newId) {
  await profilesReady;
  // (Those from before it closed, one noted since, and any in the new tab.)
  const all = [...(closedSteps.get(oldId) || []), ...(claudeSteps.get(oldId) || []), ...(claudeSteps.get(newId) || [])];
  closedSteps.delete(oldId);
  if (all.length) {
    claudeSteps.delete(oldId);
    claudeSteps.set(newId, lastSteps(all));
    saveClaudeSteps();
  }
  if (recording?.tabId !== oldId) return;
  recording.tabId = newId;
  if (recording.newTab === newId) delete recording.newTab; // (not one the user went on in)
  saveRecording();
  setRecordingBadge(newId, true);
  chrome.tabs.sendMessage(newId, { type: "record", on: true }, { frameId: 0 }).catch(() => {});
  reconsiderTab(newId);
  const url = (await chrome.tabs.get(newId).catch(() => null))?.url;
  // (The user may have stopped recording meanwhile.)
  if (url && recording?.tabId === newId && opening === withoutHash(url)) addOpened(url);
}

const isLetter = (step) => step?.action === "key" && [...(step.key || "")].length === 1;

function addStep(step) {
  if (recording.steps.length < MAX_STEPS) recording.steps.push(step);
  else recording.full = true;
  saveRecording();
}

// A page the user opened (the address bar, a bookmark), not one that a page
// loaded (a link, a form sent, however slow) or an address an app gave itself:
// Firefox names no page that asked for it. It tells of the request and of the
// tab's new address in either order.
let opening = null; // the address the recorded tab is loading for the user
let arrived = null; // { url, at }: the address it went to last
const REQUEST_TOLD_MS = 3000;
const withoutHash = (url) => url.replace(/#.*$/, "");
chrome.webRequest.onBeforeRequest.addListener((details) => {
  if (details.tabId !== recording?.tabId) return;
  opening = details.originUrl ? null : withoutHash(details.url);
  if (opening && arrived && withoutHash(arrived.url) === opening && Date.now() - arrived.at < REQUEST_TOLD_MS) addOpened(arrived.url);
}, { urls: ["<all_urls>"], types: ["main_frame"] });

function addOpened(url) {
  opening = arrived = null;
  const step = cleanStep({ action: "navigate", url });
  if (!step || !isControlledNow(recording.tabId) || isSamePage(recording.steps.at(-1), step)) return;
  addStep(step);
}

const isSamePage = (last, step) => last?.url === step.url && last.tooLong === step.tooLong;

chrome.tabs.onUpdated.addListener((tabId, info) => {
  if (recording?.tabId !== tabId) return;
  // (Firefox takes a tab's badge off with every page it loads.)
  if (info.status || info.url) setRecordingBadge(tabId, true);
  if (!info.url) return;
  arrived = { url: info.url, at: Date.now() };
  if (opening === withoutHash(info.url)) addOpened(info.url);
});

// (Kept a while: the tab may turn out reopened, see pageMoved.)
const closedSteps = new Map();
chrome.tabs.onRemoved.addListener((tabId) => {
  if (!claudeSteps.has(tabId)) return;
  closedSteps.set(tabId, claudeSteps.get(tabId));
  setTimeout(() => closedSteps.delete(tabId), 30000);
  claudeSteps.delete(tabId);
  saveClaudeSteps();
});

// --- What Claude did (for record_profile's save) ---

// The focused element, where type and key go: { anchor, empty, sensitive? },
// and wait (see waitedFor in content.js).
function focusAnchor(tabId) {
  return sendContentMessage(tabId, { type: "anchorOfFocus" }, 2000).catch(() => null);
}

function lastSteps(all) {
  const list = all.slice(-MAX_CLAUDE_STEPS);
  if (list.length < all.length) list[0] = { ...list[0], cut: true };
  return list;
}

// After a tool that set request.profileStep went well (see runInTab), or one
// that acted in a frame (request.frameStep) or dragged something (dragStep),
// which profiles don't keep, or did what no step can be made of (lostStep).
// `url` is the page it was done on.
function noteClaudeStep(tabId, request, url = "") {
  const asked = request.dialogAnswers || [];
  const step = cleanStep(request.profileStep && {
    ...request.profileStep,
    answers: asked.map((d) => d.answer),
    questions: asked.map((d) => d.question),
    onNext: asked.length - 1 - asked.findLastIndex((d) => withoutHash(d.url) === withoutHash(url)),
  });
  const lost = !step && !request.frameStep && !request.dragStep;
  if (lost && !request.lostStep && !request.profileStep) return;
  profilesReady.then(() => {
    const all = [...(claudeSteps.get(tabId) || []), { session: request.session, url, step, ...(request.dragStep ? { drag: true } : {}), ...(lost ? { lost: true } : {}), ...(step && request.changedStep ? { changed: true } : {}), ...(step && request.profileStep.back ? { back: true } : {}) }];
    claudeSteps.set(tabId, lastSteps(all));
    saveClaudeSteps();
  });
}

// --- Playing ---

// The element a step is for, as a ref: waits for it to appear. One that came
// up as the user pointed at something or scrolled, and isn't there now, is
// brought up the same way. page: { tabId, control }, and whyNot() (see
// playProfile).
async function findStep(page, step, request) {
  const anchor = step.target;
  const until = Math.min(Date.now() + STEP_WAIT_MS, request.deadline - 2000);
  let last = null;
  let looked = 0;
  while (Date.now() < until) {
    const reason = await page.whyNot();
    if (reason) return { error: reason };
    const { tabId, control } = page;
    const left = until - Date.now();
    const bring = step.scroll || (step.hover && !looked);
    const resp = await sendContentMessage(tabId, { type: "findAnchor", anchor, waitMs: Math.min(left, bring ? 700 : 2000) }, left + 1000).catch(() => null);
    if (resp?.ref) return { ref: resp.ref, state: resp.state };
    last = resp?.error || last;
    // (Again and again for a list that loads more at its end.)
    if (step.scroll) await sendContentMessage(tabId, { type: "scrollFor", anchor: step.scroll.target, top: step.scroll.top }, 2000).catch(() => null);
    if (step.hover && !looked++) {
      const over = await sendContentMessage(tabId, { type: "findAnchor", anchor: step.hover, waitMs: 0 }, 2000).catch(() => null);
      if (over?.ref) await toolHandlers.computer({ tabId, action: "hover", ref: over.ref }, control, request).catch(() => null);
    }
    // (Not at once again: the page may be loading, its script not there yet,
    // or it answered before waiting.)
    await waitFor(request, Math.min(300, until - Date.now()));
  }
  return { error: last || `no element like ${describeStep({ action: "left_click", target: anchor }).slice(6)} appeared within ${STEP_WAIT_MS / 1000} s` };
}

const firstText = (result) => result?.content?.find((item) => item.type === "text")?.text || "";

const nextPageAnswers = new Map(); // tabId -> { answers, until }: for the questions of the page a step leads to

// Runs a profile's steps in a tab, as the tools would, and says how far it
// got: { done } or { done, stoppedAt, why, needsUser? }. `values`: a step's
// place in the profile -> the value to use there (see givenValues).
async function playProfile(profile, tabId, request, control, values = new Map()) {
  const steps = profile.steps;
  // Why it can't go on, or null: asked again right before acting, as the page
  // can be another by then. First, if another add-on reopened the page in a
  // new tab (see reopenedAs), it goes on there.
  const whyNot = async () => {
    const now = await tabNow(tabId, request);
    if (now !== tabId) {
      tabId = now;
      control = await tabControl(tabId);
    }
    const reason = stopReason(tabId, request);
    if (reason) return reason;
    // A site the user blocked is Claude's to keep away from, not the user's.
    if (request.playbackTab) return null;
    const blocked = blockedSiteOf((await chrome.tabs.get(tabId).catch(() => null))?.url);
    return blocked ? blockedSiteText(blocked, tabId).replace(/^Error: /, "") : null;
  };
  request.playing = true; // (see form_input)
  let armed = false;
  let actedAt = 0; // when the step before was done; 0 if it had nothing to do
  // The page's questions get the answers they got when this was recorded:
  // here, or on the page the step leads to (see the pageStarted listener).
  const setAnswers = async ({ answers = [], questions = [], onNext = 0 } = {}) => {
    if (!answers.length && !armed) return;
    armed = answers.length > 0;
    const list = answers.map((answer, i) => ({ accept: answer === "ok", promptText: null, question: questions[i] ?? null }));
    const until = armed ? Date.now() + 2 * STEP_WAIT_MS : 0;
    const later = onNext ? list.splice(-onNext) : [];
    if (later.length) nextPageAnswers.set(tabId, { answers: later, until });
    else nextPageAnswers.delete(tabId);
    await callPageHooks(tabId, {
      nextAnswer: armed ? list : null,
      answerUntil: Math.max(until, dialogDeadline(tabId, control.kind)),
      report: false,
    }, 0);
  };
  // Before a step: the page gets as long to answer the step before as it
  // took when this was recorded, and until it has changed (but not forever).
  // What it shows until then may be the old. took: "page", if a new page came.
  const letPageReact = async (took) => {
    if (!took || !actedAt) return;
    const newPage = took === "page";
    const until = Math.min(actedAt + (newPage ? MAX_REACTION_MS : Math.min(2 * took + 2000, MAX_REACTION_MS)), request.deadline - 2000);
    await waitFor(request, newPage ? 0 : Math.min(actedAt + took, until) - Date.now());
    while (Date.now() < until && !(await whyNot())) {
      const seen = await sendContentMessage(tabId, { type: "pageChanged", newPage }, 2000).catch(() => null);
      if (seen?.changed) return;
      await waitFor(request, 150);
    }
  };
  try {
    for (let i = 0; i < steps.length; i++) {
      const why = await playStep(steps[i], i);
      if (why) return { done: i, stoppedAt: i, ...(typeof why === "string" ? { why } : why) };
    }
    return { done: steps.length };
  } finally {
    if (armed) await whyNot().catch(() => {}); // (in the tab where the page is now)
    await setAnswers();
  }

  // Resolves to why it stops there (or { why, needsUser }), or null.
  async function playStep(step, i) {
    const reason = await whyNot();
    if (reason) return reason;
    request.onStep?.(i, steps.length);
    if (step.sensitive || step.answers?.includes("text")) {
      return { needsUser: true, why: `this step needs the user's own input (${describeStep(step)}), which profiles don't keep` };
    }
    if (step.tooLong) return `this step's ${step.action === "navigate" ? "address" : "text"} is too long to be kept in a profile (${describeStep(step)})`;
    let result = null;
    request.fellShort = null;
    try {
      let ref = null;
      await letPageReact(step.wait);
      const typing = step.action === "type" || step.action === "key";
      // Looked up again if its page was replaced by another (reopened in a new
      // tab, say) before the step could be done there.
      for (let tries = 1; ; tries++) {
        const lookedIn = tabId;
        if (step.target) {
          const found = await findStep({ whyNot, get tabId() { return tabId; }, get control() { return control; } }, step, request);
          if (found.error) return found.error;
          ref = found.ref;
          // (A switch that's as it should be already.)
          if (step.state && found.state === step.state) {
            actedAt = 0;
            return null;
          }
        }
        await setAnswers(step);
        if (typing && /^(shift\+)?Arrow/.test(step.key) && steps[i - 1]?.action === "fill") await waitFor(request, LIST_WAIT_MS);
        // Typing and keys go to the focused element: the step's own.
        const focused = typing && ref
          ? await sendContentMessage(tabId, { type: "focusRef", ref, afresh: step.empty === true }, 2000).catch(() => null)
          : { focused: true };
        const noLonger = await whyNot();
        if (noLonger) return noLonger;
        if (tabId === lookedIn) {
          if (focused?.error) return focused.error;
          if (focused?.focused) break;
        }
        if (tries === 3) return "the page kept changing, so this step wasn't done";
      }
      if (step.action === "navigate") {
        result = await toolHandlers.navigate({ tabId, url: step.url }, control, request);
      } else if (CLICK_STEPS.has(step.action)) {
        result = await toolHandlers.computer({ tabId, action: step.action, ref, spot: step.spot, ...(step.modifiers ? { modifiers: step.modifiers } : {}) }, control, request);
      } else if (step.action === "fill") {
        // (choices: another value for a list that takes several is all of them.)
        result = await toolHandlers.form_input({ tabId, ref, value: values.get(i) ?? step.values ?? step.value, choices: Boolean(step.values) }, control, request);
      } else {
        result = step.action === "type"
          ? await toolHandlers.computer({ tabId, action: "type", text: values.get(i) ?? step.text }, control, request)
          : await toolHandlers.computer({ tabId, action: "key", text: step.key, ...(step.repeat ? { repeat: step.repeat } : {}) }, control, request);
      }
    } catch (err) {
      return errorText(err).replace(/\.$/, "");
    }
    actedAt = Date.now();
    if (result?.isError) return firstText(result).replace(/^Error: /, "") || "it failed";
    return request.fellShort || (await askedMore(step));
  }

  // The questions a step led to: whether one got Cancel that the recording has
  // no answer for. (Those Claude is told about after the call as usual.)
  async function askedMore(step) {
    let cancels = (step.answers || []).filter((answer) => answer === "cancel").length;
    const until = Date.now() + (step.onNext ? STEP_WAIT_MS : step.answers ? QUESTION_WAIT_MS : 0);
    for (;;) {
      const stopped = await whyNot(); // (first: the page may be in another tab by now)
      const seen = await callPageHooks(tabId, {});
      for (const dialog of seen?.dialogs || []) {
        (request.dialogs ||= []).push(dialog);
        if (dialog.unasked === true || (dialog.answer === "Cancel" && --cancels < 0)) {
          return `the page asked "${redactString(String(dialog.message ?? "").slice(0, 200))}", which the profile has no answer for, and got Cancel`;
        }
      }
      if (!(seen?.waiting || nextPageAnswers.has(tabId)) || Date.now() >= until || stopped) return null;
      await waitFor(request, 200);
    }
  }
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
  const request = {
    session: "user", serverVersion: null, resent: false, cancelled: false,
    deadline: Date.now() + USER_PLAY_MS, budget: USER_PLAY_MS, playbackTab: tabId, tabId,
    progress: { name: "", step: 0, total: 0 },
  };
  userPlaybacks.set(tabId, request); // at once: a second click on Play finds it
  const no = (error) => {
    userPlaybacks.delete(tabId);
    return { error };
  };
  const profile = (await readProfiles()).find((p) => p.id === profileId);
  if (!profile) return no("That profile is gone.");
  const tab = await chrome.tabs.get(tabId).catch(() => null);
  if (!tab) return no("That tab is gone.");
  if (!isControlledNow(tabId)) return no(NOT_SHARED);
  request.progress = { name: profile.name, step: 0, total: profile.steps.length };
  request.onStep = (i, total) => {
    request.progress = { name: profile.name, step: i + 1, total };
    showPlaying();
  };
  const showPlaying = () => chrome.tabs.sendMessage(tabId, { type: "glow", mode: "show", label: `Playing "${profile.name}" (step ${request.progress.step} of ${request.progress.total})` }, { frameId: 0 }).catch(() => {});
  request.onMoved = (now) => {
    userPlaybacks.delete(tabId);
    tabId = now;
    userPlaybacks.set(tabId, request);
  };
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
      reloadIfIdle();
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

// How a value is shown to Claude: cut if it's long. Claude can name it by that.
const shortValue = (value) => (value.length > 40 ? `${value.slice(0, 40)}…` : value);

// The values a profile fills in, by the field: [{ value, label, steps }],
// steps being their places in the profile. Fields called the same are
// numbered.
function valuesOf(profile) {
  const fields = []; // { is, label }
  const values = [];
  profile.steps.forEach((step, i) => {
    const value = step.action === "fill" ? step.value : step.action === "type" ? step.text : "";
    if (!value) return;
    const { target } = step;
    const is = JSON.stringify([target.css, target.name, target.type, target.nth]);
    let field = fields.find((f) => f.is === is);
    if (!field) {
      const name = (target.name || target.text || target.role || target.tag).slice(0, 60);
      const others = fields.filter((f) => f.name === name).length;
      field = { is, name, label: others ? `${name} #${others + 1}` : name };
      fields.push(field);
    }
    const known = values.find((v) => v.label === field.label && v.value === value);
    if (known) known.steps.push(i);
    else values.push({ value, label: field.label, steps: [i] });
  });
  return values;
}

// The names a value goes by, the first that means it alone being the one
// Claude is told.
const VALUE_NAMES = [
  ({ value }) => value,
  ({ value }) => shortValue(value),
  ({ value, label }) => `${label}: ${value}`,
  ({ value, label }) => `${label}: ${shortValue(value)}`,
];
function valueName(entry, all) {
  const [whole, short, named, namedShort] = VALUE_NAMES;
  const alone = [short, whole, namedShort].find((nameOf) => all.filter((other) => nameOf(other) === nameOf(entry)).length === 1);
  return (alone || named)(entry);
}

// Claude's `values`, by the recorded value (or "Field: value", if several
// fields hold it): { given: the steps' places -> the new value }, or
// { error } if one names no value of the profile, or could mean several.
function givenValues(profile, values) {
  const recorded = valuesOf(profile);
  const given = new Map();
  const unknown = [];
  for (const [name, value] of Object.entries(values)) {
    const meant = VALUE_NAMES.map((nameOf) => recorded.filter((entry) => nameOf(entry) === name)).find((found) => found.length) || [];
    if (meant.length === 1) meant[0].steps.forEach((i) => given.set(i, String(value)));
    else unknown.push(name);
  }
  if (!unknown.length) return { given };
  const shown = recorded.map((entry) => JSON.stringify(valueName(entry, recorded)));
  return {
    error: `Error: nothing was played: ${unknown.map((name) => JSON.stringify(name)).join(", ")} in values isn't one value that "${profile.name}" fills in. ${shown.length ? `Name them exactly like this: ${shown.join(", ")}.` : "It fills in none."}`,
  };
}

toolHandlers.record_profile = async function (args, control, request) {
  await profilesReady;
  const profiles = await readProfiles();
  switch (args.action) {
    case "list": {
      if (!profiles.length) return textResult("No profiles saved yet. The user records one with the add-on's toolbar button (Record, then Stop); you can save one with action \"save\".");
      const lines = profiles.map((p) => {
        const values = valuesOf(p);
        const valuesNote = values.length ? `; values it fills in: ${values.slice(0, 8).map((v) => `${JSON.stringify(shortValue(v.value))} (${v.label})`).join(", ")}${values.length > 8 ? ` and ${values.length - 8} more` : ""}` : "";
        const own = p.steps.some((s) => s.sensitive) ? "; needs the user for a password, code, file or the like" : "";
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
      const { given, error } = givenValues(profile, args.values && typeof args.values === "object" ? args.values : {});
      if (error) return errorResult(error);
      const outcome = await playProfile(profile, args.tabId, request, control, given);
      // (Its last step isn't one of Claude's own to save.)
      Object.assign(request, { profileStep: null, frameStep: false, dragStep: false, lostStep: false, changedStep: false, fellShort: null });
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
      const from = mine.findLastIndex((e) => e.step?.action === "navigate" && !e.back);
      const done = mine.slice(Math.max(from, 0));
      const kept = done.filter((e) => e.step);
      const drags = done.filter((e) => e.drag).length;
      const dragsNote = drags ? ` You dragged something ${drags === 1 ? "once" : `${drags} times`}, which profiles don't keep.` : "";
      const lost = done.filter((e) => e.lost).length;
      const lostNote = lost ? ` ${lost} of your actions (a click or keys on something that can't be found again, say) couldn't be kept.` : "";
      const changed = done.filter((e) => e.changed).length;
      const changedNote = changed ? ` The page made something else of ${changed === 1 ? "a value" : `${changed} values`} you set with form_input: playing stops there if it does so again.` : "";
      const inFrames = done.length - kept.length - drags - lost;
      const framesNote = inFrames ? ` ${inFrames} of your actions ${inFrames === 1 ? "was" : "were"} inside a frame of the page, which profiles don't keep.` : "";
      if (!kept.length || (kept.length === 1 && kept[0].step.action === "navigate")) {
        return errorResult(`Error: nothing to save: you haven't clicked, typed or filled in anything in tab ${args.tabId} in this conversation${from >= 0 ? " since your last navigate there" : ""}.${framesNote}${dragsNote}${lostNote}`);
      }
      const cutNote = from < 0 && claudeSteps.get(args.tabId)[0].cut ? ` Only your last ${MAX_CLAUDE_STEPS} actions in the tab are remembered, so the beginning is missing.` : "";
      const steps = kept.map((e) => e.step);
      if (steps[0].action !== "navigate" && /^https?:\/\//i.test(kept[0].url)) steps.unshift({ action: "navigate", url: kept[0].url });
      const profile = cleanProfile({ name, description: args.description, by: "claude", steps });
      if (!profile) return errorResult("Error: those steps can't be saved as a profile.");
      const stored = await storeProfile(profile);
      if (stored.error) return errorResult(`Error: ${stored.error}`);
      const listing = profile.steps.map((s, i) => `${i + 1}. ${describeStep(s)}`).join("\n");
      const longNote = tooLongNotes(profile.steps).map((note) => ` ${note}`).join("");
      const missing = cutNote || framesNote || dragsNote || lostNote || changedNote || longNote ? `\n\nIt's incomplete:${cutNote}${framesNote}${dragsNote}${lostNote}${changedNote}${longNote} Tell the user; when you play it, do the missing part by hand.` : "";
      return textResult(`${stored.replaced ? "Replaced" : "Saved"} the profile "${profile.name}" (${profile.steps.length} steps):\n${listing}${missing}`);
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
          recording: recording ? { tabId: recording.tabId, steps: recording.steps.length, here: recording.tabId === tab?.id, paused: !isControlledNow(recording.tabId), note: recordingNote(recording) } : null,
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
        // (Over already: that Stop isn't for what Claude does next.)
        if (userPlaybacks.has(msg.tabId)) stopTab(msg.tabId);
        return { ok: true };
      case "profiles:delete":
        await changeProfiles((list) => ({ list: list.filter((p) => p.id !== msg.id) }));
        return { ok: true };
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
