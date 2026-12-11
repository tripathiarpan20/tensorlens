import { MINER_FRACTION, type SubnetPoint } from "./emission-data.ts";

export type EmissionWeightSlot = "burn" | "recycle" | "owner" | "validator" | "miner";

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
  maxBurnRecycle: 0.33,
  minOwner: 0,
  leasedMinOwner: 0.18,
  maxOwner: 0.33,
  maxValidator: 0.50,
  minMiner: 0.33,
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
  const gamma = Math.min(1, Math.max(0, weights.gamma));
  const budget = Math.max(0, 1 - gamma);
  const rootBaselineShare = calculateRootBaselineShare(rootProportion);
  const validatorMin = Math.min(EMISSION_WEIGHT_LIMITS.maxValidator, getValidatorFloor(rootProportion));
  const ownerMin = leased ? EMISSION_WEIGHT_LIMITS.leasedMinOwner : EMISSION_WEIGHT_LIMITS.minOwner;
  const minerMin = Math.min(EMISSION_WEIGHT_LIMITS.minMiner, budget);
  const ownerMax = Math.min(EMISSION_WEIGHT_LIMITS.maxOwner, Math.max(ownerMin, budget - minerMin - validatorMin));
  const validatorMax = Math.min(EMISSION_WEIGHT_LIMITS.maxValidator, Math.max(validatorMin, budget - minerMin - ownerMin));
  const maxBurnRecycleTotal = Math.min(
    EMISSION_WEIGHT_LIMITS.maxBurnRecycle,
    Math.max(0, budget - minerMin - ownerMin - validatorMin),
  );
  const burnMax = Math.max(0, Math.min(maxBurnRecycleTotal, maxBurnRecycleTotal - weights.recycle));
  const recycleMax = Math.max(0, Math.min(maxBurnRecycleTotal, maxBurnRecycleTotal - weights.burn));
  const minerMax = Math.max(minerMin, budget - ownerMin - validatorMin);

  return {
    rootBaselineShare,
    gamma,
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
  if (weights.burn + weights.recycle > EMISSION_WEIGHT_LIMITS.maxBurnRecycle + eps) {
    errors.push("Burn + recycle exceeds the 33% chain cap (BurnRecycleEmissionAboveMaximum).");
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
    errors.push("Miner slot cannot fall below the 33% chain floor.");
  }
  const sum = weights.burn + weights.recycle + weights.owner + weights.validator + weights.miner + weights.gamma;
  if (Math.abs(sum - 1) > 1e-3) {
    errors.push(`All slots plus gamma must sum to 100% (currently ${(sum * 100).toFixed(2)}%).`);
  }

  const rootShare = Math.min(Math.max(0, weights.validator), rootBaselineShare);
  const alphaValidatorShare = Math.max(0, weights.validator - rootShare);

  return {
    valid: errors.length === 0,
    errors,
    rootBaselineShare,
    rootShare,
    alphaValidatorShare,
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
  const gamma = clamp(current.gamma, 0, 1);
  next.gamma = gamma;
  const budget = Math.max(0, 1 - gamma);
  const validatorMin = getValidatorFloor(rootProportion);
  const ownerMin = leased ? EMISSION_WEIGHT_LIMITS.leasedMinOwner : EMISSION_WEIGHT_LIMITS.minOwner;
  const minerMin = Math.min(EMISSION_WEIGHT_LIMITS.minMiner, budget);
  const maxBurnRecycle = Math.min(
    EMISSION_WEIGHT_LIMITS.maxBurnRecycle,
    Math.max(0, budget - minerMin - ownerMin - validatorMin),
  );

  const mins: Record<EmissionWeightSlot, number> = {
    burn: 0,
    recycle: 0,
    owner: ownerMin,
    validator: validatorMin,
    miner: minerMin,
  };
  const maxs: Record<EmissionWeightSlot, number> = {
    burn: maxBurnRecycle,
    recycle: maxBurnRecycle,
    owner: Math.min(EMISSION_WEIGHT_LIMITS.maxOwner, Math.max(ownerMin, budget - minerMin - validatorMin)),
    validator: Math.min(EMISSION_WEIGHT_LIMITS.maxValidator, Math.max(validatorMin, budget - minerMin - ownerMin)),
    miner: Math.max(minerMin, budget - ownerMin - validatorMin),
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

  for (const key of ["burn", "recycle", "owner", "validator", "miner"] as EmissionWeightSlot[]) {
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

  const currentSum = next.burn + next.recycle + next.owner + next.validator + next.miner;
  let residual = budget - currentSum;

  const coreOthers = (["owner", "validator", "miner"] as EmissionWeightSlot[]).filter(
    (key) => key !== slot && !locked.has(key),
  );
  const burnRecycleOthers = (["burn", "recycle"] as EmissionWeightSlot[]).filter(
    (key) => key !== slot && !locked.has(key),
  );

  if (residual < 0) {
    residual = distributeDelta(next, burnRecycleOthers, residual, mins, maxs);
    residual = distributeDelta(next, coreOthers, residual, mins, maxs);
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

export type EmissionWeightPreset = "reference" | "historical" | "min-miner" | "max-burn";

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
  const gamma = clamp(reference.gamma, 0, 1);
  const budget = Math.max(0, 1 - gamma);
  const validatorMin = getValidatorFloor(rootProportion);
  const ownerMin = leased ? EMISSION_WEIGHT_LIMITS.leasedMinOwner : EMISSION_WEIGHT_LIMITS.minOwner;

  if (preset === "historical") {
    const base: EmissionWeights = {
      burn: 0,
      recycle: 0,
      owner: 0.18 * budget,
      validator: 0.41 * budget,
      miner: 0.41 * budget,
      gamma,
    };
    return setEmissionWeightSlot(base, "validator", Math.max(base.validator, validatorMin), rootProportion, leased);
  }

  if (preset === "min-miner") {
    return setEmissionWeightSlot(reference, "miner", EMISSION_WEIGHT_LIMITS.minMiner, rootProportion, leased);
  }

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
  };
}

// An explicit sensitivity assumption, not a forecast of EMA convergence.
export function applyAlphaPriceScenario(
  subnets: SubnetPoint[],
  netuid: number,
  targetPrice: number | null,
  scaleEma = false,
) {
  if (targetPrice === null || !Number.isFinite(targetPrice) || targetPrice < 1e-9) return subnets;
  return subnets.map((subnet) => subnet.netuid === netuid ? {
    ...subnet,
    spotPrice: targetPrice,
    emaPrice: scaleEma && subnet.spotPrice > 0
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

export function alphaEmissionRate(totalAlpha: number) {
  let rate = 1;
  let threshold = 10_500_000;
  while (totalAlpha >= threshold && rate > 1 / 1024) {
    rate /= 2;
    threshold = 21_000_000 - (21_000_000 - threshold) / 2;
  }
  return rate;
}

export function calculateTaoShare(
  subnets: SubnetPoint[],
  gateBar: number,
  gateExponent: number,
  selectedNetuid: number,
  selectedBurn: number,
) {
  const emaTotal = subnets.reduce((sum, subnet) => sum + subnet.emaPrice, 0);
  const adjusted = subnets.map((subnet) => {
    const burn = subnet.netuid === selectedNetuid ? selectedBurn : subnet.minerBurned;
    return {
      subnet,
      weight: emaTotal > 0
        ? (subnet.emaPrice / emaTotal) * (1 - Math.min(1, Math.max(0, burn)))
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

export function solveBurnForShare(
  subnets: SubnetPoint[],
  gateBar: number,
  gateExponent: number,
  netuid: number,
  targetShare: number,
) {
  let low = 0;
  let high = 1;
  const highShare = calculateTaoShare(subnets, gateBar, gateExponent, netuid, low);
  if (targetShare >= highShare) return 0;
  if (targetShare <= calculateTaoShare(subnets, gateBar, gateExponent, netuid, high)) return 1;
  for (let i = 0; i < 48; i++) {
    const mid = (low + high) / 2;
    const share = calculateTaoShare(subnets, gateBar, gateExponent, netuid, mid);
    if (share > targetShare) low = mid;
    else high = mid;
  }
  return (low + high) / 2;
}

export function deriveRankGateBar(
  subnets: Pick<SubnetPoint, "emaPrice" | "minerBurned">[],
  rank: number,
) {
  const total = subnets.reduce((sum, subnet) => sum + subnet.emaPrice, 0);
  if (total <= 0 || rank <= 0) return 0;
  const weights = subnets.map(
    (subnet) => (subnet.emaPrice / total) * (1 - Math.min(1, Math.max(0, subnet.minerBurned))),
  );
  const weightTotal = weights.reduce((sum, weight) => sum + weight, 0);
  if (weightTotal <= 0) return 0;
  const positiveShares = weights
    .map((weight) => weight / weightTotal)
    .filter((share) => share > 0)
    .sort((a, b) => b - a);
  return positiveShares[Math.min(rank, positiveShares.length) - 1] ?? 0;
}

export const DEFAULT_ROOT_STAKE_WEIGHT = 1_013_100;
export const DEFAULT_MATURE_ROOT_PROPORTION = 0.133;
export const MAX_ALPHA_SUPPLY = 21_000_000;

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
  const recycleShare = clamp(options?.recycleShare ?? subnet.recycleShare ?? 0, 0, 0.33);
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
