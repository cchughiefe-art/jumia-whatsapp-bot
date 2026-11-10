import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,rm,readFile,readdir,stat} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {Readable} from 'node:stream';
import {createHash} from 'node:crypto';
import {apkRequest,apkDocument,isApkSender,saveApk} from '../src/apk-download.js';
import {readFileSync} from 'node:fs';
import vm from 'node:vm';
const payload=Buffer.from('504b030461626364','hex');
const doc={fileName:'../../file.signed.apk',fileLength:payload.length,directPath:'/test',fileSha256:createHash('sha256').update(payload).digest()};
test('APK request requires explicit command on the document or quoted document',()=>{
 assert.equal(apkRequest({documentMessage:doc}),undefined);
 assert.equal(apkRequest({documentMessage:{...doc,caption:'!j save_apk'}}).document.fileName,doc.fileName);
 assert.equal(apkRequest({extendedTextMessage:{text:'!j save_apk',contextInfo:{quotedMessage:{documentWithCaptionMessage:{message:{documentMessage:doc}}}}}}).document.fileName,doc.fileName);
 assert.equal(apkRequest({conversation:'!j save_apk'}).document,undefined);
});
test('APK is streamed to a private sanitized file with checksum; incomplete and corrupt downloads leave no partials',async t=>{
 const dir=await mkdtemp(join(tmpdir(),'owner-apk-'));t.after(()=>rm(dir,{recursive:true,force:true}));
 const download=async()=>Readable.from([payload.subarray(0,2),payload.subarray(2)]);
 const result=await saveApk(doc,dir,download);assert.deepEqual(await readFile(result.path),payload);assert.equal(result.sha256,doc.fileSha256.toString('hex'));assert.ok(!result.filename.includes('/'));
 assert.equal((await stat(result.path)).mode&0o777,0o600);
 await assert.rejects(saveApk({...doc,fileLength:99},dir,download),/incomplete/);
 await assert.rejects(saveApk({...doc,fileSha256:Buffer.alloc(32)},dir,download),/checksum/);
 await assert.rejects(saveApk({...doc,fileName:'script.sh'},dir,download),/APK/);
 await assert.rejects(saveApk({...doc,fileLength:121*1024*1024},dir,download),/120 MiB/);
 await assert.rejects(saveApk({...doc,url:'https://attacker.invalid/file'},dir,download),/WhatsApp/);
 await assert.rejects(saveApk({...doc,directPath:'@attacker.invalid'},dir,download),/WhatsApp media path/);
 assert.deepEqual(await readdir(dir),[result.filename]);
});

 test('direct APK reception is limited to an armed sender, blocks groups and outgoing messages, and expires',()=>{
 const pending={phone:'918100528500',expires:Date.now()+60000};
 const message={key:{remoteJid:'918100528500@s.whatsapp.net',fromMe:false}};
 assert.equal(isApkSender(message,pending),true);
 assert.equal(isApkSender({key:{remoteJid:'other@s.whatsapp.net'}},pending),false);
 assert.equal(isApkSender({key:{remoteJid:'group@g.us',remoteJidAlt:message.key.remoteJid}},pending),false);
 assert.equal(isApkSender({key:{...message.key,fromMe:true}},pending),false);
 assert.equal(isApkSender(message,{...pending,expires:Date.now()-1}),false);
 assert.equal(isApkSender({key:{remoteJid:'123@lid',remoteJidAlt:message.key.remoteJid}},pending),true);
 });

test('WhatsApp receiver accepts one direct APK after owner authorization and replies only to owner',async()=>{
 const listeners={},values=new Map(),seen=new Set(),replies=[],received=[];
 const source=readFileSync(new URL('../src/whatsapp.js',import.meta.url),'utf8').replace(/^import .*;\n/gm,'').replaceAll('export ','');
 const {WhatsApp}=vm.runInNewContext(source+'\n({WhatsApp})',{
  console:{log(){},error(){}},makeWASocket:()=>({ev:{on:(event,fn)=>listeners[event]=fn}}),
  pino:()=>({}),Browsers:{ubuntu:()=>[]},jidNormalizedUser:jid=>jid,
  apkRequest,apkDocument,isApkSender,saveApk,resolve:join,process,Date,Buffer,setTimeout,clearTimeout
 });
 const store={get:key=>values.get(key),set:(key,value)=>values.set(key,value),remove:key=>values.delete(key),acceptMessage:key=>{if(seen.has(key))return false;seen.add(key);return true;}};
 const owner='2348012345678@s.whatsapp.net',sender='918100528500@s.whatsapp.net';
 const wa=new WhatsApp({ownerPhone:'2348012345678'},store,async()=>assert.fail('attachment entered ordinary command handling'));
 wa.auth=()=>({state:{creds:{registered:true}},save(){}});
 wa.send=async(text,jid)=>replies.push({text,jid});wa.receiveApk=async(document,jid=owner)=>received.push({document,jid});await wa.connect();
 const emit=async(jid,id,message)=>{listeners['messages.upsert']({type:'notify',messages:[{key:{remoteJid:jid,id,fromMe:false},message}]});await wa.serial;};
 await emit(sender,'unauthorized',{conversation:'!j receive_apk 918100528500'});assert.equal(values.has('ownerApkInbox'),false);
 await emit(sender,'before',{documentMessage:doc});assert.equal(received.length,0);
 await emit(owner,'arm',{conversation:'!j receive_apk 918100528500'});assert.equal(values.get('ownerApkInbox').phone,'918100528500');
 await emit('999999999999@s.whatsapp.net','wrong',{documentMessage:doc});assert.equal(received.length,0);
 await emit(sender,'pdf',{documentMessage:{...doc,fileName:'label.pdf'}});assert.ok(values.has('ownerApkInbox'));
 await emit(sender,'file',{documentMessage:doc});assert.equal(received.length,1);assert.equal(received[0].jid,owner);assert.equal(values.has('ownerApkInbox'),false);
 await emit(sender,'file',{documentMessage:doc});await emit(sender,'second',{documentMessage:doc});assert.equal(received.length,1);
 await emit(owner,'again',{conversation:'!j receive_apk 918100528500'});await emit(owner,'off',{conversation:'!j receive_apk off'});assert.equal(values.has('ownerApkInbox'),false);
 assert.ok(replies.every(reply=>reply.jid===owner));
});
