# AGENTS.md

## Project purpose

Tensor Lens is a single-page Bittensor emissions modelling dashboard. Preserve
the relationship between EMA-driven TAO share, miner burn (miner liquidation),
the Hill emission gate, daily USD value, and the root-proportion alpha injection
cap under Bittensor Release 505.

## Local workflow

1. Use Node.js 22.13 or newer.
2. Install dependencies with `npm install`.
3. Run the development site with `npm run dev`.
4. Run `npm test` before handing off a change.

## Architecture

- Keep the main product surface in `app/page.tsx` and its styles in
  `app/globals.css`.
- Keep bundled fallback constants and subnet records in `app/emission-data.ts`.
- Keep network-wide share calculations in `app/emission-model.ts` and live
  TaoStats response normalization in `app/taostats-snapshot.ts`.
- `app/api/taostats/snapshot/route.ts` is intentionally stateless and may only
  relay a supplied credential to documented routes on `https://api.taostats.io`.
- Preserve the `sites()` Vite plugin and Cloudflare Worker-compatible ESM
  output.

## Security constraints

- Never commit a TaoStats API key or place one in client-visible source,
  environment examples, fixtures, logs, URLs, or generated output.
- API keys entered in the page must remain in React memory only.
- The validation route must not echo, cache, persist, or log credentials.
- Do not add browser storage for credentials.
- Never return the credential or raw authorization failures to the browser.

## Model invariants

- Under Bittensor Release 505–603, `MinerBurned` (UID 0 / owner-hotkey burn) no
  longer scales inter-subnet TAO emission shares (pre-v505 it scaled demand by
  `1 - MinerBurned`). Keep Miner burn and TAO emission decoupled: miner burn
  reduces miner alpha liquidation only, while the TAO emission slider stays
  grayed out / locked to the EMA-driven share by default and unlocks only when
  the user checks `Model hypothetical TAO emission jump`.
- Maintain the documented Release 505–604 normalization order: Stage 1 effective
  EMA price (`(1 - λ * min(pending/pool, 1)) * (pool / (pool + K))` when `K > 0`,
  with `0` at `pool = 0`), Hill price gate (`PriceGateEnabled = true`, midpoint
  `EmissionBarRank = 48`), credited-flow rank sigmoid (`FlowGateEnabled`,
  live `FlowGateTemperature`, ranked by `credited_tao ÷ √pool_tao` under v600+),
  then enabled-subnet redistribution (no `(1 - MinerBurned)` step). Under v603+,
  short covers restore `R` immediately so reported `U` uses `withheld` only
  (excluding `FlowUnmatured.covers`). Default the UI to automatically track live
  Finney chain state from `/api/finney/flow` (`FlowGateEnabled`,
  `FlowGateTemperature`, `FlowPriceMaturityLambda`, `FlowPriceLiquidityK`): when
  `FlowGateEnabled = false`, default to `Live (Price Gate)` with a
  `Preview V600 Flow Gate` switch; when governance flips `FlowGateEnabled = true`,
  automatically promote `Live (V600 Gated Flow)` to the primary calculation with
  a `Compare: Price Gate` switch.
- Release 505 lifted the pre-v505 33% minimum miner emission floor and 33%
  combined burn+recycle cap; owner (`<= 33%`, `>= 18%` leased), validator
  (`<= 50%` and strictly `> root_baseline_share`), gamma (`<= 10%` per target),
  and sum-to-1 rules remain enforced.
- Build a live scenario from the same request's subnet metrics, pool,
  deregistration/moving-price, TAO-price, and optional hyperparameter feeds
  on `https://api.taostats.io/v1/*` (staying within the 5 req/min free-tier
  budget). Never mix historical EMA values with live flags.
- Hold the fetched rank-48 gate midpoint fixed while a user moves a scenario
  slider (`EmissionBarRank = 48` on Finney mainnet); a refresh may derive a new
  midpoint from the refreshed network.
- Use each subnet's live `miner_share` emission weight when available, falling
  back to the historical `0.41` default when absent.
- Compute capped alpha injection as
  `min(tao_in / spot_price, root_proportion * alpha_emission_rate)`.
- Use 7,200 blocks per day for 12-second block modelling unless the network
  assumptions are deliberately revised and clearly labelled.

## UI expectations

- Retain keyboard and touch support for the 3D canvases.
- Keep the TaoStats API-key control anchored in the lower-left corner.
- Maintain accessible labels and live validation status text.
- Do not introduce third-party charting packages unless the canvas renderer can
  no longer satisfy a concrete requirement.
