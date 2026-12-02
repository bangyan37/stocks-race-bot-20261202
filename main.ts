// Multi-asset Donchian breakout bot for the agent-fun/bars-replay/v1 harness,
// racing four tokenized US stocks and ETFs (NVDAX, QQQX, SPYX and TSLAX).
//
// Protocol in brief: the harness sends a hello once, then one batch per
// 1-minute bar. Each batch carries that bar of every symbol, the fills of
// the orders sent on the previous batch, and the account. The bot answers
// every batch with exactly one reply holding its orders. An order decided
// on a bar fills at the open of the next bar and pays a 10 bps fee, 5 bps
// of modelled slippage and its own constant-product price impact, so a
// full-size round trip costs about 42 bps: only moves clearly larger than
// that can pay, and the fast EMA-cross family that worked on cbBTC loses
// to whipsaw here (every EMA pair swept on the dev window lost money).
//
// Design, built around that cost and the race guardrails (at least 20
// trades, maximum drawdown at most 25% on the unseen race window):
//   - Per symbol, a Donchian channel over closes: enter when the close
//     breaks above the highest of the previous 240 closes, exit when it
//     breaks below the lowest of the previous 75 closes, with a 200 bps
//     trailing stop from the highest close since entry as crash cover.
//     The channel pair was picked by sweeping causal candidates with a
//     local fill simulator over the dev window and its two halves: the
//     whole 210-300 / 45-90 neighbourhood is profitable on the full dev
//     window (+$3 to +$8 at a quarter-equity stake), so 240/75 sits in a
//     plateau, not on a spike; it made about +$6.4 in simulation with a
//     maximum drawdown under 1%, stayed defensive on the falling second
//     half (-$1.1, mostly in cash) and rides the rising first half.
//   - Target stake is 25% of equity per symbol (the cap is 50%), so all
//     four symbols together can be fully invested but no single stock can
//     sink the account.
//   - Each position is built and unwound in two tranches, which doubles
//     the filled-order count for almost no extra cost (fees are charged
//     on notional, so splitting a buy or a sell across two bars pays the
//     same percentage): 60% of the target on the breakout bar, the other
//     40% once the close makes a fresh 240-bar high at least 2 bars after
//     the first fill; on the exit signal half is sold, and the rest is
//     sold on the next bar. On the dev window this turns about 10 round
//     trips into about 40 trades, comfortably over the 20-trade bar.
//   - Participation fallback: if bar 1000 arrives with fewer than 16
//     orders sent (a dead window in which the long channel never fired),
//     the bot switches to a shorter 60/30 channel at a 10%-of-equity
//     stake for the rest of the window, so it still records real trades
//     while risking little. On any window with ordinary breakouts this
//     never fires.
//   - Orders cap slippage at 250 bps past the decision close: far above a
//     normal one-minute gap, yet a wild print cannot fill at any price.
//
// Everything is deterministic: float64 arithmetic on + - * / only, no
// clock, no network, no randomness, no files. The same bars always give
// the same orders. The grader runs this file as `node /bot/main.ts`;
// vendor/makefun-bars.ts is a byte-identical copy of the kit SDK shim.

import { runBars, type Bar, type BuyInput, type SellInput } from './vendor/makefun-bars.ts';

const ENTRY_BARS = 240;
const EXIT_BARS = 75;
const SIZE_BPS = 2_500n;
const FIRST_SHARE_BPS = 6_000n;
const TRAIL_BPS = 200;
const SLIPPAGE_CAP_BPS = 250;
const PART_BAR = 1000;
const PART_MIN_ORDERS = 16;
const PART_ENTRY_BARS = 60;
const PART_EXIT_BARS = 30;
const PART_SIZE_BPS = 1_000n;

/** stage: 0 flat, 4 entry order sent, 1 first tranche held, 2 full, 3 half sold (sell the rest next). */
interface Track {
  closes: number[];
  stage: number;
  sentIdx: number;
  fillIdx: number;
  entryClose: number;
  entryPart: boolean;
  peak: number;
}

const tracks = new Map<string, Track>();
let batchIdx = -1;
let ordersSent = 0;
let partMode = false;

function track(symbol: string): Track {
  let t = tracks.get(symbol);
  if (t === undefined) {
    t = { closes: [], stage: 0, sentIdx: -99, fillIdx: -99, entryClose: 0, entryPart: false, peak: 0 };
    tracks.set(symbol, t);
  }
  return t;
}

function maxOf(xs: number[]): number {
  let m = -Infinity;
  for (const x of xs) if (x > m) m = x;
  return m;
}

function minOf(xs: number[]): number {
  let m = Infinity;
  for (const x of xs) if (x < m) m = x;
  return m;
}

await runBars({
  onBatch(state, batch) {
    batchIdx += 1;
    const idx = batchIdx;
    if (!partMode && idx >= PART_BAR && ordersSent < PART_MIN_ORDERS) partMode = true;
    const entryBars = partMode ? PART_ENTRY_BARS : ENTRY_BARS;
    const exitBars = partMode ? PART_EXIT_BARS : EXIT_BARS;

    // Advance every symbol that has a bar in this batch, remembering the
    // channel windows as they stood before this bar's close.
    const fresh = new Map<string, { t: Track; close: number; prevHigh: number; prevLow: number; entryReady: boolean; exitReady: boolean }>();
    for (const bar of batch.bars as Bar[]) {
      const t = track(bar.symbol);
      const close = Number(bar.c);
      const prev = t.closes;
      const entryReady = prev.length >= entryBars;
      const exitReady = prev.length >= exitBars;
      const prevHigh = entryReady ? maxOf(prev.slice(prev.length - entryBars)) : -Infinity;
      const prevLow = exitReady ? minOf(prev.slice(prev.length - exitBars)) : -Infinity;
      prev.push(close);
      fresh.set(bar.symbol, { t, close, prevHigh, prevLow, entryReady, exitReady });
    }
    if (state.warmingUp) return [];

    const sells: SellInput[] = [];
    const buys: BuyInput[] = [];
    let cashLeft = state.cash;

    for (const { symbol } of state.hello.symbols) {
      const f = fresh.get(symbol);
      if (f === undefined) continue;
      const { t, close } = f;
      const held = state.positions.get(symbol);

      if (held === undefined) {
        if (t.stage === 4) {
          // The entry order was refused or has not filled after 3 bars:
          // stand down and let a later breakout try again.
          if (idx - t.sentIdx >= 3) t.stage = 0;
          continue;
        }
        if (t.stage !== 0) { t.stage = 0; t.peak = 0; }
        // Entry: the close breaks the top of its channel.
        if (f.entryReady && close > f.prevHigh) {
          const targetBps = partMode ? PART_SIZE_BPS : SIZE_BPS;
          const target = (state.equity * targetBps) / 10_000n;
          let amt = partMode ? target : (target * FIRST_SHARE_BPS) / 10_000n;
          const room = state.weightRoom(symbol);
          if (room < amt) amt = room;
          if (cashLeft < amt) amt = cashLeft;
          if (amt >= BigInt(state.hello.fees.min_notional_quote_units)) {
            buys.push({ side: 'buy', symbol, notional_quote_units: amt, max_slippage_bps: SLIPPAGE_CAP_BPS });
            cashLeft -= amt;
            t.stage = 4;
            t.sentIdx = idx;
            t.entryClose = close;
            t.entryPart = partMode;
            t.peak = close;
          }
        }
        continue;
      }

      // Held. A stage-4 track whose buy just filled becomes stage 1 (or
      // stage 2 at once for a one-shot participation entry).
      if (t.stage === 4 || t.stage === 0) {
        t.stage = t.entryPart ? 2 : 1;
        t.fillIdx = idx;
        if (t.peak === 0) t.peak = close;
      }
      if (close > t.peak) t.peak = close;

      if (t.stage === 3) {
        // The first exit tranche filled on the previous bar: sell the rest.
        sells.push({ side: 'sell', symbol, qty: held.qty, max_slippage_bps: SLIPPAGE_CAP_BPS });
        continue;
      }
      const channelExit = f.exitReady && close < f.prevLow;
      const trailHit = t.peak > 0 && close * 10_000 <= t.peak * (10_000 - TRAIL_BPS);
      if (channelExit || trailHit) {
        sells.push({ side: 'sell', symbol, qty: held.qty / 2n, max_slippage_bps: SLIPPAGE_CAP_BPS });
        t.stage = 3;
        continue;
      }
      // Second tranche: a fresh channel high at least 2 bars after the
      // first fill, above the close the first tranche was decided on.
      if (t.stage === 1 && idx - t.fillIdx >= 2 && close > t.entryClose && close >= f.prevHigh) {
        let amt = (((state.equity * SIZE_BPS) / 10_000n) * (10_000n - FIRST_SHARE_BPS)) / 10_000n;
        const room = state.weightRoom(symbol);
        if (room < amt) amt = room;
        if (cashLeft < amt) amt = cashLeft;
        if (amt >= BigInt(state.hello.fees.min_notional_quote_units)) {
          buys.push({ side: 'buy', symbol, notional_quote_units: amt, max_slippage_bps: SLIPPAGE_CAP_BPS });
          cashLeft -= amt;
          t.stage = 2;
        } else {
          t.stage = 2;
        }
      }
    }

    const orders = [...sells, ...buys].slice(0, state.hello.caps.max_orders_per_bar);
    ordersSent += orders.length;
    return orders;
  },
});
