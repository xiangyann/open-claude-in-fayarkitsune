# Tools

[← README](../README.md)

## All tools

The Claude in Chrome tools, plus some for tabs you share, page dialogs, debugging and settings:

| Tool | Description |
|------|-------------|
| `tabs_context_mcp` | List Claude's tab group and the tabs you shared |
| `tabs_create_mcp` | Create a new tab in Claude's tab group |
| `tabs_close_mcp` | Close tabs in Claude's tab group, or tabs you shared: one, or several at once (`tabIds`) |
| `set_tab_focus` | Show you a tab: select it in its window, and with `focus_window`, bring that window to the front |
| `tabs_request_access` | Ask you to share some of your own tabs (see [Claude's tabs and yours](tabs.md)) |
| `tabs_request_handover` | Ask you to move shared tabs into Claude's window |
| `tabs_release` | Give a shared tab back |
| `navigate` | Navigate to URL, back, forward. With `wait: "networkidle"`, it also waits until the page has stopped making requests (up to 15 s more) |
| `computer` | Mouse, keyboard, screenshots (13 actions). See [Screenshots](#screenshots) |
| `browser_batch` | Several tool calls in one round trip (see [Several calls in one](#several-calls-in-one)) |
| `read_page` | Accessibility tree with element refs, frames included. With `delta: true`, only what changed since the same read of that tab |
| `get_page_text` | Extract article/main text, frames included. With `scroll: true`, it scrolls through pages that only show what's on screen (see [Long pages](#long-pages)) |
| `find` | Find elements by words from their text, label, role or type |
| `form_input` | Set form values by ref |
| `upload_image` | Put a screenshot into a file input, or drop it on the page at a point (see [Uploading files](#uploading-files)) |
| `file_upload` | Upload files from your computer to a file input, once you agree |
| `javascript_tool` | Execute JS in page context (see [javascript_tool](#javascript_tool)) |
| `handle_dialog` | Choose the answer to the page's next `confirm()` or `prompt()` (see [Page dialogs](#page-dialogs)) |
| `read_console_messages` | Console output, uncaught errors and promise rejections, filtered (see [Console messages](#console-messages)) |
| `read_network_requests` | Network activity |
| `resize_window` | Resize browser window |
| `gif_creator` | Record what Claude does and export it as an animated GIF (see [Recording a GIF](#recording-a-gif)) |
| `debug` | What the extension did, step by step (see [Debug log](#debug-log)) |
| `get_config`, `set_config` | Read and change the extension's settings (see [Settings](#settings-and-human-like-input)) |
| `update_plan` | Notes Claude's plan (nothing is shown to you, and there's nothing to approve) |
| `switch_browser` | Not available: the extension uses whichever Firefox has it loaded |

The tool that isn't available returns an error saying so. Claude in Chrome's `shortcuts_list` and `shortcuts_execute` aren't here: they run shortcuts saved in its own side panel, with its own Claude, which this extension doesn't have.

## Screenshots

Screenshots use `tabs.captureTab()`, which draws a tab even while its window shows another one, so taking one doesn't switch the tab you're looking at, including a tab you shared. The exception is a tab that hasn't been shown since it loaded (a link Claude opened in a new background tab, say): it has no size to draw at yet, so the extension makes it the active tab in its window and captures the window instead. In Claude's own window, the tab Claude works in is made the selected one anyway, because Firefox slows down pages that aren't shown and a screenshot would catch them half done.

A screenshot's pixels are the page's CSS pixels, on a zoomed page too. A viewport larger than what Claude's API takes in (about 1568 pixels across, or 1.15 megapixels) is captured smaller, and the coordinates Claude reads off that picture are scaled back when it clicks; the result says when that's the case.

- **`if_changed`:** a screenshot identical to the last one of that tab comes back as "Unchanged", without the image, which saves room in Claude's context.
- **`save_to_disk`:** screenshots and zooms are also saved, as `.jpg` files in `~/.config/open-claude-in-fayarkitsune/screenshots/`, on the computer that runs the MCP server. The folder isn't emptied automatically.

## Clicking and typing

Clicks land at viewport coordinates, so an element given by ref (from `read_page` or `find`) is scrolled into view first. If something else covers it, such as a cookie banner, the click goes to whatever is on top, as a real click would, and the result says what that was. `find` marks results that are off-screen.

- A click, or a key like Enter, that starts loading another page waits for it, up to 5 seconds, and says which page loaded.
- A click that lands on nothing but the page itself (`<html>` or `<body>`) usually does nothing, so the result says so.
- When a tooltip left from an earlier hover (`role="tooltip"`) is where Claude clicks, the mouse first leaves what it was over, so the page takes the tooltip down, and the click goes to what's under it.

The input is synthetic: see [Synthetic input](how-it-works.md#synthetic-input) for what that means.

## Several calls in one

`browser_batch` runs a list of tool calls (`{name, input}`, the same input as calling the tool on its own) one after another, in one round trip, and stops at the first one that fails. Claude uses it when it can see a few steps ahead: navigate, click a field, type, press Enter, take a screenshot. The results come back in order, each labelled, with screenshots between them.

Up to 25 calls. Prompts for you (`file_upload`, handover) still appear, and the batch stops when you say no, or when Claude has to ask you in the conversation: it can't confirm for you within a batch. A batch can't contain another batch.

## Recording a GIF

`gif_creator` records what Claude does: after `start_recording`, each screenshot Claude takes, and each action in a tab (a click, typing, keys, scrolling, a drag, a wait, navigating), adds a frame, up to 80. `export` draws them at most 800 pixels wide, with an orange circle where Claude clicked, a red arrow for a drag, a label naming the action, a progress bar and the extension's icon, and makes an animated GIF:

- with `download: true`, saved to your Downloads folder (or, without one, `~/.config/open-claude-in-fayarkitsune/recordings/`);
- or put on the page: dropped at a point, or into a file input, like `upload_image`.

A recording is one Claude session's, in whichever of its tabs it acts. It stays in memory until it's cleared, or an hour after it was last used, and the frames of a tab you take back are dropped. Labels don't show what Claude typed, only how many characters. The GIF is made in the extension, with one palette for all the frames, and each frame only stores what changed.

## Long pages

Some pages only keep what's on screen: long documents in web apps, feeds, chat histories. `get_page_text` normally reads what the page has now; with `scroll: true`, it scrolls through the page from the top, a screen at a time (up to 60 screens, in the time a call has), gathering the text line by line as it appears, and then scrolls back to where you were. It scrolls whatever hides the most of the content: the page, or a long list inside it. A line that repeats (a "Reply" button under every comment) is shown once, and the result says whether it reached the end.

## Uploading files

- **`upload_image`** puts a screenshot Claude took into a file input, given by ref, or drops it on the page at a point, like a file dragged in from the desktop.
- **`file_upload`** uploads files from your computer, by path, to a file input. Claude Code or Claude Desktop first asks you in its own prompt (MCP elicitation), listing the files and the site; in an app that can't show that prompt, Claude asks you in the conversation. At most 10 MB go in one call, and a target that isn't a file input is refused before you're asked.

The page can send what's uploaded anywhere, like a file you upload yourself. File inputs are often hidden behind a styled button: `read_page` and `find` list them anyway, marked `hidden`, so Claude can use their ref instead of clicking one, which would open Firefox's file picker.

## javascript_tool

Code runs like in the browser console: the value of the last expression comes back. Top-level `await` and `return` also work. A script is given 30 seconds (up to 50 with `timeout`). Firefox can't stop a script that's still running after that; the tool reports the timeout, and reloading the tab stops it.

Cookie strings, JSON Web Tokens, bearer tokens, and values stored under names like `password`, `token`, `secret` or `session` are replaced with `[hidden: ...]` before the result reaches Claude, in returned values and in thrown errors alike. That includes name/value pairs (`Object.entries(localStorage)`, a `Map`, form data, `cookieStore.getAll()`), lists under such names, URL parameters like `access_token=`, `?key=` or `?code=`, a password in a URL, `name="…"` in text, and `name`/`value` pairs in HTML (a CSRF token's `<input>` or `<meta>`). Console messages, dialog texts and the URLs from `read_network_requests` go through the same checks, and `read_page` shows `[hidden]` for the value of password fields. This keeps Claude from reading them by accident. It isn't a security boundary: a script can still send them anywhere the page can.

## Page dialogs

A real `alert()`, `confirm()` or `prompt()` pauses the page and doesn't show up in screenshots, so Claude would be stuck without knowing why. While Claude works in a tab, the extension answers them: alerts are acknowledged, and confirms and prompts are cancelled unless Claude chose otherwise with `handle_dialog` (for the page itself, not frames in it). Each one is reported to Claude.

In Claude's own tabs this is always on. In a tab you shared, it applies while a tool is working there and for 15 seconds after; otherwise dialogs show up for you as usual. When Claude loses a tab (you stop sharing it, drag it out of the group, or rename the group), its dialogs go back to you right away. Frames inside the page are covered from Claude's next action after they load; a dialog from a frame added since then, or from a script that kept the browser's own `alert()` before the extension's hooks were in place, still shows up as usual.

## Console messages

Console messages, uncaught errors and unhandled promise rejections are captured by hooks in the page's own JavaScript world, which go into every page loaded in a tab Claude can use as soon as it starts loading. A few messages from scripts that run before the hooks are in place can still be missed. A pattern given to `read_console_messages` is matched in a worker of the extension's own, stopped after 2 seconds, so a pattern that takes forever to match can't freeze anything; `clear` only removes the messages that were returned. When Claude loses the tab, the page stops recording and forgets what it recorded.

## Debug log

`debug` reads a list of what the extension did: each tool call with its arguments and how long it took, which element each click, hover and scroll reached (and in which frame), how each screenshot was taken, pages that didn't answer, and tabs another add-on reopened. Claude can use it to check that an action did what it meant, or to see where time went.

The list keeps the last 2,000 events, of which one call returns up to 1,000, and starts over when the extension restarts. Text Claude typed, form values, `javascript_tool` scripts and their results, answers to dialog prompts and uploaded files are left out.

## Settings and human-like input

`get_config` lists the extension's settings and what each one does, and `set_config` changes one, either for every tab (kept until changed, also across restarts) or for one tab (until the tab closes, Firefox restarts or the extension updates).

There are two so far: `humanize` and `humanize_speed`. By default, Claude's mouse goes straight to where it acts, and text is typed in one go. With `humanize` on, the mouse travels there along a curve at a human pace, slowing down near the end and pausing before it presses, and keys come with a typing rhythm; you can watch the orange pointer move. `humanize_speed` makes it `fast`, `natural` (the default) or `relaxed`. It also works in background tabs, where the extension times the moves itself, because Firefox runs a hidden page's timers only about once a second.

Ask Claude for "human input" or "human behaviour", or to act like a person, and it turns `humanize` on and does the task with the mouse and keyboard instead of setting values directly. It's slower, and meant for sites that tell scripted input apart by its timing. The events are still synthetic (`isTrusted: false`), so a site that checks that still ignores them.
