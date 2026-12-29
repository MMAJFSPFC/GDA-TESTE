import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import crypto from 'node:crypto';
import { pool, store, ensureSchema } from '../server/postgresDocumentStore.ts';
import { COLLECTIONS, hashPassword, verifyPassword, initDatabase } from '../server/database.ts';
import { canonical, importBackup, validateBackup, verifyBackup, type Backup } from '../scripts/backup.ts';
import { app } from '../server.ts';
import { registrationDate } from '../server/registrationDate.ts';
import { isPermanentInvoiceDeleteAuthorized } from '../server/routes/invoiceDeletionRoutes.ts';

if (!process.env.PGDATABASE?.endsWith('_test')) throw new Error('Testes exigem PGDATABASE terminando em _test. Nunca use a base do cliente.');
async function clean() { await pool.query('TRUNCATE gda_documents,gda_collections,gda_migration_log RESTART IDENTITY CASCADE'); }
function fixture(): Backup {
  const collections = Object.fromEntries(Object.values(COLLECTIONS).filter(n => n !== 'sessions').map(n => [n, []])) as Backup['collections'];
  collections.users.push({docId:'admin-test', data:{id:'admin-test',name:'Admin Test',email:'admin-test@example.invalid',role:'admin',active:true,passwordHash:hashPassword('local-test-password-123'),createdAt:'2026-01-01T00:00:00.000Z'}});
  return {exportedAt:new Date().toISOString(),collections};
}
before(async () => { await ensureSchema(); await clean(); });
after(async () => { await pool.end(); });

test('filtros SQL preservam números, arrays, nulos, campos ausentes e ordenação', async () => {
  await clean();
  const c=store.collection('checks'); const batch=store.batch();
  batch.set(c.doc('a'),{n:2,tags:['nfe','a'],v:null,createdAt:'2026-01-01'});
  batch.set(c.doc('b'),{n:10,tags:['b'],v:'yes',createdAt:'2026-01-02'});
  batch.set(c.doc('c'),{n:'20',tags:[],createdAt:'2026-01-03'});
  batch.set(c.doc('d'),{other:true}); await batch.commit();
  assert.deepEqual((await c.where('n','>',1).orderBy('n').get()).docs.map(d=>d.id),['a','b']);
  assert.deepEqual((await c.where('tags','array-contains','nfe').get()).docs.map(d=>d.id),['a']);
  assert.deepEqual((await c.where('v','==',null).get()).docs.map(d=>d.id),['a']);
  assert.deepEqual((await c.orderBy('createdAt','desc').limit(2).select('n').get()).docs.map(d=>d.data()),[{n:'20'},{n:10}]);
  const injection="x') OR 1=1 --";
  assert.equal((await c.where(injection,'==',injection).get()).size,0);
  assert.equal((await c.get()).size,4);
});
test('merge, update de mapas e rollback de lote são distintos e atômicos', async () => {
  await clean(); const c=store.collection('maps'), r=c.doc('a');
  await r.set({map:{a:1,b:2},keep:3}); await r.set({map:{b:5}},{merge:true});
  assert.deepEqual((await r.get()).data(),{map:{a:1,b:5},keep:3});
  await r.update({map:{c:9}}); assert.deepEqual((await r.get()).data(),{map:{c:9},keep:3});
  await r.update({'map.d':4}); assert.deepEqual((await r.get()).data()?.map,{c:9,d:4});
  const b=store.batch();b.set(c.doc('new'),{value:1});b.update(c.doc('missing'),{value:2});
  await assert.rejects(()=>b.commit()); assert.equal((await c.doc('new').get()).exists,false);
  await assert.rejects(()=>store.runTransaction(async tx=>{tx.update(r,{keep:99});throw new Error('abort')}));
  assert.equal((await r.get()).data()?.keep,3);
});
test('operações concorrentes não perdem atualizações nem duplicam pedido idempotente', async () => {
  await clean();const counter=store.collection('counters').doc('one');await counter.set({n:0});
  await Promise.all(Array.from({length:30},()=>store.runTransaction(async tx=>{
    const snap=await tx.get(counter);tx.update(counter,{n:snap.data()!.n+1});
  })));
  assert.equal((await counter.get()).data()?.n,30);
  const requests=store.collection('requests');
  await Promise.all(Array.from({length:12},()=>store.runTransaction(async tx=>{
    const saved=await tx.get(requests.where('key','==','same').limit(1));
    if(saved.empty)tx.set(requests.doc(),{key:'same'});
  })));
  assert.equal((await requests.get()).size,1);
});
test('importação preserva todos os campos, IDs divergentes históricos e hashes, recusando sobrescrita', async()=>{
  await clean();const b=fixture();
  b.collections.imported_invoices.push({docId:'document-key',data:{id:'historical-business-id',nested:{original:[1,'x',null]},balance:0.000001}});
  const hash=b.collections.users[0].data.passwordHash;
  const counts=await importBackup(b,'test'); assert.equal(counts.users,1);
  const saved=(await store.collection('users').doc('admin-test').get()).data()!;
  assert.equal(saved.passwordHash,hash);assert.equal(verifyPassword('local-test-password-123',String(saved.passwordHash)),true);
  assert.equal(verifyPassword('wrong-password',String(saved.passwordHash)),false);
  const client=await pool.connect();try{await verifyBackup(client,b)}finally{client.release()}
  await assert.rejects(()=>importBackup(b,'test'),/contém dados/);
  const broken=structuredClone(b);delete broken.collections.entries;
  assert.throws(()=>validateBackup(broken),/Coleção ausente/);
  const duplicate=structuredClone(b);duplicate.collections.users.push(duplicate.collections.users[0]);
  assert.throws(()=>validateBackup(duplicate),/ID duplicado/);
  const badHash=structuredClone(b);badHash.collections.users[0].data.passwordHash='invalid';
  assert.throws(()=>validateBackup(badHash),/Hash de senha inválido/);
  await clean();
  const invalidSql=fixture();invalidSql.collections.products.push({docId:'bad',data:{name:'\u0000'}});
  await assert.rejects(()=>importBackup(invalidSql,'test'));
  assert.equal((await pool.query('SELECT count(*)::int AS n FROM gda_documents')).rows[0].n,0);
  assert.equal((await pool.query('SELECT count(*)::int AS n FROM gda_migration_log')).rows[0].n,0);
});
test('login, sessão, papel e saúde funcionam sem Firebase',async()=>{
  await clean();await importBackup(fixture(),'test');await initDatabase();
  const server=app.listen(0,'127.0.0.1');await new Promise<void>(resolve=>server.once('listening',resolve));
  const address=server.address() as {port:number};const base=`http://127.0.0.1:${address.port}/api`;
  try {
    let response=await fetch(base+'/health');assert.equal((await response.json()).database,'postgresql');
    response=await fetch(base+'/products');assert.equal(response.status,401);
    response=await fetch(base+'/auth/login',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({email:'admin-test@example.invalid',password:'wrong'})});assert.equal(response.status,401);
    response=await fetch(base+'/auth/login',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({email:'admin-test@example.invalid',password:'local-test-password-123'})});
    assert.equal(response.status,200);const login=await response.json() as {token:string};
    const cookie=response.headers.get('set-cookie')!.split(';')[0];
    response=await fetch(base+'/products',{headers:{Cookie:cookie}});assert.equal(response.status,200);
    response=await fetch(base+'/auth/me',{headers:{Authorization:`Bearer ${login.token}`}});assert.equal(response.status,200);
    // Exercise actual stock handlers on synthetic data, including FEFO and reversals.
    await store.collection('products').doc('product-test').set({id:'product-test',name:'Produto teste',ean:'7891234567890',entryCode:'ENT-TEST',exitCode:'SAI-TEST',entryUnit:'CX',stockUnit:'CX',qtyPerBox:12,status:'Ativo',category:'Teste',minStock:0,createdAt:new Date().toISOString()});
    await store.collection('warehouse_positions').doc('A01').set({code:'A01',status:'Livre',statusNote:''});
    const headers={'Content-Type':'application/json',Authorization:`Bearer ${login.token}`};
    const send=async(path:string,body:unknown)=>{
      const r=await fetch(base+path,{method:'POST',headers,body:JSON.stringify(body)});
      const data=await r.json() as {ids?:string[];count?:number;error?:string};return {status:r.status,data};
    };
    const entry={clientRequestId:'entry-one',entryDate:'2026-01-01',entryCode:'ENT-TEST',originalQty:10,unitUsed:'CX',entryType:'Compra',stockPool:'normal',positionCode:'A01',expiryDate:'2027-01-01'};
    const first=await send('/entries/batch',{items:[entry]});assert.equal(first.status,201,first.data.error);
    const second=await send('/entries/batch',{items:[{...entry,clientRequestId:'entry-two',originalQty:5,expiryDate:'2028-01-01'}]});assert.equal(second.status,201,second.data.error);
    assert.equal((await send('/entries/batch',{items:[entry]})).data.count,0);
    const balance=()=>store.collection('stock_balances').doc('product-test__normal').get();
    assert.equal((await balance()).data()?.currentBalanceUnits,180);
    const exit={clientRequestId:'exit-one',exitDate:'2026-01-02',productId:'product-test',originalQty:6,unitUsed:'CX',exitType:'Venda',stockPool:'normal',positionCode:'A01'};
    const out=await send('/exits/batch',{items:[exit]});assert.equal(out.status,201,out.data.error);
    assert.equal((await balance()).data()?.currentBalanceUnits,108);
    const lots=await store.collection('stock_lots').where('productId','==','product-test').get();
    assert.equal(lots.docs.find(d=>d.data().expiryDate==='2027-01-01')!.data().remainingQtyUnits,48);
    const reversed=await send(`/exits/${out.data.ids![0]}/reverse`,{reason:'Teste de restauração do saldo'});assert.equal(reversed.status,200,reversed.data.error);
    assert.equal((await balance()).data()?.currentBalanceUnits,180);
    const reversedEntry=await send(`/entries/${second.data.ids![0]}/reverse`,{reason:'Teste de estorno da entrada'});assert.equal(reversedEntry.status,200,reversedEntry.data.error);
    assert.equal((await balance()).data()?.currentBalanceUnits,120);
    const concurrent=await Promise.all(['exit-a','exit-b'].map(clientRequestId=>send('/exits/batch',{items:[{...exit,clientRequestId}]})));
    assert.deepEqual(concurrent.map(r=>r.status).sort(),[201,400]);
    assert.equal((await balance()).data()?.currentBalanceUnits,48);
    await store.collection('users').doc('admin-test').update({role:'consulta'});
    response=await fetch(base+'/admin/backup/export',{headers:{Authorization:`Bearer ${login.token}`}});assert.equal(response.status,403);
    response=await fetch(base+'/config/settings',{method:'PUT',headers:{Cookie:cookie,'Content-Type':'application/json'},body:'{}'});assert.equal(response.status,403);
  }finally{await new Promise<void>((resolve,reject)=>server.close(e=>e?reject(e):resolve()))}
});
test('exclusão de notas: autorização, confirmação, bloqueio de vínculos e reversão de saldos', async()=>{
  await clean(); const backup=fixture();
  backup.collections.users[0].data.name='Admin';
  backup.collections.users[0].data.email='admin@armazem.com.br';
  await importBackup(backup,'test-delete');
  assert.equal(isPermanentInvoiceDeleteAuthorized({name:'Mauro',email:'mauro@armazem.com.br',role:'admin',active:true}),false);
  assert.equal(isPermanentInvoiceDeleteAuthorized({name:'Alexandre',email:'alexandre@armazem.com.br',role:'admin',active:true}),true);
  assert.equal(isPermanentInvoiceDeleteAuthorized({name:'Admin',role:'operador',active:true}),false);
  assert.equal(isPermanentInvoiceDeleteAuthorized({name:'Admin',role:'admin',active:false}),false);
  await store.collection('products').doc('delete-product').set({id:'delete-product',name:'Produto sintético',ean:'7891234567890',entryCode:'ENT-DELETE',exitCode:'SAI-DELETE',entryUnit:'CX',stockUnit:'CX',qtyPerBox:12,status:'Ativo',category:'Teste',minStock:0});
  await store.collection('warehouse_positions').doc('A01').set({code:'A01',status:'Livre',statusNote:''});
  const token=crypto.randomBytes(32).toString('hex');
  await store.collection('sessions').doc(token).set({userId:'admin-test',expiresAt:new Date(Date.now()+60000).toISOString()});
  const server=app.listen(0,'127.0.0.1');await new Promise<void>(resolve=>server.once('listening',resolve));
  const base=`http://127.0.0.1:${(server.address() as {port:number}).port}/api`;
  const headers={'Content-Type':'application/json',Authorization:`Bearer ${token}`};
  const send=async(path:string,body:unknown)=>{
    const response=await fetch(base+path,{method:'POST',headers,body:JSON.stringify(body)});
    return {status:response.status,data:await response.json() as any};
  };
  const entry={entryDate:'2026-01-01',entryCode:'ENT-DELETE',originalQty:10,unitUsed:'CX',entryType:'Compra',stockPool:'normal',positionCode:'A01',expiryDate:'2028-01-01',invoiceNumber:'9001'};
  const deleteBody={direction:'entry',groupKey:'manual:9001',reason:'Teste isolado de exclusão',secondConfirmation:true};
  const balance=()=>store.collection('stock_balances').doc('delete-product__normal').get();
  try {
    let result=await send('/entries/batch',{items:[{...entry,clientRequestId:'delete-test-1'}]});assert.equal(result.status,201,result.data.error);
    let response=await fetch(base+'/admin/permanent-invoices/search?direction=entry',{headers});assert.equal(response.status,200);
    assert.equal((await response.json() as any).invoices.length,1);
    response=await fetch(base+'/admin/permanent-invoices/preview?direction=entry&groupKey=manual%3A9001',{headers});
    assert.equal(response.status,200);assert.equal((await response.json() as any).canDelete,true);
    result=await send('/admin/permanent-invoices/delete',{...deleteBody,secondConfirmation:false});assert.equal(result.status,400);
    assert.equal((await store.collection('entries').get()).size,1);
    await store.collection('users').doc('admin-test').update({name:'Mauro',email:'mauro@armazem.com.br'});
    response=await fetch(base+'/admin/permanent-invoices/search?direction=entry',{headers});assert.equal(response.status,403);
    result=await send('/admin/permanent-invoices/delete',deleteBody);assert.equal(result.status,403);
    await store.collection('users').doc('admin-test').update({name:'Admin',email:'admin@armazem.com.br'});
    result=await send('/admin/permanent-invoices/delete',deleteBody);assert.equal(result.status,200,result.data.error);
    assert.equal((await store.collection('entries').get()).size,0);
    assert.equal((await store.collection('stock_lots').get()).size,0);
    assert.equal((await balance()).data()?.currentBalanceUnits,0);
    assert.equal((await store.collection('audit_logs').doc(result.data.summary.auditLogId).get()).exists,true);
    result=await send('/admin/permanent-invoices/delete',deleteBody);assert.notEqual(result.status,200);
    assert.equal((await balance()).data()?.currentBalanceUnits,0);
    result=await send('/entries/batch',{items:[{...entry,invoiceNumber:'9002',clientRequestId:'delete-test-2'}]});assert.equal(result.status,201,result.data.error);
    result=await send('/exits/batch',{items:[{clientRequestId:'delete-test-exit',exitDate:'2026-01-02',productId:'delete-product',originalQty:6,unitUsed:'CX',exitType:'Venda',stockPool:'normal',positionCode:'A01',invoiceNumber:'9003'}]});assert.equal(result.status,201,result.data.error);
    const linked={...deleteBody,groupKey:'manual:9002'};
    response=await fetch(base+'/admin/permanent-invoices/preview?direction=entry&groupKey=manual%3A9002',{headers});
    assert.equal((await response.json() as any).canDelete,false);
    result=await send('/admin/permanent-invoices/delete',linked);assert.equal(result.status,409);
    assert.equal((await store.collection('entries').get()).size,1);
    assert.equal((await balance()).data()?.currentBalanceUnits,48);
    result=await send('/admin/permanent-invoices/delete',{...deleteBody,direction:'exit',groupKey:'manual:9003'});assert.equal(result.status,200,result.data.error);
    assert.equal((await balance()).data()?.currentBalanceUnits,120);
    result=await send('/admin/permanent-invoices/delete',linked);assert.equal(result.status,200,result.data.error);
    assert.equal((await balance()).data()?.currentBalanceUnits,0);
    assert.equal((await store.collection('entries').get()).size,0);
    assert.equal((await store.collection('exits').get()).size,0);
  }finally{await new Promise<void>((resolve,reject)=>server.close(e=>e?reject(e):resolve()))}
});
test('backup real: comparação de cada documento e consultas principais após restauração', {skip:!process.env.GDA_SOURCE_BACKUP},async()=>{
  await clean();const bytes=readFileSync(process.env.GDA_SOURCE_BACKUP!);
  const source=validateBackup(JSON.parse(bytes.toString('utf8')));
  const counts=await importBackup(source,crypto.createHash('sha256').update(bytes).digest('hex'));
  const client=await pool.connect();try{await verifyBackup(client,source)}finally{client.release()}
  assert.equal(Object.values(counts).reduce((a,b)=>a+b,0),Object.values(source.collections).reduce((n,docs)=>n+docs.length,0));
  const admin=source.collections.users.find(u=>isPermanentInvoiceDeleteAuthorized(u.data))!;
  const token=crypto.randomBytes(32).toString('hex');
  await store.collection('sessions').doc(token).set({userId:admin.docId,expiresAt:new Date(Date.now()+60000).toISOString()});
  const server=app.listen(0,'127.0.0.1');await new Promise<void>(resolve=>server.once('listening',resolve));
  const base=`http://127.0.0.1:${(server.address() as {port:number}).port}/api`;
  try {
    for(const path of ['/health','/auth/me','/products','/dashboard','/config','/entries','/exits','/positions','/pallets-map','/lots/expiry','/improper','/xml-imports','/barcode/sessions','/barcode/counts','/entry-conferences','/exit-conferences','/users','/audit-logs','/admin/permanent-invoices/search?direction=entry']) {
      const response=await fetch(base+path,{headers:{Authorization:`Bearer ${token}`}});
      assert.equal(response.status,200,`Consulta falhou: ${path}`);
      const payload=await response.json();assert.equal(typeof payload,'object');
    }
    // Startup and read routes must not seed users, change hashes or rewrite stock.
    const conn=await pool.connect();try{await verifyBackup(conn,source)}finally{conn.release()}
    console.log(`Backup real: ${Object.values(counts).reduce((a,b)=>a+b,0)} documentos iguais, ${Object.keys(counts).length} coleções; 19 consultas HTTP passaram.`);
  }finally{await new Promise<void>((resolve,reject)=>server.close(e=>e?reject(e):resolve()))}
});

async function loadScenario(run:(ctx:{send:(path:string,body?:any,method?:string)=>Promise<{status:number,data:any}>,balance:()=>Promise<number>})=>Promise<void>){
 await clean();await importBackup(fixture(),'loads-test');await initDatabase();
 await store.collection('products').doc('p').set({id:'p',name:'Arroz Teste',ean:'7891234567890',entryCode:'ENT-P',exitCode:'SAI-P',entryUnit:'UN',stockUnit:'CX',qtyPerBox:1,status:'Ativo',category:'Teste',minStock:0});
 await store.collection('warehouse_positions').doc('A01').set({code:'A01',status:'Livre',statusNote:''});
 const token=crypto.randomBytes(32).toString('hex');await store.collection('sessions').doc(token).set({userId:'admin-test',expiresAt:new Date(Date.now()+3600000).toISOString()});
 const server=app.listen(0,'127.0.0.1');await new Promise<void>(r=>server.once('listening',r));
 const base=`http://127.0.0.1:${(server.address() as {port:number}).port}/api`;
 const send=async(path:string,body?:any,method=body===undefined?'GET':'POST')=>{const r=await fetch(base+path,{method,headers:{Authorization:`Bearer ${token}`,'Content-Type':'application/json'},...(body===undefined?{}:{body:JSON.stringify(body)})});return {status:r.status,data:await r.json() as any};};
 const balance=async()=>Number((await store.collection('stock_balances').doc('p__normal').get()).data()?.currentBalanceUnits||0);
 try{
  for(const [suffix,expiryDate,positionCode] of [['early','2027-01-01','A01'],['late','2028-01-01','']]){
   const r=await send('/entries/batch',{items:[{clientRequestId:suffix,entryDate:'2026-12-09',entryCode:'ENT-P',originalQty:20,unitUsed:'CX',entryType:'Compra',stockPool:'normal',positionCode,expiryDate}]});assert.equal(r.status,201,JSON.stringify(r.data));
  }
  await run({send,balance});
 }finally{await new Promise<void>((resolve,reject)=>server.close(e=>e?reject(e):resolve()));}
}
function draftPayload(n:number,dest='12345678000199',qty=2){
 const accessKey=String(n).padStart(44,'1');
 return {prepareForLoad:true,invoices:[{invoiceKey:accessKey,accessKey,invoiceNumber:String(n),issueDate:'2026-12-09',recipientName:'Restaurante '+dest,recipientDoc:dest,recipientAddress:'Rua Teste, 5, Centro, Juiz de Fora, MG'}],items:[{invoiceKey:accessKey,accessKey,productId:'p',xmlDescription:'Arroz Teste',xmlProductCode:'SAI-P',xmlUnit:'UN',xmlQty:qty,exitType:'Venda',stockPool:'normal'}]};
}

function entryXmlPayload(n:number,overrides:any={}){
 const accessKey=String(n).padStart(44,'1');
 return {clientRequestId:'direct-xml-'+n,sourceType:'xml',invoiceNumber:String(n),entryType:'Compra',stockPool:'normal',invoices:[{accessKey,invoiceNumber:String(n),issueDate:'2020-01-01',supplierName:'FORNECEDOR TESTE',fileName:'artificial.xml'}],items:[{productId:'p',xmlProductCode:'ENT-P',xmlDescription:'DESCRIÇÃO DA NOTA',descriptionEdited:true,xmlUnit:'UN',xmlQty:50,accessKey,invoiceNumber:String(n),issueDate:'2020-01-01',lotNumber:'LOTE',expiryDate:'2027-12-01',positionCode:'A01'}],...overrides};
}

test('XML A/B compartilham validação e estoque final; B não cria tarefa nem leitura fictícia',async()=>loadScenario(async({send,balance})=>{
 await store.collection('products').doc('p').update({qtyPerBox:50,pricePerUnit:2});
 const direct=entryXmlPayload(17001);
 const response=await send('/entry-imports/direct',direct);assert.equal(response.status,201,JSON.stringify(response.data));assert.equal(await balance(),90);
 assert.equal((await store.collection('entry_conferences').get()).size,0);
 const entry=(await store.collection('entries').where('accessKey','==',direct.invoices[0].accessKey).get()).docs[0].data();
 assert.equal(entry.convertedUnits,50);assert.equal(entry.convertedQty,1);assert.equal(entry.entryModality,'direta');assert.equal(entry.conferenceId,'');assert.equal(entry.entryDate,registrationDate(entry.createdAt));assert.equal(entry.issueDate,'2020-01-01');assert.equal(entry.productNameSnapshot,'DESCRIÇÃO DA NOTA');assert.equal(entry.expiryDate,'2027-12-01');
 const waiting=entryXmlPayload(17002);const created=await send('/entry-conferences',waiting);assert.equal(created.status,201,JSON.stringify(created.data));assert.equal(await balance(),90);
 const id=created.data.conference.id;await send(`/entry-conferences/${id}/scan`,{scannedCode:'7891234567890',qty:1,unitUsed:'__STOCK__'});assert.equal((await send(`/entry-conferences/${id}/finish`,{})).status,200);assert.equal(await balance(),140);
 const conferred=(await store.collection('entries').where('conferenceId','==',id).get()).docs[0].data();for(const key of ['convertedUnits','convertedQty','unitUsed','originalQty','lotNumber','expiryDate','positionCode','stockPool'])assert.equal(conferred[key],entry[key],key);
 assert.equal((await send('/entry-conferences?scope=queue')).data.conferences.length,0);
}));

test('entrada XML direta é atômica, idempotente e protege notas reservadas ou já importadas',async()=>loadScenario(async({send,balance})=>{
 const bad=entryXmlPayload(17003);bad.items.push({...bad.items[0],xmlQty:-1});
 assert.equal((await send('/entry-imports/direct',bad)).status,400);assert.equal(await balance(),40);assert.equal((await store.collection('xml_imports').get()).size,0);
 const body=entryXmlPayload(17004);const results=await Promise.all([send('/entry-imports/direct',body),send('/entry-imports/direct',body)]);assert.ok(results.every(r=>r.status===201||r.status===200),JSON.stringify(results));assert.equal(await balance(),90);
 assert.equal((await store.collection('entries').where('accessKey','==',body.invoices[0].accessKey).get()).size,1);
 assert.equal((await send('/entry-imports/direct',body)).status,200);assert.equal(await balance(),90);
 assert.equal((await send('/entry-imports/direct',{...body,notes:'corpo alterado'})).status,409);
 assert.equal((await send('/entry-imports/direct',{...body,clientRequestId:'outro'})).status,409);assert.equal((await send('/entry-conferences',body)).status,409);
 const pending=entryXmlPayload(17005);assert.equal((await send('/entry-conferences',pending)).status,201);assert.equal((await send('/entry-imports/direct',pending)).status,409);assert.equal(await balance(),90);
}));

test('devolução no XML direto compartilhado respeita motivos, valores e destino por item',async()=>loadScenario(async({send,balance})=>{
 await store.collection('products').doc('p').update({qtyPerBox:50,pricePerUnit:99});
 const body=entryXmlPayload(17006,{entryType:'Devolução'});body.items=Array.from({length:4},(_,i)=>({...body.items[0],nItem:i+1,returnReference:'123',returnReason:'VENCIDO',returnToStock:i<3,returnStockPool:['normal','resale','improper',null][i],xmlUnitPrice:2,xmlLineTotal:100,xmlPriceQty:50,xmlPriceUnit:'UN'}));
 const r=await send('/entry-imports/direct',body);assert.equal(r.status,201,JSON.stringify(r.data));assert.equal(await balance(),90);
 for(const pool of ['resale','improper'])assert.equal((await store.collection('stock_balances').doc('p__'+pool).get()).data()?.currentBalanceUnits,50);
 const report=(await send('/returns?invoiceNumber=17006')).data;assert.equal(report.items.length,4);assert.equal(report.total,400);assert.ok(report.items.every((i:{priceSource:string})=>i.priceSource==='XML'));assert.equal((await store.collection('entry_conferences').get()).size,0);
 assert.equal((await store.collection('xml_imports').where('invoiceNumber','==','17006').get()).docs[0].data().lotsRegistered,3);
 assert.equal((await send('/entry-imports/direct',{...entryXmlPayload(17007),stockPool:''})).status,400);
 await store.collection('users').doc('admin-test').update({role:'conferente'});assert.equal((await send('/entry-imports/direct',entryXmlPayload(17008))).status,403);
}));

test('mesmo formulário aceita planilha direta e falha de gravação reverte o lote inteiro',async()=>loadScenario(async({send,balance})=>{
 const bad=entryXmlPayload(17009);bad.items.push({...bad.items[0],xmlDescription:'Descrição\u0000inválida'});
 const before=(await store.collection('stock_lots').get()).size;
 assert.equal((await send('/entry-imports/direct',bad)).status,500);assert.equal(await balance(),40);assert.equal((await store.collection('stock_lots').get()).size,before);assert.equal((await store.collection('xml_imports').get()).size,0);
 const excel={...entryXmlPayload(17010),clientRequestId:'direct-excel',sourceType:'excel',invoices:[],stockPool:'resale',items:[{productId:'p',xmlQty:5,xmlUnit:'UN',xmlProductCode:'ENT-P'}]};
 const direct=await send('/entry-imports/direct',excel);assert.equal(direct.status,201,JSON.stringify(direct.data));assert.equal(await balance(),40);assert.equal((await store.collection('stock_balances').doc('p__resale').get()).data()?.currentBalanceUnits,5);assert.equal((await store.collection('entry_conferences').get()).size,0);
}));

test('devolução manual registra sem estoque, valida metadados e retorna para cada destino',async()=>loadScenario(async({send,balance})=>{
 await store.collection('products').doc('p').update({qtyPerBox:50,pricePerUnit:2,pricePerBox:100});
 const base={entryDate:'2020-01-01',entryCode:'ENT-P',originalQty:1,unitUsed:'CX',entryType:'Devolução',invoiceNumber:'RET-1',returnReference:'SAI-1',returnReason:'VENCIDO',returnToStock:false};
 const stockBefore=canonical((await store.collection('stock_balances').get()).docs.map(d=>d.data()));
 const lotsBefore=(await store.collection('stock_lots').get()).size;
 const positionBefore=canonical((await store.collection('warehouse_positions').get()).docs.map(d=>d.data()));
 for(const patch of [{returnReference:''},{returnReason:'ERRADO'},{returnToStock:undefined},{returnToStock:true}])assert.equal((await send('/entries/batch',{items:[{...base,...patch}]})).status,400);
 const result=await send('/entries/batch',{items:[{...base,clientRequestId:'ret-no'}]});assert.equal(result.status,201,JSON.stringify(result.data));
 const id=result.data.ids[0];assert.equal(await balance(),40);
 assert.equal(canonical((await store.collection('stock_balances').get()).docs.map(d=>d.data())),stockBefore);
 assert.equal((await store.collection('stock_lots').get()).size,lotsBefore);
 assert.equal(canonical((await store.collection('warehouse_positions').get()).docs.map(d=>d.data())),positionBefore);
 const row=(await store.collection('entries').doc(id).get()).data()!;assert.equal(row.convertedUnits,0);assert.equal(row.returnQuantityUnits,50);assert.equal(row.returnLineTotal,100);assert.equal(row.entryDate,registrationDate(row.createdAt));
 assert.equal((await send('/entries/batch',{items:[{...base,clientRequestId:'ret-no'}]})).data.count,0);
 const report=await send('/returns?invoiceNumber=RET-1');assert.equal(report.data.total,100);assert.equal(report.data.items[0].destination,'SEM RETORNO AO ESTOQUE');
 assert.equal((await send('/returns?invoiceNumber=SAI-1&by=reference')).data.items.length,1);
 assert.equal((await send(`/entries/${id}`,{originalQty:1,unitUsed:'CX',reason:'Teste'},'PUT')).status,400);
 assert.equal((await send(`/entries/${id}/reverse`,{reason:'Teste de estorno sem estoque'})).status,200);assert.equal(await balance(),40);
 assert.equal((await send('/returns?invoiceNumber=RET-1')).data.items.length,0);
 assert.equal((await send('/returns?invoiceNumber=RET-1&status=all')).data.total,0);
 for(const pool of ['normal','resale','improper']){
  const r=await send('/entries/batch',{items:[{...base,invoiceNumber:'RET-'+pool,returnToStock:true,returnStockPool:pool}]});assert.equal(r.status,201,JSON.stringify(r.data));
  const bal=(await store.collection('stock_balances').doc('p__'+pool).get()).data()!;assert.equal(bal.currentBalanceUnits,pool==='normal'?90:50);
 }
}));

test('devolução XML prioriza valor da nota, preserva preço histórico, não duplica e estorna sem saldo',async()=>loadScenario(async({send,balance})=>{
 await store.collection('products').doc('p').update({pricePerUnit:99,pricePerBox:99});
 const invoice={...draftPayload(16901).invoices[0],totalOriginalRows:1};
 const body={direction:'entry',invoices:[invoice],rows:[{rowKey:'ret-xml',accessKey:invoice.accessKey,invoiceNumber:invoice.invoiceNumber,manualProductId:'p',issueDate:'2020-01-01',originalQty:3,unitUsed:'UN',movementType:'Devolução',returnReference:'1234',returnReason:'VALOR DO PRODUTO',returnToStock:false,xmlUnitPrice:0.3333,xmlLineTotal:1,xmlPriceQty:3,xmlPriceUnit:'UN'}]};
 const made=await send('/xml-imports/confirm',body);assert.equal(made.status,201,JSON.stringify(made.data));assert.equal(await balance(),40);
 const rows=await store.collection('entries').where('invoiceNumber','==',invoice.invoiceNumber).get();assert.equal(rows.size,1);
 await store.collection('products').doc('p').update({pricePerUnit:500});
 const report=await send('/returns?invoiceNumber='+invoice.invoiceNumber);assert.equal(report.data.total,1);assert.equal(report.data.items[0].priceSource,'XML');
 await send('/xml-imports/confirm',body);assert.equal((await store.collection('entries').where('invoiceNumber','==',invoice.invoiceNumber).get()).size,1);
 assert.equal((await store.collection('invoice_items').where('movementId','==',rows.docs[0].id).get()).size,1);
 assert.equal((await send(`/entries/${rows.docs[0].id}/reverse`,{reason:'Correção documental'})).status,200);assert.equal(await balance(),40);
 const meta=(await store.collection('xml_imports').where('accessKey','==',invoice.accessKey).get()).docs[0].data();assert.equal(meta.status,'Estornada');
}));

test('conferência de devolução converte caixa e preserva destino e registro sem retorno',async()=>loadScenario(async({send,balance})=>{
 await store.collection('products').doc('p').update({qtyPerBox:50,pricePerUnit:2,pricePerBox:100});
 const item={productId:'p',xmlProductCode:'ENT-P',xmlDescription:'Arroz',xmlUnit:'UN',xmlQty:50,returnReference:'123',returnReason:'LOTE',returnToStock:true,returnStockPool:'improper'};
 const made=await send('/entry-conferences',{invoiceNumber:'RET-CONF',supplierName:'Fornecedor Teste',entryType:'Devolução',stockPool:'normal',items:[item]});assert.equal(made.status,201,JSON.stringify(made.data));
 const id=made.data.conference.id;
 assert.equal((await send(`/entry-conferences/${id}/scan`,{scannedCode:'7891234567890',qty:1,unitUsed:'__STOCK__'})).status,200);
 const done=await send(`/entry-conferences/${id}/finish`,{});assert.equal(done.status,200,JSON.stringify(done.data));assert.equal(await balance(),40);
 assert.equal((await store.collection('stock_balances').doc('p__improper').get()).data()?.currentBalanceUnits,50);
 assert.equal((await send('/returns?invoiceNumber=RET-CONF')).data.total,100);
 const no=await send('/entry-conferences',{invoiceNumber:'RET-CONF-NO',supplierName:'Fornecedor',entryType:'Devolução',stockPool:'normal',items:[{...item,returnToStock:false,returnStockPool:null}]});assert.equal(no.status,201,JSON.stringify(no.data));
 const noId=no.data.conference.id;
 await send(`/entry-conferences/${noId}/scan`,{scannedCode:'7891234567890',qty:1,unitUsed:'__STOCK__'});
 const noDone=await send(`/entry-conferences/${noId}/finish`,{});assert.equal(noDone.status,200,JSON.stringify(noDone.data));assert.equal(await balance(),40);
 const entry=(await store.collection('entries').where('conferenceId','==',noId).get()).docs[0].data();assert.equal(entry.returnQuantityUnits,50);assert.equal(entry.convertedUnits,0);
}));

test('cadastro persiste ambos os valores, preserva edição parcial e rejeita inconsistência',async()=>loadScenario(async({send})=>{
 const made=await send('/products',{name:'Produto valorado',entryCode:'NOVO',entryUnit:'UN',stockUnit:'CX',qtyPerBox:12,status:'Ativo',category:'Teste',pricePerBox:60});assert.equal(made.status,201,JSON.stringify(made.data));
 const id=made.data.product.id;const p=(await store.collection('products').doc(id).get()).data()!;assert.equal(p.pricePerUnit,5);assert.equal(p.pricePerBox,60);
 assert.equal((await send('/products/'+id,{name:'Novo nome'},'PUT')).status,200);
 assert.equal((await store.collection('products').doc(id).get()).data()?.pricePerUnit,5);
 assert.equal((await send('/products/'+id,{pricePerUnit:5,pricePerBox:50},'PUT')).status,400);
 const got=await send('/products/'+id);assert.equal(got.data.product.pricePerBox,60);
}));

test('itens da mesma conferência devolvem para estoques diferentes sem misturar saldos',async()=>loadScenario(async({send,balance})=>{
 await store.collection('products').doc('p').update({qtyPerBox:50,pricePerUnit:2});
 const items=['normal','resale','improper',null].map((pool,i)=>({productId:'p',xmlProductCode:'ENT-P',xmlDescription:'Arroz',xmlUnit:'UN',xmlQty:50,nItem:i+1,returnReference:'123',returnReason:'LOTE',returnToStock:pool!==null,returnStockPool:pool}));
 const made=await send('/entry-conferences',{invoiceNumber:'RET-MIX',supplierName:'Fornecedor',entryType:'Devolução',stockPool:'normal',items});assert.equal(made.status,201,JSON.stringify(made.data));
 const conf=made.data.conference;
 for(const it of conf.items){const r=await send(`/entry-conferences/${conf.id}/scan`,{itemId:it.itemId,scannedCode:'7891234567890',qty:1,unitUsed:'__STOCK__'});assert.equal(r.status,200,JSON.stringify(r.data));}
 const done=await send(`/entry-conferences/${conf.id}/finish`,{});assert.equal(done.status,200,JSON.stringify(done.data));assert.equal(await balance(),90);
 for(const pool of ['resale','improper'])assert.equal((await store.collection('stock_balances').doc('p__'+pool).get()).data()?.currentBalanceUnits,50);
 const report=await send('/returns?invoiceNumber=RET-MIX');assert.equal(report.data.items.length,4);assert.equal(report.data.total,400);assert.equal(report.data.items[0].currentStockValue,380);
 const blind=await send('/reports/blind-reception?invoiceNumber=RET-MIX');assert.equal(blind.status,200,JSON.stringify(blind.data));assert.equal(blind.data.reports[0].items[0].currentStockValue,380);
}));

test('exclusão documental e consulta de devoluções mantêm estoque e permissões',async()=>loadScenario(async({send,balance})=>{
 const made=await send('/entries/batch',{items:[{entryDate:'2020-01-01',entryCode:'ENT-P',originalQty:5,unitUsed:'UN',entryType:'Devolução',invoiceNumber:'19001',returnReference:'123',returnReason:'AVARIA-GDA',returnToStock:false}]});assert.equal(made.status,201,JSON.stringify(made.data));
 const before=canonical((await store.collection('stock_balances').get()).docs.map(d=>d.data()));
 await store.collection('users').doc('admin-test').update({role:'conferente'});assert.equal((await send('/returns?invoiceNumber=19001')).status,403);
 await store.collection('users').doc('admin-test').update({role:'consulta'});assert.equal((await send('/returns?invoiceNumber=19001')).status,200);assert.equal((await send('/products/p',{pricePerUnit:1},'PUT')).status,403);
 await store.collection('users').doc('admin-test').update({role:'admin',name:'Admin',email:'admin@armazem.com.br'});
 const preview=await send('/admin/permanent-invoices/preview?direction=entry&groupKey=manual%3A19001');assert.equal(preview.data.canDelete,true);
 const result=await send('/admin/permanent-invoices/delete',{direction:'entry',groupKey:'manual:19001',reason:'Correção de devolução documental',secondConfirmation:true});assert.equal(result.status,200,JSON.stringify(result.data));
 assert.equal(await balance(),40);assert.equal(canonical((await store.collection('stock_balances').get()).docs.map(d=>d.data())),before);assert.equal((await send('/returns?invoiceNumber=19001')).data.items.length,0);
}));

test('XML direto aceita carga e validade vazias e aplica FEFO entre paletes',async()=>loadScenario(async({send,balance})=>{
 const inv=draftPayload(901).invoices[0];
 const r=await send('/xml-imports/confirm',{direction:'exit',invoices:[{...inv,totalOriginalRows:1}],rows:[{rowKey:'r1',accessKey:inv.accessKey,invoiceNumber:inv.invoiceNumber,issueDate:'2026-12-09',clientRequestId:'xml-direct',manualProductId:'p',originalQty:3,unitUsed:'UN',movementType:'Venda',stockPool:'normal',expiryDate:''}]});
 assert.equal(r.status,201,JSON.stringify(r.data));assert.equal(await balance(),37,JSON.stringify(r.data));
 const lots=await store.collection('stock_lots').get();assert.equal(lots.docs.find(l=>l.data().expiryDate==='2027-01-01')!.data().remainingQtyUnits,17);assert.equal(lots.docs.find(l=>l.data().expiryDate==='2028-01-01')!.data().remainingQtyUnits,20);
 const movements=await store.collection('exits').get();assert.equal(movements.docs[0].data().loadNumber,'');assert.equal(movements.docs[0].data().expiryDate,'2027-01-01');
}));

test('carga com conferência preserva notas, destino e endereço; só baixa depois das leituras',async()=>loadScenario(async({send,balance})=>{
 for(const n of [101,102]){const r=await send('/exit-conferences',draftPayload(n));assert.equal(r.status,201,JSON.stringify(r.data));}
 assert.equal(await balance(),40);
 const pending=await send('/load-invoices');assert.equal(pending.data.invoices.length,2);assert.equal(pending.data.invoices[0].invoice.recipientAddress,'Rua Teste, 5, Centro, Juiz de Fora, MG');
 const ids=pending.data.invoices.map((i:any)=>i.id);
 const made=await send('/loads',{invoiceIds:ids,loadNumber:'5',mode:'conference'});assert.equal(made.status,201,JSON.stringify(made.data));const id=made.data.load.id;
 assert.equal(await balance(),40);assert.equal((await send('/load-invoices')).data.invoices.length,0);
 assert.equal((await send('/exit-conferences?scope=queue')).data.conferences.some((c:any)=>c.id===id),true);
 assert.equal((await send(`/exit-conferences/${id}/finalize`,{})).status,400);
 assert.equal((await send(`/exit-conferences/${id}/dispatch-direct`,{})).status,409);
 for(const item of made.data.load.items){const r=await send(`/exit-conferences/${id}/scan`,{itemId:item.itemId,scannedCode:'7891234567890',qty:2,unitUsed:'UN'});assert.equal(r.status,200,JSON.stringify(r.data));}
 const done=await send(`/exit-conferences/${id}/finalize`,{});assert.equal(done.status,200,JSON.stringify(done.data));assert.equal(await balance(),36);
 assert.equal((await send(`/exit-conferences/${id}/finalize`,{})).status,409);
 const report=await send('/loads');assert.deepEqual(report.data.loads[0].invoices.map((i:any)=>i.invoiceNumber).sort(),['101','102']);assert.equal(report.data.loads[0].committed,true);
 assert.equal((await store.collection('exits').where('loadNumber','==','5').get()).size,2);
}));

test('montagem concorrente, saída direta e falhas de estoque não duplicam baixa',async()=>loadScenario(async({send,balance})=>{
 await send('/exit-conferences',draftPayload(201));await send('/exit-conferences',draftPayload(202,'98765432000188'));
 const ids=(await send('/load-invoices')).data.invoices.map((i:any)=>i.id);

 const one=[draftPayload(201).invoices[0].accessKey];
 const race=await Promise.all(['6','7'].map(loadNumber=>send('/loads',{invoiceIds:one,loadNumber,mode:'direct'})));
 assert.deepEqual(race.map(r=>r.status).sort(),[201,409]);const id=race.find(r=>r.status===201)!.data.load.id;
 assert.equal(await balance(),40);assert.equal((await send('/exit-conferences?scope=queue')).data.conferences.some((c:any)=>c.id===id),false);
 const reserved=await send('/xml-imports/confirm',{direction:'exit',invoices:[{...draftPayload(201).invoices[0],totalOriginalRows:1}],rows:[{rowKey:'duplicate',accessKey:one[0],manualProductId:'p',issueDate:'2026-12-09',originalQty:2,unitUsed:'UN',movementType:'Venda'}]});assert.equal(await balance(),40,JSON.stringify(reserved.data));
 const dispatch=await Promise.all([send(`/exit-conferences/${id}/dispatch-direct`,{}),send(`/exit-conferences/${id}/dispatch-direct`,{})]);assert.deepEqual(dispatch.map(r=>r.status).sort(),[200,409]);assert.equal(await balance(),38);
 const outs=await store.collection('exits').get();assert.equal(outs.docs[0].data().exitModality,'sem_conferencia');assert.match(outs.docs[0].data().notes,/SEM conferência/);
 await send('/exit-conferences',draftPayload(203,'12345678000199',500));const bad=await send('/loads',{invoiceIds:[draftPayload(203).invoices[0].accessKey],loadNumber:'8',mode:'direct'});assert.equal(bad.status,201,JSON.stringify(bad.data));
 const failed=await send(`/exit-conferences/${bad.data.load.id}/dispatch-direct`,{});assert.equal(failed.status,400);assert.equal(await balance(),38);assert.equal((await store.collection('exits').get()).size,1);
 assert.equal((await send(`/loads/${bad.data.load.id}/cancel`,{})).status,200);assert.equal((await send('/load-invoices')).data.invoices.some((d:any)=>d.id===draftPayload(203).invoices[0].accessKey),true);
}));

test('exclusão de produtos exige admin, bloqueia saldo e preserva histórico',async()=>loadScenario(async({send})=>{
 await store.collection('products').doc('empty').set({id:'empty',name:'Sem saldo',entryCode:'EMPTY',exitCode:'EMPTY',qtyPerBox:1,status:'Ativo'});
 await store.collection('entries').doc('history').set({id:'history',productId:'empty',status:'Estornada',originalQty:1});
 await store.collection('users').doc('admin-test').update({role:'operador'});
 assert.equal((await send('/products/empty',undefined,'DELETE')).status,403);
 await store.collection('users').doc('admin-test').update({role:'admin'});
 assert.equal((await send('/products/p',undefined,'DELETE')).status,409);
 assert.equal((await send('/products/empty',undefined,'DELETE')).status,200);
 assert.ok((await store.collection('products').doc('empty').get()).data()?.deletedAt);
 assert.equal((await store.collection('entries').doc('history').get()).exists,true);
 assert.equal((await send('/products')).data.products.some((p:any)=>p.id==='empty'),false);
}));

test('administrativo reenvia divergências ao leitor sem movimentar estoque ou perder contagens anteriores',async()=>loadScenario(async({send,balance})=>{
 await store.collection('entry_conferences').doc('requeue').set({id:'requeue',status:'PENDENTE DE RESOLUÇÃO',committed:false,stockPool:'normal',invoiceNumber:'77',history:[],items:[{itemId:'i1',productId:'p',xmlConvertedUnits:10,countedQty:8,countedUnits:8,countedBoxes:8,conferred:true,firstConferenceQty:8,firstConferenceUnits:8,reconferenceQty:8,reconferenceUnits:8,divergent:true,scans:[{qty:8}],countedLots:[{qty:8}]}]});
 const r=await send('/entry-conferences/requeue/requeue',{});assert.equal(r.status,200,JSON.stringify(r.data));assert.equal(r.data.conference.status,'AGUARDANDO RECONFERÊNCIA');assert.equal(r.data.conference.items[0].countedUnits,0);assert.equal(r.data.conference.items[0].conferred,false);assert.equal(await balance(),40);
 const audit=await store.collection('audit_logs').where('operationType','==','CONFERENCIA_REENVIADA').get();assert.equal(JSON.parse(audit.docs[0].data().details).previousItems[0].countedUnits,8);
 assert.equal((await send('/entry-conferences/requeue/requeue',{})).status,409);
 await store.collection('entry_conferences').doc('requeue').update({status:'CONCLUÍDA',committed:true});assert.equal((await send('/entry-conferences/requeue/requeue',{})).status,409);
}));

test('XML conserva destino e endereço; nota pendente pode ser removida e reimportada sem baixa',async()=>loadScenario(async({send,balance})=>{
 const key='9'.repeat(44);
 const xml=`<NFe><infNFe Id="NFe${key}" versao="4.00"><ide><nNF>999</nNF><serie>1</serie><dhEmi>2026-12-08T23:10:00-03:00</dhEmi><tpNF>1</tpNF></ide><emit><xNome>Distribuidor</xNome><CNPJ>12345678000100</CNPJ></emit><dest><xNome>Mercado Teste</xNome><CNPJ>98765432000100</CNPJ><enderDest><xLgr>Rua Um</xLgr><nro>10</nro><xBairro>Centro</xBairro><xMun>Juiz de Fora</xMun><UF>MG</UF><CEP>36000000</CEP></enderDest></dest><det nItem="1"><prod><cProd>SAI-P</cProd><xProd>Arroz Teste</xProd><cEAN>7891234567890</cEAN><uCom>UN</uCom><qCom>2</qCom></prod></det></infNFe></NFe>`;
 const parse=await send('/exit-conferences/parse-xml',{files:[{fileName:'999.xml',content:xml}]});assert.equal(parse.status,200,JSON.stringify(parse.data));assert.equal(parse.data.parseErrors.length,0);const inv=parse.data.invoices[0];assert.equal(inv.issueDate,'2026-12-08');assert.match(inv.recipientAddress,/Rua Um, 10, Centro, Juiz de Fora, MG/);assert.equal(inv.items[0].matchedProduct.id,'p');
 const payload={prepareForLoad:true,invoices:[inv],items:inv.items.map((it:any)=>({...it,invoiceKey:inv.invoiceKey,accessKey:key,productId:it.matchedProduct.id}))};
 assert.equal((await send('/exit-conferences',payload)).status,201);
 assert.equal((await send('/load-invoices/'+key,undefined,'DELETE')).status,200);assert.equal(await balance(),40);
 assert.equal((await send('/exit-conferences',payload)).status,201);
 const made=await send('/loads',{invoiceIds:[key],loadNumber:'9',mode:'conference'});assert.equal(made.status,201,JSON.stringify(made.data));
 assert.equal((await send('/load-invoices/'+key,undefined,'DELETE')).status,409);
 assert.equal((await send(`/exit-conferences/${made.data.load.id}/invoices/${key}`,undefined,'DELETE')).status,409);
 await store.collection('users').doc('admin-test').update({role:'conferente'});
 assert.equal((await send('/load-invoices')).status,403);assert.equal((await send(`/exit-conferences/${made.data.load.id}/dispatch-direct`,{})).status,403);
 const queue=await send('/exit-conferences?scope=queue');assert.equal(queue.status,200);assert.equal(queue.data.conferences[0].loadNumber,'9');
 assert.equal(await balance(),40);
}));

async function directXml(send:any,n:number,qty=3) {
 const inv=draftPayload(n).invoices[0];
 const r=await send('/xml-imports/confirm',{direction:'exit',invoices:[{...inv,totalOriginalRows:1}],rows:[{rowKey:'r'+n,accessKey:inv.accessKey,invoiceNumber:inv.invoiceNumber,issueDate:'2020-01-01',clientRequestId:'direct-'+n,manualProductId:'p',originalQty:qty,unitUsed:'UN',movementType:'Venda',stockPool:'normal',expiryDate:''}]});
 assert.equal(r.status,201,JSON.stringify(r.data));return inv;
}
test('XML já baixado monta carga direta sem alterar saldo, data ou quantidades e sem duplicar relatório',async()=>loadScenario(async({send,balance})=>{
 await directXml(send,801); assert.equal(await balance(),37);
 const before=(await store.collection('exits').get()).docs[0].data();
 const available=await send('/load-invoices');assert.equal(available.data.invoices.length,1);assert.equal(available.data.invoices[0].alreadyDispatched,true);
 const made=await send('/loads',{invoiceIds:[available.data.invoices[0].id],loadNumber:'JÁ-BAIXADA',truckPlate:'ABC1D23',mode:'direct'});assert.equal(made.status,201,JSON.stringify(made.data));
 assert.equal((await send(`/exit-conferences/${made.data.load.id}/dispatch-direct`,{})).status,200);assert.equal(await balance(),37);
 const outs=await store.collection('exits').get();assert.equal(outs.size,1);assert.equal(outs.docs[0].data().createdAt,before.createdAt);assert.equal(outs.docs[0].data().exitDate,registrationDate(before.createdAt));assert.equal(outs.docs[0].data().issueDate,'2020-01-01');
 assert.equal((await send('/load-invoices')).data.invoices.length,0);
 const report=await send('/loads');assert.equal(report.data.loads.length,1);assert.equal(report.data.loads[0].truckPlate,'ABC1D23');
}));
test('carga de vários destinos mistura XML já baixado e pendente: escaneia todos e baixa só o pendente',async()=>loadScenario(async({send,balance})=>{
 await directXml(send,802);await send('/exit-conferences',draftPayload(803,'98765432000188',2));
 const ids=(await send('/load-invoices')).data.invoices.map((i:any)=>i.id);
 const made=await send('/loads',{invoiceIds:ids,loadNumber:'MISTA',mode:'conference'});assert.equal(made.status,201,JSON.stringify(made.data));assert.equal(await balance(),37);
 const id=made.data.load.id;assert.equal((await send(`/exit-conferences/${id}/finalize`,{})).status,400);
 for(const it of made.data.load.items) assert.equal((await send(`/exit-conferences/${id}/scan`,{itemId:it.itemId,scannedCode:'7891234567890',qty:it.xmlQty,unitUsed:'UN'})).status,200);
 const done=await send(`/exit-conferences/${id}/finalize`,{});assert.equal(done.status,200,JSON.stringify(done.data));assert.equal(await balance(),35);assert.equal((await store.collection('exits').get()).size,2);
}));
test('cancelamento libera XML já baixado; estorno posterior bloqueia finalização da carga',async()=>loadScenario(async({send,balance})=>{
 await directXml(send,804);const draft=(await send('/load-invoices')).data.invoices[0];
 const create=()=>send('/loads',{invoiceIds:[draft.id],loadNumber:'CANCEL',mode:'conference'});
 const made=await create();assert.equal(made.status,201);assert.equal((await send(`/loads/${made.data.load.id}/cancel`,{})).status,200);assert.equal(await balance(),37);assert.equal((await send('/load-invoices')).data.invoices.length,1);
 const again=await create();assert.equal(again.status,201);const id=again.data.load.id;
 const out=(await store.collection('exits').get()).docs[0];await out.ref.update({status:'Estornada'});
 for(const it of again.data.load.items) await send(`/exit-conferences/${id}/scan`,{itemId:it.itemId,scannedCode:'7891234567890',qty:it.xmlQty,unitUsed:'UN'});
 assert.equal((await send(`/exit-conferences/${id}/finalize`,{})).status,409);
}));
test('usuário persiste após inicialização; edição parcial preserva ativo, perfil e hash; e-mail concorrente é único',async()=>loadScenario(async({send})=>{
 const body={name:'Funcionário Teste',email:'employee@example.invalid',password:'test-password',role:'operador'};
 const race=await Promise.all([send('/users',body),send('/users',body)]);assert.deepEqual(race.map(r=>r.status).sort(),[201,409]);const id=race.find(r=>r.status===201)!.data.id;
 const before=(await store.collection('users').doc(id).get()).data()!;
 const edit=await send('/users/'+id,{name:'Funcionário Atualizado'},'PUT');assert.equal(edit.status,200,JSON.stringify(edit.data));
 await initDatabase();const users=await send('/users');const employee=users.data.users.find((u:any)=>u.id===id);assert.equal(employee.role,'operador');assert.equal(employee.active,true);assert.equal(employee.name,'Funcionário Atualizado');
 const after=(await store.collection('users').doc(id).get()).data()!;assert.equal(after.passwordHash,before.passwordHash);assert.equal(after.email,before.email);
 assert.equal((await send('/users/'+id,{active:'true'},'PUT')).status,400);
}));
test('datas operacionais e dashboard encontram notas antigas registradas na virada UTC em Brasília',async()=>loadScenario(async({send})=>{
 await store.collection('exits').doc('oldinvoice').set({id:'oldinvoice',createdAt:'2026-12-11T01:30:00Z',exitDate:'2020-01-01',issueDate:'2020-01-01',productId:'p',status:'Confirmada',convertedQty:7,originalQty:7});
 const r=await send('/exits?startDate=2026-12-10&endDate=2026-12-10');assert.equal(r.data.exits.some((x:any)=>x.id==='oldinvoice'&&x.registeredDate==='2026-12-10'),true);
 const dash=await send('/dashboard?startDate=2026-12-10&endDate=2026-12-10');assert.equal(dash.status,200);assert.ok(JSON.stringify(dash.data).includes('2026-12-10'));
}));

test('entrada com conferência registra o dia da efetivação e conserva a emissão antiga da NF',async()=>loadScenario(async({send,balance})=>{
 await store.collection('entry_conferences').doc('dated-entry').set({id:'dated-entry',status:'PENDENTE DE RESOLUÇÃO',committed:false,sourceType:'xml',stockPool:'normal',entryType:'Compra',defaultEntryType:'Compra',defaultPositionCode:'',invoiceNumber:'55',issueDate:'2020-01-01',accessKey:'',xmlImportIds:[],fileName:'teste.xml',xmlSha256:'',supplierName:'Fornecedor',supplierDoc:'',recipientName:'GDA',recipientDoc:'',history:[],notes:'',createdAt:'2020-02-01T12:00:00Z',items:[{itemId:'dated-item',itemIndex:0,nItem:1,lotIndex:0,productId:'p',entryCode:'ENT-P',ean:'7891234567890',xmlEan:'7891234567890',xmlProductCode:'ENT-P',productName:'Arroz Teste',xmlDescription:'Arroz Teste',entryUnit:'UN',stockUnit:'CX',qtyPerBox:1,xmlQty:2,xmlUnit:'UN',xmlConvertedUnits:2,xmlConvertedQty:2,invoiceNumber:'55',issueDate:'2020-01-01',accessKey:'',entryType:'Compra',positionCode:'',expiryDate:'2027-01-01',lotNumber:'',manufactureDate:'',countedQty:1,countedUnit:'UN',countedUnits:1,countedBoxes:1,divergent:true,conferred:true,scans:[],countedLots:[]}]});
 const r=await send('/entry-conferences/dated-entry/resolve',{decisions:[{itemId:'dated-item',choice:'xml',note:'Conferido pelo administrativo'}]});assert.equal(r.status,200,JSON.stringify(r.data));assert.equal(await balance(),42);
 const entry=(await store.collection('entries').where('conferenceId','==','dated-entry').get()).docs[0].data();assert.equal(entry.entryDate,registrationDate(entry.createdAt));assert.equal(entry.issueDate,'2020-01-01');
}));

test('histórico de cargas anteriores expõe importação e vínculo produto/NF para filtros sem alterar saldo',async()=>loadScenario(async({send,balance})=>{
 const inv=await directXml(send,805);
 const out=(await store.collection('exits').get()).docs[0];await out.ref.update({loadNumber:'LEGADO-805'});
 const metadata=(await store.collection('xml_imports').get()).docs.find(d=>d.data().accessKey===inv.accessKey)!.data();
 const report=await send('/loads');assert.equal(report.status,200,JSON.stringify(report.data));
 const l=report.data.loads.find((l:any)=>l.loadNumber==='LEGADO-805');assert.ok(l);assert.equal(l.invoices[0].addedAt,metadata.importedAt);assert.equal(l.items[0].invoiceKey,l.invoices[0].invoiceKey);assert.equal(l.items[0].ean,'7891234567890');assert.equal(await balance(),37);
}));

test('excluir carga pendente libera as notas sem saldo, conserva leitura em auditoria e impede operador',async()=>loadScenario(async({send,balance})=>{
 await send('/exit-conferences',draftPayload(1501));
 const made=await send('/loads',{invoiceIds:[draftPayload(1501).invoices[0].accessKey],loadNumber:'EXCL-1',mode:'conference'});assert.equal(made.status,201,JSON.stringify(made.data));const id=made.data.load.id;
 await send(`/exit-conferences/${id}/scan`,{scannedCode:'7891234567890',qty:1,unitUsed:'UN'});
 await store.collection('users').doc('admin-test').update({role:'operador'});assert.equal((await send(`/loads/${id}`,undefined,'DELETE')).status,403);
 await store.collection('users').doc('admin-test').update({role:'admin'});
 const deleted=await send(`/loads/${id}`,undefined,'DELETE');assert.equal(deleted.status,200,JSON.stringify(deleted.data));assert.equal(await balance(),40);
 assert.equal((await send('/loads')).data.loads.length,0);
 const available=(await send('/load-invoices')).data.invoices;assert.equal(available.length,1);assert.equal(available[0].alreadyDispatched,false);assert.equal(available[0].items[0].countedUnits,0);
 const audit=(await store.collection('audit_logs').where('operationType','==','CARGA_EXCLUIDA').get()).docs[0].data();assert.equal(JSON.parse(audit.details).previousLoad.items[0].countedUnits,1);
 const remount=await send('/loads',{invoiceIds:[available[0].id],loadNumber:'EXCL-1',mode:'direct'});assert.equal(remount.status,201,JSON.stringify(remount.data));assert.notEqual(remount.data.load.id,id);
 assert.equal((await send(`/exit-conferences/${remount.data.load.id}/dispatch-direct`,{})).status,200);assert.equal(await balance(),38);
}));
test('excluir carga concluída e remontar em outra carga não repete a baixa e preserva as notas',async()=>loadScenario(async({send,balance})=>{
 for(const n of [1502,1503])await send('/exit-conferences',draftPayload(n));
 const made=await send('/loads',{invoiceIds:[1502,1503].map(n=>draftPayload(n).invoices[0].accessKey),loadNumber:'EXCL-2',mode:'direct'});const id=made.data.load.id;
 assert.equal((await send(`/exit-conferences/${id}/dispatch-direct`,{})).status,200);assert.equal(await balance(),36);
 const before=await store.collection('exits').get();assert.equal(before.size,2);
 for(let pass=0;pass<2;pass++){
  const active=(await send('/loads')).data.loads[0];const deleted=await send(`/loads/${active.id}`,undefined,'DELETE');assert.equal(deleted.status,200,JSON.stringify(deleted.data));assert.equal(await balance(),36);
  const available=(await send('/load-invoices')).data.invoices;assert.equal(available.length,2);assert.ok(available.every((d:any)=>d.alreadyDispatched&&d.items.every((it:any)=>it.stockAlreadyDeducted)));
  const remount=await send('/loads',{invoiceIds:available.map((d:any)=>d.id),loadNumber:'EXCL-2',mode:pass?'conference':'direct'});assert.equal(remount.status,201,JSON.stringify(remount.data));
  if(pass)for(const it of remount.data.load.items){const r=await send(`/exit-conferences/${remount.data.load.id}/scan`,{itemId:it.itemId,scannedCode:'7891234567890',qty:2,unitUsed:'__STOCK__'});assert.equal(r.status,200,JSON.stringify(r.data));}
  const done=await send(`/exit-conferences/${remount.data.load.id}/${pass?'finalize':'dispatch-direct'}`,{});assert.equal(done.status,200,JSON.stringify(done.data));
  assert.equal(await balance(),36);assert.equal((await store.collection('exits').get()).size,2);
 }
 assert.equal((await store.collection('xml_imports').get()).size,2);
}));
test('exclusão de agrupamento legado libera notas já baixadas, bloqueia estorno e números em uso',async()=>loadScenario(async({send,balance})=>{
 await directXml(send,1504,3);const exit=(await store.collection('exits').get()).docs[0];await exit.ref.update({loadNumber:'LEGADO'});
 await send('/exit-conferences',draftPayload(1505));assert.equal((await send('/loads',{invoiceIds:[draftPayload(1505).invoices[0].accessKey],loadNumber:'legado',mode:'direct'})).status,409);
 await exit.ref.update({status:'Estornada'});assert.equal((await send('/loads/legacy_LEGADO',undefined,'DELETE')).status,409);
 await exit.ref.update({status:'Confirmada'});const deleted=await send('/loads/legacy_LEGADO',undefined,'DELETE');assert.equal(deleted.status,200,JSON.stringify(deleted.data));assert.equal(await balance(),37);
 const available=(await send('/load-invoices')).data.invoices;assert.equal(available.length,2);const released=available.find((d:any)=>d.alreadyDispatched);assert.ok(released);
 const remount=await send('/loads',{invoiceIds:[released.id],loadNumber:'LEGADO',mode:'direct'});assert.equal(remount.status,201,JSON.stringify(remount.data));assert.equal((await send(`/exit-conferences/${remount.data.load.id}/dispatch-direct`,{})).status,200);assert.equal(await balance(),37);
}));
test('entrada XML 50 UN conferida como 1 caixa efetiva 50 unidades e 1 caixa sem divergência',async()=>loadScenario(async({send,balance})=>{
 await store.collection('products').doc('p').update({qtyPerBox:50});
 const made=await send('/entry-conferences',{invoiceNumber:'1506',supplierName:'Fornecedor Teste',entryType:'Compra',stockPool:'normal',items:[{productId:'p',xmlProductCode:'ENT-P',xmlDescription:'Arroz',xmlUnit:'UN',xmlQty:50}]});assert.equal(made.status,201,JSON.stringify(made.data));
 const id=made.data.conference.id;
 const scanned=await send(`/entry-conferences/${id}/scan`,{scannedCode:'7891234567890',qty:1,unitUsed:'__STOCK__'});assert.equal(scanned.status,200,JSON.stringify(scanned.data));assert.equal(scanned.data.conference.items[0].countedUnits,50);assert.equal(scanned.data.conference.items[0].countedBoxes,1);assert.equal((await store.collection('entry_conferences').doc(id).get()).data()?.items[0].xmlQty,50);
 const done=await send(`/entry-conferences/${id}/finish`,{});assert.equal(done.status,200,JSON.stringify(done.data));assert.equal(await balance(),90);
 const item=(await store.collection('entries').where('conferenceId','==',id).get()).docs[0].data();assert.equal(item.convertedUnits,50);assert.equal(item.convertedQty,1);assert.equal(item.originalQty,50);assert.equal(item.unitUsed,'UN');
}));

test('cancelar montagem de notas liberadas mantém disponibilidade e uma reversão impede remontagem',async()=>loadScenario(async({send,balance})=>{
 await send('/exit-conferences',draftPayload(1507));const made=await send('/loads',{invoiceIds:[draftPayload(1507).invoices[0].accessKey],loadNumber:'DEL-7',mode:'direct'});await send(`/exit-conferences/${made.data.load.id}/dispatch-direct`,{});await send(`/loads/${made.data.load.id}`,undefined,'DELETE');
 let available=(await send('/load-invoices')).data.invoices;const remount=await send('/loads',{invoiceIds:[available[0].id],loadNumber:'DEL-8',mode:'conference'});assert.equal(remount.status,201,JSON.stringify(remount.data));
 assert.equal((await send(`/loads/${remount.data.load.id}/cancel`,{})).status,200);available=(await send('/load-invoices')).data.invoices;assert.equal(available.length,1);assert.equal(available[0].alreadyDispatched,true);assert.equal(await balance(),38);
 const exit=(await store.collection('exits').get()).docs[0];await exit.ref.update({status:'Estornada'});
 const blocked=await send('/loads',{invoiceIds:[available[0].id],loadNumber:'DEL-9',mode:'direct'});assert.equal(blocked.status,409,JSON.stringify(blocked.data));
}));

test('leitor de saída converte 1 caixa em 50 UN e rejeita unidade incompatível sem contar',async()=>loadScenario(async({send,balance})=>{
 await store.collection('products').doc('p').update({qtyPerBox:50});
 await send('/entries/batch',{items:[{clientRequestId:'extra-stock',entryDate:'2026-12-17',entryCode:'ENT-P',originalQty:2,unitUsed:'CX',entryType:'Compra',stockPool:'normal'}]});
 await send('/exit-conferences',draftPayload(1508,'12345678000199',50));const made=await send('/loads',{invoiceIds:[draftPayload(1508).invoices[0].accessKey],loadNumber:'CAIXA-50',mode:'conference'});assert.equal(made.status,201,JSON.stringify(made.data));const id=made.data.load.id;
 assert.equal((await send(`/exit-conferences/${id}/scan`,{scannedCode:'7891234567890',qty:1,unitUsed:'TON'})).status,400);
 const read=await send(`/exit-conferences/${id}/scan`,{scannedCode:'7891234567890',qty:1,unitUsed:'__STOCK__'});assert.equal(read.status,200,JSON.stringify(read.data));assert.equal(read.data.conference.items[0].countedUnits,50);assert.equal(read.data.conference.items[0].countedBoxes,1);
 assert.equal((await send(`/exit-conferences/${id}/finalize`,{})).status,200);assert.equal(await balance(),90);
}));
test('exclusão de carga mista libera notas pendentes e já baixadas mantendo a baixa de cada nota',async()=>loadScenario(async({send,balance})=>{
 await directXml(send,1509,3);await send('/exit-conferences',draftPayload(1510));const available=(await send('/load-invoices')).data.invoices;
 const made=await send('/loads',{invoiceIds:available.map((i:any)=>i.id),loadNumber:'MISTA-DEL',mode:'conference'});assert.equal(made.status,201,JSON.stringify(made.data));assert.equal(await balance(),37);
 const deleted=await send(`/loads/${made.data.load.id}`,undefined,'DELETE');assert.equal(deleted.status,200,JSON.stringify(deleted.data));
 const released=(await send('/load-invoices')).data.invoices;assert.equal(released.length,2);assert.equal(released.filter((i:any)=>i.alreadyDispatched).length,1);
 const next=await send('/loads',{invoiceIds:released.map((i:any)=>i.id),loadNumber:'MISTA-NOVA',mode:'direct'});assert.equal(next.status,201,JSON.stringify(next.data));assert.equal((await send(`/exit-conferences/${next.data.load.id}/dispatch-direct`,{})).status,200);assert.equal(await balance(),35);assert.equal((await store.collection('exits').get()).size,2);
}));
test('exclusão concorrente com finalização libera notas consistentes com o saldo efetivo',async()=>loadScenario(async({send,balance})=>{
 await send('/exit-conferences',draftPayload(1511));const made=await send('/loads',{invoiceIds:[draftPayload(1511).invoices[0].accessKey],loadNumber:'RACE-DEL',mode:'direct'});const id=made.data.load.id;
 const [deleted,dispatched]=await Promise.all([send(`/loads/${id}`,undefined,'DELETE'),send(`/exit-conferences/${id}/dispatch-direct`,{})]);assert.equal(deleted.status,200,JSON.stringify(deleted.data));assert.ok([200,404,409].includes(dispatched.status),JSON.stringify(dispatched));
 const released=(await send('/load-invoices')).data.invoices;assert.equal(released.length,1);const qty=await balance();assert.ok([38,40].includes(qty));assert.equal(released[0].alreadyDispatched,qty===38);
}));

test('remontagem de XML já baixado conserva a conversão histórica se o cadastro mudar',async()=>loadScenario(async({send})=>{
 const invoice=draftPayload(1512).invoices[0];const out=await send('/xml-imports/confirm',{direction:'exit',invoices:[{...invoice,totalOriginalRows:1}],rows:[{rowKey:'snapshot-factor',accessKey:invoice.accessKey,invoiceNumber:invoice.invoiceNumber,manualProductId:'p',issueDate:'2026-12-17',originalQty:3,unitUsed:'CX',movementType:'Venda',stockPool:'normal'}]});assert.equal(out.status,201,JSON.stringify(out.data));
 await store.collection('products').doc('p').update({qtyPerBox:50});
 const candidate=(await send('/load-invoices')).data.invoices[0];assert.equal(candidate.items[0].nfConvertedUnits,3);assert.equal(candidate.items[0].qtyPerBox,1);
}));

async function inventoryFixtures(send:(path:string,body?:any,method?:string)=>Promise<{status:number;data:any}>){
 for(const [id,code] of [['inv-p','INV-P'],['inv-q','INV-Q']]){
  await store.collection('products').doc(id).set({id,name:'PRODUTO '+id,ean:id==='inv-p'?'7890000000011':'7890000000028',entryCode:code,exitCode:code,entryUnit:'UN',stockUnit:'CX',qtyPerBox:12,status:'Ativo',category:'Teste',minStock:0,pricePerUnit:2.5,pricePerBox:30});
  for(const stockPool of ['normal','resale','improper'])for(const [suffix,positionCode,expiryDate] of [['early','A01','2028-01-01'],['late','','2029-01-01']]){
   const r=await send('/entries/batch',{items:[{clientRequestId:`${id}-${stockPool}-${suffix}`,entryDate:'2020-01-01',entryCode:code,originalQty:10,unitUsed:'CX',entryType:'Compra',stockPool,positionCode,expiryDate}]});assert.equal(r.status,201,JSON.stringify(r.data));
  }
 }
}
async function newInventory(send:any,pool:string,quantity=10,productId='inv-p'){
 const created=await send('/inventory',{stockPool:pool,name:'TESTE PARCIAL'});assert.equal(created.status,201,JSON.stringify(created.data));const id=created.data.count.id;
 const added=await send(`/inventory/${id}/items`,{productId,quantity,unit:'CX',clientRequestId:'reading-one'});assert.equal(added.status,201,JSON.stringify(added.data));return {id,item:added.data.item};
}
for(const pool of ['normal','resale','improper'])test(`inventário ${pool}: 20 -> 10 caixas substitui somente o contado, sem zerar outros produtos/estoques`,async()=>loadScenario(async({send})=>{
 await inventoryFixtures(send);const untouchedLots=()=>store.collection('stock_lots').get().then(s=>canonical(s.docs.filter(d=>d.data().productId!=='inv-p'||d.data().stockPool!==pool).map(d=>({id:d.id,...d.data()}))));const before=await untouchedLots();
 const otherBalances=()=>store.collection('stock_balances').get().then(s=>canonical(s.docs.filter(d=>d.id!==`inv-p__${pool}`).map(d=>({id:d.id,...d.data()}))));const balancesBefore=await otherBalances();
 const {id}=await newInventory(send,pool);const initial=await send('/inventory/'+id);assert.equal(initial.data.rows.length,1);assert.equal(initial.data.rows[0].productId,'inv-p');assert.equal(initial.data.rows[0].currentBoxes,20);assert.equal(initial.data.rows[0].countedBoxes,10);
 const body={confirm:true,reason:'Conferência física',productIds:['inv-p']};assert.equal((await send(`/inventory/${id}/adjust`,body)).status,409);
 assert.equal((await send(`/barcode/counts/${id}/items`,{scannedEan:'7890000000011',originalQty:1,unitUsed:'CX'})).status,409);
 await send(`/inventory/${id}/finish`,{});assert.equal((await send(`/inventory/${id}/adjust`,{...body,productIds:['inv-p','inv-q']})).status,400);
 const results=await Promise.all([send(`/inventory/${id}/adjust`,body),send(`/inventory/${id}/adjust`,body)]);assert.ok(results.every(r=>r.status===200),JSON.stringify(results));assert.equal(results.reduce((s,r)=>s+r.data.adjustedCount,0),1);
 assert.equal((await store.collection('stock_balances').doc(`inv-p__${pool}`).get()).data()?.currentBalanceUnits,120);
 const lots=(await store.collection('stock_lots').where('productId','==','inv-p').get()).docs.filter(d=>d.data().stockPool===pool);assert.equal(lots.reduce((s,d)=>s+Number(d.data().remainingQtyUnits),0),120);
 assert.equal(await untouchedLots(),before);assert.equal(await otherBalances(),balancesBefore);
 const report=(await send('/inventory/'+id)).data;assert.equal(report.rows[0].currentBoxes,10);assert.equal(report.rows[0].alreadyAdjusted,true);
 const adjustment=(await store.collection('stock_adjustments').where('countId','==',id).get()).docs[0].data();assert.equal(adjustment.systemUnitsBefore,240);assert.equal(adjustment.countedUnits,120);
 assert.equal((await send(`/exits/${adjustment.movementId}/reverse`,{reason:'Não reverter pelo menu incorreto'})).status,400);
 const out=await send('/exits/batch',{items:[{clientRequestId:'after-inventory',exitDate:'2020-01-01',productId:'inv-p',originalQty:1,unitUsed:'CX',exitType:'Venda',stockPool:pool,positionCode:''}]});assert.equal(out.status,201,JSON.stringify(out.data));
 assert.equal((await send(`/inventory/${id}/adjust`,body)).data.adjustedCount,0);assert.equal((await store.collection('stock_balances').doc(`inv-p__${pool}`).get()).data()?.currentBalanceUnits,108);
}));

test('inventário parcial usa saldo do momento do ajuste, conserva unidades lidas e aceita zero explícito',async()=>loadScenario(async({send})=>{
 await inventoryFixtures(send);const {id,item}=await newInventory(send,'normal');
 const repeated=await send(`/inventory/${id}/items`,{productId:'inv-p',quantity:10,unit:'CX',clientRequestId:'reading-one'});assert.equal(repeated.status,201);assert.equal((await send('/inventory/'+id)).data.items.length,1);
 await send(`/inventory/${id}/items`,{productId:'inv-p',quantity:6,unit:'UN',clientRequestId:'units'});
 assert.equal((await send('/inventory/'+id)).data.rows[0].countedUnits,126);
 await store.collection('products').doc('inv-p').update({qtyPerBox:24});assert.equal((await send('/inventory/'+id)).data.rows[0].countedUnits,126);
 await send(`/inventory/${id}/items/${item.id}`,{quantity:0},'PUT');const detail=(await send('/inventory/'+id)).data;assert.equal(detail.rows[0].countedUnits,6);
 const extra=detail.items.find((i:any)=>i.clientRequestId==='units');await send(`/inventory/${id}/items/${extra.id}`,undefined,'DELETE');assert.equal((await send('/inventory/'+id)).data.rows[0].countedUnits,0);assert.equal((await send('/inventory/'+id)).data.rows.length,1);
 await send(`/inventory/${id}/finish`,{});await send('/entries/batch',{items:[{entryDate:'2020-01-01',entryCode:'INV-P',originalQty:5,unitUsed:'CX',entryType:'Compra',stockPool:'normal'}]});
 assert.equal((await send(`/inventory/${id}/adjust`,{confirm:true,reason:'Produto contado ausente',productIds:['inv-p']})).status,200);assert.equal((await store.collection('stock_balances').doc('inv-p__normal').get()).data()?.currentBalanceUnits,0);
 assert.equal((await store.collection('stock_balances').doc('inv-q__normal').get()).data()?.currentBalanceUnits,240);
 assert.equal((await send(`/inventory/${id}/items`,{productId:'inv-p',quantity:1,unit:'CX'})).status,409);
 assert.equal((await send(`/inventory/${id}/items/${item.id}`,{quantity:1},'PUT')).status,409);
}));

test('inventário reconcilia saldo negativo e lotes, sem alterar movimentações anteriores',async()=>loadScenario(async({send})=>{
 await store.collection('products').doc('debt').set({id:'debt',name:'DÉBITO TESTE',entryCode:'DEBT',exitCode:'DEBT',ean:'',entryUnit:'UN',stockUnit:'CX',qtyPerBox:12,status:'Ativo'});
 await store.collection('stock_balances').doc('debt__resale').set({productId:'debt',stockPool:'resale',currentBalanceUnits:-12,totalEntriesUnits:0,totalExitsUnits:12});
 const {id}=await newInventory(send,'resale',2,'debt');await send(`/inventory/${id}/finish`,{});const adjusted=await send(`/inventory/${id}/adjust`,{confirm:true,reason:'Reconciliação física',productIds:['debt']});assert.equal(adjusted.status,200,JSON.stringify(adjusted.data));
 const balance=(await store.collection('stock_balances').doc('debt__resale').get()).data()!;assert.equal(balance.currentBalanceUnits,24);assert.equal(balance.totalEntriesUnits,36);assert.equal(balance.totalExitsUnits,12);
 const lots=(await store.collection('stock_lots').where('productId','==','debt').get()).docs;assert.equal(lots.reduce((s,d)=>s+Number(d.data().remainingQtyUnits),0),24);
 const entry=(await store.collection('entries').where('inventoryCountId','==',id).get()).docs[0];assert.equal((await send(`/entries/${entry.id}/reverse`,{reason:'Tentativa de reverter isoladamente'})).status,400);
}));

test('inventário trata saldo legado sem totais e preserva contagens anteriores/permissões',async()=>loadScenario(async({send})=>{
 await inventoryFixtures(send);await store.collection('stock_balances').doc('inv-p__normal').set({productId:'inv-p',stockPool:'normal',currentBalanceUnits:240});
 const {id}=await newInventory(send,'normal');await send(`/inventory/${id}/finish`,{});assert.equal((await send(`/inventory/${id}/adjust`,{confirm:true,reason:'Saldo legado',productIds:['inv-p']})).status,200);
 const b=(await store.collection('stock_balances').doc('inv-p__normal').get()).data()!;assert.equal(b.currentBalanceUnits,120);assert.equal(b.totalEntriesUnits-b.totalExitsUnits,120);
 const legacy=await send('/barcode/counts',{name:'HISTÓRICO ANTERIOR'});assert.equal(legacy.status,201);assert.equal((await send(`/inventory/${legacy.data.count.id}/finish`,{})).status,409);
 assert.ok((await send('/inventory')).data.inventories.some((c:any)=>c.id===legacy.data.count.id));
 assert.equal((await send('/inventory',{stockPool:'errado'})).status,400);
 await store.collection('users').doc('admin-test').update({role:'consulta'});assert.equal((await send('/inventory')).status,200);assert.equal((await send('/inventory',{stockPool:'normal'})).status,403);
 await store.collection('users').doc('admin-test').update({role:'conferente'});assert.equal((await send('/inventory')).status,403);
}));

test('relatório de devolução distingue valor comercial, unidade base, caixa e preço cadastrado depois',async()=>loadScenario(async({send})=>{
 await store.collection('products').doc('p').update({qtyPerBox:12,pricePerUnit:null,pricePerBox:null});
 const base={entryDate:'2020-01-01',entryCode:'ENT-P',originalQty:2,unitUsed:'CX',entryType:'Devolução',invoiceNumber:'VALOR-RET',returnReference:'123',returnReason:'LOTE',returnToStock:false};
 assert.equal((await send('/entries/batch',{items:[base]})).status,201);
 let report=(await send('/returns?invoiceNumber=VALOR-RET')).data;assert.equal(report.missingValues,1);assert.equal(report.items[0].total,null);
 assert.equal((await send('/products/p',{pricePerUnit:2.5,pricePerBox:30},'PUT')).status,200);
 report=(await send('/returns?invoiceNumber=VALOR-RET')).data;assert.equal(report.total,60);assert.equal(report.items[0].price,30);assert.equal(report.items[0].baseUnitPrice,2.5);assert.equal(report.items[0].boxPrice,30);assert.match(report.items[0].priceSource,/CADASTRO ATUAL/);
 const frozen=await send('/entries/batch',{items:[{...base,invoiceNumber:'FROZEN-RET'}]});assert.equal(frozen.status,201);
 await send('/products/p',{pricePerUnit:3,pricePerBox:36},'PUT');assert.equal((await send('/returns?invoiceNumber=FROZEN-RET')).data.total,60);
 assert.equal((await send('/entries/batch',{items:[{...base,invoiceNumber:'FREE-RET',xmlUnitPrice:0,xmlLineTotal:0,xmlPriceQty:2,xmlPriceUnit:'CX'}]})).status,201);
 assert.equal((await send('/returns?invoiceNumber=FREE-RET')).data.total,0);
}));

test('falha de gravação em inventário reverte todos os produtos, lotes e recibos',async()=>loadScenario(async({send})=>{
 await inventoryFixtures(send);const {id}=await newInventory(send,'normal');await send(`/inventory/${id}/items`,{productId:'inv-q',quantity:5,unit:'CX'});await send(`/inventory/${id}/finish`,{});
 const before=canonical((await store.collection('stock_balances').get()).docs.map(d=>d.data())),lots=canonical((await store.collection('stock_lots').get()).docs.map(d=>d.data()));
 const r=await send(`/inventory/${id}/adjust`,{confirm:true,reason:'Motivo\u0000inválido',productIds:['inv-p','inv-q']});assert.equal(r.status,500);
 assert.equal(canonical((await store.collection('stock_balances').get()).docs.map(d=>d.data())),before);assert.equal(canonical((await store.collection('stock_lots').get()).docs.map(d=>d.data())),lots);assert.equal((await store.collection('stock_adjustments').where('countId','==',id).get()).size,0);
}));

async function securityScenario(run:(ctx:{request:(path:string,body?:unknown,headers?:Record<string,string>,method?:string)=>Promise<{status:number;data:any;headers:Headers}>,admin:string})=>Promise<void>){
 await clean();await importBackup(fixture(),'security-fixture');await initDatabase();
 const admin=crypto.randomBytes(32).toString('hex');await store.collection('sessions').doc(admin).set({userId:'admin-test',expiresAt:new Date(Date.now()+3600000).toISOString()});
 const server=app.listen(0,'127.0.0.1');await new Promise<void>(r=>server.once('listening',r));const base=`http://127.0.0.1:${(server.address() as {port:number}).port}/api`;
 const request=async(path:string,body?:unknown,headers:Record<string,string>={},method=body===undefined?'GET':'POST')=>{const r=await fetch(base+path,{method,headers:{'Content-Type':'application/json',...headers},...(body===undefined?{}:{body:JSON.stringify(body)})});return {status:r.status,data:await r.json().catch(()=>null),headers:r.headers};};
 try{await run({request,admin});}finally{await new Promise<void>((resolve,reject)=>server.close(e=>e?reject(e):resolve()));}
}
test('segurança: reset administrativo revoga todas as sessões anteriores do usuário',async()=>securityScenario(async({request,admin})=>{
 const a={Authorization:`Bearer ${admin}`};const create=await request('/users',{name:'Sessão alvo',email:'session-reset@example.invalid',password:'local-target-password-123',role:'operador'},a);assert.equal(create.status,201);
 const login=await request('/auth/login',{email:'session-reset@example.invalid',password:'local-target-password-123'});assert.equal(login.status,200);
 assert.equal((await request('/users/'+create.data.id,{password:'new-target-password-456'},a,'PUT')).status,200);
 assert.equal((await request('/auth/me',undefined,{Authorization:`Bearer ${login.data.token}`})).status,401);
 assert.equal((await request('/auth/me',undefined,a)).status,200);
 assert.equal((await request('/auth/login',{email:'session-reset@example.invalid',password:'new-target-password-456'})).status,200);
}));
test('segurança: cookie inválido e sessão com expiração inválida são recusados sem erro interno',async()=>securityScenario(async({request})=>{
 assert.equal((await request('/auth/me',undefined,{Cookie:'armazempro_session=%ZZ'})).status,401);
 const bad=crypto.randomBytes(32).toString('hex');await store.collection('sessions').doc(bad).set({userId:'admin-test',expiresAt:'not-a-date'});
 assert.equal((await request('/auth/me',undefined,{Authorization:`Bearer ${bad}`})).status,401);
}));
test('segurança: tentativas de login são limitadas por origem e identificador',async()=>securityScenario(async({request})=>{
 for(let i=0;i<10;i++)assert.equal((await request('/auth/login',{email:'throttle-test@example.invalid',password:'incorrect-password'})).status,401);
 const blocked=await request('/auth/login',{email:'throttle-test@example.invalid',password:'incorrect-password'});assert.equal(blocked.status,429);assert.ok(Number(blocked.headers.get('retry-after'))>0);
 assert.equal((await request('/auth/login',{email:'admin-test@example.invalid',password:'local-test-password-123'})).status,200);
}));
test('segurança: administrador ativo final não pode ser desativado ou rebaixado',async()=>securityScenario(async({request,admin})=>{
 const a={Authorization:`Bearer ${admin}`};assert.equal((await request('/users/admin-test',{active:false},a,'PUT')).status,400);
 assert.equal((await request('/users/admin-test',{role:'operador'},a,'PUT')).status,400);
 assert.equal((await store.collection('users').doc('admin-test').get()).data()?.active,true);
}));
test('acesso restrito: Estoque pode contar e ajustar no Inventário sem abrir usuários/produtos',async()=>securityScenario(async({request,admin})=>{
 await store.collection('users').doc('admin-test').update({name:'Estoque',email:'estoque@armazem.com.br',role:'operador'});
 await store.collection('products').doc('sec-p').set({id:'sec-p',name:'TESTE INVENTÁRIO',entryCode:'SEC-P',ean:'7891234567890',entryUnit:'UN',stockUnit:'CX',qtyPerBox:12,status:'Ativo',privateInternalNote:'not-for-catalog'});
 const a={Authorization:`Bearer ${admin}`};assert.equal((await request('/inventory/catalog',undefined,a)).status,200);
 assert.equal((await request('/users',undefined,a)).status,403);assert.equal((await request('/products',undefined,a)).status,403);
 const started=await request('/inventory',{stockPool:'normal',name:'RESTRITO'},a);assert.equal(started.status,201);const id=started.data.count.id;
 assert.equal((await request('/inventory/'+id+'/items',{productId:'sec-p',quantity:10,unit:'CX'},a)).status,201);
 assert.equal((await request('/inventory/'+id+'/finish',{},a)).status,200);
 assert.equal((await request('/inventory/'+id+'/adjust',{confirm:true,reason:'Contagem local de teste',productIds:['sec-p']},a)).status,200);
 assert.equal((await store.collection('stock_balances').doc('sec-p__normal').get()).data()?.currentBalanceUnits,120);
 const catalog=await request('/inventory/catalog',undefined,a);assert.equal(catalog.data.products[0].privateInternalNote,undefined);
}));

test('matriz de acesso: todas as APIs privadas exigem sessão e escritas recusam consulta',async()=>securityScenario(async({request,admin})=>{
 const endpoints:Array<{path:string;method:string}>=[];
 for(const mounted of (app as any)._router.stack){
  const stack=mounted.handle?.stack;if(!stack)continue;
  for(const layer of stack){if(!layer.route)continue;const paths=Array.isArray(layer.route.path)?layer.route.path:[layer.route.path];
   for(const path of paths)for(const method of Object.keys(layer.route.methods))if(layer.route.methods[method])endpoints.push({path:String(path).replace(/:[A-Za-z0-9_]+/g,'security-missing'),method:method.toUpperCase()});
  }
 }
 assert.ok(endpoints.length>90);
 for(const e of endpoints){
  if(e.path==='/health'||e.path==='/auth/login')continue;
  const r=await request(e.path,e.method==='GET'?undefined:{},undefined,e.method);assert.equal(r.status,401,`anonymous ${e.method} ${e.path}`);
 }
 await store.collection('users').doc('admin-test').update({role:'consulta'});const a={Authorization:`Bearer ${admin}`};
 for(const e of endpoints){
  if(e.method==='GET'||e.path.startsWith('/auth/'))continue;
  const r=await request(e.path,{},a,e.method);assert.equal(r.status,403,`consulta ${e.method} ${e.path}`);
 }
 console.log(`Matriz: ${endpoints.length} rotas/métodos privados e permissões de consulta verificados.`);
}));
test('segurança: corpo de autenticação é pequeno e erro interno não revela diagnóstico SQL',async()=>securityScenario(async({request,admin})=>{
 assert.equal((await request('/auth/login',{email:'x'.repeat(20000),password:'test-password'})).status,413);
 const r=await request('/users',{name:'invalid\u0000name',email:'invalid-sql@example.invalid',password:'long-test-password',role:'operador'},{Authorization:`Bearer ${admin}`});assert.equal(r.status,500);assert.equal(r.data.error,'Erro interno do servidor.');
}));
test('segurança: renomear administrador não concede exclusão permanente nem controle dos responsáveis',async()=>securityScenario(async({request,admin})=>{
 await store.collection('users').doc('admin-test').update({name:'Mauro',email:'mauro@armazem.com.br'});
 await store.collection('users').doc('reserved-owner').set({id:'reserved-owner',name:'Admin',email:'admin@armazem.com.br',role:'admin',active:true,passwordHash:hashPassword('owner-test-password-123')});
 const a={Authorization:`Bearer ${admin}`};assert.equal((await request('/admin/permanent-invoices/search?direction=entry',undefined,a)).status,403);
 assert.equal((await request('/users/admin-test',{name:'Admin'},a,'PUT')).status,200);
 assert.equal((await request('/admin/permanent-invoices/search?direction=entry',undefined,a)).status,403);
 assert.equal((await request('/auth/login',{email:'admin',password:'owner-test-password-123'})).status,200);
 assert.equal((await request('/users/reserved-owner',{password:'attempted-reset-password'},a,'PUT')).status,403);
 assert.equal((await request('/admin/backup/export',undefined,a)).status,403);assert.equal((await request('/admin/backup/import',{collections:{}},a)).status,403);
 assert.equal((await request('/users',{name:'Alexandre',email:'alexandre@armazem.com.br',password:'another-test-password',role:'admin'},a)).status,403);
}));
test('backup protegido: responsável exporta, importação é atômica e troca de usuários revoga sessões',async()=>securityScenario(async({request,admin})=>{
 await store.collection('users').doc('admin-test').update({email:'admin@armazem.com.br'});const a={Authorization:`Bearer ${admin}`};
 assert.equal((await request('/admin/backup/export',undefined,a)).status,200);
 const products=Array.from({length:401},(_,i)=>({docId:'restore-'+i,data:{id:'restore-'+i,name:'VALID'}}));products.push({docId:'restore-bad',data:{id:'restore-bad',name:'invalid\u0000value'}});
 assert.equal((await request('/admin/backup/import',{collections:{products}},a)).status,500);
 assert.equal((await store.collection('products').doc('restore-0').get()).exists,false);
 assert.equal((await request('/admin/backup/import',{collections:{users:[{docId:'admin-test',data:{active:false}}]}},a)).status,400);
 assert.equal((await request('/users/admin-test',{role:'operador'},a,'PUT')).status,400);
 const target='restored-user';await store.collection('users').doc(target).set({id:target,name:'TARGET',email:'restored@example.invalid',role:'operador',active:true,passwordHash:hashPassword('local-restore-password')});
 const token=crypto.randomBytes(32).toString('hex');await store.collection('sessions').doc(token).set({userId:target,expiresAt:new Date(Date.now()+3600000).toISOString()});
 assert.equal((await request('/admin/backup/import',{collections:{users:[{docId:target,data:{name:'TARGET UPDATED'}}]}},a)).status,200);
 assert.equal((await request('/auth/me',undefined,{Authorization:`Bearer ${token}`})).status,401);
 assert.equal((await request('/auth/me',undefined,a)).status,200);
}));
test('senha própria: alteração preserva a sessão atual e revoga as demais de forma atômica',async()=>securityScenario(async({request,admin})=>{
 const other=crypto.randomBytes(32).toString('hex');await store.collection('sessions').doc(other).set({userId:'admin-test',expiresAt:new Date(Date.now()+3600000).toISOString()});
 const a={Authorization:`Bearer ${admin}`};assert.equal((await request('/auth/change-password',{currentPassword:'local-test-password-123',newPassword:'new-long-local-password'},a)).status,200);
 assert.equal((await request('/auth/me',undefined,a)).status,200);assert.equal((await request('/auth/me',undefined,{Authorization:`Bearer ${other}`})).status,401);
 assert.equal((await request('/auth/change-password',{currentPassword:'local-test-password-123',newPassword:'another-long-password'},a)).status,400);
}));

test('contas existentes: senha antiga continua utilizável; reativação não ressuscita sessão',async()=>securityScenario(async({request,admin})=>{
 const id='legacy-password';await store.collection('users').doc(id).set({id,name:'LEGACY',email:'legacy@example.invalid',role:'operador',active:true,passwordHash:hashPassword('old4')});
 const logged=await request('/auth/login',{email:'legacy@example.invalid',password:'old4'});assert.equal(logged.status,200);
 const a={Authorization:`Bearer ${admin}`};assert.equal((await request('/users/'+id,{active:false},a,'PUT')).status,200);assert.equal((await request('/users/'+id,{active:true},a,'PUT')).status,200);
 assert.equal((await request('/auth/me',undefined,{Authorization:`Bearer ${logged.data.token}`})).status,401);
 assert.equal((await request('/auth/login',{email:'legacy@example.invalid',password:'old4'})).status,200);
 assert.equal((await request('/users',{name:'Too short',email:'short@example.invalid',password:'12345678',role:'operador'},a)).status,400);
}));
