/**
 * RouterPlus Pass: local accumulation of the Pass draws for the current
 * billing cycle.
 *
 * The RouterPlus API exposes neither the Pass tier, its allowance, the cycle
 * start, nor the renewal date. `/v1/usage` returns only the 20 most recent
 * attempts, so the draw total must be accumulated here from every poll. The
 * billing cycle follows the purchase date, not the UTC calendar month, so the
 * plugin never resets the total on a clock. The reader aligns the total to the
 * console value, which also starts a new cycle when the console shows one.
 * This module is pure: it parses attempts and merges them into a persisted
 * ledger. The host service owns the HTTP probe and the file.
 * @module @legifyx/dsh-usage/core/routerplus
 */

/** The Pass tiers a reader can select, with their monthly allowance in USD. */
export const ROUTERPLUS_TIERS = ['pass', 'plus', 'max'] as const
export type RouterPlusTier = (typeof ROUTERPLUS_TIERS)[number]

/** Monthly allowance in USD for each tier (pricing page, 2026-12). */
export const ROUTERPLUS_ALLOWANCE_USD: Record<RouterPlusTier, number> = {
  pass: 125,
  plus: 260,
  max: 1500,
}

/** Model whose zero-cost house draws are Pass draws. */
const PASS_MODEL = 'deepseek/deepseek-v4.1-flash-1214'

/** How many attempt keys the ledger keeps for de-duplication; the API window is 20 rows. */
const SEEN_LIMIT = 1000

/** One billable attempt as reported by `/v1/usage`. */
export interface RouterPlusAttempt {
  /** `request_id|at|deployment|inference_cost_usd`: failover attempts share a request_id but are separate rows. */
  key: string
  /** ISO 8601 attempt time. */
  at: string
  /** The list-price draw in USD (`inference_cost_usd`). */
  usd: number
}

/**
 * On-disk Pass ledger: one running total for the current billing cycle.
 *
 * Version 1 stored draws in UTC month buckets and added a month-scoped
 * baseline. The Pass cycle is not the UTC calendar month, so version 2 keeps a
 * single total and never resets it on a clock.
 */
export interface RouterPlusDrawLedger {
  version: 2
  /**
   * Total USD taken from the allowance this cycle: the recorded draws plus the
   * alignment the reader last entered. Only a reader sync changes it down.
   */
  usedUsd: number
  /** The console total at the last explicit sync, when the reader entered one. */
  syncedUsd?: number
  /** ISO 8601 instant of the last explicit sync. */
  syncedAt?: string
  /** Attempt keys already counted, with their dispatch instant. */
  seen: Record<string, string>
}

/** Whether a usage row is a Pass draw that took money from the allowance. */
export function isRouterPlusPassDraw(row: unknown): boolean {
  if (typeof row !== 'object' || row === null) return false
  const attempt = row as Record<string, unknown>
  const cost = attempt.cost_usd
  const inference = attempt.inference_cost_usd
  if (typeof inference !== 'number' || !Number.isFinite(inference) || inference <= 0) return false
  const priceSnapshot = attempt.price_snapshot_id
  if (typeof priceSnapshot === 'string' && priceSnapshot.startsWith('pass:')) return true
  return attempt.billing_source === 'house'
    && attempt.model === PASS_MODEL
    && cost === 0
}

/** Whether a string parses as an instant. */
function isInstant(at: string): boolean {
  return !Number.isNaN(new Date(at).getTime())
}

/**
 * Read the Pass draws out of one `/v1/usage` response body. Runs on every
 * poll; the result is the complete recent set the service merges (so a draw
 * whose cost was null before settlement is picked up after settlement).
 * @param body - the parsed JSON body.
 * @returns the detected Pass draws, or undefined when the body is not a usage document.
 */
export function parseRouterPlusDraws(body: unknown): RouterPlusAttempt[] | undefined {
  if (typeof body !== 'object' || body === null) return undefined
  const attempts = (body as Record<string, unknown>).recent_attempts
  if (!Array.isArray(attempts)) return undefined
  const draws: RouterPlusAttempt[] = []
  for (const row of attempts) {
    if (!isRouterPlusPassDraw(row)) continue
    const attempt = row as Record<string, unknown>
    const at = typeof attempt.at === 'string' ? attempt.at : undefined
    const usd = attempt.inference_cost_usd
    if (at === undefined || !isInstant(at) || typeof usd !== 'number' || !Number.isFinite(usd) || usd <= 0) continue
    const key = [attempt.request_id, at, attempt.deployment, usd].map((part) => part === undefined || part === null ? '' : String(part)).join('|')
    draws.push({ key, at, usd })
  }
  return draws
}

/** Drop the oldest seen keys; the API returns only the 20 newest attempts. */
function pruneSeen(ledger: RouterPlusDrawLedger): void {
  const entries = Object.entries(ledger.seen)
  if (entries.length <= SEEN_LIMIT) return
  entries.sort((left, right) => (isInstant(right[1]) ? Date.parse(right[1]) : 0) - (isInstant(left[1]) ? Date.parse(left[1]) : 0))
  ledger.seen = Object.fromEntries(entries.slice(0, SEEN_LIMIT))
}

/**
 * Add new draws to the running total in place. A key already counted is
 * skipped, so later polls do not count the same attempt again.
 * @param ledger - the ledger to update.
 * @param draws - the draws found in the latest usage response.
 * @returns the number of newly added attempts.
 */
export function mergeRouterPlusDraws(ledger: RouterPlusDrawLedger, draws: readonly RouterPlusAttempt[]): number {
  let added = 0
  for (const draw of draws) {
    if (ledger.seen[draw.key] !== undefined) continue
    if (!Number.isFinite(draw.usd) || draw.usd <= 0) continue
    ledger.usedUsd += draw.usd
    ledger.seen[draw.key] = draw.at
    added += 1
  }
  if (added > 0) pruneSeen(ledger)
  return added
}

/**
 * Set the running total to the RouterPlus console value the reader entered.
 * This is the only action that can lower the total, so it also starts a new
 * cycle when the console shows one.
 * @param ledger - the ledger to update.
 * @param consoleUsd - the console's Pass usage for the current cycle.
 * @param nowMs - the current instant, recorded as the sync time.
 */
export function syncRouterPlusTotal(ledger: RouterPlusDrawLedger, consoleUsd: number, nowMs: number): void {
  if (!Number.isFinite(consoleUsd) || consoleUsd < 0) return
  ledger.usedUsd = consoleUsd
  ledger.syncedUsd = consoleUsd
  ledger.syncedAt = new Date(nowMs).toISOString()
}

/** An empty ledger. */
export function createRouterPlusLedger(): RouterPlusDrawLedger {
  return { version: 2, usedUsd: 0, seen: {} }
}

/**
 * Read a persisted ledger defensively. Version 1 month buckets migrate to one
 * total: all stored draws plus the old month-scoped baseline. Records that do
 * not match the shape are dropped; a corrupt file degrades to an empty ledger.
 */
export function deserializeRouterPlusLedger(raw: unknown): RouterPlusDrawLedger {
  const ledger = createRouterPlusLedger()
  if (typeof raw !== 'object' || raw === null) return ledger
  const source = raw as Record<string, unknown>

  if (source.version === 2) {
    ledger.usedUsd = typeof source.usedUsd === 'number' && Number.isFinite(source.usedUsd) && source.usedUsd >= 0 ? source.usedUsd : 0
    if (typeof source.syncedUsd === 'number' && Number.isFinite(source.syncedUsd) && source.syncedUsd >= 0) ledger.syncedUsd = source.syncedUsd
    if (typeof source.syncedAt === 'string' && isInstant(source.syncedAt)) ledger.syncedAt = source.syncedAt
    const seen = source.seen
    if (typeof seen === 'object' && seen !== null) {
      for (const [key, at] of Object.entries(seen as Record<string, unknown>)) {
        if (typeof at === 'string' && isInstant(at)) ledger.seen[key] = at
      }
    }
    pruneSeen(ledger)
    return ledger
  }

  // Version 1: month buckets plus an optional month-scoped baseline.
  const months = source.months
  if (typeof months !== 'object' || months === null) return ledger
  for (const bucket of Object.values(months as Record<string, unknown>)) {
    if (typeof bucket !== 'object' || bucket === null) continue
    for (const [key, draw] of Object.entries(bucket as Record<string, unknown>)) {
      if (typeof draw !== 'object' || draw === null) continue
      const record = draw as Record<string, unknown>
      if (typeof record.at !== 'string' || !isInstant(record.at)) continue
      if (typeof record.usd !== 'number' || !Number.isFinite(record.usd) || record.usd <= 0) continue
      ledger.usedUsd += record.usd
      ledger.seen[key] = record.at
    }
  }
  const baseline = source.baseline
  if (typeof baseline === 'object' && baseline !== null) {
    const record = baseline as Record<string, unknown>
    if (typeof record.month === 'string' && /^\d{4}-\d{2}$/.test(record.month)
      && typeof record.usd === 'number' && Number.isFinite(record.usd) && record.usd > 0) {
      // The old baseline was part of that month's total, so it stays in the
      // running total. The reader can sync to the console to correct it.
      ledger.usedUsd += record.usd
    }
  }
  pruneSeen(ledger)
  return ledger
}

/** Format a USD amount for the plan label (`$12.34`; more digits below one cent). */
export function routerPlusUsd(amount: number): string {
  if (!Number.isFinite(amount) || amount <= 0) return '$0.00'
  if (amount < 0.01) {
    // A small draw stays visible instead of rounding to $0.00.
    return `$${amount.toFixed(6).replace(/0+$/, '').replace(/\.$/, '')}`
  }
  const fixed = amount.toFixed(2)
  const [whole, fraction] = fixed.split('.')
  const grouped = (whole ?? '0').replace(/\B(?=(\d{3})+(?!\d))/g, ',')
  return fraction === undefined ? `$${grouped}` : `$${grouped}.${fraction}`
}

/** A short tier label (`Pass`, `Plus`, `Max`). */
export function routerPlusTierLabel(tier: RouterPlusTier): string {
  return tier.charAt(0).toUpperCase() + tier.slice(1)
}

/**
 * Build the plan fact for a chosen tier and the running total.
 * The window carries the dollar amount as `detail` so the UI shows
 * `$20.73 of $125.00` instead of a tiny percentage; `percent` still drives
 * the bar. The renewal date is unknown, so `resetsAt` is omitted.
 */
export function routerPlusPlan(tier: RouterPlusTier, ledger: RouterPlusDrawLedger): {
  planName: string
  windows: Array<{ key: 'month'; percent: number; detail: string }>
} {
  const allowance = ROUTERPLUS_ALLOWANCE_USD[tier] ?? ROUTERPLUS_ALLOWANCE_USD.pass
  const used = Number.isFinite(ledger.usedUsd) && ledger.usedUsd > 0 ? ledger.usedUsd : 0
  const percent = allowance > 0 ? Math.max(0, Math.min(100, (used / allowance) * 100)) : 0
  return {
    planName: routerPlusTierLabel(tier),
    windows: [{ key: 'month', percent, detail: `${routerPlusUsd(used)} of ${routerPlusUsd(allowance)}` }],
  }
}
