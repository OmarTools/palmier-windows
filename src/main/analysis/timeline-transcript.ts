/**
 * Source-words → timeline-frames mapping — port of the pure mapping layer of
 * `ToolExecutor+Transcription.swift` (spanFrames / timelineRows / groups /
 * responsePayload / transcriptionMeta) and `CaptionTranscriptMapper.sourceSpan`.
 *
 * Everything here is deterministic and unit-testable: given a clip's trim,
 * speed and placement plus a file transcript, it produces the project-frame
 * word rows `get_transcript`, `remove_words` and `inspect_media` speak.
 *
 * Deviation: the original's `TranscriptionResult.segments` came from
 * SpeechAnalyzer natively; whisper yields word timestamps only, so segment
 * rows are grouped from words with the same rules the original used for its
 * comprehension reads (pause > 1 s, sentence-ending punctuation, 48-word runs).
 */
import { Clip } from '@shared/model'
import type { FileTranscript, SourceWord } from './transcript'

export const TRANSCRIPT_WORD_LIMIT = 10000
export const INSPECT_MAX_SEGMENTS = 400

// ---------------------------------------------------------------------------
// timeline words
// ---------------------------------------------------------------------------

export interface TimelineWord {
  index: number
  clipId: string
  trackIndex: number
  clipStartFrame: number
  clipEndFrame: number
  text: string
  startFrame: number
  endFrame: number
}

/** `CaptionTranscriptMapper.sourceSpan` — the clip's visible span in SOURCE frames. */
export function sourceSpanFor(clip: Clip): { start: number; end: number } {
  const start = clip.trimStartFrame
  return { start, end: start + clip.durationFrames * Math.max(clip.speed, 0.0001) }
}

/** Map a source-second span onto project frames through trim + speed. */
export function spanFrames(
  startSeconds: number,
  endSeconds: number,
  clip: Clip,
  fps: number
): { start: number; end: number } | null {
  const rate = fps
  const visible = sourceSpanFor(clip)
  const startFrame = Math.max(startSeconds * rate, visible.start)
  const endFrame = Math.min(endSeconds * rate, visible.end)
  if (!(endFrame > startFrame)) return null
  const toTimeline = (sourceFrame: number): number =>
    Math.round(clip.startFrame + (sourceFrame - visible.start) / Math.max(clip.speed, 0.0001))
  const mappedStart = toTimeline(startFrame)
  return { start: mappedStart, end: Math.max(mappedStart, toTimeline(endFrame)) }
}

export interface SourceRow {
  start: number
  end: number
  text: string
}

/** Words whose midpoint falls in the clip's visible span, mapped + sorted. */
export function timelineRows(transcript: FileTranscript, clip: Clip, fps: number): SourceRow[] {
  const visible = sourceSpanFor(clip)
  const rows: SourceRow[] = []
  for (const word of transcript.words) {
    const midFrame = ((word.start + word.end) / 2) * fps
    if (!(midFrame >= visible.start) || !(midFrame < visible.end)) continue
    const span = spanFrames(word.start, word.end, clip, fps)
    if (!span) continue
    rows.push({ start: span.start, end: span.end, text: word.text })
  }
  rows.sort((a, b) => (a.start - b.start) || (a.end - b.end))
  return rows
}

/** Contiguous per-clip runs (words are emitted ordered by clip startFrame). */
export interface TranscriptGroup {
  clipId: string
  trackIndex: number
  clipStartFrame: number
  clipEndFrame: number
  words: TimelineWord[]
}

export function groupsOf(words: TimelineWord[], filterClipId?: string): TranscriptGroup[] {
  const groups: TranscriptGroup[] = []
  let i = 0
  while (i < words.length) {
    const clipId = words[i].clipId
    let j = i
    while (j < words.length && words[j].clipId === clipId) j += 1
    if (!filterClipId || filterClipId === clipId) {
      groups.push({
        clipId,
        trackIndex: words[i].trackIndex,
        clipStartFrame: words[i].clipStartFrame,
        clipEndFrame: words[i].clipEndFrame,
        words: words.slice(i, j)
      })
    }
    i = j
  }
  return groups
}

// ---------------------------------------------------------------------------
// segment grouping
// ---------------------------------------------------------------------------

function endsSentence(text: string): boolean {
  return text.endsWith('.') || text.endsWith('!') || text.endsWith('?')
}

/** `TimelineTranscript.segmentRows` — [firstWordIndex, text, start, end]. */
export function segmentRows(words: TimelineWord[], fps: number): unknown[][] {
  const rows: unknown[][] = []
  let run: TimelineWord[] = []
  const flush = (): void => {
    if (!run.length) return
    rows.push([
      run[0].index,
      run.map((w) => w.text).join(' '),
      run[0].startFrame,
      run[run.length - 1].endFrame
    ])
    run = []
  }
  for (const word of words) {
    const last = run[run.length - 1]
    if (last && (word.startFrame - last.endFrame > fps || run.length >= 48)) flush()
    run.push(word)
    if (endsSentence(word.text)) flush()
  }
  flush()
  return rows
}

export interface SourceSegment {
  text: string
  start: number
  end: number
}

/** Sentence-ish source-second segments grouped from word timestamps. */
export function groupSourceSegments(words: SourceWord[], gapSeconds = 1.0): SourceSegment[] {
  const rows: SourceSegment[] = []
  let run: SourceWord[] = []
  const flush = (): void => {
    if (!run.length) return
    rows.push({
      text: run.map((w) => w.text).join(' '),
      start: run[0].start,
      end: run[run.length - 1].end
    })
    run = []
  }
  for (const word of words) {
    const last = run[run.length - 1]
    if (last && (word.start - last.end > gapSeconds || run.length >= 48)) flush()
    run.push(word)
    if (endsSentence(word.text)) flush()
  }
  flush()
  return rows
}

// ---------------------------------------------------------------------------
// get_transcript payload
// ---------------------------------------------------------------------------

export interface ResponsePayloadOptions {
  fps: number
  /** Groups outside this clip are dropped (the tool's clipId filter). */
  clipId?: string
  /** `[startFrame, endFrame)` project-frame window. */
  window?: { start: number; end: number } | null
  maxWords: number
  segments: boolean
  skipped: Array<{ file: string; reason: string }>
  transcriptionSource: string
  /** Additive port info: which ONNX model produced the words. */
  model?: string
}

export function responsePayload(words: TimelineWord[], opts: ResponsePayloadOptions): Record<string, unknown> {
  const clipsOut: Record<string, unknown>[] = []
  let totalWords = 0
  let remaining = opts.maxWords
  let lastEnd: number | undefined

  for (const group of groupsOf(words, opts.clipId)) {
    const visible: TimelineWord[] = []
    for (const word of group.words) {
      if (opts.window && word.endFrame <= opts.window.start) continue
      if (opts.window && word.startFrame >= opts.window.end) continue
      totalWords += 1
      if (remaining <= 0) continue
      visible.push(word)
      remaining -= 1
      lastEnd = word.endFrame
    }
    if (!visible.length) continue
    const clipOut: Record<string, unknown> = {
      clipId: group.clipId,
      trackIndex: group.trackIndex,
      startFrame: group.clipStartFrame,
      endFrame: group.clipEndFrame
    }
    if (opts.segments) clipOut.segments = segmentRows(visible, opts.fps)
    else clipOut.words = visible.map((w) => [w.index, w.text, w.startFrame])
    clipsOut.push(clipOut)
  }

  const out: Record<string, unknown> = {
    fps: opts.fps,
    timing: 'projectFrames',
    transcriptionSource: opts.transcriptionSource,
    clips: clipsOut
  }
  if (opts.model) out.model = opts.model
  if (opts.segments) out.segmentFormat = ['firstWordIndex', 'text', 'start', 'end']
  else out.wordFormat = ['index', 'text', 'start']
  if (totalWords > opts.maxWords) {
    out.totalWords = totalWords
    if (lastEnd !== undefined) {
      out.nextStartFrame = lastEnd
      out.wordsNote = `First ${opts.maxWords} of ${totalWords} words. Continue with startFrame = nextStartFrame.`
    }
  }
  if (opts.skipped.length) out.skipped = opts.skipped
  return out
}

// ---------------------------------------------------------------------------
// inspect_media payload (`transcriptionMeta`)
// ---------------------------------------------------------------------------

function round2(x: number): number | null {
  return Number.isFinite(x) ? Math.round(x * 100) / 100 : null
}

export interface TranscriptionMetaOptions {
  /** When set, rows are mapped to project frames for this clip (out-of-range dropped). */
  mapping?: { clip: Clip; fps: number }
  includeWords?: boolean
  /** Source-second `[start, end)` window (inspect_media's startSeconds/endSeconds). */
  window?: { start: number; end: number } | null
}

export function transcriptionMeta(
  transcript: FileTranscript,
  opts: TranscriptionMetaOptions
): Record<string, unknown> {
  const window = opts.window ?? null
  const words = window
    ? transcript.words.filter((w) => w.end > window.start && w.start < window.end)
    : transcript.words

  const out: Record<string, unknown> = {
    timing: opts.mapping ? 'projectFrames' : 'sourceSeconds'
  }
  if (transcript.language) out.language = transcript.language

  const segments = groupSourceSegments(words)
  const rows: Array<{ row: unknown[]; sourceEnd: number }> = []
  for (const seg of segments) {
    if (opts.mapping) {
      const span = spanFrames(seg.start, seg.end, opts.mapping.clip, opts.mapping.fps)
      if (!span) continue
      rows.push({ row: [seg.text, span.start, span.end], sourceEnd: seg.end })
    } else {
      rows.push({ row: [seg.text, round2(seg.start), round2(seg.end)], sourceEnd: seg.end })
    }
  }
  out.segments = rows.slice(0, INSPECT_MAX_SEGMENTS).map((r) => r.row)
  if (rows.length > INSPECT_MAX_SEGMENTS) {
    const lastEnd = rows[INSPECT_MAX_SEGMENTS - 1]?.sourceEnd
    out.totalSegments = rows.length
    out.nextStartSeconds = round2(lastEnd ?? 0)
    out.segmentsNote = `First ${INSPECT_MAX_SEGMENTS} of ${rows.length} segments. Continue with startSeconds = nextStartSeconds.`
  }

  if (opts.includeWords) {
    let wordRows: unknown[]
    if (opts.mapping) {
      wordRows = []
      for (const w of words) {
        const span = spanFrames(w.start, w.end, opts.mapping.clip, opts.mapping.fps)
        if (!span) continue
        wordRows.push([w.text, span.start, span.end])
      }
    } else {
      wordRows = words.map((w) => [w.text, round2(w.start), round2(w.end)])
    }
    out.words = wordRows.slice(0, TRANSCRIPT_WORD_LIMIT)
    if (wordRows.length > TRANSCRIPT_WORD_LIMIT) {
      out.totalWords = wordRows.length
      out.wordsNote = `First ${TRANSCRIPT_WORD_LIMIT} of ${wordRows.length} words. Narrow with startSeconds/endSeconds.`
    }
  }
  return out
}
