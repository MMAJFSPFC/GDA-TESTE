export interface PriceProduct {entryUnit?:string;stockUnit?:string;pricePerUnit?:number|null;pricePerBox?:number|null;qtyPerBox?:number;currentBalanceUnits?:number;improperBalanceUnits?:number;resaleBalanceUnits?:number;currentBalance?:number;improperBalance?:number;resaleBalance?:number}
export function optionalPrice(raw:unknown,label='Valor'):number|null {
 if(raw===undefined||raw===null||(typeof raw==='string'&&raw.trim()===''))return null;
 if(typeof raw==='boolean'||typeof raw==='object')throw new Error(`${label} inválido.`);
 const n=Number(raw);if(!Number.isFinite(n)||n<0||n>10000000)throw new Error(`${label} deve ser um número entre 0 e 10.000.000.`);
 return Number(n.toFixed(10));
}
/** Decimal arithmetic: quantities have 6 decimals; prices have 10, totals have cents. */
export function moneyTotal(qty:number,price:number|null|undefined):number|null {
 if(price===undefined||price===null||!Number.isFinite(price)||price<0||!Number.isFinite(qty)||Math.abs(qty)>=1e21)return null;
 const a=BigInt(Math.abs(qty).toFixed(6).replace('.','')),b=BigInt(price.toFixed(10).replace('.',''));
 const divisor=10n**14n;const cents=(a*b+divisor/2n)/divisor;
 if(cents>BigInt(Number.MAX_SAFE_INTEGER))return null;
 return Number(cents)*(qty<0?-1:1)/100;
}
export function catalogPrices(p:PriceProduct){
 const factor=Number(p.qtyPerBox)>0?Number(p.qtyPerBox):1;
 const unit=p.pricePerUnit??(p.pricePerBox===null||p.pricePerBox===undefined?null:Number((p.pricePerBox/factor).toFixed(10)));
 return {pricePerUnit:unit,pricePerBox:unit===null?null:moneyTotal(factor,unit)};
}
export function pricesForWrite(raw:Record<string,unknown>,factor:number,existing:PriceProduct={}){
 const u=Object.hasOwn(raw,'pricePerUnit'),b=Object.hasOwn(raw,'pricePerBox');
 if(!u&&!b)return catalogPrices({...existing,qtyPerBox:factor});
 const unit=u?optionalPrice(raw.pricePerUnit,'Valor por unidade'):null,box=b?optionalPrice(raw.pricePerBox,'Valor por caixa'):null;
 if(unit===null&&box===null)return {pricePerUnit:null,pricePerBox:null};
 if(unit!==null&&box!==null&&moneyTotal(factor,unit)!==moneyTotal(1,box))throw new Error('O valor da caixa deve corresponder ao valor da unidade multiplicado pela quantidade por caixa.');
 const result=catalogPrices({pricePerUnit:unit??Number((box!/factor).toFixed(10)),qtyPerBox:factor});
 optionalPrice(result.pricePerBox,'Valor por caixa');return result;
}
export function stockValues(p:PriceProduct){
 const prices=catalogPrices(p),factor=Number(p.qtyPerBox)>0?Number(p.qtyPerBox):1;
 const normal=Number(p.currentBalanceUnits??Number(p.currentBalance||0)*factor),gda=Number(p.resaleBalanceUnits??Number(p.resaleBalance||0)*factor),improper=Number(p.improperBalanceUnits??Number(p.improperBalance||0)*factor);
 return {...prices,normalStockValue:moneyTotal(normal,prices.pricePerUnit),gdaStockValue:moneyTotal(gda,prices.pricePerUnit),improperStockValue:moneyTotal(improper,prices.pricePerUnit),stockValue:moneyTotal(normal+gda+improper,prices.pricePerUnit)};
}
export const formatMoney=(value:number|null|undefined)=>value===null||value===undefined?'NÃO INFORMADO':new Intl.NumberFormat('pt-BR',{style:'currency',currency:'BRL'}).format(value);
export const formatPrice=(value:number|null|undefined)=>value===null||value===undefined?'NÃO INFORMADO':new Intl.NumberFormat('pt-BR',{style:'currency',currency:'BRL',minimumFractionDigits:2,maximumFractionDigits:10}).format(value);

/** Canonical stock units are never boxes, including legacy CX/CX registrations. */
export function baseUnitLabel(p:{entryUnit?:string;stockUnit?:string}){const entry=String(p.entryUnit||'UN').trim().toUpperCase(),stock=String(p.stockUnit||'CX').trim().toUpperCase();return entry===stock?'UN':entry;}
