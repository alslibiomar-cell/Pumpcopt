import { test } from "node:test";
import assert from "node:assert/strict";
import { parsePumpTrade, PUMP_PROGRAM } from "../src/parse.ts";
import { StatsTracker } from "../src/stats.ts";
import { encryptSecret, decryptSecret } from "../src/wallet.ts";

const W = "Wallet111", M = "Mint111";
const tx = (solPre: number, solPost: number, tokPre: number | null, tokPost: number) => ({
  blockTime: 1_800_000_000,
  meta: {
    err: null, preBalances: [solPre * 1e9, 0], postBalances: [solPost * 1e9, 0],
    preTokenBalances: tokPre === null ? [] : [{ mint: M, owner: W, uiTokenAmount: { uiAmount: tokPre } }],
    postTokenBalances: [{ mint: M, owner: W, uiTokenAmount: { uiAmount: tokPost } }],
  },
  transaction: { message: { accountKeys: [{ pubkey: W }, { pubkey: PUMP_PROGRAM }] } },
});

test("parses a buy", () => {
  const t = parsePumpTrade(tx(10, 9, null, 1_000_000), W)!;
  assert.equal(t.side, "buy"); assert.equal(t.mint, M); assert.ok(Math.abs(t.priceSol - 1e-6) < 1e-12);
});

test("parses a partial sell", () => {
  const t = parsePumpTrade(tx(9, 9.6, 1_000_000, 500_000), W)!;
  assert.equal(t.side, "sell"); assert.equal(t.fraction, 0.5); assert.ok(Math.abs(t.priceSol - 1.2e-6) < 1e-12);
});

test("ignores non-pump transactions", () => {
  const x = tx(10, 9, null, 100); x.transaction.message.accountKeys[1] = { pubkey: "Other" };
  assert.equal(parsePumpTrade(x, W), null);
});

test("stats: per-entry PnL and win rate over 7 days", () => {
  const s = new StatsTracker(); const now = Date.now();
  s.record({ wallet: W, mint: "a", side: "buy", priceSol: 1, ts: now });
  s.record({ wallet: W, mint: "a", side: "sell", priceSol: 2, ts: now });   // +1
  s.record({ wallet: W, mint: "b", side: "buy", priceSol: 1, ts: now });
  s.record({ wallet: W, mint: "b", side: "sell", priceSol: 0.5, ts: now }); // -0.5
  s.record({ wallet: W, mint: "c", side: "sell", priceSol: 9, ts: now });   // unknown entry: ignored
  const [st] = s.stats(now);
  assert.equal(st.trades7d, 2); assert.equal(st.winRate7d, 0.5); assert.ok(Math.abs(st.realizedPnlSol7d - 0.5) < 1e-9);
});

test("bot wallet encryption round-trips and rejects a wrong passphrase", () => {
  const secret = new Uint8Array(64).map((_, i) => i);
  const enc = encryptSecret(secret, "correct horse battery", "pk");
  assert.deepEqual(decryptSecret(enc, "correct horse battery"), secret);
  assert.throws(() => decryptSecret(enc, "wrong passphrase!!"));
});
