import {pricesForWrite} from '../../shared/productValues.ts';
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
  getDocUnits,
  normalizePos,
  commitInChunks,
  buildAuditLogDoc,
  computeNextPositionStatus,
} from '../database.ts';
import {
  type AuthedRequest,
  type EntryTypeBalanceSummary,
  type StockPool,
  asyncHandler,
  requireAuth,
  requireRole,
  getSettingNumber,
  mapProductRow,
  sortLotsFEFO,
  normalizeCategoryName,
  normalizeStockPool,
} from '../helpers.ts';

export const productRouter = express.Router();

// ==================== PRODUCTS ====================

productRouter.get(
  '/products',
  requireAuth,
  asyncHandler(async (_req: AuthedRequest, res: Response) => {
    const [prodSnap, balSnap, lotsSnap] = await Promise.all([
      db.collection(COLLECTIONS.products).get(),
      db.collection(COLLECTIONS.stockBalances).get(),
      db.collection(COLLECTIONS.stockLots).where('remainingQtyBoxes', '>', 0).get(),
    ]);

    const prodPerBoxMap = new Map<string, number>();
    for (const d of prodSnap.docs) {
      const p = d.data() as Record<string, unknown>;
      const pid = String(p.id ?? d.id);
      const q = Number(p.qtyPerBox ?? 1);
      prodPerBoxMap.set(pid, Number.isFinite(q) && q > 0 ? q : 1);
    }

    const normalMap = new Map<
      string,
      {
        totalEntries: number;
        totalExits: number;
        currentBalance: number;
        totalEntriesUnits?: number;
        totalExitsUnits?: number;
        currentBalanceUnits?: number;
      }
    >();
    const improperMap = new Map<string, { currentBalance: number; currentBalanceUnits?: number }>();
    const resaleMap = new Map<string, { currentBalance: number; currentBalanceUnits?: number }>();

    for (const d of balSnap.docs) {
      const b = d.data() as {
        productId: string;
        stockPool: string;
        totalEntries?: number;
        totalExits?: number;
        currentBalance?: number;
        totalEntriesUnits?: number;
        totalExitsUnits?: number;
        currentBalanceUnits?: number;
      };
      const pool = normalizeStockPool(b.stockPool);
      if (pool === 'improper') {
        improperMap.set(b.productId, {
          currentBalance: Number(b.currentBalance ?? 0),
          currentBalanceUnits: b.currentBalanceUnits !== undefined ? Number(b.currentBalanceUnits) : undefined,
        });
      } else if (pool === 'resale') {
        resaleMap.set(b.productId, {
          currentBalance: Number(b.currentBalance ?? 0),
          currentBalanceUnits: b.currentBalanceUnits !== undefined ? Number(b.currentBalanceUnits) : undefined,
        });
      } else {
        normalMap.set(b.productId, {
          totalEntries: Number(b.totalEntries ?? 0),
          totalExits: Number(b.totalExits ?? 0),
          currentBalance: Number(b.currentBalance ?? 0),
          totalEntriesUnits: b.totalEntriesUnits !== undefined ? Number(b.totalEntriesUnits) : undefined,
          totalExitsUnits: b.totalExitsUnits !== undefined ? Number(b.totalExitsUnits) : undefined,
          currentBalanceUnits: b.currentBalanceUnits !== undefined ? Number(b.currentBalanceUnits) : undefined,
        });
      }
    }

    const needsEntryTypeFallback = lotsSnap.docs.some((d) => {
      const l = d.data() as Record<string, unknown>;
      return !String(l.entryType ?? '').trim() && Boolean(l.entryId);
    });
    const entryTypeById = new Map<string, string>();
    if (needsEntryTypeFallback) {
      const entriesTypeSnap = await db.collection(COLLECTIONS.entries).select('id', 'entryType').get();
      for (const d of entriesTypeSnap.docs) {
        const e = d.data() as { id?: string; entryType?: string };
        const et = String(e.entryType ?? '').trim();
        if (et) {
          entryTypeById.set(String(e.id ?? d.id), et);
        }
      }
    }

    const expirySets = new Map<string, Set<string>>();
    const entryTypeAgg = new Map<string, Map<string, { entryType: string; stockPool: StockPool; remainingQtyUnits: number }>>();

    for (const d of lotsSnap.docs) {
      const l = d.data() as Record<string, unknown>;
      const pid = String(l.productId ?? '').trim();
      if (!pid) continue;
      const pool = normalizeStockPool(l.stockPool);
      const safePerBox = prodPerBoxMap.get(pid) ?? 1;
      const remUnits = getDocUnits(l.remainingQtyUnits, l.remainingQtyBoxes, safePerBox);
      if (remUnits <= UNITS_EPSILON) continue;

      if (pool !== 'improper') {
        const exp = String(l.expiryDate ?? '').trim();
        if (exp) {
          let set = expirySets.get(pid);
          if (!set) {
            set = new Set<string>();
            expirySets.set(pid, set);
          }
          set.add(exp);
        }
      }

      const rawEntryType =
        String(l.entryType ?? '').trim() ||
        entryTypeById.get(String(l.entryId ?? '').trim()) ||
        (pool === 'resale' ? 'Estoque GDA' : pool === 'improper' ? 'Impróprios' : 'Não informado');

      let prodAgg = entryTypeAgg.get(pid);
      if (!prodAgg) {
        prodAgg = new Map();
        entryTypeAgg.set(pid, prodAgg);
      }
      const key = `${rawEntryType.toLowerCase()}__${pool}`;
      const existing = prodAgg.get(key);
      if (existing) {
        existing.remainingQtyUnits = roundUnits(existing.remainingQtyUnits + remUnits);
      } else {
        prodAgg.set(key, {
          entryType: rawEntryType,
          stockPool: pool,
          remainingQtyUnits: remUnits,
        });
      }
    }

    const products = prodSnap.docs.filter(d => !d.data().deletedAt)
      .map((d) => {
        const p = d.data() as Record<string, unknown>;
        const pid = String(p.id ?? d.id);
        const safePerBox = prodPerBoxMap.get(pid) ?? 1;
        const dates = Array.from(expirySets.get(pid) ?? []).sort();
        const prodAgg = entryTypeAgg.get(pid);
        const entryTypeBalances: EntryTypeBalanceSummary[] = prodAgg
          ? Array.from(prodAgg.values())
              .filter((item) => item.remainingQtyUnits > UNITS_EPSILON)
              .map((item) => ({
                entryType: item.entryType,
                stockPool: item.stockPool,
                remainingQtyUnits: item.remainingQtyUnits,
                remainingQtyBoxes: roundUnitsToBoxes(item.remainingQtyUnits, safePerBox),
              }))
              .sort((a, b) => a.entryType.localeCompare(b.entryType) || a.stockPool.localeCompare(b.stockPool))
          : [];

        return mapProductRow(
          p,
          normalMap.get(pid),
          improperMap.get(pid),
          resaleMap.get(pid),
          {
            nearestExpiryDate: dates[0] ?? '',
            expiryDates: dates,
          },
          entryTypeBalances
        );
      })
      .sort((a, b) => a.name.localeCompare(b.name));

    res.json({ products });
  })
);

productRouter.get(
  '/products/:id',
  requireAuth,
  asyncHandler(async (req: AuthedRequest, res: Response) => {
    const id = String(req.params.id);
    const [prodSnap, normalSnap, improperSnap, resaleSnap, lotsSnap, entriesSnap, exitsSnap] = await Promise.all([
      db.collection(COLLECTIONS.products).doc(id).get(),
      db.collection(COLLECTIONS.stockBalances).doc(`${id}__normal`).get(),
      db.collection(COLLECTIONS.stockBalances).doc(`${id}__improper`).get(),
      db.collection(COLLECTIONS.stockBalances).doc(`${id}__resale`).get(),
      db.collection(COLLECTIONS.stockLots).where('productId', '==', id).get(),
      db.collection(COLLECTIONS.entries).where('productId', '==', id).get(),
      db.collection(COLLECTIONS.exits).where('productId', '==', id).get(),
    ]);

    if (!prodSnap.exists) {
      res.status(404).json({ error: 'Produto não encontrado.' });
      return;
    }

    const prodData = prodSnap.data() as Record<string, unknown>;
    const qtyPerBox = Number(prodData.qtyPerBox ?? 1);
    const safePerBox = Number.isFinite(qtyPerBox) && qtyPerBox > 0 ? qtyPerBox : 1;
    const entryUnit = String(prodData.entryUnit ?? 'UN');
    const stockUnit = String(prodData.stockUnit ?? 'CX');

    const normalBal = normalSnap.exists
      ? (normalSnap.data() as {
          totalEntries?: number;
          totalExits?: number;
          currentBalance?: number;
          totalEntriesUnits?: number;
          totalExitsUnits?: number;
          currentBalanceUnits?: number;
        })
      : undefined;
    const improperBal = improperSnap.exists
      ? (improperSnap.data() as { currentBalance?: number; currentBalanceUnits?: number })
      : undefined;
    const resaleBal = resaleSnap.exists
      ? (resaleSnap.data() as { currentBalance?: number; currentBalanceUnits?: number })
      : undefined;

    const entryTypeById = new Map<string, string>();
    const entries: Array<Record<string, unknown>> = entriesSnap.docs
      .map((d): Record<string, unknown> => {
        const data = d.data() as Record<string, unknown>;
        const eid = String(data.id ?? d.id);
        const et = String(data.entryType ?? '').trim();
        if (et) entryTypeById.set(eid, et);
        return { ...data, id: eid, stockPool: normalizeStockPool(data.stockPool) };
      })
      .sort(
        (a, b) =>
          String(b.entryDate ?? '').localeCompare(String(a.entryDate ?? '')) ||
          String(b.createdAt ?? '').localeCompare(String(a.createdAt ?? ''))
      );

    const entryTypeAgg = new Map<string, { entryType: string; stockPool: StockPool; remainingQtyUnits: number }>();
    const expirySet = new Set<string>();

    const lots = sortLotsFEFO(
      lotsSnap.docs
        .map((d) => {
          const l = d.data() as Record<string, unknown>;
          const pool = normalizeStockPool(l.stockPool);
          const entryId = String(l.entryId ?? '');
          const entryType =
            String(l.entryType ?? '').trim() ||
            entryTypeById.get(entryId) ||
            (pool === 'resale' ? 'Estoque GDA' : pool === 'improper' ? 'Impróprios' : 'Não informado');
          const initialQtyUnits = getDocUnits(l.initialQtyUnits, l.initialQtyBoxes, safePerBox);
          const remainingQtyUnits = getDocUnits(l.remainingQtyUnits, l.remainingQtyBoxes, safePerBox);
          const remainingQtyBoxes =
            l.remainingQtyUnits !== undefined
              ? roundUnitsToBoxes(remainingQtyUnits, safePerBox)
              : roundBoxes(Number(l.remainingQtyBoxes ?? 0));
          const initialQtyBoxes =
            l.initialQtyUnits !== undefined
              ? roundUnitsToBoxes(initialQtyUnits, safePerBox)
              : roundBoxes(Number(l.initialQtyBoxes ?? 0));

          return {
            id: String(l.id ?? d.id),
            productId: String(l.productId ?? ''),
            entryUnit,
            stockUnit,
            qtyPerBox: safePerBox,
            positionCode: String(l.positionCode ?? ''),
            stockPool: pool,
            entryType,
            lotNumber: String(l.lotNumber ?? ''),
            manufactureDate: String(l.manufactureDate ?? ''),
            expiryDate: String(l.expiryDate ?? ''),
            invoiceNumber: String(l.invoiceNumber ?? ''),
            entryId,
            initialQtyBoxes,
            remainingQtyBoxes,
            initialQtyUnits,
            remainingQtyUnits,
            createdAt: String(l.createdAt ?? ''),
          };
        })
        .filter((l) => l.remainingQtyUnits > UNITS_EPSILON || l.remainingQtyBoxes > 0.0001)
    );

    for (const l of lots) {
      if (l.stockPool !== 'improper' && l.expiryDate) {
        expirySet.add(l.expiryDate);
      }
      const key = `${l.entryType.toLowerCase()}__${l.stockPool}`;
      const cur = entryTypeAgg.get(key);
      if (cur) {
        cur.remainingQtyUnits = roundUnits(cur.remainingQtyUnits + l.remainingQtyUnits);
      } else {
        entryTypeAgg.set(key, {
          entryType: l.entryType,
          stockPool: l.stockPool,
          remainingQtyUnits: l.remainingQtyUnits,
        });
      }
    }

    const entryTypeBalances: EntryTypeBalanceSummary[] = Array.from(entryTypeAgg.values())
      .filter((item) => item.remainingQtyUnits > UNITS_EPSILON)
      .map((item) => ({
        entryType: item.entryType,
        stockPool: item.stockPool,
        remainingQtyUnits: item.remainingQtyUnits,
        remainingQtyBoxes: roundUnitsToBoxes(item.remainingQtyUnits, safePerBox),
      }))
      .sort((a, b) => a.entryType.localeCompare(b.entryType) || a.stockPool.localeCompare(b.stockPool));

    const exits = exitsSnap.docs
      .map((d) => {
        const x = d.data() as Record<string, unknown>;
        return {
          ...x,
          id: String(x.id ?? d.id),
          stockPool: normalizeStockPool(x.stockPool),
          negativeAuthorized: Boolean(x.negativeAuthorized),
          lotAllocations: Array.isArray(x.lotAllocations)
            ? x.lotAllocations
            : typeof x.lotAllocations === 'string'
            ? JSON.parse(x.lotAllocations || '[]')
            : [],
        };
      })
      .sort(
        (a, b) =>
          String((b as Record<string, unknown>).exitDate ?? '').localeCompare(
            String((a as Record<string, unknown>).exitDate ?? '')
          ) ||
          String((b as Record<string, unknown>).createdAt ?? '').localeCompare(
            String((a as Record<string, unknown>).createdAt ?? '')
          )
      );

    const expiryDates = Array.from(expirySet).sort();

    res.json({
      product: mapProductRow(
        prodData,
        normalBal,
        improperBal,
        resaleBal,
        { nearestExpiryDate: expiryDates[0] ?? '', expiryDates },
        entryTypeBalances
      ),
      lots,
      entries,
      exits,
    });
  })
);

export async function insertProductsBatchFirestore(
  rawItems: Array<Record<string, unknown>>,
  user: { id: string; name: string },
  options: { checkDuplicateEntryCode?: boolean } = {}
): Promise<{
  created: ReturnType<typeof mapProductRow>[];
  errors: Array<{ rowIndex: number; message: string }>;
  duplicateProduct?: ReturnType<typeof mapProductRow>;
}> {
  const errors: Array<{ rowIndex: number; message: string }> = [];
  const seenEan = new Set<string>();
  const seenEntryCode = new Set<string>();
  let firstDuplicateProduct: ReturnType<typeof mapProductRow> | undefined;

  const [existingProdsSnap, existingCatsSnap] = await Promise.all([
    db.collection(COLLECTIONS.products).get(),
    db.collection(COLLECTIONS.categories).get(),
  ]);

  const existingByEan = new Map<string, ReturnType<typeof mapProductRow>>();
  const existingByEntryCode = new Map<string, ReturnType<typeof mapProductRow>>();
  for (const d of existingProdsSnap.docs) {
    const data = d.data() as Record<string, unknown>;
    const mapped = mapProductRow({ ...data, id: String(data.id ?? d.id) });
    const ean = String(data.ean ?? '').trim().toUpperCase();
    if (ean && !existingByEan.has(ean)) existingByEan.set(ean, mapped);
    const entryCode = String(data.entryCode ?? '').trim().toUpperCase();
    if (entryCode && !existingByEntryCode.has(entryCode)) existingByEntryCode.set(entryCode, mapped);
  }

  const existingCatMap = new Map<string, string>();
  for (const d of existingCatsSnap.docs) {
    const catName = normalizeCategoryName(String(d.data().name ?? ''));
    if (catName) existingCatMap.set(catName.toLowerCase(), catName);
  }

  const normalizedItems: Array<{
    pricePerUnit:number|null;pricePerBox:number|null;
    id: string;
    entryCode: string;
    exitCode: string;
    ean: string;
    name: string;
    category: string;
    entryUnit: string;
    stockUnit: string;
    qtyPerBox: number;
    minStock: number;
    status: 'Ativo' | 'Inativo';
  }> = [];

  rawItems.forEach((item, idx) => {
    const rowMsgs: string[] = [];
    const entryCode = String(item.entryCode ?? '').trim();
    const exitCode = String(item.exitCode ?? '').trim();
    const eanRaw = String(item.ean ?? '').trim();
    const name = String(item.name ?? '').trim().toUpperCase();
    const rawCategory = normalizeCategoryName(String(item.category ?? 'DIVERSOS')) || 'DIVERSOS';
    const category = existingCatMap.get(rawCategory.toLowerCase()) ?? rawCategory;
    const entryUnit = String(item.entryUnit ?? 'UN').trim().toUpperCase() || 'UN';
    const stockUnit = String(item.stockUnit ?? 'CX').trim().toUpperCase() || 'CX';
    const rawQty = Number(item.qtyPerBox);
    const qtyPerBox = entryUnit === stockUnit && (!item.qtyPerBox || rawQty === 0) ? 1 : rawQty;
    const minStock = Number(item.minStock ?? 0);
    const status = String(item.status ?? 'Ativo') === 'Inativo' ? 'Inativo' : 'Ativo';

    let prices={pricePerUnit:null,pricePerBox:null} as {pricePerUnit:number|null;pricePerBox:number|null};
    try{prices=pricesForWrite(item,qtyPerBox);}catch(e){rowMsgs.push(e instanceof Error?e.message:'Valor inválido.');}
    if (!entryCode && !exitCode && !eanRaw) {
      rowMsgs.push('Informe ao menos um identificador (EAN, Código de Caixa ou Cód. Saída)');
    }
    if (!name) rowMsgs.push('Descrição / nome do produto obrigatório');
    if (!Number.isFinite(qtyPerBox) || qtyPerBox <= 0) {
      rowMsgs.push('Quantidade por caixa deve ser maior que zero');
    }
    if (entryUnit === stockUnit && qtyPerBox !== 1) {
      rowMsgs.push(`Quando unidade de entrada é ${stockUnit}, o fator deve ser 1`);
    }
    if (!Number.isFinite(minStock) || minStock < 0) {
      rowMsgs.push('Estoque mínimo inválido');
    }

    if (eanRaw) {
      const upper = eanRaw.toUpperCase();
      const dupProd = existingByEan.get(upper);
      if (dupProd || seenEan.has(upper)) {
        rowMsgs.push(
          dupProd
            ? `EAN "${eanRaw}" já está cadastrado no produto "${dupProd.name}"`
            : `EAN "${eanRaw}" duplicado`
        );
        if (dupProd && !firstDuplicateProduct) firstDuplicateProduct = dupProd;
      }
      seenEan.add(upper);
    }

    if (options.checkDuplicateEntryCode && entryCode) {
      const upperCode = entryCode.toUpperCase();
      const dupProd = existingByEntryCode.get(upperCode);
      if (dupProd || seenEntryCode.has(upperCode)) {
        rowMsgs.push(
          dupProd
            ? `Código de Entrada "${entryCode}" já está cadastrado no produto "${dupProd.name}"`
            : `Código de Entrada "${entryCode}" duplicado`
        );
        if (dupProd && !firstDuplicateProduct) firstDuplicateProduct = dupProd;
      }
      seenEntryCode.add(upperCode);
    }

    if (rowMsgs.length > 0) {
      errors.push({ rowIndex: idx, message: rowMsgs.join('; ') });
    } else {
      normalizedItems.push({
        ...prices,
        id: crypto.randomUUID(),
        entryCode,
        exitCode,
        ean: eanRaw,
        name,
        category,
        entryUnit,
        stockUnit,
        qtyPerBox,
        minStock,
        status,
      });
    }
  });

  if (errors.length > 0) {
    return { created: [], errors, duplicateProduct: firstDuplicateProduct };
  }

  const now = new Date().toISOString();
  const newCategories: Array<{ id: string; name: string }> = [];
  for (const p of normalizedItems) {
    const catKey = p.category.toLowerCase();
    if (!existingCatMap.has(catKey)) {
      existingCatMap.set(catKey, p.category);
      newCategories.push({ id: crypto.randomUUID(), name: p.category });
    }
  }

  const ops: Array<(batch: Store.WriteBatch) => void> = [];
  for (const c of newCategories) {
    ops.push((b) =>
      b.set(db.collection(COLLECTIONS.categories).doc(c.id), {
        id: c.id,
        name: c.name,
        description: '',
        active: true,
      })
    );
  }

  for (const p of normalizedItems) {
    ops.push((b) =>
      b.set(db.collection(COLLECTIONS.products).doc(p.id), {
        id: p.id,
        entryCode: p.entryCode,
        exitCode: p.exitCode,
        ean: p.ean,
        name: p.name,
        category: p.category,
        entryUnit: p.entryUnit,
        stockUnit: p.stockUnit,
        qtyPerBox: p.qtyPerBox,
        pricePerUnit: p.pricePerUnit,
        pricePerBox: p.pricePerBox,
        minStock: p.minStock,
        status: p.status,
        createdAt: now,
        updatedAt: now,
      })
    );
    ops.push((b) =>
      b.set(db.collection(COLLECTIONS.stockBalances).doc(`${p.id}__normal`), {
        productId: p.id,
        stockPool: 'normal',
        totalEntries: 0,
        totalExits: 0,
        currentBalance: 0,
        totalEntriesUnits: 0,
        totalExitsUnits: 0,
        currentBalanceUnits: 0,
        updatedAt: now,
      })
    );
    ops.push((b) =>
      b.set(db.collection(COLLECTIONS.stockBalances).doc(`${p.id}__improper`), {
        productId: p.id,
        stockPool: 'improper',
        totalEntries: 0,
        totalExits: 0,
        currentBalance: 0,
        totalEntriesUnits: 0,
        totalExitsUnits: 0,
        currentBalanceUnits: 0,
        updatedAt: now,
      })
    );
    ops.push((b) =>
      b.set(db.collection(COLLECTIONS.stockBalances).doc(`${p.id}__resale`), {
        productId: p.id,
        stockPool: 'resale',
        totalEntries: 0,
        totalExits: 0,
        currentBalance: 0,
        totalEntriesUnits: 0,
        totalExitsUnits: 0,
        currentBalanceUnits: 0,
        updatedAt: now,
      })
    );
    const auditDoc = buildAuditLogDoc({
      userId: user.id,
      userName: user.name,
      operationType: 'CADASTRO_PRODUTO',
      entityType: 'product',
      entityId: p.id,
      productName: p.name,
      details: `EAN: ${p.ean || '-'} | Entrada: ${p.entryCode || '-'} | Saída: ${p.exitCode || '-'} | Fator: ${p.qtyPerBox} ${p.entryUnit}/${p.stockUnit}`,
    });
    ops.push((b) => b.set(db.collection(COLLECTIONS.auditLogs).doc(auditDoc.id), auditDoc));
  }

  await commitInChunks(ops, 400);

  const created = normalizedItems.map((p) =>
    mapProductRow(
      {
        ...p,
        createdAt: now,
        updatedAt: now,
      },
      { totalEntries: 0, totalExits: 0, currentBalance: 0, totalEntriesUnits: 0, totalExitsUnits: 0, currentBalanceUnits: 0 },
      { currentBalance: 0, currentBalanceUnits: 0 },
      { currentBalance: 0, currentBalanceUnits: 0 }
    )
  );

  return { created, errors: [] };
}

productRouter.post(
  '/products',
  requireAuth,
  requireRole(['admin', 'operador']),
  asyncHandler(async (req: AuthedRequest, res: Response) => {
    const checkDuplicateEntryCode = Boolean(req.body?.checkDuplicateEntryCode);
    const result = await insertProductsBatchFirestore([req.body], req.user!, { checkDuplicateEntryCode });
    if (result.errors.length > 0) {
      const statusCode = result.duplicateProduct ? 409 : 400;
      res.status(statusCode).json({
        error: result.errors[0].message,
        errors: result.errors,
        ...(result.duplicateProduct ? { duplicateProduct: result.duplicateProduct } : {}),
      });
      return;
    }
    res.status(201).json({ product: result.created[0] });
  })
);

productRouter.post(
  '/products/batch',
  requireAuth,
  requireRole(['admin', 'operador']),
  asyncHandler(async (req: AuthedRequest, res: Response) => {
    const items = Array.isArray(req.body?.items) ? req.body.items : [];
    if (items.length === 0) {
      res.status(400).json({ error: 'Nenhum produto enviado para cadastro.' });
      return;
    }
    const result = await insertProductsBatchFirestore(items, req.user!);
    if (result.errors.length > 0) {
      res.status(400).json({
        error: `Foram encontrados ${result.errors.length} erro(s) de validação. Nenhum registro foi salvo.`,
        errors: result.errors,
      });
      return;
    }
    res.status(201).json({ created: result.created, count: result.created.length });
  })
);

productRouter.put(
  '/products/:id',
  requireAuth,
  requireRole(['admin', 'operador']),
  asyncHandler(async (req: AuthedRequest, res: Response) => {
    const id = String(req.params.id);
    const prodRef = db.collection(COLLECTIONS.products).doc(id);
    const existingSnap = await prodRef.get();
    if (!existingSnap.exists) {
      res.status(404).json({ error: 'Produto não encontrado.' });
      return;
    }
    const existing = existingSnap.data() as Record<string, unknown>;

    const body = req.body ?? {};
    const entryCode =
      body.entryCode !== undefined ? String(body.entryCode ?? '').trim() : String(existing.entryCode ?? '').trim();
    const exitCode =
      body.exitCode !== undefined ? String(body.exitCode ?? '').trim() : String(existing.exitCode ?? '').trim();
    const ean = body.ean !== undefined ? String(body.ean ?? '').trim() : String(existing.ean ?? '').trim();
    const name = String(body.name ?? existing.name ?? '').trim().toUpperCase();
    const category = normalizeCategoryName(String(body.category ?? existing.category ?? '')) || 'DIVERSOS';
    const entryUnit = String(body.entryUnit ?? existing.entryUnit ?? 'UN').trim().toUpperCase();
    const stockUnit = 'CX';
    const qtyPerBox = Number(body.qtyPerBox ?? existing.qtyPerBox);
    const minStock = Number(body.minStock ?? existing.minStock ?? 0);
    const status = String(body.status ?? existing.status) === 'Inativo' ? 'Inativo' : 'Ativo';

    if ((!entryCode && !exitCode && !ean) || !name || !Number.isFinite(qtyPerBox) || qtyPerBox <= 0) {
      res.status(400).json({
        error: 'Informe nome, fator > 0 e ao menos um identificador (EAN, Código de Caixa ou Cód. Saída).',
      });
      return;
    }
    if (entryUnit === stockUnit && qtyPerBox !== 1) {
      res.status(400).json({
        error: `Quando a unidade de entrada é ${stockUnit}, a quantidade por caixa deve ser 1.`,
      });
      return;
    }

    if (ean) {
      const allProdsSnap = await db.collection(COLLECTIONS.products).get();
      const dupEan = allProdsSnap.docs.some(
        (d) => d.id !== id && String(d.data().ean ?? '').trim().toUpperCase() === ean.toUpperCase()
      );
      if (dupEan) {
        res.status(400).json({ error: `EAN "${ean}" já pertence a outro produto.` });
        return;
      }
    }

    let prices;try{prices=pricesForWrite(body,qtyPerBox,existing);}catch(e){res.status(400).json({error:e instanceof Error?e.message:'Valor inválido.'});return;}
    const now = new Date().toISOString();
    const auditDoc = buildAuditLogDoc({
      userId: req.user!.id,
      userName: req.user!.name,
      operationType: 'EDICAO_PRODUTO',
      entityType: 'product',
      entityId: id,
      productName: name,
      details: `Cadastro atualizado (EAN: ${ean || '-'} | Fator atual: ${qtyPerBox} ${entryUnit}/${stockUnit}). Histórico preservado.`,
    });

    await db.runTransaction(async (tx) => {
      tx.update(prodRef, {
        ...prices,
        entryCode,
        exitCode,
        ean,
        name,
        category,
        entryUnit,
        stockUnit,
        qtyPerBox,
        minStock,
        status,
        updatedAt: now,
      });
      tx.set(db.collection(COLLECTIONS.auditLogs).doc(auditDoc.id), auditDoc);
    });

    res.json({ ok: true });
  })
);

// ==================== LOTS & EXPIRY ====================

productRouter.get(
  '/lots/expiry',
  requireAuth,
  asyncHandler(async (_req: AuthedRequest, res: Response) => {
    const [alert1, alert2, alert3, lotsSnap, prodSnap] = await Promise.all([
      getSettingNumber('expiry_alert_1', 30),
      getSettingNumber('expiry_alert_2', 60),
      getSettingNumber('expiry_alert_3', 90),
      db.collection(COLLECTIONS.stockLots).where('remainingQtyBoxes', '>', 0).get(),
      db.collection(COLLECTIONS.products).get(),
    ]);

    const prodById = new Map<string, Record<string, unknown>>();
    for (const d of prodSnap.docs) {
      const p = d.data() as Record<string, unknown>;
      prodById.set(String(p.id ?? d.id), p);
    }

    const needsEntryTypeFallback = lotsSnap.docs.some((d) => {
      const l = d.data() as Record<string, unknown>;
      return !String(l.entryType ?? '').trim() && Boolean(l.entryId);
    });
    const entryTypeById = new Map<string, string>();
    if (needsEntryTypeFallback) {
      const entriesTypeSnap = await db.collection(COLLECTIONS.entries).select('id', 'entryType').get();
      for (const d of entriesTypeSnap.docs) {
        const e = d.data() as { id?: string; entryType?: string };
        const et = String(e.entryType ?? '').trim();
        if (et) entryTypeById.set(String(e.id ?? d.id), et);
      }
    }

    const todayStr = new Date().toISOString().slice(0, 10);
    const todayMidnight = new Date(`${todayStr}T00:00:00Z`).getTime();

    const lots = sortLotsFEFO(
      lotsSnap.docs.map((d) => {
        const l = d.data() as Record<string, unknown>;
        const pid = String(l.productId ?? '');
        const p = prodById.get(pid);
        const qtyPerBox = Number(p?.qtyPerBox ?? 1);
        const safePerBox = Number.isFinite(qtyPerBox) && qtyPerBox > 0 ? qtyPerBox : 1;
        const exp = String(l.expiryDate ?? '');
        let daysUntilExpiry: number | null = null;
        if (exp) {
          const t = new Date(`${exp}T00:00:00Z`).getTime();
          if (!Number.isNaN(t)) {
            daysUntilExpiry = Math.ceil((t - todayMidnight) / (1000 * 60 * 60 * 24));
          }
        }
        const pool = normalizeStockPool(l.stockPool);
        const entryId = String(l.entryId ?? '');
        const entryType =
          String(l.entryType ?? '').trim() ||
          entryTypeById.get(entryId) ||
          (pool === 'resale' ? 'Estoque GDA' : pool === 'improper' ? 'Impróprios' : 'Não informado');
        const initialQtyUnits = getDocUnits(l.initialQtyUnits, l.initialQtyBoxes, safePerBox);
        const remainingQtyUnits = getDocUnits(l.remainingQtyUnits, l.remainingQtyBoxes, safePerBox);
        const initialQtyBoxes =
          l.initialQtyUnits !== undefined
            ? roundUnitsToBoxes(initialQtyUnits, safePerBox)
            : roundBoxes(Number(l.initialQtyBoxes ?? 0));
        const remainingQtyBoxes =
          l.remainingQtyUnits !== undefined
            ? roundUnitsToBoxes(remainingQtyUnits, safePerBox)
            : roundBoxes(Number(l.remainingQtyBoxes ?? 0));

        return {
          id: String(l.id ?? d.id),
          productId: pid,
          productName: String(p?.name ?? ''),
          entryCode: String(p?.entryCode ?? ''),
          exitCode: String(p?.exitCode ?? ''),
          ean: String(p?.ean ?? ''),
          category: String(p?.category ?? ''),
          entryUnit: String(p?.entryUnit ?? 'UN'),
          stockUnit: String(p?.stockUnit ?? 'CX'),
          qtyPerBox: safePerBox,
          positionCode: String(l.positionCode ?? ''),
          stockPool: pool,
          entryType,
          lotNumber: String(l.lotNumber ?? ''),
          manufactureDate: String(l.manufactureDate ?? ''),
          expiryDate: exp,
          invoiceNumber: String(l.invoiceNumber ?? ''),
          entryId,
          initialQtyBoxes,
          remainingQtyBoxes,
          initialQtyUnits,
          remainingQtyUnits,
          createdAt: String(l.createdAt ?? ''),
          daysUntilExpiry,
        };
      })
    );

    res.json({ lots, thresholds: { alert1, alert2, alert3 } });
  })
);

// ==================== IMPROPER STOCK ====================

productRouter.get(
  '/improper',
  requireAuth,
  asyncHandler(async (_req: AuthedRequest, res: Response) => {
    const [balSnap, prodSnap, lotsSnap, entriesSnap, exitsSnap] = await Promise.all([
      db.collection(COLLECTIONS.stockBalances).where('stockPool', '==', 'improper').get(),
      db.collection(COLLECTIONS.products).get(),
      db.collection(COLLECTIONS.stockLots).where('remainingQtyBoxes', '>', 0).get(),
      db.collection(COLLECTIONS.entries).where('stockPool', '==', 'improper').get(),
      db.collection(COLLECTIONS.exits).where('stockPool', '==', 'improper').get(),
    ]);

    const prodById = new Map<string, Record<string, unknown>>();
    for (const d of prodSnap.docs) {
      const p = d.data() as Record<string, unknown>;
      prodById.set(String(p.id ?? d.id), p);
    }

    const improperExpirySets = new Map<string, Set<string>>();
    for (const d of lotsSnap.docs) {
      const l = d.data() as { productId?: string; stockPool?: string; expiryDate?: string };
      if (normalizeStockPool(l.stockPool) !== 'improper') continue;
      const pid = String(l.productId ?? '').trim();
      const exp = String(l.expiryDate ?? '').trim();
      if (!pid || !exp) continue;
      let set = improperExpirySets.get(pid);
      if (!set) {
        set = new Set<string>();
        improperExpirySets.set(pid, set);
      }
      set.add(exp);
    }

    const summary = balSnap.docs
      .map((d) => {
        const sb = d.data() as {
          productId: string;
          totalEntries?: number;
          totalExits?: number;
          currentBalance?: number;
          totalEntriesUnits?: number;
          totalExitsUnits?: number;
          currentBalanceUnits?: number;
        };
        const p = prodById.get(sb.productId);
        if (!p) return null;
        const qtyPerBox = Number(p.qtyPerBox ?? 1);
        const safePerBox = Number.isFinite(qtyPerBox) && qtyPerBox > 0 ? qtyPerBox : 1;
        const totalEntriesUnits = getDocUnits(sb.totalEntriesUnits, sb.totalEntries, safePerBox);
        const totalExitsUnits = getDocUnits(sb.totalExitsUnits, sb.totalExits, safePerBox);
        const balanceUnits = getDocUnits(sb.currentBalanceUnits, sb.currentBalance, safePerBox);
        const totalEntries =
          sb.totalEntriesUnits !== undefined
            ? roundUnitsToBoxes(totalEntriesUnits, safePerBox)
            : roundBoxes(Number(sb.totalEntries ?? 0));
        const totalExits =
          sb.totalExitsUnits !== undefined
            ? roundUnitsToBoxes(totalExitsUnits, safePerBox)
            : roundBoxes(Number(sb.totalExits ?? 0));
        const balance =
          sb.currentBalanceUnits !== undefined
            ? roundUnitsToBoxes(balanceUnits, safePerBox)
            : roundBoxes(Number(sb.currentBalance ?? 0));

        if (totalEntries <= 0 && totalExits <= 0 && balance === 0 && balanceUnits === 0) return null;
        const dates = Array.from(improperExpirySets.get(sb.productId) ?? []).sort();
        return {
          id: sb.productId,
          entryCode: String(p.entryCode ?? ''),
          exitCode: String(p.exitCode ?? ''),
          ean: String(p.ean ?? ''),
          name: String(p.name ?? ''),
          category: String(p.category ?? ''),
          entryUnit: String(p.entryUnit ?? 'UN'),
          stockUnit: String(p.stockUnit ?? 'CX'),
          qtyPerBox: safePerBox,
          totalEntries,
          totalExits,
          balance,
          totalEntriesUnits,
          totalExitsUnits,
          balanceUnits,
          nearestExpiryDate: dates[0] ?? '',
          expiryDates: dates,
        };
      })
      .filter((r): r is NonNullable<typeof r> => r !== null)
      .sort((a, b) => a.name.localeCompare(b.name));

    const history = [
      ...entriesSnap.docs.map((d) => {
        const e = d.data() as Record<string, unknown>;
        const prodId = String(e.productId ?? '');
        const p = prodById.get(prodId);
        return {
          id: String(e.id ?? d.id),
          direction: 'Entrada',
          date: String(e.entryDate ?? ''),
          createdAt: String(e.createdAt ?? ''),
          productId: prodId,
          productName: String(e.productNameSnapshot ?? ''),
          category: String(p?.category ?? ''),
          ean: String(e.eanSnapshot ?? p?.ean ?? ''),
          code: String(e.entryCodeSnapshot ?? ''),
          originalQty: Number(e.originalQty ?? 0),
          unitUsed: String(e.unitUsed ?? ''),
          conversionFactor: Number(e.conversionFactor ?? 1),
          convertedQty: Number(e.convertedQty ?? 0),
          convertedUnits: e.convertedUnits !== undefined ? Number(e.convertedUnits) : undefined,
          type: String(e.entryType ?? ''),
          positionCode: String(e.positionCode ?? ''),
          invoiceNumber: String(e.invoiceNumber ?? ''),
          expiryDate: String(e.expiryDate ?? ''),
          status: String(e.status ?? ''),
          userName: String(e.userName ?? ''),
          notes: String(e.notes ?? ''),
        };
      }),
      ...exitsSnap.docs.map((d) => {
        const x = d.data() as Record<string, unknown>;
        const prodId = String(x.productId ?? '');
        const p = prodById.get(prodId);
        return {
          id: String(x.id ?? d.id),
          direction: 'Saída',
          date: String(x.exitDate ?? ''),
          createdAt: String(x.createdAt ?? ''),
          productId: prodId,
          productName: String(x.productNameSnapshot ?? ''),
          category: String(p?.category ?? ''),
          ean: String(x.eanSnapshot ?? p?.ean ?? ''),
          code: String(x.exitCodeSnapshot ?? ''),
          originalQty: Number(x.originalQty ?? 0),
          unitUsed: String(x.unitUsed ?? ''),
          conversionFactor: Number(x.conversionFactor ?? 1),
          convertedQty: Number(x.convertedQty ?? 0),
          convertedUnits: x.convertedUnits !== undefined ? Number(x.convertedUnits) : undefined,
          type: String(x.exitType ?? ''),
          positionCode: String(x.positionCode ?? ''),
          invoiceNumber: String(x.invoiceNumber ?? ''),
          expiryDate: String(x.expiryDate ?? ''),
          status: String(x.status ?? ''),
          userName: String(x.userName ?? ''),
          notes: String(x.notes ?? ''),
        };
      }),
    ].sort((a, b) => b.date.localeCompare(a.date) || b.createdAt.localeCompare(a.createdAt));

    res.json({ summary, history });
  })
);

// ==================== WAREHOUSE POSITIONS & MAP ====================

productRouter.get(
  '/positions',
  requireAuth,
  asyncHandler(async (_req: AuthedRequest, res: Response) => {
    const [streetsSnap, posSnap, lotsSnap, prodSnap] = await Promise.all([
      db.collection(COLLECTIONS.streets).get(),
      db.collection(COLLECTIONS.warehousePositions).get(),
      db.collection(COLLECTIONS.stockLots).where('remainingQtyBoxes', '>', 0).get(),
      db.collection(COLLECTIONS.products).get(),
    ]);

    const streets = streetsSnap.docs
      .map((d) => {
        const s = d.data() as Record<string, unknown>;
        return {
          code: String(s.code ?? d.id),
          name: String(s.name ?? ''),
          sides: String(s.sides ?? 'E,D'),
          positionsPerSide: Number(s.positionsPerSide ?? 75),
        };
      })
      .sort((a, b) => a.code.localeCompare(b.code));

    const streetNames = new Map(streets.map((s) => [s.code, s.name]));
    const prodById = new Map<string, Record<string, unknown>>();
    for (const d of prodSnap.docs) {
      const p = d.data() as Record<string, unknown>;
      prodById.set(String(p.id ?? d.id), p);
    }

    const posAgg = new Map<
      string,
      {
        totalBoxes: number;
        improperBoxes: number;
        resaleBoxes: number;
        totalUnits: number;
        improperUnits: number;
        resaleUnits: number;
        products: Map<
          string,
          {
            productId: string;
            productName: string;
            entryCode: string;
            exitCode: string;
            qtyBoxes: number;
            qtyUnits: number;
            qtyPerBox: number;
            entryUnit: string;
            stockUnit: string;
            stockPool: StockPool;
            earliestExpiry: string;
          }
        >;
      }
    >();

    for (const d of lotsSnap.docs) {
      const lot = d.data() as Record<string, unknown>;
      const positionCode = String(lot.positionCode ?? '');
      const productId = String(lot.productId ?? '');
      const stockPool = normalizeStockPool(lot.stockPool);
      const p = prodById.get(productId);
      const qtyPerBox = Number(p?.qtyPerBox ?? 1);
      const safePerBox = Number.isFinite(qtyPerBox) && qtyPerBox > 0 ? qtyPerBox : 1;
      const remainingQtyUnits = getDocUnits(lot.remainingQtyUnits, lot.remainingQtyBoxes, safePerBox);
      if (remainingQtyUnits <= UNITS_EPSILON) continue;
      const remainingQtyBoxes = roundUnitsToBoxes(remainingQtyUnits, safePerBox);
      const expiryDate = String(lot.expiryDate ?? '');

      let agg = posAgg.get(positionCode);
      if (!agg) {
        agg = {
          totalBoxes: 0,
          improperBoxes: 0,
          resaleBoxes: 0,
          totalUnits: 0,
          improperUnits: 0,
          resaleUnits: 0,
          products: new Map(),
        };
        posAgg.set(positionCode, agg);
      }

      if (stockPool === 'improper') {
        agg.improperUnits = roundUnits(agg.improperUnits + remainingQtyUnits);
        agg.improperBoxes = roundBoxes(agg.improperBoxes + remainingQtyBoxes);
      } else if (stockPool === 'resale') {
        agg.resaleUnits = roundUnits(agg.resaleUnits + remainingQtyUnits);
        agg.resaleBoxes = roundBoxes(agg.resaleBoxes + remainingQtyBoxes);
      } else {
        agg.totalUnits = roundUnits(agg.totalUnits + remainingQtyUnits);
        agg.totalBoxes = roundBoxes(agg.totalBoxes + remainingQtyBoxes);
      }

      const key = `${productId}_${stockPool}`;
      const existing = agg.products.get(key);
      if (existing) {
        existing.qtyUnits = roundUnits(existing.qtyUnits + remainingQtyUnits);
        existing.qtyBoxes = roundUnitsToBoxes(existing.qtyUnits, safePerBox);
        if (expiryDate && (!existing.earliestExpiry || expiryDate < existing.earliestExpiry)) {
          existing.earliestExpiry = expiryDate;
        }
      } else {
        agg.products.set(key, {
          productId,
          productName: String(p?.name ?? ''),
          entryCode: String(p?.entryCode ?? ''),
          exitCode: String(p?.exitCode ?? ''),
          qtyBoxes: remainingQtyBoxes,
          qtyUnits: remainingQtyUnits,
          qtyPerBox: safePerBox,
          entryUnit: String(p?.entryUnit ?? 'UN'),
          stockUnit: String(p?.stockUnit ?? 'CX'),
          stockPool,
          earliestExpiry: expiryDate,
        });
      }
    }

    const positionsRaw = posSnap.docs
      .map((d) => {
        const p = d.data() as Record<string, unknown>;
        return {
          code: String(p.code ?? d.id),
          streetCode: String(p.streetCode ?? ''),
          side: String(p.side ?? 'E') as 'E' | 'D',
          number: Number(p.number ?? 0),
          status: String(p.status ?? 'Livre') as 'Livre' | 'Ocupada' | 'Verificar',
          statusNote: String(p.statusNote ?? ''),
          updatedAt: String(p.updatedAt ?? ''),
        };
      })
      .sort(
        (a, b) =>
          a.streetCode.localeCompare(b.streetCode) ||
          b.side.localeCompare(a.side) ||
          a.number - b.number
      );

    const positions = positionsRaw.map((p) => {
      const agg = posAgg.get(p.code);
      return {
        ...p,
        streetName: streetNames.get(p.streetCode) ?? `Rua ${p.streetCode}`,
        totalBoxes: agg?.totalBoxes ?? 0,
        improperBoxes: agg?.improperBoxes ?? 0,
        resaleBoxes: agg?.resaleBoxes ?? 0,
        totalUnits: agg?.totalUnits ?? 0,
        improperUnits: agg?.improperUnits ?? 0,
        resaleUnits: agg?.resaleUnits ?? 0,
        productsSummary: agg ? Array.from(agg.products.values()) : [],
      };
    });

    res.json({ streets, positions });
  })
);

productRouter.get(
  '/positions/:code',
  requireAuth,
  asyncHandler(async (req: AuthedRequest, res: Response) => {
    const code = normalizePos(String(req.params.code));
    const posSnap = await db.collection(COLLECTIONS.warehousePositions).doc(code).get();
    if (!posSnap.exists) {
      res.status(404).json({ error: 'Posição não encontrada.' });
      return;
    }
    const posData = posSnap.data() as Record<string, unknown>;
    const streetCode = String(posData.streetCode ?? '');

    const [streetSnap, lotsSnap, entriesSnap, exitsSnap, prodSnap] = await Promise.all([
      db.collection(COLLECTIONS.streets).doc(streetCode).get(),
      db.collection(COLLECTIONS.stockLots).where('positionCode', '==', code).get(),
      db.collection(COLLECTIONS.entries).where('positionCode', '==', code).get(),
      db.collection(COLLECTIONS.exits).where('positionCode', '==', code).get(),
      db.collection(COLLECTIONS.products).get(),
    ]);

    const prodById = new Map<string, Record<string, unknown>>();
    for (const d of prodSnap.docs) {
      const p = d.data() as Record<string, unknown>;
      prodById.set(String(p.id ?? d.id), p);
    }

    const entryTypeById = new Map<string, string>();
    for (const d of entriesSnap.docs) {
      const e = d.data() as { id?: string; entryType?: string };
      const et = String(e.entryType ?? '').trim();
      if (et) entryTypeById.set(String(e.id ?? d.id), et);
    }

    const activeLots = sortLotsFEFO(
      lotsSnap.docs
        .map((d) => {
          const l = d.data() as Record<string, unknown>;
          const p = prodById.get(String(l.productId ?? ''));
          const qtyPerBox = Number(p?.qtyPerBox ?? 1);
          const safePerBox = Number.isFinite(qtyPerBox) && qtyPerBox > 0 ? qtyPerBox : 1;
          const pool = normalizeStockPool(l.stockPool);
          const entryId = String(l.entryId ?? '');
          const entryType =
            String(l.entryType ?? '').trim() ||
            entryTypeById.get(entryId) ||
            (pool === 'resale' ? 'Estoque GDA' : pool === 'improper' ? 'Impróprios' : 'Não informado');
          const remainingQtyUnits = getDocUnits(l.remainingQtyUnits, l.remainingQtyBoxes, safePerBox);
          const remainingQtyBoxes =
            l.remainingQtyUnits !== undefined
              ? roundUnitsToBoxes(remainingQtyUnits, safePerBox)
              : roundBoxes(Number(l.remainingQtyBoxes ?? 0));

          return {
            id: String(l.id ?? d.id),
            productId: String(l.productId ?? ''),
            productName: String(p?.name ?? ''),
            entryCode: String(p?.entryCode ?? ''),
            exitCode: String(p?.exitCode ?? ''),
            entryUnit: String(p?.entryUnit ?? 'UN'),
            stockUnit: String(p?.stockUnit ?? 'CX'),
            qtyPerBox: safePerBox,
            stockPool: pool,
            entryType,
            expiryDate: String(l.expiryDate ?? ''),
            invoiceNumber: String(l.invoiceNumber ?? ''),
            remainingQtyBoxes,
            remainingQtyUnits,
            createdAt: String(l.createdAt ?? ''),
          };
        })
        .filter((l) => l.remainingQtyUnits > UNITS_EPSILON || l.remainingQtyBoxes > 0.0001)
    );

    const entryRows = entriesSnap.docs.map((d) => {
      const e = d.data() as Record<string, unknown>;
      return {
        id: String(e.id ?? d.id),
        direction: 'Entrada',
        date: String(e.entryDate ?? ''),
        createdAt: String(e.createdAt ?? ''),
        productName: String(e.productNameSnapshot ?? ''),
        originalQty: Number(e.originalQty ?? 0),
        unitUsed: String(e.unitUsed ?? ''),
        convertedQty: Number(e.convertedQty ?? 0),
        convertedUnits: e.convertedUnits !== undefined ? Number(e.convertedUnits) : undefined,
        type: String(e.entryType ?? ''),
        stockPool: normalizeStockPool(e.stockPool),
        invoiceNumber: String(e.invoiceNumber ?? ''),
        expiryDate: String(e.expiryDate ?? ''),
        status: String(e.status ?? ''),
        userName: String(e.userName ?? ''),
      };
    });

    const exitRows = exitsSnap.docs.map((d) => {
      const x = d.data() as Record<string, unknown>;
      return {
        id: String(x.id ?? d.id),
        direction: 'Saída',
        date: String(x.exitDate ?? ''),
        createdAt: String(x.createdAt ?? ''),
        productName: String(x.productNameSnapshot ?? ''),
        originalQty: Number(x.originalQty ?? 0),
        unitUsed: String(x.unitUsed ?? ''),
        convertedQty: Number(x.convertedQty ?? 0),
        convertedUnits: x.convertedUnits !== undefined ? Number(x.convertedUnits) : undefined,
        type: String(x.exitType ?? ''),
        stockPool: normalizeStockPool(x.stockPool),
        invoiceNumber: String(x.invoiceNumber ?? ''),
        expiryDate: String(x.expiryDate ?? ''),
        status: String(x.status ?? ''),
        userName: String(x.userName ?? ''),
      };
    });

    const lastEntry =
      entryRows
        .filter((e) => e.status === 'Confirmada')
        .sort((a, b) => b.date.localeCompare(a.date) || b.createdAt.localeCompare(a.createdAt))[0] ?? null;

    const lastExit =
      exitRows
        .filter((x) => x.status === 'Confirmada')
        .sort((a, b) => b.date.localeCompare(a.date) || b.createdAt.localeCompare(a.createdAt))[0] ?? null;

    const history = [...entryRows, ...exitRows]
      .sort((a, b) => b.date.localeCompare(a.date) || b.createdAt.localeCompare(a.createdAt))
      .slice(0, 100);

    res.json({
      position: {
        code: String(posData.code ?? code),
        streetCode,
        streetName: streetSnap.exists ? String(streetSnap.data()?.name ?? `Rua ${streetCode}`) : `Rua ${streetCode}`,
        side: String(posData.side ?? 'E'),
        number: Number(posData.number ?? 0),
        status: String(posData.status ?? 'Livre'),
        statusNote: String(posData.statusNote ?? ''),
        updatedAt: String(posData.updatedAt ?? ''),
      },
      activeLots,
      lastEntry,
      lastExit,
      history,
    });
  })
);

productRouter.patch(
  '/positions/:code',
  requireAuth,
  requireRole(['admin', 'operador']),
  asyncHandler(async (req: AuthedRequest, res: Response) => {
    const code = normalizePos(String(req.params.code));
    const status = String(req.body?.status ?? '');
    const statusNote = String(req.body?.statusNote ?? '').trim();

    if (!['Livre', 'Ocupada', 'Verificar'].includes(status)) {
      res.status(400).json({ error: 'Situação de posição inválida.' });
      return;
    }

    const posRef = db.collection(COLLECTIONS.warehousePositions).doc(code);
    const now = new Date().toISOString();

    try {
      await db.runTransaction(async (tx) => {
        const [posSnap, lotsSnap, exitsSnap] = await Promise.all([
          tx.get(posRef),
          tx.get(db.collection(COLLECTIONS.stockLots).where('positionCode', '==', code)),
          tx.get(db.collection(COLLECTIONS.exits).where('positionCode', '==', code)),
        ]);
        if (!posSnap.exists) throw new Error('NOT_FOUND:Posição não encontrada.');

        let nextStatus = status;
        if (status !== 'Verificar') {
          let totalLotBoxes = 0;
          let totalLotUnits = 0;
          for (const d of lotsSnap.docs) {
            const data = d.data();
            totalLotBoxes += Number(data.remainingQtyBoxes ?? 0);
            if (data.remainingQtyUnits !== undefined && Number.isFinite(Number(data.remainingQtyUnits))) {
              totalLotUnits += Number(data.remainingQtyUnits);
            }
          }
          const hasDeficit = exitsSnap.docs.some(
            (ed) => ed.data().status === 'Confirmada' && Boolean(ed.data().negativeAuthorized)
          );
          nextStatus = computeNextPositionStatus({
            currentStatus: status,
            statusNote,
            totalLotBoxes,
            totalLotUnits: lotsSnap.docs.some((d) => d.data().remainingQtyUnits !== undefined)
              ? totalLotUnits
              : undefined,
            hasNegativeDeficitExit: hasDeficit,
          });
        }

        tx.update(posRef, { status: nextStatus, statusNote, updatedAt: now });

        const auditDoc = buildAuditLogDoc({
          userId: req.user!.id,
          userName: req.user!.name,
          operationType: 'POSICAO',
          entityType: 'position',
          entityId: code,
          positionCode: code,
          details: `Situação atualizada para ${nextStatus}${statusNote ? ` · ${statusNote}` : ''}`,
        });
        tx.set(db.collection(COLLECTIONS.auditLogs).doc(auditDoc.id), auditDoc);
      });

      res.json({ ok: true });
    } catch (err) {
      if (err instanceof Error && err.message.startsWith('NOT_FOUND:')) {
        res.status(404).json({ error: err.message.slice(10) });
        return;
      }
      throw err;
    }
  })
);

productRouter.post(
  '/positions',
  requireAuth,
  requireRole(['admin']),
  asyncHandler(async (req: AuthedRequest, res: Response) => {
    const streetCode = String(req.body?.streetCode ?? '').trim().toUpperCase();
    const side = String(req.body?.side ?? 'E').trim().toUpperCase();
    const number = Number(req.body?.number);

    if (!streetCode || !['E', 'D'].includes(side) || !Number.isInteger(number) || number <= 0) {
      res.status(400).json({ error: 'Informe rua, lado (E/D) e número válido.' });
      return;
    }

    const posCode = `${streetCode}-${side}-${String(number).padStart(2, '0')}`;
    const [streetSnap, posSnap] = await Promise.all([
      db.collection(COLLECTIONS.streets).doc(streetCode).get(),
      db.collection(COLLECTIONS.warehousePositions).doc(posCode).get(),
    ]);

    if (!streetSnap.exists) {
      res.status(400).json({ error: `Rua "${streetCode}" não cadastrada.` });
      return;
    }
    if (posSnap.exists) {
      res.status(400).json({ error: `Posição ${posCode} já existe.` });
      return;
    }

    const now = new Date().toISOString();
    const auditDoc = buildAuditLogDoc({
      userId: req.user!.id,
      userName: req.user!.name,
      operationType: 'POSICAO',
      entityType: 'position',
      entityId: posCode,
      positionCode: posCode,
      details: `Nova posição criada: ${posCode}`,
    });

    await db.runTransaction(async (tx) => {
      tx.set(db.collection(COLLECTIONS.warehousePositions).doc(posCode), {
        code: posCode,
        streetCode,
        side,
        number,
        status: 'Livre',
        statusNote: '',
        updatedAt: now,
      });
      tx.set(db.collection(COLLECTIONS.auditLogs).doc(auditDoc.id), auditDoc);
    });

    res.status(201).json({ code: posCode });
  })
);

// ==================== DYNAMIC PALLETS MAP ====================

productRouter.get(
  '/pallets-map',
  requireAuth,
  asyncHandler(async (req: AuthedRequest, res: Response) => {
    const [lotsSnap, prodSnap, catSnap] = await Promise.all([
      db.collection(COLLECTIONS.stockLots).where('remainingQtyBoxes', '>', 0).get(),
      db.collection(COLLECTIONS.products).get(),
      db.collection(COLLECTIONS.categories).get(),
    ]);

    const prodById = new Map<string, Record<string, unknown>>();
    for (const d of prodSnap.docs) {
      const p = d.data() as Record<string, unknown>;
      prodById.set(String(p.id ?? d.id), p);
    }

    const needsEntryTypeFallback = lotsSnap.docs.some((d) => {
      const l = d.data() as Record<string, unknown>;
      return !String(l.entryType ?? '').trim() && Boolean(l.entryId);
    });
    const entryTypeById = new Map<string, string>();
    if (needsEntryTypeFallback) {
      const entriesTypeSnap = await db.collection(COLLECTIONS.entries).select('id', 'entryType').get();
      for (const d of entriesTypeSnap.docs) {
        const e = d.data() as { id?: string; entryType?: string };
        const et = String(e.entryType ?? '').trim();
        if (et) entryTypeById.set(String(e.id ?? d.id), et);
      }
    }

    const categorySet = new Set<string>();
    for (const d of catSnap.docs) {
      const c = d.data() as { name?: string; active?: boolean };
      if (c.active === false) continue;
      const name = normalizeCategoryName(String(c.name ?? ''));
      if (name) categorySet.add(name);
    }

    interface PalletItemRow {
      lotId: string;
      palletNumber: string;
      productId: string;
      entryCode: string;
      exitCode: string;
      ean: string;
      productName: string;
      category: string;
      entryUnit: string;
      stockUnit: string;
      qtyPerBox: number;
      remainingQtyBoxes: number;
      remainingQtyUnits: number;
      lotNumber: string;
      manufactureDate: string;
      expiryDate: string;
      invoiceNumber: string;
      entryType: string;
      stockPool: StockPool;
      entryId: string;
      createdAt: string;
    }

    const qFilter = String(req.query.q ?? '').trim().toLowerCase();
    const qPalletNorm = qFilter ? normalizePos(qFilter).toLowerCase() : '';
    const categoryFilter = normalizeCategoryName(String(req.query.category ?? ''));
    const stockPoolRaw = String(req.query.stockPool ?? '').trim().toLowerCase();
    const stockPoolFilter: StockPool | '' =
      stockPoolRaw === 'normal' || stockPoolRaw === 'resale' || stockPoolRaw === 'improper'
        ? stockPoolRaw
        : '';

    const palletGroups = new Map<string, PalletItemRow[]>();
    let itemsWithoutPalletCount = 0;

    for (const d of lotsSnap.docs) {
      const l = d.data() as Record<string, unknown>;
      const pid = String(l.productId ?? '').trim();
      if (!pid) continue;
      const p = prodById.get(pid);
      const qtyPerBox = Number(p?.qtyPerBox ?? 1);
      const safePerBox = Number.isFinite(qtyPerBox) && qtyPerBox > 0 ? qtyPerBox : 1;
      const remainingQtyUnits = getDocUnits(l.remainingQtyUnits, l.remainingQtyBoxes, safePerBox);
      if (remainingQtyUnits <= UNITS_EPSILON) continue;

      const palletNumber = normalizePos(String(l.positionCode ?? ''));
      if (!palletNumber) {
        itemsWithoutPalletCount += 1;
        continue;
      }

      const remainingQtyBoxes = roundUnitsToBoxes(remainingQtyUnits, safePerBox);
      const pool = normalizeStockPool(l.stockPool);
      const entryId = String(l.entryId ?? '');
      const entryType =
        String(l.entryType ?? '').trim() ||
        entryTypeById.get(entryId) ||
        (pool === 'resale' ? 'Estoque GDA' : pool === 'improper' ? 'Impróprios' : 'Não informado');
      const category = normalizeCategoryName(String(p?.category ?? '')) || 'DIVERSOS';
      categorySet.add(category);

      if (stockPoolFilter && pool !== stockPoolFilter) continue;
      if (categoryFilter && category !== categoryFilter) continue;

      const item: PalletItemRow = {
        lotId: String(l.id ?? d.id),
        palletNumber,
        productId: pid,
        entryCode: String(p?.entryCode ?? ''),
        exitCode: String(p?.exitCode ?? ''),
        ean: String(p?.ean ?? ''),
        productName: String(p?.name ?? 'PRODUTO NÃO IDENTIFICADO'),
        category,
        entryUnit: String(p?.entryUnit ?? 'UN'),
        stockUnit: String(p?.stockUnit ?? 'CX'),
        qtyPerBox: safePerBox,
        remainingQtyBoxes,
        remainingQtyUnits,
        lotNumber: String(l.lotNumber ?? ''),
        manufactureDate: String(l.manufactureDate ?? ''),
        expiryDate: String(l.expiryDate ?? ''),
        invoiceNumber: String(l.invoiceNumber ?? ''),
        entryType,
        stockPool: pool,
        entryId,
        createdAt: String(l.createdAt ?? ''),
      };

      if (qFilter) {
        const palletDisplay = (/^\d+$/.test(palletNumber) ? `palete ${palletNumber}` : palletNumber).toLowerCase();
        const matchesSearch =
          palletNumber.toLowerCase().includes(qFilter) ||
          (qPalletNorm && palletNumber.toLowerCase().includes(qPalletNorm)) ||
          palletDisplay.includes(qFilter) ||
          item.productName.toLowerCase().includes(qFilter) ||
          item.entryCode.toLowerCase().includes(qFilter) ||
          item.exitCode.toLowerCase().includes(qFilter) ||
          item.ean.toLowerCase().includes(qFilter) ||
          item.lotNumber.toLowerCase().includes(qFilter) ||
          item.invoiceNumber.toLowerCase().includes(qFilter);
        if (!matchesSearch) continue;
      }

      const existing = palletGroups.get(palletNumber);
      if (existing) {
        existing.push(item);
      } else {
        palletGroups.set(palletNumber, [item]);
      }
    }

    const formatPalletDisplay = (num: string): string => (/^\d+$/.test(num) ? `Palete ${num}` : num);

    const comparePalletNumbers = (a: string, b: string): number => {
      const aNum = /^\d+$/.test(a);
      const bNum = /^\d+$/.test(b);
      if (aNum && bNum) return Number(a) - Number(b);
      if (aNum) return -1;
      if (bNum) return 1;
      return a.localeCompare(b, 'pt-BR', { numeric: true });
    };

    const pallets = Array.from(palletGroups.entries())
      .map(([palletNumber, rawItems]) => {
        const items = [...rawItems].sort((a, b) => {
          const nameCmp = a.productName.localeCompare(b.productName, 'pt-BR');
          if (nameCmp !== 0) return nameCmp;
          const aExp = a.expiryDate || '9999-12-31';
          const bExp = b.expiryDate || '9999-12-31';
          if (aExp !== bExp) return aExp.localeCompare(bExp);
          return a.createdAt.localeCompare(b.createdAt);
        });

        let totalBoxes = 0;
        let totalUnits = 0;
        let normalBoxes = 0;
        let normalUnits = 0;
        let resaleBoxes = 0;
        let resaleUnits = 0;
        let improperBoxes = 0;
        let improperUnits = 0;
        const prodIds = new Set<string>();
        const poolsSet = new Set<StockPool>();
        const catsSet = new Set<string>();
        let nearestExpiryDate = '';

        for (const it of items) {
          totalBoxes = roundBoxes(totalBoxes + it.remainingQtyBoxes);
          totalUnits = roundUnits(totalUnits + it.remainingQtyUnits);
          if (it.stockPool === 'resale') {
            resaleBoxes = roundBoxes(resaleBoxes + it.remainingQtyBoxes);
            resaleUnits = roundUnits(resaleUnits + it.remainingQtyUnits);
          } else if (it.stockPool === 'improper') {
            improperBoxes = roundBoxes(improperBoxes + it.remainingQtyBoxes);
            improperUnits = roundUnits(improperUnits + it.remainingQtyUnits);
          } else {
            normalBoxes = roundBoxes(normalBoxes + it.remainingQtyBoxes);
            normalUnits = roundUnits(normalUnits + it.remainingQtyUnits);
          }
          prodIds.add(it.productId);
          poolsSet.add(it.stockPool);
          if (it.category) catsSet.add(it.category);
          if (it.expiryDate && (!nearestExpiryDate || it.expiryDate < nearestExpiryDate)) {
            nearestExpiryDate = it.expiryDate;
          }
        }

        const poolOrder: StockPool[] = ['normal', 'resale', 'improper'];
        const poolsPresent = poolOrder.filter((p) => poolsSet.has(p));

        return {
          palletNumber,
          displayLabel: formatPalletDisplay(palletNumber),
          totalBoxes,
          totalUnits,
          normalBoxes,
          normalUnits,
          resaleBoxes,
          resaleUnits,
          improperBoxes,
          improperUnits,
          productCount: prodIds.size,
          lotCount: items.length,
          poolsPresent,
          categories: Array.from(catsSet).sort((a, b) => a.localeCompare(b, 'pt-BR')),
          nearestExpiryDate,
          items,
        };
      })
      .filter((p) => p.lotCount > 0 && p.totalUnits > UNITS_EPSILON)
      .sort((a, b) => comparePalletNumbers(a.palletNumber, b.palletNumber));

    const summary = {
      activePalletsCount: pallets.length,
      totalActiveLots: pallets.reduce((acc, p) => acc + p.lotCount, 0),
      totalBoxes: roundBoxes(pallets.reduce((acc, p) => acc + p.totalBoxes, 0)),
      totalUnits: roundUnits(pallets.reduce((acc, p) => acc + p.totalUnits, 0)),
      normalBoxes: roundBoxes(pallets.reduce((acc, p) => acc + p.normalBoxes, 0)),
      resaleBoxes: roundBoxes(pallets.reduce((acc, p) => acc + p.resaleBoxes, 0)),
      improperBoxes: roundBoxes(pallets.reduce((acc, p) => acc + p.improperBoxes, 0)),
      itemsWithoutPalletCount,
    };

    const categories = Array.from(categorySet).sort((a, b) => a.localeCompare(b, 'pt-BR'));

    res.json({ pallets, categories, summary });
  })
);



