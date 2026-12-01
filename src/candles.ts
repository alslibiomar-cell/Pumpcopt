/** Candles for a token, for the trade chart. Prices are in USD. */
export interface Candle { t: number; o: number; h: number; l: number; c: number }

/** Our own price observations (trader fills + 5s polling), used when no public chart data exists. */
export class LocalSamples {
  private m = new Map<string, { t: number; p: number }[]>(); // mint -> samples, price in SOL
  add(mint: string, t: number, priceSol: number) {
    if (!(priceSol > 0)) return;
    const a = this.m.get(mint) ?? [];
    a.push({ t, p: priceSol });
    if (a.length > 5000) a.splice(0, a.length - 5000);
    this.m.set(mint, a);
    if (this.m.size > 500) this.m.delete(this.m.keys().next().value!);
  }
  candles(mint: string, from: number, to: number, solUsd: number, stepMs = 60_000): Candle[] {
    const out = new Map<number, Candle>();
    for (const { t, p } of (this.m.get(mint) ?? []).filter((s) => s.t >= from && s.t <= to).sort((a, b) => a.t - b.t)) {
      const k = Math.floor(t / stepMs) * stepMs, v = p * solUsd;
      const c = out.get(k);
      if (!c) out.set(k, { t: k, o: v, h: v, l: v, c: v });
      else { c.h = Math.max(c.h, v); c.l = Math.min(c.l, v); c.c = v; }
    }
    return [...out.values()];
  }
  toJSON() { return Object.fromEntries(this.m); }
  restore(j: Record<string, { t: number; p: number }[]>) { for (const [k, v] of Object.entries(j ?? {})) this.m.set(k, v); }
}

const GT = "https://api.geckoterminal.com/api/v2/networks/solana";
const poolCache = new Map<string, string | null>();
const candleCache = new Map<string, { at: number; v: Candle[] }>();

/** 1-minute candles from GeckoTerminal's public API (covers pump.fun and PumpSwap pools). */
export async function geckoCandles(mint: string, from: number, to: number): Promise<Candle[]> {
  const key = `${mint}|${Math.floor(from / 60_000)}|${Math.floor(to / 60_000)}`;
  const hit = candleCache.get(key);
  if (hit && Date.now() - hit.at < 30_000) return hit.v;
  let pool = poolCache.get(mint);
  if (pool === undefined) {
    const r = await fetch(`${GT}/tokens/${mint}/pools?page=1`, { headers: { Accept: "application/json" } });
    if (!r.ok) throw new Error(`geckoterminal pools ${r.status}`);
    const j: any = await r.json();
    pool = j?.data?.[0]?.attributes?.address ?? null; // most liquid pool first
    poolCache.set(mint, pool);
  }
  if (!pool) return [];
  const minutes = Math.min(1000, Math.max(30, Math.ceil((to - from) / 60_000) + 1));
  const url = `${GT}/pools/${pool}/ohlcv/minute?aggregate=1&limit=${minutes}&before_timestamp=${Math.ceil(to / 1000)}&currency=usd&token=${mint}`;
  const r = await fetch(url, { headers: { Accept: "application/json" } });
  if (!r.ok) throw new Error(`geckoterminal ohlcv ${r.status}`);
  const j: any = await r.json();
  const list: number[][] = j?.data?.attributes?.ohlcv_list ?? [];
  const v = list
    .map(([t, o, h, l, c]) => ({ t: t * 1000, o, h, l, c }))
    .filter((c) => c.t >= from - 60_000 && c.t <= to)
    .sort((a, b) => a.t - b.t);
  candleCache.set(key, { at: Date.now(), v });
  if (candleCache.size > 300) candleCache.delete(candleCache.keys().next().value!);
  return v;
}
