// The settings page (options_ui), kept in storage.local: the headless
// browsing switch (see lib/headless-setting.js), and the blocked sites,
// categories and the user's own list (see lib/blocked-sites.js). Profiles are
// imported here too (see profiles.js).

const categoriesEl = document.getElementById("categories");
const domainsEl = document.getElementById("domains");
const savedEl = document.getElementById("saved");
const invalidEl = document.getElementById("invalid");

async function show() {
  const settings = await loadBlockedSites();
  categoriesEl.replaceChildren(...Object.entries(BLOCKED_CATEGORIES).map(([key, category]) => {
    const label = document.createElement("label");
    label.className = "category";
    const box = document.createElement("input");
    box.type = "checkbox";
    box.value = key;
    box.checked = settings.categories.includes(key);
    const text = document.createElement("span");
    text.textContent = category.label;
    const sites = document.createElement("small");
    sites.textContent = category.domains.join(", ");
    text.append(sites);
    label.append(box, text);
    return label;
  }));
  domainsEl.value = settings.domains.join("\n");
}

document.getElementById("save").addEventListener("click", async () => {
  const lines = domainsEl.value.split(/[\s,]+/).filter(Boolean);
  const invalid = lines.filter((line) => !normalizeSite(line));
  const settings = cleanBlockedSites({
    categories: [...categoriesEl.querySelectorAll("input:checked")].map((box) => box.value),
    domains: lines,
  });
  await chrome.storage.local.set({ [BLOCKED_SITES_KEY]: settings });
  const kept = new Set(settings.domains);
  const over = [...new Set(lines.map(normalizeSite).filter((site) => site && !kept.has(site)))];
  const dotless = settings.domains.filter((site) => !site.includes(".") && site !== "localhost");
  const listed = (sites) => sites.slice(0, 20).join(", ") + (sites.length > 20 ? ` and ${sites.length - 20} more` : "");
  invalidEl.textContent = [
    invalid.length ? `Not sites, left out: ${listed(invalid)}.` : "",
    dotless.length ? `Without a dot, these only stand for computers on your own network: ${listed(dotless)}. For a website, write its whole name (example.com).` : "",
    over.length ? `Not blocked, since the list holds at most ${MAX_BLOCKED_SITES} sites: ${listed(over)}.` : "",
  ].filter(Boolean).join(" ");
  invalidEl.hidden = !invalidEl.textContent;
  domainsEl.value = settings.domains.join("\n");
  savedEl.hidden = false;
  setTimeout(() => (savedEl.hidden = true), 2000);
});

// (The popup's Import opens this page there: once what's above it is in.)
show().then(() => location.hash === "#profiles" && document.getElementById("profiles").scrollIntoView());

// --- Importing profiles ---
const fileEl = document.getElementById("file");
const importedEl = document.getElementById("imported");

document.getElementById("import").addEventListener("click", () => fileEl.click());
fileEl.addEventListener("change", async () => {
  const file = fileEl.files[0];
  if (!file) return;
  const json = await file.text();
  fileEl.value = "";
  const resp = await chrome.runtime.sendMessage({ type: "profiles:import", json });
  importedEl.textContent = resp?.error
    || `Imported ${resp.added} profile${resp.added === 1 ? "" : "s"}${resp.skipped ? `; ${resp.skipped} skipped (a name already taken)` : ""}.`;
  importedEl.hidden = false;
});

// --- Headless browsing: takes effect at once, without Save ---
const headlessEl = document.getElementById("headless");
const headlessPermissionEl = document.getElementById("headless-permission");

async function showHeadless() {
  const { on, permission } = await loadHeadless();
  headlessEl.checked = on;
  headlessPermissionEl.hidden = !permission;
  headlessPermissionEl.textContent = permission === "always"
    ? "You chose “Always allow” in a session, so Claude doesn't ask before starting it. Switch this off and on again to be asked."
    : permission === "auto"
      ? "You chose to let the Claude app's own permissions decide in a session, so Claude doesn't ask before starting it. Switch this off and on again to be asked."
      : "";
}

headlessEl.addEventListener("change", async () => {
  // (Off forgets a lasting permission: cleanHeadless.)
  await chrome.storage.local.set({ [HEADLESS_KEY]: cleanHeadless({ ...(await loadHeadless()), on: headlessEl.checked }) });
});

chrome.storage.onChanged.addListener((changes, area) => {
  if (area === "local" && changes[HEADLESS_KEY]) showHeadless();
});
showHeadless();
