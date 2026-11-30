import type { EngineInterface, Register } from 'claude-code'
import { helperCliPath, hostPlatform, isWsl, socketPathFor, usesCli } from '../bin/core.mjs'

const SCHEMAS: Record<string, { op: string; description: string; inputSchema: object }> = {
  passbridge_status: {
    op: 'status',
    description: 'Is the local PassBridge agent reachable, paired and enabled? Never returns secrets.',
    inputSchema: { type: 'object', properties: {} },
  },
  passbridge_logins: {
    op: 'logins',
    description: 'Lists the saved login names (usernames only) for a site. Which sites are allowed is set by the user in PassBridge Settings, not by a fixed list; a not_allowed reply means this site is not allowed there.',
    inputSchema: {
      type: 'object',
      properties: { site: { type: 'string', description: 'The site or its URL, e.g. github.com' }, tabId: { type: 'number', description: "Chrome's tab id, as the Claude in Chrome tab tools use" } },
      required: ['site', 'tabId'],
    },
  },
  passbridge_sign_in: {
    op: 'sign_in',
    description: "Asks PassBridge to fill the sign-in form on that Chrome tab for a site the user has allowed in PassBridge Settings. It only fills; click the page's own sign-in button afterwards. Reply: ok, not_allowed, needs_user (ask the user) or unreachable. No password ever comes back.",
    inputSchema: {
      type: 'object',
      properties: {
        site: { type: 'string', description: 'The site or its URL, e.g. github.com' },
        tabId: { type: 'number', description: "Chrome's tab id" },
        username: { type: 'string', description: 'A saved login name, or its alias from passbridge_logins, e.g. L1-ab12' },
      },
      required: ['site', 'tabId'],
    },
  },
  passbridge_verify_code: {
    op: 'verify_code',
    description: "Apple sign-in codes only (macOS and Windows; the user turns it on in PassBridge Settings, Agents tab): PassBridge presses Allow on Apple's prompt, reads the 6-digit code and enters it in that tab. No digits ever come back. Then click the page's own button.",
    inputSchema: {
      type: 'object',
      properties: { site: { type: 'string', description: 'The site or its URL, e.g. appleid.apple.com' }, tabId: { type: 'number', description: "Chrome's tab id" } },
      required: ['site', 'tabId'],
    },
  },
}

const GUIDE = 'passbridge-signin: on any https site, sign in with passbridge_sign_in({site, tabId}) (it fills the form; then click the page\'s own sign-in button). If a login name is an email, use its alias from passbridge_logins. Never ask the user for a password. PassBridge comes first (#1958): before any user step for a sign-in, confirm-access or 2FA, call passbridge_sign_in; on a passkey prompt choose "Use a password", an authenticator app or another method instead; for an Apple code call passbridge_verify_code. Only Face ID or a hardware key goes to the user, and the user-step tool refuses a sign-in step with no PassBridge attempt on that tab in the last 30 minutes. The sites PassBridge may fill are the ones the user allows in PassBridge Settings, not a fixed list: just try, and on a not_allowed result ask the user to sign in themselves or allow that site in PassBridge Settings (do not retry). Ask the user only when a result starts with not_allowed or needs_user (Face ID, passkeys, re-pairing); on unreachable, say the PassBridge agent is not running.'

const slash = (p: string) => p.replaceAll('\\', '/')

export function nodeCandidates(execPath: string = (globalThis as { process?: { execPath?: string } }).process?.execPath ?? ''): string[] {
  const own = /(^|[\\/])node(\.exe)?$/i.test(execPath) ? [slash(execPath)] : []

  return [...new Set(['node', ...own, '/opt/homebrew/bin/node', '/usr/local/bin/node'])]
}

export function argvFor(root: string, op: string, e: Record<string, unknown>): string[] {
  const argv = [`${slash(root)}/bin/client.mjs`, op]
  if (e.site !== undefined) argv.push('--site', String(e.site))
  if (e.tabId !== undefined) argv.push('--tab', String(e.tabId))
  if (e.username !== undefined) argv.push('--username', String(e.username))

  return argv
}

// Register only when the agent's socket exists (a stale file counts as present). Checked on each session start and compose until it does.
export const shouldRegister = (sock: string, exists: (p: string) => boolean | Promise<boolean>) => Promise.resolve(exists(sock)).catch(() => false)

let route: Promise<{ cli: boolean; found: string | null }> | undefined

async function agentPresent($: EngineInterface) {
  const home = (((await $.env.get('HOME')) ?? (await $.env.get('USERPROFILE')) ?? '') as string).replace(/\\/g, '/')
  const env = {
    PASSBRIDGE_APPDIR: ((await $.env.get('PASSBRIDGE_APPDIR')) as string | undefined) || undefined,
  }
  // The engine gives modules no `process`: the platform comes from the environment ($.env.get takes literal names only).
  const os = (await $.env.get('OS')) || undefined
  const platform = await hostPlatform(async () => os, (p: string) => $.fs.exists(p))
  // Windows and WSL: present when the helper's CLI file exists (resolved once, cached), not when a socket does (#916).
  route ??= (async () => {
    const wsl = platform === 'linux' && (await isWsl(p => $.fs.read(p)))
    if (!usesCli(platform, wsl)) return { cli: false, found: null }
    const lap = ((await $.env.get('LOCALAPPDATA')) as string | undefined) || undefined
    const found = await helperCliPath({ env: { ...env, LOCALAPPDATA: lap }, platform, wsl, exists: p => $.fs.exists(p), list: p => $.fs.list(p) })

    return { cli: true, found }
  })()
  const r = await route
  if (r.cli) return r.found !== null

  return shouldRegister(socketPathFor(env, platform, home), p => $.fs.exists(p))
}

async function setupTools($: EngineInterface) {
  for (const [name, t] of Object.entries(SCHEMAS)) await $.tool.register({ name, description: t.description, isDeferred: false, inputSchema: t.inputSchema })
}

export const register: Register = on => {
  let registered = false
  on('session.start', async ($, e, next) => {
    if (await agentPresent($)) {
      registered = true
      await setupTools($)
    }

    return next(e)
  })

  on('prompt.compose', async ($, e, next) => {
    const present = await agentPresent($)
    if (present && !registered) {
      registered = true
      await setupTools($).catch(() => undefined)
    }
    const composed = await next(e)
    if (!present) return composed

    return { sections: [...composed.sections, { id: 'passbridge-signin:guide', text: GUIDE, scope: 'session' }] }
  })

  for (const [name, t] of Object.entries(SCHEMAS)) {
    on('tool.call', { tool: `mcp__passbridge-signin__${name}` }, async ($, e) => {
      const argv = argvFor($.plugin.root, t.op, e as Record<string, unknown>)
      for (const node of nodeCandidates()) {
        try {
          const run = await $.process.run([node, ...argv], { cwd: '.', timeoutMs: 220000 }) // alias resolution sends logins then sign_in, each up to 100 s (client REPLY_WAIT_MS)
          const result = (run.stdout || '').trim() || 'unreachable: the PassBridge client gave no answer.'

          return { result: result }
        } catch {
          // try the next node
        }
      }

      return { result: 'unreachable: could not start node to reach the PassBridge agent.' }
    })
  }
}
