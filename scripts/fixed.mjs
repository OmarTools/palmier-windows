let sessionId=null; let seq=0;
async function post(body){
  const headers={'content-type':'application/json','accept':'application/json, text/event-stream'};
  if(sessionId) headers['mcp-session-id']=sessionId;
  const res=await fetch('http://127.0.0.1:19789/mcp',{method:'POST',headers,body:JSON.stringify(body)});
  const sid=res.headers.get('mcp-session-id'); if(sid) sessionId=sid;
  const text=await res.text();
  if(!res.ok) throw new Error(`HTTP ${res.status} ${text.slice(0,800)}`);
  if(!text.trim()) return null;
  const ctype=(res.headers.get('content-type')||'').toLowerCase();
  // Try direct JSON first (server returns application/json)
  try { return JSON.parse(text); } catch {}
  if(text.includes('data:')){
    const payload=text.split(/\r?\n/).filter(l=>l.startsWith('data:')).map(l=>l.slice(5).trim()).join('');
    return payload?JSON.parse(payload):null;
  }
  return JSON.parse(text);
}
const [tool,argsArg]=process.argv.slice(2);
if(!tool){console.error('usage: node fixed.mjs <tool> [json]');process.exit(1);}
import fs from 'fs';
let argsText=argsArg;
if(!argsText){
  if(process.stdin.isTTY){argsText='{}';}
  else{argsText=await new Promise(resolve=>{let b='';process.stdin.on('data',d=>b+=d);process.stdin.on('end',()=>resolve(b.trim()||'{}'));});}
}
const args=argsText?JSON.parse(argsText):{};
await post({jsonrpc:'2.0',id:++seq,method:'initialize',params:{protocolVersion:'2025-06-18',capabilities:{},clientInfo:{name:'fixed',version:'1'}}});
await post({jsonrpc:'2.0',method:'notifications/initialized',params:{}});
const result=await post({jsonrpc:'2.0',id:++seq,method:'tools/call',params:{name:tool,arguments:args}});
const out=result?.result?.content?.find(c=>c.type==='text')?.text ?? JSON.stringify(result,null,2);
if(result?.result?.isError){console.error(`ERR ${out}`);process.exitCode=1;}
else console.log(out);
