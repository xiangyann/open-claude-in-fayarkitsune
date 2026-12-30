// Pure helpers of background.js: treeChanges (with a diff-replay property
// test), formatTabContext / tabLine, isShareableUrl, describeDialogs,
// dialogDeadline, filterByPattern (fake workers, the real pattern-worker.js,
// the 2 s timeout), typingPause, jsTimeoutSeconds, formatJavascriptOutcome,
// errorText / isCspError.
import vm from "node:vm";
import { check, same, show, done } from "../lib/common.mjs";
import { lib } from "../lib/extension.mjs";
import { loadWithTabs } from "../lib/background.mjs";

const w = await loadWithTabs({ own: [1, 2], shared: [3] });
const B = w.bg;
const textOf = (r) => r?.content?.[0]?.text;

// ---------------------------------------------------------------- treeChanges
{
  check("treeChanges: same tree -> unchanged", B.treeChanges("a\nb\nc", "a\nb\nc") === "Unchanged since your last read_page of this tab.");
  const t = (n) => Array.from({ length: n }, (_, i) => `line ${i}`);
  const before = t(20).join("\n");
  const afterArr = t(20);
  afterArr[5] = "changed 5";
  const r = B.treeChanges(before, afterArr.join("\n"));
  check("treeChanges: one line replaced -> a hunk at its line with + and -", r === "Changes since your last read_page of this tab:\n@@ line 6 @@\n+ changed 5\n- line 5", show(r));
  const ins = t(20);
  ins.splice(10, 0, "new A", "new B");
  check("treeChanges: two lines inserted", B.treeChanges(before, ins.join("\n")) === "Changes since your last read_page of this tab:\n@@ line 11 @@\n+ new A\n+ new B");
  const del = t(20);
  del.splice(0, 1);
  check("treeChanges: first line removed -> @@ line 1 @@", B.treeChanges(before, del.join("\n")) === "Changes since your last read_page of this tab:\n@@ line 1 @@\n- line 0");
  check("treeChanges: most lines changed -> null (whole tree says more)", B.treeChanges(before, t(20).map((l) => l + "!").join("\n")) === null);
  // n*m over 4,000,000 -> null without building the table
  const big = Array.from({ length: 2100 }, (_, i) => `x${i}`).join("\n");
  const big2 = Array.from({ length: 2100 }, (_, i) => `y${i}`).join("\n");
  check("treeChanges: too large to compare -> null", B.treeChanges(big, big2) === null);

  // Property: replaying the hunks on the old tree gives the new tree.
  function replay(beforeText, diff) {
    const a = beforeText.split("\n");
    const lines = diff.split("\n").slice(1);
    const out = [];
    let p = 0;
    for (const line of lines) {
      const h = /^@@ line (\d+) @@$/.exec(line);
      if (h) {
        const want = Number(h[1]) - 1;
        while (out.length < want) {
          if (p >= a.length) return null;
          out.push(a[p++]);
        }
        if (out.length !== want) return null;
      } else if (line.startsWith("+ ")) out.push(line.slice(2));
      else if (line.startsWith("- ")) {
        if (a[p] !== line.slice(2)) return null;
        p++;
      } else return null;
    }
    while (p < a.length) out.push(a[p++]);
    return out.join("\n");
  }
  let seed = 12345;
  const rnd = () => ((seed = (seed * 1103515245 + 12345) % 2 ** 31) / 2 ** 31);
  let bad = null;
  let compared = 0;
  for (let k = 0; k < 3000 && !bad; k++) {
    const len = 1 + Math.floor(rnd() * 30);
    const a = Array.from({ length: len }, () => `n${Math.floor(rnd() * 8)}`);
    const b = a.slice();
    const edits = Math.floor(rnd() * 4);
    for (let e = 0; e < edits; e++) {
      const op = rnd();
      const at = Math.floor(rnd() * (b.length + 1));
      if (op < 0.4) b.splice(at, 0, `n${Math.floor(rnd() * 8)}`);
      else if (op < 0.7 && b.length > 1) b.splice(Math.min(at, b.length - 1), 1);
      else if (b.length) b[Math.min(at, b.length - 1)] = `m${Math.floor(rnd() * 8)}`;
    }
    const d = B.treeChanges(a.join("\n"), b.join("\n"));
    if (d === null || d.startsWith("Unchanged")) {
      if (d?.startsWith("Unchanged") && a.join("\n") !== b.join("\n")) bad = { a, b, d };
      continue;
    }
    compared++;
    if (replay(a.join("\n"), d) !== b.join("\n")) bad = { a, b, d };
  }
  check(`treeChanges: replaying the hunks on the old tree gives the new one (${compared} random pairs)`, !bad && compared > 500, show(bad));
}

// ---------------------------------------------------------------- tabLine / formatTabContext
{
  check("tabLine: title and url", B.tabLine({ id: 4, title: "Hi", url: "https://a/" }) === '  • tabId 4: "Hi" (https://a/)\n');
  check("tabLine: no title -> Untitled, no url -> ()", B.tabLine({ id: 4 }) === '  • tabId 4: "Untitled" ()\n');
  const own = [{ id: 1, title: "Mine", url: "https://example.com/?token=abc123def456" }];
  const shared = [{ id: 3, title: "Theirs", url: "https://user:hunter22@ex.org/" }];
  const r = B.formatTabContext({ id: 7, windowId: 1 }, own, shared);
  const text = textOf(r);
  const json = JSON.parse(text.split("\n\n")[0]);
  check("formatTabContext: JSON lists own then shared (sharedByUser), group and window", same(json.availableTabs.map((t) => [t.tabId, !!t.sharedByUser]), [[1, false], [3, true]]) && json.groupId === 7 && json.windowId === 1, show(json));
  check("formatTabContext: urls in the JSON are redacted", !JSON.stringify(json).includes("abc123def456") && !JSON.stringify(json).includes("hunter22"), show(json));
  check("formatTabContext: the checked JSON is remembered for the result", B.checkedJson.get(r.content[0]) === text.split("\n\n")[0]);
  check("formatTabContext: text lists both sections", /Claude's tabs \(tab group "Claude"\):\n  • tabId 1: "Mine"/.test(text) && /Tabs the user shared with you[^\n]*:\n  • tabId 3: "Theirs"/.test(text), text);
  // The text lines are redacted on the way out (redactResult); the JSON is kept as checked.
  const out = textOf(vm.runInContext("redactResult", w.ctx)(r));
  check("formatTabContext: sent through redactResult, the text lines are redacted and the JSON kept", !out.includes("abc123def456") && !out.includes("hunter22") && out.startsWith(text.split("\n\n")[0] + "\n\n"), out);
  const none = textOf(B.formatTabContext(null, [], []));
  check("formatTabContext: no group -> groupId/windowId null, (none), no shared section", /"groupId":null,"windowId":null/.test(none) && none.includes("  (none)\n") && !none.includes("shared with you"), none);
  B.reopenedTabs.set(50, { tabId: 51 });
  B.reopenedTabs.set(51, { tabId: 1 });
  const re = JSON.parse(textOf(B.formatTabContext({ id: 7, windowId: 1 }, own, [])).split("\n\n")[0]);
  check("formatTabContext: reopened ids, followed through hops, for tabs listed", same(re.reopened, { 50: 1, 51: 1 }), show(re));
  B.reopenedTabs.clear();
}

// ---------------------------------------------------------------- isShareableUrl
{
  const yes = ["https://a.com/", "http://x", "file:///C:/a.html", "HTTPS://A.COM", "https://addons.mozilla.org.evil.com/"];
  const no = ["about:blank", "moz-extension://x/a.html", "https://addons.mozilla.org/en-US/firefox/", "HTTPS://ADDONS.MOZILLA.ORG/", "", undefined, null, "view-source:https://a.com", "data:text/html,hi", "javascript:alert(1)", " https://a.com"];
  check("isShareableUrl: web and file pages", yes.every((u) => B.isShareableUrl(u)), show(yes.filter((u) => !B.isShareableUrl(u))));
  check("isShareableUrl: not Firefox's own pages, AMO, other schemes", no.every((u) => !B.isShareableUrl(u)), show(no.filter((u) => B.isShareableUrl(u))));
}

// ---------------------------------------------------------------- describeDialogs
{
  check("describeDialogs: nothing -> null", B.describeDialogs([], 0) === null && B.describeDialogs([]) === null);
  const one = B.describeDialogs([{ type: "confirm", message: "Sure?", answer: "OK" }]);
  check("describeDialogs: a confirm answered OK", one === 'The page opened dialogs:\n- confirm "Sure?": answered OK automatically\nUse handle_dialog to choose how the next confirm or prompt is answered.', one);
  const odd = B.describeDialogs([{ type: "beforeunload", message: "", answer: "whatever the page says" }]);
  check("describeDialogs: unknown type -> dialog, empty message left out, unknown answer -> by the page's hooks", odd.includes("- dialog: answered by the page's hooks automatically"), odd);
  const open = B.describeDialogs([{ type: "alert", message: "Hi", answer: "left open for the user" }]);
  check("describeDialogs: left open -> shown to the user, page paused", open.includes('- alert "Hi": shown to the user (it opened while you weren\'t working in this tab); the page is paused until they answer it'), open);
  const long = B.describeDialogs([{ type: "alert", message: "x".repeat(800), answer: "OK" }]);
  check("describeDialogs: message cut at 500", long.includes(`"${"x".repeat(500)}"`) && !long.includes("x".repeat(501)));
  const secret = B.describeDialogs([{ type: "prompt", message: "Authorization: Bearer abcdefghijklmnop1234", answer: "OK with your text" }]);
  check("describeDialogs: credentials in the message hidden", !secret.includes("abcdefghijklmnop1234") && secret.includes("answered OK with your text"), secret);
  const dropped = B.describeDialogs([], 4);
  check("describeDialogs: only dropped -> '… and 4 more, not listed'", dropped.includes("- … and 4 more, not listed"), dropped);
  const many = (n) => Array.from({ length: n }, (_, i) => ({ type: "alert", message: `m${i}`, answer: "OK" }));
  const fifty = B.describeDialogs(many(50), 2);
  check("describeDialogs: 50 listed + 2 dropped", fifty.split("\n").filter((l) => l.startsWith("- alert")).length === 50 && fifty.includes("and 2 more"));
  // finish() merges before + after and the page + its frames (each keeps up
  // to 50): more than 50 can arrive. The ones past 50 aren't listed; they
  // should be counted in "and N more".
  const sixty = B.describeDialogs(many(60), 0);
  const listed = sixty.split("\n").filter((l) => l.startsWith("- alert")).length;
  check("describeDialogs: 60 dialogs (30 before + 30 after the call) -> 50 listed and '… and 10 more'", listed === 50 && sixty.includes("and 10 more"), `listed ${listed}; tail: ${show(sixty.slice(-120))}`);
}

// ---------------------------------------------------------------- dialogDeadline
{
  const now = w.clock.now();
  check("dialogDeadline: Claude's own tab -> always", B.dialogDeadline(1, "own") === Number.MAX_SAFE_INTEGER);
  B.workingTabs.set(3, new Set([{ deadline: now + 20000 }, { deadline: now + 600000 }]));
  check("dialogDeadline: shared tab with calls working -> the last one's deadline + 15 s", B.dialogDeadline(3, "shared") === now + 600000 + 15000);
  B.workingTabs.delete(3);
  B.lastWorkAt.set(3, now - 1000);
  check("dialogDeadline: shared tab after work -> last work + 15 s", B.dialogDeadline(3, "shared") === now - 1000 + 15000);
  B.lastWorkAt.delete(3);
  // The user's turn: while they do what Claude asked, or record a profile.
  B.lastWorkAt.set(3, now);
  B.workingTabs.set(4, new Set([{ deadline: now + 20000 }]));
  for (const id of [3, 4]) vm.runInContext(`usersTurn.set(${id}, Infinity)`, w.ctx);
  check("dialogDeadline: the user's turn -> theirs, in Claude's own tab too, also while a tool works", B.dialogDeadline(3, "shared") === 0 && B.dialogDeadline(3, "own") === 0 && B.dialogDeadline(4, "own") === 0);
  vm.runInContext(`usersTurn.set(3, ${now - 1}); usersTurn.delete(4); recording = { tabId: 4, steps: [] }`, w.ctx);
  check("dialogDeadline: ... until it's over", B.dialogDeadline(3, "shared") === now + 15000);
  check("dialogDeadline: a tab being recorded, with a tool working -> as usual", B.dialogDeadline(4, "own") === Number.MAX_SAFE_INTEGER);
  B.workingTabs.delete(4);
  check("dialogDeadline: ... with none -> the user's", B.dialogDeadline(4, "own") === 0 && B.dialogDeadline(4, "shared") === 0);
  vm.runInContext("recording = null", w.ctx);
  B.lastWorkAt.delete(3);
  check("dialogDeadline: shared tab never worked in -> 15000 (in the past)", B.dialogDeadline(3, "shared") === 15000);
}

// ---------------------------------------------------------------- filterByPattern
{
  const logs = [
    { level: "log", text: "Hello World" },
    { level: "error", text: "boom" },
    { level: "warn", text: "a.b*c" },
  ];
  // A worker running the real lib/pattern-worker.js (answers asynchronously).
  const workerSrc = lib("pattern-worker.js");
  const made = [];
  class RealishWorker {
    constructor(url) {
      this.url = url;
      this.terminated = false;
      made.push(this);
      const self = { postMessage: (data) => setTimeout(() => !this.terminated && this.onmessage?.({ data }), 5) };
      this.ctx = vm.createContext({ self, RegExp });
      vm.runInContext(workerSrc, this.ctx);
      this.self = self;
    }
    postMessage(data) { this.self.onmessage({ data }); }
    terminate() { this.terminated = true; }
  }
  w.ctx.Worker = RealishWorker;
  const run = async (pattern) => {
    const p = B.filterByPattern(logs, pattern);
    await w.settle(10);
    return p;
  };
  let r = await run("hello");
  check("filterByPattern (worker): case-insensitive regex", same(r, [logs[0]]) && made.at(-1).url === "moz-extension://test/lib/pattern-worker.js", show(r));
  r = await run("^err");
  check("filterByPattern (worker): the level matches too", same(r, [logs[1]]), show(r));
  r = await run("b\\*c|boom");
  check("filterByPattern (worker): alternation", same(r, [logs[1], logs[2]]), show(r));
  r = await run("a.b*c(");
  check("filterByPattern (worker): an invalid regex is searched as text", same(r, []), show(r));
  r = await run("*c");
  check("filterByPattern (worker): '*c' (invalid) as text", same(r, [logs[2]]), show(r));
  check("filterByPattern: the worker is stopped when done", made.every((m) => m.terminated));

  // No workers: the text search.
  w.ctx.Worker = class { constructor() { throw new Error("no"); } };
  r = await B.filterByPattern(logs, "boom");
  check("filterByPattern: no worker -> plain text search", same(r, [logs[1]]), show(r));
  // A worker that errors.
  w.ctx.Worker = class { constructor() { setTimeout(() => this.onerror?.(new Error("x")), 1); } postMessage() {} terminate() { this.t = true; } };
  const pe = B.filterByPattern(logs, "World");
  await w.settle(5);
  r = await pe;
  check("filterByPattern: worker error -> text search", same(r, [logs[0]]), show(r));
  // A stuck worker: null after 2 s, and it's terminated.
  let stuck;
  w.ctx.Worker = class { constructor() { stuck = this; } postMessage() {} terminate() { this.terminated = true; } };
  let state = "pending";
  const ps = B.filterByPattern(logs, "(a+)+$");
  ps.then((v) => { state = v; });
  await w.settle(1999);
  check("filterByPattern: stuck worker -> still waiting at 1.999 s", state === "pending");
  await w.settle(1);
  check("filterByPattern: stuck worker -> null at 2 s, worker terminated", state === null && stuck.terminated === true, show(state));
  // A late answer after the timeout changes nothing.
  stuck.onmessage?.({ data: [true, true, true] });
  check("filterByPattern: an answer after the timeout is ignored", state === null);
}

// ---------------------------------------------------------------- typingPause
{
  const M = vm.runInContext("Math", w.ctx);
  const orig = M.random;
  const seq = (...v) => { let i = 0; M.random = () => v[i++ % v.length]; };
  seq(0.5, 0.5);
  check("typingPause: natural, letter, mid randoms -> 95 * 1.0 = 95", B.typingPause("a", "natural") === 95);
  seq(0.5, 0.5);
  check("typingPause: unknown speed -> natural", B.typingPause("a", "warp") === 95 && (seq(0.5, 0.5), B.typingPause("a", undefined)) === 95);
  seq(0, 0.5);
  check("typingPause: fast, lowest -> 45 * 0.55 = 25", B.typingPause("a", "fast") === Math.round(45 * 0.55));
  seq(0.5, 1, 0.5);
  check("typingPause: after a space, extra up to 1.5x base", B.typingPause(" ", "natural") === Math.round(95 * 1.0 + 95 * 1.5));
  seq(0.5, 0.01, 1);
  check("typingPause: the rare long pause (random < 0.04) adds 2..6x base", B.typingPause("a", "relaxed") === Math.round(165 + 165 * 6));
  seq(0.5, 0.5, 0.5);
  check("typingPause: multi-character key names are not punctuation", B.typingPause("Enter", "natural") === 95);
  M.random = orig;
  const all = Array.from({ length: 2000 }, () => B.typingPause("a", "natural"));
  check("typingPause: real randoms stay within 52..(95*1.45+95*6)", all.every((p) => p >= 52 && p <= Math.round(95 * 1.45 + 95 * 6)) && Math.min(...all) < 70, `${Math.min(...all)}..${Math.max(...all)}`);
}

// ---------------------------------------------------------------- jsTimeoutSeconds
{
  const cases = [[undefined, 30], [null, 30], ["", 30], [0, 30], [-5, 30], ["abc", 30], [NaN, 30], [Infinity, 30], [0.2, 1], [1, 1], ["10", 10], [10.5, 10.5], [50, 50], [51, 50], [1e9, 50]];
  const wrong = cases.filter(([v, want]) => B.jsTimeoutSeconds(v) !== want).map(([v, want]) => [String(v), want, B.jsTimeoutSeconds(v)]);
  check("jsTimeoutSeconds: default 30 for nonsense, 1..50 otherwise", wrong.length === 0, show(wrong));
}

// ---------------------------------------------------------------- formatJavascriptOutcome
{
  const t = (o) => B.formatJavascriptOutcome(o);
  check("formatJavascriptOutcome: thrown -> error result", t({ thrown: "TypeError: x is undefined" }).isError === true && textOf(t({ thrown: "TypeError: x is undefined" })) === "Error: TypeError: x is undefined");
  check("formatJavascriptOutcome: thrown credentials hidden", !textOf(t({ thrown: "Error: session=abc; token=def; id=ghi" })).includes("def"), textOf(t({ thrown: "Error: session=abc; token=def; id=ghi" })));
  check("formatJavascriptOutcome: thrown '' still reported", textOf(t({ thrown: "" })) === "Error: ");
  check("formatJavascriptOutcome: nothing / undefined -> 'undefined'", textOf(t({})) === "undefined" && textOf(t({ ok: { undefined: true } })) === "undefined");
  check("formatJavascriptOutcome: a string as is, other values as JSON", textOf(t({ ok: { value: "hi" } })) === "hi" && textOf(t({ ok: { value: { a: [1, null] } } })) === '{"a":[1,null]}' && textOf(t({ ok: { value: null } })) === "null" && textOf(t({ ok: { value: 0 } })) === "0");
  check("formatJavascriptOutcome: secrets in values hidden", !textOf(t({ ok: { value: { password: "hunter2" } } })).includes("hunter2"));
  const big = textOf(t({ ok: { value: "y".repeat(50001) } }));
  check("formatJavascriptOutcome: over 50,000 characters cut with a note", big.startsWith("y".repeat(50000) + "\n… (cut at 50000 of 50001 characters)"), big.slice(49990, 50060));
  check("formatJavascriptOutcome: exactly 50,000 kept whole", textOf(t({ ok: { value: "y".repeat(50000) } })) === "y".repeat(50000));
  check("formatJavascriptOutcome: packed.cut adds the note", textOf(t({ ok: { value: [1], cut: true } })).endsWith("parts marked … were left out)"));
}

// ---------------------------------------------------------------- errorText / isCspError
{
  check("errorText: string, Error, object with message, other", B.errorText("plain") === "plain" && B.errorText(new Error("e1")) === "e1" && B.errorText({ message: "m" }) === "m" && B.errorText(42) === "42" && B.errorText(undefined) === "undefined" && B.errorText(null) === "null");
  check("isCspError: CSP words, case-insensitive", B.isCspError("Refused: Content Security Policy") && B.isCspError(new Error("csp blocked eval")) && B.isCspError("content security policy") && !B.isCspError("TypeError") && !B.isCspError(undefined));
}

done();
