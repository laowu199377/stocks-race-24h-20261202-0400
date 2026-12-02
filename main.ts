// stocks-race-24h: slow-trend ladder with dip entries and a drawdown guard.
//
// Idea, from measuring the dev window (2026-12-01 12:00 UTC -> 2026-12-02 12:00 UTC):
// the four xStocks drift up slowly over hours (NVDAX +0.15%, QQQX +0.51%, SPYX +0.22%,
// TSLAX +1.33% on the day) while the 1-minute bars are mostly noise: 1m momentum and
// 1m mean-reversion baselines all lose 3-6% on the dev window, because a full round trip
// costs ~42 bps and a 1-minute move is only 1-9 bps. The money is in the slow drift and
// in the few hourly bursts (NVDAX +1.9% in one hour, TSLAX +1.1% in one hour), so this
// bot trades slowly: it enters on a 120-bar trend, pyramids once on strength, scales out
// in slices on strength, and exits on a trailing stop or when the 120-bar trend turns.
// It never trades the 1-minute noise.
//
// Structure per asset (all thresholds are fractions of price):
//   - trend entry: 120-bar log return above ENTER_R120 and 30-bar return positive.
//     Buys SIZE0 of equity. One bar later, if the 120-bar return is still above ADD_R120,
//     it adds SIZE_ADD (capped by the 50%-of-equity position cap, so the add can be refused).
//   - scale-out: sells a third of the position when the price is TAKE1 above the average
//     entry cost, then half of what is left at TAKE2 above it; the rest rides a trailing
//     stop of TRAIL below the peak close since entry.
//   - full exit: 120-bar return below EXIT_R120, or 30-bar return below EXIT_R30, or the
//     trailing stop. Exits are deliberately loose: tight exits whipsawed the position to
//     death on the dev window (every extra round trip pays ~42 bps).
//   - dip entry (independent leg, fires only when flat): in an uptrend (240-bar return
//     positive) the price dips DIP below its 60-bar average; buys SIZE0 and exits at the
//     average, at +DIP_TAKE, at -DIP_STOP, or after 240 bars. On the dev window this leg
//     never fires; it exists for a choppy-up race day, where pullbacks are the entries.
//   - drawdown guard: if equity falls more than GUARD_DD below its peak, everything is
//     sold and the bot stops trading for the rest of the window. It never fired on dev
//     (max drawdown there is ~1.5%); it is insurance for a down day on the race window.
//
// Determinism: no clock, no environment, no randomness. Signals are computed from bar
// closes only, with plain float math (identical on every run of the same engine). The
// bot answers every batch with exactly one reply. Orders are decided from the account
// the batch carries (positions/fills already applied), and position state is updated
// only when a fill is reported, so a rejected order never corrupts the bookkeeping.

import { runBars, type BarsState, type Batch, type Fill, type OrderInput } from './vendor/makefun-bars.ts';

// ---------------------------------------------------------------- configuration

/** 120-bar log return above which a trend entry is taken. */
const ENTER_R120 = 0.008;
/** 120-bar log return above which the pyramid add is taken. */
const ADD_R120 = 0.008;
/** 120-bar log return below which a trend position is exited outright. */
const EXIT_R120 = -0.008;
/** 30-bar log return below which a trend position is exited outright. */
const EXIT_R30 = -0.012;
/** First scale-out: sell a third at this much above the average entry cost. */
const TAKE1 = 0.017;
/** Second scale-out: sell half of the remainder at this much above the average cost. */
const TAKE2 = 0.02;
/** Trailing stop: sell everything this much below the peak close since entry. */
const TRAIL = 0.008;
/** First buy: this fraction of equity. */
const SIZE0 = 0.25;
/** Pyramid add: this fraction of equity (position cap of 50% still applies). */
const SIZE_ADD = 0.25;
/** Dip entry: buy this far below the 60-bar average, in an uptrend (240-bar return > 0). */
const DIP_BELOW_SMA = 0.008;
/** Dip exit: take profit at this much above the dip entry cost. */
const DIP_TAKE = 0.01;
/** Dip exit: stop loss at this much below the dip entry cost. */
const DIP_STOP = 0.008;
/** Dip exit: give up after this many bars. */
const DIP_MAX_HOLD = 240;
/** Drawdown guard: flatten everything and stop if equity falls this far below its peak. */
const GUARD_DD = 0.08;
/** A buy/sell must be worth at least this many quote units unless it empties the position. */
const MIN_NOTIONAL = 1_000_000n; // 1 USDC, in quote units (1e-6 USDC)
/** Never send an order that would fill absurdly far from the latest close. */
const MAX_SLIPPAGE_BPS = 200;
/** Smallest buy worth sending, in quote units (25 USDC): below this the fee eats the trade. */
const MIN_BUY = 25_000_000n;

/**
 * The traded universe. Only the two volatile assets are traded: on the dev window
 * NVDAX (60m move SD 81 bps) and TSLAX (37 bps) have hourly bursts of 1-2% that clear
 * the ~42 bp round-trip cost, while QQQX (24 bps) and SPYX (12 bps) move too little:
 * the same 0.8% entry threshold selects rare, reverting extremes there, and QQQX lost
 * about $7 on 6 trades on the dev window while NVDAX/TSLAX made about $9. SPYX never
 * even triggers (its 120-bar return never reaches 0.8%). Trading all four dilutes the
 * edge; the two volatile names carry it.
 */
const UNIVERSE = ['NVDAX', 'TSLAX'];

/** Basis points per unit. */
const BPS = 10_000n;

// ---------------------------------------------------------------- per-asset bookkeeping

type Mode = 'trend' | 'dip';

interface AssetState {
  /** How the position was opened. */
  mode: Mode;
  /** Quantity-weighted average fill price, in the symbol's price-scale units. */
  avgCost: bigint;
  /** Highest close seen since entry, in price-scale units. */
  peak: bigint;
  /** Bars since entry (counts batches where the asset had a bar). */
  age: number;
  /** How many pyramid adds have filled (trend mode only). */
  adds: number;
  /** A pyramid-add buy was sent and its fill has not been reported yet. */
  awaitingAdd: boolean;
  /** How many scale-outs have filled (trend mode only). */
  outs: number;
  /** A buy was sent last batch and its fill has not been reported yet. */
  pendingBuy: boolean;
  /** A sell was sent last batch and its fill has not been reported yet. */
  pendingSell: boolean;
}

/** Close history per symbol, as floats in USDC (for signal math only). */
const closes = new Map<string, number[]>();
/** Live position state per symbol, keyed by the position actually held. */
const assets = new Map<string, AssetState>();
/** Peak equity seen (quote units), for the drawdown guard. */
let peakEquity = 0n;
/** The guard has fired: no more trading this run. */
let halted = false;
/** Filled orders so far (counted for diagnostics on stderr only). */
let filledTrades = 0;

// ---------------------------------------------------------------- small helpers

/** Log return of a close series over `n` bars ending at the latest close, or null. */
function logReturn(series: number[], n: number): number | null {
  if (series.length <= n) return null;
  const now = series[series.length - 1];
  const then = series[series.length - 1 - n];
  if (now <= 0 || then <= 0) return null;
  return Math.log(now / then);
}

/** Simple moving average of the last `n` closes, or null. */
function sma(series: number[], n: number): number | null {
  if (series.length < n) return null;
  let sum = 0;
  for (let i = series.length - n; i < series.length; i++) sum += series[i];
  return sum / n;
}

/** The symbol's latest close in price-scale units, or null. */
function latestClose(state: BarsState, symbol: string): bigint | null {
  const bar = state.latest.get(symbol);
  return bar === undefined ? null : BigInt(bar.c);
}

/** The symbol's latest close as a float in USDC, or null. */
function latestCloseFloat(state: BarsState, symbol: string): number | null {
  const sym = state.symbols.get(symbol);
  const c = latestClose(state, symbol);
  if (sym === undefined || c === null) return null;
  return Number(c) / 10 ** sym.price_scale;
}

/** Average cost of the held position in price-scale units, from the SDK's cost basis. */
function avgCostFromBook(state: BarsState, symbol: string): bigint | null {
  const pos = state.positions.get(symbol);
  const sym = state.symbols.get(symbol);
  if (pos === undefined || sym === undefined || pos.qty === 0n) return null;
  // cost_quote_units / qty, converted back to price-scale units:
  // value = qty * price * 10^quote_scale / 10^(qty_scale + price_scale)
  //   => price = cost * 10^(qty_scale + price_scale) / (qty * 10^quote_scale)
  const num = pos.cost * 10n ** BigInt(sym.qty_scale + sym.price_scale);
  const den = pos.qty * 10n ** BigInt(state.hello.capital.quote_scale);
  if (den === 0n) return null;
  return num / den;
}

/** What `qty` of the symbol is worth at the latest close, in quote units. */
function positionValue(state: BarsState, symbol: string): bigint {
  const pos = state.positions.get(symbol);
  if (pos === undefined) return 0n;
  return state.value(symbol, pos.qty);
}

// ---------------------------------------------------------------- fill reconciliation

/** Update per-asset state from the fills reported in this batch. */
function reconcileFills(state: BarsState, batch: Batch): void {
  for (const fill of batch.fills as Fill[]) {
    const symbol = fill.symbol;
    const asset = assets.get(symbol);
    const held = state.positions.get(symbol);
    const qtyNow = held === undefined ? 0n : held.qty;
    const price = BigInt(fill.price);
    if (fill.status !== 'filled') {
      // Rejected order: drop the pending flags so the strategy can retry or forget.
      if (asset !== undefined) {
        asset.pendingBuy = false;
        asset.pendingSell = false;
        asset.awaitingAdd = false;
        if (fill.side === 'buy' && qtyNow === 0n) {
          // An entry buy that never filled: no position exists, forget the record.
          assets.delete(symbol);
        }
      }
      continue;
    }
    if (fill.side === 'buy') {
      filledTrades += 1;
      const book = avgCostFromBook(state, symbol);
      if (asset === undefined) {
        assets.set(symbol, {
          mode: 'trend',
          avgCost: price,
          peak: price,
          age: 0,
          adds: 0,
          awaitingAdd: false,
          outs: 0,
          pendingBuy: false,
          pendingSell: false,
        });
      } else {
        // Keep the SDK's cost basis as the source of truth for the blended cost.
        if (book !== null) asset.avgCost = book;
        if (price > asset.peak) asset.peak = price;
        // Only a fill that was sent as a pyramid add counts as an add; the entry
        // fill must leave adds at 0, or the pyramid would never fire.
        if (asset.awaitingAdd) {
          asset.adds = 1;
          asset.awaitingAdd = false;
        }
        asset.pendingBuy = false;
      }
    } else {
      filledTrades += 1;
      if (asset !== undefined) {
        asset.pendingSell = false;
        if (qtyNow === 0n) {
          // Position fully closed: forget it. (A partial scale-out keeps the record.)
          assets.delete(symbol);
        }
      }
    }
  }
}

// ---------------------------------------------------------------- order helpers

/** Build a buy of `notional` quote units of `symbol` at the latest close, or null. */
function makeBuy(state: BarsState, symbol: string, notional: bigint): OrderInput | null {
  const close = latestClose(state, symbol);
  if (close === null || notional < MIN_BUY) return null;
  return {
    symbol,
    side: 'buy',
    notional_quote_units: notional,
    max_slippage_bps: MAX_SLIPPAGE_BPS,
  };
}

/** Build a sell of `qty` units of `symbol`, or null if it is too small to matter. */
function makeSell(state: BarsState, symbol: string, qty: bigint): OrderInput | null {
  const pos = state.positions.get(symbol);
  const close = latestClose(state, symbol);
  if (pos === undefined || close === null || qty <= 0n) return null;
  if (qty >= pos.qty) {
    // Emptying the position is always allowed, however small.
    return { symbol, side: 'sell', qty: pos.qty, max_slippage_bps: MAX_SLIPPAGE_BPS };
  }
  const worth = state.value(symbol, qty);
  if (worth < MIN_NOTIONAL) return null;
  return { symbol, side: 'sell', qty, max_slippage_bps: MAX_SLIPPAGE_BPS };
}

/** Sell everything held in `symbol`, if anything is held. */
function sellAll(state: BarsState, symbol: string, orders: OrderInput[]): void {
  const pos = state.positions.get(symbol);
  if (pos === undefined || pos.qty === 0n) return;
  const order = makeSell(state, symbol, pos.qty);
  if (order !== null) orders.push(order);
}

// ---------------------------------------------------------------- the strategy

function onBatch(state: BarsState, batch: Batch): OrderInput[] {
  const orders: OrderInput[] = [];
  // hello.symbols is an array of symbol *objects*; the string list is their .symbol.
  const symbols = state.hello.symbols.map((s) => s.symbol);

  // Keep the close history up to date first: signals need the newest bar.
  for (const symbol of symbols) {
    const bar = state.latest.get(symbol);
    if (bar === undefined) continue;
    const sym = state.symbols.get(symbol);
    if (sym === undefined) continue;
    const series = closes.get(symbol) ?? [];
    series.push(Number(bar.c) / 10 ** sym.price_scale);
    closes.set(symbol, series);
  }

  reconcileFills(state, batch);

  // Drawdown guard bookkeeping.
  if (state.equity > peakEquity) peakEquity = state.equity;
  if (!halted && peakEquity > 0n) {
    const drop = (peakEquity - state.equity) * BPS / peakEquity;
    if (drop > BigInt(Math.round(GUARD_DD * 10_000))) {
      halted = true;
      for (const symbol of symbols) sellAll(state, symbol, orders);
      console.error(`[guard] drawdown ${(Number(drop) / 100).toFixed(2)}% — flattened, halted`);
      return orders;
    }
  }
  if (halted || state.warmingUp) return orders;

  // Cash available for new buys this batch (sells in this reply do not fund buys).
  let cashLeft = state.cash;

  for (const symbol of UNIVERSE) {
    const series = closes.get(symbol);
    if (series === undefined || series.length < 2) continue;
    const closeF = latestCloseFloat(state, symbol);
    const close = latestClose(state, symbol);
    if (closeF === null || close === null) continue;

    const pos = state.positions.get(symbol);
    const heldQty = pos === undefined ? 0n : pos.qty;
    const asset = assets.get(symbol);

    const r120 = logReturn(series, 120);
    const r30 = logReturn(series, 30);
    const r240 = logReturn(series, 240);

    // ---- flat: look for an entry
    if (heldQty === 0n) {
      if (asset !== undefined) assets.delete(symbol);
      let bought = false;
      // Trend entry: the 120-bar drift is up and the last 30 bars agree.
      if (r120 !== null && r120 > ENTER_R120 && (r30 === null || r30 > 0)) {
        const room = state.weightRoom(symbol);
        const notional = [cashLeft, (state.equity * BigInt(Math.round(SIZE0 * 1_000_000))) / 1_000_000n, room]
          .reduce((a, b) => (a < b ? a : b));
        const order = makeBuy(state, symbol, notional);
        if (order !== null) {
          orders.push(order);
          cashLeft -= notional;
          // Mark the intent now; the fill (and its real price) is recorded when reported.
          assets.set(symbol, {
            mode: 'trend',
            avgCost: close,
            peak: close,
            age: 0,
            adds: 0,
            awaitingAdd: false,
            outs: 0,
            pendingBuy: true,
            pendingSell: false,
          });
          bought = true;
        }
      }
      // Dip entry: in an uptrend, the price sits below its 60-bar average.
      if (!bought && r240 !== null && r240 > 0) {
        const m60 = sma(series, 60);
        if (m60 !== null && closeF < m60 * (1 - DIP_BELOW_SMA)) {
          const room = state.weightRoom(symbol);
          const notional = [cashLeft, (state.equity * BigInt(Math.round(SIZE0 * 1_000_000))) / 1_000_000n, room]
            .reduce((a, b) => (a < b ? a : b));
          const order = makeBuy(state, symbol, notional);
          if (order !== null) {
            orders.push(order);
            cashLeft -= notional;
            assets.set(symbol, {
              mode: 'dip',
              avgCost: close,
              peak: close,
              age: 0,
              adds: 1, // no pyramid for dip entries
              awaitingAdd: false,
              outs: 0,
              pendingBuy: true,
              pendingSell: false,
            });
          }
        }
      }
      continue;
    }

    // ---- holding: manage the position
    if (asset === undefined) {
      // A position exists but no record (should not happen): treat it as a trend
      // position entered at the book cost so the exits still work.
      const book = avgCostFromBook(state, symbol);
      assets.set(symbol, {
        mode: 'trend',
        avgCost: book === null ? close : book,
        peak: close,
        age: 0,
        adds: 1,
        awaitingAdd: false,
        outs: 0,
        pendingBuy: false,
        pendingSell: false,
      });
      continue;
    }
    asset.age += 1;
    if (close > asset.peak) asset.peak = close;

    if (asset.mode === 'trend') {
      // Pyramid once on continued strength, if the position cap allows it.
      if (asset.adds === 0 && !asset.pendingBuy && r120 !== null && r120 > ADD_R120) {
        const room = state.weightRoom(symbol);
        const notional = [cashLeft, (state.equity * BigInt(Math.round(SIZE_ADD * 1_000_000))) / 1_000_000n, room]
          .reduce((a, b) => (a < b ? a : b));
        const order = makeBuy(state, symbol, notional);
        if (order !== null) {
          orders.push(order);
          cashLeft -= notional;
          asset.pendingBuy = true;
          asset.awaitingAdd = true;
        }
      }

      // Scale out in slices above the average entry cost.
      const costF = Number(asset.avgCost) / 10 ** (state.symbols.get(symbol)?.price_scale ?? 7);
      let exited = false;
      if (asset.outs === 0 && closeF > costF * (1 + TAKE1)) {
        const order = makeSell(state, symbol, heldQty / 3n);
        if (order !== null) {
          orders.push(order);
          asset.outs = 1;
          asset.pendingSell = true;
        }
      } else if (asset.outs === 1 && closeF > costF * (1 + TAKE2)) {
        const order = makeSell(state, symbol, heldQty / 2n);
        if (order !== null) {
          orders.push(order);
          asset.outs = 2;
          asset.pendingSell = true;
        }
      }

      // Full exit: trend turned, short-term break, or trailing stop hit.
      const peakF = Number(asset.peak) / 10 ** (state.symbols.get(symbol)?.price_scale ?? 7);
      if (
        (r120 !== null && r120 < EXIT_R120) ||
        (r30 !== null && r30 < EXIT_R30) ||
        closeF < peakF * (1 - TRAIL)
      ) {
        sellAll(state, symbol, orders);
        exited = true;
      }
      if (exited && asset.pendingSell) {
        // The record is dropped when the full-exit fill is reported.
      }
    } else {
      // Dip mode: exit at the average, at take-profit, at stop-loss, or on expiry.
      const m60 = sma(series, 60);
      const costF = Number(asset.avgCost) / 10 ** (state.symbols.get(symbol)?.price_scale ?? 7);
      if (
        (m60 !== null && closeF >= m60) ||
        closeF > costF * (1 + DIP_TAKE) ||
        closeF < costF * (1 - DIP_STOP) ||
        asset.age >= DIP_MAX_HOLD
      ) {
        sellAll(state, symbol, orders);
      }
    }
  }

  return orders;
}

runBars({
  onBatch,
  onDone: (state) => {
    console.error(
      `[done] equity=${state.equity} filled_trades=${filledTrades} halted=${halted}`,
    );
  },
});
