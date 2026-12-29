import {test} from 'node:test';
import assert from 'node:assert/strict';
import {batchMappingTargets,sameXmlProduct,type MappingRow} from '../src/utils/xmlBatchMapping.ts';
import {loadReport,productsForReport,itemsForReport} from '../src/utils/loadReports.ts';
import type {MountedLoad} from '../src/utils/loadSearch.ts';
test('reconciliação por EAN ou código do emitente cobre o lote, preservando vínculos resolvidos',()=>{
 const rows:MappingRow[]=[{id:'a',identity:{code:'123',issuer:'1122',description:'Arroz'},productId:''},{id:'b',identity:{code:'123',issuer:'1122',description:'Arroz'},productId:''},{id:'c',identity:{code:'123',issuer:'9999'},productId:''},{id:'d',identity:{code:'123',issuer:'1122'},productId:'other'},{id:'e',identity:{code:'123',issuer:'1122'},productId:'previous',mappingSource:'a'}];
 assert.deepEqual([...batchMappingTargets(rows,'a','correct')],['a','b','e']);
 assert.ok(sameXmlProduct({ean:'7891234567890',issuer:'11'},{ean:'7891234567890',issuer:'99'}));
 assert.equal(sameXmlProduct({ean:'7891234567890',code:'1',issuer:'11'},{ean:'7890000000001',code:'1',issuer:'11'}),false);
 assert.equal(sameXmlProduct({code:'001',issuer:'1'},{code:'1',issuer:'1'}),false);
 assert.equal(sameXmlProduct({description:'Arroz 5kg',issuer:'1'},{description:'Arroz 1kg',issuer:'1'}),false);
 assert.equal(sameXmlProduct({description:'Arroz 5kg'},{description:'Arroz 5kg'}),false);
 assert.equal(sameXmlProduct({ean:'7891234567890',issuer:'1',description:'Arroz'},{issuer:'1',description:'Arroz'}),false);
});
test('descrição exata sem código só repete vínculo quando o lote não é ambíguo',()=>{
 const rows:MappingRow[]=['a','b','c'].map(id=>({id,identity:{issuer:'1',description:'ARROZ  5KG'},productId:''}));
 assert.deepEqual([...batchMappingTargets(rows,'a','p')],['a','b','c']);rows[2].productId='q';
 assert.deepEqual([...batchMappingTargets(rows,'a','p')],['a']);
});
test('relatórios somam UN e CX convertidas e agrupam pela identidade da nota',()=>{
 const load:MountedLoad={id:'l',loadNumber:'5',committed:true,status:'CONCLUÍDA',createdAt:'',committedAt:'',invoices:[{invoiceKey:'k1',accessKey:'k1',invoiceNumber:'5',issueDate:'',recipientName:'A',recipientDoc:'1'},{invoiceKey:'k2',accessKey:'k2',invoiceNumber:'5',issueDate:'',recipientName:'B',recipientDoc:'2'}],items:[{invoiceKey:'k1',productId:'p',productName:'Arroz',xmlQty:50,xmlUnit:'UN',qtyPerBox:50,entryUnit:'UN',stockUnit:'CX',nfConvertedUnits:50},{invoiceKey:'k2',productId:'p',productName:'Arroz',xmlQty:2,xmlUnit:'CX',qtyPerBox:50,entryUnit:'UN',stockUnit:'CX',nfConvertedUnits:100}]};
 assert.equal(itemsForReport(load,load.invoices[0]).length,1);
 const total=productsForReport(load.items)[0];assert.equal(total.qty,150);assert.equal(total.boxes,3);
 const report=loadReport(load,'invoiceProducts');assert.equal(report.rows.length,2);assert.equal(loadReport(load,'invoices').rows.length,2);
 const uncertain=productsForReport([{productId:'p',xmlUnit:'KG',xmlQty:5},{productId:'p',xmlUnit:'CX',xmlQty:2}]);assert.equal(uncertain.length,2);assert.ok(uncertain.every(r=>r.warning));
 const mixed=productsForReport([...load.items,{...load.items[0],qtyPerBox:25}]);assert.equal(mixed[0].qty,200);assert.equal(mixed[0].boxes,undefined);
});

test('valor da carga usa unidades canônicas uma única vez, inclusive cadastro legado CX/CX',()=>{
 const product={id:'p',name:'LEGADO',entryUnit:'CX',stockUnit:'CX',qtyPerBox:12,pricePerUnit:5,pricePerBox:60,currentBalanceUnits:24,resaleBalanceUnits:0,improperBalanceUnits:0} as any;
 const catalog=new Map([['p',product]]);
 const load:MountedLoad={id:'l',loadNumber:'C',status:'CONCLUÍDA',committed:true,createdAt:'',committedAt:'',invoices:[{invoiceKey:'k',accessKey:'k',invoiceNumber:'9',issueDate:'',recipientName:'TESTE',recipientDoc:'1'}],items:[{invoiceKey:'k',productId:'p',productName:'LEGADO',entryUnit:'CX',stockUnit:'CX',qtyPerBox:12,xmlQty:2,xmlUnit:'CX',nfConvertedUnits:24}]};
 for(const type of ['products','invoiceProducts','invoices'] as const){const report=loadReport(load,type,catalog);assert.equal(report.rows[0].quantityValue,120);}
 assert.equal(productsForReport(load.items)[0].unit,'UN');
 // Current packaging changes never reconvert a historical base quantity.
 product.qtyPerBox=50;assert.equal(loadReport(load,'products',catalog).rows[0].quantityValue,120);
 const noCanonical={...load,items:load.items.map(({nfConvertedUnits,...it})=>it)};
 assert.equal(loadReport(noCanonical,'products',catalog).rows[0].quantityValue,120);
});
