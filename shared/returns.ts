import {catalogPrices,moneyTotal,optionalPrice,baseUnitLabel,type PriceProduct} from './productValues.ts';
export const RETURN_REASONS=['FALTA CAIXA LACRADA','MERCADORIA IMPRÓPRIA','VENCIDO','FALTA NO CARREGAMENTO','DEVOLUÇÃO ESTOQUE','AVARIA-GDA','NF INDUSTRIA','LOTE','DEBITA GDA','VALOR DO PRODUTO'] as const;
export type ReturnPool='normal'|'resale'|'improper';
export interface ReturnInput {returnReference?:string;returnReason?:string;returnToStock?:boolean;returnStockPool?:ReturnPool|null;xmlUnitPrice?:number|null;xmlLineTotal?:number|null;xmlPriceQty?:number;xmlPriceUnit?:string}
export interface ReturnInfo extends ReturnInput {isReturn:true;returnReference:string;returnReason:string;returnToStock:boolean;returnStockPool:ReturnPool|null;returnQuantityUnits:number;returnQuantityBoxes:number;returnQty:number;returnUnit:string;returnPricePerUnit:number|null;returnUnitPrice:number|null;returnLineTotal:number|null;returnPriceSource:'XML'|'CADASTRO'|'NÃO INFORMADO'}
const normalize=(s:unknown)=>String(s||'').normalize('NFD').replace(/[\u0300-\u036f]/g,'').trim().toUpperCase();
export const isReturnType=(s:unknown)=>normalize(s).includes('DEVOLUCAO');
export const isNonStockReturn=(r:{isReturn?:boolean;returnToStock?:boolean})=>r.isReturn===true&&r.returnToStock===false;
export function returnInfo(raw:ReturnInput,entryType:string,p:PriceProduct&{stockUnit:string},qty:number,unit:string):ReturnInfo|undefined {
 if(!isReturnType(entryType))return undefined;
 const reference=String(raw.returnReference||'').trim().toUpperCase(),reason=RETURN_REASONS.find(r=>normalize(r)===normalize(raw.returnReason));
 if(!reference||reference.length>100)throw new Error('Informe a nota de saída referenciada na devolução (até 100 caracteres).');
 if(!reason)throw new Error('Selecione um motivo de devolução válido para cada item.');
 if(typeof raw.returnToStock!=='boolean')throw new Error('Informe se o item da devolução retorna ao estoque.');
 if(raw.returnToStock&&!['normal','resale','improper'].includes(String(raw.returnStockPool)))throw new Error('Selecione NORMAL, GDA ou IMPRÓPRIO para o retorno do item.');
 const factor=Number(p.qtyPerBox)>0?Number(p.qtyPerBox):1;
 const units=Number((qty*(unit.toUpperCase()===p.stockUnit.toUpperCase()?factor:1)).toFixed(6));
 const xml=optionalPrice(raw.xmlUnitPrice,'Valor unitário do XML'),total=optionalPrice(raw.xmlLineTotal,'Valor total do item no XML');
 const xmlQty=Number(raw.xmlPriceQty)||qty,xmlUnit=raw.xmlPriceUnit||unit;
 const xmlPrice=xml??(total!==null&&xmlQty>0?Number((total/xmlQty).toFixed(10)):null);
 const base=xmlPrice!==null?Number((xmlPrice/(xmlUnit.toUpperCase()===p.stockUnit.toUpperCase()?factor:1)).toFixed(10)):catalogPrices(p).pricePerUnit;
 const line=xmlPrice!==null&&total!==null&&qty===xmlQty&&unit===xmlUnit?total:moneyTotal(units,base);
 const commercialPrice=base===null?null:xmlPrice!==null&&normalize(unit)===normalize(xmlUnit)?xmlPrice:normalize(unit)===normalize(p.stockUnit)?moneyTotal(factor,base):base;
 return {xmlUnitPrice:xml,xmlLineTotal:total,xmlPriceQty:xmlQty,xmlPriceUnit:xmlUnit,isReturn:true,returnReference:reference,returnReason:reason,returnToStock:raw.returnToStock,returnStockPool:raw.returnToStock?raw.returnStockPool!:null,returnQuantityUnits:units,returnQuantityBoxes:Number((units/factor).toFixed(4)),returnQty:qty,returnUnit:unit,returnPricePerUnit:base,returnUnitPrice:commercialPrice,returnLineTotal:line,returnPriceSource:xmlPrice!==null?'XML':base!==null?'CADASTRO':'NÃO INFORMADO'};
}
/** Preserve a frozen unit value when a physical count splits the item into lots. */
export function splitReturn(info:ReturnInfo|undefined,qty:number,unit:string,stockUnit:string,factor:number,allocation?:{totalUnits:number;offsetUnits:number}):ReturnInfo|undefined {
 if(!info)return undefined;
 const units=Number((qty*(unit.toUpperCase()===stockUnit.toUpperCase()?factor:1)).toFixed(6));
 const totalUnits=allocation?.totalUnits??units;
 const amount=totalUnits===info.returnQuantityUnits?info.returnLineTotal:moneyTotal(totalUnits,info.returnPricePerUnit);
 const cents=amount===null?null:Math.round(amount*100);
 const offset=allocation?.offsetUnits??0;
 const line=cents===null?null:totalUnits===0?0:(Math.round(cents*Math.min(offset+units,totalUnits)/totalUnits)-Math.round(cents*offset/totalUnits))/100;
 return {...info,returnQty:qty,returnUnit:unit,returnQuantityUnits:units,returnQuantityBoxes:Number((units/factor).toFixed(4)),returnUnitPrice:info.returnPricePerUnit===null?null:normalize(unit)===normalize(info.returnUnit)&&info.returnUnitPrice!==null?info.returnUnitPrice:normalize(unit)===normalize(stockUnit)?moneyTotal(factor,info.returnPricePerUnit):info.returnPricePerUnit,returnLineTotal:line};
}

export function returnInput(raw:ReturnInput):ReturnInput {return {returnReference:raw.returnReference,returnReason:raw.returnReason,returnToStock:raw.returnToStock,returnStockPool:raw.returnStockPool,xmlUnitPrice:raw.xmlUnitPrice,xmlLineTotal:raw.xmlLineTotal,xmlPriceQty:raw.xmlPriceQty,xmlPriceUnit:raw.xmlPriceUnit};}

/** A recorded value (including zero) is immutable; unpriced records can use today's catalog explicitly. */
export function returnValuation(entry:Record<string,any>,product:(PriceProduct&{stockUnit?:string})|undefined){
 const f=Number(product?.qtyPerBox)||1,qty=Number(entry.returnQty??entry.originalQty??0),unit=String(entry.returnUnit||entry.unitUsed||'UN').toUpperCase();
 const units=Number(entry.returnQuantityUnits??entry.convertedUnits??Number(entry.convertedQty||0)*f);
 const ratio=qty>0?units/qty:unit===(product?.stockUnit||'CX')?f:1;
 const hasSnapshot=Boolean(entry.isReturn)&&[entry.returnPricePerUnit,entry.returnUnitPrice,entry.returnLineTotal].some(v=>v!==null&&v!==undefined);
 let price:number|null,total:number|null,base:number|null,source:string;
 if(hasSnapshot){
  base=entry.returnPricePerUnit??null;
  price=entry.returnUnitPrice??(base!==null?Number((base*ratio).toFixed(10)):entry.returnLineTotal!==null&&entry.returnLineTotal!==undefined&&qty>0?Number((entry.returnLineTotal/qty).toFixed(10)):null);
  total=entry.returnLineTotal??moneyTotal(qty,price);
  if(base===null&&price!==null&&ratio>0)base=Number((price/ratio).toFixed(10));
  source=String(entry.returnPriceSource||'VALOR DO LANÇAMENTO');
  if(price!==null&&source.startsWith('CADASTRO')&&unit===(product?.stockUnit||'CX'))price=moneyTotal(1,price);
 }else{
  base=product?catalogPrices(product).pricePerUnit:null;price=base===null?null:unit===(product?.stockUnit||'CX')?moneyTotal(ratio,base):Number((base*ratio).toFixed(10));total=moneyTotal(units,base);
  source=base===null?'NÃO INFORMADO':'CADASTRO ATUAL — SEM VALOR NO LANÇAMENTO';
 }
 const historicalFactor=unit===(product?.stockUnit||'CX')&&ratio>0?ratio:Number(entry.conversionFactor)>1?Number(entry.conversionFactor):f;
 return {price,total,priceSource:source,calculationQty:source==='XML'?qty:units,calculationUnit:source==='XML'?unit:product?baseUnitLabel(product):'UN',calculationPrice:source==='XML'?price:base,baseUnitPrice:base,boxPrice:unit===(product?.stockUnit||'CX')?price:moneyTotal(historicalFactor,base),qty,unit,quantityUnits:units};
}
