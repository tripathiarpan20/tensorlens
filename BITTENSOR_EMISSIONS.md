# Last updated: 30th December 2026 from https://www.bittensor.com/docs/concepts/emissions and https://www.bittensor.com/releases/v604-upgrade (verified against live Finney Runtime v604)
# Finney mainnet note: EmissionBarRank = 48 (updated 23 Nov 2026 at block 9,571,333), SubnetLimit = 160 (block 9,570,424), EmissionGateExponent = 3. Release 505 emission changes went live on Finney mainnet with v506 (2026-12-15 16:20 UTC), unchanged in v507–v604. Release 508 (2026-12-16) added the per-block price-neutral Pool Liquidity Tax (PoolLiquidityTaxBps, 18%/yr active on Finney, max 50%/yr) and unified TAO burn/recycle accounting (RemovalMode::Burn default). Release 509 (2026-12-18) reintroduced credited flow via a composable 3-stage pipeline; Release 600 (2026-12-18) scaled flow-gate ranking by √SubnetTAO (`credited_tao ÷ √pool_tao`); Release 603 (2026-12-27) restored short-cover credited flow immediately (`U = withheld` only), closed circular emission-funded Gamma flow minting (`flow_borrow_out`), and added the Stage-1 pool-depth emission ramp `FlowPriceLiquidityK` (live on Finney at 1,000 TAO alongside `FlowPriceMaturityLambda = 1.0`, `PriceGateEnabled = true`). Release 604 (2026-12-29, block 9,830,527) kept emission/credited-flow math unchanged while adding coldkey-swap consent and RPC key caps (1,000 keys on `state_queryStorageAt`).


# Emissions (/docs/concepts/emissions)

Emissions run in two stages. Every block, the chain mints TAO, splits it
across subnets, and injects liquidity into their pools (the **coinbase**).
Every tempo, each subnet distributes its accumulated alpha to owner, miners,
validators, and stakers via **Yuma Consensus** (the **epoch**). This page
covers the numbers; [The network](/docs/concepts/network) covers the roles.

<EmissionNetworkSnapshot />

## TAO emission and halvings [#tao-emission-and-halvings]

The base emission is **1 TAO per block** (one block every 12 seconds),
decaying toward a hard cap of 21 million TAO — minted by
[`get_block_emission`](/code/pallets/subtensor/src/coinbase/block_emission.rs#L21-L29)
as part of the per-block
[`block_step`](/code/pallets/subtensor/src/coinbase/block_step.rs#L7-L36).
Halvings are triggered by
**total-issuance thresholds**, not block counts: emission halves each time
issuance crosses the midpoint of the remaining supply (10.5M, 15.75M, ...)
([`get_block_emission_for_issuance`](/code/pallets/subtensor/src/coinbase/block_emission.rs#L38-L81)).
Because recycled TAO is subtracted from total issuance and can be re-emitted,
recycling pushes halvings out. This includes registration burns and transaction
fees: native TAO fees and EVM fees reduce issuance directly, while eligible
alpha-paid fees are sold for TAO and recycled atomically (see
[fees](/docs/concepts/transactions#fees)).

The first halving occurred in December 2025: current emission is 0.5 TAO per
block, roughly 3,600 TAO per day.

A TAO halving also halves every pool's injection: each subnet's `tao_in` is
a share of the halved block emission, and `alpha_in` tracks it
(`tao_in / price`), so alpha injection halves too — slowing every subnet's
alpha issuance and stretching alpha-halving timelines.

Supply accounting in brief: max supply is 21M for TAO and for each subnet's
alpha; **total issuance** counts what has been emitted and not recycled (the
halving yardstick), while circulating supply is smaller — issuance includes
pool reserves and staked positions. Burned tokens stay counted in issuance
forever; recycled amounts are re-emittable
([recycled vs burned](/docs/concepts/money#recycled-vs-burned)).

<TaoHalvingChart />

## Alpha emission [#alpha-emission]

Subnet tokens date from the **dTAO** upgrade (February 2025, first dTAO
block 4,920,351), which converted all existing stake to root TAO stake at
the switch. Each subnet's alpha token has its own 21M cap and follows the
same halving curve, applied to that subnet's alpha issuance and starting
from the subnet's launch. Per block, a subnet mints alpha in two places:

* **`alpha_out`** — up to 1 alpha (at the subnet's current halving rate)
  destined for participants, accumulated for distribution at the next epoch.
* **`alpha_in`** — alpha injected into the pool alongside the subnet's TAO
  emission, normally `tao_in / price` so the injection is price-neutral.

So a young subnet mints up to 2 alpha per block in total. The injection is
capped at `root_proportion × alpha_emission`, where
`root_proportion = (root_tao × tao_weight) / (root_tao × tao_weight + alpha_issuance)`.
As a subnet ages its alpha issuance grows, the cap falls, and the TAO that
can no longer be injected as liquidity is instead swapped for alpha on the
subnet's own pool — buying pressure that transitions mature subnets from
liquidity injection to chain buybacks. Alpha bought this way accumulates as
protocol-owned alpha.

<RootProportionExplainer />

## Subnet emission shares [#subnet-emission-shares]

Each block's TAO emission is divided in two steps (Release 505; pre-v505 included
an intermediate `1 − MinerBurned` scaling step). First, the chain turns each
eligible subnet's **EMA price** into a share of total demand:

```
demand_share_i = price_ema_i / Σ price_ema
```

Burning or recycling miner emission (including by setting weight to the subnet
owner / burn key on UID 0) does **not** change this share. `MinerBurned` still
records the withheld proportion of the last tempo's miner incentive
observably (owner-directed miner incentive is still burned or recycled at epoch
payout without mutating live `SubnetEmissionWeights`), but the inter-subnet TAO
split stays purely EMA-price based.

> **Runtime vs. docs note (`v505–v507`):** Live `bittensor.com/docs/concepts/emissions`
> still mentions syncing `MinerBurned` into the subnet's emission weight vector
> burn/recycle slot from commit `9eb9699360`. In the actual live runtime
> (`ca25156cfe`, shipped in `v505`/`v506`/`v507`), `run_coinbase.rs` does **not**
> mutate `SubnetEmissionWeights` from `MinerBurned` because doing so would
> double-withhold miner payouts on the next tempo; `MinerBurned` is observational
> only while epoch payout withholds owner-directed incentive once.

Next, the **emission gate** reduces weak demand shares before the final
shares are normalized. The gate has a midpoint called `theta`. By default,
`theta` is the 32nd-highest positive demand share (`EmissionBarRank = 48` on
Finney mainnet). It is normally recalculated every 360 blocks and stays fixed
between updates. A subnet at the midpoint passes half of its demand weight.
Subnets well above it pass almost all; subnets well below it pass much less:

```
gate_i = 1 / (1 + (theta / demand_share_i)^h)
final_share_i = demand_share_i × gate_i
                / Σ(demand_share × gate)
```

The default exponent `h` is 3. This makes the gate gradual rather than a hard
cutoff. A very small share can still round down to zero. If every gated value
rounds to zero, the runtime restores the ungated price shares so emission is
not stranded. See
[`get_shares`](/code/pallets/subtensor/src/coinbase/subnet_emissions.rs#L356-L362).

An emission-disabled subnet receives no TAO-side share; its share is
redistributed among enabled subnets. That also stops its `tao_in` and
`alpha_in` pool injection, while its participant-side `alpha_out` continues
to accrue.

### Composable 3-stage Flow Gate pipeline (Releases 509–603)

**Runtime v509** (`RaoFoundation/subtensor#3501`), **v600** (`#3511`), and **v603** (`#3566`) keep the price gate and add
subnet-level credited-flow accounting (`R = N − U`, 60-day decay `FlowDecayRate = 432,000`
blocks and 30-day maturity `FlowMaturityRate = 216,000` blocks) feeding a
composable 3-stage weight:

```
pending_fraction_i = min(pending_tao_i / pool_tao_i, 1)
liquidity_ramp_i   = pool_tao_i / (pool_tao_i + K)           [when K > 0; 1 when K = 0; 0 if pool_tao = 0]
effective_price_i  = moving_price_i × max(0, 1 − λ × pending_fraction_i) × liquidity_ramp_i
price_gate_i       = 1 / (1 + (bar / price_share_i)^3)
flow_gate_i        = 1 / (1 + exp((flow_rank_i − 48) / T))
weight_i           = effective_price_i × price_gate_i × flow_gate_i
emission_share_i   = weight_i / Σ weight
```

- **Live Finney v603 state:** `PriceGateEnabled = true`,
  `FlowGateEnabled = false`, `FlowPriceMaturityLambda (λ) = 1.0`,
  `FlowPriceLiquidityK (K) = 1,000 TAO` (`1_000_000_000_000` rao),
  `FlowGateTemperature (T) = 50`. Flow recording runs continuously; governance
  toggles each stage independently without resetting history.
- **Credited flow, short covers, & burns (v603):** Ordinary purchases earn
  `TAO_spent × exp(−t/60) × (1 − exp(−t/30))`; unstaking reduces pending `U`
  first and counts against flow immediately; alpha burns and Gamma purchases
  release pending credit immediately. Under **v603** (`#3564`), closing or
  defaulting a short restores `R` immediately — reported `U` is `withheld` only
  (pending `covers` remain in storage solely for the short open-interest cap,
  and `FlowCoverCapBps` credit is clamped to `≤ 100%`). Emission-funded Gamma
  source sales debit via `flow_borrow_out` (without retiring `U.withheld`) so
  circular A↔B Gamma routing cannot mint credited flow against pending inflows.
- **Pool-depth emission ramp (v603):** `FlowPriceLiquidityK` (`u64` in rao TAO)
  scales Stage-1 effective price by `SubnetTAO / (SubnetTAO + K)` alongside `λ`.
  When `λ = 1`, a flash buy adding equal `Δ` to both `SubnetTAO` and `U` leaves
  `SubnetTAO − min(U, SubnetTAO)` unchanged while increasing `SubnetTAO + K`,
  preserving flash-buy resistance.
- **Ranking order (v600+):** Ranks eligible enabled subnets with positive
  post-price-gate weight by `credited_tao ÷ √pool_tao` (v509 used raw signed
  credited TAO; lower `netuid` wins ties).

The EMA uses an age-dependent smoothing factor:

```
ema_alpha = base_alpha × blocks_since_start / (blocks_since_start + halving_blocks)
```

with `halving_blocks` defaulting to 201,600 (\~4 weeks). New subnets start
near zero — their moving price adapts extremely slowly, which blunts launch
pumps, coordinated buys, and flash attacks on emission shares. The spot
price feeding the EMA is capped at 1.0.

<SubnetEmissionShareChart />

## Pools and price [#pools-and-price]

Pools are Balancer-style weighted pools, and the spot alpha price is
`(w_alpha / w_tao) × (TAO reserve / alpha reserve)` (read it with
[`alpha-price`](/docs/query/alpha-price)). The two weights start at 0.5/0.5
— where the price reduces to the plain reserve ratio and the math to
constant-product — and are bounded to \[0.01, 0.99]. Per-block liquidity
injections shift the weights instead of the price, so emission does not move
the market, but it does nudge the weights slightly off 0.5/0.5 — so the
price is the weighted ratio, not exactly `TAO / alpha`. Pool liquidity is
protocol-owned by default: the chain has a user-liquidity feature (per-subnet
`user_liquidity_enabled` toggle, off by default) but with it off there are no
user LP positions or LP tokens.

### Pool liquidity tax and unified TAO burn accounting (Release 508)

Starting in **Runtime v508** (`pallets/subtensor/src/coinbase/pool_liquidity_tax.rs`),
every non-root subnet pool removes the same compounded per-block fraction
`f = 1 − (1 − r)^(1/BLOCKS_PER_YEAR)` from both `SubnetTAO` and `SubnetAlphaIn`
(default `0` at upgrade, settable by root via `PoolLiquidityTaxBps` up to `5,000`
bps = `50%/yr`, with `1,800` bps = `18%/yr` announced for Finney mainnet).
Because both reserves shrink by the exact same proportion, **spot price is
unchanged** (while pool depth becomes thinner / less sticky):

* **TAO side:** routed through `recycle_or_burn_tao` under the new global
  `RemovalMode::Burn` default (`pallets/subtensor/src/coinbase/tao.rs`), which
  reduces circulating `Balances` issuance and increments `TotalTaoBurned` while
  keeping Subtensor `TotalIssuance` fixed (so the TAO halving schedule is
  unaffected).
* **Alpha side:** removed from `SubnetAlphaIn` and recycled via
  `recycle_subnet_alpha` (`pallets/subtensor/src/coinbase/alpha.rs`), which
  **reduces `alpha_issuance` (`SubnetAlphaIn + SubnetAlphaOut`)** — offsetting
  new alpha issuance, slowing `root_prop` decay over time, and stretching alpha
  halving timelines on pools with large `SubnetAlphaIn` reserves.

## The per-tempo split [#the-per-tempo-split]

Per-block `alpha_out` is divided as it accrues
([`emit_to_subnets`](/code/pallets/subtensor/src/coinbase/run_coinbase.rs))
by the subnet's [emission weight vector](/docs/concepts/emission-weights)
`[burn, recycle, owner, validator, miner]` and its
[gamma shares](/docs/concepts/emission-weights#gamma-shares), which the subnet
owner sets within chain-enforced bounds. Subnets that have never changed it keep the
historical split:

* **18%** to the subnet owner (the `owner` slot; 0 disables the cut, at most 33%, ≥ 18% on leased subnets).
* **41%** to miners (the `miner` slot; Release 505 lifted the pre-v505 33% floor and 33% combined burn+recycle cap — miner may be 0%).
* **41%** to validators and their stakers (the `validator` slot; at most 50% and strictly above root's baseline share).

Root's **baseline share** of the subnet's emission — `V0 × x / (x + A)` with
`V0` the default 41% validator share, `x = root_tao × TaoWeight` and `A` the
subnet's alpha issuance, the same proportion as the injection cap scaled by
`V0` ([`get_root_emission_share`](/code/pallets/subtensor/src/subnets/emission_weights.rs)) —
is taken **off the top of the validator slot** every block, capped at the
slot, and accumulated as claimable **root TAO staker** dividends; alpha
validators get what is left of the slot. The root alpha is only paid in
blocks where the sum of eligible non-root subnets' EMA prices exceeds 1.0;
otherwise it is recycled. The baseline is recomputed from live state each
block, so whatever validator share a subnet sets, root earns what it would
on an untouched subnet (see
[Emission weights](/docs/concepts/emission-weights#root-off-the-top)); the
injection cap itself is unaffected.

If an epoch ends with zero total miner incentive, the miner half of that
tempo's pending alpha is paid to validators instead of being withheld.

Within a validator's dividends, each staker is paid according to the
validator's stake mix: the TAO-staker portion is `τ × w / (α + τ × w)` and
the alpha-staker portion is `α / (α + τ × w)`, where `w` is the global
`TaoWeight` (0.18 on mainnet today and governance-set). The validator's
[take](/docs/tx/set-take) is
deducted before delegators are paid.

<EmissionFlowDiagram />

## Epochs [#epochs]

Distribution happens at epoch boundaries. Each subnet's epoch fires once
`tempo` blocks have passed since its last epoch; the default tempo is 360
blocks (\~72 minutes), owner-settable between 360 and 50,400 (\~7 days), and
some older subnets carry smaller legacy values. At most 2 subnet epochs run
per block ([`MaxEpochsPerBlock`](/code/pallets/subtensor/src/lib.rs#L2181)) —
extras are deferred one block
([`drain_pending`](/code/pallets/subtensor/src/coinbase/run_coinbase.rs#L379-L463))
— and a subnet owner can trigger
an early epoch manually. An epoch that hits inconsistent chain state is
skipped (the schedule still advances); its pending emission keeps accruing
and is drained by the next successful epoch. Emission is settled per epoch,
at epoch end: the accumulated alpha is paid to the hotkeys holding each UID
when the epoch fires, not continuously per block. Deregistration follows the
same rule — a neuron pruned mid-tempo gets nothing for the partial tempo,
since the payout lands on whoever holds the UID at the epoch (its last
payout was the last epoch that fired while it was registered). The
[`metagraph`](/docs/query/metagraph)'s per-neuron emission field reflects
this settlement: it is denominated in rao (of the subnet's alpha) and holds
each UID's combined payout from the subnet's most recent epoch — a per-tempo
amount, not a per-block rate. [`epoch-status`](/docs/query/epoch-status) and
[`blocks-until-next-epoch`](/docs/query/blocks-until-next-epoch) expose the
timing per subnet.

## Yuma Consensus [#yuma-consensus]

At each epoch the chain resolves the validator-weight matrix (set via
[`set-weights`](/docs/tx/set-weights)) into per-neuron emission shares.

**Stake weight.** Each neuron's stake weight is
`alpha_stake + tao_stake × tao_weight` — alpha staked on the subnet plus
root-subnet TAO stake scaled by the global TAO weight (currently 0.18 on
mainnet, governance-set). Validators
below the chain's stake threshold (currently 1,000 tokens' worth) are
zeroed, and neurons whose last weight update is older than the activity
cutoff (default 5,000 blocks) are inactive and excluded from consensus.

**Permits.** Validator permits are recalculated every epoch as the top-K
neurons by stake weight
([`is_topk_nonzero`](/code/pallets/subtensor/src/epoch/math.rs#L227-L241)),
with K = `MaxAllowedValidators` (default 128). Only
permitted neurons can set weights over others; bonds are kept while a permit
is held and cleared when it is lost.

**Weight filtering.** Self-weights are removed (except the subnet owner's),
as are weights from non-permitted validators and weights set before the
target neuron's latest registration. Each validator's surviving weights are
row-normalized, so influence is independent of absolute weight values.

**Consensus and clipping.** For each miner, consensus is the stake-weighted
median
([`weighted_median_col`](/code/pallets/subtensor/src/epoch/math.rs#L1053-L1118)):
the highest weight level supported by at least `kappa` of active
stake, with kappa defaulting to 32767/65535 ≈ 0.5. Weights above consensus
are clipped down to it.

**Rank and incentive.** A miner's rank is the stake-weighted sum of
clipped weights, `r_j = Σ_i s_i × w̄_ij`; normalized ranks become
**incentive**, each miner's share of the miner emission. **Validator trust**
is the sum of a validator's clipped weights. The per-miner **trust** metric
(the ratio of clipped to unclipped rank) is deprecated — the chain no longer
computes it, and the metagraph returns empty trust and rank vectors.

**Bonds and dividends.** Bond weights interpolate between raw and clipped
weights by the bonds-penalty hyperparameter (default: fully clipped).
Instant bonds `ΔB = W ∘ S` (weights times stake, column-normalized) are
smoothed by an EMA
([`compute_ema_bonds_normal`](/code/pallets/subtensor/src/epoch/run_epoch.rs#L1297-L1320)):

```
B(t) = alpha × ΔB + (1 − alpha) × B(t−1)
```

where `alpha = 1 − bonds_moving_average / 1,000,000` (default 900,000, so
alpha = 0.1). Validator dividends are bonds times miner incentive,
`d_i = Σ_j B_ij × I_j` — validators who recognize good miners early build
bonds and earn more when consensus catches up.

**Yuma3** (a per-subnet toggle,
[`Yuma3On`](/code/pallets/subtensor/src/lib.rs#L2204)) switches to
fixed-point bond computation
([`compute_bonds`](/code/pallets/subtensor/src/epoch/run_epoch.rs#L1333-L1360))
with per-pair scaling, and computes dividends differently: the row-sum of
bonds × incentive, scaled by each validator's active stake, then
renormalized. With **liquid alpha** enabled, the EMA rate becomes dynamic
per validator–miner pair
([`compute_liquid_alpha_values`](/code/pallets/subtensor/src/epoch/run_epoch.rs#L1415-L1455)),
moving between `alpha_low` (default 0.7) and
`alpha_high` (default 0.9) via a sigmoid on the distance from consensus
(steepness default 1000). Liquid alpha only takes effect when `yuma3_enabled`
is also on — the classic bond path ignores the toggle entirely. Both toggles
and their parameters are owner-set
[hyperparameters](/docs/query/subnet-hyperparameters).

If no valid weights exist, emission falls back to stake proportions, so a
subnet without consensus still pays its stakers. The epoch writes consensus,
incentive, dividends, validator trust, bonds, and permits back to chain
state — [`metagraph`](/docs/query/metagraph) returns all of it in one read,
and combined emission drives pruning (deregistration) order.

<YumaConsensusDemo />
