import type { ClosedTrade, Config, EngineEvent, Executor, Position, PriceFeed, TraderTrade } from "./types.ts";
import type { CheckReport } from "./checks.ts";

/**
 * Copies one trader at a time from a ranked list. After `maxConsecutiveLosses`
 * losing copied trades in a row, moves to the next trader (wrapping around).
 * While the followed trader is quiet, rotates through the list every `idleSwitchSeconds`
 * and locks onto the first trader who buys.
 */
export class CopyEngine {
  private ranking: string[] = [];
  private idx = 0;
  private consecutiveLosses = 0;
  private positions = new Map<string, Position>(); // key: mint
  private nextId = 1;
  private closing = new Set<string>();
  private opening = new Set<string>();
  private dayKey = "";
  private dayPnlEur = 0;
  private lastSeen: Record<string, number> = {}; // wallet -> ms of last pump.fun trade
  private followingSince = 0;
  private benched: Record<string, number> = {}; // wallet -> ms until it may be followed again
  paused = false;
  /** When false, no new entries are opened; open positions still follow exits. */
  enabled = true;
  /**
   * Copy-all mode: every trader in the ranking is copied at the same time (up to copyMaxOpenPositions),
   * and a position is closed only when its trader sells. No trader switching, stop-loss, take-profit or time limit.
   */
  copyAll = false;
  /** Wallets the owner switched off: their buys are not copied (open copies still follow them out). */
  muted = new Set<string>();
  /** Tokens another engine holds: never buy them here (one wallet, one position per token). */
  isTaken?: (mint: string) => boolean;
  /** Trades opened since the last start (for the trial trade limit). */
  tradesTaken = 0;
  onEvent?: (e: EngineEvent) => void;
  /** Optional pre-buy screen (the "AI trader"). */
  screen?: (t: TraderTrade) => Promise<CheckReport>;
  readonly checks: CheckReport[] = [];
  readonly history: ClosedTrade[] = [];
  readonly events: EngineEvent[] = [];

  private cfg: Config;
  private exec: Executor;
  private prices: PriceFeed;
  constructor(cfg: Config, exec: Executor, prices: PriceFeed) {
    this.cfg = cfg; this.exec = exec; this.prices = prices;
  }

  setRanking(wallets: string[]) {
    const current = this.activeTrader;
    this.ranking = this.copyAll ? [...wallets] : wallets.slice(0, this.cfg.topN);
    const keep = current ? this.ranking.indexOf(current) : -1;
    this.idx = keep >= 0 ? keep : 0;
    if (keep < 0) { this.consecutiveLosses = 0; this.followingSince = 0; }
  }

  get activeTrader(): string | undefined {
    return this.ranking[this.idx];
  }

  get openPositions(): Position[] {
    return [...this.positions.values()];
  }

  get state() {
    return {
      activeTrader: this.activeTrader,
      ranking: [...this.ranking],
      consecutiveLosses: this.consecutiveLosses,
      lastSeen: { ...this.lastSeen },
      followingSince: this.followingSince,
      watchingAll: this.watchingAll(Date.now()),
      openPositions: this.openPositions.map((p) => ({ ...p, ...this.unrealized(p) })),
      openPnlEur: this.openPositions.reduce((s, p) => s + (this.unrealized(p).pnlEurNow ?? 0), 0),
      dayPnlEur: this.dayPnlEur,
      paused: this.paused,
      enabled: this.enabled,
      tradesTaken: this.tradesTaken,
      config: { ...this.cfg },
      totalPnlEur: this.history.reduce((s, t) => s + t.pnlEur, 0),
    };
  }

  /** Live profit/loss if we sold now (after the sell fee). Null until a price is seen. */
  private unrealized(p: Position) {
    if (!p.lastPriceSol) return { valueSolNow: null, pnlEurNow: null, pnlPctNow: null };
    const valueSolNow = p.tokens * p.lastPriceSol * (1 - this.cfg.feePct);
    const pnlSol = valueSolNow - p.costSol;
    return { valueSolNow, pnlEurNow: pnlSol * (p.solEurAtEntry ?? p.costEur / p.costSol), pnlPctNow: (pnlSol / p.costSol) * 100 };
  }

  private emit(e: EngineEvent) {
    this.events.push(e);
    if (this.events.length > 1000) this.events.splice(0, this.events.length - 1000);
    this.onEvent?.(e);
  }

  toJSON() {
    return {
      ranking: this.ranking, idx: this.idx, consecutiveLosses: this.consecutiveLosses,
      positions: this.openPositions, nextId: this.nextId, dayKey: this.dayKey, dayPnlEur: this.dayPnlEur,
      paused: this.paused, enabled: this.enabled, tradesTaken: this.tradesTaken, history: this.history, events: this.events,
      lastSeen: this.lastSeen, followingSince: this.followingSince, benched: this.benched,
      config: { ...this.cfg }, checks: this.checks.slice(0, 50), muted: [...this.muted],
    };
  }

  restore(j: ReturnType<CopyEngine["toJSON"]>) {
    this.ranking = j.ranking; this.idx = j.idx; this.consecutiveLosses = j.consecutiveLosses;
    this.positions = new Map(j.positions.map((p) => [p.mint, p]));
    this.nextId = j.nextId; this.dayKey = j.dayKey; this.dayPnlEur = j.dayPnlEur;
    this.paused = j.paused; this.enabled = j.enabled; this.tradesTaken = j.tradesTaken ?? 0;
    this.lastSeen = j.lastSeen ?? {}; this.muted = new Set(j.muted ?? []); this.followingSince = j.followingSince ?? 0; this.benched = j.benched ?? {};
    if (j.checks) this.checks.push(...j.checks);
    if (j.config) this.updateConfig(j.config); // keeps rules edited in the app across restarts (never the mode)
    this.history.push(...j.history); this.events.push(...j.events);
  }

  updateConfig(patch: Partial<Config>) {
    const { mode: _ignored, ...safe } = patch; // mode can only change via env + restart
    Object.assign(this.cfg, safe);
  }

  private rollDay(ts: number) {
    const k = new Date(ts).toISOString().slice(0, 10);
    if (k !== this.dayKey) {
      this.dayKey = k;
      this.dayPnlEur = 0;
      if (this.paused) this.paused = false;
    }
  }

  async onTraderTrade(t: TraderTrade): Promise<void> {
    this.rollDay(t.ts);
    this.lastSeen[t.wallet] = Math.max(this.lastSeen[t.wallet] ?? 0, t.ts);
    const held = this.positions.get(t.mint);
    if (held && t.ts >= (held.lastPriceAt ?? 0)) await this.onPrice(t.mint, t.priceSol, t.ts); // stop-loss on every fill we see
    if (t.side === "buy") this.checkIdle(t.ts, t.wallet); // first buyer while hunting becomes the followed trader
    if (t.side === "buy") return this.handleBuy(t);
    return this.handleSell(t);
  }

  private silentFor(w: string, now: number) { return now - (this.lastSeen[w] ?? 0); }
  private holdsPosition(w: string) { return this.openPositions.some((p) => p.trader === w); }

  /** True while we watch every trader at once, waiting for the first one to buy. */
  watchingAll(now: number) {
    const limit = (this.cfg.idleSwitchSeconds ?? 0) * 1000;
    const current = this.activeTrader;
    return !!limit && !!current && this.ranking.length > 1 && !this.holdsPosition(current) && this.silentFor(current, now) >= limit;
  }

  /**
   * "Watch everyone" mode: every listed wallet is watched at the same time. While the followed
   * trader is quiet (no trade for idleSwitchSeconds) and we hold none of their positions, the
   * first listed trader who buys becomes the followed trader and that buy is copied at once.
   * We then stay locked on them while we hold their trade (and idleSwitchSeconds after their last trade).
   * A trader dropped after too many losses in a row is skipped for an hour.
   */
  checkIdle(now: number, buyer?: string) {
    if (this.copyAll) return; // everyone is followed already
    const current = this.activeTrader;
    if (!this.watchingAll(now)) return; // locked on current
    if (buyer && buyer !== current && this.ranking.includes(buyer) && !((this.benched[buyer] ?? 0) > now)) {
      this.idx = this.ranking.indexOf(buyer);
      this.consecutiveLosses = 0;
      this.followingSince = now;
      this.emit({ type: "switched_trader", from: current, to: buyer, reason: "first to trade" });
      return;
    }
  }



  private async handleBuy(t: TraderTrade) {
    const skip = (reason: string) => this.emit({ type: "skipped", reason, trade: t });
    if (this.copyAll ? !this.ranking.includes(t.wallet) : t.wallet !== this.activeTrader) return; // only follow the active trader
    if (this.muted.has(t.wallet)) return skip("trader switched off");
    if (!this.enabled) return skip("bot stopped");
    if (this.paused) return skip("paused: daily loss limit");
    if (this.positions.has(t.mint) || this.opening.has(t.mint)) return skip("already holding this token");
    if (this.isTaken?.(t.mint)) return skip("held by the other engine");
    if (this.positions.size + this.opening.size >= (this.copyAll ? this.cfg.copyMaxOpenPositions : this.cfg.maxOpenPositions)) return skip("max open positions");
    if (!this.copyAll && this.cfg.tradeLimit > 0 && this.tradesTaken + this.opening.size >= this.cfg.tradeLimit) return skip("trade limit reached");
    this.opening.add(t.mint);
    try { await this.openPosition(t); } finally { this.opening.delete(t.mint); }
  }

  private async openPosition(t: TraderTrade) {
    const skip = (reason: string) => this.emit({ type: "skipped", reason, trade: t });

    let report: CheckReport | undefined;
    if (this.screen) {
      try { report = await this.screen(t); }
      catch (err) { return skip(`check failed: ${(err as Error).message}`); }
      const prev = this.checks.findIndex((c) => c.mint === report!.mint);
      if (prev >= 0) report = { ...report, seen: (this.checks[prev].seen ?? 1) + 1 }, this.checks.splice(prev, 1);
      this.checks.unshift(report);
      if (this.checks.length > 100) this.checks.length = 100;
      if (report.decision === "skip") return skip(`AI: ${report.why}`);
    }
    const solEur = await this.prices.solEur();
    const sol = this.cfg.entryEur / solEur;
    let fill;
    try { fill = await this.exec.buy(t.mint, sol, t.priceSol); }
    catch (err) { return skip(`buy failed: ${(err as Error).message}`); }
    const p: Position = {
      id: this.nextId++, mint: t.mint, trader: t.wallet, tokens: fill.tokens,
      costSol: sol, costEur: this.cfg.entryEur, entryPriceSol: fill.priceSol, openedAt: t.ts,
      traderPriceSol: t.priceSol, solEurAtEntry: solEur, solUsdAtEntry: await this.prices.solUsd?.(),
      lastPriceSol: fill.priceSol, lastPriceAt: t.ts,
      checks: report ? { safety: report.safety, buzz: report.buzz, why: report.why } : undefined,
    };
    this.positions.set(t.mint, p);
    this.tradesTaken++;
    this.emit({ type: "opened", position: p });
  }

  private async handleSell(t: TraderTrade) {
    const p = this.positions.get(t.mint);
    if (!p || p.trader !== t.wallet) return; // we mirror the exit of whoever we copied
    await this.close(p, t.priceSol, "trader_sold", t.ts);
  }

  /** Feed live prices of held tokens for stop-loss / take-profit. */
  async onPrice(mint: string, priceSol: number, ts: number) {
    this.rollDay(ts);
    const p = this.positions.get(mint);
    if (!p) return;
    p.lastPriceSol = priceSol; p.lastPriceAt = ts;
    const change = priceSol / p.entryPriceSol - 1;
    if (this.copyAll) return; // copies only exit with their trader
    if (this.cfg.stopLossPct > 0 && change <= -this.cfg.stopLossPct) await this.close(p, priceSol, "stop_loss", ts);
    else if (this.cfg.takeProfitPct && change >= this.cfg.takeProfitPct) await this.close(p, priceSol, "take_profit", ts);
  }

  /** Periodic safety net: max holding time. */
  async checkTimeouts(now: number, prices: Record<string, number>) {
    const limit = (this.cfg.maxHoldMinutes ?? 0) * 60_000;
    if (!limit || this.copyAll) return;
    for (const p of this.openPositions)
      if (now - p.openedAt >= limit) await this.close(p, prices[p.mint] ?? p.lastPriceSol ?? p.entryPriceSol, "max_hold", now);
  }

  /** The copied trader no longer holds the token (sold through a route we did not see): follow them out. */
  async traderExited(mint: string, ts: number, priceSol?: number) {
    const p = this.positions.get(mint);
    if (p) await this.close(p, priceSol ?? p.lastPriceSol ?? p.entryPriceSol, "trader_exited", ts);
  }

  /** Retry sells that failed (network, RPC, slippage). */
  async retryExits(ts: number, prices: Record<string, number>) {
    for (const p of this.openPositions)
      if (p.exitPending && ts - (p.exitTriedAt ?? 0) >= 20_000) await this.close(p, prices[p.mint] ?? p.lastPriceSol ?? p.entryPriceSol, p.exitPending as ClosedTrade["reason"], ts);
  }

  markTraderHolding(mint: string) { const p = this.positions.get(mint); if (p) p.traderSeenHolding = true; }

  async closeAll(ts: number, prices: Record<string, number>) {
    for (const p of this.openPositions) await this.close(p, prices[p.mint] ?? p.entryPriceSol, "manual", ts);
  }

  private async close(p: Position, refPriceSol: number, reason: ClosedTrade["reason"], ts: number) {
    if (this.closing.has(p.mint)) return;
    this.closing.add(p.mint);
    let fill;
    try { fill = await this.exec.sell(p.mint, p.tokens, refPriceSol); }
    catch (err) {
      this.closing.delete(p.mint);
      p.exitPending = reason; p.exitTriedAt = ts;
      this.emit({ type: "skipped", reason: `sell failed, will retry: ${(err as Error).message}`, trade: { wallet: p.trader, mint: p.mint, side: "sell", priceSol: refPriceSol, ts } });
      return;
    }
    this.closing.delete(p.mint);
    this.positions.delete(p.mint);
    // a price-feed outage must never lose a closed trade
    const solEur = await this.prices.solEur().catch(() => p.solEurAtEntry ?? p.costEur / p.costSol);
    const solUsdAtExit = await this.prices.solUsd?.().catch(() => p.solUsdAtEntry);
    const pnlSol = fill.solOut - p.costSol;
    const trade: ClosedTrade = { ...p, proceedsSol: fill.solOut, exitPriceSol: fill.priceSol, solUsdAtExit, pnlSol, pnlEur: pnlSol * solEur, closedAt: ts, reason };
    this.history.push(trade);
    this.dayPnlEur += trade.pnlEur;
    this.emit({ type: "closed", trade });

    if (!this.copyAll && p.trader === this.activeTrader) {
      if (pnlSol < 0) this.consecutiveLosses++;
      else this.consecutiveLosses = 0;
      if (this.consecutiveLosses >= this.cfg.maxConsecutiveLosses) this.switchTrader(`${this.consecutiveLosses} losses in a row`, ts);
    }
    if (this.dayPnlEur <= -this.cfg.dailyLossLimitEur && !this.paused) {
      this.paused = true;
      this.emit({ type: "paused", reason: `daily loss ${this.dayPnlEur.toFixed(2)} EUR` });
    }
  }

  private switchTrader(reason: string, ts: number) {
    if (this.ranking.length < 2) return;
    const from = this.activeTrader!;
    this.benched[from] = ts + 3600_000;
    this.idx = (this.idx + 1) % this.ranking.length;
    this.consecutiveLosses = 0;
    this.followingSince = ts;
    this.emit({ type: "switched_trader", from, to: this.activeTrader!, reason });
  }
}
