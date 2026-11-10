import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,rm,mkdir,writeFile,readFile,readdir,symlink,stat} from 'node:fs/promises';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {randomBytes} from 'node:crypto';
import {Store} from '../src/store.js';
import {Operations,verifiedBackup,operationsHandler} from '../src/operations.js';
import {Supervisor} from '../src/runtime.js';
import {serviceHealth,OwnerIncidents} from '../src/reliability.js';
import {buildRecoveryBundle,restoreRecoveryBundle,sendRecoveryToTelegram} from '../src/recovery-bundle.js';
import {pruneReleases,storageHealth,WatchdogBudget} from '../auto-update.mjs';
async function fixture(t){const dir=await mkdtemp(join(tmpdir(),'hardening-')),key=randomBytes(32),store=new Store(join(dir,'data'),key.toString('base64'));t.after(async()=>{store.close();await rm(dir,{recursive:true,force:true});});return {dir,key,store};}
function health(store,extra={}){const now=Date.now(),operations=new Operations(store);operations.success('telegram');store.set('operations:lastBackup',{at:now,verified:true});store.set('operations:remoteBackup',{at:now,verified:true});return serviceHealth({store,operations,supervisor:{snapshot:()=>({})},wa:{online:true},monitor:{health:{lastSuccess:new Date(now).toISOString(),lastError:null}},telegramEnabled:true,initialized:true,stopped:false,started:now-300000,...extra});}
test('permanent Telegram rejection unblocks dashboard; transient errors are bounded without losing failed alerts',async t=>{
 const {store}=await fixture(t);const a=store.replyQueued({chat_id:'200',text:'invalid'}),b=store.replyQueued({chat_id:'200',text:'dashboard'});store.replyFailed(a,400);assert.equal(store.pendingReplies()[0].id,b);assert.equal(store.db.prepare('SELECT state FROM telegram_replies WHERE id=?').get(a).state,'dead');
 for(let i=0;i<11;i++)store.replyFailed(b,500,0);assert.equal(store.db.prepare('SELECT state FROM telegram_replies WHERE id=?').get(b).state,'pending');store.replyFailed(b,500,0);assert.equal(store.db.prepare('SELECT state FROM telegram_replies WHERE id=?').get(b).state,'dead');
});
test('429 remains retryable and preserves reply order; accepting one reply advances only its vendor',async t=>{
 const {store}=await fixture(t);const a=store.replyQueued({chat_id:'200',text:'first'}),b=store.replyQueued({chat_id:'200',text:'second'}),other=store.replyQueued({chat_id:'300',text:'other'});store.replyFailed(a,429);assert.deepEqual(store.pendingReplies().map(x=>x.id),[other]);store.replyDone(a);assert.deepEqual(store.pendingReplies().map(x=>x.id),[b,other]);
});
test('seller failures and dead Telegram/WhatsApp alerts degrade service health without blocking deployment readiness',async t=>{
 const {store}=await fixture(t),id='11111111-1111-1111-1111-111111111111';store.set('sellerShop:'+id,{id,owner:'200'});store.set('sellerMembership:200',['sellerShop:'+id]);store.set('sellerOrderScan:'+id,{failures:1,code:'HTTP_401'});const reply=store.replyQueued({chat_id:'200',text:'alert'});store.replyFailed(reply,403);store.queueNotification('a',id,{text:'alert'});for(let i=0;i<12;i++)store.failNotification('a','TEST');const h=health(store);assert.equal(h.ready,true);assert.equal(h.healthy,false);for(const code of ['SELLER_SCAN_UNHEALTHY','TELEGRAM_DELIVERY_DEAD','WHATSAPP_DELIVERY_DEAD'])assert.ok(h.issues.some(i=>i.code===code));
});
test('stale backups, unconfirmed writes and disk pressure are visible independently of liveness',async t=>{
 const {store}=await fixture(t);store.beginWrite({path:'/orders/pack'});store.set('operations:storage',{pressure:true,critical:true});const operations=new Operations(store),now=Date.now();operations.success('telegram');const h=serviceHealth({store,operations,supervisor:{snapshot:()=>({})},wa:{online:true},monitor:{health:{lastSuccess:new Date().toISOString()}},telegramEnabled:true,initialized:true,stopped:false,started:now-300000});assert.equal(h.live,true);for(const c of ['LOCAL_BACKUP_STALE','OFFHOST_BACKUP_UNVERIFIED','WRITES_REQUIRE_REVIEW','DISK_CRITICAL'])assert.ok(h.issues.some(i=>i.code===c));
});
test('service deadlines report a stall without overlapping a mutation; completion can recover normally',async()=>{
 const failures=[];const s=new Supervisor((name,e)=>failures.push(e.code));let count=0,release;const gate=new Promise(r=>release=r);s.add('write',5,async()=>{count++;await gate;},{timeoutMs:15});await new Promise(r=>setTimeout(r,40));assert.deepEqual(failures,['SERVICE_STALLED']);assert.equal(count,1);assert.equal(s.snapshot().write.stalled,true);release();await s.stop();assert.equal(s.snapshot().write.stalled,false);
});
test('owner incidents survive restart, fall back to WhatsApp, avoid spam, and report recovery once',async t=>{
 const {store}=await fixture(t);let now=1000;const wa=[],tg=[];const options={now:()=>now,graceMs:0,sendTelegram:async()=>{throw Error('offline');},sendWhatsApp:async text=>wa.push(text)};await new OwnerIncidents(store,options).tick([{code:'TELEGRAM_POLL_UNHEALTHY',count:1}]);assert.equal(wa.length,1);await new OwnerIncidents(store,options).tick([{code:'TELEGRAM_POLL_UNHEALTHY',count:1}]);assert.equal(wa.length,1);now+=31000;const recovered=new OwnerIncidents(store,{...options,sendTelegram:async text=>tg.push(text)});await recovered.tick([]);await recovered.tick([]);assert.equal(wa.length,2);assert.match(wa[1],/recovered/);assert.equal(tg.length,0);
});
test('watchdog respects boot grace, failure strikes, cooldown and hourly restart budget',()=>{
 const w=new WatchdogBudget({graceMs:10,cooldownMs:100,strikes:2,maxPerHour:2});assert.equal(w.check({healthy:false,launchedAt:0,now:5}),false);assert.equal(w.check({healthy:false,launchedAt:0,now:20}),false);assert.equal(w.check({healthy:false,launchedAt:0,now:30}),true);assert.equal(w.check({healthy:false,launchedAt:0,now:50,history:[30]}),false);assert.equal(w.check({healthy:false,launchedAt:0,now:150,history:[30]}),true);assert.equal(w.check({healthy:false,launchedAt:0,now:300,history:[30,150]}),false);assert.equal(w.check({healthy:true,launchedAt:0,now:400}),false);
});
test('release cleanup protects current and rollback versions, ignores symlinks/data and bounds snapshots',async t=>{
 const {dir}=await fixture(t);await mkdir(join(dir,'.updates'));const names=[1,2,3,4,5].map(n=>String(n).repeat(40));for(const name of names){const p=join(dir,'.updates',name);await mkdir(join(p,'src'),{recursive:true});await writeFile(join(p,'.ready'),name);await writeFile(join(p,'package.json'),'{}');await writeFile(join(p,'src/main.js'),'');}
 await symlink(join(dir,'data'),join(dir,'.updates','f'.repeat(40)));for(let i=1;i<=5;i++)await writeFile(join(dir,'.updates','pre-release-'+i+'.db'),'x');await pruneReleases(dir,{current:names[0],previous:names[1],keep:2,backupKeep:2});const left=await readdir(join(dir,'.updates'));assert.ok(left.includes(names[0])&&left.includes(names[1]));assert.ok(!left.includes(names[4]));assert.equal(left.filter(n=>n.startsWith('pre-release-')).length,2);assert.ok((await stat(join(dir,'data/bot.db'))).size>0);
});
test('storage preflight respects host quota even when physical disk has abundant free space',async()=>{
 const s=await storageHealth('.', {limitBytes:1000,reserveBytes:100,measure:async()=>950,filesystem:async()=>({bavail:9999,bsize:4096})});assert.equal(s.critical,true);assert.equal(s.availableBytes,50);
});
test('encrypted full recovery bundle restores credentials, WhatsApp state, queues and config without connecting services',async t=>{
 const {dir,key,store}=await fixture(t);store.set('wa:creds',{private:'session'});store.set('oauth',{refresh_token:'secret'});store.queueNotification('a','shop',{text:'queued'});store.replyQueued({chat_id:'200',text:'queued'});store.acquire();await writeFile(join(dir,'.env'),'DATA_KEY='+key.toString('base64')+'\nTELEGRAM_BOT_TOKEN=secret-token\n',{mode:0o600});const snapshot=await verifiedBackup(store,join(dir,'backups'));const bytes=await buildRecoveryBundle(snapshot,key,join(dir,'.env'),'release');assert.ok(!bytes.includes(Buffer.from('secret-token')));await assert.rejects(restoreRecoveryBundle(bytes,randomBytes(32),dir));const restored=await restoreRecoveryBundle(bytes,key,dir);const copy=new Store(restored.directory,key.toString('base64'));try{assert.equal(copy.get('oauth').refresh_token,'secret');assert.equal(copy.get('wa:creds').private,'session');assert.equal(copy.db.prepare('SELECT COUNT(*) n FROM lease').get().n,0);assert.equal(copy.dueNotifications().length,1);assert.equal(copy.pendingReplies().length,1);assert.match(await readFile(join(restored.directory,'.env'),'utf8'),/secret-token/);}finally{copy.close();}
});
test('off-host receipt requires byte-for-byte verified download and refuses a forged file path',async()=>{
 const bytes=Buffer.from('encrypted snapshot'),telegram=async(method)=>method==='sendDocument'?{document:{file_id:'file-1'}}:{file_path:'documents/file_1.enc'};const r=await sendRecoveryToTelegram(bytes,telegram,'fake','100',async()=>new Response(bytes));assert.equal(r.verified,true);await assert.rejects(sendRecoveryToTelegram(bytes,telegram,'fake','100',async()=>new Response('corrupt')),/hash mismatch/);await assert.rejects(sendRecoveryToTelegram(bytes,async m=>m==='sendDocument'?{document:{file_id:'1'}}:{file_path:'../secret'},'fake','100'),/Invalid backup/);
});
