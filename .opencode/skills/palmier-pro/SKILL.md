---
name: Palmier Pro
description: Drive the Palmier Pro video editor (Windows Electron port) over its local MCP server — open or create projects, import media, cut and rearrange a timeline, grade, caption, add transitions, and export. Use when the user asks to edit or produce a video in Palmier Pro, or when the palmier MCP tools are available.
---

# Palmier Pro (Windows port)

A desktop video editor exposing **50 MCP tools**. On connect the server already sends its
own instructions (the core model: frames vs. seconds, half-open ranges, track 0 on top,
clip ids, clip-relative keyframes, one undo per write) — follow those; this skill covers
everything around them.

## Before the first call — is the app running?

The MCP server lives inside the app process at `http://127.0.0.1:19789/mcp` (localhost,
no auth). If Palmier isn't running, the tools are unavailable or answer
`-32000 … Start the app first`.

- Run all commands below from the project directory (the folder with `package.json`).
- Start the app: `npm run dev` (or `npm run build` then `npm start`) — background it.
- Health check: `node scripts/call.mjs get_timeline '{}'` prints the timeline JSON.
- A second instance reuses the first instance's server — the endpoint always belongs to
  the running app.
- The app opens to its **Home** project browser; the editor window stays hidden until a
  project is opened, and `action:'close'` returns to Home.

## Session recipe

1. `manage_project` `{action:'list'}` → `open` (or `create`) — this also brings the
   editor window forward.
2. `get_timeline` once; work from the deltas other tools return afterwards.
3. `import_media` for files (optional `folder` key = library folder path);
   `get_media` lists assets, timelines, markers, folders.
4. Edit — `add_clips` / `insert_clips` / `move_clips` / `split_clips` /
   `set_clip_properties` / `set_keyframes` / `apply_layout` / `apply_color` /
   `apply_effect` / `add_texts` / `add_captions` / `manage_markers` …
5. Verify visual edits with `inspect_timeline` (renders the real composited frames)
   rather than assuming they landed.
6. `export_project`, then poll `manage_exports` until the job finishes.
7. `undo` reverses the last write — agent edits and human edits share one history.

## Tool map (50)

| Group | Tools |
|---|---|
| Project & timelines | `manage_project` `get_timeline` `inspect_timeline` `create_timeline` `set_active_timeline` `manage_markers` `set_project_settings` `undo` |
| Export | `export_project` `manage_exports` |
| Media | `get_media` `inspect_media` `search_media` `import_media` `organize_media` `swap_clip_media` `capture_frame` |
| Editing | `add_clips` `insert_clips` `move_clips` `remove_clips` `split_clips` `ripple_delete_ranges` `manage_clip_links` `manage_tracks` `set_clip_properties` `copy_clip_settings` `set_keyframes` `apply_layout` `sync_clips` |
| Multicam | `manage_multicam` `change_cam` `get_multicam` |
| Transcript | `get_transcript` `remove_words` `remove_silence` `detect_beats` |
| Text | `add_texts` `update_text` `add_captions` |
| Color & effects | `apply_color` `apply_effect` `inspect_color` `denoise_audio` |
| Generation (stub) | `list_models` `generate_video` `generate_image` `generate_audio` `upscale_media` |
| Feedback | `send_feedback` |

## Honest limits on this build

- **Generation is stubbed**: `list_models` returns `canGenerate:false` / `loaded:false`.
  Tell the user the backends aren't configured — don't retry the `generate_*` tools.
- `search_media` is keyword filtering only (no embedding search yet).
- The first transcription (`get_transcript`, `add_captions`, the word/silence tools)
  downloads the whisper model (~40 MB) from huggingface.co once, then runs offline —
  warn the user before that first call; results are cached per file afterwards.
- `capture_frame` and `inspect_color` composite through the open window: keep the app
  window open and visible.
- Read tools may run with no project open; every mutating tool needs the session's
  project open (`manage_project` `action:'open'`).

## Other MCP clients

- **OpenCode** — project scope: `opencode.json` in the repo root. Global:
  `opencode mcp add palmier --global --url http://127.0.0.1:19789/mcp`, then
  `opencode mcp list` → `✓ palmier connected`.
- **HTTP clients** — point at `http://127.0.0.1:19789/mcp`.
- **stdio-only clients** (Claude Desktop, Cursor, Windsurf, Cline) —
  `node scripts/mcp-stdio.mjs` bridges stdio ↔ HTTP; ready-to-paste configs live in
  `integrations/`.
- **Verification** — `node scripts/stdio-smoke.mjs` (bridge round-trip) and
  `node scripts/mcp-smoke.mjs` (all 50 tools).
