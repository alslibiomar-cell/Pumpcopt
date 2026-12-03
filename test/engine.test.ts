import { test } from "node:test";
import assert from "node:assert/strict";
import { CopyEngine } from "../src/engine.ts";
import { SimExecutor, FixedPrice } from "../src/sim.ts";
import { defaultConfig, assertSafeMode } from "../src/config.ts";
import { rankTraders } from "../src/ranking.ts";

const cfg = { ...defaultConfig, entryEur: 50, slippagePct: 0, feePct: 0, idleSwitchSeconds: 0, tradeLimit: 0 };
const mk = (over = {}) => {
  const c = { ...cfg, ...over };
  const e = new CopyEngine(c, new SimExecutor(cfg), new FixedPrice(125));
  e.setRanking(["A", "B", "C", "D", "E"]);
  return e;
};
let ts = Date.now();
const buy = (wallet: string, mint: string, priceSol: number) => ({ wallet, mint, side: "buy" as const, priceSol, ts: ts++ });
const sell = (wallet: string, mint: string, priceSol: number) => ({ wallet, mint, side: "sell" as const, priceSol, ts: ts++ });

test("each entry is 50 EUR worth of SOL", async () => {
  const e = mk();
  await e.onTraderTrade(buy("A", "m1", 0.001));
  assert.equal(e.openPositions[0].costSol, 50 / 125);
});

test("only the active trader is copied", async () => {
  const e = mk();
  await e.onTraderTrade(buy("B", "m1", 0.001));
  assert.equal(e.openPositions.length, 0);
});

test("two losses in a row switch to the next trader", async () => {
  const e = mk();
  await e.onTraderTrade(buy("A", "m1", 1)); await e.onTraderTrade(sell("A", "m1", 0.9));
  assert.equal(e.activeTrader, "A");
  await e.onTraderTrade(buy("A", "m2", 1)); await e.onTraderTrade(sell("A", "m2", 0.8));
  assert.equal(e.activeTrader, "B");
  assert.ok(e.events.some((x) => x.type === "switched_trader"));
});

test("a win resets the loss counter", async () => {
  const e = mk();
  await e.onTraderTrade(buy("A", "m1", 1)); await e.onTraderTrade(sell("A", "m1", 0.9));
  await e.onTraderTrade(buy("A", "m2", 1)); await e.onTraderTrade(sell("A", "m2", 1.5));
  await e.onTraderTrade(buy("A", "m3", 1)); await e.onTraderTrade(sell("A", "m3", 0.9));
  assert.equal(e.activeTrader, "A");
});

test("rotation wraps from the 5th trader back to the 1st", async () => {
  const e = mk({ dailyLossLimitEur: 1e9 });
  for (let i = 0; i < 10; i++) {
    const w = e.activeTrader!;
    await e.onTraderTrade(buy(w, "x" + i, 1)); await e.onTraderTrade(sell(w, "x" + i, 0.5));
  }
  assert.equal(e.activeTrader, "A");
});

test("stop loss closes at -30%", async () => {
  const e = mk();
  await e.onTraderTrade(buy("A", "m1", 1));
  await e.onPrice("m1", 0.75, ts++);
  assert.equal(e.openPositions.length, 1);
  await e.onPrice("m1", 0.69, ts++);
  assert.equal(e.history[0].reason, "stop_loss");
});

test("max open positions is respected", async () => {
  const e = mk();
  for (const m of ["a", "b", "c", "d"]) await e.onTraderTrade(buy("A", m, 1));
  assert.equal(e.openPositions.length, 3);
});

test("daily loss limit pauses new entries", async () => {
  const e = mk();
  // two -50% losses on trader A = -50 EUR, switch to B, two more on B = -100 EUR
  for (const w of ["A", "A", "B", "B"]) {
    const m = "z" + ts;
    await e.onTraderTrade(buy(w, m, 1)); await e.onTraderTrade(sell(w, m, 0.5));
  }
  assert.equal(e.paused, true);
  await e.onTraderTrade(buy("C", "new", 1));
  assert.equal(e.openPositions.length, 0);
});

test("mainnet is locked without explicit opt-in", () => {
  assert.throws(() => assertSafeMode({ ...cfg, mode: "mainnet" }, {}));
  assert.doesNotThrow(() => assertSafeMode({ ...cfg, mode: "mainnet" }, { I_ACCEPT_REAL_MONEY_RISK: "yes" }));
});

test("ranking filters bots and lucky wallets", () => {
  const r = rankTraders([
    { wallet: "lucky", realizedPnlSol7d: 900, trades7d: 2, winRate7d: 1 },
    { wallet: "bot", realizedPnlSol7d: 800, trades7d: 5000, winRate7d: 0.6 },
    { wallet: "good1", realizedPnlSol7d: 120, trades7d: 40, winRate7d: 0.55 },
    { wallet: "good2", realizedPnlSol7d: 300, trades7d: 60, winRate7d: 0.5 },
    { wallet: "loser", realizedPnlSol7d: -50, trades7d: 30, winRate7d: 0.45 },
  ], 5);
  assert.deepEqual(r, ["good2", "good1"]);
});

const SEC = 1000;
const T0 = Date.parse("2026-12-02T10:00:00Z");
const ev = (wallet: string, mint: string, side: "buy" | "sell", ts: number) => ({ wallet, mint, side, priceSol: 1, ts });

test("while hunting, the first listed trader to buy is followed and copied", async () => {
  const e = mk({ idleSwitchSeconds: 20 });
  await e.onTraderTrade(ev("C", "c1", "buy", T0));
  assert.equal(e.activeTrader, "C");
  assert.deepEqual(e.openPositions.map((p) => p.mint), ["c1"]);
});

test("locked on a trader while we hold their position", async () => {
  const e = mk({ idleSwitchSeconds: 20 });
  await e.onTraderTrade(ev("C", "c1", "buy", T0));
  await e.onTraderTrade(ev("D", "d1", "buy", T0 + 60 * SEC)); // C quiet 60s but we hold c1
  assert.equal(e.activeTrader, "C");
  e.checkIdle(T0 + 120 * SEC);
  assert.equal(e.activeTrader, "C");
  await e.onTraderTrade(ev("C", "c1", "sell", T0 + 130 * SEC)); // C exits, we exit
  await e.onTraderTrade(ev("D", "d2", "buy", T0 + 135 * SEC)); // C traded 5s ago: still locked
  assert.equal(e.activeTrader, "C");
  await e.onTraderTrade(ev("D", "d3", "buy", T0 + 160 * SEC)); // C quiet 30s: D wins
  assert.equal(e.activeTrader, "D");
  assert.ok(e.openPositions.some((p) => p.mint === "d3"));
});

test("no blind rotation: while nobody trades we keep watching everyone", () => {
  const e = mk({ idleSwitchSeconds: 20 });
  for (let i = 0; i <= 5; i++) e.checkIdle(T0 + i * 20 * SEC);
  assert.equal(e.activeTrader, "A");
  assert.equal(e.watchingAll(T0 + 100 * SEC), true);
});

test("a trader dropped for 2 losses is not picked up again as first buyer for an hour", async () => {
  const e = mk({ idleSwitchSeconds: 20 });
  await e.onTraderTrade({ ...ev("C", "c1", "buy", T0), priceSol: 1 }); await e.onTraderTrade({ ...ev("C", "c1", "sell", T0 + SEC), priceSol: 0.5 });
  await e.onTraderTrade({ ...ev("C", "c2", "buy", T0 + 2 * SEC), priceSol: 1 }); await e.onTraderTrade({ ...ev("C", "c2", "sell", T0 + 3 * SEC), priceSol: 0.5 });
  assert.equal(e.activeTrader, "D"); // switched after 2 losses
  await e.onTraderTrade(ev("C", "c3", "buy", T0 + 60 * SEC)); // C first again: ignored
  assert.notEqual(e.activeTrader, "C");
  await e.onTraderTrade(ev("B", "b1", "buy", T0 + 61 * SEC));
  assert.equal(e.activeTrader, "B");
});

test("hunting can be turned off with 0", async () => {
  const e = mk({ idleSwitchSeconds: 0 });
  await e.onTraderTrade(ev("B", "b1", "buy", T0));
  assert.equal(e.activeTrader, "A");
  assert.equal(e.openPositions.length, 0);
});

test("rules edited in the app survive a restart, mode does not change", () => {
  const e = mk(); e.updateConfig({ stopLossPct: 0.2, idleSwitchSeconds: 15 });
  const saved = JSON.parse(JSON.stringify(e.toJSON()));
  saved.config.mode = "mainnet";
  const e2 = mk(); e2.restore(saved);
  assert.equal(e2.state.config.stopLossPct, 0.2);
  assert.equal(e2.state.config.idleSwitchSeconds, 15);
  assert.equal(e2.state.config.mode, "simulation");
});
