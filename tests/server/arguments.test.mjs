// The tools and their arguments: what tools/list offers, which arguments are
// refused before anything reaches the browser, and what is tidied up on the
// way (numbers and arrays sent as text).
import { check, done, same, show, sleep, VERSION } from "../lib/common.mjs";
import { allText, bodyOf, failed, fakeExt, json, makeHome, startServer, testPort, text } from "../lib/server.mjs";

const port = testPort(0);
const S = await startServer(makeHome(port));
const ext = await fakeExt(port, (m, e) => e.answer(m.id, text(JSON.stringify({ tool: m.tool, args: m.args }))));
const list = (await S.rpc("tools/list", {})).result.tools;
const by = Object.fromEntries(list.map((t) => [t.name, t]));
// Calls a tool; `sent` is what reached the browser, or null.
const call = async (name, args) => {
  const before = ext.reqs.length;
  const r = await S.call(name, args);
  return { r, sent: ext.reqs.length > before ? ext.reqs.at(-1).args : null, error: failed(r) ? allText(r) : null };
};

// ---------- the tools, and the arguments each needs ----------
const REQUIRED = {
  tabs_context_mcp: [], tabs_create_mcp: [], tabs_close_mcp: [], set_tab_focus: ["tabId"], tabs_request_access: [],
  tabs_request_handover: ["tabIds"], tabs_release: ["tabId"], handle_dialog: ["tabId", "accept"], navigate: ["url", "tabId"],
  computer: ["action", "tabId"], browser_batch: ["actions"], find: ["query", "tabId"], form_input: ["ref", "value", "tabId"],
  get_page_text: ["tabId"], gif_creator: ["action", "tabId"], javascript_tool: ["action", "text", "tabId"],
  read_console_messages: ["tabId"], read_network_requests: ["tabId"], read_page: ["tabId"], resize_window: ["width", "height", "tabId"],
  switch_browser: [], update_plan: ["domains", "approach"], upload_image: ["imageId", "tabId"], file_upload: ["paths", "ref", "tabId"],
  wait_for: ["tabId", "text"], request_user_action: ["tabId", "message"], record_profile: ["action"], headless_browser: ["action"],
  debug: [], get_config: [], set_config: ["key", "value"],
};
const sorted = (a) => [...a].sort();
check("tools/list: exactly the tools this test knows", same(sorted(list.map((t) => t.name)), sorted(Object.keys(REQUIRED))), show(list.map((t) => t.name)));
const wrongRequired = Object.entries(REQUIRED).filter(([n, req]) => !same(sorted(by[n]?.inputSchema.required || []), sorted(req)));
check("each tool requires the arguments it should", wrongRequired.length === 0, show(wrongRequired.map(([n]) => [n, by[n]?.inputSchema.required])));
const contradict = list.flatMap((t) => Object.entries(t.inputSchema.properties || {}).filter(([k, v]) => /^Optional\b/i.test(v.description || "") && t.inputSchema.required?.includes(k)).map(([k]) => `${t.name}.${k}`));
check("nothing described as optional is required", contradict.length === 0, contradict.join());

const P = (t, k) => by[t]?.inputSchema.properties?.[k] || {};
const limits = [
  ["computer.action: 13 actions", P("computer", "action").enum?.length === 13],
  ["computer.coordinate: 2 numbers", P("computer", "coordinate").minItems === 2 && P("computer", "coordinate").maxItems === 2],
  ["computer.region: 4 numbers", P("computer", "region").minItems === 4 && P("computer", "region").maxItems === 4],
  ["computer: scroll_amount 1-10, repeat 1-100, duration 0-30", P("computer", "scroll_amount").minimum === 1 && P("computer", "scroll_amount").maximum === 10 && P("computer", "repeat").minimum === 1 && P("computer", "repeat").maximum === 100 && P("computer", "duration").maximum === 30],
  ["browser_batch.actions: 1-25, each with a name", P("browser_batch", "actions").minItems === 1 && P("browser_batch", "actions").maxItems === 25 && same(P("browser_batch", "actions").items?.required, ["name"])],
  ["navigate.wait: load or networkidle", same(P("navigate", "wait").enum, ["load", "networkidle"])],
  ["read_page.filter: interactive or all", same(P("read_page", "filter").enum, ["interactive", "all"])],
  ["gif_creator.action", same(P("gif_creator", "action").enum, ["start_recording", "stop_recording", "export", "clear"])],
  ["wait_for.until: non_empty or changed", same(P("wait_for", "until").enum, ["non_empty", "changed"])],
  ["record_profile.values: text by name", P("record_profile", "values").additionalProperties?.type === "string"],
  ["set_config.value may be null (back to the default)", JSON.stringify(P("set_config", "value")).includes("null")],
  ["request_user_action says what it's for: CAPTCHAs, passwords", /CAPTCHA/.test(by.request_user_action.description) && /password/.test(by.request_user_action.description)],
];
for (const [name, ok] of limits) check(`schema: ${name}`, ok);

// ---------- tabId, for every tool that takes one ----------
const VALID = {
  tabs_close_mcp: {}, set_tab_focus: {}, navigate: { url: "https://e.test" }, computer: { action: "screenshot" }, find: { query: "q" },
  form_input: { ref: "ref_1", value: "v" }, get_page_text: {}, gif_creator: { action: "clear" }, javascript_tool: { action: "javascript_exec", text: "1" },
  read_console_messages: {}, read_network_requests: {}, read_page: {}, resize_window: { width: 10, height: 20 }, upload_image: { imageId: "i" },
  handle_dialog: { accept: true }, tabs_release: {}, debug: {}, get_config: {}, set_config: { key: "k", value: 1 },
  wait_for: { text: "x" }, request_user_action: { message: "m" }, record_profile: { action: "play", name: "n" }, file_upload: { paths: ["x"], ref: "r" },
};
const withTab = list.filter((t) => t.inputSchema.properties?.tabId).map((t) => t.name);
check("every tool with a tabId is tried here", withTab.every((n) => n in VALID), withTab.filter((n) => !(n in VALID)).join());
const notNumber = [];
const tookEmpty = [];
for (const name of withTab) {
  if (name !== "file_upload") {
    const { sent } = await call(name, { ...VALID[name], tabId: "42" });
    if (sent?.tabId !== 42) notNumber.push(name);
  }
  // An empty tabId must not become tab 0, or a setting for every tab.
  const { sent, error } = await call(name, { ...VALID[name], tabId: "" });
  if (sent || !error) tookEmpty.push(name);
}
check(`tabId "42" arrives as the number 42 (${withTab.length - 1} tools)`, notNumber.length === 0, notNumber.join());
check(`tabId "" is refused, nothing sent (${withTab.length} tools)`, tookEmpty.length === 0, tookEmpty.join());
check('tabId "0" is tab 0, " 7 " is tab 7', (await call("navigate", { url: "u", tabId: "0" })).sent?.tabId === 0 && (await call("navigate", { url: "u", tabId: " 7 " })).sent?.tabId === 7);

// ---------- refused, with nothing sent ----------
const T = { tabId: 1 };
const REFUSED = [
  ...["   ", "abc", "12abc", "NaN", "Infinity", null, true, [], [5], {}].map((tabId) => ["navigate", { url: "u", tabId }, "tabId"]),
  ["navigate", { url: "x" }, "tabId"],
  ["navigate", T, "url"],
  ["navigate", { url: "u", ...T, wait: "soon" }, "wait"],
  ["computer", { ...T, action: "fly" }, "action"],
  ["computer", { ...T, action: "wait", duration: 31 }, "duration"],
  ["computer", { ...T, action: "key", repeat: 0 }, "repeat"],
  ["computer", { ...T, action: "key", repeat: 101 }, "repeat"],
  ["computer", { ...T, action: "scroll", scroll_amount: 11 }, "scroll_amount"],
  ["computer", { ...T, action: "scroll", scroll_direction: "diagonal" }, "scroll_direction"],
  ["computer", { ...T, action: "left_click", coordinate: [1] }, "coordinate"],
  ["computer", { ...T, action: "left_click", coordinate: "[1,2,3]" }, "coordinate"],
  ["computer", { ...T, action: "left_click", coordinate: "10,20" }, "coordinate"],
  ["computer", { ...T, action: "left_click", coordinate: "[1," }, "coordinate"],
  ["computer", { ...T, action: "left_click", coordinate: '["a","b"]' }, "coordinate"],
  ["computer", { ...T, action: "zoom", region: [1, 2, 3] }, "region"],
  ["read_page", { ...T, filter: "some" }, "filter"],
  ["debug", { kind: "other" }, "kind"],
  ["javascript_tool", { ...T, action: "run", text: "1" }, "action"],
  ["javascript_tool", { ...T, action: "javascript_exec", text: 5 }, "text"],
  ["gif_creator", { ...T, action: "play" }, "action"],
  ["tabs_request_handover", { tabIds: [] }, "tabIds"],
  ["file_upload", { ...T, paths: [], ref: "r" }, "paths"],
  ["set_config", { key: "k", value: [1] }, "value"],
  ["set_config", { key: "k" }, "value"],
  ["form_input", { ...T, ref: "r", value: null }, "value"],
  ["update_plan", { domains: "a.test", approach: ["x"] }, "domains"],
  ["update_plan", { domains: [1], approach: ["x"] }, "domains"],
  ["browser_batch", { actions: [] }, "actions"],
  ["browser_batch", { actions: [{ input: {} }] }, "name"],
  ["resize_window", { ...T, width: "wide", height: 1 }, "width"],
  ["find", { ...T, query: 5 }, "query"],
  ["handle_dialog", T, "accept"],
  ["wait_for", T, "text"],
  ["wait_for", { ...T, text: "x", until: "gone" }, "until"],
  ["record_profile", { action: "erase" }, "action"],
  ["headless_browser", { action: "allow" }, "action"],
  ["headless_browser", { action: "start", permission: "yes" }, "permission"],
];
const notRefused = [];
const unclear = [];
for (const [name, args, field] of REFUSED) {
  const { sent, error } = await call(name, args);
  if (sent || !error) notRefused.push(`${name} ${JSON.stringify(args)}`);
  else if (!error.includes(field)) unclear.push(`${name} ${JSON.stringify(args)}: ${error}`);
}
check(`${REFUSED.length} wrong calls are refused, with nothing sent`, notRefused.length === 0, notRefused.join(" | "));
check("each refusal names the argument that's wrong", unclear.length === 0, unclear.join(" | "));
for (const args of [undefined, null, "a string", [1, 2]]) {
  const r = await S.call("navigate", args);
  check(`arguments: ${JSON.stringify(args)}: an error, not a crash`, r && failed(r) && !S.exited, show(r));
}

// ---------- unknown tools ----------
{
  const before = ext.reqs.length;
  const names = ["shortcuts_list", "", " ", "Navigate", "navigate ", "__proto__", "constructor", "../x"];
  const accepted = [];
  for (const n of names) if (!failed(await S.call(n, {}))) accepted.push(n);
  check("unknown tool names are errors, nothing sent", accepted.length === 0 && ext.reqs.length === before, accepted.join());
}

// ---------- passed on as they should be ----------
const PASSED = [
  ["computer", { ...T, action: "left_click", coordinate: "[10,20]" }, "coordinate", [10, 20]],
  ["computer", { ...T, action: "left_click_drag", coordinate: [1, 2], start_coordinate: "[1, 2]" }, "start_coordinate", [1, 2]],
  ["computer", { ...T, action: "zoom", region: "[0,0,10,10]" }, "region", [0, 0, 10, 10]],
  ["upload_image", { ...T, imageId: "i", coordinate: "[5,6]" }, "coordinate", [5, 6]],
  ["computer", { ...T, action: "type", text: "" }, "text", ""],
  ["find", { ...T, query: "ü🙂\u0000x" }, "query", "ü🙂\u0000x"],
  ["set_config", { key: "humanize", value: null }, "value", null],
  ["set_config", { key: "k", value: "5" }, "value", "5"],
  ["form_input", { ...T, ref: "r", value: 0 }, "value", 0],
  ["form_input", { ...T, ref: "r", value: false }, "value", false],
  ["tabs_context_mcp", { createIfEmpty: true }, "createIfEmpty", true],
];
for (const [name, args, key, want] of PASSED) {
  const { sent, error } = await call(name, args);
  check(`${name}: ${key} ${JSON.stringify(args[key])} arrives as ${JSON.stringify(want)}`, sent && same(sent[key], want), error || show(sent));
}
{
  const { sent } = await call("navigate", { url: "u", tabId: 1, bogus: 1 });
  check("an argument the tool doesn't have isn't passed on", sent && !("bogus" in sent), show(sent));
  const r = await S.call("tabs_create_mcp", undefined);
  check("a tool without arguments works without an arguments field", json(r)?.tool === "tabs_create_mcp", show(r));
  const m = ext.reqs.at(-1);
  check("a request carries the server's version, 60 s and an id of its own", m.serverVersion === VERSION && m.timeLeft === 60000 && /^[0-9a-f]{8}-\d+$/.test(m.id), show(m));
}

// ---------- without a browser ----------
ext.close();
await sleep(300);
for (const [name, args] of [["switch_browser", {}], ["update_plan", { domains: ["a"], approach: ["b"] }]]) {
  const r = await S.call(name, args);
  check(`${name} without a browser: says it's not connected`, failed(r) && /not connected/.test(allText(r)), allText(r));
}
check("tools/list works without a browser", (await S.rpc("tools/list", {})).result.tools.length === list.length);
await S.stop();
done();
process.exit();
