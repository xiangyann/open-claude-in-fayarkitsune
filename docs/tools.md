# Tools

[← README](../README.md)

## All tools

The Claude in Chrome tools, plus some for tabs you share, page dialogs, waiting, handing a step to you, recorded flows, headless browsing, debugging and settings:

| Tool | Description |
|------|-------------|
| `tabs_context_mcp` | List Claude's tab group and the tabs you shared |
| `tabs_create_mcp` | Create a new tab in Claude's tab group |
| `tabs_close_mcp` | Close tabs in Claude's tab group, or tabs you shared: one, or several at once (`tabIds`) |
| `set_tab_focus` | Show you a tab: select it in its window, and with `focus_window`, bring that window to the front |
| `tabs_request_access` | Ask you to share some of your own tabs (see [Claude's tabs and yours](tabs.md)) |
| `tabs_request_handover` | Ask you to move shared tabs into Claude's window |
| `tabs_release` | Give back a tab you shared or handed over; one you handed over returns to its place in your window |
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
| `wait_for` | Wait until a JavaScript check on the page returns something, or changes: a reply, a download, an element (see [Waiting for a page](#waiting-for-a-page)) |
| `request_user_action` | Ask you to do a step yourself, such as a CAPTCHA, a password or a payment, and wait until you have (see [Steps you do yourself](#steps-you-do-yourself)) |
| `record_profile` | List, play and save profiles: flows recorded once and played back in one call (see [Profiles](#profiles-recorded-flows)) |
| `read_console_messages` | Console output, uncaught errors and promise rejections, filtered (see [Console messages](#console-messages)) |
| `read_network_requests` | Network activity |
| `resize_window` | Resize browser window |
| `gif_creator` | Record what Claude does and export it as an animated GIF (see [Recording a GIF](#recording-a-gif)) |
| `headless_browser` | Work in a second Firefox without a window, if you switched that on and agree (see [Headless browsing](#headless-browsing)) |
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

In Claude's own tabs this is always on, except while you record a profile there. In a tab you shared, it applies while a tool is working there and for 15 seconds after; otherwise dialogs show up for you as usual. That goes for `wait_for`, which only waits, and for a step Claude asked you to do (`request_user_action`), including the first 15 seconds on a page it leads to. When Claude loses a tab (you stop sharing it, drag it out of the group, or rename the group), its dialogs go back to you right away. Frames inside the page are covered from Claude's next action after they load; a dialog from a frame added since then, or from a script that kept the browser's own `alert()` before the extension's hooks were in place, still shows up as usual.

## Console messages

Console messages, uncaught errors and unhandled promise rejections are captured by hooks in the page's own JavaScript world, which go into every page loaded in a tab Claude can use as soon as it starts loading. A few messages from scripts that run before the hooks are in place can still be missed. A pattern given to `read_console_messages` is matched in a worker of the extension's own, stopped after 2 seconds, so a pattern that takes forever to match can't freeze anything; `clear` only removes the messages that were returned. When Claude loses the tab, the page stops recording and forgets what it recorded.

## Debug log

`debug` reads a list of what the extension did: each tool call with its arguments and how long it took, which element each click, hover and scroll reached (and in which frame), how each screenshot was taken, pages that didn't answer, and tabs another add-on reopened. Claude can use it to check that an action did what it meant, or to see where time went.

The list keeps the last 2,000 events, of which one call returns up to 1,000, and starts over when the extension restarts. Text Claude typed, form values, `javascript_tool` scripts and their results, answers to dialog prompts and uploaded files are left out.

## Waiting for a page

`wait_for` runs a JavaScript check again and again, once a second by default, until it returns something: anything but `undefined`, `null`, `false`, `0`, `""`, `[]` or `{}`. With `until: "changed"`, it waits until the check returns something else than the first time, and returns both. It's for a chat reply, a job finishing, an element appearing or the URL changing, in place of a loop of `javascript_tool` calls. The checks run from the extension, so a reload or a navigation doesn't end the wait, and a background tab's slowed timers don't slow it.

It waits 120 s by default and 600 s at most (`timeout`), and says so when the time is up; Claude can call it again. A check that throws ends the wait, so checks are written to return nothing while there's nothing yet (`document.querySelector('#status')?.innerText`).

## Steps you do yourself

`request_user_action` is how Claude hands you a step it shouldn't or can't do: a CAPTCHA, a password or a one-time code, signing in, approving a payment, anything you should decide by your own hand. The tab comes to the front, the element is outlined, and Claude's message appears next to it with **Done** and **Can't**. You act with your own mouse and keyboard. The call ends when you press one of the buttons, click the outlined element (if Claude asked for that), the page moves on (a sign-in form sent), or after 300 s by default (600 s at most). Claude learns which, never what you typed. While it waits, the page's dialogs are yours to answer.

## Profiles (recorded flows)

A profile is a flow done once, kept, and played back in one go: signing in to a dashboard and opening a report, filling in the same form, going through the same settings. The toolbar button's popup records your own: **Record this tab**, do the task, then **Stop and save** with a name and a line on what it does. If you have a profile of that name already, it asks before replacing it. It keeps clicks and double-clicks (with Ctrl, Shift, Alt or Cmd held), right-clicks that open a menu of the page's own, what fields and text editors end up holding (also a name your password manager filled in), Enter and Escape, arrow keys and Space where they choose something, keyboard shortcuts the page takes, your OK or Cancel to the page's own questions with what was asked, going back and forward, and pages you open from the address bar or a bookmark, in that tab, up to 200 steps. Some things can't be recorded, and the popup says so when you save: what you do inside a frame of the page (an embedded form, say) or in a tab opened from this one, moving something with the mouse, typing where there's no text field (a PIN pad, say), and menus that only show while the mouse is over them. Passwords, one-time codes and card numbers you type aren't kept, as far as they can be recognized (by the field's type and name, or by what's typed), only that you typed one there: look through a profile's steps before you give its file to someone. Neither are a file you choose, a text you answer a question with, what you write in an editor that already held something, a text of more than 10,000 characters, or a page whose address is longer than 4,000: playing stops at such a step for you. The popup also plays, exports and deletes profiles; **Import…** opens the settings page, where you choose the file. Recording and playing work only in a tab Claude can use (its group, or one you shared): in any other tab, the popup offers **Share this tab** first, and **Stop sharing this tab** once it is shared. Stop sharing a tab and a recording there pauses, and a profile playing there stops.

Each step finds its element again by what it is (its role and name, or its text, and where it was), not by a position, so a profile still works when the page moves things around a little. One of several alike (the Delete button of each row, an icon without a name) is looked for in the row with the same text; without that row, playing stops. A click on a canvas, a map or a calendar's day goes to the same place in it. A switch that's already as you left it isn't pressed again. Playing one waits up to 6 s for each element, and up to 10 s for the page to change where you waited for it, and stops at the first step it can't match, saying how far it got. It also stops where a step falls short: something on top got the click, a field holds another value than the one filled in, an editor already holds something, or the page asks another question than when you recorded it, numbers aside (it gets Cancel).

Claude uses `record_profile`: `list` shows the profiles with what each does; `play` runs one by name in a tab, with `values` to fill in other values than the recorded ones (by the recorded value, or `Field: value` where several fields hold the same one; for a list that takes several choices, the new value is all of them, with commas between; a name that matches nothing, or several, plays nothing); `save` keeps what Claude itself did in a tab in this conversation (since its last `navigate` there) as a profile of its own. A step that needs a password or a code stops a profile there, and Claude asks you for it (`request_user_action`). Claude can't change or delete profiles you recorded, and a profile Claude plays stops at a site you blocked.

## Stopping Claude

While Claude works in a tab, a bar at the bottom of the page says so, with a **Stop** button. Pressing it stops what's running in that tab (a wait, typing, a profile playing, a humanized drag, which goes back to where it started), and Claude is told you stopped it and to ask you before going on. Pressed just after a call, while the bar is still showing, it stops the next call in that tab instead, however much later that comes; closing the tab, giving it back and showing it to you still work. It also stops a profile you're playing yourself. Only your own click counts: neither the page nor Claude's clicks can press it.

## Blocked sites

Nothing is blocked by default. In the add-on's options (the toolbar popup → **Settings**, or `about:addons` → the add-on → Options), you can choose categories (banks and payments, investing and crypto, gambling, dating, adult: common sites of each kind) and list sites of your own, one per line, up to 10,000; each covers its subdomains. Names with other letters (`bücher.de`) work as the address bar shows them, and so do computers on your own network (`nas`). Claude can't navigate to them, and tools refuse to work in a tab that shows one, or a document that one made (a statement under a `blob:` address, say); it can still navigate that tab away, close it, give it back or show it to you. On another page that has a blocked site in a frame, Claude can't read that frame or click in it, and isn't told its dialogs, console messages or requests, though a screenshot of the page still shows it. A GIF recording leaves out frames of a blocked site's page. Claude is told the site is blocked and to tell you, not to find another way in. Only that page changes the list.

## Headless browsing

Claude can work in a second Firefox that has no window, for things you don't need to watch, such as reading many pages. It's separate from your own: it has none of your tabs, logins or add-ons. It's **off by default**. To switch it on, open the toolbar popup → **Settings** and tick **Let Claude use a headless Firefox**. Only that page has the switch; no tool does.

With it on, Claude still asks before it starts one. The questions come in the Claude session, in the app's own prompt (or, in an app that can't show one, Claude asks you in the conversation):

- **The first time, which profile it should have:** empty each time (no logins, nothing remembered), or one of its own that's kept (it remembers sites you sign in to there). Your answer is remembered; ask Claude to change it.
- **Whether it may start:**

| Answer | What it covers |
|---|---|
| This time only | Until that headless Firefox closes |
| This session | Until that Claude session ends. Other sessions ask for themselves |
| Always allow | Every session, until you switch the feature off |
| Let the Claude app's permissions decide | This question isn't asked again, and the app's own permission settings for the `headless_browser` tool apply. The extension can't see those: **if the app is set to skip its permission questions, nobody asks you** |
| Don't allow | It isn't started. No answer counts as this too |

Switching the feature off closes any headless Firefox that's running and forgets "Always allow" and "Let the Claude app's permissions decide".

- **How Claude uses it:** `headless_browser` with `run` takes a list of tool calls, like `browser_batch`, so you can see in the session which calls are headless. All other tools stay in your Firefox. Steps that need you (`request_user_action`, sharing tabs) and recorded profiles aren't available there.
- **Signing in:** Claude doesn't type your passwords. With the kept profile, ask Claude to let you sign in: an ordinary Firefox window with that profile opens, without the extension, and you sign in and close it.
- **What carries over:** the sites you blocked, your settings such as `humanize`, and the **User scripts** permission if you gave it. Pages there are refused your location, camera, microphone and notifications.
- **When it closes:** when Claude closes it, when its session ends, or after 30 minutes without use. One session can use the kept profile at a time.
- **Where things are:** downloads go to `~/.config/open-claude-in-fayarkitsune/headless/downloads/`, and the kept profile is in `headless/profile/` beside it. Delete that folder to forget its logins. With a snap Firefox, as on Ubuntu, both are in `~/snap/firefox/common/open-claude-in-fayarkitsune/headless/` instead: a snap can't read hidden folders.
- **Which Firefox:** the installed one. If it isn't found, put the full path of its program in `~/.config/open-claude-in-fayarkitsune/config.json` as `"firefox"`.

Sites can tell that this Firefox is automated (`navigator.webdriver` is true), and some refuse it or show a CAPTCHA. Such a page is better opened in your own Firefox.

## Settings and human-like input

`get_config` lists the extension's settings and what each one does, and `set_config` changes one, either for every tab (kept until changed, also across restarts) or for one tab (until the tab closes, Firefox restarts or the extension updates).

There are two so far: `humanize` and `humanize_speed`. By default, Claude's mouse goes straight to where it acts, and text is typed in one go. With `humanize` on, the mouse travels there along a curve at a human pace, slowing down near the end and pausing before it presses, and keys come with a typing rhythm; you can watch the orange pointer move. `humanize_speed` makes it `fast`, `natural` (the default) or `relaxed`. It also works in background tabs, where the extension times the moves itself, because Firefox runs a hidden page's timers only about once a second.

Ask Claude for "human input" or "human behaviour", or to act like a person, and it turns `humanize` on and does the task with the mouse and keyboard instead of setting values directly. It's slower, and meant for sites that tell scripted input apart by its timing. The events are still synthetic (`isTrusted: false`), so a site that checks that still ignores them.
