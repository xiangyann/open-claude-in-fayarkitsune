// Tests for extension/lib/js-source.js: how javascript_tool turns code into a
// body whose value is the last expression, and what runs when code is bad.
import vm from "node:vm";
import { check, known, eq, show, done } from "../lib/common.mjs";
import { loadLibs } from "../lib/extension.mjs";

const ctx = loadLibs(
  ["js-source.js"],
  `this.api = { functionBodies, userScriptSource, packValue, awaitsAtTopLevel };
   globalThis.Node = class Node {};`
);
const { functionBodies, userScriptSource, packValue, awaitsAtTopLevel } = ctx.api;
const AsyncFunction = (async () => {}).constructor;

// The body that would run: first candidate that compiles; else the code itself.
const bodyFor = (code) => {
  let last = null;
  for (const b of functionBodies(code)) {
    last = b;
    try { new AsyncFunction(b); return b; } catch {}
  }
  return last;
};
// Runs code through the real wrapper in a fresh sandbox, as the extension does.
const runVm = async (code, sandbox = vm.createContext({})) => {
  const src = userScriptSource(bodyFor(code));
  let p;
  try {
    p = vm.runInContext(src, sandbox);
  } catch (e) {
    return { compileError: e.name };
  }
  return p;
};
// The packed result of running code (the { ok } / { thrown } shape).
const packedOf = async (code) => {
  const r = await runVm(code);
  return r && r.compileError ? r : await r;
};
const valueOf = async (code) => {
  const r = await packedOf(code);
  if (r.compileError) return "COMPILE " + r.compileError;
  if (r.thrown !== undefined) return "THROW " + r.thrown;
  return r.ok.value;
};
const ev = async (name, code, want) => {
  const got = await valueOf(code);
  eq(name, got, want);
};

(async () => {
  // ---- plain expressions ----
  await ev("1 + 1", "1 + 1", 2);
  await ev("string literal", "'abc'", "abc");
  await ev("declaration then expression", "const x = 2;\nx * 3", 6);
  await ev("let with +=", "let a = 1; a += 4; a", 5);
  await ev("array method", "[1,2,3].map(x => x * 2)", [2, 4, 6]);
  await ev("object literal as expression", "({a: 1, b: [2]})", { a: 1, b: [2] });
  await ev("object literal var", "const o = { a: 1 };\no", { a: 1 });
  await ev("undefined", "undefined", undefined);
  await ev("null", "null", null);

  // ---- top-level await and return ----
  await ev("bare await", "await Promise.resolve(5)", 5);
  await ev("await in a declaration", "const v = await Promise.resolve(4);\nv + 1", 5);
  await ev("explicit return", "return 7", 7);
  await ev("return of an awaited value", "const r = await Promise.resolve(9);\nreturn r", 9);
  await ev("await with a line break", "await\nPromise.resolve(3)", 3);
  await ev("await after a declaration on the next line", "const q = 1\nawait Promise.resolve(q + 1)", 2);
  await ev("await of a parenthesised async arrow", "await (async () => 8)()", 8);
  await ev("for await without braces", "const out = [];\nfor await (const v of [Promise.resolve(1), 2]) out.push(v);\nout.length", 2);

  // ---- a statement on the same line as the } before it ----
  // (Found on a real page: `… while (e) { … } out.join()` gave undefined.)
  // Each is run with an await in front, so it needs a function body, and has
  // to give what the plain script gives.
  for (const code of [
    "const out = []; let e = 3; while (e) { out.push(e); e--; } out.join('-')",
    "let s = 0; for (const v of [1, 2]) { s += v; } s",
    "let s = 1; if (s) { s = 5; } s * 2",
    "let s = 0; if (s) { s = 5; } else { s = 7; } s",
    "let s = 0; try { throw 1; } catch (e) { s = 3; } finally { s++; } s",
    "let s = 0; do { s++; } while (s < 3); s",
    "function f() { return 6; } f()",
    "class A { m() { return 8; } } new A().m()",
    "let s = 2; { s = 4; } 'str' + s",
    "let s = 0; if (!s) { s = 1; } !s",
    "let s = 1; { s = 2; } if (s) { s = 3; } s; s + 1",
    // Not the start of a statement: the `}` ends a value.
    "const o = { a: 1 } instanceof Object; o",
    "'a' in { a: 1 }",
    "const k = 'b'; const o = { a: 1, b: 2 }[k]; o",
    "const o = { a: 1 } != null; o",
    "const f = function () { return 5; } (); f",
    "const t = { a: 4 }.a; t",
  ]) {
    const want = vm.runInNewContext(code);
    await ev(`same line: ${code}`, `await 0; ${code}`, want);
  }

  // ---- loops and headers without braces ----
  await ev("for without braces", "let s = 0;\nfor (let i = 0; i < 4; i++)\n  s += i;\ns", 6);
  await ev("while without braces", "let n = 0;\nwhile (n < 10)\n  n = n + 1;\nn", 10);
  await ev("if without braces", "let v = 1;\nif (v)\n  v = 5;\nv", 5);
  await ev("else on its own line", "let w;\nif (false) w = 1;\nelse\n  w = 2;\nw", 2);
  await ev("do-while without braces", "let k = 0;\ndo k++;\nwhile (k < 3)\nk", 3);
  await ev("for-of with nested if without braces", "let last = 0;\nfor (const x of [1, 2, 3])\n  if (x > 1)\n    last = x;\nlast", 3);
  await ev("arrow body on next line", "const f = () =>\n  5;\nf()", 5);

  // ---- comments ----
  await ev("trailing // comment after an expression", "1 + 2 // sum", 3);
  await ev("trailing /* */ comment after an expression", "1 + 2 /* sum */", 3);
  await ev("leading block comment", "/* lead */ 6 * 7", 42);
  await ev("comment before a continued expression", "1 // first\n+ 2", 3);
  await ev("'//' inside a string is not a comment", "const s = 'a // not a comment';\ns", "a // not a comment");
  await ev("URL with ';' inside a string", "const u = 'http://x.test/a;b'; u", "http://x.test/a;b");
  await ev("comment-like text inside a template", "const t = `x /* y */ ${1 + 1}`;\nt", "x /* y */ 2");
  await ev("only a comment", "// only a comment", undefined);
  await ev("declaration last with a trailing comment", "const a = 2; // trailing", undefined);

  // ---- strings, templates, regular expressions, division ----
  await ev("template with a newline and ';'", "const s = `a\nb;c`;\ns", "a\nb;c");
  await ev("nested template", "const x = `${`inner;`}`;\nx", "inner;");
  await ev("template length with ';' and newline", "const t = `;\n`.length;\nt", 2);
  await ev("escaped quote in a string", "const q = 'it\\'s; ok';\nq", "it's; ok");
  await ev("regex literal containing ';'", "const r = /a;b/g;\nr.source", "a;b");
  await ev("regex after '(' containing ';'", "const m = 'x;y'.match(/;/);\nm[0]", ";");
  await ev("regex with '/' in a class", "/[/]/.test('/')", true);
  await ev("regex with escaped slashes", "const r = /\\/\\//;\nr.test('//')", true);
  await ev("regex after if header", "let t = 0;\nif (true) t = /;/.test(';') ? 1 : 2;\nt", 1);
  await ev("division after number", "const a = 10 / 2 / 1;\na", 5);
  await ev("division after ')'", "const b = (9) / 3 / 1;\nb", 3);
  await ev("division after ']'", "const arr = [8]; const c = arr[0] / 2;\nc", 4);
  // Suspected: a '/' right after a string or template literal is read as a regex.
  await ev("division after a string literal, newline after it", "const n = '10' / 2\nn", 5);
  await ev("division after a template literal, newline after it", "const n = `8` / 2\nn", 4);
  {
    const got = await valueOf("let i = 0;\nconst j = i++ / 1\nj");
    known("division after ++, newline after it", got === 0, show(got));
  }

  // ---- lines that go on, bodies without braces ----
  await ev("while body on its own line isn't split off", "let n = 0;\nwhile (n < 10)\n  n = n + 1;\nn", 10);
  await ev("a line going on with an operator", "const a = 10, b = 3;\nconst t = a\n  - b;\nt", 7);
  await ev("a method chain over lines", "const s = 'abc'\n  .toUpperCase()\n  .split('');\ns.length", 3);
  await ev("if without braces", "let v = 1;\nif (v)\n  v = 5;\nv", 5);
  await ev("else on its own line", "let w;\nif (false) w = 1;\nelse\n  w = 2;\nw", 2);
  await ev("i++ ends a value", "let i = 0;\ni++\ni", 1);
  await ev("arrow body on the next line", "const f = (x) =>\n  x * 2;\nf(4)", 8);
  await ev("comments before the last line", "const q = 3; // note\n// comment\nq", 3);
  await ev("explicit return", "const r = await Promise.resolve(9);\nreturn r", 9);
  await ev("for await", "const out = [];\nfor await (const v of [Promise.resolve(1), 2]) out.push(v);\nout.length", 2);
  await ev("an array after a block", "await Promise.resolve();\nif (true) {}\n[1, 2, 3]", [1, 2, 3]);
  // The last statement has no value; what counts is what it did.
  const did = async (name, code, want) => {
    const sandbox = vm.createContext({ out: { n: 0, list: [] } });
    const got = await runVm(code, sandbox).then(() => vm.runInContext("({ n: out.n, list: [...out.list] })", sandbox));
    eq(name, JSON.parse(JSON.stringify(got)), want);
  };
  await did("a loop without braces as the last statement", "const b = await Promise.resolve([1, 2, 3]);\nfor (const x of b)\n  out.list.push(x);", { n: 0, list: [1, 2, 3] });
  await did("a while without braces as the last statement", "while (out.n < 10)\n  out.n = out.n + 1;", { n: 10, list: [] });
  await did("a line going on as the last statement", "const a = 10, b = 3;\nout.n = a\n  - b;", { n: 7, list: [] });
  await did("an operator after a blank line", "await 0;\nconst n = out.n = 5\n\n- 2", { n: 3, list: [] });
  await did("an operator after a comment line", "await 0;\nconst n = out.n = 5\n// note\n- 2", { n: 3, list: [] });
  await did("for await without braces", "for await (const n of [1, 2, 3])\n  out.list.push(n)", { n: 0, list: [1, 2, 3] });

  // ---- declarations last, functions ----
  await ev("function declaration then call", "function f() { return 3 }\nf()", 3);
  await ev("function declared last: value is undefined, no crash", "const k = 4;\nfunction g() { return k }", undefined);
  await ev("async function then call resolves", "async function h() { return 1 }\nh()", 1);
  await ev("lone function declaration", "function a() { return 1 }", undefined);
  await ev("let declaration last: undefined", "const x = 1", undefined);

  // ---- ASI and continuation ----
  await ev("two statements on lines", "let a = 1\nlet b = 2\na + b", 3);
  await ev("'++x' on its own line starts a statement", "let x = 1\n++x\nx", 2);
  await ev("member chain continues onto next line", "let s = 'a'\n.toUpperCase()\ns", "A");
  await ev("minus on next line continues", "const t = 1\n- 2\nt", -1);
  await ev("operator at end of line continues", "let u = 1 +\n2\nu", 3);
  {
    const r = await packedOf("const f = 5\n(1)");
    check("'(' on next line continues the call: runtime TypeError", r.thrown !== undefined && r.thrown.startsWith("TypeError"), JSON.stringify(r));
    // Control for the division finding: with a semicolon the boundary exists.
    eq("control: division after a string with ';' works", await valueOf("const n = '10' / 2;\nn"), 5);
    eq("control: division after a number works", await valueOf("const n = 10 / 2\nn"), 5);
  }

  // ---- code that doesn't parse: reported, and nothing runs ----
  {
    const sb = vm.createContext({});
    const r = await runVm("globalThis.hits = 1;\nlet x = ;", sb);
    check("syntax error: reported as a compile error", r && r.compileError === "SyntaxError", JSON.stringify(r && r.compileError));
    check("syntax error: no statement before it ran", sb.hits === undefined, `hits=${sb.hits}`);
  }
  {
    const sb = vm.createContext({});
    const r = await runVm("globalThis.hits2 = 1;\nfoo(", sb);
    check("unclosed paren: compile error and no side effect", r && r.compileError === "SyntaxError" && sb.hits2 === undefined);
  }
  {
    const sb = vm.createContext({});
    const r = await runVm("globalThis.hits3 = 1; }", sb);
    check("stray brace: compile error and no side effect", r && r.compileError === "SyntaxError" && sb.hits3 === undefined);
  }
  {
    const sb = vm.createContext({});
    const r = await runVm("globalThis.hits4 = 1;\nconst q = 1\nfoo bar", sb);
    check("two identifiers in a row: compile error and no side effect", r && r.compileError === "SyntaxError" && sb.hits4 === undefined);
  }
  {
    const sb = vm.createContext({});
    const r = await runVm("globalThis.hits5 = 1;\n`abc", sb);
    check("unterminated template: compile error and no side effect", r && r.compileError === "SyntaxError" && sb.hits5 === undefined);
  }
  {
    const sb = vm.createContext({});
    const r = await runVm("globalThis.hits6 = 1;\nconst x = 2;\nx +", sb);
    check("dangling operator at the end: compile error and no side effect", r && r.compileError === "SyntaxError" && sb.hits6 === undefined);
  }
  // A bad body never reaches the wrapper's own parse either.
  check("a good body wraps and compiles", (() => { try { new vm.Script(userScriptSource("return 1;")); return true; } catch { return false; } })());

  // ---- runtime throws and thrown values ----
  {
    const r = await packedOf("throw new RangeError('bad range')");
    eq("a thrown Error becomes 'Name: message'", r.thrown, "RangeError: bad range");
  }
  {
    const r = await packedOf("throw 'a=1; b=2'");
    eq("a thrown string is passed through as text", r.thrown, "a=1; b=2");
  }

  // ---- awaitsAtTopLevel ----
  check("await (x) at top level", awaitsAtTopLevel("await (x)") === true);
  check("await [x] at top level", awaitsAtTopLevel("await [x]") === true);
  check("await then newline at top level", awaitsAtTopLevel("await\nx") === true);
  check("for await at top level", awaitsAtTopLevel("for await (const x of y) {}") === true);
  check("await inside an async function is not top level", awaitsAtTopLevel("async function f() { await (x) }") === false);
  check("'await (' inside a string is not", awaitsAtTopLevel("'await (x)'") === false);
  check("obj.await(1) is not", awaitsAtTopLevel("obj.await(1)") === false);
  check("await_x identifier is not", awaitsAtTopLevel("const await_x = 1") === false);
  check("plain code is not", awaitsAtTopLevel("1 + 1") === false);

  // ---- candidates: order, bounds, the original code last ----
  {
    const code = "const a = 1;\nconst b = a + 1;\nb";
    const list = [...functionBodies(code)];
    check("last candidate is the code unchanged", list[list.length - 1] === code);
    check("first candidate is the offset-0 body (leading newline, then return ()", list[0].startsWith("\nreturn (\n"), JSON.stringify(list[0].slice(0, 30)));
    const many = [...functionBodies("let v = 0;\n" + "v = v + 1;\n".repeat(100) + "v")];
    check("at most 61 candidates for a long script", many.length <= 61, `got ${many.length}`);
    const r = await valueOf("let v = 0;\n" + "v = v + 1;\n".repeat(100) + "v");
    eq("100 statements, value of the last", r, 100);
  }
  {
    // Over 100,000 characters: no candidates, runs as a plain body.
    const big = "let n = 0;\n" + "n++;\n".repeat(20000) + "return n;";
    check("long code (>100k) with an explicit return still works", (await valueOf(big)) === 20000);
    const bigExpr = "let n = 0;\n" + "n++;\n".repeat(20000) + "n";
    check("long code (>100k) with a bare last expression runs without crashing", (await valueOf(bigExpr)) === undefined);
    const t0 = Date.now();
    [...functionBodies(big)];
    check("candidate generation for a 100k script is quick", Date.now() - t0 < 1000, `${Date.now() - t0} ms`);
  }

  // ---- packValue ----
  const pack = (v) => JSON.parse(JSON.stringify(packValue(v)));
  eq("undefined", packValue(undefined), { undefined: true });
  eq("number", pack(1.5), { value: 1.5 });
  eq("NaN", pack(NaN), { value: "NaN" });
  eq("Infinity", pack(Infinity), { value: "Infinity" });
  eq("bigint", pack(10n), { value: "10n" });
  eq("symbol", pack(Symbol("x")), { value: "Symbol(x)" });
  eq("named function", pack(function foo() {}), { value: "[function foo]" });
  eq("anonymous function", pack(() => 1), { value: "[function (anonymous)]" });
  // Built inside the vm context: instanceof checks in packValue are per realm.
  const inCtx = (expr) => vm.runInContext(expr, ctx);
  eq("error", pack(inCtx("new TypeError('bad')")), { value: "TypeError: bad" });
  eq("invalid date", pack(inCtx("new Date(NaN)")), { value: "Invalid Date" });
  eq("valid date", pack(inCtx("new Date(0)")), { value: "1970-01-01T00:00:00.000Z" });
  eq("regexp", pack(inCtx("/a+/g")), { value: "/a+/g" });
  eq("thenable", pack({ then() {} }), { value: "[promise]" });
  eq("null", pack(null), { value: null });
  {
    const a = { name: "a" };
    a.self = a;
    eq("cycle", pack(a), { value: { name: "a", self: "[circular]" } });
    const shared = { k: 1 };
    eq("shared (not circular) object is packed on each path", pack({ x: shared, y: shared }), { value: { x: { k: 1 }, y: { k: 1 } } });
  }
  {
    let deep = { leaf: true };
    for (let i = 0; i < 9; i++) deep = { next: deep };
    const out = pack(deep);
    let node = out.value, depth = 0;
    while (node && typeof node === "object" && node.next !== undefined) { node = node.next; depth++; }
    check("objects deeper than 8 levels are summarised", node === "[object]" && depth === 8, `depth ${depth}, tail ${JSON.stringify(node)}`);
    eq("arrays deeper than 8 levels are summarised", pack([[[[[[[[[[1]]]]]]]]]]).value.toString().includes("[array]"), true);
  }
  {
    const arr = pack(Array.from({ length: 250 }, (_, i) => i));
    check("long array: 200 items then '… 50 more'", arr.value.length === 201 && arr.value[200] === "… 50 more", JSON.stringify(arr.value.slice(199)));
    const obj = {};
    for (let i = 0; i < 210; i++) obj["k" + i] = i;
    const po = pack(obj).value;
    check("object with 210 keys: 200 keys then '… 10 more keys'", Object.keys(po).length === 201 && po["…"] === "10 more keys");
  }
  eq("Map packed as Map(n) of entries", pack(inCtx("new Map([['a', 1]])")), { value: { "Map(1)": [["a", 1]] } });
  eq("Set packed as Set(n)", pack(inCtx("new Set([1, 2])")), { value: { "Set(2)": [1, 2] } });
  {
    const long = pack("x".repeat(100001));
    check("string over 100000 chars is cut and flagged", long.cut === true && long.value.length === 100001 && long.value.endsWith("…"), `cut ${long.cut} len ${long.value?.length}`);
    check("string of exactly 100000 chars is kept whole", pack("y".repeat(100000)).cut === undefined);
  }
  {
    const throwing = {};
    Object.defineProperty(throwing, "x", { enumerable: true, get() { throw new Error("boom"); } });
    eq("throwing getter becomes an 'unreadable' note", packValue(throwing).value, { x: "[unreadable: boom]" });
    eq("null-prototype object packs", pack(Object.assign(Object.create(null), { a: 1 })), { value: { a: 1 } });
  }
  {
    // A graph with huge fan-out: the total budget must stop it, quickly.
    // Shared subtrees: no 8M objects in memory, but every path is still packed.
    const level = (n) => { if (n === 0) return { leaf: 1 }; const sub = level(n - 1); return Array.from({ length: 200 }, () => sub); };
    const graph = { big: level(3) };
    const t0 = Date.now();
    const r = packValue(graph);
    const ms = Date.now() - t0;
    check("huge shared-free graph is cut by the total budget", r.cut === true, `cut=${r.cut}`);
    check("budgeted pack finishes quickly", ms < 1000, `${ms} ms`);
  }
  {
    const node = Object.assign(Object.create(ctx.Node.prototype), { nodeType: 1, localName: "div", id: "main", classList: ["a", "b", "c", "d"], textContent: "  hi   there  ", innerText: undefined });
    eq("element is described by tag, id, classes, text", packValue(node).value, '<div#main.a.b.c> "hi there"');
  }
  {
    const text = Object.assign(Object.create(ctx.Node.prototype), { nodeType: 3, textContent: "  some text  " });
    eq("text node", packValue(text).value, '[text "some text"]');
  }

  // ---- userScriptSource ----
  {
    const sb = vm.createContext({});
    const src = userScriptSource("return 42;");
    const res = await vm.runInContext(src, sb);
    eq("wrapper returns { ok }", JSON.parse(JSON.stringify(res)), { ok: { value: 42 } });
  }
  {
    const sb = vm.createContext({});
    const res = await vm.runInContext(userScriptSource("const q = 1;\nthrow new SyntaxError('nope')"), sb);
    eq("wrapper returns { thrown } on a throw", res, { thrown: "SyntaxError: nope" });
  }
  {
    const sb = vm.createContext({});
    const res = await vm.runInContext(userScriptSource("return undefined;"), sb);
    eq("wrapper with undefined value", JSON.parse(JSON.stringify(res)), { ok: { undefined: true } });
  }
  {
    // Body text is inserted verbatim: a stray ';' or '}' closes things early.
    let threw = false;
    try { new vm.Script(userScriptSource("}})(); globalThis.x = 1; (function(){")); } catch { threw = true; }
    check("body that closes the wrapper early is a compile error", threw);
  }

  done();
})();
