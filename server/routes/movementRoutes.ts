import {returnInfo,isNonStockReturn,isReturnType,type ReturnInfo} from '../../shared/returns.ts';
import {recordNoStockReturn} from '../returnRecords.ts';
import {registrationDate} from '../registrationDate.ts';
import type * as Store from '../postgresDocumentStore.ts';
import express, { type Response } from 'express';
import crypto from 'node:crypto';
import {
  db,
  COLLECTIONS,
  UNITS_EPSILON,
  roundBoxes,
  roundUnits,
  roundUnitsToBoxes,
  computeMovementUnitsAndBoxes,
  getDocUnits,
  normalizePos,
  buildAuditLogDoc,
  computeNextPositionStatus,
} from '../database.ts';
import {
  type AuthedRequest,
  type StockPool,
  asyncHandler,
  requireAuth,
  requireRole,
  loadProductLookupIndices,
  resolveProductForMovement,
  sortLotsFEFO,
  normalizeStockPool,
  getStockPoolLabel,
  resolveEntryStockPool,
  resolveEntryStockPoolWithOverride,
  resolveExitStockPool,
} from '../helpers.ts';

export const movementRouter = express.Router();

function buildEditDiffSummary(
  before: Record<string, unknown>,
  after: Record<string, unknown>,
  fields: Array<{ key: string; label: string }>
): string {
  const changes: string[] = [];
  for (const f of fields) {
    const prev = String(before[f.key] ?? '').trim();
    const next = String(after[f.key] ?? '').trim();
    if (prev !== next) {
      changes.push(`${f.label}: "${prev || '-'}" → "${next || '-'}"`);
    }
  }
  return changes.length > 0 ? changes.join(' | ') : 'Sem alteração nos campos principais';
}

// ==================== ENTRIES ====================

movementRouter.get(
  '/entries',
  requireAuth,
  asyncHandler(async (req: AuthedRequest, res: Response) => {
    const { startDate, endDate, productId, invoiceNumber, entryType, stockPool, status } = req.query;

    const snap = productId
      ? await db.collection(COLLECTIONS.entries).where('productId', '==', String(productId)).get()
      : startDate
      ? await db.collection(COLLECTIONS.entries).get()
      : await db.collection(COLLECTIONS.entries).orderBy('createdAt', 'desc').limit(1000).get();

    const nfFilter = invoiceNumber ? String(invoiceNumber).trim().toLowerCase() : '';

    let entries: Array<Record<string, unknown>> = snap.docs.map((d) => ({
      ...(d.data() as Record<string, unknown>),
      id: String(d.data().id ?? d.id),
      registeredDate: registrationDate(d.data().createdAt, String(d.data().entryDate || '')),
    }));

    entries = entries.filter((e) => {
      if (startDate && String(e.registeredDate ?? '') < String(startDate)) return false;
      if (endDate && String(e.registeredDate ?? '') > String(endDate)) return false;
      if (productId && String(e.productId ?? '') !== String(productId)) return false;
      if (nfFilter && !String(e.invoiceNumber ?? '').toLowerCase().includes(nfFilter)) return false;
      if (entryType && String(e.entryType ?? '') !== String(entryType)) return false;
      if (stockPool && String(e.stockPool ?? '') !== String(stockPool)) return false;
      if (status && String(e.status ?? '') !== String(status)) return false;
      return true;
    });

    entries.sort(
      (a, b) =>
        String(b.registeredDate ?? '').localeCompare(String(a.registeredDate ?? '')) ||
        String(b.createdAt ?? '').localeCompare(String(a.createdAt ?? ''))
    );

    res.json({ entries: entries.slice(0, 1000) });
  })
);

movementRouter.post(
  '/entries/batch',
  requireAuth,
  requireRole(['admin', 'operador']),
  asyncHandler(async (req: AuthedRequest, res: Response) => {
    const items = Array.isArray(req.body?.items) ? req.body.items : [];
    if (items.length === 0) {
      res.status(400).json({ error: 'Nenhuma entrada informada.' });
      return;
    }

    const [{ byEan, byEntryCode }, typesSnap] = await Promise.all([
      loadProductLookupIndices(),
      db.collection(COLLECTIONS.movementTypes).where('direction', '==', 'entry').get(),
    ]);

    const entryTypesMap = new Map<string, StockPool>();
    for (const d of typesSnap.docs) {
      const t = d.data() as { name: string; stockPool?: string; active?: boolean };
      if (t.active === false) continue;
      entryTypesMap.set(String(t.name).trim().toLowerCase(), normalizeStockPool(t.stockPool));
    }

    const errors: Array<{ rowIndex: number; message: string }> = [];
    const prepared: Array<{
      returnInfo?:ReturnInfo;
      id: string;
      clientRequestId: string | null;
      entryDate: string;
      productId: string;
      qtyPerBox: number;
      entryCodeSnapshot: string;
      eanSnapshot: string;
      identifiedBy: 'ean' | 'code';
      productNameSnapshot: string;
      originalQty: number;
      unitUsed: string;
      conversionFactor: number;
      convertedQty: number;
      convertedUnits: number;
      lotNumber: string;
      manufactureDate: string;
      expiryDate: string;
      entryType: string;
      stockPool: StockPool;
      positionCode: string;
      invoiceNumber: string;
      notes: string;
    }> = [];

    items.forEach((raw: Record<string, unknown>, idx: number) => {
      const msgs: string[] = [];
      const clientRequestId = raw.clientRequestId ? String(raw.clientRequestId) : null;
      const entryDate = String(raw.entryDate ?? '').trim();
      const entryCodeInput = String(raw.entryCode ?? '').trim();
      const eanInput = String(raw.ean ?? '').trim();
      const originalQty = Number(raw.originalQty);
      const lotNumber = String(raw.lotNumber ?? '').trim();
      const manufactureDate = String(raw.manufactureDate ?? '').trim();
      const expiryDate = String(raw.expiryDate ?? '').trim();
      const entryTypeInput = String(raw.entryType ?? '').trim();
      const positionCode = normalizePos(String(raw.positionCode ?? ''));
      const invoiceNumber = String(raw.invoiceNumber ?? '').trim();
      const notes = String(raw.notes ?? '').trim();

      if (!/^\d{4}-\d{2}-\d{2}$/.test(entryDate)) msgs.push('Data da entrada inválida');

      const resolved = resolveProductForMovement({
        direction: 'entry',
        ean: eanInput,
        code: entryCodeInput,
        byEan,
        byCode: byEntryCode,
      });
      const product = resolved.product;
      if (resolved.error) {
        msgs.push(resolved.error);
      } else if (product && product.status !== 'Ativo') {
        msgs.push(`Produto "${product.name}" está inativo`);
      }

      if (!Number.isFinite(originalQty) || originalQty <= 0) {
        msgs.push('Quantidade recebida deve ser maior que zero');
      }
      if (!entryTypeInput) {
        msgs.push('Tipo de entrada obrigatório');
      }
      if (manufactureDate && !/^\d{4}-\d{2}-\d{2}$/.test(manufactureDate)) {
        msgs.push('Data de fabricação inválida');
      }
      if (expiryDate && !/^\d{4}-\d{2}-\d{2}$/.test(expiryDate)) {
        msgs.push('Data de vencimento inválida');
      }

      const unitUsed = String(raw.unitUsed ?? product?.entryUnit ?? 'UN').trim().toUpperCase();
      let conversionFactor = 1;
      let convertedQty = 0;
      let convertedUnits = 0;
      if (product) {
        if (!Number.isFinite(product.qtyPerBox) || product.qtyPerBox <= 0) {
          msgs.push('Fator de conversão inválido');
        } else if (Number.isFinite(originalQty) && originalQty > 0) {
          const calc = computeMovementUnitsAndBoxes(originalQty, unitUsed, product.stockUnit, product.qtyPerBox);
          conversionFactor = calc.conversionFactor;
          convertedUnits = calc.convertedUnits;
          convertedQty = calc.convertedQty;
        }
      }

      const poolRes = resolveEntryStockPoolWithOverride(raw.stockPool, entryTypeInput, entryTypesMap);
      if (poolRes.error || !poolRes.stockPool) {
        msgs.push(poolRes.error || 'Estoque de destino inválido');
      }
      let info:ReturnInfo|undefined;
      if(product)try{info=returnInfo(raw,entryTypeInput,product,originalQty,unitUsed);}catch(e){msgs.push(e instanceof Error?e.message:'Devolução inválida.');}
      const stockPool = info?.returnStockPool || poolRes.stockPool || resolveEntryStockPool(entryTypeInput, entryTypesMap);

      if (msgs.length > 0) {
        errors.push({ rowIndex: idx, message: msgs.join('; ') });
      } else if (product) {
        prepared.push({
          returnInfo:info,
          id: crypto.randomUUID(),
          clientRequestId,
          entryDate,
          productId: product.id,
          qtyPerBox: product.qtyPerBox,
          entryCodeSnapshot: entryCodeInput || product.entryCode || '',
          eanSnapshot: eanInput || product.ean || '',
          identifiedBy: resolved.identifiedBy || 'code',
          productNameSnapshot: product.name,
          originalQty,
          unitUsed,
          conversionFactor,
          convertedQty,
          convertedUnits,
          lotNumber,
          manufactureDate,
          expiryDate,
          entryType: entryTypeInput,
          stockPool,
          positionCode,
          invoiceNumber,
          notes,
        });
      }
    });

    if (errors.length > 0) {
      res.status(400).json({
        error:
          errors.length === 1
            ? errors[0].message
            : `Existem ${errors.length} linha(s) com erro. Nenhuma entrada foi gravada.`,
        errors,
      });
      return;
    }

    const now = new Date().toISOString();
    const savedIds = await db.runTransaction(async (tx) => {
      // 1. READ PHASE (all reads before any writes!)
      const reqIds = prepared.map((r) => r.clientRequestId).filter((x): x is string => Boolean(x));
      const idemResults = await Promise.all(
        reqIds.map((crId) => tx.get(db.collection(COLLECTIONS.entries).where('clientRequestId', '==', crId).limit(1)))
      );
      const existingReqIds = new Set<string>();
      reqIds.forEach((crId, i) => {
        if (!idemResults[i].empty) existingReqIds.add(crId);
      });

      const activeRows = prepared.filter((r) => !(r.clientRequestId && existingReqIds.has(r.clientRequestId)));
      if (activeRows.length === 0) return [] as string[];

      const stockRows=activeRows.filter(r=>!r.returnInfo || r.returnInfo.returnToStock);
      const balanceKeys = Array.from(new Set(stockRows.map((r) => `${r.productId}__${r.stockPool}`)));
      const perBoxByBalKey = new Map<string, number>();
      for (const r of activeRows) {
        perBoxByBalKey.set(`${r.productId}__${r.stockPool}`, r.qtyPerBox > 0 ? r.qtyPerBox : 1);
      }
      const touchedPositions = Array.from(new Set(stockRows.map((r) => r.positionCode).filter(Boolean)));

      const [balSnaps, posSnaps, posLotsSnaps, posExitsSnaps] = await Promise.all([
        Promise.all(balanceKeys.map((k) => tx.get(db.collection(COLLECTIONS.stockBalances).doc(k)))),
        Promise.all(touchedPositions.map((p) => tx.get(db.collection(COLLECTIONS.warehousePositions).doc(p)))),
        Promise.all(
          touchedPositions.map((p) => tx.get(db.collection(COLLECTIONS.stockLots).where('positionCode', '==', p)))
        ),
        Promise.all(
          touchedPositions.map((p) => tx.get(db.collection(COLLECTIONS.exits).where('positionCode', '==', p)))
        ),
      ]);

      const balMap = new Map<
        string,
        {
          productId: string;
          stockPool: string;
          qtyPerBox: number;
          totalEntries: number;
          totalExits: number;
          currentBalance: number;
          totalEntriesUnits: number;
          totalExitsUnits: number;
          currentBalanceUnits: number;
        }
      >();
      balanceKeys.forEach((k, i) => {
        const [productId, stockPool] = k.split('__');
        const safePerBox = perBoxByBalKey.get(k) ?? 1;
        if (balSnaps[i].exists) {
          const b = balSnaps[i].data() as {
            totalEntries?: number;
            totalExits?: number;
            currentBalance?: number;
            totalEntriesUnits?: number;
            totalExitsUnits?: number;
            currentBalanceUnits?: number;
          };
          const totalEntriesUnits = getDocUnits(b.totalEntriesUnits, b.totalEntries, safePerBox);
          const totalExitsUnits = getDocUnits(b.totalExitsUnits, b.totalExits, safePerBox);
          const currentBalanceUnits =
            b.currentBalanceUnits !== undefined
              ? roundUnits(Number(b.currentBalanceUnits))
              : roundUnits(totalEntriesUnits - totalExitsUnits);
          balMap.set(k, {
            productId,
            stockPool,
            qtyPerBox: safePerBox,
            totalEntries: roundUnitsToBoxes(totalEntriesUnits, safePerBox),
            totalExits: roundUnitsToBoxes(totalExitsUnits, safePerBox),
            currentBalance: roundUnitsToBoxes(currentBalanceUnits, safePerBox),
            totalEntriesUnits,
            totalExitsUnits,
            currentBalanceUnits,
          });
        } else {
          balMap.set(k, {
            productId,
            stockPool,
            qtyPerBox: safePerBox,
            totalEntries: 0,
            totalExits: 0,
            currentBalance: 0,
            totalEntriesUnits: 0,
            totalExitsUnits: 0,
            currentBalanceUnits: 0,
          });
        }
      });

      const posInfoMap = new Map<
        string,
        { exists: boolean; status: string; statusNote: string; totalLotBoxes: number; totalLotUnits: number; hasDeficit: boolean }
      >();
      touchedPositions.forEach((pos, i) => {
        const exists = posSnaps[i].exists;
        const pData = exists ? (posSnaps[i].data() as { status?: string; statusNote?: string }) : {};
        let totalLotBoxes = 0;
        let totalLotUnits = 0;
        for (const ld of posLotsSnaps[i].docs) {
          const data = ld.data();
          totalLotBoxes += Number(data.remainingQtyBoxes ?? 0);
          totalLotUnits += Number(data.remainingQtyUnits ?? data.remainingQtyBoxes ?? 0);
        }
        const hasDeficit = posExitsSnaps[i].docs.some(
          (ed) => ed.data().status === 'Confirmada' && Boolean(ed.data().negativeAuthorized)
        );
        posInfoMap.set(pos, {
          exists,
          status: String(pData.status ?? 'Livre'),
          statusNote: String(pData.statusNote ?? ''),
          totalLotBoxes,
          totalLotUnits,
          hasDeficit,
        });
      });

      // 2. WRITE PHASE
      const ids: string[] = [];
      for (const row of activeRows) {
        if(row.returnInfo&&!row.returnInfo.returnToStock){recordNoStockReturn(tx,{...row,entryDate:registrationDate(now),entryModality:'direta',conferenceStatus:'CONCLUÍDA – SEM RETORNO AO ESTOQUE'},row.returnInfo,req.user!,now);ids.push(row.id);continue;}
        tx.set(db.collection(COLLECTIONS.entries).doc(row.id), {
          id: row.id,
          ...(row.returnInfo||{}),
          clientRequestId: row.clientRequestId ?? null,
          entryDate: registrationDate(now),
          productId: row.productId,
          entryCodeSnapshot: row.entryCodeSnapshot,
          eanSnapshot: row.eanSnapshot,
          productNameSnapshot: row.productNameSnapshot,
          originalQty: row.originalQty,
          unitUsed: row.unitUsed,
          conversionFactor: row.conversionFactor,
          convertedQty: row.convertedQty,
          convertedUnits: row.convertedUnits,
          lotNumber: row.lotNumber,
          manufactureDate: row.manufactureDate,
          expiryDate: row.expiryDate,
          entryType: row.entryType,
          stockPool: row.stockPool,
          positionCode: row.positionCode,
          invoiceNumber: row.invoiceNumber,
          xmlImportId: '',
          accessKey: '',
          xmlProductCode: '',
          notes: row.notes,
          entryModality: 'direta',
          conferenceStatus: 'CONCLUÍDA – ENTRADA DIRETA',
          status: 'Confirmada',
          reversalReason: '',
          reversedBy: '',
          reversedAt: '',
          userId: req.user!.id,
          userName: req.user!.name,
          createdAt: now,
        });

        const lotId = crypto.randomUUID();
        tx.set(db.collection(COLLECTIONS.stockLots).doc(lotId), {
          id: lotId,
          productId: row.productId,
          positionCode: row.positionCode,
          stockPool: row.stockPool,
          entryType: row.entryType,
          lotNumber: row.lotNumber,
          manufactureDate: row.manufactureDate,
          expiryDate: row.expiryDate,
          invoiceNumber: row.invoiceNumber,
          entryId: row.id,
          initialQtyBoxes: row.convertedQty,
          remainingQtyBoxes: row.convertedQty,
          initialQtyUnits: row.convertedUnits,
          remainingQtyUnits: row.convertedUnits,
          createdAt: now,
          updatedAt: now,
        });

        const balKey = `${row.productId}__${row.stockPool}`;
        const bal = balMap.get(balKey)!;
        bal.totalEntriesUnits = roundUnits(bal.totalEntriesUnits + row.convertedUnits);
        bal.currentBalanceUnits = roundUnits(bal.totalEntriesUnits - bal.totalExitsUnits);
        bal.totalEntries = roundUnitsToBoxes(bal.totalEntriesUnits, bal.qtyPerBox);
        bal.totalExits = roundUnitsToBoxes(bal.totalExitsUnits, bal.qtyPerBox);
        bal.currentBalance = roundUnitsToBoxes(bal.currentBalanceUnits, bal.qtyPerBox);

        const posInfo = row.positionCode ? posInfoMap.get(row.positionCode) : undefined;
        if (posInfo) {
          posInfo.totalLotBoxes = roundBoxes(posInfo.totalLotBoxes + row.convertedQty);
          posInfo.totalLotUnits = roundUnits(posInfo.totalLotUnits + row.convertedUnits);
        }

        const auditDoc = buildAuditLogDoc({
          userId: req.user!.id,
          userName: req.user!.name,
          operationType: 'ENTRADA',
          entityType: 'entry',
          entityId: row.id,
          productName: row.productNameSnapshot,
          originalQty: row.originalQty,
          unitUsed: row.unitUsed,
          convertedQty: row.convertedQty,
          positionCode: row.positionCode,
          invoiceNumber: row.invoiceNumber,
          details: `Modalidade: Entrada Direta (CONCLUÍDA – ENTRADA DIRETA) | Tipo: ${row.entryType} (${getStockPoolLabel(row.stockPool)}) | Total: ${row.convertedUnits} UN | Fator: ${row.conversionFactor} | Lote: ${row.lotNumber || '-'} | EAN: ${row.eanSnapshot || '-'} | Cód. Inf.: ${row.entryCodeSnapshot || '-'} | Via ${row.identifiedBy === 'ean' ? 'EAN' : 'Código'}`,
        });
        tx.set(db.collection(COLLECTIONS.auditLogs).doc(auditDoc.id), auditDoc);
        ids.push(row.id);
      }

      for (const [balKey, bal] of balMap.entries()) {
        const { qtyPerBox: _ignored, ...persistBal } = bal;
        tx.set(db.collection(COLLECTIONS.stockBalances).doc(balKey), {
          ...persistBal,
          updatedAt: now,
        });
      }

      for (const [pos, info] of posInfoMap.entries()) {
        if (!info.exists) continue;
        const nextStatus = computeNextPositionStatus({
          currentStatus: info.status,
          statusNote: info.statusNote,
          totalLotBoxes: info.totalLotBoxes,
          totalLotUnits: info.totalLotUnits,
          hasNegativeDeficitExit: info.hasDeficit,
        });
        tx.update(db.collection(COLLECTIONS.warehousePositions).doc(pos), {
          status: nextStatus,
          updatedAt: now,
        });
      }

      return ids;
    });

    res.status(201).json({ count: savedIds.length, ids: savedIds });
  })
);

movementRouter.post(
  '/entries/:id/reverse',
  requireAuth,
  requireRole(['admin', 'operador']),
  asyncHandler(async (req: AuthedRequest, res: Response) => {
    const id = String(req.params.id);
    const reason = String(req.body?.reason ?? '').trim();
    if (!reason) {
      res.status(400).json({ error: 'Informe a justificativa obrigatória para o estorno.' });
      return;
    }

    try {
      await db.runTransaction(async (tx) => {
        const entryRef = db.collection(COLLECTIONS.entries).doc(id);
        const entrySnap = await tx.get(entryRef);
        if (!entrySnap.exists) throw new Error('NOT_FOUND:Entrada não encontrada.');
        const entry = entrySnap.data() as Record<string, unknown>;
        if(entry.inventoryAbsolute)throw new Error('BAD_REQ:Para corrigir um ajuste de inventário, faça uma nova contagem no menu INVENTÁRIO.');
        if (entry.status === 'Estornada') throw new Error('BAD_REQ:Esta entrada já foi estornada.');
        if(isNonStockReturn(entry)){
          const now=new Date().toISOString();
          const items=await tx.get(db.collection(COLLECTIONS.invoiceItems).where('movementId','==',id));
          if(entry.xmlImportId){const peers=await tx.get(db.collection(COLLECTIONS.entries).where('xmlImportId','==',String(entry.xmlImportId)));if(!peers.docs.some(d=>d.id!==id&&d.data().status==='Confirmada')){const meta=await tx.get(db.collection(COLLECTIONS.xmlImports).doc(String(entry.xmlImportId)));if(meta.exists)tx.update(meta.ref,{status:'Estornada'});const locks=await tx.get(db.collection(COLLECTIONS.importedInvoices).where('xmlImportId','==',String(entry.xmlImportId)));for(const lock of locks.docs)tx.update(lock.ref,{status:'Estornada'});}}
          tx.update(entryRef,{status:'Estornada',reversalReason:reason,reversedBy:req.user!.name,reversedAt:now});
          for(const item of items.docs)tx.update(item.ref,{status:'Estornada'});
          const audit=buildAuditLogDoc({userId:req.user!.id,userName:req.user!.name,operationType:'ESTORNO_DEVOLUCAO_SEM_RETORNO',entityType:'entry',entityId:id,invoiceNumber:String(entry.invoiceNumber||''),details:reason+' | Nenhum saldo de estoque alterado.'});tx.set(db.collection(COLLECTIONS.auditLogs).doc(audit.id),audit);return;
        }

        const lotSnap = await tx.get(db.collection(COLLECTIONS.stockLots).where('entryId', '==', id).limit(1));
        const lotDoc = lotSnap.empty ? null : lotSnap.docs[0];
        const lotData = lotDoc
          ? (lotDoc.data() as {
              initialQtyBoxes: number;
              remainingQtyBoxes: number;
              initialQtyUnits?: number;
              remainingQtyUnits?: number;
            })
          : null;

        const productId = String(entry.productId);
        const stockPool = normalizeStockPool(entry.stockPool);
        const positionCode = normalizePos(String(entry.positionCode ?? ''));
        const xmlImportId = String(entry.xmlImportId ?? '');

        const productRef = db.collection(COLLECTIONS.products).doc(productId);
        const balRef = db.collection(COLLECTIONS.stockBalances).doc(`${productId}__${stockPool}`);
        const posRef = positionCode ? db.collection(COLLECTIONS.warehousePositions).doc(positionCode) : null;

        const [productSnap, balSnap, posSnap, posLotsSnap, posExitsSnap, xmlEntriesSnap, xmlImportedInvSnap] =
          await Promise.all([
            tx.get(productRef),
            tx.get(balRef),
            posRef ? tx.get(posRef) : Promise.resolve(null),
            positionCode
              ? tx.get(db.collection(COLLECTIONS.stockLots).where('positionCode', '==', positionCode))
              : Promise.resolve(null),
            positionCode
              ? tx.get(db.collection(COLLECTIONS.exits).where('positionCode', '==', positionCode))
              : Promise.resolve(null),
            xmlImportId
              ? tx.get(db.collection(COLLECTIONS.entries).where('xmlImportId', '==', xmlImportId))
              : Promise.resolve(null),
            xmlImportId
              ? tx.get(db.collection(COLLECTIONS.importedInvoices).where('xmlImportId', '==', xmlImportId))
              : Promise.resolve(null),
          ]);

        const prodData = productSnap.exists ? (productSnap.data() as Record<string, unknown>) : null;
        const rawPerBox = Number(prodData?.qtyPerBox ?? (Number(entry.conversionFactor ?? 1) > 1 ? entry.conversionFactor : 1));
        const safePerBox = Number.isFinite(rawPerBox) && rawPerBox > 0 ? rawPerBox : 1;

        if (lotData) {
          const lotInitUnits = getDocUnits(lotData.initialQtyUnits, lotData.initialQtyBoxes, safePerBox);
          const lotRemUnits = getDocUnits(lotData.remainingQtyUnits, lotData.remainingQtyBoxes, safePerBox);
          if (lotRemUnits < lotInitUnits - UNITS_EPSILON) {
            throw new Error(
              'BAD_REQ:Não é possível estornar esta entrada pois parte do lote já foi consumida por saídas. Estorne as saídas correspondentes primeiro.'
            );
          }
        }

        const convertedQty = Number(entry.convertedQty ?? 0);
        const convertedUnits = getDocUnits(entry.convertedUnits, convertedQty, safePerBox);
        const now = new Date().toISOString();

        tx.update(entryRef, {
          status: 'Estornada',
          reversalReason: reason,
          reversedBy: req.user!.name,
          reversedAt: now,
        });

        if (lotDoc) {
          tx.update(lotDoc.ref, { remainingQtyBoxes: 0, remainingQtyUnits: 0, updatedAt: now });
        }

        if (balSnap.exists) {
          const b = balSnap.data() as {
            totalEntries?: number;
            totalExits?: number;
            totalEntriesUnits?: number;
            totalExitsUnits?: number;
          };
          const prevEntriesUnits = getDocUnits(b.totalEntriesUnits, b.totalEntries, safePerBox);
          const totalExitsUnits = getDocUnits(b.totalExitsUnits, b.totalExits, safePerBox);
          const totalEntriesUnits = roundUnits(prevEntriesUnits - convertedUnits);
          const currentBalanceUnits = roundUnits(totalEntriesUnits - totalExitsUnits);
          tx.update(balRef, {
            totalEntriesUnits,
            totalExitsUnits,
            currentBalanceUnits,
            totalEntries: roundUnitsToBoxes(totalEntriesUnits, safePerBox),
            totalExits: roundUnitsToBoxes(totalExitsUnits, safePerBox),
            currentBalance: roundUnitsToBoxes(currentBalanceUnits, safePerBox),
            updatedAt: now,
          });
        }

        if (posRef && posSnap && posSnap.exists && posLotsSnap && posExitsSnap) {
          const posData = posSnap.data() as { status?: string; statusNote?: string };
          let totalLotBoxes = 0;
          let totalLotUnits = 0;
          for (const d of posLotsSnap.docs) {
            if (lotDoc && d.id === lotDoc.id) continue;
            const ld = d.data();
            totalLotBoxes += Number(ld.remainingQtyBoxes ?? 0);
            totalLotUnits += Number(ld.remainingQtyUnits ?? ld.remainingQtyBoxes ?? 0);
          }
          const hasDeficit = posExitsSnap.docs.some(
            (ed) => ed.data().status === 'Confirmada' && Boolean(ed.data().negativeAuthorized)
          );
          const nextStatus = computeNextPositionStatus({
            currentStatus: String(posData.status ?? 'Livre'),
            statusNote: String(posData.statusNote ?? ''),
            totalLotBoxes,
            totalLotUnits,
            hasNegativeDeficitExit: hasDeficit,
          });
          tx.update(posRef, { status: nextStatus, updatedAt: now });
        }

        if (xmlImportId && xmlEntriesSnap) {
          const remainingActive = xmlEntriesSnap.docs.filter(
            (d) => d.id !== id && d.data().status === 'Confirmada'
          ).length;
          if (remainingActive === 0) {
            tx.update(db.collection(COLLECTIONS.xmlImports).doc(xmlImportId), { status: 'Estornada' });
            if (xmlImportedInvSnap) {
              for (const invDoc of xmlImportedInvSnap.docs) {
                tx.update(invDoc.ref, { status: 'Estornada' });
              }
            }
          }
        }

        const auditDoc = buildAuditLogDoc({
          userId: req.user!.id,
          userName: req.user!.name,
          operationType: 'ESTORNO_ENTRADA',
          entityType: 'entry',
          entityId: id,
          productName: String(entry.productNameSnapshot ?? ''),
          originalQty: Number(entry.originalQty ?? 0),
          unitUsed: String(entry.unitUsed ?? ''),
          convertedQty,
          positionCode,
          invoiceNumber: String(entry.invoiceNumber ?? ''),
          details: `Estorno realizado. Justificativa: ${reason}`,
        });
        tx.set(db.collection(COLLECTIONS.auditLogs).doc(auditDoc.id), auditDoc);
      });

      res.json({ ok: true });
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Erro ao estornar entrada.';
      if (msg.startsWith('NOT_FOUND:')) res.status(404).json({ error: msg.slice(10) });
      else if (msg.startsWith('BAD_REQ:')) res.status(400).json({ error: msg.slice(8) });
      else throw err;
    }
  })
);

movementRouter.put(
  '/entries/:id',
  requireAuth,
  requireRole(['admin']),
  asyncHandler(async (req: AuthedRequest, res: Response) => {
    const id = String(req.params.id);
    const mode: 'adjust' | 'full' = req.body?.mode === 'full' ? 'full' : 'adjust';
    const originalQty = Number(req.body?.originalQty);
    const unitUsed = String(req.body?.unitUsed ?? '').trim().toUpperCase();
    const reason = String(req.body?.reason ?? '').trim();

    if (!Number.isFinite(originalQty) || originalQty <= 0) {
      res.status(400).json({ error: 'Quantidade recebida deve ser maior que zero.' });
      return;
    }
    if (!unitUsed) {
      res.status(400).json({ error: 'Informe a unidade de medida de entrada.' });
      return;
    }

    const hasEntryDate = req.body?.entryDate !== undefined;
    const entryDateInput = hasEntryDate ? String(req.body.entryDate ?? '').trim() : '';
    if (hasEntryDate && !/^\d{4}-\d{2}-\d{2}$/.test(entryDateInput)) {
      res.status(400).json({ error: 'Data da entrada inválida (use o formato AAAA-MM-DD).' });
      return;
    }

    const hasExpiryDate = req.body?.expiryDate !== undefined;
    const expiryDateInput = hasExpiryDate ? String(req.body.expiryDate ?? '').trim() : '';
    if (hasExpiryDate && expiryDateInput && !/^\d{4}-\d{2}-\d{2}$/.test(expiryDateInput)) {
      res.status(400).json({ error: 'Data de validade inválida (use o formato AAAA-MM-DD).' });
      return;
    }

    const hasManufactureDate = req.body?.manufactureDate !== undefined;
    const manufactureDateInput = hasManufactureDate ? String(req.body.manufactureDate ?? '').trim() : '';
    if (hasManufactureDate && manufactureDateInput && !/^\d{4}-\d{2}-\d{2}$/.test(manufactureDateInput)) {
      res.status(400).json({ error: 'Data de fabricação inválida (use o formato AAAA-MM-DD).' });
      return;
    }

    const typesSnap = await db.collection(COLLECTIONS.movementTypes).where('direction', '==', 'entry').get();
    const entryTypesMap = new Map<string, StockPool>();
    for (const d of typesSnap.docs) {
      const t = d.data() as { name: string; stockPool?: string; active?: boolean };
      if (t.active === false) continue;
      entryTypesMap.set(String(t.name).trim().toLowerCase(), normalizeStockPool(t.stockPool));
    }

    try {
      const updatedSummary = await db.runTransaction(async (tx) => {
        const entryRef = db.collection(COLLECTIONS.entries).doc(id);
        const [entrySnap, lotSnap] = await Promise.all([
          tx.get(entryRef),
          tx.get(db.collection(COLLECTIONS.stockLots).where('entryId', '==', id).limit(1)),
        ]);

        if (!entrySnap.exists) throw new Error('NOT_FOUND:Entrada não encontrada.');
        const entry = entrySnap.data() as Record<string, unknown>;
        if(entry.inventoryAbsolute)throw new Error('BAD_REQ:Para corrigir um ajuste de inventário, faça uma nova contagem no menu INVENTÁRIO.');
        if (entry.status === 'Estornada') {
          throw new Error('BAD_REQ:Não é possível editar uma entrada já estornada.');
        }

        if(entry.isReturn || isReturnType(req.body?.entryType))throw new Error('BAD_REQ:Para corrigir uma devolução, estorne e registre novamente com os motivos e valores corretos.');
        const oldProductId = String(entry.productId ?? '');
        const oldStockPool = normalizeStockPool(entry.stockPool);
        const oldPositionCode = normalizePos(String(entry.positionCode ?? ''));
        const oldEntryDate = String(entry.entryDate ?? '');
        const oldEntryCodeSnapshot = String(entry.entryCodeSnapshot ?? '');
        const oldEanSnapshot = String(entry.eanSnapshot ?? '');
        const oldProductNameSnapshot = String(entry.productNameSnapshot ?? '');
        const oldOriginalQty = Number(entry.originalQty ?? 0);
        const oldUnitUsed = String(entry.unitUsed ?? '');
        const oldConvertedQty = Number(entry.convertedQty ?? 0);
        const oldFactor = Number(entry.conversionFactor ?? 1);
        const oldEntryType = String(entry.entryType ?? '');
        const oldInvoiceNumber = String(entry.invoiceNumber ?? '');
        const oldLotNumber = String(entry.lotNumber ?? '');
        const oldManufactureDate = String(entry.manufactureDate ?? '');
        const oldExpiryDate = String(entry.expiryDate ?? '');
        const oldNotes = String(entry.notes ?? '');

        const newProductId =
          req.body?.productId !== undefined && String(req.body.productId).trim()
            ? String(req.body.productId).trim()
            : oldProductId;
        const newEntryType =
          req.body?.entryType !== undefined ? String(req.body.entryType ?? '').trim() : oldEntryType;
        if (!newEntryType) {
          throw new Error('BAD_REQ:Tipo de entrada obrigatório.');
        }
        const newStockPool: StockPool =
          req.body?.entryType !== undefined
            ? resolveEntryStockPool(newEntryType, entryTypesMap)
            : oldStockPool;
        const newPositionCode =
          req.body?.positionCode !== undefined
            ? normalizePos(String(req.body.positionCode ?? ''))
            : oldPositionCode;

        const uniqueProductIds = Array.from(new Set([oldProductId, newProductId].filter(Boolean)));
        const oldBalKey = `${oldProductId}__${oldStockPool}`;
        const newBalKey = `${newProductId}__${newStockPool}`;
        const uniqueBalKeys = Array.from(new Set([oldBalKey, newBalKey]));
        const uniquePositions = Array.from(new Set([oldPositionCode, newPositionCode].filter(Boolean)));

        // READ PHASE (all reads before any writes)
        const [prodSnaps, balSnaps, posSnaps, posLotsSnaps, posExitsSnaps] = await Promise.all([
          Promise.all(uniqueProductIds.map((pid) => tx.get(db.collection(COLLECTIONS.products).doc(pid)))),
          Promise.all(uniqueBalKeys.map((k) => tx.get(db.collection(COLLECTIONS.stockBalances).doc(k)))),
          Promise.all(uniquePositions.map((p) => tx.get(db.collection(COLLECTIONS.warehousePositions).doc(p)))),
          Promise.all(
            uniquePositions.map((p) => tx.get(db.collection(COLLECTIONS.stockLots).where('positionCode', '==', p)))
          ),
          Promise.all(
            uniquePositions.map((p) => tx.get(db.collection(COLLECTIONS.exits).where('positionCode', '==', p)))
          ),
        ]);

        const prodDataById = new Map<string, Record<string, unknown>>();
        uniqueProductIds.forEach((pid, i) => {
          if (prodSnaps[i].exists) {
            prodDataById.set(pid, prodSnaps[i].data() as Record<string, unknown>);
          }
        });

        const oldProdData = prodDataById.get(oldProductId) ?? null;
        const newProdData = prodDataById.get(newProductId) ?? null;
        if (!newProdData) {
          throw new Error('BAD_REQ:Produto selecionado não encontrado no cadastro.');
        }
        if (newProductId !== oldProductId && String(newProdData.status ?? 'Ativo') !== 'Ativo') {
          throw new Error(`BAD_REQ:O produto "${String(newProdData.name ?? '')}" está inativo.`);
        }

        const posSnapByCode = new Map<string, Store.DocumentSnapshot>();
        uniquePositions.forEach((pos, i) => posSnapByCode.set(pos, posSnaps[i]));

        const oldStockUnit = String(oldProdData?.stockUnit ?? 'CX').trim().toUpperCase() || 'CX';
        const oldQtyPerBox = Number(oldProdData?.qtyPerBox ?? (oldFactor > 0 ? oldFactor : 1));
        const safeOldQtyPerBox = Number.isFinite(oldQtyPerBox) && oldQtyPerBox > 0 ? oldQtyPerBox : 1;

        const newStockUnit = String(newProdData.stockUnit ?? 'CX').trim().toUpperCase() || 'CX';
        const newQtyPerBox = Number(newProdData.qtyPerBox ?? 1);
        if (!Number.isFinite(newQtyPerBox) || newQtyPerBox <= 0) {
          throw new Error('BAD_REQ:Fator de conversão do produto inválido.');
        }

        const { conversionFactor, convertedUnits: newConvertedUnits, convertedQty: newConvertedQty } =
          computeMovementUnitsAndBoxes(originalQty, unitUsed, newStockUnit, newQtyPerBox);
        if (!Number.isFinite(newConvertedUnits) || newConvertedUnits <= 0) {
          throw new Error('BAD_REQ:Quantidade convertida inválida.');
        }

        const oldConvertedUnits = getDocUnits(entry.convertedUnits, oldConvertedQty, safeOldQtyPerBox);

        const productChanged = newProductId !== oldProductId;
        const poolChanged = newStockPool !== oldStockPool;
        const positionChanged = newPositionCode !== oldPositionCode;

        const lotDoc = lotSnap.empty ? null : lotSnap.docs[0];
        let consumedUnits = 0;
        let nextLotRemainingUnits = newConvertedUnits;
        let nextLotRemainingBoxes = newConvertedQty;

        if (lotDoc) {
          const lotData = lotDoc.data() as {
            initialQtyBoxes?: number;
            remainingQtyBoxes?: number;
            initialQtyUnits?: number;
            remainingQtyUnits?: number;
          };
          const initialQtyUnits = getDocUnits(
            lotData.initialQtyUnits,
            lotData.initialQtyBoxes ?? oldConvertedQty,
            safeOldQtyPerBox
          );
          const remainingQtyUnits = getDocUnits(
            lotData.remainingQtyUnits,
            lotData.remainingQtyBoxes,
            safeOldQtyPerBox
          );
          consumedUnits = roundUnits(Math.max(0, initialQtyUnits - remainingQtyUnits));

          if (consumedUnits > UNITS_EPSILON) {
            const consumedBoxes = roundUnitsToBoxes(consumedUnits, safeOldQtyPerBox);
            if (productChanged) {
              throw new Error(
                `BAD_REQ:Não é possível alterar o produto desta entrada pois ${consumedUnits} UN (${consumedBoxes} ${oldStockUnit}) deste lote já foram consumidos por saídas. Estorne ou edite as saídas vinculadas primeiro.`
              );
            }
            if (poolChanged) {
              throw new Error(
                `BAD_REQ:Não é possível transferir esta entrada de ${getStockPoolLabel(oldStockPool)} para ${getStockPoolLabel(newStockPool)} pois ${consumedUnits} UN (${consumedBoxes} ${oldStockUnit}) deste lote já foram consumidos por saídas.`
              );
            }
            if (positionChanged) {
              throw new Error(
                `BAD_REQ:Não é possível alterar o número do palete desta entrada de "${oldPositionCode || 'Sem palete'}" para "${newPositionCode || 'Sem palete'}" pois ${consumedUnits} UN (${consumedBoxes} ${oldStockUnit}) deste lote já foram consumidos por saídas.`
              );
            }
            if (newConvertedUnits < consumedUnits - UNITS_EPSILON) {
              throw new Error(
                `BAD_REQ:Não é possível reduzir para ${newConvertedUnits} UN (${newConvertedQty} ${newStockUnit}) pois ${consumedUnits} UN (${consumedBoxes} ${oldStockUnit}) deste lote já foram consumidos por saídas.`
              );
            }
          }

          nextLotRemainingUnits = roundUnits(Math.max(0, newConvertedUnits - consumedUnits));
          if (nextLotRemainingUnits <= UNITS_EPSILON) nextLotRemainingUnits = 0;
          nextLotRemainingBoxes = roundUnitsToBoxes(nextLotRemainingUnits, newQtyPerBox);
        }

        // Prepare balances in memory and validate integrity before any write
        const balStateByKey = new Map<
          string,
          {
            productId: string;
            stockPool: StockPool;
            qtyPerBox: number;
            totalEntriesUnits: number;
            totalExitsUnits: number;
            currentBalanceUnits: number;
          }
        >();
        uniqueBalKeys.forEach((k, i) => {
          const [pid, poolStr] = k.split('__');
          const pool = normalizeStockPool(poolStr);
          const qpb = pid === newProductId ? newQtyPerBox : safeOldQtyPerBox;
          const b = balSnaps[i].exists
            ? (balSnaps[i].data() as {
                totalEntries?: number;
                totalExits?: number;
                currentBalance?: number;
                totalEntriesUnits?: number;
                totalExitsUnits?: number;
                currentBalanceUnits?: number;
              })
            : { totalEntries: 0, totalExits: 0, totalEntriesUnits: 0, totalExitsUnits: 0 };
          const totalEntriesUnits = getDocUnits(b.totalEntriesUnits, b.totalEntries, qpb);
          const totalExitsUnits = getDocUnits(b.totalExitsUnits, b.totalExits, qpb);
          const currentBalanceUnits =
            b.currentBalanceUnits !== undefined
              ? roundUnits(Number(b.currentBalanceUnits))
              : roundUnits(totalEntriesUnits - totalExitsUnits);
          balStateByKey.set(k, {
            productId: pid,
            stockPool: pool,
            qtyPerBox: qpb,
            totalEntriesUnits,
            totalExitsUnits,
            currentBalanceUnits,
          });
        });

        const oldBal = balStateByKey.get(oldBalKey)!;
        const wasOldBalNonNegative = oldBal.currentBalanceUnits >= -UNITS_EPSILON;

        if (oldBalKey === newBalKey) {
          const deltaUnits = roundUnits(newConvertedUnits - oldConvertedUnits);
          oldBal.totalEntriesUnits = roundUnits(oldBal.totalEntriesUnits + deltaUnits);
          oldBal.currentBalanceUnits = roundUnits(oldBal.totalEntriesUnits - oldBal.totalExitsUnits);
          if (deltaUnits < -UNITS_EPSILON && wasOldBalNonNegative && oldBal.currentBalanceUnits < -UNITS_EPSILON) {
            throw new Error(
              `BAD_REQ:A redução desta entrada deixaria o saldo do produto em ${getStockPoolLabel(oldStockPool)} negativo (${roundUnitsToBoxes(oldBal.currentBalanceUnits, oldBal.qtyPerBox)} ${newStockUnit}).`
            );
          }
        } else {
          oldBal.totalEntriesUnits = roundUnits(oldBal.totalEntriesUnits - oldConvertedUnits);
          oldBal.currentBalanceUnits = roundUnits(oldBal.totalEntriesUnits - oldBal.totalExitsUnits);
          if (wasOldBalNonNegative && oldBal.currentBalanceUnits < -UNITS_EPSILON) {
            throw new Error(
              `BAD_REQ:Não é possível remover esta entrada de "${oldProductNameSnapshot}" (${getStockPoolLabel(oldStockPool)}) pois o saldo ficaria negativo (${roundUnitsToBoxes(oldBal.currentBalanceUnits, oldBal.qtyPerBox)} ${oldStockUnit}).`
            );
          }
          const newBal = balStateByKey.get(newBalKey)!;
          newBal.totalEntriesUnits = roundUnits(newBal.totalEntriesUnits + newConvertedUnits);
          newBal.currentBalanceUnits = roundUnits(newBal.totalEntriesUnits - newBal.totalExitsUnits);
        }

        const newEntryDate = hasEntryDate ? entryDateInput : oldEntryDate;
        const newEntryCodeSnapshot =
          req.body?.entryCode !== undefined
            ? String(req.body.entryCode ?? '').trim()
            : productChanged
            ? String(newProdData.entryCode ?? '')
            : oldEntryCodeSnapshot;
        const newEanSnapshot =
          req.body?.ean !== undefined
            ? String(req.body.ean ?? '').trim()
            : productChanged
            ? String(newProdData.ean ?? '')
            : oldEanSnapshot;
        const newProductNameSnapshot =
          req.body?.description !== undefined && String(req.body.description ?? '').trim()
            ? String(req.body.description ?? '').trim().toUpperCase()
            : productChanged
            ? String(newProdData.name ?? '').trim().toUpperCase()
            : oldProductNameSnapshot;
        const newInvoiceNumber =
          req.body?.invoiceNumber !== undefined ? String(req.body.invoiceNumber ?? '').trim() : oldInvoiceNumber;
        const newLotNumber =
          req.body?.lotNumber !== undefined ? String(req.body.lotNumber ?? '').trim() : oldLotNumber;
        const newManufactureDate = hasManufactureDate ? manufactureDateInput : oldManufactureDate;
        const newExpiryDate = hasExpiryDate ? expiryDateInput : oldExpiryDate;
        const newNotes = req.body?.notes !== undefined ? String(req.body.notes ?? '').trim() : oldNotes;

        const now = new Date().toISOString();

        const beforeSnapshot: Record<string, unknown> = {
          entryDate: oldEntryDate,
          productId: oldProductId,
          entryCodeSnapshot: oldEntryCodeSnapshot,
          eanSnapshot: oldEanSnapshot,
          productNameSnapshot: oldProductNameSnapshot,
          originalQty: oldOriginalQty,
          unitUsed: oldUnitUsed,
          conversionFactor: oldFactor,
          convertedQty: oldConvertedQty,
          convertedUnits: oldConvertedUnits,
          entryType: oldEntryType,
          stockPool: oldStockPool,
          stockPoolLabel: getStockPoolLabel(oldStockPool),
          positionCode: oldPositionCode,
          invoiceNumber: oldInvoiceNumber,
          lotNumber: oldLotNumber,
          manufactureDate: oldManufactureDate,
          expiryDate: oldExpiryDate,
          notes: oldNotes,
        };

        const afterSnapshot: Record<string, unknown> = {
          entryDate: newEntryDate,
          productId: newProductId,
          entryCodeSnapshot: newEntryCodeSnapshot,
          eanSnapshot: newEanSnapshot,
          productNameSnapshot: newProductNameSnapshot,
          originalQty,
          unitUsed,
          conversionFactor,
          convertedQty: newConvertedQty,
          convertedUnits: newConvertedUnits,
          entryType: newEntryType,
          stockPool: newStockPool,
          stockPoolLabel: getStockPoolLabel(newStockPool),
          positionCode: newPositionCode,
          invoiceNumber: newInvoiceNumber,
          lotNumber: newLotNumber,
          manufactureDate: newManufactureDate,
          expiryDate: newExpiryDate,
          notes: newNotes,
        };

        const prevEditHistory = Array.isArray(entry.editHistory) ? entry.editHistory : [];
        const nextEditHistory = [
          ...prevEditHistory.slice(-19),
          {
            editedAt: now,
            editedBy: req.user!.name,
            editedById: req.user!.id,
            mode,
            reason,
            before: beforeSnapshot,
            after: afterSnapshot,
          },
        ];
        const nextEditCount = (Number(entry.editCount ?? 0) || 0) + 1;

        // WRITE PHASE
        tx.update(entryRef, {
          entryDate: newEntryDate,
          productId: newProductId,
          entryCodeSnapshot: newEntryCodeSnapshot,
          eanSnapshot: newEanSnapshot,
          productNameSnapshot: newProductNameSnapshot,
          originalQty,
          unitUsed,
          conversionFactor,
          convertedQty: newConvertedQty,
          convertedUnits: newConvertedUnits,
          lotNumber: newLotNumber,
          manufactureDate: newManufactureDate,
          expiryDate: newExpiryDate,
          entryType: newEntryType,
          stockPool: newStockPool,
          positionCode: newPositionCode,
          invoiceNumber: newInvoiceNumber,
          notes: newNotes,
          isEdited: true,
          editedAt: now,
          editedBy: req.user!.name,
          editedById: req.user!.id,
          editCount: nextEditCount,
          lastEditReason: reason,
          editHistory: nextEditHistory,
          updatedAt: now,
        });

        if (lotDoc) {
          tx.update(lotDoc.ref, {
            productId: newProductId,
            positionCode: newPositionCode,
            stockPool: newStockPool,
            entryType: newEntryType,
            lotNumber: newLotNumber,
            manufactureDate: newManufactureDate,
            expiryDate: newExpiryDate,
            invoiceNumber: newInvoiceNumber,
            initialQtyBoxes: newConvertedQty,
            remainingQtyBoxes: nextLotRemainingBoxes,
            initialQtyUnits: newConvertedUnits,
            remainingQtyUnits: nextLotRemainingUnits,
            updatedAt: now,
          });
        }

        for (const [balKey, bal] of balStateByKey.entries()) {
          tx.set(db.collection(COLLECTIONS.stockBalances).doc(balKey), {
            productId: bal.productId,
            stockPool: bal.stockPool,
            totalEntriesUnits: bal.totalEntriesUnits,
            totalExitsUnits: bal.totalExitsUnits,
            currentBalanceUnits: bal.currentBalanceUnits,
            totalEntries: roundUnitsToBoxes(bal.totalEntriesUnits, bal.qtyPerBox),
            totalExits: roundUnitsToBoxes(bal.totalExitsUnits, bal.qtyPerBox),
            currentBalance: roundUnitsToBoxes(bal.currentBalanceUnits, bal.qtyPerBox),
            updatedAt: now,
          });
        }

        uniquePositions.forEach((pos, idx) => {
          const pSnap = posSnaps[idx];
          if (!pSnap.exists) return;
          const posData = pSnap.data() as { status?: string; statusNote?: string };
          let totalLotBoxes = 0;
          let totalLotUnits = 0;
          let includedEditedLot = false;

          for (const d of posLotsSnaps[idx].docs) {
            if (lotDoc && d.id === lotDoc.id) {
              if (pos === newPositionCode) {
                totalLotBoxes += nextLotRemainingBoxes;
                totalLotUnits += nextLotRemainingUnits;
                includedEditedLot = true;
              }
              continue;
            }
            const ld = d.data();
            totalLotBoxes += Number(ld.remainingQtyBoxes ?? 0);
            totalLotUnits += Number(ld.remainingQtyUnits ?? ld.remainingQtyBoxes ?? 0);
          }

          if (lotDoc && pos === newPositionCode && !includedEditedLot) {
            totalLotBoxes += nextLotRemainingBoxes;
            totalLotUnits += nextLotRemainingUnits;
          }

          const hasDeficit = posExitsSnaps[idx].docs.some(
            (ed) => ed.data().status === 'Confirmada' && Boolean(ed.data().negativeAuthorized)
          );
          const nextStatus = computeNextPositionStatus({
            currentStatus: String(posData.status ?? 'Livre'),
            statusNote: String(posData.statusNote ?? ''),
            totalLotBoxes,
            totalLotUnits,
            hasNegativeDeficitExit: hasDeficit,
          });
          tx.update(pSnap.ref, { status: nextStatus, updatedAt: now });
        });

        const diffText = buildEditDiffSummary(beforeSnapshot, afterSnapshot, [
          { key: 'entryDate', label: 'Data' },
          { key: 'productNameSnapshot', label: 'Produto' },
          { key: 'entryCodeSnapshot', label: 'Cód. Caixa' },
          { key: 'eanSnapshot', label: 'EAN' },
          { key: 'originalQty', label: 'Qtd' },
          { key: 'unitUsed', label: 'Unid' },
          { key: 'convertedUnits', label: 'Total UN' },
          { key: 'entryType', label: 'Tipo' },
          { key: 'stockPoolLabel', label: 'Estoque' },
          { key: 'positionCode', label: 'Palete' },
          { key: 'invoiceNumber', label: 'NF' },
          { key: 'lotNumber', label: 'Lote' },
          { key: 'expiryDate', label: 'Validade' },
          { key: 'manufactureDate', label: 'Fabricação' },
          { key: 'notes', label: 'Obs' },
        ]);

        const auditDoc = buildAuditLogDoc({
          userId: req.user!.id,
          userName: req.user!.name,
          operationType: mode === 'full' ? 'EDICAO_COMPLETA_ENTRADA' : 'EDICAO_ENTRADA',
          entityType: 'entry',
          entityId: id,
          productName: newProductNameSnapshot,
          originalQty,
          unitUsed,
          convertedQty: newConvertedQty,
          positionCode: newPositionCode,
          invoiceNumber: newInvoiceNumber,
          details: `${mode === 'full' ? 'Edição completa' : 'Ajuste'}: ${diffText}.${reason ? ` Motivo: ${reason}` : ''}`,
          beforeData: beforeSnapshot,
          afterData: afterSnapshot,
        });
        tx.set(db.collection(COLLECTIONS.auditLogs).doc(auditDoc.id), auditDoc);

        return {
          id,
          ...afterSnapshot,
          isEdited: true,
          editedAt: now,
          editedBy: req.user!.name,
          editCount: nextEditCount,
        };
      });

      res.json({ ok: true, entry: updatedSummary });
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Erro ao editar entrada.';
      if (msg.startsWith('NOT_FOUND:')) res.status(404).json({ error: msg.slice(10) });
      else if (msg.startsWith('BAD_REQ:')) res.status(400).json({ error: msg.slice(8) });
      else throw err;
    }
  })
);

// ==================== EXITS & FEFO ====================

movementRouter.get(
  '/exits',
  requireAuth,
  asyncHandler(async (req: AuthedRequest, res: Response) => {
    const { startDate, endDate, productId, invoiceNumber, loadNumber, exitType, stockPool, status } = req.query;

    const snap = productId
      ? await db.collection(COLLECTIONS.exits).where('productId', '==', String(productId)).get()
      : startDate
      ? await db.collection(COLLECTIONS.exits).get()
      : await db.collection(COLLECTIONS.exits).orderBy('createdAt', 'desc').limit(1000).get();

    const nfFilter = invoiceNumber ? String(invoiceNumber).trim().toLowerCase() : '';
    const loadFilter = loadNumber ? String(loadNumber).trim().toLowerCase() : '';

    let exits = snap.docs.map((d) => {
      const r = d.data() as Record<string, unknown>;
      return {
        ...r,
        id: String(r.id ?? d.id),
        registeredDate: registrationDate(r.createdAt, String(r.exitDate || '')),
        loadNumber: String(r.loadNumber ?? ''),
        stockPool: normalizeStockPool(r.stockPool),
        negativeAuthorized: Boolean(r.negativeAuthorized),
        lotAllocations: Array.isArray(r.lotAllocations)
          ? r.lotAllocations
          : typeof r.lotAllocations === 'string'
          ? JSON.parse(r.lotAllocations || '[]')
          : [],
      };
    });

    exits = exits.filter((x: Record<string, unknown>) => {
      if (startDate && String(x.registeredDate ?? '') < String(startDate)) return false;
      if (endDate && String(x.registeredDate ?? '') > String(endDate)) return false;
      if (productId && String(x.productId ?? '') !== String(productId)) return false;
      if (nfFilter && !String(x.invoiceNumber ?? '').toLowerCase().includes(nfFilter)) return false;
      if (loadFilter && !String(x.loadNumber ?? '').toLowerCase().includes(loadFilter)) return false;
      if (exitType && String(x.exitType ?? '') !== String(exitType)) return false;
      if (stockPool && String(x.stockPool ?? '') !== String(stockPool)) return false;
      if (status && String(x.status ?? '') !== String(status)) return false;
      return true;
    });

    exits.sort(
      (a: Record<string, unknown>, b: Record<string, unknown>) =>
        String(b.registeredDate ?? '').localeCompare(String(a.registeredDate ?? '')) ||
        String(b.createdAt ?? '').localeCompare(String(a.createdAt ?? ''))
    );

    res.json({ exits: exits.slice(0, 1000) });
  })
);

movementRouter.get(
  '/exits/available-lots',
  requireAuth,
  asyncHandler(async (req: AuthedRequest, res: Response) => {
    const productId = String(req.query.productId ?? '').trim();
    const positionCode = normalizePos(String(req.query.positionCode ?? ''));
    const stockPool = normalizeStockPool(req.query.stockPool);

    if (!productId) {
      res.json({ lots: [], totalAvailable: 0, totalAvailableUnits: 0 });
      return;
    }

    const [prodSnap, snap] = await Promise.all([
      db.collection(COLLECTIONS.products).doc(productId).get(),
      db.collection(COLLECTIONS.stockLots).where('productId', '==', productId).get(),
    ]);

    const prodData = prodSnap.exists ? (prodSnap.data() as Record<string, unknown>) : null;
    const rawPerBox = Number(prodData?.qtyPerBox ?? 1);
    const safePerBox = Number.isFinite(rawPerBox) && rawPerBox > 0 ? rawPerBox : 1;
    const entryUnit = String(prodData?.entryUnit ?? 'UN');
    const stockUnit = String(prodData?.stockUnit ?? 'CX');

    const lots = sortLotsFEFO(
      snap.docs
        .map((d) => {
          const l = d.data() as Record<string, unknown>;
          const pool = normalizeStockPool(l.stockPool);
          const remainingQtyUnits = getDocUnits(l.remainingQtyUnits, l.remainingQtyBoxes, safePerBox);
          const remainingQtyBoxes =
            l.remainingQtyUnits !== undefined
              ? roundUnitsToBoxes(remainingQtyUnits, safePerBox)
              : roundBoxes(Number(l.remainingQtyBoxes ?? 0));
          return {
            id: String(l.id ?? d.id),
            positionCode: String(l.positionCode ?? ''),
            lotNumber: String(l.lotNumber ?? ''),
            manufactureDate: String(l.manufactureDate ?? ''),
            expiryDate: String(l.expiryDate ?? ''),
            invoiceNumber: String(l.invoiceNumber ?? ''),
            entryType: String(l.entryType ?? ''),
            remainingQtyBoxes,
            remainingQtyUnits,
            qtyPerBox: safePerBox,
            entryUnit,
            stockUnit,
            stockPool: pool,
            createdAt: String(l.createdAt ?? ''),
          };
        })
        .filter((l) => {
          if (l.stockPool !== stockPool) return false;
          if (l.remainingQtyUnits <= UNITS_EPSILON && l.remainingQtyBoxes <= 0.0001) return false;
          if (positionCode && l.positionCode !== positionCode) return false;
          return true;
        })
    );

    const totalAvailableUnits = roundUnits(lots.reduce((sum, l) => sum + l.remainingQtyUnits, 0));
    const totalAvailable = roundUnitsToBoxes(totalAvailableUnits, safePerBox);
    res.json({ lots, totalAvailable, totalAvailableUnits });
  })
);

movementRouter.post(
  '/exits/batch',
  requireAuth,
  requireRole(['admin', 'operador']),
  asyncHandler(async (req: AuthedRequest, res: Response) => {
    const items = Array.isArray(req.body?.items) ? req.body.items : [];
    if (items.length === 0) {
      res.status(400).json({ error: 'Nenhuma saída informada.' });
      return;
    }

    const [{ byId, byEan, byExitCode, byEntryCode }, typesSnap] = await Promise.all([
      loadProductLookupIndices(),
      db.collection(COLLECTIONS.movementTypes).where('direction', '==', 'exit').get(),
    ]);

    const exitTypesMap = new Map<string, StockPool>();
    for (const d of typesSnap.docs) {
      const t = d.data() as { name: string; stockPool?: string; active?: boolean };
      if (t.active === false) continue;
      exitTypesMap.set(String(t.name).trim().toLowerCase(), normalizeStockPool(t.stockPool));
    }

    const preErrors: Array<{ rowIndex: number; message: string }> = [];
    const parsedItems: Array<{
      idx: number;
      clientRequestId: string | null;
      exitDate: string;
      exitCodeInput: string;
      eanInput: string;
      product: NonNullable<ReturnType<typeof resolveProductForMovement>['product']>;
      identifiedBy: 'ean' | 'code';
      originalQty: number;
      unitUsed: string;
      conversionFactor: number;
      convertedQty: number;
      convertedUnits: number;
      requestedExpiry: string;
      exitTypeInput: string;
      stockPool: StockPool;
      positionCode: string;
      invoiceNumber: string;
      loadNumber: string;
      exitModality: 'direta' | 'manual';
      notes: string;
      allowNegativeOverride: boolean;
      negativeJustification: string;
    }> = [];

    const batchLoadNumber = String(req.body?.loadNumber ?? req.body?.numeroCarga ?? '').trim();
    const batchModality: 'direta' | 'manual' =
      req.body?.exitModality === 'manual' ? 'manual' : 'direta';

    items.forEach((raw: Record<string, unknown>, idx: number) => {
      const msgs: string[] = [];
      const clientRequestId = raw.clientRequestId ? String(raw.clientRequestId) : null;
      const exitDate = String(raw.exitDate ?? '').trim();
      const productIdInput = String(raw.productId ?? '').trim();
      const entryCodeInput = String(raw.entryCode ?? '').trim();
      const exitCodeInput = String(raw.exitCode ?? '').trim();
      const eanInput = String(raw.ean ?? '').trim();
      const originalQty = Number(raw.originalQty);
      const requestedExpiry = String(raw.expiryDate ?? '').trim();
      const exitTypeInput = String(raw.exitType ?? '').trim();
      const positionCode = normalizePos(String(raw.positionCode ?? ''));
      const invoiceNumber = String(raw.invoiceNumber ?? '').trim();
      const loadNumber = String(raw.loadNumber ?? raw.numeroCarga ?? batchLoadNumber ?? '').trim();
      const exitModality: 'direta' | 'manual' =
        raw.exitModality === 'manual' ? 'manual' : batchModality;
      const notes = String(raw.notes ?? '').trim();
      const allowNegativeOverride = Boolean(raw.allowNegativeOverride);
      const negativeJustification = String(raw.negativeJustification ?? '').trim();

      if (!/^\d{4}-\d{2}-\d{2}$/.test(exitDate)) msgs.push('Data da saída inválida');

      let resolved = resolveProductForMovement({
        direction: 'exit',
        ean: eanInput,
        code: exitCodeInput,
        byEan,
        byCode: byExitCode,
      });
      if (!resolved.product && productIdInput) {
        const directProd = byId.get(productIdInput);
        if (directProd) {
          resolved = { product: directProd, identifiedBy: 'code' };
        }
      }
      if (!resolved.product && entryCodeInput) {
        const entryMatches = byEntryCode.get(entryCodeInput.toUpperCase()) ?? [];
        if (entryMatches.length === 1) {
          resolved = { product: entryMatches[0], identifiedBy: 'code' };
        }
      }
      const product = resolved.product;
      if (!product && resolved.error) msgs.push(resolved.error);

      if (!Number.isFinite(originalQty) || originalQty <= 0) {
        msgs.push('Quantidade retirada deve ser maior que zero');
      }
      if (!exitTypeInput) {
        msgs.push('Tipo de saída obrigatório');
      }
      if (requestedExpiry && !/^\d{4}-\d{2}-\d{2}$/.test(requestedExpiry)) {
        msgs.push('Data de vencimento inválida');
      }

      const unitUsed = String(raw.unitUsed ?? product?.stockUnit ?? 'CX').trim().toUpperCase();
      let conversionFactor = 1;
      let convertedQty = 0;
      let convertedUnits = 0;
      if (product) {
        if (!Number.isFinite(product.qtyPerBox) || product.qtyPerBox <= 0) {
          msgs.push('Fator de conversão inválido');
        } else if (Number.isFinite(originalQty) && originalQty > 0) {
          const calc = computeMovementUnitsAndBoxes(originalQty, unitUsed, product.stockUnit, product.qtyPerBox);
          conversionFactor = calc.conversionFactor;
          convertedUnits = calc.convertedUnits;
          convertedQty = calc.convertedQty;
        }
      }

      const poolRes = resolveExitStockPool(raw.stockPool, exitTypeInput, exitTypesMap);
      if (poolRes.error) {
        msgs.push(poolRes.error);
      }
      const stockPool: StockPool = poolRes.stockPool ?? 'normal';

      if (msgs.length > 0 || !product) {
        preErrors.push({ rowIndex: idx, message: msgs.join('; ') });
      } else {
        parsedItems.push({
          idx,
          clientRequestId,
          exitDate,
          exitCodeInput,
          eanInput,
          product,
          identifiedBy: resolved.identifiedBy || 'code',
          originalQty,
          unitUsed,
          conversionFactor,
          convertedQty,
          convertedUnits,
          requestedExpiry,
          exitTypeInput,
          stockPool,
          positionCode,
          invoiceNumber,
          loadNumber,
          exitModality,
          notes,
          allowNegativeOverride,
          negativeJustification,
        });
      }
    });

    if (preErrors.length > 0) {
      res.status(400).json({
        error:
          preErrors.length === 1
            ? preErrors[0].message
            : `Existem ${preErrors.length} linha(s) com erro ou saldo insuficiente. Nenhuma saída foi gravada.`,
        errors: preErrors,
      });
      return;
    }

    const now = new Date().toISOString();

    try {
      const savedIds = await db.runTransaction(async (tx) => {
        const reqIds = parsedItems.map((r) => r.clientRequestId).filter((x): x is string => Boolean(x));
        const idemSnaps = await Promise.all(
          reqIds.map((crId) => tx.get(db.collection(COLLECTIONS.exits).where('clientRequestId', '==', crId).limit(1)))
        );
        const existingReqIds = new Set<string>();
        reqIds.forEach((crId, i) => {
          if (!idemSnaps[i].empty) existingReqIds.add(crId);
        });

        const activeRows = parsedItems.filter((r) => !(r.clientRequestId && existingReqIds.has(r.clientRequestId)));
        if (activeRows.length === 0) return [] as string[];

        const uniqueProductIds = Array.from(new Set(activeRows.map((r) => r.product.id)));
        const perBoxByProdId = new Map<string, number>();
        const perBoxByBalKey = new Map<string, number>();
        for (const r of activeRows) {
          const safePerBox = r.product.qtyPerBox > 0 ? r.product.qtyPerBox : 1;
          perBoxByProdId.set(r.product.id, safePerBox);
          perBoxByBalKey.set(`${r.product.id}__${r.stockPool}`, safePerBox);
        }
        const balanceKeys = Array.from(new Set(activeRows.map((r) => `${r.product.id}__${r.stockPool}`)));
        const touchedPositions = Array.from(new Set(activeRows.map((r) => r.positionCode).filter(Boolean)));

        const [prodLotsSnaps, balSnaps, posSnaps, posLotsSnaps, posExitsSnaps] = await Promise.all([
          Promise.all(
            uniqueProductIds.map((pid) => tx.get(db.collection(COLLECTIONS.stockLots).where('productId', '==', pid)))
          ),
          Promise.all(balanceKeys.map((k) => tx.get(db.collection(COLLECTIONS.stockBalances).doc(k)))),
          Promise.all(touchedPositions.map((p) => tx.get(db.collection(COLLECTIONS.warehousePositions).doc(p)))),
          Promise.all(
            touchedPositions.map((p) => tx.get(db.collection(COLLECTIONS.stockLots).where('positionCode', '==', p)))
          ),
          Promise.all(
            touchedPositions.map((p) => tx.get(db.collection(COLLECTIONS.exits).where('positionCode', '==', p)))
          ),
        ]);

        interface LotState {
          id: string;
          productId: string;
          positionCode: string;
          stockPool: StockPool;
          entryType: string;
          expiryDate: string;
          createdAt: string;
          qtyPerBox: number;
          remainingQtyBoxes: number;
          remainingQtyUnits: number;
          dirty: boolean;
        }
        const lotsById = new Map<string, LotState>();
        for (const snap of [...prodLotsSnaps, ...posLotsSnaps]) {
          for (const d of snap.docs) {
            const l = d.data() as Record<string, unknown>;
            const lotId = String(l.id ?? d.id);
            if (!lotsById.has(lotId)) {
              const pid = String(l.productId ?? '');
              const safePerBox = perBoxByProdId.get(pid) ?? 1;
              const remUnits = getDocUnits(l.remainingQtyUnits, l.remainingQtyBoxes, safePerBox);
              lotsById.set(lotId, {
                id: lotId,
                productId: pid,
                positionCode: normalizePos(String(l.positionCode ?? '')),
                stockPool: normalizeStockPool(l.stockPool),
                entryType: String(l.entryType ?? ''),
                expiryDate: String(l.expiryDate ?? ''),
                createdAt: String(l.createdAt ?? ''),
                qtyPerBox: safePerBox,
                remainingQtyUnits: remUnits,
                remainingQtyBoxes:
                  l.remainingQtyUnits !== undefined
                    ? roundUnitsToBoxes(remUnits, safePerBox)
                    : roundBoxes(Number(l.remainingQtyBoxes ?? 0)),
                dirty: false,
              });
            }
          }
        }

        const balMap = new Map<
          string,
          {
            productId: string;
            stockPool: string;
            qtyPerBox: number;
            totalEntries: number;
            totalExits: number;
            currentBalance: number;
            totalEntriesUnits: number;
            totalExitsUnits: number;
            currentBalanceUnits: number;
          }
        >();
        balanceKeys.forEach((k, i) => {
          const [productId, stockPool] = k.split('__');
          const safePerBox = perBoxByBalKey.get(k) ?? 1;
          if (balSnaps[i].exists) {
            const b = balSnaps[i].data() as {
              totalEntries?: number;
              totalExits?: number;
              currentBalance?: number;
              totalEntriesUnits?: number;
              totalExitsUnits?: number;
              currentBalanceUnits?: number;
            };
            const totalEntriesUnits = getDocUnits(b.totalEntriesUnits, b.totalEntries, safePerBox);
            const totalExitsUnits = getDocUnits(b.totalExitsUnits, b.totalExits, safePerBox);
            const currentBalanceUnits =
              b.currentBalanceUnits !== undefined
                ? roundUnits(Number(b.currentBalanceUnits))
                : roundUnits(totalEntriesUnits - totalExitsUnits);
            balMap.set(k, {
              productId,
              stockPool,
              qtyPerBox: safePerBox,
              totalEntries: roundUnitsToBoxes(totalEntriesUnits, safePerBox),
              totalExits: roundUnitsToBoxes(totalExitsUnits, safePerBox),
              currentBalance: roundUnitsToBoxes(currentBalanceUnits, safePerBox),
              totalEntriesUnits,
              totalExitsUnits,
              currentBalanceUnits,
            });
          } else {
            balMap.set(k, {
              productId,
              stockPool,
              qtyPerBox: safePerBox,
              totalEntries: 0,
              totalExits: 0,
              currentBalance: 0,
              totalEntriesUnits: 0,
              totalExitsUnits: 0,
              currentBalanceUnits: 0,
            });
          }
        });

        const posInfoMap = new Map<
          string,
          { exists: boolean; status: string; statusNote: string; hasDeficit: boolean; forcedVerifyNote: string }
        >();
        touchedPositions.forEach((pos, i) => {
          const exists = posSnaps[i].exists;
          const pData = exists ? (posSnaps[i].data() as { status?: string; statusNote?: string }) : {};
          const hasDeficit = posExitsSnaps[i].docs.some(
            (ed) => ed.data().status === 'Confirmada' && Boolean(ed.data().negativeAuthorized)
          );
          posInfoMap.set(pos, {
            exists,
            status: String(pData.status ?? 'Livre'),
            statusNote: String(pData.statusNote ?? ''),
            hasDeficit,
            forcedVerifyNote: '',
          });
        });

        const errors: Array<{ rowIndex: number; message: string }> = [];
        const plannedWrites: Array<{
          exitId: string;
          exitDoc: Record<string, unknown>;
          audits: Array<ReturnType<typeof buildAuditLogDoc>>;
        }> = [];

        for (const row of activeRows) {
          const safePerBox = row.product.qtyPerBox > 0 ? row.product.qtyPerBox : 1;
          let lots = sortLotsFEFO(
            Array.from(lotsById.values()).filter(
              (l) =>
                l.productId === row.product.id &&
                (!row.positionCode || l.positionCode === row.positionCode) &&
                l.stockPool === row.stockPool &&
                l.remainingQtyUnits > UNITS_EPSILON
            )
          );

          if (!row.positionCode) {
            const withoutPallet = lots.filter((l) => !l.positionCode);
            const withPallet = lots.filter((l) => Boolean(l.positionCode));
            lots = [...withoutPallet, ...withPallet];
          }

          lots = sortLotsFEFO(lots);
          if (row.requestedExpiry) {
            const matching = lots.filter((l) => l.expiryDate === row.requestedExpiry);
            const others = lots.filter((l) => l.expiryDate !== row.requestedExpiry);
            lots = [...matching, ...others];
          }

          const availableUnitsInPos = roundUnits(lots.reduce((sum, l) => sum + l.remainingQtyUnits, 0));
          const availableBoxesInPos = roundUnitsToBoxes(availableUnitsInPos, safePerBox);
          let isNegativeAuth = false;

          if (availableUnitsInPos < row.convertedUnits - UNITS_EPSILON) {
            if (!row.allowNegativeOverride) {
              errors.push({
                rowIndex: row.idx,
                message: `Saldo insuficiente${row.positionCode ? ` no Palete ${row.positionCode}` : ' no estoque'} (${getStockPoolLabel(
                  row.stockPool
                )}). Disponível: ${availableBoxesInPos} ${row.product.stockUnit} (${availableUnitsInPos} UN), solicitado: ${row.convertedQty} ${row.product.stockUnit} (${row.convertedUnits} UN)`,
              });
              continue;
            }
            if (req.user!.role !== 'admin') {
              errors.push({
                rowIndex: row.idx,
                message: 'Somente um Administrador pode autorizar saída com saldo negativo.',
              });
              continue;
            }
            if (!row.negativeJustification) {
              errors.push({
                rowIndex: row.idx,
                message: 'Justificativa obrigatória para autorização administrativa de saldo negativo.',
              });
              continue;
            }
            isNegativeAuth = true;
          }

          let remainingUnitsToTake = row.convertedUnits;
          const allocations: Array<{
            lotId: string | null;
            positionCode: string;
            expiryDate: string;
            qtyBoxes: number;
            qtyUnits: number;
            entryType?: string;
            isDeficit?: boolean;
          }> = [];

          for (const lot of lots) {
            if (remainingUnitsToTake <= UNITS_EPSILON) break;
            const takeUnits = roundUnits(Math.min(lot.remainingQtyUnits, remainingUnitsToTake));
            const nextRemUnits = roundUnits(lot.remainingQtyUnits - takeUnits);
            lot.remainingQtyUnits = nextRemUnits <= UNITS_EPSILON ? 0 : nextRemUnits;
            lot.remainingQtyBoxes = roundUnitsToBoxes(lot.remainingQtyUnits, safePerBox);
            lot.dirty = true;
            allocations.push({
              lotId: lot.id,
              positionCode: lot.positionCode,
              expiryDate: lot.expiryDate,
              qtyBoxes: roundUnitsToBoxes(takeUnits, safePerBox),
              qtyUnits: takeUnits,
              ...(lot.entryType ? { entryType: lot.entryType } : {}),
            });
            remainingUnitsToTake = roundUnits(remainingUnitsToTake - takeUnits);
          }

          if (remainingUnitsToTake > UNITS_EPSILON && isNegativeAuth) {
            allocations.push({
              lotId: null,
              positionCode: row.positionCode,
              expiryDate: row.requestedExpiry,
              qtyBoxes: roundUnitsToBoxes(remainingUnitsToTake, safePerBox),
              qtyUnits: remainingUnitsToTake,
              isDeficit: true,
            });
          }

          const primaryExpiry = allocations.find((a) => a.expiryDate)?.expiryDate || row.requestedExpiry || '';
          const exitId = crypto.randomUUID();
          const exitCodeSnapshot = row.exitCodeInput || row.product.exitCode || '';
          const eanSnapshot = row.eanInput || row.product.ean || '';

          const balKey = `${row.product.id}__${row.stockPool}`;
          const bal = balMap.get(balKey)!;
          bal.totalExitsUnits = roundUnits(bal.totalExitsUnits + row.convertedUnits);
          bal.currentBalanceUnits = roundUnits(bal.totalEntriesUnits - bal.totalExitsUnits);
          bal.totalEntries = roundUnitsToBoxes(bal.totalEntriesUnits, bal.qtyPerBox);
          bal.totalExits = roundUnitsToBoxes(bal.totalExitsUnits, bal.qtyPerBox);
          bal.currentBalance = roundUnitsToBoxes(bal.currentBalanceUnits, bal.qtyPerBox);

          const audits: Array<ReturnType<typeof buildAuditLogDoc>> = [];
          if (isNegativeAuth) {
            const pInfo = row.positionCode ? posInfoMap.get(row.positionCode) : undefined;
            if (pInfo) {
              pInfo.forcedVerifyNote = `Saldo negativo autorizado: ${row.negativeJustification}`;
            }
            audits.push(
              buildAuditLogDoc({
                userId: req.user!.id,
                userName: req.user!.name,
                operationType: 'AUTORIZACAO_SALDO_NEGATIVO',
                entityType: 'exit',
                entityId: exitId,
                productName: row.product.name,
                originalQty: row.originalQty,
                unitUsed: row.unitUsed,
                convertedQty: row.convertedQty,
                positionCode: row.positionCode,
                invoiceNumber: row.invoiceNumber,
                details: `Justificativa: ${row.negativeJustification}`,
              })
            );
          }

          audits.push(
            buildAuditLogDoc({
              userId: req.user!.id,
              userName: req.user!.name,
              operationType: 'SAIDA',
              entityType: 'exit',
              entityId: exitId,
              productName: row.product.name,
              originalQty: row.originalQty,
              unitUsed: row.unitUsed,
              convertedQty: row.convertedQty,
              positionCode: row.positionCode,
              invoiceNumber: row.invoiceNumber,
              details: `${row.exitModality === 'manual' ? 'Saída Manual' : 'Saída Direta'}${
                row.loadNumber ? ` | Carga Nº ${row.loadNumber}` : ''
              } | Tipo: ${row.exitTypeInput} (${getStockPoolLabel(row.stockPool)}) | Total: ${row.convertedUnits} UN | Lotes FEFO: ${allocations.length} | EAN: ${eanSnapshot || '-'} | Cód. Inf.: ${exitCodeSnapshot || '-'} | Via ${row.identifiedBy === 'ean' ? 'EAN' : 'Código'}`,
            })
          );

          const effectiveNotes = [
            row.loadNumber ? `Carga Nº ${row.loadNumber}` : '',
            row.exitModality === 'manual' ? 'Modalidade: Saída Manual' : '',
            row.notes,
          ]
            .filter(Boolean)
            .join(' | ');

          plannedWrites.push({
            exitId,
            exitDoc: {
              id: exitId,
              clientRequestId: row.clientRequestId ?? null,
              exitDate: registrationDate(now),
              productId: row.product.id,
              exitCodeSnapshot,
              eanSnapshot,
              productNameSnapshot: row.product.name,
              originalQty: row.originalQty,
              unitUsed: row.unitUsed,
              conversionFactor: row.conversionFactor,
              convertedQty: row.convertedQty,
              convertedUnits: row.convertedUnits,
              lotNumber: '',
              manufactureDate: '',
              expiryDate: primaryExpiry,
              lotAllocations: allocations,
              exitType: row.exitTypeInput,
              stockPool: row.stockPool,
              positionCode: row.positionCode,
              invoiceNumber: row.invoiceNumber,
              loadNumber: row.loadNumber,
              xmlImportId: '',
              accessKey: '',
              xmlProductCode: '',
              notes: effectiveNotes,
              exitModality: row.exitModality,
              negativeAuthorized: isNegativeAuth,
              negativeJustification: row.negativeJustification,
              status: 'Confirmada',
              reversalReason: '',
              reversedBy: '',
              reversedAt: '',
              userId: req.user!.id,
              userName: req.user!.name,
              createdAt: now,
            },
            audits,
          });
        }

        if (errors.length > 0) {
          throw { validationErrors: errors };
        }

        for (const lot of lotsById.values()) {
          if (lot.dirty) {
            tx.update(db.collection(COLLECTIONS.stockLots).doc(lot.id), {
              remainingQtyBoxes: lot.remainingQtyBoxes,
              remainingQtyUnits: lot.remainingQtyUnits,
              updatedAt: now,
            });
          }
        }

        for (const w of plannedWrites) {
          tx.set(db.collection(COLLECTIONS.exits).doc(w.exitId), w.exitDoc);
          for (const a of w.audits) {
            tx.set(db.collection(COLLECTIONS.auditLogs).doc(a.id), a);
          }
        }

        for (const [balKey, bal] of balMap.entries()) {
          const { qtyPerBox: _ignored, ...persistBal } = bal;
          tx.set(db.collection(COLLECTIONS.stockBalances).doc(balKey), {
            ...persistBal,
            updatedAt: now,
          });
        }

        for (const [pos, info] of posInfoMap.entries()) {
          if (!info.exists) continue;
          if (info.forcedVerifyNote) {
            tx.update(db.collection(COLLECTIONS.warehousePositions).doc(pos), {
              status: 'Verificar',
              statusNote: info.forcedVerifyNote,
              updatedAt: now,
            });
          } else {
            let totalLotBoxes = 0;
            let totalLotUnits = 0;
            for (const l of lotsById.values()) {
              if (l.positionCode === pos) {
                totalLotBoxes += l.remainingQtyBoxes;
                totalLotUnits += l.remainingQtyUnits;
              }
            }
            const nextStatus = computeNextPositionStatus({
              currentStatus: info.status,
              statusNote: info.statusNote,
              totalLotBoxes,
              totalLotUnits,
              hasNegativeDeficitExit: info.hasDeficit,
            });
            tx.update(db.collection(COLLECTIONS.warehousePositions).doc(pos), {
              status: nextStatus,
              updatedAt: now,
            });
          }
        }

        return plannedWrites.map((w) => w.exitId);
      });

      res.status(201).json({ count: savedIds.length, ids: savedIds });
    } catch (err: unknown) {
      if (err && typeof err === 'object' && 'validationErrors' in err) {
        const errs = (err as { validationErrors: Array<{ rowIndex: number; message: string }> }).validationErrors;
        res.status(400).json({
          error:
            errs.length === 1
              ? errs[0].message
              : `Existem ${errs.length} linha(s) com erro ou saldo insuficiente. Nenhuma saída foi gravada.`,
          errors: errs,
        });
        return;
      }
      throw err;
    }
  })
);

movementRouter.post(
  '/exits/:id/reverse',
  requireAuth,
  requireRole(['admin', 'operador']),
  asyncHandler(async (req: AuthedRequest, res: Response) => {
    const id = String(req.params.id);
    const reason = String(req.body?.reason ?? '').trim();
    if (!reason) {
      res.status(400).json({ error: 'Informe a justificativa obrigatória para o estorno.' });
      return;
    }

    try {
      await db.runTransaction(async (tx) => {
        const exitRef = db.collection(COLLECTIONS.exits).doc(id);
        const exitSnap = await tx.get(exitRef);
        if (!exitSnap.exists) throw new Error('NOT_FOUND:Saída não encontrada.');
        const exitRow = exitSnap.data() as Record<string, unknown>;
        if(exitRow.inventoryAbsolute)throw new Error('BAD_REQ:Para corrigir um ajuste de inventário, faça uma nova contagem no menu INVENTÁRIO.');
        if (exitRow.status === 'Estornada') throw new Error('BAD_REQ:Esta saída já foi estornada.');

        const convertedQty = Number(exitRow.convertedQty ?? 0);
        const productId = String(exitRow.productId);
        const stockPool = normalizeStockPool(exitRow.stockPool);
        const positionCode = normalizePos(String(exitRow.positionCode ?? ''));
        const xmlImportId = String(exitRow.xmlImportId ?? '');
        const allocations = (
          Array.isArray(exitRow.lotAllocations)
            ? exitRow.lotAllocations
            : typeof exitRow.lotAllocations === 'string'
            ? JSON.parse(exitRow.lotAllocations || '[]')
            : []
        ) as Array<{ lotId: string | null; qtyBoxes: number; qtyUnits?: number }>;

        const lotIdsToRead = Array.from(
          new Set(allocations.map((a) => a.lotId).filter((x): x is string => Boolean(x)))
        );
        const productRef = db.collection(COLLECTIONS.products).doc(productId);
        const balRef = db.collection(COLLECTIONS.stockBalances).doc(`${productId}__${stockPool}`);
        const posRef = positionCode ? db.collection(COLLECTIONS.warehousePositions).doc(positionCode) : null;

        const [productSnap, lotSnaps, balSnap, posSnap, posLotsSnap, posExitsSnap, xmlExitsSnap, xmlImportedInvSnap] =
          await Promise.all([
            tx.get(productRef),
            Promise.all(lotIdsToRead.map((lid) => tx.get(db.collection(COLLECTIONS.stockLots).doc(lid)))),
            tx.get(balRef),
            posRef ? tx.get(posRef) : Promise.resolve(null),
            positionCode
              ? tx.get(db.collection(COLLECTIONS.stockLots).where('positionCode', '==', positionCode))
              : Promise.resolve(null),
            positionCode
              ? tx.get(db.collection(COLLECTIONS.exits).where('positionCode', '==', positionCode))
              : Promise.resolve(null),
            xmlImportId
              ? tx.get(db.collection(COLLECTIONS.exits).where('xmlImportId', '==', xmlImportId))
              : Promise.resolve(null),
            xmlImportId
              ? tx.get(db.collection(COLLECTIONS.importedInvoices).where('xmlImportId', '==', xmlImportId))
              : Promise.resolve(null),
          ]);

        const prodData = productSnap.exists ? (productSnap.data() as Record<string, unknown>) : null;
        const rawPerBox = Number(prodData?.qtyPerBox ?? (Number(exitRow.conversionFactor ?? 1) > 1 ? exitRow.conversionFactor : 1));
        const safePerBox = Number.isFinite(rawPerBox) && rawPerBox > 0 ? rawPerBox : 1;
        const convertedUnits = getDocUnits(exitRow.convertedUnits, convertedQty, safePerBox);

        const now = new Date().toISOString();
        const lotAddedUnits = new Map<string, number>();
        for (const alloc of allocations) {
          if (alloc.lotId) {
            const allocUnits = getDocUnits(alloc.qtyUnits, alloc.qtyBoxes, safePerBox);
            lotAddedUnits.set(alloc.lotId, roundUnits((lotAddedUnits.get(alloc.lotId) ?? 0) + allocUnits));
          }
        }

        lotIdsToRead.forEach((lid, i) => {
          if (!lotSnaps[i].exists) return;
          const ld = lotSnaps[i].data() as { remainingQtyBoxes?: number; remainingQtyUnits?: number };
          const prevUnits = getDocUnits(ld.remainingQtyUnits, ld.remainingQtyBoxes, safePerBox);
          const nextUnits = roundUnits(prevUnits + (lotAddedUnits.get(lid) ?? 0));
          tx.update(lotSnaps[i].ref, {
            remainingQtyUnits: nextUnits,
            remainingQtyBoxes: roundUnitsToBoxes(nextUnits, safePerBox),
            updatedAt: now,
          });
        });

        tx.update(exitRef, {
          status: 'Estornada',
          reversalReason: reason,
          reversedBy: req.user!.name,
          reversedAt: now,
        });

        if (balSnap.exists) {
          const b = balSnap.data() as {
            totalEntries?: number;
            totalExits?: number;
            totalEntriesUnits?: number;
            totalExitsUnits?: number;
          };
          const totalEntriesUnits = getDocUnits(b.totalEntriesUnits, b.totalEntries, safePerBox);
          const prevExitsUnits = getDocUnits(b.totalExitsUnits, b.totalExits, safePerBox);
          const totalExitsUnits = roundUnits(prevExitsUnits - convertedUnits);
          const currentBalanceUnits = roundUnits(totalEntriesUnits - totalExitsUnits);
          tx.update(balRef, {
            totalEntriesUnits,
            totalExitsUnits,
            currentBalanceUnits,
            totalEntries: roundUnitsToBoxes(totalEntriesUnits, safePerBox),
            totalExits: roundUnitsToBoxes(totalExitsUnits, safePerBox),
            currentBalance: roundUnitsToBoxes(currentBalanceUnits, safePerBox),
            updatedAt: now,
          });
        }

        if (posRef && posSnap && posSnap.exists && posLotsSnap && posExitsSnap) {
          const posData = posSnap.data() as { status?: string; statusNote?: string };
          let totalLotBoxes = 0;
          let totalLotUnits = 0;
          for (const d of posLotsSnap.docs) {
            const ld = d.data();
            const addedUnits = lotAddedUnits.get(d.id) ?? 0;
            const prevUnits = Number(ld.remainingQtyUnits ?? Number(ld.remainingQtyBoxes ?? 0) * safePerBox);
            totalLotUnits += prevUnits + addedUnits;
            totalLotBoxes += Number(ld.remainingQtyBoxes ?? 0) + roundUnitsToBoxes(addedUnits, safePerBox);
          }
          const hasDeficit = posExitsSnap.docs.some(
            (ed) => ed.id !== id && ed.data().status === 'Confirmada' && Boolean(ed.data().negativeAuthorized)
          );
          const nextStatus = computeNextPositionStatus({
            currentStatus: String(posData.status ?? 'Livre'),
            statusNote: String(posData.statusNote ?? ''),
            totalLotBoxes,
            totalLotUnits,
            hasNegativeDeficitExit: hasDeficit,
          });
          tx.update(posRef, { status: nextStatus, updatedAt: now });
        }

        if (xmlImportId && xmlExitsSnap) {
          const remainingActive = xmlExitsSnap.docs.filter(
            (d) => d.id !== id && d.data().status === 'Confirmada'
          ).length;
          if (remainingActive === 0) {
            tx.update(db.collection(COLLECTIONS.xmlImports).doc(xmlImportId), { status: 'Estornada' });
            if (xmlImportedInvSnap) {
              for (const invDoc of xmlImportedInvSnap.docs) {
                tx.update(invDoc.ref, { status: 'Estornada' });
              }
            }
          }
        }

        const auditDoc = buildAuditLogDoc({
          userId: req.user!.id,
          userName: req.user!.name,
          operationType: 'ESTORNO_SAIDA',
          entityType: 'exit',
          entityId: id,
          productName: String(exitRow.productNameSnapshot ?? ''),
          originalQty: Number(exitRow.originalQty ?? 0),
          unitUsed: String(exitRow.unitUsed ?? ''),
          convertedQty,
          positionCode,
          invoiceNumber: String(exitRow.invoiceNumber ?? ''),
          details: `Estorno realizado. Justificativa: ${reason}`,
        });
        tx.set(db.collection(COLLECTIONS.auditLogs).doc(auditDoc.id), auditDoc);
      });

      res.json({ ok: true });
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Erro ao estornar saída.';
      if (msg.startsWith('NOT_FOUND:')) res.status(404).json({ error: msg.slice(10) });
      else if (msg.startsWith('BAD_REQ:')) res.status(400).json({ error: msg.slice(8) });
      else throw err;
    }
  })
);

movementRouter.put(
  '/exits/:id',
  requireAuth,
  requireRole(['admin']),
  asyncHandler(async (req: AuthedRequest, res: Response) => {
    const id = String(req.params.id);
    const mode: 'adjust' | 'full' = req.body?.mode === 'full' ? 'full' : 'adjust';
    const originalQty = Number(req.body?.originalQty);
    const unitUsed = String(req.body?.unitUsed ?? '').trim().toUpperCase();
    const reason = String(req.body?.reason ?? '').trim();

    if (!Number.isFinite(originalQty) || originalQty <= 0) {
      res.status(400).json({ error: 'Quantidade retirada deve ser maior que zero.' });
      return;
    }
    if (!unitUsed) {
      res.status(400).json({ error: 'Informe a unidade de medida.' });
      return;
    }

    const hasExitDate = req.body?.exitDate !== undefined;
    const exitDateInput = hasExitDate ? String(req.body.exitDate ?? '').trim() : '';
    if (hasExitDate && !/^\d{4}-\d{2}-\d{2}$/.test(exitDateInput)) {
      res.status(400).json({ error: 'Data da saída inválida (use o formato AAAA-MM-DD).' });
      return;
    }

    const hasExpiryDate = req.body?.expiryDate !== undefined;
    const expiryDateInput = hasExpiryDate ? String(req.body.expiryDate ?? '').trim() : '';
    if (hasExpiryDate && expiryDateInput && !/^\d{4}-\d{2}-\d{2}$/.test(expiryDateInput)) {
      res.status(400).json({ error: 'Data de validade inválida (use o formato AAAA-MM-DD).' });
      return;
    }

    const hasManufactureDate = req.body?.manufactureDate !== undefined;
    const manufactureDateInput = hasManufactureDate ? String(req.body.manufactureDate ?? '').trim() : '';
    if (hasManufactureDate && manufactureDateInput && !/^\d{4}-\d{2}-\d{2}$/.test(manufactureDateInput)) {
      res.status(400).json({ error: 'Data de fabricação inválida (use o formato AAAA-MM-DD).' });
      return;
    }

    const typesSnap = await db.collection(COLLECTIONS.movementTypes).where('direction', '==', 'exit').get();
    const exitTypesMap = new Map<string, StockPool>();
    for (const d of typesSnap.docs) {
      const t = d.data() as { name: string; stockPool?: string; active?: boolean };
      if (t.active === false) continue;
      exitTypesMap.set(String(t.name).trim().toLowerCase(), normalizeStockPool(t.stockPool));
    }

    try {
      const updatedSummary = await db.runTransaction(async (tx) => {
        const exitRef = db.collection(COLLECTIONS.exits).doc(id);
        const exitSnap = await tx.get(exitRef);
        if (!exitSnap.exists) throw new Error('NOT_FOUND:Saída não encontrada.');
        const exitRow = exitSnap.data() as Record<string, unknown>;
        if(exitRow.inventoryAbsolute)throw new Error('BAD_REQ:Para corrigir um ajuste de inventário, faça uma nova contagem no menu INVENTÁRIO.');
        if (exitRow.status === 'Estornada') {
          throw new Error('BAD_REQ:Não é possível editar uma saída já estornada.');
        }

        const oldProductId = String(exitRow.productId ?? '');
        const oldStockPool = normalizeStockPool(exitRow.stockPool);
        const oldPositionCode = normalizePos(String(exitRow.positionCode ?? ''));
        const oldExitDate = String(exitRow.exitDate ?? '');
        const oldExitCodeSnapshot = String(exitRow.exitCodeSnapshot ?? '');
        const oldEanSnapshot = String(exitRow.eanSnapshot ?? '');
        const oldProductNameSnapshot = String(exitRow.productNameSnapshot ?? '');
        const oldOriginalQty = Number(exitRow.originalQty ?? 0);
        const oldUnitUsed = String(exitRow.unitUsed ?? '');
        const oldConvertedQty = Number(exitRow.convertedQty ?? 0);
        const oldFactor = Number(exitRow.conversionFactor ?? 1);
        const oldExitType = String(exitRow.exitType ?? '');
        const oldInvoiceNumber = String(exitRow.invoiceNumber ?? '');
        const oldLotNumber = String(exitRow.lotNumber ?? '');
        const oldManufactureDate = String(exitRow.manufactureDate ?? '');
        const oldExpiryDate = String(exitRow.expiryDate ?? '');
        const oldNotes = String(exitRow.notes ?? '');
        const oldNegativeAuthorized = Boolean(exitRow.negativeAuthorized);

        const oldAllocations = (
          Array.isArray(exitRow.lotAllocations)
            ? exitRow.lotAllocations
            : typeof exitRow.lotAllocations === 'string'
            ? JSON.parse(exitRow.lotAllocations || '[]')
            : []
        ) as Array<{
          lotId: string | null;
          lotNumber?: string;
          positionCode?: string;
          expiryDate?: string;
          qtyBoxes: number;
          qtyUnits?: number;
          entryType?: string;
          isDeficit?: boolean;
        }>;

        const newProductId =
          req.body?.productId !== undefined && String(req.body.productId).trim()
            ? String(req.body.productId).trim()
            : oldProductId;
        const newExitType =
          req.body?.exitType !== undefined ? String(req.body.exitType ?? '').trim() : oldExitType;
        if (!newExitType) {
          throw new Error('BAD_REQ:Tipo de saída obrigatório.');
        }

        let newStockPool: StockPool = oldStockPool;
        if (req.body?.stockPool !== undefined && String(req.body.stockPool).trim() !== '') {
          const poolRes = resolveExitStockPool(req.body.stockPool, newExitType, exitTypesMap);
          if (poolRes.error || !poolRes.stockPool) {
            throw new Error(`BAD_REQ:${poolRes.error || 'Estoque de origem inválido.'}`);
          }
          newStockPool = poolRes.stockPool;
        }

        const newPositionCode =
          req.body?.positionCode !== undefined
            ? normalizePos(String(req.body.positionCode ?? ''))
            : oldPositionCode;

        const oldLotIds = Array.from(
          new Set(oldAllocations.map((a) => a.lotId).filter((x): x is string => Boolean(x)))
        );
        const uniqueProductIds = Array.from(new Set([oldProductId, newProductId].filter(Boolean)));
        const oldBalKey = `${oldProductId}__${oldStockPool}`;
        const newBalKey = `${newProductId}__${newStockPool}`;
        const uniqueBalKeys = Array.from(new Set([oldBalKey, newBalKey]));
        const allocPositions = oldAllocations
          .map((a) => normalizePos(String(a.positionCode ?? '')))
          .filter(Boolean);
        const uniquePositions = Array.from(
          new Set([oldPositionCode, newPositionCode, ...allocPositions].filter(Boolean))
        );

        // READ PHASE (all reads before any writes)
        const [prodSnaps, balSnaps, posSnaps, posLotsSnaps, posExitsSnaps, extraLotSnaps, prodLotsSnaps] =
          await Promise.all([
            Promise.all(uniqueProductIds.map((pid) => tx.get(db.collection(COLLECTIONS.products).doc(pid)))),
            Promise.all(uniqueBalKeys.map((k) => tx.get(db.collection(COLLECTIONS.stockBalances).doc(k)))),
            Promise.all(uniquePositions.map((p) => tx.get(db.collection(COLLECTIONS.warehousePositions).doc(p)))),
            Promise.all(
              uniquePositions.map((p) => tx.get(db.collection(COLLECTIONS.stockLots).where('positionCode', '==', p)))
            ),
            Promise.all(
              uniquePositions.map((p) => tx.get(db.collection(COLLECTIONS.exits).where('positionCode', '==', p)))
            ),
            Promise.all(oldLotIds.map((lid) => tx.get(db.collection(COLLECTIONS.stockLots).doc(lid)))),
            Promise.all(
              uniqueProductIds.map((pid) => tx.get(db.collection(COLLECTIONS.stockLots).where('productId', '==', pid)))
            ),
          ]);

        const prodDataById = new Map<string, Record<string, unknown>>();
        uniqueProductIds.forEach((pid, i) => {
          if (prodSnaps[i].exists) {
            prodDataById.set(pid, prodSnaps[i].data() as Record<string, unknown>);
          }
        });

        const oldProdData = prodDataById.get(oldProductId) ?? null;
        const newProdData = prodDataById.get(newProductId) ?? null;
        if (!newProdData) {
          throw new Error('BAD_REQ:Produto selecionado não encontrado no cadastro.');
        }

        const posSnapByCode = new Map<string, Store.DocumentSnapshot>();
        uniquePositions.forEach((pos, i) => posSnapByCode.set(pos, posSnaps[i]));

        const oldQtyPerBox = Number(oldProdData?.qtyPerBox ?? (oldFactor > 0 ? oldFactor : 1));
        const safeOldQtyPerBox = Number.isFinite(oldQtyPerBox) && oldQtyPerBox > 0 ? oldQtyPerBox : 1;

        const newStockUnit = String(newProdData.stockUnit ?? 'CX').trim().toUpperCase() || 'CX';
        const newQtyPerBox = Number(newProdData.qtyPerBox ?? 1);
        if (!Number.isFinite(newQtyPerBox) || newQtyPerBox <= 0) {
          throw new Error('BAD_REQ:Fator de conversão do produto inválido.');
        }

        const { conversionFactor, convertedUnits: newConvertedUnits, convertedQty: newConvertedQty } =
          computeMovementUnitsAndBoxes(originalQty, unitUsed, newStockUnit, newQtyPerBox);
        if (!Number.isFinite(newConvertedUnits) || newConvertedUnits <= 0) {
          throw new Error('BAD_REQ:Quantidade convertida inválida.');
        }

        const oldConvertedUnits = getDocUnits(exitRow.convertedUnits, oldConvertedQty, safeOldQtyPerBox);
        const productChanged = newProductId !== oldProductId;

        interface LotState {
          id: string;
          ref: Store.DocumentReference;
          productId: string;
          positionCode: string;
          stockPool: StockPool;
          entryType: string;
          lotNumber: string;
          expiryDate: string;
          createdAt: string;
          qtyPerBox: number;
          remainingQtyBoxes: number;
          remainingQtyUnits: number;
          dirty: boolean;
        }

        const lotsById = new Map<string, LotState>();
        const allLotDocs = [
          ...prodLotsSnaps.flatMap((snap) => snap.docs),
          ...posLotsSnaps.flatMap((snap) => snap.docs),
          ...extraLotSnaps.filter((d) => d.exists),
        ];

        for (const d of allLotDocs) {
          const l = d.data() as Record<string, unknown>;
          const lotId = String(l.id ?? d.id);
          if (!lotsById.has(lotId)) {
            const pid = String(l.productId ?? '');
            const lotQpb =
              pid === newProductId ? newQtyPerBox : pid === oldProductId ? safeOldQtyPerBox : 1;
            const remUnits =
              l.remainingQtyUnits !== undefined
                ? roundUnits(Number(l.remainingQtyUnits))
                : getDocUnits(l.remainingQtyUnits, l.remainingQtyBoxes, lotQpb);
            const remBoxes =
              pid === newProductId || pid === oldProductId
                ? l.remainingQtyUnits !== undefined
                  ? roundUnitsToBoxes(remUnits, lotQpb)
                  : roundBoxes(Number(l.remainingQtyBoxes ?? 0))
                : roundBoxes(Number(l.remainingQtyBoxes ?? 0));
            lotsById.set(lotId, {
              id: lotId,
              ref: d.ref,
              productId: pid,
              positionCode: normalizePos(String(l.positionCode ?? '')),
              stockPool: normalizeStockPool(l.stockPool),
              entryType: String(l.entryType ?? ''),
              lotNumber: String(l.lotNumber ?? ''),
              expiryDate: String(l.expiryDate ?? ''),
              createdAt: String(l.createdAt ?? ''),
              qtyPerBox: lotQpb,
              remainingQtyUnits: remUnits,
              remainingQtyBoxes: remBoxes,
              dirty: false,
            });
          }
        }

        // 1. Restore previous exit allocations back onto their original lots in memory
        for (const alloc of oldAllocations) {
          if (!alloc.lotId) continue;
          const lot = lotsById.get(alloc.lotId);
          if (lot) {
            const allocUnits = getDocUnits(alloc.qtyUnits, alloc.qtyBoxes, safeOldQtyPerBox);
            lot.remainingQtyUnits = roundUnits(lot.remainingQtyUnits + allocUnits);
            lot.remainingQtyBoxes = roundUnitsToBoxes(lot.remainingQtyUnits, lot.qtyPerBox);
            lot.dirty = true;
          }
        }

        const requestedExpiry = hasExpiryDate ? expiryDateInput : oldExpiryDate;
        const requestedLotNumber =
          req.body?.lotNumber !== undefined ? String(req.body.lotNumber ?? '').trim() : oldLotNumber;

        // 2. Select candidate lots for the NEW exit in FEFO order strictly within newStockPool
        let candidateLots = sortLotsFEFO(
          Array.from(lotsById.values()).filter(
            (l) =>
              l.productId === newProductId &&
              (!newPositionCode || l.positionCode === newPositionCode) &&
              l.stockPool === newStockPool &&
              l.remainingQtyUnits > UNITS_EPSILON
          )
        );

        if (!newPositionCode) {
          const withoutPallet = candidateLots.filter((l) => !l.positionCode);
          const withPallet = candidateLots.filter((l) => Boolean(l.positionCode));
          candidateLots = [...withoutPallet, ...withPallet];
        }

        if (requestedLotNumber || requestedExpiry) {
          const normLot = requestedLotNumber.toLowerCase();
          const tierScore = (l: LotState): number => {
            const lotMatch = Boolean(normLot && l.lotNumber.trim().toLowerCase() === normLot);
            const expMatch = Boolean(requestedExpiry && l.expiryDate === requestedExpiry);
            if (lotMatch && expMatch) return 0;
            if (lotMatch) return 1;
            if (expMatch) return 2;
            return 3;
          };
          candidateLots = [...candidateLots].sort((a, b) => tierScore(a) - tierScore(b));
        }

        const newProductNameSnapshot =
          req.body?.description !== undefined && String(req.body.description ?? '').trim()
            ? String(req.body.description ?? '').trim().toUpperCase()
            : productChanged
            ? String(newProdData.name ?? '').trim().toUpperCase()
            : oldProductNameSnapshot;

        const availableUnitsInPos = roundUnits(candidateLots.reduce((sum, l) => sum + l.remainingQtyUnits, 0));
        const availableBoxesInPos = roundUnitsToBoxes(availableUnitsInPos, newQtyPerBox);

        const allowDeficit = mode === 'adjust' && oldNegativeAuthorized;
        if (availableUnitsInPos < newConvertedUnits - UNITS_EPSILON && !allowDeficit) {
          throw new Error(
            `BAD_REQ:Saldo insuficiente${newPositionCode ? ` no Palete ${newPositionCode}` : ' no estoque'} (${getStockPoolLabel(
              newStockPool
            )}) para "${newProductNameSnapshot}". Disponível: ${availableBoxesInPos} ${newStockUnit} (${availableUnitsInPos} UN), solicitado: ${newConvertedQty} ${newStockUnit} (${newConvertedUnits} UN).`
          );
        }

        // 3. Allocate newConvertedUnits across candidateLots in FEFO order
        let remainingUnitsToTake = newConvertedUnits;
        const newAllocations: Array<{
          lotId: string | null;
          lotNumber?: string;
          positionCode: string;
          expiryDate: string;
          qtyBoxes: number;
          qtyUnits: number;
          entryType?: string;
          isDeficit?: boolean;
        }> = [];

        for (const lot of candidateLots) {
          if (remainingUnitsToTake <= UNITS_EPSILON) break;
          const takeUnits = roundUnits(Math.min(lot.remainingQtyUnits, remainingUnitsToTake));
          const nextRemUnits = roundUnits(lot.remainingQtyUnits - takeUnits);
          lot.remainingQtyUnits = nextRemUnits <= UNITS_EPSILON ? 0 : nextRemUnits;
          lot.remainingQtyBoxes = roundUnitsToBoxes(lot.remainingQtyUnits, lot.qtyPerBox);
          lot.dirty = true;
          newAllocations.push({
            lotId: lot.id,
            ...(lot.lotNumber ? { lotNumber: lot.lotNumber } : {}),
            positionCode: lot.positionCode,
            expiryDate: lot.expiryDate,
            qtyBoxes: roundUnitsToBoxes(takeUnits, newQtyPerBox),
            qtyUnits: takeUnits,
            ...(lot.entryType ? { entryType: lot.entryType } : {}),
          });
          remainingUnitsToTake = roundUnits(remainingUnitsToTake - takeUnits);
        }

        let nextNegativeAuthorized = false;
        if (remainingUnitsToTake > UNITS_EPSILON && allowDeficit) {
          nextNegativeAuthorized = true;
          newAllocations.push({
            lotId: null,
            positionCode: newPositionCode,
            expiryDate: requestedExpiry,
            qtyBoxes: roundUnitsToBoxes(remainingUnitsToTake, newQtyPerBox),
            qtyUnits: remainingUnitsToTake,
            isDeficit: true,
          });
        }

        const expiryChangedExplicitly = mode === 'full' && hasExpiryDate && expiryDateInput !== oldExpiryDate;
        const finalExpiryDate = expiryChangedExplicitly
          ? expiryDateInput
          : newAllocations.find((a) => a.expiryDate)?.expiryDate || requestedExpiry || '';

        const lotChangedExplicitly =
          mode === 'full' && req.body?.lotNumber !== undefined && requestedLotNumber !== oldLotNumber;
        const finalLotNumber = lotChangedExplicitly
          ? requestedLotNumber
          : newAllocations.find((a) => a.lotNumber)?.lotNumber || requestedLotNumber || '';

        const newExitDate = hasExitDate ? exitDateInput : oldExitDate;
        const newExitCodeSnapshot =
          req.body?.exitCode !== undefined
            ? String(req.body.exitCode ?? '').trim()
            : productChanged
            ? String(newProdData.exitCode ?? '')
            : oldExitCodeSnapshot;
        const newEanSnapshot =
          req.body?.ean !== undefined
            ? String(req.body.ean ?? '').trim()
            : productChanged
            ? String(newProdData.ean ?? '')
            : oldEanSnapshot;
        const newInvoiceNumber =
          req.body?.invoiceNumber !== undefined ? String(req.body.invoiceNumber ?? '').trim() : oldInvoiceNumber;
        const newManufactureDate = hasManufactureDate ? manufactureDateInput : oldManufactureDate;
        const newNotes = req.body?.notes !== undefined ? String(req.body.notes ?? '').trim() : oldNotes;

        // 4. Prepare updated balances (undo old exit, apply new exit)
        const balStateByKey = new Map<
          string,
          {
            productId: string;
            stockPool: StockPool;
            qtyPerBox: number;
            totalEntriesUnits: number;
            totalExitsUnits: number;
            currentBalanceUnits: number;
          }
        >();
        uniqueBalKeys.forEach((k, i) => {
          const [pid, poolStr] = k.split('__');
          const pool = normalizeStockPool(poolStr);
          const qpb = pid === newProductId ? newQtyPerBox : safeOldQtyPerBox;
          const b = balSnaps[i].exists
            ? (balSnaps[i].data() as {
                totalEntries?: number;
                totalExits?: number;
                currentBalance?: number;
                totalEntriesUnits?: number;
                totalExitsUnits?: number;
                currentBalanceUnits?: number;
              })
            : { totalEntries: 0, totalExits: 0, totalEntriesUnits: 0, totalExitsUnits: 0 };
          const totalEntriesUnits = getDocUnits(b.totalEntriesUnits, b.totalEntries, qpb);
          const totalExitsUnits = getDocUnits(b.totalExitsUnits, b.totalExits, qpb);
          const currentBalanceUnits =
            b.currentBalanceUnits !== undefined
              ? roundUnits(Number(b.currentBalanceUnits))
              : roundUnits(totalEntriesUnits - totalExitsUnits);
          balStateByKey.set(k, {
            productId: pid,
            stockPool: pool,
            qtyPerBox: qpb,
            totalEntriesUnits,
            totalExitsUnits,
            currentBalanceUnits,
          });
        });

        if (oldBalKey === newBalKey) {
          const bal = balStateByKey.get(oldBalKey)!;
          const deltaUnits = roundUnits(newConvertedUnits - oldConvertedUnits);
          bal.totalExitsUnits = roundUnits(bal.totalExitsUnits + deltaUnits);
          bal.currentBalanceUnits = roundUnits(bal.totalEntriesUnits - bal.totalExitsUnits);
        } else {
          const oldBal = balStateByKey.get(oldBalKey)!;
          oldBal.totalExitsUnits = roundUnits(oldBal.totalExitsUnits - oldConvertedUnits);
          oldBal.currentBalanceUnits = roundUnits(oldBal.totalEntriesUnits - oldBal.totalExitsUnits);

          const newBal = balStateByKey.get(newBalKey)!;
          newBal.totalExitsUnits = roundUnits(newBal.totalExitsUnits + newConvertedUnits);
          newBal.currentBalanceUnits = roundUnits(newBal.totalEntriesUnits - newBal.totalExitsUnits);
        }

        const now = new Date().toISOString();

        const beforeSnapshot: Record<string, unknown> = {
          exitDate: oldExitDate,
          productId: oldProductId,
          exitCodeSnapshot: oldExitCodeSnapshot,
          eanSnapshot: oldEanSnapshot,
          productNameSnapshot: oldProductNameSnapshot,
          originalQty: oldOriginalQty,
          unitUsed: oldUnitUsed,
          conversionFactor: oldFactor,
          convertedQty: oldConvertedQty,
          convertedUnits: oldConvertedUnits,
          exitType: oldExitType,
          stockPool: oldStockPool,
          stockPoolLabel: getStockPoolLabel(oldStockPool),
          positionCode: oldPositionCode,
          invoiceNumber: oldInvoiceNumber,
          lotNumber: oldLotNumber,
          manufactureDate: oldManufactureDate,
          expiryDate: oldExpiryDate,
          notes: oldNotes,
        };

        const afterSnapshot: Record<string, unknown> = {
          exitDate: newExitDate,
          productId: newProductId,
          exitCodeSnapshot: newExitCodeSnapshot,
          eanSnapshot: newEanSnapshot,
          productNameSnapshot: newProductNameSnapshot,
          originalQty,
          unitUsed,
          conversionFactor,
          convertedQty: newConvertedQty,
          convertedUnits: newConvertedUnits,
          exitType: newExitType,
          stockPool: newStockPool,
          stockPoolLabel: getStockPoolLabel(newStockPool),
          positionCode: newPositionCode,
          invoiceNumber: newInvoiceNumber,
          lotNumber: finalLotNumber,
          manufactureDate: newManufactureDate,
          expiryDate: finalExpiryDate,
          notes: newNotes,
        };

        const prevEditHistory = Array.isArray(exitRow.editHistory) ? exitRow.editHistory : [];
        const nextEditHistory = [
          ...prevEditHistory.slice(-19),
          {
            editedAt: now,
            editedBy: req.user!.name,
            editedById: req.user!.id,
            mode,
            reason,
            before: beforeSnapshot,
            after: afterSnapshot,
          },
        ];
        const nextEditCount = (Number(exitRow.editCount ?? 0) || 0) + 1;

        // WRITE PHASE
        for (const lot of lotsById.values()) {
          if (lot.dirty) {
            tx.update(lot.ref, {
              remainingQtyBoxes: lot.remainingQtyBoxes,
              remainingQtyUnits: lot.remainingQtyUnits,
              updatedAt: now,
            });
          }
        }

        tx.update(exitRef, {
          exitDate: newExitDate,
          productId: newProductId,
          exitCodeSnapshot: newExitCodeSnapshot,
          eanSnapshot: newEanSnapshot,
          productNameSnapshot: newProductNameSnapshot,
          originalQty,
          unitUsed,
          conversionFactor,
          convertedQty: newConvertedQty,
          convertedUnits: newConvertedUnits,
          lotNumber: finalLotNumber,
          manufactureDate: newManufactureDate,
          expiryDate: finalExpiryDate,
          lotAllocations: newAllocations,
          exitType: newExitType,
          stockPool: newStockPool,
          positionCode: newPositionCode,
          invoiceNumber: newInvoiceNumber,
          notes: newNotes,
          negativeAuthorized: nextNegativeAuthorized,
          isEdited: true,
          editedAt: now,
          editedBy: req.user!.name,
          editedById: req.user!.id,
          editCount: nextEditCount,
          lastEditReason: reason,
          editHistory: nextEditHistory,
          updatedAt: now,
        });

        for (const [balKey, bal] of balStateByKey.entries()) {
          tx.set(db.collection(COLLECTIONS.stockBalances).doc(balKey), {
            productId: bal.productId,
            stockPool: bal.stockPool,
            totalEntriesUnits: bal.totalEntriesUnits,
            totalExitsUnits: bal.totalExitsUnits,
            currentBalanceUnits: bal.currentBalanceUnits,
            totalEntries: roundUnitsToBoxes(bal.totalEntriesUnits, bal.qtyPerBox),
            totalExits: roundUnitsToBoxes(bal.totalExitsUnits, bal.qtyPerBox),
            currentBalance: roundUnitsToBoxes(bal.currentBalanceUnits, bal.qtyPerBox),
            updatedAt: now,
          });
        }

        uniquePositions.forEach((pos, idx) => {
          const pSnap = posSnaps[idx];
          if (!pSnap.exists) return;
          const posData = pSnap.data() as { status?: string; statusNote?: string };
          let totalLotBoxes = 0;
          let totalLotUnits = 0;
          for (const l of lotsById.values()) {
            if (l.positionCode === pos) {
              totalLotBoxes += l.remainingQtyBoxes;
              totalLotUnits += l.remainingQtyUnits;
            }
          }
          const hasOtherDeficit = posExitsSnaps[idx].docs.some(
            (ed) => ed.id !== id && ed.data().status === 'Confirmada' && Boolean(ed.data().negativeAuthorized)
          );
          const hasSelfDeficit = pos === newPositionCode && nextNegativeAuthorized;
          const nextStatus = computeNextPositionStatus({
            currentStatus: String(posData.status ?? 'Livre'),
            statusNote: String(posData.statusNote ?? ''),
            totalLotBoxes,
            totalLotUnits,
            hasNegativeDeficitExit: hasOtherDeficit || hasSelfDeficit,
          });
          tx.update(pSnap.ref, { status: nextStatus, updatedAt: now });
        });

        const diffText = buildEditDiffSummary(beforeSnapshot, afterSnapshot, [
          { key: 'exitDate', label: 'Data' },
          { key: 'productNameSnapshot', label: 'Produto' },
          { key: 'exitCodeSnapshot', label: 'Cód. Saída' },
          { key: 'eanSnapshot', label: 'EAN' },
          { key: 'originalQty', label: 'Qtd' },
          { key: 'unitUsed', label: 'Unid' },
          { key: 'convertedUnits', label: 'Total UN' },
          { key: 'exitType', label: 'Tipo' },
          { key: 'stockPoolLabel', label: 'Estoque' },
          { key: 'positionCode', label: 'Palete' },
          { key: 'invoiceNumber', label: 'NF' },
          { key: 'lotNumber', label: 'Lote' },
          { key: 'expiryDate', label: 'Validade' },
          { key: 'manufactureDate', label: 'Fabricação' },
          { key: 'notes', label: 'Obs' },
        ]);

        const auditDoc = buildAuditLogDoc({
          userId: req.user!.id,
          userName: req.user!.name,
          operationType: mode === 'full' ? 'EDICAO_COMPLETA_SAIDA' : 'EDICAO_SAIDA',
          entityType: 'exit',
          entityId: id,
          productName: newProductNameSnapshot,
          originalQty,
          unitUsed,
          convertedQty: newConvertedQty,
          positionCode: newPositionCode,
          invoiceNumber: newInvoiceNumber,
          details: `${mode === 'full' ? 'Edição completa' : 'Ajuste'}: ${diffText}.${reason ? ` Motivo: ${reason}` : ''}`,
          beforeData: beforeSnapshot,
          afterData: afterSnapshot,
        });
        tx.set(db.collection(COLLECTIONS.auditLogs).doc(auditDoc.id), auditDoc);

        return {
          id,
          ...afterSnapshot,
          lotAllocations: newAllocations,
          isEdited: true,
          editedAt: now,
          editedBy: req.user!.name,
          editCount: nextEditCount,
        };
      });

      res.json({ ok: true, exit: updatedSummary });
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Erro ao editar saída.';
      if (msg.startsWith('NOT_FOUND:')) res.status(404).json({ error: msg.slice(10) });
      else if (msg.startsWith('BAD_REQ:')) res.status(400).json({ error: msg.slice(8) });
      else throw err;
    }
  })
);
