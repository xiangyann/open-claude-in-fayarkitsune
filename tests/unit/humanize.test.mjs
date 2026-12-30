// Humanized input: content.js's travelTo (the mouse's way to a point),
// humanPause, timeFor/goOn, and background.js's typingPause rhythm.
import { check, done } from "../lib/common.mjs";
import { content, bg, context, run, between, take, stmt } from "../lib/extension.mjs";

// ------------------------------------------------------------ travelTo world
// A clock that sleep() moves: `tick` is how long sleep(16) really takes (16 in
// a tab in front, ~1000 in a background tab, whose timers Firefox slows).
function mouseWorld({ tick = null, random = Math.random } = {}) {
  let now = 1_000_000;
  const points = [];
  const moves = [];
  const sleeps = [];
  const w = {
    points, moves, sleeps,
    get now() { return now; },
    onPoint: null,
  };
  const ctx = context({
    Date: { now: () => now },
    performance: { now: () => now },
    Math: Object.assign(Object.create(Math), { random }),
    sleep: async (ms) => {
      sleeps.push(ms);
      now += tick === null ? ms : Math.max(ms, tick);
      await null;
    },
    CONTENT_DEADLINE_MARGIN_MS: 1000,
    document: { documentElement: { tag: "html" } },
    elementAtPoint: (x, y) => ({ tag: "el", x, y }),
    mouseInit: (x, y, modifiers, extra) => ({ clientX: x, clientY: y, modifiers, ...extra }),
    moveMouseTo: (el, init) => moves.push(init),
    pointAt: (x, y) => {
      points.push([x, y, now]);
      w.onPoint?.(points.length);
    },
  });
  run(ctx, between(content, "  let mouseAt = null;", "  // --- Files (upload_image"), "humanize.js");
  run(ctx, "globalThis.__h = { travelTo, humanPause, timeFor, goOn, InputStopped, failure, HUMAN_PACE, setMouse: (p) => (mouseAt = p), getMouse: () => mouseAt, release: (t) => (releasedAt = t) };");
  w.h = ctx.__h;
  return w;
}

const expected = (distance, pace) => Math.min(900, 120 + 110 * Math.log2(1 + distance / 20)) * pace;
const near = (a, b, tol) => Math.abs(a - b) <= tol;

// 1. Ends exactly at the point; starts from where the mouse was.
{
  const w = mouseWorld();
  w.h.setMouse({ x: 100, y: 100 });
  const t0 = w.now;
  await w.h.travelTo(500, 400, 0, "natural");
  const last = w.points.at(-1);
  check("travelTo: the last point is the target, exactly", last[0] === 500 && last[1] === 400, JSON.stringify(last));
  const first = w.points[0];
  check("travelTo: the first point is close to where the mouse was", Math.hypot(first[0] - 100, first[1] - 100) < 40, JSON.stringify(first));
  check("travelTo: the mouse is then at the target", w.h.getMouse().x === 500 && w.h.getMouse().y === 400);
  check("travelTo: a mousemove for every point, at that point", w.moves.length === w.points.length && w.moves.every((m, i) => m.clientX === w.points[i][0] && m.clientY === w.points[i][1]));
  check("travelTo: moves carry no buttons by default", w.moves.every((m) => m.buttons === 0));
  const d = Math.hypot(400, 300);
  const took = w.now - t0;
  check(`travelTo: 500 px at natural pace takes the Fitts time (${Math.round(expected(d, 1))} ms)`, took >= expected(d, 1) && took <= expected(d, 1) + 16, `${took} ms`);
  check("travelTo: ~60 points a second", near(w.points.length, Math.ceil(expected(d, 1) / 16), 2), `${w.points.length} points`);
}

// 2. Path shape: a curve on one side of the line, always moving forward,
// slow at both ends (ease in, ease out).
{
  let worst = 0;
  let sidesMixed = 0;
  let backwards = 0;
  let easeBad = 0;
  let maxBend = 0;
  for (let run_ = 0; run_ < 200; run_++) {
    const w = mouseWorld();
    const from = { x: 50 + Math.random() * 300, y: 50 + Math.random() * 300 };
    const to = { x: 400 + Math.random() * 600, y: Math.random() * 700 };
    w.h.setMouse(from);
    await w.h.travelTo(to.x, to.y, 0, "natural");
    const dx = to.x - from.x;
    const dy = to.y - from.y;
    const d = Math.hypot(dx, dy);
    const along = w.points.map(([x, y]) => ((x - from.x) * dx + (y - from.y) * dy) / d);
    const off = w.points.map(([x, y]) => ((x - from.x) * -dy + (y - from.y) * dx) / d);
    if (along.some((a, i) => i && a < along[i - 1] - 1e-9)) backwards++;
    const signs = new Set(off.filter((o) => Math.abs(o) > 1e-6).map(Math.sign));
    if (signs.size > 1) sidesMixed++;
    const bend = Math.max(...off.map(Math.abs));
    maxBend = Math.max(maxBend, bend / Math.min(d, 400));
    worst = Math.max(worst, bend);
    // Steps near the ends shorter than in the middle.
    const steps = w.points.slice(1).map((p, i) => Math.hypot(p[0] - w.points[i][0], p[1] - w.points[i][1]));
    const mid = steps[Math.floor(steps.length / 2)];
    if (!(steps[0] < mid && steps.at(-1) < mid)) easeBad++;
  }
  check("path: never goes back along the line (200 random moves)", backwards === 0, `${backwards} went back`);
  check("path: bends to one side only", sidesMixed === 0, `${sidesMixed} crossed the line`);
  check("path: bends at most ~1/4 of the distance (capped at 400 px)", maxBend <= 0.25 * 0.75 + 0.01, maxBend.toFixed(3));
  check("path: eases in and out (short steps at the ends)", easeBad === 0, `${easeBad} didn't`);
}

// 3. Pace: fast < natural < relaxed, by HUMAN_PACE; longer ways take longer.
{
  const took = {};
  for (const speed of ["fast", "natural", "relaxed", "warp"]) {
    const w = mouseWorld();
    w.h.setMouse({ x: 0, y: 0 });
    const t0 = w.now;
    await w.h.travelTo(300, 0, 0, speed);
    took[speed] = w.now - t0;
  }
  const pace = { fast: 0.6, natural: 1, relaxed: 1.6, warp: 1 };
  check("pace: each speed takes its Fitts time × pace", Object.entries(took).every(([s, t]) => t >= expected(300, pace[s]) && t <= expected(300, pace[s]) + 16), JSON.stringify(took));
  check("pace: fast < natural < relaxed", took.fast < took.natural && took.natural < took.relaxed);
  check("pace: an unknown speed moves at natural pace", took.warp === took.natural);
  const times = [];
  for (const dist of [20, 100, 400, 1600, 6400]) {
    const w = mouseWorld();
    w.h.setMouse({ x: 0, y: 0 });
    const t0 = w.now;
    await w.h.travelTo(dist, 0, 0, "natural");
    times.push(w.now - t0);
  }
  check("Fitts: farther takes longer", times.every((t, i) => !i || t >= times[i - 1]), JSON.stringify(times));
  check("Fitts: never more than 900 ms at natural pace (+1 tick)", times.at(-1) <= 916, String(times.at(-1)));
}

// 4. A short way: no movement at all.
{
  const w = mouseWorld();
  w.h.setMouse({ x: 10, y: 10 });
  await w.h.travelTo(12, 11, 0, "natural");
  check("under 3 px: no points, no time", w.points.length === 0 && w.sleeps.length === 0);
  check("under 3 px: the mouse is still taken to be at the target", w.h.getMouse().x === 12 && w.h.getMouse().y === 11);
}

// 5. No known position: starts within ±300/±200 of the target.
{
  let outside = 0;
  for (let i = 0; i < 100; i++) {
    const w = mouseWorld();
    await w.h.travelTo(600, 400, 0, "fast");
    const [x, y] = w.points[0] || [600, 400];
    if (Math.abs(x - 600) > 300 || Math.abs(y - 400) > 200) outside++;
  }
  check("unknown start: comes from within ±300 × ±200 px", outside === 0, `${outside} outside`);
}

// 6. `within`: the way there takes no longer than the time left.
{
  const w = mouseWorld();
  w.h.setMouse({ x: 0, y: 0 });
  const t0 = w.now;
  await w.h.travelTo(1200, 0, 0, "relaxed", 0, 200);
  const took = w.now - t0;
  check("within 200 ms: done in 200 ms (+1 tick), still ends at the target", took <= 216 && w.points.at(-1)[0] === 1200, `${took} ms`);
  const w2 = mouseWorld();
  w2.h.setMouse({ x: 0, y: 0 });
  await w2.h.travelTo(800, 0, 0, "natural", 0, -50);
  check("within ≤ 0: one jump to the target", w2.points.length === 1 && w2.points[0][0] === 800, JSON.stringify(w2.points));
}

// 7. buttons (a drag): carried on every move.
{
  const w = mouseWorld();
  w.h.setMouse({ x: 0, y: 0 });
  await w.h.travelTo(300, 300, 2, "fast", 1);
  check("drag: buttons and modifiers on every move", w.moves.every((m) => m.buttons === 1 && m.modifiers === 2));
}

// 8. A background tab: timers slowed to once a second. Fewer points, the
// same time, the same end.
{
  const w = mouseWorld({ tick: 1000 });
  w.h.setMouse({ x: 0, y: 0 });
  const t0 = w.now;
  await w.h.travelTo(800, 600, 0, "natural");
  const d = 1000;
  const took = w.now - t0;
  check("background tab: one point per slowed tick", w.points.length === Math.ceil(expected(d, 1) / 1000), `${w.points.length} points`);
  check("background tab: takes about as long (not 60× longer)", took >= expected(d, 1) && took < expected(d, 1) + 1000, `${took} ms`);
  check("background tab: still ends exactly at the target", w.points.at(-1)[0] === 800 && w.points.at(-1)[1] === 600);
}

// 9. Released mid-way (the user took the tab back): stops at once.
{
  const w = mouseWorld();
  w.h.setMouse({ x: 0, y: 0 });
  const since = w.now;
  w.onPoint = (n) => n === 5 && w.h.release(w.now);
  let err = null;
  try {
    await w.h.travelTo(900, 0, 0, "relaxed", 0, Infinity, since);
  } catch (e) {
    err = e;
  }
  check("released: travelTo throws InputStopped(released)", err instanceof w.h.InputStopped && err.released === true && err.message === "released", String(err));
  check("released: no point after the release", w.points.length === 5, `${w.points.length} points`);
  check("released: reported as { error: 'released' }", w.h.failure(err).error === "released");
  // Released before this action began: not this action's business.
  const w2 = mouseWorld();
  w2.h.release(w2.now - 10);
  await w2.h.travelTo(300, 0, 0, "fast", 0, Infinity, w2.now);
  check("released earlier than the action: it goes on", w2.points.at(-1)?.[0] === 300);
}

// 10. humanPause: within low..high × pace.
{
  const w = mouseWorld();
  for (let i = 0; i < 300; i++) await w.h.humanPause("relaxed", 40, 120);
  const ok = w.sleeps.every((ms) => ms >= 40 * 1.6 && ms <= 120 * 1.6);
  check("humanPause: relaxed waits 64..192 ms", ok, `${Math.min(...w.sleeps)}..${Math.max(...w.sleeps)}`);
  const w2 = mouseWorld({ random: () => 0 });
  await w2.h.humanPause("fast", 40, 120);
  check("humanPause: fast, lowest random -> 24 ms", w2.sleeps[0] === 24, String(w2.sleeps[0]));
}

// 11. timeFor/goOn: the deadline less the margin.
{
  const w = mouseWorld();
  check("timeFor: no deadline -> Infinity", w.h.timeFor({}) === Infinity);
  check("timeFor: deadline - margin - now", w.h.timeFor({ deadline: w.now + 5000 }) === 4000);
  let e1 = null;
  try { w.h.goOn({ deadline: w.now + 1500 }, w.now, 600); } catch (e) { e1 = e; }
  check("goOn: not enough time left -> InputStopped (expired)", e1 instanceof w.h.InputStopped && !e1.released && e1.message === "expired");
  let e2 = null;
  try { w.h.goOn({ deadline: w.now + 1500 }, w.now, 400); } catch (e) { e2 = e; }
  check("goOn: enough time -> goes on", e2 === null);
  w.h.release(w.now);
  let e3 = null;
  try { w.h.goOn({}, w.now, 0); } catch (e) { e3 = e; }
  check("goOn: released since the action began -> released, before the time check", e3?.released === true);
}

// ------------------------------------------------------------ typing rhythm
{
  const ctx = context({ Math });
  run(ctx, stmt(bg, "const TYPING_PACE") + take(bg, "function typingPause") + "\nglobalThis.__tp = typingPause;");
  const tp = ctx.__tp;
  const mean = (a) => a.reduce((s, v) => s + v, 0) / a.length;
  const sample = (ch, speed, n = 6000) => Array.from({ length: n }, () => tp(ch, speed));
  const letters = sample("a", "natural");
  const spaces = sample(" ", "natural");
  const dots = sample(".", "natural");
  check("rhythm: a letter's mean pause ~ base (95) plus rare long pauses (~110)", near(mean(letters), 95 + 0.04 * 95 * 4, 8), mean(letters).toFixed(1));
  check("rhythm: after a space or a full stop, longer on average", mean(spaces) > mean(letters) + 50 && mean(dots) > mean(letters) + 50, `${mean(letters).toFixed(0)} / ${mean(spaces).toFixed(0)} / ${mean(dots).toFixed(0)}`);
  const long = letters.filter((p) => p > 95 * 1.45).length / letters.length;
  check("rhythm: ~4% of pauses are long ones (a hesitation)", long > 0.025 && long < 0.055, `${(long * 100).toFixed(1)}%`);
  const sd = Math.sqrt(mean(letters.map((p) => (p - mean(letters)) ** 2)));
  check("rhythm: not a fixed beat (spread > 20 ms)", sd > 20, sd.toFixed(1));
  const byPace = ["fast", "natural", "relaxed"].map((s) => mean(sample("a", s)));
  check("rhythm: fast < natural < relaxed", byPace[0] < byPace[1] && byPace[1] < byPace[2], byPace.map((v) => v.toFixed(0)).join(" < "));
  check("rhythm: whole milliseconds", letters.every(Number.isInteger));
  check("rhythm: a newline counts as a space", mean(sample("\n", "natural", 3000)) > mean(letters) + 50);
  check("rhythm: a letter that isn't ASCII is a letter", near(mean(sample("é", "natural", 3000)), mean(letters), 10));
}

// ------------------------------------------------------------ the background's typing loop
// computer type with humanize: a typingPause after each character; without,
// 10 ms. Read from the source: where the sleep happens and what it takes.
{
  const typeLoop = bg.slice(bg.indexOf("await sleep(humanize ? typingPause(char, humanize) : 10);") - 2500, bg.indexOf("await sleep(humanize ? typingPause(char, humanize) : 10);") + 100);
  check("type: pauses typingPause(char) with humanize, 10 ms without", typeLoop.includes("for (") || typeLoop.includes("for ("));
  check("key: pauses typingPause(key) between repeated keys with humanize, 30 ms without", bg.includes("await sleep(humanize ? typingPause(keyStr, humanize) : 30);"));
  check("mouse messages carry the speed (humanize_speed) when humanize is on", /const humanize = settings\.humanize \? settings\.humanize_speed : null;/.test(bg));
}

done();
