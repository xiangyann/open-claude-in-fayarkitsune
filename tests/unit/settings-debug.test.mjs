// Settings (get_config / set_config, settingsFor, saveTabConfig, restored
// config) and the debug log (debugEvent's cap, the debug tool's filters,
// describeArguments).
import { check, same, show, done } from "../lib/common.mjs";
import { loadBackground, loadWithTabs } from "../lib/background.mjs";

const text = (r) => r?.content?.find((i) => i.type === "text")?.text ?? "";
const DEFAULTS = { humanize: false, humanize_speed: "natural" };

// ---------------------------------------------------------------- set_config validation
{
  const w = await loadWithTabs({ own: [1, 2] });
  const H = w.bg.toolHandlers;
  const set = (args) => H.set_config(args);
  let r = await set({ key: "nope", value: true });
  check("unknown key: error listing the settings", r.isError && text(r) === `Error: there's no setting "nope". The settings: humanize, humanize_speed.`, text(r));
  for (const value of ["true", 1, 0, {}, [], undefined]) {
    r = await set({ key: "humanize", value });
    check(`humanize = ${JSON.stringify(value) ?? "undefined"}: refused (a boolean, or null)`, r.isError && text(r) === "Error: humanize takes a boolean, or null.", text(r));
  }
  for (const value of ["slow", "FAST", "", true, 2]) {
    r = await set({ key: "humanize_speed", value });
    check(`humanize_speed = ${JSON.stringify(value)}: refused, the values listed`, r.isError && text(r) === `Error: humanize_speed takes "fast", "natural", "relaxed", or null.`, text(r));
  }
  check("refused values change nothing", same(w.bg.configForAll, {}) && w.bg.configForTabs.size === 0 && !("config" in w.local.data));
  r = await set({ key: "humanize", value: true, tabId: 99 });
  check("a tab that doesn't exist: error, nothing set", r.isError && /there's no tab 99/.test(text(r)) && w.bg.configForTabs.size === 0, text(r));
  for (const key of ["__proto__", "constructor", "toString", "hasOwnProperty"]) {
    r = await set({ key, value: null });
    check(`key "${key}" (an Object.prototype member) with null: refused as unknown`, r.isError && text(r).startsWith(`Error: there's no setting "${key}"`), text(r));
  }
}

// ---------------------------------------------------------------- set_config: global and per tab, null resets, precedence
{
  const w = await loadWithTabs({ own: [1, 2] });
  const H = w.bg.toolHandlers;
  let r = await H.set_config({ key: "humanize", value: true });
  check("global: set, stored in storage.local's config", w.bg.configForAll.humanize === true && same(w.local.data.config, { humanize: true }), show(w.local.data.config));
  check("global: the answer says it and what applies", text(r) === `humanize is true for every tab. Now applying by default: {"humanize":true,"humanize_speed":"natural"}`, text(r));
  r = await H.set_config({ key: "humanize_speed", value: "fast", tabId: 1 });
  check("per tab: kept for that tab, saved to storage.session as [id, settings] pairs", same(w.bg.configForTabs.get(1), { humanize_speed: "fast" }) && same(w.session.data.tabConfig, [[1, { humanize_speed: "fast" }]]), show(w.session.data.tabConfig));
  check("per tab: the answer names the tab", text(r) === `humanize_speed is "fast" for tab 1. Now applying to tab 1: {"humanize":true,"humanize_speed":"fast"}`, text(r));
  await H.set_config({ key: "humanize", value: false, tabId: 1 });
  check("settingsFor: defaults < every tab < the tab's own", same(w.bg.settingsFor(1), { humanize: false, humanize_speed: "fast" }) && same(w.bg.settingsFor(2), { humanize: true, humanize_speed: "natural" }), show([w.bg.settingsFor(1), w.bg.settingsFor(2)]));
  check("settingsFor: a tab without its own settings, and no tab at all", same(w.bg.settingsFor(12345), { humanize: true, humanize_speed: "natural" }) && same(w.bg.settingsFor(undefined), { humanize: true, humanize_speed: "natural" }));
  r = await H.set_config({ key: "humanize", value: null, tabId: 1 });
  check("per tab null: that key goes back to what every tab has", same(w.bg.configForTabs.get(1), { humanize_speed: "fast" }) && w.bg.settingsFor(1).humanize === true && text(r).startsWith("humanize is back to its default for tab 1."), text(r));
  await H.set_config({ key: "humanize_speed", value: null, tabId: 1 });
  check("per tab: the last key reset drops the tab's entry", !w.bg.configForTabs.has(1) && same(w.session.data.tabConfig, []), show(w.session.data.tabConfig));
  r = await H.set_config({ key: "humanize", value: null });
  check("global null: back to the default, storage updated", same(w.bg.configForAll, {}) && same(w.local.data.config, {}) && same(w.bg.settingsFor(2), DEFAULTS), show(w.local.data.config));
  r = await H.set_config({ key: "humanize_speed", value: null, tabId: 2 });
  check("null for a tab with no settings: fine, nothing stored", !r.isError && !w.bg.configForTabs.has(2), text(r));
  const before = w.bg.configForAll;
  await H.set_config({ key: "humanize", value: true });
  check("global set: a new object (what was handed out before isn't changed)", before !== w.bg.configForAll && same(before, {}));

  // get_config
  await H.set_config({ key: "humanize_speed", value: "relaxed", tabId: 2 });
  r = await H.get_config({ tabId: 2 });
  const lines = text(r).split("\n");
  check("get_config: every tab's settings, then single tabs', then what applies to the tab asked about",
    lines[0] === "Settings for every tab:" && lines[1] === `{"humanize":true}` && lines[2] === "Set for single tabs:" && lines[3] === `{"2":{"humanize_speed":"relaxed"}}` &&
    lines[4] === "What applies to tab 2:" && lines[5] === `{"humanize":true,"humanize_speed":"relaxed"}`, lines.slice(0, 6).join(" | "));
  check("get_config: each setting described with its values and default",
    lines.includes(`- humanize (boolean, default false): ${w.bg.SETTINGS.humanize.about}`) && lines.some((l) => l.startsWith(`- humanize_speed (one of "fast", "natural", "relaxed", default "natural"): `)), lines.slice(6).join(" | "));
  r = await H.get_config({});
  check("get_config without a tab: no 'What applies' part", !text(r).includes("What applies"));
  // A closed tab's settings go.
  w.chrome.tabs.onRemoved.emit(2, { windowId: 1, isWindowClosing: false });
  await w.settle(1);
  check("a closed tab's own settings are dropped and saved", !w.bg.configForTabs.has(2) && same(w.session.data.tabConfig, []), show(w.session.data.tabConfig));
}

// ---------------------------------------------------------------- set_config through dispatch: tabId, journal, computer reads the setting
{
  const w = await loadWithTabs({ own: [1] });
  w.open();
  w.bg.handleToolRequest("cfg-1", "set_config", { tabId: 1, key: "humanize", value: true }, "x", false);
  await w.settle(5);
  check("set_config via handleToolRequest: answered, not journaled (repeatable)", /humanize is true for tab 1/.test(text(w.answers("cfg-1")[0]?.result)) && !w.bg.journal.has("cfg-1"), show(w.answers("cfg-1")));
}

// ---------------------------------------------------------------- restored config
{
  const w = await loadBackground({ local: { config: { humanize: true, humanize_speed: "relaxed" } }, session: { tabConfig: [[5, { humanize: false }]] } });
  check("restored: the settings for every tab, from storage.local", same(w.bg.configForAll, { humanize: true, humanize_speed: "relaxed" }));
  check("restored: per-tab settings, from storage.session", same(w.bg.settingsFor(5), { humanize: false, humanize_speed: "relaxed" }));
}
{
  // The storage format note says a setting it doesn't know is ignored.
  const w = await loadBackground({ local: { config: { humanize: "yes", bogus: 1, humanize_speed: "warp" } } });
  const s = w.bg.settingsFor(1);
  check("restored config: an unknown setting doesn't show up in what applies", !("bogus" in s), show(s));
  check("restored config: a value of the wrong type or not among the values is not used", s.humanize === false && s.humanize_speed === "natural", show(s));
}
{
  const w = await loadBackground({ local: { storageVersion: 0, config: { humanize: true } } });
  check("stored data of another storage version: discarded, defaults", same(w.bg.settingsFor(1), DEFAULTS) && w.local.data.storageVersion === 1 && !("config" in w.local.data));
}

// ---------------------------------------------------------------- debugEvent: the cap, text
{
  const w = await loadBackground();
  const B = w.bg;
  B.debugLog.length = 0;
  for (let i = 0; i < 2005; i++) B.debugEvent("tool", i % 3 === 0 ? 1 : undefined, `event ${i}`);
  check("debugEvent: at most 2,000 kept, the oldest dropped first", B.debugLog.length === 2000 && B.debugLog[0].text === "event 5" && B.debugLog.at(-1).text === "event 2004");
  check("debugEvent: dropped ones counted", B.debugDropped === 5, String(B.debugDropped));
  check("debugEvent: no tab -> null", B.debugLog[0].tabId === null && B.debugLog[1].tabId === 1 && B.debugLog[2].tabId === null && B.debugLog[1].kind === "tool", show(B.debugLog.slice(0, 3)));
  B.debugEvent("page", 2, "x".repeat(2000));
  check("debugEvent: text cut at 600", B.debugLog.at(-1).text.length === 600);
  B.debugEvent("page", 2, { toString: () => "an object" });
  check("debugEvent: non-strings made text", B.debugLog.at(-1).text === "an object");
  B.debugEvent("page", 2, "Authorization: Bearer abcdefghijklmnopqrstuvwxyz012345");
  check("debugEvent: secrets redacted", !B.debugLog.at(-1).text.includes("abcdefghijklmnop"), B.debugLog.at(-1).text);
}

// ---------------------------------------------------------------- the debug tool
{
  const w = await loadBackground();
  const B = w.bg;
  B.debugLog.length = 0;
  for (let i = 0; i < 1500; i++) {
    B.debugEvent(i % 2 ? "input" : "tool", i % 5 === 0 ? 4 : 3, `Event number ${i}${i === 7 ? " NEEDLE" : ""}`);
    await w.clock.advance(10);
  }
  const head = (r) => text(r).split("\n")[0];
  const body = (r) => text(r).split("\n").slice(1);
  let r = await B.toolHandlers.debug({});
  check("debug: 100 latest by default", body(r).length === 100 && head(r).startsWith("100 of 1500 matching events.") && body(r).at(-1).endsWith("Event number 1499"), head(r));
  r = await B.toolHandlers.debug({ limit: 5000 });
  check("debug: at most 1,000 returned, the latest", body(r).length === 1000 && body(r)[0].endsWith("Event number 500") && head(r).startsWith("1000 of 1500"), head(r));
  r = await B.toolHandlers.debug({ limit: 0 });
  check("debug: limit 0 -> the default 100", body(r).length === 100);
  r = await B.toolHandlers.debug({ limit: -3 });
  check("debug: a negative limit -> 1", body(r).length === 1);
  r = await B.toolHandlers.debug({ kind: "input", limit: 1000 });
  check("debug: kind filter", body(r).length === 750 && body(r).every((l) => l.includes("[input]")), head(r));
  r = await B.toolHandlers.debug({ tabId: 4, limit: 1000 });
  check("debug: tabId filter", body(r).length === 300 && body(r).every((l) => l.includes(" tab 4:")), head(r));
  r = await B.toolHandlers.debug({ filter: "needle" });
  check("debug: text filter, any case", body(r).length === 1 && body(r)[0].endsWith("Event number 7 NEEDLE"), text(r));
  r = await B.toolHandlers.debug({ since_ms: 100, limit: 1000 });
  check("debug: since_ms: only the last so many ms", body(r).length === 10 && body(r)[0].endsWith("Event number 1490"), head(r) + " " + body(r)[0]);
  check("debug: lines say how long ago, kind and tab", /^-0\.1s \[input\] tab 3: Event number 1490$/.test(body(r)[0]) || /^-\d+\.\ds \[\w+\] tab \d: /.test(body(r)[0]), body(r)[0]);
  check("debug: the header says how far back the list goes", /The list goes back 15 s, and starts over when the extension restarts\.$/.test(head(r)), head(r));
  r = await B.toolHandlers.debug({ clear: true, limit: 3 });
  check("debug clear: shows, then empties the list", body(r).length === 3 && B.debugLog.length === 0 && B.debugDropped === 0);
  r = await B.toolHandlers.debug({});
  check("debug, nothing yet", text(r) === "0 of 0 matching events. The list goes back nothing yet, and starts over when the extension restarts.", text(r));
}

// ---------------------------------------------------------------- describeArguments
{
  const w = await loadBackground();
  const d = (tool, args) => JSON.parse(w.bg.describeArguments(tool, args));
  check("computer: text left out, the rest shown", same(d("computer", { tabId: 1, action: "type", text: "pw" }), { tabId: 1, action: "type", text: "(left out)" }));
  check("form_input: value left out", d("form_input", { ref: "r", value: "4111 1111 1111 1111" }).value === "(left out)");
  check("handle_dialog: promptText left out", d("handle_dialog", { accept: true, promptText: "secret" }).promptText === "(left out)");
  check("javascript_tool: the script left out", d("javascript_tool", { text: "x.value='pw'" }).text === "(left out)");
  check("upload_files: files left out", d("upload_files", { ref: "r", files: [{ data: "AAAA" }] }).files === "(left out)");
  check("an empty value is left out too", d("form_input", { ref: "r", value: "" }).value === "(left out)");
  check("absent private arguments aren't added", !("text" in d("computer", { action: "screenshot" })));
  check("other tools' arguments are shown as they are", same(d("navigate", { tabId: 1, url: "https://a.example/" }), { tabId: 1, url: "https://a.example/" }));
  check("the arguments object isn't changed", (() => { const a = { text: "pw" }; w.bg.describeArguments("computer", a); return a.text === "pw"; })());
  const long = "q".repeat(500);
  check("a long text in a tool that shows it is cut at 300", d("find", { text: long }).text === `${"q".repeat(300)}…`);
  // gif_creator export onto a page: its files come from the recording, not Claude.
  check("gif_creator: nothing to hide", same(d("gif_creator", { action: "export", download: true }), { action: "export", download: true }));
}

done();
