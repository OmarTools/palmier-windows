<p align="center">
  <img src="docs/media/logo.png" alt="Palmier Pro" width="120">
</p>

# Palmier Pro for Windows

**A behaviour-faithful Windows port of an AI-native video editor — rebuilt from a Swift/AppKit codebase in Electron, React and TypeScript, with a 50-tool MCP server that lets an AI agent edit the same timeline a human does.**

[![CI](https://github.com/OmarTools/palmier-windows/actions/workflows/ci.yml/badge.svg)](https://github.com/OmarTools/palmier-windows/actions/workflows/ci.yml)
![Platform](https://img.shields.io/badge/platform-Windows%2010%2F11-0078D4?logo=windows&logoColor=white&style=flat-square)
![Electron](https://img.shields.io/badge/Electron-31-47848F?logo=electron&logoColor=white&style=flat-square)
![React](https://img.shields.io/badge/React-18-61DAFB?logo=react&logoColor=111&style=flat-square)
![TypeScript](https://img.shields.io/badge/TypeScript-5.5-3178C6?logo=typescript&logoColor=white&style=flat-square)
![MCP](https://img.shields.io/badge/MCP-50%20tools-6E56CF?style=flat-square)
![Tests](https://img.shields.io/badge/tests-285%20passing-2ea043?style=flat-square)
![License](https://img.shields.io/badge/license-MIT-blue?style=flat-square)
[![Download](https://img.shields.io/badge/download-Windows%20installer-2ea043?logo=windows&logoColor=white&style=flat-square)](https://github.com/OmarTools/palmier-windows/releases/latest)

## Quick start

**Windows 10/11 (x64).** No Node.js, FFmpeg or account is required.

1. **Install** — download the [latest Windows installer](https://github.com/OmarTools/palmier-windows/releases/latest) (currently `Palmier-Pro-Setup-0.7.6.exe`) and run it. The build is unsigned, so SmartScreen may say “Windows protected your PC”: choose **More info → Run anyway**. The installer adds **Palmier Pro** to the Start menu.
2. **Open a project** — launch **Palmier Pro**, then choose **New Project** or **Open Project** on Home. The editor, media panel, preview and timeline are ready immediately.
3. **Connect an agent** — while Palmier is open it serves MCP at `http://127.0.0.1:19789/mcp`. Confirm the listener under **Settings ▸ Agent ▸ Integrations** (on by default), then add it to your client:

   | Client | One-time setup |
   |---|---|
   | **OpenCode** | `opencode mcp add palmier --global --url http://127.0.0.1:19789/mcp` |
   | **Claude Code** | `claude mcp add --transport http palmier http://127.0.0.1:19789/mcp` |
   | **Cursor** | merge [`integrations/cursor.mcp.json`](integrations/cursor.mcp.json) into `.cursor/mcp.json` |
   | **Claude Desktop** | use the stdio bridge — see [`integrations/README.md`](integrations/README.md) |
   | **Built-in agent** | open the Agent panel and add an Anthropic or OpenAI-compatible key in **Settings ▸ Agent** |

   Then ask the agent: **“Call `get_timeline` on Palmier, then add a title at 2 seconds.”** A timeline JSON reply means you are connected. The endpoint and manual setup are also in the app under **Help ▸ MCP Instructions**; the full tool list is under [MCP control](#mcp-control).

Building from source instead? See [Run it](#run-it).

---

<img src="docs/media/editor.png" alt="Palmier Pro for Windows editor — media panel, preview, inspector and timeline" width="100%">

> **For reviewers:** the two-minute tour is **Why this is interesting → Architecture → Findings**. Every number below came from a script in this repository; the exhaustive port log lives in [`docs/PARITY.md`](docs/PARITY.md).
>
> Unofficial, independent reimplementation, MIT-licensed. Palmier Pro is © Palmier, Inc.; the original macOS app is GPLv3. This project is not affiliated with or endorsed by Palmier, Inc.

---

## Why this is interesting

Porting a video editor is not mainly a UI exercise. The hard part is keeping **behaviour** intact when the media stack changes underneath: AVFoundation becomes FFmpeg, AppKit split views become CSS flex trees, SwiftUI state becomes a React store, and a native menu bar becomes Electron's. Then there is the second constraint: every edit — human or AI — must land in **one document model, one validation path, and one undo history**.

This repository is the result of treating that as a parity-engineering problem rather than a rewrite:

- **One command door.** Toolbar buttons, menu items, keyboard shortcuts, the in-app agent and external MCP clients all call `executeTool(name, args, source)`. An AI edit and a UI edit are the same kind of event, so undo, autosave and validation cannot drift apart.
- **Two renderers, one look.** The preview is a React/canvas compositor; the export is an FFmpeg filter graph. They are verified against each other frame by frame (SSIM/PSNR/MAD), not assumed to match.
- **Evidence over screenshots.** 25 Vitest files (285 tests) plus live CDP-driven harnesses that create scratch projects, drive the real UI, read the resulting document over MCP, and clean up after themselves.
- **Honest limits.** Where the original depends on macOS-only or cloud-only services, this port says so in the UI, the tool response and the docs instead of faking a result.

**Skills demonstrated:** TypeScript · React 18 · Electron · Node.js · state modelling · FFmpeg filter graphs · canvas compositing · MCP / LLM tool design · JSON Schema · Windows APIs · automated UI verification · CI.

---

## At a glance

| | |
|---|---|
| **Product** | Desktop video editor with media library, multi-timeline editing, inspector, keyframes, captions, colour, transitions and an export queue |
| **Stack** | Electron 31 · React 18 · TypeScript 5.5 · Zustand · FFmpeg (`ffmpeg-static`) · `@huggingface/transformers` |
| **AI surface** | In-process MCP server on `http://127.0.0.1:19789/mcp`, **50 tools**, streamable HTTP + a bundled stdio bridge |
| **Project format** | Original `.palmier` package format, opened and written unchanged |
| **Tests** | **25 files / 285 unit tests**; live e2e harnesses with 8–93 checks each |
| **CI** | GitHub Actions on `windows-latest`: typecheck → unit tests → production build |
| **Licence** | MIT (application code); bundled FFmpeg is GPL-3.0-or-later |

<p align="center">
  <img src="docs/media/top-bar.png" alt="The native top bar: project name in the window title, global commands in the menus, and the MCP endpoint under Help" width="92%">
  <br>
  <em>The native top bar carries the project name and global commands; the timeline strip keeps only timeline tools.</em>
</p>

---

## Architecture

The original's split is preserved: a document-owning main process, a rendering renderer, and one execution path shared by every caller.

```mermaid
flowchart LR
  subgraph R["Renderer · React 18"]
    direction TB
    UI["Toolbar · menus · shortcuts"]
    AG["In-app Agent panel"]
    ED["Timeline · Inspector · Media panel"]
    PV["Preview compositor<br/>canvas, per-pixel"]
  end

  subgraph M["Main process · Electron 31 / Node"]
    direction TB
    DOOR["executeTool(name, args, source)<br/>the one door"]
    STORE[("EditorStore<br/>document · undo · autosave")]
    MCP["MCP server<br/>127.0.0.1:19789"]
    EXP["FFmpeg exporter<br/>filter graph + job queue"]
    PKG[("palmier:// protocol<br/>range-capable media")]
  end

  UI -->|IPC action| DOOR
  AG -->|tool_use| DOOR
  MCP -->|JSON-RPC tools/call| DOOR
  DOOR --> STORE
  STORE -->|snapshot| ED
  STORE -->|snapshot| PV
  STORE --> EXP
  PKG -.->|bytes| PV
  EXP --> OUT["MP4 · MOV · FCPXML · XMEML"]
```

A single edit, whichever door it comes through:

```mermaid
sequenceDiagram
  autonumber
  actor H as Human
  actor A as AI agent
  participant D as executeTool
  participant S as EditorStore
  actor V as Preview
  H->>D: split_clips
  A->>D: split_clips (MCP)
  D->>S: validate · apply · record undo
  S-->>D: new snapshot
  D-->>V: state change
  Note over H,A: One command path, one undo history
```

The verification loop is the other half of the architecture:

```mermaid
flowchart LR
  S["Swift source<br/>(behaviour)"] --> P["TypeScript port"]
  P --> U["285 unit tests"]
  P --> L["Live e2e harness<br/>CDP + JSON oracles"]
  L --> E["Measured evidence<br/>SSIM · PSNR · MAD · check counts"]
  E -->|gap found| P
  E --> D["docs/PARITY.md"]
```

**Why the store lives in main:** `capture_frame`, `inspect_color` and text rasterisation need the renderer's real pixels and real font shaping, but the document must stay valid while windows open and close. Keeping the store in main gives MCP, Home, Help and the editor one source of truth without a second database or a service to start.

---

## Findings

These are the questions that took the longest to answer, and the measurements that settled them. They are written the way a lab notebook would record them: question, method, result, consequence.

### 01 · Preview and export can agree to the pixel

**Question.** Does an FFmpeg filter graph actually reproduce the canvas compositor, or does export merely look “close enough”?

**Method.** Render the same timeline twice — once through `capture_frame`, once through `export_project` — scale the preview capture to project resolution, and compute SSIM/PSNR per frame. For transitions and fades, compare the per-frame mean absolute difference against a noise control.

**Result.** Static styled text: **SSIM 0.986 / PSNR 32.1 dB**. Projective text tilt: **SSIM 0.99 / PSNR 34 dB**. All four transitions and every fade case land at the noise floor: **MAD 1.2–4.4** against a **2.3–2.5** control, with zero export warnings.

**Consequence.** Export is treated as the same look rendered by a second engine, not a second design. The diff harnesses are part of the repo (`scripts/transition-smoke.mjs`, `scripts/xfade-diff.mjs`, `tmp/text-layer-e2e.mjs`).

### 02 · Windows' 32k command line is a real ceiling

**Question.** Why did a caption-heavy export fail with `spawn ENAMETOOLONG` when the same graph is fine on macOS?

**Method.** Plan a 40-cue project with `dryRun`, measure the generated filter graph, then render it end to end.

**Result.** A 36+ cue timeline produces **more than 45,000 characters** of `-filter_complex` — past Windows' ~32k `CreateProcess` argument limit. Moving the graph into `-filter_complex_script <file>` removes the ceiling; the same project then renders, and `range:{30,90}` exports exactly 2 seconds.

**Consequence.** Graph size is now a build-time concern, not a platform surprise. The verified path is in `tmp/wo4-verify.mjs` (27 checks).

### 03 · Font metrics cannot be estimated

**Question.** Can the exporter compute text layout from font tables and reproduce the preview?

**Method.** Compare a Helvetica-only width estimate against the real ink box of an Arial Black caption, then replace the estimate with the same `rasterizeText` PNG the preview draws and diff the exported frame against the capture.

**Result.** The estimate measured a 967 px line as fitting; the real ink was **1,235 px** and clipped. With the renderer's raster, eight stress cases (baseline, Arial Black 160, Segoe UI 200 + border/shadow, Arabic 140, left/right-aligned 180, typewriter 160, Arabic word-slide 150) keep **at least a 1 px margin** on every side. The export then matches the preview at **SSIM 0.986 / PSNR 32.1 dB**.

**Consequence.** Shared pixels beat shared formulas. Drawtext remains only for animation presets, footage fills and keyframed text — and those cases say so in a counted warning before the render.

### 04 · One tool door makes undo honest

**Question.** If the UI and an AI agent edit the same timeline, can they share history without special cases?

**Method.** Route every edit through `executeTool`, then use live harnesses to perform the same gesture from the UI and from MCP and count undo entries.

**Result.** Split, insert, ripple trim, duplicate-drag and drop-insert each produce **one undo step** per gesture. The exceptions are documented rather than hidden: ripple delete issues one `ripple_delete_ranges` per track, and Trim to Playhead is a move + property write, so each is more than one entry.

**Consequence.** The AI is not a second-class editor with a private mutation path. It is another caller of the same command, and the history label reflects the tool that ran (`Add Text (Agent)` included).

### 05 · Small input conventions decide cross-platform feel

**Question.** Why did the same wheel gesture zoom differently after the port?

**Method.** Instrument the timeline wheel handler, compare AppKit's ~10-point notch with Chromium's ~100 px delta, and test Ctrl+scroll, pinch, two-finger scroll and Shift+wheel separately.

**Result.** Dividing the delta by 10 restores the Swift curve (≈1.49× per notch), the frame under the cursor stays anchored, and the residual offset is **0.8 CSS px** at DPR 1.25 — the same backing-scale quantisation AppKit lands on. Ctrl+scroll pans ~50 px per notch while a small pixel-delta pinch still zooms.

**Consequence.** Platform conventions are part of parity. The harness (`tmp/gaps-live.mjs`, 93 checks) distinguishes a physical wheel notch from a pinch by delta shape rather than by guessing.

---

## Verification

| Gate | Result |
|---|---|
| `npm run typecheck` | Both tsconfigs clean |
| `npm test` | **25 files / 285 tests passing** |
| `npm run build` | Production bundle builds |
| GitHub Actions | `windows-latest` — typecheck, tests, build |

Live harnesses (they create a scratch project, drive the real UI over CDP, read the document back, and clean up):

| Harness | Checks | What it proves |
|---|---:|---|
| `node tmp/gaps-live.mjs` | 93 | Ctrl+scroll pan, Alt-drag duplicate, ripple trim/insert, FCPXML 1.10–1.14, HEVC 10-bit HDR |
| `node tmp/text-layer-e2e.mjs` | 28 | Exact static-text export; SSIM/PSNR against the live preview |
| `node tmp/wo4-verify.mjs` | 27 | Frame bridge, full timeline dumps, 50 tool schemas, >45k-char graph, range export |
| `node tmp/toolbar-clean.mjs` | 20 | Toolbar cleanup: no brand/project/MCP/avatar; title carries the project |
| `node tmp/customres-e2e.mjs` | 19 | Custom resolution sheet: validation, aspect preview, odd→even rounding |
| `node scripts/markers-smoke.mjs` | 18 | Marker create/update/delete and every error path |
| `node tmp/thumb-e2e.mjs` | 15 | Home thumbnails: backfill, live write, card flip |
| `node tmp/i18n-flip.mjs` | 8 | Arabic UI + native-menu rebuild + settings restore |
| `node scripts/mcp-smoke.mjs` | 50 tools | Every MCP tool round-trips |
| `node scripts/stdio-smoke.mjs` | 50 tools | The stdio ↔ HTTP bridge, handshake through tool calls |

The complete record — every ported surface, every deviation, every probe — is in **[`docs/PARITY.md`](docs/PARITY.md)**.

---

## MCP control

The server runs **in-process with the document store** (streamable HTTP, JSON-RPC 2.0):

| | |
|---|---|
| Endpoint | `http://127.0.0.1:19789/mcp` |
| Enable switch | **Settings ▸ Agent ▸ Integrations** — persists the preference, starts/stops the listener live |
| Handshake | `initialize` (`2025-06-18`) → `notifications/initialized` → `tools/call` |
| Responses | `{ jsonrpc, id, result: { content: [{ type: "text", text }], isError } }`; text payloads are JSON |
| Discovery | `resources/read` on `palmier://tools` returns every tool's JSON Schema |

```bash
node scripts/call.mjs get_timeline '{}'
node scripts/call.mjs set_clip_properties '{"clipIds":["c1"],"opacity":0.5}'
node scripts/call.mjs export_project '{"mode":"video","dryRun":true}'   # plan + warnings, no render
node scripts/call.mjs export_project '{"mode":"video","wait":true}'     # render and wait
```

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
| Colour & effects | `apply_color` `apply_effect` `inspect_color` `denoise_audio` |
| Generation* | `list_models` `generate_video` `generate_image` `generate_audio` `upscale_media` |
| Feedback | `send_feedback` |

\* Honest stubs in this build — see [Limitations](#limitations).

### Connect a client

```bash
# OpenCode — project scope is already in opencode.json
opencode mcp add palmier --global --url http://127.0.0.1:19789/mcp

# stdio-only clients (Claude Desktop, Windsurf, Cline, …)
node scripts/mcp-stdio.mjs
```

Ready-to-paste configs for Claude Code, Claude Desktop and Cursor are in [`integrations/`](integrations/). The stdio bridge keeps a client session alive while the app is down and answers every call with a clear “start the app first” error instead of dropping the pipe.

---

## Run it

**Prerequisites:** Windows 10/11, Node.js 20+, npm. FFmpeg is bundled — no system install.

```bash
npm ci
npm run dev        # Vite renderer + Electron; MCP on http://127.0.0.1:19789/mcp
```

```bash
npm test           # 25 files / 285 Vitest tests
npm run typecheck  # node + web tsconfigs
npm run build      # production bundle → out/
npm start          # run the production build
npm run pack       # unpacked Windows app → release/win-unpacked/
npm run dist       # NSIS installer → release/Palmier-Pro-Setup-<version>.exe
```

The installer embeds the app icon and registers Palmier Pro in the Start menu; the unpacked build is the quickest way to check a packaged run without installing. `npm run icons` regenerates every icon size from `build/icon.svg`.

Projects live in `Documents\Palmier Pro\*.palmier`; exports default to `Downloads`. A plain launch opens the project browser, and the last project's autosave is restored when you open it again.

---

## Repository map

```
src/
  main/                 Electron main process
    index.ts            windows, native menu, IPC, lifecycle
    store.ts            EditorStore — document, undo, autosave
    mcp/                50-tool MCP server + executeTool + schemas
    export/             FFmpeg graph builder, job queue, HDR, FCPXML
    analysis/           Whisper transcription, VAD, beat detection
  renderer/             React editor
    Toolbar.tsx         timeline-local command strip
    Timeline.tsx        tracks, clips, drag/trim/ripple gestures
    Inspector.tsx       video/adjust/audio tabs, crop, keyframes
    compositor.ts       one preview path for screen and capture_frame
  shared/               document model, tilt maths, text metrics, i18n
build/                app icon master (SVG) + generated PNG/ICO set
scripts/                MCP smoke tests, fixtures, diff/report tools
tmp/                    live e2e harnesses and measured screenshots
docs/PARITY.md          the long-form port & verification log
```

---

## Limitations

This is a port, not a reimplementation, and the places where the original depends on macOS-only or cloud-only services are stated rather than simulated:

- **Generative models** — `list_models` returns an empty set; the four generation tools return an explicit “no models available” error.
- **Transcription** — Apple's on-device SpeechAnalyzer is replaced by Whisper via `@huggingface/transformers` (first use downloads ~40 MB, then runs offline).
- **Silence detection** — Silero VAD is replaced by an energy VAD over the same 32 ms cells.
- **Beat detection** — the CoreML model is replaced by a DSP pipeline (spectral-flux onsets → autocorrelation tempo → snapped grid), verified on a 120 BPM click track.
- **Account surface** — there is no Palmier account backend in this build; the signed-out avatar was removed from the editor rather than left as a dead button. The Agent panel's sign-in affordance states the reason.
- **Export approximations** — keyframed effects and keyframed text export at their clip-start value; some effects map to the nearest FFmpeg filter. Every approximation is counted in a warning shown before the render, in the job response, and in the export queue.
- **Home extras** — sample projects, Google sign-in, onboarding/update overlays are not ported.

---

## Licence & attribution

The original application code in this repository is released under the **MIT** licence (see [`LICENSE`](LICENSE)). Bundled FFmpeg and ffprobe binaries remain **GPL-3.0-or-later** components with their own licence texts (see [`THIRD-PARTY-NOTICES.md`](THIRD-PARTY-NOTICES.md)); they are invoked as separate programs and are not part of the MIT-licensed source.

Palmier Pro is © Palmier, Inc. This is an independent, behaviour-compatible reimplementation of the macOS app (itself GPLv3); it ships no Palmier source code and is not affiliated with or endorsed by Palmier, Inc.

Built and maintained by [@OmarTools](https://github.com/OmarTools).
