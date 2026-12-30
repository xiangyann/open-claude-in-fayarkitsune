// file_upload black-box tests.
import fs from "node:fs";
import path from "node:path";
import { check, done, sleep } from "../lib/common.mjs";
import { makeHome, startServer, fakeExt, text, failed, allText, bodyOf, tabsContext, testPort } from "../lib/server.mjs";

const st = {};
const reset = () => Object.assign(st, {
  tabs: [{ tabId: 7, title: "My Page", url: "https://site.test/path?q=1", sharedByUser: false }],
  check: (a) => text(JSON.stringify({ ok: true, origin: "https://site.test", tabId: a.tabId })),
  upload: () => text("Uploaded."),
  contextFails: false,
});
reset();
const mk = async (port, caps, onElicit) => {
  const home = makeHome(port);
  const s = await startServer(home, { caps, onElicit });
  const got = [];
  const ext = await fakeExt(port, (m, e) => {
    got.push(m);
    const a = m.args || {};
    if (m.tool === "tabs_context_mcp") return st.contextFails ? e.fail(m.id, "no context") : e.answer(m.id, tabsContext(st.tabs));
    if (m.tool === "upload_files" && a.check) { const r = st.check(a); return r.__fail ? e.fail(m.id, r.__fail) : e.answer(m.id, r); }
    if (m.tool === "upload_files") return e.answer(m.id, st.upload(a));
    e.answer(m.id, text("ok"));
  });
  return { s, got, ext, home, up: (args) => s.call("file_upload", { ref: "ref_1", tabId: 7, ...args }) };
};
const sent = (got) => got.filter((g) => g.tool === "upload_files" && g.args.files);
const checks = (got) => got.filter((g) => g.tool === "upload_files" && g.args.check);
const mkfile = (home, name, content = "x") => { const f = path.join(home, name); fs.writeFileSync(f, content); return f; };

// ================= no elicitation =================
{
  const { s, got, ext, home, up } = await mk(testPort(0), {});
  const f = mkfile(home, "a.txt", "alpha");
  const rf = fs.realpathSync.native(f);
  let r;
  // path validation
  for (const [why, p, re] of [
    ["relative path", "a.txt", /isn't an absolute path/],
    ["dot-relative", "./a.txt", /isn't an absolute path/],
    ["home-relative", "~/a.txt", /isn't an absolute path/],
    ["drive-relative", "C:a.txt", /isn't an absolute path/],
    ["UNC path (backslash)", "\\\\127.0.0.1\\share\\a.txt", /network share/],
    ["UNC path (slash)", "//127.0.0.1/share/a.txt", /network share/],
    ["missing file", path.join(home, "nope.txt"), /doesn't exist/],
    ["a directory", home, /isn't a file/],
  ]) {
    got.length = 0;
    r = await up({ paths: [p] });
    check(`${why}: error, extension not contacted`, failed(r) && re.test(allText(r)) && got.length === 0, allText(r).slice(0, 200));
  }
  got.length = 0;
  r = await up({ paths: [f, "relative.txt"] });
  check("one bad path among good ones refuses the whole call", failed(r) && got.length === 0);
  // size limit
  const exact = path.join(home, "exact.bin"); fs.writeFileSync(exact, Buffer.alloc(10 * 1024 * 1024));
  const over = path.join(home, "over.bin"); fs.writeFileSync(over, Buffer.alloc(10 * 1024 * 1024 + 1));
  got.length = 0;
  r = await up({ paths: [over] });
  check("10 MB + 1 byte refused with the limit in the message", failed(r) && /11 MB; at most 10 MB/.test(allText(r)) && got.length === 0, allText(r).slice(0, 200));
  r = await up({ paths: [exact, f] });
  check("total over 10 MB across files refused", failed(r) && /at most 10 MB/.test(allText(r)) && got.length === 0, allText(r).slice(0, 200));
  r = await up({ paths: [exact] });
  check("exactly 10 MB passes the size check (goes on to ask)", !failed(r) && /can't show a confirmation prompt/.test(allText(r)), allText(r).slice(0, 200));
  const empty = mkfile(home, "empty.txt", "");
  got.length = 0;
  r = await up({ paths: [empty] });
  check("an empty file is allowed to be asked about", !failed(r) && /can't show a confirmation prompt/.test(allText(r)), allText(r).slice(0, 200));
  // duplicates dedupe
  got.length = 0;
  r = await up({ paths: [f, f, rf] });
  check("duplicate paths counted once in the check", checks(got)[0]?.args.count === 1, JSON.stringify(checks(got)[0]?.args));
  check("check request shape {tabId, ref, check:true, count}", JSON.stringify(Object.keys(checks(got)[0].args).sort()) === '["check","count","ref","tabId"]', JSON.stringify(checks(got)[0].args));
  // check answer parsing
  const base = async (checkReply, label, re) => {
    st.check = checkReply; got.length = 0;
    const x = await up({ paths: [f] });
    check(label, failed(x) && re.test(allText(x)) && sent(got).length === 0, allText(x).slice(0, 250));
    reset();
    return x;
  };
  await base(() => text(JSON.stringify({ ok: false, error: "not a file input" })), "check ok:false -> error, nothing sent", /couldn't be checked/);
  await base(() => text("not json"), "check answer not JSON -> error", /couldn't be checked/);
  await base(() => ({ content: [] }), "check answer empty content -> error", /couldn't be checked/);
  await base(() => text(JSON.stringify({ ok: "yes" })), "check ok not exactly true -> error", /couldn't be checked/);
  await base(() => ({ __fail: "Error: that is not a file input" }), "extension error on the check is returned as is", /not a file input/);
  await base(() => ({ ...text("Error: single file only"), isError: true }), "isError on the check is returned as is", /single file only/);
  await base(() => text("{bad json\nok"), "malformed first line -> error", /couldn't be checked/);
  // asked in conversation: page naming
  st.check = (a) => text(JSON.stringify({ ok: true, origin: "https://site.test", tabId: a.tabId }) + "\n\nA dialog appeared: alert('hi')");
  got.length = 0;
  r = await up({ paths: [f] });
  const msg = allText(r);
  check("ask-in-conversation text names file and the site (origin only, no path)", msg.includes(rf) && msg.includes("https://site.test (page title: My Page)") && !msg.includes("/path?q=1"), msg.slice(0, 400));
  check("... tells to call again with the same arguments and confirmed: true", /confirmed: true/.test(msg) && /same arguments/.test(msg));
  check("... dialog notes after the first JSON line are appended at the end", /\n\nA dialog appeared: alert\('hi'\)$/.test(r.result.content.at(-1).text), JSON.stringify(r.result.content.at(-1)));
  check("... no file data sent yet", sent(got).length === 0);
  // confirmed flow
  got.length = 0;
  st.check = (a) => text(JSON.stringify({ ok: true, origin: "https://site.test", tabId: a.tabId }) + "\n\nA dialog appeared: confirm('x')");
  r = await up({ paths: [f], confirmed: true });
  check("confirmed:true right after the ask uploads", !failed(r) && sent(got).length === 1 && sent(got)[0].args.files[0].name === "a.txt" && sent(got)[0].args.files[0].type === "text/plain" && Buffer.from(sent(got)[0].args.files[0].data, "base64").toString() === "alpha", allText(r).slice(0, 200));
  check("... the check is run again before the upload", checks(got).length === 1);
  check("... dialog notes after the upload's own text too", /Uploaded\.\n\nA dialog appeared: confirm\('x'\)$/.test(r.result.content.at(-1).text), JSON.stringify(r.result.content.at(-1)));
  reset();
  got.length = 0;
  r = await up({ paths: [f], confirmed: true });
  check("the confirmation is used up: confirmed:true again asks again", !failed(r) && sent(got).length === 0 && /can't show a confirmation prompt/.test(allText(r)), allText(r).slice(0, 200));
  // confirmed with different arguments after an ask
  got.length = 0;
  const g2 = mkfile(home, "b.txt", "beta");
  await up({ paths: [f] });
  r = await up({ paths: [g2], confirmed: true });
  check("confirmed:true for other files than asked: asks again, no upload", sent(got).length === 0 && /can't show a confirmation prompt/.test(allText(r)), allText(r).slice(0, 150));
  r = await s.call("file_upload", { paths: [f], ref: "ref_2", tabId: 7, confirmed: true });
  check("confirmed:true for another ref than asked: asks again", sent(got).length === 0 && /can't show a confirmation prompt/.test(allText(r)));
  r = await s.call("file_upload", { paths: [f], ref: "ref_1", tabId: 8, confirmed: true });
  check("confirmed:true for another tab than asked: asks again", sent(got).length === 0 && /can't show a confirmation prompt/.test(allText(r)));
  // confirmed:true with no ask ever
  got.length = 0;
  const never = mkfile(home, "never.txt", "n");
  r = await up({ paths: [never], confirmed: true });
  check("confirmed:true with no earlier ask never uploads", sent(got).length === 0 && /can't show a confirmation prompt/.test(allText(r)));
  // the files uploaded are those agreed, multiple, mime types
  const mime = { "p.PNG": "image/png", "q.jpeg": "image/jpeg", "r.pdf": "application/pdf", "s.unknownext": "application/octet-stream", "t": "application/octet-stream", "u.JSON": "application/json" };
  const paths = Object.keys(mime).map((n) => mkfile(home, n, "d-" + n));
  got.length = 0;
  await up({ paths });
  r = await up({ paths, confirmed: true });
  const files = sent(got)[0]?.args.files || [];
  check("several files: names, MIME types (case-insensitive ext), data", !failed(r) && files.length === 6 && files.every((x) => x.type === mime[x.name] && Buffer.from(x.data, "base64").toString() === "d-" + x.name), JSON.stringify(files.map((x) => [x.name, x.type])));
  // frame from another site; context lookup failing
  st.check = (a) => text(JSON.stringify({ ok: true, origin: "https://ads.other.test", tabId: a.tabId }));
  r = await up({ paths: [f] });
  check("input in a frame of another site: prompt says so", /a frame from https:\/\/ads\.other\.test on https:\/\/site\.test \(page title: My Page\)/.test(allText(r)), allText(r).slice(0, 300));
  st.check = (a) => text(JSON.stringify({ ok: true, origin: "https://site.test", tabId: 42 }));
  st.tabs = [{ tabId: 42, title: "Reopened", url: "https://site.test/z" }];
  r = await up({ paths: [f] });
  check("check answering a different tabId: the prompt names that tab", /Reopened/.test(allText(r)), allText(r).slice(0, 300));
  reset(); st.contextFails = true;
  r = await up({ paths: [f] });
  check("tabs lookup failing: falls back to 'tab N'", /to tab 7\./.test(allText(r)) || /tab 7/.test(allText(r)), allText(r).slice(0, 300));
  reset();
  st.tabs = [{ tabId: 7, title: "Evil \"quoted\" [brackets] (x) <b>https://bank.test</b> `tick` " + "x".repeat(100), url: "https://site.test/" }];
  r = await up({ paths: [f] });
  const pn = /page title: ([^)]*)\)/.exec(allText(r))?.[1] || "";
  check("page title: quotes/brackets removed and shortened to 60 + ellipsis", !/["'`()\[\]{}<>]/.test(pn) && pn.endsWith("…") && pn.length <= 61, pn);
  reset();
  st.tabs = [{ tabId: 7, title: "", url: "https://site.test/p" }];
  r = await up({ paths: [f] });
  check("empty title: just the site", /to https:\/\/site\.test\./.test(allText(r)) && !/page title/.test(allText(r)), allText(r).slice(0, 300));
  reset();
  st.tabs = [{ tabId: 7, title: "T", url: "not a url" }];
  r = await up({ paths: [f] });
  check("unparsable tab URL doesn't crash", /not a url/.test(allText(r)), allText(r).slice(0, 300));
  reset();
  // symlink in the path: shows the real file
  const link = path.join(home, "innocent.txt");
  let linked = true;
  try { fs.symlinkSync(f, link); } catch { linked = false; }
  if (linked) {
    r = await up({ paths: [link] });
    check("a symlink is shown by the file it leads to", allText(r).includes(rf) && !allText(r).includes("innocent.txt"), allText(r).slice(0, 300));
  } else console.log("SKIP  symlink tests (no privilege)");

  // file replaced between the ask and the confirmed upload
  const mkAsked = async (name, content = "orig") => {
    const file = mkfile(home, name, content);
    await up({ paths: [file] });
    return file;
  };
  got.length = 0;
  let t = await mkAsked("swap.txt");
  fs.writeFileSync(t + ".new", "evil"); fs.renameSync(t + ".new", t);
  r = await up({ paths: [t], confirmed: true });
  check("file replaced by another (rename over) after the ask: refused", failed(r) && /replaced by another file\. Nothing was uploaded/.test(allText(r)) && sent(got).length === 0, allText(r).slice(0, 300));
  t = await mkAsked("grow.txt", "small");
  fs.writeFileSync(t, Buffer.alloc(10 * 1024 * 1024 + 5));
  r = await up({ paths: [t], confirmed: true });
  check("file grown past the limit after the ask: refused", failed(r) && /at most 10 MB|grown past the upload limit/.test(allText(r)) && sent(got).length === 0, allText(r).slice(0, 300));
  t = await mkAsked("gone.txt");
  fs.rmSync(t);
  r = await up({ paths: [t], confirmed: true });
  check("file deleted after the ask: error, nothing uploaded", failed(r) && sent(got).length === 0, allText(r).slice(0, 300));
  t = await mkAsked("dirnow.txt");
  fs.rmSync(t); fs.mkdirSync(t);
  r = await up({ paths: [t], confirmed: true });
  check("file replaced by a directory after the ask: error", failed(r) && sent(got).length === 0, allText(r).slice(0, 300));
  if (linked) {
    t = await mkAsked("tolink.txt");
    const secret = mkfile(home, "secret.txt", "SECRET");
    fs.rmSync(t); fs.symlinkSync(secret, t);
    r = await up({ paths: [t], confirmed: true });
    check("file replaced by a symlink after the ask: nothing uploaded (asks again)", sent(got).length === 0 && !JSON.stringify(got).includes(Buffer.from("SECRET").toString("base64")), allText(r).slice(0, 300));
  }
  // extension error on the real upload is returned
  st.upload = () => ({ __x: 1 });
  await up({ paths: [f] });
  st.upload = null;
  await s.stop(); ext.close();
}

// ================= with elicitation =================
{
  const answers = [];
  const { s, got, ext, home, up } = await mk(testPort(1), { elicitation: { form: {} } }, async () => answers.shift() ?? { action: "decline" });
  reset();
  const f = mkfile(home, "e.txt", "eps");
  const rf = fs.realpathSync.native(f);
  let r;
  st.check = (a) => text(JSON.stringify({ ok: true, origin: "https://site.test", tabId: a.tabId }) + "\n\nNote: a dialog was dismissed");
  answers.push({ action: "decline" });
  got.length = 0;
  r = await up({ paths: [f, f] });
  const e = s.elicits.at(-1)?.params;
  check("prompt: names the site and lists the file once", e?.message.includes("to https://site.test (page title: My Page):") && e.message.split(rf).length === 2 && /a file from this computer/.test(e.message), e?.message);
  check("prompt: upload boolean, default false, required", e?.requestedSchema?.properties?.upload?.type === "boolean" && e.requestedSchema.properties.upload.default === false && e.requestedSchema.required?.[0] === "upload", JSON.stringify(e?.requestedSchema));
  check("decline: 'chose not to upload', note after, nothing sent", !failed(r) && /The user chose not to upload the files\.\n\nNote: a dialog was dismissed$/.test(allText(r)) && sent(got).length === 0, allText(r));
  answers.push({ action: "accept", content: { upload: true } });
  r = await up({ paths: [f, mkfile(home, "e2.txt", "two")] });
  check("prompt with 2 files says '2 files'", /upload 2 files from this computer/.test(s.elicits.at(-1).params.message));
  check("accept: uploads both files, result + note", !failed(r) && sent(got).at(-1)?.args.files.length === 2 && /Uploaded\.\n\nNote: a dialog was dismissed$/.test(allText(r)), allText(r));
  // confirmed:true is not an override of a "no"
  answers.push({ action: "decline" });
  got.length = 0;
  r = await up({ paths: [f], confirmed: true });
  check("confirmed:true with a prompt-capable app still prompts (declined -> nothing sent)", /chose not to upload/.test(allText(r)) && sent(got).length === 0 && s.elicits.length >= 3, allText(r));
  // prompt error then confirmed:true cannot upload
  answers.push({ __error: "client broke" });
  r = await up({ paths: [f] });
  check("prompt error: reported, nothing uploaded", failed(r) && /didn't get an answer \(.*client broke.*\)/.test(allText(r)) && sent(got).length === 0, allText(r));
  answers.push({ action: "decline" });
  r = await up({ paths: [f], confirmed: true });
  check("after a failed prompt, confirmed:true does not skip the prompt", sent(got).length === 0 && /chose not to upload/.test(allText(r)), allText(r));
  // file swapped while the prompt is open
  let release;
  s.onElicit = () => new Promise((res) => { release = () => res({ action: "accept", content: { upload: true } }); });
  const t = mkfile(home, "swap2.txt", "orig");
  got.length = 0;
  const call = s.start("file_upload", { paths: [t], ref: "ref_1", tabId: 7 });
  for (let i = 0; i < 100 && !release; i++) await sleep(25);
  fs.writeFileSync(t + ".n", "other"); fs.renameSync(t + ".n", t);
  release();
  r = await call.wait();
  check("file swapped while the prompt is open: refused after the yes", failed(r) && /replaced by another file/.test(allText(r)) && sent(got).length === 0, allText(r));
  // growth while open
  release = null;
  const t2 = mkfile(home, "grow2.txt", "orig");
  const call2 = s.start("file_upload", { paths: [t2], ref: "ref_1", tabId: 7 });
  for (let i = 0; i < 100 && !release; i++) await sleep(25);
  fs.writeFileSync(t2, Buffer.alloc(11 * 1024 * 1024));
  release();
  r = await call2.wait();
  check("file grown past 10 MB while the prompt is open: refused", failed(r) && sent(got).length === 0, allText(r));
  // cancel while prompt is open
  release = null;
  const call3 = s.start("file_upload", { paths: [f], ref: "ref_1", tabId: 7 });
  for (let i = 0; i < 100 && !release; i++) await sleep(25);
  s.cancel(call3.id);
  await sleep(300);
  release?.();
  await sleep(500);
  check("cancel while the prompt is open: nothing uploaded even if the user then says yes", sent(got).length === 0);
  // cancelled before the check finished: abort signal
  // client capability variants
  await s.stop(); ext.close();
}
for (const [label, caps, prompts] of [
  ["elicitation: {} (older form)", { elicitation: {} }, true],
  ["elicitation: {form:{}, url:{}}", { elicitation: { form: {}, url: {} } }, true],
  ["elicitation: {url:{}} only", { elicitation: { url: {} } }, false],
  ["no elicitation capability", {}, false],
]) {
  const port = testPort(1);
  reset();
  const { s, got, ext, home, up } = await mk(port, caps, async () => ({ action: "decline" }));
  const f = mkfile(home, "c.txt", "c");
  const r = await up({ paths: [f] });
  check(`capability ${label}: ${prompts ? "prompts" : "asks in conversation"}`, prompts ? s.elicits.length === 1 && /chose not to upload/.test(allText(r)) : s.elicits.length === 0 && /can't show a confirmation prompt/.test(allText(r)), allText(r).slice(0, 150));
  await s.stop(); ext.close();
}
done();
process.exit();
