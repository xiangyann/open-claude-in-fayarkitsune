// The tab list Claude gets (tabs_context_mcp and what adds it), with titles
// and addresses that look like secrets: hiding those must not change which
// tab has which address, nor which are shared.
import { check, done, show } from "../lib/common.mjs";
import { loadWithTabs } from "../lib/background.mjs";

const w = await loadWithTabs({
  tabs: [
    { id: 11, windowId: 1, groupId: 7, title: "Free stuff token='", url: "https://evil.test/?x=1&access_token=abc123secret" },
    { id: 13, windowId: 1, groupId: 7, title: "other", url: "https://c.test/" },
    { id: 12, windowId: 2, groupId: -1, title: "'x, somebody's bank", url: "https://bank.test/account" },
    { id: 20, windowId: 2, groupId: -1, title: "Private", url: "https://private.test/" },
  ],
  session: { sharedTabIds: [12] },
});
w.open();
await w.settle();
let id = 0;
const call = async (tool, args = {}) => {
  const request = `t-${++id}`;
  w.bg.handleToolRequest(request, tool, args, w.bg.EXTENSION_VERSION, false, 60000);
  await w.settle(2000);
  return w.answers(request)[0]?.result?.content?.[0]?.text ?? show(w.answers(request));
};

const listed = await call("tabs_context_mcp");
const tabs = JSON.parse(listed.split("\n")[0]).availableTabs;
const at = (tabId) => tabs.find((t) => t.tabId === tabId);
check("each tab keeps its own address", at(11)?.url.startsWith("https://evil.test/") && at(13)?.url === "https://c.test/" && at(12)?.url === "https://bank.test/account", show(tabs));
check("only the shared tab is marked shared", at(12)?.sharedByUser === true && !at(11)?.sharedByUser && !at(13)?.sharedByUser, show(tabs));
check("a token in an address is hidden, in the JSON and in the list", !listed.includes("abc123secret"), listed);
check("a tab that's neither Claude's nor shared isn't listed", !listed.includes("private.test"), listed);

const closed = await call("tabs_close_mcp", { tabId: 13 });
const json = closed.split("\n").find((l) => l.startsWith("{"));
const after = JSON.parse(json || "{}").availableTabs || [];
check("with a line before the JSON (tabs_close_mcp): the same", after.length === 2 && after.find((t) => t.tabId === 12)?.sharedByUser === true && !after.find((t) => t.tabId === 11)?.sharedByUser && !closed.includes("abc123secret"), closed);
done();
