/**
 * Shared helpers for MCP tool implementations — mirrors the validation helpers in
 * `Sources/PalmierPro/Agent/Tools/ToolExecutor.swift`.
 */
import { store, ToolError, evenSize, qualityShortEdge, parseAspectRatio } from '../store'
import * as ops from '../ops'
import {
  Clip, ClipType, Timeline, Track, ProjectFile, MediaManifestEntry, clipEnd, newId, ID_PREFIXES,
  defaultTextStyle, RGBA, Effect, KeyframeTrack, AnimPair, Crop
} from '@shared/model'
import { clampParam, EFFECT_BY_ID, resolveParamValue } from '@shared/effects'

export interface ToolOutput {
  text: string
  isError?: boolean
  structuredContent?: unknown
}

export const ok = (value: unknown, pretty = true): ToolOutput => ({
  text: JSON.stringify(value, null, pretty ? 2 : 0)
})

export const err = (message: string): ToolOutput => ({ text: message, isError: true })

export function run<T>(fn: () => T): Promise<T> | T {
  try {
    return fn()
  } catch (e) {
    if (e instanceof ToolError) return err(e.message) as unknown as T
    return err((e as Error).message || String(e)) as unknown as T
  }
}

/** Async-aware wrapper: preserves thrown ToolErrors as rejected promises for async handlers. */
export async function runAsync<T>(fn: () => T | Promise<T>): Promise<T> {
  try {
    return await fn()
  } catch (e) {
    if (e instanceof ToolError) return err(e.message) as unknown as T
    return err((e as Error).message || String(e)) as unknown as T
  }
}

// ---------------------------------------------------------------------------
// argument validation
// ---------------------------------------------------------------------------

/**
 * Mirrors `validateUnknownKeys` in `ToolExecutor.swift`: unknown keys are sorted and each is
 * quoted individually (`'a', 'b'`), the allowed list is sorted and unquoted, and `path`
 * prefixes the message (`manage_markers: …`). A key present with a null value counts as
 * present — only absent keys are ignored.
 */
export function validateUnknownKeys(args: Record<string, unknown>, allowed: string[], path = ''): void {
  const unknown = Object.keys(args).filter((k) => !allowed.includes(k) && args[k] !== undefined)
  if (unknown.length) {
    const prefix = path ? `${path}: ` : ''
    const unknownList = [...unknown].sort().map((k) => `'${k}'`).join(', ')
    const allowedList = allowed.length ? [...allowed].sort().join(', ') : 'none'
    throw new ToolError(`${prefix}unknown field(s) ${unknownList}. Allowed: ${allowedList}.`)
  }
}

export function requireString(args: Record<string, unknown>, key: string): string {
  const v = args[key]
  if (typeof v !== 'string' || !v.length) throw new ToolError(`Missing required argument: ${key}`)
  return v
}

export function optString(args: Record<string, unknown>, key: string): string | undefined {
  const v = args[key]
  if (v === undefined || v === null || v === '') return undefined
  if (typeof v !== 'string') throw new ToolError(`${key}: expected a string.`)
  return v
}

export function optInt(args: Record<string, unknown>, key: string): number | undefined {
  const v = args[key]
  if (v === undefined || v === null) return undefined
  if (typeof v !== 'number' || !Number.isFinite(v)) throw new ToolError(`${key}: expected a number.`)
  return Math.trunc(v)
}

export function reqInt(args: Record<string, unknown>, key: string): number {
  const v = optInt(args, key)
  if (v === undefined) throw new ToolError(`Missing required argument: ${key}`)
  return v
}

export function optNumber(args: Record<string, unknown>, key: string): number | undefined {
  const v = args[key]
  if (v === undefined || v === null) return undefined
  if (typeof v !== 'number' || !Number.isFinite(v)) throw new ToolError(`${key}: value must be finite.`)
  return v
}

export function reqNumber(args: Record<string, unknown>, key: string): number {
  const v = optNumber(args, key)
  if (v === undefined) throw new ToolError(`Missing required argument: ${key}`)
  return v
}

export function optBool(args: Record<string, unknown>, key: string): boolean | undefined {
  const v = args[key]
  if (v === undefined || v === null) return undefined
  if (typeof v !== 'boolean') throw new ToolError(`${key}: expected a boolean.`)
  return v
}

export function optEnum<T extends string>(args: Record<string, unknown>, key: string, values: readonly T[]): T | undefined {
  const v = optString(args, key)
  if (v === undefined) return undefined
  if (!values.includes(v as T)) throw new ToolError(`${key}: expected one of ${values.join(', ')}.`)
  return v as T
}

export function reqEnum<T extends string>(args: Record<string, unknown>, key: string, values: readonly T[]): T {
  const v = optEnum(args, key, values)
  if (v === undefined) throw new ToolError(`Missing required argument: ${key}`)
  return v
}

export function optStringArray(args: Record<string, unknown>, key: string): string[] | undefined {
  const v = args[key]
  if (v === undefined || v === null) return undefined
  if (!Array.isArray(v)) throw new ToolError(`${key}: expected an array.`)
  return v.map((x) => String(x))
}

export function optNumberArray(args: Record<string, unknown>, key: string): number[] | undefined {
  const v = args[key]
  if (v === undefined || v === null) return undefined
  if (!Array.isArray(v)) throw new ToolError(`${key}: expected an array.`)
  return v.map((x) => {
    if (typeof x !== 'number' || !Number.isFinite(x)) throw new ToolError(`${key}: value must be finite.`)
    return x
  })
}

export function optObject(args: Record<string, unknown>, key: string): Record<string, unknown> | undefined {
  const v = args[key]
  if (v === undefined || v === null) return undefined
  if (typeof v !== 'object' || Array.isArray(v)) throw new ToolError(`${key}: expected an object.`)
  return v as Record<string, unknown>
}

// ---------------------------------------------------------------------------
// colors
// ---------------------------------------------------------------------------

export function parseColor(value: string, path: string): RGBA {
  const m = /^#([0-9a-fA-F]{3}|[0-9a-fA-F]{6}|[0-9a-fA-F]{8})$/.exec(value.trim())
  if (!m) throw new ToolError(`${path}: invalid color '${value}'. Expected '#RGB', '#RRGGBB', or '#RRGGBBAA'.`)
  let hex = m[1]
  if (hex.length === 3) hex = hex.split('').map((c) => c + c).join('')
  const r = parseInt(hex.slice(0, 2), 16) / 255
  const g = parseInt(hex.slice(2, 4), 16) / 255
  const b = parseInt(hex.slice(4, 6), 16) / 255
  const a = hex.length === 8 ? parseInt(hex.slice(6, 8), 16) / 255 : 1
  return { r, g, b, a }
}

export function colorToHex(c: RGBA, includeAlpha = false): string {
  const p = (v: number) => Math.round(Math.max(0, Math.min(1, v)) * 255).toString(16).padStart(2, '0')
  const base = `#${p(c.r)}${p(c.g)}${p(c.b)}`
  if (includeAlpha || c.a < 1) return base + p(c.a)
  return base
}

// ---------------------------------------------------------------------------
// clip lookup / projection helpers shared by several tool modules
// ---------------------------------------------------------------------------

export function resolveClips(timeline: Timeline, clipIds: string[]): { track: Track; clip: Clip }[] {
  return clipIds.map((id) => {
    const hit = ops.findClip(timeline, id)
    if (!hit) throw new ToolError(`Unknown clipId: ${id}`)
    return hit
  })
}

export function assetName(entry: MediaManifestEntry | undefined, mediaRef: string): string {
  return entry?.name ?? mediaRef
}

export function assetDurationSeconds(mediaRef: string): number | undefined {
  return store.manifest.entries.find((e) => e.id === mediaRef)?.duration
}

export function mediaTypeOf(entry: MediaManifestEntry | undefined, fallback: ClipType = 'video'): ClipType {
  return entry?.type ?? fallback
}

/** Audio/video zone partition used when auto-creating tracks. */
export function zoneTrackIndex(timeline: Timeline, type: ClipType): number {
  if (type === 'audio') {
    const idx = timeline.tracks.findIndex((t) => t.type === 'audio')
    return idx === -1 ? timeline.tracks.length : idx
  }
  const idx = timeline.tracks.findIndex((t) => t.type === 'audio')
  return idx === -1 ? 0 : idx
}

export function newTrackId(): string { return newId(ID_PREFIXES.track) }
export function newClipId(): string { return newId(ID_PREFIXES.clip) }

export function isVisual(type: ClipType): boolean {
  return type === 'video' || type === 'image' || type === 'sequence' || type === 'text' || type === 'caption' || type === 'generator'
}

// ---------------------------------------------------------------------------
// short-id compression — mirrors ToolExecutor's id shortening in responses
// ---------------------------------------------------------------------------

export function clipShortId(clip: Clip): string { return clip.id }

export { ops, store, ToolError, evenSize, qualityShortEdge, parseAspectRatio, clampParam, EFFECT_BY_ID, resolveParamValue }
export type { Clip, Timeline, Track, ProjectFile, MediaManifestEntry, Effect, KeyframeTrack, AnimPair, Crop }
export { clipEnd }
