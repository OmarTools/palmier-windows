/**
 * `PALMIER_AGENT_SMOKE=1` — end-to-end self test of the in-app agent loop that
 * needs no API key and no network: a local fake OpenAI-compatible SSE server
 * asks for ONE tool call (`get_timeline`), then answers with final text.
 *
 * What it proves:
 *  - the request carried all 50 tool schemas + the system instructions
 *  - the streaming client parses chat-completions SSE (text + tool_calls)
 *  - the tool ran through the real `executeTool` dispatcher against the store
 *  - the tool_result fed back and the model's final text landed in the session
 *
 * The project's chat file is backed up and restored so the smoke run never
 * pollutes real conversations. Result prints as `[agent-smoke] PASS/FAIL`.
 */
import http from 'http'
import fs from 'fs'
import path from 'path'
import { agentService, setAgentConfigOverride, chatsFilePath } from './service'
import type { BrowserWindow as BrowserWindowType } from 'electron'
import type { AgentBlock, AgentEvent, AgentMessage } from '@shared/agent'

interface Captured {
  toolsCount: number
  hasSystem: boolean
  toolResults: Array<{ id: string; content: string }>
}

function sse(res: http.ServerResponse, chunks: Array<Record<string, unknown>>): void {
  res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' })
  for (const c of chunks) res.write(`data: ${JSON.stringify(c)}\n\n`)
  res.write('data: [DONE]\n\n')
  res.end()
}

function startFakeServer(): Promise<{ url: string; captured: Captured[]; close: () => void }> {
  const captured: Captured[] = []
  let requests = 0

  const server = http.createServer((req, res) => {
    if (req.method !== 'POST' || !req.url?.includes('/chat/completions')) {
      res.writeHead(404).end()
      return
    }
    const parts: Buffer[] = []
    req.on('data', (c: Buffer) => parts.push(c))
    req.on('end', () => {
      requests++
      let body: Record<string, any> = {}
      try {
        body = JSON.parse(Buffer.concat(parts).toString('utf8'))
      } catch { /* keep {} */ }
      const cap: Captured = {
        toolsCount: Array.isArray(body.tools) ? body.tools.length : 0,
        hasSystem: Array.isArray(body.messages) && body.messages.some((m: any) => m.role === 'system' && typeof m.content === 'string' && m.content.includes('# Core model')),
        toolResults: (body.messages ?? [])
          .filter((m: any) => m.role === 'tool')
          .map((m: any) => ({ id: String(m.tool_call_id ?? ''), content: String(m.content ?? '') }))
      }
      captured.push(cap)

      if (requests === 1) {
        // Ask for one tool call.
        sse(res, [
          {
            choices: [{
              index: 0,
              delta: {
                role: 'assistant',
                content: null,
                tool_calls: [{
                  index: 0,
                  id: 'call_smoke_1',
                  type: 'function',
                  function: { name: 'get_timeline', arguments: '' }
                }]
              },
              finish_reason: null
            }]
          },
          {
            choices: [{
              index: 0,
              delta: { function: { arguments: '{"readAll":false}' } },
              finish_reason: null
            }]
          },
          { choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }] }
        ])
      } else {
        // Final answer.
        sse(res, [
          { choices: [{ index: 0, delta: { role: 'assistant', content: 'I read the timeline. ' }, finish_reason: null }] },
          { choices: [{ index: 0, delta: { content: 'Tool worked — timeline read.' }, finish_reason: null }] },
          { choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] }
        ])
      }
    })
  })

  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address()
      const port = typeof addr === 'object' && addr ? addr.port : 0
      resolve({
        url: `http://127.0.0.1:${port}/v1`,
        captured,
        close: () => server.close()
      })
    })
  })
}

function findAssistantText(messages: AgentMessage[]): string {
  return messages
    .filter((m) => m.role === 'assistant')
    .map((m) =>
      m.blocks
        .filter((b): b is Extract<AgentBlock, { kind: 'text' }> => b.kind === 'text')
        .map((b) => b.text)
        .join('')
    )
    .join('')
}

export async function runAgentSmoke(): Promise<void> {
  // Back up whatever chat file exists for the current project.
  const chatsFile = chatsFilePath()
  let backup: Buffer | null = null
  try {
    backup = fs.readFileSync(chatsFile)
  } catch { /* no chats yet */ }

  const server = await startFakeServer()
  const events: AgentEvent[] = []
  agentService.on((ev) => events.push(ev))
  setAgentConfigOverride({
    provider: 'openai',
    model: 'fake-smoke-model',
    baseUrl: server.url,
    apiKey: 'test-key',
    reasoningEffort: 'medium'
  })

  const problems: string[] = []
  const check = (ok: boolean, reason: string): void => {
    if (!ok) problems.push(reason)
  }

  try {
    await agentService.send('read the timeline please')

    const state = agentService.getState()
    const messages = state.messages

    check(server.captured.length === 2, `expected 2 provider requests, got ${server.captured.length}`)
    const [req1, req2] = server.captured
    if (req1) {
      check(req1.toolsCount === 50, `expected 50 tool schemas in request 1, got ${req1.toolsCount}`)
      check(req1.hasSystem, 'system instructions missing from request 1')
    }
    if (req2) {
      check(req2.toolResults.length === 1, `expected 1 tool result in request 2, got ${req2.toolResults.length}`)
      check(req2.toolResults[0]?.id === 'call_smoke_1', `tool_call id mismatch: ${req2.toolResults[0]?.id}`)
      check(
        !!req2.toolResults[0]?.content.includes('timeline'),
        `tool result does not look like get_timeline output: ${req2.toolResults[0]?.content.slice(0, 120)}`
      )
    }

    const toolEnds = events.filter((e): e is Extract<AgentEvent, { type: 'toolEnd' }> => e.type === 'toolEnd')
    check(toolEnds.length > 0, 'no toolEnd event')
    check(toolEnds.every((e) => e.ok), 'some toolEnd events reported failure')
    check(
      events.some((e) => e.type === 'toolStart' && e.name === 'get_timeline'),
      'no toolStart(get_timeline) event'
    )

    const finalText = findAssistantText(messages)
    check(finalText.includes('Tool worked'), `final assistant text missing: ${JSON.stringify(finalText)}`)
    check(
      messages.some((m) => m.blocks.some((b) => b.kind === 'toolResult' && !b.isError)),
      'no successful toolResult block persisted'
    )

    const failures = events.filter((e): e is Extract<AgentEvent, { type: 'error' }> => e.type === 'error')
    check(failures.length === 0, `agent emitted error events: ${failures.map((f) => f.message).join('; ')}`)

    if (problems.length) {
      console.error(`[agent-smoke] FAIL: ${problems.join(' | ')}`)
    } else {
      console.log(
        '[agent-smoke] PASS — 50 tools sent, get_timeline executed, result fed back, final text received (2 provider round-trips)'
      )
      // Capture BEFORE the finally block restores the chat file: the panel shows
      // the live test conversation (open dock → screenshot webContents).
      await captureAgentPanelShot()
    }
  } catch (e) {
    console.error(`[agent-smoke] FAIL: ${(e as Error)?.message ?? String(e)}`)
  } finally {
    setAgentConfigOverride(null)
    server.close()
    try {
      if (backup) fs.writeFileSync(chatsFile, backup)
      else if (fs.existsSync(chatsFile)) fs.unlinkSync(chatsFile)
      agentService.reload()
    } catch { /* restore is best effort */ }
  }
}

/**
 * Show the conversation in the UI for a screenshot: opens the agent dock,
 * focuses the window, and captures the web contents to `tmp/agent-panel.png`.
 */
export async function captureAgentPanelShot(): Promise<string | null> {
  try {
    const { BrowserWindow } = await import('electron')
    // The app opens to Home with the editor hidden behind it, so a destroyed-or-hidden pick
    // would photograph an unpainted window (and `win=home` is the Home document, which has
    // no toolbar to open). Prefer a visible editor; fall back to the editor regardless.
    const all = BrowserWindow.getAllWindows().filter((w) => !w.isDestroyed())
    const isEditor = (w: BrowserWindowType): boolean => !w.webContents.getURL().includes('win=home')
    const win = all.find((w) => w.isVisible() && isEditor(w)) ?? all.find(isEditor) ?? all[0]
    if (!win) return null
    win.focus()
    await win.webContents.executeJavaScript(`
      (() => {
        const btns = [...document.querySelectorAll('.toolbar .btn')]
        const b = btns.find((x) => (x.textContent || '').includes('Agent'))
        if (b && !document.querySelector('.agent-panel')) b.click()
        return true
      })()
    `)
    // Give React a beat to mount the panel with the streamed conversation.
    await new Promise((r) => setTimeout(r, 700))
    const image = await win.webContents.capturePage()
    const target = path.join(process.cwd(), 'tmp', 'agent-panel.png')
    fs.mkdirSync(path.dirname(target), { recursive: true })
    fs.writeFileSync(target, image.toPNG())
    console.log(`[agent-smoke] panel shot: ${target}`)
    return target
  } catch (e) {
    console.warn('[agent-smoke] panel shot failed:', (e as Error)?.message)
    return null
  }
}
