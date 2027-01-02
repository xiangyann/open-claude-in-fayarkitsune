// The request journal (isRepeatable, hidesInput, keptOutcome,
// answerFromJournal, pruneJournal) and small helpers: redactResult with
// checkedJson, sessionOf, stopReason, stepTimeout, describeArguments.
import { check, same, show, done } from "../lib/common.mjs";
import { bg, lib, take, between, stmt, context, run, fakeClock } from "../lib/extension.mjs";

function world() {
  const clock = fakeClock();
  const posted = [];
  const stored = [];
  const ctx = context({
    ...clock.globals(),
    controlled: new Set([1]),
    isControlledNow(id) { return ctx.controlled.has(id); },
    canActIn(id, request) { return ctx.controlled.has(id) || (request?.playbackTab === id && id !== undefined); },
    async focusAnchor() { return null; }, noteClaudeStep() {}, blockedSiteOf() { return null; },
    postToServer(msg) { posted.push(JSON.parse(JSON.stringify(msg))); return true; },
    chrome: { storage: { local: { set: async (v) => { stored.push(JSON.parse(JSON.stringify(v))); } } } },
    GROUP_TITLE: "Claude",
    reopenedIds: () => null,
  });
  run(ctx, lib("redact.js"), "redact.js");
  run(ctx, [
    stmt(bg, "const checkedJson = new WeakMap();", "\n"),
    take(bg, "function redactResult(result) {"),
    take(bg, "function sendResponse(id, result) {"),
    take(bg, "function sendError(id, error) {"),
    take(bg, "function textResult(text) {"),
    take(bg, "function errorResult(text) {"),
    take(bg, "function addNote(result, note) {"),
    take(bg, "function tabLine(t) {"),
    take(bg, "function formatTabContext(group, own, shared) {"),
    stmt(bg, "const CONTENT_TIMEOUT_MS = "),
    take(bg, "function stepTimeout(request) {"),
    take(bg, "function stopReason(tabId, request) {"),
    take(bg, "function sessionOf(id) {"),
    stmt(bg, "const PRIVATE_ARGUMENTS = "),
    take(bg, "function describeArguments(tool, args) {"),
    between(bg, "// --- Not running a request twice ---", "// --- Updates ---"),
  ].join("\n"), "journal.js");
  return { ctx, clock, posted, stored, journal: run(ctx, "journal") };
}

// ---------------------------------------------------------------- isRepeatable / hidesInput
{
  const { ctx } = world();
  const R = (tool, args = {}) => ctx.isRepeatable(tool, args);
  const repeatable = ["tabs_context_mcp", "read_page", "get_page_text", "find", "resize_window", "update_plan", "switch_browser", "set_tab_focus", "get_config", "set_config", "debug"];
  check("isRepeatable: reading and idempotent tools", repeatable.every((t) => R(t)), show(repeatable.filter((t) => !R(t))));
  const journaled = ["navigate", "form_input", "javascript_tool", "handle_dialog", "tabs_create_mcp", "tabs_close_mcp", "tabs_release", "upload_image", "tabs_handover", "tabs_request_access", "shortcuts_execute"];
  check("isRepeatable: tools that act are journaled", journaled.every((t) => !R(t)), show(journaled.filter((t) => R(t))));
  const actions = { screenshot: true, zoom: true, wait: true, hover: true, scroll_to: true, left_click: false, right_click: false, double_click: false, triple_click: false, type: false, key: false, scroll: false, left_click_drag: false };
  const wrong = Object.entries(actions).filter(([a, want]) => R("computer", { action: a }) !== want);
  check("isRepeatable: computer actions", wrong.length === 0, show(wrong));
  check("isRepeatable: console/network reads, unless they clear", R("read_console_messages") && R("read_network_requests", { clear: false }) && !R("read_console_messages", { clear: true }) && !R("read_network_requests", { clear: true }));
  check("isRepeatable: upload_files only for the check", R("upload_files", { check: true }) && !R("upload_files", {}) && !R("upload_files", { check: "yes" }));
  check("isRepeatable: gif_creator start/stop/clear/export download repeat", ["start_recording", "stop_recording", "clear"].every((a) => R("gif_creator", { action: a })) && R("gif_creator", { action: "export", download: true }));
  check("isRepeatable: gif_creator export onto the page doesn't", !R("gif_creator", { action: "export", coordinate: [1, 2] }) && !R("gif_creator", { action: "export", ref: "ref_1" }) && !R("gif_creator", { action: "export", ref: "ref_1", download: true }));
  check("isRepeatable: gif_creator coordinate/ref outside export: still repeatable", R("gif_creator", { action: "start_recording", coordinate: [1, 2] }) && R("gif_creator", { action: "clear", ref: "ref_1" }));
  check("isRepeatable: empty ref / null coordinate count as none", R("gif_creator", { action: "export", ref: "", coordinate: null, download: true }));

  // The same rule in three places: isRepeatable, runInTab's pageTool and the
  // handler's drop. For valid arguments (coordinate an array, as the server's
  // schema has it) they agree.
  const pageTool = (args) => Boolean(args.coordinate || args.ref);
  const drop = (args) => Array.isArray(args.coordinate) || Boolean(args.ref);
  const variants = [{}, { coordinate: [1, 2] }, { coordinate: [] }, { ref: "ref_3" }, { ref: "" }, { coordinate: null }, { coordinate: [1, 2], ref: "ref_3" }, { download: true }];
  const disagree = variants.filter((v) => {
    const a = { action: "export", ...v };
    return R("gif_creator", a) !== !pageTool(a) || pageTool(a) !== drop(a);
  });
  check("gif_creator export: journal, page-tool and drop rules agree", disagree.length === 0, show(disagree));
  check("(source check) runInTab and the handler still use those rules",
    bg.includes('const pageTool = PAGE_TOOLS.has(tool) || (tool === "gif_creator" && args.action === "export" && Boolean(args.coordinate || args.ref))') &&
    bg.includes("const drop = Array.isArray(args.coordinate) || Boolean(args.ref);"));

  const H = (tool, args = {}) => ctx.hidesInput(tool, args);
  check("hidesInput: form_input, handle_dialog, upload_files, javascript_tool", ["form_input", "handle_dialog", "upload_files", "javascript_tool"].every((t) => H(t)));
  check("hidesInput: computer type and key only", H("computer", { action: "type" }) && H("computer", { action: "key" }) && !H("computer", { action: "left_click" }) && !H("computer", { action: "screenshot" }));
  check("hidesInput: navigate, gif_creator, read_page don't", !H("navigate") && !H("gif_creator", { action: "export" }) && !H("read_page"));
  check("describeArguments: computer text left out (type and key)", !ctx.describeArguments("computer", { action: "key", text: "hunter2" }).includes("hunter2") && ctx.describeArguments("computer", { action: "type", text: "pw" }).includes("(left out)"));
}

// ---------------------------------------------------------------- keptOutcome
{
  const { ctx } = world();
  const K = (tool, args, outcome) => ctx.keptOutcome(tool, args, outcome);
  const secret = "https://x.example/cb?access_token=abc123secretvalue&x=1";
  check("keptOutcome: hidden input: nothing kept (result or error)", same(K("computer", { action: "type" }, { result: { content: [{ type: "text", text: "Typed \"pw\"" }] } }), {}) && same(K("form_input", {}, { error: "form_input failed: x" }), {}));
  const err = K("navigate", {}, { error: `navigate failed: ${secret}` });
  check("keptOutcome: errors kept redacted", err.error?.startsWith("navigate failed:") && !err.error.includes("abc123secretvalue"), show(err));
  const outcome = { result: { content: [{ type: "text", text: `Navigated to ${secret}` }, { type: "image", data: "JPEG", mimeType: "image/jpeg" }] } };
  const before = JSON.stringify(outcome);
  const kept = K("computer", { action: "scroll" }, outcome);
  check("keptOutcome: images left out, text redacted", kept.result.content.length === 1 && kept.result.content[0].type === "text" && !kept.result.content[0].text.includes("abc123secretvalue"), show(kept));
  check("keptOutcome: the outcome sent to Claude isn't changed", JSON.stringify(outcome) === before);
  const errResult = K("navigate", {}, { result: { content: [{ type: "text", text: "Error: x" }], isError: true } });
  check("keptOutcome: isError kept", errResult.result.isError === true);
  const big = (n) => ({ result: { content: [{ type: "text", text: "x".repeat(n) }] } });
  const size = (o) => JSON.stringify(ctx.redactResult(o.result) && { result: o.result }).length;
  const limit = 50000 - (size(big(0)));
  check("keptOutcome: a result at the size limit is kept", same(Object.keys(K("navigate", {}, big(limit))), ["result"]), String(limit));
  check("keptOutcome: one character over: nothing kept", same(K("navigate", {}, big(limit + 1)), {}));
  check("keptOutcome: a result without content is kept as is", same(K("navigate", {}, { result: { ok: true } }), { result: { ok: true } }));
}

// ---------------------------------------------------------------- redactResult with checkedJson
{
  const { ctx } = world();
  const json = JSON.stringify({ title: "a 'quote", other: "token='x", url: "https://y/?access_token=zzzzzzzzzzzzzzzz" });
  const result = ctx.textResult(`Created tab with access_token=LEAK111111\n\n${json}\n\nAuthorization: Bearer abcdefghijklmnop`);
  run(ctx, "this.mark = (item, json) => checkedJson.set(item, json);");
  ctx.mark(result.content[0], json);
  const out = ctx.redactResult(result).content[0].text;
  check("redactResult: checked JSON kept verbatim", out.includes(json), out);
  check("redactResult: text before and after the JSON still redacted", !out.includes("LEAK111111") && !out.includes("abcdefghijklmnop"), out);
  check("redactResult: the original item isn't changed", result.content[0].text.includes("LEAK111111"));
  ctx.addNote(result, "Note: https://z/?session_token=NOTE99999999");
  const noted = ctx.redactResult(result).content[0].text;
  check("redactResult: a note added later to the item is redacted, JSON kept", noted.includes(json) && !noted.includes("NOTE99999999"), noted);
  const changed = ctx.textResult(`${json.replace("quote", "QUOTE")} access_token=LEAK2222222`);
  ctx.mark(changed.content[0], json);
  const out2 = ctx.redactResult(changed).content[0].text;
  check("redactResult: JSON no longer in the text: all of it redacted", !out2.includes("LEAK2222222"), out2);
  const img = { type: "image", data: "access_token=abc", mimeType: "image/jpeg" };
  const r3 = ctx.redactResult({ content: [img], isError: true });
  check("redactResult: images untouched, other fields kept", r3.content[0] === img && r3.isError === true);
  check("redactResult: no content array: returned as is", ctx.redactResult(null) === null && ctx.redactResult(undefined) === undefined && ctx.redactResult({ x: 1 }).x === 1);
}

// ---------------------------------------------------------------- answerFromJournal
{
  const w = world();
  w.ctx.answerFromJournal("p-1", "computer", { action: "left_click" }, { state: "started" });
  w.ctx.answerFromJournal("p-2", "javascript_tool", {}, { state: "started" });
  w.ctx.answerFromJournal("p-3", "navigate", {}, { state: "done", error: "navigate failed: boom" });
  w.ctx.answerFromJournal("p-4", "navigate", {}, { state: "done" });
  w.ctx.answerFromJournal("p-5", "computer", {}, { state: "done" });
  const [a, b, c, d, e] = w.posted;
  check("answerFromJournal: started: an error saying it may have happened, naming the action", a.type === "tool_error" && a.id === "p-1" && a.error.includes("restarted while this computer left_click was running") && !a.error.includes("script"), a.error);
  check("answerFromJournal: started javascript_tool: says the script keeps running", b.error.includes("The script keeps running in the page"));
  check("answerFromJournal: a kept error is sent as an error", c.type === "tool_error" && c.error === "navigate failed: boom");
  check("answerFromJournal: done with nothing kept: a result saying it ran", d.type === "tool_response" && d.result.content[0].text.startsWith("This navigate already ran before the connection to Claude dropped") && !d.result.isError, show(d));
  check("answerFromJournal: computer without an action named plainly", e.result.content[0].text.startsWith("This computer already ran"));
}
{
  // A kept result, through storage (JSON) and back: posted as it was kept,
  // not redacted a second time (the tab list's JSON would break).
  const w = world();
  const own = [{ id: 11, title: "Free stuff token='", url: "https://evil.example/?x=1&access_token=abc123secret" }];
  const shared = [{ id: 12, title: "Mary's banking", url: "https://bank.example/" }];
  const result = w.ctx.formatTabContext({ id: 1, windowId: 2 }, own, shared);
  w.ctx.addNote(result, "Created new tab. Tab ID: 11");
  const kept = w.ctx.keptOutcome("tabs_create_mcp", {}, { result });
  const fromDisk = JSON.parse(JSON.stringify(kept));
  w.ctx.answerFromJournal("p-9", "tabs_create_mcp", {}, { state: "done", ...fromDisk });
  const sent = w.posted[0];
  check("journal: kept result posted exactly as kept", sent.type === "tool_response" && JSON.stringify(sent.result) === JSON.stringify(kept.result));
  const tabs = JSON.parse(sent.result.content[0].text.split("\n")[0]).availableTabs;
  check("journal: tab list JSON intact after the round trip", tabs.find((t) => t.tabId === 11)?.url.startsWith("https://evil.example/") && tabs.find((t) => t.tabId === 12)?.sharedByUser === true && !sent.result.content[0].text.includes("abc123secret"), show(tabs));
}

// ---------------------------------------------------------------- pruneJournal / saveJournal
{
  const w = world();
  const now = w.clock.now();
  w.journal.set("old", { tool: "navigate", state: "done", at: now - 2 * 60 * 1000 - 1 });
  w.journal.set("edge", { tool: "navigate", state: "done", at: now - 2 * 60 * 1000 });
  w.journal.set("new", { tool: "navigate", state: "started", at: now });
  check("pruneJournal: > 2 min goes, returns true", w.ctx.pruneJournal() === true && same([...w.journal.keys()], ["edge", "new"]));
  check("pruneJournal: nothing to prune: false", w.ctx.pruneJournal() === false);
  w.journal.set("long", { tool: "record_profile", state: "started", at: now - 11 * 60 * 1000 });
  w.journal.set("longer", { tool: "record_profile", state: "started", at: now - 12 * 60 * 1000 - 1 });
  check("pruneJournal: one that started stays as long as it may be sent again", w.ctx.pruneJournal() === true && same([...w.journal.keys()], ["edge", "new", "long"]), show([...w.journal.keys()]));
  w.journal.delete("long");
  w.journal.set("old2", { at: now - 10 * 60 * 1000 });
  w.journal.set("new2", { at: now });
  check("pruneJournal: an old entry before a new one still reports true", w.ctx.pruneJournal() === true && !w.journal.has("old2"));
  await w.ctx.saveJournal();
  const last = w.stored.at(-1)?.requestJournal;
  check("saveJournal: stores [id, entry] pairs under requestJournal", Array.isArray(last) && same(last.map(([id]) => id), ["edge", "new", "new2"]), show(last));
  w.ctx.chrome.storage.local.set = async () => { throw new Error("quota"); };
  let threw = false;
  try { await w.ctx.saveJournal(); } catch { threw = true; }
  check("saveJournal: a storage failure isn't thrown", !threw);
}

// ---------------------------------------------------------------- sessionOf / stopReason / stepTimeout
{
  const { ctx, clock } = world();
  const S = (id) => ctx.sessionOf(id);
  check("sessionOf: '<prefix>-<n>' -> prefix", S("ab12cd34-17") === "ab12cd34");
  check("sessionOf: forwarded 'c<prefix>-<client>_<prefix2>-<n>'", S("cab12cd34-2_ef56ab78-9") === "cab12cd34-2_ef56ab78");
  check("sessionOf: same session for different numbers", S("ab12cd34-1") === S("ab12cd34-999"));
  check("sessionOf: a number or odd id is kept whole", S(17) === "17" && S("x-y") === "x-y" && S("a-1-2") === "a-1");

  const now = clock.now();
  const SR = (tabId, request) => ctx.stopReason(tabId, request);
  check("stopReason: not Claude's tab comes first", SR(2, { cancelled: true, deadline: now - 1 }) === "the user took this tab back");
  check("stopReason: cancelled", SR(1, { cancelled: true, deadline: now + 1000 }) === "the call was cancelled");
  check("stopReason: deadline reached (>=)", SR(1, { cancelled: false, deadline: now }) === "the call ran out of time" && SR(1, { cancelled: false, deadline: now + 1 }) === null);

  const T = (ms) => ctx.stepTimeout({ deadline: now + ms });
  check("stepTimeout: at most 20 s", T(60000) === 20000 && T(21000) === 20000);
  check("stepTimeout: time left less 1 s", T(10000) === 9000);
  check("stepTimeout: at least 1.5 s, also past the deadline", T(2000) === 1500 && T(0) === 1500 && T(-5000) === 1500);
}

done();
