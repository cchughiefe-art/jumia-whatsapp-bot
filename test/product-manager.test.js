import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import { Store } from '../src/store.js';
import { SellerTools } from '../src/seller-tools.js';
import { Jumia } from '../src/jumia.js';
import { imageUrls, attributeValue } from '../src/product-manager.js';
const user='200', other='300', shopId='11111111-1111-1111-1111-111111111111';
const variantId='22222222-2222-2222-2222-222222222222', attributeId='33333333-3333-3333-3333-333333333333', feedId='44444444-4444-4444-4444-444444444444';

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
  const replies=[],requests=[];let failWrite=false,existing=false;
  const category={code:10,name:'Phone accessories',completePath:'Phones / Accessories',hasChildren:false,attributeSet:{sid:attributeId,name:'Accessories'}};
  const attributes=[{name:'product_weight',type:8,mandatory:true,validations:{notZeroOrNegative:true}},{name:'color',type:4,mandatory:true,options:[{name:'Blue',status:'ACTIVE'},{name:'Red',status:'INACTIVE'}]},{name:'model',type:0,mandatory:false}];
  const current={product:{name:'Back glass',description:'Replacement back glass for a compatible phone.',parentSku:'GLASS',brand:{code:1,name:'Generic'},category:{code:10,name:'Phone accessories'},images:[{url:'https://example.com/glass.jpg',primary:true}],attributes:[]},variation:{id:variantId,sellerSku:'GLASS',variation:'Blue',attributes:[],businessClients:[{code:'jumia-ng',qc:{status:'APPROVED'},price:{currency:'NGN',localCurrency:'NGN',value:8000,localValue:8000}}]}};
  const api={variation:async()=>structuredClone(current),async *products(){yield existing?[{...current.product,variations:[current.variation]}]:[];},request:async(path,options={})=>{
    requests.push({path,options});
    if(options.method==='POST'){if(failWrite)throw new TypeError('fetch failed');return {feedId};}
    if(path==='/catalog/categories')return {categories:[category],page:{current:1,totalOfPages:1}};
    if(path==='/catalog/brands')return {brands:[{code:1,name:'Generic'}],page:{current:1,totalOfPages:1}};
    if(path==='/catalog/attribute-sets/'+attributeId)return {attributes};
    if(path==='/catalog/products')return {products:[{...current.product,variations:[current.variation]}]};
    throw Error('Unexpected endpoint '+path);
  },feedStatus:async()=>({status:'COMPLETED',failed:0})};
  store.set('sellerShop:'+shopId,{id:shopId,name:'Test shop',owner:user});store.set('sellerMembership:'+user,['sellerShop:'+shopId]);
  const tools=new SellerTools({store,owner:'100',config:{country:'NG',businessClient:'jumia-ng'},reply:async(chat,text,buttons)=>replies.push({chat,text,buttons}),getApi:()=>api,stock:async()=>7,photo:()=>undefined,telegram:async()=>true});
  t.after(()=>{store.close();rmSync(dir,{recursive:true,force:true});});
  const tap=async label=>{const button=replies.at(-1).buttons.flat().find(b=>b.text.includes(label));assert.ok(button,'button '+label);return tools.handle(user,user,'',button.callback_data);};
  return {tools,store,replies,requests,current,attributes,tap,api,setExisting:v=>existing=v,setFailure:v=>failWrite=v};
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
  await f.tools.handle(user,user,'','tools:catalog');await f.tap('Resume product');assert.match(f.replies.at(-1).text,/uncertain/);
  await createPreview(f);await f.tap('Confirm');assert.match(f.replies.at(-1).text,/already attempted/);assert.equal(f.requests.filter(r=>r.options.method==='POST').length,1);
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
