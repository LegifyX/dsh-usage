/**
 * RouterPlus Pass: local accumulation of the Pass draw per UTC month.
 *
 * The RouterPlus API exposes neither the Pass tier, its allowance, nor its
 * renewal date. `GET /v1/usage` returns only the 20 most recent attempts, so
 * the monthly draw must be accumulated here from every poll. This module is
 * pure: it parses attempts and merges them into a persisted draw ledger. The
 * host service owns the HTTP probe and the file.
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

/** One billable attempt as reported by `/v1/usage`. */
export interface RouterPlusAttempt {
  /** `request_id|at|deployment|inference_cost_usd`: failover attempts share a request_id but are separate rows. */
  key: string
  /** ISO 8601 attempt time; buckets the draw by UTC month. */
  at: string
  /** The list-price draw in USD (`inference_cost_usd`). */
  usd: number
}

/** One stored draw: an attempt key and its USD amount. */
export interface RouterPlusDraw {
  at: string
  usd: number
}

/** On-disk draw ledger: UTC month `YYYY-MM` → attempts by key. */
export interface RouterPlusDrawLedger {
  version: 1
  months: Record<string, Record<string, RouterPlusDraw>>
  /**
   * The reader's one-time alignment to the RouterPlus console total, for one
   * UTC month. The total for that month is the stored draws plus this value.
   */
  baseline?: { month: string; usd: number }
}

/** Whether the attempt is a Pass draw that reduced the monthly allowance. */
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

/** The UTC month key `YYYY-MM` of an ISO instant, or undefined for a bad instant. */
export function routerPlusMonth(at: string): string | undefined {
  const date = new Date(at)
  return Number.isNaN(date.getTime()) ? undefined : at.slice(0, 7)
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
    if (at === undefined || routerPlusMonth(at) === undefined || typeof usd !== 'number' || !Number.isFinite(usd) || usd <= 0) continue
    const key = [attempt.request_id, at, attempt.deployment, usd].map((part) => part === undefined || part === null ? '' : String(part)).join('|')
    draws.push({ key, at, usd })
  }
  return draws
}

/**
 * Merge draws into a ledger in place. A month keeps only the two most recent
 * UTC months so the file stays small; the current month is never dropped.
 * @param ledger - the ledger to update.
 * @param draws - the draws found in the latest usage response.
 * @param nowMs - the current instant, for month retention.
 * @returns the number of newly added attempts.
 */
export function mergeRouterPlusDraws(ledger: RouterPlusDrawLedger, draws: readonly RouterPlusAttempt[], nowMs: number): number {
  let added = 0
  for (const draw of draws) {
    const month = routerPlusMonth(draw.at)
    if (month === undefined) continue
    const bucket = (ledger.months[month] ??= {})
    if (bucket[draw.key] !== undefined) continue
    bucket[draw.key] = { at: draw.at, usd: draw.usd }
    added += 1
  }
  const current = new Date(nowMs).toISOString().slice(0, 7)
  let previous: string | undefined
  for (let back = 1; back <= 2 && previous === undefined; back += 1) {
    const date = new Date(Date.UTC(Number(current.slice(0, 4)), Number(current.slice(5, 7)) - 1 - back, 1))
    const candidate = date.toISOString().slice(0, 7)
    if (ledger.months[candidate] !== undefined) previous = candidate
  }
  for (const month of Object.keys(ledger.months)) {
    if (month !== current && month !== previous) delete ledger.months[month]
  }
  return added
}

/** Sum the draws stored for one UTC month. */
export function routerPlusMonthDraw(ledger: RouterPlusDrawLedger, month: string): number {
  const bucket = ledger.months[month]
  if (bucket === undefined) return 0
  let sum = 0
  for (const draw of Object.values(bucket)) {
    if (Number.isFinite(draw.usd) && draw.usd > 0) sum += draw.usd
  }
  return sum
}

/** An empty ledger. */
export function createRouterPlusLedger(): RouterPlusDrawLedger {
  return { version: 1, months: {} }
}

/** The manual baseline stored for one UTC month, or 0. */
export function routerPlusBaseline(ledger: RouterPlusDrawLedger, month: string): number {
  const base = ledger.baseline
  return base !== undefined && base.month === month && Number.isFinite(base.usd) && base.usd > 0 ? base.usd : 0
}

/** The stored draws plus the manual baseline for one UTC month. */
export function routerPlusMonthUsed(ledger: RouterPlusDrawLedger, month: string): number {
  return routerPlusMonthDraw(ledger, month) + routerPlusBaseline(ledger, month)
}

/**
 * Align the month total with the value the RouterPlus console shows. The
 * baseline is the difference between that value and the stored draws. A value
 * below the stored draws sets the baseline to 0. The baseline applies to the
 * current UTC month only.
 */
export function syncRouterPlusBaseline(ledger: RouterPlusDrawLedger, consoleUsd: number, nowMs: number): void {
  const month = new Date(nowMs).toISOString().slice(0, 7)
  const base = Number.isFinite(consoleUsd) ? Math.max(0, consoleUsd - routerPlusMonthDraw(ledger, month)) : 0
  ledger.baseline = { month, usd: base }
}

/**
 * Read a persisted ledger defensively. Records that do not match the shape are
 * dropped; a corrupt file degrades to an empty ledger.
 */
export function deserializeRouterPlusLedger(raw: unknown): RouterPlusDrawLedger {
  const ledger = createRouterPlusLedger()
  if (typeof raw !== 'object' || raw === null) return ledger
  const months = (raw as Record<string, unknown>).months
  if (typeof months !== 'object' || months === null) return ledger
  const baseline = (raw as Record<string, unknown>).baseline
  if (typeof baseline === 'object' && baseline !== null) {
    const record = baseline as Record<string, unknown>
    if (typeof record.month === 'string' && /^\d{4}-\d{2}$/.test(record.month)
      && typeof record.usd === 'number' && Number.isFinite(record.usd) && record.usd >= 0) {
      ledger.baseline = { month: record.month, usd: record.usd }
    }
  }
  for (const [month, bucket] of Object.entries(months as Record<string, unknown>)) {
    if (!/^\d{4}-\d{2}$/.test(month) || typeof bucket !== 'object' || bucket === null) continue
    for (const [key, draw] of Object.entries(bucket as Record<string, unknown>)) {
      if (typeof draw !== 'object' || draw === null) continue
      const record = draw as Record<string, unknown>
      if (typeof record.at !== 'string' || routerPlusMonth(record.at) !== month) continue
      if (typeof record.usd !== 'number' || !Number.isFinite(record.usd) || record.usd <= 0) continue
      ;(ledger.months[month] ??= {})[key] = { at: record.at, usd: record.usd }
    }
  }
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
 * Build the monthly plan fact for a chosen tier and an accumulated draw.
 * The window carries the dollar amount as `detail` so the UI shows
 * `$0.15 of $125.00` instead of a tiny percentage; `percent` still drives the
 * bar. The renewal date is unknown, so `resetsAt` is omitted.
 */
export function routerPlusPlan(tier: RouterPlusTier, draws: RouterPlusDrawLedger, nowMs: number): {
  planName: string
  windows: Array<{ key: 'month'; percent: number; detail: string }>
} {
  const allowance = ROUTERPLUS_ALLOWANCE_USD[tier] ?? ROUTERPLUS_ALLOWANCE_USD.pass
  const used = routerPlusMonthUsed(draws, new Date(nowMs).toISOString().slice(0, 7))
  const percent = allowance > 0 ? Math.max(0, Math.min(100, (used / allowance) * 100)) : 0
  return {
    planName: routerPlusTierLabel(tier),
    windows: [{ key: 'month', percent, detail: `${routerPlusUsd(used)} of ${routerPlusUsd(allowance)}` }],
  }
}
