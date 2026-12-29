import * as N from './.out/notify.bundle.mjs';
const KW=3*3600000, now=Date.now();
const kd=t=>new Date(t+KW).toISOString().slice(0,10);
const set=(c,o)=>N.mutate(c,()=>o);
let fails=0;const ok=(c,m)=>{console.log((c?'PASS ':'FAIL ')+m);if(!c)fails++};
const U=['act','inact','newbie','adm'];
await set('access',{act:{status:'ok',ts:now-90*864e5},inact:{status:'ok',ts:now-90*864e5},newbie:{status:'ok',ts:now-3*864e5},adm:{status:'ok',ts:now-90*864e5}});
await set('profiles',{});await set('players',{});await set('push',{});
await set('phones',Object.fromEntries(U.map((u,i)=>[u,{p:'+9655000000'+i}])));
globalThis.__BLOB.set('c/adminuids',{d:JSON.stringify({adm:1}),e:'s'});
const past={};for(let i=1;i<=6;i++){const d=kd(now-i*3*864e5);past['p'+i]={id:'p'+i,date:d,time:'20:00',format:'6',sport:'football',done:true}}
const fut=now+4*864e5;
await set('matches',{...past,f1:{id:'f1',date:kd(fut),time:'20:00',format:'6',sport:'football',createdAt:now-864e5*5}});
await set('stats',{act:{m:{p1:{goals:1}}}});await set('teams',{});await set('rsvps',{});
const wq=async()=>Object.values(await N.readColl('wa_queue'));
const to=async k=>(await wq()).filter(x=>x.k===k).map(x=>x.to).sort();
// rem: يروح للنشط والجديد فقط (الخامل لا). الأدمن نسخته تتوقف
await N.notifyUsers({uids:U,key:'r1',kind:'rem',h:'x',t:'تذكير',mid:'f1'});
ok(JSON.stringify(await to('rem'))===JSON.stringify(['act','newbie']),'rem: النشط والجديد فقط (الخامل والأدمن لا)');
// سقف يومي للتكرارية: rem ثاني + list => الحد 2
await N.notifyUsers({uids:['act'],key:'r2',kind:'rem',h:'x',t:'t2',mid:'f1'});
await N.notifyUsers({uids:['act'],key:'r3',kind:'rem',h:'x',t:'t3',mid:'f1'});
ok((await wq()).filter(x=>x.to==='act'&&x.k==='rem').length===2,'سقف يومي 2 للتكرارية');
// الأساسية خارج السقف: full + short + pre توصل حتى بعد السقف، للخامل أيضًا
await N.notifyUsers({uids:['act','inact'],key:'fl',kind:'full',h:'x',t:'full',mid:'f1'});
await N.notifyUsers({uids:['inact'],key:'pr',kind:'pre',h:'x',t:'pre',mid:'f1'});
ok(JSON.stringify(await to('full'))===JSON.stringify(['act','inact']),'full يوصل للخامل (أساسي) لكن الأدمن لا');
ok(JSON.stringify(await to('pre'))===JSON.stringify(['inact']),'pre أساسي: يوصل');
ok((await to('full')).includes('adm')===false,'نسخة الأدمن من full موقوفة');
// الأدمن يستلم الأساسي (cancel)
await N.notifyUsers({uids:['adm'],key:'cx',kind:'cancel',h:'x',t:'c',mid:'f1'});
ok((await to('cancel')).includes('adm'),'الأدمن يستلم cancel (أساسي)');
// teams: أول مرة فقط لكل مباراة
await set('wa_queue',{});
await N.notifyUsers({uids:['act'],key:'t1',kind:'teams',h:'x',t:'t',mid:'f1'});
await N.notifyUsers({uids:['act'],key:'t2',kind:'teams',h:'x',t:'t',mid:'f1'});
ok((await to('teams')).length===1,'التشكيلة: مرة وحدة لكل مباراة');
// تذكير المشرف اليدوي ما ينفلتر (rmd_)
await N.notifyUsers({uids:['inact'],key:'rmd_f1_1',kind:'rem',h:'x',t:'manual',mid:'f1'});
ok((await to('rem')).includes('inact'),'تذكير المشرف اليدوي يوصل حتى للخامل');
// رجوع الخامل: حضر مباراة => ينشط
await set('stats',{act:{m:{p1:{goals:1}}},inact:{m:{p2:{goals:0}}}});await set('wa_queue',{});
await N.notifyUsers({uids:['inact'],key:'r9',kind:'rem',h:'x',t:'back',mid:'f1'});
ok((await to('rem')).includes('inact'),'الخامل لما يحضر مباراة يرجع يستلم التذكيرات');
console.log(fails?'FAILS='+fails:'ALL PASS');
