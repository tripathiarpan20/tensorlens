# Tensor Lens handoff

Last updated: 2026-09-04

## Start here

The local project is at:

```text
/Users/arpantripathi/Documents/Codex/2026-09-04/https-www-bittensor-com-docs-concepts/outputs/tensor-lens-emissions-dev
```

Run it with Node.js 22.13 or newer:

```bash
cd /Users/arpantripathi/Documents/Codex/2026-09-04/https-www-bittensor-com-docs-concepts/outputs/tensor-lens-emissions-dev
npm install
npm run dev
```

The normal local URL is `http://localhost:3000`. If that port is occupied,
Vinext chooses another port and prints it in the terminal.

Before changing code, read `AGENTS.md`. This project contains
`.openai/hosting.json`, so agents with access to the OpenAI Sites skills must
also follow the `sites-building` instructions. The requested deliverable is
local-only; do not publish or deploy unless the user explicitly asks.

## Product objective

Tensor Lens is an interactive Bittensor subnet emissions dashboard inspired by
the visualisations in the Bittensor emissions documentation.

The first 3D surface uses:

- x-axis: selected subnet miner burn percentage;
- y-axis: selected subnet TAO emission percentage;
- z-axis: miner emission value minus TAO emission value, in USD per day.

The second 3D surface uses the same x/y axes and:

- z-axis: `alpha_in` after the root-proportion cap, in alpha per day.

Under Bittensor Release 505, miner burn and TAO emission are independent
scenario inputs (pre-v505 linked them via `1 - MinerBurned`). On each 3D
surface, the solid white line shows the v505 EMA-fixed TAO share across
`0%–100%` miner burn, while the dashed curve shows the pre-v505 burn-cut path
for comparison. The miner-burn slider updates miner alpha liquidation only; the TAO-emission
slider is grayed out (locked to the live EMA-driven share) by default and
becomes editable only when the user enables the `Model hypothetical TAO emission
jump` checkbox (displaying the implied EMA price via `solveEmaForTaoShare`).

The page also provides subnet selection, live/fallback provenance, cap
diagnostics, and a fixed lower-left TaoStats API-key control.

## Core modelling decisions

For subnet `i`, the Release 505 model keeps this exact calculation order:

```text
demand_share_i = price_ema_i / sum(price_ema)

gate_i = 1 / (1 + (theta / demand_share_i)^h)
gated_weight_i = demand_share_i * gate_i
final_share_i = gated_weight_i / sum(gated_weight)
```

After the gate normalization, emission is redistributed over records whose
`subnet_emission_enabled` value is true. Pre-v505 scaled `demand_share_i` by
`(1 - miner_burned_i)` before gating; Release 505 removed that penalty (kept in
`calculateLegacyPre505TaoShare` solely for the dashed comparison curve).

Implementation: `app/emission-model.ts`.

### Gate

- Hill exponent `h`: 3.
- Live midpoint `theta`: the 48th-highest positive EMA demand share in the
  freshly loaded network (`EmissionBarRank = 48` on Finney mainnet since block
  `9,571,333` on 2026-11-23; compiled runtime default is 32; pre-v505 used
  burn-adjusted demand shares).
- The midpoint is fixed while a user moves scenario sliders, matching the
  intended between-update behaviour.
- A new live refresh may derive a new midpoint.

Implementation constants: `LIVE_GATE_RANK` (48) and `LIVE_GATE_EXPONENT` (3) in
`app/taostats-snapshot.ts`.

### Emission and value assumptions

- Block TAO emission: `0.5 TAO`.
- Modelled blocks per day: `7,200` (12-second blocks).
- Miner share of participant alpha emission: per-subnet `miner_share` from the
  subnet's `[burn, recycle, owner, validator, miner]` emission weight vector
  (Release 505 lifted the pre-v505 `33%` miner floor and `33%` combined
  burn+recycle cap), defaulting to the historical `41%` when unset or in
  bundled fallback data.
- Subnet alpha emission rate is halving-aware through
  `alphaEmissionRate(totalAlpha)`.

Current value equations:

```text
tao_per_block = final_share * 0.5

miner_usd_per_day =
  miner_share * (1 - burn) * alpha_emission_rate
  * spot_price_TAO_per_alpha * TAO_USD * 7,200

tao_usd_per_day = tao_per_block * TAO_USD * 7,200

gross_gap_usd_per_day = tao_usd_per_day - miner_usd_per_day
```

Current alpha cap equations:

```text
alpha_before_cap = tao_per_block / spot_price
alpha_cap = root_proportion * alpha_emission_rate
alpha_after_cap_per_block = min(alpha_before_cap, alpha_cap)
alpha_after_cap_per_day = alpha_after_cap_per_block * 7,200
```

The user also supplied this future/related EMA ramp formula, which should be
preserved when the model is extended to calculate EMA evolution rather than
consume TaoStats' already-computed moving price:

```text
ema_alpha = base_alpha * blocks_since_start
            / (blocks_since_start + halving_blocks)
```

The current dashboard consumes `moving_price` from TaoStats and does not
independently evolve price EMA over time.

## Why SN64 previously disagreed with TaoStats

The initial bundled dataset mixed an older price-EMA capture from 2026-08-11
with live pool/eligibility/enablement values from 2026-09-04. The formula was
internally applying its stages, but to an incoherent network snapshot.

For the old pre-v505 fallback, SN64 at 0% burn moved through approximately:

```text
raw EMA share                  6.586%
burn-adjusted share           9.297%
post-gate share              12.070%
after enabled redistribution 14.862%
```

The user's TaoStats comparison was about 12.51%. A screenshot also showed SN107
receiving emission while the mixed local data marked it disabled, which was
another sign that the source rows did not describe one coherent network state.

The fix was not a one-subnet correction. The API-key action now loads and
normalizes the complete current subnet network before calculating any scenario.
The old bundled values remain only as a clearly labelled historical/offline
fallback and must not be presented as live.

## TaoStats integration

The UI sends a stateless `POST` to `/api/taostats/snapshot` with:

```json
{ "apiKey": "entered-in-the-local-page" }
```

The server route calls these documented TaoStats REST endpoints (migrated from
the retired `/api/*/v1` routes) in two stages to fit cleanly within the
5 requests/minute free-tier rate limit:

```text
# Stage 1 (4 core feeds in parallel):
/v1/subnets/metrics?limit=200&order_by=netuid&order_dir=asc
/v1/subnets/pools?limit=200&order_by=netuid&order_dir=asc
/v1/subnets/deregistrations?limit=200
/v1/price?asset=tao

# Stage 2 (optional 5th call; falls back to pool.startup_mode === false if rate-limited):
/v1/subnets/hyperparameters?limit=200
```

Base URL: `https://api.taostats.io`.

The API key is forwarded in the `authorization` header. Requests use
`cache: no-store`, have a 15-second timeout, and return a normalized
`LiveSnapshot`, never the credential.

MCP route discovery established that the available TaoStats MCP data tools did
not expose all fields required for this calculation, especially pruning/moving
price data. The app therefore uses the documented REST routes directly with the
same credential. The separate `/api/taostats/validate` MCP-initialize route
still exists but is no longer used by the page's primary Load live flow.

### Live field mapping

- `price_ema`: `deregistrations.moving_price / 2^32` (raw `I96F32` fixed-point bits);
- miner burn: `metrics.incentive_burn`, clamped to `[0, 1]`;
- miner emission share: `metrics.miner_share`, clamped to `[0, 1]` (defaults to `0.41` when null/absent);
- spot price: `pools.price`;
- root proportion: `pools.root_prop`;
- total alpha: `pools.total_alpha / 1e9`;
- total TAO: `pools.tao_in_pool / 1e9`;
- emission flag: `pools.subnet_emission_enabled`;
- subnet name: `identities.subnet_name` (ignoring `"Unknown"`, fallback `Subnet <netuid>`);
- TAO/USD: first row from `/v1/price?asset=tao`.

Live eligibility currently requires all of the following:

- `netuid > 0`;
- a non-null registration block;
- `hyperparameters.subnet_is_active === true`;
- `hyperparameters.registration_allowed === true`;
- matching pool and deregistration rows;
- positive spot price and a non-negative moving price.

The snapshot reports `blockMin` and `blockMax` across the metrics, pool,
deregistration, and hyperparameter feeds. The latest endpoints are requested
together but are not an atomic archive read, so they can span several blocks.
The UI deliberately shows the block range rather than claiming a single exact
block.

### Last observed live reconciliation

During implementation, the supplied API key was confirmed valid. Do not copy
the key into this file, source, fixtures, environment files, logs, commits, or
future chat summaries.

The live end-to-end check on 2026-09-04 produced:

- 125 eligible subnet records;
- source blocks `8,992,689–8,992,696`;
- derived `theta = 0.8749212476%`;
- SN64 burn `0%`;
- SN64 modelled TAO share `12.499056869%`;
- TAO/USD approximately `$228.7057`.

These numbers are evidence from that refresh, not permanent fixtures. A future
refresh is expected to change them.

## Credential and security decisions

- Never store or reproduce the user's TaoStats API key.
- The key exists only in React component memory while the page is open.
- Do not add `localStorage`, `sessionStorage`, cookies, database persistence, or
  environment-file persistence for the key.
- Do not place the key in URLs or client-visible source.
- Do not log request bodies or authorization headers.
- API routes must not echo upstream authorization failures or credentials.
- The page may distinguish a rejected/unavailable load in user-safe language.
- `.env*` files are ignored.

## UI decisions already implemented

- One responsive single-page dashboard in `app/page.tsx` and
  `app/globals.css`.
- Two custom canvas-based 3D surfaces; no third-party charting dependency.
- Mouse/touch rotation and zoom plus keyboard support must remain intact.
- The coloured plane shows the mathematical x/y surface; the solid white line
  shows the `v505` EMA-fixed TAO share across `0%–100%` burn, the dashed line
  shows the `pre-v505` burn-cut reference curve, and a ring marks the active
  scenario.
- Decoupled sliders: miner burn reduces miner alpha liquidation only; the TAO
  emission slider is disabled/grayed out by default (tracking EMA + θ) and
  unlocked via the opt-in `Model hypothetical TAO emission jump` checkbox (with
  implied EMA computed by `solveEmaForTaoShare`).
- Both enabled and emission-disabled/startup subnets are selectable (with
  filter pills).
- Selecting another subnet resets the scenario to that subnet's reference burn
  and clears any hypothetical TAO emission override.
- Lower-left fixed API-key dock with password masking, show/hide, live status,
  Load live, and Refresh live.
- Before loading a key, the page prominently says `HISTORICAL FALLBACK`.
- After loading, the page says `LIVE INPUTS` and shows the feed block range.
- The loaded gate midpoint remains fixed until Refresh live.
- API errors leave the current in-memory snapshot/fallback available.
- Site metadata and a generated `public/og.png` social preview are present.

## Project architecture

- `app/page.tsx`: UI state, 3D canvas renderer, sliders, scenario readouts, and
  live snapshot loading.
- `app/globals.css`: responsive styling and live/fallback states.
- `app/emission-model.ts`: v505 EMA share calculation, legacy pre-v505
  comparison curve, implied-EMA solver, emission-weight bounds, alpha halving
  rate, rank gate derivation, maturity projection, and conviction takeover math.
- `app/emission-data.ts`: bundled historical fallback and modelling constants.
- `app/taostats-snapshot.ts`: TaoStats response normalization and live gate
  derivation.
- `app/api/taostats/snapshot/route.ts`: stateless live-data proxy.
- `app/api/taostats/validate/route.ts`: older standalone MCP credential check;
  currently unused by the main UI.
- `tests/emission-model.test.mjs`: cross-subnet normalization, gate-rank, and
  live normalization tests.
- `tests/rendered-html.test.mjs`: production worker render and shipped-asset
  checks.
- `AGENTS.md`: non-negotiable repository guidance.
- `.openai/hosting.json`, `vite.config.ts`, and `worker/index.ts`: Vinext/OpenAI
  Sites/Cloudflare-compatible build structure. Preserve this structure.

There is no D1 or R2 use in the product. Starter database/example files remain
in the scaffold but are not part of the current dashboard state.

## Verification status

The most recent completed validation before this handoff was:

```text
npm run lint  -> passed
npm test      -> passed
5 tests       -> passed, 0 failed
production build completed successfully
```

`npm test` runs the production build and all `tests/*.test.mjs` tests. Run both
`npm run lint` and `npm test` after future implementation changes.

A secret scan found no copy of the supplied API key in the project. Keep that
true.

## Git state

The parent workspace ignores `/outputs/`, which originally made this project
invisible when Git walked up to the parent repository. A repository was
therefore initialized directly inside this project on branch `main`.

There are currently no commits. Existing files were marked with
`git add --intent-to-add .`, so `git diff` shows the full delivered project
without actually staging its contents. Generated directories such as
`node_modules`, `.next`, `.vinext`, `.wrangler`, and `dist` remain ignored.

Useful review commands:

```bash
git status
git diff --stat
git diff
```

When ready to create the baseline:

```bash
git add .
git commit -m "Initial Tensor Lens dashboard"
```

After `git add .`, use `git diff --cached` to review what will be committed.

## Known limitations and next decisions

1. **Latest is not atomic.** The four TaoStats `latest` routes can span a small
   block range. For a truly exact single-block snapshot, investigate TaoStats
   archive routes or Bittensor light-client/RPC storage and read every required
   field at the same block hash.
2. **Fallback is historical and internally mixed.** It is intentionally and
   visibly labelled offline-only. A future improvement could replace it with a
   newly captured coherent fixture, or disable numerical comparison until live
   data is loaded.
3. **Rank-32 gate derivation should remain auditable.** The derived midpoint
   reconciled SN64 to TaoStats, but if runtime storage exposes the exact active
   midpoint, prefer that authoritative field and add a comparison test.
4. **The old validate route is redundant.** It can be removed if no external
   consumer needs it. The live snapshot route already proves whether a key can
   access all required feeds.
5. **Client error wording is intentionally broad.** The UI currently combines
   invalid key, incomplete data, and TaoStats network failure. Improve this only
   with safe categories that do not expose credentials or raw upstream bodies.
6. **EMA evolution is not simulated.** The app consumes live `moving_price`;
   it does not yet expose `base_alpha`, `blocks_since_start`, or
   `halving_blocks` as time-evolution controls.
7. **Financial interpretation.** This is an exploratory model, not financial
   advice. Preserve that footer qualification.

## Recommended first action in the next conversation

Ask the next agent to read `HANDOFF.md` and `AGENTS.md`, inspect `git diff`, and
state whether the next task is:

- improving snapshot atomicity;
- replacing/disabling the historical fallback;
- validating the formulas against current runtime storage;
- refining the UI/3D interaction; or
- preparing the initial Git commit.

Do not re-enter the prior TaoStats API key into chat. Use the local lower-left
input when a live refresh is needed.
