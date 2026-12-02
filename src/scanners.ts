// Where the independent agent gets token ideas from.
import type { Candidate } from "./agent.ts";

const LAUNCH_PRICE = 30 / 1_073_000_000; // SOL per token on a fresh pump.fun curve (30 SOL / 1.073B tokens virtual)

/**
 * New pump.fun tokens (PumpPortal's free live stream). A token is only an idea once it has proven
 * some demand: between minAge and maxAge after launch, its price must be up agentMinMomentumPct.
 */
export class NewTokenScanner {
  private tokens = new Map<string, { ts: number; launch: number; symbol?: string; done: boolean }>();
  minAgeMs = 2 * 60_000;
  maxAgeMs = 15 * 60_000;
  private ws?: WebSocket;
  onCandidate?: (c: Candidate) => void;
  connected = false;
  seenCount = 0;

  /** One message from the stream (a "create" event). */
  feed(msg: any, now = Date.now()) {
    if (!msg?.mint || (msg.txType && msg.txType !== "create")) return;
    const vSol = Number(msg.vSolInBondingCurve), vTok = Number(msg.vTokensInBondingCurve);
    const launch = vSol > 0 && vTok > 0 ? vSol / vTok : LAUNCH_PRICE;
    this.tokens.set(msg.mint, { ts: now, launch, symbol: msg.symbol, done: false });
    this.seenCount++;
    if (this.tokens.size > 3000) this.tokens.delete(this.tokens.keys().next().value!);
  }

  /** Tokens old enough to judge and not too old: these need a price. */
  due(now = Date.now()) {
    const out: string[] = [];
    for (const [m, t] of this.tokens) {
      if (t.done) continue;
      const age = now - t.ts;
      if (age > this.maxAgeMs) { t.done = true; continue; }
      if (age >= this.minAgeMs) out.push(m);
    }
    return out;
  }

  /** Prices (SOL) of due tokens -> ideas for the agent, best momentum first. */
  evaluate(prices: Record<string, number>, minMomentumPct: number, now = Date.now()): Candidate[] {
    const hits: { c: Candidate; up: number }[] = [];
    for (const [m, p] of Object.entries(prices)) {
      const t = this.tokens.get(m);
      if (!t || t.done || !(p > 0)) continue;
      const up = (p / t.launch - 1) * 100;
      if (up >= minMomentumPct) {
        t.done = true;
        hits.push({ up, c: { mint: m, source: "new", ts: now, note: `+${Math.round(up)}% منذ الإطلاق${t.symbol ? " · $" + t.symbol : ""}` } });
      }
    }
    return hits.sort((a, b) => b.up - a.up).map((h) => h.c);
  }

  start(url = "wss://pumpportal.fun/api/data") {
    if (typeof WebSocket === "undefined") { console.error("[scan] no WebSocket in this Node version"); return; }
    const ws = new WebSocket(url);
    this.ws = ws;
    ws.onopen = () => { this.connected = true; ws.send(JSON.stringify({ method: "subscribeNewToken" })); console.log("[scan] new-token stream connected"); };
    ws.onmessage = (ev) => { try { this.feed(JSON.parse(String(ev.data))); } catch { /* ignore */ } };
    ws.onclose = () => { this.connected = false; setTimeout(() => this.start(url), 5000); };
    ws.onerror = () => { try { ws.close(); } catch { /* ignore */ } };
  }
}

/** Trending pump.fun tokens people are paying to promote on DexScreener (boosts). */
export async function trendingTokens(fetchFn: typeof fetch = fetch): Promise<string[]> {
  const urls = ["https://api.dexscreener.com/token-boosts/latest/v1", "https://api.dexscreener.com/token-boosts/top/v1"];
  const out: string[] = [];
  for (const u of urls) {
    try {
      const r = await fetchFn(u);
      if (!r.ok) continue;
      const j: any = await r.json();
      for (const t of Array.isArray(j) ? j : []) {
        const a = t?.tokenAddress;
        if (t?.chainId === "solana" && typeof a === "string" && a.endsWith("pump") && !out.includes(a)) out.push(a);
      }
    } catch (e) { console.error("[trending]", (e as Error).message); }
  }
  return out;
}
