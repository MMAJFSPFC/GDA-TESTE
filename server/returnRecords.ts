import crypto from 'node:crypto';
import {db,COLLECTIONS,buildAuditLogDoc} from './database.ts';
import type {Transaction} from './postgresDocumentStore.ts';
import type {ReturnInfo} from '../shared/returns.ts';
/** A documentary return without stock has zero ledger quantity and no lot/balance write. */
export function recordNoStockReturn(tx:Transaction,entry:Record<string,any>,info:ReturnInfo,user:{id:string;name:string},now:string){
 tx.set(db.collection(COLLECTIONS.entries).doc(entry.id),{...entry,...info,convertedQty:0,convertedUnits:0,positionCode:'',stockPool:'normal',status:'Confirmada',userId:user.id,userName:user.name,createdAt:now});
 if(entry.xmlImportId){const id=crypto.randomUUID();tx.set(db.collection(COLLECTIONS.invoiceItems).doc(id),{...entry,...info,id,movementId:entry.id,direction:'entry',convertedQty:0,convertedUnits:0,positionCode:'',status:'Confirmada',createdAt:now});}
 const audit=buildAuditLogDoc({userId:user.id,userName:user.name,operationType:'DEVOLUCAO_SEM_RETORNO',entityType:'entry',entityId:entry.id,invoiceNumber:entry.invoiceNumber,productName:entry.productNameSnapshot,originalQty:info.returnQty,unitUsed:info.returnUnit,convertedQty:0,details:JSON.stringify({message:'Devolução registrada sem alterar estoque, lotes ou posições.',reference:info.returnReference,reason:info.returnReason,quantity:info.returnQty,unit:info.returnUnit,value:info.returnLineTotal})});tx.set(db.collection(COLLECTIONS.auditLogs).doc(audit.id),audit);
}
