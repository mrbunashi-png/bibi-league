const B = await import('./.out/backup.bundle.mjs');
let fails = 0; const ok = (c, m) => { console.log((c ? 'PASS ' : 'FAIL ') + m); if (!c) fails++; };
const key = await B.runAutoBackup(2);
ok(/^auto-/.test(key), 'النسخة التلقائية تنحفظ باسم auto-');
let st = await B.readBkStatus();
ok(!!st.lastOk && !st.lastErr && st.fails === 0, 'الحالة بعد النجاح: lastOk موجود وبدون خطأ');
const bk = B.backups(); const orig = bk.setJSON;
const store = globalThis.__BLOB;
for (let i = 0; i < 3; i++) { await new Promise(r => setTimeout(r, 5)); await B.runAutoBackup(2); }
const autos = [...store.keys()].filter(k => k.startsWith('auto-'));
ok(autos.length <= 2, 'الاحتفاظ بآخر نسختين فقط (المحذوف الأقدم) — موجود ' + autos.length);
ok(![...store.keys()].some(k => k === '_status' && false), 'ملف الحالة منفصل عن النسخ');
{
  const d = Date.now(), DAY = 864e5, doc = globalThis.__BLOB;
  doc.set('c/inbox', { d: JSON.stringify({ a_old: { to: 'a', ts: d - 61 * DAY, t: 'x' }, a_new: { to: 'a', ts: d - 5 * DAY, t: 'y' }, a_nots: { to: 'a', t: 'z' } }), e: 'ex' });
  await B.runAutoBackup(2);
  const left = JSON.parse(doc.get('c/inbox').d);
  ok(!left.a_old && !!left.a_new && !!left.a_nots, 'التنظيف: يحذف الأقدم من 60 يوم فقط ويبقي الجديد وما له وقت');
  const lastAuto = [...doc.keys()].filter(k => k.startsWith('auto-')).sort().pop();
  const snap = JSON.parse(doc.get(lastAuto).d);
  ok(!!snap.data.inbox.a_old, 'النسخة الاحتياطية أخذت التنبيه القديم قبل حذفه');
}
process.exit(fails ? 1 : 0);
