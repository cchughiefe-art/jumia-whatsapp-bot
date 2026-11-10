import {createCipheriv,createDecipheriv,randomBytes,createHash} from 'node:crypto';
import {gzipSync,gunzipSync} from 'node:zlib';
import {readFile,writeFile,mkdtemp,rm,chmod} from 'node:fs/promises';
import {join,resolve} from 'node:path';
import {Store} from './store.js';
const magic=Buffer.from('JVRB1'),max=32*1024*1024;
const tables=['kv','notifications','telegram_jobs','telegram_replies','write_operations','alert_deliveries','billing_invoices','billing_order_usage'];
export const recoveryHash=bytes=>createHash('sha256').update(bytes).digest('hex');
export async function buildRecoveryBundle(snapshot,key,envPath,release='local') {
  const db=await readFile(snapshot);if(db.length>max)throw Error('Recovery bundle needs a larger configured off-host destination');
  let env;try{env=await readFile(envPath,'utf8');}catch(e){if(e.code!=='ENOENT')throw e;env=Object.entries(process.env).filter(([k])=>/^(DATA_KEY|OWNER_|PAIRING_|TELEGRAM_|JUMIA_|GITHUB_UPDATE_|POLL_|PORT$|HEALTH_|BACKUP_|AUTO_UPDATE_)/.test(k)).map(([k,v])=>k+'='+JSON.stringify(v)).join('\n');}
  const iv=randomBytes(12),cipher=createCipheriv('aes-256-gcm',key,iv);
  const plain=gzipSync(Buffer.from(JSON.stringify({format:1,release,createdAt:Date.now(),env,database:db.toString('base64')})));
  return Buffer.concat([magic,iv,cipher.update(plain),cipher.final(),cipher.getAuthTag()]);
}
export async function restoreRecoveryBundle(bytes,key,parent) {
  if(bytes.length<34||!bytes.subarray(0,5).equals(magic))throw Error('Invalid recovery bundle');
  const decipher=createDecipheriv('aes-256-gcm',key,bytes.subarray(5,17));decipher.setAuthTag(bytes.subarray(-16));
  const zipped=Buffer.concat([decipher.update(bytes.subarray(17,-16)),decipher.final()]);
  const data=JSON.parse(gunzipSync(zipped,{maxOutputLength:max*2}).toString());
  if(data.format!==1||typeof data.env!=='string'||typeof data.database!=='string')throw Error('Unsupported recovery format');
  const dir=await mkdtemp(join(parent,'restore-drill-'));let check;
  try{
    const configured=data.env.replace(/^DATA_DIR\s*=.*$/gm,'');
    await chmod(dir,0o700);await writeFile(join(dir,'.env'),configured+'\nDATA_DIR='+JSON.stringify(resolve(dir))+'\n',{mode:0o600});await writeFile(join(dir,'bot.db'),Buffer.from(data.database,'base64'),{mode:0o600});
    check=new Store(dir,key.toString('base64'),{snapshot:true});
    if(check.db.prepare('PRAGMA integrity_check').get().integrity_check!=='ok')throw Error('Restore integrity check failed');
    for(const {k} of check.db.prepare('SELECT k FROM kv').iterate())check.get(k);
    for(const t of tables.filter(t=>t!=='kv')){const col=t==='notifications'?'payload':'body';for(const row of check.db.prepare('SELECT '+col+' FROM '+t).iterate())JSON.parse(check.unseal(row[col]));}
    for(const row of check.db.prepare('SELECT id,text FROM outbox').iterate())check.decodeNotice(row);
    if(!check.verifyAudit())throw Error('Restore audit verification failed');
    const counts=Object.fromEntries(tables.map(t=>[t,check.db.prepare('SELECT COUNT(*) n FROM '+t).get().n]));
    check.db.exec('DELETE FROM lease; DELETE FROM actions;');check.close();check=undefined;
    return {directory:dir,counts,release:data.release,verified:true};
  }catch(e){check?.close();await rm(dir,{recursive:true,force:true});throw e;}
}
export async function sendRecoveryToTelegram(bytes,telegram,token,owner,fetcher=fetch) {
  if(bytes.length>19*1024*1024)throw Error('Encrypted backup exceeds Telegram verification download limit');
  const form=new FormData();form.set('chat_id',owner);form.set('caption','Encrypted Jumiabot recovery backup. Requires your original recovery key, kept separately. Contains the database, WhatsApp session and startup configuration.');form.set('document',new Blob([bytes],{type:'application/octet-stream'}),'jumia-'+Date.now()+'.recovery.enc');
  const sent=await telegram('sendDocument',form),fileId=sent?.document?.file_id;if(typeof fileId!=='string')throw Error('Backup upload receipt missing');
  const file=await telegram('getFile',{file_id:fileId});
  if(!/^documents\/[A-Za-z0-9_.\/-]+$/.test(file?.file_path||'')||file.file_path.includes('..'))throw Error('Invalid backup download receipt');
  const response=await fetcher('https://api.telegram.org/file/bot'+token+'/'+file.file_path,{redirect:'error',signal:AbortSignal.timeout(60000)});
  if(!response.ok)throw Error('Backup receipt download failed');let length=0;const chunks=[];
  for await(const chunk of response.body){length+=chunk.length;if(length>19*1024*1024)throw Error('Backup download too large');chunks.push(chunk);}
  const returned=Buffer.concat(chunks);if(recoveryHash(returned)!==recoveryHash(bytes))throw Error('Backup readback hash mismatch');
  return {provider:'telegram',fileId,sha256:recoveryHash(bytes),bytes:bytes.length,uploaded:true,verified:true};
}
