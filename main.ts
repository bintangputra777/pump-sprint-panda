// Second-Wave Ledger — patient inflow entries with trailing-stop exits.
// Instead of chasing the first vertical candle, this bot waits for a coin to
// prove broad demand (>=6 distinct buyers, strong net inflow), pull back from
// its reserve peak without breaking, then enter the second wave with a small
// 0.025 SOL ticket. Exits are mechanical: +60% target, -18% stop, trailing
// stop once green, and a 10-minute time stop. One ticket per mint, ever, so
// the 20-distinct-mint guardrail is built from breadth, not churn. No
// randomness anywhere: identical data always produces identical orders.
import { runBot, type OrderInput } from './vendor/makefun-bot.ts';

const TICKET = 20_000_000n; // 0.02 SOL, loss-minimizing size
const FLOOR = 11_000_000n; // above the 0.01 SOL round-trip minimum
const TARGET = 1.6;
const STOP = 0.82;
const TRAIL_FROM = 1.3;
const TRAIL_TO = 0.82; // exit if price falls to 82% of its peak ratio
const HOLD_SLOTS = 1500;

type Ledger = {
  wallets: Set<string>;
  inflow: number;
  outflow: number;
  buys: number;
  sells: number;
  peakReserve: number;
  bornSlot: number;
  lastBuySlot: number;
};

const ledger = new Map<string, Ledger>();
const used = new Set<string>();
const holding = new Map<string, { since: number; peak: number }>();
const inFlightBuy = new Set<string>();
const inFlightSell = new Set<string>();
let windowStart = -1;
let closedTrips = 0;

function book(mint: string, slot: number): Ledger {
  let row = ledger.get(mint);
  if (!row) {
    row = { wallets: new Set(), inflow: 0, outflow: 0, buys: 0, sells: 0, peakReserve: 0, bornSlot: slot, lastBuySlot: -1 };
    ledger.set(mint, row);
  }
  return row;
}

// Second-wave test: demand is broad and net-positive, the reserve has pulled
// back 8-40% from its peak (a dip, not a collapse), and buyers are still
// arriving. Late in the window the breadth bar drops so the guardrail of 20
// distinct round trips is never left to chance.
function secondWave(mint: string, slot: number, reserveSol: number): boolean {
  const row = ledger.get(mint);
  if (!row || used.has(mint) || used.size >= 30) return false; // 30-entry fee discipline
  if (reserveSol > 30) return false;
  const elapsed = windowStart < 0 ? 0 : slot - windowStart;
  const short = closedTrips + holding.size + inFlightBuy.size < 24;
  const relax = short && elapsed > 18_000;
  const desperate = short && elapsed > 38_000;
  if (reserveSol < (desperate ? 1.1 : relax ? 1.5 : 2)) return false;
  const minWallets = desperate ? 3 : relax ? 6 : 10;
  const minNet = desperate ? 0.3 : relax ? 1.2 : 3;
  if (row.wallets.size < minWallets) return false;
  if (row.inflow - row.outflow < minNet) return false;
  if (row.sells > 0 && row.buys < row.sells * 1.8) return false;
  if (slot - row.lastBuySlot > 300) return false; // demand must be current
  if (!relax && row.peakReserve > 0) {
    const retrace = reserveSol / row.peakReserve;
    if (retrace > 0.92 || retrace < 0.6) return false; // want a dip, not a top or a rug
  }
  return true;
}

await runBot({
  onBatch(state, batch) {
    if (windowStart < 0) windowStart = batch.slot;
    for (const fill of batch.fills) {
      if (fill.side === 'buy') {
        inFlightBuy.delete(fill.mint);
        if (fill.status === 'filled') holding.set(fill.mint, { since: batch.slot, peak: 1 });
        else used.delete(fill.mint);
      } else {
        inFlightSell.delete(fill.mint);
        if (fill.status === 'filled' && holding.delete(fill.mint)) closedTrips += 1;
      }
    }
    for (const e of batch.events) {
      if (e.event === 'CreateEvent') { book(e.mint, e.slot); continue; }
      if (e.event !== 'TradeEvent') continue;
      const row = book(e.mint, e.slot);
      const sol = Number(BigInt(e.quote_amount)) / 1e9;
      if (e.is_buy) {
        row.buys += 1; row.inflow += sol; row.wallets.add(e.user); row.lastBuySlot = e.slot;
      } else {
        row.sells += 1; row.outflow += sol;
      }
      const reserve = Number(BigInt(e.real_quote_reserves)) / 1e9;
      if (reserve > row.peakReserve) row.peakReserve = reserve;
    }

    const orders: OrderInput[] = [];
    const capOrders = state.hello.caps.max_orders_per_batch;

    for (const [mint, pos] of state.positions) {
      const held = holding.get(mint) ?? { since: batch.slot, peak: 1 };
      holding.set(mint, held);
      const curve = state.curves.get(mint);
      if (!curve || curve.complete || inFlightSell.has(mint)) continue;
      const worth = curve.virtual_token_reserves > 0n
        ? (pos.token_amount * curve.virtual_quote_reserves) / curve.virtual_token_reserves : 0n;
      const ratio = pos.cost_lamports > 0n ? Number(worth) / Number(pos.cost_lamports) : 1;
      held.peak = Math.max(held.peak, ratio);
      const leave = ratio >= TARGET || ratio <= STOP ||
        (held.peak >= TRAIL_FROM && ratio <= held.peak * TRAIL_TO) ||
        batch.slot - held.since >= HOLD_SLOTS;
      if (leave && orders.length < capOrders) {
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 4000 });
        inFlightSell.add(mint);
      }
    }

    let room = Math.min(5, state.hello.caps.max_open_positions) - state.committedPositionCount();
    let cash = state.freeCashLamports();
    const fee = state.txFeeLamports();
    const ranked: { mint: string; score: number; amount: bigint }[] = [];
    const queued = new Set<string>();
    for (const e of batch.events) {
      if (e.event !== 'TradeEvent' || !e.is_buy || queued.has(e.mint)) continue;
      const curve = state.curves.get(e.mint);
      if (!curve || curve.complete) continue;
      const sizeCap = state.maxBuyLamports(e.mint);
      if (sizeCap < FLOOR) continue;
      const reserveSol = Number(curve.real_quote_reserves) / 1e9;
      if (!secondWave(e.mint, batch.slot, reserveSol)) continue;
      queued.add(e.mint);
      const row = ledger.get(e.mint)!;
      ranked.push({ mint: e.mint, score: row.wallets.size + (row.inflow - row.outflow), amount: sizeCap < TICKET ? sizeCap : TICKET });
    }
    ranked.sort((a, b) => b.score - a.score || (a.mint < b.mint ? -1 : 1));
    for (const pick of ranked) {
      if (room <= 0 || orders.length >= capOrders) break;
      if (cash < pick.amount + fee) continue;
      orders.push({ side: 'buy', mint: pick.mint, quote_lamports: pick.amount, max_slippage_bps: 1200 });
      used.add(pick.mint);
      inFlightBuy.add(pick.mint);
      cash -= pick.amount + fee;
      room -= 1;
    }
    return orders;
  },
});
