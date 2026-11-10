import {apkRequest,apkDocument,isApkSender,saveApk} from './apk-download.js';
import {resolve} from 'node:path';
import makeWASocket, { initAuthCreds, BufferJSON, proto, Browsers, DisconnectReason, jidNormalizedUser } from '@whiskeysockets/baileys';
import pino from 'pino';
import qrTerminal from 'qrcode-terminal';

const filteredConsoles = new WeakSet();
export function redactSignalSessionLogs(target = console) {
  if (filteredConsoles.has(target)) return;
  filteredConsoles.add(target);
  for (const method of ['log', 'info', 'warn', 'error', 'debug']) {
    if (typeof target[method] !== 'function') continue;
    const original = target[method].bind(target);
    target[method] = (...args) => {
      // libsignal bypasses Baileys' configured logger and passes SessionEntry
      // directly to the global console, including private ratchet keys.
      const sessionLog = typeof args[0] === 'string' && /^(Closing session:|Opening session:|Removing old closed session:|Session already closed)/.test(args[0]);
      original(...args.map((value, index) => (sessionLog && index > 0) ||
        (value && typeof value === 'object' && ['currentRatchet', 'privKey', 'rootKey'].some(key => key in value))
        ? '[WhatsApp session details redacted]' : value));
    };
  }
}

export function isOwnerMessage(m, config) {
  const remote = m.key.remoteJid || '';
  if (remote.endsWith('@g.us') || remote === 'status@broadcast' || remote.endsWith('@newsletter')) return false;
  const allowed = new Set([config.ownerPhone + '@s.whatsapp.net', ...(config.ownerLid ? [config.ownerLid + '@lid'] : [])]);
  // remoteJidAlt is the protocol-supplied PN alternate, not a display name.
  return [remote, m.key.remoteJidAlt].filter(Boolean).some(jid => allowed.has(jidNormalizedUser(jid)));
}
export function messageText(m) {
  let body = m.message;
  for (let i = 0; i < 4; i++) body = body?.ephemeralMessage?.message || body?.viewOnceMessage?.message || body;
  return body?.conversation || body?.extendedTextMessage?.text || '';
}
export class WhatsApp {
  constructor(config, store, handle) { redactSignalSessionLogs(); Object.assign(this, { config, store, handle }); this.online = false; this.closed = false; this.backoff = 1000; this.serial = Promise.resolve(); }
  auth() {
    const read = key => { const value = this.store.get('wa:' + key); return value ? JSON.parse(value, BufferJSON.reviver) : undefined; };
    const write = (key, value) => this.store.set('wa:' + key, JSON.stringify(value, BufferJSON.replacer));
    const creds = read('creds') || initAuthCreds();
    return { state: { creds, keys: {
      get: async (type, ids) => Object.fromEntries(ids.map(id => {
        let value = read(type + ':' + id);
        if (type === 'app-state-sync-key' && value) value = proto.Message.AppStateSyncKeyData.fromObject(value);
        return [id, value];
      })),
      set: async data => this.store.transaction(() => { for (const [type, entries] of Object.entries(data)) for (const [id, value] of Object.entries(entries)) value ? write(type + ':' + id, value) : this.store.remove('wa:' + type + ':' + id); })
    } }, save: () => write('creds', creds) };
  }
  async connect() {
    if (this.closed) return;
    const auth = this.auth();
    // Suppress raw protocol logs: they can contain phone numbers and keys.
    const sock = makeWASocket({ auth: auth.state, connectTimeoutMs:20000, defaultQueryTimeoutMs:20000, logger: pino({ level: 'silent' }), browser: Browsers.ubuntu('Chrome'), markOnlineOnConnect: false, syncFullHistory: false, getMessage: async () => undefined });
    this.sock = sock; let pairingRequested = false;
    sock.ev.on('creds.update', auth.save);
    sock.ev.on('connection.update', async update => {
      if (this.sock !== sock || this.closed) return;
      try {
        if (update.qr && !auth.state.creds.registered) {
          if (this.config.pairingPhone && !pairingRequested) {
            pairingRequested = true;
            const code = await sock.requestPairingCode(this.config.pairingPhone);
            console.log('WhatsApp pairing code (local setup only):', code);
          } else if (!this.config.pairingPhone) qrTerminal.generate(update.qr, { small: true });
        }
        if (update.connection === 'open') { this.online = true; this.backoff = 1000; console.log('WhatsApp connected'); }
        if (update.connection === 'close') {
          this.online = false;
          const status = update.lastDisconnect?.error?.output?.statusCode;
          if (status === DisconnectReason.loggedOut) { console.error('WhatsApp logged out. Stop bot, back up data, and run npm run reset-wa to relink.'); this.closed = true; return; }
          const delay = this.backoff; this.backoff = Math.min(60000, this.backoff * 2);
          this.reconnect = setTimeout(() => this.connect().catch(() => { console.error('WhatsApp reconnect failed; exiting for service restart'); process.exit(1); }), delay);
        }
      } catch { console.error('WhatsApp pairing/connection failed; restart to retry'); }
    });
    sock.ev.on('messages.upsert', event => {
      if (event.type !== 'notify' || this.closed) return;
      for (const m of event.messages || []) {
        const textInput=messageText(m),arm=textInput.trim().match(/^!j receive_apk(?:\s+([1-9]\d{7,14}|off))?$/);
        if(arm&&isOwnerMessage(m,this.config)&&m.key.id){
          const key=(m.key.remoteJid||'')+':'+m.key.id;
          this.serial=this.serial.catch(()=>{}).then(async()=>{
            if(!this.store.acceptMessage(key))return;
            if(!arm[1])return this.send('Send !j receive_apk INTERNATIONAL_NUMBER to accept one APK from that person for 15 minutes. Use !j receive_apk off to cancel.',m.key.remoteJid);
            if(arm[1]==='off'){this.store.remove('ownerApkInbox');return this.send('APK receiver cancelled.',m.key.remoteJid);}
            this.store.set('ownerApkInbox',{phone:arm[1],expires:Date.now()+900000});
            await this.send('Ready for one APK from '+arm[1]+' for 15 minutes. Ask that person to send the APK document directly to this alert number. It will be saved privately on your server, without installation.',m.key.remoteJid);
          }).catch(()=>console.error('Owner APK receiver setup failed'));continue;
        }
        const incoming=apkDocument(m.message),pending=this.store.get('ownerApkInbox');
        if(incoming&&isApkSender(m,pending)&&m.key.id){
          this.serial=this.serial.catch(()=>{}).then(async()=>{
            if(!isApkSender(m,this.store.get('ownerApkInbox')))return;
            if(!String(incoming.fileName||'').toLowerCase().endsWith('.apk'))return;
            if(!this.store.acceptMessage((m.key.remoteJid||'')+':'+m.key.id))return;
            this.store.remove('ownerApkInbox');await this.receiveApk(incoming);
          }).catch(()=>console.error('Incoming APK save failed'));continue;
        }
        const apk=apkRequest(m.message);
        if(apk&&isOwnerMessage(m,this.config)&&m.key.id){
          const key=(m.key.remoteJid||'')+':'+m.key.id;
          this.serial=this.serial.catch(()=>{}).then(async()=>{if(this.store.acceptMessage(key))await this.receiveApk(apk.document,m.key.remoteJid);}).catch(()=>console.error('Owner APK download reply failed'));
          continue;
        }
        if(apk||arm)continue;
        const text = messageText(m);
        if (!text.startsWith('!j ') && text !== '!j') continue;
        if (!isOwnerMessage(m, this.config) || !m.key.id) continue;
        const key = (m.key.remoteJid || '') + ':' + m.key.id;
        this.serial = this.serial.catch(() => {}).then(async () => {
          if (!this.store.acceptMessage(key)) return;
          try { const reply = await this.handle(this.config.ownerPhone, text); if (reply) await this.send(reply, m.key.remoteJid); }
          catch (e) { await this.send('Command failed: ' + String(e.message).slice(0, 1000), m.key.remoteJid); }
        }).catch(() => console.error('WhatsApp command reply failed'));
      }
    });
  }
  async receiveApk(document,jid=this.config.ownerPhone+'@s.whatsapp.net') {
    try {
      if(!document)throw Error('Forward the APK as a document, then reply to that file with !j save_apk.');
      await this.send('Downloading APK to the private server folder. It will not be installed or run.',jid);
      const result=await saveApk(document,resolve(process.env.DATA_DIR||'./data','downloads'));
      await this.send('APK saved: '+result.filename+'\nSize: '+(result.size/1024/1024).toFixed(2)+' MiB\nSHA-256: '+result.sha256+'\n\nServer file: '+result.path+'\nOpen Nervox Files → data → downloads to download it. File contents have not been checked for safety.',jid);
    } catch(error) {
      const hint=/^(APK |Download folder|Attachment |WhatsApp media|Forward the APK)/.test(error.message||'')?String(error.message).slice(0,200)+'\n':'';
      await this.send(hint+'APK download failed. To receive a fresh file directly from the sender, send !j receive_apk INTERNATIONAL_NUMBER, then ask them to resend the APK document to this alert number. Maximum 120 MiB.',jid);
    }
  }
  async sendPhoto(url, caption, jid = this.config.ownerPhone + '@s.whatsapp.net') {
    if (!this.online || !this.sock) throw new Error('WhatsApp is offline');
    const response = await fetch(url, { redirect: 'error', signal: AbortSignal.timeout(8000) });
    if (!response.ok || !/^image\/(jpeg|png|webp)(?:;|$)/i.test(response.headers.get('content-type') || '')) {
      throw new Error('Invalid product image response');
    }
    const chunks = [];
    let size = 0;
    for await (const chunk of response.body) {
      size += chunk.length;
      if (size > 5_000_000) throw new Error('Product image is too large');
      chunks.push(chunk);
    }
    await this.sock.sendMessage(jid, {
      image: Buffer.concat(chunks, size), caption
    });
  }
  async sendDocument(pdf, fileName, caption, jid) {
    if (!this.online || !this.sock) throw new Error('WhatsApp is offline; document remains queued');
    if (!Buffer.isBuffer(pdf) || pdf.length > 20_000_000 || pdf.subarray(0,5).toString() !== '%PDF-') throw new Error('Invalid PDF shipping label');
    if (!/^\d{8,16}@s\.whatsapp\.net$/.test(jid || '')) throw new Error('A verified WhatsApp destination is required');
    await this.sock.sendMessage(jid, {document:pdf,mimetype:'application/pdf',fileName,caption});
  }
  async send(text, jid = this.config.ownerPhone + '@s.whatsapp.net') {
    if (!this.online || !this.sock) throw new Error('WhatsApp is offline; notification remains queued');
    const s = String(text);
    for (let i = 0; i < s.length; i += 3500) await this.sock.sendMessage(jid, { text: s.slice(i, i + 3500) });
  }
  stop() { this.closed = true; this.online = false; clearTimeout(this.reconnect); this.sock?.end(new Error('Service stopped')); }
}


