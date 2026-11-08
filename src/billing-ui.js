import { bundles, freeTrialOrders } from './billing.js';
const row=(text,action)=>[{text,callback_data:'tools:'+action}];
const home=row('🏠 Dashboard','home');
export class BillingUI {
  constructor(tools){this.t=tools;this.b=tools.billing;}
  async page(user,chat){
    const shops=await this.t.shops(user);
    if(shops.length&&!shops.some(s=>s.owner===user))return this.t.reply(chat,'Billing belongs to the shop owner. Your staff access does not require separate order credits.',[home]);
    const a=this.b.startTrial(user),w=this.b.balance(user),trial=this.b.trial(user),invoices=this.b.invoices(user);
    const trialText=a.mode==='credits'?(trial.granted?'Free trial: '+trial.available+' of '+trial.granted+' free order alerts remaining\nTrial alerts used: '+trial.used+'\nTrial alerts reserved: '+trial.held:trial.eligible?'Connect an eligible Jumia shop to activate '+freeTrialOrders+' free order alerts.':a.trial?'The one-time free trial has already been claimed.':'Standard order-credit account.')+'\nNo automatic payment. Cancellation updates are free.\n\n':'';
    return this.t.reply(chat,'💳 Order credits\n\n'+trialText+(a.mode==='free'?'Your existing free access is preserved. No order charges apply.':'Available: '+w.available+' orders\nReserved for pending alerts: '+w.held+'\nUsed: '+w.used+' orders')+
      '\n\nNGN 20 for 1 order\nNGN 500 for 30 orders · save NGN 100\nNGN 1,000 for 60 orders · save NGN 200\nManual bank transfer only. Credits are added after the owner confirms receipt.\n\nOne credit covers a new unique order across both channels, retries and later status updates. Old imports are not charged. Reserved credits are not completed charges.\n\n'+
      (invoices.length?'Recent invoices\n'+invoices.slice(0,5).map(i=>i.id.slice(0,8)+' · NGN '+i.amount+' · '+i.credits+' orders · '+i.state).join('\n'):'No invoices yet.'),[
      ...(a.mode==='credits'&&this.t.store.get('billingSettings')?.enabled?Object.entries(bundles).map(([key,b])=>this.t.choice(user,'billingBuy',key,'NGN '+b.amount+' · '+b.credits+' order'+(b.credits===1?'':'s'))):[]),
      ...(!shops.length?[row('Connect my shop','connect'),row('Try the free demo','demo')]:[]),
      ...invoices.slice(0,5).map(i=>this.t.choice(user,'billingInvoice',i.id,'Invoice '+i.id.slice(0,8)+' · '+i.state)),
      row('Order credit usage','billingUsage:0'),row('Invoice and receipt history','billingHistory:0'),...(user===this.t.owner?[row('Billing administration','billingAdmin')]:[]),row('Payment help','support'),home]);
  }
  async usage(user,chat,offset=0){
    const rows=this.b.usage(user,offset),labels={reserved:'Reserved · awaiting acceptance',charged:'1 credit used',released:'Reservation released · no charge'};
    return this.t.reply(chat,'Order credit usage\n\n'+(rows.length?rows.slice(0,10).map(r=>'Order '+r.orderNumber+'\n'+labels[r.state]+'\n'+new Date(r.created).toLocaleString('en-GB',{timeZone:'Africa/Lagos'})+' WAT').join('\n\n'):'No metered orders on this page.'),[
      ...(offset?[row('Previous','billingUsage:'+Math.max(0,offset-10))]:[]),...(rows.length>10?[row('Next','billingUsage:'+(offset+10))]:[]),row('My billing','billing'),home]);
  }
  async history(user,chat,offset=0,admin=false){
    const rows=this.b.invoices(user,admin,offset,admin);
    return this.t.reply(chat,(admin?'Confirmed payment receipts':'My invoices and receipts')+'\n\n'+(rows.length?rows.slice(0,10).map(i=>i.id.slice(0,8)+' · NGN '+i.amount+' · '+i.credits+' orders · '+i.state).join('\n'):'No records on this page.'),[
      ...rows.slice(0,10).map(i=>this.t.choice(user,admin?'billingReview':'billingInvoice',i.id,'Open '+i.id.slice(0,8))),
      ...(offset?[row('Previous',(admin?'billingReceipts:':'billingHistory:')+Math.max(0,offset-10))]:[]),
      ...(rows.length>10?[row('Next',(admin?'billingReceipts:':'billingHistory:')+(offset+10))]:[]),row('My billing','billing'),home]);
  }
  async invoice(user,chat,id,admin=false){
    const i=this.b.invoice(id,user,admin),time=at=>new Date(at).toLocaleString('en-GB',{timeZone:'Africa/Lagos'})+' WAT';
    return this.t.reply(chat,'Invoice '+i.id+'\nStatus: '+i.state+'\nNGN '+i.amount+' · '+i.credits+' order credits\n'+
      (i.state==='paid'?'Payment confirmed: '+time(i.paidAt):'Bank: '+i.bank.bank+'\nAccount: '+i.bank.number+'\nName: '+i.bank.name+'\nQuote valid until: '+time(i.expires))+
      (admin?'\nSeller: '+i.user:'')+(i.reference?'\n'+(i.state==='paid'?'Submitted reference: ':'Unverified payment claim: ')+i.reference:'')+
      '\n\n'+(i.state==='review'?'Awaiting actual bank-receipt verification. Do not pay twice.':i.state==='unpaid'?'Transfer only the invoice amount. Reporting a reference does not confirm receipt.':i.state==='paid'?'This receipt has credited your balance.':'This invoice is closed. Contact support about any unresolved payment.'),[
      ...(!admin&&i.state==='unpaid'?[this.t.choice(user,'billingReport',id,'I have paid · submit reference'),this.t.choice(user,'billingCancel',id,'Cancel unpaid invoice')]:[]),
      ...(admin&&i.state==='review'?[this.t.choice(user,'billingVerify',id,'Verify received payment'),this.t.choice(user,'billingReject',id,'Reject unconfirmed payment')]:[]),
      row('My billing','billing'),...(admin?[row('Billing administration','billingAdmin')]:[]),home]);
  }
  async admin(user,chat){
    if(user!==this.t.owner)throw Error('Only the bot owner can open billing administration.');
    const s=this.t.store.get('billingSettings')||{},reviews=this.b.invoices(user,true);
    const paid=this.t.store.db.prepare("SELECT body FROM billing_invoices WHERE state='paid'").all().reduce((n,r)=>n+JSON.parse(this.t.store.unseal(r.body)).amount,0);
    return this.t.reply(chat,'Billing administration\nFree trial: '+freeTrialOrders+' order alerts per new vendor\nNGN 20 per order · NGN 500 for 30 orders · NGN 1,000 for 60 orders\nAutomatic checkout: off\nNew-seller credits billing: '+(s.enabled?'enabled':'not enabled')+
      '\nExisting free accounts stay free.\n\n'+(s.number?'Receiving account\n'+s.bank+'\n'+s.number+'\n'+s.name:'Receiving bank details are not configured. New charges cannot be enabled yet.')+
      '\n\nConfirmed payments: NGN '+paid+'\nPayments awaiting review: '+this.t.store.db.prepare("SELECT COUNT(*) n FROM billing_invoices WHERE state='review'").get().n+
      '\nConfirm actual money received before approving. One bank reference can credit only one invoice.',[
      row('Set receiving bank details','billingBank'),
      ...(!s.enabled&&s.number?[this.t.choice(user,'billingEnable',{},'Review enabling new-seller billing')]:[]),
      ...reviews.map(i=>this.t.choice(user,'billingReview',i.id,'Review NGN '+i.amount+' · '+i.id.slice(0,8))),row('Confirmed payment receipts','billingReceipts:0'),row('Refresh','billingAdmin'),home]);
  }
  async handle(user,chat,input,action){
    const flow=this.t.flows.get(user),isAction=action.startsWith('tools:billing'),isCommand=/^\/billing(?:_bank)?(?:\s|$)/.test(input);
    const isFlow=!action&&!input.startsWith('/')&&flow?.kind.startsWith('billing');
    if(!isAction&&!isCommand&&!isFlow)return false;
    const reply=(text,buttons=[row('My billing','billing'),home])=>this.t.reply(chat,text,buttons);
    if(isFlow){
      if(flow.expires<=Date.now()){this.t.flows.delete(user);throw Error('This payment form expired. Open Billing again.');}
      if(flow.kind==='billingBank'){
        this.b.saveBank(user,input);this.t.flows.delete(user);await this.admin(user,chat);
      }else if(flow.kind==='billingReport'){
        this.b.report(user,flow.id,input.trim());this.t.flows.delete(user);await this.invoice(user,chat,flow.id);
      }else if(flow.kind==='billingVerify'){
        const i=this.b.invoice(flow.id,user,true),[amount,reference,...extra]=input.trim().split(/\s+/);
        if(extra.length||amount!==String(i.amount)||!reference)throw Error('Send the exact received NGN amount and actual bank reference, separated by a space.');
        this.t.flows.delete(user);
        await reply('Confirm receipt of NGN '+i.amount+' from seller '+i.user+'\nActual bank reference: '+reference+'\nThis adds '+i.credits+' order credits. Confirm only after checking your bank statement.',[this.t.choice(user,'billingApprove',{id:flow.id,amount,reference},'Confirm money received'),row('Billing administration','billingAdmin'),home]);
      }
      return true;
    }
    if(isCommand){
      if(input.startsWith('/billing_bank')){
        if(user!==this.t.owner)throw Error('Only the bot owner can set receiving bank details.');
        const value=input.replace(/^\/billing_bank\s*/,'');
        if(value){this.b.saveBank(user,value);this.t.flows.delete(user);await this.admin(user,chat);}
        else {this.t.flows.set(user,{kind:'billingBank',expires:Date.now()+600000});await reply('Send the bank name, 10-digit account number and account name in one message.\nExample: BANK NAME 0123456789 ACCOUNT NAME\nYou can also separate the three details with |. These details will be shown to paying sellers.',[row('Billing administration','billingAdmin'),home]);}
      }
      else await this.page(user,chat);
      return true;
    }
    const [,op,key]=action.split(':');
    if(op==='billing')await this.page(user,chat);
    else if(op==='billingUsage')await this.usage(user,chat,/^\d{1,5}$/.test(key||'')?Number(key):0);
    else if(op==='billingHistory'||op==='billingReceipts')await this.history(user,chat,/^\d{1,5}$/.test(key||'')?Number(key):0,op==='billingReceipts');
    else if(op==='billingAdmin')await this.admin(user,chat);
    else if(op==='billingBank'){
      if(user!==this.t.owner)throw Error('Only the bot owner can set receiving bank details.');
      this.t.flows.set(user,{kind:'billingBank',expires:Date.now()+600000});
      await reply('Send the bank name, 10-digit account number and account name in one message.\nExample: BANK NAME 0123456789 ACCOUNT NAME\nYou can also separate the three details with |.\n\nThese details will be shown to paying sellers. Never send a PIN, password, BVN, card details or OTP.',[row('Billing administration','billingAdmin'),home]);
    }else{
      const link=this.t.links.get(key);
      if(!link||link.user!==user||link.kind!==op||link.expires<=Date.now())throw Error('Billing button expired. Open Billing again.');
      const v=link.value;
      if(op==='billingBuy'){const i=this.b.create(user,v);await this.invoice(user,chat,i.id);}
      else if(op==='billingInvoice')await this.invoice(user,chat,v);
      else if(op==='billingReview')await this.invoice(user,chat,v,true);
      else if(op==='billingReport'){
        const i=this.b.invoice(v,user);if(i.state!=='unpaid')throw Error('This invoice is no longer awaiting a reference.');
        this.t.flows.set(user,{kind:'billingReport',id:v,expires:Date.now()+600000});await reply('Send the bank transfer reference. This submits a claim for manual review. Credits are not added yet. Never send bank login details or an OTP.');
      }else if(op==='billingVerify'){
        const i=this.b.invoice(v,user,true);if(i.state!=='review')throw Error('Payment is not awaiting review.');
        this.t.flows.set(user,{kind:'billingVerify',id:v,expires:Date.now()+600000});await reply('Check your bank statement for NGN '+i.amount+'. Then send:\nRECEIVED_NGN BANK_TRANSACTION_REFERENCE\n\nDo not approve using the seller’s claim alone.',[row('Billing administration','billingAdmin'),home]);
      }else if(op==='billingApprove'){
        const result=this.b.approve(user,v.id,v.reference,v.amount);await reply(result.replayed?'Already paid. No extra credits added.':'Payment confirmed. '+result.invoice.credits+' order credits added.',[row('Billing administration','billingAdmin'),home]);
      }else if(op==='billingCancel'){this.b.cancel(user,v);await this.page(user,chat);}
      else if(op==='billingReject'){
        this.b.invoice(v,user,true);await reply('Reject this unconfirmed payment claim? No credits will be added. Resolve any actual payment before asking the seller to pay again.',[this.t.choice(user,'billingRejectConfirm',v,'Confirm rejection'),home]);
      }else if(op==='billingRejectConfirm'){this.b.reject(user,v);await this.admin(user,chat);}
      else if(op==='billingEnable'){
        if(user!==this.t.owner)throw Error('Only the bot owner can enable billing.');
        await reply('Enable order credits for NEW sellers?\nNGN 20 = 1 order; NGN 500 = 30 orders; NGN 1,000 = 60 orders. Existing free accounts remain free. New order alerts wait when credits run out; order-management tools remain available. Manual payments only.',[this.t.choice(user,'billingEnableConfirm',{},'Enable for new sellers'),home]);
      }else if(op==='billingEnableConfirm'){this.b.enable(user);await this.admin(user,chat);}
      else throw Error('Unknown billing action.');
    }
    return true;
  }
}
