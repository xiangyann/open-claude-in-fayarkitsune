# Claude's tabs and yours

[← README](../README.md)

## Claude's tab group

Claude works in a tab group named **Claude** (orange), which it opens in a window of its own so it doesn't take over the tab you're looking at. The group keeps Claude's tabs together when Claude restarts or a conversation loses track of them: `tabs_context_mcp` lists them again.

- **New tabs:** tabs that Claude's pages open join the group. Firefox's popup blocker ignores a link that opens a new tab (`target="_blank"`, or a ctrl-click) when Claude clicks it, since Claude's clicks are synthetic, so the extension opens such links itself, in a background tab next to the one Claude clicked in. Only links to web pages (`http`, `https`) are opened this way.
- **Which tabs are Claude's:** after a Firefox restart, the group comes back with a new ID, so the extension finds it by its name and color. That's also the rule: a tab you drag into an orange group named "Claude" becomes Claude's, and one you drag out of it isn't anymore. Rename or recolor the group and it's yours, tabs included, until it's an orange "Claude" again.
- **While Claude works in a tab,** the page has a pulsing orange border, a "Claude is using this tab" label, and an orange pointer where Claude's mouse last acted. All three are hidden while screenshots are taken, and fade a few seconds after Claude's last action.

## Sharing your own tabs

Claude can also work in tabs you're already using, for example a site you're logged in to, but only the ones you share:

- **You share a tab:** right-click it → **Share Tab with Claude** (with several tabs selected, all of them). **Stop Sharing Tab with Claude** in the same menu takes it back.
- **Claude asks:** `tabs_request_access` opens a small window listing your tabs. You pick which ones to share, or none. Claude doesn't see the list, only the tabs you share.

Shared tabs stay where they are, and Claude has full control of them, including closing them. The one exception is `resize_window`: it would resize your whole window, including tabs you didn't share (for the same reason, Claude doesn't resize its own window if you've moved its group into one of yours). Claude gives a tab back with `tabs_release`. Sharing ends when you close the tab, restart Firefox, or reload or update the extension.

Network requests are only recorded from the moment Claude can use a tab: `read_network_requests` in a tab you just shared doesn't show what it loaded before. A link Claude opens in a new tab from a shared tab is shared too: it's a page Claude could already reach by navigating the shared tab there.

### Handing a tab over

A shared tab stays in your window, so Claude can't resize that window, and you may be using the tab while Claude works in it. When Claude needs a tab to itself, `tabs_request_handover` asks you in Claude Code's or Claude Desktop's own prompt (MCP elicitation, so the answer comes from you, not the model). If you agree, the tab moves into Claude's window and its "Claude" group. In an app that can't show that prompt, Claude asks you in the conversation. You can also hand a tab over yourself: right-click it → **Move Tab to Claude's Window**.

When Claude is done, `tabs_release` gives the tab back: it returns to its place in your window (or another of your windows, if that one is closed), and Claude can't use it anymore. The tab and window you're looking at stay in front. A tab you dragged into the group yourself has no such place, so Claude leaves it there for you to drag out.

### The tab menu

| Right-click a… | Item | Result |
|---|---|---|
| tab of yours | **Share Tab with Claude** | stays in your window; Claude can use it |
| tab of yours, or a shared one | **Move Tab to Claude's Window** | joins Claude's group; it's Claude's |
| tab in Claude's group | **Move Tab Out of Claude's Group** | back where it was before it joined; a tab Claude opened goes to the window you last used. Still shared |
| shared tab, or one in Claude's group | **Stop Sharing Tab with Claude** | stays where it is; Claude can't use it |

Dragging a tab out of the group also takes it back.

## Container add-ons

Facebook Container moves a site into or out of its container by opening it in a new tab and closing the old one, so the tab gets a new ID. The extension follows it: the new tab takes the old one's place (in Claude's group, or shared if the old one was) and its settings, and a tool call that names the old tab ID runs in the new tab and tells Claude the new ID.

It only counts as the same tab if the new one opens the address the old one was loading, in the same window but in another container, within 3 seconds of the old one closing; a tab you open yourself in the same container, or bring back with **Reopen Closed Tab**, doesn't count. Other container add-ons are followed when they reopen a page the same way. The new tab is in that add-on's container, with the logins kept there: Facebook Container's, for a Meta site.
