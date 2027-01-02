// The toolbar popup: the connection's state, recording and playing profiles
// (see profiles.js), and the ways to the other pages.

const $ = (id) => document.getElementById(id);
const ask = (type, extra = {}) => chrome.runtime.sendMessage({ type, ...extra });

let state = null;
let pendingDelete = null; // a profile whose Delete was pressed once
let notice = null; // { text, error }: why a Play didn't start, until the next one
let replacing = null; // a name the user was told they have a profile of
let listed = null; // what the list of profiles was last made from

function showMessage(el, text, error = false) {
  el.textContent = text;
  el.classList.toggle("error", error);
  el.hidden = !text;
}

async function showStatus() {
  const el = $("status");
  try {
    const status = await chrome.runtime.sendMessage({ type: "getConnectionStatus" });
    const access = await chrome.permissions.contains({ origins: ["<all_urls>"] });
    if (!access) {
      el.textContent = "Needs access to websites: open Setup.";
      el.classList.add("bad");
    } else if (status?.mismatch) {
      el.textContent = `Version mismatch: add-on ${status.extensionVersion}, server ${status.serverVersion}. Open Setup.`;
      el.classList.add("bad");
    } else {
      el.textContent = status?.connected ? `Connected to Claude (add-on ${status.extensionVersion}).` : "Not connected: Claude isn't running, or its MCP server isn't set up.";
      el.classList.toggle("bad", !status?.connected);
    }
  } catch {
    el.textContent = "";
  }
}

function render() {
  const { tab, recording, playing, profiles, lastPlay } = state;
  const web = /^https?:\/\//i.test(tab?.url || "");
  // Recording and playing: only in tabs Claude can use (see profiles.js).
  const usable = Boolean(tab?.claude);
  const notUsable = usable ? "" : "Share this tab with Claude first.";

  $("share").hidden = !tab || usable || !tab.shareable;
  $("shared").hidden = !tab?.shared;

  $("record-idle").hidden = Boolean(recording);
  $("record-on").hidden = !recording;
  $("start").disabled = !web || !usable || Boolean(playing);
  $("start").title = web ? notUsable : "Only web pages can be recorded.";
  if (recording) {
    const info = recording.paused
      ? `${recording.here ? "Paused" : "Paused in another tab"}: the tab isn't shared with Claude anymore. ${recording.steps} step${recording.steps === 1 ? "" : "s"} so far.`
      : `${recording.here ? "Recording this tab" : "Recording another tab"}: ${recording.steps} step${recording.steps === 1 ? "" : "s"} so far.`;
    $("record-info").textContent = [info, recording.note].filter(Boolean).join(" ");
  }

  $("playing").hidden = !playing;
  if (playing) $("playing-info").textContent = `Playing "${playing.name}" here: step ${playing.step} of ${playing.total}.`;
  const last = notice || (lastPlay && { text: lastPlay.text, error: !/^Played /.test(lastPlay.text) });
  showMessage($("last-play"), playing ? "" : last?.text || "", Boolean(last?.error));

  // Made anew only when something in it changed: a button replaced while it's
  // being pressed gets no click, and one with the focus loses it.
  const shows = JSON.stringify([profiles, usable, Boolean(playing), Boolean(recording), tab?.id]);
  if (shows === listed) return;
  listed = shows;
  $("none").hidden = profiles.length > 0;
  const list = $("list");
  list.replaceChildren(...profiles.map((profile) => {
    const li = document.createElement("li");
    const name = document.createElement("div");
    name.className = "name";
    name.textContent = profile.name;
    const meta = document.createElement("div");
    meta.className = "meta";
    const by = profile.by === "claude" ? "saved by Claude" : "recorded by you";
    meta.textContent = `${by} · ${profile.steps} steps${profile.start ? ` · starts at ${profile.start}` : ""}${profile.description ? `\n${profile.description}` : ""}`;
    meta.style.whiteSpace = "pre-wrap";
    const row = document.createElement("div");
    row.className = "row";
    const play = document.createElement("button");
    play.textContent = "Play here";
    play.className = "primary";
    play.disabled = !usable || Boolean(playing) || Boolean(recording);
    play.title = notUsable;
    play.addEventListener("click", async () => {
      play.disabled = true;
      listed = null; // (made anew, as it can be pressed then)
      const resp = await ask("profiles:play", { id: profile.id, tabId: tab.id });
      notice = resp?.error ? { text: resp.error, error: true } : null;
      refresh();
    });
    const exportOne = document.createElement("button");
    exportOne.textContent = "Export";
    exportOne.addEventListener("click", () => exportProfiles(profile.id, profile.name));
    const remove = document.createElement("button");
    remove.className = "danger";
    remove.textContent = pendingDelete === profile.id ? "Sure? Delete" : "Delete";
    remove.addEventListener("click", async () => {
      if (pendingDelete !== profile.id) {
        pendingDelete = profile.id;
        for (const other of list.querySelectorAll(".danger")) other.textContent = other === remove ? "Sure? Delete" : "Delete";
        return;
      }
      pendingDelete = null;
      await ask("profiles:delete", { id: profile.id });
      refresh();
    });
    row.append(play, exportOne, remove);
    li.append(name, meta, row);
    return li;
  }));
}

async function refresh() {
  state = await ask("profiles:state");
  if (state && !state.error) render();
}

async function exportProfiles(id, name) {
  const resp = await ask("profiles:export", id ? { id } : {});
  if (!resp?.json) return;
  const url = URL.createObjectURL(new Blob([resp.json], { type: "application/json" }));
  const link = document.createElement("a");
  link.href = url;
  link.download = `${(name || "profiles").replace(/[\\/:*?"<>|\x00-\x1f]/g, "_").slice(0, 60) || "profiles"}.json`;
  document.body.append(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 60000);
}

$("start").addEventListener("click", async () => {
  const resp = await ask("profiles:record", { tabId: state.tab.id });
  showMessage($("record-message"), resp?.error || "");
  refresh();
});

$("share-tab").addEventListener("click", async () => {
  const resp = await ask("profiles:share", { tabId: state.tab.id });
  showMessage($("share-message"), resp?.error || "", true);
  refresh();
});

$("unshare-tab").addEventListener("click", async () => {
  await ask("profiles:unshare", { tabId: state.tab.id });
  refresh();
});

$("save").addEventListener("click", async () => {
  const name = $("name").value;
  $("save").disabled = true;
  const resp = await ask("profiles:stopRecording", { save: true, name, description: $("description").value, replace: replacing === name })
    .finally(() => ($("save").disabled = false));
  replacing = resp?.clash ? name : null;
  if (resp?.error) {
    showMessage($("record-message"), resp.error, true);
    return;
  }
  $("name").value = "";
  $("description").value = "";
  showMessage($("record-message"), ["Saved.", resp?.note].filter(Boolean).join(" "));
  refresh();
});

$("discard").addEventListener("click", async () => {
  await ask("profiles:stopRecording", { save: false });
  showMessage($("record-message"), "Discarded.");
  refresh();
});

$("stop-playing").addEventListener("click", async () => {
  await ask("profiles:stopPlaying", { tabId: state.tab.id });
  refresh();
});

$("export-all").addEventListener("click", () => exportProfiles(null, "profiles"));
// (On the settings page: Firefox closes the popup when a file dialog opens.)
$("import").addEventListener("click", async () => {
  await chrome.tabs.create({ url: chrome.runtime.getURL("options.html#profiles") });
  window.close();
});

$("settings").addEventListener("click", () => {
  chrome.runtime.openOptionsPage();
  window.close();
});
$("setup").addEventListener("click", async () => {
  await ask("profiles:openSetup");
  window.close();
});

showStatus();
refresh();
// While it's open: a recording's step count and a playback's progress.
setInterval(refresh, 800);
