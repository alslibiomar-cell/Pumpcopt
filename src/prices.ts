import { Connection, PublicKey } from "@solana/web3.js";
import { WSOL, PUMP_PROGRAM } from "./parse.ts";

const PUMP = new PublicKey(PUMP_PROGRAM);
const TOKEN_DECIMALS = 6; // all pump.fun tokens

export function bondingCurvePda(mint: string) {
  return PublicKey.findProgramAddressSync([Buffer.from("bonding-curve"), new PublicKey(mint).toBuffer()], PUMP)[0];
}

/** Decode a pump.fun bonding curve account: price in SOL per token, or null once it has graduated. */
export function decodeBondingCurve(data: Uint8Array): number | null {
  if (data.length < 49) return null;
  const v = new DataView(data.buffer, data.byteOffset, data.byteLength);
  const vTok = Number(v.getBigUint64(8, true)), vSol = Number(v.getBigUint64(16, true));
  const complete = data[48] === 1;
  if (complete || vTok <= 0) return null;
  return (vSol / 1e9) / (vTok / 10 ** TOKEN_DECIMALS);
}

/** 1st source: read the price straight from the pump.fun bonding curve on-chain (always available pre-graduation). */
export async function bondingCurvePrices(conn: Connection, mints: string[]) {
  const out: Record<string, number> = {};
  if (!mints.length) return out;
  const infos = await conn.getMultipleAccountsInfo(mints.map(bondingCurvePda));
  infos.forEach((acc, i) => { const p = acc && decodeBondingCurve(acc.data); if (p) out[mints[i]] = p; });
  return out;
}

/** 2nd source: Jupiter price API (graduated tokens). */
export async function jupiterPrices(mints: string[], base = "https://lite-api.jup.ag/price/v3") {
  const out: Record<string, number> = {};
  if (!mints.length) return out;
  const r = await fetch(`${base}?ids=${[...new Set([...mints, WSOL])].join(",")}`);
  if (!r.ok) throw new Error(`jupiter ${r.status}`);
  const j = (await r.json()) as Record<string, { usdPrice?: number } | null>;
  const sol = j[WSOL]?.usdPrice;
  if (sol) for (const m of mints) { const p = j[m]?.usdPrice; if (p) out[m] = p / sol; }
  return out;
}

/** 3rd source: DexScreener SOL pairs (priceNative = SOL per token). */
export async function dexPrices(mints: string[]) {
  const out: Record<string, number> = {};
  if (!mints.length) return out;
  const r = await fetch(`https://api.dexscreener.com/latest/dex/tokens/${mints.slice(0, 30).join(",")}`);
  if (!r.ok) throw new Error(`dexscreener ${r.status}`);
  const j: any = await r.json();
  const best: Record<string, number> = {};
  for (const p of j.pairs ?? []) {
    const m = p.baseToken?.address, liq = p.liquidity?.usd ?? 0;
    if (!mints.includes(m) || p.quoteToken?.address !== WSOL) continue;
    if (best[m] === undefined || liq > best[m]) { best[m] = liq; out[m] = Number(p.priceNative); }
  }
  return out;
}

/** Prices in SOL, trying each source in turn for the mints still missing. */
export async function tokenPricesSol(conn: Connection | null, mints: string[]): Promise<Record<string, number>> {
  const out: Record<string, number> = {};
  const sources: ((m: string[]) => Promise<Record<string, number>>)[] = [
    ...(conn ? [(m: string[]) => bondingCurvePrices(conn, m)] : []), jupiterPrices, dexPrices,
  ];
  for (const src of sources) {
    const missing = mints.filter((m) => !(out[m] > 0));
    if (!missing.length) break;
    try { Object.assign(out, await src(missing)); } catch (e) { console.error("[prices]", (e as Error).message); }
  }
  return out;
}
