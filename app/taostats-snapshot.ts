import { MINER_FRACTION, SUBNETS as FALLBACK_SUBNETS } from "./emission-data.ts";
import { deriveRankGateBar, resolveMinerShare, type ModeledSubnetPoint } from "./emission-model.ts";

export const LIVE_GATE_RANK = 48;
export const LIVE_GATE_EXPONENT = 3;
const I96F32_SCALE = 2 ** 32;
const FALLBACK_NAMES = new Map(FALLBACK_SUBNETS.map((subnet) => [subnet.netuid, subnet.name]));

type TaoStatsEnvelope = { data?: unknown };
type TaoStatsRecord = Record<string, unknown>;

export type TaoStatsSnapshotPayload = {
  subnet: TaoStatsEnvelope;
  pool: TaoStatsEnvelope;
  pruning: TaoStatsEnvelope;
  hyperparameters?: TaoStatsEnvelope;
  identities?: TaoStatsEnvelope;
  price: TaoStatsEnvelope;
};

export type LiveSnapshot = {
  subnets: ModeledSubnetPoint[];
  taoUsd: number;
  taoPriceCapturedAt: string;
  capturedAt: string;
  blockMin: number;
  blockMax: number;
  gateBar: number;
  gateRank: number;
  gateExponent: number;
};

function rows(value?: TaoStatsEnvelope) {
  return Array.isArray(value?.data) ? value.data.filter(
    (item): item is TaoStatsRecord => Boolean(item) && typeof item === "object",
  ) : [];
}

function finite(value: unknown) {
  const number = typeof value === "number" ? value : Number(value);
  return Number.isFinite(number) ? number : 0;
}

function optionalFinite(value: unknown) {
  if (value === null || value === undefined || value === "") return null;
  const number = typeof value === "number" ? value : Number(value);
  return Number.isFinite(number) ? number : null;
}

function netuid(value: TaoStatsRecord) {
  return Math.trunc(finite(value.netuid));
}

function perToken(value: unknown) {
  return finite(value) / 1_000_000_000;
}

function fromI96F32(value: unknown) {
  return finite(value) / I96F32_SCALE;
}

export function buildLiveSnapshot(payload: TaoStatsSnapshotPayload): LiveSnapshot {
  const subnetRows = rows(payload.subnet);
  const poolRows = rows(payload.pool);
  const pruningRows = rows(payload.pruning);
  const hyperparameterRows = rows(payload.hyperparameters);
  const identityRows = rows(payload.identities);
  const priceRows = rows(payload.price);
  const pools = new Map(poolRows.map((row) => [netuid(row), row]));
  const pruning = new Map(pruningRows.map((row) => [netuid(row), row]));
  const hyperparameters = new Map(hyperparameterRows.map((row) => [netuid(row), row]));
  const identities = new Map(identityRows.map((row) => [netuid(row), row]));
  const hasHyperparameters = hyperparameterRows.length > 0;

  const subnets = subnetRows
    .filter((row) => {
      const id = netuid(row);
      const pool = pools.get(id);
      const hyper = hyperparameters.get(id);
      const hasStartupMode = typeof pool?.startup_mode === "boolean";
      const subtokenEnabled = hasHyperparameters
        ? hyper?.subnet_is_active === true
        : hasStartupMode
          ? pool.startup_mode === false
          : row.subtoken_enabled === true;
      const registrationAllowed = hasHyperparameters
        ? hyper?.registration_allowed === true
        : typeof row.registration_allowed === "boolean"
          ? row.registration_allowed === true
          : hasStartupMode
            ? pool.startup_mode === false
            : false;
      return id > 0
        && row.registration_block_number !== null
        && row.registration_block_number !== undefined
        && subtokenEnabled
        && registrationAllowed
        && Boolean(pool)
        && pruning.has(id);
    })
    .map((row): ModeledSubnetPoint => {
      const id = netuid(row);
      const pool = pools.get(id)!;
      const moving = pruning.get(id)!;
      const identity = identities.get(id);
      const identityName = typeof identity?.subnet_name === "string" ? identity.subnet_name.trim() : "";
      const poolName = typeof pool.name === "string" ? pool.name.trim() : "";
      const name = identityName && identityName.toLowerCase() !== "unknown"
        ? identityName
        : poolName || FALLBACK_NAMES.get(id) || `Subnet ${id}`;
      const ownerShare = optionalFinite(row.owner_share);
      const validatorShare = optionalFinite(row.validator_share);
      const burnShare = optionalFinite(row.burn_share);
      const recycleShare = optionalFinite(row.recycle_share);
      const gammaShare = optionalFinite(row.gamma_share);
      return {
        netuid: id,
        name,
        spotPrice: finite(pool.price),
        rootProportion: finite(pool.root_prop),
        totalAlpha: perToken(pool.total_alpha),
        totalTao: perToken(pool.tao_in_pool ?? pool.total_tao),
        emissionEnabled: pool.subnet_emission_enabled === true,
        emaPrice: fromI96F32(moving.moving_price),
        minerBurned: Math.min(1, Math.max(0, finite(row.incentive_burn))),
        minerShare: resolveMinerShare(optionalFinite(row.miner_share), MINER_FRACTION),
        ...(ownerShare !== null ? { ownerShare: Math.min(1, Math.max(0, ownerShare)) } : {}),
        ...(validatorShare !== null ? { validatorShare: Math.min(1, Math.max(0, validatorShare)) } : {}),
        ...(burnShare !== null ? { burnShare: Math.min(1, Math.max(0, burnShare)) } : {}),
        ...(recycleShare !== null ? { recycleShare: Math.min(1, Math.max(0, recycleShare)) } : {}),
        ...(gammaShare !== null ? { gammaShare: Math.min(1, Math.max(0, gammaShare)) } : {}),
        emaFromReference: false,
      };
    })
    .filter((subnet) => subnet.emaPrice >= 0 && subnet.spotPrice > 0)
    .sort((a, b) => a.netuid - b.netuid);

  if (!subnets.length) throw new Error("TaoStats returned no eligible subnet records.");

  const blockNumbers = [...subnetRows, ...poolRows, ...pruningRows, ...hyperparameterRows]
    .map((row) => finite(row.block_number))
    .filter((block) => block > 0);
  const timestamps = [...subnetRows, ...poolRows, ...pruningRows, ...hyperparameterRows]
    .map((row) => typeof row.timestamp === "string" ? row.timestamp : "")
    .filter(Boolean)
    .sort();
  const price = priceRows[0] ?? {};
  const taoUsd = finite(price.price);
  if (taoUsd <= 0) throw new Error("TaoStats returned an invalid TAO price.");

  return {
    subnets,
    taoUsd,
    taoPriceCapturedAt: typeof price.created_at === "string"
      ? price.created_at
      : typeof price.updated_at === "string"
        ? price.updated_at
        : typeof price.last_updated === "string" ? price.last_updated : timestamps.at(-1) ?? new Date().toISOString(),
    capturedAt: timestamps.at(-1) ?? new Date().toISOString(),
    blockMin: Math.min(...blockNumbers),
    blockMax: Math.max(...blockNumbers),
    gateBar: deriveRankGateBar(subnets, LIVE_GATE_RANK),
    gateRank: LIVE_GATE_RANK,
    gateExponent: LIVE_GATE_EXPONENT,
  };
}
