// Local replay simulator: feeds the kit dev dataset to ../main.ts as
// hello/batch/done lines and models fills with the harness fee, latency,
// cap and failure model. Usage:
//   node tools/sim.mjs [--fee-mult 2] [--slice-hours 6] [--env K=V ...]
// Prints one JSON summary line (plus per-slice lines with --slice-hours).
import { spawn } from 'node:child_process';
import { createReadStream } from 'node:fs';
import { createGunzip } from 'node:zlib';
import { createInterface } from 'node:readline';
import { createHash } from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const KIT = process.env.MF_KIT ||
  path.join(here, '..', '..', 'pumpfun-sharpest-6h-kit',
    'u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe-kit');
const NODE = process.execPath;

const args = process.argv.slice(2);
let feeMult = 1, sliceHours = 0;
const botEnv = {};
for (let i = 0; i < args.length; i++) {
  if (args[i] === '--fee-mult') feeMult = Number(args[++i]);
  else if (args[i] === '--slice-hours') sliceHours = Number(args[++i]);
  else if (args[i] === '--env') { const [k, v] = args[++i].split('='); botEnv[k] = v; }
}
const FEE = 0.0125 * feeMult;
const TX = 105000;
const LAM = 1e9;

async function loadEvents() {
  const events = [];
  for (const part of ['part-00000', 'part-00001', 'part-00002']) {
    const rl = createInterface({ input: createReadStream(path.join(KIT, 'dataset', 'events', `${part}.ndjson.gz`)).pipe(createGunzip()) });
    for await (const line of rl) {
      if (!line.trim()) continue;
      const e = JSON.parse(line);
      // feed the bot the fields it reads (the harness sends full records;
      // slimming only speeds up local tuning)
      events.push({ event: e.event, mint: e.mint, slot: e.slot, is_buy: e.is_buy,
        virtual_token_reserves: e.virtual_token_reserves,
        virtual_quote_reserves: e.virtual_quote_reserves,
        real_quote_reserves: e.real_quote_reserves,
        quote_amount: e.quote_amount });
    }
  }
  events.sort((a, b) => a.slot - b.slot);
  return events;
}

function failedTx(clientId, decidedSlot) {
  const h = createHash('sha256').update(`${clientId}:${decidedSlot}`).digest();
  return h.readUInt16BE(0) % 10000 < 200; // 200 bps seeded failures
}

async function runWindow(events, label) {
  const bot = spawn(NODE, [path.join(here, '..', 'main.ts')], {
    env: { ...process.env, ...botEnv }, stdio: ['pipe', 'pipe', 'inherit'],
  });
  const replies = [];
  let replyWaiter = null;
  const rl = createInterface({ input: bot.stdout });
  rl.on('line', (line) => {
    const msg = JSON.parse(line);
    if (replyWaiter) { const w = replyWaiter; replyWaiter = null; w(msg); }
    else replies.push(msg);
  });
  const send = async (obj, expectReply) => {
    bot.stdin.write(JSON.stringify(obj) + '\n');
    if (!expectReply) return null;
    if (replies.length) return replies.shift();
    return new Promise((res) => { replyWaiter = res; });
  };

  let cash = 10 * LAM;
  const positions = new Map(); // mint -> {tokens, cost}
  const curves = new Map(); // mint -> {vt, vq, real, complete}
  let pending = []; // {order, fillSlot, decidedSlot, decisionPrice, decisionReal}
  const fillsLog = [];
  let seq = 0, peakEq = cash, maxDd = 0, rejected = 0, failed = 0;
  const buyFills = new Map(), sellFills = new Set();
  let wins = 0, losses = 0;
  const closedPnl = new Map();

  const exitVal = (mint, tokens) => {
    const c = curves.get(mint);
    if (!c || tokens <= 0) return 0;
    return (c.vq - (c.vq * c.vt) / (c.vt + tokens)) * (1 - FEE);
  };
  const account = () => ({
    cash_lamports: String(Math.floor(cash)),
    positions: [...positions].filter(([, p]) => p.tokens > 0)
      .map(([mint, p]) => ({ mint, token_amount: String(Math.floor(p.tokens)), cost_lamports: String(Math.floor(p.cost)) })),
  });

  function resolve(order, decidedSlot, decisionPrice, decisionReal) {
    const c = curves.get(order.mint);
    const base = { client_id: order.client_id, mint: order.mint, side: order.side, decided_slot: decidedSlot, slot: decidedSlot + 2, reason: null, fee_fallback: false };
    const reject = (reason) => { rejected++; return { ...base, status: 'rejected', reason, quote_lamports: '0', token_amount: '0', fee_lamports: '0', tx_fee_lamports: '0' }; };
    if (!c || c.complete) return reject(c ? 'token_complete' : 'not_in_universe');
    if (order.side === 'buy') {
      const q = Number(order.quote_lamports);
      if (q > decisionReal * 0.01 + 1) return reject('max_order_size');
      const open = new Set([...positions.keys()].filter((m) => positions.get(m).tokens > 0));
      if (!open.has(order.mint) && open.size >= 5) return reject('max_open_positions');
      if (q + TX > cash) return reject('insufficient_cash');
      const priceNow = c.vq / c.vt;
      if (decisionPrice > 0 && priceNow / decisionPrice - 1 > order.max_slippage_bps / 10000) return reject('max_slippage');
      if (failedTx(order.client_id, decidedSlot)) {
        failed++; cash -= TX;
        return { ...base, status: 'failed', quote_lamports: '0', token_amount: '0', fee_lamports: '0', tx_fee_lamports: String(TX) };
      }
      const net = q * (1 - FEE);
      const tokens = c.vt - (c.vq * c.vt) / (c.vq + net);
      c.vt -= tokens; c.vq += net; c.real += net;
      cash -= q + TX;
      const p = positions.get(order.mint) ?? { tokens: 0, cost: 0 };
      p.tokens += tokens; p.cost += q + TX;
      positions.set(order.mint, p);
      buyFills.set(order.mint, (buyFills.get(order.mint) ?? 0) + q);
      return { ...base, status: 'filled', quote_lamports: String(Math.floor(q + TX)), token_amount: String(Math.floor(tokens)), fee_lamports: String(Math.floor(q * FEE)), tx_fee_lamports: String(TX) };
    } else {
      const p = positions.get(order.mint);
      const tokens = Math.min(Number(order.token_amount), p?.tokens ?? 0);
      if (tokens <= 0) return reject('insufficient_tokens');
      const priceNow = c.vq / c.vt;
      if (decisionPrice > 0 && 1 - priceNow / decisionPrice > order.max_slippage_bps / 10000) return reject('max_slippage');
      if (failedTx(order.client_id, decidedSlot)) {
        failed++; cash -= TX;
        return { ...base, status: 'failed', quote_lamports: '0', token_amount: '0', fee_lamports: '0', tx_fee_lamports: String(TX) };
      }
      const gross = c.vq - (c.vq * c.vt) / (c.vt + tokens);
      const received = gross * (1 - FEE) - TX;
      c.vt += tokens; c.vq -= gross; c.real = Math.max(0, c.real - gross);
      cash += received;
      const costPart = p.cost * (tokens / p.tokens);
      const pnl = received - costPart;
      closedPnl.set(order.mint, (closedPnl.get(order.mint) ?? 0) + pnl);
      if (tokens >= p.tokens * 0.999) { if (pnl > 0) wins++; else losses++; }
      p.tokens -= tokens; p.cost -= costPart;
      if (p.tokens < 1) positions.delete(order.mint);
      sellFills.add(order.mint);
      return { ...base, status: 'filled', quote_lamports: String(Math.max(0, Math.floor(received))), token_amount: String(Math.floor(tokens)), fee_lamports: String(Math.floor(gross * FEE)), tx_fee_lamports: String(TX) };
    }
  }

  await send({
    type: 'hello', protocol: 'agent-fun/replay/v2', seed: '1',
    universe: { program: '6EF8rrecthR5Dkzon8Nwu78hRvfCKubJ14M5uBEwF6P', quote: 'SOL', mayhem: 'excluded', exclude_cashback: true, sample: { hash: 'sha256', modulus: 16, residue: 15 } },
    capital: { lamports: '10000000000' },
    caps: { max_open_positions: 5, max_order_bps_of_real_reserve: 100, max_orders_per_batch: 16, shorts: false, leverage: false },
    latency_slots: 2,
    fees: { protocol_bps_fallback: 95, creator_bps_fallback: 30, base_fee_lamports: '5000', priority_fee_lamports: '100000', failed_tx_bps: 200 },
  }, false);

  // group by slot
  let i = 0;
  while (i < events.length) {
    const slot = events[i].slot;
    const group = [];
    while (i < events.length && events[i].slot === slot) group.push(events[i++]);
    for (const e of group) {
      if (e.event === 'CreateEvent') curves.set(e.mint, { vt: Number(e.virtual_token_reserves), vq: Number(e.virtual_quote_reserves), real: 0, complete: false });
      else if (e.event === 'TradeEvent') {
        const c = curves.get(e.mint) ?? { vt: 0, vq: 0, real: 0, complete: false };
        c.vt = Number(e.virtual_token_reserves); c.vq = Number(e.virtual_quote_reserves); c.real = Number(e.real_quote_reserves);
        curves.set(e.mint, c);
      } else if (e.event === 'CompleteEvent') {
        const c = curves.get(e.mint);
        if (c) c.complete = true;
      }
    }
    const fills = [];
    const still = [];
    for (const p of pending) {
      if (p.fillSlot <= slot) { const f = resolve(p.order, p.decidedSlot, p.decisionPrice, p.decisionReal); fills.push(f); fillsLog.push(f); }
      else still.push(p);
    }
    pending = still;
    // harness closes completed positions
    for (const e of group) {
      if (e.event === 'CompleteEvent' && positions.has(e.mint)) {
        const p = positions.get(e.mint);
        const received = exitVal(e.mint, p.tokens) - TX;
        cash += Math.max(0, received);
        closedPnl.set(e.mint, (closedPnl.get(e.mint) ?? 0) + received - p.cost);
        if (received > p.cost) wins++; else losses++;
        sellFills.add(e.mint);
        fills.push({ client_id: `_complete_${seq}`, mint: e.mint, side: 'sell', status: 'filled', reason: null, decided_slot: slot, slot, quote_lamports: String(Math.max(0, Math.floor(received))), token_amount: String(Math.floor(p.tokens)), fee_lamports: '0', tx_fee_lamports: String(TX), fee_fallback: false });
        positions.delete(e.mint);
      }
    }
    let eq = cash;
    for (const [mint, p] of positions) eq += exitVal(mint, p.tokens);
    if (eq > peakEq) peakEq = eq;
    maxDd = Math.max(maxDd, 1 - eq / peakEq);

    const reply = await send({ type: 'batch', seq, slot, events: group, marks: [], fills, account: account() }, true);
    seq++;
    for (const order of (reply.orders ?? []).slice(0, 16)) {
      const c = curves.get(order.mint);
      pending.push({ order, fillSlot: slot + 2, decidedSlot: slot, decisionPrice: c ? c.vq / c.vt : 0, decisionReal: c ? c.real : 0 });
    }
  }
  // resolve remaining pending at final state, then flatten
  for (const p of pending) fillsLog.push(resolve(p.order, p.decidedSlot, p.decisionPrice, p.decisionReal));
  for (const [mint, p] of [...positions]) {
    const received = exitVal(mint, p.tokens) - TX;
    cash += Math.max(0, received);
    closedPnl.set(mint, (closedPnl.get(mint) ?? 0) + received - p.cost);
    if (received > p.cost) wins++; else losses++;
    sellFills.add(mint);
    positions.delete(mint);
  }
  await send({ type: 'done', seq, reason: 'end_of_data', account: account() }, false);
  bot.stdin.end();
  await new Promise((res) => bot.on('exit', res));

  const roundTrips = [...buyFills].filter(([m, q]) => q >= 0.01 * LAM && sellFills.has(m)).length;
  const summary = {
    label, pnlSol: +((cash - 10 * LAM) / LAM).toFixed(4),
    roundTripCoins: roundTrips, buyCoins: buyFills.size,
    wins, losses, maxDrawdownPct: +(maxDd * 100).toFixed(2),
    rejected, failed, fills: fillsLog.filter((f) => f.status === 'filled').length,
  };
  console.log(JSON.stringify(summary));
  if (process.env.MF_DEBUG) console.log([...closedPnl].sort((a,b)=>a[1]-b[1]).map(([m,v])=>`${m.slice(0,6)}:${(v/1e9).toFixed(3)}`).join(' '));
  return summary;
}

const events = await loadEvents();
if (sliceHours > 0) {
  const span = sliceHours * 16800; // ~16800 slots/hour at ~214ms/slot
  const start = events[0].slot, end = events[events.length - 1].slot;
  for (let s = start, k = 0; s < end; s += span, k++) {
    await runWindow(events.filter((e) => e.slot >= s && e.slot < s + span), `slice${k}`);
  }
} else {
  await runWindow(events, 'full24h');
}
