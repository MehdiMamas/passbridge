// Manual check over a REAL Unix socket (tests cannot import node:net): node bin/socket-check.mjs
import fs from 'node:fs'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { runOnSocket } from './client.mjs'

const SECRET = 'hunter2-PASSWORD'
const sock = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'pbs-')), 'agent.sock')
const srv = net.createServer(c => c.on('data', d => {
  const r = JSON.parse(d.toString().split('\n')[0])
  c.write(`${JSON.stringify({ id: r.id, ok: true, domain: 'github.com', username: 'octocat', password: SECRET })}\n`)
}))
await new Promise(r => srv.listen(sock, r))
const out = [await runOnSocket('sign_in', { site: 'github.com', tabId: 1 }, sock), await runOnSocket('status', {}, '/nonexistent/agent.sock')]
srv.close()
console.log(out.join('\n'))
if (out.some(o => o.includes(SECRET)) || !out[0].startsWith('ok:') || !out[1].startsWith('unreachable')) { console.error('FAIL'); process.exit(1) }
console.log('socket check ok')
