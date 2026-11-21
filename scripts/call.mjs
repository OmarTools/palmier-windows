/**
 * One-shot MCP call against the running app — handy for poking the editor by hand:
 *
 *   node scripts/call.mjs get_timeline '{}'
 *   node scripts/call.mjs set_clip_properties '{"clipIds":["c1"],"opacity":0.5}'
 *
 * Exit codes: 0 = tool ok, 1 = usage error / tool error. Never calls process.exit():
 * tearing libuv down under pending stdout writes asserts on Windows
 * (`UV_HANDLE_CLOSING`, exit 0xC0000409) — the loop drains naturally instead.
 */
let sessionId = null
let seq = 0

async function post(body) {
  const headers = { 'content-type': 'application/json', accept: 'application/json, text/event-stream' }
  if (sessionId) headers['mcp-session-id'] = sessionId
  const res = await fetch('http://127.0.0.1:19789/mcp', {
    method: 'POST',
    headers,
    body: JSON.stringify(body)
  })
  const sid = res.headers.get('mcp-session-id')
  if (sid) sessionId = sid
  const text = await res.text()
  if (!res.ok) throw new Error(`HTTP ${res.status} ${text.slice(0, 400)}`)
  if (!text.trim()) return null
  // SSE detection must look at the START of the body — `includes('data:')` also matches
  // the `data:image/png;base64,…` URLs that image-bearing JSON payloads contain, which
  // silently dropped every capture_frame/inspect_timeline response.
  const head = text.trimStart()
  if (head.startsWith('data:') || head.startsWith('event:')) {
    const payload = head
      .split(/\r?\n/)
      .filter((l) => l.startsWith('data:'))
      .map((l) => l.slice(5).trim())
      .join('')
    return payload ? JSON.parse(payload) : null
  }
  return JSON.parse(text)
}

const [tool, argsArg] = process.argv.slice(2)
if (!tool) {
  console.error('usage: node scripts/call.mjs <toolName> [jsonArgs]   (or pipe the JSON on stdin)')
  process.exitCode = 1
} else {
  // PowerShell mangles double quotes in native-command arguments, so the JSON is read
  // from stdin when it isn't passed as an argument:  echo '{...}' | node scripts/call.mjs …
  let argsText = argsArg
  if (!argsText) {
    if (process.stdin.isTTY) {
      argsText = '{}'
    } else {
      argsText = await new Promise((resolve) => {
        let buf = ''
        process.stdin.on('data', (d) => { buf += d })
        process.stdin.on('end', () => resolve(buf.trim()))
      })
    }
  }
  const args = argsText ? JSON.parse(argsText) : {}

  try {
    await post({
      jsonrpc: '2.0',
      id: ++seq,
      method: 'initialize',
      params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'call', version: '1' } }
    })
    await post({ jsonrpc: '2.0', method: 'notifications/initialized', params: {} })

    const result = await post({
      jsonrpc: '2.0',
      id: ++seq,
      method: 'tools/call',
      params: { name: tool, arguments: args }
    })

    const out = result?.result?.content?.find((c) => c.type === 'text')?.text ?? JSON.stringify(result, null, 2)
    console.log(result?.result?.isError ? `✗ ${out}` : out)
    process.exitCode = result?.result?.isError ? 1 : 0
  } catch (e) {
    console.error(`✗ ${e?.message ?? e}`)
    process.exitCode = 1
  }
}
