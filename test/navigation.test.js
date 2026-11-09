import test from 'node:test';
import assert from 'node:assert/strict';
import { Navigation, navigationRoute } from '../src/navigation.js';
const back = keyboard => keyboard.flat().find(button=>button.text==='⬅️ Back').callback_data;
const dashboard = [[{text:'Dashboard',callback_data:'home:menu'}]];

test('Back walks the prior menus and preserves the exact order filter or page route',()=>{
  const nav=new Navigation();
  const root=nav.enter('1','/start');assert.equal(nav.keyboard('1',dashboard,root).flat().length,1);
  nav.enter('1','tools:orderMenu');nav.enter('1','seller:page:private-filter-page');
  let context=nav.enter('1','seller:item:private-order');
  const keyboard=nav.keyboard('1',dashboard,context);
  assert.equal(keyboard[0].length,2);assert.equal(nav.follow('1',back(keyboard)),'seller:page:private-filter-page');
  context=nav.enter('1','seller:page:private-filter-page');
  assert.equal(nav.follow('1',back(nav.keyboard('1',dashboard,context))),'tools:orderMenu');
});
test('write and verification actions cannot be replayed through Back',()=>{
  const nav=new Navigation();nav.enter('1','tools:catalog');
  for(const action of ['tools:catalogSubmit:token','seller:confirmStock:token','seller:fulfill:token','bulk:confirm:id:token','tools:resendVerify','tools:confirmDisconnect:token','tools:billingGiftConfirm:token','tools:billingApprove:token']) {
    assert.equal(navigationRoute(action),undefined);
    const context=nav.enter('1',action);
    assert.equal(nav.follow('1',back(nav.keyboard('1',dashboard,context))),'tools:catalog');
  }
});
test('Back is user-bound, expires safely, has bounded storage and cannot cross a restart',()=>{
  let now=1;const nav=new Navigation({now:()=>now,ttl:10,capacity:2});
  nav.enter('1','tools:settings');const context=nav.enter('1','tools:schedule');
  const callback=back(nav.keyboard('1',dashboard,context));
  assert.equal(nav.follow('2',callback),'home:menu');
  now=20;assert.equal(nav.follow('1',callback),'home:menu');
  assert.equal(new Navigation().follow('1',callback),'home:menu');
  for(let i=0;i<20;i++){const c=nav.enter(String(i),'tools:settings');nav.keyboard(String(i),dashboard,c);}
  assert.ok(nav.histories.size<=2);assert.ok(nav.targets.size<=8);
});
test('background replies keep request history intact and existing form Back controls are preserved',()=>{
  const nav=new Navigation();nav.enter('1','tools:settings');nav.enter('1','tools:schedule');
  nav.keyboard('1',dashboard);
  assert.deepEqual(nav.histories.get('1'),['home:menu','tools:settings','tools:schedule']);
  const rows=[[{text:'⬅️ Back',callback_data:'tools:catalogBack:private'}]];
  assert.deepEqual(nav.keyboard('1',rows,nav.enter('1','tools:catalog')),rows);
});
test('settings subpages and guided forms return to their immediate parent without duplicate home buttons',()=>{
  for(const route of ['health','review','summary','support','connect','disconnect','demo','labelCenter']){
    const nav=new Navigation();nav.enter('1','tools:settings');
    const context=nav.enter('1','tools:'+route);
    const keys=nav.keyboard('1',[[{text:'Seller tools',callback_data:'tools:home'}],...dashboard],context);
    assert.equal(keys.flat().filter(b=>['home:menu','tools:home'].includes(b.callback_data)).length,1);
    assert.equal(nav.follow('1',back(keys)),'tools:settings');
  }
});
