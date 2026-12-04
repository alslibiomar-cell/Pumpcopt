// Entry point: node --env-file=.env --experimental-strip-types src/main.ts
import { Connection, LAMPORTS_PER_SOL, PublicKey, SystemProgram, Transaction, sendAndConfirmTransaction } from "@solana/web3.js";
import { readFileSync, writeFileSync, existsSync, mkdirSync } from "node:fs";
import { AgentEngine, type Candidate } from "./agent.ts";
import { CopyEngine } from "./engine.ts";
import { NewTokenScanner, PumpPortalStream, trendingTokens } from "./scanners.ts";
import { defaultConfig, assertSafeMode } from "./config.ts";
import { SimExecutor, CoinGeckoPrice, FixedPrice } from "./sim.ts";
import { PumpPortalExecutor } from "./live-executor.ts";
import { WalletWatcher } from "./watcher.ts";
import { StatsTracker } from "./stats.ts";
import { rankTraders } from "./ranking.ts";
import { tokenPricesSol, bondingCurvePrices } from "./prices.ts";
import { loadOrCreateBotWallet, exportBotWallet } from "./wallet.ts";
import { startApi } from "./server.ts";
import { throttledFetch } from "./throttle.ts";
import { ActivityTracker } from "./activity.ts";
import { LocalSamples, geckoCandles } from "./candles.ts";
import { AiReviewer, screenToken } from "./checks.ts";
import { summarize, traderSummary } from "./compare.ts";
import type { Config } from "./types.ts";

const env = process.env;
const DATA = env.DATA_DIR ?? "./data";
mkdirSync(DATA, { recursive: true });

const cfg: Config = { ...defaultConfig, mode: env.MODE === "mainnet" ? "mainnet" : "simulation" };
assertSafeMode(cfg);

const rpc = env.RPC_URL ?? "https://api.mainnet-beta.solana.com";
// No silent retry storm on 429: our loops already run again a few seconds later.
// Every RPC call goes through a per-second limit (RPC_RPS, default 5). History backfill uses its own,
// slower lane (1 per second) so it never crowds out prices and trades.
const conn = new Connection(rpc, { commitment: "confirmed", wsEndpoint: env.WS_URL, disableRetryOnRateLimit: true, fetch: throttledFetch(Number(env.RPC_RPS ?? 5)) });
const slowConn = new Connection(rpc, { commitment: "confirmed", disableRetryOnRateLimit: true, fetch: throttledFetch(Number(env.RPC_BACKFILL_RPS ?? 1)) });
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
// Our agent trades on its own; the listed traders are only watched (for the comparison and as a "smart money" signal).
const engine = new AgentEngine(cfg, exec, solEur);
// Copy-all: every listed trader is copied at once; each copy exits only when its trader sells.
const copy = new CopyEngine(cfg, exec, solEur);
copy.copyAll = true;
copy.isTaken = (m) => engine.openPositions.some((p) => p.mint === m);
engine.isTaken = (m) => copy.openPositions.some((p) => p.mint === m);
let ranking: string[] = [];
const lastSeen: Record<string, number> = {};
const scanner = new NewTokenScanner();
// One PumpPortal websocket for new tokens + the traders' trades. The RPC websocket (Helius free plan)
// rate-limits quickly, so it is only used when WATCH_VIA=rpc.
const stream = new PumpPortalStream(env.AGENT_SCAN !== "0" ? scanner : undefined);
const stats = new StatsTracker();
const ai = new AiReviewer();
// Recent buys by any wallet on the list, per token ("smart money" signal for the buzz check).
const recentBuys = new Map<string, Map<string, number>>();
const traderPx = new Map<string, number>(); // live prices of tokens the traders hold
engine.screen = (c: Candidate) => {
  const smart = [...(recentBuys.get(c.mint) ?? new Map())].filter(([, ts]) => Date.now() - ts < 15 * 60_000).map(([w]) => names[w] ?? w);
  return screenToken(conn, ai, c.mint, c.wallet ?? c.source, cfg, smart);
};
engine.priceOf = async (m) => (await tokenPricesSol(conn, [m]))[m] ?? null;
const watcher = new WalletWatcher(conn);
const historyWatcher = new WalletWatcher(slowConn);

const activity = new ActivityTracker();
const samples = new LocalSamples();
const EXTRA = `${DATA}/activity.json`;
let statsSavedAt = 0;
if (existsSync(EXTRA)) {
  const j = JSON.parse(readFileSync(EXTRA, "utf8")); activity.restore(j.activity); samples.restore(j.samples);
  if (j.stats) { stats.restore(j.stats); statsSavedAt = j.savedAt ?? 0; }
}
setInterval(() => writeFileSync(EXTRA, JSON.stringify({ activity: activity.toJSON(), samples: samples.toJSON(), stats: stats.toJSON(), savedAt: Date.now() })), 60_000);

const STATE = `${DATA}/agent-${cfg.mode}.json`;
if (existsSync(STATE)) engine.restore(JSON.parse(readFileSync(STATE, "utf8")));
const save = () => writeFileSync(STATE, JSON.stringify(engine.toJSON()));
engine.onEvent = (e) => { console.log("[engine]", e.type, JSON.stringify(e).slice(0, 200)); save(); };
cfg.topN = Math.max(cfg.topN, candidates.length); // older saved settings had 5
const COPY_STATE = `${DATA}/copy-${cfg.mode}.json`;
if (existsSync(COPY_STATE)) { const { config: _c, ...j } = JSON.parse(readFileSync(COPY_STATE, "utf8")); copy.restore(j as any); } // rules come from the agent file
const saveCopy = () => writeFileSync(COPY_STATE, JSON.stringify(copy.toJSON()));
copy.onEvent = (e) => { if (e.type !== "skipped") console.log("[copy]", e.type, JSON.stringify(e).slice(0, 200)); saveCopy(); };
// Real money never starts by itself: on a fresh mainnet install both stay stopped until "start" in the app.
if (cfg.mode === "mainnet") {
  if (!existsSync(STATE)) engine.enabled = false;
  if (!existsSync(COPY_STATE)) copy.enabled = false;
}

const COMPARE = `${DATA}/compare.json`;
let compareSince = existsSync(COMPARE) ? JSON.parse(readFileSync(COMPARE, "utf8")).since : Date.now();
writeFileSync(COMPARE, JSON.stringify({ since: compareSince }));

const onTraderTrade = (t: import("./types.ts").TraderTrade, sig: string) => {
  stats.record(t, sig);
  if (t.side === "buy") {
    const m = recentBuys.get(t.mint) ?? new Map<string, number>();
    m.set(t.wallet, Date.now()); recentBuys.set(t.mint, m);
    if (recentBuys.size > 2000) recentBuys.delete(recentBuys.keys().next().value!);
  }
  activity.record(t.wallet, t.ts, sig);
  samples.add(t.mint, t.ts, t.priceSol);
  lastSeen[t.wallet] = Math.max(lastSeen[t.wallet] ?? 0, t.ts);
  // a listed trader buying is one of the agent's signals; the agent still decides on its own
  copy.onTraderTrade(t).catch((e) => console.error("[copy]", e));
  if (t.side === "buy") engine.consider({ mint: t.mint, source: "smart", wallet: t.wallet, ts: Date.now() }).catch((e) => console.error("[agent]", e));
};
watcher.onTrade = onTraderTrade;
stream.onTrade = onTraderTrade;

function rerank() {
  const top = rankTraders(stats.stats(), cfg.topN);
  // until we have enough history, fall back to the candidate order
  ranking = top.length >= cfg.topN ? top : [...top, ...candidates.filter((c) => !top.includes(c))].slice(0, cfg.topN);
  copy.setRanking(candidates); // copy-all follows every listed wallet, whatever the ranking
  console.log("[rank]", ranking.join(", "));
}

async function main() {
  console.log(`[boot] mode=${cfg.mode} bot wallet=${bot.publicKey.toBase58()} ai=${ai.label}`);
  if (!candidates.length) console.warn("[boot] candidates.json is empty: add trader wallets to copy");
  rerank(); // candidate order until the backfill has run
  setInterval(rerank, 60 * 60 * 1000);

  // Copies follow their trader out even when the sell went through a route we did not parse:
  // once we have seen the trader holding the token, a zero balance means they sold.
  setInterval(async () => {
    for (const p of copy.openPositions) {
      try {
        const r = await conn.getParsedTokenAccountsByOwner(new PublicKey(p.trader), { mint: new PublicKey(p.mint) });
        const bal = r.value.reduce((s, a) => s + ((a.account.data as any).parsed?.info?.tokenAmount?.uiAmount ?? 0), 0);
        if (bal > 1) copy.markTraderHolding(p.mint);
        else if (p.traderSeenHolding) await copy.traderExited(p.mint, Date.now());
      } catch (e) { console.error("[exit-check]", (e as Error).message); }
    }
  }, 60_000); // fallback only: the trader's sells normally arrive through the stream

  // Agent scanners: new pump.fun tokens with early momentum, and trending (boosted) tokens.
  if (env.AGENT_SCAN !== "0") {
    setInterval(async () => {
      const due = scanner.due();
      if (!due.length || engine.blocked()) return;
      try {
        const px: Record<string, number> = {};
        for (let i = 0; i < due.length; i += 100) Object.assign(px, await bondingCurvePrices(conn, due.slice(i, i + 100)));
        for (const c of scanner.evaluate(px, cfg.agentMinMomentumPct)) await engine.consider(c);
      } catch (e) { console.error("[scan]", (e as Error).message); }
    }, 20_000);
    setInterval(async () => {
      if (engine.blocked()) return;
      for (const m of (await trendingTokens()).slice(0, 10)) await engine.consider({ mint: m, source: "trending", ts: Date.now() }).catch(() => false);
    }, 60_000);
  }

  // stop-loss / take-profit loop (our positions every 5s; the traders' own open trades, display only, every 30s)
  let tick = 0;
  setInterval(async () => {
    const lots = tick++ % 6 === 0 ? stats.openLots().slice(0, 30).map((l) => l.mint) : [];
    const mints = [...new Set([...engine.openPositions.map((p) => p.mint), ...copy.openPositions.map((p) => p.mint), ...lots])];
    if (!mints.length) return;
    try {
      const px = await tokenPricesSol(conn, mints);
      for (const [m, p] of Object.entries(px)) { samples.add(m, Date.now(), p); traderPx.set(m, p); await engine.onPrice(m, p, Date.now()); await copy.onPrice(m, p, Date.now()); }
      await engine.checkTimeouts(Date.now(), px);
      await engine.retryExits(Date.now(), px); await copy.retryExits(Date.now(), px);
    } catch (e) { console.error("[prices]", (e as Error).message); }
  }, 5000);

  startApi(Number(env.PORT ?? 8787), env.API_TOKEN ?? "", {
    "GET /api/state": () => ({ ...engine.state, copy: copy.state, ranking, lastSeen, watching: stream.connected, scanner: { connected: stream.connected, seen: scanner.seenCount } }),
    "GET /api/names": () => names,
    "GET /api/checks": () => ({ aiAvailable: ai.enabled, model: ai.label, aiError: ai.lastError, checks: engine.checks.slice(0, 50) }),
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
    // Real traders vs our AI agent, all from the same start time.
    "GET /api/compare": () => {
      const st = engine.state;
      return {
        since: compareSince, mode: cfg.mode, entryEur: cfg.entryEur,
        traders: traderSummary(stats.closedTrades, compareSince, cfg.entryEur),
        ai: { ...summarize(engine.history, st.openPositions, compareSince), paused: st.paused, enabled: st.enabled },
        aiModel: ai.enabled && cfg.aiReview ? ai.label : null,
      };
    },
    "POST /api/compare/reset": () => { compareSince = Date.now(); writeFileSync(COMPARE, JSON.stringify({ since: compareSince })); return { since: compareSince }; },
    // Trades the traders have open right now, with live P/L scaled to our entry size.
    "GET /api/trader-open": () => stats.openLots().slice(0, 30).map((l) => {
      const now = traderPx.get(l.mint) ?? null;
      const ratio = now ? (l.tokens * now) / l.costSol - 1 : null;
      const chk = engine.checks.find((c) => c.mint === l.mint);
      return {
        wallet: l.wallet, mint: l.mint, openedAt: l.openedAt, buys: l.buys, entryPriceSol: l.costSol / l.tokens, priceSol: now,
        pnlPct: ratio === null ? null : ratio * 100, pnlEur: ratio === null ? null : ratio * cfg.entryEur,
        symbol: chk?.info?.symbol ?? null, copied: engine.openPositions.some((p) => p.mint === l.mint) || copy.openPositions.some((p) => p.mint === l.mint),
      };
    }),
    "GET /api/history": () => [...engine.history, ...copy.history].sort((a, b) => a.closedAt - b.closedAt).slice(-200).reverse(),
    "GET /api/events": () => engine.events.slice(-200).reverse(),
    "GET /api/traders": () => stats.stats().sort((a, b) => b.realizedPnlSol7d - a.realizedPnlSol7d),
    "GET /api/wallet": async () => ({
      address: bot.publicKey.toBase58(), owner: owner?.toBase58() ?? null, mode: cfg.mode,
      balanceSol: (await conn.getBalance(bot.publicKey)) / LAMPORTS_PER_SOL, solEur: await solEur.solEur(), solUsd: await solEur.solUsd?.(),
    }),
    // Each trader over the last 7 days: their own results (scaled to our entry) and what copying them made us.
    "GET /api/trader-week": () => {
      const week = stats.week(), now = Date.now();
      return candidates.map((w) => {
        const own = week[w] ?? { trades: 0, wins: 0, losses: 0, won: 0, lost: 0 };
        const ours = copy.history.filter((t) => t.trader === w && now - t.closedAt <= 7 * 24 * 3600_000);
        const won = ours.filter((t) => t.pnlEur > 0), lost = ours.filter((t) => t.pnlEur <= 0);
        return {
          wallet: w, copying: !copy.muted.has(w),
          own: { trades: own.trades, wins: own.wins, losses: own.losses, wonEur: own.won * cfg.entryEur, lostEur: own.lost * cfg.entryEur, netEur: (own.won + own.lost) * cfg.entryEur },
          ours: { trades: ours.length, wins: won.length, losses: lost.length, wonEur: won.reduce((s, t) => s + t.pnlEur, 0), lostEur: lost.reduce((s, t) => s + t.pnlEur, 0), netEur: ours.reduce((s, t) => s + t.pnlEur, 0) },
        };
      });
    },
    "POST /api/trader-toggle": (b) => {
      const w = String(b.wallet ?? "");
      if (!candidates.includes(w)) throw new Error("unknown trader");
      if (b.on) copy.muted.delete(w); else copy.muted.add(w);
      saveCopy(); return { wallet: w, copying: !copy.muted.has(w) };
    },
    "POST /api/copy/start": () => { copy.enabled = true; saveCopy(); return copy.state; },
    "POST /api/copy/stop": () => { copy.enabled = false; saveCopy(); return copy.state; },
    "POST /api/start": () => { engine.enabled = true; engine.tradesTaken = 0; save(); return engine.state; },
    "POST /api/stop": () => { engine.enabled = false; save(); return engine.state; },
    "POST /api/config": (b) => {
      const allowed = ["entryEur", "stopLossPct", "takeProfitPct", "maxOpenPositions", "dailyLossLimitEur", "maxConsecutiveLosses", "idleSwitchSeconds", "minSafetyScore", "minBuzzScore", "aiReview", "maxHoldMinutes", "tradeLimit", "agentTakeProfitPct", "agentStopLossPct", "agentMaxHoldMinutes", "agentMinMomentumPct", "agentScreensPerMin", "copyMaxOpenPositions"] as const;
      const patch: Partial<Config> = {};
      for (const k of allowed) if (k in b) (patch as any)[k] = b[k] === null ? null : Number(b[k]);
      if (patch.takeProfitPct === 0) patch.takeProfitPct = null; // 0 in the app = off
      engine.updateConfig(patch); save(); return engine.state;
    },
    "POST /api/close-all": async () => {
      const px = await tokenPricesSol(conn, [...engine.openPositions, ...copy.openPositions].map((p) => p.mint));
      await engine.closeAll(Date.now(), px); await copy.closeAll(Date.now(), px); return engine.state;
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

  stream.setWallets(candidates);
  stream.start();

  // History and live watching start after the app is up: with many wallets the backfill takes minutes.
  (async () => {
    // Backfill costs thousands of RPC calls: only for wallets we have no saved history for (or after a long outage).
    const stale = Date.now() - statsSavedAt > 6 * 3600_000;
    const known = new Set(stats.closedTrades.keys());
    if (env.SKIP_BACKFILL !== "1") {
      for (const w of candidates.filter((c) => stale || !known.has(c))) {
        try { for (const { t, sig } of await historyWatcher.backfill(w, Number(env.BACKFILL_TXS ?? 200))) { stats.record(t, sig); activity.record(t.wallet, t.ts, sig); } }
        catch (e) {
          const m = (e as Error).message;
          console.error("[backfill]", w, m);
          if (/max usage|monthly|quota/i.test(m)) { console.error("[backfill] RPC limit reached: skipping history, live trading data still comes from the stream"); break; }
        }
      }
    }
    rerank();
    if (env.WATCH_VIA === "rpc") await watcher.setWallets(candidates);
  })().catch((e) => console.error("[boot]", e));
}

main().catch((e) => { console.error(e); process.exit(1); });
