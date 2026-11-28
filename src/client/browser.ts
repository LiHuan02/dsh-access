import { hostOf } from './match'

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

function hiddenByAncestor(element: any): boolean {
  let node: any = element
  while (node && node !== document.body) {
    try {
      if (typeof node.hasAttribute === 'function' && (node.hasAttribute('hidden') || node.getAttribute('aria-hidden') === 'true')) return true
    } catch {
      // ignore
    }
    node = node.parentElement
  }
  return false
}

export function findBrowserWebview(): any {
  const webviews = Array.from(document.querySelectorAll('webview[data-sidebar-browser-frame="webview"]')) as any[]
  const usable = webviews.filter((element) => element.isConnected && !hiddenByAncestor(element))
  const visible = usable.find((element) => {
    try {
      const rect = element.getBoundingClientRect()
      if (rect.width <= 0 || rect.height <= 0) return false
      if (typeof element.checkVisibility === 'function') {
        return element.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true })
      }
      return true
    } catch {
      return false
    }
  })
  return visible ?? usable[0] ?? webviews[0] ?? null
}

export function hasIframeBrowser(): boolean {
  return document.querySelector('iframe[data-sidebar-browser-frame="iframe"]') !== null
}

export function activeBrowserUrl(): string {
  try {
    const webview = findBrowserWebview()
    return webview && typeof webview.getURL === 'function' ? String(webview.getURL() ?? '') : ''
  } catch {
    return ''
  }
}

export function waitForBrowserWebview(timeoutMs: number): Promise<any> {
  return new Promise((resolve, reject) => {
    const started = Date.now()
    const tick = () => {
      const element = findBrowserWebview()
      if (element) {
        resolve(element)
        return
      }
      if (Date.now() - started > timeoutMs) {
        reject(new Error(hasIframeBrowser()
          ? 'The sidebar browser is running as a sandboxed iframe in this browser; browser automation requires the DSH desktop app.'
          : 'The built-in sidebar browser did not appear. Open a Browser tab in the right sidebar and try again.'))
        return
      }
      setTimeout(tick, 100)
    }
    tick()
  })
}

export function waitForDomReady(webview: any, timeoutMs: number): Promise<void> {
  try {
    const current = typeof webview.getURL === 'function' ? webview.getURL() : ''
    if (typeof current === 'string' && current !== '') return Promise.resolve()
  } catch {
    // fall through to the event
  }
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      cleanup()
      reject(new Error('The built-in sidebar browser did not become ready in time.'))
    }, timeoutMs)
    const onReady = () => {
      cleanup()
      resolve()
    }
    const cleanup = () => {
      clearTimeout(timer)
      try {
        webview.removeEventListener('dom-ready', onReady)
      } catch {
        // ignore
      }
    }
    try {
      webview.addEventListener('dom-ready', onReady)
    } catch (error) {
      cleanup()
      reject(error instanceof Error ? error : new Error(String(error)))
    }
  })
}

export function waitForLoad(webview: any, timeoutMs: number): Promise<void> {
  try {
    if (typeof webview.isLoading === 'function' && !webview.isLoading()) return Promise.resolve()
  } catch {
    return Promise.resolve()
  }
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      cleanup()
      resolve()
    }, timeoutMs)
    const finish = () => {
      cleanup()
      resolve()
    }
    const cleanup = () => {
      clearTimeout(timer)
      try {
        webview.removeEventListener('did-finish-load', finish)
        webview.removeEventListener('did-fail-load', finish)
      } catch {
        // ignore
      }
    }
    try {
      webview.addEventListener('did-finish-load', finish)
      webview.addEventListener('did-fail-load', finish)
    } catch {
      cleanup()
      resolve()
    }
  })
}

/** Same page after a redirect, hash route or trailing slash counts as the same. */
export function samePage(current: string, wanted: string): boolean {
  if (current === '' || wanted === '') return false
  const normalise = (value: string): string => {
    try {
      const url = new URL(value)
      return `${url.origin}${url.pathname.replace(/\/+$/, '')}${url.search}`
    } catch {
      return value
    }
  }
  return normalise(current) === normalise(wanted)
}

/** Point an existing page at `url`, unless it is already there. */
async function driveWebview(webview: any, url: string): Promise<any> {
  await waitForDomReady(webview, 12000)
  const current = typeof webview.getURL === 'function' ? String(webview.getURL() ?? '') : ''
  if (!samePage(current, url)) {
    try {
      await webview.loadURL(url)
    } catch (error: any) {
      const code = error?.code ?? error?.errno
      if (code !== 'ERR_ABORTED' && code !== -3) throw error
    }
    await waitForLoad(webview, 15000)
  }
  const finalUrl = typeof webview.getURL === 'function' ? webview.getURL() : url
  const title = typeof webview.getTitle === 'function' ? webview.getTitle() : ''
  return { ok: true, url: finalUrl || url, title: title || '' }
}

/** The ids of this conversation's browser tabs, from sidebar state (not the DOM). */
function sessionTabIds(ctx: any, sessionId: string): Array<{ tabId: string; address: string }> {
  const sidebar = ctx?.get?.('sidebarRight')
  const store = sidebar?.openTabs
  const snapshot = typeof store?.getSnapshot === 'function' ? store.getSnapshot() : []
  return (Array.isArray(snapshot) ? snapshot : [])
    .filter((tab: any) => tab?.kind === 'browser' && (sessionId === '' || tab.sessionId === sessionId))
    .map((tab: any) => ({ tabId: String(tab.tabId), address: String(tab.address ?? tab.url ?? '') }))
}

/** Wait until a specific tab's webview is rendered, then return it. */
async function waitForTabWebview(tabId: string, timeoutMs: number): Promise<any> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const webview = tabWebviewById(tabId)
    if (webview !== null) return webview
    await new Promise((resolve) => setTimeout(resolve, 150))
  }
  return null
}
/** The webview inside one sidebar tab, if that tab is rendered. */
function tabWebviewById(tabId: string): any {
  try {
    const container = document.querySelector(`[data-sidebar-right-tab="${CSS.escape(tabId)}"]`)
    return container ? container.querySelector('webview[data-sidebar-browser-frame="webview"]') : null
  } catch {
    return null
  }
}

/**
 * The browser tabs that belong to one conversation, newest state first.
 *
 * Driving "whatever webview is on screen" is how a tool call could act on the
 * conversation the user had switched to. The sidebar keeps the session on each
 * tab, so the conversation's own tabs can be asked for by name.
 */
function sessionTabs(ctx: any, sessionId: string): Array<{ tabId: string; webview: any }> {
  const sidebar = ctx?.get?.('sidebarRight')
  const store = sidebar?.openTabs
  const snapshot = typeof store?.getSnapshot === 'function' ? store.getSnapshot() : []
  const rows = (Array.isArray(snapshot) ? snapshot : []).filter((tab: any) => tab?.kind === 'browser'
    && (sessionId === '' || tab.sessionId === sessionId))
  const found: Array<{ tabId: string; webview: any }> = []
  for (const row of rows) {
    const webview = tabWebviewById(String(row.tabId))
    if (webview !== null) found.push({ tabId: String(row.tabId), webview })
  }
  return found
}

function tabIdOf(ctx: any, webview: any, sessionId: string): string {
  for (const candidate of sessionTabs(ctx, sessionId)) {
    if (candidate.webview === webview) return candidate.tabId
  }
  return ''
}

export async function openInBuiltinBrowser(ctx: any, args: any): Promise<any> {
  const url = String(args?.url ?? '').trim()
  if (!/^https?:\/\//i.test(url)) throw new Error('Only absolute http(s) URLs are supported.')

  const sessionId = String(args?.sessionId ?? '')
  const sidebar = ctx.get('sidebarRight')
  const wantNewTab = args?.newTab === true

  // Reuse first. Passing the URL to `openTabIn` on every call is what placed a
  // new tab each time — one task ended with twenty, eight of them blank. Only an
  // explicit `newTab` creates another page.
  //
  // Reuse is decided from the sidebar's STATE, not from the DOM: a tab that is
  // not the one on screen has no webview to find, and treating "no webview" as
  // "no tab" is what still created a page per call when the panel was collapsed.
  if (!wantNewTab) {
    const known = sessionTabIds(ctx, sessionId)
    const preferred = known.find((tab) => tab.address !== '') ?? known[0]
    if (preferred !== undefined) {
      try {
        sidebar?.focus?.(preferred.tabId)
      } catch {
        // focusing is best effort; the wait below decides what happened
      }
      const webview = tabWebviewById(preferred.tabId) ?? await waitForTabWebview(preferred.tabId, 8000)
      if (webview !== null) {
        const result = await driveWebview(webview, url)
        return { ...result, tabId: preferred.tabId, created: false }
      }
    }
    const owned = sessionTabs(ctx, sessionId)
    if (owned.length > 0) {
      const result = await driveWebview(owned[0].webview, url)
      return { ...result, tabId: owned[0].tabId, created: false }
    }
    const visible = findBrowserWebview()
    if (visible && visible.tagName === 'WEBVIEW' && sessionId === '') {
      const result = await driveWebview(visible, url)
      return { ...result, tabId: '', created: false }
    }
  }

  if (sessionId && sidebar && typeof sidebar.openTabIn === 'function') {
    sidebar.openTabIn(sessionId, 'browser', { params: { url } })
  } else if (sidebar && typeof sidebar.openTab === 'function') {
    sidebar.openTab('browser', { params: { url } })
  } else {
    throw new Error('The right sidebar service is unavailable in this page.')
  }

  const appeared = await waitForBrowserWebview(12000).catch(() => undefined)
  if (appeared && appeared.tagName === 'WEBVIEW') {
    const result = await driveWebview(appeared, url)
    return { ...result, tabId: tabIdOf(ctx, appeared, sessionId), created: true }
  }
  await new Promise((resolve) => setTimeout(resolve, 1200))
  return { ok: true, url, title: '', tabId: '', created: true }
}

export async function ensureBrowserForSite(ctx: any, site: string, sessionId = ''): Promise<any> {
  const host = hostOf(site)
  if (host === '') throw new Error('A site host is required to fill credentials.')
  const sidebar = ctx.get('sidebarRight')

  // Same rule as open: this conversation's page is driven, not duplicated, and
  // the tab is chosen from sidebar state so a collapsed panel does not look like
  // "no page". This path used to call `openTabIn` on every sign-in, which is why
  // one login left three copies of the same login page.
  const known = sessionTabIds(ctx, sessionId)
  const preferred = known.find((tab) => tab.address !== '') ?? known[0]
  if (preferred !== undefined) {
    try {
      sidebar?.focus?.(preferred.tabId)
    } catch {
      // focusing is best effort
    }
    const webview = tabWebviewById(preferred.tabId) ?? await waitForTabWebview(preferred.tabId, 8000)
    if (webview !== null && webview.tagName === 'WEBVIEW') {
      await waitForDomReady(webview, 12000)
      const current = typeof webview.getURL === 'function' ? String(webview.getURL() ?? '') : ''
      if (hostOf(current) !== host) {
        try {
          await webview.loadURL(`https://${host}`)
        } catch (error: any) {
          const code = error?.code ?? error?.errno
          if (code !== 'ERR_ABORTED' && code !== -3) throw error
        }
        await waitForLoad(webview, 15000)
      }
      return webview
    }
  }
  const owned = sessionTabs(ctx, sessionId)
  const shown = owned.length > 0 ? owned[0].webview : undefined
  if (shown && shown.tagName === 'WEBVIEW') {
    await waitForDomReady(shown, 12000)
    const current = typeof shown.getURL === 'function' ? String(shown.getURL() ?? '') : ''
    if (hostOf(current) !== host) {
      try {
        await shown.loadURL(`https://${host}`)
      } catch (error: any) {
        const code = error?.code ?? error?.errno
        if (code !== 'ERR_ABORTED' && code !== -3) throw error
      }
      await waitForLoad(shown, 15000)
    }
    return shown
  }

  if (sessionId && sidebar && typeof sidebar.openTabIn === 'function') {
    sidebar.openTabIn(sessionId, 'browser', { params: { url: `https://${host}` } })
    return { ok: true, site: host, sessionId }
  }
  let webview = shown
  if (!webview) {
    if (!sidebar || typeof sidebar.openTab !== 'function') {
      throw new Error('The right sidebar service is unavailable in this page.')
    }
    sidebar.openTab('browser', { params: { url: `https://${host}` } })
    webview = await waitForBrowserWebview(12000)
  }
  if (webview.tagName !== 'WEBVIEW') {
    throw new Error('The sidebar browser is not a desktop webview; automatic filling is unavailable here.')
  }
  await waitForDomReady(webview, 12000)
  const current = typeof webview.getURL === 'function' ? String(webview.getURL() ?? '') : ''
  if (hostOf(current) !== host) {
    try {
      await webview.loadURL(`https://${host}`)
    } catch (error: any) {
      const code = error?.code ?? error?.errno
      if (code !== 'ERR_ABORTED' && code !== -3) throw error
    }
    await waitForLoad(webview, 15000)
  }
  return webview
}

export async function fillInBuiltinBrowser(ctx: any, input: {
  site: string
  username: string
  password: string
  submit: boolean
}): Promise<{ ok: boolean; submitted?: boolean; user?: boolean; error?: string }> {
  const webview = await ensureBrowserForSite(ctx, input.site)
  const username = JSON.stringify(String(input.username ?? ''))
  const password = JSON.stringify(String(input.password ?? ''))
  const submit = input.submit === true
  const script = `(() => {
    const USERNAME = ${username};
    const PASSWORD = ${password};
    const SUBMIT = ${submit};
    const visible = (element) => {
      try {
        const rect = element.getBoundingClientRect();
        const style = getComputedStyle(element);
        return rect.width > 0 && rect.height > 0 && style.visibility !== 'hidden' && style.display !== 'none';
      } catch { return false; }
    };
    const setValue = (element, value) => {
      const proto = element instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
      const setter = Object.getOwnPropertyDescriptor(proto, 'value') && Object.getOwnPropertyDescriptor(proto, 'value').set;
      if (setter) setter.call(element, value);
      else element.value = value;
      element.dispatchEvent(new Event('input', { bubbles: true }));
      element.dispatchEvent(new Event('change', { bubbles: true }));
    };
    const passwordField = [...document.querySelectorAll('input[type="password"]')].find(visible);
    if (!passwordField) return { ok: false, error: 'no-password-field' };
    const candidates = [...document.querySelectorAll('input[autocomplete="username"], input[type="email"], input[type="text"], input[name*="user" i], input[id*="user" i], input[name*="email" i], input[id*="email" i]')];
    const userField = candidates.find((element) => element !== passwordField && visible(element)) || null;
    if (userField) setValue(userField, USERNAME);
    setValue(passwordField, PASSWORD);
    passwordField.focus();
    if (SUBMIT) {
      const form = passwordField.form;
      const button = (form && form.querySelector('button[type="submit"], input[type="submit"]'))
        || [...document.querySelectorAll('button, [role="button"]')].find((element) => /sign\\s*in|log\\s*in|登录|登陆/i.test(element.textContent || ''));
      if (button) { button.click(); return { ok: true, submitted: true, user: !!userField }; }
      if (form && typeof form.requestSubmit === 'function') { form.requestSubmit(); return { ok: true, submitted: true, user: !!userField }; }
    }
    return { ok: true, submitted: false, user: !!userField };
  })()`
  try {
    const result = await webview.executeJavaScript(script, true)
    if (!result || result.ok !== true) return { ok: false, error: String(result?.error ?? 'no-password-field') }
    return { ok: true, submitted: result.submitted === true, user: result.user === true }
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) }
  }
}

export async function fillTotpInBuiltinBrowser(ctx: any, input: {
  site: string
  code: string
}): Promise<{ ok: boolean; submitted?: boolean; error?: string }> {
  const webview = await ensureBrowserForSite(ctx, input.site)
  const code = JSON.stringify(String(input.code ?? ''))
  const script = `(() => {
    const CODE = ${code};
    const visible = (element) => {
      try {
        const rect = element.getBoundingClientRect();
        const style = getComputedStyle(element);
        return rect.width > 0 && rect.height > 0 && style.visibility !== 'hidden' && style.display !== 'none';
      } catch { return false; }
    };
    const setValue = (element, value) => {
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value') && Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
      if (setter) setter.call(element, value);
      else element.value = value;
      element.dispatchEvent(new Event('input', { bubbles: true }));
      element.dispatchEvent(new Event('change', { bubbles: true }));
    };
    const field = [...document.querySelectorAll('input[autocomplete="one-time-code"], input[inputmode="numeric"], input[name*="otp" i], input[id*="otp" i], input[name*="code" i], input[id*="code" i]')].find(visible);
    if (!field) return { ok: false, error: 'no-otp-field' };
    setValue(field, CODE);
    field.focus();
    const form = field.form;
    const button = form && form.querySelector('button[type="submit"], input[type="submit"]');
    if (button) button.click();
    else if (form && typeof form.requestSubmit === 'function') form.requestSubmit();
    return { ok: true, submitted: true };
  })()`
  try {
    const result = await webview.executeJavaScript(script, true)
    if (!result || result.ok !== true) return { ok: false, error: String(result?.error ?? 'no-otp-field') }
    return { ok: true, submitted: result.submitted === true }
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) }
  }
}
