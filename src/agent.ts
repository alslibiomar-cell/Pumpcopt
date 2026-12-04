// Independent agent: finds tokens on its own, checks them, buys, and sells with its own exits.
// It does not copy anyone. A listed trader buying a token is only one of its signals ("smart").
import type { CheckReport } from "./checks.ts";
import type { ClosedTrade, Config, Executor, Position, PriceFeed } from "./types.ts";

export type Source = "new" | "trending" | "smart";
export interface Candidate { mint: string; source: Source; ts: number; wallet?: string; note?: string }

export type AgentEvent =
  | { type: "opened"; position: Position }
  | { type: "closed"; trade: ClosedTrade }
  | { type: "skipped"; mint: string; source: Source; reason: string }
  | { type: "paused"; reason: string };

export class AgentEngine {
  enabled = true;
  paused = false;
  tradesTaken = 0;
  screen?: (c: Candidate) => Promise<CheckReport>;
  /** Current price in SOL of a token, for the entry fill. */
  priceOf?: (mint: string) => Promise<number | null>;
  onEvent?: (e: AgentEvent) => void;
  /** Tokens another engine holds: never buy them here (one wallet, one position per token). */
  isTaken?: (mint: string) => boolean;
  readonly checks: CheckReport[] = [];
  readonly history: ClosedTrade[] = [];
  readonly events: AgentEvent[] = [];
  /** Recent candidates, newest first, for the "what the agent is looking at" view. */
  readonly scanned: { mint: string; source: Source; ts: number; result: string }[] = [];
  private positions = new Map<string, Position>();
  private busy = new Set<string>();
  private lastLook = new Map<string, number>(); // mint -> ms of last check (cooldown)
  private screenTimes: number[] = [];
  private nextId = 1;
  private dayKey = "";
  private dayPnlEur = 0;

  private cfg: Config;
  private exec: Executor;
  private prices: PriceFeed;
  constructor(cfg: Config, exec: Executor, prices: PriceFeed) { this.cfg = cfg; this.exec = exec; this.prices = prices; }

  get openPositions(): Position[] { return [...this.positions.values()]; }

  private emit(e: AgentEvent) {
    this.events.push(e);
    if (this.events.length > 1000) this.events.splice(0, this.events.length - 1000);
    this.onEvent?.(e);
  }
  private note(c: Candidate, result: string) {
    this.scanned.unshift({ mint: c.mint, source: c.source, ts: c.ts, result });
    if (this.scanned.length > 50) this.scanned.length = 50;
  }
  private rollDay(ts: number) {
    const k = new Date(ts).toISOString().slice(0, 10);
    if (k !== this.dayKey) { this.dayKey = k; this.dayPnlEur = 0; this.paused = false; }
  }

  /** Why the agent cannot buy right now, or null if it can. */
  blocked(self = 0): string | null {
    if (!this.enabled) return "الوكيل متوقف";
    if (this.paused) return "متوقف اليوم (حد الخسارة)";
    if (this.cfg.tradeLimit > 0 && this.tradesTaken >= this.cfg.tradeLimit) return "انتهت التجربة";
    if (this.positions.size + this.busy.size - self >= this.cfg.maxOpenPositions) return "الحد الأقصى للصفقات المفتوحة";
    return null;
  }

  /** A token idea from one of the scanners. Returns true if a position was opened. */
  async consider(c: Candidate): Promise<boolean> {
    this.rollDay(c.ts);
    if (this.blocked()) return false;
    if (this.positions.has(c.mint) || this.busy.has(c.mint) || this.isTaken?.(c.mint)) return false;
    if (c.ts - (this.lastLook.get(c.mint) ?? -Infinity) < 2 * 3600_000) return false; // looked at it recently
    // rate limit: protects RPC and the free AI quota; ideas over the limit are dropped, not queued
    this.screenTimes = this.screenTimes.filter((t) => c.ts - t < 60_000);
    if (this.screenTimes.length >= this.cfg.agentScreensPerMin) return false;
    this.screenTimes.push(c.ts);
    this.lastLook.set(c.mint, c.ts);
    if (this.lastLook.size > 5000) this.lastLook.delete(this.lastLook.keys().next().value!);

    this.busy.add(c.mint);
    try {
      let report: CheckReport | undefined;
      if (this.screen) {
        try { report = await this.screen(c); }
        catch (e) { this.note(c, "تعذر الفحص"); return false; }
        this.checks.unshift(report);
        if (this.checks.length > 100) this.checks.length = 100;
        if (report.decision === "skip") { this.note(c, report.why); this.emit({ type: "skipped", mint: c.mint, source: c.source, reason: report.why }); return false; }
      }
      const why = this.blocked(1); // things may have changed during the check (1 = this token)
      if (why) { this.note(c, why); return false; }
      const price = await this.priceOf?.(c.mint).catch(() => null);
      if (!price) { this.note(c, "لا يوجد سعر"); return false; }
      const solEur = await this.prices.solEur();
      const sol = this.cfg.entryEur / solEur;
      let fill;
      try { fill = await this.exec.buy(c.mint, sol, price); }
      catch (e) { this.note(c, "فشل الشراء"); return false; }
      const p: Position = {
        id: this.nextId++, mint: c.mint, trader: c.wallet ?? "agent", source: c.source, tokens: fill.tokens,
        costSol: sol, costEur: this.cfg.entryEur, entryPriceSol: fill.priceSol, openedAt: c.ts,
        solEurAtEntry: solEur, solUsdAtEntry: await this.prices.solUsd?.().catch(() => undefined),
        lastPriceSol: fill.priceSol, lastPriceAt: c.ts,
        checks: report ? { safety: report.safety, buzz: report.buzz, why: report.why } : undefined,
      };
      this.positions.set(c.mint, p);
      this.tradesTaken++;
      this.note(c, "✅ اشترى");
      this.emit({ type: "opened", position: p });
      return true;
    } finally { this.busy.delete(c.mint); }
  }

  /** Live prices: take-profit / stop-loss. */
  async onPrice(mint: string, priceSol: number, ts: number) {
    this.rollDay(ts);
    const p = this.positions.get(mint);
    if (!p) return;
    p.lastPriceSol = priceSol; p.lastPriceAt = ts;
    // value after the sell fee, so +15% means +15% in our pocket
    const change = (priceSol * (1 - this.cfg.feePct) * (1 - this.cfg.slippagePct)) / p.entryPriceSol - 1;
    if (this.cfg.agentStopLossPct > 0 && change <= -this.cfg.agentStopLossPct) await this.close(p, priceSol, "stop_loss", ts);
    else if (this.cfg.agentTakeProfitPct > 0 && change >= this.cfg.agentTakeProfitPct) await this.close(p, priceSol, "take_profit", ts);
  }

  async checkTimeouts(now: number, prices: Record<string, number>) {
    const limit = this.cfg.agentMaxHoldMinutes * 60_000;
    if (!limit) return;
    for (const p of this.openPositions)
      if (now - p.openedAt >= limit) await this.close(p, prices[p.mint] ?? p.lastPriceSol ?? p.entryPriceSol, "max_hold", now);
  }

  /** Retry sells that failed (network, RPC, slippage). */
  async retryExits(ts: number, prices: Record<string, number>) {
    for (const p of this.openPositions)
      if (p.exitPending && ts - (p.exitTriedAt ?? 0) >= 20_000) await this.close(p, prices[p.mint] ?? p.lastPriceSol ?? p.entryPriceSol, p.exitPending as ClosedTrade["reason"], ts);
  }

  async closeAll(ts: number, prices: Record<string, number>) {
    for (const p of this.openPositions) await this.close(p, prices[p.mint] ?? p.lastPriceSol ?? p.entryPriceSol, "manual", ts);
  }

  private closing = new Set<string>();
  private async close(p: Position, ref: number, reason: ClosedTrade["reason"], ts: number) {
    if (this.closing.has(p.mint)) return;
    this.closing.add(p.mint);
    let fill;
    try { fill = await this.exec.sell(p.mint, p.tokens, ref); }
    catch { this.closing.delete(p.mint); p.exitPending = reason; p.exitTriedAt = ts; return; } // retried by retryExits
    this.closing.delete(p.mint);
    this.positions.delete(p.mint);
    const solEur = await this.prices.solEur().catch(() => p.solEurAtEntry ?? p.costEur / p.costSol);
    const solUsdAtExit = await this.prices.solUsd?.().catch(() => p.solUsdAtEntry);
    const pnlSol = fill.solOut - p.costSol;
    const trade: ClosedTrade = { ...p, proceedsSol: fill.solOut, exitPriceSol: fill.priceSol, solUsdAtExit, pnlSol, pnlEur: pnlSol * solEur, closedAt: ts, reason };
    this.history.push(trade);
    this.dayPnlEur += trade.pnlEur;
    this.emit({ type: "closed", trade });
    if (this.dayPnlEur <= -this.cfg.dailyLossLimitEur && !this.paused) {
      this.paused = true;
      this.emit({ type: "paused", reason: `daily loss ${this.dayPnlEur.toFixed(2)} EUR` });
    }
  }

  private unrealized(p: Position) {
    if (!p.lastPriceSol) return { valueSolNow: null, pnlEurNow: null, pnlPctNow: null };
    const valueSolNow = p.tokens * p.lastPriceSol * (1 - this.cfg.feePct);
    const pnlSol = valueSolNow - p.costSol;
    return { valueSolNow, pnlEurNow: pnlSol * (p.solEurAtEntry ?? p.costEur / p.costSol), pnlPctNow: (pnlSol / p.costSol) * 100 };
  }

  get state() {
    const open = this.openPositions.map((p) => ({ ...p, ...this.unrealized(p) }));
    return {
      openPositions: open,
      openPnlEur: open.reduce((s, p) => s + (p.pnlEurNow ?? 0), 0),
      dayPnlEur: this.dayPnlEur, paused: this.paused, enabled: this.enabled, tradesTaken: this.tradesTaken,
      blocked: this.blocked(), scanned: this.scanned.slice(0, 15),
      config: { ...this.cfg },
      totalPnlEur: this.history.reduce((s, t) => s + t.pnlEur, 0),
    };
  }

  toJSON() {
    return {
      positions: this.openPositions, nextId: this.nextId, dayKey: this.dayKey, dayPnlEur: this.dayPnlEur,
      paused: this.paused, enabled: this.enabled, tradesTaken: this.tradesTaken,
      history: this.history, events: this.events.slice(-300), checks: this.checks.slice(0, 50), config: { ...this.cfg },
    };
  }

  restore(j: ReturnType<AgentEngine["toJSON"]>) {
    this.positions = new Map(j.positions.map((p) => [p.mint, p]));
    this.nextId = j.nextId; this.dayKey = j.dayKey; this.dayPnlEur = j.dayPnlEur;
    this.paused = j.paused; this.enabled = j.enabled; this.tradesTaken = j.tradesTaken ?? 0;
    this.history.push(...j.history); this.events.push(...(j.events ?? [])); this.checks.push(...(j.checks ?? []));
    if (j.config) this.updateConfig(j.config);
  }

  updateConfig(patch: Partial<Config>) {
    const { mode: _ignored, ...safe } = patch; // mode only changes via env + restart
    Object.assign(this.cfg, safe);
  }
}
