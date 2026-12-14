// Local replay simulator for the dev dataset shipped in the competition kit.
// Approximation of the house harness: batches by slot, 2-slot latency,
// 1.25% curve fees, 0.000105 SOL tx fee per order, 2% deterministic failed
// txs, buy cap 1% of real reserve per mint per batch, max 5 open positions,
// flatten at the end. Chain events carry absolute reserves, so the bot's own
// curve impact is overwritten by the next chain event on that mint (the same
// reserves the bot itself sees). Usage:
//   node tools/sim.ts <kit-dataset-dir> [startHour] [hours] [paramJson]
import { createReadStream, readdirSync } from 'node:fs';
import { createGunzip } from 'node:zlib';
import { createInterface } from 'node:readline';
import { BotState } from '../vendor/makefun-bot.ts';
import type { Batch, ChainEvent, Fill, Hello, OrderInput } from '../vendor/makefun-bot.ts';
import { createStrategy, DEFAULT_PARAMS } from '../strategy.ts';
import type { Params } from '../strategy.ts';

const SOL = 1_000_000_000;
const dir = process.argv[2];
const startHour = Number(process.argv[3] ?? 0);
const hours = Number(process.argv[4] ?? 6);
const overrides = process.argv[5] ? (JSON.parse(process.argv[5]) as Partial<Params>) : {};
const params: Params = { ...DEFAULT_PARAMS, ...overrides };

const hello: Hello = {
  type: 'hello', protocol: 'agent-fun/replay/v2', seed: '548',
  universe: { program: '6EF8rrecthR5Dkzon8Nwu78hRvfCKubJ14M5uBEwF6P', quote: 'SOL', mayhem: 'excluded', exclude_cashback: true, sample: { hash: 'sha256', modulus: 16, residue: 15 } },
  capital: { lamports: '10000000000' },
  caps: { max_open_positions: 5, max_order_bps_of_real_reserve: 100, max_orders_per_batch: 16, shorts: false, leverage: false },
  latency_slots: 2,
  fees: { protocol_bps_fallback: 95, creator_bps_fallback: 30, base_fee_lamports: '5000', priority_fee_lamports: '100000', failed_tx_bps: 200 },
};

interface Curve { vq: number; vt: number; rq: number; rt: number; complete: boolean }
interface Pending { order: OrderInput; execSlot: number; decidedSlot: number; id: string; decVq: number; decVt: number }

async function loadEvents(): Promise<ChainEvent[]> {
  const files = readdirSync(dir + '/events').filter((f) => f.endsWith('.gz')).sort();
  const events: ChainEvent[] = [];
  for (const f of files) {
    const rl = createInterface({ input: createReadStream(dir + '/events/' + f).pipe(createGunzip()) });
    for await (const line of rl) {
      if (line.trim()) events.push(JSON.parse(line) as ChainEvent);
    }
  }
  events.sort((a, b) => a.slot - b.slot);
  return events;
}

const all = await loadEvents();
const firstSlot = all[0].slot;
const startSlot = firstSlot + Math.floor(startHour * 9000);
const endSlot = startSlot + Math.floor(hours * 9000);
const events = all.filter((e) => e.slot >= startSlot && e.slot < endSlot);

const state = new BotState(hello);
const strategy = createStrategy(params);
const curves = new Map<string, Curve>();
let cash = 10 * SOL;
const positions = new Map<string, { tokens: number; cost: number }>();
const buySpendByMint = new Map<string, number>();
const soldMints = new Set<string>();
let pending: Pending[] = [];
let fills = 0;
let orderCounter = 0;
let peakEq = cash;
let maxDd = 0;
let seq = 0;

function mark(mint: string): number {
  const pos = positions.get(mint);
  const c = curves.get(mint);
  if (!pos || !c || pos.tokens <= 0) return 0;
  return ((c.vq * pos.tokens) / (c.vt + pos.tokens)) * 0.9875;
}
function equity(): number {
  let eq = cash;
  for (const mint of positions.keys()) eq += mark(mint);
  return eq;
}

function execute(p: Pending, fillsOut: Fill[]) {
  const o = p.order;
  const c = curves.get(o.mint);
  const tx = 105_000;
  orderCounter += 1;
  const base: Fill = {
    client_id: p.id, mint: o.mint, side: o.side, status: 'rejected', reason: null,
    decided_slot: p.decidedSlot, slot: p.execSlot, quote_lamports: '0', token_amount: '0',
    fee_lamports: '0', tx_fee_lamports: String(tx), fee_fallback: false,
  };
  if (!c || c.complete) { base.reason = 'token_complete'; fillsOut.push(base); return; }
  if ((orderCounter * 2654435761) % 100 < 2) {
    cash -= tx;
    fillsOut.push({ ...base, status: 'failed' });
    return;
  }
  if (o.side === 'buy') {
    const q = Number(o.quote_lamports);
    if (q + tx > cash) { base.reason = 'insufficient_cash'; fillsOut.push(base); return; }
    if (!positions.has(o.mint) && positions.size >= 5) { base.reason = 'max_open_positions'; fillsOut.push(base); return; }
    const net = q * 0.9875;
    const tokens = (c.vt * net) / (c.vq + net);
    const expected = p.decVt > 0 ? (p.decVt * net) / (p.decVq + net) : tokens;
    if (tokens < expected * 0.91) { base.reason = 'max_slippage'; fillsOut.push(base); return; }
    cash -= q + tx;
    c.vq += net; c.vt -= tokens; c.rq += net;
    const pos = positions.get(o.mint) ?? { tokens: 0, cost: 0 };
    pos.tokens += tokens; pos.cost += q + tx;
    positions.set(o.mint, pos);
    buySpendByMint.set(o.mint, (buySpendByMint.get(o.mint) ?? 0) + q);
    fills += 1;
    fillsOut.push({ ...base, status: 'filled', quote_lamports: String(Math.floor(q)), token_amount: String(Math.floor(tokens)), fee_lamports: String(Math.floor(q * 0.0125)) });
  } else {
    const pos = positions.get(o.mint);
    const want = Math.min(Number(o.token_amount), pos ? pos.tokens : 0);
    if (!pos || want <= 0) { base.reason = 'insufficient_tokens'; fillsOut.push(base); return; }
    const gross = (c.vq * want) / (c.vt + want);
    const expected = p.decVt > 0 ? (p.decVq * want) / (p.decVt + want) : gross;
    if (gross < expected * 0.91) { base.reason = 'max_slippage'; fillsOut.push(base); return; }
    const net = gross * 0.9875 - tx;
    cash += net;
    c.vq -= gross; c.vt += want; c.rq = Math.max(0, c.rq - gross);
    if (process.env.DEBUG_TRADES) console.error('sell',o.mint.slice(0,6),'net',(net/1e9).toFixed(3),'costFrac',(pos.cost*(want/pos.tokens)/1e9).toFixed(3),'ratio',(net/(pos.cost*(want/pos.tokens))).toFixed(3));
    const frac = want / pos.tokens;
    pos.cost *= 1 - frac;
    pos.tokens -= want;
    if (pos.tokens <= 1) positions.delete(o.mint);
    soldMints.add(o.mint);
    fills += 1;
    fillsOut.push({ ...base, status: 'filled', quote_lamports: String(Math.max(0, Math.floor(net))), token_amount: String(Math.floor(want)), fee_lamports: String(Math.floor(gross * 0.0125)) });
  }
}

let i = 0;
while (i < events.length) {
  const slot = events[i].slot;
  const batchEvents: ChainEvent[] = [];
  while (i < events.length && events[i].slot === slot) { batchEvents.push(events[i]); i += 1; }
  // execute orders due by this slot against pre-batch reserves
  const fillsOut: Fill[] = [];
  const still: Pending[] = [];
  for (const p of pending) {
    if (p.execSlot <= slot) execute(p, fillsOut);
    else still.push(p);
  }
  pending = still;
  for (const e of batchEvents) {
    if (e.event === 'CreateEvent') {
      curves.set(e.mint, { vq: Number(e.virtual_quote_reserves), vt: Number(e.virtual_token_reserves), rq: 0, rt: Number(e.real_token_reserves), complete: false });
    } else if (e.event === 'TradeEvent') {
      curves.set(e.mint, { vq: Number(e.virtual_quote_reserves), vt: Number(e.virtual_token_reserves), rq: Number(e.real_quote_reserves), rt: Number(e.real_token_reserves), complete: curves.get(e.mint)?.complete ?? false });
    } else {
      const c = curves.get(e.mint);
      if (c) c.complete = true;
      if (positions.has(e.mint)) { cash += mark(e.mint); soldMints.add(e.mint); positions.delete(e.mint); }
    }
  }
  const batch: Batch = {
    type: 'batch', seq, slot, events: batchEvents, marks: [], fills: fillsOut,
    account: {
      cash_lamports: String(Math.floor(cash)),
      positions: [...positions.entries()].map(([mint, pos]) => ({ mint, token_amount: String(Math.floor(pos.tokens)), cost_lamports: String(Math.floor(pos.cost)) })),
    },
  };
  seq += 1;
  state.applyBatch(batch);
  const orders = strategy.onBatch(state, batch);
  const recorded = state.toOrders(orders);
  state.recordOrders(recorded);
  for (const o of recorded) {
    const c = curves.get(o.mint);
    pending.push({
      order: o.side === 'buy'
        ? { side: 'buy', mint: o.mint, quote_lamports: o.quote_lamports, max_slippage_bps: o.max_slippage_bps }
        : { side: 'sell', mint: o.mint, token_amount: o.token_amount, max_slippage_bps: o.max_slippage_bps },
      execSlot: slot + 2, decidedSlot: slot, id: o.client_id,
      decVq: c ? c.vq : 0, decVt: c ? c.vt : 0,
    });
  }
  const eq = equity();
  if (eq > peakEq) peakEq = eq;
  const dd = peakEq > 0 ? 1 - eq / peakEq : 0;
  if (dd > maxDd) maxDd = dd;
}
// flatten
for (const mint of [...positions.keys()]) { cash += mark(mint); soldMints.add(mint); positions.delete(mint); }
const roundTrips = [...soldMints].filter((m) => (buySpendByMint.get(m) ?? 0) >= 10_000_000).length;
console.log(JSON.stringify({
  startHour, hours, netSol: Number(((cash - 10 * SOL) / SOL).toFixed(4)),
  finalSol: Number((cash / SOL).toFixed(4)), fills,
  distinctMints: buySpendByMint.size, roundTrips,
  maxDrawdown: Number(maxDd.toFixed(4)),
  profitPerFillSol: fills ? Number(((cash - 10 * SOL) / SOL / fills).toFixed(5)) : 0,
}));
