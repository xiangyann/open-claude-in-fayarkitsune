// Tools that work inside the page, in a real Firefox: JavaScript (with a
// strict page too), dialogs, the console, waiting, pictures, files, GIFs.
import fs from "node:fs";
import path from "node:path";
import { check, done, same, show, eq, sleep } from "../lib/common.mjs";
import { html, startLive, until } from "../lib/live.mjs";

const asked = [];
const live = await startLive({
  caps: { elicitation: { form: {} } },
  onElicit: async (request) => { asked.push(request); return { action: "accept", content: { upload: true } }; },
  pages: {
    "/plain": html("Plain", `<p id="p">Plain</p><script>
        window.mine = { a: [1, 2], when: new Date(0) };
        // (Not at once: what's logged before the add-on's hooks are in can be missed.)
        setTimeout(() => { console.log("hello", { n: 1 }); console.warn("careful"); console.error("bad thing"); throw new Error("thrown later"); }, 500);
      </script>
      <button onclick="this.textContent = 'said ' + confirm('Delete it?')">Confirm</button>
      <button onclick="this.textContent = 'got ' + prompt('Your name?', 'nobody')">Prompt</button>
      <button onclick="alert('Watch out'); this.textContent = 'alerted'">Alert</button>
      <button onclick="const p = document.createElement('p'); setTimeout(() => { p.id = 'late'; p.textContent = 'Late'; document.body.append(p); }, 1500)">Start</button>`),
    "/strict": (url, req, res) => {
      res.writeHead(200, { "content-type": "text/html", "content-security-policy": "default-src 'none'" });
      res.end(html("Strict", `<p id="p">Strict page</p>`));
    },
    "/colors": html("Colors", `<div style="position:absolute;left:0;top:0;width:200px;height:200px;background:rgb(200,0,0)"></div><div style="position:absolute;left:200px;top:0;width:200px;height:200px;background:rgb(0,0,200)"></div><div style="position:absolute;top:1500px;left:0;width:200px;height:200px;background:rgb(0,160,0)"></div><div style="height:3000px"></div>`),
    "/files": html("Files", `<input type="file" id="one" aria-label="one file"><input type="file" id="many" multiple aria-label="many files" accept=".txt">
      <div id="drop" style="width:300px;height:120px;background:#eee">Drop here</div>
      <script>
        window.got = [];
        for (const i of document.querySelectorAll("input")) i.addEventListener("change", () => got.push(i.id + ":" + [...i.files].map((f) => f.name + "/" + f.type + "/" + f.size).join(",")));
        const drop = document.getElementById("drop");
        drop.addEventListener("dragover", (e) => e.preventDefault());
        drop.addEventListener("drop", async (e) => { e.preventDefault(); const f = e.dataTransfer.files[0]; const b = new Uint8Array(await f.arrayBuffer()); got.push("drop:" + f.name + "/" + f.type + "/" + String.fromCharCode(...b.slice(0, 6)).replace(/[^ -~]/g, "?")); });
      </script>`),
    // Only the lines on screen are in the page.
    "/virtual": html("Virtual", `<div id="box" style="height:20000px;position:relative"></div><script>
        const box = document.getElementById("box");
        const draw = () => { const first = Math.max(0, Math.floor((scrollY - 100) / 100)); box.replaceChildren(...Array.from({ length: Math.ceil(innerHeight / 100) + 3 }, (_, i) => first + i).filter((n) => n < 200).map((n) => { const p = document.createElement("p"); p.style.cssText = "position:absolute;margin:0;top:" + n * 100 + "px"; p.textContent = "Line number " + n; return p; })); };
        addEventListener("scroll", draw); draw();
      </script>`),
    "/busy": html("Busy", `<p id="state">loading</p><script>fetch("/slow").then((r) => r.text()).then(() => { document.getElementById("state").textContent = "ready"; });</script>`),
    "/slow": async () => { await sleep(1500); return "slow"; },
    "/two": html("Two", "<p>Two</p>"),
    // Its head comes at once, what's in it a second later.
    "/trickle": async (url, req, res) => {
      res.writeHead(200, { "content-type": "text/html" });
      res.write(`<!doctype html><html><head><title>Trickle</title><script>1;</script>${" ".repeat(4000)}`);
      await sleep(1200);
      res.end(`</head><body><p>Here at last</p><button>Go</button></body></html>`);
    },
    "/feed.xml": (url, req, res) => {
      res.writeHead(200, { "content-type": "application/xml" });
      res.end("<feed><entry>First entry</entry></feed>");
    },
    "/opens": html("Opens", `<a href="/trickle" target="_blank">Open it</a>`),
  },
});
const { browser } = live;
let t = await live.tab("/plain");
const js = (text, rest = {}) => live.call("javascript_tool", { action: "javascript_exec", tabId: t.id, text, ...rest });
const act = (action, rest = {}) => live.call("computer", { tabId: t.id, action, ...rest });
const page = (expression) => browser.eval(t.context, expression);
const press = async (name) => act("left_click", { ref: await live.ref(t.id, name) });

// ================================================================ JavaScript
// (With --mine, User Scripts is as you have it: allowed, or no test runs.)
for (const allowed of live.mine ? [true] : [false, true]) {
  if (allowed && !live.mine) {
    await live.ext("chrome.tabs.getCurrent().then((t) => chrome.tabs.update(t.id, { active: true })).then(() => 1)");
    await browser.clickOn(live.setup, "#user-scripts button");
    await until(() => live.ext(`chrome.permissions.contains({ permissions: ["userScripts"] })`));
  }
  const how = allowed ? "with User Scripts allowed" : "without User Scripts";
  await live.call("navigate", { tabId: t.id, url: `${live.origin}/plain` });
  t.context = await browser.tabAt("/plain");
  let r = await js("mine.a");
  check(`${how}: the page's own variables, as JSON`, /\[\s*1,\s*2\s*\]/.test(r.text) && !r.error, r.text);
  r = await js("const x = await new Promise((r) => setTimeout(() => r(20), 50)); x + 1");
  check(`${how}: await, and the last value comes back`, /\b21\b/.test(r.text) && !r.error, r.text);
  r = await js("null.x");
  check(`${how}: an error the script throws`, r.error && /TypeError/.test(r.text), r.text);
  r = await js("await new Promise(() => {})", { timeout: 1 });
  check(`${how}: one that never ends is given up on`, r.error && /didn't finish within 1s/.test(r.text) && r.ms < 6000, `${r.text} (${r.ms} ms)`);
  await live.call("navigate", { tabId: t.id, url: `${live.origin}/strict` });
  r = await js("document.getElementById('p').textContent");
  if (allowed) check("... and on a page whose CSP forbids eval", /Strict page/.test(r.text) && !r.error, r.text);
  else check("... not on a page whose CSP forbids eval: says what to allow", r.error && /User Scripts|setup page/i.test(r.text), r.text);
}

// ================================================================ the console, waiting, dialogs
await live.call("navigate", { tabId: t.id, url: `${live.origin}/plain` });
t.context = await browser.tabAt("/plain");
await sleep(700);
let r = await live.call("read_console_messages", { tabId: t.id });
check("the console: what was logged, and what was thrown", /\[log\] hello/.test(r.text) && /\[warn\w*\] careful/.test(r.text) && /\[error\] bad thing/.test(r.text) && /thrown later/.test(r.text), r.text);
r = await live.call("read_console_messages", { tabId: t.id, onlyErrors: true, clear: true });
check("... only errors, and cleared", !/hello|careful/.test(r.text) && /bad thing/.test(r.text) && !/bad thing/.test((await live.call("read_console_messages", { tabId: t.id })).text), r.text);

r = await press("Alert");
check("an alert is answered, and Claude is told", /alert "Watch out": answered/.test(r.text) && await page(`document.querySelectorAll("button")[2].textContent`) === "alerted", r.text);
r = await press("Confirm");
eq("a confirm is cancelled unless Claude said otherwise", await page(`document.querySelectorAll("button")[0].textContent`), "said false");
await live.call("handle_dialog", { tabId: t.id, accept: true, promptText: "Ann" });
await press("Prompt");
eq("handle_dialog: the next one is answered so", await page(`document.querySelectorAll("button")[1].textContent`), "got Ann");

await press("Start");
r = await live.call("wait_for", { tabId: t.id, text: "document.getElementById('late')?.textContent", timeout: 10, interval: 0.25 });
check("wait_for: until the page has it", /^After [12] s \(\d+ checks\):\n.*Late/s.test(r.text), r.text);
r = await live.call("wait_for", { tabId: t.id, text: "document.getElementById('never')?.textContent", timeout: 1, interval: 0.25 });
check("... or until the time is up", /^Timed out: after 1 s/.test(r.text) && !r.error, r.text);

// ================================================================ navigating
r = await live.call("navigate", { tabId: t.id, url: `${live.origin}/busy`, wait: "networkidle" });
check("networkidle: waits for what the page loads after itself", await browser.eval(await browser.tabAt("/busy"), `document.getElementById("state").textContent`) === "ready" && !r.error, r.text);
r = await live.call("read_network_requests", { tabId: t.id, urlPattern: "/slow" });
check("its request is listed, with how it went", /GET http[^ ]*\/slow → 200 \[text\/html/.test(r.text), r.text);
await live.call("navigate", { tabId: t.id, url: `${live.origin}/two` });
await live.call("navigate", { tabId: t.id, url: "back" });
check("back", (await live.tabs()).find((x) => x.id === t.id).url.endsWith("/busy"));
await live.call("navigate", { tabId: t.id, url: "forward" });
check("forward", (await live.tabs()).find((x) => x.id === t.id).url.endsWith("/two"));

// ---------- read as soon as it opens ----------
t = await live.tab("/opens");
for (const [tool, args, want] of [["get_page_text", {}, /Here at last/], ["read_page", { filter: "all" }, /button "Go"/], ["find", { query: "Go button" }, /\[ref_\w+\]/]]) {
  r = await press("Open it");
  const opened = Number(/tab (\d+) \(/.exec(r.text)?.[1]);
  r = await live.call(tool, { tabId: opened, ...args });
  check(`${tool} on a tab that has only begun to load: waits for the page`, !r.error && want.test(r.text), r.text);
  await live.call("tabs_close_mcp", { tabId: opened });
}
await live.call("navigate", { tabId: t.id, url: `${live.origin}/feed.xml` });
r = await live.call("get_page_text", { tabId: t.id });
check("a page that isn't HTML (a feed) has text too", !r.error && /First entry/.test(r.text), r.text);

// ================================================================ pictures
// The colour at a point of an image, as a part of its width and height.
const PIXEL = (src, x, y) => `new Promise((resolve, reject) => { const i = new Image(); i.onerror = () => reject(new Error("not an image")); i.onload = () => { const c = document.createElement("canvas"); c.width = i.width; c.height = i.height; const g = c.getContext("2d"); g.drawImage(i, 0, 0); resolve([...g.getImageData(Math.floor(${x} * i.width), Math.floor(${y} * i.height), 1, 1).data].slice(0, 3).concat(i.width, i.height)); }; i.src = "${src}"; })`;
let pictures = 0;
const pixel = (image, x, y) => {
  if (!live.mine) return live.ext(PIXEL(`data:${image.mimeType};base64,${image.data}`, x, y));
  // (In the page, which gets the picture from the test's site.)
  const at = `/picture${++pictures}`;
  live.pages[at] = (url, req, res) => { res.writeHead(200, { "content-type": image.mimeType }); res.end(Buffer.from(image.data, "base64")); };
  return page(PIXEL(at, x, y));
};
const near = (p, [a, b, c]) => Math.abs(p[0] - a) < 25 && Math.abs(p[1] - b) < 25 && Math.abs(p[2] - c) < 25;
t = await live.tab("/colors");
const [vw, vh] = await page("[innerWidth, innerHeight]");
// The colours there are in the page: an add-on for dark pages changes them.
const [red, blue, green] = await page(`[...document.querySelectorAll("body > div")].slice(0, 3).map((e) => getComputedStyle(e).backgroundColor.match(/\\d+/g).slice(0, 3).map(Number))`);
if (!live.mine) check("(the page has the colours it should)", same([red, blue, green], [[200, 0, 0], [0, 0, 200], [0, 160, 0]]));
r = await act("screenshot");
let p = await pixel(r.images[0], 100 / vw, 100 / vh);
let q = await pixel(r.images[0], 300 / vw, 100 / vh);
check("a screenshot shows the page as it is", near(p, red) && near(q, blue), show([p, q]));
r = await act("screenshot", { if_changed: true });
check("if_changed: no picture when nothing changed", !r.images.length && !r.error, r.text);
r = await act("zoom", { region: [150, 50, 250, 150] });
p = await pixel(r.images[0], 0.25, 0.5);
q = await pixel(r.images[0], 0.75, 0.5);
check("zoom: that region, larger", near(p, red) && near(q, blue) && p[3] > 100, show([p, q]));
await page("(scrollTo(0, 1400), 1)");
r = await act("zoom", { region: [0, 100, 200, 300] });
p = await pixel(r.images[0], 0.5, 0.5);
check("... on a scrolled page, where the page is now", near(p, green), show(p));

if (!live.mine) { // (your windows keep their size)
  r = await live.call("resize_window", { tabId: t.id, width: 900, height: 700 });
  const size = await live.ext(`chrome.tabs.get(${t.id}).then((t) => chrome.windows.get(t.windowId)).then((w) => [w.width, w.height])`);
  check("resize_window: Claude's window", /^Resized window to 900x700$/.test(r.text) && same(size, [900, 700]), `${r.text} ${show(size)}`);
}

// ================================================================ files
t = await live.tab("/files");
const file = path.join(live.home, "notes.txt");
fs.writeFileSync(file, "some notes");
const second = path.join(live.home, "more.txt");
fs.writeFileSync(second, "more");
if (!live.mine) { // (the yes to an upload is yours, not a test's)
  r = await live.call("file_upload", { tabId: t.id, ref: await live.ref(t.id, "many files"), paths: [file] });
  check("file_upload: the user is asked, then the input has the file", asked.length === 1 && same(await page("got.splice(0)"), ["many:notes.txt/text/plain/10"]), `${r.text} ${asked.length}`);
  r = await live.call("file_upload", { tabId: t.id, ref: await live.ref(t.id, "one file"), paths: [file, second] });
  check("two files into an input that takes one: refused, without asking", r.error && asked.length === 1 && !(await page("got.length")), r.text);
}
r = await act("screenshot");
const imageId = /screenshot_\d+/.exec(r.text)?.[0];
await live.call("upload_image", { tabId: t.id, imageId, ref: await live.ref(t.id, "one file"), filename: "shot.jpg" });
let got = await until(() => page("got.length && got.splice(0)"));
check("upload_image: a screenshot into a file input", /^one:shot\.jpg\/image\/jpeg\/\d{4,}$/.test(got?.[0]), show(got));
const dropAt = await page(`(() => { const r = document.getElementById("drop").getBoundingClientRect(); return [Math.round(r.x + 50), Math.round(r.y + 50)]; })()`);
r = await live.call("upload_image", { tabId: t.id, imageId, coordinate: dropAt, filename: "drop.jpg" });
got = await until(() => page("got.length && got.splice(0)"));
check("... or dropped on the page, which can read it", /^drop:drop\.jpg\/image\/jpeg\/\?\?\?\?/.test(got?.[0]), `${r.text} ${show(got)}`);

// ================================================================ a GIF, put on the page
await live.call("gif_creator", { action: "start_recording", tabId: t.id });
await act("screenshot");
await act("left_click", { coordinate: dropAt });
await act("scroll", { coordinate: dropAt, scroll_direction: "down", scroll_amount: 1 });
r = await live.call("gif_creator", { action: "stop_recording", tabId: t.id });
const frames = Number(/(\d+) frames?/.exec(r.text)?.[1]);
check("gif: a frame for each step", frames === 3, r.text);
r = await live.call("gif_creator", { action: "export", tabId: t.id, coordinate: dropAt, filename: "steps.gif" });
got = await until(() => page("got.length && got.splice(0)"), 10000);
check("... exported onto the page, as a real GIF", got?.[0] === "drop:steps.gif/image/gif/GIF89a", `${r.text} ${show(got)}`);

// ================================================================ a page that draws only what's on screen
t = await live.tab("/virtual");
await page("(scrollTo(0, 300), 1)");
r = await live.call("get_page_text", { tabId: t.id });
check("get_page_text: only what's drawn", /Line number 5\b/.test(r.text) && !/Line number 150\b/.test(r.text));
r = await live.call("get_page_text", { tabId: t.id, scroll: true });
const lines = [...r.text.matchAll(/Line number (\d+)/g)].map((m) => Number(m[1]));
check("... with scroll: every line, in order, once", same(lines, Array.from({ length: 200 }, (_, i) => i)), `${lines.length} lines, ${show(lines.slice(0, 5))}…${show(lines.slice(-3))}`);
eq("... and the page is back where it was", await page("scrollY"), 300);

await live.stop();
done();
process.exit();
