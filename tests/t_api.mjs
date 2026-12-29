process.env.ADMIN_EMAILS='admin@test.invalid';process.env.WA_API_KEY='k'.repeat(24);process.env.WA_DAILY_CAP='3';
const api=(await import('./.out/api.bundle.mjs')).default;
let fails=0;const ok=(c,m)=>{console.log((c?'PASS ':'FAIL ')+m);if(!c)fails++};
const call=async(who,method,path,body,hdr={})=>{globalThis.__USER=who==='admin'?{id:'adm',email:'admin@test.invalid',name:'A'}:who==='u2'?{id:'u2',email:'u2@test.invalid',name:'B'}:who==='u3'?{id:'u3',email:'u3@test.invalid',name:'C'}:null;
  const r=await api(new Request('https://x.test/api/'+path,{method,headers:{'content-type':'application/json',...hdr},body:body?JSON.stringify(body):undefined}));let j=null;try{j=await r.json()}catch{}return{s:r.status,j}};
// phone
let r=await call('u2','POST','phone',{p:'+96550000002'});ok(r.s===200&&r.j.p==='+96550000002','لاعب يحفظ رقمه');
r=await call('u2','POST','phone',{p:'+96510000002'});ok(r.s===400,'رقم كويتي يبدأ بـ1 مرفوض');
r=await call('u3','POST','phone',{p:'+96541234567'});ok(r.s===200,'رقم كويتي يبدأ بـ4 مقبول');
r=await call('u2','POST','phone',{p:'+9655000000'});ok(r.s===400,'رقم كويتي 7 أرقام مرفوض');
r=await call('u2','POST','phone',{p:'0501234567'});ok(r.s===400,'بدون رمز دولة مرفوض');
r=await call('u3','POST','phone',{p:'+96550000002'});ok(r.s===409,'رقم مكرر عند لاعب ثاني مرفوض');
r=await call('u3','POST','phone',{uid:'u2',p:'+96550000009'});ok(r.s===403,'لاعب ما يغيّر رقم غيره');
r=await call('u3','POST','phone',{p:'+447700900123'});ok(r.s===200,'رقم غير كويتي مقبول');
r=await call('admin','POST','phone',{uid:'u2',p:'+96560000002'});ok(r.s===200&&r.j.p==='+96560000002','الأدمن يعدّل رقم لاعب');
r=await call('u2','GET','phone');ok(r.j.p==='+96560000002','اللاعب يقرأ رقمه');
r=await call('u3','GET','phone?uid=u2');ok(r.j.p==='+447700900123','اللاعب ما يقرأ رقم غيره (يرجع رقمه هو)');
r=await call('admin','POST','phone',{uid:'u3',p:''});ok(r.j.p===''&&(await call('u3','GET','phone')).j.p==='','مسح الرقم');
// wa
const {mutate}=await import('./.out/api.bundle.mjs').then(m=>m).catch(()=>({}));
r=await call(null,'GET','wa/pull');ok(r.s===401,'pull بدون مفتاح ومستخدم: 401');
r=await call(null,'GET','wa/pull',null,{'x-wa-key':'wrong'});ok(r.s===401,'مفتاح غلط: 401');
r=await call(null,'GET','wa/pull',null,{'x-wa-key':'k'.repeat(24)});ok(r.s===200&&r.j.items.length===0,'المفتاح الصحيح والطابور فاضي');
r=await call('u2','POST','wa',{act:'approveall'});ok(r.s===403,'لاعب ما يعتمد');

const put=(c,o)=>globalThis.__BLOB.set('c/'+c,{d:JSON.stringify(o),e:'seed'+Math.random()});
const now=Date.now();
put('wa_queue',{a:{to:'u2',p:'+96560000002',tx:'t1',k:'pre',mid:'m',ts:now-4,st:'pending'},b:{to:'u2',p:'+96560000002',tx:'t2',k:'full',mid:'m',ts:now-3,st:'pending'},c:{to:'u3',p:'+447700900123',tx:'t3',k:'full',mid:'m',ts:now-2,st:'pending'},d:{to:'u3',p:'+447700900123',tx:'t4',k:'list',mid:'',ts:now-1,st:'pending'}});
put('players',{u3:{name:'x'}});
const H={'x-wa-key':'k'.repeat(24)};
r=await call(null,'GET','wa/pull?limit=10',null,H);ok(r.j.items.length===0,'قبل الاعتماد: pull يرجّع صفر (ما ينرسل شي بدون موافقة)');
r=await call('admin','POST','wa',{act:'approve',keys:['a','c']});ok(r.j.n===2,'اعتماد رسالتين');
r=await call('admin','POST','wa',{act:'skip',keys:['d']});ok(r.j.n===1,'تخطي رسالة');
r=await call(null,'GET','wa/pull?limit=10',null,H);ok(r.j.items.length===2&&r.j.items.map(x=>x.id).sort().join()==='a,c'&&r.j.items[0].phone,'pull يرجّع المعتمد فقط');
r=await call(null,'GET','wa/pull?limit=10',null,H);ok(r.j.items.length===0,'pull ثاني: ما يرجّع نفس الرسائل (حالة sending)');
r=await call('admin','POST','wa',{act:'approveall'});ok(r.j.n===1,'اعتماد الكل (المتبقي b فقط، المتخطّى ما يرجع)');
r=await call(null,'POST','wa/ack',{id:'a',st:'sent'},H);ok(r.s===200,'ack sent');
r=await call(null,'GET','wa/pull?limit=10',null,H);ok(r.j.items.length===1&&r.j.items[0].id==='b','pull: b');
r=await call(null,'POST','wa/ack',{id:'c',st:'optout'},H);
const pl=JSON.parse(globalThis.__BLOB.get('c/players').d);ok(pl.u3.np&&pl.u3.np.s_wa===0,'optout يطفّي s_wa للاعب');
r=await call(null,'POST','wa/ack',{id:'b',st:'hack'},H);ok(r.s===400,'ack بحالة غير معروفة مرفوض');
// السقف اليومي = 3: sent(a)+sending(b)+... نضيف معتمدة جديدة
put('wa_queue',{...JSON.parse(globalThis.__BLOB.get('c/wa_queue').d),e:{to:'u2',p:'+96560000002',tx:'t5',k:'pre',mid:'',ts:now,st:'approved'},f:{to:'u2',p:'+96560000002',tx:'t6',k:'pre',mid:'',ts:now,st:'approved'}});
r=await call(null,'GET','wa/pull?limit=10',null,H);ok(r.j.items.length<=1,'السقف اليومي يوقف السحب (cap=3): '+r.j.items.length+' remaining='+r.j.remainingToday);

put('matches',{mS:{id:'mS',date:'2026-12-20',time:'20:00',format:'7',sport:'football'}});
put('access',{u2:{status:'ok'},u3:{status:'ok'}});
put('players',{u3:{np:{s_sum:0}}});
const items=[{u:'u2',t:'📊 ملخصك تجربة'},{u:'u3',t:'📊 ملخصك تجربة'},{u:'bad id!',t:'x'}];
r=await call('u2','POST','statsum',{mid:'mS',items});ok(r.s===403,'لاعب ما يرسل ملخصات');
r=await call('admin','POST','statsum',{mid:'mS',items});ok(r.s===200&&r.j.sent===1&&r.j.skipped===2,'إرسال: لاعب واحد فقط (u3 مطفّي الملخصات، والمعرّف الغلط تخطّيناه): '+JSON.stringify(r.j));
r=await call('admin','POST','statsum',{mid:'mS',items});ok(r.j.sent===0,'إعادة الضغط: ما يتكرر');
r=await call('admin','POST','statsum',{mid:'mS',items,force:true});ok(r.j.sent===1,'force يعيد الإرسال');
r=await call('admin','POST','statsum',{mid:'nope',items});ok(r.s===404,'مباراة غير موجودة');
const ib=JSON.parse(globalThis.__BLOB.get('c/inbox').d);ok(Object.values(ib).filter(x=>/ملخص/.test(x.h)).length===2,'صندوق u2: رسالتان (الأصلية + force)');

// إقفال التصويت في السيرفر
const wr=(who,data)=>call(who,'POST','write',{ops:[{op:'set',path:'votes/'+(who==='u2'?'u2':'u3'),data}]});
r=await wr('u2',{y:{'2026':'u3'},ts:1});ok(r.s===200,'تصويت لاعب السنة 2026 مفتوح: ينقبل ('+r.s+')');
r=await wr('u2',{y:{'2026':'u3'},m:{'2026-11':'u3'},ts:2});ok(r.s===403,'صوت شهر نوفمبر مقفل: يُرفض');
const RN=Date.now;Date.now=()=>Date.parse('2026-12-31T23:59:00+03:00');
r=await wr('u2',{y:{'2026':'u4'},ts:3});ok(r.s===200,'قبل منتصف الليل بدقيقة: ينقبل ('+r.s+')');
Date.now=()=>Date.parse('2027-01-01T00:00:01+03:00');
r=await wr('u2',{y:{'2026':'u5'},ts:4});ok(r.s===403,'بعد 1 يناير 00:00 تغيير صوت السنة يُرفض');
r=await wr('u2',{y:{'2026':'u4'},ts:5});ok(r.s===200,'إعادة نفس الصوت بدون تغيير لا تُرفض');
// إغلاق يدوي مبكّر
Date.now=()=>Date.parse('2026-12-29T12:00:00+03:00');
r=await wr('u2',{y:{'2026':'u5'},ts:6});ok(r.s===200,'قبل الإغلاق اليدوي: ينقبل ('+r.s+')');
put('config',{vctl:{o:{'year|2026':Date.parse('2026-12-29T13:00:00+03:00')}}});
r=await wr('u2',{y:{'2026':'u3'},ts:7});ok(r.s===200,'قبل وقت الإغلاق اليدوي بساعة: ينقبل ('+r.s+')');
Date.now=()=>Date.parse('2026-12-29T13:00:01+03:00');
r=await wr('u2',{y:{'2026':'u4'},ts:8});ok(r.s===403,'بعد وقت الإغلاق اليدوي: يُرفض ('+r.s+')');
put('config',{vctl:{o:{'year|2026':Date.parse('2027-03-01T00:00:00+03:00')}}});
r=await wr('u2',{y:{'2026':'u4'},ts:9});ok(r.s===200,'إغلاق يدوي أبعد من الافتراضي ما يمدّد ولا يقفل (يبقى الافتراضي) ('+r.s+')');
Date.now=RN;put('config',{});
put('wa_queue',{e1:{to:'u2',p:'+96560000002',tx:'x',k:'pre',mid:'m',ts:now,st:'pending'},e2:{to:'u3',p:'+447700900123',tx:'y',k:'full',mid:'m',ts:now,st:'pending'},e3:{to:'u2',p:'+96560000002',tx:'z',k:'full',mid:'m',ts:now,st:'sent'}});
r=await call('u2','POST','wa',{act:'skipall'});ok(r.s===403,'لاعب ما يتخطى الكل');
r=await call('admin','POST','wa',{act:'skipall'});ok(r.j.n===2,'تخطي الكل: الاثنين المعلّقين فقط (المرسَل ما ينلمس)');
r=await call(null,'GET','wa/pull?limit=10',null,H);ok(r.j.items.length===0,'بعد تخطي الكل: pull فاضي');
const q2=JSON.parse(globalThis.__BLOB.get('c/wa_queue').d);ok(q2.e1.st==='skipped'&&q2.e2.st==='skipped'&&q2.e3.st==='sent','الحالات: skipped,skipped,sent');
r=await call('admin','POST','wa',{act:'skipall'});ok(r.j.n===0,'تخطي الكل مرة ثانية: صفر');
Date.now=RN;
// طلب حذف الحساب
r=await call('u2','POST','complaint',{kind:'delete'});ok(r.s===200&&r.j.ok&&r.j.id,'لاعب يرسل طلب حذف حسابه');
r=await call('u2','POST','complaint',{kind:'delete'});ok(r.s===200&&r.j.dup===true,'طلب الحذف المكرر ما ينعد مرة ثانية');
const cpd=Object.values(JSON.parse(globalThis.__BLOB.get('c/complaints').d));ok(cpd.filter(x=>x.kind==='delete'&&x.by==='u2').length===1,'طلب حذف واحد فقط محفوظ');
r=await call('admin','POST','complaint',{kind:'delete'});ok(r.s===403,'الأدمن ما يطلب حذف حسابه من هالطريق');

// مراقبة: ping + log + health
r=await call('u2','POST','ping');ok(r.s===200,'ping يشتغل للاعب');
await call('u2','POST','ping');await call('u3','POST','ping');
r=await call('u2','POST','log',{m:'x is not defined',src:'index.html:10',pg:'board'});ok(r.s===200,'تسجيل خطأ واجهة');
await call('u3','POST','log',{m:'x is not defined',src:'index.html:10',pg:'board'});
r=await call('u2','GET','health');ok(r.s===403,'اللاعب ما يشوف صحة الموقع');
r=await call('admin','GET','health');const hv=Object.values(r.j.errlog||{});ok(r.s===200&&hv.length===1&&hv[0].n===2&&hv[0].users.length===2,'الخطأ المكرر ينجمع: مرتين ولاعبين');
ok(Object.values(r.j.usage)[0]===2,'عدّاد اليوم: لاعبين فريدين (ping المكرر ما ينعد)');
r=await call('u2','POST','write',{ops:[{op:'set',path:'errlog/z',data:{m:'fake'}}]});ok(r.s===403,'اللاعب ما يكتب بسجل الأخطاء مباشرة ('+r.s+')');
r=await call('u2','POST','write',{ops:[{op:'set',path:'usage/z',data:['u2']}]});ok(r.s===403,'اللاعب ما يكتب بعدّاد الاستخدام مباشرة ('+r.s+')');
console.log(fails?'FAILS='+fails:'ALL PASS');
