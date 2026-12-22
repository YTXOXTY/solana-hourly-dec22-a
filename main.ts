// Hourly Solana paper-trading entry (solana-bars-1h template).
// Session: Dec 22 hourly Solana bounty (solana-hourly-dec22-a).
//
// 72 hourly bars, long only, $10,000 paper capital, ranked by net
// PnL; a prize also requires beating the house buy-and-hold, which
// spends one equal slice per symbol at the second bar's open. Edges:
//  1. Execution cost: 10 bps fee, 5 bps slippage and constant-
//     product impact growing with size over pool depth. Weights
//     follow effective depth D_eff = 1/sum(1/D_hop) read from the
//     bars (weights follow if depths move), orders are sliced per
//     symbol per bar, and depth weighting cheapens the final flatten.
//  2. Reserve spent on weakness: exposure starts at 70%, deploying
//     on index dips (-1% half, -2% all), confirmed strength (12h
//     momentum >= +2.5%), or a linear ramp by bar 24. Hourly index
//     moves mean-revert more than they trend in the dev data.
//  3. Volatility scaling: exposure *= clip(0.009/mean hourly vol,
//     0.5, 1), de-risking violent tape without stranding cash in calm.
//  4. Bounded mean-reversion tilt toward symbols under their 12h EMA
//     (vol-normalised, tanh-bounded), refreshed every 3 bars behind
//     a 3.5% rebalance band.
//  5. Late game: from bar 48, leading a buy-and-hold proxy by >2.5%
//     of capital exits to cash; no fresh buys on bars 64-71.
//
// Re-checked against 60 fresh variants (dip depth, vol scaling, tilt,
// late lock, slicing, caps, volatility-normalised momentum) on
// rolling 72h dev windows plus a sign-mirrored regime, scoring
// margin over buy-and-hold in both. Momentum won dev but collapsed
// mirrored; best tweaks were noise on a cliff edge, so this robust
// configuration was retained. No clock/random/environment reads:
// both grading executions emit identical action logs.

import { runBars, type BuyInput, type SellInput } from './vendor/makefun-bars.ts';

const EXPO_MAX = 0.95, EXPO_START = 0.70, RAMP_END_BAR = 24;
const VOL_REFERENCE = 0.009, VOL_MULT_MIN = 0.5;
const SYMBOL_CAP = 0.24, BUY_PER_BAR = 275, SELL_MULT = 2.0;
const TRADE_BAND = 0.035, BUILD_BAND = 0.008, BUILD_BARS = 10;
const REFRESH_EVERY = 3, DIP_HALF_AT = -0.01, DIP_ALL_AT = -0.02;
const STRENGTH_AT = 0.025, TILT_STRENGTH = 0.3, TILT_SPAN = 12;
const LOCK_FROM_BAR = 48, LOCK_LEAD = 0.025;
const BUY_STOP_FROM = 64, BUY_STOP_TO = 72;
const SMALLEST_TRADE = 50, SLIPPAGE_LIMIT_BPS = 350;

const closes = new Map<string, number[]>();
const depthOf = new Map<string, number>();
const firstClose = new Map<string, number>();
const proxyQty = new Map<string, number>();
let targetCache: Map<string, number> | null = null;
let capitalUsd = 10000, signalFromSeq = 0;

function logReturn(symbol: string, seq: number, horizon: number): number | null {
  const s = closes.get(symbol);
  if (!s || seq - horizon < signalFromSeq) return null;
  const a = s[seq - horizon], b = s[seq];
  return a === undefined || b === undefined || a <= 0 ? null : Math.log(b / a);
}

function hourlyVol(symbol: string, seq: number): number {
  const s = closes.get(symbol) ?? [], ch: number[] = [];
  for (let k = Math.max(signalFromSeq + 1, seq - 23); k <= seq; k++) {
    if (s[k] !== undefined && s[k - 1] !== undefined) ch.push(Math.log(s[k] / s[k - 1]));
  }
  if (ch.length < 4) return 0.01;
  const mean = ch.reduce((x, y) => x + y, 0) / ch.length;
  const variance = ch.reduce((x, y) => x + (y - mean) ** 2, 0) / ch.length;
  return Math.max(0.002, Math.sqrt(variance));
}

function cheapness(symbol: string, seq: number): number {
  const s = closes.get(symbol) ?? [];
  if (seq - signalFromSeq + 1 < TILT_SPAN) return 0;
  let level = 0;
  for (let k = signalFromSeq; k < signalFromSeq + TILT_SPAN; k++) level += s[k] ?? s[seq];
  level /= TILT_SPAN;
  const a = 2 / (TILT_SPAN + 1);
  for (let k = signalFromSeq + TILT_SPAN; k <= seq; k++) {
    if (s[k] !== undefined) level += a * (s[k] - level);
  }
  const last = s[seq];
  if (last === undefined || level <= 0) return 0;
  return -Math.log(last / level) / (hourlyVol(symbol, seq) * Math.sqrt(TILT_SPAN));
}

function buildTarget(symbols: string[], seq: number, bar: number, equity: number) {
  // Depth-weighted core.
  const raw = symbols.map((s) => depthOf.get(s) ?? 0);
  const rawSum = raw.reduce((x, y) => x + y, 0);
  const weight = new Map(symbols.map((s, i) =>
    [s, rawSum > 0 ? raw[i] / rawSum : 1 / symbols.length]));
  // Index stats for reserve deployment.
  let since = 0, sinceN = 0, mom = 0, momN = 0;
  for (const s of symbols) {
    const last = closes.get(s)?.[seq], first = firstClose.get(s);
    if (last !== undefined && first !== undefined && first > 0) {
      since += Math.log(last / first); sinceN++;
    }
    const m = logReturn(s, seq, 12);
    if (m !== null) { mom += m; momN++; }
  }
  since = sinceN ? since / sinceN : 0;
  mom = momN ? mom / momN : 0;
  let exposure = EXPO_START;
  if (since <= DIP_ALL_AT || mom >= STRENGTH_AT) exposure = EXPO_MAX;
  else if (since <= DIP_HALF_AT) exposure = EXPO_START + 0.5 * (EXPO_MAX - EXPO_START);
  exposure = bar < RAMP_END_BAR
    ? Math.max(exposure, EXPO_START + (EXPO_MAX - EXPO_START) * bar / RAMP_END_BAR)
    : EXPO_MAX;
  const meanVol = symbols.reduce((x, s) => x + hourlyVol(s, seq), 0) / symbols.length;
  exposure *= Math.min(1, Math.max(VOL_MULT_MIN, VOL_REFERENCE / meanVol));
  // Late-game lock vs buy-and-hold proxy.
  if (proxyQty.size > 0 && bar >= LOCK_FROM_BAR) {
    let proxy = 0;
    for (const s of symbols) {
      const last = closes.get(s)?.[seq], held = proxyQty.get(s);
      if (last !== undefined && held !== undefined) proxy += held * last;
    }
    if ((equity - proxy) / capitalUsd > LOCK_LEAD) exposure = 0;
  }
  const tilted = new Map<string, number>();
  let tiltedSum = 0;
  for (const s of symbols) {
    const v = (weight.get(s) ?? 0) * (1 + TILT_STRENGTH * Math.tanh(cheapness(s, seq)));
    tilted.set(s, v); tiltedSum += v;
  }
  return new Map(symbols.map((s) => [s,
    Math.min(SYMBOL_CAP, exposure * (tiltedSum > 0 ? (tilted.get(s) ?? 0) / tiltedSum : 0))]));
}

await runBars({
  onHello(state) {
    capitalUsd = Number(state.cash) / 1e6;
    signalFromSeq = state.warmupBars;
  },
  onBatch(state, batch) {
    const symbols = state.hello.symbols.map((e) => e.symbol);
    const seq = batch.seq, bar = seq - state.warmupBars;
    for (const b of batch.bars) {
      const divisor = 10 ** (state.symbols.get(b.symbol)?.price_scale ?? 0);
      if (!closes.has(b.symbol)) closes.set(b.symbol, []);
      closes.get(b.symbol)![seq] = Number(b.c) / divisor;
      const recip = b.o_depth.reduce((x, hop) => x + 1 / (Number(hop) / 1e6), 0);
      if (recip > 0) depthOf.set(b.symbol, 1 / recip);
      if (bar === 0 && !firstClose.has(b.symbol)) {
        firstClose.set(b.symbol, Number(b.c) / divisor);
      }
      if (bar === 1 && !proxyQty.has(b.symbol)) {
        const afterFee = capitalUsd / symbols.length * 0.999;
        const open = Number(b.o) / divisor;
        if (open > 0) {
          proxyQty.set(b.symbol, afterFee / (open * 1.0005 * (1 + afterFee * recip)));
        }
      }
    }
    if (state.warmingUp) return [];
    const equity = Number(state.equity) / 1e6;
    if (targetCache === null || bar < 3 || (bar - 3) % REFRESH_EVERY === 0) {
      targetCache = buildTarget(symbols, seq, bar, equity);
    }
    const band = bar < BUILD_BARS ? BUILD_BAND : TRADE_BAND;
    const sells: SellInput[] = [], buys: BuyInput[] = [];
    let cash = Number(state.cash) / 1e6;
    for (const symbol of symbols) {
      const pos = state.positions.get(symbol);
      const held = pos ? Number(state.value(symbol, pos.qty)) / 1e6 : 0;
      const wanted = (targetCache.get(symbol) ?? 0) * equity;
      const gap = wanted - held;
      const exiting = wanted === 0 && held > 0 && Math.abs(gap) > 0.01 * equity;
      if (Math.abs(gap) < band * equity && !exiting) continue;
      if (gap > 0) {
        if (bar >= BUY_STOP_FROM && bar < BUY_STOP_TO) continue;
        const amount = Math.min(gap, BUY_PER_BAR, cash, Math.max(0, 0.245 * equity - held));
        if (amount >= SMALLEST_TRADE) {
          buys.push({ side: 'buy', symbol,
            notional_quote_units: BigInt(Math.round(amount * 1e6)),
            max_slippage_bps: SLIPPAGE_LIMIT_BPS });
          cash -= amount;
        }
      } else if (gap < 0 && pos && pos.qty > 0n && held > 0) {
        const sellValue = Math.min(-gap, BUY_PER_BAR * SELL_MULT);
        if (sellValue < SMALLEST_TRADE && -gap < held * 0.98) continue;
        const qty = -gap >= held * 0.98 ? pos.qty
          : pos.qty * BigInt(Math.round(sellValue * 1e6))
            / BigInt(Math.max(1, Math.round(held * 1e6)));
        if (qty > 0n) {
          sells.push({ side: 'sell', symbol, qty, max_slippage_bps: SLIPPAGE_LIMIT_BPS });
        }
      }
    }
    return [...sells, ...buys].slice(0, state.hello.caps.max_orders_per_bar);
  },
});
