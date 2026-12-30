// The headless switch as it's stored, and the list of files the server gets
// for the headless Firefox's copy of the extension; and that copy left alone.
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import os from "node:os";
import { headlessDirs, isSnap } from "../../host/headless.js";
import { check, done, REPO } from "../lib/common.mjs";

const read = (...p) => fs.readFileSync(path.join(REPO, ...p), "utf8");
const load = (stored) => {
  const context = vm.createContext({ chrome: { storage: { local: { get: async () => { if (stored === "broken") throw new Error("no storage"); return { headless: stored }; } } } } });
  return vm.runInContext(`${read("extension", "lib", "headless-setting.js")}\nloadHeadless()`, context);
};
const same = async (what, stored, want) => {
  const got = await load(stored);
  check(what, JSON.stringify(got) === JSON.stringify(want), JSON.stringify(got));
};
const off = { on: false, permission: null, profile: null };
// ---------- where its things go ----------
const dir = fs.mkdtempSync(path.join(os.tmpdir(), "fayar-test-snap-"));
const program = (name, data) => { fs.writeFileSync(path.join(dir, name), data); return path.join(dir, name); };
const wrapper = program("firefox", "#!/bin/sh\nexec /snap/bin/firefox \"$@\"\n");
const normal = program("firefox-bin", "\x7fELF");
check("Ubuntu's /usr/bin/firefox, a script that runs the snap, is one; another program isn't", isSnap(wrapper, "linux") && !isSnap(normal, "linux") && !isSnap(path.join(dir, "gone"), "linux"));
check("... and only on Linux", !isSnap(wrapper, "win32") && !isSnap(wrapper, "darwin"));
const inSnap = path.join(os.homedir(), "snap", "firefox", "common");
const [snap, other] = [headlessDirs(wrapper, "linux"), headlessDirs(normal, "linux")];
check("a snap gets the folder it can read, for all of it", Object.values(snap).every((d) => d.startsWith(inSnap)), JSON.stringify(snap));
check("... others the temp folder and ~/.config", other.temp === os.tmpdir() && other.kept === path.join(os.homedir(), ".config", "open-claude-in-fayarkitsune", "headless") && other.downloads === path.join(other.kept, "downloads"), JSON.stringify(other));
fs.rmSync(dir, { recursive: true });

await same("nothing stored: off", undefined, off);
await same("storage unavailable: off", "broken", off);
await same("only true is on", { on: "true" }, off);
await same("on, never asked", { on: true }, { on: true, permission: null, profile: null });
await same("a lasting permission is kept while it's on", { on: true, permission: "always", profile: "kept" }, { on: true, permission: "always", profile: "kept" });
await same("and gone when it's off; the profile stays", { on: false, permission: "always", profile: "kept" }, { on: false, permission: null, profile: "kept" });
await same("answers for one time or one session aren't lasting", { on: true, permission: "session", profile: "empty" }, { on: true, permission: null, profile: "empty" });
await same("unknown values count as not chosen", { on: true, permission: "yes", profile: "mine" }, { on: true, permission: null, profile: null });

const source = read("extension", "headless.js");
const listed = vm.runInNewContext(/const EXTENSION_FILES = (\[[\s\S]*?\]);/.exec(source)[1]);
const files = fs.readdirSync(path.join(REPO, "extension"), { recursive: true, withFileTypes: true })
  .filter((e) => e.isFile()).map((e) => path.relative(path.join(REPO, "extension"), path.join(e.parentPath ?? e.path, e.name)).replace(/\\/g, "/"));
const wanted = files.filter((f) => f !== "lib/server.js").sort();
check("the copy gets every file of the extension but lib/server.js", JSON.stringify([...listed].sort()) === JSON.stringify(wanted), `missing: ${wanted.filter((f) => !listed.includes(f))}; too many: ${listed.filter((f) => !wanted.includes(f))}`);
const allowed = new RegExp(/if \(!\/(\^.*?\$)\/\.test\(name\)\)/.exec(read("host", "headless.js"))[1].replace(/\\\//g, "/"));
check("the server takes all of them", listed.every((f) => allowed.test(f)), listed.filter((f) => !allowed.test(f)).join());
check("and none that leave the folder", ["../x.js", "lib/../../x.js", "/x.js", "C:/x.js", "lib/sub/x.js", "x.exe"].every((f) => !allowed.test(f)));
check("lib/server.js is where both constants are", /const SERVER_URL = "ws:\/\/127\.0\.0\.1:18765";/.test(read("extension", "lib", "server.js")) && /const HEADLESS = null;/.test(read("extension", "lib", "server.js")));

// Its server is gone: the headless Firefox closes its windows, and so ends.
// (On Windows it already ends with the server; elsewhere only this does it.)
async function alone({ headless, open }) {
  const timers = [];
  const closed = [];
  const context = vm.createContext({
    HEADLESS: headless, WebSocket: { OPEN: 1 }, serverSocket: { readyState: 3 },
    setTimeout: (run, ms) => timers.push({ run, ms }),
    chrome: { windows: { getAll: async () => [{ id: 4 }, { id: 7 }], remove: async (id) => closed.push(id) } },
  });
  vm.runInContext(source.slice(source.indexOf("const HEADLESS_ALONE_MS")) + "\nquitIfAlone();", context);
  if (open) context.serverSocket = { readyState: 1 }; // it came back meanwhile
  for (const { run } of timers) await run();
  return { closed: closed.join(), after: timers[0]?.ms };
}
let went = await alone({ headless: { config: {} } });
check("left alone, the headless Firefox closes all its windows after 15 s", went.closed === "4,7" && went.after === 15000, JSON.stringify(went));
went = await alone({ headless: { config: {} }, open: true });
check("not if its server is back by then", went.closed === "");
went = await alone({ headless: null });
check("the user's own Firefox never does", went.closed === "" && went.after === undefined);
done();
