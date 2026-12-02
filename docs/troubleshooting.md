# Troubleshooting

[← README](../README.md)

## "Browser extension is not connected"

The MCP server is running but the extension hasn't connected. The extension retries with a backoff of up to 10 seconds, so wait a moment first. Then:

1. Check that the extension is installed and enabled in `about:addons`.
2. Look at the extension's console: `about:debugging` → **This Firefox** → **Inspect** next to the extension. Connection errors for `ws://127.0.0.1:18765` show up there.
3. Make sure no older server is holding the port (see below).

## Tools fail right after reconnecting

A stale MCP server from an earlier session may be holding the port. A server exits by itself within 30 seconds once the process that started it is gone, even if its input stays open (which can happen on Windows). Claude Desktop and `claude mcp add … -- node …` start it directly; a launcher in between, such as `npx` or `cmd /c`, can outlive Claude and keep it running. Stop stale servers, then reconnect with `/mcp` in Claude Code:

```bash
pkill -f "node.*mcp-server"
```

The same works when several Claude Code sessions lost their connection: stop the servers, then `/mcp` in each session.

## MCP server not found

Use an absolute path:

```bash
claude mcp add open-claude-in-fayarkitsune -- node /absolute/path/to/host/mcp-server.js
```

## Port conflict

The default port is 18765. To change it:

1. Create `~/.config/open-claude-in-fayarkitsune/config.json`:
   ```json
   { "port": 19000 }
   ```
2. Change `SERVER_URL` in `extension/background.js` to match, and reload (or re-sign) the extension.
3. Restart Claude.

## Quick reset

If things are broken and you're not sure why: stop all MCP servers (`pkill -f "node.*mcp-server"`), reload the extension in `about:debugging`, and reconnect with `/mcp` in Claude Code.
