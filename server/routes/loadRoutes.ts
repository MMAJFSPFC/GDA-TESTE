import {deleteLoad} from '../deleteLoad.ts';
import express from 'express';
import {loadCandidates} from '../loadCandidates.ts';
import crypto from 'node:crypto';
import {db, COLLECTIONS, buildAuditLogDoc, getDocUnits, UNITS_EPSILON} from '../database.ts';
import {asyncHandler, requireAuth, requireRole, type AuthedRequest} from '../helpers.ts';
import {serializeDetail, type ExitConferenceDoc, type ExitConferenceItemDoc, type ExitConferenceInvoiceMeta} from './exitConferenceRoutes.ts';
export const loadRouter = express.Router();
const fail = (message:string, statusCode=400) => Object.assign(new Error(message),{statusCode});
function destination(i:ExitConferenceInvoiceMeta) { return (i.recipientDoc || i.recipientName).trim().toUpperCase(); }
loadRouter.get('/load-invoices', requireAuth, requireRole(['admin','operador']), asyncHandler(async (_req, res) => {
 res.json({invoices:await loadCandidates()});
}));
loadRouter.get('/loads', requireAuth, requireRole(['admin','operador','consulta']), asyncHandler(async (_req,res) => {
 const [snap,exits,imports,products] = await Promise.all([db.collection(COLLECTIONS.exitConferences).get(),db.collection(COLLECTIONS.exits).get(),db.collection(COLLECTIONS.xmlImports).get(),db.collection(COLLECTIONS.products).get()]);
 const productMap=new Map(products.docs.map(p=>[p.id,p.data()]));
 const docs=snap.docs.map(d=>d.data() as ExitConferenceDoc).filter(d=>d.loadNumber);
 const loads:any[]=docs.map(d=>({...serializeDetail(d),invoices:d.invoices}));
 const represented=new Set(docs.map(d=>d.id));
 const legacy=new Map<string,any>();
 for(const row of exits.docs){
  const e=row.data(),num=String(e.loadNumber||'').trim();
  if(!num || (represented.has(String(e.conferenceId||'')) || represented.has(String(e.loadId||'')))) continue;
  if(!legacy.has(num)) legacy.set(num,{id:'legacy_'+num,loadNumber:num,deliveryMode:'legacy',committed:true,status:'CONCLUÍDA',createdAt:String(e.createdAt||''),committedAt:String(e.createdAt||''),invoices:[],items:[],legacy:true});
  const l=legacy.get(num);
  const invoiceKey=String(e.accessKey||e.invoiceNumber||'SEM NF');
  const product=productMap.get(String(e.productId));
  l.items.push({productName:e.productNameSnapshot||'',xmlDescription:e.productNameSnapshot||'',xmlQty:e.originalQty,xmlUnit:e.unitUsed,nfConvertedUnits:e.convertedUnits,nfConvertedQty:e.convertedQty,qtyPerBox:Number(e.convertedQty)>0?Number(e.convertedUnits)/Number(e.convertedQty):undefined,entryUnit:product?.entryUnit||'UN',stockUnit:product?.stockUnit||'CX',productId:e.productId||'',ean:e.eanSnapshot||'',exitCode:e.exitCodeSnapshot||'',xmlProductCode:e.xmlProductCode||'',invoiceKey,invoiceNumber:e.invoiceNumber||'SEM NF',accessKey:e.accessKey||''});
  const meta=imports.docs.find(d=>d.id===e.xmlImportId || (e.accessKey && d.data().accessKey===e.accessKey))?.data();
  const key=String(e.accessKey||e.invoiceNumber||'SEM NF');
  if(!l.invoices.some((i:any)=>i.invoiceKey===key)) l.invoices.push({invoiceKey:key,invoiceNumber:e.invoiceNumber||'SEM NF',issueDate:meta?.issueDate||e.exitDate||'',recipientName:meta?.recipientName||'Destino não informado no registro',recipientDoc:meta?.recipientDoc||'',recipientAddress:meta?.recipientAddress||'',accessKey:e.accessKey||'',addedAt:String(meta?.importedAt||e.createdAt||'')});
  if(e.status==='Estornada') l.status='CONTÉM ESTORNOS';
 }
 res.json({loads:[...loads,...legacy.values()].sort((a,b)=>b.createdAt.localeCompare(a.createdAt))});
}));
loadRouter.post('/loads', requireAuth, requireRole(['admin','operador']), asyncHandler(async (req:AuthedRequest,res) => {
 const loadNumber=String(req.body?.loadNumber||'').trim().toUpperCase();
 const ids=[...new Set<string>((Array.isArray(req.body?.invoiceIds)?req.body.invoiceIds:[]).map(String))].sort();
 const mode=req.body?.mode;
 const truckPlate=String(req.body?.truckPlate||'').trim().toUpperCase();
 if(truckPlate.length>10)throw fail('Placa do caminhão inválida.');
 if (!loadNumber || loadNumber.length>80 || !ids.length || ids.length>50 || !['direct','conference'].includes(mode)) throw fail('Informe o número da carga, selecione de 1 a 50 notas e escolha a modalidade.');
 const id='load_'+crypto.randomUUID();
 const now=new Date().toISOString();
 const result=await db.runTransaction(async tx=>{
  const ref=db.collection(COLLECTIONS.exitConferences).doc(id);
  const existing=await tx.get(ref);
  if(existing.exists) {
   const d=existing.data()!;
   if(JSON.stringify(d.loadInvoiceIds)===JSON.stringify(ids) && d.deliveryMode===mode) return d as ExitConferenceDoc;
   throw fail('Esse número de carga já está em uso.',409);
  }
  const all=await tx.get(db.collection(COLLECTIONS.exitConferences));
  const sameNumber=all.docs.find(d=>String(d.data().loadNumber||'').trim().toUpperCase()===loadNumber);
  if(sameNumber){const d=sameNumber.data();if(JSON.stringify(d.loadInvoiceIds)===JSON.stringify(ids)&&d.deliveryMode===mode)return d as ExitConferenceDoc;throw fail('Esse número de carga já está em uso.',409);}
  const pastExits=await tx.get(db.collection(COLLECTIONS.exits));
  if(pastExits.docs.some(e=>String(e.data().loadNumber||'').trim().toUpperCase()===loadNumber))throw fail('Esse número de carga já está em uso no histórico.',409);
  const available = new Map((await loadCandidates(tx)).map(d=>[d.id,d]));
  const drafts=ids.map(i=>available.get(i));
  if(drafts.some(d=>!d)) throw fail('Uma das notas já foi montada em outra carga ou não está disponível.',409);
  const selected=drafts.map(d=>d!);
  for(const d of selected)for(const exitId of d.invoice.alreadyDispatchedExitIds||[]){const e=pastExits.docs.find(row=>row.id===exitId)?.data();if(!e||e.status==='Estornada'||e.loadId||e.loadNumber)throw fail('Uma nota já baixada foi estornada ou vinculada a outra carga. Atualize a lista.',409);}
  const invoices=selected.map(d=>d.invoice);
  if(invoices.some(i=>!destination(i))) throw fail('Nota sem destinatário identificado.');
  const items=selected.flatMap(d=>d.items).map((it,index)=>({...it,itemIndex:index+1}));
  const products=await Promise.all([...new Set(items.filter(it=>!it.stockAlreadyDeducted).map(it=>it.productId))].map(pid=>tx.get(db.collection(COLLECTIONS.products).doc(pid))));
  if(products.some(p=>!p.exists || p.data()?.deletedAt)) throw fail('Há produto excluído ou ausente nas notas selecionadas.');
  const locks=await Promise.all(invoices.filter(i=>i.accessKey && !i.alreadyDispatchedExitIds?.length).map(i=>tx.get(db.collection(COLLECTIONS.importedInvoices).doc(`${i.accessKey}_exit`))));
  if(locks.some(d=>!d.exists || d.data()?.status!=='Pendente de carga' || !ids.includes(String(d.data()?.loadInvoiceId)))) throw fail('Uma das notas já foi processada em outra operação.',409);
  const doc:ExitConferenceDoc={id,loadNumber,deliveryMode:mode,truckPlate,modality:'conferencia',status:'AGUARDANDO CONFERÊNCIA',defaultExitType:'Venda',defaultStockPool:'normal',defaultPositionCode:'',notes:mode==='direct'?'Carga para saída direta sem conferência':'Carga para conferência no leitor',invoices,items,history:[{eventId:crypto.randomUUID(),type:'CARGA_MONTADA',statusBefore:'',statusAfter:'AGUARDANDO CONFERÊNCIA',userId:req.user!.id,userName:req.user!.name,timestamp:now,message:`Carga ${loadNumber} montada com ${invoices.length} nota(s). Modalidade: ${mode==='direct'?'saída direta':'conferência'}. Baixas já realizadas serão preservadas; itens pendentes seguirão a modalidade escolhida.`}],createdById:req.user!.id,createdByName:req.user!.name,createdAt:now,updatedAt:now,committed:false,committedAt:'',committedById:'',committedByName:'',committedExitIds:[]};
  tx.set(ref,{...doc,truckPlate,loadInvoiceIds:ids});
  for(const d of selected) {
   tx.set(db.collection(COLLECTIONS.loadInvoices).doc(d.id),{...d,loadId:id,loadNumber});
   for(const exitId of d.invoice.alreadyDispatchedExitIds || []) tx.update(db.collection(COLLECTIONS.exits).doc(exitId),{loadId:id,loadNumber});
  }
  for(const lock of locks) tx.update(lock.ref,{conferenceId:id,loadNumber,status:mode==='direct'?'Saída direta pendente':'Em conferência'});
  const audit=buildAuditLogDoc({userId:req.user!.id,userName:req.user!.name,operationType:'CARGA_MONTADA',entityType:'exit_conference',entityId:id,invoiceNumber:invoices.map(i=>i.invoiceNumber).join(', '),details:doc.history[0].message});
  tx.set(db.collection(COLLECTIONS.auditLogs).doc(audit.id),audit);
  return doc;
 });
 res.status(201).json({load:{...serializeDetail(result),invoices:result.invoices}});
}));
// Removal from the active catalog is logical: historical movements keep their product links.
loadRouter.delete('/products/:id', requireAuth, requireRole(['admin']), asyncHandler(async(req:AuthedRequest,res)=>{
 const id=String(req.params.id),now=new Date().toISOString();
 await db.runTransaction(async tx=>{
  const ref=db.collection(COLLECTIONS.products).doc(id),snap=await tx.get(ref);
  if(!snap.exists) throw fail('Produto não encontrado.',404);
  if(snap.data()?.deletedAt) return;
  const [balances,lots,entries,exits,drafts]=await Promise.all([
   tx.get(db.collection(COLLECTIONS.stockBalances).where('productId','==',id)),
   tx.get(db.collection(COLLECTIONS.stockLots).where('productId','==',id)),
   tx.get(db.collection(COLLECTIONS.entryConferences)),tx.get(db.collection(COLLECTIONS.exitConferences)),tx.get(db.collection(COLLECTIONS.loadInvoices))]);
  const perBox=Number(snap.data()?.qtyPerBox)||1;
  if(balances.docs.some(d=>Math.abs(getDocUnits(d.data().currentBalanceUnits,d.data().currentBalance,perBox))>UNITS_EPSILON)||lots.docs.some(d=>Math.abs(getDocUnits(d.data().remainingQtyUnits,d.data().remainingQtyBoxes,perBox))>UNITS_EPSILON)) throw fail('Produto com saldo não pode ser excluído. Regularize o estoque primeiro.',409);
  if([...entries.docs,...exits.docs].some(d=>!d.data().committed && d.data().items?.some((it:any)=>it.productId===id))||drafts.docs.some(d=>!d.data().loadId && d.data().items?.some((it:any)=>it.productId===id))) throw fail('Produto está em uma nota ou conferência pendente.',409);
  tx.update(ref,{status:'Inativo',deletedAt:now,deletedById:req.user!.id,deletedByName:req.user!.name});
  const audit=buildAuditLogDoc({userId:req.user!.id,userName:req.user!.name,operationType:'PRODUTO_EXCLUIDO',entityType:'product',entityId:id,details:`Cadastro excluído por ${req.user!.name}. Nome: ${snap.data()?.name}. Histórico preservado.`});tx.set(db.collection(COLLECTIONS.auditLogs).doc(audit.id),audit);
 });res.json({ok:true});
}));

loadRouter.post('/loads/:id/cancel',requireAuth,requireRole(['admin','operador']),asyncHandler(async(req:AuthedRequest,res)=>{
 const id=String(req.params.id);
 await db.runTransaction(async tx=>{
  const ref=db.collection(COLLECTIONS.exitConferences).doc(id),snap=await tx.get(ref);
  if(!snap.exists || !snap.data()?.deliveryMode) throw fail('Carga não encontrada.',404);
  const doc=snap.data()!;
  if(doc.committed) throw fail('Carga já baixada não pode ser cancelada. Use o fluxo de estorno.',409);
  const drafts=await tx.get(db.collection(COLLECTIONS.loadInvoices).where('loadId','==',id));
  const locks=await Promise.all(drafts.docs.map(d=>tx.get(db.collection(COLLECTIONS.importedInvoices).doc(`${d.data().invoice.accessKey}_exit`))));
  for (let i=0;i<drafts.docs.length;i++) {
   const d=drafts.docs[i];
   if(d.data().alreadyDispatched) {
    tx.update(d.ref,{loadId:'',loadNumber:''});
    for(const exitId of d.data().invoice.alreadyDispatchedExitIds || []) {
     const exit=await tx.get(db.collection(COLLECTIONS.exits).doc(exitId));
     if(exit.exists && exit.data()?.loadId===id) tx.update(exit.ref,{loadId:'',loadNumber:''});
    }
   } else tx.update(d.ref,{loadId:'',loadNumber:''});
   if(locks[i].exists && locks[i].data()?.conferenceId===id) tx.update(locks[i].ref,{status:'Pendente de carga',conferenceId:'',loadNumber:''});
  }
  const audit=buildAuditLogDoc({userId:req.user!.id,userName:req.user!.name,operationType:'CARGA_CANCELADA',entityType:'exit_conference',entityId:id,details:JSON.stringify({message:'Carga cancelada antes da baixa; notas voltaram à montagem',previousLoad:doc})});tx.set(db.collection(COLLECTIONS.auditLogs).doc(audit.id),audit);tx.delete(ref);
 });res.json({ok:true});
}));

loadRouter.delete('/load-invoices/:id',requireAuth,requireRole(['admin','operador']),asyncHandler(async(req:AuthedRequest,res)=>{
 await db.runTransaction(async tx=>{
  const ref=db.collection(COLLECTIONS.loadInvoices).doc(String(req.params.id)),snap=await tx.get(ref);
  if(!snap.exists) throw fail('Nota pendente não encontrada.',404);
  const doc=snap.data()!;
  if(doc.alreadyDispatched) throw fail('Nota já baixada não pode ser removida pela montagem. Utilize o estorno de saída.',409);
  if(doc.loadId) throw fail('Cancele a carga antes de remover esta nota.',409);
  const lockRef=db.collection(COLLECTIONS.importedInvoices).doc(`${doc.invoice.accessKey}_exit`),lock=await tx.get(lockRef);
  if(lock.exists && lock.data()?.loadInvoiceId===snap.id && lock.data()?.status==='Pendente de carga')tx.delete(lockRef);
  const audit=buildAuditLogDoc({userId:req.user!.id,userName:req.user!.name,operationType:'NOTA_PENDENTE_REMOVIDA',entityType:'load_invoice',entityId:snap.id,invoiceNumber:doc.invoice.invoiceNumber,details:JSON.stringify({message:'Nota removida antes da montagem, sem movimentação de estoque',previousInvoice:doc})});tx.set(db.collection(COLLECTIONS.auditLogs).doc(audit.id),audit);tx.delete(ref);
 });res.json({ok:true});
}));

loadRouter.delete('/loads/:id',requireAuth,requireRole(['admin']),asyncHandler(async(req:AuthedRequest,res)=>{res.json(await deleteLoad(String(req.params.id),req.user!));}));
