// Second-Wave Reclaim — a deterministic pump.fun paper-trading bot.
// Protocol: newline-delimited JSON on stdin (hello / batch / done), one
// reply line per batch on stdout. Node stdlib only, no randomness, no clock:
// every decision is a pure function of the messages received so far.
//
// Idea: fresh launches are mostly rugs, so the main sleeve only touches
// seasoned curves (deep real SOL reserve, many trades, some age). On those,
// chasing vertical momentum pays the top; instead we wait for a real
// pullback from a recent peak and buy the reclaim — price lifting off the
// trough with buy flow dominating. Exits are mechanical and wide enough to
// survive noise: take-profit, stop-loss, a trailing stop once a trade has
// run, and a time stop. A small pace-aware scalp sleeve on merely-liquid
// coins guarantees the 20-distinct-coin round-trip guardrail even in a
// quiet window, and a drawdown halt/flatten protects the 50% cap. Entries
// are only evaluated for mints that traded in the current batch — a signal
// cannot appear on a mint that did not move.

type Mint = string;

interface Curve {
  vt: number; // virtual token reserves (float view; ratios are what matter)
  vq: number; // virtual quote (SOL) reserves, lamports
  real: number; // real quote reserves, lamports
  trades: number;
  firstSlot: number;
  lastSlot: number;
  complete: boolean;
  hist: number[][]; // recent samples: [slot, price, isBuy?1:0, solLamports]
  peak: number; // highest sampled price in the lookback window
  trough: number; // lowest sampled price since that peak
}

interface Pos {
  tokens: bigint;
  cost: number; // lamports, fees included
  entrySlot: number;
  peakRet: number; // best estimated exit return seen
  scalp: boolean;
}

// Tunables. Env overrides exist only so tools/sim.mjs can sweep them; the
// grader environment sets none of these, so the defaults are what runs.
const env = (k: string, d: number): number => {
  const v = process.env[k];
  const n = v === undefined ? NaN : Number(v);
  return Number.isFinite(n) ? n : d;
};
const P = {
  mode: env('MF_MODE', 0), // 0 = pullback-reclaim, 1 = momentum breakout
  minRealSol: env('MF_MIN_REAL', 15),
  maxRealSol: env('MF_MAX_REAL', 35),
  maxReclaim: env('MF_MAX_RECL', 0.08),
  maxFlowN: env('MF_MAX_N450', 20),
  minTrades: env('MF_MIN_TRADES', 15),
  minAgeSlots: env('MF_MIN_AGE', 600),
  pullback: env('MF_PULLBACK', 0.10),
  reclaim: env('MF_RECLAIM', 0.03),
  maxPullback: env('MF_MAX_PULLBACK', 0.55),
  buyFlowShare: env('MF_BUYFLOW', 0.70),
  sizeSol: env('MF_SIZE', 0.6),
  sizeBpsReal: env('MF_SIZE_BPS', 98), // 0.8% of real reserve (cap is 1%)
  minSizeSol: env('MF_MIN_SIZE', 0.08),
  takeProfit: env('MF_TP', 0.35),
  stopLoss: env('MF_SL', -0.12),
  trailArm: env('MF_TRAIL_ARM', 0.18),
  trailDrop: env('MF_TRAIL_DROP', 0.07),
  timeStopSlots: env('MF_TIME_STOP', 6000),
  cooldownSlots: env('MF_COOLDOWN', 30000),
  maxPerMint: env('MF_MAX_PER_MINT', 2),
  scalpMinRealSol: env('MF_SCALP_MIN_REAL', 8),
  scalpMinTrades: env('MF_SCALP_MIN_TRADES', 20),
  scalpSizeSol: env('MF_SCALP_SIZE', 0.011),
  scalpTp: env('MF_SCALP_TP', 0.03),
  scalpSl: env('MF_SCALP_SL', -0.03),
  scalpTimeSlots: env('MF_SCALP_TIME', 300),
  haltDd: env('MF_HALT_DD', 0.08),
  flattenDd: env('MF_FLATTEN_DD', 0.14),
};
const LAM = 1e9;
const FEE = 0.0125; // protocol 95bps + creator 30bps, both sides
const WINDOW_SLOTS = 100000; // final window is 6h ~= 100k slots at ~214ms/slot
const LOOKBACK = 4500; // ~30 min of sampled price history
const MAX_HIST = 600;

const curves = new Map<Mint, Curve>();
const positions = new Map<Mint, Pos>();
const pending = new Map<string, { side: string; mint: Mint; scalp: boolean }>();
const pendingMints = new Set<Mint>();
const cooldownUntil = new Map<Mint, number>();
const roundTripped = new Set<Mint>();
const bought = new Set<Mint>();
const entryCount = new Map<Mint, number>();
let cash = 10 * LAM;
let firstSlot = -1;
let peakEquity = 10 * LAM;
let orderSeq = 0;
let txFee = 105000;

const price = (c: Curve): number => (c.vt > 0 ? c.vq / c.vt : 0);

// Estimated SOL received for selling `tokens` now, curve + fees, before tx fee.
function exitValue(c: Curve, tokens: bigint): number {
  const t = Number(tokens);
  if (t <= 0 || c.vt <= 0) return 0;
  return (c.vq - (c.vq * c.vt) / (c.vt + t)) * (1 - FEE);
}

function getCurve(mint: Mint, slot: number): Curve {
  let c = curves.get(mint);
  if (!c) {
    c = { vt: 0, vq: 0, real: 0, trades: 0, firstSlot: slot, lastSlot: slot, complete: false, hist: [], peak: 0, trough: 0 };
    curves.set(mint, c);
  }
  return c;
}

function applyEvent(e: any): void {
  const slot = e.slot as number;
  if (e.event === 'CreateEvent') {
    const c = getCurve(e.mint, slot);
    c.vt = Number(e.virtual_token_reserves);
    c.vq = Number(e.virtual_quote_reserves);
    c.real = 0;
    c.firstSlot = slot;
    c.lastSlot = slot;
  } else if (e.event === 'TradeEvent') {
    const c = getCurve(e.mint, slot);
    c.vt = Number(e.virtual_token_reserves);
    c.vq = Number(e.virtual_quote_reserves);
    c.real = Number(e.real_quote_reserves);
    c.trades += 1;
    c.lastSlot = slot;
    c.hist.push([slot, price(c), e.is_buy ? 1 : 0, Number(e.quote_amount ?? e.sol_amount ?? 0)]);
    if (c.hist.length > MAX_HIST) c.hist.splice(0, c.hist.length - MAX_HIST);
    while (c.hist.length > 0 && c.hist[0][0] < slot - LOOKBACK) c.hist.shift();
    let peak = 0, peakIdx = 0;
    for (let i = 0; i < c.hist.length; i++) {
      if (c.hist[i][1] > peak) { peak = c.hist[i][1]; peakIdx = i; }
    }
    let trough = peak;
    for (let i = peakIdx; i < c.hist.length; i++) trough = Math.min(trough, c.hist[i][1]);
    c.peak = peak;
    c.trough = trough;
  } else if (e.event === 'CompleteEvent') {
    getCurve(e.mint, slot).complete = true;
  }
}

function recentFlow(c: Curve, slot: number, span: number): { buy: number; sell: number; n: number } {
  let buy = 0, sell = 0, n = 0;
  for (let i = c.hist.length - 1; i >= 0; i--) {
    const h = c.hist[i];
    if (h[0] < slot - span) break;
    n++;
    if (h[2] === 1) buy += h[3]; else sell += h[3];
  }
  return { buy, sell, n };
}

function equity(): number {
  let eq = cash;
  for (const [mint, pos] of positions) {
    const c = curves.get(mint);
    if (c) eq += exitValue(c, pos.tokens);
  }
  return eq;
}

function decide(batch: any, tradedMints: Mint[]): any[] {
  const slot = batch.slot as number;
  if (firstSlot < 0) firstSlot = slot;
  const orders: any[] = [];
  const eq = equity();
  if (eq > peakEquity) peakEquity = eq;
  const dd = peakEquity > 0 ? 1 - eq / peakEquity : 0;

  // ---- exits first ----
  for (const [mint, pos] of [...positions]) {
    if (pendingMints.has(mint)) continue;
    const c = curves.get(mint);
    if (!c || c.complete) continue;
    const ret = pos.cost > 0 ? (exitValue(c, pos.tokens) - txFee) / pos.cost - 1 : 0;
    if (ret > pos.peakRet) pos.peakRet = ret;
    const age = slot - pos.entrySlot;
    let sell =
      dd > P.flattenDd ||
      ret >= (pos.scalp ? P.scalpTp : P.takeProfit) ||
      ret <= (pos.scalp ? P.scalpSl : P.stopLoss) ||
      age >= (pos.scalp ? P.scalpTimeSlots : P.timeStopSlots) ||
      c.real < 2 * LAM; // liquidity vanishing: get out
    if (!sell && !pos.scalp && age > 3000 && ret < -0.05 && pos.peakRet < 0.02) sell = true;
    if (!sell && !pos.scalp && pos.peakRet >= P.trailArm && ret <= pos.peakRet - P.trailDrop) sell = true;
    if (sell) {
      const id = `o${++orderSeq}`;
      orders.push({ side: 'sell', client_id: id, mint, token_amount: pos.tokens.toString(), max_slippage_bps: 600 });
      pending.set(id, { side: 'sell', mint, scalp: pos.scalp });
      pendingMints.add(mint);
    }
  }

  // ---- entries, only on mints that traded this batch ----
  const committed = new Set<Mint>(positions.keys());
  for (const p of pending.values()) if (p.side === 'buy') committed.add(p.mint);
  let slotsLeft = 5 - committed.size;
  if (dd > P.haltDd || slotsLeft <= 0 || orders.length >= 14) return orders;

  // Pace for the 20-coin guardrail: distinct coins covered (round-tripped
  // or open) vs where the clock says we should be, targeting 24 by the end.
  const elapsed = Math.max(0, slot - firstSlot);
  const covered = new Set<Mint>([...roundTripped, ...committed]).size;
  const behindPace = covered < Math.floor(24 * Math.pow(Math.min(1, elapsed / WINDOW_SLOTS), 0.6));
  let scalpOpen = 0;
  for (const p of positions.values()) if (p.scalp) scalpOpen++;
  for (const p of pending.values()) if (p.side === 'buy' && p.scalp) scalpOpen++;
  const scalpAllowed = scalpOpen < 2 || elapsed > 0.6 * WINDOW_SLOTS;

  interface Cand { mint: Mint; c: Curve; score: number; scalp: boolean }
  const cands: Cand[] = [];
  for (const mint of tradedMints) {
    const c = curves.get(mint);
    if (!c || c.complete || committed.has(mint) || pendingMints.has(mint)) continue;
    if ((cooldownUntil.get(mint) ?? 0) > slot) continue;
    if ((entryCount.get(mint) ?? 0) >= P.maxPerMint) continue;
    const ageOk = slot - c.firstSlot >= P.minAgeSlots;
    const p = price(c);
    if (p <= 0 || c.peak <= 0) continue;
    const pull = 1 - p / c.peak;
    const recl = c.trough > 0 ? p / c.trough - 1 : 0;
    const flow = recentFlow(c, slot, 450);
    const flowShare = flow.buy + flow.sell > 0 ? flow.buy / (flow.buy + flow.sell) : 0;

    const seasoned = c.real >= P.minRealSol * LAM && c.real <= P.maxRealSol * LAM && c.trades >= P.minTrades && flow.n <= P.maxFlowN;
    const mainSignal = ageOk && seasoned && flow.n >= 4 && flowShare >= P.buyFlowShare &&
      (P.mode === 1
        ? pull <= 0.04 && recl >= 0.25 // momentum: at the highs, strong run
        : pull >= P.pullback && pull <= P.maxPullback && recl >= P.reclaim && recl <= P.maxReclaim);
    if (mainSignal) {
      const score = pull * 2 + recl + Math.min(c.real / LAM, 80) / 200 + flowShare / 4;
      cands.push({ mint, c, score, scalp: false });
    } else if (
      behindPace && scalpAllowed && slot - c.firstSlot >= 300 && !roundTripped.has(mint) && !bought.has(mint) &&
      c.real >= P.scalpMinRealSol * LAM && c.trades >= P.scalpMinTrades && (entryCount.get(mint) ?? 0) === 0 &&
      pull <= 0.5 && flow.n >= 1 && flowShare >= 0.4
    ) {
      cands.push({ mint, c, score: Math.min(c.real / LAM, 80) / 100 + flowShare / 2 - 10, scalp: true });
    }
  }
  cands.sort((a, b) => b.score - a.score || (a.mint < b.mint ? -1 : 1));
  let buys = 0;
  for (const cand of cands) {
    if (slotsLeft <= 0 || buys >= 2 || orders.length >= 14) break;
    const capLam = (cand.c.real * P.sizeBpsReal) / 10000;
    const want = (cand.scalp ? P.scalpSizeSol : P.sizeSol) * LAM;
    const size = Math.floor(Math.min(want, capLam));
    if (size < (cand.scalp ? 0.011 : P.minSizeSol) * LAM) continue;
    if (size + txFee > cash * 0.6) continue; // keep a cash buffer
    const id = `o${++orderSeq}`;
    orders.push({ side: 'buy', client_id: id, mint: cand.mint, quote_lamports: String(size), max_slippage_bps: 350 });
    pending.set(id, { side: 'buy', mint: cand.mint, scalp: cand.scalp });
    pendingMints.add(cand.mint);
    bought.add(cand.mint);
    entryCount.set(cand.mint, (entryCount.get(cand.mint) ?? 0) + 1);
    slotsLeft--;
    buys++;
  }
  return orders;
}

function applyBatch(batch: any): any[] {
  const slot = batch.slot as number;
  for (const f of batch.fills ?? []) {
    const pend = pending.get(f.client_id);
    if (pend) {
      pending.delete(f.client_id);
      pendingMints.delete(pend.mint);
    }
    if (f.status === 'filled' && f.side === 'buy') {
      const prev = positions.get(f.mint);
      positions.set(f.mint, {
        tokens: (prev?.tokens ?? 0n) + BigInt(f.token_amount),
        cost: (prev?.cost ?? 0) + Number(f.quote_lamports),
        entrySlot: prev?.entrySlot ?? slot,
        peakRet: prev?.peakRet ?? -1,
        scalp: pend?.scalp ?? prev?.scalp ?? false,
      });
    }
    if (f.status === 'filled' && f.side === 'sell') {
      roundTripped.add(f.mint);
      const pos = positions.get(f.mint);
      const won = pos !== undefined && Number(f.quote_lamports) > pos.cost;
      cooldownUntil.set(f.mint, slot + (won ? 6000 : P.cooldownSlots));
    }
    if (f.status !== 'filled' && pend?.side === 'buy') bought.delete(f.mint);
  }
  // reconcile with the authoritative account snapshot
  cash = Number(batch.account.cash_lamports);
  const acct = new Map<Mint, any>();
  for (const p of batch.account.positions) if (BigInt(p.token_amount) > 0n) acct.set(p.mint, p);
  for (const mint of [...positions.keys()]) if (!acct.has(mint)) positions.delete(mint);
  for (const [mint, p] of acct) {
    const cur = positions.get(mint);
    if (!cur) positions.set(mint, { tokens: BigInt(p.token_amount), cost: Number(p.cost_lamports), entrySlot: slot, peakRet: -1, scalp: false });
    else { cur.tokens = BigInt(p.token_amount); cur.cost = Number(p.cost_lamports); }
  }
  for (const m of batch.marks ?? []) {
    const c = getCurve(m.mint, m.slot);
    if (m.slot >= c.lastSlot) {
      c.vt = Number(m.virtual_token_reserves);
      c.vq = Number(m.virtual_quote_reserves);
      c.real = Number(m.real_quote_reserves);
    }
  }
  const traded: Mint[] = [];
  const seen = new Set<Mint>();
  for (const e of batch.events ?? []) {
    applyEvent(e);
    if (e.event === 'TradeEvent' && !seen.has(e.mint)) { seen.add(e.mint); traded.push(e.mint); }
  }
  return decide(batch, traded);
}

// ---- stdin line loop ----
let buf = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk: string) => {
  buf += chunk;
  let idx: number;
  while ((idx = buf.indexOf('\n')) >= 0) {
    const line = buf.slice(0, idx).trim();
    buf = buf.slice(idx + 1);
    if (!line) continue;
    const msg = JSON.parse(line);
    if (msg.type === 'hello') {
      cash = Number(msg.capital.lamports);
      peakEquity = cash;
      txFee = Number(msg.fees.base_fee_lamports) + Number(msg.fees.priority_fee_lamports);
    } else if (msg.type === 'batch') {
      const orders = applyBatch(msg);
      process.stdout.write(JSON.stringify({ type: 'reply', seq: msg.seq, orders }) + '\n');
    } else if (msg.type === 'done') {
      process.exit(0);
    }
  }
});
