import fs from 'node:fs';
let fails = 0; const ok = (c, m) => { console.log((c ? 'PASS ' : 'FAIL ') + m); if (!c) fails++; };
const src = fs.readFileSync(new URL('../public/index.html', import.meta.url), 'utf8');
const a = src.indexOf('const IN_DAY='), b = src.indexOf('function openInbox()');
const code = src.slice(a, b);
const DAY = 864e5, now = Date.now();
const store = {};
const localStorage = { getItem: (k) => store[k] ?? null, setItem: (k, v) => { store[k] = v; } };
const mk = new Function('S', 'myId', 'isDone', 'todayStr', 'isPaid', 'localStorage', code + ';return {inboxMine,inboxUnread,inSeenKey}');
const today = new Date().toISOString().slice(0, 10);
const S = { matches: [{ id: 'live', date: '2999-01-01' }, { id: 'old', date: '2020-01-01' }], rsvps: {}, inbox: {} };
const add = (k, o) => { S.inbox[k] = { to: 'u1', ...o }; };
add('ach_new', { k: 'ach', ts: now - 2 * DAY, mid: 'old' });      // إنجاز: يبقى حتى لو المباراة انتهت
add('ach_old', { k: 'ach', ts: now - 31 * DAY });                 // إنجاز عمره 31 يوم: يختفي
add('adm_ok', { k: 'adm', ts: now - 20 * DAY });                  // إدارة 20 يوم: يبقى
add('rem_live', { k: 'o', ts: now - 1 * DAY, mid: 'live' });      // تذكير بمباراة قادمة: يبقى
add('rem_over', { k: 'o', ts: now - 1 * DAY, mid: 'old' });       // مباراة منتهية: يختفي
add('rem_8d', { k: 'vote', ts: now - 8 * DAY, mid: 'live' });     // تذكير عمره 8 أيام: يختفي
add('other_user', { to: 'u2', k: 'adm', ts: now });               // لغيره: ما يظهر
const A = mk(S, 'u1', (m) => m.date < today, () => today, () => false, localStorage);
const keys = A.inboxMine().map((n) => n.key).sort();
ok(JSON.stringify(keys) === JSON.stringify(['adm_ok', 'ach_new', 'rem_live'].sort()), 'الباقي: إنجاز حديث + إدارة 20 يوم + تذكير مباراة قادمة فقط: ' + keys);
ok(A.inboxUnread() === 3, 'غير المقروء = 3 قبل فتح الجرس');
store[A.inSeenKey()] = String(now);
ok(A.inboxUnread() === 0, 'بعد فتح الجرس: الرقم يصير 0');
add('fresh', { k: 'adm', ts: now + 1000 });
ok(A.inboxUnread() === 1, 'تنبيه جديد بعد الفتح: الرقم يرجع 1 فقط');
process.exit(fails ? 1 : 0);
