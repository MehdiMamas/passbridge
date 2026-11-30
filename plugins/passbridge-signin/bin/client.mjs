// PassBridge agent client: newline-delimited JSON over a Unix socket (docs/agent-protocol.md in passbridge).
import net from 'node:net'
import os from 'node:os'
import fs from 'node:fs'
import { spawn } from 'node:child_process'
import { pathToFileURL } from 'node:url'
import { ATTEMPT_OPS, attemptLine, cliArgvFor, helperCliPath, isWsl, run, socketPathFor, usesCli } from './core.mjs'

export const REPLY_WAIT_MS = 100000 // Touch ID can take up to 90 s

export const socketPath = (env = process.env, home = os.homedir(), platform = process.platform) => socketPathFor(env, platform, home)

// One request, one JSON line back. Rejects with code 'no_host' or 'no_reply'.
export function request(sock, obj, waitMs = REPLY_WAIT_MS) {
  return new Promise((resolve, reject) => {
    const fail = code => reject(Object.assign(new Error(code), { code }))
    let buf = ''
    let done = false
    const c = net.connect(sock)
    const finish = fn => {
      if (done) return
      done = true
      clearTimeout(timer)
      c.destroy()
      fn()
    }
    const timer = setTimeout(() => finish(() => fail('no_reply')), waitMs)
    c.on('connect', () => c.write(`${JSON.stringify(obj)}\n`))
    c.on('data', d => {
      buf += d.toString('utf8')
      const i = buf.indexOf('\n')
      if (i < 0) return
      try {
        const r = JSON.parse(buf.slice(0, i))
        finish(() => resolve(r))
      } catch {
        finish(() => fail('no_reply'))
      }
    })
    c.on('error', () => finish(() => fail('no_host')))
    c.on('close', () => finish(() => fail('no_reply')))
  })
}

export const runOnSocket = (op, args, sock = socketPath()) => run(op, args, r => request(sock, r))

const MAX_OUT = 1 << 20

// Default runner: spawn without a shell, kill after waitMs. -> { stdout, code } | rejects 'no_reply' (timeout) or 'no_host' (cannot start).
export const spawnRunner = (cmd, args, waitMs = REPLY_WAIT_MS) => new Promise((resolve, reject) => {
  const chunks = []
  let size = 0
  let done = false
  let child
  const finish = fn => {
    if (done) return
    done = true
    clearTimeout(timer)
    fn()
  }
  const timer = setTimeout(() => finish(() => { child?.kill('SIGKILL'); child?.stdout?.destroy(); reject(Object.assign(new Error('no_reply'), { code: 'no_reply' })) }), waitMs)
  try {
    child = spawn(cmd, args, { shell: false, windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] })
  } catch (e) {
    return finish(() => reject(e))
  }
  child.stdout.on('data', d => { if (size < MAX_OUT) { chunks.push(d); size += d.length } })
  child.on('error', e => finish(() => reject(e)))
  child.on('close', code => finish(() => resolve({ stdout: Buffer.concat(chunks).toString('utf8'), code })))
})

// The last line of the output that parses as a JSON object, or null.
export function lastJson(text) {
  const lines = String(text ?? '').split(/\r?\n/)
  for (let i = lines.length - 1; i >= 0; i--) {
    const l = lines[i].trim()
    if (!l.startsWith('{')) continue
    try {
      const r = JSON.parse(l)
      if (r && typeof r === 'object') return r
    } catch {
      // not JSON: look further up
    }
  }

  return null
}

// send() for run(): the helper's CLI. win32 tries `py -3`, then `python`; WSL uses python3 (the CLI re-runs itself through Windows Python).
export const cliSend = (cliPath, platform, runner = spawnRunner, waitMs = REPLY_WAIT_MS) => async req => {
  const argv = cliArgvFor(req.op, req)
  const launchers = platform === 'win32' ? [['py', '-3'], ['python']] : [['python3']]
  for (const [cmd, ...pre] of launchers) {
    let out
    try {
      out = await runner(cmd, [...pre, cliPath, ...argv], waitMs)
    } catch (err) {
      if (err?.code === 'no_reply') throw err
      continue // cannot start: try the next launcher
    }
    const r = lastJson(out?.stdout)
    if (r) return r
    throw Object.assign(new Error('no_host'), { code: 'no_host' })
  }
  throw Object.assign(new Error('no_host'), { code: 'no_host' })
}

// Socket on macOS and anywhere without the helper's CLI; the CLI on win32 and WSL when the helper is installed.
export async function pickSend(env = process.env, platform = process.platform, home = os.homedir()) {
  const wsl = platform === 'linux' && (await isWsl(p => fs.readFileSync(p, 'utf8')))
  if (usesCli(platform, wsl)) {
    const cli = await helperCliPath({ env, platform, wsl, exists: p => fs.existsSync(p), list: p => fs.readdirSync(p).map(name => ({ name })) })
    if (cli) return cliSend(cli, platform)
  }
  const sock = socketPath(env, home, platform)

  return r => request(sock, r)
}

// The attempts file user-step.mjs (session-manager) reads: <home>/.claude/chrome-local-browser/passbridge-attempts.jsonl, last 200 lines (#1958).
export function recordAttempt(line, home = process.env.USERPROFILE || process.env.HOME || os.homedir()) {
  try {
    const dir = `${home}/.claude/chrome-local-browser`
    fs.mkdirSync(dir, { recursive: true })
    const file = `${dir}/passbridge-attempts.jsonl`
    let lines = []
    try { lines = fs.readFileSync(file, 'utf8').split('\n').filter(Boolean) } catch { /* first attempt */ }
    fs.writeFileSync(file, `${[...lines, line].slice(-200).join('\n')}\n`)
  } catch {
    // a failed record must never break a sign-in
  }
}

// CLI: node client.mjs <op> [--site s] [--tab n] [--username u]
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const a = process.argv.slice(2)
  const get = k => { const i = a.indexOf(`--${k}`); return i >= 0 ? a[i + 1] : undefined }
  const out = await run(a[0], { site: get('site'), tabId: get('tab'), username: get('username') }, await pickSend())
  if (ATTEMPT_OPS.includes(a[0]) && Number.isInteger(Number(get('tab')))) recordAttempt(attemptLine({ op: a[0], tab: get('tab'), site: get('site'), result: out }))
  console.log(out)
}
