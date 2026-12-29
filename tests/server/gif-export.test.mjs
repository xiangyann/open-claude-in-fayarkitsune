// gif_creator export saving (saveGif).
import fs from "node:fs";
import path from "node:path";
import { check, done, sleep } from "../lib/common.mjs";
import { makeHome, startServer, fakeExt, text, failed, allText, bodyOf, testPort } from "../lib/server.mjs";

const port = testPort(0);
const home = makeHome(port);
const s = await startServer(home);
const DL = path.join(home, "Downloads");
const REC = path.join(home, ".config", "open-claude-in-fayarkitsune", "recordings");
const st = { reply: null };
const bytes = (n) => Buffer.from("GIF89a-" + n);
const gifResult = (name, b64, mime = "image/gif", extra = []) => ({ content: [{ type: "text", text: `Exported ${name} (3 frames, 800x500, 1 KB).` }, { type: "image", data: b64, mimeType: mime }, ...extra] });
const ext = await fakeExt(port, (m, e) => {
  if (m.tool === "gif_creator" && st.reply) return e.answer(m.id, st.reply(m.args));
  e.answer(m.id, text("ok"));
});
const exp = (args = {}) => s.call("gif_creator", { action: "export", tabId: 7, download: true, ...args });
const exportNamed = async (name, mime) => {
  const b = bytes(name);
  st.reply = () => gifResult(name, b.toString("base64"), mime);
  return { r: await exp({ filename: name }), b };
};
const savedPath = (r) => /Saved to (.+)$/m.exec(allText(r))?.[1];
const noImage = (r) => !(r?.result?.content || []).some((c) => c.type === "image");

// fallback folder (no Downloads)
let { r, b } = await exportNamed("demo.gif");
let file = savedPath(r);
check("no Downloads: saved under ~/.config/.../recordings", file === path.join(REC, "demo.gif") && fs.readFileSync(file).equals(b), allText(r));
check("result has no image, original text kept, 'Saved to' appended", noImage(r) && /^Exported demo\.gif \(3 frames/.test(r.result.content[0].text) && r.result.content.at(-1).text === `Saved to ${file}` && !failed(r), JSON.stringify(r.result.content.map((c) => c.type)));
check("the content shape: [text, text]", r.result.content.length === 2);
// Downloads
fs.mkdirSync(DL);
({ r, b } = await exportNamed("demo.gif"));
check("with Downloads: saved there", savedPath(r) === path.join(DL, "demo.gif") && fs.readFileSync(path.join(DL, "demo.gif")).equals(b), allText(r));
for (let i = 1; i <= 3; i++) {
  ({ r, b } = await exportNamed("demo.gif"));
  check(`taken name: demo (${i}).gif`, savedPath(r) === path.join(DL, `demo (${i}).gif`) && fs.readFileSync(savedPath(r)).equals(b), allText(r));
}
check("earlier files weren't overwritten", fs.readFileSync(path.join(DL, "demo.gif")).toString() === "GIF89a-demo.gif" && fs.readdirSync(DL).length === 4, fs.readdirSync(DL).join());

// concurrent exports of the same name
st.reply = () => gifResult("par.gif", bytes("par").toString("base64"));
const calls = Array.from({ length: 6 }, () => s.start("gif_creator", { action: "export", tabId: 7, download: true, filename: "par.gif" }));
const outs = await Promise.all(calls.map((c) => c.wait()));
const paths = outs.map(savedPath);
check("6 concurrent exports of one name get 6 distinct files", new Set(paths).size === 6 && paths.every((p) => p && fs.existsSync(p)), paths.join());

// name parsing
const cases = [
  ["Exported UPPER.GIF (3 frames, 1x1, 1 KB).", "UPPER.gif", "uppercase extension in the ack text"],
  ["exported lower.gif (3 frames, 1x1, 1 KB).", "lower.gif", "lowercase 'exported'"],
  ["Exported a b  c.gif (3 frames, 1x1, 1 KB).", "a b  c.gif", "spaces kept"],
  ["Exported x.y.z.gif (3 frames, 1x1, 1 KB).", "x.y.z.gif", "dots kept"],
  ["Exported a.gif.gif (3 frames, 1x1, 1 KB).", "a.gif.gif", "name ending .gif.gif"],
  ["Exported a/b\\c:d*e?f\"g<h>i|j.gif (3 frames, 1x1, 1 KB).", "a_b_c_d_e_f_g_h_i_j.gif", "forbidden characters replaced"],
  ["Exported ../../escape.gif (3 frames, 1x1, 1 KB).", ".._.._escape.gif", "path traversal neutralised"],
  ["Exported ünï cödé 名前.gif (3 frames, 1x1, 1 KB).", "ünï cödé 名前.gif", "unicode kept"],
  ["Exported tab\there.gif (3 frames, 1x1, 1 KB).", "tab_here.gif", "control characters replaced"],
  ["Exported CON.gif (3 frames, 1x1, 1 KB).", "recording-CON.gif", "reserved name CON"],
  ["Exported nul.gif (3 frames, 1x1, 1 KB).", "recording-nul.gif", "reserved name nul (lowercase)"],
  ["Exported Com1.gif (3 frames, 1x1, 1 KB).", "recording-Com1.gif", "reserved name Com1"],
  ["Exported LPT9.gif (3 frames, 1x1, 1 KB).", "recording-LPT9.gif", "reserved name LPT9"],
  ["Exported console.gif (3 frames, 1x1, 1 KB).", "console.gif", "console is not reserved"],
];
const dirBefore = () => new Set(fs.readdirSync(DL));
for (const [ack, want, why] of cases) {
  const before = dirBefore();
  st.reply = () => ({ content: [{ type: "text", text: ack }, { type: "image", data: bytes("n").toString("base64"), mimeType: "image/gif" }] });
  r = await exp();
  const f2 = savedPath(r);
  check(`name: ${why}`, !failed(r) && f2 && path.basename(f2) === want && fs.existsSync(f2), `${allText(r)} (want ${want})`);
}
// the part before the extension that looks like Windows device names with an extension
for (const dev of ["nul.txt", "con.txt", "aux.x", "prn.a.b", "COM1.x"]) {
  st.reply = () => ({ content: [{ type: "text", text: `Exported ${dev}.gif (3 frames, 1x1, 1 KB).` }, { type: "image", data: bytes(dev).toString("base64"), mimeType: "image/gif" }] });
  r = await exp();
  const f2 = savedPath(r);
  const ok = !failed(r) && f2 && fs.existsSync(f2) && fs.readFileSync(f2).equals(bytes(dev));
  check(`device-like name "${dev}.gif": a real file with the bytes was written`, ok, `${allText(r)} exists=${f2 && fs.existsSync(f2)}`);
}
// no match -> timestamp name
st.reply = () => ({ content: [{ type: "text", text: "Here you go, 3 frames." }, { type: "image", data: bytes("ts").toString("base64"), mimeType: "image/gif" }] });
r = await exp();
check("unrecognised text: recording-<timestamp>.gif", /recording-\d{10,}\.gif$/.test(savedPath(r) || "") && fs.existsSync(savedPath(r)), allText(r));
st.reply = () => ({ content: [{ type: "image", data: bytes("noText").toString("base64"), mimeType: "image/gif" }] });
r = await exp();
check("image without any text: still saved with a timestamp name, result has no image", /recording-\d+\.gif$/.test(savedPath(r) || "") && noImage(r), JSON.stringify(r));
// very long name
const long = "L".repeat(300);
st.reply = () => ({ content: [{ type: "text", text: `Exported ${long}.gif (3 frames, 1x1, 1 KB).` }, { type: "image", data: bytes("l").toString("base64"), mimeType: "image/gif" }] });
r = await exp();
check("300-char name: an error result (not a crash), no image, no half file", failed(r) && /wasn't saved/.test(allText(r)) && noImage(r) && !fs.readdirSync(DL).some((n) => n.startsWith("LLLL")), allText(r).slice(0, 200));
// 101 taken names
const many = "many";
for (let n = 0; n <= 100; n++) fs.writeFileSync(path.join(DL, n ? `${many} (${n}).gif` : `${many}.gif`), "x");
st.reply = () => gifResult(`${many}.gif`, bytes("m").toString("base64"));
r = await exp();
check("101 names taken: error result, taken files untouched", failed(r) && /wasn't saved/.test(allText(r)) && fs.readFileSync(path.join(DL, `${many} (100).gif`)).toString() === "x" && noImage(r), allText(r).slice(0, 200));

// results not touched
st.reply = () => text("Exported x.gif (3 frames, 1x1, 1 KB).");
r = await exp();
check("no image in the result (drop mode): unchanged", !failed(r) && bodyOf(r) === "Exported x.gif (3 frames, 1x1, 1 KB)." && r.result.content.length === 1, JSON.stringify(r));
st.reply = () => ({ content: [{ type: "text", text: "Exported y.gif (3 frames, 1x1, 1 KB)." }, { type: "image", data: "AAAA", mimeType: "image/png" }] });
r = await exp();
check("a non-GIF image is not saved or removed", r.result.content.some((c) => c.type === "image") && !fs.existsSync(path.join(DL, "y.gif")));
st.reply = () => ({ ...gifResult("z.gif", "AAAA"), isError: true });
r = await exp();
check("an error result is not saved", failed(r) && !fs.existsSync(path.join(DL, "z.gif")) && r.result.content.some((c) => c.type === "image"));
for (const action of ["start_recording", "stop_recording", "clear"]) {
  st.reply = () => gifResult("w.gif", "AAAA");
  r = await s.call("gif_creator", { action, tabId: 7 });
  check(`gif_creator ${action}: result passed through untouched`, r.result.content.some((c) => c.type === "image") && !fs.existsSync(path.join(DL, "w.gif")));
}
st.reply = () => ({ content: [{ type: "text", text: "Exported two.gif (3 frames, 1x1, 1 KB)." }, { type: "image", data: bytes("A").toString("base64"), mimeType: "image/gif" }, { type: "image", data: "BBBB", mimeType: "image/png" }, { type: "text", text: "tail" }] });
r = await exp();
check("other content kept in order around the saved GIF", r.result.content.map((c) => c.type).join() === "text,image,text,text" && r.result.content[2].text === "tail" && /^Saved to /.test(r.result.content.at(-1).text), JSON.stringify(r.result.content.map((c) => c.type + ":" + (c.text || ""))));
// big GIF
const big = Buffer.alloc(5 * 1024 * 1024, 7);
st.reply = () => gifResult("big.gif", big.toString("base64"));
r = await exp();
check("5 MB GIF saved intact", fs.readFileSync(savedPath(r)).equals(big));
// file permission/ownership not testable; batch route
st.reply = () => gifResult("inbatch.gif", bytes("b").toString("base64"));
r = await s.call("browser_batch", { actions: [{ name: "gif_creator", input: { action: "export", tabId: "7", download: true } }] });
check("gif export inside a batch: saved, no image in the batch result", !failed(r) && /Saved to .*(inbatch\.gif)/.test(allText(r)) && noImage(r), allText(r));
// invalid base64
st.reply = () => gifResult("badb64.gif", "!!!not base64!!!");
r = await exp();
check("garbage base64 doesn't crash the server", !!r && !!(await s.rpc("tools/list", {}))?.result);
// Downloads is a file, not a folder
fs.rmSync(DL, { recursive: true, force: true });
fs.writeFileSync(DL, "i am a file");
st.reply = () => gifResult("dlfile.gif", bytes("f").toString("base64"));
r = await exp();
check("Downloads present but a file: an error result (or a fallback save), no image", noImage(r) && (failed(r) ? /wasn't saved/.test(allText(r)) : !!savedPath(r)), allText(r));
fs.rmSync(DL);
ext.close();
await s.stop();
done();
process.exit();
