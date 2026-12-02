import { Connection, PublicKey } from "@solana/web3.js";
import Anthropic from "@anthropic-ai/sdk";

/**
 * "AI trader" checks run before copying a buy:
 *  1. safety  — is the token itself safe? (on-chain: authorities, holder concentration)
 *  2. buzz    — is it being promoted / talked about right now? (pump.fun page, DexScreener)
 *  3. review  — optional AI verdict (Gemini free for testing, or Claude)
 */
export interface CheckReport {
  mint: string; trader: string; at: number;
  safety: number | null; buzz: number | null;
  safetyNotes: string[]; buzzNotes: string[];
  ai?: { verdict: "copy" | "skip"; reason: string } | null;
  seen?: number; // how many buys of this token were screened (shown once)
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

const METAPLEX = new PublicKey("metaqbxxUerdq28cj1RbAWkYQm3ybzjb6a8bt518x1s");
const ipfs = (u: string) => u.startsWith("ipfs://") ? `https://ipfs.io/ipfs/${u.slice(7)}` : u;

/** Decode name/symbol/uri from a Metaplex metadata account (borsh strings after key + 2 pubkeys). */
export function decodeMetaplex(data: Uint8Array) {
  const v = new DataView(data.buffer, data.byteOffset, data.byteLength);
  let o = 1 + 32 + 32;
  const str = () => { const n = v.getUint32(o, true); o += 4; const t = new TextDecoder().decode(data.subarray(o, o + n)); o += n; return t.replace(/\0+$/g, "").trim(); };
  return { name: str(), symbol: str(), uri: str() };
}

/**
 * The token's own metadata (what the creator filled in on pump.fun): name, symbol and the JSON at its URI,
 * which holds the X / Telegram / website links. Read from the chain, so it works seconds after launch.
 */
export async function tokenMetadata(conn: Connection, mint: string) {
  const pk = new PublicKey(mint);
  let meta: { name: string; symbol: string; uri: string } | null = null;
  const [pda] = PublicKey.findProgramAddressSync([Buffer.from("metadata"), METAPLEX.toBuffer(), pk.toBuffer()], METAPLEX);
  const acc = await withTimeout(conn.getAccountInfo(pda), 2500, "metadata");
  if (acc) meta = decodeMetaplex(acc.data);
  else { // Token-2022 tokens keep metadata in the mint itself
    const m: any = await withTimeout(conn.getParsedAccountInfo(pk), 2500, "mint");
    const ext = (m?.value?.data?.parsed?.info?.extensions ?? []).find((e: any) => e.extension === "tokenMetadata")?.state;
    if (ext) meta = { name: ext.name, symbol: ext.symbol, uri: ext.uri };
  }
  if (!meta) return null;
  let json: any = {};
  if (meta.uri) { try { json = await getJson(ipfs(meta.uri), 3000); } catch { /* links unknown */ } }
  return { name: meta.name, symbol: meta.symbol, twitter: json.twitter, telegram: json.telegram, website: json.website, hasJson: !!meta.uri && Object.keys(json).length > 0 };
}

/**
 * 2. Buzz right now, 0..100. Works for brand-new tokens: social links come from the token's own metadata,
 * and other wallets on your list buying the same token ("smart money") count as a strong signal.
 * Sources that fail are skipped, not counted against the token.
 */
export async function buzzCheck(mint: string, opts: { conn?: Connection; smartBuyers?: string[] } = {}) {
  const notes: string[] = []; const info: Record<string, unknown> = {};
  let score = 0, sources = 0;
  const [pf, ds, md] = await Promise.allSettled([
    getJson(`https://frontend-api-v3.pump.fun/coins/${mint}`),
    getJson(`https://api.dexscreener.com/latest/dex/tokens/${mint}`),
    opts.conn ? tokenMetadata(opts.conn, mint) : Promise.resolve(null),
  ]);
  const c = pf.status === "fulfilled" && pf.value ? pf.value : null;
  const m = md.status === "fulfilled" ? md.value : null;
  if (c || m) {
    sources++;
    info.name = c?.name ?? m?.name; info.symbol = c?.symbol ?? m?.symbol;
    const tw = c?.twitter || m?.twitter, tg = c?.telegram || m?.telegram, web = c?.website || m?.website;
    if (tw) { score += 25; notes.push("✓ له حساب X (تويتر)"); }
    if (tg) { score += 15; notes.push("✓ له قناة تيليجرام"); }
    if (web) { score += 10; notes.push("✓ له موقع"); }
    if (!tw && !tg && !web) notes.push(m && !m.hasJson && !c ? "تعذر قراءة روابط العملة" : "لا توجد أي روابط تواصل");
    if (c) {
      info.replies = c.reply_count; info.usdMarketCap = c.usd_market_cap; info.createdAt = c.created_timestamp;
      if ((c.reply_count ?? 0) >= 20) { score += 10; notes.push(`✓ ${c.reply_count} تعليق على pump.fun`); }
    }
  }
  const smart = opts.smartBuyers ?? [];
  if (smart.length) {
    sources++;
    score += Math.min(40, 20 * smart.length);
    notes.push(`✓ ${smart.length} من متداوليك الآخرين اشتروها أيضاً`);
    info.smartBuyers = smart;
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
    } else notes.push("غير موجود على DexScreener بعد (طبيعي للعملات الجديدة)");
  }
  if (!sources) return { score: null as number | null, notes: ["تعذر الوصول لمصادر الانتشار"], info };
  return { score: Math.min(100, score), notes, info };
}

const REVIEW_PROMPT =
  "You screen pump.fun memecoin buys for a copy-trading bot that risks a fixed 50 EUR per trade. " +
  "Given on-chain safety data and social/promotion signals, decide whether copying this buy is reasonable. " +
  "Skip likely rugs, honeypots, heavy holder concentration, or tokens with no real promotion. " +
  "Reply with a verdict and one short reason in Arabic (max 20 words).";
type Verdict = { verdict: "copy" | "skip"; reason: string };
const valid = (o: any): Verdict | null => (o && (o.verdict === "copy" || o.verdict === "skip") ? { verdict: o.verdict, reason: String(o.reason ?? "") } : null);

/**
 * 3. Optional AI review. Providers:
 *  - "gemini": Google Gemini, free tier for testing (GEMINI_API_KEY)
 *  - "claude": Anthropic Claude, paid (ANTHROPIC_API_KEY)
 * Picked by AI_PROVIDER, else whichever key is set (Claude first). Returns null when off, on timeout or on error.
 */
export class AiReviewer {
  private client: Anthropic | null = null;
  private geminiKey = "";
  provider: "claude" | "gemini" | "off" = "off";
  model = "";
  constructor(env: Record<string, string | undefined> = process.env) {
    const want = env.AI_PROVIDER?.toLowerCase();
    if ((want === "claude" || !want) && env.ANTHROPIC_API_KEY) {
      this.provider = "claude";
      this.model = env.AI_MODEL || "claude-opus-5-5";
      this.client = new Anthropic({ apiKey: env.ANTHROPIC_API_KEY, maxRetries: 0, timeout: 8000 });
    } else if ((want === "gemini" || !want) && env.GEMINI_API_KEY) {
      this.provider = "gemini";
      this.model = env.GEMINI_MODEL || "gemini-flash-latest";
      this.geminiKey = env.GEMINI_API_KEY;
    }
  }
  get enabled() { return this.provider !== "off"; }
  get label() { return this.provider === "off" ? "off" : `${this.provider === "claude" ? "Claude" : "Gemini (مجاني)"} · ${this.model}`; }

  /** Calls per minute we allow ourselves (Gemini's free tier is about 10). */
  maxPerMin = Number(process.env.AI_MAX_PER_MIN ?? 8);
  private calls: number[] = [];
  private pauseUntil = 0;
  lastError: string | null = null;

  async review(data: object): Promise<Verdict | null> {
    const now = Date.now();
    if (now < this.pauseUntil) return null; // quota hit: rest, the other checks still run
    this.calls = this.calls.filter((t) => now - t < 60_000);
    if (this.calls.length >= this.maxPerMin) return null;
    this.calls.push(now);
    try {
      if (this.provider === "claude") return await this.claude(data);
      if (this.provider === "gemini") return await this.gemini(data);
    } catch (e) {
      const msg = (e as Error).message.replace(/\s+/g, " ").slice(0, 300);
      this.lastError = msg;
      if (/\b429\b|RESOURCE_EXHAUSTED|rate/i.test(msg)) {
        const wait = Number(/retry in ([\d.]+)s/i.exec(msg)?.[1] ?? /"retryDelay": ?"(\d+)s"/.exec(msg)?.[1] ?? 60);
        this.pauseUntil = Date.now() + Math.min(Math.max(wait, 30), 3600) * 1000;
        console.error(`[ai:${this.provider}] quota reached, pausing AI for ${Math.round((this.pauseUntil - Date.now()) / 1000)}s`);
      } else console.error(`[ai:${this.provider}]`, msg);
    }
    return null;
  }

  private async claude(data: object): Promise<Verdict | null> {
    const res = await this.client!.beta.messages.create({
      model: this.model,
      max_tokens: 1024,
      betas: ["server-side-fallback-2026-07-01"],
      fallbacks: "default",
      system: REVIEW_PROMPT,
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
    return text && text.type === "text" ? valid(JSON.parse(text.text)) : null;
  }

  /** Lighter model tried when the main one is overloaded (503). */
  fallbackModel = process.env.GEMINI_FALLBACK_MODEL || "gemini-flash-lite-latest";

  private async gemini(data: object): Promise<Verdict | null> {
    try { return await this.geminiCall(this.model, data); }
    catch (e) {
      if (!/gemini (500|503)\b/.test((e as Error).message) || this.fallbackModel === this.model) throw e;
      await new Promise((res) => setTimeout(res, 1500)); // overloaded: short pause, then the lighter model
      return await this.geminiCall(this.fallbackModel, data);
    }
  }

  private async geminiCall(model: string, data: object): Promise<Verdict | null> {
    const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`;
    const r = await withTimeout(fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-goog-api-key": this.geminiKey },
      body: JSON.stringify({
        systemInstruction: { parts: [{ text: REVIEW_PROMPT }] },
        contents: [{ role: "user", parts: [{ text: JSON.stringify(data) }] }],
        generationConfig: {
          responseMimeType: "application/json",
          responseSchema: {
            type: "OBJECT",
            properties: { verdict: { type: "STRING", enum: ["copy", "skip"] }, reason: { type: "STRING" } },
            required: ["verdict", "reason"],
          },
        },
      }),
    }), 8000, "gemini");
    if (!r.ok) {
      const body = await r.text();
      let why = body.slice(0, 300);
      try { const e = JSON.parse(body).error; why = `${e.status ?? ""} ${e.message ?? ""}`; } catch { /* not JSON */ }
      throw new Error(`gemini ${r.status}: ${why}`);
    }
    const j: any = await r.json();
    const text = j?.candidates?.[0]?.content?.parts?.map((p: any) => p.text ?? "").join("") ?? "";
    return text ? valid(JSON.parse(text)) : null;
  }
}

export interface Gates { minSafetyScore: number; minBuzzScore: number; aiReview: number }

/** Runs all checks and decides. Safety must be readable; buzz/AI failures never block on their own. */
export async function screenToken(conn: Connection, ai: AiReviewer, mint: string, trader: string, g: Gates, smartBuyers: string[] = []): Promise<CheckReport> {
  const [s, b] = await Promise.allSettled([safetyCheck(conn, mint), buzzCheck(mint, { conn, smartBuyers })]);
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
    if (r.ai?.verdict === "skip") { r.decision = "skip"; r.why = `AI: ${r.ai.reason}`; return r; }
  }
  if (g.aiReview && ai.enabled && !r.ai) { r.decision = "skip"; r.why = "الذكاء الاصطناعي غير متاح الآن، لم نشترِ بدونه"; return r; }
  r.why = r.ai ? `AI: ${r.ai.reason}` : "اجتاز الفحوصات";
  return r;
}
