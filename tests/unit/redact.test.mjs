// Tests for extension/lib/redact.js: what gets hidden (cookies, JWTs, bearer
// tokens, secret names, URL parameters, passwords in URLs, CSRF tokens in
// HTML), what must stay, JSON validity, and time on large inputs.
import { check, known, eq, done } from "../lib/common.mjs";
import { loadLibs, makeRng } from "../lib/extension.mjs";

const ctx = loadLibs(
  ["redact.js"],
  `this.api = { redactString, redactTokens, redactValue, redactErrorText, isSecretName, isSecretValue, looksLikeCookieString, hideJwts, nameWords };`
);
const { redactString, redactTokens, redactValue, redactErrorText, isSecretName, isSecretValue, looksLikeCookieString, hideJwts, nameWords } = ctx.api;

const b64url = (rng, n) => Array.from({ length: n }, () => "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_"[rng.int(0, 63)]).join("");
const jwt = (rng) => `eyJ${b64url(rng, 20)}.eyJ${b64url(rng, 30)}.${b64url(rng, 30)}`;

// ---------- positive: must hide the secret ----------
const SEC = "SECRETVAL9x";
const mustHide = [
  ["cookie: single secret-named pair", () => redactString(`sessionid=${SEC}`)],
  ["cookie string with a benign pair", () => redactString(`theme=dark; sid=${SEC}`)],
  ["token-like single cookie", () => redactString("_ga=GA1.2.123456789.1700000000")],
  ["Cookie header line", () => redactTokens(`Cookie: a=1; sessionid=${SEC}`)],
  ["Set-Cookie header", () => redactTokens(`Set-Cookie: sid=${SEC}; Path=/`)],
  ["X-CSRF-Token header", () => redactTokens(`x-csrf-token: ${SEC}`)],
  ["Authorization header", () => redactTokens(`Authorization: Basic dXNlcjpwYXNz${SEC}`)],
  ["curl -H quoted header", () => redactTokens(`curl -H "Authorization: Basic ${SEC}" https://x.test`)],
  ["markdown list header", () => redactTokens(`- Authorization: Basic ${SEC}`)],
  ["bearer token in prose", () => redactTokens(`send Bearer abcdef0123456789XYZ now`)],
  ["bearer token at line start", () => redactTokens(`Bearer ${SEC}abcdefgh`)],
  ["access_token URL parameter", () => redactTokens(`https://x.test/cb?access_token=${SEC}&state=ok`)],
  ["token URL parameter (uppercase name)", () => redactTokens(`https://x.test/?ACCESS_TOKEN=${SEC}`)],
  ["api_key parameter", () => redactTokens(`https://x.test/a?b=1&api_key=${SEC}`)],
  ["key parameter after ?", () => redactTokens(`https://x.test/a?key=${SEC}`)],
  ["code parameter (OAuth) after &", () => redactTokens(`https://x.test/a?state=1&code=${SEC}`)],
  ["sig parameter", () => redactTokens(`https://x.test/a?sig=${SEC}`)],
  ["X-Amz-Signature parameter", () => redactTokens(`https://x.test/a?X-Amz-Signature=${SEC}`)],
  ["client_secret parameter", () => redactTokens(`https://x.test/a?client_secret=${SEC}`)],
  ["nested ? in a query", () => redactTokens(`https://x/login?next=/x?access_token=${SEC}&y=1`)],
  ["jsessionid path parameter", () => redactTokens(`https://x/app;jsessionid=${SEC}?x=1`)],
  ["password in a URL", () => redactTokens(`https://bob:${SEC}@host.test/x`)],
  ["password=value in text", () => redactTokens(`password=${SEC}`)],
  ["API_KEY=value in text", () => redactTokens(`export API_KEY=${SEC} and more`)],
  ["password = quoted value", () => redactTokens(`password = "${SEC} x"`)],
  ["escaped JSON pair in text (one level)", () => redactTokens(`log: {\\"token\\":\\"${SEC}\\"} end`)],
  ["JSON object: password", () => redactString(`{"password":"${SEC}","user":"bob"}`)],
  ["JSON object: nested token", () => redactString(`{"auth":{"token":"${SEC}"},"n":1}`)],
  ["JSON: array of [name, value] pairs", () => redactString(`[["password","${SEC}"],["user","bob"]]`)],
  ["JSON: truncated after a secret", () => redactTokens(`{"user":"bob","token":"${SEC}`)],
  ["JSON: numeric otp", () => redactString(`{"otp":123456,"count":3}`)],
  ["JSON: numeric sessionId", () => redactString(`{"sessionId": 98765432101}`)],
  ["HTML: csrf_token input", () => redactTokens(`<input type="hidden" name="csrf_token" value="${SEC}">`)],
  ["HTML: csrf-token meta", () => redactTokens(`<meta name="csrf-token" content="${SEC}">`)],
  ["HTML: _token input", () => redactTokens(`<input name="_token" value="${SEC}">`)],
  ["JWT in prose", () => redactTokens(`token is ${"JWTPLACEHOLDER"}`)], // replaced below
  ["secret-named object in a console object", () => redactString(`{"name":"sessionid","value":"${SEC}"}`)],
  ["password as a value of 'name' pair", () => redactString(`{"name":"password","value":"${SEC}"}`)],
];
// The JWT case needs a real token.
{
  const rng = makeRng(42);
  const t = jwt(rng);
  mustHide[mustHide.findIndex(([n]) => n === "JWT in prose")] = ["JWT in prose", () => redactTokens(`token is ${t} ok`)];
  mustHide.push(["JWT alone", () => redactTokens(t)]);
  mustHide.push(["JWT inside a JSON string", () => redactString(JSON.stringify({ note: `see ${t}`, n: 1 }))]);
}
for (const [name, run] of mustHide) {
  const out = run();
  const text = typeof out === "string" ? out : JSON.stringify(out);
  const leaked = /SECRETVAL9x|98765432101|123456\b|abcdef0123456789XYZ|GA1\.2\.123456789|eyJ[A-Za-z0-9_-]{15,}\.|dXNlcjpwYXNz|\bbob:SECRET|correct horse/.test(text);
  check(`hides: ${name}`, !leaked && /hidden/.test(text), JSON.stringify(out).slice(0, 160));
}

// ---------- negative: must stay readable ----------
const mustKeep = [
  ["q=cats in a link", () => redactTokens(`<a href="/search?q=cats">x</a>`), (s) => s.includes("q=cats")],
  ["q=foo", () => redactString("q=foo"), (s) => s === "q=foo"],
  ["#section=introduction-to-things", () => redactString("#section=introduction-to-things"), (s) => s === "#section=introduction-to-things"],
  ["utm_campaign=october-newsletter", () => redactString("utm_campaign=october-newsletter"), (s) => s === "utm_campaign=october-newsletter"],
  ["meta viewport width=device-width, initial-scale=1", () => redactString("width=device-width, initial-scale=1"), (s) => s.includes("initial-scale=1")],
  ["query string page=2&sort=asc", () => redactTokens("https://x.test/list?page=2&sort=asc"), (s) => s.endsWith("page=2&sort=asc")],
  ["author: Jane (not a secret name)", () => redactTokens("author: Jane Doe"), (s) => s === "author: Jane Doe"],
  ["tokenizer: fast (not a secret name)", () => redactTokens("tokenizer: fast"), (s) => s === "tokenizer: fast"],
  ["sidebar=open (word match, not sid)", () => redactTokens("sidebar=open"), (s) => s === "sidebar=open"],
  ["passwordless=true", () => redactTokens("passwordless=true"), (s) => s === "passwordless=true"],
  ["JSON: tokenCount and sessionTimeout numbers", () => redactString(`{"tokenCount":42,"sessionTimeout":30,"author":"Jane"}`), (s) => s.includes('"tokenCount":42') && s.includes('"sessionTimeout":30') && s.includes("Jane")],
  ["JSON: user kept beside a token", () => redactString(`{"user":"bob","token":"${SEC}"}`), (s) => s.includes('"bob"') && !s.includes(SEC)],
  ["empty secret stays empty", () => redactString(`{"password":""}`), (s) => s === `{"password":""}`],
  ["HTML: empty csrf value", () => redactTokens(`<input name="csrf_token" value="">`), (s) => s.includes('value=""')],
  ["HTML: q input", () => redactTokens(`<input name="q" value="cats">`), (s) => s.includes('value="cats"')],
  ["plain log line", () => redactTokens("Loaded 3 tokens from cache at 12:00"), (s) => s === "Loaded 3 tokens from cache at 12:00"],
  ["HTTP request line", () => redactTokens("GET /api/v1/users?page=2 200"), (s) => s === "GET /api/v1/users?page=2 200"],
  ["short bearer (under 12 chars)", () => redactTokens("the bearer of news"), (s) => s === "the bearer of news"],
  ["two-part dotted name, not a JWT", () => redactTokens("eyJ.abc.def"), (s) => s === "eyJ.abc.def"],
  ["JSON parts with short JWT-like pieces", () => redactTokens("eyJabc.defghi.jk"), (s) => s === "eyJabc.defghi.jk"],
  ["single 'a=1' pair", () => redactString("a=1"), (s) => s === "a=1"],
  ["no secret in a plain sentence", () => redactTokens("The quick brown fox jumps over the lazy dog."), (s) => s === "The quick brown fox jumps over the lazy dog."],
  ["the nameless text 'key'", () => redactTokens("press the key to continue"), (s) => s === "press the key to continue"],
];
for (const [name, run, ok] of mustKeep) {
  const out = run();
  check(`keeps: ${name}`, ok(out), JSON.stringify(out).slice(0, 160));
}

// ---------- name classification ----------
check("isSecretName: sessionToken", isSecretName("sessionToken"));
check("isSecretName: API_KEY", isSecretName("API_KEY"));
check("isSecretName: x-api-key", isSecretName("x-api-key"));
check("isSecretName: client_secret", isSecretName("client_secret"));
check("isSecretName: refresh_token", isSecretName("refresh_token"));
check("isSecretName: password1 (digits dropped)", isSecretName("password1"));
check("isSecretName: passwordHash", isSecretName("passwordHash"));
check("isSecretName: Authorization", isSecretName("Authorization"));
check("isSecretName: not 'author'", !isSecretName("author"));
check("isSecretName: not 'tokenizer'", !isSecretName("tokenizer"));
check("isSecretName: not 'keyboard'", !isSecretName("keyboard"));
check("isSecretName: not bare 'key'", !isSecretName("key"));
check("isSecretName: not 'sidebar'", !isSecretName("sidebar"));
check("isSecretName: not 'name'", !isSecretName("name"));
check("isSecretValue: count under a secret name is shown", !isSecretValue("tokenCount", 42));
check("isSecretValue: otp number is hidden", isSecretValue("otp", 123456));
check("isSecretValue: empty string is not hidden", !isSecretValue("password", ""));
check("isSecretValue: '[hidden...' not re-hidden", !isSecretValue("password", "[hidden: x]"));
check("nameWords splits camel and snake", JSON.stringify(nameWords("sessionIdToken_v2")) === JSON.stringify(["session", "id", "token", "v"]));

// Known over-redaction (documented in the code as a choice): strings under a
// secret name are always hidden, even when they are counts.
check("(choice) string count under a secret name is hidden", /hidden/.test(redactString(`{"tokenCount":"42"}`)));

// ---------- hideJwts / cookie detection edge cases ----------
{
  const rng = makeRng(7);
  const t = jwt(rng);
  check("hideJwts keeps the text before the token", hideJwts(`x ${t}`).startsWith("x ") && !hideJwts(`x ${t}`).includes(t.slice(0, 25)));
  check("hideJwts on '-eyJ-eyJ' repeated is quick and unchanged-ish", (() => { const s = "-eyJ".repeat(200000); const t0 = Date.now(); hideJwts(s); return Date.now() - t0 < 3000; })());
  check("two cookies with odd names: no leak of the second", /hidden/.test(redactString("cart[12]=1; PHPSESSID=abcdef123; theme=dark")));
  check("looksLikeCookieString: one query-like pair is not a cookie", looksLikeCookieString("a=1&b=2") === false);
}

// ---------- JSON structure: randomized ----------
{
  const SECRET_KEYS = ["password", "token", "apiKey", "authToken", "sessionId", "secret", "csrf_token", "Authorization", "client_secret", "refreshToken", "jwt", "otp"];
  const BENIGN_KEYS = ["name", "title", "user", "email", "page", "items", "status", "createdAt", "note"];
  let bad = [];
  let total = 0;
  for (let seed = 1; seed <= 400; seed++) {
    const rng = makeRng(seed * 31 + 5);
    let id = 0;
    const secrets = [], benign = [];
    const gen = (depth) => {
      const o = {};
      const n = rng.int(1, 4);
      for (let i = 0; i < n; i++) {
        const r = rng();
        if (r < 0.35) {
          const k = rng.pick(SECRET_KEYS);
          const kk = `${k}${i}`; // unique key, same secret name
          if (rng() < 0.2) { const num = 8000000000 + (++id) * 7919 + rng.int(0, 999); o[kk] = num; secrets.push(String(num)); }
          else { const v = `SEC${++id}Z${rng.int(100000, 999999)}`; o[kk] = v; secrets.push(v); }
        } else if (r < 0.5 && depth > 0) {
          o[`obj${i}`] = gen(depth - 1);
        } else if (r < 0.6) {
          o[`list${i}`] = [`BEN${++id}`, `BEN${++id}`];
          benign.push(`BEN${id - 1}`, `BEN${id}`);
        } else {
          const v = `BEN${++id}`;
          o[rng.pick(BENIGN_KEYS) + i] = v;
          benign.push(v);
        }
      }
      return o;
    };
    const obj = gen(2);
    const text = JSON.stringify(obj, null, rng() < 0.5 ? 2 : 0);
    total++;
    const out = redactString(text);
    let parsed = null;
    try { parsed = JSON.parse(out); } catch {}
    const leak = secrets.find((s) => out.includes(s));
    const lost = benign.find((b) => !out.includes(b));
    if (!parsed) bad.push(`seed ${seed}: output is not valid JSON`);
    else if (leak) bad.push(`seed ${seed}: leaked ${leak}`);
    else if (lost) bad.push(`seed ${seed}: benign value ${lost} lost`);
  }
  check(`random JSON objects: secrets hidden, benign kept, output valid JSON (${total} docs)`, bad.length === 0, bad.slice(0, 3).join("; "));

  // Same documents through redactValue on the parsed structure.
  let badV = 0;
  for (let seed = 1; seed <= 200; seed++) {
    const rng = makeRng(9000 + seed);
    const doc = { [rng.pick(SECRET_KEYS)]: `VAL${seed}Q${rng.int(1000, 9999)}`, [rng.pick(BENIGN_KEYS)]: { inner: `KEEP${seed}`, [rng.pick(SECRET_KEYS)]: `HIDE${seed}Z${rng.int(100, 999)}` } };
    const s = JSON.stringify(redactValue(doc));
    if (s.includes(`VAL${seed}Q`) || s.match(new RegExp(`HIDE${seed}Z\\d`)) || !s.includes(`KEEP${seed}`)) badV++;
  }
  check("redactValue on random nested documents (200)", badV === 0, `${badV} failed`);
}

// ---------- randomized secrets embedded in prose ----------
{
  const rng = makeRng(2024);
  const wrappers = [
    (s) => `log: password=${s}`, (s) => `GET /x?token=${s} HTTP/1.1`, (s) => `url https://a.test/?auth_token=${s}&z=1`,
    (s) => `"apiKey": "${s}"`, (s) => `\n  authorization: ${s}\n`, (s) => `x-api-key=${s}`,
    (s) => `<input name="csrf_token" value="${s}">`, (s) => `Bearer ${s}`, (s) => `secret = '${s}'`,
  ];
  let miss = [];
  for (let i = 0; i < 400; i++) {
    const secret = `Sx${rng.int(100000, 999999)}Qq${rng.int(100, 999)}`;
    const wrap = rng.pick(wrappers)(secret);
    const prose = ["hello", "there", "see the docs", "page 2", "items: 3"][rng.int(0, 4)];
    const text = `${prose}\n${wrap}\n${prose}`;
    const out = redactTokens(text);
    if (out.includes(secret)) miss.push(wrap.slice(0, 50));
  }
  check(`randomized secrets in prose hidden (400 cases)`, miss.length === 0, `${miss.length} missed, e.g. ${JSON.stringify(miss.slice(0, 3))}`);
}

// ---------- error text ----------
eq("TypeError message keeps its name, hides the token",
  redactErrorText("TypeError: token=SECRETVAL9x failed"), "TypeError: token=[hidden] failed");
check("Error with a secret cookie string is hidden", !redactErrorText("Error: sessionid=SECRETVAL9x").includes("SECRETVAL9x"));
check("thrown cookie string (the value itself) is hidden", !redactErrorText("a=1; sessionid=SECRETVAL9x").includes("SECRETVAL9x"));
check("non-Error prefix still redacted", !redactErrorText("NotAnErrorMessage: password=SECRETVAL9x").includes("SECRETVAL9x"));

// ---------- known gaps (reported, see the summary) ----------
known("doubly escaped JSON pair in a string", !redactTokens(`{\\"d\\":\\"{\\\\\\"token\\\\\\":\\\\\\"${SEC}\\\\\\"}\\"}`).includes(SEC), redactTokens(`{\\"d\\":\\"{\\\\\\"token\\\\\\":\\\\\\"${SEC}\\\\\\"}\\"}`));
known("'password: value' in prose (not at a line start)", !redactTokens("Login failed for password: hunter2").includes("hunter2"), redactTokens("Login failed for password: hunter2"));
known("value with a space after password= is hidden whole", !redactTokens("password=correct horse battery").includes("horse"), redactTokens("password=correct horse battery"));
known("backslash inside an unquoted value", !redactTokens("password=abc\\def").includes("def"), redactTokens("password=abc\\def"));
known("header-style count under a secret name is hidden as a line (inconsistent with JSON numbers)", !/hidden/.test(redactTokens("tokenCount: 42")), redactTokens("tokenCount: 42"));

// ---------- large inputs: time ----------
{
  const MB = 3 * 1024 * 1024;
  const repeatTo = (unit, bytes = MB) => unit.repeat(Math.ceil(bytes / unit.length)).slice(0, bytes);
  const cases = [
    ["prose", repeatTo("the quick brown fox jumps over the lazy dog. ")],
    ["-eyJ run", repeatTo("-eyJ")],
    ["eyJ dotted", repeatTo("eyJabc.")],
    ["Bearer", repeatTo("Bearer ")],
    ["name=value", repeatTo("a=b; ")],
    ["JSON pair", repeatTo('"a":"')],
    ["escaped JSON pair", repeatTo('\\"a\\":\\"')],
    ["quoted name=", repeatTo('name="')],
    ["URL password", repeatTo("//a:")],
    ["header lines", repeatTo("x-token: y\n")],
    ["many quotes", repeatTo("\"'")],
    ["password=", repeatTo("password=")],
    ["cookie list", repeatTo("k=v;")],
    ["spaces", " ".repeat(MB)],
  ];
  for (const [name, s] of cases) {
    const t0 = Date.now();
    redactTokens(s);
    const ms = Date.now() - t0;
    check(`3 MB ${name}: redactTokens under 10 s`, ms < 10000, `${ms} ms`);
  }
  // Whole-document paths.
  const bigJson = JSON.stringify(Array.from({ length: 30000 }, (_, i) => ({ id: i, user: "u" + i, password: "P" + i, note: "x".repeat(20) })));
  const t1 = Date.now();
  const outJson = redactString(bigJson);
  const msJson = Date.now() - t1;
  let validBig = true;
  try { JSON.parse(outJson); } catch { validBig = false; }
  check("large JSON array (~2 MB): result is valid JSON", validBig && !outJson.includes('"P1"'), `${bigJson.length} chars`);
  check("large JSON array: under 10 s", msJson < 10000, `${msJson} ms`);
  const bigCookies = Array.from({ length: 200000 }, (_, i) => `c${i}=v${i}`).join("; ");
  const t2 = Date.now();
  const outC = redactString(bigCookies);
  check("3 MB cookie string hidden, under 10 s", outC.startsWith("[hidden") && Date.now() - t2 < 10000, `${Date.now() - t2} ms`);
}

done();
