# Connect an MCP client to Palmier Pro

Ready-to-paste configs for driving the editor from any agent. **The app must be running** —
the server lives at `http://127.0.0.1:19789/mcp` (streamable HTTP, localhost, no auth) for
as long as Palmier is open.

| File | Client | Where it goes |
|---|---|---|
| `claude-code.mcp.json` | Claude Code | merge into `.mcp.json` in your project root, or run `claude mcp add palmier --transport http http://127.0.0.1:19789/mcp` |
| `claude-desktop.json` | Claude Desktop | merge the `palmier` key into `%APPDATA%\Claude\claude_desktop_config.json` |
| `cursor.mcp.json` | Cursor | merge into `.cursor/mcp.json` in your project |

Notes:

- **OpenCode** needs none of these files: the repo ships a project-scope
  [`opencode.json`](../opencode.json), and globally
  `opencode mcp add palmier --global --url http://127.0.0.1:19789/mcp`.
- `claude-desktop.json` uses the **stdio bridge** (`scripts/mcp-stdio.mjs`) because Claude
  Desktop speaks stdio only. The same `command`/`args` pair works for any stdio-only client
  (Windsurf, Cline, Continue, …). The path is absolute — substitute your checkout location
  on another machine. `PALMIER_MCP_URL` overrides the endpoint,
  `PALMIER_MCP_DEBUG=1` logs the traffic to stderr.
- If your client only takes a URL, use the HTTP endpoint directly
  (`http://127.0.0.1:19789/mcp` — as `cursor.mcp.json` does).
- **Skill file** for agents: `.opencode/skills/palmier-pro/SKILL.md` (project) — installed
  globally at `~/.config/opencode/skills/palmier-pro/`. For Claude Code, copy that folder
  to `.claude/skills/` and it is picked up the same way.
- **Health checks**: `node scripts/call.mjs get_timeline '{}'` (HTTP one-shot),
  `node scripts/stdio-smoke.mjs` (bridge round-trip), `node scripts/mcp-smoke.mjs`
  (all 50 tools).
