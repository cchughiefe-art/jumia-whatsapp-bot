import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync,readFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {randomBytes} from 'node:crypto';
import {Store} from '../src/store.js';
import {VendorProgress} from '../src/vendor-progress.js';
import {createOnboarding} from '../src/onboarding.js';
import {eraseSeller} from '../src/privacy.js';
const owner='100',user='200',shop='11111111-1111-1111-1111-111111111111';
function fixture(t){
  const dir=mkdtempSync(join(tmpdir(),'vendor-progress-')),key=randomBytes(32).toString('base64'),store=new Store(dir,key);
  let now=Date.now();const progress=new VendorProgress(store,owner,{now:()=>now}),replies=[];
  const reply=async(chat,text,buttons)=>replies.push({chat,text,buttons});
  const connect=()=>{store.set('sellerMembership:'+user,['sellerShop:'+shop]);store.set('sellerShop:'+shop,{id:shop,name:'Shop A',owner:user});};
  t.after(()=>{store.close();rmSync(dir,{force:true,recursive:true});});
  return {store,progress,replies,reply,connect,dir,advance:ms=>now+=ms};
}
test('vendor profiles update without retaining messages or arbitrary Telegram fields; records survive restart',async t=>{
  const f=fixture(t);assert.equal(f.progress.records().length,0);
  f.progress.observe({id:user,first_name:'Courage',last_name:'Seller',username:'test_vendor',language_code:'en',phone_number:'secret-phone',text:'/credentials private-client private-token'},{started:true});
  f.advance(1000);f.progress.observe({id:user,first_name:'New name'});
  const row=new VendorProgress(f.store,owner).records()[0];assert.equal(row.firstName,'New name');assert.equal(row.username,'');assert.ok(row.lastSeen>row.firstSeen);
  assert.doesNotMatch(JSON.stringify(row),/secret-phone|private-client|private-token|credentials/);
  assert.doesNotMatch(readFileSync(join(f.dir,'bot.db')).toString(),/New name|test_vendor/);
  f.progress.observe({id:owner});f.progress.observe({id:'300',is_bot:true});assert.equal(f.progress.records().length,1);
});
test('onboarding milestones report deletion/format/API failures, selection and successful shop connection without leaking tokens',async t=>{
  const f=fixture(t);f.progress.observe({id:user,first_name:'Vendor'});
  const original=globalThis.fetch;t.after(()=>globalThis.fetch=original);
  let empty=false,fail=false;
  globalThis.fetch=async url=>{if(fail)throw Error('private-refresh-token');return new URL(url).pathname==='/token'?Response.json({access_token:'private-access',refresh_token:'private-refresh-token',expires_in:3600}):Response.json({shops:empty?[]:[{id:shop,name:'Shop A'}]});};
  const setup=createOnboarding(f.store,undefined,async()=>new Set(),()=>undefined,(...args)=>f.progress.mark(...args));
  setup.begin(user);assert.equal(f.progress.records()[0].stage,'credentials');
  await assert.rejects(setup.submit(user,'client','private-refresh-token',async()=>false));assert.equal(f.progress.records()[0].issue,'deletion');
  await setup.submit(user,undefined,'private-refresh-token',async()=>true);assert.equal(f.progress.records()[0].issue,'format');
  setup.begin(user);fail=true;await assert.rejects(setup.submit(user,'client','private-refresh-token',async()=>true));assert.equal(f.progress.records()[0].issue,'verification');
  setup.begin(user);fail=false;empty=true;await setup.submit(user,'client','private-refresh-token',async()=>true);assert.equal(f.progress.records()[0].issue,'no_shops');
  setup.begin(user);empty=false;const result=await setup.submit(user,'client','private-refresh-token',async()=>true);assert.equal(f.progress.records()[0].stage,'shops');
  const code=result.match(/myshops ([a-f0-9]+)/)[1];setup.choose(user,code,9);assert.equal(f.progress.records()[0].issue,'selection');setup.choose(user,code,1);
  assert.equal(f.progress.records()[0].stage,'connected');assert.equal(f.progress.records()[0].issue,undefined);
  await f.progress.handle(owner,owner,'user:'+user+':all:0',f.reply);
  assert.doesNotMatch(f.replies.at(-1).text,/private-refresh|private-access|client|codeHash/);assert.match(f.replies.at(-1).text,/WhatsApp not linked/);
  setup.cancel(user);
});
test('owner-only views reject forged commands and callbacks, paginate accounts and mark inactive incomplete setup accurately',async t=>{
  const f=fixture(t);for(let n=200;n<210;n++)f.progress.observe({id:String(n),first_name:'Vendor '+n});
  await f.progress.handle('300','300','all:0',f.reply);assert.match(f.replies.at(-1).text,/Only the bot owner/);assert.doesNotMatch(f.replies.at(-1).text,/Vendor 20/);
  await f.progress.handle(owner,'300','user:200:all:0',f.reply);assert.match(f.replies.at(-1).text,/Only the bot owner/);
  f.advance(31*60000);await f.progress.handle(owner,owner,'attention:0',f.reply);assert.match(f.replies.at(-1).text,/10 may need help/);assert.ok(f.replies.at(-1).buttons.flat().some(b=>b.text==='Next'));
  await f.progress.handle(owner,owner,'attention:8',f.reply);assert.match(f.replies.at(-1).text,/Page 2/);
  f.progress.mark(user,'credentials',undefined,Date.now()-1);assert.match(f.progress.state(f.progress.records().find(x=>x.user===user)).issue,/expired/);
});
test('current shops and WhatsApp settings determine readiness, changing-number step and safe failures; deletion removes tracking',async t=>{
  const f=fixture(t);f.connect();assert.equal(f.progress.records()[0].firstSeen,undefined);
  f.progress.observe({id:user,first_name:'Vendor'});f.progress.mark(user,'connected');
  f.progress.observe({id:user},{whatsappStep:'number'});assert.match(f.progress.state(f.progress.records()[0]).label,/Waiting for WhatsApp number/);
  f.store.set('sellerAlert:account:'+user,{challenge:{hash:'secret-hash',jid:'secret-number',expires:Date.now()+60000,attempts:0}});f.progress.whatsapp(user,'sent');
  assert.match(f.progress.state(f.progress.records()[0]).label,/Waiting for WhatsApp verification/);f.progress.whatsapp(user,'incorrect');assert.match(f.progress.state(f.progress.records()[0]).issue,/not accepted/);
  f.store.set('sellerAlert:account:'+user,{jid:'secret-number'});f.progress.whatsapp(user,'verified');f.advance(3600000);
  const ready=f.progress.state(f.progress.records()[0]);assert.match(ready.label,/Ready/);assert.equal(ready.attention,false);
  await f.progress.handle(owner,owner,'user:200:all:0',f.reply);assert.doesNotMatch(f.replies.at(-1).text,/secret-number|secret-hash/);
  eraseSeller(f.store,user);assert.equal(f.store.get('vendorProgress:'+user),undefined);assert.equal(f.progress.records().length,0);
});
