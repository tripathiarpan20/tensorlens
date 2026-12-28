// Live Finney on-chain V509–V603 credited-flow decoder (zero dependencies, Cloudflare Worker compatible).
// Mirrors pallets/subtensor/src/coinbase/credited_flow.rs and subnet_emissions.rs.

export const FINNEY_RPC_URL = "https://entrypoint-finney.opentensor.ai:443";

const DEFAULT_FLOW_DECAY_RATE = 432_000;
const DEFAULT_FLOW_MATURITY_RATE = 216_000;
const DEFAULT_FLOW_GATE_TEMPERATURE = 50;
const DEFAULT_EMISSION_BAR_RANK = 48;
const RAO_PER_TAO = 1e9;
const TWO_POW_64 = 18_446_744_073_709_551_616; // 2^64

export type FinneyFlowEntry = {
  creditedTao: number;
  pendingTao: number;
  pendingFraction: number;
  rawNetTao: number;
  unmaturedTao: number;
  coversTao?: number;
};

export type FinneyFlowSnapshot = {
  blockNumber: number;
  capturedAt: string;
  flowStartBlock: number | null;
  flowGateEnabled: boolean;
  priceGateEnabled: boolean;
  maturityLambda: number;
  liquidityKTao: number;
  flowGateTemperature: number;
  emissionBarRank: number;
  flowDecayRate: number;
  flowMaturityRate: number;
  subnets: Record<number, FinneyFlowEntry>;
};

// Pure BigInt XXHash64 for Substrate twox128 storage prefixes (no Node Buffer dependency).
const P1 = 11400714785074694791n;
const P2 = 14029467366897019727n;
const P3 = 1609587929392839161n;
const P4 = 9650029242287828579n;
const P5 = 2870177450012600261n;
const M64 = (1n << 64n) - 1n;

function rotl64(x: bigint, r: number): bigint {
  const shift = BigInt(r);
  return ((x << shift) | (x >> (64n - shift))) & M64;
}

function readU32LE(bytes: Uint8Array, offset: number): bigint {
  return (
    BigInt(bytes[offset] ?? 0)
    | (BigInt(bytes[offset + 1] ?? 0) << 8n)
    | (BigInt(bytes[offset + 2] ?? 0) << 16n)
    | (BigInt(bytes[offset + 3] ?? 0) << 24n)
  );
}

export function readU64LE(bytes: Uint8Array, offset = 0): bigint {
  let value = 0n;
  for (let i = 0; i < 8; i += 1) {
    value |= BigInt(bytes[offset + i] ?? 0) << BigInt(8 * i);
  }
  return value;
}

export function readU128LE(bytes: Uint8Array, offset = 0): bigint {
  let value = 0n;
  for (let i = 0; i < 16; i += 1) {
    value |= BigInt(bytes[offset + i] ?? 0) << BigInt(8 * i);
  }
  return value;
}

export function decodeI128(bytes: Uint8Array, offset = 0): bigint {
  const unsigned = readU128LE(bytes, offset);
  return unsigned >= (1n << 127n) ? unsigned - (1n << 128n) : unsigned;
}

export function decodeU64F64(bytes: Uint8Array, offset = 0): number {
  return Number(readU128LE(bytes, offset)) / TWO_POW_64;
}

export function hexToBytes(hex: string | null | undefined): Uint8Array | null {
  if (!hex || typeof hex !== "string") return null;
  const clean = hex.startsWith("0x") ? hex.slice(2) : hex;
  if (clean.length === 0 || clean.length % 2 !== 0) return null;
  const out = new Uint8Array(clean.length / 2);
  for (let i = 0; i < out.length; i += 1) {
    const byte = Number.parseInt(clean.slice(i * 2, i * 2 + 2), 16);
    if (!Number.isFinite(byte)) return null;
    out[i] = byte;
  }
  return out;
}

function xxhash64(bytes: Uint8Array, seed: bigint): bigint {
  let h: bigint;
  let i = 0;
  const len = bytes.length;
  if (len >= 32) {
    let v1 = (seed + P1 + P2) & M64;
    let v2 = (seed + P2) & M64;
    let v3 = seed & M64;
    let v4 = (seed - P1) & M64;
    while (i <= len - 32) {
      v1 = (rotl64((v1 + readU64LE(bytes, i) * P2) & M64, 31) * P1) & M64;
      i += 8;
      v2 = (rotl64((v2 + readU64LE(bytes, i) * P2) & M64, 31) * P1) & M64;
      i += 8;
      v3 = (rotl64((v3 + readU64LE(bytes, i) * P2) & M64, 31) * P1) & M64;
      i += 8;
      v4 = (rotl64((v4 + readU64LE(bytes, i) * P2) & M64, 31) * P1) & M64;
      i += 8;
    }
    h = (rotl64(v1, 1) + rotl64(v2, 7) + rotl64(v3, 12) + rotl64(v4, 18)) & M64;
    for (const v of [v1, v2, v3, v4]) {
      const merged = (rotl64((v * P2) & M64, 31) * P1) & M64;
      h = (((h ^ merged) * P1) + P4) & M64;
    }
  } else {
    h = (seed + P5) & M64;
  }
  h = (h + BigInt(len)) & M64;
  while (i + 8 <= len) {
    const k1 = (rotl64((readU64LE(bytes, i) * P2) & M64, 31) * P1) & M64;
    h = ((rotl64(h ^ k1, 27) * P1) + P4) & M64;
    i += 8;
  }
  if (i + 4 <= len) {
    h = ((rotl64(h ^ ((readU32LE(bytes, i) * P1) & M64), 23) * P2) + P3) & M64;
    i += 4;
  }
  while (i < len) {
    h = (rotl64(h ^ ((BigInt(bytes[i]) * P5) & M64), 11) * P1) & M64;
    i += 1;
  }
  h = ((h ^ (h >> 33n)) * P2) & M64;
  h = ((h ^ (h >> 29n)) * P3) & M64;
  h = (h ^ (h >> 32n)) & M64;
  return h;
}

function toHexLE64(n: bigint): string {
  let out = "";
  for (let i = 0; i < 8; i += 1) {
    out += Number((n >> BigInt(8 * i)) & 0xffn).toString(16).padStart(2, "0");
  }
  return out;
}

export function twox128Hex(input: string): string {
  const bytes = new TextEncoder().encode(input);
  return toHexLE64(xxhash64(bytes, 0n)) + toHexLE64(xxhash64(bytes, 1n));
}

export function substrateStorageKey(pallet: string, item: string): string {
  return `0x${twox128Hex(pallet)}${twox128Hex(item)}`;
}

export function decodeCheckpoint(hex: string | null | undefined): { block: number; elapsed: number } {
  const bytes = hexToBytes(hex);
  if (!bytes || bytes.length < 24) return { block: 0, elapsed: 0 };
  return {
    block: Number(readU64LE(bytes, 0)),
    elapsed: decodeU64F64(bytes, 8),
  };
}

function expDecay(elapsed: number): number {
  if (!Number.isFinite(elapsed) || elapsed <= 0) return 1;
  if (elapsed > 44) return 0;
  return Math.exp(-elapsed);
}

export function projectFinneySubnetFlow(params: {
  decayClockNow: number;
  maturityClockNow: number;
  flowNetHex?: string | null;
  flowNetLastHex?: string | null;
  flowUnmaturedHex?: string | null;
  initialFundingHex?: string | null;
  subnetTaoHex?: string | null;
}): FinneyFlowEntry {
  const {
    decayClockNow,
    maturityClockNow,
    flowNetHex,
    flowNetLastHex,
    flowUnmaturedHex,
    initialFundingHex,
    subnetTaoHex,
  } = params;

  const netBytes = hexToBytes(flowNetHex);
  const netLastBytes = hexToBytes(flowNetLastHex);
  const rawNetRao = netBytes && netBytes.length >= 16 ? Number(decodeI128(netBytes, 0)) : 0;
  const netLastClock = netLastBytes && netLastBytes.length >= 16 ? decodeU64F64(netLastBytes, 0) : decayClockNow;
  const decayedNetRao = rawNetRao * expDecay(Math.max(0, decayClockNow - netLastClock));

  let withheldRao = 0;
  let coversRao = 0;
  const unmaturedBytes = hexToBytes(flowUnmaturedHex);
  if (unmaturedBytes && unmaturedBytes.length >= 64) {
    const lastDecay = decodeU64F64(unmaturedBytes, 0);
    const lastMat = decodeU64F64(unmaturedBytes, 16);
    const withheld = decodeU64F64(unmaturedBytes, 32);
    const covers = decodeU64F64(unmaturedBytes, 48);
    const ageFactor = expDecay(
      Math.max(0, decayClockNow - lastDecay) + Math.max(0, maturityClockNow - lastMat),
    );
    withheldRao = withheld * ageFactor;
    coversRao = covers * ageFactor;
  }

  let initialFundingRao = 0;
  const seedBytes = hexToBytes(initialFundingHex);
  if (seedBytes && seedBytes.length >= 40) {
    const amountRao = Number(readU64LE(seedBytes, 0));
    const seedDecay = decodeU64F64(seedBytes, 8);
    const seedMat = decodeU64F64(seedBytes, 24);
    const seedFactor = expDecay(
      Math.max(0, decayClockNow - seedDecay) + Math.max(0, maturityClockNow - seedMat),
    );
    initialFundingRao = amountRao * seedFactor;
  }

  const taoBytes = hexToBytes(subnetTaoHex);
  const poolTaoRao = taoBytes && taoBytes.length >= 8 ? Number(readU64LE(taoBytes, 0)) : 0;

  // Spec 603 (credited_flow.rs): short covers restore R immediately and no longer enter
  // reported U (`u = aggregate.withheld`); `covers` only counts toward the short OI cap.
  const unmaturedTotalRao = withheldRao;
  const creditedRao = decayedNetRao - unmaturedTotalRao;
  // Mirrors subnet_emissions.rs Stage 1: u = unmatured_liquid + pending_initial_funding; ratio = min(u, tau) / tau.
  const pendingPriceRao = withheldRao + initialFundingRao;
  const pendingFraction = poolTaoRao > 0
    ? Math.min(1, Math.max(0, pendingPriceRao / poolTaoRao))
    : pendingPriceRao > 0
      ? 1
      : 0;

  return {
    creditedTao: creditedRao / RAO_PER_TAO,
    pendingTao: pendingPriceRao / RAO_PER_TAO,
    pendingFraction,
    rawNetTao: decayedNetRao / RAO_PER_TAO,
    unmaturedTao: unmaturedTotalRao / RAO_PER_TAO,
    coversTao: coversRao / RAO_PER_TAO,
  };
}

type RpcResponse<T> = {
  result?: T;
  error?: { code?: number; message?: string };
};

async function rpcCall<T>(rpcUrl: string, method: string, params: unknown[] = []): Promise<T> {
  const response = await fetch(rpcUrl, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json",
    },
    body: JSON.stringify({ id: 1, jsonrpc: "2.0", method, params }),
    cache: "no-store",
    signal: AbortSignal.timeout(12_000),
  });
  if (!response.ok) {
    throw new Error(`finney-rpc-${response.status}`);
  }
  const payload = (await response.json()) as RpcResponse<T>;
  if (payload.error) {
    throw new Error(payload.error.message || "finney-rpc-error");
  }
  return payload.result as T;
}

async function fetchStorageMapAt(
  rpcUrl: string,
  item: string,
  blockHash: string,
): Promise<Map<number, string>> {
  const prefix = substrateStorageKey("SubtensorModule", item);
  const keys = await rpcCall<string[]>(rpcUrl, "state_getKeysPaged", [prefix, 300, null, blockHash]);
  if (!Array.isArray(keys) || keys.length === 0) return new Map();
  const queried = await rpcCall<Array<{ changes?: Array<[string, string | null]> }>>(
    rpcUrl,
    "state_queryStorageAt",
    [keys, blockHash],
  );
  const changes = queried?.[0]?.changes ?? [];
  const map = new Map<number, string>();
  for (const [key, value] of changes) {
    if (!value) continue;
    const suffix = hexToBytes(key.slice(prefix.length));
    if (!suffix || suffix.length < 2) continue;
    // NetUid is u16 LE at the tail of the Identity-hashed storage key.
    const netuid = suffix[suffix.length - 2] | (suffix[suffix.length - 1] << 8);
    map.set(netuid, value);
  }
  return map;
}

export async function fetchLiveFinneyFlow(rpcUrl = FINNEY_RPC_URL): Promise<FinneyFlowSnapshot> {
  const blockHash = await rpcCall<string>(rpcUrl, "chain_getFinalizedHead");
  const header = await rpcCall<{ number?: string }>(rpcUrl, "chain_getHeader", [blockHash]);
  const blockNumber = header?.number ? Number.parseInt(header.number, 16) : 0;
  if (!Number.isFinite(blockNumber) || blockNumber <= 0) {
    throw new Error("finney-invalid-header");
  }

  const scalarNames = [
    "FlowStartBlock",
    "FlowGateEnabled",
    "PriceGateEnabled",
    "FlowPriceMaturityLambda",
    "FlowPriceLiquidityK",
    "FlowGateTemperature",
    "EmissionBarRank",
    "FlowDecayRate",
    "FlowMaturityRate",
    "FlowDecayCheckpoint",
    "FlowMaturityCheckpoint",
  ] as const;
  const scalarKeys = scalarNames.map((name) => substrateStorageKey("SubtensorModule", name));

  const [scalarResult, flowNet, flowNetLast, flowUnmatured, initialFunding, subnetTao] = await Promise.all([
    rpcCall<Array<{ changes?: Array<[string, string | null]> }>>(
      rpcUrl,
      "state_queryStorageAt",
      [scalarKeys, blockHash],
    ),
    fetchStorageMapAt(rpcUrl, "FlowNet", blockHash),
    fetchStorageMapAt(rpcUrl, "FlowNetLast", blockHash),
    fetchStorageMapAt(rpcUrl, "FlowUnmatured", blockHash),
    fetchStorageMapAt(rpcUrl, "SubnetInitialFunding", blockHash),
    fetchStorageMapAt(rpcUrl, "SubnetTAO", blockHash),
  ]);

  const scalarByKey = new Map<string, string | null>(scalarResult?.[0]?.changes ?? []);
  const getScalar = (name: (typeof scalarNames)[number]) =>
    scalarByKey.get(substrateStorageKey("SubtensorModule", name)) ?? null;

  const startBytes = hexToBytes(getScalar("FlowStartBlock"));
  const flowStartBlock = startBytes && startBytes.length >= 8 ? Number(readU64LE(startBytes, 0)) : null;

  const flowGateBytes = hexToBytes(getScalar("FlowGateEnabled"));
  const flowGateEnabled = flowGateBytes ? flowGateBytes[0] === 1 : false;

  const priceGateBytes = hexToBytes(getScalar("PriceGateEnabled"));
  const priceGateEnabled = priceGateBytes ? priceGateBytes[0] === 1 : true;

  const lambdaBytes = hexToBytes(getScalar("FlowPriceMaturityLambda"));
  const maturityLambda = lambdaBytes && lambdaBytes.length >= 16
    ? Math.min(1, Math.max(0, decodeU64F64(lambdaBytes, 0)))
    : 0;

  // Spec 603: FlowPriceLiquidityK is a u64 in rao TAO (0 when unset/dormant).
  const liquidityKBytes = hexToBytes(getScalar("FlowPriceLiquidityK"));
  const liquidityKTao = liquidityKBytes && liquidityKBytes.length >= 8
    ? Math.max(0, Number(readU64LE(liquidityKBytes, 0)) / RAO_PER_TAO)
    : 0;

  const tempBytes = hexToBytes(getScalar("FlowGateTemperature"));
  const flowGateTemperature = tempBytes && tempBytes.length >= 16
    ? Math.max(0.1, decodeU64F64(tempBytes, 0))
    : DEFAULT_FLOW_GATE_TEMPERATURE;

  const rankBytes = hexToBytes(getScalar("EmissionBarRank"));
  const emissionBarRank = rankBytes && rankBytes.length >= 2
    ? rankBytes[0] | (rankBytes[1] << 8)
    : DEFAULT_EMISSION_BAR_RANK;

  const decayRateBytes = hexToBytes(getScalar("FlowDecayRate"));
  const flowDecayRate = decayRateBytes && decayRateBytes.length >= 8
    ? Math.max(1, Number(readU64LE(decayRateBytes, 0)))
    : DEFAULT_FLOW_DECAY_RATE;

  const maturityRateBytes = hexToBytes(getScalar("FlowMaturityRate"));
  const flowMaturityRate = maturityRateBytes && maturityRateBytes.length >= 8
    ? Math.max(1, Number(readU64LE(maturityRateBytes, 0)))
    : DEFAULT_FLOW_MATURITY_RATE;

  const decayCp = decodeCheckpoint(getScalar("FlowDecayCheckpoint"));
  const maturityCp = decodeCheckpoint(getScalar("FlowMaturityCheckpoint"));
  const decayClockNow = decayCp.elapsed + Math.max(0, blockNumber - decayCp.block) / flowDecayRate;
  const maturityClockNow = maturityCp.elapsed + Math.max(0, blockNumber - maturityCp.block) / flowMaturityRate;

  const allNetuids = new Set<number>([
    ...flowNet.keys(),
    ...flowUnmatured.keys(),
    ...initialFunding.keys(),
    ...subnetTao.keys(),
  ]);
  const subnets: Record<number, FinneyFlowEntry> = {};
  for (const netuid of [...allNetuids].sort((a, b) => a - b)) {
    if (netuid <= 0) continue;
    subnets[netuid] = projectFinneySubnetFlow({
      decayClockNow,
      maturityClockNow,
      flowNetHex: flowNet.get(netuid),
      flowNetLastHex: flowNetLast.get(netuid),
      flowUnmaturedHex: flowUnmatured.get(netuid),
      initialFundingHex: initialFunding.get(netuid),
      subnetTaoHex: subnetTao.get(netuid),
    });
  }

  return {
    blockNumber,
    capturedAt: new Date().toISOString(),
    flowStartBlock,
    flowGateEnabled,
    priceGateEnabled,
    maturityLambda,
    liquidityKTao,
    flowGateTemperature,
    emissionBarRank,
    flowDecayRate,
    flowMaturityRate,
    subnets,
  };
}
