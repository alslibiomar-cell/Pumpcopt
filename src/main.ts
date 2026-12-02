// Entry point: node --env-file=.env --experimental-strip-types src/main.ts
import { Connection, LAMPORTS_PER_SOL, PublicKey, SystemProgram, Transaction, sendAndConfirmTransaction } from "@solana/web3.js";
import { readFileSync, writeFileSync, existsSync, mkdirSync } from "node:fs";
import { CopyEngine } from "./engine.ts";
import { defaultConfig, assertSafeMode } from "./config.ts";
import { SimExecutor, CoinGeckoPrice, FixedPrice } from "./sim.ts";
import { PumpPortalExecutor } from "./live-executor.ts";
import { WalletWatcher } from "./watcher.ts";
import { StatsTracker } from "./stats.ts";
import { rankTraders } from "./ranking.ts";
import { tokenPricesSol } from "./prices.ts";
import { loadOrCreateBotWallet, exportBotWallet } from "./wallet.ts";
import { startApi } from "./server.ts";
import { ActivityTracker } from "./activity.ts";
import { LocalSamples, geckoCandles } from "./candles.ts";
import { AiReviewer, screenToken } from "./checks.ts";
import { summarize, filterEffect, traderSummary } from "./compare.ts";
import type { Config } from "./types.ts";

const env = process.env;
const DATA = env.DATA_DIR ?? "./data";
mkdirSync(DATA, { recursive: true });

const cfg: Config = { ...defaultConfig, mode: env.MODE === "mainnet" ? "mainnet" : "simulation" };
assertSafeMode(cfg);

const rpc = env.RPC_URL ?? "https://api.mainnet-beta.solana.com";
const conn = new Connection(rpc, { commitment: "confirmed", wsEndpoint: env.WS_URL });
const bot = loadOrCreateBotWallet(`${DATA}/bot-wallet.json`, env.BOT_WALLET_PASSPHRASE, env.BOT_WALLET_ENCRYPTED);
const owner = env.OWNER_WALLET ? new PublicKey(env.OWNER_WALLET) : null; // Phantom address, withdraw target only

// candidates.json: ["wallet", ...] or [{ "name": "...", "wallet": "..." }, ...]
const rawCandidates: (string | { name?: string; wallet: string })[] = JSON.parse(readFileSync(env.CANDIDATES_FILE ?? "./candidates.json", "utf8"));
const names: Record<string, string> = {};
const candidates: string[] = rawCandidates.map((c) => {
  const w = typeof c === "string" ? c : c.wallet;
  new PublicKey(w); // throws on a malformed address
  if (typeof c !== "string" && c.name) names[w] = c.name;
  return w;
});
const solEur = env.FIXED_SOL_EUR ? new FixedPrice(Number(env.FIXED_SOL_EUR)) : new CoinGeckoPrice(); // fixed price: offline dev only
const exec = cfg.mode === "mainnet" ? new PumpPortalExecutor(conn, bot) : new SimExecutor(cfg);
const engine = new CopyEngine(cfg, exec, solEur);
// "Plain copy" shadow: same rules, no AI filter, always paper trading. Only used for the compare page.
const shadow = new CopyEngine(cfg, new SimExecutor(cfg), solEur);
const engines = [engine, shadow];
const stats = new StatsTracker();
const ai = new AiReviewer();
// Recent buys by any wallet on the list, per token ("smart money" signal for the buzz check).
const recentBuys = new Map<string, Map<string, number>>();
// Live feed of what the traders are buying (home screen).
const feed: { wallet: string; mint: string; priceSol: number; ts: number; n: number }[] = [];
// One screen per token for 2 minutes: traders often buy the same token several times in a row.
const screenCache = new Map<string, { at: number; r: Promise<import("./checks.ts").CheckReport> }>();
engine.screen = (t) => {
  const hit = screenCache.get(t.mint);
  if (hit && Date.now() - hit.at < 120_000) return hit.r.then((r) => ({ ...r, trader: t.wallet }));
  const smart = [...(recentBuys.get(t.mint) ?? new Map())].filter(([w, ts]) => w !== t.wallet && Date.now() - ts < 15 * 60_000).map(([w]) => names[w] ?? w);
  const r = screenToken(conn, ai, t.mint, t.wallet, cfg, smart);
  screenCache.set(t.mint, { at: Date.now(), r });
  if (screenCache.size > 500) screenCache.delete(screenCache.keys().next().value!);
  return r;
};
const watcher = new WalletWatcher(conn);

const activity = new ActivityTracker();
const samples = new LocalSamples();
const EXTRA = `${DATA}/activity.json`;
if (existsSync(EXTRA)) { const j = JSON.parse(readFileSync(EXTRA, "utf8")); activity.restore(j.activity); samples.restore(j.samples); }
setInterval(() => writeFileSync(EXTRA, JSON.stringify({ activity: activity.toJSON(), samples: samples.toJSON() })), 60_000);

const STATE = `${DATA}/state-${cfg.mode}.json`;
if (existsSync(STATE)) engine.restore(JSON.parse(readFileSync(STATE, "utf8")));
const save = () => writeFileSync(STATE, JSON.stringify(engine.toJSON()));
engine.onEvent = (e) => { console.log("[engine]", e.type, JSON.stringify(e).slice(0, 200)); save(); };

const SHADOW = `${DATA}/state-shadow.json`;
if (existsSync(SHADOW)) { const { config: _c, ...j } = JSON.parse(readFileSync(SHADOW, "utf8")); shadow.restore(j); } // rules come from the main engine
shadow.enabled = true; shadow.useTradeLimit = false;
shadow.onEvent = () => writeFileSync(SHADOW, JSON.stringify(shadow.toJSON()));
const COMPARE = `${DATA}/compare.json`;
let compareSince = existsSync(COMPARE) ? JSON.parse(readFileSync(COMPARE, "utf8")).since : Date.now();
writeFileSync(COMPARE, JSON.stringify({ since: compareSince }));

watcher.onTrade = (t, sig) => {
  stats.record(t, sig);
  if (t.side === "buy") {
    const m = recentBuys.get(t.mint) ?? new Map<string, number>();
    if (!m.has(t.wallet)) screenCache.delete(t.mint); // a new smart buyer changes the buzz score
    m.set(t.wallet, Date.now()); recentBuys.set(t.mint, m);
    const last = feed.find((f) => f.wallet === t.wallet && f.mint === t.mint && t.ts - f.ts < 10 * 60_000);
    if (last) { last.n++; last.ts = Math.max(last.ts, t.ts); last.priceSol = t.priceSol; }
    else { feed.push({ wallet: t.wallet, mint: t.mint, priceSol: t.priceSol, ts: t.ts, n: 1 }); if (feed.length > 100) feed.shift(); }
    if (recentBuys.size > 2000) recentBuys.delete(recentBuys.keys().next().value!);
  }
  activity.record(t.wallet, t.ts, sig);
  samples.add(t.mint, t.ts, t.priceSol);
  engine.onTraderTrade(t).catch((e) => console.error("[engine]", e));
  shadow.onTraderTrade(t).catch((e) => console.error("[shadow]", e));
};

function rerank() {
  const top = rankTraders(stats.stats(), cfg.topN);
  // until we have enough history, fall back to the candidate order
  const ranking = top.length >= cfg.topN ? top : [...top, ...candidates.filter((c) => !top.includes(c))].slice(0, cfg.topN);
  engine.setRanking(ranking); shadow.setRanking(ranking);
  console.log("[rank]", ranking.join(", "));
}

async function main() {
  console.log(`[boot] mode=${cfg.mode} bot wallet=${bot.publicKey.toBase58()} ai=${ai.label}`);
  if (!candidates.length) console.warn("[boot] candidates.json is empty: add trader wallets to copy");
  if (env.SKIP_BACKFILL !== "1") {
    for (const w of candidates) {
      try { for (const { t, sig } of await watcher.backfill(w, Number(env.BACKFILL_TXS ?? 200))) { stats.record(t, sig); activity.record(t.wallet, t.ts, sig); } }
      catch (e) { console.error("[backfill]", w, (e as Error).message); }
    }
  }
  rerank();
  await watcher.setWallets(candidates); // watch every candidate so ranking stays fresh
  setInterval(rerank, 60 * 60 * 1000);
  setInterval(() => engines.forEach((e) => e.checkIdle(Date.now())), 5 * 1000);

  // stop-loss / take-profit loop
  setInterval(async () => {
    const mints = [...new Set(engines.flatMap((e) => e.openPositions.map((p) => p.mint)))];
    if (!mints.length) return;
    try {
      const px = await tokenPricesSol(conn, mints);
      for (const [m, p] of Object.entries(px)) { samples.add(m, Date.now(), p); for (const e of engines) await e.onPrice(m, p, Date.now()); }
      for (const e of engines) await e.checkTimeouts(Date.now(), px);
    } catch (e) { console.error("[prices]", (e as Error).message); }
  }, 5000);

  // Exit detection: if the copied trader's balance of a token we hold drops to zero, they sold
  // (maybe through a route or wallet transfer we did not parse) -> we sell too.
  setInterval(async () => {
    const pairs = new Map<string, { trader: string; mint: string }>();
    for (const e of engines) for (const p of e.openPositions) pairs.set(p.trader + "|" + p.mint, p);
    for (const { trader, mint } of pairs.values()) {
      try {
        const r = await conn.getParsedTokenAccountsByOwner(new PublicKey(trader), { mint: new PublicKey(mint) });
        const bal = r.value.reduce((s, a) => s + ((a.account.data as any).parsed?.info?.tokenAmount?.uiAmount ?? 0), 0);
        for (const e of engines) {
          const p = e.openPositions.find((x) => x.mint === mint && x.trader === trader);
          if (!p) continue;
          if (bal > 1) e.markTraderHolding(mint);
          else if (p.traderSeenHolding) await e.traderExited(mint, Date.now()); // never seen holding: other wallet/route, rely on stop-loss + max hold
        }
      } catch (e) { console.error("[exit-check]", (e as Error).message); }
    }
  }, 20_000);

  startApi(Number(env.PORT ?? 8787), env.API_TOKEN ?? "", {
    "GET /api/state": () => engine.state,
    "GET /api/names": () => names,
    "GET /api/checks": () => ({ aiAvailable: ai.enabled, model: ai.label, checks: engine.checks.slice(0, 50) }),
    "GET /api/activity": () => activity.summary(candidates),
    // Candles around a trade: GeckoTerminal first, our own price samples as fallback.
    "GET /api/candles": async (q) => {
      const mint = String(q.mint ?? ""); new PublicKey(mint);
      const now = Date.now();
      const from = Math.max(0, Number(q.from) || now - 3600_000), to = Math.min(now, Number(q.to) || now);
      if (to - from > 24 * 3600_000) throw new Error("range too large");
      try {
        const c = await geckoCandles(mint, from, to);
        if (c.length >= 3) return { source: "geckoterminal", candles: c };
      } catch (e) { console.error("[candles]", (e as Error).message); }
      const solUsd = (await solEur.solUsd?.().catch(() => null)) ?? 0;
      return { source: "local", candles: solUsd ? samples.candles(mint, from, to, solUsd) : [] };
    },
    // Encrypted with BOT_WALLET_PASSPHRASE: save it as BOT_WALLET_ENCRYPTED so a redeploy never loses the wallet.
    "GET /api/wallet-backup": () => ({ BOT_WALLET_ENCRYPTED: exportBotWallet(bot, env.BOT_WALLET_PASSPHRASE!), saved: !!env.BOT_WALLET_ENCRYPTED }),
    // Real traders vs plain copy (every buy) vs our AI agent, all from the same start time.
    "GET /api/compare": () => {
      const st = engine.state, plain = shadow.state;
      return {
        since: compareSince, mode: cfg.mode, entryEur: cfg.entryEur,
        traders: traderSummary(stats.closedTrades, compareSince, cfg.entryEur),
        plain: { ...summarize(shadow.history, plain.openPositions, compareSince), activeTrader: plain.activeTrader, paused: plain.paused },
        ai: { ...summarize(engine.history, st.openPositions, compareSince), activeTrader: st.activeTrader, paused: st.paused, enabled: st.enabled },
        filter: filterEffect(engine.history, st.openPositions.map((p) => p.mint), shadow.history, compareSince),
        aiModel: ai.enabled && cfg.aiReview ? ai.label : null,
      };
    },
    "POST /api/compare/reset": () => { compareSince = Date.now(); writeFileSync(COMPARE, JSON.stringify({ since: compareSince })); return { since: compareSince }; },
    // Traders' latest buys, and what our agent did with each one.
    "GET /api/feed": () => {
      const st = engine.state;
      return [...feed].sort((a, b) => b.ts - a.ts).slice(0, 20).map((f) => {
        const chk = engine.checks.find((c) => c.mint === f.mint);
        const copied = engine.openPositions.some((p) => p.mint === f.mint && p.trader === f.wallet)
          || engine.history.some((h) => h.mint === f.mint && h.trader === f.wallet);
        const status = copied ? "copied" : chk?.decision === "skip" ? "rejected" : f.wallet === st.activeTrader ? "seen" : "not_followed";
        return { ...f, symbol: chk?.info?.symbol ?? null, status, why: status === "rejected" ? chk!.why : null };
      });
    },
    "GET /api/history": () => engine.history.slice(-200).reverse(),
    "GET /api/events": () => engine.events.slice(-200).reverse(),
    "GET /api/traders": () => stats.stats().sort((a, b) => b.realizedPnlSol7d - a.realizedPnlSol7d),
    "GET /api/wallet": async () => ({
      address: bot.publicKey.toBase58(), owner: owner?.toBase58() ?? null, mode: cfg.mode,
      balanceSol: (await conn.getBalance(bot.publicKey)) / LAMPORTS_PER_SOL, solEur: await solEur.solEur(), solUsd: await solEur.solUsd?.(),
    }),
    "POST /api/start": () => { engine.enabled = true; engine.tradesTaken = 0; save(); return engine.state; },
    "POST /api/stop": () => { engine.enabled = false; save(); return engine.state; },
    "POST /api/config": (b) => {
      const allowed = ["entryEur", "stopLossPct", "takeProfitPct", "maxOpenPositions", "dailyLossLimitEur", "maxConsecutiveLosses", "idleSwitchSeconds", "minSafetyScore", "minBuzzScore", "aiReview", "maxHoldMinutes", "tradeLimit"] as const;
      const patch: Partial<Config> = {};
      for (const k of allowed) if (k in b) (patch as any)[k] = b[k] === null ? null : Number(b[k]);
      if (patch.takeProfitPct === 0) patch.takeProfitPct = null; // 0 in the app = off
      engine.updateConfig(patch); save(); return engine.state;
    },
    "POST /api/close-all": async () => {
      const px = await tokenPricesSol(conn, engine.openPositions.map((p) => p.mint));
      await engine.closeAll(Date.now(), px); return engine.state;
    },
    // Funds can only ever go back to the owner's own Phantom address.
    "POST /api/withdraw": async (b) => {
      if (!owner) throw new Error("OWNER_WALLET not set");
      const bal = await conn.getBalance(bot.publicKey);
      const lamports = b.all ? bal - 10_000 : Math.floor(Number(b.amountSol) * LAMPORTS_PER_SOL);
      if (!(lamports > 0) || lamports > bal - 5_000) throw new Error("invalid amount");
      const tx = new Transaction().add(SystemProgram.transfer({ fromPubkey: bot.publicKey, toPubkey: owner, lamports }));
      return { signature: await sendAndConfirmTransaction(conn, tx, [bot]) };
    },
  }, env.STATIC_DIR ?? "./public");
}

main().catch((e) => { console.error(e); process.exit(1); });
