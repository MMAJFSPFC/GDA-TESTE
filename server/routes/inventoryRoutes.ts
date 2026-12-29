import express from 'express';
import crypto from 'node:crypto';
import {db,COLLECTIONS,roundUnits,roundUnitsToBoxes,getDocUnits,computeMovementUnitsAndBoxes,buildAuditLogDoc,computeNextPositionStatus,normalizePos,UNITS_EPSILON} from '../database.ts';
import {asyncHandler,requireAuth,requireRole,sortLotsFEFO,type StockPool} from '../helpers.ts';
import {registrationDate} from '../registrationDate.ts';
import {baseUnitLabel,catalogPrices} from '../../shared/productValues.ts';

type Data=Record<string,any>;
export const inventoryRouter=express.Router();
inventoryRouter.use('/inventory',requireAuth,requireRole(['admin','operador','consulta']));
const edit=requireRole(['admin','operador']);
function fail(status:number,message:string):never{throw Object.assign(new Error(message),{statusCode:status});}
function scope(raw:unknown):StockPool{if(!['normal','resale','improper'].includes(String(raw)))fail(400,'Selecione NORMAL, GDA ou IMPRÓPRIO.');return raw as StockPool;}
function partial(c:Data){if(c.mode!=='partial')fail(409,'Esta contagem anterior está disponível somente para consulta. Inicie um novo inventário.');}
function quantity(raw:unknown){const q=Number(raw);if((typeof raw!=='number'&&typeof raw!=='string')||(typeof raw==='string'&&!raw.trim())||!Number.isFinite(q)||q<0||q>1e9)fail(400,'Quantidade inválida. Informe zero ou um número positivo.');return q;}
function factor(p:Data){const f=Number(p.qtyPerBox);if(!Number.isFinite(f)||f<=0)fail(400,'Fator de embalagem inválido no cadastro do produto.');return f;}
function itemUnits(item:Data,p:Data){return item.convertedUnits!==undefined?Number(item.convertedUnits):getDocUnits(undefined,item.convertedQty,Number(item.qtyPerBoxSnapshot)||factor(p));}
function currentUnits(b:Data|undefined,lotUnits:number,f:number){
 if(b?.currentBalanceUnits!=null)return Number(b.currentBalanceUnits);
 if(b?.currentBalance!=null)return roundUnits(Number(b.currentBalance)*f);
 if(b&&(b.totalEntriesUnits!=null||b.totalEntries!=null))return roundUnits(getDocUnits(b.totalEntriesUnits,b.totalEntries,f)-getDocUnits(b.totalExitsUnits,b.totalExits,f));
 return roundUnits(lotUnits);
}
function summarize(c:Data){return {id:c.id,name:c.name,status:c.status,stockPool:c.stockPool||'normal',mode:c.mode||'legacy',notes:c.notes||'',startedAt:c.startedAt,finishedAt:c.finishedAt||'',userName:c.userName||'',appliedProductIds:c.appliedProductIds||[]};}
async function view(id:string){
 const [c,itemsSnap,adjusts]=await Promise.all([db.collection(COLLECTIONS.inventoryCounts).doc(id).get(),db.collection(COLLECTIONS.inventoryCountItems).where('countId','==',id).get(),db.collection(COLLECTIONS.stockAdjustments).where('countId','==',id).get()]);
 if(!c.exists)fail(404,'Inventário não encontrado.');const count=c.data()!;const pool=scope(count.stockPool||'normal');
 const items=itemsSnap.docs.map(d=>d.data()).sort((a,b)=>String(a.scannedAt).localeCompare(String(b.scannedAt)));
 const ids=[...new Set(items.filter(i=>i.isRegistered&&i.productId).map(i=>String(i.productId)))];
 const products=await Promise.all(ids.map(pid=>db.collection(COLLECTIONS.products).doc(pid).get()));
 const balances=await Promise.all(ids.map(pid=>db.collection(COLLECTIONS.stockBalances).doc(`${pid}__${pool}`).get()));
 const lots=await Promise.all(ids.map(pid=>db.collection(COLLECTIONS.stockLots).where('productId','==',pid).get()));
 const adjusted=new Map(adjusts.docs.map(d=>[String(d.data().productId),d.data()]));
 const rows=ids.map((pid,index)=>{
  const p=products[index].data();if(!p)return {productId:pid,name:'PRODUTO REMOVIDO',registered:false,countedUnits:0,currentUnits:0,qtyPerBox:1,alreadyAdjusted:false,code:'',ean:'',unit:'UN',countedBoxes:0,currentBoxes:0,differenceUnits:0};
  const f=factor(p);const counted=roundUnits(items.filter(i=>i.productId===pid).reduce((sum,i)=>sum+itemUnits(i,p),0));
  const physical=lots[index].docs.filter(l=>(l.data().stockPool||'normal')===pool).reduce((sum,l)=>sum+getDocUnits(l.data().remainingQtyUnits,l.data().remainingQtyBoxes,f),0);
  const balance=currentUnits(balances[index].data(),physical,f);const a=adjusted.get(pid);
  return {productId:pid,name:p.name,registered:true,code:p.entryCode||p.exitCode||'',ean:p.ean||'',unit:baseUnitLabel(p),qtyPerBox:f,countedUnits:counted,countedBoxes:roundUnitsToBoxes(counted,f),currentUnits:balance,currentBoxes:roundUnitsToBoxes(balance,f),differenceUnits:roundUnits(counted-balance),alreadyAdjusted:Boolean(a),adjustedAt:a?.createdAt||''};
 });
 return {count:summarize({...count,id}),items,rows};
}

inventoryRouter.get('/inventory',asyncHandler(async(_req,res)=>{
 const snap=await db.collection(COLLECTIONS.inventoryCounts).orderBy('startedAt','desc').limit(200).get();res.json({inventories:snap.docs.map(d=>summarize({...d.data(),id:d.id}))});
}));
inventoryRouter.post('/inventory',edit,asyncHandler(async(req,res)=>{
 const stockPool=scope(req.body?.stockPool),now=new Date().toISOString(),id=crypto.randomUUID();
 const clientRequestId=String(req.body?.clientRequestId||crypto.randomUUID()).slice(0,200);
 const count={id,mode:'partial',stockPool,onlyCounted:true,name:String(req.body?.name||`INVENTÁRIO ${registrationDate(now)}`).trim().toUpperCase().slice(0,120),notes:String(req.body?.notes||'').slice(0,1000),status:'Em andamento',startedAt:now,referenceAt:now,finishedAt:'',updatedAt:now,userId:req.user!.id,userName:req.user!.name,clientRequestId,appliedProductIds:[]};
 const saved=await db.runTransaction(async tx=>{
  const old=await tx.get(db.collection(COLLECTIONS.inventoryCounts).where('clientRequestId','==',clientRequestId));
  if(!old.empty){const row=old.docs[0].data();if(row.mode!=='partial'||row.stockPool!==stockPool)fail(409,'Esta solicitação já iniciou outro inventário.');return row;}
  tx.set(db.collection(COLLECTIONS.inventoryCounts).doc(id),count);
  const audit=buildAuditLogDoc({userId:req.user!.id,userName:req.user!.name,operationType:'INVENTARIO_INICIADO',entityType:'inventory_count',entityId:id,details:`Inventário parcial ${count.name}, estoque ${stockPool}. Nenhum saldo alterado.`});tx.set(db.collection(COLLECTIONS.auditLogs).doc(audit.id),audit);return count;
 });res.status(201).json({count:summarize(saved)});
}));
inventoryRouter.get('/inventory/catalog',asyncHandler(async(_req,res)=>{
 const products=await db.collection(COLLECTIONS.products).get();
 res.json({products:products.docs.map(d=>{const p=d.data();return {id:d.id,name:String(p.name||''),ean:String(p.ean||''),entryCode:String(p.entryCode||''),exitCode:String(p.exitCode||''),entryUnit:String(p.entryUnit||'UN'),stockUnit:String(p.stockUnit||'CX'),qtyPerBox:Number(p.qtyPerBox)||1,...catalogPrices(p as any)};})});
}));
inventoryRouter.get('/inventory/:id',asyncHandler(async(req,res)=>{res.json(await view(String(req.params.id)));}));
inventoryRouter.post('/inventory/:id/items',edit,asyncHandler(async(req,res)=>{
 const countId=String(req.params.id),productId=String(req.body?.productId||''),q=quantity(req.body?.quantity),unit=String(req.body?.unit||'').toUpperCase(),key=String(req.body?.clientRequestId||crypto.randomUUID()).slice(0,200);
 if(!productId)fail(400,'Selecione um produto cadastrado.');
 const result=await db.runTransaction(async tx=>{
  const [c,p,items]=await Promise.all([tx.get(db.collection(COLLECTIONS.inventoryCounts).doc(countId)),tx.get(db.collection(COLLECTIONS.products).doc(productId)),tx.get(db.collection(COLLECTIONS.inventoryCountItems).where('countId','==',countId))]);
  if(!c.exists)fail(404,'Inventário não encontrado.');partial(c.data()!);
  const duplicate=items.docs.find(d=>d.data().clientRequestId===key);
  if(duplicate){const old=duplicate.data();if(old.productId!==productId||old.originalQty!==q||old.unitUsed!==unit)fail(409,'Esta leitura já foi registrada com outros dados.');return old;}
  if(c.data()?.status!=='Em andamento')fail(409,'Inventário finalizado. Inicie outro para uma nova contagem.');if(!p.exists)fail(400,'Produto não encontrado.');
  const prod=p.data()!,f=factor(prod);if(![String(prod.stockUnit||'CX').toUpperCase(),baseUnitLabel(prod)].includes(unit))fail(400,'Unidade incompatível com o produto.');
  const calc=q===0?{convertedUnits:0,convertedQty:0,conversionFactor:unit===prod.stockUnit?1:f}:computeMovementUnitsAndBoxes(q,unit,String(prod.stockUnit||'CX'),f);
  if(!Number.isSafeInteger(Math.round(calc.convertedUnits*1e6))||(q>0&&calc.convertedUnits===0))fail(400,'Quantidade fora da precisão suportada.');
  const id=crypto.randomUUID(),now=new Date().toISOString();const item={id,countId,productId,clientRequestId:key,isRegistered:true,scannedEan:prod.ean||'',productCodeSnapshot:prod.entryCode||prod.exitCode||'',descriptionSnapshot:prod.name,originalQty:q,unitUsed:unit,qtyPerBoxSnapshot:f,stockUnitSnapshot:prod.stockUnit||'CX',baseUnitSnapshot:baseUnitLabel(prod),...calc,positionCode:'',scanOrder:items.size+1,userId:req.user!.id,userName:req.user!.name,scannedAt:now};
  tx.set(db.collection(COLLECTIONS.inventoryCountItems).doc(id),item);tx.update(c.ref,{updatedAt:now});return item;
 });res.status(201).json({item:result});
}));
inventoryRouter.put('/inventory/:id/items/:itemId',edit,asyncHandler(async(req,res)=>{
 const q=quantity(req.body?.quantity);await db.runTransaction(async tx=>{
  const [c,i]=await Promise.all([tx.get(db.collection(COLLECTIONS.inventoryCounts).doc(String(req.params.id))),tx.get(db.collection(COLLECTIONS.inventoryCountItems).doc(String(req.params.itemId)))]);
  if(!c.exists||!i.exists||i.data()?.countId!==c.id)fail(404,'Leitura não encontrada.');partial(c.data()!);if(c.data()?.status!=='Em andamento')fail(409,'Inventário finalizado.');
  const row=i.data()!,f=Number(row.qtyPerBoxSnapshot)||1;const units=roundUnits(q*(row.unitUsed===row.stockUnitSnapshot?f:1));if(!Number.isSafeInteger(Math.round(units*1e6))||(q>0&&units===0))fail(400,'Quantidade fora da precisão suportada.');
  tx.update(i.ref,{originalQty:q,convertedUnits:units,convertedQty:roundUnitsToBoxes(units,f),updatedAt:new Date().toISOString()});
 });res.json({ok:true});
}));
inventoryRouter.delete('/inventory/:id/items/:itemId',edit,asyncHandler(async(req,res)=>{
 await db.runTransaction(async tx=>{const [c,i]=await Promise.all([tx.get(db.collection(COLLECTIONS.inventoryCounts).doc(String(req.params.id))),tx.get(db.collection(COLLECTIONS.inventoryCountItems).doc(String(req.params.itemId)))]);if(!c.exists||!i.exists||i.data()?.countId!==c.id)fail(404,'Leitura não encontrada.');partial(c.data()!);if(c.data()?.status!=='Em andamento')fail(409,'Inventário finalizado.');tx.delete(i.ref);});res.json({ok:true});
}));
inventoryRouter.post('/inventory/:id/finish',edit,asyncHandler(async(req,res)=>{
 await db.runTransaction(async tx=>{const [c,items]=await Promise.all([tx.get(db.collection(COLLECTIONS.inventoryCounts).doc(String(req.params.id))),tx.get(db.collection(COLLECTIONS.inventoryCountItems).where('countId','==',String(req.params.id)))]);if(!c.exists)fail(404,'Inventário não encontrado.');partial(c.data()!);if(c.data()?.status==='Finalizada')return;if(items.empty)fail(400,'Registre ao menos um produto antes de finalizar.');const now=new Date().toISOString();tx.update(c.ref,{status:'Finalizada',finishedAt:now,updatedAt:now});});res.json(await view(String(req.params.id)));
}));

inventoryRouter.post('/inventory/:id/adjust',edit,asyncHandler(async(req,res)=>{
 const id=String(req.params.id),reason=String(req.body?.reason||'').trim().slice(0,1000);
 const ids=[...new Set<string>((Array.isArray(req.body?.productIds)?req.body.productIds:[]).map((x:unknown)=>String(x)))];
 if(req.body?.confirm!==true||!ids.length||!reason)fail(400,'Selecione os produtos contados, informe a justificativa e confirme a substituição dos saldos.');
 const result=await db.runTransaction(async tx=>{
  const [c,itemSnap]=await Promise.all([tx.get(db.collection(COLLECTIONS.inventoryCounts).doc(id)),tx.get(db.collection(COLLECTIONS.inventoryCountItems).where('countId','==',id))]);
  if(!c.exists)fail(404,'Inventário não encontrado.');const count=c.data()!;partial(count);const stockPool=scope(count.stockPool);if(count.status!=='Finalizada')fail(409,'Finalize a contagem antes de ajustar o estoque.');
  const items=itemSnap.docs.map(d=>d.data());if(ids.some(pid=>!items.some(i=>i.isRegistered&&i.productId===pid)))fail(400,'Somente produtos efetivamente contados podem ser ajustados.');
  // All stock reads occur under the same write lock. Counts replace the balance at confirmation time.
  const plans=await Promise.all(ids.map(async pid=>{
   const [p,b,lots,a]=await Promise.all([tx.get(db.collection(COLLECTIONS.products).doc(pid)),tx.get(db.collection(COLLECTIONS.stockBalances).doc(`${pid}__${stockPool}`)),tx.get(db.collection(COLLECTIONS.stockLots).where('productId','==',pid)),tx.get(db.collection(COLLECTIONS.stockAdjustments).doc(`${id}__${pid}`))]);
   if(a.exists)return {pid,skip:true} as const;if(!p.exists)fail(400,'Um dos produtos contados foi removido do cadastro.');const prod=p.data()!,f=factor(prod);
   const scoped=lots.docs.filter(d=>(d.data().stockPool||'normal')===stockPool).map(d=>({...d.data(),id:d.id,positionCode:String(d.data().positionCode||''),remainingQtyUnits:getDocUnits(d.data().remainingQtyUnits,d.data().remainingQtyBoxes,f)}));
   const physical=roundUnits(scoped.reduce((sum,l)=>sum+l.remainingQtyUnits,0)),before=currentUnits(b.data(),physical,f);
   const target=roundUnits(items.filter(i=>i.productId===pid).reduce((sum,i)=>sum+itemUnits(i,prod),0));if(!Number.isFinite(before)||!Number.isFinite(target)||target<0)fail(400,'Saldo ou contagem inválidos. Nenhum ajuste aplicado.');
   return {pid,skip:false,prod,f,balance:b.data()||{},lots:scoped,physical,before,target,delta:roundUnits(target-before)} as const;
  }));
  const posCodes=[...new Set(plans.flatMap(p=>!p.skip?p.lots.map(l=>normalizePos(String(l.positionCode||''))):[]).filter(Boolean))];
  const positions=await Promise.all(posCodes.map(async code=>{const [p,l,e]=await Promise.all([tx.get(db.collection(COLLECTIONS.warehousePositions).doc(code)),tx.get(db.collection(COLLECTIONS.stockLots).where('positionCode','==',code)),tx.get(db.collection(COLLECTIONS.exits).where('positionCode','==',code))]);return {code,p,l,e};}));
  const now=new Date().toISOString(),date=registrationDate(now),changedLots=new Map<string,{units:number;boxes:number}>(),applied:string[]=[];
  for(const plan of plans){
   if(plan.skip)continue;const {pid,prod,f,before,target,physical,delta}=plan;const adjId=`${id}__${pid}`,movementId=Math.abs(delta)>UNITS_EPSILON?crypto.randomUUID():'',direction=delta>=0?'entry':'exit';
   const allocations:Data[]=[];let remove=Math.max(0,roundUnits(physical-target));
   for(const lot of sortLotsFEFO(plan.lots.filter(l=>l.remainingQtyUnits>UNITS_EPSILON) as any) as Data[]){
    if(remove<=UNITS_EPSILON)break;const take=roundUnits(Math.min(remove,Number(lot.remainingQtyUnits))),remaining=roundUnits(Number(lot.remainingQtyUnits)-take);
    const boxes=roundUnitsToBoxes(remaining,f);tx.update(db.collection(COLLECTIONS.stockLots).doc(lot.id),{remainingQtyUnits:remaining,remainingQtyBoxes:boxes,updatedAt:now});changedLots.set(lot.id,{units:remaining,boxes});
    allocations.push({lotId:lot.id,positionCode:lot.positionCode||'',expiryDate:lot.expiryDate||'',lotNumber:lot.lotNumber||'',qtyUnits:take,qtyBoxes:roundUnitsToBoxes(take,f)});remove=roundUnits(remove-take);
   }
   const added=roundUnits(Math.max(0,target-physical));let addedLotId='';
   if(added>UNITS_EPSILON){addedLotId=crypto.randomUUID();tx.set(db.collection(COLLECTIONS.stockLots).doc(addedLotId),{id:addedLotId,productId:pid,stockPool,positionCode:'',entryType:'Ajuste',entryId:direction==='entry'?movementId:'',invoiceNumber:'',lotNumber:'',manufactureDate:'',expiryDate:'',initialQtyUnits:added,remainingQtyUnits:added,initialQtyBoxes:roundUnitsToBoxes(added,f),remainingQtyBoxes:roundUnitsToBoxes(added,f),inventoryCountId:id,createdAt:now,updatedAt:now});}
   if(movementId){
    const amount=Math.abs(delta),boxes=roundUnitsToBoxes(amount,f);const movement:Data={id:movementId,clientRequestId:`inventory_${adjId}`,productId:pid,eanSnapshot:prod.ean||'',productNameSnapshot:prod.name,originalQty:boxes,unitUsed:prod.stockUnit||'CX',conversionFactor:1,convertedQty:boxes,convertedUnits:amount,stockPool,positionCode:'',invoiceNumber:'',accessKey:'',xmlImportId:'',xmlProductCode:'',lotNumber:'',manufactureDate:'',expiryDate:'',status:'Confirmada',notes:`Inventário ${count.name}: saldo ${before} -> ${target} unidades. ${reason}`,inventoryAbsolute:true,inventoryCountId:id,inventoryAdjustmentId:adjId,userId:req.user!.id,userName:req.user!.name,createdAt:now,reversedAt:'',reversedBy:'',reversalReason:''};
    if(direction==='entry'){movement.entryDate=date;movement.entryCodeSnapshot=prod.entryCode||'';movement.entryType='Ajuste';movement.entryModality='direta';}else{movement.exitDate=date;movement.exitCodeSnapshot=prod.exitCode||'';movement.exitType='Ajuste';movement.lotAllocations=allocations;movement.negativeAuthorized=false;}
    tx.set(db.collection(direction==='entry'?COLLECTIONS.entries:COLLECTIONS.exits).doc(movementId),movement);
   }
   const priorExits=getDocUnits(plan.balance.totalExitsUnits,plan.balance.totalExits,f);
   // Align old aggregate-only balances once, without rewriting historical movements.
   const entriesStart=roundUnits(priorExits+before),entries=roundUnits(entriesStart+Math.max(delta,0)),exits=roundUnits(priorExits+Math.max(-delta,0));
   tx.set(db.collection(COLLECTIONS.stockBalances).doc(`${pid}__${stockPool}`),{...plan.balance,productId:pid,stockPool,totalEntriesUnits:entries,totalExitsUnits:exits,currentBalanceUnits:target,totalEntries:roundUnitsToBoxes(entries,f),totalExits:roundUnitsToBoxes(exits,f),currentBalance:roundUnitsToBoxes(target,f),updatedAt:now});
   const adjustment={id:adjId,countId:id,productId:pid,productName:prod.name,stockPool,positionCode:'',systemQtyBefore:roundUnitsToBoxes(before,f),systemUnitsBefore:before,countedQty:roundUnitsToBoxes(target,f),countedUnits:target,difference:roundUnitsToBoxes(delta,f),differenceUnits:delta,physicalUnitsBefore:physical,physicalUnitsAfter:target,lotAllocations:allocations,addedLotId,movementId,adjustmentDirection:direction,reason,inventoryAbsolute:true,userId:req.user!.id,userName:req.user!.name,createdAt:now};
   tx.set(db.collection(COLLECTIONS.stockAdjustments).doc(adjId),adjustment);
   const audit=buildAuditLogDoc({userId:req.user!.id,userName:req.user!.name,operationType:'INVENTARIO_SALDO_SUBSTITUIDO',entityType:'inventory_count',entityId:id,productName:prod.name,originalQty:roundUnitsToBoxes(target,f),unitUsed:prod.stockUnit||'CX',details:JSON.stringify(adjustment)});tx.set(db.collection(COLLECTIONS.auditLogs).doc(audit.id),audit);applied.push(pid);
  }
  for(const pos of positions){
   if(!pos.p.exists||!pos.l.docs.some(l=>changedLots.has(l.id)))continue;let units=0,boxes=0;
   for(const lot of pos.l.docs){const changed=changedLots.get(lot.id),d=lot.data();units+=changed?.units??Number(d.remainingQtyUnits??d.remainingQtyBoxes??0);boxes+=changed?.boxes??Number(d.remainingQtyBoxes||0);}
   const p=pos.p.data()!;const status=computeNextPositionStatus({currentStatus:p.status||'Livre',statusNote:p.statusNote||'',totalLotBoxes:boxes,totalLotUnits:units,hasNegativeDeficitExit:pos.e.docs.some(e=>e.data().status==='Confirmada'&&e.data().negativeAuthorized)});tx.update(pos.p.ref,{status,updatedAt:now});
  }
  if(applied.length)tx.update(c.ref,{appliedProductIds:[...new Set([...(count.appliedProductIds||[]),...applied])],adjustedAt:now,updatedAt:now});return {adjustedCount:applied.length,alreadyAppliedCount:ids.length-applied.length};
 });res.json(result);
}));
