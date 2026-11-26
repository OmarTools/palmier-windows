import fs from 'node:fs'
const swift = fs.readFileSync('C:/Users/aottw/Downloads/palmier-pro-main/palmier-pro-main/Sources/PalmierPro/Agent/Tools/ToolDefinitions.swift', 'utf8')
const port = JSON.parse(fs.readFileSync('tmp/tools-port.json', 'utf8'))
const lines = swift.split(/\r?\n/)
const enumMap = {}
for (const line of lines) { const m = line.match(/^\s*case\s+(\w+)\s*=\s*"([a-z_]+)"/); if (m) enumMap[m[1]] = m[2] }

// block starts at every line that is exactly "        AgentTool("
const starts = []
for (let i = 0; i < lines.length; i++) if (/^\s{8}AgentTool\($/.test(lines[i])) starts.push(i)
function stripStrings(s) { let out = '', inStr = false, esc = false; for (const ch of s) { if (inStr) { if (esc) esc = false; else if (ch === '\\') esc = true; else if (ch === '"') inStr = false; continue } if (ch === '"') { inStr = true; continue } out += ch } return out }

const orig = {}
for (let bi = 0; bi < starts.length; bi++) {
  const a = starts[bi], b = bi + 1 < starts.length ? starts[bi + 1] : lines.length
  const block = lines.slice(a, b)
  const nm = block.join('\n').match(/name:\s*\.(\w+),/)
  if (!nm) continue
  const tool = enumMap[nm[1]]
  if (!tool) continue
  const joined = block.join('\n')
  let keys = [], required = []
  const pm = joined.match(/properties:\s*\[/)
  if (pm) {
    const startLine = joined.slice(0, pm.index).split('\n').length - 1
    let depth = 0, inProps = false
    for (let k = startLine; k < block.length; k++) {
      const code = stripStrings(block[k])
      if (!inProps && /properties:\s*\[/.test(code)) { inProps = true; depth = 1; continue }
      if (!inProps) continue
      if (depth === 1) { const km = block[k].match(/^\s{20}"([A-Za-z0-9_]+)"\s*:/); if (km) keys.push(km[1]) }
      for (const ch of code) { if (ch === '[') depth++; else if (ch === ']') depth-- }
      if (depth <= 0) break
    }
    const rm = joined.match(/\n\s{16}required:\s*\[([^\]]*)\]/)
    if (rm) required = [...rm[1].matchAll(/"([^"]+)"/g)].map(m => m[1])
  }
  orig[tool] = { keys: [...new Set(keys)].sort(), required: required.sort() }
}

const report = []
for (const t of port) {
  const o = orig[t.name]
  if (!o) { report.push({ tool: t.name, error: 'missing in original' }); continue }
  const pk = Object.keys(t.inputSchema?.properties || {}).sort()
  const missing = o.keys.filter(k => !pk.includes(k))
  const extra = pk.filter(k => !o.keys.includes(k))
  const portReq = [...(t.inputSchema?.required || [])].sort()
  if (missing.length || extra.length || JSON.stringify(o.required) !== JSON.stringify(portReq))
    report.push({ tool: t.name, missing, extra, origRequired: o.required, portRequired: portReq })
}
console.log('parsed original tools:', Object.keys(orig).length, '| port tools:', port.length)
console.log(JSON.stringify(report, null, 2))
fs.writeFileSync('tmp/schema-diff.json', JSON.stringify({ orig, report }, null, 2))
