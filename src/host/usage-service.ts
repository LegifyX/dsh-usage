/**
 * The dsh-usage host service: folds live session usage into the persistent
 * ledger, probes each configured provider's balance/coding-plan endpoint on
 * a poll cycle, and serves the current provider's strip-ready view inside
 * the overview document. Secrets stay in the host process; the browser only
 * ever sees the overview document.
 * @module @legifyx/dsh-usage/host/usage-service
 */

import { mkdir, open, readFile, rename, unlink } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import { credentialKey, credentialRef } from '@deepseek-ai/dsh-credentials'
import type { Session, SessionEvent } from '@deepseek-ai/dsh-session'
import type { TokenUsage } from '@deepseek-ai/dsh-llm'
import { dshHome } from '../dsh-home.ts'
import { withIdentityEncoding } from './http.ts'
import { adapterFor, adapterForRoute as resolveAdapter, balanceAppliesToRoute, isDeepSeekProviderRoute, originOf, providerErrorMessage, quotaAppliesToRoute, spendAppliesToRoute } from '../core/adapters.ts'
import type { BalanceParse, PlanParse, ProviderAdapter, QuotaParse, SpendParse } from '../core/adapters.ts'
import { discoverUsage, shapeUrl, USAGE_SHAPES, isLoopbackBaseURL } from '../core/discovery.ts'
import type { UsageShape } from '../core/discovery.ts'
import { foldAliasRoutes } from '../core/provider-routes.ts'
import { deepseekModelSpend } from '../core/pricing.ts'
import { createLedgerDocument, deserializeLedger, foldUsage, ledgerDayKeys, localDateKey, pruneLedger, summarizeDays, totalTokens } from '../core/ledger.ts'
import type { BalanceView, CredentialKind, PlanView, ProviderSnapshotState, ProviderSnapshotView, QuotaView, SpendLimitView, UsageDayView, UsageLedgerDocument, UsageOverviewView, UsageTokenTotals } from '../core/types.ts'
import { addTotals, emptyTotals } from '../core/types.ts'
import { resolveSpendDisplay, type SpendDisplay } from '../core/spend.ts'
import { createRouterPlusLedger, deserializeRouterPlusLedger, mergeRouterPlusDraws, routerPlusPlan, syncRouterPlusTotal, type RouterPlusAttempt, type RouterPlusDrawLedger, type RouterPlusTier } from '../core/routerplus.ts'

/** Per-route credential fact the probes run against. */
interface ResolvedCredential {
  kind: CredentialKind
  /** The probe secret: an API key, or an OAuth access token for oauth-aware adapters. */
  key?: string
  /** Provider account id riding a dedicated header, when the credential carries one. */
  accountId?: string
}

/** One LLM provider route the service knows about. */
interface ProviderRoute {
  id: string
  displayName: string
  /** Whether the LLM runtime serves requests on this route; a catalog-only entry is dormant. */
  live: boolean
}

/** Poll-loop options; re-applied live on settings change. */
export interface UsageServiceOptions {
  pollIntervalSec: number
  retainDays: number
  /**
   * RouterPlus Pass tier the reader pays for. RouterPlus reports no tier,
   * allowance, or renewal date, so the plugin uses this setting to compute
   * the monthly allowance window. Optional so an older caller keeps `pass`.
   */
  routerplusPlan?: RouterPlusTier
  /**
   * The RouterPlus console's Pass total at the last sync, in USD. A change
   * sets the local cycle total to this value; the field stays at the value the
   * reader entered, and the plugin adds later draws to it.
   */
  routerplusUsedUsd?: number
  /**
   * How the browser halves should read the stored CNY costs. Optional so a
   * caller that predates the display setting keeps the CNY rendering (issue
   * #1937); the overview stamps the resolved value on every document.
   */
  display?: SpendDisplay
}

/** Probe timeout per HTTP call. */
const PROBE_TIMEOUT_MS = 10_000

/** Ledger flush debounce. */
const FLUSH_DEBOUNCE_MS = 3_000

/** How many trend days the overview serves. */
const TREND_DAYS = 30

/** Best-effort typed service read: absent services resolve to undefined at runtime. */
function service<T>(ctx: Context, name: string): T | undefined {
  try {
    return (ctx as unknown as { get(name: string): unknown }).get(name) as T | undefined
  } catch {
    return undefined
  }
}

/**
 * Atomic JSON write through a unique temp file + fsync + rename. The temp
 * name is per-call so two overlapping flushes can never interleave into one
 * temp file, and the fsync closes the rename-lands-but-bytes-are-not-durable
 * window.
 */
async function writeJsonAtomic(path: string, value: unknown): Promise<void> {
  const temp = `${path}.${process.pid}.${Date.now()}.tmp`
  try {
    const handle = await open(temp, 'w')
    try {
      await handle.writeFile(JSON.stringify(value, null, 1), 'utf8')
      await handle.sync()
    } finally {
      await handle.close()
    }
    await rename(temp, path)
  } catch (error) {
    await unlink(temp).catch(() => {})
    throw error
  }
}

function unwrapVolatiles(value: unknown): unknown {
  if (value === null || value === undefined) return value
  if (typeof value === 'object') {
    if (typeof (value as { get?: unknown }).get === 'function') {
      return unwrapVolatiles((value as { get(): unknown }).get())
    }
    if (Array.isArray(value)) {
      return value.map(unwrapVolatiles)
    }
    const result: Record<string, unknown> = {}
    for (const [k, v] of Object.entries(value)) {
      result[k] = unwrapVolatiles(v)
    }
    return result
  }
  return value
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function deepMerge(base: unknown, patch: unknown): unknown {
  if (!isPlainObject(base) || !isPlainObject(patch)) return patch !== undefined ? patch : base
  const result: Record<string, unknown> = { ...base }
  for (const [key, value] of Object.entries(patch)) {
    if (value === undefined) continue
    result[key] = isPlainObject(value) && isPlainObject(result[key]) ? deepMerge(result[key], value) : value
  }
  return result
}

/**
 * Read a foreign settings namespace's resolved value (the llm adapter
 * profiles, the agent default model). Resolves across pre-0.1.7 settings.get(),
 * 0.1.7 SettingsForms.describe(), live loader entries, and configEditor.
 * Unregistered namespaces read as undefined; nothing here throws into the poll loop.
 */
function readNamespace(ctx: Context, ns: string): unknown {
  try {
    // 1. Try legacy settings.get(ns) or 0.1.7 settings.describe()
    const settings = service<{
      get?(ns: unknown): unknown
      describe?(options?: unknown): Array<{ ns: string; value: unknown }>
    }>(ctx, 'settings')
    if (settings !== undefined) {
      if (typeof settings.get === 'function') {
        const value = settings.get(ns)
        if (value !== undefined) return unwrapVolatiles(value)
      }
      if (typeof settings.describe === 'function') {
        const descriptors = settings.describe({ redactSecrets: false })
        if (Array.isArray(descriptors)) {
          const match = descriptors.find((d) =>
            d.ns === ns
            || (ns === 'llm-pi-ai' && (d.ns === 'llm' || isPlainObject((d.value as { providers?: unknown })?.providers)))
            || (ns === 'llm-deepseek' && (d.ns === 'llm-deepseek' || d.ns === 'llm-deepseek-api-key'))
          )
          if (match !== undefined && match.value !== undefined) {
            return unwrapVolatiles(match.value)
          }
        }
      }
    }

    // 2. Try ctx.root.loader or ctx.loader entries
    const loader = (ctx as unknown as {
      root?: { loader?: { entries(): Iterable<{ options: { id: string; name?: string }; fiber?: { config?: unknown } }> } }
      loader?: { entries(): Iterable<{ options: { id: string; name?: string }; fiber?: { config?: unknown } }> }
    }).root?.loader
      ?? (ctx as unknown as {
        loader?: { entries(): Iterable<{ options: { id: string; name?: string }; fiber?: { config?: unknown } }> }
      }).loader
    if (loader !== undefined && typeof loader.entries === 'function') {
      for (const entry of loader.entries()) {
        const id = entry.options?.id
        const name = entry.options?.name
        if (
          id === ns
          || name === `@deepseek-ai/dsh-${ns}`
          || name?.endsWith(`/${ns}`)
          || (ns === 'llm-pi-ai' && (id === 'llm' || name === '@deepseek-ai/dsh-llm-pi-ai'))
          || (ns === 'llm-deepseek' && (id === 'llm-deepseek-api-key' || name === '@deepseek-ai/dsh-llm-deepseek-api-key'))
        ) {
          if (entry.fiber?.config !== undefined) {
            return unwrapVolatiles(entry.fiber.config)
          }
        }
      }
    }

    // 3. Try configEditor service
    const editor = service<{
      configuration?(): Array<{
        entry: { options: { id: string; name?: string }; fiber?: { config?: unknown } }
        inherited: Record<string, unknown>
        override: Record<string, unknown>
      }>
    }>(ctx, 'configEditor')
    if (editor !== undefined && typeof editor.configuration === 'function') {
      const rows = editor.configuration()
      const match = rows.find((r) => {
        const id = r.entry.options.id
        const name = r.entry.options.name
        return (
          id === ns
          || name === `@deepseek-ai/dsh-${ns}`
          || name?.endsWith(`/${ns}`)
          || (ns === 'llm-pi-ai' && (id === 'llm' || name === '@deepseek-ai/dsh-llm-pi-ai'))
          || (ns === 'llm-deepseek' && (id === 'llm-deepseek-api-key' || name === '@deepseek-ai/dsh-llm-deepseek-api-key'))
        )
      })
      if (match !== undefined) {
        if (match.entry.fiber?.config !== undefined) {
          return unwrapVolatiles(match.entry.fiber.config)
        }
        return unwrapVolatiles(deepMerge(match.inherited, match.override))
      }
    }
  } catch {
    return undefined
  }
  return undefined
}

/** One cached discovery result for a route that has no hand-written adapter. */
interface ProbeRecord {
  /** Origin the discovery ran against; a base-URL change invalidates the record. */
  origin: string
  /** Winning shape id, absent when no shape matched. */
  shape?: string
  /** Fact kind the shape produced (`balance` or `spend`). */
  kind?: 'balance' | 'spend'
  /** Endpoint the shape lives at, for diagnostics. */
  endpoint?: string
  ok: boolean
  checkedAt: number
}

/** A failed discovery is retried only after this long. */
const PROBE_RETRY_MS = 7 * 24 * 3_600_000

/**
 * @param ctx - host context.
 * @param options - resolved poll/retention settings.
 */
export class UsageService {
  private readonly ctx: Context
  private options: UsageServiceOptions
  private readonly persistDir: string
  private readonly ledgerPath: string
  private readonly snapshotsPath: string
  private readonly probesPath: string
  /** Local accumulation of RouterPlus Pass draws; the API reports no monthly total. */
  private readonly routerPlusPath: string

  private ledger: UsageLedgerDocument = createLedgerDocument()
  private readonly snapshots = new Map<string, ProviderSnapshotState>()
  /** Discovery cache for routes with no hand-written adapter. */
  private probes: Record<string, ProbeRecord> = {}
  /** RouterPlus Pass draws accumulated by UTC month, seeded from `/v1/usage`. */
  private routerPlusLedger: RouterPlusDrawLedger = createRouterPlusLedger()
  /** The initial state load; RouterPlus draws wait for it before they merge or write. */
  private loadPromise: Promise<void> | undefined
  /** Per-live-session route attribution (WeakMap: disposed sessions age out). */
  private readonly sessionRoutes = new WeakMap<Session, { provider: string; model: string }>()
  /** The most recent route seen this boot; the sidebar strip and the header highlight follow it. */
  private current: { provider?: string; model?: string; source: 'live' | 'default' } = { source: 'default' }

  private sessionListenerDisposer: (() => void) | undefined
  private pollTimer: ReturnType<typeof setTimeout> | undefined
  private flushTimer: ReturnType<typeof setTimeout> | undefined
  private pollInFlight = false
  /** The running poll cycle; manual refresh joins it instead of no-oping. */
  private pollPromise: Promise<void> | undefined
  /** Serialized ledger flushes: overlapping debounce/stop flushes queue, never interleave. */
  private flushChain: Promise<void> = Promise.resolve()
  /** True once loadPersisted finished; nothing may overwrite the files before that. */
  private loaded = false
  private disposed = false
  /** Last prune guard: once per local day, and whenever retention shrinks. */
  private lastPrune: { dayKey: string; retainDays: number } | undefined

  constructor(ctx: Context, options: UsageServiceOptions) {
    this.ctx = ctx
    this.options = options
    this.persistDir = join(dshHome(), 'dsh-usage')
    this.ledgerPath = join(this.persistDir, 'usage-ledger.json')
    this.snapshotsPath = join(this.persistDir, 'provider-snapshots.json')
    this.probesPath = join(this.persistDir, 'provider-probes.json')
    this.routerPlusPath = join(this.persistDir, 'routerplus-pass.json')
  }

  /** Start the listeners, load persisted state, and arm the first poll. */
  start(): void {
    this.sessionListenerDisposer = this.ctx.on('session/event', (session, event) => this.onSessionEvent(session, event))
    this.loadPromise = this.loadPersisted()
    this.rearmPoll(2_000)
  }

  /**
   * Stop timers and flush pending ledger writes. The returned promise
   * resolves after the final flush lands, so a successor instance (the Host
   * reloads the profile row on a config change) can serialize its first load
   * behind it.
   */
  stop(): Promise<void> {
    this.disposed = true
    if (this.pollTimer !== undefined) clearTimeout(this.pollTimer)
    if (this.flushTimer !== undefined) clearTimeout(this.flushTimer)
    this.sessionListenerDisposer?.()
    return this.flushLedger()
  }

  /** Re-apply options to this running instance; retention shrink prunes now. */
  applyOptions(options: UsageServiceOptions): void {
    const tierChanged = (this.options.routerplusPlan ?? 'pass') !== (options.routerplusPlan ?? 'pass')
    const usedChanged = (this.options.routerplusUsedUsd ?? 0) !== (options.routerplusUsedUsd ?? 0)
    this.options = options
    this.pruneIfNeeded()
    if (usedChanged) void this.syncRouterPlusUsed(options.routerplusUsedUsd ?? 0)
    // A new Pass tier changes the allowance denominator. Refresh the plan
    // now instead of waiting for the next poll.
    else if (tierChanged) void this.pollNow()
  }

  /** Force one poll now (manual refresh route); joins an in-flight cycle. */
  async refresh(): Promise<void> {
    await this.pollNow()
  }

  /** Assemble the overview document the browser section renders. */
  overview(): UsageOverviewView {
    const todayKey = localDateKey(Date.now())
    const routes = this.listProviderRoutes()
    const providers: ProviderSnapshotView[] = []
    for (const route of routes) {
      const adapter = this.adapterForRoute(route.id)
      const snapshot = this.snapshots.get(route.id)
      const error = snapshot?.balanceError ?? snapshot?.planError ?? snapshot?.quotaError ?? snapshot?.spendError
      providers.push({
        provider: route.id,
        displayName: route.displayName || adapter?.displayName || route.id,
        credential: snapshot?.credential ?? 'none',
        supported: route.id === 'deepseek-account'
          || (adapter !== undefined && (adapter.balance !== undefined || adapter.plan !== undefined || adapter.quota !== undefined || adapter.spend !== undefined)),
        // Whether this route prices against the official DeepSeek family.
        deepseekFamily: isDeepSeekProviderRoute(route.id, this.routeBaseUrl(route.id)),
        // The signed-in account route has no adapter of its own (familyOnly),
        // but probeAccountBalance() fills its balance, so the row is a real
        // balance row rather than an unsupported one.
        ...(route.id === 'deepseek-account' ? { balanceSupported: true } : {}),
        // A balance endpoint that belongs to another origin does not report
        // THIS route's account: it is supported by the adapter but not
        // applicable here, and the UI renders it as unsupported rather than
        // showing the other account's number (issue #1688).
        ...(adapter?.balance !== undefined && balanceAppliesToRoute(adapter, this.routeBaseUrl(route.id))
          ? { balanceSupported: true }
          : {}),
        ...(adapter?.balance !== undefined && !balanceAppliesToRoute(adapter, this.routeBaseUrl(route.id))
          ? { balanceSupported: false }
          : {}),
        ...(adapter?.plan !== undefined ? { planSupported: true } : {}),
        ...(adapter?.quota !== undefined && quotaAppliesToRoute(adapter, this.routeBaseUrl(route.id)) ? { quotaSupported: true } : {}),
        ...(adapter?.spend !== undefined && spendAppliesToRoute(adapter, this.routeBaseUrl(route.id)) ? { spendSupported: true } : {}),
        ...(snapshot?.balance !== undefined ? { balance: snapshot.balance } : {}),
        ...(snapshot?.balances !== undefined ? { balances: snapshot.balances } : {}),
        ...(snapshot?.plan !== undefined ? { plan: snapshot.plan } : {}),
        ...(snapshot?.quota !== undefined ? { quota: snapshot.quota } : {}),
        ...(snapshot?.spend !== undefined ? { spend: snapshot.spend } : {}),
        ...(error !== undefined ? { error } : {}),
        ...(snapshot?.updatedAt !== undefined ? { updatedAt: snapshot.updatedAt } : {}),
      })
    }
    providers.sort((a, b) => Number(b.supported) - Number(a.supported) || a.displayName.localeCompare(b.displayName))
    const allKeys = ledgerDayKeys(this.ledger)
    const days = allKeys.slice(-TREND_DAYS)
    const range = summarizeDays(days.map((key) => this.ledger.days[key] ?? {}))
    return {
      updatedAt: Date.now(),
      // Display only: costs stay stored in CNY (issue #1937).
      display: resolveSpendDisplay(this.options.display),
      providers,
      current: this.currentView(),
      usage: {
        today: this.daySummary(todayKey),
        days: days.map((date) => {
          const summary = this.daySummary(date)
          return { date, totals: summary.totals }
        }),
        range: {
          from: days[0] ?? todayKey,
          to: days[days.length - 1] ?? todayKey,
          totals: range.totals,
          providers: range.providers,
        },
        // Every retained day, not just the trend window: the day picker's
        // option list reaches back to the oldest day retention still keeps.
        availableDays: allKeys,
      },
    }
  }

  /**
   * The strip-ready current-provider view: the resolved display name plus
   * today's ledger totals for the provider's adapter family (the route
   * itself when adapter-less). `today` is absent on a day without usage —
   * a strip about nothing is noise, not information.
   */
  private currentView(): UsageOverviewView['current'] {
    const provider = this.current.provider
    if (provider === undefined) return { ...this.current }
    let snapshot = this.snapshots.get(provider)
    if (snapshot === undefined) {
      const family = adapterFor(provider)
      if (family !== undefined) {
        for (const [id, candidate] of this.snapshots) {
          if (adapterFor(id) === family) {
            snapshot = candidate
            break
          }
        }
      }
    }
    const displayName = snapshot?.displayName ?? this.routeDisplayName(provider)
    const today = this.familyUsageToday(provider)
    return {
      ...this.current,
      displayName,
      ...(today.calls > 0 && totalTokens(today) > 0 ? { today } : {}),
    }
  }

  /**
   * One retained local day aggregated per provider and model, as the day
   * route serves it. A day the ledger never held — pruned by retention, or
   * simply without usage — reads as a zeroed day rather than an error, so a
   * picker selection that aged out degrades to "no usage" instead of a broken
   * panel. The route gates the key's shape before it gets here.
   */
  day(dateKey: string): UsageDayView {
    return this.daySummary(dateKey)
  }

  /** One local day aggregated per provider. */
  private daySummary(dateKey: string): UsageDayView {
    const day = this.ledger.days[dateKey] ?? {}
    const { totals, providers } = summarizeDays([day])
    return { date: dateKey, totals, providers }
  }

  /**
   * Today's ledger totals for one provider's adapter family — the exact
   * route when adapter-less, the merged family otherwise, so aliased routes
   * of one account (the deepseek catalog id and its runtime alias) fold
   * together.
   */
  private familyUsageToday(provider: string): UsageTokenTotals {
    const family = adapterFor(provider)
    let merged = emptyTotals()
    for (const row of this.daySummary(localDateKey(Date.now())).providers) {
      const same = family === undefined ? row.provider === provider : adapterFor(row.provider) === family
      if (same) merged = addTotals(merged, row.totals)
    }
    return merged
  }

  /**
   * The display name for a route key: the LLM runtime's first, then the
   * adapter's, then the id itself — the snapshot may not exist for
   * adapter-less routes, yet the sidebar strip still needs a legible title.
   */
  private routeDisplayName(provider: string): string {
    const route = this.listProviderRoutes().find((entry) => entry.id === provider)
    return route?.displayName || this.adapterForRoute(provider)?.displayName || provider
  }

  // ------------------------------------------------------------------
  // Session usage fold
  // ------------------------------------------------------------------

  private onSessionEvent(session: Session, event: SessionEvent): void {
    try {
      if (event.type === 'request/header') {
        const config = (event.data as { header?: { config?: { provider?: string; model?: string } } }).header?.config
        if (config?.provider !== undefined) {
          this.sessionRoutes.set(session, { provider: config.provider, model: config.model ?? '' })
          this.current = { provider: config.provider, model: config.model, source: 'live' }
        }
      } else if (event.type === 'request/context') {
        const data = event.data as { provider?: string; model?: string }
        if (data.provider !== undefined) {
          this.sessionRoutes.set(session, { provider: data.provider, model: data.model ?? '' })
          this.current = { provider: data.provider, model: data.model, source: 'live' }
        }
      } else if (event.type === 'assistant/message') {
        const usage = (event.data as { usage?: TokenUsage }).usage
        if (usage === undefined) return
        const route = this.sessionRoutes.get(session)
        if (route === undefined || route.provider === '') return
        foldUsage(this.ledger, Date.now(), route.provider, route.model || 'unknown', this.totalsFrom(usage, route.provider, route.model || 'unknown', Date.now(), this.routeBaseUrl(route.provider)))
        this.scheduleFlush()
      }
    } catch {
      // A malformed event must never break the session loop.
    }
  }

  /**
   * Normalize a provider TokenUsage into the ledger bucket (one call). The
   * DeepSeek official family is priced at the fold instant (its billing
   * period is time-of-day); other families stay unpriced (cost 0).
   */
  private totalsFrom(usage: TokenUsage, provider: string, model: string, atMs: number, baseURL: string | undefined): UsageTokenTotals {
    const totals = emptyTotals()
    totals.inputTokens = usage.inputTokens
    totals.outputTokens = usage.outputTokens
    totals.cacheReadTokens = usage.cacheReadTokens ?? 0
    totals.cacheWriteTokens = usage.cacheWriteTokens ?? 0
    totals.reasoningTokens = usage.reasoningTokens ?? 0
    totals.calls = 1
    if (isDeepSeekProviderRoute(provider, baseURL)) {
      totals.cost = deepseekModelSpend(model, totals, atMs)
      totals.costUsd = deepseekModelSpendUsd(model, totals, atMs)
    }
    return totals
  }

  // ------------------------------------------------------------------
  // Persistence
  // ------------------------------------------------------------------

  private async loadPersisted(): Promise<void> {
    try {
      const [rawLedger, rawSnapshots, rawProbes, rawDraws] = await Promise.all([
        readFile(this.ledgerPath, 'utf8').catch(() => undefined),
        readFile(this.snapshotsPath, 'utf8').catch(() => undefined),
        readFile(this.probesPath, 'utf8').catch(() => undefined),
        readFile(this.routerPlusPath, 'utf8').catch(() => undefined),
      ])
      if (rawLedger !== undefined) {
        const loaded = deserializeLedger(JSON.parse(rawLedger))
        // Merge into (never replace) the live document: folds that landed
        // during the read window must survive the load.
        for (const [dayKey, providers] of Object.entries(loaded.days)) {
          const atMs = new Date(dayKey + 'T12:00:00').getTime()
          for (const [provider, models] of Object.entries(providers)) {
            for (const [model, totals] of Object.entries(models)) {
              foldUsage(this.ledger, atMs, provider, model, totals)
            }
          }
        }
        pruneLedger(this.ledger, localDateKey(Date.now()), this.options.retainDays)
        this.lastPrune = { dayKey: localDateKey(Date.now()), retainDays: this.options.retainDays }
      }
      if (rawProbes !== undefined) {
        const parsed = JSON.parse(rawProbes) as { probes?: Record<string, ProbeRecord> }
        if (typeof parsed === 'object' && parsed !== null && typeof parsed.probes === 'object' && parsed.probes !== null) {
          for (const [provider, record] of Object.entries(parsed.probes)) {
            if (typeof record !== 'object' || record === null || typeof record.origin !== 'string') continue
            if (typeof record.ok !== 'boolean' || typeof record.checkedAt !== 'number') continue
            this.probes[provider] = record
          }
        }
      }
      if (rawSnapshots !== undefined) {
        const parsed = JSON.parse(rawSnapshots) as { providers?: Record<string, ProviderSnapshotState> }
        if (typeof parsed === 'object' && parsed !== null && typeof parsed.providers === 'object' && parsed.providers !== null) {
          for (const [provider, snapshot] of Object.entries(parsed.providers)) {
            if (typeof snapshot === 'object' && snapshot !== null && typeof snapshot.provider === 'string') {
              this.snapshots.set(provider, snapshot)
            }
          }
        }
      }
      // RouterPlus Pass draws are accumulated locally; the API returns only
      // the recent attempts. Load after the snapshots so a corrupt draw file
      // cannot hide them.
      if (rawDraws !== undefined) {
        try {
          this.routerPlusLedger = deserializeRouterPlusLedger(JSON.parse(rawDraws))
        } catch {
          this.routerPlusLedger = createRouterPlusLedger()
        }
      }
    } catch {
      // Corrupt or unreadable state starts fresh; the next flush rewrites it.
    } finally {
      // Only now may flushes overwrite the persisted files.
      this.loaded = true
    }
  }

  private scheduleFlush(): void {
    if (this.flushTimer !== undefined || this.disposed) return
    this.flushTimer = setTimeout(() => {
      this.flushTimer = undefined
      void this.flushLedger()
    }, FLUSH_DEBOUNCE_MS)
  }

  /**
   * Queue one ledger flush behind the previous one. Debounce and stop-time
   * flushes serialize here, so two `writeJsonAtomic` calls can never run
   * concurrently on the same path.
   */
  private flushLedger(): Promise<void> {
    const next = this.flushChain.then(() => this.writeLedgerOnce())
    this.flushChain = next.catch(() => {})
    return next
  }

  private async writeLedgerOnce(): Promise<void> {
    // Never overwrite the persisted file before it has been loaded: a flush
    // racing the load window would otherwise clobber history with a partial
    // document.
    if (!this.loaded) return
    try {
      await mkdir(dirname(this.ledgerPath), { recursive: true })
      await writeJsonAtomic(this.ledgerPath, this.ledger)
    } catch {
      // Persistence failures degrade silently; the in-memory ledger keeps counting.
    }
  }

  /**
   * Prune days past retention. Runs at most once per local day and whenever
   * `retainDays` shrinks — not only at startup, so long-lived processes and
   * live settings changes both honor retention.
   */
  private pruneIfNeeded(): void {
    const todayKey = localDateKey(Date.now())
    if (this.lastPrune?.dayKey === todayKey && this.lastPrune.retainDays === this.options.retainDays) return
    const pruned = pruneLedger(this.ledger, todayKey, this.options.retainDays)
    this.lastPrune = { dayKey: todayKey, retainDays: this.options.retainDays }
    if (pruned > 0) this.scheduleFlush()
  }

  private async persistSnapshots(): Promise<void> {
    if (!this.loaded) return
    try {
      await mkdir(dirname(this.snapshotsPath), { recursive: true })
      await writeJsonAtomic(this.snapshotsPath, {
        version: 1,
        providers: Object.fromEntries(this.snapshots),
      })
    } catch {
      // Same silent degradation as the ledger.
    }
  }

  // ------------------------------------------------------------------
  // Poll loop
  // ------------------------------------------------------------------

  private rearmPoll(delayMs: number): void {
    if (this.disposed) return
    if (this.pollTimer !== undefined) clearTimeout(this.pollTimer)
    this.pollTimer = setTimeout(() => {
      this.pollTimer = undefined
      void this.pollNow().finally(() => this.rearmPoll(Math.max(30, this.options.pollIntervalSec) * 1000))
    }, delayMs)
  }

  /**
   * The adapter serving one route: the hand-written registry first, then a
   * discovered endpoint from the probe cache. Discovery results are only used
   * after a successful parse, so an arbitrary provider never gets a guessed
   * fact.
   */
  private adapterForRoute(provider: string): ProviderAdapter | undefined {
    const fixed = resolveAdapter(provider, this.routeBaseUrl(provider))
    if (fixed !== undefined) return fixed
    const record = this.probes[provider]
    if (record === undefined || record.ok !== true || record.shape === undefined || record.kind === undefined) return undefined
    const shape = USAGE_SHAPES.find((entry) => entry.id === record.shape)
    if (shape === undefined) return undefined
    const baseURL = this.routeBaseUrl(provider)
    if (baseURL === undefined) return undefined
    const half = {
      origin: originOf(baseURL),
      build: ({ apiKey }: { apiKey: string }) => ({ url: shapeUrl(baseURL, shape), headers: { authorization: `Bearer ${apiKey}` } }),
      parse: (status: number, body: unknown) => status === 200 ? shape.parse(body) : undefined,
    }
    return record.kind === 'balance'
      ? { ids: [provider], displayName: provider, balance: half as ProviderAdapter['balance'] }
      : { ids: [provider], displayName: provider, spend: half as ProviderAdapter['spend'] }
  }

  /**
   * Adapter for a route, discovering one on first sight. A provider whose
   * discovery failed is retried only after a week; the manual rescan clears
   * the cache. Routes without a credential or a usable base URL are skipped.
   */
  private async ensureAdapter(route: ProviderRoute): Promise<ProviderAdapter | undefined> {
    const fixed = resolveAdapter(route.id, this.routeBaseUrl(route.id))
    if (fixed !== undefined) return fixed
    const baseURL = this.routeBaseUrl(route.id)
    if (baseURL === undefined || baseURL.trim() === '' || isLoopbackBaseURL(baseURL)) return undefined
    const origin = originOf(baseURL)
    if (origin === undefined) return undefined
    const existing = this.probes[route.id]
    if (existing !== undefined && existing.origin === origin) {
      if (existing.ok) return this.adapterForRoute(route.id)
      if (Date.now() - existing.checkedAt < PROBE_RETRY_MS) return undefined
    }
    const credential = await this.resolveCredential(route.id)
    if (credential.key === undefined) return undefined
    const found = await discoverUsage(baseURL, credential.key)
    if (found === undefined) {
      this.probes[route.id] = { origin, ok: false, checkedAt: Date.now() }
      await this.persistProbes()
      return undefined
    }
    this.probes[route.id] = {
      origin,
      shape: found.shape.id,
      kind: 'limit' in found.fact ? 'spend' : 'balance',
      endpoint: shapeUrl(baseURL, found.shape),
      ok: true,
      checkedAt: Date.now(),
    }
    await this.persistProbes()
    return this.adapterForRoute(route.id)
  }

  /** Rewrite the probe cache after a discovery or a rescan. */
  private async persistProbes(): Promise<void> {
    if (!this.loaded) return
    try {
      await mkdir(dirname(this.probesPath), { recursive: true })
      await writeJsonAtomic(this.probesPath, { version: 1, probes: this.probes })
    } catch {
      // Persistence failures leave the in-memory cache usable.
    }
  }

  /**
   * Clear every discovery result and re-scan on the next poll. Snapshots of
   * discovered routes are dropped too, so a shape that no longer matches does
   * not keep presenting stale facts.
   */
  async rescan(): Promise<void> {
    const discovered = new Set(Object.keys(this.probes))
    this.probes = {}
    for (const id of discovered) this.snapshots.delete(id)
    await this.persistProbes()
    await this.pollNow()
  }

  /**
   * One poll cycle: enumerate routes, resolve credentials, probe.
   * A call while a cycle is already running joins that cycle instead of
   * returning immediately, so a manual refresh always waits for real probes.
   */
  pollNow(): Promise<void> {
    if (this.pollInFlight) return this.pollPromise ?? Promise.resolve()
    if (this.disposed) return Promise.resolve()
    this.pollInFlight = true
    const cycle = (async () => {
      try {
        this.pruneIfNeeded()
        const routes = this.listProviderRoutes()
        const seen = new Set<string>()
        for (const route of routes) {
          // Probes serialize at up to 2 × PROBE_TIMEOUT_MS per route; bail
          // out of a cycle that outlived the service.
          if (this.disposed) return
          seen.add(route.id)
          const adapter = await this.ensureAdapter(route)
          if (adapter === undefined || (adapter.balance === undefined && adapter.plan === undefined && adapter.quota === undefined && adapter.spend === undefined)) continue
          await this.probeRoute(route, adapter)
        }
        for (const id of [...this.snapshots.keys()]) {
          if (!seen.has(id)) this.snapshots.delete(id)
        }
        for (const id of Object.keys(this.probes)) {
          if (!seen.has(id)) delete this.probes[id]
        }
        if (this.disposed) return
        await this.probeAccountBalance(routes)
        if (this.disposed) return
        await this.persistSnapshots()
      } finally {
        this.pollInFlight = false
        this.pollPromise = undefined
      }
    })()
    this.pollPromise = cycle
    return cycle
  }

  /**
   * Read the signed-in DeepSeek account's wallet balance.
   *
   * `deepseek-account` is a familyOnly route: the API-key balance endpoint may
   * report a different account, so probing it there would mis-attribute money
   * (issue #1772). The harness account service is the only source that sees
   * this account. A signed-out or failed read leaves the previous snapshot in
   * place rather than blanking the row.
   */
  private async probeAccountBalance(routes: readonly ProviderRoute[]): Promise<void> {
    const route = routes.find((entry) => entry.id === 'deepseek-account')
    if (route === undefined) return
    const account = service<{
      getBalance(metadata: { version: string; locale: string; timezoneOffsetSeconds: number }): Promise<
        | null
        | {
          status: string
          value?: Array<{ currency: string; balance: string }>
          bonusWallets?: Array<{ currency: string; balance: string }>
        }
      >
    }>(this.ctx, 'deepseekAccount')
    if (account === undefined || typeof account.getBalance !== 'function') return
    try {
      const result = await account.getBalance({
        version: '1.0.0',
        locale: 'en',
        timezoneOffsetSeconds: -new Date().getTimezoneOffset() * 60,
      })
      if (result === null || result.status !== 'ready') return
      const sums = new Map<string, number>()
      for (const wallet of [...(result.value ?? []), ...(result.bonusWallets ?? [])]) {
        const currency = typeof wallet.currency === 'string' ? wallet.currency : 'CNY'
        const value = Number.parseFloat(wallet.balance)
        if (!Number.isFinite(value)) continue
        sums.set(currency, (sums.get(currency) ?? 0) + value)
      }
      const updatedAt = Date.now()
      // One wallet per currency: the account service reports CNY and USD as
      // separate wallets, and summing them would invent a number that cannot
      // be spent. Order them CNY, USD, then the rest alphabetically.
      const rank = (currency: string): number => {
        const code = currency.toUpperCase()
        return code === 'CNY' ? 0 : code === 'USD' ? 1 : 2
      }
      const balances = [...sums.entries()]
        .sort((a, b) => rank(a[0]) - rank(b[0]) || a[0].localeCompare(b[0]))
        .map(([currency, value]) => ({ currency, totalBalance: value.toFixed(2), updatedAt }))
      if (balances.length === 0) return
      this.snapshots.set(route.id, {
        provider: route.id,
        displayName: route.displayName || 'DeepSeek Account',
        credential: 'oauth',
        supported: true,
        // `balance` stays the primary (CNY when the account holds it) because
        // the observed-spend watch reads one CNY series; `balances` carries
        // every currency the card renders.
        balance: balances[0],
        balances,
        updatedAt,
      })
    } catch {
      // Keep the last good reading; the row shows its age instead of failing.
    }
  }

  /**
   * Every route the service probes and renders: the runtime's live providers
   * plus the configurable directory's catalog entries, then alias-folded so a
   * dormant catalog entry cannot shadow the live route of the same adapter
   * family (see foldAliasRoutes).
   */
  private listProviderRoutes(): ProviderRoute[] {
    const routes = new Map<string, ProviderRoute>()
    const runtime = service<{ listProviders(): Array<{ id: string; name: string }>; listConfigurableProviders(): Array<{ provider: string; displayName: string }> }>(this.ctx, 'llm')
    if (runtime !== undefined) {
      try {
        for (const provider of runtime.listProviders()) {
          if (provider.id !== '') routes.set(provider.id, { id: provider.id, displayName: provider.name, live: true })
        }
        for (const provider of runtime.listConfigurableProviders()) {
          if (!routes.has(provider.provider)) routes.set(provider.provider, { id: provider.provider, displayName: provider.displayName, live: false })
        }
      } catch {
        // Registry hiccups degrade to an empty list; the next poll retries.
      }
    }
    return foldAliasRoutes([...routes.values()])
  }

  private async probeRoute(route: ProviderRoute, adapter: NonNullable<ReturnType<typeof adapterFor>>): Promise<void> {
    const credential = await this.resolveCredential(route.id)
    const previous = this.snapshots.get(route.id)
    // The balance endpoint is per ORIGIN, not per route key: a profile that
    // points a shared route id (`deepseek`) at another host is a different
    // account, and probing the official endpoint would print this account's
    // money under that route's name (issue #1688). Such a route reports the
    // balance as unsupported instead.
    const balanceApplies = balanceAppliesToRoute(adapter, this.routeBaseUrl(route.id))
    const quotaApplies = quotaAppliesToRoute(adapter, this.routeBaseUrl(route.id))
    const spendApplies = spendAppliesToRoute(adapter, this.routeBaseUrl(route.id))
    if (credential.key === undefined) {
      // Nothing to probe with (oauth grant, no credential): retained facts
      // would never refresh again, so the row resets to its credential
      // state instead of presenting stale data as current.
      this.snapshots.set(route.id, {
        provider: route.id,
        displayName: route.displayName || adapter.displayName,
        credential: credential.kind,
        supported: true,
        updatedAt: Date.now(),
      })
      return
    }
    const snapshot: ProviderSnapshotState = {
      provider: route.id,
      displayName: route.displayName || adapter.displayName,
      credential: credential.kind,
      supported: true,
      ...(adapter.balance !== undefined && !balanceApplies ? { balanceSupported: false } : {}),
      updatedAt: Date.now(),
    }
    const runProbe = async (kind: 'balance' | 'plan' | 'quota' | 'spend'): Promise<BalanceView | PlanView | QuotaView | SpendLimitView | undefined> => {
      const half = adapter[kind]
      if (half === undefined) return undefined
      if (kind === 'balance' && !balanceApplies) return undefined
      if (kind === 'quota' && !quotaApplies) return undefined
      if (kind === 'spend' && !spendApplies) return undefined
      try {
        const spec = half.build({ apiKey: credential.key as string, ...(credential.accountId !== undefined ? { accountId: credential.accountId } : {}) })
        const response = await fetch(spec.url, withIdentityEncoding({
          headers: spec.headers,
          signal: AbortSignal.timeout(PROBE_TIMEOUT_MS),
        }))
        const body: unknown = await response.json().catch(() => undefined)
        if (!response.ok) throw new Error(providerErrorMessage(response.status, body))
        const parsed = half.parse(response.status, body)
        if (parsed === undefined) throw new Error('unrecognized response shape')
        const updatedAt = Date.now()
        if (kind === 'balance') {
          const fact = parsed as BalanceParse
          return { currency: fact.currency, totalBalance: fact.totalBalance, updatedAt }
        }
        if (kind === 'quota') {
          const fact = parsed as QuotaParse
          return { planName: fact.planName, price: fact.price, meters: fact.meters, updatedAt }
        }
        if (kind === 'spend') {
          const fact = parsed as SpendParse
          return { currency: fact.currency, used: fact.used, limit: fact.limit, window: fact.window, ...(fact.resetsAt !== undefined ? { resetsAt: fact.resetsAt } : {}), updatedAt }
        }
        const plan = parsed as PlanParse
        if (plan.routerPlusDraws !== undefined) {
          // RouterPlus reports no allowance or cycle total. Accumulate the
          // Pass draws into the running total and show it against the tier.
          await this.recordRouterPlusDraws(plan.routerPlusDraws)
          const computed = routerPlusPlan(this.options.routerplusPlan ?? 'pass', this.routerPlusLedger)
          return { planName: computed.planName, windows: computed.windows, updatedAt }
        }
        return { planName: plan.planName, windows: plan.windows, updatedAt }
      } catch (error) {
        // Per-fact error slot: a success in the other probe half can no
        // longer clear this failure (and a stale fact always carries the
        // error line explaining why it is stale).
        const message = error instanceof Error ? error.message.slice(0, 200) : String(error)
        if (kind === 'balance') snapshot.balanceError = message
        else if (kind === 'quota') snapshot.quotaError = message
        else if (kind === 'spend') snapshot.spendError = message
        else snapshot.planError = message
        return undefined
      }
    }
    const balance = await runProbe('balance')
    // A failed probe keeps the previous fact visible (stale but useful) only
    // while this adapter still has that half. A fact from a discovery probe
    // (or an older adapter) must not outlive the half that produced it: the
    // RouterPlus `/v1/key` discovery reported `$0.00 / unlimited`, which is
    // not a spend fact of this adapter.
    if (balance !== undefined) snapshot.balance = balance as BalanceView
    else if (previous?.balance !== undefined && adapter.balance !== undefined) snapshot.balance = previous.balance
    const plan = await runProbe('plan')
    if (plan !== undefined) snapshot.plan = plan as PlanView
    else if (previous?.plan !== undefined && adapter.plan !== undefined) snapshot.plan = previous.plan
    const quota = await runProbe('quota')
    if (quota !== undefined) snapshot.quota = quota as QuotaView
    else if (previous?.quota !== undefined && adapter.quota !== undefined) snapshot.quota = previous.quota
    const spend = await runProbe('spend')
    if (spend !== undefined) snapshot.spend = spend as SpendLimitView
    else if (previous?.spend !== undefined && adapter.spend !== undefined) snapshot.spend = previous.spend
    this.snapshots.set(route.id, snapshot)
  }

  /**
   * Merge the Pass draws reported by the latest response into the running
   * total and write the ledger. The first run seeds from the last 20 attempts;
   * later polls count draws that have left that window. A poll gap longer
   * than 20 attempts can miss draws. The total never resets on a clock: the
   * Pass cycle follows the purchase date, which the API does not expose.
   */
  private async recordRouterPlusDraws(draws: readonly RouterPlusAttempt[]): Promise<void> {
    if (this.loadPromise !== undefined) await this.loadPromise
    const added = mergeRouterPlusDraws(this.routerPlusLedger, draws)
    if (added === 0) return
    await this.persistRouterPlusLedger()
  }

  /**
   * Set the Pass total to the RouterPlus console value the reader entered.
   * A poll runs first so the rows that value already covers are marked as
   * seen; a second poll then shows the synced total. The same entry starts a
   * new cycle when the console has one.
   */
  private async syncRouterPlusUsed(consoleUsd: number): Promise<void> {
    if (this.loadPromise !== undefined) await this.loadPromise
    await this.pollNow()
    syncRouterPlusTotal(this.routerPlusLedger, consoleUsd, Date.now())
    await this.persistRouterPlusLedger()
    await this.pollNow()
  }

  /** Write the RouterPlus draw ledger; a failure keeps the in-memory total. */
  private async persistRouterPlusLedger(): Promise<void> {
    try {
      await mkdir(dirname(this.routerPlusPath), { recursive: true })
      await writeJsonAtomic(this.routerPlusPath, this.routerPlusLedger)
    } catch {
      // Persistence failures degrade silently; the in-memory ledger keeps counting.
    }
  }

  /**
   * Resolve the credential backing one route: pi-ai credential records
   * first, then the profile's apiKeyEnv reference, then the DeepSeek
   * official adapter's env reference. OAuth grants hand their stored access
   * token to the oauth-aware adapters (Codex plan quota); a stale token
   * fails its probe with a 401 and refreshes the next time the harness
   * itself runs that provider.
   */
  private async resolveCredential(provider: string): Promise<ResolvedCredential> {
    const credentials = service<{
      readRecord(key: unknown): Promise<{ kind: string; key?: string; env?: Record<string, string>; payload?: unknown } | undefined>
      resolve(ref: unknown): Promise<{ value: string } | undefined>
    }>(this.ctx, 'credentials')
    if (credentials === undefined) return { kind: 'none' }
    try {
      const record = await credentials.readRecord(credentialKey('llm-pi-ai', provider))
      if (record?.kind === 'api-key' && typeof record.key === 'string' && record.key !== '') {
        return { kind: 'api-key', key: record.key }
      }
      if (record?.kind === 'grant' && typeof record.payload === 'object' && record.payload !== null) {
        // pi-ai stores its OAuth credential verbatim: { type: 'oauth', access, refresh, expires, ... }.
        const payload = record.payload as Record<string, unknown>
        const access = typeof payload.access === 'string' && payload.access !== '' ? payload.access : undefined
        const accountId = typeof payload.chatgpt_account_id === 'string' && payload.chatgpt_account_id !== '' ? payload.chatgpt_account_id : undefined
        if (access !== undefined) return { kind: 'oauth', key: access, ...(accountId !== undefined ? { accountId } : {}) }
        return { kind: 'oauth' }
      }
    } catch {
      // Invalid record ids read as absent.
    }
    try {
      const profile = this.piAiProfile(provider)
      const envName = profile?.apiKeyEnv ?? (isDeepSeekProviderRoute(provider, this.routeBaseUrl(provider)) ? this.deepseekApiKeyEnv() : undefined)
      if (typeof envName === 'string' && envName !== '') {
        const resolved = await credentials.resolve(credentialRef(envName))
        if (resolved?.value !== undefined && resolved.value !== '') return { kind: 'env', key: resolved.value }
      }
    } catch {
      // Malformed references read as absent.
    }
    return { kind: 'none' }
  }

  /** The llm-pi-ai profile object for one provider route, when configured. */
  private piAiProfile(provider: string): { apiKeyEnv?: string; baseURL?: string } | undefined {
    const section = readNamespace(this.ctx, 'llm-pi-ai') as { providers?: Record<string, { apiKeyEnv?: string; baseURL?: string }> } | undefined
    return section?.providers?.[provider]
  }

  /** The DeepSeek official adapter's credential reference name. */
  private deepseekApiKeyEnv(): string {
    const section = readNamespace(this.ctx, 'llm-deepseek') as { apiKeyEnv?: string } | undefined
    return section?.apiKeyEnv ?? 'DEEPSEEK_API_KEY'
  }

  /** The DeepSeek official adapter's configured baseURL. */
  private deepseekBaseUrl(): string | undefined {
    const section = readNamespace(this.ctx, 'llm-deepseek') as { baseURL?: string } | undefined
    return section?.baseURL
  }

  /** The effective base URL for a provider route (pi-ai or deepseek). */
  private routeBaseUrl(provider: string): string | undefined {
    return this.piAiProfile(provider)?.baseURL ?? (isDeepSeekProviderRoute(provider) ? this.deepseekBaseUrl() : undefined)
  }

}
