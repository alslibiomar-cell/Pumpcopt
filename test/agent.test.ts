import { test } from "node:test";
import assert from "node:assert/strict";
import { AgentEngine } from "../src/agent.ts";
import { NewTokenScanner, trendingTokens } from "../src/scanners.ts";
import { SimExecutor, FixedPrice } from "../src/sim.ts";
import { defaultConfig } from "../src/config.ts";

const T = Date.parse("2026-12-02T12:00:00Z");
const mk = (over = {}, price = 1, decision: "copy" | "skip" = "copy") => {
  const c = { ...defaultConfig, entryEur: 50, agentTakeProfitPct: 0.15, agentStopLossPct: 0.1, slippagePct: 0, feePct: 0, tradeLimit: 0, ...over };
  const a = new AgentEngine(c, new SimExecutor(c), new FixedPrice(100));
  a.priceOf = async () => price;
  a.screen = async (cand) => ({ mint: cand.mint, trader: cand.source, at: cand.ts, safety: 90, buzz: 40, safetyNotes: [], buzzNotes: [], info: {}, decision, why: decision === "skip" ? "bad" : "ok" });
  return a;
};

test("agent buys on its own (no trader needed) with 50 EUR", async () => {
  const a = mk();
  assert.equal(await a.consider({ mint: "m1", source: "new", ts: T }), true);
  assert.equal(a.openPositions[0].costSol, 0.5);
  assert.equal(a.openPositions[0].source, "new");
});

test("agent skips tokens that fail the checks", async () => {
  const a = mk({}, 1, "skip");
  assert.equal(await a.consider({ mint: "m1", source: "trending", ts: T }), false);
  assert.equal(a.openPositions.length, 0);
  assert.equal(a.scanned[0].result, "bad");
});

test("agent exits: take-profit +15%, stop-loss -10%, max hold 30 min", async () => {
  const a = mk();
  for (const m of ["tp", "sl", "old"]) await a.consider({ mint: m, source: "new", ts: T });
  await a.onPrice("tp", 1.1, T + 1); assert.equal(a.openPositions.length, 3);
  await a.onPrice("tp", 1.16, T + 2);
  await a.onPrice("sl", 0.89, T + 3);
  await a.checkTimeouts(T + 31 * 60_000, { old: 1.02 });
  assert.deepEqual(a.history.map((h) => [h.mint, h.reason]), [["tp", "take_profit"], ["sl", "stop_loss"], ["old", "max_hold"]]);
  assert.ok(a.history[0].pnlEur > 0 && a.history[1].pnlEur < 0);
});

test("agent respects max open, trial limit, cooldown and checks-per-minute", async () => {
  const a = mk({ maxOpenPositions: 2 });
  await a.consider({ mint: "a", source: "new", ts: T }); await a.consider({ mint: "b", source: "new", ts: T });
  assert.equal(await a.consider({ mint: "c", source: "new", ts: T }), false);
  const b = mk({ tradeLimit: 1 });
  await b.consider({ mint: "a", source: "new", ts: T });
  assert.equal(b.blocked(), "انتهت التجربة");
  const c = mk({ agentScreensPerMin: 2 }, 1, "skip");
  await c.consider({ mint: "a", source: "new", ts: T }); await c.consider({ mint: "b", source: "new", ts: T });
  await c.consider({ mint: "c", source: "new", ts: T });
  assert.equal(c.checks.length, 2); // third dropped by the rate limit
  await c.consider({ mint: "a", source: "new", ts: T + 61_000 });
  assert.equal(c.checks.length, 2); // a: looked at recently (cooldown)
});

test("new-token scanner: only tokens with momentum after 2 minutes become ideas", () => {
  const s = new NewTokenScanner();
  s.feed({ txType: "create", mint: "up", vSolInBondingCurve: 30, vTokensInBondingCurve: 1e9, symbol: "UP" }, T);
  s.feed({ txType: "create", mint: "flat", vSolInBondingCurve: 30, vTokensInBondingCurve: 1e9 }, T);
  assert.deepEqual(s.due(T + 60_000), []);
  assert.deepEqual(s.due(T + 3 * 60_000).sort(), ["flat", "up"]);
  const c = s.evaluate({ up: 3e-8 * 1.8, flat: 3e-8 * 1.1 }, 50, T + 3 * 60_000);
  assert.deepEqual(c.map((x) => x.mint), ["up"]);
  assert.deepEqual(s.due(T + 4 * 60_000), ["flat"]);
  assert.deepEqual(s.due(T + 20 * 60_000), []); // too old
});

test("trending: only Solana pump.fun tokens from DexScreener boosts", async () => {
  const fake = (async () => ({ ok: true, json: async () => [{ chainId: "solana", tokenAddress: "Abcpump" }, { chainId: "base", tokenAddress: "0xpump" }, { chainId: "solana", tokenAddress: "So1111" }] })) as any;
  assert.deepEqual(await trendingTokens(fake), ["Abcpump"]);
});

test("agent state survives a restart", async () => {
  const a = mk();
  await a.consider({ mint: "m1", source: "smart", wallet: "W", ts: T });
  const b = mk(); b.restore(JSON.parse(JSON.stringify(a.toJSON())));
  assert.equal(b.openPositions[0].trader, "W"); assert.equal(b.tradesTaken, 1);
});

import { CopyEngine } from "../src/engine.ts";

test("copy-all: every listed trader is copied, up to 10, exits only with the trader", async () => {
  const c = { ...defaultConfig, slippagePct: 0, feePct: 0, entryEur: 10, stopLossPct: 0.3, takeProfitPct: 0.1, maxHoldMinutes: 5 };
  const e = new CopyEngine(c, new SimExecutor(c), new FixedPrice(100));
  e.copyAll = true;
  const ws = Array.from({ length: 12 }, (_, i) => "W" + i);
  e.setRanking(ws.slice(0, 10));
  for (const w of ws) await e.onTraderTrade({ wallet: w, mint: "m" + w, side: "buy", priceSol: 1, ts: T });
  assert.equal(e.openPositions.length, 10); // W10, W11 not listed
  assert.equal(e.openPositions[0].costSol, 0.1); // 10 EUR
  await e.onPrice("mW0", 0.2, T + 1); await e.onPrice("mW1", 5, T + 1); // no stop-loss / take-profit
  await e.checkTimeouts(T + 3600_000, {});                                // no time limit
  assert.equal(e.openPositions.length, 10);
  await e.onTraderTrade({ wallet: "W0", mint: "mW0", side: "sell", priceSol: 0.5, ts: T + 2 });
  await e.onTraderTrade({ wallet: "W1", mint: "mW0", side: "sell", priceSol: 0.5, ts: T + 2 }); // someone else's sell: ignored
  assert.equal(e.openPositions.length, 9);
  for (let i = 0; i < 2; i++) { await e.onTraderTrade({ wallet: "W0", mint: "x" + i, side: "buy", priceSol: 1, ts: T + 3 }); await e.onTraderTrade({ wallet: "W0", mint: "x" + i, side: "sell", priceSol: 0.5, ts: T + 4 }); }
  assert.equal(e.events.filter((x) => x.type === "switched_trader").length, 0); // no trader switching
});

test("the two engines never hold the same token; failed sells are retried", async () => {
  const c = { ...defaultConfig, slippagePct: 0, feePct: 0, tradeLimit: 0 };
  const a = mk();
  const e = new CopyEngine(c, new SimExecutor(c), new FixedPrice(100));
  e.copyAll = true; e.setRanking(["W"]);
  e.isTaken = (m) => a.openPositions.some((p) => p.mint === m);
  a.isTaken = (m) => e.openPositions.some((p) => p.mint === m);
  await a.consider({ mint: "x", source: "new", ts: T });
  await e.onTraderTrade({ wallet: "W", mint: "x", side: "buy", priceSol: 1, ts: T });
  assert.equal(e.openPositions.length, 0);
  await e.onTraderTrade({ wallet: "W", mint: "y", side: "buy", priceSol: 1, ts: T });
  assert.equal(await a.consider({ mint: "y", source: "smart", ts: T }), false);
  // a sell that fails once is retried
  const ex = new SimExecutor(c); let fail = true;
  const orig = ex.sell.bind(ex); ex.sell = async (...args: Parameters<typeof orig>) => { if (fail) { fail = false; throw new Error("rpc down"); } return orig(...args); };
  const e2 = new CopyEngine(c, ex, new FixedPrice(100)); e2.copyAll = true; e2.setRanking(["W"]);
  await e2.onTraderTrade({ wallet: "W", mint: "z", side: "buy", priceSol: 1, ts: T });
  await e2.onTraderTrade({ wallet: "W", mint: "z", side: "sell", priceSol: 1.2, ts: T + 1 });
  assert.equal(e2.openPositions.length, 1); assert.equal(e2.openPositions[0].exitPending, "trader_sold");
  await e2.retryExits(T + 30_000, { z: 1.2 });
  assert.equal(e2.openPositions.length, 0); assert.equal(e2.history[0].reason, "trader_sold");
});

import { StatsTracker } from "../src/stats.ts";

test("7-day per trader: won, lost; a switched-off trader is not copied", async () => {
  const s = new StatsTracker(), now = Date.now();
  s.record({ wallet: "A", mint: "a", side: "buy", priceSol: 1, ts: now - 1000 }); s.record({ wallet: "A", mint: "a", side: "sell", priceSol: 1.5, ts: now - 900 });
  s.record({ wallet: "A", mint: "b", side: "buy", priceSol: 1, ts: now - 800 }); s.record({ wallet: "A", mint: "b", side: "sell", priceSol: 0.8, ts: now - 700 });
  s.record({ wallet: "A", mint: "c", side: "buy", priceSol: 1, ts: now - 9 * 86400_000 }); s.record({ wallet: "A", mint: "c", side: "sell", priceSol: 3, ts: now - 8 * 86400_000 });
  const w = s.week(now).A;
  assert.equal(w.trades, 2); assert.equal(w.wins, 1); assert.equal(w.losses, 1);
  assert.ok(Math.abs(w.won - 0.5) < 1e-9 && Math.abs(w.lost + 0.2) < 1e-9);

  const c = { ...defaultConfig, slippagePct: 0, feePct: 0 };
  const e = new CopyEngine(c, new SimExecutor(c), new FixedPrice(100));
  e.copyAll = true; e.setRanking(["A", "B"]);
  await e.onTraderTrade({ wallet: "A", mint: "x", side: "buy", priceSol: 1, ts: T });
  e.muted.add("A");
  await e.onTraderTrade({ wallet: "A", mint: "y", side: "buy", priceSol: 1, ts: T });
  await e.onTraderTrade({ wallet: "B", mint: "z", side: "buy", priceSol: 1, ts: T });
  assert.deepEqual(e.openPositions.map((p) => p.mint).sort(), ["x", "z"]);
  await e.onTraderTrade({ wallet: "A", mint: "x", side: "sell", priceSol: 1.1, ts: T + 1 }); // still follows A out
  assert.deepEqual(e.openPositions.map((p) => p.mint), ["z"]);
  const r = new CopyEngine(c, new SimExecutor(c), new FixedPrice(100)); r.restore(JSON.parse(JSON.stringify(e.toJSON())));
  assert.ok(r.muted.has("A"));
});

import { accountTrade, PumpPortalStream } from "../src/scanners.ts";

test("PumpPortal stream: traders' buys/sells and new tokens from one connection", () => {
  const ws = new Set(["W"]);
  assert.equal(accountTrade({ traderPublicKey: "X", txType: "buy", mint: "m", tokenAmount: 1, solAmount: 1 }, ws), null);
  const b = accountTrade({ traderPublicKey: "W", txType: "buy", mint: "m", tokenAmount: 1_000_000, solAmount: 0.5 }, ws, T)!;
  assert.deepEqual(b, { wallet: "W", mint: "m", side: "buy", priceSol: 0.5 / 1_000_000, ts: T });
  const s = accountTrade({ traderPublicKey: "W", txType: "sell", mint: "m", tokenAmount: 250, solAmount: 1, newTokenBalance: 750 }, ws, T)!;
  assert.equal(s.fraction, 0.25);
  const sc = new NewTokenScanner(); const st = new PumpPortalStream(sc);
  const got: string[] = []; st.onTrade = (t, sig) => got.push(t.side + ":" + sig);
  st.setWallets(["W"]);
  st.handle({ txType: "create", mint: "new1", vSolInBondingCurve: 30, vTokensInBondingCurve: 1e9 });
  st.handle({ signature: "s1", traderPublicKey: "W", txType: "sell", mint: "m", tokenAmount: 5, solAmount: 1, newTokenBalance: 0 });
  assert.equal(sc.seenCount, 1); assert.deepEqual(got, ["sell:s1"]);
});
