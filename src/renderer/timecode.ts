/**
 * Timecode helpers — port of `Utilities/TimeFormatting.swift`
 * (`formatTimecode` / `parseTimecode`), shared by the Preview read-out and the
 * marker editor's Time / Duration fields.
 */

const pad = (n: number, w = 2): string => String(Math.floor(n)).padStart(w, '0')

/** `HH:MM:SS:FF` (non-drop). Negative frames keep a leading `-`. */
export function formatTimecode(frame: number, fps: number): string {
  if (!(fps > 0)) return '00:00:00:00'
  const absFrame = Math.abs(Math.round(frame))
  const ff = absFrame % fps
  const ss = Math.floor(absFrame / fps) % 60
  const mm = Math.floor(absFrame / (fps * 60)) % 60
  const hh = Math.floor(absFrame / (fps * 3600))
  const sign = frame < 0 ? '-' : ''
  return `${sign}${pad(hh)}:${pad(mm)}:${pad(ss)}:${pad(ff)}`
}

/** Exact inverse of `formatTimecode`; `null` when the field doesn't parse. */
export function parseTimecode(value: string, fps: number): number | null {
  const fields = value.split(':')
  if (fps < 1 || fps > 1000 || fields.length !== 4) return null
  const [hh, mm, ss, ff] = fields.map((f) => Number(f.trim()))
  if (![hh, mm, ss, ff].every((n) => Number.isInteger(n))) return null
  if (hh < 0 || hh >= 1000 || mm < 0 || mm >= 60 || ss < 0 || ss >= 60 || ff < 0 || ff >= fps) return null
  return ((hh * 3600 + mm * 60 + ss) * fps) + ff
}
