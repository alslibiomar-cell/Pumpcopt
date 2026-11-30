import type { Config, Executor, PriceFeed } from "./types.ts";

/** Paper-trading executor: no transactions, applies fee + slippage against us. */
export class SimExecutor implements Executor {
  private cfg: Pick<Config, "slippagePct" | "feePct">;
  constructor(cfg: Pick<Config, "slippagePct" | "feePct">) { this.cfg = cfg; }
  async buy(_mint: string, sol: number, ref: number) {
    const price = ref * (1 + this.cfg.slippagePct);
    return { tokens: (sol * (1 - this.cfg.feePct)) / price, priceSol: price };
  }
  async sell(_mint: string, tokens: number, ref: number) {
    const price = ref * (1 - this.cfg.slippagePct);
    return { solOut: tokens * price * (1 - this.cfg.feePct), priceSol: price };
  }
}

export class FixedPrice implements PriceFeed {
  eur: number;
  constructor(eur: number) { this.eur = eur; }
  async solEur() { return this.eur; }
}

/** Live SOL/EUR from CoinGecko's public endpoint. */
export class CoinGeckoPrice implements PriceFeed {
  private cache?: { v: number; at: number };
  async solEur() {
    if (this.cache && Date.now() - this.cache.at < 60_000) return this.cache.v;
    const r = await fetch("https://api.coingecko.com/api/v3/simple/price?ids=solana&vs_currencies=eur");
    const v = (await r.json()).solana.eur as number;
    this.cache = { v, at: Date.now() };
    return v;
  }
}
