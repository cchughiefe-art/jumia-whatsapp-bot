import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import { createServer } from 'node:net';
import { DatabaseSync } from 'node:sqlite';

test('full application starts, serves candidate readiness, persists a dashboard reply and shuts down cleanly', {timeout:15000}, async t=>{
  const dir=await mkdtemp(join(tmpdir(),'saas-startup-'));
  const probe=createServer();await new Promise(resolve=>probe.listen(0,'127.0.0.1',resolve));
  const port=probe.address().port;await new Promise(resolve=>probe.close(resolve));
  const preload=join(dir,'preload.mjs');
  await writeFile(preload,`
    import {WhatsApp} from ${JSON.stringify(new URL('../src/whatsapp.js',import.meta.url).href)};
    WhatsApp.prototype.connect=async function(){this.online=true;};
    WhatsApp.prototype.stop=function(){this.online=false;};
    WhatsApp.prototype.send=async()=>{};
    let started=false;
    globalThis.fetch=async(url,options={})=>{
      const path=new URL(url).pathname;
      if(path.endsWith('/getUpdates')){
        await new Promise(resolve=>setTimeout(resolve,20));
        const result=started?[]:[{update_id:1,message:{message_id:1,from:{id:100},chat:{id:100,type:'private'},text:'/start'}}];started=true;
        return Response.json({ok:true,result});
      }
      if(String(url).startsWith('https://api.telegram.org/'))return Response.json({ok:true,result:true});
      if(path==='/token')return Response.json({access_token:'fake-access',refresh_token:'fake-refresh',expires_in:3600});
      if(path==='/shops')return Response.json({shops:[{id:'11111111-1111-1111-1111-111111111111',name:'Shop A'}]});
      if(path==='/orders')return Response.json({orders:[]});
      throw Error('Unexpected external call in startup test');
    };
  `);
  const child=spawn(process.execPath,['--import',preload,'src/main.js'],{cwd:process.cwd(),env:{PATH:process.env.PATH,HOME:dir,OWNER_PHONE:'2348000000000',DATA_DIR:join(dir,'data'),DATA_KEY:randomBytes(32).toString('base64'),JUMIA_CLIENT_ID:'fake-client',JUMIA_REFRESH_TOKEN:'fake-refresh',TELEGRAM_BOT_TOKEN:'fake',TELEGRAM_OWNER_ID:'100',PORT:String(port),APP_RELEASE_SHA:'smoke-test'},stdio:['ignore','pipe','pipe']});
  let output='';child.stdout.on('data',chunk=>output+=chunk);child.stderr.on('data',chunk=>output+=chunk);
  t.after(async()=>{if(child.exitCode===null)child.kill('SIGKILL');await rm(dir,{recursive:true,force:true});});
  let ready;
  for(let attempt=0;attempt<150;attempt++){
    try{const response=await fetch('http://127.0.0.1:'+port+'/readyz');if(response.ok){ready=await response.json();break;}}catch{}
    if(child.exitCode!==null)break;
    await new Promise(resolve=>setTimeout(resolve,30));
  }
  assert.equal(ready?.release,'smoke-test',output);
  await new Promise(resolve=>setTimeout(resolve,100));
  const database=new DatabaseSync(join(dir,'data','bot.db'),{readOnly:true});
  try{assert.equal(database.prepare('PRAGMA user_version').get().user_version,2);for(let attempt=0;attempt<150&&database.prepare('SELECT state FROM telegram_jobs WHERE id=1').get()?.state!=='done';attempt++)await new Promise(resolve=>setTimeout(resolve,30));assert.equal(database.prepare('SELECT state FROM telegram_jobs WHERE id=1').get()?.state,'done');assert.equal(database.prepare('SELECT COUNT(*) n FROM telegram_replies').get().n,0);}finally{database.close();}
  const exit=new Promise(resolve=>child.once('exit',code=>resolve(code)));child.kill('SIGTERM');assert.equal(await exit,0,output);
});
