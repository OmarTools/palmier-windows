# Detailed port & verification log

> This is the long-form engineering record for [Palmier Pro for Windows](../README.md): every ported surface, deviation, probe and measurement. It is preserved verbatim from the project log, with the toolbar cleanup noted below.

> **UI note (Dec 2026):** the timeline toolbar was reduced to timeline tools only. New/Open/Undo/Redo/Agent/Settings moved to the native menu bar, the project name to the window title, the MCP endpoint to **Help**, and the signed-out account avatar was removed (there is no account backend). Export stays in the strip as the primary action. See the main README.

> **Licence note (Dec 2026):** the original application code in this repository is now **MIT**-licensed (see [`LICENSE`](../LICENSE)). Bundled FFmpeg/ffprobe binaries remain GPL-3.0-or-later. This log is preserved from the project's earlier GPL-3.0-only state, so GPL references below describe that history and the original macOS app.

---

# Palmier Pro for Windows

A Windows port of **[Palmier Pro](https://github.com/palmier)** — Palmier, Inc.'s AI-native
video editor (originally Swift/AppKit/AVFoundation on macOS) — built with **Electron + React +
Node/TypeScript**. The port keeps the original's architecture, `.palmier` project format and full
**MCP tool surface (50 tools)**, so an AI client can drive the editor end to end: import media,
build a timeline, grade, transition, caption, and export.

> Unofficial, independent reimplementation. Palmier Pro is © Palmier, Inc.; the original
> macOS app is GPLv3. This repository is MIT-licensed (see the licence note above).

---

## Quick start

**Prerequisites:** Node.js 20+ and npm. FFmpeg is bundled (`ffmpeg-static`) — no system install needed.

```bash
npm install
npm run dev        # development: vite renderer + electron, MCP on http://127.0.0.1:19789/mcp
```

```bash
npm run build      # production bundle → out/
npm start          # run the production build
npm test           # vitest unit tests (store operations)
npm run typecheck  # tsc for both the node and web tsconfigs
npm run i18n:build # regenerate src/renderer/i18n/catalogs from the original's
                   # .lproj/Localizable.strings (arg or $PALMIER_LOCALIZATION
                   # overrides the default Downloads/palmier-pro-main path)
```

The editor opens with an autosaved project restored if one exists. Projects live in
`Documents\Palmier Pro\*.palmier`; exports default to your `Downloads` folder.

---

## MCP control

The MCP server runs **in-process with the document store** (streamable HTTP, JSON-RPC 2.0):

| | |
|---|---|
| Endpoint | `http://127.0.0.1:19789/mcp` |
| Enable switch | **Settings ▸ Agent ▸ Integrations** — persists `io.palmier.pro.mcp.enabled` (default on, the original's rule), starts/stops the listener live; boot honors it |
| Transport | streamable HTTP — POST JSON-RPC, `accept: application/json, text/event-stream` |
| Handshake | `initialize` (protocol `2025-06-18`) → `notifications/initialized` → `tools/call` |
| Response | `{jsonrpc, id, result: {content: [{type:"text", text}], isError}}` — text responses are JSON payloads |

UI actions and MCP calls go through the **same `executeTool(name, args)` entry point**, so both
share one undo history: `undo` reverses AI edits and human edits alike.

### Poke it by hand

```bash
node scripts/call.mjs get_timeline '{}'
node scripts/call.mjs set_clip_properties '{"clipIds":["c1"],"opacity":0.5}'
node scripts/call.mjs export_project '{"mode":"video","dryRun":true}'   # pre-flight: plan + warnings, no render
node scripts/call.mjs export_project '{"mode":"video","wait":true}'
```

(`call.mjs` also accepts the JSON argument on stdin — the right form in PowerShell, where native
argument quoting is unreliable.)

### Tool surface (50)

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
| Generation* | `list_models` `generate_video` `generate_image` `generate_audio` `upscale_media` |
| Feedback | `send_feedback` |

\* honest stubs in this build — see *Differences & limitations* below.

**Behaviors worth knowing before your first edit:**

- The first transcription (`get_transcript`, `add_captions`, `inspect_media` with `language`,
  the word/silence tools) downloads the whisper model (~40 MB) once from huggingface.co into
  `Documents\Palmier Pro\models`; afterwards it runs offline. Transcripts and silence masks are
  cached per file under `Documents\Palmier Pro\transcripts`.

- Write tools that add clips/texts return `createdTracks` and the note
  *"Track indices shifted — re-read get_timeline before the next index-based call."*
- Tracks are auto-created by `add_clips` / `add_texts` (omit `trackIndex` to stack on a new video
  track **behind existing visuals** — track 0 renders on top, so a clip that silently covers the
  whole edit is a footgun; the response names the index the track landed at. This deviates from
  the original macOS agent, which dropped new tracks on top at index 0 — pass an explicit
  `trackIndex` for the old placement. Mixing omitted and explicit indices in one call is rejected).
- `export_project` answers pre-flight: `dryRun:true` builds the FFmpeg graph without rendering and
  returns the plan plus every approximation the render would make; `wait:true` (+ optional
  `timeoutMs`) blocks until the job finishes; `range:{startFrame,endFrame}` renders just that
  window (useful to spot-check a fix). Every submit response carries the same `warnings` array —
  read it before promising a faithful render.
- `inspect_timeline` with `depth:"full"` returns the complete serialized timeline (every track and
  clip with all fields) alongside the rendered frames — the state dump you'd otherwise write a
  helper script for.
- The MCP resource `palmier://tools` (`resources/read`) carries every tool's JSON Schema
  (name/description/inputSchema; `palmier://tools/<name>` for one) — read it instead of guessing
  argument shapes.
- Read tools populate `highlightClipIds` / `highlightRange` (the timeline highlights them);
  write tools clear them.
- `add_texts` requires `startFrame`, `endFrame`, `content`; `style.color` is a **string** (e.g. `"#ffffff"`).
- `capture_frame` and `inspect_color` composite through the open window — keep the app window open
  (several windows can be alive — Home plus the editor; the request is broadcast and the editor
  answers, so the Home window being first in creation order no longer breaks frame tools).

---

## Connect an external agent (OpenCode & other MCP clients)

Everything an outside agent needs:

| Piece | Where |
|---|---|
| **MCP endpoint** — streamable HTTP, localhost, no auth | `http://127.0.0.1:19789/mcp` (live while the app runs) |
| **Skill** — session recipe, tool map, honest limits | `.opencode/skills/palmier-pro/SKILL.md` (project) · `~/.config/opencode/skills/palmier-pro/` (global) |
| **Ready client configs** | [`integrations/`](../integrations/) — Claude Code · Claude Desktop · Cursor |

### OpenCode

```bash
opencode mcp add palmier --global --url http://127.0.0.1:19789/mcp   # every project
```

- This repo ships a project-scope [`opencode.json`](../opencode.json) — opening OpenCode inside
  the repo connects with zero setup.
- Check with `opencode mcp list` (→ `✓ palmier connected`) or `/mcps` inside OpenCode.
- Tools surface as `palmier_*` (Code Mode: `tools.palmier.*`); the skill is auto-discovered
  from `.opencode/skills` (project) and `~/.config/opencode/skills` (global).
- No OAuth dance — the endpoint is unauthenticated localhost.

### Claude Code · Claude Desktop · Cursor · other clients

Ready-to-paste JSON lives in [`integrations/`](../integrations/). HTTP-speaking clients point
at the endpoint directly; **stdio-only** clients (Claude Desktop, Windsurf, Cline, …) go
through the bundled bridge:

```bash
node scripts/mcp-stdio.mjs   # stdio ⇄ HTTP; PALMIER_MCP_URL overrides the endpoint,
                             # PALMIER_MCP_DEBUG=1 traces traffic to stderr
```

The bridge keeps the client's connection alive while the app is down: every call answers
`-32000 … Start the app first` instead of dropping the session.

### Health checks

```bash
node scripts/call.mjs get_timeline '{}'   # one-shot HTTP call
node scripts/stdio-smoke.mjs              # handshake + 50 tools through the bridge
node scripts/mcp-smoke.mjs                # all 50 tools round-trip
```

---

## In-app Agent chat

The original's dockable AI panel is ported: **✦ Agent** in the toolbar opens a chat whose
streaming tool loop drives the **same 50 tools**, executed through `executeTool` — so every agent
edit is one undo action shared with the UI and MCP.

| | |
|---|---|
| Providers | Anthropic (Claude) · OpenAI-compatible (OpenAI, Ollama, OpenRouter, vLLM, …) |
| Config | **⚙ Settings ▸ Agent** → provider, model, base URL (per provider), key, reasoning effort (+ the Integrations MCP toggle in the same window) |
| Key storage | encrypted at rest with the OS keychain (Windows DPAPI); the UI only ever sees masked hints |
| Loop | stream → execute `tool_use` blocks → feed `tool_result` back → repeat (40-iteration safety cap; **Stop**/**Esc** cancels) |
| History | per-project chat sessions in `Documents\Palmier Pro\chats\*.json`, titled from your first message |
| Transport | Anthropic: `/v1/messages` SSE (as the original). OpenAI: chat-completions SSE (works with every local/cloud OpenAI-compatible server) |

Local endpoints (Ollama at `http://127.0.0.1:11434/v1`, LM Studio, …) need **no API key**.

Self-test: `PALMIER_AGENT_SMOKE=1 npm run dev` runs the whole loop against a built-in fake
OpenAI-compatible server — no network, no key — asserting all 50 tool schemas go out, a real
`get_timeline` executes, the result is fed back and the final text lands. It logs
`[agent-smoke] PASS …` and drops `tmp/agent-panel.png` showing the conversation in the panel.

---

## Verification scripts

| Script | What it proves |
|---|---|
| `node scripts/make-fixture.mjs` | builds `tmp/smoke.mp4` (30 fps CFR test pattern) |
| `node scripts/mcp-smoke.mjs` | the original MCP smoke test — all **50 tools** round-trip (exit 0) |
| `PALMIER_AGENT_SMOKE=1` on dev | in-app agent: fake provider → 50 tools sent → real `get_timeline` → result fed back → final text (`[agent-smoke] PASS`) |
| `node scripts/make-click.mjs` + `call.mjs detect_beats` | DSP beat detection on a 120 BPM click track: every 0.5 s click found, downbeats every 4th, BPM ≈ 120 (windowed ranges recompute BPM) |
| `node scripts/transition-smoke.mjs` | exports all 4 transition types + captures matching preview frames |
| `node scripts/xfade-diff.mjs` | preview-vs-export MAD per frame (noise baseline ≈ 2.4) |
| `node scripts/fade-smoke.mjs` / `fade-diff.mjs` | fade in/out (linear + smooth), media and text, standalone and over a transition |
| `node scripts/timeline-view.mjs` | pretty-prints a project's timeline over MCP |
| `node scripts/markers-smoke.mjs` | opens its own project first (the app launches to Home now), then `manage_markers` create / update / noOp / delete / every error path + the `get_timeline` markers projection (18 checks) |
| `node scripts/stdio-smoke.mjs` | the stdio ⇄ HTTP agent bridge — handshake, notification swallowed, all **50 tools** through the pipe (needs the app running) |
| `node tmp/audit-module-t.mjs` | no module-scope `t()`/`tx()` calls anywhere — a const-time lookup would freeze English before `loadCatalog()` runs |
| `node tmp/text-ink-scan.mjs` | **captions at big fonts / RTL**: 8 raster cases (baseline, Arial Black 160, Segoe UI 200 + border/shadow, Arabic 140, left/right-aligned 180, typewriter 160, Arabic word-slide 150) — ink never touches a canvas edge, ≥ 1 px margin on every side, raster ≥ the real-metric natural box (`tmp/ink-*.png`) |
| `node tmp/customres-e2e.mjs` | **custom resolution**: the Resolution select's `Custom…` entry, sheet title, all three validation messages with Apply disabled (min 2 × 2, max 8192, non-numeric `1920.5`/`abc`), live `Aspect 64:27` preview, exact 2560 × 1080 apply, odd → even rounding (1279 × 721 → 1280 × 722), close on Apply — 19 checks (`tmp/ui-87-customres-sheet.png`) |
| `node tmp/thumb-e2e.mjs` | **Home thumbnails**: backfill state (`hasThumbnail` + `thumbnail.jpg` > 1 KB + a loaded `palmier://` card, 0 broken imgs) and the live chain — a fresh package copy is scheduled by `home:list`, bytes land, `home:thumbs` fires, the card flips placeholder → image — 15 checks (`tmp/ui-86-home-thumbs.png`) |
| `node tmp/i18n-flip.mjs` | **language flip**: picking Arabic leaves the native menu untouched (restart parity), `reloadWindows()` then rebuilds the menu in Arabic, editor ≥ 30 + Home ≥ 3 Arabic strings (`tmp/ui-84-i18n-ar-editor.png`, `tmp/ui-85-i18n-ar-home.png`), restore → English everywhere + `settings.json` byte-restored — 8 checks |
| `node tmp/wrap-numfield-e2e.mjs` | **caption wrap + number fields**: the Arial Black sample line keeps its ink inside the frame — ink bbox 831 × 160 at (126, 1640) in 1080 × 1920, margins both sides, two lines, where the Helvetica-only estimate once measured the 967 px line as fitting (real ink 1235 px) — the Width field edits the bare number with `%` as a sibling `.ts-sfx` adornment (real keystrokes never grow a `9%%99%`), and ▲▼ steppers step 1 unit on all 7 numeric style rows — 11 checks (`tmp/ui-88-nf-fields.png`, `tmp/ui-89-cap-wrap.png`) |
| `node tmp/anim-e2e.mjs` | **caption animation presets**: all 16 presets (the original's 8 + 8 port additions) — static-vs-settled parity is pixel-exact (raster diff 1.000) for center/left/right alignment at widthScale 1.5 and 0.8, each new preset's `PRESET_FIT` envelope grows, bounds and contains its motion (zoom/rotate/ripple/word travel), the gallery renders 16 cells in order, Word Pop commits `wordPop`, Word Wave animates live across frames, cleanup leaves config null and the preview switch on (`tmp/ui-90-anim-words.png`) |
| `node tmp/export-wrap-e2e.mjs` | **exporter real font metrics (drawtext fallback)**: with a port-only preset (`wordPop`) forcing the fallback, mutates the smoke caption to a wrapping Arial Black block, exports H.264, snapshots the real ffmpeg filter graph mid-job (`PALMIER_FFMPEG_GRAPH=1`) and matches the per-line drawtext `textfile=` payloads against the preview's wrap — same words, all 4 lines, exact — then restores the clip (`node tmp/mcp-enum-check.mjs` covers the 16-value enum) |
| `node tmp/text-layer-e2e.mjs` | **exact static-text export**: a 640 × 360 scratch project with one heavily styled static clip (uppercase, tracking, underline, shadow blur, rounded background, 7° rotation) plans with **zero** drawtext approximation warnings, renders `tmp/text-layer.mp4`, and frame 30 matches the live preview capture at **SSIM 0.986 / PSNR 32.1 dB** after scaling the 960 px capture to project size; then proves the fallbacks still warn (animated preset → `TEXT ANIMATION IS NOT EXPORTED`, footage fill → unsupported) — 28 checks |
| `node tmp/wo4-verify.mjs` | **Phase-1 blockers battery** (own scratch project, restored + removed at the end): `capture_frame`/`inspect_timeline` answer in milliseconds (framebridge broadcasts to every window — Home no longer eats frame requests), `inspect_timeline depth:"full"` returns the complete serialized timeline, `resources/read palmier://tools` carries all 50 tool schemas, auto-created tracks land behind existing visuals with the index echoed, `dryRun` plans a 40-cue project with `graphChars > 45k` (> the old 32k `CreateProcess` limit) plus the counted animation warning and **no** rounded-edge warning, `wait:true` renders it end-to-end (no `ENAMETOOLONG`), and `range:{30,90}` exports exactly 2 s — 27 checks |
| `node tmp/wo4-ui-preflight.mjs` | **Export sheet pre-flight**: opens the sheet over the live project, verifies the dryRun warnings strip (`.ex-preflight`) lists the same approximations as the MCP plan **above** the Export button, screenshots `tmp/wo4-preflight.png` |
| `node tmp/gaps-live.mjs` | **remaining Swift-parity gaps** (own scratch project + fixtures, editor switch checked, cleanup in `finally`): Ctrl+scroll pans ~50 px per notch while a small pixel-delta pinch still zooms, Inspector tabs (Video/Adjust, Content/Animate, crop exit, text selection switch-back), Alt-drag duplicate ghost + unlinked clone + one undo, Shift+edge ripple trim across linked partners and followers with marker open/close, one-frame clamp and one `Ripple Trim` undo, Ctrl+drop ripple insert from a media tile and an Explorer file with one undo each, FCPXML `version="1.10"`/`"1.14"`/default/invalid rejection, HEVC 10-bit HDR `.mov` (`Main 10`, `yuv420p10le`, `bt2020nc/bt2020/arib-std-b67`, white YAVG 616), `.mp4` refusal, and the Export sheet's codec + 1.10–1.14 version pickers — 93 checks |

Latest results: all four transitions and all fade cases sit **at the noise baseline**
(Δ 1.2–4.4 vs. control 2.3–2.5), exports clean (`warnings(0)`).

---

## Architecture

```
┌───────────────────────────── main process ─────────────────────────────┐
│ EditorStore (single source of truth, undo/redo, autosave, .palmier)    │
│ MCP server (port 19789) ────┐                                          │
│ IPC 'tool:invoke' ────┴─► executeTool(name, args, source) ◄── one door │
│ Exporter: FFmpeg filtergraph builder + job runner                      │
│ palmier:// custom protocol (Range-capable media streaming, CORS *)     │
└──────────────┬───────────────────────────────────────┬─────────────────┘
               │ render:frame round-trip               │ palmier://file/…
┌──────────────▼──────────────── renderer (React) ─────▼─────────────────┐
│ compositor.ts — one code path for on-screen preview AND capture_frame  │
│ media.ts — <video>/<img> sources, frame-accurate seeks (+1 ms nudge)   │
│ Timeline / Inspector / Media panel                                     │
└────────────────────────────────────────────────────────────────────────┘
```

- **Preview and export share semantics, not code**: the compositor (JS per-pixel) defines the
  look; the exporter mirrors it filter-for-filter, and the diff scripts verify frame by frame.
- **Transitions** (`transitionOut` on a clip, settable via `set_clip_properties`):
  `crossDissolve`, `wipeLeft`, `wipeRight`, `dipToColor`. The window starts on the incoming
  clip's first frame — adjacent clips are pulled back by `lead` frames of head handle,
  overlapping clips fade over the overlap, gaps/zero handle degrade to a hard cut with a warning.
- **Fades** are alpha ramps on each layer, anchored at the transition window (fade-in) and the
  clip's own end (fade-out). The exporter uses FFmpeg's fast `fade` only when the ramp lands on
  whole ticks of the layer timebase; otherwise (e.g. dipToColor's half-window ramps) it walks the
  ramp with `geq`, whose `T` expression is a double — `fade` would quantize `st`/`d` to the
  nearest 1/30 tick and drift off the preview.

### Diagnostics

| Env var | Effect |
|---|---|
| `PALMIER_SHOT=1` | screenshots of the app window → `tmp/ui-NN.png`. 12 s after load it also *stages* the panels a static shot can't reach (selects a clip, opens **Index → Markers**, clicks a marker row, commits its Time field, walks the Captions/Audio/Media tabs, raises the timeline tab strip and opens a tab's context menu, then opens the **Export** sheet and steps Video → Timeline → Palmier Project, and finally closes the sheet and opens a media tile's context menu with its Move-to-Folder flyout, then the timeline's clip menu — Copy → Paste → Paste Settings on the pasted clip — and the empty-lane menu over a gap it creates by splitting and moving a clip — then it deselects so the **Project Settings** Inspector shows, opens its **Custom…** aspect sheet, presses **Add Text** in the toolbar and undoes it, then dispatches an Explorer-style file drop on the media browser — and, last, presses the
  preview's scrub strip, backs the playhead to 10 % of the timeline and maximizes the preview
  panel before Escape puts the workspace back, then opens a video track's keyframe lanes
  from its header ◆ — captures land at +0.6 s / +4 s / +8 s / +12 s / +15 s / +18 s / +21 s / +24 s / +31 s / +37 s / +42.7 s / +47.5 s / +49.5 s / +53 s / +56.5 s / +59 s / +63 s / +66 s / +70.5 s / +74.5 s / +95.8 s / +96.9 s / +98.7 s / +99.5 s / +100.5 s / +101.6 s / +102.7 s / +105.4 s / +109 s / +114 s / +129 s / +132 s / +136 s / +138.5 s / +141.1 s / +182 s / +205 s / +222 s, and DOM probes of the panel/menu, of the sheet, of the tile menu and of the timeline menus are logged as `[shot] dom …` / `[shot] export …` / `[shot] media …` / `[shot] tlmenu …` / `[shot] tlpaste …` / `[shot] tlundo …` / `[shot] tlempty …`, plus `[shot] projset …` / `[shot] projcustom …` / `[shot] addtext …` / `[shot] textrestore …` for the Project Settings rows, the Custom Aspect sheet's fields and resolution line, the new title's clip/track/selection receipt, and its undo, plus `[shot] preview …` for the
  scrub strip's frame readings, the focused panel, the single maximized panel left in the tree
  and its Escape restore, plus `[shot] wheel …` for the Option+scroll and pinch zooms and the
  frame each leaves under the cursor (sub-pixel drift, both scale clamps, the plain wheel left
  to the scroller, and the zoom/scroll restored), plus `[shot] dropzone …` (drop handler wired, `preventDefault` taken, and both path doors — Electron's `File.path` and `webUtils.getPathForFile` — reported for the payload File), and `[shot] tlwatch …` transition lines that record when each menu enters and leaves the DOM (they catch a capture that fired before the menu painted); the media-menu step also files the tile into a folder and clicks **Extract Audio** to exercise the flyout and that IPC end-to-end, and the timeline step pastes, splits and moves clips — every edit it makes is undone again, so the project is left as it was (a store change schedules a capture of its own; those are held off while staging runs, so they cannot take a staged capture's `ui-NN` slot or eat its 2.5 s throttle window); staging's last step also runs `[shot] layout …` — one structural read per `LayoutPreset`, a divider drag with the width it should write, the agent column arriving as split item 0, and a panel toggle, then `[shot] head` — the track header's strip, grip, buttons, zone line and column width, followed by a row-height drag, a grip reorder, the inline rename and a width drag, each released back where it started — — and `[shot] tabs` — the strip's reveal through the toolbar's toggle, a second timeline created from its `+`, the switch back, Tab and Shift+Tab walking the two open tabs, the inline rename opened and Escape-cancelled, the per-tab context menu (five items, `Delete Timeline` in danger red), the left `⋯` menu (Show All Tabs disabled, Close All Tabs live), a tab closed — the project keeps both timelines, because closing deletes nothing — and the strip hidden again, twelve checks all true and `unchanged: true`; then the **Help window** opens (one instance, 900 × 560, over IPC) on **Shortcuts** and is captured at +129 s (`ui-33`), switched to **MCP** and captured at +132 s (`ui-34`), then structurally probed as `[shot] help` at +133.5 s — both panes' tab labels, the Shortcuts pane read *after asking for it again* (eight group titles, `rows`/`off`, the legend, its first rows), the switch back (`afterSwitch`/`titleAfter`), the MCP pane's group titles, endpoint, four agent rows with `Install in Claude Desktop` reporting `[disabled]`, three copy buttons, the Manual setup disclosure closed then open with its four code blocks, and two chords answered by main (`chord: "save"` for Ctrl+S, `chordUnknown: null` for a chord no menu item claims) beside `[shot] helpkey ctrl+s -> save`; Help closes at +134 s and the editor is captured once more at +136 s (`ui-35`); the last beat presses the preview's scrub strip (frame readings logged as
  `[shot] preview`), fills the workspace with the preview panel and captures that at +138.5 s
  (`ui-36`) before Escape restores the tree; the wheel beat then starts at +140 s, zooms the
  timeline with Option+scroll and holds the scale it reached for its own capture at +141.1 s
  (`ui-37`); then the **keyframe** beat starts at +143 s — opens a video track's lanes from
  its header ◆, stamps two keyframes through the lane strip, steps them with ‹ ›, click-seeks
  from a diamond, slides one diamond and back, stamps and drops through the Inspector rail
  (reading its ◇ / ◆ glyphs), proves the animation-aware write by setting Opacity to 0.42 on
  a live keyframe, clears the track, runs the audio track's volume ◆ both ways, then reopens
  the lanes with the playhead on a keyframe, then frames the shot — 90 px on the
  preview/timeline divider, the lane block centered, the Inspector nudged to its Transform
  rail (the split goes back 2.5 s after the capture). Every doc assertion *polls* for its
  write instead of guessing a delay, so the beat ends at ~+151.4 s and can stretch on a busy
  machine — captured at +182 s (`ui-38`); then the **Home** beat — at +202 s the editor steps back to the project browser
  (`showHome()`), and at +203.5 s that window is probed as `[shot] home`: every sidebar row
  with the honest reason the two Google/update rows are disabled, the header and
  `My Projects` section, the card grid's count and relative dates, the new-project card only
  when the registry is empty, search filtering down to **No projects found** and clearing
  again (Escape collapses it), Select mode with its `Delete 1` capsule and **Done**, a card's
  context menu (four items) closed again, the refusal to delete the project that is open
  (`Close … before deleting.`), and the real confirm dialog read and **cancelled** with the
  grid unchanged behind it. The capture and the two steps after it are **chained to the
  probe's completion** rather than timed — the probe's own polling decides how long it takes
  — so `[shot] homeopen` (a card clicked, `clicked Smoke …`) and `[shot] homeroundtrip`
  (`editor=true home=false project=…`) always follow a Home window that is back where the
  probe left it, and Home is captured at ≈ +205 s (`ui-39`); then last, at +217 s, the **folder-browse** beat on the editor the card click
  raised — `[shot] folder {…}` walks create → stand in it (crumbs + count) → move an asset →
  rename by path → step up → double-click the tile → `FolderTileView`'s three-item menu,
  chained to that probe's completion the same way and captured at ≈ +222 s (`ui-40`), after
  which main puts the library back and files `[shot] folderrestored back=N folder=gone`;
  then main files `[shot] menuin preset=…` whenever the active preset changes (the View menu's radio group); the dev builds expose the store as `window.__palmierStore` for this). |
| `PALMIER_FFMPEG_GRAPH=1` | last export's full filtergraph → `Documents/Palmier Pro/export-tmp/filter-graph.txt` |
| `PALMIER_AGENT_SMOKE=1` | agent self-test on startup (fake local provider, restores chat state) → `[agent-smoke] PASS/FAIL` + `tmp/agent-panel.png` |

Log tags: `[tool]` every MCP/UI tool call, `[mcp]` server traffic, `[frame]` capture round-trips,
`[renderer]` forwarded renderer console, `[shot]` screenshots, `[notify]` system notifications
posted or skipped (and why). Uncaught errors and a watchdog are installed in both processes.

---

## Differences & limitations

**Port deviations**

- Swift/AVFoundation → FFmpeg (`ffmpeg-static`) for export; HTML5 `<video>` + canvas for preview.
  `capture_frame` round-trips to the renderer, exactly as the original needs an open window.
- The MCP server lives in the same process as the store (the original runs a separate service),
  which is what makes the shared undo history possible.
- The original has only single-sided fades; **clip-to-clip transitions are new in this port**
  (preview + export, verified against each other).
- *Agent*: Anthropic streaming matches the original's wire protocol; the OpenAI side uses
  chat-completions instead of the Responses API so any OpenAI-compatible server works, and the
  original's `output_config`/adaptive-thinking fields (unreleased API) are not sent.
- *Transcription*: Apple's on-device SpeechAnalyzer is macOS-only; this port runs Whisper via
  `@huggingface/transformers` (`Xenova/whisper-tiny.en` for English, `Xenova/whisper-tiny` for
  the other whisper languages, q8 on CPU). First use downloads the model (~40 MB) from
  huggingface.co; results are cached per file in `Documents\Palmier Pro\transcripts`. Whisper's
  native segments are not surfaced — segment rows are derived from word timestamps (pauses over
  1 s, 48-word runs, sentence punctuation), the same grouping `inspect_media` reports.
  `censorProfanity` masks a local English word list instead of Apple's
  `.etiquetteReplacements`.
- *Silence detection*: the original bundles Silero VAD; this port uses an energy VAD (a
  per-recording speech reference at the 90th percentile, −20 dB threshold) over the same 32 ms
  cells, feeding the exact `SilenceRemovalPlanner` port.
- *Transcript payloads*: always `transcriptionSource: 'local'` (this build carries no cloud
  tier or account) with an additive `model` key naming the ONNX model that produced the
  words; no diarization ships, so `speakers` never appears. `add_captions` transcribes whole
  files through the shared cache rather than the original's padded per-clip source range.
- *Beat detection*: the original ships a CoreML-only `BeatThis.mlmodelc`; this port runs an
  on-device DSP pipeline instead (spectral-flux onsets → autocorrelation tempo → snapped beat
  grid → downbeat phase). Verified against a 120 BPM click track (BPM 120.2, grid-exact beats).
- *Phase 2 UI*: markers, the Inspector speed control and the transition picker all commit
  through `manage_markers` / `set_clip_properties`, so a UI edit and an agent edit are the same
  undo step — the history label therefore reads `Add Marker (Agent)` etc. rather than the
  original's UI-only `Add Marker` / `Move Marker` / `Change Marker Duration` (the action name is
  fixed by the tool, not by the caller). The marker editor's Time / Duration fields are plain
  timecode inputs (`HH:MM:SS:FF`) without the original's click-and-drag scrubbing. The system
  export notification fires only for `agent`-source exports, exactly as `ExportQueue.swift`
  guards `source == .agent` (MCP and the in-app agent pass `agent`; the sheet passes `manual`)
  — but the in-app completion toast announces *every* finished export, agent and manual alike,
  whenever the sheet is closed (see *Export sheet* below). The
  `io.palmier.pro.notifications.enabled` toggle is ported as Settings ▸ General ▸ *Show
  notifications* (default on — the original's default), read at post time so flipping it
  takes effect immediately, with no restart. It gates the system notification only; the
  in-app completion toast is separate and always shows.
- *Blanks mean different things by caller*. The original's `droppingAutofilledBlanks` strips
  `null`/`""` before decoding tool args, because an LLM autofilling an optional field with a
  blank means "leave it alone". The original's UI never reaches that code (it mutates the view
  model directly), so since this port routes every edit through one door, `executeTool` applies
  the strip to `source: 'agent'` calls only. `manual` calls keep their blanks — that is what
  makes `transitionOut: null` (clear a transition) and `comment: ''` (clear a marker note)
  expressible from the UI.
- *No UI for `apply_layout`*: correct in the original too — `apply_layout` is an agent-only tool
  (the app's `Layout` menu is the *workspace* layout preset), so no UI is invented for it here.
- *Media panel*: the four sections of `MediaPanelView` (`Media` / `Index` / `Captions` /
  `Audio`) are all built — `Captions` is the full `CaptionTab` port: the generate bar
  (Language / Max words / Mask profanity / Generate through `add_captions`), the
  **Settings** fold (the original's Source/Settings split collapsed to one — this build has
  no provider mode, the engine is local — carrying the **Preview** switch as its header
  aside), the **Style** fold (the shared `TextStyleControls` with the caption **Position**
  row injected after Alignment exactly like the original's `afterAlignment` slot), the
  **Animation** fold (the two-section preset gallery with looping preview cells and the
  Highlight colour for per-word presets) and the generated cue list (click a cue to select
  it and seek). While Preview is on, the canvas draws the live sample through the caption
  overlay described in *Preview surface*; a successful generate flips the switch off and
  one undo removes every cue. Deviations inside it: the font menu lists the curated set of
  families Windows actually ships (no bundled fonts, so no **Featured** section), number
  fields commit by typing rather than click-and-drag scrub, and `fitToContent`'s refit has
  no trigger here exactly as it has none in `CaptionTab` (the tab's local style never reads
  the flag; `update_text` refits the box itself). Subtitle import is supported: a dropped
  `.srt`/`.vtt` (or its media tile) becomes a subtitle asset and its cues land through
  `add_captions`'s `subtitleMediaRef`; the **Media** section's tile grid,
  folder browse, menus and Create
  Matte are covered
  below, and the **Index** section is the port of `IndexTab` — Transcript and
  Markers browsers over `get_transcript` and the timeline's markers. Marker rows commit through
  `manage_markers` (colour, Time, Duration, status, comment, delete) and clicking one selects it
  and seeks the playhead, matching `MarkerBrowser.swift`. Deviations inside it: the thumbnail is
  52 px tall rather than `markerIndexThumbnailHeight`'s 62 (the 264 px column can't fit the
  original's single-line Time/Duration/status/delete cluster at 62, so that cluster sits on its
  own line), thumbnails are composited through the *shared* preview `<video>` elements and are
  therefore queued, cached per `(timelineId, frame)` and skipped while the preview plays, and
  field edits commit on blur/Enter instead of the original's click-and-drag scrubbing. Marker
  thumbnails render black for frames past the last clip, which is the correct composite.
  The Audio section's Silence block drives `remove_silence`; its **Music** and **Speakers**
  blocks say plainly that this build ships neither music generation nor diarized cloud
  transcripts rather than faking a catalog.
- *Caption animations — the original's 8 presets plus 8 port additions*: the Animation
  fold's gallery is the whole set in two groups — the original's Off / Pop In / Slide Up /
  Typewriter / Word Reveal / Word Slide / Highlight / Highlight Block, then this port's
  additions: per-line Fade In and Zoom In, and per-word Word Fade / Word Pop / Word Rise /
  Word Bounce / Word Wave / Word Spin. `WordState` gained optional `scale` and `rotate`
  (degrees; identity when absent, so the original eight render exactly as before), every
  preset carries a static worst-case motion envelope (`PRESET_FIT`) that `fitCanvasToInk`
  reserves — so no frame of a settling word can clip at a canvas edge — and word positions
  are anchored to each line's own width and divided back out of the scaled canvas frame
  (static-vs-settled rasters match pixel-exactly at widthScale 1.5 and 0.8, center/left/
  right). The presets reach the MCP surface too: `add_captions`/`update_text` accept all
  16 values in the `animation` enum, and per-word stagger timing stays user-adjustable
  (`perWordFrames`). Like the original eight, the additions are preview-only — the FFmpeg
  exporter skips text animation and says so in one aggregated, counted warning shown
  **before** the render starts (see *Export approximations* below) — and `node tmp/anim-e2e.mjs`
  covers parity, envelopes, the 16-cell gallery and live motion.
- *Project settings & Add Text*: with nothing selected the Inspector is the original's
  `projectMetadataContent` — a header carrying `formatDuration(totalFrames / fps)`, then the
  **Canvas** rows for Resolution (`QualityPreset`: 720p / 1080p / 2K / 4K, matched on the
  short edge, with a separator and **Custom…** beneath them — the free-pixel-dimensions
  picker), Frame Rate (24 / 25 / 30 / 50 / 60) and Aspect Ratio (`AspectPreset`: 16:9,
  9:14, 9:16, 1:1, 4:3, 2.4:1, plus Custom…), each committing through `set_project_settings`.
  The **Custom Resolution** sheet takes two whole-number pixel fields under three guards —
  `Resolution must be at least 2 × 2 pixels.`, `Resolution must not exceed 8192 pixels on
  either edge.` and `Use two whole numbers of pixels, such as 1920 × 1080.` (so `abc` and
  `1920.5` are refused) with Apply disabled while invalid, previews the resulting ratio
  live (`Aspect 64:27`), and on Apply writes the exact dimensions with each odd edge
  rounded up to even (1279 × 721 → 1280 × 722) before closing; `node tmp/customres-e2e.mjs`
  walks every branch (screenshot `tmp/ui-87-customres-sheet.png`).
  `CustomAspectRatioSheet` is ported field for field: ratio inputs seeded from
  `displayLabel`, the live "Resolution W × H" line, the original's three `AspectRatioError`
  messages, short edge preserved, long edge rounded to an even pixel, the 8192 px ceiling,
  and Apply disabled until the ratio actually changes. The toolbar's **T** runs
  `EditorViewModel.addTextClip`: 3 s (`Defaults.textDurationSeconds`) of "Text" at the
  playhead, opening a fresh top video track and selecting the clip. Deviations: the three
  rows are native `<select>` menus, so the live value *is* the selected option and the menu
  highlights the matching preset where the original draws a checkmark beside it (the row
  shows the live value either way); aspect presets apply their exact canvas, which is the
  original's behaviour, so `set_project_settings`'s short-edge-preserving `aspectRatio`
  form is not used from here; and the history label reads `Add Text (Agent)` (see *Phase 2
  UI* — the action name belongs to the tool, not the caller).
- *Dragging files in*: a drop from Explorer over the media browser imports every file
  through `import_media` (one call, one undo step per file), and a drop on a timeline lane
  imports first and then places the clip at the drop frame with `add_clips` — the original's
  `TimelineView` `fileURL` drag. A browser drag carries no URI, so the absolute path comes
  from Electron's `File.path` (present on this build's Electron 31, *removed in 32*) with
  `webUtils.getPathForFile` as the second door; when neither yields a path — an internal
  tile drag, or a payload this renderer may not read — the panel says "Could not read the
  dropped file path." instead of importing nothing. A real OS drag cannot be automated in
  the harness, so staging dispatches an Explorer-style drop instead: `[shot] dropzone …`
  reports the handler wired, `preventDefault` taken, both path doors for the payload file,
  and the capture shows the honest toast.
- *Timeline management*: the original's timeline commands (`TimelineTabBar.swift`,
  `MediaTab+Grids.swift`) map onto tools already in the surface — New and Duplicate are
  `create_timeline` (Duplicate passes `from`), Rename is `organize_media`'s `renames` and
  Delete is its `deletes`, and switching is `set_active_timeline`. They now hang off the tab
  strip where `TimelineTabBar` puts them — **+** creates, a double-click renames in place,
  and the per-tab context menu carries Rename / Duplicate / Close Tab / Close Other Tabs /
  Delete Timeline (they stood on a ⋯ menu beside a switcher before this port had a tab strip).
  Rename/Delete
  are one undo step each, and Delete is disabled while the project holds its only timeline
  (the tool refuses that case anyway). *Which tabs are open* is the one thing no tool
  touches: `closeTimelineTab` registers no undo in the original either, so it rides this
  port's own `timeline:tabs` channel and the surface stays at 50.
- *Export sheet*: `ExportView.swift` is ported as the sheet behind the toolbar **Export**
  button (`Ctrl+E`, the original's `⌘E`): destination (Video / Timeline / Palmier Project),
  codec, file type, resolution, frame rate, the XMEML / FCPXML cards with their summaries and
  compatibility lines, the Palmier package summary (missing-media warning + size estimate),
  the save dialog, the duration/size summary bar, and the Export Queue pane (timestamp,
  status icon, progress, cancel / reveal / dismiss, Clear Finished). It submits through
  `export_project`, so a click and an MCP request queue identical jobs, and it reads the same
  `ExportQueue` the tool reads — the rows just carry two extra fields Swift's sheet gets
  in-process (`createdAt`, `source`); `manage_exports` output itself is unchanged. The
  **FCPXML version picker** offers Swift's 1.10–1.14 allow-list (default 1.10) and passes it
  through `export_project`'s `fcpxmlVersion`; only the document's `version` attribute changes.
  **HEVC 10-bit HDR** encodes Main10 BT.2020 HLG into QuickTime (`.mov`). Deviation: the
  original drives VideoToolbox through AVAssetWriter (`HDRVideoExporter`), which this port
  does not have, so the same SDR BT.709 → BT.2020 HLG conversion runs through FFmpeg's
  `zscale` (BT.2408's ~203-nit mapping for SDR white) and `libx265`; the pixels are converted
  rather than merely relabelled, but encoder rate control and grain handling differ from
  VideoToolbox's. Completion is announced by a **top-right notification toast**
  for *every* export — `manual` and `agent` — while the sheet is closed: it appears for a few
  seconds, then goes (the original posts the system notification for `agent` jobs only, which
  this port keeps; the in-app toast is the addition, because a long MCP export finishes while
  the user is elsewhere). The toast carries a **Show warnings** action that opens the queue
  with that job's warnings expanded, and each queue row expands its warning texts inline —
  failed rows show their reason there too — so a warning count is never a dead end. There is
  no persistent toolbar status chip; nothing stays parked in the toolbar.
- *Media panel — tile grid*: the Media section renders `MediaTab`'s `ThumbnailGrid` as tiles
  rather than rows — 16:9 thumbnails, radius 6, `AppTheme.Spacing.md` = 10 px gutters inside
  20 px outer padding, `cols = max(1, floor((usable + spacing) / (thumb + spacing)))` and
  `tileWidth = max(thumb, (usable - (cols - 1) * spacing) / cols)` so a narrow panel never draws
  a tile thinner than its preset. Thumbnail size comes from the grid button's menu — Small 80,
  Medium 110, Large 150, Extra Large 200 (default 80) — and each thumb resolves through the
  `palmier://` protocol: the video's first frame (`<video preload="metadata" muted>`), an `<img>`
  for stills, an icon tile otherwise, and a "Media Offline" plate when nothing resolves. Tiles
  carry the original's badges — the AI tag when the asset was a generation input, a translucent
  duration capsule bottom-right (mono 8 px, margin 4), a 2 px capsule under the thumb when the
  asset is already on the timeline — plus a middle-truncated name row (double-click renames
  inline). **Multi-selection** follows `MediaPanelSelectionMode`: a plain click replaces, **Ctrl**
  toggles, **Shift** takes the range from the anchor, and a drag from empty grid space draws a
  marquee (3 px minimum, clears the selection unless Shift was held, then prunes the selection
  anchor) — so the tile menu, the header ⋯ menu and every multi-id action act on all of it.
  Deviations: the selection ring is the app accent `#5b8cff` where the original draws a
  near-white `Accent.primary`; on-timeline capsules use the port's clip *foreground* tints (the
  `.tl-clip.type-*` backgrounds are too dark at 2 px); the hover actions add this port's
  *Add at playhead* `+` beside the original's *Add to chat*; Reveal opens one Explorer window per
  file; a tile drags as a single id rather than the selection; and *Organize with Agent* is gated
  on a configured provider key (`keyHint` / `baseUrl`), this port's stand-in for the original's
  `AccountService.isMisconfigured`.
- *Media panel — folder browse*: `MediaTab`'s folder view (the default; **Flat** and **Grouped** are in too, see the display-controls entry below) is in. A
  **context row** sits under the display controls — 20 px, `Library › … › leaf` chips (10 px,
  a 9 px chevron between them, the leaf semibold and primary, each chip a button *and* a drop
  target) with `N items` right-aligned — and under it the grid lists **subfolders first**
  (case-insensitive name), then the folder's timelines, then its assets —
  `MediaTab.cellView(for:)`'s cell order. A folder is a tile in
  the same 16:9 window: the glyph on a `white 0.04` fill, a child-count capsule top-right
  (mono 9 px on black 0.55, `999+` past 999), the same name row, the same 2 px selection ring.
  **Double-click drills in**; the chips and **Ctrl+↑** (the original's `⌘↑`, gated on
  `focusedPanel === 'media'`, the port's stand-in for `isFirstResponder`) step up and stop at
  Library; an empty folder draws nothing — the "No media yet" plate belongs to an empty
  library (no assets *and* no folders), and a search that misses says so inside the
  results view instead. The tile's context menu is `FolderTileView`'s
  three items (**Open / Rename / Delete**), the rename is the inline field addressed by the
  folder's *path* (`organize_media` never takes a folder id), and Delete cascades exactly as
  that tool does — contents go with the folder, one undo brings the lot back. Folders drag as
  `application/x-palmier-folder` and accept that payload or a tile's, highlighted with the
  accent at 0.80 (`MediaFolderDropTarget`), on a tile or on a breadcrumb chip — the Library
  chip means "back to the root". **New Folder** creates *in the folder being browsed* and
  arms its inline field with the path it asked for; **Move to Folder ▸ New Folder** does the
  same for the ids being dragged; imports land where you are browsing too, because the panel
  passes the current folder's path as `import_media`'s `folder` key. Selection follows
  `mediaPanelOrderedItemIds`: folders and timelines are items, so a Shift range and the
  marquee span them. Search spans the whole library, as `MediaTab+Search.swift` does.
  Deviations: the browse position lives in the store (`currentFolderId`) rather than
  `MediaTab`'s `@State`, so `Ctrl+↑` can reach it from the key handler and a section switch
  keeps it; and the footer counts the grid's tiles (timelines
  included) while the context row counts the folder's contents (subfolders too). Under
  `PALMIER_SHOT=1` the `[shot] folder …` probe walks all
  of it and `[shot] folderrestored …` reports main putting the library back afterwards —
  capture `ui-40`.
- *Media panel — view modes, sort, filter, keyboard*: the display controls are
  `MediaTab.displayControls` — one menu whose **View** section picks **Folders** (default),
  **Flat** or **Grouped** above the thumbnail sizes. **Flat** lists every timeline and asset
  in the library with no folder tiles; **Grouped** stacks `groupedGridView` sections — the
  Library root only when it has cells, then every folder by full path (parents before
  children, siblings clustered; an empty folder still draws its section and says *Empty*) —
  each with a collapse chevron, the path (parents dimmed, leaf as the title) and a count. A
  folder title opens that folder, and the Library chip (or **Ctrl+Up**) restores the
  flat/grouped mode through `folderReturnViewMode`. A section is also a drop target
  (`groupedSection`'s `.onDrop`): app payloads move into its folder and Explorer files
  import there, with the same accent highlight as a folder tile. The **Sort** menu is
  `SortMode.allCases` — Date Added (the manifest order; the `.palmier` entry has no
  `createdAt`), Name (case-insensitive ascending), Duration (descending) and Type (raw
  string ascending, so audio < image < subtitle < video). The **Filter** menu is
  `filterableTypes` (Video/Audio/Image/Subtitle, multi-toggle) plus AI Generated and Clear
  Filters; the icon turns accent while anything is active, and filters apply to the counts,
  the folder grid, Flat/Grouped and search results alike. The keyboard set is
  `EditorWindowController`'s: Left/Right/Up/Down walk `mediaPanelOrderedItemIds` by the
  measured column count (folders and timelines included; Left/Up start at the last item, an
  asset selection previews it and scrolls into view), Enter opens a lone selected folder,
  and Ctrl+A takes every visible panel item instead of the timeline's Select All. All of it
  is gated on `focusedPanel === 'media'`, and while the panel is focused the arrows never
  step frames or move the playhead. Naming a panel with a pointer press also drops the other
  panel's selection, as `EditorWindowController.handlePanelFocus` does.
- *Media panel — header ⋯ menu, empty-space menu, Create Matte*: the header **⋯** menu and the
  menu on empty grid space are the original's — **New Folder** (unique name, created in the
  folder being browsed with its inline field armed, through `organize_media`'s
  `createFolders`), **Import Media…** (open-directory picker, `project.json` required) and
  **Organize with Agent**, disabled with an honest title when no provider is configured or the
  library is empty. **Create Matte** is fully local like the original's
  `Matte.png(hex:width:height:)`: a colour plus one of the seven aspects (Project, 16:9, 9:16,
  1:1, 4:3, 9:14 and 2.4:1 read as 24:10), the size scaled from the short edge and floored to
  even dimensions, then a solid PNG written as `matte-<8 hex>.png` under
  `Documents\Palmier Pro\mattes` by a UI-only IPC (`media:createMatte` — no MCP tool, so the
  surface stays at 50) and imported with `import_media`, which puts it in the shared undo history
  like any other import. The name is `Matte — <w>x<h>` for the project aspect and
  `Matte — <aspect>` otherwise. Deviations: the colour field is a native colour input rather than
  the original's `ColorField` swatch control, and the sheet is a fixed-width modal (the
  original's `Matte.sheetWidth`).
- *Media panel — timeline tiles*: the grid's third cell kind (`MediaCell.kind.timeline`)
  is in — `TimelineTileView` on the same scaffold as every other tile. The artwork is the
  first video/image clip's own asset on a *video* track (rendered through the ordinary
  `TileThumb`, so a video poster is its first frame where the original shows a baked
  `asset.thumbnail`), with the `film.stack` type badge top-leading **only when there is a
  poster** (`MediaOverlay`: white 80 %, full white on the active timeline) and a `film.stack`
  placeholder on the subtle fill when there is none; the duration capsule
  (`formatMediaTileDuration`) shows whenever the timeline has frames, the name row carries
  the accent **active dot**, and double-clicking the name renames inline through
  `organize_media`. Tiles sort between folders and assets, join the selection (a
  `data-timeline` cell the marquee and Shift ranges walk), follow the search's name filter,
  and count in the context row, the folder badges and the footer. **Double-click opens**
  (`set_active_timeline`, then the tab bar's switch: pause, activate, drop the selection and
  restore that timeline's saved playhead/zoom/scroll). The context menu is the original's **Open / Rename / Duplicate / ─ / Delete**,
  Delete disabled while this is the only timeline — Rename is `organize_media` by bare id,
  Duplicate is `create_timeline {from}` and Delete is `organize_media {deletes}`, both
  undoable (the tool refuses the last timeline). A tile drags as
  `application/x-palmier-timeline`, which folders and breadcrumb chips accept for a move
  while the timeline pane's asset drop ignores it — the original's `palmier-timeline://`
  string has no drop consumer either. Deviations: `Duplicate` switches to the copy because
  the port's `create_timeline` does, and the cell key is the bare timeline id where the
  original prefixes `timeline-`.
- *Media panel — search results*: a non-empty query swaps the grid for `MediaTab+Search`'s
  sectioned view — `momentHeader` title rows (section icon, semibold title, monospaced
  count, 12 px/6 px padding; a chevron only where the section can collapse) over
  **Spoken / Timelines / Files**, in that order, **Moments** being the one part still open
  (it needs the frame-level visual embedding backend listed above, so it never has hits
  here — the original hides an empty section too). **Spoken** is honest: the same
  debounced 250 ms `scheduleMomentSearch` runs through the shared `search_media` tool at
  spoken scope (subtitle files and stored transcripts — no on-device model), and each hit
  is a full-width row with the frame at the hit's start (a `<video>` seeks itself once
  metadata lands; non-video hits keep the black plate with the type icon), the transcript
  excerpt clamped to three lines, `name · timecode` underneath, the 2 px accent selection
  border, and a click that selects like any tile. Rows **drag their segment**: the payload
  carries both the plain asset id (folders still accept a move) and
  `application/x-palmier-media-segment` `{id, source:[start, end]}` in seconds, and the
  timeline's drop folds it into `add_clips`' `source` so exactly the matched range lands.
  **Timelines** shows the same timeline tile as the grid, **Files** the same asset cell
  (this build's full tile chrome rather than the original's plainer `fileCard`), and a
  query that misses everything says `No matches for “…”` instead of the empty-library
  plate — `showsEmptyState` was re-aligned to the original meanwhile (no assets *and* no
  folders, outranking a search; plate text the original's "No media yet / Drop files here
  or import from disk"). `searchOrderedItemIds`' order (deduped, a collapsed section
  contributing nothing) feeds the selection walk and the marquee, selection now survives
  the query for whatever keeps matching as in the original, the context count is
  `currentFolderItemCount` — the *folder's* subfolders/timelines/assets, name-filtered —
  while the results themselves span the library, and search cells use `resultsGrid`'s
  adaptive `thumbnailSize × 1.4` minimum. Clicking a hit opens the asset preview tab at the
  hit's source frame (`selectSearchHit(atSourceFrame:)`), exactly as an ordinary tile click
  does; deviations: non-video spoken hits carry the type icon rather than a bare black frame;
  and file cards drag plain assets (like the original's `dragPayload(for:)`), only spoken
  rows carry a segment.
- *Media tile context menu*: `AssetThumbnailView.contextMenuItems` is reproduced item for item —
  **Move to Folder** (a flyout: New Folder → `organize_media`'s `createFolders` + `moves`;
  Library and one row per folder, addressed by folder *path* because this tool never uses folder
  ids), **Rename**, **AI Edit**, **Extract Audio**, Reveal in Explorer, Copy Path, Delete.
  Deviations: the flyout lists each folder's full path rather than its name (nested folders would
  otherwise be indistinguishable in a flyout with no room for a tree), "New Folder" gets
  a unique name (`New Folder 2`, …) since `createFolders` is ensure-exist while the original just
  appends another literal `New Folder`, and it creates the folder *where you are browsing*, with
  the original's post-create inline rename landing on the new tile (see *folder browse* above).
  **AI Edit** is shown *disabled* with an
  explanatory tooltip: the original renders exactly that when the account can't generate, which in
  this build is always (generation is an honest stub). **Extract Audio** has no MCP tool in the
  original either, so it is a UI-only IPC: ffmpeg writes `<name> (audio).m4a` under
  `Documents\Palmier Pro\extracted` and the panel imports it with the ordinary `import_media`
  tool, so the new asset lands in the shared undo history. **Relink…** is *not* ported — it only
  appears for assets whose file has gone missing, and this build has no offline-asset state
  (nothing watches the disk), so the item would be unreachable; restoring a path means
  re-importing the file. The original also drives multi-selection through this menu (it moves,
  reveals, copies and extracts for every selected tile), and the grid above now supplies exactly
  that selection: the menu acts on all of it, while **Rename** and **AI Edit** appear only when a
  single tile is targeted, as the original gates them.
- *Timeline context menu*: `TimelineView.menu(for:)` and `TimelineView.emptyAreaMenu` are ported
  for everything this build can act on. On a clip: **Select Forward on Track / on All Tracks**
  (selection only — `startFrame >= anchor`, expanded to link groups, exactly like
  `EditorViewModel.selectForward`), **Copy** (a renderer-side clipboard holding frozen clips with
  the original's track/frame offsets from the anchor), **Paste**, **Paste Settings**, **Link /
  Unlink** (`manage_clip_links`, offered when `linkTargets`/`unlinkTargets` are), **Add to Chat**,
  **Open Timeline** (`set_active_timeline`, only for `mediaType: "sequence"`), **Synchronize ▸**
  Auto/Audio/Timecode (`sync_clips`, reference and targets ranked as `syncSelection()` does) and
  **Switch Angle ▸** + **Ungroup Multicam** (`change_cam` / `manage_multicam`). On a bare lane:
  **Paste**, **Ripple Delete Gap** (`ripple_delete_ranges`, for a span `hitTestGap` would find)
  and **Create AI Transition**. Deviations:
  - **Paste** rides a UI-only IPC (`timeline:pasteClips`) rather than an MCP tool — the original
    has none either — and runs as one undo step: destination regions are overwritten first, then
    every clone gets a fresh clip id, link/caption groups are remapped consistently (a copied
    group of one lands unlinked), multicam stamps are dropped, and a nest that would put this
    timeline inside itself is refused instead of placed. A track emptied by an overwrite stays
    in place here; the original's paste prunes empty tracks.
  - *Left out, because this build has neither the model nor the tool*: **Create Nested
    Timeline**, **Decompose Nested Timeline**, **Swap Media**, **Save as Media**, **Save as
    Audio** (clip-level siblings of the media tile's Extract Audio — the original trims to the
    clip's source range and bakes trims and speed), **Detect/Redetect Beats** with **Mark Beats**
    (this port keeps no beat cache in the document and draws no waveform ticks, so
    `detect_beats` stays an agent tool), **Layout ▸** (`change_cam`'s layout mode needs
    per-slot angles and there is no layout picker in this UI), the timeline **range** items
    except **Clear Range** (the ruler selects a range now; Add Range to Chat, Save Range as
    Media and Switch Angle in Range are not ported), the keyframe-lane and fade-handle menus (the interpolation context menu
    is not ported — a lane has no right-click, the browser's own menu shows — and no lane
    draws fade handles), and **Remove Dead Air**. (**Close Tab / Close Other Tabs** sat in
    this list until the tab strip existed: they are on its per-tab menu now, which is where
    `TimelineTabBar.swift` defines them.) **AI Edit** is present but disabled with the
    same tooltip as the media tile's, since generation is an honest stub here.
  - **Paste Settings** calls `copy_clip_settings` against the live source clip instead of a
    frozen settings snapshot, so it disappears once that clip is gone (the original still works
    from its snapshot). It appears under the same conditions as Swift: exactly one clip of that
    media type in the clipboard and at least one other selected clip able to take it.
  - **Switch Mic** (audio multicam clips) is not offered — this port's `change_cam` rewrites the
    program video over a frame range and never re-sources an audio clip the way
    `MulticamEngine.rewrite` does.
  - **Add to Chat** inserts plain `@label-track-timecode` tokens (`smoke-V2-00:00:01:00`, labels
    compacted to 24 characters) into the composer, pruned when you delete them, and opens the
    panel. The original also registers a structured `AgentMention` carrying the `clipId`; here
    the token is text the model reads, with no mention registry behind it.
  - There is deliberately no clip **Delete**/**Split** entry: the original's context menu has
    neither (toolbar and keyboard own those, and both are ported).

- *Menu bar, tool cluster, and the key table*: `MainMenu.swift` (Palmier Pro / File / Edit),
  `ToolbarView.swift`'s tool cluster, and `EditorWindowController`'s key table are in. Deviations:
  - **Shortcut hints print inside each menu item's label** (`Split at Playhead  Ctrl+K`) instead
    of Swift's right-aligned `keyEquivalent` column, and no item carries an `accelerator`: the
    renderer owns every shortcut behind one focus guard (the original's `isTextInputFocused`
    bail), so nothing double-fires and no menu accelerator can steal a key from a text field.
    The cost is that the hint is part of the label text rather than its own column.
  - **Help** opens the Help window (see its own bullet below); **Check for Updates…** is
    omitted because this build has no updater. **About** opens a native
    `dialog.showMessageBox`; **Quit** round-trips through the renderer as a `MenuActionId`, so it
    leaves by the same path as everything else.
  - *Help window* (`HelpView` / `HelpWindowController`): a second, single-instance 900 × 560
    window (min 820 × 520, centred, plain Windows titlebar instead of the original's
    translucent one) that loads the same bundle with `?win=help` and swaps its two panes over
    IPC — `help:show` with a remount key, the way Swift replaces the controller's `rootView`.
    **Keyboard Shortcuts  Ctrl+Shift+/** and **MCP Instructions** open it on that pane (also
    reachable as `?` / `/` from the editor); **Tutorial** and **Send Feedback…** are disabled
    with the reason in a tooltip — the tour is not ported, and feedback posted through the
    account backend this build does not have. Deviations: the Help menu carries no `id`s, so
    its labels never join the chord table; inside the window the shortcuts table keeps every
    original row — all of them are bound now, so it carries no grey rows and no legend —
    and adds a **This build** group (S / Ctrl+Y / Ctrl+Shift+/) and a footnote for T, M
    and Tab, which are bound but never appeared in the original's table; **Install in Claude
    Desktop** is disabled because no `.mcpb` ships here; and the four agent tiles use a
    generic SVG instead of the original's PNG logos. The Help window has no store, so a key
    pressed in it is sent to main as the *printed hint* parses it (`Save  Ctrl+S` → `save`)
    and main answers with the menu action that claims it — `Ctrl+Shift+/` is answered
    locally, and a chord nothing claims comes back `null`. Electron's application menu is
    per-window on Windows, so the new window is handed the same built menu instance.
  - *File* goes through the one door every other edit uses: **New**/**Open** are `manage_project`
    (`create`/`open`), **Open…** is a folder picker that validates `project.json` (a `.palmier`
    package *is* a folder), **Save** is `flushSave()` falling back to Save As, and **Save As** is
    `saveAsProject`. Labels keep Swift's ellipses; there is no recent-documents list.
  - *Razor* is a tool mode, not just the toolbar's Split button: one click cuts at the snapped
    frame — a single `split_clips` undo step, with no selection change — and the guide line it
    draws is the same `snapTo` the cut uses (clip edges, markers, playhead, second boundaries).
  - *Trim* is the original's **slip**, not a ripple trim: dragging the body moves in and out
    together (a positive delta reveals earlier material), headroom comes from the clip's own
    trims, and image/text clips plus multicam members are ineligible — a multicam body drag is
    refused with an honest toast rather than slipping one angle out of sync. Link partners are
    re-targeted with their own `set_clip_properties`, so a linked slip is **one undo step per
    partner** where Swift batches a whole `trimClips` into one `undo.perform`. While the drag is
    out the viewer's **two-up** takes the canvas (see *Preview surface* below) and the
    frame-count badge (`+10f`) keeps the delta visible on the clip itself.
  - *Shift+dragging a trim edge* is the ripple trim (`rippleTrimClip` /
    `planRippleTrim`): the dragged clip, its linked partners and any multicam angles
    sharing that edge resize together, the shared delta is capped by each target's source
    headroom, `duration - 1` and the tightest sync-locked left room (a clamp reports its
    obstacle), followers starting at or after the target's old end shift by the same
    delta, markers open on growth and close on shrink, and the whole gesture is one
    **Ripple Trim** undo. It rides this port's own `timeline:rippleTrim` channel - the
    original has no MCP tool for it either - so the surface stays at 50. Deviation:
    Swift previews the shifted neighbours live under the drag (`rippleShiftByClip`); here
    the edge previews as a plain trim and the ripple lands on release.
  - *Ctrl+dragging media* is the ripple insert (`placeDroppedAssets(ripple:)` →
    `rippleInsertClips`, through `insert_clips`): it opens a gap at the snapped frame on
    the hovered lane when its type fits, otherwise the first compatible lane, pushing the
    target and every sync-locked track and rippling markers in one undo. If the timeline
    has no compatible lane it falls back to `add_clips`, which can create one. A mixed
    visual+audio file drop inserts the two groups separately (visual first), mirroring
    Swift's `placeDroppedAssets`, so it can be two history entries.
  - *Ripple Timeline Markers* is a persisted preference (`settings.editor.rippleTimelineMarkers`,
    default on) checked inside `rippleMarkersOpen/Close` rather than a tool argument — the MCP
    surface stays at 50 tools — and mirrored into the renderer so the menu checkmark and the
    toolbar chevron menu read the same setting.
  - *Ripple Delete* and *Trim to Playhead* keep Swift's geometry but not its undo granularity:
    ripple delete issues one `ripple_delete_ranges` per track (one history entry per track,
    stopped by a 64-pass guard if a range ever refuses to clear), and Trim Start/End to Playhead
    is a `move_clips` + `set_clip_properties` pair because this schema can only place
    `startFrame` by moving — two entries where Swift records one "Trim Clip". The geometry is
    `trimClipInternal` exactly: the trimmed edge lands on the playhead, the far edge does not
    move.
  - *Escape* runs `EditorWindowController` case 53's tail in Swift's order: **chroma key
    sampling** is cancelled first (that state exists now — see *Preview surface*), then
    **crop editing** is left — then a maximized panel
    is restored — and that step returns on its own, leaving the selection alone — then
    the clip drag (and with it the slip badge) and the marker drag are cancelled, then the
    clip selection, the marker selection and the marker editor are cleared, then the tool back
    to Pointer, and the timeline range clears with them. This build has none of the other
    cases' states to cancel (media swap, expanded search).
  - *Keys*: **I**/**O** mark the timeline range at the playhead (`markTimelineRangeStart/End`),
    the ruler supports Shift-drag selection and edge drags, and a valid range becomes the
    duration of the next marker (**M**). **Enter** opens a lone selected media folder (folder
    tiles join the multi-selection, and a double-click on a name starts the inline rename);
    after that it leaves crop editing, and it commits the inline fields it can — the track
    header's and the tab strip's. **Tab** is bound now that the strip exists:
    it walks the open timeline tabs the way `selectAdjacentOpenTimeline` does, gated on focus
    inside the timeline pane — this build's stand-in for `focusedPanel == .timeline` — and on
    two or more open tabs, so with one tab open, or anywhere else, the
    browser's focus loop keeps the key exactly as AppKit's does when `adjacentId` comes back
    nil. Tab's preview-tab half is wired through `focusedPanel == .preview`; the media panel
    has no Tab binding in `EditorWindowController` either, so a focused media panel leaves
    the key to the browser's focus loop.
    Extras this port adds: plain **S** splits at the playhead,
    **Ctrl+Y** redoes (Ctrl+Shift+Z is bound too), **Ctrl+A** is *Select All Clips*, or the
    media panel's items when that panel is focused — Swift's
    ⌘A is `NSText.selectAll` riding the responder chain (a focused field or the media panel), not
    a timeline-wide clip select — and **Ctrl+Shift+/** (also `?` and `/`, outside a text field)
    opens the Help window on Shortcuts, the `?` the original's Help menu carries.
  - **\`** is bound (it was grey in the first pass): it maximizes `focusedPanel` — the panel the
    last pointer press named — and a second press, or **Escape**'s first step, puts the tree
    back. The View menu's **Maximize Focused Panel  \`** is a checkbox over that same state:
    checked while maximized, enabled only while a panel *could* be (the agent column never can),
    so it reads grey until something has been pressed.
  - The **zoom cluster** sits in the toolbar where `ToolbarView.swift` puts it (− slider +,
    ×1.25 per press via `Zoom.toolbarStepFactor`), with the slider mapped **exponentially** over
    `[minZoomScale, Zoom.max]` — the same `exp`/`log` pair SwiftUI's `Slider` was fed — and
    `minZoomScale = max(Zoom.min, min(Zoom.max, 8 / displayFrames))`, so a frame never drops
    under 8 px wide and the buttons stop at 0.05 / 40. One deviation: Swift returns `Zoom.max`
    for a timeline with no content, which pins a fresh project's slider hard right and disables
    zoom out; this port keeps the ordinary floor there so the controls stay usable.
  - The **native menu bar cannot be photographed** (`capturePage` only sees the web contents), so
    under `PALMIER_SHOT=1` it reports itself: `[shot] menuBar File: …` lists every label and
    checkmark, `[shot] menuState …` logs enablement on each change, and `[shot] ripplemenu`,
    `razor`, `razorsplit`, `sliptrim`, `slipdrag`, `sliprestore`, `keys`, `ripplekey`,
    `deletekey`, `layout`, `preview` and `wheel` are the renderer probes behind the toolbar
    menus, tool modes, key table, workspace, preview surface and timeline wheel gestures. The staged captures `ui-18`…`ui-22` show
    the ripple menu open, the Razor guide, the cut it makes, the slip mid-drag (badge on the
    clip, two-up on the canvas), and the timeline restored to baseline;
    `ui-23`…`ui-25` show the Media preset mid-drag, the Vertical preset with the agent column,
    and the workspace back on Default, and `ui-37` the zoomed timeline of `[shot] wheel`.

- *View menu and workspace*: `MainMenu.swift`'s View menu, `WorkspaceLayout.swift`'s three
  `LayoutPreset` trees, and the divider handles `EditorView.swift` draws via
  `PanelDividerSplitView` / `PaddedDividerSplitViewController` are in. Deviations:
  - **Maximize Focused Panel is live**: `focusedPanel`/`maximizedPanel` are store state now,
    a pointer press names the panel (`.panel-focused` carries Swift's 1 px focus ring while
    `maximizedPanel` is set), and the workspace swaps to `MaximizedBody` — one leaf of the
    preset root, dividers and siblings gone — exactly where `applyMaximize` lands.
    **Enter Full Screen** is main-side
    `BrowserWindow.setFullScreen` — the menu item and Ctrl+F land on the same toggle.
  - The **toolbar lives inside the timeline pane**, which is where `TimelinePaneView` puts
    `ToolbarView`: it spans the timeline's column (full width under Default, the right column
    under Media, the left one under Vertical) rather than the window, so panels run to the top
    of the window the way the original's do.
  - The **agent column is leftmost and full height** — split item 0 of `editor.root`, exactly
    where `buildLayout` adds it (this port previously put it on the right).
  - Split frames are `settings.editor.layoutSizes`, one key per divider (the table on `SPLIT_KEYS`
    names each one against AppKit's autosave). AppKit records a divider's *offset* from the
    leading edge and exposes no query API at all; the port records the size each divider sets,
    applies `buildLayout`'s own numbers while a key is absent (`positionIfUnsaved`), and
    derives the percentage ones (30 % / 55 % / 50 % / 55 % / 35 %) once from the open window.
    A drag writes the record on pointerup, the way autosave lands when the drag settles.
  - The clamps the original gets from AppKit are spelled out in CSS at their exact values:
    `mediaPanelMin`'s **352** (= 280 + `GenerationPanel.minimumWidthAdjustment`, which is
    `typeTabWidth` 44 + Spacing.xxl 28), `previewMinWidth` 400, `inspectorMin` 300, the
    preset root's `minimumThickness` 400, `previewMinHeight` 320 on every top row — and two
    the port has to invent because Swift gets them free: the Vertical preset's top row gets
    an **180 px floor** (Swift sets no minimum on that row), and the **toolbar scrolls
    horizontally** instead of widening its column when a preset hands it a narrow one. The
    window's `minWidth` is derived from that same sum — agent 240 + 1 + 352 + 1 + 400 + 1 +
    300 = 1295 of content, so 1340 with the frame — instead of a round number that would let
    the window shrink past its own panels.
  - Switching presets **rebuilds the workspace tree** — React remounts the panels — rather than
    re-parenting live views; `buildLayout` tears its split view down and re-adds every item the
    same way, so panel-local state resets there too.
  - Keys: **Ctrl+1/2/3** pick Default / Media / Vertical (`LayoutPreset.shortcutKey`),
    **Ctrl+0** toggles the media panel, **Ctrl+Alt+0** the inspector, **Ctrl+Alt+A** the agent,
    and **Ctrl+F** enters full screen; each is also a View-menu item carrying the same hint.
    The media-panel chord set's **⌘F** loses its slot to Enter Full Screen here, exactly as the
    menu claims it in the original.

- *Preview surface*: `PreviewContainerView`'s scrub strip and transport row
  (`PreviewScrubBar`), `SlipTwoUpView` (`SlipTwoUp`), and `PanelFocusRing` plus
  `EditorWindowController.toggleMaximizePanelAction` are in. Deviations:
  - The **scrub strip is a press-target, not a slider** — pointer down / move / up under one
    `setPointerCapture`, so it has no keyboard of its own, exactly as the original's
    `DragGesture` hasn't. Down seeks under the pointer and pauses, the drag keeps seeking,
    and release commits the frame and resumes **only if the preview was already playing**.
    Geometry is the original's: a 12 px hit strip over a 3 px capsule that thickens to 4 px
    and a 6 px thumb that grows to 10 px on hover or drag, both on `Anim.hover` (0.15 s
    ease-out). Clicking the strip is also what names the panel, so it feeds the focus ring
    below.
  - The **transport row** is timecode flush left — `now / total`, 11 px monospaced, amber
    `#F29933` (`Colors.timecodeAmber`, a new `--tc` token) over secondary — five 28 × 28 icon
    buttons (Go to Start / Step Backward / Play–Pause / Step Forward / Go to End) centred,
    and **Sound**, **Grid** and the `1920×1080 · 30 fps · 120 frames` meta flush right, in a
    36 px row. The **Stop** button this build used to carry is gone: `PreviewContainerView`
    never had one either.
  - The **two-up** is a `pointer-events: none` overlay on the compositor canvas: black stage,
    two equal panes 2 px apart, each under a `Start`/`End` chip of label + monospaced
    timecode, `in = trimStart − applied` and `out = in + round(duration × speed) − 1`.
    Decode runs on a `<video>` element **of its own** (never the shared one, so the frame
    under the overlay never moves), polls at `Anim.slipPreviewRefresh` (67 ms) and keeps the
    last good image when a seek comes back empty; it disappears the moment `slipPreview`
    clears — drag commit or Escape.
  - The **transform overlay** (`PreviewOverlay`) sits exactly on the canvas rect (z 2, under
    the two-up). Click-to-select runs the original's `PreviewHitTester` route — text pass
    first (later track wins), then track 0 downward through the un-rotate + crop-inset test,
    expanding to the link group, and a miss never deselects. A selected clip gets the white
    0.55 / 1 px box with four 8 px corner handles (cursor per corner): body drag moves,
    corner drag resizes. Gestures copy the original's shape — 10 px drag threshold, every
    value computed from the stashed start transform plus the *total* translation, 8 px edge
    snapping (axis-aligned only) and center snapping with amber guides, resize aspect-locked
    to the source (`mediaCanvasAspect`) and committing the re-anchored center. Nothing is
    written while the pointer is down: the compositor gets a preview-only clip patch (live
    frame follows the drag) and release lands **one** tool call — `set_clip_properties`
    normally, `set_keyframes` under a live track, `update_text` for text with the scale
    factor folded into `fontSize` (auto-fit plays the original's `fitToContent`) — so one
    gesture is one undo step. The **crop overlay**, the **caption preview overlay** and the
    **chroma sampler** take the three branches above it in the original's overlay priority
    (chroma > crop > caption > transform) and are described next.
  - The **crop overlay** (same file's crop branch, porting `CropOverlayView`) appears when
    the Inspector's **Crop** row toggles crop mode on for the single selected visual clip —
    video / image / generator / sequence, never text, audio or captions, matching the
    original's `supportsKeyframes(.crop)`. Mutual exclusion follows Swift's `else if` chain:
    while crop mode is up the transform box *and* click-to-select are gone, even if the
    selection stops matching (the branch just renders nothing). The group sits exactly on the
    clip's unrotated rect and rotates about its center as one piece: four black @0.55 dim
    bands (clip rect minus crop rect), rule-of-thirds guides at 1 px of `--tc` @0.35, a
    1.5 px `--tc` border, four 8 px solid corner squares — the original deliberately gives
    crop handles *no* resize cursor — and a `grab`-cursor interior that pans the window.
    The drag math ports `pannedCrop` / `resizedCrop` / `resizedCropLocked` verbatim: deltas
    counter-rotated into clip axes, normalized by the *unrotated* clip box, 10 px threshold,
    the opposite corner as anchor, `minimumVisibleFraction` 5 % clamps in both directions,
    and the aspect lock sizing from whichever axis moved further (width-equivalent units) —
    with a crop track live and the playhead outside the clip the gesture dies before commit,
    exactly as `writeCrop`'s guard makes Swift's. Same commit contract as the transform
    gesture: a preview-only clip patch while the pointer is down (keyframe row injected when
    a crop track is live), one `set_clip_properties { crop }` — or one `set_keyframes` — on
    release = one undo step. The row itself carries the toggle (title/help text as Swift's),
    the aspect menu (Freeform / Original / 16:9 / 9:16 / 1:1 / 4:3 / 3:4 / 21:9 — a ratio
    preset commits `cropFittingAspect` from the source dims, centered anchor, and skips the
    refit when the current crop already matches; Original commits the identity crop; Freeform
    only releases the lock), the reset arrow (`crop = Crop()` with keyframes cleared and the
    lock freed, one undo) and the keyframe rail, where Swift's
    `InspectorKeyframeControls(property: .crop)` sits. Any selection change (the
    `onChange(of:)` port in the Inspector), Escape or Return leaves the mode, and so does
    switching away from the **Video** tab (Swift's `onChange(of: preferredTab)`).
  - The **caption preview overlay** (`CaptionPreviewOverlay`, porting
    `CaptionPreviewOverlay.swift` + `CaptionPreviewRender`) mounts between crop and
    transform whenever the Captions tab has published a configuration *and* its **Preview**
    switch is on, and replaces the transform box exactly like Swift's branch: the sample
    line ("Captions will look like this") rasterized through the same `rasterizeText` the
    compositor uses, centered on the stored caption center, snapped guides while the center
    sits on a canvas axis (the Position row's 0.5 snap makes them exact), a `Preview` tag,
    and a drag target that rewrites the center — the drag never restarts the animation
    loop and one pointer-up commits the whole center. While the branch is up, canvas
    click-to-select is suppressed by the tap guard in `PreviewOverlay`, mirroring
    `allowsHitTesting(captionPreview == nil)`; switching Preview off releases it. The
    animation loops at 30 fps through `captionLoopFrames(preset)` frames — frame 0 for
    `off`, matching Swift's `TimelineView(.animation(minimumInterval: 1/30))`. Deviation:
    the original round-trips its configuration through local `@State` plus a `centerChange`
    callback; this port keeps one source of truth in the store (`captionPreview`,
    `captionPreviewEnabled`, `captionPreviewCenter`) because the overlay, the tab and the
    generate flow all read one state and the switch must gate the layer independently of
    the config's lifetime.
  - The **chroma key sampler** (`ChromaKeySamplerOverlayView` + `EditorViewModel+ChromaKey`)
    is the top overlay branch and mounts above crop: a transparent full-canvas catcher
    (`.km-catcher`) whose only chrome is a `crosshair` cursor that dies with the unmount.
    The eyedropper row — **Sample key color** under the Inspector's Effects section, the
    original's Chroma Key group header — shows only for exactly one selected video/image
    clip: the same single-visual-clip shape as `selection.nonTextVisualClips` in Swift,
    narrowed here to video/image because that is `apply_effect`'s door too (a
    generator/sequence sample could not commit; the original hides the button outright
    outside the shape, so this row does the same). Arming clears any previous id, pauses
    playback (Swift's `pause()`) and gives the compositor a **preview-only** disable of the
    clip's `key.chroma` (`applyChromaArmPatch` in Preview — the original's `dragBefore`
    snapshot) so the pixels under the tap are the un-keyed frame; nothing is written, so
    arming and cancelling never cost an undo. A tap inside the content rect averages the
    9 × 9 patch centred under it straight from the canvas backing store (the same
    `CIAreaAverage` → HSV math, red = 0, matching the preview kernel's hue), and a patch
    under 0.12 saturation — or a tap outside the rect — beeps (Web Audio square, ~784 Hz)
    and stays armed, exactly as `getCol` does. A good sample clears the sampling id first,
    then commits through the one door: `apply_effect { key.chroma, enabled: true, keyHue,
    tolerance: 0.15, softness: 0.1 }` — `spill` keeps whatever value the effect already
    had — one `perform`, so one click is one undo step, and the sampler auto-exits.
    Exits, in Swift's order: Escape takes the first slot (above crop — leaving crop mode
    still active underneath, its layer returning), the eyedropper again, a successful
    sample, or any selection change; Return does *not* cancel it (crop is the only
    overlay Return touches), matching `EditorViewModel+ChromaKey`.
  - **Focus and maximize** are store state now: a pointer press anywhere in a panel sets
    `focusedPanel` (capture-phase, so a press that starts a clip drag names the timeline
    too) and one `.panel-focused` class — 1 px inset ring — is moved to match
    (`PanelFocusRing`). **\`** and the View menu's checkbox fill the workspace with that
    panel, the agent column is excluded, and Escape's first step (case 53) restores it.
    `.preset-root.preset-max > *` is written at two classes so it out-ranks each panel's
    own `flex: 0 0 …` sizing.
  - Under `PALMIER_SHOT=1`, `[shot] preview …` presses the strip (read `before`/`at75`/
    `after` frame, `idle`, `playing`), reads the focused panel, dispatches `` ` ``, checks
    that only `.preview` is left in the tree and that the ring followed it, then Escapes and
    re-reads — `unchanged: true` only if all of it held — and `[shot] slipdrag …` reports
    `twoUp: 2` plus both chips' text while the slip is out. The staged captures `ui-21`
    (two-up mid-drag, its 2 px gutter dead centre) and `ui-36` (the preview filling the
    workspace, strip and transport still in it) catch both.

- *Timeline wheel gestures*: `TimelineInputController.scrollWheel` / `magnify(with:)` /
  `applyZoom` are in, as one native `wheel` listener on the lanes scroller (React attaches
  `wheel` passively, so a chord that has to `preventDefault` cannot ride `onWheel`). Deviations:
  - **Option+scroll** keeps Swift's curve untouched — `exp(delta * Zoom.scrollSensitivity)`
    with the frame under the cursor anchored (`scrollLeft = head + frame * newZoom - x`) and
    the scale clamped by `minZoomScale`/`Zoom.max`. AppKit hands `scrollWheel` ~10 points a
    notch and Chromium ~100 px, so the delta is divided by 10 first: same curve, same ≈1.49×
    per notch, same direction (wheel up and pinch out both zoom in). The listener re-attaches
    when the timeline arrives (the first render has no lanes yet), so a cold boot gets the
    gesture without needing a track-header drag.
  - **A trackpad pinch shares that path** — Chromium reports a pinch as `wheel` with `ctrlKey`
    set — so `Zoom.magnifySensitivity` (`1 + magnification * 1.5`) has no DOM event to read
    from and the pinch runs the `exp` curve instead. **Ctrl+scroll pans horizontally** when
    it looks like a physical wheel notch (line/page delta mode, or a pixel delta of at least
    24): the scroller moves by the original's ⌘-branch amount. A pinch arrives as a stream
    of small pixel deltas, so it keeps the zoom path rather than panning the timeline
    sideways. Two-finger horizontal scroll and Shift+wheel still go straight to the
    scroller.
  - **Plain wheel is never intercepted**: Swift's last line is `superview?.superview?
    .scrollWheel`, and here the platform's own scroller does it — two-finger vertical and
    horizontal scroll with Precision Touchpad momentum, native.
  - The new `scrollLeft` is written after a `flushSync` of the zoom, because `.tl-inner`'s
    width has to exist before the offset can be aimed; Chromium then snaps that offset down to
    a whole device pixel (0.8 CSS px at DPR 1.25) — the same backing-scale quantisation
    AppKit lands on, which is the entire residue the probe measures.
  - Under `PALMIER_SHOT=1`, `[shot] wheel …` runs Option+scroll in, the pinch chord back out,
    a plain wheel (which must stay *uncancelled*), both scale clamps and one more gesture for
    the capture — measuring where the cursor's frame lands each time and restoring zoom and
    scroll, so `unchanged: true` holds only if every step did. Capture `ui-37` is the timeline
    the gestures themselves zoomed into: 0.5 s ticks where the baseline prints 1 s, and clips
    wide enough to run off the pane.

- *Keyframe lanes and Inspector rails*: `TimelineKeyframeLaneState`,
  `TimelineKeyframeLaneHeaderControl`, `KeyframeControlStrip`,
  `InspectorKeyframePropertyControl` / `InspectorKeyframeControls` and the
  `EditorViewModel+Keyframes` write paths (`writeOpacity` / `writePosition` / `writeScale` /
  `writeRotation` / `writeCrop` / `writeVolume` / `writeBlur`, `toggleKeyframe`,
  `navigate(to:)`, `moveKeyframe`) are in. Deviations:
  - The header's **◆** on a visual track opens that track's lanes — one 24 px row per
    `AnimatableProperty` in `visualLaneOrder`, filtered by what the track's clips actually
    support (a text-only track never grows a Crop lane, an audio track gets none). Each row
    is a header cell (timecode-amber strip, label, the value at the playhead, `‹ ◆ ›`) plus
    a body of clip segments with one amber diamond per `clip.keyframeFrames`.
  - Lanes hang under their track's row and count into `tops` / `trackAt(y:)` as part of the
    track's *block*, so the header's height and reorder gestures reach through them — and a
    height drag measures past them the way Swift's
    `newHeight = point.y - trackTop - lanesHeight` does, never folding lane pixels into
    `displayHeight`.
  - A diamond click seeks, selects its clip and starts a drag; release commits **one
    `set_keyframes`** (the row keeps its value and interpolation, `moveKeyframe`), so moving
    a keyframe is one undo step. Empty-lane click seeks and selects `keyframeLaneTarget`.
  - **‹ › walk the whole track, and both step strictly off the playhead** —
    `keyframeLaneNavigationTargets` collects every eligible clip's frames (sorted by frame,
    then clip id) and Swift's `firstNavigationIndex` returns the last target *before* the
    frame and the first one *after* it, so a keyframe sitting under the playhead is neither
    neighbour: ‹ steps past it instead of handing back the frame you are already on. (The
    first port of `navAround` used `<=` for prev and did nothing with the playhead parked on
    a keyframe — the staged beat caught it, which is what `navPrev` in `[shot] keyframe` is
    there to prove.)
  - An **audio track's ◆** is `toggleVolumeKeyframe(on:)`: stamp or drop a volume keyframe
    at the playhead, selecting the clip, `is-on` while one sits there. A track that can do
    neither draws no button at all — `TimelineHeaderView.draw` only calls `drawToggleIcon`
    in those two cases, and neither an enabled nor a dimmed icon appears otherwise.
  - In the Inspector every animatable field (X, Width, Rotation, Opacity, Volume,
    blur radius) carries the same strip beside its number field — and the **Crop** row
    carries it for crop, where Swift's `InspectorKeyframeControls(property: .crop)` sits —
    walking *that clip's* own
    keyframes — and the fields read **live** values (`transformAt` / `valueAt`, the same
    samplers the preview composites with), so scrubbing a keyframed clip animates them.
  - Writes are animation-aware like `setAnimationValue`: a live track takes the edit as a
    keyframe under the playhead, anything else takes the static field — which tool-side
    clears that property's track, exactly as `set_clip_properties` documents. Swift returns
    without writing when the track is live but the playhead has left the clip; here that
    case says so in a toast instead of letting the slider snap back silently.
  - **Not ported**: `KeyframePropertyValueFields`' scrubbable / pixel-step editors (the
    number field stays a number field), the crop **Insets** popover, the **interpolation
    context menu** (a lane has no right-click menu — the browser's own shows), SnapEngine
    snapping inside a lane, the audio lane's volume rubber-band drag, and editable
    lane-header values. The lanes are mouse-only, so the Help table keeps its nine greys.
  - Under `PALMIER_SHOT=1`, `[shot] keyframe …` opens the lanes and checks the label order,
    the 24 px rows, the segments, the diamonds, the amber strip and the value text; stamps
    two keyframes through the lane strip; steps prev / next against the track's own frames;
    click-seeks from a diamond (with the selection empty first, so the select is proved
    too); slides one diamond and back; stamps and drops through the Inspector rail, reading
    its ◇ / ◆ glyphs; proves the animation-aware write by setting Opacity to 0.42 on a live
    keyframe (the track must survive with the value on it, not be cleared); clears the
    track; closes the lanes; runs the audio ◆ both ways; then reopens with the playhead on
    a keyframe and frames the capture itself — 90 px on the preview/timeline divider (the
    same synthetic pointer the divider probe uses), the lane block centered in the
    scroller, the Inspector nudged to its Transform rail, the split put back 2.5 s after
    main's shot — reporting `laneInView` / `headerInView` / `inspRailInView` for it.

    Two things keep the checks honest on a project that already has edits in it: every
    assertion is **relative to `k0`** — the frames the clip held before the beat touched
    it, and what the candidate search prefers to find empty — and every doc read **polls**
    for its write instead of sleeping a fixed delay, so a late snapshot cannot fail a
    check the feature passed. `diamondAgrees` re-states that the drawn diamonds and the
    doc's frames are the same set, and `unchanged: true` holds only because every add it
    made it also took away. Capture `ui-38`.

- *Track header column*: `TimelineHeaderView.swift`'s drawing, hit tests and gestures, plus
  `TimelineHeaderResizeHandleView`, `TimelineGeometry.trackAt(y:)`, the
  `EditorViewModel+Tracks` reorder / height paths and `TimelineClipColor`'s palette are in —
  and the column reads straight off the document, so a `manage_tracks` edit an agent makes
  shows up the instant it lands. Deviations:
  - **The width handle stays wholly inside the column** (6 px against its inner edge, column
    `padding-right: 10px`) rather than straddling the header/lane boundary the way the
    original's 8 px handle does — there clips win the hit test, and here a straddling handle
    would cover a clip's own trim edge. Width is view state: **112–320 px, default 160**,
    held in the component and never written to `settings.json`, so it resets when the pane
    remounts.
  - Rows are **their own `displayHeight`** — 32–200, default 44, persisted on the track and
    already restored by `decodeTrack` — instead of one lane height for every track; the
    height handle is a 6 px strip over the row's bottom edge, header-side only, and commits
    through a new `timeline:setTrackHeight` IPC (undo label **Resize Track**) rather than an
    MCP tool, so the surface stays at 50.
  - The **reorder grip** previews the live order and commits **one `manage_tracks` reorder →
    one undo** (`commitTrackReorder(before:)`), held inside the track's own type zone so the
    row the pointer lands on is always a target the tool accepts — `manage_tracks` validates
    those same zone bounds. A release back where it started commits nothing. A refusal
    (multicam sync-lock) surfaces as a toast, where the original beeps as well.
  - **No header context menu**: rename takes the original's `clickCount == 2` path instead —
    double-click the label, Enter/Tab/blur commit, Escape restores — and mute / hide /
    sync-lock are the header's own buttons.
  - The **keyframe button** is live: on a video track it opens and closes that track's
    lanes, on an audio track it stamps / drops a volume keyframe under the playhead, and a
    track with nothing animatable draws no icon at all (see *Keyframe lanes and Inspector
    rails* above). It
    used to ship dimmed with an explanatory tooltip, which was how the missing feature
    showed itself.
  - The **video/audio zone divider** is one 2 px line across header *and* lanes, which is
    where the original draws it too: `rgba(255, 255, 255, 0.084)` (`Border.divider` at 0.35),
    present only while both zones hold a track.
  - A cross-track clip drag **aims at the row under the pointer** (`trackAt(y:)`) instead of
    counting fixed-height lanes, now that rows are per-track tall.
  - Under `PALMIER_SHOT=1`, `[shot] head …` reads the strip (3 px, `rgb(29, 88, 120)` for
    video), grip, buttons, zone line and column width, then walks a row-height drag, a grip
    reorder, the inline rename and a width drag — each released back where it started before
    mouse-up, so `unchanged: true` means the document it read last is the one it read first.
    The staged captures `ui-26`…`ui-29` catch the grown row, the rows swapped mid-drag, the
    name field, and the column 40 px wider.

- *Timeline tab strip*: `TimelineTabBar` — the open-timeline row `TimelinePaneView` puts
  directly above `ToolbarView`, and the toolbar's first control, `timelineTabsButton`
  (`film.stack`), which pins it open or shut against `isTimelineTabBarExpanded`'s
  `timelineTabBarExpandedOverride ?? timelines.count > 1`. Tabs are the document's
  `openTimelineIds` in document order; click activates (`set_active_timeline`, which also
  opens the tab), double-click opens the 120 px inline field
  (`ComponentSize.timelineTabRenameWidth`) and the hover ✕ closes — shown only while more
  than one tab is open (`canClose`) — and the per-tab context menu is Rename / Duplicate / — / Close Tab /
  Close Other Tabs / — / Delete Timeline with the original's enablement rules
  (`tabs.count <= 1` for the close pair, `allTabs.count <= 1` for delete). The left `⋯` is
  Show All Tabs / Close All Tabs, the trailing `+` runs `create_timeline`. Deviations:
  - **The toggle sits after this port's brand block** (the original's toolbar opens with it)
    and is drawn ⧉ rather than the SF Symbol `film.stack`; first control ahead of Undo/Redo,
    pressed state = expanded, otherwise `ToolbarView`'s.
  - **Closing tabs is not a tool.** `closeTimelineTab` writes `openTimelineIds` and registers
    no undo in the original either, so closing rides a UI-only `timeline:tabs` IPC (close /
    close others / close all / show all) while rename, duplicate and delete keep using
    `organize_media` / `create_timeline`; the neighbour choice, the "one tab always stays
    open" guard and the "active tab is always in the list" rule live in `store.tabOp` beside
    the document they edit, and a close that hands the active tab over pauses playback and
    drops the timeline-scoped selection the way `activateTimeline` does. The tool surface
    stays at 50.
  - **`openTimelineIds` is sanitised on load** the way `applyProjectFile` does it (stale ids
    dropped, the active timeline forced into the list) and repaired after a
    `deletes`-driven timeline delete, so a tab list can never outlive its tabs.
  - **Reveal is reactive**: `TimelinePane` raises the strip when the timeline count grows or
    the active id changes while it is pinned shut, and pauses playback on either — the two
    signals `revealTimelineTabBarIfMultiple` answers to from `set_active_timeline`,
    `create_timeline` and Tab-cycling. Known overshoot: opening a timeline from the media
    panel re-reveals it too. **Switching restores per-timeline view state**
    (`stashActiveViewState` / `restoreActiveViewState`): the outgoing timeline's playhead,
    zoom scale and horizontal scroll are stashed and the incoming timeline's are restored
    (playhead clamped to its end). The live copy rides the UI-only `timeline:viewState`
    channel into `ProjectFile.viewStates`, so a save, a reopen and the MCP's
    add-at-playhead reads all agree; the tool surface stays at 50.
  - **`Tab`/`Shift+Tab` walk the open tabs** while focus sits inside `.timeline-pane` (the
    pane takes it from a pointer press — this build's stand-in for
    `focusedPanel == .timeline`) and at least two tabs are open; otherwise the browser's
    focus loop keeps the key, as AppKit's does when `adjacentId` is nil. The strip is session
    state: `timelineTabsExpanded` is never written to settings, like the override
    `applyProjectFile` resets to nil.
  - Rename and Delete ride `organize_media`, so their undo rows read **Organize Media** where
    Swift records **Rename Timeline** / **Delete Timeline** (create already labels itself
    **Create Timeline** against the original's **New Timeline**).
  - Under `PALMIER_SHOT=1`, `[shot] tabs …` reveals the strip, creates a timeline from `+`,
    switches back, walks the two open tabs with Tab and Shift+Tab, opens and Escape-cancels
    the rename field, opens the context menu, opens the left `⋯` menu (Show All Tabs disabled
    at two-of-two, Close All Tabs live), closes a tab — **timelines 2, tabs 1**, because
    closing deletes nothing — hides the strip and undoes the create; `unchanged: true` lands
    only if all twelve of its checks held. The staged captures `ui-30` (both tabs on the
    strip), `ui-31` (the context menu) and `ui-32` (one hidden tab again) catch the strip
    mid-round-trip.

- *Home / project browser*: `HomeView`, `HomeSidebarView`, `MyProjectsSection`,
  `ProjectCard` and the recents registry behind `AppDelegate`'s
  `applicationShouldOpenUntitledFile = false` are in — a window of their own rather than a
  route, because in the original it is a separate `WindowGroup` that takes the key while the
  editor `orderOut`s itself. Deviations:
  - **`?win=home` is a store-less renderer.** The window loads the same bundle with a query
    flag, renders `HomeWindow` (220 px sidebar, the capsule search field, `Select` mode, the
    150 px / 5:4 card grid) and every action — new, open, delete, remove-from-recents, reveal,
    settings, quit — goes over `home:*` IPC into main's single `EditorStore`, so a card click
    is the same `manage_project open` the MCP tool runs. Opening and closing a project from
    **MCP now moves the windows** the way `AppState` does: a `store.on('change')` reconciliation
    compares `projectPath` with the window it has shown (null → raise the editor, path →
    return to Home), and `RAISES_EDITOR` keeps New/Open/Import/Settings from leaving a dialog
    behind a Home window.
  - **A plain launch opens Home, not the last project** (`restoreLastProject()` is left to the
    staged runs, which need a document to tour) and the editor window is still *created* —
    hidden — so framebridge and the MCP server have a renderer from the first second. Closing
    the editor hides it and shows Home instead of quitting (`preventDefault`, the macOS
    `close → orderOut` path), `before-quit` sets a flag so a real quit skips that step, and
    closing Home quits the app when no window is left visible.
  - **Delete is per row**: `shell.trashItem` plus the registry entry, refused first in the UI
    while the project is open (`Close … before deleting.`), otherwise the original's confirm
    dialog (`Delete Project?` / `Delete Selected Projects?`, “moved to the Recycle Bin.”) —
    the staged probe reads it and cancels, so it proves the dialog without losing a card.
  - **Project thumbnails are generated**: each card resolves `thumbnail.jpg` from its own
    package over `palmier://`, backfilled the first time Home lists a package that lacks one
    (and re-written on save when it goes missing) — `src/main/thumbnails.ts` runs a two-wide
    queue that seeks the timeline's first reachable image/video frame, up to 3 attempts per
    package and once per package per session, and the debounced `home:thumbs` event re-lists
    the grid as bytes land. Packages with no reachable media keep the film placeholder the
    original shows for a missing card. `node tmp/thumb-e2e.mjs` proves the backfill state
    and a live write → event → card flip.
  - **Not ported** (and said so in the UI): the remote sample-projects strip, onboarding and
    update overlays, Google sign-in (the row is `aria-disabled` with an honest alert rather
    than a dead button), Settings as its own window (the row raises the editor and opens the
    Settings dialog there).
  - Under `PALMIER_SHOT=1`, `[shot] home …`, `[shot] homeopen …` and `[shot] homeroundtrip …`
    are chained at the end of the tour (see *Diagnostics* above) and the Home window is
    captured as `ui-39`.

**Unavailable in this build** (explicit errors or empty results, mirroring missing on-device
services rather than failing silently)

- *Generative models*: `list_models` returns `{models: [], loaded: false}` and
  `generate_video` / `generate_image` / `generate_audio` / `upscale_media` throw a
  "no models available" error — no model runtime ships with the port.

**Export approximations** (reported as job `warnings`, never silent): keyframed effects and
keyframed text export at their clip-start value; some effects map to the nearest FFmpeg filter (Color Wheels → colorbalance,
Clarity → curves, Glow → split+gblur+blend, Film Grain size, vignette shape, chroma-key spill).
**Static text is no longer an approximation**: the exporter asks the editor renderer for the
same transparent `rasterizeText` PNG the preview draws — natural text box, cached for five
minutes by content/style/transform/canvas — and overlays it through the clip's transform. Fonts,
wrapping, case, tracking, underline/strike/overline, shadow (including blur), rounded
background boxes, whole-layer blur, Z rotation and X/Y tilt therefore land in the file exactly
as they appear on screen. **Tilt is projective, not a cosine squash**: `src/shared/tilt.ts`
ports `TextTiltGeometry` (pinhole projection with the original's rect-independent focal
length), `warpRGBA` resamples through the inverse homography in premultiplied space, and the
renderer hands the exporter a pre-warped PNG plus its normalized bounding box. The exporter
overlays that bbox 1:1 and skips its own rotate/flip, so preview and export consume the same
pixels; the live e2e measures SSIM 0.99 / PSNR 34 dB between `capture_frame` and the exported
frame. The same quad drives the selection overlay and hit testing. Drawtext remains only for the cases a single still cannot represent: animation
presets (skipped as before, with one aggregated counted warning), `footage`/`inverted`
fills, and keyframed text (frozen at its clip-start pose, warned). With no editor window
open the export still renders, falls back to drawtext, and says the exact rasters were
unavailable. Rounded/soft clip edges are no longer skipped either — they export through a
cached SDF alpha mask (`alphamerge`), so the old square-corners warning is gone.
The preview renders everything; only these fallbacks approximate. Skips that can affect many
clips at once are no longer buried one line per cue: text animation collapses into
**one loud, counted warning** — e.g. *"TEXT ANIMATION IS NOT EXPORTED: 3 text clips
carry animation presets (popIn ×1, slideUp ×1, wordSlide ×1) — they will export as static text."*
— and the warnings surface three ways so a count is never a dead end:
1. **Before the render** — the Export sheet runs the plan (`dryRun`) live and lists every
   approximation above the Export button; `export_project` returns the same list on every
   submit response and via `dryRun:true` over MCP.
2. The completion toast's **Show warnings** action (which opens the queue with that job's row
   expanded) and the row's inline expandable list in the Export sheet (failed rows show their
   reason there too).
3. On `wait:true` submits, the tool response itself carries the job's `warnings`.

Windows-specific export engineering: the filter graph rides into FFmpeg through
`-filter_complex_script <file>` rather than the command line, because a caption-heavy timeline
(36+ drawtext cues ≈ 45 k chars of graph) overflows Windows' 32k `CreateProcess` limit as one
inline `-filter_complex` argument (`spawn ENAMETOOLONG`). Range exports
(`range:{startFrame,endFrame}`) slice the project-frame window down to frame 0 with speed-aware
trim adjustment, so a 60-frame spot-check renders exactly 2 s.

**Not yet ported / rough edges**: media-search embeddings (Convex backend); generative AI
integrations (Phase 2+, as in the original); trims at the left clip edge record two undo
entries (see *Ripple Delete* and *Trim to Playhead* above); and the **Home** window's
remote extras (sample projects, Google sign-in, onboarding/update overlays and project
thumbnails — see *Home / project browser* above). The media panel's browser controls
(Folders/Flat/Grouped, sort, filters, the arrow walk, Enter, click-to-preview and panel-scoped
Ctrl+A) and the preview surface's chrome (guide overlay, speed control, frame capture, its own
tab strip and Ctrl+scroll zoom) are in, see *Media panel* and *Preview surface* above.

**Parity audit (2026-10-07)** — a full re-comparison of the original's `Sources` tree against
this port found the gaps below, none of which were on the lists above; they are written down
honestly rather than glossed over:

- *Settings*: now ported as the original's full `SettingsView` — a seven-row sidebar (Account,
  General, Appearance, Models, Agent, Skills, Storage) over one detail column, with the modal
  window chrome as the only presentation deviation (the original is an NSWindow). Each pane's
  state: **General** carries the original's live *Language* row — `AppLanguage.system` plus
  the 28 shipped languages as native-named options (`displayName(for:)` via
  `Intl.DisplayNames`), persisted to `appLanguage`, and the *Changes take effect after
  restarting Palmier Pro* row with its restart button appearing the moment the pick stops
  matching the booted language (the full *i18n* entry below); the real *Show notifications*
  toggle described above; and Privacy & Diagnostics with both switches disabled plus a
  "sends neither" note (no telemetry/crash backend).
  **Appearance** has the three theme cards disabled with Dark marked as what ships (this build
  is fixed-dark — no theme switcher), the three *live* workspace-layout cards (they call
  `setLayoutPreset` and show the Ctrl+1/2/3 shortcuts this build actually binds), and the five
  *live* Timeline colors rows — swatch pickers whose overrides persist to settings and flow
  through `--tl-clip-*` custom properties to every drawn clip (and to the layout-card timeline
  strips), with **Reset All**; deviations: the original's `#1D5878`-era NSColor defaults are
  *not* adopted (this build's tuned palette stays, border/label contrast is tuned to it), the
  Animation row is omitted (no Lottie clips exist), and captions ride the Text fill.
  **Models** is a disabled search bar plus an honest no-runtime note (`list_models` reports
  `{ models: [], loaded: false }`). **Agent** keeps the provider / model / base URL / key /
  effort form (footer Save/Cancel renders only on this pane) and gains the *Integrations* MCP
  section: a live status row (`Running on 127.0.0.1:19789` / Stopped), a real toggle that
  persists `io.palmier.pro.mcp.enabled` and starts/stops the listener in one call (boot honors
  it too), and *Setup instructions* opening the Help window's MCP section. **Skills** is the
  real pane (`SkillsPane`): the two collection segments carry live counts over `skills:*` IPC
  (Installed (13) / Community (13) after the launch sync auto-installed the catalog), search,
  the + draft button, the ⋯ menu (Open Skills Folder / Refresh Community Skills) and the
  original's community-repo link. **Storage** reports the real cache size (transcripts + export staging)
  with a working **Clear cache** (it empties those folders; user data — settings, models,
  extracted audio, mattes — is never touched), plus an honest Search section (no index
  backend). **Account** shows the original's signed-out copy with an inert sign-in button that
  says why (the same honest pattern as the Home window's Google row) rather than the
  original's `AccountService.isMisconfigured` tab-hiding, so the sidebar never omits a row.
  The window opens on General — the original's `.first ?? .general` fallback — and keeps the
  last-opened pane across close/reopen.
- *Timeline clip visuals*: now the original's `ClipRenderer` layout — a 16 px label bar
  across each clip's top (name + duration timecode, ellipsized, gated at 56 px
  unselected / 32 px selected, solid fill under 8 px) over the body visuals: **video**
  filmstrips pulled on dedicated hidden `<video>` elements separate from the preview's
  `MediaSources` (one thumbnail per second under ten seconds of source, every two seconds
  after, capped to the original's 120 × 68 box, published progressively), **audio**
  waveforms — a 200/s peak envelope decoded once in main through `media:waveform`,
  dB-normalized over a 50 dB floor, white bars at `Opacity.high` carrying the clip's
  static or keyframed volume dB shift — with the **dead-air wash** over removable runs
  (`Status.error` at `Opacity.medium`, whole-file runs windowed per clip the way
  `visibleRemovableRanges` does, so trim drags never re-run analysis), **image** clips
  tiled from their `palmier://` URL, and the red **offset badge** top-right on
  out-of-sync linked clips (`linkGroupOffsets`, multicam anchor clustering included).
  Deviations: visuals are computed lazily per rendered clip rather than precomputed at
  import, and no `.waveform2`/thumbnail disk caches are written (session memory only);
  still open are the volume rubber band and its fade wedges/handles, opacity fades,
  keyframe markers drawn on the clip, beat ticks, speaker-colour tint, the multicam
  angle chip, text clips' paragraph preview, and the generating/missing-media washes.
- *Audio meter*: the original's `AudioMeterView` now docks to the right of the lanes
  (`TimelinePaneView`'s `HStack { TimelineContainerView; AudioMeterView }`) — a 32 px
  panel holding two 8 px segmented bars over a black tile ladder (green, yellow from
  −20 dB, red from −6 dB), the 6 dB ruler with major ticks at 12, a peak-hold tick
  (instant attack, 24 dB/s level decay, 1.5 s hold then 18 dB/s peak decay over the
  −60…0 window), the latched clip indicator a tap resets (`title` "Reset Clipping
  Indicators"), and the original's 30 fps refresh, fed while playing *or* scrubbing
  and decaying to the floor when the transport stops. The original meters the live
  PCM mix through `ScrubAudioEngine`; this build plays through media elements with no
  PCM tap, so each tick samples the peak envelopes behind the timeline waveforms at
  the playhead — one stereo decode in `analysis/visuals` now yields the mono drawing
  mix plus per-channel `samplesL`/`samplesR`, both shared through `waveforms.ts`, and
  the tick sums the audible clips' peaks × the same clamped gain `syncAudio` applies.
  Deviations: envelope peaks stand in for the mix analysis (a close, slightly
  conservative read; the span between ticks is covered up to 50 ms, a scrub lands on a
  fresh bucket), a sum over full scale clamps the ladder at the top tile while the
  clip indicator latches, bars move during scrubbing (the same envelopes the audible
  grains in `scrubAudio.ts` are cut from — the original re-ingests each grain instead),
  and only a label/title covers the original's accessibility representation.
- *Media panel*: the collapsible **Moments / Spoken / Timelines / Files** result sections
  are ported — see *Media panel — search results* above. What stays open is **Moments**
  itself (frame-level visual search needs the embedding backend listed above) and the
  *coverage* of **Spoken**: the original builds transcripts for every video/audio asset
  while indexing, while this build searches only what it has — subtitle files and stored
  transcripts — so an asset with neither never hits there.
- *Preview canvas overlays*: the **transform overlay**, canvas click-to-select, the
  **crop overlay** (with the Inspector's Crop row: toggle, aspect-preset menu, reset), the
  **chroma key sampler** (eyedropper row in Effects, preview-only arm disable, 9 × 9
  HSV tap with the beep refusal) and the **caption preview overlay** (the Captions tab's
  live sample behind its Preview switch — see *Preview surface* above) are all ported, so
  the original's chroma > crop > caption > transform order is complete;
  text clips with X/Y tilt are outlined by their projected quad and hit-tested through
  it, matching `TransformOverlayView.tiltOverlay`/`TextTiltGeometry.corners`.
- *Inspector*: the original's tab bar is ported - Content / Animate (text-only), Video /
  Adjust (non-text visuals), Audio, and Multicam when the lead clip belongs to a group.
  AI Edit stays unported because this build has no account backend. The tabs follow
  `ClipTab`/`availableTabs`: a single text clip opens **Content**, leaving Content returns
  to **Video**, a selection change resolves the preferred tab again (and cancels chroma
  sampling), and leaving **Video** exits crop mode, matching Swift's two `onChange`
  handlers. The text side is the original's `TextTab`: the **Text** group's content field
  drafts locally and commits one `update_text` on
  blur (bowing out of a multi-clip selection, as the original's `disabled(isBatch)` does),
  followed by the full `TextStyleControls` — font picker, traits, Size/Width/Height,
  tracking, line spacing, font case, alignment, colour, blur and the
  Outline/Shadow/Background groups — with the TextTab's own rows in the `afterAlignment`
  slot (Position pair + keyframe rail, Tilt pair, Rotation + rail, Fill mode) and Opacity in
  `afterColor`. Fill mode gates the colour row and the decoration groups exactly as
  `showsColorControl`/`showsSolidFillControls` do, footage fill defaults to the black matte,
  and every gesture diffs against the clip into a single `update_text` (batch edits touch
  only the changed keys; layout-affecting patches run the auto-fit; tilt rides
  `update_text.transform` because `set_clip_properties` has no tilt keys). The **Animate**
  tab carries the preset select plus a Highlight row on the per-word presets, with preset
  edits expanding to the whole caption group like `captionGroupTextClipIds`. Deviations:
  the font menu does not live-preview on hover (this build has no live-apply pass - a
  hover would be a tool call per menu item, so pick commits), batch selections show the
  primary clip's values instead of the original's mixed "—", and the Animate tab's preset
  gallery lives only behind the Captions tab (the Inspector keeps the select). The
  **Adjust editors** live on the Adjust tab, in the original's order: **Curves**
  (Y/R/G/B segmented channels, drag to add or shape a point, double-click to remove,
  a per-section Reset that clears all four channels through `apply_color`'s
  `masterCurve`/`redCurve`/`greenCurve`/`blueCurve`), **Color Wheels** (Lift/Gamma/Gain
  hue discs + pucks whose position convention is the preview's own `atan2(y, x)`, with
  the master sliders under each — a pad commits its `shadowsHue`/`shadowsAmount`-style
  pair in one `apply_color` call, and Reset neutralises the trio; the stack now prunes
  fully-neutral wheels so a reset drops the effect entirely, as the original's section
  Reset does), **Hue Curves** (Hue/Sat/Luma channels over the original's seven-stop
  spectrum backdrop, backed by the new top-level `apply_color.hueCurvesRaw` POINTS
  payload — per-channel merge where a flat channel clears and clearing all three drops
  the effect — with a per-section Reset), and **LUTs** (`.cube` picker through the
  system file dialog, Intensity 0–100% over the stored strength, a Remove button, and
  `lut: {}` clearing on the tool side), plus an **Invert Colors** toggle closing the
  Effects section (`apply_effect { effects: [{ type: 'stylize.invert' }] }` on,
  `apply_effect { remove: [...] }` off). Deviations from the original: each editor
  holds a local draft during the gesture and commits a single tool call on pointer-up
  (this build has no live-apply pass, so one drag is one undo step — the original
  applies continuously and undo-scopes on release); there is no histogram backdrop
  (no preview-pixel API) and no per-section enable/bypass checkboxes (no tool path
  sets `color.*.enabled`); hue-curve edits quantize to the preview's 10° bins
  (`sampleBins` — the original stores points, this port's preview reads bins); the LUT
  row's Reset stand-in is a Remove button; "Reset grade" remains the global full wipe
  alongside the per-section Resets. Still open: the asset **Show Info** panel. (The
  crop row's aspect-preset menu and on-canvas crop editing landed with the crop overlay
  above; the original's inline custom-ratio W:H fields in that row are not — the preset
  menu covers the fixed ratios. The **"Sample key color" eyedropper** *is* ported — it
  lives as the Effects section's first row and drives the preview sampler described in
  *Preview surface* — gated on a single video/image clip rather than the original's
  generator/sequence-inclusive shape, for the `apply_effect` door reason there.)
- *i18n*: ported end to end. Catalogs are generated from the original's own
  `.lproj/Localizable.strings` files (`npm run i18n:build` → `src/renderer/i18n/catalogs/`,
  27 files × 1129 keys, one lazy chunk each — en is not shipped because the keys *are* the
  English source, the original's genstrings convention). `i18n.t(key)` falls back to the key
  itself, so unwrapped or port-authored copy renders byte-identically; lookups are exact, so
  the original's `%@` / `%lld` format strings can never match this build's JS-interpolated
  phrasing and only literal strings the two codebases share translate. Resolution follows
  `AppLocalization`: an explicit `appLanguage` wins, otherwise the OS locale matches by exact
  tag → prefix → the ambiguous bare tags (zh by script, pt by region, no→nb) → English
  (`@shared/languages`, unit-tested); the active language is frozen per window boot through
  the preload's one sync IPC, which is what makes `selectedLanguage ≠ activeLanguage` the
  original's `requiresRestart`.
  - **Coverage — the whole surface, not just Settings**: every renderer window calls `t()`
    at render time (Home, Help, Media, Timeline, Export, Inspector, Preview, Toolbar and the
    settings dialog — module-scope `t()` is banned outright and
    `tmp/audit-module-t.mjs` proves none exist, since a const-time lookup would freeze
    English before `loadCatalog()` runs; the Settings dialog itself is wired end to end,
    all seven panes + chrome — screenshot `ui-76`); the native application menu is built through main's `mt()` and
    rebuilds when the first `i18n:lang` fetch of a boot sees a changed language; the export
    notifications' static titles localize too (`mt()` in `notifications.ts` — their
    interpolated bodies stay English, exactly the strings an exact-key lookup cannot
    match). `node tmp/i18n-flip.mjs` proves the arc: picking Arabic leaves the native menu
    untouched (the original's restart-required behaviour), the restart then flips menu
    **and** every window together (35 editor + 73 Home Arabic strings — `tmp/ui-84-i18n-ar-
    editor.png`, `tmp/ui-85-i18n-ar-home.png`), and restoring returns English everywhere
    with `settings.json` byte-identical.
  - **Restart (narrowed deviation)**: `AppDelegate.restart()` relaunches the process; the
    port's restart button calls `app:reloadWindows` — every window reloads and the menu
    rebuilds with them, so *what flips on screen matches the relaunch exactly*, while
    main-process state (MCP session, export queue, store) survives instead of restarting.
    A language pick alone never touches the menu — that wait-for-restart step is parity.
  - **RTL**: the window layout stays LTR under any language (parity — the original
    localizes strings without flipping the view to `dir=rtl`), while RTL *content* — Arabic
    or Hebrew caption/text-clip text — is shaped through Chromium's DirectWrite per-glyph
    fallback (no bundled fonts) and word-level animations mirror their run direction from
    strong directional-letter counts (`isRtlBase` / `RTL_STRONG` / `LTR_STRONG`), exercised
    by the `arabic-140` and `wordslide-arabic-150` cases in `tmp/text-ink-scan.mjs`.
- *Text raster ink-fit — done*: this port has no CoreText, so a text raster begins as the
  AFM tables' estimated box; before the canvas commits, `fitCanvasToInk` grows it until the
  ink that is actually drawn fits — glyph bounds plus everything painted over them: the
  border stroke's half-width, the shadow term `TextFrameRenderer.rasterBounds` applies
  (`|offset| + blur` per side, ×1.5 on the blur for Chromium's longer gaussian tail), text
  blur, highlight plates and word-motion offsets. A face wider than its table and a
  decorated or shadowed caption therefore cannot clip at a canvas edge — verified on
  baseline, Arial Black, Segoe UI 200 + border/shadow and RTL cases by
  `node tmp/text-ink-scan.mjs` (≥ 1 px margins on every side, `tmp/ink-*.png`). The wrap
  itself got the same treatment, because growth alone cannot fix a bad break:
  `advanceUnits` is Helvetica-only, so a wide face measured *narrow* — "Captions will look
  like this" in Arial Black came out 967 px (fitting the 972 px limit, so no wrap) while
  the real ink is 1235 px, and the 1:1 caption preview painted it straight past the frame.
  `measureText`/`naturalTextSize` therefore take an optional `MeasureLineFactory`, which
  the renderer supplies from the very canvas context `fillText` will use (`realLine` in
  `text.ts`; kerning via `letterSpacing`, horizontal scale applied the AFM way), so the
  wrap, the word-run positions and the ink agree for every face — that Arial Black caption
  now wraps to two lines inside 831 px with margins on both sides
  (`node tmp/wrap-numfield-e2e.mjs`, `tmp/ui-89-cap-wrap.png`). Main-process callers —
  the exporter included — wrap from a real advance table now: `src/shared/fontwidths.ts`
  carries measured per-family advances (42 families × 191 chars, regular and bold)
  generated by `node scripts/gen-font-widths.mjs`, which drives *this app's own Chromium*
  over CDP with the exact `measureText` context the renderer draws with; `advanceUnits`
  prefers those numbers and falls back to the Helvetica AFM estimate (bold ×
  `BOLD_FACTOR`) only for faces outside the table. Static text no longer goes through
  FFmpeg's font engine at all: the exporter asks the renderer for the very raster the
  preview draws (natural text box, cached), so the file gets real Chromium shaping instead
  of an advance-table estimate. Drawtext is the fallback for animated, footage-filled and
  keyframed text; there each wrapped line is its own drawtext inside the clip box
  (`measureText` wraps at 0.9 of the frame, `borderw`/`shadowx` pad it), so a caption that
  wraps at a big size stays inside the frame — and because both sides share the same
  advances it breaks at the same words: `node tmp/export-wrap-e2e.mjs` snapshots the real
  filter graph mid-export and matches the per-line payloads against the preview's wrap,
  line for line (Arial Black, 4 lines, exact), while `node tmp/text-layer-e2e.mjs` proves
  the static path is pixel-close (SSIM 0.986 / PSNR 32.1 dB against the live preview).
- *Numeric fields — typing, suffixes, steppers*: every committed number field (`NumField` —
  the caption Style rows, the Inspector's `%`/`°` rows, the Audio tab's seconds fields)
  edits the bare number: the unit suffix is a non-editable `.ts-sfx` adornment, because
  inside the editable value it compounded on every keystroke ("99%" → "9%%99%") and
  `Number()` never parsed a commit, and each field carries ▲▼ stepper arrows that step by
  its own increment (10^-digits, or the Audio tab's explicit seconds step). Both are
  Windows-UI additions in the spirit of the original's scrubbable fields, which remain
  unported.
- *Scrub audio — done*, with residuals. `ScrubAudioEngine` + `ScrubAudioOutput` are ported:
  50 ms grains at 48 kHz with the original's 3 ms edge fade (`scrubGrain.ts`, unit-tested),
  one grain at a time with interrupt-per-grain, reverse grains read backwards (tape scrub),
  2 s PCM windows fetched from main over the UI-only `media:audioWindow` IPC (ffmpeg accurate
  input seek), direction-biased window starts with the grain-fits-one-window clamp, a 256-
  window LRU, 0.5 s prefetch, one-second retry backoff, and end-of-file derived from a short
  window. Where the original reads one pre-mixed preview asset, this build synthesizes each
  grain from the timeline's active clips — the same clips, `volumeAt` gains and mute
  conditions `syncAudio` drives during playback. Triggers: the preview strip drag, the
  **timeline ruler drag** (added in this slice — the port previously had click-to-seek only;
  press now does the original's `beginPlayheadScrub`: clears the marker selection, pauses
  if playing, sets `scrubbing`, clamps to the timeline's reach, and window-level move/up
  listeners finish the drag), and the Arrow/Shift-Arrow step keys (`.audibleStep*`: forced
  direction, pause first). Residuals: the keyframe-lane value drags seek without grains
  (the original scrubs there too), no edge auto-scroll while a ruler drag runs off-viewport,
  and the meter follows envelopes rather than ingesting each grain.
- *`denoise_audio` — done*, with residuals. The whole depth is ported: `AudioEnhancer`'s
  bake now runs in main through ffmpeg (`analysis/denoiseBake.ts` → `afftdn` at a fixed
  depth, `.writing` temp + rename, stale siblings removed, UI-only `media:denoiseBake` IPC —
  the MCP surface stays at 50) and caches `EnhancedAudio/<mediaRef>_<sizeMtime>_wet.m4a` with
  the original's size/mtime keying; the renderer memoises per-media `baked/baking/failed`
  exactly like `EditorViewModel.denoiseBaked/InFlight/Failed`, including the documented retry
  ("adjust Strength to retry" — a failure sticks for the configuration that produced it until
  a Strength/enable change re-arms it), and `attachDenoise()` runs `enhancePendingDenoises()`
  after every timeline change (the original's project-open path). Playback blends like
  `CompositionBuilder.insertDenoisedTwin`: a wet `<audio>` twin plays lockstep with the
  source at `denoiseAmount`, the source at `1 − amount`, both under the clip's `volumeAt`,
  track and preview mute; scrub grains mix the same blend from `wet:`-namespaced PCM windows
  fetched fire-and-forget (dry-full until a twin window covers, the pre-rebuild behaviour);
  the export graph restructures `audioChain` into a raw-signal `asplit`, gates only the wet
  branch, and `amix`es the two chains with `normalize=0` (per-clip label tags keep the graph
  unique; the `afftdn … dry/wet-blended like the preview` warning surfaces in the export
  sheet). The Inspector's Timing section gains `AudioTab.denoiseRow`'s row — label + help,
  Strength percent field, enable checkbox, hover reset, and the baking/failure status lines —
  committing through the same `denoise_audio` tool agents call (Strength-less enable keeps
  the clip's current amount, `setDenoise` parity; **semantic deviation**: `enabled:false`
  removes the effect where the original keeps it present-but-disabled). Evidence: unit tests
  for the cache contract, the grain blend and the export graph, plus `tmp/denoise-e2e.mjs`
  (18 checks — toggle/percent/reset, bake + cache hit, wet-twin playback at the exact blend
  gain, wet scrub windows, a real video export whose audio decodes audibly, byte-identical
  restore) and screenshot `ui-78`. Residuals: the bake is ffmpeg's spectral gate, not the
  original's DeepFilterNet3 MLX model (no bundled speech-enhancement model — the blend and
  UX around it are the original's), the meter reads the dry gain only (the wet twin isn't
  metered), and scrubbing into a denoised span can play one dry-full grain while the first
  twin window lands (windows are fetched on demand, never prefetched).
- *Account chrome — done, later removed (Dec 2026)*, with honest stubs. The editor title bar
  gained `UserAvatarButton` (`AccountChrome.tsx`) directly behind the Export capsule (the original's
  `TitleBarTrailingView` order): a 26px hover-highlight box around the signed-out
  `person.crop.circle` glyph with the "Sign in" help, opening `AccountPopoverCard` — the
  280px card in the original's signed-out / `isMisconfigured` state: identity block (30px
  `person.fill` avatar + "Signed out" — `displaySecondaryText` is nil while signed out),
  the plan/credits block gated away with no account, then the footer rows in order —
  **Settings** opens the real Settings dialog, **Feedback** is disabled with the reason in
  its tooltip (the original's window submits through `AccountService.sendFeedback`, an
  unreachable backend), and **Sign in** keeps the original action → `lastError` flow by
  writing the honest reason (the Home window's exact wording) into the card's red error
  line instead of opening Google OAuth (no "Opening Google…" busy state to show). Row
  labels and tooltips run through `t()` (`Signed out` / `Settings` / `Feedback` /
  `Sign in` are original L10n keys); dismissal is outside-click + Escape like a SwiftUI
  popover, and the card closes on scroll/resize so it never strands at stale coordinates.
  `IdentityStrip` is deliberately absent from the Home and Settings sidebars: the original
  gates it on `!isMisconfigured` (Settings) / `isSignedIn` (Home) and this build is
  permanently misconfigured, so the sidebars' existing honest sign-in rows are the correct
  port (the Settings ▸ Account pane keeps the original's signed-out copy — see *Settings*
  above). **Fixed alongside**: the marker ripple chevron menu hangs off the same tool row
  and was being clipped away entirely — the tool row's `overflow-x: auto` (the
  narrow-preset scroller) coerces `overflow-y` to `auto` and clips anything absolutely
  anchored below it (`overflow-y: clip` next to a scroll axis computes to `hidden`, so a
  CSS-only reopen cannot work); both menus now anchor `position: fixed` from their
  button's viewport rect, and the e2e hit-tests their centers to prove they paint (the
  timeline used to answer for them). Not ported, backend-shaped: signed-in identity, plan
  label, credits bar, upgrade/sign-out rows, the Feedback window. Evidence at the time:
  `tmp/account-e2e.mjs` (12 checks) and screenshot `ui-79`; the avatar and that harness were
  removed with the toolbar cleanup, because a permanently signed-out icon was a dead entry
  point. The honest reason now lives in `src/renderer/account.ts`.
- *Skills tools — done*, the original's full stack. **Backend** (`src/main/skills.ts`, the
  port of `SkillStore.swift` / `Skill.swift` / `SkillCatalog.swift`): skills live as
  `~/.palmier/skills/<id>/SKILL.md` with the line-based frontmatter parser (double-quoted
  values, body starts after the closing fence), `requiredFields` validation, the surgical
  `replacingFields` patch (in-place field lines, wholesale body replacement, fence-less
  rebuild from defaults), `sha12` content hashes, `suggestedID` slugs, the `new-skill` /
  `-2` / `-3` collision loop (identical-content preferred id is idempotent, different
  content throws), delete = ledger-suppress first → folder removal → rollback on failure,
  and the `.installed.json` ledger (v1 shape + the legacy flat map). `SkillCatalog` fetches
  `palmier-io/palmier-skills`' `catalog.json` (reachable here: 13 entries) with a
  `<storage>/skill-catalog.json` cache and the original's honest `lastError` path;
  `PALMIER_SKILLS_BASE` overrides the base (bare path or `file://` — the tests install from
  a local fixture through it). The launch sync (`AppDelegate.startSkillSync`) runs on every
  boot: refresh → `shouldAutomaticallyInstall` per entry — so a fresh machine auto-installs
  all 13 community skills, modified local copies are never clobbered, and suppressed
  (deleted) ids never return, exactly the Swift policy matrix. **Agent tools**
  (`agent/skilltools.ts`): `read_skill` + `manage_skills` join the agent loop as the
  original's `AgentTool.inAppAgent = all + [readSkill, manageSkills]` — MCP keeps its
  50-tool surface untouched while the in-app agent now runs 52, with the Swift validation
  strings byte-for-byte (unknown-field listing, one-line/length limits 120/500/50000,
  `A skill with id '…' already exists…`, the `status` / `skill{id,name,description}` /
  `changed` receipts) and the `# Skills` section appended to the system prompt only when
  the index is non-empty. **Pane** (`SkillsPane.tsx`, the port of `SkillsPane` /
  `SkillRows` / `SkillDetailSheet` / `SkillDeleteConfirmation` / `SkillExternalAgentMenu`):
  live segment counts, search with the four empty states (No Installed / No Community /
  No Matching / Community Skills Unavailable + Try Again), the + draft flow, the ⋯ menu
  (Open Skills Folder / Refresh Community Skills), rows with Local / Community / Update
  available / Modified chips and Install / Update / Open + trash actions, the 720 px detail
  sheet (view + monospace edit with Save Changes, inline title rename, Update from catalog,
  Add to External Agent → Claude/Codex/Cursor copy under the `palmier-` prefix with the
  "Added to %@" toast + Open link, ⋯ → Reveal in Explorer / Delete Skill, the
  frontmatter-validation save alert with Keep Editing / Discard Changes), and the delete
  confirmation. **Faithful quirks kept**: the UI creates `new-skill` base folder ids (only
  the agent tool passes `preferredID`), the title field wins over the document's name line
  on save, and the sheet stays in *edit* mode after the first save. **Deviations**: the
  instructions preview is plain pre-wrapped text (this build ships no Markdown renderer),
  "Show in Finder" became "Reveal in Explorer", `displayPath` collapses the home with
  native `~\` separators. The external OpenCode skill file (`integrations/README.md`)
  remains a separate, complementary mechanism. Evidence: `skills.test.ts` (32) +
  `agent/skilltools.test.ts` (10), `tmp/skills-e2e.mjs` (46 checks) and screenshot
  `ui-80`.
- *Clip Settings Mismatch — done*, the placement gate from
  `EditorViewModel+ProjectSettings.swift`. **Gate** (`src/main/projectsettings.ts`, the port
  of `checkProjectSettings` + `addClipsWithSettingsCheck`): every *user* placement — the
  media tile's "+", a tile dropped on a lane, and an Explorer drop (which now imports the
  whole batch first, gates once, then places, exactly like `addClipsWithSettingsCheck`
  wraps the Finder flow) — asks main via `project:placementCheck` before its `add_clips`.
  No video in the batch → proceed. The first clip ever (`!settingsConfigured`) silently
  adopts its source fps/resolution through the same engine as the `set_project_settings`
  tool (frame rescale + transform re-fit + the "Change Project Settings" undo entry; a
  flag-only flip stays out of the undo history, matching the original's snapshot guard).
  A later video onto an empty, configured timeline comes back `mismatch` with the clip's
  values — fps only while *every* timeline is empty (`canAdoptFPS`), unknown dimensions
  falling back to the project's, first video in placement order deciding the batch. The
  agent's `add_clips` never gates (as in the original). **Sheet**
  (`SettingsMismatchDialog.tsx`, the port of `ProjectSettingsMismatchView`): the 360 px
  card over the editor — title/subtitle, the Project/Clip grid with monospace values and
  the differing ones flagged in this build's timecodeAmber (the original's `.orange`),
  and **Keep Current** / **Change to Match** capsules; it carries no dismissal of its own.
  Both buttons release the parked placement; "Change to Match" first applies
  `set_project_settings {fps, width, height}` (a refusal keeps the sheet up — the port's
  even-pixel rounding can leave nothing to change, which the original's engine cannot
  hit). The renderer keeps the original's `pendingSettingsMismatch` /
  `pendingSettingsContinuation` pair in the store. Evidence: `projectsettings.test.ts`
  (12 checks), `tmp/mismatch-e2e.mjs` (33 checks) and screenshot `ui-81`.
- *Agent panel extras — done*, the four conveniences from `AgentPanelView` /
  `AgentInputBox`. **Starter prompt cards**: the empty state's "Ask anything, or start with:"
  list of the original's seven `AgentStarterPrompt`s — ids, L10n titles and verbatim prompt
  bodies kept — with hand-drawn SF Symbol stand-ins for `scissors` /
  `rectangle.on.rectangle.angled` / `film` / `music.note` / `metronome` / `captions.bubble` /
  `rectangle.portrait`; a card only *fills* the composer (`populatePrompt`: draft set,
  mentions cleared, nothing sent). **In-panel pickers**: the `AgentInputBox` bottom-bar
  leading tools — a Model select over the shared `KNOWN_MODELS` catalog (picking across
  providers switches `provider` with the model, the original's model → provider map; a custom
  current model leads the list) beside the original's own bundled logo PNGs
  (`Images/Agents/claude.png`, `Images/LabLogos/logo-openai.png`), the Reasoning-effort
  ladder writing the same stored field Settings ▸ Agent edits, and the BYOK key lamp (new
  `config.byok` — a stored key for the active provider, distinct from `hasKey`, which also
  covers key-less local endpoints like Ollama); this build's old `provider · model + ⚙`
  config row and "No API key configured" banner are gone, superseded by these.
  **Scroll-to-latest**: the `isScrolledFromBottom` overlay button, bottom-right of the
  message list while more than 80 px from its end, smooth-scrolling back on click; auto-scroll
  keeps the original's message-count / streaming-flag yanks and additionally follows streaming
  text growth *only while at the bottom*, so scrolling up to read (and the button itself)
  survives an in-flight stream. **Credits CTA**: `missingKeyState` exactly where the original
  shows it — the empty state when `!canStream`, above the input whenever messages exist — with
  the "Log in for 250 free credits" capsule (`gift.fill`) whose action keeps the original's
  `signInWithGoogle` door; this build's account service is the original's *misconfigured* one
  (`BackendConfig` ships no Clerk key, so sign-in is a guarded no-op) and, like
  the Home window's sign-in row, it surfaces the honest NO_BACKEND reason instead of
  pretending to reach Google — then "First-time sign-ups only" and the underlined
  "or add your own {Anthropic,OpenAI} key" link, which opens Settings on the **Agent** pane
  (`setSettingsOpen(true, 'agent')` → the store's `settingsTab`, the port of
  `SettingsWindowController.show(tab:)`). Deviations: the model catalog is this build's real
  API IDs (the original's hosted-only `AgentModel` values would 404 against live endpoints,
  the same call the Settings pane made) and the effort ladder stays the four-step one that
  pane ships for both providers (the original's seven `AgentReasoningEffort` cases are
  gated per provider upstream of the panel). Evidence: `tmp/agent-extras-e2e.mjs`
  (57 checks) and screenshots `ui-82` / `ui-83`.

---

## License

`MIT` for the original application code in this repository (see [`LICENSE`](../LICENSE)).
Bundled FFmpeg/ffprobe binaries are separate GPL-3.0-or-later components.

An independent, behaviour-compatible reimplementation of Palmier Pro by **Palmier, Inc.**
(the original macOS app is GPLv3). This project ships no Palmier source code and has no
affiliation with or endorsement by Palmier, Inc.
