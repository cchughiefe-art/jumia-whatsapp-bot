import {randomBytes} from 'node:crypto';
const roles={viewer:'View only',packing:'Packing and Ready to Ship'};
const home=[{text:'🏠 Dashboard',callback_data:'tools:home'}];
export class StaffManager {
  constructor(tools){this.tools=tools;this.links=new Map();}
  button(user,label,kind,value={}){
    for(const [id,entry]of this.links)if(entry.expires<=Date.now())this.links.delete(id);
    while(this.links.size>=2000)this.links.delete(this.links.keys().next().value);
    const id=randomBytes(12).toString('hex');this.links.set(id,{user,kind,value,expires:Date.now()+600000});
    return [{text:label.slice(0,60),callback_data:'tools:staffAdmin:'+id}];
  }
  async owned(user){return (await this.tools.shops(user)).filter(shop=>shop.owner===user);}
  name(id){const profile=this.tools.store.get('vendorProgress:'+id);return [profile?.firstName,profile?.lastName].filter(Boolean).join(' ')||id;}
  async overview(user,chat,page=0){
    const shops=await this.owned(user);if(!shops.length)throw Error('Only shop owners can manage staff.');
    const ids=[...new Set(shops.flatMap(shop=>Object.keys(shop.staff||{})))].sort();
    page=Math.min(page,Math.max(0,Math.floor((ids.length-1)/8)));const people=ids.slice(page*8,page*8+8);
    return this.tools.reply(chat,'👥 Staff management\n'+ids.length+' staff across '+shops.length+' owned shops\n\nView only: browse assigned shops, orders and labels.\nPacking: also pack and set orders Ready to Ship in assigned shops.\nBilling, credentials and product changes stay owner-only.\n\nChoose a person to change their shops or role. New staff join using a single-use invitation.',[
      this.button(user,'➕ Invite staff to selected shops','new'),...people.map(id=>this.button(user,this.name(id)+' · '+shops.filter(s=>s.staff?.[id]).length+' shops','person',{id})),
      ...(page?[this.button(user,'Previous staff','list',{page:page-1})]:[]),...(ids.length>(page+1)*8?[this.button(user,'Next staff','list',{page:page+1})]:[]),
      this.button(user,'📨 Pending invitations','invites'),[{text:'⬅️ Settings',callback_data:'tools:settings'}],home]);
  }
  async person(user,chat,id){
    const shops=(await this.owned(user)).filter(shop=>roles[shop.staff?.[id]]);if(!shops.length)throw Error('This staff member no longer has access to your shops.');
    return this.tools.reply(chat,'Staff: '+this.name(id)+'\nTelegram ID: '+id+'\n\nAssigned shops\n'+shops.map(s=>s.name+' · '+roles[s.staff[id]]).join('\n'),[
      this.button(user,'Assign shops / change role','edit',{id}),this.button(user,'Remove from all my shops','remove',{id}),this.button(user,'⬅️ Back to staff','list'),home]);
  }
  async draft(user,id,remove=false){
    const shops=await this.owned(user);if(!shops.length||id===user)throw Error('Choose staff for shops you own.');
    const assigned=shops.filter(shop=>roles[shop.staff?.[id]]);
    if(id&&!assigned.length)throw Error('This staff member no longer has access to your shops.');
    return {id,selected:remove?[]:assigned.map(shop=>shop.id),role:assigned.length&&assigned.every(s=>s.staff[id]==='packing')?'packing':'viewer',
      expected:Object.fromEntries(shops.map(s=>[s.id,s.staff?.[id]||null])),page:0};
  }
  async select(user,chat,draft){
    const shops=await this.owned(user),page=Math.min(draft.page,Math.max(0,Math.floor((shops.length-1)/8)));
    return this.tools.reply(chat,(draft.id?'Assign shops to '+this.name(draft.id):'Invite new staff')+'\n\nSelected: '+draft.selected.length+' shops\nRole: '+roles[draft.role]+'\n'+(draft.id?'This replaces their assignments within your shops only.':'They get access only after accepting the invitation.')+'\n\nTap shops to select or deselect. Review before saving.',[
      ...shops.slice(page*8,page*8+8).map(shop=>this.button(user,(draft.selected.includes(shop.id)?'✓ ':'○ ')+shop.name,'toggle',{draft,shopId:shop.id})),
      ...(page?[this.button(user,'Previous shops','page',{draft,page:page-1})]:[]),...(shops.length>(page+1)*8?[this.button(user,'Next shops','page',{draft,page:page+1})]:[]),
      this.button(user,'Select all my shops','all',{draft}),this.button(user,'Clear selection','clear',{draft}),
      ...Object.entries(roles).map(([role,label])=>this.button(user,(draft.role===role?'✓ ':'')+label,'role',{draft,role})),
      this.button(user,'Review assignments','review',{draft}),this.button(user,'⬅️ Back to staff','list'),home]);
  }
  validate(user,draft){
    if(!roles[draft.role]||draft.id===user)throw Error('Invalid staff role or account.');
    const ids=[...new Set(draft.selected)];if(!draft.id&&!ids.length)throw Error('Select at least one shop for the invitation.');
    const shops=Object.keys(draft.expected).map(id=>this.tools.store.get('sellerShop:'+id));
    if(shops.some(s=>!s||s.owner!==user)||(ids.some(id=>!Object.hasOwn(draft.expected,id))))throw Error('Shop ownership changed. Open Staff management again.');
    if(draft.id&&shops.some(s=>(s.staff?.[draft.id]||null)!==draft.expected[s.id]))throw Error('Staff access changed since this screen opened. Review the latest assignments again.');
    for(const shop of shops.filter(s=>ids.includes(s.id))){const error=this.tools.staffError(user,shop,draft.id);if(error)throw Error(error);}
    return {shops,selected:shops.filter(s=>ids.includes(s.id))};
  }
  async review(user,chat,draft){
    const {shops,selected}=this.validate(user,draft),removed=draft.id?shops.filter(s=>s.staff?.[draft.id]&&!draft.selected.includes(s.id)):[];
    return this.tools.reply(chat,'Review staff access\n'+(draft.id?'Staff: '+this.name(draft.id)+' · '+draft.id:'New staff invitation')+'\nRole on selected shops: '+roles[draft.role]+'\n\n'+(selected.length?'Assign:\n'+selected.map(s=>s.name).join('\n'):'No shops selected.')+(removed.length?'\n\nRemove access:\n'+removed.map(s=>s.name).join('\n'):'')+'\n\n'+(draft.id?'Changes apply only to shops you own.':'Invitation expires in 15 minutes and can be accepted once.'),[
      this.button(user,draft.id?'Confirm staff assignments':'Create invitation','confirm',{draft}),this.button(user,'⬅️ Back to selection','select',{draft}),home]);
  }
  async save(user,chat,draft){
    let selected;
    this.tools.store.transaction(()=>{
      const checked=this.validate(user,draft);selected=checked.selected;
      if(!draft.id)return;
      for(const shop of checked.shops){
        const staff={...shop.staff};if(draft.selected.includes(shop.id))staff[draft.id]=draft.role;else delete staff[draft.id];
        this.tools.store.set('sellerShop:'+shop.id,{...shop,staff});
      }
      const scope=new Set(checked.shops.map(s=>'sellerShop:'+s.id));
      this.tools.store.set('sellerMembership:'+draft.id,[...new Set([...(this.tools.store.get('sellerMembership:'+draft.id)||[]).filter(k=>!scope.has(k)),...selected.map(s=>'sellerShop:'+s.id)])]);
      const allowed=new Set(selected.map(s=>s.id));this.tools.store.set('labelSheet:'+draft.id,(this.tools.store.get('labelSheet:'+draft.id)||[]).filter(label=>!scope.has('sellerShop:'+label.shopId)||allowed.has(label.shopId)));
      this.tools.record(user,undefined,'Staff assignments updated',draft.id+' · '+draft.role+' · '+selected.map(s=>s.id).join(','));
    });
    if(!draft.id)return this.tools.invite(user,chat,{shopIds:selected.map(s=>s.id),role:draft.role});
    return this.tools.reply(chat,'Staff assignments saved for '+this.name(draft.id)+'.\n'+selected.length+' of your shops assigned. Removed shops are no longer available to this staff member.',[this.button(user,'⬅️ Staff management','list'),home]);
  }
  async invites(user,chat,page=0){
    if(!(await this.owned(user)).length)throw Error('Only shop owners can manage invitations.');
    const rows=this.tools.store.db.prepare("SELECT k FROM kv WHERE k LIKE 'staffInvite:%'").all().map(({k})=>({key:k,...this.tools.store.get(k)})).filter(x=>x.owner===user&&x.expires>Date.now());
    page=Math.min(page,Math.max(0,Math.floor((rows.length-1)/8)));
    return this.tools.reply(chat,'Pending staff invitations\n'+rows.length+' invitations · expire after 15 minutes.\nChoose one to cancel it before it is accepted.',[
      ...rows.slice(page*8,page*8+8).map(x=>this.button(user,roles[x.role]+' · '+(x.shopIds?.length||1)+' shops · Cancel','cancelInvite',{key:x.key})),
      ...(page?[this.button(user,'Previous','invites',{page:page-1})]:[]),...(rows.length>(page+1)*8?[this.button(user,'Next','invites',{page:page+1})]:[]),this.button(user,'⬅️ Back to staff','list'),home]);
  }
  async handle(user,chat,key){
    if(String(chat)!==String(user))throw Error('Use staff management in your private bot chat.');
    if(!key)return this.overview(user,chat);
    const link=this.links.get(key);if(!link||link.user!==user||link.expires<=Date.now())throw Error('This staff screen expired. Open Settings → Staff access again.');
    const {kind,value}=link;
    if(kind==='list')return this.overview(user,chat,value.page||0);
    if(kind==='person')return this.person(user,chat,value.id);
    if(kind==='invites')return this.invites(user,chat,value.page||0);
    if(kind==='cancelInvite'){
      const invite=this.tools.store.get(value.key);if(invite?.owner!==user)throw Error('This invitation is no longer available.');
      this.tools.store.remove(value.key);this.links.delete(key);return this.invites(user,chat);
    }
    if(kind==='new'||kind==='edit'||kind==='remove'){const draft=await this.draft(user,value.id,kind==='remove');return kind==='remove'?this.review(user,chat,draft):this.select(user,chat,draft);}
    const draft={...value.draft,selected:[...value.draft.selected]};
    if(kind==='confirm'){this.links.delete(key);return this.save(user,chat,draft);}
    if(kind==='review')return this.review(user,chat,draft);
    if(kind==='toggle')draft.selected=draft.selected.includes(value.shopId)?draft.selected.filter(id=>id!==value.shopId):[...draft.selected,value.shopId];
    if(kind==='page')draft.page=value.page;
    if(kind==='all')draft.selected=(await this.owned(user)).map(s=>s.id);
    if(kind==='clear')draft.selected=[];
    if(kind==='role')draft.role=value.role;
    return this.select(user,chat,draft);
  }
}
