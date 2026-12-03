import type { Config } from "./types.ts";

export const defaultConfig: Config = {
  mode: "simulation",
  entryEur: 10,
  maxConsecutiveLosses: 2,
  idleSwitchSeconds: 20,
  maxHoldMinutes: 0,
  tradeLimit: 0,
  minSafetyScore: 60,
  minBuzzScore: 15,
  aiReview: 1,
  stopLossPct: 0.3,
  takeProfitPct: null,
  maxOpenPositions: 3,
  dailyLossLimitEur: 100,
  slippagePct: 0.03,
  feePct: 0.01,
  topN: 10,
  agentTakeProfitPct: 0.1,
  agentStopLossPct: 0.5,
  agentMaxHoldMinutes: 30,
  agentMinMomentumPct: 50,
  agentScreensPerMin: 6,
  copyMaxOpenPositions: 10,
};

/** Refuse to run on mainnet unless the owner explicitly opts in. */
export function assertSafeMode(cfg: Config, env: Record<string, string | undefined> = process.env) {
  if (cfg.mode === "mainnet" && env.I_ACCEPT_REAL_MONEY_RISK !== "yes") {
    throw new Error("Mainnet is locked. Set I_ACCEPT_REAL_MONEY_RISK=yes after explicit owner approval.");
  }
}
