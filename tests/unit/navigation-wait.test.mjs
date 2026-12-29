// watchNavigation: the wait after a click or key for a page load it started.
import { check, show, done } from "../lib/common.mjs";
import { bg, between, context, run, fakeClock, makeEvent } from "../lib/extension.mjs";

const SECTION = between(bg, "// --- Page loads a click or a key starts ---", "// --- Tool handlers ---");

function world() {
  const clock = fakeClock();
  const onUpdated = makeEvent();
  const onRemoved = makeEvent();
  const ctx = context({ ...clock.globals(), chrome: { tabs: { onUpdated, onRemoved } } });
  run(ctx, SECTION, "nav.js");
  const C = { start: run(ctx, "NAV_START_MS"), load: run(ctx, "NAV_LOAD_MS") };
  // Starts settle(); its answer and when it came.
  const settle = (fn, request, opts) => {
    const out = { value: undefined, at: null };
    fn(request, opts).then((v) => { out.value = v; out.at = clock.now(); });
    return out;
  };
  const listening = () => onUpdated.listeners.size + onRemoved.listeners.size;
  return { ctx, clock, onUpdated, onRemoved, C, settle, listening, t0: clock.now() };
}
const req = (w, ms = 55000) => ({ deadline: w.clock.now() + ms });

{
  const w = world();
  check("constants: 300 ms to start, 5 s to load", w.C.start === 300 && w.C.load === 5000);
  const r = req(w);
  const fn = w.ctx.watchNavigation(5, r);
  check("listens on onUpdated and onRemoved", w.onUpdated.listeners.size === 1 && w.onRemoved.listeners.size === 1);
  const out = w.settle(fn, r);
  await w.clock.advance(299);
  check("nothing loads: still waiting at 299 ms", out.at === null);
  await w.clock.advance(1);
  check("nothing loads: '' after 300 ms", out.value === "" && out.at - w.t0 === 300, show(out));
  check("nothing loads: listeners and the expiry timer gone", w.listening() === 0 && w.clock.pending() === 0, `listeners ${w.listening()}, timers ${w.clock.pending()}`);
}
{
  const w = world();
  const r = req(w);
  const fn = w.ctx.watchNavigation(5, r);
  const out = w.settle(fn, r, { expect: false });
  await w.clock.flush();
  check("expect: false and nothing started: '' at once", out.value === "" && out.at === w.t0);
  check("expect: false: cleaned up", w.listening() === 0 && w.clock.pending() === 0);
}
{
  const w = world();
  const r = req(w);
  const fn = w.ctx.watchNavigation(5, r);
  w.onUpdated.emit(5, { status: "loading", url: "https://a.example/next" }, { url: "https://a.example/next" });
  w.onUpdated.emit(5, { status: "complete" }, { url: "https://a.example/final" });
  const out = w.settle(fn, r);
  await w.clock.flush();
  check("started and loaded before settle: answers at once with tab.url", out.value === ". A page loaded: https://a.example/final" && out.at === w.t0, show(out));
}
{
  const w = world();
  const r = req(w);
  const fn = w.ctx.watchNavigation(5, r);
  const out = w.settle(fn, r);
  await w.clock.advance(100);
  w.onUpdated.emit(5, { status: "loading" }, {});
  await w.clock.advance(900);
  check("started at 100 ms: wakes, then waits for the load", out.at === null);
  w.onUpdated.emit(5, { url: "https://b.example/" }, {});
  await w.clock.advance(500);
  w.onUpdated.emit(5, { status: "complete" }, { url: "" });
  await w.clock.flush();
  check("loaded at 1.5 s: answers then, with the url it saw (tab.url empty)", out.value === ". A page loaded: https://b.example/" && out.at - w.t0 === 1500, show(out));
  check("loaded: cleaned up", w.listening() === 0 && w.clock.pending() === 0);
}
{
  const w = world();
  const r = req(w);
  const fn = w.ctx.watchNavigation(5, r);
  w.onUpdated.emit(5, { status: "loading", url: "https://slow.example/" }, {});
  const out = w.settle(fn, r);
  await w.clock.advance(4999);
  check("still loading at 4.999 s: waiting", out.at === null);
  await w.clock.advance(1);
  check("still loading after 5 s: says so, with the url", out.value === ". A page is still loading: https://slow.example/" && out.at - w.t0 === 5000, show(out));
}
{
  const w = world();
  const r = req(w);
  const fn = w.ctx.watchNavigation(5, r);
  w.onUpdated.emit(5, { status: "loading" }, {});
  const out = w.settle(fn, r);
  await w.clock.advance(5000);
  check("still loading, no url known: no colon", out.value === ". A page is still loading", show(out.value));
}
{
  const w = world();
  const r = req(w, 3000); // 1 s left for the load, after the 2 s kept for the answer
  const fn = w.ctx.watchNavigation(5, r);
  w.onUpdated.emit(5, { status: "loading", url: "https://x.example/" }, {});
  const out = w.settle(fn, r);
  await w.clock.advance(1000);
  check("deadline bound: waits deadline - 2 s at most (1 s here)", out.at - w.t0 === 1000 && out.value.startsWith(". A page is still loading"), show(out));
}
{
  const w = world();
  const r = req(w, 1500);
  const fn = w.ctx.watchNavigation(5, r);
  w.onUpdated.emit(5, { status: "loading" }, {});
  const out = w.settle(fn, r);
  await w.clock.flush();
  check("deadline bound: under 2 s left: no wait for the load", out.at === w.t0 && out.value === ". A page is still loading", show(out));
}
{
  const w = world();
  const r = req(w);
  const fn = w.ctx.watchNavigation(5, r);
  // The settle gets its own (later) request's deadline.
  const later = { deadline: w.clock.now() + 2500 };
  w.onUpdated.emit(5, { status: "loading" }, {});
  const out = w.settle(fn, later);
  await w.clock.advance(600);
  check("settle uses the request it's given", out.at - w.t0 === 500, show(out));
}
{
  const w = world();
  const r = req(w);
  const fn = w.ctx.watchNavigation(5, r);
  const out = w.settle(fn, r);
  await w.clock.advance(50);
  w.onUpdated.emit(5, { status: "loading" }, {});
  await w.clock.advance(100);
  w.onRemoved.emit(5, {});
  await w.clock.flush();
  check("gone while loading: '' at once", out.value === "" && out.at - w.t0 === 150, show(out));
  check("gone: cleaned up", w.listening() === 0 && w.clock.pending() === 0);
}
{
  const w = world();
  const r = req(w);
  const fn = w.ctx.watchNavigation(5, r);
  const out = w.settle(fn, r);
  await w.clock.advance(20);
  w.onRemoved.emit(5, {});
  await w.clock.flush();
  check("gone before anything started: '' without waiting out the 300 ms", out.value === "" && out.at - w.t0 === 20, show(out));
}
{
  const w = world();
  const r = req(w);
  const fn = w.ctx.watchNavigation(5, r);
  w.onUpdated.emit(5, { status: "loading" }, {});
  w.onUpdated.emit(5, { status: "complete" }, { url: "https://done.example/" });
  w.onRemoved.emit(5, {});
  const out = w.settle(fn, r);
  await w.clock.flush();
  check("loaded, then the tab closed: ''", out.value === "", show(out));
}
{
  const w = world();
  const r = req(w);
  const fn = w.ctx.watchNavigation(5, r);
  w.onUpdated.emit(6, { status: "loading", url: "https://other.example/" }, {});
  w.onUpdated.emit(6, { status: "complete" }, { url: "https://other.example/" });
  w.onRemoved.emit(6, {});
  const out = w.settle(fn, r);
  await w.clock.advance(300);
  check("other tabs' events are ignored", out.value === "" && out.at - w.t0 === 300, show(out));
}
{
  const w = world();
  const r = req(w);
  const fn = w.ctx.watchNavigation(5, r);
  w.onUpdated.emit(5, { status: "complete" }, { url: "https://same.example/" });
  w.onUpdated.emit(5, { title: "New title" }, {});
  const out = w.settle(fn, r);
  await w.clock.advance(300);
  check("'complete' without 'loading' first isn't a load", out.value === "", show(out));
}
{
  const w = world();
  const r = req(w);
  const fn = w.ctx.watchNavigation(5, r);
  const out = w.settle(fn, r);
  await w.clock.advance(100);
  w.onUpdated.emit(5, { title: "x", favIconUrl: "y" }, {});
  await w.clock.advance(100);
  check("an update that isn't a load doesn't wake the wait", out.at === null);
  await w.clock.advance(100);
  check("... which ends at 300 ms", out.value === "" && out.at - w.t0 === 300);
}
{
  // Never asked (the handler returned early): it stops by itself.
  const w = world();
  const r = req(w, 4000);
  w.ctx.watchNavigation(5, r);
  await w.clock.advance(4999);
  check("never asked: still listening until the deadline + 1 s", w.listening() === 2);
  await w.clock.advance(1);
  check("never asked: stops at the deadline + 1 s", w.listening() === 0 && w.clock.pending() === 0);
}
{
  const w = world();
  const r = req(w, -5000); // past already
  w.ctx.watchNavigation(5, r);
  await w.clock.advance(1000);
  check("past deadline: stops after 1 s", w.listening() === 0);
}
{
  // Asked after it stopped by itself: no listeners, nothing to wake it: the
  // start wait runs out.
  const w = world();
  const r = req(w, 0);
  const fn = w.ctx.watchNavigation(5, r);
  await w.clock.advance(1000);
  w.onUpdated.emit(5, { status: "loading" }, {});
  const out = w.settle(fn, { deadline: w.clock.now() + 55000 });
  await w.clock.advance(300);
  check("asked after it stopped: events after that aren't seen", out.value === "", show(out));
}
{
  // Two watches on the same tab (overlapping calls) are independent.
  const w = world();
  const r = req(w);
  const a = w.ctx.watchNavigation(5, r);
  const b = w.ctx.watchNavigation(5, r);
  w.onUpdated.emit(5, { status: "loading", url: "https://z.example/" }, {});
  const outA = w.settle(a, r, { expect: false });
  await w.clock.advance(100);
  check("two watches: stopping one leaves the other", w.onUpdated.listeners.size === 2);
  w.onUpdated.emit(5, { status: "complete" }, { url: "https://z.example/" });
  const outB = w.settle(b, r);
  await w.clock.flush();
  check("two watches: both see the load", outA.value === ". A page loaded: https://z.example/" && outB.value === outA.value, show([outA, outB]));
  check("two watches: all cleaned up", w.listening() === 0 && w.clock.pending() === 0);
}
{
  // A redirect: loading, url changes, complete with the final url.
  const w = world();
  const r = req(w);
  const fn = w.ctx.watchNavigation(5, r);
  const out = w.settle(fn, r);
  w.onUpdated.emit(5, { status: "loading", url: "https://a.example/login" }, {});
  await w.clock.advance(10);
  w.onUpdated.emit(5, { url: "https://a.example/home" }, {});
  await w.clock.advance(10);
  w.onUpdated.emit(5, { status: "complete" }, { url: "https://a.example/home#top" });
  await w.clock.flush();
  check("redirect: the final tab url is reported", out.value === ". A page loaded: https://a.example/home#top", show(out));
}

done();
