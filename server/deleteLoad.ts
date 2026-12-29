import crypto from 'node:crypto';
import {db,COLLECTIONS,buildAuditLogDoc} from './database.ts';
import {buildItemDocFromPayload,type ExitConferenceInvoiceMeta} from './routes/exitConferenceRoutes.ts';
import type {ProductLookupRow} from './helpers.ts';
const fail=(message:string,statusCode=409)=>Object.assign(new Error(message),{statusCode});
const norm=(v:unknown)=>String(v||'').trim().toUpperCase();
/** Delete the grouping only. The full former load is archived atomically in audit_logs. */
export async function deleteLoad(id:string,user:{id:string;name:string}){
 return db.runTransaction(async tx=>{
  const ref=db.collection(COLLECTIONS.exitConferences).doc(id),snap=await tx.get(ref);
  const legacy=id.startsWith('legacy_')&&!snap.exists;
  const doc=snap.data();const number=legacy?id.slice(7):String(doc?.loadNumber||'');
  if(!number)throw fail('Carga não encontrada.',404);
  const [exits,imports,drafts,products,confs]=await Promise.all([COLLECTIONS.exits,COLLECTIONS.xmlImports,COLLECTIONS.loadInvoices,COLLECTIONS.products,COLLECTIONS.exitConferences].map(c=>tx.get(db.collection(c))));
  if(legacy&&confs.docs.some(c=>norm(c.data().loadNumber)===norm(number)))throw fail('A carga mudou. Atualize a lista antes de excluir.');
  const committedIds=new Set<string>(doc?.committedExitIds||[]);
  const linkedIds=new Set<string>((doc?.invoices||[]).flatMap((i:any)=>i.alreadyDispatchedExitIds||[]));
  const movements=exits.docs.filter(e=>legacy?norm(e.data().loadNumber)===norm(number):e.data().loadId===id||e.data().conferenceId===id||committedIds.has(e.id)||linkedIds.has(e.id));
  if(legacy&&!movements.length)throw fail('Carga não encontrada.',404);
  if(movements.some(e=>e.data().status==='Estornada'))throw fail('A carga contém saídas estornadas. Revise as notas antes de liberar a montagem.');
  if([...committedIds,...linkedIds].some(key=>!movements.some(e=>e.id===key)))throw fail('Uma saída vinculada não foi encontrada. Revise a carga antes de excluir.');
  if(movements.some(e=>e.data().loadId&&e.data().loadId!==id))throw fail('Uma nota já está vinculada a outra carga. Atualize a lista.');
  const metadata=new Map(imports.docs.map(i=>[i.id,i.data()]));
  const productMap=new Map(products.docs.map(p=>[p.id,{...p.data(),id:p.id} as ProductLookupRow]));
  const invoices:ExitConferenceInvoiceMeta[]=legacy?[]:structuredClone(doc!.invoices||[]);
  if(legacy)for(const movement of movements){
   const e=movement.data(),meta=metadata.get(String(e.xmlImportId))||{};
   const key=String(e.accessKey||e.invoiceNumber||'SEM NF');
   if(!invoices.some(i=>i.invoiceKey===key))invoices.push({invoiceKey:key,accessKey:String(e.accessKey||''),invoiceNumber:String(e.invoiceNumber||'SEM NF'),issueDate:String(meta.issueDate||e.issueDate||''),series:String(meta.series||''),fileName:String(meta.fileName||''),xmlSha256:String(meta.xmlSha256||''),issuerName:String(meta.issuerName||''),issuerDoc:String(meta.issuerDoc||''),recipientName:String(meta.recipientName||'Destino não informado no registro'),recipientDoc:String(meta.recipientDoc||''),recipientAddress:String(meta.recipientAddress||''),addedAt:String(meta.importedAt||e.createdAt||''),addedByName:String(e.userName||'')});
  }
  const now=new Date().toISOString();
  const previousDrafts=drafts.docs.filter(d=>d.data().loadId===id);
  const released:string[]=[];
  for(const invoice of invoices){
   const matches=movements.filter(row=>{const e=row.data();return invoice.accessKey?e.accessKey===invoice.accessKey: String(e.invoiceNumber||'SEM NF')===invoice.invoiceNumber;});
   const oldDraft=previousDrafts.find(d=>d.data().invoice?.invoiceKey===invoice.invoiceKey)?.data();
   const already=Boolean(legacy||doc?.committed||invoice.alreadyDispatchedExitIds?.length);
   if(already&&!matches.length)throw fail(`Não foi possível localizar as baixas da NF ${invoice.invoiceNumber}.`);
   const draftId='released_'+crypto.createHash('sha256').update(id+'|'+invoice.invoiceKey).digest('hex').slice(0,32);
   let items=oldDraft?.items||doc?.items?.filter((it:any)=>it.invoiceKey===invoice.invoiceKey)||[];
   if(already){
    items=matches.map((row,index)=>{
     const e=row.data(),product=productMap.get(String(e.productId));if(!product)throw fail(`Cadastro do produto da NF ${invoice.invoiceNumber} não encontrado.`);
     const snapshot=doc?.items?.find((it:any)=>it.invoiceKey===invoice.invoiceKey&&it.productId===e.productId);
     const factor=snapshot?.qtyPerBox||(Number(e.convertedQty)>0?Number(e.convertedUnits)/Number(e.convertedQty):0)||product.qtyPerBox;
     return {...buildItemDocFromPayload({raw:{...e,itemId:undefined,xmlQty:e.originalQty,xmlUnit:e.unitUsed,xmlDescription:e.productNameSnapshot,ean:e.eanSnapshot},product:{...product,qtyPerBox:factor},itemIndex:index,defaultExitType:String(e.exitType||'Venda'),defaultStockPool:e.stockPool||'normal',defaultPositionCode:String(e.positionCode||''),fallbackInvoice:invoice}),stockAlreadyDeducted:true};
    });
   }
   if(!items.length)throw fail(`A NF ${invoice.invoiceNumber} está sem itens. Revise a carga.`);
   const releasedInvoice={...invoice,...(already?{alreadyDispatchedExitIds:matches.map(e=>e.id),sourceXmlImportId:invoice.sourceXmlImportId||String(matches[0]?.data().xmlImportId||'')}:{})};
   tx.set(db.collection(COLLECTIONS.loadInvoices).doc(draftId),{id:draftId,invoice:releasedInvoice,items,createdAt:invoice.addedAt||doc?.createdAt||now,createdByName:invoice.addedByName||'',loadId:'',loadNumber:'',alreadyDispatched:already,releasedFromLoad:id,releasedAt:now});
   released.push(draftId);
   if(invoice.accessKey){
    const lock=await tx.get(db.collection(COLLECTIONS.importedInvoices).doc(`${invoice.accessKey}_exit`));
    if(!already){
     if(!lock.exists||lock.data()?.conferenceId!==id)throw fail(`A reserva da NF ${invoice.invoiceNumber} mudou. Revise a carga.`);
     tx.update(lock.ref,{conferenceId:'',loadNumber:'',loadInvoiceId:draftId,status:'Pendente de carga'});
    }else if(lock.exists)tx.update(lock.ref,{loadNumber:''});
   }
  }
  for(const movement of movements)tx.update(movement.ref,{loadId:'',loadNumber:''});
  const sourceIds=new Set(movements.map(m=>String(m.data().xmlImportId||'')));
  for(const imported of imports.docs)if(imported.data().conferenceId===id||sourceIds.has(imported.id))tx.update(imported.ref,{loadNumber:''});
  for(const draft of previousDrafts)tx.delete(draft.ref);
  if(snap.exists)tx.delete(ref);
  const audit=buildAuditLogDoc({userId:user.id,userName:user.name,operationType:'CARGA_EXCLUIDA',entityType:'exit_conference',entityId:id,invoiceNumber:invoices.map(i=>i.invoiceNumber).join(', '),details:JSON.stringify({message:`Montagem ${number} excluída. Notas liberadas, baixas de estoque preservadas.`,previousLoad:doc||{id,loadNumber:number,invoices,legacy:true},previousDrafts:previousDrafts.map(d=>d.data()),previousMovements:movements.map(e=>({id:e.id,...e.data()})),releasedInvoiceIds:released})});
  tx.set(db.collection(COLLECTIONS.auditLogs).doc(audit.id),audit);
  return {ok:true,releasedInvoices:released.length,stockPreserved:true};
 });
}
