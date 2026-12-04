// pump.fun has no devnet: "simulation" = live mainnet data + paper fills.
export type Mode = "simulation" | "mainnet";

export interface Config {
  mode: Mode;
  entryEur: number;            // size of each entry in EUR (paid in SOL)
  maxConsecutiveLosses: number; // switch trader after this many losses in a row
  minSafetyScore: number;       // AI trader: skip tokens below this safety score (0 = off)
  minBuzzScore: number;         // AI trader: skip tokens below this buzz score (0 = off)
  aiReview: number;             // 1 = ask Claude before copying (needs ANTHROPIC_API_KEY), 0 = off
  tradeLimit: number;           // trial: our agent opens this many trades per start, then stops new entries (0 = no limit)
  maxHoldMinutes: number;       // sell anyway after this long (0 = off), in case the trader's exit is missed
  idleSwitchSeconds: number;    // rotate while the followed trader is quiet; first buyer wins (0 = off)
  stopLossPct: number;          // e.g. 0.30 = sell if position is down 30%
  takeProfitPct: number | null; // optional, e.g. 1.0 = +100%
  maxOpenPositions: number;
  dailyLossLimitEur: number;    // bot pauses for the day once hit
  slippagePct: number;          // simulated slippage per fill
  feePct: number;               // pump.fun fee per fill (~1%)
  topN: number;                 // how many traders to keep in the ranking
  // Independent agent (trades on its own, not copying):
  agentTakeProfitPct: number;   // sell at +X (0 = off)
  agentStopLossPct: number;     // sell at -X (0 = off)
  agentMaxHoldMinutes: number;  // sell after this long (0 = off)
  agentMinMomentumPct: number;  // new token must be up this much since launch to be considered
  agentScreensPerMin: number;   // max token checks per minute (protects the free AI quota)
  // Copy-all mode: copy every listed trader at once, exit only when they sell.
  copyMaxOpenPositions: number;
}

export interface TraderStats {
  wallet: string;
  realizedPnlSol7d: number;
  trades7d: number;
  winRate7d: number; // 0..1
}

/** A swap made by a followed trader, as seen on-chain. */
export interface TraderTrade {
  wallet: string;
  mint: string;
  side: "buy" | "sell";
  priceSol: number;   // price per token in SOL at the time of the trader's fill
  fraction?: number;  // for sells: share of the trader's position sold (0..1], default 1
  ts: number;
}

export interface Position {
  id: number;
  mint: string;
  trader: string;
  tokens: number;
  costSol: number;
  costEur: number;
  entryPriceSol: number;
  openedAt: number;
  source?: "new" | "trending" | "smart"; // independent agent: where the idea came from
  exitPending?: string;     // a sell failed: retried until it goes through (reason)
  exitTriedAt?: number;     // last failed sell attempt (retries are spaced out)
  traderPriceSol?: number;  // what the copied trader paid, to compare with our fill
  solEurAtEntry?: number;
  solUsdAtEntry?: number;
  checks?: { safety: number | null; buzz: number | null; why: string };
  traderSeenHolding?: boolean; // we saw the copied trader holding this token (for exit detection)
  lastPriceSol?: number;    // latest seen price, for live profit/loss
  lastPriceAt?: number;
}

export interface ClosedTrade extends Position {
  proceedsSol: number;
  exitPriceSol?: number;
  solUsdAtExit?: number;
  pnlSol: number;
  pnlEur: number;
  closedAt: number;
  reason: "trader_sold" | "trader_exited" | "stop_loss" | "take_profit" | "max_hold" | "manual";
}

export type EngineEvent =
  | { type: "opened"; position: Position }
  | { type: "closed"; trade: ClosedTrade }
  | { type: "switched_trader"; from: string; to: string; reason: string }
  | { type: "skipped"; reason: string; trade: TraderTrade }
  | { type: "paused"; reason: string };

export interface Executor {
  buy(mint: string, solAmount: number, refPriceSol: number): Promise<{ tokens: number; priceSol: number }>;
  sell(mint: string, tokens: number, refPriceSol: number): Promise<{ solOut: number; priceSol: number }>;
}

export interface PriceFeed {
  solEur(): Promise<number>;
  solUsd?(): Promise<number>;
}
