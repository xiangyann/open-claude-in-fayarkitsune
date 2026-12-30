// Manifest / tools list / versions / extension handlers agree.
import fs from "node:fs";
import path from "node:path";
import { check, done, HOST_DIR, REPO } from "../lib/common.mjs";
import { makeHome, startServer, testPort } from "../lib/server.mjs";
const port = testPort(0);
const rd = (...p) => fs.readFileSync(path.join(REPO, ...p), "utf8");
const manifest = JSON.parse(rd("host", "manifest.json"));
const pkg = JSON.parse(rd("host", "package.json"));
const lock = JSON.parse(rd("host", "package-lock.json"));
const extManifest = JSON.parse(rd("extension", "manifest.json"));
const extVer = /EXTENSION_VERSION\s*=\s*"([^"]+)"/.exec(rd("extension", "lib", "version.js"))?.[1];
const S = await startServer(makeHome(port));
const init = S.msgs.find((m) => m.id === 101);
const tl = (await S.rpc("tools/list", {})).result.tools;
const names = tl.map((t) => t.name);
const mnames = manifest.tools.map((t) => t.name);

check("tools/list names are unique", new Set(names).size === names.length);
check("manifest tool names are unique", new Set(mnames).size === mnames.length);
check("manifest tools == tools/list (same set)", JSON.stringify([...names].sort()) === JSON.stringify([...mnames].sort()), `only in list: ${names.filter((n) => !mnames.includes(n))}; only in manifest: ${mnames.filter((n) => !names.includes(n))}`);
check("no removed tools (shortcuts_*) in tools/list or manifest", ![...names, ...mnames].some((n) => /^shortcuts_/.test(n)));
check("every manifest tool has a non-empty description", manifest.tools.every((t) => typeof t.description === "string" && t.description.trim()));
check("every listed tool has a description and an object inputSchema", tl.every((t) => t.description?.length > 20 && t.inputSchema?.type === "object"));
check("tool names are lowercase snake_case, <= 64 chars", names.every((n) => /^[a-z][a-z0-9_]{0,63}$/.test(n)));
check("input schemas are JSON-Schema objects with no $ref loops (stringifiable) and additionalProperties not true", tl.every((t) => { try { JSON.stringify(t.inputSchema); return t.inputSchema.additionalProperties !== true; } catch { return false; } }));
check("every 'required' entry names a declared property", tl.every((t) => (t.inputSchema.required || []).every((k) => k in (t.inputSchema.properties || {}))));
check("every property has a description", tl.every((t) => Object.entries(t.inputSchema.properties || {}).every(([k, v]) => typeof v.description === "string" && v.description)), tl.flatMap((t) => Object.entries(t.inputSchema.properties || {}).filter(([, v]) => !v.description).map(([k]) => t.name + "." + k)).join());

// versions
const si = init.result.serverInfo;
check("serverInfo.name is open-claude-in-fayarkitsune", si.name === "open-claude-in-fayarkitsune", si.name);
check("serverInfo.version == host/package.json", si.version === pkg.version, `${si.version} vs ${pkg.version}`);
check("host/manifest.json version == package.json", manifest.version === pkg.version, `${manifest.version} vs ${pkg.version}`);
check("package-lock.json versions == package.json", lock.version === pkg.version && lock.packages?.[""]?.version === pkg.version, `${lock.version} / ${lock.packages?.[""]?.version}`);
check("extension/lib/version.js == server version", extVer === si.version, `${extVer} vs ${si.version}`);
check("extension manifest.json version is the numeric part of the dev version", si.version.startsWith(extManifest.version), `${extManifest.version} vs ${si.version}`);
check("lock file's dependency versions satisfy package.json ranges (sdk 1.29+, zod 4, ws 8)", /^1\.(29|[3-9]\d)/.test(lock.packages["node_modules/@modelcontextprotocol/sdk"].version) && lock.packages["node_modules/zod"].version.startsWith("4.") && lock.packages["node_modules/ws"].version.startsWith("8."));
check("initialize result carries instructions mentioning humanize", /humanize/.test(init.result.instructions || ""));
check("protocol version echoed from the client", init.result.protocolVersion === "2025-06-18", init.result.protocolVersion);
check("capabilities: tools only (+ no resources/prompts)", init.result.capabilities.tools && !init.result.capabilities.resources && !init.result.capabilities.prompts, JSON.stringify(init.result.capabilities));
for (const m of ["resources/list", "prompts/list"]) {
  const r = await S.rpc(m, {});
  check(`${m} -> method-not-found style error, no crash`, r && r.error && !S.exited, JSON.stringify(r));
}
const pong = await S.rpc("ping", {});
check("ping answered", pong?.result && Object.keys(pong.result).length === 0);
const bad = await S.rpc("no/such/method", {});
check("unknown method -> JSON-RPC -32601", bad?.error?.code === -32601, JSON.stringify(bad));
// the server pings the client after initialized (id 0 trick)
check("server sends a ping with id 0 after initialized (cancellation trick)", S.msgs.some((m) => m.method === "ping" && m.id === 0), JSON.stringify(S.msgs.filter((m) => m.method).slice(0, 3)));

// the extension's handlers
const bg = rd("extension", "background.js");
const block = /const toolHandlers = \{([\s\S]*?)\r?\n\};\r?\n/.exec(bg)?.[1] || "";
const handlers = [...block.matchAll(/^  (?:async )?([a-z_]+)\(/gm)].map((m) => m[1]);
// (Handlers defined in the background's other scripts.)
for (const file of ["waits.js", "profiles.js", "headless.js"]) {
  try {
    for (const m of rd("extension", file).matchAll(/^toolHandlers\.([a-z_]+) = /gm)) handlers.push(m[1]);
  } catch {}
}
const serverSide = new Set(["browser_batch", "file_upload", "tabs_request_handover", "headless_browser"]); // composed server-side from other extension tools
const underlying = ["upload_files", "tabs_handover", "headless_state", "headless_files", "headless_remember"];
const needed = names.filter((n) => !serverSide.has(n));
check("extension has a handler for every tool the server forwards", needed.every((n) => handlers.includes(n)), needed.filter((n) => !handlers.includes(n)).join() + " | handlers: " + handlers.length);
check("the server-composed tools' underlying extension tools exist (upload_files, tabs_handover, headless_*)", underlying.every((n) => handlers.includes(n)), handlers.join());
const extra = handlers.filter((h) => !names.includes(h) && !underlying.includes(h));
check("extension has no handlers for tools the server doesn't offer (dead handlers)", extra.length === 0, extra.join());
check("README/docs list no removed shortcuts tools", !/shortcuts_(list|execute)/.test(rd("README.md")));
await S.stop();
done();
process.exit();
