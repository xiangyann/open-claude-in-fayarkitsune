// Tool dispatch: handleToolRequest (unknown tools, timeLeft and the deadline,
// resent requests and the journal, errors, the version note, the debug log),
// cancelRequest, runTool / runInTab's refusals and overtime, versionMismatch.
import { check, same, show, done } from "../lib/common.mjs";
import { loadBackground, loadWithTabs } from "../lib/background.mjs";

const text = (r) => r?.content?.find((i) => i.type === "text")?.text ?? "";
const answerText = (m) => m?.type === "tool_error" ? m.error : text(m?.result);

// ---------------------------------------------------------------- unknown tools
{
  const w = await loadBackground();
  w.open();
  w.bg.handleToolRequest("s-1", "no_such_tool", {}, w.bg.EXTENSION_VERSION, false);
  await w.settle(10);
  const [a] = w.answers("s-1");
  check("unknown tool: a tool_error naming it", a?.type === "tool_error" && a.error === "Unknown tool: no_such_tool", show(a));
  check("unknown tool: nothing journaled", !w.bg.journal.has("s-1"));
  for (const name of ["constructor", "toString", "hasOwnProperty", "__proto__", "valueOf"]) {
    const id = `p-${name}`;
    let rejected = null;
    const before = w.bg.toolCallsRunning;
    w.bg.handleToolRequest(id, name, { probe: "echo me" }, w.bg.EXTENSION_VERSION, false).catch((e) => { rejected = e; });
    await w.settle(10);
    const [m] = w.answers(id);
    check(`unknown tool named like an Object.prototype member (${name}): refused as unknown`,
      m?.type === "tool_error" && m.error === `Unknown tool: ${name}`, `${show(m)}${rejected ? ` / handleToolRequest rejected: ${rejected.message}` : ""}`);
    check(`(${name}) the call doesn't stay counted as running (an update would wait forever)`,
      w.bg.toolCallsRunning === before && !w.bg.runningRequests.has(id), `toolCallsRunning ${before} -> ${w.bg.toolCallsRunning}, running: ${w.bg.runningRequests.has(id)}`);
  }
}

// ---------------------------------------------------------------- timeLeft -> budget, deadline
{
  const w = await loadBackground();
  w.open();
  const seen = [];
  w.tool("probe", async (args, control, request) => {
    seen.push({ budget: request.budget, left: request.deadline - w.clock.now(), session: request.session, resent: request.resent, serverVersion: request.serverVersion });
    return { content: [{ type: "text", text: "ok" }] };
  });
  const cases = [[undefined, 55000], [60000, 55000], [100000, 55000], [30000, 25000], [6000, 1000]];
  for (const [i, [timeLeft, budget]] of cases.entries()) {
    w.bg.handleToolRequest(`c${i}-3`, "probe", {}, "2.2.0-dev.2", false, timeLeft);
    await w.settle(1);
    check(`timeLeft ${timeLeft}: budget ${budget}, deadline that far off`, seen[i]?.budget === budget && Math.abs(seen[i].left - budget) <= 1, show(seen[i]));
  }
  check("request: session from the id, resent flag, server version", seen[0].session === "c0" && seen[0].resent === false && seen[0].serverVersion === "2.2.0-dev.2", show(seen[0]));
  for (const [id, timeLeft] of [["late-1", 5999], ["late-2", 0], ["late-3", -50]]) {
    w.bg.handleToolRequest(id, "probe", {}, "x", true, timeLeft);
    await w.settle(1);
    const [m] = w.answers(id);
    check(`timeLeft ${timeLeft} (budget under 1 s): not run, an error saying so`, m?.type === "tool_error" && /probe wasn't run: the connection dropped/.test(m.error) && seen.length === cases.length, show(m));
  }
  w.bg.handleToolRequest("str-1", "probe", {}, "x", false, "30000");
  await w.settle(1);
  check("timeLeft not a number: the full 55 s", seen.at(-1).budget === 55000, show(seen.at(-1)));
}

// ---------------------------------------------------------------- overtime
{
  const w = await loadBackground();
  w.open();
  w.tool("hang", () => new Promise(() => {}));
  w.bg.handleToolRequest("o-1", "hang", {}, "x", false, 20000);
  await w.settle(14999);
  check("a tool still running: no answer before its deadline", w.answers("o-1").length === 0);
  await w.settle(2);
  const [m] = w.answers("o-1");
  check("at the deadline: answered as failed, with the budget in seconds", m?.type === "tool_error" && m.error.startsWith("hang failed: it was still running after 15 s."), show(m));
  check("and it's no longer running (a resend would start it again)", !w.bg.runningRequests.has("o-1"));
}

// ---------------------------------------------------------------- resent while running
{
  const w = await loadBackground();
  w.open();
  let release;
  let runs = 0;
  w.tool("slow_act", async () => {
    runs++;
    await new Promise((r) => { release = r; });
    return { content: [{ type: "text", text: "acted" }] };
  });
  w.bg.handleToolRequest("r-1", "slow_act", {}, "x", false);
  await w.settle(1);
  const req = w.bg.runningRequests.get("r-1");
  req.lostAt = 12345; // the connection dropped
  w.bg.handleToolRequest("r-1", "slow_act", {}, "x", true, 40000);
  await w.settle(1);
  check("resent while still running: not started again", runs === 1, String(runs));
  check("resent while still running: its server counts as back (lostAt 0)", req.lostAt === 0);
  check("resent while still running: no answer yet", w.answers("r-1").length === 0);
  release();
  await w.settle(1);
  check("the first run answers, once", w.answers("r-1").length === 1 && text(w.answers("r-1")[0].result) === "acted", show(w.answers("r-1")));
  check("journaled: started, then done with its result", w.bg.journal.get("r-1")?.state === "done" && text(w.bg.journal.get("r-1").result) === "acted", show(w.bg.journal.get("r-1")));
  check("journal saved to storage.local", Array.isArray(w.local.data.requestJournal) && w.local.data.requestJournal.some(([id]) => id === "r-1"));

  // Resent after it finished: answered from the journal, not run.
  w.bg.handleToolRequest("r-1", "slow_act", {}, "x", true, 40000);
  await w.settle(1);
  const all = w.answers("r-1");
  check("resent after it finished: the kept result again, not run again", runs === 1 && all.length === 2 && text(all[1].result) === "acted", show(all));

  // Not resent, same id (an old server starting its ids over): runs.
  w.bg.handleToolRequest("r-1", "slow_act", {}, "x", false);
  await w.settle(1);
  check("same id, not marked resent: run (only resends are looked up)", runs === 2);
  release();
  await w.settle(1);
}
{
  const w = await loadBackground();
  w.open();
  let runs = 0;
  w.tool("act2", async () => { runs++; return { content: [{ type: "text", text: "x" }] }; });
  w.bg.journal.set("j-1", { tool: "act2", state: "started", at: Date.now() });
  w.bg.handleToolRequest("j-1", "act2", {}, "x", true, 40000);
  await w.settle(1);
  const [m] = w.answers("j-1");
  check("resent, journal says started (a restart cut it short): not run, 'may have been done'", runs === 0 && m?.type === "tool_error" && /restarted while this act2 was running/.test(m.error), show(m));
  // A repeatable tool resent: no journal, just runs again.
  w.bg.journal.set("j-2", { tool: "get_config", state: "done", at: Date.now(), result: { content: [{ type: "text", text: "STALE" }] } });
  w.bg.handleToolRequest("j-2", "get_config", {}, "x", true, 40000);
  await w.settle(1);
  const [g] = w.answers("j-2");
  check("a repeatable tool resent: run again, the journal isn't asked", g && !text(g.result).includes("STALE") && text(g.result).startsWith("Settings for every tab:"), show(g));
}

// ---------------------------------------------------------------- errors
{
  const w = await loadBackground();
  w.open();
  w.tool("boom", async () => { throw new Error("Missing host permission for the tab"); });
  w.bg.handleToolRequest("e-1", "boom", {}, "x", false);
  await w.settle(1);
  const [m] = w.answers("e-1");
  check("a handler that throws: '<tool> failed: <message>' as a tool_error", m?.type === "tool_error" && m.error.startsWith("boom failed: Missing host permission for the tab"), show(m));
  check("a missing-permission error gets the help text (site access granted: the page can't be scripted)", /This page can't be scripted/.test(m?.error || ""), show(m));
  w.chrome.permissions.contains = async () => false;
  w.bg.handleToolRequest("e-2", "boom", {}, "x", false);
  await w.settle(1);
  check("... and without site access: says how to grant it", /hasn't given Claude MCP in Fayar kitsune access to websites/.test(w.answers("e-2")[0]?.error || ""), show(w.answers("e-2")));
  check("a failed call: journaled done with the error", w.bg.journal.get("e-1")?.state === "done" && /boom failed/.test(w.bg.journal.get("e-1").error), show(w.bg.journal.get("e-1")));
  w.tool("secret_err", async () => { throw new Error("bad token: Bearer abcdefghijklmnopqrstuvwxyz0123"); });
  w.bg.handleToolRequest("e-3", "secret_err", {}, "x", false);
  await w.settle(1);
  check("an error's text is redacted before it's sent", !/abcdefghijklmnop/.test(w.answers("e-3")[0]?.error || "x"), show(w.answers("e-3")));
}

// ---------------------------------------------------------------- versionMismatch and the tabs_context_mcp note
{
  const w = await loadWithTabs({ own: [1] });
  const V = w.bg.EXTENSION_VERSION;
  check("versionMismatch: same version: null", w.bg.versionMismatch(V) === null);
  const m = w.bg.versionMismatch("2.1.0");
  check("versionMismatch: another version: names both and where to get the .mcpb", m?.includes("version 2.1.0") && m.includes(`this extension is version ${V}`) && m.includes(w.bg.RELEASES_URL), m);
  check("versionMismatch: '' (a server before 2.0.0)", /older than 2\.0\.0/.test(w.bg.versionMismatch("") || ""));
  check("versionMismatch(): nothing connected yet: null", w.bg.versionMismatch() === null);
  w.open("2.0.5");
  check("versionMismatch(): the connected server's version", /version 2\.0\.5/.test(w.bg.versionMismatch() || ""), w.bg.versionMismatch());
  w.ws.readyState = 3;
  check("versionMismatch(): connection closed: null", w.bg.versionMismatch() === null);
  w.ws.readyState = 1;
  w.ws.onmessage({ data: JSON.stringify({ type: "server_hello", version: V }) });
  check("versionMismatch(): matching server: null", w.bg.versionMismatch() === null);

  w.bg.handleToolRequest("t-1", "tabs_context_mcp", {}, "2.1.0", false);
  await w.settle(5);
  const t1 = answerText(w.answers("t-1")[0]);
  check("tabs_context_mcp from an older server: a note for the user at the end", /\n\nNote for the user: Claude's MCP server is version 2\.1\.0/.test(t1), t1.slice(-300));
  w.bg.handleToolRequest("t-2", "tabs_context_mcp", {}, V, false);
  await w.settle(5);
  check("tabs_context_mcp from a matching server: no note", !answerText(w.answers("t-2")[0]).includes("Note for the user"));
  w.bg.handleToolRequest("t-3", "tabs_context_mcp", {}, undefined, false);
  await w.settle(5);
  check("tabs_context_mcp, no version in the request: the connected server's (matching): no note", !answerText(w.answers("t-3")[0]).includes("Note for the user"));
}

// ---------------------------------------------------------------- cancelRequest
{
  const w = await loadWithTabs({ own: [1] });
  w.open();
  let seen = null;
  w.tool("waiter", async (args, control, request) => {
    seen = request;
    await new Promise((r) => w.ctx.setTimeout(r, 1000));
    request.answered = () => { request.wasAnswered = true; };
    return { content: [{ type: "text", text: "done anyway" }] };
  });
  w.bg.handleToolRequest("k-1", "waiter", {}, "x", false);
  await w.settle(1);
  w.bg.cancelRequest("k-1");
  await w.settle(1);
  check("cancelRequest: the running request is marked cancelled", seen?.cancelled === true);
  await w.settle(1000);
  check("cancelled: its answer is still sent", text(w.answers("k-1")[0]?.result) === "done anyway");
  check("cancelled: request.answered isn't called (Claude didn't get it)", seen.wasAnswered !== true);
  let threw = false;
  try { w.bg.cancelRequest("nobody"); await w.settle(1); } catch { threw = true; }
  check("cancelRequest of an unknown id: nothing happens", !threw);

  // A cancel that arrives together with the request: found once the state is ready.
  w.bg.handleToolRequest("k-2", "navigate", { tabId: 1, url: "https://example.com/next" }, "x", false);
  w.bg.cancelRequest("k-2");
  await w.settle(50);
  const [m] = w.answers("k-2");
  check("cancelled before it started (right after arriving): 'the call was cancelled, so this wasn't done'", /the call was cancelled, so this wasn't done/.test(answerText(m)) && !w.calls.some((c) => c[0] === "tabs.update" && c[2]?.url), show(m));
}
{
  // answered: only when in time, not cancelled, and sent.
  const w = await loadBackground();
  w.open();
  const reqs = [];
  w.tool("answering", async (args, control, request) => {
    reqs.push(request);
    request.answered = () => { request.wasAnswered = true; };
    return { content: [{ type: "text", text: "a" }] };
  });
  w.bg.handleToolRequest("a-1", "answering", {}, "x", false);
  await w.settle(1);
  check("answered: called when the answer was sent in time", reqs[0]?.wasAnswered === true);
  w.ws.readyState = 3; // the connection dropped: nothing sent
  w.bg.handleToolRequest("a-2", "answering", {}, "x", false);
  await w.settle(1);
  check("answered: not called when the answer couldn't be sent", reqs[1] && reqs[1].wasAnswered !== true);
}

// ---------------------------------------------------------------- runInTab refusals
{
  const w = await loadWithTabs({ own: [1], shared: [3], other: [4], tabs: [{ id: 5, windowId: 1, groupId: 7, url: "moz-extension://abc/setup.html" }] });
  w.open();
  const ask = async (id, tool, args) => {
    w.bg.handleToolRequest(id, tool, args, "x", false);
    await w.settle(20);
    return w.answers(id)[0];
  };
  let m = await ask("u-1", "read_page", { tabId: 4 });
  check("a tab that isn't Claude's: refused, pointing to tabs_request_access", m?.result?.isError && /Tab 4 isn't in Claude's tab group and the user hasn't shared it/.test(text(m.result)), show(m));
  m = await ask("u-2", "get_page_text", { tabId: 99 });
  check("a tab that's gone: 'doesn't exist anymore'", m?.result?.isError && /Tab 99 doesn't exist anymore/.test(text(m.result)), show(m));
  m = await ask("u-3", "find", { tabId: 5, query: "x" });
  check("Claude's tab showing an extension page: page tools refused", m?.result?.isError && /shows an extension page/.test(text(m.result)), show(m));
  m = await ask("u-4", "read_network_requests", { tabId: 5 });
  check("... but a tool that doesn't work in the page runs there", m && !m.result?.isError, show(m));
  m = await ask("u-5", "navigate", { tabId: 5, url: "moz-extension://abc/share.html" });
  check("navigate in that tab is allowed, but not to an extension page", m?.result?.isError && /can't open extension pages/.test(text(m.result)), show(m));
  m = await ask("u-6", "set_config", { tabId: 4, key: "humanize", value: true });
  check("set_config for the user's own tab (not Claude's): allowed (settings aren't tab tools)", m && !m.result?.isError, show(m));
}

// ---------------------------------------------------------------- the debug log of calls
{
  const w = await loadWithTabs({ own: [1] });
  w.open();
  const SECRET = "hunter2-SECRET-typed";
  const calls = [
    ["computer", { tabId: 1, action: "type", text: SECRET }],
    ["computer", { tabId: 1, action: "key", text: `ctrl+a ${SECRET}` }],
    ["form_input", { tabId: 1, ref: "ref_ab_1", value: SECRET }],
    ["handle_dialog", { tabId: 1, accept: true, promptText: SECRET }],
    ["javascript_tool", { tabId: 1, text: `document.querySelector('#pw').value = '${SECRET}'` }],
    ["upload_files", { tabId: 1, ref: "ref_ab_2", files: [{ name: "a.txt", type: "text/plain", data: btoa(SECRET) }] }],
  ];
  for (const t of Object.keys(w.bg.toolHandlers)) if (["computer", "form_input", "handle_dialog", "javascript_tool", "upload_files"].includes(t)) w.tool(t, async () => ({ content: [{ type: "text", text: `echo ${SECRET}` }] }));
  for (const [i, [tool, args]] of calls.entries()) {
    w.bg.handleToolRequest(`d-${i}`, tool, args, "x", false);
    await w.settle(5);
  }
  const log = w.bg.debugLog.map((e) => e.text).join("\n");
  check("debug log: the calls are listed with their tools", calls.every(([tool]) => log.includes(`${tool} {`)), log.slice(0, 400));
  check("debug log: typed text, keys, form values, prompt answers, scripts and file contents never appear", !log.includes(SECRET) && !log.includes(btoa(SECRET)), log.split("\n").filter((l) => l.includes(SECRET) || l.includes(btoa(SECRET))).join(" | "));
  check("debug log: '(left out)' stands in for them", (log.match(/\(left out\)/g) || []).length === calls.length, String((log.match(/\(left out\)/g) || []).length));
  check("debug log: their results aren't repeated either", calls.every(([tool], i) => w.bg.debugLog.some((e) => /^\S+ done in \d+ ms$/.test(e.text) && e.text.startsWith(tool))), log.slice(-600));
  w.bg.handleToolRequest("d-dbg", "debug", {}, "x", false);
  await w.settle(5);
  check("debug calls themselves aren't logged", !w.bg.debugLog.some((e) => e.text.startsWith("debug ")));
  const tokenUrl = "https://example.com/cb?access_token=ya29.a0AfH6SMBxxxxxxxxxxxxxxxxxxxx";
  w.bg.handleToolRequest("d-nav", "read_network_requests", { tabId: 1, urlPattern: tokenUrl }, "x", false);
  await w.settle(5);
  check("debug log: a token in an argument is redacted", !w.bg.debugLog.some((e) => e.text.includes("ya29.a0AfH6SMB")), w.bg.debugLog.at(-2)?.text);
  check("debug log: the tab of the call is noted", w.bg.debugLog.filter((e) => e.text.startsWith("computer")).every((e) => e.tabId === 1));
}

done();
