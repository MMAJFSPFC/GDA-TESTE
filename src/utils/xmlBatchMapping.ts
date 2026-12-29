/** Batch-local reconciliation. Product codes are scoped to the XML issuer, never global. */
export interface XmlIdentity { ean?:string; code?:string; description?:string; issuer?:string }
export interface MappingRow { id:string; identity:XmlIdentity; productId:string; mappingSource?:string }
const text=(s?:string)=>String(s||'').normalize('NFD').replace(/[\u0300-\u036f]/g,'').trim().toUpperCase().replace(/\s+/g,' ');
const gtin=(s?:string)=>{const n=String(s||'').trim();return /^(?:\d{8}|\d{12}|\d{13}|\d{14})$/.test(n)&&!/^0+$/.test(n)?n:'';};
export function sameXmlProduct(a:XmlIdentity,b:XmlIdentity):boolean {
 const x=gtin(a.ean),y=gtin(b.ean);
 if(x&&y)return x===y;
 const issuer=text(a.issuer);if(!issuer||issuer!==text(b.issuer))return false;
 const ac=text(a.code),bc=text(b.code);
 if(ac||bc)return Boolean(ac&&ac===bc);
 // A description alone cannot connect a known GTIN to an item without a GTIN.
 if(x||y)return false;
 return Boolean(text(a.description)&&text(a.description)===text(b.description));
}
export function batchMappingTargets(rows:MappingRow[],targetId:string,productId:string):Set<string>{
 const target=rows.find(r=>r.id===targetId);if(!target)return new Set();
 const group=rows.filter(r=>sameXmlProduct(target.identity,r.identity));
 // An exact description without an issuer code is insufficient when the batch contradicts it.
 const descriptionOnly=!gtin(target.identity.ean)&&!text(target.identity.code);
 const ambiguous=descriptionOnly&&group.some(r=>r.id!==targetId&&r.productId&&r.productId!==productId&&r.mappingSource!==targetId);
 return new Set([targetId,...(ambiguous?[]:group.filter(r=>!r.productId||r.mappingSource===targetId).map(r=>r.id))]);
}
