import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, readFileSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { Store } from '../src/store.js';
import { Operations, authorizeOperations, verifiedBackup } from '../src/operations.js';

function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'enterprise-')), key = randomBytes(32).toString('base64');
  const store = new Store(join(dir, 'data'), key);
  t.after(() => { store.close(); rmSync(dir, { recursive: true, force: true }); });
  return { dir, key, store };
}
test('notification payloads stay encrypted and deduplicated across restart', t => {
  const { store, dir, key } = fixture(t);
  assert.equal(store.queueNotification('order:a','shop-a',{ jid: 'private-number', text: 'secret order' },100),true);
  assert.equal(store.queueNotification('order:a','shop-b',{ text:'wrong replacement' },100),false);
  assert.doesNotMatch(store.db.prepare('SELECT payload FROM notifications').get().payload,/secret|private/);
  const reopened = new Store(join(dir,'data'),key);
  try { assert.equal(reopened.dueNotifications(100)[0].payload.text,'secret order'); } finally { reopened.close(); }
  store.completeNotification('order:a');
  assert.equal(store.dueNotifications(100).length,0);
});
test('failed alerts back off, allow other shops to proceed, and reach an inspectable dead state', t => {
  const { store } = fixture(t);
  store.queueNotification('a','one',{},0); store.queueNotification('b','two',{},0);
  store.failNotification('a','ETIMEDOUT',0);
  assert.deepEqual(store.dueNotifications(1).map(x=>x.id),['b']);
  for (let i=1;i<12;i++) store.failNotification('a','ETIMEDOUT',0);
  assert.equal(store.notificationStats().dead,1);
  assert.deepEqual(store.dueNotifications(99999999).map(x=>x.id),['b']);
});
test('request quotas persist independently per seller and expire', t => {
  const { store } = fixture(t);
  assert.equal(store.allowRequest('a',2,1000,0),true);
  assert.equal(store.allowRequest('a',2,1000,1),true);
  assert.equal(store.allowRequest('a',2,1000,2),false);
  assert.equal(store.allowRequest('b',2,1000,2),true);
  assert.equal(store.allowRequest('a',2,1000,1001),true);
});
test('audit history is encrypted, tamper evident, and rolled back atomically', t => {
  const { store } = fixture(t);
  store.audit({ actor:'seller',action:'Stock changed',detail:'private-sku' });
  assert.equal(store.verifyAudit(),true);
  assert.doesNotMatch(store.db.prepare('SELECT body FROM audit_events').get().body,/private-sku/);
  assert.throws(()=>store.transaction(()=>{store.audit({action:'rollback'});throw Error('rollback');}));
  assert.equal(store.db.prepare('SELECT COUNT(*) AS n FROM audit_events').get().n,1);
  store.db.prepare("UPDATE audit_events SET digest='modified'").run();
  assert.equal(store.verifyAudit(),false);
});
test('operational diagnostics require a strong exact bearer token and exclude error bodies', t => {
  const { store } = fixture(t), token='x'.repeat(40);
  assert.equal(authorizeOperations('Bearer '+token,token),true);
  assert.equal(authorizeOperations('Bearer '+token+'x',token),false);
  assert.equal(authorizeOperations('Bearer short','short'),false);
  const ops=new Operations(store); ops.fail('telegram',Error('secret-token phone customer'));
  assert.doesNotMatch(JSON.stringify(ops.snapshot()),/secret-token|phone|customer/);
  ops.success('telegram'); assert.equal(ops.snapshot().dependencies.telegram.failures,0);
  assert.equal(ops.snapshot().dependencies.telegram.totalFailures,1);
});
test('online backup restores encrypted credentials and queued deliveries using the original key', async t => {
  const { store,dir,key }=fixture(t);
  store.set('credential',{refresh_token:'secret-rotation'});store.audit({action:'connected'});
  store.queueNotification('a','shop', {text:'pending delivery'});
  const path=await verifiedBackup(store,join(dir,'backups'));
  assert.ok(readFileSync(path).length>0);
  const result=spawnSync(process.execPath,['src/recovery.js','restore',path],{cwd:process.cwd(),env:{...process.env,DATA_KEY:key,RESTORE_PARENT:dir},encoding:'utf8'});
  assert.equal(result.status,0,result.stderr);
  const restoredDir=result.stdout.trim().split('Verified restore directory: ')[1];
  const restored=new Store(restoredDir,key);
  try { assert.equal(restored.get('credential').refresh_token,'secret-rotation');assert.equal(restored.dueNotifications().length,1);assert.equal(restored.verifyAudit(),true); } finally {restored.close();}
});
test('backup retention only removes managed backup files and rejects corrupted audits', async t => {
  const {store,dir}=fixture(t), directory=join(dir,'backups');
  await verifiedBackup(store,directory,{retain:1,now:100});
  await verifiedBackup(store,directory,{retain:1,now:200});
  assert.equal(readdirSync(directory).filter(x=>x.endsWith('.db')).length,1);
  store.audit({action:'test'});store.db.prepare("UPDATE audit_events SET digest='bad'").run();
  await assert.rejects(verifiedBackup(store,directory,{now:300}),/Audit integrity/);
  assert.equal(readdirSync(directory).filter(x=>x.endsWith('.partial')).length,0);
});

test('legacy plaintext notices migrate without changing order/feed routing or contents', t => {
  const {store,dir,key}=fixture(t);
  store.db.prepare('INSERT INTO outbox(text) VALUES (?)').run('Jumia feed private-id: COMPLETED\nsecret SKU');
  store.db.prepare('INSERT INTO outbox(text) VALUES (?)').run('Jumia order private-number\nsecret item');
  const reopened=new Store(join(dir,'data'),key);
  try {
    const rows=reopened.db.prepare('SELECT * FROM outbox ORDER BY id').all();
    assert.ok(rows[0].text.startsWith('Jumia feed enc:v1:'));
    assert.doesNotMatch(rows.map(x=>x.text).join(' '),/secret SKU|private-number|secret item/);
    assert.equal(reopened.nextNotice().text,'Jumia feed private-id: COMPLETED\nsecret SKU');
    assert.equal(reopened.decodeNotice(rows[1]).text,'Jumia order private-number\nsecret item');
  } finally {reopened.close();}
});

test('multi-tenant storage workload keeps 2000 unique alerts and per-seller quotas isolated', t => {
  const {store}=fixture(t);
  for(let tenant=0;tenant<100;tenant++) {
    for(let order=0;order<20;order++) {
      const id=tenant+':'+order;
      assert.equal(store.queueNotification(id,String(tenant),{owner:String(tenant),text:id},0),true);
      assert.equal(store.queueNotification(id,String(tenant),{text:'duplicate'},0),false);
    }
    assert.equal(store.allowRequest(String(tenant),1,60000,0),true);
    assert.equal(store.allowRequest(String(tenant),1,60000,0),false);
  }
  assert.equal(store.notificationStats().pending,2000);
  assert.equal(store.dueNotifications(0,20).length,20);
});

test('write audit records intent and uncertain outcome without payloads or automatic replay', async t => {
  const {store}=fixture(t);
  const {Jumia}=await import('../src/jumia.js');let requests=0;
  const client=new Jumia({shopId:'shop'},store,async()=>{requests++;throw new TypeError('secret transport detail');});
  client.token=async()=> 'secret-token';client.limited=fn=>fn();
  await assert.rejects(client.request('/feeds/products/stock',{method:'POST',body:{secret:'credential',products:[]}}));
  assert.equal(requests,1);
  const events=store.db.prepare('SELECT body FROM audit_events ORDER BY id').all().map(row=>JSON.parse(store.unseal(row.body)));
  assert.equal(events[0].outcome,'attempted');assert.equal(events[1].outcome,'unconfirmed');
  assert.doesNotMatch(JSON.stringify(events),/credential|secret-token|secret transport/);
});

test('real operational HTTP endpoints enforce auth and separate liveness from readiness', async t => {
  const {store}=fixture(t), {createServer}=await import('node:http');
  const {operationsHandler}=await import('../src/operations.js');
  const token='a'.repeat(40), operations=new Operations(store);
  const server=createServer(operationsHandler({operations,token,status:()=>({live:true,ready:false,whatsapp:false,lastOrderCheck:null})}));
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  try {
    const base='http://127.0.0.1:'+server.address().port;
    assert.equal((await fetch(base+'/livez')).status,200);
    assert.equal((await fetch(base+'/readyz')).status,503);
    const denied=await fetch(base+'/ops');assert.equal(denied.status,401);assert.equal(await denied.text(),'{}');
    const allowed=await fetch(base+'/ops',{headers:{Authorization:'Bearer '+token}});assert.equal(allowed.status,200);assert.ok((await allowed.json()).notifications);
    assert.equal((await fetch(base+'/ops',{method:'POST',headers:{Authorization:'Bearer '+token}})).status,405);
    assert.equal((await fetch(base+'/unknown')).status,404);
  } finally {await new Promise(resolve=>server.close(resolve));}
});
