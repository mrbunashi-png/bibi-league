import { getStore } from '@netlify/blobs';

/* كل مجموعات البيانات اللي تدخل النسخة الاحتياطية (بدون اشتراكات الإشعارات لأنها حساسة وتنعاد بسهولة) */
export const BK_COLLS = ['matches','gallery','access','config','awards','motm','feed','teams','teamsDraft','bans','rsvps','stats','players','reacts','events','votes','inbox','views','profiles','suggestions','rock','alerts','groups','thanks','tournaments','pmedia','subinv','ninv','complaints','nlog','emails','phones','wa_queue','mstate','fround','fantasy'];
const docs = () => getStore({ name: 'bibi-docs', consistency: 'strong' });
export const backups = () => getStore({ name: 'bibi-backups', consistency: 'strong' });

export async function dumpAll() {
  const st = docs();
  const out: Record<string, any> = {};
  await Promise.all(BK_COLLS.map(async (c) => { out[c] = (await st.get('c/' + c, { type: 'json' })) || {}; }));
  return { app: 'bibi-league', exportedAt: new Date().toISOString(), data: out };
}

export async function saveBackup(prefix: string, keep = 8) {
  const bk = backups();
  const d = await dumpAll();
  const key = prefix + new Date().toISOString().replace(/[:.]/g, '-');
  await bk.setJSON(key, d);
  const { blobs } = await bk.list({ prefix });
  const old = blobs.map((b: any) => b.key).sort().reverse().slice(keep);
  for (const k of old) await bk.delete(k);
  return key;
}

export async function restoreFrom(data: Record<string, any>) {
  const st = docs();
  for (const c of BK_COLLS) {
    if (c === 'profiles') continue; // الأسماء تنكتب تلقائيًا عند دخول كل لاعب
    if (data && data[c] && typeof data[c] === 'object') await st.setJSON('c/' + c, data[c]);
  }
  await st.setJSON('rev', { v: Date.now() + '-r' });
}

/* حالة آخر نسخة تلقائية: تنكتب بعد كل محاولة، والأدمن يشوفها كتنبيه إذا فشلت أو تأخرت */
const STATUS_KEY = '_status';
export async function readBkStatus() {
  try { return (await backups().get(STATUS_KEY, { type: 'json' })) || {}; } catch { return {}; }
}
/* تنظيف تنبيهات اللاعبين الأقدم من N يوم (تنحذف من الموقع فقط، وتبقى بنسخ النسخ الاحتياطي). تنفذ بعد نسخة ناجحة */
export async function pruneInbox(days = 60) {
  const st = docs();
  const cutoff = Date.now() - days * 864e5;
  for (let i = 0; i < 6; i++) {
    const r: any = await st.getWithMetadata('c/inbox', { type: 'json' });
    if (!r || !r.data) return 0;
    const cur: Record<string, any> = r.data;
    const next: Record<string, any> = {};
    let removed = 0;
    for (const [k, v] of Object.entries(cur)) { if (v && typeof v.ts === 'number' && v.ts < cutoff) removed++; else next[k] = v; }
    if (!removed) return 0;
    const res: any = await st.setJSON('c/inbox', next, { onlyIfMatch: r.etag });
    if (res && res.modified !== false) return removed;
  }
  return 0;
}
export async function runAutoBackup(keep = 10) {
  const bk = backups();
  const prev: any = await readBkStatus();
  try {
    const key = await saveBackup('auto-', keep);
    try { await pruneInbox(60); } catch {}
    await bk.setJSON(STATUS_KEY, { lastOk: new Date().toISOString(), lastKey: key, lastErr: null, lastErrAt: null, fails: 0 });
    return key;
  } catch (e: any) {
    await bk.setJSON(STATUS_KEY, { ...prev, lastErr: String(e?.message || e).slice(0, 200), lastErrAt: new Date().toISOString(), fails: (prev.fails || 0) + 1 });
    throw e;
  }
}
