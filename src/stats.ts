import type { TraderStats, TraderTrade } from "./types.ts";

const WEEK = 7 * 24 * 3600 * 1000;

interface Lot { tokens: number; costSol: number; openedAt: number; lastTs: number; buys: number }
interface Closed { pnlSol: number; ts: number }

/** Builds 7-day realized PnL / win rate per wallet from observed trades (average-cost basis). */
export class StatsTracker {
  private lots = new Map<string, Lot>(); // wallet|mint
  private closed = new Map<string, Closed[]>();
  private seen = new Set<string>();

  record(t: TraderTrade, sig?: string) {
    if (sig) { if (this.seen.has(sig)) return; this.seen.add(sig); }
    const k = t.wallet + "|" + t.mint;
    const lot = this.lots.get(k) ?? { tokens: 0, costSol: 0, openedAt: t.ts, lastTs: t.ts, buys: 0 };
    lot.lastTs = Math.max(lot.lastTs ?? 0, t.ts);
    if (t.side === "buy") {
      // a buy event only carries price; store unit cost via 1 "unit" scaled by price
      const tokens = 1 / t.priceSol; // normalized: 1 SOL per buy
      lot.tokens += tokens; lot.costSol += 1; lot.buys = (lot.buys ?? 0) + 1;
      this.lots.set(k, lot);
      return;
    }
    if (lot.tokens <= 0) return; // sold something bought before we started watching
    const frac = t.fraction ?? 1;
    const sold = lot.tokens * frac;
    const cost = lot.costSol * frac;
    const proceeds = sold * t.priceSol;
    lot.tokens -= sold; lot.costSol -= cost;
    if (lot.tokens <= 1e-12) this.lots.delete(k); else this.lots.set(k, lot);
    const arr = this.closed.get(t.wallet) ?? [];
    arr.push({ pnlSol: proceeds - cost, ts: t.ts });
    this.closed.set(t.wallet, arr);
  }

  /** Positions the traders still hold (bought, not fully sold), active within maxAgeMs. Units: per 1 SOL per buy. */
  openLots(now = Date.now(), maxAgeMs = 6 * 3600_000) {
    const out: { wallet: string; mint: string; tokens: number; costSol: number; openedAt: number; lastTs: number; buys: number }[] = [];
    for (const [k, l] of this.lots) {
      if (now - l.lastTs > maxAgeMs) continue;
      const [wallet, mint] = k.split("|");
      out.push({ wallet, mint, ...l });
    }
    return out.sort((a, b) => b.lastTs - a.lastTs);
  }

  /** Last 7 days per wallet: what they won and lost (per 1 SOL entry, i.e. return fractions). */
  week(now = Date.now()) {
    const out: Record<string, { trades: number; wins: number; losses: number; won: number; lost: number }> = {};
    for (const [wallet, arr] of this.closed) {
      const r = arr.filter((c) => now - c.ts <= WEEK);
      const won = r.filter((c) => c.pnlSol > 0), lost = r.filter((c) => c.pnlSol <= 0);
      out[wallet] = { trades: r.length, wins: won.length, losses: lost.length,
        won: won.reduce((s, c) => s + c.pnlSol, 0), lost: lost.reduce((s, c) => s + c.pnlSol, 0) };
    }
    return out;
  }

  toJSON() { return { lots: [...this.lots], closed: [...this.closed], seen: [...this.seen].slice(-20_000) }; }
  restore(j: ReturnType<StatsTracker["toJSON"]>) {
    this.lots = new Map(j.lots); this.closed = new Map(j.closed); this.seen = new Set(j.seen);
  }

  /** Closed round trips per wallet (pnlSol per 1 SOL entry), for the compare page. */
  get closedTrades(): ReadonlyMap<string, Closed[]> { return this.closed; }

  /** Stats are in "per 1 SOL entry" units, which is what matters for a fixed-size copier. */
  stats(now = Date.now()): TraderStats[] {
    const out: TraderStats[] = [];
    for (const [wallet, arr] of this.closed) {
      const recent = arr.filter((c) => now - c.ts <= WEEK);
      this.closed.set(wallet, recent);
      if (!recent.length) continue;
      out.push({
        wallet,
        realizedPnlSol7d: recent.reduce((s, c) => s + c.pnlSol, 0),
        trades7d: recent.length,
        winRate7d: recent.filter((c) => c.pnlSol > 0).length / recent.length,
      });
    }
    return out;
  }
}
