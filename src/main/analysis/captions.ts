/**
 * Caption generation — port of `CaptionBuilder.swift`, `CaptionTranscriptMapper.swift`,
 * `CaptionSpecBuilder.build(_:)` and `EditorViewModel.dominantSpeechTrack`.
 *
 * Pure pipeline: transcript words → caption-sized phrases (visual/word/character caps)
 * → clip-relative text specs (trim/speed mapping, per-word karaoke timings) →
 * gap-extended, overlap-resolved timing.
 *
 * Deviations (documented in README):
 *  - `censorProfanity` masks a local English word list instead of Apple
 *    SpeechAnalyzer's `.etiquetteReplacements` (unavailable on this platform),
 *    applied as a post-pass over the cached transcript;
 *  - the segment-only transcript path is unreachable: this engine always emits
 *    word timings, so phrases always come from `phrasesFromTimedWords` over
 *    `groupSourceSegments` (our documented whisper-segment derivation);
 *  - `textCase` (the editor's Captions-tab setting) is not carried — case
 *    changes go through `style.fontCase` like every other text clip.
 */
import { Clip, TextAnimation, TextStyle, Transform, clipEnd, defaultTransform } from '@shared/model'
import { naturalTextSize } from '@shared/textmetrics'
import type { FileTranscript, SourceWord } from './transcript'
import { groupSourceSegments, sourceSpanFor, SourceSegment } from './timeline-transcript'

// ---------------------------------------------------------------------------
// vocabulary
// ---------------------------------------------------------------------------

/** `AppTheme.ComponentSize.captionPreviewMaxTextWidthRatio` */
export const CAPTION_MAX_TEXT_WIDTH_RATIO = 0.9

/** `CaptionGapSettings` */
export interface CaptionGapSettings {
  maximumGapSeconds: number
}
export const CAPTION_GAP_RANGE: [number, number] = [0, 2]
export const CAPTION_GAP_DEFAULT_SECONDS = 0.5

export function maximumGapFrames(settings: CaptionGapSettings, fps: number): number {
  if (!(fps > 0) || !(settings.maximumGapSeconds > 0)) return 0
  const frames = Math.floor(settings.maximumGapSeconds * fps) // rounded(.down)
  return Number.isFinite(frames) ? frames : 0
}

export interface WordSpan {
  text: string
  start: number
  end: number
}

/** `CaptionBuilder.Phrase` — a caption-sized chunk of speech, source seconds. */
export interface Phrase {
  text: string
  start: number
  end: number
  /** Member words with their own timings; empty when word timing is unavailable. */
  words: WordSpan[]
}

/** Clip-relative per-word timing for karaoke animation. */
export interface WordTiming {
  text: string
  startFrame: number
  endFrame: number
}

/** `EditorViewModel.TextClipSpec` — a caption text clip ready for placement. */
export interface CaptionSpec {
  trackIndex: number
  startFrame: number
  durationFrames: number
  content: string
  style: TextStyle
  transform?: Transform
  captionGroupId?: string
  words?: WordTiming[]
  animation?: TextAnimation
}

// ---------------------------------------------------------------------------
// CaptionBuilder — chunk a segment into caption-sized pieces
// ---------------------------------------------------------------------------

const wordCount = (text: string): number =>
  text.split(/\s+/).filter(Boolean).length

/** `text.count` (graphemes ≈ code points for transcript words). */
const charCount = (text: string): number => Array.from(text).length

const alphanumericCount = (text: string): number => {
  let n = 0
  for (const ch of text) if (/\p{L}|\p{N}/u.test(ch)) n++
  return n
}

/**
 * `CaptionBuilder.phrases(for:words:fits:maxWords:maxCharacters:)` — split a
 * transcript segment into chunks that every limit accepts, then time them.
 */
export function phrasesForSegment(
  segment: SourceSegment,
  words: SourceWord[],
  fits: (text: string) => boolean,
  maxWords?: number,
  maxCharacters?: number
): Phrase[] {
  const wordCap = maxWords === undefined ? undefined : Math.max(1, Math.trunc(maxWords))
  const characterCap = maxCharacters === undefined ? undefined : Math.max(1, Math.trunc(maxCharacters))
  // Visual, word, and character limits must all accept a phrase.
  const pieces = splitToFit(segment.text, (text) =>
    fits(text) &&
    (wordCap === undefined || wordCount(text) <= wordCap) &&
    (characterCap === undefined || charCount(text) <= characterCap)
  )
  return timePhrases(pieces, segment, words)
}

/** `CaptionBuilder.phrases(fromTimedWords:)` */
export function phrasesFromTimedWords(
  words: SourceWord[],
  fits: (text: string) => boolean,
  maxWords?: number,
  maxCharacters?: number
): Phrase[] {
  const timed = words.filter((w) => Number.isFinite(w.start) && Number.isFinite(w.end))
  const first = timed[0]
  const last = timed[timed.length - 1]
  if (!first || !last || !(last.end > first.start)) return []
  const text = timed.map((w) => w.text).join(' ').trim()
  if (!text) return []
  return phrasesForSegment(
    { text, start: first.start, end: last.end },
    timed,
    fits,
    maxWords,
    maxCharacters
  )
}

function splitToFit(text: string, fits: (text: string) => boolean): string[] {
  const t = text.trim()
  if (!t) return []
  if (fits(t)) return [t]
  const parts = breakOnce(t)
  if (parts.length <= 1) return [t] // a single over-long word: keep it
  return parts.flatMap((part) => splitToFit(part, fits))
}

/** Break once at the best boundary present: sentence, then clause, then midpoint word. */
function breakOnce(text: string): string[] {
  return breakOn(text, '.!?') ?? breakOn(text, ',;:') ?? breakAtMidWord(text)
}

/** Split after delimiters followed by a space, so "U.S." and "3.14" stay intact. */
function breakOn(text: string, delimiters: string): string[] | null {
  const set = new Set(delimiters)
  const chars = Array.from(text)
  const pieces: string[] = []
  let current = ''
  for (let i = 0; i < chars.length; i++) {
    const c = chars[i]
    current += c
    const nextIsBreak = i + 1 >= chars.length || chars[i + 1] === ' '
    if (set.has(c) && nextIsBreak) {
      const piece = current.trim()
      if (piece) pieces.push(piece)
      current = ''
    }
  }
  const tail = current.trim()
  if (tail) pieces.push(tail)
  return pieces.length > 1 ? pieces : null
}

function breakAtMidWord(text: string): string[] {
  const words = text.split(' ').filter((w) => w.length > 0)
  if (words.length <= 1) return [text]
  const mid = Math.floor(words.length / 2)
  return [words.slice(0, mid).join(' '), words.slice(mid).join(' ')]
}

/**
 * Time phrases from word runs by matching shared characters, so timing holds
 * when runs don't split on spaces (contractions, split numbers, punctuation runs).
 */
function timePhrases(texts: string[], segment: SourceSegment, words: SourceWord[]): Phrase[] {
  const timed: Array<{ text: string; count: number; start: number; end: number }> = []
  for (const w of words) {
    const count = alphanumericCount(w.text)
    if (count > 0) timed.push({ text: w.text, count, start: w.start, end: w.end })
  }
  if (!timed.length) return distribute(texts, segment.start, segment.end)

  const phrases: Phrase[] = []
  let idx = 0
  for (const text of texts) {
    const want = alphanumericCount(text)
    let got = 0
    let first: { start: number; end: number } | undefined
    let last: { start: number; end: number } | undefined
    const spans: WordSpan[] = []
    while (idx < timed.length && got < want) {
      const run = timed[idx]
      if (!first) first = { start: run.start, end: run.end }
      last = { start: run.start, end: run.end }
      spans.push({ text: run.text.trim(), start: run.start, end: run.end })
      got += run.count
      idx++
    }
    if (!first || !last) break
    phrases.push({ text, start: first.start, end: last.end, words: spans })
  }
  return phrases.length === texts.length
    ? phrases
    : distribute(texts, segment.start, segment.end)
}

/** Share the segment's time across pieces by character count, back to back. */
function distribute(texts: string[], start: number, end: number): Phrase[] {
  if (!texts.length) return []
  const lengths = texts.map((t) => Math.max(charCount(t), 1))
  const total = lengths.reduce((sum, n) => sum + n, 0)
  const span = Math.max(end - start, 0)
  const out: Phrase[] = []
  let t = start
  texts.forEach((text, i) => {
    const dur = (span * lengths[i]) / total
    out.push({ text, start: t, end: t + dur, words: [] })
    t += dur
  })
  return out
}

// ---------------------------------------------------------------------------
// CaptionTranscriptMapper — which words of a clip become captions
// ---------------------------------------------------------------------------

/** `CaptionTranscriptMapper.spokenWordCount` */
export function spokenWordCount(clip: Clip, transcript: FileTranscript, fps: number): number {
  const visible = sourceSpanFor(clip)
  let count = 0
  for (const w of transcript.words) {
    const midFrame = ((w.start + w.end) / 2) * fps
    if (visible.start <= midFrame && midFrame < visible.end) count++
  }
  return count
}

/**
 * `CaptionTranscriptMapper.phrases(for:result:fps:maxWords:maxCharacters:fits:)`
 * restricted to words inside the clip's visible source span.
 */
export function captionPhrases(
  clip: Clip,
  transcript: FileTranscript,
  fps: number,
  maxWords: number | undefined,
  maxCharacters: number | undefined,
  fits: (text: string) => boolean
): Phrase[] {
  const visible = sourceSpanFor(clip)
  if (!(fps > 0)) return []
  const visibleStart = visible.start / fps
  const visibleEnd = visible.end / fps
  if (!(visibleEnd > visibleStart)) return []
  if (!transcript.words.length) return []
  return phrasesWithWordTimings(visibleStart, visibleEnd, transcript, maxWords, maxCharacters, fits)
}

function phrasesWithWordTimings(
  visibleStart: number,
  visibleEnd: number,
  transcript: FileTranscript,
  maxWords: number | undefined,
  maxCharacters: number | undefined,
  fits: (text: string) => boolean
): Phrase[] {
  const words = transcript.words
  const segments = groupSourceSegments(words)
  const phrases: Phrase[] = []
  let wordIndex = 0

  for (const segment of segments) {
    while (wordIndex < words.length) {
      const w = words[wordIndex]
      if ((w.start + w.end) / 2 < segment.start) {
        wordIndex++
        continue
      }
      break
    }

    let i = wordIndex
    const segmentWords: SourceWord[] = []
    while (i < words.length) {
      const w = words[i]
      const mid = (w.start + w.end) / 2
      if (mid >= segment.end) break
      if (mid >= segment.start && mid >= visibleStart && mid < visibleEnd) segmentWords.push(w)
      i++
    }

    if (!segmentWords.length) continue
    phrases.push(...phrasesFromTimedWords(segmentWords, fits, maxWords, maxCharacters))
  }
  return phrases
}

// ---------------------------------------------------------------------------
// CaptionBuilder.specs — phrases → clip-relative text specs
// ---------------------------------------------------------------------------

/**
 * `CaptionBuilder.specs(for:sourceClip:…)` — maps source seconds through the
 * clip's trim/speed/placement and clamps to the clip's own timeline span.
 */
export function specsForPhrases(
  phrases: Phrase[],
  sourceClip: Clip,
  trackIndex: number,
  fps: number,
  style: TextStyle,
  captionGroupId: string | undefined,
  animation: TextAnimation | undefined,
  transformFor: (text: string) => Transform | undefined,
  minDurationFrames = 1
): CaptionSpec[] {
  const visibleStartSource = sourceClip.trimStartFrame
  const visibleEndSource =
    visibleStartSource + sourceClip.durationFrames * Math.max(sourceClip.speed, 0.0001)
  const clipStart = sourceClip.startFrame
  const clipEndFrame = clipEnd(sourceClip)
  const speed = Math.max(sourceClip.speed, 0.0001)

  const clampedTimelineFrame = (sourceSeconds: number): number => {
    const offsetFromTrim = sourceSeconds * fps - visibleStartSource
    const frame = Math.round(clipStart + offsetFromTrim / speed)
    return Math.min(Math.max(frame, clipStart), clipEndFrame)
  }

  // `Clip.timelineFrame(sourceSeconds:fps:)`
  const timelineFrame = (sourceSeconds: number): number | null => {
    const offsetFromTrim = sourceSeconds * fps - visibleStartSource
    if (offsetFromTrim < 0) return null
    const frame = Math.round(clipStart + offsetFromTrim / speed)
    if (frame < clipStart || frame >= clipEndFrame) return null
    return frame
  }

  const out: CaptionSpec[] = []
  for (const p of phrases) {
    const phraseStartSource = p.start * fps
    const phraseEndSource = p.end * fps
    if (!(phraseEndSource > visibleStartSource) || !(phraseStartSource < visibleEndSource)) continue

    const mappedStart = timelineFrame(p.start)
    const mappedEnd = timelineFrame(p.end)
    const s = mappedStart ?? clipStart
    const e = mappedEnd ?? clipEndFrame
    const duration = Math.max(
      minDurationFrames,
      Math.min(clipEndFrame, e) - Math.max(clipStart, s)
    )

    // Map word spans to clip-relative frames, clamped to the clip's own span.
    const words: WordTiming[] = []
    for (const w of p.words) {
      const wordStartSource = w.start * fps
      const wordEndSource = w.end * fps
      if (!(wordEndSource > visibleStartSource) || !(wordStartSource < visibleEndSource)) continue
      const ws = clampedTimelineFrame(w.start)
      const we = clampedTimelineFrame(w.end)
      const rs = Math.min(Math.max(0, ws - s), duration)
      const re = Math.min(Math.max(rs, we - s), duration)
      if (re > rs) words.push({ text: w.text, startFrame: rs, endFrame: re })
    }

    out.push({
      trackIndex,
      startFrame: s,
      durationFrames: duration,
      content: p.text,
      style,
      transform: transformFor(p.text),
      captionGroupId,
      words: words.length ? words : undefined,
      animation
    })
  }
  return out
}

// ---------------------------------------------------------------------------
// CaptionSpecBuilder.adjustedCaptionTiming — gaps, overlaps, trailing hold
// ---------------------------------------------------------------------------

interface TimedSpec {
  startFrame: number
  durationFrames: number
  words?: WordTiming[]
}

interface TimedCaption<T extends TimedSpec> {
  spec: T
  originalDurationFrames: number
}

const positiveDistance = (start: number, end: number): number | null => {
  const d = end - start
  return d > 0 ? d : null
}

function resized<T extends TimedSpec>(
  spec: T,
  durationFrames: number,
  wordOffsetFrames = 0
): T {
  const next: T = { ...spec, durationFrames }
  const originalWords = spec.words
  if (!originalWords?.length) return next

  const words: WordTiming[] = []
  for (const word of originalWords) {
    const start = Math.min(Math.max(0, word.startFrame - wordOffsetFrames), durationFrames)
    const end = Math.min(Math.max(start, word.endFrame - wordOffsetFrames), durationFrames)
    if (end > start) words.push({ text: word.text, startFrame: start, endFrame: end })
  }
  next.words = words.length ? words : undefined
  return next
}

function shiftStartPreservingEnd<T extends TimedSpec>(spec: T, startFrame: number): T {
  const wordOffsetFrames = positiveDistance(spec.startFrame, startFrame) ?? 0
  const originalEnd = spec.startFrame + spec.durationFrames
  const duration = positiveDistance(startFrame, originalEnd) ?? 1
  return resized({ ...spec, startFrame }, duration, wordOffsetFrames)
}

function resolveOverlap<T extends TimedSpec>(
  previous: TimedCaption<T>,
  next: TimedCaption<T>
): void {
  const previousEnd = previous.spec.startFrame + previous.spec.durationFrames
  if (!(next.spec.startFrame < previousEnd)) return

  if (next.spec.startFrame <= previous.spec.startFrame) {
    // Preserve transcript order when starts quantize to the same frame.
    previous.spec = resized(previous.spec, 1)
    const shiftedStart = previous.spec.startFrame + previous.spec.durationFrames
    next.spec = shiftStartPreservingEnd(next.spec, shiftedStart)
    return
  }

  const overlap = positiveDistance(next.spec.startFrame, previousEnd)
  if (overlap === 1 && previous.originalDurationFrames < next.originalDurationFrames) {
    // The shorter caption owns a one-frame rounding collision.
    next.spec = shiftStartPreservingEnd(next.spec, previousEnd)
    return
  }

  // Wider overlaps end at the next caption's authoritative start.
  const duration = positiveDistance(previous.spec.startFrame, next.spec.startFrame)
  if (duration !== null) previous.spec = resized(previous.spec, duration)
}

/**
 * `CaptionSpecBuilder.adjustedCaptionTiming` — resolve collisions first, then
 * extend captions across eligible gaps and hold the final caption to the
 * timeline end.
 */
export function adjustedCaptionTiming<T extends TimedSpec>(
  specs: T[],
  settings: CaptionGapSettings,
  fps: number,
  timelineEndFrame: number
): T[] {
  const orderedIndices = specs.map((_, i) => i).sort((a, b) => {
    const lhs = specs[a].startFrame
    const rhs = specs[b].startFrame
    return lhs === rhs ? a - b : lhs - rhs
  })
  const captions: Array<TimedCaption<T>> = orderedIndices.map((i) => ({
    spec: { ...specs[i] },
    originalDurationFrames: specs[i].durationFrames
  }))
  const gapFrames = maximumGapFrames(settings, fps)

  // Resolve collisions before extending captions across eligible gaps.
  for (let nextIndex = 1; nextIndex < captions.length; nextIndex++) {
    const previousIndex = nextIndex - 1
    resolveOverlap(captions[previousIndex], captions[nextIndex])

    if (gapFrames > 0) {
      const previous = captions[previousIndex]
      const previousEnd = previous.spec.startFrame + previous.spec.durationFrames
      const gap = positiveDistance(previousEnd, captions[nextIndex].spec.startFrame)
      const duration = positiveDistance(previous.spec.startFrame, captions[nextIndex].spec.startFrame)
      if (gap !== null && gap <= gapFrames && duration !== null) {
        previous.spec = resized(previous.spec, duration)
      }
    }
  }

  if (gapFrames > 0 && captions.length) {
    const last = captions[captions.length - 1]
    const currentEnd = last.spec.startFrame + last.spec.durationFrames
    const available = timelineEndFrame - currentEnd
    if (available >= 0) {
      const holdFrames = Math.min(gapFrames, Math.max(0, available))
      if (holdFrames > 0) last.spec = resized(last.spec, last.spec.durationFrames + holdFrames)
    }
  }
  return captions.map((c) => c.spec)
}

// ---------------------------------------------------------------------------
// layout — lineFits / transform (TextLayout stand-ins via @shared/textmetrics)
// ---------------------------------------------------------------------------

/** `CaptionSpecBuilder.lineFits` */
export function captionLineFits(
  text: string,
  style: TextStyle,
  canvasWidth: number,
  canvasHeight: number
): boolean {
  const size = naturalTextSize(text, style, 1_000_000, canvasHeight)
  return size.width <= canvasWidth * CAPTION_MAX_TEXT_WIDTH_RATIO
}

/** `CaptionSpecBuilder.transform(for:style:center:…)` */
export function captionTransformFor(
  text: string,
  style: TextStyle,
  center: { x: number; y: number },
  canvasWidth: number,
  canvasHeight: number
): Transform {
  const natural = naturalTextSize(
    text,
    style,
    canvasWidth * CAPTION_MAX_TEXT_WIDTH_RATIO,
    canvasHeight
  )
  return {
    ...defaultTransform(),
    centerX: center.x,
    centerY: center.y,
    width: natural.width / canvasWidth,
    height: natural.height / canvasHeight
  }
}

// ---------------------------------------------------------------------------
// dominant speech track (auto-detect scope)
// ---------------------------------------------------------------------------

/**
 * `EditorViewModel.dominantSpeechTrack` — for the automatic scope, only the
 * track that actually speaks the most survives (camera audio + a separate mic
 * would otherwise caption twice).
 */
export function dominantSpeechTrack(
  targets: Array<{ trackIndex: number; clip: Clip }>,
  transcriptFor: (mediaRef: string) => FileTranscript | undefined,
  fps: number
): number | null {
  const counts = new Map<number, number>()
  for (const t of targets) {
    const transcript = transcriptFor(t.clip.mediaRef)
    if (!transcript) continue
    counts.set(t.trackIndex, (counts.get(t.trackIndex) ?? 0) + spokenWordCount(t.clip, transcript, fps))
  }
  let best: number | null = null
  let bestCount = 0
  for (const [trackIndex, count] of counts) {
    if (count > bestCount) {
      best = trackIndex
      bestCount = count
    }
  }
  return bestCount > 0 ? best : null
}

// ---------------------------------------------------------------------------
// censorProfanity — local stand-in for Apple's `.etiquetteReplacements`
// ---------------------------------------------------------------------------

/**
 * Word-level mask for the profanity list below. Whole tokens only, punctuation
 * preserved, letter/number runs become asterisks ("fucking" → "*******").
 */
const PROFANITY = new Set([
  'fuck', 'fucks', 'fucked', 'fucking', 'fucker', 'fuckers', 'motherfucker', 'motherfucking',
  'shit', 'shits', 'shitty', 'bullshit', 'horseshit',
  'bitch', 'bitches', 'bastard', 'bastards',
  'ass', 'asses', 'asshole', 'assholes', 'dickhead',
  'dick', 'dicks', 'cock', 'cocks', 'pussy', 'cunt', 'cunts',
  'wanker', 'wankers', 'wank',
  'crap', 'crappy', 'damn', 'dammit', 'goddamn',
  'hell', 'stfu', 'ffs', 'wtf', 'omfg'
])

export function censorProfanityText(text: string): string {
  if (!text) return text
  return text
    .split(/([^\p{L}\p{N}]+)/u)
    .map((token) => {
      if (!PROFANITY.has(token.toLowerCase())) return token
      return Array.from(token)
        .map((ch) => (/\p{L}|\p{N}/u.test(ch) ? '*' : ch))
        .join('')
    })
    .join('')
}

/** Post-pass over a transcript: masks profanity in the full text and each word. */
export function censorTranscript(transcript: FileTranscript): FileTranscript {
  return {
    ...transcript,
    text: censorProfanityText(transcript.text),
    words: transcript.words.map((w) => ({ ...w, text: censorProfanityText(w.text) }))
  }
}
