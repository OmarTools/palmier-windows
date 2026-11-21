/**
 * Clip Settings Mismatch sheet — the port of `ProjectSettingsMismatchView.swift`.
 *
 * A *user* placement (the media tile's "+", a tile dropped on a lane, a file dropped
 * from Explorer) runs `placeWithSettingsCheck` first: main answers `proceed` (possibly
 * after silently adopting the first clip's settings) or parks the `add_clips` in the
 * store and raises this 360 px sheet. The Project/Clip grid flags the differing values,
 * and both buttons dismiss-and-run the deferred placement — "Change to Match" applies
 * the clip's fps/resolution first through the ordinary `set_project_settings` tool path,
 * exactly like the original's `applyTimelineSettings` call from the button.
 */
import { t } from './i18n'
import { useStore, useTimeline } from './store'

/**
 * addClipsWithSettingsCheck(assets:operation:) — ask the gate, then either run the
 * placement now or hand it to the sheet. Only the UI flows come through here; the
 * agent's `add_clips` goes straight to the dispatcher, as in the original.
 */
export async function placeWithSettingsCheck(
  mediaRefs: string[],
  // The callbacks are the flows' own `run('add_clips', …)` calls — their result value is
  // irrelevant here, so any return travels through untouched.
  place: () => unknown
): Promise<void> {
  const check = await window.palmier.placementCheck(mediaRefs)
  if (check.action === 'proceed') {
    await place()
    return
  }
  useStore.getState().openSettingsMismatch(check, () => void place())
}

export function SettingsMismatchDialog(): React.ReactElement | null {
  const mismatch = useStore((s) => s.settingsMismatch)
  const run = useStore((s) => s.run)
  const timeline = useTimeline()
  if (!mismatch || !timeline) return null

  const fpsMismatch = mismatch.clipFPS !== timeline.fps
  const resMismatch =
    mismatch.clipWidth !== timeline.width || mismatch.clipHeight !== timeline.height

  const changeToMatch = async (): Promise<void> => {
    const applied = await run('set_project_settings', {
      fps: mismatch.clipFPS,
      width: mismatch.clipWidth,
      height: mismatch.clipHeight
    })
    // A refusal keeps the sheet up so "Keep Current" can still release the placement —
    // `run` has already toasted the reason (the original's engine cannot fail here; the
    // port's even-pixel rounding can leave nothing to change).
    if (applied) useStore.getState().closeSettingsMismatch()
  }

  return (
    <div className="modal-backdrop mismatch-layer">
      <div className="mismatch-sheet" role="dialog" aria-label={t('Clip Settings Mismatch')}>
        <div className="mismatch-title">{t('Clip Settings Mismatch')}</div>
        <div className="mismatch-sub">
          {t("The clip you're adding has different settings than the current project.")}
        </div>
        <div className="mismatch-grid">
          <span />
          <span className="mismatch-head">{t('Project')}</span>
          <span className="mismatch-head">{t('Clip')}</span>
          <span className="mismatch-label">FPS</span>
          <span className="mismatch-num">{timeline.fps}</span>
          <span className={`mismatch-num${fpsMismatch ? ' warn' : ''}`}>{mismatch.clipFPS}</span>
          <span className="mismatch-label">{t('Resolution')}</span>
          <span className="mismatch-num">
            {timeline.width} x {timeline.height}
          </span>
          <span className={`mismatch-num${resMismatch ? ' warn' : ''}`}>
            {mismatch.clipWidth} x {mismatch.clipHeight}
          </span>
        </div>
        <div className="mismatch-actions">
          <button className="btn" onClick={() => useStore.getState().closeSettingsMismatch()}>
            {t('Keep Current')}
          </button>
          <button className="btn primary" onClick={() => void changeToMatch()}>
            {t('Change to Match')}
          </button>
        </div>
      </div>
    </div>
  )
}
