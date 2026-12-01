import { test } from "node:test";
import assert from "node:assert/strict";
import { Keypair, PublicKey } from "@solana/web3.js";
import { screenToken, safetyCheck, AiReviewer } from "../src/checks.ts";

const wallet = () => Keypair.generate().publicKey.toBase58(); // on-curve = a real wallet
const pda = PublicKey.findProgramAddressSync([Buffer.from("bonding-curve")], new PublicKey("6EF8rrecthR5Dkzon8Nwu78hRvfCKubJ14M5uBEwF6P"))[0].toBase58();
const MINT = Keypair.generate().publicKey.toBase58();

function fakeConn(o: { mintAuth?: string | null; holders: [string, number][] }) {
  return {
    getParsedAccountInfo: async () => ({ value: { data: { parsed: { info: { mintAuthority: o.mintAuth ?? null, freezeAuthority: null, supply: "1000000000000000", decimals: 6 } } } } }),
    getTokenLargestAccounts: async () => ({ value: o.holders.map(([, amt]) => ({ address: Keypair.generate().publicKey, uiAmount: amt })) }),
    getMultipleParsedAccounts: async () => ({ value: o.holders.map(([owner]) => ({ data: { parsed: { info: { owner } } } })) }),
  } as any;
}

const realFetch = globalThis.fetch;
function fakeFetch(pump: object | null, dex: object | null) {
  globalThis.fetch = (async (url: string) => {
    const body = String(url).includes("pump.fun") ? pump : dex;
    return { ok: !!body, status: body ? 200 : 503, json: async () => body } as any;
  }) as any;
}
const gates = { minSafetyScore: 60, minBuzzScore: 25, aiReview: 0 };
const noAi = new AiReviewer("");

test("safety: ignores the bonding curve, flags a whale wallet", async () => {
  const r = await safetyCheck(fakeConn({ holders: [[pda, 800_000_000], [wallet(), 150_000_000], [wallet(), 10_000_000]] }), MINT);
  assert.equal(r.info.topHolderPct, 15);
  assert.equal(r.score, 80);
});

test("screen: copies a safe, promoted token", async () => {
  fakeFetch({ twitter: "x", telegram: "t", reply_count: 40 }, { pairs: [{ boosts: { active: 2 }, txns: { m5: { buys: 30, sells: 10 } } }] });
  const r = await screenToken(fakeConn({ holders: [[pda, 800_000_000], [wallet(), 20_000_000]] }), noAi, MINT, "T", gates);
  globalThis.fetch = realFetch;
  assert.equal(r.decision, "copy");
  assert.equal(r.buzz, 25 + 15 + 10 + 20 + 10);
});

test("screen: skips when mint authority is still active", async () => {
  fakeFetch({ twitter: "x" }, null);
  const r = await screenToken(fakeConn({ mintAuth: wallet(), holders: [[wallet(), 10_000_000]] }), noAi, MINT, "T", gates);
  globalThis.fetch = realFetch;
  assert.equal(r.decision, "skip");
  assert.equal(r.safety, 50);
});

test("screen: skips a token nobody is promoting", async () => {
  fakeFetch({ reply_count: 1 }, { pairs: [] });
  const r = await screenToken(fakeConn({ holders: [[wallet(), 10_000_000]] }), noAi, MINT, "T", gates);
  globalThis.fetch = realFetch;
  assert.equal(r.decision, "skip");
  assert.match(r.why, /الانتشار 0/);
});

test("screen: buzz sources down does not block on its own", async () => {
  fakeFetch(null, null);
  const r = await screenToken(fakeConn({ holders: [[wallet(), 10_000_000]] }), noAi, MINT, "T", gates);
  globalThis.fetch = realFetch;
  assert.equal(r.buzz, null);
  assert.equal(r.decision, "copy");
});
