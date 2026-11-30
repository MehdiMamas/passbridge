// Pure logic (no Node imports, so tests can load it). Every result is built from whitelisted reply fields only.
// "github.com", "https://accounts.google.com/x" -> hostname; null when it is not one.
export function hostOf(site) {
  const s = String(site ?? '').trim().toLowerCase()
  if (!s) return null
  try {
    const h = new URL(/^[a-z][a-z0-9+.-]*:\/\//.test(s) ? s : `https://${s}`).hostname

    return /^[a-z0-9.-]+$/.test(h) ? h : null
  } catch {
    return null
  }
}

const str = v => (typeof v === 'string' ? v.replace(/\s+/g, ' ').slice(0, 200) : '')
const names = v => (Array.isArray(v) ? v.map(str).filter(Boolean) : [])

// Aliases (#1490): a login name that is an email can trip the tool-input guard, so the model passes an alias instead.
export const ALIAS_RE = /^L\d{1,3}-[0-9a-f]{4}$/i
export const aliasOf = (name, i) => {
  let h = 0x811c9dc5
  for (let k = 0; k < name.length; k++) h = Math.imul(h ^ name.charCodeAt(k), 0x01000193)

  return `L${i + 1}-${(h >>> 0).toString(16).padStart(8, '0').slice(0, 4)}`
}
// RAW usernames: strings only, non-empty, deduped, sorted with plain < so the order is the same on every call.
export const aliasList = usernames => {
  const raw = Array.isArray(usernames) ? [...new Set(usernames.filter(u => typeof u === 'string' && u))].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0)) : []

  return raw.map((name, i) => ({ name, alias: aliasOf(name, i) }))
}
const aliasText = usernames => ` Aliases (pass one as username instead of the name): ${aliasList(usernames).map(e => `${str(e.name)}=${e.alias}`).join(', ')}.`

const NEEDS_USER = {
  needs_user: 'the user must act (pair PassBridge with Apple Passwords, or approve with Touch ID / Face ID). Ask the user to do that, then retry.',
  not_enabled: 'agent sign-in is switched off in PassBridge Settings. Ask the user to turn it on.',
  rate_limited: 'too many sign-in attempts (limit: 10 in 10 minutes). Ask the user, or wait and retry later.',
  timeout: 'the approval prompt (Touch ID) was not answered in time. Ask the user to approve it, then retry.',
}
const UNREACHABLE = {
  no_host: 'the PassBridge agent is not running (browser closed, agent sign-in off, or helper not installed).',
  no_reply: 'the PassBridge agent gave no answer.',
  extension_gone: 'the browser or PassBridge extension went away mid-request.',
}

// verify_code (Apple sign-in codes, macOS and Windows): the reader never returns digits; these are the plain-word causes.
const CODE_ERRORS = {
  code_reader_off: 'the code reader is off. Ask the user to turn on "Allow agents to read verification codes" in PassBridge Settings, Agents tab (off by default).',
  mac_only: 'the code reader works on macOS and Windows only.',
  not_apple_site: 'the code reader only works on an Apple sign-in page. On other sites choose "Use a password" or another method and use passbridge_sign_in.',
  no_field: 'the page has no code field yet. Reach the code step, then call again.',
  no_prompt: 'no Apple sign-in prompt appeared on this computer. Trigger the code prompt first, then call again.',
  several_prompts: 'more than one Apple prompt is open, so nothing was pressed. Close the extra ones, then call again.',
  not_configured: 'the code reader is not set up on this computer (its prompt description is missing). Report this; the reader setup is unfinished.',
  reader_missing: 'the PassBridge code reader is not installed or the relay is too old. Ask the user to update PassBridge.',
  reader_failed: 'the code reader failed. Try once more; if it fails again, the user must type the code.',
  busy: 'another code read is running. Wait a few seconds and call again.',
  rate_limited: 'too many code reads (limit: 3 in 10 minutes). Wait, or ask the user.',
}

// One line for the attempts file (#1958): the outcome is the first word of the result, never its text.
export const ATTEMPT_OPS = ['sign_in', 'verify_code']
export function attemptLine({ op, tab, site, result, now = Date.now() }) {
  const outcome = (String(result ?? '').match(/^[a-z_]+/) || ['unknown'])[0]

  return JSON.stringify({ at: now, op, tab: Number(tab), site: hostOf(site) ?? '', outcome })
}

// Turns one reply (or a connection error code) into a plain-word line. Only whitelisted fields are read.
export function describe(op, r) {
  if (!r || typeof r !== 'object') return 'unreachable: the PassBridge agent gave an unreadable answer.'
  if (r.ok === true) {
    if (op === 'status') {
      return `ok: agent reachable; paired=${r.paired === true}; sign-in enabled=${r.enabled === true}; allowed sites: ${names(r.allowlist).join(', ') || 'set by the user in PassBridge Settings'}.${r.paired === true ? '' : ' Not paired: ask the user to open the PassBridge popup and enter the 6-digit code.'}`
    }
    if (op === 'logins') return `ok: ${str(r.domain)} has ${names(r.usernames).length} saved login(s): ${names(r.usernames).join(', ') || 'none'}.${aliasText(r.usernames)}`

    if (op === 'verify_code') return `ok: PassBridge read the verification code and entered it for ${str(r.domain)}. Nothing was submitted: click the page's own button.`

    return `ok: filled the sign-in form for ${str(r.domain)} as ${str(r.username)}. Nothing was submitted: click the page's own sign-in button.`
  }
  const e = typeof r.error === 'string' ? r.error : ''
  const codeKey = e === 'not_allowed' ? str(r.reason) : e
  if (op === 'verify_code' && CODE_ERRORS[codeKey]) return `${e === 'rate_limited' ? 'needs_user' : 'error'}: ${CODE_ERRORS[codeKey]}`
  if (e === 'not_allowed') return 'not_allowed: PassBridge will not fill on this site (the user has not allowed it in PassBridge Settings, or the site does not match the tab). Ask the user to sign in themselves or allow the site in PassBridge Settings.'
  if (NEEDS_USER[e]) return `needs_user: ${NEEDS_USER[e]}`
  if (UNREACHABLE[e]) return `unreachable: ${UNREACHABLE[e]}`
  if (e === 'choose_login') return `needs_user: several logins are saved (${names(r.usernames).join(', ')}). Ask the user which one, then call again with that username.${aliasText(r.usernames)}`
  if (e === 'no_login') return 'no_login: no saved login matches for this site. Ask the user to save one or sign in themselves.'
  if (e === 'no_tab') return 'error: no_tab: that tab id does not exist or has no URL. Check the tab id.'
  if (e === 'fill_failed') return 'fill_failed: no sign-in form was found or the fill did not take. Check the page is on the sign-in form.'

  return 'error: the PassBridge agent refused the request.'
}

// op: status | logins | sign_in. args: { site, tabId, username }.
export async function run(op, args = {}, send) {
  let req
  if (op === 'status') req = { id: 'status', op }
  else if (op === 'logins' || op === 'sign_in' || op === 'verify_code') {
    if (/^http:\/\//i.test(String(args.site ?? '').trim())) return 'error: http sites are refused; PassBridge fills only on https. Ask the user to sign in themselves.'
    const site = hostOf(args.site)
    if (!site) return `error: ${str(String(args.site ?? '')) || 'that site'} is not a valid site or host name. The agent was not contacted.`
    const tabId = Number(args.tabId)
    if (!Number.isInteger(tabId)) return 'error: tabId must be the number of the Chrome tab to fill.'
    req = { id: op, op, tabId, site }
    if (op === 'sign_in' && typeof args.username === 'string' && args.username.trim()) {
      req.username = args.username.trim()
      if (ALIAS_RE.test(req.username)) {
        let reply
        try {
          reply = await send({ id: 'logins', op: 'logins', tabId, site })
        } catch (err) {
          return describe('logins', { ok: false, error: err?.code === 'no_reply' ? 'no_reply' : 'no_host' })
        }
        if (!reply || reply.ok !== true) return describe('sign_in', reply)
        const hit = aliasList(reply.usernames).find(e => e.alias.toLowerCase() === req.username.toLowerCase())
        if (!hit) return 'error: that alias is stale, unknown, or from another site; call passbridge_logins for this same site again and use a current alias.'
        req.username = hit.name
      }
    }
  } else return 'error: unknown operation.'
  try {
    return describe(op, await send(req))
  } catch (err) {
    if (err?.code === 'bad_username') return 'error: a login name that starts with "-" is refused. The agent was not contacted.'
    return describe(op, { ok: false, error: err?.code === 'no_reply' ? 'no_reply' : 'no_host' })
  }
}


// Where the PassBridge agent listens. Pure (no node:path), so the hook can use it. Same path on every platform, as before.
export function socketPathFor(env, platform, home) {
  if (env.PASSBRIDGE_APPDIR) return `${env.PASSBRIDGE_APPDIR}/agent.sock`

  return `${home}/Library/Application Support/PassBridge/agent.sock`
}

// WSL (#916): the kernel release says "microsoft". read(path) may be sync or async; never throws.
export async function isWsl(read) {
  try {
    return /microsoft/i.test(String(await read('/proc/sys/kernel/osrelease')))
  } catch {
    return false
  }
}

// Windows and WSL reach the agent through the helper's passbridge-agent-cli.py (#916), not the socket.
export const usesCli = (platform, wsl) => platform === 'win32' || (platform === 'linux' && wsl === true)

export const CLI_NAME = 'passbridge-agent-cli.py'
const SKIP_USERS = new Set(['public', 'default', 'all users'])
const slashes = p => String(p).replace(/\\/g, '/').replace(/\/+$/, '')
// "C:\Users\me\x" -> "/mnt/c/Users/me/x" (WSL); other values are left as they are.
export const winToMnt = p => slashes(p).replace(/^([A-Za-z]):(\/|$)/, (_, d, sl) => `/mnt/${d.toLowerCase()}${sl}`)

// The helper's CLI file, or null. One lookup for the hook and client.mjs. env: { PASSBRIDGE_APPDIR, LOCALAPPDATA }; exists(path), list(path) -> [{ name }].
// PASSBRIDGE_APPDIR wins when set; else win32: %LOCALAPPDATA%/PassBridge; else WSL: the first /mnt/c/Users/<name>/AppData/Local/PassBridge (by name) that holds the CLI.
export async function helperCliPath({ env, platform, wsl, exists, list }) {
  const has = async dir => {
    const f = `${dir}/${CLI_NAME}`
    try {
      return (await exists(f)) ? f : null
    } catch {
      return null
    }
  }
  if (!usesCli(platform, wsl)) return null
  if (env.PASSBRIDGE_APPDIR) return has(wsl ? winToMnt(env.PASSBRIDGE_APPDIR) : slashes(env.PASSBRIDGE_APPDIR))
  if (platform === 'win32') return env.LOCALAPPDATA ? has(`${slashes(env.LOCALAPPDATA)}/PassBridge`) : null
  let users = []
  try {
    users = await list('/mnt/c/Users')
  } catch {
    return null
  }
  const dirs = users.map(u => String(u?.name ?? '')).filter(n => n && !SKIP_USERS.has(n.toLowerCase())).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))
  for (const n of dirs) {
    const f = await has(`/mnt/c/Users/${n}/AppData/Local/PassBridge`)
    if (f) return f
  }

  return null
}

// One place that maps a request to the CLI's argv. A username starting with "-" could be read as an option: refused.
export function cliArgvFor(op, { tabId, username, site } = {}) {
  if (op === 'status') return ['status']
  if (typeof username === 'string' && username.startsWith('-')) throw Object.assign(new Error('bad_username'), { code: 'bad_username' })

  if (op === 'verify_code') return site ? ['verify-code', String(tabId), String(site)] : ['verify-code', String(tabId)]

  return op === 'logins' ? ['logins', String(tabId)] : username ? ['sign_in', String(tabId), username] : ['sign_in', String(tabId)]
}

// The platform as the hook sees it: the engine gives modules no `process`, so it is read from the environment.
// get(name) -> env value; exists(path) -> boolean.
export async function hostPlatform(get, exists) {
  if ((await get('OS')) === 'Windows_NT') return 'win32'
  try {
    if (await exists('/System/Library/CoreServices')) return 'darwin'
  } catch {
    // not macOS
  }

  return 'linux'
}
