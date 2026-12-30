// lib/blocked-sites.js (normalizeSite,
// cleanBlockedSites, blockedSiteOf, blockedSiteText) and, from profiles.js,
// cleanStep / cleanProfile / describeStep / playedText.
import fs from "node:fs";
import path from "node:path";
import { webcrypto } from "node:crypto";
import { REPO, check, same, show, done } from "../lib/common.mjs";
import { lib, context, run } from "../lib/extension.mjs";

// ---------------------------------------------------------------- blocked sites
{
  const ctx = context({ chrome: { storage: { local: { get: async () => ({}) } } } });
  run(ctx, lib("blocked-sites.js"), "blocked-sites.js");
  run(ctx, "globalThis.__b = { normalizeSite, cleanBlockedSites, blockedSiteOf, blockedSiteText, BLOCKED_CATEGORIES, loadBlockedSites, get blockedSites() { return blockedSites; } };");
  const B = ctx.__b;
  const cases = [
    ["example.com", "example.com"],
    ["  Example.COM  ", "example.com"],
    ["https://www.example.com:8443/path?q#h", "example.com"],
    ["http://sub.example.co.uk/", "sub.example.co.uk"],
    ["*.corp.example", "corp.example"],
    ["www.example.com.", "example.com"],
    ["example.com/path", "example.com"],
    ["localhost", "localhost"],
    ["ftp://files.example.org", "files.example.org"],
    ["xn--bcher-kva.example", "xn--bcher-kva.example"],
    ["192.168.1.10", "192.168.1.10"],
    ["", null],
    [null, null],
    ["not a site", null],
    ["nas", "nas"],
    ["http://my_box.lan/x", "my_box.lan"],
    ["bücher.de", "xn--bcher-kva.de"],
    ["https://www.例え.jp/", "xn--r8jz45g.jp"],
    ["www.com", "www.com"],
    ["a..b", null],
    ["exa mple.com", null],
    ["*", null],
    [".com", null],
    ["user@example.com", null],
    ["javascript:alert(1)", null],
  ];
  const wrong = cases.filter(([input, want]) => B.normalizeSite(input) !== want).map(([i, w]) => `${JSON.stringify(i)} -> ${JSON.stringify(B.normalizeSite(i))} (want ${JSON.stringify(w)})`);
  check(`normalizeSite: ${cases.length} cases`, wrong.length === 0, wrong.join("; "));

  const clean = B.cleanBlockedSites({ categories: ["money", "money", "nope", 3, "__proto__", "toString"], domains: ["A.com", "a.com", "b@d", 5, "https://b.com/x"] });
  check("cleanBlockedSites: known categories once, sites normalized and once", same(clean, { categories: ["money"], domains: ["a.com", "b.com"] }), show(clean));
  check("cleanBlockedSites: junk -> nothing blocked", same(B.cleanBlockedSites("junk"), { categories: [], domains: [] }) && same(B.cleanBlockedSites(null), { categories: [], domains: [] }) && same(B.cleanBlockedSites({ categories: "money", domains: "a.com" }), { categories: [], domains: [] }));
  const many = B.cleanBlockedSites({ domains: Array.from({ length: 10050 }, (_, i) => `s${i}.example`) });
  check("cleanBlockedSites: at most 10,000 sites, the last of them blocked too", many.domains.length === 10000 && B.blockedSiteOf("https://a.s9999.example/", many)?.site === "s9999.example" && B.blockedSiteOf("https://s10000.example/", many) === null);

  const settings = { categories: ["gambling"], domains: ["bank.example", "localhost"] };
  const of = (url) => B.blockedSiteOf(url, settings);
  check("blockedSiteOf: the site itself", same(of("https://bank.example/"), { site: "bank.example" }));
  check("blockedSiteOf: its subdomains, any depth", same(of("https://a.b.bank.example/x"), { site: "bank.example" }));
  check("blockedSiteOf: case and a trailing dot don't get around it", same(of("https://BANK.Example./"), { site: "bank.example" }), show(of("https://BANK.Example./")));
  check("blockedSiteOf: user:pass@ and a port don't get around it", same(of("https://me:pw@bank.example:8443/"), { site: "bank.example" }));
  check("blockedSiteOf: http, ws and wss too", ["http://bank.example/", "ws://bank.example/", "wss://bank.example/"].every((u) => of(u)?.site === "bank.example"));
  check("blockedSiteOf: a name that only ends the same isn't it", of("https://notbank.example/") === null && of("https://bank.example.evil.com/") === null);
  check("blockedSiteOf: a category's site, with the category's label", same(of("https://www.bet365.com/"), { site: "bet365.com", category: "Gambling" }));
  check("blockedSiteOf: a category not chosen isn't blocked", of("https://paypal.com/") === null);
  check("blockedSiteOf: the user's own list comes first (no category)", same(B.blockedSiteOf("https://paypal.com/", { categories: ["money"], domains: ["paypal.com"] }), { site: "paypal.com" }));
  check("blockedSiteOf: localhost when listed", same(of("http://localhost:3000/"), { site: "localhost" }));
  check("blockedSiteOf: a page the site made itself (blob:), by its origin", same(of("blob:https://bank.example/1b2c"), { site: "bank.example" }) && of("blob:https://shop.example/1b2c") === null && of("blob:null/1b2c") === null);
  check("blockedSiteOf: a site with other letters, as the address bar shows it", B.blockedSiteOf("https://www.bücher.de/x", B.cleanBlockedSites({ domains: ["bücher.de"] }))?.site === "xn--bcher-kva.de");
  check("blockedSiteOf: not web pages (file:, about:, data:, moz-extension:) -> null", ["file:///C:/bank.example", "about:blank", "data:text/html,bank.example", "moz-extension://x/bank.example"].every((u) => of(u) === null));
  check("blockedSiteOf: not a URL -> null", of("bank.example") === null && of("") === null && of(undefined) === null);
  check("blockedSiteOf: an IDN host is compared as punycode", same(B.blockedSiteOf("https://bücher.example/", { categories: [], domains: ["xn--bcher-kva.example"] }), { site: "xn--bcher-kva.example" }));
  check("blockedSiteOf: an unknown category in settings is skipped", B.blockedSiteOf("https://x.com/", { categories: ["nope"], domains: [] }) === null);

  check("blockedSiteText: for a tab", /^Error: Tab 4 shows bank\.example, which is a site the user blocked for Claude in the add-on's settings, so Claude can't open or use it\./.test(B.blockedSiteText({ site: "bank.example" }, 4)));
  check("blockedSiteText: for a URL, with the category", /^Error: bet365\.com is a site the user blocked for Claude \(blocked category "Gambling"\) in/.test(B.blockedSiteText({ site: "bet365.com", category: "Gambling" })));
  const all = Object.values(B.BLOCKED_CATEGORIES).flatMap((c) => c.domains);
  check("categories: every listed site is a valid, normalized site", all.every((d) => B.normalizeSite(d) === d), all.filter((d) => B.normalizeSite(d) !== d).join());
  check("categories: no site in two categories", new Set(all).size === all.length);
  await B.loadBlockedSites();
  check("loadBlockedSites: nothing stored -> nothing blocked (off by default)", same(B.blockedSites, { categories: [], domains: [] }));
  const broken = context({ chrome: { storage: { local: { get: async () => { throw new Error("no storage"); } } } } });
  run(broken, lib("blocked-sites.js"));
  const loaded = await run(broken, "loadBlockedSites()");
  check("loadBlockedSites: storage failing -> nothing blocked, no throw", loaded.domains.length === 0 && loaded.categories.length === 0);
}

// ---------------------------------------------------------------- profiles' steps
{
  const src = fs.readFileSync(path.join(REPO, "extension", "profiles.js"), "utf8").replace(/\r\n/g, "\n");
  const event = () => ({ addListener() {} });
  const ctx = context({
    crypto: webcrypto,
    chrome: {
      storage: { session: { get: async () => ({}), set: async () => {} }, local: { get: async () => ({}), set: async () => {} } },
      runtime: { onMessage: event(), onStartup: event(), id: "x", getURL: (p) => p },
      tabs: { onUpdated: event(), onRemoved: event(), onCreated: event() },
      webRequest: { onBeforeRequest: event() },
    },
    toolHandlers: {},
  });
  run(ctx, lib("keys.js"), "keys.js");
  run(ctx, src, "profiles.js");
  run(ctx, "globalThis.__p = { cleanStep, cleanProfile, describeStep, playedText, cleanAnchor, givenValues, valuesOf };");
  const P = ctx.__p;
  const t = { role: "button", name: "Go", tag: "BUTTON", css: "#go" };
  check("cleanStep: clicks keep an anchor; tag lower-cased", same(P.cleanStep({ action: "left_click", target: t }), { action: "left_click", target: { role: "button", name: "Go", tag: "button", css: "#go" } }));
  check("cleanStep: a click without a target: dropped", P.cleanStep({ action: "left_click" }) === null);
  check("cleanStep: an anchor without a tag: dropped", P.cleanStep({ action: "left_click", target: { role: "button", name: "Go" } }) === null);
  check("cleanStep: navigate only to http(s)", P.cleanStep({ action: "navigate", url: "https://a.example/" })?.url === "https://a.example/" && ["javascript:alert(1)", "file:///etc/passwd", "data:text/html,x", "about:config", "moz-extension://x/"].every((url) => P.cleanStep({ action: "navigate", url }) === null));
  check("cleanStep: fill keeps a value; a sensitive one drops it", same(P.cleanStep({ action: "fill", target: t, value: "x" }).value, "x") && same(P.cleanStep({ action: "fill", target: t, value: "pw", sensitive: true }), { action: "fill", target: P.cleanAnchor(t), sensitive: true }));
  check("cleanStep: fill without a value: dropped (an empty string is a value)", P.cleanStep({ action: "fill", target: t }) === null && P.cleanStep({ action: "fill", target: t, value: "" })?.value === "");
  check("cleanStep: type keeps text", P.cleanStep({ action: "type", target: t, text: "hi" })?.text === "hi" && P.cleanStep({ action: "type", target: t, value: "hi" }) === null);
  check("cleanStep: key: repeat an integer 2..100, target optional", same(P.cleanStep({ action: "key", key: "Tab", repeat: 3 }), { action: "key", key: "Tab", repeat: 3 }) && !("repeat" in P.cleanStep({ action: "key", key: "Tab", repeat: 1.5 })) && P.cleanStep({ action: "key", key: "Tab", repeat: 1e9 }).repeat === 100);
  check("cleanStep: unknown actions and non-objects: dropped", [{ action: "eval", code: "x" }, null, "left_click", 3, { action: "__proto__" }].every((s) => P.cleanStep(s) === null));
  const huge = P.cleanStep({ action: "fill", target: { ...t, name: "n".repeat(5000), css: "c".repeat(5000) }, value: "v".repeat(10001) });
  check("cleanStep: a long name is cut, a long path dropped, and a text over 10,000 characters isn't cut but marked", same(huge, { action: "fill", target: { role: "button", name: "n".repeat(200), tag: "button", css: "" }, tooLong: true }) && same(P.cleanStep(huge), huge) && P.cleanStep({ action: "type", target: t, text: "v".repeat(10000) }).text.length === 10000, show(huge).slice(0, 300));
  check("cleanStep: ... keys too", same(P.cleanStep({ action: "key", key: "a ".repeat(6000) }), { action: "key", tooLong: true }) && P.cleanStep({ action: "key", key: "Down ".repeat(60) }).key.length === 300);
  check("cleanStep: a click's modifiers, only known ones, in one order", P.cleanStep({ action: "left_click", target: t, modifiers: "Shift+ctrl+evil" }).modifiers === "ctrl+shift" && !("modifiers" in P.cleanStep({ action: "left_click", target: t, modifiers: "evil" })) && P.describeStep({ action: "left_click", target: t, modifiers: "ctrl" }) === 'ctrl+click button "Go"');
  check("cleanStep: the answers to the page's questions, only known words", same(P.cleanStep({ action: "left_click", target: t, answers: ["ok", "hunter2", "cancel", 3] }).answers, ["ok", "cancel"]) && !("answers" in P.cleanStep({ action: "left_click", target: t, answers: "ok" })) && P.describeStep({ action: "left_click", target: t, answers: ["ok", "text"] }) === 'click button "Go" (then answer OK, with the user\'s own text)');
  const kept = { wait: 800, spot: [0.25, 1], state: "true", hover: { role: "", name: "", tag: "li", css: "#menu" }, scroll: { top: 900 }, answers: ["ok", "cancel"], questions: ["Sure?", null], onNext: 1 };
  check("cleanStep: what playing a click needs to know is kept", same(Object.fromEntries(Object.keys(kept).map((key) => [key, P.cleanStep({ action: "left_click", target: t, ...kept })[key]])), kept) && P.cleanStep({ action: "left_click", target: t, wait: "page" }).wait === "page", show(P.cleanStep({ action: "left_click", target: t, ...kept })));
  check("cleanStep: ... and nothing else in its place", same(P.cleanStep({ action: "left_click", target: t, wait: 1e9, spot: [0.5, 7], state: "mixed", hover: "x", scroll: { top: "1" }, questions: ["x"], onNext: 3 }), P.cleanStep({ action: "left_click", target: t })));
  check("cleanStep: a list's several options; a field that was empty", same(P.cleanStep({ action: "fill", target: t, value: "a, b", values: ["a", "b"] }).values, ["a", "b"]) && !("values" in P.cleanStep({ action: "fill", target: t, value: "a", values: ["a", 3] })) && P.cleanStep({ action: "type", target: t, text: "x", empty: true }).empty === true);
  const inRow = P.cleanAnchor({ ...t, row: "Beta Go" });
  check("cleanAnchor, describeStep: the row an element is in", inRow.row === "Beta Go" && P.describeStep({ action: "left_click", target: inRow }) === 'click button "Go" in the row "Beta Go"' && P.describeStep({ action: "left_click", target: { ...inRow, alone: true } }) === 'click button "Go"' && !("alone" in P.cleanAnchor({ ...t, alone: true })));
  check("cleanAnchor: nth only a small positive integer", P.cleanAnchor({ ...t, nth: 2 }).nth === 2 && !("nth" in P.cleanAnchor({ ...t, nth: -1 })) && !("nth" in P.cleanAnchor({ ...t, nth: 1.5 })) && !("nth" in P.cleanAnchor({ ...t, nth: 5000 })));
  const prof = P.cleanProfile({ name: "  Flow  ", by: "hacker", steps: [{ action: "navigate", url: "https://a.example/" }, { action: "bad" }, ...Array.from({ length: 300 }, () => ({ action: "key", key: "a" }))] });
  check("cleanProfile: name trimmed, author 'user' unless 'claude', bad steps dropped, at most 200 steps", prof.name === "Flow" && prof.by === "user" && prof.steps.length === 200 && prof.steps[1].action === "key", show({ name: prof.name, by: prof.by, n: prof.steps.length }));
  check("cleanProfile: no name or no steps: dropped", P.cleanProfile({ name: " ", steps: [{ action: "key", key: "a" }] }) === null && P.cleanProfile({ name: "x", steps: [{ action: "bad" }] }) === null && P.cleanProfile(null) === null);
  check("cleanProfile: gets an id and a time", typeof prof.id === "string" && prof.id.length > 10 && Number.isFinite(prof.created));
  check("describeStep: readable", P.describeStep({ action: "left_click", target: { role: "link", tag: "a", text: "More info" } }) === 'click link "More info"' && P.describeStep({ action: "key", key: "Enter", repeat: 2 }) === "press Enter ×2");
  const p = { name: "F", steps: Array.from({ length: 9 }, (_, i) => ({ action: "key", key: `K${i}` })) };
  check("playedText: all done", P.playedText(p, { done: 9 }) === 'Played "F": all 9 steps.');
  const stopped = P.playedText(p, { done: 2, stoppedAt: 2, why: "it failed" });
  check("playedText: stopped: where, why, what's left (5 steps, then …)", /^Stopped "F" at step 3 of 9: it failed\. Steps 1 to 2 were done\. Look at the page/.test(stopped) && /\n3\. press K2\n4\. press K3\n5\. press K4\n6\. press K5\n7\. press K6\n…$/.test(stopped), stopped);
  const long = "x".repeat(41);
  const field = (name, css = `#${name}`) => ({ role: "textbox", name, tag: "input", css });
  const fills = { name: "F", steps: ["Ann", long, `${"y".repeat(45)}1`, `${"y".repeat(45)}2`, "Ann"].map((value) => ({ action: "fill", target: t, value })) };
  const given = (values) => P.givenValues(fills, values);
  check("givenValues: by the whole value, or as list shows a long one", same([...given({ Ann: "Bea", [`${"x".repeat(40)}…`]: "z" }).given], [[0, "Bea"], [4, "Bea"], [1, "z"]]) && same([...given({}).given], []));
  const refused = [{ [long.slice(0, 40)]: "z" }, { Bob: "z" }, { [`${"y".repeat(40)}…`]: "z" }, { constructor: "z" }].map((values) => given(values).error || "");
  check("givenValues: a name that matches nothing, or several: refused, with the right names", refused.every((e) => /^Error: nothing was played: /.test(e) && e.includes(`"Ann", "${"x".repeat(40)}…", "${"y".repeat(45)}1", "${"y".repeat(45)}2"`)), show(refused));
  const order = { name: "Order", steps: [["Quantity", "#q1", "1"], ["Quantity", "#q2", "1"], ["Name", "#n", "Ann"]].map(([name, css, value]) => ({ action: "fill", target: field(name, css), value })) };
  check("valuesOf: by the field, those called the same numbered", same(P.valuesOf(order).map((v) => [v.value, v.label, v.steps]), [["1", "Quantity", [0]], ["1", "Quantity #2", [1]], ["Ann", "Name", [2]]]), show(P.valuesOf(order)));
  const both = P.givenValues(order, { 1: "3" });
  check("givenValues: a value that two fields hold: refused, with the names that tell them apart", !both.given && both.error.includes('"Quantity: 1", "Quantity #2: 1", "Ann"'), show(both));
  check("givenValues: ... and by such a name, only that field", same([...P.givenValues(order, { "Quantity #2: 1": "3", Ann: "Bea" }).given], [[1, "3"], [2, "Bea"]]));
  check("playedText: stopped at the first step: 'No step was done.'", /No step was done\./.test(P.playedText(p, { done: 0, stoppedAt: 0, why: "x" })));
}

done();
