import test from 'node:test';
import assert from 'node:assert/strict';
import { TelegramPanels, editFailure } from '../src/telegram-panels.js';

test('long panel pages retain every character, use bounded callback data and reject other accounts or changed access',()=>{
  let access='owner',now=1000;const panels=new TelegramPanels({access:()=>access,now:()=>now});
  const text='Text 🌍 '.repeat(1000),keyboard=[[{text:'Confirm',callback_data:'confirm'}],[{text:'⬅️ Back',callback_data:'home:menu'}]];
  let screen=panels.prepare('200',text,keyboard),rebuilt='';
  while(true){
    rebuilt+=screen.text.slice(screen.text.indexOf('\n\n')+2);assert.ok(screen.text.length<=4096);
    assert.ok(screen.keyboard.flat().every(b=>Buffer.byteLength(b.callback_data)<=64));
    const next=screen.keyboard.flat().find(b=>b.text==='Next text');if(!next)break;
    assert.throws(()=>panels.page('300',next.callback_data),/expired/);
    screen=panels.page('200',next.callback_data);
  }
  assert.equal(rebuilt,text);assert.ok(screen.keyboard.flat().some(b=>b.text==='Confirm'));
  const previous=screen.keyboard.flat().find(b=>b.text==='Previous text').callback_data;
  access='revoked';assert.throws(()=>panels.page('200',previous),/access changed/);
  access='owner';now+=600001;assert.throws(()=>panels.page('200',previous),/expired/);
});

test('edit fallback recognises only unavailable messages; unchanged edits and unrelated errors remain distinct',()=>{
  assert.equal(editFailure('Bad Request: message is not modified'),'unchanged');
  assert.equal(editFailure("Bad Request: message can't be edited"),'unavailable');
  assert.equal(editFailure('Bad Request: message to edit not found'),'unavailable');
  assert.equal(editFailure('Bad Request: BUTTON_DATA_INVALID'),undefined);
  assert.equal(editFailure('Too Many Requests: retry after 20'),undefined);
});
