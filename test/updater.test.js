import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { allowedPath, gitBlobHash, github, stageRelease } from '../auto-update.mjs';

test('updater excludes secrets, data, symlinks and path traversal', () => {
  for (const p of ['.env','data/bot.db','src/../data/a.js','src//a.js','src/a.js/../../b.js','node_modules/pkg.js']) assert.equal(allowedPath(p), false, p);
  for (const p of ['src/main.js','src/nested/module.js','test/bot.test.js','auto-update.mjs','package.json','package-lock.json']) assert.equal(allowedPath(p), true, p);
});

test('release pins blob hashes, preserves local files and installs before publishing', async t => {
  const root = await mkdtemp(join(tmpdir(),'jumia-updater-')); t.after(()=>rm(root,{recursive:true,force:true}));
  await writeFile(join(root,'.env'),'private-do-not-touch');
  const sha='a'.repeat(40), treeSha='b'.repeat(40);
  const files = { 'package.json':'{"type":"module"}', 'package-lock.json':'{}', 'src/main.js':'console.log("test")', 'test/smoke.test.js':'import test from "node:test"; test("smoke",()=>{});' };
  const entries=Object.entries(files).map(([path, content])=>({path,type:'blob',mode:'100644',sha:gitBlobHash(Buffer.from(content)),size:content.length}));
  entries.push({path:'.env', type:'blob',mode:'100644',sha:'c'.repeat(40)});
  const calls=[];
  const fetcher=async (url, options)=>{
    assert.equal(options.redirect,'error'); assert.equal(options.headers.Authorization,'Bearer test-token');
    if(url.includes('/git/trees/')) return Response.json({tree:entries});
    const entry=entries.find(e=>url.endsWith(e.sha));
    return Response.json({encoding:'base64',content:Buffer.from(files[entry.path]).toString('base64')});
  };
  const dest=await stageRelease(root,{sha,commit:{tree:{sha:treeSha}}},'test-token',fetcher,async(cmd,args,cwd)=>{
    calls.push([cmd,args]); assert.ok(cwd.endsWith('.staging')); assert.equal(await readFile(join(root,'.env'),'utf8'),'private-do-not-touch');
  });
  assert.equal(await readFile(join(dest,'src/main.js'),'utf8'),files['src/main.js']);
  assert.equal(await readFile(join(dest,'.ready'),'utf8'),sha);
  assert.equal(calls[0][0],'npm');
  assert.ok(calls.some(([,args])=>args.includes('--test')));
  await assert.rejects(readFile(join(dest,'.env')));
  assert.equal(await readFile(join(root,'.env'),'utf8'),'private-do-not-touch');
});

test('corrupt GitHub blob never reaches installation', async t=>{
  const root=await mkdtemp(join(tmpdir(),'jumia-updater-'));t.after(()=>rm(root,{recursive:true,force:true}));
  const paths=['package.json','package-lock.json','src/main.js'];let installs=0;
  const fetcher=async url=>Response.json(url.includes('/git/trees/')?{tree:paths.map(path=>({path,type:'blob',mode:'100644',sha:'c'.repeat(40),size:1}))}:{encoding:'base64',content:Buffer.from('altered').toString('base64')});
  await assert.rejects(stageRelease(root,{sha:'a'.repeat(40),commit:{tree:{sha:'b'.repeat(40)}}},'token',fetcher,async()=>{installs++;}),/integrity/);
  assert.equal(installs,0);
});

test('GitHub credentials never go to arbitrary endpoints or redirect destinations',async()=>{
  await assert.rejects(github('https://evil.invalid','token',()=>{throw Error('should not call');}),/Invalid update endpoint/);
  await assert.rejects(github('/commits/main','token',async()=>new Response('',{status:401})),/HTTP 401/);
});


test('failing release verification never publishes a ready release', async t => {
  const root=await mkdtemp(join(tmpdir(),'jumia-failed-tests-'));t.after(()=>rm(root,{recursive:true,force:true}));
  const files={'package.json':'{"type":"module"}','package-lock.json':'{}','src/main.js':'','test/broken.test.js':'throw Error("broken")'};
  const entries=Object.entries(files).map(([path,content])=>({path,type:'blob',mode:'100644',sha:gitBlobHash(Buffer.from(content)),size:content.length}));
  const fetcher=async url=>{
    if(url.includes('/git/trees/'))return Response.json({tree:entries});
    const entry=entries.find(e=>url.endsWith(e.sha));return Response.json({encoding:'base64',content:Buffer.from(files[entry.path]).toString('base64')});
  };
  await assert.rejects(stageRelease(root,{sha:'a'.repeat(40),commit:{tree:{sha:'b'.repeat(40)}}},'token',fetcher,async(cmd,args)=>{if(args.includes('--test'))throw Error('verification failed');}),/verification failed/);
  await assert.rejects(readFile(join(root,'.updates','a'.repeat(40),'.ready')));
});

test('release compatibility rejects unknown readers and unsafe schema rollback',async()=>{
  const {compatibleRelease}=await import('../auto-update.mjs');
  assert.equal(compatibleRelease(undefined,2),false);
  assert.equal(compatibleRelease({releaseProtocol:1,readSchemas:[1]},2),false);
  assert.equal(compatibleRelease({releaseProtocol:1,readSchemas:[1,2]},2),true);
  assert.equal(compatibleRelease({releaseProtocol:2,readSchemas:[2]},2),false);
});

test('candidate readiness requires a healthy response from the exact candidate release',async()=>{
  const {candidateReady}=await import('../auto-update.mjs');
  assert.equal(await candidateReady('http://localhost/readyz','new',async()=>Response.json({ok:true,release:'old'})),false);
  assert.equal(await candidateReady('http://localhost/readyz','new',async()=>Response.json({ok:false,release:'new'})),false);
  assert.equal(await candidateReady('http://localhost/readyz','new',async()=>Response.json({ok:true,release:'new'})),true);
  assert.equal(await candidateReady('http://localhost/readyz','new',async()=>{throw Error('offline');}),false);
});
