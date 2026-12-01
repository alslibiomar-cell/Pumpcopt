import type { TraderTrade } from "./types.ts";

export const PUMP_PROGRAM = "6EF8rrecthR5Dkzon8Nwu78hRvfCKubJ14M5uBEwF6P"; // bonding curve
export const PUMPSWAP_PROGRAM = "pAMMBay6oceH9fJKBRHGP5D4bD4sWpmSwMn52FMfXEA"; // graduated tokens AMM
export const WSOL = "So11111111111111111111111111111111111111112";
/** Highest Solana transaction version we read (v0 and the newer v1 format). */
export const MAX_TX_VERSION = 1;

/** Minimal shape of a jsonParsed transaction we rely on. */
export interface ParsedTxLike {
  blockTime?: number | null;
  meta: {
    err: unknown;
    preBalances: number[];
    postBalances: number[];
    preTokenBalances?: { mint: string; owner?: string; uiTokenAmount: { uiAmount: number | null } }[] | null;
    postTokenBalances?: { mint: string; owner?: string; uiTokenAmount: { uiAmount: number | null } }[] | null;
    logMessages?: string[] | null;
  } | null;
  transaction: { message: { accountKeys: ({ pubkey: { toString(): string } | string })[] } };
}

const key = (k: { pubkey: { toString(): string } | string }) => (typeof k.pubkey === "string" ? k.pubkey : k.pubkey.toString());

export function touchesPump(tx: ParsedTxLike): boolean {
  const keys = tx.transaction.message.accountKeys.map(key);
  return keys.includes(PUMP_PROGRAM) || keys.includes(PUMPSWAP_PROGRAM);
}

/**
 * Turn a confirmed transaction into a buy/sell by `wallet`, from balance changes.
 * Returns null for anything that is not a single-token pump.fun swap.
 */
export function parsePumpTrade(tx: ParsedTxLike, wallet: string): TraderTrade | null {
  if (!tx.meta || tx.meta.err || !touchesPump(tx)) return null;
  const keys = tx.transaction.message.accountKeys.map(key);
  const i = keys.indexOf(wallet);
  if (i < 0) return null;
  let solDelta = (tx.meta.postBalances[i] - tx.meta.preBalances[i]) / 1e9;
  const wsol = (arr: typeof tx.meta.preTokenBalances) =>
    (arr ?? []).filter((b) => b.owner === wallet && b.mint === WSOL).reduce((s, b) => s + (b.uiTokenAmount.uiAmount ?? 0), 0);
  solDelta += wsol(tx.meta.postTokenBalances) - wsol(tx.meta.preTokenBalances);

  const sum = (arr: { mint: string; owner?: string; uiTokenAmount: { uiAmount: number | null } }[] | null | undefined) => {
    const m = new Map<string, number>();
    for (const b of arr ?? []) {
      if (b.owner !== wallet || b.mint === WSOL) continue;
      m.set(b.mint, (m.get(b.mint) ?? 0) + (b.uiTokenAmount.uiAmount ?? 0));
    }
    return m;
  };
  const pre = sum(tx.meta.preTokenBalances);
  const post = sum(tx.meta.postTokenBalances);
  const mints = new Set([...pre.keys(), ...post.keys()]);
  const changed = [...mints]
    .map((mint) => ({ mint, before: pre.get(mint) ?? 0, delta: (post.get(mint) ?? 0) - (pre.get(mint) ?? 0) }))
    .filter((c) => Math.abs(c.delta) > 0);
  if (changed.length !== 1) return null;
  const { mint, before, delta } = changed[0];
  const ts = (tx.blockTime ?? Math.floor(Date.now() / 1000)) * 1000;

  if (delta > 0 && solDelta < 0) return { wallet, mint, side: "buy", priceSol: -solDelta / delta, ts };
  if (delta < 0 && solDelta > 0) {
    const fraction = before > 0 ? Math.min(1, -delta / before) : 1;
    return { wallet, mint, side: "sell", priceSol: solDelta / -delta, fraction, ts };
  }
  return null;
}
