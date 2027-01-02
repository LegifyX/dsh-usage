# Changelog

Changes in this standalone package relative to upstream
`@linxin666/dsh-usage` (from `zhu1090093659/dsh-web`).

## 0.8.6

- Add a Relace Scrip plan. The plugin reads `GET /v1/usage` on
  models.relace.ai and shows the organization's prepaid balance
  (`credits.remaining_usd`, including scrips) as `$124.89 left of $125.00`,
  with a used bar against the published $125 scrip allowance.
- The API reports no scrip allowance or expiry date. The window uses the
  published $125 allowance and does not show an expiry. The balance updates
  after billing settles, so it can lag behind new usage for a short time.

## 0.8.5

- Fix the RouterPlus Pass total that reset to $0.00 at UTC midnight on the
  first of the month. The Pass cycle follows the purchase date, not the UTC
  calendar month. The plugin now keeps one running total and never resets it
  on a clock; the reader starts a new cycle by entering the console value.
- Migrate `routerplus-pass.json` version 1 to version 2. The migration adds
  all stored month draws and the old baseline to the running total.
- The console sync now sets the total to the entered value. A poll runs first
  so the rows that value already covers are not counted again.
- The ledger keeps only the 1,000 newest attempt keys for de-duplication.

## 0.8.4

- Show the RouterPlus Pass amount in dollars instead of a percentage:
  `$0.15 of $125.00` in the sidebar and the plan card. The bar still uses the
  percentage internally.
- Add the `routerplusUsedUsd` ("Console total ($)") field on the Plans tab.
  The API returns only the 20 newest attempts, so usage from before the ledger
  started is missing. Enter the console's current Pass usage to align the
  month total. The plugin stores the difference as a baseline for the current
  UTC month and adds new draws to it.
- The plan name is now only the tier label (`Pass`, `Plus`, `Max`); the
  window row carries the amount.

## 0.8.3

- Add a RouterPlus Pass plan. The plugin reads `GET /v1/usage`, accumulates
  the `pass:` draws by UTC month in `routerplus-pass.json`, and shows a
  monthly window against the selected tier allowance. The RouterPlus API
  reports no tier, allowance, or renewal date, so the reader selects the tier
  in the Plans tab (`routerplusPlan`: `pass` $125, `plus` $260, `max` $1500).
- The first poll seeds the ledger from the last 20 attempts. A gap of more
  than 20 attempts between polls can undercount. The window uses the UTC
  calendar month, not the billing renewal date.
- Drop a previous fact whose adapter half no longer exists. This removes the
  stale `$0.00 / unlimited` spend row that RouterPlus discovery reported before
  the Pass adapter existed.

## 0.8.2

- The deeprelay name and window now share one line with the in/out legend.
  The name is left-aligned. The legend is right-aligned and stays on one line.
  On a narrow sidebar the name truncates first; the legend stays whole.
- Remove the 20 px right padding from the plan legend lines. The collapse
  chevron only covers the top line of the card, not the plan blocks. The
  OpenKodo legend now sits flush with the right edge of the box.
- Compact the deeprelay legend: `in used/limit percent` and `out used/limit
  percent`, with the two parts separated by ` · `.

## 0.8.1

- The deeprelay sidebar block is now one compact block, like OpenKodo: the
  usage legend (`in used/limit · percent`, `out used/limit · percent`) sits
  above one bar. The left half fills blue for input. The right half fills
  orange for output. Each half uses its own percentage of its own cap.
- Plan legends reserve room for the collapse chevron and wrap on narrow
  sidebars.

## 0.8.0

- Percentage plans in the sidebar are now one compact block each: a legend
  (5h, 7d, 30d) and one bar split into equal segments, one segment per window.
  Each segment fills to that window's own used percentage.
- Plan windows are ordered shortest first: 5-hour, rolling 7-day, monthly.
  OpenKodo now returns its windows in that order, so the Plans tab matches the
  sidebar. Other providers keep their provider order on the Plans tab; the
  sidebar sorts every percentage plan the same way.

## 0.7.2

- The sidebar now shows every percentage window of a visible plan, one block
  per window with its own used-percent bar: monthly, 5-hour and rolling 7-day
  for OpenKodo. `footMeterWindow` now only chooses the deeprelay quota meter.

## 0.7.1

- The sidebar card now shows percentage plan windows (OpenKodo, Kimi, GLM,
  MiniMax, OpenCode Go, Codex) beside the deeprelay quota meters. It uses the
  existing `footMeterWindow` choice: week or month. Plans stay hidden and
  ordered by `hiddenPlans` / `planOrder`. The Plans tab still shows every window.

## 0.7.0

- OpenKodo plan support: the documented quota-plugin endpoint
  (`GET https://api.openkodo.ai/api/plugin/usage`, Bearer key) now feeds a
  Plans card. It shows the plan name and the monthly, 5-hour and rolling 7-day
  used percentages with their reset dates. A window whose percentage the API
  omits is left out instead of showing 0%. Matched by API origin, like every
  adapter.

## 0.6.0

- Bundle metadata for Plugin Manager installs: top-level `engines.dsh` (the
  field DSH actually reads), `icon`, `./icon` export, `CHANGELOG.md` in the
  published files.
- DeepSeek spend pricing is origin-aware: a renamed route pointing at
  `api.deepseek.com` is priced, and a route with an unrelated base URL is not,
  even if its id says `deepseek`.
- The overview publishes `deepseekFamily` per provider so the peak badge
  follows the same rule.

## 0.5.0

### Standalone packaging

- Renamed to `@legifyx/dsh-usage` with its own profile row (`dsh-usage`),
  instead of re-pointing the `dsh-web` bundle's `web-ui-usage` row. The bundled
  row must be disabled when both are installed.
- Emitted type declarations regenerated from source; stale declarations for
  removed modules dropped.
- Install notes moved into the README, including the one-time host restart a
  package rename requires (client module ids resolve at boot).

### Removed

- **Token Bank tab** and its day picker.
- **Voucher renderer** (`voucher.ts`) and its 300 KB inline JPEG artwork.
- **Observed-spend watch** on the host (`SpendWatch`, `accrueDeepSeekSpend`)
  and the `observedSpend` field it published, which only fed the voucher.
- Related locales, CSS, types and test fixtures.

The client bundle shrank from ~538 KB to ~223 KB, and the page is now
Usage / Plans / Sidebar.

### Added

- **deeprelay plan meters**: plan name and price, monthly and rolling 7-day
  weighted input/output meters, and the reset date, read from
  `/v1/billing/subscription` with the route's own credential.
- **Per-provider spend currency**: Native / CNY / USD / Both per provider,
  with a separate USD price book (`costUsd`) instead of dividing CNY.
- **Usage-endpoint discovery** for providers without a hand-written adapter:
  one probe against the route's own origin (`/usage`, `/key`, `/credits`),
  strict JSON validation, redirects refused, cached in `provider-probes.json`,
  with a **Re-scan limits** button.
- **Provider limits card** for money-over-window caps (AMD Cloud daily ceiling,
  numes key limit).
- **Per-provider cards**: visibility switches and up/down ordering for
  balances and plans, shared by the page and the sidebar.
- **Sidebar tab** with a live card preview and every sidebar-card switch, and
  one row per balance / per plan in the sidebar card.
- **24-hour clock** for the sidebar and peak labels, following the DSH locale.

### Fixed

- Adapters resolve by the route's **API origin**, not its id, so a renamed
  provider route (`deeprelay-dshflash`) gets its balance, plan or quota. The id
  is only a fallback for routes without a base URL; a route with an unmatched
  base URL is treated as a different provider. Family use-aggregation stays
  id-based so two live accounts on one origin do not merge.

### Changed

- A plan is one concept: billing windows (`plan`) and token quotas (`quota`)
  render together on the Plans tab; the deeprelay meter card moved there.
- Balance, plan, quota and spend probes are per provider, with per-fact error
  slots so one failing fact does not mask another.
- Settings are grouped by tab: Currency on Usage, cards and poll interval on
  Sidebar.
- LAN requests with same-origin markers are trusted for the host routes.

## 0.4.15

Initial fork base: upstream `@linxin666/dsh-usage` 0.4.15.
