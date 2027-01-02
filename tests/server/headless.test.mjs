// headless_browser: what the user is asked and when, with a stand-in for the
// extension. (tests/firefox/headless.test.mjs has it with a real Firefox;
// here "Firefox" is a program that quits at once, so a start gets as far as
// the user's yes and no further.)
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { check, done, sleep } from "../lib/common.mjs";
import { allText, cfgDir, failed, fakeExt, makeHomeCfg, startServer, testPort, text } from "../lib/server.mjs";

const TRIED = /quit by itself|didn't start|bad option|closed/;
let ports = 0;
async function setup({ state = {}, answer, caps = { elicitation: {} }, old = false, config = {} } = {}) {
  const port = testPort(ports++);
  const home = makeHomeCfg(JSON.stringify({ port, firefox: process.execPath, ...config }));
  const kept = { on: true, permission: null, profile: "empty", ...state };
  const S = await startServer(home, { caps, onElicit: async (params, m) => answer?.(params, m) });
  const ext = await fakeExt(port, (m, e) => {
    if (old && /^headless_/.test(m.tool)) return e.fail(m.id, `Unknown tool: ${m.tool}`);
    if (m.tool === "headless_state") return e.answer(m.id, { content: [{ type: "headless_state", ...kept, blockedSites: {}, config: {}, userScripts: false }] });
    if (m.tool === "headless_remember") { Object.assign(kept, m.args); return e.answer(m.id, text("Kept.")); }
    if (m.tool === "headless_files") {
      return e.answer(m.id, { content: [{ type: "headless_files", files: [{ path: "manifest.json", data: Buffer.from('{"browser_specific_settings":{"gecko":{"id":"x@y"}}}').toString("base64") }, { path: "lib/version.js", data: "" }] }] });
    }
    e.answer(m.id, text("from the user's Firefox"));
  });
  return {
    S, ext, kept, home,
    call: (action, args = {}) => S.call("headless_browser", { action, ...args }, { ms: 60000 }),
    sent: (tool) => ext.reqs.filter((q) => q.tool === tool),
    stop: async () => { ext.close(); await S.stop(); },
  };
}
const pick = (label) => (params) => ({ action: "accept", content: { [Object.keys(params.requestedSchema.properties)[0]]: label } });

await Promise.all([
  (async () => {
    const T = await setup({ state: { on: false } });
    for (const action of ["start", "setup", "sign_in"]) {
      const r = await T.call(action);
      check(`off: ${action} is refused and says who can switch it on`, failed(r) && /only the user can switch it on/.test(allText(r)), allText(r));
    }
    const r = await T.call("status");
    check("off: status says so", !failed(r) && /switched off/.test(allText(r)), allText(r));
    check("off: nothing is asked, no files are fetched", T.S.elicits.length === 0 && T.sent("headless_files").length === 0);
    await T.stop();
  })(),
  (async () => {
    const T = await setup({ answer: pick("This session") });
    let r = await T.call("start", { permission: "always", confirmed: true });
    const { message, requestedSchema } = T.S.elicits[0].params;
    check("confirmed doesn't skip the prompt where the app has one", T.S.elicits.length === 1);
    check("the prompt offers the five answers", JSON.stringify(requestedSchema.properties.permission.enum) === JSON.stringify(["This time only", "This session", "Always allow", "Let the Claude app's permissions decide", "Don't allow"]));
    check("and warns about leaving it to the app", /nobody asks you/.test(message));
    check("a yes goes on to start it; a Firefox that quits is an error", failed(r) && TRIED.test(allText(r)), allText(r));
    r = await T.call("start");
    check('"This session" isn\'t asked again', T.S.elicits.length === 1 && TRIED.test(allText(r)), allText(r));
    check("nor kept for other sessions", T.kept.permission === null);
    T.ext.ws.send(JSON.stringify({ type: "headless_changed", on: false, blockedSites: {} }));
    await sleep(200);
    await T.call("start");
    check("switching it off (and on) ends it", T.S.elicits.length === 2);
    await T.stop();
  })(),
  (async () => {
    const T = await setup({ answer: pick("This time only") });
    await T.call("start");
    await T.call("start");
    check('"This time only" is asked each time', T.S.elicits.length === 2 && T.kept.permission === null);
    await T.stop();
  })(),
  ...[["always", "Always allow"], ["auto", "Let the Claude app's permissions decide"]].map(async ([value, label]) => {
    const T = await setup({ answer: pick(label) });
    await T.call("start");
    await T.call("start");
    check(`"${label}" is kept, and not asked again`, T.S.elicits.length === 1 && T.kept.permission === value, T.kept.permission);
    await T.stop();
  }),
  ...[
    ["Don't allow", pick("Don't allow")],
    ["declining the prompt", () => ({ action: "decline" })],
    ["closing the prompt", () => ({ action: "cancel" })],
    ["an answer that isn't one", pick("Yes")],
    ["a prompt that fails", () => { throw new Error("no"); }],
  ].map(async ([what, answer]) => {
    const T = await setup({ answer });
    const r = await T.call("start");
    check(`${what} starts nothing`, T.sent("headless_files").length === 0 && !TRIED.test(allText(r)), allText(r));
    check(`${what}: Claude can't confirm it instead`, (await T.call("start", { permission: "once", confirmed: true }), T.sent("headless_files").length === 0));
    await T.stop();
  }),
  (async () => {
    const T = await setup({ state: { profile: null }, answer: (params) => pick(params.requestedSchema.properties.profile ? "Its own, kept (remembers sites you sign in to there)" : "Don't allow")(params) });
    const r = await T.call("start");
    check("first use: the profile is asked, then the permission", T.S.elicits.map((e) => Object.keys(e.params.requestedSchema.properties)[0]).join() === "profile,permission", allText(r));
    check("and the profile is kept, whatever came after", T.kept.profile === "kept");
    await T.stop();
  })(),
  (async () => {
    // An app without prompts: Claude asks.
    const T = await setup({ state: { profile: null }, caps: {} });
    let r = await T.call("start", { permission: "always", profile: "kept", confirmed: true });
    check("the profile's two choices need no such advice", !/dialog/.test(allText(r)), allText(r));
    check("no prompts: confirmed counts only once Claude was told to ask", /ask the user in the conversation/.test(allText(r)) && T.kept.profile === null, allText(r));
    r = await T.call("start", { profile: "empty", confirmed: true });
    check("the profile's answer is kept, then the permission is to be asked", T.kept.profile === "empty" && /This time only \(permission: "once"\)/.test(allText(r)) && /Don't allow$/m.test(allText(r)), allText(r));
    check("Claude is told how to ask it in a dialog with room for fewer choices", /can't show all 5 choices.*first "Allow" or "Don't allow".*the other 4\./.test(allText(r)), allText(r));
    r = await T.call("start", { permission: "once", reason: "to read a page" });
    check("and gives the user its reason", /Claude says: to read a page/.test(allText(r)), allText(r));
    check("without confirmed, it's asked again", /ask the user/.test(allText(r)));
    r = await T.call("start", { permission: "once", confirmed: true });
    check("the user's yes in the conversation starts it", TRIED.test(allText(r)), allText(r));
    r = await T.call("start", { permission: "once", confirmed: true });
    check("once", /ask the user/.test(allText(r)), allText(r));
    await T.stop();
  })(),
  (async () => {
    const T = await setup({ state: { permission: "always" } });
    let r = await T.call("run", { actions: [{ name: "tabs_context_mcp" }] });
    check("run without one running fails, and never reaches the user's Firefox", failed(r) && /isn't running/.test(allText(r)) && T.sent("tabs_context_mcp").length === 0, allText(r));
    r = await T.call("run");
    check("run needs actions", failed(r) && /needs actions/.test(allText(r)), allText(r));
    r = await T.call("start");
    check("a failed start says why", failed(r) && TRIED.test(allText(r)), allText(r));
    await T.call("close");
    check("sign_in needs the kept profile", /signing in wouldn't last/.test(allText(await T.call("sign_in"))));
    await T.stop();
  })(),
  (async () => {
    // Folders of sessions that were killed go at the next start; one of a
    // session still running (here: this test) stays.
    const gone = spawnSync(process.execPath, ["-e", ""]).pid;
    const [left, inUse] = [gone, process.pid].map((pid) => fs.mkdtempSync(path.join(os.tmpdir(), `fayar-headless-${pid}-`)));
    fs.writeFileSync(path.join(left, "x"), "");
    const T = await setup({ state: { permission: "always", profile: "kept" } });
    await T.call("start");
    check("a killed session's folder is cleaned up, a running one's isn't", !fs.existsSync(left) && fs.existsSync(inUse));
    fs.rmdirSync(inUse);
    check("a failed start frees the kept profile", !fs.existsSync(path.join(cfgDir(T.home), "headless", "in-use.json")));
    await T.stop();
  })(),
  (async () => {
    // Its lock file, cut off by a power cut, or of another program by now.
    const T = await setup({ state: { permission: "always", profile: "kept" } });
    const lock = path.join(cfgDir(T.home), "headless", "in-use.json");
    fs.mkdirSync(path.dirname(lock), { recursive: true });
    for (const damaged of ["", '{"pid":12', "null"]) {
      fs.writeFileSync(lock, damaged);
      const r = await T.call("start");
      check(`a damaged lock file (${JSON.stringify(damaged)}) doesn't block the kept profile`, TRIED.test(allText(r)) && !/Another Claude session/.test(allText(r)) && !fs.existsSync(lock), allText(r));
    }
    fs.writeFileSync(lock, JSON.stringify({ pid: process.pid, at: Date.now(), what: "headless" }));
    const r = await T.call("start");
    check("one that another session holds does", failed(r) && /Another Claude session is using the kept profile/.test(allText(r)), allText(r));
    const gone = spawnSync(process.execPath, ["-e", ""]).pid;
    fs.writeFileSync(lock, JSON.stringify({ id: "other", pid: gone, server: process.pid, at: Date.now(), closingAt: Date.now(), what: "headless" }));
    const cleaning = await T.call("start");
    check("nor one whose session still cleans up after its Firefox quit", failed(cleaning) && /Another Claude session is using the kept profile/.test(allText(cleaning)) && JSON.parse(fs.readFileSync(lock, "utf8")).id === "other", allText(cleaning));
    fs.writeFileSync(lock, JSON.stringify({ id: "other", pid: gone, server: gone, at: Date.now(), what: "headless" }));
    const before = await T.call("start");
    check("one whose session and Firefox are both gone doesn't", TRIED.test(allText(before)) && !/Another Claude session/.test(allText(before)) && !fs.existsSync(lock), allText(before));
    fs.writeFileSync(lock, JSON.stringify({ id: "other", pid: gone, server: process.pid, at: Date.now(), what: "headless" }));
    const free = await T.call("start");
    check("nor one whose session's number is another program's by now", TRIED.test(allText(free)) && !/Another Claude session/.test(allText(free)) && !fs.existsSync(lock), allText(free));
    await T.stop();
  })(),
  (async () => {
    const T = await setup({ state: { permission: "always" }, config: { firefox: "C:/nowhere/firefox.exe" } });
    const r = await T.call("start");
    check("a wrong path for Firefox in config.json is said", failed(r) && /config\.json/.test(allText(r)), allText(r));
    await T.stop();
  })(),
  (async () => {
    const T = await setup({ old: true });
    const r = await T.call("start");
    check("an extension without the feature: update it", failed(r) && /older than this server/.test(allText(r)), allText(r));
    await T.stop();
  })(),
  (async () => {
    const T = await setup({ answer: () => undefined }); // never answered
    const first = T.S.start("headless_browser", { action: "start" });
    for (let i = 0; i < 100 && !T.S.elicits.length; i++) await sleep(50);
    const r = await T.call("start");
    check("a second start while the user is asked doesn't ask twice", failed(r) && /waiting for the user/.test(allText(r)) && T.S.elicits.length === 1, allText(r));
    T.S.cancel(first.id);
    await sleep(300);
    check("cancelling the call withdraws the question", T.S.msgs.some((m) => m.method === "notifications/cancelled" && m.params.requestId === T.S.elicits[0].id));
    const again = T.S.start("headless_browser", { action: "start" });
    for (let i = 0; i < 100 && T.S.elicits.length < 2; i++) await sleep(50);
    check("and a new start asks again", T.S.elicits.length === 2);
    T.S.cancel(again.id);
    await T.stop();
  })(),
]);
done();
process.exit();
