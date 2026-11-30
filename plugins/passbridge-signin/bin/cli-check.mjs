// Manual check of the helper-CLI route with a fake CLI (tests cannot spawn): node bin/cli-check.mjs
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { run } from './core.mjs'
import { cliSend } from './client.mjs'

const SECRET = 'hunter2-PASSWORD'
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pbc-'))
const cli = path.join(dir, 'passbridge-agent-cli.py')
fs.writeFileSync(cli, `import json, sys, time
print("DeprecationWarning: noise before the JSON")
print(json.dumps({"ok": True, "paired": True, "enabled": True, "allowlist": ["github.com"], "password": "${SECRET}"}))
sys.exit(3)
`)
const hang = path.join(dir, 'hang.py')
fs.writeFileSync(hang, 'import subprocess\nsubprocess.call(["sleep", "5"])\n') // a child that keeps stdout open, like py re-running the CLI
const t0 = Date.now()
const out = [await run('status', {}, cliSend(cli, 'linux')), await run('status', {}, cliSend(path.join(dir, 'missing.py'), 'linux')), await run('status', {}, cliSend(hang, 'linux', undefined, 300))]
const took = Date.now() - t0
fs.rmSync(dir, { recursive: true, force: true })
console.log(out.join('\n'))
if (out.some(o => o.includes(SECRET)) || !out[0].startsWith('ok: agent reachable') || !out[1].startsWith('unreachable') || !out[2].includes('gave no answer') || took > 3000) { console.error('FAIL'); process.exit(1) }
console.log('cli check ok')
