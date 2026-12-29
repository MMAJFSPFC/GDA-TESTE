import {test} from 'node:test';
import assert from 'node:assert/strict';
import {pricesForWrite,moneyTotal,stockValues} from '../shared/productValues.ts';
import {returnInfo,splitReturn,RETURN_REASONS} from '../shared/returns.ts';
import {parseNfeXml} from '../server/nfeParser.ts';

test('preços opcionais preservam zero, convertem caixa/unidade e validam consistência',()=>{
 assert.deepEqual(pricesForWrite({},50),{pricePerUnit:null,pricePerBox:null});
 assert.deepEqual(pricesForWrite({pricePerBox:100},50),{pricePerUnit:2,pricePerBox:100});
 assert.deepEqual(pricesForWrite({pricePerUnit:0},50),{pricePerUnit:0,pricePerBox:0});
 assert.deepEqual(pricesForWrite({},25,{pricePerUnit:2,pricePerBox:100}),{pricePerUnit:2,pricePerBox:50});
 assert.throws(()=>pricesForWrite({pricePerUnit:2,pricePerBox:99},50),/corresponder/);
 for(const raw of [-1,NaN,Infinity,true,{},10000001])assert.throws(()=>pricesForWrite({pricePerUnit:raw},50));
 assert.equal(moneyTotal(3,0.1),0.3);
 assert.equal(stockValues({pricePerUnit:2,qtyPerBox:50,currentBalanceUnits:50,resaleBalanceUnits:20,improperBalanceUnits:5}).stockValue,150);
 assert.equal(stockValues({}).stockValue,null);
});

test('devolução valida escolhas, conserva o XML e distribui centavos sem perder o total',()=>{
 const p={qtyPerBox:50,stockUnit:'CX',pricePerUnit:10};
 const raw={returnReference:'123',returnReason:'vencido',returnToStock:false,xmlUnitPrice:0.3333,xmlLineTotal:1,xmlPriceQty:3,xmlPriceUnit:'UN'};
 const info=returnInfo(raw,'DEVOLUÇÃO',p,3,'UN')!;
 assert.equal(info.returnReason,'VENCIDO');assert.equal(info.returnPriceSource,'XML');assert.equal(info.returnLineTotal,1);
 assert.equal(info.returnStockPool,null);
 const values=[0,1,2].map(offset=>splitReturn(info,1,'UN','CX',50,{totalUnits:3,offsetUnits:offset})!.returnLineTotal);
 assert.deepEqual(values,[0.33,0.34,0.33]);
 assert.equal(splitReturn(info,2,'UN','CX',50)!.returnLineTotal,0.67);
 assert.equal(returnInfo({...raw,xmlUnitPrice:null,xmlLineTotal:null},'Devolução',p,1,'CX')!.returnLineTotal,500);
 for(const change of [{returnReference:''},{returnReason:'OUTRO'},{returnToStock:undefined},{returnToStock:true,returnStockPool:'errado'}])assert.throws(()=>returnInfo({...raw,...change} as any,'Devolução',p,3,'UN'));
 assert.ok(RETURN_REASONS.every(r=>r===r.toUpperCase()));
 assert.equal(returnInfo({} as any,'Compra',p,1,'UN'),undefined);
});

test('parser NF-e conserva preço zero, ausência e rateio de valor entre lotes',()=>{
 const xml=(value:string,lots='')=>`<NFe><infNFe Id="NFe${'1'.repeat(44)}" versao="4.00"><ide><nNF>9001</nNF><dhEmi>2020-01-01T12:00:00-03:00</dhEmi><tpNF>0</tpNF></ide><emit><xNome>TESTE</xNome></emit><dest><xNome>TESTE</xNome></dest><det nItem="1"><prod><cProd>P</cProd><xProd>PRODUTO TESTE</xProd><uCom>UN</uCom><qCom>3</qCom>${value}${lots}</prod></det></infNFe></NFe>`;
 const zero=parseNfeXml('teste.xml',xml('<vUnCom>0</vUnCom><vProd>0</vProd>') );assert.equal(zero.items[0].xmlUnitPrice,0);
 const missing=parseNfeXml('teste.xml',xml('') );assert.equal(missing.items[0].xmlUnitPrice,null);
 const split=parseNfeXml('teste.xml',xml('<vUnCom>0.3333</vUnCom><vProd>1</vProd>','<rastro><nLote>A</nLote><qLote>1</qLote></rastro><rastro><nLote>B</nLote><qLote>2</qLote></rastro>') );
 assert.equal(split.items.length,2);assert.equal(split.items.reduce((s,i)=>s+(i.xmlLineTotal||0),0),1);
 assert.throws(()=>parseNfeXml('teste.xml',xml('<vUnCom>-1</vUnCom>') ));
});

test('devolução usa preço por unidade/caixa coerente e preenche somente preço antes ausente',async()=>{
 const {returnValuation}=await import('../shared/returns.ts');
 const p={qtyPerBox:12,stockUnit:'CX',pricePerUnit:2.5,pricePerBox:30};
 for(const [qty,unit,expectedPrice,expectedTotal] of [[24,'UN',2.5,60],[2,'CX',30,60],[0.5,'CX',30,15]] as const){
  const info=returnInfo({returnReference:'123',returnReason:'LOTE',returnToStock:false},'Devolução',p,qty,unit)!;
  const value=returnValuation({...info,conversionFactor:unit==='CX'?1:12},p);assert.equal(value.price,expectedPrice);assert.equal(value.total,expectedTotal);
  assert.equal(returnValuation(info,{...p,pricePerUnit:99}).total,expectedTotal);
 }
 const noPrice=returnInfo({returnReference:'123',returnReason:'LOTE',returnToStock:false},'Devolução',{...p,pricePerUnit:null,pricePerBox:null},2,'CX')!;
 assert.equal(returnValuation(noPrice,{...p,pricePerUnit:null,pricePerBox:null}).total,null);
 assert.equal(returnValuation(noPrice,p).total,60);assert.match(returnValuation(noPrice,p).priceSource,/CADASTRO ATUAL/);
 const free=returnInfo({returnReference:'123',returnReason:'LOTE',returnToStock:false,xmlUnitPrice:0,xmlLineTotal:0},'Devolução',p,2,'CX')!;assert.equal(returnValuation(free,p).total,0);
});

test('devolução de caixa elimina resíduo decimal do cadastro sem arredondar preço fiscal do XML',async()=>{
 const {returnValuation}=await import('../shared/returns.ts');
 const p={stockUnit:'CX',qtyPerBox:12,pricePerUnit:2.5416666667,pricePerBox:30.50};
 const raw={returnReference:'123',returnReason:'LOTE',returnToStock:false};
 const recorded=returnInfo(raw,'Devolução',p,2,'CX')!;assert.equal(recorded.returnUnitPrice,30.5);assert.equal(returnValuation(recorded,p).price,30.5);assert.equal(returnValuation(recorded,p).total,61);
 const old={...recorded,returnUnitPrice:30.5000000004};assert.equal(returnValuation(old,p).price,30.5);assert.equal(old.returnUnitPrice,30.5000000004);
 const fiscal=returnInfo({...raw,xmlUnitPrice:0.3333,xmlLineTotal:0.67,xmlPriceQty:2,xmlPriceUnit:'CX'},'Devolução',p,2,'CX')!;assert.equal(returnValuation(fiscal,p).price,0.3333);assert.equal(returnValuation(fiscal,p).total,0.67);
});
