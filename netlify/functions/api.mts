import { getStore } from '@netlify/blobs';
import { getUser } from '@netlify/identity';
import * as webpush from 'web-push';
import { checkFull, syncTeams, onTeamsChanged, onTeamsPublished, onCancel, queueGallery, sendTests, onTourMatch, onTourResult, onWelcome, notifyUsers, sendStatSummaries } from '../lib/notify.mts';
import { BK_COLLS, backups, dumpAll, saveBackup, restoreFrom, readBkStatus } from '../lib/backup.mts';

/* ---- الصلاحيات (نفس قواعد النسخة القديمة، لكن تُفرض على السيرفر) ---- */
const READ_ALL = ['matches','gallery','access','config','awards','motm','feed','teams','rsvps','stats','players','reacts','events','profiles','rock','tournaments','pmedia'];
const ADMIN_ONLY = new Set(['errlog','usage','subinv','ninv','complaints','pmedia','greq','reports','matches','gallery','access','config','awards','motm','feed','teams','teamsDraft','bans','events','stats','rock','alerts','groups','thanks','tournaments','emails','audit','phones','wa_queue','mstate']);
const SELF_WRITE = new Set(['rsvps','players','reacts','votes','inbox','views','push']); // اللاعب يكتب وثيقته فقط، والأدمن يكتب أي وحدة
const MAX_DOC = 400_000;
const MAX_ASSET = 5_800_000;

const admins = () => (process.env.ADMIN_EMAILS || '').toLowerCase().split(/[,\s]+/).filter(Boolean);
const json = (o: unknown, status = 200) => new Response(JSON.stringify(o), { status, headers: { 'content-type': 'application/json', 'cache-control': 'no-store' } });
const bad = (m: string, s = 400) => json({ error: m }, s);
const okName = (s: string) => /^[A-Za-z0-9_-]{1,80}$/.test(s);

const docs = () => getStore({ name: 'bibi-docs', consistency: 'strong' });
const key = (c: string) => 'c/' + c;

async function readColl(c: string): Promise<Record<string, any>> {
  const r = await docs().get(key(c), { type: 'json' });
  return (r as Record<string, any>) || {};
}

async function mutate(c: string, fn: (cur: Record<string, any>) => Record<string, any>) {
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
/* الحرمان يغطي أول N مباريات تبدأ بعد وقت فرض العقوبة */
const startMs = (m: any) => (m && m.date ? Date.parse(`${m.date}T${m.time || '00:00'}:00+03:00`) : NaN);
function bannedMatchIds(ban: any, matches: Record<string, any>): Set<string> {
  const out = new Set<string>();
  if (!ban || !(+ban.games > 0)) return out;
  Object.entries(matches).map(([id, m]) => ({ id, t: startMs(m) })).filter((x) => isFinite(x.t) && x.t > (+ban.ts || 0))
    .sort((a, b) => a.t - b.t).slice(0, +ban.games).forEach((x) => out.add(x.id));
  return out;
}
const bump = () => docs().setJSON('rev', { v: Date.now() + '-' + Math.random().toString(36).slice(2, 7) });

/* ---- مفاتيح الإشعارات: تتولد مرة وحدة وتنحفظ على السيرفر فقط ---- */
async function vapid(): Promise<{ publicKey: string; privateKey: string }> {
  const st = docs();
  let k: any = await st.get('vapid', { type: 'json' });
  if (!k) {
    await st.setJSON('vapid', webpush.generateVAPIDKeys(), { onlyIfNew: true });
    k = await st.get('vapid', { type: 'json' });
  }
  return k;
}
async function sendPush(origin: string, uids: string[], payload: { t: string; b: string; u?: string }) {
  const k = await vapid();
  const all = await readColl('push');
  let sent = 0, dead: Array<[string, string]> = [];
  const reached = new Set<string>();
  for (const uid of uids) {
    const rec = all[uid];
    if (!rec || !Array.isArray(rec.subs)) continue;
    for (const sub of rec.subs) {
      try {
        await webpush.sendNotification(sub, JSON.stringify(payload), { TTL: 86400, vapidDetails: { subject: origin, publicKey: k.publicKey, privateKey: k.privateKey } });
        sent++; reached.add(uid);
      } catch (e: any) {
        if (e && (e.statusCode === 404 || e.statusCode === 410)) dead.push([uid, sub.endpoint]);
      }
    }
  }
  if (dead.length) await mutate('push', (cur) => {
    const n = { ...cur };
    for (const [u, ep] of dead) if (n[u]) n[u] = { ...n[u], subs: (n[u].subs || []).filter((s: any) => s.endpoint !== ep) };
    return n;
  });
  return { sent, reached: reached.size };
}

async function notifyAdmins(origin: string, t: string, b: string) {
  try {
    const au: any = (await docs().get('adminuids', { type: 'json' })) || {};
    await sendPush(origin, Object.keys(au), { t, b, u: '/' });
  } catch {}
}

/* الجمهور: null = الكل، وإلا مجموعة uid المسموح لهم */
function hostSet(m: any, groups: Record<string, any>): Set<string> | null {
  const a = m && m.aud;
  if (!a || !Array.isArray(a.ids) || !a.ids.length) return null;
  if (a.t === 'players') return new Set(a.ids.map(String));
  if (a.t === 'groups') { const s = new Set<string>(); for (const g of a.ids) { const gr = groups[g]; if (gr && Array.isArray(gr.members)) gr.members.forEach((u: any) => s.add(String(u))); } return s; }
  return null;
}
/* الجمهور الكامل = أعضاء القروب المضيف + أعضاء القروبات المدعوة كضيوف (محتاجين نكمل العدد) */
function audSet(m: any, groups: Record<string, any>): Set<string> | null {
  const h = hostSet(m, groups);
  if (!h) return null;
  const g = m && m.gst;
  if (g && Array.isArray(g.ids)) for (const id of g.ids) { const gr = groups[id]; if (gr && Array.isArray(gr.members)) gr.members.forEach((u: any) => h.add(String(u))); }
  return h;
}
function audLabel(m: any, groups: Record<string, any>): string {
  const a = m && m.aud;
  if (!a) return '';
  if (a.t === 'groups') { const n = a.ids.map((g: string) => (groups[g] && groups[g].name) || '').filter(Boolean); return n.length ? n.join(' + ') : 'مجموعة'; }
  return 'لاعبين مختارين';
}
function cleanAud(a: any) {
  if (!a || typeof a !== 'object' || !Array.isArray(a.ids)) return null;
  const ids = a.ids.map((x: any) => String(x)).filter((x: string) => /^[A-Za-z0-9_-]{1,64}$/.test(x)).slice(0, 200);
  if (!ids.length || (a.t !== 'groups' && a.t !== 'players')) return null;
  return { t: a.t, ids };
}


/* ---- المشرف الفرعي: صلاحيات محصورة بقروبه ---- */
const subGroupsOf = (groups: Record<string, any>, uid: string): string[] =>
  Object.entries(groups).filter(([, g]: any) => g && Array.isArray(g.subs) && g.subs.includes(uid)).map(([id]) => id);
const matchGroupIds = (m: any): string[] | null => (m && m.aud && m.aud.t === 'groups' && Array.isArray(m.aud.ids) && m.aud.ids.length ? m.aud.ids.map(String) : null);
const managedBy = (m: any, subOf: string[]) => { const g = matchGroupIds(m); return !!g && g.every((x) => subOf.includes(x)); };
async function auditLog(by: string, c: string, op: string, id: string, gid: string, note = '') {
  const k = Date.now() + '_' + Math.random().toString(36).slice(2, 6);
  await mutate('audit', (cur) => {
    const n: Record<string, any> = { ...cur, [k]: { ts: Date.now(), by, c, op, id, gid, note } };
    const keys = Object.keys(n).sort(); if (keys.length > 600) for (const x of keys.slice(0, keys.length - 600)) delete n[x];
    return n;
  });
}
const REPORT_KINDS: Record<string, string> = { rename: 'تغيير اسم لاعب', penalty: 'عقوبة للاعب', award: 'اعتماد جوائز', tournament: 'بطولة جديدة', level: 'تغيير مستوى لاعب', other: 'أخرى' };
const SUB_COLLS = new Set(['matches', 'events', 'teams', 'teamsDraft']);

export default async (req: Request) => {
  const url = new URL(req.url);
  const path = url.pathname.replace(/^\/api\/?/, '');

  /* ---- طابور الواتساب: جهة بيبي/ميوز (مفتاح سري WA_API_KEY، بدونه ما يشتغل أبدًا) ----
     pull: يرجّع بس الرسائل اللي وافق عليها الأدمن. ack: يسجّل النتيجة. هالموقع ما يرسل واتساب بنفسه. */
  const PRI: Record<string, number> = { award: 0, vote: 0, full: 1, short: 1, pre: 2, rem: 2, list: 3, sum: 4, promo: 4 }; /* الأهم يطلع أول لو وصلنا السقف */
  if (path === 'wa/pull' || path === 'wa/ack') {
    const key = process.env.WA_API_KEY || '';
    const got = req.headers.get('x-wa-key') || '';
    if (!key || key.length < 16 || got !== key) return bad('unauthorized', 401);
    if (path === 'wa/pull' && req.method === 'GET') {
      const lim = Math.max(1, Math.min(20, +(url.searchParams.get('limit') || 10)));
      const cap = Math.max(1, +(process.env.WA_DAILY_CAP || 200));
      const q: Record<string, any> = await readColl('wa_queue'); const now = Date.now();
      const sentToday = Object.values<any>(q).filter((x) => x && (x.st === 'sent' || x.st === 'sending') && now - (+x.at || 0) < 86400000).length;
      const room = Math.max(0, Math.min(lim, cap - sentToday));
      const take = Object.entries<any>(q).filter(([, x]) => x && x.st === 'approved').sort((a, b) => (PRI[a[1].k] ?? 5) - (PRI[b[1].k] ?? 5) || a[1].ts - b[1].ts).slice(0, room);
      if (take.length) await mutate('wa_queue', (cur) => { const n = { ...cur }; for (const [k] of take) if (n[k] && n[k].st === 'approved') n[k] = { ...n[k], st: 'sending', at: now }; return n; });
      return json({ items: take.map(([id, x]) => ({ id, phone: x.p, text: x.tx, kind: x.k, mid: x.mid })), remainingToday: Math.max(0, cap - sentToday - take.length) });
    }
    if (path === 'wa/ack' && req.method === 'POST') {
      let b: any; try { b = await req.json(); } catch { return bad('bad json'); }
      const id = String((b && b.id) || ''); const st = String((b && b.st) || '');
      if (!id || !['sent', 'failed', 'no_chat', 'optout'].includes(st)) return bad('bad ack');
      let to = '';
      await mutate('wa_queue', (cur) => { if (!cur[id]) return cur; to = cur[id].to; return { ...cur, [id]: { ...cur[id], st, at: Date.now() } }; });
      if (st === 'optout' && to) await mutate('players', (cur) => ({ ...cur, [to]: { ...(cur[to] || {}), np: { ...(((cur[to] || {}).np) || {}), s_wa: 0 } } }));
      return json({ ok: true });
    }
    return bad('not found', 404);
  }
  const user: any = await getUser();
  if (!user) return bad('unauthorized', 401);
  const uid: string = user.id;
  const email: string = (user.email || '').toLowerCase();
  const admin = admins().includes(email);

  if (req.method !== 'GET') {
    const origin = req.headers.get('origin');
    if (origin && new URL(origin).host !== url.host) return bad('bad origin', 403);
  }

  /* ---- لقطة البيانات ---- */
  if (path === 'snapshot' && req.method === 'GET') {
    const revDoc: any = await docs().get('rev', { type: 'json' });
    const rev = (revDoc && revDoc.v) || '0';
    if (admin) { const au: any = (await docs().get('adminuids', { type: 'json' })) || {}; if (!au[uid]) { au[uid] = Date.now(); await docs().setJSON('adminuids', au); } }
    if (!admin && email) {
      try {
        const si: Record<string, any> = await readColl('subinv'); const hit = si[email];
        if (hit && Array.isArray(hit.g) && hit.g.length) {
          const gs0: Record<string, any> = await readColl('groups'); const ok = hit.g.filter((x: string) => gs0[x]);
          if (ok.length) {
            await mutate('groups', (cur) => { const n = { ...cur }; for (const gid of ok) if (n[gid]) n[gid] = { ...n[gid], members: [...new Set([...(n[gid].members || []), uid])], subs: [...new Set([...(n[gid].subs || []), uid])] }; return n; });
            for (const gid of ok) { try { await auditLog(uid, 'groups', 'subactivate', gid, gid, ''); } catch {} }
            const nm0 = ok.map((x: string) => gs0[x].name).join('، ');
            try { await notifyUsers({ uids: [uid], key: 'subok_' + uid + '_' + Date.now(), kind: 'welcome', h: '🛡 صرت مشرف فرعي', t: 'تم تفعيل صلاحية المشرف الفرعي لقروب «' + nm0 + '». تلقاك زر «قروبي» في صفحتك.' }); } catch {}
            await notifyAdmins(url.origin, '🛡 تفعيل مشرف فرعي', 'دخل المشرف المدعو وتفعّلت صلاحيته لقروب «' + nm0 + '»');
          }
          await mutate('subinv', (cur) => { const n = { ...cur }; delete n[email]; return n; });
          await bump();
        }
      } catch {}
    }
    const grpAll0: Record<string, any> = admin ? {} : await readColl('groups');
    const subOf: string[] = admin ? [] : subGroupsOf(grpAll0, uid);
    const me = { uid, admin, sub: subOf, name: user.name || '', pic: user.pictureUrl || '' };
    // سجّل الاسم/الصورة العامة مرة وحدة
    let profiles: Record<string, any> = await readColl('profiles');
    const p = profiles[uid];
    let eh = 0; for (const ch of email) eh = (Math.imul(eh, 31) + ch.charCodeAt(0)) | 0;
    const ehs = email ? eh.toString(36) : '';
    if (!p || p.name !== (user.name || '') || p.pic !== (user.pictureUrl || '') || (email && p.em !== ehs)) {
      /* الإيميل يُحفظ بمخزن خاص بالأدمن فقط، والملف العام يحمل بصمة تغيّر فقط */
      if (email) await mutate('emails', (cur) => { const l: any[] = ((cur[uid] && cur[uid].l) || []).slice(); const i = l.findIndex((x: any) => x.e === email); if (i >= 0) l[i] = { ...l[i], ts: Date.now() }; else l.unshift({ e: email, ts: Date.now() }); return { ...cur, [uid]: { l: l.slice(0, 5) } }; });
      await mutate('profiles', (cur) => ({ ...cur, [uid]: { name: user.name || '', pic: user.pictureUrl || '', ...(ehs ? { em: ehs } : {}) } }));
      profiles = await readColl('profiles');
      await bump();
    }
    if (url.searchParams.get('rev') === rev && rev !== '0') return json({ same: true, rev, me });
    const colls: Record<string, any> = { profiles };
    const names = READ_ALL.filter((c) => c !== 'profiles').concat(admin ? ['teamsDraft', 'votes', 'bans', 'inbox', 'views', 'suggestions', 'alerts', 'groups', 'thanks', 'emails', 'audit', 'reports', 'greq', 'subinv', 'ninv', 'complaints', 'phones', 'wa_queue'] : []);
    const got = await Promise.all(names.map((c) => readColl(c)));
    names.forEach((c, i) => (colls[c] = got[i]));
    if (!admin) {
      { const cp: Record<string, any> = await readColl('complaints'); colls.complaints = Object.fromEntries(Object.entries<any>(cp).filter(([, x]) => x && x.by === uid).map(([k, x]) => [k, { gid: x.gid, text: x.text, ts: x.ts, st: x.st, note: x.note || '' }])); }
      colls.pmedia = Object.fromEntries(Object.entries<any>(colls.pmedia || {}).filter(([, x]) => x && (x.uid === uid || x.st === 'ok')));
      const mAll: Record<string, any> = colls.matches || {};
      if (Object.values(mAll).some((m: any) => m && m.aud)) {
        const grp = await readColl('groups');
        const out2: Record<string, any> = {};
        for (const [k, m] of Object.entries(mAll) as any) {
          const set = audSet(m, grp);
          if (!set) { out2[k] = m; continue; }
          if (set.has(uid)) { const { aud, gok, ...rest } = m; const hs0 = hostSet(m, grp); out2[k] = { ...rest, audName: audLabel(m, grp), ...(m.gst && hs0 && !hs0.has(uid) ? { guest: true, gme: Array.isArray(gok) && gok.includes(uid) } : {}) }; }
          else out2[k] = { date: m.date, time: m.time, sport: m.sport, sportOther: m.sportOther, format: m.format, createdAt: m.createdAt, cancelled: m.cancelled, done: m.done, priv: true };
        }
        colls.matches = out2;
      }
      { const gq: Record<string, any> = await readColl('greq'); const mq: Record<string, any> = await readColl('matches'); const outq: Record<string, any> = {};
        for (const [mid, d] of Object.entries<any>(gq)) { const mine = managedBy(mq[mid], subOf); const o2: Record<string, any> = {}; for (const [u, v] of Object.entries<any>(d || {})) if (mine || u === uid) o2[u] = v; if (Object.keys(o2).length) outq[mid] = o2; }
        colls.greq = outq; }
      const gAll = await readColl('groups');
      colls.gnames = Object.fromEntries(Object.entries<any>(gAll).map(([id, g]) => [id, { name: (g && g.name) || '' }]));
      if (subOf.length) { const rp = await readColl('reports'); colls.reports = Object.fromEntries(Object.entries<any>(rp).filter(([, r]) => r && r.by === uid)); }
      { const gm: Record<string, any> = colls.gallery || {}; const gOut: Record<string, any> = {};
        for (const [k, it] of Object.entries<any>(gm)) {
          const gid = it && it.gid ? String(it.gid) : '';
          const g = gid ? gAll[gid] : null;
          if (!gid || !g || g.pub === true || (Array.isArray(g.members) && g.members.includes(uid)) || (Array.isArray(g.subs) && g.subs.includes(uid))) gOut[k] = it;
        }
        colls.gallery = gOut; }
      colls.groups = Object.fromEntries(Object.entries<any>(gAll).filter(([, g]) => g && ((Array.isArray(g.members) && g.members.includes(uid)) || (Array.isArray(g.subs) && g.subs.includes(uid)))).map(([id, g]: any) => [id, subOf.includes(id) ? g : (({ inv, ...r }) => r)(g)]));
      const v = await readColl('votes');
      colls.votes = v[uid] ? { [uid]: v[uid] } : {};
      const bn = await readColl('bans');
      colls.bans = bn[uid] ? { [uid]: bn[uid] } : {};
      const vw = await readColl('views');
      colls.views = vw[uid] ? { [uid]: vw[uid] } : {};
      const ib = await readColl('inbox');
      colls.inbox = Object.fromEntries(Object.entries(ib).filter(([k]) => k.startsWith(uid + '_')));
    }
    return json({ rev, me, colls });
  }


  /* ---- رابط دعوة القروب ---- */
  if (path === 'invinfo' && req.method === 'GET') {
    const code = String(url.searchParams.get('code') || '').trim();
    if (!/^[A-Za-z0-9]{8,32}$/.test(code)) return bad('bad code', 400);
    const gAll: Record<string, any> = await readColl('groups');
    const nin: any = (await readColl('ninv'))[code];
    if (nin) { const g = gAll[nin.gid]; if (!g) return bad('invalid code', 404); return json({ ok: true, named: true, name: nin.name || '', gname: g.name || '', mine: !(nin.used && nin.used !== uid) && !(nin.email && nin.email !== email) }); }
    const gid = Object.keys(gAll).find((k) => gAll[k] && gAll[k].inv === code && !gAll[k].arch);
    if (!gid) return bad('invalid code', 404);
    return json({ ok: true, named: false, gname: gAll[gid].name || '', mine: true });
  }
  if (path === 'join' && req.method === 'POST') {
    let b: any; try { b = await req.json(); } catch { return bad('bad json'); }
    const code = String((b && b.code) || '').trim();
    if (!/^[A-Za-z0-9]{8,32}$/.test(code)) return bad('bad code', 400);
    const gAll: Record<string, any> = await readColl('groups');
    const nin: any = (await readColl('ninv'))[code];
    let gid: string | undefined;
    if (nin) {
      if (nin.email && nin.email !== email) return bad('not yours', 403);
      if (nin.used && nin.used !== uid) return bad('not yours', 403);
      gid = nin.gid; if (!gAll[gid as string]) return bad('invalid code', 404);
      if (!nin.used) { await mutate('ninv', (cur) => cur[code] ? { ...cur, [code]: { ...cur[code], used: uid, uts: Date.now() } } : cur); }
    } else gid = Object.keys(gAll).find((k) => gAll[k] && gAll[k].inv === code && !gAll[k].arch);
    if (!gid) return bad('invalid code', 404);
    const g = gAll[gid];
    if (!(g.members || []).includes(uid)) {
      await mutate('groups', (cur) => cur[gid] ? { ...cur, [gid]: { ...cur[gid], members: [...new Set([...(cur[gid].members || []), uid])] } } : cur);
      await bump();
      try {
        const pl: any = (await readColl('profiles'))[uid]; const nm = (pl && pl.name) || 'لاعب';
        const tos = [...(g.subs || [])];
        if (tos.length) await notifyUsers({ uids: tos, key: 'join_' + gid + '_' + uid, kind: 'welcome', h: '👥 عضو جديد بقروبك', t: nm + ' انضم لقروب «' + g.name + '» برابط الدعوة', title: '👥 عضو جديد بقروبك' });
        await auditLog(uid, 'groups', 'join', gid, gid, nm);
      } catch {}
    }
    return json({ ok: true, name: g.name || '' });
  }
  /* ---- أدوات الأدمن على القروبات ---- */
  if (path === 'groupadm' && req.method === 'POST') {
    if (!admin) return bad('forbidden', 403);
    let b: any; try { b = await req.json(); } catch { return bad('bad json'); }
    const act = String((b && b.act) || ''); const gid = String((b && b.gid) || '');
    if (!okName(gid)) return bad('bad gid');
    const gAll: Record<string, any> = await readColl('groups'); const g = gAll[gid];
    if (!g) return bad('not found', 404);
    if (act === 'setdef') {
      await mutate('groups', (cur) => { const n: Record<string, any> = {}; for (const [k, v] of Object.entries<any>(cur)) { const { def, ...r } = v || {}; n[k] = k === gid ? { ...r, def: true } : r; } return n; });
      await bump(); return json({ ok: true });
    }
    if (act === 'archive') {
      const on = b.on !== false;
      await mutate('groups', (cur) => { if (!cur[gid]) return cur; const { arch, ...r } = cur[gid]; return { ...cur, [gid]: on ? { ...r, arch: true } : r }; });
      await bump(); return json({ ok: true });
    }
    if (act === 'subemail') {
      const em = String(b.email || '').trim().toLowerCase();
      if (!/^[^\s@]{1,64}@[^\s@]{1,120}\.[^\s@]{2,20}$/.test(em)) return bad('bad email');
      const emails: Record<string, any> = await readColl('emails');
      const tu = Object.keys(emails).find((u) => ((emails[u] && emails[u].l) || []).some((x: any) => x && x.e === em));
      if (tu) {
        await mutate('groups', (cur) => cur[gid] ? { ...cur, [gid]: { ...cur[gid], members: [...new Set([...(cur[gid].members || []), tu])], subs: [...new Set([...(cur[gid].subs || []), tu])] } } : cur);
        try { await notifyUsers({ uids: [tu], key: 'subok_' + tu + '_' + Date.now(), kind: 'welcome', h: '🛡 صرت مشرف فرعي', t: 'عيّنك حمد مشرف فرعي لقروب «' + g.name + '». تلقاك زر «قروبي» في صفحتك. وتظل لاعب عادي بالقروب.' }); } catch {}
        await bump(); return json({ ok: true, active: true });
      }
      await mutate('subinv', (cur) => ({ ...cur, [em]: { g: [...new Set([...((cur[em] && cur[em].g) || []), gid])], ts: Date.now() } }));
      await bump(); return json({ ok: true, active: false });
    }
    if (act === 'subinvdel') {
      const em = String(b.email || '').trim().toLowerCase();
      await mutate('subinv', (cur) => { const n = { ...cur }; if (n[em]) { const ng = (n[em].g || []).filter((x: string) => x !== gid); if (ng.length) n[em] = { ...n[em], g: ng }; else delete n[em]; } return n; });
      await bump(); return json({ ok: true });
    }
    if (act === 'movesub') {
      const tu = String(b.uid || ''); const to = String(b.to || '');
      if (!okName(tu) || !okName(to) || !gAll[to] || to === gid) return bad('bad args');
      await mutate('groups', (cur) => { const n = { ...cur }; if (n[gid]) n[gid] = { ...n[gid], subs: (n[gid].subs || []).filter((u: string) => u !== tu) }; if (n[to]) n[to] = { ...n[to], members: [...new Set([...(n[to].members || []), tu])], subs: [...new Set([...(n[to].subs || []), tu])] }; return n; });
      try { await notifyUsers({ uids: [tu], key: 'mv_' + tu + '_' + Date.now(), kind: 'welcome', h: '🛡 تغيير إشرافك', t: 'صرت مشرف فرعي لقروب «' + gAll[to].name + '».' }); } catch {}
      await bump(); return json({ ok: true });
    }
    if (act === 'invnamed') {
      const nm = String(b.name || '').trim().slice(0, 40); if (!nm) return bad('no name');
      const em = String(b.email || '').trim().toLowerCase(); if (em && !/^[^\s@]{1,64}@[^\s@]{1,120}\.[^\s@]{2,20}$/.test(em)) return bad('bad email');
      const code = crypto.randomUUID().replace(/-/g, '').slice(0, 20);
      await mutate('ninv', (cur) => ({ ...cur, [code]: { gid, name: nm, ...(em ? { email: em } : {}), ts: Date.now() } }));
      await bump(); return json({ ok: true, code });
    }
    if (act === 'invnameddel') {
      const code = String(b.code || ''); if (!okName(code)) return bad('bad code');
      await mutate('ninv', (cur) => { const n = { ...cur }; delete n[code]; return n; });
      await bump(); return json({ ok: true });
    }
    return bad('bad act');
  }
  /* ---- مراقبة بسيطة: عدّاد استخدام يومي (بدون بيانات شخصية) + سجل أخطاء الواجهة ---- */
  if (path === 'ping' && req.method === 'POST') {
    const day = new Date(Date.now() + 3 * 3600e3).toISOString().slice(0, 10);
    await mutate('usage', (cur) => {
      const a: string[] = cur[day] || [];
      if (a.includes(uid)) return cur;
      const next: Record<string, any> = { ...cur, [day]: [...a, uid] };
      Object.keys(next).sort().reverse().slice(60).forEach((k) => delete next[k]);
      return next;
    });
    return json({ ok: true });
  }
  if (path === 'log' && req.method === 'POST') {
    let b: any; try { b = JSON.parse(await req.text()); } catch { return bad('bad json'); }
    const m = String((b && b.m) || '').slice(0, 200), src = String((b && b.src) || '').slice(0, 120), pg = String((b && b.pg) || '').slice(0, 40);
    if (!m) return bad('empty');
    let h = 5381; for (const ch of m + '|' + src) h = ((h * 33) ^ ch.charCodeAt(0)) >>> 0;
    const k = 'e' + h.toString(36);
    await mutate('errlog', (cur) => {
      const e = cur[k] || { m, src, pg, n: 0, first: Date.now(), users: [] };
      const users: string[] = e.users || [];
      const next: Record<string, any> = { ...cur, [k]: { ...e, n: Math.min((e.n || 0) + 1, 99999), last: Date.now(), users: users.includes(uid) || users.length >= 20 ? users : [...users, uid] } };
      const ks = Object.keys(next);
      if (ks.length > 40) ks.sort((x, y) => (next[x].last || 0) - (next[y].last || 0)).slice(0, ks.length - 40).forEach((x) => delete next[x]);
      return next;
    });
    return json({ ok: true });
  }
  if (path === 'health' && req.method === 'GET') {
    if (!admin) return bad('forbidden', 403);
    const [errlog, usage] = await Promise.all([readColl('errlog'), readColl('usage')]);
    return json({ errlog, usage: Object.fromEntries(Object.entries<any>(usage).map(([d, a]) => [d, (a || []).length])) });
  }
  /* ---- شكوى للأدمن مباشرة ---- */

  /* ---- رقم التلفون (للواتساب): اللاعب رقمه هو بس، والأدمن أي واحد. التخزين بمجموعة phones للأدمن فقط ---- */
  const phoneOk = (p: string) => /^\+[1-9]\d{6,14}$/.test(p) && (!p.startsWith('+965') || /^\+965[24569]\d{7}$/.test(p));
  if (path === 'phone' && req.method === 'GET') {
    const tu = admin && url.searchParams.get('uid') ? String(url.searchParams.get('uid')) : uid;
    const ph: Record<string, any> = await readColl('phones');
    return json({ p: (ph[tu] && ph[tu].p) || '' });
  }
  if (path === 'phone' && req.method === 'POST') {
    let b: any; try { b = await req.json(); } catch { return bad('bad json'); }
    const tu = b && b.uid && String(b.uid) !== uid ? String(b.uid) : uid;
    if (tu !== uid && !admin) return bad('forbidden', 403);
    if (!okName(tu)) return bad('bad uid');
    const raw = String((b && b.p) || '').replace(/[\s\-()]/g, '');
    if (!raw) { await mutate('phones', (cur) => { const n = { ...cur }; delete n[tu]; return n; }); await bump(); return json({ ok: true, p: '' }); }
    if (!phoneOk(raw)) return bad('bad phone');
    let dup = false;
    await mutate('phones', (cur) => { dup = Object.entries<any>(cur).some(([u, x]) => u !== tu && x && x.p === raw); return dup ? cur : { ...cur, [tu]: { p: raw, ts: Date.now() } }; });
    if (dup) return bad('phone used', 409);
    await bump(); return json({ ok: true, p: raw });
  }
  /* ملخصات أداء اللاعبين بعد حفظ إحصائيات المباراة: الأدمن بس، وبضغطة منه */
  if (path === 'statsum' && req.method === 'POST') {
    if (!admin) return bad('forbidden', 403);
    let b: any; try { b = await req.json(); } catch { return bad('bad json'); }
    const mid = String((b && b.mid) || ''); if (!okName(mid)) return bad('bad mid');
    const items = Array.isArray(b.items) ? b.items : []; if (!items.length) return bad('no items');
    const r: any = await sendStatSummaries(mid, items, b.force === true);
    if (r.bad) return bad(r.bad, 404);
    return json({ ok: true, ...r });
  }
  /* موافقة الأدمن على دفعة الواتساب */
  if (path === 'wa' && req.method === 'POST') {
    if (!admin) return bad('forbidden', 403);
    let b: any; try { b = await req.json(); } catch { return bad('bad json'); }
    const act = String((b && b.act) || ''); const keys: string[] = Array.isArray(b.keys) ? b.keys.map(String).slice(0, 200) : [];
    if (!['approve', 'skip', 'approveall', 'skipall'].includes(act)) return bad('bad act');
    let n = 0;
    await mutate('wa_queue', (cur) => {
      const o = { ...cur };
      for (const [k, v] of Object.entries<any>(o)) {
        if (!v || v.st !== 'pending') continue;
        if (act === 'approveall' || act === 'skipall' || keys.includes(k)) { o[k] = { ...v, st: (act === 'skip' || act === 'skipall') ? 'skipped' : 'approved', ap: Date.now() }; n++; }
      }
      return o;
    });
    await bump(); return json({ ok: true, n });
  }
  if (path === 'complaint' && req.method === 'POST') {
    let b: any; try { b = await req.json(); } catch { return bad('bad json'); }
    const act = String((b && b.act) || 'send');
    if (act === 'decide') {
      if (!admin) return bad('forbidden', 403);
      const id = String(b.id || ''); if (!okName(id)) return bad('bad id');
      const cp: Record<string, any> = await readColl('complaints'); const c = cp[id]; if (!c) return bad('not found', 404);
      const st = ['seen', 'resolved', 'rejected'].includes(b.st) ? b.st : 'seen'; const nt = String(b.note || '').slice(0, 300);
      await mutate('complaints', (cur) => cur[id] ? { ...cur, [id]: { ...cur[id], st, note: nt, dts: Date.now() } } : cur);
      await bump();
      try { await notifyUsers({ uids: [c.by], key: 'cp_' + id + '_' + st, kind: 'welcome', h: st === 'resolved' ? '✅ تمت معالجة شكواك' : st === 'rejected' ? 'ℹ️ تم إغلاق شكواك' : '👀 شفنا شكواك', t: nt || 'وصلتنا شكواك وراجعناها.' }); } catch {}
      return json({ ok: true });
    }
    if (b.kind === 'delete') {
      if (admin) return bad('forbidden', 403);
      const cp0: Record<string, any> = await readColl('complaints');
      if (Object.values<any>(cp0).some((x) => x && x.by === uid && x.kind === 'delete' && x.st === 'new')) return json({ ok: true, dup: true });
      const id0 = crypto.randomUUID().replace(/-/g, '').slice(0, 16);
      await mutate('complaints', (cur) => ({ ...cur, [id0]: { by: uid, gid: '', kind: 'delete', text: '🗑 طلب حذف الحساب والبيانات الشخصية', st: 'new', ts: Date.now() } }));
      await bump();
      await notifyAdmins(url.origin, '🗑 طلب حذف حساب', 'لاعب طلب حذف حسابه، شوفه في الشكاوى');
      return json({ ok: true, id: id0 });
    }
    const text = String(b.text || '').trim().slice(0, 800); if (text.length < 10) return bad('too short');
    const gid = String(b.gid || ''); if (gid && !okName(gid)) return bad('bad gid');
    const cp: Record<string, any> = await readColl('complaints');
    if (Object.values<any>(cp).filter((x) => x && x.by === uid && x.st === 'new').length >= 5) return bad('too many', 429);
    const id = crypto.randomUUID().replace(/-/g, '').slice(0, 16);
    await mutate('complaints', (cur) => ({ ...cur, [id]: { by: uid, gid, text, st: 'new', ts: Date.now() } }));
    await bump();
    await notifyAdmins(url.origin, '🚩 شكوى جديدة', text.slice(0, 100));
    return json({ ok: true, id });
  }
  /* ---- أدوات المشرف الفرعي على مباريات قروبه ---- */
  if ((path === 'substat' || path === 'subroster' || path === 'subremind' || path === 'auditundo') && req.method === 'POST') {
    let b: any; try { b = await req.json(); } catch { return bad('bad json'); }
    const gAll: Record<string, any> = await readColl('groups');
    if (path === 'auditundo') {
      if (!admin) return bad('forbidden', 403);
      const id = String(b.id || ''); const au: Record<string, any> = await readColl('audit'); const e = au[id];
      if (!e || e.op !== 'stat' || e.undone) return bad('not found', 404);
      let d: any; try { d = JSON.parse(e.note); } catch { return bad('bad entry'); }
      await mutate('stats', (cur) => { const n = { ...cur }; const doc = { ...(n[d.u] || {}) }; const m = { ...(doc.m || {}) }; if (d.old) m[d.mid] = d.old; else delete m[d.mid]; doc.m = m; n[d.u] = doc; return n; });
      await mutate('audit', (cur) => cur[id] ? { ...cur, [id]: { ...cur[id], undone: true } } : cur);
      await bump(); return json({ ok: true });
    }
    const subOf = subGroupsOf(gAll, uid);
    const mid = String(b.mid || ''); if (!okName(mid)) return bad('bad mid');
    const mAll: Record<string, any> = await readColl('matches'); const m = mAll[mid];
    if (!m) return bad('not found', 404);
    if (!admin && !managedBy(m, subOf)) return bad('forbidden', 403);
    const aud = audSet(m, gAll);
    const gidOf = (matchGroupIds(m) || [''])[0];
    if (path === 'substat') {
      const tu = String(b.uid || ''); if (!okName(tu)) return bad('bad uid');
      if (aud && !aud.has(tu)) return bad('not in audience', 403);
      const ev: any = (await readColl('events'))[mid];
      if (ev && (ev.live || (ev.g || []).length || Object.keys(ev.sv || {}).length)) return bad('has events', 409);
      const nv = (x: any) => Math.max(0, Math.min(30, Math.floor(+x || 0)));
      const next = { goals: nv(b.goals), assists: nv(b.assists), saves: nv(b.saves) };
      const st: Record<string, any> = await readColl('stats'); const old = (st[tu] && st[tu].m && st[tu].m[mid]) || null;
      await mutate('stats', (cur) => ({ ...cur, [tu]: { ...(cur[tu] || {}), m: { ...((cur[tu] && cur[tu].m) || {}), [mid]: next } } }));
      const pr: any = (await readColl('profiles'))[tu] || {};
      await auditLog(uid, 'stats', 'stat', mid, gidOf, JSON.stringify({ u: tu, mid, n: pr.name || '', old, new: next }));
      await bump(); return json({ ok: true });
    }
    if (path === 'subroster') {
      const tu = String(b.uid || ''); if (!okName(tu)) return bad('bad uid');
      const add = b.act !== 'remove';
      if (add && aud && !aud.has(tu)) return bad('not in audience', 403);
      await mutate('rsvps', (cur) => { const d = { ...(cur[tu] || {}) }; const mm = { ...(d.m || {}) }; if (add) mm[mid] = { s: 'in', g: 0, ts: Date.now(), by: uid }; else delete mm[mid]; d.m = mm; return { ...cur, [tu]: d }; });
      const pr: any = (await readColl('profiles'))[tu] || {};
      await auditLog(uid, 'rsvps', add ? 'rosteradd' : 'rosterdel', mid, gidOf, pr.name || '');
      try { await checkFull(); } catch {} try { await syncTeams(); } catch {} /* حذف/إضافة المنظم: يصعّد الاحتياط ويحدّث التشكيلة */
      try { await notifyUsers({ uids: [tu], key: 'ros_' + mid + '_' + tu + '_' + Date.now(), kind: 'welcome', h: add ? '✅ تمت إضافتك للمباراة' : 'ℹ️ تم حذفك من المباراة', t: add ? 'أضافك المشرف لقائمة المسجلين.' : 'شالك المشرف من قائمة المسجلين.' }); } catch {}
      await bump(); return json({ ok: true });
    }
    if (path === 'subremind') {
      const au: Record<string, any> = await readColl('audit');
      if (Object.values<any>(au).some((x) => x && x.by === uid && x.op === 'remind' && x.id === mid && Date.now() - x.ts < 3 * 3600_000)) return bad('wait', 429);
      const rs: Record<string, any> = await readColl('rsvps');
      const tos = Object.keys(rs).filter((u) => rs[u] && rs[u].m && rs[u].m[mid] && rs[u].m[mid].s === 'in');
      const tx = String(b.text || '').trim().slice(0, 140) || 'تذكير: لا تنسى المباراة، وأكد حضورك.';
      if (tos.length) await notifyUsers({ uids: tos, key: 'rmd_' + mid + '_' + Date.now(), kind: 'rem', h: '⏰ تذكير من المشرف', t: tx, mid });
      await auditLog(uid, 'matches', 'remind', mid, gidOf, String(tos.length));
      return json({ ok: true, n: tos.length });
    }
  }
  if (path === 'pmedia' && req.method === 'POST') {
    let b: any; try { b = await req.json(); } catch { return bad('bad json'); }
    const act = String((b && b.act) || '');
    const all: Record<string, any> = await readColl('pmedia');
    if (act === 'add') {
      if (!admin) return bad('forbidden', 403);
      const tu = String(b.uid || ''); if (!okName(tu)) return bad('bad uid');
      const type = b.type === 'video' ? 'video' : b.type === 'link' ? 'link' : 'image';
      const kind = b.kind === 'reel' ? 'reel' : 'post';
      const it: any = { uid: tu, type, kind, caption: String(b.caption || '').slice(0, 140), ts: Date.now(), st: 'pending' };
      if (type === 'link') { const u = String(b.url || ''); if (!/^https:\/\//.test(u) || u.length > 400) return bad('bad url'); it.url = u; }
      else { const a = String(b.assetId || ''); if (!okName(a)) return bad('bad asset'); it.assetId = a; }
      const id = crypto.randomUUID().replace(/-/g, '').slice(0, 20);
      await mutate('pmedia', (cur) => ({ ...cur, [id]: it }));
      await bump();
      try { await notifyUsers({ uids: [tu], key: 'pm_' + id, kind: 'welcome', h: '📸 طلب موافقة على ' + (kind === 'reel' ? 'ريل' : 'صورة'), t: 'حمد يبي ينزل ' + (kind === 'reel' ? 'مقطع' : 'صورة') + ' لك في بروفايلك. افتح بروفايلك ووافق أو ارفض.' }); } catch {}
      return json({ ok: true, id });
    }
    const id = String((b && b.id) || ''); if (!okName(id)) return bad('bad id');
    const it = all[id]; if (!it) return bad('not found', 404);
    if (act === 'decide') {
      if (it.uid !== uid) return bad('forbidden', 403);
      const ok = b.ok === true;
      await mutate('pmedia', (cur) => cur[id] ? { ...cur, [id]: { ...cur[id], st: ok ? 'ok' : 'no', dts: Date.now() } } : cur);
      await bump();
      return json({ ok: true });
    }
    if (act === 'del') {
      if (!admin && it.uid !== uid) return bad('forbidden', 403);
      await mutate('pmedia', (cur) => { const n = { ...cur }; delete n[id]; return n; });
      if (it.assetId && admin) { try { await getStore('bibi-assets').delete(it.assetId); } catch {} }
      await bump();
      return json({ ok: true });
    }
    return bad('bad act');
  }
  if (path === 'leave' && req.method === 'POST') {
    let b: any; try { b = await req.json(); } catch { return bad('bad json'); }
    const gid = String((b && b.gid) || ''); if (!okName(gid)) return bad('bad gid');
    const g0: any = (await readColl('groups'))[gid]; if (!g0 || !Array.isArray(g0.members) || !g0.members.includes(uid)) return bad('not member', 404);
    await mutate('groups', (cur) => cur[gid] ? { ...cur, [gid]: { ...cur[gid], members: (cur[gid].members || []).filter((u: string) => u !== uid), subs: (cur[gid].subs || []).filter((u: string) => u !== uid) } } : cur);
    await bump();
    try { const tos = (g0.subs || []).filter((u: string) => u !== uid); if (tos.length) { const prof: any = (await readColl('profiles'))[uid] || {}; await notifyUsers({ uids: tos, key: 'leave_' + gid + '_' + uid + '_' + Date.now(), kind: 'welcome', h: '👋 عضو غادر قروبك', t: (prof.name || 'لاعب') + ' غادر قروب «' + g0.name + '»', title: '👋 عضو غادر القروب' }); } } catch {}
    return json({ ok: true });
  }
  if (path === 'group' && req.method === 'POST') {
    let b: any; try { b = await req.json(); } catch { return bad('bad json'); }
    const gid = String((b && b.gid) || ''); const act = String((b && b.act) || '');
    if (!okName(gid)) return bad('bad gid');
    const gAll: Record<string, any> = await readColl('groups');
    if (!gAll[gid]) return bad('not found', 404);
    if (!admin && !(gAll[gid].subs || []).includes(uid)) return bad('forbidden', 403);
    if (act === 'kick') {
      const tu = String((b && b.uid) || ''); if (!okName(tu)) return bad('bad uid');
      const g1 = gAll[gid]; if (!Array.isArray(g1.members) || !g1.members.includes(tu)) return bad('not member', 404);
      if (!admin && ((g1.subs || []).includes(tu) || tu === uid)) return bad('forbidden', 403);
      await mutate('groups', (cur) => cur[gid] ? { ...cur, [gid]: { ...cur[gid], members: (cur[gid].members || []).filter((u: string) => u !== tu), subs: (cur[gid].subs || []).filter((u: string) => u !== tu) } } : cur);
      await bump();
      if (!admin) { try { await auditLog(uid, 'groups', 'kick', gid, gid, tu); } catch {} }
      try { await notifyUsers({ uids: [tu], key: 'kick_' + gid + '_' + Date.now(), kind: 'welcome', h: '👋 تمت إزالتك من قروب', t: 'تمت إزالتك من قروب «' + (g1.name || '') + '»', title: 'القروبات' }); } catch {}
      return json({ ok: true });
    }
    if (act === 'media') {
      const pub = !!(b && b.pub);
      await mutate('groups', (cur) => cur[gid] ? { ...cur, [gid]: { ...cur[gid], pub } } : cur);
      await bump();
      if (!admin) { try { await auditLog(uid, 'groups', 'media', gid, gid, pub ? 'show in general' : 'hide from general'); } catch {} }
      return json({ ok: true, pub });
    }
    if (act === 'rename') {
      const nm = String((b && b.name) || '').trim().slice(0, 40);
      if (!nm) return bad('bad name');
      await mutate('groups', (cur) => cur[gid] ? { ...cur, [gid]: { ...cur[gid], name: nm } } : cur);
      await bump();
      if (!admin) { try { await auditLog(uid, 'groups', 'rename', gid, gid, nm); } catch {} }
      return json({ ok: true, name: nm });
    }
    if (act !== 'invnew' && act !== 'invoff') return bad('bad act');
    const code = act === 'invnew' ? crypto.randomUUID().replace(/-/g, '').slice(0, 12) : '';
    await mutate('groups', (cur) => { if (!cur[gid]) return cur; const n = { ...cur[gid] }; if (code) n.inv = code; else delete n.inv; return { ...cur, [gid]: n }; });
    await bump();
    if (!admin) { try { await auditLog(uid, 'groups', act, gid, gid); } catch {} }
    return json({ ok: true, code });
  }

  /* ---- ضيوف «محتاجين نكمل العدد»: طلب مقعد وموافقة المشرف ---- */
  if (path === 'guestreq' && req.method === 'POST') {
    let b: any; try { b = await req.json(); } catch { return bad('bad json'); }
    const mid = String((b && b.mid) || ''); if (!okName(mid)) return bad('bad mid');
    const mAll: Record<string, any> = await readColl('matches'); const m = mAll[mid];
    if (!m || !m.gst || m.gst.mode !== 'approve') return bad('not found', 404);
    const grp: Record<string, any> = await readColl('groups'); const hs = hostSet(m, grp); const set = audSet(m, grp);
    if (!set || !set.has(uid) || (hs && hs.has(uid))) return bad('forbidden', 403);
    await mutate('greq', (cur) => ({ ...cur, [mid]: { ...(cur[mid] || {}), [uid]: Date.now() } }));
    await bump();
    try {
      const prof: any = (await readColl('profiles'))[uid] || {};
      const tos = new Set<string>(); (matchGroupIds(m) || []).forEach((gid) => ((grp[gid] && grp[gid].subs) || []).forEach((u: string) => tos.add(u)));
      if (tos.size) await notifyUsers({ uids: [...tos], key: 'greq_' + mid + '_' + uid, kind: 'welcome', h: '🤝 طلب مقعد ضيف', t: (prof.name || 'لاعب') + ' يطلب مقعد في مباراتك ' + (m.date || ''), title: '🤝 طلب مقعد ضيف', mid });
      await notifyAdmins(url.origin, '🤝 طلب مقعد ضيف', (prof.name || 'لاعب') + ' · ' + (m.date || ''));
    } catch {}
    return json({ ok: true });
  }
  if (path === 'guestok' && req.method === 'POST') {
    let b: any; try { b = await req.json(); } catch { return bad('bad json'); }
    const mid = String((b && b.mid) || ''); const tu = String((b && b.uid) || ''); const okv = !!(b && b.ok);
    if (!okName(mid) || !okName(tu)) return bad('bad args');
    const mAll: Record<string, any> = await readColl('matches'); const m = mAll[mid]; if (!m) return bad('not found', 404);
    if (!admin && !managedBy(m, subGroupsOf(await readColl('groups'), uid))) return bad('forbidden', 403);
    await mutate('greq', (cur) => { const d = { ...(cur[mid] || {}) }; delete d[tu]; const n = { ...cur }; if (Object.keys(d).length) n[mid] = d; else delete n[mid]; return n; });
    if (okv) await mutate('matches', (cur) => cur[mid] ? { ...cur, [mid]: { ...cur[mid], gok: [...new Set([...(Array.isArray(cur[mid].gok) ? cur[mid].gok : []), tu])] } } : cur);
    await bump();
    try { await notifyUsers({ uids: [tu], key: 'gok_' + mid + '_' + tu + '_' + Date.now(), kind: 'welcome', h: okv ? '✅ تمت الموافقة على مقعدك' : '❌ ما توفر مقعد', t: okv ? 'تقدر تسجل حضورك الحين' : 'المشرف ما وافق على طلبك هالمرة', title: okv ? '✅ مقعد ضيف' : 'مقعد ضيف', mid }); } catch {}
    if (!admin) { try { await auditLog(uid, 'greq', okv ? 'approve' : 'reject', mid, (matchGroupIds(m) || []).join(','), tu); } catch {} }
    return json({ ok: true });
  }

  /* ---- البريد الداخلي: تقارير المشرف الفرعي للأدمن ---- */
  if (path === 'report' && req.method === 'POST') {
    let b: any; try { b = await req.json(); } catch { return bad('bad json'); }
    const act = String((b && b.act) || 'send');
    if (act === 'decide') {
      if (!admin) return bad('forbidden', 403);
      const rid = String((b && b.id) || ''); if (!okName(rid)) return bad('bad id');
      const rp: Record<string, any> = await readColl('reports'); const r = rp[rid]; if (!r) return bad('not found', 404);
      const st = b && b.ok ? 'approved' : 'rejected'; const nt = String((b && b.note) || '').slice(0, 300);
      await mutate('reports', (cur) => cur[rid] ? { ...cur, [rid]: { ...cur[rid], status: st, note: nt, dts: Date.now() } } : cur);
      if (st === 'approved' && r.kind === 'rename' && okName(String(r.target || '')) && String(r.text || '').trim()) { const nn = String(r.text).trim().slice(0, 30); await mutate('players', (cur) => cur[r.target] ? { ...cur, [r.target]: { ...cur[r.target], name: nn } } : cur); }
      await bump();
      try { await notifyUsers({ uids: [r.by], key: 'rep_' + rid, kind: 'welcome', h: st === 'approved' ? '✅ تمت الموافقة على تقريرك' : '❌ ما تمت الموافقة على تقريرك', t: (REPORT_KINDS[r.kind] || 'تقرير') + (nt ? ' — ' + nt : ''), title: 'البريد الداخلي', mid: '' }); } catch {}
      return json({ ok: true, status: st });
    }
    const subOf = subGroupsOf(await readColl('groups'), uid);
    const gid = String((b && b.gid) || '');
    if (!subOf.includes(gid)) return bad('forbidden', 403);
    const kind = String((b && b.kind) || ''); if (!REPORT_KINDS[kind]) return bad('bad kind');
    const text = String((b && b.text) || '').trim().slice(0, 800); if (!text) return bad('empty');
    const target = String((b && b.target) || '').slice(0, 60);
    const rid = crypto.randomUUID().replace(/-/g, '').slice(0, 16);
    const rec = { gid, by: uid, kind, target, text, status: 'new', ts: Date.now() };
    await mutate('reports', (cur) => ({ ...cur, [rid]: rec }));
    await bump();
    try { await auditLog(uid, 'reports', 'send', rid, gid, kind); } catch {}
    await notifyAdmins(url.origin, '📨 تقرير من مشرف فرعي', REPORT_KINDS[kind] + ': ' + text.slice(0, 100));
    return json({ ok: true, id: rid });
  }

  /* ---- كتابة ---- */
  if (path === 'write' && req.method === 'POST') {
    const raw = await req.text();
    if (raw.length > MAX_DOC) return bad('too large', 413);
    let body: any;
    try { body = JSON.parse(raw); } catch { return bad('bad json'); }
    const ops: any[] = Array.isArray(body.ops) ? body.ops.slice(0, 20) : [];
    const out: any[] = [];
    for (const o of ops) {
      const [c, idIn] = String(o.path || '').split('/');
      if (!okName(c || '') || (idIn && !okName(idIn))) return bad('bad path');
      if (c === 'profiles') return bad('forbidden', 403);
      if (c === 'suggestions' && !admin) {
        /* اللاعب يرسل فقط، ما يقرا ولا يعدل. الحد 500 حرف و5 باليوم */
        if (o.op !== 'set' || !idIn || !idIn.startsWith(uid + '_')) return bad('forbidden', 403);
        const text = String((o.data && o.data.text) || '').trim().slice(0, 500);
        if (!text) return bad('empty');
        const cur = await readColl('suggestions');
        if (cur[idIn]) return bad('exists', 409);
        const day = Date.now() - 86400000;
        if (Object.entries(cur).filter(([k, v]: any) => k.startsWith(uid + '_') && (v.ts || 0) > day).length >= 5) return bad('limit', 429);
        await mutate('suggestions', (c0) => ({ ...c0, [idIn]: { uid, text, ts: Date.now(), st: 'new' } }));
        await bump();
        await notifyAdmins(url.origin, '📬 اقتراح جديد', text.slice(0, 120));
        out.push({ path: 'suggestions/' + idIn });
        continue;
      }
      if (c === 'alerts' && !admin) {
        /* تنبيه انسحاب متأخر: اللاعب ينشئه عن نفسه فقط، والسيرفر يتحقق من الوقت والحالة */
        if (o.op !== 'set' || !idIn || !idIn.startsWith(uid + '_late_')) return bad('forbidden', 403);
        const mid = idIn.slice((uid + '_late_').length);
        const mt: any = (await readColl('matches'))[mid];
        if (!mt || !mt.date) return bad('no match', 404);
        const st = Date.parse(mt.date + 'T' + (mt.time || '00:00') + ':00+03:00');
        const now = Date.now();
        if (!isFinite(st) || now < st - 3 * 3600000 || now > st + 6 * 3600000) return bad('window', 403);
        const rr: any = ((await readColl('rsvps'))[uid] || {}).m;
        if (!rr || !rr[mid] || rr[mid].s !== 'out') return bad('not out', 403);
        const curA = await readColl('alerts');
        if (curA[idIn]) return json({ ok: true, out: [{ path: 'alerts/' + idIn }] });
        await mutate('alerts', (c0) => ({ ...c0, [idIn]: { type: 'late', uid, mid, ts: now, st: 'new' } }));
        await bump();
        const pn: any = (await readColl('players'))[uid];
        await notifyAdmins(url.origin, '⏰ انسحاب متأخر', (pn && pn.name ? pn.name : 'لاعب') + ' انسحب قبل المباراة بأقل من 3 ساعات');
        out.push({ path: 'alerts/' + idIn });
        continue;
      }
      if (c === 'suggestions' && admin && o.op === 'add') return bad('forbidden', 403);
      if (c === 'push' && o.op === 'set' && idIn === uid) {
        const subs = o.data && Array.isArray(o.data.subs) ? o.data.subs.slice(0, 5) : [];
        if (!subs.length || !subs.every((s: any) => s && typeof s.endpoint === 'string' && s.endpoint.startsWith('https://') && s.keys && s.keys.p256dh && s.keys.auth)) return bad('bad sub');
        const old: any = (await readColl('push'))[uid];
        const mine = subs.map((s: any) => ({ endpoint: s.endpoint, keys: { p256dh: s.keys.p256dh, auth: s.keys.auth } }));
        const eps = new Set(mine.map((s: any) => s.endpoint));
        const merged = [...mine, ...((old && Array.isArray(old.subs)) ? old.subs : []).filter((s: any) => s && !eps.has(s.endpoint))].slice(0, 5);
        o.data = { subs: merged, ts: Date.now() };
      } else if (c === 'push' && !admin) return bad('forbidden', 403);
      const id = idIn || (o.op === 'add' ? crypto.randomUUID().replace(/-/g, '').slice(0, 20) : '');
      if (!id) return bad('no id');
      let subOK = false;
      if (!admin && SUB_COLLS.has(c)) {
        const subOf = subGroupsOf(await readColl('groups'), uid);
        if (subOf.length) {
          const mAll0 = await readColl('matches');
          const midOf = id;
          if (c === 'matches') {
            const prev0: any = mAll0[midOf];
            if (o.data && typeof o.data === 'object') { delete o.data.tid; delete o.data.subBy; }
            if (o.op === 'add' || (o.op === 'set' && !prev0)) {
              const a0 = cleanAud(o.data && o.data.aud);
              if (!a0 || a0.t !== 'groups' || !a0.ids.every((x: string) => subOf.includes(x))) return bad('forbidden', 403);
              o.data.aud = a0; o.data.subBy = uid; subOK = true;
            } else if (prev0 && managedBy(prev0, subOf)) {
              if (o.data && typeof o.data === 'object' && 'aud' in o.data) { const a1 = cleanAud(o.data.aud); if (!a1 || a1.t !== 'groups' || !a1.ids.every((x: string) => subOf.includes(x))) return bad('forbidden', 403); o.data.aud = a1; }
              if (o.op === 'delete') {
                const st1 = startMs(prev0);
                if (prev0.done === true || (isFinite(st1) && st1 < Date.now() - 3 * 3600000)) return bad('needs admin approval', 403);
                await notifyAdmins(url.origin, '🗑 مشرف فرعي حذف مباراة', (prev0.date || '') + ' ' + (prev0.place || ''));
              }
              if (o.op === 'update' && o.data && prev0.done === true && ('gs' in o.data || 'cs' in o.data || 'score' in o.data || 'res' in o.data)) await notifyAdmins(url.origin, '✏️ مشرف فرعي عدّل نتيجة', (prev0.date || '') + ' ' + (prev0.place || ''));
              subOK = true;
            }
          } else if (c === 'gallery') {
            const gl: Record<string, any> = await readColl('gallery');
            const prevG = gl[midOf];
            if (o.data && typeof o.data === 'object') { delete o.data.by; }
            if (o.op === 'add' || (o.op === 'set' && !prevG)) {
              const gid0 = String((o.data && o.data.gid) || '');
              if (!subOf.includes(gid0)) return bad('forbidden', 403);
              const gx: any = (await readColl('groups'))[gid0] || {};
              o.data.gid = gid0; o.data.gname = String(gx.name || '').slice(0, 40); o.data.by = uid; delete o.data.mid; subOK = true;
            } else if (prevG && prevG.gid && subOf.includes(String(prevG.gid))) {
              if (o.data && typeof o.data === 'object') { delete o.data.gid; delete o.data.gname; delete o.data.mid; }
              subOK = true;
            }
          } else if (managedBy(mAll0[midOf], subOf)) {
            if (c === 'events' && (o.op === 'set' || o.op === 'update')) {
              const pv: any = (await readColl('events'))[midOf] || {};
              const nx = o.op === 'update' ? { ...pv, ...(o.data || {}) } : (o.data || {});
              if (JSON.stringify(nx).split(uid).length !== JSON.stringify(pv).split(uid).length) return bad('self edit', 403);
            }
            subOK = true;
          }
          if (!subOK) return bad('forbidden', 403);
        }
      }
      const priv = admin || subOK;
      if (!priv) {
        if (ADMIN_ONLY.has(c)) return bad('forbidden', 403);
        if (!SELF_WRITE.has(c)) return bad('forbidden', 403);
        if (c === 'inbox' ? !id.startsWith(uid + '_') : id !== uid) return bad('forbidden', 403);
      } else if (!subOK && !ADMIN_ONLY.has(c) && !SELF_WRITE.has(c) && c !== 'suggestions') return bad('forbidden', 403);
      if (!admin && c === 'votes' && o.op !== 'delete') {
        /* التصويت يُقفل فعليًا في السيرفر: لاعب السنة ولاعب شهر ديسمبر يقفلون بنفس اللحظة (1 يناير 00:00 بتوقيت الكويت)، وأي تغيير بصوت نافذته مقفلة يُرفض */
        const vc: any = ((await readColl('config')) as any).vctl; /* إغلاق يدوي مبكّر يحدده الأدمن من لوحة التحكم بالتصويت */
        const closeOf = (kind: string, key: string): number => {
          const b = String(key).split('@')[0];
          let def: number;
          if (kind === 'y') def = Date.UTC(+b + 1, 0, 1) - 3 * 3600000;
          else { const [yy, mm] = b.split('-').map(Number); def = Date.UTC(yy, mm, 1) - 3 * 3600000; }
          const ov = vc && vc.o && vc.o[(kind === 'y' ? 'year|' : 'month|') + String(key)];
          return typeof ov === 'number' && ov < def ? ov : def;
        };
        const cur0: any = (await readColl('votes'))[uid] || {};
        const nowMs = Date.now();
        for (const kind of ['m', 'y']) {
          const nv: Record<string, any> = (o.data && o.data[kind]) || {}; const ov: Record<string, any> = cur0[kind] || {};
          for (const k of new Set([...Object.keys(nv), ...Object.keys(ov)])) {
            if (nv[k] !== ov[k] && closeOf(kind, k) <= nowMs) return bad('voting closed', 403);
          }
        }
      }
      if (!admin && c === 'rsvps' && o.op !== 'delete') {
        const mm0 = (o.data && o.data.m) || {};
        const mAll = await readColl('matches');
        for (const k of Object.keys(mm0)) if (mAll[k] && mAll[k].guests === false && +(mm0[k] && mm0[k].g) > 0) return bad('guests closed', 403);
        const mAud: Record<string, any> = mAll;
        if (Object.values(mAud).some((m: any) => m && m.aud)) {
          const grp = await readColl('groups');
          const cur0: any = ((await readColl('rsvps'))[uid] || {}).m || {};
          for (const k of Object.keys(mm0)) {
            const mt = mAud[k]; const set = mt ? audSet(mt, grp) : null;
            const chg = JSON.stringify(mm0[k]) !== JSON.stringify(cur0[k]);
            if (set && !set.has(uid) && chg) return bad('not invited', 403);
            const hs = mt ? hostSet(mt, grp) : null;
            if (hs && !hs.has(uid) && chg && mt.gst) {
              const stn = mm0[k] && mm0[k].s;
              if (stn === 'in' || stn === 'sub') {
                if (mt.gst.mode === 'approve') { if (!(Array.isArray(mt.gok) && mt.gok.includes(uid))) return bad('needs approval', 403); }
                else { const rAll: Record<string, any> = await readColl('rsvps'); let cnt = 0; for (const [u2, d2] of Object.entries<any>(rAll)) { if (u2 !== uid && !hs.has(u2) && d2 && d2.m && d2.m[k] && d2.m[k].s === 'in') cnt++; } if (cnt >= (+mt.gst.seats || 0)) return bad('guest seats full', 403); }
              }
            }
          }
        }
        const ban = (await readColl('bans'))[uid];
        if (ban) {
          const ids = bannedMatchIds(ban, await readColl('matches'));
          const mm = (o.data && o.data.m) || {};
          for (const k of Object.keys(mm)) if (ids.has(k) && (mm[k].s === 'in' || mm[k].s === 'sub')) return bad('banned', 403);
        }
      }
      if (priv && c === 'matches' && o.data && typeof o.data === 'object' && 'aud' in o.data) o.data.aud = cleanAud(o.data.aud);
      let postHook: null | (() => Promise<void>) = null;
      let guestHook: null | (() => Promise<void>) = null;
      if (priv && c === 'matches' && o.data && typeof o.data === 'object') {
        delete o.data.gok; delete o.data.guest; delete o.data.gme;
        if ('gst' in o.data) {
          const gAll2: Record<string, any> = await readColl('groups'); const prevM: any = (await readColl('matches'))[id];
          const g0: any = o.data.gst; const host = matchGroupIds({ aud: 'aud' in o.data ? o.data.aud : prevM && prevM.aud }) || [];
          const ids: string[] = g0 && Array.isArray(g0.ids) ? g0.ids.map(String).filter((x: string) => gAll2[x] && !host.includes(x)).slice(0, 20) : [];
          const seats = Math.max(1, Math.min(50, Math.floor(+(g0 && g0.seats) || 1))); const mode = g0 && g0.mode === 'approve' ? 'approve' : 'auto';
          o.data.gst = ids.length ? { ids, seats, mode } : null;
          const prevIds = prevM && prevM.gst && Array.isArray(prevM.gst.ids) ? prevM.gst.ids : [];
          if (ids.length && JSON.stringify(ids) !== JSON.stringify(prevIds)) {
            const mm: any = { ...(prevM || {}), ...o.data };
            guestHook = async () => {
              const hs = new Set<string>(); host.forEach((gid: string) => ((gAll2[gid] && gAll2[gid].members) || []).forEach((u: string) => hs.add(u)));
              const acc: Record<string, any> = await readColl('access'); const tos = new Set<string>();
              ids.forEach((gid: string) => ((gAll2[gid] && gAll2[gid].members) || []).forEach((u: string) => { if (!hs.has(u) && acc[u] && acc[u].status === 'ok') tos.add(u); }));
              const hn = host.map((gid: string) => (gAll2[gid] && gAll2[gid].name) || '').filter(Boolean).join(' + ');
              if (tos.size) await notifyUsers({ uids: [...tos], key: 'gst_' + id + '_' + Date.now(), kind: 'rem', h: '🤝 محتاجين نكمل العدد!', t: 'قروب «' + hn + '» يدعوك تلعب معهم ' + (mm.date || '') + (mm.place ? ' في ' + mm.place : '') + ' — ' + seats + ' مقاعد', title: '🤝 محتاجين نكمل العدد!', mid: id });
            };
          }
        }
      }
      if (priv && c === 'matches') {
        try {
          const prev: any = (await readColl('matches'))[id];
          if (prev) {
            if (o.op === 'delete' && !prev.cancelled && !prev.tid) { const st0 = startMs(prev); if (isFinite(st0) && st0 > Date.now() - 3 * 3600000) await onCancel(id, prev, '', true); }
            else if (o.op === 'update' && o.data && o.data.cancelled === true && !prev.cancelled) { const rs = String(o.data.cancelReason || '').slice(0, 120); o.data.cancelReason = rs; postHook = () => onCancel(id, { ...prev, ...o.data }, rs, true); }
            else if (o.op === 'update' && o.data && o.data.cancelled === false && prev.cancelled) postHook = () => onCancel(id, prev, '', false);
          }
        } catch {}
      }
      if (priv && c === 'matches') {
        try {
          const prev2: any = (await readColl('matches'))[id];
          if (!postHook && (o.op === 'set' || o.op === 'add') && o.data && o.data.tid && !prev2) { const d0 = o.data; postHook = () => onTourMatch(id, d0); }
          else if (!postHook && o.op === 'update' && o.data && prev2 && prev2.tid && typeof o.data.done === 'boolean' && o.data.done !== (prev2.done === true)) { const d1 = { ...prev2, ...o.data }; const dn = o.data.done === true; postHook = () => onTourResult(id, d1, dn); }
        } catch {}
      }
      if (admin && c === 'access' && (o.op === 'set' || o.op === 'update') && o.data && o.data.status === 'ok') {
        try { const pa: any = (await readColl('access'))[id]; if (!pa || pa.status !== 'ok') { postHook = async () => { await onWelcome(id); try { await mutate('groups', (cur) => { const e = Object.entries<any>(cur).find(([, g]) => g && g.def); if (!e) return cur; const [gid, g] = e; if ((g.members || []).includes(id)) return cur; return { ...cur, [gid]: { ...g, members: [...(g.members || []), id] } }; }); } catch {} }; } } catch {}
      }
      if (admin && c === 'groups' && (o.op === 'set' || o.op === 'update') && o.data) {
        try { const pg: any = (await readColl('groups'))[id] || {}; const oldS: string[] = pg.subs || []; const newS: string[] = Array.isArray(o.data.subs) ? o.data.subs : oldS; const added = newS.filter((u) => !oldS.includes(u)); const gname = String(o.data.name || pg.name || ''); if (added.length) postHook = async () => { await notifyUsers({ uids: added, key: 'sub_' + id + '_' + Date.now(), kind: 'welcome', h: '🛡 صرت مشرف قروب', t: 'عيّنك الأدمن مشرفًا فرعيًا على قروب «' + gname + '». تقدر تعلن لعب لقروبك، تقسم الفريقين، تسجل الأهداف وتتابع الدفع، وتنشر رابط دعوة للقروب. زر «+ إعلان لعب جديد» بالرئيسية.', title: '🛡 صرت مشرف قروب' }); }; } catch {}
      }
      let prevTeams: any = null; if (c === 'teams' && o.op === 'set') { try { prevTeams = (await readColl('teams'))[id]; } catch {} }
      if (o.op === 'delete') await mutate(c, (cur) => { const n = { ...cur }; delete n[id]; return n; });
      else if (o.op === 'update') await mutate(c, (cur) => ({ ...cur, [id]: { ...(cur[id] || {}), ...(o.data || {}) } }));
      else if (o.op === 'set' || o.op === 'add') {
        if (!o.data || typeof o.data !== 'object') return bad('bad data');
        await mutate(c, (cur) => ({ ...cur, [id]: o.data }));
      } else return bad('bad op');
      out.push({ path: c + '/' + id });
      if (subOK) { try { const mm9: any = (await readColl('matches'))[c === 'matches' ? id : id] || {}; const g9 = matchGroupIds(mm9) || matchGroupIds(o.data) || []; await auditLog(uid, c, o.op, id, g9.join(','), (mm9.date || '') ); } catch {} }
      try {
        if (postHook) await postHook();
        if (guestHook) await guestHook();
        if (priv && c === 'teams' && o.op === 'set') { if (o.notifyChanged) await onTeamsChanged(id, prevTeams, o.data); else if (!o.silent) await onTeamsPublished(id, o.data); }
        if (admin && c === 'gallery' && o.op === 'add') await queueGallery(o.data && o.data.mid ? String(o.data.mid) : undefined, uid);
      } catch {}
    }
    await bump();
    if (ops.some((x: any) => String(x.path || '').startsWith('rsvps'))) { try { await checkFull(); } catch {} try { await syncTeams(); } catch {} }
    return json({ ok: true, out });
  }

  /* ---- الإشعارات ---- */
  if (path === 'pushkey' && req.method === 'GET') return json({ key: (await vapid()).publicKey });
  if (path === 'push' && req.method === 'POST') {
    if (!admin) return bad('forbidden', 403);
    let b: any; try { b = JSON.parse(await req.text()); } catch { return bad('bad json'); }
    const to: string[] = Array.isArray(b.to) ? b.to.filter((x: any) => typeof x === 'string').slice(0, 100) : [];
    const res = await sendPush(url.origin, to, { t: String(b.t || '').slice(0, 80), b: String(b.b || '').slice(0, 220), u: typeof b.u === 'string' ? b.u.slice(0, 200) : '/' });
    return json({ ok: true, sent: res.sent, reached: res.reached, total: to.length });
  }

  if (path === 'notifytest' && req.method === 'POST') {
    if (!admin) return bad('forbidden', 403);
    return json({ ok: true, ...(await sendTests(uid)) });
  }

  /* ---- النسخ الاحتياطي (للأدمن فقط) ---- */
  if (path === 'backup' && req.method === 'GET') {
    if (!admin) return bad('forbidden', 403);
    return json(await dumpAll());
  }
  if (path === 'backups' && req.method === 'GET') {
    if (!admin) return bad('forbidden', 403);
    const { blobs } = await backups().list();
    return json({ list: blobs.map((x: any) => x.key).filter((k: string) => k !== '_status').sort().reverse(), status: await readBkStatus() });
  }
  if (path === 'backups' && req.method === 'POST') {
    if (!admin) return bad('forbidden', 403);
    return json({ ok: true, key: await saveBackup('manual-', 8) });
  }
  if (path === 'restore' && req.method === 'POST') {
    if (!admin) return bad('forbidden', 403);
    let b: any; try { b = JSON.parse(await req.text()); } catch { return bad('bad json'); }
    if (b.confirm !== 'RESTORE') return bad('no confirm');
    await saveBackup('prerestore-', 3);
    if (b.key) {
      if (!/^[A-Za-z0-9_.-]{1,120}$/.test(String(b.key))) return bad('bad key');
      const d: any = await backups().get(String(b.key), { type: 'json' });
      if (!d || !d.data) return bad('not found', 404);
      await restoreFrom(d.data);
    } else if (b.data && typeof b.data === 'object') {
      const st = docs();
      for (const c of Object.keys(b.data)) if (BK_COLLS.includes(c) && c !== 'profiles' && b.data[c] && typeof b.data[c] === 'object') await st.setJSON(key(c), b.data[c]);
      await bump();
    } else return bad('nothing');
    return json({ ok: true });
  }

  /* ---- الملفات (صور) ---- */
  if (path === 'asset' && req.method === 'POST') {
    if (!admin && !subGroupsOf(await readColl('groups'), uid).length) return bad('forbidden', 403);
    const buf = await req.arrayBuffer();
    if (buf.byteLength > MAX_ASSET) return bad('too large', 413);
    const id = crypto.randomUUID().replace(/-/g, '');
    const type = (req.headers.get('content-type') || 'application/octet-stream').split(';')[0];
    if (!/^(image|video)\//.test(type)) return bad('type');
    await getStore('bibi-assets').set(id, buf, { metadata: { type } });
    return json({ id });
  }
  if (path.startsWith('asset/')) {
    const id = path.slice(6);
    if (!okName(id)) return bad('bad id');
    const st = getStore('bibi-assets');
    if (req.method === 'DELETE') {
      if (!admin) return bad('forbidden', 403);
      await st.delete(id);
      return json({ ok: true });
    }
    const r: any = await st.getWithMetadata(id, { type: 'arrayBuffer' });
    if (!r) return bad('not found', 404);
    return new Response(r.data, { headers: { 'content-type': (r.metadata && r.metadata.type) || 'application/octet-stream', 'cache-control': 'private, max-age=31536000, immutable' } });
  }
  return bad('not found', 404);
};

export const config = { path: ['/api/*'] };
