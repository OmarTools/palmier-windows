import { createRoot } from 'react-dom/client'
import { App } from './App'
import { HelpWindow } from './HelpWindow'
import { HomeWindow } from './HomeWindow'
import { useStore } from './store'
import { loadCatalog } from './i18n'
import './styles.css'

const el = document.getElementById('root')
if (el) {
  // The Help and Home windows load the same bundle, and `?win=help` / `?win=home` pick them
  // instead of the editor — which must not start its store or its MCP listeners in a second
  // document (Home is the window the app opens to; the editor is created behind it).
  const params = new URLSearchParams(window.location.search)
  // The catalog has to be in before the first paint: `i18n.t()` reads it once,
  // synchronously, and nothing re-renders on a language change (that is what the
  // Settings ▸ General restart is for). English resolves with no fetch at all.
  void loadCatalog().then(() => {
    const win = params.get('win')
    if (win === 'help') {
      createRoot(el).render(<HelpWindow initialTab={params.get('tab') === 'mcp' ? 'mcp' : 'shortcuts'} />)
    } else if (win === 'home') {
      createRoot(el).render(<HomeWindow />)
    } else {
      createRoot(el).render(<App />)
      void useStore.getState().init()
    }
  })
}
