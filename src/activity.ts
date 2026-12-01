/**
 * When was each trader "online" (actively trading on pump.fun)?
 * A session is a run of trades with gaps of at most `gapMs`; a trader is online
 * if their last trade was within `gapMs`.
 */
export interface Session { start: number; end: number; trades: number }

export class ActivityTracker {
  private trades = new Map<string, number[]>(); // wallet -> sorted trade times (ms)
  private seen = new Set<string>();
  gapMs: number; keepMs: number;
  constructor(gapMs = 15 * 60_000, keepMs = 48 * 3600_000) { this.gapMs = gapMs; this.keepMs = keepMs; }

  record(wallet: string, ts: number, sig?: string) {
    if (sig) { if (this.seen.has(sig + wallet)) return; this.seen.add(sig + wallet); if (this.seen.size > 100_000) this.seen.clear(); }
    const arr = this.trades.get(wallet) ?? [];
    let i = arr.length; while (i > 0 && arr[i - 1] > ts) i--; // keep sorted (backfill can arrive late)
    arr.splice(i, 0, ts);
    const cutoff = Date.now() - this.keepMs;
    while (arr.length && arr[0] < cutoff) arr.shift();
    this.trades.set(wallet, arr);
  }

  sessions(wallet: string, since: number): Session[] {
    const out: Session[] = [];
    for (const ts of this.trades.get(wallet) ?? []) {
      if (ts < since) continue;
      const last = out[out.length - 1];
      if (last && ts - last.end <= this.gapMs) { last.end = ts; last.trades++; }
      else out.push({ start: ts, end: ts, trades: 1 });
    }
    return out;
  }

  summary(wallets: string[], now = Date.now(), windowMs = 24 * 3600_000) {
    return wallets.map((wallet) => {
      const sessions = this.sessions(wallet, now - windowMs);
      const arr = this.trades.get(wallet) ?? [];
      const lastTrade = arr.length ? arr[arr.length - 1] : null;
      const online = lastTrade !== null && now - lastTrade <= this.gapMs;
      // online since = start of the current session; offline since = end of the last one + gap
      const cur = sessions[sessions.length - 1];
      return {
        wallet, online, lastTrade,
        onlineSince: online && cur ? cur.start : null,
        offlineSince: !online && lastTrade !== null ? lastTrade + this.gapMs : null,
        trades24h: sessions.reduce((s, x) => s + x.trades, 0),
        sessions,
      };
    });
  }

  toJSON() { return Object.fromEntries(this.trades); }
  restore(j: Record<string, number[]>) { for (const [w, a] of Object.entries(j ?? {})) this.trades.set(w, [...a].sort((x, y) => x - y)); }
}
