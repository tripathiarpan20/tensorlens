import {
  MINER_FRACTION,
  SUBNETS as FALLBACK_SUBNETS,
  V509_FLOW_REPLAY,
} from "./emission-data.ts";
import {
  deriveRankGateBar,
  resolveMinerShare,
  type ConvictionLockRow,
  type GammaDepositRow,
  type GammaEmissionDestination,
  type GammaSubnetPoolRow,
  type ModeledSubnetPoint,
} from "./emission-model.ts";

export const LIVE_GATE_RANK = 48;
export const LIVE_GATE_EXPONENT = 3;
const I96F32_SCALE = 2 ** 32;
const FALLBACK_NAMES = new Map(FALLBACK_SUBNETS.map((subnet) => [subnet.netuid, subnet.name]));

type TaoStatsEnvelope = {
  data?: unknown;
  pagination?: {
    total_items?: unknown;
    current_page?: unknown;
    total_pages?: unknown;
  };
};
type TaoStatsRecord = Record<string, unknown>;

export type TaoStatsSnapshotPayload = {
  subnet: TaoStatsEnvelope;
  pool: TaoStatsEnvelope;
  pruning: TaoStatsEnvelope;
  hyperparameters?: TaoStatsEnvelope;
  identities?: TaoStatsEnvelope;
  price: TaoStatsEnvelope;
  apiCallsMade?: number;
};

export type LiveSnapshot = {
  subnets: ModeledSubnetPoint[];
  inactiveSubnets?: ModeledSubnetPoint[];
  taoUsd: number;
  taoPriceCapturedAt: string;
  capturedAt: string;
  blockMin: number;
  blockMax: number;
  gateBar: number;
  gateRank: number;
  gateExponent: number;
  apiCallsMade?: number;
};

export type ConvictionSnapshot = {
  netuid: number | null;
  locks: ConvictionLockRow[];
  totalItems: number;
  blockNumber: number;
  capturedAt: string;
};

export type GammaSubnetsSnapshot = {
  subnets: GammaSubnetPoolRow[];
  totalItems: number;
  lastActivityBlock: number;
  capturedAt: string;
};

export type GammaDepositsSnapshot = {
  netuid: number | null;
  deposits: GammaDepositRow[];
  totalItems: number;
  blockNumber: number;
  capturedAt: string;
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

function optionalBoolean(value: unknown) {
  return typeof value === "boolean" ? value : null;
}

function optionalString(value: unknown) {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed ? trimmed : null;
}

function optionalPerToken(value: unknown) {
  const num = optionalFinite(value);
  return num !== null && num >= 0 ? num / 1_000_000_000 : null;
}

function optionalSignedTao(value: unknown) {
  const num = optionalFinite(value);
  if (num === null) return null;
  const isIntegerLike = typeof value === "string"
    ? /^-?\d+$/.test(value.trim())
    : Number.isInteger(num);
  return isIntegerLike && Math.abs(num) >= 1_000_000 ? num / 1_000_000_000 : num;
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

  const mapSubnetRow = (
    row: TaoStatsRecord,
    pool: TaoStatsRecord,
    eligible: boolean,
  ): ModeledSubnetPoint => {
    const id = netuid(row);
    const moving = pruning.get(id);
    const hyper = hyperparameters.get(id);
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
    const registrationBlockNumber = optionalFinite(row.registration_block_number ?? moving?.registered_at_block);
    const startupMode = optionalBoolean(pool.startup_mode);
    const subnetIsActive = hasHyperparameters
      ? optionalBoolean(hyper?.subnet_is_active)
      : startupMode !== null
        ? !startupMode
        : optionalBoolean(row.subtoken_enabled);
    const registrationAllowed = hasHyperparameters
      ? optionalBoolean(hyper?.registration_allowed)
      : optionalBoolean(row.registration_allowed) ?? (startupMode !== null ? !startupMode : null);
    const isImmune = optionalBoolean(moving?.is_immune ?? moving?.immune);
    const immunityBlocksRemaining = optionalFinite(moving?.immunity_blocks_remaining);
    const rawRootProp = optionalFinite(pool.root_prop);
    const totalAlpha = perToken(pool.total_alpha);
    const alphaStaked = optionalPerToken(pool.alpha_staked);
    const alphaOut = optionalPerToken(pool.alpha_out);
    const alphaInPool = optionalPerToken(pool.alpha_in_pool);
    const protocolAlpha = optionalPerToken(pool.subnet_protocol_alpha);
    const ownerColdkey = optionalString(row.owner);
    const ownerHotkey = optionalString(row.owner_hotkey);
    const totalTao = perToken(pool.tao_in_pool ?? pool.total_tao);
    const liveCreditedFlow = optionalSignedTao(
      row.credited_flow ?? pool.credited_flow ?? row.credited_tao ?? pool.credited_tao,
    );
    const liveUnmaturedFlow = optionalSignedTao(
      row.unmatured_flow ?? pool.unmatured_flow ?? row.pending_tao ?? pool.pending_tao,
    );
    const livePendingFraction = optionalFinite(
      row.pending_flow_fraction ?? pool.pending_flow_fraction,
    );
    const replayFlow = V509_FLOW_REPLAY[id];
    const resolvedCreditedFlow = liveCreditedFlow ?? replayFlow?.creditedTao;
    const resolvedPendingFraction = livePendingFraction !== null
      ? Math.min(1, Math.max(0, livePendingFraction))
      : liveUnmaturedFlow !== null && liveUnmaturedFlow >= 0 && totalTao > 0
        ? Math.min(1, Math.max(0, liveUnmaturedFlow / totalTao))
        : replayFlow?.pendingFraction;
    const flowFromReplay = liveCreditedFlow === null
      && liveUnmaturedFlow === null
      && livePendingFraction === null
      && Boolean(replayFlow);
    return {
      netuid: id,
      name,
      spotPrice: Math.max(0, finite(pool.price)),
      rootProportion: rawRootProp !== null ? Math.min(1, Math.max(0, rawRootProp)) : (totalAlpha <= 0 ? 1 : 0),
      totalAlpha,
      totalTao,
      emissionEnabled: eligible && pool.subnet_emission_enabled === true,
      emaPrice: moving ? Math.max(0, fromI96F32(moving.moving_price)) : 0,
      minerBurned: Math.min(1, Math.max(0, finite(row.incentive_burn))),
      minerShare: resolveMinerShare(optionalFinite(row.miner_share), MINER_FRACTION),
      ...(ownerShare !== null ? { ownerShare: Math.min(1, Math.max(0, ownerShare)) } : {}),
      ...(validatorShare !== null ? { validatorShare: Math.min(1, Math.max(0, validatorShare)) } : {}),
      ...(burnShare !== null ? { burnShare: Math.min(1, Math.max(0, burnShare)) } : {}),
      ...(recycleShare !== null ? { recycleShare: Math.min(1, Math.max(0, recycleShare)) } : {}),
      ...(gammaShare !== null ? { gammaShare: Math.min(1, Math.max(0, gammaShare)) } : {}),
      ...(registrationBlockNumber !== null && registrationBlockNumber >= 0
        ? { registrationBlockNumber: Math.trunc(registrationBlockNumber) }
        : {}),
      ...(startupMode !== null ? { startupMode } : {}),
      ...(subnetIsActive !== null ? { subnetIsActive } : {}),
      ...(registrationAllowed !== null ? { registrationAllowed } : {}),
      ...(isImmune !== null ? { isImmune } : {}),
      ...(immunityBlocksRemaining !== null && immunityBlocksRemaining >= 0
        ? { immunityBlocksRemaining: Math.trunc(immunityBlocksRemaining) }
        : {}),
      ...(ownerColdkey ? { ownerColdkey } : {}),
      ...(ownerHotkey ? { ownerHotkey } : {}),
      ...(alphaStaked !== null ? { alphaStaked } : {}),
      ...(alphaOut !== null ? { alphaOut } : {}),
      ...(alphaInPool !== null ? { alphaInPool } : {}),
      ...(protocolAlpha !== null ? { protocolAlpha } : {}),
      ...(typeof resolvedCreditedFlow === "number" ? { creditedFlowTao: resolvedCreditedFlow } : {}),
      ...(typeof resolvedPendingFraction === "number" ? { pendingFlowFraction: resolvedPendingFraction } : {}),
      flowFromReplay,
      emissionEligible: eligible,
      emaFromReference: false,
    };
  };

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
    .map((row) => mapSubnetRow(row, pools.get(netuid(row))!, true))
    .filter((subnet) => subnet.emaPrice >= 0 && subnet.spotPrice > 0)
    .sort((a, b) => a.netuid - b.netuid);

  const eligibleNetuids = new Set(subnets.map((subnet) => subnet.netuid));
  const inactiveByNetuid = new Map<number, ModeledSubnetPoint>();
  for (const row of subnetRows) {
    const id = netuid(row);
    if (id <= 0 || eligibleNetuids.has(id)) continue;
    const pool = pools.get(id);
    if (!pool) continue;
    inactiveByNetuid.set(id, mapSubnetRow(row, pool, false));
  }
  for (const pool of poolRows) {
    const id = netuid(pool);
    if (id <= 0 || eligibleNetuids.has(id) || inactiveByNetuid.has(id)) continue;
    inactiveByNetuid.set(id, mapSubnetRow({ netuid: id }, pool, false));
  }
  const inactiveSubnets = [...inactiveByNetuid.values()].sort((a, b) => a.netuid - b.netuid);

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
    inactiveSubnets,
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
    ...(typeof payload.apiCallsMade === "number" && payload.apiCallsMade > 0
      ? { apiCallsMade: Math.trunc(payload.apiCallsMade) }
      : {}),
  };
}

export function buildConvictionSnapshot(
  envelope: TaoStatsEnvelope,
  requestedNetuid: number | null = null,
): ConvictionSnapshot {
  const rawRows = rows(envelope);
  const locks: ConvictionLockRow[] = rawRows
    .map((row): ConvictionLockRow | null => {
      const id = netuid(row);
      const coldkey = optionalString(row.coldkey);
      const hotkey = optionalString(row.hotkey);
      if (!coldkey || !hotkey || id < 0) return null;
      return {
        netuid: id,
        coldkey,
        hotkey,
        amountLockedAlpha: Math.max(0, perToken(row.amount_locked)),
        amountTao: Math.max(0, perToken(row.amount_tao)),
        convictionAlpha: Math.max(0, perToken(row.conviction)),
        isOwnerColdkey: row.is_owner_coldkey === true,
        isOwnerHotkey: row.is_owner_hotkey === true,
        perpetual: row.perpetual === true,
        blockNumber: Math.max(0, Math.trunc(finite(row.block_number))),
        timestamp: typeof row.timestamp === "string" ? row.timestamp : "",
      };
    })
    .filter((row): row is ConvictionLockRow => row !== null)
    .sort((a, b) => b.convictionAlpha - a.convictionAlpha || b.amountLockedAlpha - a.amountLockedAlpha);

  const blockNumber = locks.reduce((max, row) => Math.max(max, row.blockNumber), 0);
  const timestamps = locks.map((row) => row.timestamp).filter(Boolean).sort();
  const totalItemsRaw = optionalFinite(envelope.pagination?.total_items);
  const totalItems = totalItemsRaw !== null && totalItemsRaw >= locks.length
    ? Math.trunc(totalItemsRaw)
    : locks.length;

  return {
    netuid: requestedNetuid,
    locks,
    totalItems,
    blockNumber,
    capturedAt: timestamps.at(-1) ?? new Date().toISOString(),
  };
}

const U64_MAX_BIGINT = 18_446_744_073_709_551_615n;

function parseU64ShareWeight(value: unknown) {
  if (typeof value === "string" && /^\d+$/.test(value.trim())) {
    try {
      const raw = BigInt(value.trim());
      if (raw <= 0n) return 0;
      if (raw >= U64_MAX_BIGINT) return 1;
      // Scale to 1e9 precision before Number conversion to keep full accuracy.
      const scaled = (raw * 1_000_000_000n) / U64_MAX_BIGINT;
      return Math.min(1, Math.max(0, Number(scaled) / 1_000_000_000));
    } catch {
      return 0;
    }
  }
  const num = optionalFinite(value);
  if (num === null || num <= 0) return 0;
  return num > 1 ? Math.min(1, num / Number(U64_MAX_BIGINT)) : Math.min(1, num);
}

function parseGammaEmissionDestinations(value: unknown): GammaEmissionDestination[] {
  if (!Array.isArray(value)) return [];
  const destinations: GammaEmissionDestination[] = [];
  for (const entry of value) {
    if (!entry || typeof entry !== "object") continue;
    const record = entry as TaoStatsRecord;
    const targetNetuid = optionalFinite(record.target_netuid);
    const share = parseU64ShareWeight(record.share);
    if (targetNetuid !== null && targetNetuid >= 0 && share > 0) {
      destinations.push({
        targetNetuid: Math.trunc(targetNetuid),
        share,
      });
    }
  }
  return destinations.sort((a, b) => b.share - a.share || a.targetNetuid - b.targetNetuid);
}

export function buildGammaSubnetsSnapshot(envelope: TaoStatsEnvelope): GammaSubnetsSnapshot {
  const rawRows = rows(envelope);
  const subnets: GammaSubnetPoolRow[] = rawRows
    .map((row): GammaSubnetPoolRow | null => {
      const id = optionalFinite(row.netuid);
      if (id === null || id < 0) return null;
      const firstMint = optionalFinite(row.first_mint_block);
      const lastActivity = optionalFinite(row.last_activity_block);
      const gammaPrice = optionalFinite(row.gamma_price);
      return {
        netuid: Math.trunc(id),
        gammaEnabled: optionalBoolean(row.gamma_enabled),
        gammaEmissionWhitelisted: optionalBoolean(row.gamma_emission_whitelisted),
        gammaPrice: gammaPrice !== null && gammaPrice >= 0 ? gammaPrice : null,
        spotPrice: Math.max(0, finite(row.price)),
        gammaMinted: Math.max(0, finite(row.gamma_minted ?? row.gamma_bought)),
        gammaSpent: Math.max(0, finite(row.gamma_spent ?? row.gamma_with_services)),
        gammaOutstanding: Math.max(0, finite(row.gamma_outstanding ?? row.gamma_unassigned)),
        gammaLooseBalance: Math.max(0, finite(row.gamma_loose_balance)),
        gammaWrittenOff: Math.max(0, finite(row.gamma_written_off)),
        taoSpentOnGamma: Math.max(0, perToken(row.tao_spent_on_gamma)),
        alphaBurnedTotal: Math.max(0, perToken(row.alpha_burned_for_gamma)),
        alphaBurnedTaoSource: Math.max(0, perToken(row.alpha_burned_for_gamma_tao_source)),
        alphaBurnedStakeSource: Math.max(0, perToken(row.alpha_burned_for_gamma_stake_source)),
        depositCount: Math.max(0, Math.trunc(finite(row.deposit_count))),
        mintCount: Math.max(0, Math.trunc(finite(row.mint_count))),
        spendCount: Math.max(0, Math.trunc(finite(row.spend_count))),
        firstMintBlock: firstMint !== null && firstMint >= 0 ? Math.trunc(firstMint) : null,
        lastActivityBlock: lastActivity !== null && lastActivity >= 0 ? Math.trunc(lastActivity) : null,
        emissionDestinations: parseGammaEmissionDestinations(row.gamma_emission_shares),
      };
    })
    .filter((row): row is GammaSubnetPoolRow => row !== null)
    .sort((a, b) => a.netuid - b.netuid);

  const lastActivityBlock = subnets.reduce(
    (max, row) => Math.max(max, row.lastActivityBlock ?? 0),
    0,
  );
  const totalItemsRaw = optionalFinite(envelope.pagination?.total_items);
  const totalItems = totalItemsRaw !== null && totalItemsRaw >= subnets.length
    ? Math.trunc(totalItemsRaw)
    : subnets.length;

  return {
    subnets,
    totalItems,
    lastActivityBlock,
    capturedAt: new Date().toISOString(),
  };
}

export function buildGammaDepositsSnapshot(
  envelope: TaoStatsEnvelope,
  requestedNetuid: number | null = null,
): GammaDepositsSnapshot {
  const rawRows = rows(envelope);
  const deposits: GammaDepositRow[] = rawRows
    .map((row): GammaDepositRow | null => {
      const id = optionalFinite(row.netuid);
      const coldkey = optionalString(row.coldkey);
      const hotkey = optionalString(row.hotkey);
      if (id === null || id < 0 || !coldkey || !hotkey) return null;
      const cap = optionalFinite(row.daily_spend_cap);
      const events = Array.isArray(row.change)
        ? row.change.filter((item): item is string => typeof item === "string" && item.trim().length > 0)
        : [];
      return {
        netuid: Math.trunc(id),
        coldkey,
        hotkey,
        spender: optionalString(row.spender),
        balanceGamma: Math.max(0, finite(row.balance)),
        spendableNowGamma: Math.max(0, finite(row.spendable_now)),
        dailySpendCapGamma: cap !== null && cap >= 0 ? cap : null,
        bucketAvailableGamma: Math.max(0, finite(row.bucket_available)),
        latestEvents: events,
        blockNumber: Math.max(0, Math.trunc(finite(row.spendable_block ?? row.block_number))),
        timestamp: typeof row.timestamp === "string" ? row.timestamp : "",
      };
    })
    .filter((row): row is GammaDepositRow => row !== null)
    .sort((a, b) => b.balanceGamma - a.balanceGamma || b.spendableNowGamma - a.spendableNowGamma);

  const blockNumber = deposits.reduce((max, row) => Math.max(max, row.blockNumber), 0);
  const timestamps = deposits.map((row) => row.timestamp).filter(Boolean).sort();
  const totalItemsRaw = optionalFinite(envelope.pagination?.total_items);
  const totalItems = totalItemsRaw !== null && totalItemsRaw >= deposits.length
    ? Math.trunc(totalItemsRaw)
    : deposits.length;

  return {
    netuid: requestedNetuid,
    deposits,
    totalItems,
    blockNumber,
    capturedAt: timestamps.at(-1) ?? new Date().toISOString(),
  };
}
