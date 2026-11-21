/**
 * `HelpView.swift` + `ShortcutsPane.swift` + `MCPInstructionsPane.swift` — the content of
 * the Help window. Main owns the window itself (`showHelp`), and `main.tsx` mounts this
 * instead of the editor when the URL carries `?win=help`, so the document store and the MCP
 * listeners never start here. Everything this window shares with the editor goes through
 * main: the pane swap arrives on `help:show` (the controller's `rootView` swap, which also
 * resets the pane and its scroll), and a key seen here leaves again as the menu chord whose
 * hint it is (`helpKey`), because only the editor's store can act on it.
 *
 * Deviations from the Swift:
 * - The shortcuts table keeps every row the original lists and greys the eleven this build
 *   does not bind (range selection, ripple trim/insert, wheel gestures, the preview canvas
 *   zoom) rather than pretending they work; a legend says so, and `Cmd`/`Opt` read
 *   `Ctrl`/`Alt`.
 * - A `This build` group carries the keys only this port has, with a note for the original
 *   keys its own table never listed (T, M, Tab — all bound here too).
 * - `Install in Claude Desktop` ships disabled: the original opens a bundled
 *   `palmier-pro.mcpb`, which exists only inside the macOS app.
 * - Windows window chrome stands in for the original's titleless, translucent titlebar.
 */
import { useEffect, useState } from 'react'
import type { HelpTab } from '@shared/api'
import { chordFromEvent } from '@shared/api'
import { t as tx } from './i18n'

/** `MCPService.port` — main hands it over so the pane cannot drift from the server. */
const mcpPort = new URLSearchParams(window.location.search).get('mcpPort') ?? '19789'
const ENDPOINT = 'http://127.0.0.1:' + mcpPort + '/mcp'
const CLAUDE_CODE_CMD = 'claude mcp add --transport http palmier-pro ' + ENDPOINT
const CODEX_CMD = 'codex mcp add palmier-pro --url ' + ENDPOINT
const CURSOR_JSON =
  '{\n  "mcpServers": {\n    "palmier-pro": {\n      "type": "http",\n      "url": "' +
  ENDPOINT +
  '"\n    }\n  }\n}'

/**
 * `MCPInstructionsPane.cursorDeepLink` — base64 of the one-server config, escaped the way a
 * query value must be (Swift percent-encodes after base64; `encodeURIComponent` covers the
 * same characters).
 */
function cursorDeepLink(): string {
  const config = JSON.stringify({ type: 'http', url: ENDPOINT })
  return (
    'cursor://anysphere.cursor-deeplink/mcp/install?name=palmier-pro&config=' +
    encodeURIComponent(btoa(config))
  )
}

// ---------------------------------------------------------------------------
// Shortcuts pane
// ---------------------------------------------------------------------------

interface HelpRow {
  key: string
  label: string
  /** The row is the original's, but this build does not bind it. */
  off?: boolean
}

interface HelpGroup {
  title: string
  rows: HelpRow[]
}

/** `ShortcutsPane.allShortcuts`, in the original's order, with Windows key spellings. */
const GROUPS: HelpGroup[] = [
  {
    title: 'Playback',
    rows: [
      { key: 'Space', label: 'Play / Pause' },
      { key: '←', label: 'Step Backward' },
      { key: '→', label: 'Step Forward' },
      { key: 'Shift + ←', label: 'Skip Backward' },
      { key: 'Shift + →', label: 'Skip Forward' }
    ]
  },
  {
    title: 'Tools',
    rows: [
      { key: 'V', label: 'Selection Tool' },
      { key: 'C', label: 'Razor Tool' }
    ]
  },
  {
    title: 'Editing',
    rows: [
      { key: 'A', label: 'Select Forward on Track' },
      { key: 'Shift + A', label: 'Select Forward on All Tracks' },
      { key: 'Ctrl + K', label: 'Split at Playhead' },
      { key: '[ or Q', label: 'Trim Start to Playhead' },
      { key: '] or W', label: 'Trim End to Playhead' },
      { key: 'Backspace', label: 'Delete' },
      { key: 'Shift + Backspace', label: 'Ripple Delete' },
      { key: 'Shift + Drag Edge', label: 'Ripple Trim', off: true },
      { key: 'Ctrl + Drag Media', label: 'Ripple Insert', off: true },
      { key: 'Alt + Drag', label: 'Duplicate Clip', off: true }
    ]
  },
  {
    title: 'Timeline',
    rows: [
      { key: 'Shift + Drag Ruler', label: 'Select Range', off: true },
      { key: 'Drag Range Edge', label: 'Adjust Range', off: true },
      { key: 'I', label: 'Mark Range Start', off: true },
      { key: 'O', label: 'Mark Range End', off: true },
      { key: 'Alt + Scroll', label: 'Zoom to Cursor' },
      { key: 'Pinch', label: 'Zoom to Cursor' },
      // ⌘+scroll's horizontal pan would print as Ctrl+scroll, but that chord is how Windows
      // reports a trackpad pinch (Chromium's `wheel` with `ctrlKey`), so it zooms instead —
      // see README *Timeline wheel gestures*. Two-finger horizontal scroll still pans.
      { key: 'Ctrl + Scroll', label: 'Scroll Horizontally', off: true }
    ]
  },
  {
    title: 'File',
    rows: [
      { key: 'Ctrl + N', label: 'New' },
      { key: 'Ctrl + Shift + N', label: 'New Folder' },
      { key: 'Ctrl + O', label: 'Open' },
      { key: 'Ctrl + S', label: 'Save' },
      { key: 'Ctrl + Shift + S', label: 'Save As' },
      { key: 'Ctrl + I', label: 'Import Media' },
      { key: 'Ctrl + E', label: 'Export' }
    ]
  },
  {
    title: 'Edit',
    rows: [
      { key: 'Ctrl + Z', label: 'Undo' },
      { key: 'Ctrl + Shift + Z', label: 'Redo' },
      { key: 'Ctrl + X', label: 'Cut' },
      { key: 'Ctrl + C', label: 'Copy' },
      { key: 'Ctrl + V', label: 'Paste' },
      { key: 'Ctrl + A', label: 'Select All' }
    ]
  },
  {
    title: 'View',
    rows: [
      { key: 'Ctrl + F', label: 'Full Screen' },
      { key: '`', label: 'Maximize Focused Panel' },
      { key: 'Ctrl + Scroll', label: 'Zoom Preview to Cursor', off: true },
      { key: 'Esc', label: 'Deselect & Reset Tool' }
    ]
  },
  {
    title: 'This build',
    rows: [
      { key: 'S', label: 'Split at Playhead' },
      { key: 'Ctrl + Y', label: 'Redo' },
      { key: 'Ctrl + Shift + /', label: 'Keyboard Shortcuts' }
    ]
  }
]

/** `ShortcutsPane.leftColumn` — the original splits after the first four groups. */
const LEFT = GROUPS.slice(0, 4)
const RIGHT = GROUPS.slice(4)

function ShortcutGroup({ group }: { group: HelpGroup }): JSX.Element {
  return (
    <section className="help-sgroup">
      <div className="help-shortcut-title">{tx(group.title)}</div>
      <div className="help-rows">
        {group.rows.map((row) => (
          <div
            className={`help-row${row.off ? ' off' : ''}`}
            key={row.key + row.label}
            title={row.off ? tx('In the original, not in this build') : undefined}
          >
            <span className="help-key">{row.key}</span>
            <span className="help-label">{tx(row.label)}</span>
          </div>
        ))}
      </div>
    </section>
  )
}

function ShortcutsPane(): JSX.Element {
  return (
    <div className="help-body">
      <p className="help-legend">{tx('Grey rows are in the macOS original but not in this build yet.')}</p>
      <div className="help-cols">
        <div className="help-col">
          {LEFT.map((g) => (
            <ShortcutGroup group={g} key={g.title} />
          ))}
        </div>
        <div className="help-col">
          {RIGHT.map((g) => (
            <ShortcutGroup group={g} key={g.title} />
          ))}
        </div>
      </div>
      <p className="help-note help-footnote">
        {tx("The original's own table never lists these, but both builds bind them: T slips a clip, M drops a marker, Tab cycles timeline tabs.")}
      </p>
    </div>
  )
}

// ---------------------------------------------------------------------------
// MCP pane
// ---------------------------------------------------------------------------

function CodeBlock({ text, big, preClass }: { text: string; big?: boolean; preClass?: string }): JSX.Element {
  const [copied, setCopied] = useState(false)
  useEffect(() => {
    if (!copied) return
    const t = setTimeout(() => setCopied(false), 1400) // `CopyButton.feedbackDuration`
    return () => clearTimeout(t)
  }, [copied])
  return (
    <div className={`help-code${big ? ' big' : ''}`}>
      <pre className={preClass}>{text}</pre>
      <button
        className="help-copy"
        title={copied ? tx('Copied') : tx('Copy')}
        aria-label={copied ? tx('Copied') : tx('Copy')}
        onClick={() => {
          void navigator.clipboard
            .writeText(text)
            .then(() => setCopied(true))
            .catch(() => undefined)
        }}
      >
        {copied ? '✓' : '⧉'}
      </button>
    </div>
  )
}

/** `ExternalAgentLogo` — no agent PNGs ship with this port, so the generic app tile shows. */
function AgentTile(): JSX.Element {
  return (
    <span className="help-agent-logo" aria-hidden="true">
      <svg width="15" height="15" viewBox="0 0 15 15" fill="none" stroke="currentColor" strokeWidth="1.2">
        <rect x="1.8" y="1.8" width="11.4" height="11.4" rx="3.2" />
        <path d="M5 7.5h5M7.5 5v5" strokeLinecap="round" />
      </svg>
    </span>
  )
}

interface AgentSectionProps {
  name: string
  description: string
  note?: string
  /** The note is an error (the original raises an alert instead). */
  error?: boolean
  action?: { label: string; onClick?: () => void; disabled?: boolean; title?: string }
  children?: JSX.Element | null
}

function AgentSection({ name, description, note, error, action, children }: AgentSectionProps): JSX.Element {
  return (
    <div className="help-agent">
      <div className="help-agent-id">
        <AgentTile />
        <div className="help-agent-text">
          <div className="help-agent-name">{name}</div>
          <div className="help-agent-desc">{description}</div>
          {note ? <div className={`help-note${error ? ' err' : ''}`}>{note}</div> : null}
        </div>
      </div>
      {action ? (
        <button
          className="help-link"
          disabled={action.disabled}
          title={action.title}
          onClick={action.onClick}
        >
          {action.label}
          <span className="help-link-arrow" aria-hidden="true">
            ↗
          </span>
        </button>
      ) : null}
      {children}
    </div>
  )
}

function McpPane(): JSX.Element {
  const [manualOpen, setManualOpen] = useState(false)
  const [cursorErr, setCursorErr] = useState<string | null>(null)

  const openCursor = (): void => {
    setCursorErr(null)
    void window.palmier.openExternal(cursorDeepLink()).then((err) => {
      if (err) setCursorErr(err)
    })
  }

  return (
    <div className="help-body">
      <p className="help-intro">{tx('Connect an external agent to inspect and edit the open Palmier Pro project.')}</p>

      <section className="help-group">
        <div className="help-group-title">{tx('Server URL')}</div>
        <CodeBlock text={ENDPOINT} big preClass="help-endpoint" />
      </section>

      <section className="help-group">
        <div className="help-group-title">{tx('Connect an agent')}</div>

        <AgentSection
          name="Claude Desktop"
          description={tx('Install the bundled Palmier Pro connector.')}
          note={tx('Not bundled in this build: palmier-pro.mcpb ships inside the macOS app, so this button has nothing to open.')}
          action={{ label: tx('Install in Claude Desktop'), disabled: true, title: tx('The .mcpb connector ships only with the macOS build.') }}
        />

        <div className="help-sep" />
        <AgentSection name="Claude Code" description={tx('Run this command once in Terminal.')}>
          <CodeBlock text={CLAUDE_CODE_CMD} />
        </AgentSection>

        <div className="help-sep" />
        <AgentSection name="Codex" description={tx('Run this command once in Terminal.')}>
          <CodeBlock text={CODEX_CMD} />
        </AgentSection>

        <div className="help-sep" />
        <AgentSection
          name="Cursor"
          description={tx('Install the Palmier Pro MCP server in Cursor.')}
          note={cursorErr ?? undefined}
          error={cursorErr !== null}
          action={{ label: tx('Install in Cursor'), onClick: openCursor }}
        >
          <div className="help-manual-wrap">
            <button
              className={`help-disclosure${manualOpen ? ' open' : ''}`}
              aria-expanded={manualOpen}
              onClick={() => setManualOpen((v) => !v)}
            >
              <span className="help-chev" aria-hidden="true">
                ▸
              </span>
              {tx('Manual setup')}
            </button>
            {manualOpen ? (
              <div className="help-manual">
                <p className="help-manual-intro">{tx('Add this configuration to ~/.cursor/mcp.json.')}</p>
                <CodeBlock text={CURSOR_JSON} />
              </div>
            ) : null}
          </div>
        </AgentSection>
      </section>
    </div>
  )
}

// ---------------------------------------------------------------------------
// Window
// ---------------------------------------------------------------------------

const TITLES: Record<HelpTab, string> = { shortcuts: 'Shortcuts', mcp: 'MCP' }

function SidebarIcon({ kind }: { kind: HelpTab }): JSX.Element {
  if (kind === 'shortcuts') {
    // SF Symbol `keyboard`
    return (
      <svg className="help-tab-icon" width="15" height="15" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.25" aria-hidden="true">
        <rect x="1.2" y="3.6" width="13.6" height="8.8" rx="2" />
        <path d="M4 6.6h.01M6.6 6.6h.01M9.2 6.6h.01M11.8 6.6h.01M4.4 9.4h7.2" strokeLinecap="round" />
      </svg>
    )
  }
  // SF Symbol `network` — a globe with its meridian
  return (
    <svg className="help-tab-icon" width="15" height="15" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.25" aria-hidden="true">
      <circle cx="8" cy="8" r="6.2" />
      <path d="M8 1.8c-2.4 2-3.7 3.9-3.7 6.2S5.6 12.2 8 14.2M8 1.8c2.4 2 3.7 3.9 3.7 6.2S10.4 12.2 8 14.2M2 8h12" />
    </svg>
  )
}

export function HelpWindow({ initialTab }: { initialTab: HelpTab }): JSX.Element {
  const [tab, setTab] = useState<HelpTab>(initialTab)
  const [showTick, setShowTick] = useState(0)

  // `HelpWindowController.show(tab:)` swaps in a brand-new root view, so raising the window
  // resets the pane (and its scroll) to whatever the menu asked for.
  useEffect(
    () =>
      window.palmier.onHelpShow((t) => {
        setTab(t)
        setShowTick((n) => n + 1)
      }),
    []
  )

  // No store here: every chord goes to main, which runs the menu item whose printed hint
  // it is (and answers null when nothing claims it). Letters the menu does not name —
  // Space, arrows, V/C — stay with this window, exactly as they would in the original when
  // the Help window is key.
  useEffect(() => {
    const onKey = (e: KeyboardEvent): void => {
      const chord = chordFromEvent(e)
      if (!chord) return
      if (chord === 'ctrl+shift+/') {
        e.preventDefault()
        void window.palmier.openHelp(tab)
        return
      }
      if (e.ctrlKey || e.altKey || e.key.length <= 1) e.preventDefault()
      void window.palmier.helpKey(chord)
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [tab])

  return (
    <div className="help">
      <nav className="help-sidebar">
        {(['shortcuts', 'mcp'] as HelpTab[]).map((t) => (
          <button
            key={t}
            className={`help-tab${tab === t ? ' active' : ''}`}
            aria-current={tab === t ? 'page' : undefined}
            onClick={() => setTab(t)}
          >
            <SidebarIcon kind={t} />
            {tx(TITLES[t])}
          </button>
        ))}
        <span className="help-spacer" />
      </nav>
      <main className="help-detail">
        {/* keyed on every raise: the original's `.id(UUID())` rebuilds the pane outright */}
        <div className="help-detail-inner" key={showTick}>
          <header className="help-head">
            <h1 className="help-title">{tx(TITLES[tab])}</h1>
          </header>
          <div className="help-scroll">{tab === 'shortcuts' ? <ShortcutsPane /> : <McpPane />}</div>
        </div>
      </main>
    </div>
  )
}
