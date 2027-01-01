/**
 * RouterPlus Pass: local accumulation of the Pass draws for the current
 * billing cycle.
 * @module @legifyx/dsh-usage/core/routerplus
 */
/** The Pass tiers a reader can select, with their monthly allowance in USD. */
export declare const ROUTERPLUS_TIERS: readonly ["pass", "plus", "max"];
export type RouterPlusTier = (typeof ROUTERPLUS_TIERS)[number];
/** Monthly allowance in USD for each tier (pricing page, 2026-12). */
export declare const ROUTERPLUS_ALLOWANCE_USD: Record<RouterPlusTier, number>;
/** One billable attempt as reported by `/v1/usage`. */
export interface RouterPlusAttempt {
    /** `request_id|at|deployment|inference_cost_usd`: failover attempts share a request_id but are separate rows. */
    key: string;
    /** ISO 8601 attempt time. */
    at: string;
    /** The list-price draw in USD (`inference_cost_usd`). */
    usd: number;
}
/**
 * On-disk Pass ledger: one running total for the current billing cycle.
 *
 * Version 1 stored draws in UTC month buckets and added a month-scoped
 * baseline. The Pass cycle is not the UTC calendar month, so version 2 keeps a
 * single total and never resets it on a clock.
 */
export interface RouterPlusDrawLedger {
    version: 2;
    /**
     * Total USD taken from the allowance this cycle: the recorded draws plus the
     * alignment the reader last entered. Only a reader sync changes it down.
     */
    usedUsd: number;
    /** The console total at the last explicit sync, when the reader entered one. */
    syncedUsd?: number;
    /** ISO 8601 instant of the last explicit sync. */
    syncedAt?: string;
    /** Attempt keys already counted, with their dispatch instant. */
    seen: Record<string, string>;
}
/** Whether a usage row is a Pass draw that took money from the allowance. */
export declare function isRouterPlusPassDraw(row: unknown): boolean;
/**
 * Read the Pass draws out of one `/v1/usage` response body.
 * @param body - the parsed JSON body.
 * @returns the detected Pass draws, or undefined when the body is not a usage document.
 */
export declare function parseRouterPlusDraws(body: unknown): RouterPlusAttempt[] | undefined;
/**
 * Add new draws to the running total in place. A key already counted is
 * skipped, so later polls do not count the same attempt again.
 * @param ledger - the ledger to update.
 * @param draws - the draws found in the latest usage response.
 * @returns the number of newly added attempts.
 */
export declare function mergeRouterPlusDraws(ledger: RouterPlusDrawLedger, draws: readonly RouterPlusAttempt[]): number;
/**
 * Set the running total to the RouterPlus console value the reader entered.
 * This is the only action that can lower the total, so it also starts a new
 * cycle when the console shows one.
 * @param ledger - the ledger to update.
 * @param consoleUsd - the console's Pass usage for the current cycle.
 * @param nowMs - the current instant, recorded as the sync time.
 */
export declare function syncRouterPlusTotal(ledger: RouterPlusDrawLedger, consoleUsd: number, nowMs: number): void;
/** An empty ledger. */
export declare function createRouterPlusLedger(): RouterPlusDrawLedger;
/**
 * Read a persisted ledger defensively. Version 1 month buckets migrate to one
 * total: all stored draws plus the old month-scoped baseline. Records that do
 * not match the shape are dropped; a corrupt file degrades to an empty ledger.
 */
export declare function deserializeRouterPlusLedger(raw: unknown): RouterPlusDrawLedger;
/** Format a USD amount for the plan label (`$12.34`; more digits below one cent). */
export declare function routerPlusUsd(amount: number): string;
/** A short tier label (`Pass`, `Plus`, `Max`). */
export declare function routerPlusTierLabel(tier: RouterPlusTier): string;
/**
 * Build the plan fact for a chosen tier and the running total.
 * The window carries the dollar amount as `detail` so the UI shows
 * `$20.73 of $125.00` instead of a tiny percentage; `percent` still drives
 * the bar. The renewal date is unknown, so `resetsAt` is omitted.
 */
export declare function routerPlusPlan(tier: RouterPlusTier, ledger: RouterPlusDrawLedger): {
    planName: string;
    windows: Array<{
        key: 'month';
        percent: number;
        detail: string;
    }>;
};
