import express, { type Response } from 'express';
import { registrationDate } from '../registrationDate.ts';
import crypto from 'node:crypto';
import {
  db,
  COLLECTIONS,
  UNITS_EPSILON,
  roundUnits,
  roundUnitsToBoxes,
  computeMovementUnitsAndBoxes,
  getDocUnits,
  normalizePos,
  buildAuditLogDoc,
  computeNextPositionStatus,
  writeAuditLog,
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
  resolveExitStockPool,
  sortLotsFEFO,
} from '../helpers.ts';
import { MAX_XML_FILES_PER_BATCH, normalizeNfeGtin, parseNfeXml } from '../nfeParser.ts';

export const exitConferenceRouter = express.Router();

export type ExitConferenceStatus = 'AGUARDANDO CONFERÊNCIA' | 'EM CONFERÊNCIA' | 'CONCLUÍDA';
export type ExitConferenceItemStatus = 'PENDENTE' | 'FALTAM' | 'EXCESSO' | 'CONFERIDO';

export interface ExitConferenceScanLog {
  scanId: string;
  mode: 'scan' | 'adjust' | 'undo';
  scannedCode: string;
  qty: number;
  unitUsed: string;
  deltaUnits: number;
  beforeUnits: number;
  afterUnits: number;
  expiryDate?: string;
  reason?: string;
  undoesScanId?: string;
  undone?: boolean;
  userId: string;
  userName: string;
  scannedAt: string;
}

export interface ExitConferenceInvoiceMeta {
  invoiceKey: string;
  fileName: string;
  xmlSha256: string;
  accessKey: string;
  invoiceNumber: string;
  series: string;
  issueDate: string;
  issuerName: string;
  issuerDoc: string;
  recipientName: string;
  recipientDoc: string;
  recipientAddress?: string;
  alreadyDispatchedExitIds?: string[];
  sourceXmlImportId?: string;
  addedAt: string;
  addedByName: string;
}

export interface ExitConferenceItemEditLog {
  editedAt: string;
  editedBy: string;
  editedById: string;
  changes: Record<string, { before: unknown; after: unknown }>;
}

export interface ExitConferenceItemDoc {
  stockAlreadyDeducted?: boolean;
  itemId: string;
  itemIndex: number;
  nItem: number;
  source: 'xml' | 'manual';
  invoiceKey: string;
  invoiceNumber: string;
  accessKey: string;
  issueDate: string;
  recipientName: string;
  fileName: string;
  productId: string;
  entryCode: string;
  exitCode: string;
  ean: string;
  xmlProductCode: string;
  productName: string;
  xmlDescription: string;
  entryUnit: string;
  stockUnit: string;
  qtyPerBox: number;
  xmlUnit: string;
  xmlQty: number;
  nfConversionFactor: number;
  nfConvertedQty: number;
  nfConvertedUnits: number;
  originalXmlProductCode: string;
  originalXmlDescription: string;
  originalXmlEan: string;
  originalXmlUnit: string;
  originalXmlQty: number;
  edited?: boolean;
  editHistory?: ExitConferenceItemEditLog[];
  lotNumber: string;
  manufactureDate: string;
  expiryDate: string;
  exitType: string;
  stockPool: StockPool;
  positionCode: string;
  countedQty: number;
  countedBoxes: number;
  countedUnits: number;
  remainingQty: number;
  remainingUnits: number;
  excessQty: number;
  excessUnits: number;
  status: ExitConferenceItemStatus;
  scans: ExitConferenceScanLog[];
}

export interface ExitConferenceHistoryEvent {
  eventId: string;
  type: string;
  statusBefore: string;
  statusAfter: string;
  userId: string;
  userName: string;
  timestamp: string;
  message: string;
}

export interface ExitConferenceUnexpectedScanLog {
  id: string;
  scannedCode: string;
  catalogProductId?: string;
  catalogProductName?: string;
  catalogEntryCode?: string;
  catalogExitCode?: string;
  userId: string;
  userName: string;
  scannedAt: string;
}

export interface ExitConferenceDoc {
  id: string;
  clientRequestId?: string;
  loadNumber: string;
  modality: 'conferencia';
  deliveryMode?: 'conference' | 'direct';
  truckPlate?: string;
  status: ExitConferenceStatus;
  defaultExitType: string;
  defaultStockPool: StockPool;
  defaultPositionCode: string;
  notes: string;
  invoices: ExitConferenceInvoiceMeta[];
  items: ExitConferenceItemDoc[];
  unexpectedScans?: ExitConferenceUnexpectedScanLog[];
  history: ExitConferenceHistoryEvent[];
  createdById: string;
  createdByName: string;
  createdAt: string;
  updatedAt: string;
  committed: boolean;
  committedAt: string;
  committedById: string;
  committedByName: string;
  committedExitIds: string[];
}

function unitsToUnitQty(units: number, unitUsed: string, stockUnit: string, qtyPerBox: number): number {
  const safePerBox = Number.isFinite(qtyPerBox) && qtyPerBox > 0 ? qtyPerBox : 1;
  const safeUsed = String(unitUsed || '').trim().toUpperCase();
  const safeStock = String(stockUnit || 'CX').trim().toUpperCase() || 'CX';
  if (safeUsed === safeStock) {
    return roundUnitsToBoxes(units, safePerBox);
  }
  return roundUnits(units);
}

function recomputeExitItem(item: ExitConferenceItemDoc): ExitConferenceItemDoc {
  const safePerBox = Number.isFinite(item.qtyPerBox) && item.qtyPerBox > 0 ? item.qtyPerBox : 1;
  const safeStockUnit = String(item.stockUnit || 'CX').trim().toUpperCase() || 'CX';
  const safeXmlUnit = String(item.xmlUnit || item.entryUnit || 'UN').trim().toUpperCase() || 'UN';
  const safeXmlQty = Number.isFinite(Number(item.xmlQty)) && Number(item.xmlQty) > 0 ? roundUnits(Number(item.xmlQty)) : 0;

  const { conversionFactor, convertedUnits, convertedQty } = computeMovementUnitsAndBoxes(
    safeXmlQty,
    safeXmlUnit,
    safeStockUnit,
    safePerBox
  );

  const safeCountedUnits = Math.max(0, roundUnits(Number(item.countedUnits ?? 0)));
  const countedBoxes = roundUnitsToBoxes(safeCountedUnits, safePerBox);
  const countedQty = unitsToUnitQty(safeCountedUnits, safeXmlUnit, safeStockUnit, safePerBox);

  const diffUnits = roundUnits(convertedUnits - safeCountedUnits);
  let status: ExitConferenceItemStatus;
  let remainingUnits = 0;
  let excessUnits = 0;

  if (safeCountedUnits <= UNITS_EPSILON) {
    status = 'PENDENTE';
    remainingUnits = convertedUnits;
    excessUnits = 0;
  } else if (Math.abs(diffUnits) <= UNITS_EPSILON) {
    status = 'CONFERIDO';
    remainingUnits = 0;
    excessUnits = 0;
  } else if (diffUnits > UNITS_EPSILON) {
    status = 'FALTAM';
    remainingUnits = diffUnits;
    excessUnits = 0;
  } else {
    status = 'EXCESSO';
    remainingUnits = 0;
    excessUnits = roundUnits(-diffUnits);
  }

  return {
    ...item,
    xmlUnit: safeXmlUnit,
    xmlQty: safeXmlQty,
    nfConversionFactor: conversionFactor,
    nfConvertedQty: convertedQty,
    nfConvertedUnits: convertedUnits,
    countedUnits: safeCountedUnits,
    countedBoxes,
    countedQty,
    remainingUnits,
    remainingQty: unitsToUnitQty(remainingUnits, safeXmlUnit, safeStockUnit, safePerBox),
    excessUnits,
    excessQty: unitsToUnitQty(excessUnits, safeXmlUnit, safeStockUnit, safePerBox),
    status,
    scans: Array.isArray(item.scans) ? item.scans : [],
  };
}

function computeConferenceAggregates(doc: ExitConferenceDoc) {
  const items = (Array.isArray(doc.items) ? doc.items : []).map(recomputeExitItem);
  const invoices = Array.isArray(doc.invoices) ? doc.invoices : [];

  let conferidosCount = 0;
  let pendentesCount = 0;
  let faltandoCount = 0;
  let excessoCount = 0;

  const blockingItems: Array<{
    itemId: string;
    invoiceNumber: string;
    productName: string;
    xmlProductCode: string;
    ean: string;
    xmlUnit: string;
    nfQty: number;
    countedQty: number;
    status: ExitConferenceItemStatus;
    remainingQty: number;
    excessQty: number;
  }> = [];

  for (const it of items) {
    if (it.status === 'CONFERIDO') conferidosCount += 1;
    else if (it.status === 'PENDENTE') pendentesCount += 1;
    else if (it.status === 'FALTAM') faltandoCount += 1;
    else if (it.status === 'EXCESSO') excessoCount += 1;

    if (it.status !== 'CONFERIDO') {
      blockingItems.push({
        itemId: it.itemId,
        invoiceNumber: it.invoiceNumber || 'MANUAL',
        productName: it.xmlDescription || it.productName,
        xmlProductCode: it.xmlProductCode || it.exitCode || it.entryCode,
        ean: it.ean,
        xmlUnit: it.xmlUnit,
        nfQty: it.xmlQty,
        countedQty: it.countedQty,
        status: it.status,
        remainingQty: it.remainingQty,
        excessQty: it.excessQty,
      });
    }
  }

  // Group invoices summary (preserving all imported XML invoices + optional MANUAL bucket)
  const invSummaryMap = new Map<
    string,
    {
      invoiceKey: string;
      invoiceNumber: string;
      accessKey: string;
      issueDate: string;
      recipientName: string;
      fileName: string;
      isManual: boolean;
      totalItems: number;
      conferidosCount: number;
      pendentesCount: number;
      faltandoCount: number;
      excessoCount: number;
      allConferido: boolean;
    }
  >();

  for (const inv of invoices) {
    invSummaryMap.set(inv.invoiceKey, {
      invoiceKey: inv.invoiceKey,
      invoiceNumber: inv.invoiceNumber || 'SEM NF',
      accessKey: inv.accessKey || '',
      issueDate: inv.issueDate || '',
      recipientName: inv.recipientName || '',
      fileName: inv.fileName || '',
      isManual: false,
      totalItems: 0,
      conferidosCount: 0,
      pendentesCount: 0,
      faltandoCount: 0,
      excessoCount: 0,
      allConferido: true,
    });
  }

  for (const it of items) {
    const key = it.invoiceKey || 'MANUAL';
    let entry = invSummaryMap.get(key);
    if (!entry) {
      entry = {
        invoiceKey: key,
        invoiceNumber: it.invoiceNumber || 'MANUAL',
        accessKey: it.accessKey || '',
        issueDate: it.issueDate || '',
        recipientName: it.recipientName || '',
        fileName: it.fileName || '',
        isManual: key === 'MANUAL' || it.source === 'manual',
        totalItems: 0,
        conferidosCount: 0,
        pendentesCount: 0,
        faltandoCount: 0,
        excessoCount: 0,
        allConferido: true,
      };
      invSummaryMap.set(key, entry);
    }
    entry.totalItems += 1;
    if (it.status === 'CONFERIDO') entry.conferidosCount += 1;
    else {
      entry.allConferido = false;
      if (it.status === 'PENDENTE') entry.pendentesCount += 1;
      else if (it.status === 'FALTAM') entry.faltandoCount += 1;
      else if (it.status === 'EXCESSO') entry.excessoCount += 1;
    }
  }

  const invoicesSummary = Array.from(invSummaryMap.values());
  const invoiceNumbers = Array.from(
    new Set(
      [
        ...invoices.map((i) => i.invoiceNumber).filter(Boolean),
        ...items.map((i) => i.invoiceNumber).filter(Boolean),
      ]
    )
  );
  const invoiceNumberLabel =
    invoiceNumbers.length === 0
      ? 'MANUAL'
      : invoiceNumbers.length <= 3
      ? invoiceNumbers.join(', ')
      : `${invoiceNumbers.slice(0, 3).join(', ')} (+${invoiceNumbers.length - 3})`;

  const canFinalize = !doc.committed && items.length > 0 && blockingItems.length === 0;
  const hasDivergence = faltandoCount > 0 || excessoCount > 0;

  return {
    items,
    invoices,
    invoicesSummary,
    invoiceNumbers,
    invoiceNumberLabel,
    invoicesCount: invoices.length,
    itemsCount: items.length,
    conferidosCount,
    pendentesCount,
    faltandoCount,
    excessoCount,
    hasDivergence,
    canFinalize,
    summary: {
      totalInvoices: invoices.length,
      totalItems: items.length,
      conferidosCount,
      pendentesCount,
      faltandoCount,
      excessoCount,
      canFinalize,
      blockingItems,
    },
  };
}

function serializeSummary(doc: ExitConferenceDoc) {
  const agg = computeConferenceAggregates(doc);
  const unexpectedScans = Array.isArray(doc.unexpectedScans) ? doc.unexpectedScans : [];
  return {
    id: doc.id,
    loadNumber: String(doc.loadNumber ?? '').trim(),
    deliveryMode: doc.deliveryMode || 'conference',
    truckPlate: doc.truckPlate || '',
    modality: 'conferencia' as const,
    status: doc.status,
    invoiceNumbers: agg.invoiceNumbers,
    invoiceNumberLabel: agg.invoiceNumberLabel,
    invoicesCount: agg.invoicesCount,
    itemsCount: agg.itemsCount,
    conferidosCount: agg.conferidosCount,
    pendentesCount: agg.pendentesCount,
    faltandoCount: agg.faltandoCount,
    excessoCount: agg.excessoCount,
    unexpectedScansCount: unexpectedScans.length,
    hasDivergence: agg.hasDivergence,
    canFinalize: agg.canFinalize,
    defaultExitType: doc.defaultExitType,
    defaultStockPool: doc.defaultStockPool,
    defaultPositionCode: doc.defaultPositionCode,
    createdByName: doc.createdByName,
    createdAt: doc.createdAt,
    updatedAt: doc.updatedAt,
    committed: Boolean(doc.committed),
    committedAt: doc.committedAt || '',
    committedByName: doc.committedByName || '',
  };
}

export function serializeDetail(doc: ExitConferenceDoc) {
  const agg = computeConferenceAggregates(doc);
  return {
    ...serializeSummary(doc),
    notes: doc.notes || '',
    invoices: agg.invoices,
    invoicesSummary: agg.invoicesSummary,
    items: agg.items,
    unexpectedScans: Array.isArray(doc.unexpectedScans) ? doc.unexpectedScans : [],
    history: Array.isArray(doc.history) ? doc.history : [],
    summary: agg.summary,
    createdById: doc.createdById,
    committedById: doc.committedById || '',
    committedExitIds: Array.isArray(doc.committedExitIds) ? doc.committedExitIds : [],
  };
}

function normalizeCodeForMatch(raw: unknown): string {
  return String(raw ?? '').trim().toUpperCase();
}

function normalizeGtinDigits(raw: unknown): string {
  const clean = normalizeNfeGtin(String(raw ?? ''));
  return clean.replace(/^0+/, '') || clean;
}

function itemMatchesScannedCode(item: ExitConferenceItemDoc, rawCode: string): boolean {
  const codeUpper = normalizeCodeForMatch(rawCode);
  if (!codeUpper) return false;
  const gtinClean = normalizeNfeGtin(rawCode);
  const gtinStripped = normalizeGtinDigits(rawCode);

  const candidates = new Set<string>();
  const addCand = (v?: string) => {
    const c = normalizeCodeForMatch(v);
    if (c) candidates.add(c);
  };

  addCand(item.ean);
  addCand(item.xmlProductCode);
  // Allow catalog exitCode/entryCode as fallback if xmlProductCode wasn't explicitly changed away from them
  if (!item.edited || item.xmlProductCode === item.originalXmlProductCode) {
    addCand(item.exitCode);
    addCand(item.entryCode);
  }

  if (candidates.has(codeUpper)) return true;

  if (gtinClean) {
    const itemEanClean = normalizeNfeGtin(item.ean);
    if (itemEanClean && (itemEanClean === gtinClean || normalizeGtinDigits(itemEanClean) === gtinStripped)) {
      return true;
    }
  }
  return false;
}

function resolveProductForExitXml(params: {
  ean: string;
  xmlProductCode: string;
  byEan: Map<string, ProductLookupRow[]>;
  byExitCode: Map<string, ProductLookupRow[]>;
  byEntryCode: Map<string, ProductLookupRow[]>;
}): { product: ProductLookupRow | null; identifiedBy: 'ean' | 'exitCode' | 'entryCode' | null } {
  const eanClean = normalizeNfeGtin(params.ean);
  const codeKey = params.xmlProductCode.trim().toUpperCase();

  if (eanClean) {
    const eanMatches = params.byEan.get(eanClean) ?? [];
    if (eanMatches.length === 1) {
      return { product: eanMatches[0], identifiedBy: 'ean' };
    }
  }
  if (codeKey) {
    const exitMatches = params.byExitCode.get(codeKey) ?? [];
    if (exitMatches.length === 1) {
      return { product: exitMatches[0], identifiedBy: 'exitCode' };
    }
    const entryMatches = params.byEntryCode.get(codeKey) ?? [];
    if (entryMatches.length === 1) {
      return { product: entryMatches[0], identifiedBy: 'entryCode' };
    }
  }
  return { product: null, identifiedBy: null };
}

export function buildItemDocFromPayload(params: {
  raw: Record<string, unknown>;
  product: ProductLookupRow;
  itemIndex: number;
  defaultExitType: string;
  defaultStockPool: StockPool;
  defaultPositionCode: string;
  fallbackInvoice?: ExitConferenceInvoiceMeta | null;
  source?: 'xml' | 'manual';
}): ExitConferenceItemDoc {
  const { raw, product, itemIndex, defaultExitType, defaultStockPool, defaultPositionCode, fallbackInvoice } = params;
  const source: 'xml' | 'manual' = params.source ?? (raw.source === 'manual' ? 'manual' : 'xml');

  const invoiceKey = String(raw.invoiceKey ?? fallbackInvoice?.invoiceKey ?? (source === 'manual' ? 'MANUAL' : '')).trim() || 'MANUAL';
  const invoiceNumber = String(raw.invoiceNumber ?? fallbackInvoice?.invoiceNumber ?? (source === 'manual' ? 'MANUAL' : '')).trim() || 'MANUAL';
  const accessKey = String(raw.accessKey ?? fallbackInvoice?.accessKey ?? '').trim();
  const issueDate = String(raw.issueDate ?? fallbackInvoice?.issueDate ?? new Date().toISOString().slice(0, 10)).trim();
  const recipientName = String(raw.recipientName ?? fallbackInvoice?.recipientName ?? '').trim();
  const fileName = String(raw.fileName ?? fallbackInvoice?.fileName ?? '').trim();

  const xmlProductCode = String(raw.xmlProductCode ?? product.exitCode ?? product.entryCode ?? '').trim();
  const xmlDescription = String(raw.xmlDescription ?? product.name ?? '').trim() || product.name;
  const ean = normalizeNfeGtin(String(raw.ean ?? raw.xmlEan ?? product.ean ?? ''));
  const xmlUnit = String(raw.xmlUnit ?? raw.unitUsed ?? product.entryUnit ?? 'UN').trim().toUpperCase() || 'UN';
  const xmlQty = Number(raw.xmlQty ?? raw.originalQty ?? 0);
  if (!Number.isFinite(xmlQty) || xmlQty <= 0) {
    throw new Error(`Quantidade inválida para o produto "${xmlDescription}". Informe um valor maior que zero.`);
  }

  const originalXmlProductCode = String(raw.originalXmlProductCode ?? xmlProductCode).trim();
  const originalXmlDescription = String(raw.originalXmlDescription ?? xmlDescription).trim();
  const originalXmlEan = normalizeNfeGtin(String(raw.originalXmlEan ?? ean));
  const originalXmlUnit = String(raw.originalXmlUnit ?? xmlUnit).trim().toUpperCase() || xmlUnit;
  const originalXmlQty = Number.isFinite(Number(raw.originalXmlQty)) && Number(raw.originalXmlQty) > 0
    ? Number(raw.originalXmlQty)
    : xmlQty;

  const exitType = String(raw.exitType ?? defaultExitType ?? 'Venda').trim() || 'Venda';
  const stockPool: StockPool = raw.stockPool
    ? normalizeStockPool(raw.stockPool)
    : normalizeStockPool(defaultStockPool);
  const positionCode = normalizePos(String(raw.positionCode ?? defaultPositionCode ?? ''));
  const expiryDate = String(raw.expiryDate ?? '').trim();
  const lotNumber = String(raw.lotNumber ?? '').trim().toUpperCase();
  const manufactureDate = String(raw.manufactureDate ?? '').trim();

  const edited =
    xmlProductCode !== originalXmlProductCode ||
    xmlDescription !== originalXmlDescription ||
    ean !== originalXmlEan ||
    xmlUnit !== originalXmlUnit ||
    Math.abs(xmlQty - originalXmlQty) > UNITS_EPSILON;

  const base: ExitConferenceItemDoc = {
    itemId: String(raw.itemId || crypto.randomUUID()),
    itemIndex,
    nItem: Number(raw.nItem ?? itemIndex + 1),
    source,
    invoiceKey,
    invoiceNumber,
    accessKey,
    issueDate,
    recipientName,
    fileName,
    productId: product.id,
    entryCode: product.entryCode,
    exitCode: product.exitCode,
    ean,
    xmlProductCode,
    productName: product.name,
    xmlDescription,
    entryUnit: product.entryUnit || 'UN',
    stockUnit: product.stockUnit || 'CX',
    qtyPerBox: Number(product.qtyPerBox) > 0 ? Number(product.qtyPerBox) : 1,
    xmlUnit,
    xmlQty,
    nfConversionFactor: 1,
    nfConvertedQty: 0,
    nfConvertedUnits: 0,
    originalXmlProductCode,
    originalXmlDescription,
    originalXmlEan,
    originalXmlUnit,
    originalXmlQty,
    edited,
    editHistory: [],
    lotNumber,
    manufactureDate,
    expiryDate,
    exitType,
    stockPool,
    positionCode,
    countedQty: 0,
    countedBoxes: 0,
    countedUnits: 0,
    remainingQty: 0,
    remainingUnits: 0,
    excessQty: 0,
    excessUnits: 0,
    status: 'PENDENTE',
    scans: [],
  };

  return recomputeExitItem(base);
}

// ==================== 1. PARSE 1..N XML FILES FOR EXIT CONFERENCE ====================

exitConferenceRouter.post(
  '/exit-conferences/parse-xml',
  requireAuth,
  requireRole(['admin', 'operador']),
  asyncHandler(async (req: AuthedRequest, res: Response) => {
    const files = Array.isArray(req.body?.files) ? req.body.files : [];
    const excludeConferenceId = String(req.body?.excludeConferenceId ?? '').trim();

    if (files.length === 0) {
      res.status(400).json({ error: 'Selecione ao menos um arquivo XML de NF-e.' });
      return;
    }
    if (files.length > MAX_XML_FILES_PER_BATCH) {
      res.status(400).json({ error: `Limite máximo de ${MAX_XML_FILES_PER_BATCH} arquivos XML por operação.` });
      return;
    }

    const rawDocs: ReturnType<typeof parseNfeXml>[] = [];
    const parseErrors: Array<{ fileName: string; error: string }> = [];
    const seenKeysInBatch = new Set<string>();

    for (const rawFile of files) {
      const fileName = String(rawFile?.fileName ?? 'arquivo.xml').slice(0, 200);
      const content = typeof rawFile?.content === 'string' ? rawFile.content : '';
      try {
        // Strict Exit XML EAN rule: only accept 13-digit EANs starting with digit '7' (/^7\d{12}$/)
        const doc = parseNfeXml(fileName, content, { strictEan13StartingWith7: true });
        if (seenKeysInBatch.has(doc.accessKey)) {
          parseErrors.push({
            fileName,
            error: `NF ${doc.invoiceNumber} (chave ${doc.accessKey}) selecionada em duplicidade neste lote.`,
          });
          continue;
        }
        seenKeysInBatch.add(doc.accessKey);
        rawDocs.push(doc);
      } catch (err) {
        parseErrors.push({
          fileName,
          error: err instanceof Error ? err.message : 'Erro ao interpretar arquivo XML.',
        });
      }
    }

    const [{ byEan, byExitCode, byEntryCode }, activeConfsSnap, confirmedSnaps] = await Promise.all([
      loadProductLookupIndices(),
      db.collection(COLLECTIONS.exitConferences).where('committed', '==', false).get(),
      Promise.all(
        rawDocs.map((d) => db.collection(COLLECTIONS.importedInvoices).doc(`${d.accessKey}_exit`).get())
      ),
    ]);

    const activeConfByAccessKey = new Map<string, { conferenceId: string; invoiceNumber: string }>();
    for (const cDoc of activeConfsSnap.docs) {
      if (excludeConferenceId && cDoc.id === excludeConferenceId) continue;
      const c = cDoc.data() as ExitConferenceDoc;
      for (const inv of c.invoices || []) {
        if (inv.accessKey) {
          activeConfByAccessKey.set(inv.accessKey, {
            conferenceId: c.id || cDoc.id,
            invoiceNumber: inv.invoiceNumber,
          });
        }
      }
    }

    const invoices = rawDocs.map((doc, idx) => {
      const confData = confirmedSnaps[idx].exists ? (confirmedSnaps[idx].data() as Record<string, unknown>) : null;
      const duplicateConfirmed =
        confData && confData.status === 'Confirmada'
          ? {
              invoiceNumber: String(confData.invoiceNumber ?? doc.invoiceNumber),
              confirmedAt: String(confData.confirmedAt ?? ''),
              confirmedByName: String(confData.confirmedByName ?? ''),
            }
          : null;
      const duplicateInActiveConference = activeConfByAccessKey.get(doc.accessKey) ?? null;

      const items = doc.items.map((it) => {
        const resolved = resolveProductForExitXml({
          ean: it.ean,
          xmlProductCode: it.xmlProductCode,
          byEan,
          byExitCode,
          byEntryCode,
        });
        return {
          nItem: it.nItem,
          xmlProductCode: it.xmlProductCode,
          xmlDescription: it.xmlDescription,
          ean: it.ean,
          eanRaw: it.cEANRaw || it.cEANTribRaw || '',
          xmlUnit: it.unit,
          xmlQty: it.qty,
          lotNumber: it.lotNumber || '',
          manufactureDate: it.manufactureDate || '',
          expiryDate: it.xmlExpiryDate || '',
          identifiedBy: resolved.identifiedBy,
          matchedProduct: resolved.product
            ? {
                id: resolved.product.id,
                entryCode: resolved.product.entryCode,
                exitCode: resolved.product.exitCode,
                ean: resolved.product.ean,
                name: resolved.product.name,
                entryUnit: resolved.product.entryUnit,
                stockUnit: resolved.product.stockUnit,
                qtyPerBox: resolved.product.qtyPerBox,
              }
            : null,
        };
      });

      return {
        invoiceKey: doc.accessKey,
        fileName: doc.fileName,
        xmlSha256: doc.xmlSha256,
        accessKey: doc.accessKey,
        invoiceNumber: doc.invoiceNumber,
        series: doc.series,
        issueDate: doc.issueDate,
        issuerName: doc.issuerName,
        issuerDoc: doc.issuerDoc,
        recipientName: doc.recipientName,
        recipientDoc: doc.recipientDoc,
        recipientAddress: doc.recipientAddress,
        duplicateConfirmed,
        duplicateInActiveConference,
        items,
      };
    });

    res.json({ invoices, parseErrors });
  })
);

// ==================== 2. LIST EXIT CONFERENCES & COUNTS ====================

exitConferenceRouter.get(
  '/exit-conferences',
  requireAuth,
  asyncHandler(async (req: AuthedRequest, res: Response) => {
    const scope = String(req.query.scope ?? 'all');
    const snap = await db.collection(COLLECTIONS.exitConferences).orderBy('createdAt', 'desc').limit(200).get();
    const allDocs = snap.docs.map((d) => ({ ...(d.data() as ExitConferenceDoc), id: String(d.data().id ?? d.id) })).filter(d => d.deliveryMode !== 'direct' || d.committed);

    const counts = {
      awaitingConference: 0,
      inConference: 0,
      withDivergence: 0,
      readyToFinalize: 0,
      completed: 0,
      queueTotal: 0,
    };

    const summaries = allDocs.map((doc) => {
      const s = serializeSummary(doc);
      if (s.committed || s.status === 'CONCLUÍDA') {
        counts.completed += 1;
      } else {
        counts.queueTotal += 1;
        if (s.status === 'AGUARDANDO CONFERÊNCIA') counts.awaitingConference += 1;
        else counts.inConference += 1;
        if (s.hasDivergence) counts.withDivergence += 1;
        if (s.canFinalize) counts.readyToFinalize += 1;
      }
      return s;
    });

    const loadNumberQuery = String(req.query.loadNumber ?? '').trim().toLowerCase();
    const qFilter = String(req.query.q ?? '').trim().toLowerCase();

    const filtered = summaries.filter((s) => {
      if (scope === 'queue' && (s.committed || s.status === 'CONCLUÍDA')) return false;
      if (scope === 'completed' && !s.committed && s.status !== 'CONCLUÍDA') return false;
      if (loadNumberQuery && !String(s.loadNumber || '').toLowerCase().includes(loadNumberQuery)) return false;
      if (qFilter) {
        const hay = `${s.loadNumber || ''} ${s.invoiceNumberLabel || ''} ${s.createdByName || ''}`.toLowerCase();
        if (!hay.includes(qFilter)) return false;
      }
      return true;
    });

    res.json({ conferences: filtered, counts });
  })
);

// ==================== 3. GET EXIT CONFERENCE DETAIL ====================

exitConferenceRouter.get(
  '/exit-conferences/:id',
  requireAuth,
  asyncHandler(async (req: AuthedRequest, res: Response) => {
    const id = String(req.params.id);
    const snap = await db.collection(COLLECTIONS.exitConferences).doc(id).get();
    if (!snap.exists) {
      res.status(404).json({ error: 'Conferência de saída não encontrada.' });
      return;
    }
    const doc = { ...(snap.data() as ExitConferenceDoc), id: String(snap.data()?.id ?? snap.id) };
    res.json({ conference: serializeDetail(doc) });
  })
);

// ==================== 4. CREATE PENDING EXIT CONFERENCE (ZERO STOCK MOVEMENT) ====================

exitConferenceRouter.post(
  '/exit-conferences',
  requireAuth,
  requireRole(['admin', 'operador']),
  asyncHandler(async (req: AuthedRequest, res: Response) => {
    const prepareForLoad = req.body?.prepareForLoad === true;
    const rawInvoices = Array.isArray(req.body?.invoices) ? req.body.invoices : [];
    const rawItems = Array.isArray(req.body?.items) ? req.body.items : [];
    const loadNumber = String(req.body?.loadNumber ?? req.body?.numeroCarga ?? '').trim();
    const defaultExitType = String(req.body?.defaultExitType ?? 'Venda').trim() || 'Venda';
    const defaultStockPool: StockPool = req.body?.defaultStockPool
      ? normalizeStockPool(req.body.defaultStockPool)
      : 'normal';
    const defaultPositionCode = normalizePos(String(req.body?.defaultPositionCode ?? ''));
    const notes = String(req.body?.notes ?? '').trim().slice(0, 500);
    const clientRequestId = String(req.body?.clientRequestId ?? '').trim();

    if (!prepareForLoad && !loadNumber) {
      res.status(400).json({ error: 'Informe o NÚMERO DA CARGA obrigatório para criar a conferência de saída.' });
      return;
    }

    if (rawItems.length === 0) {
      res.status(400).json({ error: 'Inclua ao menos um produto para iniciar a conferência de saída.' });
      return;
    }

    if (clientRequestId) {
      const idemSnap = await db
        .collection(COLLECTIONS.exitConferences)
        .where('clientRequestId', '==', clientRequestId)
        .limit(1)
        .get();
      if (!idemSnap.empty) {
        const existing = idemSnap.docs[0].data() as ExitConferenceDoc;
        res.status(200).json({ conference: serializeDetail(existing), deduplicated: true });
        return;
      }
    }

    // Prevent duplicate open loads with the same loadNumber
    const openConfsSnap = await db.collection(COLLECTIONS.exitConferences).where('committed', '==', false).get();
    const normalizedLoadNum = loadNumber.toUpperCase();
    for (const cDoc of openConfsSnap.docs) {
      const cData = cDoc.data() as ExitConferenceDoc;
      if (
        cData.status !== 'CONCLUÍDA' &&
        String(cData.loadNumber ?? '').trim().toUpperCase() === normalizedLoadNum
      ) {
        res.status(409).json({
          error: `Já existe uma conferência de saída em aberto para o Número da Carga "${loadNumber}". Utilize a opção de adicionar NF à carga existente ou informe outro Número da Carga.`,
          existingConferenceId: cData.id || cDoc.id,
        });
        return;
      }
    }

    const now = new Date().toISOString();
    const invoices: ExitConferenceInvoiceMeta[] = [];
    const seenAccessKeys = new Set<string>();
    const invoiceByKey = new Map<string, ExitConferenceInvoiceMeta>();

    for (const inv of rawInvoices) {
      const accessKey = String(inv?.accessKey ?? '').trim();
      const invoiceNumber = String(inv?.invoiceNumber ?? '').trim();
      const invoiceKey = String(inv?.invoiceKey ?? (accessKey || invoiceNumber)).trim();
      if (!invoiceKey) continue;
      if (accessKey && seenAccessKeys.has(accessKey)) {
        res.status(400).json({ error: `Nota fiscal NF ${invoiceNumber} duplicada na mesma operação.` });
        return;
      }
      if (accessKey) seenAccessKeys.add(accessKey);

      const meta: ExitConferenceInvoiceMeta = {
        invoiceKey,
        fileName: String(inv?.fileName ?? '').slice(0, 200),
        xmlSha256: String(inv?.xmlSha256 ?? ''),
        accessKey,
        invoiceNumber,
        series: String(inv?.series ?? ''),
        issueDate: String(inv?.issueDate ?? now.slice(0, 10)),
        issuerName: String(inv?.issuerName ?? ''),
        issuerDoc: String(inv?.issuerDoc ?? ''),
        recipientName: String(inv?.recipientName ?? ''),
        recipientDoc: String(inv?.recipientDoc ?? ''),
        recipientAddress: String(inv?.recipientAddress ?? ''),
        addedAt: now,
        addedByName: req.user!.name,
      };
      invoices.push(meta);
      invoiceByKey.set(invoiceKey, meta);
    }

    // Check duplicate against already confirmed exit invoices
    if (seenAccessKeys.size > 0) {
      const keys = Array.from(seenAccessKeys);
      const snaps = await Promise.all(
        keys.map((ak) => db.collection(COLLECTIONS.importedInvoices).doc(`${ak}_exit`).get())
      );
      for (let i = 0; i < snaps.length; i++) {
        if (snaps[i].exists && snaps[i].data()?.status === 'Confirmada') {
          const dupNf = String(snaps[i].data()?.invoiceNumber ?? keys[i]);
          res.status(409).json({
            error: `A Nota Fiscal NF ${dupNf} já teve saída confirmada anteriormente. Importação duplicada bloqueada.`,
          });
          return;
        }
      }
    }

    const { byId } = await loadProductLookupIndices();
    const items: ExitConferenceItemDoc[] = [];

    for (let i = 0; i < rawItems.length; i++) {
      const r = rawItems[i] as Record<string, unknown>;
      const productId = String(r.productId ?? '').trim();
      const prod = byId.get(productId);
      if (!prod) {
        const label = String(r.xmlDescription ?? r.xmlProductCode ?? `Item ${i + 1}`);
        res.status(400).json({
          error: `Produto "${label}" não está cadastrado ou vinculado. Cadastre ou vincule todos os produtos antes de iniciar a conferência.`,
        });
        return;
      }
      const invKey = String(r.invoiceKey ?? r.accessKey ?? '').trim();
      const invMeta = invoiceByKey.get(invKey) ?? null;
      items.push(
        buildItemDocFromPayload({
          raw: r,
          product: prod,
          itemIndex: i,
          defaultExitType,
          defaultStockPool,
          defaultPositionCode,
          fallbackInvoice: invMeta,
        })
      );
    }

    const id = crypto.randomUUID();
    const nfListText =
      invoices.length > 0 ? invoices.map((i) => `NF ${i.invoiceNumber}`).join(', ') : 'Lançamento Manual';

    const confDoc: ExitConferenceDoc = {
      id,
      ...(clientRequestId ? { clientRequestId } : {}),
      loadNumber,
      modality: 'conferencia',
      status: 'AGUARDANDO CONFERÊNCIA',
      defaultExitType,
      defaultStockPool,
      defaultPositionCode,
      notes,
      invoices,
      items,
      unexpectedScans: [],
      history: [
        {
          eventId: crypto.randomUUID(),
          type: 'CRIADA',
          statusBefore: '',
          statusAfter: 'AGUARDANDO CONFERÊNCIA',
          userId: req.user!.id,
          userName: req.user!.name,
          timestamp: now,
          message: `Conferência de saída criada — Carga Nº ${loadNumber} (${nfListText} · ${items.length} item(ns)) — estoque ainda não movimentado.`,
        },
      ],
      createdById: req.user!.id,
      createdByName: req.user!.name,
      createdAt: now,
      updatedAt: now,
      committed: false,
      committedAt: '',
      committedById: '',
      committedByName: '',
      committedExitIds: [],
    };

    if (prepareForLoad && (invoices.length === 0 || items.some(it => !invoiceByKey.has(it.invoiceKey)))) {
      res.status(400).json({ error: 'Para aguardar montagem, vincule todos os itens a uma nota fiscal.' }); return;
    }
    await db.runTransaction(async tx => {
      const currentProducts=await Promise.all([...new Set(items.map(it=>it.productId))].map(pid=>tx.get(db.collection(COLLECTIONS.products).doc(pid))));
      if(currentProducts.some(p=>!p.exists || p.data()?.deletedAt)) throw Object.assign(new Error('Produto excluído durante a importação. Atualize o cadastro.'),{statusCode:409});
      const locks = await Promise.all(invoices.filter(i => i.accessKey).map(i => tx.get(db.collection(COLLECTIONS.importedInvoices).doc(`${i.accessKey}_exit`))));
      if (locks.some(s => s.exists && s.data()?.status !== 'Estornada')) throw Object.assign(new Error('Uma das notas já está importada, reservada para carga ou em conferência.'), {statusCode:409});
      if (prepareForLoad) {
        for (const inv of invoices) {
          const draftId = inv.accessKey || crypto.randomUUID();
          tx.set(db.collection(COLLECTIONS.loadInvoices).doc(draftId), {id:draftId, invoice:inv, items:items.filter(it => it.invoiceKey === inv.invoiceKey), createdAt:now, createdByName:req.user!.name, loadId:'', loadNumber:''});
          if (inv.accessKey) tx.set(db.collection(COLLECTIONS.importedInvoices).doc(`${inv.accessKey}_exit`), {id:`${inv.accessKey}_exit`, accessKey:inv.accessKey, invoiceNumber:inv.invoiceNumber, direction:'exit', status:'Pendente de carga', loadInvoiceId:draftId, createdAt:now});
        }
      } else {
        tx.set(db.collection(COLLECTIONS.exitConferences).doc(id), confDoc);
        for (const inv of invoices) if (inv.accessKey) tx.set(db.collection(COLLECTIONS.importedInvoices).doc(`${inv.accessKey}_exit`), {id:`${inv.accessKey}_exit`, accessKey:inv.accessKey, invoiceNumber:inv.invoiceNumber, direction:'exit', status:'Em conferência', conferenceId:id, createdAt:now});
      }
    });
    await writeAuditLog({
      userId: req.user!.id,
      userName: req.user!.name,
      operationType: 'CONFERENCIA_SAIDA_CRIADA',
      entityType: 'exit_conference',
      entityId: id,
      invoiceNumber: invoices.map((i) => i.invoiceNumber).join(', '),
      details: `Carga Nº ${loadNumber} | Conferência de saída iniciada com ${invoices.length} NF(s) e ${items.length} item(ns). Aguardando separação e bipagem.`,
    });

    res.status(201).json({ conference: serializeDetail(confDoc) });
  })
);

// ==================== 5. ADD NEW INVOICE(S) TO AN IN-PROGRESS EXIT CONFERENCE ====================

exitConferenceRouter.post(
  '/exit-conferences/:id/invoices',
  requireAuth,
  requireRole(['admin', 'operador']),
  asyncHandler(async (req: AuthedRequest, res: Response) => {
    const id = String(req.params.id);
    const rawInvoices = Array.isArray(req.body?.invoices) ? req.body.invoices : [];
    const rawItems = Array.isArray(req.body?.items) ? req.body.items : [];

    if (rawInvoices.length === 0 || rawItems.length === 0) {
      res.status(400).json({ error: 'Informe ao menos uma nota fiscal e seus itens para adicionar à conferência.' });
      return;
    }

    const { byId } = await loadProductLookupIndices();
    const now = new Date().toISOString();

    // Pre-check confirmed imported_invoices
    const incomingAccessKeys = rawInvoices
      .map((inv: Record<string, unknown>) => String(inv?.accessKey ?? '').trim())
      .filter(Boolean);
    if (incomingAccessKeys.length > 0) {
      const snaps = await Promise.all(
        incomingAccessKeys.map((ak: string) => db.collection(COLLECTIONS.importedInvoices).doc(`${ak}_exit`).get())
      );
      for (let i = 0; i < snaps.length; i++) {
        if (snaps[i].exists && snaps[i].data()?.status === 'Confirmada') {
          const dupNf = String(snaps[i].data()?.invoiceNumber ?? incomingAccessKeys[i]);
          res.status(409).json({
            error: `A Nota Fiscal NF ${dupNf} já teve saída confirmada anteriormente. Importação duplicada bloqueada.`,
          });
          return;
        }
      }
    }

    const updatedDoc = await db.runTransaction(async (tx) => {
      const ref = db.collection(COLLECTIONS.exitConferences).doc(id);
      const snap = await tx.get(ref);
      if (!snap.exists) {
        throw Object.assign(new Error('Conferência de saída não encontrada.'), { statusCode: 404 });
      }
      const conf = snap.data() as ExitConferenceDoc;
      if (conf.deliveryMode) throw Object.assign(new Error('Para alterar notas ou produtos de uma carga montada, cancele a carga e refaça a montagem.'), {statusCode:409});
      if (conf.committed || conf.status === 'CONCLUÍDA') {
        throw Object.assign(new Error('Não é possível adicionar notas a uma conferência de saída já concluída.'), {
          statusCode: 409,
        });
      }

      const existingKeys = new Set((conf.invoices || []).map((inv) => inv.accessKey || inv.invoiceKey));
      const newInvoices: ExitConferenceInvoiceMeta[] = [];
      const newInvMap = new Map<string, ExitConferenceInvoiceMeta>();

      for (const inv of rawInvoices) {
        const accessKey = String(inv?.accessKey ?? '').trim();
        const invoiceNumber = String(inv?.invoiceNumber ?? '').trim();
        const invoiceKey = String(inv?.invoiceKey ?? (accessKey || invoiceNumber)).trim();
        if (!invoiceKey) continue;
        if (existingKeys.has(accessKey || invoiceKey) || newInvMap.has(invoiceKey)) {
          throw Object.assign(
            new Error(`A Nota Fiscal NF ${invoiceNumber || invoiceKey} já está importada nesta conferência.`),
            { statusCode: 409 }
          );
        }
        existingKeys.add(accessKey || invoiceKey);
        const meta: ExitConferenceInvoiceMeta = {
          invoiceKey,
          fileName: String(inv?.fileName ?? '').slice(0, 200),
          xmlSha256: String(inv?.xmlSha256 ?? ''),
          accessKey,
          invoiceNumber,
          series: String(inv?.series ?? ''),
          issueDate: String(inv?.issueDate ?? now.slice(0, 10)),
          issuerName: String(inv?.issuerName ?? ''),
          issuerDoc: String(inv?.issuerDoc ?? ''),
          recipientName: String(inv?.recipientName ?? ''),
          recipientDoc: String(inv?.recipientDoc ?? ''),
        recipientAddress: String(inv?.recipientAddress ?? ''),
          addedAt: now,
          addedByName: req.user!.name,
        };
        newInvoices.push(meta);
        newInvMap.set(invoiceKey, meta);
      }

      const locks = await Promise.all(newInvoices.filter(i=>i.accessKey).map(i=>tx.get(db.collection(COLLECTIONS.importedInvoices).doc(`${i.accessKey}_exit`))));
      if (locks.some(l=>l.exists && l.data()?.status !== 'Estornada')) throw Object.assign(new Error('Uma das notas já está importada ou reservada.'), {statusCode:409});
      for (const inv of newInvoices) if (inv.accessKey) tx.set(db.collection(COLLECTIONS.importedInvoices).doc(`${inv.accessKey}_exit`), {id:`${inv.accessKey}_exit`,accessKey:inv.accessKey,invoiceNumber:inv.invoiceNumber,direction:'exit',status:'Em conferência',conferenceId:id,createdAt:now});
      const baseIdx = (conf.items || []).length;
      const addedItems: ExitConferenceItemDoc[] = [];
      for (let i = 0; i < rawItems.length; i++) {
        const r = rawItems[i] as Record<string, unknown>;
        const prod = byId.get(String(r.productId ?? '').trim());
        if (!prod) {
          throw Object.assign(
            new Error(`Produto "${String(r.xmlDescription ?? r.xmlProductCode ?? i + 1)}" não está cadastrado ou vinculado.`),
            { statusCode: 400 }
          );
        }
        const invKey = String(r.invoiceKey ?? r.accessKey ?? '').trim();
        const invMeta = newInvMap.get(invKey) ?? null;
        addedItems.push(
          buildItemDocFromPayload({
            raw: r,
            product: prod,
            itemIndex: baseIdx + i,
            defaultExitType: conf.defaultExitType,
            defaultStockPool: conf.defaultStockPool,
            defaultPositionCode: conf.defaultPositionCode,
            fallbackInvoice: invMeta,
          })
        );
      }

      const nextDoc: ExitConferenceDoc = {
        ...conf,
        invoices: [...(conf.invoices || []), ...newInvoices],
        items: [...(conf.items || []), ...addedItems],
        updatedAt: now,
        history: [
          ...(conf.history || []),
          {
            eventId: crypto.randomUUID(),
            type: 'NF_ADICIONADA',
            statusBefore: conf.status,
            statusAfter: conf.status,
            userId: req.user!.id,
            userName: req.user!.name,
            timestamp: now,
            message: `Adicionada(s) ${newInvoices.map((n) => `NF ${n.invoiceNumber}`).join(', ')} com ${addedItems.length} item(ns).`,
          },
        ],
      };

      tx.set(ref, nextDoc);
      const auditDoc = buildAuditLogDoc({
        userId: req.user!.id,
        userName: req.user!.name,
        operationType: 'CONFERENCIA_SAIDA_NF_ADICIONADA',
        entityType: 'exit_conference',
        entityId: id,
        invoiceNumber: newInvoices.map((n) => n.invoiceNumber).join(', '),
        details: `Nota(s) ${newInvoices.map((n) => n.invoiceNumber).join(', ')} adicionada(s) à conferência em andamento (${addedItems.length} item(ns)).`,
      });
      tx.set(db.collection(COLLECTIONS.auditLogs).doc(auditDoc.id), auditDoc);
      return nextDoc;
    });

    res.json({ conference: serializeDetail(updatedDoc) });
  })
);

// ==================== 6. REMOVE AN IMPORTED INVOICE BEFORE CONFIRMATION ====================

exitConferenceRouter.delete(
  '/exit-conferences/:id/invoices/:invoiceKey',
  requireAuth,
  requireRole(['admin', 'operador']),
  asyncHandler(async (req: AuthedRequest, res: Response) => {
    const id = String(req.params.id);
    const targetKey = decodeURIComponent(String(req.params.invoiceKey || '')).trim();
    const now = new Date().toISOString();

    const updatedDoc = await db.runTransaction(async (tx) => {
      const ref = db.collection(COLLECTIONS.exitConferences).doc(id);
      const snap = await tx.get(ref);
      if (!snap.exists) {
        throw Object.assign(new Error('Conferência de saída não encontrada.'), { statusCode: 404 });
      }
      const conf = snap.data() as ExitConferenceDoc;
      if (conf.deliveryMode) throw Object.assign(new Error('Para alterar notas ou produtos de uma carga montada, cancele a carga e refaça a montagem.'), {statusCode:409});
      if (conf.committed || conf.status === 'CONCLUÍDA') {
        throw Object.assign(new Error('Não é possível remover notas de uma conferência já concluída.'), {
          statusCode: 409,
        });
      }

      const targetInv = (conf.invoices || []).find(
        (inv) => inv.invoiceKey === targetKey || inv.accessKey === targetKey || inv.invoiceNumber === targetKey
      );
      if (!targetInv) {
        throw Object.assign(new Error('Nota fiscal não encontrada nesta conferência.'), { statusCode: 404 });
      }

      if (targetInv.accessKey) {
        const lockRef=db.collection(COLLECTIONS.importedInvoices).doc(`${targetInv.accessKey}_exit`),lock=await tx.get(lockRef);
        if (lock.exists && lock.data()?.conferenceId === id) tx.delete(lockRef);
      }
      const remainingInvoices = (conf.invoices || []).filter((inv) => inv.invoiceKey !== targetInv.invoiceKey);
      const removedItemsCount = (conf.items || []).filter(
        (it) => it.invoiceKey === targetInv.invoiceKey || (targetInv.accessKey && it.accessKey === targetInv.accessKey)
      ).length;
      const remainingItems = (conf.items || [])
        .filter((it) => it.invoiceKey !== targetInv.invoiceKey && !(targetInv.accessKey && it.accessKey === targetInv.accessKey))
        .map((it, idx) => ({ ...it, itemIndex: idx }));

      const nextDoc: ExitConferenceDoc = {
        ...conf,
        invoices: remainingInvoices,
        items: remainingItems,
        updatedAt: now,
        history: [
          ...(conf.history || []),
          {
            eventId: crypto.randomUUID(),
            type: 'NF_REMOVIDA',
            statusBefore: conf.status,
            statusAfter: conf.status,
            userId: req.user!.id,
            userName: req.user!.name,
            timestamp: now,
            message: `NF ${targetInv.invoiceNumber} removida antes da confirmação (${removedItemsCount} item(ns) removidos).`,
          },
        ],
      };

      tx.set(ref, nextDoc);
      const auditDoc = buildAuditLogDoc({
        userId: req.user!.id,
        userName: req.user!.name,
        operationType: 'CONFERENCIA_SAIDA_NF_REMOVIDA',
        entityType: 'exit_conference',
        entityId: id,
        invoiceNumber: targetInv.invoiceNumber,
        details: `Nota fiscal NF ${targetInv.invoiceNumber} e seus ${removedItemsCount} item(ns) removidos antes da conclusão.`,
      });
      tx.set(db.collection(COLLECTIONS.auditLogs).doc(auditDoc.id), auditDoc);
      return nextDoc;
    });

    res.json({ conference: serializeDetail(updatedDoc) });
  })
);

// ==================== 7. ADD MANUAL PRODUCT ITEM TO AN ACTIVE CONFERENCE ====================

exitConferenceRouter.post(
  '/exit-conferences/:id/items',
  requireAuth,
  requireRole(['admin', 'operador']),
  asyncHandler(async (req: AuthedRequest, res: Response) => {
    const id = String(req.params.id);
    const productId = String(req.body?.productId ?? '').trim();
    const { byId } = await loadProductLookupIndices();
    const prod = byId.get(productId);
    if (!prod) {
      res.status(400).json({ error: 'Selecione um produto cadastrado válido.' });
      return;
    }

    const now = new Date().toISOString();
    const updatedDoc = await db.runTransaction(async (tx) => {
      const ref = db.collection(COLLECTIONS.exitConferences).doc(id);
      const snap = await tx.get(ref);
      if (!snap.exists) {
        throw Object.assign(new Error('Conferência de saída não encontrada.'), { statusCode: 404 });
      }
      const conf = snap.data() as ExitConferenceDoc;
      if (conf.deliveryMode) throw Object.assign(new Error('Para alterar notas ou produtos de uma carga montada, cancele a carga e refaça a montagem.'), {statusCode:409});
      if (conf.committed || conf.status === 'CONCLUÍDA') {
        throw Object.assign(new Error('Não é possível adicionar produtos a uma conferência já concluída.'), {
          statusCode: 409,
        });
      }

      const requestedInvKey = String(req.body?.invoiceKey ?? '').trim();
      const matchedInv = requestedInvKey
        ? (conf.invoices || []).find((i) => i.invoiceKey === requestedInvKey || i.invoiceNumber === requestedInvKey) ?? null
        : null;

      const newItem = buildItemDocFromPayload({
        raw: {
          ...req.body,
          source: 'manual',
          invoiceKey: matchedInv ? matchedInv.invoiceKey : String(req.body?.invoiceKey ?? 'MANUAL') || 'MANUAL',
          invoiceNumber: matchedInv ? matchedInv.invoiceNumber : String(req.body?.invoiceNumber ?? 'MANUAL') || 'MANUAL',
        },
        product: prod,
        itemIndex: (conf.items || []).length,
        defaultExitType: conf.defaultExitType,
        defaultStockPool: conf.defaultStockPool,
        defaultPositionCode: conf.defaultPositionCode,
        fallbackInvoice: matchedInv,
        source: 'manual',
      });

      const nextDoc: ExitConferenceDoc = {
        ...conf,
        items: [...(conf.items || []), newItem],
        updatedAt: now,
        history: [
          ...(conf.history || []),
          {
            eventId: crypto.randomUUID(),
            type: 'ITEM_ADICIONADO',
            statusBefore: conf.status,
            statusAfter: conf.status,
            userId: req.user!.id,
            userName: req.user!.name,
            timestamp: now,
            message: `Produto manual "${newItem.xmlDescription}" (${newItem.xmlQty} ${newItem.xmlUnit}) adicionado (${newItem.invoiceNumber}).`,
          },
        ],
      };

      tx.set(ref, nextDoc);
      return nextDoc;
    });

    res.status(201).json({ conference: serializeDetail(updatedDoc) });
  })
);

// ==================== 8. EDIT ITEM FIELDS BEFORE FINALIZATION (NEVER MUTATES CATALOG) ====================

exitConferenceRouter.put(
  '/exit-conferences/:id/items/:itemId',
  requireAuth,
  requireRole(['admin', 'operador']),
  asyncHandler(async (req: AuthedRequest, res: Response) => {
    const id = String(req.params.id);
    const itemId = String(req.params.itemId);
    const body = (req.body ?? {}) as Record<string, unknown>;
    const now = new Date().toISOString();

    let relinkedProd: ProductLookupRow | null = null;
    if (body.productId) {
      const { byId } = await loadProductLookupIndices();
      relinkedProd = byId.get(String(body.productId).trim()) ?? null;
      if (!relinkedProd) {
        res.status(400).json({ error: 'Produto informado para vínculo não foi encontrado no cadastro.' });
        return;
      }
    }

    const updatedDoc = await db.runTransaction(async (tx) => {
      const ref = db.collection(COLLECTIONS.exitConferences).doc(id);
      const snap = await tx.get(ref);
      if (!snap.exists) {
        throw Object.assign(new Error('Conferência de saída não encontrada.'), { statusCode: 404 });
      }
      const conf = snap.data() as ExitConferenceDoc;
      if (conf.deliveryMode) throw Object.assign(new Error('Para alterar notas ou produtos de uma carga montada, cancele a carga e refaça a montagem.'), {statusCode:409});
      if (conf.committed || conf.status === 'CONCLUÍDA') {
        throw Object.assign(new Error('Não é possível editar itens de uma conferência de saída já concluída.'), {
          statusCode: 409,
        });
      }

      const items = [...(conf.items || [])];
      const idx = items.findIndex((it) => it.itemId === itemId);
      if (idx === -1) {
        throw Object.assign(new Error('Item não encontrado nesta conferência.'), { statusCode: 404 });
      }

      const current = items[idx];
      const changes: Record<string, { before: unknown; after: unknown }> = {};
      const next: ExitConferenceItemDoc = { ...current };

      if (relinkedProd && relinkedProd.id !== current.productId) {
        changes.productId = { before: current.productId, after: relinkedProd.id };
        next.productId = relinkedProd.id;
        next.productName = relinkedProd.name;
        next.entryCode = relinkedProd.entryCode;
        next.exitCode = relinkedProd.exitCode;
        next.entryUnit = relinkedProd.entryUnit || 'UN';
        next.stockUnit = relinkedProd.stockUnit || 'CX';
        next.qtyPerBox = Number(relinkedProd.qtyPerBox) > 0 ? Number(relinkedProd.qtyPerBox) : 1;
      }

      if (body.xmlProductCode !== undefined) {
        const val = String(body.xmlProductCode).trim();
        if (val !== current.xmlProductCode) {
          changes.xmlProductCode = { before: current.xmlProductCode, after: val };
          next.xmlProductCode = val;
        }
      }
      if (body.xmlDescription !== undefined) {
        const val = String(body.xmlDescription).trim();
        if (!val) throw Object.assign(new Error('A descrição do produto não pode ficar vazia.'), { statusCode: 400 });
        if (val !== current.xmlDescription) {
          changes.xmlDescription = { before: current.xmlDescription, after: val };
          next.xmlDescription = val;
        }
      }
      if (body.ean !== undefined) {
        const val = normalizeNfeGtin(String(body.ean));
        if (val !== current.ean) {
          changes.ean = { before: current.ean, after: val };
          next.ean = val;
        }
      }
      if (body.xmlUnit !== undefined) {
        const val = String(body.xmlUnit).trim().toUpperCase();
        if (!val) throw Object.assign(new Error('Informe uma unidade de medida válida.'), { statusCode: 400 });
        if (val !== current.xmlUnit) {
          changes.xmlUnit = { before: current.xmlUnit, after: val };
          next.xmlUnit = val;
        }
      }
      if (body.xmlQty !== undefined) {
        const val = Number(body.xmlQty);
        if (!Number.isFinite(val) || val <= 0) {
          throw Object.assign(new Error('A quantidade da NF deve ser maior que zero.'), { statusCode: 400 });
        }
        if (Math.abs(val - current.xmlQty) > UNITS_EPSILON) {
          changes.xmlQty = { before: current.xmlQty, after: val };
          next.xmlQty = val;
        }
      }
      if (body.expiryDate !== undefined) {
        const val = String(body.expiryDate).trim();
        if (val !== current.expiryDate) {
          changes.expiryDate = { before: current.expiryDate, after: val };
          next.expiryDate = val;
        }
      }
      if (body.lotNumber !== undefined) {
        const val = String(body.lotNumber).trim().toUpperCase();
        if (val !== current.lotNumber) {
          changes.lotNumber = { before: current.lotNumber, after: val };
          next.lotNumber = val;
        }
      }
      if (body.exitType !== undefined) {
        const val = String(body.exitType).trim() || 'Venda';
        if (val !== current.exitType) {
          changes.exitType = { before: current.exitType, after: val };
          next.exitType = val;
        }
      }
      if (body.stockPool !== undefined) {
        const val = normalizeStockPool(body.stockPool);
        if (val !== current.stockPool) {
          changes.stockPool = { before: current.stockPool, after: val };
          next.stockPool = val;
        }
      }
      if (body.positionCode !== undefined) {
        const val = normalizePos(String(body.positionCode));
        if (val !== current.positionCode) {
          changes.positionCode = { before: current.positionCode, after: val };
          next.positionCode = val;
        }
      }

      if (Object.keys(changes).length > 0) {
        next.edited = true;
        next.editHistory = [
          ...(Array.isArray(current.editHistory) ? current.editHistory : []),
          {
            editedAt: now,
            editedBy: req.user!.name,
            editedById: req.user!.id,
            changes,
          },
        ];
      }

      const recomputed = recomputeExitItem(next);
      items[idx] = recomputed;

      const nextDoc: ExitConferenceDoc = {
        ...conf,
        items,
        updatedAt: now,
        history:
          Object.keys(changes).length > 0
            ? [
                ...(conf.history || []),
                {
                  eventId: crypto.randomUUID(),
                  type: 'ITEM_EDITADO',
                  statusBefore: conf.status,
                  statusAfter: conf.status,
                  userId: req.user!.id,
                  userName: req.user!.name,
                  timestamp: now,
                  message: `Item "${recomputed.xmlDescription}" (NF ${recomputed.invoiceNumber}) editado na conferência (${Object.keys(changes).join(', ')}). Cadastro original preservado.`,
                },
              ]
            : conf.history || [],
      };

      tx.set(ref, nextDoc);
      return nextDoc;
    });

    res.json({ conference: serializeDetail(updatedDoc) });
  })
);

// ==================== 9. DELETE ITEM BEFORE FINALIZATION ====================

exitConferenceRouter.delete(
  '/exit-conferences/:id/items/:itemId',
  requireAuth,
  requireRole(['admin', 'operador']),
  asyncHandler(async (req: AuthedRequest, res: Response) => {
    const id = String(req.params.id);
    const itemId = String(req.params.itemId);
    const now = new Date().toISOString();

    const updatedDoc = await db.runTransaction(async (tx) => {
      const ref = db.collection(COLLECTIONS.exitConferences).doc(id);
      const snap = await tx.get(ref);
      if (!snap.exists) {
        throw Object.assign(new Error('Conferência de saída não encontrada.'), { statusCode: 404 });
      }
      const conf = snap.data() as ExitConferenceDoc;
      if (conf.deliveryMode) throw Object.assign(new Error('Para alterar notas ou produtos de uma carga montada, cancele a carga e refaça a montagem.'), {statusCode:409});
      if (conf.committed || conf.status === 'CONCLUÍDA') {
        throw Object.assign(new Error('Não é possível excluir itens de uma conferência de saída já concluída.'), {
          statusCode: 409,
        });
      }

      const target = (conf.items || []).find((it) => it.itemId === itemId);
      if (!target) {
        throw Object.assign(new Error('Item não encontrado nesta conferência.'), { statusCode: 404 });
      }

      const remaining = (conf.items || [])
        .filter((it) => it.itemId !== itemId)
        .map((it, idx) => ({ ...it, itemIndex: idx }));

      const nextDoc: ExitConferenceDoc = {
        ...conf,
        items: remaining,
        updatedAt: now,
        history: [
          ...(conf.history || []),
          {
            eventId: crypto.randomUUID(),
            type: 'ITEM_REMOVIDO',
            statusBefore: conf.status,
            statusAfter: conf.status,
            userId: req.user!.id,
            userName: req.user!.name,
            timestamp: now,
            message: `Item "${target.xmlDescription}" (NF ${target.invoiceNumber}) excluído antes da confirmação.`,
          },
        ],
      };

      tx.set(ref, nextDoc);
      return nextDoc;
    });

    res.json({ conference: serializeDetail(updatedDoc) });
  })
);

// ==================== 10. BARCODE SCAN (SEPARAÇÃO E CONFERÊNCIA) ====================

exitConferenceRouter.post(
  '/exit-conferences/:id/scan',
  requireAuth,
  requireRole(['admin', 'operador', 'conferente']),
  asyncHandler(async (req: AuthedRequest, res: Response) => {
    const id = String(req.params.id);
    const scannedCode = String(req.body?.scannedCode ?? '').trim();
    const explicitItemId = String(req.body?.itemId ?? '').trim();
    const invoiceKeyFilter = String(req.body?.invoiceKey ?? '').trim();
    const qty = req.body?.qty === undefined || req.body?.qty === '' ? 1 : Number(req.body.qty);
    const requestedUnit = req.body?.unitUsed ? String(req.body.unitUsed).trim().toUpperCase() : '';
    const expiryDate = String(req.body?.expiryDate ?? '').trim();
    const validateCodeForItem = req.body?.validateCodeForItem !== false;

    if (!scannedCode && !explicitItemId) {
      res.status(400).json({ error: 'Informe ou bipe um código de barras / código de produto.' });
      return;
    }
    if (!Number.isFinite(qty) || qty <= 0) {
      res.status(400).json({ error: 'A quantidade da leitura deve ser maior que zero.' });
      return;
    }

    const now = new Date().toISOString();
    const { byEan, byExitCode, byEntryCode } = await loadProductLookupIndices();

    let result: {
      unexpected: true;
      nextDoc: ExitConferenceDoc;
      unexpectedEntry: ExitConferenceUnexpectedScanLog;
    } | {
      unexpected: false;
      nextDoc: ExitConferenceDoc;
      updatedItem: ExitConferenceItemDoc;
      scanEntry: ExitConferenceScanLog;
    };

    try {
      result = await db.runTransaction(async (tx) => {
        const ref = db.collection(COLLECTIONS.exitConferences).doc(id);
        const snap = await tx.get(ref);
        if (!snap.exists) {
          throw Object.assign(new Error('Conferência de saída não encontrada.'), { statusCode: 404 });
        }
        const conf = snap.data() as ExitConferenceDoc;
        if (conf.committed || conf.status === 'CONCLUÍDA') {
          throw Object.assign(new Error('Esta conferência de saída já foi finalizada.'), { statusCode: 409 });
        }

        const items = (conf.items || []).map(recomputeExitItem);
        let targetIdx = -1;

        if (explicitItemId) {
          targetIdx = items.findIndex((it) => it.itemId === explicitItemId);
          if (targetIdx === -1) {
            throw Object.assign(new Error('Item selecionado não encontrado nesta conferência.'), { statusCode: 404 });
          }
          if (scannedCode && validateCodeForItem && !itemMatchesScannedCode(items[targetIdx], scannedCode)) {
            const expectedLabel = items[targetIdx].ean || items[targetIdx].xmlProductCode || items[targetIdx].exitCode || '-';
            throw Object.assign(
              new Error(
                `O código de barras lido ("${scannedCode}") não corresponde ao produto selecionado "${items[targetIdx].xmlDescription}" (Esperado: ${expectedLabel}).`
              ),
              { statusCode: 400 }
            );
          }
        } else {
          const candidateIndices: number[] = [];
          items.forEach((it, idx) => {
            if (invoiceKeyFilter && it.invoiceKey !== invoiceKeyFilter && it.invoiceNumber !== invoiceKeyFilter) {
              return;
            }
            if (itemMatchesScannedCode(it, scannedCode)) {
              candidateIndices.push(idx);
            }
          });

          if (candidateIndices.length === 0) {
            // Product is NOT expected in this load! Look it up in the catalog and record unexpected scan
            const resolvedCatalog = resolveProductForExitXml({
              ean: scannedCode,
              xmlProductCode: scannedCode,
              byEan,
              byExitCode,
              byEntryCode,
            });
            const catProd = resolvedCatalog.product;
            const unexpectedEntry: ExitConferenceUnexpectedScanLog = {
              id: crypto.randomUUID(),
              scannedCode,
              ...(catProd
                ? {
                    catalogProductId: catProd.id,
                    catalogProductName: catProd.name,
                    catalogEntryCode: catProd.entryCode,
                    catalogExitCode: catProd.exitCode,
                  }
                : {}),
              userId: req.user!.id,
              userName: req.user!.name,
              scannedAt: now,
            };

            const nextUnexpected = [...(Array.isArray(conf.unexpectedScans) ? conf.unexpectedScans : []), unexpectedEntry];
            const nextDocWithUnexpected: ExitConferenceDoc = {
              ...conf,
              unexpectedScans: nextUnexpected,
              updatedAt: now,
              history: [
                ...(conf.history || []),
                {
                  eventId: crypto.randomUUID(),
                  type: 'PRODUTO_NAO_PREVISTO',
                  statusBefore: conf.status,
                  statusAfter: conf.status,
                  userId: req.user!.id,
                  userName: req.user!.name,
                  timestamp: now,
                  message: `ALERTA — Produto NÃO PREVISTO na Carga ${conf.loadNumber || '-'}: código/EAN "${scannedCode}"${
                    catProd ? ` (${catProd.name})` : ''
                  } bipado e rejeitado.`,
                },
              ],
            };

            tx.set(ref, nextDocWithUnexpected);
            return {
              unexpected: true as const,
              nextDoc: nextDocWithUnexpected,
              unexpectedEntry,
            };
          }

          // Prefer the first matching item that still needs units (PENDENTE or FALTAM) to avoid unnecessary excess when same product is on multiple NFs
          const needingIdx = candidateIndices.find(
            (i) => items[i].status === 'PENDENTE' || items[i].status === 'FALTAM'
          );
          targetIdx = needingIdx !== undefined ? needingIdx : candidateIndices[candidateIndices.length - 1];
        }

        if (targetIdx === -1) {
          throw Object.assign(new Error('Item não encontrado nesta conferência.'), { statusCode: 404 });
        }

        const item = items[targetIdx];
        const unitUsed = requestedUnit === '__STOCK__' ? item.stockUnit : requestedUnit || item.xmlUnit || item.entryUnit || 'UN';
        if (![item.stockUnit, item.entryUnit, item.xmlUnit].map(u=>u.toUpperCase()).includes(unitUsed)) throw Object.assign(new Error('Unidade incompatível com o produto conferido.'), {statusCode:400});
        const { convertedUnits: deltaUnits } = computeMovementUnitsAndBoxes(
          qty,
          unitUsed,
          item.stockUnit,
          item.qtyPerBox
        );

        const beforeUnits = item.countedUnits;
        const afterUnits = roundUnits(beforeUnits + deltaUnits);

        const scanEntry: ExitConferenceScanLog = {
          scanId: crypto.randomUUID(),
          mode: 'scan',
          scannedCode: scannedCode || item.ean || item.xmlProductCode,
          qty,
          unitUsed,
          deltaUnits,
          beforeUnits,
          afterUnits,
          ...(expiryDate ? { expiryDate } : {}),
          userId: req.user!.id,
          userName: req.user!.name,
          scannedAt: now,
        };

        const updatedItem = recomputeExitItem({
          ...item,
          countedUnits: afterUnits,
          ...(expiryDate ? { expiryDate } : {}),
          scans: [...item.scans, scanEntry],
        });
        items[targetIdx] = updatedItem;

        const statusBefore = conf.status;
        const statusAfter: ExitConferenceStatus = 'EM CONFERÊNCIA';

        const nextDoc: ExitConferenceDoc = {
          ...conf,
          status: statusAfter,
          items,
          updatedAt: now,
          history: [
            ...(conf.history || []),
            {
              eventId: crypto.randomUUID(),
              type: 'LEITURA_BIPAGEM',
              statusBefore,
              statusAfter,
              userId: req.user!.id,
              userName: req.user!.name,
              timestamp: now,
              message: `Bipado "${updatedItem.xmlDescription}" (NF ${updatedItem.invoiceNumber}): +${qty} ${unitUsed}${
                expiryDate ? ` (Validade: ${expiryDate})` : ''
              } → Conferido: ${updatedItem.countedQty}/${updatedItem.xmlQty} ${updatedItem.xmlUnit} [${updatedItem.status}].`,
            },
          ],
        };

        tx.set(ref, nextDoc);
        return { unexpected: false as const, nextDoc, updatedItem, scanEntry };
      });
    } catch (err) {
      const errObj = err as { statusCode?: number };
      if (typeof errObj?.statusCode === 'number' && errObj.statusCode >= 400 && errObj.statusCode < 500) {
        res.status(errObj.statusCode).json({
          error: err instanceof Error ? err.message : 'Erro ao registrar leitura.',
        });
        return;
      }
      throw err;
    }

    if (result.unexpected) {
      const u = result.unexpectedEntry;
      res.status(400).json({
        error: `PRODUTO NÃO PREVISTO NA CARGA ${result.nextDoc.loadNumber || ''}! Código/EAN bipado: "${u.scannedCode}"${
          u.catalogProductName ? ` (${u.catalogProductName})` : ' (Não pertence a nenhuma NF desta carga)'
        }.`,
        code: 'UNEXPECTED_PRODUCT_IN_LOAD',
        unexpectedScan: u,
        conference: serializeDetail(result.nextDoc),
      });
      return;
    }

    res.json({
      conference: serializeDetail(result.nextDoc),
      matchedItem: result.updatedItem,
      scan: result.scanEntry,
    });
  })
);

// ==================== 11. MANUAL COUNT ADJUSTMENT (FIX EXCESS WITHOUT RESCANNING, PRESERVING HISTORY) ====================

exitConferenceRouter.post(
  '/exit-conferences/:id/items/:itemId/adjust',
  requireAuth,
  requireRole(['admin', 'operador', 'conferente']),
  asyncHandler(async (req: AuthedRequest, res: Response) => {
    const id = String(req.params.id);
    const itemId = String(req.params.itemId);
    const reason = String(req.body?.reason ?? 'Ajuste manual na conferência de saída').trim().slice(0, 240);
    const hasCountedQty = req.body?.countedQty !== undefined && req.body?.countedQty !== '';
    const hasDeltaQty = req.body?.deltaQty !== undefined && req.body?.deltaQty !== '';

    if (!hasCountedQty && !hasDeltaQty) {
      res.status(400).json({ error: 'Informe a nova quantidade conferida ou o ajuste desejado.' });
      return;
    }

    const now = new Date().toISOString();

    const result = await db.runTransaction(async (tx) => {
      const ref = db.collection(COLLECTIONS.exitConferences).doc(id);
      const snap = await tx.get(ref);
      if (!snap.exists) {
        throw Object.assign(new Error('Conferência de saída não encontrada.'), { statusCode: 404 });
      }
      const conf = snap.data() as ExitConferenceDoc;
      if (conf.committed || conf.status === 'CONCLUÍDA') {
        throw Object.assign(new Error('Não é possível ajustar quantidades de uma conferência já concluída.'), {
          statusCode: 409,
        });
      }

      const items = (conf.items || []).map(recomputeExitItem);
      const idx = items.findIndex((it) => it.itemId === itemId);
      if (idx === -1) {
        throw Object.assign(new Error('Item não encontrado nesta conferência.'), { statusCode: 404 });
      }

      const item = items[idx];
      const unitUsed = req.body?.unitUsed ? String(req.body.unitUsed).trim().toUpperCase() : item.xmlUnit;
      const beforeUnits = item.countedUnits;
      let afterUnits = beforeUnits;

      if (hasCountedQty) {
        const targetQty = Number(req.body.countedQty);
        if (!Number.isFinite(targetQty) || targetQty < 0) {
          throw Object.assign(new Error('A quantidade conferida não pode ser negativa.'), { statusCode: 400 });
        }
        const { convertedUnits } = computeMovementUnitsAndBoxes(targetQty, unitUsed, item.stockUnit, item.qtyPerBox);
        afterUnits = Math.max(0, roundUnits(convertedUnits));
      } else {
        const deltaQty = Number(req.body.deltaQty);
        if (!Number.isFinite(deltaQty) || deltaQty === 0) {
          throw Object.assign(new Error('Informe um valor de ajuste diferente de zero.'), { statusCode: 400 });
        }
        const { convertedUnits: absDelta } = computeMovementUnitsAndBoxes(
          Math.abs(deltaQty),
          unitUsed,
          item.stockUnit,
          item.qtyPerBox
        );
        afterUnits = Math.max(0, roundUnits(beforeUnits + (deltaQty > 0 ? absDelta : -absDelta)));
      }

      const deltaUnits = roundUnits(afterUnits - beforeUnits);
      const adjustLog: ExitConferenceScanLog = {
        scanId: crypto.randomUUID(),
        mode: 'adjust',
        scannedCode: 'AJUSTE_MANUAL',
        qty: unitsToUnitQty(Math.abs(deltaUnits), unitUsed, item.stockUnit, item.qtyPerBox),
        unitUsed,
        deltaUnits,
        beforeUnits,
        afterUnits,
        reason,
        userId: req.user!.id,
        userName: req.user!.name,
        scannedAt: now,
      };

      // NEVER erase previous scans — always append!
      const updatedItem = recomputeExitItem({
        ...item,
        countedUnits: afterUnits,
        scans: [...item.scans, adjustLog],
      });
      items[idx] = updatedItem;

      const statusBefore = conf.status;
      const statusAfter: ExitConferenceStatus = 'EM CONFERÊNCIA';

      const nextDoc: ExitConferenceDoc = {
        ...conf,
        status: statusAfter,
        items,
        updatedAt: now,
        history: [
          ...(conf.history || []),
          {
            eventId: crypto.randomUUID(),
            type: 'CORRECAO_QUANTIDADE',
            statusBefore,
            statusAfter,
            userId: req.user!.id,
            userName: req.user!.name,
            timestamp: now,
            message: `Correção manual em "${updatedItem.xmlDescription}" (NF ${updatedItem.invoiceNumber}): ${item.countedQty} → ${updatedItem.countedQty} ${updatedItem.xmlUnit} (${reason}) [${updatedItem.status}].`,
          },
        ],
      };

      tx.set(ref, nextDoc);
      return { nextDoc, updatedItem };
    });

    res.json({ conference: serializeDetail(result.nextDoc), item: result.updatedItem });
  })
);

// ==================== 12. UNDO LAST SCAN (PRESERVING FULL SCAN HISTORY) ====================

exitConferenceRouter.post(
  '/exit-conferences/:id/items/:itemId/undo-scan',
  requireAuth,
  requireRole(['admin', 'operador', 'conferente']),
  asyncHandler(async (req: AuthedRequest, res: Response) => {
    const id = String(req.params.id);
    const itemId = String(req.params.itemId);
    const reason = String(req.body?.reason ?? 'Desfazer última leitura').trim().slice(0, 240);
    const now = new Date().toISOString();

    const result = await db.runTransaction(async (tx) => {
      const ref = db.collection(COLLECTIONS.exitConferences).doc(id);
      const snap = await tx.get(ref);
      if (!snap.exists) {
        throw Object.assign(new Error('Conferência de saída não encontrada.'), { statusCode: 404 });
      }
      const conf = snap.data() as ExitConferenceDoc;
      if (conf.committed || conf.status === 'CONCLUÍDA') {
        throw Object.assign(new Error('Não é possível desfazer leituras de uma conferência já concluída.'), {
          statusCode: 409,
        });
      }

      const items = (conf.items || []).map(recomputeExitItem);
      const idx = items.findIndex((it) => it.itemId === itemId);
      if (idx === -1) {
        throw Object.assign(new Error('Item não encontrado nesta conferência.'), { statusCode: 404 });
      }

      const item = items[idx];
      const scansCopy = item.scans.map((s) => ({ ...s }));
      let lastScanIdx = -1;
      for (let i = scansCopy.length - 1; i >= 0; i--) {
        if (scansCopy[i].mode === 'scan' && scansCopy[i].deltaUnits > 0 && !scansCopy[i].undone) {
          lastScanIdx = i;
          break;
        }
      }

      if (lastScanIdx === -1) {
        throw Object.assign(new Error('Não há leitura recente disponível para desfazer neste item.'), {
          statusCode: 400,
        });
      }

      const targetScan = scansCopy[lastScanIdx];
      targetScan.undone = true;

      const beforeUnits = item.countedUnits;
      const afterUnits = Math.max(0, roundUnits(beforeUnits - targetScan.deltaUnits));
      const actualDelta = roundUnits(afterUnits - beforeUnits);

      const undoEntry: ExitConferenceScanLog = {
        scanId: crypto.randomUUID(),
        mode: 'undo',
        scannedCode: targetScan.scannedCode,
        qty: targetScan.qty,
        unitUsed: targetScan.unitUsed,
        deltaUnits: actualDelta,
        beforeUnits,
        afterUnits,
        reason,
        undoesScanId: targetScan.scanId,
        userId: req.user!.id,
        userName: req.user!.name,
        scannedAt: now,
      };

      // Append undo log — NEVER remove the original scan from history!
      const updatedItem = recomputeExitItem({
        ...item,
        countedUnits: afterUnits,
        scans: [...scansCopy, undoEntry],
      });
      items[idx] = updatedItem;

      const nextDoc: ExitConferenceDoc = {
        ...conf,
        status: 'EM CONFERÊNCIA',
        items,
        updatedAt: now,
        history: [
          ...(conf.history || []),
          {
            eventId: crypto.randomUUID(),
            type: 'DESFAZER_LEITURA',
            statusBefore: conf.status,
            statusAfter: 'EM CONFERÊNCIA',
            userId: req.user!.id,
            userName: req.user!.name,
            timestamp: now,
            message: `Última leitura desfeita em "${updatedItem.xmlDescription}" (NF ${updatedItem.invoiceNumber}): -${targetScan.qty} ${targetScan.unitUsed} → Conferido: ${updatedItem.countedQty}/${updatedItem.xmlQty} ${updatedItem.xmlUnit} [${updatedItem.status}].`,
          },
        ],
      };

      tx.set(ref, nextDoc);
      return { nextDoc, updatedItem };
    });

    res.json({ conference: serializeDetail(result.nextDoc), item: result.updatedItem });
  })
);

// ==================== 13. FINALIZE EXIT CONFERENCE & DEDUCT STOCK (ATOMIC FEFO TRANSACTION) ====================

exitConferenceRouter.post(
  ['/exit-conferences/:id/finalize', '/exit-conferences/:id/dispatch-direct'],
  requireAuth,
  requireRole(['admin', 'operador', 'conferente']),
  asyncHandler(async (req: AuthedRequest, res: Response) => {
    const id = String(req.params.id);
    const allowNegativeOverride = Boolean(req.body?.allowNegativeOverride);
    const negativeJustification = String(req.body?.negativeJustification ?? '').trim().slice(0, 300);
    const allowExpiredOverride = Boolean(req.body?.allowExpiredOverride);
    const expiredJustification = String(req.body?.expiredJustification ?? '').trim().slice(0, 300);
    const directDispatch = req.path.endsWith('/dispatch-direct');
    if (directDispatch && !['admin', 'operador'].includes(req.user!.role)) { res.status(403).json({error:'Somente o administrativo pode confirmar saída direta.'}); return; }
    const multiPositionFefo = req.body?.multiPositionFefo !== false; // default true so FEFO spans pallets seamlessly

    if (allowNegativeOverride) {
      if (req.user!.role !== 'admin') {
        res.status(403).json({ error: 'Somente um Administrador pode autorizar saída com saldo negativo.' });
        return;
      }
      if (!negativeJustification) {
        res.status(400).json({ error: 'Informe a justificativa obrigatória para autorizar saída com saldo negativo.' });
        return;
      }
    }

    if (allowExpiredOverride) {
      if (req.user!.role !== 'admin') {
        res.status(403).json({ error: 'Somente um Administrador pode autorizar saída de lote vencido.' });
        return;
      }
      if (!expiredJustification) {
        res.status(400).json({ error: 'Informe a justificativa obrigatória para autorizar saída de lote vencido.' });
        return;
      }
    }

    const now = new Date().toISOString();
    const todayStr = registrationDate(now);

    let finalized: ExitConferenceDoc;
    try {
      finalized = await db.runTransaction(async (tx) => {
      const confRef = db.collection(COLLECTIONS.exitConferences).doc(id);
      const confSnap = await tx.get(confRef);
      if (!confSnap.exists) {
        throw Object.assign(new Error('Conferência de saída não encontrada.'), { statusCode: 404 });
      }

      const conf = confSnap.data() as ExitConferenceDoc;

      // STRICT ANTI-DOUBLE-CONFIRMATION GUARD
      if (conf.committed || conf.status === 'CONCLUÍDA') {
        throw Object.assign(
          new Error('Esta conferência de saída já foi finalizada e baixada no estoque. Operação duplicada bloqueada.'),
          { statusCode: 409 }
        );
      }

      if (directDispatch !== (conf.deliveryMode === 'direct')) throw Object.assign(new Error('Utilize a modalidade de saída definida na montagem da carga.'), {statusCode:409});
      const agg = computeConferenceAggregates(conf);
      if (agg.items.length === 0) {
        throw Object.assign(new Error('Não há itens nesta conferência para finalizar.'), { statusCode: 400 });
      }

      // STRICT PER-NF & PER-ITEM VALIDATION GATE (ZERO CROSS-COMPENSATION)
      if (!directDispatch && agg.summary.blockingItems.length > 0) {
        const preview = agg.summary.blockingItems
          .slice(0, 5)
          .map((b) =>
            b.status === 'PENDENTE'
              ? `NF ${b.invoiceNumber} · ${b.productName} (PENDENTE: 0/${b.nfQty} ${b.xmlUnit})`
              : b.status === 'FALTAM'
              ? `NF ${b.invoiceNumber} · ${b.productName} (FALTAM ${b.remainingQty} ${b.xmlUnit})`
              : `NF ${b.invoiceNumber} · ${b.productName} (EXCESSO DE ${b.excessQty} ${b.xmlUnit})`
          )
          .join('; ');
        throw Object.assign(
          new Error(
            `Finalização bloqueada: existem ${agg.summary.blockingItems.length} item(ns) com divergência ou pendente(s). Corrija antes de finalizar: ${preview}`
          ),
          { statusCode: 400, blockingItems: agg.summary.blockingItems }
        );
      }

      // Stock state is generated by the server when assembling an already dispatched XML.
      // Revalidate historical movements inside the same transaction before linking them.
      const linkedExitIds = conf.invoices.flatMap(inv => inv.alreadyDispatchedExitIds || []);
      for (const exitId of linkedExitIds) {
        const previous = await tx.get(db.collection(COLLECTIONS.exits).doc(exitId));
        if (!previous.exists || previous.data()?.status === 'Estornada' || previous.data()?.loadId !== id) {
          throw Object.assign(new Error('Uma nota já baixada foi estornada ou teve seu vínculo alterado. Revise a carga.'), {statusCode:409});
        }
      }
      const itemsToDeduct = agg.items.filter(it => !it.stockAlreadyDeducted);
      // READ PHASE: load products, stock_lots, stock_balances, and imported_invoices
      const uniqueProductIds = Array.from(new Set(itemsToDeduct.map((it) => it.productId)));
      const uniqueBalanceKeys = Array.from(new Set(itemsToDeduct.map((it) => `${it.productId}__${it.stockPool}`)));
      const xmlInvoicesWithKey = agg.invoices.filter((inv) => Boolean(inv.accessKey) && !inv.alreadyDispatchedExitIds?.length);

      const [prodSnaps, lotSnaps, balSnaps, impInvSnaps] = await Promise.all([
        Promise.all(uniqueProductIds.map((pid) => tx.get(db.collection(COLLECTIONS.products).doc(pid)))),
        Promise.all(
          uniqueProductIds.map((pid) => tx.get(db.collection(COLLECTIONS.stockLots).where('productId', '==', pid)))
        ),
        Promise.all(uniqueBalanceKeys.map((bk) => tx.get(db.collection(COLLECTIONS.stockBalances).doc(bk)))),
        Promise.all(
          xmlInvoicesWithKey.map((inv) =>
            tx.get(db.collection(COLLECTIONS.importedInvoices).doc(`${inv.accessKey}_exit`))
          )
        ),
      ]);

      // Verify none of the XML invoices were confirmed elsewhere in the meantime
      for (let i = 0; i < impInvSnaps.length; i++) {
        if (impInvSnaps[i].exists && (impInvSnaps[i].data()?.status === 'Confirmada' || (impInvSnaps[i].data()?.status !== 'Estornada' && impInvSnaps[i].data()?.conferenceId !== id))) {
          throw Object.assign(
            new Error(
              `A Nota Fiscal NF ${xmlInvoicesWithKey[i].invoiceNumber} já foi confirmada em outra operação de saída.`
            ),
            { statusCode: 409 }
          );
        }
      }

      const prodDataMap = new Map<string, Record<string, unknown>>();
      uniqueProductIds.forEach((pid, i) => {
        if (!prodSnaps[i].exists) {
          throw Object.assign(new Error(`Produto ${pid} não encontrado no cadastro.`), { statusCode: 400 });
        }
        prodDataMap.set(pid, prodSnaps[i].data() as Record<string, unknown>);
      });

      // Build mutable in-memory FEFO lots per productId so multiple items of the same product across NFs deduct cleanly without conflict
      interface MemLot {
        id: string;
        productId: string;
        positionCode: string;
        stockPool: StockPool;
        entryType: string;
        lotNumber: string;
        manufactureDate: string;
        expiryDate: string;
        remainingQtyBoxes: number;
        remainingQtyUnits: number;
        initialRemUnits: number;
        createdAt: string;
        qtyPerBox: number;
        touched: boolean;
      }

      const lotsByProduct = new Map<string, MemLot[]>();
      uniqueProductIds.forEach((pid, i) => {
        const pData = prodDataMap.get(pid)!;
        const safePerBox = Number(pData.qtyPerBox) > 0 ? Number(pData.qtyPerBox) : 1;
        const lots = sortLotsFEFO(
          lotSnaps[i].docs
            .map((d) => {
              const l = d.data() as Record<string, unknown>;
              const remUnits = getDocUnits(l.remainingQtyUnits, l.remainingQtyBoxes, safePerBox);
              return {
                id: String(l.id ?? d.id),
                productId: pid,
                positionCode: normalizePos(String(l.positionCode ?? '')),
                stockPool: normalizeStockPool(l.stockPool),
                entryType: String(l.entryType ?? ''),
                lotNumber: String(l.lotNumber ?? ''),
                manufactureDate: String(l.manufactureDate ?? ''),
                expiryDate: String(l.expiryDate ?? ''),
                remainingQtyBoxes: roundUnitsToBoxes(remUnits, safePerBox),
                remainingQtyUnits: remUnits,
                initialRemUnits: remUnits,
                createdAt: String(l.createdAt ?? ''),
                qtyPerBox: safePerBox,
                touched: false,
              };
            })
            .filter((l) => l.remainingQtyUnits > UNITS_EPSILON)
        );
        lotsByProduct.set(pid, lots);
      });

      // Build mutable in-memory stock_balances per (productId__stockPool)
      const balStateMap = new Map<
        string,
        {
          productId: string;
          stockPool: StockPool;
          qtyPerBox: number;
          totalEntriesUnits: number;
          totalExitsUnits: number;
        }
      >();
      uniqueBalanceKeys.forEach((bk, i) => {
        const [pid, poolStr] = bk.split('__');
        const pData = prodDataMap.get(pid)!;
        const safePerBox = Number(pData.qtyPerBox) > 0 ? Number(pData.qtyPerBox) : 1;
        const bData = balSnaps[i].exists ? (balSnaps[i].data() as Record<string, unknown>) : {};
        balStateMap.set(bk, {
          productId: pid,
          stockPool: normalizeStockPool(poolStr),
          qtyPerBox: safePerBox,
          totalEntriesUnits: getDocUnits(bData.totalEntriesUnits, bData.totalEntries, safePerBox),
          totalExitsUnits: getDocUnits(bData.totalExitsUnits, bData.totalExits, safePerBox),
        });
      });

      // Plan FEFO allocations for EVERY item
      interface PlannedExitItem {
        item: ExitConferenceItemDoc;
        exitId: string;
        isNegativeAuth: boolean;
        allocations: Array<{
          lotId: string | null;
          lotNumber: string;
          manufactureDate: string;
          positionCode: string;
          expiryDate: string;
          qtyBoxes: number;
          qtyUnits: number;
          entryType?: string;
          isDeficit?: boolean;
        }>;
      }

      const plannedExits: PlannedExitItem[] = [];
      const touchedPosSet = new Set<string>();
      const negativeAuthPosSet = new Set<string>();

      for (const item of itemsToDeduct) {
        const safePerBox = item.qtyPerBox > 0 ? item.qtyPerBox : 1;
        const stockPool = item.stockPool;
        const positionCode = item.positionCode;
        const allPoolLots = (lotsByProduct.get(item.productId) ?? []).filter(
          (l) => l.stockPool === stockPool && l.remainingQtyUnits > UNITS_EPSILON
        );

        let candidateLots: MemLot[];
        if (positionCode) {
          const posLots = allPoolLots.filter((l) => l.positionCode === positionCode);
          candidateLots = multiPositionFefo
            ? [...posLots, ...allPoolLots.filter((l) => l.positionCode !== positionCode)]
            : posLots;
        } else {
          candidateLots = [
            ...allPoolLots.filter((l) => !l.positionCode),
            ...allPoolLots.filter((l) => Boolean(l.positionCode)),
          ];
        }

        candidateLots = sortLotsFEFO(candidateLots);
        if (item.expiryDate || item.lotNumber) {
          const exact = candidateLots.filter(
            (l) =>
              (!item.expiryDate || l.expiryDate === item.expiryDate) &&
              (!item.lotNumber || l.lotNumber.toUpperCase() === item.lotNumber.toUpperCase())
          );
          const expOnly = candidateLots.filter(
            (l) => item.expiryDate && l.expiryDate === item.expiryDate && !exact.includes(l)
          );
          const rest = candidateLots.filter((l) => !exact.includes(l) && !expOnly.includes(l));
          candidateLots = [...exact, ...expOnly, ...rest];
        }

        const totalAvailableUnits = roundUnits(candidateLots.reduce((s, l) => s + l.remainingQtyUnits, 0));
        const totalAvailableBoxes = roundUnitsToBoxes(totalAvailableUnits, safePerBox);
        let isNegativeAuth = false;

        if (totalAvailableUnits < item.nfConvertedUnits - UNITS_EPSILON) {
          if (!allowNegativeOverride) {
            throw Object.assign(
              new Error(
                `Saldo insuficiente para "${item.xmlDescription}" (NF ${item.invoiceNumber}, ${getStockPoolLabel(
                  stockPool
                )}). Disponível: ${totalAvailableBoxes} ${item.stockUnit} (${totalAvailableUnits} ${
                  item.entryUnit
                }), necessário: ${item.nfConvertedQty} ${item.stockUnit} (${item.nfConvertedUnits} ${item.entryUnit}).`
              ),
              { statusCode: 400 }
            );
          }
          isNegativeAuth = true;
        }

        let remainingToTakeUnits = item.nfConvertedUnits;
        const allocations: PlannedExitItem['allocations'] = [];

        for (const lot of candidateLots) {
          if (remainingToTakeUnits <= UNITS_EPSILON) break;
          if (lot.expiryDate && lot.expiryDate < todayStr && !allowExpiredOverride) {
            throw Object.assign(
              new Error(
                `Lote vencido detectado para "${item.xmlDescription}" (${lot.expiryDate}${
                  lot.lotNumber ? ` · Lote ${lot.lotNumber}` : ''
                }). Autorize saída de lote vencido (Admin) ou utilize outro lote.`
              ),
              { statusCode: 400 }
            );
          }
          const takeUnits = roundUnits(Math.min(lot.remainingQtyUnits, remainingToTakeUnits));
          const takeBoxes = roundUnitsToBoxes(takeUnits, safePerBox);
          lot.remainingQtyUnits = roundUnits(lot.remainingQtyUnits - takeUnits);
          if (lot.remainingQtyUnits <= UNITS_EPSILON) lot.remainingQtyUnits = 0;
          lot.remainingQtyBoxes = roundUnitsToBoxes(lot.remainingQtyUnits, safePerBox);
          lot.touched = true;

          allocations.push({
            lotId: lot.id,
            lotNumber: lot.lotNumber || item.lotNumber,
            manufactureDate: lot.manufactureDate || item.manufactureDate,
            positionCode: lot.positionCode,
            expiryDate: lot.expiryDate,
            qtyBoxes: takeBoxes,
            qtyUnits: takeUnits,
            entryType: lot.entryType || undefined,
          });
          if (lot.positionCode) touchedPosSet.add(lot.positionCode);
          remainingToTakeUnits = roundUnits(remainingToTakeUnits - takeUnits);
        }

        if (remainingToTakeUnits > UNITS_EPSILON && isNegativeAuth) {
          allocations.push({
            lotId: null,
            lotNumber: item.lotNumber,
            manufactureDate: item.manufactureDate,
            positionCode,
            expiryDate: item.expiryDate,
            qtyBoxes: roundUnitsToBoxes(remainingToTakeUnits, safePerBox),
            qtyUnits: remainingToTakeUnits,
            isDeficit: true,
          });
          if (positionCode) {
            touchedPosSet.add(positionCode);
            negativeAuthPosSet.add(positionCode);
          }
        }

        const balKey = `${item.productId}__${stockPool}`;
        const bState = balStateMap.get(balKey)!;
        bState.totalExitsUnits = roundUnits(bState.totalExitsUnits + item.nfConvertedUnits);

        if (positionCode) touchedPosSet.add(positionCode);

        plannedExits.push({
          item,
          exitId: crypto.randomUUID(),
          isNegativeAuth,
          allocations,
        });
      }

      // Read all touched warehouse_positions BEFORE any writes
      const touchedPosList = Array.from(touchedPosSet).filter(Boolean);
      const [posSnaps, posLotsSnaps, posExitsSnaps] = await Promise.all([
        Promise.all(touchedPosList.map((p) => tx.get(db.collection(COLLECTIONS.warehousePositions).doc(p)))),
        Promise.all(
          touchedPosList.map((p) => tx.get(db.collection(COLLECTIONS.stockLots).where('positionCode', '==', p)))
        ),
        Promise.all(
          touchedPosList.map((p) => tx.get(db.collection(COLLECTIONS.exits).where('positionCode', '==', p)))
        ),
      ]);

      // Build map of final remaining units/boxes by touched lotId for position status recompute
      const touchedLotMap = new Map<string, MemLot>();
      for (const lots of lotsByProduct.values()) {
        for (const l of lots) {
          if (l.touched) touchedLotMap.set(l.id, l);
        }
      }

      // ==================== WRITE PHASE ====================

      // 1. Update touched stock_lots
      for (const lot of touchedLotMap.values()) {
        tx.update(db.collection(COLLECTIONS.stockLots).doc(lot.id), {
          remainingQtyUnits: lot.remainingQtyUnits,
          remainingQtyBoxes: lot.remainingQtyBoxes,
          updatedAt: now,
        });
      }

      // 2. Update stock_balances
      for (const [bk, bState] of balStateMap.entries()) {
        const currentBalanceUnits = roundUnits(bState.totalEntriesUnits - bState.totalExitsUnits);
        tx.set(db.collection(COLLECTIONS.stockBalances).doc(bk), {
          productId: bState.productId,
          stockPool: bState.stockPool,
          totalEntriesUnits: bState.totalEntriesUnits,
          totalExitsUnits: bState.totalExitsUnits,
          currentBalanceUnits,
          totalEntries: roundUnitsToBoxes(bState.totalEntriesUnits, bState.qtyPerBox),
          totalExits: roundUnitsToBoxes(bState.totalExitsUnits, bState.qtyPerBox),
          currentBalance: roundUnitsToBoxes(currentBalanceUnits, bState.qtyPerBox),
          updatedAt: now,
        });
      }

      // 3. Update touched warehouse_positions
      touchedPosList.forEach((pos, pIdx) => {
        if (!posSnaps[pIdx].exists) return;
        if (negativeAuthPosSet.has(pos)) {
          tx.update(db.collection(COLLECTIONS.warehousePositions).doc(pos), {
            status: 'Verificar',
            statusNote: `Saldo negativo autorizado (Conferência de Saída): ${negativeJustification}`,
            updatedAt: now,
          });
          return;
        }
        const pData = posSnaps[pIdx].data() as { status?: string; statusNote?: string };
        let totalLotBoxes = 0;
        let totalLotUnits = 0;
        for (const d of posLotsSnaps[pIdx].docs) {
          const updatedLot = touchedLotMap.get(d.id);
          if (updatedLot) {
            totalLotBoxes += updatedLot.remainingQtyBoxes;
            totalLotUnits += updatedLot.remainingQtyUnits;
          } else {
            const ld = d.data();
            totalLotBoxes += Number(ld.remainingQtyBoxes ?? 0);
            totalLotUnits += Number(ld.remainingQtyUnits ?? ld.remainingQtyBoxes ?? 0);
          }
        }
        const hasDeficit = posExitsSnaps[pIdx].docs.some(
          (ed) => ed.data().status === 'Confirmada' && Boolean(ed.data().negativeAuthorized)
        );
        const nextStatus = computeNextPositionStatus({
          currentStatus: String(pData.status ?? 'Livre'),
          statusNote: String(pData.statusNote ?? ''),
          totalLotBoxes,
          totalLotUnits,
          hasNegativeDeficitExit: hasDeficit,
        });
        tx.update(db.collection(COLLECTIONS.warehousePositions).doc(pos), {
          status: nextStatus,
          updatedAt: now,
        });
      });

      // 4. Prepare xml_imports IDs per XML invoice
      const xmlImportIdByAccessKey = new Map<string, string>();
      for (const inv of xmlInvoicesWithKey) {
        xmlImportIdByAccessKey.set(inv.accessKey, crypto.randomUUID());
      }

      const lotsCountByAccessKey = new Map<string, number>();
      const itemsCountByAccessKey = new Map<string, number>();
      const committedExitIds: string[] = [...linkedExitIds];

      // 5. Create exits, invoice_items, lot_tracking, and audit_logs per item
      for (const pe of plannedExits) {
        const { item, exitId, allocations, isNegativeAuth } = pe;
        committedExitIds.push(exitId);
        const xmlImportId = item.accessKey ? xmlImportIdByAccessKey.get(item.accessKey) ?? '' : '';
        const primaryExpiry = allocations.find((a) => a.expiryDate)?.expiryDate || item.expiryDate || '';
        const primaryLotNum = allocations.find((a) => a.lotNumber)?.lotNumber || item.lotNumber || '';
        const primaryPosition = item.positionCode || allocations.find((a) => a.positionCode)?.positionCode || '';

        tx.set(db.collection(COLLECTIONS.exits).doc(exitId), {
          id: exitId,
          clientRequestId: `exit_conf_${id}_${item.itemId}`,
          exitDate: todayStr,
          issueDate: item.issueDate,
          productId: item.productId,
          exitCodeSnapshot: item.xmlProductCode || item.exitCode || item.entryCode,
          eanSnapshot: item.ean,
          productNameSnapshot: item.productName,
          originalQty: item.xmlQty,
          unitUsed: item.xmlUnit,
          conversionFactor: item.nfConversionFactor,
          convertedQty: item.nfConvertedQty,
          convertedUnits: item.nfConvertedUnits,
          lotNumber: primaryLotNum,
          manufactureDate: item.manufactureDate,
          expiryDate: primaryExpiry,
          lotAllocations: allocations.map((a) => ({
            lotId: a.lotId,
            lotNumber: a.lotNumber,
            positionCode: a.positionCode,
            expiryDate: a.expiryDate,
            qtyBoxes: a.qtyBoxes,
            qtyUnits: a.qtyUnits,
            ...(a.entryType ? { entryType: a.entryType } : {}),
            ...(a.isDeficit ? { isDeficit: true } : {}),
          })),
          exitType: item.exitType,
          stockPool: item.stockPool,
          positionCode: primaryPosition,
          invoiceNumber: item.invoiceNumber === 'MANUAL' ? '' : item.invoiceNumber,
          loadNumber: conf.loadNumber || '',
          xmlImportId,
          accessKey: item.accessKey,
          xmlProductCode: item.xmlProductCode,
          exitModality: directDispatch ? 'sem_conferencia' : 'conferencia',
          conferenceId: id,
          nfQtySnapshot: item.xmlQty,
          countedQtySnapshot: item.countedQty,
          notes: `${directDispatch ? 'Saída direta SEM conferência' : 'Saída com Conferência'} (Carga Nº ${conf.loadNumber || '-'} · NF ${item.invoiceNumber}) | NF: ${item.xmlQty} ${item.xmlUnit} · Conferido: ${item.countedQty} ${item.xmlUnit} (${item.scans.length} registro(s) de leitura/ajuste)${
            conf.notes ? ` | ${conf.notes}` : ''
          }`,
          negativeAuthorized: isNegativeAuth,
          negativeJustification: isNegativeAuth ? negativeJustification : '',
          status: 'Confirmada',
          reversalReason: '',
          reversedBy: '',
          reversedAt: '',
          userId: req.user!.id,
          userName: req.user!.name,
          createdAt: now,
        });

        if (item.accessKey && xmlImportId) {
          itemsCountByAccessKey.set(item.accessKey, (itemsCountByAccessKey.get(item.accessKey) ?? 0) + 1);
          lotsCountByAccessKey.set(
            item.accessKey,
            (lotsCountByAccessKey.get(item.accessKey) ?? 0) + allocations.length
          );

          const invItemId = crypto.randomUUID();
          tx.set(db.collection(COLLECTIONS.invoiceItems).doc(invItemId), {
            id: invItemId,
            xmlImportId,
            accessKey: item.accessKey,
            invoiceNumber: item.invoiceNumber,
            direction: 'exit',
            itemIndex: item.nItem,
            xmlProductCode: item.xmlProductCode,
            xmlDescription: item.xmlDescription,
            xmlEan: item.ean,
            productId: item.productId,
            productName: item.productName,
            originalQty: item.xmlQty,
            unitUsed: item.xmlUnit,
            conversionFactor: item.nfConversionFactor,
            convertedQty: item.nfConvertedQty,
            convertedUnits: item.nfConvertedUnits,
            lotNumber: primaryLotNum,
            manufactureDate: item.manufactureDate,
            expiryDate: primaryExpiry,
            positionCode: primaryPosition,
            movementType: item.exitType,
            stockPool: item.stockPool,
            movementId: exitId,
            status: 'Confirmada',
            createdAt: now,
          });

          for (const alloc of allocations) {
            const trackId = crypto.randomUUID();
            tx.set(db.collection(COLLECTIONS.lotTracking).doc(trackId), {
              id: trackId,
              stockLotId: alloc.lotId || '',
              productId: item.productId,
              direction: 'exit',
              movementId: exitId,
              accessKey: item.accessKey,
              invoiceNumber: item.invoiceNumber,
              lotNumber: alloc.lotNumber || '',
              manufactureDate: alloc.manufactureDate || '',
              expiryDate: alloc.expiryDate || '',
              positionCode: alloc.positionCode,
              stockPool: item.stockPool,
              qtyBoxes: alloc.qtyBoxes,
              qtyUnits: alloc.qtyUnits,
              userId: req.user!.id,
              userName: req.user!.name,
              createdAt: now,
            });
          }
        }

        const itemAudit = buildAuditLogDoc({
          userId: req.user!.id,
          userName: req.user!.name,
          operationType: 'SAIDA_CONFERENCIA_CONFIRMADA',
          entityType: 'exit',
          entityId: exitId,
          productName: item.productName,
          originalQty: item.xmlQty,
          unitUsed: item.xmlUnit,
          convertedQty: item.nfConvertedQty,
          positionCode: primaryPosition,
          invoiceNumber: item.invoiceNumber,
          details: `Saída com Conferência #${id.slice(0, 8)} | NF ${item.invoiceNumber} | ${getStockPoolLabel(
            item.stockPool
          )} | Qtd NF: ${item.xmlQty} ${item.xmlUnit} · Conferido: ${item.countedQty} ${item.xmlUnit} | Lotes FEFO: ${
            allocations.length
          }`,
        });
        tx.set(db.collection(COLLECTIONS.auditLogs).doc(itemAudit.id), itemAudit);
      }

      // 6. Write xml_imports & imported_invoices for each XML invoice
      for (const inv of xmlInvoicesWithKey) {
        const xmlImportId = xmlImportIdByAccessKey.get(inv.accessKey)!;
        const processedCount = itemsCountByAccessKey.get(inv.accessKey) ?? 0;
        const lotsRegistered = lotsCountByAccessKey.get(inv.accessKey) ?? 0;

        tx.set(db.collection(COLLECTIONS.xmlImports).doc(xmlImportId), {
          id: xmlImportId,
          direction: 'exit',
          loadNumber: conf.loadNumber || '',
          exitModality: directDispatch ? 'sem_conferencia' : 'conferencia',
          fileName: inv.fileName,
          accessKey: inv.accessKey,
          invoiceNumber: inv.invoiceNumber,
          series: inv.series,
          issueDate: inv.issueDate,
          issuerName: inv.issuerName,
          issuerDoc: inv.issuerDoc,
          recipientName: inv.recipientName,
          recipientDoc: inv.recipientDoc,
          recipientAddress: inv.recipientAddress || '',
          xmlSha256: inv.xmlSha256,
          totalItems: processedCount,
          processedItems: processedCount,
          pendingItems: 0,
          lotsRegistered,
          status: 'Confirmada',
          resultSummary: `Saída com Conferência (Carga Nº ${conf.loadNumber || '-'}) concluída: ${processedCount} item(ns), ${lotsRegistered} lote(s) FEFO.`,
          userId: req.user!.id,
          userName: req.user!.name,
          importedAt: inv.addedAt || conf.createdAt,
          confirmedAt: now,
        });

        tx.set(db.collection(COLLECTIONS.importedInvoices).doc(`${inv.accessKey}_exit`), {
          id: crypto.randomUUID(),
          accessKey: inv.accessKey,
          direction: 'exit',
          loadNumber: conf.loadNumber || '',
          exitModality: directDispatch ? 'sem_conferencia' : 'conferencia',
          invoiceNumber: inv.invoiceNumber,
          series: inv.series,
          issueDate: inv.issueDate,
          issuerName: inv.issuerName,
          issuerDoc: inv.issuerDoc,
          recipientName: inv.recipientName,
          recipientDoc: inv.recipientDoc,
          recipientAddress: inv.recipientAddress || '',
          xmlImportId,
          conferenceId: id,
          status: 'Confirmada',
          confirmedById: req.user!.id,
          confirmedByName: req.user!.name,
          confirmedAt: now,
        });
      }

      // 7. Mark conference CONCLUÍDA + committed: true (prevents double confirmation forever)
      const completedDoc: ExitConferenceDoc = {
        ...conf,
        status: 'CONCLUÍDA',
        items: agg.items,
        committed: true,
        committedAt: now,
        committedById: req.user!.id,
        committedByName: req.user!.name,
        committedExitIds,
        updatedAt: now,
        history: [
          ...(conf.history || []),
          {
            eventId: crypto.randomUUID(),
            type: 'FINALIZADA',
            statusBefore: conf.status,
            statusAfter: 'CONCLUÍDA',
            userId: req.user!.id,
            userName: req.user!.name,
            timestamp: now,
            message: `${directDispatch ? 'Saída direta, sem conferência, confirmada' : 'Conferência de saída finalizada com 100% de conformidade'} (${agg.items.length} item(ns), ${agg.invoices.length} NF(s)). ${plannedExits.length} nova(s) baixa(s) FEFO; ${linkedExitIds.length} movimento(s) anterior(es) preservado(s).`,
          },
        ],
      };

      tx.set(confRef, completedDoc);

      const confAudit = buildAuditLogDoc({
        userId: req.user!.id,
        userName: req.user!.name,
        operationType: directDispatch ? 'SAIDA_DIRETA_CARGA_CONCLUIDA' : 'CONFERENCIA_SAIDA_CONCLUIDA',
        entityType: 'exit_conference',
        entityId: id,
        invoiceNumber: agg.invoiceNumbers.join(', '),
        details: `${directDispatch ? 'Saída direta sem conferência' : 'Saída com conferência'} finalizada: ${agg.invoices.length} NF(s), ${agg.items.length} item(ns), ${committedExitIds.length} baixa(s) FEFO confirmadas.`,
      });
      tx.set(db.collection(COLLECTIONS.auditLogs).doc(confAudit.id), confAudit);

      return completedDoc;
    });
    } catch (err) {
      const errObj = err as { statusCode?: number; blockingItems?: unknown };
      if (typeof errObj?.statusCode === 'number' && errObj.statusCode >= 400 && errObj.statusCode < 500) {
        const message = err instanceof Error ? err.message : 'Não foi possível finalizar a conferência.';
        res.status(errObj.statusCode).json({
          error: message,
          ...(errObj.blockingItems ? { blockingItems: errObj.blockingItems } : {}),
        });
        return;
      }
      throw err;
    }

    res.json({
      conference: serializeDetail(finalized),
      committedExitIds: finalized.committedExitIds,
      message: 'Conferência de saída finalizada e estoque baixado com sucesso!',
    });
  })
);

// ==================== 14. CANCEL / DELETE NON-COMMITTED EXIT CONFERENCE ====================

exitConferenceRouter.delete(
  '/exit-conferences/:id',
  requireAuth,
  requireRole(['admin', 'operador']),
  asyncHandler(async (req: AuthedRequest, res: Response) => {
    const id = String(req.params.id);
    const ref = db.collection(COLLECTIONS.exitConferences).doc(id);
    const snap = await ref.get();
    if (!snap.exists) {
      res.status(404).json({ error: 'Conferência de saída não encontrada.' });
      return;
    }
    const conf = snap.data() as ExitConferenceDoc;
    if (conf.committed || conf.status === 'CONCLUÍDA') {
      res.status(409).json({ error: 'Não é possível excluir uma conferência de saída já finalizada.' });
      return;
    }
    await db.runTransaction(async tx => {
      const current = await tx.get(ref);
      if (!current.exists || current.data()?.committed) throw Object.assign(new Error('Conferência já concluída ou removida.'), {statusCode:409});
      if (current.data()?.deliveryMode) throw Object.assign(new Error('Cancele esta carga pelo menu Montagem de Carga.'), {statusCode:409});
      const invoices = (current.data()?.invoices || []) as ExitConferenceInvoiceMeta[];
      const locks = await Promise.all(invoices.filter(i=>i.accessKey).map(i=>tx.get(db.collection(COLLECTIONS.importedInvoices).doc(`${i.accessKey}_exit`))));
      for (const lock of locks) if (lock.data()?.conferenceId === id) tx.delete(lock.ref);
      tx.delete(ref);
    });
    await writeAuditLog({
      userId: req.user!.id,
      userName: req.user!.name,
      operationType: 'CONFERENCIA_SAIDA_CANCELADA',
      entityType: 'exit_conference',
      entityId: id,
      invoiceNumber: (conf.invoices || []).map((i) => i.invoiceNumber).join(', '),
      details: `Conferência de saída pendente cancelada antes da confirmação (${(conf.items || []).length} item(ns)). Nenhum saldo foi alterado.`,
    });
    res.json({ ok: true });
  })
);
