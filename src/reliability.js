import {createHash} from 'node:crypto';

export function serviceHealth({store,operations,supervisor,wa,monitor,telegramEnabled,initialized,stopped,pollSeconds=30,backupInterval=21600000,started=Date.now(),now=Date.now()}) {
  const issues=[],add=(code,count=1)=>issues.push({code,count});
  const warm=now-started<120000;
  const tasks=supervisor.snapshot();
  const stalled=Object.values(tasks).filter(t=>t.stalled).length;
  if(stalled)add('SERVICE_STALLED',stalled);
  const tg=operations.signals.get('telegram');
  if(telegramEnabled&&(!tg?.lastSuccess||now-tg.lastSuccess>90000||tg.failures)&&!warm)add('TELEGRAM_POLL_UNHEALTHY');
  if(!wa.online&&!warm)add('WHATSAPP_OFFLINE');
  if((!monitor.health.lastSuccess||now-Date.parse(monitor.health.lastSuccess)>Math.max(pollSeconds*4000,180000)||monitor.health.lastError)&&!warm)add('OWNER_SCAN_UNHEALTHY');
  const tenants=[];
  for(const {k} of store.db.prepare("SELECT k FROM kv WHERE k LIKE 'sellerShop:%'").all()){
    const shop=store.get(k);if(!shop?.owner||!(store.get('sellerMembership:'+shop.owner)||[]).includes(k))continue;
    const scan=store.get('sellerOrderScan:'+shop.id)||{};
    const unhealthy=Boolean(scan.failures)||(!warm&&(!scan.lastSuccess||now-scan.lastSuccess>Math.max(180000,pollSeconds*4000)));
    tenants.push({shopId:shop.id,lastSuccess:scan.lastSuccess||null,failures:scan.failures||0,code:scan.code||null,healthy:!unhealthy});
  }
  const bad=tenants.filter(t=>!t.healthy).length;if(bad)add('SELLER_SCAN_UNHEALTHY',bad);
  const replies=Object.fromEntries(store.db.prepare('SELECT state,COUNT(*) n FROM telegram_replies GROUP BY state').all().map(r=>[r.state,r.n]));
  const notifications=store.notificationStats(),backlog=store.operationalBacklog();
  if(replies.dead)add('TELEGRAM_DELIVERY_DEAD',replies.dead);
  if(notifications.dead)add('WHATSAPP_DELIVERY_DEAD',notifications.dead);
  if(backlog.replies.oldestSeconds>=300)add('TELEGRAM_BACKLOG_STALE',backlog.replies.count);
  if(backlog.notices.oldestSeconds>=900)add('WHATSAPP_BACKLOG_STALE',backlog.notices.count);
  if(backlog.unconfirmedWrites)add('WRITES_REQUIRE_REVIEW',backlog.unconfirmedWrites);
  const backup=store.get('operations:lastBackup'),remote=store.get('operations:remoteBackup');
  if(!warm&&(!backup?.verified||now-backup.at>backupInterval+7200000))add('LOCAL_BACKUP_STALE');
  if(!warm&&(!remote?.verified||now-remote.at>backupInterval+7200000))add('OFFHOST_BACKUP_UNVERIFIED');
  const storage=store.get('operations:storage');if(storage?.pressure)add(storage.critical?'DISK_CRITICAL':'DISK_PRESSURE');
  return {live:!stopped&&!stalled,ready:!stopped&&initialized&&!stalled,healthy:!stopped&&initialized&&!issues.length,
    issues,tenants,replies,notifications,backlog,backup,remoteBackup:remote||null,tasks};
}

// Durable incidents use both existing owner channels; no credential/error bodies.
export class OwnerIncidents {
  constructor(store,{sendTelegram,sendWhatsApp,now=Date.now,graceMs=60000,reminderMs=21600000}={}){Object.assign(this,{store,sendTelegram,sendWhatsApp,now,graceMs,reminderMs});}
  async tick(issues) {
    const now=this.now(),active=new Map(issues.map(i=>[i.code,i]));
    for(const issue of issues){const k='ownerIncident:'+issue.code,prior=this.store.get(k);
      if(!prior||prior.resolved)this.store.set(k,{code:issue.code,count:issue.count||1,since:now,channels:{},revision:createHash('sha256').update(issue.code+':'+now).digest('hex').slice(0,12)});
    }
    let sent=0;
    for(const {k} of this.store.db.prepare("SELECT k FROM kv WHERE k LIKE 'ownerIncident:%'").all()){
      let row=this.store.get(k);const issue=active.get(row.code),resolved=!issue;
      if(resolved&&!row.resolved){row={...row,resolved:now};this.store.set(k,row);}
      if(!resolved&&(now-row.since<this.graceMs&&!/DELIVERY_DEAD|DISK_CRITICAL/.test(row.code)))continue;
      for(const channel of ['Telegram','WhatsApp']){
        if(sent>=4)return;
        const state=row.channels[channel]||{};
        if(resolved&&!state.incidentAt)continue;
        if(resolved&&state.recoveryAt)continue;
        if(!resolved&&state.incidentAt&&now-state.incidentAt<this.reminderMs)continue;
        if(state.retryAt>now)continue;
        const text=(resolved?'✅ Bot service recovered':'⚠️ Bot service needs attention')+'\n'+row.code+
          (!resolved?'\nAffected: '+(issue.count||1):'')+'\nIncident: '+row.revision+
          (resolved?'\nThe check is healthy again.':'\nOpen the server console or Connections. Unconfirmed Jumia writes must be checked before retrying.');
        try{await (channel==='Telegram'?this.sendTelegram:this.sendWhatsApp)(text);row.channels[channel]={...state,...(resolved?{recoveryAt:now}:{incidentAt:now}),retryAt:0};}
        catch{const attempts=(state.attempts||0)+1;row.channels[channel]={...state,attempts,retryAt:now+Math.min(900000,30000*2**Math.min(attempts-1,5))};}
        this.store.set(k,row);sent++;
      }
    }
  }
}
