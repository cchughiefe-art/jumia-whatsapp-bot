// Only Telegram-supplied profile fields and named milestones are retained here.
// Never store message text, deep-link tokens, credentials, phone numbers or OTPs.
const prefix = 'vendorProgress:';
const stages = {
  welcome: ['Welcome screen', 'Choose Connect my shop or try the demo.'],
  demo: ['Trying the demo', 'Connect a Jumia shop when ready.'],
  credentials: ['Waiting for Jumia credentials', 'Send Client ID and Refresh Token in the private bot chat.'],
  verifying: ['Verifying Jumia connection', 'Wait for the shop list or retry Connect if interrupted.'],
  shops: ['Waiting for shop selection', 'Choose and confirm a shop from the verified list.'],
  connected: ['Jumia connected', 'Link WhatsApp in Settings to receive alerts there.']
};
const issues = {
  expired: 'Jumia setup expired; start Connect again.',
  format: 'Credential format was not accepted.',
  deletion: 'Credential message could not be deleted; seller must remove it and rotate the token.',
  verification: 'Jumia connection could not be verified; check credentials or API availability.',
  no_shops: 'Jumia returned no authorized shops.',
  ownership: 'Selected shop already belongs to another bot account.',
  limit: 'Shop connection is blocked by the account plan.',
  selection: 'Shop selection was invalid or expired.',
  invalid: 'WhatsApp number format was not accepted.',
  incorrect: 'WhatsApp verification code was not accepted.',
  whatsapp_expired: 'WhatsApp verification expired or reached its attempt limit.',
  offline: 'WhatsApp sending connection is offline.',
  cooldown: 'Waiting before requesting another WhatsApp code.',
  'send-failed': 'WhatsApp verification code could not be sent.'
};
const clean = value => typeof value === 'string' ? value.replace(/[\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069]/g, '').slice(0,100) : '';
const button = (text, action) => [{text, callback_data:'tools:vendors:'+action}];
const date = value => value ? new Date(value).toLocaleString('en-GB',{timeZone:'Africa/Lagos'})+' WAT' : 'Not recorded before tracking began';
const age = (value, now) => !value ? 'unknown' : now-value<60000 ? 'under a minute' : now-value<3600000 ? Math.floor((now-value)/60000)+' minutes' : now-value<86400000 ? Math.floor((now-value)/3600000)+' hours' : Math.floor((now-value)/86400000)+' days';

export class VendorProgress {
  constructor(store, owner, {now=()=>Date.now()}={}) {Object.assign(this,{store,owner,now});}
  observe(from, {started=false,demo=false,whatsappStep}={}) {
    const user=String(from?.id);
    if(!/^[1-9]\d{0,15}$/.test(user)||from.is_bot||user===this.owner)return;
    const previous=this.store.get(prefix+user),now=this.now();
    this.store.set(prefix+user,{...previous,user,firstSeen:previous?.firstSeen||now,lastSeen:now,
      firstName:clean(from.first_name),lastName:clean(from.last_name),
      username:/^[A-Za-z0-9_]{1,32}$/.test(from.username||'')?from.username:'',language:clean(from.language_code).slice(0,16),
      stage:previous?.stage||'welcome',startedAt:previous?.startedAt||(started?now:undefined)});
    if(demo&&!this.owned(user).length)this.mark(user,'demo');
    if(['number','code'].includes(whatsappStep)){const value=this.store.get(prefix+user);this.store.set(prefix+user,{...value,whatsappStep,whatsappIssue:undefined});}
  }
  mark(user, stage, issue, expires) {
    if(user===this.owner||!stages[stage])return;
    const prior=this.store.get(prefix+user);if(!prior)return;
    const at=this.now(),safeIssue=issues[issue]?issue:undefined;
    const changed=prior.stage!==stage||prior.issue!==safeIssue;
    this.store.set(prefix+user,{...prior,stage,issue:safeIssue,stageAt:changed?at:prior.stageAt||at,expires,
      history:changed?[...(prior.history||[]),{stage,issue:safeIssue,at}].slice(-20):prior.history||[]});
  }
  whatsapp(user,status) {
    const prior=this.store.get(prefix+user);if(!prior)return;
    const issue=status==='expired'?'whatsapp_expired':issues[status]?status:undefined;
    this.store.set(prefix+user,{...prior,whatsappIssue:issue,whatsappStep:['sent','existing','incorrect','expired'].includes(status)?'code':['verified'].includes(status)?undefined:prior.whatsappStep});
  }
  owned(user) {
    return (this.store.get('sellerMembership:'+user)||[]).map(key=>this.store.get(key)).filter(shop=>shop?.owner===user);
  }
  state(record) {
    const memberships=(this.store.get('sellerMembership:'+record.user)||[]).map(key=>this.store.get(key)).filter(Boolean);
    const shops=this.owned(record.user),setting=this.store.get('sellerAlert:account:'+record.user),now=this.now();
    if(!shops.length&&memberships.some(shop=>['viewer','packing'].includes(shop.staff?.[record.user])))return {label:'Staff dashboard connected',next:'Use the staff dashboard; shop setup is managed by its owner.',shops:[],linked:false,attention:false};
    let stage=record.stage||'welcome',issue=issues[record.issue],label,next;
    if(shops.length&&!['credentials','verifying','shops'].includes(stage))stage='connected';
    if(!shops.length&&stage==='connected'){label='Shop disconnected';next='Reconnect Jumia if the seller wants to continue.';}
    else [label,next]=stages[stage]||stages.welcome;
    if(['credentials','verifying','shops'].includes(stage)&&record.expires<=now)issue=issues.expired;
    const linked=Boolean(setting?.jid)||shops.some(shop=>Boolean(this.store.get('sellerAlert:'+shop.id)?.jid));
    if(stage==='connected'&&shops.length){
      if(linked){label='Ready · Jumia + WhatsApp connected';next='Setup complete. Order alerts run by default.';}
      else if(record.whatsappStep==='number'){label='Waiting for WhatsApp number';next='Enter the WhatsApp number with country code in the bot.';}
      else if(setting?.challenge){label='Waiting for WhatsApp verification';next='Enter the WhatsApp code in the bot.';
        if(setting.challenge.expires<=now||setting.challenge.attempts>=5)issue=issues.whatsapp_expired;}
      else {label='Jumia connected · WhatsApp not linked';next='Settings → WhatsApp alerts → enter number and verify.';}
      issue=issues[record.whatsappIssue]||issue;
    }
    const waiting=(['credentials','verifying','shops'].includes(stage)||!shops.length||!linked)&&now-(record.lastSeen||record.stageAt||now)>=30*60000;
    return {label,next,issue,shops,linked,attention:Boolean(issue)||waiting,waiting};
  }
  records() {
    const records=new Map(this.store.db.prepare("SELECT k FROM kv WHERE k LIKE 'vendorProgress:%'").all().map(({k})=>{const value=this.store.get(k);return [value.user,value];}));
    // Existing accounts have no invented name or past onboarding timeline.
    for(const {k} of this.store.db.prepare("SELECT k FROM kv WHERE k LIKE 'sellerMembership:%'").all()){
      const user=k.slice('sellerMembership:'.length);if(user!==this.owner&&!records.has(user)&&(this.store.get(k)||[]).length)records.set(user,{user,stage:'connected'});
    }
    return [...records.values()].sort((a,b)=>(b.lastSeen||0)-(a.lastSeen||0)||a.user.localeCompare(b.user));
  }
  async handle(user,chat,action,reply) {
    if(user!==this.owner||String(chat)!==this.owner)return reply(chat,'Only the bot owner can view vendor onboarding.',[[{text:'🏠 Dashboard',callback_data:'tools:home'}]]);
    const detail=/^user:([1-9]\d{0,15}):(all|attention):(\d{1,6})$/.exec(action||'');
    const list=/^(all|attention):(\d{1,6})$/.exec(action||'');
    const filter=detail?.[2]||list?.[1]||'all',offset=Number(detail?.[3]||list?.[2]||0),now=this.now(),all=this.records();
    const back=button('⬅️ Back to vendors',filter+':'+offset),admin=[{text:'⬅️ Platform administration',callback_data:'tools:admin'}];
    if(detail){
      const record=all.find(entry=>entry.user===detail[1]);if(!record)return reply(chat,'This vendor record is no longer available.',[back,admin]);
      const status=this.state(record),name=[record.firstName,record.lastName].filter(Boolean).join(' ')||'Name not recorded yet';
      const history=(record.history||[]).slice(-8).map(event=>date(event.at)+' · '+stages[event.stage]?.[0]+(issues[event.issue]?' · '+issues[event.issue]:'')).join('\n');
      return reply(chat,'Vendor onboarding\n\nName: '+name+'\nUsername: '+(record.username?'@'+record.username:'Not provided')+'\nTelegram ID: '+record.user+'\nLanguage: '+(record.language||'Not provided')+
        '\nFirst interaction: '+date(record.firstSeen)+'\nLast bot activity: '+date(record.lastSeen)+'\nInactive for: '+age(record.lastSeen,now)+'\n\nCurrent step: '+status.label+
        (status.issue?'\nIssue: '+status.issue:'')+'\nNext: '+status.next+'\n\nOwned shops: '+status.shops.length+(status.shops.length?'\n'+status.shops.map(shop=>clean(shop.name)+' · '+shop.id).join('\n'):'')+
        '\nWhatsApp: '+(status.linked?'Linked':'Not linked')+(history?'\n\nRecent setup milestones\n'+history:'\n\nHistorical setup steps were not recorded.')+
        '\n\nTelegram does not provide phone numbers, email addresses or link-open activity. Inactivity is time since the last bot interaction, not proof they are stuck.',
        [button('🔄 Refresh','user:'+record.user+':'+filter+':'+offset),back,admin]);
    }
    const needs=all.filter(record=>this.state(record).attention),filtered=filter==='attention'?needs:all;
    const page=Math.min(offset,Math.max(0,Math.floor((filtered.length-1)/8)*8)),rows=filtered.slice(page,page+8);
    const text=rows.map(record=>{const state=this.state(record);return ([record.firstName,record.lastName].filter(Boolean).join(' ')||record.user)+(record.username?' · @'+record.username:'')+'\n'+state.label+(state.issue?' · '+state.issue:'')+'\nLast activity: '+(record.lastSeen?age(record.lastSeen,now)+' ago':'Not recorded yet');}).join('\n\n');
    return reply(chat,'👥 Vendor onboarding\n'+all.length+' accounts · '+needs.length+' may need help\n'+(filter==='attention'?'Needs attention':'All accounts')+' · Page '+(page/8+1)+'\n\n'+(text||'No accounts in this view.')+
      '\n\nTracking begins when someone presses Start or interacts, not when they only open the link. “May need help” means a setup issue or 30 minutes of inactivity before Jumia/WhatsApp setup is complete. Existing accounts appear with available connection data.',[
      ...rows.map(record=>button(((record.firstName||record.username||record.user)+' · View details').slice(0,60),'user:'+record.user+':'+filter+':'+page)),
      ...(page?[button('Previous',filter+':'+Math.max(0,page-8))]:[]),...(page+8<filtered.length?[button('Next',filter+':'+(page+8))]:[]),
      button(filter==='all'?'⚠️ Needs attention':'All accounts',filter==='all'?'attention:0':'all:0'),button('🔄 Refresh',filter+':'+page),admin]);
  }
}
