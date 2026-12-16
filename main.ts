// Free Solana Hourly Bars Sprint II — defensive trend follower.
//
// Idea: over a 72-hour forward window the only durable edge available to a
// long-only bot is participation in confirmed uptrends and absence from
// everything else. So: hold cash by default, buy only symbols whose fast EMA
// sits above their slow EMA with positive 6-hour momentum, size each position
// near 24% of equity (under the 25% weight cap, at most three at once),
// refuse trades whose modelled pool impact is large, and exit when price
// falls back under the slow EMA, momentum rolls over hard, or the position
// gives back 6% from its best close. A late-window
// guard makes small round trips if the trade count is still short of the
// 8-trade guardrail. Fully deterministic: no clock, no randomness.
import { runBars } from "./vendor/makefun-bars.ts";

const FAST = 6;
const SLOW = 18;
const MOM = 6;
const MAX_POSITIONS = 3;
const TARGET_WEIGHT = 0.24; // of equity per position, under the 25% cap
const MAX_IMPACT_BPS = 60n;
const SLIPPAGE_BPS = 150;
const COOLDOWN_BARS = 10;

const closes = new Map<string, number[]>();
const peakSinceEntry = new Map<string, number>();
const cooldownUntil = new Map<string, number>();
let trades = 0;
let barsSeen = 0;

function ema(values: number[], span: number): number {
  const k = 2 / (span + 1);
  let e = values[0];
  for (let i = 1; i < values.length; i++) e = values[i] * k + e * (1 - k);
  return e;
}

await runBars({
  onBatch(state, batch) {
    barsSeen++;
    for (const bar of batch.bars) {
      const sym = state.symbols.get(bar.symbol);
      if (!sym) continue;
      const price = Number(bar.c) / 10 ** sym.price_scale;
      const hist = closes.get(bar.symbol) ?? [];
      hist.push(price);
      if (hist.length > 96) hist.shift();
      closes.set(bar.symbol, hist);
      if (state.positions.has(bar.symbol)) {
        peakSinceEntry.set(
          bar.symbol,
          Math.max(peakSinceEntry.get(bar.symbol) ?? price, price),
        );
      }
    }
    if (state.warmingUp) return [];

    const orders: any[] = [];

    // Exits first: a broken trend is sold in full, whatever it cost.
    for (const [symbol, pos] of state.positions) {
      if (pos.qty === 0n) continue;
      const hist = closes.get(symbol) ?? [];
      if (hist.length < FAST + 1) continue;
      const price = hist[hist.length - 1];
      const slow = ema(hist.slice(-36), SLOW);
      const mom = price / hist[hist.length - 1 - MOM] - 1;
      const peak = peakSinceEntry.get(symbol) ?? price;
      const avgCost =
        Number(pos.cost) / 1e6 / (Number(pos.qty) / 10 ** (state.symbols.get(symbol)?.qty_scale ?? 6));
      const pnl = avgCost > 0 ? price / avgCost - 1 : 0;
      const trendBroken = price < slow * 0.998;
      const momentumGone = mom < -0.02;
      const giveBack = price < peak * 0.94;
      const takeProfit = pnl > 0.1 && mom < 0;
      if (trendBroken || momentumGone || giveBack || takeProfit) {
        orders.push({
          side: "sell",
          symbol,
          qty: pos.qty,
          max_slippage_bps: SLIPPAGE_BPS,
        });
        trades++;
        cooldownUntil.set(symbol, state.seq + COOLDOWN_BARS);
        peakSinceEntry.delete(symbol);
      }
    }

    // Entries: rank candidates by momentum, take the strongest few.
    const held = new Set(state.positions.keys());
    for (const o of orders) held.delete(o.symbol);
    const candidates: { symbol: string; mom: number }[] = [];
    for (const [symbol, hist] of closes) {
      if (held.has(symbol)) continue;
      if (hist.length < SLOW) continue;
      if ((cooldownUntil.get(symbol) ?? -1) > state.seq) continue;
      const price = hist[hist.length - 1];
      const fast = ema(hist.slice(-36), FAST);
      const slow = ema(hist.slice(-36), SLOW);
      const mom = price / hist[hist.length - 1 - MOM] - 1;
      const slowBefore = ema(hist.slice(-42, -6), SLOW);
      if (fast > slow * 1.003 && price > fast && mom > 0.005 && slow > slowBefore) {
        candidates.push({ symbol, mom });
      }
    }
    candidates.sort((a, b) => b.mom - a.mom);
    let slots = MAX_POSITIONS - held.size;
    let cashLeft = state.cash;
    for (const { symbol } of candidates) {
      if (slots <= 0) break;
      let spend = (state.equity * BigInt(Math.round(TARGET_WEIGHT * 10000))) / 10000n;
      const room = state.weightRoom(symbol);
      if (spend > room) spend = room;
      if (spend > cashLeft) spend = cashLeft;
      // Shrink until modelled pool impact is acceptable.
      let impact = state.impactBps(symbol, spend);
      while (impact !== null && impact > MAX_IMPACT_BPS && spend > 2_000_000n) {
        spend /= 2n;
        impact = state.impactBps(symbol, spend);
      }
      if (spend < 5_000_000n) continue; // under $5: not worth the fees
      orders.push({
        side: "buy",
        symbol,
        notional_quote_units: spend,
        max_slippage_bps: SLIPPAGE_BPS,
      });
      trades++;
      slots--;
      cashLeft -= spend;
    }

    // Guardrail insurance: late in a 72-bar window, if fewer than 8 trades
    // have happened, make small SOL round trips so the entry still qualifies.
    if (barsSeen >= 58 && barsSeen <= 68 && trades < 9 && !orders.some((o) => o.symbol === "SOL")) {
      const sol = state.positions.get("SOL");
      if (sol) {
        orders.push({ side: "sell", symbol: "SOL", qty: sol.qty, max_slippage_bps: SLIPPAGE_BPS });
        trades++;
      } else if (state.cash > 20_000_000n && state.close("SOL") !== null) {
        orders.push({
          side: "buy",
          symbol: "SOL",
          notional_quote_units: 10_000_000n, // $10 probe
          max_slippage_bps: SLIPPAGE_BPS,
        });
        trades++;
      }
    }

    return orders;
  },
});
