# Changelog

All notable changes to this plugin are recorded here. The version in
`package.json` is what the DSH plugin manager and the plugin market show.

## 0.3.5 — 2026-11-28

Follow-ups from watching 0.3.4 on the webview carrier.

### Tab reporting

- **A tab that is not on screen keeps its address.** The listing read the URL and title off the
  rendered webview only, so the live page showed as `(untitled)` and `access_browser_status`
  counted it as idle. It now falls back to the address the sidebar recorded when the tab was
  opened, which is what the "is this blank?" questions should be asked of.

### Tab collection

- **Only tabs this plugin opened are eligible.** Blank adoption of unknown tabs is gone: a tab
  whose address cannot be read could be a page that simply is not rendered, and closing it would
  throw away the user's page. The over-budget rule still trims the agent's own tabs, and reuse
  keeps the count low, so nothing accumulates.

Measured on 0.3.4 before this change: two tabs before a six-navigation batch, two after it, and
two after another open — the pile-up is gone; only the reporting and the collection rule needed
tightening.
## 0.3.4 — 2026-11-28

Two bugs found by running 0.3.3 on a machine whose bridge had been removed.

### Browser

- **`access_browser_status` works with no bridge.** It returned `undefined` for
  port/pid, and a closed output schema rejects that ("value is not lossless
  JSON"). The fields are now only present when the probe actually read them, and
  the review suite runs the shipped bundle's status tool to keep it that way.
- **Reuse is decided from sidebar state, not the DOM.** A conversation's tab that
  was not the one on screen had no webview to find, so "no webview" was read as
  "no tab" and a new one was placed — which is how a single open still added a tab
  when the panel was collapsed. `open` and `ensureBrowserForSite` now pick the
  conversation's tab from `sidebarRight.openTabs`, focus it, wait for its webview,
  and navigate that; a new tab is placed only when the conversation genuinely has
  none.
## 0.3.3 — 2026-11-28

Tabs, properly this time. The review counted twenty after one task; 0.3.1 fixed
the CDP half, 0.3.2 the renderer half, and this release makes the policy one
thing instead of two behaviours.

### Tab policy

- **One page per conversation, reused.** Navigating drives the page the
  conversation already shows; only `newTab: true` adds one. This is the model the
  Playwright and Chrome DevTools MCP servers use — navigate drives the current
  page, tabs are explicit.
- **At most three agent tabs, and only ours are ever closed.** The oldest of the
  agent's own tabs goes first when the budget is exceeded; a tab the human opened
  with a page in it is never a candidate.
- **Blank leftovers age out.** A tab that has shown nothing for 45 seconds is
  collected; a blank tab nobody claims is adopted first, so pages left by older
  builds disappear too.
- **Renderer operations are scoped to the conversation.** The webview path used
  to drive "whatever is on screen", which could act on another conversation's page
  after a switch; it now asks the sidebar for this session's tabs.
- **One browser call at a time per conversation.** Opens and batches queue behind
  each other, so two flows cannot race for the same page.
- Both carriers implement the same rules (`sameTarget`/`samePage`, one
  `tab-policy.ts` decision), and the review suite covers the budget, ownership and
  idle cases (31 checks).
## 0.3.2 — 2026-11-28

### Browser

- **The renderer carrier reuses its page too.** `openInBuiltinBrowser` and `ensureBrowserForSite` called
  `sidebarRight.openTabIn(sessionId, 'browser', {url})` on every request, which places a tab per call — the
  second half of the "twenty tabs after one task" report. Both now drive the page that is already on screen and
  navigate it only when the target differs; a new tab is placed only when there is no page at all.
- **Idle renderer tabs are collected.** After a successful open, blank/untitled browser tabs in this conversation
  are closed (at most a handful per call, never the page showing a site).
- `samePage` (renderer) is exported and covered by the review suite alongside the CDP `sameTarget`, so both
  carriers agree on when an address counts as the same page.
## 0.3.1 — 2026-11-28

Fixes from the 2026-11-28 usage review (`docs/REVIEW-2026-11-28.md`).

### Browser

- **Bridge diagnostics instead of a third party's error.** `access_browser_status` reports the carrier, the
  current page, the tab count and one of five bridge states — missing, unreadable, stale (a file left by a shell
  that exited), dead (a live pid with no listener), bad-token (the shell rotated it) — each with the next step.
  `access_page_state` and the autofill paths ask the carrier, not "is a plugin installed", so a dead bridge no
  longer sends every fill into "the selected DSH sidebar is not connected".
- **Install tells the truth.** `access_install_browser_bridge` watches the bridge after the maintenance route
  accepts the request and reports failure when it never comes up; an accepted request that nothing acted on is
  no longer reported as success.
- **Tabs are reused.** `open` resolves the conversation's page once and navigates it; passing the target to the
  panel used to place a second tab on every call (one task left 20, 8 of them blank). Blank pages left behind by
  a replaced carrier are collected, and `snapshot`/`read`/`status` report the carrier and tab count.
- **`access_browser_do` runs without the bridge.** The same steps execute sequentially on the built-in webview
  (new `browser.eval` renderer op), with per-step results and a failure that names its step, instead of
  "batching needs the bridge".
- **Carrier and health are visible**: the first line of `snapshot`/`read` says which carrier answered.

### Reading pages

- `access_browser_snapshot` and `access_browser_read` take `selector` to read one region instead of a whole
  dashboard (a Cloudflare page's sidebar used to fill the character budget before the content).
- `access_browser_view(find)` returns the first match's viewport coordinates and a snippet, so a find can be
  followed by a click instead of a full snapshot.

### Credentials

- **Agent secrets**: a vault entry can be a named token the agent may use but never read.
  `access_credential_card(kind=secret)` saves one; `access_secret_call` substitutes `{{secret}}` into the URL,
  headers or body of one request, drops it, and scrubs it from the response. `access_secret_list` lists names.
  Secrets never take part in autofill.
- A locked vault now says how to unlock it instead of only that it is locked.
- `access_browser_file` names the valid actions when given an unknown one.
## 0.3.0 — 2026-11-18

The browser half was rebuilt around the desktop bridge instead of a third-party
tool layer, which is what makes it survive a restart.

### Browser

- **One toolset, two carriers.** `access_browser_*` is always registered and drives
  the official sidebar panel over Chrome DevTools Protocol (`ensureSidebar` + `cdp`
  from the `dsh-builtin-browser` bridge), falling back to DSH's built-in sidebar
  webview when no bridge is installed. The model never picks a carrier.
- **`access_browser_do`** runs a whole flow — open, tap, field, type, key, scroll,
  sleep, wait_text, wait_gone, wait_url, wait_idle, eval, check — in one call.
  Measured on a real sign-in-and-create-a-key task: 20+ separate calls took 45.6 s
  and failed; one batch took 2.4 s.
- **Self-healing pages.** A webview the shell stopped rendering keeps answering the
  page list while every CDP command hangs; the driver now pings the page it resolved
  and closes/replaces a frozen one. A page the bridge's panel op refuses is found
  through the shell's own page list instead.
- **Sign-in over CDP.** Credential and TOTP filling go through the same driver
  (measured 7 ms against a local form), with the renderer webview as the fallback.
- **Settings → Access → Browser engine** is now a three-step panel: install the
  shared browser, install the sidebar bridge (which needs a restart), or toggle the
  carrier once both are present.

### Credentials

- Multi-account sites with an explicit primary account (the oldest saved one is used
  when none is marked), account-specific `access_autofill` / `access_login`, TOTP,
  encrypted export/import and Chrome/Bitwarden CSV import.
- Silent fill stays the default: a matching credential fills without a card, and only
  MFA, an OAuth consent screen or a CAPTCHA reaches the user.

### Connectors

- GitHub, Notion, Slack, email (Gmail, QQ, 163, 126, iCloud, Yahoo, custom IMAP/SMTP),
  Outlook / Microsoft 365, Custom REST and MCP over stdio or Streamable HTTP.
- Write actions go through DSH approval; results are scrubbed of tokens and passwords.

### Compatibility and packaging

- Floor-only peer ranges (`@deepseek-ai/cordis >=4.1.0`, `@deepseek-ai/dsh-tools
  >=0.2.2-rc.1`, `engines.dsh >=0.2.2-rc.1`) plus a compatibility layer, so a DSH
  patch or release-candidate bump no longer disables the plugin.
- Built-in OAuth clients are injected at build time from a gitignored
  `secrets.local.json`, so no credential lives in this repository.
- Seven test suites (compatibility, connectors, approval, browser setup, bridge
  protocol, unit checks, activation) run in CI on every push.
