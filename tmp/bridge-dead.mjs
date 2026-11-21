// Verifies the bridge's dead-endpoint behavior: stays alive, answers with a
// clear JSON-RPC error, exits 0 (throwaway probe, not part of the gate).
import { spawnSync } from 'child_process'
const input = JSON.stringify({
  jsonrpc: '2.0', id: 1, method: 'initialize',
  params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'dead-probe', version: '1' } }
}) + '\n'
const r = spawnSync(process.execPath, ['scripts/mcp-stdio.mjs'], {
  input, encoding: 'utf8', timeout: 30_000, windowsHide: true,
  env: { ...process.env, PALMIER_MCP_URL: 'http://127.0.0.1:19799/mcp' }
})
console.log('status:', r.status)
console.log('stdout:', (r.stdout || '').trim())
const msg = JSON.parse((r.stdout || '{}').split('\n')[0] || '{}')
if (r.status !== 0) { console.error('FAIL: nonzero exit'); process.exit(1) }
if (msg?.error?.code !== -32000 || !/unreachable|Start the app/i.test(msg.error.message)) {
  console.error('FAIL: expected a -32000 unreachable error'); process.exit(1)
}
console.log('PASS: unreachable endpoint answered with a clear -32000 error, exit 0')
