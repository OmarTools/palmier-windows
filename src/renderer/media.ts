/**
 * Media source manager — owns the `<video>`/`<img>` elements behind every asset.
 *
 * One element per asset is shared by every clip that uses it, so overlapping clips
 * from the same source stay in sync (the original app flattens them into one
 * AVPlayerItem per source too). Video elements live at `palmier://` URLs, which the
 * main process streams with Range support so seeking is cheap.
 */
export type MediaKind = 'video' | 'image' | 'other'

const IMAGE_TYPES = new Set(['image'])

export class MediaSources {
  private videos = new Map<string, HTMLVideoElement>()
  private images = new Map<string, HTMLImageElement>()
  /** Denoised twins — one `<audio>` per baked wet file, lockstep with the source element. */
  private wets = new Map<string, HTMLAudioElement>()
  private wetFailed = new Set<string>()
  private urlCache = new Map<string, Promise<string | null>>()
  private failed = new Set<string>()

  /**
   * While true the player is running in real time: `seek` only corrects large drift
   * instead of awaiting a `seeked` event, so the rAF loop stays smooth.
   */
  live = false
  /** Preview mute. Audio elements honour it, `<video>` elements too. */
  muted = false

  kindOf(type: string): MediaKind {
    if (type === 'video') return 'video'
    if (IMAGE_TYPES.has(type)) return 'image'
    return 'other'
  }

  url(mediaRef: string): Promise<string | null> {
    let p = this.urlCache.get(mediaRef)
    if (!p) {
      p = window.palmier.mediaUrl(mediaRef).catch(() => null)
      this.urlCache.set(mediaRef, p)
    }
    return p
  }

  /** Drops cached URLs — called when the manifest changes (re-imported assets). */
  invalidate(): void {
    this.urlCache.clear()
    this.failed.clear()
    this.images.clear()
    this.videos.clear()
    this.wets.clear()
    this.wetFailed.clear()
  }

  async image(mediaRef: string): Promise<HTMLImageElement | null> {
    if (this.failed.has(mediaRef)) return null
    const existing = this.images.get(mediaRef)
    if (existing) return existing
    const url = await this.url(mediaRef)
    if (!url) return null
    const img = new Image()
    img.crossOrigin = 'anonymous'
    img.src = url
    try {
      await img.decode()
    } catch {
      this.failed.add(mediaRef)
      return null
    }
    this.images.set(mediaRef, img)
    return img
  }

  async video(mediaRef: string): Promise<HTMLVideoElement | null> {
    if (this.failed.has(mediaRef)) return null
    const existing = this.videos.get(mediaRef)
    if (existing && existing.readyState >= 1) return existing
    const url = await this.url(mediaRef)
    if (!url) return null

    const video = existing ?? document.createElement('video')
    if (!existing) {
      video.playsInline = true
      video.preload = 'auto'
      video.crossOrigin = 'anonymous'
      video.src = url
      this.videos.set(mediaRef, video)
      video.addEventListener('error', () => this.failed.add(mediaRef), { once: true })
    }
    video.muted = this.muted
    if (video.readyState >= 1) return video
    await new Promise<void>((resolve) => {
      const done = () => { video.removeEventListener('loadeddata', done); video.removeEventListener('error', done); resolve() }
      video.addEventListener('loadeddata', done)
      video.addEventListener('error', done)
      setTimeout(done, 4000)
    })
    return video.readyState >= 1 ? video : null
  }

  /**
   * The denoised twin element for a media — the port of `insertDenoisedTwin`, which
   * adds a second audio track cut from the baked wet file. Sync (unlike `video()`):
   * a not-yet-loaded `<audio>` accepts `play()`/`currentTime` and catches up when data
   * lands, and `syncAudio` runs per frame, so nothing here waits. A changed URL is a
   * re-bake (new size/mtime tag) — the element repoints and is eligible again after a
   * playback error (`wetFailed`).
   */
  wet(mediaRef: string, url: string | null): HTMLAudioElement | null {
    const existing = this.wets.get(mediaRef)
    if (!url) {
      if (existing) {
        existing.pause()
        this.wets.delete(mediaRef)
      }
      return null
    }
    if (existing && this.wetFailed.has(mediaRef)) return null
    if (existing && existing.getAttribute('src') === url) {
      existing.muted = this.muted
      return existing
    }
    const el = existing ?? document.createElement('audio')
    if (existing) existing.pause()
    else this.wets.set(mediaRef, el)
    this.wetFailed.delete(mediaRef)
    el.preload = 'auto'
    el.muted = this.muted
    el.setAttribute('src', url)
    el.addEventListener('error', () => this.wetFailed.add(mediaRef), { once: true })
    el.load()
    return el
  }

  /**
   * Seek a video and wait for the frame to land (scrubbing path). In `live` mode this
   * only nudges the element back on target and returns immediately.
   *
   * The wait is *verified*: a timed-out seek still resolves (the old code did that after
   * 600ms regardless), and the compositor then draws whatever frame is current — on a cold
   * element that is the previous frame, which is how a capture ended up a source frame
   * behind the export. So the position and the presence of data are checked, and one
   * bounded retry follows; re-issuing the seek is also what kickstarts the Range fetch
   * on an element that has only loaded metadata. There is deliberately no wait before
   * the first attempt — seeking is what fetches, and pre-waiting cost seconds per frame.
   */
  async seek(video: HTMLVideoElement, seconds: number): Promise<void> {
    const t = Math.max(0, seconds)
    if (Math.abs(video.currentTime - t) < 1 / 240 && video.readyState >= 2) return
    if (this.live) {
      if (Math.abs(video.currentTime - t) > 0.12) video.currentTime = t
      if (video.paused && !video.ended) void video.play().catch(() => undefined)
      return
    }
    for (let attempt = 0; attempt < 2; attempt++) {
      const landed = await seekOnce(video, t, attempt === 0 ? 600 : 3000)
      // `landed` matters: `currentTime` jumps to the target the moment it is assigned, so
      // position alone would "verify" a seek whose `seeked` never fired — the element still
      // shows its previous frame. 1/12s tolerates a landing on the neighbouring frame of a
      // VFR source while still catching a seek that never moved.
      if (landed && video.readyState >= 2 && Math.abs(video.currentTime - t) < 1 / 12) return
    }
  }

  /** Applies the preview mute state to every live element. */
  applyMute(): void {
    for (const v of this.videos.values()) v.muted = this.muted
    for (const w of this.wets.values()) w.muted = this.muted
  }

  /** Pauses every element whose mediaRef isn't in `active` (end of clip / stop). */
  pauseExcept(active: Set<string>): void {
    for (const [ref, v] of this.videos) if (!active.has(ref)) v.pause()
    for (const [ref, w] of this.wets) if (!active.has(ref)) w.pause()
  }

  pauseAll(): void {
    for (const v of this.videos.values()) v.pause()
    for (const w of this.wets.values()) w.pause()
  }

  /** Probe hook — the wet twins' transport state (e2e asserts the lockstep blend). */
  wetStates(): Array<{ ref: string; src: string; paused: boolean; currentTime: number; volume: number; readyState: number }> {
    return [...this.wets].map(([ref, el]) => ({
      ref,
      src: el.getAttribute('src') ?? '',
      paused: el.paused,
      currentTime: el.currentTime,
      volume: el.volume,
      readyState: el.readyState
    }))
  }

  clear(): void {
    this.pauseAll()
    for (const v of this.videos.values()) {
      v.removeAttribute('src')
      v.load()
    }
    for (const w of this.wets.values()) {
      w.removeAttribute('src')
      w.load()
    }
    this.videos.clear()
    this.images.clear()
    this.wets.clear()
    this.urlCache.clear()
    this.failed.clear()
    this.wetFailed.clear()
  }
}

/**
 * One bounded seek. Resolves `true` only when the `seeked` event confirmed the frame
 * landed, `false` on timeout or a failed assignment — the caller must not mistake a
 * timed-out seek for a completed one.
 */
function seekOnce(video: HTMLVideoElement, t: number, timeoutMs: number): Promise<boolean> {
  return new Promise<boolean>((resolve) => {
    let settled = false
    const onSeeked = (): void => finish(true)
    const finish = (landed: boolean): void => {
      if (settled) return
      settled = true
      video.removeEventListener('seeked', onSeeked)
      resolve(landed)
    }
    video.addEventListener('seeked', onSeeked)
    try {
      video.currentTime = t
    } catch {
      finish(false)
    }
    setTimeout(() => finish(false), timeoutMs)
  })
}

export const media = new MediaSources()
