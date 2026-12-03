# Local MCP Host setup

Build with Node.js 22.19 or later and install the project's Playwright Chromium runtime.
Configure the Host to launch `node` with `<path-to-repo>/dist/index.js` as its argument.
Use an absolute repository path on the local machine; do not commit personal paths.

Use `npx learnus-mcp setup` on the host to create the user-profile `.env`. Existing deployments can supply both `LEARNUS_ID` and `LEARNUS_PASSWORD` through the host environment. A complete pair takes precedence over the file.

`npx learnus-mcp install --all` registers detected clients. An explicit `--client` selects one of the following.

| Client | Registration |
| --- | --- |
| `claude` | `claude_desktop_config.json` under Windows `%APPDATA%\Claude`, macOS `~/Library/Application Support/Claude` or Linux `~/.config/Claude` |
| `claude-code` | Delegates to `claude mcp add --scope user` |
| `codex` | `[mcp_servers.learnus]` in `~/.codex/config.toml`, or the directory selected by `CODEX_HOME` |

stdout is reserved for MCP. Data Tools authenticate automatically; auth_status is diagnostic only.
Verify discovery with `npm run test:inspector`. Weekly coursework uses weekly_tasks, broad configurable summaries use overview, and details use individual Tools.
Generic personal planning without academic context should not select LearnUs. The server cannot force Host routing.
Remote MCP, tunnels and Custom App configuration are outside this release.
