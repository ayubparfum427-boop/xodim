import { createClient } from "npm:@supabase/supabase-js@2";

const db = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!, {
  auth: { persistSession: false },
});

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type, x-cron",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
  "Access-Control-Max-Age": "86400",
};
const TZ = 5 * 3600e3; // Asia/Tashkent UTC+5

class AppError extends Error {}
const fail = (m: string): never => { throw new AppError(m); };

const tdate = (d: Date = new Date()) => new Date(d.getTime() + TZ).toISOString().slice(0, 10);
const thm = (d: Date | string) => new Date(new Date(d).getTime() + TZ).toISOString().slice(11, 16);
const fmt = (n: number) => Math.round(n || 0).toString().replace(/\B(?=(\d{3})+(?!\d))/g, " ");
const dmy = (s: string) => s.split("-").reverse().join(".");
const dur = (ms: number) => { const m = Math.max(0, Math.round(ms / 60000)); return `${Math.floor(m / 60)} soat ${m % 60} daq`; };
const esc = (s: string) => String(s ?? "").replace(/[<>&]/g, (c) => ({ "<": "&lt;", ">": "&gt;", "&": "&amp;" }[c]!));

async function sha(s: string) {
  const b = await crypto.subtle.digest("SHA-256", new TextEncoder().encode("dv-salt-7:" + s));
  return Array.from(new Uint8Array(b)).map((x) => x.toString(16).padStart(2, "0")).join("");
}
function token() {
  const a = new Uint8Array(32); crypto.getRandomValues(a);
  return Array.from(a).map((x) => x.toString(16).padStart(2, "0")).join("");
}
function haversine(a: number, b: number, c: number, d: number) {
  const R = 6371000, r = Math.PI / 180;
  const x = Math.sin(((c - a) * r) / 2) ** 2 + Math.cos(a * r) * Math.cos(c * r) * Math.sin(((d - b) * r) / 2) ** 2;
  return Math.round(2 * R * Math.asin(Math.sqrt(x)));
}

async function q<T = any>(p: PromiseLike<{ data: any; error: any }>): Promise<T> {
  const { data, error } = await p;
  if (error) { console.error(error); fail("Baza xatosi: " + error.message); }
  return data as T;
}

async function settings() {
  const [s, branches] = await Promise.all([
    q<any>(db.from("dv_settings").select("*").eq("id", 1).single()),
    q<any[]>(db.from("dv_branches").select("*").order("name")),
  ]);
  s.branches = branches;
  return s;
}

// javobni kutmasdan fonda bajariladigan ishlar (Telegram, jurnal)
declare const EdgeRuntime: any;
function bg(p: Promise<unknown>) {
  const safe = p.catch((e) => console.error(e));
  try { EdgeRuntime.waitUntil(safe); } catch { /* lokal */ }
}
async function log(employee_id: string | null, actor: string, action: string, details = "") {
  bg(Promise.resolve(db.from("dv_activity").insert({ employee_id, actor, action, details })));
}

async function tg(s: any, method: string, body: Record<string, unknown>) {
  if (!s.bot_token || !s.boss_chat_id) return { ok: false, description: "Bot sozlanmagan" };
  try {
    const r = await fetch(`https://api.telegram.org/bot${s.bot_token}/${method}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ chat_id: s.boss_chat_id, ...body }),
    });
    return await r.json();
  } catch (e) {
    return { ok: false, description: String(e) };
  }
}
const tgMsg = (s: any, text: string) => tg(s, "sendMessage", { text, parse_mode: "HTML", disable_web_page_preview: true });

function lateMinutes(s: any, start: Date) {
  const [h, m] = (s.work_start || "09:00").split(":").map(Number);
  const local = new Date(start.getTime() + TZ);
  const mins = local.getUTCHours() * 60 + local.getUTCMinutes();
  return Math.max(0, mins - (h * 60 + m));
}

// har bir xodimning shaxsiy ish vaqti (bo'sh bo'lsa — umumiy)
// ish vaqti va do'kon joyi: xodim > filial > umumiy
const brOf = (s: any, e: any) => (e && e.branch_id && s.branches) ? s.branches.find((b: any) => b.id === e.branch_id) || null : null;
const effS = (s: any, e: any) => {
  const b = brOf(s, e);
  if (!b && !(e && (e.work_start || e.work_end))) return s;
  return {
    ...s,
    work_start: e?.work_start || b?.work_start || s.work_start, work_end: e?.work_end || b?.work_end || s.work_end,
    shop_lat: b && b.lat != null ? b.lat : s.shop_lat, shop_lng: b && b.lat != null ? b.lng : s.shop_lng,
    shop_radius: b && b.lat != null ? b.radius : s.shop_radius, branch_name: b?.name || null,
  };
};
const HM = (v: any) => (v && /^\d{1,2}:\d{2}$/.test(String(v)) ? String(v).padStart(5, "0") : null);

// ---------- payroll ----------
const schedAt = (date: string, hm: string) => Date.parse(`${date}T${(hm || "09:00").slice(0, 5)}:00Z`) - TZ;
function shiftOtMin(s: any, sh: any) {
  if (sh.ot_override_min != null) return Number(sh.ot_override_min);
  const st = new Date(sh.start_at).getTime(), en = sh.end_at ? new Date(sh.end_at).getTime() : Date.now();
  const ws = schedAt(sh.work_date, s.work_start);
  let we = schedAt(sh.work_date, s.work_end);
  if (we <= ws) we += 864e5;
  const outside = Math.max(0, Math.min(en, ws) - st) + Math.max(0, en - Math.max(st, we));
  const m = Math.round(outside / 60000);
  return m >= Number(s.overtime_min || 0) ? m : 0;
}

// Asosiy ish: faqat belgilangan ish vaqti oralig'i to'lanadi (erta kelgan yoki kech qolgan vaqt hisoblanmaydi).
// Qo'shimcha ish: faqat «Qo'shimcha ish» tugmasi bilan boshlangan vaqt.
function regPaidMs(s: any, sh: any) {
  const st = new Date(sh.start_at).getTime(), en = sh.end_at ? new Date(sh.end_at).getTime() : Date.now();
  const ws = schedAt(sh.work_date, s.work_start);
  let we = schedAt(sh.work_date, s.work_end);
  if (we <= ws) we += 864e5;
  return Math.max(0, Math.min(en, we) - Math.max(st, ws));
}
function summarize(e: any, s0: any, shifts: any[], sales: any[], adjs: any[]) {
  const s = effS(s0, e);
  const now = Date.now();
  let regMs = 0, otMs = 0, rawMs = 0;
  const byDay = new Map<string, any[]>();
  for (const sh of shifts) {
    const dur0 = (sh.end_at ? new Date(sh.end_at).getTime() : now) - new Date(sh.start_at).getTime();
    rawMs += dur0;
    if (sh.kind === "overtime") otMs += dur0;
    else {
      regMs += regPaidMs(s, sh);
      if (sh.ot_override_min != null) otMs += Number(sh.ot_override_min) * 60000;
      if (!byDay.has(sh.work_date)) byDay.set(sh.work_date, []);
      byDay.get(sh.work_date)!.push(sh);
    }
  }
  const dates = [...new Set([...byDay.keys(), ...shifts.map((x) => x.work_date)])].sort();
  const regHours = regMs / 3600e3, otHours = otMs / 3600e3, hours = regHours + otHours, rawHours = rawMs / 3600e3;
  const nd = dates.length;
  let base = 0;
  if (e.pay_type === "hourly") base = regHours * Number(e.hourly_rate);
  else if (e.pay_type === "daily") base = nd * Number(e.daily_rate);
  else base = nd * (Number(e.monthly_salary) / Math.max(1, s.work_days_per_month));
  const otRate = Number(e.overtime_rate ?? 0) || Number(s.overtime_rate || 0) || (e.pay_type === "hourly" ? Number(e.hourly_rate) : 0);
  const overtimePay = otHours * otRate;
  const lunch = nd * Number(s.lunch_allowance || 0);
  const salesSum = sales.reduce((a, x) => a + Number(x.amount), 0);
  const salesBonus = sales.reduce((a, x) => a + Number(x.bonus), 0);

  const fineItems: any[] = [], bonusItems: any[] = [];
  let lateCount = 0, lateMin = 0, earlyCount = 0, streak = 0;
  const streakDates: string[] = [];
  const grace = Number(s.late_grace_min ?? 2), sd = Math.max(1, Number(s.streak_days || 3));
  for (const d of [...byDay.keys()].sort()) {
    const first = byDay.get(d)!.slice().sort((a, b) => a.start_at.localeCompare(b.start_at))[0];
    const diff = Math.round((new Date(first.start_at).getTime() - schedAt(d, s.work_start)) / 60000);
    if (diff >= grace) {
      lateCount++; lateMin += diff; streak++;
      if (Number(s.late_fine) > 0) fineItems.push({ date: d, kind: "late", amount: Number(s.late_fine), reason: `${diff} daqiqa kechikish (keldi ${thm(first.start_at)}, ish ${s.work_start} da boshlanadi)` });
      if (streak % sd === 0) streakDates.push(d);
    } else {
      streak = 0;
      if (-diff >= Number(s.early_min || 5) && Number(s.early_bonus) > 0) {
        earlyCount++;
        bonusItems.push({ date: d, kind: "early", amount: Number(s.early_bonus), reason: `${-diff} daqiqa erta keldi (${thm(first.start_at)})` });
      }
    }
  }
  const salaryRef = e.pay_type === "monthly" ? Number(e.monthly_salary) : base + overtimePay;
  let usedPct = 0, streakPenalty = 0;
  for (const d of streakDates) {
    const pct = Math.min(Number(s.streak_percent || 0), Number(s.max_penalty_percent || 0) - usedPct);
    if (pct <= 0) break;
    usedPct += pct;
    const amt = Math.round((salaryRef * pct) / 100);
    streakPenalty += amt;
    fineItems.push({ date: d, kind: "streak", amount: amt, pct, reason: `Ketma-ket ${sd} kun kechikish — ichki nizom bo'yicha oylikning ${pct}% miqdorida jarima` });
  }
  for (const a of adjs) {
    if (a.kind === "bonus") bonusItems.push({ date: a.adj_date, kind: "manual", amount: Number(a.amount), reason: a.reason || "Rahbar tomonidan bonus", id: a.id });
    if (a.kind === "fine") fineItems.push({ date: a.adj_date, kind: "manual", amount: Number(a.amount), reason: a.reason || "Rahbar tomonidan jarima", id: a.id });
  }
  fineItems.sort((a, b) => a.date.localeCompare(b.date));
  bonusItems.sort((a, b) => a.date.localeCompare(b.date));
  const bonus = adjs.filter((a) => a.kind === "bonus").reduce((a, x) => a + Number(x.amount), 0);
  const fines = adjs.filter((a) => a.kind === "fine").reduce((a, x) => a + Number(x.amount), 0);
  const advances = adjs.filter((a) => a.kind === "advance").reduce((a, x) => a + Number(x.amount), 0);
  const advanceItems = adjs.filter((a) => a.kind === "advance").map((a) => ({ date: a.adj_date, amount: Number(a.amount), reason: a.reason || "Avans" }));
  const lunchItems = adjs.filter((a) => a.kind === "lunch").map((a) => ({ date: a.adj_date, amount: Number(a.amount), reason: a.reason || "Obed puli (oldindan berildi)" }));
  const lunchAdv = lunchItems.reduce((a, x) => a + x.amount, 0);
  const lateFines = lateCount * Number(s.late_fine || 0);
  const earlyBonus = earlyCount * Number(s.early_bonus || 0);
  const finesTotal = fineItems.reduce((a, x) => a + x.amount, 0);
  const bonusTotal = salesBonus + bonusItems.reduce((a, x) => a + x.amount, 0);
  const gross = base + overtimePay + lunch + bonusTotal;
  const total = gross - finesTotal - advances - lunchAdv;
  return {
    lunchItems, lunchAdv, rawHours,
    hours, regHours, otHours, overtimePay, otRate, days: nd, dates, base, lunch, salesSum, salesBonus, bonus, fines, advances, advanceItems,
    lateFines, lateCount, lateMin, earlyCount, earlyBonus, streakPenalty, streakPct: usedPct, fineItems, bonusItems, finesTotal, bonusTotal, gross, total,
  };
}


// Telegram uchun ish haqi bloki: 7% savdo ulushi ASOSIY ish haqiga kiradi, BONUS = faqat erta kelish (+ rahbar bonusi)
function payBlock(sm: any, e: any, s: any) {
  const pct = Number(e.bonus_percent ?? s.bonus_percent);
  const main = sm.base + sm.overtimePay + sm.salesBonus;
  const early = sm.bonusItems.filter((b: any) => b.kind === "early").reduce((a: number, b: any) => a + b.amount, 0);
  const manual = sm.bonusItems.filter((b: any) => b.kind !== "early").reduce((a: number, b: any) => a + b.amount, 0);
  const rate = e.pay_type === "hourly" ? ` (${fmt(Number(e.hourly_rate))}/soat)` : "";
  let t = `💼 <b>Asosiy ish haqi: ${fmt(main)} so'm</b>\n   • Ish soati: ${dur(sm.regHours * 3600e3)}${rate} — ${fmt(sm.base)}`;
  if (sm.otHours > 0.01) t += `\n   • Qo'shimcha ish: ${dur(sm.otHours * 3600e3)} (${fmt(sm.otRate)}/soat) — ${fmt(sm.overtimePay)}`;
  t += `\n   • Savdodan ${pct}%: ${fmt(sm.salesSum)} × ${pct}% — ${fmt(sm.salesBonus)}`;
  if (early || manual || sm.lunch) {
    t += `\n🎁 <b>Bonus: ${fmt(early + manual + sm.lunch)} so'm</b>`;
    if (early) t += `\n   • Erta kelish: ${fmt(early)}`;
    if (manual) t += `\n   • Rahbar bonusi: ${fmt(manual)}`;
    if (sm.lunch) t += `\n   • Obed: ${fmt(sm.lunch)}`;
  }
  const minus = sm.finesTotal + sm.advances + (sm.lunchAdv || 0);
  if (minus) {
    t += `\n🔻 <b>Ushlab qolinadi: ${fmt(minus)} so'm</b>`;
    if (sm.finesTotal) t += `\n   • Jarima: ${fmt(sm.finesTotal)}`;
    if (sm.advances) t += `\n   • Avans: ${fmt(sm.advances)}`;
    if (sm.lunchAdv) t += `\n   • Obed puli (oldindan): ${fmt(sm.lunchAdv)}`;
  }
  return t;
}


// hisobot tagidagi izoh: qadam-baqadam hisob
function izoh(sm: any) {
  const main = sm.base + sm.overtimePay + sm.salesBonus;
  const parts = [sm.base, sm.overtimePay, sm.salesBonus].filter((x) => Math.round(x) > 0).map(fmt);
  const bonus = sm.bonusTotal - sm.salesBonus + sm.lunch;
  const minus = sm.finesTotal + sm.advances + (sm.lunchAdv || 0);
  let t = `\n\n📝 <b>Izoh:</b>\n• ${parts.length > 1 ? parts.join(" + ") + " = " : ""}${fmt(main)} (asosiy ish haqi)`;
  let cur = main;
  if (Math.round(bonus)) { t += `\n• ${fmt(cur)} + ${fmt(bonus)} = ${fmt(cur + bonus)}`; cur += bonus; }
  if (Math.round(minus)) { t += `\n• ${fmt(cur)} − ${fmt(minus)} = ${fmt(cur - minus)}`; cur -= minus; }
  return t + ` so'm qo'lga tegadi`;
}

async function notify(employee_id: string, kind: string, title: string, body = "", ref_id: string | null = null) {
  await db.from("dv_notifications").insert({ employee_id, kind, title, body, ref_id });
}

// hayfsan / shartnoma bekor qilish nazorati
async function checkDiscipline(s: any, emp: any) {
  const mr = monthRange();
  const { shifts, sales, adjs } = await rangeData(mr.from, mr.to, emp.id);
  const sm = summarize(emp, s, shifts, sales, adjs);
  const today = tdate();
  const st = sm.fineItems.find((f: any) => f.kind === "streak" && f.date === today);
  if (st) {
    await notify(emp.id, "fine", "Ketma-ket kechikish jarimasi", st.reason + ` — ${fmt(st.amount)} so'm`);
    await tgMsg(s, `🔻 <b>${esc(emp.name)}</b> — ketma-ket ${s.streak_days} kun kechikdi.\nNizom bo'yicha oylikning ${st.pct}% jarima: <b>${fmt(st.amount)} so'm</b>`);
  }
  if (sm.lateCount >= Number(s.reprimand_late_count || 5)) {
    const ex = await q<any[]>(db.from("dv_discipline").select("id").eq("employee_id", emp.id).eq("kind", "reprimand").eq("month", mr.ym).neq("status", "cancelled"));
    if (!ex.length) {
      const reason = `${ymUz(mr.ym)} oyida ${sm.lateCount} marta kechikdi (jami ${sm.lateMin} daqiqa) — surunkali intizom buzilishi`;
      await q(db.from("dv_discipline").insert({ employee_id: emp.id, kind: "reprimand", month: mr.ym, reason, status: "active" }));
      await notify(emp.id, "reprimand", "⚠️ Sizga XAYFSAN e'lon qilindi", reason + ". Takrorlansa mehnat shartnomasi bekor qilinishi mumkin.");
      await log(emp.id, "Tizim", "Xayfsan e'lon qilindi", reason);
      await tgMsg(s, `⚠️ <b>XAYFSAN</b>\n👤 ${esc(emp.name)}\n${esc(reason)}`);
      const reps = await q<any[]>(db.from("dv_discipline").select("id").eq("employee_id", emp.id).eq("kind", "reprimand").eq("status", "active"));
      const term = await q<any[]>(db.from("dv_discipline").select("id").eq("employee_id", emp.id).eq("kind", "termination").in("status", ["pending", "confirmed"]));
      if (reps.length >= Number(s.termination_after || 2) && !term.length) {
        const r2 = `${reps.length} marta xayfsan olgan — ichki nizom bo'yicha mehnat shartnomasini bekor qilish asosi`;
        await q(db.from("dv_discipline").insert({ employee_id: emp.id, kind: "termination", month: mr.ym, reason: r2, status: "pending" }));
        await notify(emp.id, "termination", "⛔ Mehnat shartnomasi bekor qilinish arafasida", r2 + ". Yakuniy qarorni rahbar qabul qiladi.");
        await log(emp.id, "Tizim", "Shartnomani bekor qilish taklifi", r2);
        await tgMsg(s, `⛔ <b>SHARTNOMANI BEKOR QILISH TAKLIFI</b>\n👤 ${esc(emp.name)}\n${esc(r2)}\n\nIlovadagi «Intizom» bo'limida tasdiqlang yoki bekor qiling.`);
      }
    }
  }
}
const MONTHS_UZ = ["Yanvar", "Fevral", "Mart", "Aprel", "May", "Iyun", "Iyul", "Avgust", "Sentabr", "Oktabr", "Noyabr", "Dekabr"];
const ymUz = (ym: string) => `${MONTHS_UZ[Number(ym.slice(5, 7)) - 1]} ${ym.slice(0, 4)}`;

async function rangeData(from: string, to: string, employee_id?: string) {
  let sq = db.from("dv_shifts").select("*").gte("work_date", from).lte("work_date", to).order("start_at");
  let saq = db.from("dv_sales").select("*").gte("sale_date", from).lte("sale_date", to).order("sale_date");
  let aq = db.from("dv_adjustments").select("*").gte("adj_date", from).lte("adj_date", to).order("adj_date");
  if (employee_id) { sq = sq.eq("employee_id", employee_id); saq = saq.eq("employee_id", employee_id); aq = aq.eq("employee_id", employee_id); }
  const [shifts, sales, adjs] = await Promise.all([q<any[]>(sq), q<any[]>(saq), q<any[]>(aq)]);
  return { shifts, sales, adjs };
}

function monthRange(ym?: string) {
  const m = ym || tdate().slice(0, 7);
  const [y, mo] = m.split("-").map(Number);
  const last = new Date(Date.UTC(y, mo, 0)).getUTCDate();
  return { from: `${m}-01`, to: `${m}-${String(last).padStart(2, "0")}`, ym: m };
}

function publicEmp(e: any) {
  const { pin_hash, ...rest } = e;
  return { ...rest, has_pin: !!pin_hash };
}

// ---------- daily report ----------
async function buildDailyReport(s: any, date: string) {
  const emps = await q<any[]>(db.from("dv_employees").select("*").eq("active", true).order("name"));
  const { shifts, sales, adjs } = await rangeData(date, date);
  let text = `📊 <b>${esc(s.company_name)}</b> — kunlik hisobot\n📅 ${dmy(date)}\n\n`;
  let tSales = 0, tPay = 0, came = 0;
  for (const e of emps) {
    const sh = shifts.filter((x) => x.employee_id === e.id);
    const sa = sales.filter((x) => x.employee_id === e.id);
    const ad = adjs.filter((x) => x.employee_id === e.id);
    if (!sh.length) { text += `❌ <b>${esc(e.name)}</b> — ishga kelmadi\n\n`; continue; }
    came++;
    const sm = summarize(e, s, sh, sa, ad);
    tSales += sm.salesSum; tPay += sm.total;
    const first = sh[0], lastS = sh[sh.length - 1];
    const out = lastS.end_at ? thm(lastS.end_at) : "hali ishda";
    const loc = first.start_ok === false ? ` ⚠️ (${fmt(first.start_dist)} m uzoqda)` : first.start_ok ? " ✅" : "";
    const bn = brOf(s, e)?.name;
    text += `👤 <b>${esc(e.name)}</b>${bn ? ` • ${esc(bn)}` : ""}${loc}\n🕘 ${thm(first.start_at)} → ${out} (${dur(sm.hours * 3600e3)})` +
      (first.late_min > 0 ? `\n⏰ ${first.late_min} daq kechikdi` : "") +
      `\n🛍 Savdo: ${fmt(sm.salesSum)} so'm\n` + payBlock(sm, e, s) +
      `\n💵 Qo'lga tegadi: <b>${fmt(sm.total)} so'm</b>` + izoh(sm) + `\n\n`;
  }
  text += `━━━━━━━━━━━━\n👥 Kelganlar: ${came}/${emps.length}\n🛍 Jami savdo: <b>${fmt(tSales)} so'm</b>\n💵 Jami ish haqi: <b>${fmt(tPay)} so'm</b>`;
  return text;
}

// ---------- handlers ----------
type Ctx = { body: any; s: any; sess?: any; emp?: any };

const publicActions: Record<string, (c: Ctx) => Promise<any>> = {
  async info({ s }) {
    const emps = await q<any[]>(db.from("dv_employees").select("id,name,position,color,pin_hash,photo").eq("active", true).order("name"));
    return {
      company_name: s.company_name, logo: s.logo, admin_name: s.admin_name, has_admin: !!s.admin_pin_hash,
      employees: emps.map((e) => ({ id: e.id, name: e.name, position: e.position, color: e.color, photo: e.photo, has_pin: !!e.pin_hash })),
    };
  },
  async setup_admin({ body, s }) {
    if (s.admin_pin_hash) fail("Rahbar PIN allaqachon o'rnatilgan");
    if (!/^\d{4,6}$/.test(body.pin || "")) fail("PIN 4–6 ta raqam bo'lsin");
    await q(db.from("dv_settings").update({ admin_pin_hash: await sha(body.pin), admin_name: body.name || "Rahbar", company_name: body.company || s.company_name }).eq("id", 1));
    const t = token();
    await q(db.from("dv_sessions").insert({ token: t, role: "admin" }));
    await log(null, "Rahbar", "Tizim sozlandi", "Rahbar PIN o'rnatildi");
    return { token: t, role: "admin" };
  },
  async login({ body, s }) {
    const pin = String(body.pin || "");
    if (body.who === "admin") {
      if (!s.admin_pin_hash || (await sha(pin)) !== s.admin_pin_hash) fail("PIN noto'g'ri");
      const t = token();
      await q(db.from("dv_sessions").insert({ token: t, role: "admin" }));
      await log(null, s.admin_name || "Rahbar", "Tizimga kirdi");
      return { token: t, role: "admin" };
    }
    const e = await q<any>(db.from("dv_employees").select("*").eq("id", body.who).eq("active", true).maybeSingle());
    if (!e) fail("Xodim topilmadi");
    if (!e.pin_hash) fail("Sizga hali PIN berilmagan. Rahbarga murojaat qiling");
    if ((await sha(pin)) !== e.pin_hash) {
      await log(e.id, e.name, "Noto'g'ri PIN kiritildi");
      fail("PIN noto'g'ri");
    }
    const t = token();
    await q(db.from("dv_sessions").insert({ token: t, role: "employee", employee_id: e.id }));
    await log(e.id, e.name, "Tizimga kirdi");
    return { token: t, role: "employee" };
  },
};

const empActions: Record<string, (c: Ctx) => Promise<any>> = {
  async me({ s, emp, body }) {
    const today = tdate();
    const mr = monthRange(body.month);
    const [{ shifts, sales, adjs }, open, tasks, notifs, disc] = await Promise.all([
      rangeData(mr.from, mr.to, emp.id),
      q<any>(db.from("dv_shifts").select("*").eq("employee_id", emp.id).is("end_at", null).order("start_at", { ascending: false }).limit(1).maybeSingle()),
      q<any[]>(db.from("dv_tasks").select("*").eq("employee_id", emp.id).order("created_at", { ascending: false }).limit(100)),
      q<any[]>(db.from("dv_notifications").select("*").eq("employee_id", emp.id).order("created_at", { ascending: false }).limit(50)),
      q<any[]>(db.from("dv_discipline").select("*").eq("employee_id", emp.id).neq("status", "cancelled").order("created_at", { ascending: false })),
    ]);
    const tSh = shifts.filter((x) => x.work_date === today);
    const tSa = sales.filter((x) => x.sale_date === today);
    const tAd = adjs.filter((x) => x.adj_date === today);
    const todaySum = summarize(emp, s, tSh, tSa, tAd);
    const monthSum = summarize(emp, s, shifts, sales, adjs);
    const pct = emp.bonus_percent ?? s.bonus_percent;
    return {
      tasks, notifs, disc, unread: notifs.filter((n) => !n.read).length, rules_text: s.rules_text, ai_on: !!s.ai_key,
      rules: rulesOut(effS(s, emp)),
      server_now: new Date().toISOString(), today, month: mr.ym,
      emp: publicEmp(emp),
      cfg: {
        company_name: s.company_name, logo: s.logo, bonus_percent: Number(pct), lunch_allowance: Number(s.lunch_allowance),
        work_start: effS(s, emp).work_start, work_end: effS(s, emp).work_end, own_schedule: !!(emp.work_start || emp.work_end), branch_name: brOf(s, emp)?.name || null, is_manager: emp.role === "manager", require_location: s.require_location, shop_set: effS(s, emp).shop_lat != null,
        shop_radius: effS(s, emp).shop_radius, ot_rate: Number(emp.overtime_rate ?? 0) || Number(s.overtime_rate || 0) || Number(emp.hourly_rate), late_fine: Number(s.late_fine), work_days_per_month: s.work_days_per_month,
      },
      open, today_sum: todaySum, month_sum: monthSum, shifts, sales, adjs,
      today_sale: tSa[0] || null,
    };
  },
  async checkin({ body, s: s0, emp }) {
    const s = effS(s0, emp);
    const kind = body.kind === "overtime" ? "overtime" : "regular";
    const open = await q<any>(db.from("dv_shifts").select("id,kind").eq("employee_id", emp.id).is("end_at", null).limit(1).maybeSingle());
    if (open && !(kind === "overtime" && open.kind === "regular")) fail(open.kind === "overtime" ? "Siz hozir qo'shimcha ishdasiz" : "Siz allaqachon ishdasiz");
    const lat = Number(body.lat), lng = Number(body.lng);
    const hasLoc = Number.isFinite(lat) && Number.isFinite(lng) && body.lat != null;
    if (s.require_location && !hasLoc) fail("Lokatsiya kerak. Telefoningizda joylashuvga ruxsat bering");
    let dist: number | null = null, ok: boolean | null = null;
    if (hasLoc && s.shop_lat != null) {
      dist = haversine(lat, lng, s.shop_lat, s.shop_lng);
      ok = dist <= s.shop_radius + Math.min(Number(body.acc) || 0, 100);
      if (!ok && s.block_outside) {
        await log(emp.id, emp.name, "Do'kondan tashqarida ishga kelishga urindi", `${dist} m`);
        await tgMsg(s, `🚫 <b>${esc(emp.name)}</b> do'kondan <b>${fmt(dist)} m</b> uzoqda turib «Ishga keldim» bosdi — rad etildi.`);
        if (hasLoc) await tg(s, "sendLocation", { latitude: lat, longitude: lng });
        fail(`Siz do'kondan ${fmt(dist)} m uzoqdasiz. Ishga kelish faqat do'kon hududida mumkin`);
      }
    }
    const now = new Date();
    if (kind === "overtime") {
      if (open) await q(db.from("dv_shifts").update({ end_at: now.toISOString() }).eq("id", open.id));
      const osh = await q<any>(db.from("dv_shifts").insert({
        employee_id: emp.id, work_date: tdate(now), start_at: now.toISOString(), kind: "overtime",
        start_lat: hasLoc ? lat : null, start_lng: hasLoc ? lng : null, start_acc: Number(body.acc) || null, start_dist: dist, start_ok: ok, late_min: 0,
      }).select().single());
      await log(emp.id, emp.name, "Qo'shimcha ishni boshladi", `${thm(now)}${dist != null ? ` • ${dist} m` : ""}`);
      const rate = Number(emp.overtime_rate ?? 0) || Number(s.overtime_rate || 0) || Number(emp.hourly_rate);
      bg(tgMsg(s, `⏱ <b>${esc(emp.name)}</b> qo'shimcha ishni boshladi${s.branch_name ? ` (${esc(s.branch_name)})` : ""}\n🕘 ${thm(now)} • ${fmt(rate)} so'm/soat${dist != null ? `\n${ok ? "✅" : "⚠️"} Masofa: ${fmt(dist)} m` : ""}`));
      return { shift: osh, dist, ok, late: 0, early: 0, overtime: true };
    }
    const late = lateMinutes(s, now);
    const sh = await q<any>(db.from("dv_shifts").insert({
      employee_id: emp.id, work_date: tdate(now), start_at: now.toISOString(),
      start_lat: hasLoc ? lat : null, start_lng: hasLoc ? lng : null, start_acc: Number(body.acc) || null,
      start_dist: dist, start_ok: ok, late_min: late,
    }).select().single());
    await log(emp.id, emp.name, "Ishga keldi", `${thm(now)}${dist != null ? ` • ${dist} m` : ""}${late ? ` • ${late} daq kechikdi` : ""}`);
    const locLine = dist == null ? (hasLoc ? "📍 Do'kon lokatsiyasi sozlanmagan" : "📍 Lokatsiya yuborilmadi")
      : ok ? `✅ Do'kon hududida (${fmt(dist)} m)` : `⚠️ <b>DIQQAT: do'kondan ${fmt(dist)} m uzoqda!</b> Soxta davomat bo'lishi mumkin`;
    const isLate = late >= Number(s.late_grace_min ?? 2);
    const earlyMin = Math.round((schedAt(tdate(now), s.work_start) - now.getTime()) / 60000);
    const isEarly = earlyMin >= Number(s.early_min || 5) && Number(s.early_bonus) > 0;
    const alreadyToday = await q<any[]>(db.from("dv_shifts").select("id").eq("employee_id", emp.id).eq("work_date", tdate(now)).eq("kind", "regular"));
    const firstToday = alreadyToday.length <= 1;
    bg((async () => {
    await tgMsg(s, `🟢 <b>${esc(emp.name)}</b> ishga keldi${s.branch_name ? `\n🏬 ${esc(s.branch_name)}` : ""}\n🕘 ${thm(now)} • ${dmy(tdate(now))}` +
      (firstToday && isLate ? `\n⏰ ${late} daqiqa kechikdi — jarima ${fmt(s.late_fine)} so'm` : "") +
      (firstToday && isEarly ? `\n🌟 ${earlyMin} daqiqa erta keldi — bonus ${fmt(s.early_bonus)} so'm` : "") + `\n${locLine}`);
    if (hasLoc) await tg(s, "sendLocation", { latitude: lat, longitude: lng });
    if (firstToday && isLate) {
      await notify(emp.id, "fine", "Kechikish jarimasi", `${late} daqiqa kechikdingiz — ${fmt(s.late_fine)} so'm jarima yozildi`);
      await checkDiscipline(s, emp);
    }
    if (firstToday && isEarly) await notify(emp.id, "bonus", "Erta kelish bonusi 🌟", `${earlyMin} daqiqa erta keldingiz — ${fmt(s.early_bonus)} so'm bonus`);
    })());
    return { shift: sh, dist, ok, late: firstToday && isLate ? late : 0, early: firstToday && isEarly ? earlyMin : 0 };
  },
  async checkout({ body, s: s0, emp }) {
    const s = effS(s0, emp);
    const open = await q<any>(db.from("dv_shifts").select("*").eq("employee_id", emp.id).is("end_at", null).order("start_at", { ascending: false }).limit(1).maybeSingle());
    if (!open) fail("Siz hozir ishda emassiz");
    const lat = Number(body.lat), lng = Number(body.lng);
    const hasLoc = body.lat != null && Number.isFinite(lat);
    let dist: number | null = null, ok: boolean | null = null;
    if (hasLoc && s.shop_lat != null) { dist = haversine(lat, lng, s.shop_lat, s.shop_lng); ok = dist <= s.shop_radius + Math.min(Number(body.acc) || 0, 100); }
    const now = new Date();
    await q(db.from("dv_shifts").update({ end_at: now.toISOString(), end_lat: hasLoc ? lat : null, end_lng: hasLoc ? lng : null, end_dist: dist, end_ok: ok }).eq("id", open.id));
    const ms = now.getTime() - new Date(open.start_at).getTime();
    const today = tdate();
    const { shifts, sales, adjs } = await rangeData(today, today, emp.id);
    const sm = summarize(emp, s, shifts, sales, adjs);
    const isOt = open.kind === "overtime";
    await log(emp.id, emp.name, isOt ? "Qo'shimcha ishni tugatdi" : "Ishdan ketdi", `${thm(now)} • ${dur(ms)}`);
    bg(tgMsg(s, `🔴 <b>${esc(emp.name)}</b> ${isOt ? "qo'shimcha ishni tugatdi" : "ishdan ketdi"}${s.branch_name ? ` (${esc(s.branch_name)})` : ""}\n🕘 ${thm(open.start_at)} → ${thm(now)} (${dur(ms)})${dist != null ? `\n${ok ? "✅" : "⚠️"} Masofa: ${fmt(dist)} m` : ""}\n🛍 Savdo: ${fmt(sm.salesSum)} so'm\n${payBlock(sm, emp, s)}\n💵 Bugun qo'lga tegadi: <b>${fmt(sm.total)} so'm</b>${izoh(sm)}`));
    return { worked_ms: ms, today_sum: sm };
  },
  async save_sale({ body, s, emp }) {
    const amount = Math.max(0, Math.round(Number(body.amount) || 0));
    const pct = Number(emp.bonus_percent ?? s.bonus_percent);
    const date = tdate();
    const bonus = Math.round((amount * pct) / 100);
    const prev = await q<any>(db.from("dv_sales").select("amount").eq("employee_id", emp.id).eq("sale_date", date).maybeSingle());
    await q(db.from("dv_sales").upsert({ employee_id: emp.id, sale_date: date, amount, bonus, note: body.note || null }, { onConflict: "employee_id,sale_date" }));
    await log(emp.id, emp.name, prev ? "Savdoni o'zgartirdi" : "Kunlik savdo kiritdi", prev ? `${fmt(prev.amount)} → ${fmt(amount)} so'm` : `${fmt(amount)} so'm (bonus ${fmt(bonus)})`);
    return { amount, bonus };
  },
  async send_report({ body, s, emp }) {
    const today = tdate();
    const { shifts, sales, adjs } = await rangeData(today, today, emp.id);
    const sm = summarize(emp, s, shifts, sales, adjs);
    const first = shifts[0], lastS = shifts[shifts.length - 1];
    let text = `📝 <b>${esc(emp.name)}</b> — kunlik hisobot\n📅 ${dmy(today)}\n\n`;
    text += first ? `🕘 ${thm(first.start_at)} → ${lastS.end_at ? thm(lastS.end_at) : "hali ishda"}\n⏱ Ishlagan: ${dur(sm.hours * 3600e3)}\n` : "🕘 Bugun ishga kelish belgilanmagan\n";
    text += `🛍 Savdo: <b>${fmt(sm.salesSum)} so'm</b>\n` + payBlock(sm, emp, s) + "\n";
    text += `💵 Bugun qo'lga tegadi: <b>${fmt(sm.total)} so'm</b>` + izoh(sm);
    if (body.comment) text += `\n\n💬 ${esc(String(body.comment).slice(0, 800))}`;
    const r = await tgMsg(s, text);
    await log(emp.id, emp.name, "Kunlik hisobot yubordi", r.ok ? "Telegram ✓" : "Yuborilmadi");
    if (!r.ok) fail("Telegramga yuborilmadi: " + (r.description || "bot sozlanmagan"));
    return { sent: true };
  },
  async task_accept({ body, s, emp }) {
    const t = await q<any>(db.from("dv_tasks").select("*").eq("id", body.id).eq("employee_id", emp.id).single());
    if (t.status !== "new") fail("Vazifa allaqachon tasdiqlangan");
    await q(db.from("dv_tasks").update({ status: "accepted", accepted_at: new Date().toISOString() }).eq("id", t.id));
    await db.from("dv_notifications").update({ read: true }).eq("employee_id", emp.id).eq("ref_id", t.id);
    await log(emp.id, emp.name, "Vazifani qabul qildi", t.title);
    bg(tgMsg(s, `✅ <b>${esc(emp.name)}</b> vazifani qabul qildi va unga javobgar:\n📌 ${esc(t.title)}`));
    return { ok: true };
  },
  async task_done({ body, s, emp }) {
    const t = await q<any>(db.from("dv_tasks").select("*").eq("id", body.id).eq("employee_id", emp.id).single());
    if (t.status === "new") fail("Avval vazifani tasdiqlang");
    await q(db.from("dv_tasks").update({ status: "done", done_at: new Date().toISOString(), employee_note: body.note || null }).eq("id", t.id));
    await log(emp.id, emp.name, "Vazifani bajardi", t.title);
    bg(tgMsg(s, `🏁 <b>${esc(emp.name)}</b> vazifani bajardi:\n📌 ${esc(t.title)}${body.note ? `\n💬 ${esc(body.note)}` : ""}`));
    return { ok: true };
  },
  async notif_read({ emp }) {
    await db.from("dv_notifications").update({ read: true }).eq("employee_id", emp.id).eq("read", false);
    return { ok: true };
  },
  async ai_chat({ body, s, emp }) { return await aiChat(s, "employee", emp, String(body.message || "")); },
  async ai_history({ emp }) { return await aiHistory(emp.id); },
  async ai_clear({ emp }) { await db.from("dv_ai_messages").delete().eq("owner", emp.id); return { ok: true }; },
  async insights({ s, emp }) { return empInsights(effS(s, emp), await empData(s, emp)); },
  async set_photo({ body, emp }) {
    const ph = body.photo ? String(body.photo) : null;
    if (ph && (!ph.startsWith("data:image/") || ph.length > 200000)) fail("Rasm noto'g'ri yoki juda katta");
    await q(db.from("dv_employees").update({ photo: ph }).eq("id", emp.id));
    await log(emp.id, emp.name, ph ? "Profil rasmini o'zgartirdi" : "Profil rasmini o'chirdi");
    return { ok: true };
  },
  async change_pin({ body, emp }) {
    if ((await sha(String(body.old || ""))) !== emp.pin_hash) fail("Eski PIN noto'g'ri");
    if (!/^\d{4,6}$/.test(body.pin || "")) fail("Yangi PIN 4–6 ta raqam bo'lsin");
    await q(db.from("dv_employees").update({ pin_hash: await sha(body.pin) }).eq("id", emp.id));
    await log(emp.id, emp.name, "PIN kodni o'zgartirdi");
    return { ok: true };
  },
};

const adminActions: Record<string, (c: Ctx) => Promise<any>> = {
  async dashboard({ s }) {
    const today = tdate();
    const from14 = tdate(new Date(Date.now() - 13 * 864e5));
    const mr = monthRange();
    const from = from14 < mr.from ? from14 : mr.from;
    const emps = await q<any[]>(db.from("dv_employees").select("*").eq("active", true).order("name"));
    const { shifts, sales, adjs } = await rangeData(from, today);
    const activity = await q<any[]>(db.from("dv_activity").select("*").order("created_at", { ascending: false }).limit(25));
    const per = emps.map((e) => {
      const sh = shifts.filter((x) => x.employee_id === e.id);
      const sa = sales.filter((x) => x.employee_id === e.id);
      const ad = adjs.filter((x) => x.employee_id === e.id);
      const tsh = sh.filter((x) => x.work_date === today);
      const msh = sh.filter((x) => x.work_date >= mr.from);
      return {
        emp: publicEmp(e),
        status: tsh.some((x) => !x.end_at) ? "in" : tsh.length ? "out" : "absent",
        today_shifts: tsh,
        today: summarize(e, s, tsh, sa.filter((x) => x.sale_date === today), ad.filter((x) => x.adj_date === today)),
        month: summarize(e, s, msh, sa.filter((x) => x.sale_date >= mr.from), ad.filter((x) => x.adj_date >= mr.from)),
      };
    });
    const days: any[] = [];
    for (let i = 13; i >= 0; i--) {
      const d = tdate(new Date(Date.now() - i * 864e5));
      const sh = shifts.filter((x) => x.work_date === d);
      days.push({
        date: d,
        sales: sales.filter((x) => x.sale_date === d).reduce((a, x) => a + Number(x.amount), 0),
        hours: sh.reduce((a, x) => a + ((x.end_at ? new Date(x.end_at).getTime() : Date.now()) - new Date(x.start_at).getTime()) / 3600e3, 0),
        present: new Set(sh.map((x) => x.employee_id)).size,
      });
    }
    return { today, month: mr.ym, per, days, activity, cfg: cfgOut(s) };
  },
  async employees() {
    const emps = await q<any[]>(db.from("dv_employees").select("*").order("active", { ascending: false }).order("name"));
    return emps.map(publicEmp);
  },
  async save_employee({ body }) {
    const e = body.employee || {};
    if (!String(e.name || "").trim()) fail("Ism kiriting");
    const row: any = {
      name: String(e.name).trim(), phone: e.phone || null, position: e.position || null, color: e.color || "#10b981",
      pay_type: ["hourly", "daily", "monthly"].includes(e.pay_type) ? e.pay_type : "hourly",
      hourly_rate: Number(e.hourly_rate) || 0, daily_rate: Number(e.daily_rate) || 0, monthly_salary: Number(e.monthly_salary) || 0,
      bonus_percent: e.bonus_percent === "" || e.bonus_percent == null ? null : Number(e.bonus_percent),
      overtime_rate: e.overtime_rate === "" || e.overtime_rate == null ? null : Number(e.overtime_rate),
      work_start: HM(e.work_start), work_end: HM(e.work_end),
      branch_id: e.branch_id || null,
      active: e.active !== false,
    };
    if (e.photo !== undefined) { if (e.photo && e.photo.length > 200000) fail("Rasm juda katta"); row.photo = e.photo || null; }
    if (e.pin) { if (!/^\d{4,6}$/.test(e.pin)) fail("PIN 4–6 ta raqam bo'lsin"); row.pin_hash = await sha(e.pin); }
    let saved;
    if (e.id) { saved = await q(db.from("dv_employees").update(row).eq("id", e.id).select().single()); await log(e.id, "Rahbar", "Xodim ma'lumotlari tahrirlandi", row.name); }
    else { saved = await q<any>(db.from("dv_employees").insert(row).select().single()); await log(saved.id, "Rahbar", "Yangi xodim qo'shildi", row.name); }
    return publicEmp(saved);
  },
  async delete_employee({ body }) {
    await q(db.from("dv_employees").update({ active: false }).eq("id", body.id));
    await q(db.from("dv_sessions").delete().eq("employee_id", body.id));
    await log(body.id, "Rahbar", "Xodim o'chirildi (arxivga)");
    return { ok: true };
  },
  async employee_stats({ body, s }) {
    const e = await q<any>(db.from("dv_employees").select("*").eq("id", body.id).single());
    const mr = monthRange(body.month);
    const { shifts, sales, adjs } = await rangeData(mr.from, mr.to, e.id);
    const activity = await q<any[]>(db.from("dv_activity").select("*").eq("employee_id", e.id).order("created_at", { ascending: false }).limit(60));
    return { emp: publicEmp(e), month: mr.ym, from: mr.from, to: mr.to, sum: summarize(e, s, shifts, sales, adjs), shifts, sales, adjs, activity };
  },
  async report({ body, s }) {
    const from = body.from || monthRange().from, to = body.to || tdate();
    const emps = await q<any[]>(db.from("dv_employees").select("*").order("name"));
    const { shifts, sales, adjs } = await rangeData(from, to);
    const rows = emps.map((e) => ({
      emp: publicEmp(e),
      sum: summarize(e, s, shifts.filter((x) => x.employee_id === e.id), sales.filter((x) => x.employee_id === e.id), adjs.filter((x) => x.employee_id === e.id)),
    })).filter((r) => r.emp.active || r.sum.days > 0);
    return { from, to, rows, shifts, sales, adjs };
  },
  async save_shift({ body, s }) {
    const x = body.shift;
    const se = await q<any>(db.from("dv_employees").select("work_start,work_end").eq("id", x.employee_id).single());
    s = effS(s, se);
    const start = new Date(x.start_at);
    if (isNaN(start.getTime())) fail("Boshlanish vaqti noto'g'ri");
    const row: any = { start_at: start.toISOString(), end_at: x.end_at ? new Date(x.end_at).toISOString() : null, work_date: tdate(start), note: x.note || null, edited_by_admin: true, kind: x.kind === "overtime" ? "overtime" : "regular", late_min: x.kind === "overtime" ? 0 : lateMinutes(s, start), ot_override_min: x.ot_override_min === "" || x.ot_override_min == null ? null : Math.max(0, Math.round(Number(x.ot_override_min))) };
    if (row.end_at && new Date(row.end_at) <= start) fail("Tugash vaqti boshlanishdan keyin bo'lsin");
    if (x.id) await q(db.from("dv_shifts").update(row).eq("id", x.id));
    else await q(db.from("dv_shifts").insert({ ...row, employee_id: x.employee_id }));
    await log(x.employee_id, "Rahbar", x.id ? "Ish vaqti tahrirlandi" : "Ish vaqti qo'lda qo'shildi", `${dmy(row.work_date)} ${thm(start)}${row.end_at ? "–" + thm(row.end_at) : ""}`);
    return { ok: true };
  },
  async delete_shift({ body }) {
    const sh = await q<any>(db.from("dv_shifts").select("*").eq("id", body.id).single());
    await q(db.from("dv_shifts").delete().eq("id", body.id));
    await log(sh.employee_id, "Rahbar", "Ish vaqti o'chirildi", dmy(sh.work_date));
    return { ok: true };
  },
  async save_adjustment({ body }) {
    const a = body.adj;
    if (!(Number(a.amount) > 0)) fail("Summani kiriting");
    const row = { employee_id: a.employee_id, kind: a.kind, amount: Math.round(Number(a.amount)), reason: a.reason || null, adj_date: a.adj_date || tdate() };
    if (a.id) await q(db.from("dv_adjustments").update(row).eq("id", a.id));
    else await q(db.from("dv_adjustments").insert(row));
    const label = { bonus: "Bonus", fine: "Jarima", advance: "Avans", lunch: "Obed puli" }[a.kind as string] || a.kind;
    if (!a.id) await notify(a.employee_id, a.kind === "bonus" ? "bonus" : "fine", a.kind === "bonus" ? "🎁 Sizga bonus yozildi" : a.kind === "fine" ? "🔻 Sizga jarima yozildi" : a.kind === "lunch" ? "🍽 Obed puli berildi (oy oxirida hisobdan chiqariladi)" : "💸 Avans berildi", `${fmt(row.amount)} so'm${row.reason ? " — Asos: " + row.reason : ""}`);
    await log(a.employee_id, "Rahbar", `${label} ${a.id ? "tahrirlandi" : "berildi"}`, `${fmt(row.amount)} so'm${row.reason ? " — " + row.reason : ""}`);
    return { ok: true };
  },
  async delete_adjustment({ body }) {
    const a = await q<any>(db.from("dv_adjustments").select("*").eq("id", body.id).single());
    await q(db.from("dv_adjustments").delete().eq("id", body.id));
    await log(a.employee_id, "Rahbar", "Bonus/jarima o'chirildi", `${fmt(a.amount)} so'm`);
    return { ok: true };
  },
  async save_sale_admin({ body, s }) {
    const x = body.sale;
    const e = await q<any>(db.from("dv_employees").select("*").eq("id", x.employee_id).single());
    const amount = Math.max(0, Math.round(Number(x.amount) || 0));
    const bonus = Math.round((amount * Number(e.bonus_percent ?? s.bonus_percent)) / 100);
    await q(db.from("dv_sales").upsert({ employee_id: e.id, sale_date: x.sale_date, amount, bonus, note: x.note || null }, { onConflict: "employee_id,sale_date" }));
    await log(e.id, "Rahbar", "Savdo tahrirlandi", `${dmy(x.sale_date)}: ${fmt(amount)} so'm`);
    return { ok: true };
  },
  async delete_sale({ body }) {
    const x = await q<any>(db.from("dv_sales").select("*").eq("id", body.id).single());
    await q(db.from("dv_sales").delete().eq("id", body.id));
    await log(x.employee_id, "Rahbar", "Savdo o'chirildi", dmy(x.sale_date));
    return { ok: true };
  },
  async activity({ body }) {
    let qq = db.from("dv_activity").select("*").order("created_at", { ascending: false }).limit(Math.min(Number(body.limit) || 150, 500));
    if (body.employee_id) qq = qq.eq("employee_id", body.employee_id);
    return await q(qq);
  },
  async get_settings({ s }) { return cfgOut(s); },
  // ---- filiallar
  async branches({ s }) {
    const mr = monthRange(), today = tdate();
    const emps = await q<any[]>(db.from("dv_employees").select("*").eq("active", true).order("name"));
    const { shifts, sales, adjs } = await rangeData(mr.from, mr.to);
    const nm = nowMin();
    const groups = [...s.branches, { id: null, name: "Filialsiz (asosiy do'kon)", virtual: true, lat: s.shop_lat, lng: s.shop_lng, radius: s.shop_radius }];
    const out = groups.map((b: any) => {
      const be = emps.filter((e) => (e.branch_id || null) === b.id);
      let mSales = 0, tSales = 0, fund = 0, lates = 0, fines = 0, inNow = 0, absent = 0, came = 0, sus = 0;
      const staff = be.map((e) => {
        const sh = shifts.filter((x) => x.employee_id === e.id), sa = sales.filter((x) => x.employee_id === e.id), ad = adjs.filter((x) => x.employee_id === e.id);
        const tsh = sh.filter((x) => x.work_date === today);
        const sm = summarize(e, s, sh, sa, ad);
        const tS = sa.filter((x) => x.sale_date === today).reduce((a, x) => a + Number(x.amount), 0);
        mSales += sm.salesSum; tSales += tS; fund += sm.total; lates += sm.lateCount; fines += sm.finesTotal;
        const st = tsh.some((x) => !x.end_at) ? "in" : tsh.length ? "out" : "absent";
        if (st === "in") inNow++;
        if (tsh.length) came++;
        if (!tsh.length && nm > toMin(effS(s, e).work_start) + 15) absent++;
        if (tsh.some((x) => x.start_ok === false)) sus++;
        return { emp: publicEmp(e), status: st, first: tsh[0]?.start_at || null, late: tsh[0]?.late_min || 0, start_ok: tsh[0]?.start_ok ?? null, today_sales: tS, month_total: sm.total };
      });
      if (b.virtual && !be.length) return null;
      return { ...b, staff, stats: { count: be.length, inNow, came, absent, sus, tSales, mSales, fund, lates, fines }, manager: be.find((e) => e.id === b.manager_id) ? publicEmp(be.find((e) => e.id === b.manager_id)) : null };
    }).filter(Boolean);
    return { today, month: mr.ym, branches: out };
  },
  async save_branch({ body, s }) {
    const b = body.branch || {};
    if (!String(b.name || "").trim()) fail("Filial nomini kiriting");
    const row: any = {
      name: String(b.name).trim(), address: b.address || null, phone: b.phone || null, color: b.color || "#10b981",
      work_start: HM(b.work_start), work_end: HM(b.work_end),
      lat: b.lat === "" || b.lat == null ? null : Number(b.lat), lng: b.lng === "" || b.lng == null ? null : Number(b.lng),
      radius: Number(b.radius) || 150, manager_id: b.manager_id || null,
    };
    let id = b.id;
    if (id) await q(db.from("dv_branches").update(row).eq("id", id));
    else id = (await q<any>(db.from("dv_branches").insert(row).select().single())).id;
    // eski rahbar(lar)ni oddiy xodimga qaytarish, yangisini tayinlash
    await q(db.from("dv_employees").update({ role: "employee" }).eq("branch_id", id).eq("role", "manager").neq("id", row.manager_id || "00000000-0000-0000-0000-000000000000"));
    if (row.manager_id) {
      const m = b.manager || {};
      const upd: any = { role: "manager", branch_id: id };
      if (m.pay_type && ["hourly", "daily", "monthly"].includes(m.pay_type)) upd.pay_type = m.pay_type;
      if (m.rate !== undefined && m.rate !== "") {
        const r = Number(m.rate) || 0;
        if ((m.pay_type || "monthly") === "monthly") upd.monthly_salary = r; else if (m.pay_type === "daily") upd.daily_rate = r; else upd.hourly_rate = r;
      }
      if (m.work_start !== undefined) upd.work_start = HM(m.work_start);
      if (m.work_end !== undefined) upd.work_end = HM(m.work_end);
      await q(db.from("dv_employees").update(upd).eq("id", row.manager_id));
    }
    if (Array.isArray(b.employee_ids)) {
      await q(db.from("dv_employees").update({ branch_id: null }).eq("branch_id", id).not("id", "in", `(${[...b.employee_ids, row.manager_id].filter(Boolean).join(",") || "00000000-0000-0000-0000-000000000000"})`));
      if (b.employee_ids.length) await q(db.from("dv_employees").update({ branch_id: id }).in("id", b.employee_ids));
    }
    await log(row.manager_id, s.admin_name || "Rahbar", b.id ? "Filial tahrirlandi" : "Yangi filial qo'shildi", row.name);
    return { ok: true, id };
  },
  async delete_branch({ body, s }) {
    const b = await q<any>(db.from("dv_branches").select("*").eq("id", body.id).single());
    await q(db.from("dv_employees").update({ role: "employee" }).eq("branch_id", body.id).eq("role", "manager"));
    await q(db.from("dv_branches").delete().eq("id", body.id));
    await log(null, s.admin_name || "Rahbar", "Filial o'chirildi", b.name);
    return { ok: true };
  },
  // ---- vazifalar
  async tasks() {
    return await q(db.from("dv_tasks").select("*").order("created_at", { ascending: false }).limit(300));
  },
  async save_task({ body, s }) {
    const t = body.task || {};
    if (!String(t.title || "").trim()) fail("Vazifa nomini kiriting");
    const ids: string[] = t.id ? [t.employee_id] : (Array.isArray(t.employee_ids) && t.employee_ids.length ? t.employee_ids : [t.employee_id]).filter(Boolean);
    if (!ids.length) fail("Xodimni tanlang");
    const row: any = { title: String(t.title).trim(), description: t.description || null, priority: t.priority || "normal", due_at: t.due_at || null };
    if (t.id) {
      await q(db.from("dv_tasks").update(row).eq("id", t.id));
      await log(t.employee_id, "Rahbar", "Vazifa tahrirlandi", row.title);
      return { ok: true };
    }
    const emps = await q<any[]>(db.from("dv_employees").select("id,name").in("id", ids));
    for (const e of emps) {
      const ins = await q<any>(db.from("dv_tasks").insert({ ...row, employee_id: e.id }).select().single());
      await notify(e.id, "task", "📌 Yangi vazifa", row.title + (row.due_at ? ` — muddat: ${dmy(tdate(new Date(row.due_at)))} ${thm(row.due_at)}` : ""), ins.id);
      await log(e.id, "Rahbar", "Vazifa berildi", row.title);
    }
    return { ok: true, count: emps.length };
  },
  async delete_task({ body }) {
    const t = await q<any>(db.from("dv_tasks").select("*").eq("id", body.id).single());
    await q(db.from("dv_tasks").delete().eq("id", body.id));
    await db.from("dv_notifications").delete().eq("ref_id", body.id);
    await log(t.employee_id, "Rahbar", "Vazifa o'chirildi", t.title);
    return { ok: true };
  },
  // ---- intizom
  async discipline({ s }) {
    const mr = monthRange();
    const emps = await q<any[]>(db.from("dv_employees").select("*").eq("active", true).order("name"));
    const { shifts, sales, adjs } = await rangeData(mr.from, mr.to);
    const recs = await q<any[]>(db.from("dv_discipline").select("*").order("created_at", { ascending: false }));
    const rows = emps.map((e) => {
      const sm = summarize(e, s, shifts.filter((x) => x.employee_id === e.id), sales.filter((x) => x.employee_id === e.id), adjs.filter((x) => x.employee_id === e.id));
      return { emp: publicEmp(e), sum: sm, recs: recs.filter((r) => r.employee_id === e.id) };
    });
    return { month: mr.ym, rows, rules: rulesOut(s) };
  },
  async discipline_action({ body, s }) {
    const r = await q<any>(db.from("dv_discipline").select("*").eq("id", body.id).single());
    const e = await q<any>(db.from("dv_employees").select("*").eq("id", r.employee_id).single());
    if (body.op === "cancel") {
      await q(db.from("dv_discipline").update({ status: "cancelled" }).eq("id", r.id));
      await notify(e.id, "info", r.kind === "reprimand" ? "Xayfsan bekor qilindi" : "Shartnomani bekor qilish to'xtatildi", "Rahbar qarori bilan");
      await log(e.id, "Rahbar", r.kind === "reprimand" ? "Xayfsan bekor qilindi" : "Shartnoma bekor qilish rad etildi");
    } else if (body.op === "confirm" && r.kind === "termination") {
      await q(db.from("dv_discipline").update({ status: "confirmed" }).eq("id", r.id));
      await q(db.from("dv_employees").update({ active: false }).eq("id", e.id));
      await q(db.from("dv_sessions").delete().eq("employee_id", e.id));
      await log(e.id, "Rahbar", "Mehnat shartnomasi bekor qilindi", r.reason || "");
      await tgMsg(s, `⛔ <b>${esc(e.name)}</b> bilan mehnat shartnomasi bekor qilindi.`);
    }
    return { ok: true };
  },
  async add_reprimand({ body, s }) {
    const e = await q<any>(db.from("dv_employees").select("*").eq("id", body.employee_id).single());
    const reason = String(body.reason || "Intizom buzilishi");
    await q(db.from("dv_discipline").insert({ employee_id: e.id, kind: "reprimand", month: tdate().slice(0, 7), reason, status: "active", auto: false }));
    await notify(e.id, "reprimand", "⚠️ Sizga XAYFSAN e'lon qilindi", reason);
    await log(e.id, "Rahbar", "Xayfsan e'lon qilindi", reason);
    await tgMsg(s, `⚠️ <b>XAYFSAN</b> (rahbar qarori)\n👤 ${esc(e.name)}\n${esc(reason)}`);
    return { ok: true };
  },
  // ---- AI
  async insights({ s }) { return adminInsights(s, await adminData(s)); },
  async ai_chat({ body, s }) { return await aiChat(s, "admin", null, String(body.message || "")); },
  async ai_history() { return await aiHistory("admin"); },
  async ai_clear() { await db.from("dv_ai_messages").delete().eq("owner", "admin"); return { ok: true }; },
  async ai_memory() { return await q(db.from("dv_ai_memory").select("*").order("created_at", { ascending: false }).limit(300)); },
  async ai_memory_add({ body }) {
    if (!String(body.content || "").trim()) fail("Matn kiriting");
    await q(db.from("dv_ai_memory").insert({ scope: body.scope === "admin" ? "admin" : "global", content: String(body.content).trim().slice(0, 4000), source: "rahbar" }));
    return { ok: true };
  },
  async ai_memory_delete({ body }) { await q(db.from("dv_ai_memory").delete().eq("id", body.id)); return { ok: true }; },
  async save_settings({ body, s }) {
    const c = body.settings || {};
    const row: any = {};
    const nums = ["shop_radius", "bonus_percent", "lunch_allowance", "late_fine", "work_days_per_month", "report_hour", "late_grace_min", "streak_days", "streak_percent", "max_penalty_percent", "reprimand_late_count", "termination_after", "early_min", "early_bonus", "overtime_rate", "overtime_min"];
    for (const k of nums) if (c[k] !== undefined && c[k] !== "") row[k] = Number(c[k]);
    for (const k of ["company_name", "admin_name", "work_start", "work_end", "ai_model"]) if (c[k] !== undefined) row[k] = String(c[k]).trim();
    if (c.rules_text !== undefined) row.rules_text = String(c.rules_text).slice(0, 30000);
    if (c.ai_key) row.ai_key = String(c.ai_key).trim();
    if (c.clear_ai) row.ai_key = null;
    for (const k of ["require_location", "block_outside"]) if (c[k] !== undefined) row[k] = !!c[k];
    if (c.logo !== undefined) { if (c.logo && c.logo.length > 400000) fail("Logo juda katta"); row.logo = c.logo || null; }
    if (c.shop_lat !== undefined) { row.shop_lat = c.shop_lat === null ? null : Number(c.shop_lat); row.shop_lng = c.shop_lng === null ? null : Number(c.shop_lng); }
    if (c.bot_token) row.bot_token = String(c.bot_token).trim();
    if (c.clear_bot) { row.bot_token = null; row.boss_chat_id = null; }
    if (c.admin_pin) {
      if ((await sha(String(c.admin_pin_old || ""))) !== s.admin_pin_hash) fail("Eski rahbar PIN noto'g'ri");
      if (!/^\d{4,6}$/.test(c.admin_pin)) fail("PIN 4–6 ta raqam bo'lsin");
      row.admin_pin_hash = await sha(c.admin_pin);
    }
    row.updated_at = new Date().toISOString();
    const saved = await q(db.from("dv_settings").update(row).eq("id", 1).select().single());
    const changed = Object.keys(row).filter((k) => k !== "updated_at").map((k) => ({ company_name: "nom", logo: "logo", shop_lat: "do'kon lokatsiyasi", bot_token: "Telegram bot", admin_pin_hash: "rahbar PIN", bonus_percent: "bonus %", lunch_allowance: "obed puli", late_fine: "kechikish jarimasi", work_start: "ish boshlanishi", work_end: "ish tugashi", shop_radius: "radius", report_hour: "hisobot vaqti", rules_text: "kompaniya nizomi", ai_key: "AI kaliti", late_grace_min: "kechikish chegarasi", streak_percent: "ketma-ket jarima %", early_bonus: "erta kelish bonusi", overtime_rate: "qo'shimcha soat haqi", reprimand_late_count: "xayfsan chegarasi" } as any)[k]).filter(Boolean);
    await log(null, s.admin_name || "Rahbar", "Sozlamalar o'zgartirildi", [...new Set(changed)].join(", "));
    return cfgOut(saved);
  },
  async tg_detect({ s, body }) {
    const tokenV = body.bot_token || s.bot_token;
    if (!tokenV) fail("Avval bot tokenini kiriting");
    const me = await (await fetch(`https://api.telegram.org/bot${tokenV}/getMe`)).json();
    if (!me.ok) fail("Bot token noto'g'ri");
    // maxfiy ulash kodi: faqat shu kod bilan /start bosgan odam rahbar sifatida ulanadi
    const code = (await sha("tglink:" + (s.cron_secret || "dv"))).slice(0, 12);
    if (body.step === "link") return { bot: me.result.username, link: `https://t.me/${me.result.username}?start=${code}` };
    await fetch(`https://api.telegram.org/bot${tokenV}/deleteWebhook`);
    const up = await (await fetch(`https://api.telegram.org/bot${tokenV}/getUpdates?limit=100`)).json();
    const ups = (up.result || []) as any[];
    const mine = ups.filter((u) => u.message && u.message.chat?.type === "private" && String(u.message.text || "").trim() === `/start ${code}`);
    const hit = mine[mine.length - 1];
    if (ups.length) await fetch(`https://api.telegram.org/bot${tokenV}/getUpdates?offset=${ups[ups.length - 1].update_id + 1}&limit=1`);
    if (!hit) fail("Tasdiq topilmadi. Avval «1. Botni ochish» tugmasini bosing, Telegramda START ni bosing, keyin «2. Ulash va tekshirish» ni bosing");
    const chat = hit.message.chat;
    const row: any = { bot_token: tokenV, boss_chat_id: String(chat.id) };
    await q(db.from("dv_settings").update(row).eq("id", 1));
    const s2 = { ...s, ...row };
    await tgMsg(s2, `✅ <b>${esc(s.company_name)}</b> davomat tizimi ulandi!\nEndi barcha hisobotlar faqat shu chatga keladi. Botga boshqa odam /start bossa ham unga hech narsa yuborilmaydi.`);
    await log(null, s.admin_name || "Rahbar", "Telegram bot ulandi", [chat.first_name, chat.last_name].filter(Boolean).join(" ") + (chat.username ? ` (@${chat.username})` : ""));
    return { bot: me.result.username, found: true, chat_name: [chat.first_name, chat.last_name].filter(Boolean).join(" ") + (chat.username ? ` @${chat.username}` : "") };
  },
  async tg_test({ s }) {
    const r = await tgMsg(s, `🔔 Sinov xabari — ${esc(s.company_name)}\nBot to'g'ri ishlayapti ✅`);
    if (!r.ok) fail("Yuborilmadi: " + (r.description || ""));
    return { ok: true };
  },
  async send_daily_now({ s, body }) {
    const r = await tgMsg(s, await buildDailyReport(s, body.date || tdate()));
    if (!r.ok) fail("Yuborilmadi: " + (r.description || "bot sozlanmagan"));
    await log(null, s.admin_name || "Rahbar", "Kunlik hisobot qo'lda yuborildi");
    return { ok: true };
  },
};

function rulesOut(s: any) {
  return {
    work_start: s.work_start, work_end: s.work_end, late_grace_min: s.late_grace_min, late_fine: Number(s.late_fine),
    streak_days: s.streak_days, streak_percent: Number(s.streak_percent), max_penalty_percent: Number(s.max_penalty_percent),
    reprimand_late_count: s.reprimand_late_count, termination_after: s.termination_after, early_min: s.early_min,
    early_bonus: Number(s.early_bonus), overtime_rate: Number(s.overtime_rate), overtime_min: s.overtime_min,
    bonus_percent: Number(s.bonus_percent), lunch_allowance: Number(s.lunch_allowance),
  };
}


// ================= ICHKI AI: mustaqil tahlil va savol-javob (API kalitsiz ham ishlaydi) =================
const nowMin = () => { const d = new Date(Date.now() + TZ); return d.getUTCHours() * 60 + d.getUTCMinutes(); };
const toMin = (hm: string) => { const [h, m] = (hm || "00:00").split(":").map(Number); return h * 60 + m; };
const sm2 = (n: number) => `${fmt(n)} so'm`;
const hrs = (h: number) => { const m = Math.round(h * 60); return `${Math.floor(m / 60)} soat ${m % 60} daq`; };
const low = (t: string) => t.toLowerCase().replace(/[ʻʼ’`‘]/g, "'");

async function adminData(s: any) {
  const mr = monthRange(), today = tdate();
  const [emps, rd, tasks, disc] = await Promise.all([
    q<any[]>(db.from("dv_employees").select("*").eq("active", true).order("name")),
    rangeData(mr.from, mr.to),
    q<any[]>(db.from("dv_tasks").select("*").order("created_at", { ascending: false }).limit(300)),
    q<any[]>(db.from("dv_discipline").select("*").neq("status", "cancelled")),
  ]);
  const per = emps.map((e) => {
    const sh = rd.shifts.filter((x) => x.employee_id === e.id), sa = rd.sales.filter((x) => x.employee_id === e.id), ad = rd.adjs.filter((x) => x.employee_id === e.id);
    const tsh = sh.filter((x) => x.work_date === today);
    return { e, es: effS(s, e), sm: summarize(e, s, sh, sa, ad), tsh, tsm: summarize(e, s, tsh, sa.filter((x) => x.sale_date === today), ad.filter((x) => x.adj_date === today)), todaySale: sa.find((x) => x.sale_date === today), tasks: tasks.filter((t) => t.employee_id === e.id), disc: disc.filter((d) => d.employee_id === e.id) };
  });
  return { today, ym: mr.ym, per, tasks, disc, daysPassed: Number(today.slice(8, 10)) };
}
async function empData(s: any, emp: any) {
  const mr = monthRange(), today = tdate();
  const [rd, tasks, disc] = await Promise.all([
    rangeData(mr.from, mr.to, emp.id),
    q<any[]>(db.from("dv_tasks").select("*").eq("employee_id", emp.id).order("created_at", { ascending: false }).limit(100)),
    q<any[]>(db.from("dv_discipline").select("*").eq("employee_id", emp.id).neq("status", "cancelled")),
  ]);
  const tsh = rd.shifts.filter((x) => x.work_date === today);
  // joriy ketma-ket kechikish seriyasi
  const sm = summarize(emp, s, rd.shifts, rd.sales, rd.adjs);
  const es = effS(s, emp);
  let streak = 0;
  for (const d of [...sm.dates].reverse()) {
    const first = rd.shifts.filter((x) => x.work_date === d).sort((a, b) => a.start_at.localeCompare(b.start_at))[0];
    const diff = Math.round((new Date(first.start_at).getTime() - schedAt(d, es.work_start)) / 60000);
    if (diff >= Number(s.late_grace_min ?? 2)) streak++; else break;
  }
  return { today, e: emp, es, sm, tsh, tsm: summarize(emp, s, tsh, rd.sales.filter((x) => x.sale_date === today), rd.adjs.filter((x) => x.adj_date === today)), todaySale: rd.sales.find((x) => x.sale_date === today), tasks, disc, streak };
}

function adminInsights(s: any, D: any) {
  const out: any[] = [];
  const nm = nowMin();
  const P = D.per;
  const absent = P.filter((p: any) => !p.tsh.length && nm > toMin(p.es.work_start) + 15);
  const inNow = P.filter((p: any) => p.tsh.some((x: any) => !x.end_at));
  const lateToday = P.filter((p: any) => p.tsm.lateCount > 0);
  const sus = P.filter((p: any) => p.tsh.some((x: any) => x.start_ok === false));
  const forgot = P.filter((p: any) => p.tsh.some((x: any) => !x.end_at) && nm > toMin(p.es.work_end) + 60);
  out.push({ lv: "info", ic: "ucheck", t: `Hozir ishda: ${inNow.length}/${P.length}${inNow.length ? " — " + inNow.map((p: any) => p.e.name).join(", ") : ""}` });
  if (absent.length) out.push({ lv: "warn", ic: "ux", t: `Bugun hali kelmagan: ${absent.map((p: any) => `${p.e.name} (${p.es.work_start} da boshlanishi kerak edi)`).join(", ")}` });
  if (lateToday.length) out.push({ lv: "warn", ic: "clock", t: `Bugun kechikkanlar: ${lateToday.map((p: any) => `${p.e.name} — ${p.tsm.lateMin} daq`).join(", ")}` });
  if (sus.length) out.push({ lv: "bad", ic: "alert", t: `Shubhali davomat (do'kondan uzoqda «keldim» bosgan): ${sus.map((p: any) => `${p.e.name} — ${fmt(p.tsh.find((x: any) => x.start_ok === false).start_dist)} m`).join(", ")}` });
  if (forgot.length) out.push({ lv: "warn", ic: "timer", t: `Ish vaqti tugagan, lekin «ketdim» bosilmagan: ${forgot.map((p: any) => p.e.name).join(", ")} — unutgan bo'lishi mumkin` });
  const noSale = P.filter((p: any) => p.tsh.length && !p.todaySale && nm > toMin(p.es.work_end) - 60);
  if (noSale.length) out.push({ lv: "info", ic: "bag", t: `Bugungi savdosini kiritmaganlar: ${noSale.map((p: any) => p.e.name).join(", ")}` });
  const nearRep = P.filter((p: any) => p.sm.lateCount >= Math.max(1, Number(s.reprimand_late_count) - 1) && !p.disc.some((d: any) => d.kind === "reprimand" && d.month === D.ym));
  if (nearRep.length) out.push({ lv: "warn", ic: "shield", t: `Xayfsan chegarasiga yaqin: ${nearRep.map((p: any) => `${p.e.name} (${p.sm.lateCount}/${s.reprimand_late_count} kechikish)`).join(", ")}` });
  const term = D.disc.filter((d: any) => d.kind === "termination" && d.status === "pending");
  if (term.length) out.push({ lv: "bad", ic: "ban", t: `Shartnomani bekor qilish bo'yicha qaroringiz kutilmoqda: ${term.length} ta — «Intizom» bo'limiga kiring` });
  const overdue = D.tasks.filter((t: any) => t.status !== "done" && t.due_at && new Date(t.due_at) < new Date());
  if (overdue.length) out.push({ lv: "bad", ic: "task", t: `Muddati o'tgan vazifalar: ${overdue.length} ta — ${overdue.slice(0, 4).map((t: any) => `«${t.title}» (${P.find((p: any) => p.e.id === t.employee_id)?.e.name || ""})`).join(", ")}` });
  const unacc = D.tasks.filter((t: any) => t.status === "new" && Date.now() - new Date(t.created_at).getTime() > 12 * 3600e3);
  if (unacc.length) out.push({ lv: "warn", ic: "task", t: `12 soatdan beri tasdiqlanmagan vazifalar: ${unacc.length} ta` });
  const mSales = P.reduce((a: number, p: any) => a + p.sm.salesSum, 0), tSales = P.reduce((a: number, p: any) => a + p.tsm.salesSum, 0);
  const avg = D.daysPassed > 1 ? (mSales - tSales) / (D.daysPassed - 1) : 0;
  if (avg > 0 && tSales > 0) out.push({ lv: tSales >= avg ? "good" : "info", ic: "chart", t: `Bugungi savdo ${sm2(tSales)} — oy o'rtachasidan ${tSales >= avg ? Math.round((tSales / avg - 1) * 100) + "% yuqori 📈" : Math.round((1 - tSales / avg) * 100) + "% past"}` });
  const best = [...P].sort((a: any, b: any) => b.sm.salesSum - a.sm.salesSum)[0];
  if (best && best.sm.salesSum > 0) out.push({ lv: "good", ic: "trophy", t: `Oyning eng yaxshi sotuvchisi: ${best.e.name} — ${sm2(best.sm.salesSum)}` });
  const punctual = P.filter((p: any) => p.sm.days >= 3 && p.sm.lateCount === 0);
  if (punctual.length) out.push({ lv: "good", ic: "star", t: `Bu oy bir marta ham kechikmaganlar: ${punctual.map((p: any) => p.e.name).join(", ")} — rag'batlantirishni o'ylab ko'ring` });
  out.push({ lv: "info", ic: "cash", t: `Oylik ish haqi fondi (hozirgacha): ${sm2(P.reduce((a: number, p: any) => a + p.sm.total, 0))}, jami jarimalar: ${sm2(P.reduce((a: number, p: any) => a + p.sm.finesTotal, 0))}` });
  return out;
}
function empInsights(s: any, D: any) {
  const out: any[] = [];
  const nm = nowMin(), e = D.e, sm = D.sm;
  const open = D.tsh.some((x: any) => !x.end_at);
  if (!D.tsh.length) out.push({ lv: nm > toMin(D.es.work_start) ? "warn" : "info", ic: "clock", t: nm > toMin(D.es.work_start) ? `Ish ${D.es.work_start} da boshlangan, siz hali «Ishga keldim» bosmadingiz` : `Ish ${D.es.work_start} da boshlanadi. ${s.early_min} daqiqa erta kelsangiz ${sm2(Number(s.early_bonus))} bonus olasiz 🌟` });
  else out.push({ lv: "good", ic: "cash", t: `Bugun ${hrs(D.tsm.hours)} ishladingiz, hisoblangan: ${sm2(D.tsm.total)}` });
  if (open && !D.todaySale && nm > toMin(D.es.work_end) - 90) out.push({ lv: "info", ic: "bag", t: "Bugungi savdo jamini kiritishni unutmang — bonus shundan hisoblanadi" });
  if (open && nm > toMin(D.es.work_end) + 30) out.push({ lv: "warn", ic: "timer", t: `Ish vaqtingiz ${D.es.work_end} da tugagan — ketayotganda «Ishni tugatdim» bosing` });
  if (D.streak >= Number(s.streak_days) - 1 && D.streak > 0) out.push({ lv: "bad", ic: "alert", t: `Diqqat: ketma-ket ${D.streak} kun kechikdingiz. Yana kechiksangiz oylikning ${s.streak_percent}% jarima solinadi!` });
  const left = Number(s.reprimand_late_count) - sm.lateCount;
  if (sm.lateCount > 0 && left > 0 && left <= 2) out.push({ lv: "warn", ic: "shield", t: `Bu oy ${sm.lateCount} marta kechikdingiz. Yana ${left} marta kechiksangiz — xayfsan` });
  if (D.disc.some((d: any) => d.kind === "reprimand" && d.status === "active")) out.push({ lv: "bad", ic: "shield", t: "Sizda faol xayfsan bor. Takrorlanishi mehnat shartnomasi bekor qilinishiga olib kelishi mumkin" });
  const newT = D.tasks.filter((t: any) => t.status === "new"), over = D.tasks.filter((t: any) => t.status !== "done" && t.due_at && new Date(t.due_at) < new Date());
  if (newT.length) out.push({ lv: "warn", ic: "task", t: `Tasdiqlanmagan ${newT.length} ta vazifa bor — «Vazifa» bo'limida tasdiqlang` });
  if (over.length) out.push({ lv: "bad", ic: "task", t: `Muddati o'tgan vazifalar: ${over.map((t: any) => "«" + t.title + "»").join(", ")}` });
  if (sm.earlyCount) out.push({ lv: "good", ic: "star", t: `Bu oy ${sm.earlyCount} marta erta keldingiz — ${sm2(sm.earlyCount * Number(s.early_bonus))} bonus 👏` });
  if (sm.days) {
    const perDay = sm.total / sm.days;
    out.push({ lv: "info", ic: "chart", t: `Bu oy hozirgacha qo'lingizga tegadi: ${sm2(sm.total)} (${sm.days} kun, kuniga o'rtacha ${sm2(perDay)})` });
  }
  return out;
}

const fineLine = (f: any) => `• ${dmy(f.date)} — ${sm2(f.amount)}: ${f.reason}`;
function findEmp(D: any, m: string) {
  return D.per.find((p: any) => p.e.name.toLowerCase().split(/\s+/).some((w: string) => w.length > 2 && m.includes(w)));
}
function empCard(p: any, s: any) {
  const sm = p.sm;
  return `**${p.e.name}** — ${ymUz(monthRange().ym)}\n• Ish vaqti: ${p.es.work_start}–${p.es.work_end}\n• Ishlagan: ${sm.days} kun, ${hrs(sm.hours)} (qo'shimcha: ${hrs(sm.otHours)})\n• Savdo: ${sm2(sm.salesSum)}, savdodan ulush (asosiy haqqa kiradi): ${sm2(sm.salesBonus)}\n• Kechikish: ${sm.lateCount} marta (${sm.lateMin} daq), erta kelish: ${sm.earlyCount}\n• Bonus (erta kelish va boshqa): ${sm2(sm.bonusTotal - sm.salesBonus)}, jarimalar: ${sm2(sm.finesTotal)}, avans: ${sm2(sm.advances)}\n• Qo'lga tegadi: **${sm2(sm.total)}**\n• Bugun: ${p.tsh.length ? p.tsh.map((x: any) => `${thm(x.start_at)}–${x.end_at ? thm(x.end_at) : "hozir ishda"}`).join(", ") : "kelmagan"}`;
}
function localAdmin(s: any, D: any, msg: string) {
  const m = low(msg), P = D.per;
  const has = (...w: string[]) => w.some((x) => m.includes(x));
  const p = findEmp(D, m);
  if (p && !has("hamma", "barcha")) return empCard(p, s) + (p.sm.fineItems.length && has("jarima") ? "\n\nJarimalar:\n" + p.sm.fineItems.map(fineLine).join("\n") : "");
  if (has("filial", "do'konlar", "bo'lim")) {
    const groups: Record<string, any[]> = {};
    for (const x of P) { const k = brOf(s, x.e)?.name || "Asosiy do'kon"; (groups[k] = groups[k] || []).push(x); }
    return `**Filiallar bo'yicha — ${ymUz(D.ym)}:**\n${Object.entries(groups).map(([k, arr]) => {
      const mgr = arr.find((x: any) => x.e.role === "manager");
      return `\n🏬 **${k}**${mgr ? ` (rahbar: ${mgr.e.name})` : ""}\n• Xodimlar: ${arr.length}, hozir ishda: ${arr.filter((x: any) => x.tsh.some((y: any) => !y.end_at)).length}, bugun kelmagan: ${arr.filter((x: any) => !x.tsh.length).length}\n• Savdo: bugun ${sm2(arr.reduce((a: number, x: any) => a + x.tsm.salesSum, 0))}, oy ${sm2(arr.reduce((a: number, x: any) => a + x.sm.salesSum, 0))}\n• Kechikishlar: ${arr.reduce((a: number, x: any) => a + x.sm.lateCount, 0)}, ish haqi fondi: ${sm2(arr.reduce((a: number, x: any) => a + x.sm.total, 0))}`;
    }).join("\n")}`;
  }
  if (has("kechik")) {
    const r = [...P].filter((x: any) => x.sm.lateCount).sort((a: any, b: any) => b.sm.lateCount - a.sm.lateCount);
    return r.length ? `**Bu oy kechikishlar:**\n${r.map((x: any, i: number) => `${i + 1}. ${x.e.name} — ${x.sm.lateCount} marta, jami ${x.sm.lateMin} daqiqa, jarima ${sm2(x.sm.finesTotal)}`).join("\n")}\n\nXayfsan chegarasi: oyiga ${s.reprimand_late_count} marta.` : "Bu oy hech kim kechikmagan 👏";
  }
  if (has("shubha", "soxta", "lokats", "uzoq", "joyla")) {
    const r = P.flatMap((x: any) => x.tsh.filter((y: any) => y.start_ok === false).map((y: any) => `• ${x.e.name} — bugun ${thm(y.start_at)}, do'kondan ${fmt(y.start_dist)} m`));
    return r.length ? `**Shubhali davomat (bugun):**\n${r.join("\n")}\n\nBatafsil va oldingi kunlar — «Hisobotlar → Kelib-ketish jurnali».` : "Bugun shubhali davomat yo'q — hamma do'kon hududida «keldim» bosgan (yoki do'kon lokatsiyasi hali belgilanmagan).";
  }
  if (has("savdo", "sotuv", "sotdi", "tushum")) {
    const r = [...P].sort((a: any, b: any) => b.sm.salesSum - a.sm.salesSum);
    return `**Savdo — ${ymUz(D.ym)}:**\n${r.map((x: any, i: number) => `${i + 1}. ${x.e.name} — ${sm2(x.sm.salesSum)} (bugun ${sm2(x.tsm.salesSum)})`).join("\n")}\n\nJami oy: **${sm2(r.reduce((a: number, x: any) => a + x.sm.salesSum, 0))}**, bugun: ${sm2(r.reduce((a: number, x: any) => a + x.tsm.salesSum, 0))}`;
  }
  if (has("jarima")) {
    const r = P.filter((x: any) => x.sm.fineItems.length);
    return r.length ? `**Jarimalar — ${ymUz(D.ym)}:**\n${r.map((x: any) => `\n${x.e.name} — jami ${sm2(x.sm.finesTotal)}\n${x.sm.fineItems.map(fineLine).join("\n")}`).join("\n")}` : "Bu oy jarima yo'q.";
  }
  if (has("bonus", "rag'bat")) {
    const r = [...P].sort((a: any, b: any) => b.sm.bonusTotal - a.sm.bonusTotal);
    return `Eslatma: savdodan 7% ulush asosiy ish haqiga kiradi, bonus emas.\n**Bonuslar — ${ymUz(D.ym)}:**\n${r.map((x: any) => `• ${x.e.name} — ${sm2(x.sm.bonusTotal - x.sm.salesBonus)} (erta kelish ${x.sm.earlyCount} marta)`).join("\n")}`;
  }
  if (has("qo'shimcha", "ortiqcha", "overtime")) return `**Qo'shimcha ish soati — ${ymUz(D.ym)}:**\n${P.map((x: any) => `• ${x.e.name} — ${hrs(x.sm.otHours)}, ${sm2(x.sm.overtimePay)}`).join("\n")}`;
  if (has("oylik", "ish haqi", "maosh", "fond", "to'la", "pul", "qancha")) {
    return `**Ish haqi — ${ymUz(D.ym)} (hozirgacha):**\n${P.map((x: any) => `• ${x.e.name}: asosiy ${sm2(x.sm.base + x.sm.overtimePay + x.sm.salesBonus)} (soat + qo'sh. ish + savdo ${Number(x.e.bonus_percent ?? s.bonus_percent)}%) + bonus ${sm2(x.sm.bonusTotal - x.sm.salesBonus + x.sm.lunch)} − jarima ${sm2(x.sm.finesTotal)} − avans ${sm2(x.sm.advances)}${x.sm.lunchAdv ? ` − obed ${sm2(x.sm.lunchAdv)}` : ""} = **${sm2(x.sm.total)}**`).join("\n")}\n\nJami fond: **${sm2(P.reduce((a: number, x: any) => a + x.sm.total, 0))}**`;
  }
  if (has("vazifa", "topshiriq")) {
    const T = D.tasks, name = (id: string) => P.find((x: any) => x.e.id === id)?.e.name || "";
    const open = T.filter((t: any) => t.status !== "done");
    return `**Vazifalar:** jami ${T.length}, tasdiqlanmagan ${T.filter((t: any) => t.status === "new").length}, bajarilmoqda ${T.filter((t: any) => t.status === "accepted").length}, bajarilgan ${T.filter((t: any) => t.status === "done").length}\n${open.slice(0, 10).map((t: any) => `• «${t.title}» — ${name(t.employee_id)} [${t.status === "new" ? "tasdiqlanmagan" : "bajarilmoqda"}]${t.due_at ? `, muddat ${dmy(tdate(new Date(t.due_at)))}${new Date(t.due_at) < new Date() ? " ⚠️ o'tgan" : ""}` : ""}`).join("\n")}`;
  }
  if (has("xayfsan", "intizom", "shartnoma")) {
    const r = D.disc;
    return r.length ? `**Intizom:**\n${r.map((d: any) => `• ${P.find((x: any) => x.e.id === d.employee_id)?.e.name || ""} — ${d.kind === "reprimand" ? "xayfsan" : "shartnomani bekor qilish"} (${d.status}): ${d.reason}`).join("\n")}` : "Faol xayfsan yoki shartnoma bekor qilish holati yo'q 👏";
  }
  if (has("kelma", "yo'q", "kim ish", "bugun", "hozir", "holat")) {
    return `**Bugungi holat (${dmy(D.today)}):**\n${P.map((x: any) => `• ${x.e.name}: ${x.tsh.length ? x.tsh.map((y: any) => `${thm(y.start_at)}–${y.end_at ? thm(y.end_at) : "ishda"}`).join(", ") + (x.tsm.lateCount ? ` ⏰ ${x.tsm.lateMin} daq kech` : "") + (x.tsh.some((y: any) => y.start_ok === false) ? " ⚠️ joyidan uzoqda" : "") + `, savdo ${sm2(x.tsm.salesSum)}` : "❌ kelmagan"}`).join("\n")}`;
  }
  const ins = adminInsights(s, D);
  return `**Avtomatik tahlil:**\n${ins.map((i: any) => "• " + i.t).join("\n")}\n\nMendan so'rashingiz mumkin: «bugungi holat», «kim kechikyapti», «savdo», «oylik fond», «jarimalar», «bonuslar», «qo'shimcha soat», «vazifalar», «shubhali davomat», «intizom» yoki xodim ismi (masalan, «${P[0]?.e.name || "Ali"} haqida»).`;
}
function localEmp(s: any, D: any, msg: string) {
  const m = low(msg), sm = D.sm, has = (...w: string[]) => w.some((x) => m.includes(x));
  if (has("rasm")) return "Profil rasmini qo'yish: pastdagi **Sozlama** bo'limiga kiring → «Rasmimni qo'yish» tugmasini bosing → telefoningizdan rasm tanlang.";
  if (has("pin", "parol")) return "PIN kodni o'zgartirish: **Sozlama** → «PIN kodni o'zgartirish» → hozirgi PIN va yangi PIN ni kiriting → Saqlash.";
  if (has("savdo kirit", "savdoni qanday", "savdo qayer")) return `Savdo kiritish: **Savdo** bo'limi → bugungi savdo jamini yozing → Saqlash. Bonus avtomatik ${Number(D.e.bonus_percent ?? s.bonus_percent)}% hisoblanadi. Kun davomida o'zgartirsangiz bo'ladi.`;
  if (has("jarima")) return sm.fineItems.length ? `**Jarimalaringiz — ${ymUz(monthRange().ym)}:** jami ${sm2(sm.finesTotal)}\n${sm.fineItems.map(fineLine).join("\n")}` : "Bu oy sizda jarima yo'q 👏";
  if (has("kechik")) return `Bu oy ${sm.lateCount} marta kechikdingiz (jami ${sm.lateMin} daqiqa).${D.streak ? ` Hozir ketma-ket ${D.streak} kun.` : ""}\nQoidalar: ${s.late_grace_min}+ daqiqa kechikish — ${sm2(Number(s.late_fine))}; ketma-ket ${s.streak_days} kun — oylikning ${s.streak_percent}%; oyiga ${s.reprimand_late_count} marta — xayfsan.\nIsh vaqtingiz: ${D.es.work_start}–${D.es.work_end}.`;
  if (has("ko'proq bonus", "qanday qilib", "maslahat", "tavsiya")) return `**Ko'proq daromad uchun:**\n• ${s.early_min} daqiqa erta keling — har safar ${sm2(Number(s.early_bonus))} bonus\n• Savdoni oshiring — har 1 000 000 so'm savdodan ${sm2(10000 * Number(D.e.bonus_percent ?? s.bonus_percent))} bonus\n• Kechikmang — har kechikish ${sm2(Number(s.late_fine))} jarima\n• Ish vaqtidan tashqari ishlasangiz qo'shimcha soat haqi olasiz\n• Vazifalarni o'z vaqtida bajaring — rahbar bonus berishi mumkin`;
  if (has("bonus")) return `**Bonuslaringiz — ${ymUz(monthRange().ym)}:** jami ${sm2(sm.bonusTotal - sm.salesBonus)}\n(Savdodan ${Number(D.e.bonus_percent ?? s.bonus_percent)}% ulush — ${sm2(sm.salesBonus)} — bonus emas, asosiy ish haqingizga kiradi)\n${sm.bonusItems.map((b: any) => `• ${dmy(b.date)} — ${sm2(b.amount)}: ${b.reason}`).join("\n")}`;
  if (has("vazifa", "topshiriq")) return D.tasks.length ? `**Vazifalaringiz:**\n${D.tasks.slice(0, 10).map((t: any) => `• «${t.title}» — ${t.status === "new" ? "tasdiqlanmagan ⚠️" : t.status === "accepted" ? "bajarilmoqda" : "bajarildi ✅"}${t.due_at ? `, muddat ${dmy(tdate(new Date(t.due_at)))}` : ""}`).join("\n")}` : "Hozircha vazifangiz yo'q.";
  if (has("nizom", "qoida")) return `**Asosiy qoidalar:**\n• Ish vaqtingiz: ${D.es.work_start}–${D.es.work_end}\n• ${s.late_grace_min}+ daqiqa kechikish — ${sm2(Number(s.late_fine))} jarima\n• Ketma-ket ${s.streak_days} kun kechikish — oylikning ${s.streak_percent}% (oyiga ${s.max_penalty_percent}% gacha)\n• Oyiga ${s.reprimand_late_count} marta kechikish — xayfsan; ${s.termination_after} xayfsan — shartnoma bekor qilinishi mumkin\n• ${s.early_min} daqiqa erta kelish — ${sm2(Number(s.early_bonus))} bonus\n• Savdodan ${Number(D.e.bonus_percent ?? s.bonus_percent)}% — asosiy ish haqiga kiradi\nTo'liq matn — «Nizom» bo'limida.`;
  if (has("ish vaqt", "soat nechada", "qachon kel")) return `Ish vaqtingiz: **${D.es.work_start}–${D.es.work_end}**.`;
  if (has("qo'shimcha", "ortiqcha")) return `Bu oy qo'shimcha ish: ${hrs(sm.otHours)} — ${sm2(sm.overtimePay)}${sm.otRate ? ` (${sm2(sm.otRate)}/soat)` : ""}.`;
  if (has("bugun")) return D.tsh.length ? `Bugun: ${D.tsh.map((x: any) => `${thm(x.start_at)}–${x.end_at ? thm(x.end_at) : "hozir ishdasiz"}`).join(", ")}\nIshlagan: ${hrs(D.tsm.hours)}, savdo: ${sm2(D.tsm.salesSum)}, hisoblangan: **${sm2(D.tsm.total)}**` : "Bugun hali «Ishga keldim» bosmagansiz.";
  if (has("oylik", "ish haqi", "maosh", "qancha", "pul", "hisob")) return `**Ish haqingiz — ${ymUz(monthRange().ym)} (hozirgacha):**\n• Ishlagan: ${sm.days} kun, ${hrs(sm.hours)}\n• **Asosiy ish haqi: ${sm2(sm.base + sm.overtimePay + sm.salesBonus)}**\n   – ish soati: ${sm2(sm.base)}\n   – qo'shimcha ish: ${sm2(sm.overtimePay)}\n   – savdodan ${Number(D.e.bonus_percent ?? s.bonus_percent)}%: ${sm2(sm.salesBonus)}\n• Bonus (erta kelish va boshqa): +${sm2(sm.bonusTotal - sm.salesBonus + sm.lunch)}\n• Jarimalar: −${sm2(sm.finesTotal)}${sm.advances ? `\n• Avans: −${sm2(sm.advances)}` : ""}${sm.lunchAdv ? `\n• Obed puli (oldindan olingan): −${sm2(sm.lunchAdv)}` : ""}\n• **Qo'lga tegadi: ${sm2(sm.total)}**`;
  const ins = empInsights(s, D);
  return `**Siz haqingizda tahlil:**\n${ins.map((i: any) => "• " + i.t).join("\n")}\n\nMendan so'rashingiz mumkin: «oyligim qancha», «jarimalarim», «bonuslarim», «kechikishlarim», «vazifalarim», «bugun», «qoidalar», «qanday qilib ko'proq bonus olaman», «rasm qanday qo'yaman».`;
}

// ---------- AI maslahatchi ----------
async function aiHistory(owner: string) {
  const r = await q<any[]>(db.from("dv_ai_messages").select("role,content,created_at").eq("owner", owner).order("id", { ascending: false }).limit(40));
  return r.reverse();
}
function compactSum(sm: any) {
  return {
    ishlagan_kunlar: sm.days, kunlar: sm.dates, jami_soat: +sm.hours.toFixed(2), asosiy_soat: +sm.regHours.toFixed(2), qoshimcha_soat: +sm.otHours.toFixed(2),
    asosiy_haq: Math.round(sm.base), qoshimcha_haq: Math.round(sm.overtimePay), obed: Math.round(sm.lunch), savdo: Math.round(sm.salesSum), savdodan_ulush_asosiy_haqqa_kiradi: Math.round(sm.salesBonus),
    erta_kelish: sm.earlyCount, kechikish_soni: sm.lateCount, kechikish_daqiqa: sm.lateMin, bonus_erta_kelish_va_rahbar: Math.round(sm.bonusTotal - sm.salesBonus), jami_jarima: Math.round(sm.finesTotal),
    avans: Math.round(sm.advances), obed_puli_oldindan: Math.round(sm.lunchAdv || 0), jarimalar: sm.fineItems.map((f: any) => `${f.date}: ${fmt(f.amount)} — ${f.reason}`),
    bonuslar: sm.bonusItems.map((f: any) => `${f.date}: ${fmt(f.amount)} — ${f.reason}`), yalpi: Math.round(sm.gross), qolga_tegadi: Math.round(sm.total),
  };
}
async function aiContext(s: any, role: string, emp: any) {
  const mr = monthRange(), today = tdate();
  const base: any = { bugun: today, hozir_toshkent: thm(new Date()), kompaniya: s.company_name, qoidalar: rulesOut(s), kompaniya_nizomi: s.rules_text || "" };
  if (role === "admin") {
    const emps = await q<any[]>(db.from("dv_employees").select("*").order("name"));
    const { shifts, sales, adjs } = await rangeData(mr.from, mr.to);
    const [tasks, disc, act] = await Promise.all([
      q<any[]>(db.from("dv_tasks").select("*").order("created_at", { ascending: false }).limit(80)),
      q<any[]>(db.from("dv_discipline").select("*").neq("status", "cancelled")),
      q<any[]>(db.from("dv_activity").select("actor,action,details,created_at").order("created_at", { ascending: false }).limit(50)),
    ]);
    base.xodimlar = emps.map((e) => {
      const sh = shifts.filter((x) => x.employee_id === e.id);
      const tsh = sh.filter((x) => x.work_date === today);
      return {
        ism: e.name, lavozim: e.position, filial: brOf(s, e)?.name || "asosiy", filial_rahbari: e.role === "manager", faol: e.active, ish_vaqti: `${effS(s, e).work_start}-${effS(s, e).work_end}`, tolov_turi: e.pay_type, soatlik: Number(e.hourly_rate), kunlik: Number(e.daily_rate), oylik: Number(e.monthly_salary),
        bugun: tsh.length ? tsh.map((x) => `${thm(x.start_at)}-${x.end_at ? thm(x.end_at) : "hozir ishda"}${x.start_ok === false ? ` (do'kondan ${x.start_dist} m uzoqda!)` : ""}`).join(", ") : "kelmagan",
        oy: compactSum(summarize(e, s, sh, sales.filter((x) => x.employee_id === e.id), adjs.filter((x) => x.employee_id === e.id))),
        vazifalar: tasks.filter((t) => t.employee_id === e.id).map((t) => `[${t.status}] ${t.title}${t.due_at ? " muddat " + tdate(new Date(t.due_at)) : ""}`),
        intizom: disc.filter((d) => d.employee_id === e.id).map((d) => `${d.kind}/${d.status}: ${d.reason}`),
      };
    });
    base.oxirgi_harakatlar = act.map((a) => `${tdate(new Date(a.created_at))} ${thm(a.created_at)} ${a.actor}: ${a.action} ${a.details || ""}`);
  } else {
    const { shifts, sales, adjs } = await rangeData(mr.from, mr.to, emp.id);
    const [tasks, disc] = await Promise.all([
      q<any[]>(db.from("dv_tasks").select("*").eq("employee_id", emp.id).order("created_at", { ascending: false }).limit(50)),
      q<any[]>(db.from("dv_discipline").select("*").eq("employee_id", emp.id).neq("status", "cancelled")),
    ]);
    base.men = { ish_vaqti: `${effS(s, emp).work_start}-${effS(s, emp).work_end}`, ism: emp.name, lavozim: emp.position, tolov_turi: emp.pay_type, soatlik: Number(emp.hourly_rate), kunlik: Number(emp.daily_rate), oylik: Number(emp.monthly_salary), bonus_foizi: Number(emp.bonus_percent ?? s.bonus_percent) };
    base.bu_oy = compactSum(summarize(emp, s, shifts, sales, adjs));
    base.bugun = shifts.filter((x) => x.work_date === today).map((x) => `${thm(x.start_at)}-${x.end_at ? thm(x.end_at) : "hozir ishda"}`);
    base.vazifalarim = tasks.map((t) => `[${t.status}] ${t.title} — ${t.description || ""}${t.due_at ? " muddat " + tdate(new Date(t.due_at)) : ""}`);
    base.intizom = disc.map((d) => `${d.kind}/${d.status}: ${d.reason}`);
  }
  return base;
}
async function aiChat(s: any, role: string, emp: any, message: string) {
  message = message.trim().slice(0, 3000);
  if (!message) fail("Savol yozing");
  const owner = role === "admin" ? "admin" : emp.id;
  if (!s.ai_key) {
    const reply = role === "admin" ? localAdmin(s, await adminData(s), message) : localEmp(effS(s, emp), await empData(s, emp), message);
    await db.from("dv_ai_messages").insert([{ owner, role: "user", content: message }, { owner, role: "assistant", content: reply }]);
    return { reply, local: true };
  }
  const [ctx, mem, hist] = await Promise.all([
    aiContext(s, role, emp),
    q<any[]>(role === "admin"
      ? db.from("dv_ai_memory").select("*").order("id").limit(200)
      : db.from("dv_ai_memory").select("*").or(`scope.eq.global,employee_id.eq.${emp.id}`).order("id").limit(150)),
    aiHistory(owner),
  ]);
  const memText = mem.filter((m) => role === "admin" || m.scope === "global" || m.employee_id === emp.id)
    .map((m) => `- (${m.scope === "employee" ? "xodim haqida" : m.scope}) ${m.content}`).join("\n");
  const system = `Sen «${s.company_name}» kompaniyasining AI maslahatchisisan. Har doim o'zbek tilida (lotin), aniq, qisqa va do'stona javob ber. Pul miqdorlarini "so'm" bilan, minglarni bo'sh joy bilan yoz.
${role === "admin"
    ? `Sen RAHBAR bilan gaplashyapsan. Sen ilovadagi barcha ma'lumotlarni ko'rasan: xodimlar, davomat, savdo, ish haqi, jarima va bonuslar, vazifalar, intizom. Rahbarga tahlil, xulosa, tavsiya ber; muammolarni (kechikish, soxta davomat, past savdo, bajarilmagan vazifalar) o'zing topib ayt.`
    : `Sen XODIM (${emp.name}) bilan gaplashyapsan. Faqat shu xodimning o'z ma'lumotlarini muhokama qil. Boshqa xodimlarning maoshi, jarimasi yoki shaxsiy ma'lumotlarini HECH QACHON aytma. Xodimga ish haqi hisobini, jarima va bonuslar asosini, vazifalarini, kompaniya nizomini tushuntir va maslahat ber.`}
Ma'lumotlar real vaqtda ilovadan olinadi. Ma'lumotlarda yo'q narsani to'qima — bilmasang ayt. Ilovada o'zgartirish kiritish huquqing yo'q, faqat maslahat berasan.
Agar foydalanuvchi muhim, doimiy ma'lumot aytsa yoki "eslab qol" desa — save_memory vositasidan foydalan.

DOIMIY XOTIRA (bilimlar bazasi):
${memText || "(hozircha bo'sh)"}

ILOVA MA'LUMOTLARI (JSON):
${JSON.stringify(ctx)}`;
  const messages: any[] = hist.slice(-16).map((h) => ({ role: h.role, content: h.content }));
  while (messages.length && messages[0].role !== "user") messages.shift();
  messages.push({ role: "user", content: message });
  const tools = [{
    name: "save_memory", description: "Kompaniya yoki xodim haqidagi muhim doimiy ma'lumotni AI xotirasiga saqlash",
    input_schema: { type: "object", properties: { content: { type: "string" }, scope: { type: "string", enum: role === "admin" ? ["global", "admin"] : ["employee"] } }, required: ["content"] },
  }];
  let reply = "";
  for (let i = 0; i < 4; i++) {
    const r = await fetch("https://api.anthropic.com/v1/messages", {
      method: "POST",
      headers: { "content-type": "application/json", "x-api-key": s.ai_key, "anthropic-version": "2023-06-01" },
      body: JSON.stringify({ model: s.ai_model || "claude-sonnet-5-5", max_tokens: 1500, system, messages, tools }),
    });
    const j = await r.json();
    if (!r.ok) { console.error(j); fail("AI xatosi: " + (j?.error?.message || r.status)); }
    const text = (j.content || []).filter((c: any) => c.type === "text").map((c: any) => c.text).join("\n");
    if (text) reply = text;
    const uses = (j.content || []).filter((c: any) => c.type === "tool_use");
    if (j.stop_reason !== "tool_use" || !uses.length) break;
    messages.push({ role: "assistant", content: j.content });
    const results = [];
    for (const u of uses) {
      const content = String(u.input?.content || "").slice(0, 2000);
      if (content) await db.from("dv_ai_memory").insert({
        scope: role === "admin" ? (u.input.scope === "admin" ? "admin" : "global") : "employee",
        employee_id: role === "admin" ? null : emp.id, content, source: "ai",
      });
      results.push({ type: "tool_result", tool_use_id: u.id, content: "Saqlandi" });
    }
    messages.push({ role: "user", content: results });
  }
  if (!reply) reply = "Kechirasiz, javob tayyorlay olmadim. Qayta urinib ko'ring.";
  await db.from("dv_ai_messages").insert([{ owner, role: "user", content: message }, { owner, role: "assistant", content: reply }]);
  return { reply };
}

function cfgOut(s: any) {
  const { admin_pin_hash, bot_token, cron_secret, ai_key, ...rest } = s;
  return { ...rest, has_bot: !!bot_token, bot_hint: bot_token ? "…" + bot_token.slice(-4) : null, has_ai: !!ai_key, ai_hint: ai_key ? "…" + ai_key.slice(-4) : null };
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: CORS });
  const json = (d: unknown, status = 200) => new Response(JSON.stringify(d), { status, headers: { ...CORS, "content-type": "application/json" } });
  try {
    const body = await req.json().catch(() => ({}));
    const action = String(body.action || "");
    const needSess = !!body.token && action !== "cron";
    const [s, sessRow] = await Promise.all([
      settings(),
      needSess ? q<any>(db.from("dv_sessions").select("*, emp:dv_employees(*)").eq("token", body.token).maybeSingle()) : Promise.resolve(null),
    ]);

    if (action === "cron") {
      if (req.headers.get("x-cron") !== s.cron_secret) return json({ error: "forbidden" }, 403);
      const now = new Date(Date.now() + TZ);
      const today = now.toISOString().slice(0, 10);
      if (now.getUTCHours() >= s.report_hour && s.last_report_date !== today && s.bot_token && s.boss_chat_id) {
        const r = await tgMsg(s, await buildDailyReport(s, today));
        if (r.ok) await db.from("dv_settings").update({ last_report_date: today }).eq("id", 1);
        return json({ sent: r.ok });
      }
      return json({ sent: false });
    }

    if (publicActions[action]) return json({ data: await publicActions[action]({ body, s }) });

    const sess = sessRow;
    if (!sess) return json({ error: "Sessiya tugagan. Qayta kiring", auth: true }, 401);

    if (action === "logout") {
      await db.from("dv_sessions").delete().eq("token", body.token);
      if (sess.role === "employee") {
        const e = sess.emp;
        if (e) await log(sess.employee_id, e.name, "Tizimdan chiqdi");
      } else await log(null, s.admin_name || "Rahbar", "Tizimdan chiqdi");
      return json({ data: { ok: true } });
    }

    if (!sess.last_seen || Date.now() - new Date(sess.last_seen).getTime() > 5 * 60e3) bg(Promise.resolve(db.from("dv_sessions").update({ last_seen: new Date().toISOString() }).eq("token", body.token)));

    if (sess.role === "admin" && adminActions[action]) return json({ data: await adminActions[action]({ body, s, sess }) });
    if (sess.role === "employee" && empActions[action]) {
      const emp = sess.emp && sess.emp.active ? sess.emp : null;
      if (!emp) return json({ error: "Xodim faol emas", auth: true }, 401);
      return json({ data: await empActions[action]({ body, s, sess, emp }) });
    }
    return json({ error: "Ruxsat yo'q" }, 403);
  } catch (e) {
    if (e instanceof AppError) return json({ error: e.message }, 400);
    console.error(e);
    return json({ error: "Server xatosi" }, 500);
  }
});
