// content.js without a real DOM: the message listener's deadline check,
// timeFor/goOn, wordAt, collectText/getPageText on fake nodes, and refs'
// frame prefix as the background reads it (refFrame).
import { check, same, show, done } from "../lib/common.mjs";
import { bg, content, take, context, run } from "../lib/extension.mjs";

const HOOK = `
globalThis.__t = {
  wordAt, isWordCharacter, timeFor, goOn, InputStopped, failure, collectText, getPageText,
  getOrAssignRef, resolveRef, refPrefix,
  releasedAt: () => releasedAt, MARGIN: CONTENT_DEADLINE_MARGIN_MS, TEXT_LIMIT,
};
})();
`;
const SOURCE = content.replace(/\}\)\(\);\s*$/, HOOK);
if (SOURCE === content) throw new Error("content.js no longer ends with })();");

// Fake DOM nodes.
const txt = (data) => ({ nodeType: 3, data });
function el(tag, children = [], extra = {}) {
  const node = {
    nodeType: 1, localName: tag, tagName: tag.toUpperCase(), childNodes: children, ...extra,
    contains(other) { return other === node || node.childNodes.some((c) => c.nodeType === 1 && c.contains(other)); },
  };
  return node;
}

function world({ frameId = 0, random = null, selectors = {}, body = el("body"), title = "T" } = {}) {
  const listeners = [];
  const ctx = context({
    WeakRef,
    MutationObserver: class { observe() {} },
    location: { href: "https://example.com/page" },
    chrome: {
      runtime: {
        getFrameId: () => frameId,
        onMessage: { addListener: (fn) => listeners.push(fn) },
        sendMessage: async () => {},
      },
    },
  });
  ctx.window = ctx;
  ctx.addEventListener = () => {};
  ctx.document = { title, body, querySelectorAll: (sel) => selectors[sel] || [] };
  if (random !== null) run(ctx, `Math.random = () => ${random};`);
  run(ctx, SOURCE, "content.js");
  const t = ctx.__t;
  const send = (msg) => {
    const answers = [];
    const ret = listeners[0](msg, {}, (r) => answers.push(r));
    return { ret, answers };
  };
  return { ctx, t, send, listeners };
}

// ---------------------------------------------------------------- message listener
{
  const w = world();
  check("loads with a fake page: one message listener", w.listeners.length === 1 && w.t.MARGIN === 1000);
  const late = w.send({ type: "released", deadline: Date.now() + 999 });
  check("a message arriving within 1 s of its deadline is refused as expired, not acted on", same(late.answers, [{ error: "expired" }]) && late.ret === undefined && w.t.releasedAt() === 0, show(late));
  const past = w.send({ type: "findElements", query: "x", deadline: Date.now() - 5000 });
  check("a message past its deadline: expired", same(past.answers, [{ error: "expired" }]));
  const ok = w.send({ type: "released", deadline: Date.now() + 5000 });
  check("'released' in time: noted, answered", same(ok.answers, [{}]) && w.t.releasedAt() > 0);
  const none = w.send({ type: "released" });
  check("no deadline: not expired", same(none.answers, [{}]));
  const unknown = w.send({ type: "noSuchMessage", deadline: Date.now() + 5000 });
  check("unknown message: not answered, returns false", unknown.ret === false && unknown.answers.length === 0);
}

// ---------------------------------------------------------------- timeFor / goOn / failure
{
  const { t } = world();
  const now = Date.now();
  const left = t.timeFor({ deadline: now + 10000 });
  check("timeFor: deadline less the 1 s margin", left <= 9000 && left > 8900, String(left));
  check("timeFor: no deadline: unlimited", t.timeFor({}) === Infinity && t.timeFor(undefined) === Infinity && t.timeFor({ deadline: "soon" }) === Infinity);
  const err = (fn) => { try { fn(); return null; } catch (e) { return e; } };
  check("goOn: plenty of time: goes on", err(() => t.goOn({ deadline: Date.now() + 10000 }, Date.now(), 500)) === null);
  const exp = err(() => t.goOn({ deadline: Date.now() + 1200 }, Date.now(), 500));
  check("goOn: not enough time for what's next: 'expired'", exp?.message === "expired" && exp.released === false);
  const since = Date.now() - 50;
  const w2 = world();
  w2.send({ type: "released" });
  const rel = err(() => w2.t.goOn({}, since));
  check("goOn: released since the action began: 'released'", rel?.message === "released" && rel.released === true);
  check("goOn: released before the action began: goes on", err(() => w2.t.goOn({}, Date.now() + 1)) === null);
  check("failure: stopped input -> its word", same(t.failure(new t.InputStopped(true)), { error: "released" }) && same(t.failure(new t.InputStopped()), { error: "expired" }));
  check("failure: other errors named, thrown values too", t.failure(new TypeError("x is null")).error === "TypeError: x is null" && t.failure("boom").error === "Error: boom", show([t.failure(new TypeError("x is null")), t.failure("boom")]));
}

// ---------------------------------------------------------------- wordAt
{
  const { t } = world();
  const W = (s, i) => [...t.wordAt(s, i)];
  check("wordAt: inside a word", same(W("hello world", 2), [0, 5]) && same(W("hello world", 8), [6, 11]));
  check("wordAt: just after a word takes that word", same(W("hello world", 5), [0, 5]) && same(W("hello world", 11), [6, 11]) && same(W("hello world", 99), [6, 11]));
  check("wordAt: at the start of a word", same(W("hello world", 6), [6, 11]) && same(W("hello", 0), [0, 5]));
  check("wordAt: between non-word characters: empty at that point", same(W("a, b", 2), [2, 2]) && same(W("", 0), [0, 0]));
  check("wordAt: letters of any script, digits, underscore", same(W("héllo wörld", 8), [6, 11]) && same(W("日本語 テキスト", 1), [0, 3]) && same(W("foo_bar1 x", 3), [0, 8]));
}

// ---------------------------------------------------------------- collectText / getPageText
{
  const { t } = world();
  const parts = [];
  const shadowHost = el("div", [txt("light")], { shadowRoot: { childNodes: [txt("shadow")] } });
  const slotFilled = el("slot", [txt("fallback")], { assignedNodes: () => [txt("assigned")] });
  const slotEmpty = el("slot", [txt("fallback")], { assignedNodes: () => [] });
  const tree = el("section", [txt("A"), el("script", [txt("evil()")]), el("span", [txt("B")]), el("style", [txt("x{}")]), shadowHost, slotFilled, slotEmpty, el("svg", [txt("icon")])]);
  t.collectText(tree, parts, "|");
  const s = parts.join("");
  check("collectText: script/style/svg skipped", !s.includes("evil") && !s.includes("x{}") && !s.includes("icon"), s);
  check("collectText: blocks kept apart, inline run together", s.startsWith("|AB|") && s.endsWith("|"), s);
  check("collectText: a shadow root is read instead of the light children", s.includes("shadow") && !s.includes("light"), s);
  check("collectText: a slot shows what's assigned, else its fallback", s.includes("assigned") && s.includes("fallback") && s.indexOf("fallback") > s.indexOf("assigned"), s);
}
{
  const article = el("article", [txt("  Post   text "), el("p", [txt("more")])]);
  const comment = el("article", [txt("comment")]);
  article.childNodes.push(comment);
  const w = world({ selectors: { article: [article, comment] } });
  const out = JSON.parse(w.t.getPageText());
  check("getPageText: articles inside the first: the first is the content", out.sourceTag === "article" && out.text === "Post text more comment" && out.title === "T" && out.url === "https://example.com/page", show(out));
}
{
  const a1 = el("article", [txt("one")]);
  const a2 = el("article", [txt("two")]);
  const main = el("main", [a1, a2]);
  const w = world({ selectors: { article: [a1, a2], main: [main] } });
  const out = JSON.parse(w.t.getPageText());
  check("getPageText: a feed of articles side by side: the next selector (main)", out.sourceTag === "main" && out.text === "one two", show(out));
}
{
  const body = el("body", [el("div", [txt("x".repeat(150000))])]);
  const w = world({ body });
  const out = JSON.parse(w.t.getPageText());
  check("getPageText: nothing matches: body; text cut at 100000, full length kept", out.sourceTag === "body" && out.text.length === 100000 && out.fullLength === 150000);
}

// ---------------------------------------------------------------- refs and refFrame
{
  const ctx = context();
  run(ctx, take(bg, "function refFrame(ref) {"));
  const top = world();
  const frame = world({ frameId: 3 });
  const rTop = top.t.getOrAssignRef({});
  const rFrame = frame.t.getOrAssignRef({});
  check("refs: a frame's ref names its frame, the page's doesn't", ctx.refFrame(rFrame) === 3 && ctx.refFrame(rTop) === 0, `${rTop} ${rFrame}`);
  const node = {};
  check("refs: the same element keeps its ref, and resolves", top.t.getOrAssignRef(node) === top.t.getOrAssignRef(node) && top.t.resolveRef(top.t.getOrAssignRef(node)) === node);

  // The page's random part can itself look like "f<digits>".
  const r = parseInt("f123", 36) / 36 ** 4 + 1e-9;
  const unlucky = world({ random: r });
  const ref = unlucky.t.getOrAssignRef({});
  check("refs: a top-page ref is never taken for a frame's (random part 'f123')", ctx.refFrame(ref) === 0, `${ref} -> refFrame ${ctx.refFrame(ref)}`);
  let misrouted = 0;
  const N = 200000;
  for (let i = 0; i < N; i++) if (ctx.refFrame(`ref_${Math.random().toString(36).slice(2, 6)}_1`) !== 0) misrouted++;
  console.log(`      (top-page prefixes taken for a frame: ${misrouted} of ${N}, ~${((misrouted / N) * 100).toFixed(3)}% of page loads)`);
}

done();
