import { db, COLLECTIONS } from './database.ts';
import type { QuerySnapshot, Transaction } from './postgresDocumentStore.ts';
import type { ProductLookupRow } from './helpers.ts';
import { buildItemDocFromPayload, type ExitConferenceInvoiceMeta, type ExitConferenceItemDoc } from './routes/exitConferenceRoutes.ts';

export interface LoadCandidate {
  id: string;
  invoice: ExitConferenceInvoiceMeta;
  items: ExitConferenceItemDoc[];
  createdAt: string;
  createdByName: string;
  loadId: string;
  loadNumber: string;
  alreadyDispatched?: boolean;
}
// Reading has no side effects. Assembly re-reads all candidates under the write lock.
export async function loadCandidates(tx?: Transaction): Promise<LoadCandidate[]> {
  const read = (collection: string): Promise<QuerySnapshot> => tx ? tx.get(db.collection(collection)) : db.collection(collection).get();
  const [drafts, imports, exits, products, locks] = await Promise.all([
    read(COLLECTIONS.loadInvoices), read(COLLECTIONS.xmlImports), read(COLLECTIONS.exits), read(COLLECTIONS.products), read(COLLECTIONS.importedInvoices),
  ]);
  const saved = new Map(drafts.docs.map(d => [d.id, {...d.data(), id:d.id} as LoadCandidate]));
  const result = [...saved.values()].filter(d => !d.loadId);
  const savedExitIds=new Set([...saved.values()].flatMap(d=>d.invoice.alreadyDispatchedExitIds||[]));
  const productMap = new Map(products.docs.map(d => [d.id, d.data()]));
  const lockMap = new Map(locks.docs.map(d => [d.id, d.data()]));
  const byImport = new Map<string, typeof exits.docs>();
  for (const row of exits.docs) {
    const key = String(row.data().xmlImportId || '');
    if (!byImport.has(key)) byImport.set(key, []);
    byImport.get(key)!.push(row);
  }
  for (const row of imports.docs) {
    const meta = row.data();
    if (meta.direction !== 'exit' || meta.status !== 'Confirmada' || meta.loadNumber || meta.conferenceId) continue;
    const id = 'xml_' + row.id;
    if (saved.has(id)) continue;
    const movements = byImport.get(row.id) || [];
    if(movements.some(m=>savedExitIds.has(m.id)))continue;
    const lock = lockMap.get(`${meta.accessKey}_exit`);
    if (!movements.length || !lock || lock.status !== 'Confirmada' || lock.xmlImportId !== row.id || lock.conferenceId || movements.some(e => e.data().status === 'Estornada' || e.data().loadNumber || e.data().loadId)) continue;
    if (movements.some(e => !productMap.has(String(e.data().productId)))) continue;
    const invoice: ExitConferenceInvoiceMeta = {
      invoiceKey:String(meta.accessKey || id), accessKey:String(meta.accessKey || ''), invoiceNumber:String(meta.invoiceNumber || ''),
      issueDate:String(meta.issueDate || ''), series:String(meta.series || ''), fileName:String(meta.fileName || ''), xmlSha256:String(meta.xmlSha256 || ''),
      issuerName:String(meta.issuerName || ''), issuerDoc:String(meta.issuerDoc || ''), recipientName:String(meta.recipientName || ''), recipientDoc:String(meta.recipientDoc || ''), recipientAddress:String(meta.recipientAddress || ''),
      addedAt:String(meta.importedAt || ''), addedByName:String(meta.userName || ''), sourceXmlImportId:row.id, alreadyDispatchedExitIds:movements.map(e => e.id),
    };
    const items = movements.map((movement, index) => {
      const e = movement.data(), p = productMap.get(String(e.productId))!;
      const product = {...p, id:String(e.productId), qtyPerBox:(Number(e.convertedQty)>0&&Number(e.convertedUnits)>0?Number(e.convertedUnits)/Number(e.convertedQty):Number(p.qtyPerBox)) || 1} as ProductLookupRow;
      return {...buildItemDocFromPayload({raw:{...e, xmlQty:e.originalQty, xmlUnit:e.unitUsed, xmlDescription:e.productNameSnapshot, ean:e.eanSnapshot}, product, itemIndex:index, defaultExitType:String(e.exitType || 'Venda'), defaultStockPool:e.stockPool || 'normal', defaultPositionCode:String(e.positionCode || ''), fallbackInvoice:invoice}), stockAlreadyDeducted:true};
    });
    result.push({id, invoice, items, createdAt:invoice.addedAt, createdByName:invoice.addedByName, loadId:'', loadNumber:'', alreadyDispatched:true});
  }
  return result.sort((a,b) => b.createdAt.localeCompare(a.createdAt));
}
