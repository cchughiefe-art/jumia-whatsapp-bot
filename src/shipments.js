import { createHash } from 'node:crypto';
import { queueCancellation } from './cancellations.js';
export const shipmentStatuses = { PENDING:'Pending', READY_TO_SHIP:'Ready to ship', SHIPPED:'Shipped', DELIVERED:'Delivered', FAILED:'Delivery failed', RETURNED:'Returned', CANCELED:'Cancelled' };
export function observeShipment(store, shop, orderId, number, items, now=Date.now()) {
  if (!Array.isArray(items) || !items.length || items.some(item=>item.shopId?.toLowerCase()!==shop.id)) throw Error('Shipment items could not be verified for this shop');
  const states=items.map(item=>({id:item.id,status:item.status||'UNKNOWN',tracking:item.trackingNumber||null})).sort((a,b)=>String(a.id).localeCompare(String(b.id)));
  const fingerprint=createHash('sha256').update(JSON.stringify(states)).digest('hex');
  const key='shipment:'+shop.id+':'+orderId;
  return store.transaction(()=>{
    const previous=store.get(key);
    if(previous?.fingerprint===fingerprint)return previous;
    const event={at:now,states};
    const record={fingerprint,number,sequence:(previous?.sequence||0)+1,history:[...(previous?.history||[]),event].slice(-20)};
    store.set(key,record);
    const watch=(store.get('shipmentWatches')||[]).find(w=>w.shopId===shop.id&&w.orderId===orderId&&w.owner===shop.owner&&w.expires>now);
    const destination=store.get('sellerAlert:'+shop.id)?.jid;
    const oldStates=previous?.history?.at(-1)?.states||[];
    const newCancellation=states.some(item=>['CANCELED','CANCELLED'].includes(item.status)&&!oldStates.some(old=>old.id===item.id&&['CANCELED','CANCELLED'].includes(old.status)));
    const cancellationHandled=newCancellation&&queueCancellation(store,shop,orderId,number,items,now);
    if(previous&&watch&&destination&&!cancellationHandled)store.queueNotification('shipment:'+shop.id+':'+orderId+':'+record.sequence,shop.id,{
      owner:shop.owner,jid:destination,watchOrderId:orderId,text:'Shipment update · '+shop.name+'\nOrder '+number+'\n\n'+items.map(item=>[item.product?.name||item.product?.sellerSku||'Item',shipmentStatuses[item.status]||item.status||'Unknown',item.trackingNumber?'Tracking: '+item.trackingNumber:null].filter(Boolean).join(' · ')).join('\n'),photos:[]
    },now);
    return record;
  });
}
export function shipmentDetails(record, items) {
  const packages=[...new Set(items.map(i=>i.trackingNumber).filter(Boolean))];
  const lines=['Shipment tracking',packages.length?'Tracking number'+(packages.length>1?'s':'')+': '+packages.join(', '):'Tracking number: not provided by Jumia'];
  if(record?.history?.length){lines.push('\nStatus history observed by this bot:');for(const event of record.history.slice(-6))lines.push(new Date(event.at).toISOString()+' · '+[...new Set(event.states.map(s=>shipmentStatuses[s.status]||s.status))].join(', '));}
  lines.push('\nRefresh checks Jumia again. Courier scan locations and delivery estimates are not supplied by this integration.');
  return lines.join('\n');
}

