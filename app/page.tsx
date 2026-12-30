"use client";

import { type ReactNode, useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  BLOCK_EMISSION_TAO,
  BLOCKS_PER_DAY,
  EMA_CAPTURE as FALLBACK_EMA_CAPTURE,
  FLOW_GATE_DEFAULT_TEMPERATURE,
  FLOW_MATURITY_DEFAULT_LAMBDA,
  FLOW_PRICE_LIQUIDITY_K_DEFAULT,
  FLOW_REPLAY_BLOCK,
  FLOW_REPLAY_CAPTURE,
  GATE_BAR as FALLBACK_GATE_BAR,
  GATE_EXPONENT as FALLBACK_GATE_EXPONENT,
  GATE_RANK as FALLBACK_GATE_RANK,
  INACTIVE_SUBNETS as FALLBACK_INACTIVE_SUBNETS,
  LIVE_BLOCK as FALLBACK_LIVE_BLOCK,
  LIVE_CAPTURE as FALLBACK_LIVE_CAPTURE,
  MINER_FRACTION,
  SUBNETS as FALLBACK_SUBNETS,
  TAO_PRICE_CAPTURE as FALLBACK_TAO_PRICE_CAPTURE,
  TAO_USD as FALLBACK_TAO_USD,
  type SubnetPoint,
} from "./emission-data";
import {
  aggregateSubnetConviction,
  alphaEmissionRate,
  alphaForRootProportion,
  analyzeBuybackBurnCurve,
  applyAlphaPriceScenario,
  applyInstantBuybackToSubnets,
  buildEmissionWeightPreset,
  buildSimulationNetwork,
  BUYBACK_EMA_CONVERGENCE_DAYS,
  calculateEmissionRouting,
  calculateEmissionSplitBreakdown,
  calculateGammaEmissionSell,
  calculateIncomingGammaBuys,
  calculateLegacyPre505TaoShare,
  calculateMinerLiquidation,
  calculateSubnetGatePassThrough,
  calculateTaoShare,
  classifyGammaPoolStatus,
  computeGammaNetworkTotals,
  computeRateLimitCooldownMs,
  CONVICTION_MIN_SUBNET_AGE_BLOCKS,
  CONVICTION_TAKEOVER_SHARE,
  DEFAULT_POOL_LIQUIDITY_TAX_RATE,
  DEFAULT_TAO_WEIGHT,
  deriveAlphaPriceRanks,
  deriveEmissionRanks,
  deriveMatureRootProportion,
  deriveNetworkRootStakeWeight,
  deriveRankGateBar,
  deriveSubnetPoolAlpha,
  deriveTargetPriceForAlphaRank,
  estimateLpCeilingAndMaturity,
  estimateSubnetMaturityPeriod,
  FLOW_DECAY_DAYS,
  getEmissionWeightBounds,
  getSubnetEmissionStatus,
  isSubnetEmissionsDisabled,
  MAX_POOL_LIQUIDITY_TAX_RATE,
  projectRootPropMaturity,
  resolveGammaShare,
  resolveLiveFlowGateState,
  resolveMinerShare,
  resolveSubnetEmissionWeights,
  setEmissionWeightSlot,
  solveEmaForTaoShare,
  summarizeGammaPool,
  TAOSTATS_FREE_TIER_LIMIT,
  TAOSTATS_RATE_LIMIT_WINDOW_MS,
  validateEmissionWeights,
  type AlphaPriceEmaMode,
  type BuybackBurnAnalysis,
  type BuybackPnlBasis,
  type BuybackPriceMode,
  type ConvictionHotkeyRisk,
  type EmissionWeightPreset,
  type EmissionWeightSlot,
  type EmissionWeights,
  type FlowGateOptions,
  type FlowRankMode,
  type GammaSubnetPoolRow,
  type MaturityRegime,
  type ModeledSubnetPoint,
  type RootPropMaturityProjection,
} from "./emission-model";
import type {
  ConvictionSnapshot,
  GammaDepositsSnapshot,
  GammaSubnetsSnapshot,
  LiveSnapshot,
} from "./taostats-snapshot";
import type { FinneyFlowSnapshot } from "./finney-flow";

type SurfaceMode = "alpha" | "pressure";
type WorkspaceTab = "surfaces" | "maturity" | "conviction" | "gamma" | "buyback";
type BuybackChartMode = "curve" | "timeline";
type GammaTableFilter = "all" | "active" | "enabled" | "whitelisted" | "routing";
type GammaTableSort = "minted" | "spent" | "outstanding" | "tao-spent" | "netuid";

function surfaceValue(
  mode: SurfaceMode,
  subnet: SubnetPoint,
  burn: number,
  taoShare: number,
  incomingGammaBuyTaoPerBlock = 0,
) {
  const alphaRate = alphaEmissionRate(subnet.totalAlpha);
  const taoPerBlock = taoShare * BLOCK_EMISSION_TAO;
  const routing = calculateEmissionRouting(
    taoPerBlock,
    subnet.spotPrice,
    subnet.rootProportion,
    alphaRate,
  );
  if (mode === "alpha") return routing.alphaIn * BLOCKS_PER_DAY;
  const minerLiquidation = calculateMinerLiquidation(
    alphaRate,
    resolveMinerShare(subnet.minerShare, MINER_FRACTION),
    burn,
    subnet.spotPrice,
  );
  const gammaSell = calculateGammaEmissionSell(
    alphaRate,
    resolveGammaShare(subnet.gammaShare, 0),
    subnet.spotPrice,
  );
  const incomingGammaBuy = Math.max(0, incomingGammaBuyTaoPerBlock);
  return (routing.chainBuyTao + incomingGammaBuy - minerLiquidation.minerTao - gammaSell.gammaTao) * BLOCKS_PER_DAY;
}

function shortAddress(value: string | null | undefined) {
  if (!value) return "—";
  if (value.length <= 15) return value;
  return `${value.slice(0, 6)}…${value.slice(-5)}`;
}

function riskStatusLabel(risk: ConvictionHotkeyRisk) {
  switch (risk) {
    case "owner":
      return "Owner";
    case "usurper-active":
      return "Usurper > 18%";
    case "usurper-maturing":
      return "Maturing > 18%";
    case "challenger-watch":
      return "Challenger";
    default:
      return "Locked";
  }
}

function compactUsd(value: number) {
  const sign = value < 0 ? "−" : value > 0 ? "+" : "";
  const amount = Math.abs(value);
  if (amount >= 1_000_000) return `${sign}$${(amount / 1_000_000).toFixed(2)}m`;
  if (amount >= 1_000) return `${sign}$${(amount / 1_000).toFixed(1)}k`;
  return `${sign}$${amount.toFixed(0)}`;
}

function compactUnsignedUsd(value: number) {
  const amount = Math.abs(value);
  if (amount >= 1_000_000) return `$${(amount / 1_000_000).toFixed(2)}m`;
  if (amount >= 1_000) return `$${(amount / 1_000).toFixed(1)}k`;
  return `$${amount.toFixed(0)}`;
}

function compactGamma(value: number) {
  const amount = Math.max(0, Number.isFinite(value) ? value : 0);
  if (amount >= 1_000_000) return `$${(amount / 1_000_000).toFixed(2)}m`;
  if (amount >= 1_000) return `$${(amount / 1_000).toFixed(1)}k`;
  if (amount >= 10) return `$${amount.toFixed(1)}`;
  return `$${amount.toFixed(2)}`;
}

function compactAlpha(value: number) {
  if (value >= 1_000_000) return `${(value / 1_000_000).toFixed(2)}m α`;
  if (value >= 1_000) return `${(value / 1_000).toFixed(1)}k α`;
  return `${value.toFixed(2)} α`;
}

function compactTao(value: number) {
  if (value >= 1_000_000) return `${(value / 1_000_000).toFixed(2)}m τ`;
  if (value >= 1_000) return `${(value / 1_000).toFixed(1)}k τ`;
  if (value >= 1) return `${value.toFixed(2)} τ`;
  if (value >= 0.01) return `${value.toFixed(3)} τ`;
  return `${value.toFixed(5)} τ`;
}

function compactSignedTao(value: number) {
  const sign = value < 0 ? "−" : value > 0 ? "+" : "";
  return `${sign}${compactTao(Math.abs(value))}`;
}

function compactSignedFixedTao(value: number, digits = 5) {
  const sign = value < 0 ? "−" : value > 0 ? "+" : "";
  return `${sign}${Math.abs(value).toFixed(digits)} τ`;
}

function compactLiquidationTao(value: number) {
  return value > 0 ? `−${compactTao(value)}` : compactTao(0);
}

function compactLiquidationUsd(value: number) {
  const amount = compactUnsignedUsd(value);
  return value > 0 ? `−${amount}` : amount;
}

function shortDate(value: string) {
  return new Intl.DateTimeFormat("en-GB", {
    day: "2-digit",
    month: "short",
    hour: "2-digit",
    minute: "2-digit",
    timeZone: "UTC",
    timeZoneName: "short",
  }).format(new Date(value));
}

function formatMaturityDuration(days: number | null) {
  if (days === null || !Number.isFinite(days)) return "> 15 yr";
  if (days <= 0.5) return "Reached";
  if (days < 60) return `${Math.round(days)}d`;
  if (days < 730) return `${Math.round(days)}d (${(days / 30.4375).toFixed(1)} mo)`;
  return `${(days / 365.25).toFixed(1)} yr (${Math.round(days)}d)`;
}

function formatGammaOptionTag(gammaShare?: number) {
  if (typeof gammaShare !== "number" || !Number.isFinite(gammaShare) || gammaShare <= 0.0005) return "";
  const pct = gammaShare * 100;
  return ` · γ ${pct < 1 ? pct.toFixed(1) : Number(pct.toFixed(1))}%`;
}

function disabledSubnetOptionLabel(subnet: ModeledSubnetPoint, alphaRank?: number) {
  const status = getSubnetEmissionStatus(subnet);
  const tag = status === "startup"
    ? "Startup · Emissions off"
    : status === "inactive"
      ? "Inactive · Emissions off"
      : "Emissions off";
  const rankTag = alphaRank !== undefined ? ` · #${alphaRank} (${subnet.spotPrice.toFixed(4)} τ)` : "";
  const gammaTag = formatGammaOptionTag(subnet.gammaShare);
  return `SN${subnet.netuid} · ${subnet.name} · ${tag}${rankTag}${gammaTag} · ${(subnet.rootProportion * 100).toFixed(1)}% root_prop`;
}

function formatMaturityEta(days: number | null) {
  if (days === null || !Number.isFinite(days)) return "> 10 yr";
  if (days <= 0.5) return "Reached";
  if (days < 60) return `${Math.round(days)}d`;
  if (days < 730) return `${(days / 30.4375).toFixed(1)} mo (${Math.round(days)}d)`;
  return `${(days / 365.25).toFixed(1)} yr (${Math.round(days)}d)`;
}

function projectedCalendarDate(baseIso: string, addDays: number | null) {
  if (addDays === null || !Number.isFinite(addDays)) return "Beyond 10y horizon";
  const baseMs = Date.parse(baseIso);
  const startMs = Number.isFinite(baseMs) ? baseMs : Date.now();
  const target = new Date(startMs + addDays * 86_400_000);
  return new Intl.DateTimeFormat("en-GB", {
    day: "2-digit",
    month: "short",
    year: "numeric",
    timeZone: "UTC",
  }).format(target);
}

type MaturityChartMode = "root-prop" | "routing";

function MaturityTrajectoryCanvas({
  projection,
  regime,
  chartMode,
  horizonDays,
  minerLiquidationTaoPerDay,
  gammaSellTaoPerDay,
  scrubIndex,
  onScrubIndex,
}: {
  projection: RootPropMaturityProjection;
  regime: MaturityRegime;
  chartMode: MaturityChartMode;
  horizonDays: number;
  minerLiquidationTaoPerDay: number;
  gammaSellTaoPerDay: number;
  scrubIndex: number | null;
  onScrubIndex: (index: number | null) => void;
}) {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const [sizeTick, setSizeTick] = useState(0);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const observer = new ResizeObserver(() => setSizeTick((value) => value + 1));
    observer.observe(canvas);
    return () => observer.disconnect();
  }, []);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const rect = canvas.getBoundingClientRect();
    if (!rect.width || !rect.height) return;
    const dpr = window.devicePixelRatio || 1;
    canvas.width = Math.round(rect.width * dpr);
    canvas.height = Math.round(rect.height * dpr);
    const ctx = canvas.getContext("2d");
    if (!ctx) return;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);

    const w = rect.width;
    const h = rect.height;
    ctx.clearRect(0, 0, w, h);

    const pad = { top: 44, right: 26, bottom: 48, left: w < 520 ? 48 : 62 };
    const plotW = Math.max(40, w - pad.left - pad.right);
    const plotH = Math.max(40, h - pad.top - pad.bottom);
    const xForDay = (day: number) => pad.left + (Math.min(horizonDays, Math.max(0, day)) / Math.max(1, horizonDays)) * plotW;

    const series = projection.series;
    const baseline = projection.alphaOutOnlySeries;
    if (!series.length) return;

    const maxTaoY = chartMode === "routing"
      ? Math.max(
        1,
        (minerLiquidationTaoPerDay + gammaSellTaoPerDay) * 1.15,
        ...series.map((p) => Math.max(p.lpCeilingTaoPerDay, p.lpTaoPerDay, p.chainBuyTaoPerDay, p.sellTaoPerDay) * 1.12),
      )
      : 1;
    const yForValue = (value: number) => {
      const clamped = chartMode === "root-prop"
        ? Math.min(1, Math.max(0, value))
        : Math.min(maxTaoY, Math.max(0, value));
      const frac = chartMode === "root-prop" ? clamped : clamped / maxTaoY;
      return pad.top + (1 - frac) * plotH;
    };

    // Grid lines & Y-axis ticks
    ctx.font = `700 ${w < 500 ? 9 : 10}px monospace`;
    ctx.textAlign = "right";
    ctx.textBaseline = "middle";
    const yTicks = chartMode === "root-prop" ? [0, 0.25, 0.5, 0.75, 1] : [0, 0.25, 0.5, 0.75, 1].map((f) => f * maxTaoY);
    for (const tick of yTicks) {
      const y = yForValue(tick);
      ctx.strokeStyle = "rgba(255,255,255,.1)";
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.moveTo(pad.left, y);
      ctx.lineTo(pad.left + plotW, y);
      ctx.stroke();
      ctx.fillStyle = "#8a8880";
      const label = chartMode === "root-prop"
        ? `${Math.round(tick * 100)}%`
        : `${tick >= 100 ? tick.toFixed(0) : tick.toFixed(1)} τ`;
      ctx.fillText(label, pad.left - 10, y);
    }

    // X-axis ticks (months or years)
    ctx.textAlign = "center";
    ctx.textBaseline = "top";
    const xStepDays = horizonDays <= 365 ? 90 : horizonDays <= 730 ? 180 : 365;
    for (let d = 0; d <= horizonDays; d += xStepDays) {
      const x = xForDay(d);
      ctx.strokeStyle = "rgba(255,255,255,.07)";
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.moveTo(x, pad.top);
      ctx.lineTo(x, pad.top + plotH);
      ctx.stroke();
      ctx.fillStyle = "#8a8880";
      const xLabel = d === 0
        ? "TODAY"
        : d % 365 === 0
          ? `${d / 365}Y`
          : `${Math.round(d / 30.4375)}M`;
      ctx.fillText(xLabel, x, pad.top + plotH + 12);
    }

    // Plot border
    ctx.strokeStyle = "rgba(255,255,255,.25)";
    ctx.lineWidth = 1;
    ctx.strokeRect(pad.left, pad.top, plotW, plotH);

    const drawSeries = (
      points: Array<{ x: number; y: number }>,
      color: string,
      width: number,
      dashed = false,
      glow = false,
    ) => {
      if (points.length < 2) return;
      ctx.save();
      ctx.beginPath();
      ctx.moveTo(points[0].x, points[0].y);
      for (let i = 1; i < points.length; i++) ctx.lineTo(points[i].x, points[i].y);
      ctx.strokeStyle = color;
      ctx.lineWidth = width;
      if (dashed) ctx.setLineDash([6, 5]);
      if (glow) {
        ctx.shadowColor = color;
        ctx.shadowBlur = 12;
      }
      ctx.stroke();
      ctx.restore();
    };

    if (chartMode === "root-prop") {
      // Target horizontal line
      const targetY = yForValue(projection.targetRootProportion);
      ctx.save();
      ctx.setLineDash([5, 4]);
      ctx.strokeStyle = "rgba(217,255,67,.75)";
      ctx.lineWidth = 1.2;
      ctx.beginPath();
      ctx.moveTo(pad.left, targetY);
      ctx.lineTo(pad.left + plotW, targetY);
      ctx.stroke();
      ctx.restore();
      ctx.fillStyle = "#d9ff43";
      ctx.textAlign = "right";
      ctx.textBaseline = "bottom";
      ctx.fillText(`TARGET ${(projection.targetRootProportion * 100).toFixed(1)}%`, pad.left + plotW - 6, targetY - 4);

      // Buyback crossover threshold line
      let buyY: number | null = null;
      if (
        projection.buybackCrossoverRootProp !== null
        && projection.buybackCrossoverRootProp > 0.02
        && projection.buybackCrossoverRootProp < 0.98
      ) {
        buyY = yForValue(projection.buybackCrossoverRootProp);
        ctx.save();
        ctx.setLineDash([4, 4]);
        ctx.strokeStyle = "rgba(255,159,67,.7)";
        ctx.lineWidth = 1.1;
        ctx.beginPath();
        ctx.moveTo(pad.left, buyY);
        ctx.lineTo(pad.left + plotW, buyY);
        ctx.stroke();
        ctx.restore();
        ctx.fillStyle = "#ff9f43";
        ctx.textAlign = "left";
        ctx.textBaseline = buyY < pad.top + 20 ? "top" : "bottom";
        ctx.fillText(
          `GROSS CHAIN BUYS < ${(projection.buybackCrossoverRootProp * 100).toFixed(1)}%`,
          pad.left + 8,
          buyY < pad.top + 20 ? buyY + 4 : buyY - 4,
        );
      }

      // Net-profit (net buybacks > miner + gamma sell) threshold line (assuming constant α price)
      if (
        projection.netPositiveRootProp !== null
        && projection.netPositiveRootProp > 0.01
        && projection.netPositiveRootProp < 0.98
      ) {
        const netY = yForValue(projection.netPositiveRootProp);
        ctx.save();
        ctx.setLineDash([4, 4]);
        ctx.strokeStyle = "rgba(22,199,132,.85)";
        ctx.lineWidth = 1.25;
        ctx.beginPath();
        ctx.moveTo(pad.left, netY);
        ctx.lineTo(pad.left + plotW, netY);
        ctx.stroke();
        ctx.restore();
        ctx.fillStyle = "#16c784";
        ctx.textAlign = "left";
        const buyNearTop = buyY !== null && buyY < pad.top + 20;
        const nearBuy = buyY !== null && Math.abs(netY - buyY) < 18;
        const placeBelow = netY < pad.top + 20 || nearBuy;
        const netLabelY = placeBelow
          ? (buyNearTop && nearBuy ? buyY + 18 : netY + 4)
          : netY - 4;
        ctx.textBaseline = placeBelow ? "top" : "bottom";
        ctx.fillText(
          `NET PROFIT < ${(projection.netPositiveRootProp * 100).toFixed(1)}%${projection.netPositiveViaHalving ? " (HALVING)" : ""}`,
          pad.left + 8,
          netLabelY,
        );
      }

      // Comparison baseline curve (alpha_out only)
      const basePts = baseline.map((p) => ({ x: xForDay(p.day), y: yForValue(p.rootProportion) }));
      drawSeries(basePts, "rgba(180,178,170,.65)", 1.5, true, false);

      // Area fill under primary curve
      const primaryPts = series.map((p) => ({ x: xForDay(p.day), y: yForValue(p.rootProportion) }));
      const gradient = ctx.createLinearGradient(0, pad.top, 0, pad.top + plotH);
      gradient.addColorStop(0, "rgba(255,63,145,.28)");
      gradient.addColorStop(1, "rgba(255,63,145,0)");
      ctx.beginPath();
      ctx.moveTo(primaryPts[0].x, pad.top + plotH);
      for (const pt of primaryPts) ctx.lineTo(pt.x, pt.y);
      ctx.lineTo(primaryPts[primaryPts.length - 1].x, pad.top + plotH);
      ctx.closePath();
      ctx.fillStyle = gradient;
      ctx.fill();

      drawSeries(primaryPts, "#ff3f91", 2.5, false, true);

      // Highlight buyback crossover dot
      if (
        projection.buybackCrossoverDays !== null
        && projection.buybackCrossoverDays > 0
        && projection.buybackCrossoverDays <= horizonDays
        && projection.buybackCrossoverRootProp !== null
      ) {
        const cx = xForDay(projection.buybackCrossoverDays);
        const cy = yForValue(projection.buybackCrossoverRootProp);
        ctx.beginPath();
        ctx.arc(cx, cy, 5.5, 0, Math.PI * 2);
        ctx.fillStyle = "#ff9f43";
        ctx.fill();
        ctx.beginPath();
        ctx.arc(cx, cy, 10, 0, Math.PI * 2);
        ctx.strokeStyle = "rgba(255,159,67,.75)";
        ctx.lineWidth = 1.2;
        ctx.stroke();
      }

      // Highlight net-profit (net buy > sell) crossover dot
      if (
        projection.netPositiveDays !== null
        && projection.netPositiveDays > 0
        && projection.netPositiveDays <= horizonDays
        && projection.netPositiveRootProp !== null
      ) {
        const nx = xForDay(projection.netPositiveDays);
        const ny = yForValue(projection.netPositiveRootProp);
        ctx.beginPath();
        ctx.arc(nx, ny, 5.5, 0, Math.PI * 2);
        ctx.fillStyle = "#16c784";
        ctx.fill();
        ctx.beginPath();
        ctx.arc(nx, ny, 10, 0, Math.PI * 2);
        ctx.strokeStyle = "rgba(22,199,132,.8)";
        ctx.lineWidth = 1.2;
        ctx.stroke();
      }

      // Highlight target ETA dot
      if (
        projection.targetEtaDays !== null
        && projection.targetEtaDays >= 0
        && projection.targetEtaDays <= horizonDays
      ) {
        const tx = xForDay(projection.targetEtaDays);
        const ty = yForValue(projection.targetRootProportion);
        ctx.beginPath();
        ctx.arc(tx, ty, 5.5, 0, Math.PI * 2);
        ctx.fillStyle = "#d9ff43";
        ctx.fill();
        ctx.beginPath();
        ctx.arc(tx, ty, 10.5, 0, Math.PI * 2);
        ctx.strokeStyle = "rgba(217,255,67,.85)";
        ctx.lineWidth = 1.2;
        ctx.stroke();
      }
    } else {
      // Routing view: LP TAO/day vs Chain-Buy TAO/day + halving-aware Miner & Gamma Sell curve
      const sellPts = series.map((p) => ({ x: xForDay(p.day), y: yForValue(p.sellTaoPerDay) }));
      drawSeries(sellPts, "rgba(255,63,145,.85)", 1.5, true, false);
      const startSell = series[0]?.sellTaoPerDay ?? (minerLiquidationTaoPerDay + gammaSellTaoPerDay);
      const endSell = series.at(-1)?.sellTaoPerDay ?? startSell;
      const sellStepped = Math.abs(startSell - endSell) > 1e-4;
      const sellPrefix = gammaSellTaoPerDay > 1e-6 ? "MINER + GAMMA SELL" : "MINER SELL";
      ctx.fillStyle = "#ff619f";
      ctx.textBaseline = "bottom";
      if (sellStepped) {
        ctx.textAlign = "left";
        ctx.fillText(
          `${sellPrefix} ${compactTao(startSell)}/D`,
          pad.left + 8,
          Math.max(pad.top + 14, yForValue(startSell) - 4),
        );
        ctx.textAlign = "right";
        ctx.fillText(
          `POST-HALVING ${compactTao(endSell)}/D`,
          pad.left + plotW - 6,
          Math.max(pad.top + 14, yForValue(endSell) - 4),
        );
      } else {
        ctx.textAlign = "right";
        ctx.fillText(
          `${sellPrefix} ${compactTao(endSell)}/D`,
          pad.left + plotW - 6,
          Math.max(pad.top + 14, yForValue(endSell) - 4),
        );
      }

      if (regime === "alpha-out-only") {
        // In alpha-out-only (0% TAO emission / 100% burn or disabled), actual LP & chain-buy TAO are 0;
        // plot the decaying LP ceiling dashed so owners see the future cap if/when TAO emissions resume.
        const ceilingPts = series.map((p) => ({ x: xForDay(p.day), y: yForValue(p.lpCeilingTaoPerDay) }));
        drawSeries(ceilingPts, "#d9ff43", 2, true, false);
        const zeroY = yForValue(0);
        drawSeries([{ x: pad.left, y: zeroY }, { x: pad.left + plotW, y: zeroY }], "#ff9f43", 2, false, false);
        ctx.fillStyle = "#d9ff43";
        ctx.textAlign = "left";
        ctx.textBaseline = "top";
        ctx.fillText("0% TAO INFLOW IN α_OUT-ONLY · DASHED = FUTURE LP CEILING", pad.left + 8, pad.top + 8);
      } else {
        const lpPts = series.map((p) => ({ x: xForDay(p.day), y: yForValue(p.lpTaoPerDay) }));
        const buyPts = series.map((p) => ({ x: xForDay(p.day), y: yForValue(p.chainBuyTaoPerDay) }));
        drawSeries(lpPts, "#d9ff43", 2.2, false, true);
        drawSeries(buyPts, "#ff9f43", 2.5, false, true);
      }
    }

    // Active scrub crosshair
    const activeIdx = scrubIndex !== null ? Math.min(series.length - 1, Math.max(0, scrubIndex)) : null;
    if (activeIdx !== null) {
      const point = series[activeIdx];
      const sx = xForDay(point.day);
      ctx.save();
      ctx.strokeStyle = "rgba(255,255,255,.45)";
      ctx.lineWidth = 1;
      ctx.setLineDash([3, 3]);
      ctx.beginPath();
      ctx.moveTo(sx, pad.top);
      ctx.lineTo(sx, pad.top + plotH);
      ctx.stroke();
      ctx.restore();

      const sy = chartMode === "root-prop"
        ? yForValue(point.rootProportion)
        : regime === "alpha-out-only"
          ? yForValue(point.lpCeilingTaoPerDay)
          : yForValue(point.chainBuyTaoPerDay);
      ctx.beginPath();
      ctx.arc(sx, sy, 6, 0, Math.PI * 2);
      ctx.fillStyle = "#ffffff";
      ctx.fill();
      ctx.beginPath();
      ctx.arc(sx, sy, 11, 0, Math.PI * 2);
      ctx.strokeStyle = chartMode === "root-prop" ? "#ff3f91" : regime === "alpha-out-only" ? "#d9ff43" : "#ff9f43";
      ctx.lineWidth = 1.2;
      ctx.stroke();
    }
  }, [chartMode, gammaSellTaoPerDay, horizonDays, minerLiquidationTaoPerDay, projection, regime, scrubIndex, sizeTick]);

  const handlePointer = (clientX: number, target: HTMLCanvasElement) => {
    const rect = target.getBoundingClientRect();
    const padLeft = rect.width < 520 ? 48 : 62;
    const padRight = 26;
    const plotW = Math.max(1, rect.width - padLeft - padRight);
    const frac = Math.min(1, Math.max(0, (clientX - rect.left - padLeft) / plotW));
    const idx = Math.round(frac * Math.max(0, projection.series.length - 1));
    onScrubIndex(idx);
  };

  return (
    <div className="canvas-stage maturity-canvas-stage">
      <canvas
        ref={canvasRef}
        className="surface-canvas maturity-canvas"
        role="img"
        tabIndex={0}
        aria-label={chartMode === "root-prop"
          ? "Projected root proportion decay trajectory over time with alpha-out baseline, target maturity threshold, gross chain-buy (LP cap binding) threshold line, and net-profit (net buy greater than sell) line assuming constant alpha price."
          : "Projected daily LP TAO ceiling versus gross chain-buy TAO and miner liquidation over subnet maturity."}
        onPointerDown={(event) => {
          event.currentTarget.setPointerCapture(event.pointerId);
          handlePointer(event.clientX, event.currentTarget);
        }}
        onPointerMove={(event) => {
          if (event.pointerType === "mouse" || event.buttons > 0) {
            handlePointer(event.clientX, event.currentTarget);
          }
        }}
        onPointerLeave={() => onScrubIndex(null)}
        onKeyDown={(event) => {
          const maxIdx = Math.max(0, projection.series.length - 1);
          const current = scrubIndex ?? 0;
          if (event.key === "ArrowRight") {
            event.preventDefault();
            onScrubIndex(Math.min(maxIdx, current + 3));
          } else if (event.key === "ArrowLeft") {
            event.preventDefault();
            onScrubIndex(Math.max(0, current - 3));
          } else if (event.key === "Home") {
            event.preventDefault();
            onScrubIndex(0);
          } else if (event.key === "End") {
            event.preventDefault();
            onScrubIndex(maxIdx);
          } else if (event.key === "Escape") {
            onScrubIndex(null);
          }
        }}
      >
        Your browser does not support canvas.
      </canvas>
      <div className="interaction-hint">HOVER OR DRAG TO SCRUB TIMELINE &nbsp; / &nbsp; ← → KEYS TO STEP</div>
      <div className="graph-legend">
        {chartMode === "root-prop" ? (
          <>
            <span className="legend-swatch is-pink" /> Projected root_prop
            <span className="legend-swatch is-dashed" /> α_out only
            <span className="legend-swatch is-acid" /> Target
            <span className="legend-swatch is-orange" /> Gross chain buys (LP cap binds)
            <span className="legend-swatch is-emerald" /> Net profit (buy &gt; sell)
          </>
        ) : regime === "alpha-out-only" ? (
          <>
            <span className="legend-swatch is-acid-dashed" /> Future LP ceiling (if TAO resumes)
            <span className="legend-swatch is-orange" /> Actual TAO routing (0 τ/d)
            <span className="legend-swatch is-pink" /> Miner sell / day
          </>
        ) : (
          <>
            <span className="legend-swatch is-acid" /> LP TAO / day
            <span className="legend-swatch is-orange" /> Gross Chain Buy / day
            <span className="legend-swatch is-pink" /> Miner sell / day
          </>
        )}
      </div>
    </div>
  );
}

function BuybackBurnCanvas({
  analysis,
  chartMode,
  scrubIndex,
  onScrubIndex,
  onSelectBuybackTao,
}: {
  analysis: BuybackBurnAnalysis;
  chartMode: BuybackChartMode;
  scrubIndex: number | null;
  onScrubIndex: (index: number | null) => void;
  onSelectBuybackTao: (tao: number) => void;
}) {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const [sizeTick, setSizeTick] = useState(0);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const observer = new ResizeObserver(() => setSizeTick((value) => value + 1));
    observer.observe(canvas);
    return () => observer.disconnect();
  }, []);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const rect = canvas.getBoundingClientRect();
    if (!rect.width || !rect.height) return;
    const dpr = window.devicePixelRatio || 1;
    canvas.width = Math.round(rect.width * dpr);
    canvas.height = Math.round(rect.height * dpr);
    const ctx = canvas.getContext("2d");
    if (!ctx) return;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);

    const w = rect.width;
    const h = rect.height;
    ctx.clearRect(0, 0, w, h);

    const compactLayout = w < 540;
    const pad = {
      top: 44,
      right: compactLayout ? 18 : 74,
      bottom: 58,
      left: compactLayout ? 54 : 68,
    };
    const plotW = Math.max(40, w - pad.left - pad.right);
    const plotH = Math.max(40, h - pad.top - pad.bottom);

    const formatAxisTao = (v: number) => {
      const sign = v < -1e-6 ? "−" : v > 1e-6 ? "+" : "";
      const a = Math.abs(v);
      if (a >= 1_000_000) return `${sign}${(a / 1_000_000).toFixed(1)}m τ`;
      if (a >= 1_000) return `${sign}${(a / 1_000).toFixed(a >= 10_000 ? 0 : 1)}k τ`;
      if (a >= 10) return `${sign}${a.toFixed(0)} τ`;
      return `${sign}${a.toFixed(1)} τ`;
    };
    const formatAxisTaoUnsigned = (v: number) => {
      const a = Math.abs(v);
      if (a >= 1_000_000) return `${(a / 1_000_000).toFixed(1)}m τ`;
      if (a >= 1_000) return `${(a / 1_000).toFixed(a >= 10_000 ? 0 : 1)}k τ`;
      return `${a.toFixed(0)} τ`;
    };
    const formatAxisUsd = (v: number) => {
      const sign = v < -1e-6 ? "−" : v > 1e-6 ? "+" : "";
      const a = Math.abs(v);
      if (a >= 1_000_000) return `${sign}$${(a / 1_000_000).toFixed(1)}m`;
      if (a >= 1_000) return `${sign}$${(a / 1_000).toFixed(a >= 100_000 ? 0 : 1)}k`;
      return `${sign}$${a.toFixed(0)}`;
    };

    const drawSplitCurve = (
      pts: Array<{ x: number; y: number; val: number }>,
      zeroY: number,
    ) => {
      if (pts.length < 2) return;
      // Positive area fill (emerald) & negative area fill (pink)
      for (let i = 0; i < pts.length - 1; i++) {
        const p0 = pts[i];
        const p1 = pts[i + 1];
        const sameSign = (p0.val >= 0 && p1.val >= 0) || (p0.val <= 0 && p1.val <= 0);
        const fillSeg = (ax: number, ay: number, bx: number, by: number, positive: boolean) => {
          ctx.beginPath();
          ctx.moveTo(ax, zeroY);
          ctx.lineTo(ax, ay);
          ctx.lineTo(bx, by);
          ctx.lineTo(bx, zeroY);
          ctx.closePath();
          ctx.fillStyle = positive ? "rgba(22,199,132,.22)" : "rgba(255,63,145,.22)";
          ctx.fill();

          ctx.save();
          ctx.beginPath();
          ctx.moveTo(ax, ay);
          ctx.lineTo(bx, by);
          ctx.strokeStyle = positive ? "#16c784" : "#ff3f91";
          ctx.lineWidth = 2.5;
          ctx.shadowColor = positive ? "#16c784" : "#ff3f91";
          ctx.shadowBlur = 10;
          ctx.stroke();
          ctx.restore();
        };

        if (sameSign) {
          fillSeg(p0.x, p0.y, p1.x, p1.y, p0.val + p1.val >= 0);
        } else {
          const span = p1.val - p0.val;
          const frac = Math.abs(span) > 1e-12 ? Math.min(1, Math.max(0, (0 - p0.val) / span)) : 0.5;
          const crossX = p0.x + (p1.x - p0.x) * frac;
          fillSeg(p0.x, p0.y, crossX, zeroY, p0.val >= 0);
          fillSeg(crossX, zeroY, p1.x, p1.y, p1.val >= 0);
        }
      }
    };

    if (chartMode === "curve") {
      const points = analysis.points;
      if (!points.length) return;
      const maxX = Math.max(1, analysis.maxTao);
      const xForTao = (tao: number) => pad.left + (Math.min(maxX, Math.max(0, tao)) / maxX) * plotW;

      let minNet = 0;
      let maxNet = 0;
      for (const pt of points) {
        if (pt.netGainTao < minNet) minNet = pt.netGainTao;
        if (pt.netGainTao > maxNet) maxNet = pt.netGainTao;
      }
      const rawSpan = Math.max(10, maxNet - minNet);
      const yMin = minNet - rawSpan * 0.14;
      const yMax = maxNet + rawSpan * 0.16;
      const ySpan = Math.max(1e-6, yMax - yMin);
      const yForVal = (val: number) => pad.top + (1 - (Math.min(yMax, Math.max(yMin, val)) - yMin) / ySpan) * plotH;
      const zeroY = yForVal(0);

      // Horizontal grid & left (TAO) + right (USD) Y-axis ticks
      ctx.font = `700 ${compactLayout ? 9 : 10}px monospace`;
      ctx.textBaseline = "middle";
      const ySteps = 4;
      for (let i = 0; i <= ySteps; i++) {
        const val = yMin + (ySpan * i) / ySteps;
        const y = yForVal(val);
        ctx.strokeStyle = "rgba(255,255,255,.09)";
        ctx.lineWidth = 1;
        ctx.beginPath();
        ctx.moveTo(pad.left, y);
        ctx.lineTo(pad.left + plotW, y);
        ctx.stroke();

        ctx.fillStyle = val >= 0 ? "#8a8880" : "#9c7c89";
        ctx.textAlign = "right";
        ctx.fillText(formatAxisTao(val), pad.left - 8, y);

        if (!compactLayout) {
          ctx.textAlign = "left";
          ctx.fillStyle = "#7a7770";
          ctx.fillText(formatAxisUsd(val * analysis.taoUsdRate), pad.left + plotW + 8, y);
        }
      }

      // Vertical grid & X-axis ticks (TAO + USD on two lines)
      const xSteps = compactLayout ? 4 : 5;
      ctx.textAlign = "center";
      ctx.textBaseline = "top";
      for (let i = 0; i <= xSteps; i++) {
        const taoVal = (maxX * i) / xSteps;
        const x = xForTao(taoVal);
        ctx.strokeStyle = "rgba(255,255,255,.07)";
        ctx.lineWidth = 1;
        ctx.beginPath();
        ctx.moveTo(x, pad.top);
        ctx.lineTo(x, pad.top + plotH);
        ctx.stroke();

        ctx.fillStyle = "#a3a097";
        ctx.fillText(formatAxisTaoUnsigned(taoVal), x, pad.top + plotH + 10);
        ctx.fillStyle = "#6f6d66";
        ctx.fillText(compactUnsignedUsd(taoVal * analysis.taoUsdRate), x, pad.top + plotH + 24);
      }

      // Plot border
      ctx.strokeStyle = "rgba(255,255,255,.25)";
      ctx.lineWidth = 1;
      ctx.strokeRect(pad.left, pad.top, plotW, plotH);

      // Zero break-even line
      ctx.save();
      ctx.setLineDash([5, 4]);
      ctx.strokeStyle = "rgba(255,255,255,.65)";
      ctx.lineWidth = 1.25;
      ctx.beginPath();
      ctx.moveTo(pad.left, zeroY);
      ctx.lineTo(pad.left + plotW, zeroY);
      ctx.stroke();
      ctx.restore();
      ctx.fillStyle = "#d5d2ca";
      ctx.textAlign = "right";
      ctx.textBaseline = zeroY < pad.top + 18 ? "top" : "bottom";
      ctx.fillText(
        "BREAK-EVEN (0 τ / $0)",
        pad.left + plotW - 6,
        zeroY < pad.top + 18 ? zeroY + 4 : zeroY - 4,
      );

      // Rank #1 vertical threshold line
      if (
        analysis.rank1ThresholdTao !== null
        && analysis.rank1ThresholdTao > 0
        && analysis.rank1ThresholdTao <= maxX
      ) {
        const rx = xForTao(analysis.rank1ThresholdTao);
        ctx.save();
        ctx.setLineDash([4, 4]);
        ctx.strokeStyle = "rgba(255,159,67,.75)";
        ctx.lineWidth = 1.2;
        ctx.beginPath();
        ctx.moveTo(rx, pad.top);
        ctx.lineTo(rx, pad.top + plotH);
        ctx.stroke();
        ctx.restore();
        ctx.fillStyle = "#ff9f43";
        ctx.textAlign = rx > pad.left + plotW * 0.72 ? "right" : "left";
        ctx.textBaseline = "top";
        ctx.fillText(
          `RANK #1 (${formatAxisTaoUnsigned(analysis.rank1ThresholdTao)})`,
          rx > pad.left + plotW * 0.72 ? rx - 6 : rx + 6,
          pad.top + 8,
        );
      }

      // Dashed Gross Extra Emissions curve (clamped to plot top so Net curve stays dominant)
      ctx.save();
      ctx.beginPath();
      points.forEach((pt, idx) => {
        const x = xForTao(pt.buybackTao);
        const y = yForVal(pt.cumulativeGainTao);
        if (idx === 0) ctx.moveTo(x, y);
        else ctx.lineTo(x, y);
      });
      ctx.setLineDash([5, 4]);
      ctx.strokeStyle = "rgba(217,255,67,.55)";
      ctx.lineWidth = 1.4;
      ctx.stroke();
      ctx.restore();

      // Primary Net Gain / Loss curve
      const curvePts = points.map((pt) => ({
        x: xForTao(pt.buybackTao),
        y: yForVal(pt.netGainTao),
        val: pt.netGainTao,
      }));
      drawSplitCurve(curvePts, zeroY);

      // Break-even crossing dots
      for (const beX of [analysis.breakEvenMinTao, analysis.breakEvenMaxTao]) {
        if (beX !== null && beX > 0 && beX <= maxX) {
          const bx = xForTao(beX);
          ctx.beginPath();
          ctx.arc(bx, zeroY, 4.5, 0, Math.PI * 2);
          ctx.fillStyle = "#16c784";
          ctx.fill();
          ctx.beginPath();
          ctx.arc(bx, zeroY, 8.5, 0, Math.PI * 2);
          ctx.strokeStyle = "rgba(22,199,132,.8)";
          ctx.lineWidth = 1.2;
          ctx.stroke();
        }
      }

      // Optimal X* dot
      if (analysis.optimalPoint.buybackTao > 0 && analysis.optimalPoint.buybackTao <= maxX) {
        const ox = xForTao(analysis.optimalPoint.buybackTao);
        const oy = yForVal(analysis.optimalPoint.netGainTao);
        ctx.beginPath();
        ctx.arc(ox, oy, 5.5, 0, Math.PI * 2);
        ctx.fillStyle = "#d9ff43";
        ctx.fill();
        ctx.beginPath();
        ctx.arc(ox, oy, 10.5, 0, Math.PI * 2);
        ctx.strokeStyle = "rgba(217,255,67,.85)";
        ctx.lineWidth = 1.3;
        ctx.stroke();
      }

      // Selected X vertical pin (if inside range)
      const activePoint = scrubIndex !== null
        ? points[Math.min(points.length - 1, Math.max(0, scrubIndex))]
        : analysis.selectedPoint;
      if (activePoint && activePoint.buybackTao <= maxX) {
        const sx = xForTao(activePoint.buybackTao);
        const sy = yForVal(activePoint.netGainTao);
        ctx.save();
        ctx.strokeStyle = "rgba(255,255,255,.5)";
        ctx.lineWidth = 1;
        ctx.setLineDash([3, 3]);
        ctx.beginPath();
        ctx.moveTo(sx, pad.top);
        ctx.lineTo(sx, pad.top + plotH);
        ctx.stroke();
        ctx.restore();

        ctx.beginPath();
        ctx.arc(sx, sy, 6, 0, Math.PI * 2);
        ctx.fillStyle = "#ffffff";
        ctx.fill();
        ctx.beginPath();
        ctx.arc(sx, sy, 11, 0, Math.PI * 2);
        ctx.strokeStyle = activePoint.netGainTao >= 0 ? "#16c784" : "#ff3f91";
        ctx.lineWidth = 1.4;
        ctx.stroke();
      }
    } else {
      // Timeline mode: Day 0 -> Horizon cumulative net gain/loss + gross cumulative gain for selected X
      const timeline = analysis.selectedTimeline;
      if (!timeline.length) return;
      const maxDay = Math.max(1, analysis.horizonDays - 1);
      const xForDay = (day: number) => pad.left + (Math.min(maxDay, Math.max(0, day)) / maxDay) * plotW;

      let minVal = -analysis.selectedPoint.buybackTao;
      let maxVal = Math.max(0, analysis.selectedPoint.cumulativeGainTao, analysis.selectedPoint.netGainTao);
      for (const pt of timeline) {
        if (pt.cumulativeNetGainTao < minVal) minVal = pt.cumulativeNetGainTao;
        if (pt.cumulativeNetGainTao > maxVal) maxVal = pt.cumulativeNetGainTao;
        if (pt.cumulativeGainTao > maxVal) maxVal = pt.cumulativeGainTao;
      }
      const rawSpan = Math.max(10, maxVal - minVal);
      const yMin = minVal - rawSpan * 0.12;
      const yMax = maxVal + rawSpan * 0.14;
      const ySpan = Math.max(1e-6, yMax - yMin);
      const yForVal = (val: number) => pad.top + (1 - (Math.min(yMax, Math.max(yMin, val)) - yMin) / ySpan) * plotH;
      const zeroY = yForVal(0);

      ctx.font = `700 ${compactLayout ? 9 : 10}px monospace`;
      ctx.textBaseline = "middle";
      const ySteps = 4;
      for (let i = 0; i <= ySteps; i++) {
        const val = yMin + (ySpan * i) / ySteps;
        const y = yForVal(val);
        ctx.strokeStyle = "rgba(255,255,255,.09)";
        ctx.lineWidth = 1;
        ctx.beginPath();
        ctx.moveTo(pad.left, y);
        ctx.lineTo(pad.left + plotW, y);
        ctx.stroke();

        ctx.fillStyle = val >= 0 ? "#8a8880" : "#9c7c89";
        ctx.textAlign = "right";
        ctx.fillText(formatAxisTao(val), pad.left - 8, y);

        if (!compactLayout) {
          ctx.textAlign = "left";
          ctx.fillStyle = "#7a7770";
          ctx.fillText(formatAxisUsd(val * analysis.taoUsdRate), pad.left + plotW + 8, y);
        }
      }

      const dayStep = analysis.horizonDays <= 60 ? 15 : analysis.horizonDays <= 180 ? 30 : 60;
      ctx.textAlign = "center";
      ctx.textBaseline = "top";
      for (let d = 0; d <= maxDay; d += dayStep) {
        const x = xForDay(d);
        ctx.strokeStyle = "rgba(255,255,255,.07)";
        ctx.lineWidth = 1;
        ctx.beginPath();
        ctx.moveTo(x, pad.top);
        ctx.lineTo(x, pad.top + plotH);
        ctx.stroke();
        ctx.fillStyle = "#a3a097";
        ctx.fillText(d === 0 ? "DAY 0" : `${d}D`, x, pad.top + plotH + 12);
      }

      ctx.strokeStyle = "rgba(255,255,255,.25)";
      ctx.lineWidth = 1;
      ctx.strokeRect(pad.left, pad.top, plotW, plotH);

      // Break-even 0 line
      ctx.save();
      ctx.setLineDash([5, 4]);
      ctx.strokeStyle = "rgba(255,255,255,.65)";
      ctx.lineWidth = 1.25;
      ctx.beginPath();
      ctx.moveTo(pad.left, zeroY);
      ctx.lineTo(pad.left + plotW, zeroY);
      ctx.stroke();
      ctx.restore();
      ctx.fillStyle = "#d5d2ca";
      ctx.textAlign = "right";
      ctx.textBaseline = zeroY < pad.top + 18 ? "top" : "bottom";
      ctx.fillText("BREAK-EVEN (0 τ / $0)", pad.left + plotW - 6, zeroY < pad.top + 18 ? zeroY + 4 : zeroY - 4);

      // Cumulative Gross Extra Emissions dashed curve
      ctx.save();
      ctx.beginPath();
      timeline.forEach((pt, idx) => {
        const x = xForDay(pt.day);
        const y = yForVal(pt.cumulativeGainTao);
        if (idx === 0) ctx.moveTo(x, y);
        else ctx.lineTo(x, y);
      });
      ctx.setLineDash([5, 4]);
      ctx.strokeStyle = "rgba(217,255,67,.65)";
      ctx.lineWidth = 1.5;
      ctx.stroke();
      ctx.restore();

      // Cumulative Net Gain/Loss curve
      const netPts = timeline.map((pt) => ({
        x: xForDay(pt.day),
        y: yForVal(pt.cumulativeNetGainTao),
        val: pt.cumulativeNetGainTao,
      }));
      drawSplitCurve(netPts, zeroY);

      // Payback day dot
      if (
        analysis.selectedPoint.paybackDays !== null
        && analysis.selectedPoint.paybackDays > 0
        && analysis.selectedPoint.paybackDays <= maxDay
      ) {
        const px = xForDay(analysis.selectedPoint.paybackDays);
        ctx.beginPath();
        ctx.arc(px, zeroY, 5.5, 0, Math.PI * 2);
        ctx.fillStyle = "#d9ff43";
        ctx.fill();
        ctx.beginPath();
        ctx.arc(px, zeroY, 10.5, 0, Math.PI * 2);
        ctx.strokeStyle = "rgba(217,255,67,.85)";
        ctx.lineWidth = 1.3;
        ctx.stroke();
        ctx.fillStyle = "#d9ff43";
        ctx.textAlign = px > pad.left + plotW * 0.72 ? "right" : "left";
        ctx.textBaseline = "bottom";
        ctx.fillText(`PAYBACK DAY ${analysis.selectedPoint.paybackDays.toFixed(1)}`, px > pad.left + plotW * 0.72 ? px - 8 : px + 8, zeroY - 8);
      }

      // Active scrubbed day crosshair
      const activeIdx = scrubIndex !== null
        ? Math.min(timeline.length - 1, Math.max(0, scrubIndex))
        : timeline.length - 1;
      const point = timeline[activeIdx];
      if (point) {
        const sx = xForDay(point.day);
        const sy = yForVal(point.cumulativeNetGainTao);
        ctx.save();
        ctx.strokeStyle = "rgba(255,255,255,.45)";
        ctx.lineWidth = 1;
        ctx.setLineDash([3, 3]);
        ctx.beginPath();
        ctx.moveTo(sx, pad.top);
        ctx.lineTo(sx, pad.top + plotH);
        ctx.stroke();
        ctx.restore();

        ctx.beginPath();
        ctx.arc(sx, sy, 6, 0, Math.PI * 2);
        ctx.fillStyle = "#ffffff";
        ctx.fill();
        ctx.beginPath();
        ctx.arc(sx, sy, 11, 0, Math.PI * 2);
        ctx.strokeStyle = point.cumulativeNetGainTao >= 0 ? "#16c784" : "#ff3f91";
        ctx.lineWidth = 1.4;
        ctx.stroke();
      }
    }
  }, [analysis, chartMode, scrubIndex, sizeTick]);

  const resolveIndexFromPointer = (clientX: number, target: HTMLCanvasElement) => {
    const rect = target.getBoundingClientRect();
    const compactLayout = rect.width < 540;
    const padLeft = compactLayout ? 54 : 68;
    const padRight = compactLayout ? 18 : 74;
    const plotW = Math.max(1, rect.width - padLeft - padRight);
    const frac = Math.min(1, Math.max(0, (clientX - rect.left - padLeft) / plotW));

    if (chartMode === "curve") {
      const targetX = frac * Math.max(1, analysis.maxTao);
      let bestIdx = 0;
      let bestDist = Infinity;
      for (let i = 0; i < analysis.points.length; i++) {
        const d = Math.abs(analysis.points[i].buybackTao - targetX);
        if (d < bestDist) {
          bestDist = d;
          bestIdx = i;
        }
      }
      return bestIdx;
    }
    return Math.round(frac * Math.max(0, analysis.selectedTimeline.length - 1));
  };

  return (
    <div className="canvas-stage buyback-roi-canvas-stage">
      <canvas
        ref={canvasRef}
        className="surface-canvas maturity-canvas"
        role="img"
        tabIndex={0}
        aria-label={chartMode === "curve"
          ? `Subnet net gain or loss in TAO and USD versus instantaneous owner buyback and burn size X under Bittensor Release 509 over ${analysis.horizonDays} days.`
          : `Day-by-day cumulative subnet net gain or loss over ${analysis.horizonDays} days for a ${analysis.selectedPoint.buybackTao.toFixed(0)} TAO instantaneous buyback and burn under Release 509.`}
        onPointerDown={(event) => {
          event.currentTarget.setPointerCapture(event.pointerId);
          const idx = resolveIndexFromPointer(event.clientX, event.currentTarget);
          onScrubIndex(idx);
          if (chartMode === "curve" && analysis.points[idx]) {
            onSelectBuybackTao(analysis.points[idx].buybackTao);
          }
        }}
        onPointerMove={(event) => {
          if (event.pointerType === "mouse" || event.buttons > 0) {
            const idx = resolveIndexFromPointer(event.clientX, event.currentTarget);
            onScrubIndex(idx);
            if (chartMode === "curve" && event.buttons > 0 && analysis.points[idx]) {
              onSelectBuybackTao(analysis.points[idx].buybackTao);
            }
          }
        }}
        onPointerLeave={() => onScrubIndex(null)}
        onKeyDown={(event) => {
          const listLen = chartMode === "curve" ? analysis.points.length : analysis.selectedTimeline.length;
          const maxIdx = Math.max(0, listLen - 1);
          const current = scrubIndex ?? 0;
          let nextIdx: number | null = null;
          if (event.key === "ArrowRight") {
            event.preventDefault();
            nextIdx = Math.min(maxIdx, current + 1);
          } else if (event.key === "ArrowLeft") {
            event.preventDefault();
            nextIdx = Math.max(0, current - 1);
          } else if (event.key === "Home") {
            event.preventDefault();
            nextIdx = 0;
          } else if (event.key === "End") {
            event.preventDefault();
            nextIdx = maxIdx;
          } else if (event.key === "Escape") {
            onScrubIndex(null);
            return;
          }
          if (nextIdx !== null) {
            onScrubIndex(nextIdx);
            if (chartMode === "curve" && analysis.points[nextIdx]) {
              onSelectBuybackTao(analysis.points[nextIdx].buybackTao);
            }
          }
        }}
      >
        Your browser does not support canvas.
      </canvas>
      <div className="interaction-hint">
        {chartMode === "curve"
          ? "HOVER TO INSPECT · CLICK OR DRAG TO LOCK X  /  ← → KEYS TO STEP"
          : "HOVER OR DRAG TO SCRUB DECAY TIMELINE  /  ← → KEYS TO STEP"}
      </div>
      <div className="graph-legend">
        {chartMode === "curve" ? (
          <>
            <span className="legend-swatch is-emerald" /> Net gain (&gt; 0)
            <span className="legend-swatch is-pink" /> Net loss (&lt; 0)
            <span className="legend-swatch is-acid-dashed" /> Cumulative extra emissions
            <span className="legend-swatch is-orange" /> Rank #1 threshold
          </>
        ) : (
          <>
            <span className="legend-swatch is-emerald" /> Cumulative net gain
            <span className="legend-swatch is-pink" /> Cumulative net loss
            <span className="legend-swatch is-acid-dashed" /> Cumulative extra emissions
          </>
        )}
      </div>
    </div>
  );
}

function IsometricSurface({
  mode,
  subnets,
  gateBar,
  gateExponent,
  subnet,
  burn,
  share,
  derivedShare,
  maxShare,
  incomingGammaBuyTaoPerBlock = 0,
}: {
  mode: SurfaceMode;
  subnets: SubnetPoint[];
  gateBar: number;
  gateExponent: number;
  subnet: SubnetPoint;
  burn: number;
  share: number;
  derivedShare: number;
  maxShare: number;
  incomingGammaBuyTaoPerBlock?: number;
}) {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const dragRef = useRef<{ x: number; y: number; action: "rotate" | "pan" } | null>(null);
  const [view, setView] = useState({ yaw: -Math.PI / 4, pitch: 0.9, zoom: 1, panX: 0, panY: 0 });
  const [sizeTick, setSizeTick] = useState(0);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const observer = new ResizeObserver(() => setSizeTick((value) => value + 1));
    observer.observe(canvas);
    return () => observer.disconnect();
  }, []);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const rect = canvas.getBoundingClientRect();
    if (!rect.width || !rect.height) return;
    const dpr = window.devicePixelRatio || 1;
    canvas.width = Math.round(rect.width * dpr);
    canvas.height = Math.round(rect.height * dpr);
    const ctx = canvas.getContext("2d");
    if (!ctx) return;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    const w = rect.width;
    const h = rect.height;
    ctx.clearRect(0, 0, w, h);

    const steps = 34;
    const values: number[][] = [];
    let minValue = Infinity;
    let maxValue = -Infinity;
    for (let yi = 0; yi <= steps; yi++) {
      values[yi] = [];
      for (let xi = 0; xi <= steps; xi++) {
        const value = surfaceValue(mode, subnet, xi / steps, (yi / steps) * maxShare, incomingGammaBuyTaoPerBlock);
        values[yi][xi] = value;
        minValue = Math.min(minValue, value);
        maxValue = Math.max(maxValue, value);
      }
    }
    const span = Math.max(1e-9, maxValue - minValue);
    const normalizedHeight = (value: number) => {
      const normalized = Math.min(1, Math.max(0, (value - minValue) / span));
      return Math.pow(normalized, 0.92) * 0.62;
    };
    const surfaceColor = (value: number) => {
      const t = Math.min(1, Math.max(0, (value - minValue) / span));
      const low = [67, 22, 180];
      const middle = [255, 19, 139];
      const high = [217, 255, 67];
      const split = 0.72;
      const from = t < split ? low : middle;
      const to = t < split ? middle : high;
      const amount = t < split ? t / split : (t - split) / (1 - split);
      const channels = from.map((channel, index) => Math.round(channel + (to[index] - channel) * amount));
      return `rgba(${channels[0]}, ${channels[1]}, ${channels[2]}, .82)`;
    };
    const cy = Math.cos(view.yaw);
    const sy = Math.sin(view.yaw);
    const cp = Math.cos(view.pitch);
    const sp = Math.sin(view.pitch);
    const planeScale = Math.min(w * 0.66, h * 0.82) * view.zoom;
    const project = (x: number, y: number, z = 0) => {
      const px = x - 0.5;
      const py = y - 0.5;
      const rx = px * cy - py * sy;
      const ry = px * sy + py * cy;
      const projectedY = ry * cp - z * sp;
      const depth = ry * sp + z * cp;
      return {
        x: w * 0.5 + view.panX + rx * planeScale,
        y: h * 0.55 + view.panY + projectedY * planeScale,
        depth,
      };
    };

    const drawLine = (points: ReturnType<typeof project>[]) => {
      ctx.beginPath();
      ctx.moveTo(points[0].x, points[0].y);
      for (let i = 1; i < points.length; i++) ctx.lineTo(points[i].x, points[i].y);
      ctx.stroke();
    };

    const drawAxis = (
      start: ReturnType<typeof project>,
      end: ReturnType<typeof project>,
      label: string,
      color: string,
      side: 1 | -1,
    ) => {
      const dx = end.x - start.x;
      const dy = end.y - start.y;
      const length = Math.max(1, Math.hypot(dx, dy));
      const ux = dx / length;
      const uy = dy / length;
      const nx = -uy;
      const ny = ux;
      const arrowSize = w < 500 ? 5 : 7;

      ctx.strokeStyle = color;
      ctx.lineWidth = w < 500 ? 1.2 : 1.5;
      drawLine([start, end]);
      drawLine([
        { ...end, x: end.x - ux * arrowSize + nx * arrowSize * 0.55, y: end.y - uy * arrowSize + ny * arrowSize * 0.55 },
        end,
        { ...end, x: end.x - ux * arrowSize - nx * arrowSize * 0.55, y: end.y - uy * arrowSize - ny * arrowSize * 0.55 },
      ]);

      let angle = Math.atan2(dy, dx);
      if (angle > Math.PI / 2 || angle < -Math.PI / 2) angle += Math.PI;
      const offset = w < 500 ? 11 : 15;
      const labelX = (start.x + end.x) / 2 + nx * side * offset;
      const labelY = (start.y + end.y) / 2 + ny * side * offset;
      ctx.save();
      ctx.translate(labelX, labelY);
      ctx.rotate(angle);
      ctx.font = `700 ${w < 500 ? 7 : 9}px monospace`;
      ctx.textAlign = "center";
      ctx.textBaseline = "middle";
      const labelWidth = ctx.measureText(label).width;
      ctx.fillStyle = "rgba(17,17,17,.9)";
      ctx.fillRect(-labelWidth / 2 - 6, -7, labelWidth + 12, 14);
      ctx.strokeStyle = color;
      ctx.lineWidth = 0.7;
      ctx.strokeRect(-labelWidth / 2 - 6, -7, labelWidth + 12, 14);
      ctx.fillStyle = color;
      ctx.fillText(label, 0, 0.5);
      ctx.restore();
    };

    const floorZ = -0.055;
    ctx.strokeStyle = "rgba(255,255,255,.1)";
    ctx.lineWidth = 0.7;
    for (let i = 0; i <= 10; i++) {
      const position = i / 10;
      drawLine([project(position, 0, floorZ), project(position, 1, floorZ)]);
      drawLine([project(0, position, floorZ), project(1, position, floorZ)]);
    }
    const floorCorners = [
      project(0, 0, floorZ),
      project(1, 0, floorZ),
      project(1, 1, floorZ),
      project(0, 1, floorZ),
    ];
    ctx.strokeStyle = "rgba(255,255,255,.22)";
    ctx.lineWidth = 1;
    drawLine([...floorCorners, floorCorners[0]]);
    ctx.strokeStyle = "rgba(255,255,255,.09)";
    for (const [x, y] of [[0, 0], [1, 0], [1, 1], [0, 1]]) {
      drawLine([project(x, y, floorZ), project(x, y, 0.68)]);
    }

    const cells: Array<{
      points: ReturnType<typeof project>[];
      value: number;
      depth: number;
    }> = [];
    for (let yi = 0; yi < steps; yi++) {
      for (let xi = 0; xi < steps; xi++) {
        const x0 = xi / steps;
        const x1 = (xi + 1) / steps;
        const y0 = yi / steps;
        const y1 = (yi + 1) / steps;
        const points = [
          project(x0, y0, normalizedHeight(values[yi][xi])),
          project(x1, y0, normalizedHeight(values[yi][xi + 1])),
          project(x1, y1, normalizedHeight(values[yi + 1][xi + 1])),
          project(x0, y1, normalizedHeight(values[yi + 1][xi])),
        ];
        cells.push({
          points,
          value: (values[yi][xi] + values[yi][xi + 1] + values[yi + 1][xi + 1] + values[yi + 1][xi]) / 4,
          depth: points.reduce((sum, point) => sum + point.depth, 0) / 4,
        });
      }
    }
    cells.sort((a, b) => a.depth - b.depth);
    for (const cell of cells) {
      ctx.beginPath();
      ctx.moveTo(cell.points[0].x, cell.points[0].y);
      for (let i = 1; i < cell.points.length; i++) ctx.lineTo(cell.points[i].x, cell.points[i].y);
      ctx.closePath();
      ctx.fillStyle = surfaceColor(cell.value);
      ctx.fill();
      ctx.strokeStyle = "rgba(255,255,255,.14)";
      ctx.lineWidth = 0.5;
      ctx.stroke();
    }

    const edgePoints = [
      Array.from({ length: steps + 1 }, (_, index) => project(index / steps, 0, normalizedHeight(values[0][index]))),
      Array.from({ length: steps + 1 }, (_, index) => project(1, index / steps, normalizedHeight(values[index][steps]))),
      Array.from({ length: steps + 1 }, (_, index) => project(1 - index / steps, 1, normalizedHeight(values[steps][steps - index]))),
      Array.from({ length: steps + 1 }, (_, index) => project(0, 1 - index / steps, normalizedHeight(values[steps - index][0]))),
    ];
    ctx.strokeStyle = "rgba(255,255,255,.38)";
    ctx.lineWidth = 1.2;
    for (const edge of edgePoints) drawLine(edge);

    // Dashed reference curve: pre-v505 behavior where MinerBurned cut TAO share to 0% at 100% burn.
    ctx.save();
    ctx.beginPath();
    for (let i = 0; i <= 80; i++) {
      const pathBurn = i / 80;
      const legacyShare = Math.min(
        maxShare,
        calculateLegacyPre505TaoShare(subnets, gateBar, gateExponent, subnet.netuid, pathBurn),
      );
      const legacyValue = surfaceValue(mode, subnet, pathBurn, legacyShare, incomingGammaBuyTaoPerBlock);
      const point = project(
        pathBurn,
        maxShare ? legacyShare / maxShare : 0,
        normalizedHeight(legacyValue) + 0.012,
      );
      if (i === 0) ctx.moveTo(point.x, point.y);
      else ctx.lineTo(point.x, point.y);
    }
    ctx.setLineDash([5, 5]);
    ctx.strokeStyle = "rgba(255, 255, 255, .42)";
    ctx.lineWidth = 1.4;
    ctx.stroke();
    ctx.restore();

    // Solid glowing path: v505 EMA-fixed TAO share across 0% -> 100% miner burn (burn-independent).
    const clampedDerivedShare = Math.min(maxShare, Math.max(0, derivedShare));
    ctx.beginPath();
    for (let i = 0; i <= 80; i++) {
      const pathBurn = i / 80;
      const pathValue = surfaceValue(mode, subnet, pathBurn, clampedDerivedShare, incomingGammaBuyTaoPerBlock);
      const point = project(
        pathBurn,
        maxShare ? clampedDerivedShare / maxShare : 0,
        normalizedHeight(pathValue) + 0.015,
      );
      if (i === 0) ctx.moveTo(point.x, point.y);
      else ctx.lineTo(point.x, point.y);
    }
    ctx.strokeStyle = "#ffffff";
    ctx.lineWidth = 2.2;
    ctx.shadowColor = mode === "alpha" ? "#d9ff43" : "#ff9f43";
    ctx.shadowBlur = 14;
    ctx.stroke();
    ctx.shadowBlur = 0;

    const clampedShare = Math.min(maxShare, Math.max(0, share));
    const markerValue = surfaceValue(mode, subnet, burn, clampedShare, incomingGammaBuyTaoPerBlock);
    const marker = project(
      burn,
      maxShare ? clampedShare / maxShare : 0,
      normalizedHeight(markerValue) + 0.022,
    );
    ctx.beginPath();
    ctx.arc(marker.x, marker.y, 7, 0, Math.PI * 2);
    ctx.fillStyle = "#fff";
    ctx.shadowColor = mode === "alpha" ? "#d9ff43" : "#ff9f43";
    ctx.shadowBlur = 22;
    ctx.fill();
    ctx.shadowBlur = 0;
    ctx.beginPath();
    ctx.arc(marker.x, marker.y, 13, 0, Math.PI * 2);
    ctx.strokeStyle = mode === "alpha" ? "#d9ff43" : "#ff9f43";
    ctx.lineWidth = 1;
    ctx.stroke();

    const taoAxisMaximum = maxShare * 100;
    const taoAxisLabel = `${taoAxisMaximum.toFixed(taoAxisMaximum < 1 ? 2 : 1)}%`;
    const valueAxisLabel = mode === "alpha" ? "ALPHA IN" : "NET BUY PRESSURE";
    const axisFloor = floorZ - 0.012;
    drawAxis(
      project(0, 1, axisFloor),
      project(1, 1, axisFloor),
      "X · MINER BURN · 0% → 100%",
      "#ff3f91",
      1,
    );
    drawAxis(
      project(0, 0, axisFloor),
      project(0, 1, axisFloor),
      `Y · TAO EMISSION · 0% → ${taoAxisLabel}`,
      "#d9ff43",
      1,
    );
    drawAxis(
      project(0, 0, floorZ),
      project(0, 0, 0.68),
      `Z · ${valueAxisLabel} · LOW → HIGH`,
      "#ffffff",
      -1,
    );
  }, [burn, derivedShare, gateBar, gateExponent, incomingGammaBuyTaoPerBlock, maxShare, mode, share, sizeTick, subnet, subnets, view]);

  const resetView = () => setView({ yaw: -Math.PI / 4, pitch: 0.9, zoom: 1, panX: 0, panY: 0 });

  return (
    <div className="canvas-stage">
      <canvas
        ref={canvasRef}
        className="surface-canvas"
        role="img"
        tabIndex={0}
        aria-label={mode === "alpha"
          ? "Interactive isometric capped alpha injection surface. X axis is miner burn, Y axis is TAO emission, and Z axis is the modeled result."
          : "Interactive isometric net chain-buy pressure surface. X axis is miner burn, Y axis is TAO emission, and Z axis is the modeled result."}
        onPointerDown={(event) => {
          event.currentTarget.setPointerCapture(event.pointerId);
          dragRef.current = {
            x: event.clientX,
            y: event.clientY,
            action: event.shiftKey || event.button === 1 ? "pan" : "rotate",
          };
        }}
        onPointerMove={(event) => {
          if (!dragRef.current) return;
          const dx = event.clientX - dragRef.current.x;
          const dy = event.clientY - dragRef.current.y;
          const action = dragRef.current.action;
          dragRef.current = { x: event.clientX, y: event.clientY, action };
          setView((current) => action === "pan"
            ? {
                ...current,
                panX: Math.max(-180, Math.min(180, current.panX + dx)),
                panY: Math.max(-150, Math.min(150, current.panY + dy)),
              }
            : {
                ...current,
                yaw: current.yaw + dx * 0.008,
                pitch: Math.max(0.38, Math.min(1.28, current.pitch + dy * 0.006)),
              });
        }}
        onPointerUp={() => { dragRef.current = null; }}
        onPointerCancel={() => { dragRef.current = null; }}
        onWheel={(event) => {
          event.preventDefault();
          setView((current) => ({
            ...current,
            zoom: Math.max(0.72, Math.min(1.42, current.zoom - event.deltaY * 0.001)),
          }));
        }}
        onKeyDown={(event) => {
          if (event.shiftKey && event.key === "ArrowLeft") setView((current) => ({ ...current, panX: Math.max(-180, current.panX - 12) }));
          else if (event.shiftKey && event.key === "ArrowRight") setView((current) => ({ ...current, panX: Math.min(180, current.panX + 12) }));
          else if (event.shiftKey && event.key === "ArrowUp") setView((current) => ({ ...current, panY: Math.max(-150, current.panY - 12) }));
          else if (event.shiftKey && event.key === "ArrowDown") setView((current) => ({ ...current, panY: Math.min(150, current.panY + 12) }));
          else if (event.key === "ArrowLeft") setView((current) => ({ ...current, yaw: current.yaw - 0.08 }));
          else if (event.key === "ArrowRight") setView((current) => ({ ...current, yaw: current.yaw + 0.08 }));
          else if (event.key === "ArrowUp") setView((current) => ({ ...current, pitch: Math.max(0.38, current.pitch - 0.06) }));
          else if (event.key === "ArrowDown") setView((current) => ({ ...current, pitch: Math.min(1.28, current.pitch + 0.06) }));
          if (event.key === "+" || event.key === "=") setView((current) => ({ ...current, zoom: Math.min(1.42, current.zoom + 0.08) }));
          if (event.key === "-") setView((current) => ({ ...current, zoom: Math.max(0.72, current.zoom - 0.08) }));
        }}
      >
        Your browser does not support canvas.
      </canvas>
      <button className="view-reset" type="button" onClick={resetView}>Reset view</button>
      <div className="graph-legend">
        <span className="legend-path" /> v505 EMA-fixed TAO path
        <span className="legend-path-legacy" /> pre-v505 burn-cut path
        <span className="legend-point" /> Current scenario
      </div>
      <div className={`value-key ${mode}`} aria-hidden="true">
        <span>LOW</span><i /><span>HIGH</span>
      </div>
      <div className="interaction-hint">DRAG · ROTATE &nbsp; / &nbsp; SHIFT + DRAG · MOVE &nbsp; / &nbsp; SCROLL · ZOOM</div>
    </div>
  );
}

function Slider({
  label,
  value,
  display,
  min,
  max,
  step,
  onChange,
  describedBy,
  disabled = false,
  className = "",
}: {
  label: string;
  value: number;
  display: string;
  min: number;
  max: number;
  step: number;
  onChange: (value: number) => void;
  describedBy?: string;
  disabled?: boolean;
  className?: string;
}) {
  return (
    <label className={`range-label ${className} ${disabled ? "is-disabled" : ""}`.trim()}>
      <span>{label}</span><output>{display}</output>
      <input
        type="range"
        min={min}
        max={max}
        step={step}
        value={value}
        disabled={disabled}
        onChange={(event) => onChange(Number(event.target.value))}
        aria-describedby={describedBy}
      />
      <span className="range-min">{min.toFixed(0)}%</span>
      <span className="range-max">{max === 100 ? "100%" : `${max.toFixed(3)}%`}</span>
    </label>
  );
}

function SplitSlotControl({
  label,
  valuePercent,
  minPercent,
  maxPercent,
  ruleText,
  detail,
  locked,
  onToggleLock,
  onChange,
}: {
  label: string;
  valuePercent: number;
  minPercent: number;
  maxPercent: number;
  ruleText: string;
  detail?: ReactNode;
  locked: boolean;
  onToggleLock: () => void;
  onChange: (percent: number) => void;
}) {
  const [draft, setDraft] = useState<string | null>(null);
  const formatted = valuePercent.toFixed(1);
  const commitDraft = () => {
    if (draft === null) return;
    const parsed = Number(draft);
    setDraft(null);
    if (Number.isFinite(parsed)) onChange(parsed);
  };

  return (
    <div className={`split-slider ${locked ? "is-locked" : ""}`}>
      <div className="split-slider-head">
        <span>{label}</span>
        <div className="split-slot-actions">
          <label className="split-num-wrap">
            <span className="sr-only">{label} percentage</span>
            <input
              type="number"
              min={minPercent}
              max={maxPercent}
              step={0.1}
              value={draft ?? formatted}
              onFocus={() => setDraft(formatted)}
              onChange={(event) => {
                const raw = event.target.value;
                setDraft(raw);
                const parsed = Number(raw);
                if (raw.trim() !== "" && Number.isFinite(parsed) && parsed >= minPercent && parsed <= maxPercent) {
                  onChange(parsed);
                }
              }}
              onBlur={commitDraft}
              onKeyDown={(event) => {
                if (event.key === "Enter") {
                  commitDraft();
                  event.currentTarget.blur();
                } else if (event.key === "Escape") {
                  setDraft(null);
                  event.currentTarget.blur();
                }
              }}
            />
            <em>%</em>
          </label>
          <button
            type="button"
            className={`split-lock-btn ${locked ? "is-locked" : ""}`}
            aria-pressed={locked}
            onClick={onToggleLock}
          >
            {locked ? "Locked" : "Lock"}
          </button>
        </div>
      </div>
      <input
        type="range"
        aria-label={label}
        min={minPercent}
        max={maxPercent}
        step={0.1}
        value={Number(formatted)}
        onChange={(event) => {
          setDraft(null);
          onChange(Number(event.target.value));
        }}
      />
      {detail}
      <small>{ruleText}</small>
    </div>
  );
}

export default function Home() {
  const [activeTab, setActiveTab] = useState<WorkspaceTab>("surfaces");
  const [selectedNetuid, setSelectedNetuid] = useState(51);
  const [subnetFilter, setSubnetFilter] = useState<"all" | "enabled" | "disabled">("all");
  const [subnetSort, setSubnetSort] = useState<"netuid" | "price-rank" | "emission-rank">("netuid");
  const [simulateEnabled, setSimulateEnabled] = useState(false);
  const [snapshot, setSnapshot] = useState<LiveSnapshot | null>(null);
  const [finneyFlow, setFinneyFlow] = useState<FinneyFlowSnapshot | null>(null);
  const [finneyFlowStatus, setFinneyFlowStatus] = useState<"idle" | "loading" | "live" | "error">("idle");
  const [gateRank, setGateRank] = useState(FALLBACK_GATE_RANK);
  const baseModelSubnets = snapshot?.subnets ?? FALLBACK_SUBNETS;
  const modelSubnets = useMemo(() => {
    if (!finneyFlow) return baseModelSubnets;
    return baseModelSubnets.map((subnet) => {
      const live = finneyFlow.subnets[subnet.netuid];
      if (!live) return subnet;
      return {
        ...subnet,
        creditedFlowTao: live.creditedTao,
        pendingFlowTao: live.pendingTao,
        pendingFlowFraction: live.pendingFraction,
        flowFromReplay: false,
      };
    });
  }, [baseModelSubnets, finneyFlow]);
  const baseInactiveSubnets = snapshot?.inactiveSubnets ?? FALLBACK_INACTIVE_SUBNETS;
  const inactiveSubnets = useMemo(() => {
    if (!finneyFlow) return baseInactiveSubnets;
    return baseInactiveSubnets.map((subnet) => {
      const live = finneyFlow.subnets[subnet.netuid];
      if (!live) return subnet;
      return {
        ...subnet,
        creditedFlowTao: live.creditedTao,
        pendingFlowTao: live.pendingTao,
        pendingFlowFraction: live.pendingFraction,
        flowFromReplay: false,
      };
    });
  }, [baseInactiveSubnets, finneyFlow]);
  const allSubnets = useMemo(
    () => [...modelSubnets, ...inactiveSubnets].sort((a, b) => a.netuid - b.netuid),
    [inactiveSubnets, modelSubnets],
  );
  const enabledSubnets = useMemo(
    () => modelSubnets.filter((subnet) => !isSubnetEmissionsDisabled(subnet)),
    [modelSubnets],
  );
  const disabledSubnets = useMemo(
    () => allSubnets.filter((subnet) => isSubnetEmissionsDisabled(subnet)),
    [allSubnets],
  );
  const alphaPriceRanks = useMemo(
    () => deriveAlphaPriceRanks(allSubnets),
    [allSubnets],
  );
  const availableGateRanks = Math.max(1, modelSubnets.filter(
    (subnet) => subnet.emaPrice > 0,
  ).length);
  const defaultGateRank = snapshot?.gateRank ?? FALLBACK_GATE_RANK;
  const effectiveGateRank = gateRank === 0 ? 0 : Math.min(gateRank, availableGateRanks);
  // null = follow live Finney chain state automatically (auto-activates V600 Gated Flow once on-chain FlowGateEnabled flips true).
  const [flowGateOverride, setFlowGateOverride] = useState<boolean | null>(null);
  const [flowGateTempOverride, setFlowGateTempOverride] = useState<number | null>(null);
  const [maturityLambdaPctOverride, setMaturityLambdaPctOverride] = useState<number | null>(null);
  const [liquidityKTaoOverride, setLiquidityKTaoOverride] = useState<number | null>(null);
  const [flowRankMode, setFlowRankMode] = useState<FlowRankMode>("v600-sqrt-pool");
  const [flowRankOverride, setFlowRankOverride] = useState<number | null>(null);
  const [pendingPctOverride, setPendingPctOverride] = useState<number | null>(null);
  const [buybackHorizonDays, setBuybackHorizonDays] = useState(180);
  const [buybackPriceMode, setBuybackPriceMode] = useState<BuybackPriceMode>("amm-and-ema");
  const [buybackPnlBasis, setBuybackPnlBasis] = useState<BuybackPnlBasis>("total-tao");
  const [buybackChartMode, setBuybackChartMode] = useState<BuybackChartMode>("curve");
  const [buybackAmountTao, setBuybackAmountTao] = useState(0);
  const [buybackMaxTao, setBuybackMaxTao] = useState<number | null>(null);
  const [buybackScrubIndex, setBuybackScrubIndex] = useState<number | null>(null);
  const [buybackTaoDraft, setBuybackTaoDraft] = useState<string | null>(null);
  const [buybackUsdDraft, setBuybackUsdDraft] = useState<string | null>(null);
  const buybackActive = buybackAmountTao > 0;
  const liveChainFlowGateEnabled = finneyFlow?.flowGateEnabled ?? false;
  const liveChainFlowGateTemperature = finneyFlow?.flowGateTemperature ?? FLOW_GATE_DEFAULT_TEMPERATURE;
  const liveChainMaturityLambda = finneyFlow?.maturityLambda ?? FLOW_MATURITY_DEFAULT_LAMBDA;
  const liveChainLiquidityKTao = finneyFlow?.liquidityKTao ?? FLOW_PRICE_LIQUIDITY_K_DEFAULT;
  const flowGateState = resolveLiveFlowGateState({
    liveFlowGateEnabled: liveChainFlowGateEnabled,
    liveFlowGateTemperature: liveChainFlowGateTemperature,
    liveMaturityLambda: liveChainMaturityLambda,
    liveLiquidityKTao: liveChainLiquidityKTao,
    flowGateOverride,
    temperatureOverride: flowGateTempOverride,
    maturityLambdaOverride: maturityLambdaPctOverride !== null ? maturityLambdaPctOverride / 100 : null,
    liquidityKTaoOverride,
    buybackActive,
  });
  const effectiveFlowGateEnabled = flowGateState.effectiveFlowGateEnabled;
  const flowGateMode = flowGateState.mode;
  const flowGateTemperature = flowGateState.scenarioTemperature;
  const maturityLambda = flowGateState.scenarioMaturityLambda;
  const maturityLambdaPct = maturityLambda * 100;
  const liquidityKTao = flowGateState.scenarioLiquidityKTao;
  const activeFlowGateTemperature = flowGateState.activeTemperature;
  const activeMaturityLambda = flowGateState.activeMaturityLambda;
  const activeLiquidityKTao = flowGateState.activeLiquidityKTao;
  const flowMidpoint = effectiveGateRank === 0 ? defaultGateRank : effectiveGateRank;
  const hasCustomFlowParams = flowGateTempOverride !== null
    || maturityLambdaPctOverride !== null
    || liquidityKTaoOverride !== null
    || flowRankMode !== "v600-sqrt-pool"
    || flowRankOverride !== null
    || pendingPctOverride !== null;
  // Derive from the loaded network, never the moving burn, price, or per-subnet flow scenario.
  const gateBar = useMemo(() => effectiveGateRank === 0 ? 0
    : effectiveGateRank === defaultGateRank && activeMaturityLambda === 0 && activeLiquidityKTao === 0
      ? snapshot?.gateBar ?? FALLBACK_GATE_BAR
      : deriveRankGateBar(modelSubnets, effectiveGateRank, activeMaturityLambda, activeLiquidityKTao),
  [activeLiquidityKTao, activeMaturityLambda, defaultGateRank, effectiveGateRank, modelSubnets, snapshot]);
  const previewFlowGateBar = useMemo(() => effectiveGateRank === 0 ? 0
    : effectiveGateRank === defaultGateRank && maturityLambda === 0 && liquidityKTao === 0
      ? snapshot?.gateBar ?? FALLBACK_GATE_BAR
      : deriveRankGateBar(modelSubnets, effectiveGateRank, maturityLambda, liquidityKTao),
  [defaultGateRank, effectiveGateRank, liquidityKTao, maturityLambda, modelSubnets, snapshot]);
  const gateExponent = snapshot?.gateExponent ?? FALLBACK_GATE_EXPONENT;
  const networkFlowGateOptions = useMemo<FlowGateOptions>(() => ({
    priceGateEnabled: effectiveGateRank !== 0,
    flowGateEnabled: effectiveFlowGateEnabled,
    flowGateMidpoint: flowMidpoint,
    flowGateTemperature: activeFlowGateTemperature,
    maturityLambda: activeMaturityLambda,
    liquidityKTao: activeLiquidityKTao,
    flowRankMode,
  }), [activeFlowGateTemperature, activeLiquidityKTao, activeMaturityLambda, effectiveFlowGateEnabled, effectiveGateRank, flowMidpoint, flowRankMode]);
  const flowGateOptions = useMemo<FlowGateOptions>(() => ({
    ...networkFlowGateOptions,
    selectedFlowRankOverride: effectiveFlowGateEnabled && !buybackActive ? flowRankOverride : null,
    selectedPendingFractionOverride: effectiveFlowGateEnabled && !buybackActive && pendingPctOverride !== null ? pendingPctOverride / 100 : null,
  }), [buybackActive, effectiveFlowGateEnabled, flowRankOverride, networkFlowGateOptions, pendingPctOverride]);
  const previewFlowGateOptions = useMemo<FlowGateOptions>(() => ({
    priceGateEnabled: effectiveGateRank !== 0,
    flowGateEnabled: true,
    flowGateMidpoint: flowMidpoint,
    flowGateTemperature,
    maturityLambda,
    liquidityKTao,
    flowRankMode,
    selectedFlowRankOverride: flowRankOverride,
    selectedPendingFractionOverride: pendingPctOverride !== null ? pendingPctOverride / 100 : null,
  }), [effectiveGateRank, flowGateTemperature, flowMidpoint, flowRankMode, flowRankOverride, liquidityKTao, maturityLambda, pendingPctOverride]);
  const emissionRanks = useMemo(
    () => deriveEmissionRanks(modelSubnets, gateBar, gateExponent, networkFlowGateOptions),
    [gateBar, gateExponent, modelSubnets, networkFlowGateOptions],
  );
  const sortedEnabledSubnets = useMemo(
    () => subnetSort === "emission-rank"
      ? [...enabledSubnets].sort(
        (a, b) => (emissionRanks.get(a.netuid)?.rank ?? Infinity) - (emissionRanks.get(b.netuid)?.rank ?? Infinity)
          || (alphaPriceRanks.get(a.netuid) ?? Infinity) - (alphaPriceRanks.get(b.netuid) ?? Infinity)
          || a.netuid - b.netuid,
      )
      : subnetSort === "price-rank"
        ? [...enabledSubnets].sort((a, b) => (alphaPriceRanks.get(a.netuid) ?? Infinity) - (alphaPriceRanks.get(b.netuid) ?? Infinity) || a.netuid - b.netuid)
        : enabledSubnets,
    [alphaPriceRanks, emissionRanks, enabledSubnets, subnetSort],
  );
  const sortedDisabledSubnets = useMemo(
    () => subnetSort === "price-rank" || subnetSort === "emission-rank"
      ? [...disabledSubnets].sort((a, b) => (alphaPriceRanks.get(a.netuid) ?? Infinity) - (alphaPriceRanks.get(b.netuid) ?? Infinity) || a.netuid - b.netuid)
      : disabledSubnets,
    [alphaPriceRanks, disabledSubnets, subnetSort],
  );
  const taoUsdRate = snapshot?.taoUsd ?? FALLBACK_TAO_USD;
  const networkRootStakeWeight = useMemo(
    () => deriveNetworkRootStakeWeight(modelSubnets),
    [modelSubnets],
  );
  const networkMatureRootProp = useMemo(
    () => deriveMatureRootProportion(modelSubnets),
    [modelSubnets],
  );
  const [maturityTargetPct, setMaturityTargetPct] = useState(Number((networkMatureRootProp * 100).toFixed(1)));
  const [maturityRegime, setMaturityRegime] = useState<MaturityRegime>("active");
  const [maturityHorizonDays, setMaturityHorizonDays] = useState(1095);
  const [maturityRecycleOverride, setMaturityRecycleOverride] = useState<number | null>(null);
  const [maturityPoolTaxPct, setMaturityPoolTaxPct] = useState(DEFAULT_POOL_LIQUIDITY_TAX_RATE * 100);
  const [maturityRootStakeDeltaPct, setMaturityRootStakeDeltaPct] = useState(0);
  const [maturityChartMode, setMaturityChartMode] = useState<MaturityChartMode>("root-prop");
  const [maturityScrubIndex, setMaturityScrubIndex] = useState<number | null>(null);
  const referenceSubnet = useMemo(
    () => allSubnets.find((subnet) => subnet.netuid === selectedNetuid)
      ?? enabledSubnets[0]
      ?? allSubnets[0],
    [allSubnets, enabledSubnets, selectedNetuid],
  );
  const isSelectedDisabled = isSubnetEmissionsDisabled(referenceSubnet);
  const emissionsCurrentlyOff = isSelectedDisabled && !simulateEnabled;
  const [burnPercent, setBurnPercent] = useState(referenceSubnet.minerBurned * 100);
  const [taoShareScenarioEnabled, setTaoShareScenarioEnabled] = useState(false);
  const [taoShareOverride, setTaoShareOverride] = useState<number | null>(null);
  const clearTaoShareScenario = useCallback(() => {
    setTaoShareScenarioEnabled(false);
    setTaoShareOverride(null);
  }, []);
  const [priceEnabled, setPriceEnabled] = useState(false);
  const [targetPriceInput, setTargetPriceInput] = useState("");
  const [targetRankDraft, setTargetRankDraft] = useState<string | null>(null);
  const [emaMode, setEmaMode] = useState<AlphaPriceEmaMode>("scale");
  const targetPrice = Number(targetPriceInput);
  const validTargetPrice = targetPriceInput.trim() !== "" && Number.isFinite(targetPrice) && targetPrice >= 1e-9;
  const targetPriceArg = priceEnabled && validTargetPrice ? targetPrice : null;
  const referenceAlphaRank = alphaPriceRanks.get(referenceSubnet.netuid);
  const maxAlphaRank = useMemo(
    () => Math.max(
      1,
      allSubnets.filter(
        (subnet) => subnet.netuid !== referenceSubnet.netuid && Number.isFinite(subnet.spotPrice) && subnet.spotPrice > 0,
      ).length + 1,
    ),
    [allSubnets, referenceSubnet.netuid],
  );
  const scenarioAlphaPriceRanks = useMemo(
    () => targetPriceArg !== null
      ? deriveAlphaPriceRanks(applyAlphaPriceScenario(allSubnets, referenceSubnet.netuid, targetPriceArg, "fixed"))
      : alphaPriceRanks,
    [allSubnets, alphaPriceRanks, referenceSubnet.netuid, targetPriceArg],
  );
  const modeledAlphaRank = scenarioAlphaPriceRanks.get(referenceSubnet.netuid);
  const modeledRankPeer = useMemo(() => {
    if (!priceEnabled || !validTargetPrice || modeledAlphaRank === undefined) return null;
    const match = deriveTargetPriceForAlphaRank(allSubnets, referenceSubnet.netuid, modeledAlphaRank);
    return match?.peer && match.peer.netuid !== referenceSubnet.netuid ? match.peer : null;
  }, [allSubnets, modeledAlphaRank, priceEnabled, referenceSubnet.netuid, validTargetPrice]);
  const priceAdjustedModelSubnets = useMemo(
    () => applyAlphaPriceScenario(modelSubnets, referenceSubnet.netuid, targetPriceArg, emaMode),
    [modelSubnets, referenceSubnet.netuid, targetPriceArg, emaMode],
  );
  const priceAdjustedReference = useMemo(
    () => priceAdjustedModelSubnets.find((subnet) => subnet.netuid === referenceSubnet.netuid)
      ?? applyAlphaPriceScenario([referenceSubnet], referenceSubnet.netuid, targetPriceArg, emaMode)[0],
    [priceAdjustedModelSubnets, referenceSubnet, targetPriceArg, emaMode],
  );
  const referenceSimulation = useMemo(
    () => buildSimulationNetwork(modelSubnets, referenceSubnet, simulateEnabled),
    [modelSubnets, referenceSubnet, simulateEnabled],
  );
  const simulation = useMemo(
    () => buildSimulationNetwork(priceAdjustedModelSubnets, priceAdjustedReference, simulateEnabled),
    [priceAdjustedModelSubnets, priceAdjustedReference, simulateEnabled],
  );
  const baseScenarioSubnets = simulation.subnets;
  const scenarioSubnets = useMemo(
    () => buybackActive
      ? applyInstantBuybackToSubnets(baseScenarioSubnets, referenceSubnet.netuid, buybackAmountTao, {
        priceMode: buybackPriceMode,
        maturityLambda,
        applySpotPrice: !(priceEnabled && validTargetPrice),
      })
      : baseScenarioSubnets,
    [
      baseScenarioSubnets,
      buybackActive,
      buybackAmountTao,
      buybackPriceMode,
      maturityLambda,
      priceEnabled,
      referenceSubnet.netuid,
      validTargetPrice,
    ],
  );
  const referenceEmissionRank = emissionRanks.get(referenceSubnet.netuid)?.rank;
  const scenarioEmissionRanks = useMemo(
    () => deriveEmissionRanks(
      scenarioSubnets,
      gateBar,
      gateExponent,
      flowGateOptions,
      referenceSubnet.netuid,
    ),
    [flowGateOptions, gateBar, gateExponent, referenceSubnet.netuid, scenarioSubnets],
  );
  const modeledEmissionEntry = scenarioEmissionRanks.get(referenceSubnet.netuid);
  const modeledEmissionRank = emissionsCurrentlyOff ? undefined : modeledEmissionEntry?.rank;
  const baseSelectedSubnet: ModeledSubnetPoint = scenarioSubnets.find(
    (subnet) => subnet.netuid === referenceSubnet.netuid,
  ) ?? priceAdjustedReference;
  const referenceWeights = useMemo(
    () => resolveSubnetEmissionWeights(baseSelectedSubnet),
    [baseSelectedSubnet],
  );
  const [rootPropScenarioEnabled, setRootPropScenarioEnabled] = useState(false);
  const [hypotheticalRootPropPct, setHypotheticalRootPropPct] = useState(referenceSubnet.rootProportion * 100);
  const effectiveRootPropOverride = rootPropScenarioEnabled && activeTab !== "conviction" && activeTab !== "gamma" && activeTab !== "buyback"
    ? Math.min(1, Math.max(0.05, hypotheticalRootPropPct / 100))
    : null;
  const hypotheticalTotalAlpha = effectiveRootPropOverride !== null
    ? Math.min(20_999_999, Math.max(0, alphaForRootProportion(effectiveRootPropOverride, networkRootStakeWeight)))
    : null;
  const [splitEnabled, setSplitEnabled] = useState(false);
  const [leasedSubnet, setLeasedSubnet] = useState(false);
  const [lockedSlots, setLockedSlots] = useState<EmissionWeightSlot[]>([]);
  const [customWeights, setCustomWeights] = useState<EmissionWeights>(referenceWeights);
  const activeWeights = splitEnabled ? customWeights : referenceWeights;
  const selectedSubnet: ModeledSubnetPoint = useMemo(() => ({
    ...baseSelectedSubnet,
    ...(effectiveRootPropOverride !== null && hypotheticalTotalAlpha !== null
      ? { rootProportion: effectiveRootPropOverride, totalAlpha: hypotheticalTotalAlpha }
      : {}),
    minerShare: activeWeights.miner,
    ownerShare: activeWeights.owner,
    validatorShare: activeWeights.validator,
    burnShare: activeWeights.burn,
    recycleShare: activeWeights.recycle,
    gammaShare: activeWeights.gamma,
  }), [activeWeights, baseSelectedSubnet, effectiveRootPropOverride, hypotheticalTotalAlpha]);
  const splitBounds = useMemo(
    () => getEmissionWeightBounds(selectedSubnet.rootProportion, activeWeights, leasedSubnet),
    [activeWeights, leasedSubnet, selectedSubnet.rootProportion],
  );
  const splitValidation = useMemo(
    () => validateEmissionWeights(activeWeights, selectedSubnet.rootProportion, leasedSubnet),
    [activeWeights, leasedSubnet, selectedSubnet.rootProportion],
  );
  const validatorCap = Math.max(0.5, splitBounds.validator.max);
  const validatorRootMeterPct = Math.min(100, (splitValidation.rootShare / validatorCap) * 100);
  const validatorAlphaMeterPct = Math.min(
    Math.max(0, 100 - validatorRootMeterPct),
    (splitValidation.alphaValidatorShare / validatorCap) * 100,
  );
  const alphaValiSqueezed = splitValidation.alphaValidatorShare < 0.05;
  const resetPriceScenario = useCallback(() => {
    setPriceEnabled(false);
    setTargetPriceInput("");
    setTargetRankDraft(null);
    setEmaMode("scale");
    clearTaoShareScenario();
  }, [clearTaoShareScenario]);
  const togglePriceScenario = (enabled: boolean) => {
    setPriceEnabled(enabled);
    setTargetRankDraft(null);
    clearTaoShareScenario();
    if (enabled) {
      if (!validTargetPrice) {
        const seedPrice = referenceSubnet.spotPrice > 0 ? referenceSubnet.spotPrice : 0.01;
        setTargetPriceInput(String(seedPrice));
      }
      const hasLaggingOrZeroEma = referenceSubnet.emaPrice <= 0
        || (referenceSubnet.spotPrice > 0 && referenceSubnet.emaPrice / referenceSubnet.spotPrice < 0.5);
      if (hasLaggingOrZeroEma) {
        setEmaMode("converge");
      }
    }
  };
  const applyTargetPricePreset = (price: number) => {
    const formatted = String(Number(price.toPrecision(4)));
    setTargetPriceInput(formatted);
    setTargetRankDraft(null);
    clearTaoShareScenario();
    if (!priceEnabled) {
      setPriceEnabled(true);
      const hasLaggingOrZeroEma = referenceSubnet.emaPrice <= 0
        || (referenceSubnet.spotPrice > 0 && referenceSubnet.emaPrice / referenceSubnet.spotPrice < 0.5);
      if (hasLaggingOrZeroEma) setEmaMode("converge");
    }
  };
  const applyTargetAlphaRank = (rank: number, preserveDraft = false) => {
    const match = deriveTargetPriceForAlphaRank(allSubnets, referenceSubnet.netuid, rank);
    if (!match) return;
    setTargetPriceInput(String(Number(match.spotPrice.toPrecision(6))));
    if (!preserveDraft) setTargetRankDraft(null);
    clearTaoShareScenario();
    if (!priceEnabled) {
      setPriceEnabled(true);
      const hasLaggingOrZeroEma = referenceSubnet.emaPrice <= 0
        || (referenceSubnet.spotPrice > 0 && referenceSubnet.emaPrice / referenceSubnet.spotPrice < 0.5);
      if (hasLaggingOrZeroEma) setEmaMode("converge");
    }
  };
  const resetSplitScenario = useCallback((nextSubnet: ModeledSubnetPoint) => {
    setRootPropScenarioEnabled(false);
    setHypotheticalRootPropPct(Number((nextSubnet.rootProportion * 100).toFixed(1)));
    setSplitEnabled(false);
    setLeasedSubnet(false);
    setLockedSlots([]);
    setCustomWeights(resolveSubnetEmissionWeights(nextSubnet));
  }, []);
  const toggleSlotLock = (slot: EmissionWeightSlot) => {
    setLockedSlots((current) => current.includes(slot)
      ? current.filter((item) => item !== slot)
      : [...current, slot]);
  };
  const updateSplitSlot = (slot: EmissionWeightSlot, percentValue: number) => {
    setCustomWeights((current) => setEmissionWeightSlot(
      current,
      slot,
      percentValue / 100,
      selectedSubnet.rootProportion,
      leasedSubnet,
      lockedSlots,
    ));
  };
  const applySplitPreset = (preset: EmissionWeightPreset) => {
    setLockedSlots([]);
    setCustomWeights(buildEmissionWeightPreset(
      preset,
      referenceWeights,
      selectedSubnet.rootProportion,
      leasedSubnet,
    ));
  };
  const toggleLeasedSubnet = (nextLeased: boolean) => {
    setLeasedSubnet(nextLeased);
    if (nextLeased) {
      setCustomWeights((current) => setEmissionWeightSlot(
        current,
        "owner",
        Math.max(current.owner, 0.18),
        selectedSubnet.rootProportion,
        true,
        lockedSlots,
      ));
    }
  };
  const [apiDockOpen, setApiDockOpen] = useState(false);
  const [apiKey, setApiKey] = useState("");
  const [showApiKey, setShowApiKey] = useState(false);
  const [apiKeyStatus, setApiKeyStatus] = useState<"idle" | "loading" | "cooldown" | "live" | "invalid">("idle");
  const [apiKeyMessage, setApiKeyMessage] = useState("");
  const apiKeyInputRef = useRef<HTMLInputElement>(null);
  const apiCallLogRef = useRef<number[]>([]);
  const convictionInFlightRef = useRef<number | null>(null);
  const [convictionCache, setConvictionCache] = useState<Record<number, ConvictionSnapshot>>({});
  const [convictionStatus, setConvictionStatus] = useState<"idle" | "cooldown" | "loading" | "live" | "error">("idle");
  const [convictionError, setConvictionError] = useState("");
  const [convictionTargetNetuid, setConvictionTargetNetuid] = useState<number | null>(null);
  const [convictionReadyAtMs, setConvictionReadyAtMs] = useState<number | null>(null);
  const [snapshotReadyAtMs, setSnapshotReadyAtMs] = useState<number | null>(null);
  const [nowMs, setNowMs] = useState(0);
  const [convictionViewMode, setConvictionViewMode] = useState<"hotkeys" | "locks">("hotkeys");
  const [convictionFilter, setConvictionFilter] = useState<"all" | "owner" | "challengers">("all");
  const [expandedHotkeys, setExpandedHotkeys] = useState<Record<string, boolean>>({});
  const [copiedAddress, setCopiedAddress] = useState<string | null>(null);
  const gammaInFlightRef = useRef(false);
  const gammaDepositsInFlightRef = useRef<number | null>(null);
  const [gammaSnapshot, setGammaSnapshot] = useState<GammaSubnetsSnapshot | null>(null);
  const [gammaStatus, setGammaStatus] = useState<"idle" | "cooldown" | "loading" | "live" | "error">("idle");
  const [gammaError, setGammaError] = useState("");
  const [gammaReadyAtMs, setGammaReadyAtMs] = useState<number | null>(null);
  const [gammaDepositsCache, setGammaDepositsCache] = useState<Record<number, GammaDepositsSnapshot>>({});
  const [gammaDepositsStatus, setGammaDepositsStatus] = useState<"idle" | "loading" | "live" | "error">("idle");
  const [gammaDepositsError, setGammaDepositsError] = useState("");
  const [gammaTableFilter, setGammaTableFilter] = useState<GammaTableFilter>("all");
  const [gammaTableSort, setGammaTableSort] = useState<GammaTableSort>("minted");

  const burn = burnPercent / 100;
  const derivedTaoShare = calculateTaoShare(
    scenarioSubnets,
    gateBar,
    gateExponent,
    selectedSubnet.netuid,
    0,
    flowGateOptions,
  );
  const priceOnlyGateBar = useMemo(() => effectiveGateRank === 0 ? 0
    : effectiveGateRank === defaultGateRank && liveChainMaturityLambda === 0 && liveChainLiquidityKTao === 0
      ? snapshot?.gateBar ?? FALLBACK_GATE_BAR
      : deriveRankGateBar(modelSubnets, effectiveGateRank, liveChainMaturityLambda, liveChainLiquidityKTao),
  [defaultGateRank, effectiveGateRank, liveChainLiquidityKTao, liveChainMaturityLambda, modelSubnets, snapshot]);
  const priceOnlyTaoShare = calculateTaoShare(
    scenarioSubnets,
    priceOnlyGateBar,
    gateExponent,
    selectedSubnet.netuid,
    0,
    {
      priceGateEnabled: effectiveGateRank !== 0,
      flowGateEnabled: false,
      maturityLambda: liveChainMaturityLambda,
      liquidityKTao: liveChainLiquidityKTao,
    },
  );
  const previewFlowTaoShare = calculateTaoShare(
    scenarioSubnets,
    previewFlowGateBar,
    gateExponent,
    selectedSubnet.netuid,
    0,
    previewFlowGateOptions,
  );
  const taoShare = emissionsCurrentlyOff
    ? 0
    : taoShareScenarioEnabled && taoShareOverride !== null
      ? Math.min(1, Math.max(0, taoShareOverride))
      : derivedTaoShare;
  const hasTaoShareOverride = !emissionsCurrentlyOff
    && taoShareScenarioEnabled
    && taoShareOverride !== null
    && Math.abs(taoShare - derivedTaoShare) > 1e-6;
  const impliedOverrideEma = useMemo(
    () => hasTaoShareOverride
      ? solveEmaForTaoShare(scenarioSubnets, gateBar, gateExponent, selectedSubnet.netuid, taoShare, flowGateOptions)
      : null,
    [flowGateOptions, gateBar, gateExponent, hasTaoShareOverride, scenarioSubnets, selectedSubnet.netuid, taoShare],
  );
  const referenceTaoShare = calculateTaoShare(
    referenceSimulation.subnets,
    gateBar,
    gateExponent,
    referenceSubnet.netuid,
    0,
    flowGateOptions,
  );
  const referenceTaoPerDay = referenceTaoShare * BLOCK_EMISSION_TAO * BLOCKS_PER_DAY;
  const maxShare = Math.min(1, Math.max(derivedTaoShare * 2, taoShare * 1.15, 0.01));
  const sharePercent = taoShare * 100;
  const derivedSharePercent = derivedTaoShare * 100;
  const maxSharePercent = maxShare * 100;
  const alphaRate = alphaEmissionRate(selectedSubnet.totalAlpha);
  const minerShare = resolveMinerShare(selectedSubnet.minerShare, MINER_FRACTION);
  const gammaShare = resolveGammaShare(selectedSubnet.gammaShare, 0);
  const taoPerBlock = taoShare * BLOCK_EMISSION_TAO;
  const minerLiquidation = calculateMinerLiquidation(
    alphaRate,
    minerShare,
    burn,
    selectedSubnet.spotPrice,
  );
  const gammaSell = calculateGammaEmissionSell(
    alphaRate,
    gammaShare,
    selectedSubnet.spotPrice,
  );
  const minerUsd = minerLiquidation.minerTao * taoUsdRate * BLOCKS_PER_DAY;
  const routing = calculateEmissionRouting(
    taoPerBlock,
    selectedSubnet.spotPrice,
    selectedSubnet.rootProportion,
    alphaRate,
  );
  const alphaBeforeCap = routing.alphaTarget;
  const alphaCap = routing.alphaCap;
  const alphaAfterCap = routing.alphaIn;
  const liquidityTaoPerBlock = routing.liquidityTao;
  const chainBuyTaoPerBlock = routing.chainBuyTao;
  const totalAlphaEmissionTaoPerDay = alphaRate * selectedSubnet.spotPrice * BLOCKS_PER_DAY;
  const totalTaoPerDay = taoPerBlock * BLOCKS_PER_DAY;
  const liquidityTaoPerDay = liquidityTaoPerBlock * BLOCKS_PER_DAY;
  const chainBuyTaoPerDay = chainBuyTaoPerBlock * BLOCKS_PER_DAY;
  const chainBuyUsdPerDay = chainBuyTaoPerDay * taoUsdRate;
  const gammaRows = useMemo(() => gammaSnapshot?.subnets ?? [], [gammaSnapshot]);
  const incomingGammaBuys = useMemo(
    () => calculateIncomingGammaBuys(selectedSubnet.netuid, gammaRows, allSubnets, BLOCKS_PER_DAY),
    [allSubnets, gammaRows, selectedSubnet.netuid],
  );
  const incomingGammaBuyTaoPerBlock = incomingGammaBuys.totalTaoPerBlock;
  const incomingGammaBuyTaoPerDay = incomingGammaBuys.totalTaoPerDay;
  const incomingGammaBuyUsdPerDay = incomingGammaBuyTaoPerDay * taoUsdRate;
  const minerLiquidationTaoPerDay = minerLiquidation.minerTao * BLOCKS_PER_DAY;
  const gammaSellTaoPerDay = gammaSell.gammaTao * BLOCKS_PER_DAY;
  const gammaSellUsdPerDay = gammaSellTaoPerDay * taoUsdRate;
  const netGammaFlowTaoPerDay = incomingGammaBuyTaoPerDay - gammaSellTaoPerDay;
  const netBuyTaoPerBlock = chainBuyTaoPerBlock + incomingGammaBuyTaoPerBlock - minerLiquidation.minerTao - gammaSell.gammaTao;
  const netBuyTaoPerDay = netBuyTaoPerBlock * BLOCKS_PER_DAY;
  const netBuyUsdPerDay = netBuyTaoPerDay * taoUsdRate;
  const chainBuyShare = taoPerBlock > 0 ? chainBuyTaoPerBlock / taoPerBlock : 0;
  const lpNetworkPct = BLOCK_EMISSION_TAO > 0 ? (liquidityTaoPerBlock / BLOCK_EMISSION_TAO) * 100 : 0;
  const chainBuyNetworkPct = BLOCK_EMISSION_TAO > 0 ? (chainBuyTaoPerBlock / BLOCK_EMISSION_TAO) * 100 : 0;
  const capped = alphaAfterCap + 1e-9 < alphaBeforeCap;
  const lpMaturity = estimateLpCeilingAndMaturity(
    taoPerBlock,
    selectedSubnet.spotPrice,
    selectedSubnet.rootProportion,
    alphaRate,
    BLOCKS_PER_DAY,
    networkMatureRootProp,
  );
  const slotMaturity = useMemo(
    () => estimateSubnetMaturityPeriod(selectedSubnet, networkRootStakeWeight, {
      matureRootProportion: networkMatureRootProp,
      currentBlock: snapshot?.blockMax ?? FALLBACK_LIVE_BLOCK,
      blocksPerDay: BLOCKS_PER_DAY,
      recycleShare: activeWeights.recycle,
    }),
    [activeWeights.recycle, networkMatureRootProp, networkRootStakeWeight, selectedSubnet, snapshot?.blockMax],
  );
  const effectiveMaturityRecycle = maturityRecycleOverride !== null
    ? maturityRecycleOverride / 100
    : activeWeights.recycle;
  const basePoolAlpha = deriveSubnetPoolAlpha(baseSelectedSubnet);
  const selectedPoolAlpha = effectiveRootPropOverride !== null && hypotheticalTotalAlpha !== null
    ? (baseSelectedSubnet.totalAlpha > 0
      ? hypotheticalTotalAlpha * (basePoolAlpha / baseSelectedSubnet.totalAlpha)
      : hypotheticalTotalAlpha * 0.5)
    : basePoolAlpha;
  const maturityProjection = activeTab === "maturity"
    ? projectRootPropMaturity({
      currentAlpha: selectedSubnet.totalAlpha,
      currentPoolAlpha: selectedPoolAlpha,
      currentPoolTao: selectedSubnet.totalTao,
      currentRootProportion: selectedSubnet.rootProportion,
      rootStakeWeight: networkRootStakeWeight,
      rootStakeMultiplier: 1 + maturityRootStakeDeltaPct / 100,
      taoPerBlock,
      spotPrice: selectedSubnet.spotPrice,
      minerShare,
      minerBurn: burn,
      gammaShare,
      incomingGammaBuyTaoPerBlock,
      recycleShare: effectiveMaturityRecycle,
      poolLiquidityTaxRate: maturityPoolTaxPct / 100,
      regime: maturityRegime,
      targetRootProportion: maturityTargetPct / 100,
      matureReferenceRootProportion: networkMatureRootProp,
      horizonDays: maturityHorizonDays,
      blocksPerDay: BLOCKS_PER_DAY,
    })
    : null;
  const buybackNetworkSubnets = useMemo(() => {
    const baseNet = referenceSimulation.subnets;
    return baseNet.map((subnet) => subnet.netuid === referenceSubnet.netuid
      ? {
        ...subnet,
        minerShare: activeWeights.miner,
        ownerShare: activeWeights.owner,
        validatorShare: activeWeights.validator,
        burnShare: activeWeights.burn,
        recycleShare: activeWeights.recycle,
        gammaShare: activeWeights.gamma,
      }
      : subnet);
  }, [activeWeights, referenceSimulation.subnets, referenceSubnet.netuid]);
  const buybackAnalysis = useMemo(() => {
    if (activeTab !== "buyback") return null;
    return analyzeBuybackBurnCurve({
      subnets: buybackNetworkSubnets,
      selectedNetuid: referenceSubnet.netuid,
      gateBar: previewFlowGateBar,
      gateExponent,
      taoUsdRate,
      horizonDays: buybackHorizonDays,
      priceMode: buybackPriceMode,
      pnlBasis: buybackPnlBasis,
      selectedBuybackTao: buybackAmountTao,
      maxBuybackTao: buybackMaxTao,
      blockEmissionTao: BLOCK_EMISSION_TAO,
      blocksPerDay: BLOCKS_PER_DAY,
      minerBurn: burn,
      incomingGammaBuyTaoPerBlock,
      flowOptions: {
        priceGateEnabled: effectiveGateRank !== 0,
        flowGateEnabled: true,
        flowGateMidpoint: flowMidpoint,
        flowGateTemperature,
        maturityLambda,
        liquidityKTao,
        flowRankMode,
      },
    });
  }, [
    activeTab,
    burn,
    buybackAmountTao,
    buybackHorizonDays,
    buybackMaxTao,
    buybackNetworkSubnets,
    buybackPnlBasis,
    buybackPriceMode,
    effectiveGateRank,
    flowGateTemperature,
    flowMidpoint,
    flowRankMode,
    gateExponent,
    incomingGammaBuyTaoPerBlock,
    liquidityKTao,
    maturityLambda,
    previewFlowGateBar,
    referenceSubnet.netuid,
    taoUsdRate,
  ]);
  const noBuybackComparison = buybackActive
    ? (() => {
      const preSubnet = baseScenarioSubnets.find((subnet) => subnet.netuid === referenceSubnet.netuid)
        ?? priceAdjustedReference;
      const preSpot = preSubnet.spotPrice;
      const prePass = calculateSubnetGatePassThrough(
        baseScenarioSubnets,
        gateBar,
        gateExponent,
        referenceSubnet.netuid,
        0,
        networkFlowGateOptions,
      );
      const preShare = emissionsCurrentlyOff ? 0 : prePass.emissionShare;
      const preTaoPerBlock = preShare * BLOCK_EMISSION_TAO;
      const preRouting = calculateEmissionRouting(
        preTaoPerBlock,
        preSpot,
        selectedSubnet.rootProportion,
        alphaRate,
      );
      const preMinerLiq = calculateMinerLiquidation(alphaRate, minerShare, burn, preSpot);
      const preGammaSell = calculateGammaEmissionSell(alphaRate, gammaShare, preSpot);
      const preTotalTaoPerDay = preTaoPerBlock * BLOCKS_PER_DAY;
      const preNetBuyTaoPerDay = (
        preRouting.chainBuyTao
        + incomingGammaBuyTaoPerBlock
        - preMinerLiq.minerTao
        - preGammaSell.gammaTao
      ) * BLOCKS_PER_DAY;
      return {
        flowRank: prePass.flowRank,
        emissionShare: preShare,
        preSpotPrice: preSpot,
        totalTaoPerDay: preTotalTaoPerDay,
        netBuyTaoPerDay: preNetBuyTaoPerDay,
        minerLiquidationTaoPerDay: preMinerLiq.minerTao * BLOCKS_PER_DAY,
        deltaTotalTaoPerDay: totalTaoPerDay - preTotalTaoPerDay,
        deltaNetBuyTaoPerDay: netBuyTaoPerDay - preNetBuyTaoPerDay,
        deltaNetBuyUsdPerDay: (netBuyTaoPerDay - preNetBuyTaoPerDay) * taoUsdRate,
        deltaMinerLiqTaoPerDay: minerLiquidationTaoPerDay - preMinerLiq.minerTao * BLOCKS_PER_DAY,
      };
    })()
    : null;
  const resetBuybackToZero = useCallback(() => {
    setBuybackAmountTao(0);
    setBuybackScrubIndex(null);
    setBuybackTaoDraft(null);
    setBuybackUsdDraft(null);
    clearTaoShareScenario();
  }, [clearTaoShareScenario]);
  const resetBuybackAssumptions = useCallback(() => {
    setBuybackHorizonDays(180);
    setBuybackPriceMode("amm-and-ema");
    setBuybackPnlBasis("total-tao");
    setBuybackChartMode("curve");
    setBuybackAmountTao(0);
    setBuybackMaxTao(null);
    setBuybackScrubIndex(null);
    setBuybackTaoDraft(null);
    setBuybackUsdDraft(null);
    clearTaoShareScenario();
  }, [clearTaoShareScenario]);
  const setBuybackAmountAndExpand = useCallback((tao: number) => {
    const clean = Math.max(0, Number.isFinite(tao) ? tao : 0);
    setBuybackAmountTao(clean);
    setBuybackTaoDraft(null);
    setBuybackUsdDraft(null);
    clearTaoShareScenario();
    if (buybackMaxTao !== null && clean > buybackMaxTao) {
      setBuybackMaxTao(Math.ceil(clean * 1.25));
    }
  }, [buybackMaxTao, clearTaoShareScenario]);
  const youngestCohortRows = useMemo(
    () => activeTab !== "maturity"
      ? []
      : [...allSubnets]
        .sort((a, b) => b.rootProportion - a.rootProportion)
        .slice(0, 8)
        .map((subnet) => {
          const disabled = isSubnetEmissionsDisabled(subnet);
          const status = getSubnetEmissionStatus(subnet);
          const quick = projectRootPropMaturity({
            currentAlpha: subnet.totalAlpha,
            currentPoolAlpha: deriveSubnetPoolAlpha(subnet),
            currentPoolTao: subnet.totalTao,
            currentRootProportion: subnet.rootProportion,
            rootStakeWeight: networkRootStakeWeight,
            taoPerBlock: disabled
              ? 0
              : calculateTaoShare(
                modelSubnets,
                gateBar,
                gateExponent,
                subnet.netuid,
                subnet.minerBurned,
                networkFlowGateOptions,
              ) * BLOCK_EMISSION_TAO,
            spotPrice: subnet.spotPrice,
            minerShare: resolveMinerShare(subnet.minerShare, MINER_FRACTION),
            minerBurn: subnet.minerBurned,
            gammaShare: resolveGammaShare(subnet.gammaShare, 0),
            recycleShare: subnet.recycleShare ?? 0,
            poolLiquidityTaxRate: maturityPoolTaxPct / 100,
            regime: disabled ? "alpha-out-only" : "active",
            targetRootProportion: networkMatureRootProp,
            matureReferenceRootProportion: networkMatureRootProp,
            horizonDays: 365,
            blocksPerDay: BLOCKS_PER_DAY,
          });
          return { subnet, status, disabled, targetEtaDays: quick.targetEtaDays };
        }),
    [activeTab, allSubnets, gateBar, gateExponent, maturityPoolTaxPct, modelSubnets, networkFlowGateOptions, networkMatureRootProp, networkRootStakeWeight],
  );
  const gatePassInfo = calculateSubnetGatePassThrough(
    scenarioSubnets,
    gateBar,
    gateExponent,
    selectedSubnet.netuid,
    burn,
    flowGateOptions,
  );
  const baselineFlowPassInfo = calculateSubnetGatePassThrough(
    scenarioSubnets,
    gateBar,
    gateExponent,
    selectedSubnet.netuid,
    burn,
    networkFlowGateOptions,
  );
  const taoDeltaPerDay = totalTaoPerDay - referenceTaoPerDay;
  const rawCrossoverRatio = !emissionsCurrentlyOff && taoPerBlock > 0 && selectedSubnet.spotPrice > 0 && alphaRate > 0
    ? taoPerBlock / (selectedSubnet.spotPrice * alphaRate)
    : null;
  const scenarioCrossoverRootProp = rawCrossoverRatio !== null
    ? Math.min(1, Math.max(0, rawCrossoverRatio))
    : null;
  const incomingGammaBuyRatio = selectedSubnet.spotPrice > 0 && alphaRate > 0
    ? incomingGammaBuyTaoPerBlock / (selectedSubnet.spotPrice * alphaRate)
    : 0;
  const scenarioNetPositiveRootProp = rawCrossoverRatio !== null
    ? rawCrossoverRatio + incomingGammaBuyRatio - minerShare * (1 - burn) - gammaShare
    : null;
  const crossoverTargetPct = scenarioCrossoverRootProp !== null && scenarioCrossoverRootProp < 0.999
    ? Math.min(80, Math.max(5, Number((scenarioCrossoverRootProp * 100).toFixed(1))))
    : null;
  const netPositiveTargetPct = scenarioNetPositiveRootProp !== null
    && scenarioNetPositiveRootProp >= 0.05
    && scenarioNetPositiveRootProp <= 0.8
    ? Number((scenarioNetPositiveRootProp * 100).toFixed(1))
    : null;
  const emaModeLabel = emaMode === "converge"
    ? "EMA converged"
    : emaMode === "scale"
      ? "EMA scaled"
      : "spot only";
  const applyTargetRootProp = (pct: number) => {
    setMaturityTargetPct(Math.min(95, Math.max(5, Number(pct.toFixed(1)))));
    setActiveTab("maturity");
  };
  const targetLpCeilingAtMaturity = maturityProjection
    ? alphaEmissionRate(Math.max(selectedSubnet.totalAlpha, maturityProjection.targetAlpha))
      * maturityProjection.targetRootProportion
      * selectedSubnet.spotPrice
      * BLOCKS_PER_DAY
    : 0;
  const scrubbedPoint = maturityProjection && maturityScrubIndex !== null
    ? maturityProjection.series[Math.min(maturityProjection.series.length - 1, Math.max(0, maturityScrubIndex))] ?? null
    : null;
  const captureIso = snapshot?.capturedAt ?? FALLBACK_LIVE_CAPTURE;
  const resetMaturityAssumptions = () => {
    setMaturityTargetPct(Number((networkMatureRootProp * 100).toFixed(1)));
    setMaturityRegime("active");
    setMaturityHorizonDays(1095);
    setMaturityRecycleOverride(null);
    setMaturityPoolTaxPct(DEFAULT_POOL_LIQUIDITY_TAX_RATE * 100);
    setMaturityRootStakeDeltaPct(0);
    setMaturityScrubIndex(null);
  };
  const referenceSplitBreakdown = calculateEmissionSplitBreakdown(
    alphaRate,
    selectedSubnet.spotPrice,
    taoUsdRate,
    referenceWeights,
    burn,
    selectedSubnet.rootProportion,
    BLOCKS_PER_DAY,
  );
  const activeSplitBreakdown = calculateEmissionSplitBreakdown(
    alphaRate,
    selectedSubnet.spotPrice,
    taoUsdRate,
    activeWeights,
    burn,
    selectedSubnet.rootProportion,
    BLOCKS_PER_DAY,
  );
  const referenceNetBuyTaoPerDay = chainBuyTaoPerDay
    + incomingGammaBuyTaoPerDay
    - referenceSplitBreakdown.minerPostBurnTaoPerDay
    - referenceSplitBreakdown.gammaSlotTaoPerDay;
  const netBuyDeltaTaoPerDay = netBuyTaoPerDay - referenceNetBuyTaoPerDay;
  const netBuyDeltaUsdPerDay = netBuyDeltaTaoPerDay * taoUsdRate;
  const minerDeltaTaoPerDay = activeSplitBreakdown.minerPostBurnTaoPerDay - referenceSplitBreakdown.minerPostBurnTaoPerDay;
  const gammaDeltaTaoPerDay = activeSplitBreakdown.gammaSlotTaoPerDay - referenceSplitBreakdown.gammaSlotTaoPerDay;
  const totalProtocolSellDeltaTaoPerDay = activeSplitBreakdown.totalProtocolSellTaoPerDay - referenceSplitBreakdown.totalProtocolSellTaoPerDay;
  const ownerDeltaTaoPerDay = activeSplitBreakdown.ownerTaoPerDay - referenceSplitBreakdown.ownerTaoPerDay;
  const alphaValDeltaTaoPerDay = activeSplitBreakdown.alphaValidatorTaoPerDay - referenceSplitBreakdown.alphaValidatorTaoPerDay;
  const burnRecycleTaoPerDay = activeSplitBreakdown.burnSlotTaoPerDay + activeSplitBreakdown.recycleSlotTaoPerDay;
  const burnRecycleDeltaTaoPerDay = burnRecycleTaoPerDay - (
    referenceSplitBreakdown.burnSlotTaoPerDay + referenceSplitBreakdown.recycleSlotTaoPerDay
  );

  const selectedConvictionSnapshot = convictionCache[selectedSubnet.netuid] ?? null;
  const convictionAnalysis = useMemo(
    () => aggregateSubnetConviction(
      selectedConvictionSnapshot?.locks ?? [],
      referenceSubnet,
      {
        currentBlock: Math.max(
          snapshot?.blockMax ?? FALLBACK_LIVE_BLOCK,
          selectedConvictionSnapshot?.blockNumber ?? 0,
        ),
        blocksPerDay: BLOCKS_PER_DAY,
      },
    ),
    [referenceSubnet, selectedConvictionSnapshot, snapshot?.blockMax],
  );
  const convictionCooldownSeconds = convictionReadyAtMs !== null
    ? Math.max(0, Math.ceil((convictionReadyAtMs - nowMs) / 1_000))
    : 0;
  const snapshotCooldownSeconds = snapshotReadyAtMs !== null
    ? Math.max(0, Math.ceil((snapshotReadyAtMs - nowMs) / 1_000))
    : 0;
  const convictionCooldownProgressPct = convictionReadyAtMs !== null
    ? Math.min(
      100,
      Math.max(0, ((TAOSTATS_RATE_LIMIT_WINDOW_MS - Math.max(0, convictionReadyAtMs - nowMs)) / TAOSTATS_RATE_LIMIT_WINDOW_MS) * 100),
    )
    : 0;
  const gammaCooldownSeconds = gammaReadyAtMs !== null
    ? Math.max(0, Math.ceil((gammaReadyAtMs - nowMs) / 1_000))
    : 0;
  const gammaCooldownProgressPct = gammaReadyAtMs !== null
    ? Math.min(
      100,
      Math.max(0, ((TAOSTATS_RATE_LIMIT_WINDOW_MS - Math.max(0, gammaReadyAtMs - nowMs)) / TAOSTATS_RATE_LIMIT_WINDOW_MS) * 100),
    )
    : 0;
  const gammaRowByNetuid = useMemo(
    () => new Map(gammaRows.map((row) => [row.netuid, row])),
    [gammaRows],
  );
  const subnetByNetuid = useMemo(
    () => new Map(allSubnets.map((subnet) => [subnet.netuid, subnet])),
    [allSubnets],
  );
  const selectedGammaPool: GammaSubnetPoolRow | null = gammaRowByNetuid.get(selectedSubnet.netuid) ?? null;
  const selectedGammaSummary = useMemo(
    () => summarizeGammaPool(selectedGammaPool, gammaRows, selectedSubnet.netuid, selectedSubnet.spotPrice),
    [gammaRows, selectedGammaPool, selectedSubnet.netuid, selectedSubnet.spotPrice],
  );
  const gammaNetworkTotals = useMemo(
    () => computeGammaNetworkTotals(gammaRows),
    [gammaRows],
  );
  const selectedGammaDeposits = gammaDepositsCache[selectedSubnet.netuid] ?? null;
  const gammaLeaderboardEntries = useMemo(() => {
    const netuids = new Set<number>([
      ...allSubnets.map((subnet) => subnet.netuid),
      ...gammaRows.map((row) => row.netuid),
    ]);
    const combined = [...netuids].map((id) => {
      const subnet = subnetByNetuid.get(id) ?? null;
      const pool = gammaRowByNetuid.get(id) ?? null;
      const status = classifyGammaPoolStatus(pool);
      const outgoingGammaShare = resolveGammaShare(subnet?.gammaShare, 0);
      const hasEmissionRouting = outgoingGammaShare > 0.0005 || (pool?.emissionDestinations.length ?? 0) > 0;
      return {
        netuid: id,
        name: subnet?.name ?? `Subnet ${id}`,
        spotPrice: pool && pool.spotPrice > 0 ? pool.spotPrice : (subnet?.spotPrice ?? 0),
        outgoingGammaShare,
        hasEmissionRouting,
        pool,
        status,
      };
    });
    const filtered = combined.filter((entry) => {
      if (gammaTableFilter === "active") return entry.status.status === "active";
      if (gammaTableFilter === "enabled") return entry.pool?.gammaEnabled === true;
      if (gammaTableFilter === "whitelisted") return entry.pool?.gammaEmissionWhitelisted === true;
      if (gammaTableFilter === "routing") return entry.hasEmissionRouting;
      return true;
    });
    return filtered.sort((a, b) => {
      if (gammaTableSort === "netuid") return a.netuid - b.netuid;
      if (gammaTableSort === "spent") {
        return (b.pool?.gammaSpent ?? -1) - (a.pool?.gammaSpent ?? -1)
          || (b.pool?.gammaMinted ?? -1) - (a.pool?.gammaMinted ?? -1)
          || a.netuid - b.netuid;
      }
      if (gammaTableSort === "outstanding") {
        return (b.pool?.gammaOutstanding ?? -1) - (a.pool?.gammaOutstanding ?? -1)
          || (b.pool?.gammaMinted ?? -1) - (a.pool?.gammaMinted ?? -1)
          || a.netuid - b.netuid;
      }
      if (gammaTableSort === "tao-spent") {
        return (b.pool?.taoSpentOnGamma ?? -1) - (a.pool?.taoSpentOnGamma ?? -1)
          || (b.pool?.gammaMinted ?? -1) - (a.pool?.gammaMinted ?? -1)
          || a.netuid - b.netuid;
      }
      // Default: minted descending, then outgoing gamma emission share, then netuid
      return (b.pool?.gammaMinted ?? -1) - (a.pool?.gammaMinted ?? -1)
        || b.outgoingGammaShare - a.outgoingGammaShare
        || a.netuid - b.netuid;
    });
  }, [allSubnets, gammaRowByNetuid, gammaRows, gammaTableFilter, gammaTableSort, subnetByNetuid]);

  const recordApiCalls = useCallback((count: number, atMs = Date.now()) => {
    const cutoff = atMs - TAOSTATS_RATE_LIMIT_WINDOW_MS * 2;
    const pruned = apiCallLogRef.current.filter((ts) => ts >= cutoff);
    for (let i = 0; i < count; i++) pruned.push(atMs);
    apiCallLogRef.current = pruned;
  }, []);

  const fetchConvictionNow = useCallback(async (netuid: number, keyOverride?: string) => {
    const trimmedKey = (keyOverride ?? apiKey).trim();
    if (!trimmedKey || convictionInFlightRef.current === netuid) return;
    convictionInFlightRef.current = netuid;
    setConvictionTargetNetuid(netuid);
    setConvictionReadyAtMs(null);
    setConvictionStatus("loading");
    setConvictionError("");
    const callTime = Date.now();
    recordApiCalls(1, callTime);
    try {
      const response = await fetch("/api/taostats/conviction", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ apiKey: trimmedKey, netuid }),
      });
      const result = (await response.json()) as ConvictionSnapshot & { error?: string };
      if (response.status === 429) {
        const retryAt = Date.now() + TAOSTATS_RATE_LIMIT_WINDOW_MS + 1_000;
        recordApiCalls(TAOSTATS_FREE_TIER_LIMIT, Date.now());
        setNowMs(Date.now());
        setConvictionReadyAtMs(retryAt);
        setConvictionStatus("cooldown");
        setConvictionError(result.error ?? "TaoStats rate limit reached (5 req/min). Waiting 60s for the next API window.");
        return;
      }
      if (response.status === 401) {
        setApiKeyStatus("invalid");
        setApiKeyMessage(result.error ?? "API key rejected by TaoStats.");
        setConvictionStatus("error");
        setConvictionError(result.error ?? "API key rejected by TaoStats.");
        return;
      }
      if (!response.ok || !Array.isArray(result.locks)) {
        throw new Error(result.error ?? "TaoStats returned an invalid conviction payload.");
      }
      setConvictionCache((current) => ({ ...current, [netuid]: result }));
      setConvictionStatus("live");
      setConvictionError("");
    } catch (error) {
      setConvictionStatus("error");
      setConvictionError(
        error instanceof Error && error.message
          ? error.message
          : "Could not load TaoStats conviction locks.",
      );
    } finally {
      if (convictionInFlightRef.current === netuid) {
        convictionInFlightRef.current = null;
      }
    }
  }, [apiKey, recordApiCalls]);

  const scheduleConvictionFetch = useCallback((
    netuid: number,
    options?: { bypassCooldown?: boolean; keyOverride?: string },
  ) => {
    const trimmedKey = (options?.keyOverride ?? apiKey).trim();
    if (!trimmedKey) return;
    if (options?.bypassCooldown) {
      void fetchConvictionNow(netuid, trimmedKey);
      return;
    }
    const now = Date.now();
    const cooldownMs = computeRateLimitCooldownMs(apiCallLogRef.current, now, { neededCalls: 1 });
    if (cooldownMs <= 0) {
      void fetchConvictionNow(netuid, trimmedKey);
      return;
    }
    setNowMs(now);
    setConvictionTargetNetuid(netuid);
    setConvictionReadyAtMs(now + cooldownMs);
    setConvictionStatus("cooldown");
    setConvictionError("");
  }, [apiKey, fetchConvictionNow]);

  const openApiKeyDock = () => {
    setApiDockOpen(true);
    window.setTimeout(() => apiKeyInputRef.current?.focus(), 40);
  };

  const copyAddress = (address: string) => {
    if (typeof navigator !== "undefined" && navigator.clipboard?.writeText) {
      void navigator.clipboard.writeText(address);
      setCopiedAddress(address);
      window.setTimeout(() => {
        setCopiedAddress((current) => (current === address ? null : current));
      }, 1_600);
    }
  };

  const ensureConvictionForSubnet = useCallback((netuid: number) => {
    if (!snapshot || !apiKey.trim() || apiKeyStatus === "invalid") return;
    if (convictionCache[netuid]) return;
    if (convictionStatus === "loading" && convictionTargetNetuid === netuid) return;
    if (convictionStatus === "cooldown" && convictionReadyAtMs !== null) {
      setConvictionTargetNetuid(netuid);
      return;
    }
    scheduleConvictionFetch(netuid);
  }, [
    apiKey,
    apiKeyStatus,
    convictionCache,
    convictionReadyAtMs,
    convictionStatus,
    convictionTargetNetuid,
    scheduleConvictionFetch,
    snapshot,
  ]);

  const fetchGammaSubnetsNow = useCallback(async (keyOverride?: string) => {
    const trimmedKey = (keyOverride ?? apiKey).trim();
    if (!trimmedKey || gammaInFlightRef.current) return;
    gammaInFlightRef.current = true;
    setGammaReadyAtMs(null);
    setGammaStatus("loading");
    setGammaError("");
    const callTime = Date.now();
    recordApiCalls(1, callTime);
    try {
      const response = await fetch("/api/taostats/gamma", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ apiKey: trimmedKey, mode: "subnets" }),
      });
      const result = (await response.json()) as GammaSubnetsSnapshot & { error?: string };
      if (response.status === 429) {
        const retryAt = Date.now() + TAOSTATS_RATE_LIMIT_WINDOW_MS + 1_000;
        recordApiCalls(TAOSTATS_FREE_TIER_LIMIT, Date.now());
        setNowMs(Date.now());
        setGammaReadyAtMs(retryAt);
        setGammaStatus("cooldown");
        setGammaError(result.error ?? "TaoStats rate limit reached (5 req/min). Waiting 60s for the next API window.");
        return;
      }
      if (response.status === 401) {
        setApiKeyStatus("invalid");
        setApiKeyMessage(result.error ?? "API key rejected by TaoStats.");
        setGammaStatus("error");
        setGammaError(result.error ?? "API key rejected by TaoStats.");
        return;
      }
      if (!response.ok || !Array.isArray(result.subnets)) {
        throw new Error(result.error ?? "TaoStats returned an invalid Gamma subnets payload.");
      }
      setGammaSnapshot(result);
      setGammaStatus("live");
      setGammaError("");
    } catch (error) {
      setGammaStatus("error");
      setGammaError(
        error instanceof Error && error.message
          ? error.message
          : "Could not load TaoStats Gamma pool status.",
      );
    } finally {
      gammaInFlightRef.current = false;
    }
  }, [apiKey, recordApiCalls]);

  const scheduleGammaSubnetsFetch = useCallback((
    options?: { bypassCooldown?: boolean; keyOverride?: string },
  ) => {
    const trimmedKey = (options?.keyOverride ?? apiKey).trim();
    if (!trimmedKey) return;
    if (options?.bypassCooldown) {
      void fetchGammaSubnetsNow(trimmedKey);
      return;
    }
    const now = Date.now();
    const cooldownMs = computeRateLimitCooldownMs(apiCallLogRef.current, now, { neededCalls: 1 });
    if (cooldownMs <= 0) {
      void fetchGammaSubnetsNow(trimmedKey);
      return;
    }
    setNowMs(now);
    setGammaReadyAtMs(now + cooldownMs);
    setGammaStatus("cooldown");
    setGammaError("");
  }, [apiKey, fetchGammaSubnetsNow]);

  const ensureGammaLoaded = useCallback(() => {
    if (!snapshot || !apiKey.trim() || apiKeyStatus === "invalid") return;
    if (gammaSnapshot) return;
    if (gammaStatus === "loading") return;
    if (gammaStatus === "cooldown" && gammaReadyAtMs !== null) return;
    scheduleGammaSubnetsFetch();
  }, [apiKey, apiKeyStatus, gammaReadyAtMs, gammaSnapshot, gammaStatus, scheduleGammaSubnetsFetch, snapshot]);

  const fetchGammaDepositsNow = useCallback(async (netuid: number) => {
    const trimmedKey = apiKey.trim();
    if (!trimmedKey || gammaDepositsInFlightRef.current === netuid) return;
    const now = Date.now();
    const cooldownMs = computeRateLimitCooldownMs(apiCallLogRef.current, now, { neededCalls: 1 });
    if (cooldownMs > 0) {
      setGammaDepositsStatus("error");
      setGammaDepositsError(`TaoStats 5 req/min window is full — wait ${Math.ceil(cooldownMs / 1_000)}s and retry.`);
      return;
    }
    gammaDepositsInFlightRef.current = netuid;
    setGammaDepositsStatus("loading");
    setGammaDepositsError("");
    recordApiCalls(1, now);
    try {
      const response = await fetch("/api/taostats/gamma", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ apiKey: trimmedKey, mode: "deposits", netuid }),
      });
      const result = (await response.json()) as GammaDepositsSnapshot & { error?: string };
      if (response.status === 429) {
        recordApiCalls(TAOSTATS_FREE_TIER_LIMIT, Date.now());
        setGammaDepositsStatus("error");
        setGammaDepositsError(result.error ?? "TaoStats rate limit reached (5 req/min). Wait 60s and retry.");
        return;
      }
      if (response.status === 401) {
        setApiKeyStatus("invalid");
        setApiKeyMessage(result.error ?? "API key rejected by TaoStats.");
        setGammaDepositsStatus("error");
        setGammaDepositsError(result.error ?? "API key rejected by TaoStats.");
        return;
      }
      if (!response.ok || !Array.isArray(result.deposits)) {
        throw new Error(result.error ?? "TaoStats returned an invalid Gamma deposits payload.");
      }
      setGammaDepositsCache((current) => ({ ...current, [netuid]: result }));
      setGammaDepositsStatus("live");
      setGammaDepositsError("");
    } catch (error) {
      setGammaDepositsStatus("error");
      setGammaDepositsError(
        error instanceof Error && error.message
          ? error.message
          : "Could not load open Gamma deposits.",
      );
    } finally {
      if (gammaDepositsInFlightRef.current === netuid) {
        gammaDepositsInFlightRef.current = null;
      }
    }
  }, [apiKey, recordApiCalls]);

  const openWorkspaceTab = (tab: WorkspaceTab) => {
    setActiveTab(tab);
    if (tab === "conviction") {
      ensureConvictionForSubnet(selectedNetuid);
    } else if (tab === "gamma") {
      ensureGammaLoaded();
    }
  };

  const resetScenario = () => {
    setBurnPercent(selectedSubnet.minerBurned * 100);
    clearTaoShareScenario();
  };
  const toggleTaoShareScenario = (enabled: boolean) => {
    if (emissionsCurrentlyOff) return;
    setTaoShareScenarioEnabled(enabled);
    setTaoShareOverride(enabled ? derivedTaoShare : null);
  };
  const resetFlowGateParams = () => {
    setFlowGateTempOverride(null);
    setMaturityLambdaPctOverride(null);
    setLiquidityKTaoOverride(null);
    setFlowRankMode("v600-sqrt-pool");
    setFlowRankOverride(null);
    setPendingPctOverride(null);
    clearTaoShareScenario();
  };
  const selectSubnet = (nextNetuid: number) => {
    const nextSubnet = allSubnets.find((subnet) => subnet.netuid === nextNetuid);
    if (!nextSubnet) return;
    resetPriceScenario();
    resetSplitScenario(nextSubnet);
    setSimulateEnabled(false);
    clearTaoShareScenario();
    setFlowRankOverride(null);
    setPendingPctOverride(null);
    setMaturityRecycleOverride(null);
    setMaturityScrubIndex(null);
    setBuybackAmountTao(0);
    setBuybackMaxTao(null);
    setBuybackScrubIndex(null);
    setBuybackTaoDraft(null);
    setBuybackUsdDraft(null);
    setExpandedHotkeys({});
    setSelectedNetuid(nextNetuid);
    setBurnPercent(nextSubnet.minerBurned * 100);
    if (convictionStatus === "cooldown" && convictionReadyAtMs !== null) {
      setConvictionTargetNetuid(nextNetuid);
    } else if (activeTab === "conviction") {
      ensureConvictionForSubnet(nextNetuid);
    }
  };
  const changeSubnetFilter = (nextFilter: "all" | "enabled" | "disabled") => {
    setSubnetFilter(nextFilter);
    if (nextFilter === "disabled" && disabledSubnets.length > 0 && !isSelectedDisabled) {
      selectSubnet(disabledSubnets[0].netuid);
    } else if (nextFilter === "enabled" && enabledSubnets.length > 0 && isSelectedDisabled) {
      const preferred = enabledSubnets.find((subnet) => subnet.netuid === 51) ?? enabledSubnets[0];
      selectSubnet(preferred.netuid);
    }
  };
  const setSharePercent = (value: number) => {
    if (emissionsCurrentlyOff || !taoShareScenarioEnabled) return;
    setTaoShareOverride(Math.min(1, Math.max(0, value / 100)));
  };
  const loadLiveFinneyFlow = useCallback(async () => {
    setFinneyFlowStatus("loading");
    try {
      const response = await fetch("/api/finney/flow", { cache: "no-store" });
      if (!response.ok) throw new Error("finney-flow-unavailable");
      const data = (await response.json()) as FinneyFlowSnapshot;
      if (!data || !data.subnets || typeof data.blockNumber !== "number") {
        throw new Error("finney-flow-invalid");
      }
      setFinneyFlow(data);
      setFinneyFlowStatus("live");
    } catch {
      setFinneyFlowStatus("error");
    }
  }, []);

  useEffect(() => {
    let cancelled = false;
    fetch("/api/finney/flow", { cache: "no-store" })
      .then((response) => {
        if (!response.ok) throw new Error("finney-flow-unavailable");
        return response.json() as Promise<FinneyFlowSnapshot>;
      })
      .then((data) => {
        if (cancelled || !data || !data.subnets || typeof data.blockNumber !== "number") return;
        setFinneyFlow(data);
        setFinneyFlowStatus("live");
      })
      .catch(() => {
        if (!cancelled) setFinneyFlowStatus("error");
      });
    return () => {
      cancelled = true;
    };
  }, []);

  const loadLiveSnapshot = useCallback(async (options?: { bypassCooldown?: boolean }) => {
    const trimmedKey = apiKey.trim();
    if (!trimmedKey) return;
    const now = Date.now();
    if (!options?.bypassCooldown) {
      const snapshotCooldownMs = computeRateLimitCooldownMs(apiCallLogRef.current, now, {
        neededCalls: TAOSTATS_FREE_TIER_LIMIT,
      });
      if (snapshotCooldownMs > 0) {
        setNowMs(now);
        setSnapshotReadyAtMs(now + snapshotCooldownMs);
        setApiKeyStatus("cooldown");
        setApiKeyMessage("Respecting 5 req/min TaoStats free-tier window before reloading snapshot.");
        return;
      }
    }
    setSnapshotReadyAtMs(null);
    setConvictionReadyAtMs(null);
    setGammaReadyAtMs(null);
    setGammaSnapshot(null);
    setGammaDepositsCache({});
    setGammaStatus("idle");
    setGammaDepositsStatus("idle");
    setGammaError("");
    setGammaDepositsError("");
    setApiKeyStatus("loading");
    setApiKeyMessage("");
    const callTime = Date.now();
    recordApiCalls(TAOSTATS_FREE_TIER_LIMIT, callTime);
    // Refresh live Finney on-chain flow accumulators in parallel (public RPC, zero TaoStats quota cost).
    void loadLiveFinneyFlow();
    try {
      const response = await fetch("/api/taostats/snapshot", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ apiKey: trimmedKey }),
      });
      const result = (await response.json()) as LiveSnapshot & { error?: string };
      if (response.status === 429) {
        const retryAt = Date.now() + TAOSTATS_RATE_LIMIT_WINDOW_MS + 1_000;
        recordApiCalls(TAOSTATS_FREE_TIER_LIMIT, Date.now());
        setNowMs(Date.now());
        setSnapshotReadyAtMs(retryAt);
        setApiKeyStatus("cooldown");
        setApiKeyMessage(result.error ?? "TaoStats rate limit reached (5 req/min). Retrying in 60s.");
        return;
      }
      if (!response.ok || !Array.isArray(result.subnets) || !result.subnets.length) {
        throw new Error(result.error ?? "TaoStats returned an invalid snapshot.");
      }
      resetPriceScenario();
      setSimulateEnabled(false);
      clearTaoShareScenario();
      setFlowRankOverride(null);
      setPendingPctOverride(null);
      setMaturityRecycleOverride(null);
      setMaturityScrubIndex(null);
      setBuybackAmountTao(0);
      setBuybackMaxTao(null);
      setBuybackScrubIndex(null);
      setBuybackTaoDraft(null);
      setBuybackUsdDraft(null);
      setConvictionCache({});
      setExpandedHotkeys({});
      setSnapshot(result);
      const nextAll = [...result.subnets, ...(result.inactiveSubnets ?? [])];
      const nextSubnet = nextAll.find((subnet) => subnet.netuid === selectedNetuid)
        ?? result.subnets.find((subnet) => subnet.netuid === 51 && subnet.emissionEnabled)
        ?? result.subnets.find((subnet) => subnet.netuid === 64 && subnet.emissionEnabled)
        ?? result.subnets.find((subnet) => subnet.emissionEnabled)
        ?? result.subnets[0];
      resetSplitScenario(nextSubnet);
      setSelectedNetuid(nextSubnet.netuid);
      setBurnPercent(nextSubnet.minerBurned * 100);
      setApiKeyStatus("live");
      // Minute 1 used 5/5 snapshot calls; schedule Minute 2 conviction + Gamma routes automatically (2/5 calls).
      scheduleConvictionFetch(nextSubnet.netuid, { keyOverride: trimmedKey });
      scheduleGammaSubnetsFetch({ keyOverride: trimmedKey });
    } catch (error) {
      setApiKeyStatus("invalid");
      setApiKeyMessage(
        error instanceof Error && error.message
          ? error.message
          : "Key rejected, data incomplete, or TaoStats unreachable.",
      );
    }
  }, [apiKey, clearTaoShareScenario, loadLiveFinneyFlow, recordApiCalls, resetPriceScenario, resetSplitScenario, scheduleConvictionFetch, scheduleGammaSubnetsFetch, selectedNetuid]);

  // 500ms ticker active only while a TaoStats rate-limit cooldown is counting down.
  useEffect(() => {
    if (convictionReadyAtMs === null && snapshotReadyAtMs === null && gammaReadyAtMs === null) return;
    const timer = window.setInterval(() => {
      setNowMs(Date.now());
    }, 500);
    return () => window.clearInterval(timer);
  }, [convictionReadyAtMs, gammaReadyAtMs, snapshotReadyAtMs]);

  // Auto-fire queued Gamma subnets call once its 60s cooldown expires.
  useEffect(() => {
    if (gammaReadyAtMs === null) return;
    const delayMs = Math.max(0, gammaReadyAtMs - Date.now());
    const timer = window.setTimeout(() => {
      if (!apiKey.trim()) {
        setGammaReadyAtMs(null);
        setGammaStatus("idle");
        return;
      }
      void fetchGammaSubnetsNow();
    }, delayMs);
    return () => window.clearTimeout(timer);
  }, [apiKey, fetchGammaSubnetsNow, gammaReadyAtMs]);

  // Auto-fire Minute-2 conviction call once its 60s cooldown expires.
  useEffect(() => {
    if (convictionReadyAtMs === null) return;
    const target = convictionTargetNetuid ?? selectedNetuid;
    const delayMs = Math.max(0, convictionReadyAtMs - Date.now());
    const timer = window.setTimeout(() => {
      if (!apiKey.trim()) {
        setConvictionReadyAtMs(null);
        setConvictionStatus("idle");
        return;
      }
      void fetchConvictionNow(target);
    }, delayMs);
    return () => window.clearTimeout(timer);
  }, [apiKey, convictionReadyAtMs, convictionTargetNetuid, fetchConvictionNow, selectedNetuid]);

  // Auto-fire queued snapshot refresh once its 60s cooldown expires.
  useEffect(() => {
    if (snapshotReadyAtMs === null) return;
    const delayMs = Math.max(0, snapshotReadyAtMs - Date.now());
    const timer = window.setTimeout(() => {
      if (!apiKey.trim()) {
        setSnapshotReadyAtMs(null);
        setApiKeyStatus("idle");
        return;
      }
      void loadLiveSnapshot({ bypassCooldown: true });
    }, delayMs);
    return () => window.clearTimeout(timer);
  }, [apiKey, loadLiveSnapshot, snapshotReadyAtMs]);

  return (
    <main id="top">
      <nav className="nav-shell">
        <a className="wordmark" href="#top" aria-label="Tensor Lens home">TENSOR<span>LENS</span></a>
        <div className="nav-links">
          <a href="#chain-buys" onClick={() => setActiveTab("surfaces")}>Net pressure</a>
          <a href="#alpha-surface" onClick={() => setActiveTab("surfaces")}>Alpha cap</a>
          <a href="#root-prop-maturity" onClick={() => setActiveTab("maturity")}>Root prop maturity</a>
          <a href="#conviction-locks" onClick={() => openWorkspaceTab("conviction")}>Conviction locks</a>
          <a href="#gamma-pool" onClick={() => openWorkspaceTab("gamma")}>Gamma pool</a>
          <a href="#buyback-burn" onClick={() => openWorkspaceTab("buyback")}>Buyback &amp; burn</a>
          <a href="#method" onClick={() => setActiveTab("surfaces")}>Method</a>
        </div>
        <div className="nav-meta"><span className={`pulse ${snapshot ? "" : "fallback"}`} /> FINNEY · {snapshot ? "LIVE" : "FALLBACK"}</div>
      </nav>

      <header className="hero">
        <div className="eyebrow">BITTENSOR EMISSIONS LAB / 01 · RELEASE 505–604</div>
        <h1>See where emission<br /><em>value diverges.</em></h1>
        <p>Model how EMA-driven TAO shares, miner burn (UID 0), eTAO splits, chain-executed Gamma flows, and Release 509–603&apos;s credited-flow gate reshape a subnet&apos;s TAO allocation, miner value, capped liquidity injection and chain-buy surplus — using one coherent TaoStats snapshot when connected and live Finney on-chain flow accumulators. Defaults automatically to live Finney chain state (Stage 1 maturity discount <code>λ = {liveChainMaturityLambda.toFixed(liveChainMaturityLambda % 1 === 0 ? 0 : 2)}</code>, pool-depth ramp <code>K = {liveChainLiquidityKTao.toLocaleString()} τ</code>, and <code>FlowGateEnabled = {String(liveChainFlowGateEnabled)}</code>{liveChainFlowGateEnabled ? ` with T = ${liveChainFlowGateTemperature}` : ""}), automatically promoting V600 Gated Flow to the primary calculation the block governance activates it on-chain. Calculations focus on miner emission liquidation, chain-executed Gamma emission sells, and chain-executed Gamma buys from other subnets, excluding other factors such as owner emission allocation and validator emission allocation.</p>
      </header>

      <section className="selector-band is-primary-selector" aria-label="Choose a subnet">
        <div>
          <span><strong>CHOOSE A SUBNET</strong></span>
          <p>
            The model includes {modelSubnets.length} eligible pools ({enabledSubnets.length} emissions on
            {disabledSubnets.length > 0
              ? `, ${disabledSubnets.length} emissions off / for sale`
              : " · connect a TaoStats key to also load live emission-disabled & startup subnets for sale"}
            ); {liveChainFlowGateEnabled
              ? `live Finney TAO shares run V600 Gated Flow (Price Gate × Flow Gate, T=${liveChainFlowGateTemperature}, λ=${liveChainMaturityLambda.toFixed(liveChainMaturityLambda % 1 === 0 ? 0 : 2)}, K=${liveChainLiquidityKTao.toLocaleString()} τ); compare against Price-Gate-only below.`
              : `live Finney TAO shares currently run Stage 1 (λ=${liveChainMaturityLambda.toFixed(liveChainMaturityLambda % 1 === 0 ? 0 : 2)}, K=${liveChainLiquidityKTao.toLocaleString()} τ) + θ price gate while Stage 3 FlowGateEnabled = false (switch to Preview V600 Flow Gate below to model post-activation shares; switches to Live automatically once enabled on-chain).`}
          </p>
          <div className="subnet-filter-row" role="group" aria-label="Filter and sort subnets">
            <button
              type="button"
              className={`subnet-filter-btn ${subnetFilter === "all" ? "is-active" : ""}`}
              aria-pressed={subnetFilter === "all"}
              onClick={() => changeSubnetFilter("all")}
            >
              All ({allSubnets.length})
            </button>
            <button
              type="button"
              className={`subnet-filter-btn ${subnetFilter === "enabled" ? "is-active" : ""}`}
              aria-pressed={subnetFilter === "enabled"}
              onClick={() => changeSubnetFilter("enabled")}
            >
              Emissions on ({enabledSubnets.length})
            </button>
            <button
              type="button"
              className={`subnet-filter-btn ${subnetFilter === "disabled" ? "is-active" : ""}`}
              aria-pressed={subnetFilter === "disabled"}
              disabled={disabledSubnets.length === 0}
              onClick={() => changeSubnetFilter("disabled")}
            >
              Emissions off / For sale ({disabledSubnets.length})
            </button>
            <span className="subnet-filter-sep" aria-hidden="true" />
            <button
              type="button"
              className={`subnet-filter-btn ${subnetSort === "netuid" ? "is-active" : ""}`}
              aria-pressed={subnetSort === "netuid"}
              onClick={() => setSubnetSort("netuid")}
            >
              Sort: NetUID
            </button>
            <button
              type="button"
              className={`subnet-filter-btn ${subnetSort === "price-rank" ? "is-active" : ""}`}
              aria-pressed={subnetSort === "price-rank"}
              onClick={() => setSubnetSort("price-rank")}
            >
              Sort: α Price Rank
            </button>
            <button
              type="button"
              className={`subnet-filter-btn ${subnetSort === "emission-rank" ? "is-active" : ""}`}
              aria-pressed={subnetSort === "emission-rank"}
              onClick={() => setSubnetSort("emission-rank")}
            >
              Sort: Emission Rank
            </button>
          </div>
        </div>
        <label>
          <span className="sr-only">Subnet</span>
          <select value={selectedNetuid} onChange={(event) => selectSubnet(Number(event.target.value))}>
            {subnetFilter !== "disabled" && (
              disabledSubnets.length > 0 && subnetFilter === "all"
                ? (
                  <optgroup label={`Emissions enabled (${sortedEnabledSubnets.length})`}>
                    {sortedEnabledSubnets.map((subnet) => {
                      const priceRank = alphaPriceRanks.get(subnet.netuid);
                      const emEntry = emissionRanks.get(subnet.netuid);
                      const gammaTag = formatGammaOptionTag(subnet.gammaShare);
                      return (
                        <option value={subnet.netuid} key={subnet.netuid}>
                          {subnetSort === "emission-rank"
                            ? <>SN{subnet.netuid} · {subnet.name}{emEntry !== undefined ? ` · #${emEntry.rank} em (${(emEntry.share * 100).toFixed(2)}%)` : ""}{priceRank !== undefined ? ` · #${priceRank} α (${subnet.spotPrice.toFixed(4)} τ)` : ""}{gammaTag}</>
                            : <>SN{subnet.netuid} · {subnet.name}{priceRank !== undefined ? ` · #${priceRank} (${subnet.spotPrice.toFixed(4)} τ)` : ""}{emEntry !== undefined ? ` · #${emEntry.rank} em (${(emEntry.share * 100).toFixed(2)}%)` : ""}{gammaTag}</>}
                        </option>
                      );
                    })}
                  </optgroup>
                )
                : sortedEnabledSubnets.map((subnet) => {
                  const priceRank = alphaPriceRanks.get(subnet.netuid);
                  const emEntry = emissionRanks.get(subnet.netuid);
                  const gammaTag = formatGammaOptionTag(subnet.gammaShare);
                  return (
                    <option value={subnet.netuid} key={subnet.netuid}>
                      {subnetSort === "emission-rank"
                        ? <>SN{subnet.netuid} · {subnet.name}{emEntry !== undefined ? ` · #${emEntry.rank} em (${(emEntry.share * 100).toFixed(2)}%)` : ""}{priceRank !== undefined ? ` · #${priceRank} α (${subnet.spotPrice.toFixed(4)} τ)` : ""}{gammaTag}</>
                        : <>SN{subnet.netuid} · {subnet.name}{priceRank !== undefined ? ` · #${priceRank} (${subnet.spotPrice.toFixed(4)} τ)` : ""}{emEntry !== undefined ? ` · #${emEntry.rank} em (${(emEntry.share * 100).toFixed(2)}%)` : ""}{gammaTag}</>}
                    </option>
                  );
                })
            )}
            {subnetFilter !== "enabled" && sortedDisabledSubnets.length > 0 && (
              subnetFilter === "all"
                ? (
                  <optgroup label={`Emissions disabled / For sale (${sortedDisabledSubnets.length})`}>
                    {sortedDisabledSubnets.map((subnet) => (
                      <option value={subnet.netuid} key={subnet.netuid}>
                        {disabledSubnetOptionLabel(subnet, alphaPriceRanks.get(subnet.netuid))}
                      </option>
                    ))}
                  </optgroup>
                )
                : sortedDisabledSubnets.map((subnet) => (
                  <option value={subnet.netuid} key={subnet.netuid}>
                    {disabledSubnetOptionLabel(subnet, alphaPriceRanks.get(subnet.netuid))}
                  </option>
                ))
            )}
          </select>
        </label>
      </section>

      <section className="snapshot-bar" aria-label="Current network snapshot">
        <article><span>TAO / USD</span><b>{`$${taoUsdRate.toFixed(2)}`}</b><small>as at {shortDate(snapshot?.taoPriceCapturedAt ?? FALLBACK_TAO_PRICE_CAPTURE)}</small></article>
        <article><span>BLOCK EMISSION</span><b>{BLOCK_EMISSION_TAO.toFixed(2)} τ</b><small>{BLOCKS_PER_DAY.toLocaleString()} blocks / day</small></article>
        <article>
          <span>ACTIVE MODEL</span>
          <b>SN{selectedSubnet.netuid}</b>
          <small>
            {selectedSubnet.name}
            {modeledAlphaRank !== undefined
              ? priceEnabled && validTargetPrice && referenceAlphaRank !== undefined && modeledAlphaRank !== referenceAlphaRank
                ? ` · #${modeledAlphaRank} by α price (ref #${referenceAlphaRank})`
                : ` · #${modeledAlphaRank} by α price`
              : ""}
            {modeledEmissionRank !== undefined
              ? referenceEmissionRank !== undefined && modeledEmissionRank !== referenceEmissionRank
                ? ` · #${modeledEmissionRank} by emission (ref #${referenceEmissionRank})`
                : ` · #${modeledEmissionRank} by emission`
              : ""}
            {isSelectedDisabled ? ` · ${slotMaturity.statusLabel}` : ""}
          </small>
        </article>
        <article>
          <span>{effectiveRootPropOverride !== null ? "HYPOTHETICAL ROOT PROP" : "ROOT PROPORTION"}</span>
          <b>{(selectedSubnet.rootProportion * 100).toFixed(2)}%</b>
          <small>
            {effectiveRootPropOverride !== null
              ? `Ref ${(referenceSubnet.rootProportion * 100).toFixed(2)}% · ~${(alphaForRootProportion(effectiveRootPropOverride, networkRootStakeWeight) / 1_000_000).toFixed(2)}M α implied`
              : `${(selectedSubnet.totalAlpha / 1_000_000).toFixed(2)}M α issued · ${slotMaturity.isMature ? "mature slot" : "maturing slot"}`}
          </small>
        </article>
      </section>

      <div className={`data-state-strip ${snapshot ? "is-live" : "is-fallback"}`} role="status">
        <span>{snapshot ? "LIVE INPUTS" : "HISTORICAL FALLBACK"}</span>
        <p>{snapshot
          ? `TaoStats feeds reconciled across blocks ${snapshot.blockMin.toLocaleString()}–${snapshot.blockMax.toLocaleString()}${disabledSubnets.length > 0 ? ` · ${disabledSubnets.length} emission-disabled / startup subnets available for inspection.` : "."}`
          : "These bundled values are for offline display only. Enter a TaoStats key below and choose Load live before comparing emissions or inspecting live subnets for sale."}</p>
      </div>

      <div
        className="workspace-tabs"
        role="tablist"
        aria-label="Tensor Lens workspaces"
      >
        <button
          id="tab-surfaces"
          type="button"
          role="tab"
          aria-selected={activeTab === "surfaces"}
          aria-controls="panel-surfaces"
          className={`workspace-tab ${activeTab === "surfaces" ? "is-active" : ""}`}
          onClick={() => openWorkspaceTab("surfaces")}
          onKeyDown={(event) => {
            if (event.key === "ArrowRight") {
              event.preventDefault();
              openWorkspaceTab("maturity");
            } else if (event.key === "ArrowLeft") {
              event.preventDefault();
              openWorkspaceTab("buyback");
            }
          }}
        >
          <span>01</span>
          <strong>Emissions Surfaces</strong>
          <small>3D burn · LP cap · emission split</small>
        </button>
        <button
          id="tab-maturity"
          type="button"
          role="tab"
          aria-selected={activeTab === "maturity"}
          aria-controls="panel-maturity"
          className={`workspace-tab ${activeTab === "maturity" ? "is-active" : ""}`}
          onClick={() => openWorkspaceTab("maturity")}
          onKeyDown={(event) => {
            if (event.key === "ArrowRight") {
              event.preventDefault();
              openWorkspaceTab("conviction");
            } else if (event.key === "ArrowLeft") {
              event.preventDefault();
              openWorkspaceTab("surfaces");
            }
          }}
        >
          <span>02</span>
          <strong>Root Prop Maturity</strong>
          <small>Decay curve · buyback crossover · milestones</small>
        </button>
        <button
          id="tab-conviction"
          type="button"
          role="tab"
          aria-selected={activeTab === "conviction"}
          aria-controls="panel-conviction"
          className={`workspace-tab ${activeTab === "conviction" ? "is-active" : ""}`}
          onClick={() => openWorkspaceTab("conviction")}
          onKeyDown={(event) => {
            if (event.key === "ArrowRight") {
              event.preventDefault();
              openWorkspaceTab("gamma");
            } else if (event.key === "ArrowLeft") {
              event.preventDefault();
              openWorkspaceTab("maturity");
            }
          }}
        >
          <span>03</span>
          <strong className="workspace-tab-title">
            Conviction Locks
            {convictionStatus === "cooldown" && convictionReadyAtMs !== null && (
              <em className="tab-pill is-cooldown">WAIT {convictionCooldownSeconds}s</em>
            )}
            {convictionStatus === "loading" && (
              <em className="tab-pill is-loading">SYNCING</em>
            )}
            {selectedConvictionSnapshot && (convictionAnalysis.overallRisk === "critical" || convictionAnalysis.overallRisk === "elevated") && (
              <em className="tab-pill is-alert">{convictionAnalysis.overallRisk === "critical" ? "USURPER" : "WATCH"}</em>
            )}
          </strong>
          <small>Owner locks · 18% takeover bar · usurper watch</small>
        </button>
        <button
          id="tab-gamma"
          type="button"
          role="tab"
          aria-selected={activeTab === "gamma"}
          aria-controls="panel-gamma"
          className={`workspace-tab ${activeTab === "gamma" ? "is-active" : ""}`}
          onClick={() => openWorkspaceTab("gamma")}
          onKeyDown={(event) => {
            if (event.key === "ArrowRight") {
              event.preventDefault();
              openWorkspaceTab("buyback");
            } else if (event.key === "ArrowLeft") {
              event.preventDefault();
              openWorkspaceTab("conviction");
            }
          }}
        >
          <span>04</span>
          <strong className="workspace-tab-title">
            Gamma Pool
            {gammaStatus === "cooldown" && gammaReadyAtMs !== null && (
              <em className="tab-pill is-cooldown">WAIT {gammaCooldownSeconds}s</em>
            )}
            {gammaStatus === "loading" && (
              <em className="tab-pill is-loading">SYNCING</em>
            )}
            {selectedGammaPool && selectedGammaSummary.poolStatus === "active" && (
              <em className="tab-pill is-gamma">ACTIVE</em>
            )}
          </strong>
          <small>Minted · spent · deposits · emission routing</small>
        </button>
        <button
          id="tab-buyback"
          type="button"
          role="tab"
          aria-selected={activeTab === "buyback"}
          aria-controls="panel-buyback"
          className={`workspace-tab ${activeTab === "buyback" ? "is-active" : ""}`}
          onClick={() => openWorkspaceTab("buyback")}
          onKeyDown={(event) => {
            if (event.key === "ArrowRight") {
              event.preventDefault();
              openWorkspaceTab("surfaces");
            } else if (event.key === "ArrowLeft") {
              event.preventDefault();
              openWorkspaceTab("gamma");
            }
          }}
        >
          <span>05</span>
          <strong className="workspace-tab-title">
            Buyback &amp; Burn ROI
            <em className={`tab-pill ${buybackActive ? "is-buyback-active" : "is-v509"}`}>
              {buybackActive ? `ACTIVE · ${compactTao(buybackAmountTao)}` : "V509"}
            </em>
          </strong>
          <small>Instant burn X τ/USD · net gain/loss curve</small>
        </button>
      </div>

      {isSelectedDisabled && (
        <section className="disabled-slot-panel" aria-label="Emission-disabled subnet maturity and for-sale overview">
          <div className="disabled-slot-head">
            <div>
              <span className="disabled-slot-eyebrow">SUBNET FOR SALE / EMISSIONS DISABLED · MATURITY INSPECTOR</span>
              <h2>SN{selectedSubnet.netuid} · {selectedSubnet.name}</h2>
              <p>
                {slotMaturity.status === "startup"
                  ? "This subnet is in startup mode (not yet started via start_call). It currently receives 0 τ/day TAO allocation and 0 α_in/day pool injection; alpha issuance stays paused until activation."
                  : slotMaturity.status === "inactive"
                    ? "This subnet is currently inactive or closed to registration, so it receives 0 τ/day TAO allocation and is excluded from the active EMA pool."
                    : "Root governance has disabled TAO emissions on this active subnet. Its TAO share is redistributed to enabled subnets (0 τ/day and 0 α_in/day), while participant alpha_out continues to accrue."}
              </p>
            </div>
            <div className="disabled-slot-badges">
              <span className="slot-badge is-disabled">{slotMaturity.statusLabel.toUpperCase()}</span>
              {slotMaturity.isImmune !== null && (
                <span className={`slot-badge ${slotMaturity.isImmune ? "is-immune" : "is-exposed"}`}>
                  {slotMaturity.isImmune
                    ? slotMaturity.immunityDaysRemaining !== null
                      ? `IMMUNE · ${Math.ceil(slotMaturity.immunityDaysRemaining)}D LEFT`
                      : "IMMUNE"
                    : "PAST IMMUNITY"}
                </span>
              )}
              {simulateEnabled && <span className="slot-badge is-simulated">SIMULATED · EMISSIONS ON</span>}
            </div>
          </div>

          <div className="maturity-progress-wrap">
            <div className="maturity-progress-head">
              <span>ALPHA ISSUANCE MATURITY PROGRESS (TOWARD {(slotMaturity.matureRootProportion * 100).toFixed(1)}% MATURE ROOT_PROP)</span>
              <strong>{(slotMaturity.maturityProgress * 100).toFixed(1)}% · {(slotMaturity.currentAlpha / 1_000_000).toFixed(2)}M / {(slotMaturity.matureTargetAlpha / 1_000_000).toFixed(2)}M α</strong>
            </div>
            <div
              className="maturity-progress-bar"
              role="progressbar"
              aria-valuenow={Math.round(slotMaturity.maturityProgress * 100)}
              aria-valuemin={0}
              aria-valuemax={100}
              aria-label="Alpha issuance maturity progress toward mature root proportion"
            >
              <span style={{ width: `${slotMaturity.maturityProgress * 100}%` }} />
            </div>
          </div>

          <div className="disabled-slot-grid">
            <article>
              <span>CURRENT ROOT PROP</span>
              <b>{(slotMaturity.currentRootProportion * 100).toFixed(2)}%</b>
              <small>Root validator baseline {(0.41 * slotMaturity.currentRootProportion * 100).toFixed(2)}%</small>
            </article>
            <article>
              <span>REMAINING α TO MATURE</span>
              <b>{slotMaturity.remainingAlpha <= 0 ? "0 α" : `${(slotMaturity.remainingAlpha / 1_000_000).toFixed(2)}M α`}</b>
              <small>Target {(slotMaturity.matureTargetAlpha / 1_000_000).toFixed(2)}M α at {(slotMaturity.matureRootProportion * 100).toFixed(1)}% root_prop</small>
            </article>
            <article>
              <span>EST. MATURITY (α_OUT ONLY)</span>
              <b>{formatMaturityDuration(slotMaturity.daysToMatureDisabled)}</b>
              <small>{slotMaturity.status === "startup" ? "Once activated · 1 α/block (no α_in)" : "Emissions off · 1 α/block minus recycle"}</small>
            </article>
            <article>
              <span>EST. MATURITY (MAX CAP)</span>
              <b>{formatMaturityDuration(slotMaturity.daysToMatureMaxInjection)}</b>
              <small>Fastest path once emissions turn on (α_out + capped α_in)</small>
            </article>
            {slotMaturity.registrationBlockNumber !== null && (
              <article>
                <span>REGISTRATION AGE</span>
                <b>{slotMaturity.ageDays !== null ? `${Math.round(slotMaturity.ageDays)}d` : `Block ${slotMaturity.registrationBlockNumber.toLocaleString()}`}</b>
                <small>Registered block #{slotMaturity.registrationBlockNumber.toLocaleString()}{slotMaturity.ageBlocks !== null ? ` · ${slotMaturity.ageBlocks.toLocaleString()} blocks` : ""}</small>
              </article>
            )}
            <article>
              <span>POOL RESERVES</span>
              <b>{compactTao(selectedSubnet.totalTao)}</b>
              <small>{selectedSubnet.spotPrice > 0 ? `Spot ${selectedSubnet.spotPrice.toFixed(6)} τ/α` : "No spot price yet — use target price below"}</small>
            </article>
          </div>

          {activeTab === "surfaces" && (
            <div className="maturity-milestones" aria-label="Root proportion maturity milestones">
              {slotMaturity.milestones.map((milestone) => (
                <div className={`maturity-milestone ${milestone.reached ? "is-reached" : ""}`} key={milestone.rootProportion}>
                  <span>{(milestone.rootProportion * 100).toFixed(milestone.rootProportion < 0.14 ? 1 : 0)}% root_prop</span>
                  <b>{milestone.reached ? "Reached" : formatMaturityDuration(milestone.daysDisabled)}</b>
                  <small>
                    {milestone.reached
                      ? `${(milestone.targetAlpha / 1_000_000).toFixed(2)}M α passed`
                      : `Max cap: ${formatMaturityDuration(milestone.daysMaxInjection)}`}
                  </small>
                </div>
              ))}
            </div>
          )}

          <div className="disabled-slot-sim">
            <div className="disabled-slot-sim-row">
              <label className="price-toggle">
                <input
                  type="checkbox"
                  checked={simulateEnabled}
                  onChange={(event) => {
                    setSimulateEnabled(event.target.checked);
                    clearTaoShareScenario();
                  }}
                />
                Preview economics if emissions were enabled on SN{selectedSubnet.netuid}
                <em className="ownership-tag is-chain">Hypothetical scenario</em>
              </label>
              {activeTab === "surfaces" && (
                <button
                  type="button"
                  className="disabled-slot-maturity-cta"
                  onClick={() => setActiveTab("maturity")}
                >
                  Open Root Prop Maturity curve →
                </button>
              )}
            </div>
            <p>
              {simulateEnabled
                ? simulation.usedSpotAsEmaProxy
                  ? "Simulating SN" + selectedSubnet.netuid + " as emission-enabled against the fixed loaded θ gate. Because moving price is 0, spot price is used as a hypothetical EMA proxy (adjust via Model target alpha price below)."
                  : "Simulating SN" + selectedSubnet.netuid + " as emission-enabled against the fixed loaded θ gate. All other subnets and the loaded gate midpoint stay unchanged."
                : "Turn this on to model what SN" + selectedSubnet.netuid + "'s TAO share, LP ceiling, buyback crossover, and net chain-buy pressure would look like once emissions are turned on (keeping the live θ gate fixed)."}
            </p>
          </div>
        </section>
      )}

      {activeTab !== "conviction" && activeTab !== "gamma" && activeTab !== "buyback" && (
      <section className={`price-scenario ${priceEnabled && validTargetPrice ? "is-active" : ""}`} aria-label="Alpha price scenario">
        <div className="price-scenario-head">
          <label className="price-toggle">
            <input
              type="checkbox"
              checked={priceEnabled}
              aria-controls="price-scenario-controls"
              onChange={(event) => togglePriceScenario(event.target.checked)}
            />
            Model target alpha price
            <em className="ownership-tag is-indirect">Owner-influenced</em>
          </label>
          <span className="price-scope-badge">
            {priceEnabled && validTargetPrice
              ? `Active: ${selectedSubnet.spotPrice.toFixed(4)} τ/α${modeledAlphaRank !== undefined ? ` (#${modeledAlphaRank})` : ""} · ${emaModeLabel} · Synced across Surfaces & Root Prop`
              : "Shared across Emissions Surfaces & Root Prop Maturity"}
          </span>
        </div>
        <p>
          Model a target alpha price or target α price rank (e.g. a price a revenue-backed subnet intends to defend via buybacks or organic demand) to see how TAO emissions, θ-gate pass-through, and buyback crossover shift — then pick your target <code>root_prop</code> or compare both surfaces.
        </p>
        {priceEnabled && (
          <div id="price-scenario-controls" className="price-scenario-controls">
            <div className="price-input-row">
              <label className="price-field" htmlFor="target-alpha-price">
                Target alpha price · τ / α
                <input
                  id="target-alpha-price"
                  type="number"
                  min="0.000000001"
                  step="any"
                  value={targetPriceInput}
                  onChange={(event) => {
                    setTargetPriceInput(event.target.value);
                    clearTaoShareScenario();
                    setTargetRankDraft(null);
                  }}
                  aria-invalid={!validTargetPrice}
                  aria-describedby="price-scenario-status price-assumption"
                />
              </label>
              <label className="price-field is-rank-field" htmlFor="target-alpha-rank">
                Target α rank (1–{maxAlphaRank})
                <input
                  id="target-alpha-rank"
                  type="number"
                  min={1}
                  max={maxAlphaRank}
                  step={1}
                  value={targetRankDraft ?? (modeledAlphaRank !== undefined ? String(modeledAlphaRank) : "")}
                  onFocus={() => setTargetRankDraft(modeledAlphaRank !== undefined ? String(modeledAlphaRank) : "")}
                  onChange={(event) => {
                    const raw = event.target.value;
                    setTargetRankDraft(raw);
                    const parsed = Number(raw);
                    if (raw.trim() !== "" && Number.isInteger(parsed) && parsed >= 1 && parsed <= maxAlphaRank) {
                      applyTargetAlphaRank(parsed, true);
                    }
                  }}
                  onBlur={() => {
                    if (targetRankDraft !== null) {
                      const parsed = Number(targetRankDraft);
                      setTargetRankDraft(null);
                      if (targetRankDraft.trim() !== "" && Number.isFinite(parsed) && parsed >= 1) {
                        applyTargetAlphaRank(parsed);
                      }
                    }
                  }}
                  onKeyDown={(event) => {
                    if (event.key === "Enter") {
                      const parsed = Number(targetRankDraft);
                      setTargetRankDraft(null);
                      if (targetRankDraft !== null && targetRankDraft.trim() !== "" && Number.isFinite(parsed) && parsed >= 1) {
                        applyTargetAlphaRank(parsed);
                      }
                      event.currentTarget.blur();
                    } else if (event.key === "Escape") {
                      setTargetRankDraft(null);
                      event.currentTarget.blur();
                    }
                  }}
                  aria-describedby="price-scenario-status price-assumption"
                />
              </label>
              <div className="price-reference" id="price-scenario-status" role="status">
                <span>
                  Ref spot {referenceSubnet.spotPrice.toFixed(6)} τ{referenceAlphaRank !== undefined ? ` (#${referenceAlphaRank})` : ""} · Ref EMA {referenceSubnet.emaPrice.toFixed(6)} τ
                </span>
                <b>
                  {validTargetPrice
                    ? `Target $${(targetPrice * taoUsdRate).toFixed(4)} / α${referenceSubnet.spotPrice > 0 ? ` (${(targetPrice / referenceSubnet.spotPrice).toFixed(2)}× spot)` : ""}${modeledAlphaRank !== undefined ? ` · #${modeledAlphaRank} of ${maxAlphaRank}` : ""}${modeledRankPeer ? ` (vs SN${modeledRankPeer.netuid} ${modeledRankPeer.name})` : ""}`
                    : "Enter a price of at least 0.000000001 τ / α. Reference price is in use."}
                </b>
              </div>
              <button type="button" className="price-reset" onClick={resetPriceScenario}>
                Reset to reference
              </button>
            </div>

            <div className="price-presets-row" role="group" aria-label="Target alpha price presets">
              <span className="price-row-label">QUICK TARGETS</span>
              {referenceSubnet.spotPrice > 0 && (
                <>
                  <button
                    type="button"
                    className={`price-preset-btn ${validTargetPrice && Math.abs(targetPrice - referenceSubnet.spotPrice) < 1e-7 ? "is-active" : ""}`}
                    onClick={() => applyTargetPricePreset(referenceSubnet.spotPrice)}
                  >
                    Ref ({referenceSubnet.spotPrice.toFixed(4)} τ)
                  </button>
                  <button
                    type="button"
                    className={`price-preset-btn ${validTargetPrice && Math.abs(targetPrice - referenceSubnet.spotPrice * 2) / (referenceSubnet.spotPrice * 2) < 0.01 ? "is-active" : ""}`}
                    onClick={() => applyTargetPricePreset(referenceSubnet.spotPrice * 2)}
                  >
                    2× spot
                  </button>
                  <button
                    type="button"
                    className={`price-preset-btn ${validTargetPrice && Math.abs(targetPrice - referenceSubnet.spotPrice * 5) / (referenceSubnet.spotPrice * 5) < 0.01 ? "is-active" : ""}`}
                    onClick={() => applyTargetPricePreset(referenceSubnet.spotPrice * 5)}
                  >
                    5× spot
                  </button>
                </>
              )}
              {[0.01, 0.02, 0.05, 0.1].map((preset) => (
                <button
                  type="button"
                  key={preset}
                  className={`price-preset-btn ${validTargetPrice && Math.abs(targetPrice - preset) < 1e-7 ? "is-active" : ""}`}
                  onClick={() => applyTargetPricePreset(preset)}
                >
                  {preset} τ
                </button>
              ))}
            </div>

            <div className="price-presets-row" role="group" aria-label="Target alpha price rank presets">
              <span className="price-row-label">TARGET α RANK</span>
              {referenceAlphaRank !== undefined && ![1, 5, 10, 25, 48].includes(referenceAlphaRank) && (
                <button
                  type="button"
                  className={`price-preset-btn ${validTargetPrice && modeledAlphaRank === referenceAlphaRank ? "is-active" : ""}`}
                  onClick={() => applyTargetAlphaRank(referenceAlphaRank)}
                >
                  Ref (#{referenceAlphaRank})
                </button>
              )}
              {[1, 5, 10, 25, 48].filter((rank) => rank <= maxAlphaRank).map((rank) => (
                <button
                  type="button"
                  key={rank}
                  className={`price-preset-btn ${validTargetPrice && modeledAlphaRank === rank ? "is-active" : ""}`}
                  onClick={() => applyTargetAlphaRank(rank)}
                >
                  #{rank}{rank === 48 ? " (θ rank)" : ""}
                </button>
              ))}
            </div>

            <div className="price-ema-row">
              <span className="price-row-label">EMA DEMAND RESPONSE</span>
              <div className="price-ema-modes" role="group" aria-label="EMA demand response mode">
                <button
                  type="button"
                  className={`price-ema-btn ${emaMode === "converge" ? "is-active" : ""}`}
                  aria-pressed={emaMode === "converge"}
                  onClick={() => {
                    setEmaMode("converge");
                    clearTaoShareScenario();
                  }}
                >
                  EMA converged (= target, max 1.0 τ)
                </button>
                <button
                  type="button"
                  className={`price-ema-btn ${emaMode === "scale" ? "is-active" : ""}`}
                  aria-pressed={emaMode === "scale"}
                  onClick={() => {
                    setEmaMode("scale");
                    clearTaoShareScenario();
                  }}
                >
                  Scale EMA proportionally
                </button>
                <button
                  type="button"
                  className={`price-ema-btn ${emaMode === "fixed" ? "is-active" : ""}`}
                  aria-pressed={emaMode === "fixed"}
                  onClick={() => {
                    setEmaMode("fixed");
                    clearTaoShareScenario();
                  }}
                >
                  Spot only (EMA fixed)
                </button>
              </div>
              <p id="price-assumption">
                {emaMode === "converge"
                  ? "Steady-state EMA assumption: models EMA catching up to your sustained target price (~4-week ramp, protocol-capped at 1.0 τ). Best for young or revenue-backed subnets whose lagging EMA is currently near zero."
                  : emaMode === "scale"
                    ? "Proportional EMA scaling: multiplies current EMA by target ÷ spot (preserves current EMA/spot lag). Updates the v505 EMA-driven TAO emission share directly."
                    : "Spot-only scenario: EMA demand and TAO allocation stay fixed while LP ceiling, buyback crossover, and miner liquidation update immediately to target spot."}
                {" "}Other subnets, supply, and the loaded rank-{effectiveGateRank} gate midpoint stay fixed.
              </p>
            </div>

            {validTargetPrice && (
              <div className="price-impact-strip" aria-label="Modeled alpha price impact on TAO emissions and target root proportion">
                <article>
                  <span>MODELED TAO ALLOCATION / DAY</span>
                  <b className={!emissionsCurrentlyOff && taoDeltaPerDay > 0.01 ? "is-pos" : ""}>
                    {emissionsCurrentlyOff ? "0.00 τ/d (off)" : `${compactTao(totalTaoPerDay)}/d`}
                  </b>
                  <small>
                    {emissionsCurrentlyOff
                      ? "Enable emissions preview above to model live TAO inflow"
                      : `${sharePercent.toFixed(3)}% share · Δ ${compactSignedTao(taoDeltaPerDay)}/d vs ref`}
                  </small>
                </article>
                <article>
                  <span>{effectiveFlowGateEnabled ? `RANK-${effectiveGateRank} PRICE × FLOW GATES` : `RANK-${effectiveGateRank} PRICE GATE`}</span>
                  <b className={gatePassInfo.combinedGatePassThrough >= 0.75 ? "is-pos" : ""}>
                    {(gatePassInfo.combinedGatePassThrough * 100).toFixed(1)}%
                  </b>
                  <small>
                    {effectiveFlowGateEnabled
                      ? `Price ${(gatePassInfo.priceGatePassThrough * 100).toFixed(1)}% × Flow ${(gatePassInfo.flowGatePassThrough * 100).toFixed(1)}% (${gatePassInfo.flowRank !== null ? `#${gatePassInfo.flowRank}` : "unranked"}, T=${activeFlowGateTemperature})`
                      : `${flowGateMode === "compare-price-gate" ? "Compare · Flow Gate off" : "Live Finney · Flow Gate off"} (dᵢ ${(gatePassInfo.demandShare * 100).toFixed(2)}% vs θ ${(gateBar * 100).toFixed(2)}%)`}
                  </small>
                </article>
                <article>
                  <span>BUYBACK CROSSOVER ROOT_PROP</span>
                  <b>
                    {scenarioCrossoverRootProp === null
                      ? "—"
                      : scenarioCrossoverRootProp >= 0.999
                        ? "Active at any %"
                        : `< ${(scenarioCrossoverRootProp * 100).toFixed(1)}%`}
                  </b>
                  <small>
                    {scenarioCrossoverRootProp === null
                      ? "Needs positive TAO emission"
                      : scenarioNetPositiveRootProp !== null && scenarioNetPositiveRootProp >= 0.05
                        ? `Gross buybacks < ${(scenarioCrossoverRootProp * 100).toFixed(1)}% · Net buy > ${gammaShare > 0 ? "miner + gamma" : "miner"} sell < ${(Math.min(1, scenarioNetPositiveRootProp) * 100).toFixed(1)}%`
                        : `LP cap binds below ${(scenarioCrossoverRootProp * 100).toFixed(1)}% root_prop`}
                  </small>
                </article>
                <article className="price-impact-actions">
                  <span>DECIDE TARGET ROOT_PROP</span>
                  <div className="price-cta-group">
                    {emissionsCurrentlyOff && (
                      <button
                        type="button"
                        className="price-cta-btn is-primary"
                        onClick={() => {
                          setSimulateEnabled(true);
                          clearTaoShareScenario();
                        }}
                      >
                        Enable emissions preview
                      </button>
                    )}
                    {crossoverTargetPct !== null && (
                      <button
                        type="button"
                        className="price-cta-btn is-primary"
                        onClick={() => applyTargetRootProp(crossoverTargetPct)}
                      >
                        Set target to crossover ({crossoverTargetPct.toFixed(1)}%)
                      </button>
                    )}
                    {netPositiveTargetPct !== null && (crossoverTargetPct === null || Math.abs(netPositiveTargetPct - crossoverTargetPct) >= 1) && (
                      <button
                        type="button"
                        className="price-cta-btn"
                        onClick={() => applyTargetRootProp(netPositiveTargetPct)}
                      >
                        Set target to net-buy ({netPositiveTargetPct.toFixed(1)}%)
                      </button>
                    )}
                    {activeTab === "surfaces" && (
                      <button
                        type="button"
                        className="price-cta-btn"
                        onClick={() => setActiveTab("maturity")}
                      >
                        View Root Prop Maturity →
                      </button>
                    )}
                  </div>
                  <small>
                    {activeTab === "maturity"
                      ? "M1 trajectory, buyback crossover, and milestone table below update live with this target price."
                      : "Target price carries over directly into the Root Prop Maturity tab."}
                  </small>
                </article>
              </div>
            )}
          </div>
        )}
      </section>
      )}

      {activeTab !== "conviction" && activeTab !== "gamma" && activeTab !== "buyback" && (
      <section className="split-scenario root-prop-scenario" aria-label="Hypothetical root proportion scenario">
        <div className="split-head">
          <label className="price-toggle">
            <input
              type="checkbox"
              checked={rootPropScenarioEnabled}
              aria-controls="root-prop-scenario-controls"
              onChange={(event) => {
                const enabled = event.target.checked;
                setRootPropScenarioEnabled(enabled);
                if (enabled) {
                  setHypotheticalRootPropPct(Number((referenceSubnet.rootProportion * 100).toFixed(1)));
                }
              }}
            />
            Model hypothetical root proportion
            <em className="ownership-tag is-emergent">Not directly controlled · Time-matured</em>
          </label>
          <span className="split-summary">
            {effectiveRootPropOverride !== null
              ? `Hypothetical ${(effectiveRootPropOverride * 100).toFixed(1)}% · Live ${(referenceSubnet.rootProportion * 100).toFixed(2)}% · ~${(selectedSubnet.totalAlpha / 1_000_000).toFixed(2)}M α implied · Synced across Surfaces & Root Prop`
              : `Live ${(referenceSubnet.rootProportion * 100).toFixed(2)}% · Shared across Emissions Surfaces & Root Prop Maturity`}
          </span>
        </div>
        <p>
          Nobody can set <code>root_proportion</code> directly — not subnet owners, and not even the chain immediately. It is an emergent ratio (<code>x ÷ (x + α_issuance)</code>) that only matures gradually as more alpha enters circulation on this subnet over time (or as network-wide root TAO shifts). Use this hypothetical gauge to preview another maturity stage on both Emissions Surfaces and Root Prop Maturity (for example, dialing 80%–95% to gauge how long it takes to mature back to today&apos;s {(referenceSubnet.rootProportion * 100).toFixed(1)}%).
        </p>

        {rootPropScenarioEnabled && (
          <div id="root-prop-scenario-controls" className="split-controls root-prop-controls">
            <div className="root-prop-gauge-row">
              <label className="root-prop-gauge-label">
                <span>Hypothetical root_prop gauge</span>
                <output>{hypotheticalRootPropPct.toFixed(1)}%</output>
                <input
                  type="range"
                  min={5}
                  max={100}
                  step={0.1}
                  value={hypotheticalRootPropPct}
                  aria-describedby="root-prop-scenario-status"
                  onChange={(event) => setHypotheticalRootPropPct(Number(event.target.value))}
                />
                <div className="root-prop-gauge-track" aria-hidden="true">
                  <span style={{ width: `${Math.min(100, Math.max(5, hypotheticalRootPropPct))}%` }} />
                </div>
                <span className="root-prop-gauge-min">5% (deeply mature)</span>
                <span className="root-prop-gauge-max">100% (brand-new slot)</span>
              </label>
            </div>
            <div className="split-toolbar">
              <div className="split-presets" role="group" aria-label="Hypothetical root proportion presets">
                <button
                  type="button"
                  className="price-reset"
                  onClick={() => setHypotheticalRootPropPct(Number((referenceSubnet.rootProportion * 100).toFixed(1)))}
                >
                  Live ({(referenceSubnet.rootProportion * 100).toFixed(1)}%)
                </button>
                {[95, 80, 50, 25, Number((networkMatureRootProp * 100).toFixed(1))].map((preset) => (
                  <button
                    type="button"
                    key={preset}
                    className="price-reset"
                    onClick={() => setHypotheticalRootPropPct(preset)}
                  >
                    {preset === Number((networkMatureRootProp * 100).toFixed(1)) ? `Mature (${preset}%)` : `${preset}%`}
                  </button>
                ))}
                {effectiveRootPropOverride !== null
                  && referenceSubnet.rootProportion >= 0.05
                  && referenceSubnet.rootProportion <= 0.95
                  && effectiveRootPropOverride > referenceSubnet.rootProportion + 0.005 && (
                    <button
                      type="button"
                      className="price-cta-btn"
                      onClick={() => applyTargetRootProp(referenceSubnet.rootProportion * 100)}
                    >
                      Target present ({(referenceSubnet.rootProportion * 100).toFixed(1)}%) →
                    </button>
                  )}
              </div>
              <button
                type="button"
                className="price-reset"
                onClick={() => {
                  setRootPropScenarioEnabled(false);
                  setHypotheticalRootPropPct(Number((referenceSubnet.rootProportion * 100).toFixed(1)));
                }}
              >
                Reset to live
              </button>
            </div>
            <p className="split-burn-note" id="root-prop-scenario-status" role="status">
              Implied circulating supply ~{(selectedSubnet.totalAlpha / 1_000_000).toFixed(2)}M α · LP ceiling {compactTao(lpMaturity.maxLpTaoPerDay)}/d · Root validator floor {(splitValidation.rootBaselineShare * 100).toFixed(2)}% · Active on Emissions Surfaces &amp; Root Prop Maturity.
            </p>
          </div>
        )}
      </section>
      )}

      {activeTab === "conviction" && (
        <section
          id="panel-conviction"
          role="tabpanel"
          aria-labelledby="tab-conviction"
          className="conviction-tab-panel"
        >
          {(!snapshot || !apiKey.trim()) && (
            <div className="conviction-banner is-offline" role="status">
              <div className="conviction-banner-body">
                <span className="conviction-banner-eyebrow">TAOSTATS API KEY REQUIRED FOR LIVE CONVICTION LOCKS</span>
                <strong>Connect a TaoStats API key to inspect live conviction locks &amp; usurper risk on SN{selectedSubnet.netuid}</strong>
                <p>
                  To fit within TaoStats&apos;s 5 req/min free-tier quota, connecting a key loads the 5-call live subnet snapshot in <strong>Minute 1</strong> and automatically queues the SN{selectedSubnet.netuid} <code>/v1/subnets/conviction</code> call for <strong>Minute 2</strong> after a 60-second cooldown. Takeover age-gate and threshold estimates below are already computed from the loaded snapshot.
                </p>
              </div>
              <button type="button" className="conviction-cta-btn" onClick={openApiKeyDock}>
                Connect TaoStats API key ↗
              </button>
            </div>
          )}

          {snapshot && apiKey.trim() && convictionStatus === "cooldown" && convictionReadyAtMs !== null && (
            <div className="conviction-banner is-cooldown" role="status" aria-live="polite">
              <div className="conviction-banner-body">
                <span className="conviction-banner-eyebrow">TAOSTATS 5 REQ/MIN RATE-LIMIT WINDOW · MINUTE 1 → MINUTE 2</span>
                <strong>
                  Awaiting next TaoStats API window for SN{convictionTargetNetuid ?? selectedSubnet.netuid} conviction locks · {convictionCooldownSeconds}s
                </strong>
                <p>
                  Minute 1 used 5/5 free-tier requests for the live subnet snapshot. The conviction locks call will fire automatically when the 60-second cooldown finishes{convictionError ? ` (${convictionError})` : "."}
                </p>
                <div className="conviction-cooldown-bar" role="progressbar" aria-valuenow={Math.round(convictionCooldownProgressPct)} aria-valuemin={0} aria-valuemax={100} aria-label="Rate-limit cooldown progress">
                  <span style={{ width: `${convictionCooldownProgressPct}%` }} />
                </div>
              </div>
              <button
                type="button"
                className="conviction-cta-btn is-secondary"
                onClick={() => scheduleConvictionFetch(selectedSubnet.netuid, { bypassCooldown: true })}
              >
                Fetch now (paid key)
              </button>
            </div>
          )}

          {snapshot && apiKey.trim() && convictionStatus === "loading" && (
            <div className="conviction-banner is-loading" role="status" aria-live="polite">
              <div className="conviction-banner-body">
                <span className="conviction-banner-eyebrow">MINUTE 2 · LIVE TAOSTATS FETCH</span>
                <strong>Loading top conviction locks for SN{convictionTargetNetuid ?? selectedSubnet.netuid}…</strong>
                <p>Querying <code>/v1/subnets/conviction?netuid={convictionTargetNetuid ?? selectedSubnet.netuid}&amp;limit=200&amp;order_by=conviction&amp;order_dir=desc</code>.</p>
              </div>
            </div>
          )}

          {snapshot && apiKey.trim() && convictionStatus === "error" && convictionError && (
            <div className="conviction-banner is-error" role="alert">
              <div className="conviction-banner-body">
                <span className="conviction-banner-eyebrow">CONVICTION FETCH FAILED</span>
                <strong>{convictionError}</strong>
                <p>Check your TaoStats API key or wait for the 60-second rate-limit window before retrying.</p>
              </div>
              <button
                type="button"
                className="conviction-cta-btn"
                onClick={() => scheduleConvictionFetch(selectedSubnet.netuid)}
              >
                Retry conviction fetch
              </button>
            </div>
          )}

          <div id="conviction-locks" className="conviction-kpi-grid" aria-label="Subnet ownership conviction risk summary">
            <article>
              <span>1-YEAR TAKEOVER AGE GATE</span>
              <b className={convictionAnalysis.ageGatePassed === true ? "is-alert" : convictionAnalysis.ageGatePassed === false ? "is-pos" : ""}>
                {convictionAnalysis.ageGatePassed === true
                  ? "ELIGIBLE NOW"
                  : convictionAnalysis.ageGatePassed === false
                    ? `${Math.ceil(convictionAnalysis.daysUntilAgeGate ?? 0)}d PROTECTED`
                    : "UNKNOWN"}
              </b>
              <small>
                {convictionAnalysis.ageDays !== null && convictionAnalysis.registrationBlockNumber !== null
                  ? `Age ${Math.round(convictionAnalysis.ageDays)}d (reg #${convictionAnalysis.registrationBlockNumber.toLocaleString()}) · gate at ${CONVICTION_MIN_SUBNET_AGE_BLOCKS.toLocaleString()} blks`
                  : `Subnets must be ≥ 1 yr (${CONVICTION_MIN_SUBNET_AGE_BLOCKS.toLocaleString()} blocks) before takeover`}
              </small>
            </article>
            <article>
              <span>18% TAKEOVER THRESHOLD</span>
              <b>{compactAlpha(convictionAnalysis.takeoverThresholdAlpha)}</b>
              <small>
                {selectedSubnet.spotPrice > 0
                  ? `≈ ${compactTao(convictionAnalysis.takeoverThresholdAlpha * selectedSubnet.spotPrice)} (${compactUnsignedUsd(convictionAnalysis.takeoverThresholdAlpha * selectedSubnet.spotPrice * taoUsdRate)}) · `
                  : ""}
                18% of {compactAlpha(convictionAnalysis.eligibleAlpha)} {convictionAnalysis.eligibleAlphaSource === "alpha_staked" ? "staked α" : convictionAnalysis.eligibleAlphaSource === "alpha_out_net" ? "net α_out" : "total α (est.)"}
              </small>
            </article>
            <article>
              <span>OWNER CONVICTION POSITION</span>
              <b className={selectedConvictionSnapshot && convictionAnalysis.ownerTotalConvictionAlpha <= 0 ? "is-warn" : ""}>
                {selectedConvictionSnapshot
                  ? `${(convictionAnalysis.ownerConvictionShare * 100).toFixed(2)}%`
                  : "—"}
              </b>
              <small>
                {selectedConvictionSnapshot
                  ? `${compactAlpha(convictionAnalysis.ownerTotalConvictionAlpha)} conviction · ${compactAlpha(convictionAnalysis.ownerTotalLockedAlpha)} locked (${(convictionAnalysis.ownerLockedShare * 100).toFixed(2)}%)`
                  : convictionAnalysis.ownerColdkey
                    ? `Owner coldkey ${shortAddress(convictionAnalysis.ownerColdkey)} · awaiting conviction feed`
                    : "Connect TaoStats key to see owner coldkey & hotkey lock"}
              </small>
            </article>
            <article>
              <span>TOP CHALLENGER / USURPER RISK</span>
              <b className={
                !selectedConvictionSnapshot
                  ? ""
                  : convictionAnalysis.overallRisk === "critical"
                    ? "is-alert"
                    : convictionAnalysis.overallRisk === "elevated"
                      ? "is-warn"
                      : "is-pos"
              }>
                {selectedConvictionSnapshot
                  ? convictionAnalysis.overallRisk.toUpperCase()
                  : "PENDING"}
              </b>
              <small>
                {selectedConvictionSnapshot
                  ? convictionAnalysis.topChallenger
                    ? `Lead challenger ${(convictionAnalysis.topChallenger.convictionShareOfEligible * 100).toFixed(2)}% conv · ${(convictionAnalysis.topChallenger.lockedShareOfEligible * 100).toFixed(2)}% locked (${shortAddress(convictionAnalysis.topChallenger.hotkey)})`
                    : "No non-owner conviction locks detected in top 200"
                  : "Flags non-owner hotkeys > 18% conviction or maturing > 18% locked"}
              </small>
            </article>
          </div>

          {(convictionAnalysis.ownerColdkey || convictionAnalysis.ownerHotkey) && (
            <div className="conviction-owner-strip" aria-label="Subnet owner identities">
              <div>
                <span>SUBNET OWNER COLDKEY</span>
                <code>{convictionAnalysis.ownerColdkey ?? "Not reported"}</code>
                {convictionAnalysis.ownerColdkey && (
                  <button type="button" className="copy-key-btn" onClick={() => copyAddress(convictionAnalysis.ownerColdkey!)}>
                    {copiedAddress === convictionAnalysis.ownerColdkey ? "Copied" : "Copy"}
                  </button>
                )}
              </div>
              <div>
                <span>SUBNET OWNER HOTKEY</span>
                <code>{convictionAnalysis.ownerHotkey ?? "Not reported"}</code>
                {convictionAnalysis.ownerHotkey && (
                  <button type="button" className="copy-key-btn" onClick={() => copyAddress(convictionAnalysis.ownerHotkey!)}>
                    {copiedAddress === convictionAnalysis.ownerHotkey ? "Copied" : "Copy"}
                  </button>
                )}
              </div>
            </div>
          )}

          <section className="model-shell conviction-shell" aria-label="Top subnet conviction locks leaderboard">
            <div className="model-head">
              <div>
                <span className="section-index">03</span>
                <h2>Top conviction locks · SN{selectedSubnet.netuid} {selectedSubnet.name}</h2>
                <p>
                  {selectedConvictionSnapshot
                    ? `${selectedConvictionSnapshot.locks.length} of ${selectedConvictionSnapshot.totalItems.toLocaleString()} locks loaded · block #${selectedConvictionSnapshot.blockNumber.toLocaleString()} · grouped by target hotkey for takeover check`
                    : "Bittensor conviction takeover watch · single hotkey > 18% eligible α after 1-year age gate"}
                </p>
              </div>
              <div className="conviction-head-actions">
                <div className="maturity-chart-toggle" role="group" aria-label="Conviction view mode">
                  <button
                    type="button"
                    className={convictionViewMode === "hotkeys" ? "is-active" : ""}
                    aria-pressed={convictionViewMode === "hotkeys"}
                    onClick={() => setConvictionViewMode("hotkeys")}
                  >
                    By Hotkey ({convictionAnalysis.hotkeyGroups.length})
                  </button>
                  <button
                    type="button"
                    className={convictionViewMode === "locks" ? "is-active" : ""}
                    aria-pressed={convictionViewMode === "locks"}
                    onClick={() => setConvictionViewMode("locks")}
                  >
                    All Locks ({convictionAnalysis.totalLocks})
                  </button>
                </div>
                {snapshot && apiKey.trim() && (
                  <button
                    type="button"
                    className="conviction-refresh-btn"
                    disabled={convictionStatus === "loading"}
                    onClick={() => scheduleConvictionFetch(selectedSubnet.netuid)}
                  >
                    {convictionStatus === "loading" ? "Loading…" : "Refresh locks"}
                  </button>
                )}
              </div>
            </div>

            <div className="conviction-toolbar">
              <div className="conviction-filter-group" role="group" aria-label="Filter conviction locks">
                {(["all", "owner", "challengers"] as const).map((mode) => (
                  <button
                    key={mode}
                    type="button"
                    className={`conviction-filter-btn ${convictionFilter === mode ? "is-active" : ""}`}
                    aria-pressed={convictionFilter === mode}
                    onClick={() => setConvictionFilter(mode)}
                  >
                    {mode === "all"
                      ? `All (${convictionViewMode === "hotkeys" ? convictionAnalysis.hotkeyGroups.length : convictionAnalysis.totalLocks})`
                      : mode === "owner"
                        ? `Owner (${convictionViewMode === "hotkeys" ? convictionAnalysis.ownerGroups.length : convictionAnalysis.ownerLockCount})`
                        : `Challengers (${convictionViewMode === "hotkeys" ? convictionAnalysis.challengerGroups.length : Math.max(0, convictionAnalysis.totalLocks - convictionAnalysis.ownerLockCount)})`}
                  </button>
                ))}
              </div>
              <div className="conviction-legend" aria-hidden="true">
                <span><i className="conv-bar-solid" /> Rolled conviction %</span>
                <span><i className="conv-bar-locked" /> Locked mass % (maturing ceiling)</span>
                <span><i className="conv-bar-line" /> 18% takeover threshold</span>
              </div>
            </div>

            <div className="conviction-body">
              {!selectedConvictionSnapshot ? (
                <div className="conviction-empty">
                  <strong>
                    {convictionStatus === "cooldown" && convictionReadyAtMs !== null
                      ? `Queued for Minute 2 · auto-loading SN${convictionTargetNetuid ?? selectedSubnet.netuid} in ${convictionCooldownSeconds}s`
                      : convictionStatus === "loading"
                        ? `Fetching SN${selectedSubnet.netuid} conviction locks from TaoStats…`
                        : "No live conviction locks loaded yet"}
                  </strong>
                  <p>
                    {snapshot && apiKey.trim()
                      ? "Once loaded, each target hotkey's rolled conviction and locked alpha mass will be plotted against the 18% ownership takeover threshold, with owner coldkey/hotkey positions highlighted."
                      : "Connect your TaoStats API key in the lower-left dock to load live subnet conviction locks. Minute 1 fetches the 5-call emissions snapshot; Minute 2 automatically fetches conviction locks after the 60-second free-tier cooldown."}
                  </p>
                </div>
              ) : (() => {
                const filteredGroups = convictionAnalysis.hotkeyGroups.filter((group) => {
                  if (convictionFilter === "owner") return group.riskStatus === "owner";
                  if (convictionFilter === "challengers") return group.riskStatus !== "owner";
                  return true;
                });
                const filteredLocks = selectedConvictionSnapshot.locks.filter((lock) => {
                  const isOwner = lock.isOwnerColdkey
                    || lock.isOwnerHotkey
                    || (convictionAnalysis.ownerColdkey !== null && lock.coldkey === convictionAnalysis.ownerColdkey)
                    || (convictionAnalysis.ownerHotkey !== null && lock.hotkey === convictionAnalysis.ownerHotkey);
                  if (convictionFilter === "owner") return isOwner;
                  if (convictionFilter === "challengers") return !isOwner;
                  return true;
                });
                const maxShareAxis = Math.max(
                  0.25,
                  ...convictionAnalysis.hotkeyGroups.map((g) => Math.max(g.convictionShareOfEligible, g.lockedShareOfEligible) * 1.12),
                );
                const thresholdMarkerPct = Math.min(96, (CONVICTION_TAKEOVER_SHARE / maxShareAxis) * 100);

                if (convictionViewMode === "hotkeys") {
                  if (!filteredGroups.length) {
                    return (
                      <div className="conviction-empty">
                        <strong>No {convictionFilter === "all" ? "" : `${convictionFilter} `}conviction locks found on SN{selectedSubnet.netuid}</strong>
                        <p>
                          {convictionFilter === "owner"
                            ? "Warning: neither the owner coldkey nor owner hotkey appears in the top 200 conviction locks for this subnet."
                            : "No active conviction locks matched this filter in TaoStats' current snapshot."}
                        </p>
                      </div>
                    );
                  }
                  return (
                    <div className="conviction-table-wrap">
                      <table className="conviction-table">
                        <thead>
                          <tr>
                            <th>#</th>
                            <th>Target Hotkey</th>
                            <th>Role / Risk</th>
                            <th>Progress vs 18% Takeover Bar</th>
                            <th>Rolled Conviction</th>
                            <th>Locked α (Ceiling)</th>
                            <th>Locked Value</th>
                            <th>Lock Mode</th>
                            <th>Coldkeys</th>
                          </tr>
                        </thead>
                        <tbody>
                          {filteredGroups.map((group, idx) => {
                            const expanded = Boolean(expandedHotkeys[group.hotkey]);
                            const convPctWidth = Math.min(100, (group.convictionShareOfEligible / maxShareAxis) * 100);
                            const lockedPctWidth = Math.min(100, (group.lockedShareOfEligible / maxShareAxis) * 100);
                            return [
                              <tr
                                key={group.hotkey}
                                className={`conviction-row is-${group.riskStatus}`}
                              >
                                <td className="conv-rank">{idx + 1}</td>
                                <td>
                                  <div className="conv-key-cell">
                                    <code title={group.hotkey}>{shortAddress(group.hotkey)}</code>
                                    <button
                                      type="button"
                                      className="copy-key-btn is-dark"
                                      onClick={() => copyAddress(group.hotkey)}
                                    >
                                      {copiedAddress === group.hotkey ? "✓" : "Copy"}
                                    </button>
                                  </div>
                                  {group.isOwnerHotkey && <span className="conv-subtag">Subnet owner hotkey</span>}
                                  {!group.isOwnerHotkey && group.hasOwnerColdkey && <span className="conv-subtag">Backed by owner coldkey</span>}
                                </td>
                                <td>
                                  <span className={`conv-risk-pill is-${group.riskStatus}`}>
                                    {riskStatusLabel(group.riskStatus)}
                                  </span>
                                </td>
                                <td className="conv-bar-cell">
                                  <div
                                    className="conv-meter"
                                    role="img"
                                    aria-label={`Rolled conviction ${(group.convictionShareOfEligible * 100).toFixed(2)} percent, locked mass ${(group.lockedShareOfEligible * 100).toFixed(2)} percent vs 18 percent takeover bar`}
                                  >
                                    <span className="conv-meter-locked" style={{ width: `${lockedPctWidth}%` }} />
                                    <span className={`conv-meter-conv is-${group.riskStatus}`} style={{ width: `${convPctWidth}%` }} />
                                    <i className="conv-meter-threshold" style={{ left: `${thresholdMarkerPct}%` }} title="18% ownership takeover bar" />
                                  </div>
                                  <small className="conv-meter-caption">
                                    {(group.convictionShareOfEligible * 100).toFixed(2)}% conv · {(group.lockedShareOfEligible * 100).toFixed(2)}% locked
                                  </small>
                                </td>
                                <td>
                                  <strong>{compactAlpha(group.totalConvictionAlpha)}</strong>
                                  <em>{(group.convictionMaturityRatio * 100).toFixed(0)}% matured</em>
                                </td>
                                <td>
                                  <strong>{compactAlpha(group.totalLockedAlpha)}</strong>
                                  <em>{(group.lockedShareOfEligible * 100).toFixed(2)}% eligible</em>
                                </td>
                                <td>
                                  <strong>{compactTao(group.totalLockedTao)}</strong>
                                  <em>{compactUnsignedUsd(group.totalLockedTao * taoUsdRate)}</em>
                                </td>
                                <td>
                                  <span className={`conv-mode-pill ${group.allPerpetual ? "is-perpetual" : group.perpetualLockedAlpha > 0 ? "is-mixed" : "is-decaying"}`}>
                                    {group.allPerpetual ? "Perpetual" : group.perpetualLockedAlpha > 0 ? "Mixed" : "Decaying"}
                                  </span>
                                </td>
                                <td>
                                  <button
                                    type="button"
                                    className="conv-expand-btn"
                                    aria-expanded={expanded}
                                    onClick={() => setExpandedHotkeys((current) => ({
                                      ...current,
                                      [group.hotkey]: !current[group.hotkey],
                                    }))}
                                  >
                                    {group.lockCount} {group.lockCount === 1 ? "lock" : "locks"} {expanded ? "▴" : "▾"}
                                  </button>
                                </td>
                              </tr>,
                              expanded ? (
                                <tr key={`${group.hotkey}-detail`} className="conv-detail-row">
                                  <td colSpan={9}>
                                    <div className="conv-subtable-wrap">
                                      <div className="conv-subtable-head">
                                        <span>CONTRIBUTING COLDKEYS LOCKED TO {shortAddress(group.hotkey)}</span>
                                        <small>{group.lockCount} coldkey {group.lockCount === 1 ? "position" : "positions"} · {compactAlpha(group.perpetualLockedAlpha)} perpetual / {compactAlpha(group.decayingLockedAlpha)} decaying</small>
                                      </div>
                                      <table className="conv-subtable">
                                        <thead>
                                          <tr>
                                            <th>Coldkey</th>
                                            <th>Owner Flag</th>
                                            <th>Rolled Conviction</th>
                                            <th>Locked α</th>
                                            <th>Locked τ</th>
                                            <th>Mode</th>
                                          </tr>
                                        </thead>
                                        <tbody>
                                          {group.locks.map((lock) => (
                                            <tr key={`${lock.coldkey}-${lock.hotkey}`}>
                                              <td>
                                                <div className="conv-key-cell">
                                                  <code title={lock.coldkey}>{shortAddress(lock.coldkey)}</code>
                                                  <button
                                                    type="button"
                                                    className="copy-key-btn is-dark"
                                                    onClick={() => copyAddress(lock.coldkey)}
                                                  >
                                                    {copiedAddress === lock.coldkey ? "✓" : "Copy"}
                                                  </button>
                                                </div>
                                              </td>
                                              <td>
                                                {lock.isOwnerColdkey || (convictionAnalysis.ownerColdkey !== null && lock.coldkey === convictionAnalysis.ownerColdkey)
                                                  ? <span className="conv-risk-pill is-owner">Owner Coldkey</span>
                                                  : <span className="conv-subtag">External staker</span>}
                                              </td>
                                              <td>{compactAlpha(lock.convictionAlpha)} ({convictionAnalysis.eligibleAlpha > 0 ? `${((lock.convictionAlpha / convictionAnalysis.eligibleAlpha) * 100).toFixed(2)}%` : "0.00%"})</td>
                                              <td>{compactAlpha(lock.amountLockedAlpha)}</td>
                                              <td>{compactTao(lock.amountTao)}</td>
                                              <td>
                                                <span className={`conv-mode-pill ${lock.perpetual ? "is-perpetual" : "is-decaying"}`}>
                                                  {lock.perpetual ? "Perpetual" : "Decaying"}
                                                </span>
                                              </td>
                                            </tr>
                                          ))}
                                        </tbody>
                                      </table>
                                    </div>
                                  </td>
                                </tr>
                              ) : null,
                            ];
                          })}
                        </tbody>
                      </table>
                    </div>
                  );
                }

                if (!filteredLocks.length) {
                  return (
                    <div className="conviction-empty">
                      <strong>No individual locks matched this filter on SN{selectedSubnet.netuid}</strong>
                      <p>Switch filter to All to see every conviction lock reported by TaoStats.</p>
                    </div>
                  );
                }

                return (
                  <div className="conviction-table-wrap">
                    <table className="conviction-table">
                      <thead>
                        <tr>
                          <th>#</th>
                          <th>Coldkey</th>
                          <th>Target Hotkey</th>
                          <th>Owner Match</th>
                          <th>Rolled Conviction</th>
                          <th>Locked α</th>
                          <th>Locked τ / USD</th>
                          <th>Mode</th>
                        </tr>
                      </thead>
                      <tbody>
                        {filteredLocks.map((lock, idx) => {
                          const isOwnerCk = lock.isOwnerColdkey
                            || (convictionAnalysis.ownerColdkey !== null && lock.coldkey === convictionAnalysis.ownerColdkey);
                          const isOwnerHk = lock.isOwnerHotkey
                            || (convictionAnalysis.ownerHotkey !== null && lock.hotkey === convictionAnalysis.ownerHotkey);
                          const convShare = convictionAnalysis.eligibleAlpha > 0
                            ? (lock.convictionAlpha / convictionAnalysis.eligibleAlpha) * 100
                            : 0;
                          return (
                            <tr key={`${lock.coldkey}-${lock.hotkey}-${idx}`} className={`conviction-row ${isOwnerCk || isOwnerHk ? "is-owner" : ""}`}>
                              <td className="conv-rank">{idx + 1}</td>
                              <td>
                                <div className="conv-key-cell">
                                  <code title={lock.coldkey}>{shortAddress(lock.coldkey)}</code>
                                  <button type="button" className="copy-key-btn is-dark" onClick={() => copyAddress(lock.coldkey)}>
                                    {copiedAddress === lock.coldkey ? "✓" : "Copy"}
                                  </button>
                                </div>
                              </td>
                              <td>
                                <div className="conv-key-cell">
                                  <code title={lock.hotkey}>{shortAddress(lock.hotkey)}</code>
                                  <button type="button" className="copy-key-btn is-dark" onClick={() => copyAddress(lock.hotkey)}>
                                    {copiedAddress === lock.hotkey ? "✓" : "Copy"}
                                  </button>
                                </div>
                              </td>
                              <td>
                                {isOwnerCk && isOwnerHk ? (
                                  <span className="conv-risk-pill is-owner">Owner CK + HK</span>
                                ) : isOwnerCk ? (
                                  <span className="conv-risk-pill is-owner">Owner Coldkey</span>
                                ) : isOwnerHk ? (
                                  <span className="conv-risk-pill is-owner">Owner Hotkey</span>
                                ) : (
                                  <span className="conv-subtag">Challenger / Staker</span>
                                )}
                              </td>
                              <td>
                                <strong>{compactAlpha(lock.convictionAlpha)}</strong>
                                <em>{convShare.toFixed(2)}% eligible</em>
                              </td>
                              <td>
                                <strong>{compactAlpha(lock.amountLockedAlpha)}</strong>
                                <em>{lock.amountLockedAlpha > 0 ? `${Math.min(100, (lock.convictionAlpha / lock.amountLockedAlpha) * 100).toFixed(0)}% matured` : "0%"}</em>
                              </td>
                              <td>
                                <strong>{compactTao(lock.amountTao)}</strong>
                                <em>{compactUnsignedUsd(lock.amountTao * taoUsdRate)}</em>
                              </td>
                              <td>
                                <span className={`conv-mode-pill ${lock.perpetual ? "is-perpetual" : "is-decaying"}`}>
                                  {lock.perpetual ? "Perpetual" : "Decaying"}
                                </span>
                              </td>
                            </tr>
                          );
                        })}
                      </tbody>
                    </table>
                  </div>
                );
              })()}
            </div>
          </section>

          <section className="conviction-rules-card" aria-label="How Bittensor conviction route takeovers work">
            <article>
              <span>01 · 18% SINGLE-HOTKEY BAR</span>
              <strong>Aggregated per target hotkey</strong>
              <p>
                Multiple coldkeys can lock alpha toward the same target hotkey. Under <code>change_subnet_owner_if_needed</code>, if one non-owner hotkey&apos;s rolled conviction exceeds <strong>18% of eligible alpha</strong> (and leads), that hotkey&apos;s coldkey takes over subnet ownership.
              </p>
            </article>
            <article>
              <span>02 · MATURING USURPER SIGNAL</span>
              <strong>Locked mass reveals future challengers early</strong>
              <p>
                Conviction starts at zero when locked and ramps asymptotically toward locked mass along a ~62-day half-life. Any non-owner hotkey whose <strong>locked mass exceeds 18%</strong> is flagged as <em>Maturing &gt; 18%</em> before takeover actually triggers.
              </p>
            </article>
            <article>
              <span>03 · RATE-LIMIT AWARE FETCH</span>
              <strong>5 snapshot calls in Minute 1 · conviction in Minute 2</strong>
              <p>
                Free-tier TaoStats keys allow 5 requests/min. Loading live uses 5/5 slots for the core emissions snapshot, then waits out a 60-second cooldown before automatically pulling <code>/v1/subnets/conviction</code> in Minute 2 (leaving 4 more instant subnet checks that minute).
              </p>
            </article>
          </section>
        </section>
      )}

      {activeTab === "gamma" && (
        <section
          id="panel-gamma"
          role="tabpanel"
          aria-labelledby="tab-gamma"
          className="conviction-tab-panel gamma-tab-panel"
        >
          {(!snapshot || !apiKey.trim()) && (
            <div className="conviction-banner is-offline" role="status">
              <div className="conviction-banner-body">
                <span className="conviction-banner-eyebrow">TAOSTATS API KEY REQUIRED FOR LIVE GAMMA POOL METRICS</span>
                <strong>Connect a TaoStats API key to load live Gamma pool status across every subnet</strong>
                <p>
                  One single <code>/v1/gamma/subnets</code> call loads live minting status, Gamma minted, Gamma spent, open deposits, TAO spent, alpha burned (TAO vs. stake), and destination emission routes for <strong>all subnets at once</strong>. Outgoing Gamma emission splits from the loaded snapshot are already shown below.
                </p>
              </div>
              <button type="button" className="conviction-cta-btn" onClick={openApiKeyDock}>
                Connect TaoStats API key ↗
              </button>
            </div>
          )}

          {snapshot && apiKey.trim() && gammaStatus === "cooldown" && gammaReadyAtMs !== null && (
            <div className="conviction-banner is-cooldown" role="status" aria-live="polite">
              <div className="conviction-banner-body">
                <span className="conviction-banner-eyebrow">TAOSTATS 5 REQ/MIN RATE-LIMIT WINDOW</span>
                <strong>Awaiting next TaoStats API window for all-subnet Gamma pools · {gammaCooldownSeconds}s</strong>
                <p>
                  A single <code>/v1/gamma/subnets</code> call loads every subnet&apos;s Gamma pool at once and will fire automatically when the cooldown finishes{gammaError ? ` (${gammaError})` : "."}
                </p>
                <div className="conviction-cooldown-bar" role="progressbar" aria-valuenow={Math.round(gammaCooldownProgressPct)} aria-valuemin={0} aria-valuemax={100} aria-label="Gamma rate-limit cooldown progress">
                  <span style={{ width: `${gammaCooldownProgressPct}%` }} />
                </div>
              </div>
              <button
                type="button"
                className="conviction-cta-btn is-secondary"
                onClick={() => scheduleGammaSubnetsFetch({ bypassCooldown: true })}
              >
                Fetch now (paid key)
              </button>
            </div>
          )}

          {snapshot && apiKey.trim() && gammaStatus === "loading" && (
            <div className="conviction-banner is-loading" role="status" aria-live="polite">
              <div className="conviction-banner-body">
                <span className="conviction-banner-eyebrow">LIVE TAOSTATS FETCH · 1 CALL FOR ALL SUBNETS</span>
                <strong>Loading Gamma pool status for all subnets…</strong>
                <p>Querying <code>/v1/gamma/subnets?limit=200</code>.</p>
              </div>
            </div>
          )}

          {snapshot && apiKey.trim() && gammaStatus === "error" && gammaError && (
            <div className="conviction-banner is-error" role="alert">
              <div className="conviction-banner-body">
                <span className="conviction-banner-eyebrow">GAMMA POOL FETCH FAILED</span>
                <strong>{gammaError}</strong>
                <p>Check your TaoStats API key or wait for the 60-second rate-limit window before retrying.</p>
              </div>
              <button
                type="button"
                className="conviction-cta-btn"
                onClick={() => scheduleGammaSubnetsFetch()}
              >
                Retry Gamma fetch
              </button>
            </div>
          )}

          <div id="gamma-pool" className="conviction-kpi-grid" aria-label={`Gamma pool summary for subnet ${selectedSubnet.netuid}`}>
            <article>
              <span>SN{selectedSubnet.netuid} GAMMA POOL STATUS</span>
              <b className={
                selectedGammaSummary.poolStatus === "active"
                  ? "is-pos"
                  : selectedGammaSummary.poolStatus === "disabled"
                    ? "is-alert"
                    : selectedGammaSummary.poolStatus === "enabled-idle"
                      ? "is-warn"
                      : ""
              }>
                {selectedGammaSummary.poolStatusLabel.toUpperCase()}
              </b>
              <small>
                {selectedGammaPool
                  ? `${selectedGammaPool.gammaEmissionWhitelisted ? "Whitelisted emission target" : "Not emission-whitelisted"} · ${selectedGammaPool.gammaPrice !== null ? `Gamma oracle ${selectedGammaPool.gammaPrice.toFixed(5)} τ` : "No oracle price"}${selectedGammaSummary.priceSpreadPct !== null ? ` (${selectedGammaSummary.priceSpreadPct >= 0 ? "+" : ""}${(selectedGammaSummary.priceSpreadPct * 100).toFixed(1)}% vs spot)` : ""}`
                  : "Connect a TaoStats key to query /v1/gamma/subnets"}
              </small>
            </article>
            <article>
              <span>TOTAL GAMMA MINTED</span>
              <b>{selectedGammaPool ? compactGamma(selectedGammaPool.gammaMinted) : "—"}</b>
              <small>
                {selectedGammaPool
                  ? `${selectedGammaPool.mintCount.toLocaleString()} mints · ${compactTao(selectedGammaPool.taoSpentOnGamma)} TAO spent · ${compactAlpha(selectedGammaPool.alphaBurnedTotal)} burned (${(selectedGammaSummary.taoSourceBurnShare * 100).toFixed(0)}% TAO · ${(selectedGammaSummary.stakeSourceBurnShare * 100).toFixed(0)}% stake${selectedGammaSummary.emissionSourceBurnShare > 0.005 ? ` · ${(selectedGammaSummary.emissionSourceBurnShare * 100).toFixed(0)}% emission` : ""})`
                  : "All-time USD-valued Gamma minted via alpha burns"}
              </small>
            </article>
            <article>
              <span>SPENT VS OUTSTANDING</span>
              <b className={selectedGammaPool && selectedGammaPool.gammaSpent > 0 ? "is-pos" : ""}>
                {selectedGammaPool ? `${compactGamma(selectedGammaPool.gammaSpent)} spent` : "—"}
              </b>
              <small>
                {selectedGammaPool
                  ? `${(selectedGammaSummary.utilizationRate * 100).toFixed(1)}% utilized (${selectedGammaPool.spendCount.toLocaleString()} spends) · ${compactGamma(selectedGammaPool.gammaOutstanding)} in ${selectedGammaPool.depositCount.toLocaleString()} open deposits${selectedGammaPool.gammaLooseBalance > 0.01 ? ` · ${compactGamma(selectedGammaPool.gammaLooseBalance)} loose` : ""}`
                  : "Tracks service consumption vs. unspent deposit balances"}
              </small>
            </article>
            <article>
              <span>GAMMA EMISSION ROUTING</span>
              <b className={gammaShare > 0 ? "is-gamma" : ""}>
                {(gammaShare * 100).toFixed(1)}% outgoing
              </b>
              <small>
                {selectedGammaSummary.outgoingDestinations.length > 0
                  ? `Routes to ${selectedGammaSummary.outgoingDestinations.map((d) => `SN${d.targetNetuid} (${(d.share * 100).toFixed(1)}%)`).join(", ")}`
                  : gammaShare > 0
                    ? `${compactTao(gammaSellTaoPerDay)}/d auto-sold on AMM (${compactUnsignedUsd(gammaSellUsdPerDay)}/d)`
                    : "0% outgoing Gamma emission configured"}
                {selectedGammaSummary.incomingSources.length > 0
                  ? ` · Incoming from ${selectedGammaSummary.incomingSources.map((s) => `SN${s.sourceNetuid} (${(s.share * 100).toFixed(1)}%)`).join(", ")}`
                  : ""}
              </small>
            </article>
          </div>

          <section className="model-shell conviction-shell gamma-shell" aria-label="Network-wide Gamma pool status across subnets">
            <div className="model-head">
              <div>
                <span className="section-index">04</span>
                <h2>Subnet Gamma pool status</h2>
                <p>
                  {gammaSnapshot
                    ? `${gammaNetworkTotals.activeCount} active pools · ${gammaNetworkTotals.enabledCount}/${gammaNetworkTotals.subnetCount} enabled · ${gammaNetworkTotals.whitelistedCount} whitelisted · ${compactGamma(gammaNetworkTotals.totalMintedGamma)} minted · ${compactGamma(gammaNetworkTotals.totalSpentGamma)} spent (${(gammaNetworkTotals.utilizationRate * 100).toFixed(1)}%) · ${compactTao(gammaNetworkTotals.totalTaoSpent)} TAO spent`
                    : `Showing ${allSubnets.length} loaded subnets (outgoing Gamma emission weights from snapshot · connect TaoStats key for live /v1/gamma/subnets pool balances)`}
                </p>
              </div>
              <div className="conviction-head-actions">
                {snapshot && apiKey.trim() && (
                  <>
                    <button
                      type="button"
                      className="conviction-refresh-btn"
                      disabled={gammaStatus === "loading"}
                      onClick={() => scheduleGammaSubnetsFetch()}
                    >
                      {gammaStatus === "loading" ? "Loading…" : gammaSnapshot ? "Refresh all pools ↻" : "Load live Gamma pools ↻"}
                    </button>
                    <button
                      type="button"
                      className="conviction-refresh-btn is-gamma-btn"
                      disabled={gammaDepositsStatus === "loading"}
                      onClick={() => void fetchGammaDepositsNow(selectedSubnet.netuid)}
                    >
                      {gammaDepositsStatus === "loading"
                        ? `Loading SN${selectedSubnet.netuid}…`
                        : selectedGammaDeposits
                          ? `Refresh SN${selectedSubnet.netuid} deposits (${selectedGammaDeposits.totalItems})`
                          : `Inspect SN${selectedSubnet.netuid} open deposits`}
                    </button>
                  </>
                )}
              </div>
            </div>

            <div className="conviction-toolbar">
              <div className="conviction-filter-group" role="group" aria-label="Filter Gamma pools">
                {([
                  { id: "all", label: `All (${allSubnets.length})` },
                  { id: "active", label: `Active (${gammaNetworkTotals.activeCount})` },
                  { id: "enabled", label: `Enabled (${gammaNetworkTotals.enabledCount})` },
                  { id: "whitelisted", label: `Whitelisted (${gammaNetworkTotals.whitelistedCount})` },
                  { id: "routing", label: "Emission-routing" },
                ] as const).map((item) => (
                  <button
                    key={item.id}
                    type="button"
                    className={`conviction-filter-btn ${gammaTableFilter === item.id ? "is-active" : ""}`}
                    aria-pressed={gammaTableFilter === item.id}
                    onClick={() => setGammaTableFilter(item.id)}
                  >
                    {item.label}
                  </button>
                ))}
              </div>
              <div className="conviction-filter-group" role="group" aria-label="Sort Gamma pools">
                {([
                  { id: "minted", label: "Sort: Minted" },
                  { id: "spent", label: "Sort: Spent" },
                  { id: "outstanding", label: "Sort: Outstanding" },
                  { id: "tao-spent", label: "Sort: TAO Spent" },
                  { id: "netuid", label: "Sort: NetUID" },
                ] as const).map((item) => (
                  <button
                    key={item.id}
                    type="button"
                    className={`conviction-filter-btn ${gammaTableSort === item.id ? "is-active" : ""}`}
                    aria-pressed={gammaTableSort === item.id}
                    onClick={() => setGammaTableSort(item.id)}
                  >
                    {item.label}
                  </button>
                ))}
              </div>
            </div>

            {gammaDepositsError && (
              <div className="gamma-inline-alert" role="alert">
                SN{selectedSubnet.netuid} deposits: {gammaDepositsError}
              </div>
            )}

            {selectedGammaDeposits && (
              <div className="gamma-deposits-drawer" aria-label={`Open Gamma deposits on SN${selectedSubnet.netuid}`}>
                <div className="gamma-deposits-head">
                  <strong>
                    SN{selectedSubnet.netuid} · {selectedSubnet.name} OPEN GAMMA DEPOSITS ({selectedGammaDeposits.deposits.length} of {selectedGammaDeposits.totalItems})
                  </strong>
                  <small>
                    {selectedGammaDeposits.blockNumber > 0 ? `Block #${selectedGammaDeposits.blockNumber.toLocaleString()} · ` : ""}
                    Ordered by largest current Gamma balance
                  </small>
                </div>
                {selectedGammaDeposits.deposits.length === 0 ? (
                  <p className="gamma-deposits-empty">No open Gamma deposits found on SN{selectedSubnet.netuid}.</p>
                ) : (
                  <div className="conviction-table-wrap">
                    <table className="conv-subtable">
                      <thead>
                        <tr>
                          <th>#</th>
                          <th>Coldkey</th>
                          <th>Deposit Hotkey</th>
                          <th>Balance</th>
                          <th>Spendable Now</th>
                          <th>Daily Cap</th>
                          <th>Latest Event</th>
                        </tr>
                      </thead>
                      <tbody>
                        {selectedGammaDeposits.deposits.slice(0, 25).map((dep, idx) => (
                          <tr key={`${dep.coldkey}-${dep.hotkey}-${idx}`}>
                            <td>{idx + 1}</td>
                            <td>
                              <div className="conv-key-cell">
                                <code title={dep.coldkey}>{shortAddress(dep.coldkey)}</code>
                                <button type="button" className="copy-key-btn is-dark" onClick={() => copyAddress(dep.coldkey)}>
                                  {copiedAddress === dep.coldkey ? "✓" : "Copy"}
                                </button>
                              </div>
                            </td>
                            <td>
                              <div className="conv-key-cell">
                                <code title={dep.hotkey}>{shortAddress(dep.hotkey)}</code>
                                <button type="button" className="copy-key-btn is-dark" onClick={() => copyAddress(dep.hotkey)}>
                                  {copiedAddress === dep.hotkey ? "✓" : "Copy"}
                                </button>
                              </div>
                            </td>
                            <td><strong>{compactGamma(dep.balanceGamma)}</strong></td>
                            <td>{compactGamma(dep.spendableNowGamma)}</td>
                            <td>{dep.dailySpendCapGamma !== null ? `${compactGamma(dep.dailySpendCapGamma)}/d` : "No cap"}</td>
                            <td>{dep.latestEvents.length > 0 ? dep.latestEvents.join(", ") : "—"}</td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                )}
              </div>
            )}

            <div className="conviction-body">
              {gammaLeaderboardEntries.length === 0 ? (
                <div className="conviction-empty">
                  <strong>No subnets match this Gamma filter</strong>
                  <p>
                    {gammaSnapshot
                      ? "Switch back to All subnets to inspect every pool."
                      : "Connect a TaoStats API key and load live Gamma pools to filter by active mints, enabled status, or whitelist."}
                  </p>
                </div>
              ) : (
                <div className="conviction-table-wrap">
                  <table className="conviction-table">
                    <thead>
                      <tr>
                        <th>#</th>
                        <th>Subnet</th>
                        <th>Pool Status</th>
                        <th>Gamma vs Spot</th>
                        <th>Minted</th>
                        <th>Spent / Util</th>
                        <th>Outstanding</th>
                        <th>TAO Spent / <span className="sym-lower">α</span> Burned</th>
                        <th>Emission <span className="sym-lower">γ</span></th>
                      </tr>
                    </thead>
                    <tbody>
                      {gammaLeaderboardEntries.map((entry, idx) => {
                        const isSelected = entry.netuid === selectedSubnet.netuid;
                        const pool = entry.pool;
                        const utilPct = pool && pool.gammaMinted > 0
                          ? Math.min(100, (pool.gammaSpent / pool.gammaMinted) * 100)
                          : 0;
                        return (
                          <tr
                            key={entry.netuid}
                            className={`conviction-row gamma-pool-row ${isSelected ? "is-selected-gamma" : ""}`}
                            onClick={() => selectSubnet(entry.netuid)}
                          >
                            <td className="conv-rank">#{idx + 1}</td>
                            <td>
                              <strong>SN{entry.netuid} · {entry.name}</strong>
                              <em>{isSelected ? "Selected subnet" : "Click to inspect"}</em>
                            </td>
                            <td>
                              <span className={`gamma-status-pill is-${entry.status.status}`}>
                                {entry.status.label}
                              </span>
                              {pool?.gammaEmissionWhitelisted && (
                                <span className="conv-subtag">Whitelisted target</span>
                              )}
                            </td>
                            <td>
                              <strong>{pool?.gammaPrice !== null && pool?.gammaPrice !== undefined ? `${pool.gammaPrice.toFixed(5)} τ` : "—"}</strong>
                              <em>Spot {entry.spotPrice.toFixed(5)} τ</em>
                            </td>
                            <td>
                              <strong>{pool ? compactGamma(pool.gammaMinted) : "—"}</strong>
                              <em>{pool ? `${pool.mintCount.toLocaleString()} mints` : "Live feed needed"}</em>
                            </td>
                            <td>
                              <strong>{pool ? compactGamma(pool.gammaSpent) : "—"}</strong>
                              <em>{pool ? `${utilPct.toFixed(1)}% · ${pool.spendCount.toLocaleString()} spends` : "—"}</em>
                            </td>
                            <td>
                              <strong>{pool ? compactGamma(pool.gammaOutstanding) : "—"}</strong>
                              <em>{pool ? `${pool.depositCount.toLocaleString()} deposits${pool.gammaLooseBalance > 0.01 ? ` + ${compactGamma(pool.gammaLooseBalance)} loose` : ""}` : "—"}</em>
                            </td>
                            <td>
                              <strong>{pool ? compactTao(pool.taoSpentOnGamma) : "—"}</strong>
                              <em>{pool ? `${compactAlpha(pool.alphaBurnedTotal)} burned` : "—"}</em>
                            </td>
                            <td>
                              <strong>{entry.outgoingGammaShare > 0.0005 ? `${(entry.outgoingGammaShare * 100).toFixed(1)}%` : "0%"}</strong>
                              <em>
                                {pool && pool.emissionDestinations.length > 0
                                  ? pool.emissionDestinations.map((d) => `→SN${d.targetNetuid} ${(d.share * 100).toFixed(0)}%`).join(", ")
                                  : entry.outgoingGammaShare > 0.0005 ? "Auto-sold at epoch" : "None"}
                              </em>
                            </td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </div>
              )}
            </div>
          </section>

          <section className="conviction-rules-card" aria-label="How Bittensor Gamma pools and minting work">
            <article>
              <span>01 · MINT WITH FRESH TAO</span>
              <strong>100% immediate V509/V600 flow credit</strong>
              <p>
                <code>btcli tx mint-gamma --netuid {selectedSubnet.netuid} --hotkey &lt;hk&gt; --amount-tao &lt;tao&gt;</code> buys and burns SN{selectedSubnet.netuid} alpha at <code>min(gamma_price, spot)</code>, crediting $1 = 1 Gamma and earning immediate flow credit.
              </p>
            </article>
            <article>
              <span>02 · BURN EXISTING STAKE</span>
              <strong>Releases pending flow credit without double-counting</strong>
              <p>
                <code>btcli tx mint-gamma-with-stake --netuid {selectedSubnet.netuid} --hotkey &lt;hk&gt; --origin-hotkey &lt;val&gt; --amount-alpha &lt;amt&gt;</code> burns staked alpha permanently into non-refundable service credits.
              </p>
            </article>
            <article>
              <span>03 · SPEND &amp; UTILIZATION</span>
              <strong>Real revenue vs. idle deposit balances</strong>
              <p>
                Deposits are spent fee-free by the deposit hotkey via <code>btcli tx spend-gamma</code>, destroying spent Gamma. High <strong>Spent / Minted</strong> utilization distinguishes real service demand from parked balances.
              </p>
            </article>
          </section>
        </section>
      )}

      {activeTab === "buyback" && buybackAnalysis && (() => {
        const activeCurvePoint = buybackChartMode === "curve" && buybackScrubIndex !== null
          ? buybackAnalysis.points[Math.min(buybackAnalysis.points.length - 1, Math.max(0, buybackScrubIndex))] ?? buybackAnalysis.selectedPoint
          : buybackAnalysis.selectedPoint;
        const activeTimelinePoint = buybackChartMode === "timeline" && buybackScrubIndex !== null
          ? buybackAnalysis.selectedTimeline[Math.min(buybackAnalysis.selectedTimeline.length - 1, Math.max(0, buybackScrubIndex))] ?? buybackAnalysis.selectedTimeline.at(-1) ?? null
          : buybackAnalysis.selectedTimeline.at(-1) ?? null;
        const selectedPt = buybackAnalysis.selectedPoint;
        const optimalPt = buybackAnalysis.optimalPoint;
        const hasProfitableWindow = optimalPt.buybackTao > 0 && optimalPt.netGainTao > 1e-6;
        const sliderMax = Math.max(buybackAnalysis.maxTao, selectedPt.buybackTao);
        const taoDisplayStr = buybackTaoDraft ?? String(Number(selectedPt.buybackTao.toFixed(selectedPt.buybackTao >= 100 ? 0 : 1)));
        const usdDisplayStr = buybackUsdDraft ?? String(Math.round(selectedPt.buybackUsd));

        return (
          <section
            id="panel-buyback"
            role="tabpanel"
            aria-labelledby="tab-buyback"
            className="maturity-tab-panel buyback-tab-panel"
          >
            {emissionsCurrentlyOff && (
              <div className="conviction-banner is-offline" role="status">
                <div className="conviction-banner-body">
                  <span className="conviction-banner-eyebrow">EMISSIONS CURRENTLY DISABLED ON SN{referenceSubnet.netuid}</span>
                  <strong>SN{referenceSubnet.netuid} currently receives 0% TAO emission — any buyback &amp; burn is a 100% net loss while emissions stay off</strong>
                  <p>
                    Enable the hypothetical emissions preview to simulate how an instantaneous owner buyback &amp; burn would perform under Release 509 once emissions are turned on.
                  </p>
                </div>
                <button
                  type="button"
                  className="conviction-cta-btn"
                  onClick={() => {
                    setSimulateEnabled(true);
                    clearTaoShareScenario();
                  }}
                >
                  Enable emissions preview
                </button>
              </div>
            )}

            <div id="buyback-burn" className="maturity-kpi-grid buyback-kpi-grid" aria-label="V509 instantaneous buyback and burn summary">
              <article>
                <span>NET GAIN / LOSS ({buybackAnalysis.horizonDays}D · {buybackPnlBasis === "net-pressure" ? "NET PRESSURE" : "TAO EMISSIONS"})</span>
                <b className={selectedPt.netGainTao > 1e-6 ? "is-pos" : selectedPt.netGainTao < -1e-6 ? "is-neg" : ""}>
                  {compactSignedTao(selectedPt.netGainTao)} · {compactUsd(selectedPt.netGainUsd)}
                </b>
                <small>
                  Cost {compactTao(selectedPt.buybackTao)} ({compactUnsignedUsd(selectedPt.buybackUsd)}) → +{compactTao(selectedPt.cumulativeGainTao)} ({compactUnsignedUsd(selectedPt.cumulativeGainUsd)}) · {selectedPt.buybackTao > 0 ? `${selectedPt.roiPct >= 0 ? "+" : ""}${selectedPt.roiPct.toFixed(0)}% ROI (${selectedPt.returnMultiple.toFixed(2)}×)` : "Baseline 0 τ"}
                </small>
              </article>
              <article>
                <span>OPTIMAL BUYBACK X* (PEAK NET GAIN)</span>
                <b className={hasProfitableWindow ? "is-pos" : "is-neg"}>
                  {hasProfitableWindow
                    ? `${compactTao(optimalPt.buybackTao)} · ${compactUnsignedUsd(optimalPt.buybackUsd)}`
                    : "0 τ · $0 (NO PROFIT)"}
                </b>
                <small>
                  {hasProfitableWindow
                    ? `Peak net ${compactSignedTao(optimalPt.netGainTao)} (${compactUsd(optimalPt.netGainUsd)}) · ${optimalPt.paybackDays !== null ? `payback ${optimalPt.paybackDays.toFixed(1)}d` : `> ${buybackAnalysis.horizonDays}d`}`
                    : `All buybacks up to ${compactTao(buybackAnalysis.maxTao)} lose net TAO over ${buybackAnalysis.horizonDays}d`}
                </small>
              </article>
              <article>
                <span>DAY-0 V509 FLOW RANK &amp; DAILY BOOST</span>
                <b className={selectedPt.day0DailyTaoDelta > 1e-6 ? "is-pos" : ""}>
                  {buybackAnalysis.baseline.flowRank !== null ? `#${buybackAnalysis.baseline.flowRank}` : "—"} → {selectedPt.day0FlowRank !== null ? `#${selectedPt.day0FlowRank}` : "—"}
                </b>
                <small>
                  Flow gate {(buybackAnalysis.baseline.flowGatePassThrough * 100).toFixed(1)}% → {(selectedPt.day0FlowGate * 100).toFixed(1)}% · {compactSignedTao(selectedPt.day0DailyTaoDelta)}/d ({compactUsd(selectedPt.day0DailyTaoDelta * taoUsdRate)}/d)
                </small>
              </article>
              <article>
                <span>AMM EXECUTION &amp; ALPHA BURNED</span>
                <b>{compactAlpha(selectedPt.alphaBurned)}</b>
                <small>
                  Avg {selectedPt.avgExecPrice.toFixed(5)} τ/α · +{selectedPt.slippagePct.toFixed(2)}% slippage · post spot {selectedPt.postSpotPrice.toFixed(5)} τ (pool {compactTao(selectedPt.postPoolTao)})
                </small>
              </article>
            </div>

            <section className="model-shell buyback-roi-shell">
              <div className="model-head">
                <div>
                  <span className="section-index">05</span>
                  <h2>V509 Instantaneous Buyback &amp; Burn · SN{referenceSubnet.netuid} {referenceSubnet.name}</h2>
                  <p>
                    {buybackChartMode === "curve"
                      ? `Net subnet gain/loss (τ & USD) vs. buyback-and-burn size X over ${buybackAnalysis.horizonDays}d · V509 Flow Gate ON (T=${flowGateTemperature}, λ=${maturityLambda.toFixed(2)}, K=${liquidityKTao.toLocaleString()} τ, ${flowRankMode === "v600-sqrt-pool" ? "V600 TAO÷√pool" : "V509 raw TAO"}) · other subnets held constant`
                      : `Cumulative P&L & ${FLOW_DECAY_DAYS}d flow-decay timeline for ${compactTao(selectedPt.buybackTao)} (${compactUnsignedUsd(selectedPt.buybackUsd)}) burn · payback ${selectedPt.paybackDays !== null ? `${selectedPt.paybackDays.toFixed(1)}d` : `> ${buybackAnalysis.horizonDays}d`}`}
                  </p>
                </div>
                <div className="conviction-head-actions">
                  <div className="maturity-chart-toggle" role="group" aria-label="Buyback chart view">
                    <button
                      type="button"
                      className={buybackChartMode === "curve" ? "is-active" : ""}
                      aria-pressed={buybackChartMode === "curve"}
                      onClick={() => {
                        setBuybackChartMode("curve");
                        setBuybackScrubIndex(null);
                      }}
                    >
                      Net P&amp;L vs X
                    </button>
                    <button
                      type="button"
                      className={buybackChartMode === "timeline" ? "is-active" : ""}
                      aria-pressed={buybackChartMode === "timeline"}
                      onClick={() => {
                        setBuybackChartMode("timeline");
                        setBuybackScrubIndex(null);
                      }}
                    >
                      Decay Timeline
                    </button>
                  </div>
                  <button
                    type="button"
                    className="conviction-refresh-btn"
                    disabled={finneyFlowStatus === "loading"}
                    onClick={() => void loadLiveFinneyFlow()}
                  >
                    {finneyFlowStatus === "loading"
                      ? "Syncing…"
                      : finneyFlow
                        ? `Finney #${finneyFlow.blockNumber.toLocaleString()} ↻`
                        : "Sync Finney flow ↻"}
                  </button>
                </div>
              </div>

              <div className="workspace-grid">
                <BuybackBurnCanvas
                  analysis={buybackAnalysis}
                  chartMode={buybackChartMode}
                  scrubIndex={buybackScrubIndex}
                  onScrubIndex={setBuybackScrubIndex}
                  onSelectBuybackTao={(tao) => {
                    setBuybackAmountTao(Math.max(0, tao));
                    setBuybackTaoDraft(null);
                    setBuybackUsdDraft(null);
                    clearTaoShareScenario();
                  }}
                />
                <aside className="control-panel maturity-control-panel buyback-control-panel">
                  <div className="control-title"><span>V509 BUYBACK SCENARIO</span><b>05</b></div>

                  <div className="alpha-result maturity-scrub-box buyback-scrub-box">
                    <span>
                      {buybackChartMode === "timeline" && activeTimelinePoint
                        ? `DAY ${activeTimelinePoint.day} · FOR ${compactTao(selectedPt.buybackTao)} (${compactUnsignedUsd(selectedPt.buybackUsd)}) BURN`
                        : buybackScrubIndex !== null
                          ? `INSPECTED X · ${compactTao(activeCurvePoint.buybackTao)} (${compactUnsignedUsd(activeCurvePoint.buybackUsd)})`
                          : `SELECTED X · ${compactTao(selectedPt.buybackTao)} (${compactUnsignedUsd(selectedPt.buybackUsd)})`}
                    </span>
                    {buybackChartMode === "timeline" && activeTimelinePoint ? (
                      <>
                        <div className={`chain-buy-result-values ${activeTimelinePoint.cumulativeNetGainTao >= 0 ? "is-gain" : "negative"}`}>
                          <b>{compactSignedTao(activeTimelinePoint.cumulativeNetGainTao)}</b>
                          <strong>{compactUsd(activeTimelinePoint.cumulativeNetGainUsd)}</strong>
                        </div>
                        <small>
                          Boost left {compactTao(activeTimelinePoint.remainingCreditedBoostTao)} · Rank {activeTimelinePoint.flowRank !== null ? `#${activeTimelinePoint.flowRank}` : "—"} · Day Δ {compactSignedTao(buybackPnlBasis === "net-pressure" ? activeTimelinePoint.dailyNetBuyDelta : activeTimelinePoint.dailyTaoDelta)}/d · Gross +{compactTao(activeTimelinePoint.cumulativeGainTao)} ({compactUnsignedUsd(activeTimelinePoint.cumulativeGainUsd)})
                        </small>
                      </>
                    ) : (
                      <>
                        <div className={`chain-buy-result-values ${activeCurvePoint.netGainTao >= 0 ? "is-gain" : "negative"}`}>
                          <b>{compactSignedTao(activeCurvePoint.netGainTao)}</b>
                          <strong>{compactUsd(activeCurvePoint.netGainUsd)}</strong>
                        </div>
                        <small>
                          Gross +{compactTao(activeCurvePoint.cumulativeGainTao)} ({compactUnsignedUsd(activeCurvePoint.cumulativeGainUsd)}) − Cost {compactTao(activeCurvePoint.buybackTao)} ({compactUnsignedUsd(activeCurvePoint.buybackUsd)}) · Rank {activeCurvePoint.day0FlowRank !== null ? `#${activeCurvePoint.day0FlowRank}` : "—"} · {activeCurvePoint.paybackDays !== null ? (activeCurvePoint.buybackTao > 0 ? `Payback ${activeCurvePoint.paybackDays.toFixed(1)}d` : "Baseline") : `Payback > ${buybackAnalysis.horizonDays}d`}
                        </small>
                      </>
                    )}
                  </div>

                  <div className="maturity-control-group buyback-input-group">
                    <div className="maturity-control-head">
                      <span className="maturity-control-label">INSTANTANEOUS BUYBACK &amp; BURN (X)</span>
                      <small className="buyback-rate-tag">1 τ = ${taoUsdRate.toFixed(2)}</small>
                    </div>
                    <div className="buyback-dual-inputs">
                      <label className="buyback-num-field">
                        <span>TAO (τ)</span>
                        <input
                          type="number"
                          min={0}
                          step="any"
                          aria-label="Buyback and burn amount in TAO"
                          value={taoDisplayStr}
                          onFocus={() => setBuybackTaoDraft(String(Number(selectedPt.buybackTao.toFixed(2))))}
                          onChange={(event) => {
                            const raw = event.target.value;
                            setBuybackTaoDraft(raw);
                            const parsed = Number(raw);
                            if (raw.trim() !== "" && Number.isFinite(parsed) && parsed >= 0) {
                              setBuybackAmountAndExpand(parsed);
                              setBuybackTaoDraft(raw);
                            }
                          }}
                          onBlur={() => setBuybackTaoDraft(null)}
                        />
                      </label>
                      <label className="buyback-num-field">
                        <span>USD ($)</span>
                        <input
                          type="number"
                          min={0}
                          step="any"
                          aria-label="Buyback and burn amount in USD"
                          value={usdDisplayStr}
                          onFocus={() => setBuybackUsdDraft(String(Math.round(selectedPt.buybackUsd)))}
                          onChange={(event) => {
                            const raw = event.target.value;
                            setBuybackUsdDraft(raw);
                            const parsed = Number(raw);
                            if (raw.trim() !== "" && Number.isFinite(parsed) && parsed >= 0 && taoUsdRate > 0) {
                              setBuybackAmountAndExpand(parsed / taoUsdRate);
                              setBuybackUsdDraft(raw);
                            }
                          }}
                          onBlur={() => setBuybackUsdDraft(null)}
                        />
                      </label>
                    </div>
                    <input
                      type="range"
                      className="buyback-range-input"
                      aria-label="Buyback and burn amount slider in TAO"
                      min={0}
                      max={sliderMax}
                      step={Math.max(1, Math.round(sliderMax / 250))}
                      value={Math.min(sliderMax, selectedPt.buybackTao)}
                      onChange={(event) => {
                        setBuybackAmountTao(Number(event.target.value));
                        setBuybackTaoDraft(null);
                        setBuybackUsdDraft(null);
                        setBuybackScrubIndex(null);
                        clearTaoShareScenario();
                      }}
                    />
                    <div className="maturity-presets" role="group" aria-label="Quick buyback amount presets">
                      <button
                        type="button"
                        className={!buybackActive ? "is-active" : ""}
                        onClick={resetBuybackToZero}
                      >
                        0 τ (Default)
                      </button>
                      {hasProfitableWindow && (
                        <button
                          type="button"
                          className={Math.abs(selectedPt.buybackTao - optimalPt.buybackTao) < 1 ? "is-active" : ""}
                          onClick={() => setBuybackAmountAndExpand(optimalPt.buybackTao)}
                        >
                          Optimal ({compactTao(optimalPt.buybackTao)})
                        </button>
                      )}
                      {buybackAnalysis.rank1ThresholdTao !== null && buybackAnalysis.rank1ThresholdTao > 0 && (
                        <button
                          type="button"
                          className={Math.abs(selectedPt.buybackTao - buybackAnalysis.rank1ThresholdTao) < 1 ? "is-active" : ""}
                          onClick={() => setBuybackAmountAndExpand(buybackAnalysis.rank1ThresholdTao!)}
                        >
                          Rank #1 ({compactTao(buybackAnalysis.rank1ThresholdTao)})
                        </button>
                      )}
                      {[100, 500, 1000, 2500].map((preset) => (
                        <button
                          type="button"
                          key={preset}
                          className={Math.abs(selectedPt.buybackTao - preset) < 0.5 ? "is-active" : ""}
                          onClick={() => setBuybackAmountAndExpand(preset)}
                        >
                          {preset >= 1000 ? `${preset / 1000}k τ` : `${preset} τ`}
                        </button>
                      ))}
                    </div>
                    {buybackActive && (
                      <div className="buyback-sync-banner" role="status">
                        <span>Synced to Tab 01 · Net chain-buy pressure &amp; TAO emissions updated live</span>
                        <button
                          type="button"
                          className="buyback-sync-btn"
                          onClick={() => setActiveTab("surfaces")}
                        >
                          View Tab 01 →
                        </button>
                      </div>
                    )}
                  </div>

                  <div className="maturity-control-group">
                    <span className="maturity-control-label">EVALUATION HORIZON (FLOW DECAY = {FLOW_DECAY_DAYS}D)</span>
                    <div className="maturity-seg-group" role="group" aria-label="Evaluation horizon">
                      {[30, 60, 90, 180, 365].map((days) => (
                        <button
                          key={days}
                          type="button"
                          className={buybackHorizonDays === days ? "is-active" : ""}
                          aria-pressed={buybackHorizonDays === days}
                          onClick={() => {
                            setBuybackHorizonDays(days);
                            setBuybackScrubIndex(null);
                          }}
                        >
                          {days}d
                        </button>
                      ))}
                    </div>
                  </div>

                  <div className="maturity-control-group">
                    <span className="maturity-control-label">NET GAIN / LOSS BASIS</span>
                    <div className="maturity-seg-group" role="group" aria-label="Net gain or loss metric basis">
                      <button
                        type="button"
                        className={buybackPnlBasis === "total-tao" ? "is-active" : ""}
                        aria-pressed={buybackPnlBasis === "total-tao"}
                        onClick={() => setBuybackPnlBasis("total-tao")}
                      >
                        Total TAO Emissions
                      </button>
                      <button
                        type="button"
                        className={buybackPnlBasis === "net-pressure" ? "is-active" : ""}
                        aria-pressed={buybackPnlBasis === "net-pressure"}
                        onClick={() => setBuybackPnlBasis("net-pressure")}
                      >
                        Net Chain-Buy Pressure
                      </button>
                    </div>
                  </div>

                  <div className="maturity-control-group">
                    <span className="maturity-control-label">AMM PRICE &amp; EMA RESPONSE</span>
                    <div className="maturity-seg-group" role="group" aria-label="AMM price and EMA response">
                      <button
                        type="button"
                        className={buybackPriceMode === "flow-only" ? "is-active" : ""}
                        aria-pressed={buybackPriceMode === "flow-only"}
                        onClick={() => setBuybackPriceMode("flow-only")}
                      >
                        Flow-Only (Price Fixed)
                      </button>
                      <button
                        type="button"
                        className={buybackPriceMode === "amm-and-ema" ? "is-active" : ""}
                        aria-pressed={buybackPriceMode === "amm-and-ema"}
                        onClick={() => setBuybackPriceMode("amm-and-ema")}
                      >
                        + AMM &amp; EMA Lift
                      </button>
                    </div>
                    <p className="maturity-regime-note">
                      {buybackPriceMode === "flow-only"
                        ? "Isolates pure V509 Flow Gate ROI: credits +X immediately on burn (0d maturity lag), decays on the 60d clock, and dilutes pool reserve to (pool + X) while holding spot & EMA price constant."
                        : `Adds constant-product AMM price impact P₁ = P₀(1 + X/pool)² feeding smoothly into EMA (τ = ${BUYBACK_EMA_CONVERGENCE_DAYS}d, 1.0 τ cap), boosting Stage 2 Price Gate while also scaling spot-denominated LP cap & miner sell.`}
                    </p>
                  </div>

                  <div className="maturity-control-group">
                    <span className="maturity-control-label">V509 RANKING &amp; GATE PARAMS (ALWAYS ON HERE)</span>
                    <div className="maturity-seg-group" role="group" aria-label="V509 flow ranking formula">
                      <button
                        type="button"
                        className={flowRankMode === "v600-sqrt-pool" ? "is-active" : ""}
                        aria-pressed={flowRankMode === "v600-sqrt-pool"}
                        onClick={() => setFlowRankMode("v600-sqrt-pool")}
                      >
                        V600 · TAO ÷ √pool
                      </button>
                      <button
                        type="button"
                        className={flowRankMode === "v509-raw-tao" ? "is-active" : ""}
                        aria-pressed={flowRankMode === "v509-raw-tao"}
                        onClick={() => setFlowRankMode("v509-raw-tao")}
                      >
                        V509 · Raw TAO
                      </button>
                    </div>
                    <div className="maturity-presets" role="group" aria-label="Flow gate temperature presets">
                      {[9.07, 24.59, 50].map((temp) => (
                        <button
                          key={temp}
                          type="button"
                          className={Math.abs(flowGateTemperature - temp) < 0.05 ? "is-active" : ""}
                          onClick={() => setFlowGateTempOverride(temp)}
                        >
                          T = {temp}
                        </button>
                      ))}
                      {[0, 50, 100].map((lam) => (
                        <button
                          key={lam}
                          type="button"
                          className={Math.abs(maturityLambdaPct - lam) < 0.05 ? "is-active" : ""}
                          onClick={() => setMaturityLambdaPctOverride(lam)}
                        >
                          λ = {lam / 100}
                        </button>
                      ))}
                      {[
                        { k: 0, label: "K = 0" },
                        { k: 1000, label: "K = 1k τ" },
                        { k: 2500, label: "K = 2.5k τ" },
                      ].map((preset) => (
                        <button
                          key={preset.k}
                          type="button"
                          className={liquidityKTao === preset.k ? "is-active" : ""}
                          onClick={() => setLiquidityKTaoOverride(preset.k)}
                        >
                          {preset.label}
                        </button>
                      ))}
                    </div>
                  </div>

                  <div className="maturity-control-group">
                    <span className="maturity-control-label">X-AXIS MAX RANGE</span>
                    <div className="maturity-presets" role="group" aria-label="Buyback curve max X range">
                      <button
                        type="button"
                        className={buybackMaxTao === null ? "is-active" : ""}
                        onClick={() => setBuybackMaxTao(null)}
                      >
                        Auto ({compactTao(buybackAnalysis.autoMaxTao)})
                      </button>
                      {[500, 2000, 5000, 10000, 25000].map((cap) => (
                        <button
                          key={cap}
                          type="button"
                          className={buybackMaxTao === cap ? "is-active" : ""}
                          onClick={() => setBuybackMaxTao(cap)}
                        >
                          {cap >= 1000 ? `${cap / 1000}k τ` : `${cap} τ`}
                        </button>
                      ))}
                    </div>
                  </div>

                  <div className="metric-pair">
                    <div>
                      <span>BASELINE CREDITED FLOW</span>
                      <b>{compactSignedTao(buybackAnalysis.baseline.creditedFlowTao)}</b>
                    </div>
                    <div>
                      <span>BASELINE V509 EMISSION</span>
                      <b>{compactTao(buybackAnalysis.baseline.dailyTaoEmission)}/d</b>
                    </div>
                    <div>
                      <span>PROFITABLE WINDOW</span>
                      <b>
                        {buybackAnalysis.breakEvenMinTao !== null
                          ? `${compactTao(buybackAnalysis.breakEvenMinTao)} – ${buybackAnalysis.breakEvenMaxTao !== null ? compactTao(buybackAnalysis.breakEvenMaxTao) : `> ${compactTao(buybackAnalysis.maxTao)}`}`
                          : "None in range"}
                      </b>
                    </div>
                    <div>
                      <span>PAYBACK ETA</span>
                      <b>
                        {selectedPt.buybackTao <= 0
                          ? "0d (baseline)"
                          : selectedPt.paybackDays !== null
                            ? `${selectedPt.paybackDays.toFixed(1)} days`
                            : `> ${buybackAnalysis.horizonDays}d`}
                      </b>
                    </div>
                  </div>

                  <button className="reset-scenario" type="button" onClick={resetBuybackAssumptions}>
                    Reset buyback assumptions ↗
                  </button>
                </aside>
              </div>
            </section>

            <section className="maturity-table-card" aria-label="Key buyback and burn rank thresholds">
              <div className="maturity-table-head">
                <div>
                  <span>KEY V509 BUYBACK &amp; BURN THRESHOLDS · CLICK ANY ROW TO INSPECT</span>
                  <h3>Flow-rank ladder &amp; net gain/loss across buyback sizes ({buybackAnalysis.horizonDays}d horizon)</h3>
                </div>
                <small>
                  TAO / USD ${taoUsdRate.toFixed(2)} · Flow data: {finneyFlow ? `live Finney #${finneyFlow.blockNumber.toLocaleString()}` : `Finney replay #${FLOW_REPLAY_BLOCK.toLocaleString()}`} · Other subnets fixed
                </small>
              </div>
              <div className="maturity-table-wrap">
                <table className="maturity-table buyback-milestone-table">
                  <thead>
                    <tr>
                      <th>Threshold / Scenario</th>
                      <th>Buyback Cost (τ / USD)</th>
                      <th>Day-0 Flow Rank &amp; Gate</th>
                      <th>Day-0 Boost / Day</th>
                      <th>{buybackAnalysis.horizonDays}d Extra Emissions</th>
                      <th>Net Gain / Loss (τ &amp; USD)</th>
                      <th>ROI &amp; Payback</th>
                    </tr>
                  </thead>
                  <tbody>
                    {buybackAnalysis.milestones.map((row) => {
                      const isSelectedRow = Math.abs(row.buybackTao - selectedPt.buybackTao) < Math.max(0.5, selectedPt.buybackTao * 0.005);
                      return (
                        <tr
                          key={row.id}
                          className={`buyback-milestone-row ${row.isOptimal ? "is-optimal" : ""} ${isSelectedRow ? "is-selected" : ""}`}
                          onClick={() => {
                            setBuybackAmountAndExpand(row.buybackTao);
                            setBuybackScrubIndex(null);
                          }}
                        >
                          <td>
                            <strong>{row.label}</strong>
                            {row.isOptimal && <em>Peak net gain inside plotted range</em>}
                          </td>
                          <td>
                            <strong>{compactTao(row.buybackTao)}</strong>
                            <em>{compactUnsignedUsd(row.buybackUsd)}</em>
                          </td>
                          <td>
                            <strong>{row.day0FlowRank !== null ? `#${row.day0FlowRank}` : "—"}</strong>
                            <em>{(row.day0FlowGate * 100).toFixed(1)}% flow gate</em>
                          </td>
                          <td>
                            <strong>{compactSignedTao(row.day0DailyTaoDelta)}/d</strong>
                            <em>{compactUsd(row.day0DailyTaoDelta * taoUsdRate)}/d</em>
                          </td>
                          <td>
                            <strong>+{compactTao(row.cumulativeGainTao)}</strong>
                            <em>+{compactUnsignedUsd(row.cumulativeGainUsd)}</em>
                          </td>
                          <td>
                            <strong className={row.netGainTao > 1e-6 ? "is-pos" : row.netGainTao < -1e-6 ? "is-neg" : ""}>
                              {compactSignedTao(row.netGainTao)}
                            </strong>
                            <em className={row.netGainTao > 1e-6 ? "is-pos" : row.netGainTao < -1e-6 ? "is-neg" : ""}>
                              {compactUsd(row.netGainUsd)}
                            </em>
                          </td>
                          <td>
                            <span className={`milestone-pill ${row.netGainTao > 1e-6 ? "is-reached" : row.buybackTao > 0 ? "is-loss" : ""}`}>
                              {row.buybackTao <= 0
                                ? "BASELINE"
                                : `${row.roiPct >= 0 ? "+" : ""}${row.roiPct.toFixed(0)}% · ${row.paybackDays !== null ? `${row.paybackDays.toFixed(1)}d` : `>${buybackAnalysis.horizonDays}d`}`}
                            </span>
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            </section>

            <section className="conviction-rules-card" aria-label="How the V509 instantaneous buyback and burn model works">
              <article>
                <span>01 · IMMEDIATE FLOW CREDIT ON BURN</span>
                <strong>0-day maturity lag, 60-day decay clock</strong>
                <p>
                  Unlike ordinary buys that ramp over 30 days (<code>FlowMaturityRate = 216,000</code> blks), burning bought alpha releases pending flow credit immediately: <code>R(t) = R₀ + X · e^(−t/60)</code>. Adding <code>X</code> to pool depth without raising unmatured <code>U</code> also lifts v603&apos;s Stage-1 pool-depth ramp <code>(pool + X) / (pool + X + K)</code>, while burned alpha stays in <code>alpha_issuance</code> (leaving <code>root_prop</code> unchanged).
                </p>
              </article>
              <article>
                <span>02 · RANK SATURATION &amp; V600 RESERVE DILUTION</span>
                <strong>Why net gain peaks then bends downward</strong>
                <p>
                  Climbing past peer subnets lifts <code>flow_gate = 1 / (1 + exp((rank − {flowMidpoint}) / T))</code>, while adding <code>X</code> to the pool widens the V600 denominator to <code>√(pool + X)</code>. Once Rank #1 is reached, extra TAO only extends how long Rank #1 holds before decaying, so cost <code>−X</code> eventually overtakes incremental emissions.
                </p>
              </article>
              <article>
                <span>03 · CETERIS PARIBUS ASSUMPTION</span>
                <strong>Other subnets &amp; rank-{effectiveGateRank || defaultGateRank} bar held fixed</strong>
                <p>
                  All other subnets keep their current EMA prices, pool reserves, and credited flows constant, and the rank-{effectiveGateRank || defaultGateRank} θ price-gate midpoint stays fixed. Real-world rivals counter-buying or arbitrageurs selling into the buyback will reduce actual net gains relative to this isolated ceiling.
                </p>
              </article>
            </section>
          </section>
        );
      })()}

      {activeTab === "maturity" && maturityProjection && (
        <section
          id="panel-maturity"
          role="tabpanel"
          aria-labelledby="tab-maturity"
          className="maturity-tab-panel"
        >
          <div id="root-prop-maturity" className="maturity-kpi-grid" aria-label="Root proportion maturity summary">
            <article>
              <span>{effectiveRootPropOverride !== null ? "HYPOTHETICAL START ROOT_PROP" : "CURRENT ROOT PROPORTION"}</span>
              <b>{(maturityProjection.currentRootProportion * 100).toFixed(2)}%</b>
              <small>
                {effectiveRootPropOverride !== null
                  ? `~${(maturityProjection.currentAlpha / 1_000_000).toFixed(2)}M α implied · live ref ${(referenceSubnet.rootProportion * 100).toFixed(2)}%`
                  : `${(maturityProjection.currentAlpha / 1_000_000).toFixed(2)}M α issued · root vali ${(0.41 * maturityProjection.currentRootProportion * 100).toFixed(2)}%`}
              </small>
            </article>
            <article>
              <span>ETA TO {maturityTargetPct.toFixed(1)}% TARGET</span>
              <b className={maturityProjection.targetEtaDays === 0 ? "is-pos" : ""}>
                {formatMaturityEta(maturityProjection.targetEtaDays)}
              </b>
              <small>
                {maturityProjection.targetEtaDays === 0
                  ? `Already at or below ${maturityTargetPct.toFixed(1)}% root_prop`
                  : `${slotMaturity.status === "startup" && !simulateEnabled ? "Once activated · " : ""}Est. ${projectedCalendarDate(captureIso, maturityProjection.targetEtaDays)}${maturityProjection.recycleDelayDays && maturityProjection.recycleDelayDays >= 1 ? ` · +${Math.round(maturityProjection.recycleDelayDays)}d recycle` : ""}${maturityProjection.poolTaxDelayDays && maturityProjection.poolTaxDelayDays >= 1 ? ` · +${Math.round(maturityProjection.poolTaxDelayDays)}d pool tax` : ""}`}
              </small>
            </article>
            <article>
              <span>CHAIN BUYS &amp; NET PROFIT</span>
              <b className={maturityRegime !== "alpha-out-only" && maturityProjection.netPositiveDays === 0 ? "is-pos" : ""}>
                {maturityRegime === "alpha-out-only"
                  ? "0% TAO (α_out only)"
                  : emissionsCurrentlyOff
                    ? "Emissions off"
                    : maturityProjection.netPositiveDays === 0
                      ? "Net profit now"
                      : maturityProjection.netPositiveDays !== null
                        ? `Profit in ${formatMaturityEta(maturityProjection.netPositiveDays)}`
                        : maturityProjection.buybackCrossoverDays === 0
                          ? "Gross chain buys on"
                          : maturityProjection.buybackCrossoverDays !== null
                            ? `Gross buys in ${formatMaturityEta(maturityProjection.buybackCrossoverDays)}`
                            : "No TAO cap cross"}
              </b>
              <small>
                {maturityRegime === "alpha-out-only"
                  ? "0 τ/d TAO inflow while below θ / emissions disabled"
                  : emissionsCurrentlyOff
                    ? "Enable preview above to model live TAO cap crossover"
                    : maturityProjection.buybackCrossoverRootProp !== null
                      ? maturityProjection.netPositiveRootProp !== null
                        ? `Gross chain buys < ${(maturityProjection.buybackCrossoverRootProp * 100).toFixed(1)}% · Net profit < ${(maturityProjection.netPositiveRootProp * 100).toFixed(1)}%${maturityProjection.netPositiveViaHalving ? " (at halving)" : ""} · assumes α price stays ${selectedSubnet.spotPrice.toFixed(4)} τ`
                        : `Gross chain buys < ${(maturityProjection.buybackCrossoverRootProp * 100).toFixed(1)}% · Net profit not reached while α price stays ${selectedSubnet.spotPrice.toFixed(4)} τ`
                      : "Requires positive TAO emission and spot price"}
              </small>
            </article>
            <article>
              <span>AT {maturityTargetPct.toFixed(1)}% MATURITY</span>
              <b>
                {maturityRegime === "alpha-out-only"
                  ? "0 τ/d"
                  : `${compactTao(maturityProjection.targetChainBuyTaoPerDay)}/d`}
              </b>
              <small>
                {maturityRegime === "alpha-out-only"
                  ? `No TAO inflow in α_out-only · future LP ceiling drops to ${compactTao(targetLpCeilingAtMaturity)}/d if TAO resumes`
                  : `LP drops to ${compactTao(maturityProjection.targetLpTaoPerDay)}/d · buyback gain ${compactSignedTao(maturityProjection.chainBuyGainAtTarget)}/d`}
              </small>
            </article>
          </div>

          <section className="model-shell maturity-shell">
            <div className="model-head">
              <div>
                <span className="section-index">M1</span>
                <h2>Root proportion maturity trajectory</h2>
                <p>root_prop(t) = (root_tao × 0.18) ÷ (root_tao × 0.18 + α_issuance(t)) · halving-aware daily model · assumes α price remains constant at {selectedSubnet.spotPrice.toFixed(4)} τ/α</p>
              </div>
              <div className="maturity-chart-toggle" role="group" aria-label="Maturity chart view">
                <button
                  type="button"
                  className={maturityChartMode === "root-prop" ? "is-active" : ""}
                  aria-pressed={maturityChartMode === "root-prop"}
                  onClick={() => setMaturityChartMode("root-prop")}
                >
                  Root Prop %
                </button>
                <button
                  type="button"
                  className={maturityChartMode === "routing" ? "is-active" : ""}
                  aria-pressed={maturityChartMode === "routing"}
                  onClick={() => setMaturityChartMode("routing")}
                >
                  LP vs Chain Buy τ/d
                </button>
              </div>
            </div>

            <div className="workspace-grid">
              <MaturityTrajectoryCanvas
                projection={maturityProjection}
                regime={maturityRegime}
                chartMode={maturityChartMode}
                horizonDays={maturityHorizonDays}
                minerLiquidationTaoPerDay={minerLiquidationTaoPerDay}
                gammaSellTaoPerDay={gammaSellTaoPerDay}
                scrubIndex={maturityScrubIndex}
                onScrubIndex={setMaturityScrubIndex}
              />

              <aside className="control-panel maturity-control-panel">
                <div className="control-title"><span>MATURITY ASSUMPTIONS</span><b>M1</b></div>

                <div className="maturity-control-group maturity-burn-group" aria-label="Independent miner burn and TAO emission scenario">
                  <div className="maturity-control-head">
                    <span className="maturity-control-label">BURN &amp; TAO EMISSION · SYNCED WITH SURFACES</span>
                    {(Math.abs(burnPercent - selectedSubnet.minerBurned * 100) > 0.05 || taoShareScenarioEnabled) && (
                      <button
                        type="button"
                        className="maturity-inline-reset"
                        onClick={resetScenario}
                      >
                        Reset ({(selectedSubnet.minerBurned * 100).toFixed(1)}% burn · {derivedSharePercent.toFixed(2)}% τ)
                      </button>
                    )}
                  </div>
                  <Slider
                    label="Miner burn (UID 0)"
                    value={burnPercent}
                    display={`${burnPercent.toFixed(1)}%`}
                    min={0}
                    max={100}
                    step={0.1}
                    onChange={setBurnPercent}
                    describedBy="linked-note-maturity"
                    className="maturity-compact-slider"
                  />
                  <label className={`tao-override-toggle ${emissionsCurrentlyOff ? "is-disabled" : ""}`}>
                    <input
                      type="checkbox"
                      checked={taoShareScenarioEnabled && !emissionsCurrentlyOff}
                      disabled={emissionsCurrentlyOff}
                      onChange={(event) => toggleTaoShareScenario(event.target.checked)}
                    />
                    Model hypothetical TAO emission jump
                  </label>
                  <Slider
                    label={taoShareScenarioEnabled ? "TAO emission (hypothetical)" : "TAO emission (EMA-driven)"}
                    value={sharePercent}
                    display={emissionsCurrentlyOff ? "0.000% (off)" : `${sharePercent.toFixed(3)}%`}
                    min={0}
                    max={maxSharePercent}
                    step={Math.max(0.001, maxSharePercent / 500)}
                    onChange={setSharePercent}
                    describedBy="linked-note-maturity"
                    disabled={emissionsCurrentlyOff || !taoShareScenarioEnabled}
                    className="maturity-compact-slider"
                  />
                  <p className="linked-note maturity-linked-note" id="linked-note-maturity">
                    <i />
                    {emissionsCurrentlyOff
                      ? "TAO emissions are currently disabled on this subnet (0% share). Toggle Preview if emissions were enabled above to explore live routing."
                      : maturityRegime === "alpha-out-only"
                        ? "Synced with Emissions Surfaces. Switch Issuance Regime to Live routing below to apply this TAO share to M1's trajectory."
                        : taoShareScenarioEnabled
                          ? hasTaoShareOverride
                            ? `Hypothetical TAO jump active: ${sharePercent.toFixed(3)}% vs ${derivedSharePercent.toFixed(3)}% EMA-derived${impliedOverrideEma ? ` (implies ~${impliedOverrideEma.emaPrice.toFixed(4)} τ EMA${impliedOverrideEma.cappedByProtocol ? ", above 1.0 τ cap" : ""})` : ""}. Miner burn affects miner sell only (${compactTao(totalTaoPerDay)}/d TAO · ${compactTao(minerLiquidationTaoPerDay)}/d miner sell).`
                            : `Hypothetical TAO emission unlocked — slide to test a TAO share jump above or below ${derivedSharePercent.toFixed(3)}% EMA-derived.`
                          : `Decoupled (v505; pre-v505 linked burn → TAO): miner burn cuts miner sell only; TAO emission stays locked to ${effectiveFlowGateEnabled ? `EMA + θ + V600 Flow #${gatePassInfo.flowRank ?? "—"} (${flowGateMode === "live-flow-gate" ? "live" : "preview"})` : "live EMA + θ price gate (Flow Gate off)"} unless hypothetical jump is enabled (${compactTao(totalTaoPerDay)}/d TAO · ${compactTao(minerLiquidationTaoPerDay)}/d miner sell).`}
                  </p>
                </div>

                <label className="range-label">
                  <span>Target root_prop</span>
                  <output>{maturityTargetPct.toFixed(1)}%</output>
                  <input
                    type="range"
                    min={5}
                    max={95}
                    step={0.1}
                    value={maturityTargetPct}
                    onChange={(event) => setMaturityTargetPct(Number(event.target.value))}
                  />
                  <span className="range-min">5%</span>
                  <span className="range-max">95%</span>
                </label>

                <div className="maturity-presets" role="group" aria-label="Target root proportion presets">
                  {effectiveRootPropOverride !== null
                    && referenceSubnet.rootProportion >= 0.05
                    && referenceSubnet.rootProportion <= 0.95
                    && effectiveRootPropOverride > referenceSubnet.rootProportion + 0.005 && (
                      <button
                        type="button"
                        className={Math.abs(maturityTargetPct - referenceSubnet.rootProportion * 100) < 0.05 ? "is-active" : ""}
                        onClick={() => setMaturityTargetPct(Number((referenceSubnet.rootProportion * 100).toFixed(1)))}
                      >
                        Present ({(referenceSubnet.rootProportion * 100).toFixed(1)}%)
                      </button>
                    )}
                  {[50, 25, 15, Number((networkMatureRootProp * 100).toFixed(1)), 10].map((preset) => (
                    <button
                      type="button"
                      key={preset}
                      className={Math.abs(maturityTargetPct - preset) < 0.05 ? "is-active" : ""}
                      onClick={() => setMaturityTargetPct(preset)}
                    >
                      {preset === Number((networkMatureRootProp * 100).toFixed(1)) ? `${preset}% Mature` : `${preset}%`}
                    </button>
                  ))}
                </div>

                <div className="maturity-control-group">
                  <span className="maturity-control-label">ISSUANCE REGIME · HOW FAST α_ISSUANCE GROWS</span>
                  <div className="maturity-seg-group" role="group" aria-label="Alpha issuance regime">
                    <button
                      type="button"
                      className={maturityRegime === "active" ? "is-active" : ""}
                      aria-pressed={maturityRegime === "active"}
                      onClick={() => setMaturityRegime("active")}
                    >
                      Live routing
                    </button>
                    <button
                      type="button"
                      className={maturityRegime === "max-cap" ? "is-active" : ""}
                      aria-pressed={maturityRegime === "max-cap"}
                      onClick={() => setMaturityRegime("max-cap")}
                    >
                      Max cap (fastest)
                    </button>
                    <button
                      type="button"
                      className={maturityRegime === "alpha-out-only" ? "is-active" : ""}
                      aria-pressed={maturityRegime === "alpha-out-only"}
                      onClick={() => setMaturityRegime("alpha-out-only")}
                    >
                      α_out only (0% TAO)
                    </button>
                  </div>
                  <p className="maturity-regime-note" role="status">
                    {maturityRegime === "active"
                      ? `Live routing (α_out + live α_in): uses SN${selectedSubnet.netuid}'s ${hasTaoShareOverride ? `hypothetical ${sharePercent.toFixed(2)}% TAO share override (${burnPercent.toFixed(1)}% burn)` : priceEnabled && validTargetPrice ? `scenario ${sharePercent.toFixed(2)}% TAO share (${burnPercent.toFixed(1)}% burn) at ${selectedSubnet.spotPrice.toFixed(4)} τ/α (${emaModeLabel})` : `current ${sharePercent.toFixed(2)}% TAO share (${burnPercent.toFixed(1)}% burn) & spot price`} (${alphaBeforeCap.toFixed(3)} α/blk target vs ${alphaCap.toFixed(3)} α/blk cap${capped ? " — cap binding, already at max speed" : " — below cap"}).`
                      : maturityRegime === "max-cap"
                        ? "Max cap (protocol speed limit): assumes TAO inflow saturates the LP cap every block (α_in = root_prop × α_rate, up to ~2 α/blk early). No owner action can mature root_prop faster than this."
                        : "α_out only (0% TAO emission): zero pool injection (α_in = 0). Corresponds to sitting far below the θ gate or having emissions disabled — only α_out (1 α/blk × (1 − recycle)) grows alpha_issuance. (Pre-v505, 100% MinerBurned also drove TAO to 0%; under v505, burn no longer cuts TAO share.)"}
                  </p>
                  <p className="maturity-field-hint maturity-price-assumption">
                    Assumes α price remains the same ({selectedSubnet.spotPrice.toFixed(4)} τ/α) across the timeline; use <strong>Model target alpha price</strong> above to test a higher or lower sustained price.
                  </p>
                </div>

                <label className="range-label maturity-compact-slider">
                  <span>Alpha recycle slot</span>
                  <output>{(effectiveMaturityRecycle * 100).toFixed(1)}%</output>
                  <input
                    type="range"
                    min={0}
                    max={Math.max(33, Number((splitBounds.recycle.combinedMax * 100).toFixed(1)))}
                    step={0.5}
                    value={Math.min(
                      Math.max(33, Number((splitBounds.recycle.combinedMax * 100).toFixed(1))),
                      Number((effectiveMaturityRecycle * 100).toFixed(1)),
                    )}
                    onChange={(event) => setMaturityRecycleOverride(Number(event.target.value))}
                  />
                  <span className="range-min">0% (fastest decay)</span>
                  <span className="range-max">{Math.max(33, Number((splitBounds.recycle.combinedMax * 100).toFixed(1)))}% max (v505)</span>
                </label>
                <p className="maturity-field-hint">Recycled α is removed from alpha_issuance (slows maturity); burned α stays counted in alpha_issuance. Release 505 lifted the pre-v505 33% burn+recycle cap.</p>

                <label className="range-label maturity-compact-slider">
                  <span>Pool liquidity tax (v508)</span>
                  <output>{maturityPoolTaxPct.toFixed(0)}%/yr</output>
                  <input
                    type="range"
                    min={0}
                    max={MAX_POOL_LIQUIDITY_TAX_RATE * 100}
                    step={1}
                    value={maturityPoolTaxPct}
                    onChange={(event) => setMaturityPoolTaxPct(Number(event.target.value))}
                  />
                  <span className="range-min">0% (pre-v508)</span>
                  <span className="range-max">{MAX_POOL_LIQUIDITY_TAX_RATE * 100}% chain max</span>
                </label>
                <div className="maturity-presets" role="group" aria-label="Pool liquidity tax presets">
                  {[
                    { pct: 0, label: "0% Off" },
                    { pct: 18, label: "18% v508" },
                    { pct: 30, label: "30%" },
                    { pct: 50, label: "50% Max" },
                  ].map((preset) => (
                    <button
                      type="button"
                      key={preset.pct}
                      className={Math.abs(maturityPoolTaxPct - preset.pct) < 0.05 ? "is-active" : ""}
                      onClick={() => setMaturityPoolTaxPct(preset.pct)}
                    >
                      {preset.label}
                    </button>
                  ))}
                </div>
                <p className="maturity-field-hint">
                  Chain-controlled (<code>PoolLiquidityTaxBps</code>, max 50%/yr). Recycles <strong>{compactAlpha(maturityProjection.currentPoolTaxAlphaPerDay)}/d</strong> of <code>SubnetAlphaIn</code> ({(maturityProjection.currentPoolAlpha / 1_000_000).toFixed(2)}M α pool) out of <code>alpha_issuance</code> and burns <strong>{compactTao(maturityProjection.currentPoolTaxTaoPerDay)}/d</strong> of <code>SubnetTAO</code> without moving spot price.{maturityProjection.poolTaxDelayDays && maturityProjection.poolTaxDelayDays >= 1 ? ` Adds ~+${Math.round(maturityProjection.poolTaxDelayDays)}d to target ETA vs 0% tax.` : ""}
                </p>

                <label className="range-label maturity-compact-slider">
                  <span>Global root TAO / weight (x)</span>
                  <output>{maturityRootStakeDeltaPct > 0 ? `+${maturityRootStakeDeltaPct}%` : `${maturityRootStakeDeltaPct}%`}</output>
                  <input
                    type="range"
                    min={-50}
                    max={100}
                    step={5}
                    value={maturityRootStakeDeltaPct}
                    onChange={(event) => setMaturityRootStakeDeltaPct(Number(event.target.value))}
                  />
                  <span className="range-min">−50% (rotate to α)</span>
                  <span className="range-max">+100% (flight to root)</span>
                </label>
                <div className="maturity-presets" role="group" aria-label="Root stake shift presets">
                  {[
                    { pct: -50, label: "−50% α rotation" },
                    { pct: -25, label: "−25% to α" },
                    { pct: 0, label: "0% Today" },
                    { pct: 25, label: "+25% to Root" },
                  ].map((preset) => (
                    <button
                      type="button"
                      key={preset.pct}
                      className={maturityRootStakeDeltaPct === preset.pct ? "is-active" : ""}
                      onClick={() => setMaturityRootStakeDeltaPct(preset.pct)}
                    >
                      {preset.label}
                    </button>
                  ))}
                </div>
                <p className="maturity-field-hint">
                  Global <code>x = root_tao × {DEFAULT_TAO_WEIGHT}</code> (~{(maturityProjection.impliedRootTao / 1_000_000).toFixed(2)}M root τ). Drops when validators &amp; stakers unstake TAO from Root (SN0) to rotate into subnet alphas, or if governance lowers <code>tao_weight</code>; rises on flight back to Root.
                </p>

                <div className="maturity-control-group">
                  <span className="maturity-control-label">HORIZON</span>
                  <div className="maturity-seg-group" role="group" aria-label="Projection horizon">
                    {[
                      { label: "1Y", days: 365 },
                      { label: "2Y", days: 730 },
                      { label: "3Y", days: 1095 },
                      { label: "5Y", days: 1825 },
                    ].map((opt) => (
                      <button
                        type="button"
                        key={opt.days}
                        className={maturityHorizonDays === opt.days ? "is-active" : ""}
                        aria-pressed={maturityHorizonDays === opt.days}
                        onClick={() => {
                          setMaturityHorizonDays(opt.days);
                          setMaturityScrubIndex(null);
                        }}
                      >
                        {opt.label}
                      </button>
                    ))}
                  </div>
                </div>

                <div className="alpha-result maturity-scrub-box">
                  <span>{scrubbedPoint ? `DAY ${scrubbedPoint.day} · ${projectedCalendarDate(captureIso, scrubbedPoint.day)}` : "DERIVED ROOT STAKE FACTOR"}</span>
                  {scrubbedPoint ? (
                    <>
                      <b>{(scrubbedPoint.rootProportion * 100).toFixed(2)}%</b>
                      <small>
                        {maturityRegime === "alpha-out-only"
                          ? `${(scrubbedPoint.totalAlpha / 1_000_000).toFixed(2)}M α · 0 τ/d TAO inflow · future LP ceiling ${compactTao(scrubbedPoint.lpCeilingTaoPerDay)}/d · Sell ${compactTao(scrubbedPoint.sellTaoPerDay)}/d${scrubbedPoint.poolTaxAlphaPerDay > 0.5 ? ` · Pool tax −${compactAlpha(scrubbedPoint.poolTaxAlphaPerDay)}/d` : ""} · Root vali ${(scrubbedPoint.rootValidatorShare * 100).toFixed(2)}%`
                          : `${(scrubbedPoint.totalAlpha / 1_000_000).toFixed(2)}M α · LP ${compactTao(scrubbedPoint.lpTaoPerDay)}/d · Buy ${compactTao(scrubbedPoint.chainBuyTaoPerDay)}/d · Sell ${compactTao(scrubbedPoint.sellTaoPerDay)}/d${scrubbedPoint.poolTaxAlphaPerDay > 0.5 ? ` · Pool tax −${compactAlpha(scrubbedPoint.poolTaxAlphaPerDay)}/d` : ""} · Root vali ${(scrubbedPoint.rootValidatorShare * 100).toFixed(2)}%`}
                      </small>
                    </>
                  ) : (
                    <>
                      <b>{(maturityProjection.effectiveRootStakeWeight / 1_000_000).toFixed(3)}M</b>
                      <small>
                        x = root_tao × {DEFAULT_TAO_WEIGHT} (~{(maturityProjection.impliedRootTao / 1_000_000).toFixed(2)}M root τ) · α_out-only ETA: {formatMaturityEta(maturityProjection.alphaOutOnlyTargetEtaDays)}
                      </small>
                    </>
                  )}
                </div>

                <button className="reset-scenario" type="button" onClick={resetMaturityAssumptions}>
                  Reset maturity assumptions ↗
                </button>
              </aside>
            </div>
          </section>

          <section className="maturity-playbook-card" aria-label="Operator levers and alpha buyback impact on maturity">
            <div className="maturity-table-head">
              <div>
                <span>OPERATOR PLAYBOOK · CAN OWNER ALPHA BUYBACKS SPEED UP MATURITY?</span>
                <h3>Why open-market α buybacks don&apos;t directly shrink root_prop — and what actually moves SN{selectedSubnet.netuid}&apos;s timeline</h3>
              </div>
              <span className={`playbook-badge ${capped ? "is-capped" : gatePassInfo.gatePassThrough < 0.75 ? "is-lift" : "is-neutral"}`}>
                {capped
                  ? `SN${selectedSubnet.netuid}: AT LP CAP · 0% EXTRA BUYBACK SPEEDUP`
                  : gatePassInfo.gatePassThrough < 0.75
                    ? `SN${selectedSubnet.netuid}: BELOW θ GATE (${(gatePassInfo.gatePassThrough * 100).toFixed(0)}% PASS) · INDIRECT LIFT POSSIBLE`
                    : `SN${selectedSubnet.netuid}: ABOVE θ GATE (${(gatePassInfo.gatePassThrough * 100).toFixed(0)}% PASS) · BUYBACKS AID PRICE, NOT SPEED`}
              </span>
            </div>

            <div className="maturity-playbook-grid">
              <article>
                <span>01 · DIRECT EFFECT OF OPERATOR BUYBACKS</span>
                <strong>No direct speedup (and recycling bought α slows it)</strong>
                <p>
                  <code>root_prop = x / (x + α_issuance)</code> only falls when <code>α_issuance</code> grows (or global <code>root_tao</code> falls). Buying α from the pool swaps TAO for <em>existing</em> α — it mints <strong>0 new α</strong>. Burning bought α keeps <code>α_issuance</code> flat (0 speedup), while <strong>recycling</strong> bought α subtracts from <code>α_issuance</code> and actually <em>raises</em> <code>root_prop</code>.
                </p>
              </article>

              <article>
                <span>02 · INDIRECT EFFECT VIA α_IN ON SN{selectedSubnet.netuid}</span>
                <strong>
                  {capped
                    ? "Already at the protocol speed limit (α_in = cap)"
                    : gatePassInfo.gatePassThrough < 0.75
                      ? "Sustained buybacks crossing θ can lift α_in toward cap"
                      : "Spot cancels out once EMA catches up (short-term drag)"}
                </strong>
                <p>
                  {capped
                    ? `Pool injection is capped at α_in = min(τ_in/spot, root_prop × α_rate). SN${selectedSubnet.netuid} already hits that ceiling (${alphaBeforeCap.toFixed(3)} ≥ ${alphaCap.toFixed(3)} α/blk), so operator buybacks support token price and buy pressure, but cannot accelerate root_prop decay any further.`
                    : gatePassInfo.gatePassThrough < 0.75
                      ? `SN${selectedSubnet.netuid} currently loses ${((1 - gatePassInfo.gatePassThrough) * 100).toFixed(0)}% of its demand share to the rank-${effectiveGateRank} Hill gate (τ_in/spot = ${alphaBeforeCap.toFixed(3)} vs ${alphaCap.toFixed(3)} α/blk cap). Sustained buybacks that lift spot and hold long enough for the ~4-week EMA (201,600-block ramp) to cross θ increase τ_in faster than spot, pushing α_in up toward the Max cap speed limit.`
                      : `SN${selectedSubnet.netuid} already clears ${(gatePassInfo.gatePassThrough * 100).toFixed(0)}% of the rank-${effectiveGateRank} Hill gate. In the short term, buybacks raise spot faster than the lagging ~4-week EMA, slightly reducing τ_in/spot (α_in). Once EMA catches up, spot cancels out of τ_in/spot ≈ 0.5 / Σ EMA — so buybacks support price, not faster maturity.`}
                </p>
              </article>

              <article>
                <span>03 · WHAT AN OWNER ACTUALLY CONTROLS</span>
                <strong>Minimize drag: 0% recycle · stay above θ</strong>
                <ul>
                  <li><strong>UID 0 miner burn no longer slows maturity (v505):</strong> unlike pre-v505, burning miner incentive on UID 0 no longer cuts <code>τ_in</code> or <code>α_in</code> — and owners can also set the <code>miner</code> slot down to 0% (pre-v505 floor was 33%).</li>
                  <li><strong>Keep <code>recycle</code> at 0% (prefer <code>burn</code>):</strong> burned α stays in <code>α_issuance</code>; with the pre-v505 33% burn+recycle cap lifted, heavy <code>recycle</code> slows <code>root_prop</code> decay sharply.</li>
                  <li><strong>Clear the rank-{effectiveGateRank} θ gate:</strong> the only indirect way demand/buybacks raise <code>α_in</code>, hard-capped at <code>Max cap</code>.</li>
                </ul>
              </article>

              <article>
                <span>04 · GLOBAL ROOT STAKE FACTOR (x = ROOT_TAO × {DEFAULT_TAO_WEIGHT})</span>
                <strong>Driven by staker/validator rotation out of Root (SN0) &amp; governance</strong>
                <p>
                  <code>x</code> shrinks whenever TAO holders and validators manually <strong>unstake from Root (SN0)</strong> to rotate into subnet alpha tokens (reducing global <code>root_tao</code>, currently ~{(maturityProjection.baseRootStakeWeight / DEFAULT_TAO_WEIGHT / 1_000_000).toFixed(2)}M τ), or if chain governance lowers <code>tao_weight</code> ({DEFAULT_TAO_WEIGHT}). Similarly, Release 508&apos;s chain-controlled <strong>18%/yr pool liquidity tax</strong> (<code>PoolLiquidityTaxBps</code>) recycles <code>SubnetAlphaIn</code> out of <code>alpha_issuance</code> (and burns matched <code>SubnetTAO</code>, price-neutrally), slightly slowing <code>root_prop</code> decay on larger pools without changing spot price.
                </p>
              </article>
            </div>
          </section>

          <section className="maturity-table-card" aria-label="Root proportion maturity milestones">
            <div className="maturity-table-head">
              <div>
                <span>MILESTONE SCHEDULE · SN{selectedSubnet.netuid} {selectedSubnet.name}</span>
                <h3>Issuance, root validator floor &amp; buyback shift by root_prop milestone</h3>
              </div>
              <small>7,200 blocks/day · halving-aware at 10.5M / 15.75M α · burn stays in issuance, recycle slows decay</small>
            </div>
            <div className="maturity-table-wrap">
              <table className="maturity-table">
                <thead>
                  <tr>
                    <th>Milestone</th>
                    <th>Required α</th>
                    <th>Remaining α</th>
                    <th>Projected ETA</th>
                    <th>α_out-only ETA</th>
                    <th>Root Vali Floor</th>
                    <th>LP Ceiling / Day</th>
                    <th>Chain Buy / Day</th>
                    <th>Status</th>
                  </tr>
                </thead>
                <tbody>
                  {maturityProjection.milestones.map((milestone) => (
                    <tr key={milestone.label} className={milestone.reached ? "is-reached" : ""}>
                      <td><strong>{milestone.label}</strong></td>
                      <td>{(milestone.targetAlpha / 1_000_000).toFixed(2)}M α</td>
                      <td>{milestone.remainingAlpha <= 0 ? "0 α" : `${(milestone.remainingAlpha / 1_000_000).toFixed(2)}M α`}</td>
                      <td>
                        <strong>{formatMaturityEta(milestone.etaDays)}</strong>
                        {!milestone.reached && milestone.etaDays !== null && (
                          <em>{projectedCalendarDate(captureIso, milestone.etaDays)}</em>
                        )}
                      </td>
                      <td>{formatMaturityEta(milestone.alphaOutOnlyEtaDays)}</td>
                      <td>{(milestone.rootValidatorShare * 100).toFixed(2)}%</td>
                      <td>{compactTao(milestone.lpCeilingTaoPerDay)}</td>
                      <td>{compactTao(milestone.chainBuyTaoPerDay)}</td>
                      <td>
                        <span className={`milestone-pill ${milestone.reached ? "is-reached" : milestone.etaDays !== null ? "is-projected" : ""}`}>
                          {milestone.reached ? "REACHED" : milestone.etaDays !== null ? "PROJECTED" : "> 10 YR"}
                        </span>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </section>

          <section className="maturity-cohort-card" aria-label="Youngest maturing subnets in network">
            <div className="maturity-table-head">
              <div>
                <span>YOUNGEST SLOTS IN LOADED NETWORK</span>
                <h3>Click a young or for-sale subnet to inspect its root_prop maturity curve</h3>
              </div>
              <small>Sorted by highest root_prop (includes emission-disabled / startup slots) · Finney mature baseline {(networkMatureRootProp * 100).toFixed(1)}%</small>
            </div>
            <div className="maturity-cohort-grid">
              {youngestCohortRows.map(({ subnet, status, disabled, targetEtaDays }) => (
                <button
                  type="button"
                  key={subnet.netuid}
                  className={`cohort-chip ${subnet.netuid === selectedSubnet.netuid ? "is-selected" : ""}`}
                  onClick={() => selectSubnet(subnet.netuid)}
                >
                  <span>
                    SN{subnet.netuid} · {subnet.name}
                    {disabled && <em>{status === "startup" ? "Startup" : "Off"}</em>}
                  </span>
                  <b>{(subnet.rootProportion * 100).toFixed(1)}% root_prop</b>
                  <small>{(subnet.totalAlpha / 1_000_000).toFixed(2)}M α · ETA {formatMaturityEta(targetEtaDays)}</small>
                </button>
              ))}
            </div>
          </section>
        </section>
      )}

      {activeTab === "surfaces" && (
        <div id="panel-surfaces" role="tabpanel" aria-labelledby="tab-surfaces">
      <section className={`selector-band is-secondary-selector flow-gate-band ${effectiveFlowGateEnabled ? "is-flow-active" : ""}`} aria-label="Network theta gate and V509 flow gate visualization">
        <div className="gate-top-row">
          <div>
            <span>NETWORK THETA GATE &amp; V509 FLOW GATE · VISUALIZATION <em className="ownership-tag is-chain">Chain-controlled</em></span>
            <p id="gate-description">Applies to every subnet and both emission surfaces. The price midpoint stays fixed as scenario sliders move.</p>
            <p role="status">{effectiveGateRank === 0
              ? effectiveFlowGateEnabled
                ? "Price gate off · matured EMA demand passes 100% into the V509 flow gate preview."
                : "Price gate off · EMA demand passes 100% (live Finney Flow Gate is off)."
              : `Rank ${effectiveGateRank} midpoint · θ ${(gateBar * 100).toFixed(3)}% of ${activeMaturityLambda > 0 || activeLiquidityKTao > 0 ? "effective " : ""}EMA demand (v505+; pre-v505 used burn-adjusted demand).`}</p>
            <p>Controlled by the chain (governance/root) — subnet owners cannot change the price or flow gates. Changing settings here is purely for visualisation (Finney currently runs rank {defaultGateRank}, compiled default 32, with <code>FlowGateEnabled = {String(liveChainFlowGateEnabled)}</code>{liveChainFlowGateEnabled ? ` · T = ${liveChainFlowGateTemperature}` : " — auto-switches to Live V600 Gated Flow once enabled on-chain"}).</p>
          </div>
          <label>
            <span className="sr-only">Theta gate rank</span>
            <select value={effectiveGateRank} aria-describedby="gate-description"
              onChange={(event) => {
                setGateRank(Number(event.target.value));
                clearTaoShareScenario();
              }}>
              <option value={0}>Price gate off</option>
              {Array.from({ length: availableGateRanks }, (_, index) => index + 1).map((rank) => (
                <option value={rank} key={rank}>Rank {rank}{rank === defaultGateRank ? " · Finney default" : ""}</option>
              ))}
            </select>
          </label>
        </div>

        <div className="v509-flow-bar">
          <div className="v509-flow-head">
            <div className="v509-toggle">
              {flowGateMode === "buyback-override" ? (
                <><strong>V600 Flow Gate · Active via Tab 05 Buyback &amp; Burn (+{compactTao(buybackAmountTao)} / {compactUnsignedUsd(buybackAmountTao * taoUsdRate)})</strong> (<code>FlowGateEnabled = true</code> · <code>T = {flowGateTemperature}</code> · <code>λ = {maturityLambda.toFixed(maturityLambda % 1 === 0 ? 0 : 2)}</code> · <code>K = {liquidityKTao.toLocaleString()} τ</code>)</>
              ) : flowGateMode === "live-flow-gate" ? (
                <><strong>Live Finney · V600 Gated Flow</strong> (<code>FlowGateEnabled = true</code> · <code>T = {activeFlowGateTemperature}</code> · <code>λ = {activeMaturityLambda.toFixed(activeMaturityLambda % 1 === 0 ? 0 : 2)}</code> · <code>K = {activeLiquidityKTao.toLocaleString()} τ</code>{hasCustomFlowParams ? " · custom scenario" : ""})</>
              ) : flowGateMode === "preview-flow-gate" ? (
                <><strong>V600 Flow Gate · Preview</strong> (<code>FlowGateEnabled = true</code> · <code>T = {flowGateTemperature}</code> · <code>λ = {maturityLambda.toFixed(maturityLambda % 1 === 0 ? 0 : 2)}</code> · <code>K = {liquidityKTao.toLocaleString()} τ</code>)</>
              ) : flowGateMode === "compare-price-gate" ? (
                <><strong>Compare · Price Gate only</strong> (<code>FlowGateEnabled = false</code> · live Finney runs <code>true</code> · <code>λ = {liveChainMaturityLambda.toFixed(liveChainMaturityLambda % 1 === 0 ? 0 : 2)}</code> · <code>K = {liveChainLiquidityKTao.toLocaleString()} τ</code>)</>
              ) : (
                <><strong>Live Finney · Price Gate only</strong> (<code>FlowGateEnabled = false</code> · <code>λ = {liveChainMaturityLambda.toFixed(liveChainMaturityLambda % 1 === 0 ? 0 : 2)}</code> · <code>K = {liveChainLiquidityKTao.toLocaleString()} τ</code>)</>
              )}
            </div>
            <div className="v509-preset-actions">
              <div className="v509-mode-switch" role="group" aria-label="Emission gate mode">
                {liveChainFlowGateEnabled ? (
                  <>
                    <button
                      type="button"
                      className={`v509-mode-btn ${effectiveFlowGateEnabled ? "is-active" : ""}`}
                      aria-pressed={effectiveFlowGateEnabled}
                      onClick={() => {
                        setFlowGateOverride(null);
                        clearTaoShareScenario();
                      }}
                    >
                      Live (V600 Gated Flow)
                    </button>
                    <button
                      type="button"
                      className={`v509-mode-btn ${!effectiveFlowGateEnabled ? "is-active is-preview" : ""}`}
                      aria-pressed={!effectiveFlowGateEnabled}
                      onClick={() => {
                        setFlowGateOverride(false);
                        if (buybackActive) resetBuybackToZero();
                        else clearTaoShareScenario();
                      }}
                    >
                      Compare: Price Gate
                    </button>
                  </>
                ) : (
                  <>
                    <button
                      type="button"
                      className={`v509-mode-btn ${!effectiveFlowGateEnabled ? "is-active" : ""}`}
                      aria-pressed={!effectiveFlowGateEnabled}
                      onClick={() => {
                        setFlowGateOverride(null);
                        if (buybackActive) resetBuybackToZero();
                        else clearTaoShareScenario();
                      }}
                    >
                      Live (Price Gate)
                    </button>
                    <button
                      type="button"
                      className={`v509-mode-btn ${effectiveFlowGateEnabled ? "is-active is-preview" : ""}`}
                      aria-pressed={effectiveFlowGateEnabled}
                      onClick={() => {
                        setFlowGateOverride(true);
                        clearTaoShareScenario();
                      }}
                    >
                      Preview V600 Flow Gate
                    </button>
                  </>
                )}
              </div>
              {buybackActive && (
                <button
                  type="button"
                  className="price-preset-btn"
                  onClick={resetBuybackToZero}
                >
                  Reset Tab 05 (0 τ)
                </button>
              )}
              <button
                type="button"
                className="price-preset-btn"
                disabled={finneyFlowStatus === "loading"}
                onClick={() => void loadLiveFinneyFlow()}
              >
                {finneyFlowStatus === "loading"
                  ? "Syncing Finney…"
                  : finneyFlow
                    ? `Finney #${finneyFlow.blockNumber.toLocaleString()} ↻`
                    : "Sync live flow ↻"}
              </button>
              {effectiveFlowGateEnabled && !buybackActive && hasCustomFlowParams && (
                <button
                  type="button"
                  className="price-preset-btn"
                  onClick={resetFlowGateParams}
                >
                  Reset to live Finney (T={liveChainFlowGateTemperature}, λ={liveChainMaturityLambda}, K={liveChainLiquidityKTao >= 1000 ? `${liveChainLiquidityKTao / 1000}k` : liveChainLiquidityKTao})
                </button>
              )}
            </div>
          </div>

          <p className="v509-flow-summary">
            {flowGateMode === "buyback-override" ? (
              <>
                Tab 05 instantaneous buyback &amp; burn of <strong>+{compactTao(buybackAmountTao)}</strong> ({compactUnsignedUsd(buybackAmountTao * taoUsdRate)}) is active with V600 Flow Gate ON (<code>T = {flowGateTemperature}</code>, <code>λ = {maturityLambda.toFixed(2)}</code>, <code>K = {liquidityKTao.toLocaleString()} τ</code>, {flowRankMode === "v600-sqrt-pool" ? "V600 TAO÷√pool" : "V509 raw TAO"}) · SN{selectedSubnet.netuid} flow rank {noBuybackComparison?.flowRank !== null && noBuybackComparison?.flowRank !== undefined ? `#${noBuybackComparison.flowRank} → ` : ""}<strong>{gatePassInfo.flowRank !== null ? `#${gatePassInfo.flowRank}/${gatePassInfo.totalFlowRanked}` : "—"}</strong> · share {noBuybackComparison ? `${(noBuybackComparison.emissionShare * 100).toFixed(2)}% → ` : ""}<strong>{(derivedTaoShare * 100).toFixed(2)}%</strong> ({noBuybackComparison ? `${compactSignedTao(noBuybackComparison.deltaTotalTaoPerDay)}/d TAO` : ""}). Reset Tab 05 to <code>0 τ</code> to return to the unmodified baseline.
              </>
            ) : flowGateMode === "live-flow-gate" ? (
              <>
                Matches live Finney V600 Gated Flow: <code>wᵢ = p_effᵢ × price_gate × flow_gate</code> (<code>T = {activeFlowGateTemperature}</code>, <code>λ = {activeMaturityLambda.toFixed(activeMaturityLambda % 1 === 0 ? 0 : 2)}</code>, <code>K = {activeLiquidityKTao.toLocaleString()} τ</code>) · SN{selectedSubnet.netuid} {gatePassInfo.flowRank !== null ? <>ranks <strong>#{gatePassInfo.flowRank}/{gatePassInfo.totalFlowRanked}</strong></> : "is unranked"} (credited {compactSignedTao(gatePassInfo.creditedTao)}{finneyFlow ? `, live Finney #${finneyFlow.blockNumber.toLocaleString()}` : ", fallback"}) · Price-Only {(priceOnlyTaoShare * 100).toFixed(2)}% → live Gated Flow <strong>{(derivedTaoShare * 100).toFixed(2)}%</strong>{modeledEmissionRank !== undefined ? ` (Emission rank #${modeledEmissionRank})` : ""}.
              </>
            ) : flowGateMode === "preview-flow-gate" ? (
              <>
                Previewing post-activation 3-stage pipeline: <code>wᵢ = p_effᵢ × price_gate × flow_gate</code> (with v603 <code>K = {liquidityKTao.toLocaleString()} τ</code> pool-depth ramp) · SN{selectedSubnet.netuid} {gatePassInfo.flowRank !== null ? <>ranks <strong>#{gatePassInfo.flowRank}/{gatePassInfo.totalFlowRanked}</strong></> : "is unranked"} (credited {compactSignedTao(gatePassInfo.creditedTao)}{finneyFlow ? `, live Finney #${finneyFlow.blockNumber.toLocaleString()}` : gatePassInfo.flowFromReplay ? `, ${FLOW_REPLAY_CAPTURE} Finney #${FLOW_REPLAY_BLOCK.toLocaleString()}` : ", live"}) · live price-only {(priceOnlyTaoShare * 100).toFixed(2)}% → preview <strong>{(derivedTaoShare * 100).toFixed(2)}%</strong>. Forward-only accumulators since block {(finneyFlow?.flowStartBlock ?? 9_750_434).toLocaleString()} (60d decay / 30d maturity, v603 short-cover restoration, conviction locks, and Gamma revenue credit).
              </>
            ) : flowGateMode === "compare-price-gate" ? (
              <>
                Comparing against pre-Flow-Gate shares (<code>FlowGateEnabled = false</code>, while live Finney runs <code>FlowGateEnabled = true</code>): Stage 1 maturity (<code>λ = {liveChainMaturityLambda.toFixed(liveChainMaturityLambda % 1 === 0 ? 0 : 2)}</code>), pool-depth ramp (<code>K = {liveChainLiquidityKTao.toLocaleString()} τ</code>), and Stage 2 Price Gate yield <strong>{(derivedTaoShare * 100).toFixed(2)}%</strong> on SN{selectedSubnet.netuid} vs live V600 Gated Flow <strong>{(previewFlowTaoShare * 100).toFixed(2)}%</strong>.
              </>
            ) : (
              <>
                Matches live Finney v603–v604 &amp; TaoStats today: Stage 1 maturity discount (<code>λ = {liveChainMaturityLambda.toFixed(liveChainMaturityLambda % 1 === 0 ? 0 : 2)}</code>), Stage 1 pool-depth ramp (<code>K = {liveChainLiquidityKTao.toLocaleString()} τ</code>, SN{selectedSubnet.netuid} factor {(gatePassInfo.liquidityFactor * 100).toFixed(1)}%), and Stage 2 Price Gate are active while Stage 3 Flow Gate remains off (<code>FlowGateEnabled = false</code>). SN{selectedSubnet.netuid} live Price-Only share: <strong>{(derivedTaoShare * 100).toFixed(2)}%</strong>{modeledEmissionRank !== undefined ? ` (Emission rank #${modeledEmissionRank})` : ""} · V600 Gated Flow preview (T={flowGateTemperature}, λ={maturityLambda.toFixed(2)}, K={liquidityKTao.toLocaleString()} τ, flow rank {gatePassInfo.flowRank !== null ? `#${gatePassInfo.flowRank}/${gatePassInfo.totalFlowRanked}` : "—"}, credited {compactSignedTao(gatePassInfo.creditedTao)}): <strong>{(previewFlowTaoShare * 100).toFixed(2)}%</strong>.
              </>
            )}
          </p>

          {effectiveFlowGateEnabled && !buybackActive && <div id="v509-flow-controls" className="v509-flow-controls">
            <div className="v509-controls-grid">
              <div className="v509-control-cell">
                <div className="v509-control-top">
                  <span>Flow gate temperature (<code>T</code>)</span>
                  <strong>T = {flowGateTemperature.toFixed(flowGateTemperature % 1 === 0 ? 0 : 2)}</strong>
                </div>
                <input
                  type="range"
                  aria-label="Flow gate temperature T"
                  min={5}
                  max={100}
                  step={0.5}
                  value={flowGateTemperature}
                  onChange={(event) => {
                    setFlowGateTempOverride(Number(event.target.value));
                    clearTaoShareScenario();
                  }}
                />
                <div className="v509-mini-presets">
                  {[9.07, 24.59, 50].map((temp) => (
                    <button
                      key={temp}
                      type="button"
                      className={`price-preset-btn ${Math.abs(flowGateTemperature - temp) < 0.05 ? "is-active" : ""}`}
                      onClick={() => {
                        setFlowGateTempOverride(temp);
                        clearTaoShareScenario();
                      }}
                    >
                      T = {temp}
                    </button>
                  ))}
                </div>
              </div>

              <div className="v509-control-cell">
                <div className="v509-control-top">
                  <span>Matured price discount (<code>λ</code>)</span>
                  <strong>{(maturityLambda).toFixed(2)} ({maturityLambdaPct.toFixed(0)}%)</strong>
                </div>
                <input
                  type="range"
                  aria-label="Flow price maturity lambda discount"
                  min={0}
                  max={100}
                  step={5}
                  value={maturityLambdaPct}
                  onChange={(event) => {
                    setMaturityLambdaPctOverride(Number(event.target.value));
                    clearTaoShareScenario();
                  }}
                />
                <div className="v509-mini-presets">
                  {[
                    { pct: 0, label: "λ = 0" },
                    { pct: 50, label: "λ = 0.5" },
                    { pct: 100, label: "λ = 1 (full)" },
                  ].map((preset) => (
                    <button
                      key={preset.pct}
                      type="button"
                      className={`price-preset-btn ${Math.abs(maturityLambdaPct - preset.pct) < 0.05 ? "is-active" : ""}`}
                      onClick={() => {
                        setMaturityLambdaPctOverride(preset.pct);
                        clearTaoShareScenario();
                      }}
                    >
                      {preset.label}
                    </button>
                  ))}
                </div>
              </div>

              <div className="v509-control-cell">
                <div className="v509-control-top">
                  <span title="FlowPriceLiquidityK (v603)">Pool-depth ramp (<code>K</code>)</span>
                  <strong>{liquidityKTao.toLocaleString()} τ ({(gatePassInfo.liquidityFactor * 100).toFixed(1)}%)</strong>
                </div>
                <input
                  type="range"
                  aria-label="FlowPriceLiquidityK pool-depth ramp in TAO"
                  min={0}
                  max={5000}
                  step={100}
                  value={Math.min(5000, liquidityKTao)}
                  onChange={(event) => {
                    setLiquidityKTaoOverride(Number(event.target.value));
                    clearTaoShareScenario();
                  }}
                />
                <div className="v509-mini-presets">
                  {[
                    { k: 0, label: "K = 0" },
                    { k: 1000, label: "1k (Finney)" },
                    { k: 2500, label: "2.5k" },
                    { k: 5000, label: "5k" },
                  ].map((preset) => (
                    <button
                      key={preset.k}
                      type="button"
                      className={`price-preset-btn ${liquidityKTao === preset.k ? "is-active" : ""}`}
                      onClick={() => {
                        setLiquidityKTaoOverride(preset.k);
                        clearTaoShareScenario();
                      }}
                    >
                      {preset.label}
                    </button>
                  ))}
                </div>
              </div>

              <div className="v509-control-cell">
                <div className="v509-control-top">
                  <span>Flow ranking formula</span>
                  <strong>{flowRankMode === "v600-sqrt-pool" ? "V600: TAO ÷ √pool" : "V509: raw TAO"}</strong>
                </div>
                <div className="v509-mini-presets" role="group" aria-label="Flow ranking formula">
                  <button
                    type="button"
                    className={`price-preset-btn ${flowRankMode === "v600-sqrt-pool" ? "is-active" : ""}`}
                    onClick={() => {
                      setFlowRankMode("v600-sqrt-pool");
                      setFlowRankOverride(null);
                      clearTaoShareScenario();
                    }}
                  >
                    V600 · TAO ÷ √pool
                  </button>
                  <button
                    type="button"
                    className={`price-preset-btn ${flowRankMode === "v509-raw-tao" ? "is-active" : ""}`}
                    onClick={() => {
                      setFlowRankMode("v509-raw-tao");
                      setFlowRankOverride(null);
                      clearTaoShareScenario();
                    }}
                  >
                    V509 · Raw credited TAO
                  </button>
                </div>
                <small>Higher pool reserve softens outflows under V600 (<code>credited ÷ √pool</code>); lower netuid breaks ties.</small>
              </div>

              <div className="v509-control-cell">
                <div className="v509-control-top">
                  <span>SN{selectedSubnet.netuid} scenario flow rank</span>
                  <strong>
                    {gatePassInfo.flowRank !== null ? `#${gatePassInfo.flowRank}` : "—"}
                    {flowRankOverride !== null && baselineFlowPassInfo.flowRank !== null && flowRankOverride !== baselineFlowPassInfo.flowRank
                      ? ` (ref #${baselineFlowPassInfo.flowRank})`
                      : ""}
                  </strong>
                </div>
                <input
                  type="range"
                  aria-label={`Hypothetical flow rank for subnet ${selectedSubnet.netuid}`}
                  min={1}
                  max={Math.max(1, gatePassInfo.totalFlowRanked)}
                  step={1}
                  value={gatePassInfo.flowRank ?? 1}
                  disabled={gatePassInfo.flowRank === null}
                  onChange={(event) => {
                    setFlowRankOverride(Number(event.target.value));
                    clearTaoShareScenario();
                  }}
                />
                <div className="v509-mini-presets">
                  <button
                    type="button"
                    disabled={gatePassInfo.flowRank === null}
                    className="price-preset-btn"
                    onClick={() => { setFlowRankOverride(1); clearTaoShareScenario(); }}
                  >
                    #1
                  </button>
                  <button
                    type="button"
                    disabled={gatePassInfo.flowRank === null}
                    className="price-preset-btn"
                    onClick={() => { setFlowRankOverride(Math.min(flowMidpoint, Math.max(1, gatePassInfo.totalFlowRanked))); clearTaoShareScenario(); }}
                  >
                    #{flowMidpoint} (50%)
                  </button>
                  {flowRankOverride !== null && (
                    <button
                      type="button"
                      className="price-preset-btn"
                      onClick={() => { setFlowRankOverride(null); clearTaoShareScenario(); }}
                    >
                      Reset rank
                    </button>
                  )}
                </div>
              </div>

              {maturityLambda > 0 && (
                <div className="v509-control-cell">
                  <div className="v509-control-top">
                    <span>SN{selectedSubnet.netuid} pending pool TAO</span>
                    <strong>{(gatePassInfo.pendingFraction * 100).toFixed(1)}%</strong>
                  </div>
                  <input
                    type="range"
                    aria-label={`Hypothetical pending pool fraction for subnet ${selectedSubnet.netuid}`}
                    min={0}
                    max={100}
                    step={1}
                    value={Math.round(gatePassInfo.pendingFraction * 100)}
                    onChange={(event) => {
                      setPendingPctOverride(Number(event.target.value));
                      clearTaoShareScenario();
                    }}
                  />
                  <div className="v509-mini-presets">
                    <small>Discounts EMA by {(maturityLambda * gatePassInfo.pendingFraction * 100).toFixed(1)}%</small>
                    {pendingPctOverride !== null && (
                      <button
                        type="button"
                        className="price-preset-btn"
                        onClick={() => { setPendingPctOverride(null); clearTaoShareScenario(); }}
                      >
                        Reset pending
                      </button>
                    )}
                  </div>
                </div>
              )}
            </div>

            <div className="v509-readout-strip">
              <article>
                <span>STAGE-1 EFFECTIVE PRICE</span>
                <b>{gatePassInfo.maturedPrice.toFixed(6)} τ</b>
                <small>Moving {selectedSubnet.emaPrice.toFixed(6)} · {(gatePassInfo.pendingFraction * 100).toFixed(1)}% pending · depth {(gatePassInfo.liquidityFactor * 100).toFixed(1)}%</small>
              </article>
              <article>
                <span>PRICE GATE (RANK {effectiveGateRank || "OFF"})</span>
                <b>{(gatePassInfo.priceGatePassThrough * 100).toFixed(2)}%</b>
                <small>θ = {(gateBar * 100).toFixed(3)}% · dᵢ = {(gatePassInfo.demandShare * 100).toFixed(3)}%</small>
              </article>
              <article>
                <span>FLOW GATE (T = {flowGateTemperature})</span>
                <b>{(gatePassInfo.flowGatePassThrough * 100).toFixed(2)}%</b>
                <small>{gatePassInfo.flowRank !== null ? `Rank #${gatePassInfo.flowRank} of ${gatePassInfo.totalFlowRanked} · score ${gatePassInfo.rankingScore.toFixed(2)}` : "No flow rank"}</small>
              </article>
              <article>
                <span>{flowGateMode === "live-flow-gate" ? "PRICE-ONLY → LIVE V600" : "PRICE-ONLY → V600 PREVIEW"}</span>
                <b className={derivedTaoShare >= priceOnlyTaoShare ? "is-pos" : "is-neg"}>
                  {(priceOnlyTaoShare * 100).toFixed(2)}% → {(derivedTaoShare * 100).toFixed(2)}%
                </b>
                <small>{modeledEmissionRank !== undefined ? `Emission rank #${modeledEmissionRank} · ` : ""}{compactSignedTao((derivedTaoShare - priceOnlyTaoShare) * BLOCK_EMISSION_TAO * BLOCKS_PER_DAY)}/d Δ TAO inflow</small>
              </article>
            </div>
          </div>}
        </div>
      </section>

      <section className="split-scenario" aria-label="Emission weight split modeler">
        <div className="split-head">
          <label className="price-toggle">
            <input
              type="checkbox"
              checked={splitEnabled}
              aria-controls="split-scenario-controls"
              onChange={(event) => {
                setSplitEnabled(event.target.checked);
                if (event.target.checked) {
                  setLockedSlots([]);
                  setCustomWeights(referenceWeights);
                }
              }}
            />
            Model emission weight split (owner / validator / miner / burn / recycle / gamma)
            <em className="ownership-tag is-owner">Subnet owner controlled</em>
          </label>
          <span className="split-summary">
            Owner {(activeWeights.owner * 100).toFixed(1)}% · Vali {(activeWeights.validator * 100).toFixed(1)}% (
            <strong className="split-summary-root">Root {(splitValidation.rootShare * 100).toFixed(2)}% fixed</strong>
            {" + "}
            <strong className={`split-summary-alpha ${alphaValiSqueezed ? "is-squeezed" : ""}`}>Alpha {(splitValidation.alphaValidatorShare * 100).toFixed(2)}%</strong>
            ) · Miner {(activeWeights.miner * 100).toFixed(1)}%
            {(activeWeights.burn + activeWeights.recycle) > 0.0005 && ` · Burn/Recycle ${((activeWeights.burn + activeWeights.recycle) * 100).toFixed(1)}%`}
            {activeWeights.gamma > 0.0005 && ` · Gamma ${(activeWeights.gamma * 100).toFixed(1)}%`}
          </span>
        </div>
        <p>
          Directly settable by the subnet owner on-chain (adjustable every 360 blocks since v494) away from the historical 18 / 41 / 41 alpha split. Release 505 lifted the pre-v505 33% miner floor and 33% combined burn+recycle cap, so non-mining teams can route miner emission down to 0% while owner (≤ 33%) and validator (≤ 50%, &gt; root baseline) bounds stay enforced.{" "}
          <strong>Root&apos;s validator carve-out ({(splitValidation.rootShare * 100).toFixed(2)}% = 0.41 × root_prop) is fixed off the top — lowering the Validator slot only cuts Alpha Validators, never Root.</strong>{" "}
          Outgoing Gamma emission is auto-sold by the chain on this subnet&apos;s AMM at epoch to buy &amp; burn target-subnet alpha. Lock any slot(s) to hold them fixed while dialing paired values.
        </p>

        <div
          className="split-bar"
          role="img"
          aria-label={`Emission split: Owner ${(activeWeights.owner * 100).toFixed(1)}%, Root validator ${(splitValidation.rootShare * 100).toFixed(2)}% (fixed off the top), Alpha validator ${(splitValidation.alphaValidatorShare * 100).toFixed(2)}%, Miner ${(activeWeights.miner * 100).toFixed(1)}%, Burn and recycle ${((activeWeights.burn + activeWeights.recycle) * 100).toFixed(1)}%${activeWeights.gamma > 0 ? `, Gamma ${(activeWeights.gamma * 100).toFixed(1)}%` : ""}`}
        >
          <span className="split-seg split-owner" style={{ width: `${activeWeights.owner * 100}%` }} />
          <span className="split-seg split-root" style={{ width: `${splitValidation.rootShare * 100}%` }} />
          <span className="split-seg split-alpha-val" style={{ width: `${splitValidation.alphaValidatorShare * 100}%` }} />
          <span className="split-seg split-miner" style={{ width: `${activeWeights.miner * 100}%` }} />
          <span className="split-seg split-burn" style={{ width: `${(activeWeights.burn + activeWeights.recycle) * 100}%` }} />
          {activeWeights.gamma > 0 && <span className="split-seg split-gamma" style={{ width: `${activeWeights.gamma * 100}%` }} />}
        </div>

        <div className="split-legend" aria-hidden="true">
          <span><i className="split-owner" />Owner {(activeWeights.owner * 100).toFixed(1)}%</span>
          <span className="split-legend-root"><i className="split-root" />Vali/Root {(splitValidation.rootShare * 100).toFixed(2)}% (fixed)</span>
          <span><i className="split-alpha-val" />Vali/Alpha {(splitValidation.alphaValidatorShare * 100).toFixed(2)}% (slider)</span>
          <span><i className="split-miner" />Miner {(activeWeights.miner * 100).toFixed(1)}%</span>
          <span><i className="split-burn" />Burn+Recycle {((activeWeights.burn + activeWeights.recycle) * 100).toFixed(1)}%</span>
          {activeWeights.gamma > 0 && <span><i className="split-gamma" />Gamma {(activeWeights.gamma * 100).toFixed(1)}%</span>}
        </div>

        {splitEnabled && <div id="split-scenario-controls" className="split-controls">
          <div className="split-toolbar">
            <div className="split-presets" role="group" aria-label="Emission split presets">
              <button type="button" className="price-reset" onClick={() => applySplitPreset("reference")}>Reference split</button>
              <button type="button" className="price-reset" onClick={() => applySplitPreset("historical")}>Historical 18 / 41 / 41</button>
              <button type="button" className="price-reset" onClick={() => applySplitPreset("min-miner")}>0% miner (v505)</button>
              <button type="button" className="price-reset" onClick={() => applySplitPreset("max-burn")}>Max burn (v505)</button>
              <button type="button" className="price-reset" onClick={() => applySplitPreset("gamma-10")}>10% Gamma</button>
              {lockedSlots.length > 0 && (
                <button type="button" className="price-reset" onClick={() => setLockedSlots([])}>Unlock all ({lockedSlots.length})</button>
              )}
            </div>
            <label className="split-leased-toggle">
              <input
                type="checkbox"
                checked={leasedSubnet}
                onChange={(event) => toggleLeasedSubnet(event.target.checked)}
              />
              Leased subnet (owner ≥ 18%)
            </label>
          </div>

          <div className="split-sliders">
            <SplitSlotControl
              label="Miner slot"
              valuePercent={activeWeights.miner * 100}
              minPercent={Number((splitBounds.miner.min * 100).toFixed(1))}
              maxPercent={Number((splitBounds.miner.max * 100).toFixed(1))}
              ruleText={`v505: 0.0%–${(splitBounds.miner.max * 100).toFixed(1)}% (pre-v505 33% floor lifted)`}
              locked={lockedSlots.includes("miner")}
              onToggleLock={() => toggleSlotLock("miner")}
              onChange={(percent) => updateSplitSlot("miner", percent)}
            />

            <SplitSlotControl
              label="Validator slot"
              valuePercent={activeWeights.validator * 100}
              minPercent={Number((splitBounds.validator.min * 100).toFixed(1))}
              maxPercent={Number((splitBounds.validator.max * 100).toFixed(1))}
              ruleText={`Root's ${(splitBounds.rootBaselineShare * 100).toFixed(2)}% (0.41 × root_prop) is fixed off the top (≤ 50.0% cap). Lowering this slider only cuts Alpha Validators — never Root.`}
              detail={(
                <div className="split-val-breakdown" aria-label={`Validator slot split: ${(splitValidation.rootShare * 100).toFixed(2)}% fixed to Root, ${(splitValidation.alphaValidatorShare * 100).toFixed(2)}% to Alpha validators`}>
                  <div className="split-val-meter" aria-hidden="true">
                    <span className="split-val-meter-root split-root" style={{ width: `${validatorRootMeterPct}%` }} />
                    <span className="split-val-meter-alpha split-alpha-val" style={{ width: `${validatorAlphaMeterPct}%` }} />
                  </div>
                  <div className="split-val-pills">
                    <span className="split-val-pill is-root">
                      <i className="split-root" />
                      Root fixed: {(splitValidation.rootShare * 100).toFixed(2)}%
                    </span>
                    <span className={`split-val-pill is-alpha ${alphaValiSqueezed ? "is-squeezed" : ""}`}>
                      <i className="split-alpha-val" />
                      Alpha Vali: {(splitValidation.alphaValidatorShare * 100).toFixed(2)}%
                    </span>
                  </div>
                  {alphaValiSqueezed && (
                    <div className="split-val-warn" role="note">
                      Low Alpha Vali slice ({(splitValidation.alphaValidatorShare * 100).toFixed(2)}%) — Root&apos;s {(splitValidation.rootShare * 100).toFixed(2)}% stays fixed off the top; lowering Validator only cuts Alpha staking APY, never Root.
                    </div>
                  )}
                </div>
              )}
              locked={lockedSlots.includes("validator")}
              onToggleLock={() => toggleSlotLock("validator")}
              onChange={(percent) => updateSplitSlot("validator", percent)}
            />

            <SplitSlotControl
              label="Owner slot"
              valuePercent={activeWeights.owner * 100}
              minPercent={Number((splitBounds.owner.min * 100).toFixed(1))}
              maxPercent={Number((splitBounds.owner.max * 100).toFixed(1))}
              ruleText={`Chain rule: ${leasedSubnet ? "18.0%–33.0% (leased floor)" : "0.0%–33.0% cap (0 disables owner cut)"}`}
              locked={lockedSlots.includes("owner")}
              onToggleLock={() => toggleSlotLock("owner")}
              onChange={(percent) => updateSplitSlot("owner", percent)}
            />

            <SplitSlotControl
              label="Alpha burn slot"
              valuePercent={activeWeights.burn * 100}
              minPercent={0}
              maxPercent={Number((splitBounds.burn.combinedMax * 100).toFixed(1))}
              ruleText={`v505: up to ${(splitBounds.burn.combinedMax * 100).toFixed(1)}% (pre-v505 33% cap lifted) · destroyed (stays in alpha issuance)`}
              locked={lockedSlots.includes("burn")}
              onToggleLock={() => toggleSlotLock("burn")}
              onChange={(percent) => updateSplitSlot("burn", percent)}
            />

            <SplitSlotControl
              label="Alpha recycle slot"
              valuePercent={activeWeights.recycle * 100}
              minPercent={0}
              maxPercent={Number((splitBounds.recycle.combinedMax * 100).toFixed(1))}
              ruleText={`v505: up to ${(splitBounds.recycle.combinedMax * 100).toFixed(1)}% (pre-v505 33% cap lifted) · removed from alpha issuance (slows halving)`}
              locked={lockedSlots.includes("recycle")}
              onToggleLock={() => toggleSlotLock("recycle")}
              onChange={(percent) => updateSplitSlot("recycle", percent)}
            />

            <SplitSlotControl
              label="Gamma emission slot"
              valuePercent={activeWeights.gamma * 100}
              minPercent={0}
              maxPercent={Number((splitBounds.gamma.max * 100).toFixed(1))}
              ruleText={splitValidation.minGammaTargets > 1
                ? `Requires ≥ ${splitValidation.minGammaTargets} whitelisted targets (≤ 10.0% cap each) · chain auto-sells α at epoch`
                : `≤ 10.0% per target subnet (up to 16 targets) · chain auto-sells α on AMM at epoch to buy target Gamma`}
              locked={lockedSlots.includes("gamma")}
              onToggleLock={() => toggleSlotLock("gamma")}
              onChange={(percent) => updateSplitSlot("gamma", percent)}
            />
          </div>

          <p className="split-burn-note">
            Tip: click <strong>Lock</strong> on one or more slots (or type exact percentages) to trade off specific pairs without other slots drifting. Under Release 505, neither UID 0 miner burn nor the eTAO burn, recycle, or Gamma slots cut current-block price-neutral LP (<code>tao_in</code> / <code>α_in</code>) or TAO emission share (pre-v505, <code>1 − MinerBurned</code> scaled TAO shares). To shrink Root&apos;s fixed <code>0.41 × root_prop</code> carve-out over time, <code>root_prop</code> must decay via <code>alpha_issuance</code> growth — keep <code>recycle</code> at 0% and prefer <code>burn</code> to reduce sell pressure without starving Alpha stakers. Outgoing <code>gamma</code> stays counted in <code>alpha_issuance</code> and is auto-sold on this subnet&apos;s AMM at epoch to buy &amp; burn target-subnet alpha.
          </p>

          <div className={`split-status ${splitValidation.valid ? "is-valid" : "is-invalid"}`} role="status">
            <strong>{splitValidation.valid ? "CHAIN-VALID V505 SPLIT" : "CHAIN CAP VIOLATION"}</strong>
            <span>
              {splitValidation.valid
                ? `Sum ${(splitValidation.sum * 100).toFixed(1)}% · Burn+Recycle ${((activeWeights.burn + activeWeights.recycle) * 100).toFixed(1)}% (pre-v505 33% cap lifted) · Miner ${(activeWeights.miner * 100).toFixed(1)}% (pre-v505 33% floor lifted)${activeWeights.gamma > 0.0005 ? ` · Gamma ${(activeWeights.gamma * 100).toFixed(1)}% (${splitValidation.minGammaTargets > 1 ? `≥ ${splitValidation.minGammaTargets} targets` : "≤ 10% single-target cap"})` : ""} · Root baseline r = ${(splitValidation.rootBaselineShare * 100).toFixed(2)}%`
                : splitValidation.errors.join(" ")}
            </span>
          </div>

          <div className="split-impact-grid" aria-label="Effect of emission split change on subnet metrics">
            <article>
              <span>NET CHAIN-BUY PRESSURE / DAY</span>
              <b className={netBuyTaoPerDay >= 0 ? "is-pos" : "is-neg"}>{compactSignedTao(netBuyTaoPerDay)}</b>
              <small>Δ vs ref: {compactSignedTao(netBuyDeltaTaoPerDay)} ({compactUsd(netBuyDeltaUsdPerDay)})</small>
            </article>
            <article>
              <span>MINER / DAY (POST-BURN)</span>
              <b>{compactTao(activeSplitBreakdown.minerPostBurnTaoPerDay)}</b>
              <small>{(activeWeights.miner * 100).toFixed(1)}% · Δ {compactSignedTao(minerDeltaTaoPerDay)}</small>
            </article>
            <article>
              <span>GAMMA SELL / DAY (CHAIN-AUTO)</span>
              <b className={activeSplitBreakdown.gammaSlotTaoPerDay > 0 ? "is-gamma" : ""}>{compactLiquidationTao(activeSplitBreakdown.gammaSlotTaoPerDay)}</b>
              <small>{(activeWeights.gamma * 100).toFixed(1)}% ({compactLiquidationUsd(activeSplitBreakdown.gammaSlotUsdPerDay)}) · Δ {compactSignedTao(gammaDeltaTaoPerDay)}</small>
            </article>
            <article>
              <span>TOTAL MODELED SELL / DAY</span>
              <b>{compactLiquidationTao(activeSplitBreakdown.totalProtocolSellTaoPerDay)}</b>
              <small>Miner + Gamma ({compactLiquidationUsd(activeSplitBreakdown.totalProtocolSellUsdPerDay)}) · Δ {compactSignedTao(totalProtocolSellDeltaTaoPerDay)}</small>
            </article>
            <article>
              <span>OWNER / DAY</span>
              <b>{compactTao(activeSplitBreakdown.ownerTaoPerDay)}</b>
              <small>{(activeWeights.owner * 100).toFixed(1)}% · Δ {compactSignedTao(ownerDeltaTaoPerDay)}</small>
            </article>
            <article>
              <span>ALPHA VALIDATORS / DAY</span>
              <b className={alphaValiSqueezed ? "is-neg" : ""}>{compactTao(activeSplitBreakdown.alphaValidatorTaoPerDay)}</b>
              <small>{(splitValidation.alphaValidatorShare * 100).toFixed(2)}% (Vali − Root) · absorbs 100% of validator cuts · Δ {compactSignedTao(alphaValDeltaTaoPerDay)}</small>
            </article>
            <article className="is-fixed-root">
              <span>ROOT STAKERS / DAY <em className="split-fixed-pill">FIXED</em></span>
              <b>{compactTao(activeSplitBreakdown.rootStakerTaoPerDay)}</b>
              <small>{(splitValidation.rootShare * 100).toFixed(2)}% (0.41 × root_prop) · unchanged by validator slider (0 τ Δ)</small>
            </article>
            <article>
              <span>BURN + RECYCLE / DAY</span>
              <b>{compactTao(burnRecycleTaoPerDay)}</b>
              <small>{((activeWeights.burn + activeWeights.recycle) * 100).toFixed(1)}% · Δ {compactSignedTao(burnRecycleDeltaTaoPerDay)}</small>
            </article>
          </div>
        </div>}
      </section>

      <section className="model-shell buyback-shell" id="chain-buys">
        <div className="model-head">
          <div>
            <span className="section-index">01</span>
            <h2>Net chain-buy pressure</h2>
            <p>{incomingGammaBuyTaoPerDay > 0 && gammaShare > 0
              ? "Gross chain-buy TAO + incoming Gamma buys − 100% miner liquidation − outgoing Gamma sell · τ / day"
              : incomingGammaBuyTaoPerDay > 0
                ? "Gross chain-buy TAO + incoming peer Gamma buys − 100% miner-emission liquidation · τ / day"
                : gammaShare > 0
                  ? "Gross chain-buy TAO − 100% miner liquidation − chain-executed Gamma emission sell · τ / day"
                  : "Gross chain-buy TAO − 100% miner-emission liquidation · τ / day"}</p>
          </div>
          <div className="cap-badge-group">
            {buybackActive && (
              <span className="cap-badge is-tab5-active">
                TAB 05: +{compactTao(buybackAmountTao)} BURN
              </span>
            )}
            <div className={`cap-badge ${emissionsCurrentlyOff ? "" : netBuyTaoPerBlock > 0 ? "is-buying" : netBuyTaoPerBlock < 0 ? "is-selling" : ""}`}>
              {emissionsCurrentlyOff
                ? "EMISSIONS DISABLED"
                : netBuyTaoPerBlock > 0 ? "NET BUY PRESSURE" : netBuyTaoPerBlock < 0 ? "NET SELL PRESSURE" : "BALANCED"}
            </div>
          </div>
        </div>
        {buybackActive && noBuybackComparison && (
          <div className="model-clarifier is-buyback-active" role="status" aria-live="polite">
            <strong>TAB 05 BUYBACK &amp; BURN ACTIVE</strong>
            <span>
              Values below reflect an instantaneous <strong>+{compactTao(buybackAmountTao)} ({compactUnsignedUsd(buybackAmountTao * taoUsdRate)})</strong> owner buyback &amp; burn from Tab 05 with V509 Flow Gate ON (Rank {noBuybackComparison.flowRank !== null ? `#${noBuybackComparison.flowRank}` : "—"} → {gatePassInfo.flowRank !== null ? `#${gatePassInfo.flowRank}` : "—"} · TAO emission {compactSignedTao(noBuybackComparison.deltaTotalTaoPerDay)}/d · Net pressure {compactSignedTao(noBuybackComparison.deltaNetBuyTaoPerDay)}/d / {compactUsd(noBuybackComparison.deltaNetBuyUsdPerDay)}/d vs 0 τ burn).{" "}
              {buybackPriceMode === "amm-and-ema"
                ? priceEnabled && validTargetPrice
                  ? <>Spot α price uses your manual Target Alpha Price override ({selectedSubnet.spotPrice.toFixed(5)} τ); EMA remains Day-0 (on-chain EMA converges gradually over weeks).</>
                  : <><strong>AMM spot lifted</strong> ({noBuybackComparison.preSpotPrice.toFixed(5)} → {selectedSubnet.spotPrice.toFixed(5)} τ, raising miner sell by {compactSignedTao(noBuybackComparison.deltaMinerLiqTaoPerDay)}/d &amp; LP cap), while <strong>EMA stays at Day-0</strong> ({selectedSubnet.emaPrice.toFixed(5)} τ — on-chain EMA converges gradually over weeks, not instantaneously).</>
                : <><strong>Spot &amp; EMA held fixed</strong> (Flow-Only mode — no AMM spot lift applied to miner sell or LP cap; switch Tab 05 to + AMM &amp; EMA Lift to include spontaneous spot impact).</>}
            </span>
            <div className="clarifier-actions">
              <button type="button" className="clarifier-btn" onClick={() => openWorkspaceTab("buyback")}>
                Edit in Tab 05 →
              </button>
              <button type="button" className="clarifier-btn is-reset" onClick={resetBuybackToZero}>
                Reset to 0 τ
              </button>
            </div>
          </div>
        )}
        <div className="workspace-grid">
          <IsometricSurface
            mode="pressure"
            subnets={scenarioSubnets}
            gateBar={gateBar}
            gateExponent={gateExponent}
            subnet={selectedSubnet}
            burn={burn}
            share={taoShare}
            derivedShare={derivedTaoShare}
            maxShare={maxShare}
            incomingGammaBuyTaoPerBlock={incomingGammaBuyTaoPerBlock}
          />
          <aside className="control-panel buyback-panel">
            <div className="control-title"><span>EMISSION ROUTING</span><b>01</b></div>
            <Slider
              label="Miner burn (UID 0)"
              value={burnPercent}
              display={`${burnPercent.toFixed(1)}%`}
              min={0}
              max={100}
              step={0.1}
              onChange={setBurnPercent}
              describedBy="linked-note-pressure"
            />
            <label className={`tao-override-toggle ${emissionsCurrentlyOff ? "is-disabled" : ""}`}>
              <input
                type="checkbox"
                checked={taoShareScenarioEnabled && !emissionsCurrentlyOff}
                disabled={emissionsCurrentlyOff}
                onChange={(event) => toggleTaoShareScenario(event.target.checked)}
              />
              Model hypothetical TAO emission jump
            </label>
            <Slider
              label={taoShareScenarioEnabled ? "TAO emission (hypothetical)" : "TAO emission (EMA-driven)"}
              value={sharePercent}
              display={emissionsCurrentlyOff ? "0.000% (off)" : `${sharePercent.toFixed(3)}%`}
              min={0}
              max={maxSharePercent}
              step={Math.max(0.001, maxSharePercent / 500)}
              onChange={setSharePercent}
              describedBy="linked-note-pressure"
              disabled={emissionsCurrentlyOff || !taoShareScenarioEnabled}
            />
            <p className="linked-note" id="linked-note-pressure"><i /> {emissionsCurrentlyOff
              ? "TAO emissions are currently disabled on this subnet (0% share). Toggle Preview if emissions were enabled above to explore live routing."
              : taoShareScenarioEnabled
                ? hasTaoShareOverride
                  ? `Hypothetical TAO jump active: ${sharePercent.toFixed(3)}% vs ${derivedSharePercent.toFixed(3)}% EMA-derived${impliedOverrideEma ? ` (implies ~${impliedOverrideEma.emaPrice.toFixed(4)} τ EMA${impliedOverrideEma.cappedByProtocol ? ", above 1.0 τ EMA cap" : ""})` : ""}. Miner burn cuts miner liquidation only (pre-v505 it cut TAO share).`
                  : `Hypothetical TAO emission unlocked — slide to test a TAO emission jump above or below the current ${derivedSharePercent.toFixed(3)}% EMA-derived share.`
                : buybackActive
                  ? `Affected by Tab 05 (+${compactTao(buybackAmountTao)} / ${compactUnsignedUsd(buybackAmountTao * taoUsdRate)} buyback & burn, V509 Flow #${gatePassInfo.flowRank ?? "—"}): TAO emission shifted to ${derivedSharePercent.toFixed(3)}%${noBuybackComparison ? ` (from ${(noBuybackComparison.emissionShare * 100).toFixed(3)}% at 0 τ burn)` : ""}. Reset Tab 05 to 0 τ to restore baseline.`
                  : `Decoupled (v505): miner burn cuts miner liquidation only — unlike pre-v505, burning on UID 0 no longer cuts TAO share. TAO emission stays locked to ${derivedSharePercent.toFixed(3)}% (${effectiveFlowGateEnabled ? `EMA + θ + V600 Flow #${gatePassInfo.flowRank ?? "—"} ${flowGateMode === "live-flow-gate" ? "live" : "preview"}` : "live EMA + θ price gate · Flow Gate off"}); check above to model a hypothetical TAO jump.`}</p>
            <div className="alpha-result chain-buy-result">
              <span>NET CHAIN-BUY PRESSURE / DAY</span>
              <div className={`chain-buy-result-values ${netBuyTaoPerDay >= 0 ? "positive" : "negative"}`}>
                <b>{compactSignedTao(netBuyTaoPerDay)}</b>
                <strong>{compactUsd(netBuyUsdPerDay)}</strong>
              </div>
              <small>{incomingGammaBuyTaoPerDay > 0 && gammaShare > 0
                ? `Gross chain buys + Gamma buys (+${compactTao(incomingGammaBuyTaoPerDay)}/d) − miner sell − Gamma sell (${compactTao(gammaSellTaoPerDay)}/d) · ${compactSignedFixedTao(netBuyTaoPerBlock)} / block`
                : incomingGammaBuyTaoPerDay > 0
                  ? `Gross chain buys + incoming Gamma buys (+${compactTao(incomingGammaBuyTaoPerDay)}/d) − 100% miner sell · ${compactSignedFixedTao(netBuyTaoPerBlock)} / block`
                  : gammaShare > 0
                    ? `Gross chain buys − miner sell − Gamma auto-sell (${compactTao(gammaSellTaoPerDay)}/d) · ${compactSignedFixedTao(netBuyTaoPerBlock)} / block`
                    : `Gross chain buys − 100% miner liquidation · ${compactSignedFixedTao(netBuyTaoPerBlock)} / block`}</small>
            </div>
            <div
              className="routing-meter"
              aria-label={`${((1 - chainBuyShare) * 100).toFixed(1)} percent of subnet TAO (${lpNetworkPct.toFixed(2)} percent of network) to liquidity pool and ${(chainBuyShare * 100).toFixed(1)} percent of subnet TAO (${chainBuyNetworkPct.toFixed(2)} percent of network) to chain buys`}
            >
              <span className="routing-lp" style={{ width: `${(1 - chainBuyShare) * 100}%` }} />
              <span className="routing-buy" style={{ width: `${chainBuyShare * 100}%` }} />
            </div>
            <div className="routing-labels" aria-hidden="true">
              <span>LP {((1 - chainBuyShare) * 100).toFixed(1)}% · {lpNetworkPct.toFixed(2)}% net</span>
              <span>CHAIN BUY {(chainBuyShare * 100).toFixed(1)}% · {chainBuyNetworkPct.toFixed(2)}% net</span>
            </div>
            <div className="metric-pair">
              {buybackActive && noBuybackComparison && (
                <>
                  <div>
                    <span>TAB 05 BUYBACK Δ NET / DAY</span>
                    <b className={noBuybackComparison.deltaNetBuyTaoPerDay >= 0 ? "is-tab5-pos" : "is-tab5-neg"}>
                      {compactSignedTao(noBuybackComparison.deltaNetBuyTaoPerDay)} ({compactUsd(noBuybackComparison.deltaNetBuyUsdPerDay)})
                    </b>
                  </div>
                  <div>
                    <span>TAB 05 BUYBACK Δ TAO / DAY</span>
                    <b className={noBuybackComparison.deltaTotalTaoPerDay >= 0 ? "is-tab5-pos" : "is-tab5-neg"}>
                      {compactSignedTao(noBuybackComparison.deltaTotalTaoPerDay)}
                    </b>
                  </div>
                  {Math.abs(noBuybackComparison.deltaMinerLiqTaoPerDay) > 1e-4 && (
                    <div>
                      <span>TAB 05 AMM Δ MINER SELL / DAY</span>
                      <b className="is-tab5-neg">
                        {compactSignedTao(-noBuybackComparison.deltaMinerLiqTaoPerDay)}
                      </b>
                    </div>
                  )}
                </>
              )}
              <div><span>GROSS CHAIN BUY / DAY</span><b>{compactTao(chainBuyTaoPerDay)}</b></div>
              <div><span>MINER LIQUIDATION / DAY</span><b>{compactLiquidationTao(minerLiquidationTaoPerDay)}</b></div>
              <div><span>GROSS CHAIN BUY VALUE / DAY</span><b>{compactUnsignedUsd(chainBuyUsdPerDay)}</b></div>
              <div><span>MINER LIQUIDATION VALUE / DAY</span><b>{compactLiquidationUsd(minerUsd)}</b></div>
              <div>
                <span>INCOMING GAMMA BUYS / DAY</span>
                <b className={incomingGammaBuyTaoPerDay > 0 ? "is-gamma-buy" : ""}>
                  {incomingGammaBuyTaoPerDay > 0 ? `+${compactTao(incomingGammaBuyTaoPerDay)}` : compactTao(0)}
                </b>
              </div>
              {incomingGammaBuyTaoPerDay > 0 && (
                <div>
                  <span>INCOMING GAMMA VALUE / DAY</span>
                  <b className="is-gamma-buy">+{compactUnsignedUsd(incomingGammaBuyUsdPerDay)}</b>
                </div>
              )}
              <div><span>GAMMA EMISSION SELL / DAY</span><b>{compactLiquidationTao(gammaSellTaoPerDay)}</b></div>
              {gammaShare > 0 && <div><span>GAMMA SELL VALUE / DAY</span><b>{compactLiquidationUsd(gammaSellUsdPerDay)}</b></div>}
              {(incomingGammaBuyTaoPerDay > 0 || gammaSellTaoPerDay > 0) && (
                <div>
                  <span>NET GAMMA FLOW / DAY</span>
                  <b className={netGammaFlowTaoPerDay > 0 ? "is-gamma-buy" : ""}>
                    {compactSignedTao(netGammaFlowTaoPerDay)}
                  </b>
                </div>
              )}
              <div><span>MINER EMISSION SHARE</span><b>{(minerShare * 100).toFixed(1)}%</b></div>
              <div><span>GAMMA EMISSION SHARE</span><b>{(gammaShare * 100).toFixed(1)}%</b></div>
              <div><span>TOTAL TAO ALLOCATION / DAY</span><b>{compactTao(totalTaoPerDay)}</b></div>
              <div><span>PRICE-NEUTRAL LP TAO / DAY</span><b>{compactTao(liquidityTaoPerDay)}</b></div>
              <div><span>TOTAL ALPHA EMISSION / DAY</span><b>{compactTao(totalAlphaEmissionTaoPerDay)}</b></div>
              <div><span>TAO / BLOCK</span><b>{taoPerBlock.toFixed(5)} τ</b></div>
              <div><span>{priceEnabled && validTargetPrice && emaMode !== "fixed" ? "SCENARIO EMA PRICE" : "EMA PRICE"}</span><b>{selectedSubnet.emaPrice.toFixed(6)}</b></div>
            </div>
            <div className="gamma-inflow-box">
              <div className="gamma-inflow-head">
                <span>PEER GAMMA BUYS → SN{selectedSubnet.netuid}</span>
                {gammaSnapshot ? (
                  <button type="button" className="gamma-inflow-link" onClick={() => openWorkspaceTab("gamma")}>
                    Gamma Pool (04) →
                  </button>
                ) : snapshot ? (
                  <button
                    type="button"
                    className="gamma-inflow-link"
                    onClick={() => scheduleGammaSubnetsFetch()}
                    disabled={gammaStatus === "loading"}
                  >
                    {gammaStatus === "loading"
                      ? "Loading…"
                      : gammaStatus === "cooldown" && gammaReadyAtMs !== null
                        ? `Auto in ${gammaCooldownSeconds}s`
                        : "Load Gamma routes"}
                  </button>
                ) : (
                  <button type="button" className="gamma-inflow-link" onClick={openApiKeyDock}>
                    Connect key ↗
                  </button>
                )}
              </div>
              {gammaSnapshot ? (
                incomingGammaBuys.sources.length > 0 ? (
                  <>
                    <p className="gamma-inflow-copy">
                      {incomingGammaBuys.sources.length} peer subnet{incomingGammaBuys.sources.length === 1 ? "" : "s"} route protocol Gamma emissions into SN{selectedSubnet.netuid} — auto-buying &amp; burning SN{selectedSubnet.netuid} α for <strong>+{compactTao(incomingGammaBuyTaoPerDay)}/d</strong> (+{compactUnsignedUsd(incomingGammaBuyUsdPerDay)}/d) and crediting SN{selectedSubnet.netuid}&apos;s V509 Flow 100% immediately.
                    </p>
                    <div className="gamma-source-chips">
                      {incomingGammaBuys.sources.slice(0, 8).map((src) => (
                        <button
                          key={src.sourceNetuid}
                          type="button"
                          className="gamma-source-chip"
                          onClick={() => selectSubnet(src.sourceNetuid)}
                          title={`${src.sourceName}: ${(src.share * 100).toFixed(2)}% Gamma share → +${compactTao(src.taoPerDay)}/day`}
                        >
                          SN{src.sourceNetuid} · {(src.share * 100).toFixed(1)}% (+{compactTao(src.taoPerDay)}/d)
                        </button>
                      ))}
                      {incomingGammaBuys.sources.length > 8 && (
                        <button
                          type="button"
                          className="gamma-source-chip is-more"
                          onClick={() => openWorkspaceTab("gamma")}
                        >
                          +{incomingGammaBuys.sources.length - 8} more →
                        </button>
                      )}
                    </div>
                  </>
                ) : (
                  <p className="gamma-inflow-copy">
                    No active peer subnets currently allocate protocol Gamma emissions to SN{selectedSubnet.netuid}.
                  </p>
                )
              ) : snapshot ? (
                <p className="gamma-inflow-copy">
                  {gammaStatus === "loading"
                    ? "Loading network-wide peer Gamma emission routes (1 TaoStats call)…"
                    : gammaStatus === "cooldown" && gammaReadyAtMs !== null
                      ? `Queued peer Gamma emission routes automatically in ${gammaCooldownSeconds}s (respecting 5 req/min free tier).`
                      : gammaStatus === "error"
                        ? (gammaError || "Could not load peer Gamma emission routes.")
                        : "Load peer Gamma emission routes (1 call) to add protocol Gamma buys into Net Pressure."}
                </p>
              ) : (
                <p className="gamma-inflow-copy">
                  Connect a live TaoStats key to include peer subnets&apos; protocol Gamma emission buys (e.g. subnets routing Gamma into SN51 lium.io or SN53 engy).
                </p>
              )}
            </div>
            <button className="reset-scenario" type="button" onClick={resetScenario}>Reset burn &amp; TAO share ↗</button>
            <p className="cap-note">The LP portion is paired with newly minted α_in. Net pressure adds Gross Chain Buys{incomingGammaBuyTaoPerDay > 0 ? ` plus protocol-executed incoming Gamma buys (+${compactTao(incomingGammaBuyTaoPerDay)}/day from ${incomingGammaBuys.sources.length} peer subnet${incomingGammaBuys.sources.length === 1 ? "" : "s"})` : " plus any live incoming peer Gamma emission buys"} and subtracts 100% liquidation of post-burn miner alpha ({(minerShare * 100).toFixed(1)}% miner slot){gammaShare > 0 ? ` plus chain-executed outgoing Gamma emission sells (${(gammaShare * 100).toFixed(1)}% Gamma slot, ${compactLiquidationUsd(gammaSellUsdPerDay)}/day swapped to buy & burn target-subnet alpha at epoch)` : " and any chain-executed outgoing Gamma emission sell"} at spot, while ignoring owner and validator emission allocations.</p>
            <details className="lp-helper">
              <summary>Why LP TAO is fixed &amp; how owners reduce it</summary>
              <p>
                LP ceiling = <code>root_prop × α_rate × spot × 7,200</code> = <strong>{compactTao(lpMaturity.maxLpTaoPerDay)}/day</strong> (at {(selectedSubnet.rootProportion * 100).toFixed(2)}% root_prop, {(selectedSubnet.totalAlpha / 1_000_000).toFixed(2)}M α issued).
                {" "}
                {lpMaturity.isYoungSlot
                  ? <>Young slot disadvantage: at a mature {(lpMaturity.matureRootProportion * 100).toFixed(1)}% root_prop (~6.6M α), LP TAO would drop to <strong>{compactTao(lpMaturity.matureLpTaoPerDay)}/day</strong> and Gross Chain Buys would reach <strong>{compactTao(lpMaturity.matureChainBuyTaoPerDay)}/day</strong> ({compactSignedTao(lpMaturity.chainBuyGainTaoPerDay)}).</>
                  : <>Mature slot: LP TAO already sits near the mature floor; every extra TAO above {compactTao(lpMaturity.maxLpTaoPerDay)}/day routes 100% into Gross Chain Buys.</>}
              </p>
              <ul>
                <li><strong>Prefer <code>burn</code> over <code>recycle</code>:</strong> burned α stays in <code>alpha_issuance</code> so <code>root_prop</code> (and LP TAO) decays as fast as possible; recycled α slows that decay.</li>
                <li><strong>Miner burn (UID 0) no longer cuts TAO share (v505):</strong> unlike pre-v505, burning miner incentive cuts miner sell pressure while keeping full EMA-driven TAO inflow — LP absorbs the first {compactTao(lpMaturity.maxLpTaoPerDay)}/day and 100% above that becomes Gross Chain Buys.</li>
                <li><strong>Lower the <code>miner</code> slot all the way to 0% (v505):</strong> the pre-v505 33% miner floor is lifted, letting non-mining teams eliminate miner sell pressure directly in the emission weight vector without losing TAO share.</li>
                <li><strong>Watch outgoing &amp; incoming <code>gamma</code> emissions:</strong> outgoing Gamma stays in <code>alpha_issuance</code>, but is auto-sold by the chain on your AMM at epoch; incoming Gamma from peer subnets auto-buys &amp; burns your α on your AMM and credits your V509 Flow 100% immediately.</li>
              </ul>
            </details>
          </aside>
        </div>
      </section>

      <section className="model-shell alpha-shell" id="alpha-surface">
        <div className="model-head">
          <div>
            <span className="section-index">02</span>
            <h2>Alpha injection after cap</h2>
            <p>min(TAO allocation ÷ spot price, root proportion × alpha emission) · α / day</p>
          </div>
          <div className={`cap-badge ${emissionsCurrentlyOff ? "" : capped ? "is-capped" : ""}`}>
            {emissionsCurrentlyOff ? "EMISSIONS DISABLED" : capped ? "CAP BINDING" : "BELOW CAP"}
          </div>
        </div>
        <div className="workspace-grid">
          <IsometricSurface
            mode="alpha"
            subnets={scenarioSubnets}
            gateBar={gateBar}
            gateExponent={gateExponent}
            subnet={selectedSubnet}
            burn={burn}
            share={taoShare}
            derivedShare={derivedTaoShare}
            maxShare={maxShare}
          />
          <aside className="control-panel alpha-panel">
            <div className="control-title"><span>CAP READOUT</span><b>02</b></div>
            <div className="alpha-result">
              <span>α_IN AFTER CAP</span>
              <b>{compactAlpha(alphaAfterCap * BLOCKS_PER_DAY)}</b>
              <small>{alphaAfterCap.toFixed(5)} α / block</small>
            </div>
            <div className="cap-meter" aria-label={`${Math.min(100, (alphaBeforeCap / Math.max(alphaCap, 1e-9)) * 100).toFixed(0)} percent of alpha injection cap`}>
              <span style={{ width: `${Math.min(100, (alphaBeforeCap / Math.max(alphaCap, 1e-9)) * 100)}%` }} />
            </div>
            <div className="metric-pair">
              <div><span>PRICE-NEUTRAL TARGET</span><b>{alphaBeforeCap.toFixed(5)} α</b></div>
              <div><span>INJECTION CAP</span><b>{alphaCap.toFixed(5)} α</b></div>
              <div><span>{effectiveRootPropOverride !== null ? "HYPOTHETICAL ROOT PROP" : "ROOT PROPORTION"}</span><b>{(selectedSubnet.rootProportion * 100).toFixed(2)}%</b></div>
              <div><span>{priceEnabled && validTargetPrice ? "TARGET SPOT PRICE" : "SPOT PRICE"}</span><b>{selectedSubnet.spotPrice.toFixed(6)} τ/α</b></div>
            </div>
            <p className="cap-note">{capped ? "Excess TAO is routed to protocol buybacks rather than liquidity injection." : "TAO injection remains price-neutral because the root-proportion cap is not reached."}</p>
          </aside>
        </div>
      </section>

      <section className="method" id="method">
        <div className="method-intro">
          <span className="eyebrow">MODEL NOTES / 03</span>
          <h2>What the surfaces mean.</h2>
          <p>Each canvas is an isometric height mesh: miner burn and TAO emission form the floor, while elevation and colour carry the relative modeled result. The solid white line shows the v505 EMA-fixed TAO share across 0%–100% burn (the dashed curve shows the pre-v505 burn-cut path for comparison); the ring marks your current scenario.</p>
        </div>
        <div className="formula-grid">
          <article>
            <span>01 · DEMAND</span>
            <code>dᵢ = EMAᵢ / Σ EMA</code>
            <p>Each eligible subnet&apos;s moving price becomes its starting demand share.</p>
          </article>
          <article>
            <span>02 · GATES (V505–V604)</span>
            <code>wᵢ = p_eff · g_price · g_flow</code>
            <p>Live Finney automatically tracks on-chain Stage 1 effective EMA prices — maturity discount (<code>λ = {liveChainMaturityLambda.toFixed(liveChainMaturityLambda % 1 === 0 ? 0 : 2)}</code>) and the v603 pool-depth ramp <code>τ / (τ + K)</code> (<code>K = {liveChainLiquidityKTao.toLocaleString()} τ</code>) — plus the {effectiveGateRank === 0 ? "disabled price gate" : `fixed rank-${effectiveGateRank} Hill price gate`} and Stage 3 V600 credited-flow rank sigmoid <code>1 / (1 + exp((rank − {flowMidpoint}) / T))</code> (<code>FlowGateEnabled = {String(liveChainFlowGateEnabled)}</code>, live <code>T = {liveChainFlowGateTemperature}</code>, ranked by <code>credited_tao ÷ √pool</code>, forward-only from Finney block {(finneyFlow?.flowStartBlock ?? 9_750_434).toLocaleString()} with v603 short-cover restoration). Live mode promotes V600 Gated Flow automatically the block governance flips <code>FlowGateEnabled = true</code>. Pre-v505 scaled demand by (1 − MinerBurned).</p>
          </article>
          <article>
            <span>03 · NET PRESSURE</span>
            <code>tao_net = (tao_buy + γ_in) − (miner α + γ_out) × price</code>
            <p>Section one shows the protocol-enforced market-impact view: Gross Chain Buys plus live incoming peer Gamma emission buys (auto-bought &amp; burned on this AMM at epoch) minus 100% liquidation of post-burn miner α and any outgoing Gamma emission sell, while excluding owner and validator emission allocations.</p>
          </article>
          <article>
            <span>04 · ALPHA CAP</span>
            <code>α_in = min(tao_alloc / price, root_prop × α rate)</code>
            <p>The second surface shows the price-neutral injection after the protocol&apos;s root-proportion cap.</p>
          </article>
          <article>
            <span>05 · ROUTING SPLIT</span>
            <code>tao_alloc = tao_LP + tao_buy</code>
            <p>Price-neutral LP injection absorbs TAO up to the root-proportion cap; every TAO above that cap routes directly into protocol chain buys.</p>
          </article>
          <article>
            <span>06 · CONVICTION TAKEOVER</span>
            <code>conviction_hk &gt; 18% × eligible α</code>
            <p>In tab 03, once a subnet passes its 1-year age gate (2,629,800 blocks), a single hotkey accumulating &gt; 18% of eligible alpha in rolled conviction takes over subnet ownership.</p>
          </article>
        </div>
      </section>
        </div>
      )}

      <section className="provenance">
        <div>
          <span>MARKET SNAPSHOT</span>
          <b>{snapshot ? `TaoStats live · block ${snapshot.blockMin.toLocaleString()}–${snapshot.blockMax.toLocaleString()}` : `Bundled fallback · block ${FALLBACK_LIVE_BLOCK.toLocaleString()}`}</b>
          <small>{shortDate(snapshot?.capturedAt ?? FALLBACK_LIVE_CAPTURE)} · moving prices, burns, emission weights, eligibility, enablement and pools fetched together</small>
        </div>
        <div>
          <span>EMA + BURN BASELINE</span>
          <b>{snapshot ? "Same-request TaoStats inputs" : "Historical reference inputs"}</b>
          <small>{snapshot ? `${modelSubnets.length} eligible subnets · scenario overrides the selected burn and optional alpha price` : `${shortDate(FALLBACK_EMA_CAPTURE)} · connect a key to replace this fallback`}</small>
        </div>
        <div>
          <span>MODEL SOURCE</span>
          <b>Bittensor v505–v604 runtime formula · θ {(gateBar * 100).toFixed(3)}%</b>
          <small>0.5 τ / block · 12-second blocks · {effectiveGateRank === 0 ? "price gate off" : `rank-${effectiveGateRank} price midpoint`} · {flowGateMode === "live-flow-gate" ? `live V600 gated flow (FlowGateEnabled = true, T=${activeFlowGateTemperature}, λ=${activeMaturityLambda.toFixed(activeMaturityLambda % 1 === 0 ? 0 : 2)}, K=${activeLiquidityKTao.toLocaleString()} τ)` : flowGateMode === "preview-flow-gate" ? `V600 flow gate preview (T=${flowGateTemperature}, λ=${maturityLambda.toFixed(2)}, K=${liquidityKTao.toLocaleString()} τ)` : flowGateMode === "compare-price-gate" ? `compare price-gate only (live Finney FlowGateEnabled = true, λ=${liveChainMaturityLambda.toFixed(liveChainMaturityLambda % 1 === 0 ? 0 : 2)}, K=${liveChainLiquidityKTao.toLocaleString()} τ)` : `live price gate (FlowGateEnabled = false, λ = ${liveChainMaturityLambda.toFixed(liveChainMaturityLambda % 1 === 0 ? 0 : 2)}, K = ${liveChainLiquidityKTao.toLocaleString()} τ)`}{finneyFlow ? ` · live Finney flow #${finneyFlow.blockNumber.toLocaleString()}` : ` · fallback flow #${FLOW_REPLAY_BLOCK.toLocaleString()}`}</small>
        </div>
      </section>

      <footer>
        <a className="wordmark" href="#top">TENSOR<span>LENS</span></a>
        <p>Emission surfaces for exploration, not financial advice.</p>
        <div>
          <a href="https://www.bittensor.com/docs/concepts/emissions" target="_blank" rel="noreferrer">Bittensor docs ↗</a>
          <a href="https://mcp.taostats.io/" target="_blank" rel="noreferrer">TaoStats ↗</a>
        </div>
      </footer>

      <aside className={`api-key-dock ${apiDockOpen ? "is-open" : "is-collapsed"}`} aria-label="TaoStats API key">
        {apiDockOpen ? (
          <>
            <div className="api-key-title">
              <div><span className="pulse" /> TAOSTATS CONNECTION</div>
              <div className="api-key-title-right">
                <small>{snapshot ? "LIVE" : "LOCAL SESSION"}</small>
                <button
                  type="button"
                  className="api-dock-toggle"
                  onClick={() => setApiDockOpen(false)}
                  aria-expanded="true"
                  aria-controls="taostats-dock-body"
                  aria-label="Minimize TaoStats connection panel"
                >
                  Hide
                </button>
              </div>
            </div>
            <div id="taostats-dock-body">
              <label htmlFor="taostats-api-key">API key</label>
              <div className="api-key-input">
                <input
                  ref={apiKeyInputRef}
                  id="taostats-api-key"
                  type={showApiKey ? "text" : "password"}
                  value={apiKey}
                  onChange={(event) => {
                    setApiKey(event.target.value);
                    setApiKeyStatus("idle");
                    setApiKeyMessage("");
                    setSnapshotReadyAtMs(null);
                    setConvictionReadyAtMs(null);
                    setConvictionStatus("idle");
                  }}
                  placeholder="tao-••••••••:••••••••"
                  autoComplete="off"
                  spellCheck={false}
                />
                <button type="button" onClick={() => setShowApiKey((visible) => !visible)} aria-pressed={showApiKey}>
                  {showApiKey ? "Hide" : "Show"}
                </button>
              </div>
              <div className="api-key-actions">
                <p className={`api-key-status ${apiKeyStatus}`} aria-live="polite">
                  {apiKeyStatus === "loading" && "Loading live TaoStats feeds (5/5)…"}
                  {apiKeyStatus === "cooldown" && snapshotReadyAtMs !== null && `Rate-limit cooldown · snapshot in ${snapshotCooldownSeconds}s`}
                  {apiKeyStatus === "live" && snapshot && (
                    convictionStatus === "cooldown" && convictionReadyAtMs !== null
                      ? `Live · conviction locks in ${convictionCooldownSeconds}s`
                      : convictionStatus === "loading"
                        ? `Live · loading SN${convictionTargetNetuid ?? selectedSubnet.netuid} conviction…`
                        : `Live · blocks ${snapshot.blockMin.toLocaleString()}–${snapshot.blockMax.toLocaleString()}`
                  )}
                  {apiKeyStatus === "invalid" && (apiKeyMessage || "Key invalid or TaoStats unreachable")}
                  {apiKeyStatus === "idle" && (snapshot ? "Snapshot retained · reload to refresh" : "Held in memory only · 5 req/min aware")}
                </p>
                <button type="button" className="verify-key" onClick={() => void loadLiveSnapshot()} disabled={!apiKey.trim() || apiKeyStatus === "loading"}>
                  {apiKeyStatus === "cooldown" ? `Queued (${snapshotCooldownSeconds}s)` : snapshot ? "Refresh live" : "Load live"}
                </button>
              </div>
            </div>
          </>
        ) : (
          <button
            type="button"
            className="api-dock-pill"
            onClick={() => setApiDockOpen(true)}
            aria-expanded="false"
            aria-controls="taostats-dock-body"
          >
            <span className="api-dock-pill-left">
              <span className="pulse" />
              <span>TAOSTATS CONNECTION</span>
            </span>
            <small className={snapshot ? "is-live" : ""}>
              {apiKeyStatus === "loading"
                ? "LOADING…"
                : apiKeyStatus === "cooldown" && snapshotReadyAtMs !== null
                  ? `WAIT ${snapshotCooldownSeconds}s`
                  : snapshot && convictionStatus === "cooldown" && convictionReadyAtMs !== null
                    ? `LIVE · LOCKS ${convictionCooldownSeconds}s`
                    : snapshot
                      ? "LIVE · REFRESH"
                      : "CONNECT ↗"}
            </small>
          </button>
        )}
      </aside>
    </main>
  );
}
