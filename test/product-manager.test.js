import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import { Store } from '../src/store.js';
import { SellerTools } from '../src/seller-tools.js';
import { Jumia } from '../src/jumia.js';
import { ProductManager, imageUrls, attributeValue } from '../src/product-manager.js';
import { referenceScore, suggestedSku } from '../src/product-suggestions.js';
const user='200', other='300', shopId='11111111-1111-1111-1111-111111111111';
const variantId='22222222-2222-2222-2222-222222222222', attributeId='33333333-3333-3333-3333-333333333333', feedId='44444444-4444-4444-4444-444444444444';

const headset={code:77,name:'Bluetooth & Corded Headsets',completePath:'Phones & Tablets / Accessories / Bluetooth & Corded Headsets',hasChildren:false,attributeSet:{sid:attributeId}};
const finishSearch=async f=>{const task=f.tools.catalog.searches.get(user)?.task;if(task)await task;};
function searchDraft(f,step='brandSearch',name='Jamax Maxbuds7 Wireless Earbuds Black'){
  f.tools.catalog.save(user,{id:'search-draft-123',shopId,mode:'create',step,data:{name:{value:name},attributes:[]}});
}
test('Resume draft is offered only for a usable draft in the selected shop',async t=>{
  const f=fixture(t),shop=await f.tools.catalog.shop(user,shopId);
  const hasResume=()=>f.replies.at(-1).buttons.flat().some(b=>b.text==='Resume product draft');
  await f.tools.catalog.menu(user,user,shop);assert.equal(hasResume(),false);
  searchDraft(f);await f.tools.catalog.menu(user,user,shop);assert.equal(hasResume(),true);
  const d=f.tools.catalog.draft(user);f.tools.catalog.save(user,{...d,attempted:true});
  await f.tools.catalog.menu(user,user,shop);assert.equal(hasResume(),false);
});

test('earbuds and wireless earphones suggest real headset categories, never fabricated category codes',()=>{
  for(const query of ['Earbuds','Earphones','Wireless Bluetooth Earphones','Jamax Maxbuds7 Wireless Earbuds Black'])assert.ok(referenceScore('categories',headset,query)>0,query);
  assert.equal(referenceScore('categories',{name:'Running Shoes',completePath:'Fashion / Shoes'},'Earbuds'),0);
  const sku=suggestedSku('Jamax Maxbuds7 Black','ab123456-1234-1234-1234-123456789012');assert.match(sku,/^JAMAX-MAXBUDS7-BLACK-AB123456$/);
});

test('suggested SKU, actual colour and automatic categories advance the wizard without guessing keywords',async t=>{
  const f=fixture(t);f.setReference('categories',()=>({categories:[headset],page:{totalOfPages:1}}));
  await f.tools.catalog.begin(user,user,{shopId});
  await f.tools.handle(user,user,'Jamax Maxbuds7 Wireless Earbuds Black');await f.tools.handle(user,user,'Wireless earphones in black with the accessories shown on the packaging.');
  assert.match(f.replies.at(-1).text,/Suggested: JAMAX-MAXBUDS7/);
  await f.tap('Use JAMAX');assert.ok(f.replies.at(-1).buttons.flat().some(b=>b.text==='Black'));
  await f.tap('Black');assert.match(f.replies.at(-1).text,/Suggested categories/);
  assert.ok(f.replies.at(-1).buttons.flat().some(b=>b.text.startsWith('Bluetooth & Corded Headsets')));
  await f.tap('Bluetooth & Corded');assert.equal(f.tools.catalog.draft(user).data.category.code,77);
  assert.ok(f.replies.at(-1).buttons.flat().some(b=>b.text.includes('Search Jamax')));
  assert.equal(f.tools.catalog.draft(user).data.brand,undefined);assert.equal(f.requests.filter(r=>r.options.method==='POST').length,0);
});

test('Generic beyond page ten is found automatically and selected only with its real Jumia code',async t=>{
  const f=fixture(t);searchDraft(f);let release;const gate=new Promise(resolve=>{release=resolve;});
  f.setReference('brands',async page=>{if(page===3)await gate;return {brands:page===17?[{code:900,name:'Generic'}]:[{code:page,name:'Brand '+page}],page:{totalOfPages:17}};});
  await f.tools.catalog.input(user,user,'Generic');assert.match(f.replies.at(-1).text,/show matches automatically/);
  release();await finishSearch(f);
  assert.ok(f.replies.at(-1).buttons.flat().some(b=>b.text==='Generic'));
  assert.ok(!f.replies.at(-1).buttons.flat().some(b=>/Search more pages/.test(b.text)));
  assert.equal(f.tools.catalog.draft(user).data.brand,undefined);
  await f.tap('Generic');assert.equal(f.tools.catalog.draft(user).data.brand.code,900);
  assert.equal(f.tools.catalog.draft(user).step,'images');assert.equal(f.requests.filter(r=>r.options.method==='POST').length,0);
});

test('automatic category suggestions search beyond the first pages and show the leaf name first',async t=>{
  const f=fixture(t);searchDraft(f,'categorySearch');
  f.setReference('categories',page=>({categories:page===12?[headset]:[{...headset,code:page,name:'Running Shoes',completePath:'Fashion / Shoes'}],page:{totalOfPages:12}}));
  await f.tools.catalog.prompt(user,user);await finishSearch(f);
  const body=f.replies.at(-1);assert.match(body.text,/Phones & Tablets \/ Accessories/);
  assert.ok(body.buttons.flat().some(b=>b.text.startsWith(headset.name)));
});

test('brand typos offer labelled alternatives and never silently replace Jamax with Jamex or Generic',async t=>{
  const f=fixture(t);searchDraft(f);
  f.setReference('brands',()=>({brands:[{code:82,name:'Jamex'},{code:1,name:'Generic'}],page:{totalOfPages:1}}));
  await f.tools.catalog.input(user,user,'Jamax');
  assert.ok(f.replies.at(-1).buttons.flat().some(b=>b.text==='Similar: Jamex'));
  assert.match(f.replies.at(-1).text,/not brand corrections.*Generic is only/s);
  assert.equal(f.tools.catalog.draft(user).data.brand,undefined);
});

test('a genuinely absent brand gives a completed-search explanation instead of recommending a fake brand',async t=>{
  const f=fixture(t);searchDraft(f);f.setReference('brands',page=>({brands:[{code:page,name:'Unrelated '+page}],page:{totalOfPages:13}}));
  await f.tools.catalog.input(user,user,'Jamax');await finishSearch(f);
  assert.match(f.replies.at(-1).text,/No matching registered brand found.*Seller Support/s);
  assert.equal(f.tools.catalog.draft(user).data.brand,undefined);
  assert.equal(f.requests.filter(r=>r.options.method==='POST').length,0);
});

test('Back during a background search cancels late results and preserves earlier product input',async t=>{
  const f=fixture(t);searchDraft(f,'variation');const d=f.tools.catalog.draft(user);d.step='brandSearch';f.tools.catalog.save(user,d);
  let release;const gate=new Promise(resolve=>{release=resolve;});f.setReference('brands',async page=>{if(page===3)await gate;return {brands:page===4?[{code:4,name:'Jamax'}]:[],page:{totalOfPages:4}};});
  await f.tools.catalog.input(user,user,'Jamax');const task=f.tools.catalog.searches.get(user).task;
  await f.tap('⬅️ Back');const before=f.replies.length;release();await task;
  assert.equal(f.replies.length,before);assert.equal(f.tools.catalog.draft(user).step,'variation');
  assert.equal(f.tools.catalog.draft(user).data.name.value,'Jamax Maxbuds7 Wireless Earbuds Black');
});

test('changing the search rejects stale result buttons and keeps manual search input active',async t=>{
  const f=fixture(t);searchDraft(f);f.setReference('brands',()=>({brands:[{code:4,name:'Jamax'},{code:1,name:'Generic'}],page:{totalOfPages:1}}));
  await f.tools.catalog.input(user,user,'Jamax');const old=f.replies.at(-1).buttons.flat().find(b=>b.text==='Jamax').callback_data;
  await f.tools.catalog.input(user,user,'Generic');await f.tools.handle(user,user,'',old);
  assert.match(f.replies.at(-1).text,/Search changed/);assert.equal(f.tools.catalog.draft(user).data.brand,undefined);
  assert.equal(f.tools.flows.get(user).kind,'catalogInput');
  await f.tools.catalog.input(user,user,'Generic');await f.tap('Generic');assert.equal(f.tools.catalog.draft(user).data.brand.code,1);
});

test('duplicate SKU is caught immediately and the vendor can correct it without restarting the draft',async t=>{
  const f=fixture(t);searchDraft(f,'sellerSku');f.current.variation.sellerSku='DUPLICATE';f.setExisting(true);
  f.tools.flows.set(user,{kind:'catalogInput',expires:Date.now()+60000});
  await f.tools.handle(user,user,'DUPLICATE');assert.match(f.replies.at(-1).text,/SKU already exists/);
  assert.equal(f.tools.catalog.draft(user).step,'sellerSku');assert.ok(f.replies.at(-1).buttons.flat().some(b=>b.text==='Resume product draft'));
  await f.tools.handle(user,user,'DIFFERENT-SKU');assert.equal(f.tools.catalog.draft(user).step,'variation');
  assert.equal(f.tools.catalog.draft(user).data.sellerSku,'DIFFERENT-SKU');
});

test('a failed search keeps the draft and Retry uses Jumia results without guessing a brand code',async t=>{
  const f=fixture(t);searchDraft(f);let fail=true;
  f.setReference('brands',()=>{if(fail)throw Error('API unavailable');return {brands:[{code:1,name:'Generic'}],page:{totalOfPages:1}};});
  await f.tools.catalog.input(user,user,'Generic');assert.match(f.replies.at(-1).text,/search was interrupted.*draft is saved/s);
  fail=false;await f.tap('Retry search');await f.tap('Generic');assert.equal(f.tools.catalog.draft(user).data.brand.code,1);
});

test('Resume product draft restarts an interrupted automatic search using cached references',async t=>{
  const f=fixture(t);searchDraft(f);const d=f.tools.catalog.draft(user);d.lookup={pending:true,step:d.step,kind:'brands',keyword:'Generic'};f.tools.catalog.save(user,d);
  f.tools.catalog=new ProductManager(f.tools);await f.tools.catalog.prompt(user,user);await finishSearch(f);
  assert.ok(f.replies.at(-1).buttons.flat().some(b=>b.text==='Generic'));assert.equal(f.tools.catalog.draft(user).lookup.pending,false);
});

test('Find more matches retains verified choices when the remaining catalog has no additional matches',async t=>{
  const f=fixture(t);searchDraft(f,'categorySearch');
  f.setReference('categories',page=>({categories:page===1?[headset]:[],page:{totalOfPages:3}}));
  await f.tools.catalog.input(user,user,'Earbuds');assert.ok(f.replies.at(-1).buttons.flat().some(b=>b.text.startsWith(headset.name)));
  await f.tap('Find more matches');await finishSearch(f);
  assert.ok(f.replies.at(-1).buttons.flat().some(b=>b.text.startsWith(headset.name)));assert.doesNotMatch(f.replies.at(-1).text,/No matching category/);
  await f.tap(headset.name);assert.equal(f.tools.catalog.draft(user).data.category.code,77);
});

test('leaving for Dashboard cancels automatic search and prevents later results replacing the current screen',async t=>{
  const f=fixture(t);searchDraft(f);let release;const gate=new Promise(resolve=>{release=resolve;});
  f.setReference('brands',async page=>{if(page===3)await gate;return {brands:page===4?[{code:4,name:'Jamax'}]:[],page:{totalOfPages:4}};});
  await f.tools.catalog.input(user,user,'Jamax');const task=f.tools.catalog.searches.get(user).task;
  await f.tools.handle(user,user,'','home:menu');const count=f.replies.length;release();await task;
  assert.equal(f.replies.length,count);assert.match(f.replies.at(-1).text,/Seller Dashboard/);assert.equal(f.tools.flows.has(user),false);
});

test('product Back restores local input steps and cannot restore an attempted submission',async t=>{
  const f=fixture(t);
  await f.tools.catalog.begin(user,user,{shopId});
  await f.tools.handle(user,user,'Phone Glass Panel');
  assert.equal(f.tools.catalog.draft(user).step,'description');
  await f.tap('⬅️ Back');
  assert.equal(f.tools.catalog.draft(user).step,'name');
  await f.tools.handle(user,user,'Replacement Phone Glass');
  await f.tools.handle(user,user,'A detailed and accurate replacement back glass description.');
  assert.equal(f.tools.catalog.draft(user).step,'sellerSku');
  const stale=f.replies.at(-1).buttons.flat().find(b=>b.text==='⬅️ Back').callback_data;
  await f.tap('⬅️ Back');
  assert.equal(f.tools.catalog.draft(user).step,'description');
  assert.equal(f.tools.catalog.draft(user).data.name.value,'Replacement Phone Glass');
  const d=f.tools.catalog.draft(user);d.attempted=true;f.tools.catalog.save(user,d);
  await f.tools.handle(user,user,'',stale);
  assert.equal(f.tools.catalog.draft(user).attempted,true);
  assert.equal(f.requests.filter(r=>r.options.method==='POST').length,0);
});

test('product Back leaves the first required detail instead of looping on attribute defaults',async t=>{
  const f=fixture(t);
  const d={id:'back-attributes',shopId,mode:'create',step:'stock',data:{attributes:[]}};
  f.tools.catalog.save(user,d);d.step='attribute';d.attributeIndex=0;d.attributes=[{name:'weight',mandatory:true,type:8}];
  f.tools.catalog.save(user,d);await f.tools.catalog.prompt(user,user);
  await f.tap('⬅️ Back');
  assert.equal(f.tools.catalog.draft(user).step,'stock');
  assert.equal(f.requests.filter(r=>r.options.method==='POST').length,0);
});
function fixture(t) {
  const dir=mkdtempSync(join(tmpdir(),'product-bot-')),store=new Store(dir,randomBytes(32).toString('base64'));
  const replies=[],requests=[],references={};let failWrite=false,existing=false;
  const category={code:10,name:'Phone accessories',completePath:'Phones / Accessories',hasChildren:false,attributeSet:{sid:attributeId,name:'Accessories'}};
  const attributes=[{name:'product_weight',type:8,mandatory:true,validations:{notZeroOrNegative:true}},{name:'color',type:4,mandatory:true,options:[{name:'Blue',status:'ACTIVE'},{name:'Red',status:'INACTIVE'}]},{name:'model',type:0,mandatory:false}];
  const current={product:{name:'Back glass',description:'Replacement back glass for a compatible phone.',parentSku:'GLASS',brand:{code:1,name:'Generic'},category:{code:10,name:'Phone accessories'},images:[{url:'https://example.com/glass.jpg',primary:true}],attributes:[]},variation:{id:variantId,sellerSku:'GLASS',variation:'Blue',attributes:[],businessClients:[{code:'jumia-ng',qc:{status:'APPROVED'},price:{currency:'NGN',localCurrency:'NGN',value:8000,localValue:8000}}]}};
  const api={variation:async()=>structuredClone(current),async *products(){yield existing?[{...current.product,variations:[current.variation]}]:[];},request:async(path,options={})=>{
    requests.push({path,options});
    if(options.method==='POST'){if(failWrite)throw new TypeError('fetch failed');return {feedId};}
    if(path==='/catalog/categories')return references.categories?references.categories(options.query.page):{categories:[category],page:{current:1,totalOfPages:1}};
    if(path==='/catalog/brands')return references.brands?references.brands(options.query.page):{brands:[{code:1,name:'Generic'}],page:{current:1,totalOfPages:1}};
    if(path==='/catalog/attribute-sets/'+attributeId)return {attributes};
    if(path==='/catalog/products')return {products:[{...current.product,variations:[current.variation]}]};
    throw Error('Unexpected endpoint '+path);
  },feedStatus:async()=>({status:'COMPLETED',failed:0})};
  store.set('sellerShop:'+shopId,{id:shopId,name:'Test shop',owner:user});store.set('sellerMembership:'+user,['sellerShop:'+shopId]);
  const tools=new SellerTools({store,owner:'100',config:{country:'NG',businessClient:'jumia-ng'},reply:async(chat,text,buttons)=>replies.push({chat,text,buttons}),getApi:()=>api,stock:async()=>7,photo:()=>undefined,telegram:async()=>true});
  t.after(async()=>{const jobs=[...tools.catalog.searches.values()];for(const job of jobs)tools.catalog.cancelLookup(job.user);await Promise.allSettled(jobs.map(job=>job.task));store.close();rmSync(dir,{recursive:true,force:true});});
  const tap=async label=>{const button=replies.at(-1).buttons.flat().find(b=>b.text.includes(label));assert.ok(button,'button '+label);return tools.handle(user,user,'',button.callback_data);};
  return {tools,store,replies,requests,current,attributes,tap,api,setExisting:v=>existing=v,setFailure:v=>failWrite=v,setReference:(kind,fn)=>{references[kind]=fn;}};
}
async function createPreview(f) {
  await f.tools.handle(user,user,'','tools:catalog');await f.tap('Add a product');
  for(const input of ['Phone back glass','A replacement blue glass panel for compatible phones.','NEW-GLASS','Blue','Phone'])await f.tools.handle(user,user,input);
  await f.tap('Accessories');await f.tools.handle(user,user,'Generic');await f.tap('Generic');
  for(const input of ['https://example.com/glass.jpg','6500','10','0.05','Blue'])await f.tools.handle(user,user,input);
  assert.match(f.replies.at(-1).text,/New product preview/);
}
test('guided creation builds category-specific local currency payload and submits once',async t=>{
  const f=fixture(t);await createPreview(f);
  const button=f.replies.at(-1).buttons.flat().find(b=>b.text.includes('Confirm')).callback_data;
  await f.tools.handle(other,other,'',button);assert.equal(f.requests.filter(r=>r.options.method==='POST').length,0);
  await f.tools.handle(user,user,'',button);await f.tools.handle(user,user,'',button);
  const writes=f.requests.filter(r=>r.options.method==='POST');assert.equal(writes.length,1);
  assert.equal(writes[0].path,'/feeds/products/create');assert.equal(writes[0].options.body.shopId,shopId);
  const p=writes[0].options.body.products[0];assert.equal(p.parentSku,p.sellerSku);assert.deepEqual(p.price,{currency:'NGN',value:6500});assert.equal(p.stock,10);assert.equal(p.images[0].primary,true);assert.deepEqual(p.attributes,[{name:'product_weight',value:'0.05'},{name:'color',value:'Blue'}]);
  assert.equal(f.store.get('toolFeed:'+feedId).kind,'Product create');await f.tools.checkFeeds();assert.match(f.store.get('serviceNotice:'+feedId).text,/Product create completed/);
});
test('creation rechecks mandatory attributes and detects duplicate SKU',async t=>{
  const f=fixture(t);await createPreview(f);f.setExisting(true);f.current.variation.sellerSku='NEW-GLASS';await f.tap('Confirm');assert.equal(f.requests.filter(r=>r.options.method==='POST').length,0);assert.match(f.replies.at(-1).text,/SKU already exists/);
  f.setExisting(false);const d=f.store.get('productDraft:'+user);d.data.attributes=[];f.tools.catalog.save(user,d);await f.tools.catalog.preview(user,user,d);await f.tap('Confirm');assert.match(f.replies.at(-1).text,/Missing required/);
});
test('uncertain creation persists attempt marker and cannot be replayed or recreated',async t=>{
  const f=fixture(t);await createPreview(f);f.setFailure(true);await f.tap('Confirm');assert.equal(f.store.get('productDraft:'+user).attempted,true);
  await f.tools.handle(user,user,'','tools:catalog');await f.tap('Review uncertain');assert.match(f.replies.at(-1).text,/uncertain/);
  await f.tools.catalog.begin(user,user,{shopId});
  for(const input of ['Phone back glass','A replacement blue glass panel for compatible phones.','NEW-GLASS'])await f.tools.handle(user,user,input);
  assert.match(f.replies.at(-1).text,/earlier submission/);assert.equal(f.tools.catalog.draft(user).step,'sellerSku');assert.equal(f.requests.filter(r=>r.options.method==='POST').length,1);
});
test('price edits use explicit verified NGN, show discount clearing and detect stale data',async t=>{
  const f=fixture(t),value={shopId,id:variantId,sku:'GLASS'};
  await f.tools.catalog.edit(user,user,'catalogPrice',value);await f.tools.handle(user,user,'9000');assert.match(f.replies.at(-1).text,/discount will be cleared/);await f.tap('Confirm');
  const write=f.requests.find(r=>r.options.method==='POST');assert.equal(write.path,'/feeds/products/price');assert.deepEqual(write.options.body.products[0].price,{currency:'NGN',value:9000,salePrice:{value:null,startAt:null,endAt:null}});
  await f.tools.catalog.edit(user,user,'catalogPrice',value);await f.tools.handle(user,user,'9500');f.current.variation.variation='Black';await f.tap('Confirm');assert.match(f.replies.at(-1).text,/changed since preview/);assert.equal(f.requests.filter(r=>r.options.method==='POST').length,1);
  f.current.variation.businessClients[0].price.localCurrency='USD';await assert.rejects(f.tools.catalog.edit(user,user,'catalogPrice',value),/currency/);
});
test('content editing preserves required product metadata and forbids non-owner writes',async t=>{
  const f=fixture(t),value={shopId,id:variantId,sku:'GLASS',field:'description'};
  await assert.rejects(f.tools.catalog.edit(other,other,'catalogEdit',value),/owner/);
  await f.tools.catalog.edit(user,user,'catalogEdit',value);await f.tools.handle(user,user,'An accurate replacement panel description for this device.');await f.tap('Confirm');
  const payload=f.requests.find(r=>r.options.method==='POST').options.body.products[0];assert.equal(payload.id,variantId);assert.deepEqual(payload.images,f.current.product.images);assert.deepEqual(payload.category,f.current.product.category);assert.equal(payload.parentSku,'GLASS');assert.match(payload.description.value,/accurate/);assert.equal(payload.price,undefined);
});
test('status writes require approval and are owner-scoped',async t=>{
  const f=fixture(t),value={shopId,id:variantId,sku:'GLASS',status:'INACTIVE'};
  await f.tools.catalog.edit(user,user,'catalogStatus',value);await f.tap('Confirm');assert.deepEqual(f.requests.find(r=>r.options.method==='POST').options.body.products[0].businessClients,[{businessClientCode:'jumia-ng',status:'INACTIVE'}]);
  f.current.variation.businessClients[0].qc.status='PENDING';await f.tools.catalog.edit(user,user,'catalogStatus',{...value,status:'ACTIVE'});await f.tap('Confirm');assert.match(f.replies.at(-1).text,/QC approved/);
});
test('attribute and image validation reject invalid values without leaking Telegram tokens',()=>{
  assert.throws(()=>imageUrls('https://api.telegram.org/file/botSECRET/photo.jpg'),/tokens/);assert.throws(()=>imageUrls('http://example.com/x.jpg'),/HTTPS/);assert.throws(()=>imageUrls('https://127.0.0.1/x'),/public/);assert.equal(imageUrls('https://example.com/a https://example.com/b')[1].primary,false);
  assert.throws(()=>attributeValue({type:2},'1.2'),/whole/);assert.throws(()=>attributeValue({type:8,validations:{notZeroOrNegative:true}},'0'),/greater/);assert.throws(()=>attributeValue({type:5},'2026-02-30'),/valid date/);assert.throws(()=>attributeValue({type:4,options:[{name:'Blue',status:'ACTIVE'}]},'Red'),/allowed/);
});
test('catalog allowlist permits documented metadata and create/update endpoints only',async()=>{
  const store={get:()=>({access_token:'token',expiresAt:Date.now()+3600000})};const called=[];
  const api=new Jumia({},store,async(url,options)=>{called.push(String(url));return Response.json({feedId});});api.limited=fn=>fn();
  for(const path of ['/catalog/brands','/catalog/categories','/catalog/attribute-sets/'+attributeId,'/feeds/products/create','/feeds/products/update'])await api.request(path,{method:path.startsWith('/feeds')?'POST':'GET'});
  assert.equal(called.length,5);await assert.rejects(api.request('/catalog/attribute-sets/../../token'),/allowlisted/);
});
test('local price changes preserve a different global currency offer',async t=>{
  const f=fixture(t);f.current.variation.globalPrice={currency:'USD',value:12,salePrice:{value:10,startAt:'2026-11-01',endAt:'2026-11-30'}};
  await f.tools.catalog.edit(user,user,'catalogPrice',{shopId,id:variantId,sku:'GLASS'});await f.tools.handle(user,user,'12000');assert.match(f.replies.at(-1).text,/Price: NGN 12000/);await f.tap('Confirm');
  const p=f.requests.find(r=>r.options.method==='POST').options.body.products[0];assert.deepEqual(p.price,f.current.variation.globalPrice);assert.equal(p.businessClients[0].price.currency,'NGN');assert.equal(p.businessClients[0].price.value,12000);
});
test('brand and specification editors preserve immutable fields and revalidate values',async t=>{
  const f=fixture(t);f.current.product.attributeSetId=attributeId;
  await f.tools.catalog.edit(user,user,'catalogEdit',{shopId,id:variantId,sku:'GLASS',field:'attributes'});
  await f.tools.handle(user,user,'0.1');await f.tools.handle(user,user,'Blue');await f.tap('Confirm');
  let p=f.requests.filter(r=>r.options.method==='POST').at(-1).options.body.products[0];assert.equal(p.attributes[0].value,'0.1');assert.deepEqual(p.category,f.current.product.category);
  await f.tools.catalog.edit(user,user,'catalogEdit',{shopId,id:variantId,sku:'GLASS',field:'brand'});await f.tools.handle(user,user,'Generic');await f.tap('Generic');await f.tap('Confirm');p=f.requests.filter(r=>r.options.method==='POST').at(-1).options.body.products[0];assert.equal(p.brand.code,1);assert.deepEqual(p.images,f.current.product.images);
});

test('required details skip the optional catalog list and optional editing is opt-in',async t=>{
  const f=fixture(t);f.attributes.unshift({name:'blender_type',description:'Blender Type',type:0,mandatory:false});
  await createPreview(f);
  assert.equal(f.replies.some(r=>/blender_type|Blender Type/.test(r.text)),false);
  assert.equal(f.replies.some(r=>/Required detail 1\/2/.test(r.text)),true);
  await f.tap('Add optional');assert.match(f.replies.at(-1).text,/Blender Type/);
  await f.tap('Finish optional');assert.match(f.replies.at(-1).text,/New product preview/);
});
test('product form ignores navigation callbacks instead of validating an empty value',async t=>{
  const f=fixture(t);await f.tools.catalog.begin(user,user,{shopId});
  f.tools.flows.set(user,{kind:'catalogInput',expires:Date.now()+600000});
  const handled=await f.tools.handle(user,user,'','home:menu');
  assert.equal(handled,true);assert.equal(f.tools.flows.has(user),false);
  assert.equal(f.replies.some(r=>/Enter a value up to/.test(r.text)),false);
  await f.tools.catalog.prompt(user,user);await f.tools.handle(user,user,'');
  assert.match(f.replies.at(-1).text,/text reply/);assert.equal(f.tools.flows.has(user),true);
  await f.tools.handle(user,user,'','tools:catalog');assert.match(f.replies.at(-1).text,/Manage products/);
});

