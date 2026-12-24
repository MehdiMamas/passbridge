// agent sign-in: a local program asks over a native host to fill a login into a tab.
// replies carry status and usernames only, never a password or a code.
import { SETTINGS_AREA, getSettings, hostBlocked } from "./settings.js";
import { hostOfSite, siteHosts } from "./session/password-search.js";
import { usernameMatchesPage } from "./session/username-match.js";
import { registrableDomain, siteLookupHosts } from "./session/site-domain.js";
import { totpRowMatches } from "./session/otp-list.js";

/**
 * Injected collaborators. Results are `any` where they are owned by background.js or the vault (shapes not typed there).
 * @typedef {object} AgentDeps
 * @property {() => Promise<any>} getSettings
 * @property {{ ready?: boolean }} client
 * @property {(opts: { ifNeeded?: boolean }) => Promise<any>} [pairStart] asks Apple for a pairing code
 * @property {(pin: string) => Promise<{ ok: boolean, state?: any, error?: string }>} [pairPin] checks the code
 * @property {(id: number) => Promise<any>} getTab
 * @property {(url: string) => any} hostnameOf the host, or null for an unparsable url
 * @property {(url: string) => Promise<boolean>} isFillUrlAllowed
 * @property {(host: string) => boolean | undefined} isLocalDevHost
 * @property {(tabId: number | undefined, url: string) => Promise<any[]>} siteLogins
 * @property {(logins: any[]) => any[]} uniqueByUsername
 * @property {(tab: any, username: string, opts: Record<string, unknown>) => Promise<any>} fillLoginOnTab
 * @property {(tabId: number | undefined, url: string, username: string, password: string) => Promise<any>} [saveLogin] adds a login, reports an unanswered Apple prompt as an error
 * @property {(host: string, username: string) => void} [notifySaved]
 * @property {() => Promise<string>} [platform] "mac", "win" or other, after the platform is known
 * @property {() => Promise<boolean>} [codeReaderOn] the per-profile code reader switch
 * @property {(tab: any) => Promise<{ frameId: number, host: string }[]>} [codeFrames]
 * @property {(tabId: number, frames: { frameId: number, host: string }[]) => Promise<{ frameId: number, host: string } | null>} [probeCodeField]
 * @property {(tabId: number, frame: { frameId: number, host: string }, code: string) => Promise<boolean>} [fillCode]
 * @property {(kind?: "pin") => Promise<{ ok: boolean, code?: string, error?: string }>} [readCode] kind "pin" reads the pairing code shown for an unlock
 * @property {(tab: any, frame: { frameId: number, host: string }, username?: string) => Promise<{ ok: boolean, code?: string, source?: string, usernames?: string[], error?: string }>} [vaultCode] the one-time code Apple Passwords offers for this tab (other sites than Apple sign-in)
 * @property {(host: string, filled: boolean) => void} [notifyCode]
 * @property {{ take: (now?: number) => boolean }} [probeLimiter] budget for typo probes (tests); a module limiter otherwise
 * @property {(tabId: number | undefined, hosts: string[]) => Promise<string[]>} [probeLoginHosts] the hosts (of those asked) that have at least one non-passkey login; names only
 * @property {(tab: any) => Promise<{ username?: string, fixed?: boolean } | null>} [pageUsername] the account the page already shows; fixed when the fill cannot change it
 */

const HOST = "com.passbridge.agent";
const LOG_KEY = "agentLog";
const LOG_MAX = 200;
const PIN_FAILS_KEY = "agentPinFails";
const PIN_LOCK_UNTIL_KEY = "agentPinLockUntil";
export const PIN_FAILS_MAX = 5;
export const PIN_LOCKOUT_MS = 10 * 60 * 1000;
export const RATE_MAX = 10;
export const RATE_WINDOW_MS = 10 * 60 * 1000;
export const CODE_RATE_MAX = 3;
const NO_CODE_HINT = "No code for this site in Apple Passwords. Emailed and SMS codes: use Keytray.";
export const UNLOCK_RATE_MAX = 3;
// Apple sign-in hosts that may receive a verification code, matched exactly (no subdomains)
export const CODE_HOSTS = ["appleid.apple.com", "account.apple.com", "idmsa.apple.com", "www.icloud.com", "icloud.com"];

// exact host or a subdomain of an entry, so github.com.evil.io and evilgithub.com stay out
export const hostAllowed = hostBlocked;

// the host is the site or one of its subdomains. a site with no dot (com, localhost) matches itself only
/**
 * @param {string} host
 * @param {string} site
 */
export function onSiteOrSubdomain(host, site) {
  return host === site || (site.includes(".") && host.endsWith("." + site));
}

// agent verify_code: which code fits this host. Every row must name this site or a subdomain;
// a row with no site never counts, so a code is only filled where it was issued for.
/**
 * @param {any[]} entries rows from listOtpEntries
 * @param {string} host
 * @param {string} [username]
 * @returns {{ totp: any } | { ok: boolean, code?: string, source?: string, usernames?: string[], error?: string }}
 */
export function pickAgentCode(entries, host, username) {
  const onHost = (/** @type {any} */ e) => !!e.domain && onSiteOrSubdomain(host, String(e.domain).toLowerCase().replace(/^www\./, ""));
  const totps = entries.filter((e) => e.source === "totp" && onHost(e));
  if (totps.length) {
    const pick = username ? totps.find((e) => totpRowMatches(e, username)) : totps.length === 1 ? totps[0] : null;
    if (pick) return { totp: pick };
    return username ? { ok: false, error: "no_code" } : { ok: false, error: "several_codes", usernames: totps.map((e) => e.username) };
  }
  const others = entries.filter((e) => e.source !== "totp" && onHost(e));
  if (others.length > 1) return { ok: false, error: "several_codes" };
  if (!others.length) return { ok: false, error: "no_code" };
  return typeof others[0].code === "string" ? { ok: true, code: others[0].code, source: "messages" } : { ok: false, error: "reader_failed" };
}

// a login is saved for this host: a saved site, a subdomain of it, or the saved www. host without its www.
/**
 * @param {string | null | undefined} host
 * @param {any} sites saved-site list from the vault, shape owned by session/password-search.js
 */
export function loginSavedFor(host, sites) {
  if (!host) return false;
  return siteHosts(sites).some((s) => onSiteOrSubdomain(host, s) || host === s.replace(/^www\./, ""));
}

// child frames the agent may fill: a real child (not the top frame) whose own host is on the allowlist,
// e.g. idmsa.apple.com under apple.com. frames are {frameId, url} from webNavigation.getAllFrames
/**
 * @param {any} frames webNavigation.getAllFrames result
 * @param {unknown[] | undefined} allowlist
 * @param {(url: string) => any} hostnameOf the host, or null for an unparsable url
 */
export function pickAllowedFrames(frames, allowlist, hostnameOf) {
  /** @type {{ frameId: number, host: string }[]} */
  const out = [];
  for (const f of Array.isArray(frames) ? frames : []) {
    if (!f || !f.frameId) continue;
    let host = "";
    try {
      host = hostnameOf(f.url);
    } catch {}
    if (host && hostAllowed(host, allowlist)) out.push({ frameId: f.frameId, host });
  }
  return out;
}

/**
 * @param {string} host
 */
export function isCodeHost(host) {
  return CODE_HOSTS.includes(String(host || "").toLowerCase());
}

// frames that may get a verification code: the top frame or a child, on the allowlist and an exact Apple sign-in host
/**
 * @param {any} frames webNavigation.getAllFrames result
 * @param {unknown[] | undefined} allowlist
 * @param {(url: string) => any} hostnameOf the host, or null for an unparsable url
 */
export function pickCodeFrames(frames, allowlist, hostnameOf) {
  /** @type {{ frameId: number, host: string }[]} */
  const out = [];
  for (const f of Array.isArray(frames) ? frames : []) {
    if (!f) continue;
    let host = "";
    try {
      host = hostnameOf(f.url);
    } catch {}
    if (host && hostAllowed(host, allowlist) && isCodeHost(host)) out.push({ frameId: f.frameId || 0, host });
  }
  return out;
}

// sliding window, the caller passes the clock so tests need no timers. entries are {t, op}
export function createLimiter(max = RATE_MAX, windowMs = RATE_WINDOW_MS) {
  /** @type {{ t: number, op: string }[]} */
  let hits = [];
  /**
   * @param {number} now
   * @param {string} op
   * @param {number} opMax
   */
  const ok = (now, op, opMax) => {
    hits = hits.filter((h) => now - h.t < windowMs);
    if (hits.length >= max) return false;
    if (opMax && hits.filter((h) => h.op === op).length >= opMax) return false;
    return true;
  };
  return {
    take(now = Date.now(), op = "", opMax = 0) {
      if (!ok(now, op, opMax)) return false;
      hits.push({ t: now, op });
      return true;
    },
    // the same question as take, nothing recorded
    peek: (now = Date.now(), op = "", opMax = 0) => ok(now, op, opMax),
    dump: () => hits.slice(),
    /**
     * @param {unknown} list
     */
    load(list) {
      hits = (Array.isArray(list) ? list : []).flatMap((h) => {
        if (typeof h === "number") return [{ t: h, op: "" }];
        if (h && typeof h === "object" && typeof h.t === "number") return [{ t: h.t, op: typeof h.op === "string" ? h.op : "" }];
        return [];
      });
    },
  };
}

// the one gate for the save op. the approval model is decided separately; a per-save prompt would plug in here
/**
 * @param {{ agentSave?: boolean } | null | undefined} settings
 */
export function agentSaveAllowed(settings) {
  return settings?.agentSave === true;
}

// what the request log keeps of a request: never the password
/**
 * @param {any} msg
 * @param {any} out handleAgentRequest result
 * @param {any} safe the sanitized reply
 * @param {number} [now]
 */
export function logEntry(msg, out, safe, now = Date.now()) {
  /** @type {Record<string, unknown>} */
  const entry = { t: now, op: String(msg?.op || ""), host: out?.host || "", username: out?.username || "", result: safe?.ok ? "ok" : safe?.reason || safe?.error };
  if (msg?.op === "save") {
    if (msg.tabId != null) entry.tabId = Number(msg.tabId);
    // the origin only, never the path or query
    if (msg.url != null) {
      try {
        entry.url = new URL(msg.url).origin;
      } catch {}
    }
  }
  return entry;
}

// every reply goes through here: any key that could carry a secret is dropped at any depth
const SECRET_KEYS = /^(password|passwd|pass|code|otp|secret|token)$/i;
/**
 * @param {any} value reply JSON, any shape
 * @returns {any}
 */
export function sanitizeReply(value) {
  if (Array.isArray(value)) return value.map(sanitizeReply);
  if (value && typeof value === "object") {
    /** @type {Record<string, any>} */
    const out = {};
    for (const [k, v] of Object.entries(value)) {
      if (SECRET_KEYS.test(k)) continue;
      out[k] = sanitizeReply(v);
    }
    return out;
  }
  return value;
}

/**
 * @param {unknown} a
 * @param {unknown} b
 */
const same = (a, b) => String(a || "").trim().toLowerCase() === String(b || "").trim().toLowerCase();
// near-miss hosts: the registrable domain with its main label mistyped (one swap or one letter dropped), bare and www.
// at most 12, all derived from the tab host. only used to tell the caller a login may be saved under another spelling
/**
 * @param {unknown} host
 * @returns {string[]}
 */
export function typoHosts(host) {
  const h = String(host || "").toLowerCase().replace(/\.$/, "");
  const reg = registrableDomain(h);
  if (!reg || !reg.includes(".") || /^\d{1,3}(\.\d{1,3}){3}$/.test(reg) || reg.includes(":") || reg.startsWith("[")) return [];
  const dot = reg.indexOf(".");
  const main = reg.slice(0, dot);
  const suffix = reg.slice(dot + 1);
  /** @type {string[]} */
  const variants = [];
  const add = (/** @type {string} */ v) => {
    if (v && v !== main && !variants.includes(v)) variants.push(v);
  };
  for (let i = 0; i < main.length - 1; i++) add(main.slice(0, i) + main[i + 1] + main[i] + main.slice(i + 2));
  for (let i = 0; i < main.length; i++) {
    const v = main.slice(0, i) + main.slice(i + 1);
    if (v.length >= 2 && !v.startsWith("-") && !v.endsWith("-")) add(v);
  }
  const bare = variants.map((v) => `${v}.${suffix}`);
  return [...bare, ...bare.map((b) => `www.${b}`)].slice(0, 12);
}

// typo probes on a miss: at most 3 per 10 minutes, apart from the sign_in budget
const probeLimiter = createLimiter(3);

/**
 * What to tell a caller whose lookup found nothing: the hosts asked, sibling logins that were not offered, and
 * misspelled sites that do have a login. Names only, never a password.
 * @param {string} host
 * @param {any} tab
 * @param {any[]} all every login found, before the every-site filter
 * @param {any[]} kept the logins that were offered
 * @param {AgentDeps} deps
 * @param {any} settings
 * @param {boolean} everySite
 * @param {number} now
 */
async function missInfo(host, tab, all, kept, deps, settings, everySite, now) {
  /** @type {Record<string, unknown>} */
  const out = { lookedUp: siteLookupHosts(host) };
  const reg = registrableDomain(host);
  /** @type {{ site: string, usernames: string[] }[]} */
  const near = [];
  for (const l of all) {
    if (kept.includes(l)) continue;
    const site = siteHosts(l.saved).map((s) => String(s).toLowerCase()).find((s) => reg && registrableDomain(s) === reg && !hostBlocked(s, settings.blockedDomains));
    if (!site) continue;
    let g = near.find((n) => n.site === site);
    if (!g) near.push((g = { site, usernames: [] }));
    if (!g.usernames.some((u) => same(u, l.username))) g.usernames.push(l.username);
  }
  if (near.length) out.near = near;
  // only hosts the agent could be served on anyway: never a blocked or dev host, and on the allowlist unless every-site is on.
  // its own budget, so a caller looping on misses cannot keep Apple's helper busy
  const probe = typoHosts(host).filter((h) => !hostBlocked(h, settings.blockedDomains) && !deps.isLocalDevHost(h) && (everySite || hostAllowed(h, settings.agentAllowlist)));
  if (deps.probeLoginHosts && probe.length && (deps.probeLimiter || probeLimiter).take(now)) {
    try {
      const hits = await deps.probeLoginHosts(tab.id, probe);
      if (Array.isArray(hits) && hits.length) out.nearSites = hits.filter((h) => typeof h === "string");
    } catch {}
  }
  return out;
}

/**
 * @param {string} error
 * @param {Record<string, unknown>} [extra]
 */
const fail = (error, extra) => ({ ok: false, error, ...extra });

// wrong codes in a row, kept in session storage so a worker restart does not reset the lockout
async function pinState() {
  try {
    const o = await chrome.storage.session.get(PIN_FAILS_KEY);
    const l = await chrome.storage.session.get(PIN_LOCK_UNTIL_KEY);
    return { fails: Number(o[PIN_FAILS_KEY]) || 0, lockUntil: Number(l[PIN_LOCK_UNTIL_KEY]) || 0 };
  } catch {
    return { fails: 0, lockUntil: 0 };
  }
}
/**
 * @param {number} n
 * @param {number} [lockUntil]
 */
async function setPinFails(n, lockUntil = 0) {
  try {
    await chrome.storage.session.set({ [PIN_FAILS_KEY]: n, [PIN_LOCK_UNTIL_KEY]: lockUntil });
  } catch {}
}
/**
 * @param {number} now
 */
async function isPinLocked(now) {
  const { fails, lockUntil } = await pinState();
  return fails >= PIN_FAILS_MAX && (lockUntil === 0 || now < lockUntil);
}
/**
 * @param {number} now
 */
async function recordPinFail(now) {
  const { fails } = await pinState();
  const next = fails + 1;
  await setPinFails(next, next >= PIN_FAILS_MAX ? now + PIN_LOCKOUT_MS : 0);
}

// pairing from another device: no tab, no host. the pin is never logged or echoed
/**
 * @param {string} op
 * @param {any} msg
 * @param {AgentDeps} deps
 * @param {number} now
 */
async function pair(op, msg, deps, now) {
  if (!deps.pairStart || !deps.pairPin) return fail("fill_failed");
  try {
    if (op === "pair_start") {
      if (deps.client.ready) return { ok: true, state: "paired" };
      if (await isPinLocked(now)) return fail("locked");
      await setPinFails(0, 0);
      await deps.pairStart({ ifNeeded: true });
      return { ok: true, state: "needs_pin" };
    }
    if (typeof msg.pin !== "string" || !/^\d{6}$/.test(msg.pin)) return fail("bad_pin");
    if (await isPinLocked(now)) return fail("locked");
    const r = await deps.pairPin(msg.pin);
    if (r?.ok) {
      await setPinFails(0, 0);
      return { ok: true, state: "paired" };
    }
    await recordPinFail(now);
    return fail("wrong_pin");
  } catch {
    return fail("fill_failed");
  }
}

// unlock: pair a locked store without a person. the pairing code goes from the relay's reader into pairPin and nowhere else:
// not into a reply, the Activity list, storage or a log
/**
 * @param {AgentDeps} deps
 * @param {ReturnType<typeof createLimiter>} limiter
 * @param {number} now
 * @param {(reply: any, extra?: Record<string, unknown>) => any} done
 */
async function unlock(deps, limiter, now, done) {
  if (!(await deps.codeReaderOn?.())) return done(fail("not_allowed", { reason: "code_reader_off" }));
  const platform = await deps.platform?.();
  if (platform !== "win" && platform !== "mac") return done(fail("not_allowed", { reason: "mac_only" }));
  if (!deps.pairStart || !deps.pairPin) return done(fail("fill_failed"));
  if (deps.client.ready) return done({ ok: true, state: "paired" });
  if (await isPinLocked(now)) return done(fail("locked"));
  if (!limiter.take(now, "unlock", UNLOCK_RATE_MAX)) return done(fail("rate_limited"));
  try {
    // always a fresh code: an earlier one may still be valid while its window was already closed, and then nothing would show to read
    await deps.pairStart({ ifNeeded: false });
    const r = await deps.readCode?.("pin");
    if (!r?.ok) {
      const e = r?.error || "reader_failed";
      if (e === "code_reader_off") return done(fail("not_allowed", { reason: e }));
      if (e === "mac_only") return done(fail("not_allowed", { reason: e }));
      if (e === "reader_permission") return done(fail("needs_user", { reason: e }));
      if (["busy", "no_prompt", "reader_missing"].includes(e)) return done(fail(e));
      return done(fail("reader_failed"));
    }
    if (typeof r.code !== "string" || !/^\d{6}$/.test(r.code)) return done(fail("reader_failed"));
    if (!(await deps.codeReaderOn?.())) return done(fail("not_allowed", { reason: "code_reader_off" }));
    const p = await deps.pairPin(r.code);
    if (p?.ok) {
      await setPinFails(0, 0);
      return done({ ok: true, state: "paired" });
    }
    await recordPinFail(now);
    return done(fail("wrong_pin"));
  } catch {
    return done(fail("reader_failed"));
  }
}

// the code never leaves this function: it goes from the reader to the probed field and nowhere else
/**
 * @param {any} msg
 * @param {AgentDeps} deps
 * @param {ReturnType<typeof createLimiter>} limiter
 * @param {number} now
 * @param {any} settings
 * @param {{ host: string, username: string }} base
 * @param {(reply: any, extra?: Record<string, unknown>) => any} done
 */
async function verifyCode(msg, deps, limiter, now, settings, base, done) {
  if (!(await deps.codeReaderOn?.())) return done(fail("not_allowed", { reason: "code_reader_off" }));
  const platform = await deps.platform?.();
  if (platform !== "mac" && platform !== "win") return done(fail("not_allowed", { reason: "mac_only" }));
  if (msg.url != null) return done(fail("bad_request"));
  /** @type {any} */
  let tab = null;
  try {
    tab = await deps.getTab(Number(msg.tabId));
  } catch {}
  if (!tab || !tab.url || tab.id == null) return done(fail("no_tab"));
  const host = deps.hostnameOf(tab.url);
  base.host = host;
  if (msg.site != null) {
    const want = hostOfSite(msg.site);
    if (!host || !want || !onSiteOrSubdomain(host, want)) return done(fail("not_allowed", { reason: "site_mismatch" }));
  }
  if (!host || hostBlocked(host, settings.blockedDomains)) return done(fail("not_allowed"));
  const apple = isCodeHost(host);
  if (apple) {
    // Apple's own prompt reader: allowlist only, the every-site path never applies here
    if (!hostAllowed(host, settings.agentAllowlist) || !(await deps.isFillUrlAllowed(tab.url))) return done(fail("not_allowed"));
  } else if (hostAllowed(host, settings.agentAllowlist)) {
    if (!(await deps.isFillUrlAllowed(tab.url))) return done(fail("not_allowed"));
  } else if (settings.agentAllowAll === true && /^https:\/\//i.test(tab.url) && !deps.isLocalDevHost(host)) {
    if (!(await deps.isFillUrlAllowed(tab.url))) return done(fail("not_allowed"));
  } else {
    return done(fail("not_allowed"));
  }
  if (!limiter.peek(now, "verify_code", CODE_RATE_MAX)) return done(fail("rate_limited"));
  // other sites: the top frame only, on the tab's own host
  const frames = apple ? (await deps.codeFrames?.(tab)) || [] : [{ frameId: 0, host }];
  const frame = await deps.probeCodeField?.(tab.id, frames);
  if (!frame) return done(fail("no_field"));
  if (!limiter.take(now, "verify_code", CODE_RATE_MAX)) return done(fail("rate_limited"));
  if (!apple) return verifyVaultCode(msg, deps, tab, frame, host, done);
  try {
    const r = await deps.readCode?.();
    if (!r?.ok) {
      const e = r?.error || "reader_failed";
      if (e === "code_reader_off" || e === "mac_only" || e === "not_apple_site" || e === "site_mismatch") return done(fail("not_allowed", { reason: e }));
      if (e === "reader_permission") return done(fail("needs_user", { reason: "reader_permission" }));
      if (["busy", "no_prompt", "several_prompts", "not_configured", "reader_missing"].includes(e)) return done(fail(e));
      return done(fail("reader_failed"));
    }
    if (typeof r.code !== "string" || !/^\d{6}$/.test(r.code)) return done(fail("reader_failed"));
    if (!(await deps.codeReaderOn?.())) return done(fail("not_allowed", { reason: "code_reader_off" }));
    const filled = await deps.fillCode?.(tab.id, frame, r.code);
    deps.notifyCode?.(host, !!filled);
    if (!filled) return done(fail("fill_failed"));
    return done({ ok: true, domain: host, filled: true });
  } catch {
    return done(fail("reader_failed"));
  }
}

// any other site: the one-time code Apple Passwords offers for this tab. readCode (Apple's prompt) is never used here
/**
 * @param {any} msg
 * @param {AgentDeps} deps
 * @param {any} tab
 * @param {{ frameId: number, host: string }} frame
 * @param {string} host
 * @param {(reply: any, extra?: Record<string, unknown>) => any} done
 */
async function verifyVaultCode(msg, deps, tab, frame, host, done) {
  if (!deps.vaultCode) return done(fail("reader_missing"));
  try {
    const r = await deps.vaultCode(tab, frame, typeof msg.username === "string" ? msg.username : undefined);
    if (!r?.ok) {
      const e = r?.error;
      if (e === "no_code") return done(fail("no_code", { hint: NO_CODE_HINT }));
      if (e === "several_codes") return done(fail("several_codes", Array.isArray(r.usernames) ? { usernames: r.usernames } : undefined));
      if (e === "needs_user") return done(fail("needs_user"));
      if (e === "not_apple_site" || e === "code_reader_off" || e === "mac_only" || e === "site_mismatch") return done(fail("not_allowed", { reason: e }));
      return done(fail("reader_failed"));
    }
    if (typeof r.code !== "string" || !/^\d{4,10}$/.test(r.code)) return done(fail("reader_failed"));
    if (!(await deps.codeReaderOn?.())) return done(fail("not_allowed", { reason: "code_reader_off" }));
    const filled = await deps.fillCode?.(tab.id, frame, r.code);
    deps.notifyCode?.(host, !!filled);
    if (!filled) return done(fail("fill_failed"));
    return done({ ok: true, domain: host, filled: true, source: r.source === "messages" ? "messages" : "totp" });
  } catch {
    return done(fail("reader_failed"));
  }
}

// your own sign-in: a code field got focus on an Apple sign-in page. No agent, no allowlist, no log row; every failure is silent
/**
 * @param {{ tab?: { id?: number }, frameId?: number, url?: string, id?: string } | undefined} sender
 * @param {AgentDeps} deps
 * @param {ReturnType<typeof createLimiter>} limiter
 * @param {number} now
 * @returns {Promise<boolean>} true when a code was entered
 */
export async function handleUserCode(sender, deps, limiter, now = Date.now()) {
  if (!sender || sender.tab?.id == null || sender.frameId == null || !sender.url) return false;
  if (!(await deps.codeReaderOn?.())) return false;
  const platform = await deps.platform?.();
  if (platform !== "mac" && platform !== "win") return false;
  let host = "";
  try {
    host = String(deps.hostnameOf(sender.url) || "").toLowerCase();
  } catch {}
  if (!host || !isCodeHost(host) || !/^https:\/\//i.test(sender.url)) return false;
  const settings = await deps.getSettings();
  if (hostBlocked(host, settings.blockedDomains) || !(await deps.isFillUrlAllowed(sender.url))) return false;
  if (!limiter.peek(now, "user_code", CODE_RATE_MAX)) return false;
  const frame = await deps.probeCodeField?.(sender.tab.id, [{ frameId: sender.frameId, host }]);
  if (!frame) return false;
  if (!limiter.take(now, "user_code", CODE_RATE_MAX)) return false;
  try {
    const r = await deps.readCode?.();
    if (!r?.ok || typeof r.code !== "string" || !/^\d{6}$/.test(r.code)) return false;
    if (!(await deps.codeReaderOn?.())) return false;
    const filled = await deps.fillCode?.(sender.tab.id, frame, r.code);
    deps.notifyCode?.(host, !!filled);
    return !!filled;
  } catch {
    return false;
  }
}

// the whole request flow, deps injected so it runs without chrome
/**
 * @param {any} msg request from the native host, any JSON
 * @param {AgentDeps} deps
 * @param {ReturnType<typeof createLimiter>} limiter
 * @param {number} [now]
 * @returns {Promise<any>} a plain reply for status, else { reply, host, username }
 */
export async function handleAgentRequest(msg, deps, limiter, now = Date.now()) {
  const op = msg?.op;
  const settings = await deps.getSettings();
  if (op === "status") {
    return { ok: true, paired: !!deps.client.ready, enabled: !!settings.agentSignIn, allowlist: settings.agentAllowlist || [], allowAll: settings.agentAllowAll === true, save: agentSaveAllowed(settings) };
  }
  const base = { host: "", username: "" };
  /**
   * @param {any} reply
   * @param {Record<string, unknown>} [extra]
   */
  const done = (reply, extra) => Object.assign(base, extra, { reply });
  if (!settings.agentSignIn) return done(fail("not_enabled"));
  if (op === "pair_start" || op === "pair_pin") {
    if (!limiter.take(now)) return done(fail("rate_limited"));
    return done(await pair(op, msg, deps, now));
  }
  if (op === "unlock") return unlock(deps, limiter, now, done);
  if (op === "verify_code") return verifyCode(msg, deps, limiter, now, settings, base, done);
  if (!["logins", "sign_in", "save"].includes(op)) return done(fail("unknown_op"));
  if (op === "save" && !agentSaveAllowed(settings)) return done(fail("not_allowed", { reason: "save_off" }));
  /** @type {string} */
  const saveName = op === "save" && typeof msg.username === "string" ? msg.username.trim() : "";
  if (op === "save" && (!saveName || typeof msg.password !== "string" || !msg.password)) return done(fail("bad_request"));

  // save may name a site by url instead of a tab. both or neither is bad_request, and only save takes a url
  const urlMode = op === "save" && msg.url != null;
  if (op === "save" && (msg.url != null) === (msg.tabId != null)) return done(fail("bad_request"));
  if (op !== "save" && msg.url != null) return done(fail("bad_request"));
  if (urlMode) {
    let parsed = null;
    try {
      parsed = typeof msg.url === "string" ? new URL(msg.url) : null;
    } catch {}
    // a url that parses but is not https falls to the https check below (not_allowed)
    if (!parsed) return done(fail("bad_request"));
  }

  /** @type {{ id?: number, url?: string } | null} */
  let tab = null;
  if (urlMode) tab = { id: undefined, url: msg.url };
  else {
    try {
      tab = await deps.getTab(Number(msg.tabId));
    } catch {}
  }
  if (!tab || !tab.url || (tab.id == null && !urlMode)) return done(fail("no_tab"));
  const host = deps.hostnameOf(tab.url);
  base.host = host;
  // an agent that names its site must be on it
  if (msg.site != null) {
    const want = hostOfSite(msg.site);
    if (!host || !want || !onSiteOrSubdomain(host, want)) return done(fail("not_allowed", { reason: "site_mismatch" }));
  }
  if (!host || hostBlocked(host, settings.blockedDomains)) return done(fail("not_allowed"));
  // every-site: the setting is on, https only, never a dev host. what it fills is limited to logins saved for this host
  let everySite = false;
  if (op === "save") {
    // the setting is the gate, so no allowlist. https only, never a dev host
    if (!/^https:\/\//i.test(tab.url) || deps.isLocalDevHost(host)) return done(fail("not_allowed"));
  } else if (hostAllowed(host, settings.agentAllowlist)) {
    if (!(await deps.isFillUrlAllowed(tab.url))) return done(fail("not_allowed"));
  } else if (settings.agentAllowAll === true && /^https:\/\//i.test(tab.url) && !deps.isLocalDevHost(host)) {
    everySite = true;
  } else {
    return done(fail("not_allowed"));
  }
  if (op !== "logins" && !limiter.take(now)) return done(fail("rate_limited"));
  if (!deps.client.ready) return done(fail("needs_user"));

  try {
    const all = await deps.siteLogins(tab.id, tab.url);
    const found = everySite ? all.filter((l) => loginSavedFor(host, l.saved)) : all;
    const logins = deps.uniqueByUsername(found);
    const names = logins.map((l) => l.username);
    if (op === "save") {
      base.username = saveName;
      // add-only: an existing login is never touched
      if (names.some((n) => same(n, saveName))) return done(fail("exists"));
      if (!deps.saveLogin) return done(fail("fill_failed"));
      await deps.saveLogin(tab.id, tab.url, saveName, msg.password);
      deps.notifySaved?.(host, saveName);
      return done({ ok: true, domain: host, username: saveName });
    }
    if (op === "logins") {
      if (names.length) return done({ ok: true, domain: host, usernames: names });
      return done({ ok: true, domain: host, usernames: names, ...(await missInfo(host, tab, all, found, deps, settings, everySite, now)) });
    }

    if (op === "sign_in") {
      if (!names.length) return done(fail("no_login", await missInfo(host, tab, all, found, deps, settings, everySite, now)));
      // a page that shows a fixed account (a password-only step) only gets that account's password
      let fixedName = "";
      try {
        const page = deps.pageUsername ? await deps.pageUsername(tab) : null;
        if (page?.fixed === true && typeof page.username === "string") fixedName = page.username.trim().slice(0, 320);
      } catch {}
      let username = msg.username;
      if (username == null || username === "") {
        const pool = fixedName ? names.filter((n) => usernameMatchesPage(n, fixedName)) : names;
        if (!pool.length) return done(fail("username_mismatch", { usernames: names }));
        if (pool.length > 1) return done(fail("choose_login", { usernames: pool }));
        username = pool[0];
      } else {
        const hit = names.find((n) => same(n, username));
        if (!hit) return done(fail("no_login", { usernames: names, ...(await missInfo(host, tab, all, found, deps, settings, everySite, now)) }));
        if (fixedName && !usernameMatchesPage(hit, fixedName)) return done(fail("username_mismatch", { usernames: names }));
        username = hit;
      }
      base.username = username;
      const r = await deps.fillLoginOnTab(tab, username, everySite ? { savedOnly: true } : { frameAllowlist: settings.agentAllowlist });
      if (!r?.filled) return done(fail(r?.reason || "fill_failed"));
      return done({ ok: true, domain: host, username: r.username || username }, { username: r.username || username });
    }
  } catch {
    // a refused or timed-out read is the Touch ID case
    return done(fail("needs_user"));
  }
}

/**
 * @param {Record<string, unknown>} entry
 */
async function appendLog(entry) {
  try {
    const o = await chrome.storage.session.get(LOG_KEY);
    const list = Array.isArray(o[LOG_KEY]) ? o[LOG_KEY] : [];
    list.push(entry);
    await chrome.storage.session.set({ [LOG_KEY]: list.slice(-LOG_MAX) });
  } catch {}
}

/**
 * A relay tells the extension whether it owns the endpoint ("active") or waits behind another browser ("standby").
 * @param {any} m
 * @returns {"active" | "standby" | "code" | null}
 */
export function relayEvent(m) {
  if (!m || typeof m !== "object" || "id" in m) return null;
  if (m.event === "code") return "code";
  return m.event === "active" || m.event === "standby" ? m.event : null;
}

/**
 * @param {string | null} state
 */
const setRelay = (state) => {
  try {
    if (state) chrome.storage.session.set({ agentRelay: state });
    else chrome.storage.session.remove("agentRelay");
  } catch {}
};

/**
 * @param {AgentDeps} deps
 * @returns {{ userCode: (sender: chrome.runtime.MessageSender) => Promise<void>, autoUnlock: () => Promise<any> }}
 */
export function initAgent(deps) {
  // the log used to live in local storage; it is session-only now, so drop any old copy
  try {
    chrome.storage.local.remove(LOG_KEY).catch(() => {});
  } catch {}
  const limiter = createLimiter();
  /** @type {chrome.runtime.Port | null} */
  let port = null;
  // the helper says on active/standby whether it can read codes (an older helper does not)
  let relayCode = false;
  // an older relay ignores kind and would press Allow on a code prompt: only a relay that says pin:true gets a pin read
  let relayPin = false;
  /** @type {{ rid: string, resolve: (r: { ok: boolean, code?: string, error?: string }) => void, timer: ReturnType<typeof setTimeout> } | null} */
  let codeRead = null;

  /**
   * @param {{ ok: boolean, code?: string, error?: string }} r
   */
  function finishRead(r) {
    const c = codeRead;
    if (!c) return;
    codeRead = null;
    clearTimeout(c.timer);
    c.resolve(r);
  }

  /** @returns {Promise<{ ok: boolean, code?: string, error?: string }>} */
  function readCode(/** @type {"pin" | undefined} */ kind) {
    if (codeRead) return Promise.resolve({ ok: false, error: "busy" });
    if (kind === "pin" && !relayPin) return Promise.resolve({ ok: false, error: "reader_missing" });
    if (!port || !relayCode) return Promise.resolve({ ok: false, error: port ? "reader_missing" : "reader_failed" });
    const p = port;
    return new Promise((resolve) => {
      const rid = crypto.randomUUID();
      const timer = setTimeout(() => finishRead({ ok: false, error: "reader_failed" }), kind === "pin" ? 40000 : 85000);
      codeRead = { rid, resolve, timer };
      try {
        p.postMessage(kind === "pin" ? { cmd: "read_code", rid, kind } : { cmd: "read_code", rid });
      } catch {
        finishRead({ ok: false, error: "reader_failed" });
      }
    });
  }
  /** @type {ReturnType<typeof setTimeout> | undefined} */
  let timer;
  let delay = 1000;
  let loaded = false;

  async function loadLimiter() {
    if (loaded) return;
    loaded = true;
    try {
      const o = await chrome.storage.session.get("agentHits");
      limiter.load(o.agentHits);
    } catch {}
  }
  const saveLimiter = () => {
    try {
      chrome.storage.session.set({ agentHits: limiter.dump() });
    } catch {}
  };

  /**
   * @param {chrome.runtime.MessageSender} sender
   */
  async function userCode(sender) {
    await loadLimiter();
    try {
      await handleUserCode(sender, { ...deps, readCode }, limiter);
    } catch {}
    saveLimiter();
  }

  // the popup's Unlock: run the same reader-driven pairing the agent op does, gated on the code-reader
  // opt-in inside unlock(). returns only ok/error; the code stays in this worker, same as the agent path.
  async function autoUnlock() {
    await loadLimiter();
    /** @type {any} */
    let out;
    try {
      out = await unlock({ ...deps, readCode }, limiter, Date.now(), (reply) => reply);
    } catch {
      out = fail("reader_failed");
    }
    saveLimiter();
    return out;
  }

  /**
   * @param {chrome.runtime.Port} p
   * @param {any} msg
   */
  async function onRequest(p, msg) {
    const id = msg?.id;
    await loadLimiter();
    /** @type {any} */
    let out;
    try {
      out = await handleAgentRequest(msg, { ...deps, readCode }, limiter);
    } catch {
      out = { reply: fail("fill_failed"), host: "", username: "" };
    }
    saveLimiter();
    // status returns a plain reply, the rest wrap one with log fields
    const reply = out.reply ? out.reply : out;
    const safe = sanitizeReply({ ...reply, id });
    try {
      p.postMessage(safe);
    } catch {}
    if (msg?.op !== "status") {
      appendLog(logEntry(msg, out, safe));
    }
  }

  function connect() {
    if (port) return;
    try {
      const p = chrome.runtime.connectNative(HOST);
      port = p;
      p.onMessage.addListener((m) => {
        const ev = relayEvent(m);
        if (ev === "code") {
          // only the read in flight; any other code event is dropped
          if (codeRead && m.rid === codeRead.rid) finishRead({ ok: m.ok === true, code: m.code, error: m.error });
        } else if (ev) {
          relayCode = m.code === true;
          relayPin = m.pin === true;
          setRelay(ev);
        } else onRequest(p, m);
      });
      p.onDisconnect.addListener(() => {
        void chrome.runtime.lastError;
        finishRead({ ok: false, error: "reader_failed" });
        if (port === p) {
          port = null;
          setRelay(null);
        }
        schedule();
      });
      // a connection that lasted resets the backoff
      setTimeout(() => {
        if (port === p) delay = 1000;
      }, 5000);
    } catch {
      port = null;
      schedule();
    }
  }

  function schedule() {
    clearTimeout(timer);
    timer = setTimeout(sync, delay);
    delay = Math.min(delay * 2, 60000);
  }

  async function sync() {
    const on = !!(await getSettings()).agentSignIn || !!(await deps.codeReaderOn?.().catch(() => false));
    if (!on) {
      clearTimeout(timer);
      delay = 1000;
      if (port) {
        const p = port;
        port = null;
        try {
          p.disconnect();
        } catch {}
      }
      return;
    }
    connect();
  }

  chrome.storage?.onChanged.addListener((changes, area) => {
    if (area === "local" && changes.agentCodeReader && changes.agentCodeReader.newValue !== true && codeRead) {
      try {
        port?.postMessage({ cmd: "cancel_code", rid: codeRead.rid });
      } catch {}
      finishRead({ ok: false, error: "code_reader_off" });
    }
    if ((area === SETTINGS_AREA && changes.agentSignIn) || (area === "local" && changes.agentCodeReader)) {
      delay = 1000;
      sync();
    }
  });
  sync();
  return { userCode, autoUnlock };
}
