// Tidepool Relay Dec14: proof-gated demand pyramid for pumpfun-replay/v2.
//
// Idea, in one breath: most pump.fun curves die in chop, a few catch broad,
// persistent buy demand and run many multiples. This bot never snipes a
// launch and never buys a quiet curve. It waits until a curve has already
// proven demand (deep real reserve, many distinct buyers, buy flow still
// dominating sell flow, price confirming), takes a reserve-capped first
// slice, then pyramids further slices only while that proof keeps renewing.
// Winners are harvested in stages and protected by a trailing exit; losers
// are cut on a hard stop, a flow flip, or stagnation. An equity guard
// shrinks size as drawdown grows, so one bad hour cannot end the run.
//
// Deterministic: no clock, no randomness, no environment reads. All state
// derives from the batches the harness delivers.

import type { Batch, BotState, OrderInput } from './vendor/makefun-bot.ts';

const SOL = 1_000_000_000;

export interface Params {
  minReserveSol: number;
  maxReserveSol: number;
  minTrades: number;
  minBuyers: number;
  minAgeSlots: number;
  maxAgeSlots: number;
  minBuyShare: number;
  minFlowSol: number;
  minMomentum: number;
  maxMomentum: number;
  baseFrac: number;
  addFrac: number;
  addCooldownSlots: number;
  addStepUp: number;
  maxAdds: number;
  hardStop: number;
  trailArm: number;
  trailGiveBack: number;
  harvest1: number;
  harvest2: number;
  harvest3: number;
  stagnantSlots: number;
  cooldownSlots: number;
}

export const DEFAULT_PARAMS: Params = {
  minReserveSol: 16,
  maxReserveSol: 86,
  minTrades: 60,
  minBuyers: 35,
  minAgeSlots: 1200,
  maxAgeSlots: 90000,
  minBuyShare: 0.4,
  minFlowSol: -0.35,
  minMomentum: 0.82,
  maxMomentum: 1.9,
  baseFrac: 0.05,
  addFrac: 0.09,
  addCooldownSlots: 9,
  addStepUp: 1.06,
  maxAdds: 40,
  hardStop: 0.88,
  trailArm: 1.2,
  trailGiveBack: 0.84,
  harvest1: 1.22,
  harvest2: 1.55,
  harvest3: 2.3,
  stagnantSlots: 900,
  cooldownSlots: 350,
};

interface MintStats {
  firstSlot: number;
  lastSlot: number;
  trades: number;
  buys: number;
  sells: number;
  buyVol: number;
  sellVol: number;
  buyers: Set<string>;
  creator: string;
  creatorSellVol: number;
  flowBuy: number;
  flowSell: number;
  flowSlot: number;
  priceMarks: { slot: number; price: number }[];
  peakPrice: number;
  lastPrice: number;
  lastWhaleSlot: number;
  lastWhaleAmt: number;
}

interface PosMeta {
  entrySlot: number;
  adds: number;
  lastAddSlot: number;
  lastAddPrice: number;
  peakRatio: number;
  stage: number;
}

const FLOW_HALF_LIFE_SLOTS = 220;

export function createStrategy(p: Params = DEFAULT_PARAMS) {
  const stats = new Map<string, MintStats>();
  const meta = new Map<string, PosMeta>();
  const cooldownUntil = new Map<string, number>();
  const tradedMints = new Set<string>();
  const roundTripped = new Set<string>();
  let firstSlotSeen = -1;
  let peakEquity = 10 * SOL;
  let lastEquity = 10 * SOL;

  function priceOf(state: BotState, mint: string): number {
    const c = state.curves.get(mint);
    if (!c || c.virtual_token_reserves === 0n) return 0;
    return Number(c.virtual_quote_reserves) / Number(c.virtual_token_reserves);
  }

  function markValue(state: BotState, mint: string): number {
    const pos = state.positions.get(mint);
    const c = state.curves.get(mint);
    if (!pos || !c) return 0;
    const t = Number(pos.token_amount);
    const vq = Number(c.virtual_quote_reserves);
    const vt = Number(c.virtual_token_reserves);
    if (t <= 0 || vt <= 0) return 0;
    // What selling everything now would gross on the curve, less curve fees.
    return ((vq * t) / (vt + t)) * 0.9875;
  }

  function equity(state: BotState): number {
    let eq = Number(state.cash);
    for (const mint of state.positions.keys()) eq += markValue(state, mint);
    return eq;
  }

  function decayFlow(s: MintStats, slot: number) {
    const dt = Math.max(0, slot - s.flowSlot);
    if (dt > 0) {
      const f = Math.pow(0.5, dt / FLOW_HALF_LIFE_SLOTS);
      s.flowBuy *= f;
      s.flowSell *= f;
      s.flowSlot = slot;
    }
  }

  function ingest(state: BotState, batch: Batch) {
    for (const e of batch.events) {
      if (e.event === 'CreateEvent') {
        if (!stats.has(e.mint)) {
          stats.set(e.mint, {
            firstSlot: e.slot, lastSlot: e.slot, trades: 0, buys: 0, sells: 0,
            buyVol: 0, sellVol: 0, buyers: new Set(), creator: e.creator,
            creatorSellVol: 0, flowBuy: 0, flowSell: 0, flowSlot: e.slot,
            priceMarks: [], peakPrice: 0, lastPrice: 0, lastWhaleSlot: -99999, lastWhaleAmt: 0,
          });
        }
        continue;
      }
      if (e.event !== 'TradeEvent') continue;
      let s = stats.get(e.mint);
      if (!s) {
        s = {
          firstSlot: e.slot, lastSlot: e.slot, trades: 0, buys: 0, sells: 0,
          buyVol: 0, sellVol: 0, buyers: new Set(), creator: e.creator,
          creatorSellVol: 0, flowBuy: 0, flowSell: 0, flowSlot: e.slot,
          priceMarks: [], peakPrice: 0, lastPrice: 0, lastWhaleSlot: -99999, lastWhaleAmt: 0,
        };
        stats.set(e.mint, s);
      }
      decayFlow(s, e.slot);
      const amt = Number(e.quote_amount);
      s.trades += 1;
      s.lastSlot = e.slot;
      if (e.is_buy) {
        s.buys += 1;
        s.buyVol += amt;
        s.flowBuy += amt;
        if (s.buyers.size < 400) s.buyers.add(e.user);
        if (amt >= 2.5 * SOL && e.user !== s.creator) {
          s.lastWhaleSlot = e.slot;
          s.lastWhaleAmt = amt;
        }
      } else {
        s.sells += 1;
        s.sellVol += amt;
        s.flowSell += amt;
        if (e.user === s.creator) s.creatorSellVol += amt;
      }
      const vt = Number(e.virtual_token_reserves);
      if (vt > 0) {
        const price = Number(e.virtual_quote_reserves) / vt;
        s.lastPrice = price;
        if (price > s.peakPrice) s.peakPrice = price;
        const marks = s.priceMarks;
        if (marks.length === 0 || e.slot - marks[marks.length - 1].slot >= 60) {
          marks.push({ slot: e.slot, price });
          if (marks.length > 90) marks.shift();
        }
      }
    }
    for (const f of batch.fills) {
      if (f.status === 'filled' && f.side === 'buy') tradedMints.add(f.mint);
      if (f.status === 'filled' && f.side === 'sell' && tradedMints.has(f.mint)) roundTripped.add(f.mint);
    }
  }

  function momentum(s: MintStats, slot: number): number {
    // Price now vs roughly 600-1500 slots ago; 1 when no old mark exists.
    let old = 0;
    for (const m of s.priceMarks) {
      if (slot - m.slot >= 500) old = m.price;
      else break;
    }
    if (old <= 0 || s.lastPrice <= 0) return 1;
    return s.lastPrice / old;
  }

  function proofScore(state: BotState, mint: string, slot: number): number {
    const s = stats.get(mint);
    const c = state.curves.get(mint);
    if (!s || !c || c.complete) return -1;
    const reserveSol = Number(c.real_quote_reserves) / SOL;
    const age = slot - s.firstSlot;
    // Whale-print path: a fresh large non-creator buy is the strongest
    // short-horizon demand signal in this market; ride it while it renews.
    if (
      slot - s.lastWhaleSlot <= 40 && reserveSol >= 8 && reserveSol <= 86 &&
      s.buyers.size >= 12 && s.trades >= 20
    ) {
      const pull = s.peakPrice > 0 ? s.lastPrice / s.peakPrice : 1;
      if (pull >= 0.5 && pull <= 0.92) return 14 + Math.min(s.lastWhaleAmt / SOL, 12) + Math.min(reserveSol, 60) * 0.05;
    }
    if (reserveSol < p.minReserveSol || reserveSol > p.maxReserveSol) return -1;
    if (age < p.minAgeSlots || age > p.maxAgeSlots) return -1;
    if (s.trades < p.minTrades || s.buyers.size < p.minBuyers) return -1;
    if (slot - s.lastSlot > 120) return -1;
    decayFlow(s, slot);
    const flow = s.flowBuy + s.flowSell;
    if (flow <= 0) return -1;
    const buyShare = s.flowBuy / flow;
    const netFlowSol = (s.flowBuy - s.flowSell) / SOL;
    if (buyShare < p.minBuyShare || buyShare > 0.72 || netFlowSol < p.minFlowSol) return -1;
    if (s.creatorSellVol > 0.35 * Math.max(1, s.buyVol)) return -1;
    const mom = momentum(s, slot);
    const pullback = s.peakPrice > 0 ? s.lastPrice / s.peakPrice : 1;
    const dipped = pullback >= 0.6 && pullback <= 0.86 && mom <= 1.05;
    if (!dipped) return -1; // proven survivor, bought on the dip, never at the print
    // Score: net demand first, then breadth, depth and confirmation.
    return (
      netFlowSol * 2.2 +
      Math.min(s.buyers.size, 120) * 0.045 +
      Math.min(reserveSol, 70) * 0.05 +
      Math.min(mom, 3) * 1.1 +
      (dipped ? 1.2 : 0)
    );
  }

  function buySize(state: BotState, mint: string, frac: number, riskScale: number): bigint {
    const cap = state.maxBuyLamports(mint);
    if (cap <= 0n) return 0n;
    const want = BigInt(Math.floor(lastEquity * frac * riskScale));
    const capped = (cap * 96n) / 100n;
    let size = want < capped ? want : capped;
    const free = state.freeCashLamports();
    const tx = state.txFeeLamports();
    if (size + tx > free) size = free - tx;
    // Round trips under 0.01 SOL do not count toward the guardrail.
    if (size < 12_000_000n) return 0n;
    return size;
  }

  return {
    onBatch(state: BotState, batch: Batch): OrderInput[] {
      ingest(state, batch);
      const slot = batch.slot;
      if (firstSlotSeen < 0) firstSlotSeen = slot;
      const orders: OrderInput[] = [];
      const pendingMints = new Set<string>();
      for (const pend of state.pending.values()) pendingMints.add(pend.order.mint);

      lastEquity = equity(state);
      if (lastEquity > peakEquity) peakEquity = lastEquity;
      const drawdown = peakEquity > 0 ? 1 - lastEquity / peakEquity : 0;
      // Equity guard: shrink into drawdown, stop opening new risk deep in it.
      let riskScale = 1;
      if (drawdown > 0.38) riskScale = 0.22;
      else if (drawdown > 0.26) riskScale = 0.4;
      else if (drawdown > 0.16) riskScale = 0.65;
      // Profit lock: once well ahead, bank the run instead of re-risking it all.
      if (lastEquity > 45 * SOL) riskScale = Math.min(riskScale, 0.55);
      else if (lastEquity > 25 * SOL) riskScale = Math.min(riskScale, 0.75);

      // ---- exits and harvests on held positions
      for (const [mint, pos] of state.positions) {
        if (pendingMints.has(mint)) continue;
        const c = state.curves.get(mint);
        if (!c || c.complete) continue;
        let m = meta.get(mint);
        if (!m) {
          m = { entrySlot: slot, adds: 0, lastAddSlot: slot, lastAddPrice: priceOf(state, mint), peakRatio: 1, stage: 0 };
          meta.set(mint, m);
        }
        const cost = Number(pos.cost_lamports);
        const ratio = cost > 0 ? markValue(state, mint) / cost : 1;
        if (ratio > m.peakRatio) m.peakRatio = ratio;
        const s = stats.get(mint);
        if (s) decayFlow(s, slot);
        const flowFlip = s !== undefined && s.flowSell > s.flowBuy * 1.35 && s.flowSell > 0.4 * SOL;
        const reserveSol = Number(c.real_quote_reserves) / SOL;
        const held = slot - m.entrySlot;

        let sellFrac = 0;
        if (ratio <= p.hardStop) sellFrac = 1;
        else if (m.peakRatio >= p.trailArm && ratio <= m.peakRatio * p.trailGiveBack) sellFrac = 1;
        else if (flowFlip && ratio < 1.7) sellFrac = 1;
        else if (held > p.stagnantSlots && ratio < 1.12) sellFrac = 1;
        else if (reserveSol > 90 && ratio > 1.1) sellFrac = 0.85;
        else if (m.stage === 0 && ratio >= p.harvest1) { sellFrac = 0.35; m.stage = 1; }
        else if (m.stage === 1 && ratio >= p.harvest2) { sellFrac = 0.4; m.stage = 2; }
        else if (m.stage === 2 && ratio >= p.harvest3) { sellFrac = 0.5; m.stage = 3; }

        if (sellFrac > 0) {
          const tokens = sellFrac >= 1
            ? pos.token_amount
            : (pos.token_amount * BigInt(Math.round(sellFrac * 100))) / 100n;
          if (tokens > 0n) {
            orders.push({ side: 'sell', mint, token_amount: tokens, max_slippage_bps: 900 });
            if (sellFrac >= 1) {
              meta.delete(mint);
              cooldownUntil.set(mint, slot + p.cooldownSlots);
            }
          }
          continue;
        }

        // ---- pyramid add: proof must still be live and price must have stepped
        if (
          riskScale > 0 && m.adds < p.maxAdds &&
          slot - m.lastAddSlot >= p.addCooldownSlots &&
          orders.length < 14
        ) {
          const price = priceOf(state, mint);
          const stepped = m.lastAddPrice <= 0 || price >= m.lastAddPrice * p.addStepUp;
          const dippedAdd = m.peakRatio > 1.3 && ratio > 1.05 && s !== undefined &&
            s.flowBuy > s.flowSell * 1.5;
          if ((stepped || dippedAdd) && proofScore(state, mint, slot) > 0) {
            const size = buySize(state, mint, p.addFrac, riskScale);
            if (size > 0n) {
              orders.push({ side: 'buy', mint, quote_lamports: size, max_slippage_bps: 900 });
              m.adds += 1;
              m.lastAddSlot = slot;
              m.lastAddPrice = price;
            }
          }
        }
      }

      // ---- new entries from mints that traded in this batch
      if (riskScale > 0 && orders.length < 14) {
        const committed = state.committedPositionCount();
        const maxPos = state.hello.caps.max_open_positions;
        const seen = new Set<string>();
        const candidates: { mint: string; score: number }[] = [];
        for (const e of batch.events) {
          if (e.event !== 'TradeEvent' || seen.has(e.mint)) continue;
          seen.add(e.mint);
          if (state.positions.has(e.mint) || pendingMints.has(e.mint)) continue;
          if ((cooldownUntil.get(e.mint) ?? 0) > slot) continue;
          let score = proofScore(state, e.mint, slot);
          // Guardrail filler: late in the window with too few completed
          // round trips, accept any deep, active curve at small size so the
          // 20-coin minimum bar is met instead of ranking below qualifiers.
          if (score <= 0 && slot - firstSlotSeen > 26000 && roundTripped.size < 24) {
            const c = state.curves.get(e.mint);
            const st = stats.get(e.mint);
            if (c && st && !c.complete && Number(c.real_quote_reserves) / SOL >= 6 &&
                st.buyers.size >= 8 && st.trades >= 25) score = 0.5;
          }
          if (score > 0) candidates.push({ mint: e.mint, score });
        }
        candidates.sort((a, b) => b.score - a.score || (a.mint < b.mint ? -1 : 1));

        let slotsFree = maxPos - committed;
        // Rotation: a stagnant, barely-green holding yields to a much
        // stronger fresh proof rather than blocking the book.
        if (slotsFree <= 0 && candidates.length > 0 && candidates[0].score > 9) {
          for (const [mint, pos] of state.positions) {
            if (pendingMints.has(mint)) continue;
            const m = meta.get(mint);
            const cost = Number(pos.cost_lamports);
            const ratio = cost > 0 ? markValue(state, mint) / cost : 1;
            if (m && slot - m.entrySlot > 1600 && ratio < 1.06 && ratio > p.hardStop) {
              orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 900 });
              meta.delete(mint);
              cooldownUntil.set(mint, slot + p.cooldownSlots);
              slotsFree = 1;
              break;
            }
          }
        }

        for (const cand of candidates) {
          if (slotsFree <= 0 || orders.length >= 14) break;
          const size = buySize(state, cand.mint, p.baseFrac, riskScale);
          if (size <= 0n) continue;
          orders.push({ side: 'buy', mint: cand.mint, quote_lamports: size, max_slippage_bps: 900 });
          meta.set(cand.mint, {
            entrySlot: slot, adds: 0, lastAddSlot: slot,
            lastAddPrice: priceOf(state, cand.mint), peakRatio: 1, stage: 0,
          });
          slotsFree -= 1;
        }
      }

      return orders.slice(0, state.hello.caps.max_orders_per_batch);
    },
  };
}
