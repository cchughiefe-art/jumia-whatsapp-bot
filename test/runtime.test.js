import test from 'node:test';
import assert from 'node:assert/strict';
import { TenantExecutor, Supervisor } from '../src/runtime.js';
const deferred=()=>{let resolve;const promise=new Promise(r=>resolve=r);return {promise,resolve};};

test('slow sellers do not block other sellers, while each seller keeps command order',async()=>{
  const workers=new TenantExecutor({concurrency:2}),gate=deferred(),events=[];
  const slow=workers.submit('a',async()=>{events.push('a1');await gate.promise;events.push('a1done');});
  const next=workers.submit('a',async()=>events.push('a2'));
  await workers.submit('b',async()=>events.push('b1'));
  assert.deepEqual(events,['a1','b1']);
  gate.resolve();await Promise.all([slow,next]);await workers.drain();
  assert.deepEqual(events,['a1','b1','a1done','a2']);
});
test('worker failure releases its seller slot and capacity is bounded',async()=>{
  const workers=new TenantExecutor({concurrency:1,capacity:1}),gate=deferred();
  const first=workers.submit('a',()=>gate.promise),second=workers.submit('b',async()=>{throw Error('failed');});
  const failed=assert.rejects(second,/failed/);
  assert.throws(()=>workers.submit('c',()=>{}),/capacity/);
  gate.resolve();await first;await failed;await workers.drain();
  assert.equal(workers.active.size,0);
});
test('background services run independently and stop drains active work',async()=>{
  const slow=deferred(),fast=deferred(),errors=[];
  const supervisor=new Supervisor((name,error)=>errors.push(name));
  supervisor.add('slow',10000,()=>slow.promise);
  supervisor.add('fast',10000,async()=>{fast.resolve();throw Error('upstream');});
  await fast.promise;await new Promise(r=>setImmediate(r));
  assert.deepEqual(errors,['fast']);
  slow.resolve();await supervisor.stop();assert.equal(supervisor.stopped,true);
});
