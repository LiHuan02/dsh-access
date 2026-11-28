/**
 * Which tabs to close, as a pure decision.
 *
 * The review that started this work counted twenty tabs after one task: eight
 * blank, three copies of a login page. Two rules fix that without ever touching
 * a page the human opened:
 *
 *  1. a tab the agent created and left blank for a while is garbage;
 *  2. the agent's own tabs are capped, and the oldest goes first.
 *
 * Both rules need the same input — what the tabs are, which of them this plugin
 * created, and when — so the decision lives here and the carriers only act on it.
 * Nothing here closes a tab it cannot prove the agent owns.
 */

export interface TabRow {
  /** Carrier-specific identity: a CDP guest id or a sidebar tab id. */
  id: string
  url?: string
  title?: string
  /** True only for tabs this plugin opened (tracked by the host). */
  ours?: boolean
  /** When the tab was first seen, for the idle rule. */
  firstSeen?: number
}

export interface TabPolicyOptions {
  /** The tab that must survive: the page the caller is driving right now. */
  keepId?: string
  /** How many of our own tabs may exist at once. */
  budget?: number
  /** How long a blank tab must have been blank before it is garbage. */
  idleMs?: number
  now?: number
}

const BLANK = (tab: TabRow): boolean => {
  const url = String(tab.url ?? '')
  const title = String(tab.title ?? '')
  return url === '' || url === 'about:blank' || /^about:blank#/.test(url) || title === '' || /^untitled/i.test(title)
}

/**
 * Tabs to close, most important first.
 *
 * Blank agent tabs that have been blank past the idle window are returned first;
 * if the agent still holds more tabs than the budget, the oldest extras follow.
 * Tabs created by somebody else are never in the result.
 */
export function tabsToClose(tabs: TabRow[], options: TabPolicyOptions = {}): string[] {
  const keepId = options.keepId
  const budget = Math.max(1, options.budget ?? 3)
  const idleMs = options.idleMs ?? 45_000
  const now = options.now ?? Date.now()

  const mine = tabs.filter((tab) => tab.ours === true && tab.id !== keepId)
  const idle = mine
    .filter((tab) => BLANK(tab) && tab.firstSeen !== undefined && now - (tab.firstSeen as number) >= idleMs)
    .sort((a, b) => (a.firstSeen ?? 0) - (b.firstSeen ?? 0))

  // Blank tabs are dropped first; they are not just over budget, they are useless.
  const keptAfterIdle = mine.filter((tab) => !idle.some((candidate) => candidate.id === tab.id))
  const overflow = keptAfterIdle.length + 1 > budget
    ? keptAfterIdle
      .sort((a, b) => (a.firstSeen ?? 0) - (b.firstSeen ?? 0))
      .slice(0, keptAfterIdle.length + 1 - budget)
    : []

  return [...idle.map((tab) => tab.id), ...overflow.map((tab) => tab.id)]
}

/** True when the tab shows nothing at all — used to decide if a new tab was ours. */
export function isBlankTab(tab: TabRow): boolean {
  return BLANK(tab)
}
