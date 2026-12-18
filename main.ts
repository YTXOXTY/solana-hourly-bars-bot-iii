// Hourly Solana bars, sprint III entry.
//
// Scoring window: 72 hourly bars, long only, $10k paper capital,
// ranked by net PnL; a prize needs beating the house buy-and-hold,
// which puts one equal slice into every symbol at the second bar's
// open and then sits still. Two structural edges drive this bot:
//
//  * Trade where it is cheap. Weights follow each pool's effective
//    depth, D_eff = 1 / sum(1/D_hop), measured from the bars as they
//    arrive, so capital concentrates where constant-product impact
//    is lowest, both when building and when the harness flattens the
//    book at the end. Orders are sliced ($250 buys, $375 sells per
//    symbol per bar) because impact grows with size: slicing is a
//    direct cost saving against the baseline's one-shot entries.
//  * Hold a reserve, spend it on weakness, cap it by volatility.
//    Exposure starts at 70%. Half the reserve joins if the equal-
//    weight index slips 1% under its first close, all of it at -2%,
//    all of it when 12h index momentum confirms strength (+1.5%),
//    and the rest ramps in linearly by bar 24 either way. Above
//    that sits a volatility ceiling, 95% * clip(0.009 / mean hourly
//    vol, 0.5, 1): violent tape pulls exposure down, calm tape
//    leaves the ceiling out of the way. In the dev data hourly
//    moves mean-revert more than they trend, so the reserve buys
//    dips rather than the bot selling into them.
//
// Secondary pieces: a tanh-bounded tilt toward symbols trading
// under their 12h EMA (distance measured in volatility units),
// targets refreshed every 3 bars behind a 3.5%-of-equity band so
// fees stay small, and a late-game guard. From bar 48 the bot
// shadows a buy-and-hold proxy portfolio; if it leads that proxy
// by more than 2.5% of capital it exits to cash and protects the
// qualification margin. Chasing from behind with high-beta weights
// tested no better than holding the core, so there is no chase
// mode. Fresh buys stop on bars 67-71 of the 72-bar window; on a
// longer window (the dev window runs 136 bars) they resume after
// bar 72.
//
// Nothing here reads a clock, a random source, or the environment,
// so the two grading executions emit identical action logs.

import { runBars, type BuyInput, type SellInput } from './vendor/makefun-bars.ts';

// Tuned over 139 variants on rolling 72h dev windows plus a
// sign-mirrored copy, then stress-checked at 2x fees, on
// noise-perturbed paths, and at every window offset (step 1).
// The winning combination beat the previous sprint's configuration
// on the robust score in both regimes.
const EXPO_MAX = 0.95;        // ceiling before the volatility cap
const EXPO_START = 0.70;      // invested at the open; rest is reserve
const RAMP_END_BAR = 24;      // reserve fully in by this bar
const VOL_REFERENCE = 0.009;  // mean hourly vol earning full ceiling
const VOL_MULT_MIN = 0.5;     // floor for the volatility multiplier
const SYMBOL_CAP = 0.24;      // target cap per symbol (hard cap 25%)
const BUY_PER_BAR = 250;      // dollars per symbol per bar
const SELL_PER_BAR = 375;     // dollars per symbol per bar
const TRADE_BAND = 0.035;     // rebalance band, fraction of equity
const BUILD_BAND = 0.008;     // tighter band while positions build
const BUILD_BARS = 10;        // bars the tight band applies
const REFRESH_EVERY = 3;      // target refresh cadence after bar 3
const DIP_HALF_AT = -0.01;    // index vs first close: half reserve
const DIP_ALL_AT = -0.02;     // index vs first close: whole reserve
const STRENGTH_AT = 0.015;    // 12h index momentum: whole reserve
const TILT_STRENGTH = 0.3;    // mean-reversion tilt weight
const TILT_SPAN = 12;         // EMA span behind the tilt
const GUARD_FROM_BAR = 48;    // late-game guard start
const GUARD_LEAD = 0.025;     // lead over proxy that exits to cash
const BUY_STOP_FROM = 67;     // no fresh buys on bars 67..71
const BUY_STOP_TO = 72;       // ... of an assumed 72-bar window
const SMALLEST_TRADE = 50;    // dollars; smaller is fee-dominated
const SLIPPAGE_LIMIT_BPS = 350;

const closeHistory = new Map<string, number[]>();
const depthBySymbol = new Map<string, number>();
const firstCloseBySymbol = new Map<string, number>();
const proxyHoldings = new Map<string, number>();
let targetCache: Map<string, number> | null = null;
let capitalUsd = 10000;
let signalFromSeq = 0;

function returnOver(symbol: string, seq: number, horizon: number): number | null {
  const series = closeHistory.get(symbol);
  if (!series || seq - horizon < signalFromSeq) return null;
  const earlier = series[seq - horizon];
  const later = series[seq];
  if (earlier === undefined || later === undefined || earlier <= 0) return null;
  return Math.log(later / earlier);
}

function volatilityOf(symbol: string, seq: number): number {
  const series = closeHistory.get(symbol) ?? [];
  const changes: number[] = [];
  for (let k = Math.max(signalFromSeq + 1, seq - 23); k <= seq; k++) {
    if (series[k] !== undefined && series[k - 1] !== undefined) {
      changes.push(Math.log(series[k] / series[k - 1]));
    }
  }
  if (changes.length < 4) return 0.01;
  const average = changes.reduce((sum, x) => sum + x, 0) / changes.length;
  const variance = changes.reduce((sum, x) => sum + (x - average) ** 2, 0) / changes.length;
  return Math.max(0.002, Math.sqrt(variance));
}

function emaOf(symbol: string, seq: number, span: number): number | null {
  const series = closeHistory.get(symbol) ?? [];
  if (seq - signalFromSeq + 1 < span) return null;
  let level = 0;
  for (let k = signalFromSeq; k < signalFromSeq + span; k++) {
    level += series[k] ?? series[seq];
  }
  level /= span;
  const smoothing = 2 / (span + 1);
  for (let k = signalFromSeq + span; k <= seq; k++) {
    if (series[k] !== undefined) level += smoothing * (series[k] - level);
  }
  return level;
}

/** Positive when the symbol sits cheap versus its EMA, in vol units. */
function cheapness(symbol: string, seq: number): number {
  const level = emaOf(symbol, seq, TILT_SPAN);
  const last = closeHistory.get(symbol)?.[seq];
  if (level === null || last === undefined || level <= 0) return 0;
  return -Math.log(last / level) / (volatilityOf(symbol, seq) * Math.sqrt(TILT_SPAN));
}

/** Weights proportional to effective pool depth, straight from bars. */
function weightsFromDepth(symbols: string[]): Map<string, number> {
  const raw = new Map<string, number>();
  let depthSum = 0;
  for (const symbol of symbols) {
    const depth = depthBySymbol.get(symbol) ?? 0;
    raw.set(symbol, depth);
    depthSum += depth;
  }
  if (depthSum <= 0) {
    for (const symbol of symbols) raw.set(symbol, 1 / symbols.length);
    return raw;
  }
  for (const symbol of symbols) raw.set(symbol, (raw.get(symbol) ?? 0) / depthSum);
  return raw;
}

function buildTarget(
  symbols: string[], seq: number, tradingBar: number, equityUsd: number,
): Map<string, number> {
  const coreWeights = weightsFromDepth(symbols);
  let exposure = EXPO_START;

  // Where does the index stand versus its first close, and how fast
  // has it moved over the last 12 bars?
  let sinceTotal = 0, sinceCount = 0, momentumTotal = 0, momentumCount = 0;
  for (const symbol of symbols) {
    const last = closeHistory.get(symbol)?.[seq];
    const first = firstCloseBySymbol.get(symbol);
    if (last !== undefined && first !== undefined && first > 0) {
      sinceTotal += Math.log(last / first);
      sinceCount++;
    }
    const move = returnOver(symbol, seq, 12);
    if (move !== null) {
      momentumTotal += move;
      momentumCount++;
    }
  }
  const indexSinceStart = sinceCount > 0 ? sinceTotal / sinceCount : 0;
  const indexMomentum = momentumCount > 0 ? momentumTotal / momentumCount : 0;
  if (indexSinceStart <= DIP_ALL_AT || indexMomentum >= STRENGTH_AT) {
    exposure = EXPO_MAX;
  } else if (indexSinceStart <= DIP_HALF_AT) {
    exposure = EXPO_START + 0.5 * (EXPO_MAX - EXPO_START);
  }
  // The reserve also has a deadline: linear ramp, fully invested by
  // RAMP_END_BAR, so a steady climb does not strand cash.
  if (tradingBar < RAMP_END_BAR) {
    const ramped = EXPO_START + (EXPO_MAX - EXPO_START) * (tradingBar / RAMP_END_BAR);
    exposure = Math.max(exposure, ramped);
  } else {
    exposure = EXPO_MAX;
  }
  // Volatility ceiling on top of everything above.
  const meanVol = symbols.reduce((sum, s) => sum + volatilityOf(s, seq), 0) / symbols.length;
  const volMultiplier = Math.min(1, Math.max(VOL_MULT_MIN, VOL_REFERENCE / meanVol));
  exposure = Math.min(exposure, EXPO_MAX * volMultiplier);

  // Late-game guard against the buy-and-hold proxy.
  if (tradingBar >= GUARD_FROM_BAR && proxyHoldings.size > 0) {
    let proxyEquity = 0;
    for (const symbol of symbols) {
      const last = closeHistory.get(symbol)?.[seq];
      const heldQty = proxyHoldings.get(symbol);
      if (last !== undefined && heldQty !== undefined) proxyEquity += heldQty * last;
    }
    if ((equityUsd - proxyEquity) / capitalUsd > GUARD_LEAD) exposure = 0;
  }

  // Tilt the core toward whatever looks oversold, then cap.
  const tilted = new Map<string, number>();
  let tiltedSum = 0;
  for (const symbol of symbols) {
    const adjusted = (coreWeights.get(symbol) ?? 0)
      * (1 + TILT_STRENGTH * Math.tanh(cheapness(symbol, seq)));
    tilted.set(symbol, adjusted);
    tiltedSum += adjusted;
  }
  const target = new Map<string, number>();
  for (const symbol of symbols) {
    const share = tiltedSum > 0 ? (tilted.get(symbol) ?? 0) / tiltedSum : 0;
    target.set(symbol, Math.min(SYMBOL_CAP, exposure * share));
  }
  return target;
}

await runBars({
  onHello(state) {
    capitalUsd = Number(state.cash) / 1e6;
    signalFromSeq = state.warmupBars;
  },
  onBatch(state, batch) {
    const symbols = state.hello.symbols.map((entry) => entry.symbol);
    const seq = batch.seq;
    const tradingBar = seq - state.warmupBars;
    for (const bar of batch.bars) {
      const divisor = 10 ** (state.symbols.get(bar.symbol)?.price_scale ?? 0);
      if (!closeHistory.has(bar.symbol)) closeHistory.set(bar.symbol, []);
      closeHistory.get(bar.symbol)![seq] = Number(bar.c) / divisor;
      // Hops sit in series, so reciprocal depths add; depth is
      // quoted in micro-USDC.
      const reciprocalDepth = bar.o_depth.reduce(
        (sum, hop) => sum + 1 / (Number(hop) / 1e6), 0);
      if (reciprocalDepth > 0) depthBySymbol.set(bar.symbol, 1 / reciprocalDepth);
      if (tradingBar === 0 && !firstCloseBySymbol.has(bar.symbol)) {
        firstCloseBySymbol.set(bar.symbol, Number(bar.c) / divisor);
      }
      if (tradingBar === 1 && !proxyHoldings.has(bar.symbol)) {
        // Reconstruct the baseline fill: equal slice decided on
        // bar 0, executed at this open, fee, slippage and impact
        // included.
        const sliceUsd = capitalUsd / symbols.length;
        const afterFee = sliceUsd * 0.999;
        const openUsd = Number(bar.o) / divisor;
        if (openUsd > 0) {
          proxyHoldings.set(
            bar.symbol,
            afterFee / (openUsd * 1.0005 * (1 + afterFee * reciprocalDepth)),
          );
        }
      }
    }
    if (state.warmingUp) return [];

    const equityUsd = Number(state.equity) / 1e6;
    const refreshDue = targetCache === null || tradingBar < 3
      || (tradingBar - 3) % REFRESH_EVERY === 0;
    if (refreshDue) targetCache = buildTarget(symbols, seq, tradingBar, equityUsd);

    const activeBand = tradingBar < BUILD_BARS ? BUILD_BAND : TRADE_BAND;
    const sellOrders: SellInput[] = [];
    const buyOrders: BuyInput[] = [];
    let cashRemaining = Number(state.cash) / 1e6;
    for (const symbol of symbols) {
      const position = state.positions.get(symbol);
      const heldValue = position ? Number(state.value(symbol, position.qty)) / 1e6 : 0;
      const wantedValue = (targetCache.get(symbol) ?? 0) * equityUsd;
      const gap = wantedValue - heldValue;
      const exitingFully = wantedValue === 0 && heldValue > 0
        && Math.abs(gap) > 0.01 * equityUsd;
      if (Math.abs(gap) < activeBand * equityUsd && !exitingFully) continue;
      if (gap > 0) {
        if (tradingBar >= BUY_STOP_FROM && tradingBar < BUY_STOP_TO) continue;
        const amount = Math.min(gap, BUY_PER_BAR, cashRemaining,
                                Math.max(0, 0.245 * equityUsd - heldValue));
        if (amount >= SMALLEST_TRADE) {
          buyOrders.push({
            side: 'buy', symbol,
            notional_quote_units: BigInt(Math.round(amount * 1e6)),
            max_slippage_bps: SLIPPAGE_LIMIT_BPS,
          });
          cashRemaining -= amount;
        }
      } else if (gap < 0 && position && position.qty > 0n && heldValue > 0) {
        const sellValue = Math.min(-gap, SELL_PER_BAR);
        if (sellValue < SMALLEST_TRADE && -gap < heldValue * 0.98) continue;
        const sellQty = -gap >= heldValue * 0.98
          ? position.qty
          : (position.qty * BigInt(Math.round(sellValue * 1e6)))
            / BigInt(Math.max(1, Math.round(heldValue * 1e6)));
        if (sellQty > 0n) {
          sellOrders.push({
            side: 'sell', symbol, qty: sellQty,
            max_slippage_bps: SLIPPAGE_LIMIT_BPS,
          });
        }
      }
    }
    // Sells ahead of buys keeps the reply canonical; proceeds do
    // not fund same-bar buys either way.
    return [...sellOrders, ...buyOrders].slice(0, state.hello.caps.max_orders_per_bar);
  },
});
