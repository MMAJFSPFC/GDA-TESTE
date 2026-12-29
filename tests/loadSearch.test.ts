import {test} from 'node:test';
import assert from 'node:assert/strict';
import {availableMatches,destinationKey,emptyLoadFilters,matchingLoadInvoices,validateLoadFilters,type LoadInvoice,type LoadFilters,type MountedLoad} from '../src/utils/loadSearch.ts';
const inv=(number:string,name:string,doc:string,addedAt='2026-12-11T01:00:00Z'):LoadInvoice=>({invoiceKey:number,invoiceNumber:number,issueDate:'2020-01-01',recipientName:name,recipientDoc:doc,accessKey:number.padStart(44,'1'),addedAt});
const a=inv('101','Mercado São José','12.345.678/0001-90'),b=inv('102','Restaurante Centro','98.765.432/0001-00');
const load:MountedLoad={id:'L1',loadNumber:'CARGA-7294',truckPlate:'ABC1D23',deliveryMode:'direct',committed:true,status:'CONCLUÍDA',createdAt:'2026-12-12T10:00:00Z',committedAt:'2026-12-12T11:00:00Z',invoices:[a,b],items:[{invoiceKey:'101',productName:'Arroz Integral',ean:'7891234567890',xmlQty:2,xmlUnit:'UN'},{invoiceKey:'102',productName:'Feijão Preto',exitCode:'FEI-10',xmlQty:1,xmlUnit:'UN'}]};
const filters=(patch:Partial<LoadFilters>)=>({...emptyLoadFilters(),...patch});
test('histórico é pesquisável por destinatário mesmo sem nenhuma nota disponível',()=>{
 assert.deepEqual(matchingLoadInvoices(load,filters({destinationText:'sao jose'})).map(i=>i.invoiceNumber),['101']);
 assert.equal(matchingLoadInvoices(load,filters({destinationText:'inexistente'})).length,0);
});
test('CNPJ formatado, múltiplos destinatários e texto livre funcionam em combinações',()=>{
 assert.equal(matchingLoadInvoices(load,filters({destinationText:'12345678000190'})).length,1);
 assert.equal(matchingLoadInvoices(load,filters({destinations:[destinationKey(a),destinationKey(b)]})).length,2);
 assert.equal(matchingLoadInvoices(load,filters({destinations:[destinationKey(a),destinationKey(b)],query:'FEI-10'}))[0].invoiceNumber,'102');
});
test('período usa a importação de cada NF em Brasília, preservando emissão e montagem distintas',()=>{
 assert.equal(matchingLoadInvoices(load,filters({importStart:'2026-12-10',importEnd:'2026-12-10'})).length,2);
 assert.equal(matchingLoadInvoices(load,filters({importStart:'2026-12-11',importEnd:'2026-12-11'})).length,0);
 assert.equal(matchingLoadInvoices(load,filters({importStart:'2026-12-10',importEnd:'2026-12-10',issueStart:'2020-01-01',issueEnd:'2020-01-01',loadStart:'2026-12-12',loadEnd:'2026-12-12'})).length,2);
});
test('produto e destinatário precisam pertencer à mesma nota dentro da carga',()=>{
 assert.equal(matchingLoadInvoices(load,filters({destinations:[destinationKey(a)],product:'Feijão'})).length,0);
 assert.equal(matchingLoadInvoices(load,filters({destinations:[destinationKey(a)],product:'7891234567890'})).length,1);
});
test('número de carga, placa, modalidade e situação combinam sem liberar notas já montadas',()=>{
 const f=filters({loadNumber:'7294',truckPlate:'abc-1d23',modes:['direct'],statuses:['dispatched'],minInvoices:'2',maxInvoices:'2'});
 assert.equal(matchingLoadInvoices(load,f).length,2);
 assert.equal(availableMatches({id:'D',createdAt:a.addedAt!,invoice:a,items:[],alreadyDispatched:true},f),false);
 assert.equal(matchingLoadInvoices(load,filters({...f,modes:['conference']})).length,0);
});
test('notas com baixa anterior continuam selecionáveis sem serem confundidas com cargas montadas',()=>{
 const d={id:'D',createdAt:a.addedAt!,invoice:a,items:load.items.slice(0,1),alreadyDispatched:true};
 assert.equal(availableMatches(d,filters({kind:'available',statuses:['dispatched'],product:'arroz'})),true);
 assert.equal(availableMatches(d,filters({kind:'loads'})),false);
 assert.equal(availableMatches({...d,alreadyDispatched:false},filters({statuses:['available'],modes:['conference']})),true);
});
test('lista de números de notas usa correspondências exatas e chave permite busca parcial',()=>{
 assert.equal(matchingLoadInvoices(load,filters({invoiceNumbers:'102, 999'}))[0].invoiceNumber,'102');
 assert.equal(matchingLoadInvoices(load,filters({invoiceNumbers:'10'})).length,0);
 assert.equal(matchingLoadInvoices(load,filters({accessKey:b.accessKey.slice(-8)})).length,1);
});
test('validações rejeitam períodos invertidos e limites contraditórios',()=>{
 assert.ok(validateLoadFilters(filters({importStart:'2026-12-12',importEnd:'2026-12-10'})));
 assert.ok(validateLoadFilters(filters({issueStart:'2026-12-12',issueEnd:'2026-12-10'})));
 assert.ok(validateLoadFilters(filters({minInvoices:'3',maxInvoices:'2'})));
 assert.ok(validateLoadFilters(filters({minInvoices:'1.5'})));
 assert.equal(validateLoadFilters(filters({minInvoices:'1',maxInvoices:'2'})),'');
});
