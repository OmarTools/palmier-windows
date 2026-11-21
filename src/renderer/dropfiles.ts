/**
 * Dropping files from Explorer / Finder.
 *
 * The original asks macOS for `fileURL`s; a browser drag out of Explorer carries only
 * `File` objects, so the absolute path has to come from Electron. Two doors are tried:
 *
 *  1. `File.path` — Electron's own field on picker/drag payloads (deprecated in favour of
 *     `webUtils` but present for the whole Electron 31 line this build pins).
 *  2. `webUtils.getPathForFile` — the documented API, reached through preload. This is a
 *     synchronous call; the bridge can refuse to carry a `File`, so a throw means "not
 *     this door", not "no path".
 *
 * '' comes back only when both doors are shut — an internal drag (the panel's own tiles,
 * which carry a media id instead), or a payload the renderer is not allowed to read. Callers
 * say so rather than silently importing nothing.
 */
export const droppedPath = (file: File): string => {
  const direct = (file as File & { path?: string }).path
  if (direct) return direct
  try {
    return window.palmier.getPathForFile(file) || ''
  } catch {
    return ''
  }
}
