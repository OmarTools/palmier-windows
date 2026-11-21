/**
 * Account chrome — the editor title-bar avatar and the account card it opens.
 *
 * Ports `UserAvatar`, `UserAvatarButton`, and `AccountPopoverCard`
 * (`Sources/PalmierPro/Account/IdentityViews.swift` · `AccountPopoverCard.swift`).
 *
 * The original renders the avatar unconditionally in the title bar's trailing stack
 * (`TitleBarTrailingView`: … Export · UserAvatarButton), and this build's account state is
 * the original's *misconfigured* one — `BackendConfig` ships no Clerk key and no Convex
 * deployment, so `AccountService` never leaves `isMisconfigured`: always signed out, no
 * plan/credit block, and `IdentityStrip` (Home + Settings sidebars) hidden by its own
 * `!isMisconfigured` / `isSignedIn` gates. That is why only the title-bar entry point
 * exists here — the sidebars are correctly bare, as the file headers on HomeWindow and
 * SettingsDialog already say.
 *
 * Honest stubs (there is nothing to talk to in this build):
 *  - **Settings** row opens the real Settings dialog (`SettingsWindowController.show()`).
 *  - **Feedback** row is disabled with the reason in its tooltip — the original's window
 *    submits through `AccountService.sendFeedback`, an unreachable backend.
 *  - **Sign in** row keeps the original action → error flow: instead of a Google OAuth
 *    round trip it sets the card's `lastError` slot (the red line the original shows when
 *    `signInWithGoogle` fails) with the honest reason, reusing the Home window's wording.
 *    The card stays open so the line is visible (the original would dismiss the popover
 *    and let the failed sign-in surface the same line on the next open). The
 *    `isSigningIn` / "Opening Google…" busy state never applies here.
 */
import { useEffect, useRef, useState, type CSSProperties } from 'react'
import { useStore } from './store'
import { t } from './i18n'

/** The one honest reason — the exact string the Home window's sign-in row shows. */
export const NO_BACKEND =
  'Sign-in isn’t available in this build: there is no Palmier account backend to reach.'

/** The tooltip on the disabled Feedback row (port-authored, like the Home tooltips). */
const NO_FEEDBACK = 'Feedback needs the Palmier feedback API, which this build does not have.'

// ---------------------------------------------------------------------------
// icons — hand-drawn SF Symbol stand-ins (SF Symbols do not exist on Windows)
// ---------------------------------------------------------------------------

/** `person.crop.circle` — the signed-out `bareSymbol` avatar (18px in the title bar). */
const IconPersonCircle = ({ size }: { size: number }): JSX.Element => (
  <svg width={size} height={size} viewBox="0 0 18 18" fill="none" aria-hidden="true">
    <circle cx="9" cy="9" r="8.1" stroke="currentColor" strokeWidth="1.4" />
    <circle cx="9" cy="7.1" r="2.5" fill="currentColor" />
    <path
      d="M4.4 14.4a5.2 5.2 0 0 1 9.2 0"
      stroke="currentColor"
      strokeWidth="1.4"
      strokeLinecap="round"
    />
  </svg>
)

/** `person.fill` — the signed-out `filledCircle` avatar glyph (14px in the card). */
const IconPersonFill = ({ size }: { size: number }): JSX.Element => (
  <svg width={size} height={size} viewBox="0 0 14 14" fill="currentColor" aria-hidden="true">
    <circle cx="7" cy="4.3" r="2.7" />
    <path d="M7 7.8c-2.7 0-4.95 1.72-5.65 4.14-.23.77.33 1.46 1.13 1.46h9.04c.8 0 1.36-.69 1.13-1.46C11.95 9.52 9.7 7.8 7 7.8z" />
  </svg>
)

/** `gearshape` — the Settings row icon (12px = `FontSize.smMd` scale). */
const IconGearshape = ({ size }: { size: number }): JSX.Element => (
  <svg
    width={size}
    height={size}
    viewBox="0 0 16 16"
    fill="none"
    stroke="currentColor"
    strokeWidth="1.3"
    aria-hidden="true"
  >
    <circle cx="8" cy="8" r="3.1" />
    <path
      d="M8 2.3v1.7M8 12v1.7M13.7 8H12M4 8H2.3M12.05 3.95l-1.2 1.2M5.15 10.85l-1.2 1.2M12.05 12.05l-1.2-1.2M5.15 5.15l-1.2-1.2"
      strokeLinecap="round"
    />
  </svg>
)

/** `bubble.left.and.bubble.right` — the Feedback row icon. */
const IconBubbles = ({ size }: { size: number }): JSX.Element => (
  <svg
    width={size}
    height={size}
    viewBox="0 0 16 16"
    fill="none"
    stroke="currentColor"
    strokeWidth="1.3"
    aria-hidden="true"
  >
    <rect x="1" y="2.8" width="7.4" height="5.6" rx="1.8" />
    <path d="M3.2 8.4v2l2.2-2" strokeLinejoin="round" />
    <rect x="7.6" y="7.6" width="7.4" height="5.6" rx="1.8" />
    <path d="M12.8 13.2v2l-2.2-2" strokeLinejoin="round" />
  </svg>
)

// ---------------------------------------------------------------------------
// AccountPopoverCard — identity · (plan, signed-in only) · footer · lastError
// ---------------------------------------------------------------------------

function AccountPopoverCard({
  onClose,
  style
}: {
  onClose: () => void
  /** Viewport coordinates from the avatar's rect — `position: fixed` because the tool
   *  row's horizontal scroller would clip an absolutely positioned card away. */
  style: CSSProperties
}): JSX.Element {
  const setSettingsOpen = useStore((s) => s.setSettingsOpen)
  // `AccountService.lastError` — the card's red line, `null` until an action fails.
  const [error, setError] = useState<string | null>(null)

  return (
    <div className="acct-pop" role="dialog" aria-label={t('Account')} style={style}>
      {/* `identityBlock` — avatar + `displayPrimaryText`; `displaySecondaryText` is nil
          while signed out, so the card shows a single line. */}
      <div className="acct-identity">
        <span className="acct-avatar" aria-hidden="true">
          <IconPersonFill size={14} />
        </span>
        <span className="acct-primary">{t('Signed out')}</span>
      </div>

      {/* `planBlock` (plan label · credits bar · upgrade capsule) is gated on
          `isSignedIn` and has nothing to render without an account backend. */}

      <div className="acct-div" />

      {/* `footerRow` — Settings · Feedback · Sign in (the signed-out branch). */}
      <div className="acct-footer">
        <button
          type="button"
          className="acct-row"
          onClick={() => {
            setSettingsOpen(true)
            onClose()
          }}
        >
          <IconGearshape size={12} />
          <span>{t('Settings')}</span>
        </button>
        <button type="button" className="acct-row" disabled title={NO_FEEDBACK}>
          <IconBubbles size={12} />
          <span>{t('Feedback')}</span>
        </button>
        <button
          type="button"
          className="acct-row"
          title={NO_BACKEND}
          onClick={() => setError(NO_BACKEND)}
        >
          <IconPersonCircle size={12} />
          <span>{t('Sign in')}</span>
        </button>
      </div>

      {/* `if let error = account.lastError` — the honest failure lands here. */}
      {error && <div className="acct-error">{error}</div>}
    </div>
  )
}

// ---------------------------------------------------------------------------
// UserAvatarButton — the title-bar entry point
// ---------------------------------------------------------------------------

/**
 * A 26px (`IconSize.lg`) hover-highlight box around the signed-out `bareSymbol` avatar
 * (`IconSize.sm` = 18px), help = "Sign in", toggling the `AccountPopoverCard` anchored
 * under it (the original presents it as a SwiftUI popover with `arrowEdge: .bottom`).
 *
 * The card is laid out from the button's viewport rect with `position: fixed`: the tool
 * row scrolls sideways in the narrow presets (`TimelinePaneView` gives it
 * `overflow-x: auto`), and an ancestor scroller clips an absolutely positioned card away
 * entirely — fixed positioning escapes it without touching the scroller.
 */
export function UserAvatarButton(): JSX.Element {
  const [open, setOpen] = useState(false)
  const [pos, setPos] = useState<CSSProperties | null>(null)
  const wrapRef = useRef<HTMLSpanElement | null>(null)

  const close = (): void => {
    setPos(null)
    setOpen(false)
  }
  const toggle = (): void => {
    if (open) return close()
    const r = wrapRef.current?.getBoundingClientRect()
    if (!r) return
    setPos({ top: Math.round(r.bottom + 6), right: Math.round(window.innerWidth - r.right) })
    setOpen(true)
  }

  // Popover dismissal — the ripple menu's outside-click guard, plus Escape (a SwiftUI
  // popover dismisses on both). Scrolling the tool row sideways (or resizing) would
  // strand the card at stale coordinates, so those dismiss it too.
  useEffect(() => {
    if (!open) return
    const onDown = (e: PointerEvent): void => {
      const target = e.target as HTMLElement | null
      if (!target || typeof target.closest !== 'function' || !target.closest('.acct-wrap')) {
        close()
      }
    }
    const onKey = (e: KeyboardEvent): void => {
      if (e.key === 'Escape') close()
    }
    window.addEventListener('pointerdown', onDown, true)
    window.addEventListener('keydown', onKey)
    window.addEventListener('scroll', close, true)
    window.addEventListener('resize', close)
    return () => {
      window.removeEventListener('pointerdown', onDown, true)
      window.removeEventListener('keydown', onKey)
      window.removeEventListener('scroll', close, true)
      window.removeEventListener('resize', close)
    }
  }, [open])

  return (
    <span className="acct-wrap" ref={wrapRef}>
      <button
        type="button"
        className="acct-btn"
        title={t('Sign in')}
        aria-label={t('Sign in')}
        aria-expanded={open}
        onClick={toggle}
      >
        <IconPersonCircle size={18} />
      </button>
      {open && pos && <AccountPopoverCard onClose={close} style={pos} />}
    </span>
  )
}
