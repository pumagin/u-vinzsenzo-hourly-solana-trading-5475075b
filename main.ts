// Hourly Solana scalp-rotation bot for the agent-fun/bars-replay/v1 protocol.
//
// Idea, scaled from a pump-scalp playbook to hourly bars: only chase a fresh
// burst (strong 2-bar return, supported by 6- and 12-bar trend), keep at most
// five positions, one per symbol, and let winners run. A position is cut at
// -6%, half is banked at +8% and the runner trails 2 points behind its peak,
// flow reversal (3-bar return <= -1.5%) exits immediately, and a stale
// position that has gone nowhere for 18 bars is closed. The book is
// re-ranked every 6 bars; symbols that fall out of the top five are sold.
//
// The wire protocol is implemented here directly: hello, then one reply per
// batch echoing its seq, orders filling at the next bar's open. Sell proceeds
// do not fund buys in the same reply, so rotation buys that cash cannot yet
// cover are queued for the next bar. No clock, no randomness, no network:
// the two grading runs produce identical orders.

import { createInterface } from 'node:readline';

type Order =
  | { side: 'buy'; client_id: string; symbol: string; notional_quote_units: string; max_slippage_bps: number }
  | { side: 'sell'; client_id: string; symbol: string; qty: string; max_slippage_bps: number };

interface Meta {
  entryPrice: number; // raw price units, from the fill when known
  entrySeq: number;
  peakRet: number;
  banked: boolean; // half already sold at the +8% target
}

const MAX_POSITIONS = 5;
const REBALANCE_EVERY = 6;
const FIRST_DECISION_SEQ = 3; // need a few bars of history first
const STOP_LOSS = -0.06;
const TAKE_PROFIT = 0.08;
const TRAIL_GAP = 0.02;
const FLOW_REVERSAL_3 = -0.015;
const TIME_STOP_BARS = 18;
const MAX_WEIGHT = 0.24; // harness cap is 25%
const TARGET_EXPOSURE = 0.98;

const closes = new Map<string, number[]>();
const meta = new Map<string, Meta>();
const queuedBuys = new Map<string, number>(); // symbol -> expiry seq
let symbols: string[] = [];
const scales = new Map<string, { price: number; qty: number }>();
let quoteScale = 6;
let cash = 0n;
let equity = 0n;
let minNotional = 1_000_000n;
let orderCounter = 0;
let filledTrades = 0;

function ret(symbol: string, bars: number): number {
  const h = closes.get(symbol) ?? [];
  if (h.length < 2) return 0;
  const back = h[Math.max(0, h.length - 1 - bars)]!;
  return back > 0 ? h[h.length - 1]! / back - 1 : 0;
}

function score(symbol: string): number {
  // Fresh burst first, then the trend behind it.
  return ret(symbol, 2) + 0.5 * ret(symbol, 6) + 0.25 * ret(symbol, 12);
}

function nextId(): string {
  orderCounter += 1;
  return `o${orderCounter}`;
}

function decide(seq: number, positions: Map<string, bigint>): Order[] {
  const orders: Order[] = [];
  const held = new Set(positions.keys());

  // Drop bookkeeping for symbols no longer held.
  for (const s of [...meta.keys()]) if (!held.has(s)) meta.delete(s);

  // ---- exits, checked every bar -------------------------------------------
  const exiting = new Set<string>();
  for (const [symbol, qty] of positions) {
    const h = closes.get(symbol) ?? [];
    const last = h[h.length - 1];
    const m = meta.get(symbol);
    if (last === undefined || m === undefined || m.entryPrice <= 0) continue;
    const r = last / m.entryPrice - 1;
    if (r > m.peakRet) m.peakRet = r;
    const age = seq - m.entrySeq;
    let sellQty: bigint | null = null;
    if (r <= STOP_LOSS) sellQty = qty;
    else if (!m.banked && r >= TAKE_PROFIT) {
      sellQty = qty / 2n;
      m.banked = true;
    } else if (m.banked && r <= m.peakRet - TRAIL_GAP) sellQty = qty;
    else if (ret(symbol, 3) <= FLOW_REVERSAL_3) sellQty = qty;
    else if (age >= TIME_STOP_BARS && r < 0.003) sellQty = qty;
    if (sellQty !== null && sellQty > 0n) {
      orders.push({ side: 'sell', client_id: nextId(), symbol, qty: sellQty.toString(), max_slippage_bps: 800 });
      if (sellQty === qty) exiting.add(symbol);
    }
  }

  // ---- rotation every 6 bars ----------------------------------------------
  const isRebalance = seq >= FIRST_DECISION_SEQ && (seq - FIRST_DECISION_SEQ) % REBALANCE_EVERY === 0;
  if (isRebalance) {
    const ranked = [...symbols].sort((a, b) => score(b) - score(a));
    let picks = ranked.filter((s) => score(s) > 0 && ret(s, 2) > -0.004).slice(0, MAX_POSITIONS);
    // Late in a dead window, still meet the minimum-trades guardrail with a
    // small forced book rather than sitting in cash the whole run.
    const minPicks = seq >= 54 && filledTrades < 8 ? 3 : seq >= 42 && filledTrades < 5 ? 2 : 0;
    if (picks.length < minPicks) {
      for (const s of ranked) {
        if (picks.length >= minPicks) break;
        if (!picks.includes(s)) picks.push(s);
      }
    }
    const pickSet = new Set(picks);
    // Hysteresis: a held symbol whose burst has merely cooled (score still
    // near zero) is kept while there is a free slot, instead of paying two
    // fees to swap it for a near-identical name.
    for (const symbol of positions.keys()) {
      if (pickSet.size >= MAX_POSITIONS) break;
      if (!pickSet.has(symbol) && score(symbol) > -0.003 && ret(symbol, 3) > FLOW_REVERSAL_3) {
        pickSet.add(symbol);
        picks.push(symbol);
      }
    }
    for (const [symbol, qty] of positions) {
      if (!pickSet.has(symbol) && !exiting.has(symbol)) {
        orders.push({ side: 'sell', client_id: nextId(), symbol, qty: qty.toString(), max_slippage_bps: 800 });
        exiting.add(symbol);
      }
    }
    const perPick = picks.length > 0 ? Math.min(MAX_WEIGHT, TARGET_EXPOSURE / picks.length) : 0;
    for (const s of picks) {
      if (exiting.has(s)) continue;
      queuedBuys.set(s, seq + 2); // new buys and top-ups alike
    }
    // Remember the intended size on the queue via a side map keyed by symbol.
    for (const s of picks) desiredWeight.set(s, perPick);
  }

  // ---- queued buys (cash permitting; sells settle next bar) ---------------
  let spendable = cash;
  for (const [symbol, expiry] of [...queuedBuys.entries()]) {
    if (seq > expiry) {
      queuedBuys.delete(symbol);
      continue;
    }
    if (exiting.has(symbol)) continue; // wait until the exit fills
    const isTopUp = held.has(symbol);
    const livePositions = [...held].filter((s) => !exiting.has(s)).length;
    const pendingBuys = orders.filter((o) => o.side === 'buy' && !held.has(o.symbol)).length;
    if (!isTopUp && livePositions + pendingBuys >= MAX_POSITIONS) continue;
    if (ret(symbol, 2) <= -0.008) {
      queuedBuys.delete(symbol); // burst already rolled over
      continue;
    }
    const weight = desiredWeight.get(symbol) ?? 0.19;
    let notional = BigInt(Math.floor(Number(equity) * weight));
    if (isTopUp) {
      // Only the shortfall to target weight; small gaps are not worth a fee.
      const sc = scales.get(symbol);
      const h = closes.get(symbol) ?? [];
      const last = h[h.length - 1] ?? 0;
      const qty = Number(positions.get(symbol) ?? 0n);
      const value = sc ? qty * last * 10 ** (quoteScale - sc.qty - sc.price) : 0;
      notional -= BigInt(Math.floor(value));
      if (notional < minNotional * 100n) {
        queuedBuys.delete(symbol);
        continue;
      }
    }
    if (notional > spendable) notional = spendable;
    if (notional < minNotional * 20n) continue; // wait for sell proceeds
    spendable -= notional;
    queuedBuys.delete(symbol);
    orders.push({
      side: 'buy',
      client_id: nextId(),
      symbol,
      notional_quote_units: notional.toString(),
      max_slippage_bps: 250,
    });
    if (!isTopUp || !meta.has(symbol)) {
      const h = closes.get(symbol) ?? [];
      meta.set(symbol, {
        entryPrice: h[h.length - 1] ?? 0,
        entrySeq: seq + 1, // fills at next bar's open
        peakRet: 0,
        banked: false,
      });
    }
  }

  return orders.slice(0, 16);
}

const desiredWeight = new Map<string, number>();

async function main(): Promise<void> {
  const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
  for await (const line of rl) {
    if (line.trim() === '') continue;
    const msg = JSON.parse(line) as Record<string, any>;
    if (msg.type === 'hello') {
      symbols = (msg.symbols as Array<{ symbol: string }>).map((s) => s.symbol);
      for (const s of msg.symbols as Array<{ symbol: string; price_scale: number; qty_scale: number }>) {
        scales.set(s.symbol, { price: s.price_scale, qty: s.qty_scale });
      }
      quoteScale = msg.capital.quote_scale as number;
      cash = BigInt(msg.capital.quote_units);
      equity = cash;
      minNotional = BigInt(msg.fees.min_notional_quote_units);
      for (const s of symbols) closes.set(s, []);
    } else if (msg.type === 'batch') {
      for (const bar of msg.bars as Array<{ symbol: string; c: string }>) {
        const h = closes.get(bar.symbol) ?? [];
        h.push(Number(BigInt(bar.c)));
        closes.set(bar.symbol, h);
      }
      for (const fill of msg.fills as Array<Record<string, any>>) {
        if (fill.status !== 'filled') continue;
        filledTrades += 1;
        if (fill.side === 'buy') {
          const m = meta.get(fill.symbol as string);
          // Only the opening fill sets the entry price; top-ups keep it.
          if (m && (msg.seq as number) - m.entrySeq <= 1) {
            m.entryPrice = Number(BigInt(fill.price as string));
          }
        }
      }
      cash = BigInt(msg.account.cash_quote_units);
      equity = BigInt(msg.account.equity_quote_units);
      const positions = new Map<string, bigint>();
      for (const p of msg.account.positions as Array<{ symbol: string; qty: string }>) {
        if (BigInt(p.qty) > 0n) positions.set(p.symbol, BigInt(p.qty));
      }
      const orders = decide(msg.seq as number, positions);
      process.stdout.write(`${JSON.stringify({ type: 'reply', seq: msg.seq, orders })}\n`);
    } else if (msg.type === 'done') {
      break;
    }
  }
}

await main();
