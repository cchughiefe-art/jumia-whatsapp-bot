import { createHash, randomUUID } from 'node:crypto';
import { isIP } from 'node:net';
import { normalized, referenceScore, categoryHints, suggestedSku, variationSuggestions, brandHint } from './product-suggestions.js';
const home = [{ text: 'Products', callback_data: 'tools:catalog' }];
const countryCurrency = { NG: 'NGN', GH: 'GHS', KE: 'KES', EG: 'EGP', MA: 'MAD', CI: 'XOF', SN: 'XOF', UG: 'UGX', DZ: 'DZD', TN: 'TND', ZA: 'ZAR' };
const fingerprint = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const textValue = value => typeof value === 'string' ? value : value?.value || '';
const escapeHtml = value => value.replace(/[&<>"']/g, c => ({ '&':'&amp;', '<':'&lt;', '>':'&gt;', '"':'&quot;', "'":'&#39;' }[c]));
export function imageUrls(input) {
  const urls = input.trim().split(/\s+/);
  if (!urls.length || urls.length > 8) throw Error('Send 1–8 public HTTPS image links, separated by spaces.');
  for (const value of urls) {
    let url; try { url = new URL(value); } catch { throw Error('Each image needs a valid public HTTPS link.'); }
    if (url.protocol !== 'https:' || url.username || url.password || url.port || isIP(url.hostname.replace(/[\[\]]/g, '')) ||
      !url.hostname.includes('.') || /(^|\.)(localhost|local|internal)$/.test(url.hostname) || url.hostname === 'api.telegram.org' || value.length > 1800) throw Error('Use public HTTPS image links without credentials or Telegram bot tokens.');
  }
  return [...new Set(urls)].map((url, index) => ({ url, primary: index === 0 }));
}
export function attributeValue(attribute, input) {
  const value = input.trim(), type = Number(attribute.type), rules = attribute.validations || {};
  if (!value || value.length > 10000) throw Error('Enter a value up to 10,000 characters.');
  if (rules.minLength != null && value.length < rules.minLength) throw Error('Minimum length is ' + rules.minLength + '.');
  if (rules.maxLength != null && value.length > rules.maxLength) throw Error('Maximum length is ' + rules.maxLength + '.');
  if ([2,8].includes(type)) {
    if (!/^-?\d+(?:\.\d+)?$/.test(value) || !Number.isFinite(Number(value)) || (type === 2 && !Number.isInteger(Number(value)))) throw Error('Enter a valid ' + (type === 2 ? 'whole' : 'decimal') + ' number.');
    if (rules.notZeroOrNegative && Number(value) <= 0) throw Error('The value must be greater than zero.');
    if (rules.decimalPlaces != null && (value.split('.')[1]?.length || 0) > rules.decimalPlaces) throw Error('Too many decimal places.');
    if (rules.percentage && (Number(value) < 0 || Number(value) > 100)) throw Error('Enter a percentage from 0 to 100.');
  }
  if (type === 6 && !['true','false'].includes(value.toLowerCase())) throw Error('Enter true or false.');
  if (type === 5 && (!/^\d{4}-\d{2}-\d{2}$/.test(value) || !Number.isFinite(Date.parse(value)) || new Date(value).toISOString().slice(0,10) !== value)) throw Error('Enter a valid date as YYYY-MM-DD.');
  if (type === 7 && !/^\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}(?::\d{2})?$/.test(value)) throw Error('Enter YYYY-MM-DD HH:mm.');
  if ([3,4].includes(type)) {
    const options = (attribute.options || []).filter(option => option.status === 'ACTIVE').map(option => option.name);
    const selected = type === 3 ? value.split(',').map(x => x.trim()) : [value];
    if (!selected.every(v => options.includes(v))) throw Error('Choose an active allowed value' + (type === 3 ? ' (comma-separated).' : '.'));
  }
  return type === 6 ? value.toLowerCase() : value;
}
export class ProductManager {
  constructor(tools) { this.t = tools; this.busy = new Set(); this.searches = new Map(); }
  async shop(user, id, write = false) {
    const shop = (await this.t.shops(user)).find(s => s.id === id && (!write || s.owner === user));
    if (!shop) throw Error(write ? 'Only the shop owner can manage products.' : 'Shop access changed.');
    if (write && this.t.writeError(user)) throw Error(this.t.writeError(user));
    return shop;
  }
  key(user) { return 'productDraft:' + user; }
  save(user, draft, {checkpoint = true} = {}) {
    const previous = this.t.store.get(this.key(user));
    const history = [...(draft.history || [])];
    if (checkpoint && previous?.id === draft.id && !previous.attempted && !draft.attempted &&
      (previous.step !== draft.step || previous.attributeIndex !== draft.attributeIndex || previous.attributeMode !== draft.attributeMode)) {
      const {history: oldHistory, expires, ...checkpoint} = previous;
      history.push(checkpoint);
    }
    this.t.store.set(this.key(user), { ...draft, history: history.slice(-30), expires: Date.now() + 86400000 });
  }
  backButton(user, draft) {
    return this.t.choice(user,'catalogBack',{draft:draft.id,step:draft.step,index:draft.attributeIndex},'⬅️ Back');
  }
  async back(user,chat,value) {
    const draft = this.draft(user), shop = await this.shop(user,draft.shopId,true);
    if (draft.id !== value.draft || draft.attempted || draft.submitted || this.busy.has(user)) throw Error('This draft cannot go back after submission. Check the update status.');
    if (draft.step !== value.step || draft.attributeIndex !== value.index) throw Error('Use Back on the current product step.');
    this.cancelLookup(user);
    const history = [...(draft.history || [])], previous = history.pop();
    if (!previous) {this.t.flows.delete(user);return this.menu(user,chat,shop);}
    // Restore only an unsubmitted local draft, never confirmations or API writes.
    this.t.store.set(this.key(user),{...previous,history,expires:Date.now()+86400000});
    return this.prompt(user,chat);
  }
  draft(user) {
    const draft = this.t.store.get(this.key(user));
    if (!draft || draft.expires < Date.now()) throw Error('No current draft. Start Add product again.');
    return draft;
  }
  async menu(user, chat, shop) {
    this.cancelLookup(user);
    const draft=this.t.store.get(this.key(user));
    const saved=draft?.shopId===shop.id&&draft.expires>Date.now();
    const resumable=saved&&!draft.submitted&&!draft.attempted;
    return this.t.reply(chat, shop.name + '\nManage products', [
      this.t.choice(user, 'catalogList', { shopId: shop.id }, 'Browse products'),
      this.t.choice(user, 'search', shop.id, 'Search products'),
      ...(shop.owner === user ? [this.t.choice(user, 'catalogNew', { shopId: shop.id }, 'Add a product'),
        ...(saved?[this.t.choice(user, 'catalogResume', { shopId: shop.id },resumable?'Resume product draft':draft.submitted?'Check last product update':'Review uncertain submission')]:[])] : []),
      [{ text: 'Seller tools', callback_data: 'tools:home' }]
    ]);
  }
  async list(user, chat, value) {
    const shop = await this.shop(user, value.shopId), api = this.t.getApi(shop);
    const result = await api.request('/catalog/products', { query: { shopId: shop.id, size: 10, token: value.token } });
    if (!Array.isArray(result.products)) throw Error('Jumia did not return a product list.');
    const buttons = result.products.flatMap(product => (product.variations || []).slice(0, 20).map(variation => {
      const item = { shopId: shop.id, id: variation.id, sku: variation.sellerSku, label: [textValue(product.name), variation.variation, variation.sellerSku].filter(Boolean).join(' · '), photo: this.t.photo(product, variation) };
      return this.t.choice(user, 'product', item, item.label);
    })).slice(0,40);
    if (result.nextToken && result.nextToken !== value.token) buttons.push(this.t.choice(user, 'catalogList', { shopId: shop.id, token: result.nextToken }, 'Next page'));
    return this.t.reply(chat, shop.name + '\n' + (buttons.length ? 'Choose a product.' : 'No products found.'), [...buttons, home]);
  }
  async begin(user, chat, value) {
    const shop = await this.shop(user, value.shopId, true);
    this.cancelLookup(user);
    this.save(user, { id: randomUUID(), shopId: shop.id, mode: 'create', step: 'name', data: { attributes: [] } });
    return this.prompt(user, chat);
  }
  async prompt(user, chat, {manual = false} = {}) {
    const d = this.draft(user); await this.shop(user, d.shopId, true);
    if (d.submitted || d.attempted) return this.t.reply(chat, d.submitted?'This product was submitted to Jumia. Check its update before making another change.':'This product submission is uncertain. Review its current Jumia state before starting another product with the same SKU.', [
      ...(d.submitted?[[{text:'Check product update',callback_data:'tools:feed:'+d.submitted}]]:[[{text:'Review operations',callback_data:'tools:review'}]]),home]);
    const labels = { name:'Send the product name (3–200 characters).', description:'Describe the actual product: model, features, condition and what is included (20–10,000 characters).', sellerSku:'Choose the suggested SKU below, or type your own unique code.', variation:'Choose the actual colour or size below, or type another variation. Use Standard when there is no colour/size variation.', categorySearch:'Choose a suggested Jumia category, or type a keyword. Related terms such as Earbuds and Headsets are supported.', brandSearch:'Search the brand printed on the product or packaging. Generic is only for a genuinely unbranded product; it is not a substitute for a missing brand.', images:'Send 1–8 public HTTPS image links, separated by spaces. The first is the main image. Telegram photo download links contain a secret bot token and cannot be used. No public image-hosting service is configured.', price:'Send the regular selling price in ' + countryCurrency[this.t.config.country] + ' (no currency symbols).', stock:'Send the initial total stock (0–1,000,000).' };
    if (d.step === 'review') return this.preview(user, chat, d);
    if (d.step === 'attribute') {
      d.attributeMode ||= 'required';
      d.attributeIndex ||= 0;
      while (d.attributes[d.attributeIndex] && (d.attributeMode === 'required' ? !d.attributes[d.attributeIndex].mandatory : d.attributes[d.attributeIndex].mandatory)) d.attributeIndex++;
      this.save(user,d,{checkpoint:false});
      const attribute = d.attributes[d.attributeIndex];
      if (!attribute) { d.step = 'review'; this.save(user,d); return this.preview(user,chat,d); }
      this.t.flows.set(user, { kind:'catalogInput', expires:Date.now()+600000 });
      const options = (attribute.options || []).filter(o => o.status === 'ACTIVE');
      return this.t.reply(chat, (d.attributeMode === 'required' ? 'Required detail ' : 'Optional detail ') + d.attributes.slice(0,d.attributeIndex+1).filter(a=>d.attributeMode === 'required' ? a.mandatory : !a.mandatory).length + '/' + d.attributes.filter(a=>d.attributeMode === 'required' ? a.mandatory : !a.mandatory).length + '\n' + (attribute.description || attribute.name.replaceAll('_',' ')).slice(0,120) + (attribute.mandatory ? ' (required)' : ' (optional)') + '\n' + String(attribute.description || '').slice(0,500) + (attribute.type === 3 ? '\nSend allowed values separated by commas.' : '') + (options.length ? '\nAllowed: ' + options.map(o=>o.name).join(', ').slice(0,2300) : ''), [
        ...((attribute.type === 4 || attribute.type === 6) ? (attribute.type === 6 ? ['true','false'] : options.slice(0,20).map(o=>o.name)).map(input=>this.t.choice(user,'catalogAttrOption',{ input, draft: d.id, index:d.attributeIndex },input)) : []),
        ...(!attribute.mandatory ? [this.t.choice(user,'catalogSkip',{ draft:d.id, index:d.attributeIndex },'Skip this detail'), this.t.choice(user,'catalogReview',{draft:d.id},'Finish optional details')] : []), this.backButton(user,d), home
      ]);
    }
    this.t.flows.set(user, { kind:'catalogInput', expires:Date.now()+600000 });
    if (d.step === 'categorySearch' && !manual) return this.lookup(user,chat,'categories',textValue(d.data.name),1,{suggested:true});
    if (d.lookup?.pending && !manual && d.lookup.step === d.step) return this.lookup(user,chat,d.lookup.kind,d.lookup.keyword,1,{suggested:d.lookup.suggested});
    const suggestions=[];
    if(d.step==='sellerSku') {
      const input=suggestedSku(textValue(d.data.name),d.id);
      suggestions.push(this.t.choice(user,'catalogSuggested',{draft:d.id,step:d.step,input},'Use '+input));
    }
    if(d.step==='variation') for(const input of variationSuggestions(textValue(d.data.name)))suggestions.push(this.t.choice(user,'catalogSuggested',{draft:d.id,step:d.step,input},input));
    if(d.step==='brandSearch') {
      const hint=brandHint(textValue(d.data.name));
      if(hint)suggestions.push(this.t.choice(user,'catalogSearch',{draft:d.id,step:d.step,kind:'brands',keyword:hint},'Search '+hint+' (from product name)'));
      suggestions.push(this.t.choice(user,'catalogSearch',{draft:d.id,step:d.step,kind:'brands',keyword:'Generic'},'Unbranded only: find Generic'));
    }
    const steps=['name','description','sellerSku','variation','categorySearch','brandSearch','images','price','stock'];
    const progress=d.mode==='create'?' · '+(steps.indexOf(d.step)+1)+'/'+steps.length:'';
    return this.t.reply(chat, (d.mode === 'update' ? 'Edit product\n' : 'Add product'+progress+'\n') + labels[d.step]+(d.step==='sellerSku'?'\nSuggested: '+suggestedSku(textValue(d.data.name),d.id):''), [...suggestions,this.backButton(user,d),home]);
  }
  async references(api, kind, keyword, page = 1) {
    const key = 'catalogReference:v2:' + this.t.config.country + ':' + kind + ':' + page;
    let cached = this.t.store.get(key);
    if (!cached || cached.at < Date.now()-3600000) {
      const result = await api.request('/catalog/' + kind, { query: { page, ...(kind === 'categories' ? { size:100 } : {}) } });
      if (!Array.isArray(result[kind]) || !Number.isInteger(result.page?.totalOfPages) || result.page.totalOfPages < 0 || result.page.totalOfPages > 10000 || (Number.isInteger(result.page.current)&&result.page.current!==page)) throw Error('Jumia did not return valid ' + kind + '.');
      cached={ rows:result[kind], pages:result.page.totalOfPages, at:Date.now() }; this.t.store.set(key,cached);
    }
    return { ...cached, rows:cached.rows.filter(item => /^\d+$/.test(String(item.code)) && Number.isSafeInteger(Number(item.code)) && typeof item.name==='string' && (kind !== 'categories' || (!item.hasChildren && /^[a-f0-9-]{36}$/i.test(item.attributeSet?.sid||''))) && referenceScore(kind,item,keyword)>0) };
  }
  cancelLookup(user) {
    const job=this.searches.get(user);if(job)job.cancelled=true;
    this.searches.delete(user);
  }
  currentLookup(job) {
    if(job.cancelled||this.t.config.signal?.aborted||this.searches.get(job.user)!==job)return false;
    try {
      const d=this.t.store.get(this.key(job.user));
      return d?.id===job.draft && d.step===job.step && d.lookup?.id===job.id && !d.attempted && d.expires>Date.now() &&
        this.t.store.get('sellerShop:'+d.shopId)?.owner===job.user && (this.t.store.get('sellerMembership:'+job.user)||[]).includes('sellerShop:'+d.shopId);
    } catch {return false;}
  }
  async searchPages(job,api,budget) {
    for(let i=0;i<budget&&!job.complete&&this.currentLookup(job)&&Date.now()<job.deadline;i++) {
      const result=await this.references(api,job.kind,job.keyword,job.page);
      if(!this.currentLookup(job))return;
      const additions=result.rows.filter(item=>!job.rows.has(String(item.code)));
      for(const item of result.rows)job.rows.set(String(item.code),item);
      job.total=result.pages;job.complete=job.page>=result.pages;job.page++;
      if(additions.some(item=>job.kind==='categories'||referenceScore('brands',item,job.keyword)>=950)){job.matched=true;break;}
    }
  }
  async showLookup(job,{failed=false,pending=false}={}) {
    if(!this.currentLookup(job))return;
    const d=this.draft(job.user);
    const rows=[...job.rows.values()].sort((a,b)=>referenceScore(job.kind,b,job.keyword)-referenceScore(job.kind,a,job.keyword)||String(a.name).localeCompare(String(b.name))).slice(0,12);
    d.lookup={id:job.id,step:job.step,kind:job.kind,keyword:job.keyword,pending,suggested:job.suggested,rows};
    this.save(job.user,d,{checkpoint:false});
    const operation=job.kind==='categories'?'catalogCategory':'catalogBrand';
    const buttons=rows.map(item=>{
      const path=String(item.completePath||'').split('/').map(s=>s.trim()).filter(Boolean);
      if(normalized(path.at(-1))===normalized(item.name))path.pop();
      return this.t.choice(job.user,operation,{item,draft:d.id,search:job.id},job.kind==='categories'?item.name+(path.length?' · '+path.join(' / '):''):(referenceScore('brands',item,job.keyword)<600?'Similar: ':'')+item.name);
    });
    let message;
    if(pending)message='Searching Jumia for '+job.keyword+'…\nI’ll show matches automatically. You can type a different search or use Back while this runs.';
    else if(failed)message='Jumia search was interrupted. Your draft is saved. Retry the search or type another keyword.';
    else if(rows.length)message=(job.suggested?'Suggested categories for your product.':'Choose the matching '+(job.kind==='brands'?'brand':'category')+'.')+'\nThese are actual Jumia options; check the match before choosing.';
    else if(job.complete)message=job.kind==='brands'?'No matching registered brand found. Check the spelling on the packaging. If the brand is missing, ask Jumia Seller Support to add it.':'No matching category found. Try the product type rather than its model name.';
    else message='The search is taking longer than expected. Your draft is saved; resume the search or try another keyword.';
    if(job.kind==='brands'&&!pending)message+='\nSimilar spellings are suggestions, not brand corrections. Generic is only for genuinely unbranded items.';
    if(job.kind==='categories'&&rows.length)message+='\n\n'+rows.map((item,i)=>(i+1)+'. '+(item.completePath||item.name)).join('\n').slice(0,2000);
    if(!pending&&(!job.complete||failed))buttons.push(this.t.choice(job.user,'catalogSearch',{draft:d.id,step:d.step,kind:job.kind,keyword:job.keyword,page:failed?1:job.page},failed?'Retry search':'Find more matches'));
    if(job.kind==='categories')for(const hint of categoryHints(job.keyword).slice(0,3))if(normalized(hint)!==normalized(job.keyword))buttons.push(this.t.choice(job.user,'catalogSearch',{draft:d.id,step:d.step,kind:job.kind,keyword:hint},'Try '+hint));
    if(job.kind==='brands'&&normalized(job.keyword)!=='generic')buttons.push(this.t.choice(job.user,'catalogSearch',{draft:d.id,step:d.step,kind:job.kind,keyword:'Generic'},'Unbranded only: find Generic'));
    return this.t.reply(job.chat,message+(job.suggested?'\nProduct: ':'\nSearch: ')+job.keyword,[...buttons,this.backButton(job.user,d),home]);
  }
  async finishLookup(job,api) {
    try {
      while(this.currentLookup(job)&&!job.complete&&Date.now()<job.deadline) {
        await this.searchPages(job,api,10);
        if(job.matched)break;
      }
      if(this.currentLookup(job))await this.showLookup(job);
    } catch {
      if(this.currentLookup(job))await this.showLookup(job,{failed:true});
    } finally {if(this.searches.get(job.user)===job)this.searches.delete(job.user);}
  }
  async lookup(user,chat,kind,keyword,start=1,{suggested=false}={}) {
    const d=this.draft(user),shop=await this.shop(user,d.shopId,true),api=this.t.getApi(shop);
    if(!['categories','brands'].includes(kind)||d.step!==(kind==='categories'?'categorySearch':'brandSearch'))throw Error('Search step changed. Use the current product step.');
    keyword=keyword?.trim();if(!keyword||keyword.length>200)throw Error('Send a search term up to 200 characters.');
    const continuing=start>1&&d.lookup?.kind===kind&&d.lookup.keyword===keyword;
    const prior=continuing?(d.lookup.rows||[]):[];
    if(!continuing)start=1;
    this.cancelLookup(user);
    const job={id:randomUUID(),user,chat,draft:d.id,step:d.step,kind,keyword,suggested,page:Math.max(1,start),rows:new Map(prior.map(item=>[String(item.code),item])),deadline:Date.now()+540000};
    d.lookup={id:job.id,step:d.step,kind,keyword,pending:true,suggested};this.save(user,d,{checkpoint:false});this.searches.set(user,job);
    this.t.flows.set(user,{kind:'catalogInput',expires:Date.now()+600000});
    try {
      await this.searchPages(job,api,2);
      if(!this.currentLookup(job))return;
      if(job.complete||job.matched) {
        await this.showLookup(job);if(this.searches.get(user)===job)this.searches.delete(user);return;
      }
      await this.showLookup(job,{pending:true});
      job.task=this.finishLookup(job,api).catch(()=>{});
    } catch {
      if(this.currentLookup(job))await this.showLookup(job,{failed:true});
      if(this.searches.get(user)===job)this.searches.delete(user);
    }
  }
  async input(user,chat,input) {
    const d=this.draft(user); await this.shop(user,d.shopId,true);
    if(d.attempted)throw Error('Submission already attempted. Check the update status.');
    if(d.step!=='review')this.t.flows.set(user,{kind:'catalogInput',expires:Date.now()+600000});
    if(d.step==='categorySearch'||d.step==='brandSearch') return this.lookup(user,chat,d.step==='categorySearch'?'categories':'brands',input);
    this.cancelLookup(user);
    if(d.step==='attribute') {
      const a=d.attributes[d.attributeIndex];
      if(!a)throw Error('Specification selection expired.');
      const v=attributeValue(a,input);
      d.data.attributes=d.data.attributes.filter(x=>x.name!==a.name);d.data.attributes.push({name:a.name,value:v});
      if(a.name==='name')d.data.name={value:v}; if(a.name==='description')d.data.description={value:v};if(a.variation||a.name==='variation')d.data.variation=v;
      d.attributeIndex++;this.save(user,d);return this.prompt(user,chat);
    }
    const steps=['name','description','sellerSku','variation','categorySearch','brandSearch','images','price','stock'];
    if(d.step==='name'||d.step==='description') {
      const min=d.step==='name'?3:20,max=d.step==='name'?200:10000;
      if(input.length<min||input.length>max)throw Error('Enter '+min+'–'+max+' characters.');
      d.data[d.step]={value:d.step==='description'?escapeHtml(input):input};
      if(d.mode==='update')d.data.attributes=d.data.attributes.map(a=>a.name===d.step?{...a,value:d.data[d.step].value}:a);
    } else if(d.step==='sellerSku') {
      if(!/^[A-Za-z0-9_-]{1,100}$/.test(input))throw Error('Use letters, numbers, hyphen or underscore (max 100).');
      const api=this.t.getApi(await this.shop(user,d.shopId,true));
      for await(const page of api.products({sellerSku:input}))if(page.some(product=>(product.variations||[]).some(v=>v.sellerSku===input)))throw Error('This SKU already exists. Choose the suggested SKU or enter a different code.');
      if(this.t.store.get('productPending:'+user+':'+d.shopId+':'+input))throw Error('This SKU has an earlier submission needing review. Check the existing update before reusing it.');
      d.data.sellerSku=input;d.data.parentSku=input;
    } else if(d.step==='variation') { if(!input||input.length>100)throw Error('Enter a variation up to 100 characters.');d.data.variation=input; if(d.mode==='update')d.data.attributes=d.data.attributes.map(a=>a.name==='variation'?{...a,value:input}:a); }
    else if(d.step==='images') d.data.images=imageUrls(input);
    else if(d.step==='price') {
      const currency=countryCurrency[this.t.config.country];if(!currency)throw Error('This country currency is not configured.');
      if(!/^[1-9]\d{0,8}(?:\.\d{1,2})?$/.test(input))throw Error('Enter a positive amount with up to two decimal places.');
      const localPrice={currency,value:Number(input),...(d.mode==='price'?{salePrice:{value:null,startAt:null,endAt:null}}:{})};
      d.requestedPrice=localPrice;
      d.data.price=d.mode==='price' && d.globalPrice ? d.globalPrice : localPrice;
      d.data.businessClients=[{businessClientCode:this.t.config.businessClient,price:localPrice}];
    } else if(d.step==='stock') {if(!/^(0|[1-9]\d{0,6})$/.test(input)||Number(input)>1000000)throw Error('Enter whole stock from 0 to 1,000,000.');d.data.stock=Number(input);}
    else throw Error('Use the product buttons to continue.');
    d.step=d.mode!=='create'?'review':steps[steps.indexOf(d.step)+1] || 'attribute';
    if(d.step==='attribute'){d.attributeIndex=0;}
    this.save(user,d);return this.prompt(user,chat);
  }
  async select(user,chat,operation,value) {
    if(operation==='catalogBack')return this.back(user,chat,value);
    if(operation==='catalogList')return this.list(user,chat,value);
    if(operation==='catalogNew')return this.begin(user,chat,value);
    if(operation==='catalogResume'){const d=this.draft(user);if(d.shopId!==value.shopId)throw Error('Draft belongs to another shop.');return this.prompt(user,chat);}
    if(operation==='catalogEdit'||operation==='catalogPrice'||operation==='catalogStatus')return this.edit(user,chat,operation,value);
    if(operation==='catalogSubmit')return this.submit(user,chat,value);
    const d=this.draft(user);await this.shop(user,d.shopId,true);
    if(d.id!==value.draft||d.attempted)throw Error('This draft selection expired. Resume your current draft.');
    if(operation==='catalogSuggested') {
      if(d.step!==value.step||!['sellerSku','variation'].includes(d.step))throw Error('Use suggestions on the current product step.');
      return this.input(user,chat,value.input);
    }
    if(operation==='catalogSearch') {
      if(d.step!==value.step)throw Error('Search step changed. Use the current product step.');
      return this.lookup(user,chat,value.kind,value.keyword,value.page||1);
    }
    if(operation==='catalogOptional'){ d.attributeMode='optional';d.attributeIndex=0;d.step='attribute';this.save(user,d);return this.prompt(user,chat); }
    if(operation==='catalogReview'){ d.step='review';this.save(user,d);return this.preview(user,chat,d); }
    if(operation==='catalogMore')return this.lookup(user,chat,value.kind,value.keyword);
    if(value.search&&value.search!==d.lookup?.id)throw Error('Search changed. Choose from the latest suggestions.');
    if(operation==='catalogCategory') {
      if(d.step!=='categorySearch')throw Error('Category step changed.');
      this.cancelLookup(user);
      const {item}=value;d.data.category={code:item.code,name:item.name};
      const result=await this.t.getApi(await this.shop(user,d.shopId,true)).request('/catalog/attribute-sets/'+item.attributeSet.sid);
      if(!Array.isArray(result.attributes))throw Error('Required category specifications could not be loaded.');
      d.attributes=result.attributes;d.attributeSet=item.attributeSet.sid;d.step='brandSearch';
    } else if(operation==='catalogBrand') {if(d.step!=='brandSearch')throw Error('Brand step changed.');this.cancelLookup(user);d.data.brand={code:Number(value.item.code),name:value.item.name};d.step=d.mode==='create'?'images':'review';}
    else if(operation==='catalogAttrOption') {if(d.step!=='attribute'||value.index!==d.attributeIndex)throw Error('Specification step changed.');return this.input(user,chat,value.input);}
    else if(operation==='catalogSkip') {const a=d.attributes[d.attributeIndex];if(d.step!=='attribute'||value.index!==d.attributeIndex||a?.mandatory)throw Error('Required specifications cannot be skipped.');d.attributeIndex++;}
    this.save(user,d);return this.prompt(user,chat);
  }
  async preview(user,chat,d) {
    this.t.flows.delete(user);
    const shop=await this.shop(user,d.shopId,true),p=d.data;
    const text=[shop.name,d.mode==='create'?'New product preview':'Product change preview',textValue(p.name),p.sellerSku,'Variation: '+(p.variation||''),'Category: '+(p.category?.name||''),'Brand: '+(p.brand?.name||''),p.price?'Price: '+(d.requestedPrice||p.price).currency+' '+(d.requestedPrice||p.price).value:null,d.mode==='price'?'Existing sale discount will be cleared.':null,p.stock!=null?'Stock: '+p.stock:null,d.status?'Status: '+d.status:null,p.description?'Description: '+textValue(p.description).slice(0,1300):null,(p.attributes||[]).map(a=>a.name+': '+a.value).join('\n').slice(0,1200),p.images?'Images: '+p.images.length:null,'Jumia processes submissions asynchronously. Content remains subject to QC.'].filter(Boolean).join('\n');
    return this.t.reply(chat,text,[this.t.choice(user,'catalogSubmit',{draft:d.id,hash:fingerprint(d.data),status:d.status},'Confirm product submission'),...((d.attributes||[]).some(a=>!a.mandatory)?[this.t.choice(user,'catalogOptional',{draft:d.id},'Add optional details')]:[]),this.backButton(user,d),home]);
  }
  async edit(user,chat,operation,value) {
    const shop=await this.shop(user,value.shopId,true),api=this.t.getApi(shop),{product,variation}=await api.variation(value.sku);
    if(variation.id!==value.id)throw Error('Product identity changed. Search again.');
    const d={id:randomUUID(),shopId:shop.id,mode:operation==='catalogPrice'?'price':operation==='catalogStatus'?'status':'update',step:'review',data:{id:variation.id,sellerSku:variation.sellerSku},original:fingerprint({product,variation})};
    if(operation==='catalogPrice') {
      const offer=variation.businessClients?.find(b=>b.code===this.t.config.businessClient)?.price;
      const currency=offer?.localCurrency||offer?.currency||product.price?.currency;
      if(currency!==countryCurrency[this.t.config.country])throw Error('Jumia did not identify the expected local currency. Price update blocked.');
      d.step='price';d.currency=currency;
      const global=variation.globalPrice;
      if(global?.currency && Number.isFinite(global.value))d.globalPrice={currency:global.currency,value:global.value,...(global.salePrice?{salePrice:global.salePrice}:{})};
    } else if(operation==='catalogStatus') { if(!['ACTIVE','INACTIVE'].includes(value.status))throw Error('Invalid status.');d.status=value.status; }
    else {
      const data={id:variation.id,name:{value:textValue(product.name)},description:{value:textValue(product.description)},parentSku:product.parentSku||variation.parentSku,sellerSku:variation.sellerSku,brand:{code:Number(product.brand?.code),name:product.brand?.name},category:{code:Number(product.category?.code),name:product.category?.name},images:product.images?.map(i=>({url:i.originalUrl||i.url,primary:i.primary})),attributes:[...new Map([...(product.attributes||[]),...(variation.attributes||[])].map(a=>[a.name,{name:a.name,value:a.value,...(a.translations?{translations:a.translations}:{})}])).values()],variation:variation.variation};
      if(!data.name.value||!data.description.value||!data.parentSku||!data.brand?.code||!data.category?.code||!Array.isArray(data.images)||!data.images.length)throw Error('Jumia did not return enough product content to edit safely.');
      if(!['name','description','variation','attributes','brand'].includes(value.field))throw Error('This field is not editable here.');
      d.data=data;d.step=value.field;
      if(value.field==='brand')d.step='brandSearch';
      if(value.field==='attributes') {
        if(!product.attributeSetId)throw Error('Jumia did not return the category specification reference.');
        const result=await api.request('/catalog/attribute-sets/'+product.attributeSetId);
        if(!Array.isArray(result.attributes))throw Error('Category specifications could not be loaded.');
        d.attributeSet=product.attributeSetId;d.attributes=result.attributes;d.attributeIndex=0;d.step='attribute';
      }
    }
    this.save(user,d);return this.prompt(user,chat);
  }
  async submit(user,chat,value) {
    if(this.busy.has(user))throw Error('A product submission is already processing.');
    this.busy.add(user);
    try {
      const d=this.draft(user),shop=await this.shop(user,d.shopId,true),api=this.t.getApi(shop);
      if(d.id!==value.draft||d.step!=='review'||fingerprint(d.data)!==value.hash||d.status!==value.status||d.attempted)throw Error('This confirmation expired or was already used.');
      if(d.mode==='create') {
        for await(const page of api.products({sellerSku:d.data.sellerSku})) if(page.some(p=>(p.variations||[]).some(v=>v.sellerSku===d.data.sellerSku)))throw Error('This SKU already exists. Search and edit the existing listing.');
        const pendingKey='productPending:'+user+':'+shop.id+':'+d.data.sellerSku;
        if(this.t.store.get(pendingKey))throw Error('A creation was already attempted for this SKU. Check Latest update or Jumia before retrying.');
        const attrs=await api.request('/catalog/attribute-sets/'+d.attributeSet);
        if(!Array.isArray(attrs.attributes))throw Error('Could not recheck category specifications.');
        for(const a of attrs.attributes){const v=d.data.attributes.find(x=>x.name===a.name);if(a.mandatory&&!v)throw Error('Missing required specification: '+a.name);if(v)attributeValue(a,v.value);}
      } else {
        const current=await api.variation(d.data.sellerSku);
        if(current.variation.id!==d.data.id||fingerprint(current)!==d.original)throw Error('The product changed since preview. Search again before editing.');
        if(d.mode==='update' && d.attributeSet) {
          const result=await api.request('/catalog/attribute-sets/'+d.attributeSet);
          if(!Array.isArray(result.attributes))throw Error('Specifications could not be rechecked.');
          for(const a of result.attributes) {const v=d.data.attributes.find(x=>x.name===a.name);if(a.mandatory&&!v)throw Error('Missing required specification: '+a.name);if(v)attributeValue(a,v.value);}
        }
        if(['price','status'].includes(d.mode)&&current.variation.businessClients?.find(b=>b.code===this.t.config.businessClient)?.qc?.status!=='APPROVED')throw Error('This listing is not QC approved for this market.');
      }
      await this.shop(user,d.shopId,true);
      d.attempted=true;d.attemptedAt=Date.now();this.save(user,d);
      if(d.mode==='create')this.t.store.set('productPending:'+user+':'+shop.id+':'+d.data.sellerSku,{at:Date.now(),draft:d.id});
      let payload=d.data;
      if(d.mode==='status')payload={id:d.data.id,sellerSku:d.data.sellerSku,businessClients:[{businessClientCode:this.t.config.businessClient,status:d.status}]};
      const result=await api.request('/feeds/products/'+d.mode,{method:'POST',body:{shopId:shop.id,products:[payload]}});
      if(!/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(result.feedId||''))throw Error('No valid feed reference returned. Check the listing before retrying.');
      this.t.store.transaction(()=>{
        this.save(user,{...d,submitted:result.feedId});
        this.t.store.set('toolFeed:'+result.feedId,{createdAt:Date.now(),user,shopId:shop.id,kind:'Product '+d.mode,variant:{id:payload.id,sku:payload.sellerSku},target:d.status||d.requestedPrice?.value||''});
      });
      this.t.record(user,shop.id,'Product '+d.mode+' submitted',payload.sellerSku);
      return this.t.reply(chat,'Product submitted to Jumia. Processing is not yet complete. New products also require QC approval.',[[{text:'Check update',callback_data:'tools:feed:'+result.feedId}],home]);
    } finally {this.busy.delete(user);}
  }
}

