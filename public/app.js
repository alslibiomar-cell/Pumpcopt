// PumpCopy web app. Talks to the same server it is served from. Holds no private keys.
const $ = (id) => document.getElementById(id);
const S = { token: localStorage.getItem("token") || "", names: {}, state: null, wallet: null, fundEur: 200 };

const B58 = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
const b58enc = (bytes) => {
  const d = [];
  for (const b of bytes) { let c = b; for (let j = 0; j < d.length; j++) { c += d[j] << 8; d[j] = c % 58; c = (c / 58) | 0; } while (c) { d.push(c % 58); c = (c / 58) | 0; } }
  let s = ""; for (const b of bytes) { if (b) break; s += "1"; }
  for (let i = d.length - 1; i >= 0; i--) s += B58[d[i]];
  return s;
};
const b58dec = (s) => {
  const b = []; for (const ch of s) { let c = B58.indexOf(ch); if (c < 0) throw new Error("bad b58"); for (let j = 0; j < b.length; j++) { c += b[j] * 58; b[j] = c & 255; c >>= 8; } while (c) { b.push(c & 255); c >>= 8; } }
  for (const ch of s) { if (ch !== "1") break; b.push(0); } return new Uint8Array(b.reverse());
};

const ago = (ms) => {
  if (!ms) return "لم يتداول منذ بدء المراقبة";
  const m = Math.round((Date.now() - ms) / 60000);
  return m < 1 ? "تداول الآن" : m < 60 ? `آخر صفقة قبل ${m} دقيقة` : `آخر صفقة قبل ${Math.round(m / 60)} ساعة`;
};
const short = (w) => (w && w.length > 10 ? `${w.slice(0, 4)}…${w.slice(-4)}` : w || "—");
const label = (w) => S.names[w] || short(w);
const eur = (v) => `\u2066${v >= 0 ? "+" : ""}${v.toFixed(2)} €\u2069`;
const cls = (v) => (v >= 0 ? "pos" : "neg");
const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
function toast(msg) { const t = $("toast"); t.textContent = msg; t.classList.remove("hidden"); clearTimeout(toast.t); toast.t = setTimeout(() => t.classList.add("hidden"), 3500); }

async function api(method, path, body) {
  const r = await fetch(path, { method, headers: { Authorization: `Bearer ${S.token}`, "Content-Type": "application/json" }, body: body ? JSON.stringify(body) : undefined });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(r.status === 401 ? "رمز الدخول غير صحيح" : j.error || `HTTP ${r.status}`);
  return j;
}

// ---------- navigation ----------
function show() {
  const v = (location.hash || "#home").slice(1).split("?")[0];
  for (const s of document.querySelectorAll("section")) s.classList.toggle("hidden", s.id !== `v-${v}`);
  for (const a of document.querySelectorAll("nav a")) a.classList.toggle("on", a.getAttribute("href") === `#${v}`);
  refresh(v);
}
addEventListener("hashchange", show);

// ---------- views ----------
const reasons = { trader_sold: "باع المتداول", trader_exited: "خرج المتداول", stop_loss: "وقف خسارة", take_profit: "جني ربح", max_hold: "انتهت المدة القصوى", manual: "يدوي" };

function posRow(p) {
    const usd = p.solUsdAtEntry || 0, has = p.pnlEurNow != null;
    const pct = has ? `\u2066${p.pnlPctNow >= 0 ? "+" : ""}${p.pnlPctNow.toFixed(1)}%\u2069` : "";
    return `<div class="tap" data-open="${p.id}" style="padding:10px 0;border-bottom:1px solid var(--line)">
      <div class="row" style="border:0;padding:0"><b>${esc(short(p.mint))}</b>
        <b class="${has ? cls(p.pnlEurNow) : "muted"}" style="font-size:18px">${has ? `${p.pnlEurNow >= 0 ? "▲" : "▼"} ${eur(p.pnlEurNow)}` : "—"}</b></div>
      <div class="row" style="border:0;padding:2px 0"><span class="muted">${esc(srcTxt(p))} · ${hm(p.openedAt)}</span>
        <span class="${has ? cls(p.pnlEurNow) : "muted"}">${has ? (p.pnlEurNow >= 0 ? "ربح " : "خسارة ") + pct : "بانتظار السعر"}</span></div>
      <div class="row" style="border:0;padding:0"><span class="muted">الدخول ${usd ? fmtP(p.entryPriceSol * usd) : p.entryPriceSol.toPrecision(3) + " SOL"} · الآن ${p.lastPriceSol ? (usd ? fmtP(p.lastPriceSol * usd) : p.lastPriceSol.toPrecision(3) + " SOL") : "—"}</span>
        <span class="muted">${p.costEur.toFixed(0)} € · الشارت ←</span></div></div>`;
}

function renderHome() {
  const s = S.state; if (!s) return;
  $("mode").textContent = s.config.mode === "mainnet" ? "أموال حقيقية" : "محاكاة";
  $("mode").className = `pill ${s.config.mode === "mainnet" ? "real" : "sim"}`;
  $("total").textContent = eur(s.totalPnlEur); $("total").className = `big ${cls(s.totalPnlEur)}`;
  $("day").textContent = eur(s.dayPnlEur); $("day").className = cls(s.dayPnlEur);
  const lim = s.config.tradeLimit || 0, done = lim && s.tradesTaken >= lim;
  $("status").textContent = s.paused ? "متوقف اليوم (حد الخسارة)" : !s.enabled ? "متوقف"
    : done ? `انتهت التجربة: ${lim} من ${lim} صفقات ✓` : lim ? `يعمل ✓ · صفقة ${s.tradesTaken} من ${lim}` : "يعمل ✓";
  $("active").textContent = s.blocked ? `⏸ ${s.blocked}` : `🔍 يبحث بنفسه عن فرص${s.scanner?.connected ? ` · شاهد ${s.scanner.seen} توكن جديد` : ""}`;
  $("scanned").innerHTML = (s.scanned || []).slice(0, 8).map((x) => `<div class="row"><span><bdi dir="ltr">${esc(short(x.mint))}</bdi> <span class="muted">· ${esc(srcTxt(x))}</span></span><span class="muted" style="font-size:12px;text-align:left">${esc(x.result)}</span></div>`).join("") || `<div class="muted">لم يفحص شيئاً بعد</div>`;
  $("toggle").textContent = s.enabled ? "إيقاف Claude" : "تشغيل Claude";
  $("toggle").className = s.enabled ? "danger" : "primary";
  $("closeAll").classList.toggle("hidden", !s.openPositions.length && !s.copy?.openPositions?.length);
  $("openTitle").textContent = `الصفقات المفتوحة (${s.openPositions.length} من ${s.config.maxOpenPositions})`;
  $("openPnl").textContent = s.openPositions.length ? eur(s.openPnlEur || 0) : "—";
  $("openPnl").className = s.openPositions.length ? cls(s.openPnlEur || 0) : "";
  $("open").innerHTML = s.openPositions.length ? s.openPositions.map(posRow).join("")
    : `<div class="muted">لا توجد صفقات مفتوحة</div>`;
  for (const r of $("open").querySelectorAll("[data-open]")) r.onclick = () => openTrade(s.openPositions.find((p) => p.id == r.dataset.open), "#home");
}

// Where an agent trade came from (old copy trades have no source: show the trader).
const srcTxt = (p) => p.source === "smart" ? `🧠 ${label(p.trader)} اشترى` : p.source === "new" ? "🚀 توكن جديد صاعد" : p.source === "trending" ? "🔥 توكن رائج" : `نسخ من ${label(p.trader)}`;
const hm = (t) => new Date(t).toLocaleTimeString("ar", { hour: "2-digit", minute: "2-digit" });
const dur = (ms) => { const m = Math.round(ms / 60000); return m < 60 ? `${m} دقيقة` : `${Math.floor(m / 60)} س ${m % 60} د`; };

const badge = (label, v) => v == null ? `<span class="badge">${label} —</span>`
  : `<span class="badge ${v >= 60 ? "b-good" : v >= 30 ? "b-mid" : "b-bad"}">${label} ${v}</span>`;

async function renderChecks() {
  const r = await api("GET", "/api/checks");
  $("aiStatus").textContent = r.aiAvailable ? `🤖 مراجعة الذكاء الاصطناعي مفعّلة: ${r.model}${r.aiError ? ` · آخر خطأ: ${r.aiError.slice(0, 120)}` : ""}` : "مراجعة الذكاء الاصطناعي غير مفعّلة (تحتاج مفتاح Gemini المجاني أو Claude). فحص الأمان والانتشار يعمل.";
  $("checks").innerHTML = r.checks.length ? r.checks.slice(0, 10).map((c) => `
    <details style="padding:8px 0;border-bottom:1px solid var(--line)"><summary>
      <div class="row" style="border:0;padding:0"><b>${c.decision === "copy" ? "✅" : "⛔"} <bdi dir="ltr">${esc(c.info?.symbol ? "$" + c.info.symbol : short(c.mint))}</bdi>${c.seen > 1 ? ` <span class="muted">×${c.seen}</span>` : ""}</b>
        <span>${badge("أمان", c.safety)} ${badge("انتشار", c.buzz)}</span></div>
      <div class="muted">${esc(c.trader === "new" || c.trader === "trending" ? srcTxt({ source: c.trader }) : label(c.trader))} · ${hm(c.at)} · ${esc(c.why)}</div></summary>
      <ul class="notes">${[...c.safetyNotes, ...c.buzzNotes].map((n) => `<li>${esc(n)}</li>`).join("")}${c.ai ? `<li>🤖 AI: ${c.ai.verdict === "copy" ? "انسخ" : "تجاهل"} · ${esc(c.ai.reason)}</li>` : ""}</ul>
    </details>`).join("") : `<div class="muted">لم يُفحص أي توكن بعد. الفحص يحدث عندما يشتري المتداول.</div>`;
}

// ---------- compare: real traders vs our AI agent ----------
const pctTxt = (v) => (v == null ? "—" : `\u2066${Math.round(v * 100)}%\u2069`);
const eurTxt = (v) => (v == null ? "—" : eur(v));
const sinceTxt = (t) => new Date(t).toLocaleString("ar", { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" });

function renderCopy() {
  const c = S.state?.copy; if (!c) return;
  const tot = c.totalPnlEur || 0, open = c.openPnlEur || 0;
  $("copyTotal").textContent = eur(tot); $("copyTotal").className = `big ${cls(tot)}`;
  $("copyStatus").textContent = c.paused ? "متوقف اليوم (حد الخسارة)" : c.enabled ? "ينسخ الكل ✓" : "متوقف";
  $("copyTitle").textContent = `صفقات النسخ المفتوحة (${c.openPositions.length} من ${c.config.copyMaxOpenPositions})${c.openPositions.length ? " · " + eur(open) : ""}`;
  $("feed").innerHTML = c.openPositions.length ? c.openPositions.map(posRow).join("") : `<div class="muted">لا توجد صفقات نسخ مفتوحة. ينسخ أي متداول من العشرة لحظة ما يشتري.</div>`;
  for (const r of $("feed").querySelectorAll("[data-open]")) r.onclick = () => openTrade(c.openPositions.find((p) => p.id == r.dataset.open), "#home");
  $("copyToggle").textContent = c.enabled ? "إيقاف النسخ" : "تشغيل النسخ";
  $("copyToggle").className = c.enabled ? "danger" : "primary";
}

async function renderRecent() {
  const h = (await api("GET", "/api/history")).slice(0, 5);
  S.recent = h;
  $("recent").innerHTML = h.length ? h.map((t) => `<div class="row tap" data-rid="${t.id}"><span><bdi dir="ltr">${esc(short(t.mint))}</bdi> <span class="muted">· ${esc(reasons[t.reason] || t.reason)} · ${hm(t.closedAt)}</span></span><b class="${cls(t.pnlEur)}">${eur(t.pnlEur)}</b></div>`).join("")
    : `<div class="muted">لا توجد صفقات مغلقة بعد</div>`;
  for (const r of $("recent").querySelectorAll("[data-rid]")) r.onclick = () => openTrade(S.recent.find((t) => t.id == r.dataset.rid), "#home");
}

async function renderCompare(c) {
  c = c || (await api("GET", "/api/compare"));
  const t = c.traders, a = c.ai;
  $("cmpSince").textContent = `منذ ${sinceTxt(c.since)} · دخول ${c.entryEur} € لكل صفقة`;
  const best = (vals) => { const xs = vals.filter((v) => v != null); return xs.length ? vals.indexOf(Math.max(...xs)) : -1; };
  const row = (name, vals, fmt, colorize = false, mark = true) => {
    const w = mark ? best(vals) : -1;
    return `<div class="l">${name}</div>` + vals.map((v, i) => `<div class="${i === w ? "win" : ""} ${colorize && v != null ? cls(v) : ""}">${v === undefined ? "—" : fmt(v)}</div>`).join("");
  };
  $("cmpTable").innerHTML = `<div class="cmp">
    <div class="h"></div><div class="h">👤 المتداولون</div><div class="h">🤖 Claude</div>
    ${row("صفقات مغلقة", [t.closed, a.closed], (v) => v, false, false)}
    ${row("نسبة الفوز", [t.winRate, a.winRate], pctTxt)}
    ${row("الربح / الخسارة", [t.pnlEur, a.pnlEur], eurTxt, true)}
    ${row("متوسط الصفقة", [t.avgEur, a.avgEur], eurTxt, true)}
    ${row("أفضل صفقة", [undefined, a.bestEur], eurTxt, true, false)}
    ${row("أسوأ صفقة", [undefined, a.worstEur], eurTxt, true, false)}
    ${row("مفتوحة الآن", [undefined, a.open ? a.openPnlEur : null], eurTxt, true, false)}
  </div>`;
  const lines = [];
  if (!a.closed && !t.closed) lines.push(`<div class="muted">لا توجد صفقات مغلقة بعد في هذه الفترة. اترك البوت يعمل وارجع لاحقاً.</div>`);
  else if (t.closed && a.closed) {
    const diff = (a.avgEur ?? 0) - (t.avgEur ?? 0);
    lines.push(`<div class="row"><span>${diff >= 0 ? "✅ متوسط صفقة Claude أفضل من المتداولين بـ" : "⚠️ متوسط صفقة المتداولين أفضل من Claude بـ"}</span><b class="${cls(diff)}">${eur(Math.abs(diff))}</b></div>`);
  }
  lines.push(`<div class="row"><span>مراجعة الذكاء الاصطناعي</span><b class="muted" style="font-size:13px">${c.aiModel ? `<bdi dir="ltr">${esc(c.aiModel)}</bdi>` : "غير مفعّلة (فحص الأمان والانتشار فقط)"}</b></div>`);
  const enough = a.closed >= 30;
  lines.push(`<p class="${enough && a.pnlEur > 0 ? "muted" : "warn"}">${enough
    ? (a.pnlEur > 0 ? "عدد الصفقات كافٍ لبداية حكم. حتى لو النتيجة رابحة، الأداء السابق لا يضمن المستقبل، وابدأ بمبلغ صغير تقبل خسارته." : "Claude Smart Trader خاسر في هذه الفترة. لا يُنصح بالتداول بأموال حقيقية الآن.")
    : `الحكم يحتاج على الأقل 30 صفقة مغلقة لـ Claude Smart Trader (الآن ${a.closed}). قبل ذلك النتيجة قد تكون حظاً.`}</p>`);
  $("cmpVerdict").innerHTML = lines.join("");
  const pw = Object.entries(t.perWallet).sort((x, y) => y[1].pnlEur - x[1].pnlEur);
  $("cmpTraders").innerHTML = pw.length ? pw.map(([w, v]) => `<div class="row"><span><bdi>${esc(label(w))}</bdi> <span class="muted">· ${v.closed} صفقة · فوز ${pctTxt(v.winRate)}</span></span><b class="${cls(v.pnlEur)}">${eur(v.pnlEur)}</b></div>`).join("")
    : `<div class="muted">لم يُغلق أي متداول صفقة منذ بداية المقارنة.</div>`;
}

async function renderTraders() {
  const [st, stats, act] = [S.state, await api("GET", "/api/traders"), await api("GET", "/api/activity")];
  const now = Date.now(), win = 24 * 3600_000;
  const watching = !!st.watching;
  $("watchPill").textContent = watching ? "👀 يراقب الكل" : "⏳ يجهّز المراقبة";
  const wk = await api("GET", "/api/trader-week");
  const wkOf = (w) => wk.find((x) => x.wallet === w);
  const cell = (v, c) => `<div class="${c}" style="text-align:center">${v == null ? "—" : eur(v)}</div>`;
  const line = (title, x) => `<div class="l">${title}${x.trades ? ` <span style="font-size:11px">(${x.trades})</span>` : ""}</div>`
    + (x.trades ? cell(x.wonEur, "pos") + cell(x.lostEur, "neg") + cell(x.netEur, cls(x.netEur)) : `<div></div><div class="muted" style="text-align:center">لا صفقات</div><div></div>`);
  $("traderList").innerHTML = act.map((a) => {
    const w = wkOf(a.wallet) || { copying: true, own: { trades: 0 }, ours: { trades: 0 } };
    const status = a.online ? `<span class="pos">متصل الآن</span>` : `<span class="muted">غير متصل${a.lastTrade ? ` · ${ago(a.lastTrade)}` : ""}</span>`;
    return `<div style="padding:10px 0;border-bottom:1px dashed #1a233099;${w.copying ? "" : "opacity:.6"}">
      <div class="row" style="border:0;padding:0">
        <div><div><span class="dot ${a.online ? "on" : ""}"></span><b>${esc(label(a.wallet))}</b></div>
          <div class="mono muted tap" data-copy="${esc(a.wallet)}" style="font-size:13px">${esc(a.wallet.slice(0, 6))}…${esc(a.wallet.slice(-6))} ⧉</div>
          <div style="font-size:13px">${status}</div></div>
        <div style="text-align:center"><span class="badge ${watching ? "b-good" : "b-mid"}">${watching ? "👀 تحت المراقبة" : "⏳ قريباً"}</span>
          <button class="${w.copying ? "" : "primary"}" data-tog="${esc(a.wallet)}" data-on="${w.copying ? 0 : 1}" style="padding:7px 10px;font-size:13px;margin-top:6px">${w.copying ? "⏸ إيقاف النسخ" : "▶︎ تشغيل النسخ"}</button></div>
      </div>
      <div class="cmp wk" style="margin-top:6px">
        <div class="h">آخر 7 أيام</div><div class="h">ربح</div><div class="h">خسارة</div><div class="h">الصافي</div>
        ${line("نسخنا منه", w.ours)}${line("هو بحجم دخولنا", w.own)}</div>
    </div>`;
  }).join("");
  for (const b of $("traderList").querySelectorAll("[data-tog]")) b.onclick = () => act(() => api("POST", "/api/trader-toggle", { wallet: b.dataset.tog, on: b.dataset.on === "1" }), b.dataset.on === "1" ? "تم تشغيل النسخ" : "تم إيقاف النسخ لهذا المتداول");
  for (const el of $("traderList").querySelectorAll("[data-copy]")) el.onclick = () => navigator.clipboard.writeText(el.dataset.copy).then(() => toast("تم نسخ العنوان"), () => toast(el.dataset.copy));
  $("activity").innerHTML = act.map((a) => {
    const bars = a.sessions.map((s) => {
      const right = ((s.start - (now - win)) / win) * 100, width = Math.max(0.4, ((s.end - s.start) / win) * 100);
      return `<i style="right:${right.toFixed(2)}%;width:${width.toFixed(2)}%" title="${hm(s.start)}–${hm(s.end)}"></i>`;
    }).join("");
    const status = a.online ? `متصل منذ ${dur(now - a.onlineSince)} (منذ ${hm(a.onlineSince)})`
      : a.offlineSince ? `غير متصل منذ ${dur(now - a.offlineSince)} (آخر صفقة ${hm(a.lastTrade)})` : "لم يتداول منذ بدء المراقبة";
    const recent = a.sessions.slice(-3).reverse().map((s) => `${hm(s.start)}–${hm(s.end)} (${s.trades} صفقة)`).join(" · ");
    return `<div style="padding:8px 0;border-bottom:1px solid var(--line)">
      <div><span class="dot ${a.online ? "on" : ""}"></span><b>${esc(label(a.wallet))}</b> <span class="muted">${status}</span></div>
      <div class="timeline">${bars}</div>
      <div class="axis"><span>قبل 24 ساعة</span><span>قبل 12 ساعة</span><span>الآن</span></div>
      ${recent ? `<div class="muted">آخر الفترات: ${recent}</div>` : ""}
    </div>`;
  }).join("");
  $("ranking").innerHTML = st.ranking.map((w, i) => {
    const x = stats.find((t) => t.wallet === w);
    return `<div class="row"><div><b>${i + 1}. ${esc(label(w))}</b>
      <div class="muted">${ago(st.lastSeen?.[w])}</div></div>
      <div class="muted" style="text-align:left">${x ? `فوز ${Math.round(x.winRate7d * 100)}% · ${x.trades7d} صفقة<br>${x.realizedPnlSol7d >= 0 ? "+" : ""}${x.realizedPnlSol7d.toFixed(2)} SOL لكل 1 SOL` : "لا بيانات بعد"}</div></div>`;
  }).join("");
}

async function renderHistory() {
  const h = (S.history = await api("GET", "/api/history"));
  $("history").innerHTML = h.length ? h.map((t) => `
    <div class="row tap" data-id="${t.id}"><div><div class="mono">${esc(short(t.mint))}</div>
    <div class="muted">${reasons[t.reason] || esc(t.reason)} · ${esc(srcTxt(t))} · ${new Date(t.closedAt).toLocaleString("ar")}</div></div>
    <b class="${cls(t.pnlEur)}">${eur(t.pnlEur)}</b></div>`).join("") : `<div class="muted">لا توجد صفقات مغلقة بعد</div>`;
  for (const r of $("history").querySelectorAll("[data-id]")) r.onclick = () => openTrade(h.find((t) => t.id == r.dataset.id), "#history");
}

// ---------- trade detail + candle chart ----------
// tiny prices like 0.00000521 are shown as $0.0₅521 (5 zeros), as on pump.fun / DEX charts
const SUB = "₀₁₂₃₄₅₆₇₈₉";
const fmtP = (v) => { const r = fmtRaw(v); return r === "—" ? r : `<bdi dir="ltr">${r}</bdi>`; };
const fmtRaw = (v) => {
  if (v == null || !isFinite(v) || v <= 0) return "—";
  if (v >= 1) return `$${v.toFixed(2)}`;
  if (v >= 0.001) return `$${v.toPrecision(3)}`;
  const zeros = Math.ceil(-Math.log10(v)) - 1;
  const digits = String(Math.round(v * 10 ** (zeros + 3))).slice(0, 3);
  return `$0.0${[...String(zeros)].map((d) => SUB[d]).join("")}${digits}`;
};
const fmtCap = (v) => (!v ? "—" : v >= 1e6 ? `$${(v / 1e6).toFixed(2)}M` : v >= 1e3 ? `$${(v / 1e3).toFixed(1)}K` : `$${v.toFixed(0)}`);
const SUPPLY = 1e9; // pump.fun tokens have a fixed 1B supply

function openTrade(t, back) {
  if (!t) return;
  S.trade = t; $("tradeBack").href = back; location.hash = "#trade";
}

async function renderTrade() {
  const t = S.trade; if (!t) { location.hash = "#history"; return; }
  if (!t.solUsdAtEntry && !S.solUsd) S.solUsd = (await api("GET", "/api/wallet").catch(() => ({}))).solUsd;
  const closed = t.closedAt != null;
  const usdE = t.solUsdAtEntry || S.solUsd || 0, usdX = t.solUsdAtExit || usdE;
  const entryUsd = t.entryPriceSol * usdE, traderUsd = t.traderPriceSol ? t.traderPriceSol * usdE : null;
  const exitUsd = closed && t.exitPriceSol ? t.exitPriceSol * usdX : null;
  $("tradeMint").textContent = short(t.mint);
  $("tradeTitle").textContent = `${srcTxt(t)} · ${closed ? "صفقة مغلقة" : "صفقة مفتوحة"}`;
  const slip = t.traderPriceSol ? (t.entryPriceSol / t.traderPriceSol - 1) * 100 : null;
  const rows = [
    ["وقت الدخول", new Date(t.openedAt).toLocaleString("ar")],
    ["سعر الدخول", `${fmtP(entryUsd)} · ${t.entryPriceSol.toPrecision(3)} SOL`],
    ["القيمة السوقية عند الدخول", fmtCap(entryUsd * SUPPLY)],
    ["سعر دخول المتداول", traderUsd ? `${fmtP(traderUsd)} (${slip >= 0 ? "+" : ""}${slip.toFixed(1)}% فرق)` : "—"],
    ["المبلغ", `${t.costEur.toFixed(2)} € · ${t.costSol.toFixed(4)} SOL`],
    ["🤖 فحص المتداول الذكي", t.checks ? `${badge("أمان", t.checks.safety)} ${badge("انتشار", t.checks.buzz)}<br><span class="muted">${esc(t.checks.why)}</span>` : "—"],
  ];
  if (closed) rows.push(
    ["وقت الخروج", `${new Date(t.closedAt).toLocaleString("ar")} (${reasons[t.reason] || t.reason})`],
    ["سعر الخروج", fmtP(exitUsd)],
    ["المدة", dur(t.closedAt - t.openedAt)],
    ["الربح / الخسارة", `<b class="${cls(t.pnlEur)}">${eur(t.pnlEur)}</b>`],
  );
  rows.push(["الرابط", `<a class="back" href="https://pump.fun/coin/${encodeURIComponent(t.mint)}" target="_blank">pump.fun ↗</a>`]);
  $("tradeRows").innerHTML = rows.map(([k, v]) => `<div class="row"><span>${k}</span><span>${v}</span></div>`).join("");

  const end = closed ? t.closedAt : Date.now();
  const pad = Math.max(10 * 60_000, (end - t.openedAt) * 0.5);
  const from = t.openedAt - pad, to = Math.min(Date.now(), end + pad);
  try {
    const r = await api("GET", `/api/candles?mint=${encodeURIComponent(t.mint)}&from=${Math.round(from)}&to=${Math.round(to)}`);
    $("chart").innerHTML = r.candles.length ? candleSvg(r.candles, { t: t.openedAt, p: entryUsd }, closed ? { t: t.closedAt, p: exitUsd } : null)
      : `<div class="muted">لا توجد بيانات شموع لهذه العملة بعد.</div>`;
    $("chartSrc").textContent = r.candles.length ? `شموع دقيقة واحدة · المصدر: ${r.source === "geckoterminal" ? "GeckoTerminal" : "أسعار سجّلها الخادم"}` : "";
  } catch (e) { $("chart").innerHTML = `<div class="muted">${esc(e.message)}</div>`; }
}

function candleSvg(cs, entry, exit) {
  const W = 360, H = 230, L = 22, R = 58, T = 14, B = 24;
  const pts = [entry.p, exit?.p].filter((v) => v > 0);
  const lo = Math.min(...cs.map((c) => c.l), ...pts), hi = Math.max(...cs.map((c) => c.h), ...pts);
  const span = hi - lo || hi * 0.01 || 1;
  const y = (v) => T + (1 - (v - lo) / span) * (H - T - B);
  const step = (W - L - R) / cs.length, bw = Math.max(1.5, step * 0.65);
  const x = (i) => L + i * step + step / 2;
  const idxOf = (ts) => { let k = 0; for (let i = 0; i < cs.length; i++) if (cs[i].t <= ts) k = i; return k; };
  const mark = (m, color, text, below) => {
    if (!m || !(m.p > 0)) return "";
    const i = idxOf(m.t), cx = x(i), c = cs[i], yy = y(m.p);
    const ty = below ? y(c.l) + 14 : y(c.h) - 6;
    return `<rect x="${cx - step / 2}" y="${T}" width="${step}" height="${H - T - B}" fill="${color}" opacity=".16"/>
      <line x1="${L}" x2="${W - R}" y1="${yy}" y2="${yy}" stroke="${color}" stroke-dasharray="4 3" stroke-width="1"/>
      <rect x="${W - R + 2}" y="${yy - 8}" width="${R - 4}" height="16" rx="4" fill="${color}"/>
      <text x="${W - R / 2}" y="${yy + 4}" font-size="9.5" text-anchor="middle" fill="#04130c" font-weight="700">${fmtRaw(m.p)}</text>
      <rect x="${cx - bw / 2 - 2}" y="${Math.min(y(c.h), y(c.l)) - 2}" width="${bw + 4}" height="${Math.abs(y(c.l) - y(c.h)) + 4}" fill="none" stroke="${color}" stroke-width="1.5" rx="2"/>
      <text x="${cx}" y="${ty}" font-size="11" text-anchor="middle" fill="${color}" font-weight="700">${text}</text>`;
  };
  const body = cs.map((c, i) => {
    const up = c.c >= c.o, col = up ? "#3ddc97" : "#ff5d6c", top = y(Math.max(c.o, c.c)), h = Math.max(1, Math.abs(y(c.o) - y(c.c)));
    return `<line x1="${x(i)}" x2="${x(i)}" y1="${y(c.h)}" y2="${y(c.l)}" stroke="${col}" stroke-width="1"/>
      <rect x="${x(i) - bw / 2}" y="${top}" width="${bw}" height="${h}" fill="${col}"/>`;
  }).join("");
  const ticks = [0, Math.floor(cs.length / 2), cs.length - 1].map((i) =>
    `<text x="${x(i)}" y="${H - 6}" font-size="10" text-anchor="middle" fill="#8a93a6">${hm(cs[i].t)}</text>`).join("");
  return `<svg viewBox="0 0 ${W} ${H}" width="100%" style="direction:ltr;display:block">
    <text x="${W - 4}" y="${T + 4}" font-size="9" text-anchor="end" fill="#8a93a6">${fmtRaw(hi)}</text>
    <text x="${W - 4}" y="${H - B}" font-size="9" text-anchor="end" fill="#8a93a6">${fmtRaw(lo)}</text>
    ${body}${mark(entry, "#ffd84d", "▲ دخول", true)}${mark(exit, "#5aa9ff", "▼ خروج", false)}${ticks}</svg>`;
}

async function renderWallet() {
  const w = (S.wallet = await api("GET", "/api/wallet"));
  $("bal").textContent = `${w.balanceSol.toFixed(4)} SOL ≈ ${(w.balanceSol * w.solEur).toFixed(2)} €`;
  $("botAddr").textContent = short(w.address);
  $("ownerAddr").textContent = w.owner ? short(w.owner) : "غير محدد";
  const mine = localStorage.getItem("phantom");
  $("phantomAddr").textContent = mine ? short(mine) : "غير مربوطة";
  $("connect").textContent = mine ? "إعادة الربط" : "ربط Phantom";
  $("ownerWarn").classList.toggle("hidden", !(mine && w.owner && mine !== w.owner));
  $("withdraw").disabled = !w.owner;
  updateFund();
}
function updateFund() {
  $("fundEur").textContent = `${S.fundEur} €`;
  $("fundSol").textContent = S.wallet ? `≈ ${(S.fundEur / S.wallet.solEur).toFixed(4)} SOL` : "";
}

const RULES = [
  ["entryEur", "مبلغ الدخول (€)", 10, 10, 500, 1],
  ["agentTakeProfitPct", "جني الربح (%، 0 = إيقاف)", 5, 0, 500, 100],
  ["agentStopLossPct", "وقف الخسارة (%، 0 = إيقاف)", 5, 0, 90, 100],
  ["agentMaxHoldMinutes", "أقصى مدة للصفقة (دقيقة، 0 = بلا حد)", 5, 0, 1440, 1],
  ["tradeLimit", "تجربة: عدد الصفقات ثم يتوقف (0 = بلا حد)", 1, 0, 100, 1],
  ["maxOpenPositions", "🤖 أقصى صفقات Claude المفتوحة", 1, 1, 10, 1],
  ["copyMaxOpenPositions", "👥 أقصى صفقات النسخ المفتوحة", 1, 0, 30, 1],
  ["agentMinMomentumPct", "🚀 التوكن الجديد يجب أن يرتفع (%) قبل الشراء", 10, 0, 1000, 1],
  ["minSafetyScore", "🛡 أقل درجة أمان (0 = إيقاف)", 10, 0, 100, 1],
  ["minBuzzScore", "📣 أقل درجة انتشار (0 = إيقاف)", 5, 0, 100, 1],
  ["aiReview", "🤖 مراجعة الذكاء الاصطناعي (1 = تشغيل)", 1, 0, 1, 1],
  ["agentScreensPerMin", "عدد الفحوصات في الدقيقة", 1, 1, 30, 1],
  ["dailyLossLimitEur", "حد الخسارة اليومي (€)", 25, 25, 1000, 1],
];
let draft = {};
function renderRules() {
  const c = S.state.config; draft = {};
  $("ruleRows").innerHTML = RULES.map(([k, name, step, min, max, mul]) => {
    draft[k] = Math.round(c[k] * mul);
    return `<div class="row"><span>${name}</span><div class="stepper" style="width:150px">
      <button data-k="${k}" data-d="-${step}">−</button><b id="r-${k}" style="flex:1;text-align:center">${draft[k]}</b><button data-k="${k}" data-d="${step}">+</button></div></div>`;
  }).join("");
  for (const b of $("ruleRows").querySelectorAll("button")) b.onclick = () => {
    const [, , , min, max] = RULES.find((r) => r[0] === b.dataset.k);
    draft[b.dataset.k] = Math.min(max, Math.max(min, draft[b.dataset.k] + Number(b.dataset.d)));
    $(`r-${b.dataset.k}`).textContent = draft[b.dataset.k];
  };
  $("rules").classList.remove("hidden");
}

async function renderBackup() {
  const b = await api("GET", "/api/wallet-backup");
  S.backup = b.BOT_WALLET_ENCRYPTED;
  $("backupState").textContent = b.saved ? "✓ النسخة الاحتياطية مضافة إلى إعدادات الخادم." : "⚠️ انسخها واحفظها في الملاحظات. إذا ضاع الخادم بدونها قد تضيع الأموال في محفظة البوت.";
  $("backupState").className = b.saved ? "pos" : "warn";
  $("backup").classList.remove("hidden");
}

async function refresh(view = (location.hash || "#home").slice(1)) {
  $("needSetup").classList.toggle("hidden", !!S.token);
  if (!S.token) return;
  try {
    if (!Object.keys(S.names).length) S.names = await api("GET", "/api/names");
    S.state = await api("GET", "/api/state");
    renderHome();
    if (view === "home") { renderCopy(); await renderRecent(); }
    if (view === "compare") await renderCompare();
    if (view === "traders") await Promise.all([renderTraders(), renderChecks()]);
    if (view === "history") await renderHistory();
    if (view === "trade") await renderTrade();
    if (view === "wallet") await renderWallet();
    if (view === "settings") { renderRules(); await renderBackup(); }
  } catch (e) { toast(e.message); }
}

// ---------- actions ----------
async function act(f, ok) { try { await f(); if (ok) toast(ok); await refresh(); } catch (e) { toast(e.message); } }
$("copyToggle").onclick = () => {
  const on = S.state?.copy?.enabled;
  if (!on && S.state?.config?.mode === "mainnet" && !confirm("تشغيل النسخ بأموال حقيقية؟ كل صفقة " + S.state.config.entryEur + " €.")) return;
  act(() => api("POST", on ? "/api/copy/stop" : "/api/copy/start"));
};
$("toggle").onclick = () => {
  const on = S.state?.enabled;
  if (!on && S.state?.config?.mode === "mainnet" && !confirm("تشغيل Claude Smart Trader بأموال حقيقية؟ كل صفقة " + S.state.config.entryEur + " €.")) return;
  act(() => api("POST", on ? "/api/stop" : "/api/start"));
};
$("cmpReset").onclick = () => confirm("بدء المقارنة من الآن؟ الأرقام السابقة لن تُحسب في المقارنة (السجل نفسه يبقى).") && act(() => api("POST", "/api/compare/reset"), "بدأت مقارنة جديدة");
$("closeAll").onclick = () => confirm("بيع كل الصفقات المفتوحة الآن؟") && act(() => api("POST", "/api/close-all"), "تم البيع");
$("saveToken").onclick = () => { S.token = $("token").value.trim(); localStorage.setItem("token", S.token); S.names = {}; act(async () => {}, "تم الحفظ"); };
$("saveRules").onclick = () => {
  const p = {}; for (const [k, , , , , mul] of RULES) p[k] = draft[k] / mul;
  act(() => api("POST", "/api/config", p), "تم حفظ القواعد ✓");
};
$("copyAddr").onclick = async () => { await navigator.clipboard.writeText(S.wallet.address); toast("تم نسخ عنوان البوت"); };
$("copyBackup").onclick = async () => { await navigator.clipboard.writeText(S.backup); toast("تم النسخ. احفظها في تطبيق الملاحظات"); };
for (const b of document.querySelectorAll("[data-f]")) b.onclick = () => { S.fundEur = Math.min(2000, Math.max(50, S.fundEur + Number(b.dataset.f))); updateFund(); };
$("fund").onclick = async () => {
  const sol = (S.fundEur / S.wallet.solEur).toFixed(4);
  await navigator.clipboard.writeText(S.wallet.address).catch(() => {});
  toast(`تم نسخ عنوان البوت. أرسل ${sol} SOL من Phantom`);
  location.href = `solana:${S.wallet.address}?amount=${sol}&label=PumpCopy`;
};
$("withdraw").onclick = () => confirm(`سحب كل رصيد البوت إلى ${short(S.wallet.owner)}؟`) &&
  act(async () => { const r = await api("POST", "/api/withdraw", { all: true }); toast(`تم السحب: ${short(r.signature)}`); });

// ---------- Phantom connect (public address only) ----------
// https://docs.phantom.com/phantom-deeplinks/provider-methods/connect
$("connect").onclick = () => {
  const kp = nacl.box.keyPair();
  sessionStorage.setItem("dappSecret", b58enc(kp.secretKey));
  localStorage.setItem("dappSecret", b58enc(kp.secretKey));
  const redirect = `${location.origin}/?phantom=1#wallet`;
  const q = new URLSearchParams({ app_url: location.origin, dapp_encryption_public_key: b58enc(kp.publicKey), redirect_link: redirect, cluster: "mainnet-beta" });
  location.href = `https://phantom.app/ul/v1/connect?${q}`;
};
function handlePhantomReturn() {
  const q = new URLSearchParams(location.search);
  if (!q.has("phantom")) return;
  history.replaceState(null, "", "/#wallet");
  if (q.get("errorMessage")) return toast(`Phantom: ${q.get("errorMessage")}`);
  try {
    const secret = b58dec(sessionStorage.getItem("dappSecret") || localStorage.getItem("dappSecret") || "");
    const shared = nacl.box.before(b58dec(q.get("phantom_encryption_public_key")), secret);
    const plain = nacl.box.open.after(b58dec(q.get("data")), b58dec(q.get("nonce")), shared);
    if (!plain) throw new Error();
    const addr = JSON.parse(new TextDecoder().decode(plain)).public_key;
    localStorage.setItem("phantom", addr);
    toast("تم ربط Phantom ✓");
  } catch { toast("تعذر قراءة رد Phantom. افتح الموقع في Safari وحاول مجدداً."); }
  localStorage.removeItem("dappSecret"); sessionStorage.removeItem("dappSecret");
}

$("token").value = S.token;
handlePhantomReturn();
show();
setInterval(() => document.visibilityState === "visible" && refresh(), 10000);
