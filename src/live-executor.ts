import { Connection, Keypair, VersionedTransaction, LAMPORTS_PER_SOL } from "@solana/web3.js";
import type { Executor } from "./types.ts";
import { MAX_TX_VERSION } from "./parse.ts";

/**
 * Real execution through PumpPortal's "local transaction" API: PumpPortal builds the
 * transaction, we sign it here with the bot wallet, and send it to our own RPC.
 * The key never leaves this server. Only used when mode === "mainnet".
 */
export class PumpPortalExecutor implements Executor {
  private conn: Connection; private kp: Keypair;
  slippagePct = 15; priorityFeeSol = 0.0005;
  constructor(conn: Connection, kp: Keypair) { this.conn = conn; this.kp = kp; }

  private async trade(body: Record<string, unknown>) {
    const r = await fetch("https://pumpportal.fun/api/trade-local", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ publicKey: this.kp.publicKey.toBase58(), slippage: this.slippagePct, priorityFee: this.priorityFeeSol, pool: "auto", ...body }),
    });
    if (r.status !== 200) throw new Error(`pumpportal ${r.status}: ${await r.text()}`);
    const tx = VersionedTransaction.deserialize(new Uint8Array(await r.arrayBuffer()));
    tx.sign([this.kp]);
    const sig = await this.conn.sendTransaction(tx, { skipPreflight: false, maxRetries: 3 });
    const bh = await this.conn.getLatestBlockhash();
    const res = await this.conn.confirmTransaction({ signature: sig, ...bh }, "confirmed");
    if (res.value.err) throw new Error(`tx failed ${sig}`);
    return sig;
  }

  private async deltas(sig: string, mint: string) {
    const me = this.kp.publicKey.toBase58();
    for (let i = 0; i < 10; i++) {
      const tx = await this.conn.getParsedTransaction(sig, { maxSupportedTransactionVersion: MAX_TX_VERSION, commitment: "confirmed" });
      if (tx?.meta) {
        const idx = tx.transaction.message.accountKeys.findIndex((k) => k.pubkey.toBase58() === me);
        const sol = (tx.meta.postBalances[idx] - tx.meta.preBalances[idx]) / LAMPORTS_PER_SOL;
        const amt = (arr: typeof tx.meta.postTokenBalances) =>
          (arr ?? []).filter((b) => b.owner === me && b.mint === mint).reduce((s, b) => s + (b.uiTokenAmount.uiAmount ?? 0), 0);
        return { sol, tokens: amt(tx.meta.postTokenBalances) - amt(tx.meta.preTokenBalances) };
      }
      await new Promise((r) => setTimeout(r, 1000));
    }
    throw new Error(`could not read tx ${sig}`);
  }

  async buy(mint: string, sol: number, _ref: number) {
    const bal = (await this.conn.getBalance(this.kp.publicKey)) / LAMPORTS_PER_SOL;
    if (bal < sol + 0.01) throw new Error(`bot wallet too low: ${bal.toFixed(4)} SOL`);
    const sig = await this.trade({ action: "buy", mint, amount: sol, denominatedInSol: "true" });
    const d = await this.deltas(sig, mint);
    return { tokens: d.tokens, priceSol: -d.sol / d.tokens };
  }

  // Only one position per token is ever held (engines never share a token), so a sell is always "everything".
  async sell(mint: string, _tokens: number, _ref: number) {
    const sig = await this.trade({ action: "sell", mint, amount: "100%", denominatedInSol: "false" });
    const d = await this.deltas(sig, mint);
    return { solOut: d.sol, priceSol: d.sol / -d.tokens };
  }
}
