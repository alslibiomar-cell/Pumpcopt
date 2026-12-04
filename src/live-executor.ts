import { Connection, Keypair, PublicKey, Transaction, TransactionInstruction, VersionedTransaction, LAMPORTS_PER_SOL } from "@solana/web3.js";
import type { Executor } from "./types.ts";
import { MAX_TX_VERSION } from "./parse.ts";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/**
 * Real execution through PumpPortal's "local transaction" API: PumpPortal builds the
 * transaction, we sign it here with the bot wallet, and send it to our own RPC.
 * The key never leaves this server. Only used when mode === "mainnet".
 */
export class PumpPortalExecutor implements Executor {
  private conn: Connection; private kp: Keypair;
  slippagePct = 15; priorityFeeSol = 0.0005;
  /** How long to wait for a transaction to confirm before checking balances instead. */
  confirmMs = 60_000;
  constructor(conn: Connection, kp: Keypair) { this.conn = conn; this.kp = kp; }

  private async build(body: Record<string, unknown>) {
    const r = await fetch("https://pumpportal.fun/api/trade-local", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ publicKey: this.kp.publicKey.toBase58(), slippage: this.slippagePct, priorityFee: this.priorityFeeSol, pool: "auto", ...body }),
    });
    if (r.status !== 200) throw new Error(`pumpportal ${r.status}: ${(await r.text()).slice(0, 200)}`);
    const tx = VersionedTransaction.deserialize(new Uint8Array(await r.arrayBuffer()));
    tx.sign([this.kp]);
    return tx;
  }

  /** Send and wait for "confirmed". Returns null if it never showed up (the caller then checks balances). */
  // Polls over HTTP (no websocket): the RPC websocket is the first thing a free plan rate-limits.
  private async send(tx: VersionedTransaction | Transaction): Promise<string | null> {
    const sig = await this.conn.sendRawTransaction(tx.serialize(), { skipPreflight: false, maxRetries: 3 });
    const until = Date.now() + this.confirmMs;
    while (Date.now() < until) {
      const st = (await this.conn.getSignatureStatuses([sig])).value[0];
      if (st?.err) throw new Error(`tx failed ${sig}`);
      if (st?.confirmationStatus === "confirmed" || st?.confirmationStatus === "finalized") return sig;
      await sleep(1500);
    }
    console.error(`[live] ${sig} not confirmed in ${this.confirmMs / 1000}s, checking balances`);
    return null;
  }

  /** Our token accounts for a mint (classic SPL or Token-2022) and the total balance. */
  private async holdings(mint: string) {
    const r = await this.conn.getParsedTokenAccountsByOwner(this.kp.publicKey, { mint: new PublicKey(mint) });
    const accounts = r.value.map((a) => ({ pubkey: a.pubkey, program: a.account.owner, amount: Number((a.account.data as any).parsed?.info?.tokenAmount?.uiAmount ?? 0) }));
    return { accounts, total: accounts.reduce((s, a) => s + a.amount, 0) };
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
      await sleep(1000);
    }
    throw new Error(`could not read tx ${sig}`);
  }

  async buy(mint: string, sol: number, _ref: number) {
    const bal = (await this.conn.getBalance(this.kp.publicKey)) / LAMPORTS_PER_SOL;
    if (bal < sol + 0.01) throw new Error(`bot wallet too low: ${bal.toFixed(4)} SOL`);
    const before = (await this.holdings(mint)).total;
    const sig = await this.send(await this.build({ action: "buy", mint, amount: sol, denominatedInSol: "true" }));
    if (!sig) {
      // never saw a confirmation: if the tokens arrived anyway, the buy happened and must be tracked
      await sleep(5000);
      const got = (await this.holdings(mint)).total - before;
      if (got > 0) return { tokens: got, priceSol: sol / got };
      throw new Error("buy not confirmed (no tokens received)");
    }
    const d = await this.deltas(sig, mint);
    if (!(d.tokens > 0)) throw new Error(`buy ${sig} received no tokens`);
    return { tokens: d.tokens, priceSol: -d.sol / d.tokens };
  }

  // Only one position per token is ever held (engines never share a token), so a sell is always "everything".
  async sell(mint: string, tokens: number, ref: number) {
    const held = await this.holdings(mint);
    if (held.total <= 0) {
      // an earlier sell went through after all: nothing left to sell, record an estimate
      console.error(`[live] ${mint}: nothing left to sell, recording an estimated exit`);
      return { solOut: tokens * ref * 0.98, priceSol: ref };
    }
    const solBefore = (await this.conn.getBalance(this.kp.publicKey)) / LAMPORTS_PER_SOL;
    const sig = await this.send(await this.build({ action: "sell", mint, amount: "100%", denominatedInSol: "false" }));
    let out: { solOut: number; priceSol: number };
    if (!sig) {
      await sleep(5000);
      if ((await this.holdings(mint)).total > 0) throw new Error("sell not confirmed, will retry");
      const got = (await this.conn.getBalance(this.kp.publicKey)) / LAMPORTS_PER_SOL - solBefore;
      out = { solOut: got, priceSol: got / held.total };
    } else {
      const d = await this.deltas(sig, mint);
      out = { solOut: d.sol, priceSol: d.sol / Math.max(1e-12, -d.tokens) };
    }
    await this.closeEmpty(mint).catch((e) => console.error("[live] close account", (e as Error).message));
    return out;
  }

  /** Close our now-empty token accounts: gets the ~0.002 SOL rent back on every trade. */
  private async closeEmpty(mint: string) {
    const { accounts } = await this.holdings(mint);
    const empty = accounts.filter((a) => a.amount === 0);
    if (!empty.length) return;
    const tx = new Transaction();
    for (const a of empty) tx.add(new TransactionInstruction({
      programId: a.program, data: Buffer.from([9]), // CloseAccount
      keys: [
        { pubkey: a.pubkey, isSigner: false, isWritable: true },
        { pubkey: this.kp.publicKey, isSigner: false, isWritable: true },
        { pubkey: this.kp.publicKey, isSigner: true, isWritable: false },
      ],
    }));
    tx.feePayer = this.kp.publicKey;
    tx.recentBlockhash = (await this.conn.getLatestBlockhash()).blockhash;
    tx.sign(this.kp);
    await this.send(tx);
  }
}
