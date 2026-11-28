/**
 * The sidebar browser over the desktop bridge, without that bridge's own plugin.
 *
 * `dsh-builtin-browser` installs a small TCP server inside the DSH desktop shell.
 * The shell owns the sidebar's browser webviews and speaks CDP to them; the
 * server exposes that as two operations we care about:
 *
 *   ensureSidebar { owner, url } → the webview this conversation's sidebar shows
 *   cdp { owner, id, method, params } → any Chrome DevTools Protocol command
 *
 * Its own tool layer binds a logical view per conversation on top of those, and
 * that binding is the part that stops attaching between restarts — the ops
 * underneath keep working. So dsh-access drives the two ops directly and keeps
 * one tool surface on every carrier:
 *
 *   bridge present → the official sidebar panel, driven over CDP
 *   bridge absent  → DSH's built-in sidebar webview, driven in the renderer
 */

import { connect, type Socket } from 'node:net'
import { readFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'

/** Where the shell publishes its bridge port and token. */
export function bridgeEndpointPath(): string {
  const home = process.env.DSH_HOME !== undefined && process.env.DSH_HOME !== ''
    ? process.env.DSH_HOME
    : join(homedir(), '.dsh')
  return join(home, 'dsh-builtin-browser-bridge.json')
}

interface Endpoint {
  port: number
  token: string
}

/**
 * One connection to the shell's bridge.
 *
 * The wire is newline-delimited JSON: the first field of every request is the
 * token, and answers come back in the order they were asked, with no request id
 * of their own. That last detail is why this class keeps a queue instead of a
 * map — matching on ids works only by accident, and misfires as soon as two
 * calls are in flight.
 */
export class BridgeConnection {
  private socket: Socket | undefined
  private buffer = ''
  private readonly waiting: { resolve: (value: any) => void; reject: (error: Error) => void; timer: ReturnType<typeof setTimeout> }[] = []
  private connecting: Promise<void> | undefined
  private closed = false
  private failures = 0

  constructor(private readonly endpoint: Endpoint) {}

  /** Read the endpoint file and connect; undefined when no bridge is installed. */
  static async open(path = bridgeEndpointPath()): Promise<BridgeConnection | undefined> {
    let raw: string
    try {
      raw = await readFile(path, 'utf8')
    } catch {
      return undefined
    }
    let parsed: any
    try {
      parsed = JSON.parse(raw)
    } catch {
      return undefined
    }
    if (typeof parsed?.port !== 'number' || typeof parsed?.token !== 'string') return undefined
    const connection = new BridgeConnection({ port: parsed.port, token: parsed.token })
    try {
      await connection.ensure()
    } catch {
      return undefined
    }
    return connection
  }

  /** True once the shell answered at least one request on this connection. */
  get alive(): boolean {
    return this.socket !== undefined && !this.closed && this.failures < 3
  }

  async call(op: string, request: Record<string, unknown> = {}, timeoutMs = 20_000): Promise<any> {
    if (this.closed) throw new Error('the desktop bridge connection is closed')
    await this.ensure()
    return await new Promise<any>((resolve, reject) => {
      const timer = setTimeout(() => {
        const index = this.waiting.findIndex((entry) => entry.reject === reject)
        if (index >= 0) this.waiting.splice(index, 1)
        reject(new Error(`${op} timed out after ${timeoutMs}ms`))
      }, timeoutMs)
      this.waiting.push({ resolve, reject, timer })
      this.socket?.write(`${JSON.stringify({ token: this.endpoint.token, op, ...request })}\n`)
    })
  }

  close(): void {
    this.closed = true
    this.fail()
    try {
      this.socket?.destroy()
    } catch {
      // a socket that is already gone is the state we wanted
    }
    this.socket = undefined
  }

  private async ensure(): Promise<void> {
    if (this.socket !== undefined) return
    if (this.connecting !== undefined) return await this.connecting
    this.connecting = new Promise<void>((resolve, reject) => {
      const socket = connect(this.endpoint.port, '127.0.0.1')
      const onError = (error: Error): void => {
        socket.destroy()
        this.socket = undefined
        reject(error)
      }
      socket.once('error', onError)
      socket.once('connect', () => {
        socket.off('error', onError)
        socket.on('error', () => this.fail())
        socket.on('close', () => this.fail())
        socket.on('data', (chunk) => this.drain(chunk))
        this.socket = socket
        resolve()
      })
    })
    try {
      await this.connecting
    } finally {
      this.connecting = undefined
    }
  }

  private drain(chunk: Buffer): void {
    this.buffer += chunk.toString('utf8')
    let newline = this.buffer.indexOf('\n')
    while (newline !== -1) {
      const line = this.buffer.slice(0, newline).trim()
      this.buffer = this.buffer.slice(newline + 1)
      newline = this.buffer.indexOf('\n')
      if (line === '') continue
      let answer: any
      try {
        answer = JSON.parse(line)
      } catch {
        continue
      }
      const waiter = this.waiting.shift()
      if (waiter === undefined) continue
      clearTimeout(waiter.timer)
      if (answer?.ok === false && answer?.error === 'bad token') {
        // The shell restarted with a new token; this socket can never answer again.
        this.fail()
        waiter.reject(new Error('the desktop bridge rejected the token; restart DSH and retry'))
        continue
      }
      waiter.resolve(answer)
    }
  }

  private fail(): void {
    this.failures += 1
    const pending = this.waiting.splice(0, this.waiting.length)
    for (const waiter of pending) {
      clearTimeout(waiter.timer)
      waiter.reject(new Error('the desktop bridge closed the connection'))
    }
    try {
      this.socket?.destroy()
    } catch {
      // already gone
    }
    this.socket = undefined
  }
}

/**
 * A page handle for one conversation, plus CDP on top of it.
 *
 * Two independent tab systems exist in the shell: the plugin that owns the
 * bridge places its own panel, and DSH itself can open a browser tab through
 * `sidebarRight.openTabIn`. A page from the second one is perfectly driveable
 * over CDP — the bridge addresses guests by id, not by owner — so `ensure`
 * falls back to asking the shell what webviews the conversation actually has
 * instead of insisting the bridge's own panel is the only one.
 */
/** Lower-cased host of a URL or bare host name, for "is this page already there" checks. */
function hostOf(value: string | undefined): string {
  const raw = String(value ?? '').trim()
  if (raw === '') return ''
  try {
    return new URL(raw.includes('://') ? raw : `https://${raw}`).hostname.toLowerCase().replace(/^www\./, '')
  } catch {
    return ''
  }
}

export type PanelMounter = (owner: string, url?: string) => Promise<void>

let mounter: PanelMounter | undefined

/** When each blank page was first seen, for the idle collector. */
const seenAt = new Map<string, number>()

/** Let the host contribute "open the browser tab in this conversation". */
export function setPanelMounter(fn: PanelMounter | undefined): void {
  mounter = fn
}

export class SidebarPage {
  constructor(
    private readonly bridge: BridgeConnection,
    private readonly owner: string,
  ) {}

  /**
   * The conversation's own sidebar page, opened at `url` when given.
   *
   * Order matters: the bridge's own panel first (one round trip), then any
   * webview already in this conversation's sidebar, then — only when there is
   * genuinely no page — ask the renderer to open the tab and wait for it.
   *
   * Whichever page comes back is then pinged, because a webview that the shell
   * stopped rendering keeps existing and keeps being listed while every CDP
   * command hangs: the page is real, the renderer behind it is frozen. A page
   * that does not answer within a couple of seconds is closed and replaced, so
   * a browser call after a restart costs a fresh tab, not a timeout.
   */
  async ensure(url?: string, budgetMs = 20_000): Promise<number> {
    const deadline = Date.now() + budgetMs
    let askedRenderer = false
    while (Date.now() < deadline) {
      // Ask the panel to REUSE this conversation's page. Passing the target here
      // made every open() place a new tab: the shell treats a URL as "open this
      // somewhere" rather than "make sure it shows this". Navigation is the
      // caller's job, after it has a page.
      const id = (await this.askBridge()) ?? (await this.fromList(url))
      if (id !== undefined) {
        if (await this.alive(id)) return id
        const fresh = await this.recover(url, id)
        if (fresh !== undefined) return fresh
      }
      // The renderer is the only side that can open the tab, but right after a
      // restart the page has not loaded the plugin's client half yet, so asking
      // once and giving up is exactly the failure a user sees as "broken".
      if (!askedRenderer && mounter !== undefined) {
        askedRenderer = true
        try {
          await mounter(this.owner, url)
        } catch {
          // the renderer is allowed to refuse; the loop reports the truth
        }
      }
      await new Promise((resolve) => setTimeout(resolve, 700))
    }
    throw new Error('this conversation has no browser page yet — open the Browser tab in the sidebar once, then retry')
  }

  /**
   * A brand-new page for this conversation, at `url` when given.
   *
   * `ensure` deliberately reuses; this is the explicit "I want another tab"
   * path, and it is the only place the bridge is asked with a URL.
   */
  async newPage(url?: string): Promise<number | undefined> {
    const id = await this.askBridge(url)
    if (id === undefined) return undefined
    if (!(await this.alive(id))) return undefined
    return id
  }

  /** Close one page of this conversation. */
  async closePage(id: number): Promise<boolean> {
    try {
      const answer = await this.bridge.call('closePage', { owner: this.owner, id }, 5_000)
      return answer?.ok === true
    } catch {
      return false
    }
  }

  /** The pages this conversation's sidebar currently holds. */
  async inventory(): Promise<{ id: number; url: string; title: string }[]> {
    try {
      const listed = await this.bridge.call('list', { owner: this.owner }, 8_000)
      const pages = Array.isArray(listed?.sidebar) ? listed.sidebar : []
      return pages
        .filter((row: any) => row?.type === 'webview' && Number(row?.id) > 0)
        .map((row: any) => ({ id: Number(row.id), url: String(row?.url ?? ''), title: String(row?.title ?? '') }))
    } catch {
      return []
    }
  }

  /**
   * Close blank pages this conversation left behind.
   *
   * The shell never collects them: a page that was replaced, or one the agent
   * opened and navigated away from, stays as `(untitled)` until somebody looks.
   * A tab is only closed once it has been seen blank for a while, so a page that
   * is still loading is never mistaken for an idle one.
   */
  async collectIdle(keep: number, olderThanMs = 45_000): Promise<number> {
    const pages = await this.inventory()
    const now = Date.now()
    let closed = 0
    for (const page of pages) {
      if (page.id === keep) continue
      const blank = page.url === '' || page.url === 'about:blank' || /^about:blank#/.test(page.url)
      const untitled = page.title === '' || page.title === 'about:blank' || /^untitled/i.test(page.title) || /^about:blank#/.test(page.title)
      if (!blank && !untitled) {
        seenAt.delete(`${this.owner}:${page.id}`)
        continue
      }
      const key = `${this.owner}:${page.id}`
      const first = seenAt.get(key)
      if (first === undefined) {
        seenAt.set(key, now)
        continue
      }
      if (now - first < olderThanMs) continue
      try {
        await this.bridge.call('closePage', { owner: this.owner, id: page.id }, 5_000)
        seenAt.delete(key)
        closed += 1
      } catch {
        // a page that is not ours to close is not a reason to fail the call
      }
    }
    return closed
  }

  /** One cheap round trip: is the renderer behind this page answering at all? */
  private async alive(id: number): Promise<boolean> {
    try {
      await this.cdp(id, 'Runtime.evaluate', { expression: '1', returnByValue: true }, 2_500)
      return true
    } catch {
      return false
    }
  }

  /** Drop a frozen page and let the bridge place a fresh one. */
  private async recover(url: string | undefined, stale: number): Promise<number | undefined> {
    try {
      await this.bridge.call('closePage', { owner: this.owner, id: stale }, 5_000)
    } catch {
      // a page that is not ours to close is still worth replacing by another route
    }
    const created = await this.askBridge(url)
    if (created !== undefined && await this.alive(created)) return created
    const listed = await this.fromList(url)
    if (listed !== undefined && listed !== stale && await this.alive(listed)) return listed
    return undefined
  }

  /** The bridge's own panel op; a refusal is a normal answer, not an error. */
  private async askBridge(url?: string): Promise<number | undefined> {
    try {
      const answer = await this.bridge.call('ensureSidebar', {
        owner: this.owner,
        ...url !== undefined && url !== '' ? { url } : {},
      }, 6_000)
      const id = Number(answer?.id)
      if (answer?.ok === true && Number.isFinite(id) && id > 0) return id
    } catch {
      // the panel may need the renderer half; the list below is the answer
    }
    return undefined
  }

  /** Any webview this conversation's sidebar is showing, preferring the asked host. */
  private async fromList(url?: string): Promise<number | undefined> {
    try {
      const listed = await this.bridge.call('list', { owner: this.owner }, 8_000)
      const pages = Array.isArray(listed?.sidebar)
        ? listed.sidebar.filter((row: any) => row?.type === 'webview' && Number(row?.id) > 0)
        : []
      if (pages.length === 0) return undefined
      const wanted = hostOf(url)
      const matching = wanted === ''
        ? undefined
        : pages.find((row: any) => hostOf(String(row?.url ?? '')) === wanted)
      const chosen = matching ?? pages[0]
      return Number(chosen.id)
    } catch {
      return undefined
    }
  }

  /** Run one CDP command against this conversation's page. */
  async cdp(id: number, method: string, params: Record<string, unknown> = {}, timeoutMs = 20_000): Promise<any> {
    const answer = await this.bridge.call('cdp', { owner: this.owner, id, method, params }, timeoutMs)
    if (answer?.ok !== true) throw new Error(String(answer?.error ?? `CDP ${method} failed`))
    return answer.result
  }

  /** Evaluate an expression in the page and return its value. */
  async evaluate(id: number, expression: string, timeoutMs = 20_000): Promise<any> {
    const result = await this.cdp(id, 'Runtime.evaluate', {
      expression,
      returnByValue: true,
      awaitPromise: true,
      userGesture: true,
    }, timeoutMs)
    if (result?.exceptionDetails !== undefined) {
      const detail = result.exceptionDetails
      const text = detail?.exception?.description ?? detail?.text ?? 'the page raised an exception'
      throw new Error(String(text))
    }
    return result?.result?.value
  }

  /** Navigate, then wait for the document to settle (or the budget to run out). */
  async navigate(id: number, url: string, timeoutMs = 25_000): Promise<void> {
    await this.cdp(id, 'Page.navigate', { url }, timeoutMs)
    const deadline = Date.now() + Math.min(timeoutMs, 20_000)
    while (Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 120))
      try {
        const state = await this.evaluate(id, 'document.readyState', 3_000)
        if (state === 'complete') return
      } catch {
        // a document swap makes the context disappear for a moment
      }
    }
  }

  async title(id: number): Promise<string> {
    try {
      return String(await this.evaluate(id, 'document.title', 5_000) ?? '')
    } catch {
      return ''
    }
  }

  async url(id: number): Promise<string> {
    try {
      return String(await this.evaluate(id, 'location.href', 5_000) ?? '')
    } catch {
      return ''
    }
  }

  async screenshot(id: number): Promise<string> {
    const result = await this.cdp(id, 'Page.captureScreenshot', { format: 'png' }, 25_000)
    const data = result?.data
    if (typeof data !== 'string' || data === '') throw new Error('the browser returned no image data')
    return data
  }

  /** Bring this page to the front of the sidebar. */
  async show(id: number): Promise<void> {
    try {
      await this.bridge.call('showTab', { owner: this.owner, id }, 5_000)
    } catch {
      // showing is a convenience; the page is driveable either way
    }
  }

  /** Release this conversation's sidebar pages. */
  async close(): Promise<void> {
    try {
      await this.bridge.call('closePage', { owner: this.owner, id: 0 }, 5_000)
    } catch {
      // closing is best-effort: a page that is already gone is the goal
    }
  }
}

/** Sessions live for one agent turn chain; the socket is worth reusing. */
let shared: { bridge: BridgeConnection; at: number } | undefined

/**
 * The bridge for this host process, connecting on first use.
 *
 * A failed connection is not cached: a user who installs the bridge while DSH
 * runs gets it on the next call instead of on the next restart.
 */
export async function sidebarBridge(): Promise<BridgeConnection | undefined> {
  if (shared !== undefined && shared.bridge.alive) return shared.bridge
  shared?.bridge.close()
  shared = undefined
  const bridge = await BridgeConnection.open()
  if (bridge !== undefined) shared = { bridge, at: Date.now() }
  return bridge
}

/** A page handle for one conversation, or undefined when no bridge is installed. */
export async function sidebarPage(owner: string): Promise<SidebarPage | undefined> {
  const trimmed = String(owner ?? '').trim()
  if (trimmed === '') return undefined
  const bridge = await sidebarBridge()
  if (bridge === undefined) return undefined
  return new SidebarPage(bridge, trimmed)
}

/**
 * What state the desktop bridge is actually in.
 *
 * Three failures look identical from a tool call — "the sidebar is not
 * connected" — and need three different fixes: nothing installed, an endpoint
 * file left behind by a shell that has since exited, and a live process with a
 * token the shell no longer honours. This reads the file, the port and the pid,
 * then shakes hands, so a caller can say which one it is instead of passing a
 * third party's message through.
 */
export type BridgeState = 'missing' | 'unreadable' | 'stale' | 'dead' | 'bad-token' | 'ready'

export interface BridgeProbe {
  state: BridgeState
  path: string
  port?: number
  pid?: number
  startedAt?: string
  updatedAt?: string
  portListening: boolean
  pidAlive: boolean
  protocol?: number
  detail: string
  /** What the reader should do about it, in one sentence. */
  next: string
}

function pidRunning(pid: number): boolean {
  if (!Number.isFinite(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    // EPERM means the process exists and belongs to somebody else.
    return (error as NodeJS.ErrnoException)?.code === 'EPERM'
  }
}

async function portAnswers(port: number, timeoutMs = 1_500): Promise<boolean> {
  return await new Promise<boolean>((resolve) => {
    const socket = connect(port, '127.0.0.1')
    const done = (value: boolean): void => {
      socket.removeAllListeners()
      socket.destroy()
      resolve(value)
    }
    socket.setTimeout(timeoutMs, () => done(false))
    socket.once('error', () => done(false))
    socket.once('connect', () => done(true))
  })
}

/** Read the endpoint file without trusting it: a stale file is a normal state. */
export async function probeBridge(path = bridgeEndpointPath()): Promise<BridgeProbe> {
  const base: BridgeProbe = {
    state: 'missing',
    path,
    portListening: false,
    pidAlive: false,
    detail: 'no desktop bridge endpoint file',
    next: 'Install the shared browser and its sidebar bridge (Settings → Access → Browser engine), then restart DSH.',
  }
  let raw: string
  try {
    raw = await readFile(path, 'utf8')
  } catch {
    return base
  }
  let parsed: any
  try {
    parsed = JSON.parse(raw)
  } catch {
    return { ...base, state: 'unreadable', detail: 'the endpoint file is not readable JSON', next: 'Delete the endpoint file and reinstall the bridge from Settings → Access → Browser engine.' }
  }
  const port = Number(parsed?.port)
  const pid = Number(parsed?.pid)
  const endpoint = {
    port: Number.isFinite(port) ? port : undefined,
    pid: Number.isFinite(pid) ? pid : undefined,
    startedAt: typeof parsed?.startedAt === 'string' ? parsed.startedAt : undefined,
    updatedAt: typeof parsed?.updatedAt === 'string' ? parsed.updatedAt : undefined,
  }
  const probe: BridgeProbe = { ...base, ...endpoint }
  probe.pidAlive = endpoint.pid !== undefined && pidRunning(endpoint.pid)
  probe.portListening = endpoint.port !== undefined && await portAnswers(endpoint.port)

  if (!probe.portListening && !probe.pidAlive) {
    return {
      ...probe,
      state: 'stale',
      detail: `the endpoint file points at port ${endpoint.port ?? '?'} and pid ${endpoint.pid ?? '?'}, neither of which exists any more`,
      next: 'The bridge file is left over from a shell that has exited. Delete it, reinstall the bridge, and restart DSH.',
    }
  }
  if (probe.pidAlive && !probe.portListening) {
    return {
      ...probe,
      state: 'dead',
      detail: `the shell process ${endpoint.pid} is alive but nothing is listening on port ${endpoint.port}`,
      next: 'The shell did not start its bridge listener. Restart DSH; if it persists, reinstall the bridge.',
    }
  }
  // The port listens: the only question left is whether the token is the one the
  // shell currently honours (a restart rotates it and leaves the old file here).
  try {
    const connection = new BridgeConnection({ port: endpoint.port as number, token: String(parsed?.token ?? '') })
    try {
      const answer = await connection.call('version', {}, 2_500)
      return {
        ...probe,
        state: 'ready',
        protocol: Number(answer?.protocol) || undefined,
        detail: `bridge is answering on port ${endpoint.port} (protocol ${answer?.protocol ?? '?'})`,
        next: 'No action needed.',
      }
    } finally {
      connection.close()
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    if (/token/i.test(message)) {
      return {
        ...probe,
        state: 'bad-token',
        detail: 'the bridge is listening but rejected the stored token',
        next: 'The shell rotated its token. Reinstall the bridge (or restart DSH) so the endpoint file matches the running shell.',
      }
    }
    return {
      ...probe,
      state: 'dead',
      detail: `the port accepts connections but the bridge did not answer (${message})`,
      next: 'Restart DSH; if the bridge still does not answer, reinstall it from Settings → Access → Browser engine.',
    }
  }
}

let probeCache: { at: number; probe: BridgeProbe } | undefined

/** The probe, cached briefly: callers ask on every browser action. */
export async function bridgeProbeCached(ttlMs = 5_000): Promise<BridgeProbe> {
  if (probeCache !== undefined && Date.now() - probeCache.at < ttlMs) return probeCache.probe
  const probe = await probeBridge()
  probeCache = { at: Date.now(), probe }
  return probe
}

/** Forget the cached probe, after anything that could change it. */
export function invalidateBridgeProbe(): void {
  probeCache = undefined
}

/** Which carrier a browser call will actually use right now. */
export type Carrier = 'cdp' | 'webview'

export async function resolveCarrier(): Promise<{ carrier: Carrier; probe: BridgeProbe }> {
  const probe = await bridgeProbeCached()
  return { carrier: probe.state === 'ready' ? 'cdp' : 'webview', probe }
}

