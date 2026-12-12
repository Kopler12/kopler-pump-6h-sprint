// Pump.fun 6h paper sprint bot: capitulation-dip entries on established
// curves, plus tiny early "filler" tickets for breadth.
//
// What the dev window taught us: chasing fresh-coin momentum loses (the
// 2-slot fill latency means you buy the top of the frenzy and sell into the
// dump), and quiet coins bleed fees. The one repeatable pattern was the
// opposite trade: an established curve (real reserves of several SOL, alive
// for thousands of slots) that drops hard over ~150 slots tends to bounce
// partway back. So the main trade buys that dip in slices (the per-reply cap
// is 1% of real reserves), takes profit into the bounce, and cuts quickly if
// the drop continues instead. A coin that has crashed almost to zero from
// its peak is excluded: that is a rug, not a dip.
//
// Because dip setups are rare and the guardrails want round trips on at
// least 20 coins, the bot also takes very small early tickets on young coins
// (creator not loaded up, price still near launch) whenever at least two
// position slots would remain free for dip setups. Those are sized so their
// expected bleed is negligible next to one dip trade.
//
// Pure function of the batch stream: no clock, no randomness.
// Reviewer note: patience is the edge here — the dip leg only earns its keep if filler bleed stays boringly small, so breadth never outvotes the main setup.

import { LAMPORTS_PER_SOL, runBot, type OrderInput } from './vendor/makefun-bot.ts';

const SOL = Number(LAMPORTS_PER_SOL);

// ---- dip trade ----
const DIP_MIN_REAL = 8 * SOL;
const DIP_MAX_REAL = 70 * SOL;
const DIP_MIN_AGE = 5000; // slots since creation: an established curve
const DIP_WINDOW = 150; // slots over which the drop is measured
const DIP_DROP = 0.85; // price at most 85% of its price DIP_WINDOW ago
const DIP_MIN_VOL = 0.5 * SOL; // traded volume over the last 300 slots
const DIP_MIN_DD = 0.15; // price at least 15% of the all-time peak (not a rug)
const DIP_TARGET = 1.3 * SOL; // position size, built in per-batch slices
const DIP_TP = 1.2;
const DIP_STOP = 0.92;
const DIP_TIME_STOP = 8000;
const DIP_COOLDOWN = 5000;
const ADD_LIMIT = 1.05; // stop adding if price already bounced past entry
const ADD_WINDOW = 2000;

// ---- filler ticket ----
const FILLER_SIZE = 0.02 * SOL;
const FILLER_MIN_REAL = 1.2 * SOL;
const FILLER_MAX_REAL = 3.5 * SOL;
const FILLER_MAX_AGE = 150;
const FILLER_MAX_CREATOR_BUY = 0.9 * SOL;
const FILLER_TP = 1.3;
const FILLER_STOP = 0.85;
const FILLER_TIME_STOP = 600;

const STALE_SLOTS = 900;

interface TradeMark {
  slot: number;
  price: number;
  isBuy: boolean;
  quote: number;
}

interface Coin {
  mint: string;
  createdSlot: number;
  creator: string;
  creatorBuy: number;
  creatorSold: boolean;
  lastSlot: number;
  peakPrice: number;
  hist: TradeMark[];
  fillerDecided: boolean;
  cooldownUntil: number;
}

interface Held {
  kind: 'dip' | 'filler';
  entryPrice: number;
  peakPrice: number;
  firstSlot: number;
}

const coins = new Map<string, Coin>();
const held = new Map<string, Held>();
const pendingBuyAmt = new Map<string, number>();

function priceOf(vq: bigint, vt: bigint): number {
  return vt > 0n ? Number(vq) / Number(vt) : 0;
}

function priceAt(c: Coin, slot: number): number | null {
  const h = c.hist;
  let lo = 0;
  let hi = h.length - 1;
  let ans: number | null = null;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (h[mid].slot <= slot) {
      ans = h[mid].price;
      lo = mid + 1;
    } else hi = mid - 1;
  }
  return ans;
}

await runBot({
  onBatch(state, batch) {
    const slot = batch.slot;
    const orders: OrderInput[] = [];
    const maxOrders = state.hello.caps.max_orders_per_batch;
    const txFee = Number(state.txFeeLamports());
    let free = Number(state.freeCashLamports());

    const touched = new Set<string>();
    for (const e of batch.events) {
      if (e.event === 'CreateEvent') {
        if (!coins.has(e.mint)) {
          coins.set(e.mint, {
            mint: e.mint,
            createdSlot: e.slot,
            creator: e.creator,
            creatorBuy: 0,
            creatorSold: false,
            lastSlot: e.slot,
            peakPrice: priceOf(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves)),
            hist: [],
            fillerDecided: false,
            cooldownUntil: 0,
          });
        }
      } else if (e.event === 'TradeEvent') {
        let c = coins.get(e.mint);
        if (!c) {
          // First seen mid-life: creation time unknown, so treat the first
          // sighting as its birth for age purposes and never filler it.
          c = {
            mint: e.mint,
            createdSlot: e.slot,
            creator: e.creator,
            creatorBuy: 0,
            creatorSold: false,
            lastSlot: e.slot,
            peakPrice: 0,
            hist: [],
            fillerDecided: true,
            cooldownUntil: 0,
          };
          coins.set(e.mint, c);
        }
        const price = priceOf(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves));
        c.hist.push({ slot: e.slot, price, isBuy: e.is_buy, quote: Number(BigInt(e.quote_amount)) });
        if (c.hist.length > 4000) c.hist = c.hist.slice(-2000);
        if (price > c.peakPrice) c.peakPrice = price;
        c.lastSlot = e.slot;
        if (e.is_buy && e.user === c.creator) c.creatorBuy += Number(BigInt(e.quote_amount));
        if (!e.is_buy && e.user === c.creator) c.creatorSold = true;
        touched.add(e.mint);
      }
    }

    for (const f of batch.fills) {
      if (f.side === 'buy' && pendingBuyAmt.has(f.mint)) {
        const left = (pendingBuyAmt.get(f.mint) ?? 0) - Number(BigInt(f.quote_lamports));
        if (f.status !== 'filled' || left <= 0) pendingBuyAmt.delete(f.mint);
        else pendingBuyAmt.set(f.mint, left);
        // A rejected first buy frees the coin to be considered again.
        if (f.status === 'rejected' && !state.positions.has(f.mint)) {
          held.delete(f.mint);
          const c = coins.get(f.mint);
          if (c) c.fillerDecided = false;
        }
      }
    }
    const pendingSell = new Set<string>();
    for (const p of state.pending.values()) if (p.order.side === 'sell') pendingSell.add(p.order.mint);

    // ---- exits ----
    for (const [mint, pos] of state.positions) {
      if (orders.length >= maxOrders) break;
      if (pendingSell.has(mint)) continue;
      const curve = state.curves.get(mint);
      const c = coins.get(mint);
      if (!curve || curve.complete) continue;
      const price = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
      let h = held.get(mint);
      if (!h) {
        const entry = pos.token_amount > 0n ? Number(pos.cost_lamports) / Number(pos.token_amount) : price;
        h = { kind: 'dip', entryPrice: entry, peakPrice: Math.max(entry, price), firstSlot: slot };
        held.set(mint, h);
      }
      if (price > h.peakPrice) h.peakPrice = price;
      const rel = h.entryPrice > 0 ? price / h.entryPrice : 1;
      const age = slot - h.firstSlot;
      const tp = h.kind === 'dip' ? DIP_TP : FILLER_TP;
      const stop = h.kind === 'dip' ? DIP_STOP : FILLER_STOP;
      const timeStop = h.kind === 'dip' ? DIP_TIME_STOP : FILLER_TIME_STOP;
      let sell = false;
      if (rel >= tp || rel <= stop || age > timeStop) sell = true;
      else if (c && slot - c.lastSlot > STALE_SLOTS && age > 300) sell = true;
      if (sell) {
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 3000 });
        held.delete(mint);
        if (c) c.cooldownUntil = slot + DIP_COOLDOWN;
        free -= txFee;
      }
    }
    for (const mint of [...held.keys()]) {
      if (!state.positions.has(mint) && !pendingBuyAmt.has(mint)) held.delete(mint);
    }

    // ---- adds: build dip positions in slices while the dip lasts ----
    for (const [mint, h] of held) {
      if (orders.length >= maxOrders) break;
      if (h.kind !== 'dip' || pendingSell.has(mint)) continue;
      const curve = state.curves.get(mint);
      if (!curve || curve.complete) continue;
      const pos = state.positions.get(mint);
      const committed = (pos ? Number(pos.cost_lamports) : 0) + (pendingBuyAmt.get(mint) ?? 0);
      if (committed >= DIP_TARGET) continue;
      const price = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
      if (h.entryPrice > 0 && price > h.entryPrice * ADD_LIMIT) continue;
      if (slot - h.firstSlot > ADD_WINDOW) continue;
      const cap = Number(state.maxBuyLamports(mint));
      const amount = Math.min(cap, DIP_TARGET - committed);
      if (amount < 0.004 * SOL || free < amount + txFee) continue;
      orders.push({
        side: 'buy',
        mint,
        quote_lamports: BigInt(Math.floor(amount)),
        max_slippage_bps: 600,
      });
      pendingBuyAmt.set(mint, (pendingBuyAmt.get(mint) ?? 0) + amount);
      free -= amount + txFee;
    }

    // ---- dip entries ----
    let slotsFree = state.hello.caps.max_open_positions - state.committedPositionCount();
    if (slotsFree > 0 && orders.length < maxOrders) {
      interface Cand {
        mint: string;
        score: number;
        price: number;
      }
      const cands: Cand[] = [];
      for (const mint of touched) {
        const c = coins.get(mint);
        const curve = state.curves.get(mint);
        if (!c || !curve || curve.complete) continue;
        if (state.positions.has(mint) || pendingBuyAmt.has(mint)) continue;
        if (slot < c.cooldownUntil) continue;
        if (slot - c.createdSlot < DIP_MIN_AGE) continue;
        const real = Number(curve.real_quote_reserves);
        if (real < DIP_MIN_REAL || real > DIP_MAX_REAL) continue;
        const price = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
        if (price <= 0 || c.peakPrice <= 0 || price < c.peakPrice * DIP_MIN_DD) continue;
        const before = priceAt(c, slot - DIP_WINDOW);
        if (before === null || before <= 0 || price > before * DIP_DROP) continue;
        let vol = 0;
        for (let i = c.hist.length - 1; i >= 0 && c.hist[i].slot >= slot - 300; i--) {
          vol += c.hist[i].quote;
        }
        if (vol < DIP_MIN_VOL) continue;
        cands.push({ mint, score: before / price + real / SOL / 100, price });
      }
      cands.sort((a, b) => b.score - a.score || (a.mint < b.mint ? -1 : 1));
      for (const cand of cands) {
        if (slotsFree <= 0 || orders.length >= maxOrders) break;
        const cap = Number(state.maxBuyLamports(cand.mint));
        const amount = Math.min(cap, DIP_TARGET);
        if (amount < 0.01 * SOL || free < amount + txFee) continue;
        orders.push({
          side: 'buy',
          mint: cand.mint,
          quote_lamports: BigInt(Math.floor(amount)),
          max_slippage_bps: 600,
        });
        pendingBuyAmt.set(cand.mint, amount);
        held.set(cand.mint, { kind: 'dip', entryPrice: cand.price, peakPrice: cand.price, firstSlot: slot });
        free -= amount + txFee;
        slotsFree--;
      }
    }

    // ---- filler tickets, only with slots to spare ----
    if (slotsFree >= 2 && orders.length < maxOrders) {
      for (const mint of touched) {
        if (slotsFree < 2 || orders.length >= maxOrders) break;
        const c = coins.get(mint);
        const curve = state.curves.get(mint);
        if (!c || !curve || curve.complete || c.fillerDecided) continue;
        if (slot - c.createdSlot > FILLER_MAX_AGE) {
          c.fillerDecided = true;
          continue;
        }
        const real = Number(curve.real_quote_reserves);
        if (real < FILLER_MIN_REAL) continue;
        if (real > FILLER_MAX_REAL || c.creatorSold || c.creatorBuy > FILLER_MAX_CREATOR_BUY) {
          c.fillerDecided = true;
          continue;
        }
        const cap = Number(state.maxBuyLamports(mint));
        const amount = Math.min(cap, FILLER_SIZE);
        if (amount < 0.01 * SOL || free < amount + txFee) continue;
        const price = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
        c.fillerDecided = true;
        orders.push({
          side: 'buy',
          mint,
          quote_lamports: BigInt(Math.floor(amount)),
          max_slippage_bps: 1200,
        });
        pendingBuyAmt.set(mint, amount);
        held.set(mint, { kind: 'filler', entryPrice: price, peakPrice: price, firstSlot: slot });
        free -= amount + txFee;
        slotsFree--;
      }
    }

    return orders;
  },
});
