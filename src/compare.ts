// Side-by-side scoreboard: the real traders vs plain copying (every buy) vs our AI agent (filtered copy).
import type { ClosedTrade } from "./types.ts";

export interface Summary {
  closed: number; wins: number; winRate: number | null;
  pnlEur: number; avgEur: number | null; bestEur: number | null; worstEur: number | null;
  open: number; openPnlEur: number;
}

export function summarize(history: ClosedTrade[], open: { pnlEurNow?: number | null }[], since: number): Summary {
  const h = history.filter((t) => t.closedAt >= since);
  const pnl = h.map((t) => t.pnlEur);
  const sum = pnl.reduce((s, v) => s + v, 0);
  const wins = pnl.filter((v) => v > 0).length;
  return {
    closed: h.length, wins, winRate: h.length ? wins / h.length : null,
    pnlEur: sum, avgEur: h.length ? sum / h.length : null,
    bestEur: h.length ? Math.max(...pnl) : null, worstEur: h.length ? Math.min(...pnl) : null,
    open: open.length, openPnlEur: open.reduce((s, p) => s + (p.pnlEurNow ?? 0), 0),
  };
}

/** Trades plain copying took that the AI agent did not: what the filter saved (positive) or missed (negative). */
export function filterEffect(ai: ClosedTrade[], aiOpenMints: string[], plain: ClosedTrade[], since: number) {
  const aiMints = new Set([...ai.map((t) => t.mint), ...aiOpenMints]);
  const skipped = plain.filter((t) => t.closedAt >= since && !aiMints.has(t.mint));
  const pnl = skipped.reduce((s, t) => s + t.pnlEur, 0);
  return {
    skippedTrades: skipped.length,
    skippedLosers: skipped.filter((t) => t.pnlEur <= 0).length,
    skippedWinners: skipped.filter((t) => t.pnlEur > 0).length,
    savedEur: -pnl, // skipping a -10 € trade saved 10 €; skipping a +10 € trade missed 10 €
  };
}

/** Real traders' own results, scaled to our entry size (their prices, no fees for us). */
export function traderSummary(closed: ReadonlyMap<string, { pnlSol: number; ts: number }[]>, since: number, entryEur: number) {
  const perWallet: Record<string, { closed: number; wins: number; winRate: number | null; pnlEur: number }> = {};
  let n = 0, w = 0, pnl = 0;
  for (const [wallet, arr] of closed) {
    const r = arr.filter((c) => c.ts >= since);
    if (!r.length) continue;
    const wins = r.filter((c) => c.pnlSol > 0).length;
    const p = r.reduce((s, c) => s + c.pnlSol, 0) * entryEur; // pnlSol is per 1 SOL entry = return fraction
    perWallet[wallet] = { closed: r.length, wins, winRate: wins / r.length, pnlEur: p };
    n += r.length; w += wins; pnl += p;
  }
  return { closed: n, wins: w, winRate: n ? w / n : null, pnlEur: pnl, avgEur: n ? pnl / n : null, perWallet };
}
