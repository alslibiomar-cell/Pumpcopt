import { Connection, PublicKey } from "@solana/web3.js";
import Anthropic from "@anthropic-ai/sdk";

/**
 * "AI trader" checks run before copying a buy:
 *  1. safety  — is the token itself safe? (on-chain: authorities, holder concentration)
 *  2. buzz    — is it being promoted / talked about right now? (pump.fun page, DexScreener)
 *  3. review  — optional Claude verdict on all of the above (needs ANTHROPIC_API_KEY)
 */
export interface CheckReport {
  mint: string; trader: string; at: number;
  safety: number | null; buzz: number | null;
  safetyNotes: string[]; buzzNotes: string[];
  ai?: { verdict: "copy" | "skip"; reason: string } | null;
  decision: "copy" | "skip"; why: string;
  info: Record<string, unknown>;
}

const withTimeout = <T>(p: Promise<T>, ms: number, what: string) =>
  Promise.race([p, new Promise<T>((_, rej) => setTimeout(() => rej(new Error(`${what} timeout`)), ms))]);

const getJson = async (url: string, ms = 2000) => {
  const r = await withTimeout(fetch(url, { headers: { Accept: "application/json" } }), ms, url);
  if (!r.ok) throw new Error(`${r.status}`);
  return r.json() as Promise<any>;
};

/** 1. Token safety, 0..100. Throws only if the token itself can't be read. */
export async function safetyCheck(conn: Connection, mint: string) {
  const notes: string[] = []; const info: Record<string, unknown> = {};
  let score = 100;
  const pk = new PublicKey(mint);
  const acc: any = await withTimeout(conn.getParsedAccountInfo(pk), 2500, "mint info");
  const m = acc?.value?.data?.parsed?.info;
  if (!m) throw new Error("token not found");
  info.mintAuthority = m.mintAuthority ?? null; info.freezeAuthority = m.freezeAuthority ?? null;
  if (m.mintAuthority) { score -= 50; notes.push("صاحب العملة يستطيع طباعة كمية جديدة (mint authority)"); }
  else notes.push("✓ لا يمكن طباعة كمية جديدة");
  if (m.freezeAuthority) { score -= 50; notes.push("صاحب العملة يستطيع تجميد محفظتك (freeze authority)"); }
  else notes.push("✓ لا يمكن تجميد المحافظ");

  const supply = Number(m.supply) / 10 ** m.decimals;
  const largest = await withTimeout(conn.getTokenLargestAccounts(pk), 2500, "holders");
  const top = largest.value.slice(0, 20);
  const owners = await withTimeout(conn.getMultipleParsedAccounts(top.map((a) => a.address)), 2500, "owners");
  // exclude program-owned accounts (pump.fun bonding curve, AMM pools): their owner is a PDA, not a wallet
  const holders = top
    .map((a, i) => ({ amount: a.uiAmount ?? 0, owner: (owners.value[i]?.data as any)?.parsed?.info?.owner as string | undefined }))
    .filter((h) => h.owner && PublicKey.isOnCurve(new PublicKey(h.owner).toBytes()));
  const pct = (x: number) => (supply > 0 ? (x / supply) * 100 : 0);
  const topOne = pct(holders[0]?.amount ?? 0);
  const top10 = pct(holders.slice(0, 10).reduce((s, h) => s + h.amount, 0));
  info.topHolderPct = +topOne.toFixed(2); info.top10Pct = +top10.toFixed(2);
  if (topOne > 20) { score -= 40; notes.push(`أكبر محفظة تملك ${topOne.toFixed(1)}% (خطر بيع جماعي)`); }
  else if (topOne > 10) { score -= 20; notes.push(`أكبر محفظة تملك ${topOne.toFixed(1)}%`); }
  else notes.push(`✓ أكبر محفظة تملك ${topOne.toFixed(1)}% فقط`);
  if (top10 > 50) { score -= 40; notes.push(`أكبر 10 محافظ تملك ${top10.toFixed(0)}%`); }
  else if (top10 > 30) { score -= 20; notes.push(`أكبر 10 محافظ تملك ${top10.toFixed(0)}%`); }
  else notes.push(`✓ أكبر 10 محافظ تملك ${top10.toFixed(0)}%`);
  return { score: Math.max(0, score), notes, info };
}

/** 2. Buzz right now, 0..100. Sources that fail are skipped, not counted against the token. */
export async function buzzCheck(mint: string) {
  const notes: string[] = []; const info: Record<string, unknown> = {};
  let score = 0, sources = 0;
  const [pf, ds] = await Promise.allSettled([
    getJson(`https://frontend-api-v3.pump.fun/coins/${mint}`),
    getJson(`https://api.dexscreener.com/latest/dex/tokens/${mint}`),
  ]);
  if (pf.status === "fulfilled" && pf.value) {
    sources++;
    const c = pf.value;
    info.name = c.name; info.symbol = c.symbol; info.replies = c.reply_count; info.usdMarketCap = c.usd_market_cap;
    info.createdAt = c.created_timestamp;
    if (c.twitter) { score += 25; notes.push("✓ له حساب X (تويتر)"); }
    if (c.telegram) { score += 15; notes.push("✓ له قناة تيليجرام"); }
    if (c.website) { score += 10; notes.push("✓ له موقع"); }
    if ((c.reply_count ?? 0) >= 20) { score += 10; notes.push(`✓ ${c.reply_count} تعليق على pump.fun`); }
    else notes.push(`تعليقات قليلة على pump.fun (${c.reply_count ?? 0})`);
    if (!c.twitter && !c.telegram && !c.website) notes.push("لا توجد أي روابط تواصل");
  }
  if (ds.status === "fulfilled" && ds.value) {
    sources++;
    const p = (ds.value.pairs ?? [])[0];
    if (p) {
      const boosts = p.boosts?.active ?? 0;
      info.dexBoosts = boosts; info.m5 = p.txns?.m5; info.volumeM5 = p.volume?.m5;
      if (boosts > 0) { score += 20; notes.push(`✓ مُعلن عنه الآن على DexScreener (${boosts} boost)`); }
      if (p.info?.imageUrl || p.info?.header) { score += 10; notes.push("✓ صفحة DexScreener مدفوعة"); }
      const b = p.txns?.m5?.buys ?? 0, s = p.txns?.m5?.sells ?? 0;
      if (b > s * 1.2 && b >= 10) { score += 10; notes.push(`✓ ضغط شراء آخر 5 دقائق (${b} شراء / ${s} بيع)`); }
      else notes.push(`آخر 5 دقائق: ${b} شراء / ${s} بيع`);
    } else notes.push("غير موجود على DexScreener بعد");
  }
  if (!sources) return { score: null as number | null, notes: ["تعذر الوصول لمصادر الانتشار"], info };
  return { score: Math.min(100, score), notes, info };
}

/** 3. Optional Claude review. Returns null when no key, on timeout, or on error. */
export class AiReviewer {
  private client: Anthropic | null;
  model: string;
  constructor(apiKey = process.env.ANTHROPIC_API_KEY, model = process.env.AI_MODEL || "claude-opus-5-5") {
    this.client = apiKey ? new Anthropic({ apiKey, maxRetries: 0, timeout: 8000 }) : null;
    this.model = model;
  }
  get enabled() { return !!this.client; }

  async review(data: object): Promise<{ verdict: "copy" | "skip"; reason: string } | null> {
    if (!this.client) return null;
    try {
      const res = await this.client.beta.messages.create({
        model: this.model,
        max_tokens: 1024,
        betas: ["server-side-fallback-2026-07-01"],
        fallbacks: "default",
        system:
          "You screen pump.fun memecoin buys for a copy-trading bot that risks a fixed 50 EUR per trade. " +
          "Given on-chain safety data and social/promotion signals, decide whether copying this buy is reasonable. " +
          "Skip likely rugs, honeypots, heavy holder concentration, or tokens with no real promotion. " +
          "Reply with a verdict and one short reason in Arabic (max 20 words).",
        messages: [{ role: "user", content: JSON.stringify(data) }],
        output_config: {
          effort: "low",
          format: {
            type: "json_schema",
            schema: {
              type: "object",
              properties: { verdict: { type: "string", enum: ["copy", "skip"] }, reason: { type: "string" } },
              required: ["verdict", "reason"],
              additionalProperties: false,
            },
          },
        },
      });
      if (res.stop_reason === "refusal") return null;
      const text = res.content.find((b) => b.type === "text");
      if (!text || text.type !== "text") return null;
      const out = JSON.parse(text.text);
      return out.verdict === "copy" || out.verdict === "skip" ? out : null;
    } catch (e) {
      console.error("[ai]", (e as Error).message);
      return null;
    }
  }
}

export interface Gates { minSafetyScore: number; minBuzzScore: number; aiReview: number }

/** Runs all checks and decides. Safety must be readable; buzz/AI failures never block on their own. */
export async function screenToken(conn: Connection, ai: AiReviewer, mint: string, trader: string, g: Gates): Promise<CheckReport> {
  const [s, b] = await Promise.allSettled([safetyCheck(conn, mint), buzzCheck(mint)]);
  const safety = s.status === "fulfilled" ? s.value : null;
  const buzz = b.status === "fulfilled" ? b.value : { score: null, notes: ["تعذر فحص الانتشار"], info: {} };
  const r: CheckReport = {
    mint, trader, at: Date.now(),
    safety: safety?.score ?? null, buzz: buzz.score,
    safetyNotes: safety?.notes ?? [`تعذر فحص الأمان: ${(s as PromiseRejectedResult).reason?.message ?? ""}`],
    buzzNotes: buzz.notes, info: { ...(safety?.info ?? {}), ...buzz.info },
    decision: "copy", why: "",
  };
  if (g.minSafetyScore > 0 && (r.safety === null || r.safety < g.minSafetyScore)) {
    r.decision = "skip"; r.why = r.safety === null ? "تعذر التأكد من أمان العملة" : `الأمان ${r.safety}/100 أقل من ${g.minSafetyScore}`;
    return r;
  }
  if (g.minBuzzScore > 0 && r.buzz !== null && r.buzz < g.minBuzzScore) {
    r.decision = "skip"; r.why = `الانتشار ${r.buzz}/100 أقل من ${g.minBuzzScore}`;
    return r;
  }
  if (g.aiReview && ai.enabled) {
    r.ai = await ai.review({ mint, safety: r.safety, buzz: r.buzz, safetyNotes: r.safetyNotes, buzzNotes: r.buzzNotes, info: r.info });
    if (r.ai?.verdict === "skip") { r.decision = "skip"; r.why = `Claude: ${r.ai.reason}`; return r; }
  }
  r.why = r.ai ? `Claude: ${r.ai.reason}` : "اجتاز الفحوصات";
  return r;
}
