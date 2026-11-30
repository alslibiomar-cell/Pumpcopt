import type { TraderStats } from "./types.ts";

export interface RankingRules {
  minTrades: number;   // ignore wallets with too few trades (luck)
  maxTrades: number;   // ignore likely bots / snipers spamming trades
  minWinRate: number;
}

export const defaultRankingRules: RankingRules = { minTrades: 10, maxTrades: 500, minWinRate: 0.4 };

/** Top N wallets by 7-day realized PnL, after filtering out noise and bots. */
export function rankTraders(stats: TraderStats[], n: number, rules = defaultRankingRules): string[] {
  return stats
    .filter((s) => s.trades7d >= rules.minTrades && s.trades7d <= rules.maxTrades && s.winRate7d >= rules.minWinRate)
    .filter((s) => s.realizedPnlSol7d > 0)
    .sort((a, b) => b.realizedPnlSol7d - a.realizedPnlSol7d)
    .slice(0, n)
    .map((s) => s.wallet);
}
