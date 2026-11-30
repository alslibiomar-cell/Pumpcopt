import { WSOL } from "./parse.ts";

/** Token prices in SOL via Jupiter's public price API (covers pump.fun tokens). */
export async function tokenPricesSol(mints: string[], base = "https://lite-api.jup.ag/price/v3"): Promise<Record<string, number>> {
  if (!mints.length) return {};
  const ids = [...new Set([...mints, WSOL])].join(",");
  const r = await fetch(`${base}?ids=${ids}`);
  if (!r.ok) throw new Error(`price api ${r.status}`);
  const j = (await r.json()) as Record<string, { usdPrice?: number } | null>;
  const sol = j[WSOL]?.usdPrice;
  const out: Record<string, number> = {};
  if (!sol) return out;
  for (const m of mints) { const p = j[m]?.usdPrice; if (p) out[m] = p / sol; }
  return out;
}
