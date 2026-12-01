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
const noAi = new AiReviewer({});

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

test("AI provider: Gemini (free) when only its key is set, Claude wins when both are set", () => {
  assert.equal(new AiReviewer({ GEMINI_API_KEY: "g" }).provider, "gemini");
  assert.equal(new AiReviewer({ GEMINI_API_KEY: "g", ANTHROPIC_API_KEY: "a" }).provider, "claude");
  assert.equal(new AiReviewer({ GEMINI_API_KEY: "g", ANTHROPIC_API_KEY: "a", AI_PROVIDER: "gemini" }).provider, "gemini");
  assert.equal(new AiReviewer({}).enabled, false);
});

test("Gemini review: parses the JSON verdict and can veto a copy", async () => {
  let sent: any;
  globalThis.fetch = (async (url: string, init: any) => {
    if (String(url).includes("generativelanguage")) {
      sent = { url, headers: init.headers, body: JSON.parse(init.body) };
      return { ok: true, status: 200, json: async () => ({ candidates: [{ content: { parts: [{ text: '{"verdict":"skip","reason":"تركيز عالٍ"}' }] } }] }) } as any;
    }
    return { ok: true, status: 200, json: async () => (String(url).includes("pump.fun") ? { twitter: "x", telegram: "t", reply_count: 50 } : { pairs: [] }) } as any;
  }) as any;
  const ai = new AiReviewer({ GEMINI_API_KEY: "test-key" });
  const r = await screenToken(fakeConn({ holders: [[wallet(), 10_000_000]] }), ai, MINT, "T", { ...gates, aiReview: 1 });
  globalThis.fetch = realFetch;
  assert.equal(sent.headers["x-goog-api-key"], "test-key");
  assert.equal(sent.body.generationConfig.responseMimeType, "application/json");
  assert.equal(r.decision, "skip");
  assert.equal(r.why, "AI: تركيز عالٍ");
});

test("AI errors never block a copy on their own", async () => {
  globalThis.fetch = (async (url: string) => (String(url).includes("generativelanguage")
    ? { ok: false, status: 429, text: async () => "quota" } : { ok: true, status: 200, json: async () => ({ twitter: "x", telegram: "t" }) })) as any;
  const r = await screenToken(fakeConn({ holders: [[wallet(), 10_000_000]] }), new AiReviewer({ GEMINI_API_KEY: "k" }), MINT, "T", { ...gates, aiReview: 1 });
  globalThis.fetch = realFetch;
  assert.equal(r.decision, "copy");
  assert.equal(r.ai, null);
});
