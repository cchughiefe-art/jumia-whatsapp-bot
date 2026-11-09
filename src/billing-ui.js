import { bundles, freeTrialOrders } from './billing.js';
import { randomUUID } from 'node:crypto';
const row=(text,action)=>[{text,callback_data:'tools:'+action}];
const home=row('🏠 Dashboard','home');
export class BillingUI {
  constructor(tools){this.t=tools;this.b=tools.billing;}
  async page(user,chat){
    const shops=await this.t.shops(user);
    if(shops.length&&!shops.some(s=>s.owner===user))return this.t.reply(chat,'Billing belongs to the shop owner. Your staff access does not require separate order credits.',[home]);
    const a=this.b.startTrial(user),w=this.b.balance(user),trial=this.b.trial(user),invoices=this.b.invoices(user);
    const trialText=a.mode==='credits'?(trial.granted?'Free trial: '+trial.available+' of '+trial.granted+' free order alerts remaining\nTrial alerts used: '+trial.used+'\nTrial alerts reserved: '+trial.held:trial.eligible?'Connect an eligible Jumia shop to activate '+freeTrialOrders+' free order alerts.':a.trial?'The one-time free trial has already been claimed.':'Standard order-credit account.')+'\nNo automatic payment. Cancellation updates are free.\n\n':'';
    return this.t.reply(chat,'💳 Order credits\n\n'+trialText+(a.mode==='free'?(a.freePilot?'Free pilot access. No order charges or credit limit.':'Your existing free access is preserved. No order charges apply.'):'Available: '+w.available+' orders\nReserved for pending alerts: '+w.held+'\nUsed: '+w.used+' orders')+
      (a.bonus?'\nExtra free credits: '+a.bonus.available+' available · '+a.bonus.held+' reserved':'')+
      (a.freePilot?'':'\n\nNGN 20 for 1 order\nNGN 500 for 30 orders · save NGN 100\nNGN 1,000 for 60 orders · save NGN 200\nManual bank transfer only. Upload your payment receipt image for review. Credits are added after the owner confirms receipt.\n\nOne credit covers a new unique order across both channels, retries and later status updates. Old imports are not charged. Reserved credits are not completed charges.\n\n')+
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
      '\n\n'+(i.state==='review'?'Awaiting actual bank-receipt verification. Do not pay twice.':i.state==='unpaid'?'Transfer only the invoice amount. Upload your receipt image after paying; credits require manual approval.':i.state==='paid'?'This receipt has credited your balance.':'This invoice is closed. Contact support about any unresolved payment.'),[
      ...(i.receipt?[this.t.choice(user,'billingProof',id,'View payment receipt image')]:[]),
      ...(!admin&&i.state==='unpaid'?[this.t.choice(user,'billingReport',id,'I have paid · upload receipt'),this.t.choice(user,'billingCancel',id,'Cancel unpaid invoice')]:[]),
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
      row('Invite a free pilot vendor','autoInvite'),row('Give extra free credits','billingGifts:0'),row('Set receiving bank details','billingBank'),
      ...(!s.enabled&&s.number?[this.t.choice(user,'billingEnable',{},'Review enabling new-seller billing')]:[]),
      ...reviews.map(i=>this.t.choice(user,'billingReview',i.id,'Review NGN '+i.amount+' · '+i.id.slice(0,8))),row('Confirmed payment receipts','billingReceipts:0'),row('Refresh','billingAdmin'),home]);
  }
  async gifts(user,chat,offset=0){
    if(user!==this.t.owner)throw Error('Only the bot owner can grant free credits.');
    const vendors=new Map();
    for(const {k}of this.t.store.db.prepare("SELECT k FROM kv WHERE k LIKE 'sellerShop:%' ORDER BY k").all()){
      const shop=this.t.store.get(k),id=shop?.owner;
      if(id&&id!==user&&(this.t.store.get('sellerMembership:'+id)||[]).includes(k)&&this.b.account(id).mode==='credits')vendors.set(id,[...(vendors.get(id)||[]),shop.name]);
    }
    const rows=[...vendors].sort(([a],[b])=>a.localeCompare(b));
    return this.t.reply(chat,'Give extra free order credits\n\nThe first '+freeTrialOrders+' trial alerts are automatic for eligible new vendors. Choose a vendor below to give an additional amount. Existing free-access accounts do not need credits.'+(!rows.length?'\n\nNo metered vendor accounts are connected yet.':''),[
      ...rows.slice(offset,offset+10).map(([id,names])=>this.t.choice(user,'billingGiftFor',{user:id,label:names.join(', ').slice(0,100)},names.join(', ').slice(0,35)+' · '+id)),
      ...(offset?[row('Previous','billingGifts:'+Math.max(0,offset-10))]:[]),...(rows.length>offset+10?[row('Next','billingGifts:'+(offset+10))]:[]),row('Billing administration','billingAdmin'),home]);
  }
  async proof(user,chat,id){
    const i=this.b.invoice(id,user,user===this.t.owner),receipt=i.receipt;
    if(!receipt)throw Error('No receipt image was submitted for this invoice.');
    await this.t.telegram(receipt.type==='photo'?'sendPhoto':'sendDocument',{chat_id:chat,[receipt.type==='photo'?'photo':'document']:receipt.fileId,caption:'Payment receipt · '+i.id+'\nNGN '+i.amount+' · '+i.credits+' order credits\nSeller '+i.user+'\nReceipt supplied by seller; verify against your bank statement.'});
    return this.invoice(user,chat,id,user===this.t.owner);
  }
  async handle(user,chat,input,action,message){
    const flow=this.t.flows.get(user),isAction=action.startsWith('tools:billing'),isCommand=/^\/billing(?:_bank)?(?:\s|$)/.test(input);
    const isFlow=!action&&!input.startsWith('/')&&flow?.kind.startsWith('billing');
    if(!isAction&&!isCommand&&!isFlow)return false;
    const reply=(text,buttons=[row('My billing','billing'),home])=>this.t.reply(chat,text,buttons);
    if(isFlow){
      if(flow.expires<=Date.now()){this.t.flows.delete(user);this.t.store.remove('billingReceiptFlow:'+user);throw Error('This payment form expired. Open Billing again.');}
      if(flow.kind==='billingBank'){
        this.b.saveBank(user,input);this.t.flows.delete(user);await this.admin(user,chat);
      }else if(flow.kind==='billingReceipt'){
        const photo=message?.photo?.at(-1),doc=message?.document;
        const image=photo||(['image/jpeg','image/png','image/webp'].includes(doc?.mime_type)?doc:undefined);
        if(!image)throw Error('Upload a receipt screenshot as a Telegram photo, or a JPG, PNG or WebP image file.');
        this.b.report(user,flow.id,undefined,{type:photo?'photo':'document',fileId:image.file_id,size:image.file_size,source:String(user)});
        this.t.flows.delete(user);this.t.store.remove('billingReceiptFlow:'+user);await this.invoice(user,chat,flow.id);
      }else if(flow.kind==='billingGiftAmount'){
        this.b.giftTarget(user,flow.user);
        if(!/^[1-9]\d{0,5}$/.test(input)||Number(input)>100000)throw Error('Enter a whole number from 1 to 100,000 free order credits.');
        const credits=Number(input);this.t.flows.delete(user);
        await reply('Give '+credits+' extra FREE order credits?\nVendor: '+flow.label+'\nTelegram ID: '+flow.user+'\nCurrent balance: '+this.b.balance(flow.user).available+'\nThis gift is additional to the vendor’s trial and paid credits.',[
          this.t.choice(user,'billingGiftConfirm',{user:flow.user,credits,id:randomUUID()},'Confirm '+credits+' free credits'),row('Choose another vendor','billingGifts:0'),row('Billing administration','billingAdmin'),home]);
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
    else if(op==='billingGifts')await this.gifts(user,chat,/^\d{1,5}$/.test(key||'')?Number(key):0);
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
      else if(op==='billingProof')await this.proof(user,chat,v);
      else if(op==='billingGiftFor'){
        this.b.giftTarget(user,v.user);this.t.flows.set(user,{kind:'billingGiftAmount',user:v.user,label:v.label,expires:Date.now()+600000});
        await reply('How many extra free order credits should '+v.label+' receive?\nTelegram ID: '+v.user+'\nSend a whole number, for example 10 or 50.',[row('Choose another vendor','billingGifts:0'),row('Billing administration','billingAdmin'),home]);
      }else if(op==='billingGiftConfirm'){
        const result=this.b.grantGift(user,v.user,v.credits,v.id);
        await reply(result.replayed?'This free-credit gift was already applied.':'Granted '+v.credits+' extra free order credits to vendor '+v.user+'.',[row('Give more free credits','billingGifts:0'),row('Billing administration','billingAdmin'),home]);
      }
      else if(op==='billingReport'){
        const i=this.b.invoice(v,user);if(i.state!=='unpaid')throw Error('This invoice is no longer awaiting a payment receipt.');
        const pending={kind:'billingReceipt',id:v,expires:Date.now()+600000};this.t.flows.set(user,pending);this.t.store.set('billingReceiptFlow:'+user,pending);
        await reply('Upload an image of your bank or OPay payment receipt (up to 10 MB). The bot owner will view it to verify your payment. You do not need to type a transaction reference.\n\nCredits are added after manual bank verification. Never upload a PIN, password or OTP.');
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
