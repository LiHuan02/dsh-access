/**
 * Flow steps on the renderer carrier.
 *
 * `access_browser_do` was CDP-only, which made the tool list lie: the same
 * single steps worked on the built-in webview, so a batch failing with "needs
 * the desktop bridge" was a capability gap, not a real limitation. This module
 * runs the same steps through the renderer's own operations, one after another,
 * and reports the per-step results so a failure names its step.
 *
 * The expressions are shared with the CDP runner on purpose: a target resolved
 * by text, or a field filled through the native setter, must behave the same
 * whichever carrier answers.
 */

export interface FlowDeps {
  /** One `browser.*` operation on the renderer carrier. */
  call: (op: string, args: any, timeoutMs?: number) => Promise<any>
}

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))

/** One element lookup, as the expression that returns it (or null). */
export function targetExpression(target: any): string {
  const by = String(target?.by ?? 'css')
  const value = String(target?.value ?? target?.text ?? '')
  if (by === 'ref') {
    return `window.__dshAccessRefs && window.__dshAccessRefs.get(${Number(target?.ref ?? value) || 0})`
  }
  if (by === 'xpath') {
    return `(() => { try { return document.evaluate(${JSON.stringify(value)}, document, null, 9, null).singleNodeValue } catch { return null } })()`
  }
  if (by === 'text') {
    return `(() => {
      const want = ${JSON.stringify(value)}
      if (want === '') return null
      const nodes = Array.from(document.querySelectorAll('a,button,[role=button],input,select,textarea,label,summary,li,td,h1,h2,h3,span,div'))
      const exact = nodes.find((el) => ((el.innerText || el.value || '') + '').trim() === want)
      if (exact !== undefined) return exact
      const partial = nodes.filter((el) => ((el.innerText || '') + '').trim().includes(want))
      partial.sort((a, b) => ((a.innerText || '') + '').length - ((b.innerText || '') + '').length)
      return partial[0] ?? null
    })()`
  }
  return `document.querySelector(${JSON.stringify(value)})`
}

/** Resolve a target to viewport coordinates for a real mouse click. */
function tapExpression(target: any): string {
  return `(() => {
    const el = ${targetExpression(target)}
    if (el === null || el === undefined) return ''
    el.scrollIntoView({ block: 'center', inline: 'center' })
    const rect = el.getBoundingClientRect()
    return JSON.stringify({ x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 })
  })()`
}

/** Fill a field the way a framework-controlled input expects. */
function fillExpression(target: any, text: string, submit: boolean): string {
  return `(() => {
    const el = ${targetExpression(target)}
    if (el === null || el === undefined) return false
    el.focus()
    const proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype
      : el instanceof HTMLSelectElement ? HTMLSelectElement.prototype
      : HTMLInputElement.prototype
    const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set
    if (setter) setter.call(el, ${JSON.stringify(text)})
    else el.value = ${JSON.stringify(text)}
    el.dispatchEvent(new Event('input', { bubbles: true }))
    el.dispatchEvent(new Event('change', { bubbles: true }))
    ${submit ? `if (el.form && typeof el.form.requestSubmit === 'function') el.form.requestSubmit()` : ''}
    return true
  })()`
}

/** Evaluate an expression on the renderer carrier and read its value back. */
async function evaluate(deps: FlowDeps, expression: string): Promise<any> {
  const answer = await deps.call('browser.eval', { expression }, 30_000)
  if (answer?.ok !== true) throw new Error(String(answer?.error ?? 'the page refused the expression'))
  return answer.value
}

async function poll(deps: FlowDeps, expression: string, want: boolean, budgetMs = 15_000): Promise<boolean> {
  const deadline = Date.now() + budgetMs
  let seen = false
  while (Date.now() < deadline) {
    try {
      seen = (await evaluate(deps, expression)) === true
    } catch {
      seen = false
    }
    if (seen === want) return true
    await sleep(200)
  }
  return false
}

/**
 * Run the same step vocabulary the CDP carrier accepts, in order.
 *
 * @returns the tool result: `ok`, per-step values for `eval`, and the failing
 *   step on failure (never a bare "batching needs the bridge").
 */
export async function runFlow(deps: FlowDeps, steps: any[]): Promise<any> {
  const results: { step: number; value: any }[] = []
  for (let index = 0; index < steps.length; index += 1) {
    const step = steps[index]
    if (step === null || typeof step !== 'object') continue
    const key = Object.keys(step)[0]
    const value = (step as any)[key]
    try {
      if (key === 'open') {
        const answer = await deps.call('browser.open', { url: String(value ?? '') }, 45_000)
        if (answer?.ok !== true) throw new Error(String(answer?.error ?? 'the page did not open'))
      } else if (key === 'tap' || key === 'click') {
        const raw = await evaluate(deps, tapExpression(value))
        let point: any
        try {
          point = typeof raw === 'string' ? JSON.parse(raw) : raw
        } catch {
          point = undefined
        }
        if (point === undefined || point === null || typeof point.x !== 'number') {
          return { ok: false, error: `step ${index + 1}: no element matched ${JSON.stringify(value)}`, steps: results }
        }
        const answer = await deps.call('browser.click', { x: point.x, y: point.y }, 20_000)
        if (answer?.ok !== true) throw new Error(String(answer?.error ?? 'the click was refused'))
      } else if (key === 'field' || key === 'fill') {
        const ok = await evaluate(deps, fillExpression(value?.target ?? value, String(value?.text ?? ''), value?.submit === true))
        if (ok !== true) {
          return { ok: false, error: `step ${index + 1}: no field matched ${JSON.stringify(value?.target ?? value)}`, steps: results }
        }
      } else if (key === 'type') {
        const answer = await deps.call('browser.type', { text: String(value ?? '') }, 20_000)
        if (answer?.ok !== true) throw new Error(String(answer?.error ?? 'the typing was refused'))
      } else if (key === 'key') {
        const answer = await deps.call('browser.key', { key: String(value ?? '') }, 20_000)
        if (answer?.ok !== true) throw new Error(String(answer?.error ?? 'the key was refused'))
      } else if (key === 'scroll') {
        const answer = await deps.call('browser.scroll', { deltaY: Number(value) || 600 }, 20_000)
        if (answer?.ok !== true) throw new Error(String(answer?.error ?? 'the scroll was refused'))
      } else if (key === 'sleep_ms') {
        await sleep(Math.min(Number(value) || 0, 30_000))
      } else if (key === 'eval') {
        const evaluated = await evaluate(deps, String(value ?? ''))
        results.push({ step: index + 1, value: evaluated })
      } else if (key === 'wait_text' || key === 'wait_gone') {
        const text = String(value ?? '')
        const want = key === 'wait_text'
        const expression = `document.body ? document.body.innerText.includes(${JSON.stringify(text)}) : false`
        if (!(await poll(deps, expression, want))) {
          return { ok: false, error: `step ${index + 1}: "${text}" never ${want ? 'appeared' : 'disappeared'}`, steps: results }
        }
      } else if (key === 'wait_url') {
        const wanted = String(value ?? '')
        const deadline = Date.now() + 15_000
        let current = ''
        while (Date.now() < deadline) {
          current = String(await evaluate(deps, 'location.href') ?? '')
          if (current.includes(wanted)) break
          await sleep(200)
        }
        if (!current.includes(wanted)) {
          return { ok: false, error: `step ${index + 1}: the page never reached ${wanted} (at ${current})`, steps: results }
        }
      } else if (key === 'wait_idle') {
        await poll(deps, "document.readyState === 'complete'", true, 20_000)
      } else if (key === 'check') {
        const spec = value ?? {}
        const expression = spec.selector !== undefined
          ? `document.querySelector(${JSON.stringify(String(spec.selector))}) !== null`
          : spec.url !== undefined
            ? `location.href.includes(${JSON.stringify(String(spec.url))})`
            : `(document.body ? document.body.innerText.includes(${JSON.stringify(String(spec.text ?? ''))}) : false)`
        if ((await evaluate(deps, expression)) !== true) {
          return { ok: false, error: `step ${index + 1}: check failed ${JSON.stringify(spec)}`, steps: results }
        }
      }
    } catch (error) {
      return { ok: false, error: `step ${index + 1} (${key}): ${error instanceof Error ? error.message : String(error)}`, steps: results }
    }
  }
  const primary = results.length > 0 ? results[results.length - 1].value : undefined
  return {
    ok: true,
    steps: results,
    value: typeof primary === 'string' ? primary : undefined,
    url: String(await evaluate(deps, 'location.href').catch(() => '') ?? ''),
  }
}
