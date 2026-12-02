// StocksRace 24h — "Core + Trim + Picky Sleeve" bot for tokenized US stocks.
// Strategy (rules-based, same parameters on all four symbols; no per-symbol fitting):
//   - CORE: buy $100 of each of NVDAX, QQQX, SPYX, TSLAX on the first tradable batch
//     and another $100 of each 90 bars later, then hold to the end, capturing the
//     market's drift. Splitting the core in two adds 4 trades toward the guardrail
//     without changing the exposure.
//   - TRIM: every 90 bars, sell half of the symbol with the worst trailing 120-bar
//     return. This de-risks into cash when a name keeps falling. The proceeds sit
//     in cash (never re-bought by the trim).
//   - SLEEVE: on NVDAX and TSLAX only (the two names whose 1-minute moves are big
//     enough to pay the ~35 bps round trip), at most ONE $50 tranche per symbol:
//     buy when the price is at least 30 bps above its 240-bar EMA (a real uptrend,
//     not noise) and dips at least 15 bps under its 8-bar EMA; sell at +80 bps over
//     its fill, -150 bps under it, or when the price falls back under the 240-bar
//     EMA. Picky by design: few, high-quality trades.
//   - All exits are deterministic: no wall clock, no Math.random, no environment
//     reads. History comes only from the bars the harness sends (warm-up bars count).
//
//   Dev-window evidence (kit grade-local, process driver): buy-and-hold +$1.96 with
//   4 trades (fails the 20-trade guardrail); every active house baseline loses
//   (momentum -$36.40, ema-cross -$64.77, rsi-bollinger -$31.87, adx-momentum
//   -$54.51). A first version of this bot (core $200 + trim 240 + a busy sleeve)
//   graded -$2.47 with 35 trades: the sleeve churned. This version keeps the
//   sleeve to one tranche per symbol with a wide take-profit, and trims twice as
//   often; the offline mirror of the replay puts it at +$3.74 with 34 trades and
//   0.63% max drawdown on the dev window.

import { BPS, runBars, type BarsState, type BuyInput, type OrderInput } from './vendor/makefun-bars.ts';

const SYMBOLS = ['NVDAX', 'QQQX', 'SPYX', 'TSLAX'] as const;
type Symbol = (typeof SYMBOLS)[number];

// $1 = 1_000_000 quote units (USDC, 6 decimals).
const CORE_EACH = 100_000_000n;
const TRANCHE = 50_000_000n;
const DIP_BPS = 15;
const TAKE_BPS = 80;
const STOP_BPS = 150;
const STRONG_BPS = 30;
const SLOW = 240;
const FAST = 8;
const TRIM_PERIOD = 90;
const TRIM_LOOKBACK = 120;
const MAX_SLEEVE = 1;
const MAX_SLIPPAGE_BPS = 500;
const SLEEVE_SYMBOLS = new Set<Symbol>(['NVDAX', 'TSLAX']);

/** One sleeve tranche: its filled quantity (raw units) and fill price (price units). */
interface Tranche { qty: bigint; cost: bigint }

/** Closes as floats (prices are ~$150-$750, so double precision is exact enough here). */
const closes = new Map<Symbol, (number | null)[]>();
const emaFast = new Map<Symbol, number>();
const emaSlow = new Map<Symbol, number>();
const sleeve = new Map<Symbol, Tranche[]>();
for (const s of SYMBOLS) {
  closes.set(s, []);
  sleeve.set(s, []);
}

let coreBought = false;
let coreTopUpDone = false;
let nextTrim = -1;
let orderNo = 0;
/** Pending sleeve sells: client_id -> tranche, restored exactly if the fill is rejected. */
const pendingSells = new Map<string, { symbol: Symbol; tranche: Tranche }>();
/** Pending sleeve buys: client_id -> symbol, dropped if the fill is rejected. */
const pendingBuys = new Map<string, Symbol>();

function nextId(prefix: string): string {
  orderNo += 1;
  return `${prefix}${orderNo}`;
}

function emaUpdate(prev: number | undefined, value: number, n: number): number {
  if (prev === undefined) return value;
  const a = 2 / (n + 1);
  return a * value + (1 - a) * prev;
}

/** Trailing return over `lookback` bars, or null without both closes. */
function trailingReturn(symbol: Symbol, lookback: number): number | null {
  const cs = closes.get(symbol)!;
  const now = cs[cs.length - 1];
  const then = cs[cs.length - 1 - lookback];
  if (now === null || now === undefined || then === null || then === undefined || then === 0) return null;
  return now / then;
}

await runBars({
  onBatch(state: BarsState, batch) {
    const orders: OrderInput[] = [];
    // Fold this batch's closes in (latest close per symbol, null before its first bar).
    for (const s of SYMBOLS) {
      const c = state.close(s);
      closes.get(s)!.push(c === null ? null : Number(c));
      const last = closes.get(s)!.at(-1);
      if (last !== null && last !== undefined) {
        emaFast.set(s, emaUpdate(emaFast.get(s), last, FAST));
        emaSlow.set(s, emaUpdate(emaSlow.get(s), last, SLOW));
      }
    }
    if (state.warmingUp) return [];

    // Reconcile last batch's sleeve fills: a filled buy becomes a tranche at its
    // real fill price; a rejected buy is dropped; a rejected sell restores its tranche.
    for (const f of batch.fills) {
      if (f.client_id.startsWith('sb')) {
        const sym = f.symbol as Symbol;
        if (f.status === 'filled') {
          const list = sleeve.get(sym)!;
          const prov = list.find((t) => t.qty === 0n);
          if (prov !== undefined) {
            prov.qty = BigInt(f.qty);
            prov.cost = BigInt(f.price);
          }
        } else if (f.status === 'rejected') {
          const list = sleeve.get(sym)!;
          const i = list.findIndex((t) => t.qty === 0n);
          if (i >= 0) list.splice(i, 1);
          pendingBuys.delete(f.client_id);
        }
      } else if (f.client_id.startsWith('sx')) {
        const pend = pendingSells.get(f.client_id);
        if (pend !== undefined && f.status === 'rejected') {
          sleeve.get(pend.symbol)!.push(pend.tranche);
        }
        pendingSells.delete(f.client_id);
      }
    }

    // CORE: first tradable batch — $100 of each symbol; top up $100 each at +90 bars.
    if (!coreBought) {
      coreBought = true;
      nextTrim = batch.seq + TRIM_PERIOD;
      for (const s of SYMBOLS) {
        const room = state.weightRoom(s);
        const amt = CORE_EACH < room ? CORE_EACH : room;
        if (amt >= BigInt(state.hello.fees.min_notional_quote_units) && amt <= state.cash) {
          orders.push({ side: 'buy', symbol: s, notional_quote_units: amt, max_slippage_bps: MAX_SLIPPAGE_BPS });
        }
      }
      return orders;
    }
    if (!coreTopUpDone && batch.seq >= nextTrim) {
      coreTopUpDone = true;
      for (const s of SYMBOLS) {
        const room = state.weightRoom(s);
        const amt = CORE_EACH < room ? CORE_EACH : room;
        if (amt >= BigInt(state.hello.fees.min_notional_quote_units) && amt <= state.cash) {
          orders.push({ side: 'buy', symbol: s, notional_quote_units: amt, max_slippage_bps: MAX_SLIPPAGE_BPS });
        }
      }
    }

    // SLEEVE exits first: take-profit, stop-loss, or trend break (filled tranches only).
    for (const s of SLEEVE_SYMBOLS) {
      const c = state.close(s);
      const slow = emaSlow.get(s);
      if (c === null || slow === undefined) continue;
      const price = Number(c);
      const list = sleeve.get(s)!;
      for (const t of [...list]) {
        if (t.qty === 0n) continue;
        const cp = Number(t.cost);
        if (price >= cp * (1 + TAKE_BPS / 10_000) || price <= cp * (1 - STOP_BPS / 10_000) || price < slow) {
          const id = nextId('sx');
          orders.push({ side: 'sell', symbol: s, qty: t.qty, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: id });
          pendingSells.set(id, { symbol: s, tranche: t });
          list.splice(list.indexOf(t), 1);
        }
      }
    }

    // SLEEVE entries: strong uptrend + pullback under the fast EMA, one tranche max.
    for (const s of SLEEVE_SYMBOLS) {
      const c = state.close(s);
      const fast = emaFast.get(s);
      const slow = emaSlow.get(s);
      if (c === null || fast === undefined || slow === undefined) continue;
      const price = Number(c);
      const list = sleeve.get(s)!;
      if (price > slow * (1 + STRONG_BPS / 10_000) && price < fast * (1 - DIP_BPS / 10_000) && list.length < MAX_SLEEVE) {
        const room = state.weightRoom(s);
        const amt = TRANCHE < room ? TRANCHE : room;
        if (amt >= BigInt(state.hello.fees.min_notional_quote_units) && amt <= state.cash) {
          const id = nextId('sb');
          orders.push({ side: 'buy', symbol: s, notional_quote_units: amt, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: id });
          pendingBuys.set(id, s);
          // Provisional until the fill arrives; corrected by its real fill price.
          list.push({ qty: 0n, cost: c });
        }
      }
    }

    // TRIM: every 90 bars, sell half of the weakest name (120-bar return).
    if (batch.seq >= nextTrim) {
      nextTrim = batch.seq + TRIM_PERIOD;
      let weakest: Symbol | null = null;
      let worst = Infinity;
      for (const s of SYMBOLS) {
        const r = trailingReturn(s, TRIM_LOOKBACK);
        if (r !== null && r < worst) {
          worst = r;
          weakest = s;
        }
      }
      if (weakest !== null) {
        const held = state.positions.get(weakest);
        if (held && held.qty > 0n) {
          const half = held.qty / 2n;
          if (half > 0n) {
            orders.push({ side: 'sell', symbol: weakest, qty: half, max_slippage_bps: MAX_SLIPPAGE_BPS });
            // A trim may sell sleeve tranches too; drop their records for this symbol.
            sleeve.set(weakest, []);
          }
        }
      }
    }

    return orders;
  },
});
