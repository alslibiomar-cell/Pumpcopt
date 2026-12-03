import { test } from "node:test";
import assert from "node:assert/strict";
import { CopyEngine } from "../src/engine.ts";
import { SimExecutor, FixedPrice } from "../src/sim.ts";
import { defaultConfig } from "../src/config.ts";
import { StatsTracker } from "../src/stats.ts";
import { summarize, traderSummary } from "../src/compare.ts";

const cfg = { ...defaultConfig, entryEur: 50, slippagePct: 0, feePct: 0, idleSwitchSeconds: 0, stopLossPct: null, dailyLossLimitEur: 1e9 };
let ts = 1_000_000;
const buy = (mint: string, priceSol: number) => ({ wallet: "A", mint, side: "buy" as const, priceSol, ts: ts++ });
const sell = (mint: string, priceSol: number) => ({ wallet: "A", mint, side: "sell" as const, priceSol, ts: ts++ });

test("AI agent vs real traders: summaries", async () => {
  const c = { ...cfg };
  const ai = new CopyEngine(c, new SimExecutor(c), new FixedPrice(100));
  const plain = new CopyEngine(c, new SimExecutor(c), new FixedPrice(100));
  // the AI skips "rug" only
  ai.screen = async (t) => ({ mint: t.mint, trader: t.wallet, at: t.ts, safety: t.mint === "rug" ? 0 : 90, buzz: 50, safetyNotes: [], buzzNotes: [],
    decision: t.mint === "rug" ? "skip" : "copy", why: "", info: {} }) as any;
  for (const e of [ai, plain]) e.setRanking(["A", "B"]);
  const stats = new StatsTracker();
  const trades = [buy("good", 1), sell("good", 1.5), buy("rug", 1), sell("rug", 0.2)];
  for (const t of trades) { stats.record(t); await ai.onTraderTrade(t); await plain.onTraderTrade(t); }

  const a = summarize(ai.history, ai.state.openPositions, 0);
  const p = summarize(plain.history, plain.state.openPositions, 0);
  assert.equal(a.closed, 1); assert.equal(p.closed, 2);
  assert.equal(a.winRate, 1); assert.equal(p.winRate, 0.5);
  assert.ok(Math.abs(a.pnlEur - 25) < 1e-6);        // 50 € × +50 %
  assert.ok(Math.abs(p.pnlEur - (25 - 40)) < 1e-6); // plus 50 € × −80 %


  const tr = traderSummary(stats.closedTrades, 0, 50);
  assert.equal(tr.closed, 2); assert.equal(tr.winRate, 0.5);
  assert.ok(Math.abs(tr.pnlEur - (25 - 40)) < 1e-6);
  assert.equal(tr.perWallet.A.closed, 2);
});

test("compare only counts trades since the start time", () => {
  const t = (closedAt: number, pnlEur: number) => ({ mint: "m" + closedAt, closedAt, pnlEur } as any);
  const s = summarize([t(5, 10), t(20, -3), t(30, 7)], [{ pnlEurNow: 2 }, { pnlEurNow: null }], 10);
  assert.equal(s.closed, 2); assert.equal(s.pnlEur, 4); assert.equal(s.bestEur, 7); assert.equal(s.worstEur, -3);
  assert.equal(s.open, 2); assert.equal(s.openPnlEur, 2);
  const empty = summarize([], [], 0);
  assert.equal(empty.winRate, null); assert.equal(empty.avgEur, null);
});

test("trial: our agent takes 3 trades then stops new entries", async () => {
  const c = { ...cfg, tradeLimit: 3, maxOpenPositions: 10 };
  const ai = new CopyEngine(c, new SimExecutor(c), new FixedPrice(100));
  ai.setRanking(["A"]);
  for (const m of ["t1", "t2", "t3", "t4", "t5"]) await ai.onTraderTrade(buy(m, 1));
  assert.equal(ai.openPositions.length, 3); assert.equal(ai.tradesTaken, 3);
  assert.ok(ai.events.some((e) => e.type === "skipped" && e.reason === "trade limit reached"));
  // sells still follow the trader after the limit
  await ai.onTraderTrade(sell("t1", 2)); assert.equal(ai.openPositions.length, 2);
});

test("take-profit at +15% sells; stop-loss 0 means off", async () => {
  const c = { ...cfg, tradeLimit: 0, takeProfitPct: 0.15, stopLossPct: 0 };
  const e = new CopyEngine(c, new SimExecutor(c), new FixedPrice(100));
  e.setRanking(["A"]);
  await e.onTraderTrade(buy("tp", 1)); await e.onTraderTrade(buy("sl", 1));
  await e.onPrice("sl", 0.1, ts++); assert.equal(e.openPositions.length, 2); // −90 %, stop-loss off
  await e.onPrice("tp", 1.1, ts++); assert.equal(e.openPositions.length, 2);
  await e.onPrice("tp", 1.16, ts++); assert.equal(e.openPositions.length, 1);
  assert.equal(e.history[0].reason, "take_profit");
});

test("traders' open trades: bought and not yet sold, old ones hidden", () => {
  const s = new StatsTracker();
  const T = 10_000_000;
  s.record({ wallet: "A", mint: "x", side: "buy", priceSol: 1, ts: T });
  s.record({ wallet: "A", mint: "x", side: "buy", priceSol: 2, ts: T + 1 });
  s.record({ wallet: "B", mint: "y", side: "buy", priceSol: 1, ts: T + 2 });
  s.record({ wallet: "B", mint: "y", side: "sell", priceSol: 1.5, ts: T + 3 });
  s.record({ wallet: "C", mint: "z", side: "buy", priceSol: 1, ts: T - 7 * 3600_000 });
  const o = s.openLots(T + 10);
  assert.deepEqual(o.map((l) => l.mint), ["x"]);
  assert.equal(o[0].buys, 2); assert.equal(o[0].costSol, 2); assert.equal(o[0].tokens, 1.5);
});
