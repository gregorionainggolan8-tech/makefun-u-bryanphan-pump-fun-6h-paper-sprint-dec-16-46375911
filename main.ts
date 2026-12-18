// Second-Wave Dip Rider — paper-only pump.fun replay bot (agent-fun/replay/v2).
//
// Idea, from the dev window's character: most curves decay hard after their
// first spike, so chasing breakouts buys the top. Instead this bot only
// touches coins that have already proven themselves (real SOL reserve,
// many distinct buyers, a real trade history), waits for a pullback off
// the local peak, and enters only when buy flow visibly returns. Winners
// are given room (a high take-profit guarded by a trailing stop), losers
// are cut at -25% or after about an hour — holding a dying curve is the
// loss, but so is strangling the one coin that runs.
//
// Deterministic: no clock, no randomness, no network, no environment reads.
// Decisions depend only on the hello/batch lines on stdin. One reply line
// per batch on stdout, echoing seq, orders capped by hello.caps.

type Order =
  | { side: 'buy'; client_id: string; mint: string; quote_lamports: string; max_slippage_bps: number }
  | { side: 'sell'; client_id: string; mint: string; token_amount: string; max_slippage_bps: number };

interface Curve {
  mint: string;
  firstSlot: number;
  lastTradeSlot: number;
  trades: number;
  buyers: Set<string>;
  creator: string;
  vQuote: number; // virtual SOL reserve, lamports (float is fine at this scale)
  vToken: number; // virtual token reserve, base units
  realQuote: number; // real SOL reserve, lamports
  complete: boolean;
  firstPrice: number;
  peakPrice: number;
  peakSlot: number;
  // Rolling window of recent trades for flow + trough: [slot, price, signedSol]
  window: Array<[number, number, number]>;
  entries: number;
  cooldownUntil: number;
}

interface Held {
  tokens: bigint;
  cost: bigint;
  entrySlot: number;
  peakValueRatio: number;
}

const SOL = 1e9;

// --- strategy constants (tuned on the dev window, kept round on purpose) ---
const MIN_REAL_SOL = 3; // proven liquidity; also makes the 1%-of-reserve cap >= 0.03 SOL
const MIN_TRADES = 40;
const MIN_BUYERS = 18;
const MIN_AGE_SLOTS = 1200; // ~8 minutes of life before it counts as a survivor
const PULLBACK_MIN = 0.62; // price at most 92% of peak ...
const PULLBACK_MAX = 0.92; // ... and at least 62% of it (not a corpse)
const ABOVE_BASE = 1.25; // still well above where we first saw it
const FLOW_SLOTS = 300; // ~2 minutes of flow
const FLOW_RATIO = 1.8; // buy SOL vs sell SOL in the flow window
const FLOW_MIN_SOL = 0.5;
const FLOW_MIN_BUYS = 5;
const TROUGH_SLOTS = 700;
const BOUNCE_MIN = 1.04; // price already lifting off the local trough
const SIZE_BPS_OF_REAL = 85; // 0.85% of real reserve, under the 100 bps cap
const SIZE_CAP_SOL = 0.5;
const SIZE_FLOOR_SOL = 0.02; // above the 0.01 SOL guardrail round trip
const TAKE_PROFIT = 1.9; // let a real second wave run; the trail guards it
const TRAIL_ARM = 1.35;
const TRAIL_GIVEBACK = 0.82;
const STOP_LOSS = 0.75;
const TIME_STOP_SLOTS = 9000; // ~60 minutes
const STALE_SLOTS = 2400; // no trades at all -> get out
const COOLDOWN_SLOTS = 3000;
const MAX_ENTRIES_PER_COIN = 2;
const MAX_TOTAL_ENTRIES = 70;
const BUY_SLIPPAGE_BPS = 1500;
const SELL_SLIPPAGE_BPS = 2000;

let capital = 10 * SOL;
let maxPositions = 5;
let maxOrdersPerBatch = 16;
let orderCapBps = 100;
let firstSlot = -1;
let orderSeq = 0;
let totalEntries = 0;
const curves = new Map<string, Curve>();
const held = new Map<string, Held>();
const pending = new Map<string, number>(); // mint -> slot the order was sent
const boughtCoins = new Set<string>();
let cash = capital;

function price(c: Curve): number {
  return c.vToken > 0 ? c.vQuote / c.vToken : 0;
}

// Estimated SOL back from selling `tokens` into the curve now, after the
// ~1.25% curve fees. Bonding-curve math: out = vQuote * t / (vToken + t).
function sellValue(c: Curve, tokens: bigint): number {
  const t = Number(tokens);
  if (t <= 0 || c.vToken <= 0) return 0;
  return (c.vQuote * t) / (c.vToken + t) * 0.9875;
}

function curveFor(mint: string, slot: number): Curve {
  let c = curves.get(mint);
  if (!c) {
    c = {
      mint, firstSlot: slot, lastTradeSlot: slot, trades: 0,
      buyers: new Set(), creator: '', vQuote: 0, vToken: 0, realQuote: 0,
      complete: false, firstPrice: 0, peakPrice: 0, peakSlot: slot,
      window: [], entries: 0, cooldownUntil: 0,
    };
    curves.set(mint, c);
  }
  return c;
}

function applyEvent(e: any): void {
  const c = curveFor(e.mint, e.slot);
  if (e.event === 'CreateEvent') {
    c.creator = e.creator ?? '';
    c.vQuote = Number(e.virtual_quote_reserves);
    c.vToken = Number(e.virtual_token_reserves);
    c.realQuote = 0;
  } else if (e.event === 'TradeEvent') {
    c.vQuote = Number(e.virtual_quote_reserves);
    c.vToken = Number(e.virtual_token_reserves);
    c.realQuote = Number(e.real_quote_reserves);
    c.trades += 1;
    c.lastTradeSlot = e.slot;
    const sol = Number(e.quote_amount) / SOL;
    if (e.is_buy) c.buyers.add(e.user);
    const p = price(c);
    if (p > 0) {
      if (c.firstPrice === 0) c.firstPrice = p;
      if (p > c.peakPrice) { c.peakPrice = p; c.peakSlot = e.slot; }
      c.window.push([e.slot, p, e.is_buy ? sol : -sol]);
      while (c.window.length > 0 && c.window[0][0] < e.slot - TROUGH_SLOTS) c.window.shift();
    }
  } else if (e.event === 'CompleteEvent') {
    c.complete = true;
  }
}

// Score a curve as a second-wave dip candidate; -1 means "not now".
// `relaxed` loosens the gates late in the window if the 20-coin guardrail
// is still unmet — a smaller, plainer trade beats ranking below everyone.
function dipScore(c: Curve, slot: number, relaxed: boolean): number {
  if (c.complete || c.entries >= MAX_ENTRIES_PER_COIN) return -1;
  if (slot < c.cooldownUntil || held.has(c.mint) || pending.has(c.mint)) return -1;
  const minReal = relaxed ? 1.6 : MIN_REAL_SOL;
  if (c.realQuote < minReal * SOL) return -1;
  if (c.trades < (relaxed ? 20 : MIN_TRADES)) return -1;
  if (c.buyers.size < (relaxed ? 10 : MIN_BUYERS)) return -1;
  if (slot - c.firstSlot < (relaxed ? 500 : MIN_AGE_SLOTS)) return -1;
  if (slot - c.lastTradeSlot > 60) return -1; // must be trading right now
  const p = price(c);
  if (p <= 0 || c.peakPrice <= 0 || c.firstPrice <= 0) return -1;
  const pullback = p / c.peakPrice;
  if (pullback < PULLBACK_MIN || pullback > (relaxed ? 0.92 : PULLBACK_MAX)) return -1;
  if (p < c.firstPrice * (relaxed ? 1.05 : ABOVE_BASE)) return -1;
  if (slot - c.peakSlot < 150) return -1; // peak must be behind us, not forming

  let buySol = 0, sellSol = 0, buys = 0, trough = Infinity;
  for (const [s, wp, signed] of c.window) {
    if (wp < trough) trough = wp;
    if (s >= slot - FLOW_SLOTS) {
      if (signed > 0) { buySol += signed; buys += 1; } else sellSol -= signed;
    }
  }
  if (buys < (relaxed ? 3 : FLOW_MIN_BUYS)) return -1;
  if (buySol < (relaxed ? 0.25 : FLOW_MIN_SOL)) return -1;
  if (buySol < sellSol * (relaxed ? 1.2 : FLOW_RATIO)) return -1;
  if (trough === Infinity || p < trough * (relaxed ? 1.01 : BOUNCE_MIN)) return -1;

  // Rank: strong flow and a deep-but-alive pullback first.
  const flow = buySol / (sellSol + 0.05);
  return flow * (1 - Math.abs(pullback - 0.72)) * Math.min(3, c.realQuote / (5 * SOL));
}

function decide(batch: any): Order[] {
  const slot: number = batch.slot;
  if (firstSlot < 0) firstSlot = slot;
  for (const f of batch.fills ?? []) pending.delete(f.mint);
  cash = Number(batch.account.cash_lamports);
  // Refresh holdings from the account; keep our entry slot / peak tracking.
  const seen = new Set<string>();
  for (const pos of batch.account.positions ?? []) {
    const tokens = BigInt(pos.token_amount);
    if (tokens <= 0n) continue;
    seen.add(pos.mint);
    const h = held.get(pos.mint);
    if (h) { h.tokens = tokens; h.cost = BigInt(pos.cost_lamports); }
    else held.set(pos.mint, { tokens, cost: BigInt(pos.cost_lamports), entrySlot: slot, peakValueRatio: 1 });
  }
  for (const mint of [...held.keys()]) if (!seen.has(mint)) held.delete(mint);
  for (const m of batch.marks ?? []) {
    const c = curveFor(m.mint, m.slot);
    if (m.slot >= c.lastTradeSlot) {
      c.vQuote = Number(m.virtual_quote_reserves);
      c.vToken = Number(m.virtual_token_reserves);
      c.realQuote = Number(m.real_quote_reserves);
    }
  }
  const touched = new Set<string>();
  for (const e of batch.events ?? []) { applyEvent(e); touched.add(e.mint); }
  // Pending orders resolve within a few slots; forget stale ones so a
  // rejected order never wedges a coin forever.
  for (const [mint, sent] of [...pending]) if (slot - sent > 80) pending.delete(mint);

  const orders: Order[] = [];
  const room = () => orders.length < maxOrdersPerBatch;

  // --- exits first: capital back beats a new idea ---
  for (const [mint, h] of held) {
    if (!room()) break;
    if (pending.has(mint)) continue;
    const c = curves.get(mint);
    if (!c || c.complete) continue;
    const value = sellValue(c, h.tokens);
    const ratio = h.cost > 0n ? value / Number(h.cost) : 1;
    if (ratio > h.peakValueRatio) h.peakValueRatio = ratio;
    const age = slot - h.entrySlot;
    const exit =
      ratio >= TAKE_PROFIT ||
      ratio <= STOP_LOSS ||
      (h.peakValueRatio >= TRAIL_ARM && ratio <= h.peakValueRatio * TRAIL_GIVEBACK) ||
      age >= TIME_STOP_SLOTS ||
      slot - c.lastTradeSlot >= STALE_SLOTS ||
      c.realQuote < 1.2 * SOL;
    if (exit) {
      orders.push({
        side: 'sell', client_id: `s${++orderSeq}`, mint,
        token_amount: h.tokens.toString(), max_slippage_bps: SELL_SLIPPAGE_BPS,
      });
      pending.set(mint, slot);
      c.cooldownUntil = slot + COOLDOWN_SLOTS;
    }
  }

  // --- entries ---
  const elapsed = slot - firstSlot;
  const relaxed = elapsed > 30000 && boughtCoins.size < 20;
  const openCount = held.size + [...pending.keys()].filter((m) => !held.has(m)).length;
  if (totalEntries < MAX_TOTAL_ENTRIES && openCount < maxPositions && room()) {
    const candidates: Array<[number, Curve]> = [];
    for (const mint of touched) {
      const c = curves.get(mint);
      if (!c) continue;
      const s = dipScore(c, slot, relaxed);
      if (s >= 0) candidates.push([s, c]);
    }
    candidates.sort((a, b) => b[0] - a[0] || (a[1].mint < b[1].mint ? -1 : 1));
    let slotsFree = maxPositions - openCount;
    for (const [, c] of candidates) {
      if (slotsFree <= 0 || !room() || totalEntries >= MAX_TOTAL_ENTRIES) break;
      const capLamports = Math.floor(c.realQuote * orderCapBps / 10000);
      let size = Math.min(SIZE_CAP_SOL * SOL, c.realQuote * SIZE_BPS_OF_REAL / 10000, capLamports * 0.98);
      if (size < SIZE_FLOOR_SOL * SOL) continue;
      if (size > cash - 0.05 * SOL) size = cash - 0.05 * SOL;
      if (size < SIZE_FLOOR_SOL * SOL) break;
      orders.push({
        side: 'buy', client_id: `b${++orderSeq}`, mint: c.mint,
        quote_lamports: String(Math.floor(size)), max_slippage_bps: BUY_SLIPPAGE_BPS,
      });
      pending.set(c.mint, slot);
      c.entries += 1;
      totalEntries += 1;
      boughtCoins.add(c.mint);
      cash -= size;
      slotsFree -= 1;
    }
  }
  return orders;
}

async function main(): Promise<void> {
  let buf = '';
  process.stdin.setEncoding('utf8');
  for await (const chunk of process.stdin) {
    buf += chunk;
    let nl: number;
    while ((nl = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      if (!line) continue;
      const msg = JSON.parse(line);
      if (msg.type === 'hello') {
        capital = Number(msg.capital.lamports);
        cash = capital;
        maxPositions = msg.caps.max_open_positions;
        maxOrdersPerBatch = msg.caps.max_orders_per_batch;
        orderCapBps = msg.caps.max_order_bps_of_real_reserve;
      } else if (msg.type === 'batch') {
        const orders = decide(msg);
        process.stdout.write(JSON.stringify({ type: 'reply', seq: msg.seq, orders }) + '\n');
      } else if (msg.type === 'done') {
        return;
      }
    }
  }
}

await main();
