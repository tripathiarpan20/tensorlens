import assert from "node:assert/strict";
import test from "node:test";
import {
  decodeCheckpoint,
  decodeI128,
  decodeU64F64,
  hexToBytes,
  projectFinneySubnetFlow,
  substrateStorageKey,
} from "../app/finney-flow.ts";

test("substrateStorageKey computes exact SubtensorModule twox128 prefixes", () => {
  assert.equal(
    substrateStorageKey("SubtensorModule", "FlowGateEnabled"),
    "0x658faa385070e074c85bf6b568cf0555149f01a569cc4873a0761e0c879a6681",
  );
  assert.equal(
    substrateStorageKey("SubtensorModule", "FlowPriceMaturityLambda"),
    "0x658faa385070e074c85bf6b568cf05559b24bb18707a6bd091cf9df29f2361f2",
  );
  assert.equal(
    substrateStorageKey("SubtensorModule", "EmissionBarRank"),
    "0x658faa385070e074c85bf6b568cf0555d33bd686290d014475513443305882be",
  );
});

test("SCALE decoders handle signed i128, U64F64, and checkpoints accurately", () => {
  // 1.0 in U64F64 (live Finney FlowPriceMaturityLambda)
  const oneBytes = hexToBytes("0x00000000000000000100000000000000");
  assert.ok(oneBytes);
  assert.equal(decodeU64F64(oneBytes), 1);

  // Negative signed i128 RAO (SN51 live FlowNet)
  const negBytes = hexToBytes("0x8253863b21fdffffffffffffffffffff");
  assert.ok(negBytes);
  assert.ok(Number(decodeI128(negBytes)) / 1e9 < -3155 && Number(decodeI128(negBytes)) / 1e9 > -3156);

  // Checkpoint: block 0, elapsed 0
  assert.deepEqual(decodeCheckpoint(null), { block: 0, elapsed: 0 });
});

test("projectFinneySubnetFlow mirrors credited_flow.rs aging and pending pool fraction", () => {
  // Real Finney spec 600 bytes captured at block 9,764,012 for SN64 (Chutes):
  // FlowNet ≈ +846.21 τ, FlowUnmatured withheld ≈ 1011.83 τ + covers ≈ 2.74 τ => credited ≈ -168.36 τ
  const currentBlock = 9_764_012;
  const decayClockNow = currentBlock / 432_000;
  const maturityClockNow = currentBlock / 216_000;

  const sn64 = projectFinneySubnetFlow({
    decayClockNow,
    maturityClockNow,
    flowNetHex: "0x147d3506c50000000000000000000000",
    flowNetLastHex: "0xafea36940282129a1600000000000000",
    flowUnmaturedHex:
      "0xafea36940282129a16000000000000005fd56d28050425342d00000000000000fd169e600a128fbfc592ec95eb0000002488ac806c5f280b97de56a3000000000000000000000000",
    subnetTaoHex: "0x00409c3b64290000", // ~45,510 TAO (just to verify ratio math)
  });

  assert.ok(Math.abs(sn64.rawNetTao - 846.2) < 0.2);
  assert.ok(Math.abs(sn64.unmaturedTao - 1014.57) < 0.2);
  assert.ok(Math.abs(sn64.creditedTao - (-168.36)) < 0.2);
  // Covers do not enter price-only pending_tao; only withheld (+ initial funding) does.
  assert.ok(sn64.pendingTao < sn64.unmaturedTao);
  assert.ok(sn64.pendingFraction > 0 && sn64.pendingFraction < 1);
});
