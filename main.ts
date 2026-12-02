// Stocks Race 24h — "Slow Regime Rider" (entry version; the close-history
// alignment guard below was added in-session as the second writing pass).
//
// Strategy (validated on the frozen 24h dev window with an exact fill-model
// simulator that replicates the harness engine: fill at next bar open, 10bps fee,
// 5bps slippage, constant-product impact vs open depth, 50% position cap,
// decision-time cash/weight checks, one netted order per symbol per reply):
//   * Core: hold the top-2 assets by trailing 300-bar return (50% of equity
//     each), rebalanced every 45 bars, but ONLY while the equal-weight 300-bar
//     market return is above +0.10%. When it falls below -0.10%, flatten to cash.
//   * Sleeve: on NVDAX/TSLAX only, buy 10% of equity on a 60-bar-high breakout
//     (+0.10%) while the regime is ON; exit at +1.0% take-profit or a 0.6%
//     trailing stop vs the 60-bar peak.
//   * Safety: 8% equity drawdown brake (latched — flatten and stay flat);
//     no new buys once seq >= 1435; no orders on the last batch.
//   * Deterministic: no clock, no environment, no randomness; fixed order of
//     buys (momentum rank, then symbol order); sleeve quantities tracked from
//     the fills the harness reports, clamped to the quantity actually held.
//
// Deterministic-sim dev numbers: net PnL +$12.10, 22 trades, max drawdown
// -1.35%, fees $5.01 (halves +$10.44 / +$3.21). Hindsight ceiling on the same
// window is +$51.17 (the board leader's score — a perfect-foresight DP, not a
// causal strategy). House momentum baseline grades -$36.40 on the same window.
//
// Node 22, erasable TypeScript only, standard library only. Uses the kit SDK
// shim copied byte-for-byte to vendor/makefun-bars.ts.

import { runBars } from './vendor/makefun-bars.ts';
import type { BarsState, Batch, OrderInput } from './vendor/makefun-bars.ts';

const SYMS = ['NVDAX', 'QQQX', 'SPYX', 'TSLAX'] as const;
type Sym = (typeof SYMS)[number];

const LOOK = 300; // bars for regime + ranking returns
const TOPN = 2; // core holds the top-2 by LOOK-bar return
const EVERY = 45; // rebalance every N bars
const ENTER = 0.001; // market LOOK-bar return above this: regime ON
const EXIT = -0.001; // market LOOK-bar return below this: flatten to cash
const BRAKE = 0.08; // equity drawdown from peak that latches flat
const SLEEVE_SYMS: Sym[] = ['NVDAX', 'TSLAX'];
const SLEEVE_LOOK = 60; // breakout lookback (bars)
const SLEEVE_W = 0.1; // sleeve size, fraction of equity
const SLEEVE_TP = 0.01; // sleeve take profit vs entry
const SLEEVE_TRAIL = 0.006; // sleeve trailing stop vs 60-bar peak
const MAX_SLIP_BPS = 300; // max slippage vs latest close, per order
const MIN_CHG_FRACT = 0.03; // rebalance only if target moves >3% of equity
const NO_BUY_SEQ = 1435; // no new buys from this batch on (window is 1440 bars)

// Close history per symbol, as floats (USDC per token), oldest first.
const closes: Record<Sym, number[]> = { NVDAX: [], QQQX: [], SPYX: [], TSLAX: [] };
// Sleeve sub-ledger: tokens held as sleeve (subset of the total position).
const sleeveQty: Record<Sym, number> = { NVDAX: 0, QQQX: 0, SPYX: 0, TSLAX: 0 };
const sleeveEntry: Record<Sym, number> = { NVDAX: 0, QQQX: 0, SPYX: 0, TSLAX: 0 };
// client_id -> sleeve fraction of that buy's notional (to attribute fills).
const sleeveFraction = new Map<string, number>();
let peakEquity = 1000; // USDC, updated every batch
let flatBrake = false;

function closeOf(state: BarsState, s: Sym): number | null {
  const b = state.latest.get(s);
  return b === undefined ? null : Number(BigInt(b.c)) / 10 ** 7;
}

function retN(s: Sym, n: number): number | null {
  const h = closes[s];
  if (h.length < n + 1) return null;
  return h[h.length - 1] / h[h.length - 1 - n] - 1;
}

function marketRet(): number | null {
  let sum = 0;
  for (const s of SYMS) {
    const r = retN(s, LOOK);
    if (r === null) return null;
    sum += r;
  }
  return sum / SYMS.length;
}

function equityUsd(state: BarsState): number {
  return Number(state.equity) / 1e6;
}

function heldUsd(state: BarsState, s: Sym): number {
  const p = state.positions.get(s);
  if (!p) return 0;
  return Number(state.value(s, p.qty)) / 1e6;
}

function heldTokens(state: BarsState, s: Sym): number {
  const p = state.positions.get(s);
  if (!p) return 0;
  return Number(p.qty) / 1e8;
}

await runBars({
  onBatch(state, batch: Batch): OrderInput[] {
    const seq = state.seq;
    const orders: OrderInput[] = [];
    // Learn fills: attribute sleeve quantities from the fills this batch carries.
    for (const f of batch.fills ?? []) {
      if (f.status !== 'filled' || f.side !== 'buy') continue;
      const frac = sleeveFraction.get(f.client_id);
      if (frac !== undefined && frac > 0) {
        const sym = f.symbol as Sym;
        sleeveQty[sym] += (Number(BigInt(f.qty)) / 1e8) * frac;
      }
      sleeveFraction.delete(f.client_id);
    }
    // Record this batch's closes — all four symbols or none, so the
    // 300-bar return windows stay aligned across symbols if a bar is
    // ever missing for one symbol (recording it alone would shift that
    // symbol's lookback by one batch and corrupt the regime/rank math).
    const batchCloses: Record<Sym, number | null> = { NVDAX: null, QQQX: null, SPYX: null, TSLAX: null };
    let allClosesPresent = true;
    for (const s of SYMS) {
      const c = closeOf(state, s);
      batchCloses[s] = c;
      if (c === null) allClosesPresent = false;
    }
    if (allClosesPresent) {
      for (const s of SYMS) closes[s].push(batchCloses[s] as number);
    }
    // Clamp sleeve ledger to what is actually held (never sell more than held).
    for (const s of SYMS) {
      sleeveQty[s] = Math.min(sleeveQty[s], heldTokens(state, s));
    }
    if (seq >= 1439) return orders; // last batch: any order would be rejected
    const eq = equityUsd(state);
    if (eq > peakEquity) peakEquity = eq;
    if (eq < peakEquity * (1 - BRAKE)) flatBrake = true;
    const mr = marketRet();
    if (mr === null) return orders; // need LOOK+1 closes before trading
    const cash = Number(state.cash) / 1e6;

    // Regime OFF or brake latched: flatten everything, clear the sleeve ledger.
    if (flatBrake || mr < EXIT) {
      for (const s of SYMS) {
        const p = state.positions.get(s);
        if (p && p.qty > 0n) {
          orders.push({ side: 'sell', symbol: s, qty: p.qty.toString(), max_slippage_bps: MAX_SLIP_BPS });
        }
        sleeveQty[s] = 0;
      }
      return orders;
    }
    if (mr <= ENTER) return orders; // between EXIT and ENTER: hold, do nothing

    // ---- plan: sells, core buys, sleeve buys (one netted order per symbol) ----
    const sells = new Map<Sym, bigint>();
    const coreBuy = new Map<Sym, number>(); // USDC notional
    const sleeveBuy = new Map<Sym, number>(); // USDC notional
    let rank: Sym[] = [];
    if (seq % EVERY === 0) {
      rank = [...SYMS].sort((a, b) => (retN(b, LOOK) ?? -9) - (retN(a, LOOK) ?? -9));
      const want = new Set(rank.slice(0, TOPN));
      const wEach = Math.min(0.5, 1 / TOPN);
      for (const s of SYMS) {
        const cur = heldUsd(state, s);
        const tgt = want.has(s) ? wEach * eq : 0;
        if (tgt === 0 && cur > 0) {
          const p = state.positions.get(s);
          if (p) sells.set(s, p.qty);
          sleeveQty[s] = 0;
        } else if (tgt - cur > MIN_CHG_FRACT * eq) {
          coreBuy.set(s, tgt - cur);
        }
      }
    }
    if (seq >= SLEEVE_LOOK) {
      for (const s of SLEEVE_SYMS) {
        const h = closes[s];
        const c = h[h.length - 1];
        const hi = Math.max(...h.slice(h.length - 1 - SLEEVE_LOOK, h.length - 1));
        const q = sleeveQty[s];
        if (q > 0) {
          const peak = Math.max(...h.slice(Math.max(0, h.length - 61)));
          const entry = sleeveEntry[s] > 0 ? sleeveEntry[s] : c;
          if (c >= entry * (1 + SLEEVE_TP) || c <= peak * (1 - SLEEVE_TRAIL)) {
            const raw = BigInt(Math.floor(q * 1e8));
            const held = state.positions.get(s)?.qty ?? 0n;
            if (raw > 0n && held > 0n) sells.set(s, raw < held ? raw : held);
            sleeveQty[s] = 0;
          }
        } else if (c >= hi * 1.001 && cash > 20 && seq < NO_BUY_SEQ) {
          sleeveBuy.set(s, Math.min(SLEEVE_W * eq, cash));
          sleeveEntry[s] = c;
        }
      }
    }
    // Execute sells first (their proceeds never fund same-reply buys).
    for (const [s, q] of sells) {
      const held = state.positions.get(s)?.qty ?? 0n;
      if (q > 0n && held > 0n) {
        orders.push({ side: 'sell', symbol: s, qty: (q < held ? q : held).toString(), max_slippage_bps: MAX_SLIP_BPS });
      }
    }
    // Execute netted buys in momentum-rank order, then symbol order; enforce
    // the 50%-of-equity weight cap and the cash left, per the engine's rules.
    const bought = new Map<Sym, number>();
    const buySyms = [...new Set([...rank, ...SYMS])].filter((s) => coreBuy.has(s) || sleeveBuy.has(s));
    let cashLeft = cash;
    for (const s of buySyms) {
      if (seq >= NO_BUY_SEQ) continue; // no new buys this late (core rebalances
      // never land here anyway: the last is seq 1395)
      const total = (coreBuy.get(s) ?? 0) + (sleeveBuy.get(s) ?? 0);
      if (total < 1) continue;
      const room = 0.5 * eq - heldUsd(state, s) - (bought.get(s) ?? 0);
      const n = Math.min(total, room, cashLeft);
      if (n < 1) continue;
      const notionalUnits = BigInt(Math.floor(n * 1e6));
      const cid = `b${seq}-${s}`;
      orders.push({ side: 'buy', symbol: s, notional_quote_units: notionalUnits.toString(), max_slippage_bps: MAX_SLIP_BPS, client_id: cid });
      if (sleeveBuy.has(s)) sleeveFraction.set(cid, (sleeveBuy.get(s) ?? 0) / total);
      bought.set(s, (bought.get(s) ?? 0) + n);
      cashLeft -= n;
    }
    return orders;
  },
});
