import assert from "node:assert/strict";
import test from "node:test";

import {
  aggregateSubnetConviction,
  alphaForRootProportion,
  analyzeBuybackBurnCurve,
  applyAlphaPriceScenario,
  applyInstantBuybackToSubnets,
  buildEmissionWeightPreset,
  buildSimulationNetwork,
  calculateCreditedFlowAfterDays,
  calculateEmissionRouting,
  calculateEmissionSplitBreakdown,
  calculateFlowGatePassThrough,
  calculateFlowRankingScore,
  calculateGammaEmissionSell,
  calculateGrossAllocationGapUsd,
  calculateIncomingGammaBuys,
  calculateLegacyPre505TaoShare,
  calculateLiquidityRampFactor,
  calculateMinerLiquidation,
  calculateRootBaselineShare,
  calculateSubnetGatePassThrough,
  calculateTaoShare,
  classifyGammaPoolStatus,
  computeGammaNetworkTotals,
  computeRateLimitCooldownMs,
  CONVICTION_MIN_SUBNET_AGE_BLOCKS,
  CONVICTION_TAKEOVER_SHARE,
  dailyPoolLiquidityTaxFraction,
  DEFAULT_EMISSION_WEIGHTS,
  DEFAULT_FLOW_GATE_MIDPOINT,
  DEFAULT_FLOW_GATE_TEMPERATURE,
  DEFAULT_POOL_LIQUIDITY_TAX_RATE,
  deriveAlphaPriceRanks,
  deriveEmissionRanks,
  deriveMatureRootProportion,
  deriveNetworkRootStakeWeight,
  deriveRankGateBar,
  deriveSubnetPoolAlpha,
  deriveTargetPriceForAlphaRank,
  estimateAmmBuybackImpact,
  estimateDaysToTargetAlpha,
  estimateLpCeilingAndMaturity,
  estimateSubnetMaturityPeriod,
  getEmissionWeightBounds,
  getSubnetEmissionStatus,
  isSubnetEmissionsDisabled,
  MAX_POOL_LIQUIDITY_TAX_RATE,
  projectRootPropMaturity,
  resolveGammaShare,
  resolveLiveFlowGateState,
  resolveMaturedPrice,
  resolveMinerShare,
  rootProportionForAlpha,
  setEmissionWeightSlot,
  solveBuybackTaoForFlowScore,
  solveEmaForTaoShare,
  summarizeGammaPool,
  validateEmissionWeights,
} from "../app/emission-model.ts";
import { INACTIVE_SUBNETS, SUBNETS, TAO_USD, V509_FLOW_REPLAY } from "../app/emission-data.ts";
import {
  buildConvictionSnapshot,
  buildGammaDepositsSnapshot,
  buildGammaSubnetsSnapshot,
  buildLiveSnapshot,
  LIVE_GATE_RANK,
} from "../app/taostats-snapshot.ts";

function point(netuid, emaPrice, minerBurned = 0) {
  return {
    netuid,
    name: `SN${netuid}`,
    spotPrice: 0.1,
    rootProportion: 0.2,
    totalAlpha: 1_000_000,
    totalTao: 100_000,
    emissionEnabled: true,
    emaPrice,
    minerBurned,
    emaFromReference: false,
  };
}

test("gross allocation gap compares total TAO allocation with miner liquidation", () => {
  assert.equal(calculateGrossAllocationGapUsd(250, 180), 70);
  assert.equal(calculateGrossAllocationGapUsd(180, 250), -70);
  assert.equal(calculateGrossAllocationGapUsd(250, 250), 0);
});

test("TAO allocation is split between price-neutral liquidity and chain buys", () => {
  const capped = calculateEmissionRouting(10, 2, 0.25, 8);
  assert.deepEqual(capped, {
    alphaTarget: 5,
    alphaCap: 2,
    alphaIn: 2,
    liquidityTao: 4,
    chainBuyTao: 6,
  });

  const belowCap = calculateEmissionRouting(3, 2, 0.5, 8);
  assert.equal(belowCap.alphaIn, 1.5);
  assert.equal(belowCap.liquidityTao, 3);
  assert.equal(belowCap.chainBuyTao, 0);
  assert.equal(belowCap.liquidityTao + belowCap.chainBuyTao, 3);
});

test("miner liquidation converts all post-burn miner alpha to TAO at spot", () => {
  const liquidation = calculateMinerLiquidation(1, 0.41, 0.25, 2);
  assert.equal(liquidation.minerAlpha, 0.3075);
  assert.equal(liquidation.minerTao, 0.615);

  const customMinerSlot = calculateMinerLiquidation(1, resolveMinerShare(0.33), 0, 2);
  assert.equal(customMinerSlot.minerAlpha, 0.33);
  assert.equal(customMinerSlot.minerTao, 0.66);
  assert.equal(resolveMinerShare(undefined), 0.41);
  assert.equal(resolveMinerShare(null), 0.41);
  assert.equal(resolveMinerShare(1.5), 1);
  assert.equal(resolveMinerShare(-0.2), 0);
});

test("v505: miner burn no longer scales TAO emission share (contrasted with pre-v505)", () => {
  const subnets = [point(1, 0.6), point(2, 0.4)];
  const gateBar = 0.1;
  const baseline = calculateTaoShare(subnets, gateBar, 3, 1, 0);
  const selectedBurns = calculateTaoShare(subnets, gateBar, 3, 1, 0.5);
  const selectedFullBurn = calculateTaoShare(subnets, gateBar, 3, 1, 1);
  const otherSubnetBurns = calculateTaoShare(
    [point(1, 0.6), point(2, 0.4, 0.5)],
    gateBar,
    3,
    1,
    0,
  );

  // Release 505: MinerBurned is observational for inter-subnet shares.
  assert.equal(selectedBurns, baseline);
  assert.equal(selectedFullBurn, baseline);
  assert.equal(otherSubnetBurns, baseline);

  // Pre-v505 reference model still captures the old burn-cut behavior for comparison.
  const pre505Baseline = calculateLegacyPre505TaoShare(subnets, gateBar, 3, 1, 0);
  const pre505HalfBurn = calculateLegacyPre505TaoShare(subnets, gateBar, 3, 1, 0.5);
  const pre505FullBurn = calculateLegacyPre505TaoShare(subnets, gateBar, 3, 1, 1);
  assert.equal(pre505Baseline, baseline);
  assert.ok(pre505HalfBurn < pre505Baseline);
  assert.equal(pre505FullBurn, 0);
});

test("v505: rank gate uses EMA-price demand rank regardless of minerBurned", () => {
  const subnets = Array.from({ length: 50 }, (_, index) => point(index + 1, 50 - index, index === 0 ? 0.9 : 0));
  const bar = deriveRankGateBar(subnets, 48);
  const total = subnets.reduce((sum, subnet) => sum + subnet.emaPrice, 0);
  assert.ok(Math.abs(bar - 3 / total) < Number.EPSILON);
});

test("rank overrides and gate-off redistribute the full network and solveEmaForTaoShare inverts cleanly", () => {
  const subnets = [point(1, 0.6), point(2, 0.3), point(3, 0.1)];
  const allocations = [0, 1, 2, 3].map((rank) => {
    const bar = deriveRankGateBar(subnets, rank);
    const shares = subnets.map((subnet) => calculateTaoShare(subnets, bar, 3, subnet.netuid));
    assert.ok(Math.abs(shares.reduce((sum, share) => sum + share, 0) - 1) < 1e-12);
    const solved = solveEmaForTaoShare(subnets, bar, 3, 2, shares[1]);
    assert.ok(solved !== null);
    assert.ok(Math.abs(solved.emaPrice - 0.3) < 1e-9);
    assert.equal(solved.cappedByProtocol, false);
    return shares;
  });
  allocations[0].forEach((share, index) => assert.ok(Math.abs(share - subnets[index].emaPrice) < 1e-12));
  assert.ok(allocations[1][0] > allocations[3][0]);
  assert.ok(allocations[1][2] < allocations[3][2]);

  // High hypothetical share flags cappedByProtocol when implied EMA > 1.0 tau.
  const bar = deriveRankGateBar(subnets, 2);
  const highTarget = solveEmaForTaoShare(subnets, bar, 3, 2, 0.85);
  assert.ok(highTarget !== null && highTarget.emaPrice > 1 && highTarget.cappedByProtocol === true);
});

test("TaoStats v1 records become one normalized live model snapshot", () => {
  const I96F32 = 2 ** 32;
  const records = Array.from({ length: 50 }, (_, index) => {
    const id = index + 1;
    return {
      subnet: {
        netuid: id,
        block_number: 100,
        timestamp: "2026-12-10T08:00:00Z",
        registration_block_number: 10,
        incentive_burn: id === 1 ? "0.25" : "0",
        miner_share: id === 1 ? "0.33" : id === 2 ? "0.52" : null,
      },
      hyperparameters: {
        netuid: id,
        block_number: 103,
        timestamp: "2026-12-10T08:00:36Z",
        subnet_is_active: true,
        registration_allowed: true,
      },
      identities: {
        netuid: id,
        subnet_name: id === 1 ? "Apex" : "Unknown",
      },
      pool: {
        netuid: id,
        block_number: 101,
        timestamp: "2026-12-10T08:00:12Z",
        price: "0.1",
        root_prop: "0.2",
        total_alpha: "2000000000000000",
        tao_in_pool: "50000000000000",
        subnet_emission_enabled: true,
      },
      pruning: {
        netuid: id,
        block_number: 102,
        timestamp: "2026-12-10T08:00:24Z",
        moving_price: String(Math.round(((51 - id) / 100) * I96F32)),
      },
    };
  });

  const snapshot = buildLiveSnapshot({
    subnet: { data: records.map((record) => record.subnet) },
    pool: { data: records.map((record) => record.pool) },
    pruning: { data: records.map((record) => record.pruning) },
    hyperparameters: { data: records.map((record) => record.hyperparameters) },
    identities: { data: records.map((record) => record.identities) },
    price: { data: [{ price: "230.5", created_at: "2026-12-10T08:00:00Z" }] },
  });

  assert.equal(LIVE_GATE_RANK, 48);
  assert.equal(snapshot.gateRank, 48);
  assert.equal(snapshot.subnets.length, 50);
  assert.equal(snapshot.subnets[0].name, "Apex");
  assert.equal(snapshot.subnets[1].name, SUBNETS.find((subnet) => subnet.netuid === 2)?.name);
  assert.equal(snapshot.subnets[0].minerBurned, 0.25);
  assert.equal(snapshot.subnets[0].minerShare, 0.33);
  assert.equal(snapshot.subnets[1].minerShare, 0.52);
  assert.equal(snapshot.subnets[2].minerShare, 0.41);
  assert.ok(Math.abs(snapshot.subnets[0].emaPrice - 0.5) < 1e-6);
  assert.equal(snapshot.subnets[0].totalAlpha, 2_000_000);
  assert.equal(snapshot.subnets[0].totalTao, 50_000);
  assert.equal(snapshot.taoUsd, 230.5);
  assert.equal(snapshot.blockMin, 100);
  assert.equal(snapshot.blockMax, 103);
  assert.equal(snapshot.gateBar, deriveRankGateBar(snapshot.subnets, 48));
});

test("TaoStats snapshot falls back to pool startup_mode and bundled names when hyperparameters/identities are omitted", () => {
  const I96F32 = 2 ** 32;
  const snapshot = buildLiveSnapshot({
    subnet: {
      data: [
        { netuid: 1, block_number: 200, timestamp: "2026-12-10T09:00:00Z", registration_block_number: 10, incentive_burn: "0.1", miner_share: "0.36" },
        { netuid: 199, block_number: 200, timestamp: "2026-12-10T09:00:00Z", registration_block_number: 100, incentive_burn: "0", miner_share: null },
        { netuid: 200, block_number: 200, timestamp: "2026-12-10T09:00:00Z", registration_block_number: 150, incentive_burn: "0", miner_share: null },
      ],
    },
    pool: {
      data: [
        { netuid: 1, block_number: 201, timestamp: "2026-12-10T09:00:12Z", price: "0.05", root_prop: "0.14", total_alpha: "1000000000000000", tao_in_pool: "20000000000000", startup_mode: false, subnet_emission_enabled: true },
        { netuid: 199, block_number: 201, timestamp: "2026-12-10T09:00:12Z", price: "0.01", root_prop: "0.5", total_alpha: "500000000000000", tao_in_pool: "5000000000000", startup_mode: false, subnet_emission_enabled: true },
        { netuid: 200, block_number: 201, timestamp: "2026-12-10T09:00:12Z", price: "0.01", root_prop: "0.5", total_alpha: "500000000000000", tao_in_pool: "5000000000000", startup_mode: true, subnet_emission_enabled: true },
      ],
    },
    pruning: {
      data: [
        { netuid: 1, block_number: 202, timestamp: "2026-12-10T09:00:24Z", moving_price: String(Math.round(0.05 * I96F32)) },
        { netuid: 199, block_number: 202, timestamp: "2026-12-10T09:00:24Z", moving_price: String(Math.round(0.01 * I96F32)) },
        { netuid: 200, block_number: 202, timestamp: "2026-12-10T09:00:24Z", moving_price: "0" },
      ],
    },
    price: { data: [{ price: "150.7", created_at: "2026-12-10T09:00:00Z" }] },
  });

  assert.equal(snapshot.subnets.length, 2);
  assert.equal(snapshot.subnets[0].name, "Apex");
  assert.equal(snapshot.subnets[0].minerShare, 0.36);
  assert.equal(snapshot.subnets[1].name, "Subnet 199");
  assert.equal(snapshot.subnets[1].minerShare, 0.41);
});


test("spot price scenarios update routing and liquidation without changing demand or the snapshot", () => {
  const subnets = [point(1, 0.6, 0.3), point(2, 0.4)];
  const scenario = applyAlphaPriceScenario(subnets, 1, 0.2);
  assert.equal(scenario[0].spotPrice, 0.2);
  assert.equal(scenario[0].emaPrice, subnets[0].emaPrice);
  assert.equal(scenario[1], subnets[1]);
  assert.equal(subnets[0].spotPrice, 0.1);
  const share = calculateTaoShare(subnets, 0.1, 3, 1, 0.3);
  assert.equal(calculateTaoShare(scenario, 0.1, 3, 1, 0.3), share);
  const before = calculateEmissionRouting(0.03, 0.1, 0.2, 1);
  const after = calculateEmissionRouting(0.03, scenario[0].spotPrice, 0.2, 1);
  assert.ok(after.alphaIn < before.alphaIn);
  assert.ok(after.chainBuyTao < before.chainBuyTao);
  const minerBefore = calculateMinerLiquidation(1, 0.41, 0.3, 0.1).minerTao;
  const minerAfter = calculateMinerLiquidation(1, 0.41, 0.3, scenario[0].spotPrice).minerTao;
  assert.equal(minerAfter, minerBefore * 2);
  assert.ok(calculateGrossAllocationGapUsd(0.03, minerAfter) < calculateGrossAllocationGapUsd(0.03, minerBefore));
});

test("optional EMA scaling renormalizes allocation and preserves EMA inversion at a fixed gate", () => {
  const subnets = [point(1, 0.6, 0.3), point(2, 0.4)];
  const gate = deriveRankGateBar(subnets, 2);
  const scenario = applyAlphaPriceScenario(subnets, 1, 0.2, true);
  assert.equal(scenario[0].emaPrice, 1.2);
  assert.equal(scenario[1], subnets[1]);
  const share = calculateTaoShare(scenario, gate, 3, 1);
  assert.ok(share > calculateTaoShare(subnets, gate, 3, 1));
  const solved = solveEmaForTaoShare(scenario, gate, 3, 1, share);
  assert.ok(solved !== null && Math.abs(solved.emaPrice - 1.2) < 1e-9);
  assert.equal(calculateTaoShare(scenario, gate, 3, 1, 0.1), share);
});

test("disabled, invalid and reference-price scenarios preserve baseline inputs", () => {
  const subnets = [point(1, 0.6), point(2, 0.4)];
  for (const price of [null, NaN, Infinity, -1, 0, 1e-12]) {
    assert.equal(applyAlphaPriceScenario(subnets, 1, price, true), subnets);
  }
  assert.deepEqual(applyAlphaPriceScenario(subnets, 1, 0.1, true), subnets);
});

test("emission weight split enforces chain v1 caps, root-off-the-top floor, and sum=1 rebalancing", () => {
  const sn51RootProp = 0.133122242;
  const rootBaseline = calculateRootBaselineShare(sn51RootProp);
  assert.ok(Math.abs(rootBaseline - 0.05458011922) < 1e-9);

  // Verify TaoStats SN51 9 / 31 / 60 split produces exact root vs alpha validator slices.
  const sn51Weights = { burn: 0, recycle: 0, owner: 0.09, validator: 0.31, miner: 0.60, gamma: 0 };
  const validSn51 = validateEmissionWeights(sn51Weights, sn51RootProp);
  assert.equal(validSn51.valid, true);
  assert.ok(Math.abs(validSn51.rootShare - 0.05458011922) < 1e-9);
  assert.ok(Math.abs(validSn51.alphaValidatorShare - (0.31 - 0.05458011922)) < 1e-9);

  // Root payout stays invariant when validator share changes above root baseline.
  const at41 = calculateEmissionSplitBreakdown(1, 0.10566725, 150.7, DEFAULT_EMISSION_WEIGHTS, 0, sn51RootProp);
  const at20 = calculateEmissionSplitBreakdown(
    1,
    0.10566725,
    150.7,
    setEmissionWeightSlot(DEFAULT_EMISSION_WEIGHTS, "validator", 0.20, sn51RootProp),
    0,
    sn51RootProp,
  );
  assert.ok(Math.abs(at41.rootStakerTaoPerDay - at20.rootStakerTaoPerDay) < 1e-9);
  assert.ok(at20.alphaValidatorTaoPerDay < at41.alphaValidatorTaoPerDay);

  // Release 505 lifted the pre-v505 33% miner floor and 33% burn+recycle cap:
  // non-mining splits with 0% miner and >33% burn are now chain-valid.
  const nonMiningV505 = validateEmissionWeights(
    { burn: 0.70, recycle: 0, owner: 0.18, validator: 0.12, miner: 0, gamma: 0 },
    sn51RootProp,
    true,
  );
  assert.equal(nonMiningV505.valid, true, `expected v505 non-mining split valid: ${nonMiningV505.errors.join("; ")}`);

  // Still rejects remaining v505 caps (owner > 33%, validator <= root baseline, negative miner).
  const invalid = validateEmissionWeights(
    { burn: 0.20, recycle: 0.20, owner: 0.35, validator: 0.05, miner: -0.05, gamma: 0 },
    sn51RootProp,
    true,
  );
  assert.equal(invalid.valid, false);
  assert.ok(invalid.errors.some((msg) => /Owner slot exceeds the 33%/.test(msg)));
  assert.ok(invalid.errors.some((msg) => /ValidatorEmissionTooLowToPreserveRoot/.test(msg)));
  assert.ok(invalid.errors.some((msg) => /Miner slot cannot be negative/.test(msg)));

  // Constrained edits and all presets stay chain-valid across normal and leased subnets.
  for (const leased of [false, true]) {
    for (const preset of ["reference", "historical", "min-miner", "max-burn"]) {
      const next = buildEmissionWeightPreset(preset, sn51Weights, sn51RootProp, leased);
      const check = validateEmissionWeights(next, sn51RootProp, leased);
      assert.equal(check.valid, true, `preset ${preset} leased=${leased} failed: ${check.errors.join("; ")}`);
      if (preset === "min-miner") {
        assert.equal(next.miner, 0);
      }
      if (preset === "max-burn") {
        assert.equal(next.miner, 0);
        assert.ok(next.burn > 0.5, `expected v505 max-burn > 50%, got ${next.burn}`);
      }
    }
  }

  // High root proportion raises the dynamic validator floor and tightens miner/burn ceilings.
  const youngBounds = getEmissionWeightBounds(0.90, DEFAULT_EMISSION_WEIGHTS, false);
  assert.ok(youngBounds.validator.min > 0.41 * 0.90);
  const clamped = setEmissionWeightSlot(DEFAULT_EMISSION_WEIGHTS, "validator", 0.10, 0.90, false);
  assert.equal(validateEmissionWeights(clamped, 0.90, false).valid, true);
  assert.ok(clamped.validator > 0.41 * 0.90);

  // Locking slots pins them exactly so paired edits never drift.
  const pairedEdit = setEmissionWeightSlot(sn51Weights, "owner", 0.15, sn51RootProp, false, ["miner"]);
  assert.ok(Math.abs(pairedEdit.miner - 0.60) < 1e-12);
  assert.ok(Math.abs(pairedEdit.owner - 0.15) < 1e-12);
  assert.ok(Math.abs(pairedEdit.validator - 0.25) < 1e-12);
  assert.equal(pairedEdit.burn, 0);
  assert.equal(pairedEdit.recycle, 0);
  assert.equal(validateEmissionWeights(pairedEdit, sn51RootProp, false).valid, true);

  // Locking owner + validator routes freed miner emission into burn/recycle without drifting owner/validator.
  const lockedCore = setEmissionWeightSlot(sn51Weights, "miner", 0.40, sn51RootProp, false, ["owner", "validator", "recycle"]);
  assert.ok(Math.abs(lockedCore.owner - 0.09) < 1e-12);
  assert.ok(Math.abs(lockedCore.validator - 0.31) < 1e-12);
  assert.ok(Math.abs(lockedCore.miner - 0.40) < 1e-12);
  assert.ok(Math.abs(lockedCore.burn - 0.20) < 1e-12);
  assert.equal(lockedCore.recycle, 0);
  assert.equal(validateEmissionWeights(lockedCore, sn51RootProp, false).valid, true);
});

test("LP ceiling helper flags young-slot disadvantage and estimates mature chain-buy gain", () => {
  // Young subnet (e.g. SN35-like): 123.72 TAO/day at spot 0.0283 and root_prop 79.5% -> 0 chain buys now.
  const young = estimateLpCeilingAndMaturity(123.72 / 7200, 0.0283, 0.795, 1);
  assert.equal(young.isYoungSlot, true);
  assert.ok(young.maxLpTaoPerDay > 123.72);
  assert.ok(young.matureLpTaoPerDay < 30);
  assert.ok(young.matureChainBuyTaoPerDay > 90);
  assert.ok(young.chainBuyGainTaoPerDay > 90);

  // Mature subnet (e.g. SN51-like): root_prop 13.31% -> already mature, cap binds at ~101.28 TAO/day.
  const mature = estimateLpCeilingAndMaturity(455.52 / 7200, 0.10566725, 0.133122242, 1);
  assert.equal(mature.isYoungSlot, false);
  assert.ok(Math.abs(mature.maxLpTaoPerDay - 101.28) < 0.05);
});

test("TaoStats snapshot captures startup/inactive and emission-disabled subnets without distorting eligible network or gate", () => {
  const I96F32 = 2 ** 32;
  const snapshot = buildLiveSnapshot({
    subnet: {
      data: [
        { netuid: 1, block_number: 500_000, timestamp: "2026-12-10T09:00:00Z", registration_block_number: 100_000, incentive_burn: "0", miner_share: "0.41" },
        { netuid: 2, block_number: 500_000, timestamp: "2026-12-10T09:00:00Z", registration_block_number: 200_000, incentive_burn: "0", miner_share: "0.41" },
        { netuid: 109, block_number: 500_000, timestamp: "2026-12-10T09:00:00Z", registration_block_number: 450_000, incentive_burn: "0", miner_share: null },
      ],
    },
    pool: {
      data: [
        { netuid: 1, block_number: 500_001, timestamp: "2026-12-10T09:00:12Z", price: "0.05", root_prop: "0.14", total_alpha: "6200000000000000", tao_in_pool: "20000000000000", startup_mode: false, subnet_emission_enabled: true },
        { netuid: 2, block_number: 500_001, timestamp: "2026-12-10T09:00:12Z", price: "0.02", root_prop: "0.50", total_alpha: "1013100000000000", tao_in_pool: "5000000000000", startup_mode: false, subnet_emission_enabled: false },
        { netuid: 109, block_number: 500_001, timestamp: "2026-12-10T09:00:12Z", price: "0.01", root_prop: "0.95", total_alpha: "53321000000000", tao_in_pool: "100000000000", startup_mode: true, subnet_emission_enabled: false },
      ],
    },
    pruning: {
      data: [
        { netuid: 1, block_number: 500_002, timestamp: "2026-12-10T09:00:24Z", moving_price: String(Math.round(0.05 * I96F32)), is_immune: false, immunity_blocks_remaining: 0 },
        { netuid: 2, block_number: 500_002, timestamp: "2026-12-10T09:00:24Z", moving_price: String(Math.round(0.02 * I96F32)), is_immune: false, immunity_blocks_remaining: 0 },
        { netuid: 109, block_number: 500_002, timestamp: "2026-12-10T09:00:24Z", moving_price: "0", is_immune: true, immunity_blocks_remaining: 382_000 },
      ],
    },
    price: { data: [{ price: "150.7", created_at: "2026-12-10T09:00:00Z" }] },
  });

  // Eligible subnets include SN1 (enabled) and SN2 (active but emissions disabled), excluding SN109 (startup).
  assert.equal(snapshot.subnets.length, 2);
  assert.equal(snapshot.subnets[0].emissionEnabled, true);
  assert.equal(snapshot.subnets[1].emissionEnabled, false);
  assert.equal(getSubnetEmissionStatus(snapshot.subnets[1]), "emissions-disabled");
  assert.equal(isSubnetEmissionsDisabled(snapshot.subnets[1]), true);

  // SN109 startup subnet is captured separately in inactiveSubnets with lifecycle & immunity metadata.
  assert.equal(snapshot.inactiveSubnets?.length, 1);
  const startup = snapshot.inactiveSubnets[0];
  assert.equal(startup.netuid, 109);
  assert.equal(startup.emissionEnabled, false);
  assert.equal(startup.emissionEligible, false);
  assert.equal(startup.startupMode, true);
  assert.equal(startup.registrationBlockNumber, 450_000);
  assert.equal(startup.isImmune, true);
  assert.equal(startup.immunityBlocksRemaining, 382_000);
  assert.equal(getSubnetEmissionStatus(startup), "startup");

  // Gate bar is derived strictly from eligible subnets, and disabled subnets receive 0 TAO share.
  assert.equal(snapshot.gateBar, deriveRankGateBar(snapshot.subnets, 48));
  assert.equal(calculateTaoShare(snapshot.subnets, snapshot.gateBar, 3, 2, 0), 0);
  assert.equal(calculateTaoShare(snapshot.subnets, snapshot.gateBar, 3, 109, 0), 0);

  // Simulating emissions enabled produces positive share without mutating base snapshot or gate.
  const simDisabled = buildSimulationNetwork(snapshot.subnets, snapshot.subnets[1], true);
  assert.equal(simDisabled.usedSpotAsEmaProxy, false);
  assert.ok(calculateTaoShare(simDisabled.subnets, snapshot.gateBar, 3, 2, 0) > 0);
  assert.equal(snapshot.subnets[1].emissionEnabled, false);

  const simStartup = buildSimulationNetwork(snapshot.subnets, startup, true);
  assert.equal(simStartup.usedSpotAsEmaProxy, true);
  assert.ok(calculateTaoShare(simStartup.subnets, snapshot.gateBar, 3, 109, 0) > 0);
});

test("network root stake weight and subnet maturity period model alpha issuance decay accurately", () => {
  const x = deriveNetworkRootStakeWeight(SUBNETS);
  const sn51Ref = SUBNETS.find((subnet) => subnet.netuid === 51);
  const sn51ImpliedX = (sn51Ref.totalAlpha * sn51Ref.rootProportion) / (1 - sn51Ref.rootProportion);
  assert.ok(x > 500_000 && x < 2_000_000, `expected Finney x in realistic range, got ${x}`);
  assert.ok(Math.abs(x - sn51ImpliedX) / sn51ImpliedX < 0.005, `expected median x (${x}) to match SN51 implied x (${sn51ImpliedX})`);
  const matureRp = deriveMatureRootProportion(SUBNETS);
  assert.ok(matureRp > 0.12 && matureRp < 0.15, `expected mature root_prop near 13.3%, got ${matureRp}`);

  // Brand-new startup subnet (0 alpha, 100% root_prop): alpha_out only to 50% (1.0131M alpha) = 1,013,100 / 7,200 ≈ 140.7d.
  const brandNew = {
    ...point(140, 0, 0),
    totalAlpha: 0,
    rootProportion: 1,
    emissionEnabled: false,
    emissionEligible: false,
    startupMode: true,
    registrationBlockNumber: 9_600_000,
    isImmune: true,
    immunityBlocksRemaining: 341_117,
  };
  const maturity = estimateSubnetMaturityPeriod(brandNew, x, {
    matureRootProportion: 0.133,
    currentBlock: 9_690_883,
  });
  assert.equal(maturity.status, "startup");
  assert.equal(maturity.isMature, false);
  assert.equal(maturity.maturityProgress, 0);
  assert.ok(maturity.ageBlocks === 90_883);
  assert.ok(maturity.isImmune === true);
  assert.ok(maturity.immunityDaysRemaining > 47 && maturity.immunityDaysRemaining < 48);

  const fiftyMilestone = maturity.milestones.find((m) => Math.abs(m.rootProportion - 0.5) < 1e-6);
  assert.ok(fiftyMilestone);
  assert.equal(fiftyMilestone.reached, false);
  assert.ok(Math.abs(fiftyMilestone.daysDisabled - x / 7200) < 0.5);
  assert.ok(fiftyMilestone.daysMaxInjection < fiftyMilestone.daysDisabled);

  // Recycling slows alpha issuance and extends maturity time.
  const noRecycle = estimateDaysToTargetAlpha(0, alphaForRootProportion(0.25, x), {
    mode: "disabled",
    rootStakeWeight: x,
    recycleShare: 0,
  });
  const withRecycle = estimateDaysToTargetAlpha(0, alphaForRootProportion(0.25, x), {
    mode: "disabled",
    rootStakeWeight: x,
    recycleShare: 0.33,
  });
  assert.ok(withRecycle > noRecycle * 1.48);

  // Mature subnet (SN51) has already reached all milestones.
  const sn51 = SUBNETS.find((subnet) => subnet.netuid === 51);
  const sn51Maturity = estimateSubnetMaturityPeriod(sn51, x, { matureRootProportion: 0.133 });
  assert.equal(sn51Maturity.isMature, true);
  assert.ok(sn51Maturity.maturityProgress >= 0.99);

  // Bundled fallback includes the live startup/for-sale subnets (SN109 & SN134) with immunity metadata.
  assert.ok(INACTIVE_SUBNETS.length >= 2);
  const sn109 = INACTIVE_SUBNETS.find((subnet) => subnet.netuid === 109);
  const sn134 = INACTIVE_SUBNETS.find((subnet) => subnet.netuid === 134);
  assert.ok(sn109 && sn134);
  assert.equal(getSubnetEmissionStatus(sn109), "startup");
  assert.equal(getSubnetEmissionStatus(sn134), "startup");
  assert.equal(sn109.emissionEnabled, false);
  assert.equal(sn134.emissionEnabled, false);
  assert.ok(sn109.rootProportion > 0.9 && sn134.rootProportion > 0.9);
});

test("root prop maturity projection models decay, buyback crossover, regime ordering, recycle drag, root-stake sensitivity, and disabled slots", () => {
  const x = deriveNetworkRootStakeWeight(SUBNETS);
  const matureRp = deriveMatureRootProportion(SUBNETS);
  assert.ok(x > 500_000 && x < 2_000_000);
  assert.ok(matureRp > 0.12 && matureRp < 0.15);
  assert.ok(Math.abs(rootProportionForAlpha(alphaForRootProportion(0.25, x), x) - 0.25) < 1e-12);

  // Young subnet (SN35-like): 79.54% root_prop, 260.6k alpha, 123.72 TAO/day at 0.0283 spot.
  const baseParams = {
    currentAlpha: 260_600,
    currentRootProportion: 0.7954,
    rootStakeWeight: x,
    taoPerBlock: 123.72 / 7200,
    spotPrice: 0.0283,
    minerShare: 0.41,
    minerBurn: 0,
    recycleShare: 0,
    targetRootProportion: 0.133,
    matureReferenceRootProportion: 0.133,
    horizonDays: 1095,
  };

  const active = projectRootPropMaturity({ ...baseParams, regime: "active" });
  const maxCap = projectRootPropMaturity({ ...baseParams, regime: "max-cap" });
  const alphaOut = projectRootPropMaturity({ ...baseParams, regime: "alpha-out-only" });

  // Buyback crossover threshold is tao_in / spot = (123.72/7200) / 0.0283 ≈ 60.7% root_prop.
  assert.ok(active.buybackCrossoverRootProp > 0.60 && active.buybackCrossoverRootProp < 0.62);
  assert.ok(active.buybackCrossoverDays !== null && active.buybackCrossoverDays > 0);
  // Net-profit threshold (net buybacks > miner sell at constant spot price):
  // buybackCrossoverRootProp - minerShare * (1 - minerBurn) ≈ 60.7% - 41% ≈ 19.7% root_prop.
  assert.ok(active.netPositiveRootProp !== null);
  assert.ok(Math.abs(active.netPositiveRootProp - (active.buybackCrossoverRootProp - 0.41)) < 1e-6);
  assert.equal(active.netPositiveViaHalving, false);
  assert.ok(active.netPositiveDays !== null && active.netPositiveDays > active.buybackCrossoverDays);
  assert.equal(active.currentChainBuyTaoPerDay, 0);
  assert.ok(active.targetChainBuyTaoPerDay > 90);
  assert.ok(active.targetLpTaoPerDay < active.currentLpTaoPerDay);

  // Fastest maturity: max-cap <= active < alpha-out-only.
  assert.ok(maxCap.targetEtaDays !== null && active.targetEtaDays !== null && alphaOut.targetEtaDays !== null);
  assert.ok(maxCap.targetEtaDays <= active.targetEtaDays);
  assert.ok(active.targetEtaDays < alphaOut.targetEtaDays);

  // In alpha-out-only (0% TAO emission / 100% burn), actual LP & chain-buy TAO are 0 while future LP ceiling still decays.
  assert.equal(alphaOut.currentLpTaoPerDay, 0);
  assert.equal(alphaOut.currentChainBuyTaoPerDay, 0);
  assert.equal(alphaOut.targetChainBuyTaoPerDay, 0);
  assert.equal(alphaOut.buybackCrossoverRootProp, null);
  assert.equal(alphaOut.netPositiveRootProp, null);
  assert.equal(alphaOut.netPositiveDays, null);
  assert.ok(alphaOut.series[0].lpCeilingTaoPerDay > alphaOut.series.at(-1).lpCeilingTaoPerDay);

  // Outgoing Gamma reduces netPositiveRootProp 1-for-1 (more sell pressure to overcome at constant α price).
  const withGamma = projectRootPropMaturity({ ...baseParams, regime: "active", gammaShare: 0.10 });
  assert.ok(withGamma.netPositiveRootProp !== null);
  assert.ok(Math.abs(withGamma.netPositiveRootProp - (active.netPositiveRootProp - 0.10)) < 1e-6);
  assert.equal(withGamma.netPositiveViaHalving, false);

  // Halving-assisted net-profit crossover: pre-halving tao/spot (0.35) < minerShare (0.41), so net buybacks
  // only overtake miner sell once α_rate halves at 10.5M alpha (~8.8% root_prop).
  const halvingNetProfit = projectRootPropMaturity({
    ...baseParams,
    taoPerBlock: 0.35 * baseParams.spotPrice,
    regime: "active",
    horizonDays: 365,
  });
  assert.equal(halvingNetProfit.netPositiveViaHalving, true);
  assert.ok(halvingNetProfit.netPositiveRootProp !== null);
  assert.ok(halvingNetProfit.netPositiveRootProp > 0.05 && halvingNetProfit.netPositiveRootProp < 0.12);
  assert.ok(halvingNetProfit.netPositiveDays !== null && halvingNetProfit.netPositiveDays > 365);

  // Gate pass-through cleanly separates subnets above vs below the rank-48 theta gate.
  const gateBar = deriveRankGateBar(SUBNETS, 48);
  const sn51Gate = calculateSubnetGatePassThrough(SUBNETS, gateBar, 3, 51, 0);
  const sn16Gate = calculateSubnetGatePassThrough(SUBNETS, gateBar, 3, 16, 0);
  assert.ok(sn51Gate.gatePassThrough > 0.99);
  assert.ok(sn16Gate.gatePassThrough < 0.1);

  // Monotonic decay of root_prop and growth of totalAlpha across the projected curve.
  for (let i = 1; i < active.series.length; i++) {
    assert.ok(active.series[i].totalAlpha >= active.series[i - 1].totalAlpha);
    assert.ok(active.series[i].rootProportion <= active.series[i - 1].rootProportion);
  }

  // Recycling slows alpha_issuance growth and increases maturity ETA (v505 allows > 33% recycle).
  const recycled = projectRootPropMaturity({ ...baseParams, regime: "active", recycleShare: 0.33 });
  const heavyRecycled = projectRootPropMaturity({ ...baseParams, regime: "active", recycleShare: 0.60 });
  assert.ok(recycled.targetEtaDays > active.targetEtaDays);
  assert.ok(recycled.recycleDelayDays > 50);
  assert.ok(heavyRecycled.targetEtaDays > recycled.targetEtaDays);

  // Lower root stake accelerates maturity; higher root stake delays it.
  const lowerRoot = projectRootPropMaturity({ ...baseParams, regime: "active", rootStakeMultiplier: 0.5 });
  const higherRoot = projectRootPropMaturity({ ...baseParams, regime: "active", rootStakeMultiplier: 1.5 });
  assert.ok(lowerRoot.targetEtaDays < active.targetEtaDays);
  assert.ok(higherRoot.targetEtaDays > active.targetEtaDays);

  // Emission-disabled / startup slot (0 TAO/block, 0 alpha, 100% root_prop): active matches alpha-out-only cleanly.
  const disabledProj = projectRootPropMaturity({
    currentAlpha: 0,
    currentRootProportion: 1,
    rootStakeWeight: x,
    taoPerBlock: 0,
    spotPrice: 0.01,
    minerShare: 0.41,
    minerBurn: 0,
    regime: "active",
    targetRootProportion: 0.5,
    matureReferenceRootProportion: 0.133,
  });
  assert.equal(disabledProj.currentRootProportion, 1);
  assert.equal(disabledProj.buybackCrossoverRootProp, null);
  assert.equal(disabledProj.buybackCrossoverDays, null);
  assert.equal(disabledProj.currentLpTaoPerDay, 0);
  assert.ok(Math.abs(disabledProj.targetEtaDays - x / 7200) < 0.5);
  assert.ok(Math.abs(disabledProj.targetEtaDays - disabledProj.alphaOutOnlyTargetEtaDays) < 1e-6);

  // Mature subnet (SN51): already reached 13.3% target and buybacks already active.
  const sn51 = SUBNETS.find((subnet) => subnet.netuid === 51);
  const matureProj = projectRootPropMaturity({
    currentAlpha: sn51.totalAlpha,
    currentPoolAlpha: deriveSubnetPoolAlpha(sn51),
    currentPoolTao: sn51.totalTao,
    currentRootProportion: sn51.rootProportion,
    rootStakeWeight: x,
    taoPerBlock: 455.52 / 7200,
    spotPrice: sn51.spotPrice,
    minerShare: sn51.minerShare,
    minerBurn: sn51.minerBurned,
    poolLiquidityTaxRate: DEFAULT_POOL_LIQUIDITY_TAX_RATE,
    targetRootProportion: 0.135,
    matureReferenceRootProportion: 0.135,
  });
  assert.equal(matureProj.targetEtaDays, 0);
  assert.equal(matureProj.buybackCrossoverDays, 0);
  assert.ok(matureProj.currentPoolAlpha > 2_000_000);
  assert.ok(matureProj.currentPoolTaxAlphaPerDay > 1_000);
  assert.ok(matureProj.currentPoolTaxTaoPerDay > 50);

  // Release 508 pool liquidity tax: daily compounding matches annual rate and slows root_prop maturity.
  assert.equal(dailyPoolLiquidityTaxFraction(0), 0);
  const f18 = dailyPoolLiquidityTaxFraction(0.18);
  assert.ok(Math.abs(Math.pow(1 - f18, 365) - 0.82) < 1e-12);
  assert.equal(dailyPoolLiquidityTaxFraction(0.95), dailyPoolLiquidityTaxFraction(MAX_POOL_LIQUIDITY_TAX_RATE));

  const taxed18 = projectRootPropMaturity({
    ...baseParams,
    currentPoolAlpha: 130_000,
    currentPoolTao: 3_500,
    poolLiquidityTaxRate: 0.18,
    regime: "active",
  });
  const taxed50 = projectRootPropMaturity({
    ...baseParams,
    currentPoolAlpha: 130_000,
    currentPoolTao: 3_500,
    poolLiquidityTaxRate: 0.50,
    regime: "active",
  });
  assert.ok(taxed18.targetEtaDays !== null && active.targetEtaDays !== null);
  assert.ok(taxed18.targetEtaDays > active.targetEtaDays);
  assert.ok(taxed18.poolTaxDelayDays !== null && taxed18.poolTaxDelayDays > 5);
  assert.ok(taxed50.targetEtaDays !== null && taxed50.targetEtaDays > taxed18.targetEtaDays);
  assert.ok(taxed18.series[0].poolAlpha === 130_000);
  assert.ok(taxed18.series[0].poolTaxAlphaPerDay > 0);
});

test("alpha price rank orders subnets by descending spot price with deterministic netuid tie-breaking", () => {
  const ranks = deriveAlphaPriceRanks([
    { netuid: 10, spotPrice: 0.02 },
    { netuid: 3, spotPrice: 0.05 },
    { netuid: 7, spotPrice: 0.05 },
    { netuid: 99, spotPrice: 0 },
  ]);
  assert.equal(ranks.get(3), 1);
  assert.equal(ranks.get(7), 2);
  assert.equal(ranks.get(10), 3);
  assert.equal(ranks.has(99), false);

  const finneyRanks = deriveAlphaPriceRanks(SUBNETS);
  assert.equal(finneyRanks.size, SUBNETS.length);
  assert.equal(finneyRanks.get(51), 1);

  // Target alpha price rank solver places a subnet cleanly at any requested rank (1..N) and preserves current rank.
  const sn3CurrentRank = finneyRanks.get(3);
  assert.ok(sn3CurrentRank && sn3CurrentRank > 10);
  for (const targetRank of [1, 5, 10, 25, 48, sn3CurrentRank, SUBNETS.length]) {
    const match = deriveTargetPriceForAlphaRank(SUBNETS, 3, targetRank);
    assert.ok(match, `expected rank match for rank ${targetRank}`);
    assert.equal(match.rank, targetRank);
    assert.equal(match.maxRank, SUBNETS.length);
    const updated = applyAlphaPriceScenario(SUBNETS, 3, Number(match.spotPrice.toPrecision(6)), "fixed");
    const newRank = deriveAlphaPriceRanks(updated).get(3);
    assert.equal(newRank, targetRank, `expected SN3 to land at rank #${targetRank}, got #${newRank}`);
  }

  // Requesting the subnet's current rank preserves its exact live spot price.
  const sn51 = SUBNETS.find((subnet) => subnet.netuid === 51);
  const sn51StayFirst = deriveTargetPriceForAlphaRank(SUBNETS, 51, 1);
  assert.equal(sn51StayFirst?.spotPrice, sn51.spotPrice);
});

test("EMA convergence mode sets steady-state EMA (capped at 1.0), lifts young-subnet TAO share, and updates maturity crossover", () => {
  const gateBar = deriveRankGateBar(SUBNETS, 48);
  const x = deriveNetworkRootStakeWeight(SUBNETS);
  const youngSubnet = SUBNETS.find(
    (subnet) => subnet.emissionEnabled
      && subnet.rootProportion > 0.5
      && calculateSubnetGatePassThrough(SUBNETS, gateBar, 3, subnet.netuid).gatePassThrough < 0.05,
  );
  assert.ok(youngSubnet, "expected a young low-EMA enabled subnet in bundled snapshot");

  // Baseline young subnet has tiny lagging EMA and near-zero θ-gate pass-through.
  const baseShare = calculateTaoShare(SUBNETS, gateBar, 3, youngSubnet.netuid, youngSubnet.minerBurned);
  const baseGate = calculateSubnetGatePassThrough(SUBNETS, gateBar, 3, youngSubnet.netuid, youngSubnet.minerBurned);
  assert.ok(baseGate.gatePassThrough < 0.05);

  // Converging EMA to a sustained 0.02 τ target lifts the subnet across the rank-48 θ gate.
  const converged = applyAlphaPriceScenario(SUBNETS, youngSubnet.netuid, 0.02, "converge");
  const convergedYoung = converged.find((subnet) => subnet.netuid === youngSubnet.netuid);
  assert.equal(convergedYoung.spotPrice, 0.02);
  assert.equal(convergedYoung.emaPrice, 0.02);

  const convergedShare = calculateTaoShare(converged, gateBar, 3, youngSubnet.netuid, youngSubnet.minerBurned);
  const convergedGate = calculateSubnetGatePassThrough(converged, gateBar, 3, youngSubnet.netuid, youngSubnet.minerBurned);
  assert.ok(convergedGate.gatePassThrough > 0.75);
  assert.ok(convergedShare > baseShare * 10);

  // Protocol caps EMA input at 1.0 τ even if target spot exceeds 1.0 τ.
  const highTarget = applyAlphaPriceScenario(SUBNETS, youngSubnet.netuid, 1.5, "converge");
  const highYoung = highTarget.find((subnet) => subnet.netuid === youngSubnet.netuid);
  assert.equal(highYoung.spotPrice, 1.5);
  assert.equal(highYoung.emaPrice, 1);

  // Works on zero-EMA startup slots (SN109) when combined with simulated enablement.
  const sn109 = INACTIVE_SUBNETS.find((subnet) => subnet.netuid === 109);
  assert.ok(sn109);
  const sn109Converged = applyAlphaPriceScenario([sn109], 109, 0.02, "converge")[0];
  assert.equal(sn109Converged.emaPrice, 0.02);
  const sim109 = buildSimulationNetwork(SUBNETS, sn109Converged, true);
  assert.equal(sim109.usedSpotAsEmaProxy, false);
  const sim109Share = calculateTaoShare(sim109.subnets, gateBar, 3, 109, 0);
  assert.ok(sim109Share > 0.005);

  // Feeding converged target price & TAO inflow into projectRootPropMaturity unlocks buyback crossover & faster maturity.
  const baseProj = projectRootPropMaturity({
    currentAlpha: youngSubnet.totalAlpha,
    currentRootProportion: youngSubnet.rootProportion,
    rootStakeWeight: x,
    taoPerBlock: baseShare * 0.5,
    spotPrice: youngSubnet.spotPrice,
    minerShare: resolveMinerShare(youngSubnet.minerShare),
    minerBurn: youngSubnet.minerBurned,
    targetRootProportion: 0.25,
  });
  const pumpedProj = projectRootPropMaturity({
    currentAlpha: convergedYoung.totalAlpha,
    currentRootProportion: convergedYoung.rootProportion,
    rootStakeWeight: x,
    taoPerBlock: convergedShare * 0.5,
    spotPrice: convergedYoung.spotPrice,
    minerShare: resolveMinerShare(convergedYoung.minerShare),
    minerBurn: convergedYoung.minerBurned,
    targetRootProportion: 0.25,
  });
  assert.ok(pumpedProj.buybackCrossoverRootProp !== null && pumpedProj.buybackCrossoverRootProp > 0.15);
  assert.ok(pumpedProj.targetEtaDays < baseProj.targetEtaDays);
});

test("outgoing Gamma emission models chain-executed AMM sells, editable split slot, and maturity net-buy impact", () => {
  // Helper math: Gamma share converts alpha_out * gamma_share directly into AMM sell TAO at spot.
  const gammaSell = calculateGammaEmissionSell(1, 0.10, 0.02);
  assert.ok(Math.abs(gammaSell.gammaAlpha - 0.10) < 1e-12);
  assert.ok(Math.abs(gammaSell.gammaTao - 0.002) < 1e-12);
  assert.equal(resolveGammaShare(undefined), 0);
  assert.equal(resolveGammaShare(null), 0);
  assert.equal(resolveGammaShare(1.5), 1);
  assert.equal(resolveGammaShare(-0.1), 0);

  // Editable gamma slot stays chain-valid, rebalances cleanly, supports locking, and computes min target count.
  const sn3 = SUBNETS.find((subnet) => subnet.netuid === 3);
  assert.ok(sn3 && sn3.gammaShare === 0.1, "expected SN3 Teutonic with 10% gammaShare in bundled snapshot");
  const sn3RootProp = sn3.rootProportion;

  const gamma10 = buildEmissionWeightPreset("gamma-10", DEFAULT_EMISSION_WEIGHTS, sn3RootProp, false);
  assert.ok(Math.abs(gamma10.gamma - 0.10) < 1e-12);
  const gamma10Check = validateEmissionWeights(gamma10, sn3RootProp, false);
  assert.equal(gamma10Check.valid, true);
  assert.equal(gamma10Check.minGammaTargets, 1);

  // Historical preset resets gamma back to 0 (true 18/41/41).
  const historical = buildEmissionWeightPreset("historical", gamma10, sn3RootProp, false);
  assert.equal(historical.gamma, 0);
  assert.ok(Math.abs(historical.owner - 0.18) < 1e-6);
  assert.ok(Math.abs(historical.validator - 0.41) < 1e-6);
  assert.ok(Math.abs(historical.miner - 0.41) < 1e-6);

  // Dialing gamma above 10% (multi-target) stays chain-valid and reports required target count (ceil(gamma / 0.10)).
  const gamma25 = setEmissionWeightSlot(DEFAULT_EMISSION_WEIGHTS, "gamma", 0.25, sn3RootProp, false, ["owner"]);
  assert.ok(Math.abs(gamma25.owner - 0.18) < 1e-12);
  assert.ok(Math.abs(gamma25.gamma - 0.25) < 1e-12);
  const gamma25Check = validateEmissionWeights(gamma25, sn3RootProp, false);
  assert.equal(gamma25Check.valid, true);
  assert.equal(gamma25Check.minGammaTargets, 3);

  // Negative gamma is rejected by validation.
  const negGamma = validateEmissionWeights({ ...DEFAULT_EMISSION_WEIGHTS, gamma: -0.05, miner: 0.46 }, sn3RootProp, false);
  assert.equal(negGamma.valid, false);
  assert.ok(negGamma.errors.some((msg) => /Gamma slot/i.test(msg)));

  // Split breakdown exposes gamma sell TAO/USD and totalProtocolSell = minerPostBurn + gammaSlot.
  const breakdown = calculateEmissionSplitBreakdown(1, 0.02, 150, gamma10, 0.25, sn3RootProp, 7200);
  assert.ok(Math.abs(breakdown.gammaSlotTaoPerDay - (7200 * 0.02 * 0.10)) < 1e-9);
  assert.ok(Math.abs(breakdown.gammaSlotUsdPerDay - breakdown.gammaSlotTaoPerDay * 150) < 1e-9);
  assert.ok(
    Math.abs(breakdown.totalProtocolSellTaoPerDay - (breakdown.minerPostBurnTaoPerDay + breakdown.gammaSlotTaoPerDay)) < 1e-9,
  );

  // Maturity projection: outgoing Gamma lowers netBuyTaoPerDay without slowing alpha_issuance / root_prop ETA.
  const x = deriveNetworkRootStakeWeight(SUBNETS);
  const noGammaProj = projectRootPropMaturity({
    currentAlpha: 260_600,
    currentRootProportion: 0.7954,
    rootStakeWeight: x,
    taoPerBlock: 123.72 / 7200,
    spotPrice: 0.0283,
    minerShare: 0.41,
    minerBurn: 0,
    gammaShare: 0,
    targetRootProportion: 0.133,
  });
  const withGammaProj = projectRootPropMaturity({
    currentAlpha: 260_600,
    currentRootProportion: 0.7954,
    rootStakeWeight: x,
    taoPerBlock: 123.72 / 7200,
    spotPrice: 0.0283,
    minerShare: 0.41,
    minerBurn: 0,
    gammaShare: 0.10,
    targetRootProportion: 0.133,
  });
  assert.equal(withGammaProj.targetEtaDays, noGammaProj.targetEtaDays);
  assert.ok(withGammaProj.currentNetBuyTaoPerDay < noGammaProj.currentNetBuyTaoPerDay);
  assert.ok(
    Math.abs((noGammaProj.targetNetBuyTaoPerDay - withGammaProj.targetNetBuyTaoPerDay) - (7200 * 0.0283 * 0.10)) < 1e-6,
  );

  // Halving-aware sell series: crossing 10.5M alpha halves sellTaoPerDay (miner + gamma) by 50%.
  const sn3Proj = projectRootPropMaturity({
    currentAlpha: sn3.totalAlpha,
    currentRootProportion: sn3.rootProportion,
    rootStakeWeight: x,
    taoPerBlock: 70.27 / 7200,
    spotPrice: sn3.spotPrice,
    minerShare: sn3.minerShare,
    minerBurn: sn3.minerBurned,
    gammaShare: sn3.gammaShare,
    horizonDays: 1095,
  });
  const preHalving = sn3Proj.series[0];
  const postHalving = sn3Proj.series.find((pt) => pt.totalAlpha >= 10_500_000);
  assert.ok(postHalving, "expected SN3 3Y maturity trajectory to cross the 10.5M alpha halving");
  assert.ok(Math.abs(postHalving.sellTaoPerDay - preHalving.sellTaoPerDay * 0.5) < 1e-6);

  // Hypothetical higher starting root_prop (e.g. 95% -> 60% present) uses implied alpha and preserves network x.
  const hypoAlpha = alphaForRootProportion(0.95, x);
  const hypoToPresent = projectRootPropMaturity({
    currentAlpha: hypoAlpha,
    currentRootProportion: 0.95,
    rootStakeWeight: x,
    taoPerBlock: 50 / 7200,
    spotPrice: 0.02,
    minerShare: 0.41,
    minerBurn: 0,
    targetRootProportion: 0.60,
  });
  assert.ok(Math.abs(hypoToPresent.baseRootStakeWeight - x) / x < 1e-6);
  assert.ok(Math.abs(hypoToPresent.currentRootProportion - 0.95) < 1e-6);
  assert.ok(hypoToPresent.targetEtaDays !== null && hypoToPresent.targetEtaDays > 30);
});

test("buildConvictionSnapshot normalizes RAO base units and owner flags", () => {
  const snapshot = buildConvictionSnapshot({
    data: [
      {
        netuid: 51,
        coldkey: "5ColdChallengerA",
        hotkey: "5HotChallenger1",
        amount_locked: "150000000000000", // 150,000 alpha
        amount_tao: "7500000000000", // 7,500 TAO
        conviction: "120000000000000", // 120,000 alpha conviction
        is_owner_coldkey: false,
        is_owner_hotkey: false,
        perpetual: true,
        block_number: 9_700_100,
        timestamp: "2026-12-13T20:00:00.000Z",
      },
      {
        netuid: 51,
        coldkey: "5ColdOwner",
        hotkey: "5HotOwner",
        amount_locked: "100000000000000", // 100,000 alpha
        amount_tao: "5000000000000",
        conviction: "100000000000000",
        is_owner_coldkey: true,
        is_owner_hotkey: true,
        perpetual: true,
        block_number: 9_700_100,
        timestamp: "2026-12-13T20:00:00.000Z",
      },
    ],
    pagination: { total_items: 42 },
  }, 51);

  assert.equal(snapshot.netuid, 51);
  assert.equal(snapshot.totalItems, 42);
  assert.equal(snapshot.blockNumber, 9_700_100);
  assert.equal(snapshot.locks.length, 2);
  assert.equal(snapshot.locks[0].hotkey, "5HotChallenger1");
  assert.equal(snapshot.locks[0].convictionAlpha, 120_000);
  assert.equal(snapshot.locks[0].amountLockedAlpha, 150_000);
  assert.equal(snapshot.locks[0].amountTao, 7_500);
  assert.equal(snapshot.locks[1].isOwnerColdkey, true);
  assert.equal(snapshot.locks[1].isOwnerHotkey, true);
});

test("aggregateSubnetConviction flags coalition usurpers, maturing whales, and 1-year age gate", () => {
  const subnet = {
    netuid: 51,
    totalAlpha: 2_000_000,
    alphaStaked: 1_000_000, // 18% takeover bar = 180,000 alpha
    registrationBlockNumber: 6_000_000,
    ownerColdkey: "5OwnerCold",
    ownerHotkey: "5OwnerHot",
  };
  const currentBlock = 6_000_000 + CONVICTION_MIN_SUBNET_AGE_BLOCKS + 10_000;

  // Coalition of 2 coldkeys locked to the same non-owner hotkey: 110k + 85k = 195k conviction (> 180k = 18%)
  const analysis = aggregateSubnetConviction([
    {
      netuid: 51,
      coldkey: "5Coalition1",
      hotkey: "5UsurperHot",
      amountLockedAlpha: 120_000,
      amountTao: 6_000,
      convictionAlpha: 110_000,
      isOwnerColdkey: false,
      isOwnerHotkey: false,
      perpetual: true,
      blockNumber: currentBlock,
      timestamp: "2026-12-13T20:00:00.000Z",
    },
    {
      netuid: 51,
      coldkey: "5Coalition2",
      hotkey: "5UsurperHot",
      amountLockedAlpha: 90_000,
      amountTao: 4_500,
      convictionAlpha: 85_000,
      isOwnerColdkey: false,
      isOwnerHotkey: false,
      perpetual: false,
      blockNumber: currentBlock,
      timestamp: "2026-12-13T20:00:00.000Z",
    },
    {
      netuid: 51,
      coldkey: "5WhaleMaturing",
      hotkey: "5MaturingHot",
      amountLockedAlpha: 220_000, // > 18% locked mass
      amountTao: 11_000,
      convictionAlpha: 30_000, // still ramping up (< 18%)
      isOwnerColdkey: false,
      isOwnerHotkey: false,
      perpetual: true,
      blockNumber: currentBlock,
      timestamp: "2026-12-13T20:00:00.000Z",
    },
    {
      netuid: 51,
      coldkey: "5OwnerCold",
      hotkey: "5OwnerHot",
      amountLockedAlpha: 150_000,
      amountTao: 7_500,
      convictionAlpha: 150_000,
      isOwnerColdkey: true,
      isOwnerHotkey: true,
      perpetual: true,
      blockNumber: currentBlock,
      timestamp: "2026-12-13T20:00:00.000Z",
    },
  ], subnet, { currentBlock });

  assert.equal(analysis.eligibleAlpha, 1_000_000);
  assert.equal(analysis.eligibleAlphaSource, "alpha_staked");
  assert.equal(analysis.takeoverThresholdAlpha, 1_000_000 * CONVICTION_TAKEOVER_SHARE);
  assert.equal(analysis.ageGatePassed, true);
  assert.equal(analysis.overallRisk, "critical");
  assert.equal(analysis.hotkeyGroups[0].hotkey, "5UsurperHot");
  assert.equal(analysis.hotkeyGroups[0].riskStatus, "usurper-active");
  assert.equal(analysis.hotkeyGroups[0].lockCount, 2);
  assert.equal(analysis.hotkeyGroups[0].totalConvictionAlpha, 195_000);

  const maturing = analysis.hotkeyGroups.find((g) => g.hotkey === "5MaturingHot");
  assert.ok(maturing);
  assert.equal(maturing.riskStatus, "usurper-maturing");

  const owner = analysis.hotkeyGroups.find((g) => g.hotkey === "5OwnerHot");
  assert.ok(owner);
  assert.equal(owner.riskStatus, "owner");

  // Same usurper on a subnet < 1 year old should downgrade overall risk from critical to elevated.
  const youngSubnetAnalysis = aggregateSubnetConviction(
    analysis.hotkeyGroups[0].locks,
    { ...subnet, registrationBlockNumber: currentBlock - 500_000 },
    { currentBlock },
  );
  assert.equal(youngSubnetAnalysis.ageGatePassed, false);
  assert.ok(youngSubnetAnalysis.daysUntilAgeGate > 200);
  assert.equal(youngSubnetAnalysis.overallRisk, "elevated");
});

test("computeRateLimitCooldownMs enforces 5 req/min across Minute 1 snapshot and Minute 2 conviction", () => {
  const t0 = 1_700_000_000_000;
  // Minute 1: 5 snapshot calls at t0
  const afterSnapshot = [t0, t0, t0, t0, t0];

  // Immediately after snapshot (t0 + 2s), 1 conviction call must wait 58s + 1s buffer = 59s.
  assert.equal(computeRateLimitCooldownMs(afterSnapshot, t0 + 2_000, { neededCalls: 1 }), 59_000);

  // At t0 + 60s (Minute 2), cooldown is 0 -> conviction call executes immediately.
  assert.equal(computeRateLimitCooldownMs(afterSnapshot, t0 + 60_000, { neededCalls: 1 }), 0);

  // After 1 conviction call in Minute 2, 4 more subnet conviction calls fit with 0ms wait.
  const minute2 = [...afterSnapshot, t0 + 61_000];
  assert.equal(computeRateLimitCooldownMs(minute2, t0 + 62_000, { neededCalls: 1 }), 0);

  // A full 5-call snapshot reload at t0 + 62s must wait for the t0 + 61s call to expire (60s window + 1s buffer).
  assert.equal(computeRateLimitCooldownMs(minute2, t0 + 62_000, { neededCalls: 5 }), 60_000);
});

test("v509 Flow Gate preserves bit-for-bit v508 parity at launch defaults and models 3-stage pipeline", () => {
  const subnets = [
    { ...point(1, 0.05), totalTao: 100_000, creditedFlowTao: -10_000, pendingFlowFraction: 0.1 },
    { ...point(2, 0.05), totalTao: 10_000, creditedFlowTao: -10_000, pendingFlowFraction: 0.4 },
    { ...point(3, 0.05), totalTao: 10_000, creditedFlowTao: 500, pendingFlowFraction: 0.2 },
  ];
  const bar = deriveRankGateBar(subnets, 2);

  // Launch defaults: PriceGateEnabled=true, FlowGateEnabled=false, FlowPriceMaturityLambda=0.
  const baseline1 = calculateTaoShare(subnets, bar, 3, 1);
  const launch1 = calculateTaoShare(subnets, bar, 3, 1, 0, {
    priceGateEnabled: true,
    flowGateEnabled: false,
    maturityLambda: 0,
  });
  assert.equal(launch1, baseline1);

  // Matured price discount (lambda = 1): moving_price * (1 - pending_fraction).
  assert.ok(Math.abs(resolveMaturedPrice(subnets[1], 1).maturedPrice - 0.03) < 1e-12);
  assert.ok(Math.abs(resolveMaturedPrice(subnets[1], 0).maturedPrice - 0.05) < 1e-12);

  // Credited flow decay/maturity curve: 100 TAO after 30 days -> ~38.347 TAO.
  const credit30d = calculateCreditedFlowAfterDays(100, 30);
  assert.ok(Math.abs(credit30d - 100 * Math.exp(-0.5) * (1 - Math.exp(-1))) < 1e-12);
  assert.ok(credit30d > 38 && credit30d < 39);

  // V600 ranking score: credited TAO / sqrt(pool TAO) favors larger pool on identical outflows,
  // and handles empty pools cleanly (positive -> +Inf, negative -> -Inf, zero -> 0).
  assert.ok(calculateFlowRankingScore(-100, 100_000, "v600-sqrt-pool") > calculateFlowRankingScore(-100, 1_000, "v600-sqrt-pool"));
  assert.ok(calculateFlowRankingScore(100, 1_000, "v600-sqrt-pool") > calculateFlowRankingScore(100, 100_000, "v600-sqrt-pool"));
  assert.equal(calculateFlowRankingScore(10, 0, "v600-sqrt-pool"), Number.POSITIVE_INFINITY);
  assert.equal(calculateFlowRankingScore(-10, 0, "v600-sqrt-pool"), Number.NEGATIVE_INFINITY);
  assert.equal(calculateFlowRankingScore(0, 0, "v600-sqrt-pool"), 0);

  // Flow gate midpoint passes exactly 50%.
  assert.equal(calculateFlowGatePassThrough(48, DEFAULT_FLOW_GATE_MIDPOINT, DEFAULT_FLOW_GATE_TEMPERATURE), 0.5);

  // With Flow Gate + lambda=1 active (T=1 across 3 subnets), positive-flow SN3 > larger-pool SN1 > smaller-pool/high-pending SN2.
  const maturedBar = deriveRankGateBar(subnets, 2, 1);
  const flowOpts = {
    priceGateEnabled: true,
    flowGateEnabled: true,
    flowGateMidpoint: 2,
    flowGateTemperature: 1,
    maturityLambda: 1,
    flowRankMode: "v600-sqrt-pool",
  };
  const shares = [1, 2, 3].map((id) => calculateTaoShare(subnets, maturedBar, 3, id, 0, flowOpts));
  assert.ok(Math.abs(shares.reduce((sum, s) => sum + s, 0) - 1) < 1e-12);
  assert.ok(shares[2] > shares[0] && shares[0] > shares[1]);

  // Hypothetical rank override moves SN2 from rank #3 up to #1 and lifts its share cleanly.
  const boosted2 = calculateTaoShare(subnets, maturedBar, 3, 2, 0, {
    ...flowOpts,
    selectedFlowRankOverride: 1,
  });
  assert.ok(boosted2 > shares[1]);

  // solveEmaForTaoShare inverts cleanly with Flow Gate active.
  const solved = solveEmaForTaoShare(subnets, maturedBar, 3, 1, shares[0], flowOpts);
  assert.ok(solved !== null);
  assert.ok(Math.abs(solved.emaPrice - 0.05) < 1e-6);

  // Bundled Finney forward-only flow snapshot covers 141 subnets and matches live Finney / Taoswap
  // direction: SN51 drops vs price-only while SN8, SN64 (Chutes), and SN80 (OpenRoboto) all rise.
  assert.ok(Object.keys(V509_FLOW_REPLAY).length >= 135);
  const bundledMaturedBar = deriveRankGateBar(SUBNETS, 48, 1);
  const priceOnlyMaturedOpts = { flowGateEnabled: false, maturityLambda: 1 };
  const previewFlowOpts = {
    flowGateEnabled: true,
    maturityLambda: 1,
    flowGateMidpoint: 48,
    flowGateTemperature: 50,
    flowRankMode: "v600-sqrt-pool",
  };
  const sn51PriceOnly = calculateTaoShare(SUBNETS, bundledMaturedBar, 3, 51, 0, priceOnlyMaturedOpts);
  const sn51Flow = calculateTaoShare(SUBNETS, bundledMaturedBar, 3, 51, 0, previewFlowOpts);
  const sn8PriceOnly = calculateTaoShare(SUBNETS, bundledMaturedBar, 3, 8, 0, priceOnlyMaturedOpts);
  const sn8Flow = calculateTaoShare(SUBNETS, bundledMaturedBar, 3, 8, 0, previewFlowOpts);
  const sn64PriceOnly = calculateTaoShare(SUBNETS, bundledMaturedBar, 3, 64, 0, priceOnlyMaturedOpts);
  const sn64Flow = calculateTaoShare(SUBNETS, bundledMaturedBar, 3, 64, 0, previewFlowOpts);
  const sn80PriceOnly = calculateTaoShare(SUBNETS, bundledMaturedBar, 3, 80, 0, priceOnlyMaturedOpts);
  const sn80Flow = calculateTaoShare(SUBNETS, bundledMaturedBar, 3, 80, 0, previewFlowOpts);
  assert.ok(sn51Flow < sn51PriceOnly);
  assert.ok(sn8Flow > sn8PriceOnly);
  assert.ok(sn64Flow > sn64PriceOnly, "SN64 (Chutes) should rise under forward-only Finney flow");
  assert.ok(sn80Flow > sn80PriceOnly, "SN80 (OpenRoboto) should rise under forward-only Finney flow");

  const sn8Pass = calculateSubnetGatePassThrough(SUBNETS, bundledMaturedBar, 3, 8, 0, previewFlowOpts);
  assert.ok(sn8Pass.flowRank !== null && sn8Pass.flowRank <= 60);
  assert.ok(Math.abs(sn8Pass.combinedGatePassThrough - sn8Pass.priceGatePassThrough * sn8Pass.flowGatePassThrough) < 1e-12);
});

test("deriveEmissionRanks orders enabled subnets by modeled emission share and reflects V509/V600 divergence from alpha price rank", () => {
  // Tie-breaking by lower netuid and exclusion of emission-disabled subnets.
  const synthetic = [
    { ...point(10, 0.05), emissionEnabled: true },
    { ...point(4, 0.05), emissionEnabled: true },
    { ...point(2, 0.10), emissionEnabled: false },
    { ...point(7, 0.02), emissionEnabled: true },
  ];
  const syntheticBar = deriveRankGateBar(synthetic, 2);
  const syntheticRanks = deriveEmissionRanks(synthetic, syntheticBar, 3);
  assert.equal(syntheticRanks.get(4)?.rank, 1);
  assert.equal(syntheticRanks.get(10)?.rank, 2);
  assert.equal(syntheticRanks.get(7)?.rank, 3);
  assert.equal(syntheticRanks.has(2), false);

  // Under V509/V600 Flow Gate on Finney bundled subnets, SN51 is #1 by alpha price
  // yet ranks behind SN8 and SN135 by modeled emission share.
  const alphaRanks = deriveAlphaPriceRanks(SUBNETS);
  const flowOpts = {
    priceGateEnabled: true,
    flowGateEnabled: true,
    flowGateMidpoint: 48,
    flowGateTemperature: 50,
    maturityLambda: 1,
    flowRankMode: "v600-sqrt-pool",
  };
  const maturedBar = deriveRankGateBar(SUBNETS, 48, 1);
  const emissionRanks = deriveEmissionRanks(SUBNETS, maturedBar, 3, flowOpts);
  assert.equal(alphaRanks.get(51), 1);
  const sn51Em = emissionRanks.get(51);
  const sn8Em = emissionRanks.get(8);
  const sn135Em = emissionRanks.get(135);
  assert.ok(sn51Em && sn8Em && sn135Em);
  assert.ok(sn51Em.rank > 1, "SN51 should no longer be #1 by emission under V509/V600 Flow Gate");
  assert.ok(sn8Em.rank < sn51Em.rank && sn135Em.rank < sn51Em.rank);

  // Overriding SN51's flow rank to #1 lifts SN51 back to #1 by emission share.
  const boostedRanks = deriveEmissionRanks(SUBNETS, maturedBar, 3, {
    ...flowOpts,
    selectedFlowRankOverride: 1,
  }, 51);
  assert.equal(boostedRanks.get(51)?.rank, 1);
});

test("buildGammaSubnetsSnapshot, buildGammaDepositsSnapshot, and summarizeGammaPool normalize TaoStats /v1/gamma payloads", () => {
  // u64::MAX * 0.10 = 1844674407370955161
  const gammaSnap = buildGammaSubnetsSnapshot({
    data: [
      {
        netuid: 3,
        gamma_enabled: true,
        gamma_emission_whitelisted: false,
        gamma_price: "0.0160",
        price: "0.0170",
        gamma_minted: "1000500000000", // 1,000.5 Gamma ($1,000.50) in 1e9 raw units
        gamma_spent: "400200000000", // 400.2 Gamma
        gamma_outstanding: "600300000000", // 600.3 Gamma
        gamma_loose_balance: "12500000000", // 12.5 Gamma
        gamma_written_off: "0",
        tao_spent_on_gamma: "500000000000", // 500 TAO
        alpha_burned_for_gamma: "20000000000000", // 20,000 alpha
        alpha_burned_for_gamma_tao_source: "15000000000000", // 15,000 alpha
        alpha_burned_for_gamma_stake_source: "4000000000000", // 4,000 alpha (remaining 1,000 = 5% emission)
        deposit_count: "14",
        mint_count: "42",
        spend_count: "180",
        first_mint_block: 9600000,
        last_activity_block: 9745000,
        gamma_emission_shares: [{ target_netuid: 51, share: "1844674407370955161" }],
      },
      {
        netuid: 51,
        gamma_enabled: true,
        gamma_emission_whitelisted: true,
        gamma_price: "0.1020",
        price: "0.1000",
        gamma_minted: "0",
        gamma_spent: "0",
        gamma_outstanding: "0",
        gamma_loose_balance: "0",
        gamma_written_off: "0",
        tao_spent_on_gamma: "0",
        alpha_burned_for_gamma: "0",
        alpha_burned_for_gamma_tao_source: "0",
        alpha_burned_for_gamma_stake_source: "0",
        deposit_count: "0",
        mint_count: "0",
        spend_count: "0",
        first_mint_block: null,
        last_activity_block: null,
        gamma_emission_shares: [],
      },
      {
        netuid: 99,
        gamma_enabled: false,
        gamma_emission_whitelisted: false,
        gamma_price: null,
        price: "0.005",
        gamma_minted: "0",
        gamma_spent: "0",
        gamma_outstanding: "0",
        gamma_loose_balance: "0",
        gamma_written_off: "0",
        tao_spent_on_gamma: "0",
        alpha_burned_for_gamma: "0",
        alpha_burned_for_gamma_tao_source: "0",
        alpha_burned_for_gamma_stake_source: "0",
        deposit_count: "0",
        mint_count: "0",
        spend_count: "0",
        first_mint_block: null,
        last_activity_block: null,
        gamma_emission_shares: null,
      },
    ],
    pagination: { total_items: 3 },
  });

  assert.equal(gammaSnap.subnets.length, 3);
  assert.equal(gammaSnap.lastActivityBlock, 9745000);
  const sn3 = gammaSnap.subnets[0];
  const sn51 = gammaSnap.subnets[1];
  const sn99 = gammaSnap.subnets[2];
  assert.equal(sn3.gammaMinted, 1000.5);
  assert.equal(sn3.gammaSpent, 400.2);
  assert.equal(sn3.gammaOutstanding, 600.3);
  assert.equal(sn3.gammaLooseBalance, 12.5);
  assert.equal(sn3.taoSpentOnGamma, 500);
  assert.equal(sn3.alphaBurnedTotal, 20_000);
  assert.equal(sn3.emissionDestinations.length, 1);
  assert.equal(sn3.emissionDestinations[0].targetNetuid, 51);
  assert.ok(Math.abs(sn3.emissionDestinations[0].share - 0.1) < 1e-6);

  assert.equal(classifyGammaPoolStatus(sn3).status, "active");
  assert.equal(classifyGammaPoolStatus(sn51).status, "enabled-idle");
  assert.equal(classifyGammaPoolStatus(sn99).status, "disabled");

  const sn3Summary = summarizeGammaPool(sn3, gammaSnap.subnets, 3);
  assert.ok(Math.abs(sn3Summary.utilizationRate - 400.2 / 1000.5) < 1e-9);
  assert.ok(Math.abs(sn3Summary.taoSourceBurnShare - 0.75) < 1e-9);
  assert.ok(Math.abs(sn3Summary.stakeSourceBurnShare - 0.20) < 1e-9);
  assert.ok(Math.abs(sn3Summary.emissionSourceBurnShare - 0.05) < 1e-9);
  assert.equal(sn3Summary.mintValuationPrice, 0.016);

  const sn51Summary = summarizeGammaPool(sn51, gammaSnap.subnets, 51);
  assert.equal(sn51Summary.incomingSources.length, 1);
  assert.equal(sn51Summary.incomingSources[0].sourceNetuid, 3);
  assert.ok(Math.abs(sn51Summary.incomingSources[0].share - 0.1) < 1e-6);
  assert.equal(sn51Summary.mintValuationPrice, 0.1);

  const totals = computeGammaNetworkTotals(gammaSnap.subnets);
  assert.equal(totals.enabledCount, 2);
  assert.equal(totals.activeCount, 1);
  assert.equal(totals.whitelistedCount, 1);
  assert.equal(totals.totalTaoSpent, 500);
  assert.equal(totals.totalAlphaBurned, 20_000);
  assert.equal(totals.totalDeposits, 14);

  const depositsSnap = buildGammaDepositsSnapshot({
    data: [
      {
        netuid: 3,
        coldkey: "5ColdA",
        hotkey: "5HotA",
        spender: "5HotA",
        balance: "120500000000", // 120.5 Gamma
        spendable_now: "50000000000", // 50.0 Gamma
        daily_spend_cap: "50000000000",
        bucket_available: "50000000000",
        change: ["mint", "spend"],
        spendable_block: 9745010,
        timestamp: "2026-12-19T10:00:00Z",
      },
      {
        netuid: 3,
        coldkey: "5ColdB",
        hotkey: "5HotB",
        spender: null,
        balance: "480000000000", // 480.0 Gamma
        spendable_now: "480000000000",
        daily_spend_cap: null,
        bucket_available: "480000000000",
        change: ["emission_mint"],
        spendable_block: 9745012,
        timestamp: "2026-12-19T10:01:00Z",
      },
    ],
    pagination: { total_items: 2 },
  }, 3);
  assert.equal(depositsSnap.netuid, 3);
  assert.equal(depositsSnap.deposits.length, 2);
  assert.equal(depositsSnap.deposits[0].coldkey, "5ColdB");
  assert.equal(depositsSnap.deposits[0].dailySpendCapGamma, null);
  assert.equal(depositsSnap.deposits[1].dailySpendCapGamma, 50);
  assert.equal(depositsSnap.blockNumber, 9745012);
});

test("calculateIncomingGammaBuys aggregates active peer routes and lifts net pressure & maturity crossover", () => {
  const gammaRows = [
    {
      netuid: 76,
      gammaEnabled: false,
      gammaEmissionWhitelisted: false,
      gammaPriceTao: 0.02,
      spotPrice: 0.02,
      gammaMinted: 0,
      gammaSpent: 0,
      gammaOutstanding: 0,
      gammaLooseBalance: 0,
      taoSpentOnGamma: 0,
      alphaBurnedTotal: 0,
      alphaBurnedFromTao: 0,
      alphaBurnedFromStake: 0,
      alphaBurnedFromEmission: 0,
      depositCount: 0,
      mintCount: 0,
      spendCount: 0,
      firstMintBlock: null,
      lastActivityBlock: null,
      emissionDestinations: [{ targetNetuid: 51, share: 0.03 }],
    },
    {
      netuid: 3,
      gammaEnabled: true,
      gammaEmissionWhitelisted: false,
      gammaPriceTao: 0.015,
      spotPrice: 0.015,
      gammaMinted: 0,
      gammaSpent: 0,
      gammaOutstanding: 0,
      gammaLooseBalance: 0,
      taoSpentOnGamma: 0,
      alphaBurnedTotal: 0,
      alphaBurnedFromTao: 0,
      alphaBurnedFromStake: 0,
      alphaBurnedFromEmission: 0,
      depositCount: 0,
      mintCount: 0,
      spendCount: 0,
      firstMintBlock: null,
      lastActivityBlock: null,
      emissionDestinations: [{ targetNetuid: 51, share: 0.10 }],
    },
    {
      netuid: 109,
      gammaEnabled: false,
      gammaEmissionWhitelisted: false,
      gammaPriceTao: 0.05,
      spotPrice: 0.05,
      gammaMinted: 0,
      gammaSpent: 0,
      gammaOutstanding: 0,
      gammaLooseBalance: 0,
      taoSpentOnGamma: 0,
      alphaBurnedTotal: 0,
      alphaBurnedFromTao: 0,
      alphaBurnedFromStake: 0,
      alphaBurnedFromEmission: 0,
      depositCount: 0,
      mintCount: 0,
      spendCount: 0,
      firstMintBlock: null,
      lastActivityBlock: null,
      emissionDestinations: [{ targetNetuid: 51, share: 0.10 }],
    },
  ];
  const peers = [
    { netuid: 76, name: "Peer 76", spotPrice: 0.02, totalAlpha: 1_000_000, startupMode: false },
    { netuid: 3, name: "Teutonic", spotPrice: 0.015, totalAlpha: 11_000_000, startupMode: false }, // post-halving alphaRate = 0.5
    { netuid: 109, name: "Startup 109", spotPrice: 0.05, totalAlpha: 10_000, startupMode: true }, // skipped
  ];

  const incoming = calculateIncomingGammaBuys(51, gammaRows, peers, 7200);
  assert.equal(incoming.sources.length, 2, "startup peer should be excluded");
  // SN3: 0.5 α/blk * 0.10 * 0.015 τ/α * 7200 = 5.4 τ/day
  // SN76: 1.0 α/blk * 0.03 * 0.02 τ/α * 7200 = 4.32 τ/day
  assert.equal(incoming.sources[0].sourceNetuid, 3, "should sort descending by daily TAO buy");
  assert.ok(Math.abs(incoming.sources[0].taoPerDay - 5.4) < 1e-9);
  assert.equal(incoming.sources[1].sourceNetuid, 76);
  assert.ok(Math.abs(incoming.sources[1].taoPerDay - 4.32) < 1e-9);
  assert.ok(Math.abs(incoming.totalTaoPerDay - 9.72) < 1e-9);
  assert.ok(Math.abs(incoming.totalTaoPerBlock - 9.72 / 7200) < 1e-12);

  // Incoming Gamma buys raise netBuyTaoPerDay and netPositiveRootProp in projectRootPropMaturity.
  const x = deriveNetworkRootStakeWeight(SUBNETS);
  const baseProj = projectRootPropMaturity({
    currentAlpha: 260_600,
    currentRootProportion: 0.7954,
    rootStakeWeight: x,
    taoPerBlock: 120 / 7200,
    spotPrice: 0.0283,
    minerShare: 0.41,
    minerBurn: 0,
    targetRootProportion: 0.133,
  });
  const boostedProj = projectRootPropMaturity({
    currentAlpha: 260_600,
    currentRootProportion: 0.7954,
    rootStakeWeight: x,
    taoPerBlock: 120 / 7200,
    spotPrice: 0.0283,
    minerShare: 0.41,
    minerBurn: 0,
    incomingGammaBuyTaoPerBlock: incoming.totalTaoPerBlock,
    targetRootProportion: 0.133,
  });
  assert.ok(Math.abs((boostedProj.currentNetBuyTaoPerDay - baseProj.currentNetBuyTaoPerDay) - 9.72) < 1e-6);
  assert.ok(boostedProj.netPositiveRootProp > baseProj.netPositiveRootProp);
  assert.ok(
    boostedProj.netPositiveDays !== null && baseProj.netPositiveDays !== null
    && boostedProj.netPositiveDays < baseProj.netPositiveDays,
  );

  // If incoming Gamma buys alone exceed sell pressure, netPositiveRootProp reaches 1 (immediately net-positive).
  const strongBoost = projectRootPropMaturity({
    currentAlpha: 260_600,
    currentRootProportion: 0.7954,
    rootStakeWeight: x,
    taoPerBlock: 120 / 7200,
    spotPrice: 0.0283,
    minerShare: 0.41,
    minerBurn: 0,
    incomingGammaBuyTaoPerBlock: 200 / 7200,
    targetRootProportion: 0.133,
  });
  assert.equal(strongBoost.netPositiveRootProp, 1);
  assert.equal(strongBoost.netPositiveDays, 0);
});

test("estimateAmmBuybackImpact and solveBuybackTaoForFlowScore match exact AMM and V509/V600 math", () => {
  const amm = estimateAmmBuybackImpact(0.01, 10_000, 1_000);
  // Constant-product: ratio = 1.1, avgPrice = 0.011, postSpot = 0.0121, slippage = 10%
  assert.ok(Math.abs(amm.avgExecPrice - 0.011) < 1e-12);
  assert.ok(Math.abs(amm.postSpotPrice - 0.0121) < 1e-12);
  assert.ok(Math.abs(amm.slippagePct - 10) < 1e-12);
  assert.ok(Math.abs(amm.alphaBurned - 1_000 / 0.011) < 1e-9);
  assert.equal(amm.postPoolTao, 11_000);

  const zeroAmm = estimateAmmBuybackImpact(0.01, 10_000, 0);
  assert.equal(zeroAmm.alphaBurned, 0);
  assert.equal(zeroAmm.postSpotPrice, 0.01);

  // V509 raw TAO linear solver
  const rawNeeded = solveBuybackTaoForFlowScore(-250, 10_000, 150, "v509-raw-tao");
  assert.equal(rawNeeded, 400);

  // V600 sqrt-pool quadratic solver round-trips exact score (both negative and positive targets)
  for (const targetScore of [-1.0, 0, 2.5, 12.0]) {
    const needed = solveBuybackTaoForFlowScore(-200, 10_000, targetScore, "v600-sqrt-pool");
    assert.ok(needed !== null && needed >= 0);
    const achieved = calculateFlowRankingScore(-200 + needed, 10_000 + needed, "v600-sqrt-pool");
    assert.ok(Math.abs(achieved - targetScore) < 1e-9, `expected score ${targetScore}, got ${achieved}`);
  }
});

test("analyzeBuybackBurnCurve matches exact V509 pipeline on Day 0, converts USD, and models diminishing returns", () => {
  const gateBar = deriveRankGateBar(SUBNETS, 48, 1);
  const flowOptions = {
    priceGateEnabled: true,
    flowGateEnabled: true,
    flowGateMidpoint: 48,
    flowGateTemperature: 50,
    maturityLambda: 1,
    flowRankMode: "v600-sqrt-pool",
  };

  const sn1 = SUBNETS.find((s) => s.netuid === 1);
  assert.ok(sn1);
  const sn1Curve = analyzeBuybackBurnCurve({
    subnets: SUBNETS,
    selectedNetuid: 1,
    gateBar,
    gateExponent: 3,
    taoUsdRate: TAO_USD,
    horizonDays: 180,
    priceMode: "flow-only",
    pnlBasis: "total-tao",
    selectedBuybackTao: 500,
    maxBuybackTao: 3000,
    flowOptions,
  });
  assert.ok(sn1Curve);

  // At X = 0, incremental gain and net gain must be identically 0.
  assert.equal(sn1Curve.points[0].buybackTao, 0);
  assert.equal(sn1Curve.points[0].cumulativeGainTao, 0);
  assert.equal(sn1Curve.points[0].netGainTao, 0);
  assert.equal(sn1Curve.points[0].netGainUsd, 0);

  // Day-0 share & rank must match brute-force calculateSubnetGatePassThrough to machine precision.
  const sn1Flow = resolveMaturedPrice(sn1, 1);
  const bruteSubnets = SUBNETS.map((sub) => sub.netuid === 1
    ? {
      ...sub,
      totalTao: sub.totalTao + 500,
      creditedFlowTao: sn1Flow.creditedTao + 500,
      pendingFlowFraction: (sn1Flow.pendingFraction * sub.totalTao) / (sub.totalTao + 500),
      flowFromReplay: false,
    }
    : sub);
  const brute = calculateSubnetGatePassThrough(bruteSubnets, gateBar, 3, 1, 0, flowOptions);
  assert.equal(sn1Curve.selectedPoint.day0FlowRank, brute.flowRank);
  assert.ok(Math.abs(sn1Curve.selectedPoint.day0EmissionShare - brute.emissionShare) < 1e-12);

  // USD conversion matches taoUsdRate exactly.
  assert.ok(Math.abs(sn1Curve.selectedPoint.buybackUsd - 500 * TAO_USD) < 1e-9);
  assert.ok(Math.abs(sn1Curve.selectedPoint.netGainUsd - sn1Curve.selectedPoint.netGainTao * TAO_USD) < 1e-9);

  // Diminishing returns: SN1 peaks at an interior optimum then turns net negative at 3000 TAO.
  assert.ok(sn1Curve.optimalPoint.buybackTao > 0 && sn1Curve.optimalPoint.buybackTao < 3000);
  assert.ok(sn1Curve.optimalPoint.netGainTao > 0);
  const tailPoint = sn1Curve.points.at(-1);
  assert.ok(tailPoint && tailPoint.netGainTao < 0, "oversized buyback should turn net negative after rank saturation");
  assert.ok(sn1Curve.breakEvenMaxTao !== null && sn1Curve.breakEvenMaxTao > sn1Curve.optimalPoint.buybackTao);

  // Timeline consistency: final day matches point netGainTao, and paybackDays sits within horizon.
  assert.equal(sn1Curve.selectedTimeline.length, 180);
  assert.ok(Math.abs(sn1Curve.selectedTimeline.at(-1).cumulativeNetGainTao - sn1Curve.selectedPoint.netGainTao) < 1e-9);
  assert.ok(sn1Curve.selectedPoint.paybackDays !== null && sn1Curve.selectedPoint.paybackDays > 0 && sn1Curve.selectedPoint.paybackDays < 180);

  // AMM + EMA mode stays exact 0 at X=0 and lifts total TAO gain at X=500 relative to flow-only.
  const sn1Amm = analyzeBuybackBurnCurve({
    subnets: SUBNETS,
    selectedNetuid: 1,
    gateBar,
    gateExponent: 3,
    taoUsdRate: TAO_USD,
    horizonDays: 180,
    priceMode: "amm-and-ema",
    pnlBasis: "total-tao",
    selectedBuybackTao: 500,
    maxBuybackTao: 3000,
    flowOptions,
  });
  assert.ok(sn1Amm);
  assert.equal(sn1Amm.points[0].netGainTao, 0);
  assert.ok(sn1Amm.selectedPoint.cumulativeTaoGain > sn1Curve.selectedPoint.cumulativeTaoGain);
  assert.ok(sn1Amm.selectedPoint.postSpotPrice > sn1.spotPrice);

  // Net-pressure basis on a young subnet (SN7, root_prop ~83%) reflects LP absorption vs total TAO.
  const sn7Total = analyzeBuybackBurnCurve({
    subnets: SUBNETS,
    selectedNetuid: 7,
    gateBar,
    gateExponent: 3,
    taoUsdRate: TAO_USD,
    horizonDays: 180,
    priceMode: "flow-only",
    pnlBasis: "total-tao",
    selectedBuybackTao: 200,
    flowOptions,
  });
  const sn7Pressure = analyzeBuybackBurnCurve({
    subnets: SUBNETS,
    selectedNetuid: 7,
    gateBar,
    gateExponent: 3,
    taoUsdRate: TAO_USD,
    horizonDays: 180,
    priceMode: "flow-only",
    pnlBasis: "net-pressure",
    selectedBuybackTao: 200,
    flowOptions,
  });
  assert.ok(sn7Total && sn7Pressure);
  assert.ok(
    sn7Pressure.selectedPoint.cumulativeGainTao <= sn7Total.selectedPoint.cumulativeGainTao + 1e-9,
    "young subnet LP cap absorption means net-pressure gain cannot exceed total TAO emission gain",
  );

  // Emission-disabled subnet yields exact -X net loss across all X and optimalX = 0.
  const disabledSubnets = SUBNETS.map((s) => s.netuid === 1 ? { ...s, emissionEnabled: false } : s);
  const disabledRes = analyzeBuybackBurnCurve({
    subnets: disabledSubnets,
    selectedNetuid: 1,
    gateBar,
    gateExponent: 3,
    taoUsdRate: TAO_USD,
    horizonDays: 90,
    selectedBuybackTao: 500,
    flowOptions,
  });
  assert.ok(disabledRes);
  assert.equal(disabledRes.optimalPoint.buybackTao, 0);
  assert.equal(disabledRes.selectedPoint.cumulativeGainTao, 0);
  assert.equal(disabledRes.selectedPoint.netGainTao, -500);
  assert.equal(disabledRes.selectedPoint.paybackDays, null);

  // applyInstantBuybackToSubnets leaves subnets untouched at 0 TAO and matches Day 0 of analyzeBuybackBurnCurve for X > 0.
  assert.equal(applyInstantBuybackToSubnets(SUBNETS, 1, 0), SUBNETS);
  const perturbedFlowOnly = applyInstantBuybackToSubnets(SUBNETS, 1, 500, { priceMode: "flow-only", maturityLambda: 1 });
  const perturbedSn1 = perturbedFlowOnly.find((s) => s.netuid === 1);
  assert.ok(perturbedSn1);
  assert.equal(perturbedSn1.spotPrice, sn1.spotPrice);
  assert.equal(perturbedSn1.totalTao, sn1.totalTao + 500);
  const perturbedPass = calculateSubnetGatePassThrough(perturbedFlowOnly, gateBar, 3, 1, 0, flowOptions);
  assert.equal(perturbedPass.flowRank, sn1Curve.selectedPoint.day0FlowRank);
  assert.ok(Math.abs(perturbedPass.emissionShare - sn1Curve.selectedPoint.day0EmissionShare) < 1e-12);
  // Peers remain unchanged
  assert.deepEqual(perturbedFlowOnly.find((s) => s.netuid === 51), SUBNETS.find((s) => s.netuid === 51));

  // In amm-and-ema mode, applyInstantBuybackToSubnets lifts spotPrice to postSpotPrice (unless applySpotPrice is false).
  const perturbedAmm = applyInstantBuybackToSubnets(SUBNETS, 1, 500, { priceMode: "amm-and-ema", maturityLambda: 1 });
  const ammSn1 = perturbedAmm.find((s) => s.netuid === 1);
  assert.ok(ammSn1 && Math.abs(ammSn1.spotPrice - sn1Amm.selectedPoint.postSpotPrice) < 1e-12);
  const perturbedAmmKeepSpot = applyInstantBuybackToSubnets(SUBNETS, 1, 500, {
    priceMode: "amm-and-ema",
    maturityLambda: 1,
    applySpotPrice: false,
  });
  assert.equal(perturbedAmmKeepSpot.find((s) => s.netuid === 1)?.spotPrice, sn1.spotPrice);
});

test("v603 FlowPriceLiquidityK pool-depth ramp scales Stage 1, preserves flash-buy resistance, and syncs with Tab 05 buybacks", () => {
  // Exact factor checks matching subnet_emissions.rs::effective_price_factor.
  assert.equal(calculateLiquidityRampFactor(0, 0), 1);
  assert.equal(calculateLiquidityRampFactor(1000, 0), 1);
  assert.equal(calculateLiquidityRampFactor(0, 1000), 0);
  assert.equal(calculateLiquidityRampFactor(1000, 1000), 0.5);
  assert.ok(Math.abs(calculateLiquidityRampFactor(9000, 1000) - 0.9) < 1e-12);

  // Flash-buy resistance when lambda = 1 and K = 1000:
  // adding equal delta to pool TAO and unmatured U leaves (tau - U) fixed while growing (tau + K).
  const beforeFlash = resolveMaturedPrice(
    { netuid: 10, emaPrice: 0.1, totalTao: 1000, creditedFlowTao: 0, pendingFlowFraction: 200 / 1000, flowFromReplay: false },
    1,
    null,
    1000,
  );
  const afterFlash = resolveMaturedPrice(
    { netuid: 10, emaPrice: 0.1, totalTao: 1500, creditedFlowTao: 0, pendingFlowFraction: 700 / 1500, flowFromReplay: false },
    1,
    null,
    1000,
  );
  // (1000 - 200)/(1000 + 1000) = 0.4 => 0.04; (1500 - 700)/(1500 + 1000) = 0.32 => 0.032
  assert.ok(Math.abs(beforeFlash.maturedPrice - 0.04) < 1e-12);
  assert.ok(Math.abs(afterFlash.maturedPrice - 0.032) < 1e-12);
  assert.ok(afterFlash.maturedPrice < beforeFlash.maturedPrice);

  // Shallow pools lose share to deep pools when K = 1000 vs K = 0.
  const shallow = {
    netuid: 1, name: "Shallow", spotPrice: 0.05, emaPrice: 0.05, totalTao: 500, totalAlpha: 100_000,
    rootProportion: 0.5, emissionEnabled: true, minerBurned: 0, emaFromReference: false,
    creditedFlowTao: 0, pendingFlowFraction: 0, flowFromReplay: false,
  };
  const deep = {
    netuid: 2, name: "Deep", spotPrice: 0.05, emaPrice: 0.05, totalTao: 20_000, totalAlpha: 100_000,
    rootProportion: 0.5, emissionEnabled: true, minerBurned: 0, emaFromReference: false,
    creditedFlowTao: 0, pendingFlowFraction: 0, flowFromReplay: false,
  };
  const pair = [shallow, deep];
  const shareNoK = calculateTaoShare(pair, 0, 3, 1, 0, { priceGateEnabled: false, flowGateEnabled: false, maturityLambda: 1, liquidityKTao: 0 });
  const shareWithK = calculateTaoShare(pair, 0, 3, 1, 0, { priceGateEnabled: false, flowGateEnabled: false, maturityLambda: 1, liquidityKTao: 1000 });
  assert.ok(Math.abs(shareNoK - 0.5) < 1e-12);
  // Shallow factor = 500/1500 = 1/3; Deep factor = 20000/21000 = 20/21.
  const expectedShallowShare = (1 / 3) / (1 / 3 + 20 / 21);
  assert.ok(Math.abs(shareWithK - expectedShallowShare) < 1e-12);

  // Tab 05 buyback-and-burn with K = 1000 matches brute-force Day 0 pipeline to machine precision,
  // and lifts Stage-1 liquidityFactor because burning increases pool depth without adding U.
  const kGateBar = deriveRankGateBar(SUBNETS, 48, 1, 1000);
  const kFlowOpts = {
    priceGateEnabled: true,
    flowGateEnabled: true,
    flowGateMidpoint: 48,
    flowGateTemperature: 50,
    maturityLambda: 1,
    liquidityKTao: 1000,
    flowRankMode: "v600-sqrt-pool",
  };
  const sn7 = SUBNETS.find((s) => s.netuid === 7);
  assert.ok(sn7);
  const curveWithK = analyzeBuybackBurnCurve({
    subnets: SUBNETS,
    selectedNetuid: 7,
    gateBar: kGateBar,
    gateExponent: 3,
    taoUsdRate: TAO_USD,
    horizonDays: 90,
    priceMode: "flow-only",
    pnlBasis: "total-tao",
    selectedBuybackTao: 500,
    maxBuybackTao: 2000,
    flowOptions: kFlowOpts,
  });
  assert.ok(curveWithK);
  assert.equal(curveWithK.liquidityKTao, 1000);
  const perturbed = applyInstantBuybackToSubnets(SUBNETS, 7, 500, { priceMode: "flow-only", maturityLambda: 1 });
  const bruteDay0 = calculateSubnetGatePassThrough(perturbed, kGateBar, 3, 7, 0, kFlowOpts);
  assert.equal(curveWithK.selectedPoint.day0FlowRank, bruteDay0.flowRank);
  assert.ok(Math.abs(curveWithK.selectedPoint.day0EmissionShare - bruteDay0.emissionShare) < 1e-12);
  assert.ok(
    bruteDay0.liquidityFactor > calculateLiquidityRampFactor(sn7.totalTao, 1000),
    "burning X TAO lifts pool depth without adding unmatured U, raising liquidityFactor",
  );
});

test("resolveLiveFlowGateState auto-switches to live V600 Gated Flow when on-chain FlowGateEnabled flips true", () => {
  // Pre-activation: Finney has FlowGateEnabled = false, live mode runs Price Gate only with live lambda & K.
  const preLive = resolveLiveFlowGateState({
    liveFlowGateEnabled: false,
    liveFlowGateTemperature: 50,
    liveMaturityLambda: 1,
    liveLiquidityKTao: 1000,
    flowGateOverride: null,
    temperatureOverride: null,
    maturityLambdaOverride: null,
    liquidityKTaoOverride: null,
    buybackActive: false,
  });
  assert.equal(preLive.mode, "live-price-gate");
  assert.equal(preLive.effectiveFlowGateEnabled, false);
  assert.equal(preLive.activeMaturityLambda, 1);
  assert.equal(preLive.activeLiquidityKTao, 1000);

  // User clicks Preview V600 Flow Gate before activation.
  const prePreview = resolveLiveFlowGateState({
    liveFlowGateEnabled: false,
    liveFlowGateTemperature: 50,
    liveMaturityLambda: 1,
    liveLiquidityKTao: 1000,
    flowGateOverride: true,
    temperatureOverride: 24.59,
    maturityLambdaOverride: null,
    liquidityKTaoOverride: null,
    buybackActive: false,
  });
  assert.equal(prePreview.mode, "preview-flow-gate");
  assert.equal(prePreview.effectiveFlowGateEnabled, true);
  assert.equal(prePreview.activeTemperature, 24.59);

  // Post-activation: Finney flips FlowGateEnabled = true (and e.g. T = 24.59).
  // Default live state (flowGateOverride = null) immediately promotes V600 Gated Flow to the main calculation.
  const postLive = resolveLiveFlowGateState({
    liveFlowGateEnabled: true,
    liveFlowGateTemperature: 24.59,
    liveMaturityLambda: 1,
    liveLiquidityKTao: 1000,
    flowGateOverride: null,
    temperatureOverride: null,
    maturityLambdaOverride: null,
    liquidityKTaoOverride: null,
    buybackActive: false,
  });
  assert.equal(postLive.mode, "live-flow-gate");
  assert.equal(postLive.isFollowingLive, true);
  assert.equal(postLive.effectiveFlowGateEnabled, true);
  assert.equal(postLive.activeTemperature, 24.59);

  // If user had preview open when Finney flipped true, override normalizes back to live-flow-gate.
  const postFromPreview = resolveLiveFlowGateState({
    liveFlowGateEnabled: true,
    liveFlowGateTemperature: 50,
    liveMaturityLambda: 1,
    liveLiquidityKTao: 1000,
    flowGateOverride: true,
    temperatureOverride: null,
    maturityLambdaOverride: null,
    liquidityKTaoOverride: null,
    buybackActive: false,
  });
  assert.equal(postFromPreview.mode, "live-flow-gate");
  assert.equal(postFromPreview.isFollowingLive, true);

  // Post-activation comparison toggle: Compare Price Gate only.
  const postComparePrice = resolveLiveFlowGateState({
    liveFlowGateEnabled: true,
    liveFlowGateTemperature: 50,
    liveMaturityLambda: 1,
    liveLiquidityKTao: 1000,
    flowGateOverride: false,
    temperatureOverride: 9.07,
    maturityLambdaOverride: 0.5,
    liquidityKTaoOverride: 2500,
    buybackActive: false,
  });
  assert.equal(postComparePrice.mode, "compare-price-gate");
  assert.equal(postComparePrice.effectiveFlowGateEnabled, false);
  assert.equal(postComparePrice.activeMaturityLambda, 1);
  assert.equal(postComparePrice.activeLiquidityKTao, 1000);

  // Tab 05 buyback override always forces Flow Gate on.
  const buyback = resolveLiveFlowGateState({
    liveFlowGateEnabled: false,
    liveFlowGateTemperature: 50,
    liveMaturityLambda: 1,
    liveLiquidityKTao: 1000,
    flowGateOverride: null,
    temperatureOverride: null,
    maturityLambdaOverride: null,
    liquidityKTaoOverride: null,
    buybackActive: true,
  });
  assert.equal(buyback.mode, "buyback-override");
  assert.equal(buyback.effectiveFlowGateEnabled, true);
});
