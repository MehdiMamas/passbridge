import { Clock, createElement } from "lucide";
import { AutoFillConstants } from "./autofill/hints.ts";
import { generateAlphanumericPassword, generateApplePassword } from "./password-generate.js";
import { isBareCodeOtp } from "./otp-field.js";
import { hideTotpBar, installQrPage, qrImageRect, showTotpBar } from "./qr-page.js";
import { SETTINGS_AREA, SETTINGS_DEFAULTS, colorSchemeFor, hostBlocked } from "./settings.js";
import { invalidateLocale, resolveLocale, t } from "./i18n/runtime.js";
import { orderByPageUsername, usernameMatchesPage } from "./session/username-match.js";
import { newPasswordContext } from "./save-target.js";
import { createLifecycle } from "./reload-recovery.js";
import { REPORT_FRAME_HTML_MAX, scrubAttr, scrubTree, scrubUrl } from "./report-scrub.js";

// a bare "login" names the whole form (login-password, login-2fa), so it is not a strong username signal
const UPSTREAM_USER = new Set(
  [...AutoFillConstants.UnambiguousUsernameFieldNames, ...AutoFillConstants.EmailFieldNames].map((name) => name.toLowerCase()),
);

function hitsUpstreamName(/** @type {HTMLInputElement} */ el) {
  const raw = `${el.name || ""} ${el.id || ""}`.toLowerCase().replace(/[_-]+/g, " ");
  return raw.split(/\s+/).some((token) => token && UPSTREAM_USER.has(token));
}

// OTP inputs are never fillable login fields, that misclassification is apple's balloon-on-every-OTP bug

// inline menus and codes follow the UI language; t() falls back to en until this lands
void resolveLocale();
chrome.storage.onChanged.addListener((changes, area) => {
  if (area === SETTINGS_AREA && changes.uiLanguage) {
    invalidateLocale();
    void resolveLocale();
  }
});

// dispatches the replaced event, so an older copy on this page removes its UI
const life = createLifecycle();
const listen = life.listen;
// runtime calls fail with "context invalidated" after a reload, which ends this copy
const gone = (/** @type {Event} */ e) => { life.noteError(e); };
life.onTeardown(() => {
  removeSuggestion();
  removeIcon();
  hideSaveBar();
  hideTotpBar();
});
// chrome event listeners also have to go, a newer copy would answer the same message twice
function onChrome(/** @type {{ addListener(fn: any): void, removeListener(fn: any): void }} */ event, /** @type {(...args: any[]) => any} */ fn) {
  event.addListener(fn);
  life.onTeardown(() => event.removeListener(fn));
}

let pbSettings = { ...SETTINGS_DEFAULTS };
// page-load fill waits on this, the defaults would say autofill is off
/** @type {(value?: unknown) => void} */
let markSettingsLoaded = () => {};
const pbSettingsLoaded = new Promise((resolve) => (markSettingsLoaded = resolve));
// blocked, or the inline menu turned off, means nothing opens or fills by itself
function autoUiAllowed() {
  return pbSettings.inlineMenuVisibility !== "off" && !hostBlocked(location.hostname, pbSettings.blockedDomains);
}
try {
  chrome.storage?.[SETTINGS_AREA]?.get(SETTINGS_DEFAULTS, (o) => {
    if (!chrome.runtime.lastError && o) pbSettings = { ...SETTINGS_DEFAULTS, ...o };
    markSettingsLoaded();
  });
  onChrome(chrome.storage.onChanged, (/** @type {Record<string, chrome.storage.StorageChange>} */ ch, /** @type {string} */ area) => {
    if (area !== SETTINGS_AREA) return;
    for (const [k, v] of Object.entries(ch)) {
      if (k in SETTINGS_DEFAULTS) /** @type {Record<string, any>} */ (pbSettings)[k] = v.newValue; // storage values are untyped
    }
  });
} catch {
  markSettingsLoaded();
}

const OTP_AUTOCOMPLETE = /one-time-code/i;
const OTP_HINT = /\btotp|\b(otp|one[\s-]?time|verification|2fa|mfa|sms[\s-]?code|auth[\s-]?code|security[\s-]?code|passcode)\b/i;
// Okta names its password input credentials.passcode; a type=password field that says "password" is the password
const PASSWORD_LABEL = /passw|pwd/i;
const ONE_TIME_PASSWORD = /one[\s-]?time[\s-]?pass(?:word|code)?|\botp\b/gi;

function attrBlob(/** @type {HTMLInputElement} */ el) {
  // snapchat's web login leaves the input bare and labels it via <label>/aria-labelledby
  let labelText = "";
  try {
    if (el.labels?.length) labelText = Array.from(el.labels, (l) => l.textContent).join(" ");
    const lb = el.getAttribute("aria-labelledby");
    if (lb) {
      labelText += " " + lb.split(/\s+/).map((/** @type {string} */ id) => el.ownerDocument.getElementById(id)?.textContent || "").join(" ");
    }
  } catch {}
  return [el.name, el.id, el.getAttribute("aria-label"), el.placeholder, el.getAttribute("autocomplete"), labelText]
    .filter(Boolean)
    .join(" ");
}

// a bare "code" text field counts when the form around it talks about two-factor or a verification code
function isBareCodeField(/** @type {HTMLInputElement} */ el) {
  if (!(el instanceof HTMLInputElement) || !/^(text|tel|number|)$/i.test(el.type)) return false;
  try {
    const names = [el.name, el.id, el.getAttribute("aria-label"), el.placeholder];
    if (el.labels?.length) names.push(...Array.from(el.labels, (l) => l.textContent));
    return isBareCodeOtp(names, (el.form || el.parentElement?.parentElement)?.textContent);
  } catch {
    return false;
  }
}

function isOtpField(/** @type {HTMLInputElement} */ el) {
  const ac = el.getAttribute("autocomplete") || "";
  if (OTP_AUTOCOMPLETE.test(ac)) return true;
  const max = parseInt(el.getAttribute("maxlength") || "0", 10);
  if (el.inputMode === "numeric" && max === 1) return true;
  const hint = attrBlob(el);
  if (OTP_HINT.test(hint) && !(isPasswordField(el) && PASSWORD_LABEL.test(hint.replace(ONE_TIME_PASSWORD, "")))) return true;
  return isBareCodeField(el);
}

function isPasswordField(/** @type {HTMLInputElement} */ el) {
  return el instanceof HTMLInputElement && el.type === "password";
}

// a show-password toggle flips type to text at submit, which hid these from the collector
const everPassword = new WeakSet();

function isPasswordish(/** @type {HTMLInputElement} */ el) {
  if (!(el instanceof HTMLInputElement)) return false;
  if (el.type === "password") return true;
  if (everPassword.has(el)) return true;
  const t = (el.type || "text").toLowerCase();
  if (!["text", ""].includes(t)) return false;
  const ac = (el.getAttribute("autocomplete") || "").toLowerCase();
  if (ac.includes("password")) return true;
  return /passw|pwd/i.test(attrBlob(el));
}

const NONLOGIN_HINT =
  /\b(search|find|filter|query|lookup|tag|tags|mention|comment|reply|message|chat|post|caption|note|subject|topic|recipient|address|street|city|state|zip|postal|country|first[\s-]?name|last[\s-]?name|full[\s-]?name|company|title|url|website|coupon|promo|voucher|gift[\s-]?card|amount|quantity|qty|price|card[\s-]?number|cvv|cvc|expiry|account[\s-]?(?:number|no|holder)|routing|iban|invoice|order|tracking|keyword)\b/i;

function isSearchOrComboField(/** @type {HTMLInputElement} */ el) {
  const role = (el.getAttribute("role") || "").toLowerCase();
  if (role === "searchbox" || role === "combobox") return true;
  if ((el.type || "").toLowerCase() === "search") return true;
  if ((el.getAttribute("enterkeyhint") || "").toLowerCase() === "search") return true;
  const aac = (el.getAttribute("aria-autocomplete") || "").toLowerCase();
  if (aac === "list" || aac === "both" || aac === "inline") return true;
  return false;
}

function pageHasVisiblePassword(/** @type {HTMLInputElement} */ field) {
  if (Array.from(/** @type {NodeListOf<HTMLInputElement>} */ (document.querySelectorAll('input[type="password"]'))).some(isVisible)) return true;
  const root = /** @type {Document | ShadowRoot | undefined} */ (field?.getRootNode?.());
  if (root && root !== document && root.querySelectorAll) {
    return Array.from(/** @type {NodeListOf<HTMLInputElement>} */ (root.querySelectorAll('input[type="password"]'))).some(isVisible);
  }
  return false;
}

// no \b: word boundaries do not work for CJK text
const CJK_IDENTITY = /邮箱|郵箱|电子邮件|電子郵件|手机|手機|账号|帳號|账户|帳戶|用户名|使用者名稱|登录名|登入|メール|ユーザー|アカウント|이메일|아이디|사용자/;

function hasStrongIdentitySignal(/** @type {HTMLInputElement} */ el) {
  const t = (el.type || "text").toLowerCase();
  const ac = (el.getAttribute("autocomplete") || "").toLowerCase();
  // wells fargo and nintendo mark their username box autocomplete=webauthn
  if (ac.includes("username") || ac.includes("email") || ac.includes("webauthn")) return true;
  if (hitsUpstreamName(el)) return true;
  if (t === "email") return true;
  const blob = attrBlob(el);
  if (CJK_IDENTITY.test(blob)) return true;
  return /\b(e[\s-]?mail|sign[\s-]?in[\s-]?id|log[\s-]?in[\s-]?id|user[\s-]?id|username|passkey)\b/i.test(blob);
}

const LOGINISH = /log[\s_-]?in|sign[\s_-]?in|auth|session|sso|oauth|account|idp|passport/i;

// gates the two-step case where no password field exists yet
function loginishContext(/** @type {HTMLInputElement} */ el) {
  if (LOGINISH.test(location.hostname + location.pathname)) return true;
  const form = el.form;
  if (form && LOGINISH.test(form.getAttribute("action") || "")) return true;
  const scope = form || document;
  return Array.from(/** @type {NodeListOf<HTMLInputElement>} */ (scope.querySelectorAll("button, input[type=submit]"))).some((b) => {
    const label = b.textContent || b.value || "";
    if (/\b(payment|shipping|checkout|address|guest|receipt)\b/i.test(label)) return false;
    return /\b(sign[\s-]?in|log[\s-]?in|continue|next)\b/i.test(label);
  });
}

// id-number logins (giris.turkiye.gov.tr, 11-digit T.C. Kimlik No) use type=number next to a password field
const NUMERIC_ID_HINT = /\b(tckn?|tc[\s_-]?kimlik|kimlik|identity|national[\s-]?id|id[\s_-]?(?:no|number|num)|user|username|login|member|customer|client)/i;

function isNumericIdField(/** @type {HTMLInputElement} */ el) {
  const max = parseInt(el.getAttribute("maxlength") || "0", 10);
  if (max === 1) return false;
  const form = el.form;
  if (!form) return false;
  const pass = Array.from(form.querySelectorAll("input")).filter((i) => isPasswordField(i) && isVisible(i));
  if (!pass.length) return false;
  const blob = attrBlob(el);
  if (NONLOGIN_HINT.test(blob)) return false;
  if (NUMERIC_ID_HINT.test(blob)) return true;
  // otherwise only the visible input right before the password field counts
  return isRightBeforePassword(el);
}

// the visible input right before the first visible password in the same form
function isRightBeforePassword(/** @type {HTMLInputElement} */ el) {
  /** @type {HTMLElement | null} */
  let scope = el.form;
  if (!scope) {
    // no <form> (Ant Design logins): nearest ancestor holding el and a visible password
    let up = el.parentElement;
    for (let n = 0; up && n < 6; n++, up = up.parentElement) {
      if (Array.from(up.querySelectorAll("input")).some((i) => isPasswordField(i) && isVisible(i))) {
        scope = up;
        break;
      }
    }
  }
  if (!scope) return false;
  const inputs = Array.from(scope.querySelectorAll("input")).filter((i) => i.type !== "hidden" && isVisible(i));
  const pass = inputs.find(isPasswordField);
  if (!pass) return false;
  const at = inputs.indexOf(pass);
  return at > 0 && inputs[at - 1] === el;
}

function isUsernameField(/** @type {HTMLInputElement} */ el) {
  if (!(el instanceof HTMLInputElement)) return false;
  if (isOtpField(el)) return false;
  if (isSearchOrComboField(el)) return false;
  const t = (el.type || "text").toLowerCase();
  if (t === "number") return isNumericIdField(el);
  if (!["text", "email", "tel", ""].includes(t)) return false;

  // "E-mail address" contains "address", which NONLOGIN_HINT would reject (nintendo)
  if (hasStrongIdentitySignal(el)) return true;

  const blob = attrBlob(el);
  if (NONLOGIN_HINT.test(blob)) return false;
  if (/\b(user|login|signin|sign[\s-]?in|loginid)\b/i.test(blob)) return true;
  // a box with no non-login hint right before the password (bestproxy.com/login, CJK-only labels)
  return isRightBeforePassword(el);
}

let fillStyleInjected = false;
function ensureFillStyle() {
  if (fillStyleInjected) return;
  fillStyleInjected = true;
  const st = document.createElement("style");
  st.textContent = "@keyframes pb-fill{from{background-color:rgba(10,132,255,0.28)}to{background-color:transparent}} .pb-fill-flash{animation:pb-fill 200ms ease-out}";
  (document.head || document.documentElement).appendChild(st);
}

// native setter plus the Bitwarden insert sequence: click, focus, key events, value, input, change
function setValue(/** @type {HTMLInputElement} */ el, /** @type {string} */ value) {
  ensureFillStyle();
  const proto = el instanceof HTMLInputElement ? HTMLInputElement.prototype : HTMLTextAreaElement.prototype;
  const setter = Object.getOwnPropertyDescriptor(proto, "value")?.set;
  const write = (/** @type {string} */ v) => {
    if (setter) setter.call(el, v);
    else el.value = v;
  };
  try { el.click(); } catch {}
  el.focus();
  const before = el.value;
  el.dispatchEvent(new KeyboardEvent("keydown", { bubbles: true }));
  el.dispatchEvent(new KeyboardEvent("keyup", { bubbles: true }));
  if (el.value !== before) write(before);
  write(value);
  el.dispatchEvent(new KeyboardEvent("keydown", { bubbles: true }));
  el.dispatchEvent(new KeyboardEvent("keyup", { bubbles: true }));
  el.dispatchEvent(new Event("input", { bubbles: true }));
  el.dispatchEvent(new Event("change", { bubbles: true }));
  if (pbSettings.showAnimations !== false) {
    el.classList.add("pb-fill-flash");
    setTimeout(() => el.classList.remove("pb-fill-flash"), 200);
  }
}

function isVisible(/** @type {HTMLElement} */ el) {
  if (!el.isConnected) return false;
  if (el.offsetParent === null && getComputedStyle(el).position !== "fixed") return false;
  const r = el.getBoundingClientRect();
  if (r.width < 4 || r.height < 4) return false;
  const s = getComputedStyle(el);
  if (s.visibility === "hidden" || s.display === "none" || parseFloat(s.opacity) < 0.1) return false;
  return true;
}

// hidden/manager-only fields are fine, block the clickjacking shapes (1px, opacity:0, offscreen)
function isFillable(/** @type {HTMLInputElement} */ el) {
  if (!el.isConnected) return false;
  const s = getComputedStyle(el);

  if (s.display === "none" || s.visibility === "hidden" || s.visibility === "collapse") return true;
  if (el.offsetParent === null && s.position !== "fixed") return true;

  const r = el.getBoundingClientRect();
  if (r.width < 4 || r.height < 4) return false;
  if (parseFloat(s.opacity) < 0.1) return false;
  const vw = window.innerWidth || document.documentElement.clientWidth;
  const vh = window.innerHeight || document.documentElement.clientHeight;
  if (r.right <= 0 || r.bottom <= 0 || r.left >= vw || r.top >= vh) {
    // below the fold is legit, only far-offscreen exfil coords are hostile
    if (r.left < -1000 || r.top < -1000 || r.left > vw + 5000) return false;
  }
  return true;
}

function fillableInputs(/** @type {HTMLInputElement | null | undefined} */ anchor) {
  const pool = new Set(document.querySelectorAll("input"));
  const root = /** @type {Document | ShadowRoot | undefined} */ (anchor?.getRootNode?.());
  if (root && root !== document && root.querySelectorAll) {
    for (const i of root.querySelectorAll("input")) pool.add(i);
  }
  return Array.from(pool).filter(isFillable);
}

function hasFillTarget(/** @type {HTMLInputElement | null | undefined} */ anchor) {
  return fillableInputs(anchor).some((i) => isPasswordField(i) || isUsernameField(i));
}

// focus moves through the fields while filling, which must not open the menu again
let credFilling = false;

async function fillCredentials(/** @type {string} */ username, /** @type {string} */ password, /** @type {HTMLInputElement | null | undefined} */ anchor) {
  credFilling = true;
  try {
    return await fillCredentialsNow(username, password, anchor);
  } finally {
    setTimeout(() => { credFilling = false; }, 0);
  }
}

async function fillCredentialsNow(/** @type {string} */ username, /** @type {string} */ password, /** @type {HTMLInputElement | null | undefined} */ anchor) {
  const inputs = fillableInputs(anchor);
  let passwords = inputs.filter(isPasswordField);
  let usernames = inputs.filter(isUsernameField);

  const anchorForm = anchor && anchor.form;
  if (anchorForm) {
    const pwInForm = passwords.filter((p) => p.form === anchorForm);
    const userInForm = usernames.filter((u) => u.form === anchorForm);
    if (pwInForm.length) passwords = pwInForm;
    if (userInForm.length) usernames = userInForm;
  }
  // a hidden decoy password beside a visible one never takes the fill
  const visiblePw = passwords.filter(isVisible);
  if (visiblePw.length) passwords = visiblePw;

  let firstPw = passwords[0];
  if (anchor && passwords.length > 1) {
    firstPw = passwords
      .map((p) => ({ p, d: Math.abs(domDistance(anchor, p)) }))
      .sort((a, b) => a.d - b.d)[0].p;
  }

  /** @type {HTMLInputElement | null} */
  let userTarget = null;
  if (username) {
    if (anchor && isUsernameField(anchor)) userTarget = anchor;
    else if (usernames.length) {
      userTarget = usernames[0];
      if (firstPw) {
        const before = usernames.filter((u) => u.compareDocumentPosition(firstPw) & Node.DOCUMENT_POSITION_FOLLOWING);
        if (before.length) userTarget = before[before.length - 1];
      }
    }
  }

  let filled = false;
  if (userTarget) {
    setValue(userTarget, username);
    filled = true;
  }
  if (password && firstPw) {
    if (filled) await new Promise((r) => setTimeout(r, 20));
    setValue(firstPw, password);
    everPassword.add(firstPw);
    filled = true;
  }
  return filled;
}

function domDistance(/** @type {HTMLInputElement} */ a, /** @type {HTMLInputElement} */ b) {
  const all = Array.from(document.querySelectorAll("input"));
  return all.indexOf(a) - all.indexOf(b);
}

async function sha256Hex(/** @type {unknown} */ text) {
  const buf = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(String(text)));
  return Array.from(new Uint8Array(buf), (b) => b.toString(16).padStart(2, "0")).join("");
}

async function passwordsMatch(/** @type {string | undefined} */ hash, /** @type {string} */ password) {
  if (!hash || !password) return false;
  return hash === (await sha256Hex(password));
}

// msg: any, background messages vary per type
onChrome(chrome.runtime.onMessage, (/** @type {any} */ msg, /** @type {chrome.runtime.MessageSender} */ _sender, /** @type {(response?: any) => void} */ sendResponse) => {
  if (msg?.type !== "fill") return false;
  // host must match the origin the background pinned the cred to, so site A's cred never lands on site B
  // the first reply wins, so a frame on another host or with no login fields stays silent
  // and the frame that fills answers. the background treats no answer as no form
  if (msg.expectedHost && location.hostname.toLowerCase() !== msg.expectedHost) return false;
  // every-site agent fill: only frames on the top page's exact origin answer
  if (msg.expectedOrigin && location.origin !== msg.expectedOrigin) return false;
  if (!hasFillTarget(liveField(fillAnchor))) return false;
  fillCredentials(msg.username, msg.password, liveField(fillAnchor)).then(async (filled) => {
    // a submit right after must not re-offer to save this existing login
    if (filled) {
      let passwordHash = "";
      try {
        if (msg.password) passwordHash = await sha256Hex(msg.password);
      } catch {}
      lastAutofill = {
        host: location.hostname,
        username: msg.username,
        passwordHash,
        at: Date.now(),
      };
      sendResponse({ ok: true, filled: true });
      return;
    }
    sendResponse({ ok: true, filled: false, error: "no fields" });
  }).catch((err) => {
    sendResponse({ ok: false, filled: false, error: String(err?.message ?? err) });
  });
  return true;
});

// msg: any, background messages vary per type
onChrome(chrome.runtime.onMessage, (/** @type {any} */ msg, /** @type {chrome.runtime.MessageSender} */ _sender, /** @type {(response?: any) => void} */ sendResponse) => {
  switch (msg?.type) {
    case "collectReport": {
      // every frame answers on its own message, a reply here would reach only the first frame
      let frame;
      try {
        frame = snapshotFrame();
      } catch (e) {
        frame = { url: scrubUrl(location.href), top: window === window.top, error: String(e?.message ?? e) };
      }
      chrome.runtime.sendMessage({ type: "reportFrame", id: msg.id, frame }).catch(gone);
      return false;
    }
    case "otpFieldPresent": {
      if (msg.expectedHost && location.hostname.toLowerCase() !== msg.expectedHost) return false;
      const found = otpTargetField();
      if (!found) return false;
      // remembered so the fill goes to this field only
      probedOtpField = found;
      clearTimeout(probedOtpTimer);
      probedOtpTimer = setTimeout(() => { probedOtpField = null; }, 90000);
      sendResponse({ present: true });
      return true;
    }
    case "fillOtp": {
      if (msg.expectedHost && location.hostname.toLowerCase() !== msg.expectedHost) return false;
      // a frame with no code field stays silent so another frame's answer wins
      let target = otpTargetField();
      if (msg.probed) {
        const probed = probedOtpField;
        probedOtpField = null;
        clearTimeout(probedOtpTimer);
        if (!probed || !probed.isConnected || !isVisible(probed) || probed !== target) return false;
        target = probed;
      }
      if (!target) return false;
      fillOtp(target, msg.code);
      sendResponse({ ok: true, filled: true });
      return true;
    }
    case "oneTimeCodeAvailable": {
      const a = deepActiveElement();
      if (a instanceof HTMLInputElement && isOtpField(a) && isVisible(a) && frameIsSafe() && autoUiAllowed()) {
        buildOneTimeCodeSuggestion(a);
      }
      return false;
    }
    case "shortcut": {
      onShortcut();
      return false;
    }
    case "unlocked": {
      // the popup unlocked while the inline PIN box was up
      if (suggestionEl && typeof lockedResume === "function") lockedResume();
      return false;
    }
    case "showSaveBar": {
      if (window !== window.top) return false;
      showSaveBar(msg);
      sendResponse({ ok: true });
      return true;
    }
    case "hideSaveBar": {
      hideSaveBar();
      return false;
    }
    case "pageUsername": {
      if (window !== window.top) return false;
      const f = anchorPwField(document) || document.querySelector('input[type="password"]');
      sendResponse(f ? pageUsernameInfo(f) : { username: "", fixed: false });
      return true;
    }
    case "qrImageRect": {
      sendResponse({ rect: qrImageRect() });
      return true;
    }
    case "showTotpBar": {
      if (window !== window.top) return false;
      showTotpBar(msg, colorSchemeFor(pbSettings.theme));
      sendResponse({ ok: true });
      return true;
    }
    case "hideTotpBar": {
      hideTotpBar();
      return false;
    }
    case "generatePassword": {
      const clicked = contextField && contextField.isConnected && isPasswordField(contextField) ? contextField : null;
      const field = clicked || anchorPwField(document) || document.querySelector('input[type="password"]');
      if (field instanceof HTMLInputElement) fillGeneratedPassword(field, msg.alnum ? generateAlphanumericPassword() : generateApplePassword());
      return false;
    }
  }
  return false;
});

/** @typedef {HTMLDivElement & { _pbField?: HTMLInputElement, _pbWatch?: MutationObserver }} PbHost */

/** @type {HTMLElement | null} */
let saveHost = null;
let saveKey = "";
/** @type {((e: MessageEvent) => void) | null} */
let saveListener = null;
function hideSaveBar() {
  if (saveListener) window.removeEventListener("message", saveListener);
  saveListener = null;
  saveKey = "";
  if (!saveHost) return;
  try { saveHost.hidePopover?.(); } catch {}
  saveHost.remove();
  saveHost = null;
}

// msg: any, the save prompt message from the background
function showSaveBar(/** @type {any} */ msg) {
  const key = `${msg.update ? 1 : 0}:${msg.username || ""}`;
  if (saveHost?.isConnected && saveKey === key) return;
  hideSaveBar();
  saveKey = key;
  const host = document.createElement("div");
  host.setAttribute("data-passbridge-save", "1");
  host.setAttribute("popover", "manual");
  const shadow = host.attachShadow({ mode: "closed" });
  const iframe = document.createElement("iframe");
  const token = Math.random().toString(36).slice(2);
  iframe.setAttribute("data-passbridge-frame", "save");
  const scheme = colorSchemeFor(pbSettings.theme);
  iframe.src = chrome.runtime.getURL(
    `overlay/save-bar.html?token=${token}&update=${msg.update ? "1" : "0"}&user=${encodeURIComponent(msg.username || "")}&scheme=${encodeURIComponent(scheme)}`,
  );
  Object.assign(iframe.style, {
    width: "360px",
    height: "360px",
    border: "none",
    borderRadius: "14px",
    background: "transparent",
    colorScheme: scheme,
  });
  shadow.appendChild(iframe);
  Object.assign(host.style, {
    position: "fixed",
    // the popover UA style sets inset:0, which pins a fixed-width box to the left
    inset: "12px 12px auto auto",
    margin: "0",
    padding: "0",
    border: "none",
    background: "transparent",
    overflow: "hidden",
    zIndex: "2147483647",
    width: "360px",
    height: "360px",
  });
  (document.body || document.documentElement).appendChild(host);
  try { host.showPopover(); } catch {}
  saveHost = host;
  saveListener = (e) => {
    if (e.source !== iframe.contentWindow || e.data?.token !== token) return;
    const action = e.data.action;
    if (action === "move") {
      const { dx, dy } = e.data;
      if (typeof dx !== "number" || typeof dy !== "number" || !Number.isFinite(dx) || !Number.isFinite(dy)) return;
      const r = host.getBoundingClientRect();
      const maxL = Math.max(0, document.documentElement.clientWidth - r.width);
      const maxT = Math.max(0, document.documentElement.clientHeight - r.height);
      const left = Math.min(maxL, Math.max(0, r.left + dx));
      const top = Math.min(maxT, Math.max(0, r.top + dy));
      host.style.inset = `${top}px auto auto ${left}px`;
      return;
    }
    hideSaveBar();
    // "save" is sent by the bar itself, so the edited password never crosses the page's message events
    if (action === "save") return;
    if (action === "never") chrome.runtime.sendMessage({ type: "neverSave" }).catch(gone);
    else chrome.runtime.sendMessage({ type: "dismissSave" }).catch(gone);
  };
  listen(window, "message", saveListener);
}

/** @type {HTMLInputElement | null} */
let fillAnchor = null;
/** @type {HTMLInputElement | null} */
let otpAnchor = null;
/** @type {(() => void) | null} */
let lockedResume = null;
// suppresses a save offer for a login just filled from the vault
/** @type {{ host: string, username: string, passwordHash: string, at: number } | null} */
let lastAutofill = null;
// its submit always offers to save (reset page / password change)
/** @type {{ host: string, passwordHash: Promise<string>, at: number } | null} */
let lastGenerated = null;

/** @type {HTMLDivElement | null} */
let suggestionEl = null;
/** @type {PbHost | null} */
let suggestionHost = null;
/** @type {PbHost | null} */
let iconHost = null;
/** @type {HTMLInputElement | null} */
let anchorField = null;
/** @type {{ username?: string }[] | null} */
let cachedLogins = null;
/** @type {{ el: HTMLElement, onActivate: () => void }[]} */
let navItems = [];
let navIndex = -1;
/** @type {HTMLInputElement | null} */
let loginSearchEl = null;
/** @type {(() => void) | null} */
let loginListReflow = null;
/** @type {(() => void) | null} */
let loginListUnbind = null;
let menuGen = 0;

function isLoginField(/** @type {HTMLInputElement} */ el) {
  if (!isVisible(el)) return false;

  if (isPasswordField(el)) return true;

  if (!isUsernameField(el)) return false;

  const form = el.form;
  const ac = (el.getAttribute("autocomplete") || "").toLowerCase();

  // explicit autocomplete=username is intentional even when the password lives in another form
  if (ac.includes("username")) return true;

  // beats autocomplete=off, which banks (wells fargo) set to block autofill, chrome/1password ignore it too
  if (form && Array.from(form.querySelectorAll("input")).some(isPasswordField)) return true;

  const formOptedOut = form && (form.getAttribute("autocomplete") || "").toLowerCase() === "off";
  if (formOptedOut) return false;

  // without this it fires on tag/search/newsletter boxes
  if (pageHasVisiblePassword(el)) return true;

  // two-step first page, no password anywhere yet
  if (hasStrongIdentitySignal(el) && loginishContext(el)) return true;

  return false;
}

function removeSuggestion() {
  menuGen++;
  offerSeq++;
  loginListUnbind?.();
  loginListUnbind = null;
  loginListReflow = null;
  loginSearchEl = null;
  if (suggestionHost) {
    try { suggestionHost._pbWatch?.disconnect(); } catch {}
    try { suggestionHost.hidePopover?.(); } catch {}
    suggestionHost.remove();
    suggestionHost = null;
  } else if (suggestionEl) {
    suggestionEl.remove();
  }
  suggestionEl = null;
  anchorField = null;
  navItems = [];
  navIndex = -1;
  lockedResume = null;
}

function placeIconAt(/** @type {HTMLElement} */ host, /** @type {HTMLInputElement} */ field) {
  const r = field.getBoundingClientRect();
  const size = Math.min(20, Math.max(14, r.height - 8));
  const vw = document.documentElement.clientWidth || window.innerWidth || 0;
  // Sit just outside the input's right edge so a native show/hide password toggle stays uncovered,
  // while clamping to the viewport on narrow or full-width inputs.
  const desiredLeft = r.right + 4;
  const left = vw ? Math.min(Math.max(0, vw - size - 2), desiredLeft) : desiredLeft;
  host.style.width = `${size}px`;
  host.style.height = `${size}px`;
  host.style.left = `${left}px`;
  host.style.top = `${r.top + (r.height - size) / 2}px`;
}

function repositionIcon() {
  const field = iconHost?._pbField;
  if (!field) return;
  if (!field.isConnected || !isVisible(field)) {
    removeIcon();
    return;
  }
  placeIconAt(/** @type {HTMLElement} */ (iconHost), field);
}

function removeIcon() {
  if (!iconHost) return;
  try { iconHost.hidePopover?.(); } catch {}
  iconHost.remove();
  iconHost = null;
}

function setActiveNav(/** @type {number} */ i) {
  navIndex = i;
  navItems.forEach((it, idx) => {
    const on = idx === i;
    it.el.style.background = on ? "rgba(10,132,255,0.18)" : "transparent";
    if (on) it.el.setAttribute("aria-selected", "true");
    else it.el.removeAttribute("aria-selected");
  });
  if (i >= 0 && navItems[i]) navItems[i].el.scrollIntoView({ block: "nearest" });
}

function registerRow(/** @type {HTMLElement} */ row, /** @type {() => void} */ onActivate) {
  row.setAttribute("role", "option");
  navItems.push({ el: row, onActivate });
  // index is resolved at hover time so a rebuilt login list can keep the generator rows
  row.addEventListener("mouseenter", () => {
    const idx = navItems.findIndex((it) => it.el === row);
    if (idx >= 0) setActiveNav(idx);
  });
  // act on click not mousedown so the click cant land on a link behind the box (x.com forgot password, issue #2)
  row.addEventListener("mousedown", (/** @type {Event} */ e) => {
    if (!e.isTrusted) return;
    e.preventDefault();
    e.stopPropagation();
    rowPressAt = Date.now();
  });
  row.addEventListener("click", (/** @type {Event} */ e) => {
    if (!e.isTrusted) return;
    e.preventDefault();
    e.stopPropagation();
    onActivate();
  });
}

// a click that follows a row press but reaches the page (box torn down in between) must not act on the page
let rowPressAt = 0;
function eventHitsMenu(/** @type {Event} */ e) {
  const path = typeof e.composedPath === "function" ? e.composedPath() : [];
  if (suggestionHost && path.includes(suggestionHost)) return true;
  if (iconHost && path.includes(iconHost)) return true;
  if (suggestionEl && (e.target === suggestionEl || suggestionEl.contains(/** @type {Node | null} */ (e.target)))) return true;
  return false;
}

listen(
  document,
  "click",
  (e) => {
    if (!rowPressAt || Date.now() - rowPressAt > 700) return;
    if (eventHitsMenu(e)) return;
    rowPressAt = 0;
    e.preventDefault();
    e.stopImmediatePropagation();
  },
  true,
);

function menuSearchFocused(/** @type {Event} */ e) {
  if (!loginSearchEl) return false;
  if (e.target === loginSearchEl) return true;
  // a closed shadow retargets the key event to the host
  return e.target === suggestionHost && document.activeElement === suggestionHost;
}

function eventField(/** @type {Event} */ e) {
  const path = typeof e.composedPath === "function" ? e.composedPath() : [];
  return path[0] || e.target;
}

function menuHandlesKeys(/** @type {Event} */ e) {
  return eventField(e) === anchorField || menuSearchFocused(e);
}

function onSuggestionKeydown(/** @type {KeyboardEvent} */ e) {
  if (!e.isTrusted) return;
  if (!suggestionEl) return;
  if (e.key === "Escape") {
    const field = anchorField;
    removeSuggestion();
    field?.focus();
    e.preventDefault();
    e.stopPropagation();
    return;
  }
  if (e.key === "Tab" && suggestionEl) {
    removeSuggestion();
    return;
  }
  if (!navItems.length || !menuHandlesKeys(e)) return;
  if (e.key === "ArrowDown") {
    setActiveNav((navIndex + 1) % navItems.length);
    e.preventDefault();
    e.stopPropagation();
  } else if (e.key === "ArrowUp") {
    setActiveNav((navIndex - 1 + navItems.length) % navItems.length);
    e.preventDefault();
    e.stopPropagation();
  } else if (e.key === "Enter" && navIndex >= 0) {
    e.preventDefault();
    e.stopImmediatePropagation();
    navItems[navIndex].onActivate();
  } else if (e.key === "Enter" && menuSearchFocused(e)) {
    e.preventDefault();
    e.stopImmediatePropagation();
  }
}

function pageIsFaded() {
  try {
    const html = parseFloat(getComputedStyle(document.documentElement).opacity);
    const body = document.body ? parseFloat(getComputedStyle(document.body).opacity) : 1;
    return html <= 0.6 || body <= 0.6;
  } catch {
    return false;
  }
}

/** @typedef {{ left: number, top: number, right: number, bottom: number }} Box */
function rectsOverlap(/** @type {Box} */ a, /** @type {Box} */ b) {
  return a.left < b.right - 1 && a.right > b.left + 1 && a.top < b.bottom - 1 && a.bottom > b.top + 1;
}

function overlapsControl(/** @type {Box} */ rect) {
  const nodes = /** @type {NodeListOf<HTMLInputElement>} */ (document.querySelectorAll("input, textarea"));
  for (const el of nodes) {
    if (el === anchorField) continue;
    if (!isVisible(el)) continue;
    if (rectsOverlap(rect, el.getBoundingClientRect())) return true;
  }
  return false;
}

function positionBox() {
  const host = suggestionHost || suggestionEl;
  if (!host || !anchorField) return;
  if (!anchorField.isConnected || !isVisible(anchorField)) {
    removeSuggestion();
    return;
  }
  if (pageIsFaded()) {
    removeSuggestion();
    return;
  }
  const r = anchorField.getBoundingClientRect();
  const GAP = 6;
  const vw = window.innerWidth || document.documentElement.clientWidth;
  const vh = window.innerHeight || document.documentElement.clientHeight;
  const width = Math.min(320, Math.max(Math.min(r.width, 320), 200));
  let left = r.left;
  if (left + width > vw - 8) left = Math.max(8, vw - width - 8);
  host.style.width = `${width}px`;
  host.style.maxWidth = "320px";
  host.style.minWidth = "0";
  loginListReflow?.();
  const h = (suggestionEl || host).offsetHeight || 0;
  const belowTop = r.bottom + GAP;
  const aboveTop = r.top - GAP - h;
  const belowRect = { left, top: belowTop, right: left + width, bottom: belowTop + h };
  const aboveRect = { left, top: aboveTop, right: left + width, bottom: aboveTop + h };
  const belowBad = belowRect.bottom > vh - 8 || overlapsControl(belowRect);
  const aboveOk = aboveTop >= 8 && !overlapsControl(aboveRect);
  host.style.left = `${left}px`;
  host.style.top = `${belowBad && aboveOk ? aboveTop : belowTop}px`;
  const mr = host.getBoundingClientRect();
  if (mr.width > 8 && mr.height > 8) {
    const top = document.elementFromPoint(mr.left + mr.width / 2, mr.top + Math.min(12, mr.height / 2));
    // Top-layer popovers are invisible to elementFromPoint in some Chrome builds.
    // Only treat a hit as a cover when it is another element that actually contains the point
    // and the menu host is an ancestor of nothing under it (a real overlay, not the page behind).
    const covered = top && top !== host && !host.contains(top) && top !== anchorField && host.contains(document.activeElement) === false && top.closest?.("[data-passbridge-host]");
    if (covered && !host.contains(covered)) removeSuggestion();
  }
}

const UI_FONT = '-apple-system, BlinkMacSystemFont, "SF Pro Text", "Open Runde", system-ui, sans-serif';

function fontFaceCss() {
  return [
    ["Regular", 400],
    ["Medium", 500],
    ["Semibold", 600],
  ]
    .map(
      ([w, n]) =>
        `@font-face{font-family:"Open Runde";font-weight:${n};font-display:swap;src:url("${chrome.runtime.getURL(`fonts/OpenRunde-${w}.woff2`)}") format("woff2");}`,
    )
    .join("");
}

// solid Canvas stays as the fallback where light-dark() is unsupported
function glassify(/** @type {HTMLElement} */ el) {
  Object.assign(el.style, {
    background: "Canvas",
    color: "CanvasText",
    colorScheme: colorSchemeFor(pbSettings.theme),
    border: "1px solid rgba(128,128,128,0.35)",
    borderRadius: "14px",
    boxShadow: "0 12px 32px rgba(0,0,0,0.22), 0 2px 8px rgba(0,0,0,0.10)",
    backdropFilter: "blur(24px) saturate(180%)",
    webkitBackdropFilter: "blur(24px) saturate(180%)",
    overflow: "hidden",
    font: `13px/1.4 ${UI_FONT}`,
  });
  el.style.setProperty("background", "light-dark(rgba(252,252,253,0.72), rgba(28,28,30,0.66))");
  el.style.setProperty("border-color", "light-dark(rgba(0,0,0,0.10), rgba(255,255,255,0.14))");
  el.style.setProperty(
    "box-shadow",
    "0 12px 32px rgba(0,0,0,0.22), inset 0 0.5px 0 light-dark(rgba(255,255,255,0.75), rgba(255,255,255,0.12))",
  );
}

function watchMenuHost(/** @type {HTMLElement} */ host) {
  const mo = new MutationObserver(() => {
    if (!host.isConnected) return;
    if (host.getAttribute("popover") !== "manual") {
      host.setAttribute("popover", "manual");
      try { host.showPopover(); } catch {}
    }
    if (host.getAttribute("style") && /display\s*:\s*none/i.test(/** @type {string} */ (host.getAttribute("style")))) {
      host.style.display = "block";
    }
  });
  mo.observe(host, { attributes: true, attributeFilter: ["popover", "style", "hidden"] });
  /** @type {HTMLElement & { _pbWatch?: MutationObserver }} */ (host)._pbWatch = mo;
}

function buildSuggestionBox(/** @type {HTMLInputElement} */ field) {
  removeSuggestion();
  anchorField = field;
  const host = /** @type {PbHost} */ (document.createElement("div"));
  host.setAttribute("data-passbridge-host", "menu");
  host.setAttribute("data-passbridge", "suggestions");
  host.setAttribute("popover", "manual");
  Object.assign(host.style, {
    position: "fixed",
    margin: "0",
    padding: "0",
    border: "none",
    background: "transparent",
    zIndex: "2147483647",
    overflow: "visible",
    maxWidth: "320px",
  });
  // The list lives in the closed shadow so the page cannot restyle it into a form control.
  const shadow = host.attachShadow({ mode: "closed" });
  const reset = document.createElement("style");
  reset.textContent = `${fontFaceCss()}:host{all:initial;display:block}:host::backdrop{display:none}`;
  const box = document.createElement("div");
  box.setAttribute("role", "listbox");
  box.setAttribute("aria-label", t("savedLogins"));
  glassify(box);
  shadow.append(reset, box);
  (document.body || document.documentElement).appendChild(host);
  try { host.showPopover(); } catch {}
  watchMenuHost(host);
  suggestionHost = host;
  suggestionEl = box;
  positionBox();
  return box;
}

function placeFieldIcon(/** @type {HTMLInputElement} */ field) {
  removeIcon();
  if (pbSettings.inlineMenuVisibility === "off") return;
  const host = /** @type {PbHost} */ (document.createElement("div"));
  host.setAttribute("data-passbridge-icon", "1");
  host.setAttribute("popover", "manual");
  const shadow = host.attachShadow({ mode: "closed" });
  const btn = document.createElement("button");
  btn.type = "button";
  btn.title = t("extensionName");
  btn.setAttribute("aria-label", t("extensionName"));
  const mark = document.createElement("img");
  mark.src = chrome.runtime.getURL("icons/icon48.png");
  mark.alt = "";
  mark.draggable = false;
  Object.assign(mark.style, {
    width: "100%",
    height: "100%",
    display: "block",
    pointerEvents: "none",
  });
  btn.appendChild(mark);
  Object.assign(btn.style, {
    width: "100%",
    height: "100%",
    padding: "0",
    border: "none",
    borderRadius: "5px",
    background: "transparent",
    cursor: "pointer",
    display: "block",
  });
  btn.addEventListener("mousedown", (e) => {
    if (!e.isTrusted) return;
    e.preventDefault();
    e.stopPropagation();
  });
  btn.addEventListener("click", (e) => {
    if (!e.isTrusted) return;
    e.preventDefault();
    e.stopPropagation();
    // mousedown keeps focus where it was, and a re-rendering page may have replaced the field
    let target = field;
    if (!target.isConnected) {
      target = /** @type {HTMLInputElement} */ (liveField(target));
      removeIcon();
    }
    if (target.isConnected && target !== deepActiveElement()) target.focus({ preventScroll: true });
    if (isOtpField(target)) buildOneTimeCodeSuggestion(target);
    else buildOfferSuggestion(target, { fromIcon: true });
  });
  shadow.appendChild(btn);
  Object.assign(host.style, {
    position: "fixed",
    margin: "0",
    padding: "0",
    border: "none",
    background: "transparent",
    zIndex: "2147483647",
    width: "20px",
    height: "20px",
  });
  (document.body || document.documentElement).appendChild(host);
  try { host.showPopover(); } catch {}
  host._pbField = field;
  placeIconAt(host, field);
  iconHost = host;
}

async function deviceLabel() {
  try {
    const r = await chrome.runtime.sendMessage({ type: "getPlatform" });
    if (r?.label) return r.label;
  } catch (_) {}
  return t("deviceMac");
}

/** @param {HTMLInputElement} field @param {() => void} [onUnlock] */
async function buildLockedSuggestion(field, onUnlock) {
  await resolveLocale();
  const place = await deviceLabel();
  const box = buildSuggestionBox(field);

  const msg = document.createElement("div");
  msg.textContent = t("enterCodeOn", [place]);
  Object.assign(msg.style, { padding: "8px 10px 4px", fontSize: "12px", opacity: "0.7" });
  box.appendChild(msg);

  const input = document.createElement("input");
  input.type = "text";
  input.inputMode = "numeric";
  input.maxLength = 6;
  input.placeholder = t("codePlaceholder");
  Object.assign(input.style, {
    margin: "4px 12px 8px",
    width: "calc(100% - 24px)",
    padding: "9px",
    font: `16px ${UI_FONT}`,
    letterSpacing: "5px",
    textAlign: "center",
    border: "1px solid rgba(128,128,128,0.35)",
    borderRadius: "10px",
    background: "Canvas",
    color: "CanvasText",
    boxSizing: "border-box",
  });
  input.style.setProperty("background", "light-dark(rgba(255,255,255,0.55), rgba(0,0,0,0.28))");
  box.appendChild(input);

  const status = document.createElement("div");
  Object.assign(status.style, { padding: "0 10px 8px", fontSize: "12px", color: "#ff453a", minHeight: "14px" });
  box.appendChild(status);

  input.addEventListener("mousedown", (e) => e.stopPropagation());

  const setStatus = (/** @type {string} */ text, /** @type {boolean} */ isError) => {
    status.style.color = isError ? "#ff453a" : "rgba(128,128,128,0.9)";
    status.textContent = text;
  };

  const again = document.createElement("div");
  again.textContent = t("getNewCode");
  Object.assign(again.style, {
    padding: "0 12px 10px",
    fontSize: "12px",
    opacity: "0.7",
    cursor: "pointer",
    textDecoration: "underline",
  });
  again.addEventListener("mousedown", (e) => e.stopPropagation());
  again.addEventListener("click", async () => {
    setStatus(t("askingNewCode", [place]), false);
    input.value = "";
    await chrome.runtime.sendMessage({ type: "requestChallenge" }).catch(gone);
    setStatus(t("enterNewCode", [place]), false);
    input.focus();
  });
  box.appendChild(again);

  // a second prompt would invalidate the code the user is reading
  chrome.runtime.sendMessage({ type: "requestChallenge", ifNeeded: true }).catch(gone);

  // also reached from the background's "unlocked" message via lockedResume
  let unlockDone = false;
  const finishUnlock = async () => {
    if (unlockDone) return;
    unlockDone = true;
    lockedResume = null;
    if (typeof onUnlock === "function") {
      removeSuggestion();
      field.focus();
      onUnlock();
      return;
    }
    cachedLogins = null;
    const r2 = await chrome.runtime.sendMessage({ type: "inlineLogins" }).catch((e) => (gone(e), null));
    /** @type {{ username?: string }[]} */
    const logins = r2?.logins || [];
    cachedLogins = logins;
    if (logins.length === 1) {
      removeSuggestion();
      fillAnchor = field;
      chrome.runtime.sendMessage({ type: "inlineFill", loginName: logins[0] }).catch(gone);
    } else if (logins.length > 1) {
      buildChooser(field, logins);
    } else {
      removeSuggestion();
    }
  };
  lockedResume = finishUnlock;

  let verifying = false;
  const doVerify = async () => {
    if (verifying) return;
    const pin = input.value.trim();
    if (pin.length < 4) return;
    verifying = true;
    setStatus(t("verifying"), false);
    let res;
    try {
      res = await chrome.runtime.sendMessage({ type: "verifyPin", pin });
    } catch (err) {
      verifying = false;
      setStatus(t("verificationFailedTry"), true);
      return;
    }
    verifying = false;
    if (res?.ok && res.state === "unlocked") {
      finishUnlock();
    } else {
      // the attempt burned that challenge, so the background already put a new code on the Mac
      const base = res?.error || t("verificationFailed");
      setStatus(res?.newCode ? `${base} - ${t("enterNewCode", [place])}` : base, true);
      input.value = "";
      input.focus();
    }
  };

  input.addEventListener("keydown", (e) => {
    if (!e.isTrusted) return;
    if (e.key === "Enter") doVerify();
  });
  input.addEventListener("input", () => {
    if (input.value.trim().length === 6) doVerify();
  });

  positionBox();
  setTimeout(() => input.focus(), 0);
}

function isNewPasswordField(/** @type {HTMLInputElement} */ el) {
  if (!isPasswordField(el)) return false;
  const ac = (el.getAttribute("autocomplete") || "").toLowerCase();
  if (ac.includes("current-password")) return false;
  if (ac.includes("new-password")) return true;
  const pwCount = Array.from(/** @type {NodeListOf<HTMLInputElement>} */ (document.querySelectorAll('input[type="password"]'))).filter(isVisible).length;
  if (pwCount >= 2) return true;
  return Array.from(/** @type {NodeListOf<HTMLInputElement>} */ (document.querySelectorAll("button, input[type=submit], input[type=button]"))).some((b) =>
    /\b(sign[\s-]?up|register|create[\s-]?account|create[\s-]?your[\s-]?account)\b/i.test(b.textContent || b.value || ""),
  );
}

// react can remount the input between dropdown build and click, so re-resolve the node
function liveField(/** @type {HTMLInputElement | null | undefined} */ field) {
  if (!field || field.isConnected) return field;
  if (field.id) {
    const byId = document.getElementById(field.id);
    if (byId instanceof HTMLInputElement) return byId;
  }
  if (field.name) {
    const byName = document.querySelector(`input[name="${CSS.escape(field.name)}"]`);
    if (byName instanceof HTMLInputElement) return byName;
  }
  return anchorPwField(document) || field;
}

// the field plus every other empty new-password input in the same form (never a current-password one)
function generatedTargets(/** @type {HTMLInputElement} */ field) {
  const targets = new Set([field]);
  for (const p of Array.from(/** @type {NodeListOf<HTMLInputElement>} */ (document.querySelectorAll('input[type="password"]'))).filter(isFillable)) {
    if (p === field || p.value) continue;
    if (p.form && field.form && p.form !== field.form) continue;
    // a change-password form's current password is not a new password
    if ((p.getAttribute("autocomplete") || "").toLowerCase().includes("current-password")) continue;
    targets.add(p);
  }
  return targets;
}

async function fillGeneratedPassword(/** @type {HTMLInputElement} */ field, /** @type {string} */ pw) {
  field = /** @type {HTMLInputElement} */ (liveField(field));
  const targets = generatedTargets(field);
  for (const t of targets) {
    setValue(t, pw);
    everPassword.add(t);
  }
  // some pages clear or re-render the confirm box when the first one changes: look again and refill
  for (const ms of [50, 400]) {
    setTimeout(() => {
      const f = liveField(field);
      for (const t of new Set([...targets, ...generatedTargets(/** @type {HTMLInputElement} */ (f))])) {
        if (!t.isConnected || t.value === pw) continue;
        setValue(t, pw);
        everPassword.add(t);
        targets.add(t);
      }
    }, ms);
  }
  chrome.runtime.sendMessage({ type: "generatedFilled", password: pw }).catch(() => {});
  // set before the hash resolves: a submit right after the fill used to miss it
  const passwordHash = sha256Hex(pw).catch(() => "");
  lastGenerated = { host: location.hostname, passwordHash, at: Date.now() };
  await passwordHash;
}

// More than six saved logins scrolls inside the menu. Search is a case-insensitive
// username substring. One saved login still fills without this list. A filter that
// leaves one row does not fill until Enter or a click. Zero matches shows an empty
// list and types nothing.
const LOGIN_LIST_CAP = 6;
const LOGIN_ROW_PX = 40;

const EMAIL_RE = /[^\s@<>()"',;:]+@[^\s@<>()"',;:]+\.[^\s@<>()"',;:]+/;

// the username this page is for: a filled username input, a hidden identifier, or an email shown near the password field
function findPageUsername(/** @type {HTMLInputElement} */ field) {
  return pageUsernameInfo(field).username;
}

// fixed: the page shows the account and the fill cannot change it (hidden or read-only input, account chip, text)
/** @returns {{ username: string, fixed: boolean }} */
function pageUsernameInfo(/** @type {HTMLInputElement} */ field) {
  try {
    const scopes = /** @type {ParentNode[]} */ ([field?.form, document].filter(Boolean));
    for (const scope of scopes) {
      for (const el of scope.querySelectorAll("input")) {
        if (el === field || isPasswordField(el)) continue;
        const v = (el.value || "").trim();
        if (!v || v.length > 320) continue;
        if (el.type === "hidden") {
          if (/^(identifier|username|email|login)$/i.test(el.name || "") || /^(identifier|username|email|login)$/i.test(el.id || "")) return { username: v, fixed: true };
        } else if (el.type === "email" || (isUsernameField(el) && isVisible(el))) {
          return { username: v, fixed: el.readOnly || el.disabled };
        }
      }
    }
    // an account chip (Google's 2-step page) carries the address in data-email
    const chip = (document.querySelector("[data-email]")?.getAttribute("data-email") || "").trim();
    if (chip && chip.length <= 320 && EMAIL_RE.test(chip)) return { username: chip, fixed: true };
    /** @type {HTMLElement | null} */
    let node = field;
    for (let i = 0; node && i < 6; i++) {
      node = node.parentElement;
      if (!node) break;
      const text = (node.innerText || "").slice(0, 2000);
      const m = text.match(EMAIL_RE);
      if (m) return { username: m[0], fixed: true };
    }
  } catch {}
  return { username: "", fixed: false };
}

function pageUsernameQuery(/** @type {HTMLInputElement} */ field) {
  if (!field || isPasswordField(field)) return "";
  return (field.value || "").trim().toLowerCase();
}

function usernameMatches(/** @type {{ username?: string }} */ login, /** @type {string} */ query) {
  if (!query) return true;
  return (login.username || "").toLowerCase().includes(query);
}

function fitLoginScroller(/** @type {HTMLElement} */ scroller) {
  if (!anchorField || !suggestionEl) return;
  const r = anchorField.getBoundingClientRect();
  const vh = window.innerHeight || document.documentElement.clientHeight;
  const GAP = 6;
  const frame = Math.max(0, suggestionEl.offsetHeight - scroller.offsetHeight);
  const below = vh - 8 - (r.bottom + GAP) - frame;
  const above = r.top - GAP - 8 - frame;
  const room = Math.max(below, above);
  const row = /** @type {HTMLElement | null} */ (scroller.firstElementChild)?.offsetHeight || LOGIN_ROW_PX;
  const cap = (row > 0 ? row : LOGIN_ROW_PX) * LOGIN_LIST_CAP;
  const max = Math.min(cap, Math.max(row > 0 ? row : LOGIN_ROW_PX, room));
  scroller.style.maxHeight = `${Math.round(max)}px`;
  scroller.style.overflowX = "hidden";
  scroller.style.overflowY = "auto";
  scroller.style.overscrollBehavior = "contain";
}

// fill routes through the origin-checked background path, page never sees the password
function appendLoginRows(/** @type {HTMLElement} */ box, /** @type {HTMLInputElement} */ field, /** @type {{ username?: string }[]} */ logins, preferred = "") {
  for (const login of logins) {
    const isPreferred = !!preferred && usernameMatchesPage(login.username, preferred);
    const label = login.username || t("noUsername");
    const row = document.createElement("div");
    row.title = label;
    Object.assign(row.style, {
      display: "flex",
      alignItems: "center",
      gap: "10px",
      padding: "10px 12px",
      cursor: "pointer",
      minWidth: "0",
    });
    const name = document.createElement("span");
    name.textContent = label;
    Object.assign(name.style, {
      flex: "1",
      minWidth: "0",
      overflow: "hidden",
      textOverflow: "ellipsis",
      whiteSpace: "nowrap",
      fontWeight: isPreferred ? "700" : "500",
    });
    const hint = document.createElement("span");
    hint.textContent = isPreferred ? t("thisAccount") : t("fill");
    Object.assign(hint.style, {
      flex: "none",
      color: "#0a84ff",
      fontWeight: "600",
      fontSize: "12px",
    });
    row.append(name, hint);
    let busy = false;
    registerRow(row, async () => {
      if (busy) return;
      busy = true;
      fillAnchor = field;
      /** @type {{ ok?: boolean, filled?: boolean, error?: string } | null} */
      let res = null;
      try {
        res = await chrome.runtime.sendMessage({ type: "inlineFill", loginName: login });
      } catch {
        res = null;
      }
      if (res?.ok && res.filled) {
        removeSuggestion();
        return;
      }
      busy = false;
      hint.textContent = res?.error || t("couldntFillPage");
      hint.style.color = "#ff453a";
      hint.style.fontWeight = "500";
      hint.style.whiteSpace = "normal";
      hint.style.textAlign = "right";
      hint.style.maxWidth = "12em";
      positionBox();
    });
    box.appendChild(row);
  }
}

function mountLoginList(/** @type {HTMLElement} */ box, /** @type {HTMLInputElement} */ field, /** @type {{ username?: string }[]} */ logins, /** @type {boolean} */ hasGenerator) {
  const capped = logins.length > LOGIN_LIST_CAP;
  let query = pageUsernameQuery(field);
  const preferred = isPasswordField(field) ? findPageUsername(field) : "";
  logins = orderByPageUsername(logins, preferred);
  /** @type {HTMLInputElement | null} */
  let search = null;

  if (capped) {
    search = document.createElement("input");
    search.type = "text";
    search.placeholder = t("searchUsernames");
    search.setAttribute("aria-label", t("searchUsernames"));
    search.autocomplete = "off";
    search.spellcheck = false;
    search.autocapitalize = "off";
    search.value = isPasswordField(field) ? "" : field.value || "";
    Object.assign(search.style, {
      display: "block",
      margin: "8px 10px",
      width: "calc(100% - 20px)",
      boxSizing: "border-box",
      padding: "7px 10px",
      font: `13px ${UI_FONT}`,
      border: "1px solid rgba(128,128,128,0.35)",
      borderRadius: "10px",
      background: "Canvas",
      color: "CanvasText",
    });
    search.style.setProperty("background", "light-dark(rgba(255,255,255,0.55), rgba(0,0,0,0.28))");
    search.addEventListener("mousedown", (e) => e.stopPropagation());
    search.addEventListener("input", (e) => {
      query = /** @type {HTMLInputElement} */ (e.currentTarget).value.trim().toLowerCase();
      render();
    });
    box.appendChild(search);
    loginSearchEl = search;
  }

  const scroller = document.createElement("div");
  scroller.setAttribute("data-passbridge-login-list", "1");
  box.removeAttribute("role");
  box.removeAttribute("aria-label");
  scroller.setAttribute("role", "listbox");
  scroller.setAttribute("aria-label", t("savedLogins"));
  box.appendChild(scroller);

  const genHost = document.createElement("div");
  /** @type {typeof navItems} */
  let pinnedNav = [];
  if (hasGenerator) {
    box.appendChild(genHost);
    const saved = navItems;
    navItems = [];
    appendGeneratorOptions(genHost, field, true);
    pinnedNav = navItems.slice();
    navItems = saved;
  }

  const render = () => {
    navItems = [];
    navIndex = -1;
    scroller.replaceChildren();
    const matched = logins.filter((/** @type {{ username?: string }} */ login) => usernameMatches(login, query));
    if (!matched.length) {
      const empty = document.createElement("div");
      empty.textContent = t("noMatching");
      Object.assign(empty.style, { padding: "10px 12px", opacity: "0.65" });
      scroller.appendChild(empty);
    } else {
      appendLoginRows(scroller, field, matched, preferred);
    }
    for (const item of pinnedNav) navItems.push(item);
    positionBox();
  };

  if (!isPasswordField(field)) {
    const onInput = () => {
      if (!suggestionEl || anchorField !== field) return;
      const raw = field.value || "";
      query = raw.trim().toLowerCase();
      if (search && search.value !== raw) search.value = raw;
      render();
    };
    field.addEventListener("input", onInput);
    loginListUnbind = () => field.removeEventListener("input", onInput);
  }

  if (capped) loginListReflow = () => fitLoginScroller(scroller);
  render();
}

function appendGeneratorOptions(/** @type {HTMLElement} */ box, /** @type {HTMLInputElement} */ field, /** @type {boolean} */ separatorAbove) {
  const options = [
    { label: t("strongPassword"), value: generateApplePassword() },
    { label: t("noSpecial"), value: generateAlphanumericPassword() },
  ];
  options.forEach((opt, idx) => {
    const item = document.createElement("div");
    item.setAttribute("data-op-generate", "1");
    Object.assign(item.style, {
      padding: "8px 12px",
      cursor: "pointer",
      borderTop: idx === 0 && separatorAbove ? "1px solid rgba(128,128,128,0.25)" : "none",
    });
    const label = document.createElement("div");
    label.textContent = opt.label;
    Object.assign(label.style, { fontWeight: "600", fontSize: "13px" });
    const preview = document.createElement("div");
    preview.textContent = opt.value;
    Object.assign(preview.style, {
      fontFamily: "ui-monospace, SFMono-Regular, Menlo, monospace",
      fontSize: "12px",
      opacity: "0.65",
      marginTop: "2px",
    });
    item.append(label, preview);
    registerRow(item, () => {
      fillGeneratedPassword(field, opt.value);
      removeSuggestion();
    });
    box.appendChild(item);
  });
}

function deepActiveElement() {
  let a = document.activeElement;
  while (a?.shadowRoot?.activeElement) a = a.shadowRoot.activeElement;
  return a;
}

// a stale async read from an earlier focus must not draw over a newer one
let offerSeq = 0;

// fetch before building so an empty result never flashes a box on then off
async function buildOfferSuggestion(/** @type {HTMLInputElement} */ field, { fromIcon = false } = {}) {
  await resolveLocale();
  const hasGenerator = isNewPasswordField(field);
  const seq = ++offerSeq;

  let res;
  try {
    res = await chrome.runtime.sendMessage({ type: "inlineLogins" });
  } catch {
    res = null;
  }
  if (seq !== offerSeq || (!fromIcon && field !== deepActiveElement())) return;

  const locked = !!(res?.ok && res.locked);
  const logins = res?.ok && !locked ? res.logins || [] : [];
  if (!locked && !logins.length && !hasGenerator) {
    if (!fromIcon) return;
    const box = buildSuggestionBox(field);
    const row = document.createElement("div");
    row.textContent = !res || res.unavailable ? t("helperUnreachable") : t("inlineNoLogins");
    Object.assign(row.style, { padding: "8px 10px", opacity: "0.65" });
    box.appendChild(row);
    positionBox();
    return;
  }
  // the background accepts the PIN only from the top frame, so a sub-frame can't offer to unlock
  if (locked && window !== window.top) {
    if (!hasGenerator) return;
    const box = buildSuggestionBox(field);
    appendGeneratorOptions(box, field, true);
    positionBox();
    return;
  }

  const box = buildSuggestionBox(field);
  if (locked) {
    const row = document.createElement("div");
    row.textContent = t("unlockAutofill");
    Object.assign(row.style, { padding: "8px 10px", cursor: "pointer" });
    registerRow(row, () => buildLockedSuggestion(field));
    box.appendChild(row);
    if (hasGenerator) appendGeneratorOptions(box, field, true);
    positionBox();
    return;
  }

  if (logins.length) mountLoginList(box, field, logins, hasGenerator);
  else if (hasGenerator) {
    appendGeneratorOptions(box, field, false);
    positionBox();
  }
}

// codes are always an offer behind a click, never filled because a field appeared, a code is a bearer credential
let otpFilling = false;

function otpBoxGroup(/** @type {HTMLInputElement} */ el) {
  const scope = el.form || el.closest("div, section, fieldset") || document;
  const inputs = Array.from(scope.querySelectorAll("input")).filter(
    (i) => isVisible(i) && !i.disabled && !i.readOnly
  );
  // spotify sets no maxlength and clamps in JS, so a shared one-time-code autocomplete also marks a row
  const sized = inputs.filter((i) => parseInt(i.getAttribute("maxlength") || "0", 10) === 1);
  if (sized.includes(el) && sized.length >= 4) return sized;
  const tagged = inputs.filter((i) => OTP_AUTOCOMPLETE.test(i.getAttribute("autocomplete") || ""));
  if (tagged.includes(el) && tagged.length >= 4) return tagged;
  return null;
}

function fillOtp(/** @type {HTMLInputElement} */ field, /** @type {string} */ code) {
  const chars = code.replace(/[^A-Za-z0-9]/g, "").split("");
  const boxes = otpBoxGroup(field);
  otpFilling = true;
  try {
    if (!boxes) {
      field.focus();
      setValue(field, chars.join(""));
      return;
    }
    const start = Math.max(0, boxes.indexOf(field));
    chars.forEach((/** @type {string} */ c, /** @type {number} */ i) => {
      const box = boxes[start + i];
      if (!box) return;
      box.focus();
      setValue(box, c);
      // some widgets advance focus on keyup rather than on input
      box.dispatchEvent(new KeyboardEvent("keydown", { key: c, bubbles: true }));
      box.dispatchEvent(new KeyboardEvent("keyup", { key: c, bubbles: true }));
    });
    boxes[Math.min(start + chars.length - 1, boxes.length - 1)]?.focus();
  } finally {
    // release after the focus events settle
    setTimeout(() => { otpFilling = false; }, 0);
  }
}

/** @type {HTMLInputElement | null} */
let probedOtpField = null;
/** @type {ReturnType<typeof setTimeout> | undefined} */
let probedOtpTimer;

function otpTargetField() {
  const anchored = liveField(otpAnchor);
  if (anchored instanceof HTMLInputElement && anchored.isConnected && isOtpField(anchored)) return anchored;
  const a = deepActiveElement();
  if (a instanceof HTMLInputElement && isOtpField(a) && isVisible(a)) return a;
  return Array.from(document.querySelectorAll("input")).find((i) => isOtpField(i) && isVisible(i)) || null;
}

// no innerHTML on a page we dont control
function codeIcon() {
  const svg = createElement(Clock, { width: 17, height: 17, "stroke-width": 1.6, "aria-hidden": "true" });
  svg.style.opacity = "0.5";
  svg.style.flex = "none";
  return svg;
}

// rows: any[], code rows arrive from the background message
function appendOneTimeCodeRows(/** @type {HTMLElement} */ box, /** @type {HTMLInputElement} */ field, /** @type {any[]} */ rows, preferred = "") {
  for (const r of rows) {
    const isPreferred = !!preferred && !!r.username && usernameMatchesPage(r.username, preferred);
    const row = document.createElement("div");
    Object.assign(row.style, {
      padding: "8px 12px",
      cursor: "pointer",
      display: "flex",
      alignItems: "center",
      gap: "9px",
    });
    row.appendChild(codeIcon());
    const text = document.createElement("div");
    Object.assign(text.style, { minWidth: "0" });
    const label = document.createElement("div");
    label.textContent =
      r.source === "totp"
        ? r.domain
          ? t("codeFor", [r.domain])
          : t("codeTotp")
        : t("codeFromMessages");
    Object.assign(label.style, { fontWeight: "600", fontSize: "13px" });
    text.appendChild(label);
    if (r.username) {
      const sub = document.createElement("div");
      sub.textContent = r.username;
      Object.assign(sub.style, {
        fontSize: "12px",
        fontWeight: isPreferred ? "700" : "400",
        opacity: "0.65",
        marginTop: "1px",
        overflowWrap: "anywhere",
      });
      text.appendChild(sub);
    }
    row.appendChild(text);
    if (isPreferred) {
      const hint = document.createElement("span");
      hint.textContent = t("thisAccount");
      Object.assign(hint.style, {
        flex: "none",
        marginLeft: "auto",
        color: "#0a84ff",
        fontWeight: "600",
        fontSize: "12px",
      });
      row.appendChild(hint);
    }
    let filling = false;
    registerRow(row, async () => {
      if (filling) return;
      filling = true;
      otpAnchor = field;
      const resp = await chrome.runtime
        .sendMessage({ type: "inlineFillOneTimeCode", id: r.id })
        .catch((err) => (gone(err), { ok: false, error: String(err?.message ?? err) }));
      filling = false;
      if (resp?.ok && resp.filled) {
        removeSuggestion();
        return;
      }
      label.textContent = resp?.error || t("couldntFillCode");
      label.style.color = "#d70015";
    });
    box.appendChild(row);
  }
}

async function buildOneTimeCodeSuggestion(/** @type {HTMLInputElement} */ field) {
  await resolveLocale();
  if (otpFilling) return;
  const seq = ++offerSeq;
  let res;
  try {
    res = await chrome.runtime.sendMessage({ type: "inlineOneTimeCodes" });
  } catch {
    return;
  }
  if (seq !== offerSeq) return;
  // a split widget moves focus between its boxes during the lookup (react can swap the node), accept any box in the group
  const active = deepActiveElement();
  const group = otpBoxGroup(field);
  if (!field.isConnected || !(active === field || (group && /** @type {(Element | null)[]} */ (group).includes(active)))) return;
  if (active !== field && active instanceof HTMLInputElement) field = active;
  if (!res?.ok) return;
  const locked = !!res.locked;
  const preferred = findPageUsername(field);
  const rows = orderByPageUsername(res.rows || [], preferred);
  // a locked vault is worth a row only if this helper can offer codes at all
  if (!locked && !rows.length) return;
  if (locked && (res.supported === false || window !== window.top)) return;

  const box = buildSuggestionBox(field);
  if (locked) {
    const row = document.createElement("div");
    row.textContent = t("unlockCodes");
    Object.assign(row.style, { padding: "8px 10px", cursor: "pointer" });
    registerRow(row, () => buildLockedSuggestion(field, () => buildOneTimeCodeSuggestion(field)));
    box.appendChild(row);
    positionBox();
    return;
  }
  appendOneTimeCodeRows(box, field, rows, preferred);
  positionBox();
}

function onShortcut() {
  const a = deepActiveElement();
  if (a instanceof HTMLInputElement && isVisible(a) && frameIsSafe()) {
    if (isOtpField(a)) return void buildOneTimeCodeSuggestion(a);
    if (isLoginField(a)) return void buildOfferSuggestion(a);
  }
  if (window !== window.top) return;
  const target = Array.from(document.querySelectorAll("input")).find((i) => isVisible(i) && isLoginField(i));
  if (target) target.focus();
}

function buildChooser(/** @type {HTMLInputElement} */ field, /** @type {{ username?: string }[]} */ logins) {
  if (!logins.length) {
    removeSuggestion();
    return;
  }
  const box = buildSuggestionBox(field);
  mountLoginList(box, field, logins, false);
}

// what PassBridge saw in this frame plus its scrubbed HTML, for "Report this page"
function snapshotFrame() {
  const fields = Array.from(document.querySelectorAll("input, textarea, select"))
    .slice(0, 60)
    .map((el) => ({
      tag: el.tagName.toLowerCase(),
      type: el.getAttribute("type") || "",
      name: scrubAttr(el.getAttribute("name") || ""),
      id: scrubAttr(el.id || ""),
      autocomplete: el.getAttribute("autocomplete") || "",
      visible: isVisible(/** @type {HTMLElement} */ (el)),
      login: el instanceof HTMLInputElement && isLoginField(el),
      otp: el instanceof HTMLInputElement && isOtpField(el),
    }));
  const root = scrubTree(/** @type {Element} */ (document.documentElement.cloneNode(true)), (el) =>
    Array.from(el.attributes).some((a) => a.name.startsWith("data-passbridge")),
  );
  let html = root.outerHTML;
  const truncated = html.length > REPORT_FRAME_HTML_MAX;
  if (truncated) html = html.slice(0, REPORT_FRAME_HTML_MAX);
  return {
    url: scrubUrl(location.href),
    top: window === window.top,
    title: scrubAttr(document.title),
    safe: frameIsSafe(),
    blocked: hostBlocked(location.hostname, pbSettings.blockedDomains),
    fields,
    html,
    truncated,
  };
}

// excludes generic app hosting (firebaseapp, vercel) where anyone can deploy
const IFRAME_LOGIN_ALLOWLIST = [
  "accounts.google.com", "adyen.com", "affirm.com", "afterpay.com", "amazon.com", "amazoncognito.com",
  "appleid.apple.com", "atlassian.com", "auth0.com", "authkit.app", "awsapps.com", "b2clogin.com",
  "beyondidentity.com", "cash.app", "ciamlogin.com", "clearpay.co.uk", "clerk.accounts.dev", "clerk.com",
  "corbado.io", "cyberark.cloud", "delinea.app", "descope.com", "descope.io", "discord.com",
  "dropbox.com", "duosecurity.com", "dynamicauth.com", "facebook.com", "finicity.com", "force.com",
  "forgeblocks.com", "forgerock.com", "forgerock.io", "frontegg.com", "fusionauth.io", "github.com",
  "gitlab.com", "hanko.io", "idaptive.app", "idmsa.apple.com", "jumpcloud.com", "kakao.com", "kinde.com", "klarna.com",
  "line.me", "link.com", "linkedin.com", "live.com", "loginradius.com", "magic.link",
  "microsoftonline.com", "mojoauth.com", "moneydesktop.com", "naver.com", "okta-emea.com", "okta.com",
  "oktapreview.com", "onelogin.com", "openlogin.com", "ory.sh", "oryapis.com", "paypal.com",
  "phasetwo.io", "ping-eng.com", "pingidentity.com", "pingone.com", "plaid.com", "privy.io",
  "propelauth.com", "propelauthtest.com", "razorpay.com", "reddit.com", "sailpoint.com", "salesforce.com",
  "secureauth.com", "securid.com", "shop.app", "shopify.com", "slack.com", "spotify.com", "stripe.com",
  "stytch.com", "supertokens.com", "tink.com", "transmitsecurity.io", "truelayer.com", "twitch.tv",
  "twitter.com", "userfront.com", "venmo.com", "verify.ibm.com", "vk.com", "web3auth.io", "workos.com",
  "x.com", "xecurify.com", "yahoo.com", "yandex.com", "yandex.ru", "zitadel.cloud",
];

// suffix match so "clerk.accounts.dev" matches without matching a bare "accounts.dev"
function isAllowlistedLoginHost(/** @type {string} */ host) {
  host = host.toLowerCase();
  return IFRAME_LOGIN_ALLOWLIST.some((d) => host === d || host.endsWith("." + d));
}

function frameIsSafe() {
  try {
    if (!location.hostname || location.origin === "null") return false;
  } catch {
    return false;
  }
  if (window === window.top) return true;
  if (isAllowlistedLoginHost(location.hostname)) return true;
  try {
    return location.origin === window.top?.location.origin;
  } catch {
    return false;
  }
}

// your own Apple sign-in: ask the background to read Apple's prompt and fill this field. It decides by host, switch and limits; nothing comes back
let userCodeBusy = false;
let userCodeAt = 0;
function requestUserCode(/** @type {HTMLInputElement} */ field) {
  // our own fill moves focus through the boxes, and a half-filled group is not asking for a code
  if (userCodeBusy || otpFilling || field.value || Date.now() - userCodeAt < 10000) return;
  if ((otpBoxGroup(field) || []).some((b) => b.value)) return;
  userCodeBusy = true;
  userCodeAt = Date.now();
  chrome.runtime
    .sendMessage({ type: "userCodeRequest" })
    .catch(gone)
    .finally(() => {
      userCodeBusy = false;
    });
}

async function onFocusIn(/** @type {{ target: EventTarget | null, composedPath?: () => EventTarget[] }} */ e) {
  if (!life.alive()) return life.teardown();
  if (credFilling) return;
  if (hostBlocked(location.hostname, pbSettings.blockedDomains)) return;
  const path = typeof e.composedPath === "function" ? e.composedPath() : [];
  if (suggestionHost && (e.target === suggestionHost || path.includes(suggestionHost))) return;
  // focusin from inside a shadow root retargets to the host, composedPath has the real input
  const field = path[0] || e.target;
  if (field instanceof HTMLInputElement && field.type === "password") everPassword.add(field);
  if (field instanceof HTMLInputElement && isOtpField(field) && isVisible(field)) {
    requestUserCode(field);
    if (!frameIsSafe() || pbSettings.inlineMenuVisibility === "off") return;
    placeFieldIcon(field);
    if (pbSettings.inlineMenuVisibility === "on-click") return;
    buildOneTimeCodeSuggestion(field);
    return;
  }
  if (!(field instanceof HTMLInputElement) || !isLoginField(field)) {
    removeIcon();
    return;
  }
  if (!frameIsSafe() || pbSettings.inlineMenuVisibility === "off") return;
  placeFieldIcon(field);
  if (pbSettings.inlineMenuVisibility === "on-click") return;
  // still offer on a pre-filled field (apple/chrome do), only stay quiet if we just filled it
  const v = (field.value || "").trim();
  if (v) {
    const justOurs =
      lastAutofill &&
      lastAutofill.host === location.hostname &&
      Date.now() - lastAutofill.at < 8000 &&
      (v === (lastAutofill.username || "") || (await passwordsMatch(lastAutofill.passwordHash, v)));
    if (justOurs) {
      removeSuggestion();
      return;
    }
  }
  buildOfferSuggestion(field);
}

listen(document, "focusin", onFocusIn, true);
/** @type {HTMLInputElement | null} */
let contextField = null;
listen(document, "contextmenu", (e) => {
  const t = eventField(e);
  contextField = t instanceof HTMLInputElement ? t : null;
}, true);
// capture so Enter is intercepted before the page's own submit handling
listen(document, "keydown", onSuggestionKeydown, true);
// focusing auto-scrolls the field, which used to fire this and kill the offer
const repositionAll = () => {
  positionBox();
  repositionIcon();
};
listen(document, "scroll", repositionAll, true);
listen(window, "resize", repositionAll, true);
// focus moving into the box (inline PIN field) is kept
listen(
  document,
  "focusout",
  (e) => {
    const target = eventField(e);
    if (!suggestionEl) {
      const iconField = iconHost?._pbField;
      if (iconField && target === iconField) {
        setTimeout(() => {
          if (iconHost?._pbField === iconField && deepActiveElement() !== iconField) removeIcon();
        }, 0);
      }
      return;
    }
    if (target !== anchorField && e.target !== suggestionHost) return;
    const next = e.relatedTarget;
    if (
      next instanceof Node &&
      (next === suggestionHost ||
        next === iconHost ||
        next === anchorField ||
        next === loginSearchEl ||
        suggestionHost?.contains(next) ||
        suggestionEl.contains(next))
    ) {
      return;
    }
    // closed shadow often reports the next focus as null or the host
    if (document.activeElement === suggestionHost) return;
    const gen = menuGen;
    const field = anchorField;
    setTimeout(() => {
      if (gen !== menuGen || !suggestionEl) return;
      const active = document.activeElement;
      if (active === field || active === suggestionHost || active === iconHost) return;
      if (suggestionHost?.contains(active) || suggestionEl?.contains(active)) return;
      removeSuggestion();
      if (deepActiveElement() !== iconHost?._pbField) removeIcon();
    }, 0);
  },
  true,
);
listen(
  document,
  "mousedown",
  (e) => {
    const target = eventField(e);
    if (!suggestionEl) {
      // focusin won't fire for the field that already has focus
      if (e.isTrusted && e.button === 0 && target instanceof HTMLInputElement && target === deepActiveElement()) {
        onFocusIn({ target, composedPath: () => [target] });
      }
      return;
    }
    if (eventHitsMenu(e)) return;
    if (target === anchorField) return;
    // another login field's focusin rebuilds the offer, closing here first would race
    if (target instanceof HTMLInputElement && isLoginField(target)) return;
    removeSuggestion();
  },
  true,
);

let lastSaveKey = "";
let lastSaveAt = 0;

const SUBMITY_LABEL =
  /\b(sign[\s-]?in|sign[\s-]?up|log[\s-]?in|register|create[\s-]?account|save|update|reset|confirm|done|set|apply|activate|enroll|finish|proceed|verify|join|change[\s-]?password|continue|next|submit)\b/i;

// ids and names are split into words ("loginBtn", "save_pw", "find-pwd"). whole words only:
// bare substrings made "offset", "context" and "datasets" submit buttons
const SUBMITY_WORDS = new Set(["next", "done", "save", "set", "apply", "reset", "confirm", "continue", "submit", "login", "signin", "logon"]);
// compounds with no separator ("findpwd", "dologin", "resetpassword") still count by their ending
const SUBMITY_ENDINGS = /(pwd|password|passwd|submit|login|signin)$/;
// a show-password eye or other toggle sits in the form and is never a submit
const TOGGLE_WORDS = new Set(["show", "hide", "toggle", "reveal", "eye", "visibility", "view", "peek", "unmask", "mask"]);
const NOT_SUBMIT_WORDS = new Set(["forgot", "cancel"]);

function attrWords(/** @type {unknown} */ text) {
  return String(text || "")
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(Boolean);
}

function submityAttr(/** @type {string} */ attrs) {
  const words = attrWords(attrs);
  if (words.some((w) => NOT_SUBMIT_WORDS.has(w))) return false;
  // a bare "password" or "pwd" names the field it sits next to, the compound is the action
  return words.some((w) => {
    if (SUBMITY_WORDS.has(w)) return true;
    const m = SUBMITY_ENDINGS.exec(w);
    return !!m && w.length > m[1].length;
  });
}

// attributes, not the visible label: "Sign in to view" is still a submit
function isToggleControl(/** @type {Element} */ el) {
  if (el.hasAttribute("aria-pressed")) return true;
  const attrs = ["name", "id", "class", "aria-label", "title", "data-testid"].map((a) => el.getAttribute(a) || "").join(" ");
  if (attrWords(attrs).some((w) => TOGGLE_WORDS.has(w))) return true;
  return /^\s*(show|hide|reveal|toggle)\b/i.test(el.textContent || /** @type {HTMLInputElement} */ (el).value || "");
}

function isSubmitControl(/** @type {unknown} */ el) {
  if (!(el instanceof Element)) return false;
  // button.value or input.value, both strings
  const value = /** @type {HTMLInputElement} */ (el).value;
  const tag = el.tagName.toLowerCase();
  const type = (el.getAttribute("type") || "").toLowerCase();
  if ((tag === "button" || tag === "input") && type === "submit") return true;
  const attrs = `${el.getAttribute("name") || ""} ${el.id || ""}`;
  if (tag === "button" && (type === "" || type === "button")) {
    if (isToggleControl(el)) return false;
    return SUBMITY_LABEL.test(el.textContent || value || "") || submityAttr(attrs);
  }
  // old-school pages (tplink) submit via <input type=button value="OK">
  if (tag === "input" && type === "button") {
    if (isToggleControl(el)) return false;
    return SUBMITY_LABEL.test(value || "") || submityAttr(attrs);
  }
  // styled div/a with role=button (sling reset pages)
  if ((el.getAttribute("role") || "").toLowerCase() === "button" || tag === "a") {
    return SUBMITY_LABEL.test((el.textContent || attrBlob(/** @type {HTMLInputElement} */ (el))) ?? "");
  }
  return false;
}

/** @typedef {{ querySelectorAll?: ParentNode["querySelectorAll"] } | null | undefined} Scope */
function collectSubmittedCredentials(/** @type {Scope} */ scope) {
  const root = /** @type {ParentNode} */ (scope && scope.querySelectorAll ? scope : document);
  const inputs = Array.from(root.querySelectorAll("input"));
  // a show-password toggle leaves the field type=text at submit
  const pws = inputs.filter((i) => isPasswordish(i) && i.value);
  if (!pws.length) return null;
  // "last" alone saved the OLD password when current sat below new + confirm
  let password = pws[pws.length - 1].value;
  const counts = new Map();
  for (const p of pws) counts.set(p.value, (counts.get(p.value) || 0) + 1);
  const dup = [...counts.entries()].find(([, n]) => n >= 2);
  const marked = pws.find((p) => (p.getAttribute("autocomplete") || "").toLowerCase().includes("new-password"));
  if (dup) password = dup[0];
  else if (marked) password = marked.value;
  const firstPw = pws[0];
  const before = (/** @type {HTMLInputElement} */ el) => el.compareDocumentPosition(firstPw) & Node.DOCUMENT_POSITION_FOLLOWING;

  // a password value in the username slot is what got saved on toggled reset forms
  const pwValues = new Set(pws.map((p) => p.value));
  const usable = (/** @type {HTMLInputElement} */ i) => !isPasswordish(i) && !pwValues.has(i.value.trim());

  const strict = inputs.filter((i) => isUsernameField(i) && i.value && usable(i));
  const strictBefore = strict.filter(before);
  /** @type {HTMLInputElement | null} */
  let userEl = strictBefore.length ? strictBefore[strictBefore.length - 1] : strict[0] || null;

  // reject junk so a reset doesnt save "9" as the name
  if (!userEl) {
    const looksLikeUsername = (/** @type {string | null | undefined} */ v) => {
      v = (v || "").trim();
      if (v.length < 3) return false;
      if (/^\d+$/.test(v) && v.length < 6) return false; // a short number is a code, not a name
      return true;
    };
    const guess = inputs.filter((i) => {
      if (!i.value || !usable(i)) return false;
      if (isOtpField(i) || isSearchOrComboField(i)) return false;
      const t = (i.type || "text").toLowerCase();
      if (!["text", "email", "tel", ""].includes(t)) return false;
      if (NONLOGIN_HINT.test(attrBlob(i))) return false;
      if (!looksLikeUsername(i.value)) return false;
      return before(i);
    });
    userEl = guess.length ? guess[guess.length - 1] : null;
  }

  // a change form's last field is often the current password, so the caller can spot a generated value that isnt last
  return { username: (userEl?.value || "").trim(), password, allPasswords: pws.map((p) => p.value) };
}

function anchorPwField(/** @type {Scope} */ root) {
  const scope = /** @type {ParentNode} */ (root && root.querySelectorAll ? root : document);
  const pws = Array.from(scope.querySelectorAll("input")).filter(isPasswordish);
  return pws.find(isVisible) || pws[0] || null;
}

// awaiting the lookup here lost the save on a redirect
async function maybeOfferSave(/** @type {Scope | HTMLFormElement | Document} */ scope) {
  if (!frameIsSafe()) return;
  const cred = collectSubmittedCredentials(scope);
  if (!cred || !cred.password) return;

  let generated = false;
  let savePassword = cred.password;
  const generatedHash = lastGenerated && Date.now() - lastGenerated.at < 600000 ? await lastGenerated.passwordHash : "";
  if (generatedHash) {
    for (const candidate of cred.allPasswords || []) {
      if (await passwordsMatch(generatedHash, candidate)) {
        generated = true;
        savePassword = candidate;
        break;
      }
    }
  }

  // what we filled in this frame, if it was recent enough to be the same login attempt
  const filled = !generated ? lastAutofill : null;
  const filledHere = !!filled && filled.host === location.hostname && !!filled.passwordHash && Date.now() - filled.at < 300000;
  const unchangedAfterFill = filledHere && (await passwordsMatch(filled.passwordHash, cred.password));

  // a login we just autofilled unchanged is not a save
  if (unchangedAfterFill) {
    console.debug("[PassBridge] save skipped: recently autofilled");
    return;
  }

  // we filled the vault's value and the form submitted a different one: the user retyped it, so
  // the saved password is stale. That is a password change even on a one-field login form.
  const correctedAfterFill = filledHere && !unchangedAfterFill;

  // 15s covers the click+submit+Enter burst ("shows up twice" fix)
  const key = `${location.hostname} ${cred.username || ""}`;
  const now = Date.now();
  if (key === lastSaveKey && now - lastSaveAt < 15000) return;
  lastSaveKey = key;
  lastSaveAt = now;

  const root = /** @type {ParentNode} */ (scope && scope.querySelectorAll ? scope : document);
  const pwInputs = Array.from(root.querySelectorAll("input")).filter(isPasswordish);
  const newPwCtx = newPasswordContext({
    generated,
    passwordCount: (cred.allPasswords || []).length,
    hasNewPasswordMark: pwInputs.some((p) => (p.getAttribute("autocomplete") || "").toLowerCase().includes("new-password")),
    correctedAfterFill,
  });

  // fire and forget, awaiting would let a navigating submit kill us
  console.debug("[PassBridge] handing save to background", {
    host: location.hostname,
    generated,
    newPwCtx,
  });
  chrome.runtime
    .sendMessage({
      type: "resolveSave",
      username: cred.username,
      password: savePassword,
      generated,
      newPwCtx,
    })
    .catch(gone);
}

listen(
  document,
  "submit",
  (e) => {
    if (!e.isTrusted) return;
    removeSuggestion();
    maybeOfferSave(e.target);
  },
  true,
);
listen(
  document,
  "click",
  (e) => {
    if (!e.isTrusted || !(e.target instanceof Element)) return;
    const ctrl = /** @type {HTMLButtonElement | null} */ (e.target.closest('button, input[type=submit], input[type=button], [role="button"], a'));
    if (ctrl && isSubmitControl(ctrl)) maybeOfferSave(ctrl.form || document);
  },
  true,
);
listen(
  document,
  "keydown",
  (e) => {
    if (!e.isTrusted || e.key !== "Enter") return;
    const t = e.target;
    if (t instanceof HTMLInputElement && (isPasswordField(t) || isUsernameField(t))) {
      removeSuggestion(); // formless submit, Enter doesnt fire a submit event
      maybeOfferSave(t.form || document);
    }
  },
  true,
);

pbSettingsLoaded.then(() => {
  const a = deepActiveElement();
  if (a instanceof HTMLInputElement) onFocusIn({ target: a, composedPath: () => [a] });
});

if (window === window.top) {
  const tryPageLoadFill = async () => {
    await pbSettingsLoaded;
    if (!pbSettings.autofillOnPageLoad || !frameIsSafe() || !autoUiAllowed()) return;
    chrome.runtime.sendMessage({ type: "inlineLogins" }).then((res) => {
      if (!res?.ok || res.locked || res.logins?.length !== 1) return;
      const field = Array.from(document.querySelectorAll("input")).find((i) => isVisible(i) && isLoginField(i));
      if (!field || (field.value || "").trim()) return;
      fillAnchor = field;
      chrome.runtime.sendMessage({ type: "inlineFill", loginName: res.logins[0] }).catch(gone);
    }).catch(gone);
  };
  if (document.readyState === "complete") tryPageLoadFill();
  else listen(window, "load", tryPageLoadFill, { once: true });
}

installQrPage(listen);
