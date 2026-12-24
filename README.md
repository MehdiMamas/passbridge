<p align="center">
  <img src="icons/icon128.png" width="96" height="96" alt="PassBridge logo">
</p>

<h1 align="center">PassBridge</h1>

> [!IMPORTANT]
> **PassBridge is retired.** I've moved to [Better Passwords](https://github.com/fanckush/better-passwords-extension) by [@fanckush](https://github.com/fanckush), and that's where I help out now. I won't be adding features here.
>
> **If you use PassBridge:** it keeps working for now, but if Apple or Chrome changes something, I don't plan to fix it. I recommend switching to Better Passwords. Your passwords stay in iCloud Passwords, so there's nothing to move. Turn PassBridge off once the new one works.
>
> **If you turned on "Use passkeys on this PC" (Windows):** those passkeys work only through PassBridge. Before you remove it, add another way to sign in on each of those sites. Until then, don't delete the `passkeys.passbridge.invalid` entries in your Passwords app.
>
> **If you want the code:** take whatever you like, no need to ask. It's under [GPL-3.0](LICENSE), and the parts from other projects are listed in [NOTICE](NOTICE).
>
> Thank you to everyone who used it, reported problems and sent fixes.

<p align="center">
  iCloud Passwords in Chrome, with the autofill behavior of the Bitwarden extension.
  macOS and Windows. Not affiliated with Apple or Bitwarden.
</p>

<p align="center">
  <a href="https://github.com/MehdiMamas/passbridge/actions/workflows/ci.yml"><img src="https://github.com/MehdiMamas/passbridge/actions/workflows/ci.yml/badge.svg" alt="CI"></a>
  <a href="https://github.com/MehdiMamas/passbridge/releases/latest"><img src="https://img.shields.io/github/v/release/MehdiMamas/passbridge" alt="Latest release"></a>
  <a href="LICENSE"><img src="https://img.shields.io/github/license/MehdiMamas/passbridge" alt="License: GPL-3.0"></a>
  <a href="https://scorecard.dev/viewer/?uri=github.com/MehdiMamas/passbridge"><img src="https://api.scorecard.dev/projects/github.com/MehdiMamas/passbridge/badge" alt="OpenSSF Scorecard"></a>
  <a href="https://codecov.io/gh/MehdiMamas/passbridge"><img src="https://codecov.io/gh/MehdiMamas/passbridge/graph/badge.svg" alt="codecov"></a>
  <a href="https://www.bestpractices.dev/projects/17258"><img src="https://www.bestpractices.dev/projects/17258/badge" alt="OpenSSF Best Practices"></a>
</p>

<p align="center">🇨🇳 <a href="README.zh-CN.md">简体中文</a></p>

<p align="center">
  <img src="docs/demo.gif" width="620" alt="Clicking a username field on a sign-in page and picking a saved login fills both fields">
</p>

PassBridge started as a fork of [Open Passwords](https://github.com/ManiForoughi2/open-passwords). It speaks Apple's native-messaging protocol (`com.apple.passwordmanager`) so the live vault stays in iCloud, and it takes field detection lists from [Bitwarden's browser extension](https://github.com/bitwarden/clients). How to pull a newer Bitwarden, au2001, or open-passwords commit is in [UPSTREAMS.md](UPSTREAMS.md).

Start here: **[SETUP.md](SETUP.md)** for macOS and Windows. The built extension is attached to each [release](https://github.com/MehdiMamas/passbridge/releases). Unzip it and load that folder unpacked.

Quick install (details and checks in [SETUP.md](SETUP.md)):

1. Turn off Apple's own iCloud Passwords extension in Chrome. Both use the same extension id.
2. Download `passbridge.zip` from the [latest release](https://github.com/MehdiMamas/passbridge/releases/latest) and unzip it.
3. Open `chrome://extensions`, turn on Developer mode, click Load unpacked and choose the unzipped folder.
4. Click the toolbar icon and type the 6-digit code that macOS or iCloud for Windows shows.
5. Optional helper: on macOS run `sh native/install.sh` from `passbridge-macos-helper.zip`; on Windows unzip `passbridge-windows-helper.zip` and double-click `install.cmd`.

<p align="center">
  <img src="docs/images/popup-light.png" width="300" alt="PassBridge popup with saved logins for the current site">
  <img src="docs/images/popup-dark.png" width="300" alt="The same popup in dark mode">
</p>

<p align="center">
  <img src="docs/images/inline-menu.png" width="440" alt="Inline menu open on a sign-in form, with the PassBridge icon in the email field">
</p>

<p align="center">
  <img src="docs/images/save-bar.png" width="380" alt="Save prompt. Confirming it opens Apple's own save sheet.">
</p>

## What you get

- An inline menu on login fields, with an icon in the field, keyboard navigation, and a top-layer popover the page cannot cover.
- Ctrl/Cmd+Shift+L to fill and cycle matching logins. A toolbar badge with the count.
- A right-click menu to fill, copy a username, password, or verification code, or generate a password.
- A save / update bar that hands the password to Apple's own save sheet. Nothing is written without that sheet.
- Verification codes from the Passwords app, and links that open the entry in the Passwords app.

## Updates

PassBridge checks for a new release every 30 minutes, and the Updates tab in Settings has a Check now button. Install the helper once and updates then install by themselves:

- **macOS:** `sh native/install.sh`, as in [SETUP.md](SETUP.md).
- **Windows:** install [Python](https://www.python.org/downloads/), unzip `passbridge-windows-helper.zip` from the [latest release](https://github.com/MehdiMamas/passbridge/releases/latest) and double-click `install.cmd`, then fully quit and reopen Chrome.

Without the helper, each update asks you to pick the PassBridge folder, and on Windows Chrome asks "Save X.js?" for every file. See [SETUP.md](SETUP.md#automatic-updates-windows).

## What stays Apple's

- The 6-digit pairing code once per browser launch, and Touch ID or Windows Hello when the vault asks.
- Matching a login to a site. The helper does that. There is no per-item "exact URL" rule.
- Passkeys. Chrome on macOS uses iCloud Keychain passkeys itself. On Windows, use your iPhone through the QR code in Chrome's passkey dialog. PassBridge stores and signs no passkeys unless you turn on the optional Windows passkey store in Options. See [SETUP.md](SETUP.md#passkeys).
- No Linux, and no Chrome Web Store listing. The helper only accepts Apple's extension id, so this copy is loaded unpacked. See [SETUP.md](SETUP.md).

## Credits

- [ManiForoughi2/open-passwords](https://github.com/ManiForoughi2/open-passwords) (Apache-2.0), the client PassBridge started from.
- [au2001/icloud-passwords-firefox](https://github.com/au2001/icloud-passwords-firefox) (Apache-2.0), the protocol implementation in `src/apple/`.
- [bitwarden/clients](https://github.com/bitwarden/clients) (GPL-3.0), the autofill field lists. Snapshot under `vendor/bitwarden/`. Nothing from `bitwarden_license/` is included.
- [Open Runde](https://github.com/lauridskern/open-runde) (SIL OFL 1.1), the interface font. The license text is in `fonts/OFL.txt`.

Contributors:

- [Mahmuthan Elbir (@mahelbir)](https://github.com/mahelbir): the "Fill and save on HTTP pages" setting ([#33](https://github.com/MehdiMamas/passbridge/pull/33)) and verification codes grouped under their logins in the popup ([#34](https://github.com/MehdiMamas/passbridge/pull/34)).

See [NOTICE](NOTICE). License: GPL-3.0, see [LICENSE](LICENSE).

"Apple", "iCloud", and "Passwords" are trademarks of Apple Inc. "Bitwarden" is a trademark of Bitwarden Inc.

## Development
Run `pnpm exec lefthook install` once per clone. It adds a pre-push hook that runs `pnpm typecheck` and `pnpm test:unit` (about 30 seconds). Build and test details are in `AGENTS.md`.
