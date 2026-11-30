import type { ClosedTrade, Config, EngineEvent, Executor, Position, PriceFeed, TraderTrade } from "./types.ts";

/**
 * Copies one trader at a time from a ranked list. After `maxConsecutiveLosses`
 * losing copied trades in a row, moves to the next trader (wrapping around).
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
  paused = false;
  /** When false, no new entries are opened; open positions still follow exits. */
  enabled = true;
  onEvent?: (e: EngineEvent) => void;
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
    this.ranking = wallets.slice(0, this.cfg.topN);
    const keep = current ? this.ranking.indexOf(current) : -1;
    this.idx = keep >= 0 ? keep : 0;
    if (keep < 0) this.consecutiveLosses = 0;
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
      openPositions: this.openPositions,
      dayPnlEur: this.dayPnlEur,
      paused: this.paused,
      enabled: this.enabled,
      config: { ...this.cfg },
      totalPnlEur: this.history.reduce((s, t) => s + t.pnlEur, 0),
    };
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
      paused: this.paused, enabled: this.enabled, history: this.history, events: this.events,
    };
  }

  restore(j: ReturnType<CopyEngine["toJSON"]>) {
    this.ranking = j.ranking; this.idx = j.idx; this.consecutiveLosses = j.consecutiveLosses;
    this.positions = new Map(j.positions.map((p) => [p.mint, p]));
    this.nextId = j.nextId; this.dayKey = j.dayKey; this.dayPnlEur = j.dayPnlEur;
    this.paused = j.paused; this.enabled = j.enabled;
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
    if (t.side === "buy") return this.handleBuy(t);
    return this.handleSell(t);
  }

  private async handleBuy(t: TraderTrade) {
    const skip = (reason: string) => this.emit({ type: "skipped", reason, trade: t });
    if (t.wallet !== this.activeTrader) return; // only follow the active trader
    if (!this.enabled) return skip("bot stopped");
    if (this.paused) return skip("paused: daily loss limit");
    if (this.positions.has(t.mint) || this.opening.has(t.mint)) return skip("already holding this token");
    if (this.positions.size + this.opening.size >= this.cfg.maxOpenPositions) return skip("max open positions");
    this.opening.add(t.mint);
    try { await this.openPosition(t); } finally { this.opening.delete(t.mint); }
  }

  private async openPosition(t: TraderTrade) {
    const skip = (reason: string) => this.emit({ type: "skipped", reason, trade: t });

    const solEur = await this.prices.solEur();
    const sol = this.cfg.entryEur / solEur;
    let fill;
    try { fill = await this.exec.buy(t.mint, sol, t.priceSol); }
    catch (err) { return skip(`buy failed: ${(err as Error).message}`); }
    const p: Position = {
      id: this.nextId++, mint: t.mint, trader: t.wallet, tokens: fill.tokens,
      costSol: sol, costEur: this.cfg.entryEur, entryPriceSol: fill.priceSol, openedAt: t.ts,
    };
    this.positions.set(t.mint, p);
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
    const change = priceSol / p.entryPriceSol - 1;
    if (change <= -this.cfg.stopLossPct) await this.close(p, priceSol, "stop_loss", ts);
    else if (this.cfg.takeProfitPct !== null && change >= this.cfg.takeProfitPct) await this.close(p, priceSol, "take_profit", ts);
  }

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
      this.emit({ type: "skipped", reason: `sell failed, will retry: ${(err as Error).message}`, trade: { wallet: p.trader, mint: p.mint, side: "sell", priceSol: refPriceSol, ts } });
      return;
    }
    this.closing.delete(p.mint);
    this.positions.delete(p.mint);
    const solEur = await this.prices.solEur();
    const pnlSol = fill.solOut - p.costSol;
    const trade: ClosedTrade = { ...p, proceedsSol: fill.solOut, pnlSol, pnlEur: pnlSol * solEur, closedAt: ts, reason };
    this.history.push(trade);
    this.dayPnlEur += trade.pnlEur;
    this.emit({ type: "closed", trade });

    if (p.trader === this.activeTrader) {
      if (pnlSol < 0) this.consecutiveLosses++;
      else this.consecutiveLosses = 0;
      if (this.consecutiveLosses >= this.cfg.maxConsecutiveLosses) this.switchTrader(`${this.consecutiveLosses} losses in a row`);
    }
    if (this.dayPnlEur <= -this.cfg.dailyLossLimitEur && !this.paused) {
      this.paused = true;
      this.emit({ type: "paused", reason: `daily loss ${this.dayPnlEur.toFixed(2)} EUR` });
    }
  }

  private switchTrader(reason: string) {
    if (this.ranking.length < 2) return;
    const from = this.activeTrader!;
    this.idx = (this.idx + 1) % this.ranking.length;
    this.consecutiveLosses = 0;
    this.emit({ type: "switched_trader", from, to: this.activeTrader!, reason });
  }
}
