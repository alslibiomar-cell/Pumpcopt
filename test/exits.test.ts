import { test } from "node:test";
import assert from "node:assert/strict";
import { decodeBondingCurve } from "../src/prices.ts";
import { parsePumpTrade, PUMP_PROGRAM, WSOL } from "../src/parse.ts";
import { CopyEngine } from "../src/engine.ts";
import { SimExecutor, FixedPrice } from "../src/sim.ts";
import { defaultConfig } from "../src/config.ts";

const mk = (over = {}) => {
  const cfg = { ...defaultConfig, entryEur: 50, slippagePct: 0, feePct: 0, idleSwitchSeconds: 0, ...over };
  const e = new CopyEngine(cfg, new SimExecutor(cfg), new FixedPrice(100));
  e.setRanking(["A", "B"]);
  return e;
};
const MIN = 60_000;

test("bonding curve price: virtual SOL / virtual tokens", () => {
  const buf = new Uint8Array(81); const v = new DataView(buf.buffer);
  v.setBigUint64(8, 1_000_000_000_000_000n, true);  // 1e9 tokens (6 decimals)
  v.setBigUint64(16, 30_000_000_000n, true);        // 30 SOL
  assert.ok(Math.abs(decodeBondingCurve(buf)! - 3e-8) < 1e-15);
  buf[48] = 1; // graduated
  assert.equal(decodeBondingCurve(buf), null);
});

test("parser: a sell paid out in wrapped SOL still counts as a sell", () => {
  const W = "Trader1", M = "Mint1";
  const tx = {
    blockTime: 1_800_000_000,
    meta: {
      err: null, preBalances: [5e9, 0], postBalances: [4.99e9, 0], // only fees left native SOL
      preTokenBalances: [{ mint: M, owner: W, uiTokenAmount: { uiAmount: 1000 } }, { mint: WSOL, owner: W, uiTokenAmount: { uiAmount: 0 } }],
      postTokenBalances: [{ mint: M, owner: W, uiTokenAmount: { uiAmount: 0 } }, { mint: WSOL, owner: W, uiTokenAmount: { uiAmount: 2 } }],
    },
    transaction: { message: { accountKeys: [{ pubkey: W }, { pubkey: PUMP_PROGRAM }] } },
  };
  const t = parsePumpTrade(tx, W)!;
  assert.equal(t.side, "sell");
  assert.ok(Math.abs(t.priceSol - 1.99 / 1000) < 1e-12);
});

test("stop-loss fires on prices from other traders' fills, not only the price feed", async () => {
  const e = mk();
  await e.onTraderTrade({ wallet: "A", mint: "m", side: "buy", priceSol: 1, ts: Date.now() });
  await e.onTraderTrade({ wallet: "B", mint: "m", side: "sell", priceSol: 0.6, ts: Date.now() });
  assert.equal(e.openPositions.length, 0);
  assert.equal(e.history[0].reason, "stop_loss");
});

test("max hold time closes a position whose exit was missed", async () => {
  const e = mk({ maxHoldMinutes: 60 }); // off by default; on here
  const t0 = Date.now();
  await e.onTraderTrade({ wallet: "A", mint: "m", side: "buy", priceSol: 1, ts: t0 });
  await e.checkTimeouts(t0 + 59 * MIN, { m: 0.9 });
  assert.equal(e.openPositions.length, 1);
  await e.checkTimeouts(t0 + 61 * MIN, { m: 0.9 });
  assert.equal(e.history[0].reason, "max_hold");
});

test("trader exit detected from balance closes our copy", async () => {
  const e = mk();
  await e.onTraderTrade({ wallet: "A", mint: "m", side: "buy", priceSol: 1, ts: Date.now() });
  e.markTraderHolding("m");
  await e.traderExited("m", Date.now(), 1.1);
  assert.equal(e.history[0].reason, "trader_exited");
});

test("a price-feed outage while closing does not lose the trade", async () => {
  const cfg = { ...defaultConfig, entryEur: 50, slippagePct: 0, feePct: 0, idleSwitchSeconds: 0 };
  let fail = false;
  const feed = { solEur: async () => { if (fail) throw new Error("down"); return 100; }, solUsd: async () => { if (fail) throw new Error("down"); return 108; } };
  const e = new CopyEngine(cfg, new SimExecutor(cfg), feed);
  e.setRanking(["A", "B"]);
  await e.onTraderTrade({ wallet: "A", mint: "m", side: "buy", priceSol: 1, ts: Date.now() });
  fail = true;
  await e.onTraderTrade({ wallet: "A", mint: "m", side: "sell", priceSol: 1.5, ts: Date.now() });
  assert.equal(e.history.length, 1);
  assert.ok(Math.abs(e.history[0].pnlEur - 25) < 1e-9);
});
