/**
 * Wording tests for `AppNotifications.swift` — the notification bodies are the
 * original's exact English strings, so they are pinned here.
 */
import { describe, expect, it } from 'vitest'
import { exportCompleteBody, exportFailedBody, exportNotificationFor } from './notifications'
import type { ExportJob } from './export/exporter'

const job = (over: Partial<ExportJob> = {}): ExportJob => ({
  jobId: 'j1',
  filename: 'cut.mp4',
  path: 'C:/out/cut.mp4',
  mode: 'video',
  codec: 'H.264',
  status: 'completed',
  progress: 1,
  warnings: [],
  source: 'agent',
  createdAt: 0,
  ...over
})

describe('exportCompleteBody', () => {
  it('says the file is ready when there are no warnings', () => {
    expect(exportCompleteBody('cut.mp4', undefined, 0)).toBe('cut.mp4 is ready.')
  })

  it('appends the frame size with the × character', () => {
    expect(exportCompleteBody('cut.mp4', { width: 1920, height: 1080 }, 0)).toBe('cut.mp4 (1920×1080) is ready.')
  })

  it('falls back to "Export" for a blank name', () => {
    expect(exportCompleteBody('   ', undefined, 0)).toBe('Export is ready.')
  })

  it('singularises one warning', () => {
    expect(exportCompleteBody('cut.mp4', undefined, 1)).toBe('cut.mp4 exported with 1 warning.')
  })

  it('pluralises N warnings', () => {
    expect(exportCompleteBody('cut.mp4', undefined, 3)).toBe('cut.mp4 exported with 3 warnings.')
  })
})

describe('exportFailedBody', () => {
  it('uses the trimmed reason when present', () => {
    expect(exportFailedBody('cut.mp4', '  ffmpeg exited 1  ')).toBe('ffmpeg exited 1')
  })

  it('falls back to "<name> could not be exported." when the reason is blank', () => {
    expect(exportFailedBody('cut.mp4', '   ')).toBe('cut.mp4 could not be exported.')
  })

  it('uses "The export" when the name is blank too', () => {
    expect(exportFailedBody('', '')).toBe('The export could not be exported.')
  })
})

describe('exportNotificationFor', () => {
  it('notifies for a completed agent export and reveals it in Explorer', () => {
    const n = exportNotificationFor(job({ outputSize: { width: 1920, height: 1080 } }))
    expect(n).toEqual({
      title: 'Export complete',
      body: 'cut.mp4 (1920×1080) is ready.',
      revealPath: 'C:/out/cut.mp4'
    })
  })

  it('notifies for a failed agent export with no reveal path', () => {
    const n = exportNotificationFor(job({ status: 'failed', error: 'no ffmpeg' }))
    expect(n).toEqual({ title: 'Export failed', body: 'no ffmpeg' })
  })

  it('stays silent for manual (in-app sheet) exports', () => {
    expect(exportNotificationFor(job({ source: 'manual' }))).toBeNull()
  })

  it('stays silent for canceled jobs', () => {
    expect(exportNotificationFor(job({ status: 'canceled' }))).toBeNull()
  })

  it('reports the warning count on completion', () => {
    const n = exportNotificationFor(job({ warnings: ['a', 'b'] }))
    expect(n?.body).toBe('cut.mp4 exported with 2 warnings.')
  })
})
