// Solana hourly bars bot, sprint III.
//
// Final window: 72 hourly bars, long only, $10k, ranked by net PnL, paid
// only above the house equal-weight buy-and-hold (one $1,428 shot per
// symbol at the second bar's open). The design combines the two edges
// that survived variant testing on rolling 72h windows of the dev data
// and a sign-mirrored copy of it:
//
//  1. Cheap capital placement. Target weights are proportional to each
//     pool's effective depth D_eff = 1 / sum(1/D_hop), read live from
//     the bars, so money sits where constant-product impact (entry and
//     final flatten alike) is smallest. Entries are sliced to $250 per
//     symbol per bar; impact grows with trade size, so slicing beats
//     the baseline's one-shot fills structurally.
//  2. A reserve that deploys into weakness, under a volatility
//     ceiling. The bot starts 70% invested; the reserve comes in half
//     if the equal-weight index is 1% under its first close, fully at
//     -2% or on confirmed strength (index 12h momentum >= +1.5%), and
//     in any case ramps in linearly by bar 24. On top of that, total
//     exposure is capped at 95% * clip(0.009 / mean hourly vol, 0.5, 1):
//     in violent tape the ceiling falls and the book de-risks, in calm
//     tape it does not bind. Hourly moves mean-revert more than they
//     trend at this horizon, so the reserve buys dips instead of the
//     bot selling into them.
//
// Around that core: a mean-reversion tilt toward symbols below their
// 12h EMA (vol-normalised, tanh-bounded), targets recomputed every 3
// bars behind a 3.5%-of-equity band so fees do not eat the edge, and a
// tournament-aware late game. From bar 48 a buy-and-hold proxy is
// tracked; ahead of it by over 2.5% of capital the bot exits to cash
// to protect the qualification margin. (Rotating into high-beta
// weights when behind tested no better than holding the core, so
// there is no chase mode.) No new buys on bars 67-71 of the 72-bar
// window (if
// the window runs longer, as the 136-bar dev window does, buying
// resumes after bar 72).
//
// Deterministic: no clock, no randomness, no environment reads, so
// both grading executions produce identical action logs.

import { runBars, type BuyInput, type SellInput } from './vendor/makefun-bars.ts';

// --- parameters (selected over 130+ variants, dev + mirrored) ---
const MAX_EXPO = 0.95;       // exposure ceiling before the vol cap
const START_EXPO = 0.70;     // initial invested fraction; rest is reserve
const RAMP_BY = 24;          // reserve fully deployed by this bar regardless
const VOL_TARGET = 0.009;    // mean hourly vol that still earns full ceiling
const VOL_FLOOR = 0.5;       // vol-cap multiplier floor in violent tape
const WEIGHT_CAP = 0.24;     // per-symbol target cap (hard cap is 25%)
const BUY_SLICE = 250;       // max buy $ per symbol per bar (impact control)
const SELL_SLICE = 375;      // max sell $ per symbol per bar
const BAND = 0.035;          // rebalance band, fraction of equity
const BUILD_BAND = 0.008;    // tighter band while first building positions
const BUILD_UNTIL = 10;      // trading bar where the wide band takes over
const REBAL_EVERY = 3;       // recompute targets every this many bars
const REBAL_FROM = 3;        // ... recomputing every bar before that
const DIP_HALF = -0.01;      // index return since first close: half reserve in
const DIP_ALL = -0.02;       // index return since first close: all reserve in
const TREND_DEPLOY = 0.015;  // index 12h momentum that deploys all reserve
const TILT_K = 0.3;          // mean-reversion tilt strength
const TILT_EMA = 12;         // EMA span for the oversold measure
const LOCK_FROM = 48;        // late-game start bar
const LOCK_LEAD = 0.025;     // lead over buy-and-hold proxy that locks in
const NO_BUY_FROM = 67;      // no new buys on bars 67..71 of a 72-bar window
const NO_BUY_UNTIL = 72;
const MIN_TRADE = 50;        // dollars; below this, fees eat the point
const MAX_SLIPPAGE_BPS = 350;

// --- state ---
const closes = new Map<string, number[]>();     // by seq, all bars seen
const latestDepth = new Map<string, number>();  // effective depth, USDC
const firstClose = new Map<string, number>();   // close on first trading bar
const proxyQty = new Map<string, number>();     // buy-and-hold proxy holdings
let cachedTarget: Map<string, number> | null = null;
let capital = 10000;
let historyFrom = 0;  // first seq usable as signal history

function logReturn(symbol: string, seq: number, horizon: number): number | null {
  const c = closes.get(symbol);
  if (!c || seq - horizon < historyFrom) return null;
  const a = c[seq - horizon], b = c[seq];
  if (a === undefined || b === undefined || a <= 0) return null;
  return Math.log(b / a);
}

function hourlyVol(symbol: string, seq: number): number {
  const c = closes.get(symbol) ?? [];
  const rets: number[] = [];
  for (let k = Math.max(historyFrom + 1, seq - 23); k <= seq; k++) {
    if (c[k] !== undefined && c[k - 1] !== undefined) {
      rets.push(Math.log(c[k] / c[k - 1]));
    }
  }
  if (rets.length < 4) return 0.01;
  const mean = rets.reduce((a, x) => a + x, 0) / rets.length;
  const sd = Math.sqrt(rets.reduce((a, x) => a + (x - mean) ** 2, 0) / rets.length);
  return Math.max(0.002, sd);
}

function ema(symbol: string, seq: number, span: number): number | null {
  const c = closes.get(symbol) ?? [];
  if (seq - historyFrom + 1 < span) return null;
  let val = 0;
  for (let k = historyFrom; k < historyFrom + span; k++) val += c[k] ?? c[seq];
  val /= span;
  const a = 2 / (span + 1);
  for (let k = historyFrom + span; k <= seq; k++) {
    if (c[k] !== undefined) val += a * (c[k] - val);
  }
  return val;
}

/** Oversold score: how far below its EMA, in vol units. Positive = cheap. */
function oversold(symbol: string, seq: number): number {
  const e = ema(symbol, seq, TILT_EMA);
  const c = closes.get(symbol)?.[seq];
  if (e === null || c === undefined || e <= 0) return 0;
  return -Math.log(c / e) / (hourlyVol(symbol, seq) * Math.sqrt(TILT_EMA));
}

/** Core weights proportional to effective pool depth, from the bars. */
function depthWeights(symbols: string[]): Map<string, number> {
  const w = new Map<string, number>();
  let total = 0;
  for (const s of symbols) {
    const d = latestDepth.get(s) ?? 0;
    w.set(s, d);
    total += d;
  }
  if (total <= 0) {
    for (const s of symbols) w.set(s, 1 / symbols.length);
    return w;
  }
  for (const s of symbols) w.set(s, (w.get(s) ?? 0) / total);
  return w;
}

function computeTarget(
  symbols: string[], seq: number, tradingBar: number, equity: number,
): Map<string, number> {
  const weights = depthWeights(symbols);
  let expo = START_EXPO;

  // Reserve deployment: dip ladder first, trend confirmation second.
  let sinceSum = 0, sinceN = 0, momSum = 0, momN = 0;
  for (const s of symbols) {
    const c = closes.get(s)?.[seq];
    const f = firstClose.get(s);
    if (c !== undefined && f !== undefined && f > 0) {
      sinceSum += Math.log(c / f); sinceN++;
    }
    const m = logReturn(s, seq, 12);
    if (m !== null) { momSum += m; momN++; }
  }
  const indexSince = sinceN > 0 ? sinceSum / sinceN : 0;
  const indexMom12 = momN > 0 ? momSum / momN : 0;
  if (indexSince <= DIP_ALL || indexMom12 >= TREND_DEPLOY) {
    expo = MAX_EXPO;
  } else if (indexSince <= DIP_HALF) {
    expo = START_EXPO + 0.5 * (MAX_EXPO - START_EXPO);
  }
  // Time ramp: the reserve is not held forever. Whatever the dip
  // ladder has not deployed comes in linearly, fully invested by
  // RAMP_BY, so a steady uptrend does not leave the bot trailing
  // buy-and-hold in cash.
  if (tradingBar < RAMP_BY) {
    const ramp = START_EXPO + (MAX_EXPO - START_EXPO) * (tradingBar / RAMP_BY);
    expo = Math.max(expo, ramp);
  } else {
    expo = MAX_EXPO;
  }
  // Volatility ceiling: violent tape caps total exposure.
  const meanVol = symbols.reduce((a, s) => a + hourlyVol(s, seq), 0) / symbols.length;
  const volMult = Math.min(1, Math.max(VOL_FLOOR, VOL_TARGET / meanVol));
  expo = Math.min(expo, MAX_EXPO * volMult);

  // Late game versus the buy-and-hold proxy.
  if (tradingBar >= LOCK_FROM && proxyQty.size > 0) {
    let proxyEquity = 0;
    for (const s of symbols) {
      const c = closes.get(s)?.[seq];
      const q = proxyQty.get(s);
      if (c !== undefined && q !== undefined) proxyEquity += q * c;
    }
    const lead = (equity - proxyEquity) / capital;
    if (lead > LOCK_LEAD) expo = 0;
  }

  // Mean-reversion tilt on whatever core is active.
  const tilted = new Map<string, number>();
  let tiltTotal = 0;
  for (const s of symbols) {
    const w = (weights.get(s) ?? 0) * (1 + TILT_K * Math.tanh(oversold(s, seq)));
    tilted.set(s, w);
    tiltTotal += w;
  }
  const target = new Map<string, number>();
  for (const s of symbols) {
    const w = tiltTotal > 0 ? (tilted.get(s) ?? 0) / tiltTotal : 0;
    target.set(s, Math.min(WEIGHT_CAP, expo * w));
  }
  return target;
}

await runBars({
  onHello(state) {
    capital = Number(state.cash) / 1e6;
    historyFrom = state.warmupBars;
  },
  onBatch(state, batch) {
    const symbols = state.hello.symbols.map((s) => s.symbol);
    const seq = batch.seq;
    const tradingBar = seq - state.warmupBars;
    for (const bar of batch.bars) {
      const scale = state.symbols.get(bar.symbol)?.price_scale ?? 0;
      const div = 10 ** scale;
      if (!closes.has(bar.symbol)) closes.set(bar.symbol, []);
      closes.get(bar.symbol)![seq] = Number(bar.c) / div;
      // Effective depth of the price path: hops in series, so the
      // reciprocals add. Depth units are micro-USDC.
      const inv = bar.o_depth.reduce((acc, d) => acc + 1 / (Number(d) / 1e6), 0);
      if (inv > 0) latestDepth.set(bar.symbol, 1 / inv);
      if (tradingBar === 0 && !firstClose.has(bar.symbol)) {
        firstClose.set(bar.symbol, Number(bar.c) / div);
      }
      if (tradingBar === 1 && !proxyQty.has(bar.symbol)) {
        // Buy-and-hold proxy: an equal slice, fee and slippage
        // included, filled at this bar's open against this bar's
        // depth -- the same fill the house baseline gets for orders
        // decided on bar 0.
        const slice = capital / symbols.length;
        const afterFee = slice * 0.999;
        const open = Number(bar.o) / div;
        if (open > 0) {
          proxyQty.set(bar.symbol, afterFee / (open * 1.0005 * (1 + afterFee * inv)));
        }
      }
    }
    if (state.warmingUp) return [];

    const equity = Number(state.equity) / 1e6;
    if (cachedTarget === null || tradingBar < REBAL_FROM
        || (tradingBar - REBAL_FROM) % REBAL_EVERY === 0) {
      cachedTarget = computeTarget(symbols, seq, tradingBar, equity);
    }
    const band = tradingBar < BUILD_UNTIL ? BUILD_BAND : BAND;
    const sells: SellInput[] = [];
    const buys: BuyInput[] = [];
    let cashLeft = Number(state.cash) / 1e6;
    for (const s of symbols) {
      const held = state.positions.get(s);
      const curVal = held ? Number(state.value(s, held.qty)) / 1e6 : 0;
      const want = (cachedTarget.get(s) ?? 0) * equity;
      const diff = want - curVal;
      const closingOut = want === 0 && curVal > 0 && Math.abs(diff) > 0.01 * equity;
      if (Math.abs(diff) < band * equity && !closingOut) continue;
      if (diff > 0) {
        if (tradingBar >= NO_BUY_FROM && tradingBar < NO_BUY_UNTIL) continue;
        const amt = Math.min(diff, BUY_SLICE, cashLeft,
                             Math.max(0, 0.245 * equity - curVal));
        if (amt >= MIN_TRADE) {
          buys.push({
            side: 'buy', symbol: s,
            notional_quote_units: BigInt(Math.round(amt * 1e6)),
            max_slippage_bps: MAX_SLIPPAGE_BPS,
          });
          cashLeft -= amt;
        }
      } else if (diff < 0 && held && held.qty > 0n && curVal > 0) {
        const sellVal = Math.min(-diff, SELL_SLICE);
        if (sellVal < MIN_TRADE && -diff < curVal * 0.98) continue;
        const qty = -diff >= curVal * 0.98
          ? held.qty
          : (held.qty * BigInt(Math.round(sellVal * 1e6)))
            / BigInt(Math.max(1, Math.round(curVal * 1e6)));
        if (qty > 0n) {
          sells.push({ side: 'sell', symbol: s, qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
        }
      }
    }
    // Sells first: their proceeds do not fund same-bar buys, but the
    // ordering keeps the reply canonical.
    return [...sells, ...buys].slice(0, state.hello.caps.max_orders_per_bar);
  },
});
