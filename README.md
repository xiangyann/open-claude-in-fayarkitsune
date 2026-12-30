<p align="center">
  <img src="extension/icons/icon128.png" width="96" alt="Claude MCP in Fayar kitsune">
</p>

<h1 align="center">Claude MCP in Fayar kitsune</h1>

<p align="center">
  <em>Official Claude in Chrome gives you 58 blocked domains and two browsers.<br/>
  <strong>Claude MCP in Fayar kitsune gives you the whole web — in Firefox.</strong></em>
</p>

---

Lets Claude Code and Claude Desktop drive Firefox: open tabs, read pages, click, type, take screenshots, with the same MCP tools as [Claude in Chrome](https://code.claude.com/docs/en/chrome) and no built-in domain blocklist. It's a Firefox port of [open-claude-in-chrome](https://github.com/noemica-io/open-claude-in-chrome), forked from [beto621/open-claude-in-firefox](https://github.com/beto621/open-claude-in-firefox).

| | Claude in Chrome (official) | Claude MCP in Fayar kitsune |
|---|---|---|
| **Domain blocklist** | 58 blocked domains (banking, crypto, Reddit, news, …) | None built in; you can block sites yourself |
| **Browser** | Chrome and Edge | Firefox |
| **Tools** | Its MCP tools | The same (saved shortcuts and switching browsers aren't available), plus tools for your own tabs, page dialogs, waiting for a page, handing a step to you, recorded flows, headless browsing, debugging and settings: 31 in all |
| **Automation** | Chrome DevTools Protocol | Firefox WebExtension APIs |

More in [How it compares](docs/comparison.md), including what changed since the original Open Claude in Firefox.

## Install

You need **Firefox 153+** and **Claude Desktop** or **Claude Code**. There are two parts: the Firefox extension and the MCP server Claude talks to.

1. **Firefox extension:** download the `.xpi` from the [latest release](https://github.com/xiangyann/open-claude-in-fayarkitsune/releases/latest), then drag it onto a Firefox window. On the setup page that opens, allow **Access to all websites**. Firefox keeps it up to date by itself.
2. **The MCP server**, for Claude Desktop: download the `.mcpb` from the same release, then in Claude Desktop go to your profile (bottom left) → **Settings** → **Desktop app** → **Extensions**, and drag the file onto the drop area. For Claude Code, see below.

### Claude Code

```bash
git clone https://github.com/xiangyann/open-claude-in-fayarkitsune
cd open-claude-in-fayarkitsune/host
npm install
claude mcp add open-claude-in-fayarkitsune -- node "$(pwd)/mcp-server.js"
```

On Windows PowerShell, use `"$PWD\mcp-server.js"` for the path. To check it works, ask Claude: *Navigate to reddit.com and take a screenshot.*

Installing from source, permissions and upgrading: [Installation](docs/install.md).

## What Claude can do

| | Tools |
|---|---|
| **Tabs** | `tabs_context_mcp`, `tabs_create_mcp`, `tabs_close_mcp`, `set_tab_focus` |
| **Your own tabs** | `tabs_request_access`, `tabs_request_handover`, `tabs_release` |
| **Pages** | `navigate`, `read_page`, `get_page_text`, `find`, `javascript_tool`, `read_console_messages`, `read_network_requests` |
| **Input** | `computer` (mouse, keyboard, screenshots), `form_input`, `handle_dialog`, `resize_window` |
| **Files** | `upload_image`, `file_upload` (after you agree) |
| **Waiting** | `wait_for` (until the page shows something), `request_user_action` (you do a step, such as a CAPTCHA or a password) |
| **Recorded flows** | `record_profile` (play a flow you recorded, or save one Claude did) |
| **Headless** | `headless_browser` (a second Firefox without a window; off until you switch it on, and it asks first) |
| **More** | `browser_batch` (several calls in one), `gif_creator` (record a GIF), `debug`, `get_config`, `set_config`, `update_plan` |

`switch_browser` isn't available in Firefox, and says so. What each tool does, and its options: [Tools](docs/tools.md).

Claude works in its own tab group, named **Claude**, in a window of its own. It can also use tabs you share with it, and only those: see [Claude's tabs and yours](docs/tabs.md).

## Security in short

- **Web pages can't drive it:** the server only accepts the extension's connection.
- **Your other tabs are off limits:** only Claude's tab group and tabs you share can be used, and only you can share a tab.
- **Uploads of your files need your yes,** in Claude's own prompt.
- **Stop it any time:** the **Stop** button on the bar Claude shows in a tab stops what it's doing there.
- **Block sites you want kept out of reach:** banks, investing, gambling and the like, or your own list, in the add-on's options. Off by default.
- **Don't use it on a computer you share with other users:** any program on the machine can reach the local port, and there's no password.

Details: [Security](docs/security.md).

## More

- [Installation](docs/install.md): releases, from source, permissions, upgrading
- [Tools](docs/tools.md): every tool, screenshots, batches, GIFs, uploads, settings
- [Claude's tabs and yours](docs/tabs.md): the tab group, sharing and handing over tabs, container add-ons
- [How it works](docs/how-it-works.md): architecture, synthetic input, interrupted calls, several Claude sessions
- [Security](docs/security.md)
- [How it compares](docs/comparison.md): with Claude in Chrome, and with the original Open Claude in Firefox
- [Troubleshooting](docs/troubleshooting.md)
- [Development](docs/development.md): updating after code changes, releasing

## License

MIT
