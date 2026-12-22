// Tidegauge Four — a strength-tilted hourly book with a cash brake.
//
// Universe: the seven solana-bars-1h symbols (SOL, JITOSOL, WETH, RAY and the
// memes FARTCOIN, POPCAT, WIF), long only, orders decided on bar k fill at
// bar k+1's open, ~15 bps a side in fee+slippage and negligible pool impact
// at this capital. The final window is 72 hourly bars with no warm-up, so
// the book must participate from the first bar yet still be able to step
// aside: buy-and-hold (the house baseline to beat) is fully invested in all
// seven from bar 0, so this bot wins either by concentrating in the names
// that actually move, or by holding cash through a falling tape, and loses
// only if it churns. Everything below is built around that trade-off.
//
//   1. Opening book (first tradable bar): 6% of equity in each of the seven
//      symbols (42% invested, 58% dry powder). No signal exists yet; this
//      keeps pace with buy-and-hold in an immediate rally without matching
//      its full downside, and the seven fills already cover most of the
//      8-trade guardrail.
//   2. Strength tilt (every 12 bars from bar 12): each symbol is scored on
//      volatility-normalised 12h/24h returns plus its gap over a 13-bar EMA;
//      only names with a positive score are eligible. The top four share the
//      exposure budget in inverse proportion to their hourly volatility,
//      capped at the 25% weight limit; the rest go to zero. Four names at
//      the cap is the most concentrated fully-invested book the caps allow.
//      A 4%-of-equity hysteresis band keeps the 30 bps
//      round-trip cost from eating the tilt: only real moves trade.
//   3. Cash brake: the exposure budget itself floats with the tape —
//      clamp(0.40 + 22 * median 24h return, 0.05, 1.00), scaled down when
//      the median hourly volatility runs hot (vol target ~0.8%/h), and
//      scaled by breadth (names clearing the score gate / 4, capped at 1)
//      so a thin field deploys proportionally less instead of
//      concentrating the full budget into one or two names. A broad
//      fall therefore parks most of the book in cash; a broad rise deploys
//      it fully into the four strongest names.
//   4. Risk exits, checked every bar: a trailing stop from each position's
//      peak close (4 hourly sigmas, floored at 5%, capped at 9%), a
//      hard stop 8% under cost, and a 12-bar cooldown before a stopped
//      name can be re-bought. A portfolio drawdown brake halves the budget
//      past 5% drawdown and flattens to cash past 9%, re-entering at half
//      size after 12 bars — the 25% max-drawdown guardrail is never the
//      binding constraint, capital preservation is.
//   5. Trade-count guard: if fewer than 12 fills have landed by bar 54
//      (a tape so flat nothing ever traded), two 1.5% probe buys guarantee
//      the minimum-trades guardrail with room to spare.
//
// Sells decided on a rebalance bar fill at the next open and cannot fund
// same-reply buys, so the buy leg of a rotation is sent one bar later with
// the proceeds in cash. Buy orders cap slippage at 150 bps (a gap-up open
// is not chased); sells allow 250 bps so stops actually fill. Fully
// deterministic: float64 + - * / and Math.log/sqrt on bar data only,
// no clock, no environment, no randomness; ties break by symbol name.

import { BPS, runBars, type BarsState, type OrderInput } from './vendor/makefun-bars.ts';

const OPEN_WEIGHT = 0.06; // per symbol on the first tradable bar (7 x 6% = 42%)
const TOP_N = 4; // 4 x 25% cap = fully invested at maximum concentration
const REBALANCE_EVERY = 12;
const FIRST_TILT_BAR = 12;
const BAND = 0.04; // hysteresis: ignore target gaps under 4% of equity
const EMA_SPAN = 13;
const VOL_TARGET = 0.008; // target median hourly volatility
const DD_HALVE = 0.05;
const DD_FLATTEN = 0.09;
const HARD_STOP = 0.92; // sell if position value falls to 92% of cost
const COOLDOWN_BARS = 12;
const BUY_SLIPPAGE_BPS = 150;
const SELL_SLIPPAGE_BPS = 250;

interface Series {
  closes: number[]; // normalised closes, one per bar the symbol printed
  ema: number | null;
  peak: number; // peak close since the position was (re)opened
  cooldownUntil: number; // seq before which the symbol may not be re-bought
}

const series = new Map<string, Series>();
let opened = false;
let fillsSeen = 0;
let equityPeak = 0;
let brakeUntil = -1; // seq until which the drawdown brake caps exposure
let flatUntil = -1; // seq until which the book stays in cash after a flatten
let pendingBuys: Map<string, number> | null = null; // target weights awaiting sell proceeds
let probeDone = false;

const clamp = (x: number, lo: number, hi: number) => (x < lo ? lo : x > hi ? hi : x);

function getSeries(symbol: string): Series {
  let s = series.get(symbol);
  if (s === undefined) {
    s = { closes: [], ema: null, peak: 0, cooldownUntil: -1 };
    series.set(symbol, s);
  }
  return s;
}

/** Hourly log-return volatility over the last `window` returns (floor: 0.2%/h). */
function hourlyVol(closes: number[], window: number): number {
  const rets: number[] = [];
  for (let i = Math.max(1, closes.length - window); i < closes.length; i++) {
    rets.push(Math.log(closes[i]! / closes[i - 1]!));
  }
  if (rets.length < 3) return 0.008;
  const mean = rets.reduce((a, x) => a + x, 0) / rets.length;
  const variance = rets.reduce((a, x) => a + (x - mean) * (x - mean), 0) / rets.length;
  return Math.max(Math.sqrt(variance), 0.002);
}

function trailingReturn(closes: number[], bars: number): number | null {
  if (closes.length <= bars) return null;
  return closes[closes.length - 1]! / closes[closes.length - 1 - bars]! - 1;
}

interface Scored {
  symbol: string;
  score: number;
  vol: number;
  ret24: number; // cash-brake breadth input (median 24h return)
}

/** Score every symbol with enough history; null until the first tilt is possible. */
function scoreAll(state: BarsState): Scored[] | null {
  const scored: Scored[] = [];
  for (const { symbol } of state.hello.symbols) {
    const s = getSeries(symbol);
    const ret12 = trailingReturn(s.closes, 12);
    if (ret12 === null || state.close(symbol) === null) continue;
    const ret24 = trailingReturn(s.closes, 24) ?? ret12 * 1.4;
    const vol = hourlyVol(s.closes, 24);
    const last = s.closes[s.closes.length - 1]!;
    const emaGap = s.ema !== null && s.ema > 0 ? last / s.ema - 1 : 0;
    // Risk-adjusted momentum: returns per unit of hourly sigma over the horizon,
    // plus a trend-confirmation term for trading above the 13-bar EMA.
    const score =
      (0.6 * ret24 + 0.4 * ret12) / (vol * Math.sqrt(24)) + emaGap / (3 * vol);
    scored.push({ symbol, score, vol, ret24 });
  }
  return scored.length >= 4 ? scored : null;
}

/** Target weights (fraction of equity) for the next rotation. */
function targetWeights(state: BarsState, seq: number): Map<string, number> | null {
  const scored = scoreAll(state);
  if (scored === null) return null;

  const ret24s = scored.map((x) => x.ret24).sort((a, b) => a - b);
  const medianRet24 = ret24s[Math.floor(ret24s.length / 2)]!;
  const vols = scored.map((x) => x.vol).sort((a, b) => a - b);
  const medianVol = vols[Math.floor(vols.length / 2)]!;

  // Cash brake: exposure floats with the breadth of the tape and realised vol.
  let exposure = clamp(0.4 + 22 * medianRet24, 0.05, 1.0);
  exposure *= clamp(VOL_TARGET / medianVol, 0.6, 1.1);
  if (seq < brakeUntil) exposure = Math.min(exposure, 0.5);
  exposure = clamp(exposure, 0.05, 1.0);

  const eligible = scored
    .filter((x) => seq >= getSeries(x.symbol).cooldownUntil && x.score > 0.05)
    .sort((a, b) => b.score - a.score || (a.symbol < b.symbol ? -1 : 1));
  const top = eligible.slice(0, TOP_N);
  const weights = new Map<string, number>();
  if (top.length === 0) return weights;

  // Breadth scaling: the budget above assumes four names share it. When
  // fewer than TOP_N names clear the score gate, deploy proportionally
  // less instead of concentrating the full budget into one or two names
  // up to the weight cap — thin breadth is itself a weak-tape signal,
  // so the un-deployed share stays in cash.
  exposure *= Math.min(1, top.length / TOP_N);

  // Inverse-volatility weights inside the top four (the score already picked
  // the names; sizing by 1/vol keeps the memes from dominating the book),
  // then water-fill against the 25% weight cap.
  const raw = top.map((x) => 1 / x.vol);
  const cap = state.hello.caps.max_weight_bps / 10_000;
  let remaining = exposure;
  let pool = top.map((x, i) => ({ symbol: x.symbol, raw: raw[i]! }));
  while (pool.length > 0 && remaining > 0.0001) {
    const totalRaw = pool.reduce((a, x) => a + x.raw, 0);
    const over = pool.filter((x) => (remaining * x.raw) / totalRaw > cap);
    if (over.length === 0) {
      for (const x of pool) weights.set(x.symbol, (remaining * x.raw) / totalRaw);
      break;
    }
    for (const x of over) {
      weights.set(x.symbol, cap);
      remaining -= cap;
    }
    pool = pool.filter((x) => !over.includes(x));
  }
  return weights;
}

/** Sell orders trimming every position that sits above its target by more than the band. */
function sellLeg(state: BarsState, targets: Map<string, number>): OrderInput[] {
  const equity = Number(state.equity);
  const orders: OrderInput[] = [];
  for (const [symbol, pos] of state.positions) {
    const value = Number(state.value(symbol, pos.qty));
    const targetValue = (targets.get(symbol) ?? 0) * equity;
    const excess = value - targetValue;
    if (excess <= BAND * equity || value <= 0) continue;
    // Sell the excess fraction; a full exit sells the whole quantity.
    const qty =
      targetValue <= 0
        ? pos.qty
        : (pos.qty * BigInt(Math.floor((excess / value) * 1_000_000))) / 1_000_000n;
    if (qty > 0n) orders.push({ side: 'sell', symbol, qty, max_slippage_bps: SELL_SLIPPAGE_BPS });
  }
  return orders;
}

/** Buy orders lifting positions toward target, bounded by cash, cap and band. */
function buyLeg(state: BarsState, targets: Map<string, number>): OrderInput[] {
  const equity = Number(state.equity);
  const minNotional = BigInt(state.hello.fees.min_notional_quote_units);
  let cash = state.cash;
  const orders: OrderInput[] = [];
  const ranked = [...targets.entries()].sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1));
  for (const [symbol, weight] of ranked) {
    if (orders.length >= state.hello.caps.max_orders_per_bar) break;
    const held = state.positions.get(symbol);
    const value = held === undefined ? 0 : Number(state.value(symbol, held.qty));
    const gap = weight * equity - value;
    if (gap <= BAND * equity) continue;
    let notional = BigInt(Math.floor(gap));
    const room = state.weightRoom(symbol);
    if (notional > room) notional = room;
    if (notional > cash) notional = cash;
    if (notional < minNotional) continue;
    orders.push({ side: 'buy', symbol, notional_quote_units: notional, max_slippage_bps: BUY_SLIPPAGE_BPS });
    cash -= notional;
    const s = getSeries(symbol);
    if (held === undefined) s.peak = s.closes[s.closes.length - 1] ?? 0;
  }
  return orders;
}

await runBars({
  onBatch(state, batch) {
    const seq = batch.seq;
    fillsSeen += batch.fills.filter((f) => f.status === 'filled').length;

    // Fold this bar's closes into history, EMAs and position peaks.
    for (const bar of batch.bars) {
      const meta = state.symbols.get(bar.symbol)!;
      const close = Number(bar.c) / 10 ** meta.price_scale;
      const s = getSeries(bar.symbol);
      s.closes.push(close);
      if (s.ema === null) {
        if (s.closes.length >= EMA_SPAN) {
          s.ema = s.closes.slice(-EMA_SPAN).reduce((a, x) => a + x, 0) / EMA_SPAN;
        }
      } else {
        s.ema += (2 / (EMA_SPAN + 1)) * (close - s.ema);
      }
      if (state.positions.has(bar.symbol) && close > s.peak) s.peak = close;
    }
    if (state.warmingUp) return [];

    const equity = Number(state.equity);
    if (equity > equityPeak) equityPeak = equity;
    const drawdown = equityPeak > 0 ? 1 - equity / equityPeak : 0;

    // Opening book: equal slices, dry powder kept back for the first tilt.
    if (!opened) {
      const priced = state.hello.symbols
        .map((s) => s.symbol)
        .filter((symbol) => state.close(symbol) !== null);
      if (priced.length === 0) return [];
      opened = true;
      const slice = BigInt(Math.floor(OPEN_WEIGHT * equity));
      const minNotional = BigInt(state.hello.fees.min_notional_quote_units);
      if (slice < minNotional) return [];
      return priced.slice(0, state.hello.caps.max_orders_per_bar).map(
        (symbol): OrderInput => ({
          side: 'buy',
          symbol,
          notional_quote_units: slice,
          max_slippage_bps: BUY_SLIPPAGE_BPS,
        }),
      );
    }

    // Portfolio drawdown brake: flatten hard, halve on the way there.
    if (drawdown >= DD_FLATTEN && seq >= flatUntil && state.positions.size > 0) {
      flatUntil = seq + 12;
      brakeUntil = seq + 24;
      pendingBuys = null;
      return [...state.positions].map(
        ([symbol, pos]): OrderInput => ({
          side: 'sell',
          symbol,
          qty: pos.qty,
          max_slippage_bps: SELL_SLIPPAGE_BPS,
        }),
      );
    }
    if (drawdown >= DD_HALVE) brakeUntil = Math.max(brakeUntil, seq + 12);

    // Per-position risk exits, every bar.
    const stops: OrderInput[] = [];
    for (const [symbol, pos] of state.positions) {
      const s = getSeries(symbol);
      const last = s.closes[s.closes.length - 1];
      if (last === undefined) continue;
      const stopDistance = clamp(4.0 * hourlyVol(s.closes, 24), 0.05, 0.09);
      const trailed = s.peak > 0 && last <= s.peak * (1 - stopDistance);
      const value = state.value(symbol, pos.qty);
      const hard = Number(value) <= HARD_STOP * Number(pos.cost);
      if (trailed || hard) {
        stops.push({ side: 'sell', symbol, qty: pos.qty, max_slippage_bps: SELL_SLIPPAGE_BPS });
        s.cooldownUntil = seq + COOLDOWN_BARS;
        s.peak = 0;
      }
    }
    if (stops.length > 0) {
      pendingBuys = null; // a stop invalidates any rotation queued behind it
      return stops.slice(0, state.hello.caps.max_orders_per_bar);
    }

    // Buy leg of yesterday's rotation, now that sell proceeds are in cash.
    if (pendingBuys !== null) {
      const targets = pendingBuys;
      pendingBuys = null;
      if (seq >= flatUntil) return buyLeg(state, targets);
      return [];
    }

    // Scheduled strength tilt.
    if (seq >= FIRST_TILT_BAR && seq % REBALANCE_EVERY === 0 && seq >= flatUntil) {
      const targets = targetWeights(state, seq);
      if (targets !== null) {
        const sells = sellLeg(state, targets);
        if (sells.length > 0) {
          pendingBuys = targets;
          return sells.slice(0, state.hello.caps.max_orders_per_bar);
        }
        return buyLeg(state, targets);
      }
    }

    // Trade-count guard: never let a flat tape strand the entry under 8 trades.
    if (!probeDone && seq >= 54 && fillsSeen < 12) {
      probeDone = true;
      const scored = scoreAll(state);
      const candidates = (scored ?? [])
        .sort((a, b) => a.vol - b.vol || (a.symbol < b.symbol ? -1 : 1))
        .slice(0, 2)
        .map((x) => x.symbol);
      const notional = BigInt(Math.floor(0.015 * equity));
      const minNotional = BigInt(state.hello.fees.min_notional_quote_units);
      if (notional >= minNotional && notional <= state.cash) {
        return candidates.map(
          (symbol): OrderInput => ({
            side: 'buy',
            symbol,
            notional_quote_units: notional,
            max_slippage_bps: BUY_SLIPPAGE_BPS,
          }),
        );
      }
    }
    return [];
  },
});
