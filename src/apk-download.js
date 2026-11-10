import {mkdir,open,rename,unlink,readdir,stat} from 'node:fs/promises';
import {resolve,join,basename} from 'node:path';
import {createHash,randomBytes,timingSafeEqual} from 'node:crypto';
import {downloadContentFromMessage} from '@whiskeysockets/baileys';
const maximum=120*1024*1024;
function unwrap(message){for(let i=0;i<4;i++)message=message?.ephemeralMessage?.message||message?.documentWithCaptionMessage?.message||message;return message;}
export const apkDocument=message=>unwrap(message)?.documentMessage;
export function isApkSender(message,pending,now=Date.now()){
  const remote=message?.key?.remoteJid||'';
  if(!pending||pending.expires<=now||message?.key?.fromMe||remote.endsWith('@g.us')||remote==='status@broadcast'||remote.endsWith('@newsletter'))return false;
  return [remote,message.key.remoteJidAlt].some(jid=>jid===pending.phone+'@s.whatsapp.net');
}
export function apkRequest(message){
  const body=unwrap(message),text=body?.conversation||body?.extendedTextMessage?.text||body?.documentMessage?.caption||'';
  if(text.trim()!=='!j save_apk')return;
  const quoted=unwrap(body?.extendedTextMessage?.contextInfo?.quotedMessage);
  return {document:body?.documentMessage||quoted?.documentMessage};
}
export async function saveApk(document,directory,download=downloadContentFromMessage){
  if(!document||!String(document.fileName||'').toLowerCase().endsWith('.apk'))throw Error('Forward the APK as a document, then reply to that file with !j save_apk.');
  const length=Number(document.fileLength?.toString?.()||document.fileLength||0);
  if(!Number.isFinite(length)||length<0||length>maximum)throw Error('APK must be no larger than 120 MiB.');
  if(document.directPath&&(!document.directPath.startsWith('/')||document.directPath.startsWith('//')||/[\\\r\n]/.test(document.directPath)))throw Error('WhatsApp media path is invalid. Forward the file again.');
  if(document.url){const url=new URL(document.url);if(url.protocol!=='https:'||url.username||url.password||!/(^|\.)whatsapp\.net$/.test(url.hostname))throw Error('APK must come from a WhatsApp document attachment.');}
  if(!document.url&&!document.directPath)throw Error('WhatsApp media reference is missing. Forward the file again.');
  const dir=resolve(directory);await mkdir(dir,{recursive:true,mode:0o700});
  let used=0;for(const name of await readdir(dir)){const entry=await stat(join(dir,name));if(entry.isFile())used+=entry.size;}
  if(used+(length||maximum)>300*1024*1024)throw Error('Download folder is full. Download and remove old files from the server first.');
  const original=basename(String(document.fileName).replaceAll('\\','/')).replace(/[^A-Za-z0-9._-]/g,'_').slice(-140);
  const filename=randomBytes(8).toString('hex')+'-'+original,path=join(dir,filename),partial=path+'.part';
  const file=await open(partial,'wx',0o600),hash=createHash('sha256');let size=0,header=Buffer.alloc(0);
  try{
    const signal=AbortSignal.timeout(180000),stream=await download(document,'document',{options:{signal}});
    for await(const chunk of stream){
      if(signal.aborted)throw Error('APK download timed out. Forward it again to retry.');
      const bytes=Buffer.from(chunk);size+=bytes.length;if(size>maximum)throw Error('APK exceeds 120 MiB.');
      if(used+size>300*1024*1024)throw Error('Download folder is full. Download and remove old files from the server first.');
      if(header.length<4)header=Buffer.concat([header,bytes.subarray(0,4-header.length)]);
      hash.update(bytes);await file.writeFile(bytes);
    }
    if(size<4||header.toString('hex')!=='504b0304')throw Error('Attachment does not have an APK/ZIP file header.');
    if(length&&size!==length)throw Error('APK download was incomplete. Forward the file again.');
    const sha256=hash.digest(),expected=document.fileSha256&&Buffer.from(document.fileSha256);
    if(expected&&(expected.length!==sha256.length||!timingSafeEqual(expected,sha256)))throw Error('APK checksum did not match WhatsApp. Nothing was saved.');
    await file.sync();await file.close();await rename(partial,path);
    return {filename,path,size,sha256:sha256.toString('hex')};
  }catch(error){await file.close().catch(()=>{});await unlink(partial).catch(()=>{});throw error;}
}
