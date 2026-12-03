import { createClient } from "npm:@supabase/supabase-js@2";

const db = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!, {
  auth: { persistSession: false },
});

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type, x-cron",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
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
  return await q(db.from("dv_settings").select("*").eq("id", 1).single());
}

async function log(employee_id: string | null, actor: string, action: string, details = "") {
  await db.from("dv_activity").insert({ employee_id, actor, action, details });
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

// ---------- payroll ----------
function summarize(e: any, s: any, shifts: any[], sales: any[], adjs: any[]) {
  const now = Date.now();
  let ms = 0;
  const days = new Set<string>();
  let lateCount = 0, lateMin = 0;
  for (const sh of shifts) {
    ms += (sh.end_at ? new Date(sh.end_at).getTime() : now) - new Date(sh.start_at).getTime();
    days.add(sh.work_date);
    if (sh.late_min > 0) { lateCount++; lateMin += sh.late_min; }
  }
  const hours = ms / 3600e3;
  const nd = days.size;
  let base = 0;
  if (e.pay_type === "hourly") base = hours * Number(e.hourly_rate);
  else if (e.pay_type === "daily") base = nd * Number(e.daily_rate);
  else base = nd * (Number(e.monthly_salary) / Math.max(1, s.work_days_per_month));
  const lunch = nd * Number(s.lunch_allowance || 0);
  const salesSum = sales.reduce((a, x) => a + Number(x.amount), 0);
  const salesBonus = sales.reduce((a, x) => a + Number(x.bonus), 0);
  const bonus = adjs.filter((a) => a.kind === "bonus").reduce((a, x) => a + Number(x.amount), 0);
  const fines = adjs.filter((a) => a.kind === "fine").reduce((a, x) => a + Number(x.amount), 0);
  const advances = adjs.filter((a) => a.kind === "advance").reduce((a, x) => a + Number(x.amount), 0);
  const lateFines = lateCount * Number(s.late_fine || 0);
  const total = base + lunch + salesBonus + bonus - fines - advances - lateFines;
  return { hours, days: nd, base, lunch, salesSum, salesBonus, bonus, fines, advances, lateFines, lateCount, lateMin, total };
}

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
    text += `👤 <b>${esc(e.name)}</b>${loc}\n🕘 ${thm(first.start_at)} → ${out} (${dur(sm.hours * 3600e3)})` +
      (first.late_min > 0 ? `\n⏰ ${first.late_min} daq kechikdi` : "") +
      `\n💰 Savdo: ${fmt(sm.salesSum)} so'm | Bonus: ${fmt(sm.salesBonus)}` +
      (sm.bonus ? `\n🎁 Qo'shimcha bonus: ${fmt(sm.bonus)}` : "") +
      (sm.fines + sm.lateFines ? `\n🔻 Jarima: ${fmt(sm.fines + sm.lateFines)}` : "") +
      `\n💵 Kunlik ish haqi: <b>${fmt(sm.total)} so'm</b>\n\n`;
  }
  text += `━━━━━━━━━━━━\n👥 Kelganlar: ${came}/${emps.length}\n🛍 Jami savdo: <b>${fmt(tSales)} so'm</b>\n💵 Jami ish haqi: <b>${fmt(tPay)} so'm</b>`;
  return text;
}

// ---------- handlers ----------
type Ctx = { body: any; s: any; sess?: any; emp?: any };

const publicActions: Record<string, (c: Ctx) => Promise<any>> = {
  async info({ s }) {
    const emps = await q<any[]>(db.from("dv_employees").select("id,name,position,color,pin_hash").eq("active", true).order("name"));
    return {
      company_name: s.company_name, logo: s.logo, admin_name: s.admin_name, has_admin: !!s.admin_pin_hash,
      employees: emps.map((e) => ({ id: e.id, name: e.name, position: e.position, color: e.color, has_pin: !!e.pin_hash })),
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
    const { shifts, sales, adjs } = await rangeData(mr.from, mr.to, emp.id);
    const open = await q<any>(db.from("dv_shifts").select("*").eq("employee_id", emp.id).is("end_at", null).order("start_at", { ascending: false }).limit(1).maybeSingle());
    const tSh = shifts.filter((x) => x.work_date === today);
    const tSa = sales.filter((x) => x.sale_date === today);
    const tAd = adjs.filter((x) => x.adj_date === today);
    const todaySum = summarize(emp, s, tSh, tSa, tAd);
    const monthSum = summarize(emp, s, shifts, sales, adjs);
    const pct = emp.bonus_percent ?? s.bonus_percent;
    return {
      server_now: new Date().toISOString(), today, month: mr.ym,
      emp: publicEmp(emp),
      cfg: {
        company_name: s.company_name, logo: s.logo, bonus_percent: Number(pct), lunch_allowance: Number(s.lunch_allowance),
        work_start: s.work_start, work_end: s.work_end, require_location: s.require_location, shop_set: s.shop_lat != null,
        shop_radius: s.shop_radius, late_fine: Number(s.late_fine), work_days_per_month: s.work_days_per_month,
      },
      open, today_sum: todaySum, month_sum: monthSum, shifts, sales, adjs,
      today_sale: tSa[0] || null,
    };
  },
  async checkin({ body, s, emp }) {
    const open = await q<any>(db.from("dv_shifts").select("id").eq("employee_id", emp.id).is("end_at", null).limit(1).maybeSingle());
    if (open) fail("Siz allaqachon ishdasiz");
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
    const late = lateMinutes(s, now);
    const sh = await q<any>(db.from("dv_shifts").insert({
      employee_id: emp.id, work_date: tdate(now), start_at: now.toISOString(),
      start_lat: hasLoc ? lat : null, start_lng: hasLoc ? lng : null, start_acc: Number(body.acc) || null,
      start_dist: dist, start_ok: ok, late_min: late,
    }).select().single());
    await log(emp.id, emp.name, "Ishga keldi", `${thm(now)}${dist != null ? ` • ${dist} m` : ""}${late ? ` • ${late} daq kechikdi` : ""}`);
    const locLine = dist == null ? (hasLoc ? "📍 Do'kon lokatsiyasi sozlanmagan" : "📍 Lokatsiya yuborilmadi")
      : ok ? `✅ Do'kon hududida (${fmt(dist)} m)` : `⚠️ <b>DIQQAT: do'kondan ${fmt(dist)} m uzoqda!</b> Soxta davomat bo'lishi mumkin`;
    await tgMsg(s, `🟢 <b>${esc(emp.name)}</b> ishga keldi\n🕘 ${thm(now)} • ${dmy(tdate(now))}${late ? `\n⏰ ${late} daqiqa kechikdi` : ""}\n${locLine}`);
    if (hasLoc) await tg(s, "sendLocation", { latitude: lat, longitude: lng });
    return { shift: sh, dist, ok, late };
  },
  async checkout({ body, s, emp }) {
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
    await log(emp.id, emp.name, "Ishdan ketdi", `${thm(now)} • ${dur(ms)}`);
    await tgMsg(s, `🔴 <b>${esc(emp.name)}</b> ishdan ketdi\n🕘 ${thm(open.start_at)} → ${thm(now)} (${dur(ms)})${dist != null ? `\n${ok ? "✅" : "⚠️"} Masofa: ${fmt(dist)} m` : ""}\n💵 Bugungi ish haqi: <b>${fmt(sm.total)} so'm</b>`);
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
    text += `🛍 Savdo: <b>${fmt(sm.salesSum)} so'm</b>\n🎯 Bonus (${Number(emp.bonus_percent ?? s.bonus_percent)}%): ${fmt(sm.salesBonus)} so'm\n`;
    if (sm.bonus) text += `🎁 Qo'shimcha bonus: ${fmt(sm.bonus)}\n`;
    if (sm.fines + sm.lateFines) text += `🔻 Jarima: ${fmt(sm.fines + sm.lateFines)}\n`;
    text += `💵 Bugungi ish haqi: <b>${fmt(sm.total)} so'm</b>`;
    if (body.comment) text += `\n\n💬 ${esc(String(body.comment).slice(0, 800))}`;
    const r = await tgMsg(s, text);
    await log(emp.id, emp.name, "Kunlik hisobot yubordi", r.ok ? "Telegram ✓" : "Yuborilmadi");
    if (!r.ok) fail("Telegramga yuborilmadi: " + (r.description || "bot sozlanmagan"));
    return { sent: true };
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
      active: e.active !== false,
    };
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
    const start = new Date(x.start_at);
    if (isNaN(start.getTime())) fail("Boshlanish vaqti noto'g'ri");
    const row: any = { start_at: start.toISOString(), end_at: x.end_at ? new Date(x.end_at).toISOString() : null, work_date: tdate(start), note: x.note || null, edited_by_admin: true, late_min: lateMinutes(s, start) };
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
    const label = { bonus: "Bonus", fine: "Jarima", advance: "Avans" }[a.kind as string] || a.kind;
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
  async save_settings({ body, s }) {
    const c = body.settings || {};
    const row: any = {};
    const nums = ["shop_radius", "bonus_percent", "lunch_allowance", "late_fine", "work_days_per_month", "report_hour"];
    for (const k of nums) if (c[k] !== undefined && c[k] !== "") row[k] = Number(c[k]);
    for (const k of ["company_name", "admin_name", "work_start", "work_end", "boss_chat_id"]) if (c[k] !== undefined) row[k] = String(c[k]).trim();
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
    const changed = Object.keys(row).filter((k) => k !== "updated_at").map((k) => ({ company_name: "nom", logo: "logo", shop_lat: "do'kon lokatsiyasi", bot_token: "Telegram bot", admin_pin_hash: "rahbar PIN", bonus_percent: "bonus %", lunch_allowance: "obed puli", late_fine: "kechikish jarimasi", work_start: "ish boshlanishi", work_end: "ish tugashi", shop_radius: "radius", report_hour: "hisobot vaqti" } as any)[k]).filter(Boolean);
    await log(null, s.admin_name || "Rahbar", "Sozlamalar o'zgartirildi", [...new Set(changed)].join(", "));
    return cfgOut(saved);
  },
  async tg_detect({ s, body }) {
    const tokenV = body.bot_token || s.bot_token;
    if (!tokenV) fail("Avval bot tokenini kiriting");
    const me = await (await fetch(`https://api.telegram.org/bot${tokenV}/getMe`)).json();
    if (!me.ok) fail("Bot token noto'g'ri");
    await fetch(`https://api.telegram.org/bot${tokenV}/deleteWebhook`);
    const up = await (await fetch(`https://api.telegram.org/bot${tokenV}/getUpdates?limit=100`)).json();
    const msgs = (up.result || []).map((u: any) => u.message || u.my_chat_member || u.channel_post).filter(Boolean);
    const last = msgs[msgs.length - 1];
    const chat = last?.chat;
    const row: any = { bot_token: tokenV };
    if (chat) row.boss_chat_id = String(chat.id);
    await q(db.from("dv_settings").update(row).eq("id", 1));
    if (!chat) return { bot: me.result.username, found: false };
    const s2 = { ...s, ...row };
    await tgMsg(s2, `✅ <b>${esc(s.company_name)}</b> davomat tizimi ulandi!\nEndi xodimlar hisobotlari shu yerga keladi.`);
    return { bot: me.result.username, found: true, chat_name: chat.title || [chat.first_name, chat.last_name].filter(Boolean).join(" ") };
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

function cfgOut(s: any) {
  const { admin_pin_hash, bot_token, cron_secret, ...rest } = s;
  return { ...rest, has_bot: !!bot_token, bot_hint: bot_token ? "…" + bot_token.slice(-4) : null };
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: CORS });
  const json = (d: unknown, status = 200) => new Response(JSON.stringify(d), { status, headers: { ...CORS, "content-type": "application/json" } });
  try {
    const body = await req.json().catch(() => ({}));
    const s = await settings();
    const action = String(body.action || "");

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

    const sess = body.token ? await q<any>(db.from("dv_sessions").select("*").eq("token", body.token).maybeSingle()) : null;
    if (!sess) return json({ error: "Sessiya tugagan. Qayta kiring", auth: true }, 401);

    if (action === "logout") {
      await db.from("dv_sessions").delete().eq("token", body.token);
      if (sess.role === "employee") {
        const e = await q<any>(db.from("dv_employees").select("name").eq("id", sess.employee_id).maybeSingle());
        if (e) await log(sess.employee_id, e.name, "Tizimdan chiqdi");
      } else await log(null, s.admin_name || "Rahbar", "Tizimdan chiqdi");
      return json({ data: { ok: true } });
    }

    db.from("dv_sessions").update({ last_seen: new Date().toISOString() }).eq("token", body.token).then(() => {});

    if (sess.role === "admin" && adminActions[action]) return json({ data: await adminActions[action]({ body, s, sess }) });
    if (sess.role === "employee" && empActions[action]) {
      const emp = await q<any>(db.from("dv_employees").select("*").eq("id", sess.employee_id).eq("active", true).maybeSingle());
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
