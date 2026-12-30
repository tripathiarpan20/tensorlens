import assert from "node:assert/strict";
import { access, readFile } from "node:fs/promises";
import test from "node:test";
import { INACTIVE_SUBNETS, SUBNETS } from "../app/emission-data.ts";
import { isSubnetEmissionsDisabled } from "../app/emission-model.ts";

async function render() {
  const workerUrl = new URL("../dist/server/index.js", import.meta.url);
  workerUrl.searchParams.set("test", `${process.pid}-${Date.now()}`);
  const { default: worker } = await import(workerUrl.href);

  return worker.fetch(
    new Request("http://localhost/", {
      headers: { accept: "text/html", host: "localhost" },
    }),
    {
      ASSETS: {
        fetch: async () => new Response("Not found", { status: 404 }),
      },
    },
    {
      waitUntil() {},
      passThroughOnException() {},
    },
  );
}

test("server-renders the Tensor Lens emissions dashboard", async () => {
  const response = await render();
  assert.equal(response.status, 200);
  assert.match(response.headers.get("content-type") ?? "", /^text\/html\b/i);

  const html = await response.text();
  assert.match(html, /Tensor Lens — Bittensor Emissions Lab/i);
  assert.match(html, /See where emission/);
  assert.doesNotMatch(html, /Gross allocation value gap/);
  assert.doesNotMatch(html, /NOT NET MARKET PRESSURE/i);
  assert.doesNotMatch(html, /GROSS GAP.*ACCOUNTING VIEW/i);
  assert.match(html, /Alpha injection after cap/);
  assert.match(html, /Net chain-buy pressure/);
  assert.match(html, /id="tab-conviction"/);
  assert.match(html, /Conviction Locks/);
  assert.match(html, /id="tab-gamma"/);
  assert.match(html, /Gamma Pool/);
  assert.match(html, /id="tab-buyback"/);
  assert.match(html, /Buyback &amp; Burn ROI/);
  assert.match(html, /Instant burn X τ\/USD/);
  assert.match(html, /18% takeover bar/);
  assert.match(html, /isometric height mesh/i);
  assert.match(html, /SHIFT \+ DRAG.*MOVE/i);
  assert.match(html, /X axis is miner burn.*Y axis is TAO emission.*Z axis is the modeled result/i);
  assert.match(html, /NET CHAIN-BUY PRESSURE.*DAY/i);
  assert.match(html, /MINER LIQUIDATION.*DAY/i);
  assert.match(html, /INCOMING GAMMA BUYS.*DAY/i);
  assert.match(html, /PEER GAMMA BUYS/i);
  assert.match(html, /GAMMA EMISSION SELL.*DAY/i);
  assert.match(html, /GAMMA EMISSION SHARE/i);
  assert.match(html, /MINER EMISSION SHARE/i);
  assert.match(html, /Rank 48.*midpoint/i);
  assert.match(html, /Release 505/i);
  assert.match(html, /RELEASE 505–604/i);
  assert.match(html, /K = 1,000 τ/);
  assert.match(html, /Live Finney · Price Gate only/i);
  assert.match(html, /Live \(Price Gate\)/);
  assert.match(html, /Preview V600 Flow Gate/);
  assert.doesNotMatch(html, /Model V509 Flow Gate/i);
  assert.match(html, /FlowGateEnabled = false/);
  assert.match(html, /live Price-Only share/i);
  assert.match(html, /pre-v505/i);
  assert.match(html, /v505 EMA-fixed TAO path/i);
  assert.match(html, /pre-v505 burn-cut path/i);
  assert.match(html, /Decoupled \(v505\)/i);
  assert.match(html, /Model hypothetical TAO emission jump/i);
  assert.match(html, /range-label\s+is-disabled[^>]*><span>TAO emission \(EMA-driven\)<\/span>/);
  assert.match(html, /TOTAL TAO ALLOCATION.*DAY/i);
  assert.match(html, /TOTAL ALPHA EMISSION.*DAY/i);
  assert.match(html, /Model hypothetical root proportion/i);
  assert.match(html, /Not directly controlled · Time-matured/i);
  assert.ok(
    html.indexOf("Model hypothetical root proportion") < html.indexOf('id="panel-surfaces"'),
    "Model hypothetical root proportion should render outside the Surfaces tabpanel so it is shared with Root Prop Maturity",
  );
  assert.match(html, /Model emission weight split/i);
  assert.match(html, /Vali\/Root .* \(fixed\)/);
  assert.match(html, /lowering the Validator slot only cuts Alpha Validators, never Root/i);
  assert.match(html, /purely for visualisation/i);
  assert.match(html, /controlled by the chain/i);
  assert.match(html, /subnet owner/i);
  assert.match(html, /<strong>CHOOSE A SUBNET<\/strong>/);
  assert.ok(
    html.indexOf("CHOOSE A SUBNET") < html.indexOf("NETWORK THETA GATE"),
    "CHOOSE A SUBNET should appear before NETWORK THETA GATE",
  );
  assert.match(html, /Model target alpha price/i);
  assert.match(html, /Shared across Emissions Surfaces &amp; Root Prop Maturity/i);
  assert.ok(
    html.indexOf("Model target alpha price") < html.indexOf('id="panel-surfaces"'),
    "Model target alpha price should render outside the Surfaces tabpanel so it is shared with Root Prop Maturity",
  );
  assert.match(html, /Why LP TAO is fixed.*reduce it/i);
  assert.match(html, /role="tablist"/i);
  assert.match(html, /Root Prop Maturity/i);
  const disabledCount = [...SUBNETS, ...INACTIVE_SUBNETS].filter(isSubnetEmissionsDisabled).length;
  assert.match(html, /Emissions off \/ For sale/i);
  assert.match(html, new RegExp(`Emissions disabled \\/ For sale \\(${disabledCount}\\)`, "i"));
  assert.match(html, /SN109 · Subnet 109 · Startup · Emissions off/i);
  assert.match(html, /SN134 · Subnet 134 · Startup · Emissions off/i);
  assert.doesNotMatch(html, /\$\$[0-9]/);
  assert.match(html, /value="51" selected="">SN<!-- -->51<!-- --> · <!-- -->lium\.io<!-- --> · #1 \(/);
  assert.match(html, /SN<!-- -->3<!-- --> · <!-- -->Teutonic.*· γ 10%/);
  assert.match(html, /Sort: α Price Rank/);
  assert.match(html, /Sort: Emission Rank/);
  assert.match(html, /#1 by α price/);
  assert.match(html, /#[0-9]+ by emission/);
  assert.match(html, /Emission rank #[0-9]+/);
  assert.match(html, /owner emission allocation and validator emission allocation/i);
  assert.match(html, /TaoStats|TAOSTATS CONNECTION/);
  assert.match(html, /TAOSTATS CONNECTION/);
  assert.match(html, /aria-expanded="false"/);
  assert.match(html, /HISTORICAL FALLBACK/);
  assert.doesNotMatch(html, /codex-preview|Your site is taking shape|react-loading-skeleton/i);
});

test("ships finished metadata, data, and social preview", async () => {
  const [page, layout, packageJson, data] = await Promise.all([
    readFile(new URL("../app/page.tsx", import.meta.url), "utf8"),
    readFile(new URL("../app/layout.tsx", import.meta.url), "utf8"),
    readFile(new URL("../package.json", import.meta.url), "utf8"),
    readFile(new URL("../app/emission-data.ts", import.meta.url), "utf8"),
  ]);

  assert.match(page, /IsometricSurface/);
  assert.match(page, /X · MINER BURN/);
  assert.match(page, /Y · TAO EMISSION/);
  assert.match(page, /linked-note-maturity/);
  assert.match(page, /BURN &amp; TAO EMISSION · SYNCED WITH SURFACES/);
  assert.match(page, /GROSS CHAIN BUYS </);
  assert.match(page, /NET PROFIT </);
  assert.match(page, /Assumes α price remains the same/);
  assert.match(page, /assumes α price remains constant at/);
  assert.match(page, /Pool liquidity tax \(v508\)/);
  assert.match(page, /PoolLiquidityTaxBps/);
  assert.match(page, /FlowPriceLiquidityK/);
  assert.match(page, /resolveLiveFlowGateState/);
  assert.match(page, /Live \(V600 Gated Flow\)/);
  assert.match(page, /target-alpha-rank/);
  assert.match(page, /deriveTargetPriceForAlphaRank/);
  assert.match(page, /deriveEmissionRanks/);
  assert.match(page, /calculateTaoShare/);
  assert.match(page, /\/api\/taostats\/snapshot/);
  assert.match(page, /\/api\/taostats\/conviction/);
  assert.match(page, /\/api\/taostats\/gamma/);
  assert.match(page, /\/api\/finney\/flow/);
  assert.match(page, /calculateIncomingGammaBuys/);
  assert.match(page, /BuybackBurnCanvas/);
  assert.match(page, /analyzeBuybackBurnCurve/);
  assert.match(page, /applyInstantBuybackToSubnets/);
  assert.match(page, /TAB 05 BUYBACK &amp; BURN ACTIVE/);
  assert.match(page, /AMM spot lifted/);
  assert.match(page, /EMA stays at Day-0/);
  assert.match(page, /Subnet Gamma pool status/);
  assert.match(page, /split-val-breakdown/);
  assert.match(page, /unchanged by validator slider \(0 τ Δ\)/);
  assert.match(layout, /openGraph/);
  assert.match(layout, /twitter/);
  assert.doesNotMatch(packageJson, /react-loading-skeleton/);
  assert.match(data, /export const SUBNETS/);
  assert.match(data, /"netuid": 128/);
  await access(new URL("../public/og.png", import.meta.url));
  await assert.rejects(access(new URL("../app/_sites-preview/SkeletonPreview.tsx", import.meta.url)));
});
