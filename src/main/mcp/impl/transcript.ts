/**
 * Transcription MCP tools — port of `ToolExecutor+{Transcription,Words}.swift`
 * (`get_transcript` / `remove_words` / `remove_silence`).
 *
 * The word pipeline mirrors the original end to end:
 *   scope → transcribable targets → per-file transcript (whisper, cached) →
 *   source-words mapped to project frames (trim/speed/position) → response
 *   payload or cut planning.
 *
 * Deviations (documented in README):
 *  - `transcriptionSource` is `'local'` (the original's provider enum had a
 *    cloud tier this build does not carry); an additive `model` key names the
 *    ONNX model that produced the words;
 *  - dead-air detection uses the energy VAD in `analysis/silence.ts` instead
 *    of Silero;
 *  - no speaker diarization, so payloads never include `speakers`.
 */
import path from 'path'
import {
  ToolOutput, ToolError, ok, validateUnknownKeys,
  optString, optInt, optNumber, store, ops, clipEnd,
  Clip, Timeline, Track, MediaManifestEntry
} from '../helpers'
import { executeRippleDelete, rippleMutation, partnerIds } from './clips'
import { transcribeFile, validateLanguage, modelLabel, FileTranscript } from '../../analysis/transcript'
import { FrameRange, mergeRanges, msToFrames } from '../../analysis/frame-range'
import { cutRanges, keptGapMs, CutAggressiveness, CUT_AGGRESSIVENESS_VALUES } from '../../analysis/word-cut'
import {
  responsePayload, timelineRows, groupsOf, TimelineWord, TRANSCRIPT_WORD_LIMIT
} from '../../analysis/timeline-transcript'
import {
  peekQuietMask, prefetchQuietMasks, removableMask, visibleRemovableRanges,
  timelineRange, combineMicQuiet, shiftMaskForMember, SilenceSettings,
  CELL_SECONDS, MINIMUM_PAUSE_RANGE, SPEECH_PADDING_RANGE, SILENCE_DEFAULTS
} from '../../analysis/silence'
import { MulticamGroup } from '@shared/model'

// ---------------------------------------------------------------------------
// shared helpers
// ---------------------------------------------------------------------------

function entryOf(ref: string): MediaManifestEntry | undefined {
  return store.manifest.entries.find((e) => e.id === ref)
}

function fileOf(ref: string): string | undefined {
  const entry = entryOf(ref)
  if (!entry) return undefined
  try {
    return store.resolveSource(entry)
  } catch {
    return undefined
  }
}

/** `EditorViewModel.captionCanTranscribe` */
function captionCanTranscribe(clip: Clip): boolean {
  if (clip.mediaType !== 'video' && clip.mediaType !== 'audio') return false
  const entry = entryOf(clip.mediaRef)
  if (!entry) return true
  return entry.type === 'audio' || (entry.type === 'video' && entry.hasAudio === true)
}

/** Clips whose media actually carries audio (drives remove_silence targets). */
function audioBearing(clip: Clip): boolean {
  return captionCanTranscribe(clip)
}

function multicamGroupOf(clip: Clip): MulticamGroup | undefined {
  if (!clip.multicamGroupId) return undefined
  return (store.doc.multicamGroups ?? []).find((g) => g.id === clip.multicamGroupId)
}

function allClips(timeline: Timeline): Clip[] {
  return timeline.tracks.flatMap((t) => t.clips)
}

/** `linkGroupsWithAudio` — groups where an audio-side clip exists. */
function linkGroupsWithAudio(clips: Clip[]): Set<string> {
  const out = new Set<string>()
  for (const clip of clips) {
    if (clip.mediaType === 'audio' && clip.linkGroupId) out.add(clip.linkGroupId)
  }
  return out
}

/** `EditorViewModel.captionTargets(in:linkGroupsWithAudio:allowAnyMulticamMic:)` */
function captionTargets(
  pool: Clip[],
  linkGroups: Set<string>,
  allowAnyMulticamMic: boolean
): Clip[] {
  return pool
    .filter((clip) => {
      if (!captionCanTranscribe(clip)) return false
      const group = multicamGroupOf(clip)
      if (group) {
        const master = group.members.find((m) => m.id === group.masterMemberId)
        return clip.mediaType === 'audio' && (allowAnyMulticamMic || clip.mediaRef === master?.mediaRef)
      }
      if (clip.mediaType !== 'video' || !clip.linkGroupId) return true
      return !linkGroups.has(clip.linkGroupId)
    })
    .sort((a, b) => a.startFrame - b.startFrame)
}

// ---------------------------------------------------------------------------
// scope resolution (`resolveTranscriptionScope`)
// ---------------------------------------------------------------------------

type ResolvedScope =
  | { kind: 'automatic' }
  | { kind: 'clips'; clipIds: string[] }
  | { kind: 'track'; trackId: string }

export type { ResolvedScope }

export function scopeTargets(scope: ResolvedScope, timeline: Timeline): Clip[] {
  const clips = allClips(timeline)
  switch (scope.kind) {
    case 'automatic':
      return captionTargets(clips, linkGroupsWithAudio(clips), false)
    case 'clips': {
      const ids = new Set(scope.clipIds)
      const pool = clips.filter((c) => ids.has(c.id))
      return captionTargets(pool, linkGroupsWithAudio(clips), true)
    }
    case 'track': {
      const track = timeline.tracks.find((t) => t.id === scope.trackId)
      if (!track) return []
      return captionTargets(track.clips, linkGroupsWithAudio(clips), true)
    }
  }
}

function linkedAudioScope(clipIds: string[], timeline: Timeline): ResolvedScope | null {
  const partners = clipIds.flatMap((id) => partnerIds(timeline, id))
  if (!partners.length) return null
  const scope: ResolvedScope = { kind: 'clips', clipIds: partners }
  return scopeTargets(scope, timeline).length ? scope : null
}

export function resolveTranscriptionScope(
  args: Record<string, unknown>,
  timeline: Timeline,
  pathLabel: string
): ResolvedScope {
  const clipId = optString(args, 'clipId')
  const hasTrackIndex = args.trackIndex !== undefined && args.trackIndex !== null
  if (clipId !== undefined && hasTrackIndex) {
    throw new ToolError(`${pathLabel}: pass either clipId or trackIndex, not both.`)
  }
  if (clipId === undefined && !hasTrackIndex) return { kind: 'automatic' }

  if (clipId !== undefined) {
    if (!ops.findClip(timeline, clipId)) throw new ToolError(`Clip ${clipId} not found.`)
    const scope: ResolvedScope = { kind: 'clips', clipIds: [clipId] }
    if (scopeTargets(scope, timeline).length) return scope
    const linked = linkedAudioScope([clipId], timeline)
    if (linked) return linked
    throw new ToolError(`Clip ${clipId} has no transcribable audio.`)
  }

  const raw = args.trackIndex
  if (typeof raw !== 'number' || !Number.isInteger(raw)) {
    throw new ToolError(`${pathLabel}: trackIndex must be an integer.`)
  }
  if (raw < 0 || raw >= timeline.tracks.length) {
    const valid = timeline.tracks.length
      ? `valid range: 0..${timeline.tracks.length - 1}`
      : 'the timeline has no tracks'
    throw new ToolError(`${pathLabel}: trackIndex ${raw} is out of range (${valid}).`)
  }
  const track = timeline.tracks[raw]
  const scope: ResolvedScope = { kind: 'track', trackId: track.id }
  if (scopeTargets(scope, timeline).length) return scope
  const linked = linkedAudioScope(track.clips.map((c) => c.id), timeline)
  if (linked) return linked
  throw new ToolError(`${pathLabel}: track ${raw} has no transcribable audio.`)
}

/** Shared `[startFrame, endFrame)` window rule (mirrors `ToolExecutor.frameWindow`). */
function frameWindow(
  args: Record<string, unknown>,
  pathLabel: string
): { start: number; end: number } | undefined {
  const rawStart = optInt(args, 'startFrame')
  const rawEndValue = optInt(args, 'endFrame')
  const rawEnd = rawEndValue === 0 ? undefined : rawEndValue
  if (rawEnd === undefined && (rawStart === undefined || rawStart === 0)) return undefined
  const start = rawStart ?? 0
  const end = rawEnd ?? Number.MAX_SAFE_INTEGER
  if (start >= end) {
    throw new ToolError(`${pathLabel}: Invalid window [${start}, ${end}): startFrame must be less than endFrame`)
  }
  return { start, end }
}

function parseLanguage(args: Record<string, unknown>, pathLabel: string): string | undefined {
  const raw = optString(args, 'language')
  if (raw === undefined) return undefined
  return validateLanguage(raw, pathLabel)
}

// ---------------------------------------------------------------------------
// timeline words
// ---------------------------------------------------------------------------

export interface Fragment {
  clip: Clip
  trackIndex: number
  file: string
}

export function fragmentsFor(targets: Clip[], timeline: Timeline): Fragment[] {
  const frags: Fragment[] = []
  for (const clip of targets) {
    const hit = ops.findClip(timeline, clip.id)
    if (!hit) continue
    const entry = entryOf(clip.mediaRef)
    if (!entry) continue
    let file: string
    try {
      file = store.resolveSource(entry)
    } catch {
      continue
    }
    frags.push({ clip, trackIndex: ops.trackIndexOf(timeline, hit.track), file })
  }
  return frags.sort((a, b) => a.clip.startFrame - b.clip.startFrame)
}

/**
 * Transcribes each target's source file once (deduped by path, cached by
 * `transcribeFile`) and returns the result keyed by media ref — the shared
 * engine behind `get_transcript` and `add_captions`.
 */
export async function transcribeTargets(
  targets: Clip[],
  timeline: Timeline,
  language: string | undefined
): Promise<{
  frags: Fragment[]
  byMediaRef: Map<string, FileTranscript>
  skipped: Array<{ file: string; reason: string }>
}> {
  const frags = fragmentsFor(targets, timeline)
  const skipped: Array<{ file: string; reason: string }> = []
  const byFile = new Map<string, FileTranscript | null>()

  const uniqueFiles = [...new Set(frags.map((f) => f.file))]
  await Promise.all(uniqueFiles.map(async (file) => {
    try {
      byFile.set(file, await transcribeFile(file, language))
    } catch (e) {
      byFile.set(file, null)
      skipped.push({ file: path.basename(file), reason: e instanceof Error ? e.message : String(e) })
    }
  }))

  const byMediaRef = new Map<string, FileTranscript>()
  for (const frag of frags) {
    const transcript = byFile.get(frag.file)
    if (transcript) byMediaRef.set(frag.clip.mediaRef, transcript)
  }
  return { frags, byMediaRef, skipped }
}

async function timelineWords(
  targets: Clip[],
  timeline: Timeline,
  language: string | undefined
): Promise<{ words: TimelineWord[]; skipped: Array<{ file: string; reason: string }> }> {
  const fps = timeline.fps
  const { frags, byMediaRef, skipped } = await transcribeTargets(targets, timeline, language)

  const words: TimelineWord[] = []
  for (const frag of frags) {
    const transcript = byMediaRef.get(frag.clip.mediaRef)
    if (!transcript) continue
    for (const row of timelineRows(transcript, frag.clip, fps)) {
      words.push({
        index: words.length,
        clipId: frag.clip.id,
        trackIndex: frag.trackIndex,
        clipStartFrame: frag.clip.startFrame,
        clipEndFrame: clipEnd(frag.clip),
        text: row.text,
        startFrame: row.start,
        endFrame: row.end
      })
    }
  }
  return { words, skipped }
}

// ---------------------------------------------------------------------------
// remembered session (`lastTranscriptSession` / `TranscriptSession`)
// ---------------------------------------------------------------------------

interface TargetSnapshot {
  clipId: string
  mediaRef: string
  startFrame: number
  durationFrames: number
  trimStartFrame: number
  speed: number
}

interface TranscriptSession {
  timelineId: string
  fps: number
  scope: ResolvedScope
  language: string | undefined
  targets: TargetSnapshot[]
}

let lastTranscriptSession: TranscriptSession | null = null

function snapshotTargets(targets: Clip[]): TargetSnapshot[] {
  return targets.map((c) => ({
    clipId: c.id,
    mediaRef: c.mediaRef,
    startFrame: c.startFrame,
    durationFrames: c.durationFrames,
    trimStartFrame: c.trimStartFrame,
    speed: c.speed
  }))
}

function sameSnapshot(a: TargetSnapshot[], b: TargetSnapshot[]): boolean {
  if (a.length !== b.length) return false
  for (let i = 0; i < a.length; i++) {
    const x = a[i]
    const y = b[i]
    if (x.clipId !== y.clipId || x.mediaRef !== y.mediaRef ||
        x.startFrame !== y.startFrame || x.durationFrames !== y.durationFrames ||
        x.trimStartFrame !== y.trimStartFrame || x.speed !== y.speed) return false
  }
  return true
}

/** `TranscriptSession.hasSameWordMapping` */
function hasSameWordMapping(session: TranscriptSession, timeline: Timeline): boolean {
  if (session.timelineId !== timeline.id || session.fps !== timeline.fps) return false
  return sameSnapshot(session.targets, snapshotTargets(scopeTargets(session.scope, timeline)))
}

// ---------------------------------------------------------------------------
// get_transcript
// ---------------------------------------------------------------------------

const GET_TRANSCRIPT_KEYS = ['startFrame', 'endFrame', 'clipId', 'trackIndex', 'wordTimestamps', 'language', 'granularity']

export const getTranscript = async (args: Record<string, unknown>): Promise<ToolOutput> => {
  validateUnknownKeys(args, GET_TRANSCRIPT_KEYS, 'get_transcript')
  const clipFilter = optString(args, 'clipId')
  const window = frameWindow(args, 'get_transcript')

  // `wordTimestamps` is accepted exactly as the original's loose key set did; words always return.
  const rawGranularity = args.granularity
  const granularity = typeof rawGranularity === 'string' ? rawGranularity : 'words'
  if (granularity !== 'words' && granularity !== 'segments') {
    throw new ToolError(`granularity must be 'words' or 'segments' (got '${granularity}')`)
  }

  const timeline = store.activeTimeline()
  const scope = resolveTranscriptionScope(args, timeline, 'get_transcript')
  const language = parseLanguage(args, 'get_transcript')

  const targets = scopeTargets(scope, timeline)
  const { words, skipped } = await timelineWords(targets, timeline, language)

  lastTranscriptSession = {
    timelineId: timeline.id,
    fps: timeline.fps,
    scope,
    language,
    targets: snapshotTargets(targets)
  }

  return ok(responsePayload(words, {
    fps: timeline.fps,
    clipId: clipFilter,
    window,
    maxWords: TRANSCRIPT_WORD_LIMIT,
    segments: granularity === 'segments',
    skipped,
    transcriptionSource: 'local',
    model: modelLabel(language)
  }))
}

// ---------------------------------------------------------------------------
// remove_words
// ---------------------------------------------------------------------------

function parseWordSpans(raw: unknown[]): Array<[number, number]> {
  return raw.map((element, i) => {
    if (typeof element === 'number' && Number.isInteger(element)) return [element, element] as [number, number]
    if (Array.isArray(element) && element.length === 2 &&
        typeof element[0] === 'number' && Number.isInteger(element[0]) &&
        typeof element[1] === 'number' && Number.isInteger(element[1])) {
      return [element[0], element[1]] as [number, number]
    }
    throw new ToolError(`words[${i}]: expected an integer index or an [start, end] pair.`)
  })
}

function normalizedWordMatch(text: string): string {
  return text.trim().replace(/^[\p{P}\p{S}]+|[\p{P}\p{S}]+$/gu, '').toLowerCase()
}

function parseWordMatches(raw: unknown[]): Set<string> {
  const out = new Set<string>()
  raw.forEach((element, i) => {
    if (typeof element !== 'string') throw new ToolError(`matches[${i}]: expected a string.`)
    const normalized = normalizedWordMatch(element)
    if (!normalized) throw new ToolError(`matches[${i}]: expected a non-empty word.`)
    out.add(normalized)
  })
  return out
}

export const removeWords = async (args: Record<string, unknown>): Promise<ToolOutput> => {
  validateUnknownKeys(args, ['words', 'matches', 'cutAggressiveness', 'language'], 'remove_words')
  const rawWords = Array.isArray(args.words) ? args.words : undefined
  const rawMatches = Array.isArray(args.matches) ? args.matches : undefined
  if (rawWords?.length === 0 || rawMatches?.length === 0) {
    throw new ToolError('remove_words: words or matches must not be empty.')
  }
  if (!rawWords && !rawMatches) {
    throw new ToolError(
      "Missing 'words' or 'matches'. Pass word indices from get_transcript, " +
      'e.g. [5, [12, 18]], or exact words like ["um", "uh"].'
    )
  }
  if (rawWords && rawMatches) throw new ToolError('remove_words: pass either words or matches, not both.')

  let aggressiveness: CutAggressiveness = 'balanced'
  if (typeof args.cutAggressiveness === 'string') {
    const value = args.cutAggressiveness
    if (!CUT_AGGRESSIVENESS_VALUES.includes(value as CutAggressiveness)) {
      throw new ToolError(`cutAggressiveness must be one of: ${CUT_AGGRESSIVENESS_VALUES.join(', ')}.`)
    }
    aggressiveness = value as CutAggressiveness
  }

  const timeline = store.activeTimeline()

  // Session reuse: indices from a remembered get_transcript stay valid only
  // while the timeline's word mapping (targets + placements) is unchanged.
  let language: string | undefined
  let targets: Clip[]
  if (lastTranscriptSession && lastTranscriptSession.timelineId === timeline.id) {
    if (rawWords && !hasSameWordMapping(lastTranscriptSession, timeline)) {
      throw new ToolError(
        'The timeline sources from the previous get_transcript have changed. Call get_transcript again before remove_words.'
      )
    }
    language = lastTranscriptSession.language
    targets = scopeTargets(lastTranscriptSession.scope, timeline)
  } else {
    if (rawWords && lastTranscriptSession) {
      throw new ToolError(
        'The previous get_transcript belongs to a different timeline. Call get_transcript again before remove_words.'
      )
    }
    language = parseLanguage(args, 'remove_words')
    targets = scopeTargets({ kind: 'automatic' }, timeline)
  }

  const { words: allWords } = await timelineWords(targets, timeline, language)
  if (!allWords.length) throw new ToolError('No transcribable speech on the timeline.')

  const selected = new Set<number>()
  const ignored: number[] = []
  const maxIndex = allWords.length - 1
  if (rawWords) {
    for (const [a, b] of parseWordSpans(rawWords)) {
      const lo = Math.min(a, b)
      const hi = Math.max(a, b)
      // Clamp to the valid transcript range so an out-of-range span can't iterate billions of times.
      if (hi < 0 || lo > maxIndex) {
        ignored.push(lo)
        continue
      }
      if (lo < 0) ignored.push(lo)
      if (hi > maxIndex) ignored.push(hi)
      for (let idx = Math.max(0, lo); idx <= Math.min(maxIndex, hi); idx++) selected.add(idx)
    }
    if (!selected.size) {
      throw new ToolError(`None of the requested word indices are in range 0...${maxIndex}. Re-read get_transcript.`)
    }
  } else if (rawMatches) {
    const matches = parseWordMatches(rawMatches)
    for (const word of allWords) {
      if (matches.has(normalizedWordMatch(word.text))) selected.add(word.index)
    }
    if (!selected.size) {
      throw new ToolError(
        `No transcript words matched: ${[...matches].sort().join(', ')}. ` +
        'Re-read get_transcript or pass exact word indices.'
      )
    }
  }

  const keepGapFrames = msToFrames(keptGapMs(aggressiveness), timeline.fps)
  const removedTexts: string[] = []
  const rangesByTrack = new Map<number, FrameRange[]>()
  const involvedClips: string[] = []
  for (const group of groupsOf(allWords)) {
    if (!group.words.some((w) => selected.has(w.index))) continue
    removedTexts.push(
      ...group.words.filter((w) => selected.has(w.index) && w.endFrame > w.startFrame).map((w) => w.text)
    )
    const plan = group.words.map((w) => ({
      startFrame: w.startFrame,
      endFrame: w.endFrame,
      selected: selected.has(w.index)
    }))
    const ranges = cutRanges(plan, group.clipStartFrame, group.clipEndFrame, keepGapFrames)
    if (ranges.length) {
      const list = rangesByTrack.get(group.trackIndex) ?? []
      list.push(...ranges)
      rangesByTrack.set(group.trackIndex, list)
      involvedClips.push(group.clipId)
    }
  }
  if (!rangesByTrack.size) {
    throw new ToolError('The selected words resolved to no removable frames. Re-read get_transcript.')
  }

  // Cut one track; the ripple carries its linked A/V partners across the same span.
  let primaryTrack: number
  if (rangesByTrack.size === 1) {
    primaryTrack = [...rangesByTrack.keys()][0]
  } else {
    const groupIds = involvedClips
      .map((id) => ops.findClip(timeline, id)?.clip.linkGroupId)
      .filter((g): g is string => !!g)
    if (groupIds.length !== involvedClips.length || new Set(groupIds).size !== 1) {
      const tracks = [...rangesByTrack.keys()].sort((a, b) => a - b).join(', ')
      throw new ToolError(
        `Selected words span multiple unlinked tracks (${tracks}). Remove words one track at a time — ` +
        'linked video/audio is cut automatically. If these tracks are the same source (e.g. camera + mic), ' +
        'link them into one unit first.'
      )
    }
    primaryTrack = Math.min(...rangesByTrack.keys())
  }
  const primaryRanges = rangesByTrack.get(primaryTrack) as FrameRange[]

  let report: Record<string, unknown>
  try {
    report = executeRippleDelete({
      anchorTrackIndex: primaryTrack,
      merged: primaryRanges,
      ignoreIndexes: new Set<number>(),
      label: 'Remove Words (Agent)'
    })
  } catch (e) {
    throw new ToolError(`Ripple delete refused: ${e instanceof Error ? e.message : String(e)}`)
  }

  const preview = removedTexts.slice(0, 24).join(' ')
  return ok({
    removedWords: removedTexts.length,
    removedFrames: Number(report.removedFrames ?? 0),
    cutAggressiveness: aggressiveness,
    transcriptionSource: 'local',
    model: modelLabel(language),
    ...(preview ? { removedText: removedTexts.length > 24 ? `${preview} …` : preview } : {}),
    ...(ignored.length ? { indicesIgnored: [...ignored].sort((a, b) => a - b) } : {}),
    notes: ['Word indices shifted — re-read get_transcript before another remove_words.'],
    summary:
      `Removed ${removedTexts.length} word(s), ${Number(report.removedFrames ?? 0)} frame(s) ` +
      `across ${primaryRanges.length} range(s) on track ${primaryTrack}.`
  })
}

// ---------------------------------------------------------------------------
// remove_silence
// ---------------------------------------------------------------------------

function noDeadAir(scopePhrase: string, minimumPauseSeconds: number): ToolError {
  return new ToolError(
    `No dead air ${scopePhrase}. The audio has no quiet non-speech sections of ` +
    `${minimumPauseSeconds}s or longer between speech.`
  )
}

/** `EditorViewModel.deadAirRanges` — clip-visible removable ranges, project frames. */
function deadAirRanges(clip: Clip, fps: number, settings: SilenceSettings): FrameRange[] {
  let removable: boolean[]
  const group = multicamGroupOf(clip)
  if (group) {
    if (clip.mediaType !== 'audio') return []
    const member = group.members.find((m) => m.mediaRef === clip.mediaRef)
    if (!member) return []
    const mics = group.members.filter((m) => m.kind === 'mic' || m.kind === 'both')
    if (!mics.length) return []
    const masks = []
    for (const mic of mics) {
      const file = fileOf(mic.mediaRef)
      const values = file ? peekQuietMask(file) : undefined
      if (!values || !values.length) return []
      masks.push({ values, offsetCells: Math.round(mic.sync.offsetSeconds / CELL_SECONDS) })
    }
    const groupMask = combineMicQuiet(masks)
    const memberMask = shiftMaskForMember(groupMask, Math.round(member.sync.offsetSeconds / CELL_SECONDS))
    removable = removableMask(memberMask, settings)
  } else {
    const file = fileOf(clip.mediaRef)
    const quiet = file ? peekQuietMask(file) : undefined
    if (!quiet || !quiet.length) return []
    removable = removableMask(quiet, settings)
  }
  if (!removable.length) return []

  const visibleStart = clip.trimStartFrame
  const visibleEnd = clip.trimStartFrame + Math.round(clip.durationFrames * clip.speed)
  const sourceRanges = visibleRemovableRanges(removable, visibleStart, visibleEnd, fps, settings)
  const out: FrameRange[] = []
  for (const r of sourceRanges) {
    const tl = timelineRange(clip, r.start, r.end)
    if (tl) out.push(tl)
  }
  return out
}

async function prefetchMasksFor(clips: Clip[]): Promise<void> {
  const files = new Set<string>()
  for (const clip of clips) {
    const group = multicamGroupOf(clip)
    if (group && clip.mediaType === 'audio') {
      for (const mic of group.members) {
        if (mic.kind !== 'mic' && mic.kind !== 'both') continue
        const file = fileOf(mic.mediaRef)
        if (file) files.add(file)
      }
      continue
    }
    const file = fileOf(clip.mediaRef)
    if (file) files.add(file)
  }
  await prefetchQuietMasks([...files])
}

/** First track (in order) whose clips still hold removable dead air. */
function firstAllDeadAir(
  timeline: Timeline,
  settings: SilenceSettings
): { trackIndex: number; ranges: FrameRange[] } | null {
  for (let ti = 0; ti < timeline.tracks.length; ti++) {
    const track: Track = timeline.tracks[ti]
    const audioClips = track.clips.filter((c) => audioBearing(c))
    if (!audioClips.length) continue
    const ranges = mergeRanges(audioClips.flatMap((c) => deadAirRanges(c, timeline.fps, settings)))
    if (ranges.length) return { trackIndex: ti, ranges }
  }
  return null
}

export const removeSilence = async (args: Record<string, unknown>): Promise<ToolOutput> => {
  validateUnknownKeys(args, ['clipIds', 'minimumPauseSeconds', 'speechPaddingSeconds'], 'remove_silence')
  const timeline = store.activeTimeline()

  const minimumPauseSeconds = optNumber(args, 'minimumPauseSeconds') ?? SILENCE_DEFAULTS.minimumPauseSeconds
  if (!Number.isFinite(minimumPauseSeconds) ||
      minimumPauseSeconds < MINIMUM_PAUSE_RANGE[0] || minimumPauseSeconds > MINIMUM_PAUSE_RANGE[1]) {
    throw new ToolError('remove_silence: minimumPauseSeconds must be a finite number from 0.25 through 3.')
  }
  const speechPaddingSeconds = optNumber(args, 'speechPaddingSeconds') ?? SILENCE_DEFAULTS.speechPaddingSeconds
  if (!Number.isFinite(speechPaddingSeconds) ||
      speechPaddingSeconds < SPEECH_PADDING_RANGE[0] || speechPaddingSeconds > SPEECH_PADDING_RANGE[1]) {
    throw new ToolError('remove_silence: speechPaddingSeconds must be a finite number from 0 through 0.5.')
  }
  const settings: SilenceSettings = { minimumPauseSeconds, speechPaddingSeconds }

  let clipIds: string[] | undefined
  if (args.clipIds !== undefined && args.clipIds !== null) {
    const raw = args.clipIds
    if (!Array.isArray(raw) || raw.length === 0) {
      throw new ToolError('remove_silence: clipIds must be a non-empty array of clip IDs.')
    }
    const seen = new Set<string>()
    clipIds = []
    raw.forEach((value, i) => {
      if (typeof value !== 'string' || !value.trim()) {
        throw new ToolError(`remove_silence: clipIds[${i}] must be a non-empty string.`)
      }
      if (!ops.findClip(timeline, value)) throw new ToolError(`Clip not found: ${value}`)
      if (!seen.has(value)) {
        seen.add(value)
        clipIds!.push(value)
      }
    })
  }

  if (clipIds) {
    const targets = clipIds
      .map((id) => {
        const hit = ops.findClip(timeline, id)
        return hit ? { trackIndex: ops.trackIndexOf(timeline, hit.track), clip: hit.clip } : null
      })
      .filter((t): t is { trackIndex: number; clip: Clip } => t !== null)
    if (targets.length !== clipIds.length || !targets.length) {
      throw new ToolError('remove_silence: Selected clips could not be resolved.')
    }
    const audioTargets = targets.filter((t) => audioBearing(t.clip))
    if (!audioTargets.length) {
      throw new ToolError('remove_silence: Selected clips must include at least one audio clip.')
    }
    const trackIndices = new Set(targets.map((t) => t.trackIndex))
    if (trackIndices.size > 1) {
      const linkGroups = targets.map((t) => t.clip.linkGroupId).filter((g): g is string => !!g)
      if (linkGroups.length !== targets.length || new Set(linkGroups).size !== 1) {
        throw new ToolError('remove_silence: Selected clips must share one track or belong to one linked A/V unit.')
      }
    }
    const audioTrackIndices = new Set(audioTargets.map((t) => t.trackIndex))
    if (audioTrackIndices.size !== 1) {
      throw new ToolError('remove_silence: Selected audio clips must come from one track.')
    }
    const anchorTrackIndex = [...audioTrackIndices][0]

    await prefetchMasksFor(audioTargets.map((t) => t.clip))
    const ranges = mergeRanges(audioTargets.flatMap((t) => deadAirRanges(t.clip, timeline.fps, settings)))
    if (!ranges.length) throw noDeadAir('in the selected clips', minimumPauseSeconds)

    let report: Record<string, unknown>
    try {
      report = executeRippleDelete({
        anchorTrackIndex,
        merged: ranges,
        ignoreIndexes: new Set<number>(),
        label: 'Remove Silence (Agent)'
      })
    } catch (e) {
      throw new ToolError(`Ripple delete refused: ${e instanceof Error ? e.message : String(e)}`)
    }
    const removedFrames = Number(report.removedFrames ?? 0)
    return ok({
      sectionsRemoved: ranges.length,
      removedFrames,
      minimumPauseSeconds,
      speechPaddingSeconds,
      clipIds,
      summary: `Removed ${ranges.length} dead-air section(s), ${removedFrames} frame(s); the gaps were ripple-closed.`
    })
  }

  // Whole timeline: prefetch every mask (decode is async), then run all ripple
  // passes inside ONE undo step, exactly like the original's grouped perform.
  const audioFiles: string[] = []
  for (const clip of allClips(timeline)) {
    if (!audioBearing(clip)) continue
    const group = multicamGroupOf(clip)
    if (group && clip.mediaType === 'audio') {
      for (const mic of group.members) {
        if (mic.kind !== 'mic' && mic.kind !== 'both') continue
        const file = fileOf(mic.mediaRef)
        if (file) audioFiles.push(file)
      }
      continue
    }
    const file = fileOf(clip.mediaRef)
    if (file) audioFiles.push(file)
  }
  await prefetchQuietMasks([...new Set(audioFiles)])

  const outcome = store.perform('Remove Silence (Agent)', () => {
    let sections = 0
    let removedFrames = 0
    let refusal: string | null = null
    for (let pass = 0; pass < timeline.tracks.length; pass++) {
      const next = firstAllDeadAir(timeline, settings)
      if (!next) break
      try {
        const report = rippleMutation({
          anchorTrackIndex: next.trackIndex,
          merged: next.ranges,
          ignoreIndexes: new Set<number>()
        })
        sections += next.ranges.length
        removedFrames += Number(report.removedFrames ?? 0)
      } catch (e) {
        refusal = e instanceof Error ? e.message : String(e)
        break
      }
    }
    if (!sections && !refusal) return null
    return { sections, removedFrames, refusal }
  })

  if (!outcome) throw noDeadAir('on the timeline', minimumPauseSeconds)
  const result = outcome as { sections: number; removedFrames: number; refusal: string | null }
  if (result.refusal && result.sections === 0) {
    throw new ToolError(`Ripple delete refused: ${result.refusal}`)
  }
  const notes = result.refusal
    ? [`A later track refused: ${result.refusal}. Earlier tracks were already edited.`]
    : undefined
  return ok({
    sectionsRemoved: result.sections,
    removedFrames: result.removedFrames,
    minimumPauseSeconds,
    speechPaddingSeconds,
    ...(notes ? { notes } : {}),
    summary:
      `Removed ${result.sections} dead-air section(s), ${result.removedFrames} frame(s); ` +
      'the gaps were ripple-closed.'
  })
}
