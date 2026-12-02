import { test } from "node:test";
import assert from "node:assert/strict";
import { AgentEngine } from "../src/agent.ts";
import { NewTokenScanner, trendingTokens } from "../src/scanners.ts";
import { SimExecutor, FixedPrice } from "../src/sim.ts";
import { defaultConfig } from "../src/config.ts";

const T = Date.parse("2026-12-02T12:00:00Z");
const mk = (over = {}, price = 1, decision: "copy" | "skip" = "copy") => {
  const c = { ...defaultConfig, slippagePct: 0, feePct: 0, tradeLimit: 0, ...over };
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
