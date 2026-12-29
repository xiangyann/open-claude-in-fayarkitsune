// browser_batch black-box tests.
import fs from "node:fs";
import path from "node:path";
import { check, done, sleep } from "../lib/common.mjs";
import { makeHome, startServer, fakeExt, text, failed, allText, bodyOf, tabsContext, testPort } from "../lib/server.mjs";

const mk = async (port, caps, onElicit) => {
  const home = makeHome(port);
  const s = await startServer(home, { caps, onElicit });
  const got = [];
  const ext = await fakeExt(port, (m, e) => {
    got.push(m);
    const a = m.args || {};
    if (m.tool === "tabs_context_mcp") return e.answer(m.id, tabsContext([{ tabId: 7, title: "Page", url: "https://site.test/x", sharedByUser: true }]));
    if (m.tool === "upload_files" && a.check) return e.answer(m.id, text(JSON.stringify({ ok: true, origin: "https://site.test", tabId: a.tabId })));
    if (m.tool === "upload_files") return e.answer(m.id, text(`Uploaded ${a.files.length} file(s)`));
    if (m.tool === "tabs_handover") return e.answer(m.id, text("moved"));
    if (m.tool === "hold") return; // never answered
    if (m.tool === "computer" && a.action === "screenshot") return e.answer(m.id, { content: [{ type: "text", text: "shot ID: screenshot_1" }, { type: "image", data: "AAAA", mimeType: "image/jpeg" }] });
    if (m.tool === "computer" && a.text === "fail") return e.answer(m.id, { ...text("Error: no focus"), isError: true });
    if (m.tool === "computer" && a.text === "throw") return e.fail(m.id, "extension blew up");
    if (m.tool === "computer" && a.text === "slow") return; // held
    if (m.tool === "read_page" && a.tabId === 99) return e.answer(m.id, { content: [{ type: "image", data: "BBBB", mimeType: "image/png" }] });
    e.answer(m.id, text(`ok ${m.tool}${a.action ? " " + a.action : ""}`));
  });
  return { s, got, ext, home };
};
const B = (s, actions, meta) => s.call("browser_batch", { actions }, { meta });
const nav = (tabId = 7, url = "https://a.test") => ({ name: "navigate", input: { url, tabId } });
const shot = (tabId = 7) => ({ name: "computer", input: { action: "screenshot", tabId } });

// ---------- no elicitation ----------
{
  const { s, got, ext, home } = await mk(testPort(0), {});
  let r;
  // schema-level rejections (SDK validates before the handler)
  for (const [why, args] of [
    ["actions omitted", {}],
    ["actions empty", { actions: [] }],
    ["actions is a string", { actions: "[]" }],
    ["26 actions (schema max)", { actions: Array.from({ length: 26 }, () => shot()) }],
    ["item without name", { actions: [{ input: {} }] }],
    ["name not a string", { actions: [{ name: 5 }] }],
    ["input is null", { actions: [{ name: "tabs_create_mcp", input: null }] }],
    ["input is an array", { actions: [{ name: "tabs_create_mcp", input: [] }] }],
  ]) {
    got.length = 0;
    r = await s.call("browser_batch", args);
    await sleep(50);
    check(`rejects: ${why}`, failed(r) && got.length === 0, allText(r).slice(0, 200));
  }
  // exactly 25 run
  got.length = 0;
  r = await B(s, Array.from({ length: 25 }, (_, i) => nav(7, `https://a.test/${i}`)), { progressToken: "p25" });
  check("25 actions all run in order", !failed(r) && got.length === 25 && got[24].args.url === "https://a.test/24", `${got.length} ${allText(r).slice(0, 100)}`);
  check("25 labels [i/25]", (r?.result?.content || []).filter((c) => /^\[\d+\/25\] navigate\nok navigate/.test(c.text)).length === 25);
  const pr = s.msgs.filter((m) => m.method === "notifications/progress" && m.params?.progressToken === "p25");
  check("25 progress notifications, increasing, total 25", pr.length === 25 && pr.every((m, i) => m.params.progress === i + 1 && m.params.total === 25), `${pr.length}`);

  // omitted input
  got.length = 0;
  r = await B(s, [{ name: "tabs_create_mcp" }, { name: "tabs_context_mcp" }]);
  check("input omitted: tools without arguments run with {}", !failed(r) && got.length === 2 && JSON.stringify(got[0].args) === "{}" && JSON.stringify(got[1].args) === "{}", JSON.stringify(got.map((g) => g.args)));
  got.length = 0;
  r = await B(s, [{ name: "navigate" }, shot()]);
  check("input omitted for a tool with required args: invalid arguments, nothing run", failed(r) && /invalid arguments \(/.test(allText(r)) && /\[1\/2\] navigate/.test(allText(r)) && got.length === 0, allText(r).slice(0, 250));
  check("... names the missing fields", /url/.test(allText(r)) && /tabId/.test(allText(r)));
  check("... says how many weren't run", /The other 1 weren't run/.test(allText(r)));

  // coercion
  got.length = 0;
  r = await B(s, [
    { name: "computer", input: { action: "left_click_drag", tabId: "7", start_coordinate: "[1, 2]", coordinate: "[3,4]" } },
    { name: "computer", input: { action: "zoom", tabId: " 7 ", region: "[0,0,10,10]" } },
  ]);
  check("coerces tabId / coordinate / start_coordinate / region strings", !failed(r) && got[0]?.args.tabId === 7 && JSON.stringify(got[0].args.start_coordinate) === "[1,2]" && JSON.stringify(got[0].args.coordinate) === "[3,4]" && got[1]?.args.tabId === 7 && JSON.stringify(got[1].args.region) === "[0,0,10,10]", JSON.stringify(got.map((g) => g.args)) + allText(r).slice(0, 150));
  got.length = 0;
  r = await B(s, [{ name: "navigate", input: { url: "u", tabId: "abc" } }]);
  check("non-numeric tabId string is invalid", failed(r) && /tabId/.test(allText(r)) && got.length === 0, allText(r).slice(0, 200));
  got.length = 0;
  r = await B(s, [{ name: "navigate", input: { url: "u", tabId: "" } }]);
  check("empty-string tabId in a batch is invalid, not tab 0", failed(r) && got.length === 0, `${allText(r).slice(0, 120)} sent=${JSON.stringify(got[0]?.args)}`);
  got.length = 0;
  r = await B(s, [{ name: "computer", input: { action: "left_click", tabId: 7, coordinate: "[1,2,3]" } }]);
  check("schema limits apply in a batch (3 coordinates)", failed(r) && got.length === 0, allText(r).slice(0, 200));
  got.length = 0;
  r = await B(s, [{ name: "computer", input: { action: "scroll", tabId: 7, scroll_amount: 50 } }]);
  check("range limits apply in a batch (scroll_amount 50)", failed(r) && got.length === 0, allText(r).slice(0, 200));
  r = await B(s, [{ name: "computer", input: { action: "left_click", tabId: 7, bogus: 1, coordinate: [1, 2] } }]);
  check("unknown extra input keys don't break a call (as for direct calls)", !failed(r) || /bogus|unrecognized/i.test(allText(r)), allText(r).slice(0, 200));
  const direct = await s.call("computer", { action: "left_click", tabId: 7, bogus: 1, coordinate: [1, 2] });
  check("... and a batch treats extra keys the same as a direct call", failed(r) === failed(direct), `batch=${failed(r)} direct=${failed(direct)}`);

  // nested / unknown
  got.length = 0;
  r = await B(s, [nav(), { name: "browser_batch", input: { actions: [nav()] } }, nav()]);
  check("nested batch refused after the first call ran; later calls not run", failed(r) && got.length === 1 && /\[2\/3\] browser_batch: a batch can't contain another batch\. The other 1 weren't run/.test(allText(r)), allText(r).slice(0, 300));
  check("... output still shows the first call's result", /\[1\/3\] navigate\nok navigate/.test(allText(r)));
  for (const name of ["shortcuts_list", "Navigate", "navigate ", "", "__proto__", "constructor", "toString"]) {
    got.length = 0;
    r = await B(s, [{ name, input: {} }]);
    check(`unknown tool name ${JSON.stringify(name)} refused`, failed(r) && /there's no tool by that name/.test(allText(r)) && got.length === 0, allText(r).slice(0, 200));
  }
  // errors stop
  got.length = 0;
  r = await B(s, [nav(), { name: "computer", input: { action: "type", text: "fail", tabId: 7 } }, nav(), nav()]);
  check("isError result stops the batch; 2 never sent", failed(r) && got.length === 2 && /Stopped: call 2 failed\. The other 2 weren't run/.test(allText(r)), allText(r).slice(0, 300));
  check("... the failing call's text is in the output", /\[2\/4\] computer type\nError: no focus/.test(allText(r)));
  got.length = 0;
  r = await B(s, [{ name: "computer", input: { action: "type", text: "throw", tabId: 7 } }, nav()]);
  check("tool_error from the extension stops the batch", failed(r) && got.length === 1 && /extension blew up/.test(allText(r)) && /Stopped: call 1 failed\. The other 1 weren't run/.test(allText(r)), allText(r).slice(0, 300));
  r = await B(s, [{ name: "computer", input: { action: "type", text: "fail", tabId: 7 } }]);
  check("last call failing: no 'other ... weren't run' text", failed(r) && /Stopped: call 1 failed\.$/.test(r.result.content.at(-1).text), r.result.content.at(-1).text);
  // image-only result and mixed
  got.length = 0;
  r = await B(s, [{ name: "read_page", input: { tabId: 99 } }, shot()]);
  const c = r?.result?.content || [];
  check("image-only result: bare label then the image", c[0]?.text === "[1/2] read_page" && c[1]?.type === "image" && c[2]?.text.startsWith("[2/2] computer screenshot") && c[3]?.type === "image", JSON.stringify(c).slice(0, 300));
  // no progress token -> no progress notifications; token 0 works; failing call has no progress
  const before = s.msgs.length;
  await B(s, [nav(), nav()]);
  check("no progressToken: no progress notifications", !s.msgs.slice(before).some((m) => m.method === "notifications/progress"));
  const b2 = s.msgs.length;
  await B(s, [nav(), nav()], { progressToken: 0 });
  check("progressToken 0 is honoured", s.msgs.slice(b2).filter((m) => m.method === "notifications/progress" && m.params.progressToken === 0).length === 2);
  const b3 = s.msgs.length;
  await B(s, [nav(), { name: "computer", input: { action: "type", text: "fail", tabId: 7 } }, nav()], { progressToken: "pf" });
  const pf = s.msgs.slice(b3).filter((m) => m.method === "notifications/progress" && m.params.progressToken === "pf");
  check("progress only for calls that succeeded (1 of 3)", pf.length === 1 && pf[0].params.progress === 1 && pf[0].params.total === 3, JSON.stringify(pf.map((p) => p.params)));
  // file_upload w/o elicitation inside a batch stops it
  const f = path.join(home, "a.txt"); fs.writeFileSync(f, "hello");
  got.length = 0;
  r = await B(s, [nav(), { name: "file_upload", input: { paths: [f], ref: "ref_1", tabId: 7 } }, nav()], { progressToken: "pu" });
  check("file_upload in an app without prompts: asked in conversation, batch stops", failed(r) && /can't show a confirmation prompt/.test(allText(r)) && /Stopped: call 2 needs the user's answer, or the user said no\. The other 1 weren't run/.test(allText(r)), allText(r).slice(0, 400));
  check("... no file data was sent, third call not run", !got.some((g) => g.tool === "upload_files" && g.args.files) && got.filter((g) => g.tool === "navigate").length === 1, JSON.stringify(got.map((g) => g.tool)));
  check("... only the check and the context lookup went out", got.some((g) => g.tool === "upload_files" && g.args.check === true));
  // confirmed:true refused in a batch
  got.length = 0;
  r = await B(s, [nav(), { name: "file_upload", input: { paths: [f], ref: "ref_1", tabId: 7, confirmed: true } }, nav()]);
  check("file_upload confirmed:true refused in a batch", failed(r) && /call file_upload on its own, not in a batch\. The other 1 weren't run/.test(allText(r)) && got.length === 1, allText(r).slice(0, 300));
  got.length = 0;
  r = await B(s, [{ name: "tabs_request_handover", input: { tabIds: [7], confirmed: true } }]);
  check("tabs_request_handover confirmed:true refused in a batch", failed(r) && /not in a batch/.test(allText(r)) && got.length === 0, allText(r).slice(0, 300));
  got.length = 0;
  r = await B(s, [{ name: "tabs_request_handover", input: { tabIds: [7] } }, nav()]);
  check("tabs_request_handover without prompt support stops the batch", failed(r) && /can't show a confirmation prompt/.test(allText(r)) && /needs the user's answer/.test(allText(r)) && !got.some((g) => g.tool === "tabs_handover"), allText(r).slice(0, 300));
  got.length = 0;
  r = await B(s, [{ name: "file_upload", input: { paths: [f], ref: "ref_1", tabId: 7, confirmed: "true" } }]);
  check("confirmed as the string 'true' is invalid, not a confirmation", failed(r) && !got.some((g) => g.tool === "upload_files" && g.args.files));
  // tabs_close_mcp with several ids through a batch
  got.length = 0;
  r = await B(s, [{ name: "tabs_close_mcp", input: { tabIds: [3, 4, 3] } }]);
  check("batch tabs_close_mcp with tabIds closes each once, then lists", !failed(r) && got.map((g) => `${g.tool}${g.args.tabId ?? ""}`).join() === "tabs_close_mcp3,tabs_close_mcp4,tabs_context_mcp", got.map((g) => g.tool + g.args.tabId).join());

  // cancellation mid-batch
  got.length = 0;
  const call = s.start("browser_batch", { actions: [nav(), { name: "computer", input: { action: "type", text: "slow", tabId: 7 } }, nav(7, "https://never.test")] }, { progressToken: "pc" });
  for (let i = 0; i < 100 && got.length < 2; i++) await sleep(50);
  check("batch reached the second call", got.length === 2);
  s.cancel(call.id, "user stop");
  await sleep(600);
  check("cancel mid-batch: extension is told tool_cancel for the running call", ext.cancels.some((c) => c.id === got[1]?.id), JSON.stringify(ext.cancels));
  check("cancel mid-batch: the third call is never sent", got.length === 2 && !got.some((g) => g.args?.url === "https://never.test"), JSON.stringify(got.map((g) => g.args?.url || g.tool)));
  check("cancel mid-batch: no response is sent for the cancelled request", !s.msgs.some((m) => m.id === call.id && !m.method));
  const after = await B(s, [nav()]);
  check("server fine after a cancel", !failed(after));
  await s.stop(); ext.close();
}

// ---------- with elicitation (form) ----------
{
  const answers = [];
  const { s, got, ext, home } = await mk(testPort(1), { elicitation: { form: {} } }, async (params) => answers.shift() || { action: "decline" });
  const f1 = path.join(home, "one.txt"); fs.writeFileSync(f1, "ONE");
  const up = (extra = {}) => ({ name: "file_upload", input: { paths: [f1], ref: "ref_1", tabId: 7, ...extra } });
  let r;
  answers.push({ action: "decline" });
  got.length = 0;
  r = await B(s, [nav(), up(), nav()]);
  check("declined prompt stops the batch (user said no)", failed(r) && /The user chose not to upload the files/.test(allText(r)) && /Stopped: call 2 needs the user's answer, or the user said no\. The other 1 weren't run/.test(allText(r)), allText(r).slice(0, 400));
  check("... nothing uploaded, 3rd not run", !got.some((g) => g.tool === "upload_files" && g.args.files) && got.filter((g) => g.tool === "navigate").length === 1);
  answers.push({ action: "accept", content: { upload: false } });
  r = await B(s, [up(), nav()]);
  check("accept without ticking the box stops the batch", failed(r) && /without ticking/.test(allText(r)));
  answers.push({ action: "cancel" });
  r = await B(s, [up(), nav()]);
  check("a dismissed prompt (cancel) stops the batch", failed(r) && /chose not to upload/.test(allText(r)));
  answers.push({ __error: "boom" });
  got.length = 0;
  r = await B(s, [up(), nav()]);
  check("a prompt that errors: an error, nothing uploaded", failed(r) && /didn't get an answer/.test(allText(r)) && !got.some((g) => g.args?.files), allText(r).slice(0, 300));
  answers.push({ action: "accept", content: { upload: true } });
  got.length = 0;
  r = await B(s, [nav(), up(), nav(7, "https://after.test")], { progressToken: "pa" });
  check("accepted prompt: upload goes ahead and the batch continues", !failed(r) && got.some((g) => g.tool === "upload_files" && g.args.files?.length === 1) && got.at(-1).args.url === "https://after.test", allText(r).slice(0, 300));
  check("... the upload's data is the file's", Buffer.from(got.find((g) => g.args?.files)?.args.files[0].data, "base64").toString() === "ONE");
  check("... three progress notifications", s.msgs.filter((m) => m.method === "notifications/progress" && m.params.progressToken === "pa").length === 3);
  check("the prompt names the site and the file", s.elicits.at(-1)?.params?.message.includes("https://site.test") && s.elicits.at(-1).params.message.includes(fs.realpathSync.native(f1)), s.elicits.at(-1)?.params?.message);
  // elicitation pending while cancelling the batch
  answers.length = 0;
  s.onElicit = async () => new Promise(() => {});
  got.length = 0;
  const call = s.start("browser_batch", { actions: [up(), nav()] });
  await s.find((m) => m.method === "elicitation/create" && s.elicits.length >= 6, 5000);
  const nElic = s.elicits.length;
  await sleep(200);
  s.cancel(call.id);
  await sleep(500);
  check("cancel while the prompt is open: no upload, no further calls", !got.some((g) => g.args?.files) && got.filter((g) => g.tool === "navigate").length === 0, JSON.stringify(got.map((g) => g.tool)));
  check("... the open prompt is withdrawn (notifications/cancelled sent to the client)", s.msgs.some((m) => m.method === "notifications/cancelled"), JSON.stringify(s.msgs.filter((m) => m.method?.startsWith("notifications/")).map((m) => m.method)));
  await s.stop(); ext.close();
}
done();
process.exit();
