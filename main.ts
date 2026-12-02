import { BPS, runBars, type BarsState } from './vendor/makefun-bars.ts';

const SYMBOL = 'CBBTC';
const SAMPLE_MINUTES = 5;
const RANGE_SAMPLES = 18;
const STALE_MINUTES = 4 * 60;
const COOLDOWN_MINUTES = 60;
const STOP_BPS = 125n;
const TRAIL_BPS = 150n;
const IMPACT_BUDGET_BPS = 20n;
const RACE_MINUTES = 24 * 60;

const closes: bigint[] = [];
let highBar = -1;
let peakValue = 0n;
let hasTraded = false;
let nextEntryBar = 0;
let exiting = false;

function observe(seq: number, close: bigint): boolean {
  if ((seq + 1) % SAMPLE_MINUTES !== 0) return false;
  const breakout = closes.length === RANGE_SAMPLES && closes.every(previous => close > previous);
  closes.push(close);
  if (closes.length > RANGE_SAMPLES) closes.shift();
  return breakout;
}

function sizeBuy(state: BarsState, probe: boolean): bigint {
  const room = state.weightRoom(SYMBOL);
  let amount = state.cash < room ? state.cash : room;
  if (probe) amount /= 100n;
  const impact = state.impactBps(SYMBOL, amount);
  if (impact === null) return 0n;
  // impactBps rounds down. Use the upper end of its one-bp interval when scaling.
  if (impact >= IMPACT_BUDGET_BPS) amount = amount * IMPACT_BUDGET_BPS / (impact + 1n);
  return amount;
}

await runBars({
  onBatch(state, batch) {
    for (const fill of batch.fills) {
      if (fill.symbol !== SYMBOL || fill.status !== 'filled') continue;
      if (fill.side === 'buy') {
        highBar = batch.seq;
        peakValue = 0n;
        hasTraded = true;
      } else {
        nextEntryBar = batch.seq + COOLDOWN_MINUTES;
        exiting = false;
      }
    }

    const bar = batch.bars.find(candidate => candidate.symbol === SYMBOL);
    if (!bar) return [];
    const breakout = observe(batch.seq, BigInt(bar.c));
    const minutesLeft = RACE_MINUTES - 1 - (batch.seq - state.warmupBars);
    if (state.warmingUp || minutesLeft <= 0 || state.hello.caps.max_orders_per_bar < 1) return [];

    const held = state.positions.get(SYMBOL);
    if (held) {
      const value = state.value(SYMBOL, held.qty);
      if (value > peakValue) {
        peakValue = value;
        highBar = batch.seq;
      }
      const stopped = value * BPS <= held.cost * (BPS - STOP_BPS);
      const trailingStop = value * BPS <= peakValue * (BPS - TRAIL_BPS);
      if (stopped || trailingStop || batch.seq - highBar >= STALE_MINUTES) exiting = true;
      if (exiting) return [{ side: 'sell', symbol: SYMBOL, qty: held.qty, max_slippage_bps: 10_000 }];
      return [];
    }

    if (batch.seq < nextEntryBar || state.positions.size >= state.hello.caps.max_open_positions) return [];
    // Leave normal entries time to earn the round trip. In a signal-free session
    // a one-percent probe in the final hour still participates in the race.
    const probe = !hasTraded && minutesLeft <= 60;
    if (!probe && (!breakout || minutesLeft <= 60)) return [];
    const amount = sizeBuy(state, probe);
    if (amount <= 0n || amount < BigInt(state.hello.fees.min_notional_quote_units)) return [];
    return [{ side: 'buy', symbol: SYMBOL, notional_quote_units: amount, max_slippage_bps: 40 }];
  },
});
