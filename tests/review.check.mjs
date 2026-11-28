/**
 * The behaviour the 2026-11-28 review asked for, checked without a browser.
 *
 * Four things are pinned here: the bridge state machine (so "not connected"
 * becomes a named state with a next step), page reuse (so opening the same page
 * twice does not place a second tab), the tab budget (so "twenty tabs" cannot
 * happen again), and the renderer flow runner (so batching is a sequence, not a
 * bridge-only feature).
 *
 *   node tests/review.check.mjs
 */

import { createServer } from 'node:net'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { build } from 'esbuild'

const work = await mkdtemp(join(tmpdir(), 'dsh-access-review-'))
const project = '.tmp-review'


// ---- the shipped tool surface, with no bridge at all ----------------------

// A closed output schema rejects `undefined`: this exact shape cost a restart
// when the bridge file had been deleted and port/pid were absent.
{
  const plugin = await import('../lib/index.js')
  const tools = new Map()
  const ctx = {
    effect(body) { return body?.() ?? (() => {}) },
    on() { return () => {} },
    inject() { return () => {} },
    get(name) {
      if (name === 'tools') return { register: (definition) => { tools.set(definition.name, definition); return () => {} }, get: (id) => tools.get(id) }
      if (name === 'systemPrompt') return { section: () => () => {} }
      return undefined
    },
    logger: { info() {}, warn() {}, error() {} },
  }
  plugin.apply(ctx, {})
  const status = tools.get('access_browser_status')
  check(status !== undefined, 'the shipped bundle registers access_browser_status')
  const value = await status.execute({}, { agent: { id: 'session-review' }, signal: { throwIfAborted() {} } })
  const leaked = Object.entries(value).filter(([, field]) => field === undefined).map(([key]) => key)
  check(leaked.length === 0, 'status returns no undefined field', leaked.join(', '))
  let roundTripped = true
  try {
    JSON.parse(JSON.stringify(value))
  } catch {
    roundTripped = false
  }
  check(roundTripped, 'status output is lossless JSON')
  check(typeof value.carrier === 'string' && typeof value.bridgeState === 'string', 'status names the carrier and the bridge state')
}
await rm(project, { recursive: true, force: true })
await build({
  stdin: {
    contents: [
      "export { probeBridge } from './src/host/sidebar-cdp.ts'",
      "export { sameTarget } from './src/host/browser-cdp.ts'",
      "export { samePage } from './src/client/browser.ts'",
      "export { runFlow } from './src/host/browser-flow.ts'",
      "export { tabsToClose } from './src/host/tab-policy.ts'",
    ].join('\n'),
    resolveDir: process.cwd(),
    loader: 'ts',
  },
  bundle: true,
  platform: 'node',
  format: 'esm',
  target: 'node20',
  outfile: `${project}/review.mjs`,
  packages: 'external',
  logLevel: 'silent',
})

const { probeBridge, sameTarget, samePage, runFlow, tabsToClose } = await import(`../${project}/review.mjs`)

let failed = 0
function check(ok, label, detail = '') {
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${label}${!ok && detail !== '' ? ` — ${detail}` : ''}`)
  if (!ok) failed += 1
}

// ---- bridge state machine -------------------------------------------------

{
  const probe = await probeBridge(join(work, 'absent.json'))
  check(probe.state === 'missing', 'no endpoint file reports missing', probe.state)
  check(/Install the shared browser/.test(probe.next), 'missing says how to install it', probe.next)
}

{
  const path = join(work, 'broken.json')
  await writeFile(path, 'not json at all')
  const probe = await probeBridge(path)
  check(probe.state === 'unreadable', 'an unreadable file reports unreadable', probe.state)
  check(/Delete the endpoint file/.test(probe.next), 'unreadable says to delete and reinstall', probe.next)
}

{
  const port = 45871
  const path = join(work, 'stale.json')
  await writeFile(path, JSON.stringify({ port, pid: 999_999, token: 'old', startedAt: '2026-11-19T00:00:00Z' }))
  const probe = await probeBridge(path)
  check(probe.state === 'stale', 'a dead port and pid report stale', `${probe.state}: ${probe.detail}`)
  check(/left over from a shell/.test(probe.next), 'stale explains that the shell exited', probe.next)
  check(probe.port === port, 'the probe reports the port it looked at', String(probe.port))
}

{
  const server = createServer((socket) => {
    socket.on('data', () => socket.write(`${JSON.stringify({ ok: true, protocol: 3 })}\n`))
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const port = server.address().port
  const path = join(work, 'ready.json')
  await writeFile(path, JSON.stringify({ port, pid: process.pid, token: 'live' }))
  const probe = await probeBridge(path)
  check(probe.state === 'ready', 'a live bridge reports ready', `${probe.state}: ${probe.detail}`)
  check(probe.protocol === 3, 'the probe reports the bridge protocol', String(probe.protocol))
  await new Promise((resolve) => server.close(resolve))
}

{
  const server = createServer((socket) => {
    socket.on('data', () => socket.write(`${JSON.stringify({ ok: false, error: 'bad token' })}\n`))
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const port = server.address().port
  const path = join(work, 'rotated.json')
  await writeFile(path, JSON.stringify({ port, pid: process.pid, token: 'stale' }))
  const probe = await probeBridge(path)
  check(probe.state === 'bad-token', 'a refused token reports bad-token', `${probe.state}: ${probe.detail}`)
  check(/rotated its token/.test(probe.next), 'bad-token explains the rotation', probe.next)
  await new Promise((resolve) => server.close(resolve))
}

// ---- page reuse -----------------------------------------------------------

const reuse = [
  ['https://example.com/a', 'https://example.com/a', true, 'the same URL is the same target'],
  ['https://example.com/a/', 'https://example.com/a', true, 'a trailing slash is not a new page'],
  ['https://example.com/a?x=1', 'https://example.com/a?x=1', true, 'the same query is the same page'],
  ['https://example.com/a?x=1', 'https://example.com/a?x=2', false, 'a different query is a different page'],
  ['https://example.com/a', 'https://example.com/b', false, 'a different path is a different page'],
  ['https://one.example/x', 'https://two.example/x', false, 'a different host is a different page'],
]
for (const [current, wanted, expected, label] of reuse) {
  check(sameTarget(current, wanted) === expected, label)
  check(samePage(current, wanted) === expected, `${label} (renderer)`)
}
check(sameTarget('', 'https://example.com') === false, 'an empty current URL never matches')
check(samePage('', 'https://example.com') === false, 'the renderer treats an unknown current URL as a new page')

// ---- tab policy -----------------------------------------------------------

const clockNow = 1_000_000
const BLANK = { url: 'about:blank', title: 'about:blank' }

{
  const rows = [
    { id: 'keep', url: 'https://example.com/', title: 'Example', ours: true, firstSeen: clockNow - 200_000 },
    { id: 'blank-old', ...BLANK, ours: true, firstSeen: clockNow - 200_000 },
    { id: 'blank-new', ...BLANK, ours: true, firstSeen: clockNow - 1_000 },
  ]
  const close = tabsToClose(rows, { keepId: 'keep', now: clockNow })
  check(close.includes('blank-old'), 'an old blank page is collected')
  check(!close.includes('blank-new'), 'a page still loading is not collected')
  check(!close.includes('keep'), 'the page being driven is never collected')
}

{
  const rows = [{ id: 'doc', url: 'https://example.com/docs', title: 'Docs', ours: true, firstSeen: clockNow - 600_000 }]
  check(tabsToClose(rows, { keepId: 'other', now: clockNow }).length === 0, 'a loaded page is never collected as idle')
}

{
  const rows = [
    { id: 'a', url: 'https://x/1', title: '1', ours: true, firstSeen: 1 },
    { id: 'b', url: 'https://x/2', title: '2', ours: true, firstSeen: 2 },
    { id: 'c', url: 'https://x/3', title: '3', ours: true, firstSeen: 3 },
    { id: 'human', url: 'https://y/1', title: 'Human', ours: false, firstSeen: 4 },
  ]
  const close = tabsToClose(rows, { keepId: 'c', budget: 2, now: clockNow })
  check(close.length === 1 && close[0] === 'a', 'over budget closes the oldest of ours', JSON.stringify(close))
  check(!close.includes('human'), 'a tab the user opened is never closed')
}

{
  const rows = [
    { id: 'a', url: 'https://x/1', title: '1', ours: true, firstSeen: 1 },
    { id: 'b', url: 'https://x/2', title: '2', ours: true, firstSeen: 2 },
  ]
  check(tabsToClose(rows, { keepId: 'b', budget: 3, now: clockNow }).length === 0, 'two tabs fit inside a budget of three')
}

// ---- renderer flow runner -------------------------------------------------

/** A fake renderer: it records calls and answers the expressions the runner uses. */
function fakeRenderer() {
  const calls = []
  const pages = new Map([['titles', 'Example Domain'], ['url', 'https://example.com/'], ['text', 'Hello world']])
  const call = async (op, args) => {
    calls.push({ op, args })
    if (op === 'browser.open') return { ok: true, url: args.url, title: 'Example Domain' }
    if (op === 'browser.click') return { ok: true }
    if (op === 'browser.type') return { ok: true }
    if (op === 'browser.key') return { ok: true }
    if (op === 'browser.scroll') return { ok: true }
    if (op === 'browser.eval') {
      const expression = String(args?.expression ?? '')
      if (expression.includes('getBoundingClientRect')) return { ok: true, value: JSON.stringify({ x: 10, y: 20 }) }
      if (expression.includes('location.href.includes')) return { ok: true, value: true }
      if (expression.includes('location.href')) return { ok: true, value: pages.get('url') }
      if (expression.includes('document.title')) return { ok: true, value: pages.get('titles') }
      if (expression.includes('readyState')) return { ok: true, value: true }
      if (expression.includes('innerText.includes')) return { ok: true, value: true }
      if (expression.startsWith('(() => {')) return { ok: true, value: true }
      return { ok: true, value: null }
    }
    return { ok: true }
  }
  return { call, calls }
}

{
  const renderer = fakeRenderer()
  const result = await runFlow(renderer, [
    { open: 'https://example.com' },
    { tap: { by: 'text', value: 'Sign in' } },
    { eval: 'document.title' },
    { wait_url: 'example.com' },
    { check: { url: 'example.com' } },
  ])
  check(result.ok === true, 'a batch runs on the renderer carrier', JSON.stringify(result).slice(0, 200))
  check(result.value === 'Example Domain', 'the eval value comes back', String(result.value))
  check(renderer.calls.some((row) => row.op === 'browser.open'), 'the batch opened the page')
  check(renderer.calls.some((row) => row.op === 'browser.click' && typeof row.args.x === 'number'), 'a tap resolved to coordinates and clicked')
}

{
  const renderer = fakeRenderer()
  renderer.call = async (op, args) => {
    if (op === 'browser.eval' && String(args?.expression ?? '').includes('getBoundingClientRect')) return { ok: true, value: '' }
    return { ok: true, value: String(args?.expression ?? '').includes('location.href') ? 'https://example.com/' : null }
  }
  const result = await runFlow(renderer, [
    { eval: '1 + 1' },
    { tap: { by: 'text', value: 'Missing' } },
  ])
  check(result.ok === false, 'a step that cannot find its target fails the batch')
  check(/step 2: no element matched/.test(String(result.error)), 'the failure names the step and the target', String(result.error))
  check(Array.isArray(result.steps) && result.steps.length === 1, 'the results of the steps that ran are kept', JSON.stringify(result.steps))
}


// ---- the shipped tool surface, with no bridge at all ----------------------

// A closed output schema rejects `undefined`: this exact shape cost a restart
// when the bridge file had been deleted and port/pid were absent.
{
  const plugin = await import('../lib/index.js')
  const tools = new Map()
  const ctx = {
    effect(body) { return body?.() ?? (() => {}) },
    on() { return () => {} },
    inject() { return () => {} },
    get(name) {
      if (name === 'tools') return { register: (definition) => { tools.set(definition.name, definition); return () => {} }, get: (id) => tools.get(id) }
      if (name === 'systemPrompt') return { section: () => () => {} }
      return undefined
    },
    logger: { info() {}, warn() {}, error() {} },
  }
  plugin.apply(ctx, {})
  const status = tools.get('access_browser_status')
  check(status !== undefined, 'the shipped bundle registers access_browser_status')
  const value = await status.execute({}, { agent: { id: 'session-review' }, signal: { throwIfAborted() {} } })
  const leaked = Object.entries(value).filter(([, field]) => field === undefined).map(([key]) => key)
  check(leaked.length === 0, 'status returns no undefined field', leaked.join(', '))
  let roundTripped = true
  try {
    JSON.parse(JSON.stringify(value))
  } catch {
    roundTripped = false
  }
  check(roundTripped, 'status output is lossless JSON')
  check(typeof value.carrier === 'string' && typeof value.bridgeState === 'string', 'status names the carrier and the bridge state')
}
await rm(project, { recursive: true, force: true })
await rm(work, { recursive: true, force: true })

if (failed > 0) {
  console.error(`\n${failed} review check(s) failed`)
  process.exit(1)
}
console.log('\nall review checks passed')
