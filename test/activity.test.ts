import { test } from "node:test";
import assert from "node:assert/strict";
import { ActivityTracker } from "../src/activity.ts";
import { LocalSamples } from "../src/candles.ts";
import { CopyEngine } from "../src/engine.ts";
import { SimExecutor, FixedPrice } from "../src/sim.ts";
import { defaultConfig } from "../src/config.ts";

const MIN = 60_000;

test("activity: groups trades into online sessions and reports online/offline", () => {
  const a = new ActivityTracker(15 * MIN);
  const now = Date.now();
  for (const m of [-300, -295, -290, -100, -95, -5]) a.record("A", now + m * MIN);
  a.record("B", now - 200 * MIN);
  const [A, B] = a.summary(["A", "B"], now);
  assert.equal(A.sessions.length, 3);
  assert.deepEqual(A.sessions.map((s) => s.trades), [3, 2, 1]);
  assert.equal(A.online, true);
  assert.equal(A.onlineSince, now - 5 * MIN);
  assert.equal(B.online, false);
  assert.equal(B.offlineSince, now - 185 * MIN);
});

test("activity: ignores duplicate signatures and out-of-order backfill", () => {
  const a = new ActivityTracker(15 * MIN);
  const now = Date.now();
  a.record("A", now - 10 * MIN, "s1"); a.record("A", now - 10 * MIN, "s1");
  a.record("A", now - 30 * MIN, "s0");
  const [A] = a.summary(["A"], now);
  assert.equal(A.trades24h, 2);
  assert.equal(A.sessions.length, 2);
});

test("local candles: 1-minute OHLC in USD", () => {
  const s = new LocalSamples();
  const t0 = Date.parse("2026-12-01T10:00:00Z");
  for (const [dt, p] of [[0, 1], [10_000, 3], [20_000, 2], [61_000, 4]]) s.add("M", t0 + dt, p);
  const c = s.candles("M", t0, t0 + 120_000, 100);
  assert.deepEqual(c, [{ t: t0, o: 100, h: 300, l: 100, c: 200 }, { t: t0 + MIN, o: 400, h: 400, l: 400, c: 400 }]);
});

test("positions keep entry details for the chart", async () => {
  const cfg = { ...defaultConfig, entryEur: 50, slippagePct: 0.03, feePct: 0, idleSwitchSeconds: 0 };
  const e = new CopyEngine(cfg, new SimExecutor(cfg), new FixedPrice(100));
  e.setRanking(["A", "B"]);
  await e.onTraderTrade({ wallet: "A", mint: "m", side: "buy", priceSol: 1, ts: Date.now() });
  const p = e.openPositions[0];
  assert.equal(p.traderPriceSol, 1);
  assert.ok(Math.abs(p.entryPriceSol - 1.03) < 1e-9);
  assert.equal(p.solUsdAtEntry, 108);
  await e.onTraderTrade({ wallet: "A", mint: "m", side: "sell", priceSol: 2, ts: Date.now() });
  assert.ok(Math.abs(e.history[0].exitPriceSol! - 1.94) < 1e-9);
});

test("open positions show live profit/loss", async () => {
  const cfg = { ...defaultConfig, entryEur: 50, slippagePct: 0, feePct: 0, idleSwitchSeconds: 0 };
  const e = new CopyEngine(cfg, new SimExecutor(cfg), new FixedPrice(100));
  e.setRanking(["A", "B"]);
  await e.onTraderTrade({ wallet: "A", mint: "m", side: "buy", priceSol: 1, ts: Date.now() });
  assert.equal(e.state.openPositions[0].pnlEurNow, 0);
  await e.onPrice("m", 1.2, Date.now());
  const p = e.state.openPositions[0];
  assert.ok(Math.abs(p.pnlPctNow! - 20) < 1e-9);
  assert.ok(Math.abs(p.pnlEurNow! - 10) < 1e-9); // 50 EUR * 20%
  assert.ok(Math.abs(e.state.openPnlEur - 10) < 1e-9);
});

test("AI trader: a failed screen skips the copy, a passed one opens it with the scores", async () => {
  const cfg = { ...defaultConfig, entryEur: 50, slippagePct: 0, feePct: 0, idleSwitchSeconds: 0 };
  const e = new CopyEngine(cfg, new SimExecutor(cfg), new FixedPrice(100));
  e.setRanking(["A", "B"]);
  e.screen = async (t) => ({ mint: t.mint, trader: t.wallet, at: 0, safety: t.mint === "bad" ? 20 : 90, buzz: 50,
    safetyNotes: [], buzzNotes: [], info: {}, decision: t.mint === "bad" ? "skip" : "copy", why: t.mint === "bad" ? "rug" : "ok" });
  await e.onTraderTrade({ wallet: "A", mint: "bad", side: "buy", priceSol: 1, ts: Date.now() });
  assert.equal(e.openPositions.length, 0);
  assert.ok(e.events.some((x) => x.type === "skipped" && x.reason.includes("rug")));
  await e.onTraderTrade({ wallet: "A", mint: "good", side: "buy", priceSol: 1, ts: Date.now() });
  assert.deepEqual(e.openPositions[0].checks, { safety: 90, buzz: 50, why: "ok" });
  assert.equal(e.checks.length, 2);
});
