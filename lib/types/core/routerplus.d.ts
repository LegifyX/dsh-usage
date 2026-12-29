/**
 * RouterPlus Pass: local accumulation of the Pass draw per UTC month.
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
    /** ISO 8601 attempt time; buckets the draw by UTC month. */
    at: string;
    /** The list-price draw in USD (`inference_cost_usd`). */
    usd: number;
}
/** One stored draw: an attempt key and its USD amount. */
export interface RouterPlusDraw {
    at: string;
    usd: number;
}
/** On-disk draw ledger: UTC month `YYYY-MM` → attempts by key. */
export interface RouterPlusDrawLedger {
    version: 1;
    months: Record<string, Record<string, RouterPlusDraw>>;
}
/** Whether the attempt is a Pass draw that reduced the monthly allowance. */
export declare function isRouterPlusPassDraw(row: unknown): boolean;
/** The UTC month key `YYYY-MM` of an ISO instant, or undefined for a bad instant. */
export declare function routerPlusMonth(at: string): string | undefined;
/**
 * Read the Pass draws out of one `/v1/usage` response body.
 * @param body - the parsed JSON body.
 * @returns the detected Pass draws, or undefined when the body is not a usage document.
 */
export declare function parseRouterPlusDraws(body: unknown): RouterPlusAttempt[] | undefined;
/**
 * Merge draws into a ledger in place.
 * @param ledger - the ledger to update.
 * @param draws - the draws found in the latest usage response.
 * @param nowMs - the current instant, for month retention.
 * @returns the number of newly added attempts.
 */
export declare function mergeRouterPlusDraws(ledger: RouterPlusDrawLedger, draws: readonly RouterPlusAttempt[], nowMs: number): number;
/** Sum the draws stored for one UTC month. */
export declare function routerPlusMonthDraw(ledger: RouterPlusDrawLedger, month: string): number;
/** An empty ledger. */
export declare function createRouterPlusLedger(): RouterPlusDrawLedger;
/** Read a persisted ledger defensively. */
export declare function deserializeRouterPlusLedger(raw: unknown): RouterPlusDrawLedger;
/** Format a USD amount for the plan label (`$12.34`; more digits below one cent). */
export declare function routerPlusUsd(amount: number): string;
/** A short tier label (`Pass`, `Plus`, `Max`). */
export declare function routerPlusTierLabel(tier: RouterPlusTier): string;
/**
 * Build the monthly plan fact for a chosen tier and an accumulated draw.
 * The renewal date is unknown, so `resetsAt` is omitted.
 */
export declare function routerPlusPlan(tier: RouterPlusTier, draws: RouterPlusDrawLedger, nowMs: number): {
    planName: string;
    windows: Array<{
        key: 'month';
        percent: number;
    }>;
};
