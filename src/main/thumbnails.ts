/**
 * Project package thumbnails — port of `VideoProject.captureThumbnail` /
 * `generateThumbnail` plus the Home card's `thumbnail.jpg` read.
 *
 * The original walks the active timeline's video-track clips in order, takes the first
 * image/video whose file is reachable, extracts a frame at the clip's trim start
 * (`AVAssetImageGenerator`, aspect-preserving box with ~640px on the long edge) and
 * encodes JPEG quality 0.7 into `Project.thumbnailFilename` — a per-project-session
 * cache: the first save kicks the generation off, later saves ride the cached bytes,
 * and a package with no reachable clip keeps (or shows) the film placeholder.
 *
 * This build does the same with ffmpeg, with two honest additions:
 *  - the bytes land on disk as soon as they are ready, so the *first* save after the
 *    fix already produces a card image (the original only writes the cache on a later
 *    save);
 *  - `scheduleThumbnailGeneration` is also fired from `homeEntries` for packages that
 *    predate the feature, so existing projects get backfilled the first time Home
 *    lists them instead of staying placeholder-only forever.
 */
import { EventEmitter } from 'events'
import fs from 'fs'
import path from 'path'
import { runFfmpeg } from './ffmpeg'
import {
  decodeProjectFile, decodeManifest, emptyManifest,
  type MediaManifest, type MediaManifestEntry, type ProjectFile, type Timeline
} from '@shared/model'

/** `Project.thumbnailFilename` — Constants.swift's name, byte for byte. */
export const THUMBNAIL_FILENAME = 'thumbnail.jpg'

/** `VideoProject.thumbnailMaxPixelSize` — the box the frame is scaled inside. */
const THUMBNAIL_MAX_PIXEL = 640

/** libjpeg quality ≈ 0.7 — ffmpeg's qscale runs 1 (best) … 31 (worst). */
const JPEG_QSCALE = 3

/** Give up on a package after this many failed generations (no endless retries). */
const MAX_ATTEMPTS = 3

/** 'written' — a package's `thumbnail.jpg` landed; the Home grid should re-read it. */
export const thumbnails = new EventEmitter()

const inFlight = new Set<string>()
const produced = new Set<string>()
const attempts = new Map<string, number>()

/** Home's backfill can schedule dozens of packages in one list pass — run a few at a
 *  time instead of forking one ffmpeg per package simultaneously. */
const MAX_PARALLEL = 2
let running = 0
const queue: string[] = []

function pump(): void {
  while (running < MAX_PARALLEL && queue.length > 0) {
    const pkg = queue.shift() as string
    running++
    void generate(pkg)
      .then((ok) => {
        if (ok) {
          produced.add(pkg)
          thumbnails.emit('written', pkg)
        }
      })
      .catch(() => undefined)
      .finally(() => {
        running--
        inFlight.delete(pkg)
        pump()
      })
  }
}

/** `<package>/thumbnail.jpg`. */
export function thumbnailPathFor(packagePath: string): string {
  return path.join(packagePath, THUMBNAIL_FILENAME)
}

/** Whether a package already carries a card image (the Home grid reads this). */
export function packageHasThumbnail(packagePath: string): boolean {
  try {
    return fs.existsSync(thumbnailPathFor(packagePath))
  } catch {
    return false
  }
}

/** `store.resolveSource` against an arbitrary package (backfill reads closed projects). */
function resolveEntryFile(entry: MediaManifestEntry, packagePath: string): string {
  if ('external' in entry.source) return entry.source.external.absolutePath
  return path.join(packagePath, entry.source.project.relativePath)
}

interface Candidate {
  file: string
  /** `trimStartFrame / fps` — the frame `AVAssetImageGenerator` would take. */
  timeSeconds: number
}

/** `VideoProject.generateThumbnail`'s candidate walk over the active timeline. */
function thumbnailCandidates(doc: ProjectFile, manifest: MediaManifest, packagePath: string): Candidate[] {
  const timeline: Timeline | undefined =
    doc.timelines.find((t) => t.id === doc.activeTimelineId) ?? doc.timelines[0]
  if (!timeline) return []
  const fps = Math.max(1, timeline.fps)
  const out: Candidate[] = []
  for (const track of timeline.tracks) {
    if (track.type !== 'video') continue
    for (const clip of track.clips) {
      if (clip.mediaType !== 'image' && clip.mediaType !== 'video') continue
      const entry = manifest.entries.find((e) => e.id === clip.mediaRef)
      if (!entry) continue
      const file = resolveEntryFile(entry, packagePath)
      out.push({ file, timeSeconds: Math.max(0, clip.trimStartFrame ?? 0) / fps })
    }
  }
  return out
}

function readPackageFiles(packagePath: string): { doc: ProjectFile; manifest: MediaManifest } | null {
  try {
    const doc = decodeProjectFile(
      JSON.parse(fs.readFileSync(path.join(packagePath, 'project.json'), 'utf8'))
    )
    let manifest: MediaManifest = emptyManifest()
    const manifestFile = path.join(packagePath, 'media.json')
    if (fs.existsSync(manifestFile)) {
      try {
        manifest = decodeManifest(JSON.parse(fs.readFileSync(manifestFile, 'utf8')))
      } catch {
        /* an unreadable manifest only means fewer candidates */
      }
    }
    return { doc, manifest }
  } catch {
    return null // corrupt or missing package — the card keeps its placeholder
  }
}

async function generate(packagePath: string): Promise<boolean> {
  const files = readPackageFiles(packagePath)
  if (!files) return false
  for (const candidate of thumbnailCandidates(files.doc, files.manifest, packagePath)) {
    if (!fs.existsSync(candidate.file)) continue // offline media: try the next clip
    const tmp = path.join(packagePath, `.thumbnail-${process.pid}.tmp.jpg`)
    try {
      await runFfmpeg(
        [
          '-ss', candidate.timeSeconds.toFixed(3),
          '-i', candidate.file,
          '-frames:v', '1',
          // Aspect-preserving box: ~640px on the long edge, like the generator's maximumSize.
          '-vf', `scale=${THUMBNAIL_MAX_PIXEL}:${THUMBNAIL_MAX_PIXEL}:force_original_aspect_ratio=decrease`,
          '-q:v', String(JPEG_QSCALE),
          tmp
        ],
        { timeoutMs: 30_000 }
      )
      if (!fs.existsSync(tmp) || fs.statSync(tmp).size === 0) continue
      fs.renameSync(tmp, thumbnailPathFor(packagePath))
      return true
    } catch {
      try {
        fs.rmSync(tmp, { force: true })
      } catch {
        /* best effort */
      }
      // like the original's `guard let cgImage … else continue`: next candidate
    }
  }
  return false
}

/**
 * `captureThumbnail`'s once-per-session kick, callable from anywhere: at most one
 * generation runs per package, a package that produced bytes this session is never
 * regenerated (the original's `cachedThumbnail`), and one that found no candidate
 * retries on the next call (the original re-kicks every save until the cache fills),
 * up to `MAX_ATTEMPTS`. Fire-and-forget — results arrive over the `written` event.
 */
export function scheduleThumbnailGeneration(packagePath: string): void {
  if (process.env.VITEST || process.env.NODE_ENV === 'test') return
  let pkg: string
  try {
    pkg = path.resolve(packagePath)
  } catch {
    return
  }
  if (inFlight.has(pkg) || produced.has(pkg)) return
  if ((attempts.get(pkg) ?? 0) >= MAX_ATTEMPTS) return
  inFlight.add(pkg)
  attempts.set(pkg, (attempts.get(pkg) ?? 0) + 1)
  queue.push(pkg)
  pump()
}
