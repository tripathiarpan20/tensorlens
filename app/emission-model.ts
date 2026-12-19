import {
  FLOW_GATE_DEFAULT_MIDPOINT,
  FLOW_GATE_DEFAULT_TEMPERATURE,
  MINER_FRACTION,
  V509_FLOW_REPLAY,
  type SubnetPoint,
} from "./emission-data.ts";

export type EmissionWeightSlot = "burn" | "recycle" | "owner" | "validator" | "miner" | "gamma";

export type EmissionWeights = {
  burn: number;
  recycle: number;
  owner: number;
  validator: number;
  miner: number;
  gamma: number;
};

export type SubnetEmissionWeightFields = {
  ownerShare?: number;
  validatorShare?: number;
  burnShare?: number;
  recycleShare?: number;
  gammaShare?: number;
};

export type ModeledSubnetPoint = SubnetPoint & SubnetEmissionWeightFields;

export const DEFAULT_EMISSION_WEIGHTS: EmissionWeights = {
  burn: 0,
  recycle: 0,
  owner: 0.18,
  validator: 0.41,
  miner: 0.41,
  gamma: 0,
};

export const EMISSION_WEIGHT_LIMITS = {
  // Release 505 lifted the pre-v505 33% combined burn+recycle cap and 33% miner floor.
  // Effective ceilings are bounded only by owner/validator floors and the sum-to-1 rule.
  maxBurnRecycle: 1,
  legacyPre505MaxBurnRecycle: 0.33,
  minOwner: 0,
  leasedMinOwner: 0.18,
  maxOwner: 0.33,
  maxValidator: 0.50,
  minMiner: 0,
  legacyPre505MinMiner: 0.33,
  maxGammaPerTarget: 0.10,
  maxGammaTargets: 16,
  defaultValidatorShare: 0.41,
  validatorRootEpsilon: 0.001,
} as const;

export function resolveMinerShare(
  minerShare: number | null | undefined,
  fallback = MINER_FRACTION,
) {
  if (typeof minerShare !== "number" || !Number.isFinite(minerShare)) return fallback;
  return Math.min(1, Math.max(0, minerShare));
}

export function resolveGammaShare(
  gammaShare: number | null | undefined,
  fallback = 0,
) {
  if (typeof gammaShare !== "number" || !Number.isFinite(gammaShare)) return fallback;
  return Math.min(1, Math.max(0, gammaShare));
}

export function calculateRootBaselineShare(rootProportion: number) {
  const safeRootProp = Math.min(1, Math.max(0, Number.isFinite(rootProportion) ? rootProportion : 0));
  return EMISSION_WEIGHT_LIMITS.defaultValidatorShare * safeRootProp;
}

export function getValidatorFloor(rootProportion: number) {
  const baseline = calculateRootBaselineShare(rootProportion);
  if (baseline <= 0) return EMISSION_WEIGHT_LIMITS.validatorRootEpsilon;
  // Chain requires V strictly > r (ValidatorEmissionTooLowToPreserveRoot).
  return Math.min(
    EMISSION_WEIGHT_LIMITS.maxValidator,
    Math.ceil((baseline + 1e-6) * 1000) / 1000 + EMISSION_WEIGHT_LIMITS.validatorRootEpsilon,
  );
}

export function getEmissionWeightBounds(
  rootProportion: number,
  weights: EmissionWeights,
  leased = false,
) {
  const rootBaselineShare = calculateRootBaselineShare(rootProportion);
  const validatorMin = Math.min(EMISSION_WEIGHT_LIMITS.maxValidator, getValidatorFloor(rootProportion));
  const ownerMin = leased ? EMISSION_WEIGHT_LIMITS.leasedMinOwner : EMISSION_WEIGHT_LIMITS.minOwner;
  const minerMin = EMISSION_WEIGHT_LIMITS.minMiner;
  const ownerMax = Math.min(EMISSION_WEIGHT_LIMITS.maxOwner, Math.max(ownerMin, 1 - minerMin - validatorMin));
  const validatorMax = Math.min(EMISSION_WEIGHT_LIMITS.maxValidator, Math.max(validatorMin, 1 - minerMin - ownerMin));
  const maxBurnRecycleTotal = Math.min(
    EMISSION_WEIGHT_LIMITS.maxBurnRecycle,
    Math.max(0, 1 - minerMin - ownerMin - validatorMin),
  );
  const burnMax = Math.max(0, Math.min(maxBurnRecycleTotal, maxBurnRecycleTotal - weights.recycle));
  const recycleMax = Math.max(0, Math.min(maxBurnRecycleTotal, maxBurnRecycleTotal - weights.burn));
  const minerMax = Math.max(minerMin, 1 - ownerMin - validatorMin);
  const gammaMax = Math.max(0, 1 - minerMin - ownerMin - validatorMin);

  return {
    rootBaselineShare,
    gamma: { min: 0, max: gammaMax, perTargetMax: EMISSION_WEIGHT_LIMITS.maxGammaPerTarget },
    burn: { min: 0, max: burnMax, combinedMax: maxBurnRecycleTotal },
    recycle: { min: 0, max: recycleMax, combinedMax: maxBurnRecycleTotal },
    owner: { min: ownerMin, max: ownerMax },
    validator: { min: validatorMin, max: validatorMax },
    miner: { min: minerMin, max: minerMax },
  };
}

export function validateEmissionWeights(
  weights: EmissionWeights,
  rootProportion: number,
  leased = false,
) {
  const errors: string[] = [];
  const rootBaselineShare = calculateRootBaselineShare(rootProportion);
  const ownerMin = leased ? EMISSION_WEIGHT_LIMITS.leasedMinOwner : EMISSION_WEIGHT_LIMITS.minOwner;
  const eps = 1e-4;

  if (weights.burn < -eps || weights.recycle < -eps) {
    errors.push("Burn and recycle slots cannot be negative.");
  }
  if (weights.gamma < -eps) {
    errors.push("Gamma slot cannot be negative.");
  }
  if (weights.owner < ownerMin - eps) {
    errors.push(leased ? "Owner slot on a leased subnet must be at least 18%." : "Owner slot cannot be negative.");
  }
  if (weights.owner > EMISSION_WEIGHT_LIMITS.maxOwner + eps) {
    errors.push("Owner slot exceeds the 33% chain cap.");
  }
  if (weights.validator > EMISSION_WEIGHT_LIMITS.maxValidator + eps) {
    errors.push("Validator slot exceeds the 50% chain cap.");
  }
  if (rootBaselineShare > 0 && weights.validator <= rootBaselineShare) {
    errors.push(
      `Validator slot must stay strictly above root's ${(rootBaselineShare * 100).toFixed(2)}% baseline share (ValidatorEmissionTooLowToPreserveRoot).`,
    );
  } else if (weights.validator <= 0) {
    errors.push("Validator slot must be positive.");
  }
  if (weights.miner < EMISSION_WEIGHT_LIMITS.minMiner - eps) {
    errors.push("Miner slot cannot be negative.");
  }
  const sum = weights.burn + weights.recycle + weights.owner + weights.validator + weights.miner + weights.gamma;
  if (Math.abs(sum - 1) > 1e-3) {
    errors.push(`All slots plus gamma must sum to 100% (currently ${(sum * 100).toFixed(2)}%).`);
  }

  const rootShare = Math.min(Math.max(0, weights.validator), rootBaselineShare);
  const alphaValidatorShare = Math.max(0, weights.validator - rootShare);
  const minGammaTargets = weights.gamma > eps
    ? Math.ceil((weights.gamma - 1e-6) / EMISSION_WEIGHT_LIMITS.maxGammaPerTarget)
    : 0;

  return {
    valid: errors.length === 0,
    errors,
    rootBaselineShare,
    rootShare,
    alphaValidatorShare,
    minGammaTargets,
    sum,
  };
}

function clamp(value: number, min: number, max: number) {
  return Math.min(max, Math.max(min, value));
}

function distributeDelta(
  next: EmissionWeights,
  slots: EmissionWeightSlot[],
  deltaToApply: number,
  mins: Record<EmissionWeightSlot, number>,
  maxs: Record<EmissionWeightSlot, number>,
) {
  let remaining = deltaToApply;
  for (let pass = 0; pass < 6 && Math.abs(remaining) > 1e-12; pass++) {
    const candidates = slots.filter((slot) => remaining > 0
      ? next[slot] < maxs[slot] - 1e-12
      : next[slot] > mins[slot] + 1e-12);
    if (!candidates.length) break;
    const weights = candidates.map((slot) => {
      const slack = remaining > 0 ? maxs[slot] - next[slot] : next[slot] - mins[slot];
      return next[slot] > 1e-9 ? next[slot] : slack;
    });
    const totalWeight = weights.reduce((sum, w) => sum + w, 0);
    if (totalWeight <= 0) break;
    let moved = 0;
    candidates.forEach((slot, index) => {
      const share = remaining * (weights[index] / totalWeight);
      const updated = clamp(next[slot] + share, mins[slot], maxs[slot]);
      moved += updated - next[slot];
      next[slot] = updated;
    });
    remaining -= moved;
    if (Math.abs(moved) <= 1e-12) break;
  }
  return remaining;
}

export function setEmissionWeightSlot(
  current: EmissionWeights,
  slot: EmissionWeightSlot,
  targetValue: number,
  rootProportion: number,
  leased = false,
  lockedSlots: Iterable<EmissionWeightSlot> = [],
): EmissionWeights {
  const locked = new Set(lockedSlots);
  locked.delete(slot);

  const next: EmissionWeights = { ...current };
  const validatorMin = getValidatorFloor(rootProportion);
  const ownerMin = leased ? EMISSION_WEIGHT_LIMITS.leasedMinOwner : EMISSION_WEIGHT_LIMITS.minOwner;
  const minerMin = EMISSION_WEIGHT_LIMITS.minMiner;
  const maxBurnRecycle = Math.min(
    EMISSION_WEIGHT_LIMITS.maxBurnRecycle,
    Math.max(0, 1 - minerMin - ownerMin - validatorMin),
  );
  const gammaMax = Math.max(0, 1 - minerMin - ownerMin - validatorMin);

  const mins: Record<EmissionWeightSlot, number> = {
    burn: 0,
    recycle: 0,
    owner: ownerMin,
    validator: validatorMin,
    miner: minerMin,
    gamma: 0,
  };
  const maxs: Record<EmissionWeightSlot, number> = {
    burn: maxBurnRecycle,
    recycle: maxBurnRecycle,
    owner: Math.min(EMISSION_WEIGHT_LIMITS.maxOwner, Math.max(ownerMin, 1 - minerMin - validatorMin)),
    validator: Math.min(EMISSION_WEIGHT_LIMITS.maxValidator, Math.max(validatorMin, 1 - minerMin - ownerMin)),
    miner: Math.max(minerMin, 1 - ownerMin - validatorMin),
    gamma: gammaMax,
  };

  for (const key of locked) {
    mins[key] = next[key];
    maxs[key] = next[key];
  }

  // Respect locked burn/recycle sibling cap before setting target slot.
  if (slot === "burn" && locked.has("recycle")) {
    maxs.burn = Math.max(0, Math.min(maxs.burn, maxBurnRecycle - next.recycle));
  } else if (slot === "recycle" && locked.has("burn")) {
    maxs.recycle = Math.max(0, Math.min(maxs.recycle, maxBurnRecycle - next.burn));
  }

  const desired = clamp(Number.isFinite(targetValue) ? targetValue : next[slot], mins[slot], maxs[slot]);
  next[slot] = desired;

  if (slot === "burn" && !locked.has("recycle") && next.burn + next.recycle > maxBurnRecycle) {
    next.recycle = Math.max(0, maxBurnRecycle - next.burn);
  } else if (slot === "recycle" && !locked.has("burn") && next.burn + next.recycle > maxBurnRecycle) {
    next.burn = Math.max(0, maxBurnRecycle - next.recycle);
  }

  for (const key of ["burn", "recycle", "owner", "validator", "miner", "gamma"] as EmissionWeightSlot[]) {
    if (key !== slot && !locked.has(key)) next[key] = clamp(next[key], mins[key], maxs[key]);
  }
  if (next.burn + next.recycle > maxBurnRecycle) {
    let excess = next.burn + next.recycle - maxBurnRecycle;
    if (slot !== "burn" && !locked.has("burn")) {
      const take = Math.min(next.burn, excess);
      next.burn -= take;
      excess -= take;
    }
    if (slot !== "recycle" && !locked.has("recycle") && excess > 0) {
      const take = Math.min(next.recycle, excess);
      next.recycle -= take;
    }
  }

  const currentSum = next.burn + next.recycle + next.owner + next.validator + next.miner + next.gamma;
  let residual = 1 - currentSum;

  const coreOthers = (["owner", "validator", "miner"] as EmissionWeightSlot[]).filter(
    (key) => key !== slot && !locked.has(key),
  );
  const burnRecycleOthers = (["burn", "recycle"] as EmissionWeightSlot[]).filter(
    (key) => key !== slot && !locked.has(key),
  );
  const gammaOther = slot !== "gamma" && !locked.has("gamma")
    ? (["gamma"] as EmissionWeightSlot[])
    : [];

  if (residual < 0) {
    residual = distributeDelta(next, burnRecycleOthers, residual, mins, maxs);
    residual = distributeDelta(next, coreOthers, residual, mins, maxs);
    residual = distributeDelta(next, gammaOther, residual, mins, maxs);
  } else if (residual > 0) {
    residual = distributeDelta(next, coreOthers, residual, mins, maxs);
    if (residual > 1e-12 && burnRecycleOthers.length) {
      const burnRecycleRoom = Math.max(0, maxBurnRecycle - (next.burn + next.recycle));
      if (burnRecycleRoom > 1e-12) {
        const dynamicMaxs: Record<EmissionWeightSlot, number> = {
          ...maxs,
          burn: Math.min(maxs.burn, next.burn + burnRecycleRoom),
          recycle: Math.min(maxs.recycle, next.recycle + burnRecycleRoom),
        };
        const applied = Math.min(residual, burnRecycleRoom);
        const leftover = distributeDelta(next, burnRecycleOthers, applied, mins, dynamicMaxs);
        residual -= applied - leftover;
      }
    }
    if (residual > 1e-12 && gammaOther.length) {
      residual = distributeDelta(next, gammaOther, residual, mins, maxs);
    }
  }

  if (Math.abs(residual) > 1e-12) {
    next[slot] = clamp(next[slot] + residual, mins[slot], maxs[slot]);
  }

  return next;
}

export function resolveSubnetEmissionWeights(subnet: ModeledSubnetPoint): EmissionWeights {
  const hasFullLiveWeights = typeof subnet.ownerShare === "number"
    && typeof subnet.validatorShare === "number"
    && typeof subnet.minerShare === "number";
  if (hasFullLiveWeights) {
    return {
      burn: clamp(subnet.burnShare ?? 0, 0, 1),
      recycle: clamp(subnet.recycleShare ?? 0, 0, 1),
      owner: clamp(subnet.ownerShare!, 0, 1),
      validator: clamp(subnet.validatorShare!, 0, 1),
      miner: clamp(subnet.minerShare!, 0, 1),
      gamma: clamp(subnet.gammaShare ?? 0, 0, 1),
    };
  }
  const minerShare = resolveMinerShare(subnet.minerShare, MINER_FRACTION);
  if (Math.abs(minerShare - DEFAULT_EMISSION_WEIGHTS.miner) < 1e-4) {
    return { ...DEFAULT_EMISSION_WEIGHTS };
  }
  return setEmissionWeightSlot(DEFAULT_EMISSION_WEIGHTS, "miner", minerShare, subnet.rootProportion, false);
}

export type EmissionWeightPreset = "reference" | "historical" | "min-miner" | "max-burn" | "gamma-10";

export function buildEmissionWeightPreset(
  preset: EmissionWeightPreset,
  reference: EmissionWeights,
  rootProportion: number,
  leased = false,
): EmissionWeights {
  if (preset === "reference") {
    return leased && reference.owner < EMISSION_WEIGHT_LIMITS.leasedMinOwner
      ? setEmissionWeightSlot(reference, "owner", EMISSION_WEIGHT_LIMITS.leasedMinOwner, rootProportion, true)
      : { ...reference };
  }
  const validatorMin = getValidatorFloor(rootProportion);
  const ownerMin = leased ? EMISSION_WEIGHT_LIMITS.leasedMinOwner : EMISSION_WEIGHT_LIMITS.minOwner;

  if (preset === "historical") {
    const base: EmissionWeights = {
      burn: 0,
      recycle: 0,
      owner: 0.18,
      validator: 0.41,
      miner: 0.41,
      gamma: 0,
    };
    return setEmissionWeightSlot(base, "validator", Math.max(base.validator, validatorMin), rootProportion, leased);
  }

  if (preset === "min-miner") {
    return setEmissionWeightSlot(
      reference,
      "miner",
      EMISSION_WEIGHT_LIMITS.minMiner,
      rootProportion,
      leased,
      reference.recycle === 0 ? ["recycle"] : [],
    );
  }

  if (preset === "gamma-10") {
    return setEmissionWeightSlot(reference, "gamma", EMISSION_WEIGHT_LIMITS.maxGammaPerTarget, rootProportion, leased);
  }

  const gamma = clamp(reference.gamma, 0, Math.max(0, 1 - EMISSION_WEIGHT_LIMITS.minMiner - ownerMin - validatorMin));
  const budget = Math.max(0, 1 - gamma);
  const miner = Math.min(EMISSION_WEIGHT_LIMITS.minMiner, budget);
  const maxBurn = Math.min(
    EMISSION_WEIGHT_LIMITS.maxBurnRecycle,
    Math.max(0, budget - miner - ownerMin - validatorMin),
  );
  const remaining = Math.max(0, budget - miner - maxBurn);
  const validator = clamp(remaining - ownerMin, validatorMin, EMISSION_WEIGHT_LIMITS.maxValidator);
  const owner = clamp(remaining - validator, ownerMin, EMISSION_WEIGHT_LIMITS.maxOwner);
  const adjustedBurn = Math.max(0, budget - miner - validator - owner);
  return {
    burn: adjustedBurn,
    recycle: 0,
    owner,
    validator,
    miner,
    gamma,
  };
}

export function calculateEmissionSplitBreakdown(
  alphaEmission: number,
  spotPrice: number,
  taoUsdRate: number,
  weights: EmissionWeights,
  incentiveBurn: number,
  rootProportion: number,
  blocksPerDay = 7200,
) {
  const safeAlphaDay = Math.max(0, alphaEmission) * blocksPerDay;
  const safePrice = Math.max(0, spotPrice);
  const safeUsd = Math.max(0, taoUsdRate);
  const safeBurn = clamp(incentiveBurn, 0, 1);
  const totalTaoPerDay = safeAlphaDay * safePrice;

  const rootBaselineShare = calculateRootBaselineShare(rootProportion);
  const rootShare = Math.min(Math.max(0, weights.validator), rootBaselineShare);
  const alphaValidatorShare = Math.max(0, weights.validator - rootShare);

  const ownerTaoPerDay = totalTaoPerDay * Math.max(0, weights.owner);
  const validatorTotalTaoPerDay = totalTaoPerDay * Math.max(0, weights.validator);
  const rootStakerTaoPerDay = totalTaoPerDay * rootShare;
  const alphaValidatorTaoPerDay = totalTaoPerDay * alphaValidatorShare;
  const minerGrossTaoPerDay = totalTaoPerDay * Math.max(0, weights.miner);
  const minerPostBurnTaoPerDay = minerGrossTaoPerDay * (1 - safeBurn);
  const burnSlotTaoPerDay = totalTaoPerDay * Math.max(0, weights.burn);
  const recycleSlotTaoPerDay = totalTaoPerDay * Math.max(0, weights.recycle);
  const gammaSlotTaoPerDay = totalTaoPerDay * Math.max(0, weights.gamma);
  const totalProtocolSellTaoPerDay = minerPostBurnTaoPerDay + gammaSlotTaoPerDay;

  return {
    totalTaoPerDay,
    totalUsdPerDay: totalTaoPerDay * safeUsd,
    ownerTaoPerDay,
    ownerUsdPerDay: ownerTaoPerDay * safeUsd,
    validatorTotalTaoPerDay,
    validatorTotalUsdPerDay: validatorTotalTaoPerDay * safeUsd,
    rootBaselineShare,
    rootShare,
    alphaValidatorShare,
    rootStakerTaoPerDay,
    rootStakerUsdPerDay: rootStakerTaoPerDay * safeUsd,
    alphaValidatorTaoPerDay,
    alphaValidatorUsdPerDay: alphaValidatorTaoPerDay * safeUsd,
    minerGrossTaoPerDay,
    minerPostBurnTaoPerDay,
    minerPostBurnUsdPerDay: minerPostBurnTaoPerDay * safeUsd,
    burnSlotTaoPerDay,
    recycleSlotTaoPerDay,
    gammaSlotTaoPerDay,
    gammaSlotUsdPerDay: gammaSlotTaoPerDay * safeUsd,
    totalProtocolSellTaoPerDay,
    totalProtocolSellUsdPerDay: totalProtocolSellTaoPerDay * safeUsd,
  };
}

export type AlphaPriceEmaMode = "fixed" | "scale" | "converge";

// An explicit sensitivity assumption, not a forecast of EMA convergence.
export function applyAlphaPriceScenario(
  subnets: SubnetPoint[],
  netuid: number,
  targetPrice: number | null,
  scaleEma: boolean | AlphaPriceEmaMode = false,
) {
  if (targetPrice === null || !Number.isFinite(targetPrice) || targetPrice < 1e-9) return subnets;
  const mode: AlphaPriceEmaMode = scaleEma === true
    ? "scale"
    : scaleEma === false
      ? "fixed"
      : scaleEma;
  return subnets.map((subnet) => subnet.netuid === netuid ? {
    ...subnet,
    spotPrice: targetPrice,
    emaPrice: mode === "converge"
      ? Math.min(targetPrice, 1)
      : mode === "scale" && subnet.spotPrice > 0
        ? subnet.emaPrice * (targetPrice / subnet.spotPrice)
        : subnet.emaPrice,
  } : subnet);
}

export function calculateGrossAllocationGapUsd(
  taoAllocationUsd: number,
  minerLiquidationUsd: number,
) {
  return taoAllocationUsd - minerLiquidationUsd;
}

export function calculateEmissionRouting(
  taoAllocation: number,
  spotPrice: number,
  rootProportion: number,
  alphaEmission: number,
) {
  const safeTaoAllocation = Math.max(0, taoAllocation);
  const safeSpotPrice = Math.max(spotPrice, 1e-9);
  const alphaTarget = safeTaoAllocation / safeSpotPrice;
  const alphaCap = Math.max(0, rootProportion) * Math.max(0, alphaEmission);
  const alphaIn = Math.min(alphaTarget, alphaCap);
  const liquidityTao = Math.min(safeTaoAllocation, alphaIn * safeSpotPrice);

  return {
    alphaTarget,
    alphaCap,
    alphaIn,
    liquidityTao,
    chainBuyTao: Math.max(0, safeTaoAllocation - liquidityTao),
  };
}

export function estimateLpCeilingAndMaturity(
  taoPerBlock: number,
  spotPrice: number,
  rootProportion: number,
  alphaEmission: number,
  blocksPerDay = 7200,
  matureRootProportion = 0.133,
) {
  const safeSpot = Math.max(spotPrice, 1e-9);
  const safeAlpha = Math.max(0, alphaEmission);
  const safeRoot = Math.min(1, Math.max(0, rootProportion));
  const current = calculateEmissionRouting(taoPerBlock, safeSpot, safeRoot, safeAlpha);
  const maxLpTaoPerDay = safeRoot * safeAlpha * safeSpot * blocksPerDay;
  const isYoungSlot = safeRoot > matureRootProportion + 0.05;
  const targetRoot = Math.min(safeRoot, matureRootProportion);
  const mature = calculateEmissionRouting(taoPerBlock, safeSpot, targetRoot, safeAlpha);

  return {
    maxLpTaoPerDay,
    isYoungSlot,
    matureRootProportion: targetRoot,
    matureMaxLpTaoPerDay: targetRoot * safeAlpha * safeSpot * blocksPerDay,
    matureLpTaoPerDay: mature.liquidityTao * blocksPerDay,
    matureChainBuyTaoPerDay: mature.chainBuyTao * blocksPerDay,
    chainBuyGainTaoPerDay: Math.max(0, (mature.chainBuyTao - current.chainBuyTao) * blocksPerDay),
  };
}

export function calculateMinerLiquidation(
  alphaEmission: number,
  minerFraction: number,
  minerBurn: number,
  spotPrice: number,
) {
  const minerAlpha = Math.max(0, alphaEmission)
    * Math.min(1, Math.max(0, minerFraction))
    * (1 - Math.min(1, Math.max(0, minerBurn)));

  return {
    minerAlpha,
    minerTao: minerAlpha * Math.max(0, spotPrice),
  };
}

// Protocol-enforced outgoing Gamma emission sell: at epoch, the chain sells
// `alpha_out * gamma_share` on the paying subnet's AMM for TAO to buy & burn target alpha.
export function calculateGammaEmissionSell(
  alphaEmission: number,
  gammaFraction: number,
  spotPrice: number,
) {
  const gammaAlpha = Math.max(0, alphaEmission) * resolveGammaShare(gammaFraction, 0);

  return {
    gammaAlpha,
    gammaTao: gammaAlpha * Math.max(0, spotPrice),
  };
}

export function alphaEmissionRate(totalAlpha: number) {
  let rate = 1;
  let threshold = 10_500_000;
  while (totalAlpha >= threshold && rate > 1 / 1024) {
    rate /= 2;
    threshold = 21_000_000 - (21_000_000 - threshold) / 2;
  }
  return rate;
}

export type FlowRankMode = "v600-sqrt-pool" | "v509-raw-tao";

export type FlowGateOptions = {
  priceGateEnabled?: boolean;
  flowGateEnabled?: boolean;
  flowGateMidpoint?: number;
  flowGateTemperature?: number;
  maturityLambda?: number;
  flowRankMode?: FlowRankMode;
  selectedFlowRankOverride?: number | null;
  selectedPendingFractionOverride?: number | null;
};

export const FLOW_DECAY_DAYS = 60;
export const FLOW_MATURITY_DAYS = 30;
export const DEFAULT_FLOW_GATE_TEMPERATURE = FLOW_GATE_DEFAULT_TEMPERATURE;
export const DEFAULT_FLOW_GATE_MIDPOINT = FLOW_GATE_DEFAULT_MIDPOINT;

export function resolveSubnetFlowInputs(
  subnet: Pick<SubnetPoint, "netuid" | "creditedFlowTao" | "pendingFlowFraction" | "flowFromReplay">,
) {
  const replay = V509_FLOW_REPLAY[subnet.netuid];
  const hasExplicitCredited = typeof subnet.creditedFlowTao === "number" && Number.isFinite(subnet.creditedFlowTao);
  const hasExplicitPending = typeof subnet.pendingFlowFraction === "number" && Number.isFinite(subnet.pendingFlowFraction);
  const creditedTao = hasExplicitCredited ? subnet.creditedFlowTao! : (replay?.creditedTao ?? 0);
  const pendingFraction = clamp(
    hasExplicitPending ? subnet.pendingFlowFraction! : (replay?.pendingFraction ?? 0),
    0,
    1,
  );
  const flowFromReplay = typeof subnet.flowFromReplay === "boolean"
    ? subnet.flowFromReplay
    : (!hasExplicitCredited && !hasExplicitPending && Boolean(replay));
  return { creditedTao, pendingFraction, flowFromReplay };
}

export function resolveMaturedPrice(
  subnet: Pick<SubnetPoint, "netuid" | "emaPrice" | "creditedFlowTao" | "pendingFlowFraction" | "flowFromReplay">,
  maturityLambda = 0,
  pendingFractionOverride?: number | null,
) {
  const movingPrice = Math.max(0, Number.isFinite(subnet.emaPrice) ? subnet.emaPrice : 0);
  const lambda = clamp(Number.isFinite(maturityLambda) ? maturityLambda : 0, 0, 1);
  const flow = resolveSubnetFlowInputs(subnet);
  const pendingFraction = typeof pendingFractionOverride === "number" && Number.isFinite(pendingFractionOverride)
    ? clamp(pendingFractionOverride, 0, 1)
    : flow.pendingFraction;
  const maturedPrice = lambda > 0
    ? movingPrice * Math.max(0, 1 - lambda * pendingFraction)
    : movingPrice;
  return {
    movingPrice,
    pendingFraction,
    maturedPrice,
    creditedTao: flow.creditedTao,
    flowFromReplay: flow.flowFromReplay,
  };
}

export function calculateFlowRankingScore(
  creditedTao: number,
  poolTao: number,
  mode: FlowRankMode = "v600-sqrt-pool",
) {
  const safeFlow = Number.isFinite(creditedTao) ? creditedTao : 0;
  if (mode === "v509-raw-tao") return safeFlow;
  const safePool = Number.isFinite(poolTao) ? poolTao : 0;
  if (safePool <= 0) {
    if (safeFlow > 0) return Number.POSITIVE_INFINITY;
    if (safeFlow < 0) return Number.NEGATIVE_INFINITY;
    return 0;
  }
  return safeFlow / Math.sqrt(safePool);
}

export function calculateFlowGatePassThrough(
  flowRank: number,
  midpoint = DEFAULT_FLOW_GATE_MIDPOINT,
  temperature = DEFAULT_FLOW_GATE_TEMPERATURE,
) {
  const safeTemp = Math.max(0.1, Number.isFinite(temperature) ? temperature : DEFAULT_FLOW_GATE_TEMPERATURE);
  const safeMidpoint = Math.max(1, Number.isFinite(midpoint) ? midpoint : DEFAULT_FLOW_GATE_MIDPOINT);
  const exponent = (flowRank - safeMidpoint) / safeTemp;
  if (exponent > 60) return 0;
  if (exponent < -60) return 1;
  return 1 / (1 + Math.exp(exponent));
}

// Release 509 credited-flow curve for a single ordinary purchase after t days
// (60-day decay clock FlowDecayRate = 432,000 blocks, 30-day maturity FlowMaturityRate = 216,000 blocks).
export function calculateCreditedFlowAfterDays(taoSpent: number, days: number) {
  const safeTao = Math.max(0, Number.isFinite(taoSpent) ? taoSpent : 0);
  const safeDays = Math.max(0, Number.isFinite(days) ? days : 0);
  return safeTao * Math.exp(-safeDays / FLOW_DECAY_DAYS) * (1 - Math.exp(-safeDays / FLOW_MATURITY_DAYS));
}

function evaluateEmissionPipeline(
  subnets: SubnetPoint[],
  gateBar: number,
  gateExponent: number,
  selectedNetuid: number,
  flowOptions?: FlowGateOptions,
) {
  const priceGateEnabled = flowOptions?.priceGateEnabled !== false && gateBar > 0;
  const flowGateEnabled = flowOptions?.flowGateEnabled === true;
  const maturityLambda = clamp(
    Number.isFinite(flowOptions?.maturityLambda) ? flowOptions!.maturityLambda! : 0,
    0,
    1,
  );
  const flowRankMode: FlowRankMode = flowOptions?.flowRankMode ?? "v600-sqrt-pool";
  const flowMidpoint = Math.max(
    1,
    Number.isFinite(flowOptions?.flowGateMidpoint)
      ? flowOptions!.flowGateMidpoint!
      : DEFAULT_FLOW_GATE_MIDPOINT,
  );
  const flowTemperature = Math.max(
    0.1,
    Number.isFinite(flowOptions?.flowGateTemperature)
      ? flowOptions!.flowGateTemperature!
      : DEFAULT_FLOW_GATE_TEMPERATURE,
  );

  const stage1 = subnets.map((subnet) => {
    const pendingOverride = subnet.netuid === selectedNetuid
      ? flowOptions?.selectedPendingFractionOverride
      : null;
    const resolved = resolveMaturedPrice(subnet, maturityLambda, pendingOverride);
    const rankingScore = calculateFlowRankingScore(resolved.creditedTao, subnet.totalTao, flowRankMode);
    return {
      subnet,
      ...resolved,
      rankingScore,
    };
  });

  const maturedTotal = stage1.reduce((sum, item) => sum + item.maturedPrice, 0);
  const stage2 = stage1.map((item) => {
    const priceShare = maturedTotal > 0 ? item.maturedPrice / maturedTotal : 0;
    const priceGate = priceShare > 0
      ? priceGateEnabled
        ? 1 / (1 + Math.pow(gateBar / priceShare, gateExponent))
        : 1
      : 0;
    const priceWeight = priceShare * priceGate;
    return {
      ...item,
      priceShare,
      priceGate,
      priceWeight,
    };
  });

  // Stage 3: rank enabled subnets with positive post-price-gate weight by credited flow score.
  const rankCandidates = stage2
    .filter((item) => item.subnet.emissionEnabled && item.priceWeight > 0)
    .sort((a, b) => {
      if (a.rankingScore !== b.rankingScore) return b.rankingScore - a.rankingScore;
      return a.subnet.netuid - b.subnet.netuid;
    });

  const rankOverride = flowOptions?.selectedFlowRankOverride;
  if (
    typeof rankOverride === "number"
    && Number.isFinite(rankOverride)
    && rankCandidates.length > 0
  ) {
    const currentIndex = rankCandidates.findIndex((item) => item.subnet.netuid === selectedNetuid);
    if (currentIndex >= 0) {
      const targetIndex = Math.min(rankCandidates.length - 1, Math.max(0, Math.round(rankOverride) - 1));
      if (targetIndex !== currentIndex) {
        const [moved] = rankCandidates.splice(currentIndex, 1);
        rankCandidates.splice(targetIndex, 0, moved);
      }
    }
  }

  const totalFlowRanked = rankCandidates.length;
  const rankByNetuid = new Map<number, number>();
  rankCandidates.forEach((item, index) => {
    rankByNetuid.set(item.subnet.netuid, index + 1);
  });

  const stage3 = stage2.map((item) => {
    const flowRank = rankByNetuid.get(item.subnet.netuid) ?? null;
    const flowGate = flowGateEnabled
      ? flowRank !== null
        ? calculateFlowGatePassThrough(flowRank, flowMidpoint, flowTemperature)
        : 0
      : 1;
    const combinedWeight = item.priceWeight * flowGate;
    return {
      ...item,
      flowRank,
      flowGate,
      combinedWeight,
    };
  });

  const gatedTotal = stage3.reduce((sum, item) => sum + item.combinedWeight, 0);
  const normalized = stage3.map((item) => ({
    ...item,
    final: gatedTotal > 0 ? item.combinedWeight / gatedTotal : item.priceShare,
  }));
  const enabledTotal = normalized.reduce(
    (sum, item) => sum + (item.subnet.emissionEnabled ? item.final : 0),
    0,
  );
  const withShares = normalized.map((item) => ({
    ...item,
    emissionShare: item.subnet.emissionEnabled && enabledTotal > 0 ? item.final / enabledTotal : 0,
  }));

  return {
    items: withShares,
    totalFlowRanked,
  };
}

export function calculateTaoShare(
  subnets: SubnetPoint[],
  gateBar: number,
  gateExponent: number,
  selectedNetuid: number,
  _selectedBurn = 0,
  flowOptions?: FlowGateOptions,
) {
  // Release 505+: MinerBurned no longer scales inter-subnet TAO emission shares.
  // Release 509: Composable 3-stage pipeline: matured price (lambda), price gate,
  // and optional credited-flow rank gate (off by default at v509 upgrade).
  void _selectedBurn;
  const evaluated = evaluateEmissionPipeline(subnets, gateBar, gateExponent, selectedNetuid, flowOptions);
  const selected = evaluated.items.find((item) => item.subnet.netuid === selectedNetuid);
  return selected?.emissionShare ?? 0;
}

// Pre-v505 model (kept for explicit visual contrast on the 3D emission surfaces):
// scaled EMA-price demand shares by (1 - MinerBurned) before the Hill gate.
export function calculateLegacyPre505TaoShare(
  subnets: SubnetPoint[],
  gateBar: number,
  gateExponent: number,
  selectedNetuid: number,
  selectedBurn: number,
) {
  const emaTotal = subnets.reduce((sum, subnet) => sum + Math.max(0, subnet.emaPrice), 0);
  const adjusted = subnets.map((subnet) => {
    const burn = subnet.netuid === selectedNetuid ? selectedBurn : subnet.minerBurned;
    return {
      subnet,
      weight: emaTotal > 0
        ? (Math.max(0, subnet.emaPrice) / emaTotal) * (1 - Math.min(1, Math.max(0, burn)))
        : 0,
    };
  });
  const adjustedTotal = adjusted.reduce((sum, item) => sum + item.weight, 0);
  const gated = adjusted.map((item) => {
    const share = adjustedTotal > 0 ? item.weight / adjustedTotal : 0;
    const gate = share > 0 && gateBar > 0
      ? 1 / (1 + Math.pow(gateBar / share, gateExponent))
      : share > 0 ? 1 : 0;
    return { ...item, gated: share * gate };
  });
  const gatedTotal = gated.reduce((sum, item) => sum + item.gated, 0);
  const normalized = gated.map((item) => ({
    ...item,
    final: gatedTotal > 0 ? item.gated / gatedTotal : 0,
  }));
  const enabledTotal = normalized.reduce(
    (sum, item) => sum + (item.subnet.emissionEnabled ? item.final : 0),
    0,
  );
  const selected = normalized.find((item) => item.subnet.netuid === selectedNetuid);
  return selected?.subnet.emissionEnabled && enabledTotal > 0 ? selected.final / enabledTotal : 0;
}

// Solves for the selected subnet's EMA price that yields targetShare under v505–v509
// (holding other subnets' EMA prices, flow settings, and the fixed gate bar constant).
// Returns { emaPrice, cappedByProtocol } where cappedByProtocol is true if the
// implied EMA exceeds Bittensor's 1.0 τ EMA spot-input ceiling.
export function solveEmaForTaoShare(
  subnets: SubnetPoint[],
  gateBar: number,
  gateExponent: number,
  netuid: number,
  targetShare: number,
  flowOptions?: FlowGateOptions,
): { emaPrice: number; cappedByProtocol: boolean } | null {
  const selected = subnets.find((subnet) => subnet.netuid === netuid);
  if (!selected || !selected.emissionEnabled) return null;
  if (!Number.isFinite(targetShare) || targetShare <= 0) {
    return { emaPrice: 0, cappedByProtocol: false };
  }
  const evalAtEma = (emaPrice: number) => calculateTaoShare(
    subnets.map((subnet) => subnet.netuid === netuid ? { ...subnet, emaPrice } : subnet),
    gateBar,
    gateExponent,
    netuid,
    0,
    flowOptions,
  );
  if (targetShare >= 1 - 1e-9) return null;
  let low = 0;
  let high = 1;
  while (evalAtEma(high) < targetShare && high < 1e6) {
    high *= 2;
  }
  if (evalAtEma(high) < targetShare) return null;
  for (let i = 0; i < 48; i++) {
    const mid = (low + high) / 2;
    if (evalAtEma(mid) < targetShare) low = mid;
    else high = mid;
  }
  const emaPrice = (low + high) / 2;
  return { emaPrice, cappedByProtocol: emaPrice > 1 };
}

export function calculateSubnetGatePassThrough(
  subnets: SubnetPoint[],
  gateBar: number,
  gateExponent: number,
  selectedNetuid: number,
  _selectedBurn = 0,
  flowOptions?: FlowGateOptions,
) {
  void _selectedBurn;
  const evaluated = evaluateEmissionPipeline(subnets, gateBar, gateExponent, selectedNetuid, flowOptions);
  const target = evaluated.items.find((item) => item.subnet.netuid === selectedNetuid);
  if (!target) {
    return {
      demandShare: 0,
      burnAdjustedShare: 0,
      gatePassThrough: 0,
      maturedPrice: 0,
      pendingFraction: 0,
      priceGatePassThrough: 0,
      flowRank: null,
      totalFlowRanked: evaluated.totalFlowRanked,
      creditedTao: 0,
      rankingScore: 0,
      flowFromReplay: false,
      flowGatePassThrough: flowOptions?.flowGateEnabled ? 0 : 1,
      combinedGatePassThrough: 0,
      emissionShare: 0,
    };
  }
  // burnAdjustedShare kept as an alias of demandShare (v505 removed burn scaling).
  return {
    demandShare: target.priceShare,
    burnAdjustedShare: target.priceShare,
    gatePassThrough: target.priceGate,
    maturedPrice: target.maturedPrice,
    pendingFraction: target.pendingFraction,
    priceGatePassThrough: target.priceGate,
    flowRank: target.flowRank,
    totalFlowRanked: evaluated.totalFlowRanked,
    creditedTao: target.creditedTao,
    rankingScore: target.rankingScore,
    flowFromReplay: target.flowFromReplay,
    flowGatePassThrough: target.flowGate,
    combinedGatePassThrough: target.priceGate * target.flowGate,
    emissionShare: target.emissionShare,
  };
}

export function deriveRankGateBar(
  subnets: Pick<SubnetPoint, "netuid" | "emaPrice" | "creditedFlowTao" | "pendingFlowFraction" | "flowFromReplay">[],
  rank: number,
  maturityLambda = 0,
) {
  // Release 505+: theta is selected from (matured) EMA-price demand shares without (1 - MinerBurned).
  const matured = subnets.map((subnet) => resolveMaturedPrice(subnet, maturityLambda).maturedPrice);
  const total = matured.reduce((sum, price) => sum + price, 0);
  if (total <= 0 || rank <= 0) return 0;
  const positiveShares = matured
    .map((price) => price / total)
    .filter((share) => share > 0)
    .sort((a, b) => b - a);
  return positiveShares[Math.min(rank, positiveShares.length) - 1] ?? 0;
}

export type SubnetEmissionRankEntry = {
  rank: number;
  share: number;
};

export function deriveEmissionRanks(
  subnets: SubnetPoint[],
  gateBar: number,
  gateExponent: number,
  flowOptions?: FlowGateOptions,
  selectedNetuid = -1,
): Map<number, SubnetEmissionRankEntry> {
  const evaluated = evaluateEmissionPipeline(
    subnets,
    gateBar,
    gateExponent,
    selectedNetuid,
    flowOptions,
  );
  const ranked = evaluated.items
    .filter((item) => item.subnet.emissionEnabled && Number.isFinite(item.emissionShare) && item.emissionShare > 0)
    .sort((a, b) => b.emissionShare - a.emissionShare || a.subnet.netuid - b.subnet.netuid);
  const ranks = new Map<number, SubnetEmissionRankEntry>();
  ranked.forEach((item, index) => {
    ranks.set(item.subnet.netuid, { rank: index + 1, share: item.emissionShare });
  });
  return ranks;
}

export function deriveAlphaPriceRanks(
  subnets: Pick<SubnetPoint, "netuid" | "spotPrice">[],
) {
  const ranked = subnets
    .filter((subnet) => Number.isFinite(subnet.spotPrice) && subnet.spotPrice > 0)
    .sort((a, b) => b.spotPrice - a.spotPrice || a.netuid - b.netuid);
  const ranks = new Map<number, number>();
  ranked.forEach((subnet, index) => {
    ranks.set(subnet.netuid, index + 1);
  });
  return ranks;
}

export type TargetAlphaRankMatch = {
  rank: number;
  maxRank: number;
  spotPrice: number;
  peer: Pick<SubnetPoint, "netuid" | "name" | "spotPrice"> | null;
};

export function deriveTargetPriceForAlphaRank(
  subnets: Pick<SubnetPoint, "netuid" | "name" | "spotPrice">[],
  selectedNetuid: number,
  targetRank: number,
): TargetAlphaRankMatch | null {
  const others = subnets
    .filter((subnet) => subnet.netuid !== selectedNetuid && Number.isFinite(subnet.spotPrice) && subnet.spotPrice > 0)
    .sort((a, b) => b.spotPrice - a.spotPrice || a.netuid - b.netuid);
  if (!others.length) return null;

  const maxRank = others.length + 1;
  const rank = Math.min(maxRank, Math.max(1, Math.round(Number.isFinite(targetRank) ? targetRank : 1)));
  const current = subnets.find((subnet) => subnet.netuid === selectedNetuid);
  if (current && Number.isFinite(current.spotPrice) && current.spotPrice > 0) {
    const currentRank = deriveAlphaPriceRanks(subnets).get(selectedNetuid);
    if (currentRank === rank) {
      return {
        rank,
        maxRank,
        spotPrice: current.spotPrice,
        peer: current,
      };
    }
  }

  const above = rank > 1 ? others[rank - 2] : null;
  const below = rank <= others.length ? others[rank - 1] : null;

  let spotPrice: number;
  if (!above && below) {
    spotPrice = below.spotPrice * 1.001;
  } else if (above && !below) {
    spotPrice = above.spotPrice * 0.999;
  } else if (above && below) {
    const gap = above.spotPrice - below.spotPrice;
    spotPrice = gap > 0
      ? below.spotPrice + Math.min(below.spotPrice * 0.001, gap * 0.5)
      : below.spotPrice;
  } else {
    return null;
  }

  return {
    rank,
    maxRank,
    spotPrice,
    peer: below ?? above,
  };
}

export const DEFAULT_ROOT_STAKE_WEIGHT = 1_013_100;
export const DEFAULT_MATURE_ROOT_PROPORTION = 0.133;
export const DEFAULT_TAO_WEIGHT = 0.18;
export const MAX_ALPHA_SUPPLY = 21_000_000;
// Release 508: per-block pool liquidity tax (PoolLiquidityTaxBps, max 5_000 bps = 50%/yr).
// Finney mainnet target is 18%/yr (1_800 bps), burning SubnetTAO and recycling SubnetAlphaIn.
export const DEFAULT_POOL_LIQUIDITY_TAX_RATE = 0.18;
export const MAX_POOL_LIQUIDITY_TAX_RATE = 0.50;

export function dailyPoolLiquidityTaxFraction(annualTaxRate: number) {
  const r = clamp(
    Number.isFinite(annualTaxRate) ? annualTaxRate : 0,
    0,
    MAX_POOL_LIQUIDITY_TAX_RATE,
  );
  if (r <= 0) return 0;
  return 1 - Math.pow(1 - r, 1 / 365);
}

export function deriveSubnetPoolAlpha(
  subnet: Pick<SubnetPoint, "totalAlpha" | "alphaOut" | "alphaInPool">,
) {
  const totalAlpha = Math.max(0, Number.isFinite(subnet.totalAlpha) ? subnet.totalAlpha : 0);
  if (typeof subnet.alphaInPool === "number" && Number.isFinite(subnet.alphaInPool) && subnet.alphaInPool >= 0) {
    return Math.min(totalAlpha, subnet.alphaInPool);
  }
  if (typeof subnet.alphaOut === "number" && Number.isFinite(subnet.alphaOut) && subnet.alphaOut >= 0) {
    return Math.max(0, totalAlpha - subnet.alphaOut);
  }
  return totalAlpha * 0.5;
}

export type SubnetEmissionStatus = "enabled" | "emissions-disabled" | "startup" | "inactive";

export function getSubnetEmissionStatus(subnet: Pick<
  SubnetPoint,
  "emissionEnabled" | "emissionEligible" | "startupMode" | "subnetIsActive" | "registrationAllowed"
>): SubnetEmissionStatus {
  if (subnet.emissionEnabled && subnet.emissionEligible !== false) return "enabled";
  if (subnet.startupMode === true) return "startup";
  if (
    subnet.emissionEligible === false
    || subnet.subnetIsActive === false
    || subnet.registrationAllowed === false
  ) {
    return "inactive";
  }
  return "emissions-disabled";
}

export function isSubnetEmissionsDisabled(subnet: Pick<
  SubnetPoint,
  "emissionEnabled" | "emissionEligible" | "startupMode" | "subnetIsActive" | "registrationAllowed"
>) {
  return getSubnetEmissionStatus(subnet) !== "enabled";
}

export type MaturityRegime = "active" | "max-cap" | "alpha-out-only";

export type RootPropProjectionPoint = {
  day: number;
  totalAlpha: number;
  poolAlpha: number;
  poolTaxAlphaPerDay: number;
  rootProportion: number;
  alphaOutPerDay: number;
  alphaInPerDay: number;
  lpCeilingTaoPerDay: number;
  lpTaoPerDay: number;
  chainBuyTaoPerDay: number;
  sellTaoPerDay: number;
  netBuyTaoPerDay: number;
  rootValidatorShare: number;
};

export type RootPropMilestone = {
  label: string;
  targetRootProportion: number;
  targetAlpha: number;
  remainingAlpha: number;
  reached: boolean;
  etaDays: number | null;
  alphaOutOnlyEtaDays: number | null;
  rootValidatorShare: number;
  lpCeilingTaoPerDay: number;
  chainBuyTaoPerDay: number;
  netBuyTaoPerDay: number;
};

export type RootPropMaturityProjection = {
  baseRootStakeWeight: number;
  effectiveRootStakeWeight: number;
  impliedRootTao: number;
  currentRootProportion: number;
  currentAlpha: number;
  currentPoolAlpha: number;
  poolLiquidityTaxRate: number;
  currentPoolTaxAlphaPerDay: number;
  currentPoolTaxTaoPerDay: number;
  targetRootProportion: number;
  targetAlpha: number;
  remainingAlphaToTarget: number;
  targetEtaDays: number | null;
  alphaOutOnlyTargetEtaDays: number | null;
  noRecycleTargetEtaDays: number | null;
  recycleDelayDays: number | null;
  noPoolTaxTargetEtaDays: number | null;
  poolTaxDelayDays: number | null;
  buybackCrossoverRootProp: number | null;
  buybackCrossoverDays: number | null;
  netPositiveRootProp: number | null;
  netPositiveViaHalving: boolean;
  netPositiveDays: number | null;
  currentLpTaoPerDay: number;
  currentChainBuyTaoPerDay: number;
  currentNetBuyTaoPerDay: number;
  targetLpTaoPerDay: number;
  targetChainBuyTaoPerDay: number;
  targetNetBuyTaoPerDay: number;
  chainBuyGainAtTarget: number;
  series: RootPropProjectionPoint[];
  alphaOutOnlySeries: RootPropProjectionPoint[];
  milestones: RootPropMilestone[];
};

export function deriveNetworkRootStakeWeight(
  subnets: Pick<SubnetPoint, "totalAlpha" | "rootProportion">[],
  fallback = DEFAULT_ROOT_STAKE_WEIGHT,
) {
  const samples = subnets
    .filter((subnet) => subnet.totalAlpha > 0 && subnet.rootProportion > 0.01 && subnet.rootProportion < 0.99)
    .map((subnet) => (subnet.totalAlpha * subnet.rootProportion) / (1 - subnet.rootProportion))
    .filter((value) => Number.isFinite(value) && value > 0)
    .sort((a, b) => a - b);
  if (!samples.length) return fallback;
  const mid = Math.floor(samples.length / 2);
  return samples.length % 2 === 1 ? samples[mid] : (samples[mid - 1] + samples[mid]) / 2;
}

export function deriveMatureRootProportion(
  subnets: Pick<SubnetPoint, "totalAlpha" | "rootProportion">[],
  fallback = DEFAULT_MATURE_ROOT_PROPORTION,
) {
  const matureSamples = subnets
    .filter((subnet) => subnet.totalAlpha >= 1_000_000 && subnet.rootProportion > 0 && subnet.rootProportion < 1)
    .map((subnet) => subnet.rootProportion)
    .sort((a, b) => a - b);
  if (!matureSamples.length) return fallback;
  const idx = Math.floor((matureSamples.length - 1) * 0.25);
  return matureSamples[idx];
}

export function alphaForRootProportion(rootProportion: number, rootStakeWeight: number) {
  const safeX = Math.max(1, Number.isFinite(rootStakeWeight) ? rootStakeWeight : DEFAULT_ROOT_STAKE_WEIGHT);
  if (rootProportion <= 0) return Infinity;
  if (rootProportion >= 1) return 0;
  return (safeX * (1 - rootProportion)) / rootProportion;
}

export function rootProportionForAlpha(totalAlpha: number, rootStakeWeight: number) {
  const safeX = Math.max(1, Number.isFinite(rootStakeWeight) ? rootStakeWeight : DEFAULT_ROOT_STAKE_WEIGHT);
  const safeAlpha = Math.max(0, Number.isFinite(totalAlpha) ? totalAlpha : 0);
  return safeX / (safeX + safeAlpha);
}

export function nextAlphaHalvingThreshold(totalAlpha: number) {
  let threshold = 10_500_000;
  while (totalAlpha >= threshold && threshold < MAX_ALPHA_SUPPLY - 1) {
    threshold = MAX_ALPHA_SUPPLY - (MAX_ALPHA_SUPPLY - threshold) / 2;
  }
  return threshold;
}

export function estimateDaysToTargetAlpha(
  currentAlpha: number,
  targetAlpha: number,
  options: {
    mode: "disabled" | "max-injection";
    rootStakeWeight: number;
    recycleShare?: number;
    blocksPerDay?: number;
    maxDays?: number;
  },
): number | null {
  const startAlpha = Math.max(0, Number.isFinite(currentAlpha) ? currentAlpha : 0);
  if (!Number.isFinite(targetAlpha) || targetAlpha >= MAX_ALPHA_SUPPLY) return null;
  if (targetAlpha <= startAlpha) return 0;

  const blocksPerDay = options.blocksPerDay ?? 7200;
  const recycle = clamp(options.recycleShare ?? 0, 0, 0.99);
  const maxDays = options.maxDays ?? 5475;
  const safeX = Math.max(1, Number.isFinite(options.rootStakeWeight) ? options.rootStakeWeight : DEFAULT_ROOT_STAKE_WEIGHT);

  if (options.mode === "disabled") {
    const retention = 1 - recycle;
    if (retention <= 0) return null;
    let alpha = startAlpha;
    let totalBlocks = 0;
    while (alpha < targetAlpha) {
      const rate = alphaEmissionRate(alpha);
      const bandEnd = Math.min(targetAlpha, nextAlphaHalvingThreshold(alpha));
      const perBlock = rate * retention;
      if (perBlock <= 0) return null;
      const stepBlocks = (bandEnd - alpha) / perBlock;
      totalBlocks += stepBlocks;
      alpha = bandEnd;
      if (totalBlocks / blocksPerDay > maxDays) return null;
    }
    return totalBlocks / blocksPerDay;
  }

  // Max-injection mode: alpha_in = root_prop(A) * alpha_rate(A), alpha_out = (1 - recycle) * alpha_rate(A).
  let alpha = startAlpha;
  for (let day = 0; day < maxDays; day++) {
    const rateStart = alphaEmissionRate(alpha);
    const rpStart = safeX / (safeX + alpha);
    const dailyRateStart = rateStart * (1 - recycle + rpStart) * blocksPerDay;
    const midAlpha = alpha + dailyRateStart * 0.5;
    const rateMid = alphaEmissionRate(midAlpha);
    const rpMid = safeX / (safeX + midAlpha);
    const dailyDelta = rateMid * (1 - recycle + rpMid) * blocksPerDay;
    if (dailyDelta <= 0) return null;
    if (alpha + dailyDelta >= targetAlpha) {
      return day + (targetAlpha - alpha) / dailyDelta;
    }
    alpha += dailyDelta;
  }
  return null;
}

export type SubnetMaturityMilestone = {
  rootProportion: number;
  targetAlpha: number;
  remainingAlpha: number;
  reached: boolean;
  daysDisabled: number | null;
  daysMaxInjection: number | null;
};

export function estimateSubnetMaturityPeriod(
  subnet: ModeledSubnetPoint,
  rootStakeWeight: number,
  options?: {
    matureRootProportion?: number;
    currentBlock?: number;
    blocksPerDay?: number;
    recycleShare?: number;
  },
) {
  const blocksPerDay = options?.blocksPerDay ?? 7200;
  const safeX = Math.max(1, Number.isFinite(rootStakeWeight) ? rootStakeWeight : DEFAULT_ROOT_STAKE_WEIGHT);
  const matureRootProportion = clamp(
    options?.matureRootProportion ?? DEFAULT_MATURE_ROOT_PROPORTION,
    0.02,
    0.95,
  );
  const status = getSubnetEmissionStatus(subnet);
  const statusLabel = status === "enabled"
    ? "Emissions enabled"
    : status === "startup"
      ? "Startup mode · Emissions off"
      : status === "inactive"
        ? "Inactive · Emissions off"
        : "Emissions disabled";
  const currentAlpha = Math.max(0, subnet.totalAlpha);
  const currentRootProportion = subnet.rootProportion > 0
    ? clamp(subnet.rootProportion, 0, 1)
    : safeX / (safeX + currentAlpha);
  const recycleShare = clamp(options?.recycleShare ?? subnet.recycleShare ?? 0, 0, 0.99);
  const matureTargetAlpha = alphaForRootProportion(matureRootProportion, safeX);
  const remainingAlpha = Math.max(0, matureTargetAlpha - currentAlpha);
  const maturityProgress = matureTargetAlpha > 0 ? clamp(currentAlpha / matureTargetAlpha, 0, 1) : 1;
  const isMature = currentRootProportion <= matureRootProportion + 0.015;

  const daysToMatureDisabled = estimateDaysToTargetAlpha(currentAlpha, matureTargetAlpha, {
    mode: "disabled",
    rootStakeWeight: safeX,
    recycleShare,
    blocksPerDay,
  });
  const daysToMatureMaxInjection = estimateDaysToTargetAlpha(currentAlpha, matureTargetAlpha, {
    mode: "max-injection",
    rootStakeWeight: safeX,
    recycleShare,
    blocksPerDay,
  });

  const milestoneTargets = [0.5, 0.25, 0.15, matureRootProportion]
    .filter((value, index, list) => list.findIndex((other) => Math.abs(other - value) < 0.005) === index)
    .sort((a, b) => b - a);
  const milestones: SubnetMaturityMilestone[] = milestoneTargets.map((targetRp) => {
    const targetAlpha = alphaForRootProportion(targetRp, safeX);
    const rem = Math.max(0, targetAlpha - currentAlpha);
    const reached = currentRootProportion <= targetRp + 1e-4 || rem <= 0;
    return {
      rootProportion: targetRp,
      targetAlpha,
      remainingAlpha: rem,
      reached,
      daysDisabled: reached ? 0 : estimateDaysToTargetAlpha(currentAlpha, targetAlpha, {
        mode: "disabled",
        rootStakeWeight: safeX,
        recycleShare,
        blocksPerDay,
      }),
      daysMaxInjection: reached ? 0 : estimateDaysToTargetAlpha(currentAlpha, targetAlpha, {
        mode: "max-injection",
        rootStakeWeight: safeX,
        recycleShare,
        blocksPerDay,
      }),
    };
  });

  const currentBlock = options?.currentBlock;
  const registrationBlockNumber = typeof subnet.registrationBlockNumber === "number"
    ? subnet.registrationBlockNumber
    : null;
  const ageBlocks = registrationBlockNumber !== null && typeof currentBlock === "number" && currentBlock >= registrationBlockNumber
    ? currentBlock - registrationBlockNumber
    : null;
  const ageDays = ageBlocks !== null ? ageBlocks / blocksPerDay : null;
  const immunityBlocksRemaining = typeof subnet.immunityBlocksRemaining === "number"
    ? Math.max(0, subnet.immunityBlocksRemaining)
    : null;
  const immunityDaysRemaining = immunityBlocksRemaining !== null
    ? immunityBlocksRemaining / blocksPerDay
    : null;
  const isImmune = typeof subnet.isImmune === "boolean"
    ? subnet.isImmune
    : immunityBlocksRemaining !== null
      ? immunityBlocksRemaining > 0
      : null;

  return {
    status,
    statusLabel,
    currentRootProportion,
    currentAlpha,
    matureRootProportion,
    matureTargetAlpha,
    remainingAlpha,
    maturityProgress,
    isMature,
    daysToMatureDisabled,
    daysToMatureMaxInjection,
    milestones,
    registrationBlockNumber,
    ageBlocks,
    ageDays,
    isImmune,
    immunityBlocksRemaining,
    immunityDaysRemaining,
  };
}

export function buildSimulationNetwork(
  modelSubnets: ModeledSubnetPoint[],
  selectedSubnet: ModeledSubnetPoint,
  simulateEnabled: boolean,
) {
  const isDisabled = isSubnetEmissionsDisabled(selectedSubnet);
  if (!simulateEnabled || !isDisabled) {
    return {
      subnets: modelSubnets,
      usedSpotAsEmaProxy: false,
    };
  }
  const usedSpotAsEmaProxy = selectedSubnet.emaPrice <= 0 && selectedSubnet.spotPrice > 0;
  const simulatedSubnet: ModeledSubnetPoint = {
    ...selectedSubnet,
    emissionEnabled: true,
    emissionEligible: true,
    emaPrice: usedSpotAsEmaProxy ? selectedSubnet.spotPrice : selectedSubnet.emaPrice,
  };
  const existsInModel = modelSubnets.some((subnet) => subnet.netuid === selectedSubnet.netuid);
  return {
    subnets: existsInModel
      ? modelSubnets.map((subnet) => subnet.netuid === selectedSubnet.netuid ? simulatedSubnet : subnet)
      : [...modelSubnets, simulatedSubnet],
    usedSpotAsEmaProxy,
  };
}

function evaluateMaturityState(
  alpha: number,
  effectiveX: number,
  taoPerBlock: number,
  spotPrice: number,
  minerShare: number,
  minerBurn: number,
  gammaShare: number,
  recycle: number,
  regime: MaturityRegime,
  blocksPerDay: number,
  poolAlpha = 0,
  dailyPoolTaxFraction = 0,
  incomingGammaBuyTaoPerBlock = 0,
) {
  const clampedAlpha = Math.min(MAX_ALPHA_SUPPLY, Math.max(0, alpha));
  const clampedPoolAlpha = Math.min(clampedAlpha, Math.max(0, poolAlpha));
  const rate = clampedAlpha >= MAX_ALPHA_SUPPLY ? 0 : alphaEmissionRate(clampedAlpha);
  const rp = effectiveX / (effectiveX + clampedAlpha);
  const alphaOutPerBlock = rate * (1 - recycle);
  const lpCeilingTaoPerBlock = rp * rate * Math.max(0, spotPrice);
  const effectiveTaoPerBlock = regime === "alpha-out-only"
    ? 0
    : regime === "max-cap"
      ? Math.max(taoPerBlock, lpCeilingTaoPerBlock)
      : taoPerBlock;
  const routing = calculateEmissionRouting(effectiveTaoPerBlock, spotPrice, rp, rate);
  const alphaInPerBlock = regime === "alpha-out-only"
    ? 0
    : regime === "max-cap"
      ? rp * rate
      : routing.alphaIn;
  const alphaOutDeltaPerDay = alphaOutPerBlock * blocksPerDay;
  const alphaInInjectionPerDay = alphaInPerBlock * blocksPerDay;
  // Release 508: pool liquidity tax recycles a matched fraction of SubnetAlphaIn out of alpha_issuance.
  const poolTaxAlphaPerDay = clampedPoolAlpha * Math.max(0, dailyPoolTaxFraction);
  const poolAlphaDeltaPerDay = alphaInInjectionPerDay - poolTaxAlphaPerDay;
  const minerLiq = calculateMinerLiquidation(rate, minerShare, minerBurn, spotPrice);
  const gammaSell = calculateGammaEmissionSell(rate, gammaShare, spotPrice);
  const safeIncomingGammaBuy = Math.max(0, incomingGammaBuyTaoPerBlock);
  const lpCeilingTaoPerDay = lpCeilingTaoPerBlock * blocksPerDay;
  const lpTaoPerDay = effectiveTaoPerBlock <= 0 ? 0 : routing.liquidityTao * blocksPerDay;
  const chainBuyTaoPerDay = effectiveTaoPerBlock <= 0 ? 0 : routing.chainBuyTao * blocksPerDay;
  const sellTaoPerDay = (minerLiq.minerTao + gammaSell.gammaTao) * blocksPerDay;
  const netBuyTaoPerDay = (
    (effectiveTaoPerBlock <= 0 ? 0 : routing.chainBuyTao)
    + safeIncomingGammaBuy
    - minerLiq.minerTao
    - gammaSell.gammaTao
  ) * blocksPerDay;

  return {
    rate,
    rp,
    alphaOutPerBlock,
    alphaInPerBlock,
    alphaOutDeltaPerDay,
    poolAlphaDeltaPerDay,
    poolTaxAlphaPerDay,
    totalDeltaPerDay: alphaOutDeltaPerDay + poolAlphaDeltaPerDay,
    lpCeilingTaoPerDay,
    lpTaoPerDay,
    chainBuyTaoPerDay,
    sellTaoPerDay,
    netBuyTaoPerDay,
    rootValidatorShare: calculateRootBaselineShare(rp),
  };
}

function simulateMaturityTrajectory(params: {
  startAlpha: number;
  startPoolAlpha: number;
  effectiveX: number;
  taoPerBlock: number;
  spotPrice: number;
  minerShare: number;
  minerBurn: number;
  gammaShare: number;
  incomingGammaBuyTaoPerBlock?: number;
  recycle: number;
  poolLiquidityTaxRate: number;
  regime: MaturityRegime;
  blocksPerDay: number;
  horizonDays: number;
  maxSimulationDays: number;
  watchTargets: number[];
}) {
  const {
    startAlpha,
    startPoolAlpha,
    effectiveX,
    taoPerBlock,
    spotPrice,
    minerShare,
    minerBurn,
    gammaShare,
    incomingGammaBuyTaoPerBlock = 0,
    recycle,
    poolLiquidityTaxRate,
    regime,
    blocksPerDay,
    horizonDays,
    maxSimulationDays,
    watchTargets,
  } = params;

  const dailyTaxFraction = dailyPoolLiquidityTaxFraction(poolLiquidityTaxRate);
  const series: RootPropProjectionPoint[] = [];
  const sampleStride = Math.max(1, Math.floor(horizonDays / 180));
  const targetCrossings = new Map<number, number | null>(
    watchTargets.map((target) => [target, null]),
  );
  let buybackCrossoverDays: number | null = null;
  let netPositiveDays: number | null = null;
  let netPositiveCrossingRootProp: number | null = null;

  let alpha = Math.max(0, startAlpha);
  let poolAlpha = Math.min(alpha, Math.max(0, startPoolAlpha));
  let alphaOut = Math.max(0, alpha - poolAlpha);
  let prevState = evaluateMaturityState(
    alpha,
    effectiveX,
    taoPerBlock,
    spotPrice,
    minerShare,
    minerBurn,
    gammaShare,
    recycle,
    regime,
    blocksPerDay,
    poolAlpha,
    dailyTaxFraction,
    incomingGammaBuyTaoPerBlock,
  );

  for (const target of watchTargets) {
    if (prevState.rp <= target + 1e-6) targetCrossings.set(target, 0);
  }
  if (prevState.chainBuyTaoPerDay > 1e-6) buybackCrossoverDays = 0;
  if (prevState.netBuyTaoPerDay > 1e-6) netPositiveDays = 0;

  const pushPoint = (
    day: number,
    currentAlpha: number,
    currentPoolAlpha: number,
    state: ReturnType<typeof evaluateMaturityState>,
  ) => {
    series.push({
      day,
      totalAlpha: currentAlpha,
      poolAlpha: currentPoolAlpha,
      poolTaxAlphaPerDay: state.poolTaxAlphaPerDay,
      rootProportion: state.rp,
      alphaOutPerDay: state.alphaOutPerBlock * blocksPerDay,
      alphaInPerDay: state.alphaInPerBlock * blocksPerDay,
      lpCeilingTaoPerDay: state.lpCeilingTaoPerDay,
      lpTaoPerDay: state.lpTaoPerDay,
      chainBuyTaoPerDay: state.chainBuyTaoPerDay,
      sellTaoPerDay: state.sellTaoPerDay,
      netBuyTaoPerDay: state.netBuyTaoPerDay,
      rootValidatorShare: state.rootValidatorShare,
    });
  };

  pushPoint(0, alpha, poolAlpha, prevState);

  for (let day = 1; day <= maxSimulationDays; day++) {
    const midAlphaOut = Math.max(0, alphaOut + prevState.alphaOutDeltaPerDay * 0.5);
    const midPoolAlpha = Math.max(0, poolAlpha + prevState.poolAlphaDeltaPerDay * 0.5);
    const midAlpha = Math.min(MAX_ALPHA_SUPPLY, midAlphaOut + midPoolAlpha);
    const midState = evaluateMaturityState(
      midAlpha,
      effectiveX,
      taoPerBlock,
      spotPrice,
      minerShare,
      minerBurn,
      gammaShare,
      recycle,
      regime,
      blocksPerDay,
      midPoolAlpha,
      dailyTaxFraction,
      incomingGammaBuyTaoPerBlock,
    );
    const nextAlphaOut = Math.max(0, alphaOut + midState.alphaOutDeltaPerDay);
    const nextPoolAlpha = Math.max(0, poolAlpha + midState.poolAlphaDeltaPerDay);
    const nextAlpha = Math.min(MAX_ALPHA_SUPPLY, nextAlphaOut + nextPoolAlpha);
    const clampedNextPoolAlpha = Math.min(nextAlpha, nextPoolAlpha);
    const nextState = evaluateMaturityState(
      nextAlpha,
      effectiveX,
      taoPerBlock,
      spotPrice,
      minerShare,
      minerBurn,
      gammaShare,
      recycle,
      regime,
      blocksPerDay,
      clampedNextPoolAlpha,
      dailyTaxFraction,
      incomingGammaBuyTaoPerBlock,
    );

    for (const target of watchTargets) {
      if (targetCrossings.get(target) === null && nextState.rp <= target + 1e-6) {
        const span = prevState.rp - nextState.rp;
        const frac = span > 1e-12 ? clamp((prevState.rp - target) / span, 0, 1) : 1;
        targetCrossings.set(target, day - 1 + frac);
      }
    }
    if (buybackCrossoverDays === null && nextState.chainBuyTaoPerDay > 1e-6) {
      const span = nextState.chainBuyTaoPerDay - prevState.chainBuyTaoPerDay;
      const frac = span > 1e-12 ? clamp((0 - prevState.chainBuyTaoPerDay) / span, 0, 1) : 1;
      buybackCrossoverDays = day - 1 + frac;
    }
    if (netPositiveDays === null && nextState.netBuyTaoPerDay > 1e-6) {
      const span = nextState.netBuyTaoPerDay - prevState.netBuyTaoPerDay;
      const frac = span > 1e-12 ? clamp((0 - prevState.netBuyTaoPerDay) / span, 0, 1) : 1;
      netPositiveDays = day - 1 + frac;
      netPositiveCrossingRootProp = prevState.rp + (nextState.rp - prevState.rp) * frac;
    }

    alphaOut = nextAlphaOut;
    poolAlpha = clampedNextPoolAlpha;
    alpha = nextAlpha;
    prevState = nextState;

    if (day <= horizonDays && (day % sampleStride === 0 || day === horizonDays)) {
      pushPoint(day, alpha, poolAlpha, prevState);
    }

    const allResolved = day >= horizonDays
      && [...targetCrossings.values()].every((value) => value !== null)
      && (regime === "alpha-out-only" || taoPerBlock <= 0 || (buybackCrossoverDays !== null && netPositiveDays !== null));
    if (allResolved || nextAlpha >= MAX_ALPHA_SUPPLY) break;
  }

  return {
    series,
    targetCrossings,
    buybackCrossoverDays,
    netPositiveDays,
    netPositiveCrossingRootProp,
  };
}

export function projectRootPropMaturity(params: {
  currentAlpha: number;
  currentPoolAlpha?: number;
  currentPoolTao?: number;
  currentRootProportion: number;
  rootStakeWeight: number;
  rootStakeMultiplier?: number;
  taoPerBlock: number;
  spotPrice: number;
  minerShare: number;
  minerBurn: number;
  gammaShare?: number;
  incomingGammaBuyTaoPerBlock?: number;
  recycleShare?: number;
  poolLiquidityTaxRate?: number;
  regime?: MaturityRegime;
  targetRootProportion?: number;
  matureReferenceRootProportion?: number;
  horizonDays?: number;
  blocksPerDay?: number;
  taoWeight?: number;
}): RootPropMaturityProjection {
  const blocksPerDay = params.blocksPerDay ?? 7200;
  const horizonDays = Math.max(30, Math.min(3650, Math.round(params.horizonDays ?? 1095)));
  const maxSimulationDays = Math.max(horizonDays, 3650);
  const currentAlpha = Math.max(0, Number.isFinite(params.currentAlpha) ? params.currentAlpha : 0);
  const currentPoolAlpha = clamp(
    typeof params.currentPoolAlpha === "number" && Number.isFinite(params.currentPoolAlpha)
      ? params.currentPoolAlpha
      : currentAlpha * 0.5,
    0,
    currentAlpha,
  );
  const currentPoolTao = Math.max(0, Number.isFinite(params.currentPoolTao) ? params.currentPoolTao! : 0);
  const safeRootProp = clamp(
    Number.isFinite(params.currentRootProportion) ? params.currentRootProportion : 1,
    0,
    1,
  );
  const baseRootStakeWeight = currentAlpha > 0 && safeRootProp > 0.001 && safeRootProp < 0.999
    ? (currentAlpha * safeRootProp) / (1 - safeRootProp)
    : Math.max(1, Number.isFinite(params.rootStakeWeight) ? params.rootStakeWeight : DEFAULT_ROOT_STAKE_WEIGHT);
  const rootStakeMultiplier = clamp(params.rootStakeMultiplier ?? 1, 0.25, 3);
  const effectiveRootStakeWeight = baseRootStakeWeight * rootStakeMultiplier;
  const taoWeight = params.taoWeight ?? DEFAULT_TAO_WEIGHT;
  const impliedRootTao = effectiveRootStakeWeight / Math.max(taoWeight, 1e-6);

  const safeTaoPerBlock = Math.max(0, Number.isFinite(params.taoPerBlock) ? params.taoPerBlock : 0);
  const safeSpotPrice = Math.max(0, Number.isFinite(params.spotPrice) ? params.spotPrice : 0);
  const safeMinerShare = resolveMinerShare(params.minerShare, MINER_FRACTION);
  const safeMinerBurn = clamp(Number.isFinite(params.minerBurn) ? params.minerBurn : 0, 0, 1);
  const safeGammaShare = resolveGammaShare(params.gammaShare, 0);
  const safeIncomingGammaBuy = Math.max(
    0,
    Number.isFinite(params.incomingGammaBuyTaoPerBlock) ? params.incomingGammaBuyTaoPerBlock! : 0,
  );
  const recycle = clamp(params.recycleShare ?? 0, 0, 0.99);
  const poolLiquidityTaxRate = clamp(
    Number.isFinite(params.poolLiquidityTaxRate) ? params.poolLiquidityTaxRate! : 0,
    0,
    MAX_POOL_LIQUIDITY_TAX_RATE,
  );
  const dailyTaxFraction = dailyPoolLiquidityTaxFraction(poolLiquidityTaxRate);
  const regime: MaturityRegime = params.regime ?? "active";
  const matureRef = clamp(params.matureReferenceRootProportion ?? DEFAULT_MATURE_ROOT_PROPORTION, 0.05, 0.8);
  const targetRootProportion = clamp(params.targetRootProportion ?? matureRef, 0.05, 0.95);

  const milestoneTargets = [0.75, 0.5, 0.35, 0.25, 0.15, matureRef, 0.1, targetRootProportion]
    .filter((value, index, list) => list.findIndex((other) => Math.abs(other - value) < 0.004) === index)
    .sort((a, b) => b - a);
  const watchTargets = [...milestoneTargets];
  if (!watchTargets.includes(targetRootProportion)) watchTargets.push(targetRootProportion);

  const primary = simulateMaturityTrajectory({
    startAlpha: currentAlpha,
    startPoolAlpha: currentPoolAlpha,
    effectiveX: effectiveRootStakeWeight,
    taoPerBlock: safeTaoPerBlock,
    spotPrice: safeSpotPrice,
    minerShare: safeMinerShare,
    minerBurn: safeMinerBurn,
    gammaShare: safeGammaShare,
    incomingGammaBuyTaoPerBlock: safeIncomingGammaBuy,
    recycle,
    poolLiquidityTaxRate,
    regime,
    blocksPerDay,
    horizonDays,
    maxSimulationDays,
    watchTargets,
  });

  const alphaOutOnly = simulateMaturityTrajectory({
    startAlpha: currentAlpha,
    startPoolAlpha: currentPoolAlpha,
    effectiveX: effectiveRootStakeWeight,
    taoPerBlock: safeTaoPerBlock,
    spotPrice: safeSpotPrice,
    minerShare: safeMinerShare,
    minerBurn: safeMinerBurn,
    gammaShare: safeGammaShare,
    incomingGammaBuyTaoPerBlock: safeIncomingGammaBuy,
    recycle,
    poolLiquidityTaxRate,
    regime: "alpha-out-only",
    blocksPerDay,
    horizonDays,
    maxSimulationDays,
    watchTargets,
  });

  const noRecycleTargetEtaDays = recycle > 1e-5
    ? simulateMaturityTrajectory({
      startAlpha: currentAlpha,
      startPoolAlpha: currentPoolAlpha,
      effectiveX: effectiveRootStakeWeight,
      taoPerBlock: safeTaoPerBlock,
      spotPrice: safeSpotPrice,
      minerShare: safeMinerShare,
      minerBurn: safeMinerBurn,
      gammaShare: safeGammaShare,
      recycle: 0,
      poolLiquidityTaxRate,
      regime,
      blocksPerDay,
      horizonDays: 30,
      maxSimulationDays,
      watchTargets: [targetRootProportion],
    }).targetCrossings.get(targetRootProportion) ?? null
    : primary.targetCrossings.get(targetRootProportion) ?? null;

  const noPoolTaxTargetEtaDays = poolLiquidityTaxRate > 1e-5
    ? simulateMaturityTrajectory({
      startAlpha: currentAlpha,
      startPoolAlpha: currentPoolAlpha,
      effectiveX: effectiveRootStakeWeight,
      taoPerBlock: safeTaoPerBlock,
      spotPrice: safeSpotPrice,
      minerShare: safeMinerShare,
      minerBurn: safeMinerBurn,
      gammaShare: safeGammaShare,
      recycle,
      poolLiquidityTaxRate: 0,
      regime,
      blocksPerDay,
      horizonDays: 30,
      maxSimulationDays,
      watchTargets: [targetRootProportion],
    }).targetCrossings.get(targetRootProportion) ?? null
    : primary.targetCrossings.get(targetRootProportion) ?? null;

  const currentRootProportion = rootProportionForAlpha(currentAlpha, effectiveRootStakeWeight);
  const targetAlpha = alphaForRootProportion(targetRootProportion, effectiveRootStakeWeight);
  const remainingAlphaToTarget = Math.max(0, targetAlpha - currentAlpha);
  const targetEtaDays = primary.targetCrossings.get(targetRootProportion) ?? null;
  const alphaOutOnlyTargetEtaDays = alphaOutOnly.targetCrossings.get(targetRootProportion) ?? null;
  const recycleDelayDays = targetEtaDays !== null && noRecycleTargetEtaDays !== null
    ? Math.max(0, targetEtaDays - noRecycleTargetEtaDays)
    : null;
  const poolTaxDelayDays = targetEtaDays !== null && noPoolTaxTargetEtaDays !== null
    ? Math.max(0, targetEtaDays - noPoolTaxTargetEtaDays)
    : null;
  const currentPoolTaxAlphaPerDay = currentPoolAlpha * dailyTaxFraction;
  const currentPoolTaxTaoPerDay = currentPoolTao * dailyTaxFraction;

  const currentAlphaRate = alphaEmissionRate(currentAlpha);
  const buybackCrossoverRootProp = regime !== "alpha-out-only"
    && safeTaoPerBlock > 0
    && safeSpotPrice > 0
    && currentAlphaRate > 0
    ? clamp(safeTaoPerBlock / (safeSpotPrice * currentAlphaRate), 0, 1)
    : null;

  let netPositiveRootProp: number | null = null;
  let netPositiveViaHalving = false;
  if (regime !== "alpha-out-only" && safeTaoPerBlock > 0 && safeSpotPrice > 0 && currentAlphaRate > 0) {
    const sellFrac = safeMinerShare * (1 - safeMinerBurn) + safeGammaShare;
    const sellTaoPerBlock = sellFrac * safeSpotPrice * currentAlphaRate;
    if (safeIncomingGammaBuy >= sellTaoPerBlock) {
      netPositiveRootProp = 1;
    } else {
      const analyticalNetPos = (safeTaoPerBlock + safeIncomingGammaBuy) / (safeSpotPrice * currentAlphaRate) - sellFrac;
      if (analyticalNetPos >= 1) {
        netPositiveRootProp = 1;
      } else if (analyticalNetPos > 0) {
        const alphaAtAnalytical = alphaForRootProportion(analyticalNetPos, effectiveRootStakeWeight);
        if (alphaAtAnalytical < nextAlphaHalvingThreshold(currentAlpha) && alphaAtAnalytical < MAX_ALPHA_SUPPLY) {
          netPositiveRootProp = analyticalNetPos;
        } else if (primary.netPositiveCrossingRootProp !== null) {
          netPositiveRootProp = primary.netPositiveCrossingRootProp;
          netPositiveViaHalving = true;
        }
      } else if (primary.netPositiveCrossingRootProp !== null) {
        netPositiveRootProp = primary.netPositiveCrossingRootProp;
        netPositiveViaHalving = true;
      }
    }
  }

  const currentState = primary.series[0];
  const targetAlphaAtRp = Math.max(currentAlpha, targetAlpha);
  const targetState = evaluateMaturityState(
    targetAlphaAtRp,
    effectiveRootStakeWeight,
    safeTaoPerBlock,
    safeSpotPrice,
    safeMinerShare,
    safeMinerBurn,
    safeGammaShare,
    recycle,
    regime,
    blocksPerDay,
    0,
    0,
    safeIncomingGammaBuy,
  );

  const milestones: RootPropMilestone[] = milestoneTargets.map((rp) => {
    const reqAlpha = alphaForRootProportion(rp, effectiveRootStakeWeight);
    const remAlpha = Math.max(0, reqAlpha - currentAlpha);
    const reached = currentRootProportion <= rp + 1e-4 || remAlpha <= 0;
    const stateAtMilestone = evaluateMaturityState(
      Math.max(currentAlpha, reqAlpha),
      effectiveRootStakeWeight,
      safeTaoPerBlock,
      safeSpotPrice,
      safeMinerShare,
      safeMinerBurn,
      safeGammaShare,
      recycle,
      regime,
      blocksPerDay,
      0,
      0,
      safeIncomingGammaBuy,
    );
    const isMatureRef = Math.abs(rp - matureRef) < 0.004;
    const isCustomTarget = Math.abs(rp - targetRootProportion) < 0.004 && !isMatureRef;
    const pct = `${(rp * 100).toFixed(rp < 0.145 ? 1 : 0)}%`;
    return {
      label: isMatureRef ? `${pct} · Mature` : isCustomTarget ? `${pct} · Target` : pct,
      targetRootProportion: rp,
      targetAlpha: reqAlpha,
      remainingAlpha: remAlpha,
      reached,
      etaDays: reached ? 0 : primary.targetCrossings.get(rp) ?? null,
      alphaOutOnlyEtaDays: reached ? 0 : alphaOutOnly.targetCrossings.get(rp) ?? null,
      rootValidatorShare: calculateRootBaselineShare(rp),
      lpCeilingTaoPerDay: stateAtMilestone.rate * rp * safeSpotPrice * blocksPerDay,
      chainBuyTaoPerDay: stateAtMilestone.chainBuyTaoPerDay,
      netBuyTaoPerDay: stateAtMilestone.netBuyTaoPerDay,
    };
  });

  return {
    baseRootStakeWeight,
    effectiveRootStakeWeight,
    impliedRootTao,
    currentRootProportion,
    currentAlpha,
    currentPoolAlpha,
    poolLiquidityTaxRate,
    currentPoolTaxAlphaPerDay,
    currentPoolTaxTaoPerDay,
    targetRootProportion,
    targetAlpha,
    remainingAlphaToTarget,
    targetEtaDays,
    alphaOutOnlyTargetEtaDays,
    noRecycleTargetEtaDays,
    recycleDelayDays,
    noPoolTaxTargetEtaDays,
    poolTaxDelayDays,
    buybackCrossoverRootProp,
    buybackCrossoverDays: primary.buybackCrossoverDays,
    netPositiveRootProp,
    netPositiveViaHalving,
    netPositiveDays: primary.netPositiveDays,
    currentLpTaoPerDay: currentState.lpTaoPerDay,
    currentChainBuyTaoPerDay: currentState.chainBuyTaoPerDay,
    currentNetBuyTaoPerDay: currentState.netBuyTaoPerDay,
    targetLpTaoPerDay: targetState.lpTaoPerDay,
    targetChainBuyTaoPerDay: targetState.chainBuyTaoPerDay,
    targetNetBuyTaoPerDay: targetState.netBuyTaoPerDay,
    chainBuyGainAtTarget: Math.max(0, targetState.chainBuyTaoPerDay - currentState.chainBuyTaoPerDay),
    series: primary.series,
    alphaOutOnlySeries: alphaOutOnly.series,
    milestones,
  };
}

// --- Conviction locks & ownership takeover risk model ---

export const CONVICTION_TAKEOVER_SHARE = 0.18;
export const CONVICTION_MIN_SUBNET_AGE_BLOCKS = 2_629_800; // 1 year (~365.25d at 12s/block)
export const TAOSTATS_FREE_TIER_LIMIT = 5;
export const TAOSTATS_RATE_LIMIT_WINDOW_MS = 60_000;

export type ConvictionLockRow = {
  netuid: number;
  coldkey: string;
  hotkey: string;
  amountLockedAlpha: number;
  amountTao: number;
  convictionAlpha: number;
  isOwnerColdkey: boolean;
  isOwnerHotkey: boolean;
  perpetual: boolean;
  blockNumber: number;
  timestamp: string;
};

export type ConvictionHotkeyRisk =
  | "owner"
  | "usurper-active"
  | "usurper-maturing"
  | "challenger-watch"
  | "supporter";

export type ConvictionHotkeyGroup = {
  hotkey: string;
  isOwnerHotkey: boolean;
  hasOwnerColdkey: boolean;
  totalConvictionAlpha: number;
  totalLockedAlpha: number;
  totalLockedTao: number;
  convictionShareOfEligible: number;
  lockedShareOfEligible: number;
  convictionMaturityRatio: number;
  perpetualLockedAlpha: number;
  decayingLockedAlpha: number;
  allPerpetual: boolean;
  lockCount: number;
  riskStatus: ConvictionHotkeyRisk;
  locks: ConvictionLockRow[];
};

export type ConvictionOverallRisk = "critical" | "elevated" | "guarded" | "uncontested";

export type EligibleAlphaSource = "alpha_staked" | "alpha_out_net" | "total_alpha_fallback";

export type SubnetConvictionAnalysis = {
  netuid: number;
  eligibleAlpha: number;
  eligibleAlphaSource: EligibleAlphaSource;
  takeoverThresholdAlpha: number;
  registrationBlockNumber: number | null;
  currentBlock: number | null;
  ageBlocks: number | null;
  ageDays: number | null;
  ageGatePassed: boolean | null;
  blocksUntilAgeGate: number | null;
  daysUntilAgeGate: number | null;
  ownerColdkey: string | null;
  ownerHotkey: string | null;
  totalLockedAlpha: number;
  totalLockedTao: number;
  totalConvictionAlpha: number;
  ownerTotalConvictionAlpha: number;
  ownerTotalLockedAlpha: number;
  ownerConvictionShare: number;
  ownerLockedShare: number;
  ownerLockCount: number;
  hotkeyGroups: ConvictionHotkeyGroup[];
  ownerGroups: ConvictionHotkeyGroup[];
  challengerGroups: ConvictionHotkeyGroup[];
  topChallenger: ConvictionHotkeyGroup | null;
  topChallengerByLocked: ConvictionHotkeyGroup | null;
  overallRisk: ConvictionOverallRisk;
  totalLocks: number;
};

export function resolveEligibleAlphaForConviction(subnet: Pick<
  ModeledSubnetPoint,
  "alphaStaked" | "alphaOut" | "protocolAlpha" | "totalAlpha"
>): { eligibleAlpha: number; source: EligibleAlphaSource } {
  if (typeof subnet.alphaStaked === "number" && Number.isFinite(subnet.alphaStaked) && subnet.alphaStaked > 0) {
    return { eligibleAlpha: subnet.alphaStaked, source: "alpha_staked" };
  }
  if (typeof subnet.alphaOut === "number" && Number.isFinite(subnet.alphaOut) && subnet.alphaOut > 0) {
    const protocol = typeof subnet.protocolAlpha === "number" && Number.isFinite(subnet.protocolAlpha)
      ? Math.max(0, subnet.protocolAlpha)
      : 0;
    const net = Math.max(0, subnet.alphaOut - protocol);
    if (net > 0) return { eligibleAlpha: net, source: "alpha_out_net" };
  }
  return { eligibleAlpha: Math.max(0, subnet.totalAlpha), source: "total_alpha_fallback" };
}

export function aggregateSubnetConviction(
  locks: ConvictionLockRow[],
  subnet: Pick<
    ModeledSubnetPoint,
    "netuid" | "totalAlpha" | "alphaStaked" | "alphaOut" | "protocolAlpha" | "registrationBlockNumber" | "ownerColdkey" | "ownerHotkey"
  >,
  options?: {
    currentBlock?: number | null;
    blocksPerDay?: number;
  },
): SubnetConvictionAnalysis {
  const blocksPerDay = options?.blocksPerDay ?? 7_200;
  const { eligibleAlpha, source: eligibleAlphaSource } = resolveEligibleAlphaForConviction(subnet);
  const takeoverThresholdAlpha = eligibleAlpha * CONVICTION_TAKEOVER_SHARE;

  const regBlock = typeof subnet.registrationBlockNumber === "number"
    && Number.isFinite(subnet.registrationBlockNumber)
    && subnet.registrationBlockNumber >= 0
    ? Math.trunc(subnet.registrationBlockNumber)
    : null;
  const maxLockBlock = locks.reduce((max, row) => Math.max(max, row.blockNumber || 0), 0);
  const currentBlock = typeof options?.currentBlock === "number"
    && Number.isFinite(options.currentBlock)
    && options.currentBlock > 0
    ? Math.max(Math.trunc(options.currentBlock), maxLockBlock)
    : maxLockBlock > 0
      ? maxLockBlock
      : null;

  const ageBlocks = regBlock !== null && currentBlock !== null && currentBlock >= regBlock
    ? currentBlock - regBlock
    : null;
  const ageDays = ageBlocks !== null ? ageBlocks / blocksPerDay : null;
  const ageGatePassed = ageBlocks !== null ? ageBlocks >= CONVICTION_MIN_SUBNET_AGE_BLOCKS : null;
  const blocksUntilAgeGate = ageBlocks !== null
    ? Math.max(0, CONVICTION_MIN_SUBNET_AGE_BLOCKS - ageBlocks)
    : null;
  const daysUntilAgeGate = blocksUntilAgeGate !== null ? blocksUntilAgeGate / blocksPerDay : null;

  const subnetLocks = locks.filter((row) => row.netuid === subnet.netuid);

  let ownerColdkey = subnet.ownerColdkey?.trim() || null;
  let ownerHotkey = subnet.ownerHotkey?.trim() || null;
  for (const row of subnetLocks) {
    if (!ownerColdkey && row.isOwnerColdkey && row.coldkey) ownerColdkey = row.coldkey;
    if (!ownerHotkey && row.isOwnerHotkey && row.hotkey) ownerHotkey = row.hotkey;
  }

  const groupMap = new Map<string, ConvictionLockRow[]>();
  for (const row of subnetLocks) {
    const key = row.hotkey || "unknown";
    const list = groupMap.get(key);
    if (list) list.push(row);
    else groupMap.set(key, [row]);
  }

  const rawGroups = [...groupMap.entries()].map(([hotkey, groupLocks]) => {
    const sortedLocks = [...groupLocks].sort(
      (a, b) => b.convictionAlpha - a.convictionAlpha || b.amountLockedAlpha - a.amountLockedAlpha,
    );
    const totalConvictionAlpha = sortedLocks.reduce((sum, item) => sum + Math.max(0, item.convictionAlpha), 0);
    const totalLockedAlpha = sortedLocks.reduce((sum, item) => sum + Math.max(0, item.amountLockedAlpha), 0);
    const totalLockedTao = sortedLocks.reduce((sum, item) => sum + Math.max(0, item.amountTao), 0);
    const perpetualLockedAlpha = sortedLocks.reduce(
      (sum, item) => sum + (item.perpetual ? Math.max(0, item.amountLockedAlpha) : 0),
      0,
    );
    const decayingLockedAlpha = Math.max(0, totalLockedAlpha - perpetualLockedAlpha);
    const isOwnerHotkey = sortedLocks.some((item) => item.isOwnerHotkey)
      || (ownerHotkey !== null && hotkey === ownerHotkey);
    const hasOwnerColdkey = sortedLocks.some((item) => item.isOwnerColdkey)
      || (ownerColdkey !== null && sortedLocks.some((item) => item.coldkey === ownerColdkey));
    const convictionShareOfEligible = eligibleAlpha > 0 ? totalConvictionAlpha / eligibleAlpha : 0;
    const lockedShareOfEligible = eligibleAlpha > 0 ? totalLockedAlpha / eligibleAlpha : 0;
    const convictionMaturityRatio = totalLockedAlpha > 0
      ? Math.min(1, totalConvictionAlpha / totalLockedAlpha)
      : 0;
    const allPerpetual = sortedLocks.length > 0 && sortedLocks.every((item) => item.perpetual);
    return {
      hotkey,
      isOwnerHotkey,
      hasOwnerColdkey,
      totalConvictionAlpha,
      totalLockedAlpha,
      totalLockedTao,
      convictionShareOfEligible,
      lockedShareOfEligible,
      convictionMaturityRatio,
      perpetualLockedAlpha,
      decayingLockedAlpha,
      allPerpetual,
      lockCount: sortedLocks.length,
      locks: sortedLocks,
    };
  });

  const ownerGroupsRaw = rawGroups.filter((group) => group.isOwnerHotkey || group.hasOwnerColdkey);
  const ownerTotalConvictionAlpha = ownerGroupsRaw.reduce((sum, group) => sum + group.totalConvictionAlpha, 0);
  const ownerTotalLockedAlpha = ownerGroupsRaw.reduce((sum, group) => sum + group.totalLockedAlpha, 0);
  const ownerLockCount = ownerGroupsRaw.reduce((sum, group) => sum + group.lockCount, 0);
  const ownerConvictionShare = eligibleAlpha > 0 ? ownerTotalConvictionAlpha / eligibleAlpha : 0;
  const ownerLockedShare = eligibleAlpha > 0 ? ownerTotalLockedAlpha / eligibleAlpha : 0;

  const hotkeyGroups: ConvictionHotkeyGroup[] = rawGroups
    .map((group) => {
      const isOwner = group.isOwnerHotkey || group.hasOwnerColdkey;
      let riskStatus: ConvictionHotkeyRisk;
      if (isOwner) {
        riskStatus = "owner";
      } else if (group.convictionShareOfEligible > CONVICTION_TAKEOVER_SHARE) {
        riskStatus = "usurper-active";
      } else if (group.lockedShareOfEligible > CONVICTION_TAKEOVER_SHARE) {
        riskStatus = "usurper-maturing";
      } else if (
        group.convictionShareOfEligible >= 0.05
        || group.lockedShareOfEligible >= 0.10
        || (group.totalConvictionAlpha > 0 && group.totalConvictionAlpha > ownerTotalConvictionAlpha)
      ) {
        riskStatus = "challenger-watch";
      } else {
        riskStatus = "supporter";
      }
      return { ...group, riskStatus };
    })
    .sort((a, b) => b.totalConvictionAlpha - a.totalConvictionAlpha || b.totalLockedAlpha - a.totalLockedAlpha);

  const ownerGroups = hotkeyGroups.filter((group) => group.riskStatus === "owner");
  const challengerGroups = hotkeyGroups.filter((group) => group.riskStatus !== "owner");
  const topChallenger = challengerGroups[0] ?? null;
  const topChallengerByLocked = challengerGroups.length > 0
    ? [...challengerGroups].sort((a, b) => b.totalLockedAlpha - a.totalLockedAlpha || b.totalConvictionAlpha - a.totalConvictionAlpha)[0]
    : null;

  const hasActiveUsurper = challengerGroups.some((group) => group.riskStatus === "usurper-active");
  const hasMaturingUsurper = challengerGroups.some((group) => group.riskStatus === "usurper-maturing");
  const challengerLeadsOwner = topChallenger !== null
    && topChallenger.totalConvictionAlpha > ownerTotalConvictionAlpha
    && topChallenger.convictionShareOfEligible >= 0.02;

  let overallRisk: ConvictionOverallRisk;
  if (hasActiveUsurper && ageGatePassed !== false) {
    overallRisk = "critical";
  } else if (hasActiveUsurper || hasMaturingUsurper || challengerLeadsOwner) {
    overallRisk = "elevated";
  } else if (challengerGroups.some((group) => group.riskStatus === "challenger-watch")) {
    overallRisk = "guarded";
  } else {
    overallRisk = "uncontested";
  }

  return {
    netuid: subnet.netuid,
    eligibleAlpha,
    eligibleAlphaSource,
    takeoverThresholdAlpha,
    registrationBlockNumber: regBlock,
    currentBlock,
    ageBlocks,
    ageDays,
    ageGatePassed,
    blocksUntilAgeGate,
    daysUntilAgeGate,
    ownerColdkey,
    ownerHotkey,
    totalLockedAlpha: hotkeyGroups.reduce((sum, group) => sum + group.totalLockedAlpha, 0),
    totalLockedTao: hotkeyGroups.reduce((sum, group) => sum + group.totalLockedTao, 0),
    totalConvictionAlpha: hotkeyGroups.reduce((sum, group) => sum + group.totalConvictionAlpha, 0),
    ownerTotalConvictionAlpha,
    ownerTotalLockedAlpha,
    ownerConvictionShare,
    ownerLockedShare,
    ownerLockCount,
    hotkeyGroups,
    ownerGroups,
    challengerGroups,
    topChallenger,
    topChallengerByLocked,
    overallRisk,
    totalLocks: subnetLocks.length,
  };
}

export function computeRateLimitCooldownMs(
  callTimestamps: number[],
  nowMs: number,
  options?: {
    limit?: number;
    windowMs?: number;
    neededCalls?: number;
    safetyBufferMs?: number;
  },
): number {
  const limit = Math.max(1, options?.limit ?? TAOSTATS_FREE_TIER_LIMIT);
  const windowMs = Math.max(1_000, options?.windowMs ?? TAOSTATS_RATE_LIMIT_WINDOW_MS);
  const neededCalls = Math.max(1, Math.min(limit, options?.neededCalls ?? 1));
  const safetyBufferMs = Math.max(0, options?.safetyBufferMs ?? 1_000);
  const recent = callTimestamps
    .filter((ts) => Number.isFinite(ts) && ts <= nowMs && nowMs - ts < windowMs)
    .sort((a, b) => a - b);
  if (recent.length + neededCalls <= limit) return 0;
  const excess = recent.length + neededCalls - limit;
  const expiringTimestamp = recent[excess - 1];
  return Math.max(0, expiringTimestamp + windowMs - nowMs + safetyBufferMs);
}

// --- Gamma pool status model (/v1/gamma/subnets & /v1/gamma/deposits) ---

export type GammaEmissionDestination = {
  targetNetuid: number;
  share: number;
};

export type GammaSubnetPoolRow = {
  netuid: number;
  gammaEnabled: boolean | null;
  gammaEmissionWhitelisted: boolean | null;
  gammaPrice: number | null;
  spotPrice: number;
  gammaMinted: number;
  gammaSpent: number;
  gammaOutstanding: number;
  gammaLooseBalance: number;
  gammaWrittenOff: number;
  taoSpentOnGamma: number;
  alphaBurnedTotal: number;
  alphaBurnedTaoSource: number;
  alphaBurnedStakeSource: number;
  depositCount: number;
  mintCount: number;
  spendCount: number;
  firstMintBlock: number | null;
  lastActivityBlock: number | null;
  emissionDestinations: GammaEmissionDestination[];
};

export type GammaDepositRow = {
  netuid: number;
  coldkey: string;
  hotkey: string;
  spender: string | null;
  balanceGamma: number;
  spendableNowGamma: number;
  dailySpendCapGamma: number | null;
  bucketAvailableGamma: number;
  latestEvents: string[];
  blockNumber: number;
  timestamp: string;
};

export type GammaPoolStatus = "active" | "enabled-idle" | "disabled" | "uninitialized";

export type GammaIncomingSource = {
  sourceNetuid: number;
  share: number;
};

export type GammaSubnetPoolSummary = {
  poolStatus: GammaPoolStatus;
  poolStatusLabel: string;
  utilizationRate: number;
  taoSourceBurnShare: number;
  stakeSourceBurnShare: number;
  emissionSourceBurnShare: number;
  mintValuationPrice: number | null;
  priceSpreadPct: number | null;
  outgoingDestinations: GammaEmissionDestination[];
  incomingSources: GammaIncomingSource[];
};

export type GammaNetworkTotals = {
  subnetCount: number;
  enabledCount: number;
  activeCount: number;
  whitelistedCount: number;
  totalMintedGamma: number;
  totalSpentGamma: number;
  totalOutstandingGamma: number;
  totalLooseGamma: number;
  totalTaoSpent: number;
  totalAlphaBurned: number;
  totalDeposits: number;
  utilizationRate: number;
};

export function classifyGammaPoolStatus(row: Pick<
  GammaSubnetPoolRow,
  "gammaEnabled" | "gammaMinted" | "gammaOutstanding" | "gammaLooseBalance"
> | null | undefined): { status: GammaPoolStatus; label: string } {
  if (!row) return { status: "uninitialized", label: "Pending live feed" };
  const hasActivity = row.gammaMinted > 0 || row.gammaOutstanding > 0 || row.gammaLooseBalance > 0;
  if (row.gammaEnabled === false) {
    return { status: "disabled", label: hasActivity ? "Disabled (legacy balance)" : "Minting disabled" };
  }
  if (hasActivity) return { status: "active", label: "Active pool" };
  if (row.gammaEnabled === true) return { status: "enabled-idle", label: "Enabled · No mints" };
  return { status: "uninitialized", label: "No Gamma state" };
}

export function summarizeGammaPool(
  row: GammaSubnetPoolRow | null | undefined,
  allRows: GammaSubnetPoolRow[],
  netuid: number,
  fallbackSpotPrice = 0,
): GammaSubnetPoolSummary {
  const { status: poolStatus, label: poolStatusLabel } = classifyGammaPoolStatus(row);
  const incomingSources: GammaIncomingSource[] = [];
  for (const peer of allRows) {
    for (const dest of peer.emissionDestinations) {
      if (dest.targetNetuid === netuid && dest.share > 0) {
        incomingSources.push({ sourceNetuid: peer.netuid, share: dest.share });
      }
    }
  }
  incomingSources.sort((a, b) => b.share - a.share || a.sourceNetuid - b.sourceNetuid);

  if (!row) {
    return {
      poolStatus,
      poolStatusLabel,
      utilizationRate: 0,
      taoSourceBurnShare: 0,
      stakeSourceBurnShare: 0,
      emissionSourceBurnShare: 0,
      mintValuationPrice: fallbackSpotPrice > 0 ? fallbackSpotPrice : null,
      priceSpreadPct: null,
      outgoingDestinations: [],
      incomingSources,
    };
  }

  const utilizationRate = row.gammaMinted > 0
    ? clamp(row.gammaSpent / row.gammaMinted, 0, 1)
    : 0;
  const burnedSum = row.alphaBurnedTotal > 0
    ? row.alphaBurnedTotal
    : row.alphaBurnedTaoSource + row.alphaBurnedStakeSource;
  const taoSourceBurnShare = burnedSum > 0
    ? clamp(row.alphaBurnedTaoSource / burnedSum, 0, 1)
    : 0;
  const stakeSourceBurnShare = burnedSum > 0
    ? clamp(row.alphaBurnedStakeSource / burnedSum, 0, 1)
    : 0;
  const emissionSourceBurnShare = burnedSum > 0
    ? clamp(1 - taoSourceBurnShare - stakeSourceBurnShare, 0, 1)
    : 0;
  const spot = row.spotPrice > 0 ? row.spotPrice : fallbackSpotPrice;
  const mintValuationPrice = row.gammaPrice !== null && spot > 0
    ? Math.min(row.gammaPrice, spot)
    : row.gammaPrice ?? (spot > 0 ? spot : null);
  const priceSpreadPct = row.gammaPrice !== null && spot > 0
    ? (row.gammaPrice - spot) / spot
    : null;

  return {
    poolStatus,
    poolStatusLabel,
    utilizationRate,
    taoSourceBurnShare,
    stakeSourceBurnShare,
    emissionSourceBurnShare,
    mintValuationPrice,
    priceSpreadPct,
    outgoingDestinations: [...row.emissionDestinations].sort(
      (a, b) => b.share - a.share || a.targetNetuid - b.targetNetuid,
    ),
    incomingSources,
  };
}

export function computeGammaNetworkTotals(rows: GammaSubnetPoolRow[]): GammaNetworkTotals {
  let enabledCount = 0;
  let activeCount = 0;
  let whitelistedCount = 0;
  let totalMintedGamma = 0;
  let totalSpentGamma = 0;
  let totalOutstandingGamma = 0;
  let totalLooseGamma = 0;
  let totalTaoSpent = 0;
  let totalAlphaBurned = 0;
  let totalDeposits = 0;

  for (const row of rows) {
    if (row.gammaEnabled === true) enabledCount++;
    if (classifyGammaPoolStatus(row).status === "active") activeCount++;
    if (row.gammaEmissionWhitelisted === true) whitelistedCount++;
    totalMintedGamma += Math.max(0, row.gammaMinted);
    totalSpentGamma += Math.max(0, row.gammaSpent);
    totalOutstandingGamma += Math.max(0, row.gammaOutstanding);
    totalLooseGamma += Math.max(0, row.gammaLooseBalance);
    totalTaoSpent += Math.max(0, row.taoSpentOnGamma);
    totalAlphaBurned += Math.max(0, row.alphaBurnedTotal);
    totalDeposits += Math.max(0, row.depositCount);
  }

  return {
    subnetCount: rows.length,
    enabledCount,
    activeCount,
    whitelistedCount,
    totalMintedGamma,
    totalSpentGamma,
    totalOutstandingGamma,
    totalLooseGamma,
    totalTaoSpent,
    totalAlphaBurned,
    totalDeposits,
    utilizationRate: totalMintedGamma > 0 ? clamp(totalSpentGamma / totalMintedGamma, 0, 1) : 0,
  };
}

export type IncomingGammaBuySource = {
  sourceNetuid: number;
  sourceName: string;
  share: number;
  sourceSpotPrice: number;
  alphaPerDay: number;
  taoPerBlock: number;
  taoPerDay: number;
};

export type IncomingGammaBuyAnalysis = {
  totalTaoPerBlock: number;
  totalTaoPerDay: number;
  sources: IncomingGammaBuySource[];
};

// Protocol-enforced incoming Gamma emission buys: peer subnets routing `share` of their
// `alpha_out` to `targetNetuid` have the chain auto-sell their alpha on their AMM for TAO
// and use that TAO to buy & burn `targetNetuid` alpha into Gamma at epoch.
export function calculateIncomingGammaBuys(
  targetNetuid: number,
  gammaRows: GammaSubnetPoolRow[],
  subnets: Pick<SubnetPoint, "netuid" | "name" | "totalAlpha" | "spotPrice" | "startupMode">[],
  blocksPerDay = 7200,
): IncomingGammaBuyAnalysis {
  if (!gammaRows.length) {
    return { totalTaoPerBlock: 0, totalTaoPerDay: 0, sources: [] };
  }
  const subnetMap = new Map(subnets.map((subnet) => [subnet.netuid, subnet]));
  const sources: IncomingGammaBuySource[] = [];
  for (const peer of gammaRows) {
    if (peer.netuid === targetNetuid) continue;
    const dest = peer.emissionDestinations.find((item) => item.targetNetuid === targetNetuid);
    if (!dest || dest.share <= 0) continue;
    const peerSubnet = subnetMap.get(peer.netuid);
    if (peerSubnet?.startupMode === true) continue;
    const sourceSpotPrice = peerSubnet && peerSubnet.spotPrice > 0
      ? peerSubnet.spotPrice
      : Math.max(0, peer.spotPrice);
    if (sourceSpotPrice <= 0) continue;
    const peerAlphaRate = alphaEmissionRate(peerSubnet?.totalAlpha ?? 0);
    const alphaPerBlock = peerAlphaRate * clamp(dest.share, 0, 1);
    const taoPerBlock = alphaPerBlock * sourceSpotPrice;
    const taoPerDay = taoPerBlock * blocksPerDay;
    if (taoPerBlock <= 0) continue;
    sources.push({
      sourceNetuid: peer.netuid,
      sourceName: peerSubnet?.name ?? `Subnet ${peer.netuid}`,
      share: dest.share,
      sourceSpotPrice,
      alphaPerDay: alphaPerBlock * blocksPerDay,
      taoPerBlock,
      taoPerDay,
    });
  }
  sources.sort((a, b) => b.taoPerDay - a.taoPerDay || a.sourceNetuid - b.sourceNetuid);
  const totalTaoPerBlock = sources.reduce((sum, item) => sum + item.taoPerBlock, 0);
  return {
    totalTaoPerBlock,
    totalTaoPerDay: totalTaoPerBlock * blocksPerDay,
    sources,
  };
}
