// Sites the user keeps Claude away from, set on the add-on's options page
// (options.html). Off by default: nothing is blocked until the user picks a
// category or adds a site. Only that page changes them; no tool does.
// Loaded as a plain script by the background and the options page: these are
// globals.

const BLOCKED_SITES_KEY = "blockedSites";
const MAX_BLOCKED_SITES = 10000; // (the options page names those past it)

// Common sites of each kind. A site is blocked with all its subdomains.
const BLOCKED_CATEGORIES = {
  money: {
    label: "Banks and payments",
    domains: [
      "paypal.com", "wise.com", "stripe.com", "venmo.com", "cash.app", "revolut.com", "payoneer.com",
      "westernunion.com", "alipay.com", "chase.com", "bankofamerica.com", "wellsfargo.com", "citi.com",
      "hsbc.com", "barclays.co.uk", "monzo.com", "n26.com",
    ],
  },
  investing: {
    label: "Investing and crypto",
    domains: [
      "robinhood.com", "schwab.com", "fidelity.com", "etrade.com", "interactivebrokers.com", "webull.com",
      "moomoo.com", "coinbase.com", "binance.com", "kraken.com", "okx.com", "bybit.com", "crypto.com",
      "metamask.io",
    ],
  },
  gambling: {
    label: "Gambling",
    domains: [
      "bet365.com", "draftkings.com", "fanduel.com", "pokerstars.com", "stake.com", "betfair.com",
      "williamhill.com", "888.com", "betway.com", "betmgm.com",
    ],
  },
  dating: {
    label: "Dating",
    domains: ["tinder.com", "bumble.com", "hinge.co", "match.com", "okcupid.com", "grindr.com", "badoo.com"],
  },
  adult: {
    label: "Adult",
    domains: ["pornhub.com", "xvideos.com", "xnxx.com", "xhamster.com", "onlyfans.com", "chaturbate.com"],
  },
};

// "https://www.Example.com:8080/x" → "example.com"; null if it isn't a site.
// Other letters become what addresses have for them (bücher.de →
// xn--bcher-kva.de), which is what blockedSiteOf compares with.
function normalizeSite(entry) {
  if (typeof entry !== "string") return null;
  let text = entry.trim().toLowerCase();
  text = text.replace(/^[a-z][a-z0-9+.-]*:\/\//, "").replace(/[/?#].*$/, "").replace(/:\d+$/, "").replace(/^\*\./, "");
  if (!text || text.includes("@") || !URL.canParse(`http://${text}`)) return null;
  const host = new URL(`http://${text}`).hostname.replace(/\.$/, "").replace(/^www\.(?=.*\.|localhost$)/, "");
  return /^[a-z0-9_-]+(\.[a-z0-9_-]+)*$/.test(host) ? host : null;
}

// What's stored, as the background and the options page use it.
function cleanBlockedSites(stored) {
  const categories = Array.isArray(stored?.categories)
    ? [...new Set(stored.categories.filter((c) => typeof c === "string" && Object.hasOwn(BLOCKED_CATEGORIES, c)))]
    : [];
  const domains = Array.isArray(stored?.domains)
    ? [...new Set(stored.domains.map(normalizeSite).filter(Boolean))].slice(0, MAX_BLOCKED_SITES)
    : [];
  return { categories, domains };
}

let blockedSites = { categories: [], domains: [] };

async function loadBlockedSites() {
  // (In a headless Firefox, the user's list as the server passed it on.)
  if (typeof HEADLESS === "object" && HEADLESS) return (blockedSites = cleanBlockedSites(HEADLESS.blockedSites));
  try {
    const { [BLOCKED_SITES_KEY]: stored } = await chrome.storage.local.get(BLOCKED_SITES_KEY);
    blockedSites = cleanBlockedSites(stored);
  } catch {
    // (Storage unavailable: nothing blocked, as by default.)
  }
  return blockedSites;
}

// The user's own site that a host is, or is under. (By lookup: a list can be
// long, and every request a page makes is checked.)
let ownSites = { of: null, set: null };
function ownSiteCovering(host, domains) {
  if (ownSites.of !== domains) ownSites = { of: domains, set: new Set(domains) };
  const labels = host.split(".");
  return labels.map((_, i) => labels.slice(i).join(".")).find((site) => ownSites.set.has(site));
}

// The rule that blocks a URL, { site, category? }, or null.
function blockedSiteOf(url, settings = blockedSites) {
  let host;
  try {
    let parsed = new URL(url);
    // (A document the site made itself: blob:https://bank.example/…)
    if (parsed.protocol === "blob:") parsed = new URL(parsed.origin);
    if (!/^(https?|wss?):$/.test(parsed.protocol)) return null;
    host = parsed.hostname.toLowerCase().replace(/\.$/, "");
  } catch {
    return null;
  }
  const covers = (site) => host === site || host.endsWith(`.${site}`);
  const own = ownSiteCovering(host, settings.domains);
  if (own) return { site: own };
  for (const category of settings.categories) {
    const site = BLOCKED_CATEGORIES[category]?.domains.find(covers);
    if (site) return { site, category: BLOCKED_CATEGORIES[category].label };
  }
  return null;
}

// Every blocked site, for a frame to check itself (see content.js).
function blockedHosts() {
  return [...blockedSites.domains, ...blockedSites.categories.flatMap((category) => BLOCKED_CATEGORIES[category]?.domains || [])];
}

// What Claude is told when a tool meets a blocked site.
function blockedSiteText({ site, category }, tabId) {
  const where = tabId === undefined ? `${site}` : `Tab ${tabId} shows ${site}, which`;
  const why = category ? ` (blocked category "${category}")` : "";
  return `Error: ${where} is a site the user blocked for Claude${why} in the add-on's settings, so Claude can't open or use it. Don't try to reach it another way; if the task needs it, tell the user.`;
}
