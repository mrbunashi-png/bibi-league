import { getStore } from '@netlify/blobs';
import * as webpush from 'web-push';

/* ---- الوصول للبيانات (نفس مخزن api.mts) ---- */
const docs = () => getStore({ name: 'bibi-docs', consistency: 'strong' });
const key = (c: string) => 'c/' + c;
export async function readColl(c: string): Promise<Record<string, any>> {
  return ((await docs().get(key(c), { type: 'json' })) as Record<string, any>) || {};
}
export async function mutate(c: string, fn: (cur: Record<string, any>) => Record<string, any>) {
  const st = docs();
  for (let i = 0; i < 8; i++) {
    const r: any = await st.getWithMetadata(key(c), { type: 'json' });
    const cur = (r && r.data) || {};
    const next = fn(cur);
    const res: any = await st.setJSON(key(c), next, r ? { onlyIfMatch: r.etag } : { onlyIfNew: true });
    if (res && res.modified !== false) return;
    await new Promise((s) => setTimeout(s, 40 + Math.random() * 120));
  }
  throw new Error('conflict');
}
const bump = () => docs().setJSON('rev', { v: Date.now() + '-' + Math.random().toString(36).slice(2, 7) });
export const originUrl = () => process.env.URL || 'https://bibi-league.netlify.app';

async function vapid(): Promise<{ publicKey: string; privateKey: string }> {
  const st = docs();
  let k: any = await st.get('vapid', { type: 'json' });
  if (!k) { await st.setJSON('vapid', webpush.generateVAPIDKeys(), { onlyIfNew: true }); k = await st.get('vapid', { type: 'json' }); }
  return k;
}
async function pushTo(uids: string[], payload: { t: string; b: string; u?: string }) {
  const k = await vapid();
  const all = await readColl('push');
  let reached = 0; const dead: Array<[string, string]> = [];
  for (const uid of uids) {
    const rec = all[uid]; if (!rec || !Array.isArray(rec.subs)) continue;
    let ok = false;
    for (const sub of rec.subs) {
      try { await webpush.sendNotification(sub, JSON.stringify(payload), { TTL: 86400, vapidDetails: { subject: originUrl(), publicKey: k.publicKey, privateKey: k.privateKey } }); ok = true; }
      catch (e: any) { if (e && (e.statusCode === 404 || e.statusCode === 410)) dead.push([uid, sub.endpoint]); }
    }
    if (ok) reached++;
  }
  if (dead.length) await mutate('push', (cur) => { const n = { ...cur }; for (const [u, ep] of dead) if (n[u]) n[u] = { ...n[u], subs: (n[u].subs || []).filter((s: any) => s.endpoint !== ep) }; return n; });
  return reached;
}

/* ---- الوقت (الكويت UTC+3) وساعات الهدوء 11م–7ص ---- */
const KW = 3 * 3600000;
const kwHour = (t: number) => new Date(t + KW).getUTCHours();
const isQuiet = (t: number) => { const h = kwHour(t); return h >= 23 || h < 7; };
const nextOpen = (t: number) => { const d = new Date(t + KW); const base = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate(), 7) - KW; return base > t ? base : base + 86400000; };
export const startMs = (m: any) => (m && m.date ? Date.parse(`${m.date}T${m.time || '00:00'}:00+03:00`) : NaN);
const isFB = (m: any) => !m.sport || m.sport === 'football';
const SPORTS: Record<string, string> = { football: 'كرة قدم', volleyball: 'كرة طائرة', padel: 'بادل', basketball: 'كرة سلة' };
export function titleOf(m: any) {
  const wk = m.date ? new Date(m.date + 'T00:00:00').toLocaleDateString('ar-KW-u-nu-latn', { weekday: 'long' }) : '';
  const sport = m.sportOther || SPORTS[m.sport] || 'كرة قدم';
  const fmt = m.format ? `${m.format} ضد ${m.format}` : '';
  return ['لعب', sport, wk, fmt].filter(Boolean).join(' ');
}
function time12(t: string) {
  if (!t) return '';
  const [H, M] = t.split(':').map(Number); const h = H % 12 || 12;
  const p = H < 12 ? 'صباحًا' : H < 15 ? 'ظهرًا' : H < 18 ? 'عصرًا' : 'مساءً';
  return h + (M ? ':' + String(M).padStart(2, '0') : '') + ' ' + p;
}

/* ---- منع التكرار ---- */
async function claim(k: string): Promise<boolean> {
  let got = false;
  await mutate('nlog', (cur) => {
    if (cur[k]) { got = false; return cur; }
    got = true;
    const n: Record<string, any> = {}; const old = Date.now() - 90 * 86400000;
    for (const [kk, v] of Object.entries(cur)) if (typeof v !== 'number' || v > old) n[kk] = v;
    n[k] = Date.now(); return n;
  });
  return got;
}

/* ---- الإرسال: صندوق التنبيهات + إشعار الجهاز ---- */
type Kind = 'pre' | 'rem' | 'vote' | 'gal' | 'full' | 'short' | 'promo' | 'list' | 'sum' | 'award' | 'teams' | 'cancel' | 'tour' | 'welcome';

/* ---- واتساب: طابور بانتظار موافقة الأدمن (لا إرسال آلي من هنا إطلاقًا) ----
   يدخل الطابور فقط اللاعب اللي ما عنده إشعارات جهاز شغّالة، وعنده رقم محفوظ، وما أوقف رسائل الواتساب.
   الإرسال الفعلي بعد موافقة حمد على الدفعة، ومن خارج هالموقع. */
const WA_KINDS = new Set(['pre', 'rem', 'vote', 'full', 'short', 'promo', 'list', 'sum', 'award', 'teams', 'cancel']);
/* ---- تقليص الواتساب (قاعدة حمد): التكرارية فقط تتأثر بالخمول والسقف اليومي؛ الأساسية دائمًا توصل ---- */
const WA_RECUR = new Set(['rem', 'list', 'promo', 'teams']);        /* تكرارية */
const WA_ADMIN_QUIET = new Set(['rem', 'list', 'promo', 'teams', 'short', 'full']); /* نسخ الأدمن غير المهمة تتوقف */
const WA_RECUR_DAILY_CAP = +(process.env.WA_RECUR_CAP || 2);        /* سقف يومي لكل لاعب للتكرارية */
const WA_GRACE_DAYS = 14;                                           /* اللاعب الجديد معفى أول 14 يوم */
const kwDay = (t: number) => new Date(t + 3 * 3600000).toISOString().slice(0, 10);
/* نشط = حضر فعليًا (إحصائيات/تشكيلة/تسجيل «جاي») واحدة على الأقل من آخر 5 مباريات منتهية */
async function recentAttendance(): Promise<(u: string) => boolean> {
  const [matches, stats, teams, rsvps] = await Promise.all([readColl('matches'), readColl('stats'), readColl('teams'), readColl('rsvps')]);
  const last5 = Object.entries<any>(matches).filter(([, m]) => m && (m.done === true || startMs(m) + 3 * 3600000 < Date.now()) && !m.cancelled && m.date && (!m.sport || m.sport === 'football'))
    .sort((a, b) => (b[1].date + (b[1].time || '')).localeCompare(a[1].date + (a[1].time || ''))).slice(0, 5).map(([id]) => id);
  if (!last5.length) return () => true; /* ما فيه سجل مباريات: لا نصنف أحدًا خاملًا */
  const att = new Set<string>();
  for (const mid of last5) {
    for (const [u, x] of Object.entries<any>(stats)) if (x && x.m && x.m[mid]) att.add(u);
    const T = teams[mid]; if (T) for (const k of ['g', 'c', 'gs', 'cs', 'ts']) for (const u of (Array.isArray(T[k]) ? T[k] : [])) if (typeof u === 'string') att.add(u);
    for (const [u] of regs(rsvps, mid, ['in'])) att.add(u);
  }
  return (u: string) => att.has(u);
}
const hasPush = (rec: any) => !!(rec && Array.isArray(rec.subs) && rec.subs.length);
function waText(name: string, body: string, seed: string) {
  const n = (name || '').trim().split(/\s+/)[0] || '';
  let h = 0; for (const ch of seed) h = (Math.imul(h, 31) + ch.charCodeAt(0)) | 0;
  const v = Math.abs(h) % 3;
  const hi = !n ? '' : v === 0 ? `هلا ${n} 👋\n` : v === 1 ? `${n}، ` : `مرحبا ${n}\n`;
  return `${hi}${body}\n\n${originUrl()}\nلإيقاف رسائل الواتساب: رد بكلمة «إيقاف» أو من إعدادات الموقع.`;
}
async function enqueueWa(ids: string[], o: { key: string; kind: Kind; t: string; mid?: string }, players: Record<string, any>, ts: number) {
  if (!ids.length || o.kind === 'welcome') return;
  const [phones, push, profiles, au] = await Promise.all([readColl('phones'), readColl('push'), readColl('profiles'), docs().get('adminuids', { type: 'json' }) as Promise<any>]);
  const adm = new Set<string>(Object.keys(au || {}));
  /* الأدمن يُعامل دائمًا كأن إشعارات جهازه مطفية: كل إشعار يوصله واتساب (إلا لو أوقفها هو من إعداداته) */
  const el = ids.filter((u) => (WA_KINDS.has(o.kind) || adm.has(u)) && (adm.has(u) || !hasPush(push[u])) && phones[u] && phones[u].p && !(players[u] && players[u].np && players[u].np.s_wa === 0));
  let el2 = el.filter((u) => !(adm.has(u) && WA_ADMIN_QUIET.has(o.kind)));
  const auto = !/^(rmd_|gst_)/.test(o.key); /* تذكيرات المشرف اليدوية ما تُفلتر */
  if (WA_RECUR.has(o.kind) && auto && el2.length) {
    const access = await readColl('access'); const attended = await recentAttendance();
    el2 = el2.filter((u) => adm.has(u) || attended(u) || (access[u] && access[u].ts && ts - access[u].ts < WA_GRACE_DAYS * 86400000));
  }
  if (!el2.length) return;
  await mutate('wa_queue', (cur) => {
    const n: Record<string, any> = { ...cur }; const old = ts - 30 * 86400000;
    for (const [k, v] of Object.entries<any>(n)) if (v && v.ts < old && v.st !== 'pending' && v.st !== 'approved') delete n[k];
    const today = kwDay(ts);
    for (const u of el2) {
      const k = u + '_' + o.key;
      if (WA_RECUR.has(o.kind) && auto) {
        const mine = Object.values<any>(n).filter((v) => v && v.to === u);
        if (mine.filter((v) => WA_RECUR.has(v.k) && kwDay(v.ts) === today).length >= WA_RECUR_DAILY_CAP) continue;
        if (o.kind === 'teams' && o.mid && mine.some((v) => v.k === 'teams' && v.mid === o.mid)) continue; /* التشكيلة: أول مرة فقط لكل مباراة */
      }
      if (!n[k]) n[k] = { to: u, p: phones[u].p, tx: waText((profiles[u] || {}).name || '', o.t, u + o.key), k: o.kind, mid: o.mid || '', ts, st: 'pending' };
    }
    return n;
  });
}
export async function notifyUsers(o: { uids: string[]; key: string; kind: Kind; h: string; t: string; title?: string; mid?: string }) {
  if (!o.uids.length) return 0;
  const [players, access] = await Promise.all([readColl('players'), readColl('access')]);
  let hostIds: string[] = [];
  if (o.mid && o.kind !== 'cancel' && o.kind !== 'welcome') { try { const mt: any = (await readColl('matches'))[o.mid]; if (mt && mt.aud && mt.aud.t === 'groups' && Array.isArray(mt.aud.ids)) hostIds = mt.aud.ids.map(String); } catch {} }
  const ids = [...new Set(o.uids)].filter((u) => access[u] && access[u].status === 'ok')
    .filter((u) => o.kind === 'cancel' || o.kind === 'welcome' || !(players[u] && players[u].np && players[u].np['s_' + o.kind] === 0))
    .filter((u) => !hostIds.length || !(players[u] && Array.isArray(players[u].mg) && players[u].mg.some((g: string) => hostIds.includes(g))));
  if (!ids.length) return 0;
  const ts = Date.now();
  await mutate('inbox', (cur) => {
    const n = { ...cur };
    for (const u of ids) { const k = u + '_' + o.key; if (!n[k]) n[k] = { to: u, k: 'sys', h: o.h, t: o.t, ts, ...(o.mid ? { mid: o.mid } : {}) }; }
    return n;
  });
  try { await enqueueWa(ids, o, players, ts); } catch {}
  await bump();
  if (o.kind !== 'cancel' && isQuiet(ts)) {
    const at = nextOpen(ts);
    await mutate('nlog', (cur) => ({ ...cur, ['q:' + ts + ':' + Math.random().toString(36).slice(2, 6)]: { uids: ids, t: o.title || o.h, b: o.t, at } }));
  } else await pushTo(ids, { t: o.title || o.h, b: o.t, u: '/' });
  return ids.length;
}
async function flushQueue() {
  const now = Date.now(); const due: Array<[string, any]> = [];
  const log = await readColl('nlog');
  for (const [k, v] of Object.entries(log)) if (k.startsWith('q:') && v && (v as any).at <= now) due.push([k, v]);
  if (!due.length) return;
  await mutate('nlog', (cur) => { const n = { ...cur }; for (const [k] of due) delete n[k]; return n; });
  for (const [, v] of due) await pushTo(v.uids, { t: v.t, b: v.b, u: '/' });
}

/* ---- قوالب النصوص ---- */
const T = {
  pre: (m: any, role: string) => role === 'in' ? `«${titleOf(m)}» تبدأ بعد ساعتين${m.time ? ' (الساعة ' + time12(m.time) + ')' : ''}. نراك على الملعب ⚽`
    : role === 'sub' ? `«${titleOf(m)}» تبدأ بعد ساعتين. أنت في الاحتياط، خلك جاهز إذا انفتح لك مقعد 🪑`
    : `«${titleOf(m)}» تبدأ بعد ساعتين. شرّفنا بحضورك 👀`,
  rem: (m: any, left: number, n: number, now: number) => {
    const seats = left === 1 ? 'باقي مقعد واحد' : left === 2 ? 'باقي مقعدين' : left <= 10 ? `باقي ${left} مقاعد` : `باقي ${left} مقعد`;
    const dd = Math.round((Date.parse(m.date + 'T00:00:00+03:00') - Date.parse(new Date(now + KW).toISOString().slice(0, 10) + 'T00:00:00+03:00')) / 86400000);
    const day = dd <= 0 ? 'اليوم' : dd === 1 ? 'بكرة' : 'يوم ' + new Date(m.date + 'T00:00:00').toLocaleDateString('ar-KW-u-nu-latn', { weekday: 'long' });
    const when = day + (m.time ? ' الساعة ' + time12(m.time) : '');
    const v = n % 3;
    return v === 0 ? `${seats} على «${titleOf(m)}» ${when}. سجّل حضورك الحين`
      : v === 1 ? `لسا ما سجّلت على «${titleOf(m)}» (${when}). ${seats}، لا تفوتك`
      : `«${titleOf(m)}» ${when} والعدد ما اكتمل: ${seats}. اختر Going أو Not going`;
  },
  vote1: (m: any) => `انتهت «${titleOf(m)}»! صوّت لرجل المباراة 🌟 ولصخرة الدفاع 🛡 قبل منتصف الليل`,
  vote2: (m: any, miss: string) => `باقي ساعات على قفل التصويت في «${titleOf(m)}». لم تصوّت لـ ${miss}`,
  galM: (m: any, n: number) => `📸 ${n > 1 ? 'انرفعت ملفات جديدة' : 'انرفع ملف جديد'} (صور أو فيديو أو رابط) مربوط بـ «${titleOf(m)}»`,
  gal: (n: number) => `📸 ${n > 1 ? 'انرفعت ملفات جديدة' : 'انرفع ملف جديد'} في الصور والفيديو`,
  short: (m: any, left: number) => `العدد ناقص في «${titleOf(m)}»${left > 0 ? ': باقي ' + (left === 1 ? 'مقعد واحد' : left === 2 ? 'مقعدين' : left + ' مقاعد') : ''}. اللي يقدر يجي يسجّل الحين`,
  promoShort: (m: any, left: number) => `صرت أساسي في «${titleOf(m)}»، لكن العدد لا زال ناقص${left > 0 ? ' (باقي ' + left + ')' : ''}`,
  promoFull: (m: any) => `صرت أساسي في «${titleOf(m)}» 🔥 واكتمل العدد`,
  list: (n: number, items: string) => `باقي لك ${n} مباريات جايّة:\n${items}`,
  full: (m: any, role: string) => role === 'in' ? `✅ اكتمل العدد في «${titleOf(m)}» 🔥` : `✅ اكتمل العدد في «${titleOf(m)}». أنت في الاحتياط وننبهك إذا انفتح مقعد`,
  team: (m: any, side: string) => `📋 اعتُمدت تشكيلة «${titleOf(m)}»: أنت في الفريق ${side === 'g' ? '🟢' : '🎨'}`,
  cancel: (m: any, r: string) => `🚫 تم إلغاء «${titleOf(m)}»${r ? ' · السبب: ' + r : ''}`,
  back: (m: any) => `✅ رجعت «${titleOf(m)}» وصارت قائمة من جديد، سجّل حضورك`,
};
const regs = (rsvps: Record<string, any>, mid: string, ss: string[]) =>
  Object.entries(rsvps).filter(([, r]: any) => r && r.m && r.m[mid] && ss.includes(r.m[mid].s)).map(([u, r]: any) => [u, r.m[mid]] as [string, any]);

/* ---- أحداث فورية (تُستدعى من api.mts) ---- */
export async function checkFull() {
  const [matches, rsvps, access] = await Promise.all([readColl('matches'), readColl('rsvps'), readColl('access')]);
  const ms: Record<string, any> = await readColl('mstate');
  const now = Date.now(); const upd: Record<string, any> = {};
  for (const [mid, m] of Object.entries<any>(matches)) {
    if (m.cancelled || !+m.format) continue;
    const st = startMs(m); if (!isFinite(st) || st < now) continue;
    const cap = 2 * +m.format, gOpen = m.guests !== false;
    const okU = (u: string) => !!(access[u] && access[u].status === 'ok');
    /* ترتيب الدخول: أول واحد يسجّل أول واحد ياخذ المقعد (نفس منطق التطبيق) */
    const ents: any[] = [];
    for (const [u, r] of Object.entries<any>(rsvps)) { const x = r && r.m && r.m[mid]; if (okU(u) && x && x.s) ents.push({ uid: u, s: x.s, g: gOpen ? Math.max(0, Math.min(5, +x.g || 0)) : 0, ts: +x.ts || 0, vol: x.s === 'sub' && x.w === 0 }); }
    ents.sort((a, b) => a.ts - b.ts || (a.uid < b.uid ? -1 : 1));
    const going: string[] = [], queue: string[] = []; let used = 0;
    for (const p of ents.filter((p) => p.s === 'in' || (p.s === 'sub' && !p.vol))) {
      if (used < cap) { going.push(p.uid); used += 1 + Math.max(0, Math.min(p.g, cap - used - 1)); } else queue.push(p.uid);
    }
    const prev = ms[mid] || {}; const isFull = used >= cap; const left = Math.max(0, cap - used);
    const volSubs = ents.filter((p) => p.s === 'sub').map((p) => p.uid);
    const inU = ents.filter((p) => p.s === 'in').map((p) => p.uid);
    const next: any = { g: going, q: queue, f: prev.f };
    const firstSeen = !prev.g;
    /* اكتمل العدد: يوصل كل مرة يكتمل من جديد (مو مرة وحدة بس) */
    if (isFull && prev.f !== 'full') {
      next.f = 'full';
      if (prev.f !== undefined || await claim('full_' + mid)) {
        const kb = prev.f === undefined ? 'f' + mid : 'f' + mid + '_' + now.toString(36);
        await notifyUsers({ uids: inU, key: kb, kind: 'full', h: '✅ اكتمل العدد', t: T.full(m, 'in'), title: '✅ اكتمل العدد', mid });
        await notifyUsers({ uids: volSubs.filter((u) => !inU.includes(u)), key: kb, kind: 'full', h: '✅ اكتمل العدد', t: T.full(m, 'sub'), title: '✅ اكتمل العدد', mid });
      }
    }
    /* نزل العدد: ما نرسل فورًا، نعلّمه وتأكده المهمة الدورية بعد 10 دقايق (يتفادى تذبذب اللاعب) */
    else if (!isFull && prev.f === 'full') next.f = 'short@' + now;
    else if (isFull && typeof prev.f === 'string' && prev.f.startsWith('short@')) next.f = 'full';
    else if (isFull && prev.f === 'short') next.f = 'full';
    /* ترقية الاحتياطي: كان بالانتظار وصار أساسي */
    if (!firstSeen) {
      const wasQ = new Set<string>(prev.q || []), wasG = new Set<string>(prev.g || []);
      const promoted = going.filter((u) => wasQ.has(u) && !wasG.has(u));
      for (const u of promoted) {
        await notifyUsers({ uids: [u], key: 'pr' + mid + '_' + u + '_' + now.toString(36), kind: 'promo', h: '🔼 صرت أساسي', t: isFull ? T.promoFull(m) : T.promoShort(m, left), title: '🔼 صرت أساسي', mid });
      }
    }
    if (JSON.stringify(next) !== JSON.stringify(prev)) upd[mid] = next;
  }
  if (Object.keys(upd).length) await mutate('mstate', (cur) => { const n = { ...cur }; for (const [k, v] of Object.entries(upd)) n[k] = v; return n; });
}
/* تأكيد «العدد ناقص» بعد 10 دقايق من النزول إذا ما زال ناقص */
async function confirmShort(matches: Record<string, any>, rsvps: Record<string, any>, access: Record<string, any>, now: number) {
  const ms: Record<string, any> = await readColl('mstate'); const upd: Record<string, any> = {};
  for (const [mid, v] of Object.entries<any>(ms)) {
    if (!v || typeof v.f !== 'string' || !v.f.startsWith('short@')) continue;
    if (now - +v.f.slice(6) < 10 * 60000) continue;
    const m = matches[mid]; if (!m || m.cancelled || !+m.format || startMs(m) < now) { upd[mid] = { ...v, f: 'short' }; continue; }
    const cap = 2 * +m.format; let used = 0;
    const inU = regs(rsvps, mid, ['in']).filter(([u]) => access[u] && access[u].status === 'ok');
    for (const [, x] of inU) used += 1 + (m.guests === false ? 0 : Math.max(0, Math.min(5, +x.g || 0)));
    if (used >= cap) { upd[mid] = { ...v, f: 'full' }; continue; }
    const left = cap - used; const ts36 = now.toString(36);
    await notifyUsers({ uids: inU.map(([u]) => u), key: 's' + mid + '_' + ts36, kind: 'short', h: '⚠️ العدد ناقص', t: T.short(m, left), title: '⚠️ العدد ناقص', mid });
    upd[mid] = { ...v, f: 'short' };
  }
  if (Object.keys(upd).length) await mutate('mstate', (cur) => { const n = { ...cur }; for (const [k, v] of Object.entries(upd)) n[k] = v; return n; });
}
/* ---- ملخصات أداء اللاعبين: الأرقام تحسبها صفحة الأدمن من نفس بيانات الموقع، والسيرفر يوزعها بس.
   ما تنرسل إلا بضغطة الأدمن، ومرة وحدة لكل لاعب في كل مباراة (إلا مع force). ---- */
export async function sendStatSummaries(mid: string, items: Array<{ u: string; t: string }>, force: boolean) {
  const m: any = (await readColl('matches'))[mid]; if (!m) return { sent: 0, skipped: 0, bad: 'no match' };
  let sent = 0, skipped = 0; const stamp = Date.now().toString(36);
  for (const it of items.slice(0, 150)) {
    const u = String(it && it.u || ''), t = String(it && it.t || '').trim().slice(0, 700);
    if (!/^[A-Za-z0-9_-]{1,80}$/.test(u) || t.length < 5) { skipped++; continue; }
    if (!force && !(await claim('sum_' + mid + '_' + u))) { skipped++; continue; }
    const n = await notifyUsers({ uids: [u], key: 'sm' + mid + '_' + u + (force ? '_' + stamp : ''), kind: 'sum', h: '📊 ملخص أدائك', t, title: '📊 ملخص أدائك بعد المباراة', mid });
    if (n) sent++; else skipped++;
  }
  return { sent, skipped };
}
export async function onTeamsPublished(mid: string, data: any) {
  const m: any = (await readColl('matches'))[mid]; if (!m || m.cancelled) return;
  if (!(await claim('teams_' + mid))) return;
  for (const side of ['g', 'c']) {
    const uids = (Array.isArray(data && data[side]) ? data[side] : []).filter((x: any) => typeof x === 'string' && !x.startsWith('g:'));
    await notifyUsers({ uids, key: 't' + mid + side, kind: 'teams', h: '📋 التشكيلة', t: T.team(m, side), title: '📋 اعتُمدت التشكيلة', mid });
  }
}
export async function onCancel(mid: string, m: any, reason: string, cancelled: boolean) {
  const rsvps = await readColl('rsvps');
  const uids = regs(rsvps, mid, ['in', 'sub', 'watch']).map(([u]) => u);
  const k = (cancelled ? 'x' : 'y') + Date.now().toString(36);
  await notifyUsers({ uids, key: k, kind: 'cancel', h: cancelled ? '🚫 إلغاء مباراة' : '✅ رجوع مباراة', t: cancelled ? T.cancel(m, reason) : T.back(m), title: cancelled ? '🚫 تم إلغاء المباراة' : '✅ رجعت المباراة', mid });
}
export async function queueGallery(mid?: string, by?: string) {
  const k = mid ? 'g:m:' + mid : 'g:q';
  await mutate('nlog', (cur) => ({ ...cur, [k]: { ts: Date.now(), n: ((cur[k] && cur[k].n) || 0) + 1, by: by || '' } }));
}


/* ---- تذكير التسجيل الدوري (للمباريات المحددة السعة) ---- */
async function regReminder(mid: string, m: any, st: number, now: number, _matches: Record<string, any>, rsvps: Record<string, any>, access: Record<string, any>) {
  if (m.priv || m.tid || !+m.format || !m.createdAt) return;
  if (st - now <= 125 * 60000) return;            /* قبل المباراة بساعتين يتولاها تذكير الساعتين */
  if (kwHour(now) >= 23 || kwHour(now) < 8) return; /* ساعات الهدوء 11م–8ص */
  const cap = 2 * +m.format; let used = 0;
  for (const [u, x] of regs(rsvps, mid, ['in'])) if (access[u] && access[u].status === 'ok') used += 1 + (m.guests === false ? 0 : Math.max(0, Math.min(5, +x.g || 0)));
  const left = cap - used; if (left <= 0) return;  /* اكتمل العدد */
  const lk = 'rem:' + mid; let due = false, n = 0;
  await mutate('nlog', (cur) => {
    const r = cur[lk]; const base = r ? r.ts : +m.createdAt; n = r ? r.n : 0;
    if (n >= 3 || now - base < 24 * 3600000) { due = false; return cur; }
    due = true; return { ...cur, [lk]: { ts: now, n: n + 1 } };
  });
  if (!due) return;
  const groups = await readColl('groups'); const a = m.aud;
  const inAud = (u: string) => {
    if (!a || !Array.isArray(a.ids) || !a.ids.length) return true;
    if (a.t === 'players') return a.ids.includes(u);
    return a.ids.some((id: string) => groups[id] && (groups[id].members || []).includes(u));
  };
  const done = new Set(regs(rsvps, mid, ['in', 'out']).map(([u]) => u));
  const uids = Object.keys(access).filter((u) => access[u] && access[u].status === 'ok' && inAud(u) && !done.has(u));
  await notifyUsers({ uids, key: 'r' + mid + '_' + (n + 1), kind: 'rem', h: '📝 سجّل حضورك', t: T.rem(m, left, n, now), title: '📝 باقي مقاعد، سجّل حضورك', mid });
}

/* فتح التصويت على لاعب السنة: إشعار لكل قروب لأعضائه (والأدمن دائمًا) مرة وحدة لكل قروب */
async function yearVoteOpen(access: Record<string, any>, now: number) {
  const d = new Date(now + KW); const y = d.getUTCFullYear();
  if (d.getUTCMonth() !== 11 || d.getUTCDate() <= 24) return;
  const groups: Record<string, any> = await readColl('groups');
  const au: any = (await docs().get('adminuids', { type: 'json' })) || {};
  const okU = (u: string) => !!(access[u] && access[u].status === 'ok');
  const gs = Object.entries<any>(groups).filter(([, g]) => g && !g.arch);
  const many = gs.length > 1;
  const jobs: Array<{ gid: string; name: string; uids: string[] }> = gs.length
    ? gs.map(([gid, g]) => ({ gid, name: g.name || '', uids: (g.members || []).filter(okU) }))
    : [{ gid: 'all', name: '', uids: Object.keys(access).filter(okU) }];
  const inAny = new Set(jobs.flatMap((j) => j.uids));
  const loneAdmins = Object.keys(au).filter((u) => okU(u) && !inAny.has(u)); /* أدمن ما هو عضو بأي قروب: نسخة وحدة */
  for (const j of jobs) {
    if (!j.uids.length || !(await claim('yv_' + y + '_' + j.gid))) continue;
    const uids = [...new Set([...j.uids, ...(j === jobs[0] ? loneAdmins : [])])];
    const t = `انفتح التصويت على لاعب السنة ${y}${many && j.name ? ' في «' + j.name + '»' : ''} 🏆 صوّت من الرئيسية قبل يوم 1 يناير. وتصوّت للاعبين اللي لعبت معهم ${y >= 2027 ? 8 : 4} مباريات أو أكثر.`;
    await notifyUsers({ uids, key: 'yv' + y + '_' + j.gid, kind: 'award', h: '🗳 تصويت لاعب السنة', t, title: '🗳 انفتح التصويت على لاعب السنة' });
  }
}
/* ---- الوظيفة المجدولة كل 15 دقيقة ---- */
/* نهاية كل مباراة: اللي كانوا Going فيها وباقي لهم 3 مباريات قادمة أو أكثر يوصلهم عدّاد وقائمة */
async function matchEndLists(matches: Record<string, any>, rsvps: Record<string, any>, access: Record<string, any>, now: number) {
  const ok = (u: string) => !!(access[u] && access[u].status === 'ok');
  const WK = (m: any) => (m.date ? new Date(m.date + 'T00:00:00').toLocaleDateString('ar-KW-u-nu-latn', { weekday: 'long', day: 'numeric', month: 'long' }) : '');
  const upcoming = Object.entries<any>(matches).filter(([, m]) => m && !m.cancelled && m.done !== true && isFinite(startMs(m)) && startMs(m) > now).sort((a, b) => startMs(a[1]) - startMs(b[1]));
  for (const [mid, m] of Object.entries<any>(matches)) {
    if (!m || m.cancelled) continue;
    const st = startMs(m); if (!isFinite(st)) continue;
    const ended = m.done === true || now >= st + 3 * 3600000;
    if (!ended || now - st > 6 * 3600000) continue;
    if (!(await claim('end_' + mid))) continue;
    for (const [u] of regs(rsvps, mid, ['in'])) {
      if (!ok(u)) continue;
      const mine = upcoming.filter(([id]) => regs(rsvps, id, ['in']).some(([x]) => x === u));
      if (mine.length < 3) continue;
      const items = mine.slice(0, 8).map(([, x]) => '• ' + WK(x) + (x.time ? ' ' + time12(x.time) : '') + ' · ' + titleOf(x)).join('\n');
      await notifyUsers({ uids: [u], key: 'ls' + mid + '_' + u, kind: 'list', h: '📋 مبارياتك الجاية', t: T.list(mine.length, items), title: '📋 باقي لك ' + mine.length + ' مباريات' });
    }
  }
}
export async function runJobs() {
  const now = Date.now();
  const [matches, rsvps, access, votes] = await Promise.all([readColl('matches'), readColl('rsvps'), readColl('access'), readColl('votes')]);
  const ok = (u: string) => !!(access[u] && access[u].status === 'ok');
  for (const [mid, m] of Object.entries<any>(matches)) {
    if (m.cancelled) continue;
    const st = startMs(m); if (!isFinite(st)) continue;
    /* تذكير قبل المباراة بساعتين */
    if (st > now + 20 * 60000 && st - now <= 120 * 60000 && (await claim('pre_' + mid + '_' + st))) {
      for (const role of ['in', 'sub', 'watch']) {
        const uids = regs(rsvps, mid, [role]).map(([u]) => u).filter(ok);
        await notifyUsers({ uids, key: 'p' + mid + role, kind: 'pre', h: '⏰ تذكير', t: T.pre(m, role), title: '⏰ المباراة بعد ساعتين', mid });
      }
    }
    /* تذكير التسجيل الدوري: كل 6 ساعات لغير المسجلين حتى يكتمل العدد */
    await regReminder(mid, m, st, now, matches, rsvps, access);
    /* التصويت */
    if (isFB(m)) {
      const open = st + 60 * 60000;
      const d = new Date(open + KW); const close = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() + 1) - KW;
      /* «نهاية المباراة» = ضغطة زر الإنهاء (done) أو 3 ساعات من البداية، أيهما أول، وما يتأخر عن ساعتين قبل قفل التصويت */
      const endAt = m.done === true ? open : Math.min(st + 3 * 3600000, close - 2 * 3600000);
      if (now >= Math.max(open, endAt) && now < close) {
        const going = regs(rsvps, mid, ['in']).map(([u]) => u).filter(ok);
        if (await claim('vote1_' + mid)) await notifyUsers({ uids: going, key: 'v1' + mid, kind: 'vote', h: '🌟 التصويت مفتوح', t: T.vote1(m), title: '🌟 صوّت الحين', mid });
        if (now >= open + 2 * 3600000 && close - now <= 3 * 3600000 && (await claim('vote2_' + mid))) {
          for (const u of going) {
            const v = votes[u] || {}; const a = !(v.o && v.o[mid]), b = !(v.r && v.r[mid]);
            if (!a && !b) continue;
            const miss = a && b ? 'رجل المباراة وصخرة الدفاع' : a ? 'رجل المباراة' : 'صخرة الدفاع';
            await notifyUsers({ uids: [u], key: 'v2' + mid, kind: 'vote', h: '⏳ قرب قفل التصويت', t: T.vote2(m, miss), title: '⏳ قرب قفل التصويت', mid });
          }
        }
      }
    }
  }
  try { await yearVoteOpen(access, now); } catch {}
  try { await confirmShort(matches, rsvps, access, now); } catch {}
  try { await matchEndLists(matches, rsvps, access, now); } catch {}
  /* المعرض: إشعار مجمّع بعد 10 دقائق من آخر رفع */
  const log = await readColl('nlog'); const gq = log['g:q'];
  /* ملفات مربوطة بمباراة: إشعار مجمّع لمسجلي تلك المباراة (Going أو احتياط أو مشاهد) */
  for (const [k, q] of Object.entries<any>(log)) {
    if (!k.startsWith('g:m:') || now - q.ts < 5 * 60000) continue;
    const gmid = k.slice(4); let n = 0;
    await mutate('nlog', (cur) => { const x = { ...cur }; n = x[k] ? x[k].n : 0; delete x[k]; return x; });
    const gm = matches[gmid]; if (!gm || n <= 0) continue;
    const to = regs(rsvps, gmid, ['in', 'sub', 'watch']).map(([u]) => u).filter((u) => ok(u) && u !== q.by);
    if (to.length) await notifyUsers({ uids: to, key: 'gm' + gmid + now.toString(36), kind: 'gal', h: '📸 جديد في مباراتك', t: T.galM(gm, n), title: '📸 جديد في «' + titleOf(gm) + '»', mid: gmid });
  }
  if (gq && now - gq.ts >= 10 * 60000) {
    let n = 0; await mutate('nlog', (cur) => { const q = cur['g:q']; n = q ? q.n : 0; const x = { ...cur }; delete x['g:q']; return x; });
    if (n > 0) await notifyUsers({ uids: Object.keys(access).filter(ok), key: 'g' + now.toString(36), kind: 'gal', h: '📸 المعرض', t: T.gal(n), title: '📸 جديد في المعرض' });
  }
  await checkFull();
  await flushQueue();
}

/* ---- تجربة الأدمن على نفسه ---- */
export async function sendTests(uid: string) {
  const m = { date: '2026-12-04', time: '21:00', format: '7', sport: 'football' };
  const L: Array<[string, string]> = [['⏰ المباراة بعد ساعتين', T.pre(m, 'in')], ['🌟 صوّت الحين', T.vote1(m)], ['⏳ قرب قفل التصويت', T.vote2(m, 'رجل المباراة')], ['📸 جديد في المعرض', T.gal(2)], ['✅ اكتمل العدد', T.full(m, 'in')], ['📋 اعتُمدت التشكيلة', T.team(m, 'g')], ['🚫 تم إلغاء المباراة', T.cancel(m, 'الطقس')]];
  let reached = 0;
  for (const [t, b] of L) reached += await pushTo([uid], { t: '🧪 ' + t, b, u: '/' });
  return { sent: L.length, reached };
}


/* ---- البطولات ---- */
const fmtDay = (d: string) => (d ? new Date(d + 'T00:00:00').toLocaleDateString('ar-KW-u-nu-latn', { weekday: 'long', day: 'numeric', month: 'long' }) : '');
function tourCtx(t: any, m: any) {
  const A = (t && (t.teams || []).find((x: any) => x.id === m.ta)) || { n: 'الفريق الأول', m: [] };
  const B = (t && (t.teams || []).find((x: any) => x.id === m.tb)) || { n: 'الفريق الثاني', m: [] };
  return { A, B, uids: [...(A.m || []), ...(B.m || [])] as string[] };
}
export async function onTourMatch(mid: string, m: any) {
  const t: any = (await readColl('tournaments'))[m.tid]; if (!t) return;
  const { A, B, uids } = tourCtx(t, m);
  const body = `🏆 ${t.name}${m.rdn ? ' · ' + m.rdn : ''}\n${A.n} ⚔️ ${B.n}\n📅 ${fmtDay(m.date)}${m.time ? ' · ⏰ ' + time12(m.time) : ''}${m.place ? '\n📍 ' + m.place : ''}`;
  await notifyUsers({ uids, key: 'tm' + mid, kind: 'tour', h: '🏆 مباراة بطولة', t: body, title: '🏆 تحدد موعد مباراتكم', mid });
}
export async function onTourResult(mid: string, m: any, done: boolean) {
  const t: any = (await readColl('tournaments'))[m.tid]; if (!t) return;
  const { A, B, uids } = tourCtx(t, m);
  const k = (done ? 'tr' : 'tu') + mid + Date.now().toString(36);
  if (!done) {
    await notifyUsers({ uids, key: k, kind: 'tour', h: '↩️ تصحيح نتيجة', t: `↩️ تم التراجع عن نتيجة مباراة ${A.n} و${B.n} في ${t.name}. بانتظار اعتماد النتيجة الصحيحة.`, title: '↩️ تصحيح نتيجة بطولة', mid });
    return;
  }
  const ev: any = (await readColl('events'))[mid] || {};
  let gs = 0, cs = 0; for (const e of ev.g || []) { if (e.side === 'g') gs++; else cs++; }
  let line: string, champ = '';
  if (gs === cs) {
    if (m.tw === 'a' || m.tw === 'b') { const w = m.tw === 'a' ? A : B, l = m.tw === 'a' ? B : A; line = `${w.n} فاز على ${l.n} بركلات الترجيح (${gs}-${cs} بعد الوقت الأصلي)`; if (m.fin) champ = w.n; }
    else line = `تعادل ${A.n} مع ${B.n} ${gs}-${cs}`;
  } else {
    const aw = gs > cs; const w = aw ? A : B, l = aw ? B : A; line = `${w.n} فاز على ${l.n} ${Math.max(gs, cs)}-${Math.min(gs, cs)}`; if (m.fin) champ = w.n;
  }
  const body = `🏆 ${t.name}${m.rdn ? ' · ' + m.rdn : ''}\n${line}${champ ? '\n🥇 بطل البطولة: ' + champ + ' 👏' : ''}`;
  await notifyUsers({ uids, key: k, kind: 'tour', h: champ ? '🥇 بطل البطولة' : '🏆 نتيجة مباراة', t: body, title: champ ? '🥇 انتهت البطولة' : '🏆 نتيجة جديدة', mid });
}
export async function onWelcome(uid: string) {
  const pl: any = (await readColl('players'))[uid]; const nm = (pl && pl.name) || '';
  const body = `🎉 مبروك${nm ? ' يا ' + nm : ''}! تم قبولك في تقسيمة بوبيبي للأنشطة الرياضية. حياك الله معنا ⚽ سجّل حضورك من إعلانات اللعب، ومن 🔔 تقدر تتحكم بالإشعارات اللي توصلك.`;
  await notifyUsers({ uids: [uid], key: 'welcome', kind: 'welcome', h: '🎉 مبروك القبول', t: body, title: '🎉 مبروك، تم قبولك' });
}


export async function onTeamsChanged(mid: string, prev: any, data: any) {
  const m: any = (await readColl('matches'))[mid]; if (!m || m.cancelled) return;
  const sideOf = (T: any, u: string) => (T && Array.isArray(T.g) && T.g.includes(u) ? 'g' : T && Array.isArray(T.c) && T.c.includes(u) ? 'c' : '');
  const ts = Date.now().toString(36);
  for (const side of ['g', 'c']) {
    const uids = (Array.isArray(data && data[side]) ? data[side] : []).filter((x: any) => typeof x === 'string' && !x.startsWith('g:') && sideOf(prev, x) !== side);
    if (uids.length) await notifyUsers({ uids, key: 't' + mid + side + ts, kind: 'teams', h: '📋 التشكيلة', t: T.team(m, side), title: '📋 تحديث التشكيلة', mid });
  }
}

/* انسحب لاعب بعد نشر التشكيلة: يدخل بدله أول لاعب غير موزّع (الاحتياطي اللي تصعّد) بنفس الفريق، بدون إشعار */
export async function syncTeams() {
  const [matches, rsvps, access, teams, drafts] = await Promise.all([readColl('matches'), readColl('rsvps'), readColl('access'), readColl('teams'), readColl('teamsDraft')]);
  const now = Date.now();
  for (const [mid, T] of Object.entries<any>(teams)) {
    const m: any = matches[mid]; if (!m || m.cancelled || !T) continue;
    const st = startMs(m); if (!isFinite(st) || st < now) continue;
    const cap = +m.format ? 2 * +m.format : Infinity, gOpen = m.guests !== false;
    const ents: any[] = [];
    for (const [u, r] of Object.entries<any>(rsvps)) {
      if (!access[u] || access[u].status !== 'ok') continue;
      const x = r && r.m && r.m[mid]; if (x && x.s) ents.push({ uid: u, s: x.s, g: gOpen ? Math.max(0, Math.min(5, +x.g || 0)) : 0, ts: +x.ts || 0, vol: x.s === 'sub' && x.w === 0 });
    }
    ents.sort((a, b) => a.ts - b.ts || (a.uid < b.uid ? -1 : 1));
    const going = new Map<string, number>(); let used = 0;
    for (const p of ents.filter((p) => p.s === 'in' || (cap !== Infinity && p.s === 'sub' && !p.vol))) {
      if (cap !== Infinity && used >= cap) break;
      const g = cap === Infinity ? p.g : Math.max(0, Math.min(p.g, cap - used - 1));
      going.set(p.uid, g); used += 1 + g;
    }
    const valid = (id: string) => { if (id.startsWith('g:')) { const [, u, i] = id.split(':'); return going.has(u) && +i <= (going.get(u) as number); } return going.has(id); };
    const oldG: string[] = Array.isArray(T.g) ? T.g : [], oldC: string[] = Array.isArray(T.c) ? T.c : [];
    const g = oldG.filter(valid), c = oldC.filter(valid);
    const remG = oldG.filter((id) => !id.startsWith('g:') && !valid(id)).length, remC = oldC.filter((id) => !id.startsWith('g:') && !valid(id)).length;
    const used2 = new Set([...g, ...c]);
    const free = [...going.keys()].filter((u) => !used2.has(u));
    for (let i = 0; i < remG && free.length; i++) g.push(free.shift() as string);
    for (let i = 0; i < remC && free.length; i++) c.push(free.shift() as string);
    if (JSON.stringify(g) === JSON.stringify(oldG) && JSON.stringify(c) === JSON.stringify(oldC)) continue;
    const gn: Record<string, any> = {}; for (const [k, v] of Object.entries<any>(T.gn || {})) if (g.includes(k) || c.includes(k)) gn[k] = v;
    const ts = Date.now();
    await mutate('teams', (cur) => ({ ...cur, [mid]: { ...(cur[mid] || {}), g, c, gn, ts } }));
    if (drafts[mid]) await mutate('teamsDraft', (cur) => ({ ...cur, [mid]: { ...(cur[mid] || {}), g, c, gn, ts } }));
  }
}
