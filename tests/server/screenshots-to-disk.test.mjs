// save_to_disk for computer screenshot / zoom.
import fs from "node:fs";
import path from "node:path";
import { check, done, sleep } from "../lib/common.mjs";
import { makeHome, startServer, fakeExt, text, failed, bodyOf, allText, cfgDir, testPort } from "../lib/server.mjs";

const port = testPort(0);
const home = makeHome(port);
const dir = path.join(cfgDir(home), "screenshots");
const S = await startServer(home);
const JPG = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.from("fake-jpeg-bytes-1234567890"), Buffer.from([0xff, 0xd9])]);
const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47]), Buffer.from("fake-png")]);
const imgItem = (buf, mime) => ({ type: "image", data: buf.toString("base64"), mimeType: mime });
let next = null; // what the extension answers
const ext = await fakeExt(port, (m, e) => { if (next === "error") return e.fail(m.id, "no tab"); e.answer(m.id, next || text("plain")); });
const files = () => (fs.existsSync(dir) ? fs.readdirSync(dir).sort() : []);
const shot = (extra = {}) => S.call("computer", { action: "screenshot", tabId: 1, save_to_disk: true, ...extra });
const savedPath = (r) => /Saved to (.+)$/m.exec(r?.result?.content?.at(-1)?.text || "")?.[1];

// no save_to_disk -> nothing written, dir not created
next = { content: [{ type: "text", text: "Successfully captured screenshot (10x10, jpeg) - ID: screenshot_1" }, imgItem(JPG, "image/jpeg")] };
let r = await S.call("computer", { action: "screenshot", tabId: 1 });
check("without save_to_disk nothing is written and the screenshots dir isn't created", !fs.existsSync(dir) && r.result.content.length === 2);
r = await S.call("computer", { action: "screenshot", tabId: 1, save_to_disk: false });
check("save_to_disk:false behaves the same", !fs.existsSync(dir));
// with save_to_disk
r = await shot();
let f = files();
check("screenshot+save_to_disk: one .jpg named screenshot_1_<8 hex>.jpg", f.length === 1 && /^screenshot_1_[0-9a-f]{8}\.jpg$/.test(f[0]), JSON.stringify(f));
check("the file holds exactly the image bytes", f.length && fs.readFileSync(path.join(dir, f[0])).equals(JPG));
check("result keeps the original text and image, plus a 'Saved to <path>' note last", r.result.content.length === 3 && r.result.content[0].text.includes("ID: screenshot_1") && r.result.content[1].type === "image" && r.result.content[1].data === JPG.toString("base64") && r.result.content[2].type === "text" && savedPath(r) === path.join(dir, f[0]), JSON.stringify(r.result.content.map((c) => c.type)) + savedPath(r));
check("result isn't marked as an error", !r.result.isError);
if (process.platform !== "win32") {
  check("dir mode 0700, file mode 0600", (fs.statSync(dir).mode & 0o777) === 0o700 && (fs.statSync(path.join(dir, f[0])).mode & 0o777) === 0o600);
} else console.log("SKIP  file modes (Windows)");
// same id twice, same ms -> two files
const [a, b] = await Promise.all([shot(), shot()]);
f = files();
check("two shots with the same screenshot ID land in separate files", f.length === 3 && new Set(f).size === 3 && savedPath(a) !== savedPath(b), JSON.stringify(f));
// png
next = { content: [{ type: "text", text: "ID: screenshot_22" }, imgItem(PNG, "image/png")] };
r = await shot();
check("image/png is saved as .png with its bytes", /screenshot_22_[0-9a-f]{8}\.png$/.test(savedPath(r) || "") && fs.readFileSync(savedPath(r)).equals(PNG), savedPath(r));
// zoom: no id
next = { content: [{ type: "text", text: "Zoomed region" }, imgItem(JPG, "image/jpeg")] };
r = await S.call("computer", { action: "zoom", tabId: 1, region: [0, 0, 5, 5], save_to_disk: true });
check("zoom + save_to_disk: file zoom_<ms>_<hex>.jpg", /zoom_\d{13}_[0-9a-f]{8}\.jpg$/.test(savedPath(r) || ""), allText(r));
// zoom with an ID in text keeps it? (screenshot_N in a zoom result)
// other actions never save
for (const act of [{ action: "left_click", coordinate: [1, 2] }, { action: "type", text: "x" }, { action: "scroll", scroll_direction: "down", coordinate: [1, 1] }]) {
  const n = files().length;
  r = await S.call("computer", { tabId: 1, save_to_disk: true, ...act });
  check(`save_to_disk with action ${act.action} writes nothing`, files().length === n && r.result.content.length === 2, JSON.stringify(r.result.content.length));
}
// several images in one result
next = { content: [{ type: "text", text: "ID: screenshot_5" }, imgItem(JPG, "image/jpeg"), imgItem(PNG, "image/png")] };
r = await shot();
const names = (savedPath(r) || "").split(", ").map((p) => path.basename(p));
check("two images in one result -> two files, second with _1 suffix", names.length === 2 && /^screenshot_5_[0-9a-f]{8}\.jpg$/.test(names[0]) && /^screenshot_5_[0-9a-f]{8}_1\.png$/.test(names[1]), names.join());
// other mime types
next = { content: [{ type: "text", text: "ID: screenshot_6" }, imgItem(JPG, "image/webp")] };
r = await shot();
console.log("INFO  image/webp saved as:", path.extname(savedPath(r) || ""));
next = { content: [{ type: "text", text: "ID: screenshot_7" }, { type: "image", data: JPG.toString("base64") }] };
r = await shot();
console.log("INFO  image without mimeType ->", JSON.stringify(allText(r)).slice(0, 120));
check("image without mimeType: server survives and answers", !!r && !S.exited);
// extension error -> nothing saved, plain error
next = "error";
let n = files().length;
r = await shot();
check("extension error: error result, nothing saved", failed(r) && files().length === n && !/Saved to/.test(allText(r)), allText(r));
// text-only (e.g. 'if_changed' unchanged) result
next = text("Tab unchanged since screenshot_3");
r = await shot({ if_changed: true });
check("text-only screenshot result: no file, no 'Saved'/'Not saved' note", files().length === n && r.result.content.length === 1, JSON.stringify(r.result.content));
// ID spoofing / path traversal through the text
for (const t of ["ID: screenshot_1/../../evil", "ID: screenshot_99999999999999999999999 ../x", "ID: ../../../../evil"]) {
  next = { content: [{ type: "text", text: t }, imgItem(JPG, "image/jpeg")] };
  r = await shot();
  const p = savedPath(r);
  check(`text ${JSON.stringify(t)} can't place the file outside the dir`, !p || path.dirname(p) === dir, p);
}
// base64 garbage
next = { content: [{ type: "text", text: "ID: screenshot_8" }, { type: "image", data: "!!!not base64!!!", mimeType: "image/jpeg" }] };
r = await shot();
check("invalid base64 from the extension: server survives and answers", !!r && !S.exited);
// empty data
next = { content: [{ type: "text", text: "ID: screenshot_9" }, { type: "image", data: "", mimeType: "image/png" }] };
r = await shot();
check("empty image data doesn't crash", !!r && !S.exited);
// via browser_batch
next = { content: [{ type: "text", text: "ID: screenshot_31" }, imgItem(JPG, "image/jpeg")] };
n = files().length;
r = await S.call("browser_batch", { actions: [{ name: "computer", input: { action: "screenshot", tabId: 1, save_to_disk: true } }] });
check("save_to_disk also works inside browser_batch", files().length === n + 1 && /Saved to/.test(allText(r)), allText(r));
// big image (8 MB)
next = { content: [{ type: "text", text: "ID: screenshot_32" }, imgItem(Buffer.alloc(8 << 20, 1), "image/png")] };
r = await shot();
check("8 MB screenshot saved byte for byte", fs.statSync(savedPath(r)).size === 8 << 20);
// dir not writable: a FILE where the dir should be
await S.stop(); ext.close();
fs.rmSync(dir, { recursive: true, force: true });
fs.writeFileSync(dir, "i am a file");
const S2 = await startServer(home);
const ext2 = await fakeExt(port, (m, e) => e.answer(m.id, { content: [{ type: "text", text: "ID: screenshot_40" }, imgItem(JPG, "image/jpeg")] }));
r = await S2.call("computer", { action: "screenshot", tabId: 1, save_to_disk: true });
check("unwritable dir: image still returned, note 'Not saved to disk: ...', not an error", r?.result && !r.result.isError && r.result.content.some((c) => c.type === "image") && /Not saved to disk/.test(allText(r)), allText(r));
await S2.stop();
done();
process.exit();
