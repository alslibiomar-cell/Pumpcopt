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
const reasons = { trader_sold: "باع المتداول", stop_loss: "وقف خسارة", take_profit: "جني ربح", manual: "يدوي" };

function renderHome() {
  const s = S.state; if (!s) return;
  $("mode").textContent = s.config.mode === "mainnet" ? "أموال حقيقية" : "محاكاة";
  $("mode").className = `pill ${s.config.mode === "mainnet" ? "real" : "sim"}`;
  $("total").textContent = eur(s.totalPnlEur); $("total").className = `big ${cls(s.totalPnlEur)}`;
  $("day").textContent = eur(s.dayPnlEur); $("day").className = cls(s.dayPnlEur);
  $("status").textContent = s.paused ? "متوقف اليوم (حد الخسارة)" : s.enabled ? "يعمل ✓" : "متوقف";
  const hunting = s.config.idleSwitchSeconds > 0 && !s.openPositions.length &&
    Date.now() - (s.lastSeen?.[s.activeTrader] || 0) >= s.config.idleSwitchSeconds * 1000;
  $("active").textContent = hunting ? `${label(s.activeTrader)} (بحث عن متداول نشط…)` : label(s.activeTrader);
  $("losses").textContent = `${s.consecutiveLosses} من ${s.config.maxConsecutiveLosses}`;
  $("toggle").textContent = s.enabled ? "إيقاف البوت" : "تشغيل البوت";
  $("toggle").className = s.enabled ? "danger" : "primary";
  $("closeAll").classList.toggle("hidden", !s.openPositions.length);
  $("openTitle").textContent = `الصفقات المفتوحة (${s.openPositions.length} من ${s.config.maxOpenPositions})`;
  $("open").innerHTML = s.openPositions.length ? s.openPositions.map((p) => `
    <div class="row"><div><div class="mono">${esc(short(p.mint))}</div><div class="muted">نسخ من ${esc(label(p.trader))}</div></div>
    <a class="muted" href="https://pump.fun/coin/${encodeURIComponent(p.mint)}" target="_blank">${p.costEur.toFixed(0)} € ↗</a></div>`).join("")
    : `<div class="muted">لا توجد صفقات مفتوحة</div>`;
}

async function renderTraders() {
  const [st, stats] = [S.state, await api("GET", "/api/traders")];
  $("ranking").innerHTML = st.ranking.map((w, i) => {
    const x = stats.find((t) => t.wallet === w);
    return `<div class="row"><div><b>${i + 1}. ${esc(label(w))}</b> ${w === st.activeTrader ? '<span class="star">★ الحالي</span>' : ""}
      <div class="muted">${ago(st.lastSeen?.[w])}</div></div>
      <div class="muted" style="text-align:left">${x ? `فوز ${Math.round(x.winRate7d * 100)}% · ${x.trades7d} صفقة<br>${x.realizedPnlSol7d >= 0 ? "+" : ""}${x.realizedPnlSol7d.toFixed(2)} SOL لكل 1 SOL` : "لا بيانات بعد"}</div></div>`;
  }).join("");
}

async function renderHistory() {
  const h = await api("GET", "/api/history");
  $("history").innerHTML = h.length ? h.map((t) => `
    <div class="row"><div><div class="mono">${esc(short(t.mint))}</div>
    <div class="muted">${reasons[t.reason] || esc(t.reason)} · ${esc(label(t.trader))} · ${new Date(t.closedAt).toLocaleString("ar")}</div></div>
    <b class="${cls(t.pnlEur)}">${eur(t.pnlEur)}</b></div>`).join("") : `<div class="muted">لا توجد صفقات مغلقة بعد</div>`;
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
  ["maxConsecutiveLosses", "تبديل المتداول بعد خسائر متتالية", 1, 1, 10, 1],
  ["idleSwitchSeconds", "التنقل بين المتداولين كل (ثانية، 0 = إيقاف)", 5, 0, 600, 1],
  ["stopLossPct", "وقف الخسارة (%)", 5, 5, 90, 100],
  ["maxOpenPositions", "أقصى صفقات مفتوحة", 1, 1, 10, 1],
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
    if (view === "traders") await renderTraders();
    if (view === "history") await renderHistory();
    if (view === "wallet") await renderWallet();
    if (view === "settings") { renderRules(); await renderBackup(); }
  } catch (e) { toast(e.message); }
}

// ---------- actions ----------
async function act(f, ok) { try { await f(); if (ok) toast(ok); await refresh(); } catch (e) { toast(e.message); } }
$("toggle").onclick = () => act(() => api("POST", S.state?.enabled ? "/api/stop" : "/api/start"));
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
