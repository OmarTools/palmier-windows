/**
 * Small popover controls for the preview's transport row — the port of the
 * original's `settingsMenuButton` accessory menus (playback speed, canvas zoom).
 *
 * The chrome is the same `.bar-menu*` family the canvas-guides menu uses: a
 * button with a checkable list hanging above it, dismissed by click-away or
 * Escape. Keeping one component means the three menus can never drift apart.
 */
import { useEffect, useRef, useState, type ReactNode } from 'react'
import { t as tx } from './i18n'

export function BarMenu({
  label,
  title,
  down = false,
  children
}: {
  label: ReactNode
  title: string
  /** Open below the button (the preview tab strip) instead of above (the transport row). */
  down?: boolean
  children: (close: () => void) => ReactNode
}): JSX.Element {
  const [open, setOpen] = useState(false)
  const rootRef = useRef<HTMLDivElement>(null)

  useEffect(() => {
    if (!open) return
    const onDown = (e: PointerEvent): void => {
      if (rootRef.current && !rootRef.current.contains(e.target as Node)) setOpen(false)
    }
    const onKey = (e: KeyboardEvent): void => {
      if (e.key === 'Escape') {
        e.stopPropagation()
        setOpen(false)
      }
    }
    window.addEventListener('pointerdown', onDown, true)
    window.addEventListener('keydown', onKey, true)
    return () => {
      window.removeEventListener('pointerdown', onDown, true)
      window.removeEventListener('keydown', onKey, true)
    }
  }, [open])

  return (
    <div className="bar-menu-root" ref={rootRef}>
      <button
        className={`btn${open ? ' active' : ''}`}
        onClick={() => setOpen((v) => !v)}
        title={tx(title)}
        aria-haspopup="menu"
        aria-expanded={open}
      >
        {label}
      </button>
      {open && (
        <div className={`bar-menu${down ? ' down' : ''}`} role="menu" aria-label={tx(title)}>
          {children(() => setOpen(false))}
        </div>
      )}
    </div>
  )
}

export function BarMenuItem({
  label,
  selected,
  disabled = false,
  onClick
}: {
  label: ReactNode
  selected?: boolean
  disabled?: boolean
  onClick: () => void
}): JSX.Element {
  return (
    <button
      className={`bar-menu-item${selected ? ' selected' : ''}`}
      onClick={onClick}
      disabled={disabled}
      role="menuitemradio"
      aria-checked={!!selected}
    >
      <span className="bar-menu-check">{selected ? '✓' : ''}</span>
      <span>{label}</span>
    </button>
  )
}

export function BarMenuSection({ label }: { label: string }): JSX.Element {
  return <div className="bar-menu-section">{label}</div>
}

export function BarMenuSep(): JSX.Element {
  return <div className="bar-menu-sep" />
}
