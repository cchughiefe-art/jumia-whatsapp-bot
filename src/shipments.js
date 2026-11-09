import { createHash } from 'node:crypto';
import { queueCancellation, queueOrderUpdate, activeShop } from './cancellations.js';
export const shipmentStatuses = { PENDING:'Pending', READY_TO_SHIP:'Ready to ship', SHIPPED:'Shipped', DELIVERED:'Delivered', FAILED:'Delivery failed', RETURNED:'Returned', CANCELED:'Cancelled' };
export const orderStatus = value => {const status=String(value||'UNKNOWN').toUpperCase().replaceAll('-','_');return status==='CANCELLED'?'CANCELED':status;};
export function observeShipment(store, shop, orderId, number, items, now=Date.now()) {
  const uuid=/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
  if (!activeShop(store,shop)||!uuid.test(orderId)||!Array.isArray(items) || !items.length || items.some(item=>item.shopId?.toLowerCase()!==shop.id||!uuid.test(item.id||''))) throw Error('Shipment items could not be verified for this shop');
  const states=items.map(item=>({id:item.id,status:orderStatus(item.status),tracking:item.trackingNumber||null})).sort((a,b)=>String(a.id).localeCompare(String(b.id)));
  const fingerprint=createHash('sha256').update(JSON.stringify(states)).digest('hex');
  const key='shipment:'+shop.id+':'+orderId;
  return store.transaction(()=>{
    const saved=store.get(key),previous=(!saved?.owner||saved.owner===shop.owner)?saved:undefined;
    const same=previous?.fingerprint===fingerprint;
    const event={at:now,states};
    const record={...previous,owner:shop.owner,fingerprint,number,checkedAt:now,updatesVersion:2,
      sequence:same?previous.sequence:(previous?.sequence||0)+1,
      history:same?previous.history:[...(previous?.history||[]),event].slice(-20)};
    const oldStates=previous?.history?.at(-1)?.states||[];
    const removed=states.filter(item=>item.status==='CANCELED'),oldRemoved=oldStates.filter(item=>orderStatus(item.status)==='CANCELED');
    const cancellationChanged=JSON.stringify(removed.map(x=>x.id))!==JSON.stringify(oldRemoved.map(x=>x.id));
    const legacyId=previous&&!previous.updatesVersion?'shipment:'+shop.id+':'+orderId+':'+previous.sequence:undefined;
    const cancellationEvent=removed.length&&(!previous||cancellationChanged||
      (same&&(previous.lastUpdate==='cancellation'||!previous.updatesVersion)));
    if(cancellationEvent){
      const hadCancellation=previous?.history?.some(event=>event.states.some(item=>orderStatus(item.status)==='CANCELED'));
      record.cancellationId=same?previous.cancellationId:hadCancellation&&previous.updatesVersion?record.sequence:undefined;
      queueCancellation(store,shop,orderId,number,items,now,{legacyId:same?legacyId:undefined,eventId:record.cancellationId});record.lastUpdate='cancellation';
    }
    const initialStatus=states.some(item=>!['PENDING','READY_TO_SHIP','UNKNOWN'].includes(item.status));
    const statusKey='shipmentEvent:'+shop.id+':'+orderId+':'+record.sequence;
    // A baseline Pending/Ready order is announced by the new-order pipeline.
    // Every later item-status or tracking change is automatic and unmetered.
    if(!cancellationEvent&&((!same&&previous)||(!previous&&initialStatus)||
      (same&&(previous.lastUpdate==='status'||(!previous.updatesVersion&&initialStatus))))) {
      const lines=['Jumia order update · '+shop.name,'Order '+number,'Status: '+[...new Set(states.map(item=>shipmentStatuses[item.status]||item.status))].join(', '),
        ...items.map(item=>[item.product?.name||item.product?.sellerSku||'Item',item.product?.variation,shipmentStatuses[orderStatus(item.status)]||item.status||'Unknown',item.trackingNumber?'Tracking: '+item.trackingNumber:null].filter(Boolean).join(' · ')),
        'Open Orders for the latest details. This update uses no order credit.'];
      queueOrderUpdate(store,shop,orderId,number,lines.join('\n').slice(0,1800),statusKey,'status',now,same?legacyId:undefined);
      record.lastUpdate='status';
    }
    store.set(key,record);
    return record;
  });
}
export function shipmentDetails(record, items) {
  const packages=[...new Set(items.map(i=>i.trackingNumber).filter(Boolean))];
  const lines=['Shipment tracking',packages.length?'Tracking number'+(packages.length>1?'s':'')+': '+packages.join(', '):'Tracking number: not provided by Jumia'];
  if(record?.history?.length){lines.push('\nStatus history observed by this bot:');for(const event of record.history.slice(-6))lines.push(new Date(event.at).toLocaleString('en-GB',{timeZone:'Africa/Lagos'})+' WAT · '+[...new Set(event.states.map(s=>shipmentStatuses[orderStatus(s.status)]||s.status))].join(', '));}
  lines.push('\nRefresh checks Jumia again. Courier scan locations and delivery estimates are not supplied by this integration.');
  return lines.join('\n');
}

