import test from 'node:test'
import assert from 'node:assert/strict'
import { cliArgvFor, helperCliPath, isWsl, run, socketPathFor, usesCli } from './core.mjs'
import { cliSend, lastJson } from './client.mjs'

const UNPAIRED = 'ok: agent reachable; paired=false; sign-in enabled=true; allowed sites: github.com. Not paired: ask the user to open the PassBridge popup and enter the 6-digit code.'
const PAIRED = 'ok: agent reachable; paired=true; sign-in enabled=true; allowed sites: github.com.'

test('aliasOf/aliasList: stable, sorted, deduped, distinct by index', async () => {
  const { aliasOf, aliasList, ALIAS_RE } = await import('./core.mjs')
  assert.match(aliasOf('a@b.co', 0), ALIAS_RE)
  assert.equal(aliasOf('a@b.co', 0), aliasOf('a@b.co', 0))
  assert.notEqual(aliasOf('a@b.co', 0).split('-')[0], aliasOf('a@b.co', 1).split('-')[0])
  const l = aliasList(['z@x.io', 'a@x.io', 'z@x.io', '', 5, null])
  assert.deepEqual(l.map(e => e.name), ['a@x.io', 'z@x.io'])
  assert.deepEqual(aliasList(['z@x.io', 'a@x.io']), l)
  assert.deepEqual(aliasList(undefined), [])
})

// passbridge-signin on WSL and Windows through the helper CLI (#916)
const CLI = 'passbridge-agent-cli.py'
const fsOf = files => ({
  exists: async p => files.includes(p),
  list: async p => {
    const pre = `${p}/`
    const out = [...new Set(files.filter(f => f.startsWith(pre)).map(f => f.slice(pre.length).split('/')[0]))]
    if (!out.length) throw new Error('ENOENT')

    return out.map(name => ({ name }))
  },
})
const WIN = { PASSBRIDGE_APPDIR: undefined, LOCALAPPDATA: 'C:\\Users\\me\\AppData\\Local' }
const STATUS_OK = '{"ok": true, "paired": true, "enabled": true, "allowlist": ["github.com"]}'
// A runner double: answers per call, records [cmd, args, waitMs].
const runnerOf = answers => {
  const calls = []
  const runner = async (cmd, args, waitMs) => {
    calls.push([cmd, args, waitMs])
    const a = answers(cmd, args)
    if (a instanceof Error) throw a

    return a
  }

  return { calls, runner }
}
const enoent = () => Object.assign(new Error('spawn'), { code: 'ENOENT' })

test('given win32 and the CLI file present -> tools register and status goes through the CLI', async () => {
  const f = fsOf([`C:/Users/me/AppData/Local/PassBridge/${CLI}`])
  assert.equal(await helperCliPath({ env: WIN, platform: 'win32', wsl: false, ...f }), `C:/Users/me/AppData/Local/PassBridge/${CLI}`)
  const { calls, runner } = runnerOf(() => ({ stdout: `${STATUS_OK}\n`, code: 0 }))
  const out = await run('status', {}, cliSend(`C:/x/${CLI}`, 'win32', runner))
  assert.match(out, /^ok: agent reachable; paired=true/)
  assert.deepEqual(calls[0].slice(0, 2), ['py', ['-3', `C:/x/${CLI}`, 'status']])
})

test('given win32 and no CLI file -> no tools', async () => {
  assert.equal(await helperCliPath({ env: WIN, platform: 'win32', wsl: false, ...fsOf([]) }), null)
})

test('given WSL and no PassBridge folder under /mnt/c -> no tools and no guide (silent)', async () => {
  assert.equal(await helperCliPath({ env: {}, platform: 'linux', wsl: true, ...fsOf(['/mnt/c/Users/me/Documents/a.txt']) }), null)
  assert.equal(await helperCliPath({ env: {}, platform: 'linux', wsl: true, ...fsOf([]) }), null)
})

test('given WSL and the CLI under a Windows user -> status runs python3 on the CLI', async () => {
  const cli = `/mnt/c/Users/me/AppData/Local/PassBridge/${CLI}`
  assert.equal(await helperCliPath({ env: {}, platform: 'linux', wsl: true, ...fsOf([cli]) }), cli)
  const { calls, runner } = runnerOf(() => ({ stdout: STATUS_OK, code: 0 }))
  await run('status', {}, cliSend(cli, 'linux', runner))
  assert.deepEqual(calls[0].slice(0, 2), ['python3', [cli, 'status']])
})

test('given the CLI prints {"ok": false, "error": "no_host"} -> unreachable: the PassBridge agent is not running', async () => {
  const { runner } = runnerOf(() => ({ stdout: '{"ok": false, "error": "no_host"}\n', code: 1 }))
  assert.match(await run('status', {}, cliSend('/c.py', 'linux', runner)), /^unreachable: the PassBridge agent is not running/)
})

test('given the CLI prints nothing, non-JSON, or python is missing -> unreachable, never a throw', async () => {
  for (const a of [{ stdout: '', code: 0 }, { stdout: 'Traceback boom\n', code: 1 }, enoent()]) {
    const { runner } = runnerOf(() => a)
    assert.match(await run('status', {}, cliSend('/c.py', 'linux', runner)), /^unreachable/)
  }
})

test('given a reply carrying password, code or token keys -> none in the output', async () => {
  const leak = JSON.stringify({ ok: true, domain: 'github.com', username: 'octocat', password: 'hunter2-PASSWORD', code: '123456-OTPCODE', token: 'tok_SECRET_TOKEN' })
  const { runner } = runnerOf(() => ({ stdout: leak, code: 0 }))
  const out = await run('sign_in', { site: 'github.com', tabId: 1 }, cliSend('/c.py', 'linux', runner))
  assert.match(out, /^ok: filled/)
  for (const s of ['hunter2-PASSWORD', '123456-OTPCODE', 'tok_SECRET_TOKEN']) assert.ok(!out.includes(s))
})

test('given macOS -> the socket path and behaviour are exactly as today', async () => {
  assert.equal(socketPathFor({}, 'darwin', '/Users/me'), '/Users/me/Library/Application Support/PassBridge/agent.sock')
  assert.equal(socketPathFor({ PASSBRIDGE_APPDIR: '/x' }, 'darwin', '/Users/me'), '/x/agent.sock')
  assert.equal(usesCli('darwin', false), false)
  assert.equal(usesCli('linux', false), false)
  assert.equal(await helperCliPath({ env: {}, platform: 'darwin', wsl: false, ...fsOf([`/Users/me/${CLI}`]) }), null)
  const sent = []
  await run('sign_in', { site: 'github.com', tabId: 3, username: '-x' }, async r => { sent.push(r); return { ok: true, domain: 'github.com', username: '-x' } })
  assert.equal(sent.length, 1)
})

test('given a username alias on win32 -> logins is resolved first, then sign_in with the real name', async () => {
  const { aliasList } = await import('./core.mjs')
  const AL = aliasList(['me@x.io', 'other@x.io'])
  const { calls, runner } = runnerOf((cmd, args) => ({ stdout: args.includes('logins') ? '{"ok": true, "domain": "github.com", "usernames": ["me@x.io", "other@x.io"]}' : '{"ok": true, "domain": "github.com", "username": "other@x.io"}', code: 0 }))
  const out = await run('sign_in', { site: 'github.com', tabId: 5, username: AL[1].alias }, cliSend('C:/c.py', 'win32', runner))
  assert.match(out, /as other@x\.io/)
  assert.deepEqual(calls.map(c => c[1].slice(1)), [['C:/c.py', 'logins', '5'], ['C:/c.py', 'sign_in', '5', 'other@x.io']].map(a => a.slice(0)).map(a => a))
})

test('given a CLI failure on the first alias call -> unreachable and no sign_in', async () => {
  const { calls, runner } = runnerOf(() => ({ stdout: '', code: 1 }))
  assert.match(await run('sign_in', { site: 'github.com', tabId: 5, username: 'L1-abcd' }, cliSend('/c.py', 'linux', runner)), /^unreachable/)
  assert.equal(calls.length, 1)
})

test('given http site or bad host -> refusal before the CLI is run', async () => {
  const { calls, runner } = runnerOf(() => ({ stdout: STATUS_OK, code: 0 }))
  const send = cliSend('/c.py', 'linux', runner)
  assert.match(await run('sign_in', { site: 'http://example.com', tabId: 1 }, send), /^error: http/)
  assert.match(await run('logins', { site: 'bad host!', tabId: 1 }, send), /^error: .*not a valid/)
  assert.equal(calls.length, 0)
})

test('given two Windows users or several matches under /mnt/c/Users -> only the folder with the CLI file is used, first by name order', async () => {
  const f = fsOf(['/mnt/c/Users/zed/AppData/Local/PassBridge/' + CLI, '/mnt/c/Users/bob/AppData/Local/PassBridge/helper-version', '/mnt/c/Users/amy/AppData/Local/PassBridge/' + CLI, '/mnt/c/Users/Public/AppData/Local/PassBridge/' + CLI, '/mnt/c/Users/Default/AppData/Local/PassBridge/' + CLI, '/mnt/c/Users/All Users/AppData/Local/PassBridge/' + CLI])
  assert.equal(await helperCliPath({ env: {}, platform: 'linux', wsl: true, ...f }), '/mnt/c/Users/amy/AppData/Local/PassBridge/' + CLI)
  const g = fsOf(['/mnt/c/Users/Public/AppData/Local/PassBridge/' + CLI, '/mnt/c/Users/bob/AppData/Local/PassBridge/' + CLI, '/mnt/c/Users/amy/x'])
  assert.equal(await helperCliPath({ env: {}, platform: 'linux', wsl: true, ...g }), '/mnt/c/Users/bob/AppData/Local/PassBridge/' + CLI)
})

test('given the CLI runs over 100 s -> unreachable (no_reply) and the process is killed', async () => {
  const { calls, runner } = runnerOf(() => Object.assign(new Error('no_reply'), { code: 'no_reply' }))
  const out = await run('status', {}, cliSend('/c.py', 'linux', runner))
  assert.match(out, /^unreachable: the PassBridge agent gave no answer/)
  assert.equal(calls[0][2], 100000)
})

test('given the CLI hangs for real -> the default runner kills it and reports no_reply', async () => {
  const { spawnRunner } = await import('./client.mjs')
  await assert.rejects(spawnRunner(process.execPath, ['-e', 'setTimeout(()=>{},60000)'], 200), { code: 'no_reply' })
})

test('given warnings printed before the JSON line -> the last JSON line is used', async () => {
  assert.deepEqual(lastJson('DeprecationWarning: x\n{"not": "last"}\n{"ok": true}\n\n'), { ok: true })
  assert.equal(lastJson('{bad json\nwarning'), null)
  const { runner } = runnerOf(() => ({ stdout: `warn: something\r\n${STATUS_OK}\r\n`, code: 0 }))
  assert.match(await run('status', {}, cliSend('/c.py', 'linux', runner)), /^ok: agent reachable/)
})

test('given valid JSON with a non-zero exit -> it is used', async () => {
  const { runner } = runnerOf(() => ({ stdout: '{"ok": false, "error": "not_allowed"}', code: 2 }))
  assert.match(await run('sign_in', { site: 'github.com', tabId: 1 }, cliSend('/c.py', 'linux', runner)), /^not_allowed/)
})

test('given a username starting with "-" -> refusal before the CLI is run', async () => {
  const { calls, runner } = runnerOf(() => ({ stdout: STATUS_OK, code: 0 }))
  const out = await run('sign_in', { site: 'github.com', tabId: 1, username: '--help' }, cliSend('/c.py', 'linux', runner))
  assert.match(out, /^error: a login name that starts with "-"/)
  assert.equal(calls.length, 0)
  assert.throws(() => cliArgvFor('sign_in', { tabId: 1, username: '-x' }), { code: 'bad_username' })
})

test('given py missing on win32 -> python is tried', async () => {
  const { calls, runner } = runnerOf(cmd => (cmd === 'py' ? enoent() : { stdout: STATUS_OK, code: 0 }))
  assert.match(await run('status', {}, cliSend('C:/c.py', 'win32', runner)), /^ok: agent reachable/)
  assert.deepEqual(calls.map(c => c[0]), ['py', 'python'])
  const none = runnerOf(() => enoent())
  assert.match(await run('status', {}, cliSend('C:/c.py', 'win32', none.runner)), /^unreachable/)
  assert.deepEqual(none.calls.map(c => c[0]), ['py', 'python'])
})

test('given PASSBRIDGE_APPDIR set -> it wins over the default folders', async () => {
  const f = fsOf([`/mnt/c/Users/me/AppData/Local/PassBridge/${CLI}`, `/mnt/d/PB/${CLI}`, `C:/Users/me/AppData/Local/PassBridge/${CLI}`, `D:/PB/${CLI}`])
  assert.equal(await helperCliPath({ env: { PASSBRIDGE_APPDIR: 'D:\\PB' }, platform: 'linux', wsl: true, ...f }), `/mnt/d/PB/${CLI}`)
  assert.equal(await helperCliPath({ env: { PASSBRIDGE_APPDIR: 'D:\\PB', LOCALAPPDATA: 'C:\\Users\\me\\AppData\\Local' }, platform: 'win32', wsl: false, ...f }), `D:/PB/${CLI}`)
  assert.equal(await helperCliPath({ env: { PASSBRIDGE_APPDIR: '/mnt/d/PB' }, platform: 'linux', wsl: true, ...f }), `/mnt/d/PB/${CLI}`)
})

test('cliArgvFor: one place that maps a request to the CLI argv', () => {
  assert.deepEqual(cliArgvFor('status', {}), ['status'])
  assert.deepEqual(cliArgvFor('logins', { tabId: 4 }), ['logins', '4'])
  assert.deepEqual(cliArgvFor('sign_in', { tabId: 4 }), ['sign_in', '4'])
  assert.deepEqual(cliArgvFor('sign_in', { tabId: 4, username: 'me' }), ['sign_in', '4', 'me'])
})

test('isWsl: the kernel release says microsoft; a read error is not WSL', async () => {
  assert.equal(await isWsl(() => '5.15.0-microsoft-standard-WSL2\n'), true)
  assert.equal(await isWsl(async () => '6.1.0-generic'), false)
  assert.equal(await isWsl(() => { throw new Error('ENOENT') }), false)
})

// PassBridge first (#1958)
import { attemptLine } from './core.mjs'
import { recordAttempt } from './client.mjs'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

test('attemptLine keeps only the outcome word, never the reply text', () => {
  const l = JSON.parse(attemptLine({ op: 'sign_in', tab: '7', site: 'https://GitHub.com/login', result: 'needs_user: hunter2-PASSWORD something', now: 5 }))
  assert.deepEqual(l, { at: 5, op: 'sign_in', tab: 7, site: 'github.com', outcome: 'needs_user' })
  assert.equal(JSON.parse(attemptLine({ op: 'verify_code', tab: 1, site: 'x', result: '', now: 1 })).outcome, 'unknown')
})
test('recordAttempt appends and keeps the last 200 lines; an unwritable home never throws', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'pba-'))
  for (let i = 0; i < 205; i++) recordAttempt(attemptLine({ op: 'sign_in', tab: i, site: 'github.com', result: 'ok: x', now: i }), home)
  const lines = fs.readFileSync(`${home}/.claude/chrome-local-browser/passbridge-attempts.jsonl`, 'utf8').trim().split('\n')
  assert.equal(lines.length, 200)
  assert.equal(JSON.parse(lines[199]).tab, 204)
  fs.writeFileSync(`${home}/blocker`, 'x')
  recordAttempt('{}', `${home}/blocker`)
  fs.rmSync(home, { recursive: true, force: true })
})
test('verify_code goes through run and the CLI argv', async () => {
  assert.deepEqual(cliArgvFor('verify_code', { tabId: 7, site: 'appleid.apple.com' }), ['verify-code', '7', 'appleid.apple.com'])
  assert.deepEqual(cliArgvFor('verify_code', { tabId: 7 }), ['verify-code', '7'])
  let seen
  const ok = await run('verify_code', { site: 'appleid.apple.com', tabId: 3 }, async r => { seen = r; return { ok: true, domain: 'appleid.apple.com', filled: true, code: '123456' } })
  assert.equal(seen.op, 'verify_code')
  assert.match(ok, /^ok: PassBridge read the verification code/)
  assert.doesNotMatch(ok, /123456/)
  assert.match(await run('verify_code', { site: 'appleid.apple.com', tabId: 3 }, async () => ({ ok: false, error: 'not_allowed', reason: 'code_reader_off' })), /Allow agents to read verification codes/)
  assert.match(await run('verify_code', { site: 'appleid.apple.com', tabId: 3 }, async () => ({ ok: false, error: 'no_prompt' })), /no Apple sign-in prompt/)
  assert.match(await run('verify_code', { site: 'appleid.apple.com', tabId: 3 }, async () => { throw Object.assign(new Error('x'), { code: 'no_host' }) }), /^unreachable/)
})

test('hostPlatform: from the environment, since modules get no process', async () => {
  const { hostPlatform } = await import('./core.mjs')
  assert.equal(await hostPlatform(async n => (n === 'OS' ? 'Windows_NT' : undefined), () => false), 'win32')
  assert.equal(await hostPlatform(async () => undefined, p => p === '/System/Library/CoreServices'), 'darwin')
  assert.equal(await hostPlatform(async () => undefined, () => false), 'linux')
})
