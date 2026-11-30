import { expect, test } from 'claude-code/testing'
import { run, aliasList } from '../bin/core.mjs'
import { socketPathFor, helperCliPath } from '../bin/core.mjs'
import { argvFor, shouldRegister } from './register.ts'

const SECRETS = ['hunter2-PASSWORD', '123456-OTPCODE', 'tok_SECRET_TOKEN']

// Mock agent socket: answers each request line like the real agent, and leaks secret-named keys that must never surface.
function mock(reply: (req: any) => object) {
  const seen: any[] = []
  const send = async (req: any) => {
    seen.push(req)
    return { id: req.id, password: SECRETS[0], code: SECRETS[1], token: SECRETS[2], ...reply(req) }
  }
  return { seen, send, sock: send, close: () => {} }
}
// No agent listening: the transport fails like a refused connection.
const down = () => Promise.reject(Object.assign(new Error('no_host'), { code: 'no_host' }))

test('ok: sign_in, logins and status', async () => {
  const m = mock((r: any) => (r.op === 'status' ? { ok: true, paired: true, enabled: true, allowlist: ['github.com'] } : r.op === 'logins' ? { ok: true, domain: 'github.com', usernames: ['octocat'] } : { ok: true, domain: 'github.com', username: 'octocat' }))
  expect(await run('sign_in', { site: 'https://github.com/login', tabId: 7 }, m.send)).toContain('ok: filled the sign-in form for github.com as octocat')
  expect(m.seen[0]).toEqual({ id: 'sign_in', op: 'sign_in', tabId: 7, site: 'github.com' })
  expect(await run('logins', { site: 'github.com', tabId: 7 }, m.send)).toContain('octocat')
  expect(await run('status', {}, m.send)).toContain('paired=true')
  m.close()
})

test('unlisted https site reaches the agent with its host as site', async () => {
  const m = mock(() => ({ ok: true, domain: 'augustana.login.duosecurity.com', username: 'me' }))
  expect(await run('sign_in', { site: 'https://augustana.login.duosecurity.com/frame/x?y=1', tabId: 4 }, m.send)).toContain('ok: filled')
  expect(m.seen[0]).toEqual({ id: 'sign_in', op: 'sign_in', tabId: 4, site: 'augustana.login.duosecurity.com' })
  expect(await run('logins', { site: 'selfservice.augustana.edu', tabId: 4 }, m.send)).toMatch(/^ok/)
  expect(m.seen[1].site).toBe('selfservice.augustana.edu')
  m.close()
})

test('bad host and http are refused locally without contacting the agent', async () => {
  const m = mock(() => ({ ok: true }))
  expect(await run('sign_in', { site: 'http://example.com', tabId: 1 }, m.send)).toMatch(/^error: http/)
  expect(await run('sign_in', { site: 'bad host!', tabId: 1 }, m.send)).toMatch(/^error: .*not a valid/)
  expect(await run('sign_in', { site: '', tabId: 1 }, m.send)).toMatch(/^error: .*not a valid/)
  expect(await run('sign_in', { site: undefined, tabId: 1 }, m.send)).toMatch(/^error: .*not a valid/)
  expect(m.seen.length).toBe(0)
  m.close()
})

test('not_allowed: agent-returned', async () => {
  const m = mock(() => ({ ok: false, error: 'not_allowed' }))
  expect(await run('sign_in', { site: 'vercel.com', tabId: 1 }, m.send)).toMatch(/^not_allowed/)
  m.close()
})

test('needs_user: unpaired, Touch ID, several logins', async () => {
  let err = 'needs_user'
  const m = mock(() => (err === 'choose_login' ? { ok: false, error: err, usernames: ['a', 'b'] } : { ok: false, error: err }))
  expect(await run('sign_in', { site: 'apple.com', tabId: 1 }, m.send)).toMatch(/^needs_user/)
  err = 'timeout'
  expect(await run('sign_in', { site: 'apple.com', tabId: 1 }, m.send)).toMatch(/^needs_user/)
  err = 'choose_login'
  expect(await run('sign_in', { site: 'apple.com', tabId: 1 }, m.send)).toMatch(/^needs_user.*a, b/)
  m.close()
})

test('unreachable: no socket, and extension_gone', async () => {
  expect(await run('status', {}, down)).toMatch(/^unreachable/)
  const m = mock(() => ({ ok: false, error: 'extension_gone' }))
  expect(await run('sign_in', { site: 'google.com', tabId: 1 }, m.send)).toMatch(/^unreachable/)
  m.close()
})

test('no result ever contains a secret value', async () => {
  const m = mock((r: any) => ({ ok: true, domain: 'github.com', usernames: ['octocat'], username: 'octocat', paired: true, enabled: true, allowlist: ['github.com'], extra: SECRETS }))
  const errs = ['needs_user', 'not_allowed', 'no_login', 'fill_failed', 'weird']
  const out: string[] = []
  for (const op of ['status', 'logins', 'sign_in']) out.push(await run(op, { site: 'github.com', tabId: 1 }, m.send))
  m.close()
  for (const e of errs) {
    const n = mock(() => ({ ok: false, error: e, message: SECRETS.join(' ') }))
    out.push(await run('sign_in', { site: 'github.com', tabId: 1 }, n.send))
    n.close()
  }
  for (const s of SECRETS) for (const o of out) expect(o).not.toContain(s)
})

test('argv', () => {
  expect(argvFor('/r', 'sign_in', { site: 'github.com', tabId: 3 })).toEqual(['/r/bin/client.mjs', 'sign_in', '--site', 'github.com', '--tab', '3'])
})

// Alias resolution (#1490)
const EMAILS = ['me@x.io', 'other@x.io']
const AL = aliasList(EMAILS)
const aliasMock = (logins: object = { ok: true, domain: 'github.com', usernames: EMAILS }) =>
  mock((r: any) => (r.op === 'logins' ? logins : { ok: true, domain: 'github.com', username: r.username }))

test('alias: happy path sends the real name', async () => {
  const m = aliasMock()
  const out = await run('sign_in', { site: 'github.com', tabId: 1, username: AL[1].alias }, m.send)
  expect(out).toContain('as other@x.io')
  expect(m.seen.map((r: any) => r.op)).toEqual(['logins', 'sign_in'])
  expect(m.seen[1].username).toBe('other@x.io')
})

test('alias: upper case accepted', async () => {
  const m = aliasMock()
  expect(await run('sign_in', { site: 'github.com', tabId: 1, username: AL[0].alias.toUpperCase() }, m.send)).toContain('as me@x.io')
})

test('alias: stale after the list changed sends no sign_in', async () => {
  const m = aliasMock({ ok: true, domain: 'github.com', usernames: ['new@x.io'] })
  expect(await run('sign_in', { site: 'github.com', tabId: 1, username: AL[1].alias }, m.send)).toMatch(/^error: that alias is stale/)
  expect(m.seen.map((r: any) => r.op)).toEqual(['logins'])
})

test('alias: valid index with wrong hash is stale', async () => {
  const m = aliasMock()
  expect(await run('sign_in', { site: 'github.com', tabId: 1, username: 'L1-0000' }, m.send)).toMatch(/stale/)
  expect(m.seen.length).toBe(1)
})

test('alias: logins not ok during resolution returns that result, no sign_in', async () => {
  for (const [error, re] of [['not_allowed', /^not_allowed/], ['needs_user', /^needs_user/], ['extension_gone', /^unreachable/]] as const) {
    const m = aliasMock({ ok: false, error })
    expect(await run('sign_in', { site: 'github.com', tabId: 1, username: AL[0].alias }, m.send)).toMatch(re)
    expect(m.seen.map((r: any) => r.op)).toEqual(['logins'])
  }
})

test('alias: empty or missing usernames list is stale', async () => {
  for (const logins of [{ ok: true, usernames: [] }, { ok: true }]) {
    const m = aliasMock(logins)
    expect(await run('sign_in', { site: 'github.com', tabId: 1, username: AL[0].alias }, m.send)).toMatch(/stale/)
    expect(m.seen.length).toBe(1)
  }
})

test('alias: duplicate names give one alias', () => {
  expect(aliasList(['me@x.io', 'me@x.io', 'other@x.io']).length).toBe(2)
})

test('alias: no username and non-alias username are unchanged', async () => {
  const m = aliasMock()
  await run('sign_in', { site: 'github.com', tabId: 1 }, m.send)
  await run('sign_in', { site: 'github.com', tabId: 1, username: 'me@x.io' }, m.send)
  expect(m.seen).toEqual([
    { id: 'sign_in', op: 'sign_in', tabId: 1, site: 'github.com' },
    { id: 'sign_in', op: 'sign_in', tabId: 1, site: 'github.com', username: 'me@x.io' },
  ])
})

test('alias: logins and choose_login text list aliases', async () => {
  const m = aliasMock()
  const out = await run('logins', { site: 'github.com', tabId: 1 }, m.send)
  expect(out).toContain(`me@x.io=${AL[0].alias}`)
  const c = mock(() => ({ ok: false, error: 'choose_login', usernames: ['a', 'b'] }))
  expect(await run('sign_in', { site: 'apple.com', tabId: 1 }, c.send)).toMatch(/^needs_user.*a, b.*a=L1-[0-9a-f]{4}, b=L2-[0-9a-f]{4}/)
})

// Windows and WSL register on the helper's CLI file, not on a socket (#916)
test('given win32 or WSL: registration follows the CLI file; macOS keeps the socket rule', async () => {
  const files = ['/mnt/c/Users/me/AppData/Local/PassBridge/passbridge-agent-cli.py']
  const fs = { exists: async (p: string) => files.includes(p), list: async (p: string) => (p === '/mnt/c/Users' ? [{ name: 'me' }] : []) }
  expect(await helperCliPath({ env: {}, platform: 'linux', wsl: true, ...fs })).toBe(files[0])
  expect(await helperCliPath({ env: {}, platform: 'linux', wsl: true, exists: async () => false, list: async () => [{ name: 'me' }] })).toBe(null)
  expect(await helperCliPath({ env: {}, platform: 'darwin', wsl: false, ...fs })).toBe(null)
  expect(await shouldRegister(socketPathFor({}, 'darwin', '/Users/me'), async p => p.endsWith('/Library/Application Support/PassBridge/agent.sock'))).toBe(true)
})
