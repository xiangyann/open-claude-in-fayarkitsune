// content.js on a small fake DOM: getRole, getAccessibleName, isInteractive,
// the accessibility tree (filters, depth, max_chars, hidden values, select
// options, ref_id), refs, findElements (word starts, filler and kind words,
// special characters, ranking, hidden matches), setFormValue per kind of
// field, textScroller and getPageTextScrolling's de-duplication.
import { check, same, show, done } from "../lib/common.mjs";
import { content, context, run } from "../lib/extension.mjs";

const HOOK = `
globalThis.__t = {
  getRole, getAccessibleName, isInteractive, isVisible, generateAccessibilityTree, findElements, setFormValue,
  getOrAssignRef, resolveRef, textScroller, getPageTextScrolling, pageTextSource, isSensitiveField,
};
})();
`;
const SOURCE = content.replace(/\}\)\(\);\s*$/, HOOK);
if (SOURCE === content) throw new Error("content.js no longer ends with })();");

// ---------------------------------------------------------------- a small DOM
let currentDoc = null;
function matchOne(el, s) {
  if (s === "*") return true;
  if (s === ":disabled") return !!el.disabled;
  if (s === "label[for]") return el.localName === "label" && "for" in el.attrs;
  const lf = /^label\[for="(.*)"\]$/.exec(s);
  if (lf) return el.localName === "label" && el.attrs.for === lf[1];
  if (/^[a-z][a-z0-9-]*$/.test(s)) return el.localName === s;
  return false;
}
class FakeElement {
  constructor(tag, attrs = {}, kids = [], props = {}) {
    this.nodeType = 1;
    this.localName = tag;
    this.tagName = tag.toUpperCase();
    this.attrs = { ...attrs };
    this.childNodes = [];
    this.parentElement = null;
    this.onclick = null;
    this.shadowRoot = null;
    this.events = [];
    const { style, rect, ...rest } = props;
    this.style_ = { display: "block", visibility: "visible", position: "static", overflowY: "visible", paddingLeft: "0", paddingTop: "0", ...(style || {}) };
    this.rect = rect || { x: 10, y: 10, width: 100, height: 20 };
    Object.assign(this, rest);
    for (const k of kids) this.append(k);
  }
  append(k) {
    const node = typeof k === "string" ? { nodeType: 3, data: k } : k;
    node.parentElement = this;
    this.childNodes.push(node);
    return this;
  }
  get children() { return this.childNodes.filter((n) => n.nodeType === 1); }
  get id() { return this.attrs.id || ""; }
  get htmlFor() { return this.attrs.for || ""; }
  getAttribute(n) { return n in this.attrs ? String(this.attrs[n]) : null; }
  get textContent() { return this.childNodes.map((n) => (n.nodeType === 3 ? n.data : n.textContent)).join(""); }
  set textContent(v) { this.childNodes = [{ nodeType: 3, data: String(v), parentElement: this }]; }
  shown() {
    for (let n = this; n; n = n.parentElement) if (n.style_?.display === "none") return false;
    return true;
  }
  get offsetParent() { return this.shown() && this.style_.position !== "fixed" ? {} : null; }
  get tabIndex() { return "tabindex" in this.attrs ? Number(this.attrs.tabindex) : ["a", "button", "input", "select", "textarea"].includes(this.localName) ? 0 : -1; }
  get contentEditable() { return this.attrs.contenteditable === "true" ? "true" : "inherit"; }
  get isContentEditable() {
    for (let n = this; n; n = n.parentElement) if (n.attrs?.contenteditable === "true") return true;
    return false;
  }
  descendants() {
    const out = [];
    for (const c of this.children) out.push(c, ...c.descendants());
    return out;
  }
  querySelectorAll(sel) { return this.descendants().filter((e) => e.matches(sel)); }
  querySelector(sel) { return this.querySelectorAll(sel)[0] || null; }
  matches(sel) { return sel.split(",").map((s) => s.trim()).some((s) => matchOne(this, s)); }
  closest(sel) {
    for (let n = this; n && n.nodeType === 1; n = n.parentElement) if (n.matches(sel)) return n;
    return null;
  }
  get isConnected() { return !this.detached; }
  getRootNode() { return currentDoc; }
  getBoundingClientRect() { return { ...this.rect, left: this.rect.x, top: this.rect.y, right: this.rect.x + this.rect.width, bottom: this.rect.y + this.rect.height }; }
  scrollIntoView() { this.events.push("scrollIntoView"); }
  dispatchEvent(e) { this.events.push(e.type); return true; }
  get classList() { return (this.attrs.class || "").split(/\s+/).filter(Boolean); }
  remove() {}
}
class FakeInput extends FakeElement {
  constructor(attrs = {}, props = {}) {
    const { value = "", sanitize, ...rest } = props;
    super("input", attrs, [], { checked: false, readOnly: false, disabled: false, ...rest });
    this.sanitize = sanitize || ((v) => v);
    this._value = value;
  }
  get type() { return (this.attrs.type || "text").toLowerCase(); }
  get value() { return this._value; }
  set value(v) { this._value = this.sanitize(String(v)); }
  click() {
    this.events.push("click");
    if (this.locked) return;
    if (this.type === "checkbox") this.checked = !this.checked;
    else if (this.type === "radio") this.checked = true;
  }
}
class FakeTextArea extends FakeElement {
  constructor(attrs = {}, props = {}) {
    const { value = "", ...rest } = props;
    super("textarea", attrs, [], { readOnly: false, disabled: false, ...rest });
    this._value = value;
  }
  get type() { return "textarea"; }
  get value() { return this._value; }
  set value(v) { this._value = String(v); }
}
class FakeOption extends FakeElement {
  constructor(value, text, props = {}) {
    super("option", {}, [text], { disabled: false, ...props });
    this.value = value;
    this._selected = !!props.selected;
  }
  get selected() { return this._selected; }
  set selected(v) {
    if (v && this.parentElement && !this.parentElement.multiple) for (const o of this.parentElement.options) o._selected = false;
    this._selected = !!v;
  }
}
class FakeSelect extends FakeElement {
  constructor(attrs, options, props = {}) { super("select", attrs, options, { disabled: false, multiple: false, ...props }); }
  get options() { return this.children.filter((c) => c.localName === "option"); }
  get selectedOptions() { return this.options.filter((o) => o.selected); }
  get type() { return this.multiple ? "select-multiple" : "select-one"; }
}
const E = (tag, attrs, kids, props) => new FakeElement(tag, attrs, kids, props);
const hidden = { style: { display: "none" } };

function world(body, { frameId = 0, title = "T", inner = [1000, 800], htmlProps = {} } = {}) {
  const html = new FakeElement("html", {}, [body], htmlProps);
  const doc = {
    body,
    documentElement: html,
    scrollingElement: html,
    title,
    hidden: false,
    querySelectorAll: (s) => html.querySelectorAll(s),
    querySelector: (s) => html.querySelector(s),
    getElementById: (id) => html.descendants().find((e) => e.id === id) || null,
    elementFromPoint: () => null,
    addEventListener() {},
  };
  currentDoc = doc;
  const ctx = context({
    WeakRef,
    MutationObserver: class { observe() {} },
    location: { href: "https://example.com/page" },
    chrome: { runtime: { getFrameId: () => frameId, onMessage: { addListener() {} }, sendMessage: async () => {} } },
    getComputedStyle: (el) => (el.shown() ? el.style_ : { ...el.style_, display: "none" }),
    CSS: { escape: (s) => s },
    HTMLInputElement: FakeInput,
    HTMLTextAreaElement: FakeTextArea,
    Event: class { constructor(type, init) { this.type = type; Object.assign(this, init); } },
    requestAnimationFrame: (fn) => setTimeout(fn, 0),
    performance,
  });
  ctx.window = ctx;
  ctx.addEventListener = () => {};
  ctx.document = doc;
  ctx.innerWidth = inner[0];
  ctx.innerHeight = inner[1];
  ctx.scrollX = 0;
  ctx.scrollY = 0;
  run(ctx, SOURCE, "content.js");
  return { ctx, t: ctx.__t, doc, html };
}
const thrown = (fn) => { try { fn(); return null; } catch (e) { return e; } };

// ---------------------------------------------------------------- isSensitiveField
{
  const { t } = world(E("body"));
  const field = (attrs) => Object.assign(new FakeInput(attrs), { matches: () => true, name: attrs.name });
  const secret = ["user_password", "loginPassword", "userpassword", "password2", "otp_code", "OTPCode", "cvv2", "pin_code", "PIN", "one-time-code", "securityCode", "card_number", "cardNumber", "ssn", "passwd"];
  const missed = secret.filter((name) => !t.isSensitiveField(field({ type: "text", name })) || !t.isSensitiveField(field({ type: "text", id: name })));
  check("isSensitiveField: by name or id, however the words are joined", missed.length === 0, missed.join());
  const plain = ["name", "city", "compass", "shipping", "opinion", "spinner", "passenger", "discountCode", "address2", "q"];
  const wrong = plain.filter((name) => t.isSensitiveField(field({ type: "text", name })));
  check("isSensitiveField: not other words those are part of", wrong.length === 0, wrong.join());
  const codes = ["otc", "code", "Code", "Enter Code", "totp", "mfaToken", "2fa", "verificationCode", "login_code", "ccnumber", "cc-num", "card_no", "contraseña", "Mot de passe", "Passwort", "Código de verificación", "密碼", "验证码", "パスワード", "인증번호", "Пароль", "Hasło"];
  const open = codes.filter((name) => !t.isSensitiveField(field({ type: "text", name, placeholder: name })));
  check("isSensitiveField: codes and card numbers by their usual names, and in other languages", open.length === 0, open.join());
  const others = ["postalCode", "zip_code", "countryCode", "promo code", "couponCode", "languageCode", "code_language", "Keyboard", "discard", "postcard", "barcode"];
  const shut = others.filter((name) => t.isSensitiveField(field({ type: "text", name, placeholder: name })));
  check("isSensitiveField: not other codes", shut.length === 0, shut.join());
  const holding = (value, name = "ref") => t.isSensitiveField(Object.assign(field({ type: "text", name }), { value }));
  check("isSensitiveField: a card's number, wherever it's typed; not any long number", holding("4111 1111 1111 1111") && holding("5500-0000-0000-0004") && !holding("4111 1111 1111 1112") && !holding("1234567890"));
  check("isSensitiveField: a checkbox isn't", !t.isSensitiveField(field({ type: "checkbox", name: "one-time" })));
}

// ---------------------------------------------------------------- getRole / isInteractive
{
  const { t } = world(E("body"));
  const R = (el) => t.getRole(el);
  const inputs = { checkbox: "checkbox", radio: "radio", range: "slider", submit: "button", reset: "button", button: "button", search: "searchbox", number: "spinbutton", email: "textbox", password: "textbox", CHECKBOX: "checkbox" };
  const wrong = Object.entries(inputs).filter(([type, role]) => R(new FakeInput({ type })) !== role);
  check("getRole: input types", wrong.length === 0 && R(new FakeInput()) === "textbox", show(wrong));
  check("getRole: tags; explicit role wins; plain div -> null", R(E("a")) === "link" && R(E("h4")) === "heading" && R(E("section")) === "region" && R(E("summary")) === "button" && R(E("div", { role: "tab" })) === "tab" && R(new FakeInput({ type: "checkbox", role: "switch" })) === "switch" && R(E("div")) === null);
  const I = (el) => t.isInteractive(el);
  check("isInteractive: controls, ARIA roles, tabindex, onclick, contenteditable", I(E("button")) && I(E("details")) && I(E("div", { role: "option" })) && I(E("div", { tabindex: "0" })) && I(E("div", { onclick: "go()" })) && I(E("div", { contenteditable: "true" })) && I(E("span", {}, [], { onclick: () => {} })));
  check("isInteractive: plain elements, tabindex -1, other roles -> no", !I(E("div")) && !I(E("div", { tabindex: "-1" })) && !I(E("div", { role: "presentation" })) && !I(E("p")));
}

// ---------------------------------------------------------------- getAccessibleName
{
  const labelled = new FakeInput({ id: "em" });
  const wrapped = new FakeInput();
  const body = E("body", {}, [
    E("span", { id: "l1" }, ["First"]), E("span", { id: "l2" }, ["  Second "]),
    E("label", { for: "em" }, [" E-mail "]), labelled,
    E("label", {}, ["Wrapped ", wrapped]),
  ]);
  const { t } = world(body);
  const N = (el) => t.getAccessibleName(el);
  check("name: aria-label first, whitespace collapsed", N(E("button", { "aria-label": "  Save \n  file ", title: "x" }, ["text"])) === "Save file");
  check("name: aria-labelledby, several ids, missing ones skipped", N(E("div", { "aria-labelledby": "l1 nope l2" })) === "First Second");
  check("name: aria-labelledby all missing -> falls through", N(E("div", { "aria-labelledby": "nope", title: "T1" })) === "T1");
  check("name: placeholder > title > alt", N(new FakeInput({ placeholder: "Find", title: "t" })) === "Find" && N(E("img", { title: "t", alt: "a" })) === "t" && N(E("img", { alt: "a" })) === "a");
  check("name: a whitespace-only placeholder is skipped", N(E("img", { placeholder: "  ", alt: "pic" })) === "pic");
  check("name: <label for> and a wrapping <label>", N(labelled) === "E-mail" && N(wrapped) === "Wrapped", `${N(labelled)} | ${N(wrapped)}`);
  check("name: leaf-ish text (button, td, span), not a div's; 200+ chars -> none", N(E("button", {}, [" Buy "])) === "Buy" && N(E("td", {}, ["c"])) === "c" && N(E("div", {}, ["x"])) === "" && N(E("button", {}, ["y".repeat(200)])) === "");
  // ARIA: an aria-label of only whitespace is no label (accname: empty after trimming).
  const ws = new FakeInput({ "aria-label": "   ", placeholder: "Search the site" });
  check("name: an aria-label of only spaces doesn't hide the placeholder", N(ws) === "Search the site", JSON.stringify(N(ws)));
  const wsButton = E("button", { "aria-label": " " }, ["Send"]);
  check("name: an aria-label of only spaces doesn't hide a button's text", N(wsButton) === "Send", JSON.stringify(N(wsButton)));
}

// ---------------------------------------------------------------- refs
{
  const a = E("button", {}, ["A"]);
  const { t } = world(E("body", {}, [a]), { frameId: 3 });
  const r1 = t.getOrAssignRef(a);
  check("refs: a frame's ref names the frame; the same element keeps its ref", /^ref_f3_[a-z0-9]{1,4}_1$/.test(r1) && t.getOrAssignRef(a) === r1 && t.resolveRef(r1) === a, r1);
  check("refs: unknown refs -> null", t.resolveRef("ref_zz_99") === null && t.resolveRef(undefined) === null && t.resolveRef("") === null);
  const odd = ["constructor", "toString", "__proto__", "hasOwnProperty"];
  const res = odd.map((r) => { const e = thrown(() => t.resolveRef(r)); return e ? `${r}: ${e.constructor.name}: ${e.message}` : t.resolveRef(r) === null ? null : `${r}: ${t.resolveRef(r)}`; }).filter(Boolean);
  check("refs: names of Object.prototype properties ('constructor', 'toString', ...) are unknown refs -> null, not a TypeError", res.length === 0, res.join("; "));
  const tree = thrown(() => t.generateAccessibilityTree({ ref_id: "constructor" }));
  check("read_page ref_id 'constructor' -> the 'no longer on the page' error (the listener doesn't catch a throw)", !tree, tree && `${tree.constructor.name}: ${tree.message}`);
}

// ---------------------------------------------------------------- the accessibility tree
{
  const sel = new FakeSelect({}, [new FakeOption("r", " Red "), new FakeOption("g", "Green", { selected: true })]);
  const pw = new FakeInput({ type: "password", placeholder: "Password" }, { value: "hunter2" });
  const cc = new FakeInput({ autocomplete: "billing cc-number", placeholder: "Card" }, { value: "4111111111111111" });
  const otp = new FakeInput({ autocomplete: "one-time-code", "aria-label": "Code" }, { value: "123456" });
  const plain = new FakeInput({ placeholder: "Name" }, { value: "Ada" });
  const file = new FakeInput({ type: "file", "aria-label": "Upload" }, hidden);
  const deep = E("button", {}, ["Deep"]);
  const nav = E("nav", { "aria-label": "Main" }, [E("ul", {}, [E("li", {}, [E("a", { href: "/x" }, ["Home"], { href: "https://example.com/x" })])])]);
  const body = E("body", {}, [
    E("h1", {}, ["Title"]),
    E("div", {}, [E("div", {}, [E("button", { "aria-expanded": "false" }, ["Go"])])]),
    pw, cc, otp, plain, sel, file,
    E("div", {}, [E("button", {}, ["Hidden one"])], hidden),
    E("script", {}, ["var secret = 1;"]),
    nav,
    E("section", { "aria-label": "S" }, [E("article", { "aria-label": "A" }, [E("div", { role: "group", "aria-label": "G" }, [deep])])]),
    E("button", { disabled: "" }, ["Off"], { disabled: true }),
  ]);
  const { t } = world(body);
  const tree = t.generateAccessibilityTree({});
  const line = (re) => tree.split("\n").find((l) => re.test(l)) || "";
  check("tree: heading at the top level, unnamed divs left out (button not indented)", /^heading "Title" \[ref_[a-z0-9]+_\d+\]$/.test(line(/Title/)) && /^button "Go" \[ref_\w+\] expanded=false$/.test(line(/"Go"/)), tree);
  check("tree: a password's value hidden", line(/Password/).includes('value="[hidden]"') && !tree.includes("hunter2"), line(/Password/));
  check("tree: card numbers and one-time codes hidden (autocomplete tokens)", !tree.includes("4111111111111111") && !tree.includes("123456") && line(/"Card"/).includes('value="[hidden]"'), tree);
  check("tree: other values shown, with the input type", line(/"Name"/).endsWith('value="Ada" type="text"'), line(/"Name"/));
  check("tree: select options, the selected one starred, text trimmed", line(/^combobox/).endsWith('options=[ r="Red", *g="Green"]'), line(/^combobox/));
  check("tree: a hidden file input listed, marked hidden", line(/"Upload"/).endsWith(' type="file" hidden'), line(/"Upload"/));
  check("tree: hidden elements and scripts left out", !tree.includes("Hidden one") && !tree.includes("secret"));
  check("tree: nesting indents; a link's href", /^navigation "Main"/.test(line(/navigation/)) && /^  list/.test(line(/^ *list/)) && /^    listitem "Home"/.test(line(/listitem/)) && /^      link "Home" \[ref_\w+\] href="https:\/\/example.com\/x"$/.test(line(/link/)), tree);
  check("tree: disabled noted", line(/"Off"/).endsWith(" disabled"));
  const shallow = t.generateAccessibilityTree({ depth: 1 });
  check("tree: depth 1 -> 2 levels shown, deeper left out with a note", shallow.includes('region "S"') && shallow.includes('article "A"') && !shallow.includes('group "G"') && !shallow.includes('"Deep"') && shallow.endsWith("... (deeper elements left out: use a larger depth, or ref_id to read one part of the page)\n"), shallow);
  const inter = t.generateAccessibilityTree({ filter: "interactive" });
  check("tree: interactive filter -> controls only, flat", !inter.includes("heading") && !inter.includes("navigation") && inter.includes('button "Go"') && inter.includes('link "Home"') && inter.includes('textbox "Name"'), inter);
  const cut = t.generateAccessibilityTree({ max_chars: 30 });
  check("tree: max_chars cuts with a note", cut.startsWith(tree.slice(0, 30)) && cut.endsWith("\n... (truncated: use a smaller depth, or ref_id to read one part of the page)"), cut);
  const ref = /\[(ref_\w+)\]/.exec(line(/navigation/))[1];
  const part = t.generateAccessibilityTree({ ref_id: ref });
  check("tree: ref_id -> that element and what's under it", part.startsWith('navigation "Main"') && !part.includes("Title") && part.includes('link "Home"'), part);
  check("tree: unknown ref_id -> error", same(t.generateAccessibilityTree({ ref_id: "ref_no_1" }), { error: 'ref_id "ref_no_1" is no longer on the page. Use read_page or find again.' }));
  nav.detached = true;
  check("tree: a ref_id no longer connected -> error", t.generateAccessibilityTree({ ref_id: ref }).error?.includes("no longer on the page"));
  nav.detached = false;
}

// ---------------------------------------------------------------- findElements
{
  const search = new FakeInput({ type: "search", placeholder: "Search products" });
  const buy = E("button", {}, [E("span", {}, ["Buy now"])]);
  const body = E("body", {}, [
    E("div", {}, ["Picture frame gallery"]),
    search,
    E("p", {}, ["search results below"]),
    buy,
    E("span", {}, ["C++ (beta) release"]),
    E("button", {}, ["Search"]),
    new FakeInput({ type: "file", "aria-label": "Upload photo" }, hidden),
    E("a", { href: "#" }, ["Far away link"], { rect: { x: 10, y: 5000, width: 50, height: 10 } }),
  ]);
  const { t } = world(body);
  const F = (q) => t.findElements(q);
  const names = (r) => r.found.map((f) => f.name);
  check("find: a word matches at a word start ('me' doesn't find 'frame')", F("me").found.length === 0 && names(F("frame")).includes("Picture frame gallery"));
  check("find: 'search' finds the searchbox by role/placeholder", names(F("search")).includes("Search products"));
  const sb = F("the search box");
  check("find: filler words dropped, kind words only rank ('the search box' -> anything with 'search')", sb.found.length === 3 && sb.tier === 1 && sb.found[0].name === "Search products", show(sb.found.map((f) => [f.name, f.score])));
  const sbtn = F("search button");
  check("find: 'search button' -> the Search button first (more words), then the rest", sbtn.found[0].name === "Search" && sbtn.found[0].role === "button" && sbtn.found[0].score === 2, show(sbtn.found.map((f) => [f.name, f.score])));
  const b = F("buy");
  check("find: text inside a button is that button (the span isn't listed)", b.found.length === 1 && b.found[0].role === "button" && b.found[0].name === "Buy now", show(b.found));
  check("find: regex characters in the query are literal", names(F("c++ (beta)")).includes("C++ (beta) release") && !thrown(() => F("a[b")) && !thrown(() => F("(")) && !thrown(() => F("\\")));
  const up = F("upload");
  check("find: a hidden file input -> listed, hidden: true, no offscreen", up.found.length === 1 && up.found[0].hidden === true && up.found[0].offscreen === false, show(up.found));
  const far = F("far");
  check("find: below the viewport -> offscreen", far.found[0]?.offscreen === true && same(far.found[0].coordinates, [35, 5005]), show(far.found));
  check("find: only filler words -> searched as typed", !thrown(() => F("the")));
  // Visible match with some of the words, hidden match with all of them.
  const email = new FakeInput({ type: "email", placeholder: "Email" });
  const w2 = world(E("body", {}, [email, E("div", {}, [E("span", {}, ["Enter your email address"])], hidden)]));
  const em = w2.t.findElements("email address");
  check("find: a hidden element with all the words doesn't hide the visible one with some (tier from visible results)", em.found.length === 1 && em.found[0].name === "Email", show(em));
  // At most 20, then more.
  const w3 = world(E("body", {}, Array.from({ length: 25 }, (_, i) => E("button", {}, [`Item ${i}`]))));
  const many = w3.t.findElements("item");
  check("find: at most 20 results, more: true", many.found.length === 20 && many.more === true);
}

// ---------------------------------------------------------------- setFormValue
{
  const text = new FakeInput({ placeholder: "Name" }, { value: "old" });
  const ro = new FakeInput({}, { readOnly: true });
  const dis = new FakeInput({}, { disabled: true });
  const file = new FakeInput({ type: "file" });
  const num = new FakeInput({ type: "number" }, { value: "5", sanitize: (v) => (v === "" || Number.isFinite(Number(v)) ? v : "") });
  const date = new FakeInput({ type: "date" }, { value: "2024-01-02", sanitize: (v) => (/^\d{4}-\d{2}-\d{2}$/.test(v) ? v : "") });
  const range = new FakeInput({ type: "range", min: "0", max: "100" }, { value: "50", sanitize: (v) => String(Math.min(100, Math.max(0, Number.isFinite(Number(v)) ? Number(v) : 50))) });
  const area = new FakeTextArea({}, { value: "" });
  const sel = new FakeSelect({}, [new FakeOption("us", "United States"), new FakeOption("fr", "France", { selected: true }), new FakeOption("xx", "Closed", { disabled: true })]);
  const cb = new FakeInput({ type: "checkbox" });
  const radio = new FakeInput({ type: "radio" });
  const radioOn = new FakeInput({ type: "radio" }, { checked: true });
  const lockedCb = new FakeInput({ type: "checkbox" }, { locked: true });
  const ce = E("div", { contenteditable: "true" }, ["old text"]);
  const plainDiv = E("div", {}, ["nothing"]);
  const inner = new FakeInput({}, { value: "" });
  const label = E("label", {}, ["Inner ", inner]);
  const gone = new FakeInput({}, { detached: true });
  const all = [text, ro, dis, file, num, date, range, area, sel, cb, radio, radioOn, lockedCb, ce, plainDiv, label, gone];
  const { t } = world(E("body", {}, all.filter((e) => e !== inner)));
  const ref = (el) => t.getOrAssignRef(el);
  const S = (el, v) => t.setFormValue(ref(el), v);
  let r = S(text, "Ada Lovelace");
  check("form: text input set, input + change fired, scrolled into view", same(r, { success: true, value: "Ada Lovelace" }) && text.value === "Ada Lovelace" && same(text.events, ["scrollIntoView", "input", "change"]), show([r, text.events]));
  check("form: an empty value clears the field", same(S(text, ""), { success: true, value: "" }));
  check("form: read-only / disabled / file refused", S(ro, "x").error === "This <input> is read-only." && S(dis, "x").error === "This <input> is disabled." && /file_upload/.test(S(file, "x").error));
  r = S(num, "abc");
  check("form: a number field refusing 'abc' -> error with the format, old value kept", r.error === 'This number field didn\'t accept "abc" (it takes a number), and it was left as it was.' && num.value === "5", show(r));
  r = S(date, "13/45/2024");
  check("form: a date field refusing a value -> says yyyy-mm-dd, value restored", /\(it takes yyyy-mm-dd\)/.test(r.error || "") && date.value === "2024-01-02", show(r));
  check("form: a value the field takes as is", same(S(date, "2025-06-30"), { success: true, value: "2025-06-30" }));
  r = S(range, "150");
  check("form: a value the field changed (a range clamps 150 to 100) says so", r.success === true && r.value === "100" && r.adjusted === true && r.clamped === true, show(r));
  const reset = new FakeInput({ type: "number" }, { value: "5", sanitize: () => "0" });
  const w3 = world(E("body", {}, [reset])).t;
  r = w3.setFormValue(w3.getOrAssignRef(reset), "250");
  check("form: a number the page replaced isn't one kept in range", r.adjusted === true && !r.clamped, show(r));
  check("form: textarea", same(S(area, "line1\nline2"), { success: true, value: "line1\nline2" }));
  r = S(sel, "us");
  check("form: select by value, the other option deselected", same(r, { success: true, value: "us" }) && sel.options[1].selected === false, show(r));
  check("form: select by its text", same(S(sel, "France"), { success: true, value: "fr" }));
  r = S(sel, "Germany");
  check("form: select with no such option -> error listing options, unchanged", r.error === 'This <select> has no option "Germany", and it was left as it was. Its options: "United States", "France", "Closed".' && sel.selectedOptions[0].value === "fr", show(r));
  const many = new FakeSelect({}, [new FakeOption("all", "All", { selected: true }), new FakeOption("t", "Tokyo"), new FakeOption("o", "Oslo"), new FakeOption("r, s", "Both")], { multiple: true });
  const w2 = world(E("body", {}, [many])).t;
  const chosen = (v) => [w2.setFormValue(w2.getOrAssignRef(many), v, true, true), many.selectedOptions.map((o) => o.value)];
  check("form: a profile's other value for a list that takes several: all its choices, by value or text", same(chosen("t")[1], ["t"]) && same(chosen("Tokyo, o")[1], ["t", "o"]) && same(chosen("r, s")[1], ["r, s"]), show(chosen("t, o")));
  check("form: ... one it doesn't have: an error, left as it was", /can't have option "Rome"/.test(chosen("Rome, t")[0].error) && same(many.selectedOptions.map((o) => o.value), ["t", "o"]), show(chosen("Rome")));
  check("form: a disabled option refused", S(sel, "xx").error === 'Option "xx" is disabled.');
  check("form: checkbox true/yes/1/' ON ' check, false/off/0/no uncheck", same(S(cb, true), { success: true, checked: true }) && same(S(cb, " ON "), { success: true, checked: true }) && same(S(cb, "no"), { success: true, checked: false }) && same(S(cb, 1), { success: true, checked: true }) && same(S(cb, "0"), { success: true, checked: false }));
  const clicks = cb.events.filter((e) => e === "click").length;
  check("form: checkbox clicked only when it changes (4 changes of 5 -> 4 clicks)", clicks === 4, String(clicks));
  check("form: checkbox with 'maybe' -> error, unchanged", S(cb, "maybe").error === 'Use true or false for a checkbox, not "maybe".' && cb.checked === false);
  check("form: radio checked by 'true'; a checked radio can't be unchecked", same(S(radio, "true"), { success: true, checked: true }) && S(radioOn, "false").error === "A radio button can't be unchecked: choose another one of its group." && radioOn.checked);
  check("form: a page that keeps the checkbox -> error", S(lockedCb, "true").error === "The page kept this checkbox unchecked.");
  const proto = ["constructor", "toString", "valueOf", "__proto__"].map((v) => { cb.checked = false; const res = S(cb, v); return { v, res, toggled: cb.checked !== false }; });
  const badProto = proto.filter((p) => p.toggled || !/^Use true or false/.test(p.res.error || ""));
  check("form: checkbox with 'constructor' / 'toString' / ... -> 'use true or false', checkbox untouched", badProto.length === 0, show(badProto.map((p) => [p.v, p.res, p.toggled])));
  check("form: contenteditable -> its text replaced", same(S(ce, "new"), { success: true, value: "new" }) && ce.textContent === "new");
  check("form: not a field -> error", S(plainDiv, "x").error === "<div> isn't a form field, and has none inside: click it and use type, if it takes text.");
  check("form: a label's field is set", same(S(label, "via label"), { success: true, value: "via label" }) && inner.value === "via label");
  check("form: an element no longer on the page", /no longer on the page/.test(S(gone, "x").error));
}

// ---------------------------------------------------------------- textScroller / getPageTextScrolling
{
  // The page itself doesn't scroll; a list inside the content does; a small code block hides more but is too small.
  const code = E("pre", {}, ["code"], { clientHeight: 50, clientWidth: 600, scrollHeight: 90000, style: { overflowY: "auto" } });
  const visibleOverflow = E("div", {}, ["v"], { clientHeight: 500, clientWidth: 800, scrollHeight: 50000, style: { overflowY: "visible" } });
  const list = E("div", {}, ["list"], { clientHeight: 600, clientWidth: 800, scrollHeight: 5000, style: { overflowY: "auto" } });
  const main = E("main", {}, [code, visibleOverflow, list], { clientHeight: 800, clientWidth: 1000, scrollHeight: 800 });
  const { t, doc } = world(E("body", {}, [main], { clientHeight: 800, clientWidth: 1000, scrollHeight: 800 }), { htmlProps: { clientHeight: 800, clientWidth: 1000, scrollHeight: 800 } });
  check("textScroller: the box that scrolls and hides the most (not a small one, not overflow: visible)", t.textScroller(main) === list);
  doc.scrollingElement.scrollHeight = 9000;
  check("textScroller: the page when it hides more", t.textScroller(main) === doc.scrollingElement);
}
{
  // A page that only renders the lines on screen (a virtual list): lines i..i+8 at scrollY = 100 i.
  const lineCount = 30;
  const source = E("article", {});
  const w = world(E("body", {}, [source]), { inner: [1000, 800], htmlProps: { clientHeight: 800, clientWidth: 1000, scrollHeight: lineCount * 100 } });
  const maxY = lineCount * 100 - 800;
  let scrolls = 0;
  w.ctx.scrollY = 500;
  w.ctx.scrollTo = (x, y) => { scrolls++; w.ctx.scrollY = Math.max(0, Math.min(maxY, y)); };
  Object.defineProperty(source, "childNodes", {
    get() {
      const first = Math.floor(w.ctx.scrollY / 100);
      const out = [];
      for (let i = first; i < Math.min(lineCount, first + 8); i++) out.push(E("p", {}, [`Line ${i}`]), E("p", {}, ["Reply"]));
      return out;
    },
    set() {},
  });
  const out = JSON.parse(await w.t.getPageTextScrolling({}));
  const lines = out.text.split("\n");
  const expect = Array.from({ length: lineCount }, (_, i) => `Line ${i}`);
  check("getPageTextScrolling: every line once, in order (a virtual list read screen by screen)", same(lines.filter((l) => l.startsWith("Line")), expect), show(lines.slice(0, 12)));
  check("getPageTextScrolling: repeated lines shown once", lines.filter((l) => l === "Reply").length === 1);
  check("getPageTextScrolling: reached the end; screens counted; scrolled back to where it was", out.reachedEnd === true && out.screens >= 3 && out.screens <= 6 && w.ctx.scrollY === 500, show({ screens: out.screens, reachedEnd: out.reachedEnd, y: w.ctx.scrollY }));
  check("getPageTextScrolling: source and url", out.sourceTag === "article" && out.url === "https://example.com/page");
}

done();
