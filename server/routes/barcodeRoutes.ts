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
  type ProductLookupRow,
  type StockPool,
  asyncHandler,
  requireAuth,
  requireRole,
  loadProductLookupIndices,
  normalizeStockPool,
  getStockPoolLabel,
  resolveEntryStockPool,
  resolveExitStockPool,
  sortLotsFEFO,
} from '../helpers.ts';
import { normalizeNfeGtin } from '../nfeParser.ts';
import { insertProductsBatchFirestore } from './productRoutes.ts';

export const barcodeRouter = express.Router();

function findProductByScannedEanFromIndex(
  eanRaw: string,
  byId: Map<string, ProductLookupRow>
): ProductLookupRow | null {
  const clean = eanRaw.trim();
  if (!clean) return null;

  const allProds = Array.from(byId.values());
  const cleanUpper = clean.toUpperCase();
  const exactMatches = allProds.filter((p) => p.ean.trim().toUpperCase() === cleanUpper);
  if (exactMatches.length === 1) return exactMatches[0];
  if (exactMatches.length > 1) return null;

  const normScanned = normalizeNfeGtin(clean);
  if (normScanned) {
    const normMatches = allProds.filter((p) => {
      const pEan = p.ean ? normalizeNfeGtin(p.ean) : '';
      return Boolean(pEan && pEan === normScanned);
    });
    if (normMatches.length === 1) return normMatches[0];
  }

  return null;
}

function mapBarcodeSessionDoc(r: Record<string, unknown>) {
  return {
    id: String(r.id),
    direction: String(r.direction) as 'entry' | 'exit',
    status: String(r.status) as 'Aberta' | 'Confirmada' | 'Parcial' | 'Cancelada',
    defaultMovementType: String(r.defaultMovementType ?? ''),
    defaultPositionCode: String(r.defaultPositionCode ?? ''),
    notes: String(r.notes ?? ''),
    totalScans: Number(r.totalScans ?? 0),
    confirmedScans: Number(r.confirmedScans ?? 0),
    pendingScans: Number(r.pendingScans ?? 0),
    userId: String(r.userId ?? ''),
    userName: String(r.userName ?? ''),
    createdAt: String(r.createdAt ?? ''),
    confirmedAt: String(r.confirmedAt ?? ''),
  };
}

function mapBarcodeSessionItemDoc(r: Record<string, unknown>) {
  return {
    id: String(r.id),
    sessionId: String(r.sessionId),
    clientRequestId: String(r.clientRequestId),
    scanOrder: Number(r.scanOrder),
    scannedEan: String(r.scannedEan ?? ''),
    productId: String(r.productId ?? ''),
    productCodeSnapshot: String(r.productCodeSnapshot ?? ''),
    descriptionSnapshot: String(r.descriptionSnapshot ?? ''),
    isRegistered: Boolean(r.isRegistered),
    originalQty: Number(r.originalQty),
    unitUsed: String(r.unitUsed),
    conversionFactor: Number(r.conversionFactor),
    convertedQty: Number(r.convertedQty),
    convertedUnits: r.convertedUnits !== undefined ? Number(r.convertedUnits) : undefined,
    positionCode: String(r.positionCode),
    movementType: String(r.movementType),
    stockPool: normalizeStockPool(r.stockPool),
    expiryDate: String(r.expiryDate ?? ''),
    lotNumber: String(r.lotNumber ?? ''),
    status: String(r.status) as 'Pendente' | 'Confirmada' | 'Erro',
    movementId: String(r.movementId ?? ''),
    errorMessage: String(r.errorMessage ?? ''),
    userId: String(r.userId ?? ''),
    userName: String(r.userName ?? ''),
    scannedAt: String(r.scannedAt ?? ''),
  };
}

barcodeRouter.get(
  '/barcode/lookup',
  requireAuth,
  asyncHandler(async (req: AuthedRequest, res: Response) => {
    const ean = String(req.query.ean ?? '').trim();
    if (!ean) {
      res.status(400).json({ error: 'Informe um código de barras (EAN) para consulta.' });
      return;
    }

    const { byId } = await loadProductLookupIndices();
    const product = findProductByScannedEanFromIndex(ean, byId);
    if (!product) {
      res.json({
        found: false,
        ean,
        message: 'PRODUTO NÃO CADASTRADO',
      });
      return;
    }

    const [lotsSnap, normalBalSnap, improperBalSnap, resaleBalSnap] = await Promise.all([
      db.collection(COLLECTIONS.stockLots).where('productId', '==', product.id).get(),
      db.collection(COLLECTIONS.stockBalances).doc(`${product.id}__normal`).get(),
      db.collection(COLLECTIONS.stockBalances).doc(`${product.id}__improper`).get(),
      db.collection(COLLECTIONS.stockBalances).doc(`${product.id}__resale`).get(),
    ]);

    const safePerBox = Number.isFinite(product.qtyPerBox) && product.qtyPerBox > 0 ? product.qtyPerBox : 1;

    const aggMap = new Map<
      string,
      {
        positionCode: string;
        stockPool: StockPool;
        qtyBoxes: number;
        qtyUnits: number;
        earliestExpiry: string;
      }
    >();

    for (const d of lotsSnap.docs) {
      const l = d.data() as Record<string, unknown>;
      const remUnits = getDocUnits(l.remainingQtyUnits, l.remainingQtyBoxes, safePerBox);
      if (remUnits <= UNITS_EPSILON) continue;
      const positionCode = String(l.positionCode ?? '');
      const stockPool = normalizeStockPool(l.stockPool);
      const expiryDate = String(l.expiryDate ?? '');
      const key = `${positionCode}::${stockPool}`;
      const existing = aggMap.get(key);
      if (existing) {
        existing.qtyUnits = roundUnits(existing.qtyUnits + remUnits);
        existing.qtyBoxes = roundUnitsToBoxes(existing.qtyUnits, safePerBox);
        if (expiryDate && (!existing.earliestExpiry || expiryDate < existing.earliestExpiry)) {
          existing.earliestExpiry = expiryDate;
        }
      } else {
        aggMap.set(key, {
          positionCode,
          stockPool,
          qtyUnits: remUnits,
          qtyBoxes: roundUnitsToBoxes(remUnits, safePerBox),
          earliestExpiry: expiryDate,
        });
      }
    }

    const balancesByPosition = Array.from(aggMap.values()).sort(
      (a, b) => a.positionCode.localeCompare(b.positionCode) || a.stockPool.localeCompare(b.stockPool)
    );

    const lotsUnitsByPool = (pool: StockPool) =>
      roundUnits(balancesByPosition.filter((b) => b.stockPool === pool).reduce((acc, b) => acc + b.qtyUnits, 0));

    const readPoolBalance = (snap: Store.DocumentSnapshot, pool: StockPool) => {
      if (snap.exists) {
        const b = snap.data() as { currentBalance?: number; currentBalanceUnits?: number };
        const units = getDocUnits(b.currentBalanceUnits, b.currentBalance, safePerBox);
        const boxes =
          b.currentBalanceUnits !== undefined
            ? roundUnitsToBoxes(units, safePerBox)
            : roundBoxes(Number(b.currentBalance ?? 0));
        return { units, boxes };
      }
      const units = lotsUnitsByPool(pool);
      return { units, boxes: roundUnitsToBoxes(units, safePerBox) };
    };

    const normalSummary = readPoolBalance(normalBalSnap, 'normal');
    const improperSummary = readPoolBalance(improperBalSnap, 'improper');
    const resaleSummary = readPoolBalance(resaleBalSnap, 'resale');

    res.json({
      found: true,
      ean,
      product,
      balancesByPosition,
      totalNormalBoxes: normalSummary.boxes,
      totalImproperBoxes: improperSummary.boxes,
      totalResaleBoxes: resaleSummary.boxes,
      totalNormalUnits: normalSummary.units,
      totalImproperUnits: improperSummary.units,
      totalResaleUnits: resaleSummary.units,
    });
  })
);

barcodeRouter.post(
  '/barcode/products',
  requireAuth,
  requireRole(['admin', 'operador']),
  asyncHandler(async (req: AuthedRequest, res: Response) => {
    const result = await insertProductsBatchFirestore([req.body ?? {}], req.user!);
    if (result.errors.length > 0) {
      res.status(400).json({ error: result.errors[0].message, errors: result.errors });
      return;
    }
    res.status(201).json({ product: result.created[0] });
  })
);

barcodeRouter.get(
  '/barcode/sessions',
  requireAuth,
  asyncHandler(async (req: AuthedRequest, res: Response) => {
    const dir = String(req.query.direction ?? '').trim();
    const snap = await db.collection(COLLECTIONS.barcodeSessions).orderBy('createdAt', 'desc').limit(100).get();
    let sessions = snap.docs.map((d) => mapBarcodeSessionDoc(d.data() as Record<string, unknown>));
    if (dir === 'entry' || dir === 'exit') {
      sessions = sessions.filter((s) => s.direction === dir);
    }
    res.json({ sessions: sessions.slice(0, 50) });
  })
);

barcodeRouter.get(
  '/barcode/sessions/:id',
  requireAuth,
  asyncHandler(async (req: AuthedRequest, res: Response) => {
    const id = String(req.params.id);
    const [sessionSnap, itemsSnap] = await Promise.all([
      db.collection(COLLECTIONS.barcodeSessions).doc(id).get(),
      db.collection(COLLECTIONS.barcodeSessionItems).where('sessionId', '==', id).get(),
    ]);
    if (!sessionSnap.exists) {
      res.status(404).json({ error: 'Sessão de leitura não encontrada.' });
      return;
    }
    const items = itemsSnap.docs
      .map((d) => mapBarcodeSessionItemDoc(d.data() as Record<string, unknown>))
      .sort((a, b) => a.scanOrder - b.scanOrder);

    res.json({
      session: mapBarcodeSessionDoc(sessionSnap.data() as Record<string, unknown>),
      items,
    });
  })
);

barcodeRouter.post(
  '/barcode/sessions/confirm',
  requireAuth,
  requireRole(['admin', 'operador']),
  asyncHandler(async (req: AuthedRequest, res: Response) => {
    const direction = req.body?.direction === 'exit' ? 'exit' : req.body?.direction === 'entry' ? 'entry' : null;
    if (!direction) {
      res.status(400).json({ error: 'Direção da operação inválida (use entry ou exit).' });
      return;
    }

    const rawItems = Array.isArray(req.body?.items) ? (req.body.items as Array<Record<string, unknown>>) : [];
    if (rawItems.length === 0) {
      res.status(400).json({ error: 'Nenhum item lido para confirmar.' });
      return;
    }

    const defaultMovementType = String(
      req.body?.defaultMovementType ?? (direction === 'entry' ? 'Compra' : 'Venda')
    ).trim();
    const defaultPositionCode = normalizePos(String(req.body?.defaultPositionCode ?? ''));
    const notes = String(req.body?.notes ?? '').trim();

    // Idempotency guard outside transaction
    const reqIds = rawItems.map((r) => String(r.clientRequestId ?? '').trim()).filter((x) => x.length > 0);
    if (reqIds.length > 0) {
      const existingSnap = await db
        .collection(COLLECTIONS.barcodeSessionItems)
        .where('clientRequestId', '==', reqIds[0])
        .limit(1)
        .get();
      if (!existingSnap.empty) {
        const existingSessionId = String(existingSnap.docs[0].data().sessionId);
        const [sSnap, iSnap] = await Promise.all([
          db.collection(COLLECTIONS.barcodeSessions).doc(existingSessionId).get(),
          db.collection(COLLECTIONS.barcodeSessionItems).where('sessionId', '==', existingSessionId).get(),
        ]);
        if (sSnap.exists) {
          const existingSet = new Set(iSnap.docs.map((d) => String(d.data().clientRequestId ?? '')));
          if (reqIds.every((id) => existingSet.has(id))) {
            const mappedItems = iSnap.docs
              .map((d) => mapBarcodeSessionItemDoc(d.data() as Record<string, unknown>))
              .sort((a, b) => a.scanOrder - b.scanOrder);
            res.status(200).json({
              ok: true,
              idempotent: true,
              session: mapBarcodeSessionDoc(sSnap.data() as Record<string, unknown>),
              items: mappedItems,
              confirmedCount: mappedItems.filter((i) => i.status === 'Confirmada').length,
              unregisteredCount: mappedItems.filter((i) => !i.isRegistered).length,
              movementIds: mappedItems.map((i) => i.movementId).filter(Boolean),
            });
            return;
          }
        }
      }
    }

    const [{ byId }, typesSnap] = await Promise.all([
      loadProductLookupIndices(),
      db.collection(COLLECTIONS.movementTypes).where('direction', '==', direction).get(),
    ]);

    const typesMap = new Map<string, StockPool>();
    for (const d of typesSnap.docs) {
      const t = d.data() as { name: string; stockPool?: string; active?: boolean };
      if (t.active === false) continue;
      typesMap.set(String(t.name).trim().toLowerCase(), normalizeStockPool(t.stockPool));
    }

    // Pre-validate items
    const validationErrors: Array<{ rowIndex: number; message: string }> = [];
    interface ParsedScanRow {
      idx: number;
      clientRequestId: string;
      scannedEan: string;
      manualDesc: string;
      originalQty: number;
      positionCode: string;
      movementType: string;
      expiryDate: string;
      lotNumber: string;
      scannedAt: string;
      product: ProductLookupRow | null;
      unitUsed: string;
      conversionFactor: number;
      convertedQty: number;
      convertedUnits: number;
      stockPool: StockPool;
    }
    const parsedRows: ParsedScanRow[] = [];
    const todayStr = new Date().toISOString().slice(0, 10);
    const now = new Date().toISOString();

    rawItems.forEach((raw, idx) => {
      const clientRequestId = String(raw.clientRequestId ?? '').trim() || crypto.randomUUID();
      const scannedEan = String(raw.scannedEan ?? raw.ean ?? '').trim();
      const manualDesc = String(raw.description ?? '').trim().toUpperCase();
      const originalQty = Number(raw.originalQty);
      const positionCode = normalizePos(String(raw.positionCode ?? '')) || defaultPositionCode;
      const movementType = String(raw.movementType ?? '').trim() || defaultMovementType;
      const expiryDate = String(raw.expiryDate ?? '').trim();
      const lotNumber = String(raw.lotNumber ?? '').trim();
      const scannedAt = String(raw.scannedAt ?? now);

      if (!Number.isFinite(originalQty) || originalQty <= 0) {
        validationErrors.push({
          rowIndex: idx,
          message: `Item #${idx + 1} (${scannedEan || manualDesc || 'sem código'}): quantidade deve ser maior que zero.`,
        });
        return;
      }

      const product = findProductByScannedEanFromIndex(scannedEan, byId);
      if (!product) {
        const unitUsed = String(raw.unitUsed ?? 'UN').trim().toUpperCase() || 'UN';
        parsedRows.push({
          idx,
          clientRequestId,
          scannedEan,
          manualDesc,
          originalQty,
          positionCode,
          movementType,
          expiryDate,
          lotNumber,
          scannedAt,
          product: null,
          unitUsed,
          conversionFactor: 1,
          convertedQty: originalQty,
          convertedUnits: originalQty,
          stockPool: 'normal',
        });
        return;
      }

      if (direction === 'entry' && product.status !== 'Ativo') {
        validationErrors.push({
          rowIndex: idx,
          message: `Item #${idx + 1}: o produto "${product.name}" está inativo.`,
        });
        return;
      }
      if (!movementType) {
        validationErrors.push({
          rowIndex: idx,
          message: `Item #${idx + 1} (${product.name}): tipo de movimentação obrigatório.`,
        });
        return;
      }
      if (expiryDate && !/^\d{4}-\d{2}-\d{2}$/.test(expiryDate)) {
        validationErrors.push({
          rowIndex: idx,
          message: `Item #${idx + 1} (${product.name}): data de vencimento inválida.`,
        });
        return;
      }

      const defaultUnit = direction === 'entry' ? product.entryUnit : product.stockUnit;
      const unitUsed = String(raw.unitUsed ?? defaultUnit).trim().toUpperCase() || defaultUnit.toUpperCase();
      if (!Number.isFinite(product.qtyPerBox) || product.qtyPerBox <= 0) {
        validationErrors.push({
          rowIndex: idx,
          message: `Item #${idx + 1} (${product.name}): fator de conversão inválido.`,
        });
        return;
      }
      const { conversionFactor, convertedUnits, convertedQty } = computeMovementUnitsAndBoxes(
        originalQty,
        unitUsed,
        product.stockUnit,
        product.qtyPerBox
      );

      let stockPool: StockPool = 'normal';
      if (direction === 'entry') {
        stockPool = resolveEntryStockPool(movementType, typesMap);
      } else {
        const exitPoolRes = resolveExitStockPool(raw.stockPool, movementType, typesMap);
        if (exitPoolRes.error || !exitPoolRes.stockPool) {
          validationErrors.push({
            rowIndex: idx,
            message: `Item #${idx + 1} (${product.name}): ${exitPoolRes.error || 'Estoque de origem inválido.'}`,
          });
          return;
        }
        stockPool = exitPoolRes.stockPool;
      }

      parsedRows.push({
        idx,
        clientRequestId,
        scannedEan,
        manualDesc,
        originalQty,
        positionCode,
        movementType,
        expiryDate,
        lotNumber,
        scannedAt,
        product,
        unitUsed,
        conversionFactor,
        convertedQty,
        convertedUnits,
        stockPool,
      });
    });

    if (validationErrors.length > 0) {
      res.status(400).json({
        error:
          validationErrors.length === 1
            ? validationErrors[0].message
            : `Existem ${validationErrors.length} erro(s) na conferência. Nenhuma movimentação foi gravada.`,
        errors: validationErrors,
      });
      return;
    }

    try {
      const txResult = await db.runTransaction(async (tx) => {
        const regRows = parsedRows.filter((r) => r.product !== null);
        const uniqueProdIds = Array.from(new Set(regRows.map((r) => r.product!.id)));
        const balanceKeys = Array.from(new Set(regRows.map((r) => `${r.product!.id}__${r.stockPool}`)));
        const perBoxByBalKey = new Map<string, number>();
        const perBoxByProdId = new Map<string, number>();
        for (const r of regRows) {
          const safePerBox = Number.isFinite(r.product!.qtyPerBox) && r.product!.qtyPerBox > 0 ? r.product!.qtyPerBox : 1;
          perBoxByBalKey.set(`${r.product!.id}__${r.stockPool}`, safePerBox);
          perBoxByProdId.set(r.product!.id, safePerBox);
        }
        const touchedPositions = Array.from(new Set(regRows.map((r) => r.positionCode).filter(Boolean)));

        const [
          itemIdemSnaps,
          movIdemSnaps,
          prodLotsSnaps,
          balSnaps,
          posSnaps,
          posLotsSnaps,
          posExitsSnaps,
        ] = await Promise.all([
          Promise.all(
            parsedRows.map((r) =>
              tx.get(db.collection(COLLECTIONS.barcodeSessionItems).where('clientRequestId', '==', r.clientRequestId).limit(1))
            )
          ),
          Promise.all(
            regRows.map((r) =>
              tx.get(
                db
                  .collection(direction === 'entry' ? COLLECTIONS.entries : COLLECTIONS.exits)
                  .where('clientRequestId', '==', r.clientRequestId)
                  .limit(1)
              )
            )
          ),
          direction === 'exit'
            ? Promise.all(
                uniqueProdIds.map((pid) => tx.get(db.collection(COLLECTIONS.stockLots).where('productId', '==', pid)))
              )
            : Promise.resolve([]),
          Promise.all(balanceKeys.map((k) => tx.get(db.collection(COLLECTIONS.stockBalances).doc(k)))),
          Promise.all(touchedPositions.map((p) => tx.get(db.collection(COLLECTIONS.warehousePositions).doc(p)))),
          Promise.all(
            touchedPositions.map((p) => tx.get(db.collection(COLLECTIONS.stockLots).where('positionCode', '==', p)))
          ),
          Promise.all(
            touchedPositions.map((p) => tx.get(db.collection(COLLECTIONS.exits).where('positionCode', '==', p)))
          ),
        ]);

        const existingItemIds = new Set<string>();
        parsedRows.forEach((r, i) => {
          if (!itemIdemSnaps[i].empty) existingItemIds.add(r.clientRequestId);
        });
        const existingMovIds = new Set<string>();
        regRows.forEach((r, i) => {
          if (!movIdemSnaps[i].empty) existingMovIds.add(r.clientRequestId);
        });

        interface LotState {
          id: string;
          productId: string;
          positionCode: string;
          stockPool: StockPool;
          entryType: string;
          lotNumber: string;
          expiryDate: string;
          createdAt: string;
          remainingQtyBoxes: number;
          remainingQtyUnits: number;
          qtyPerBox: number;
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
                lotNumber: String(l.lotNumber ?? ''),
                expiryDate: String(l.expiryDate ?? ''),
                createdAt: String(l.createdAt ?? ''),
                remainingQtyBoxes: roundUnitsToBoxes(remUnits, safePerBox),
                remainingQtyUnits: remUnits,
                qtyPerBox: safePerBox,
                dirty: false,
              });
            }
          }
        }

        const balMap = new Map<
          string,
          {
            productId: string;
            stockPool: StockPool;
            qtyPerBox: number;
            totalEntriesUnits: number;
            totalExitsUnits: number;
            currentBalanceUnits: number;
            totalEntries: number;
            totalExits: number;
            currentBalance: number;
          }
        >();
        balanceKeys.forEach((k, i) => {
          const [productId, poolRaw] = k.split('__');
          const stockPool = normalizeStockPool(poolRaw);
          const qtyPerBox = perBoxByBalKey.get(k) ?? 1;
          if (balSnaps[i].exists) {
            const b = balSnaps[i].data() as {
              totalEntries?: number;
              totalExits?: number;
              totalEntriesUnits?: number;
              totalExitsUnits?: number;
            };
            const totalEntriesUnits = getDocUnits(b.totalEntriesUnits, b.totalEntries, qtyPerBox);
            const totalExitsUnits = getDocUnits(b.totalExitsUnits, b.totalExits, qtyPerBox);
            const currentBalanceUnits = roundUnits(totalEntriesUnits - totalExitsUnits);
            balMap.set(k, {
              productId,
              stockPool,
              qtyPerBox,
              totalEntriesUnits,
              totalExitsUnits,
              currentBalanceUnits,
              totalEntries: roundUnitsToBoxes(totalEntriesUnits, qtyPerBox),
              totalExits: roundUnitsToBoxes(totalExitsUnits, qtyPerBox),
              currentBalance: roundUnitsToBoxes(currentBalanceUnits, qtyPerBox),
            });
          } else {
            balMap.set(k, {
              productId,
              stockPool,
              qtyPerBox,
              totalEntriesUnits: 0,
              totalExitsUnits: 0,
              currentBalanceUnits: 0,
              totalEntries: 0,
              totalExits: 0,
              currentBalance: 0,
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
            const l = ld.data();
            totalLotBoxes += Number(l.remainingQtyBoxes ?? 0);
            totalLotUnits += Number(l.remainingQtyUnits ?? l.remainingQtyBoxes ?? 0);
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

        const sessionId = crypto.randomUUID();
        const txErrors: Array<{ rowIndex: number; message: string }> = [];
        const movementIds: string[] = [];
        let confirmedCount = 0;
        let unregisteredCount = 0;

        const docsToWrite: Array<{ col: string; id: string; data: Record<string, unknown> }> = [];
        const preparedSessionItems: Array<ReturnType<typeof mapBarcodeSessionItemDoc>> = [];

        for (const row of parsedRows) {
          if (existingItemIds.has(row.clientRequestId)) continue;

          if (!row.product) {
            const errMsg =
              direction === 'entry'
                ? 'PRODUTO NÃO CADASTRADO — pendente de cadastro oficial / revisão.'
                : 'PRODUTO NÃO CADASTRADO — não é possível baixar estoque sem cadastro.';
            unregisteredCount += 1;
            const sItem = {
              id: crypto.randomUUID(),
              sessionId,
              clientRequestId: row.clientRequestId,
              scanOrder: row.idx + 1,
              scannedEan: row.scannedEan,
              productId: '',
              productCodeSnapshot: '',
              descriptionSnapshot: row.manualDesc || 'PRODUTO NÃO CADASTRADO',
              isRegistered: false,
              originalQty: row.originalQty,
              unitUsed: row.unitUsed,
              conversionFactor: 1,
              convertedQty: row.originalQty,
              convertedUnits: row.originalQty,
              positionCode: row.positionCode,
              movementType: row.movementType,
              stockPool: row.stockPool,
              expiryDate: row.expiryDate,
              lotNumber: row.lotNumber,
              status: 'Erro' as const,
              movementId: '',
              errorMessage: errMsg,
              userId: req.user!.id,
              userName: req.user!.name,
              scannedAt: row.scannedAt,
            };
            preparedSessionItems.push(sItem);
            docsToWrite.push({ col: COLLECTIONS.barcodeSessionItems, id: sItem.id, data: sItem });
            continue;
          }

          if (existingMovIds.has(row.clientRequestId)) continue;
          const product = row.product;
          const safePerBox = Number.isFinite(product.qtyPerBox) && product.qtyPerBox > 0 ? product.qtyPerBox : 1;

          if (direction === 'entry') {
            const entryId = crypto.randomUUID();
            const lotId = crypto.randomUUID();
            const codeSnap = product.entryCode || '';
            const eanSnap = row.scannedEan || product.ean || '';

            docsToWrite.push({
              col: COLLECTIONS.entries,
              id: entryId,
              data: {
                id: entryId,
                clientRequestId: row.clientRequestId,
                entryDate: todayStr,
                productId: product.id,
                entryCodeSnapshot: codeSnap,
                eanSnapshot: eanSnap,
                productNameSnapshot: product.name,
                originalQty: row.originalQty,
                unitUsed: row.unitUsed,
                conversionFactor: row.conversionFactor,
                convertedQty: row.convertedQty,
                convertedUnits: row.convertedUnits,
                lotNumber: row.lotNumber,
                manufactureDate: '',
                expiryDate: row.expiryDate,
                entryType: row.movementType,
                stockPool: row.stockPool,
                positionCode: row.positionCode,
                invoiceNumber: '',
                xmlImportId: '',
                accessKey: '',
                xmlProductCode: '',
                notes: notes ? `[Leitor Barras] ${notes}` : '[Leitor Código de Barras]',
                status: 'Confirmada',
                reversalReason: '',
                reversedBy: '',
                reversedAt: '',
                userId: req.user!.id,
                userName: req.user!.name,
                createdAt: now,
              },
            });

            docsToWrite.push({
              col: COLLECTIONS.stockLots,
              id: lotId,
              data: {
                id: lotId,
                productId: product.id,
                positionCode: row.positionCode,
                stockPool: row.stockPool,
                entryType: row.movementType,
                lotNumber: row.lotNumber,
                manufactureDate: '',
                expiryDate: row.expiryDate,
                invoiceNumber: '',
                entryId,
                initialQtyBoxes: row.convertedQty,
                remainingQtyBoxes: row.convertedQty,
                initialQtyUnits: row.convertedUnits,
                remainingQtyUnits: row.convertedUnits,
                createdAt: now,
                updatedAt: now,
              },
            });

            const balKey = `${product.id}__${row.stockPool}`;
            const bal = balMap.get(balKey)!;
            bal.totalEntriesUnits = roundUnits(bal.totalEntriesUnits + row.convertedUnits);
            bal.currentBalanceUnits = roundUnits(bal.totalEntriesUnits - bal.totalExitsUnits);
            bal.totalEntries = roundUnitsToBoxes(bal.totalEntriesUnits, bal.qtyPerBox);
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
              entityId: entryId,
              productName: product.name,
              originalQty: row.originalQty,
              unitUsed: row.unitUsed,
              convertedQty: row.convertedQty,
              positionCode: row.positionCode,
              details: `Leitor Código de Barras | ${getStockPoolLabel(row.stockPool)} | Tipo: ${row.movementType} | EAN: ${eanSnap || '-'} | Lote: ${row.lotNumber || '-'}`,
            });
            docsToWrite.push({ col: COLLECTIONS.auditLogs, id: auditDoc.id, data: auditDoc });

            const sItem = {
              id: crypto.randomUUID(),
              sessionId,
              clientRequestId: row.clientRequestId,
              scanOrder: row.idx + 1,
              scannedEan: eanSnap,
              productId: product.id,
              productCodeSnapshot: codeSnap,
              descriptionSnapshot: product.name,
              isRegistered: true,
              originalQty: row.originalQty,
              unitUsed: row.unitUsed,
              conversionFactor: row.conversionFactor,
              convertedQty: row.convertedQty,
              convertedUnits: row.convertedUnits,
              positionCode: row.positionCode,
              movementType: row.movementType,
              stockPool: row.stockPool,
              expiryDate: row.expiryDate,
              lotNumber: row.lotNumber,
              status: 'Confirmada' as const,
              movementId: entryId,
              errorMessage: '',
              userId: req.user!.id,
              userName: req.user!.name,
              scannedAt: row.scannedAt,
            };
            preparedSessionItems.push(sItem);
            docsToWrite.push({ col: COLLECTIONS.barcodeSessionItems, id: sItem.id, data: sItem });

            movementIds.push(entryId);
            confirmedCount += 1;
          } else {
            // EXIT: strict FEFO, NEVER allow negative stock
            let lots = sortLotsFEFO(
              Array.from(lotsById.values()).filter(
                (l) =>
                  l.productId === product.id &&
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
            const availableInPosUnits = roundUnits(lots.reduce((sum, l) => sum + l.remainingQtyUnits, 0));
            const availableInPosBoxes = roundUnitsToBoxes(availableInPosUnits, safePerBox);

            if (availableInPosUnits < row.convertedUnits - UNITS_EPSILON) {
              txErrors.push({
                rowIndex: row.idx,
                message: `Item #${row.idx + 1} (${product.name}): saldo insuficiente${row.positionCode ? ` no Palete ${row.positionCode}` : ' no estoque'} (${getStockPoolLabel(
                  row.stockPool
                )}). Disponível: ${availableInPosBoxes} ${product.stockUnit} (${availableInPosUnits} ${product.entryUnit}), solicitado: ${row.convertedQty} ${product.stockUnit} (${row.convertedUnits} ${product.entryUnit}). Saída negativa bloqueada.`,
              });
              continue;
            }

            let remainingToTakeUnits = row.convertedUnits;
            const allocations: Array<{
              lotId: string;
              lotNumber?: string;
              positionCode: string;
              expiryDate: string;
              qtyBoxes: number;
              qtyUnits: number;
              entryType?: string;
            }> = [];

            for (const lot of lots) {
              if (remainingToTakeUnits <= UNITS_EPSILON) break;
              const takeUnits = roundUnits(Math.min(lot.remainingQtyUnits, remainingToTakeUnits));
              const takeBoxes = roundUnitsToBoxes(takeUnits, safePerBox);
              const nextRemUnits = roundUnits(lot.remainingQtyUnits - takeUnits);
              lot.remainingQtyUnits = nextRemUnits <= UNITS_EPSILON ? 0 : nextRemUnits;
              lot.remainingQtyBoxes = roundUnitsToBoxes(lot.remainingQtyUnits, safePerBox);
              lot.dirty = true;
              allocations.push({
                lotId: lot.id,
                lotNumber: lot.lotNumber || undefined,
                positionCode: lot.positionCode,
                expiryDate: lot.expiryDate,
                qtyBoxes: takeBoxes,
                qtyUnits: takeUnits,
                entryType: lot.entryType || undefined,
              });
              remainingToTakeUnits = roundUnits(remainingToTakeUnits - takeUnits);
            }

            const posInfo = row.positionCode ? posInfoMap.get(row.positionCode) : undefined;
            if (posInfo) {
              posInfo.totalLotBoxes = roundBoxes(Math.max(0, posInfo.totalLotBoxes - row.convertedQty));
              posInfo.totalLotUnits = roundUnits(Math.max(0, posInfo.totalLotUnits - row.convertedUnits));
            }

            const primaryExpiry = allocations.find((a) => a.expiryDate)?.expiryDate || row.expiryDate || '';
            const primaryLot = allocations.find((a) => a.lotNumber)?.lotNumber || row.lotNumber || '';
            const exitId = crypto.randomUUID();
            const codeSnap = product.exitCode || '';
            const eanSnap = row.scannedEan || product.ean || '';

            docsToWrite.push({
              col: COLLECTIONS.exits,
              id: exitId,
              data: {
                id: exitId,
                clientRequestId: row.clientRequestId,
                exitDate: todayStr,
                productId: product.id,
                exitCodeSnapshot: codeSnap,
                eanSnapshot: eanSnap,
                productNameSnapshot: product.name,
                originalQty: row.originalQty,
                unitUsed: row.unitUsed,
                conversionFactor: row.conversionFactor,
                convertedQty: row.convertedQty,
                convertedUnits: row.convertedUnits,
                lotNumber: primaryLot,
                manufactureDate: '',
                expiryDate: primaryExpiry,
                lotAllocations: allocations,
                exitType: row.movementType,
                stockPool: row.stockPool,
                positionCode: row.positionCode,
                invoiceNumber: '',
                xmlImportId: '',
                accessKey: '',
                xmlProductCode: '',
                notes: notes ? `[Leitor Barras] ${notes}` : '[Leitor Código de Barras]',
                negativeAuthorized: false,
                negativeJustification: '',
                status: 'Confirmada',
                reversalReason: '',
                reversedBy: '',
                reversedAt: '',
                userId: req.user!.id,
                userName: req.user!.name,
                createdAt: now,
              },
            });

            const balKey = `${product.id}__${row.stockPool}`;
            const bal = balMap.get(balKey)!;
            bal.totalExitsUnits = roundUnits(bal.totalExitsUnits + row.convertedUnits);
            bal.currentBalanceUnits = roundUnits(bal.totalEntriesUnits - bal.totalExitsUnits);
            bal.totalExits = roundUnitsToBoxes(bal.totalExitsUnits, bal.qtyPerBox);
            bal.currentBalance = roundUnitsToBoxes(bal.currentBalanceUnits, bal.qtyPerBox);

            const auditDoc = buildAuditLogDoc({
              userId: req.user!.id,
              userName: req.user!.name,
              operationType: 'SAIDA',
              entityType: 'exit',
              entityId: exitId,
              productName: product.name,
              originalQty: row.originalQty,
              unitUsed: row.unitUsed,
              convertedQty: row.convertedQty,
              positionCode: row.positionCode,
              details: `Leitor Código de Barras | ${getStockPoolLabel(row.stockPool)} | Tipo: ${row.movementType} | Lotes FEFO: ${allocations.length} | EAN: ${eanSnap || '-'}`,
            });
            docsToWrite.push({ col: COLLECTIONS.auditLogs, id: auditDoc.id, data: auditDoc });

            const sItem = {
              id: crypto.randomUUID(),
              sessionId,
              clientRequestId: row.clientRequestId,
              scanOrder: row.idx + 1,
              scannedEan: eanSnap,
              productId: product.id,
              productCodeSnapshot: codeSnap,
              descriptionSnapshot: product.name,
              isRegistered: true,
              originalQty: row.originalQty,
              unitUsed: row.unitUsed,
              conversionFactor: row.conversionFactor,
              convertedQty: row.convertedQty,
              convertedUnits: row.convertedUnits,
              positionCode: row.positionCode,
              movementType: row.movementType,
              stockPool: row.stockPool,
              expiryDate: primaryExpiry,
              lotNumber: primaryLot,
              status: 'Confirmada' as const,
              movementId: exitId,
              errorMessage: '',
              userId: req.user!.id,
              userName: req.user!.name,
              scannedAt: row.scannedAt,
            };
            preparedSessionItems.push(sItem);
            docsToWrite.push({ col: COLLECTIONS.barcodeSessionItems, id: sItem.id, data: sItem });

            movementIds.push(exitId);
            confirmedCount += 1;
          }
        }

        if (txErrors.length > 0) {
          throw { validationErrors: txErrors };
        }

        const sessionStatus: 'Confirmada' | 'Parcial' =
          confirmedCount > 0 && unregisteredCount === 0 ? 'Confirmada' : 'Parcial';

        const sessionDoc = {
          id: sessionId,
          direction,
          status: sessionStatus,
          defaultMovementType,
          defaultPositionCode,
          notes,
          totalScans: preparedSessionItems.length,
          confirmedScans: confirmedCount,
          pendingScans: unregisteredCount,
          userId: req.user!.id,
          userName: req.user!.name,
          createdAt: now,
          confirmedAt: now,
        };

        // WRITE PHASE
        tx.set(db.collection(COLLECTIONS.barcodeSessions).doc(sessionId), sessionDoc);

        for (const lot of lotsById.values()) {
          if (lot.dirty) {
            tx.update(db.collection(COLLECTIONS.stockLots).doc(lot.id), {
              remainingQtyUnits: lot.remainingQtyUnits,
              remainingQtyBoxes: lot.remainingQtyBoxes,
              updatedAt: now,
            });
          }
        }

        for (const w of docsToWrite) {
          tx.set(db.collection(w.col).doc(w.id), w.data);
        }

        for (const [balKey, bal] of balMap.entries()) {
          tx.set(db.collection(COLLECTIONS.stockBalances).doc(balKey), {
            productId: bal.productId,
            stockPool: bal.stockPool,
            totalEntriesUnits: bal.totalEntriesUnits,
            totalExitsUnits: bal.totalExitsUnits,
            currentBalanceUnits: bal.currentBalanceUnits,
            totalEntries: bal.totalEntries,
            totalExits: bal.totalExits,
            currentBalance: bal.currentBalance,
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

        return {
          session: mapBarcodeSessionDoc(sessionDoc),
          items: preparedSessionItems.sort((a, b) => a.scanOrder - b.scanOrder),
          confirmedCount,
          unregisteredCount,
          movementIds,
        };
      });

      res.status(201).json({
        ok: true,
        idempotent: false,
        ...txResult,
      });
    } catch (err: unknown) {
      if (err && typeof err === 'object' && 'validationErrors' in err) {
        const errs = (err as { validationErrors: Array<{ rowIndex: number; message: string }> }).validationErrors;
        res.status(400).json({
          error:
            errs.length === 1
              ? errs[0].message
              : `Existem ${errs.length} erro(s) na conferência. Nenhuma movimentação foi gravada.`,
          errors: errs,
        });
        return;
      }
      throw err;
    }
  })
);

// ==================== INVENTORY COUNTS & DIVERGENCE REPORT ====================

function mapInventoryCountDoc(r: Record<string, unknown>) {
  return {
    id: String(r.id),
    name: String(r.name),
    status: String(r.status) as 'Em andamento' | 'Finalizada',
    referenceAt: String(r.referenceAt),
    notes: String(r.notes ?? ''),
    userId: String(r.userId ?? ''),
    userName: String(r.userName ?? ''),
    startedAt: String(r.startedAt ?? ''),
    finishedAt: String(r.finishedAt ?? ''),
    updatedAt: String(r.updatedAt ?? ''),
    totalScans: r.totalScans !== undefined ? Number(r.totalScans) : undefined,
    totalCountedBoxes: r.totalCountedBoxes !== undefined ? roundBoxes(Number(r.totalCountedBoxes)) : undefined,
    unregisteredScans: r.unregisteredScans !== undefined ? Number(r.unregisteredScans) : undefined,
  };
}

function mapInventoryCountItemDoc(r: Record<string, unknown>) {
  return {
    id: String(r.id),
    countId: String(r.countId),
    scanOrder: Number(r.scanOrder),
    scannedEan: String(r.scannedEan ?? ''),
    productId: String(r.productId ?? ''),
    productCodeSnapshot: String(r.productCodeSnapshot ?? ''),
    descriptionSnapshot: String(r.descriptionSnapshot ?? ''),
    isRegistered: Boolean(r.isRegistered),
    originalQty: Number(r.originalQty),
    unitUsed: String(r.unitUsed),
    conversionFactor: Number(r.conversionFactor),
    convertedQty: Number(r.convertedQty),
    positionCode: String(r.positionCode),
    userId: String(r.userId ?? ''),
    userName: String(r.userName ?? ''),
    scannedAt: String(r.scannedAt ?? ''),
  };
}

interface SnapshotLotRow {
  productId: string;
  positionCode: string;
  qtyBoxes: number;
}

// Partial inventories have their own validation and cannot be changed by old reader clients.
barcodeRouter.use('/barcode/counts/:id',requireAuth,(req:AuthedRequest,res:Response,next)=>{
 if(req.method==='GET'){next();return;}
 db.collection(COLLECTIONS.inventoryCounts).doc(String(req.params.id)).get().then(snap=>{
  if(snap.data()?.mode==='partial'){res.status(409).json({error:'Use o menu INVENTÁRIO para alterar esta contagem.'});return;}
  next();
 }).catch(next);
});

barcodeRouter.get(
  '/barcode/counts',
  requireAuth,
  asyncHandler(async (_req: AuthedRequest, res: Response) => {
    const [countsSnap, itemsSnap] = await Promise.all([
      db.collection(COLLECTIONS.inventoryCounts).orderBy('startedAt', 'desc').limit(100).get(),
      db.collection(COLLECTIONS.inventoryCountItems).get(),
    ]);

    const aggByCountId = new Map<
      string,
      { totalScans: number; totalCountedBoxes: number; unregisteredScans: number }
    >();
    for (const d of itemsSnap.docs) {
      const it = d.data() as Record<string, unknown>;
      const cid = String(it.countId ?? '');
      const cur = aggByCountId.get(cid) ?? { totalScans: 0, totalCountedBoxes: 0, unregisteredScans: 0 };
      cur.totalScans += 1;
      if (it.isRegistered) {
        cur.totalCountedBoxes = roundBoxes(cur.totalCountedBoxes + Number(it.convertedQty ?? 0));
      } else {
        cur.unregisteredScans += 1;
      }
      aggByCountId.set(cid, cur);
    }

    const counts = countsSnap.docs.map((d) => {
      const c = d.data() as Record<string, unknown>;
      const cid = String(c.id ?? d.id);
      const agg = aggByCountId.get(cid) ?? { totalScans: 0, totalCountedBoxes: 0, unregisteredScans: 0 };
      return mapInventoryCountDoc({
        ...c,
        id: cid,
        totalScans: agg.totalScans,
        totalCountedBoxes: agg.totalCountedBoxes,
        unregisteredScans: agg.unregisteredScans,
      });
    });

    res.json({ counts });
  })
);

barcodeRouter.post(
  '/barcode/counts',
  requireAuth,
  requireRole(['admin', 'operador']),
  asyncHandler(async (req: AuthedRequest, res: Response) => {
    const name = String(req.body?.name ?? '').trim().toUpperCase();
    const notes = String(req.body?.notes ?? '').trim();
    const now = new Date().toISOString();
    const countName = name || `CONTAGEM ${now.slice(0, 10).split('-').reverse().join('/')}`;

    const lotsSnap = await db.collection(COLLECTIONS.stockLots).where('remainingQtyBoxes', '>', 0).get();
    const snapMap = new Map<string, SnapshotLotRow>();

    for (const d of lotsSnap.docs) {
      const l = d.data() as Record<string, unknown>;
      if (String(l.stockPool ?? 'normal') !== 'normal') continue;
      const productId = String(l.productId ?? '');
      const positionCode = String(l.positionCode ?? '');
      const qty = Number(l.remainingQtyBoxes ?? 0);
      const key = `${productId}::${positionCode}`;
      const cur = snapMap.get(key);
      if (cur) {
        cur.qtyBoxes = roundBoxes(cur.qtyBoxes + qty);
      } else {
        snapMap.set(key, { productId, positionCode, qtyBoxes: roundBoxes(qty) });
      }
    }

    const snapshotRows = Array.from(snapMap.values());
    const id = crypto.randomUUID();
    const countDoc = {
      id,
      name: countName,
      status: 'Em andamento',
      referenceAt: now,
      stockSnapshot: snapshotRows,
      notes,
      userId: req.user!.id,
      userName: req.user!.name,
      startedAt: now,
      finishedAt: '',
      updatedAt: now,
    };

    const auditDoc = buildAuditLogDoc({
      userId: req.user!.id,
      userName: req.user!.name,
      operationType: 'CONTAGEM_INICIADA',
      entityType: 'inventory_count',
      entityId: id,
      details: `Contagem "${countName}" iniciada (referência ${now}, ${snapshotRows.length} posições em snapshot). Estoque oficial preservado.`,
    });

    await db.runTransaction(async (tx) => {
      tx.set(db.collection(COLLECTIONS.inventoryCounts).doc(id), countDoc);
      tx.set(db.collection(COLLECTIONS.auditLogs).doc(auditDoc.id), auditDoc);
    });

    res.status(201).json({ count: mapInventoryCountDoc(countDoc), items: [] });
  })
);

barcodeRouter.get(
  '/barcode/counts/:id',
  requireAuth,
  asyncHandler(async (req: AuthedRequest, res: Response) => {
    const id = String(req.params.id);
    const [countSnap, itemsSnap] = await Promise.all([
      db.collection(COLLECTIONS.inventoryCounts).doc(id).get(),
      db.collection(COLLECTIONS.inventoryCountItems).where('countId', '==', id).get(),
    ]);
    if (!countSnap.exists) {
      res.status(404).json({ error: 'Contagem de estoque não encontrada.' });
      return;
    }

    const items = itemsSnap.docs
      .map((d) => mapInventoryCountItemDoc(d.data() as Record<string, unknown>))
      .sort((a, b) => a.scanOrder - b.scanOrder);

    res.json({
      count: mapInventoryCountDoc(countSnap.data() as Record<string, unknown>),
      items,
    });
  })
);

barcodeRouter.post(
  '/barcode/counts/:id/items',
  requireAuth,
  requireRole(['admin', 'operador']),
  asyncHandler(async (req: AuthedRequest, res: Response) => {
    const countId = String(req.params.id);
    const scannedEan = String(req.body?.scannedEan ?? req.body?.ean ?? '').trim();
    const manualDesc = String(req.body?.description ?? '').trim().toUpperCase();
    const originalQty = Number(req.body?.originalQty);
    const positionCode = normalizePos(String(req.body?.positionCode ?? ''));

    if (!Number.isFinite(originalQty) || originalQty <= 0) {
      res.status(400).json({ error: 'Quantidade contada deve ser maior que zero.' });
      return;
    }

    const [countSnap, { byId }, existingItemsSnap] = await Promise.all([
      db.collection(COLLECTIONS.inventoryCounts).doc(countId).get(),
      loadProductLookupIndices(),
      db.collection(COLLECTIONS.inventoryCountItems).where('countId', '==', countId).get(),
    ]);

    if (!countSnap.exists) {
      res.status(404).json({ error: 'Contagem não encontrada.' });
      return;
    }
    if (countSnap.data()?.status !== 'Em andamento') {
      res.status(400).json({ error: 'Contagem já finalizada. Não é possível adicionar novas leituras.' });
      return;
    }

    const product = findProductByScannedEanFromIndex(scannedEan, byId);
    if (!product && !scannedEan && !manualDesc) {
      res.status(400).json({
        error: 'Informe o código de barras (EAN) ou uma descrição manual para registrar na contagem.',
      });
      return;
    }

    const unitUsed = product
      ? String(req.body?.unitUsed ?? product.stockUnit).trim().toUpperCase() || product.stockUnit.toUpperCase()
      : String(req.body?.unitUsed ?? 'UN').trim().toUpperCase() || 'UN';

    let conversionFactor = 1;
    let convertedQty = originalQty;
    if (product) {
      if (!Number.isFinite(product.qtyPerBox) || product.qtyPerBox <= 0) {
        res.status(400).json({ error: 'Fator de conversão do produto inválido.' });
        return;
      }
      const calc = computeMovementUnitsAndBoxes(originalQty, unitUsed, product.stockUnit, product.qtyPerBox);
      conversionFactor = calc.conversionFactor;
      convertedQty = calc.convertedQty;
    }
    let maxOrder = 0;
    for (const d of existingItemsSnap.docs) {
      maxOrder = Math.max(maxOrder, Number(d.data().scanOrder ?? 0));
    }

    const itemId = crypto.randomUUID();
    const now = new Date().toISOString();
    const itemDoc = {
      id: itemId,
      countId,
      scanOrder: maxOrder + 1,
      scannedEan: scannedEan || (product?.ean ?? ''),
      productId: product?.id ?? '',
      productCodeSnapshot: product ? product.entryCode || product.exitCode || '' : '',
      descriptionSnapshot: product ? product.name : manualDesc || 'PRODUTO NÃO CADASTRADO',
      isRegistered: Boolean(product),
      originalQty,
      unitUsed,
      conversionFactor,
      convertedQty,
      positionCode,
      userId: req.user!.id,
      userName: req.user!.name,
      scannedAt: now,
    };

    await db.runTransaction(async (tx) => {
      tx.set(db.collection(COLLECTIONS.inventoryCountItems).doc(itemId), itemDoc);
      tx.update(db.collection(COLLECTIONS.inventoryCounts).doc(countId), { updatedAt: now });
    });

    res.status(201).json({ item: mapInventoryCountItemDoc(itemDoc) });
  })
);

barcodeRouter.put(
  '/barcode/counts/:id/items/:itemId',
  requireAuth,
  requireRole(['admin', 'operador']),
  asyncHandler(async (req: AuthedRequest, res: Response) => {
    const countId = String(req.params.id);
    const itemId = String(req.params.itemId);

    const [countSnap, itemSnap] = await Promise.all([
      db.collection(COLLECTIONS.inventoryCounts).doc(countId).get(),
      db.collection(COLLECTIONS.inventoryCountItems).doc(itemId).get(),
    ]);

    if (!countSnap.exists) {
      res.status(404).json({ error: 'Contagem não encontrada.' });
      return;
    }
    if (countSnap.data()?.status !== 'Em andamento') {
      res.status(400).json({ error: 'Contagem finalizada não pode ser alterada.' });
      return;
    }
    if (!itemSnap.exists || itemSnap.data()?.countId !== countId) {
      res.status(404).json({ error: 'Item da contagem não encontrado.' });
      return;
    }

    const existing = itemSnap.data() as Record<string, unknown>;
    const originalQty = Number(req.body?.originalQty ?? existing.originalQty);
    if (!Number.isFinite(originalQty) || originalQty <= 0) {
      res.status(400).json({ error: 'Quantidade deve ser maior que zero.' });
      return;
    }

    const positionCode =
      req.body?.positionCode !== undefined
        ? normalizePos(String(req.body.positionCode ?? ''))
        : normalizePos(String(existing.positionCode ?? ''));

    const unitUsed = String(req.body?.unitUsed ?? existing.unitUsed).trim().toUpperCase() || 'UN';
    let conversionFactor = Number(existing.conversionFactor || 1);
    let descriptionSnapshot = String(existing.descriptionSnapshot ?? '');

    let convertedQty = originalQty;
    if (existing.isRegistered && existing.productId) {
      const prodSnap = await db.collection(COLLECTIONS.products).doc(String(existing.productId)).get();
      if (prodSnap.exists) {
        const p = prodSnap.data() as { stockUnit?: string; qtyPerBox?: number };
        const stockU = String(p.stockUnit ?? 'CX').toUpperCase();
        const perBox = Number(p.qtyPerBox ?? 1);
        const calc = computeMovementUnitsAndBoxes(originalQty, unitUsed, stockU, perBox > 0 ? perBox : 1);
        conversionFactor = calc.conversionFactor;
        convertedQty = calc.convertedQty;
      } else {
        convertedQty = roundBoxes(originalQty / conversionFactor);
      }
    } else if (req.body?.description !== undefined) {
      descriptionSnapshot = String(req.body.description).trim().toUpperCase() || 'PRODUTO NÃO CADASTRADO';
    }
    const now = new Date().toISOString();

    await db.runTransaction(async (tx) => {
      tx.update(itemSnap.ref, {
        originalQty,
        unitUsed,
        conversionFactor,
        convertedQty,
        positionCode,
        descriptionSnapshot,
      });
      tx.update(countSnap.ref, { updatedAt: now });
    });

    res.json({
      item: mapInventoryCountItemDoc({
        ...existing,
        originalQty,
        unitUsed,
        conversionFactor,
        convertedQty,
        positionCode,
        descriptionSnapshot,
      }),
    });
  })
);

barcodeRouter.delete(
  '/barcode/counts/:id/items/:itemId',
  requireAuth,
  requireRole(['admin', 'operador']),
  asyncHandler(async (req: AuthedRequest, res: Response) => {
    const countId = String(req.params.id);
    const itemId = String(req.params.itemId);

    const [countSnap, itemSnap] = await Promise.all([
      db.collection(COLLECTIONS.inventoryCounts).doc(countId).get(),
      db.collection(COLLECTIONS.inventoryCountItems).doc(itemId).get(),
    ]);

    if (!countSnap.exists) {
      res.status(404).json({ error: 'Contagem não encontrada.' });
      return;
    }
    if (countSnap.data()?.status !== 'Em andamento') {
      res.status(400).json({ error: 'Contagem finalizada não permite exclusão de leituras.' });
      return;
    }

    const now = new Date().toISOString();
    await db.runTransaction(async (tx) => {
      if (itemSnap.exists && itemSnap.data()?.countId === countId) {
        tx.delete(itemSnap.ref);
      }
      tx.update(countSnap.ref, { updatedAt: now });
    });

    res.json({ ok: true });
  })
);

barcodeRouter.post(
  '/barcode/counts/:id/finish',
  requireAuth,
  requireRole(['admin', 'operador']),
  asyncHandler(async (req: AuthedRequest, res: Response) => {
    const countId = String(req.params.id);
    const countRef = db.collection(COLLECTIONS.inventoryCounts).doc(countId);
    const countSnap = await countRef.get();
    if (!countSnap.exists) {
      res.status(404).json({ error: 'Contagem não encontrada.' });
      return;
    }

    const countData = countSnap.data() as Record<string, unknown>;
    const now = new Date().toISOString();

    if (countData.status !== 'Finalizada') {
      const auditDoc = buildAuditLogDoc({
        userId: req.user!.id,
        userName: req.user!.name,
        operationType: 'CONTAGEM_FINALIZADA',
        entityType: 'inventory_count',
        entityId: countId,
        details: `Contagem "${String(countData.name ?? '')}" finalizada. Estoque oficial inalterado até análise e ajuste manual.`,
      });
      await db.runTransaction(async (tx) => {
        tx.update(countRef, { status: 'Finalizada', finishedAt: now, updatedAt: now });
        tx.set(db.collection(COLLECTIONS.auditLogs).doc(auditDoc.id), auditDoc);
      });
      countData.status = 'Finalizada';
      countData.finishedAt = now;
      countData.updatedAt = now;
    }

    res.json({ count: mapInventoryCountDoc(countData) });
  })
);

barcodeRouter.get(
  '/barcode/counts/:id/divergence',
  requireAuth,
  asyncHandler(async (req: AuthedRequest, res: Response) => {
    const countId = String(req.params.id);
    const countSnap = await db.collection(COLLECTIONS.inventoryCounts).doc(countId).get();
    if (!countSnap.exists) {
      res.status(404).json({ error: 'Contagem não encontrada.' });
      return;
    }
    const countRow = countSnap.data() as Record<string, unknown>;
    const referenceAt = String(countRow.referenceAt ?? '');

    const [liveLotsSnap, prodSnap, countItemsSnap, adjustmentsSnap, entriesAfterSnap, exitsAfterSnap] =
      await Promise.all([
        db.collection(COLLECTIONS.stockLots).where('remainingQtyBoxes', '>', 0).get(),
        db.collection(COLLECTIONS.products).get(),
        db.collection(COLLECTIONS.inventoryCountItems).where('countId', '==', countId).get(),
        db.collection(COLLECTIONS.stockAdjustments).where('countId', '==', countId).get(),
        db.collection(COLLECTIONS.entries).where('createdAt', '>', referenceAt).get(),
        db.collection(COLLECTIONS.exits).where('createdAt', '>', referenceAt).get(),
      ]);

    let snapshotList: SnapshotLotRow[] = [];
    if (Array.isArray(countRow.stockSnapshot)) {
      snapshotList = countRow.stockSnapshot as SnapshotLotRow[];
    } else if (typeof countRow.stockSnapshot === 'string') {
      try {
        snapshotList = JSON.parse(countRow.stockSnapshot || '[]') as SnapshotLotRow[];
      } catch {
        snapshotList = [];
      }
    }

    const snapshotMap = new Map<string, number>();
    for (const s of snapshotList) {
      const key = `${s.productId}::${normalizePos(s.positionCode)}`;
      snapshotMap.set(key, roundBoxes((snapshotMap.get(key) ?? 0) + Number(s.qtyBoxes)));
    }

    const liveMap = new Map<string, number>();
    for (const d of liveLotsSnap.docs) {
      const l = d.data() as Record<string, unknown>;
      if (String(l.stockPool ?? 'normal') !== 'normal') continue;
      const key = `${String(l.productId ?? '')}::${normalizePos(String(l.positionCode ?? ''))}`;
      liveMap.set(key, roundBoxes((liveMap.get(key) ?? 0) + Number(l.remainingQtyBoxes ?? 0)));
    }

    const productMap = new Map<string, Record<string, unknown>>();
    for (const d of prodSnap.docs) {
      const p = d.data() as Record<string, unknown>;
      productMap.set(String(p.id ?? d.id), p);
    }

    const adjustmentsRows = adjustmentsSnap.docs
      .map((d) => d.data() as Record<string, unknown>)
      .sort((a, b) => String(b.createdAt ?? '').localeCompare(String(a.createdAt ?? '')));

    const adjByKey = new Map<string, { reason: string }>();
    for (const a of adjustmentsRows) {
      const k = `${String(a.productId)}::${normalizePos(String(a.positionCode))}`;
      if (!adjByKey.has(k)) {
        adjByKey.set(k, { reason: String(a.reason ?? '') });
      }
    }

    const countedRegistered = new Map<string, { productId: string; positionCode: string; countedQty: number }>();
    const countedUnregistered = new Map<
      string,
      { scannedEan: string; description: string; positionCode: string; countedQty: number }
    >();

    const countItems = countItemsSnap.docs
      .map((d) => d.data() as Record<string, unknown>)
      .sort((a, b) => Number(a.scanOrder ?? 0) - Number(b.scanOrder ?? 0));

    for (const item of countItems) {
      const pos = normalizePos(String(item.positionCode ?? ''));
      if (item.isRegistered && item.productId) {
        const pId = String(item.productId);
        const key = `${pId}::${pos}`;
        const existing = countedRegistered.get(key);
        if (existing) {
          existing.countedQty = roundBoxes(existing.countedQty + Number(item.convertedQty ?? 0));
        } else {
          countedRegistered.set(key, {
            productId: pId,
            positionCode: pos,
            countedQty: roundBoxes(Number(item.convertedQty ?? 0)),
          });
        }
      } else {
        const ean = String(item.scannedEan ?? '').trim();
        const desc = String(item.descriptionSnapshot ?? 'PRODUTO NÃO CADASTRADO').trim();
        const key = `${ean}::${desc}::${pos}`;
        const existing = countedUnregistered.get(key);
        if (existing) {
          existing.countedQty = roundBoxes(existing.countedQty + Number(item.convertedQty ?? 0));
        } else {
          countedUnregistered.set(key, {
            scannedEan: ean,
            description: desc,
            positionCode: pos,
            countedQty: roundBoxes(Number(item.convertedQty ?? 0)),
          });
        }
      }
    }

    const allRegisteredKeys = new Set<string>([...snapshotMap.keys(), ...countedRegistered.keys()]);
    const rows: Array<{
      rowKey: string;
      productId: string;
      entryCode: string;
      exitCode: string;
      ean: string;
      description: string;
      positionCode: string;
      systemQty: number;
      liveSystemQty: number;
      countedQty: number;
      difference: number;
      situation: 'Conferido' | 'Falta no estoque' | 'Sobra no estoque' | 'Não cadastrado' | 'Não contado';
      isRegistered: boolean;
      alreadyAdjusted: boolean;
      adjustmentReason?: string;
    }> = [];

    for (const key of allRegisteredKeys) {
      const [productId, positionCode] = key.split('::');
      const prod = productMap.get(productId);
      const systemQty = roundBoxes(snapshotMap.get(key) ?? 0);
      const liveSystemQty = roundBoxes(liveMap.get(key) ?? 0);
      const countedEntry = countedRegistered.get(key);
      const countedQty = countedEntry ? countedEntry.countedQty : 0;
      const diff = roundBoxes(countedQty - systemQty);

      if (!countedEntry && systemQty <= 0.0001) continue;

      let situation: 'Conferido' | 'Falta no estoque' | 'Sobra no estoque' | 'Não contado' = 'Conferido';
      if (!countedEntry && systemQty > 0.0001) {
        situation = 'Não contado';
      } else if (Math.abs(diff) <= 0.0001) {
        situation = 'Conferido';
      } else if (diff < 0) {
        situation = 'Falta no estoque';
      } else {
        situation = 'Sobra no estoque';
      }

      const adjInfo = adjByKey.get(key);
      rows.push({
        rowKey: key,
        productId,
        entryCode: String(prod?.entryCode ?? ''),
        exitCode: String(prod?.exitCode ?? ''),
        ean: String(prod?.ean ?? ''),
        description: String(prod?.name ?? 'Produto removido'),
        positionCode,
        systemQty,
        liveSystemQty,
        countedQty,
        difference: diff,
        situation,
        isRegistered: true,
        alreadyAdjusted: Boolean(adjInfo),
        adjustmentReason: adjInfo?.reason,
      });
    }

    let unregIdx = 0;
    for (const [, u] of countedUnregistered) {
      unregIdx += 1;
      rows.push({
        rowKey: `unreg::${unregIdx}::${u.positionCode}`,
        productId: '',
        entryCode: '',
        exitCode: '',
        ean: u.scannedEan,
        description: u.description,
        positionCode: u.positionCode,
        systemQty: 0,
        liveSystemQty: 0,
        countedQty: u.countedQty,
        difference: u.countedQty,
        situation: 'Não cadastrado',
        isRegistered: false,
        alreadyAdjusted: false,
      });
    }

    rows.sort((a, b) => a.positionCode.localeCompare(b.positionCode) || a.description.localeCompare(b.description));

    const entriesAfter = entriesAfterSnap.docs.filter((d) => d.data().status === 'Confirmada').length;
    const exitsAfter = exitsAfterSnap.docs.filter((d) => d.data().status === 'Confirmada').length;

    const summary = {
      totalLines: rows.length,
      conferido: rows.filter((r) => r.situation === 'Conferido').length,
      divergente: rows.filter((r) => r.situation !== 'Conferido').length,
      falta: rows.filter((r) => r.situation === 'Falta no estoque').length,
      sobra: rows.filter((r) => r.situation === 'Sobra no estoque').length,
      naoContado: rows.filter((r) => r.situation === 'Não contado').length,
      naoCadastrado: rows.filter((r) => r.situation === 'Não cadastrado').length,
    };

    const adjustments = adjustmentsRows.map((a) => ({
      id: String(a.id),
      countId: String(a.countId),
      productId: String(a.productId),
      productName: String(a.productName),
      positionCode: String(a.positionCode),
      systemQtyBefore: Number(a.systemQtyBefore),
      countedQty: Number(a.countedQty),
      differenceQty: Number(a.differenceQty),
      adjustmentDirection: String(a.adjustmentDirection) as 'entry' | 'exit',
      movementId: String(a.movementId),
      reason: String(a.reason),
      userId: String(a.userId),
      userName: String(a.userName),
      createdAt: String(a.createdAt),
    }));

    res.json({
      count: mapInventoryCountDoc(countRow),
      movementsAfterReference: entriesAfter + exitsAfter,
      summary,
      rows,
      adjustments,
    });
  })
);

barcodeRouter.post(
  '/barcode/counts/:id/adjust',
  requireAuth,
  requireRole(['admin', 'operador']),
  asyncHandler(async (req: AuthedRequest, res: Response) => {
    const countId = String(req.params.id);
    const globalReason = String(req.body?.reason ?? '').trim();
    const rawItems = Array.isArray(req.body?.items) ? (req.body.items as Array<Record<string, unknown>>) : [];
    if (rawItems.length === 0) {
      res.status(400).json({ error: 'Selecione ao menos uma divergência para ajustar.' });
      return;
    }

    const preItems: Array<{
      productId: string;
      positionCode: string;
      countedQty: number;
      reason: string;
    }> = [];

    for (const raw of rawItems) {
      const productId = String(raw.productId ?? '').trim();
      const positionCode = normalizePos(String(raw.positionCode ?? ''));
      const countedQty = roundBoxes(Number(raw.countedQty));
      const reason = String(raw.rowReason ?? globalReason).trim();

      if (!productId) {
        res.status(400).json({
          error: 'Itens não cadastrados não podem gerar ajuste automático no estoque. Cadastre o produto primeiro.',
        });
        return;
      }
      if (!Number.isFinite(countedQty) || countedQty < 0) {
        res.status(400).json({ error: 'Quantidade contada inválida para ajuste.' });
        return;
      }
      if (!reason) {
        res.status(400).json({ error: 'Informe a justificativa do ajuste de inventário.' });
        return;
      }
      preItems.push({ productId, positionCode, countedQty, reason });
    }

    const todayStr = new Date().toISOString().slice(0, 10);
    const now = new Date().toISOString();

    try {
      const createdAdjustments = await db.runTransaction(async (tx) => {
        const countSnap = await tx.get(db.collection(COLLECTIONS.inventoryCounts).doc(countId));
        if (!countSnap.exists) throw new Error('NOT_FOUND:Contagem não encontrada.');
        const countName = String(countSnap.data()?.name ?? '');

        const uniqueProdIds = Array.from(new Set(preItems.map((i) => i.productId)));
        const touchedPositions = Array.from(new Set(preItems.map((i) => i.positionCode).filter(Boolean)));

        const [prodSnaps, posSnaps, prodLotsSnaps, balSnaps, posLotsSnaps, posExitsSnaps] =
          await Promise.all([
            Promise.all(uniqueProdIds.map((pid) => tx.get(db.collection(COLLECTIONS.products).doc(pid)))),
            Promise.all(touchedPositions.map((p) => tx.get(db.collection(COLLECTIONS.warehousePositions).doc(p)))),
            Promise.all(
              uniqueProdIds.map((pid) => tx.get(db.collection(COLLECTIONS.stockLots).where('productId', '==', pid)))
            ),
            Promise.all(
              uniqueProdIds.map((pid) => tx.get(db.collection(COLLECTIONS.stockBalances).doc(`${pid}__normal`)))
            ),
            Promise.all(
              touchedPositions.map((p) => tx.get(db.collection(COLLECTIONS.stockLots).where('positionCode', '==', p)))
            ),
            Promise.all(
              touchedPositions.map((p) => tx.get(db.collection(COLLECTIONS.exits).where('positionCode', '==', p)))
            ),
          ]);

        const prodMap = new Map<string, Record<string, unknown>>();
        uniqueProdIds.forEach((pid, i) => {
          if (prodSnaps[i].exists) prodMap.set(pid, prodSnaps[i].data() as Record<string, unknown>);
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
            const l = ld.data();
            totalLotBoxes += Number(l.remainingQtyBoxes ?? 0);
            totalLotUnits += Number(l.remainingQtyUnits ?? l.remainingQtyBoxes ?? 0);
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

        interface LotState {
          id: string;
          productId: string;
          positionCode: string;
          stockPool: StockPool;
          entryType: string;
          lotNumber: string;
          expiryDate: string;
          createdAt: string;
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
              const prod = prodMap.get(pid);
              const rawPerBox = Number(prod?.qtyPerBox ?? 1);
              const safePerBox = Number.isFinite(rawPerBox) && rawPerBox > 0 ? rawPerBox : 1;
              const remUnits = getDocUnits(l.remainingQtyUnits, l.remainingQtyBoxes, safePerBox);
              lotsById.set(lotId, {
                id: lotId,
                productId: pid,
                positionCode: normalizePos(String(l.positionCode ?? '')),
                stockPool: normalizeStockPool(l.stockPool),
                entryType: String(l.entryType ?? ''),
                lotNumber: String(l.lotNumber ?? ''),
                expiryDate: String(l.expiryDate ?? ''),
                createdAt: String(l.createdAt ?? ''),
                remainingQtyBoxes: roundUnitsToBoxes(remUnits, safePerBox),
                remainingQtyUnits: remUnits,
                dirty: false,
              });
            }
          }
        }

        const balMap = new Map<
          string,
          {
            productId: string;
            stockPool: StockPool;
            qtyPerBox: number;
            totalEntriesUnits: number;
            totalExitsUnits: number;
            currentBalanceUnits: number;
            totalEntries: number;
            totalExits: number;
            currentBalance: number;
          }
        >();
        uniqueProdIds.forEach((pid, i) => {
          const prod = prodMap.get(pid);
          const rawPerBox = Number(prod?.qtyPerBox ?? 1);
          const qtyPerBox = Number.isFinite(rawPerBox) && rawPerBox > 0 ? rawPerBox : 1;
          const b = balSnaps[i].exists
            ? (balSnaps[i].data() as {
                totalEntries?: number;
                totalExits?: number;
                totalEntriesUnits?: number;
                totalExitsUnits?: number;
              })
            : {};
          const totalEntriesUnits = getDocUnits(b.totalEntriesUnits, b.totalEntries, qtyPerBox);
          const totalExitsUnits = getDocUnits(b.totalExitsUnits, b.totalExits, qtyPerBox);
          const currentBalanceUnits = roundUnits(totalEntriesUnits - totalExitsUnits);
          balMap.set(pid, {
            productId: pid,
            stockPool: 'normal',
            qtyPerBox,
            totalEntriesUnits,
            totalExitsUnits,
            currentBalanceUnits,
            totalEntries: roundUnitsToBoxes(totalEntriesUnits, qtyPerBox),
            totalExits: roundUnitsToBoxes(totalExitsUnits, qtyPerBox),
            currentBalance: roundUnitsToBoxes(currentBalanceUnits, qtyPerBox),
          });
        });

        const docsToWrite: Array<{ col: string; id: string; data: Record<string, unknown> }> = [];
        const applied: Array<Record<string, unknown>> = [];

        for (const item of preItems) {
          const product = prodMap.get(item.productId);
          if (!product) throw new Error('Produto não encontrado no cadastro oficial.');
          const rawPerBox = Number(product.qtyPerBox ?? 1);
          const safePerBox = Number.isFinite(rawPerBox) && rawPerBox > 0 ? rawPerBox : 1;

          const lots = sortLotsFEFO(
            Array.from(lotsById.values()).filter(
              (l) =>
                l.productId === item.productId &&
                l.positionCode === item.positionCode &&
                l.stockPool === 'normal' &&
                l.remainingQtyUnits > UNITS_EPSILON
            )
          );
          const liveBalanceUnits = roundUnits(lots.reduce((sum, l) => sum + l.remainingQtyUnits, 0));
          const liveBalance = roundUnitsToBoxes(liveBalanceUnits, safePerBox);
          const countedUnits = roundUnits(item.countedQty * safePerBox);
          const diffUnits = roundUnits(countedUnits - liveBalanceUnits);
          const diff = roundUnitsToBoxes(diffUnits, safePerBox);

          if (Math.abs(diffUnits) <= UNITS_EPSILON) continue;

          const stockUnit = String(product.stockUnit ?? 'CX').toUpperCase();
          const adjNote = `[Ajuste Inventário: ${countName}] ${item.reason}`;
          const posInfo = item.positionCode ? posInfoMap.get(item.positionCode) : undefined;
          const bal = balMap.get(item.productId)!;
          let movementId = '';
          let direction: 'entry' | 'exit' = 'entry';

          if (diffUnits > 0) {
            direction = 'entry';
            movementId = crypto.randomUUID();
            const lotId = crypto.randomUUID();

            docsToWrite.push({
              col: COLLECTIONS.entries,
              id: movementId,
              data: {
                id: movementId,
                clientRequestId: `adj_${countId}_${movementId}`,
                entryDate: todayStr,
                productId: item.productId,
                entryCodeSnapshot: String(product.entryCode ?? ''),
                eanSnapshot: String(product.ean ?? ''),
                productNameSnapshot: String(product.name ?? ''),
                originalQty: diff,
                unitUsed: stockUnit,
                conversionFactor: 1,
                convertedQty: diff,
                convertedUnits: diffUnits,
                lotNumber: '',
                manufactureDate: '',
                expiryDate: '',
                entryType: 'Ajuste',
                stockPool: 'normal',
                positionCode: item.positionCode,
                invoiceNumber: '',
                xmlImportId: '',
                accessKey: '',
                xmlProductCode: '',
                notes: adjNote,
                status: 'Confirmada',
                reversalReason: '',
                reversedBy: '',
                reversedAt: '',
                userId: req.user!.id,
                userName: req.user!.name,
                createdAt: now,
              },
            });

            docsToWrite.push({
              col: COLLECTIONS.stockLots,
              id: lotId,
              data: {
                id: lotId,
                productId: item.productId,
                positionCode: item.positionCode,
                stockPool: 'normal',
                entryType: 'Ajuste',
                lotNumber: '',
                manufactureDate: '',
                expiryDate: '',
                invoiceNumber: '',
                entryId: movementId,
                initialQtyBoxes: diff,
                remainingQtyBoxes: diff,
                initialQtyUnits: diffUnits,
                remainingQtyUnits: diffUnits,
                createdAt: now,
                updatedAt: now,
              },
            });

            bal.totalEntriesUnits = roundUnits(bal.totalEntriesUnits + diffUnits);
            bal.currentBalanceUnits = roundUnits(bal.totalEntriesUnits - bal.totalExitsUnits);
            bal.totalEntries = roundUnitsToBoxes(bal.totalEntriesUnits, safePerBox);
            bal.currentBalance = roundUnitsToBoxes(bal.currentBalanceUnits, safePerBox);
            if (posInfo) {
              posInfo.totalLotBoxes = roundBoxes(posInfo.totalLotBoxes + diff);
              posInfo.totalLotUnits = roundUnits(posInfo.totalLotUnits + diffUnits);
            }

            const auditDoc = buildAuditLogDoc({
              userId: req.user!.id,
              userName: req.user!.name,
              operationType: 'AJUSTE_INVENTARIO_ENTRADA',
              entityType: 'entry',
              entityId: movementId,
              productName: String(product.name ?? ''),
              originalQty: diff,
              unitUsed: stockUnit,
              convertedQty: diff,
              positionCode: item.positionCode,
              details: `Contagem "${countName}" | Sistema: ${liveBalance} -> Contado: ${item.countedQty} | Justificativa: ${item.reason}`,
            });
            docsToWrite.push({ col: COLLECTIONS.auditLogs, id: auditDoc.id, data: auditDoc });
          } else {
            direction = 'exit';
            const takeUnitsTotal = roundUnits(Math.abs(diffUnits));
            const takeQty = roundUnitsToBoxes(takeUnitsTotal, safePerBox);
            let remainingToTakeUnits = takeUnitsTotal;
            const allocations: Array<{
              lotId: string;
              lotNumber?: string;
              positionCode: string;
              expiryDate: string;
              qtyBoxes: number;
              qtyUnits: number;
              entryType?: string;
            }> = [];

            for (const lot of lots) {
              if (remainingToTakeUnits <= UNITS_EPSILON) break;
              const takeUnits = roundUnits(Math.min(lot.remainingQtyUnits, remainingToTakeUnits));
              const takeBoxes = roundUnitsToBoxes(takeUnits, safePerBox);
              const nextRemUnits = roundUnits(lot.remainingQtyUnits - takeUnits);
              lot.remainingQtyUnits = nextRemUnits <= UNITS_EPSILON ? 0 : nextRemUnits;
              lot.remainingQtyBoxes = roundUnitsToBoxes(lot.remainingQtyUnits, safePerBox);
              lot.dirty = true;

              allocations.push({
                lotId: lot.id,
                lotNumber: lot.lotNumber || undefined,
                positionCode: item.positionCode,
                expiryDate: lot.expiryDate,
                qtyBoxes: takeBoxes,
                qtyUnits: takeUnits,
                entryType: lot.entryType || undefined,
              });
              remainingToTakeUnits = roundUnits(remainingToTakeUnits - takeUnits);
            }

            const primaryExpiry = allocations.find((a) => a.expiryDate)?.expiryDate || '';
            movementId = crypto.randomUUID();

            docsToWrite.push({
              col: COLLECTIONS.exits,
              id: movementId,
              data: {
                id: movementId,
                clientRequestId: `adj_${countId}_${movementId}`,
                exitDate: todayStr,
                productId: item.productId,
                exitCodeSnapshot: String(product.exitCode ?? ''),
                eanSnapshot: String(product.ean ?? ''),
                productNameSnapshot: String(product.name ?? ''),
                originalQty: takeQty,
                unitUsed: stockUnit,
                conversionFactor: 1,
                convertedQty: takeQty,
                convertedUnits: takeUnitsTotal,
                lotNumber: '',
                manufactureDate: '',
                expiryDate: primaryExpiry,
                lotAllocations: allocations.map((a) => ({
                  lotId: a.lotId,
                  ...(a.lotNumber ? { lotNumber: a.lotNumber } : {}),
                  positionCode: a.positionCode,
                  expiryDate: a.expiryDate,
                  qtyBoxes: a.qtyBoxes,
                  qtyUnits: a.qtyUnits,
                  ...(a.entryType ? { entryType: a.entryType } : {}),
                })),
                exitType: 'Ajuste',
                stockPool: 'normal',
                positionCode: item.positionCode,
                invoiceNumber: '',
                xmlImportId: '',
                accessKey: '',
                xmlProductCode: '',
                notes: adjNote,
                negativeAuthorized: false,
                negativeJustification: '',
                status: 'Confirmada',
                reversalReason: '',
                reversedBy: '',
                reversedAt: '',
                userId: req.user!.id,
                userName: req.user!.name,
                createdAt: now,
              },
            });

            bal.totalExitsUnits = roundUnits(bal.totalExitsUnits + takeUnitsTotal);
            bal.currentBalanceUnits = roundUnits(bal.totalEntriesUnits - bal.totalExitsUnits);
            bal.totalExits = roundUnitsToBoxes(bal.totalExitsUnits, safePerBox);
            bal.currentBalance = roundUnitsToBoxes(bal.currentBalanceUnits, safePerBox);
            if (posInfo) {
              posInfo.totalLotBoxes = roundBoxes(Math.max(0, posInfo.totalLotBoxes - takeQty));
              posInfo.totalLotUnits = roundUnits(Math.max(0, posInfo.totalLotUnits - takeUnitsTotal));
            }

            const auditDoc = buildAuditLogDoc({
              userId: req.user!.id,
              userName: req.user!.name,
              operationType: 'AJUSTE_INVENTARIO_SAIDA',
              entityType: 'exit',
              entityId: movementId,
              productName: String(product.name ?? ''),
              originalQty: takeQty,
              unitUsed: stockUnit,
              convertedQty: takeQty,
              positionCode: item.positionCode,
              details: `Contagem "${countName}" | Sistema: ${liveBalance} -> Contado: ${item.countedQty} | Justificativa: ${item.reason}`,
            });
            docsToWrite.push({ col: COLLECTIONS.auditLogs, id: auditDoc.id, data: auditDoc });
          }

          const adjId = crypto.randomUUID();
          const adjDoc = {
            id: adjId,
            countId,
            productId: item.productId,
            productName: String(product.name ?? ''),
            positionCode: item.positionCode,
            systemQtyBefore: liveBalance,
            countedQty: item.countedQty,
            differenceQty: diff,
            adjustmentDirection: direction,
            movementId,
            reason: item.reason,
            userId: req.user!.id,
            userName: req.user!.name,
            createdAt: now,
          };
          docsToWrite.push({ col: COLLECTIONS.stockAdjustments, id: adjId, data: adjDoc });

          applied.push({
            id: adjId,
            productId: item.productId,
            productName: String(product.name ?? ''),
            positionCode: item.positionCode,
            systemQtyBefore: liveBalance,
            countedQty: item.countedQty,
            differenceQty: diff,
            adjustmentDirection: direction,
            movementId,
            reason: item.reason,
          });
        }

        // WRITE PHASE
        for (const lot of lotsById.values()) {
          if (lot.dirty) {
            tx.update(db.collection(COLLECTIONS.stockLots).doc(lot.id), {
              remainingQtyUnits: lot.remainingQtyUnits,
              remainingQtyBoxes: lot.remainingQtyBoxes,
              updatedAt: now,
            });
          }
        }
        for (const w of docsToWrite) {
          tx.set(db.collection(w.col).doc(w.id), w.data);
        }
        for (const [pid, bal] of balMap.entries()) {
          tx.set(db.collection(COLLECTIONS.stockBalances).doc(`${pid}__normal`), {
            productId: bal.productId,
            stockPool: bal.stockPool,
            totalEntriesUnits: bal.totalEntriesUnits,
            totalExitsUnits: bal.totalExitsUnits,
            currentBalanceUnits: bal.currentBalanceUnits,
            totalEntries: bal.totalEntries,
            totalExits: bal.totalExits,
            currentBalance: bal.currentBalance,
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

        return applied;
      });

      res.status(201).json({
        adjustedCount: createdAdjustments.length,
        adjustments: createdAdjustments,
      });
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : 'Erro ao aplicar ajuste de estoque.';
      if (msg.startsWith('NOT_FOUND:')) {
        res.status(404).json({ error: msg.slice(10) });
        return;
      }
      res.status(400).json({ error: msg });
    }
  })
);
