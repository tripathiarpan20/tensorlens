# Tensor Lens — Bittensor Emissions Lab

Tensor Lens gives subnet owners and miners a shared view of the same emissions
system under **Bittensor Release 505–604** (including Release 508's pool
liquidity tax, Release 509/600's composable Flow Gate + matured-price discount,
and Release 603's `FlowPriceLiquidityK` pool-depth ramp + short-cover credit
restoration).
Explore EMA-driven TAO emission shares that automatically track live Finney
on-chain gate parameters (`FlowGateEnabled`, `T`, `λ`, `K`) — seamlessly
promoting V600 Gated Flow (`credited ÷ √pool`) to the primary calculation as
soon as governance activates `FlowGateEnabled = true` on-chain — plus UID 0
miner burn, eTAO emission weight splits (contrasted with `pre-v505`), and the
root-proportion alpha injection cap.

![alt text](image.png)

## One model, both sides of the subnet

- **Subnet owners** can test how miner burn, eTAO emission weights (with the
  `pre-v505` 33% miner floor and 33% burn+recycle cap lifted), outgoing Gamma
  emission, and hypothetical TAO emission jumps affect net chain-buy pressure
  and capped alpha injection.
- **Miners** can see how UID 0 burn and emission-weight splits affect miner-side
  alpha value while EMA demand and the rank-48 Hill gate govern TAO allocation.
- **Both** can compare scenarios with the same assumptions, live inputs, and
  formulas instead of reasoning from separate headline metrics.

The net difference is deliberately subnet-first:

```text
net chain-buy pressure = gross chain-buy TAO − miner alpha liquidation − outgoing Gamma sell
```

A positive result means chain buybacks exceed modeled sell pressure; a negative
result means modeled sell pressure exceeds chain buybacks. Individual flows
remain visible beside the net result so both audiences can understand the
trade-off.

The app includes:

- two rotatable and zoomable 3D canvas surfaces (showing both the solid `v505`
  EMA-fixed TAO path and dashed `pre-v505` burn-cut reference path);
- decoupled miner-burn (UID 0) and EMA-driven TAO-emission controls, with an
  opt-in **Model hypothetical TAO emission jump** checkbox (TAO emission slider
  grayed out/locked by default);
- editable eTAO emission weight splits (`0%` miner floor and unrestricted
  burn/recycle under `v505`), Root Prop Maturity projections, and Conviction
  Locks takeover analysis;
- a bundled fallback plus a live, same-request TaoStats snapshot;
- subnet selection and cap diagnostics;
- a lower-left TaoStats loader that keeps the key in memory only.

## Requirements

- Node.js 22.13 or newer
- npm
- Internet access when loading a TaoStats snapshot

## Run locally

```bash
npm install
npm run dev
```

Open [http://localhost:3000](http://localhost:3000).

The visualisations open with a clearly labelled bundled fallback. Enter a
TaoStats API key and choose **Load live** to replace it with one request-scoped
snapshot containing current subnet eligibility, moving prices, miner burns,
per-subnet miner emission shares (`miner_share`, defaulting to 41%),
emission-enabled flags, pool state, root proportions, and TAO/USD price (using
Finney's rank-48 default emission gate). The key is sent only to the local
server and documented `api.taostats.io` `/v1/*` routes. It is not written to
disk, browser storage, logs, or source files.

## Verify the project

```bash
npm test
```

This builds the production worker and checks the rendered dashboard.

## Project map

- `app/page.tsx` — dashboard UI and canvas rendering
- `app/emission-model.ts` — v505 EMA share, Hill gate, emission-weight bounds, maturity, and conviction math
- `app/emission-data.ts` — bundled offline fallback
- `app/taostats-snapshot.ts` — live response normalization and gate derivation
- `app/api/taostats/snapshot/route.ts` — stateless live-data proxy
- `app/globals.css` — responsive visual system
- `tests/rendered-html.test.mjs` — production render checks
- `AGENTS.md` — repository-specific guidance for coding agents

## Useful commands

- `npm run dev` — start the local development server
- `npm run build` — create the production build
- `npm test` — build and run render checks
- `npm run lint` — run ESLint

The emissions model follows the formulas documented at
[Bittensor Emissions](https://www.bittensor.com/docs/concepts/emissions).
