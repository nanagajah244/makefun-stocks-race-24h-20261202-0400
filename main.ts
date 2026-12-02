// Drift Rider — a long-only momentum bot for the make.fun tokenized-stocks race.
//
// Strategy (tuned on the kit's dev window, then checked for a broad plateau rather
// than a single peak): each of the four xStocks is traded independently with two
// legs that share one aggregate position per symbol.
//
//   Momentum leg: buy 25% of equity when the 60-bar (1-hour) return is at least
//   +0.20% (a real move, not 1-minute noise — the pools barely move most minutes
//   and a full round trip costs ~30 bps at small size). Hold up to 720 bars
//   (12 h), selling half at 240 bars and half of the remainder at 480 bars, so
//   a position scales out while the drift lasts. Hard stop at -2% vs average
//   cost. Re-entry at most every 120 bars per symbol, and never before bar 240.
//   Swing leg: buy 2% of equity when the 30-bar return is at least +0.12%,
//   hold up to 240 bars. Small on purpose: it exists to keep the bot trading
//   (the race needs >= 20 fills) while risking almost nothing per trade.
//   Flatten everything in the last 20 bars so no position is left to the
//   forced end-of-window sale unplanned.
//
// Everything is deterministic: decisions use only bar closes from the batches
// the harness sends (no clock, no randomness, no network, no environment).
// The same bars always produce the same orders.

import { runBars } from './vendor/makefun-bars.ts';
import type { BarsState, Batch, OrderInput } from './vendor/makefun-bars.ts';

// ------------------------------------------------------------------ parameters
const TOTAL_BARS = 1440; // both windows are 1,440 one-minute bars
const MAX_SLIPPAGE_BPS = 300;
const MIN_NOTIONAL = 1_000_000n; // 1 USDC, in quote units (micro-USDC)

// Momentum leg.
const MOM_LB = 60; // lookback bars for the entry return
const MOM_THR = 0.002; // +0.20% over MOM_LB bars
const MOM_SIZE_BPS = 2500; // 25% of equity per buy
const MOM_HOLD = 720; // full exit after this many bars
const MOM_SPLIT1 = 240; // sell half the position here
const MOM_SPLIT2 = 480; // sell half of the remainder here
const MOM_COOL = 120; // bars between momentum entries per symbol
const MOM_MIN_SEQ = 240; // no momentum entry before this bar
const STOP_BPS = 200; // hard stop: -2% vs average cost

// Swing leg.
const SWING_LB = 30;
const SWING_THR = 0.0012; // +0.12% over SWING_LB bars
const SWING_SIZE_BPS = 200; // 2% of equity per buy
const SWING_HOLD = 240;
const SWING_COOL = 30;
const SWING_MIN_SEQ = 30;

const FLAT_BARS = 20; // flatten everything this many bars before the end

// ------------------------------------------------------------------ per-symbol state
interface MomLeg {
  entry: number;
  s1: boolean;
  s2: boolean;
}
interface SwingLeg {
  entry: number;
}
interface SymState {
  symbol: string;
  priceScale: number;
  hist: number[]; // close in USDC per token, one entry per batch seq (carried forward on missing bars)
  mom: MomLeg | null;
  swing: SwingLeg | null;
  lastMom: number;
  lastSwing: number;
}

const syms = new Map<string, SymState>();
// Stash for a full-exit order: if the harness rejects it, restore the legs.
const exitStash = new Map<string, { mom: MomLeg | null; swing: SwingLeg | null }>();

function avgCostPrice(state: BarsState, sym: SymState, qty: bigint, cost: bigint): number {
  const s = state.symbols.get(sym.symbol);
  if (!s) return NaN;
  // cost (quote units) = qty * price / 10^(qty_scale - quote_scale), with price in
  // USDC per token (the same units as the close history): value = qty/10^qty_scale
  // tokens * price USDC = qty*price/10^qty_scale USDC = qty*price/10^(qty_scale-quote_scale) quote units.
  const scale = 10 ** (s.qty_scale - state.hello.capital.quote_scale);
  return (Number(cost) / Number(qty)) * scale;
}

function closeOf(sym: SymState, seq: number): number {
  return sym.hist[seq];
}

await runBars({
  onHello(state) {
    for (const s of state.hello.symbols) {
      syms.set(s.symbol, {
        symbol: s.symbol,
        priceScale: s.price_scale,
        hist: [],
        mom: null,
        swing: null,
        lastMom: -1_000_000_000,
        lastSwing: -1_000_000_000,
      });
    }
  },

  onBatch(state: BarsState, batch: Batch): OrderInput[] {
    const seq = state.seq;

    // 1. Fold this batch's bars into per-symbol close history (carry forward on a miss).
    const barsBySym = new Map<string, number>();
    for (const b of batch.bars) {
      const sym = syms.get(b.symbol);
      if (sym) barsBySym.set(b.symbol, Number(b.c) / 10 ** sym.priceScale);
    }
    for (const sym of syms.values()) {
      const c = barsBySym.get(sym.symbol);
      if (c !== undefined) sym.hist.push(c);
      else sym.hist.push(sym.hist.length > 0 ? sym.hist[sym.hist.length - 1] : NaN);
    }

    // 2. Reconcile the fills of the orders decided on the previous batch.
    //    Legs are only mutated here (or at decide time for entries, see below);
    //    a rejected order leaves the leg as if it had never been sent.
    for (const f of batch.fills) {
      const sym = syms.get(f.symbol);
      if (!sym) continue;
      const id = f.client_id;
      if (f.status === 'rejected') {
        if (id.startsWith('M-')) sym.mom = null;
        else if (id.startsWith('W-')) sym.swing = null;
        else if (id.startsWith('A-')) {
          if (sym.mom) sym.mom.s1 = false;
        } else if (id.startsWith('B-')) {
          if (sym.mom) sym.mom.s2 = false;
        } else if (id.startsWith('E-')) {
          const st = exitStash.get(id);
          if (st) {
            sym.mom = st.mom;
            sym.swing = st.swing;
          }
        }
      }
      if (f.status === 'filled' && id.startsWith('E-')) exitStash.delete(id);
    }

    if (state.warmingUp) return [];

    const orders: OrderInput[] = [];
    let reserved = 0n; // cash already committed by buys in this reply
    const left = TOTAL_BARS - 1 - seq;

    for (const sym of syms.values()) {
      const close = closeOf(sym, seq);
      if (!Number.isFinite(close)) continue;
      const pos = state.positions.get(sym.symbol);
      let skipEntries = false;

      if (pos) {
        const cost = avgCostPrice(state, sym, pos.qty, pos.cost);
        const ret = close / cost - 1;
        const momAge = sym.mom ? seq - sym.mom.entry : 0;
        const swingAge = sym.swing ? seq - sym.swing.entry : 0;
        const age = sym.mom ? momAge : swingAge;
        const stopHit = ret <= -STOP_BPS / 10_000;
        const holdDone = sym.mom ? age >= MOM_HOLD : sym.swing ? age >= SWING_HOLD : false;
        const exitNow = stopHit || holdDone || left <= FLAT_BARS;

        if (!exitNow && sym.mom) {
          if (!sym.mom.s1 && age >= MOM_SPLIT1) {
            const qty = pos.qty / 2n;
            if (state.value(sym.symbol, qty) >= MIN_NOTIONAL) {
              orders.push({ side: 'sell', symbol: sym.symbol, qty, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: `A-${sym.symbol}-${seq}` });
              sym.mom.s1 = true;
            }
          } else if (sym.mom.s1 && !sym.mom.s2 && age >= MOM_SPLIT2) {
            const qty = pos.qty / 2n;
            if (state.value(sym.symbol, qty) >= MIN_NOTIONAL) {
              orders.push({ side: 'sell', symbol: sym.symbol, qty, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: `B-${sym.symbol}-${seq}` });
              sym.mom.s2 = true;
            }
          }
        }

        if (exitNow) {
          const id = `E-${sym.symbol}-${seq}`;
          exitStash.set(id, { mom: sym.mom, swing: sym.swing });
          orders.push({ side: 'sell', symbol: sym.symbol, qty: pos.qty, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: id });
          sym.mom = null;
          sym.swing = null;
          skipEntries = true;
        }
      }

      if (skipEntries || left <= FLAT_BARS) continue;

      // Momentum entry: a strong last hour, at most every MOM_COOL bars.
      if (!sym.mom && seq - sym.lastMom >= MOM_COOL && seq >= MOM_MIN_SEQ) {
        const ref = closeOf(sym, seq - MOM_LB);
        if (Number.isFinite(ref) && ref > 0 && close / ref - 1 >= MOM_THR) {
          const desired = (state.equity * BigInt(MOM_SIZE_BPS)) / 10_000n;
          const room = state.weightRoom(sym.symbol);
          let amt = desired < room ? desired : room;
          const avail = state.cash - reserved;
          if (amt > avail) amt = avail;
          if (amt >= MIN_NOTIONAL) {
            orders.push({ side: 'buy', symbol: sym.symbol, notional_quote_units: amt, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: `M-${sym.symbol}-${seq}` });
            reserved += amt;
            sym.mom = { entry: seq, s1: false, s2: false };
            sym.lastMom = seq;
          }
        }
      }

      // Swing entry: a strong last half hour, small size, any symbol.
      if (!sym.swing && seq - sym.lastSwing >= SWING_COOL && seq >= SWING_MIN_SEQ) {
        const ref = closeOf(sym, seq - SWING_LB);
        if (Number.isFinite(ref) && ref > 0 && close / ref - 1 >= SWING_THR) {
          const desired = (state.equity * BigInt(SWING_SIZE_BPS)) / 10_000n;
          const room = state.weightRoom(sym.symbol);
          let amt = desired < room ? desired : room;
          const avail = state.cash - reserved;
          if (amt > avail) amt = avail;
          if (amt >= MIN_NOTIONAL) {
            orders.push({ side: 'buy', symbol: sym.symbol, notional_quote_units: amt, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: `W-${sym.symbol}-${seq}` });
            reserved += amt;
            sym.swing = { entry: seq };
            sym.lastSwing = seq;
          }
        }
      }
    }

    return orders;
  },
});
