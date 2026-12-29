import {VALUE_COLUMNS,reportValueFields} from './reportValues';
import {formatMoney,formatPrice,baseUnitLabel} from '../../shared/productValues.ts';
import type {StockSummaryItem} from '../types/wms';
import type {ExportColumn} from './exportUtils';
import {loadStatus,STATUS_LABELS,type LoadItem,type LoadInvoice,type MountedLoad} from './loadSearch';
import {formatDateBR} from './formatters';
export type LoadReportType='invoices'|'products'|'invoiceProducts';
export const LOAD_REPORT_LABELS:Record<LoadReportType,string>={invoices:'Notas e destinatários',products:'Totais por produto',invoiceProducts:'Produtos por nota fiscal'};
const round=(n:number)=>Math.round(n*1e6)/1e6;
export function itemsForReport(load:MountedLoad,invoice:LoadInvoice){
 return load.items.filter(it=>it.invoiceKey?it.invoiceKey===invoice.invoiceKey:it.accessKey?Boolean(invoice.accessKey&&it.accessKey===invoice.accessKey):load.invoices.length===1||it.invoiceNumber===invoice.invoiceNumber);
}
function quantity(it:LoadItem){
 const factor=Number(it.qtyPerBox),hasFactor=Number.isFinite(factor)&&factor>0;
 const base=baseUnitLabel(it),stock=it.stockUnit||'CX';
 const units=it.nfConvertedUnits;
 if(units!==undefined&&Number.isFinite(Number(units)))return {qty:Number(units),unit:base,boxes:hasFactor?Number(units)/factor:undefined,factor:hasFactor?factor:undefined,converted:true};
 if(hasFactor){const qty=Number(it.xmlQty)*(it.xmlUnit===stock?factor:1);return {qty,unit:base,boxes:qty/factor,factor,converted:true};}
 return {qty:Number(it.xmlQty)||0,unit:it.xmlUnit||'Não informada',boxes:undefined,factor:undefined,converted:false};
}
export interface ProductReportRow {productId?:string;product:string;code:string;qty:number;unit:string;boxes?:number;factor?:number;quantityUnits?:number;warning:string}
export function productsForReport(items:LoadItem[]):ProductReportRow[]{
 const totals=new Map<string,ProductReportRow>();
 for(const item of items){
  const q=quantity(item),code=item.exitCode||item.entryCode||item.xmlProductCode||item.ean||'';
  const key=JSON.stringify([item.productId||[code,item.productName||item.xmlDescription],q.unit,q.converted]);
  const previous=totals.get(key);
  if(previous){previous.qty=round(previous.qty+q.qty);previous.quantityUnits=q.converted?previous.qty:undefined;if(previous.factor===q.factor&&previous.boxes!==undefined&&q.boxes!==undefined)previous.boxes=round(previous.boxes+q.boxes);else{previous.boxes=undefined;previous.warning='Embalagens diferentes ou conversão não registrada';}}
  else totals.set(key,{productId:item.productId,product:item.productName||item.xmlDescription||'Produto não informado',code,qty:round(q.qty),quantityUnits:q.converted?round(q.qty):undefined,unit:q.unit,boxes:q.boxes===undefined?undefined:round(q.boxes),factor:q.factor,warning:q.converted?'':'Quantidade original; conversão histórica não registrada'});
 }
 return [...totals.values()].sort((a,b)=>a.product.localeCompare(b.product,'pt-BR'));
}
export function priceLoadProduct(r:ProductReportRow,catalog:Map<string,StockSummaryItem>){const p=catalog.get(r.productId||'');const units=r.quantityUnits??(p&&r.unit===baseUnitLabel(p)?r.qty:undefined);return {...r,...reportValueFields(p,units)};}
export function loadReport(load:MountedLoad,type:LoadReportType,catalog=new Map<string,StockSummaryItem>()){
 const priced=(r:ProductReportRow)=>priceLoadProduct(r,catalog);
 const common={carga:load.loadNumber,placa:load.truckPlate||''};
 if(type==='invoices')return {columns:[{header:'Carga',key:'carga'},{header:'Placa',key:'placa'},{header:'Nota fiscal',key:'nota'},{header:'Emissão',key:'emissao'},{header:'Destino',key:'destino'},{header:'CNPJ/CPF',key:'documento'},{header:'Endereço',key:'endereco'},{header:'Situação',key:'situacao'},{header:'VALORES DOS PRODUTOS',key:'productValues'},{header:'TOTAL DOS ITENS (R$)',key:'quantityValue',format:'currency'}] as ExportColumn[],rows:load.invoices.map(i=>{const values=productsForReport(itemsForReport(load,i)).map(priced);return {...common,nota:i.invoiceNumber,emissao:formatDateBR(i.issueDate),situacao:STATUS_LABELS[loadStatus(load)],destino:i.recipientName,documento:i.recipientDoc,endereco:i.recipientAddress||'Não informado no XML',productValues:values.map(v=>`${v.product}: UN ${formatPrice(v.catalogUnitPrice)}; CX ${formatMoney(v.catalogBoxPrice)}; QTD ${formatMoney(v.quantityValue)}; ESTOQUE ATUAL ${formatMoney(v.currentStockValue)}`).join(' | '),quantityValue:values.some(v=>v.quantityValue===null)?null:Math.round(values.reduce((s,v)=>s+(v.quantityValue||0),0)*100)/100};})};
 const columns=[{header:'Carga',key:'carga'},...(type==='invoiceProducts'?[{header:'Nota fiscal',key:'nota'},{header:'Destino',key:'destino'}]:[]),{header:'Código',key:'code'},{header:'Produto',key:'product'},{header:'Quantidade total',key:'qty'},{header:'Unidade',key:'unit'},{header:'Caixas',key:'boxes'},{header:'Observação',key:'warning'},...VALUE_COLUMNS];
 const rows=type==='products'?productsForReport(load.items).map(r=>({...common,...priced(r)})):load.invoices.flatMap(i=>productsForReport(itemsForReport(load,i)).map(r=>({...common,nota:i.invoiceNumber,destino:i.recipientName,...priced(r)})));
 return {columns,rows};
}
