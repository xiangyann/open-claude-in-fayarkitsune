// Content script for Claude MCP in Fayar kitsune extension.
// Injected into every page at document_start. Provides:
// - Accessibility tree generation (read_page)
// - Element ref mapping with WeakRef (persistent across calls)
// - Form input handling
// - Page text extraction
// - Element finding by text/attributes
// - Synthetic mouse, keyboard and scroll input
// - The glow shown while Claude works in the tab

(function () {
  if (window.__openClaudeInFirefoxLoaded) return;
  window.__openClaudeInFirefoxLoaded = true;

  // See the message listener: a message is only acted on this long before
  // the background stops waiting for its answer.
  const CONTENT_DEADLINE_MARGIN_MS = 1000;

  // --- Element reference map ---
  // Persistent ref IDs stored as WeakRefs so GC still works. A ref names its
  // document, so one from before a navigation can't mean an element of the
  // next page, and its frame, for the background to send messages about it
  // to (ref_f<frame id>_…).
  let refCounter = 0;
  const frameId = chrome.runtime.getFrameId(window);
  const refPrefix = `ref_${frameId > 0 ? `f${frameId}_` : ""}${Math.random().toString(36).slice(2, 6)}_`;
  // (A Map: a ref Claude gives can be any word, "constructor" too.)
  const elementMap = new Map(); // refId -> WeakRef<Element>
  const reverseMap = new WeakMap(); // Element -> refId

  function getOrAssignRef(el) {
    const existing = reverseMap.get(el);
    if (existing && elementMap.get(existing)?.deref() === el) return existing;
    const ref = `${refPrefix}${++refCounter}`;
    elementMap.set(ref, new WeakRef(el));
    reverseMap.set(el, ref);
    return ref;
  }

  function resolveRef(refId) {
    const wr = elementMap.get(refId);
    if (!wr) return null;
    const el = wr.deref();
    if (!el) {
      elementMap.delete(refId);
      return null;
    }
    return el;
  }

  // --- ARIA role mapping ---
  const TAG_TO_ROLE = {
    a: "link",
    button: "button",
    input: "textbox",
    textarea: "textbox",
    select: "combobox",
    img: "img",
    h1: "heading",
    h2: "heading",
    h3: "heading",
    h4: "heading",
    h5: "heading",
    h6: "heading",
    nav: "navigation",
    main: "main",
    header: "banner",
    footer: "contentinfo",
    aside: "complementary",
    form: "form",
    table: "table",
    tr: "row",
    th: "columnheader",
    td: "cell",
    ul: "list",
    ol: "list",
    li: "listitem",
    dialog: "dialog",
    details: "group",
    summary: "button",
    progress: "progressbar",
    meter: "meter",
    video: "video",
    audio: "audio",
    section: "region",
    article: "article",
    iframe: "iframe",
    frame: "iframe",
  };

  function getRole(el) {
    if (el.getAttribute("role")) return el.getAttribute("role");
    const tag = el.tagName.toLowerCase();
    if (tag === "input") {
      const type = (el.type || "text").toLowerCase();
      const typeRoles = {
        checkbox: "checkbox",
        radio: "radio",
        range: "slider",
        button: "button",
        submit: "button",
        reset: "button",
        search: "searchbox",
        number: "spinbutton",
      };
      return typeRoles[type] || "textbox";
    }
    return TAG_TO_ROLE[tag] || null;
  }

  // --- Accessible name ---
  // On one line: text from the page keeps its source's newlines and
  // indentation.
  let labelIndex = null; // id -> its <label>, while every element gets a name
  function getAccessibleName(el) {
    return nameFromPage(el).replace(/\s+/g, " ").trim();
  }

  function nameFromPage(el) {
    // Priority: aria-label > aria-labelledby > placeholder > title > alt > label > text
    const ariaLabel = el.getAttribute("aria-label");
    if (ariaLabel?.trim()) return ariaLabel.trim();

    const labelledBy = el.getAttribute("aria-labelledby");
    if (labelledBy) {
      const names = labelledBy
        .split(/\s+/)
        .map((id) => document.getElementById(id)?.textContent?.trim())
        .filter(Boolean);
      if (names.length) return names.join(" ");
    }

    // Attributes, not properties: on a <form>, el.title or el.placeholder is
    // the form control *named* "title" or "placeholder", if there is one.
    for (const attr of ["placeholder", "title", "alt"]) {
      const value = el.getAttribute(attr)?.trim();
      if (value) return value;
    }

    // Associated <label>
    if (el.id) {
      const label = labelIndex ? labelIndex.get(el.id) : document.querySelector(`label[for="${CSS.escape(el.id)}"]`);
      if (label) return labelText(label);
    }
    if (el.closest("label")) {
      const text = labelText(el.closest("label"));
      if (text) return text;
    }

    // Direct text content (only for leaf-ish elements)
    const tag = el.tagName.toLowerCase();
    if (["a", "button", "h1", "h2", "h3", "h4", "h5", "h6", "li", "summary", "label", "th", "td", "span"].includes(tag)) {
      const text = tag === "label" ? labelText(el) : el.textContent?.trim();
      if (text && text.length < 200) return text;
    }

    return "";
  }

  // A label's own text, without what's in a list or text box inside it
  // ("Size", not "Size S M L").
  function labelText(label) {
    let text = "";
    const add = (node) => {
      for (const child of node.childNodes) {
        if (child.nodeType === 3) text += child.data;
        else if (child.nodeType === 1 && child.localName !== "select" && child.localName !== "textarea") add(child);
      }
    };
    add(label);
    return text.trim();
  }

  // --- Interactivity check ---
  function isInteractive(el) {
    const tag = el.tagName.toLowerCase();
    if (["a", "button", "input", "textarea", "select", "summary", "details"].includes(tag)) return true;
    if (el.getAttribute("role") && ["button", "link", "textbox", "checkbox", "radio", "tab", "menuitem", "switch", "combobox", "slider", "spinbutton", "searchbox", "option"].includes(el.getAttribute("role"))) return true;
    if (el.tabIndex >= 0) return true;
    if (el.onclick || el.getAttribute("onclick")) return true;
    if (el.contentEditable === "true") return true;
    return false;
  }

  // A file input is often hidden behind a styled button; it's still listed,
  // for upload_image and file_upload.
  const isFileInput = (el) => el.localName === "input" && el.type === "file";

  // --- Visibility check ---
  function isVisible(el) {
    if (el.offsetParent === null && el.tagName.toLowerCase() !== "body" && getComputedStyle(el).position !== "fixed") return false;
    const style = getComputedStyle(el);
    if (style.display === "none" || style.visibility === "hidden") return false;
    return true;
  }

  // --- Accessibility tree generation ---
  function generateAccessibilityTree(options = {}) {
    const filter = options.filter || "all";
    const maxDepth = options.depth || 15;
    const maxChars = options.max_chars || 50000;
    const startRefId = options.ref_id || null;

    let output = "";
    let charCount = 0;
    let truncated = false;
    let tooDeep = false;

    function append(text) {
      if (truncated) return false;
      if (charCount + text.length > maxChars) {
        output += text.substring(0, maxChars - charCount);
        output += "\n... (truncated: use a smaller depth, or ref_id to read one part of the page)";
        truncated = true;
        return false;
      }
      output += text;
      charCount += text.length;
      return true;
    }

    // depth counts the levels shown, not the elements around them: pages nest
    // their content in rows of unnamed <div>s.
    function walk(el, depth, indent) {
      if (truncated) return;
      if (!el || el.nodeType !== 1) return;

      const tag = el.tagName.toLowerCase();
      // Skip invisible, script, style, svg internals
      if (["script", "style", "noscript", "template"].includes(tag)) return;

      const role = getRole(el);
      const name = getAccessibleName(el);
      const interactive = isInteractive(el);
      const visible = isVisible(el);

      // Filter: if interactive-only mode, skip non-interactive non-container elements
      const isContainer = el.children.length > 0 || !!el.shadowRoot;
      if (filter === "interactive" && !interactive && !isContainer) return;

      const shouldShow =
        (filter === "all" && (role || name)) ||
        (filter === "interactive" && interactive);

      const shown = shouldShow && (visible || isFileInput(el));
      if (shown && depth > maxDepth) {
        tooDeep = true;
        return;
      }
      if (shown) {
        const ref = getOrAssignRef(el);
        let line = `${indent}`;

        if (role) line += `${role}`;
        if (name) line += ` "${name.substring(0, 100)}"`;
        line += ` [${ref}]`;

        // Extra info for specific elements
        if (tag === "a" && el.href) line += ` href="${el.href}"`;
        if (tag === "img" && el.src) line += ` src="${el.src.substring(0, 100)}"`;
        if (["input", "textarea"].includes(tag) && el.value) {
          // A password (often filled in by Firefox) isn't shown, only that
          // there is one; nor are card numbers and one-time codes.
          const secret = el.type === "password" ||
            /(?:^|\s)(?:cc-number|cc-csc|one-time-code|current-password|new-password)(?:\s|$)/i.test(el.getAttribute("autocomplete") || "");
          line += secret ? ` value="[hidden]"` : ` value="${el.value.substring(0, 100)}"`;
        }
        if (tag === "input") line += ` type="${el.type || "text"}"`;
        if (el.getAttribute("aria-expanded")) line += ` expanded=${el.getAttribute("aria-expanded")}`;
        if (el.getAttribute("aria-checked")) line += ` checked=${el.getAttribute("aria-checked")}`;
        if (el.getAttribute("aria-selected")) line += ` selected=${el.getAttribute("aria-selected")}`;
        if (el.disabled === true) line += " disabled";
        if (!visible) line += " hidden";

        // Select options
        if (tag === "select") {
          const opts = Array.from(el.options).map(
            (o) => `${o.selected ? "*" : " "}${o.value}="${o.textContent.trim()}"`
          );
          if (opts.length) line += ` options=[${opts.join(", ")}]`;
        }

        if (!append(line + "\n")) return;
      }

      // Recurse children (including shadow DOM)
      const nextIndent = shown ? indent + "  " : indent;
      const nextDepth = shown ? depth + 1 : depth;
      if (el.shadowRoot) {
        for (const child of el.shadowRoot.children) {
          walk(child, nextDepth, nextIndent);
        }
      }
      for (const child of el.children) {
        walk(child, nextDepth, nextIndent);
      }
    }

    let root = document.body || document.documentElement;
    if (startRefId) {
      const el = resolveRef(startRefId);
      if (!el || !el.isConnected) return { error: `ref_id "${startRefId}" is no longer on the page. Use read_page or find again.` };
      root = el;
    }

    walk(root, 0, "");
    if (tooDeep && !truncated) output += "... (deeper elements left out: use a larger depth, or ref_id to read one part of the page)\n";
    return output;
  }

  // --- Page text extraction ---
  const TEXT_LIMIT = 100000;
  const SKIPPED_TEXT = new Set(["script", "style", "noscript", "template", "svg"]);
  const BLOCK_TAG = /^(?:address|article|aside|blockquote|br|dd|details|div|dl|dt|fieldset|figcaption|figure|footer|form|h[1-6]|header|hr|li|main|nav|ol|option|p|pre|section|summary|table|td|th|tr|ul)$/;

  // The text under a node, into `parts`: elements that are blocks are kept
  // apart, and open shadow roots are read too.
  function collectText(node, parts, between = " ") {
    if (node.nodeType === 3) {
      parts.push(node.data);
      return;
    }
    const tag = node.localName || "";
    if (SKIPPED_TEXT.has(tag) || node === glowHost) return;
    const block = BLOCK_TAG.test(tag);
    if (block) parts.push(between);
    const assigned = tag === "slot" ? node.assignedNodes() : [];
    const children = node.shadowRoot?.childNodes ?? (assigned.length ? assigned : node.childNodes);
    for (const child of children) collectText(child, parts, between);
    if (block) parts.push(between);
  }

  // The element whose text is the page's content.
  function pageTextSource() {
    const selectors = [
      "article",
      "main",
      '[class*="articleBody"]',
      '[class*="post-content"]',
      '[class*="entry-content"]',
      '[role="main"]',
      ".content",
      "#content",
    ];
    // A selector can match several elements. When the others are all inside
    // the first one (comments in a post, say), that's the content; when
    // they're side by side (a feed of <article>s), none of them is, and the
    // next selector is tried.
    let source = null;
    for (const sel of selectors) {
      const [first, ...rest] = document.querySelectorAll(sel);
      if (first && rest.every((el) => first.contains(el))) {
        source = first;
        break;
      }
    }
    return source || document.body || document.documentElement; // (XML has no body)
  }

  function getPageText() {
    const source = pageTextSource();
    const title = document.title || "";
    const url = location.href;
    const tag = source.tagName.toLowerCase();

    // Clean text: without script/style content, whitespace collapsed
    const parts = [];
    collectText(source, parts);
    const text = parts.join("").replace(/\s+/g, " ").trim();

    return JSON.stringify({
      title, url, sourceTag: tag,
      text: text.substring(0, TEXT_LIMIT),
      fullLength: text.length,
    });
  }

  // Pages that only render what's on screen (long documents, feeds, chats)
  // are read by scrolling through them a screen at a time, from the top: each
  // line is kept the first time it shows, and the page is scrolled back to
  // where it was. At most PAGE_TEXT_SCREENS screens, in the time the call has.
  const PAGE_TEXT_SCREENS = 60;

  // What scrolls the content: of the boxes that scroll, around it or in it,
  // the one that hides the most (a page around a long list hides a little of
  // itself, the list a lot), and not a small one, like a code block.
  function textScroller(source) {
    const scrolls = (el) => {
      if (el.scrollHeight <= el.clientHeight + 10) return false;
      return el === document.scrollingElement || /auto|scroll|overlay/.test(getComputedStyle(el).overflowY);
    };
    let best = document.scrollingElement;
    let bestHidden = scrolls(best) ? best.scrollHeight - best.clientHeight : 0;
    const consider = (el) => {
      if (el.clientHeight < 100 || el.clientWidth < 200) return;
      const hidden = el.scrollHeight - el.clientHeight;
      if (hidden > bestHidden && scrolls(el)) {
        best = el;
        bestHidden = hidden;
      }
    };
    for (let el = source; el && el !== document.documentElement; el = el.parentElement) consider(el);
    const inside = source.querySelectorAll("*");
    for (let i = 0; i < inside.length && i < 5000; i++) consider(inside[i]);
    return best;
  }

  async function getPageTextScrolling(msg) {
    const source = pageTextSource();
    const scroller = textScroller(source);
    const root = scroller === document.scrollingElement;
    const where = () => (root ? window.scrollY : scroller.scrollTop);
    const goTo = (y) => (root ? window.scrollTo(window.scrollX, y) : (scroller.scrollTop = y));
    const screen = (root ? window.innerHeight : scroller.clientHeight) * 0.85;
    const start = where();
    const seen = new Set();
    const lines = [];
    const collect = () => {
      const parts = [];
      collectText(source, parts, "\n");
      for (const line of parts.join("").split("\n")) {
        const text = line.replace(/\s+/g, " ").trim();
        if (text && !seen.has(text)) {
          seen.add(text);
          lines.push(text);
        }
      }
    };
    const until = Date.now() + Math.max(0, timeFor(msg) - 500);
    let screens = 0;
    let reachedEnd = false;
    try {
      goTo(0);
      await sleep(300);
      while (screens < PAGE_TEXT_SCREENS && Date.now() < until) {
        collect();
        screens++;
        const before = where();
        goTo(before + screen);
        await sleep(250);
        if (where() <= before + 1) {
          reachedEnd = true;
          break;
        }
      }
      collect();
    } finally {
      goTo(start);
    }
    const text = lines.join("\n");
    return JSON.stringify({
      title: document.title || "", url: location.href, sourceTag: source.tagName.toLowerCase(),
      text: text.substring(0, TEXT_LIMIT), fullLength: text.length, screens, reachedEnd,
    });
  }

  // --- Element finding ---
  const MAX_FOUND = 20;
  // Words that only join a description ("add to cart button").
  const FILLER_WORDS = new Set(["a", "an", "and", "called", "containing", "for", "in", "named", "of", "on", "or", "says", "that", "the", "to", "with"]);
  // Words for the kind of thing wanted: they rank results, but a search box
  // needn't contain "bar" to be the "search bar".
  const KIND_WORDS = new Set(["area", "bar", "box", "btn", "button", "element", "field", "icon", "input", "link", "section"]);

  // The element's own text, not its children's: asking every element on a page
  // for all the text under it takes long, and matches what's around a result.
  function ownText(el) {
    let text = "";
    for (const node of el.childNodes) {
      if (node.nodeType === 3) text += node.data;
    }
    return text.trim().substring(0, 200);
  }

  // Elements described by the query, best first. Each word of it is looked for
  // at the start of a word in an element's role, name, text and attributes
  // ("search" finds "searchbox", "me" doesn't find "frame"). The elements with
  // all of them are the results, or else those with the most of them: tier
  // says how many, for the background to rank results from frames.
  function findElements(query) {
    const lower = query.toLowerCase();
    const words = lower.split(/\s+/).filter((w) => w && !FILLER_WORDS.has(w));
    if (!words.length) words.push(lower.trim());
    const needed = words.filter((w) => !KIND_WORDS.has(w));
    if (!needed.length) needed.push(...words);
    const startsWord = new Map(words.map((w) => [w, new RegExp(`(?:^|[^\\p{L}\\p{N}])${w.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`, "u")]));
    const has = (text, w) => startsWord.get(w).test(text);

    // Collect all elements including those inside shadow roots
    function collectAll(root) {
      const elements = [];
      for (const el of root.querySelectorAll("*")) {
        if (el === glowHost) continue; // the extension's own overlay
        elements.push(el);
        if (el.shadowRoot) {
          elements.push(...collectAll(el.shadowRoot));
        }
      }
      return elements;
    }

    labelIndex = new Map();
    for (const label of document.querySelectorAll("label[for]")) {
      if (!labelIndex.has(label.htmlFor)) labelIndex.set(label.htmlFor, label);
    }
    const matches = [];
    let lastInteractive = null;
    try {
      for (const el of collectAll(document)) {
        const tag = el.tagName.toLowerCase();
        if (["script", "style", "noscript", "template"].includes(tag)) continue;

        const role = getRole(el) || "";
        const name = getAccessibleName(el) || "";
        const text = ownText(el);
        // Attributes, not properties (see getAccessibleName).
        const attrs = ["placeholder", "aria-label", "title", "type"].map((a) => el.getAttribute(a) || "");
        const hiddenFile = isFileInput(el) && !isVisible(el) ? " hidden" : "";
        const searchable = `${role} ${name} ${text} ${attrs.join(" ")} ${tag}${hiddenFile}`.toLowerCase();

        const hasNeeded = needed.filter((w) => has(searchable, w)).length;
        if (!hasNeeded) continue;
        // The text inside a button or link is that button or link.
        const interactive = isInteractive(el);
        if (!interactive && lastInteractive && isWithin(el, lastInteractive)) continue;
        if (interactive) lastInteractive = el;
        matches.push({
          el, role, name, text, tag, interactive, hasNeeded,
          score: words.filter((w) => has(searchable, w)).length,
        });
      }
    } finally {
      labelIndex = null;
    }

    // The best tier with something to show: one whose matches are all hidden
    // (a display:none copy of a label, say) mustn't hide the visible ones.
    const tiers = [...new Set(matches.map((m) => m.hasNeeded))].sort((a, b) => b - a);
    for (const tier of tiers) {
      const ranked = matches
        .filter((m) => m.hasNeeded === tier)
        .sort((a, b) => b.score - a.score || b.interactive - a.interactive);
      const found = [];
      for (const { el, role, name, text, tag, interactive, score } of ranked) {
        const hidden = !isVisible(el);
        if (hidden && !isFileInput(el)) continue;
        if (found.length === MAX_FOUND) return { found, more: true, tier };
        const ref = getOrAssignRef(el);
        const rect = el.getBoundingClientRect();
        const center = [Math.round(rect.x + rect.width / 2), Math.round(rect.y + rect.height / 2)];
        found.push({
          ref,
          role: role || tag,
          name: name || text.substring(0, 80),
          coordinates: center,
          offscreen: !hidden && !inViewport(...center),
          hidden,
          score,
          interactive,
        });
      }
      if (found.length) return { found, more: false, tier };
    }
    return { found: [], more: false, tier: 0 };
  }

  // --- Form input ---

  // Input types that don't take typed text.
  const NOT_TYPED = /^(?:button|checkbox|color|file|hidden|image|radio|range|reset|submit)$/;
  function isTextField(el) {
    const tag = el.localName;
    return tag === "textarea" || (tag === "input" && !NOT_TYPED.test(el.type));
  }

  // Sets a field's value through the browser's own setter, not one a page
  // framework put on the element.
  function setNativeValue(el, value) {
    const proto = el.localName === "textarea" ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
    Object.getOwnPropertyDescriptor(proto, "value").set.call(el, value);
  }

  // Find the actual input/textarea/select inside an element: in its shadow
  // root, among its own children (which may be slotted into that root), or in
  // the shadow roots of those.
  function findInputInside(el, selector = "input, textarea, select") {
    if (el.matches(selector)) return el;
    for (const root of [el.shadowRoot, el]) {
      if (!root) continue;
      const inner = root.querySelector(selector);
      if (inner) return inner;
      for (const child of root.querySelectorAll("*")) {
        const deep = child.shadowRoot?.querySelector(selector);
        if (deep) return deep;
      }
    }
    return null;
  }

  const BOOLEAN_WORDS = {
    true: true, on: true, yes: true, 1: true,
    false: false, off: false, no: false, 0: false,
  };
  const FIELD_FORMATS = {
    date: "yyyy-mm-dd", month: "yyyy-mm", week: "yyyy-Www", time: "hh:mm",
    "datetime-local": "yyyy-mm-ddThh:mm", number: "a number",
  };

  // Sets a form field and checks it took the value; anything else is an error.
  // choices: a value for a list that takes several is all its choices, with
  // commas between them (as a profile shows them), not one more.
  function setFormValue(refId, value, playing = false, choices = false) {
    const el = resolveRef(refId);
    if (!el || !el.isConnected) return { error: `Element ${refId} is no longer on the page. Use read_page or find again.` };

    el.scrollIntoView({ block: "center", behavior: "instant" });

    // Resolve the actual form element (may be inside shadow DOM)
    const target = findInputInside(el) || el;
    const tag = target.localName;
    const type = String(target.type || "").toLowerCase();
    const wanted = String(value);
    const field = ["input", "textarea", "select"].includes(tag);

    if (field && target.matches(":disabled")) return { error: `This <${tag}> is disabled.` };

    if (choices && tag === "select" && target.multiple && !Array.isArray(value)) {
      const named = (name) => Array.from(target.options).find((o) => o.value === name) || Array.from(target.options).find((o) => o.textContent.trim() === name);
      const names = named(wanted) ? [wanted] : wanted.split(",").map((name) => name.trim()).filter(Boolean);
      value = names.map((name) => named(name)?.value ?? name);
    }
    if (tag === "select" && Array.isArray(value)) {
      // (A profile's: all the choices of a list that takes several.)
      const options = Array.from(target.options);
      const missing = value.find((v) => !options.some((o) => o.value === v && !o.disabled));
      if (missing !== undefined || !target.multiple) return { error: `This <select> can't have ${missing === undefined ? "several options" : `option "${missing}"`} chosen, and it was left as it was.` };
      for (const o of options) o.selected = value.includes(o.value);
    } else if (tag === "select") {
      const options = Array.from(target.options);
      const opt = options.find((o) => o.value === wanted) || options.find((o) => o.textContent.trim() === wanted);
      if (!opt) {
        const names = options.slice(0, 50).map((o) => `"${o.textContent.trim() || o.value}"`).join(", ");
        return { error: `This <select> has no option "${wanted}", and it was left as it was. Its options: ${names}.` };
      }
      if (opt.disabled) return { error: `Option "${wanted}" is disabled.` };
      opt.selected = true;
    } else if (type === "checkbox" || type === "radio") {
      const word = wanted.trim().toLowerCase();
      const shouldCheck = Object.hasOwn(BOOLEAN_WORDS, word) ? BOOLEAN_WORDS[word] : undefined;
      if (shouldCheck === undefined) return { error: `Use true or false for a ${type}, not "${wanted}".` };
      if (type === "radio" && target.checked && !shouldCheck) {
        return { error: "A radio button can't be unchecked: choose another one of its group." };
      }
      if (target.checked !== shouldCheck) target.click();
      if (target.checked !== shouldCheck) return { error: `The page kept this ${type} ${target.checked ? "checked" : "unchecked"}.` };
      return { success: true, checked: target.checked };
    } else if (tag === "input" || tag === "textarea") {
      if (type === "file") return { error: "A file input takes files from file_upload (files on this computer) or upload_image (a screenshot), not form_input." };
      if (target.readOnly) return { error: `This <${tag}> is read-only.` };
      const before = target.value;
      setNativeValue(target, wanted);
      // The browser empties a value this kind of field can't hold.
      if (wanted && !target.value) {
        setNativeValue(target, before);
        const format = FIELD_FORMATS[type];
        return { error: `This ${type} field didn't accept "${wanted}"${format ? ` (it takes ${format})` : ""}, and it was left as it was.` };
      }
    } else if (target.isContentEditable) {
      if (playing) return fillEditor(target, wanted);
      target.textContent = wanted;
    } else {
      return { error: `<${tag}> isn't a form field, and has none inside: click it and use type, if it takes text.` };
    }

    // Dispatch events on the target (bubbles up through shadow DOM)
    target.dispatchEvent(new Event("input", { bubbles: true, composed: true }));
    target.dispatchEvent(new Event("change", { bubbles: true, composed: true }));

    if (tag === "select") {
      return { success: true, value: Array.from(target.selectedOptions, (o) => o.value).join(", ") };
    }
    if (tag === "input" || tag === "textarea") {
      // The field (a range's max, an email's spaces) or the page may have
      // made it something else: said, not passed off as what was asked.
      const asked = tag === "textarea" ? wanted.replace(/\r\n?/g, "\n") : wanted;
      // (clamped: only brought into the field's own range.)
      const [low, high, got] = [target.min, target.max, target.value].map((v) => (v ? Number(v) : NaN));
      const clamped = type === "range" || (type === "number" && ((Number(wanted) > high && got === high) || (Number(wanted) < low && got === low)));
      return { success: true, value: target.value, ...(target.value !== asked ? { adjusted: true, ...(clamped ? { clamped: true } : {}) } : {}) };
    }
    return { success: true, value: target.textContent };
  }

  // What an editor holds, a line for each paragraph (innerText puts an empty
  // one between them).
  function editorText(el) {
    const textOf = (node) => (node.innerText ?? node.textContent ?? "").replace(/\u00a0/g, " ").replace(/[\u200b\ufeff]/g, "").replace(/\n$/, "");
    const nodes = [...el.childNodes].filter((node) => node.nodeType === 1 || (node.nodeType === 3 && node.data.trim()));
    const paragraphs = nodes.length > 0 && nodes.every((node) => /^(?:p|div|h[1-6]|ul|ol|pre|blockquote)$/.test(node.localName));
    return paragraphs ? nodes.map(textOf).join("\n") : textOf(el);
  }

  // (Some editors keep their placeholder in it, as text.)
  function isEmptyEditor(el) {
    if (el.querySelector("img:not(.ProseMirror-separator), video, audio, table, hr, iframe, input, canvas, object")) return false;
    return !editorText(el).replace(el.querySelector("[data-slate-placeholder]")?.innerText ?? "", "").trim();
  }

  // A profile's text goes into an editor as if typed, with its lines, and only
  // where there's none: whatever the user has in there stays as it is.
  function fillEditor(el, text) {
    if (!isEmptyEditor(el)) return { error: "the editor already holds something, which this step's text would replace" };
    el.focus({ preventScroll: true });
    caretInto(el);
    text.split("\n").forEach((line, i) => {
      if (i) document.execCommand("insertParagraph");
      if (line) document.execCommand("insertText", false, line);
    });
    const value = editorText(el);
    const words = (string) => string.replace(/\s+/g, " ").trim();
    return { success: true, value, ...(words(value) !== words(text) ? { adjusted: true } : {}) };
  }

  // --- Where to click an element given by ref ---

  // The element at a viewport point, looking inside open shadow roots (the
  // document only reports the shadow host). null outside the viewport.
  function elementAtPoint(x, y) {
    // Claude's input goes through the extension's own buttons (Stop, Done):
    // those are the user's.
    const ours = [glowHost, ask?.host].filter((host) => host?.isConnected);
    const saved = ours.map((host) => [host.style.getPropertyValue("visibility"), host.style.getPropertyPriority("visibility")]);
    for (const host of ours) host.style.setProperty("visibility", "hidden", "important");
    try {
      let hit = null;
      for (let scope = document; scope; ) {
        const found = scope.elementFromPoint(x, y);
        if (!found || found === hit) break;
        hit = found;
        scope = found.shadowRoot;
      }
      return hit;
    } finally {
      ours.forEach((host, i) => {
        if (saved[i][0]) host.style.setProperty("visibility", saved[i][0], saved[i][1]);
        else host.style.removeProperty("visibility");
      });
    }
  }

  function inViewport(x, y) {
    return 0 <= x && x < window.innerWidth && 0 <= y && y < window.innerHeight;
  }

  // The element above `el` as the page shows it: past the <slot> it's in, and
  // out of a shadow root to its host.
  function parentOf(el) {
    return el.assignedSlot || el.parentElement || el.getRootNode().host || null;
  }

  // Whether `node` is `el` or inside it, crossing shadow DOM boundaries.
  function isWithin(node, el) {
    for (let n = node; n; n = parentOf(n)) {
      if (n === el) return true;
    }
    return false;
  }

  // --- Frames ---
  // This script normally runs only in the page itself; a frame gets it when
  // Claude first reaches into that frame. What's asked for a point over a
  // frame is for that frame's document: the answer here says so
  // ({ intoFrame }) and the background sends the message on, with the point in
  // that frame's own coordinates.

  // The frame's id if `el` is a frame this extension can address.
  function frameOf(el) {
    if (el.localName !== "iframe" && el.localName !== "frame") return null;
    const id = chrome.runtime.getFrameId(el);
    return id > 0 ? id : null;
  }

  // A point of this document in the coordinates of the frame's document.
  function pointInFrame(frame, x, y) {
    const rect = frame.getBoundingClientRect();
    const style = getComputedStyle(frame);
    const scaleX = frame.offsetWidth ? rect.width / frame.offsetWidth : 1;
    const scaleY = frame.offsetHeight ? rect.height / frame.offsetHeight : 1;
    return {
      x: (x - rect.left) / scaleX - frame.clientLeft - parseFloat(style.paddingLeft),
      y: (y - rect.top) / scaleY - frame.clientTop - parseFloat(style.paddingTop),
    };
  }

  // The frames shown in this document, with where each one's top left corner is.
  function listFrames() {
    const frames = [];
    for (const frame of document.querySelectorAll("iframe, frame")) {
      const id = frameOf(frame);
      if (id === null) continue;
      const rect = frame.getBoundingClientRect();
      if (rect.width < 2 || rect.height < 2 || !isVisible(frame)) continue;
      const { x, y } = pointInFrame(frame, 0, 0);
      frames.push({ frameId: id, x: -x, y: -y });
    }
    return frames;
  }

  // The site of `hosts` this frame shows, or null. (Its own address may say
  // nothing, as with about:srcdoc: then its origin does.)
  function blockedHere(hosts) {
    try {
      const { hostname } = new URL(/^https?:$/.test(location.protocol) ? location.href : self.origin);
      const host = hostname.toLowerCase().replace(/\.$/, "");
      return hosts.find((site) => host === site || host.endsWith(`.${site}`)) || null;
    } catch {
      return null;
    }
  }

  function describeElement(el) {
    if (!el) return "nothing";
    const selector = el.tagName.toLowerCase() + (el.id ? `#${el.id}` : "") +
      [...el.classList].slice(0, 2).map((c) => `.${c}`).join("");
    const name = getAccessibleName(el);
    return name ? `<${selector}> "${name.slice(0, 60)}"` : `<${selector}>`;
  }

  // A viewport point that hits the element: { x, y, scrolled, coveredBy? },
  // or { error }. Coordinates only reach what's on screen, so an element
  // outside the viewport is scrolled into view first, and the point is
  // re-measured afterwards. If something else is on top at every point tried,
  // the center is returned with what covers it: that's what a real click
  // there would hit.
  // spot: where in the element (a profile's: see spotIn), not just anywhere.
  function locateRef(refId, spot) {
    const el = resolveRef(refId);
    if (!el || !el.isConnected) return { error: `Element ${refId} is no longer on the page. Use read_page or find again.` };
    if (spot) return locateSpot(el, spot);

    let rect = el.getBoundingClientRect();
    if (rect.width === 0 && rect.height === 0) return { error: `Element ${refId} has no size (it's hidden or empty).` };

    // Fully visible already? Then leave the page where it is.
    let scrolled = false;
    if (!(inViewport(rect.left, rect.top) && inViewport(rect.right - 1, rect.bottom - 1))) {
      el.scrollIntoView({ block: "center", inline: "nearest", behavior: "instant" });
      rect = el.getBoundingClientRect();
      scrolled = true;
    }

    // Points spread over the part of the element inside the viewport, and
    // the first that hits it (null if none does).
    const tryPoints = () => {
      const left = Math.max(rect.left, 0);
      const right = Math.min(rect.right, window.innerWidth);
      const top = Math.max(rect.top, 0);
      const bottom = Math.min(rect.bottom, window.innerHeight);
      if (right - left < 1 || bottom - top < 1) return { points: [], hit: null };
      const at = (fx, fy) => ({ x: Math.round(left + (right - left) * fx), y: Math.round(top + (bottom - top) * fy) });
      const points = [at(0.5, 0.5), at(0.25, 0.5), at(0.75, 0.5), at(0.5, 0.25), at(0.5, 0.75)];
      return { points, hit: points.find((p) => isWithin(elementAtPoint(p.x, p.y), el)) || null };
    };

    let { points, hit } = tryPoints();
    // Inside the viewport but hidden by a scrolling container (a long list,
    // a modal): scrollIntoView scrolls those too.
    if (!hit && !scrolled) {
      el.scrollIntoView({ block: "center", inline: "nearest", behavior: "instant" });
      rect = el.getBoundingClientRect();
      scrolled = true;
      ({ points, hit } = tryPoints());
    }
    if (hit) return { ...hit, scrolled };
    if (!points.length) {
      return { error: `Element ${refId} can't be brought into view (it may be inside a hidden or clipped container).` };
    }
    const center = points[0];
    return { ...center, scrolled, coveredBy: describeElement(elementAtPoint(center.x, center.y)) };
  }

  // The point at a spot of an element, scrolled into view. An error if
  // something else is there now: the click was meant for the element itself.
  function locateSpot(el, [across, down]) {
    const point = () => {
      const r = el.getBoundingClientRect();
      return { x: Math.min(Math.round(r.left + r.width * across), Math.ceil(r.right) - 1), y: Math.min(Math.round(r.top + r.height * down), Math.ceil(r.bottom) - 1) };
    };
    for (let box = parentOf(el); box; box = parentOf(box)) {
      const page = box === document.scrollingElement;
      if (!page && !/auto|scroll|hidden/.test(getComputedStyle(box).overflow)) continue;
      const r = page ? new DOMRect(0, 0, window.innerWidth, window.innerHeight) : box.getBoundingClientRect();
      const { x, y } = point();
      box.scrollBy({
        left: x < r.left || x >= r.right ? x - r.left - r.width / 2 : 0,
        top: y < r.top || y >= r.bottom ? y - r.top - r.height / 2 : 0,
        behavior: "instant",
      });
    }
    const { x, y } = point();
    const hit = elementAtPoint(x, y);
    if (!hit || !isWithin(hit, el) || anchorElement(hit) !== anchorElement(el)) return { error: `where it was clicked, there's ${describeElement(hit)} now` };
    return { x, y, scrolled: false };
  }

  // --- Helper for synthetic events ---
  // The short waits between events. In a tab the user isn't looking at,
  // Firefox runs a page's timers about once a second, which would stretch a
  // drag or a humanized move to many seconds; there, the wait is counted out
  // on a message channel instead (keeping the page responsive, but a core
  // busy while it lasts).
  function sleep(ms) {
    if (!document.hidden) return new Promise((r) => setTimeout(r, ms));
    const until = performance.now() + ms;
    return new Promise((resolve) => {
      const { port1, port2 } = new MessageChannel();
      port1.onmessage = () => {
        if (performance.now() < until) return port2.postMessage(null);
        port1.close();
        resolve();
      };
      port2.postMessage(null);
    });
  }

  // --- Links that open a new tab ---
  // Firefox's popup blocker silently drops a new tab opened by a synthetic
  // click, so a target=_blank link (or a ctrl/cmd/shift-click on any link)
  // would do nothing. While a click is dispatched, this notices such a link
  // being followed. If the page didn't handle the click itself, it cancels
  // the browser's own attempt and reports the URL, for the background to
  // open in a tab of its own.
  function watchForNewTabLink() {
    let url = null;
    const onClick = (event) => {
      if (event.defaultPrevented || url) return;
      const link = event.composedPath().find(
        (node) => (node instanceof HTMLAnchorElement || node instanceof HTMLAreaElement) && node.href
      );
      // Web pages only: navigate can't open local files either.
      if (!link || link.hasAttribute("download") || !/^https?:/i.test(link.href)) return;
      // Its own target, or the page's <base target>. A name can be a frame's.
      const named = (link.getAttribute("target") ?? document.querySelector("base[target]")?.getAttribute("target") ?? "").trim();
      const target = named.toLowerCase();
      const sameTab = ["", "_self", "_top", "_parent"].includes(target) ||
        document.querySelector(`iframe[name="${CSS.escape(named)}"], frame[name="${CSS.escape(named)}"]`);
      if (sameTab && !event.ctrlKey && !event.metaKey && !event.shiftKey) return;
      event.preventDefault();
      url = link.href;
    };
    // Added last, so the page's own click handlers on window have run.
    window.addEventListener("click", onClick);
    return {
      stop() {
        window.removeEventListener("click", onClick);
        return url;
      },
    };
  }

  // --- Keyboard ---

  // What a real mousedown focuses: the nearest focusable element at or above
  // the one clicked (crossing shadow DOM), or nothing, which takes the focus
  // away from where it was.
  const FOCUSABLE = 'a[href], area[href], button, input, select, textarea, iframe, summary, [tabindex], [contenteditable]:not([contenteditable="false"])';
  function focusForClick(el) {
    for (let node = el; node; node = parentOf(node)) {
      if (node.matches?.(FOCUSABLE) && !node.disabled) {
        node.focus({ preventScroll: true });
        return;
      }
    }
    const current = focusedElement();
    if (current && current !== document.body) current.blur?.();
  }

  // The focused element, looking inside open shadow roots.
  function focusedElement() {
    let el = document.activeElement || document.body;
    while (el?.shadowRoot?.activeElement) el = el.shadowRoot.activeElement;
    return el || document.documentElement;
  }

  // Returns false if a handler canceled the event.
  function dispatchKey(el, type, { key, code, keyCode, charCode }, modifiers = 0) {
    const legacy = type === "keypress" ? { charCode, keyCode: charCode, which: charCode } : { keyCode, which: keyCode };
    return el.dispatchEvent(new KeyboardEvent(type, {
      bubbles: true, cancelable: true, composed: true, view: window,
      key, code: code || "", repeat: false, ...legacy,
      ctrlKey: !!(modifiers & 2), altKey: !!(modifiers & 1),
      shiftKey: !!(modifiers & 8), metaKey: !!(modifiers & 4),
    }));
  }

  // Fields the browser cleans up as you go (a number field turns "-" or
  // "1." into "", since they aren't numbers yet) would lose characters when
  // typed one at a time. What was typed is kept here, so the next character
  // continues from it rather than from the cleaned-up value, while the page
  // hasn't changed the field in between.
  const typedAhead = new WeakMap(); // field -> { text, shown }
  let lastTypedField = null; // gets one change event when typing ends
  // Fields like email and number have no caret or selection a script can
  // read: these are the ones whose whole value is selected, and typing there
  // replaces it.
  const allSelected = new WeakSet();

  // Inserts text at the caret of a text field or editable element. Returns
  // whether there was somewhere to put it.
  function insertText(el, text) {
    if (isTextField(el)) {
      if (el.readOnly || el.matches(":disabled")) return false;
      const replacing = allSelected.delete(el);
      const ahead = typedAhead.get(el);
      const current = replacing ? "" : ahead && el.value === ahead.shown ? ahead.text : el.value;
      // selectionStart is null on types like email and number: append.
      const caretKnown = !replacing && current === el.value && el.selectionStart !== null;
      const start = caretKnown ? el.selectionStart : current.length;
      const end = caretKnown ? el.selectionEnd : current.length;
      const newVal = current.slice(0, start) + text + current.slice(end);
      setNativeValue(el, newVal);
      if (el.value === newVal) {
        typedAhead.delete(el);
        try {
          el.selectionStart = el.selectionEnd = start + text.length;
        } catch {
          // Those types throw on setting it; the value is right regardless.
        }
      } else {
        typedAhead.set(el, { text: newVal, shown: el.value });
      }
      el.dispatchEvent(new InputEvent("input", { bubbles: true, composed: true, inputType: "insertText", data: text }));
      lastTypedField = el;
      return true;
    }
    if (el.isContentEditable) {
      caretInto(el);
      return document.execCommand("insertText", false, text);
    }
    return false;
  }

  // Firefox puts the caret in an editor only once its window is in front, so
  // one the page focused by itself may have none: at its end, then.
  function caretInto(el) {
    const selection = window.getSelection();
    if (!selection || (selection.rangeCount && selection.anchorNode && isWithin(selection.anchorNode, el))) return;
    selection.selectAllChildren(el);
    selection.collapseToEnd();
  }

  function isEditable(el) {
    return isTextField(el) || el.isContentEditable;
  }

  // --- What the browser does for a key ---
  // A synthetic key reaches the page's handlers and does nothing else: no
  // text changes, the focus stays, no form is submitted. So what a key does in
  // a browser, unless a handler cancelled it, is done here.

  function selectAll(el) {
    if (isTextField(el)) {
      el.select();
      if (el.selectionStart === null) allSelected.add(el);
    } else if (el.isContentEditable) {
      document.execCommand("selectAll");
    } else {
      window.getSelection().selectAllChildren(document.body);
    }
  }

  // The button Enter presses in a form, if it has one.
  function defaultButton(form) {
    const isSubmit = (el) => el.matches?.('button:not([type]), button[type="submit" i], input[type="submit" i], input[type="image" i]');
    return [...form.elements].find(isSubmit) || form.querySelector('input[type="image" i]');
  }

  // Enter. Returns whether it submitted a form.
  function pressEnter(el) {
    if (el.localName === "textarea") {
      insertText(el, "\n");
    } else if (el.isContentEditable) {
      caretInto(el);
      document.execCommand("insertParagraph");
    } else if (el.localName === "input" && !/^(?:button|image|reset|submit)$/.test(el.type)) {
      // A real field gets its change event before the form is submitted.
      if (lastTypedField === el) {
        el.dispatchEvent(new Event("change", { bubbles: true }));
        lastTypedField = null;
      }
      const form = el.form;
      if (!form) return false;
      const button = defaultButton(form);
      if (button) {
        if (button.matches(":disabled")) return false;
        button.click();
      } else {
        // Without a button, only a form with one field is submitted.
        if ([...form.elements].filter((f) => isTextField(f) && f.type !== "hidden").length > 1) return false;
        form.requestSubmit();
      }
      return true;
    } else if (el.matches?.("a[href], area[href], button, input, summary")) {
      el.click();
    }
    return false;
  }

  // The elements Tab goes through, in order.
  function tabStops() {
    const stops = [];
    const visit = (root) => {
      for (const el of root.querySelectorAll("*")) {
        if (el === glowHost) continue;
        if (el.matches(FOCUSABLE) && el.tabIndex >= 0 && el.type !== "hidden" && !el.matches(":disabled") && isVisible(el)) {
          stops.push(el);
        }
        if (el.shadowRoot) visit(el.shadowRoot);
      }
    };
    visit(document);
    const positive = stops.filter((el) => el.tabIndex > 0).sort((a, b) => a.tabIndex - b.tabIndex);
    return [...positive, ...stops.filter((el) => el.tabIndex === 0)];
  }

  function moveFocus(backwards) {
    const stops = tabStops();
    if (!stops.length) return;
    const at = stops.indexOf(focusedElement());
    const next = at === -1 ? (backwards ? stops[stops.length - 1] : stops[0])
      : stops[(at + (backwards ? -1 : 1) + stops.length) % stops.length];
    next.focus({ preventScroll: false });
    if (isTextField(next)) selectAll(next); // Tab selects what's in a field
  }

  // Backspace, or Delete with `forward`.
  function deleteText(el, forward) {
    if (isTextField(el)) {
      if (el.readOnly || el.matches(":disabled")) return true;
      const value = el.value;
      const noCaret = el.selectionStart === null;
      let start = noCaret ? value.length : el.selectionStart;
      let end = noCaret ? value.length : el.selectionEnd;
      if (allSelected.delete(el)) {
        start = 0;
      } else if (start === end) {
        if (forward) end += /[\uD800-\uDBFF]/.test(value[end] || "") ? 2 : 1;
        else start -= /[\uDC00-\uDFFF]/.test(value[start - 1] || "") ? 2 : 1;
        start = Math.max(0, start);
        end = Math.min(value.length, end);
      }
      if (start === end) return true;
      setNativeValue(el, value.slice(0, start) + value.slice(end));
      if (!noCaret) el.setSelectionRange(start, start);
      el.dispatchEvent(new InputEvent("input", {
        bubbles: true, composed: true, inputType: forward ? "deleteContentForward" : "deleteContentBackward",
      }));
      lastTypedField = el;
      return true;
    }
    if (el.isContentEditable) {
      caretInto(el);
      document.execCommand(forward ? "forwardDelete" : "delete");
      return true;
    }
    return false;
  }

  // An arrow key, Home or End in a text field; `extend` (shift) moves only
  // one end of the selection.
  function moveCaret(el, key, extend) {
    if (el.selectionStart === null) return;
    const value = el.value;
    const start = el.selectionStart;
    const end = el.selectionEnd;
    const backwards = key === "ArrowLeft" || key === "ArrowUp" || key === "Home";
    const reversed = el.selectionDirection === "backward";
    const anchor = reversed ? end : start;
    let at = extend ? (reversed ? start : end) : (backwards ? start : end);
    const lineStart = (p) => (p === 0 ? 0 : value.lastIndexOf("\n", p - 1) + 1);
    const lineEnd = (p) => (value.indexOf("\n", p) === -1 ? value.length : value.indexOf("\n", p));
    if (key === "ArrowLeft" || key === "ArrowRight") {
      if (extend || start === end) at = Math.min(value.length, Math.max(0, at + (backwards ? -1 : 1)));
    } else if (key === "Home") {
      at = lineStart(at);
    } else if (key === "End") {
      at = lineEnd(at);
    } else if (el.localName === "textarea") {
      const column = at - lineStart(at);
      if (key === "ArrowUp") {
        const here = lineStart(at);
        at = here === 0 ? 0 : Math.min(lineStart(here - 1) + column, here - 1);
      } else {
        const stop = lineEnd(at);
        at = stop === value.length ? stop : Math.min(stop + 1 + column, lineEnd(stop + 1));
      }
    } else {
      return;
    }
    if (extend) el.setSelectionRange(Math.min(anchor, at), Math.max(anchor, at), at < anchor ? "backward" : "forward");
    else el.setSelectionRange(at, at);
  }

  const CARET_MOVES = {
    ArrowLeft: ["backward", "character"], ArrowRight: ["forward", "character"],
    ArrowUp: ["backward", "line"], ArrowDown: ["forward", "line"],
    Home: ["backward", "lineboundary"], End: ["forward", "lineboundary"],
  };

  // An arrow key on a <select>: the next option that can be chosen.
  function stepSelect(el, key) {
    const step = key === "ArrowUp" || key === "ArrowLeft" ? -1 : 1;
    let at = el.selectedIndex + step;
    while (el.options[at]?.disabled) at += step;
    if (!el.options[at]) return;
    el.selectedIndex = at;
    el.dispatchEvent(new Event("input", { bubbles: true, composed: true }));
    el.dispatchEvent(new Event("change", { bubbles: true, composed: true }));
  }

  // A key that scrolls: what's around the focus if that can move, else the page.
  function scrollForKey(key, shift) {
    const line = 40;
    const screenful = window.innerHeight * 0.9;
    const dy = { ArrowDown: line, ArrowUp: -line, PageDown: screenful, PageUp: -screenful, " ": shift ? -screenful : screenful, End: 1e9, Home: -1e9 }[key] || 0;
    const dx = { ArrowRight: line, ArrowLeft: -line }[key] || 0;
    scrollMoves(findScrollableAncestor(focusedElement(), dx, dy) || window, dx, dy);
  }

  // Does what the browser does for a key (given that no handler cancelled
  // it). Returns { noDefault } if it does something this can't do (ctrl+c, a
  // function key), { submitted } if a form was submitted.
  function keyDefault(key, modifiers) {
    const el = focusedElement();
    const shift = !!(modifiers & 8);
    if (modifiers & 7) {
      // ctrl or cmd+a; other shortcuts are the browser's own.
      if (!(modifiers & 1) && (modifiers & 6) && key.toLowerCase() === "a") {
        selectAll(el);
        return {};
      }
      return /^(?:Alt|Control|Meta|Shift)$/.test(key) ? {} : { noDefault: true };
    }
    switch (key) {
      case "Enter":
        return { submitted: pressEnter(el) };
      case "Tab":
        moveFocus(shift);
        return {};
      case "Backspace":
      case "Delete":
        deleteText(el, key === "Delete");
        return {};
      case "ArrowLeft":
      case "ArrowRight":
      case "ArrowUp":
      case "ArrowDown":
      case "Home":
      case "End":
        if (el.localName === "select") {
          if (key.startsWith("Arrow")) stepSelect(el, key);
        } else if (el.localName === "input" && el.type === "number" && (key === "ArrowUp" || key === "ArrowDown")) {
          if (key === "ArrowUp") el.stepUp();
          else el.stepDown();
          el.dispatchEvent(new Event("input", { bubbles: true, composed: true }));
          lastTypedField = el;
        } else if (isTextField(el)) {
          moveCaret(el, key, shift);
        } else if (el.isContentEditable) {
          window.getSelection().modify(shift ? "extend" : "move", ...CARET_MOVES[key]);
        } else {
          scrollForKey(key, shift);
        }
        return {};
      case "PageUp":
      case "PageDown":
        if (!isEditable(el)) scrollForKey(key, shift);
        return {};
      case " ":
        if (isEditable(el)) insertText(el, " ");
        else if (el.matches?.('button, input, summary, [role="button"], [role="checkbox"], [role="switch"]')) el.click();
        else scrollForKey(key, shift);
        return {};
      case "Escape":
      case "Shift":
      case "Alt":
      case "Control":
      case "Meta":
        return {};
      default:
        if ([...key].length === 1) {
          insertText(el, key);
          return {};
        }
        return { noDefault: true };
    }
  }

  // --- Selection by clicking ---
  // Synthetic clicks don't move the caret or select anything: done here, so
  // what's typed next lands where it would.

  function isWordCharacter(ch) {
    return /[\p{L}\p{N}_]/u.test(ch || "");
  }

  function wordAt(text, at) {
    let start = Math.min(at, text.length);
    if (!isWordCharacter(text[start]) && isWordCharacter(text[start - 1])) start--;
    if (!isWordCharacter(text[start])) return [start, start];
    let end = start;
    while (start > 0 && isWordCharacter(text[start - 1])) start--;
    while (end < text.length && isWordCharacter(text[end])) end++;
    return [start, end];
  }

  // detail: how many clicks in a row. One places the caret, two select a word,
  // three a line (or paragraph, in page text).
  function selectForClick(el, x, y, detail) {
    const point = document.caretPositionFromPoint(x, y);
    if (isTextField(el)) {
      if (el.selectionStart === null) {
        // No caret to place here: two clicks or more select all of it.
        if (detail >= 2) selectAll(el);
        else allSelected.delete(el);
        return;
      }
      allSelected.delete(el);
      const value = el.value;
      const at = point?.offsetNode === el ? point.offset : el.selectionStart;
      if (detail === 1) {
        if (point?.offsetNode === el) el.setSelectionRange(at, at);
      } else if (detail === 2) {
        el.setSelectionRange(...wordAt(value, at));
      } else if (el.localName === "textarea") {
        const start = at === 0 ? 0 : value.lastIndexOf("\n", at - 1) + 1;
        const stop = value.indexOf("\n", at);
        el.setSelectionRange(start, stop === -1 ? value.length : stop);
      } else {
        el.select();
      }
      return;
    }
    if (!point?.offsetNode) return;
    const selection = window.getSelection();
    const { offsetNode: node, offset } = point;
    if (detail === 1) {
      selection.collapse(node, offset);
    } else if (detail === 2) {
      if (node.nodeType !== 3) return;
      const [start, end] = wordAt(node.data, offset);
      selection.setBaseAndExtent(node, start, node, end);
    } else {
      let block = node.nodeType === 3 ? node.parentElement : node;
      while (block && parentOf(block) && getComputedStyle(block).display.startsWith("inline")) block = parentOf(block);
      if (block) selection.selectAllChildren(block);
    }
  }

  // --- Mouse ---
  // Pages listen for pointer events as much as for mouse events, and for the
  // ones sent when the mouse gets to an element: mouseover, mouseenter. A page's
  // CSS :hover stays as it is: only the real mouse sets that.
  let hovered = null; // the element the synthetic mouse is over

  function mouseInit(x, y, modifiers, extra = {}) {
    return {
      // composed: real events cross shadow DOM boundaries, and the element
      // may be inside a shadow root.
      bubbles: true, cancelable: true, composed: true, view: window,
      clientX: x, clientY: y, button: 0, buttons: 0, detail: 0,
      ctrlKey: !!(modifiers & 2), altKey: !!(modifiers & 1),
      shiftKey: !!(modifiers & 8), metaKey: !!(modifiers & 4),
      ...extra,
    };
  }

  function firePointer(el, type, init) {
    return el.dispatchEvent(new PointerEvent(type, {
      ...init, pointerId: 1, pointerType: "mouse", isPrimary: true, width: 1, height: 1,
      pressure: init.buttons ? 0.5 : 0,
    }));
  }

  // pointer<name>, then mouse<name>.
  function fireBoth(el, name, init) {
    firePointer(el, `pointer${name}`, init);
    return el.dispatchEvent(new MouseEvent(`mouse${name}`, init));
  }

  function moveMouseTo(el, init) {
    if (el !== hovered) {
      const from = hovered?.isConnected ? hovered : null;
      const chain = (node) => {
        const nodes = [];
        for (let n = node; n; n = parentOf(n)) nodes.push(n);
        return nodes;
      };
      const left = from ? chain(from) : [];
      const entered = chain(el);
      const edge = { bubbles: false, cancelable: false, composed: false };
      if (from) {
        fireBoth(from, "out", { ...init, relatedTarget: el });
        for (const node of left) {
          if (!entered.includes(node)) fireBoth(node, "leave", { ...init, ...edge, relatedTarget: el });
        }
      }
      fireBoth(el, "over", { ...init, relatedTarget: from });
      for (const node of [...entered].reverse()) {
        if (!left.includes(node)) fireBoth(node, "enter", { ...init, ...edge, relatedTarget: from });
      }
      hovered = el;
    }
    fireBoth(el, "move", init);
  }

  // The mouse leaves what it's over, toward `toward`: leave events for what
  // isn't also around `toward`, as a real move there would fire.
  function leaveHovered(init, toward) {
    const from = hovered?.isConnected ? hovered : null;
    hovered = null;
    if (!from) return;
    const around = new Set();
    for (let node = toward; node; node = parentOf(node)) around.add(node);
    fireBoth(from, "out", { ...init, relatedTarget: toward });
    for (let node = from; node && !around.has(node); node = parentOf(node)) {
      fireBoth(node, "leave", { ...init, bubbles: false, cancelable: false, composed: false, relatedTarget: toward });
    }
  }

  // A press of the button; whether the page let it go ahead. A page that
  // cancels pointerdown gets no mousedown, as with a real mouse, but the press
  // still counts.
  function pressMouse(el, init) {
    if (!firePointer(el, "pointerdown", init)) return true;
    return el.dispatchEvent(new MouseEvent("mousedown", init));
  }

  function releaseMouse(el, init) {
    fireBoth(el, "up", init);
  }

  // --- Human-like mouse movement (the humanize setting) ---
  // The mouse goes to its point along a curve, slowing near the end, taking
  // longer the farther it goes (Fitts's law), and waits a moment before it
  // presses. Where it acts doesn't change, only the way there.
  let mouseAt = null; // where the synthetic mouse last was in this document
  const HUMAN_PACE = { fast: 0.6, natural: 1, relaxed: 1.6 };

  function randomBetween(low, high) {
    return low + Math.random() * (high - low);
  }

  function humanPause(speed, low, high) {
    return sleep(randomBetween(low, high) * (HUMAN_PACE[speed] || 1));
  }

  // Humanized input takes time after its message arrived. It's planned to be
  // done, and answered, before the background stops waiting (msg.deadline,
  // less the margin), and it stops before pressing anything once that's too
  // late, or once Claude no longer has this tab (its glow was removed).
  let releasedAt = 0;
  // `released`: Claude no longer has the tab (otherwise it ran out of time).
  class InputStopped extends Error {
    constructor(released = false) {
      super(released ? "released" : "expired");
      this.released = released;
    }
  }
  function timeFor(msg) {
    return typeof msg?.deadline === "number" ? msg.deadline - CONTENT_DEADLINE_MARGIN_MS - Date.now() : Infinity;
  }
  function goOn(msg, since, needs = 0) {
    if (releasedAt >= since) throw new InputStopped(true);
    if (timeFor(msg) < needs) throw new InputStopped();
  }
  const failure = (e) => (e instanceof InputStopped ? { error: e.message } : { error: `${e?.name || "Error"}: ${e?.message || e}` });

  // `within`: how long the way there may take at most; `since`: when the
  // action began (it stops if the tab was lost since).
  async function travelTo(x, y, modifiers, speed, buttons = 0, within = Infinity, since = Date.now()) {
    const pace = HUMAN_PACE[speed] || 1;
    const from = mouseAt || { x: x + randomBetween(-300, 300), y: y + randomBetween(-200, 200) };
    mouseAt = { x, y };
    const dx = x - from.x;
    const dy = y - from.y;
    const distance = Math.hypot(dx, dy);
    if (distance < 3) return;
    const duration = Math.min(Math.min(900, 120 + 110 * Math.log2(1 + distance / 20)) * pace, Math.max(0, within));
    // Two control points off the straight line, on the same side.
    const bend = randomBetween(-0.25, 0.25) * Math.min(distance, 400);
    const [nx, ny] = [-dy / distance, dx / distance];
    const c1 = [from.x + dx * 0.3 + nx * bend, from.y + dy * 0.3 + ny * bend];
    const c2 = [from.x + dx * 0.75 + nx * bend * 0.4, from.y + dy * 0.75 + ny * bend * 0.4];
    // Timed by the clock, not by a count of steps: in a tab the user isn't
    // looking at, Firefox runs a page's timers at most once a second, so the
    // way there has fewer points but takes as long.
    const start = performance.now();
    for (let s = 0; s < 1; ) {
      await sleep(16);
      if (releasedAt >= since) throw new InputStopped(true);
      s = duration ? Math.min(1, (performance.now() - start) / duration) : 1;
      const t = s < 0.5 ? 2 * s * s : 1 - (2 - 2 * s) ** 2 / 2;
      const u = 1 - t;
      const px = u ** 3 * from.x + 3 * u * u * t * c1[0] + 3 * u * t * t * c2[0] + t ** 3 * x;
      const py = u ** 3 * from.y + 3 * u * u * t * c1[1] + 3 * u * t * t * c2[1] + t ** 3 * y;
      moveMouseTo(elementAtPoint(px, py) || document.documentElement, mouseInit(px, py, modifiers, { buttons }));
      pointAt(px, py);
    }
  }

  // --- Files (upload_image, file_upload) ---
  // Files given as { name, type, data (base64) }, in a DataTransfer: what a
  // file input takes. (Not for a drop: a page doesn't see the files of a
  // DataTransfer this script made, only of one it made itself.)
  function filesTransfer(files) {
    const transfer = new DataTransfer();
    for (const { name, type, data } of files) {
      const binary = atob(data);
      const bytes = new Uint8Array(binary.length);
      for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
      transfer.items.add(new File([bytes], name, { type }));
    }
    return transfer;
  }

  // A drag of an element with draggable=true: the browser's own drag events.
  // `points` are the steps of the way. Returns whether the drop was accepted.
  async function dragAndDrop(source, points, modifiers) {
    const dataTransfer = new DataTransfer();
    const fire = (el, type, [x, y]) => el.dispatchEvent(new DragEvent(type, { ...mouseInit(x, y, modifiers), dataTransfer }));
    if (!fire(source, "dragstart", points[0])) return false;
    let over = null;
    let accepted = false;
    for (const point of points) {
      const target = elementAtPoint(...point) || document.documentElement;
      if (target !== over) {
        if (over) fire(over, "dragleave", point);
        fire(target, "dragenter", point);
        over = target;
      }
      fire(source, "drag", point);
      accepted = !fire(over, "dragover", point);
      pointAt(...point);
      await sleep(20);
    }
    const last = points[points.length - 1];
    if (accepted) fire(over, "drop", last);
    fire(source, "dragend", last);
    return accepted;
  }

  // --- Scrolling ---

  // Whether a user-scrollable element can still move by (dx, dy).
  function canScroll(node, dx, dy) {
    const style = getComputedStyle(node);
    const canY = dy !== 0 && /auto|scroll|overlay/.test(style.overflowY) &&
      (dy > 0 ? node.scrollTop + node.clientHeight < node.scrollHeight - 1 : node.scrollTop > 0);
    const canX = dx !== 0 && /auto|scroll|overlay/.test(style.overflowX) &&
      (dx > 0 ? node.scrollLeft + node.clientWidth < node.scrollWidth - 1 : node.scrollLeft > 0);
    return canY || canX;
  }

  // Nearest element (from el upwards, body included) that can still scroll by
  // (dx, dy); null means the page itself should scroll.
  function findScrollableAncestor(el, dx, dy) {
    for (let node = el; node && node !== document.documentElement; node = parentOf(node)) {
      if (canScroll(node, dx, dy)) return node;
    }
    return null;
  }

  // Whether el is inside a part of the page that scrolls by itself, even if
  // it's at its end: a modal's list, say.
  function inScrollingPart(el) {
    for (let node = el; node && node !== document.body && node !== document.documentElement; node = parentOf(node)) {
      const style = getComputedStyle(node);
      const scrollsY = /auto|scroll|overlay/.test(style.overflowY) && node.scrollHeight > node.clientHeight + 1;
      const scrollsX = /auto|scroll|overlay/.test(style.overflowX) && node.scrollWidth > node.clientWidth + 1;
      if (scrollsY || scrollsX) return true;
    }
    return false;
  }

  // Whether el is inside a fixed layer over most of the window, as a cookie
  // wall or a modal is.
  function inOverlay(el) {
    for (let node = el; node; node = parentOf(node)) {
      if (getComputedStyle(node).position !== "fixed") continue;
      const rect = node.getBoundingClientRect();
      if (rect.width * rect.height > window.innerWidth * window.innerHeight * 0.5) return true;
    }
    return false;
  }

  // Scroll target (an element or window) instantly; true if it actually moved.
  function scrollMoves(target, dx, dy) {
    const pos = () => (target === window ? [window.scrollX, window.scrollY] : [target.scrollLeft, target.scrollTop]);
    const [x0, y0] = pos();
    target.scrollBy({ left: dx, top: dy, behavior: "instant" });
    const [x1, y1] = pos();
    return x0 !== x1 || y0 !== y1;
  }

  // html or body hides overflow in this direction *and* has content cut off.
  // Apps that hide overflow by design (an inner pane scrolls) don't count.
  function isScrollLocked(dx, dy) {
    return [document.documentElement, document.body].some((node) => {
      if (!node) return false;
      const style = getComputedStyle(node);
      const lockedY = dy !== 0 && /hidden|clip/.test(style.overflowY) && node.scrollHeight > node.clientHeight + 1;
      const lockedX = dx !== 0 && /hidden|clip/.test(style.overflowX) && node.scrollWidth > node.clientWidth + 1;
      return lockedY || lockedX;
    });
  }

  // Inline !important beats the page's stylesheet !important, and setting it
  // through the CSSOM isn't blocked by the page's CSP (a <style> tag can be).
  function unlockScroll() {
    for (const node of [document.documentElement, document.body]) {
      if (node) node.style.setProperty("overflow", "auto", "important");
    }
  }

  // --- Glow while Claude is working in this tab ---
  // A pulsing border and a small label. It ignores the mouse (and
  // elementFromPoint), lives in a closed shadow root so page styles can't
  // reach it, and removes itself a few seconds after the last refresh, so it
  // can't get stuck if the extension or Claude goes away mid-task.

  const GLOW_LINGER_MS = 4000;
  let glowHost = null;
  // One left by this script before the extension was updated or reloaded:
  // its timers are gone, so it would never fade.
  for (const stale of document.querySelectorAll("claude-mcp-glow")) stale.remove();
  let glowTimer = null;
  let glowPlacer = null;

  // Everything outside an open modal dialog is inert, and drawn underneath it:
  // what the user should be able to press goes into the dialog then, on the top
  // layer (where the dialog's own place and size don't matter).
  function putOnPage(host) {
    let top = document.elementFromPoint(0, 0);
    while (top?.shadowRoot?.elementFromPoint(0, 0) && top.shadowRoot.elementFromPoint(0, 0) !== top) top = top.shadowRoot.elementFromPoint(0, 0);
    while (top && !top.matches("dialog:modal")) top = parentOf(top);
    const dialog = top || [...document.querySelectorAll("dialog:modal")].at(-1);
    const home = dialog || document.documentElement;
    if (host.parentNode === home) return;
    host.popover = dialog ? "manual" : null;
    home.appendChild(host);
    if (dialog) host.showPopover();
  }

  function buildGlow() {
    const host = document.createElement("claude-mcp-glow");
    host.style.cssText =
      "all: initial !important; position: fixed !important; inset: 0 !important; z-index: 2147483647 !important; pointer-events: none !important; display: block !important;";
    const root = host.attachShadow({ mode: "closed" });
    root.innerHTML = `
      <style>
        :host { --glow: 217, 119, 87; }
        .frame {
          position: fixed; inset: 0; pointer-events: none;
          box-shadow: inset 0 0 0 2px rgba(var(--glow), 0.9), inset 0 0 28px 4px rgba(var(--glow), 0.45);
          animation: breathe 2.4s ease-in-out infinite;
        }
        .label {
          position: fixed; left: 50%; bottom: 14px; transform: translateX(-50%);
          pointer-events: none; white-space: nowrap;
          display: flex; align-items: center; gap: 9px;
          font: 600 12px/1 system-ui, -apple-system, "Segoe UI", sans-serif;
          color: #fff; background: rgba(var(--glow), 0.92);
          padding: 4px 4px 4px 11px; border-radius: 99px;
          box-shadow: 0 2px 10px rgba(0, 0, 0, 0.25);
        }
        .stop {
          pointer-events: auto; cursor: pointer;
          font: 700 12px/1 system-ui, -apple-system, "Segoe UI", sans-serif;
          color: rgb(var(--glow)); background: #fff;
          border: 0; border-radius: 99px; padding: 4px 10px; margin: 0;
        }
        .stop:hover { background: #ffe9e1; }
        .stop:disabled { cursor: default; opacity: 0.7; }
        .cursor {
          position: fixed; left: 0; top: 0; width: 22px; height: 22px; display: none; pointer-events: none;
          filter: drop-shadow(0 1px 2px rgba(0, 0, 0, 0.45));
          transition: left 0.18s ease-out, top 0.18s ease-out;
        }
        @keyframes breathe { 50% { box-shadow: inset 0 0 0 2px rgba(var(--glow), 0.55), inset 0 0 14px 2px rgba(var(--glow), 0.25); } }
        @media (prefers-reduced-motion: reduce) { .frame { animation: none; } .cursor { transition: none; } }
      </style>
      <div class="frame"></div>
      <svg class="cursor" viewBox="0 0 22 22"><path d="M2 2 L2 18 L6.5 13.8 L9.6 20.6 L12.6 19.2 L9.6 12.6 L15.6 12.6 Z" fill="rgb(217, 119, 87)" stroke="#fff" stroke-width="1.5" stroke-linejoin="round"/></svg>
      <div class="label"><span class="text">Claude is using this tab</span><button class="stop" type="button" title="Stop what Claude is doing in this tab">Stop</button></div>`;
    glowCursor = root.querySelector(".cursor");
    glowText = root.querySelector(".text");
    glowStop = root.querySelector(".stop");
    // Only the user's own click: a page can't press it (nor can Claude,
    // whose clicks are synthetic and pass through it: see elementAtPoint).
    glowStop.addEventListener("click", (event) => {
      if (!event.isTrusted) return;
      event.stopPropagation();
      glowStop.disabled = true;
      glowStop.textContent = "Stopping…";
      chrome.runtime.sendMessage({ type: "userStop" }).catch(() => {});
    });
    return host;
  }
  let glowText = null;
  let glowStop = null;

  // Shows where Claude's mouse is, for the user watching: a pointer with its
  // tip at the point, which fades with the glow and is hidden in screenshots
  // like it. (Only the page itself shows it: a frame's points are passed down
  // from the page, which shows them where they are.)
  let glowCursor = null;
  function pointAt(x, y) {
    if (window !== window.top) return;
    showGlow();
    glowCursor.style.display = "block";
    glowCursor.style.left = `${x - 2}px`;
    glowCursor.style.top = `${y - 2}px`;
  }

  // Until when a screenshot keeps it hidden: a mouse still on its way (or a
  // click) doesn't show it in the picture. Ends when the screenshot's done.
  let hiddenForCaptureUntil = 0;

  function showGlow(label) {
    if (!glowHost) glowHost = buildGlow();
    glowText.textContent = label || "Claude is using this tab";
    if (!glowHost.isConnected) {
      glowStop.disabled = false;
      glowStop.textContent = "Stop";
    }
    putOnPage(glowHost);
    glowPlacer ||= setInterval(() => putOnPage(glowHost), 300); // (a dialog can open or close meanwhile)
    if (Date.now() >= hiddenForCaptureUntil) glowHost.style.setProperty("visibility", "visible", "important");
    clearTimeout(glowTimer);
    glowTimer = setTimeout(removeGlow, GLOW_LINGER_MS);
  }

  function removeGlow() {
    clearTimeout(glowTimer);
    clearInterval(glowPlacer);
    glowPlacer = null;
    glowHost?.remove();
  }

  // Hidden (not removed) while a screenshot is taken; resolves once the page
  // has painted without it. A tab the user isn't looking at isn't painted
  // until it's captured, so there's nothing to wait for.
  function hideGlowForCapture() {
    hiddenForCaptureUntil = Date.now() + 10000;
    if (!glowHost?.isConnected) return Promise.resolve();
    glowHost.style.setProperty("visibility", "hidden", "important");
    if (document.hidden) return Promise.resolve();
    return new Promise((resolve) => {
      const done = () => resolve();
      requestAnimationFrame(() => requestAnimationFrame(done));
      setTimeout(done, 150); // rAF doesn't run in background tabs
    });
  }

  // --- How the page reacts to what's done in it ---
  // How long after the last action here (the user's while recording, or
  // Claude's) the page went on changing: a profile's next step waits as long
  // (see letPageReact in profiles.js).

  const REACTION_MS = 5000; // a change that comes later isn't taken for one
  let reaction = null; // { at, changedAt }: the last action, and the page's last change after it
  let reactionTimer = null;
  const reactions = new MutationObserver((changes) => {
    const own = ({ target, addedNodes, removedNodes }) => isOurs(target) ||
      (addedNodes.length + removedNodes.length > 0 && [...addedNodes, ...removedNodes].every(isOurs));
    const theirs = changes.filter((change) => !own(change));
    if (!theirs.length) return;
    if (reaction && Date.now() - reaction.at < REACTION_MS) reaction.changedAt = Date.now();
    if (recordingOn) noteReveals(theirs);
  });

  function noteAction() {
    reaction = { at: Date.now(), changedAt: 0 };
    watchChanges();
  }
  function watchChanges() {
    reactions.observe(document, {
      subtree: true, childList: true, characterData: true,
      attributeFilter: ["class", "style", "hidden", "open", "disabled", "aria-hidden", "aria-expanded"],
    });
    clearTimeout(reactionTimer);
    if (!recordingOn) reactionTimer = setTimeout(() => reactions.disconnect(), REACTION_MS);
  }

  // Before the next action: that time in ms, if it's more than a moment, or
  // "page" if nothing was done in this page yet (the last action led to it).
  function waitedFor() {
    if (!reaction) return "page";
    const took = reaction.changedAt - reaction.at;
    return took >= 100 ? took : undefined;
  }

  // --- Anchors: an element described so it can be found again ---
  // A profile (see profiles.js) keeps, for each element it acts on, what a
  // person would call it (its role and name, or its text), which of the
  // elements called that it was, and where it was in the page (a CSS path).
  // Playing it finds the element by those, on the page as it is then.

  const ANCHOR_CLIMB = 4; // levels up to the control around what was clicked
  const ANCHOR_POOL_MAX = 4000; // elements of one tag compared at most

  // The rich text editor el is in (the whole of it), or null.
  function editorOf(el) {
    if (el.matches?.("input, textarea, select")) return null;
    let editor = null;
    for (let node = el; node?.isContentEditable; node = node.parentElement) editor = node;
    return editor;
  }

  // The button around an icon, the link around its text, the editor around
  // what's written in it.
  function anchorElement(el) {
    const editor = editorOf(el);
    if (editor && editor !== document.body && editor !== document.documentElement) return editor;
    let node = el;
    for (let i = 0; node && i <= ANCHOR_CLIMB; i++, node = parentOf(node)) {
      if (node.nodeType === 1 && isInteractive(node)) return node;
    }
    return el;
  }

  // In a shadow root, the path to its host comes first, then `IN_SHADOW`.
  const IN_SHADOW = " >>> ";
  const shadowOf = (el) => (el.getRootNode() instanceof ShadowRoot ? el.getRootNode() : null);
  function cssPath(el) {
    const root = shadowOf(el) || document;
    const parts = [];
    // (As far up as it takes for the path to lead to this element alone.)
    const unclear = () => parts.length < 10 || root.querySelectorAll(parts.join(" > ")).length > 1;
    for (let node = el; node?.nodeType === 1 && node !== document.documentElement && unclear(); node = node.parentElement) {
      if (node.id && root.querySelectorAll(`#${CSS.escape(node.id)}`).length === 1) {
        parts.unshift(`#${CSS.escape(node.id)}`);
        break;
      }
      parts.unshift(pathPart(node));
    }
    const path = parts.join(" > ");
    return root === document ? path : cssPath(root.host) + IN_SHADOW + path;
  }

  function pathPart(node) {
    const part = CSS.escape(node.localName);
    const same = [...(node.parentNode?.children || [])].filter((child) => child.localName === node.localName);
    return same.length > 1 ? `${part}:nth-of-type(${same.indexOf(node) + 1})` : part;
  }

  // The element a path leads to; null if it could be several.
  function atPath(css) {
    let root = document;
    let el = null;
    for (const part of css.split(IN_SHADOW)) {
      const found = root?.querySelectorAll(part) || [];
      el = found.length === 1 ? found[0] : null;
      root = el?.shadowRoot;
    }
    return el;
  }

  // The page's open shadow roots, those inside others too.
  function shadowRoots(root = document, found = []) {
    for (const el of root.querySelectorAll("*")) {
      if (!el.shadowRoot) continue;
      found.push(el.shadowRoot);
      shadowRoots(el.shadowRoot, found);
    }
    return found;
  }

  const anchorText = (el) => (el.innerText || el.textContent || "").trim().replace(/\s+/g, " ").slice(0, 120);
  // (<input type="submit" value="Send">: what it says is its value.)
  const buttonValue = (el) => (el.localName === "input" && /^(submit|button|reset)$/i.test(el.getAttribute("type") || "") ? el.value.trim() : "");
  const anchorName = (el) => (getAccessibleName(el) || buttonValue(el)).slice(0, 200);

  // Whether el is what the anchor describes, by role, name (or text) and type.
  // One with neither name nor text (an icon) fits only what has neither.
  function fitsAnchor(el, anchor) {
    if (!el || el.nodeType !== 1 || (!isVisible(el) && !anchor.hidden)) return false;
    if ((getRole(el) || "") !== anchor.role) return false;
    if (anchor.type && (el.getAttribute("type") || "").toLowerCase() !== anchor.type) return false;
    if (anchor.name) return anchorName(el) === anchor.name;
    if (anchor.text) return anchorText(el) === anchor.text;
    const name = anchorName(el);
    // (What an editor or a text area holds isn't what it's called.)
    if (editorOf(el)) return !name || name.startsWith(anchorText(el) || name + " ");
    return !name && (el.localName === "textarea" || !anchorText(el));
  }

  // The visible elements the anchor describes, in page order.
  function sameAsAnchor(anchor) {
    const pool = anchor.css?.includes(IN_SHADOW)
      ? shadowRoots().flatMap((root) => [...root.querySelectorAll(CSS.escape(anchor.tag))])
      : document.getElementsByTagName(anchor.tag);
    const out = [];
    for (let i = 0; i < pool.length && i < ANCHOR_POOL_MAX; i++) {
      if (fitsAnchor(pool[i], anchor)) out.push(pool[i]);
    }
    return out;
  }

  // The text of the row (item, card) an element is in tells it from others
  // like it, which a changed list has at other places. A row is what holds
  // one of several like it, or a list's item; "" if there's no such text, or
  // so much of it that it's a part of the page rather than a row.
  const ROWS = "li, tr, [role=row], [role=listitem], [role=treeitem]";
  const MAX_ROW_TEXT = 500;
  const rowText = (el) => (el.innerText || el.textContent || "").trim().replace(/\s+/g, " ");

  function rowAround(el, same) {
    const holds = new Map(); // element -> how many of `same` are in it
    for (const one of same) {
      for (let up = one; up; up = parentOf(up)) holds.set(up, (holds.get(up) || 0) + 1);
    }
    const own = rowText(el);
    for (let row = el; row && row !== document.body && row !== document.documentElement; row = parentOf(row)) {
      const text = rowText(row);
      if (text.length > MAX_ROW_TEXT) return "";
      if (text && text !== own && (row.matches(ROWS) || holds.get(parentOf(row)) > holds.get(row))) return text;
    }
    return "";
  }

  // Of the elements like the anchor's, the one in the row it was in: null if
  // that row isn't there, or if it can't be told which one it is.
  function findInRow(anchor, same, byPlace) {
    const inRow = [];
    for (const el of same) {
      const path = [];
      for (let up = el; up; path.unshift(pathPart(up)), up = parentOf(up)) {
        const text = rowText(up);
        if (text === anchor.row) inRow.push({ el, there: el === byPlace || anchor.css.endsWith(path.join(" > ")) });
        if (text.length >= anchor.row.length) break;
      }
    }
    // (By its place in the row, too: a row can have several icons.)
    const there = inRow.filter((one) => one.there);
    const left = (there.length || !(anchor.name || anchor.text) ? there : inRow).map((one) => one.el);
    return [byPlace, same[anchor.nth || 0]].find((el) => left.includes(el)) || (left.length === 1 ? left[0] : null);
  }

  function anchorOf(el) {
    if (!el || el.nodeType !== 1 || el === document.body || el === document.documentElement) return null;
    const node = anchorElement(el);
    if (shadowOf(node)) watchPasswords(shadowOf(node));
    const anchor = { role: getRole(node) || "", name: anchorName(node), tag: node.localName, css: cssPath(node) };
    const text = anchorText(node);
    // (What an editor holds isn't what it's called.)
    if (editorOf(node)) {
      if (text && anchor.name.startsWith(text)) anchor.name = "";
    } else if (!anchor.name && text) {
      anchor.text = text;
    }
    const type = node.getAttribute("type");
    if (type) anchor.type = type.toLowerCase();
    if (!isVisible(node)) anchor.hidden = true; // (a checkbox behind a drawn one)
    const same = sameAsAnchor(anchor);
    const nth = same.indexOf(node);
    if (nth > 0) anchor.nth = nth;
    const row = editorOf(node) ? "" : rowAround(node, same);
    if (row) anchor.row = row;
    // (The only one called that: its row only counts if there are more later.)
    if (row && same.length < 2 && (anchor.name || anchor.text)) anchor.alone = true;
    return anchor;
  }

  function findByAnchor(anchor) {
    if (!anchor?.tag) return null;
    let byPlace = null;
    try {
      byPlace = anchor.css ? atPath(anchor.css) : null;
    } catch {
      // (A path this page can't parse.)
    }
    if (anchor.row) {
      const rows = sameAsAnchor(anchor);
      if (!anchor.alone || rows.length > 1) return findInRow(anchor, rows, byPlace);
    }
    if (fitsAnchor(byPlace, anchor)) return byPlace;
    const same = sameAsAnchor(anchor);
    // Known by its place alone, and not there: another icon may do something
    // else entirely. Only a text field can be told, if it's the only one.
    if (!anchor.name && !anchor.text) return same.length === 1 && isEditable(same[0]) ? same[0] : null;
    // (Fewer of them than there were: which one was meant can't be told.)
    if (same.length) return same[anchor.nth || 0] || null;
    // Where it was, the same kind of element, its name changed (a count in
    // a button, say). Not for one that was known by its name.
    if (byPlace && isVisible(byPlace) && byPlace.localName === anchor.tag && (getRole(byPlace) || "") === anchor.role && !anchor.name) return byPlace;
    return null;
  }

  async function waitForAnchor(anchor, waitMs) {
    const until = Date.now() + Math.max(0, Math.min(Number(waitMs) || 0, 10000));
    for (;;) {
      const el = findByAnchor(anchor);
      if (el) return { ref: getOrAssignRef(el), state: toggleState(el) };
      if (Date.now() >= until) {
        const what = `${anchor.role || anchor.tag}${anchor.name ? ` "${anchor.name.slice(0, 60)}"` : anchor.text ? ` "${anchor.text.slice(0, 60)}"` : ""}`;
        if (anchor.row && !anchor.alone) return { error: `no ${what} in the row "${anchor.row.slice(0, 80)}" on the page` };
        return { error: `no ${what} ${anchor.name || anchor.text ? "on the page" : "where it was, and it has no name to find it by"}` };
      }
      await new Promise((resolve) => setTimeout(resolve, 200));
    }
  }

  // Whether a switch or a toggle button is on ("true", "false"); undefined
  // for anything else.
  const toggleState = (el) => el.getAttribute("aria-checked") ?? el.getAttribute("aria-pressed") ?? undefined;
  // What a click makes of that.
  function stateAfter(el, before = toggleState(el)) {
    if (before === undefined) return undefined;
    return before === "true" && !/radio/.test(getRole(el) || "") ? "false" : "true";
  }

  // Where in an element a point is, as parts of its width and height, if it
  // matters: in a canvas, a map or a calendar's day, not on a button or in a
  // line of text.
  const ONE_THING = "a, button, input, select, textarea, label, summary, option, [role=button], [role=link], [role=checkbox], [role=radio], [role=switch], [role=tab], [role=option], [role^=menuitem]";
  function spotIn(el, x, y) {
    const r = el.getBoundingClientRect();
    if (!r.width || !r.height || el.matches(ONE_THING) || editorOf(el) || (r.height < 60 && anchorText(el))) return undefined;
    return [(x - r.left) / r.width, (y - r.top) / r.height].map((part) => Math.round(Math.min(Math.max(part, 0), 1) * 1e4) / 1e4);
  }

  // Whether typing into a field leaves nothing of what it holds.
  function typesAfresh(el) {
    if (isTextField(el)) return !el.value || allSelected.has(el) || (el.selectionStart === 0 && el.selectionEnd === el.value.length);
    return Boolean(editorOf(el)) && isEmptyEditor(editorOf(el));
  }

  // Fields that were type=password at some time: a "show password" button
  // makes them ordinary text fields.
  const passwordFields = new WeakSet();
  const passwordWatcher = new MutationObserver((changes) => {
    for (const { target, oldValue } of changes) {
      if ((oldValue || "").toLowerCase() === "password") passwordFields.add(target);
    }
  });
  const watchPasswords = (root) => passwordWatcher.observe(root, { subtree: true, attributeFilter: ["type"], attributeOldValue: true });
  watchPasswords(document);

  // "user_password", "loginPassword" and "cvv2" as words: "user password",
  // "login password", "cvv 2".
  const asWords = (name) => name
    .normalize("NFD").replace(/\p{M}/gu, "")
    .replace(/[a-z](?=[A-Z])|[A-Z](?=[A-Z][a-z])|[A-Za-z](?=\d)|\d(?=[A-Za-z])/g, "$& ")
    .replace(/[^A-Za-z0-9]+/g, " ")
    .toLowerCase()
    .trim();

  const SECRET_WORDS = new RegExp([
    /\bpass\b|pass ?(word|code)|passwd|\bpin\b|\bssn\b/,
    /\b(otp|otc|totp|mfa|2 ?fa)\b|one ?time|two ?factor|\bcvv\b|\bcvc\b|card ?(number|num\b|no\b)|\bcc ?(number|num|no)\b/,
    /passwort|kennwort|contrasena|mot de passe|\bsenha\b|wachtwoord|losenord|\bsifre|mat khau/,
    // A code by itself ("Enter code"), or one of these: not a postal or a
    // promotion code.
    /^(enter )?(the |your )?(\d )?(digit )?(code|codigo|codice|kode|kod)( \d)?$/,
    // One of the boxes a code goes into ("Digit 1 of 6").
    /\bdigit \d/,
    /\b(verif\w*|auth|authentication|authenticator|confirm\w*|security|access|log ?in|sign ?in|sms|e ?mail|backup|recovery|digit|pin|temporary) ?(code|codigo|kode)\b/,
    /\b(code|codigo|codice|kode) (de |di |d )?(verif\w*|auth\w*|confirm\w*|secur\w*|segur\w*|acces\w*|sicurezza)/,
  ].map((words) => words.source).join("|"));
  const SECRET_IN_OTHER_SCRIPTS = /密[碼码]|口令|[驗验][證证][碼码]|校[驗验][碼码]|[動动][態态][碼码]|卡[號号]|パスワード|暗証番号|認証(コード|番号)|確認コード|カード番号|비밀번호|인증\s?(번호|코드)|카드\s?번호|парол|код (подтверждения|из)|номер карты|hasło/i;
  const SIGN_IN = /\b(sign ?(in|on)|log ?(in|on)|auth|authenticate|authentication|verif\w*|challenge|checkpoint|two ?(step|factor)|2 ?fa|mfa|totp|otp)\b/;

  // Whether digits are a card's: 13 to 19 of them, with the right check digit.
  function isCardNumber(digits) {
    if (!/^\d{13,19}$/.test(digits)) return false;
    const sum = [...digits].reverse().reduce((total, digit, i) => total + (i % 2 ? [0, 2, 4, 6, 8, 1, 3, 5, 7, 9][digit] : Number(digit)), 0);
    return sum % 10 === 0;
  }

  // One of a few boxes in a row that take a character each: a code's.
  function isCodeBox(el) {
    const box = 'input[maxlength="1"]';
    let around = el.matches(box) ? el.parentElement : null;
    for (let up = 0; around && up < 4; up++, around = around.parentElement) {
      if (around.querySelectorAll(box).length > 2) return true;
    }
    return false;
  }

  // Fields whose values a profile doesn't keep: passwords, one-time codes,
  // card numbers. By what the field is called, or by what's in it: a card's
  // number, or a few digits in a sign-in form that aren't the user's name.
  function isSensitiveField(el) {
    if (!el?.matches?.("input, textarea")) return false;
    const type = (el.getAttribute("type") || "").toLowerCase();
    if (type === "password" || passwordFields.has(el)) return true;
    if (/^(checkbox|radio|button|submit|reset|image|range|color|file)$/.test(type)) return false;
    if (isCodeBox(el)) return true;
    const autocomplete = (el.getAttribute("autocomplete") || "").toLowerCase();
    if (/one-time-code|current-password|new-password|\bcc-|transaction-/.test(autocomplete)) return true;
    const hints = [el.name, el.id, el.getAttribute("aria-label"), el.getAttribute("placeholder"), getAccessibleName(el)].filter((hint) => typeof hint === "string");
    if (hints.some((hint) => SECRET_WORDS.test(asWords(hint)) || SECRET_IN_OTHER_SCRIPTS.test(hint))) return true;
    const value = String(el.value ?? "").trim();
    if (isCardNumber(value.replace(/[ -]/g, ""))) return true;
    if (!/^\d{1,8}$/.test(value) || /\b(user|name|login|e ?mail|phone|mobile|tel|account|member|student|customer|employee|id)\b/.test(asWords(hints.join(" ")))) return false;
    const form = el.closest("form");
    return SIGN_IN.test(asWords([location.pathname, ...["action", "id", "name"].map((attr) => form?.getAttribute(attr))].filter(Boolean).join(" ")));
  }

  // --- Recording the user's own actions (a profile: see profiles.js) ---
  // Only what the user does (trusted events), in the page itself: clicks,
  // what fields and editors end up holding, Enter, Escape, shortcuts, the
  // arrow keys where they choose something, going back and forward, and their
  // answers to the page's questions. A password's or a code's value isn't
  // kept, only that the user typed one there, and neither is a file they
  // chose. Of what isn't recorded (what's done in a frame, a drag), it's told
  // that there was something: see tellLeftOut.

  let recordingOn = false;
  // field -> the value last recorded; null once it's typed in again
  let recordedValues = new WeakMap();
  let typedEditor = null; // the rich text editor typed in since its text was last recorded
  let typedOver = false; // it held something before that, not just what was recorded
  let typedMore = false; // it held what was recorded
  let pendingEnter = null; // Enter in a text area or an editor (see settleEnter)
  let labelledBox = null; // { box, instead }: the checkbox whose label was clicked last
  let heldAnswers = null; // the user's answers while a click changes a checkbox: its step is still to come
  const ENTER_CLICK_MS = 500;
  const ENTER_LOOK_MS = 300;
  const PAGE_REACTS_MS = 300;
  let enterAt = 0; // when Enter was last pressed
  let actedAt = 0; // when the user last clicked or pressed a key
  let waited; // waitedFor, before what the user is doing now
  let fieldWaits = new WeakMap(); // field -> the same, before they typed in it
  let pressed = null; // { el, state, x, y, at }: the mouse button going down, and the switch's state then
  let heldAtFirst = null; // field -> what it held when the user first did something here
  let pointedAt = null; // { el, at }: what the mouse last went over
  let scrolledAt = null; // { el, at }: what was last scrolled
  let revealed = new WeakMap(); // element -> { hover?, scroll? }: what it appeared after

  const isOurs = (el) => el === glowHost || el === ask?.host || /^claude-mcp-/.test(el?.localName || "");
  const eventTarget = (event) => event.composedPath?.()[0] || event.target;
  // extra: clicks (in a row); instead: it's what the click before it did;
  // again: an editor's text, with what was recorded of it before.
  function sendStep(step, extra = {}) {
    recordEditor(); // (what was typed before this step comes before it)
    chrome.runtime.sendMessage({ type: "recordStep", step, ...extra }).catch(() => {});
  }
  // What can't be recorded (see recordingNote in profiles.js).
  const tellLeftOut = (what) => chrome.runtime.sendMessage({ type: "recordLeftOut", what }).catch(() => {});

  // Editors send no "change": their text is recorded when the user goes on to
  // something else. Not one that held something before: playing it can't tell
  // what was typed where, so that's left to the user.
  function recordEditor() {
    settleEnter();
    const el = typedEditor;
    typedEditor = null;
    if (el?.isConnected) recordEditorText(el, anchorOf(el), editorText(el));
  }

  function recordEditorText(el, target, value) {
    if (!target) return;
    recordedValues.set(el, typedOver ? null : value);
    if (typedOver) tellLeftOut("editors");
    sendStep({ action: "fill", target, wait: fieldWaits.get(el), ...(typedOver ? { sensitive: true } : { value }) }, typedMore ? { again: true } : {});
  }

  // Enter in a text area or an editor is a new line, unless the page takes it
  // (to send a message, say). Which one, the text shows a moment later, or
  // when the user goes on: a line typed (inserted: see onRecordedInput), or
  // more of them than before.
  function settleEnter() {
    if (!pendingEnter) return;
    const { el, target, before, sensitive, timer, inserted, wait } = pendingEnter;
    pendingEnter = null;
    clearTimeout(timer);
    const editor = el === typedEditor;
    const now = !el.isConnected ? "" : el.localName === "textarea" ? el.value : editorText(el);
    const lines = (string) => string.split("\n").length;
    if ((now.trim() || !before.trim()) && (inserted || lines(now) > lines(before))) return;
    if (before.trim() && editor) {
      typedEditor = null;
      recordEditorText(el, target, before);
    } else if (before.trim() && target && el.localName === "textarea" && typeof recordedValues.get(el) !== "string") {
      recordedValues.set(el, before);
      sendStep({ action: "fill", target, wait: fieldWaits.get(el), ...(sensitive ? { sensitive } : { value: before }) });
    }
    sendStep({ action: "key", key: "Enter", wait, ...(target ? { target } : {}) });
  }

  // Only what the user typed there since it was last recorded: what the page
  // made of it isn't theirs. byKey: before a key in it.
  function recordField(el, byKey = false) {
    const target = anchorOf(el);
    if (!target) return;
    const type = (el.getAttribute("type") || "").toLowerCase();
    if (/^(file|button|submit|reset|image)$/.test(type)) {
      if (type === "file" && !byKey) sendStep({ action: "fill", target, wait: waited, sensitive: true });
      return;
    }
    if (type === "checkbox" || type === "radio") {
      sendStep({ action: "fill", target, wait: waited, value: String(el.checked) }, labelledBox?.box === el && labelledBox.instead ? { instead: true } : {});
      labelledBox = null;
      for (const answer of heldAnswers || []) sendAnswer(answer);
      heldAnswers = null;
      return;
    }
    const last = recordedValues.get(el);
    if (typeof last === "string" || (byKey && last === undefined && !el.value)) return;
    recordedValues.set(el, el.value);
    const step = { action: "fill", target, wait: fieldWaits.get(el) };
    if (isSensitiveField(el)) {
      sendStep({ ...step, sensitive: true });
      return;
    }
    const chosen = el.localName === "select" && el.multiple ? Array.from(el.selectedOptions, (option) => option.value) : null;
    sendStep({ ...step, ...(chosen ? { value: chosen.join(", "), values: chosen } : { value: el.value }) });
  }

  // A sign-in that something else filled in (a password manager: no event
  // tells of that) since the user began here, before they send it.
  function recordFilledIn(near) {
    for (const root of new Set([document, near.getRootNode()])) {
      for (const secret of root.querySelectorAll('input[type="password"]')) {
        if (!filledIn(secret)) continue;
        const form = secret.closest("form") || root;
        for (const field of form.querySelectorAll("input")) if (filledIn(field)) recordField(field);
      }
    }
  }
  const filledIn = (el) => isTextField(el) && el.value && !el.readOnly && !el.disabled && isVisible(el) &&
    !recordedValues.has(el) && el.value !== heldAtFirst?.get(el);

  // What the user does next begins: before the page can answer it.
  function beginAction() {
    heldAtFirst ||= new WeakMap(Array.from(document.querySelectorAll("input"), (el) => [el, el.value]));
    waited = waitedFor();
    noteAction();
  }

  function onRecordedPress(event) {
    if (!event.isTrusted) return;
    const el = eventTarget(event);
    if (!(el instanceof Element) || isOurs(el)) return;
    settleEnter();
    beginAction();
    pressed = { el, state: toggleState(anchorElement(el)), x: event.clientX, y: event.clientY, at: Date.now() };
    // The field typed in until now, if the page keeps the focus there (a list
    // of suggestions): no "change" comes then.
    const field = focusedElement();
    if (isTextField(field) && recordedValues.get(field) === null && !isWithin(el, field)) recordField(field);
    recordFilledIn(el);
  }

  // Moving something with the mouse isn't a step. (Selecting text and a
  // slider's own handle aren't that.)
  function onRecordedRelease(event) {
    if (!event.isTrusted || !pressed || Math.hypot(event.clientX - pressed.x, event.clientY - pressed.y) < 10) return;
    if (pressed.el.closest("input, textarea, select") || editorOf(pressed.el) || !window.getSelection().isCollapsed) return;
    if (!(scrolledAt?.at >= pressed.at)) tellLeftOut("drags");
  }
  const onRecordedDrop = (event) => event.isTrusted && tellLeftOut("drags");

  function onRecordedPointing(event) {
    if (event.isTrusted) pointedAt = { el: eventTarget(event), at: Date.now() };
  }
  function onRecordedScroll(event) {
    scrolledAt = { el: eventTarget(event), at: Date.now() };
  }

  // What the page shows or adds right after the mouse went over something or
  // something was scrolled, with nothing else done since.
  function noteReveals(changes) {
    const since = (cause, ms) => (cause && Date.now() - cause.at < ms && !(reaction?.at > cause.at) ? cause.el : undefined);
    const cause = { hover: since(pointedAt, 500), scroll: since(scrolledAt, 3000) };
    if (!cause.hover && !cause.scroll) return;
    for (const { type, target, addedNodes } of changes) {
      for (const node of type === "childList" ? addedNodes : [target]) revealed.set(node, cause);
    }
  }

  // For an element that came up so, how to have it come up again.
  function broughtBy(el) {
    for (let up = el; up; up = parentOf(up)) {
      const cause = revealed.get(up);
      if (!cause) continue;
      const { hover, scroll } = cause;
      const box = scroll instanceof Element ? scroll : document.scrollingElement;
      return {
        ...(hover?.isConnected && !isWithin(hover, el) ? { hover: anchorOf(hover) } : {}),
        ...(scroll && box ? { scroll: { top: Math.round(box.scrollTop), ...(scroll === box ? { target: anchorOf(box) } : {}) } } : {}),
      };
    }
    return {};
  }

  // Whether el only shows while the mouse is over something by the page's
  // styles: a script's mouse can't bring that about.
  let hoverStyles = { sheets: -1, selectors: [] }; // of the rules that show something so
  function shownByHover(el) {
    const { length } = document.styleSheets;
    if (hoverStyles.sheets !== length) {
      hoverStyles = { sheets: length, selectors: [] };
      const collect = (rules) => {
        for (const rule of rules) {
          if (rule.selectorText?.includes(":hover") && /^(?!none|hidden)./.test(rule.style.display || rule.style.visibility)) hoverStyles.selectors.push(rule.selectorText);
          if (rule.cssRules?.length) collect(rule.cssRules);
        }
      };
      for (const sheet of document.styleSheets) {
        try {
          collect(sheet.cssRules);
        } catch {
          // (Another site's.)
        }
      }
    }
    for (let up = el; up; up = up.parentElement) if (hoverStyles.selectors.some((selector) => up.matches(selector))) return true;
    return false;
  }

  // The step for a click, with what playing it needs to know.
  function clickStep(action, event) {
    const el = eventTarget(event);
    if (!(el instanceof Element) || isOurs(el)) return null;
    const target = anchorOf(el);
    if (!target) return null;
    const node = anchorElement(el);
    const modifiers = heldKeys(event);
    if (shownByHover(node)) tellLeftOut("hovers");
    return {
      action, target, wait: waited, ...(modifiers ? { modifiers } : {}), ...broughtBy(node),
      // (By a key, a click has no place.)
      spot: event.detail || event.button ? spotIn(node, event.clientX, event.clientY) : undefined,
    };
  }

  const heldKeys = (event) => ["ctrl", "alt", "shift", "meta"].filter((key) => event[`${key}Key`]).join("+");

  function onRecordedClick(event) {
    if (!event.isTrusted || event.button !== 0) return;
    // Enter in a field or on a button makes Firefox click too (the form's
    // Send button, say): the key is the step.
    if (event.detail === 0 && Date.now() - enterAt < ENTER_CLICK_MS) return;
    const el = eventTarget(event);
    if (!(el instanceof Element) || isOurs(el)) return;
    actedAt = Date.now();
    const modifiers = heldKeys(event);
    // Checkboxes, radio buttons and lists are kept by their value instead.
    // One clicked by its label, too (often a drawn one, with the real one
    // hidden), once it has changed. With a key held, a click can do more.
    const near = el.closest("a, button, input, select, textarea, label");
    const field = near?.localName === "label" ? near.control : near;
    const box = field?.localName === "input" && ["checkbox", "radio"].includes((field.getAttribute("type") || "").toLowerCase());
    if (near?.localName === "select") return;
    // (A click on a label clicks its box as well.)
    if (box && near === field && (!modifiers || labelledBox?.box === field)) {
      heldAnswers ||= [];
      setTimeout(() => (heldAnswers = null));
      return;
    }
    labelledBox = box && near !== field ? { box: field, instead: !modifiers } : null;
    const step = clickStep("left_click", event);
    const node = anchorElement(el);
    if (step) sendStep({ ...step, state: stateAfter(node, pressed && anchorElement(pressed.el) === node ? pressed.state : undefined) }, { clicks: event.detail });
    pressed = null;
  }

  // A right-click, if the page has a menu of its own for it.
  function onRecordedMenu(event) {
    if (!event.isTrusted || event.button !== 2) return;
    const step = clickStep("right_click", event);
    if (step) setTimeout(() => recordingOn && event.defaultPrevented && sendStep(step));
  }

  function onRecordedDoubleClick(event) {
    const step = event.isTrusted && clickStep("double_click", event);
    if (step) sendStep(step);
  }

  function onRecordedChange(event) {
    if (!event.isTrusted || !recordingOn) return;
    const el = eventTarget(event);
    if (el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement || el instanceof HTMLSelectElement) recordField(el);
  }

  function onRecordedBeforeInput(event) {
    if (!event.isTrusted) return;
    if (!/^insert(LineBreak|Paragraph)$/.test(event.inputType)) settleEnter();
    const el = eventTarget(event);
    const editor = el instanceof Element && !isOurs(el) ? editorOf(el) : null;
    if (!editor || editor === typedEditor) return;
    recordEditor();
    typedEditor = editor;
    fieldWaits.set(editor, waited);
    const empty = isEmptyEditor(editor);
    typedMore = !empty && recordedValues.get(editor) === editorText(editor);
    typedOver = !empty && !typedMore;
  }

  function onRecordedInput(event) {
    if (!event.isTrusted) return;
    const el = eventTarget(event);
    if (recordedValues.get(el) !== null) fieldWaits.set(el, waited);
    recordedValues.set(el, null);
    noteAction();
    if (pendingEnter && /^insert(LineBreak|Paragraph)$/.test(event.inputType) && isWithin(el, pendingEnter.el)) pendingEnter.inserted = true;
    // (A field that a web component keeps to itself.)
    if (el instanceof Element && !el.matches("input, textarea, select") && !editorOf(el)) tellLeftOut("closed");
    // ("change", which comes next, doesn't leave a web component.)
    if (el instanceof Element) shadowOf(el)?.addEventListener("change", onRecordedChange, true);
  }

  // The focus left an element, or the page: into a frame, maybe.
  function onRecordedBlur() {
    recordEditor();
    setTimeout(noteFrameUse);
  }

  function noteFrameUse() {
    if (recordingOn && /^i?frame$/.test(focusedElement()?.localName)) tellLeftOut("frames");
  }

  // Whether an arrow key, Home, End or Space does something in el that no
  // other event tells: not moving the caret in a text, changing a value, or
  // pressing a button, but choosing in a list of suggestions or in a menu.
  function choosesByKey(el, key) {
    if (el.localName === "input" || el.localName === "textarea" || editorOf(el)) {
      if (key !== "ArrowUp" && key !== "ArrowDown") return false;
      const oneLine = el.localName === "input" && /^(|text|search|email|url|tel)$/.test((el.getAttribute("type") || "").toLowerCase());
      return oneLine || el.getAttribute("aria-expanded") === "true" || el.hasAttribute("aria-activedescendant");
    }
    return el.localName !== "select" && !(key === " " && el.matches("button, summary"));
  }

  const isKeyIn = (el) => Boolean(el) && el !== document.body && el !== document.documentElement && !isOurs(el);

  // Keys with ctrl, alt or cmd held, and those outside text fields: some apps
  // take them. Not those that edit a text: it's kept as it ends up.
  function recordShortcut(event) {
    const { key } = event;
    if (event.repeat || event.getModifierState("AltGraph")) return;
    const el = focusedElement();
    const inPage = isKeyIn(el);
    const inText = inPage && (isEditable(el) || el.localName === "select");
    const held = event.ctrlKey || event.metaKey || event.altKey;
    const known = [...key].length === 1 || /^(Enter|Escape|Delete|Backspace|Insert|PageUp|PageDown|Home|End|Arrow\w+|F\d+)$/.test(key);
    if (!known || (inText && (!held || /^([acvxyzbiu ]|Delete|Backspace|Insert|Home|End|Arrow\w+)$/i.test(key)))) return;
    // (In a web component that keeps what's in it to itself: maybe a field.)
    if (inPage && !el.shadowRoot && el.openOrClosedShadowRoot) return;
    const letter = !held && key.length === 1;
    const step = {
      action: "key", key: [...(letter ? [] : [heldKeys(event)].filter(Boolean)), key === " " ? "Space" : key].join("+"),
      wait: waited, ...(inPage ? { target: anchorOf(el) } : {}),
    };
    // The text first: the page may take it away.
    if (inPage && isTextField(el) && recordedValues.get(el) === null) recordField(el);
    if (inPage && el === typedEditor) recordEditor();
    if (key === "Enter") enterAt = Date.now();
    if (letter || /^(Enter|Delete|Backspace)$/.test(key)) sendStep(step);
    else setTimeout(() => recordingOn && event.defaultPrevented && sendStep(step));
  }

  function onRecordedKey(event) {
    if (!event.isTrusted || /^(Control|Shift|Alt|AltGraph|Meta|OS)$/.test(event.key)) return;
    beginAction();
    const { key } = event;
    if (key !== "Enter") settleEnter();
    if (event.ctrlKey || event.metaKey || event.altKey || !/^(Arrow\w+|Home|End| |Enter|Escape)$/.test(key)) {
      recordShortcut(event);
      return;
    }
    const moves = /^(Arrow(Up|Down|Left|Right)|Home|End| )$/.test(key);
    if (!moves && (event.repeat || (key !== "Enter" && key !== "Escape"))) return;
    actedAt = Date.now();
    const el = focusedElement();
    const inPage = isKeyIn(el);
    // (Space or Enter on a switch.)
    const state = inPage && !isEditable(el) && !event.repeat ? stateAfter(el) : undefined;
    if (moves) {
      const step = { action: "key", wait: waited, ...(key === " " ? { state } : {}), key: `${event.shiftKey ? "shift+" : ""}${key === " " ? "Space" : key}` };
      if (!inPage) {
        // It scrolls the page, unless the page takes it (a game, slides).
        setTimeout(() => recordingOn && event.defaultPrevented && sendStep(step));
      } else if (choosesByKey(el, key)) {
        if (isTextField(el)) recordField(el, true);
        sendStep({ ...step, target: anchorOf(el) });
      }
      return;
    }
    const editor = inPage ? editorOf(el) : null;
    if (key === "Enter" && inPage && (editor || el.localName === "textarea")) {
      if (event.shiftKey) return; // a new line in the text
      settleEnter();
      const box = editor || el;
      pendingEnter = {
        el: box, target: anchorOf(box), before: editor ? editorText(box) : box.value, sensitive: isSensitiveField(box), wait: waited,
        timer: setTimeout(settleEnter, ENTER_LOOK_MS),
      };
      return;
    }
    if (key === "Enter") enterAt = Date.now();
    // The value first: Enter often sends the form before "change" comes.
    if (inPage && key === "Enter") recordFilledIn(el);
    if (inPage && el.matches?.("input, textarea, select")) recordField(el, true);
    sendStep({ action: "key", key, wait: waited, ...(key === "Enter" ? { state } : {}), ...(inPage ? { target: anchorOf(el) } : {}) });
  }

  // Back or forward within an app: the page they lead to is the step. (Right
  // after a click or a key, it's what that did: the page's own Back, say.)
  function onRecordedPop(event) {
    if (event.isTrusted && Date.now() - actedAt > PAGE_REACTS_MS) recordPlace();
  }
  const recordPlace = () => sendStep({ action: "navigate", url: location.href });

  // The user answered a confirm or prompt (see lib/page-hooks.js): "ok",
  // "cancel", or "text", which isn't told, and then what was asked. With
  // nothing done in this page yet, the step that led here led to it.
  function onRecordedAnswer(event) {
    settleEnter();
    if (typeof event.detail !== "string") return;
    const [answer, ...question] = event.detail.split(":");
    const said = { answer: answer.slice(0, 10), question: question.join(":").slice(0, 200), onNext: !reaction };
    if (heldAnswers) heldAnswers.push(said);
    else sendAnswer(said);
  }
  const sendAnswer = (said) => chrome.runtime.sendMessage({ type: "recordAnswer", ...said }).catch(() => {});

  function setRecording(on) {
    if (window !== window.top || on === recordingOn) return;
    if (!on) recordEditor();
    recordingOn = on;
    const method = on ? "addEventListener" : "removeEventListener";
    document[method]("pointerdown", onRecordedPress, true);
    document[method]("pointerup", onRecordedRelease, true);
    document[method]("drop", onRecordedDrop, true);
    document[method]("pointerover", onRecordedPointing, true);
    document[method]("scroll", onRecordedScroll, true);
    document[method]("contextmenu", onRecordedMenu, true);
    document[method]("click", onRecordedClick, true);
    document[method]("dblclick", onRecordedDoubleClick, true);
    document[method]("change", onRecordedChange, true);
    document[method]("keydown", onRecordedKey, true);
    document[method]("beforeinput", onRecordedBeforeInput, true);
    document[method]("input", onRecordedInput, true);
    document[method]("claude-mcp-answer", onRecordedAnswer, true);
    window[method]("popstate", onRecordedPop, true);
    window[method]("blur", onRecordedBlur, true);
    window[method]("beforeunload", recordEditor, true); // (Enter, or a script, leaves the page at once)
    if (on) {
      recordedValues = new WeakMap();
      fieldWaits = new WeakMap();
      revealed = new WeakMap();
      typedEditor = pressed = heldAtFirst = reaction = null;
      watchChanges();
      noteFrameUse();
    }
  }

  // A page loaded while its tab is being recorded goes on recording; if the
  // user came back to it, that's a step.
  function resumeRecording(cameBack) {
    chrome.runtime.sendMessage({ type: "recordingState" }).then((resp) => {
      setRecording(Boolean(resp?.recording));
      if (resp?.recording && (cameBack || performance.getEntriesByType("navigation")[0]?.type === "back_forward")) recordPlace();
    }, () => {});
  }
  if (window === window.top) {
    resumeRecording(false);
    // (Kept by Firefox as it was, and shown again.)
    window.addEventListener("pageshow", (event) => event.persisted && resumeRecording(true));
  }

  // --- Asking the user to act (request_user_action) ---
  // An outline around the element and a card with Claude's message and Done
  // and Can't buttons. The user acts with their own mouse and keyboard; the
  // card only reports how it ended. An element in a frame has its outline
  // there (part: "outline"), and the card in the page, next to that frame
  // (part: "card", near: the frame's id).

  let ask = null; // { id, host, raf, onClick }
  // (Firefox can keep a page the user leaves as it is, to show it again.)
  window.addEventListener("pagehide", () => endAsk());

  function endAsk(id) {
    if (!ask || (id && ask.id !== id)) return;
    cancelAnimationFrame(ask.raf);
    if (ask.onClick) document.removeEventListener("click", ask.onClick, true);
    ask.host.remove();
    ask = null;
  }

  function showAsk(msg) {
    endAsk();
    const el = msg.ref ? resolveRef(msg.ref) : [...document.querySelectorAll("iframe, frame")].find((f) => msg.near && frameOf(f) === msg.near);
    if (msg.ref && !el?.isConnected) return { error: `Element ${msg.ref} is no longer on the page. Use read_page or find again.` };
    el?.scrollIntoView({ block: msg.near ? "nearest" : "center", inline: "nearest", behavior: "instant" });
    const host = document.createElement("claude-mcp-ask");
    host.style.cssText =
      "all: initial !important; position: fixed !important; inset: 0 !important; z-index: 2147483647 !important; pointer-events: none !important; display: block !important;";
    const root = host.attachShadow({ mode: "closed" });
    root.innerHTML = `
      <style>
        :host { --glow: 217, 119, 87; }
        .ring {
          position: fixed; pointer-events: none; border-radius: 8px;
          border: 3px solid rgb(var(--glow));
          box-shadow: 0 0 0 5px rgba(var(--glow), 0.25), 0 0 0 100vmax rgba(0, 0, 0, 0.16);
          animation: pulse 1.6s ease-in-out infinite;
        }
        @keyframes pulse { 50% { box-shadow: 0 0 0 9px rgba(var(--glow), 0.12), 0 0 0 100vmax rgba(0, 0, 0, 0.16); } }
        @media (prefers-reduced-motion: reduce) { .ring { animation: none; } }
        .card {
          position: fixed; pointer-events: auto; box-sizing: border-box; width: min(340px, calc(100vw - 24px));
          font: 14px/1.45 system-ui, -apple-system, "Segoe UI", sans-serif; color: #15141a;
          background: #fff; border-left: 4px solid rgb(var(--glow)); border-radius: 10px;
          box-shadow: 0 6px 24px rgba(0, 0, 0, 0.28); padding: 12px 14px;
        }
        .who { font-weight: 700; font-size: 12px; color: rgb(var(--glow)); margin-bottom: 4px; }
        .msg { white-space: pre-wrap; overflow-wrap: anywhere; }
        .row { display: flex; gap: 8px; justify-content: flex-end; margin-top: 10px; }
        button { font: 600 13px/1 system-ui, -apple-system, "Segoe UI", sans-serif; border-radius: 6px; padding: 7px 14px; cursor: pointer; }
        .done { background: rgb(var(--glow)); color: #fff; border: 0; }
        .cant { background: #fff; color: #15141a; border: 1px solid #cfcfd8; }
      </style>
      <div class="ring" hidden></div>
      <div class="card" role="dialog" aria-label="Claude needs you">
        <div class="who">Claude needs you</div>
        <div class="msg"></div>
        <div class="row"><button class="cant" type="button">Can't</button><button class="done" type="button">Done</button></div>
      </div>`;
    root.querySelector(".msg").textContent = String(msg.message || "");
    const ring = root.querySelector(".ring");
    const card = root.querySelector(".card");
    card.hidden = msg.part === "outline";
    const answer = (outcome) => (event) => {
      if (event && !event.isTrusted) return;
      chrome.runtime.sendMessage({ type: "userAnswer", id: msg.id, outcome }).catch(() => {});
      endAsk(msg.id);
    };
    root.querySelector(".done").addEventListener("click", answer("done"));
    root.querySelector(".cant").addEventListener("click", answer("cant"));
    let onClick = null;
    if (el && msg.endOnClick) {
      onClick = (event) => {
        if (event.isTrusted && event.composedPath().includes(el)) answer("clicked")(event);
      };
      document.addEventListener("click", onClick, true);
    }
    putOnPage(host);
    ask = { id: msg.id, host, raf: 0, onClick };
    // Follows the element as the page scrolls or moves.
    const place = () => {
      if (ask?.host !== host) return;
      putOnPage(host);
      const gap = 12;
      const width = card.offsetWidth;
      const height = card.offsetHeight;
      let left = (window.innerWidth - width) / 2;
      let top = window.innerHeight - height - 24;
      if (el?.isConnected) {
        const r = el.getBoundingClientRect();
        ring.hidden = msg.part === "card";
        Object.assign(ring.style, { left: `${r.left - 6}px`, top: `${r.top - 6}px`, width: `${r.width + 6}px`, height: `${r.height + 6}px` });
        left = Math.min(Math.max(gap, r.left), window.innerWidth - width - gap);
        if (r.bottom + gap + height < window.innerHeight) top = r.bottom + gap + 6;
        else if (r.top - gap - height > 0) top = r.top - gap - height - 6;
      } else {
        ring.hidden = true;
      }
      card.style.left = `${Math.max(gap, left)}px`;
      card.style.top = `${Math.max(gap, top)}px`;
      ask.raf = requestAnimationFrame(place);
    };
    place();
    return { shown: true };
  }

  // --- Message handler ---
  const READS_PAGE = new Set(["generateAccessibilityTree", "getPageText", "findElements"]);
  const PARSE_WAIT_MS = 5000;

  // Until the page's HTML is all in, or `within` ms (and PARSE_WAIT_MS).
  function pageParsed(within) {
    return new Promise((resolve) => {
      const parsed = () => {
        clearTimeout(timer);
        document.removeEventListener("DOMContentLoaded", parsed);
        resolve();
      };
      const timer = setTimeout(parsed, Math.max(0, Math.min(within, PARSE_WAIT_MS)));
      document.addEventListener("DOMContentLoaded", parsed);
    });
  }

  chrome.runtime.onMessage.addListener(function listener(msg, sender, sendResponse) {
    // Arrived after the background stopped waiting (the page was busy): the
    // tool already reported it as not done, so it mustn't happen now. A
    // second's margin, so that what's done here is answered before then.
    if (typeof msg.deadline === "number" && Date.now() > msg.deadline - CONTENT_DEADLINE_MARGIN_MS) {
      sendResponse({ error: "expired" });
      return;
    }
    const blocked = msg.blockedHosts && blockedHere(msg.blockedHosts);
    if (blocked) {
      sendResponse({ blocked });
      return;
    }
    if (msg.type === "released") {
      releasedAt = Date.now();
      sendResponse({});
      return;
    }
    if (msg.type === "glow") {
      if (msg.mode !== "hide") hiddenForCaptureUntil = 0;
      if (msg.mode === "remove") releasedAt = Date.now();
      if (msg.mode === "show") showGlow(typeof msg.label === "string" ? msg.label.slice(0, 120) : "");
      else if (msg.mode === "remove") removeGlow();
      else if (msg.mode === "hide") {
        hideGlowForCapture().then(() => sendResponse({}));
        return true;
      }
      sendResponse({});
      return true;
    }

    // Asked before the page has anything in it (a tab a click just opened):
    // answered once it's there.
    if (!document.body && document.readyState === "loading" && !msg.waited && READS_PAGE.has(msg.type)) {
      pageParsed(timeFor(msg)).then(() => {
        try {
          listener({ ...msg, waited: true }, sender, sendResponse);
        } catch (e) {
          sendResponse(failure(e));
        }
      });
      return true;
    }

    if (msg.type === "generateAccessibilityTree") {
      const tree = generateAccessibilityTree(msg.options || {});
      sendResponse(typeof tree === "string" ? { result: tree } : tree);
      return true;
    }

    if (msg.type === "listFrames") {
      sendResponse({ result: listFrames() });
      return true;
    }

    if (msg.type === "getPageText") {
      if (msg.scroll) {
        getPageTextScrolling(msg).then((result) => sendResponse({ result }), (e) => sendResponse(failure(e)));
        return true;
      }
      const result = getPageText();
      sendResponse({ result });
      return true;
    }

    if (msg.type === "findElements") {
      const result = findElements(msg.query);
      sendResponse({ result });
      return true;
    }

    if (msg.type === "setFormValue") {
      const wait = waitedFor();
      noteAction();
      // A field can refuse a value (a file input throws): say so, rather
      // than leaving the answer empty.
      let result;
      try {
        result = setFormValue(msg.ref, msg.value, msg.playing, msg.choices);
      } catch (e) {
        result = { error: `${e?.name || "Error"}: ${e?.message || e}` };
      }
      if (result?.success && window === window.top) {
        try {
          const el = resolveRef(msg.ref);
          const field = el && (findInputInside(el) || el);
          if (field) result = { ...result, anchor: anchorOf(field), wait, ...(isSensitiveField(field) ? { sensitive: true } : {}) };
        } catch {
          // (Only for profiles.)
        }
      }
      sendResponse({ result });
      return true;
    }

    if (msg.type === "locateRef") {
      sendResponse({ result: locateRef(msg.ref, msg.spot) });
      return true;
    }

    // --- Profiles (see profiles.js) ---
    if (msg.type === "anchorOfFocus") {
      const el = focusedElement();
      const none = !el || el === document.body || el === document.documentElement;
      sendResponse({ wait: waitedFor(), ...(none ? {} : { anchor: anchorOf(el), empty: typesAfresh(el), ...(isTextField(el) || el.isContentEditable || el.localName === "select" ? {} : { field: false }), ...(isSensitiveField(el) ? { sensitive: true } : {}) }) });
      return true;
    }
    if (msg.type === "findAnchor") {
      waitForAnchor(msg.anchor, msg.waitMs).then(sendResponse, (e) => sendResponse(failure(e)));
      return true;
    }
    // Whether the page has changed since the last action, or is a new one.
    if (msg.type === "pageChanged") {
      sendResponse({ changed: !reaction || (!msg.newPage && reaction.changedAt > 0) });
      return true;
    }
    // Down a list (or the page) as far as the user had scrolled it.
    if (msg.type === "scrollFor") {
      const box = msg.anchor ? findByAnchor(msg.anchor) : document.scrollingElement;
      box?.scrollTo({ top: msg.top, behavior: "instant" });
      sendResponse({});
      return true;
    }
    if (msg.type === "focusRef") {
      const el = resolveRef(msg.ref);
      if (el?.isConnected) {
        el.scrollIntoView({ block: "center", inline: "nearest", behavior: "instant" });
        const field = findInputInside(el) || el;
        focusForClick(field);
        // (afresh: what's typed next is all the field held then.)
        if (msg.afresh && !typesAfresh(field)) {
          if (!isTextField(field)) {
            sendResponse({ error: "the editor already holds something, which this step's text would be added to" });
            return true;
          }
          selectAll(field);
        }
      }
      sendResponse({ focused: Boolean(el?.isConnected) });
      return true;
    }
    if (msg.type === "record") {
      setRecording(Boolean(msg.on));
      sendResponse({});
      return true;
    }

    // --- Asking the user (request_user_action) ---
    if (msg.type === "askUser") {
      try {
        sendResponse(showAsk(msg));
      } catch (e) {
        sendResponse(failure(e));
      }
      return true;
    }
    if (msg.type === "askUserDone") {
      endAsk(msg.id);
      sendResponse({});
      return true;
    }

    // --- Input event dispatchers (Firefox replacement for CDP Input.*) ---

    if (msg.type === "dispatchMouseClick") {
      const { x, y, button, clickCount, modifiers } = msg;
      const el = elementAtPoint(x, y);
      if (!el) {
        // Off-screen coordinates hit nothing; don't pretend the page got a click.
        sendResponse({ outside: true });
        return true;
      }
      const frame = frameOf(el);
      // Humanized, the pointer travels there (travelTo) instead of appearing
      // at once, unless the point is in a frame, whose page can't show it.
      if (!msg.humanize || frame !== null) pointAt(x, y);
      if (frame !== null) {
        sendResponse({ intoFrame: { frameId: frame, ...pointInFrame(el, x, y) } });
        return true;
      }
      const buttonMap = { left: 0, middle: 1, right: 2 };
      const btn = buttonMap[button ?? "left"] ?? 0;
      const btns = btn === 0 ? 1 : btn === 1 ? 4 : 2;
      const speed = msg.humanize;
      const presses = button === "left" || button === undefined ? clickCount || 1 : 1;
      (async () => {
        let target = el;
        let tooltipCleared = false;
        if (speed) {
          const since = Date.now();
          // Time kept for the pauses around the presses, at their longest.
          const pauses = (120 + presses * 240) * (HUMAN_PACE[speed] || 1);
          await travelTo(x, y, modifiers, speed, 0, timeFor(msg) - pauses, since);
          await humanPause(speed, 40, 120);
          goOn(msg, since, presses * 240 * (HUMAN_PACE[speed] || 1));
          // What's there now: the page may have changed under the mouse.
          target = elementAtPoint(x, y) || el;
        } else {
          // A tooltip left from an earlier hover can be over the element
          // Claude clicks by ref (clearTooltip: see the background): the mouse
          // leaves what it was over, toward the tooltip, and once the page has
          // taken the tooltip down, the click goes to what's there. Not when
          // what's hovered is in the tooltip (a hover card Claude works in),
          // nor for a click at a point, which may be meant for the tooltip.
          const tooltip = msg.clearTooltip && hovered?.isConnected ? el.closest?.('[role="tooltip"]') : null;
          if (tooltip && !tooltip.contains(hovered)) {
            leaveHovered(mouseInit(x, y, modifiers), tooltip);
            await sleep(80);
            tooltipCleared = true;
            const now = elementAtPoint(x, y);
            if (now && frameOf(now) !== null) {
              // A frame was under it: the click goes into the frame.
              sendResponse({ intoFrame: { frameId: frameOf(now), ...pointInFrame(now, x, y) }, tooltipCleared });
              return;
            }
            if (now) target = now;
          }
          moveMouseTo(target, mouseInit(x, y, modifiers));
          mouseAt = { x, y };
        }
        // What it is, to find it again (a profile Claude saves).
        let anchor = null;
        let more = {};
        try {
          if (window === window.top) {
            anchor = anchorOf(target);
            const node = anchorElement(target);
            more = { spot: spotIn(node, x, y), wait: waitedFor(), ...(presses === 1 && btn === 0 ? { state: stateAfter(node) } : {}) };
          }
        } catch {
          // (Only for profiles: never in the way of the click.)
        }
        noteAction();
        const newTab = watchForNewTabLink();
        let url;
        try {
          for (let press = 1; press <= presses; press++) {
            const init = mouseInit(x, y, modifiers, { button: btn, detail: press });
            const pressed = pressMouse(target, { ...init, buttons: btns });
            // A page that cancels mousedown (an editor's toolbar button) keeps
            // the focus and the selection as they were, as with a real click.
            if (pressed && press === 1) focusForClick(target);
            if (pressed && btn === 0) {
              try {
                selectForClick(target, x, y, press);
              } catch {
                // Only a detail of the click: not on every kind of element.
              }
            }
            if (speed) await humanPause(speed, 50, 110);
            releaseMouse(target, init);
            if (btn === 0) target.dispatchEvent(new MouseEvent("click", init));
            if (speed && press < presses) await humanPause(speed, 60, 130);
          }
          const init = mouseInit(x, y, modifiers, { button: btn });
          if (presses >= 2) target.dispatchEvent(new MouseEvent("dblclick", { ...init, detail: 2 }));
          if (btn === 2) target.dispatchEvent(new MouseEvent("contextmenu", init));
          if (btn === 1) target.dispatchEvent(new MouseEvent("auxclick", { ...init, detail: 1 }));
        } finally {
          url = newTab.stop();
        }
        // Nothing under the point but the page itself: likely not what was
        // meant, though the page did get a click.
        const missed = target === document.documentElement || target === document.body;
        // Whether the click reached the element of the ref it was for.
        const meant = msg.ref ? resolveRef(msg.ref) : null;
        sendResponse({
          hit: describeElement(target),
          ...(anchor ? { anchor, ...more } : {}),
          ...(tooltipCleared ? { tooltipCleared, reachedRef: !!meant?.contains(target) } : {}),
          ...(url ? { openInNewTab: url } : {}),
          ...(missed ? { missed: target.localName } : {}),
        });
      })().catch((e) => sendResponse(failure(e)));
      return true;
    }

    if (msg.type === "dispatchMouseMove") {
      const el = elementAtPoint(msg.x, msg.y);
      if (!el) {
        sendResponse({ outside: true });
        return true;
      }
      const frame = frameOf(el);
      if (!msg.humanize || frame !== null) pointAt(msg.x, msg.y);
      if (frame !== null) {
        sendResponse({ intoFrame: { frameId: frame, ...pointInFrame(el, msg.x, msg.y) } });
        return true;
      }
      if (msg.humanize) {
        travelTo(msg.x, msg.y, msg.modifiers, msg.humanize, 0, timeFor(msg) - 100)
          .then(() => sendResponse({ hit: describeElement(elementAtPoint(msg.x, msg.y) || el) }))
          .catch((e) => sendResponse(failure(e)));
        return true;
      }
      moveMouseTo(el, mouseInit(msg.x, msg.y, msg.modifiers));
      mouseAt = { x: msg.x, y: msg.y };
      sendResponse({ hit: describeElement(el) });
      return true;
    }

    // upload_image and file_upload: files for a file input.
    if (msg.type === "setFiles") {
      const el = resolveRef(msg.ref);
      if (!el || !el.isConnected) {
        sendResponse({ error: `Element ${msg.ref} is no longer on the page. Use read_page or find again.` });
        return true;
      }
      const input = findInputInside(el, 'input[type="file"]');
      if (!input) {
        sendResponse({ error: `${msg.ref} isn't a file input (<input type="file">), and has none inside.` });
        return true;
      }
      if (input.matches(":disabled")) {
        sendResponse({ error: "This file input is disabled." });
        return true;
      }
      if ((msg.check ? msg.count : msg.files.length) > 1 && !input.multiple) {
        sendResponse({ error: "This file input takes one file only." });
        return true;
      }
      // file_upload checks the input before the user is asked.
      if (msg.check) {
        sendResponse({ result: { ok: true, origin: location.origin } });
        return true;
      }
      try {
        input.files = filesTransfer(msg.files).files;
      } catch (e) {
        sendResponse({ error: `${e?.name || "Error"}: ${e?.message || e}` });
        return true;
      }
      input.dispatchEvent(new Event("input", { bubbles: true, composed: true }));
      input.dispatchEvent(new Event("change", { bubbles: true, composed: true }));
      sendResponse({ result: { names: Array.from(input.files, (file) => file.name) } });
      return true;
    }

    // upload_image with a point: where files are to be dropped, as from the
    // desktop. The drop itself is made in the page's own world (dropInPage).
    if (msg.type === "dropFiles") {
      const el = elementAtPoint(msg.x, msg.y);
      if (!el) {
        sendResponse({ outside: true });
        return true;
      }
      pointAt(msg.x, msg.y);
      const frame = frameOf(el);
      if (frame !== null) {
        sendResponse({ intoFrame: { frameId: frame, ...pointInFrame(el, msg.x, msg.y) } });
        return true;
      }
      sendResponse({ x: msg.x, y: msg.y, hit: describeElement(el) });
      return true;
    }

    if (msg.type === "dispatchKeyEvent") {
      const keyType = msg.eventType === "keyDown" ? "keydown" : "keyup";
      if (keyType === "keydown") noteAction();
      const sensitive = keyType === "keydown" && isSensitiveField(focusedElement());
      const notCanceled = dispatchKey(focusedElement(), keyType, msg, msg.modifiers);
      // keypress follows keydown for Enter and keys that type a character
      // (not with ctrl, alt or meta held), as in a browser.
      const typing = msg.key === "Enter" || (msg.key?.length === 1 && !(msg.modifiers & 7));
      let allowed = notCanceled;
      if (keyType === "keydown" && notCanceled && typing) {
        const charCode = msg.key === "Enter" ? 13 : msg.key.charCodeAt(0);
        allowed = dispatchKey(focusedElement(), "keypress", { ...msg, charCode }, msg.modifiers);
      }
      sendResponse({ ...(keyType === "keydown" && allowed ? keyDefault(msg.key, msg.modifiers) : {}), ...(sensitive ? { sensitive } : {}) });
      return true;
    }

    // The end of a `type` action: the field gets one change event, as when
    // the user is done editing it.
    if (msg.type === "endTyping") {
      const sensitive = isSensitiveField(lastTypedField);
      if (lastTypedField?.isConnected) lastTypedField.dispatchEvent(new Event("change", { bubbles: true }));
      // (What a field refused isn't for the next call to continue from.)
      if (lastTypedField) typedAhead.delete(lastTypedField);
      lastTypedField = null;
      sendResponse(sensitive ? { sensitive } : {});
      return true;
    }

    // One character of the `type` action. Pages see the key going down and
    // up around the text, like real typing; if a keydown or keypress handler
    // cancels the event, the character isn't inserted, as in a browser.
    // Answers whether it went somewhere (inserted), and whether typing can't
    // go on: Enter submitted a form, or the focus left the field.
    if (msg.type === "typeChar") {
      const { text, key } = msg;
      noteAction();
      const field = focusedElement();
      const sensitive = isSensitiveField(field); // (for profiles: the text goes there)
      let insert = true;
      if (key) {
        const modifiers = key.shift ? 8 : 0;
        insert = dispatchKey(focusedElement(), "keydown", key, modifiers);
        // keypress is deprecated but still fired for keys that produce text
        // (Enter included), and older sites listen for it.
        if (insert && (key.key.length === 1 || key.key === "Enter")) {
          const charCode = key.key === "Enter" ? 13 : key.key.charCodeAt(0);
          insert = dispatchKey(focusedElement(), "keypress", { ...key, charCode }, modifiers);
        }
      }
      // inserted: the text went into a field, or the page took the key
      // itself in one (an editor that cancels keydown and inserts on its
      // own). handled: the page took it with no text field focused (an app
      // that takes keys itself, or a shortcut).
      let inserted = insert || isEditable(field);
      let submitted = false;
      if (insert) {
        const target = focusedElement();
        if (text === "\n" || text === "\r") {
          inserted = isEditable(target);
          submitted = pressEnter(target);
          inserted ||= submitted;
        } else if (text === "\t" && target.localName === "input") {
          // Between form fields, as on a keyboard. In a text area or an editor
          // it's part of the text.
          moveFocus(false);
        } else {
          inserted = insertText(target, text);
        }
      }
      if (key) dispatchKey(focusedElement(), "keyup", key, key.shift ? 8 : 0);
      const left = text !== "\t" && isEditable(field) && !isEditable(focusedElement());
      sendResponse({ inserted, submitted, left, handled: !inserted && !insert, editable: isEditable(focusedElement()), ...(sensitive ? { sensitive } : {}) });
      return true;
    }

    if (msg.type === "dispatchScroll") {
      const dx = msg.deltaX || 0;
      const dy = msg.deltaY || 0;
      // The element under the point, also inside shadow DOM (a list in a
      // web component scrolls, not the page around it); the event crosses
      // shadow boundaries, as a real one does.
      const el = elementAtPoint(msg.x, msg.y) || document.documentElement;
      const frame = frameOf(el);
      if (frame !== null) {
        sendResponse({ intoFrame: { frameId: frame, ...pointInFrame(el, msg.x, msg.y) } });
        return true;
      }
      if (msg.humanize && !msg.travelled) {
        // The mouse goes there first; then this message is handled again.
        travelTo(msg.x, msg.y, msg.modifiers, msg.humanize, 0, timeFor(msg) - 200)
          .then(() => listener({ ...msg, travelled: true }, sender, sendResponse))
          .catch((e) => sendResponse(failure(e)));
        return true;
      }
      mouseAt = { x: msg.x, y: msg.y };
      const notCanceled = el.dispatchEvent(new WheelEvent("wheel", {
        bubbles: true, cancelable: true, composed: true, view: window,
        clientX: msg.x, clientY: msg.y,
        deltaX: dx, deltaY: dy,
        deltaMode: WheelEvent.DOM_DELTA_PIXEL,
        ctrlKey: !!(msg.modifiers & 2), altKey: !!(msg.modifiers & 1),
        shiftKey: !!(msg.modifiers & 8), metaKey: !!(msg.modifiers & 4),
      }));
      // A synthetic wheel event never scrolls by itself, so scroll what a real
      // wheel would: the nearest ancestor that can still move that way, else
      // the page.
      const scrollNearest = () => {
        const target = findScrollableAncestor(el, dx, dy);
        if (target && scrollMoves(target, dx, dy)) return true;
        if (scrollMoves(window, dx, dy)) return true;
        // When html isn't overflow:visible, body is its own scroller, even
        // if the point isn't over it.
        const body = document.body;
        return !!body && canScroll(body, dx, dy) && scrollMoves(body, dx, dy);
      };
      let moved = false;
      let unlocked = false;
      // preventDefault means the page used the wheel itself (a map, a carousel)...
      if (notCanceled) moved = scrollNearest();
      // ...unless it's a scroll lock (cookie walls, modals): force html/body
      // back to overflow:auto, like the usual "unlock scroll" bookmarklet.
      // Not when a modal's own list has reached its end, nor in an app that
      // uses the wheel and keeps its layout to the window on purpose.
      if (!moved && isScrollLocked(dx, dy) && !inScrollingPart(el) && (notCanceled || inOverlay(el))) {
        unlockScroll();
        unlocked = true;
        moved = scrollNearest();
      }
      sendResponse({ moved, unlocked, handledByPage: !notCanceled && !unlocked, hit: describeElement(el) });
      return true;
    }

    if (msg.type === "scrollToRef") {
      const el = resolveRef(msg.ref);
      if (!el || !el.isConnected) {
        sendResponse({ error: `Element ${msg.ref} is no longer on the page. Use read_page or find again.` });
        return true;
      }
      el.scrollIntoView({ block: "center", behavior: "instant" });
      sendResponse({});
      return true;
    }

    if (msg.type === "scrollToPosition") {
      window.scrollTo(msg.x, msg.y);
      sendResponse({});
      return true;
    }

    if (msg.type === "dispatchDrag") {
      (async () => {
        const { startX, startY, endX, endY, modifiers } = msg;
        const start = elementAtPoint(startX, startY);
        if (!start) {
          sendResponse({ outside: true });
          return;
        }
        if (!msg.humanize) pointAt(startX, startY);
        // All of it inside one frame: for that frame. (Across frames, it stays
        // here: this document's <iframe> element gets the events.)
        const frame = frameOf(start);
        if (frame !== null && elementAtPoint(endX, endY) === start) {
          const from = pointInFrame(start, startX, startY);
          const to = pointInFrame(start, endX, endY);
          sendResponse({ intoFrame: { frameId: frame, startX: from.x, startY: from.y, endX: to.x, endY: to.y } });
          return;
        }
        const getEl = (x, y) => elementAtPoint(x, y) || document.documentElement;
        const init = (x, y, buttons, extra) => mouseInit(x, y, modifiers, { buttons, ...extra });
        const speed = msg.humanize;
        const since = Date.now();
        if (speed) {
          // Half the time left to get to the start, the rest for the drag.
          await travelTo(startX, startY, modifiers, speed, 0, (timeFor(msg) - 600) / 2, since);
        } else {
          moveMouseTo(start, init(startX, startY, 0));
        }
        await sleep(50);
        // Once pressed, the drag goes to its end (and the button up), unless
        // it's stopped: then it goes back, for nothing to be dropped anywhere.
        if (speed) goOn(msg, since, 400);
        const pressed = pressMouse(start, init(startX, startY, 1, { detail: 1 }));
        await sleep(50);
        const steps = 10;
        const points = [];
        for (let i = 1; i <= steps; i++) {
          points.push([startX + ((endX - startX) * i) / steps, startY + ((endY - startY) * i) / steps]);
        }
        const source = pressed ? start.closest?.('[draggable="true"]') : null;
        let dropped = null;
        if (source) {
          dropped = await dragAndDrop(source, points, modifiers);
        } else if (speed) {
          try {
            await travelTo(endX, endY, modifiers, speed, 1, timeFor(msg) - 300, since);
            await humanPause(speed, 40, 100);
            goOn(msg, since, -Infinity);
          } catch (e) {
            mouseAt = { x: startX, y: startY };
            moveMouseTo(start, init(startX, startY, 1));
            releaseMouse(start, init(startX, startY, 0, { detail: 1 }));
            throw e;
          }
        } else {
          for (const [mx, my] of points) {
            moveMouseTo(getEl(mx, my), init(mx, my, 1));
            pointAt(mx, my);
            await sleep(20);
          }
        }
        mouseAt = { x: endX, y: endY };
        // (After a browser drag, dragend is the end of it.)
        if (!source) {
          const end = getEl(endX, endY);
          releaseMouse(end, init(endX, endY, 0, { detail: 1 }));
          if (end === start) end.dispatchEvent(new MouseEvent("click", init(endX, endY, 0, { detail: 1 })));
        }
        sendResponse({ dropped, hit: `${describeElement(start)} to ${describeElement(getEl(endX, endY))}` });
      })().catch((e) => sendResponse(failure(e)));
      return true;
    }

    return false;
  });

  // Expose globally for executeScript (scripting.executeScript MAIN world access)
  window.__openClaudeInFirefox = {
    generateAccessibilityTree,
    getPageText,
    findElements,
    setFormValue,
    locateRef,
    resolveRef,
    elementMap,
  };

  // This script runs at document_start: tell the background a new page has
  // started, so it can hook console and dialogs early if Claude controls
  // this tab. A page coming back from the back/forward cache starts again in
  // the same way (see lib/page-hooks.js).
  chrome.runtime.sendMessage({ type: "pageStarted" }).catch(() => {});
  window.addEventListener("pageshow", (event) => {
    if (event.persisted) chrome.runtime.sendMessage({ type: "pageStarted" }).catch(() => {});
  });
})();
