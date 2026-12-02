# Development

[← README](../README.md)

## After changing the code

There's no build step: all files are plain JavaScript.

| What changed | What to do |
|---|---|
| Anything in `extension/` | Reload: `about:debugging` → click the reload icon next to the extension |
| `host/mcp-server.js` (Claude Code) | Stop stale servers and reconnect: `pkill -f "node.*mcp-server"` then `/mcp` in Claude Code |
| `host/mcp-server.js` (Claude Desktop) | Rebuild the `.mcpb` with a new version (see below) and install it again |

Lint with `npx web-ext lint -s extension --self-hosted`. Without `--self-hosted`, the linter flags `update_url`, which only add-ons listed on addons.mozilla.org can't have.

## Releasing

Versions are set in one go with `node scripts/set-version.mjs <version>`. It updates the server's `package.json` and lockfile, the `.mcpb` manifest, the extension manifest, and `extension/lib/version.js`.

- **Development builds** are `X.Y.Z-dev.N`, then **release candidates** `X.Y.Z-rc.N`, published as GitHub **pre-releases** (tag `vX.Y.Z-dev.N` or `vX.Y.Z-rc.N`). Each carries the unsigned extension zip and the `.mcpb`. A new version each time lets Claude Desktop update the `.mcpb` in place. The zip loads as a temporary add-on, or installs on Firefox Developer Edition, Nightly or ESR with signature checks off.
- **Releases** are `X.Y.Z`: the extension is signed on AMO (unlisted), and the release carries the signed `.xpi` (named `claude-mcp-in-fayar-kitsune-X.Y.Z.xpi`) and the `.mcpb`. Then run `node scripts/add-update.mjs path/to/signed.xpi` and commit the updated `updates.json` to `main`. That's what makes installed copies update, so the release has to be out first.
- **How Firefox numbers pre-releases:** Firefox only allows plain numbers as an add-on's version, so the manifest of a dev build or release candidate says `X.Y.Z`. The full version is in `extension/lib/version.js`, which the extension shows and compares with the server's version. A temporary add-on replaces the installed copy until Firefox restarts. An unsigned install counts as `X.Y.Z`, so Firefox won't update it to the signed `X.Y.Z`; install that one by hand.
- **1.x:** fixes for the 1.x line go to the `release/1.x` branch as `1.2.0-hotfixN` (the extension's manifest says `1.2.0.N`). They aren't signed or released: 1.2.0 is the last signed 1.x build.

The integration test that walks Claude through every tool is in [test-prompt.md](../test-prompt.md).
