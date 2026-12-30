// Headless browsing: the user's switch on the options page. Off by default,
// and only that page turns it on; no tool does. Whether a start needs the
// user's yes, and which profile it uses, are asked in the Claude session (see
// host/headless.js); the lasting answers are kept here with the switch.
// Loaded as a plain script by the background and the options page.

const HEADLESS_KEY = "headless"; // storage.local: { on, permission, profile }

// permission: "always" (no question), "auto" (left to the Claude app's own
// permissions) or null (ask); gone once the switch is off. profile: "empty",
// "kept" or null (not set up yet).
function cleanHeadless(stored) {
  const on = stored?.on === true;
  return {
    on,
    permission: on && ["always", "auto"].includes(stored.permission) ? stored.permission : null,
    profile: ["empty", "kept"].includes(stored?.profile) ? stored.profile : null,
  };
}

async function loadHeadless() {
  try {
    const { [HEADLESS_KEY]: stored } = await chrome.storage.local.get(HEADLESS_KEY);
    return cleanHeadless(stored);
  } catch {
    return cleanHeadless(null); // (storage unavailable: off)
  }
}
