import { randomBytes } from 'node:crypto';

export class TelegramPanels {
  constructor({access=()=>'',now=()=>Date.now(),capacity=1000,ttl=600000}={}) {
    Object.assign(this,{access,now,capacity,ttl});this.pages=new Map();
  }
  prepare(user,text,keyboard) {
    user=String(user);
    if(text.length<=4096)return {text,keyboard};
    for(const [id,page]of this.pages)if(page.expires<=this.now())this.pages.delete(id);
    while(this.pages.size>=this.capacity)this.pages.delete(this.pages.keys().next().value);
    const characters=Array.from(text),parts=[];
    for(let i=0;i<characters.length;i+=1800)parts.push(characters.slice(i,i+1800).join(''));
    const id=randomBytes(12).toString('hex');
    const page={user,parts,keyboard,access:this.access(user),expires:this.now()+this.ttl};
    this.pages.set(id,page);return this.render(id,page,0);
  }
  render(id,page,index) {
    const controls=[];
    if(index>0)controls.push({text:'Previous text',callback_data:'panel:page:'+id+':'+(index-1)});
    if(index<page.parts.length-1)controls.push({text:'Next text',callback_data:'panel:page:'+id+':'+(index+1)});
    const navigation=page.keyboard.map(row=>row.filter(button=>/Back/.test(button.text)||['home:menu','tools:home'].includes(button.callback_data))).filter(row=>row.length);
    return {text:'Page '+(index+1)+'/'+page.parts.length+'\n\n'+page.parts[index],keyboard:[
      ...(controls.length?[controls]:[]),...(index===page.parts.length-1?page.keyboard:navigation.length?navigation:[[{text:'🏠 Dashboard',callback_data:'home:menu'}]])]};
  }
  page(user,action) {
    const match=/^panel:page:([a-f0-9]{24}):(\d{1,5})$/.exec(action),page=match&&this.pages.get(match[1]);
    const index=match&&Number(match[2]);
    if(!page||page.user!==String(user)||page.expires<=this.now()||page.access!==this.access(String(user))||index>=page.parts.length)
      throw Error('This screen expired or shop access changed. Open Dashboard again.');
    return this.render(match[1],page,index);
  }
}

export function editFailure(description) {
  const text=String(description||'').toLowerCase();
  if(text.includes('message is not modified'))return 'unchanged';
  if(/message to edit not found|message can.t be edited|message_id_invalid|message identifier is not specified|there is no text in the message to edit/.test(text))return 'unavailable';
  return undefined;
}
