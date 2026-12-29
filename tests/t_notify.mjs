import * as N from './.out/notify.bundle.mjs';
const KW=3*3600000, now=Date.now();
const kd=t=>new Date(t+KW).toISOString().slice(0,10), kt=t=>new Date(t+KW).toISOString().slice(11,16);
const set=(c,o)=>N.mutate(c,()=>o);
let fails=0;const ok=(c,m)=>{console.log((c?'PASS ':'FAIL ')+m);if(!c)fails++};
const U=['u1','u2','u3','u4','u5','u6'];
const access=Object.fromEntries(U.map(u=>[u,{status:'ok'}]));
await set('access',access);
await set('profiles',Object.fromEntries(U.map((u,i)=>[u,{name:'لاعب'+i+' تجريبي'}])));
await set('players',{u6:{np:{s_wa:0}}});
await set('push',{u1:{subs:[{endpoint:'x'}]}});            // u1 عنده إشعارات جهاز
await set('phones',{u2:{p:'+96550000002'},u3:{p:'+96550000003'},u4:{p:'+96550000004'},u5:{p:'+96550000005'},u6:{p:'+96550000006'},u1:{p:'+96550000001'}});
const st=now+26*3600000;
const m={id:'m1',date:kd(st),time:kt(st),format:'2',sport:'football',place:'x',createdAt:now-1000};   // سعة 4
await set('matches',{m1:m});
const rs=(o)=>set('rsvps',Object.fromEntries(Object.entries(o).map(([u,s],i)=>[u,{m:{m1:{s,g:0,ts:now-100000+i*1000}}}])));
const inbox=async()=>Object.entries(await N.readColl('inbox'));
const wq=async()=>Object.entries(await N.readColl('wa_queue'));
const kinds=async k=>(await wq()).filter(([,x])=>x.k===k).map(([,x])=>x.to).sort();
// 1) 3 مسجلين: لا شي
await rs({u1:'in',u2:'in',u3:'in'});await N.checkFull();
ok((await inbox()).length===0,'3 من 4: لا إشعار');
// 2) اكتمل
await rs({u1:'in',u2:'in',u3:'in',u4:'in'});await N.checkFull();
let ib=await inbox();ok(ib.filter(([,x])=>/اكتمل/.test(x.h)).length===4,'اكتمال العدد: 4 إشعارات داخل التطبيق');
ok(JSON.stringify(await kinds('full'))===JSON.stringify(['u2','u3','u4']),'الواتساب للي بدون إشعارات جهاز وعنده رقم فقط (u1 عنده push فاستُبعد)');
await N.checkFull();ok((await inbox()).length===4,'إعادة الفحص بدون تغيير: لا تكرار');
// 3) u5 و u6 بالانتظار ثم u2 ينسحب: u5 يترقى
await rs({u1:'in',u2:'in',u3:'in',u4:'in',u5:'in',u6:'in'});await N.checkFull();
ok((await inbox()).length===4,'تسجيل فوق السعة: لا إشعار اكتمال جديد');
await rs({u1:'in',u2:'out',u3:'in',u4:'in',u5:'in',u6:'in'});await N.checkFull();
ib=await inbox();const pr=ib.filter(([,x])=>/أساسي/.test(x.h));
ok(pr.length===1&&pr[0][1].to==='u5'&&/اكتمل/.test(pr[0][1].t),'ترقية u5 لأساسي والعدد مكتمل: رسالة له وحده (صرت أساسي واكتمل)');
ok(!(await wq()).some(([,x])=>x.to==='u6'),'u6 أوقف الواتساب: ما دخل الطابور');
// 4) نزول العدد: ينتظر 10 دقايق
await rs({u1:'in',u2:'out',u3:'out',u4:'in',u5:'in',u6:'out'});await N.checkFull();
let ms=await N.readColl('mstate');ok(/^short@/.test(ms.m1.f),'نزل العدد: تعليم short@ بدون إرسال فوري');
ok(!(await inbox()).some(([,x])=>/ناقص/.test(x.h)),'لا رسالة «ناقص» قبل مرور 10 دقايق');
// نقدّم الوقت 11 دقيقة
await N.mutate('mstate',c=>({...c,m1:{...c.m1,f:'short@'+(Date.now()-11*60000)}}));
await N.runJobs();
const sh=(await inbox()).filter(([,x])=>/ناقص/.test(x.h));
ok(sh.length===3&&sh.every(([,x])=>['u1','u4','u5'].includes(x.to)),'بعد 10 دقايق: «ناقص» للـ Going فقط (3 أشخاص): '+sh.map(([,x])=>x.to));
await N.runJobs();ok((await inbox()).filter(([,x])=>/ناقص/.test(x.h)).length===3,'إعادة التشغيل: لا تكرار «ناقص»');
// 5) ترقية والعدد لسه ناقص: u1,u4,u5 + u2 (3 in + 1) ... نسوي 5 in على سعة 4 ثم انسحاب اثنين
await rs({u1:'in',u2:'in',u3:'in',u4:'in',u5:'in'});await N.checkFull();       // اكتمل من جديد (u5 بالانتظار)
ok((await inbox()).filter(([,x])=>/اكتمل/.test(x.h)).length>=8,'اكتمل من جديد: يوصل مرة ثانية');
await rs({u1:'in',u2:'out',u3:'in',u4:'out',u5:'in'});await N.checkFull();     // u5 ترقى، والعدد 3 من 4
const p2=(await inbox()).filter(([,x])=>/أساسي/.test(x.h)&&/ناقص/.test(x.t));
ok(p2.length===1&&p2[0][1].to==='u5','ترقية والعدد لسه ناقص: رسالة مركّبة «صرت أساسي لكن ناقص»');
// 6) إعدادات اللاعب
await N.mutate('players',c=>({...c,u3:{np:{s_short:0}}}));
// 7) قائمة نهاية المباراة
const base=now-4*3600000;                         // مباراة بدأت قبل 4 ساعات (انتهت بعد 3 ساعات)
const mm={};mm.old={id:'old',date:kd(base),time:kt(base),format:'2',sport:'football',createdAt:1};
for(let k=1;k<=4;k++){const s=now+k*86400000;mm['f'+k]={id:'f'+k,date:kd(s),time:'20:00',format:'7',sport:'football',createdAt:1}}
await set('matches',mm);
const r={};for(const u of ['u1','u2']){r[u]={m:{old:{s:'in',g:0,ts:1},f1:{s:'in',g:0,ts:1},f2:{s:'in',g:0,ts:1},f3:{s:'in',g:0,ts:1}}}}
r.u3={m:{old:{s:'in',g:0,ts:1},f1:{s:'in',g:0,ts:1}}};
r.u4={m:{f1:{s:'in',g:0,ts:1},f2:{s:'in',g:0,ts:1},f3:{s:'in',g:0,ts:1}}};
await set('rsvps',r);
await N.mutate('mstate',()=>({}));
await N.runJobs();
const ls=(await inbox()).filter(([,x])=>/مبارياتك/.test(x.h));
ok(ls.length===2&&ls.every(([,x])=>['u1','u2'].includes(x.to)),'قائمة المباريات: u1,u2 فقط (عندهم 3 قادمة وكانوا Going بالمباراة المنتهية) → '+ls.map(([,x])=>x.to));
ok(ls.length&&/باقي لك 3/.test(ls[0][1].t),'نص القائمة فيه العدد');
await N.runJobs();ok((await inbox()).filter(([,x])=>/مبارياتك/.test(x.h)).length===2,'القائمة ما تتكرر');
const v=(await inbox()).filter(([,x])=>/التصويت/.test(x.h));console.log('vote msgs',v.length);
const w=(await wq()).find(([,x])=>x.k==='list');if(w)console.log('SAMPLE WA:\n'+w[1].tx);
console.log(fails?('FAILS='+fails):'ALL PASS');
