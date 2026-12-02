/**
 * MCP tool catalog — faithful port of `Sources/PalmierPro/Agent/Tools/ToolDefinitions.swift`.
 * 50 tools are exposed over MCP — the original's exact MCP set. (`read_skill` /
 * `manage_skills` are in-app-only in the original too — `AgentTool.inAppAgent = all +
 * [readSkill, manageSkills]` — and are ported as agent-loop tools in
 * `agent/skilltools.ts`, never over MCP. The external OpenCode skill file remains a
 * separate mechanism, see `integrations/README.md`.)
 */

export type Json = { [k: string]: any }

const S = (description: string, extra: Json = {}): Json => ({ type: 'string', description, ...extra })
const N = (description: string, extra: Json = {}): Json => ({ type: 'number', description, ...extra })
const I = (description: string, extra: Json = {}): Json => ({ type: 'integer', description, ...extra })
const B = (description: string, extra: Json = {}): Json => ({ type: 'boolean', description, ...extra })
const A = (items: Json, description: string, extra: Json = {}): Json => ({ type: 'array', items, description, ...extra })
const E = (values: string[], description: string): Json => ({ type: 'string', enum: values, description })
const OBJ = (properties: Json, required: string[] = [], description?: string): Json => {
  const out: Json = { type: 'object', properties }
  if (required.length) out.required = required
  if (description) out.description = description
  return out
}

export interface ToolDef {
  name: string
  description: string
  inputSchema: Json
}

// ---------------------------------------------------------------------------
// shared fragments
// ---------------------------------------------------------------------------

const BLEND_MODES = ['normal', 'darken', 'multiply', 'colorBurn', 'lighten', 'screen', 'colorDodge',
  'overlay', 'softLight', 'hardLight', 'difference', 'exclusion', 'hue', 'saturation', 'color', 'luminosity']

const LAYOUTS = ['full', 'side_by_side', 'top_bottom', 'pip_bottom_right', 'pip_bottom_left',
  'pip_top_right', 'pip_top_left', 'grid_2x2', 'grid_3x3', 'grid_4x4', 'main_sidebar', 'three_up', 'three_stack']

const MATTE_ASPECTS = ['Project', '16:9', '9:16', '1:1', '4:3', '9:14', '2.4:1']

const TEXT_ANIMATIONS = ['off', 'popIn', 'slideUp', 'typewriter', 'wordReveal', 'wordSlide', 'highlightPop', 'highlightBlock',
  'fadeIn', 'zoomIn', 'wordFade', 'wordPop', 'wordRise', 'wordBounce', 'wordWave', 'wordSpin']

const FILL_MODES = ['color', 'footage', 'inverted']

const textTransformProperties = (): Json => ({
  x: N('Normalized horizontal anchor of the unrotated text box: the left edge for left alignment, center for center alignment, or right edge for right alignment.'),
  y: N('Normalized vertical center.'),
  rotation: N('Clockwise Z-axis degrees.'),
  rotationX: N('Static X-axis perspective rotation in degrees. Positive tips the top edge away from the viewer.', { minimum: -89, maximum: 89 }),
  rotationY: N('Static Y-axis perspective rotation in degrees. Positive brings the right edge toward the viewer.', { minimum: -89, maximum: 89 })
})

const outlineObject = (): Json => OBJ({
  enabled: B('Enable the outline.'),
  color: S('Outline color hex.'),
  width: N('Width in canvas points.', { minimum: 0, maximum: 40 })
})

const shadowObject = (): Json => OBJ({
  enabled: B('Enable the shadow.'),
  color: S('Shadow color hex. Six-digit colors preserve the current opacity.'),
  opacity: N('Shadow opacity.', { minimum: 0, maximum: 1 }),
  offset: OBJ({ x: N('Horizontal offset.', { minimum: -200, maximum: 200 }), y: N('Vertical offset.', { minimum: -200, maximum: 200 }) }),
  blur: N('Blur radius in canvas points.', { minimum: 0, maximum: 100 })
})

const backgroundObject = (): Json => OBJ({
  enabled: B('Enable the background box.'),
  color: S('Background color hex. Six-digit colors preserve the current opacity.'),
  opacity: N('Background opacity.', { minimum: 0, maximum: 1 }),
  padding: OBJ({ x: N('Horizontal padding.', { minimum: 0, maximum: 300 }), y: N('Vertical padding.', { minimum: 0, maximum: 300 }) }),
  center: OBJ({ x: N('Horizontal center offset.', { minimum: -500, maximum: 500 }), y: N('Vertical center offset.', { minimum: -500, maximum: 500 }) }),
  cornerRadius: N('Corner radius in canvas points.', { minimum: 0, maximum: 300 }),
  outline: OBJ({
    color: S('Background outline color hex.'),
    width: N('Background outline width in canvas points.', { minimum: 0, maximum: 40 })
  })
})

const textStyleProperties = (detailed: boolean): Json => {
  const props: Json = {
    fontName: S('Font PostScript name.'),
    fontSize: N('Font size in canvas points.', { minimum: 12, maximum: 300 }),
    widthScale: N('Glyph width multiplier. 1 preserves the font\'s original width.', { minimum: 0.1, maximum: 10 }),
    heightScale: N('Glyph height multiplier. 1 preserves the font\'s original height.', { minimum: 0.1, maximum: 10 }),
    bold: B('Bold font trait.'),
    italic: B('Italic font trait.'),
    underline: B('Draw a line below the text.'),
    strikethrough: B('Draw a line through the text.'),
    overline: B('Draw a line above the text.'),
    tracking: N('Spacing between characters in canvas points.', { minimum: -20, maximum: 100 }),
    lineSpacing: N('Additional spacing between lines in canvas points.', { minimum: -100, maximum: 300 }),
    fontCase: E(['mixed', 'uppercase', 'lowercase'], 'Non-destructive display casing.'),
    alignment: E(['left', 'center', 'right'], 'Text alignment.'),
    color: S('Text color as #RGB, #RRGGBB, or #RRGGBBAA.'),
    blur: N('Whole-layer Gaussian blur in 1080p canvas pixels. Blurs glyphs, outline, shadow, and background; 0 removes it.', { minimum: 0, maximum: 100 }),
    outline: outlineObject(),
    shadow: shadowObject(),
    background: backgroundObject()
  }
  if (detailed) return props
  // abbreviated variant: strip nested descriptions
  const strip = (o: Json): Json => {
    const out: Json = {}
    for (const [k, v] of Object.entries(o)) {
      if (v && typeof v === 'object' && v.type === 'object' && v.properties) {
        out[k] = { type: 'object', properties: strip(v.properties), ...(v.required ? { required: v.required } : {}) }
      } else {
        out[k] = { ...(v as any) }
        delete out[k].description
      }
    }
    return out
  }
  return strip(props)
}

const styleObject = (detailed: boolean): Json => {
  const base: Json = {
    type: 'object',
    properties: textStyleProperties(detailed),
    description: detailed
      ? 'Partial text-style patch. Omitted properties keep existing values (updates) or the app\'s default style (new text and captions). Set only what the user asked for; omit the whole object when they didn\'t specify a look.'
      : 'Same partial style patch as update_text. Omit entirely unless the user asked for specific styling; omitted = app default style.'
  }
  return base
}

const EFFECT_CATALOG = `• blur.gaussian — Gaussian Blur: radius (0…100px, default 8)
• blur.sharpen — Sharpen: amount (0…2, default 0.4)
• blur.noiseReduction — Noise Reduction: amount (0…1, default 0)
• blur.motion — Motion Blur: radius (0…100px, default 0), angle (-180…180°, default 0)
• stylize.invert — Invert: no params
• stylize.grain — Film Grain: amount (0…1, default 0), size (0.5…4, default 1.5)
• stylize.vignette — Vignette: amount (-1…1, default 0), midpoint (0…1, default 0.5), roundness (-1…1, default 0), feather (0…1, default 0.5)
• stylize.glow — Glow: intensity (0…1, default 0), radius (0…100px, default 20), threshold (0…1, default 0.6), warmth (0…1, default 0)
• detail.clarity — Clarity & Haze: clarity (-1…1, default 0), dehaze (-1…1, default 0)
• key.chroma — Chroma Key: keyHue (0…1, default 0.333), tolerance (0…1, default 0), softness (0…1, default 0.1), spill (0…1, default 0.5)`

// ---------------------------------------------------------------------------
// The catalog
// ---------------------------------------------------------------------------

export const TOOL_DEFINITIONS: ToolDef[] = [
  // ---------------------------------------------------------------- projects
  {
    name: 'manage_project',
    description: 'List, open, create, or close Palmier projects for this MCP session. `list` = known projects + session-active/visible state; `open` by name/id/.palmier path; `create` with optional name/fps/aspectRatio/quality; `close` saves and closes (optionally another open project). Opening/creating changes only this session\'s target; closing always saves first; never deletes projects or files.',
    inputSchema: OBJ({
      action: E(['list', 'open', 'create', 'close'], 'Project operation.'),
      name: S('Project name. For open/close, matched case-insensitively; for create, defaults to \'Untitled Project\'.'),
      id: S('Project id returned by action=\'list\'. Used by open or close.'),
      path: S('Filesystem path to a .palmier package. Used by open or close.'),
      fps: I('Create only. Optional timeline frame rate (1-120).'),
      aspectRatio: S('Create only. Optional canvas aspect ratio as width:height, such as \'16:9\', \'3:2\', or \'2.39:1\'.'),
      quality: E(['720p', '1080p', '2K', '4K'], 'Create only. Optional resolution preset applied to the aspect ratio.')
    }, ['action'])
  },

  // --------------------------------------------------------------- timelines
  {
    name: 'get_timeline',
    description: 'Always call first in a session. Returns project settings (fps, resolution, totalFrames, durationSeconds), tracks with stable `trackId`, their current index, type and clips, plus `canGenerate`. Frames are `[start, end)`; linked audio folds into the clip as `audio`; default-equal fields omitted; graded clips carry `color` (apply_color vocabulary); other effects as `effects: [{type, params}]`; caption clips appear only as `captionGroups` summaries (unless `captionDetail`).',
    inputSchema: OBJ({
      startFrame: I('Optional. Window start (inclusive); only clips intersecting [startFrame, endFrame) are returned. Omit both startFrame and endFrame for the whole timeline — never pass a zero-width window. Tracks report totalClips when the window hides some.'),
      endFrame: I('Optional. Window end (exclusive); must be greater than startFrame. Omit for the whole timeline.'),
      captionDetail: B('Optional. true expands captionGroups into per-clip [clipId, startFrame, endFrame, text] rows. Combine with a window; only needed to edit individual caption clips.')
    })
  },
  {
    name: 'inspect_timeline',
    description: 'Renders the composited timeline at given frame(s) — stacked video tracks with transforms/opacity/crop/edges/keyframes plus text and caption overlays — to verify edits landed. Frames carry a 0–1 coordinate grid and burned-in frame number; metadata lists visible clip ids top-down. `depth:"full"` additionally returns the complete serialized timeline (every track and clip with all fields) — use it instead of writing a JSON-dump helper.',
    inputSchema: OBJ({
      startFrame: I('Project frame to render (default 0). With no endFrame, a single frame is returned.'),
      endFrame: I('Optional. Sample maxFrames evenly across [startFrame, endFrame) instead of one frame.'),
      maxFrames: I('Frames to sample when endFrame is set (default 6, max 12).'),
      depth: E(['summary', 'full'], 'Optional. Default summary. full adds `timeline`: the complete serialized timeline (all clip fields — transform, effects, keyframes, text, animation, transitions).')
    })
  },
  {
    name: 'create_timeline',
    description: 'Creates a timeline and switches to it. Without `from` it\'s empty and inherits fps/resolution; with `from` it\'s a full copy (versioning primitive — all ids are new). Undoable. Timelines can be nested via `add_clips` with `timelineId` as `mediaRef`.',
    inputSchema: OBJ({
      name: S('Optional display name. Defaults to \'Timeline N\', or \'<source> copy\' when duplicating.'),
      from: S('Optional timelineId to duplicate instead of creating empty.')
    })
  },
  {
    name: 'set_active_timeline',
    description: 'Switches the active timeline every read/edit tool targets. Always re-read `get_timeline` after switching. Switch to a nested sequence\'s `mediaRef` to edit its contents.',
    inputSchema: OBJ({ timelineId: S('Timeline id from get_media\'s timelines list (or a sequence clip\'s mediaRef).') }, ['timelineId'])
  },
  {
    name: 'manage_markers',
    description: 'Creates/updates/deletes one persistent timeline marker. Zero duration = one frame; positive = half-open. Status: `open` awaiting work, `review` ready for approval (only after applying+verifying), `resolved` only on explicit user approval.',
    inputSchema: OBJ({
      action: E(['create', 'update', 'delete'], 'Marker operation.'),
      markerId: S('Required for update/delete. From get_timeline.'),
      name: S('Marker name.'),
      startFrame: I('Timeline frame.'),
      durationFrames: I('0 for a point; positive for a range.'),
      color: S('#RGB, #RRGGBB, or #RRGGBBAA.'),
      comment: S('Marker comment.'),
      status: E(['open', 'review', 'resolved'], 'Marker status.')
    }, ['action'])
  },
  {
    name: 'set_project_settings',
    description: 'Change fps, resolution, or aspect ratio. Pass `fps`, explicit `width`+`height`, `aspectRatio`, or `quality`. `aspectRatio` preserves the short-edge resolution unless `quality` is also given; explicit width/height can\'t combine with `aspectRatio`/`quality`. Existing clips are re-fitted (auto-fit transforms recalc, frame positions rescale on fps change). Undoable.',
    inputSchema: OBJ({
      fps: I('Frame rate in frames per second. Common values: 24, 25, 30, 48, 50, 60.'),
      width: I('Canvas width in pixels. Requires height for an exact resolution. Mutually exclusive with aspectRatio and quality.'),
      height: I('Canvas height in pixels. Requires width for an exact resolution. Mutually exclusive with aspectRatio and quality.'),
      aspectRatio: S('Canvas aspect ratio as width:height, such as \'16:9\', \'3:2\', or \'2.39:1\'. Preserves the current short edge, or uses quality when supplied. Mutually exclusive with width/height.'),
      quality: E(['720p', '1080p', '2K', '4K'], 'Resolution quality preset — scales the short edge to the target while preserving the current (or specified) aspect ratio.')
    })
  },
  {
    name: 'export_project',
    description: 'Queues an export using the Export dialog\'s modes. `video` (H.264/H.265/ProRes/HEVC 10-bit HDR - the last is QuickTime .mov, BT.2020 HLG), `xml` (XMEML → Premiere), `fcpxml` (Resolve/FCP; carries text/transform/crop/opacity/keyframes that xml can\'t; `fcpxmlVersion` 1.10-1.14), `palmier` (self-contained package). Omit `outputPath` → unique file in `~/Downloads`. Existing files overwritten by default (`overwrite=false` refuses). `dryRun:true` builds the ffmpeg graph and returns the plan (duration, size, `graphChars`, `warnings`) without rendering. Every response — including a plain submit — now carries `warnings` up front, before the render starts. `wait:true` blocks until the job finishes (or `timeoutMs` elapses) and returns the final status/path/warnings/error. `range` exports just a project-frame window for fast iteration. Video-mode enum rejections name the valid values, e.g. `codec: expected one of H.264, H.265, ProRes, HEVC 10-bit HDR.`',
    inputSchema: OBJ({
      mode: E(['video', 'xml', 'fcpxml', 'palmier'], 'Optional. Default video. Use xml for Premiere Pro, fcpxml for DaVinci Resolve or Final Cut Pro.'),
      codec: E(['H.264', 'H.265', 'ProRes', 'HEVC 10-bit HDR'], 'Video mode only. Optional. Default H.264. `HEVC 10-bit HDR` encodes Main10 BT.2020 HLG into QuickTime (.mov), converting the SDR preview frames to HDR instead of only relabelling them.'),
      resolution: E(['720p', '1080p', '2K', '4K', 'Match Timeline'], 'Video mode only. Optional. Default Match Timeline.'),
      outputPath: S('Optional. Absolute destination path. If omitted, a unique project-named file is written to ~/Downloads. If no extension is provided, the mode\'s extension is appended.'),
      overwrite: B('Optional. Default true, matching the UI save flow. false refuses when outputPath already exists.'),
      fcpxmlTarget: E(['resolve', 'fcp'], 'fcpxml mode only. Optional, default resolve. Davinci Resolve and Final Cut interpret crop and position values differently; pick the app the file will be imported into.'),
      fcpxmlVersion: E(['1.10', '1.11', '1.12', '1.13', '1.14'], 'fcpxml mode only. Optional, default 1.10 (Resolve 18+, Final Cut Pro 10.6+). 1.11 and 1.12 need Resolve 21+ (FCP 10.7+/10.8+), 1.13 needs FCP 11+, 1.14 needs FCP 12+. The document body is identical; only the version attribute changes.'),
      timelineId: S('Optional. Timeline to export (from get_timeline\'s timelines list). Defaults to the active timeline. Not valid for palmier mode, which packages every timeline.'),
      dryRun: B('Optional. Build the export graph and return the plan (duration, output size, filtergraph character count, every approximation warning) without rendering or writing a file. Use this to sanity-check a long export before committing to it.'),
      wait: B('Optional. Block until the export reaches a terminal state (completed/failed/canceled) or timeoutMs elapses, then return the final status, path, warnings, and error. Default false (fire-and-forget; poll manage_exports).'),
      timeoutMs: I('Optional. wait:true only. Milliseconds to block before giving up and returning the current status (default 600000 = 10 min). On timeout the job keeps running; poll manage_exports.'),
      range: OBJ({
        startFrame: I('First project frame to export (inclusive). 0 = timeline start.'),
        endFrame: I('Last project frame to export (exclusive). Must be after startFrame.')
      }, [], 'Video mode only. Optional. Export just this project-frame window instead of the whole timeline. The window starts at output frame 0 — handy for fast iteration on a slice without re-rendering the full duration.')
    })
  },
  {
    name: 'manage_exports',
    description: '`list` returns exports newest first (jobId, filename, path, status, progress %, warnings/result). `cancel` needs the exact `jobId`; waiting jobs are dequeued, active jobs start canceling. Cancel only on user request or to undo a just-queued wrong export; never infer "stuck" from elapsed time alone.',
    inputSchema: OBJ({
      action: E(['list', 'cancel'], 'Export operation.'),
      jobId: S('Required for cancel. Exact jobId from export_project or manage_exports list.')
    }, ['action'])
  },

  // ------------------------------------------------------------------ media
  {
    name: 'get_media',
    description: 'Library inventory: assets, folders, timelines. Call before referencing any asset. Reports name, type, durationSeconds, width/height/fps, hasAudio, folder path, generation prompt; `generationStatus` only while async work is unresolved. Filters: `ids` (cheap polling), `folder` (includes subfolders), `pending:true`. Filtered reads return just matching assets; unfiltered reads also include `folders` and `timelines`.',
    inputSchema: OBJ({
      ids: A(S('Asset id.'), 'Optional. Return only these asset ids — the cheap way to poll a generation placeholder.'),
      folder: S('Optional folder path filter, e.g. \'B-roll/Sunset\'. Includes subfolders.'),
      pending: B('Optional. true returns only assets with an unresolved generationStatus.')
    })
  },
  {
    name: 'inspect_media',
    description: 'Look at an asset before using it. Images → image + dimensions + EXIF; video → sample frames + audio transcription; audio → transcription; Lottie → evenly sampled frames over gray. Frames overlay a 0–1 grid. Segments are `[text, start, end]` tuples capped at 400 in source seconds (project frames when `clipId` set) with `nextStartSeconds` paging; `wordTimestamps` adds word tuples capped at 10000. `overview=true` gives a one-image storyboard.',
    inputSchema: OBJ({
      mediaRef: S('Asset ID from get_media.'),
      clipId: S('Optional. A clip referencing this mediaRef; transcript times come back as project frames for that clip (out-of-range entries dropped).'),
      maxFrames: I('Video and Lottie. Sample frame count (default 6, max 12).'),
      startSeconds: N('Video/audio. Source-time window start; scopes frames and transcription.'),
      endSeconds: N('Video/audio. Window end (default: asset duration).'),
      wordTimestamps: B('Video/audio. Add word-level [text, start, end] tuples (capped at 10000). Use for word-boundary edits like filler-word removal.'),
      overview: B('Video only. One storyboard grid of visually distinct, timestamped moments instead of frames.'),
      language: S('Optional BCP-47 language tag of the spoken audio (e.g. \'es\', \'fr\', \'ja\', \'zh-Hans\').')
    }, ['mediaRef'])
  },
  {
    name: 'search_media',
    description: 'Content search: `visual` matches asset names, generation prompts, and folder paths (lexical substring — no embedding model ships in this build yet, see the README); `spoken` matches exact keywords against transcripts or parsed subtitle text. Groups rank independently, scores uncalibrated (ordering only). Hits are source-second ranges — pass `[startSeconds, endSeconds]` straight to `add_clips`.',
    inputSchema: OBJ({
      query: S('What to find. Visual: a caption-style scene description. Spoken: the words to match.'),
      scope: E(['visual', 'spoken', 'both'], 'Optional. Default both.'),
      mediaRef: S('Optional. Restrict the search to one asset from get_media.'),
      limit: I('Optional. Max hits per group (default 10, max 50).')
    }, ['query'])
  },
  {
    name: 'import_media',
    description: 'Import external media. `source` sets **exactly one** of `url` (HTTPS, background download, max 1 GB), `path` (absolute local file/dir, referenced in place; dirs imported recursively mirroring subfolders), `bytes` (base64, ~15 MB base64 ≈ 11 MB; `mimeType` required), or `matte` (generated solid-color PNG). Types: video (mov, mp4, m4v), audio (mp3, wav, aac, m4a, aiff, aifc, caf, flac), image (png, jpg, jpeg, tiff, heic), subtitle (srt, vtt). URL imports return `status:"downloading"` (poll `get_media`); others finish inline `status:"ready"`.',
    inputSchema: OBJ({
      source: OBJ({
        url: S('HTTPS URL. Pre-signed URLs are fine but must not expire mid-download.'),
        path: S('Absolute local file or directory path, readable by the Palmier process. Files are referenced in place and must remain available. A directory is imported recursively and its folder structure is replicated as media folders.'),
        bytes: S('Base64-encoded media data. Prefer url or path for anything over ~10MB.'),
        matte: OBJ({
          hex: S('Hex color, e.g. \'#000000\' or \'#FFFFFF\'.'),
          aspectRatio: E(MATTE_ASPECTS, 'Defaults to Project (timeline resolution). Other values use the project\'s short edge.')
        }, ['hex'], 'Generates a solid-color PNG matte instead of importing a file.'),
        mimeType: S('Required when bytes is set. Optional override for url when its path has no usable extension. Accepted: video/mp4, video/quicktime, audio/mpeg, audio/wav, audio/aac, audio/mp4, image/png, image/jpeg, image/tiff, image/heic, application/x-subrip, text/vtt.')
      }, [], 'Exactly one of url, path, bytes, or matte must be set. mimeType is required when bytes is set; for url it acts as a type-inference override.'),
      name: S('Display name in the library. Defaults to the filename derived from url/path, or \'Imported asset\' for bytes.'),
      folder: S('Optional destination folder path, e.g. \'B-roll/Sunset\'. Created if missing. Omit for the project root.')
    }, ['source'])
  },
  {
    name: 'capture_frame',
    description: 'Capture one frame as a full-resolution PNG asset. `timelineFrame` = composited active-timeline image (transforms, crop, edges, color, effects, text, captions); `mediaRef` + `sourceSeconds` = raw source frame. Exactly one mode. Resulting `mediaRef` is ready for `add_clips`/generation refs/`inspect_media`. Undoable.',
    inputSchema: OBJ({
      timelineFrame: I('Project frame in the active timeline. Use this alone for the composited timeline image.'),
      mediaRef: S('Video asset ID from get_media. Use with sourceSeconds for a raw source frame.'),
      sourceSeconds: N('Source time in seconds for mediaRef. May equal durationSeconds to select the final decodable frame.'),
      name: S('Optional media-library name for the captured PNG.')
    })
  },
  {
    name: 'organize_media',
    description: 'One undoable reorganization: create folders, move, rename, delete. Items are asset ids, timelineIds, or folder **paths** (folders never have ids; destinations created if missing). Arrays apply in order (createFolders → moves → renames → deletes) but item references resolve against the pre-call library (only `into` may name folders created in the same call). Deleting an asset removes its clips (`clipsRemoved`); deleting a folder deletes contents (timelines move to root); last timeline can\'t be deleted.',
    inputSchema: OBJ({
      createFolders: A(S('Folder path.'), 'Folder paths to ensure exist, e.g. [\'Hero shots/Takes\']. Existing folders are left alone.'),
      moves: A(OBJ({
        items: A(S('Asset id, timeline id, or folder path.'), 'Asset ids, timeline ids, and/or folder paths to move.'),
        into: S('Destination folder path; created if missing. Omit to move to the project root.')
      }, ['items']), 'Each entry files items into one destination folder.'),
      renames: A(OBJ({
        item: S('Asset id, timeline id, or folder path.'),
        name: S('New display name (a name, not a path — renaming never moves).')
      }, ['item', 'name']), 'Rename entries.'),
      deletes: A(S('Asset id, timeline id, or folder path.'), 'Asset ids, timeline ids, and/or folder paths to delete.')
    })
  },

  // ------------------------------------------------------------ clips+tracks
  {
    name: 'add_clips',
    description: 'Place assets on the timeline as one undoable action. Asset type must suit the track (video/image interchangeable; audio needs audio track); a video asset with audio auto-creates its linked audio clip. `trackIndex` optional: omit on **all** entries to auto-create one shared video track (behind existing visuals — track 0 renders on top) and one shared audio track (below existing audio); set it on **every** entry to target existing tracks; mixing is rejected. Same-track overlap → existing clips trimmed/split/removed (overwrite). `mediaRef` may be a timelineId (nested `mediaType:"sequence"`; cycles/empty timelines rejected).',
    inputSchema: OBJ({
      entries: A(OBJ({
        mediaRef: S('ID of the media asset from get_media'),
        trackIndex: I('Optional. Track index (0-based). Omit on every entry to auto-create one shared track per asset zone (video/audio).'),
        startFrame: I('Timeline frame position to place the clip (project frames).'),
        endFrame: I('Optional. Occupy timeline frames [startFrame, endFrame) — a gap from get_timeline copies straight in. For stills and frame-exact fills. Mutually exclusive with source.'),
        source: A(N('Source seconds value.'), 'Optional. [startSeconds, endSeconds] — which span of the source to use, in source seconds. For stills this is the display length in seconds. Omit both for the whole asset. Mutually exclusive with endFrame.')
      }, ['mediaRef', 'startFrame']), 'Clips to add. Each entry is validated up front; one bad entry rejects the whole call with no partial state.')
    }, ['entries'])
  },
  {
    name: 'insert_clips',
    description: 'Insert at a single point and **ripple**: every clip at/after `atFrame` shifts right (nothing overwritten). Entries lay end-to-end from `atFrame`; the push equals total entry duration and applies to the target track, every sync-locked track, and the audio track used by auto-linked audio. `trackIndex` required. One undo step; one bad entry rejects the call.',
    inputSchema: OBJ({
      trackIndex: I('Track index (0-based, from get_timeline) to insert into and ripple.'),
      atFrame: I('Timeline frame (project frames) where insertion begins. Every clip at or after this frame on rippled tracks shifts right by the total inserted duration.'),
      entries: A(OBJ({
        mediaRef: S('ID of the media asset from get_media.'),
        source: A(N('Source seconds value.'), 'Optional. [startSeconds, endSeconds] — which span of the source to use, in source seconds; for stills, the display length. Mutually exclusive with durationFrames.'),
        durationFrames: I('Optional. Exact length in project frames (entries stack end-to-end, so they have lengths, not positions). Mutually exclusive with source.')
      }, ['mediaRef']), 'Clips to insert, placed sequentially from atFrame. Validated up front; one bad entry rejects the call.')
    }, ['trackIndex', 'atFrame', 'entries'])
  },
  {
    name: 'move_clips',
    description: 'Move clips to new track/frame in one undo step. Each move needs `clipId` plus at least one of `toTrack`/`toFrame`. Destination overlap resolved like `add_clips`. Linked partners follow as a start-frame delta (preserves L/J cuts).',
    inputSchema: OBJ({
      moves: A(OBJ({
        clipId: S('The clip ID to move.'),
        toTrack: I('Destination track index (0-based). Omit to keep the clip on its current track.'),
        toFrame: I('Destination start frame. Omit to keep the clip at its current start.')
      }, ['clipId']), 'Per-clip move requests. At least one of toTrack or toFrame is required per entry.')
    }, ['moves'])
  },
  {
    name: 'remove_clips',
    description: 'Remove clips by id in one undo step; a clip in a link group takes its whole group (UI linked-delete behavior).',
    inputSchema: OBJ({ clipIds: A(S('Clip ID to remove.'), 'Clip IDs to remove.') }, ['clipIds'])
  },
  {
    name: 'manage_clip_links',
    description: 'Link/unlink clips without moving/trimming. `link` merges touched groups and requires ≥2 clips of different media types; `unlink` dissolves each member\'s full group. Use unlink before independent J/L-cut trims, relink after.',
    inputSchema: OBJ({
      action: E(['link', 'unlink'], 'Link operation.'),
      clipIds: A(S('Clip ID.'), 'Clip IDs involved.')
    }, ['action', 'clipIds'])
  },
  {
    name: 'manage_tracks',
    description: 'Reorder/name/configure/remove tracks in one undo action. Prefer `trackId`; numeric indexes use call-time order. Index 0 renders on top; reorder destinations stay within the track\'s type zone. Arrays run reorder → set → remove. User names returned separately from generated V1/A1 labels. Returns receipts + resulting order.',
    inputSchema: OBJ({
      reorder: A(OBJ({
        trackId: S('Stable track ID from get_timeline.'),
        index: I('Track to move (0-based, current order).'),
        to: I('Exact destination index in the same type zone.')
      }, ['to']), 'Moves, applied in order.'),
      set: A(OBJ({
        trackId: S('Stable track ID from get_timeline.'),
        index: I('Track to change (0-based, current order).'),
        muted: B('Silence/unsilence the track\'s audio.'),
        hidden: B('Exclude/include a video track in the render.'),
        syncLocked: B('Whether ripple edits shift this track along.'),
        name: S('Prefer exactly one short word with no spaces. Avoid generic suffixes: use Main, Brand, Headline, Outro, Product, Dialogue, Music, SFX, Ambience, or Foley. Preserve an exact user-supplied name and pass an empty string to clear it.', { maxLength: 80 })
      }), 'Track changes.'),
      remove: A({ type: ['integer', 'object'], properties: { trackId: S('Stable track ID from get_timeline.') } }, 'Tracks to remove with all their clips. Prefer {trackId}; bare integers are legacy current indexes.')
    })
  },
  {
    name: 'split_clips',
    description: 'Split at cut points in one undo action — inserts a boundary only, never trims or shifts. Two modes (exactly one): `splits` = `[{clipId, atFrame}]`; or `trackIndex` + `frames`. Frames must fall strictly inside a clip; multiple cuts on one clip allowed; duplicates ignored; linked partners split at the same frame and right halves regrouped; one bad cut rejects the call.',
    inputSchema: OBJ({
      splits: A(OBJ({ clipId: S('The clip ID to split'), atFrame: I('Project frame to split at (strictly between clip start and end)') }, ['clipId', 'atFrame']), 'Explicit cuts. Each item is {clipId, atFrame}.'),
      trackIndex: I('Track to cut (use with \'frames\')'),
      frames: A(I('Project frame to cut.'), 'Project frames to cut on trackIndex; each is matched to the clip containing it.')
    })
  },
  {
    name: 'ripple_delete_ranges',
    description: 'Cut ranges and close gaps in one undo step (filler/dead-air fast path). Two modes (exactly one): `trackIndex` (project-frame ranges across any clips on that track; `units` must be `frames`) or `clipId` (clamped to that clip; `units` `seconds` or `frames`). Overlapping ranges merge; linked partners cut together; remaining clips shift left; sync-locked tracks shift (refusal names the blocking track — pass it in `ignoreSyncLockedTracks` to cut anyway). Returns the anchor track\'s post-cut layout.',
    inputSchema: OBJ({
      trackIndex: I('Cut project-frame ranges spanning every clip they cross on this track, in one call. Mutually exclusive with clipId; requires units \'frames\'.'),
      clipId: S('Cut ranges within this single clip only, clamped to its visible span. Mutually exclusive with trackIndex.'),
      ranges: A(A(N('Range boundary value.'), 'Range pair [start, end] (end > start). In the unit given by \'units\'.', { minItems: 2, maxItems: 2 }), 'Ranges to remove.'),
      units: E(['seconds', 'frames'], 'Interpretation of range values. \'frames\' (default) = project/timeline frames. \'seconds\' = source-media seconds (clipId mode only).'),
      ignoreSyncLockedTracks: A(I('Track index.'), 'Track indices to exempt from sync-lock for this call only. Their clips stay put instead of shifting to close the gap.')
    }, ['ranges'])
  },
  {
    name: 'swap_clip_media',
    description: 'Replace a clip\'s source, preserving edit, timing, framing, effects, keyframes. Linked clips sharing the source update together. Replacement must be same source type, contain audio if needed, and cover the current source range. Text, nested-timeline, and multicam clips refused (use `change_cam`).',
    inputSchema: OBJ({ clipId: S('Clip ID from get_timeline.'), mediaRef: S('Replacement asset ID from get_media.') }, ['clipId', 'mediaRef'])
  },
  {
    name: 'set_clip_properties',
    description: 'Apply the same generic property values to one or more clips in one undo action (duration/trim/speed/volume/opacity/fades/edges/transform/crop/blendMode/transition). Not for preview layout — use `apply_layout`. Speed 1.0 normal; `volumeDb` −60…+15; opacity 0–1; fades multiply existing keyframes (per clip, not linked); trims are **source offsets in project frames**. Setting volume/opacity/rotation/crop clears respective keyframes; use `set_keyframes` for animation. Timing changes retime the clip. Unknown fields rejected.',
    inputSchema: OBJ({
      clipIds: A(S('Clip ID to update.'), 'Clip IDs to update. The property values below apply to every clip in this list.'),
      durationFrames: I('New duration in frames.'),
      trimStartFrame: I('SOURCE-media offset, NOT a timeline frame: frames trimmed off the start of the source — measured in PROJECT frames.'),
      trimEndFrame: I('SOURCE-media offset, NOT a timeline frame: frames trimmed off the end of the source, in PROJECT frames.'),
      speed: N('Playback speed multiplier (default 1.0). >1 speeds up, <1 slows down.'),
      volumeDb: N('Volume in decibels from −60 through +15. 0 dB keeps source level; −60 dB is mute. Clears existing volume keyframes.', { minimum: -60, maximum: 15 }),
      opacity: N('Opacity 0.0-1.0. Clears any existing opacity keyframes.'),
      fadeInFrames: I('Fade length from the clip\'s first frame. 0 clears it.', { minimum: 0 }),
      fadeOutFrames: I('Fade length ending at the clip\'s last frame. 0 clears it.', { minimum: 0 }),
      fadeInInterpolation: E(['linear', 'smooth'], 'Curve for the fade in. Omit to keep the current curve.'),
      fadeOutInterpolation: E(['linear', 'smooth'], 'Curve for the fade out. Omit to keep the current curve.'),
      edgeRounding: N('Video, image, Lottie, and nested timeline clips only. Uniform edge rounding from 0 (square) to 1 (half the shorter visible edge).', { minimum: 0, maximum: 1 }),
      edgeSoftness: N('Edge feathering from 0 (crisp) to 1 (half the shorter visible edge).', { minimum: 0, maximum: 1 }),
      transform: OBJ({
        centerX: N('Normalized horizontal center.'), centerY: N('Normalized vertical center.'),
        width: N('Normalized width.'), height: N('Normalized height.'),
        rotation: N('Clockwise degrees.'),
        flipHorizontal: B('Mirror across the vertical axis.'),
        flipVertical: B('Mirror across the horizontal axis.')
      }, [], 'Single-clip only — not for split screen, PIP, or grid (use apply_layout). Partial transform; omitted fields keep current values. Static rotation uses clockwise degrees and clears rotation keyframes.'),
      crop: OBJ({
        left: N('Inset from the source left edge, 0–1.'), top: N('Inset from the source top edge, 0–1.'),
        right: N('Inset from the source right edge, 0–1.'), bottom: N('Inset from the source bottom edge, 0–1.')
      }, [], 'Static source crop for video, image, Lottie, and nested timeline clips. Partial; omitted edges keep current values. All zeros restore the full source. Clears crop keyframes.'),
      blendMode: E(BLEND_MODES, 'Video/image clips only. How the clip composites over the tracks below it. \'normal\' is the default and clears any blend. Rejected on text/audio clips.'),
      transitionOut: {
        ...OBJ({
          type: E(['crossDissolve', 'dipToColor', 'wipeLeft', 'wipeRight'],
            'Transition shape, rendered over the cut into the NEXT clip on the same track.'),
          durationFrames: I('Transition length in frames.', { minimum: 1 }),
          color: S('dipToColor only: hex colour to dip through, e.g. "#ff0000". Defaults to black.')
        }, [], 'Outgoing transition of this clip. The incoming clip must start where this one ends (or overlap it) and needs `trimStartFrame` frames of head handle to dissolve in from — `notes` in the result reports hard cuts and shortened transitions. Visual clips only. Send `null` instead of an object to remove the transition.'),
        type: ['object', 'null']
      }
    }, ['clipIds'])
  },
  {
    name: 'copy_clip_settings',
    description: 'Copy one clip\'s static settings to targets of the same media type (one undo action). Exactly one target mode: `targetClipIds` (refuses mismatched types) or `targetTrack` (+ optional range). Video/image/sequence copy transform, crop, opacity, edges, blend, full effect stack incl. color; text copies typography/style/animation/fill/position/rotation/flips/opacity/effects; audio copies volume + effects incl. denoise. Does **not** copy placement, duration, trims, speed, fades, top-level keyframes, media, links, caption groups, multicam membership.',
    inputSchema: OBJ({
      sourceClipId: S('Clip whose current static settings are copied.'),
      targetClipIds: A(S('Destination clip id.'), 'Explicit destination clips. Every target must have the same mediaType as the source. Use this or targetTrack, not both.'),
      targetTrack: OBJ({
        trackId: S('Stable trackId from get_timeline.'),
        range: A(I('Frame boundary.'), 'Optional [startFrame, endFrame) timeline range. Only intersecting clips are considered; omit for the whole track.', { minItems: 2, maxItems: 2 })
      }, ['trackId'], 'Copy to every matching clip on a track.')
    }, ['sourceClipId'])
  },
  {
    name: 'set_keyframes',
    description: 'Set animated keyframes for **one property of one clip**; replaces that property\'s track (empty array clears). Frames are clip-relative; rows sorted by frame, last duplicate wins; values finite. Row = `[frame, …values, interp?]`, `interp ∈ {linear, hold, smooth}` default `smooth`. Property layouts: `volumeDb [frame,dB]` (−60…15), `opacity [frame,0–1]`, `rotation [frame,degrees]`, `position [frame,topLeftX,topLeftY]`, `scale [frame,width,height]`, `crop [frame,top,right,bottom,left]`, `blur [frame,radius]` (0–100 px). Motion keyframes override static `transform` while active.',
    inputSchema: OBJ({
      clipId: S('The clip ID.'),
      property: E(['volumeDb', 'opacity', 'rotation', 'position', 'scale', 'crop', 'blur'], 'Which property\'s keyframe track to set.'),
      keyframes: A(A({ type: 'number' }, 'Row values.'), 'Replacement keyframe rows. Empty array clears the track. Row shape depends on property — see tool description.')
    }, ['clipId', 'property', 'keyframes'])
  },
  {
    name: 'apply_layout',
    description: 'Arrange clips into named multi-video layouts (split screen, PIP, grid) in one undo action. Each slot gets a clip; the tool computes transform+crop so the clip **fills** its region without stretching (cover-crop), or `fit:\'fit\'` letterboxes. Crop is centered by default; bias with `anchor` (coarse) or `anchorX/anchorY` (continuous 0–1). Two modes — don\'t mix across slots: `mediaRef` slots place new clips, `clipIds` slots re-frame existing clips. Every slot must be filled.',
    inputSchema: OBJ({
      layout: E(LAYOUTS, 'Which layout template to apply.'),
      slots: A(OBJ({
        slot: S('Slot name for the chosen layout (e.g. \'left\', \'inset\', or \'r1c1\' for the top-left grid cell).'),
        mediaRef: S('Asset ID from get_media, or a timelineId to nest as a sequence clip. Use this OR clipIds.'),
        clipIds: A(S('Existing clip id.'), 'Existing clip(s) to frame into this slot — video, image, or nested timeline. Use this OR mediaRef.'),
        anchor: E(['center', 'top', 'bottom', 'left', 'right', 'top_left', 'top_right', 'bottom_left', 'bottom_right'], 'Coarse shortcut for which part of the source to keep when cover-cropping (default center).'),
        anchorX: N('Fine horizontal framing, 0–1: 0 keeps the left edge, 0.5 centers (default), 1 keeps the right.'),
        anchorY: N('Fine vertical framing, 0–1: 0 keeps the top, 0.5 centers (default), 1 keeps the bottom.')
      }, ['slot']), 'One entry per slot of the chosen layout.'),
      startFrame: I('Placement mode only (mediaRef slots). Project frame where the layout begins. Default 0.'),
      endFrame: I('Placement mode only (mediaRef slots). Project frame where the layout ends (exclusive). Required when placing new clips.'),
      fit: E(['fill', 'fit'], 'How each clip fills its slot. \'fill\' (default) covers the slot and center-crops the source (no stretch). \'fit\' letterboxes the whole source inside the slot.')
    }, ['layout', 'slots'])
  },
  {
    name: 'sync_clips',
    description: 'Align targets to a reference clip by shifting (dual-system sound). `auto` uses embedded timecode when both have it (confidence 1.0) else audio cross-correlation; `mode` forces a method. Reference stays put unless a target would land before frame 0. Returns `offsetFrames`, `confidence`, `method` per target; refuses weak matches; refused on multicam clips.',
    inputSchema: OBJ({
      referenceClipId: S('Clip the others align to. Stays put.'),
      targetClipId: S('Single clip to align. Use targetClipIds for several.'),
      targetClipIds: A(S('Clip id.'), 'Clips to align with the reference.'),
      mode: E(['auto', 'audio', 'timecode'], 'auto (default): timecode when available, else audio.'),
      searchWindowSeconds: N('Optional max ± offset to search in seconds.'),
      minConfidence: N('Minimum audio correlation confidence 0–1 (default 0.5).')
    }, ['referenceClipId'])
  },
  {
    name: 'undo',
    description: 'Reverts the latest action from the shared undo history (user\'s or agent\'s). Call only when that action should be reversed; afterwards ids/frames from the reverted action may be invalid — re-read first. Takes no arguments.',
    inputSchema: OBJ({})
  },

  // --------------------------------------------------------------- multicam
  {
    name: 'manage_multicam',
    description: '`create` syncs session media into stamped timeline clips: one program video track, one audio track per mic; angles switch via `change_cam`. `kind`: `angle` = scratch audio, `mic` = program audio, `both` = camera + program. Pin `offsetSeconds` when correlation can\'t align. `ungroup` strips stamps, clips stay put.',
    inputSchema: OBJ({
      create: OBJ({
        members: A(OBJ({
          mediaRef: S('Media asset id from get_media.'),
          kind: E(['angle', 'mic', 'both'], 'angle = camera scratch audio, mic = audio in the mix, both = camera plus program audio.'),
          angleLabel: S('Handle used by change_cam. Default: file name.'),
          offsetSeconds: N('Pin this member\'s group-clock offset instead of correlating.')
        }, ['mediaRef', 'kind']), 'Session source files, at least two.'),
        name: S('Group name. Default: Multicam N.'),
        master: S('angleLabel or mediaRef whose audio clock defines the group. Default: first mic/both member.'),
        startFrame: I('Timeline frame to place the group. Default: timeline end.'),
        searchWindowSeconds: N('Max ± audio sync search window, seconds (default 240).')
      }, ['members'], 'Create a multicam group.'),
      ungroup: OBJ({ groupId: S('Group to dissolve; its clips stay put, unstamped.') }, ['groupId'], 'Dissolve a multicam group.')
    })
  },
  {
    name: 'change_cam',
    description: 'Switch a group\'s angle over frame ranges, full-frame or in a multi-angle layout; batched entries are one undo step; non-recording ranges clamp or skip. Each entry is `{range, angle}` (full-frame) **or** `{range, layout, angles}`. A later full-frame entry over the same range clears the layout.',
    inputSchema: OBJ({
      groupId: S('The multicam group. Or pass clipId.'),
      clipId: S('Any clip of the group on the active timeline.'),
      entries: A(OBJ({
        range: A(I('Frame boundary.'), '[startFrame, endFrame) in timeline frames.'),
        angle: S('angleLabel to show full-frame. Omit when using layout.'),
        layout: E(LAYOUTS.slice(1), 'Multi-angle layout. Grid cells are rNcN counting from the top-left.'),
        angles: A(S('angleLabel.'), 'angleLabels in slot order for layout; [0] is the program slot.')
      }, ['range']), 'Switches to apply, in order. Later entries win on overlap.')
    }, ['entries'])
  },
  {
    name: 'get_multicam',
    description: 'Read a group: members (angleLabel, kind, offsetSeconds, confidence, master), the current program cut as run-length `[angle, startFrame, endFrame)` rows, and occupied track indexes. Window long timelines.',
    inputSchema: OBJ({
      groupId: S('The multicam group id. Or pass clipId.'),
      clipId: S('Any clip of the group on the active timeline.'),
      startFrame: I('Optional window start for program rows.'),
      endFrame: I('Optional window end (exclusive).')
    })
  },

  // ------------------------------------------------------ transcript/silence
  {
    name: 'get_transcript',
    description: 'Transcript of the **current timeline** in project frames — walks every audio/video clip, maps words through trim/speed/position, concatenates in timeline order. Returns clips in timeline order with `words` as `[index, text, startFrame]` rows and `speakers` as run-length turns. Indexes are stable 0-based handles for `remove_words`; capped at 10000 words with `nextStartFrame` paging.',
    inputSchema: OBJ({
      startFrame: I('Optional. Only return words ending after this project frame.'),
      endFrame: I('Optional. Only return words starting before this project frame.'),
      clipId: S('Scope the transcript to a single clip — returns only what that clip says, in project frames.'),
      trackIndex: I('Scope transcription to one current timeline track. Mutually exclusive with clipId.'),
      granularity: E(['words', 'segments'], 'words (default) for cutting with remove_words; segments for cheap sentence-level reading.'),
      language: S('Optional BCP-47 speech language.')
    })
  },
  {
    name: 'remove_words',
    description: 'Text-based editing (fillers, flubs, retakes). `words` = indices or `[start,end]` spans from `get_transcript`; `matches` = exact filler tokens (case/punctuation-insensitive). Resolves to frames, removes surrounding pause (controlled by `cutAggressiveness`), merges adjacent removals, cuts linked A/V, closes gaps. One track per call. Indices shift after running.',
    inputSchema: OBJ({
      words: A({ type: ['integer', 'array'] }, 'Words to remove, by get_transcript index. Each element is either a single index or an inclusive [startIndex, endIndex] span. Mutually exclusive with matches.'),
      matches: A(S('Filler token.'), 'Exact single-word tokens to remove everywhere, case-insensitive with surrounding punctuation ignored, e.g. ["um", "uh", "hmm"].'),
      cutAggressiveness: E(['tight', 'balanced', 'loose'], 'How much silence to leave between the words on either side of a cut.'),
      language: S('Optional BCP-47 speech language for local transcription.')
    })
  },
  {
    name: 'remove_silence',
    description: 'Remove dead air (on-device speech detection) and ripple-close gaps; music/loud ambience never cut. `clipIds` omitted = whole timeline; a scoped selection must cover audio from exactly one track (or one link unit). One undo action; no transcript needed.',
    inputSchema: OBJ({
      clipIds: A(S('Timeline clip id.'), 'Optional timeline clip IDs from get_timeline. Restricts removal to these clips; linked A/V partners are cut with them.', { minItems: 1 }),
      minimumPauseSeconds: N('Minimum quiet, speech-free pause to remove.', { minimum: 0.25, maximum: 3 }),
      speechPaddingSeconds: N('Audio to keep before and after detected speech.', { minimum: 0, maximum: 0.5 })
    })
  },
  {
    name: 'detect_beats',
    description: 'Detect beats/downbeats in a media asset\'s audio on-device; returns source seconds + estimated `bpm`. Cut on downbeats for musical edits. Formula: timeline frame = `startFrame + (B × fps − trimStartFrame) / speed`.',
    inputSchema: OBJ({
      mediaRef: S('Audio or video asset id from get_media.'),
      startSeconds: N('Optional. Return only beats at or after this source-media second.'),
      endSeconds: N('Optional. Return only beats at or before this source-media second.')
    }, ['mediaRef'])
  },

  // -------------------------------------------------------- text + captions
  {
    name: 'add_texts',
    description: 'Add text clips as timeline layers. Omit `trackIndex` on every entry → one new video track behind existing visuals (track 0 renders on top); else set it on every entry. Boxes auto-fit; `transform` sets alignment-relative anchor, vertical center, Z rotation, static X/Y tilt; `style.widthScale/heightScale` stretch glyphs; nested `style` for typography/outline/shadow/background/blur. `fillMode \'footage\'` stencils layers below through glyphs over `style.color` matte (defaults black); `\'inverted\'` = white Difference-blend glyphs. Unknown fields rejected.',
    inputSchema: OBJ({
      entries: A(OBJ({
        trackIndex: I('Existing non-audio track. Omit on all entries to create a new video track behind existing visuals.'),
        startFrame: I('Timeline start frame.'),
        endFrame: I('Occupy timeline frames [startFrame, endFrame) — copy a clip\'s frames pair to title exactly that span.'),
        content: S('Text. Supports \\n.'),
        transform: OBJ(textTransformProperties(), [], 'Optional position and rotation. Omitted x or y uses the default centered position. Size always auto-fits the text.'),
        style: styleObject(false),
        animation: E(TEXT_ANIMATIONS, 'Animation preset; off clears.'),
        highlightColor: S('Active-word hex.'),
        fillMode: E(FILL_MODES, 'color = solid typography (default). footage = stencil layers below through the letter shapes over a matte set by style.color. inverted = white Difference-blended glyphs.')
      }, ['startFrame', 'endFrame', 'content']), 'Text clips to add.')
    }, ['entries'])
  },
  {
    name: 'update_text',
    description: 'Update text clips or a whole `captionGroupId`. Nested `style` is a partial patch; `style.blur` is in 1080p canvas pixels (setting it clears blur keyframes). Content/layout-affecting style changes auto-fit the box preserving the x anchor; `transform` repositions/rotates/tilts without resizing; static Z rotation is clockwise and clears rotation keyframes. Unknown fields rejected.',
    inputSchema: OBJ({
      clipIds: A(S('Text clip id.'), 'Text clip IDs. Optional if captionGroupId is given.'),
      captionGroupId: S('captionGroupId from get_timeline.'),
      content: S('Replacement text. Supports \\n.'),
      transform: OBJ(textTransformProperties(), [], 'Partial position and rotation; omitted fields keep current values. Size remains auto-fit.'),
      style: styleObject(true),
      animation: E(TEXT_ANIMATIONS, 'Animation preset; off clears.'),
      highlightColor: S('Active-word hex.'),
      fillMode: E(FILL_MODES, 'color = solid typography. footage = stencil layers below through the glyphs over a matte set by style.color. inverted = white Difference-blended glyphs.')
    })
  },
  {
    name: 'add_captions',
    description: 'Transcribe spoken audio and create caption clips on their own track. Omit style/animation/transform entirely for the app\'s clean default captions. `trackIndex` picks the track; omit to auto-pick the dominant speech track. `subtitleMediaRef` places an SRT/VTT file\'s cues at authored timecodes (no transcription; mutually exclusive with every other parameter). Returns the caption group summary.',
    inputSchema: OBJ({
      subtitleMediaRef: S('Subtitle asset id (type \'subtitle\'). Places the file\'s cues at their timecodes instead of transcribing. Mutually exclusive with every other parameter.'),
      language: S('BCP-47 speech language.'),
      trackIndex: I('Caption one current timeline track from get_timeline. Omit to auto-detect the dominant speech track.'),
      transform: OBJ(textTransformProperties(), [], 'Caption position and rotation; size is auto-fit per caption.'),
      censorProfanity: B('Mask profanity.'),
      maxWords: I('Max words per caption.', { minimum: 1 }),
      maxCharacters: I('Max characters per caption, including spaces and punctuation. A single word may exceed this limit.', { minimum: 1 }),
      maximumGapSeconds: N('Extend captions to close shorter gaps and hold the final caption for up to this duration. Default 0.5 seconds; 0 disables.', { minimum: 0, maximum: 2 }),
      style: styleObject(false),
      animation: E(TEXT_ANIMATIONS, 'Caption animation preset. Omit for static captions.'),
      highlightColor: S('Active-word hex.')
    })
  },

  // -------------------------------------------------------- color + effects
  {
    name: 'apply_color',
    description: 'Author/refine a color grade with named controls (distinct from `apply_effect`). Returns the clips\' resulting grade as `color` — the same object `get_timeline` shows; pass a whole `color` object back to copy a grade. **Merges** with the current grade (only passed params change; `reset:true` starts neutral). Applies as live editable `color.*` effects.',
    inputSchema: OBJ({
      clipIds: A(S('Clip id.'), 'Clip ids from get_timeline.'),
      reset: B('Start from neutral instead of merging onto the clip\'s current grade. Default false.'),
      color: OBJ({}, [], 'A complete grade object as read from a clip\'s `color` key. Replaces the target clips\' grade — the grade-copy path. Mutually exclusive with reset and individual knobs.'),
      exposure: N('-3…3 EV. Overall brightness in linear light.'),
      contrast: N('0.5…1.5 (1 = neutral).'),
      saturation: N('0…2 (1 = neutral; <1 mutes).'),
      vibrance: N('-1…1 (protects skin tones).'),
      temperature: N('2000…11000 K. HIGHER = WARMER, lower = cooler/bluer (6500 = neutral).'),
      tint: N('-100…100. Positive = green, negative = magenta.'),
      highlights: N('-1…1. Recover (<0) or lift (>0) highlights.'),
      shadows: N('-1…1. Lift (>0) or deepen (<0) shadows.'),
      blacks: N('-1…1. Black point. Negative deepens, positive lifts (faded look).'),
      whites: N('-1…1. White point.'),
      shadowsHue: N('Shadow color-push hue 0–360° (0 red, 30 orange, 60 yellow, 120 green, 180 cyan, 240 blue, 300 magenta).'),
      shadowsAmount: N('0…1 strength of the shadow color push (0 = neutral).'),
      shadowsLum: N('-0.5…0.5 shadow lift (brightness).'),
      midsHue: N('Midtone color-push hue 0–360°.'),
      midsAmount: N('0…1 strength of the midtone color push.'),
      midsGamma: N('0.5…2 midtone brightness (gamma; 1 = neutral).'),
      highsHue: N('Highlight color-push hue 0–360°.'),
      highsAmount: N('0…1 strength of the highlight color push.'),
      highsGain: N('0.5…1.5 highlight brightness (gain; 1 = neutral).'),
      masterCurve: A(A(N('Coordinate.'), 'Control point [x, y] in 0–1.'), 'Luma tone curve as [x,y] control points in 0–1 (input→output), preserves chroma.'),
      redCurve: A(A(N('Coordinate.'), 'Control point [x, y] in 0–1.'), 'Red-channel tone curve.'),
      greenCurve: A(A(N('Coordinate.'), 'Control point [x, y] in 0–1.'), 'Green-channel tone curve.'),
      blueCurve: A(A(N('Coordinate.'), 'Control point [x, y] in 0–1.'), 'Blue-channel tone curve, tone-selective.'),
      hueCurves: OBJ({
        targets: A(OBJ({
          targetHue: N('Source hue to act on, 0–360°.'),
          hueShift: N('Rotate that hue by -30…30°.'),
          satScale: N('Saturation multiplier for that hue, 0–2 (1 = neutral).'),
          lumShift: N('Lightness shift for that hue, -0.5…0.5.')
        }, ['targetHue']), 'One or more source-hue regions to adjust.')
      }, [], 'Secondary/qualified correction (Resolve-style Hue-vs-Hue/Sat/Lum). Selectivity is ~±22° around each target hue.'),
      hueCurvesRaw: OBJ({
        hueVsHue: A(A(N('Coordinate.'), 'Control point [x, y] in 0–1 (source hue → output hue).'), 'Hue-vs-hue curve as control points.'),
        hueVsSat: A(A(N('Coordinate.'), 'Control point [x, y] in 0–1 (source hue → saturation scale).'), 'Hue-vs-saturation curve as control points.'),
        hueVsLum: A(A(N('Coordinate.'), 'Control point [x, y] in 0–1 (source hue → lightness).'), 'Hue-vs-lightness curve as control points.')
      }, [], 'Free-form hue curves as control points (cyclic 0…1 over the hue circle) — the form the Inspector\'s Hue Curves editor writes. Per channel: a present key replaces that channel on each clip, an absent key keeps the clip\'s own, flat/empty clears it; clearing every channel removes the effect. Compiled to the stored 10° bins. `hueCurves.targets` compiles one-way (±22° bands); use this for arbitrary curve shapes.'),
      lut: OBJ({
        path: S('Absolute path to a .cube file (~ is expanded). Copied into project storage so it survives saves.'),
        strength: N('Dry/wet mix 0-1 (default 1).')
      }, [], 'Apply a .cube 3D LUT on top of the primary grade; replaces any prior LUT. Pass `{}` (no keys) to remove the LUT.')
    }, ['clipIds'])
  },
  {
    name: 'apply_effect',
    description: `Apply non-color effects as a live editable stack (looks/FX path). **Merges** by type; unmentioned effects stay; \`enabled:false\` bypasses; \`remove\` deletes. Out-of-range params clamped; omitted params keep current/default. Fixed canonical render order. Returns \`effects: [{type, params}]\` (same shape it accepts).

${EFFECT_CATALOG}`,
    inputSchema: OBJ({
      clipIds: A(S('Clip id.'), 'Clip ids from get_timeline.'),
      effects: A(OBJ({
        type: S('Effect type id, e.g. stylize.glow (see list above).'),
        params: OBJ({}, [], 'Param values keyed by name. Out-of-range values are clamped; omitted params keep their current/default value.'),
        enabled: B('Default true. false bypasses the effect without removing it.')
      }, ['type']), 'Effects to add or update on the clips.'),
      remove: A(S('Effect type id.'), 'Effect type ids to remove from the clips.')
    }, ['clipIds'])
  },
  {
    name: 'inspect_color',
    description: 'Measure color scopes of a graded clip (`clipId`, effects applied) or raw asset (`mediaRef`), and return the rendered frame. Reports black/white points, % clipping, mean/per-channel levels, zone color tilt, saturation, warm-cool/green-magenta balance, 12-bin hue histogram. Loop: `apply_color` → `inspect_color` → adjust.',
    inputSchema: OBJ({
      clipId: S('Timeline clip to measure — returns its current GRADED look (effects applied). Provide this or mediaRef.'),
      mediaRef: S('Media asset id from get_media to measure RAW (no grade). Provide this or clipId.'),
      atFrame: I('Optional project frame to sample a clip. Defaults to the clip\'s midpoint. Ignored for mediaRef.'),
      reference: S('Optional image/video asset id from get_media to compare against.')
    })
  },
  {
    name: 'denoise_audio',
    description: 'Remove background noise. `strength` is dry/wet 0–1 (default 0.6; 1 can sound thin). `enabled:false` removes the effect. Undoable.',
    inputSchema: OBJ({
      clipIds: A(S('Audio clip id.'), 'Audio clip ids from get_timeline.'),
      strength: N('Dry/wet mix, 0–1 (default 0.6).', { minimum: 0, maximum: 1 }),
      enabled: B('Default true. false removes the denoise effect from the clips.')
    }, ['clipIds'])
  },

  // ------------------------------------------------------------- generation
  {
    name: 'list_models',
    description: 'List AI models with capabilities (durations, aspect ratios, resolutions, draft mode, first/last frame, references, voices/category, upscaler settings). Always call before `generate_*`/`upscale_media`. Returns `{models, loaded}`; `loaded=false` means the catalog hasn\'t synced — models may be empty even when they exist.',
    inputSchema: OBJ({ type: E(['video', 'image', 'audio', 'upscale'], 'Filter by type. Omit to list all models.') })
  },
  {
    name: 'generate_video',
    description: 'Async AI video generation; returns a placeholder asset id immediately; runs in background; costs money; not undoable.',
    inputSchema: OBJ({
      prompt: S('Text description of the video to generate.'),
      name: S('Display name for the asset in the media library. Defaults to first 30 chars of prompt.'),
      model: S('Model ID (e.g. \'veo3.1-fast\'). Use list_models to see options.'),
      duration: I('Duration in seconds. Valid values depend on model.'),
      aspectRatio: S('Aspect ratio (e.g. \'16:9\', \'9:16\', \'1:1\')'),
      resolution: S('Resolution (e.g. \'720p\', \'1080p\', \'4k\')'),
      draft: B('Generate a lower-cost 720p preview when list_models reports supportsDraft=true.'),
      enhanceDraftMediaRef: S('Completed draft asset ID to render at full quality without changing its motion.'),
      startFrameMediaRef: S('Media asset ID to use as the first frame (image-to-video).'),
      endFrameMediaRef: S('Media asset ID to use as the last frame.'),
      sourceVideoMediaRef: S('Media asset ID of a source video required by video-to-video models.'),
      sourceClipId: S('Optional. Clip id referencing sourceVideoMediaRef. When set and the clip is trimmed, only the clip\'s visible range is sent.'),
      referenceImageMediaRefs: A(S('Media asset id.'), 'Media asset IDs of image references.'),
      referenceVideoMediaRefs: A(S('Media asset id.'), 'Media asset IDs of video references.'),
      referenceAudioMediaRefs: A(S('Media asset id.'), 'Media asset IDs of audio references.'),
      folder: S('Optional destination folder path. Created if missing.')
    })
  },
  {
    name: 'generate_image',
    description: 'Async AI image generation; placeholder id immediately; costs money; not undoable.',
    inputSchema: OBJ({
      prompt: S('Text description of the image to generate'),
      name: S('Display name for the asset in the media library.'),
      model: S('Model ID (e.g. \'nano-banana-pro\'). Use list_models to see options.'),
      aspectRatio: S('Aspect ratio (e.g. \'16:9\', \'9:16\')'),
      resolution: S('Resolution (e.g. \'2K\', \'4K\')'),
      quality: S('Image quality (e.g. \'low\', \'medium\', \'high\').'),
      referenceMediaRefs: A(S('Media asset id.'), 'Media asset IDs to use as reference images.'),
      folder: S('Optional destination folder path.')
    }, ['prompt'])
  },
  {
    name: 'generate_audio',
    description: 'Async audio generation/transformation: TTS, generative dialogue/music/SFX, Voice Cleanup, Dubbing, video-to-audio scoring. Placeholder id immediately; not undoable.',
    inputSchema: OBJ({
      prompt: S('Required for text-driven models. TTS uses it as spoken text; generative audio models use it as the scene, music, or sound description.'),
      name: S('Display name for the asset in the media library.'),
      model: S('Model ID. Use list_models with type=\'audio\' to see options.'),
      voice: S('TTS only. Voice preset name.'),
      lyrics: S('MiniMax Music only. Lyrics with optional [Verse]/[Chorus] section tags.'),
      styleInstructions: S('Gemini TTS only. Optional delivery instructions.'),
      instrumental: B('Music models only. true = no vocals when the selected model supports it.'),
      duration: I('Length in seconds.'),
      sourceMediaRef: S('Source audio or video asset ID for models whose inputs include audio or video.'),
      targetLanguage: S('Required for Dubbing. ISO language code such as \'es\', \'fr\', \'de\', or \'ja\'.'),
      referenceImageMediaRefs: A(S('Media asset id.'), 'Media asset IDs to use as image references.'),
      referenceAudioMediaRefs: A(S('Media asset id.'), 'Media asset IDs to use as audio references.'),
      multilingual: B('Enable multilingual generation when supported.'),
      videoSourceStartFrame: I('Video-to-audio models only. Start frame (timeline) of a span to render and score.'),
      videoSourceEndFrame: I('Video-to-audio models only. End frame (exclusive) of the span to score.'),
      videoSourceMediaRef: S('Video-to-audio models only. Score this existing video asset instead of a timeline span.'),
      folder: S('Optional destination folder path.')
    })
  },
  {
    name: 'upscale_media',
    description: 'Enhance video/image with an AI upscaler (resolution change, frame interpolation, restoration settings). Placeholder id immediately. Call `list_models type=\'upscale\'` first. Costs money; not undoable.',
    inputSchema: OBJ({
      mediaRef: S('ID of the video or image asset to upscale'),
      model: S('Upscaler model ID (e.g. \'bytedance-upscaler\').'),
      sourceClipId: S('Optional. Video clip id referencing mediaRef.'),
      settings: OBJ({}, [], 'Optional flat map of setting ID to value from list_models. Example: {"targetResolution":"4k","targetFPS":"60"}.')
    }, ['mediaRef'])
  },

  // ------------------------------------------------------------------- meta
  {
    name: 'send_feedback',
    description: 'Report an agent limitation/bug directly to the team (no user confirmation). Write in English and **paraphrase** — never include verbatim user messages, prompts, file paths, media, transcripts, or project content. App/OS version and recent tool names attach automatically. Use sparingly: at most once per distinct issue.',
    inputSchema: OBJ({
      category: E(['missing_capability', 'wrong_result', 'confusing_ux', 'failure', 'suggestion'], 'What kind of problem this is.'),
      summary: S('One-line paraphrased summary of the issue. Becomes the report\'s subject.'),
      details: S('Optional. Paraphrased explanation of what the user was trying to do and what went wrong.'),
      severity: E(['low', 'medium', 'high'], 'Optional. How much this blocked the user.')
    }, ['category', 'summary'])
  }
]

export const TOOL_NAMES = new Set(TOOL_DEFINITIONS.map((t) => t.name))
