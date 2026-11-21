/**
 * KeyframeStrip — the three-button rail `KeyframeControlStrip.swift` draws: step to the
 * previous keyframe, stamp or drop the one under the playhead, step to the next.
 *
 * The diamond is filled only when the playhead sits *on* a keyframe; the amber rides
 * `isOnKeyframe || hasKeyframes`, exactly like `keyframeColor`, so a populated property
 * stays highlighted while you scroll through it.
 */
import { t } from './i18n'

export interface KeyframeStripProps {
  /** null → nowhere to step (no keyframe before / after). */
  onPrev: (() => void) | null
  onNext: (() => void) | null
  /** null → this property can't be stamped here; the help text explains why. */
  onToggle: (() => void) | null
  isOnKeyframe: boolean
  hasKeyframes: boolean
  /** `unavailableKeyframeHelp` — shown while `onToggle` is null. */
  unavailableHelp?: string
  /** Rail-level class, for the two homes (`insp-kf`, `tl-lane-strip`). */
  className?: string
}

export function KeyframeStrip(props: KeyframeStripProps): JSX.Element {
  const { onPrev, onNext, onToggle, isOnKeyframe, hasKeyframes, unavailableHelp, className } = props
  const active = isOnKeyframe || hasKeyframes
  const toggleTitle = onToggle
    ? isOnKeyframe
      ? t('Delete keyframe')
      : t('Add keyframe')
    : unavailableHelp ?? t('Move playhead inside the clip')

  return (
    <span className={`kf-strip${className ? ` ${className}` : ''}`} role="group" aria-label={t('Keyframes')}>
      <button
        type="button"
        className="kf-btn"
        title={t('Go to previous keyframe')}
        disabled={!onPrev}
        onClick={() => onPrev?.()}
      >
        ‹
      </button>
      <button
        type="button"
        className={`kf-btn kf-diamond${active ? ' is-active' : ''}`}
        title={toggleTitle}
        disabled={!onToggle}
        onClick={() => onToggle?.()}
      >
        {isOnKeyframe ? '◆' : '◇'}
      </button>
      <button
        type="button"
        className="kf-btn"
        title={t('Go to next keyframe')}
        disabled={!onNext}
        onClick={() => onNext?.()}
      >
        ›
      </button>
    </span>
  )
}
