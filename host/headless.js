// A headless Firefox of a Claude session's own: started when the user allowed
// it (see "Headless browsing" in mcp-server.js), with a profile that isn't
// the user's and a copy of the extension that connects back here. It never
// opens the user's profile.
//
// Firefox takes an unsigned extension only for as long as it runs, over its
// remote protocol (WebDriver BiDi): that connection installs it, and closes
// Firefox at the end. While it's held, no other program can start one.

import { spawn, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { WebSocket, WebSocketServer } from "ws";

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const START_MS = 45000; // to start Firefox and get the extension connected
const CLOSE_MS = 5000; // for Firefox to close by itself
const CLEANUP_MS = 20000; // the most closing takes, files and all
const RECONNECT_MS = 5000; // for the extension to come back after a drop
const TEMP_PREFIX = "fayar-headless-";

// Quiet, and nothing that waits for a user who can't see it: permission
// questions (location, camera, notifications) are answered no.
const PREFS = {
  "browser.shell.checkDefaultBrowser": false,
  "browser.startup.homepage_override.mstone": "ignore",
  "browser.startup.page": 0,
  "browser.aboutwelcome.enabled": false,
  "browser.sessionstore.resume_from_crash": false,
  "datareporting.policy.dataSubmissionEnabled": false,
  "datareporting.healthreport.uploadEnabled": false,
  "toolkit.telemetry.enabled": false,
  "app.normandy.enabled": false,
  "app.update.auto": false,
  "app.update.background.enabled": false,
  "extensions.update.enabled": false,
  "extensions.background.idle.enabled": false, // the extension stays up for its calls
  "permissions.default.geo": 2,
  "permissions.default.camera": 2,
  "permissions.default.microphone": 2,
  "permissions.default.desktop-notification": 2,
  "browser.download.folderList": 2,
  "browser.download.useDownloadDir": true,
  "browser.download.alwaysOpenPanel": false,
};

export const HEADLESS_DIR = path.join(os.homedir(), ".config", "open-claude-in-fayarkitsune", "headless");
const SNAP_DIR = path.join(os.homedir(), "snap", "firefox", "common", "open-claude-in-fayarkitsune");
let closing = Promise.resolve(); // this session's last one, until its things are gone
const LOCK = path.join(HEADLESS_DIR, "in-use.json"); // while a Firefox has the kept profile

// Firefox's program: `configured` (config.json's "firefox"), or where it's
// usually installed.
export function findFirefox(configured) {
  if (typeof configured === "string" && configured.trim()) {
    if (path.isAbsolute(configured) && fs.existsSync(configured)) return configured;
    throw new Error(`config.json's "firefox" should be the full path of Firefox's program; there's none at ${configured}.`);
  }
  const names = process.platform === "win32" ? ["Mozilla Firefox", "Firefox Developer Edition", "Firefox Nightly"] : [];
  const env = process.env;
  const places = process.platform === "win32"
    ? [env.ProgramW6432, env.ProgramFiles, env["ProgramFiles(x86)"], env.LOCALAPPDATA].filter(Boolean)
      .flatMap((dir) => names.map((name) => path.join(dir, name, "firefox.exe")))
    : process.platform === "darwin"
      ? ["/Applications", path.join(os.homedir(), "Applications")]
        .flatMap((dir) => ["Firefox", "Firefox Developer Edition", "Firefox Nightly"].map((name) => `${dir}/${name}.app/Contents/MacOS/firefox`))
      : (env.PATH || "").split(":").filter((dir) => path.isAbsolute(dir))
        .flatMap((dir) => ["firefox", "firefox-esr", "firefox-developer-edition"].map((name) => path.join(dir, name)));
  const found = places.find((place) => fs.existsSync(place));
  if (found) return found;
  throw new Error(`Firefox wasn't found where it's usually installed. Put the full path of its program in ${path.join(path.dirname(HEADLESS_DIR), "config.json")}, as "firefox".`);
}

// Whether that Firefox is a snap, as Ubuntu's own is (/usr/bin/firefox is a
// script there that runs it).
export function isSnap(firefox, platform = process.platform) {
  if (platform !== "linux") return false;
  try {
    const real = fs.realpathSync(firefox);
    if (firefox.startsWith("/snap/") || real.startsWith("/snap/") || path.basename(real) === "snap") return true;
    return fs.statSync(real).size < 10000 && fs.readFileSync(real, "utf8").includes("/snap/bin/firefox");
  } catch {
    return false;
  }
}

// Where a headless Firefox's things go: its kept profile, those of empty
// ones, and downloads (of an empty profile too: they're what stays of it). A
// snap has a /tmp of its own and can't read hidden folders like ~/.config, so
// it gets the folder that's there for its files.
export function headlessDirs(firefox, platform) {
  const snap = isSnap(firefox, platform);
  const kept = snap ? path.join(SNAP_DIR, "headless") : HEADLESS_DIR;
  return { kept, temp: snap ? SNAP_DIR : os.tmpdir(), downloads: path.join(kept, "downloads") };
}

const alive = (pid) => {
  try {
    process.kill(pid, 0); // only checks it's there
    return true;
  } catch (err) {
    return err.code === "EPERM";
  }
};

// Ends Firefox with the processes it started.
function kill(child) {
  if (!child?.pid || child.exitCode !== null || child.signalCode !== null) return;
  if (process.platform === "win32") spawnSync("taskkill", ["/PID", String(child.pid), "/T", "/F"], { stdio: "ignore", windowsHide: true });
  else child.kill("SIGKILL");
}

// The headless Firefoxes with that profile, in what ps lists.
export function headlessWith(profile, list) {
  return list.split("\n").map((line) => /^\s*(\d+)\s+(.*)$/.exec(line))
    .filter((found) => found && `${found[2]} `.includes(" --headless ") && `${found[2]} `.includes(` --profile ${profile} `))
    .map((found) => Number(found[1]));
}

// Ends the Firefox of a server that's gone: on macOS, one without windows may
// go on. (On Windows, it ends with its last window: see quitIfAlone.)
function endOrphan(profile) {
  if (process.platform === "win32") return;
  const list = spawnSync("ps", ["-axww", "-o", "pid=,command="], { encoding: "utf8", maxBuffer: 1e8 }).stdout || "";
  for (const pid of headlessWith(profile, list)) {
    try {
      process.kill(pid, "SIGTERM");
      for (let i = 0; i < 30 && alive(pid); i++) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 100);
      if (alive(pid)) process.kill(pid, "SIGKILL");
    } catch {
      // (Gone already.)
    }
  }
}

async function removeDir(dir) {
  for (let i = 0; i < 12; i++) {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
      return;
    } catch {
      await sleep(250); // (Windows holds on to a program's files a moment longer.)
    }
  }
}

// Resolves when the one this session closed last, if any, is gone.
export const headlessClosed = () => closing;

// Folders of headless browsers whose server ended without cleaning up.
function removeLeftovers(dir) {
  try {
    for (const name of fs.readdirSync(dir)) {
      const pid = Number(new RegExp(`^${TEMP_PREFIX}(\\d+)-`).exec(name)?.[1]);
      if (!pid || pid === process.pid || alive(pid)) continue;
      endOrphan(path.join(dir, name, "profile"));
      fs.rmSync(path.join(dir, name), { recursive: true, force: true });
    }
  } catch {
    // (Still in use: the next one gets it.)
  }
}

// --- The kept profile: one Firefox at a time ---

// What the lock file says. One that can't be read may be just being written;
// if it still can't a moment later, it was cut off (by a power cut, say), and
// holds nothing.
function readLock() {
  const read = () => JSON.parse(fs.readFileSync(LOCK, "utf8")) ?? {};
  try {
    return read();
  } catch (err) {
    if (err.code) throw err; // (no such file)
  }
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 200);
  try {
    return read();
  } catch (err) {
    if (err.code) throw err;
    return {};
  }
}

// Whether its session still cleans up after it: that said when it began. (Not
// just whether the session's process runs: after a crash, its number may be
// another program's.)
const cleansUp = ({ server, closingAt }) => Number.isInteger(server) && alive(server) && closingAt > Date.now() - CLEANUP_MS;

// What has it open ("headless" or "sign-in"), or null.
export function keptProfileInUse() {
  try {
    let lock = readLock();
    const { pid, server, at, what, profile } = lock;
    const runs = (number) => Number.isInteger(number) && alive(number);
    if (what === "headless" && typeof profile === "string" && Number.isInteger(server) && !alive(server) && runs(pid)) endOrphan(profile);
    // (Firefox has quit just now, maybe: its session is about to say so.)
    if (!runs(pid) && !lock.closingAt && runs(server)) {
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 300);
      lock = readLock();
    }
    // (Written before the computer last started: that program is gone,
    // whatever has its number now.)
    if ((runs(lock.pid) || cleansUp(lock)) && lock.at > Date.now() - os.uptime() * 1000) return lock.what === "sign-in" ? "sign-in" : "headless";
    fs.rmSync(LOCK, { force: true });
  } catch {
    // (None.)
  }
  return null;
}

function lockKeptProfile(what, profile) {
  fs.mkdirSync(HEADLESS_DIR, { recursive: true, mode: 0o700 });
  const used = keptProfileInUse();
  const id = randomUUID();
  // (A window to sign in outlives the session that opened it.)
  const says = (pid, more = {}) => JSON.stringify({ id, pid, ...(what === "headless" ? { server: process.pid, profile } : {}), at: Date.now(), what, ...more });
  const write = (pid) => fs.writeFileSync(LOCK, says(pid), { mode: 0o600 });
  const cleaning = (pid) => {
    try {
      if (readLock().id === id) fs.writeFileSync(LOCK, says(pid, { closingAt: Date.now() }), { mode: 0o600 });
    } catch {
      // (Gone already.)
    }
  };
  // (Not one that another session has taken since.)
  const release = () => {
    try {
      if (readLock().id === id) fs.rmSync(LOCK, { force: true });
    } catch {
      // (Gone already.)
    }
  };
  if (!used) {
    try {
      fs.writeFileSync(LOCK, says(process.pid), { flag: "wx", mode: 0o600 });
      return { write, cleaning, release };
    } catch (err) {
      if (err.code !== "EEXIST") throw err; // (another session, just now)
    }
  }
  throw new Error(used === "sign-in"
    ? "The Firefox window for signing in is still open, and only one Firefox can use the kept profile at a time. Ask the user to close it when they're done."
    : "Another Claude session is using the kept profile in a headless Firefox, and only one Firefox can use it at a time.");
}

function writePrefs(profile, downloads) {
  fs.mkdirSync(profile, { recursive: true, mode: 0o700 });
  fs.mkdirSync(downloads, { recursive: true, mode: 0o700 });
  const prefs = { ...PREFS, "browser.download.dir": downloads };
  fs.writeFileSync(path.join(profile, "user.js"), Object.entries(prefs).map(([key, value]) => `user_pref(${JSON.stringify(key)}, ${JSON.stringify(value)});\n`).join(""));
}

// Opens the kept profile in an ordinary Firefox window, for the user to sign
// in to sites. Without the extension and without remote control: Claude has
// no part in it. It stays open when this server ends.
export async function openToSignIn(firefox) {
  await closing;
  const lock = lockKeptProfile("sign-in");
  try {
    const dirs = headlessDirs(firefox);
    const profile = path.join(dirs.kept, "profile");
    writePrefs(profile, dirs.downloads);
    const child = spawn(firefox, ["--no-remote", "--wait-for-browser", "--profile", profile], { detached: true, stdio: "ignore" });
    await new Promise((resolve, reject) => child.once("spawn", resolve).once("error", reject));
    lock.write(child.pid);
    child.once("exit", lock.release);
    child.unref();
  } catch (err) {
    lock.release();
    throw err;
  }
}

// --- The extension's copy ---

// `files` come from the user's own installed extension, over the connection
// it has with the server: plain names in known places only.
function writeExtension(dir, files, serverJs) {
  fs.rmSync(dir, { recursive: true, force: true });
  for (const { path: name, data } of files) {
    if (!/^(?:(?:lib|icons)\/)?[a-z0-9-]+\.(?:js|json|html|png)$/.test(name)) throw new Error(`unexpected extension file: ${name}`);
    const file = path.join(dir, name);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, Buffer.from(data, "base64"));
  }
  fs.writeFileSync(path.join(dir, "lib", "server.js"), serverJs);
}

// The optional "userScripts" permission (JavaScript on sites with a strict
// Content Security Policy), if the user gave it to their own extension: only
// a click could grant it later, and nobody can click here.
function allowUserScripts(profile, extensionDir, allowed) {
  const { id } = JSON.parse(fs.readFileSync(path.join(extensionDir, "manifest.json"), "utf8")).browser_specific_settings.gecko;
  fs.writeFileSync(path.join(profile, "extension-preferences.json"), JSON.stringify({
    [id]: { permissions: allowed ? ["userScripts"] : [], origins: [], data_collection: [] },
  }));
}

// Starts one. options: { firefox, kept, files, settings: { blockedSites,
// config }, userScripts, version, unknownOutcome, signal, onGone(why) }.
export async function startHeadless(options) {
  const { firefox, kept, files, settings, userScripts, version, unknownOutcome, signal, onGone } = options;
  await closing;
  const dirs = headlessDirs(firefox);
  fs.mkdirSync(dirs.temp, { recursive: true });
  removeLeftovers(dirs.temp);
  const lock = kept ? lockKeptProfile("headless", path.join(dirs.kept, "profile")) : null;
  const home = kept ? dirs.kept : fs.mkdtempSync(path.join(dirs.temp, `${TEMP_PREFIX}${process.pid}-`));
  const profile = path.join(home, "profile");
  const pending = new Map(); // id -> { resolve, reject, timer, message, expiresAt }
  const prefix = randomUUID().slice(0, 8);
  let ids = 0;
  let child = null;
  let log = "";
  let control = null; // the BiDi connection
  let extension = null; // the extension's connection
  let blocked = null; // the blocked sites, if the user changed them since the start
  let reconnectTimer = null;
  let ended = false;
  let connected; // resolves at the extension's first connection
  const firstConnection = new Promise((resolve) => (connected = resolve));
  let quit; // rejects when Firefox quits while starting
  const quitEarly = new Promise((_, reject) => (quit = reject));

  // ---------- the extension connects here ----------
  const secret = randomUUID();
  const httpServer = http.createServer((req, res) => res.writeHead(404).end());
  const wss = new WebSocketServer({ noServer: true });
  httpServer.on("upgrade", (req, socket, head) => {
    socket.on("error", () => {});
    if (req.url !== `/${secret}` || !(req.headers.origin || "").startsWith("moz-extension://")) {
      socket.end("HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n");
      return;
    }
    wss.handleUpgrade(req, socket, head, attach);
  });

  function attach(ws) {
    ws.on("error", () => {});
    extension?.terminate();
    extension = ws;
    clearTimeout(reconnectTimer);
    ws.send(JSON.stringify({ type: "server_hello", version }));
    if (blocked) ws.send(JSON.stringify({ type: "headless_settings", blockedSites: blocked }));
    // Calls still open when the connection dropped: sent again, which the
    // extension answers without doing anything twice.
    for (const { message, expiresAt } of pending.values()) {
      ws.send(JSON.stringify({ ...message, resent: true, timeLeft: Math.max(0, expiresAt - Date.now()) }));
    }
    ws.on("message", (data) => {
      let msg;
      try {
        msg = JSON.parse(data.toString("utf8"));
      } catch {
        return;
      }
      const call = pending.get(msg.id);
      if (!call || (msg.type !== "tool_response" && msg.type !== "tool_error")) return;
      if (msg.type === "tool_error") call.reject(new Error(msg.error || "Tool execution failed"));
      else call.resolve(msg.result);
    });
    ws.on("close", () => {
      if (extension !== ws) return;
      extension = null;
      if (!ended) reconnectTimer = setTimeout(() => rejectAll(`The headless Firefox's extension disconnected. ${unknownOutcome}`), RECONNECT_MS);
    });
    connected();
  }

  function rejectAll(why) {
    for (const call of [...pending.values()]) call.reject(new Error(why));
  }

  // ---------- closing ----------
  let ending = null;
  function end(why) {
    if (!ending) {
      ending = cleanUp(why);
      closing = ending.catch(() => {});
    }
    return ending;
  }
  async function cleanUp(why) {
    ended = true;
    lock?.cleaning(child?.pid ?? process.pid);
    clearTimeout(reconnectTimer);
    rejectAll(`The headless Firefox closed${why ? ` (${why})` : ""}. ${unknownOutcome}`);
    if (child && child.exitCode === null && child.signalCode === null) {
      const gone = new Promise((resolve) => child.once("exit", resolve));
      if (control?.readyState === WebSocket.OPEN) control.send(JSON.stringify({ id: 1e6, method: "browser.close", params: {} }));
      else kill(child);
      await Promise.race([gone, sleep(CLOSE_MS)]);
      kill(child);
    }
    process.removeListener("exit", atExit);
    control?.terminate();
    extension?.terminate();
    httpServer.close();
    httpServer.closeAllConnections?.();
    await removeDir(kept ? path.join(home, "extension") : home);
    lock?.release();
  }
  // The server ending without time for that.
  const atExit = () => {
    kill(child);
    try {
      if (!kept) fs.rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    } catch {
      // (The next headless browser's start removes it.)
    }
    lock?.release();
  };
  process.once("exit", atExit);

  // ---------- starting ----------
  async function start() {
    await new Promise((resolve, reject) => httpServer.once("error", reject).listen(0, "127.0.0.1", resolve));
    const url = `ws://127.0.0.1:${httpServer.address().port}/${secret}`;
    const extensionDir = path.join(home, "extension");
    writeExtension(extensionDir, files, `const SERVER_URL = ${JSON.stringify(url)};\nconst HEADLESS = ${JSON.stringify(settings)};\n`);
    writePrefs(profile, dirs.downloads);
    allowUserScripts(profile, extensionDir, userScripts);
    // Where Firefox writes the port it took (not an earlier run's).
    const addressFile = path.join(profile, "WebDriverBiDiServer.json");
    fs.rmSync(addressFile, { force: true });
    child = spawn(firefox, ["--headless", "--no-remote", "--wait-for-browser", "--profile", profile, "--remote-debugging-port", "0", "about:blank"], {
      stdio: ["ignore", "pipe", "pipe"], windowsHide: true, env: { ...process.env, MOZ_CRASHREPORTER_DISABLE: "1" },
    });
    const keepLog = (data) => (log = (log + data).slice(-4000));
    child.stdout.on("data", keepLog);
    child.stderr.on("data", keepLog);
    await new Promise((resolve, reject) => child.once("spawn", resolve).once("error", reject));
    lock?.write(child.pid);
    child.once("exit", () => {
      if (ended) return;
      quit(new Error("it quit by itself"));
      end("it quit by itself").catch(() => {});
      onGone("it quit by itself");
    });

    let address = null;
    while (!address) {
      try {
        const { ws_host: host, ws_port: port } = JSON.parse(fs.readFileSync(addressFile, "utf8"));
        if (host && port) address = `ws://${host}:${port}/session`;
      } catch {
        // (Not there yet, or half written.)
      }
      if (!address) await sleep(100);
      if (ended) throw new Error("it closed while starting");
    }
    control = new WebSocket(address);
    await new Promise((resolve, reject) => control.once("open", resolve).once("error", reject));
    control.on("error", () => {});
    let commands = 0;
    const command = (method, params) => new Promise((resolve, reject) => {
      const id = ++commands;
      const answer = (data) => {
        const msg = JSON.parse(data.toString("utf8"));
        if (msg.id !== id) return;
        control.off("message", answer);
        if (msg.type === "error") reject(new Error(`${method}: ${msg.message || msg.error}`));
        else resolve(msg.result);
      };
      control.on("message", answer);
      control.once("close", () => reject(new Error(`${method}: Firefox closed the connection`)));
      control.send(JSON.stringify({ id, method, params }));
    });
    await command("session.new", { capabilities: {} });
    await command("webExtension.install", { extensionData: { type: "path", path: extensionDir } });
    await firstConnection;
  }

  const aborted = new Promise((_, reject) => signal?.addEventListener("abort", () => reject(new Error("Cancelled.")), { once: true }));
  const tooSlow = sleep(START_MS).then(() => {
    throw new Error(`it didn't get ready within ${START_MS / 1000} s`);
  });
  const starting = start();
  // (Whichever loses the race has no one waiting for it.)
  for (const promise of [starting, quitEarly, aborted, tooSlow]) promise.catch(() => {});
  try {
    if (signal?.aborted) throw new Error("Cancelled.");
    await Promise.race([starting, quitEarly, aborted, tooSlow]);
  } catch (err) {
    await end("it didn't start");
    const said = log.trim().split("\n").filter((line) => /error|fail|lock|already/i.test(line)).slice(-3).join("\n");
    throw new Error(`${err.message}${said ? `\nFirefox said: ${said}` : ""}`);
  }

  return {
    kept,
    downloads: dirs.downloads,
    get ended() { return ended; },
    // As sendToExtension, for this browser.
    call(tool, args, callSignal, timeoutMs) {
      return new Promise((resolve, reject) => {
        if (callSignal?.aborted) return reject(new Error("Cancelled."));
        if (ended) return reject(new Error("The headless Firefox is closed."));
        const id = `h${prefix}-${++ids}`;
        const settle = (settler) => (value) => {
          clearTimeout(timer);
          pending.delete(id);
          callSignal?.removeEventListener("abort", cancel);
          settler(value);
        };
        const message = { id, type: "tool_request", tool, args, serverVersion: version };
        const entry = { resolve: settle(resolve), reject: settle(reject), message, expiresAt: Date.now() + timeoutMs };
        const timer = setTimeout(() => entry.reject(new Error(`Tool request timed out after ${Math.round(timeoutMs / 1000)}s. ${unknownOutcome}`)), timeoutMs);
        const cancel = () => {
          if (extension?.readyState === WebSocket.OPEN) extension.send(JSON.stringify({ type: "tool_cancel", id }));
          entry.reject(new Error("Cancelled."));
        };
        callSignal?.addEventListener("abort", cancel, { once: true });
        pending.set(id, entry);
        // (Without a connection just now, it goes out at the next: see attach.)
        if (extension?.readyState === WebSocket.OPEN) extension.send(JSON.stringify({ ...message, timeLeft: timeoutMs }));
      });
    },
    // The user changed the blocked sites. (Without a connection just now, it
    // goes out at the next: see attach.)
    blockSites(blockedSites) {
      blocked = blockedSites;
      if (extension?.readyState === WebSocket.OPEN) extension.send(JSON.stringify({ type: "headless_settings", blockedSites }));
    },
    stop: end,
  };
}
