# Installation

[← README](../README.md)

## Prerequisites

- **Firefox** 153+
- **Claude Desktop** and/or **Claude Code** v2.0.73+
- **Node.js** v18+, only for installing from source or using Claude Code (Claude Desktop runs the `.mcpb` with its own built-in Node.js)

There are two parts to install: the **Firefox extension** and the **MCP server** that Claude talks to. Get both from Releases, or build them from source.

## From Releases

Signed builds are on the [Releases](https://github.com/xiangyann/open-claude-in-fayarkitsune/releases) page.

### Firefox extension (`.xpi`)

Download the `.xpi` from the [latest release](https://github.com/xiangyann/open-claude-in-fayarkitsune/releases/latest). GitHub only downloads the file, so install it yourself: drag it onto a Firefox window, or `about:addons` → gear icon → **Install Add-on From File...**

Firefox keeps the extension up to date by itself: it checks this repository's [`updates.json`](../updates.json) and installs new signed releases, like any add-on update. The `.mcpb` for Claude Desktop isn't updated that way. When the two versions differ, the toolbar button shows an amber **!**, and the setup page says which `.mcpb` to get.

### Claude Desktop (`.mcpb`)

1. Download the `.mcpb` from the [latest release](https://github.com/xiangyann/open-claude-in-fayarkitsune/releases/latest).
2. In Claude Desktop, click your profile in the bottom-left corner → **Settings** → **Desktop app**, and scroll down to **Extensions**.
3. Drag the `.mcpb` file onto the drop area there and confirm the install.

Claude Desktop updates the bundle in place when the new one has a higher version. If it doesn't offer to, remove the installed one under **Extensions** first. Double-clicking the file usually doesn't work, because Claude Desktop often doesn't register the `.mcpb` file type. The bundle carries its own dependencies, so nothing else needs installing.

Releases have nothing to install for Claude Code: see [Claude Code](#claude-code) below.

## From source

```bash
git clone https://github.com/xiangyann/open-claude-in-fayarkitsune
cd open-claude-in-fayarkitsune
```

### Firefox extension

Pick one of these:

- **Temporary (any Firefox):** `about:debugging` → **This Firefox** → **Load Temporary Add-on...** → select `extension/manifest.json`. Firefox removes it when it restarts.
- **Permanent, signed by you:** release Firefox only installs add-ons signed by Mozilla. Signing as **unlisted** is free, automated, and doesn't publish anything on addons.mozilla.org:
  1. In `extension/manifest.json`, change `browser_specific_settings.gecko.id` to an ID of your own, e.g. `claude-mcp@yourname` (add-on IDs are unique on AMO, and the current one belongs to the maintainer's account). Also remove `update_url`, or point it at an update manifest of your own.
  2. Create API credentials at [addons.mozilla.org/developers/addon/api/key](https://addons.mozilla.org/developers/addon/api/key/).
  3. Sign: `npx web-ext sign -s extension --channel=unlisted --api-key=YOUR_JWT_ISSUER --api-secret=YOUR_JWT_SECRET`
  4. Install the `.xpi` it saves in `web-ext-artifacts/`: `about:addons` → gear icon → **Install Add-on From File...**
- **Permanent, unsigned (Firefox Developer Edition, Nightly or ESR only):** in `about:config`, set `xpinstall.signatures.required` to `false`, build with `npx web-ext build -s extension`, and install the `.zip` from `web-ext-artifacts/` the same way.

### Claude Desktop (`.mcpb`)

```bash
cd host
npm install
npx @anthropic-ai/mcpb pack . ../open-claude-in-fayarkitsune.mcpb
```

This writes `open-claude-in-fayarkitsune.mcpb` to the repo root. Install it like the release file.

### Claude Code

```bash
cd host
npm install
claude mcp add open-claude-in-fayarkitsune -- node "$(pwd)/mcp-server.js"
```

On Windows PowerShell, use `"$PWD\mcp-server.js"` for the path.

## Permissions

However you installed the extension, a setup page opens with its permissions. You can reopen it any time from the toolbar button (**Setup** in its popup), which shows a red **!** while website access is missing:

- **Access to all websites** (required): read pages, take screenshots, click and type. It's in Firefox's install prompt, but you can revoke it later.
- **User scripts** (optional): lets `javascript_tool` run on sites whose Content Security Policy blocks `eval()`, such as reddit.com. Firefox only allows this permission to be granted from a click, so it can't be part of the install prompt.

The install prompt doesn't list two other permissions, because they don't come with a warning: **tab groups** (Claude's tabs live in a group named "Claude") and **menus** (the Claude items when you right-click a tab).

That's it. The extension connects to the server on its own whenever Claude is running.

## Check that it works

Start a new Claude Code (or Claude Desktop) session and ask:

```
Navigate to reddit.com and take a screenshot
```

Reddit loads. No domain restriction.

## Upgrading

### To 2.0.0 or later, from 1.x

- Install the new `.xpi` over it, and the new `.mcpb` in Claude Desktop (remove the old one under **Settings** → **Desktop app** → **Extensions** first if it doesn't offer to update). From then on the extension updates itself.
- **Custom port:** the config file moved from `~/.config/open-claude-in-firefox/config.json` to `~/.config/open-claude-in-fayarkitsune/config.json`. Move yours if you changed the port.
- **The original open-claude-in-firefox 1.0.0 extension isn't supported anymore.** Its native messaging host was the last way 1.0.0 could reach the server, and 2.0.0 refuses it. If you need it, stay on the [1.2.x releases](https://github.com/xiangyann/open-claude-in-fayarkitsune/releases/tag/v1.2.0) (branch `release/1.x`).

### From the original extension 1.0.0

This extension has a different add-on ID (`open-claude-in-fayarkitsune@anthropic`) from the original 1.0.0 (`open-claude-in-firefox@anthropic`), so Firefox installs it alongside 1.0.0 instead of updating it. **Remove 1.0.0 in `about:addons`.**

Extension 1.0.0 reached the server through a native messaging host (`native-host.js`, registered by the old `install.sh` or the registry). This extension connects directly. Once you've removed 1.0.0, also remove the old host registration:

- **Windows**: `reg delete HKCU\Software\Mozilla\NativeMessagingHosts\com.anthropic.open_claude_in_firefox /f`
- **macOS**: `rm ~/Library/Application\ Support/Mozilla/NativeMessagingHosts/com.anthropic.open_claude_in_firefox.json`
- **Linux**: `rm ~/.mozilla/native-messaging-hosts/com.anthropic.open_claude_in_firefox.json`
