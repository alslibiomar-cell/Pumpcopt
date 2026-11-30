import { Connection, PublicKey } from "@solana/web3.js";
import { parsePumpTrade, PUMP_PROGRAM, PUMPSWAP_PROGRAM, MAX_TX_VERSION, type ParsedTxLike } from "./parse.ts";
import type { TraderTrade } from "./types.ts";

/** Streams pump.fun buys/sells of a set of wallets in real time (one logsSubscribe per wallet). */
export class WalletWatcher {
  private subs = new Map<string, number>();
  private seen = new Set<string>();
  private conn: Connection;
  onTrade: (t: TraderTrade, sig: string) => void = () => {};
  onError: (e: Error) => void = (e) => console.error("[watcher]", e.message);
  constructor(conn: Connection) { this.conn = conn; }

  async setWallets(wallets: string[]) {
    for (const [w, id] of this.subs) if (!wallets.includes(w)) { await this.conn.removeOnLogsListener(id); this.subs.delete(w); }
    for (const w of wallets) {
      if (this.subs.has(w)) continue;
      const id = this.conn.onLogs(new PublicKey(w), (l) => {
        if (l.err) return;
        if (!l.logs.some((x) => x.includes(PUMP_PROGRAM) || x.includes(PUMPSWAP_PROGRAM))) return;
        this.handle(w, l.signature).catch(this.onError);
      }, "confirmed");
      this.subs.set(w, id);
    }
  }

  private async handle(wallet: string, sig: string) {
    if (this.seen.has(sig + wallet)) return;
    this.seen.add(sig + wallet);
    if (this.seen.size > 50_000) this.seen.clear();
    const tx = await this.conn.getParsedTransaction(sig, { maxSupportedTransactionVersion: MAX_TX_VERSION, commitment: "confirmed" });
    const t = tx && parsePumpTrade(tx as unknown as ParsedTxLike, wallet);
    if (t) this.onTrade(t, sig);
  }

  /** Replays a wallet's recent history (used to build 7-day stats at startup). */
  async backfill(wallet: string, limit = 200): Promise<{ t: TraderTrade; sig: string }[]> {
    const sigs = await this.conn.getSignaturesForAddress(new PublicKey(wallet), { limit });
    const out: { t: TraderTrade; sig: string }[] = [];
    for (const s of sigs.reverse()) {
      if (s.err) continue;
      const tx = await this.conn.getParsedTransaction(s.signature, { maxSupportedTransactionVersion: MAX_TX_VERSION });
      const t = tx && parsePumpTrade(tx as unknown as ParsedTxLike, wallet);
      if (t) out.push({ t, sig: s.signature });
    }
    return out;
  }
}
