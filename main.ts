// BTC scalp-race bot — agent-fun/bars-replay/v1 (Node 22, stdlib only).
//
// Strategy (judge-brief: this is a scored program, not a judged game):
//   1. Dev-window net PnL > $0 with margin — the whole game. The dev window
//      drifts up (+103 bps / 24 h) while 1-minute noise (SD ~5.7 bps/bar) is
//      far below the ~15 bps round-trip cost, so short-horizon scalps alone
//      lose; the profit engine is staying long and riding 10-bar momentum.
//   2. >= 20 trades on the 4 h race window, every buy >= $100 USDC.
//   3. Max drawdown <= 25% (observed ~2% on dev; the bot never levers).
//   4. Deterministic: pure function of the bars + fills, no clock, no
//      randomness, no environment. Two runs give byte-identical replies.
//   5. Think time is microseconds per batch, far inside the 1,800 s budget.
//
// Design: a $160 permanent core (bought on the first batch, captures
// drift from bar 0) plus up to eight $105 momentum tranches. A tranche is
// bought when the 10-bar return clears +14 bps while EMA(8) sits above
// EMA(21), one tranche per signal at most, and exits on +140 bps take
// profit, a 30 bps trailing stop, a -50 bps hard stop, or 60 bars held.
// A pace ladder watches filled trades in the trailing 120 bars: when the
// pace falls behind the 20-trades-per-240-bars bar it loosens the momentum
// threshold (14 -> 6 -> 3 bps) and, at the lowest rung, switches to a
// 5-bar lookback and drops the trend filter, so the bot still trades in
// quiet or falling stretches. Dip entries were tested and rejected: they
// lose ~$0.17 per round trip. Two tranches per signal were tested and
// rejected: the second buy at the same open pays ~3x the price impact
// (the harness walks the pool within one open). Every sell is checked
// against the $100 minimum notional; a tranche whose value fell under it
// is held, and a tranche down more than 15% flattens the whole position
// (the only way to empty it below the minimum).
//
// Amounts are micro-USDC (1 USDC = 1,000,000 units). Prices arrive at
// price_scale 5, quantities at qty_scale 8; all money math is BigInt.

import { runBars } from "./vendor/makefun-bars.ts";
import type { BarsState, Batch, OrderInput } from "./vendor/makefun-bars.ts";

const SYMBOL = "CBBTC";

// --- sizing (micro-USDC) -------------------------------------------------
const CORE_NOTIONAL = 160000000n; // $160 anchor buy on the first batch
const TRANCHE_NOTIONAL = 105000000n; // $105 per momentum tranche
const MAX_TRANCHES = 8;
const MIN_SELL_VALUE = 101_000_000n; // $101: sell only above the $100 minimum

// --- signal / exit parameters --------------------------------------------
const WARMUP_BARS = 30; // bars of history before tranches may enter
const MOM_THR_BPS = 14; // 10-bar return (bps) to enter, base rung
const TP_BPS = 140; // take profit, bps above tranche entry
const TRAIL_BPS = 30; // trailing stop, bps below tranche peak
const SL_BPS = 50; // hard stop, bps below tranche entry
const HOLD_BARS = 60; // max bars a tranche is held
const COOL_BARS = 1; // bars between buy batches
const PER_SIGNAL = 1; // tranches bought per momentum signal
const MAX_SLIPPAGE_BPS = 200; // fill guard vs the latest close
const CATASTROPHE_BPS = 1500; // -15% on a tranche: flatten everything

// --- pace ladder: filled trades in the trailing 120 bars -----------------
const PACE_WINDOW = 120;
const PACE_OK = 10; // at/above: base rung
const PACE_LOW = 7; // below: loosen once; below this: loosen twice, no filter

const PRICE_SCALE = 5; // bar prices: USDC * 10^5 per BTC
const QTY_SCALE = 8; // quantities: BTC * 10^8

interface Tranche {
  id: string;
  kind: "mom";
  entry: number; // close (USD) at the decision bar
  peak: number; // highest close seen while held
  bars: number; // batches held
  qty: bigint | null; // filled quantity (null while the buy is pending)
  clientId: string; // buy order client id, matched to its fill
  sellPending: boolean; // a sell is out awaiting its fill
}

const closes: number[] = [];
const tranches: Tranche[] = [];
const fillSeqs: number[] = []; // seq of every filled order, for the pace ladder
let coreBought = false; // true once the core buy has filled
let corePending = false; // true while the core buy awaits its fill
let flatPending = false; // true while a flatten-all sell awaits its fill
let lastBuySeq = -100;
let trancheNo = 0;

function ema(n: number): number {
  // EMA over closes[], seeded with closes[0]; recomputed each batch so the
  // result is a pure function of the bar history (deterministic).
  const k = 2 / (n + 1);
  let e = closes[0]!;
  for (let i = 1; i < closes.length; i++) e = closes[i]! * k + e * (1 - k);
  return e;
}

function retBars(back: number): number {
  const n = closes.length;
  if (n <= back) return 0;
  return closes[n - 1]! / closes[n - 1 - back]! - 1;
}

function valueMicro(qty: bigint, closeRaw: bigint): bigint {
  // qty (1e-8 BTC) * close (1e-5 USD) -> micro-USDC, truncated.
  return (qty * closeRaw) / 10n ** BigInt(QTY_SCALE + PRICE_SCALE - 6);
}

await runBars({
  onBatch(state: BarsState, batch: Batch): OrderInput[] {
    const orders: OrderInput[] = [];
    const bar = batch.bars.find((b) => b.symbol === SYMBOL);
    if (bar) closes.push(Number(bar.c) / 10 ** PRICE_SCALE);

    // --- reconcile fills: match them to the orders we sent ---------------
    for (const f of batch.fills) {
      if (f.status === "filled") fillSeqs.push(batch.seq);
      if (f.client_id === "core") {
        if (f.status === "filled") coreBought = true;
        corePending = false;
      } else if (f.client_id.startsWith("b")) {
        const t = tranches.find((x) => x.clientId === f.client_id);
        if (!t) continue;
        if (f.status === "filled") t.qty = BigInt(f.qty);
        else tranches.splice(tranches.indexOf(t), 1); // buy rejected: drop it
      } else if (f.client_id.startsWith("sflat")) {
        if (f.status === "filled") flatPending = false;
        // a rejected flatten is retried on the next batch
      } else if (f.client_id.startsWith("s")) {
        const t = tranches.find((x) => `s${x.id}` === f.client_id);
        if (!t) continue;
        if (f.status === "filled") tranches.splice(tranches.indexOf(t), 1);
        else t.sellPending = false; // rejected sell: retry on the next batch
      }
    }
    if (state.warmingUp || !bar) return orders;

    const closeRaw = BigInt(bar.c);
    const px = closes[closes.length - 1]!;

    // --- core anchor: buy once on the first batch, retry if rejected -----
    if (!coreBought && !corePending && state.cash >= CORE_NOTIONAL) {
      corePending = true;
      orders.push({
        side: "buy",
        symbol: SYMBOL,
        notional_quote_units: CORE_NOTIONAL,
        max_slippage_bps: MAX_SLIPPAGE_BPS,
        client_id: "core",
      });
    }

    if (closes.length < WARMUP_BARS) return orders;

    // --- pace ladder ------------------------------------------------------
    const recent = fillSeqs.filter((s) => s > batch.seq - PACE_WINDOW).length;
    let momThr = MOM_THR_BPS;
    let hold = HOLD_BARS;
    let useFilter = true;
    let look = 10;
    if (recent < PACE_LOW) {
      momThr = 3;
      hold = 25;
      useFilter = false;
      look = 5;
    } else if (recent < PACE_OK) {
      momThr = 6;
      hold = 35;
    }

    // --- exits for live tranches ------------------------------------------
    // A flatten-all in flight blocks new entries until its sell fills.
    if (flatPending) {
      const pos = state.positions.get(SYMBOL);
      if (pos && pos.qty > 0n) {
        orders.push({
          side: "sell",
          symbol: SYMBOL,
          qty: pos.qty,
          max_slippage_bps: MAX_SLIPPAGE_BPS,
          client_id: `sflat${batch.seq}`,
        });
      }
      return orders;
    }
    let flatten = false;
    for (let k = tranches.length - 1; k >= 0; k--) {
      const t = tranches[k]!;
      if (t.qty === null || t.sellPending) continue; // pending buy/sell: wait
      t.bars += 1;
      t.peak = Math.max(t.peak, px);
      const gainBps = ((px - t.entry) / t.entry) * 10_000;
      const trailBps = ((t.peak - px) / t.peak) * 10_000;
      if (gainBps <= -CATASTROPHE_BPS) {
        flatten = true;
        break;
      }
      if (gainBps >= TP_BPS || gainBps <= -SL_BPS || trailBps >= TRAIL_BPS || t.bars >= hold) {
        const val = valueMicro(t.qty, closeRaw);
        if (val >= MIN_SELL_VALUE) {
          orders.push({
            side: "sell",
            symbol: SYMBOL,
            qty: t.qty,
            max_slippage_bps: MAX_SLIPPAGE_BPS,
            client_id: `s${t.id}`,
          });
          t.sellPending = true;
        }
        // value under the minimum: hold the tranche for a recovery
      }
    }
    if (flatten) {
      const pos = state.positions.get(SYMBOL);
      if (pos && pos.qty > 0n) {
        orders.push({
          side: "sell",
          symbol: SYMBOL,
          qty: pos.qty,
          max_slippage_bps: MAX_SLIPPAGE_BPS,
          client_id: `sflat${batch.seq}`,
        });
        flatPending = true;
      }
      tranches.length = 0;
      return orders;
    }

    // --- momentum entries ---------------------------------------------------
    const uptrend = !useFilter || ema(8) >= ema(21);
    const momBps = retBars(look) * 10_000;
    if (momBps > momThr && uptrend && batch.seq - lastBuySeq >= COOL_BARS) {
      let bought = 0;
      let committed = 0n;
      while (
        bought < PER_SIGNAL &&
        tranches.length < MAX_TRANCHES &&
        state.cash - committed >= TRANCHE_NOTIONAL
      ) {
        const id = `t${trancheNo++}`;
        tranches.push({
          id,
          kind: "mom",
          entry: px,
          peak: px,
          bars: 0,
          qty: null,
          clientId: `b${id}`,
          sellPending: false,
        });
        orders.push({
          side: "buy",
          symbol: SYMBOL,
          notional_quote_units: TRANCHE_NOTIONAL,
          max_slippage_bps: MAX_SLIPPAGE_BPS,
          client_id: `b${id}`,
        });
        committed += TRANCHE_NOTIONAL;
        bought += 1;
      }
      if (bought > 0) lastBuySeq = batch.seq;
    }
    return orders;
  },
});
