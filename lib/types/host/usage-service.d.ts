/**
 * The dsh-usage host service: folds live session usage into the persistent
 * ledger, probes each configured provider's balance/coding-plan endpoint on
 * a poll cycle, and serves the current provider's strip-ready view inside
 * the overview document. Secrets stay in the host process; the browser only
 * ever sees the overview document.
 * @module @legifyx/dsh-usage/host/usage-service
 */
import type { Context } from '@deepseek-ai/cordis';
import type { UsageDayView, UsageOverviewView } from '../core/types.ts';
import { type SpendDisplay } from '../core/spend.ts';
import type { RouterPlusTier } from '../core/routerplus.ts';
/** Poll-loop options; re-applied live on settings change. */
export interface UsageServiceOptions {
    pollIntervalSec: number;
    retainDays: number;
    /**
     * How the browser halves should read the stored CNY costs. Optional so a
     * caller that predates the display setting keeps the CNY rendering (issue
     * #1937); the overview stamps the resolved value on every document.
     */
    display?: SpendDisplay;
    /**
     * RouterPlus Pass tier the reader pays for. RouterPlus reports no tier,
     * allowance, or renewal date, so the plugin uses this setting to compute
     * the monthly allowance window. Optional so an older caller keeps `pass`.
     */
    routerplusPlan?: RouterPlusTier;
    /**
     * The RouterPlus console's Pass total at the last sync, in USD. A change
     * aligns the local month total to this value; the field stays at the value
     * the reader entered, and the plugin adds later draws to it.
     */
    routerplusUsedUsd?: number;
}
/**
 * @param ctx - host context.
 * @param options - resolved poll/retention settings.
 */
export declare class UsageService {
    private readonly ctx;
    private options;
    private readonly persistDir;
    private readonly ledgerPath;
    private readonly snapshotsPath;
    private readonly probesPath;
    private ledger;
    private readonly snapshots;
    /** Discovery cache for routes with no hand-written adapter. */
    private probes;
    /** Per-live-session route attribution (WeakMap: disposed sessions age out). */
    private readonly sessionRoutes;
    /** The most recent route seen this boot; the sidebar strip and the header highlight follow it. */
    private current;
    private sessionListenerDisposer;
    private pollTimer;
    private flushTimer;
    private pollInFlight;
    /** The running poll cycle; manual refresh joins it instead of no-oping. */
    private pollPromise;
    /** Serialized ledger flushes: overlapping debounce/stop flushes queue, never interleave. */
    private flushChain;
    /** True once loadPersisted finished; nothing may overwrite the files before that. */
    private loaded;
    private disposed;
    /** Last prune guard: once per local day, and whenever retention shrinks. */
    private lastPrune;
    constructor(ctx: Context, options: UsageServiceOptions);
    /** Start the listeners, load persisted state, and arm the first poll. */
    start(): void;
    /**
     * Stop timers and flush pending ledger writes. The returned promise
     * resolves after the final flush lands, so a successor instance (the Host
     * reloads the profile row on a config change) can serialize its first load
     * behind it.
     */
    stop(): Promise<void>;
    /** Re-apply options to this running instance; retention shrink prunes now. */
    applyOptions(options: UsageServiceOptions): void;
    /** Force one poll now (manual refresh route); joins an in-flight cycle. */
    refresh(): Promise<void>;
    /** Assemble the overview document the browser section renders. */
    overview(): UsageOverviewView;
    /**
     * The strip-ready current-provider view: the resolved display name plus
     * today's ledger totals for the provider's adapter family (the route
     * itself when adapter-less). `today` is absent on a day without usage —
     * a strip about nothing is noise, not information.
     */
    private currentView;
    /**
     * One retained local day aggregated per provider and model, as the day
     * route serves it. A day the ledger never held — pruned by retention, or
     * simply without usage — reads as a zeroed day rather than an error, so a
     * picker selection that aged out degrades to "no usage" instead of a broken
     * panel. The route gates the key's shape before it gets here.
     */
    day(dateKey: string): UsageDayView;
    /** One local day aggregated per provider. */
    private daySummary;
    /**
     * Today's ledger totals for one provider's adapter family — the exact
     * route when adapter-less, the merged family otherwise, so aliased routes
     * of one account (the deepseek catalog id and its runtime alias) fold
     * together.
     */
    private familyUsageToday;
    /**
     * The display name for a route key: the LLM runtime's first, then the
     * adapter's, then the id itself — the snapshot may not exist for
     * adapter-less routes, yet the sidebar strip still needs a legible title.
     */
    private routeDisplayName;
    private onSessionEvent;
    /**
     * Normalize a provider TokenUsage into the ledger bucket (one call). The
     * DeepSeek official family is priced at the fold instant (its billing
     * period is time-of-day); other families stay unpriced (cost 0).
     */
    private totalsFrom;
    private loadPersisted;
    private scheduleFlush;
    /**
     * Queue one ledger flush behind the previous one. Debounce and stop-time
     * flushes serialize here, so two `writeJsonAtomic` calls can never run
     * concurrently on the same path.
     */
    private flushLedger;
    private writeLedgerOnce;
    /**
     * Prune days past retention. Runs at most once per local day and whenever
     * `retainDays` shrinks — not only at startup, so long-lived processes and
     * live settings changes both honor retention.
     */
    private pruneIfNeeded;
    private persistSnapshots;
    private rearmPoll;
    /**
     * The adapter serving one route: the hand-written registry first, then a
     * discovered endpoint from the probe cache. Discovery results are only used
     * after a successful parse, so an arbitrary provider never gets a guessed
     * fact.
     */
    private adapterForRoute;
    /**
     * Adapter for a route, discovering one on first sight. A provider whose
     * discovery failed is retried only after a week; the manual rescan clears
     * the cache. Routes without a credential or a usable base URL are skipped.
     */
    private ensureAdapter;
    /** Rewrite the probe cache after a discovery or a rescan. */
    private persistProbes;
    /**
     * Clear every discovery result and re-scan on the next poll. Snapshots of
     * discovered routes are dropped too, so a shape that no longer matches does
     * not keep presenting stale facts.
     */
    rescan(): Promise<void>;
    /**
     * One poll cycle: enumerate routes, resolve credentials, probe.
     * A call while a cycle is already running joins that cycle instead of
     * returning immediately, so a manual refresh always waits for real probes.
     */
    pollNow(): Promise<void>;
    /**
     * Read the signed-in DeepSeek account's wallet balance.
     *
     * `deepseek-account` is a familyOnly route: the API-key balance endpoint may
     * report a different account, so probing it there would mis-attribute money
     * (issue #1772). The harness account service is the only source that sees
     * this account. A signed-out or failed read leaves the previous snapshot in
     * place rather than blanking the row.
     */
    private probeAccountBalance;
    /**
     * Every route the service probes and renders: the runtime's live providers
     * plus the configurable directory's catalog entries, then alias-folded so a
     * dormant catalog entry cannot shadow the live route of the same adapter
     * family (see foldAliasRoutes).
     */
    private listProviderRoutes;
    private probeRoute;
    /**
     * Resolve the credential backing one route: pi-ai credential records
     * first, then the profile's apiKeyEnv reference, then the DeepSeek
     * official adapter's env reference. OAuth grants hand their stored access
     * token to the oauth-aware adapters (Codex plan quota); a stale token
     * fails its probe with a 401 and refreshes the next time the harness
     * itself runs that provider.
     */
    private resolveCredential;
    /** The llm-pi-ai profile object for one provider route, when configured. */
    private piAiProfile;
    /** The DeepSeek official adapter's credential reference name. */
    private deepseekApiKeyEnv;
    /** The DeepSeek official adapter's configured baseURL. */
    private deepseekBaseUrl;
    /** The effective base URL for a provider route (pi-ai or deepseek). */
    private routeBaseUrl;
}
