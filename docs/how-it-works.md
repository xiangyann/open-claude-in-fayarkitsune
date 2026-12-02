# How it works

[← README](../README.md)

## Architecture

```
Claude Code / Claude Desktop <--stdio MCP--> mcp-server.js <--WebSocket 127.0.0.1:18765--> Extension <--> Firefox
```

1. **Extension:** Manifest V3, using Firefox WebExtension APIs (screenshots with `tabs.captureTab`, input as synthetic events from a content script, scripts with `scripting.executeScript`). It connects to the MCP server over a local WebSocket.
2. **MCP server:** a Node.js process that Claude Code or Claude Desktop starts, and that offers the tools over MCP. It only accepts WebSocket connections from `moz-extension://` origins, so web pages can't drive it.

There's no native messaging host, registry key or install script: the extension finds the server by its fixed port. The manifest sets the `extension_pages` Content Security Policy to `script-src 'self'`, which drops Firefox's Manifest V3 default `upgrade-insecure-requests`, so the `ws://127.0.0.1` connection isn't upgraded to `wss://`.

## Synthetic input

Firefox WebExtensions can't use the Chrome DevTools Protocol, so mouse clicks, keyboard input and scrolling are dispatched as synthetic DOM events from a content script. These events have `isTrusted: false`, and the browser doesn't act on them by itself:

- Most web apps work fine: synthetic events are standard practice for testing frameworks. Clicks send the pointer events too, the mouse "arrives" at an element (`mouseover`, `mouseenter`) as a real one does, and a drag of an element with `draggable="true"` is a browser drag (`dragstart` … `drop`).
- What the browser would do for a click or a key is done by the extension: a click puts the caret where it lands, double and triple clicks select a word or a line, and `ctrl+a`, Enter (in a form, it submits it), Tab, Backspace, Delete, the arrow keys, Home, End, Page Up/Down and Space do what they do in Firefox. Keys that only Firefox itself acts on, like copy and paste or its own shortcuts, reach the page's handlers and nothing else; the result says so.
- CSS `:hover` styles don't change: only the real mouse sets them.
- A small number of hardened apps check `event.isTrusted` and ignore synthetic events; those interactions fail silently.

Pages in frames (`<iframe>`) are reached too: a click or a scroll at a point inside a frame goes to the frame's own page, keys go to the frame Claude last clicked in, and `read_page`, `find` and `get_page_text` include the frames shown on the page.

## Interrupted calls

If the connection between the extension and the MCP server drops while a tool is running, the server sends the call again if the extension is back within 5 seconds (only to the same Firefox profile, up to three times). A call sent again only gets the time left of its original 60 seconds, and one with less than a few seconds left isn't run at all. Calls that only read (screenshots, `read_page`, `find`, …) simply run again. Actions (clicks, typing, `javascript_tool`, navigating, …) aren't repeated: if the action had finished, Claude gets its result; if it was cut short, Claude is told that it may or may not have happened, to check the page, and to ask you when it can't tell.

If you cancel a tool call in Claude, the extension stops typing or pressing keys before the next one, and a tool that hasn't acted on the page yet doesn't; what was already done stays done. A cancel that comes while the extension is reconnecting reaches it when it's back. A Claude session that quits with a call still running stops it too, or, if the extension wasn't connected just then, the extension stops it itself 10 seconds after the connection dropped.

The extension updates itself, but waits until no tool is running, so an update doesn't cut an action short. A tool that runs into the 60-second limit (a page busy with a script, a very long text to type) stops a little before, says how far it got, and doesn't act on the page afterwards.

## Several Claude sessions

Several Claude sessions can share the one Firefox. The first session's server becomes the "primary" (it owns the port), and the others connect through it as clients; if the primary quits, one of them takes over. Each session's calls are kept apart: a cancel, a recording or a screenshot baseline belongs to the session that made it.
