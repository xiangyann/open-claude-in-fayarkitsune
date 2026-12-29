// Tests for extension/lib/keys.js: named keys, combos, modifiers, codes and
// keyCodes. Expected values are written from the US layout and the comments
// in keys.js.
import { check, eq, done } from "../lib/common.mjs";
import { loadLibs } from "../lib/extension.mjs";

const ctx = loadLibs(["keys.js"], `this.api = { namedKey, keyForChar, shiftedChar, parseKeyCombo, modifierBits, KEY_NUMBERS, MODIFIERS };`);
const { namedKey, keyForChar, shiftedChar, parseKeyCombo, modifierBits, KEY_NUMBERS } = ctx.api;

const plain = (x) => JSON.parse(JSON.stringify(x));
const combo = (s) => plain(parseKeyCombo(s));
const info = (c) => plain(keyForChar(c));

// ---- named keys and their keyCodes ----
const named = [
  ["Backspace", 8], ["Tab", 9], ["Enter", 13], ["Escape", 27], [" ", 32],
  ["PageUp", 33], ["PageDown", 34], ["End", 35], ["Home", 36],
  ["ArrowLeft", 37], ["ArrowUp", 38], ["ArrowRight", 39], ["ArrowDown", 40],
  ["Insert", 45], ["Delete", 46],
];
for (const [k, code] of named) {
  const got = plain(namedKey(k));
  eq(`namedKey(${JSON.stringify(k)}) keyCode ${code}`, got, { key: k, code: k === " " ? "Space" : k, keyCode: code });
}
for (let n = 1; n <= 12; n++) {
  eq(`F${n} keyCode ${111 + n}`, plain(namedKey(`F${n}`)), { key: `F${n}`, code: `F${n}`, keyCode: 111 + n });
}
check("F13 is not a named key", namedKey("F13") === null);
check("namedKey is case-insensitive", plain(namedKey("eNtEr")).key === "Enter" && plain(namedKey("PAGEDOWN")).key === "PageDown");
check("namedKey('') is null", namedKey("") === null);
check("namedKey('nope') is null", namedKey("nope") === null);

// Aliases.
const aliases = { space: " ", return: "Enter", esc: "Escape", del: "Delete", up: "ArrowUp", down: "ArrowDown", left: "ArrowLeft", right: "ArrowRight", pgup: "PageUp", pgdn: "PageDown" };
for (const [a, k] of Object.entries(aliases)) {
  check(`alias ${a} -> ${k}`, plain(namedKey(a))?.key === k, JSON.stringify(namedKey(a)));
}

// ---- parseKeyCombo: documented combos ----
const cases = [
  ["Enter", { key: "Enter", code: "Enter", keyCode: 13, modifiers: 0 }],
  ["return", { key: "Enter", code: "Enter", keyCode: 13, modifiers: 0 }],
  ["esc", { key: "Escape", code: "Escape", keyCode: 27, modifiers: 0 }],
  ["space", { key: " ", code: "Space", keyCode: 32, modifiers: 0 }],
  ["Tab", { key: "Tab", code: "Tab", keyCode: 9, modifiers: 0 }],
  ["F5", { key: "F5", code: "F5", keyCode: 116, modifiers: 0 }],
  ["ctrl+a", { key: "a", code: "KeyA", keyCode: 65, modifiers: 2 }],
  ["Ctrl+A", { key: "a", code: "KeyA", keyCode: 65, modifiers: 2 }],
  ["control+c", { key: "c", code: "KeyC", keyCode: 67, modifiers: 2 }],
  ["shift+a", { key: "A", code: "KeyA", keyCode: 65, modifiers: 8 }],
  ["shift+1", { key: "!", code: "Digit1", keyCode: 49, modifiers: 8 }],
  ["shift+/", { key: "?", code: "Slash", keyCode: 191, modifiers: 8 }],
  ["ctrl+/", { key: "/", code: "Slash", keyCode: 191, modifiers: 2 }],
  ["+", { key: "+", code: "Equal", keyCode: 61, modifiers: 8 }],
  ["ctrl++", { key: "+", code: "Equal", keyCode: 61, modifiers: 10 }],
  ["ctrl+=", { key: "=", code: "Equal", keyCode: 61, modifiers: 2 }],
  ["-", { key: "-", code: "Minus", keyCode: 173, modifiers: 0 }],
  ["shift+-", { key: "_", code: "Minus", keyCode: 173, modifiers: 8 }],
  ["A", { key: "A", code: "KeyA", keyCode: 65, modifiers: 8 }],
  ["1", { key: "1", code: "Digit1", keyCode: 49, modifiers: 0 }],
  ["shift+0", { key: ")", code: "Digit0", keyCode: 48, modifiers: 8 }],
  ["alt+Tab", { key: "Tab", code: "Tab", keyCode: 9, modifiers: 1 }],
  ["opt+left", { key: "ArrowLeft", code: "ArrowLeft", keyCode: 37, modifiers: 1 }],
  ["cmd+c", { key: "c", code: "KeyC", keyCode: 67, modifiers: 4 }],
  ["win+r", { key: "r", code: "KeyR", keyCode: 82, modifiers: 4 }],
  ["command+shift+z", { key: "Z", code: "KeyZ", keyCode: 90, modifiers: 12 }],
  ["Ctrl+Shift+Tab", { key: "Tab", code: "Tab", keyCode: 9, modifiers: 10 }],
  ["ctrl+shift+a", { key: "A", code: "KeyA", keyCode: 65, modifiers: 10 }],
  ["ctrl+space", { key: " ", code: "Space", keyCode: 32, modifiers: 2 }],
  ["alt+F12", { key: "F12", code: "F12", keyCode: 123, modifiers: 1 }],
  ["meta", { key: "Meta", code: "MetaLeft", keyCode: 91, modifiers: 4 }],
  ["Control", { key: "Control", code: "ControlLeft", keyCode: 17, modifiers: 2 }],
  ["alt", { key: "Alt", code: "AltLeft", keyCode: 18, modifiers: 1 }],
  ["shift", { key: "Shift", code: "ShiftLeft", keyCode: 16, modifiers: 8 }],
  ["ctrl+shift", { key: "Shift", code: "ShiftLeft", keyCode: 16, modifiers: 10 }],
  ["shift+ctrl", { key: "Control", code: "ControlLeft", keyCode: 17, modifiers: 10 }],
  ["MediaPlayPause", { key: "MediaPlayPause", code: "MediaPlayPause", keyCode: 0, modifiers: 0 }],
  ["ctrl+MediaPlayPause", { key: "MediaPlayPause", code: "MediaPlayPause", keyCode: 0, modifiers: 2 }],
  ["ctrl+é", { key: "é", code: "", keyCode: 0, modifiers: 2 }],
  ["😀", { key: "😀", code: "", keyCode: 0, modifiers: 0 }],
  ["", { key: "", code: "", keyCode: 0, modifiers: 0 }],
];
for (const [input, want] of cases) eq(`combo ${JSON.stringify(input)}`, combo(input), want);

// Odd input. These document what happens now; a few are doubtful (see report).
eq("odd: trailing + with modifier, 'ctrl+' presses Control", combo("ctrl+"), { key: "Control", code: "ControlLeft", keyCode: 17, modifiers: 2 });
eq("odd: surrounding spaces are trimmed", combo("  ctrl  +  a "), { key: "a", code: "KeyA", keyCode: 65, modifiers: 2 });
eq("odd: 'a+b' keeps only the last key (b)", combo("a+b"), { key: "b", code: "KeyB", keyCode: 66, modifiers: 0 });
// (A lone space never gets here: the key action splits its text on spaces, and
// the key is called "space".)
eq("odd: 'Ctrl+shift+1' gives '!'", combo("Ctrl+shift+1"), { key: "!", code: "Digit1", keyCode: 49, modifiers: 10 });

// ---- modifierBits ----
eq("modifierBits ctrl+shift", modifierBits("ctrl+shift"), 10);
eq("modifierBits all four", modifierBits("alt+ctrl+meta+shift"), 15);
eq("modifierBits aliases", modifierBits("option+control+cmd+windows"), 1 | 2 | 4 | 4);
eq("modifierBits empty / undefined / null", [modifierBits(""), modifierBits(undefined), modifierBits(null)], [0, 0, 0]);
eq("modifierBits unknown names ignored", modifierBits("ctrl+bogus"), 2);
eq("modifierBits trims and lowercases", modifierBits(" Ctrl + SHIFT "), 10);
eq("modifierBits of '+' is 0", modifierBits("+"), 0);
eq("modifierBits of a number coerces to a string", modifierBits(0), 0);

// ---- keyForChar: whitespace, letters, digits, symbols ----
eq("keyForChar newline is Enter", info("\n"), { key: "Enter", code: "Enter", keyCode: 13, shift: false });
eq("keyForChar CR is Enter", info("\r"), { key: "Enter", code: "Enter", keyCode: 13, shift: false });
eq("keyForChar tab", info("\t"), { key: "Tab", code: "Tab", keyCode: 9, shift: false });
eq("keyForChar space", info(" "), { key: " ", code: "Space", keyCode: 32, shift: false });
eq("keyForChar a", info("a"), { key: "a", code: "KeyA", keyCode: 65, shift: false });
eq("keyForChar A", info("A"), { key: "A", code: "KeyA", keyCode: 65, shift: true });
eq("keyForChar z", info("z"), { key: "z", code: "KeyZ", keyCode: 90, shift: false });
eq("keyForChar 0", info("0"), { key: "0", code: "Digit0", keyCode: 48, shift: false });
eq("keyForChar )", info(")"), { key: ")", code: "Digit0", keyCode: 48, shift: true });
eq("keyForChar (", info("("), { key: "(", code: "Digit9", keyCode: 57, shift: true });
eq("keyForChar !", info("!"), { key: "!", code: "Digit1", keyCode: 49, shift: true });
eq("keyForChar @", info("@"), { key: "@", code: "Digit2", keyCode: 50, shift: true });
eq("keyForChar `", info("`"), { key: "`", code: "Backquote", keyCode: 192, shift: false });
eq("keyForChar ~", info("~"), { key: "~", code: "Backquote", keyCode: 192, shift: true });
eq("keyForChar _", info("_"), { key: "_", code: "Minus", keyCode: 173, shift: true });
eq("keyForChar =", info("="), { key: "=", code: "Equal", keyCode: 61, shift: false });
eq("keyForChar +", info("+"), { key: "+", code: "Equal", keyCode: 61, shift: true });
eq("keyForChar [", info("["), { key: "[", code: "BracketLeft", keyCode: 219, shift: false });
eq("keyForChar }", info("}"), { key: "}", code: "BracketRight", keyCode: 221, shift: true });
eq("keyForChar \\", info("\\"), { key: "\\", code: "Backslash", keyCode: 220, shift: false });
eq("keyForChar |", info("|"), { key: "|", code: "Backslash", keyCode: 220, shift: true });
eq("keyForChar ;", info(";"), { key: ";", code: "Semicolon", keyCode: 59, shift: false });
eq("keyForChar :", info(":"), { key: ":", code: "Semicolon", keyCode: 59, shift: true });
eq("keyForChar '", info("'"), { key: "'", code: "Quote", keyCode: 222, shift: false });
eq('keyForChar "', info('"'), { key: '"', code: "Quote", keyCode: 222, shift: true });
eq("keyForChar ,", info(","), { key: ",", code: "Comma", keyCode: 188, shift: false });
eq("keyForChar <", info("<"), { key: "<", code: "Comma", keyCode: 188, shift: true });
eq("keyForChar .", info("."), { key: ".", code: "Period", keyCode: 190, shift: false });
eq("keyForChar >", info(">"), { key: ">", code: "Period", keyCode: 190, shift: true });
eq("keyForChar /", info("/"), { key: "/", code: "Slash", keyCode: 191, shift: false });
eq("keyForChar ?", info("?"), { key: "?", code: "Slash", keyCode: 191, shift: true });
check("keyForChar é is null (no US key)", keyForChar("é") === null);
check("keyForChar 中 is null", keyForChar("中") === null);
check("keyForChar emoji is null", keyForChar("😀") === null);

// Every printable ASCII character has a key, and shifted characters say so.
{
  let missing = [];
  for (let c = 0x20; c <= 0x7e; c++) {
    const ch = String.fromCharCode(c);
    if (!keyForChar(ch)) missing.push(ch);
  }
  check("every printable ASCII character has a key", missing.length === 0, `missing ${missing.join("")}`);
}

// Shift flag matches the character: uppercase letters and the upper symbols.
{
  let bad = [];
  for (let c = 0x21; c <= 0x7e; c++) {
    const ch = String.fromCharCode(c);
    const k = keyForChar(ch);
    if (!k) continue;
    const upperLetter = /^[A-Z]$/.test(ch);
    const lowerLetter = /^[a-z]$/.test(ch);
    const digit = /^[0-9]$/.test(ch);
    const upperSymbol = '!@#$%^&*()_+{}|:"<>?~'.includes(ch);
    const want = upperLetter || upperSymbol;
    if (k.shift !== want) bad.push(ch);
  }
  check("shift flag agrees with the character (printable ASCII)", bad.length === 0, `bad ${bad.join("")}`);
}

// Latent bugs: keyForChar("") and multi-character strings that appear inside the
// shifted-digit table. Callers pass single characters, so these are not reached today.
check("keyForChar('') is null (it returned Digit0)", keyForChar("") === null, JSON.stringify(keyForChar("")));
check("keyForChar('!@') is null (it returned Digit1)", keyForChar("!@") === null, JSON.stringify(keyForChar("!@")));

// ---- shiftedChar ----
eq("shiftedChar a", shiftedChar("a"), "A");
eq("shiftedChar A unchanged", shiftedChar("A"), "A");
eq("shiftedChar 1", shiftedChar("1"), "!");
eq("shiftedChar 0", shiftedChar("0"), ")");
eq("shiftedChar /", shiftedChar("/"), "?");
eq("shiftedChar [", shiftedChar("["), "{");
eq("shiftedChar space unchanged", shiftedChar(" "), " ");
eq("shiftedChar é unchanged", shiftedChar("é"), "é");
eq("shiftedChar empty string unchanged", shiftedChar(""), "");

// ---- combos built from every printable character ----
{
  let badShift = [], badCtrl = [];
  for (let c = 0x21; c <= 0x7e; c++) {
    const ch = String.fromCharCode(c);
    const s = parseKeyCombo("shift+" + ch);
    if (s.key !== shiftedChar(ch) || !(s.modifiers & 8)) badShift.push(ch);
    const k = parseKeyCombo("ctrl+" + ch);
    const want = /^[A-Z]$/.test(ch) ? ch.toLowerCase() : ch;
    // A character that needs shift on a keyboard (!, :, ...) reports shift too.
    const needsShift = /^[A-Z]$/.test(ch) ? false : keyForChar(ch).shift; // ctrl+A is the A key, not shift+A
    if (k.key !== want || !(k.modifiers & 2) || !!(k.modifiers & 8) !== needsShift) badCtrl.push(ch);
  }
  check("shift+<char> gives shiftedChar(char) with shift held", badShift.length === 0, `bad ${badShift.join("")}`);
  check("ctrl+<char> gives the lowercase key with ctrl and no shift added", badCtrl.length === 0, `bad ${badCtrl.join("")}`);
}

// ---- KEY_NUMBERS sanity ----
check("KEY_NUMBERS has no duplicate keyCodes", new Set(Object.values(KEY_NUMBERS)).size === Object.values(KEY_NUMBERS).length);

done();
