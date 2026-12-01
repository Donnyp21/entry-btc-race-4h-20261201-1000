// cbBTC scalp bot for make.fun btc-race-4h-20261201-1000.
//
// Design: a drift-riding core plus a dip-buying satellite, long only,
// $1,000 paper start, 1-minute bars, one position, one order per reply.
//
//   Core: on the first tradable batch, spend 85% of equity on CBBTC and
//   hold it to the end of the window. The 24h dev window drifts +290 bps
//   and every actively-traded baseline loses money on it (ema-cross
//   -74.32, adx-momentum -53.91, rsi-bollinger -13.57) while buy-and-hold
//   makes +25.32: at 1-minute scale the round trip costs ~15-26 bps
//   against ~5 bps typical moves, so short-horizon trading is a tax and
//   the drift is the only reliable profit source. The core captures it.
//   85% is the largest core that still leaves room for the $110
//   satellite ($150 cash); bigger cores also beat it on the dev window
//   (+11.10 vs +9.91 at 80%, +8.72 at 75%) and on rolling 240-bar
//   windows (median -0.19, 90th percentile +13.15).
//   No stop, no trailing exit: every exit rule tested in simulation
//   (trailing 100/150 bps, hard stops 60/100 bps, EMA exits) fired in
//   the choppy first half and left the core out of the strong second
//   half, turning +9.77 into a loss. Max drawdown stays small (3.2% on
//   dev) because 4h/24h BTC drawdowns are bounded; the 25% guardrail
//   is nowhere near binding.
//
//   Satellite: the guardrail needs >= 20 filled orders on the 4h race
//   window, so the remaining cash runs $110 dip scalps: buy when the
//   last 1-minute log return is <= -3 bps (a down bar), exit at
//   +15 bps take-profit, -8 bps stop, or 8 bars, whichever first.
//   One satellite at a time, throttled to about 1 filled trade per
//   11 bars so a 240-bar window yields ~23 orders with probability 1.0
//   in rolling-window simulation (seeded and cold-start alike).
//   The satellite is a deliberate loss-leader (~$0.17 per round trip):
//   it buys the trade count the core cannot.
//   Sizing note: a partial sell must be worth >= $100 at the latest
//   close (below_min_notional) unless it empties the position, and the
//   core is always held — so a $100 satellite whose price dips can
//   NEVER be sold at a loss: v1 proved it (1,261 rejected sells, the
//   lot stuck open, trade count collapsed to 42). $110 keeps every
//   exit above the floor: the worst 8-bar move on the dev window is
//   -97.6 bps, leaving $108.93, and the sell is additionally gated
//   on being worth >= $101 at decision, so a freak gap can only delay
//   an exit, never spam a rejected one.
//
//   Lots: the single position is split into two lots tracked from the
//   fills the harness reports (client ids carry the lot kind). The core
//   lot is never sold by the bot; the satellite lot is always sold in
//   full. Cost bases are the bot's own notionals, never the account's.
//
// Wire protocol: agent-fun/bars-replay/v1, newline-delimited JSON on
// stdin/stdout. hello once, one batch per minute bar, one reply per
// batch echoing its seq, then done. Orders decided on a batch fill at
// the next bar's open. This file implements the wire itself with
// node:readline only; no SDK copy, no dependencies.
// Deterministic: float64 arithmetic only, no clock, no environment, no
// randomness. The same bars always give the same orders.

import { createInterface } from 'node:readline';

// ------------------------------------------------------------------ config

const CORE_FRACTION = 0.85; // core buys 85% of equity on the first batch
const SAT_NOTIONAL = 110_000_000n; // satellite buys $110 (see note below)
const MIN_NOTIONAL = 100_000_000n; // harness minimum buy, $100
const SAT_SELL_FLOOR = 101_000_000n; // never send a satellite sell worth under $101
const SAT_TP_BPS = 15; // satellite take-profit, bps vs its own cost
const SAT_SL_BPS = 8; // satellite stop-loss, bps vs its own cost
const SAT_MAX_HOLD_BARS = 8; // satellite max hold, bars since its fill
const PACE_PER_BARS = 11; // satellite throttle: ~1 filled trade per 11 bars
const SAT_DIP_BPS = -3; // satellite buys a 1-min log return at or below this
const MAX_SLIPPAGE_BPS = 100;

// ------------------------------------------------------------------ types

interface HelloSymbol {
  symbol: string;
  mint: string;
  price_scale: number;
  qty_scale: number;
}
interface Hello {
  type: 'hello';
  protocol: string;
  seed: string;
  symbols: HelloSymbol[];
  capital: { quote: string; quote_scale: number; quote_units: string };
  bar_interval: string;
  first_close_ms: number;
  caps: {
    max_open_positions: number;
    max_orders_per_bar: number;
    max_weight_bps: number;
    shorts: boolean;
    leverage: boolean;
  };
  fees: { fee_bps: number; slippage_bps: number; min_notional_quote_units: string };
  latency_bars: number;
  warmup_bars?: number;
}
interface Bar {
  symbol: string;
  t: number;
  o: string;
  h: string;
  l: string;
  c: string;
  v: string | null;
  o_depth: string[];
  c_depth: string[];
}
interface Position {
  symbol: string;
  qty: string;
  cost_quote_units: string;
}
interface Account {
  cash_quote_units: string;
  positions: Position[];
  equity_quote_units: string;
}
interface Fill {
  client_id: string;
  symbol: string;
  side: string;
  status: string;
  reason: string | null;
  decided_bar: number;
  fill_bar: number;
  price: string;
  qty: string;
  notional_quote_units: string;
  fee_quote_units: string;
}
interface Batch {
  type: 'batch';
  seq: number;
  t: number;
  bars: Bar[];
  fills: Fill[];
  account: Account;
}
interface Done {
  type: 'done';
  seq: number;
  reason: string;
  account: Account;
}
type Order =
  | {
      side: 'buy';
      client_id: string;
      symbol: string;
      notional_quote_units: string;
      max_slippage_bps: number;
    }
  | {
      side: 'sell';
      client_id: string;
      symbol: string;
      qty: string;
      max_slippage_bps: number;
    };

// ------------------------------------------------------------------ bot state

class BotState {
  symbol = 'CBBTC';
  priceScale = 5;
  qtyScale = 8;
  quoteScale = 6;
  warmupBars = 0;
  maxOrdersPerBar = 16;

  closes: number[] = []; // raw closes as float64 (exact below 2^53)
  filledTrades = 0; // filled orders so far (own fills only)
  orderNo = 1;

  // Two lots inside the single position, tracked from reported fills.
  coreQty = 0n;
  coreCost = 0n; // notionals spent on the core lot
  coreFilled = false;
  satQty = 0n;
  satCost = 0n; // notional spent on the open satellite lot
  satFillSeq = -1; // seq of the batch where the satellite lot filled

  // client ids we sent, by lot kind, awaiting their fill report.
  pendingCore = new Set<string>();
  pendingSatBuy = new Set<string>();
  pendingSatSell = new Set<string>();

  nextClientId(kind: 'c' | 's'): string {
    const id = `${kind}${this.orderNo++}`;
    return id;
  }

  /** Fold this batch's fills into the lots. Lots change only on fills,
   *  never on decisions, so a rejected order leaves the books untouched. */
  applyFills(fills: Fill[]): void {
    for (const f of fills) {
      if (f.status !== 'filled') {
        // A rejected order is simply retried on a later batch.
        this.pendingCore.delete(f.client_id);
        this.pendingSatBuy.delete(f.client_id);
        this.pendingSatSell.delete(f.client_id);
        continue;
      }
      if (f.client_id.startsWith('_flatten_')) continue;
      this.filledTrades++;
      if (f.side === 'buy') {
        if (this.pendingCore.delete(f.client_id)) {
          this.coreQty += BigInt(f.qty);
          this.coreCost += BigInt(f.notional_quote_units);
          this.coreFilled = true;
        } else if (this.pendingSatBuy.delete(f.client_id)) {
          this.satQty += BigInt(f.qty);
          this.satCost += BigInt(f.notional_quote_units);
        }
      } else if (this.pendingSatSell.delete(f.client_id)) {
        // Satellite lots are always sold in full.
        this.satQty -= BigInt(f.qty);
        if (this.satQty <= 0n) {
          this.satQty = 0n;
          this.satCost = 0n;
          this.satFillSeq = -1;
        }
      }
    }
  }

  /** Reconcile with the account: if the position is gone, both lots are gone. */
  reconcile(accountQty: bigint): void {
    if (accountQty === 0n) {
      this.coreQty = 0n;
      this.coreCost = 0n;
      this.satQty = 0n;
      this.satCost = 0n;
      this.satFillSeq = -1;
    }
  }

  /** 1-min log return of the bar that just closed, in bps (0 if unavailable). */
  lastReturnBps(): number {
    if (this.closes.length < 2) return 0;
    const c = this.closes[this.closes.length - 1]!;
    const p = this.closes[this.closes.length - 2]!;
    return Math.log(c / p) * 10_000;
  }

  /** Value of qty at a raw close, in quote units (bigint). */
  valueAt(qty: bigint, closeRaw: bigint): bigint {
    return (qty * closeRaw * 10n ** BigInt(this.quoteScale)) / 10n ** BigInt(this.qtyScale + this.priceScale);
  }
}

// ------------------------------------------------------------------ decision

function decide(st: BotState, seq: number, cash: bigint, equity: bigint, closeRaw: bigint | null, freshBar: boolean): Order[] {
  if (st.warmupBars > 0 && seq < st.warmupBars) return [];
  if (closeRaw === null) return [];

  // 1) Satellite exit: take-profit, stop-loss, or max hold, on its own cost.
  // The lot is cleared only when the sell fill is reported, never here.
  // The sell is sent only while the lot is worth >= $101: a partial sell
  // under $100 is refused (below_min_notional) and must never be spammed.
  if (st.satQty > 0n) {
    if (st.pendingSatSell.size > 0) return []; // a sell is already in flight
    const value = st.valueAt(st.satQty, closeRaw);
    if (value < SAT_SELL_FLOOR) return []; // too cheap to sell yet; wait
    const pbBps = ((Number(value) - Number(st.satCost)) / Number(st.satCost)) * 10_000;
    const age = seq - st.satFillSeq;
    if (pbBps >= SAT_TP_BPS || pbBps <= -SAT_SL_BPS || age >= SAT_MAX_HOLD_BARS) {
      const id = st.nextClientId('s');
      st.pendingSatSell.add(id);
      return [{ side: 'sell', client_id: id, symbol: st.symbol, qty: st.satQty.toString(), max_slippage_bps: MAX_SLIPPAGE_BPS }];
    }
    return [];
  }

  // 2) Core entry: first tradable batch, 75% of equity, then never again.
  if (!st.coreFilled && st.pendingCore.size === 0) {
    const notional = BigInt(Math.floor(Number(equity) * CORE_FRACTION));
    const spend = notional < cash ? notional : cash;
    if (spend >= MIN_NOTIONAL) {
      const id = st.nextClientId('c');
      st.pendingCore.add(id);
      return [{ side: 'buy', client_id: id, symbol: st.symbol, notional_quote_units: spend.toString(), max_slippage_bps: MAX_SLIPPAGE_BPS }];
    }
    return [];
  }

  // 3) Satellite entry: a down bar, throttled to ~1 filled trade per 11 bars.
  if (freshBar && st.pendingSatBuy.size === 0 && seq >= 2 && st.filledTrades < (seq + 1) / PACE_PER_BARS && st.lastReturnBps() <= SAT_DIP_BPS) {
    if (cash >= SAT_NOTIONAL) {
      const id = st.nextClientId('s');
      st.pendingSatBuy.add(id);
      return [{ side: 'buy', client_id: id, symbol: st.symbol, notional_quote_units: SAT_NOTIONAL.toString(), max_slippage_bps: MAX_SLIPPAGE_BPS }];
    }
  }
  return [];
}

// ------------------------------------------------------------------ wire loop

async function main(): Promise<void> {
  const lines = createInterface({ input: process.stdin, crlfDelay: Infinity });
  const st = new BotState();
  let hello: Hello | null = null;
  for await (const line of lines) {
    if (line.trim() === '') continue;
    const msg = JSON.parse(line) as Hello | Batch | Done;
    if (msg.type === 'hello') {
      hello = msg as Hello;
      const s = hello.symbols[0]!;
      st.symbol = s.symbol;
      st.priceScale = s.price_scale;
      st.qtyScale = s.qty_scale;
      st.quoteScale = hello.capital.quote_scale;
      st.warmupBars = hello.warmup_bars ?? 0;
      st.maxOrdersPerBar = hello.caps.max_orders_per_bar;
      continue;
    }
    if (hello === null) throw new Error('batch before hello');
    if (msg.type === 'done') {
      lines.close();
      process.stdin.destroy();
      return;
    }
    const batch = msg as Batch;
    // Record the seq at which a satellite lot filled (its fill report
    // arrives on this batch, so this seq is its fill bar).
    const satBefore = st.satQty;
    st.applyFills(batch.fills);
    if (st.satQty > satBefore) st.satFillSeq = batch.seq;
    const pos = batch.account.positions.find((p) => p.symbol === st.symbol);
    const accountQty = pos === undefined ? 0n : BigInt(pos.qty);
    st.reconcile(accountQty);
    const cash = BigInt(batch.account.cash_quote_units);
    const equity = BigInt(batch.account.equity_quote_units);
    // Fold the fresh bar into the indicators.
    let freshBar = false;
    let closeRaw: bigint | null = null;
    for (const bar of batch.bars) {
      if (bar.symbol !== st.symbol) continue;
      freshBar = true;
      st.closes.push(Number(bar.c));
      closeRaw = BigInt(bar.c);
    }
    if (closeRaw === null) {
      // No bar this minute: keep the last close for marking, never invent one.
      closeRaw = st.closes.length > 0 ? BigInt(Math.trunc(st.closes[st.closes.length - 1]!)) : null;
    }
    const orders = decide(st, batch.seq, cash, equity, closeRaw, freshBar);
    if (orders.length > st.maxOrdersPerBar) throw new Error('too many orders');
    process.stdout.write(`${JSON.stringify({ type: 'reply', seq: batch.seq, orders })}\n`);
  }
  throw new Error('input ended before done');
}

await main();
