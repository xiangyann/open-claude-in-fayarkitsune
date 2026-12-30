# Development

[← README](../README.md)

## After changing the code

There's no build step: all files are plain JavaScript.

| What changed | What to do |
|---|---|
| Anything in `extension/` | Reload: `about:debugging` → click the reload icon next to the extension |
| Anything in `host/` (Claude Code) | Stop stale servers and reconnect: `pkill -f "node.*mcp-server"` then `/mcp` in Claude Code |
| Anything in `host/` (Claude Desktop) | Rebuild the `.mcpb` with a new version (see below) and install it again |

Lint with `npx web-ext lint -s extension --self-hosted`. Without `--self-hosted`, the linter flags `update_url`, which only add-ons listed on addons.mozilla.org can't have.

## Tests

```
node tests/run.mjs                 all of them, a bit over a minute
node tests/run.mjs unit server     only those folders
node tests/run.mjs --only=popup    only files with that in their name
```

Run `npm install` in `host/` once before; the tests need nothing else. They use ports of their own and a throwaway home folder, so a running Claude and your Firefox aren't touched.

| Folder | What's tested |
|---|---|
| `tests/unit/` | The extension's code in Node, with a stand-in for Firefox and a fake clock |
| `tests/server/` | The real MCP server, with a stand-in for the extension |
| `tests/firefox/` | Everything together: the server, the extension and a Firefox window with its own profile, on pages the test serves. Clicks and keys of "the user" are real ones, so the Stop button, Done, the popup and the recorder are tested too |

- `--all` shows every check, not only the failures; `--jobs=N` sets how many files run at a time.
- `FIREFOX=/path/to/firefox` picks another Firefox than the installed one; `--headless` runs the Firefox tests without windows.
- `--mine` runs the tests of Claude's tools (keyboard, mouse, pages) in the Firefox you're using, to see that they work next to your other add-ons. It needs the add-on installed there and a Claude app running with its server, and only touches tabs it opened itself. The other Firefox tests click as the user and close windows, so they aren't run there.
- `REPO=/another/checkout` tests that copy.
- **Known gaps** are listed but don't count as failures. Once one works, it does fail, as a reminder to make it an ordinary check.

A new file in `extension/` also goes in the list in `extension/headless.js`, which the headless Firefox's copy is made from; a unit test says so if it's missing.

The integration test that walks Claude through every tool, on real sites, is in [test-prompt.md](../test-prompt.md).

## Releasing

Versions are set in one go with `node scripts/set-version.mjs <version>`. It updates the server's `package.json` and lockfile, the `.mcpb` manifest, the extension manifest, and `extension/lib/version.js`.

- **Development builds** are `X.Y.Z-dev.N`, then **release candidates** `X.Y.Z-rc.N`, published as GitHub **pre-releases** (tag `vX.Y.Z-dev.N` or `vX.Y.Z-rc.N`). Each carries the unsigned extension zip and the `.mcpb`. A new version each time lets Claude Desktop update the `.mcpb` in place. The zip loads as a temporary add-on, or installs on Firefox Developer Edition, Nightly or ESR with signature checks off.
- **Releases** are `X.Y.Z`: the extension is signed on AMO (unlisted), and the release carries the signed `.xpi` (named `claude-mcp-in-fayar-kitsune-X.Y.Z.xpi`) and the `.mcpb`. Then run `node scripts/add-update.mjs path/to/signed.xpi` and commit the updated `updates.json` to `main`. That's what makes installed copies update, so the release has to be out first.
- **How Firefox numbers pre-releases:** Firefox only allows plain numbers as an add-on's version, so the manifest of a dev build or release candidate says `X.Y.Z`. The full version is in `extension/lib/version.js`, which the extension shows and compares with the server's version. A temporary add-on replaces the installed copy until Firefox restarts. An unsigned install counts as `X.Y.Z`, so Firefox won't update it to the signed `X.Y.Z`; install that one by hand.
- **1.x:** fixes for the 1.x line go to the `release/1.x` branch as `1.2.0-hotfixN` (the extension's manifest says `1.2.0.N`). They aren't signed or released: 1.2.0 is the last signed 1.x build.
