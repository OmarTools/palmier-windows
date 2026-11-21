/**
 * `palmier://` — the protocol the renderer loads video/audio/images through.
 *
 * The page runs on an http origin (the dev server or the packaged file), so plain
 * `file://` sources are blocked by the browser. This handler streams project media
 * with proper `Range` support, which is what `<video>` needs for seeking.
 */
import { protocol } from 'electron'
import fs from 'fs'
import path from 'path'

const MIME: Record<string, string> = {
  '.mp4': 'video/mp4',
  '.m4v': 'video/mp4',
  '.mov': 'video/quicktime',
  '.webm': 'video/webm',
  '.mkv': 'video/x-matroska',
  '.avi': 'video/x-msvideo',
  '.mp3': 'audio/mpeg',
  '.wav': 'audio/wav',
  '.aac': 'audio/aac',
  '.m4a': 'audio/mp4',
  '.aiff': 'audio/aiff',
  '.aif': 'audio/aiff',
  '.aifc': 'audio/aiff',
  '.caf': 'audio/x-caf',
  '.flac': 'audio/flac',
  '.ogg': 'audio/ogg',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.tif': 'image/tiff',
  '.tiff': 'image/tiff',
  '.heic': 'image/heic',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.bmp': 'image/bmp',
  '.svg': 'image/svg+xml',
  '.srt': 'text/plain',
  '.vtt': 'text/vtt',
  '.json': 'application/json'
}

export function registerMediaSchemes(): void {
  protocol.registerSchemesAsPrivileged([
    {
      scheme: 'palmier',
      privileges: {
        standard: true,
        secure: true,
        supportFetchAPI: true,
        stream: true,
        bypassCSP: true,
        corsEnabled: true
      }
    }
  ])
}

/** `palmier://file/<encodeURIComponent(absolute path)>` */
export function mediaUrlFor(absolutePath: string): string {
  const normalized = path.resolve(absolutePath).replace(/\\/g, '/')
  return `palmier://file/${encodeURIComponent(normalized)}`
}

function streamFile(filePath: string, start: number, length: number, status: number, headers: Record<string, string>) {
  // The consumer regularly walks away (a `<video>` seek aborts the previous range),
  // so the fs stream must be torn down with it — otherwise `enqueue` on a cancelled
  // controller throws inside an event callback, which is an uncaught exception in the
  // Electron main process and pops the modal error dialog that freezes the app.
  let rs: fs.ReadStream | null = null
  let finished = false
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      const source = fs.createReadStream(filePath, { start, end: start + length - 1 })
      rs = source
      source.on('data', (chunk) => {
        if (finished) return
        try {
          controller.enqueue(new Uint8Array(chunk as Buffer))
        } catch {
          finished = true
          source.destroy()
        }
      })
      source.on('end', () => {
        if (finished) return
        finished = true
        try { controller.close() } catch { /* already closed */ }
      })
      source.on('error', (e) => {
        if (finished) return
        finished = true
        try { controller.error(e) } catch { /* already closed */ }
      })
      source.on('close', () => { finished = true })
    },
    cancel() {
      finished = true
      rs?.destroy()
      rs = null
    }
  })
  return new Response(stream, { status, headers })
}

export function registerMediaProtocol(): void {
  protocol.handle('palmier', (request) => {
    try {
      if (request.method === 'OPTIONS') {
        return new Response(null, {
          status: 204,
          headers: {
            'Access-Control-Allow-Origin': '*',
            'Access-Control-Allow-Methods': 'GET, HEAD, OPTIONS',
            'Access-Control-Allow-Headers': request.headers.get('Access-Control-Request-Headers') ?? 'Range',
            'Access-Control-Expose-Headers': 'Content-Length, Content-Range, Accept-Ranges',
            'Access-Control-Max-Age': '600'
          }
        })
      }
      const url = new URL(request.url)
      if (url.hostname !== 'file') return new Response('Not found', { status: 404 })
      const decoded = decodeURIComponent(url.pathname.replace(/^\//, ''))
      const filePath = path.normalize(decoded)
      if (!fs.existsSync(filePath)) return new Response('Missing', { status: 404 })
      const stat = fs.statSync(filePath)
      if (!stat.isDirectory()) {
        const type = MIME[path.extname(filePath).toLowerCase()] ?? 'application/octet-stream'
        const base: Record<string, string> = {
          'Content-Type': type,
          'Accept-Ranges': 'bytes',
          'Cache-Control': 'no-store',
          // The renderer sets `crossOrigin` so the canvas stays untainted; that needs
          // an explicit CORS grant even on a privileged custom scheme.
          'Access-Control-Allow-Origin': '*'
        }
        const range = request.headers.get('Range')
        const m = range ? /bytes=(\d*)-(\d*)/.exec(range) : null
        if (m) {
          const startRaw = m[1] ? parseInt(m[1], 10) : 0
          const endRaw = m[2] ? parseInt(m[2], 10) : stat.size - 1
          if (Number.isNaN(startRaw) || startRaw >= stat.size) {
            return new Response(null, { status: 416, headers: { ...base, 'Content-Range': `bytes */${stat.size}` } })
          }
          const start = startRaw
          const end = Math.min(endRaw >= 0 ? endRaw : stat.size - 1, stat.size - 1)
          const length = end - start + 1
          return streamFile(filePath, start, length, 206, {
            ...base,
            'Content-Length': String(length),
            'Content-Range': `bytes ${start}-${end}/${stat.size}`
          })
        }
        return streamFile(filePath, 0, stat.size, 200, {
          ...base,
          'Content-Length': String(stat.size)
        })
      }
      // Directories are listed by the UI, never served.
      return new Response('Directory', { status: 404 })
    } catch (e) {
      return new Response((e as Error)?.message ?? 'media error', { status: 500 })
    }
  })
}
