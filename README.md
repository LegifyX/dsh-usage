# dsh-usage · Usage Statistics for DeepSeek Harness

English | [中文](README.zh.md)

> **Standalone usage plugin for DeepSeek Harness (DSH).** Published as
> `@legifyx/dsh-usage`, a fork of `@linxin666/dsh-usage` (Apache-2.0) with the
> Token Bank removed and per-provider currencies, provider ordering and usage
> discovery added. It can be installed next to the `dsh-web` bundle once that
> bundle's own usage row is disabled. See [CHANGELOG.md](CHANGELOG.md) for the
> changes since upstream.

<p align="center">
  <img src="https://img.shields.io/badge/DSH-%3E%3D0.2.2--rc.1-4c6ef5?style=flat-square&amp;labelColor=454a54" alt="DSH">
  &nbsp;
  <img src="https://img.shields.io/badge/license-Apache--2.0-blue?style=flat-square" alt="License">
</p>

## Install

The package is a bundle: `dsh.bundle.patch` names `cordis.patch.yml`, which
inserts the `dsh-usage` row itself, and `dsh.client` declares the Web
Extensions page. Install it from the Plugin Manager in the Web UI, or from a
shell:

```bash
dsh plugin --profile web add github:LegifyX/dsh-usage#<commit>
```

then enable the `dsh-usage` bundle in Settings → Plugins. Pinning the commit
keeps an update an explicit step.

If the `dsh-web` bundle is installed it also carries a usage row
(`web-ui-usage`); disable that row so the page mounts once:

```yaml
- id: web-ui-usage
  disabled: true
```

If an earlier manual install left a `- insert: dsh-usage` row (or a link
dependency) in the profile, remove it: the bundle patch now inserts that row
itself, and a second row with the same id would mount the plugin twice.

Restart the host once after installing so the patch row and the client module
manifest load. Later `lib/client.js` changes need only a page refresh;
`lib/index.js` changes still need a restart.

Keep the `dsh-web` suite and its `@linxin666/*` client packages on versions whose
`@deepseek-ai/dsh` peer range includes your runtime. The loader disables a row
whose package requirements are unmet, which can hide the Web Extensions parent
page this plugin's settings page seats into.

No other configuration is needed: balances and plans come from the profile's
`llm-pi-ai` routes and the credentials they name, matched by API origin.

## What it does

The plugin runs a host-side service and a page under **Settings → Web Extensions
→ Usage Statistics** (or a first-level Usage Statistics section when the Web
Extensions parent is absent), with three tabs.

**Usage**
- Today's disjoint token totals (input / output / cache read / cache write),
  the current peak/off-peak pricing period, and the estimated spend.
- A day picker for any retained day that recorded usage.
- One row per configured provider balance, every currency the account reports,
  with per-provider visibility and order.
- Provider spend caps where a provider enforces one (e.g. AMD Cloud's daily USD
  ceiling, a relay key's USD limit).
- The last 30 days as a horizontal per-provider, per-model bar chart.
- A Currency card: the display currency for totals, its rate, and a per-provider
  choice of Native / CNY / USD / Both.

**Plans**
- One card per provider that reports a subscription: plan windows (Kimi For
  Coding, OpenCode Go, Codex/ChatGPT) or token-quota meters (deeprelay), each
  with its own visibility and order.

**Sidebar**
- A live preview of the sidebar card, the poll interval, and every card switch
  (headline, tokens/calls, balances, plan meters, peak clock, updated time,
  compact spacing), plus the per-provider card visibility and order.

**Sidebar glance card**
- Today's spend as the headline (today's tokens when nothing priced is
  recorded), the tokens/calls line, one row per visible balance, one meter block
  per visible plan, the peak clock, and the last update time. A deeprelay block
  follows `footMeterWindow` and puts its name and window at the left of one
  line, with the usage right-aligned on the same line: `in used/limit percent`
  with a blue label and `out used/limit percent` with an orange label. One bar
  sits below the line and splits into two equal halves: the left half fills
  blue for input, the right half fills orange for output. A percentage plan (OpenKodo, RouterPlus Pass, Relace Scrip, Kimi, GLM, MiniMax, OpenCode Go, Codex) shows
  one compact block: the plan name at the left of one line, with a legend of
  each window's used percentage (5h, 7d, 30d) right-aligned on the same line,
  and one bar split into equal segments below it, each filled to its own
  window's percentage. Windows are ordered shortest first: 5-hour, rolling 7-day,
  monthly. The whole card
  opens the Usage page; the chevron collapses it to a one-line strip.

Probing runs host-side on a poll cycle (default 60 s, plus **Refresh** and
**Re-scan limits**). API keys resolve through the harness credential seam
(`llm-pi-ai` records, `apiKeyEnv` references) and never reach the browser.

### Supported plans

A provider is probed only after its adapter knows the endpoint shape, so this is
the complete list. Anything else stays unprobed.

| Plan | Endpoint | Windows |
| --- | --- | --- |
| Codex / ChatGPT subscription | OAuth grant, ChatGPT backend | 5-hour, week |
| deeprelay | `GET /v1/billing/subscription` | month (weighted input/output), rolling 7-day (weighted input/output), reset date |
| GLM Coding Plan (CN / intl) | `GET /api/monitor/usage/quota/limit` on open.bigmodel.cn or api.z.ai | 5-hour, week, month |
| Kimi For Coding | `GET /coding/v1/usages` on api.kimi.com | 5-hour, week |
| MiniMax Coding Plan (CN / intl) | `GET /v1/api/openplatform/coding_plan/remains` | 5-hour, week |
| OpenCode Go | `GET /zen/go/v1/usage` on opencode.ai | rolling, week, month |
| OpenKodo | `GET /api/plugin/usage` on api.openkodo.ai | month, 5-hour, rolling 7-day (percent used, reset date) |
| RouterPlus Pass | `GET /v1/usage` on api.routerplus.com | month (local Pass draw against the selected tier allowance) |
| Relace Scrip | `GET /v1/usage` on models.relace.ai | scrip (remaining balance from `credits.remaining_usd` against the $125 scrip allowance) |

Plans and balances are matched by the route's API origin, not its name: any
route pointing at the provider's host resolves, whatever it is called. A route
whose base URL matches no adapter is treated as a different provider, not as
the one its id happens to name.

An OpenKodo plan is matched by the route's API origin, so any route name works
when its base URL points at `api.openkodo.ai`. The plugin reads the documented
quota-plugin endpoint with the route's own key.

RouterPlus Pass is matched by the route's API origin too. The RouterPlus API
reports no tier, allowance, cycle start, or renewal date. Select the tier on
the Plans tab (`routerplusPlan`). The plugin adds the `pass:` draws in the
response to a local ledger and shows the running total against the tier
allowance (`pass` $125, `plus` $260, `max` $1500). The Pass cycle follows the
purchase date, not the UTC calendar month, so the plugin never resets the
total on a clock. The API returns only the 20 most recent attempts of the
keys. The first poll seeds the ledger from those attempts, and later polls
count draws that leave that window. A gap of more than 20 attempts between
polls can miss draws and make the total low. A draw after the allowance, or a
request paid by credit, does not count.

The plan shows the dollar amount, not a percentage: `$20.73 of $125.00`. The
sidebar and the plan card use the same text. The RouterPlus console can show
more usage than this ledger when usage happened before the plugin started or
the API's 20-row window lost rows. To align the total, open the Plans tab,
enter the console's current Pass usage in `routerplusUsedUsd` ("Console total
($)"), and save. The plugin sets its total to that value and adds later draws
to it. Enter the new console value when the Pass renews; that starts the new
cycle. The field keeps the value you entered.

Relace Scrip is matched by the route's API origin. The plugin reads
`GET /v1/usage` and shows the organization's prepaid balance
(`credits.remaining_usd`, which includes scrips) as `$124.89 left of $125.00`
in the sidebar and the plan card, with a bar for the used part of the
published $125 scrip allowance. The API reports no scrip allowance, purchase
date, or expiry, so the plugin does not show an expiry. The published scrip
lasts 30 days, covers only DeepSeek V4.1 Flash 1214, and counts usage at
DeepSeek's peak API price. The API settles the balance after billing, so it
can lag behind new usage by a short time. `credits.remaining_usd` also
includes other prepaid credit; the plugin caps the used percentage at 0-100%.
Invoiced accounts report `credits: null`, and the plugin shows no scrip
window for them.

Plan endpoints differ in shape and access, and we cannot see another account's
plan data. If you want a plan added, open an issue or a pull request with a
redacted sample response from your provider's endpoint plus the route id; a new
plan is one adapter entry, but it can only be built from an endpoint we can
observe.

## Providers

Built-in adapters, matched by the route's **API origin**. A route's id is only a fallback when it configures no base URL, so a renamed route (`deeprelay-dshflash`) still resolves as long as it points at the provider's own host:

| Kind | Providers |
| --- | --- |
| Balance | DeepSeek account (CNY + USD), Moonshot (CN/intl), OpenRouter, SiliconFlow (CN/intl), ZenMux, refuseless |
| Plan windows | Kimi For Coding, GLM Coding Plan (CN/intl), MiniMax Coding Plan (CN/intl), OpenCode Go, Codex / ChatGPT subscription (OAuth grant), RouterPlus Pass, Relace Scrip |
| Plan quota | deeprelay plans: plan name/price, monthly + rolling 7-day weighted input/output, reset date |
| Spend cap | AMD Cloud (`/v1/usage`: daily USD ceiling), numes (key limit) |

**Discovery.** A configured provider with no hand-written adapter is probed once
against its own base URL for known shapes: `/usage` (daily cost cap), `/key`
(OpenRouter-style key), `/credits` (wallet). Only JSON with expected fields is
accepted and redirects are refused, so an HTML app answering every path is
rejected. The winning shape is cached in `provider-probes.json` and reused;
failures are retried after a week, and **Re-scan limits** clears the cache.
Providers with no programmatic endpoint (e.g. NVIDIA, a local llama.cpp server,
a LAN Open WebUI) simply stay unprobed.

## Configuration

| Key | Default | Meaning |
| --- | --- | --- |
| `enabled` | `true` | Master switch; off = no listeners, probes or routes |
| `pollIntervalSec` | `60` | Probe cycle in seconds (30-3600) |
| `retainDays` | `180` | Ledger retention in local days (7-730) |
| `spendCurrency` | `CNY` | Currency for total spend figures (`CNY` / `USD`) |
| `cnyPerUsd` | `7.2` | Rate used when displaying CNY-priced spend in USD |
| `providerCurrency` | `''` | Per-provider spend currency (`provider:choice,...`) |
| `footShowSpend` | `true` | Sidebar headline row |
| `footShowUsage` | `true` | Sidebar tokens/calls row |
| `footShowBalances` | `true` | Sidebar balance rows |
| `footShowMeters` | `true` | Sidebar plan meter blocks |
| `footMeterWindow` | `week` | Sidebar window for deeprelay quota meters (`week` / `month`) |
| `footShowPeak` | `true` | Sidebar peak clock |
| `footShowUpdated` | `true` | Sidebar update time |
| `footCompact` | `false` | Tighter sidebar spacing |
| `hiddenBalances` | `''` | Provider ids hidden from the balance card |
| `hiddenPlans` | `''` | Provider ids hidden from the Plans tab |
| `balanceOrder` | `''` | Reader-chosen balance order (provider ids) |
| `planOrder` | `''` | Reader-chosen plan order (provider ids) |
| `routerplusPlan` | `pass` | RouterPlus tier for the monthly allowance window (`pass` / `plus` / `max`) |
| `routerplusUsedUsd` | `0` | RouterPlus console Pass total at the last sync, in USD; a change sets the cycle total |

## Spend estimation

Costs are stamped at fold time from the published DeepSeek peak/off-peak price
book. Two books are kept: CNY (the ledger's stored value) and USD (`costUsd`,
priced independently, not converted). Peak windows are Beijing-time weekday
09:00-12:00 and 14:00-18:00; the published Chinese public-holiday table marks
holiday weekdays off-peak. Only the official DeepSeek family is priced — matched
by the route's API origin, so a renamed route pointed at `api.deepseek.com` is
priced while one with an unrelated base URL is not. Relay traffic stays
unpriced (`0`), and unknown DeepSeek model ids take the flash-class row. A price-book change applies from the moment it ships, not
retroactively.

## Data files

Under `$DSH_HOME/dsh-usage/`:

| File | Contents |
| --- | --- |
| `usage-ledger.json` | Per day / provider / model token totals and costs |
| `provider-snapshots.json` | Last successful balance, plan, quota and spend facts |
| `provider-probes.json` | Discovery results for adapter-less providers |
| `routerplus-pass.json` | RouterPlus Pass running total for the current billing cycle |

## HTTP API

All routes are fenced to loopback, the LAN with same-origin markers, or a paired
remote session:

| Method | Path | Purpose |
| --- | --- | --- |
| GET | `/api/dsh-usage/overview` | Full overview document |
| GET | `/api/dsh-usage/day?date=YYYY-MM-DD` | One retained day |
| POST | `/api/dsh-usage/refresh` | Force a probe cycle |
| POST | `/api/dsh-usage/rescan` | Clear discovery cache and re-probe |

## Limitations

- Counting starts when the plugin is first enabled; historical sessions are not
  backfilled.
- OAuth-based routes are detected but not probed; the plugin does not spend
  third-party OAuth budgets.
- A failed probe keeps the previous fact visible and reports the error line.
- The Plans tab shows only providers that report an entitled subscription with
  at least one positive token limit; a free or expired plan shows nothing.
- Discovery can only report what a provider exposes; providers without a usage
  endpoint stay unprobed.
- Day pickers list only days the ledger recorded usage on.

## Attribution

Forked from `@linxin666/dsh-usage` (upstream: `zhu1090093659/dsh-web`,
`packages/dsh-usage`) under Apache-2.0. See [LICENSE](LICENSE).
