import type {Transaction} from '../postgresDocumentStore.ts';
import {returnInfo,splitReturn,isReturnType,type ReturnInfo} from '../../shared/returns.ts';
import {recordNoStockReturn} from '../returnRecords.ts';
import { registrationDate } from '../registrationDate.ts';
import express, { type Response } from 'express';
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
  type AuthUser,
  type ProductLookupRow,
  type StockPool,
  asyncHandler,
  requireAuth,
  requireRole,
  loadProductLookupIndices,
  normalizeStockPool,
  getStockPoolLabel,
} from '../helpers.ts';
import { MAX_XML_FILES_PER_BATCH, normalizeNfeGtin, parseNfeXml } from '../nfeParser.ts';

export const entryConferenceRouter = express.Router();

export type EntryConferenceStatus =
  | 'AGUARDANDO CONFERÊNCIA'
  | 'EM CONFERÊNCIA'
  | 'AGUARDANDO RECONFERÊNCIA'
  | 'PENDENTE DE RESOLUÇÃO'
  | 'CONCLUÍDA';

export interface ConferenceScanLog {
  scanId: string;
  phase: 'conferencia' | 'reconferencia';
  mode: 'add' | 'set';
  scannedCode: string;
  qty: number;
  unitUsed: string;
  units: number;
  positionCode: string;
  userId: string;
  userName: string;
  scannedAt: string;
}

export interface ConferenceInvoiceMeta {
  fileName: string;
  xmlSha256: string;
  accessKey: string;
  invoiceNumber: string;
  series: string;
  issueDate: string;
  supplierName: string;
  supplierDoc: string;
  recipientName: string;
  recipientDoc: string;
}

export interface ConferenceCountedLot {
  lotId: string;
  qty: number;
  unitUsed: string;
  convertedUnits: number;
  convertedBoxes: number;
  expiryDate: string;
  lotNumber: string;
  positionCode: string;
  userId: string;
  userName: string;
  scannedAt: string;
}

export interface ConferenceItemDoc {
  returnInfo?:ReturnInfo;
  itemId: string;
  itemIndex: number;
  nItem: number;
  lotIndex: number;
  productId: string;
  entryCode: string;
  ean: string;
  xmlEan: string;
  xmlProductCode: string;
  productName: string;
  xmlDescription: string;
  descriptionEdited?: boolean;
  entryUnit: string;
  stockUnit: string;
  qtyPerBox: number;
  xmlQty: number;
  xmlUnit: string;
  xmlConversionFactor: number;
  xmlConvertedQty: number;
  xmlConvertedUnits: number;
  lotNumber: string;
  manufactureDate: string;
  expiryDate: string;
  positionCode: string;
  invoiceNumber?: string;
  accessKey?: string;
  issueDate?: string;
  supplierName?: string;
  series?: string;
  fileName?: string;
  countedQty: number;
  countedUnit: string;
  countedBoxes: number;
  countedUnits: number;
  countedLots?: ConferenceCountedLot[];
  conferred?: boolean;
  firstConferenceQty: number | null;
  firstConferenceUnits: number | null;
  reconferenceQty: number | null;
  reconferenceUnits: number | null;
  scans: ConferenceScanLog[];
  divergent: boolean;
  resolutionChoice: 'xml' | 'conferente' | null;
  resolutionNote: string;
  approvedQty: number | null;
  approvedUnit: string;
  approvedBoxes: number | null;
  approvedUnits: number | null;
  resolvedById: string;
  resolvedByName: string;
  resolvedAt: string;
}

export interface ConferenceHistoryEvent {
  eventId: string;
  type:
    | 'ENTRADA_DIRETA_EFETIVADA'
    | 'REENVIADA_CONFERENCIA'
    | 'CRIADA'
    | 'CONFERENCIA_INICIADA'
    | 'CONFERENCIA_FINALIZADA_OK'
    | 'DIVERGENCIA_DETECTADA'
    | 'RECONFERENCIA_FINALIZADA_OK'
    | 'ENVIADA_RESOLUCAO'
    | 'RESOLVIDA_ADMIN'
    | 'EFETIVADA_ESTOQUE';
  statusBefore: string;
  statusAfter: string;
  userId: string;
  userName: string;
  timestamp: string;
  message: string;
  blindMessage?: string;
}

export interface EntryConferenceDoc {
  id: string;
  clientRequestId: string;
  modality: 'conferencia';
  sourceType?: 'xml' | 'multi_xml' | 'excel';
  status: EntryConferenceStatus;
  pendingFlag: 'FALTA CONFERÊNCIA' | '';
  invoiceNumber: string;
  series: string;
  accessKey: string;
  accessKeys?: string[];
  invoices?: ConferenceInvoiceMeta[];
  issueDate: string;
  supplierName: string;
  supplierDoc: string;
  recipientName: string;
  recipientDoc: string;
  fileName: string;
  xmlSha256: string;
  stockPool: StockPool;
  entryType: string;
  defaultPositionCode: string;
  notes: string;
  items: ConferenceItemDoc[];
  history: ConferenceHistoryEvent[];
  createdById: string;
  createdByName: string;
  createdAt: string;
  updatedAt: string;
  conferenceStartedAt: string;
  conferenceStartedById: string;
  conferenceStartedByName: string;
  firstConferenceFinishedAt: string;
  firstConferenceFinishedById: string;
  firstConferenceFinishedByName: string;
  reconferenceFinishedAt: string;
  reconferenceFinishedById: string;
  reconferenceFinishedByName: string;
  resolvedAt: string;
  resolvedById: string;
  resolvedByName: string;
  committed: boolean;
  committedAt: string;
  committedById: string;
  committedByName: string;
  committedEntryIds: string[];
  xmlImportId: string;
  xmlImportIds?: string[];
}

class HttpError extends Error {
  status: number;
  code?: string;
  constructor(status: number, message: string, code?: string) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

function defaultEntryTypeForPool(pool: StockPool): string {
  if (pool === 'improper') return 'Impróprios';
  if (pool === 'resale') return 'Estoque GDA';
  return 'Compra';
}

function resolveProductForConferenceXml(params: {
  ean: string;
  xmlProductCode: string;
  manualProductId?: string;
  byId: Map<string, ProductLookupRow>;
  byEan: Map<string, ProductLookupRow[]>;
  byEntryCode: Map<string, ProductLookupRow[]>;
}): { product?: ProductLookupRow; identifiedBy?: 'ean' | 'code' | 'manual'; error?: string } {
  const eanClean = normalizeNfeGtin(params.ean);
  const codeClean = params.xmlProductCode.trim();
  const codeKey = codeClean.toUpperCase();

  if (params.manualProductId) {
    const manual = params.byId.get(params.manualProductId);
    if (!manual) return { error: 'Produto selecionado manualmente não encontrado no cadastro.' };
    return { product: manual, identifiedBy: 'manual' };
  }

  if (eanClean) {
    const eanMatches = params.byEan.get(eanClean) ?? [];
    if (eanMatches.length === 1) {
      return { product: eanMatches[0], identifiedBy: 'ean' };
    }
    if (eanMatches.length > 1) {
      return { error: `EAN "${eanClean}" duplicado no cadastro. Selecione o produto manualmente.` };
    }
  }

  if (codeKey) {
    const codeMatches = params.byEntryCode.get(codeKey) ?? [];
    if (codeMatches.length === 1) {
      return { product: codeMatches[0], identifiedBy: 'code' };
    }
    if (codeMatches.length > 1) {
      return { error: `Código "${codeClean}" encontrado em mais de um produto. Selecione manualmente.` };
    }
  }

  return {
    error: eanClean
      ? `Produto não identificado pelo EAN "${eanClean}"${codeClean ? ` nem pelo código "${codeClean}"` : ''}.`
      : `Produto sem EAN válido e código "${codeClean || '-'}" não encontrado no cadastro.`,
  };
}

function normalizeScanToken(raw: string): string {
  return String(raw ?? '').trim().toUpperCase();
}

function normalizeEanDigits(raw: string): string {
  const digits = String(raw ?? '').replace(/\D/g, '');
  if (!digits) return '';
  return digits.replace(/^0+/, '') || '0';
}

function itemMatchesScanCode(item: ConferenceItemDoc, rawCode: string): boolean {
  const token = normalizeScanToken(rawCode);
  if (!token) return false;
  const tokenDigits = normalizeEanDigits(rawCode);

  const candidates = [item.ean, item.xmlEan, item.entryCode, item.xmlProductCode]
    .map((c) => normalizeScanToken(c))
    .filter(Boolean);

  if (candidates.includes(token)) return true;

  if (tokenDigits && tokenDigits.length >= 6) {
    const digitCandidates = [item.ean, item.xmlEan]
      .map((c) => normalizeEanDigits(c))
      .filter((d) => d.length >= 6);
    if (digitCandidates.includes(tokenDigits)) return true;
  }

  return false;
}

/**
 * Evaluates divergence across conference items.
 * When multiple NFs in a single unified conference share the same productId,
 * blind physical scanning may accumulate total physical units on one row; if the
 * product's total counted units match its total expected XML units within UNITS_EPSILON,
 * all rows of that product are approved without false divergence and each NF commits its own qty.
 */
function evaluateConferenceItemsDivergence(items: ConferenceItemDoc[]): {
  hasDivergence: boolean;
  divergentItemIds: Set<string>;
} {
  const divergentItemIds = new Set<string>();
  const groups = new Map<string, ConferenceItemDoc[]>();
  for (const it of items) {
    const key = it.productId || it.itemId;
    const arr = groups.get(key) ?? [];
    arr.push(it);
    groups.set(key, arr);
  }

  for (const group of groups.values()) {
    if (group.length === 1) {
      const it = group[0];
      if (Math.abs(roundUnits(it.countedUnits) - roundUnits(it.xmlConvertedUnits)) > UNITS_EPSILON) {
        divergentItemIds.add(it.itemId);
      }
      continue;
    }

    const allIndividualMatch = group.every(
      (it) => Math.abs(roundUnits(it.countedUnits) - roundUnits(it.xmlConvertedUnits)) <= UNITS_EPSILON
    );
    if (allIndividualMatch) continue;

    const totalCounted = roundUnits(group.reduce((s, it) => s + Number(it.countedUnits ?? 0), 0));
    const totalExpected = roundUnits(group.reduce((s, it) => s + Number(it.xmlConvertedUnits ?? 0), 0));
    if (Math.abs(totalCounted - totalExpected) <= UNITS_EPSILON) {
      continue;
    }

    for (const it of group) {
      if (Math.abs(roundUnits(it.countedUnits) - roundUnits(it.xmlConvertedUnits)) > UNITS_EPSILON) {
        divergentItemIds.add(it.itemId);
      }
    }
  }

  return {
    hasDivergence: divergentItemIds.size > 0,
    divergentItemIds,
  };
}

function collectConferenceAccessKeys(doc: {
  accessKey?: string;
  accessKeys?: string[];
  invoices?: ConferenceInvoiceMeta[];
  items?: Array<{ accessKey?: string }>;
}): string[] {
  const set = new Set<string>();
  const add = (raw?: string) => {
    const clean = String(raw ?? '').replace(/\D/g, '');
    if (/^\d{44}$/.test(clean)) set.add(clean);
  };
  add(doc.accessKey);
  for (const k of doc.accessKeys ?? []) add(k);
  for (const inv of doc.invoices ?? []) add(inv.accessKey);
  for (const it of doc.items ?? []) add(it.accessKey);
  return Array.from(set);
}

/**
 * Sanitizes conference payload so that during blind conference (and ALWAYS for role 'conferente'),
 * original XML quantities are NEVER sent over the wire.
 */
function sanitizeConferenceForResponse(doc: EntryConferenceDoc, isBlind: boolean) {
  const showDivergentFlag =
    doc.status === 'AGUARDANDO RECONFERÊNCIA' ||
    doc.status === 'PENDENTE DE RESOLUÇÃO' ||
    doc.status === 'CONCLUÍDA';

  const items = (doc.items ?? []).map((it) => {
    if (isBlind) {
      return {
        itemId: it.itemId,
        returnInfo:it.returnInfo,
        itemIndex: it.itemIndex,
        nItem: it.nItem,
        lotIndex: it.lotIndex,
        productId: it.productId,
        entryCode: it.entryCode,
        ean: it.ean,
        xmlEan: it.xmlEan,
        xmlProductCode: it.xmlProductCode,
        productName: it.productName,
        xmlDescription: it.xmlDescription,
        entryUnit: it.entryUnit,
        stockUnit: it.stockUnit,
        qtyPerBox: it.qtyPerBox,
        xmlUnit: it.xmlUnit,
        lotNumber: it.lotNumber,
        manufactureDate: it.manufactureDate,
        expiryDate: it.expiryDate,
        positionCode: it.positionCode,
        invoiceNumber: it.invoiceNumber || doc.invoiceNumber,
        issueDate: it.issueDate || doc.issueDate,
        supplierName: it.supplierName || doc.supplierName,
        series: it.series || doc.series,
        fileName: it.fileName || doc.fileName,
        countedQty: it.countedQty,
        countedUnit: it.countedUnit,
        countedBoxes: it.countedBoxes,
        countedUnits: it.countedUnits,
        countedLots: it.countedLots ?? [],
        conferred: Boolean(
          it.conferred ||
            (it.scans && it.scans.length > 0) ||
            (it.countedLots && it.countedLots.length > 0) ||
            it.firstConferenceQty !== null
        ),
        firstConferenceQty: it.firstConferenceQty,
        firstConferenceUnits: it.firstConferenceUnits,
        reconferenceQty: it.reconferenceQty,
        reconferenceUnits: it.reconferenceUnits,
        scans: it.scans ?? [],
        divergent: showDivergentFlag ? Boolean(it.divergent) : false,
      };
    }

    return {
      ...it,
      countedLots: it.countedLots ?? [],
      conferred: Boolean(
        it.conferred ||
          (it.scans && it.scans.length > 0) ||
          (it.countedLots && it.countedLots.length > 0) ||
          it.firstConferenceQty !== null
      ),
      invoiceNumber: it.invoiceNumber || doc.invoiceNumber,
      issueDate: it.issueDate || doc.issueDate,
      supplierName: it.supplierName || doc.supplierName,
      divergent: showDivergentFlag ? Boolean(it.divergent) : false,
      diffUnits: roundUnits(Number(it.countedUnits ?? 0) - Number(it.xmlConvertedUnits ?? 0)),
    };
  });

  const history = (doc.history ?? []).map((h) => ({
    ...h,
    message: isBlind && h.blindMessage ? h.blindMessage : h.message,
  }));

  const divergentCount = showDivergentFlag
    ? (doc.items ?? []).filter((it) => Boolean(it.divergent)).length
    : 0;

  return {
    id: doc.id,
    modality: doc.modality,
    sourceType: doc.sourceType ?? 'xml',
    invoicesCount: doc.invoices && doc.invoices.length > 0 ? doc.invoices.length : 1,
    status: doc.status,
    pendingFlag: doc.pendingFlag,
    invoiceNumber: doc.invoiceNumber,
    series: doc.series,
    accessKey: doc.accessKey,
    issueDate: doc.issueDate,
    supplierName: doc.supplierName,
    supplierDoc: doc.supplierDoc,
    recipientName: doc.recipientName,
    recipientDoc: doc.recipientDoc,
    fileName: doc.fileName,
    stockPool: doc.stockPool,
    stockPoolLabel: getStockPoolLabel(doc.stockPool),
    entryType: doc.entryType,
    defaultPositionCode: doc.defaultPositionCode,
    notes: doc.notes,
    itemsCount: items.length,
    countedItemsCount: items.filter((it) => Number(it.countedUnits ?? 0) > UNITS_EPSILON).length,
    divergentCount,
    items,
    history,
    createdById: doc.createdById,
    createdByName: doc.createdByName,
    createdAt: doc.createdAt,
    updatedAt: doc.updatedAt,
    conferenceStartedAt: doc.conferenceStartedAt,
    conferenceStartedById: doc.conferenceStartedById,
    conferenceStartedByName: doc.conferenceStartedByName,
    firstConferenceFinishedAt: doc.firstConferenceFinishedAt,
    firstConferenceFinishedById: doc.firstConferenceFinishedById,
    firstConferenceFinishedByName: doc.firstConferenceFinishedByName,
    reconferenceFinishedAt: doc.reconferenceFinishedAt,
    reconferenceFinishedById: doc.reconferenceFinishedById,
    reconferenceFinishedByName: doc.reconferenceFinishedByName,
    resolvedAt: doc.resolvedAt,
    resolvedById: doc.resolvedById,
    resolvedByName: doc.resolvedByName,
    committed: Boolean(doc.committed),
    committedAt: doc.committedAt,
    committedById: doc.committedById,
    committedByName: doc.committedByName,
    committedEntryIds: doc.committedEntryIds ?? [],
    blindMode: isBlind,
  };
}

function summarizeConferenceRow(doc: EntryConferenceDoc, isBlind: boolean) {
  const showDivergentFlag =
    doc.status === 'AGUARDANDO RECONFERÊNCIA' ||
    doc.status === 'PENDENTE DE RESOLUÇÃO' ||
    doc.status === 'CONCLUÍDA';
  const items = doc.items ?? [];
  return {
    id: doc.id,
    modality: doc.modality,
    sourceType: doc.sourceType ?? 'xml',
    invoicesCount: doc.invoices && doc.invoices.length > 0 ? doc.invoices.length : 1,
    status: doc.status,
    pendingFlag: doc.pendingFlag,
    invoiceNumber: doc.invoiceNumber,
    series: doc.series,
    accessKey: doc.accessKey,
    issueDate: doc.issueDate,
    supplierName: doc.supplierName,
    fileName: doc.fileName,
    stockPool: doc.stockPool,
    stockPoolLabel: getStockPoolLabel(doc.stockPool),
    entryType: doc.entryType,
    defaultPositionCode: doc.defaultPositionCode,
    itemsCount: items.length,
    countedItemsCount: items.filter((it) => Number(it.countedUnits ?? 0) > UNITS_EPSILON).length,
    divergentCount: showDivergentFlag ? items.filter((it) => Boolean(it.divergent)).length : 0,
    createdByName: doc.createdByName,
    createdAt: doc.createdAt,
    updatedAt: doc.updatedAt,
    conferenceStartedByName: doc.conferenceStartedByName,
    firstConferenceFinishedByName: doc.firstConferenceFinishedByName,
    reconferenceFinishedByName: doc.reconferenceFinishedByName,
    resolvedByName: doc.resolvedByName,
    resolvedAt: doc.resolvedAt,
    committed: Boolean(doc.committed),
    committedAt: doc.committedAt,
    blindMode: isBlind,
  };
}

/**
 * Atomic, idempotent Firestore transaction that commits an entire approved conference invoice
 * into entries, stock_lots, stock_balances, xml_imports, imported_invoices, invoice_items,
 * lot_tracking, warehouse_positions (when existing), and audit_logs.
 */
async function commitConferenceAtomically(params: {
  confId: string;
  user: AuthUser;
  expectedStatuses: EntryConferenceStatus[];
  mode: 'auto_first' | 'auto_reconference' | 'admin_resolve' | 'direct';
  preparedConference?:EntryConferenceDoc;
  requestHash?:string;
  decisionsMap?: Map<string, { choice: 'xml' | 'conferente'; note: string }>;
}): Promise<EntryConferenceDoc> {
  const { confId, user, expectedStatuses, mode, decisionsMap } = params;
  const direct=mode==='direct';
  const confRef = db.collection(COLLECTIONS.entryConferences).doc(confId);
  const now = new Date().toISOString();

  return await db.runTransaction(async (tx) => {
    let conf:EntryConferenceDoc;
    if(params.preparedConference){
      conf=params.preparedConference;
      const receipt=await tx.get(db.collection(COLLECTIONS.auditLogs).doc(directRequestId(conf.clientRequestId)));
      if(receipt.exists){const saved=receipt.data()!;assertReceiptHash(saved,params.requestHash!);return {...conf,...saved.directResult};}
      await assertEntryInvoiceAvailable(tx,collectConferenceAccessKeys(conf));
    }else{
      const confSnap = await tx.get(confRef);
      if (!confSnap.exists)throw new HttpError(404, 'Conferência de entrada não encontrada.');
      conf=confSnap.data() as EntryConferenceDoc;
    }

    if (conf.committed || conf.status === 'CONCLUÍDA') {
      throw new HttpError(409, 'Esta nota fiscal já foi efetivada no estoque e não pode ser duplicada.', 'ALREADY_COMMITTED');
    }
    if (!expectedStatuses.includes(conf.status)) {
      throw new HttpError(
        409,
        `Operação não permitida para o status atual "${conf.status}".`,
        'INVALID_STATUS'
      );
    }

    const allAccessKeys = collectConferenceAccessKeys(conf);
    const dupInvRefs = allAccessKeys.map((k) => ({
      accessKey: k,
      ref: db.collection(COLLECTIONS.importedInvoices).doc(`${k}_entry`),
    }));
    const dupInvSnaps = await Promise.all(dupInvRefs.map((d) => tx.get(d.ref)));
    for (let i = 0; i < dupInvSnaps.length; i++) {
      const snap = dupInvSnaps[i];
      if (snap.exists && snap.data()?.status !== 'Estornada') {
        const dupNf = String(snap.data()?.invoiceNumber ?? conf.invoiceNumber);
        throw new HttpError(
          409,
          `NF ${dupNf} já consta como confirmada no histórico de notas importadas.`,
          'DUPLICATE_INVOICE'
        );
      }
    }

    // Determine final approved items
    const updatedItems: ConferenceItemDoc[] = conf.items.map((item) => {
      const safePerBox = Number.isFinite(item.qtyPerBox) && item.qtyPerBox > 0 ? item.qtyPerBox : 1;

      if (mode === 'admin_resolve') {
        const dec = decisionsMap?.get(item.itemId);
        const choice: 'xml' | 'conferente' = dec?.choice ?? 'xml';
        const note = dec?.note ?? '';
        const finalUnits = choice === 'conferente' ? roundUnits(item.countedUnits) : roundUnits(item.xmlConvertedUnits);
        const finalBoxes = roundUnitsToBoxes(finalUnits, safePerBox);
        const finalUnit = choice === 'conferente' ? item.countedUnit || item.xmlUnit : item.xmlUnit;
        const finalQty = choice === 'conferente' ? item.countedQty : item.xmlQty;

        return {
          ...item,
          resolutionChoice: item.divergent ? choice : 'xml',
          resolutionNote: note,
          approvedQty: finalQty,
          approvedUnit: finalUnit,
          approvedBoxes: finalBoxes,
          approvedUnits: finalUnits,
          resolvedById: user.id,
          resolvedByName: user.name,
          resolvedAt: now,
        };
      }

      // Auto-approved (no divergence): counted matches XML
      return {
        ...item,
        divergent: false,
        resolutionChoice: null,
        approvedQty: item.xmlQty,
        approvedUnit: item.xmlUnit,
        approvedBoxes: item.xmlConvertedQty,
        approvedUnits: item.xmlConvertedUnits,
        resolvedById: user.id,
        resolvedByName: user.name,
        resolvedAt: now,
      };
    });

    const itemsToCommit = updatedItems.filter((it) => Number(it.approvedUnits ?? 0) > UNITS_EPSILON);

    // Documentary returns never touch a stock balance or a physical position.
    const stockItems=itemsToCommit.filter(it=>!it.returnInfo || it.returnInfo.returnToStock);
    const balanceKeys = Array.from(new Set(stockItems.map((it) => `${it.productId}__${it.returnInfo?.returnStockPool||conf.stockPool}`)));
    const perBoxByBalKey = new Map<string, number>();
    for (const it of stockItems) {
      perBoxByBalKey.set(`${it.productId}__${it.returnInfo?.returnStockPool||conf.stockPool}`, it.qtyPerBox > 0 ? it.qtyPerBox : 1);
    }
    const touchedPositions = Array.from(
      new Set(
        stockItems
          .flatMap((it) => [
            normalizePos(it.positionCode || conf.defaultPositionCode),
            ...(it.countedLots ?? []).map((cl) => normalizePos(cl.positionCode || it.positionCode || conf.defaultPositionCode)),
          ])
          .filter(Boolean)
      )
    );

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

    // WRITE PHASE
    const xmlImportId = conf.xmlImportId || crypto.randomUUID();
    const xmlImportIds: string[] = [];
    const xmlImportIdByKey = new Map<string, string>();
    const invoiceMetas: ConferenceInvoiceMeta[] =
      Array.isArray(conf.invoices) && conf.invoices.length > 0
        ? conf.invoices
        : conf.sourceType !== 'excel'
        ? [
            {
              fileName: conf.fileName,
              xmlSha256: conf.xmlSha256,
              accessKey: conf.accessKey,
              invoiceNumber: conf.invoiceNumber,
              series: conf.series,
              issueDate: conf.issueDate,
              supplierName: conf.supplierName,
              supplierDoc: conf.supplierDoc,
              recipientName: conf.recipientName,
              recipientDoc: conf.recipientDoc,
            },
          ]
        : [];

    invoiceMetas.forEach((meta, idx) => {
      const impId = idx === 0 ? xmlImportId : crypto.randomUUID();
      xmlImportIds.push(impId);
      if (meta.accessKey) xmlImportIdByKey.set(meta.accessKey, impId);
    });

    const committedEntryIds: string[] = [];
    const physicalLotsByImport=new Map<string,number>();
    const committedCountByKey = new Map<string, number>();
    const totalCountByKey = new Map<string, number>();
    for (const it of updatedItems) {
      const k = it.accessKey || (invoiceMetas.length === 1 ? invoiceMetas[0].accessKey : '');
      if (k) totalCountByKey.set(k, (totalCountByKey.get(k) ?? 0) + 1);
    }
    const writePerItemAudit = itemsToCommit.length <= 75;

    for (const item of itemsToCommit) {
      const itemPool=item.returnInfo?.returnStockPool||conf.stockPool;
      const safePerBox = Number.isFinite(item.qtyPerBox) && item.qtyPerBox > 0 ? item.qtyPerBox : 1;
      const finalUnitsTotal = roundUnits(Number(item.approvedUnits ?? 0));
      const finalUnitUsed = (item.approvedUnit || item.xmlUnit || item.entryUnit || 'UN').toUpperCase();
      const isStockUnit = finalUnitUsed === (item.stockUnit || 'CX').toUpperCase();
      const conversionFactor = isStockUnit ? 1 : safePerBox;

      const itemInvoiceNumber = (item.invoiceNumber || conf.invoiceNumber || '').trim();
      const itemAccessKey =
        (item.accessKey || (invoiceMetas.length === 1 ? invoiceMetas[0].accessKey : '')).trim();
      const itemEntryDate = registrationDate(now);
      const itemSupplierName = item.supplierName || conf.supplierName || '-';
      const itemXmlImportId =
        (itemAccessKey && xmlImportIdByKey.get(itemAccessKey)) ||
        (conf.sourceType === 'excel' ? '' : xmlImportId);
      const snapshotName =
        item.descriptionEdited && item.xmlDescription ? item.xmlDescription : item.productName;

      if (itemAccessKey) {
        committedCountByKey.set(itemAccessKey, (committedCountByKey.get(itemAccessKey) ?? 0) + 1);
      }

      const resolutionTag =
        direct ? 'Entrada XML direta, sem conferência física' : mode === 'admin_resolve' && item.divergent
          ? item.resolutionChoice === 'conferente'
            ? 'Resolução Admin: Confirmada Qtd. do Conferente'
            : 'Resolução Admin: Confirmada Qtd. da Nota (XML)'
          : mode === 'auto_reconference'
          ? 'Aprovada automaticamente após reconferência'
          : 'Aprovada automaticamente na 1ª conferência';

      // Build validity sub-lots to commit (preserves multiple validities recorded by conferente)
      const validCountedLots = (item.countedLots ?? []).filter((cl) => Number(cl.convertedUnits ?? 0) > UNITS_EPSILON);
      const countedLotsTotalUnits = roundUnits(
        validCountedLots.reduce((s, cl) => s + Number(cl.convertedUnits ?? 0), 0)
      );

      let subLotsToCommit: Array<{
        subIndex: number;
        units: number;
        boxes: number;
        originalQty: number;
        unitUsed: string;
        expiryDate: string;
        lotNumber: string;
        positionCode: string;
      }> = [];

      if (validCountedLots.length > 1 && countedLotsTotalUnits > UNITS_EPSILON) {
        const ratio =
          Math.abs(countedLotsTotalUnits - finalUnitsTotal) <= UNITS_EPSILON
            ? 1
            : finalUnitsTotal / countedLotsTotalUnits;
        let allocatedUnits = 0;
        subLotsToCommit = validCountedLots.map((cl, idx) => {
          const isLast = idx === validCountedLots.length - 1;
          const u = isLast
            ? Math.max(0, roundUnits(finalUnitsTotal - allocatedUnits))
            : roundUnits(Number(cl.convertedUnits) * ratio);
          allocatedUnits = roundUnits(allocatedUnits + u);
          const b = roundUnitsToBoxes(u, safePerBox);
          const uUsed = (cl.unitUsed || finalUnitUsed).toUpperCase();
          const origQ = uUsed === (item.stockUnit || 'CX').toUpperCase() ? b : u;
          return {
            subIndex: idx,
            units: u,
            boxes: b,
            originalQty: origQ,
            unitUsed: uUsed,
            expiryDate: cl.expiryDate || item.expiryDate || '',
            lotNumber: cl.lotNumber || item.lotNumber || '',
            positionCode: normalizePos(cl.positionCode || item.positionCode || conf.defaultPositionCode),
          };
        }).filter((sl) => sl.units > UNITS_EPSILON);
      }

      if (subLotsToCommit.length === 0) {
        const singleLot = validCountedLots.length === 1 ? validCountedLots[0] : null;
        const finalBoxesTotal = roundUnitsToBoxes(finalUnitsTotal, safePerBox);
        const finalOriginalQty = Number(item.approvedQty ?? (isStockUnit ? finalBoxesTotal : finalUnitsTotal));
        subLotsToCommit = [
          {
            subIndex: 0,
            units: finalUnitsTotal,
            boxes: finalBoxesTotal,
            originalQty: finalOriginalQty,
            unitUsed: finalUnitUsed,
            expiryDate: (singleLot?.expiryDate || item.expiryDate || '').trim(),
            lotNumber: (singleLot?.lotNumber || item.lotNumber || '').trim(),
            positionCode: normalizePos(singleLot?.positionCode || item.positionCode || conf.defaultPositionCode),
          },
        ];
      }

      let returnAllocatedUnits = 0;
      for (const subLot of subLotsToCommit) {
        const entryId = crypto.randomUUID();
        const lotId = crypto.randomUUID();
        const finalUnits = subLot.units;
        const finalBoxes = subLot.boxes;
        const finalOriginalQty = subLot.originalQty;
        const subUnitUsed = subLot.unitUsed;
        const subIsStockUnit = subUnitUsed === (item.stockUnit || 'CX').toUpperCase();
        const subConvFactor = subIsStockUnit ? 1 : safePerBox;
        const posCode = subLot.positionCode;
        const lotLabelSuffix =
          subLotsToCommit.length > 1
            ? ` · Validade ${subLot.subIndex + 1}/${subLotsToCommit.length} (${subLot.expiryDate || 'Sem val.'})`
            : '';

        const returnMeta=splitReturn(item.returnInfo,finalOriginalQty,subUnitUsed,item.stockUnit,safePerBox,{totalUnits:finalUnitsTotal,offsetUnits:returnAllocatedUnits});
        returnAllocatedUnits += finalUnits;
        if(returnMeta&&!returnMeta.returnToStock){recordNoStockReturn(tx,{id:entryId,clientRequestId:`conf_${conf.id}_${item.itemId}_${subLot.subIndex}`,entryDate:itemEntryDate,issueDate:item.issueDate||conf.issueDate,productId:item.productId,entryCodeSnapshot:item.xmlProductCode||item.entryCode,eanSnapshot:item.xmlEan||item.ean,productNameSnapshot:snapshotName,originalQty:finalOriginalQty,unitUsed:subUnitUsed,conversionFactor:subConvFactor,entryType:conf.entryType,invoiceNumber:itemInvoiceNumber,xmlImportId:itemXmlImportId,accessKey:itemAccessKey,xmlProductCode:item.xmlProductCode,itemIndex:item.nItem,notes:conf.notes,conferenceId:direct?'':conf.id,entryModality:direct?'direta':'conferencia',conferenceStatus:'CONCLUÍDA – SEM RETORNO AO ESTOQUE'},returnMeta,user,now);committedEntryIds.push(entryId);continue;}
        tx.set(db.collection(COLLECTIONS.entries).doc(entryId), {
          ...(returnMeta||{}),
          id: entryId,
          clientRequestId:
            subLot.subIndex === 0
              ? `conf_${conf.id}_${item.itemId}`
              : `conf_${conf.id}_${item.itemId}_lot_${subLot.subIndex + 1}`,
          entryDate: itemEntryDate,
          issueDate: item.issueDate || conf.issueDate || '',
          productId: item.productId,
          entryCodeSnapshot: item.xmlProductCode || item.entryCode || '',
          eanSnapshot: item.xmlEan || item.ean || '',
          productNameSnapshot: snapshotName,
          xmlDescription: item.xmlDescription || item.productName,
          originalQty: finalOriginalQty,
          unitUsed: subUnitUsed,
          conversionFactor: subConvFactor,
          convertedQty: finalBoxes,
          convertedUnits: finalUnits,
          lotNumber: subLot.lotNumber,
          manufactureDate: item.manufactureDate || '',
          expiryDate: subLot.expiryDate,
          entryType: conf.entryType,
          stockPool: itemPool,
          positionCode: posCode,
          invoiceNumber: itemInvoiceNumber,
          xmlImportId: itemXmlImportId,
          accessKey: itemAccessKey,
          xmlProductCode: item.xmlProductCode,
          conferenceId: direct?'':conf.id,
          entryModality: direct?'direta':'conferencia',
          conferenceStatus: direct?'CONCLUÍDA – ENTRADA DIRETA':'CONCLUÍDA',
          notes: `${direct?'Entrada XML Direta':'Entrada com Conferência'} (${conf.sourceType === 'excel' ? 'Excel' : `NF ${itemInvoiceNumber}`} · ${itemSupplierName}) · ${resolutionTag}${lotLabelSuffix}${
            item.resolutionNote ? ` · Obs: ${item.resolutionNote}` : ''
          }${conf.notes?` · Obs. da entrada: ${conf.notes}`:''}`,
          status: 'Confirmada',
          reversalReason: '',
          reversedBy: '',
          reversedAt: '',
          userId: user.id,
          userName: user.name,
          createdAt: now,
        });

        physicalLotsByImport.set(itemXmlImportId,(physicalLotsByImport.get(itemXmlImportId)||0)+1);
        tx.set(db.collection(COLLECTIONS.stockLots).doc(lotId), {
          id: lotId,
          productId: item.productId,
          positionCode: posCode,
          stockPool: itemPool,
          entryType: conf.entryType,
          lotNumber: subLot.lotNumber,
          manufactureDate: item.manufactureDate || '',
          expiryDate: subLot.expiryDate,
          invoiceNumber: itemInvoiceNumber,
          entryId,
          initialQtyBoxes: finalBoxes,
          remainingQtyBoxes: finalBoxes,
          initialQtyUnits: finalUnits,
          remainingQtyUnits: finalUnits,
          createdAt: now,
          updatedAt: now,
        });

        if (conf.sourceType !== 'excel') {
          const invItemId = crypto.randomUUID();
          tx.set(db.collection(COLLECTIONS.invoiceItems).doc(invItemId), {
            id: invItemId,
            xmlImportId: itemXmlImportId,
            accessKey: itemAccessKey,
            invoiceNumber: itemInvoiceNumber,
            direction: 'entry',
            itemIndex: item.nItem,
            xmlProductCode: item.xmlProductCode,
            xmlDescription: item.xmlDescription,
            xmlEan: item.xmlEan,
            productId: item.productId,
            productName: snapshotName,
            originalQty: finalOriginalQty,
            unitUsed: subUnitUsed,
            conversionFactor: subConvFactor,
            convertedQty: finalBoxes,
            convertedUnits: finalUnits,
            lotNumber: subLot.lotNumber,
            manufactureDate: item.manufactureDate || '',
            expiryDate: subLot.expiryDate,
            positionCode: posCode,
            movementType: conf.entryType,
            stockPool: itemPool,
            movementId: entryId,
            conferenceId: direct?'':conf.id,
            status: 'Confirmada',
            createdAt: now,
          });
        }

        const trackId = crypto.randomUUID();
        tx.set(db.collection(COLLECTIONS.lotTracking).doc(trackId), {
          id: trackId,
          stockLotId: lotId,
          productId: item.productId,
          direction: 'entry',
          movementId: entryId,
          accessKey: itemAccessKey,
          invoiceNumber: itemInvoiceNumber,
          lotNumber: subLot.lotNumber,
          manufactureDate: item.manufactureDate || '',
          expiryDate: subLot.expiryDate,
          positionCode: posCode,
          stockPool: itemPool,
          qtyBoxes: finalBoxes,
          qtyUnits: finalUnits,
          userId: user.id,
          userName: user.name,
          createdAt: now,
        });

        const balKey = `${item.productId}__${itemPool}`;
        const bal = balMap.get(balKey)!;
        bal.totalEntriesUnits = roundUnits(bal.totalEntriesUnits + finalUnits);
        bal.currentBalanceUnits = roundUnits(bal.totalEntriesUnits - bal.totalExitsUnits);
        bal.totalEntries = roundUnitsToBoxes(bal.totalEntriesUnits, bal.qtyPerBox);
        bal.totalExits = roundUnitsToBoxes(bal.totalExitsUnits, bal.qtyPerBox);
        bal.currentBalance = roundUnitsToBoxes(bal.currentBalanceUnits, bal.qtyPerBox);

        const posInfo = posCode ? posInfoMap.get(posCode) : undefined;
        if (posInfo) {
          posInfo.totalLotBoxes = roundUnitsToBoxes(posInfo.totalLotUnits + finalUnits, safePerBox);
          posInfo.totalLotUnits = roundUnits(posInfo.totalLotUnits + finalUnits);
        }

        if (writePerItemAudit) {
          const auditDoc = buildAuditLogDoc({
            userId: user.id,
            userName: user.name,
            operationType: direct?'ENTRADA_XML_DIRETA':'ENTRADA_CONFERENCIA',
            entityType: 'entry',
            entityId: entryId,
            productName: snapshotName,
            originalQty: finalOriginalQty,
            unitUsed: subUnitUsed,
            convertedQty: finalBoxes,
            positionCode: posCode,
            invoiceNumber: itemInvoiceNumber,
            details: `NF ${itemInvoiceNumber || '-'} | ${getStockPoolLabel(itemPool)} | ${resolutionTag}${lotLabelSuffix} | Previsto: ${item.xmlConvertedUnits} UN · Conferido: ${item.countedUnits} UN · Efetivado lote: ${finalUnits} UN`,
          });
          tx.set(db.collection(COLLECTIONS.auditLogs).doc(auditDoc.id), auditDoc);
        }

        committedEntryIds.push(entryId);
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

    // Write xml_imports & imported_invoices locks for each XML invoice (skip for Excel-only)
    const lockedKeys = new Set<string>();
    invoiceMetas.forEach((meta, idx) => {
      const impId = xmlImportIds[idx] || xmlImportId;
      const key = String(meta.accessKey ?? '').replace(/\D/g, '');
      const processedForMeta =
        key && committedCountByKey.has(key)
          ? committedCountByKey.get(key)!
          : invoiceMetas.length === 1
          ? committedEntryIds.length
          : 0;
      const totalForMeta =
        key && totalCountByKey.has(key)
          ? totalCountByKey.get(key)!
          : invoiceMetas.length === 1
          ? updatedItems.length
          : processedForMeta;

      tx.set(db.collection(COLLECTIONS.xmlImports).doc(impId), {
        id: impId,
        direction: 'entry',
        fileName: meta.fileName || conf.fileName,
        accessKey: key,
        invoiceNumber: meta.invoiceNumber || conf.invoiceNumber,
        series: meta.series || '',
        issueDate: meta.issueDate || conf.issueDate,
        issuerName: meta.supplierName || conf.supplierName,
        issuerDoc: meta.supplierDoc || conf.supplierDoc,
        recipientName: meta.recipientName || conf.recipientName,
        recipientDoc: meta.recipientDoc || conf.recipientDoc,
        xmlSha256: meta.xmlSha256 || conf.xmlSha256,
        totalItems: totalForMeta,
        processedItems: processedForMeta,
        pendingItems: 0,
        lotsRegistered: physicalLotsByImport.get(impId)||0,
        status: 'Confirmada',
        resultSummary: `${direct?'Entrada XML direta':'Entrada com Conferência'} efetivada (${getStockPoolLabel(conf.stockPool)}): ${processedForMeta} item(ns).`,
        conferenceId: direct?'':conf.id,
        userId: user.id,
        userName: user.name,
        importedAt: now,
      });

      if (/^\d{44}$/.test(key) && !lockedKeys.has(key)) {
        lockedKeys.add(key);
        tx.set(db.collection(COLLECTIONS.importedInvoices).doc(`${key}_entry`), {
          accessKey: key,
          direction: 'entry',
          invoiceNumber: meta.invoiceNumber || conf.invoiceNumber,
          xmlImportId: impId,
          conferenceId: direct?'':conf.id,
          status: 'Confirmada',
          confirmedById: user.id,
          confirmedByName: user.name,
          confirmedAt: now,
        });
      }
    });

    // Ensure any remaining 44-digit access keys also receive duplicate locks
    for (const key of allAccessKeys) {
      if (lockedKeys.has(key)) continue;
      lockedKeys.add(key);
      tx.set(db.collection(COLLECTIONS.importedInvoices).doc(`${key}_entry`), {
        accessKey: key,
        direction: 'entry',
        invoiceNumber: conf.invoiceNumber,
        xmlImportId,
        conferenceId: direct?'':conf.id,
        status: 'Confirmada',
        confirmedById: user.id,
        confirmedByName: user.name,
        confirmedAt: now,
      });
    }

    const historyEvent: ConferenceHistoryEvent = {
      eventId: crypto.randomUUID(),
      type:
        direct ? 'ENTRADA_DIRETA_EFETIVADA' : mode === 'admin_resolve'
          ? 'RESOLVIDA_ADMIN'
          : mode === 'auto_reconference'
          ? 'RECONFERENCIA_FINALIZADA_OK'
          : 'CONFERENCIA_FINALIZADA_OK',
      statusBefore: conf.status,
      statusAfter: 'CONCLUÍDA',
      userId: user.id,
      userName: user.name,
      timestamp: now,
      message:
        direct ? `Entrada XML direta efetivada por ${user.name}, sem conferência física (${committedEntryIds.length} item(ns)).` : mode === 'admin_resolve'
          ? `Divergências resolvidas administrativamente por ${user.name} e entrada efetivada no ${getStockPoolLabel(conf.stockPool)} (${committedEntryIds.length} item(ns)).`
          : mode === 'auto_reconference'
          ? `Reconferência concluída sem divergências por ${user.name}. Entrada efetivada automaticamente no ${getStockPoolLabel(conf.stockPool)} (${committedEntryIds.length} item(ns)).`
          : `Conferência concluída sem divergências por ${user.name}. Entrada efetivada automaticamente no ${getStockPoolLabel(conf.stockPool)} (${committedEntryIds.length} item(ns)).`,
    };

    const nextDoc: EntryConferenceDoc = {
      ...conf,
      status: 'CONCLUÍDA',
      pendingFlag: '',
      items: updatedItems,
      history: [...(conf.history ?? []), historyEvent],
      updatedAt: now,
      ...(mode === 'auto_first'
        ? {
            firstConferenceFinishedAt: now,
            firstConferenceFinishedById: user.id,
            firstConferenceFinishedByName: user.name,
          }
        : {}),
      ...(mode === 'auto_reconference'
        ? {
            reconferenceFinishedAt: now,
            reconferenceFinishedById: user.id,
            reconferenceFinishedByName: user.name,
          }
        : {}),
      ...(mode === 'admin_resolve'
        ? {
            resolvedAt: now,
            resolvedById: user.id,
            resolvedByName: user.name,
          }
        : {}),
      committed: true,
      committedAt: now,
      committedById: user.id,
      committedByName: user.name,
      committedEntryIds,
      xmlImportId: conf.sourceType === 'excel' ? '' : xmlImportId,
      xmlImportIds,
    };

    if(!direct)tx.set(confRef, nextDoc);

    const summaryAudit = buildAuditLogDoc({
      userId: user.id,
      userName: user.name,
      operationType: direct ? 'ENTRADA_XML_DIRETA_EFETIVADA' : mode === 'admin_resolve' ? 'CONFERENCIA_ENTRADA_RESOLVIDA' : 'CONFERENCIA_ENTRADA_EFETIVADA',
      entityType: direct?'xml_import':'entry_conference',
      entityId: conf.id,
      invoiceNumber: conf.invoiceNumber,
      details: historyEvent.message,
    });
    if(direct){
      const directResult={id:conf.id,invoiceNumber:conf.invoiceNumber,committed:true,status:'CONCLUÍDA',committedAt:now,committedEntryIds,xmlImportId:nextDoc.xmlImportId,xmlImportIds};
      tx.set(db.collection(COLLECTIONS.auditLogs).doc(directRequestId(conf.clientRequestId)),{...summaryAudit,id:directRequestId(conf.clientRequestId),requestHash:params.requestHash,directResult});
    }else tx.set(db.collection(COLLECTIONS.auditLogs).doc(summaryAudit.id), summaryAudit);

    return nextDoc;
  });
}

// The two import modes share validation and stock writes; direct imports never create a reader task.
function directRequestId(clientRequestId:string){return 'entry_xml_direct_'+crypto.createHash('sha256').update(clientRequestId).digest('hex');}
function directPayloadHash(body:Record<string,unknown>){
 const ordered=(value:any):any=>Array.isArray(value)?value.map(ordered):value&&typeof value==='object'?Object.fromEntries(Object.keys(value).sort().map(k=>[k,ordered(value[k])])):value;
 const {clientRequestId:_ignored,...payload}=body;
 return crypto.createHash('sha256').update(JSON.stringify(ordered(payload))).digest('hex');
}
function assertReceiptHash(receipt:Record<string,any>,hash:string){if(receipt.requestHash!==hash)throw new HttpError(409,'Esta confirmação já foi usada com outros dados. Reabra a importação e revise os itens.');}
async function assertEntryInvoiceAvailable(tx:Transaction,keys:string[]){
 for(const key of keys){
  const [lock,single,multi]=await Promise.all([tx.get(db.collection(COLLECTIONS.importedInvoices).doc(`${key}_entry`)),tx.get(db.collection(COLLECTIONS.entryConferences).where('accessKey','==',key)),tx.get(db.collection(COLLECTIONS.entryConferences).where('accessKeys','array-contains',key))]);
  if((lock.exists&&lock.data()?.status!=='Estornada')||!single.empty||!multi.empty)throw new HttpError(409,'Uma das notas já foi importada ou está reservada para conferência. Nenhum item desta confirmação foi lançado.','DUPLICATE_INVOICE');
 }
}

// ==================== ROUTES ====================

// 1. Parse XML (single OR multi-XML batch) for Entrada com Conferência (admin/operador only)
// Applies strict EAN-13 starting with '7' rule exclusively for Entrada com Conferência XML reading.
entryConferenceRouter.post(
  '/entry-conferences/parse-xml',
  requireAuth,
  requireRole(['admin', 'operador']),
  asyncHandler(async (req: AuthedRequest, res: Response) => {
    const isMultiPayload = Array.isArray(req.body?.files);
    const rawFiles: Array<{ fileName: string; content: string }> = isMultiPayload
      ? req.body.files.map((f: Record<string, unknown>, i: number) => ({
          fileName: String(f?.fileName ?? `nfe_${i + 1}.xml`).slice(0, 200),
          content: typeof f?.content === 'string' ? f.content : '',
        }))
      : [
          {
            fileName: String(req.body?.fileName ?? 'nfe.xml').slice(0, 200),
            content: typeof req.body?.content === 'string' ? req.body.content : '',
          },
        ];

    if (rawFiles.length === 0) {
      res.status(400).json({ error: 'Nenhum arquivo XML informado.' });
      return;
    }
    if (rawFiles.length > MAX_XML_FILES_PER_BATCH) {
      res.status(400).json({
        error: `Limite máximo de ${MAX_XML_FILES_PER_BATCH} arquivos XML por lote excedido.`,
      });
      return;
    }

    const { byId, byEan, byEntryCode } = await loadProductLookupIndices();

    const parsedInvoices: Array<{
      invoice: ConferenceInvoiceMeta & {
        duplicateConfirmed: {
          invoiceNumber: string;
          confirmedAt: string;
          confirmedByName: string;
        } | null;
        duplicateConference: {
          id: string;
          status: string;
          createdAt: string;
          createdByName: string;
        } | null;
      };
      items: Array<Record<string, unknown>>;
    }> = [];
    const parseErrors: Array<{ fileName: string; error: string }> = [];
    const seenAccessKeys = new Set<string>();

    for (const file of rawFiles) {
      if (!file.content.trim()) {
        parseErrors.push({ fileName: file.fileName, error: 'Conteúdo do arquivo XML vazio.' });
        continue;
      }

      let parsed;
      try {
        parsed = parseNfeXml(file.fileName, file.content, { strictEan13StartingWith7: true });
      } catch (err) {
        parseErrors.push({
          fileName: file.fileName,
          error: err instanceof Error ? err.message : 'XML de NF-e inválido.',
        });
        continue;
      }

      if (seenAccessKeys.has(parsed.accessKey)) {
        parseErrors.push({
          fileName: file.fileName,
          error: `Arquivo duplicado no mesmo lote (NF ${parsed.invoiceNumber} já foi lida).`,
        });
        continue;
      }
      seenAccessKeys.add(parsed.accessKey);

      const [dupInvSnap, existingConfDirectSnap, existingConfArraySnap] = await Promise.all([
        db.collection(COLLECTIONS.importedInvoices).doc(`${parsed.accessKey}_entry`).get(),
        db.collection(COLLECTIONS.entryConferences).where('accessKey', '==', parsed.accessKey).limit(1).get(),
        db
          .collection(COLLECTIONS.entryConferences)
          .where('accessKeys', 'array-contains', parsed.accessKey)
          .limit(1)
          .get(),
      ]);

      const dupInv =
        dupInvSnap.exists && dupInvSnap.data()?.status === 'Confirmada'
          ? {
              invoiceNumber: String(dupInvSnap.data()?.invoiceNumber ?? parsed.invoiceNumber),
              confirmedAt: String(dupInvSnap.data()?.confirmedAt ?? ''),
              confirmedByName: String(dupInvSnap.data()?.confirmedByName ?? ''),
            }
          : null;

      const existingConfDoc = (
        existingConfDirectSnap.docs[0] ?? existingConfArraySnap.docs[0]
      )?.data() as EntryConferenceDoc | undefined;

      const items = parsed.items.map((it, idx) => {
        const resolved = resolveProductForConferenceXml({
          ean: it.ean,
          xmlProductCode: it.xmlProductCode,
          byId,
          byEan,
          byEntryCode,
        });
        const product = resolved.product;
        const unitNorm = (it.unit || product?.entryUnit || 'UN').trim().toUpperCase();
        let convertedUnits = 0;
        let convertedQty = 0;
        let conversionFactor = 1;
        let unitError = '';

        if (product) {
          const entryU = product.entryUnit.toUpperCase();
          const stockU = product.stockUnit.toUpperCase();
          if (unitNorm !== entryU && unitNorm !== stockU) {
            unitError = `Unidade XML "${unitNorm}" difere do cadastro (${entryU}/${stockU}). Ajuste antes de enviar.`;
          } else {
            const calc = computeMovementUnitsAndBoxes(it.qty, unitNorm, stockU, product.qtyPerBox);
            conversionFactor = calc.conversionFactor;
            convertedUnits = calc.convertedUnits;
            convertedQty = calc.convertedQty;
          }
        }

        return {
          rowKey: `${parsed.accessKey}_${it.nItem}_${it.lotIndex}_${idx}`,
          nItem: it.nItem,
          lotIndex: it.lotIndex,
          invoiceNumber: parsed.invoiceNumber,
          accessKey: parsed.accessKey,
          issueDate: parsed.issueDate,
          supplierName: parsed.issuerName,
          series: parsed.series,
          fileName: parsed.fileName,
          xmlProductCode: it.xmlProductCode,
          xmlDescription: it.xmlDescription,
          xmlUnitPrice:it.xmlUnitPrice,xmlLineTotal:it.xmlLineTotal,xmlPriceQty:it.xmlPriceQty,xmlPriceUnit:it.xmlPriceUnit,
          // Strictly preserve empty string when XML lacked a 13-digit EAN starting with 7
          ean: it.ean,
          xmlQty: it.qty,
          xmlUnit: unitNorm,
          lotNumber: it.lotNumber,
          manufactureDate: it.manufactureDate,
          expiryDate: it.xmlExpiryDate,
          hasLotInXml: it.hasLotInXml,
          lotSumDivergence: it.lotSumDivergence,
          lotSumMessage: it.lotSumMessage,
          matchedProduct: product
            ? {
                id: product.id,
                entryCode: product.entryCode,
                ean: product.ean,
                name: product.name,
                entryUnit: product.entryUnit,
                stockUnit: product.stockUnit,
                qtyPerBox: product.qtyPerBox,
                status: product.status,
              }
            : null,
          identifiedBy: resolved.identifiedBy ?? null,
          matchError:
            resolved.error ??
            (product && product.status !== 'Ativo' ? `Produto "${product.name}" está inativo.` : ''),
          unitError,
          conversionFactor,
          convertedQty,
          convertedUnits,
        };
      });

      parsedInvoices.push({
        invoice: {
          fileName: parsed.fileName,
          xmlSha256: parsed.xmlSha256,
          accessKey: parsed.accessKey,
          invoiceNumber: parsed.invoiceNumber,
          series: parsed.series,
          issueDate: parsed.issueDate,
          supplierName: parsed.issuerName,
          supplierDoc: parsed.issuerDoc,
          recipientName: parsed.recipientName,
          recipientDoc: parsed.recipientDoc,
          duplicateConfirmed: dupInv,
          duplicateConference: existingConfDoc
            ? {
                id: existingConfDoc.id,
                status: existingConfDoc.status,
                createdAt: existingConfDoc.createdAt,
                createdByName: existingConfDoc.createdByName,
              }
            : null,
        },
        items,
      });
    }

    if (!isMultiPayload) {
      if (parsedInvoices.length === 0) {
        res.status(400).json({ error: parseErrors[0]?.error || 'XML de NF-e inválido.' });
        return;
      }
      res.json({
        invoice: parsedInvoices[0].invoice,
        items: parsedInvoices[0].items,
        invoices: parsedInvoices,
        parseErrors,
      });
      return;
    }

    res.json({
      invoices: parsedInvoices,
      parseErrors,
    });
  })
);

// 2. Create Pending Entry Conference (ZERO stock commit!) — supports single XML, multi-XML, and Excel paste
entryConferenceRouter.post(
  ['/entry-conferences','/entry-imports/direct'],
  requireAuth,
  requireRole(['admin', 'operador']),
  asyncHandler(async (req: AuthedRequest, res: Response) => {
    const body = req.body ?? {};
    const direct=req.path==='/entry-imports/direct';
    const rawStockPool = String(body.stockPool ?? '').trim().toLowerCase();
    if (!['normal', 'resale', 'improper'].includes(rawStockPool)) {
      res.status(400).json({
        error: 'Selecione o ESTOQUE DE DESTINO obrigatório (Estoque Normal, Estoque GDA ou Estoque de Impróprios).',
      });
      return;
    }
    const stockPool = normalizeStockPool(rawStockPool);
    const rawSourceType = String(body.sourceType ?? '').trim().toLowerCase();
    const rawInvoices: ConferenceInvoiceMeta[] = Array.isArray(body.invoices)
      ? body.invoices.map((inv: Record<string, unknown>) => ({
          fileName: String(inv?.fileName ?? 'nfe.xml').trim(),
          xmlSha256: String(inv?.xmlSha256 ?? '').trim(),
          accessKey: String(inv?.accessKey ?? '').replace(/\D/g, ''),
          invoiceNumber: String(inv?.invoiceNumber ?? '').trim(),
          series: String(inv?.series ?? '').trim(),
          issueDate: String(inv?.issueDate ?? '').trim() || new Date().toISOString().slice(0, 10),
          supplierName: String(inv?.supplierName ?? '').trim(),
          supplierDoc: String(inv?.supplierDoc ?? '').trim(),
          recipientName: String(inv?.recipientName ?? '').trim(),
          recipientDoc: String(inv?.recipientDoc ?? '').trim(),
        }))
      : [];

    const sourceType: 'xml' | 'multi_xml' | 'excel' =
      rawSourceType === 'excel'
        ? 'excel'
        : rawSourceType === 'multi_xml' || rawInvoices.length > 1
        ? 'multi_xml'
        : 'xml';

    const rawItems = Array.isArray(body.items) ? body.items : [];
    if (rawItems.length === 0) {
      res.status(400).json({ error: 'Informe ao menos um item válido para conferência.' });
      return;
    }

    const todayStr = new Date().toISOString().slice(0, 10);
    const uniqueItemNfs: string[] = Array.from(
      new Set<string>(
        (rawItems as Array<Record<string, unknown>>)
          .map((r) => String(r?.invoiceNumber ?? '').trim())
          .filter((v: string) => Boolean(v))
      )
    );
    const uniqueInvoiceMetaNfs: string[] = Array.from(
      new Set<string>(rawInvoices.map((inv) => String(inv.invoiceNumber ?? '').trim()).filter(Boolean))
    );
    const combinedNfs: string[] = uniqueInvoiceMetaNfs.length > 0 ? uniqueInvoiceMetaNfs : uniqueItemNfs;

    let invoiceNumber = String(body.invoiceNumber ?? '').trim();
    if (!invoiceNumber) {
      if (combinedNfs.length === 1) {
        invoiceNumber = combinedNfs[0];
      } else if (combinedNfs.length > 1) {
        invoiceNumber =
          combinedNfs.length <= 4
            ? combinedNfs.join(', ')
            : `${combinedNfs.slice(0, 3).join(', ')} (+${combinedNfs.length - 3} NFs)`;
      } else if (sourceType === 'excel') {
        const [y, m, d] = todayStr.split('-');
        invoiceNumber = `EXCEL-${d}/${m}/${y}`;
      }
    }

    if (!invoiceNumber) {
      res.status(400).json({ error: 'Número da Nota Fiscal obrigatório.' });
      return;
    }

    const accessKey =
      rawInvoices.length === 1
        ? rawInvoices[0].accessKey
        : String(body.accessKey ?? '').replace(/\D/g, '');
    const issueDate =
      String(body.issueDate ?? '').trim() ||
      rawInvoices[0]?.issueDate ||
      String((rawItems[0] as Record<string, unknown>)?.issueDate ?? '').trim() ||
      todayStr;
    const series = String(body.series ?? rawInvoices[0]?.series ?? '').trim();
    const uniqueSuppliers = Array.from(
      new Set(rawInvoices.map((i) => i.supplierName).filter(Boolean))
    );
    const supplierName =
      String(body.supplierName ?? '').trim() ||
      (uniqueSuppliers.length === 1
        ? uniqueSuppliers[0]
        : uniqueSuppliers.length > 1
        ? `${uniqueSuppliers[0]} (+${uniqueSuppliers.length - 1})`
        : sourceType === 'excel'
        ? 'Planilha Excel'
        : '');
    const supplierDoc = String(body.supplierDoc ?? rawInvoices[0]?.supplierDoc ?? '').trim();
    const recipientName = String(body.recipientName ?? rawInvoices[0]?.recipientName ?? '').trim();
    const recipientDoc = String(body.recipientDoc ?? rawInvoices[0]?.recipientDoc ?? '').trim();
    const fileName =
      String(body.fileName ?? '').trim() ||
      (rawInvoices.length > 1
        ? `${rawInvoices.length} arquivos XML`
        : rawInvoices[0]?.fileName || (sourceType === 'excel' ? 'colagem_excel' : 'nfe.xml'));
    const xmlSha256 = String(body.xmlSha256 ?? rawInvoices[0]?.xmlSha256 ?? '').trim();
    const entryType = String(body.entryType ?? '').trim() || defaultEntryTypeForPool(stockPool);
    const defaultPositionCode = normalizePos(String(body.defaultPositionCode ?? ''));
    const notes = String(body.notes ?? '').trim();
    const clientRequestId = String(body.clientRequestId ?? '').trim() || `conf_req_${crypto.randomUUID()}`;
    const requestHash=direct?directPayloadHash(body):'';
    if(direct){
      const receipt=await db.collection(COLLECTIONS.auditLogs).doc(directRequestId(clientRequestId)).get();
      if(receipt.exists){const saved=receipt.data()!;assertReceiptHash(saved,requestHash);res.json({idempotent:true,conference:saved.directResult});return;}
    }


    if (!/^\d{4}-\d{2}-\d{2}$/.test(issueDate)) {
      res.status(400).json({ error: 'Data de emissão inválida.' });
      return;
    }

    const allAccessKeys = collectConferenceAccessKeys({
      accessKey,
      invoices: rawInvoices,
      items: rawItems.map((r: Record<string, unknown>) => ({
        accessKey: String(r?.accessKey ?? ''),
      })),
    });

    // Idempotency check
    const idemSnap = await db
      .collection(COLLECTIONS.entryConferences)
      .where('clientRequestId', '==', clientRequestId)
      .limit(1)
      .get();
    if (!direct && !idemSnap.empty) {
      const existing = idemSnap.docs[0].data() as EntryConferenceDoc;
      res.json({ idempotent: true, conference: sanitizeConferenceForResponse(existing, false) });
      return;
    }

    // Duplicate NF check across ALL access keys (single or multi-XML)
    if (!direct && allAccessKeys.length > 0) {
      const keyChecks = await Promise.all(
        allAccessKeys.map(async (key) => {
          const [invSnap, confDirectSnap, confArraySnap] = await Promise.all([
            db.collection(COLLECTIONS.importedInvoices).doc(`${key}_entry`).get(),
            db.collection(COLLECTIONS.entryConferences).where('accessKey', '==', key).limit(1).get(),
            db
              .collection(COLLECTIONS.entryConferences)
              .where('accessKeys', 'array-contains', key)
              .limit(1)
              .get(),
          ]);
          return { key, invSnap, confDirectSnap, confArraySnap };
        })
      );

      for (const chk of keyChecks) {
        const metaNf =
          rawInvoices.find((i) => i.accessKey === chk.key)?.invoiceNumber || invoiceNumber;
        if (chk.invSnap.exists && chk.invSnap.data()?.status === 'Confirmada') {
          res.status(409).json({
            error: `A NF ${metaNf} já foi importada e confirmada anteriormente no estoque.`,
          });
          return;
        }
        const existingConf = (chk.confDirectSnap.docs[0] ?? chk.confArraySnap.docs[0])?.data() as
          | EntryConferenceDoc
          | undefined;
        if (existingConf) {
          res.status(409).json({
            error: `A NF ${metaNf} já possui conferência registrada (status: ${existingConf.status}).`,
          });
          return;
        }
      }
    }

    const { byId, byEan, byEntryCode } = await loadProductLookupIndices();

    const itemErrors: string[] = [];
    const builtItems: ConferenceItemDoc[] = [];

    rawItems.forEach((raw: Record<string, unknown>, idx: number) => {
      const manualProductId = String(raw.productId ?? raw.manualProductId ?? '').trim();
      const xmlProductCode = String(raw.xmlProductCode ?? '').trim();
      const xmlDescription = String(raw.xmlDescription ?? '').trim();
      const descriptionEdited = Boolean(raw.descriptionEdited);
      const xmlEan = normalizeNfeGtin(raw.ean ?? raw.xmlEan);
      const xmlQty = Number(raw.xmlQty ?? raw.originalQty);
      const xmlUnit = String(raw.xmlUnit ?? raw.unitUsed ?? '').trim().toUpperCase();
      const lotNumber = String(raw.lotNumber ?? '').trim();
      const manufactureDate = String(raw.manufactureDate ?? '').trim();
      const expiryDate = String(raw.expiryDate ?? '').trim();
      const positionCode = normalizePos(String(raw.positionCode ?? defaultPositionCode));
      const nItem = Number(raw.nItem ?? idx + 1);
      const lotIndex = Number(raw.lotIndex ?? 0);
      const itemInvoiceNumber = String(raw.invoiceNumber ?? '').trim() || invoiceNumber;
      const itemAccessKey = String(raw.accessKey ?? '').replace(/\D/g, '') || (rawInvoices.length <= 1 ? accessKey : '');
      const itemIssueDate = String(raw.issueDate ?? '').trim() || issueDate;
      const itemSupplierName = String(raw.supplierName ?? '').trim() || supplierName;
      const itemSeries = String(raw.series ?? '').trim() || series;
      const itemFileName = String(raw.fileName ?? '').trim() || fileName;

      const resolved = resolveProductForConferenceXml({
        ean: xmlEan,
        xmlProductCode,
        manualProductId: manualProductId || undefined,
        byId,
        byEan,
        byEntryCode,
      });

      const product = resolved.product;
      if (!product) {
        itemErrors.push(`Item #${idx + 1}: ${resolved.error || 'Produto não identificado no cadastro.'}`);
        return;
      }
      if (product.status !== 'Ativo') {
        itemErrors.push(`Item #${idx + 1}: Produto "${product.name}" está inativo.`);
        return;
      }
      if (!Number.isFinite(xmlQty) || xmlQty <= 0) {
        itemErrors.push(`Item #${idx + 1} (${product.name}): Quantidade deve ser maior que zero.`);
        return;
      }

      const unitToUse = xmlUnit || product.entryUnit.toUpperCase();
      const entryU = product.entryUnit.toUpperCase();
      const stockU = product.stockUnit.toUpperCase();
      if (unitToUse !== entryU && unitToUse !== stockU) {
        itemErrors.push(
          `Item #${idx + 1} (${product.name}): Unidade "${unitToUse}" incompatível com cadastro (${entryU}/${stockU}).`
        );
        return;
      }
      if (itemIssueDate && !/^\d{4}-\d{2}-\d{2}$/.test(itemIssueDate)) {
        itemErrors.push(`Item #${idx + 1} (${product.name}): Data da nota/entrada inválida.`);
        return;
      }
      if (manufactureDate && !/^\d{4}-\d{2}-\d{2}$/.test(manufactureDate)) {
        itemErrors.push(`Item #${idx + 1} (${product.name}): Data de fabricação inválida.`);
        return;
      }
      if (expiryDate && !/^\d{4}-\d{2}-\d{2}$/.test(expiryDate)) {
        itemErrors.push(`Item #${idx + 1} (${product.name}): Data de vencimento inválida.`);
        return;
      }

      const calc = computeMovementUnitsAndBoxes(xmlQty, unitToUse, stockU, product.qtyPerBox);

      let info:ReturnInfo|undefined;
      try{info=returnInfo(raw,entryType,product,xmlQty,unitToUse);}catch(e){itemErrors.push(`Item #${idx+1}: ${e instanceof Error?e.message:'Devolução inválida.'}`);return;}
      builtItems.push({
        ...(info ? {returnInfo:info} : {}),
        itemId: crypto.randomUUID(),
        itemIndex: idx + 1,
        nItem,
        lotIndex,
        productId: product.id,
        entryCode: product.entryCode || xmlProductCode,
        ean: xmlEan || product.ean,
        xmlEan,
        xmlProductCode,
        productName: descriptionEdited && xmlDescription ? xmlDescription : product.name,
        xmlDescription: xmlDescription || product.name,
        descriptionEdited,
        entryUnit: entryU,
        stockUnit: stockU,
        qtyPerBox: product.qtyPerBox,
        xmlQty,
        xmlUnit: unitToUse,
        xmlConversionFactor: calc.conversionFactor,
        xmlConvertedQty: calc.convertedQty,
        xmlConvertedUnits: calc.convertedUnits,
        lotNumber,
        manufactureDate,
        expiryDate,
        positionCode,
        invoiceNumber: itemInvoiceNumber,
        accessKey: itemAccessKey,
        issueDate: itemIssueDate,
        supplierName: itemSupplierName,
        series: itemSeries,
        fileName: itemFileName,
        countedQty: 0,
        countedUnit: unitToUse,
        countedBoxes: 0,
        countedUnits: 0,
        firstConferenceQty: null,
        firstConferenceUnits: null,
        reconferenceQty: null,
        reconferenceUnits: null,
        scans: [],
        divergent: false,
        resolutionChoice: null,
        resolutionNote: '',
        approvedQty: null,
        approvedUnit: '',
        approvedBoxes: null,
        approvedUnits: null,
        resolvedById: '',
        resolvedByName: '',
        resolvedAt: '',
      });
    });

    if (itemErrors.length > 0) {
      res.status(400).json({ error: itemErrors[0], errors: itemErrors });
      return;
    }

    const id = crypto.randomUUID();
    const now = new Date().toISOString();
    const sourceLabel =
      sourceType === 'excel'
        ? 'Planilha Excel'
        : sourceType === 'multi_xml'
        ? `${rawInvoices.length} XML(s)`
        : 'XML';

    const doc: EntryConferenceDoc = {
      id,
      clientRequestId,
      modality: 'conferencia',
      sourceType,
      status: 'AGUARDANDO CONFERÊNCIA',
      pendingFlag: 'FALTA CONFERÊNCIA',
      invoiceNumber,
      series,
      accessKey,
      accessKeys: allAccessKeys,
      invoices: rawInvoices,
      issueDate,
      supplierName,
      supplierDoc,
      recipientName,
      recipientDoc,
      fileName,
      xmlSha256,
      stockPool,
      entryType,
      defaultPositionCode,
      notes,
      items: builtItems,
      history: [
        {
          eventId: crypto.randomUUID(),
          type: 'CRIADA',
          statusBefore: '',
          statusAfter: 'AGUARDANDO CONFERÊNCIA',
          userId: req.user!.id,
          userName: req.user!.name,
          timestamp: now,
          message: `Entrada pendente criada via ${sourceLabel} (NF ${invoiceNumber} · ${builtItems.length} item(ns) · Destino: ${getStockPoolLabel(stockPool)}). Status: AGUARDANDO CONFERÊNCIA (FALTA CONFERÊNCIA). Nenhum saldo foi adicionado ao estoque.`,
          blindMessage: `Conferência NF ${invoiceNumber} liberada para conferência cega (${builtItems.length} item(ns) · Destino: ${getStockPoolLabel(stockPool)}).`,
        },
      ],
      createdById: req.user!.id,
      createdByName: req.user!.name,
      createdAt: now,
      updatedAt: now,
      conferenceStartedAt: '',
      conferenceStartedById: '',
      conferenceStartedByName: '',
      firstConferenceFinishedAt: '',
      firstConferenceFinishedById: '',
      firstConferenceFinishedByName: '',
      reconferenceFinishedAt: '',
      reconferenceFinishedById: '',
      reconferenceFinishedByName: '',
      resolvedAt: '',
      resolvedById: '',
      resolvedByName: '',
      committed: false,
      committedAt: '',
      committedById: '',
      committedByName: '',
      committedEntryIds: [],
      xmlImportId: '',
      xmlImportIds: [],
    };

    if(direct){
      const done=await commitConferenceAtomically({confId:id,user:req.user!,expectedStatuses:['AGUARDANDO CONFERÊNCIA'],mode:'direct',preparedConference:doc,requestHash});
      res.status(201).json({conference:{id:done.id,invoiceNumber:done.invoiceNumber,status:done.status,committed:done.committed,committedEntryIds:done.committedEntryIds,xmlImportIds:done.xmlImportIds}});return;
    }
    await db.runTransaction(async tx=>{
      await assertEntryInvoiceAvailable(tx,allAccessKeys);
      tx.set(db.collection(COLLECTIONS.entryConferences).doc(id),doc);
    });

    await writeAuditLog({
      userId: req.user!.id,
      userName: req.user!.name,
      operationType: 'CONFERENCIA_ENTRADA_CRIADA',
      entityType: 'entry_conference',
      entityId: id,
      invoiceNumber,
      positionCode: defaultPositionCode,
      details: `NF ${invoiceNumber} (${builtItems.length} item(ns)) enviada para conferência física. Destino: ${getStockPoolLabel(stockPool)}. Status: AGUARDANDO CONFERÊNCIA (FALTA CONFERÊNCIA).`,
    });

    res.status(201).json({ conference: sanitizeConferenceForResponse(doc, false) });
  })
);

// 3. List Entry Conferences
entryConferenceRouter.get(
  '/entry-conferences',
  requireAuth,
  requireRole(['admin', 'operador', 'consulta', 'conferente']),
  asyncHandler(async (req: AuthedRequest, res: Response) => {
    const isConferente = req.user!.role === 'conferente';
    const isBlind = isConferente || req.query.blind === 'true';
    const scope = String(req.query.scope ?? (isConferente ? 'queue' : 'all')).trim().toLowerCase();
    const q = String(req.query.q ?? '').trim().toLowerCase();

    const snap = await db.collection(COLLECTIONS.entryConferences).orderBy('createdAt', 'desc').limit(300).get();
    const allDocs = snap.docs.map((d) => d.data() as EntryConferenceDoc);

    const counts = {
      awaitingConference: 0,
      inConference: 0,
      awaitingReconference: 0,
      pendingResolution: 0,
      completed: 0,
      queueTotal: 0,
    };

    for (const c of allDocs) {
      if (c.status === 'AGUARDANDO CONFERÊNCIA') {
        counts.awaitingConference += 1;
        counts.queueTotal += 1;
      } else if (c.status === 'EM CONFERÊNCIA') {
        counts.inConference += 1;
        counts.queueTotal += 1;
      } else if (c.status === 'AGUARDANDO RECONFERÊNCIA') {
        counts.awaitingReconference += 1;
        counts.queueTotal += 1;
      } else if (c.status === 'PENDENTE DE RESOLUÇÃO') {
        counts.pendingResolution += 1;
      } else if (c.status === 'CONCLUÍDA') {
        counts.completed += 1;
      }
    }

    let filtered = allDocs;
    if (isConferente || scope === 'queue') {
      filtered = allDocs.filter(
        (c) =>
          c.status === 'AGUARDANDO CONFERÊNCIA' ||
          c.status === 'EM CONFERÊNCIA' ||
          c.status === 'AGUARDANDO RECONFERÊNCIA'
      );
    } else if (scope === 'resolution') {
      filtered = allDocs.filter((c) => c.status === 'PENDENTE DE RESOLUÇÃO');
    } else if (scope === 'completed') {
      filtered = allDocs.filter((c) => c.status === 'CONCLUÍDA');
    }

    if (q) {
      filtered = filtered.filter((c) => {
        const hay = `${c.invoiceNumber} ${c.supplierName} ${c.accessKey} ${c.fileName} ${c.status} ${getStockPoolLabel(c.stockPool)}`.toLowerCase();
        return hay.includes(q);
      });
    }

    res.json({
      counts,
      conferences: filtered.map((c) => summarizeConferenceRow(c, isBlind)),
    });
  })
);

// 4. Get Single Entry Conference (STRICT blind stripping for conferente or ?blind=true)
entryConferenceRouter.get(
  '/entry-conferences/:id',
  requireAuth,
  requireRole(['admin', 'operador', 'consulta', 'conferente']),
  asyncHandler(async (req: AuthedRequest, res: Response) => {
    const id = String(req.params.id);
    const snap = await db.collection(COLLECTIONS.entryConferences).doc(id).get();
    if (!snap.exists) {
      res.status(404).json({ error: 'Conferência de entrada não encontrada.' });
      return;
    }
    const doc = snap.data() as EntryConferenceDoc;
    // CRITICAL SECURITY: role 'conferente' ALWAYS receives blind mode regardless of query params
    const isBlind = req.user!.role === 'conferente' || req.query.blind === 'true';
    res.json({ conference: sanitizeConferenceForResponse(doc, isBlind) });
  })
);

// 5. Register Barcode Scan in Conference / Reconference (supports multiple validities per product)
entryConferenceRouter.post(
  '/entry-conferences/:id/scan',
  requireAuth,
  requireRole(['admin', 'operador', 'conferente']),
  asyncHandler(async (req: AuthedRequest, res: Response) => {
    const id = String(req.params.id);
    const scannedCode = String(req.body?.scannedCode ?? req.body?.ean ?? '').trim();
    const targetItemId = String(req.body?.itemId ?? '').trim();
    const qty = Number(req.body?.qty);
    const mode: 'add' | 'set' = req.body?.mode === 'set' ? 'set' : 'add';
    const unitInput = String(req.body?.unitUsed ?? '').trim().toUpperCase();
    const positionInput = req.body?.positionCode !== undefined ? normalizePos(String(req.body.positionCode)) : undefined;
    const expiryInput = req.body?.expiryDate !== undefined ? String(req.body.expiryDate).trim() : undefined;
    const lotInput = req.body?.lotNumber !== undefined ? String(req.body.lotNumber).trim() : undefined;

    if (!scannedCode && !targetItemId) {
      res.status(400).json({ error: 'Informe ou leia o código de barras do produto.' });
      return;
    }
    if (!Number.isFinite(qty) || (mode === 'add' ? qty <= 0 : qty < 0)) {
      res.status(400).json({
        error: mode === 'add' ? 'Informe uma quantidade maior que zero.' : 'Informe uma quantidade válida (≥ 0).',
      });
      return;
    }
    if (expiryInput && !/^\d{4}-\d{2}-\d{2}$/.test(expiryInput)) {
      res.status(400).json({ error: 'Data de vencimento inválida (use DD/MM/AAAA ou AAAA-MM-DD).' });
      return;
    }

    const confRef = db.collection(COLLECTIONS.entryConferences).doc(id);
    const now = new Date().toISOString();

    const result = await db.runTransaction(async (tx) => {
      const snap = await tx.get(confRef);
      if (!snap.exists) {
        throw new HttpError(404, 'Conferência de entrada não encontrada.');
      }
      const doc = snap.data() as EntryConferenceDoc;
      if (
        doc.status !== 'AGUARDANDO CONFERÊNCIA' &&
        doc.status !== 'EM CONFERÊNCIA' &&
        doc.status !== 'AGUARDANDO RECONFERÊNCIA'
      ) {
        throw new HttpError(
          409,
          `Não é possível bipar itens com status "${doc.status}".`,
          'INVALID_STATUS'
        );
      }

      const phase: 'conferencia' | 'reconferencia' =
        doc.status === 'AGUARDANDO RECONFERÊNCIA' ? 'reconferencia' : 'conferencia';

      let matchIdx = -1;
      if (targetItemId) {
        matchIdx = doc.items.findIndex((it) => it.itemId === targetItemId);
        if (matchIdx >= 0 && scannedCode && !itemMatchesScanCode(doc.items[matchIdx], scannedCode)) {
          throw new HttpError(400, 'Código de barras lido não corresponde ao produto selecionado.', 'PRODUCT_MISMATCH');
        }
      } else {
        // In reconference, prioritize matching a divergent item first if same product appears on multiple lots
        if (phase === 'reconferencia') {
          matchIdx = doc.items.findIndex((it) => it.divergent && itemMatchesScanCode(it, scannedCode));
        }
        if (matchIdx === -1) {
          matchIdx = doc.items.findIndex((it) => itemMatchesScanCode(it, scannedCode));
        }
      }

      if (matchIdx === -1) {
        throw new HttpError(
          400,
          'Produto não pertence à nota fiscal em conferência.',
          'PRODUCT_NOT_IN_INVOICE'
        );
      }

      const item = doc.items[matchIdx];
      const safePerBox = Number.isFinite(item.qtyPerBox) && item.qtyPerBox > 0 ? item.qtyPerBox : 1;
      const effectiveUnit = unitInput === '__STOCK__' ? item.stockUnit.toUpperCase() : unitInput || item.countedUnit || item.xmlUnit || item.entryUnit || 'UN';
      const allowedUnits = new Set([
        item.entryUnit.toUpperCase(),
        item.stockUnit.toUpperCase(),
        item.xmlUnit.toUpperCase(),
      ]);
      if (!allowedUnits.has(effectiveUnit)) {
        throw new HttpError(
          400,
          `Unidade "${effectiveUnit}" incompatível para "${item.productName}". Utilize ${item.entryUnit} ou ${item.stockUnit}.`
        );
      }

      const deltaCalc =
        qty > 0
          ? computeMovementUnitsAndBoxes(qty, effectiveUnit, item.stockUnit, safePerBox)
          : { conversionFactor: 1, convertedUnits: 0, convertedQty: 0 };

      const displayUnit = (item.xmlUnit || item.entryUnit || 'UN').toUpperCase();
      const effectivePos = positionInput !== undefined ? positionInput : item.positionCode || '';
      const effectiveExpiry =
        expiryInput !== undefined && expiryInput !== '' ? expiryInput : item.expiryDate || '';
      const effectiveLot =
        lotInput !== undefined && lotInput !== ''
          ? lotInput
          : effectiveExpiry && effectiveExpiry !== item.expiryDate
          ? ''
          : item.lotNumber || '';

      // Maintain countedLots array (one entry per distinct validity / lot)
      let nextLots: ConferenceCountedLot[] =
        Array.isArray(item.countedLots) && item.countedLots.length > 0
          ? item.countedLots.map((l) => ({ ...l }))
          : Number(item.countedUnits ?? 0) > UNITS_EPSILON
          ? [
              {
                lotId: crypto.randomUUID(),
                qty: item.countedQty,
                unitUsed: item.countedUnit || displayUnit,
                convertedUnits: roundUnits(item.countedUnits),
                convertedBoxes: roundUnitsToBoxes(item.countedUnits, safePerBox),
                expiryDate: item.expiryDate || '',
                lotNumber: item.lotNumber || '',
                positionCode: item.positionCode || '',
                userId: req.user!.id,
                userName: req.user!.name,
                scannedAt: now,
              },
            ]
          : [];

      if (mode === 'set') {
        if (qty <= 0) {
          nextLots = [];
        } else {
          const setUnits = roundUnits(deltaCalc.convertedUnits);
          const setBoxes = roundUnitsToBoxes(setUnits, safePerBox);
          const setQty = displayUnit === item.stockUnit.toUpperCase() ? setBoxes : setUnits;
          nextLots = [
            {
              lotId: crypto.randomUUID(),
              qty: setQty,
              unitUsed: displayUnit,
              convertedUnits: setUnits,
              convertedBoxes: setBoxes,
              expiryDate: effectiveExpiry,
              lotNumber: effectiveLot,
              positionCode: effectivePos,
              userId: req.user!.id,
              userName: req.user!.name,
              scannedAt: now,
            },
          ];
        }
      } else {
        // mode === 'add': accumulate into existing validity lot if expiryDate (and lotNumber if given) matches;
        // otherwise create a new validity lot without overwriting previous expiry dates!
        const existingLotIdx = nextLots.findIndex(
          (l) =>
            (l.expiryDate || '') === effectiveExpiry &&
            (!effectiveLot || !l.lotNumber || l.lotNumber.toUpperCase() === effectiveLot.toUpperCase())
        );

        if (existingLotIdx >= 0) {
          const cur = nextLots[existingLotIdx];
          const updatedUnits = roundUnits(Number(cur.convertedUnits ?? 0) + deltaCalc.convertedUnits);
          const updatedBoxes = roundUnitsToBoxes(updatedUnits, safePerBox);
          const updatedQty = displayUnit === item.stockUnit.toUpperCase() ? updatedBoxes : updatedUnits;
          nextLots[existingLotIdx] = {
            ...cur,
            qty: updatedQty,
            unitUsed: displayUnit,
            convertedUnits: updatedUnits,
            convertedBoxes: updatedBoxes,
            expiryDate: effectiveExpiry || cur.expiryDate,
            lotNumber: effectiveLot || cur.lotNumber,
            positionCode: effectivePos || cur.positionCode,
            userId: req.user!.id,
            userName: req.user!.name,
            scannedAt: now,
          };
        } else {
          const addUnits = roundUnits(deltaCalc.convertedUnits);
          const addBoxes = roundUnitsToBoxes(addUnits, safePerBox);
          const addQty = displayUnit === item.stockUnit.toUpperCase() ? addBoxes : addUnits;
          nextLots.push({
            lotId: crypto.randomUUID(),
            qty: addQty,
            unitUsed: displayUnit,
            convertedUnits: addUnits,
            convertedBoxes: addBoxes,
            expiryDate: effectiveExpiry,
            lotNumber: effectiveLot,
            positionCode: effectivePos,
            userId: req.user!.id,
            userName: req.user!.name,
            scannedAt: now,
          });
        }
      }

      const nextCountedUnits = roundUnits(
        nextLots.reduce((s, l) => s + Number(l.convertedUnits ?? 0), 0)
      );
      const nextCountedBoxes = roundUnitsToBoxes(nextCountedUnits, safePerBox);
      const nextCountedQty =
        displayUnit === item.stockUnit.toUpperCase() ? nextCountedBoxes : nextCountedUnits;

      const sortedExpiries = nextLots
        .map((l) => l.expiryDate)
        .filter((d) => Boolean(d && /^\d{4}-\d{2}-\d{2}$/.test(d)))
        .sort();
      const primaryExpiry = sortedExpiries[0] || effectiveExpiry || item.expiryDate;
      const primaryLotNumber =
        nextLots.length === 1
          ? nextLots[0].lotNumber || item.lotNumber
          : effectiveLot || item.lotNumber;

      const scanEntry: ConferenceScanLog = {
        scanId: crypto.randomUUID(),
        phase,
        mode,
        scannedCode: scannedCode || item.ean || item.entryCode,
        qty,
        unitUsed: effectiveUnit,
        units: deltaCalc.convertedUnits,
        positionCode: effectivePos,
        userId: req.user!.id,
        userName: req.user!.name,
        scannedAt: now,
      };

      const nextItem: ConferenceItemDoc = {
        ...item,
        countedQty: nextCountedQty,
        countedUnit: displayUnit,
        countedBoxes: nextCountedBoxes,
        countedUnits: nextCountedUnits,
        countedLots: nextLots,
        conferred: true,
        expiryDate: primaryExpiry,
        lotNumber: primaryLotNumber,
        positionCode: effectivePos,
        scans: [...(item.scans ?? []), scanEntry],
      };

      const nextItems = [...doc.items];
      nextItems[matchIdx] = nextItem;

      const statusBefore = doc.status;
      const nextStatus: EntryConferenceStatus =
        doc.status === 'AGUARDANDO CONFERÊNCIA' ? 'EM CONFERÊNCIA' : doc.status;

      const nextHistory = [...(doc.history ?? [])];
      if (statusBefore === 'AGUARDANDO CONFERÊNCIA') {
        nextHistory.push({
          eventId: crypto.randomUUID(),
          type: 'CONFERENCIA_INICIADA',
          statusBefore,
          statusAfter: nextStatus,
          userId: req.user!.id,
          userName: req.user!.name,
          timestamp: now,
          message: `Conferência física iniciada por ${req.user!.name}.`,
        });
      }

      const nextDoc: EntryConferenceDoc = {
        ...doc,
        status: nextStatus,
        items: nextItems,
        history: nextHistory,
        updatedAt: now,
        conferenceStartedAt: doc.conferenceStartedAt || now,
        conferenceStartedById: doc.conferenceStartedById || req.user!.id,
        conferenceStartedByName: doc.conferenceStartedByName || req.user!.name,
      };

      tx.set(confRef, nextDoc);
      return { doc: nextDoc, matchedItemId: nextItem.itemId };
    });

    // Always blind in scan response (never reveals XML qty during counting!)
    const sanitized = sanitizeConferenceForResponse(result.doc, true);
    const matchedItem = sanitized.items.find((i) => i.itemId === result.matchedItemId);
    res.json({
      conference: sanitized,
      matchedItem,
    });
  })
);

// 6. Edit physical count / pallet / lot / expiry (including individual validity lots in countedLots)
entryConferenceRouter.put(
  '/entry-conferences/:id/items/:itemId',
  requireAuth,
  requireRole(['admin', 'operador', 'conferente']),
  asyncHandler(async (req: AuthedRequest, res: Response) => {
    const id = String(req.params.id);
    const itemId = String(req.params.itemId);
    const countedQtyRaw = req.body?.countedQty;
    const unitInput = String(req.body?.unitUsed ?? '').trim().toUpperCase();
    const positionInput = req.body?.positionCode !== undefined ? normalizePos(String(req.body.positionCode)) : undefined;
    const lotInput = req.body?.lotNumber !== undefined ? String(req.body.lotNumber).trim() : undefined;
    const expiryInput = req.body?.expiryDate !== undefined ? String(req.body.expiryDate).trim() : undefined;
    const targetLotId = req.body?.lotId !== undefined ? String(req.body.lotId).trim() : '';
    const removeLotId = req.body?.removeLotId !== undefined ? String(req.body.removeLotId).trim() : '';

    if (expiryInput && !/^\d{4}-\d{2}-\d{2}$/.test(expiryInput)) {
      res.status(400).json({ error: 'Data de vencimento inválida.' });
      return;
    }

    const confRef = db.collection(COLLECTIONS.entryConferences).doc(id);
    const now = new Date().toISOString();

    const updatedDoc = await db.runTransaction(async (tx) => {
      const snap = await tx.get(confRef);
      if (!snap.exists) {
        throw new HttpError(404, 'Conferência de entrada não encontrada.');
      }
      const doc = snap.data() as EntryConferenceDoc;
      if (
        doc.status !== 'AGUARDANDO CONFERÊNCIA' &&
        doc.status !== 'EM CONFERÊNCIA' &&
        doc.status !== 'AGUARDANDO RECONFERÊNCIA'
      ) {
        throw new HttpError(409, `Não é possível alterar contagem com status "${doc.status}".`);
      }

      const idx = doc.items.findIndex((it) => it.itemId === itemId);
      if (idx === -1) {
        throw new HttpError(404, 'Item não encontrado nesta nota fiscal.');
      }

      const item = doc.items[idx];
      const safePerBox = Number.isFinite(item.qtyPerBox) && item.qtyPerBox > 0 ? item.qtyPerBox : 1;
      const displayUnit = (item.xmlUnit || item.entryUnit || 'UN').toUpperCase();
      const phase: 'conferencia' | 'reconferencia' =
        doc.status === 'AGUARDANDO RECONFERÊNCIA' ? 'reconferencia' : 'conferencia';

      let nextLots: ConferenceCountedLot[] = Array.isArray(item.countedLots)
        ? item.countedLots.map((l) => ({ ...l }))
        : [];
      let nextCountedUnits = item.countedUnits;
      let nextCountedBoxes = item.countedBoxes;
      let nextCountedQty = item.countedQty;
      let nextCountedUnit = item.countedUnit || displayUnit;
      const nextScans = [...(item.scans ?? [])];

      if (removeLotId) {
        nextLots = nextLots.filter((l) => l.lotId !== removeLotId);
        nextCountedUnits = roundUnits(nextLots.reduce((s, l) => s + Number(l.convertedUnits ?? 0), 0));
        nextCountedBoxes = roundUnitsToBoxes(nextCountedUnits, safePerBox);
        nextCountedQty = nextCountedUnit === item.stockUnit.toUpperCase() ? nextCountedBoxes : nextCountedUnits;
      } else if (targetLotId && nextLots.some((l) => l.lotId === targetLotId)) {
        nextLots = nextLots
          .map((l) => {
            if (l.lotId !== targetLotId) return l;
            let lotUnits = l.convertedUnits;
            let lotBoxes = l.convertedBoxes;
            let lotQty = l.qty;
            let lotUnit = l.unitUsed || displayUnit;
            if (countedQtyRaw !== undefined) {
              const qtyNum = Number(countedQtyRaw);
              if (!Number.isFinite(qtyNum) || qtyNum < 0) {
                throw new HttpError(400, 'Quantidade do lote deve ser maior ou igual a zero.');
              }
              const effectiveUnit = unitInput || lotUnit;
              const calc =
                qtyNum > 0
                  ? computeMovementUnitsAndBoxes(qtyNum, effectiveUnit, item.stockUnit, safePerBox)
                  : { convertedUnits: 0, convertedQty: 0 };
              lotUnits = roundUnits(calc.convertedUnits);
              lotBoxes = roundUnitsToBoxes(lotUnits, safePerBox);
              lotUnit = displayUnit;
              lotQty = displayUnit === item.stockUnit.toUpperCase() ? lotBoxes : lotUnits;
            }
            return {
              ...l,
              qty: lotQty,
              unitUsed: lotUnit,
              convertedUnits: lotUnits,
              convertedBoxes: lotBoxes,
              expiryDate: expiryInput !== undefined ? expiryInput : l.expiryDate,
              lotNumber: lotInput !== undefined ? lotInput : l.lotNumber,
              positionCode: positionInput !== undefined ? positionInput : l.positionCode,
              userId: req.user!.id,
              userName: req.user!.name,
              scannedAt: now,
            };
          })
          .filter((l) => Number(l.convertedUnits ?? 0) > UNITS_EPSILON);

        nextCountedUnits = roundUnits(nextLots.reduce((s, l) => s + Number(l.convertedUnits ?? 0), 0));
        nextCountedBoxes = roundUnitsToBoxes(nextCountedUnits, safePerBox);
        nextCountedQty = nextCountedUnit === item.stockUnit.toUpperCase() ? nextCountedBoxes : nextCountedUnits;
      } else {
        if (countedQtyRaw !== undefined) {
          const qtyNum = Number(countedQtyRaw);
          if (!Number.isFinite(qtyNum) || qtyNum < 0) {
            throw new HttpError(400, 'Quantidade física contada deve ser maior ou igual a zero.');
          }
          const effectiveUnit = unitInput === '__STOCK__' ? item.stockUnit.toUpperCase() : unitInput || item.countedUnit || item.xmlUnit || item.entryUnit || 'UN';
          const allowedUnits = new Set([
            item.entryUnit.toUpperCase(),
            item.stockUnit.toUpperCase(),
            item.xmlUnit.toUpperCase(),
          ]);
          if (!allowedUnits.has(effectiveUnit)) {
            throw new HttpError(400, `Unidade "${effectiveUnit}" incompatível com o produto.`);
          }
          const calc =
            qtyNum > 0
              ? computeMovementUnitsAndBoxes(qtyNum, effectiveUnit, item.stockUnit, safePerBox)
              : { convertedUnits: 0, convertedQty: 0 };
          nextCountedUnits = roundUnits(calc.convertedUnits);
          nextCountedBoxes = roundUnitsToBoxes(nextCountedUnits, safePerBox);
          nextCountedUnit = displayUnit;
          nextCountedQty =
            nextCountedUnit === item.stockUnit.toUpperCase() ? nextCountedBoxes : nextCountedUnits;

          nextScans.push({
            scanId: crypto.randomUUID(),
            phase,
            mode: 'set',
            scannedCode: item.ean || item.entryCode,
            qty: qtyNum,
            unitUsed: effectiveUnit,
            units: nextCountedUnits,
            positionCode: positionInput !== undefined ? positionInput : item.positionCode,
            userId: req.user!.id,
            userName: req.user!.name,
            scannedAt: now,
          });

          if (nextCountedUnits <= UNITS_EPSILON) {
            nextLots = [];
          } else if (nextLots.length <= 1) {
            nextLots = [
              {
                lotId: nextLots[0]?.lotId || crypto.randomUUID(),
                qty: nextCountedQty,
                unitUsed: nextCountedUnit,
                convertedUnits: nextCountedUnits,
                convertedBoxes: nextCountedBoxes,
                expiryDate: expiryInput !== undefined ? expiryInput : nextLots[0]?.expiryDate || item.expiryDate,
                lotNumber: lotInput !== undefined ? lotInput : nextLots[0]?.lotNumber || item.lotNumber,
                positionCode:
                  positionInput !== undefined ? positionInput : nextLots[0]?.positionCode || item.positionCode,
                userId: req.user!.id,
                userName: req.user!.name,
                scannedAt: now,
              },
            ];
          }
        } else if (nextLots.length === 1) {
          nextLots = [
            {
              ...nextLots[0],
              expiryDate: expiryInput !== undefined ? expiryInput : nextLots[0].expiryDate,
              lotNumber: lotInput !== undefined ? lotInput : nextLots[0].lotNumber,
              positionCode: positionInput !== undefined ? positionInput : nextLots[0].positionCode,
            },
          ];
        }
      }

      const sortedExpiries = nextLots
        .map((l) => l.expiryDate)
        .filter((d) => Boolean(d && /^\d{4}-\d{2}-\d{2}$/.test(d)))
        .sort();
      const nextExpiryDate =
        expiryInput !== undefined
          ? expiryInput
          : sortedExpiries[0] || item.expiryDate;

      const nextItems = [...doc.items];
      nextItems[idx] = {
        ...item,
        countedQty: nextCountedQty,
        countedUnit: nextCountedUnit,
        countedBoxes: nextCountedBoxes,
        countedUnits: nextCountedUnits,
        countedLots: nextLots,
        conferred: true,
        positionCode: positionInput !== undefined ? positionInput : item.positionCode,
        lotNumber: lotInput !== undefined ? lotInput : item.lotNumber,
        expiryDate: nextExpiryDate,
        scans: nextScans,
      };

      const nextStatus: EntryConferenceStatus =
        doc.status === 'AGUARDANDO CONFERÊNCIA' ? 'EM CONFERÊNCIA' : doc.status;

      const nextDoc: EntryConferenceDoc = {
        ...doc,
        status: nextStatus,
        items: nextItems,
        updatedAt: now,
        conferenceStartedAt: doc.conferenceStartedAt || now,
        conferenceStartedById: doc.conferenceStartedById || req.user!.id,
        conferenceStartedByName: doc.conferenceStartedByName || req.user!.name,
      };

      tx.set(confRef, nextDoc);
      return nextDoc;
    });

    res.json({ conference: sanitizeConferenceForResponse(updatedDoc, true) });
  })
);

// 7. CONFERÊNCIA FINALIZADA (1st conference)
entryConferenceRouter.post(
  '/entry-conferences/:id/finish',
  requireAuth,
  requireRole(['admin', 'operador', 'conferente']),
  asyncHandler(async (req: AuthedRequest, res: Response) => {
    const id = String(req.params.id);
    const confRef = db.collection(COLLECTIONS.entryConferences).doc(id);
    const preSnap = await confRef.get();
    if (!preSnap.exists) {
      res.status(404).json({ error: 'Conferência de entrada não encontrada.' });
      return;
    }
    const preDoc = preSnap.data() as EntryConferenceDoc;
    if (preDoc.committed || preDoc.status === 'CONCLUÍDA') {
      res.status(409).json({ error: 'Esta conferência já foi finalizada e efetivada no estoque.' });
      return;
    }
    if (preDoc.status !== 'AGUARDANDO CONFERÊNCIA' && preDoc.status !== 'EM CONFERÊNCIA') {
      res.status(409).json({
        error: `Ação "CONFERÊNCIA FINALIZADA" não é válida para o status atual "${preDoc.status}".`,
      });
      return;
    }

    const preEval = evaluateConferenceItemsDivergence(preDoc.items);
    const hasDivergence = preEval.hasDivergence;

    if (!hasDivergence) {
      const committedDoc = await commitConferenceAtomically({
        confId: id,
        user: req.user!,
        expectedStatuses: ['AGUARDANDO CONFERÊNCIA', 'EM CONFERÊNCIA'],
        mode: 'auto_first',
      });
      res.json({
        status: committedDoc.status,
        committed: true,
        hasDivergence: false,
        alert: 'Conferência aprovada sem divergências! Entrada efetivada automaticamente no estoque.',
        conference: sanitizeConferenceForResponse(committedDoc, true),
      });
      return;
    }

    // Divergence found -> mark divergent items WITHOUT committing to stock and WITHOUT leaking XML qty
    const now = new Date().toISOString();
    const updatedDoc = await db.runTransaction(async (tx) => {
      const snap = await tx.get(confRef);
      if (!snap.exists) throw new HttpError(404, 'Conferência de entrada não encontrada.');
      const doc = snap.data() as EntryConferenceDoc;
      if (doc.status !== 'AGUARDANDO CONFERÊNCIA' && doc.status !== 'EM CONFERÊNCIA') {
        throw new HttpError(409, `Status atual "${doc.status}" não permite finalizar a 1ª conferência.`);
      }

      const evalRes = evaluateConferenceItemsDivergence(doc.items);
      let divCount = 0;
      const nextItems = doc.items.map((it) => {
        const isDiv = evalRes.divergentItemIds.has(it.itemId);
        if (isDiv) divCount += 1;
        return {
          ...it,
          divergent: isDiv,
          firstConferenceQty: it.countedQty,
          firstConferenceUnits: it.countedUnits,
        };
      });

      const event: ConferenceHistoryEvent = {
        eventId: crypto.randomUUID(),
        type: 'DIVERGENCIA_DETECTADA',
        statusBefore: doc.status,
        statusAfter: 'AGUARDANDO RECONFERÊNCIA',
        userId: req.user!.id,
        userName: req.user!.name,
        timestamp: now,
        message: `DIVERGÊNCIA ENCONTRADA – NECESSÁRIA RECONFERÊNCIA (${divCount} produto(s) divergente(s) na 1ª conferência por ${req.user!.name}). Nenhum saldo adicionado ao estoque.`,
        blindMessage: `DIVERGÊNCIA ENCONTRADA – NECESSÁRIA RECONFERÊNCIA (${divCount} produto(s) marcado(s) para reconferência).`,
      };

      const nextDoc: EntryConferenceDoc = {
        ...doc,
        status: 'AGUARDANDO RECONFERÊNCIA',
        pendingFlag: 'FALTA CONFERÊNCIA',
        items: nextItems,
        history: [...(doc.history ?? []), event],
        firstConferenceFinishedAt: now,
        firstConferenceFinishedById: req.user!.id,
        firstConferenceFinishedByName: req.user!.name,
        updatedAt: now,
      };
      tx.set(confRef, nextDoc);

      const auditDoc = buildAuditLogDoc({
        userId: req.user!.id,
        userName: req.user!.name,
        operationType: 'CONFERENCIA_DIVERGENCIA',
        entityType: 'entry_conference',
        entityId: doc.id,
        invoiceNumber: doc.invoiceNumber,
        details: event.message,
      });
      tx.set(db.collection(COLLECTIONS.auditLogs).doc(auditDoc.id), auditDoc);

      return nextDoc;
    });

    res.json({
      status: updatedDoc.status,
      committed: false,
      hasDivergence: true,
      divergentCount: updatedDoc.items.filter((i) => i.divergent).length,
      alert: 'DIVERGÊNCIA ENCONTRADA – NECESSÁRIA RECONFERÊNCIA',
      conference: sanitizeConferenceForResponse(updatedDoc, true),
    });
  })
);

// 8. RECONFERÊNCIA FINALIZADA
entryConferenceRouter.post(
  '/entry-conferences/:id/finish-reconference',
  requireAuth,
  requireRole(['admin', 'operador', 'conferente']),
  asyncHandler(async (req: AuthedRequest, res: Response) => {
    const id = String(req.params.id);
    const confRef = db.collection(COLLECTIONS.entryConferences).doc(id);
    const preSnap = await confRef.get();
    if (!preSnap.exists) {
      res.status(404).json({ error: 'Conferência de entrada não encontrada.' });
      return;
    }
    const preDoc = preSnap.data() as EntryConferenceDoc;
    if (preDoc.committed || preDoc.status === 'CONCLUÍDA') {
      res.status(409).json({ error: 'Esta conferência já foi efetivada no estoque.' });
      return;
    }
    if (preDoc.status !== 'AGUARDANDO RECONFERÊNCIA') {
      res.status(409).json({
        error: `Ação "RECONFERÊNCIA FINALIZADA" só é permitida no status "AGUARDANDO RECONFERÊNCIA" (atual: "${preDoc.status}").`,
      });
      return;
    }

    const preEval = evaluateConferenceItemsDivergence(preDoc.items);
    const stillDivergent = preEval.hasDivergence;

    if (!stillDivergent) {
      const committedDoc = await commitConferenceAtomically({
        confId: id,
        user: req.user!,
        expectedStatuses: ['AGUARDANDO RECONFERÊNCIA'],
        mode: 'auto_reconference',
      });
      res.json({
        status: committedDoc.status,
        committed: true,
        hasDivergence: false,
        alert: 'Reconferência aprovada sem divergências! Entrada efetivada automaticamente no estoque.',
        conference: sanitizeConferenceForResponse(committedDoc, true),
      });
      return;
    }

    // Divergence persists -> move to PENDENTE DE RESOLUÇÃO with ZERO stock commit
    const now = new Date().toISOString();
    const updatedDoc = await db.runTransaction(async (tx) => {
      const snap = await tx.get(confRef);
      if (!snap.exists) throw new HttpError(404, 'Conferência de entrada não encontrada.');
      const doc = snap.data() as EntryConferenceDoc;
      if (doc.status !== 'AGUARDANDO RECONFERÊNCIA') {
        throw new HttpError(409, `Status atual "${doc.status}" não permite finalizar a reconferência.`);
      }

      const evalRes = evaluateConferenceItemsDivergence(doc.items);
      let divCount = 0;
      const nextItems = doc.items.map((it) => {
        const isDiv = evalRes.divergentItemIds.has(it.itemId);
        if (isDiv) divCount += 1;
        return {
          ...it,
          divergent: isDiv,
          reconferenceQty: it.countedQty,
          reconferenceUnits: it.countedUnits,
        };
      });

      const event: ConferenceHistoryEvent = {
        eventId: crypto.randomUUID(),
        type: 'ENVIADA_RESOLUCAO',
        statusBefore: doc.status,
        statusAfter: 'PENDENTE DE RESOLUÇÃO',
        userId: req.user!.id,
        userName: req.user!.name,
        timestamp: now,
        message: `Divergência persistiu após reconferência por ${req.user!.name} (${divCount} produto(s)). Nota enviada para PENDENTE DE RESOLUÇÃO administrativa. Nenhum saldo foi adicionado ao estoque.`,
        blindMessage: `Divergência mantida após reconferência (${divCount} produto(s)). Nota encaminhada para resolução administrativa.`,
      };

      const nextDoc: EntryConferenceDoc = {
        ...doc,
        status: 'PENDENTE DE RESOLUÇÃO',
        pendingFlag: 'FALTA CONFERÊNCIA',
        items: nextItems,
        history: [...(doc.history ?? []), event],
        reconferenceFinishedAt: now,
        reconferenceFinishedById: req.user!.id,
        reconferenceFinishedByName: req.user!.name,
        updatedAt: now,
      };
      tx.set(confRef, nextDoc);

      const auditDoc = buildAuditLogDoc({
        userId: req.user!.id,
        userName: req.user!.name,
        operationType: 'CONFERENCIA_PENDENTE_RESOLUCAO',
        entityType: 'entry_conference',
        entityId: doc.id,
        invoiceNumber: doc.invoiceNumber,
        details: event.message,
      });
      tx.set(db.collection(COLLECTIONS.auditLogs).doc(auditDoc.id), auditDoc);

      return nextDoc;
    });

    res.json({
      status: updatedDoc.status,
      committed: false,
      hasDivergence: true,
      divergentCount: updatedDoc.items.filter((i) => i.divergent).length,
      alert: 'Divergência mantida após reconferência. Nota enviada para Resolução Administrativa (estoque não alterado).',
      conference: sanitizeConferenceForResponse(updatedDoc, true),
    });
  })
);

// 9. Administrative Divergence Resolution (admin / operador ONLY — never conferente!)
entryConferenceRouter.post(
  '/entry-conferences/:id/resolve',
  requireAuth,
  requireRole(['admin', 'operador']),
  asyncHandler(async (req: AuthedRequest, res: Response) => {
    const id = String(req.params.id);
    const rawDecisions = Array.isArray(req.body?.decisions) ? req.body.decisions : [];

    const preSnap = await db.collection(COLLECTIONS.entryConferences).doc(id).get();
    if (!preSnap.exists) {
      res.status(404).json({ error: 'Conferência de entrada não encontrada.' });
      return;
    }
    const preDoc = preSnap.data() as EntryConferenceDoc;
    if (preDoc.committed || preDoc.status === 'CONCLUÍDA') {
      res.status(409).json({ error: 'Esta nota já foi efetivada no estoque.' });
      return;
    }
    if (preDoc.status !== 'PENDENTE DE RESOLUÇÃO') {
      res.status(409).json({
        error: `Somente notas em "PENDENTE DE RESOLUÇÃO" podem ser resolvidas (status atual: "${preDoc.status}").`,
      });
      return;
    }

    const decisionsMap = new Map<string, { choice: 'xml' | 'conferente'; note: string }>();
    for (const d of rawDecisions) {
      const itemId = String(d?.itemId ?? '').trim();
      const choice = String(d?.choice ?? '').trim().toLowerCase();
      const note = String(d?.note ?? '').trim();
      if (!itemId || (choice !== 'xml' && choice !== 'conferente')) {
        res.status(400).json({
          error: 'Decisão inválida. Escolha "CONFIRMAR QUANTIDADE DA NOTA" (xml) ou "CONFIRMAR QUANTIDADE DO CONFERENTE" (conferente).',
        });
        return;
      }
      decisionsMap.set(itemId, { choice, note });
    }

    const missingDivergences = preDoc.items.filter((it) => it.divergent && !decisionsMap.has(it.itemId));
    if (missingDivergences.length > 0) {
      res.status(400).json({
        error: `Defina a resolução para todos os ${missingDivergences.length} produto(s) divergente(s) antes de efetivar a entrada.`,
      });
      return;
    }

    const committedDoc = await commitConferenceAtomically({
      confId: id,
      user: req.user!,
      expectedStatuses: ['PENDENTE DE RESOLUÇÃO'],
      mode: 'admin_resolve',
      decisionsMap,
    });

    res.json({
      status: committedDoc.status,
      committed: true,
      committedCount: committedDoc.committedEntryIds.length,
      conference: sanitizeConferenceForResponse(committedDoc, false),
    });
  })
);

// 10. Cancel uncommitted pending conference (admin ONLY)
entryConferenceRouter.delete(
  '/entry-conferences/:id',
  requireAuth,
  requireRole(['admin']),
  asyncHandler(async (req: AuthedRequest, res: Response) => {
    const id = String(req.params.id);
    const ref = db.collection(COLLECTIONS.entryConferences).doc(id);
    const snap = await ref.get();
    if (!snap.exists) {
      res.status(404).json({ error: 'Conferência não encontrada.' });
      return;
    }
    const doc = snap.data() as EntryConferenceDoc;
    if (doc.committed || doc.status === 'CONCLUÍDA') {
      res.status(409).json({
        error: 'Não é possível excluir uma conferência já efetivada no estoque. Utilize o estorno no histórico de entradas.',
      });
      return;
    }
    await ref.delete();
    await writeAuditLog({
      userId: req.user!.id,
      userName: req.user!.name,
      operationType: 'CONFERENCIA_ENTRADA_CANCELADA',
      entityType: 'entry_conference',
      entityId: id,
      invoiceNumber: doc.invoiceNumber,
      details: `Conferência pendente da NF ${doc.invoiceNumber} cancelada antes da efetivação no estoque.`,
    });
    res.json({ ok: true });
  })
);

// Handle custom HttpError cleanly
entryConferenceRouter.use(
  (err: unknown, _req: express.Request, res: Response, next: express.NextFunction) => {
    if (err instanceof HttpError) {
      res.status(err.status).json({ error: err.message, ...(err.code ? { code: err.code } : {}) });
      return;
    }
    next(err);
  }
);

// Administrative return preserves past scans in history and starts a fresh blind recount.
entryConferenceRouter.post('/entry-conferences/:id/requeue', requireAuth, requireRole(['admin','operador']), asyncHandler(async (req:AuthedRequest,res:Response)=>{
 const now=new Date().toISOString();
 const next=await db.runTransaction(async tx=>{
  const ref=db.collection(COLLECTIONS.entryConferences).doc(String(req.params.id));
  const snap=await tx.get(ref);
  if(!snap.exists) throw Object.assign(new Error('Conferência não encontrada.'),{statusCode:404});
  const doc=snap.data() as EntryConferenceDoc;
  if(doc.committed || doc.status!=='PENDENTE DE RESOLUÇÃO') throw Object.assign(new Error('Somente conferências pendentes de resolução podem retornar ao leitor.'),{statusCode:409});
  const audit=buildAuditLogDoc({userId:req.user!.id,userName:req.user!.name,operationType:'CONFERENCIA_REENVIADA',entityType:'entry_conference',entityId:doc.id,invoiceNumber:doc.invoiceNumber,details:JSON.stringify({message:'Administrativo solicitou nova conferência',previousItems:doc.items,reason:String(req.body?.reason||'Nova verificação solicitada').slice(0,500)})});
  tx.set(db.collection(COLLECTIONS.auditLogs).doc(audit.id),audit);
  const updated:EntryConferenceDoc={...doc,status:'AGUARDANDO RECONFERÊNCIA',pendingFlag:'FALTA CONFERÊNCIA',items:doc.items.map(it=>it.divergent?{...it,countedQty:0,countedUnits:0,countedBoxes:0,countedLots:[],scans:[],conferred:false,firstConferenceQty:null,firstConferenceUnits:null,reconferenceQty:null,reconferenceUnits:null}:it),updatedAt:now,history:[...(doc.history||[]),{eventId:crypto.randomUUID(),type:'REENVIADA_CONFERENCIA',statusBefore:doc.status,statusAfter:'AGUARDANDO RECONFERÊNCIA',userId:req.user!.id,userName:req.user!.name,timestamp:now,message:`Administrativo ${req.user!.name} solicitou nova conferência. Contagens anteriores preservadas na auditoria.`,blindMessage:'Nova conferência solicitada pelo administrativo.'}]};
  tx.set(ref,updated);return updated;
 });res.json({conference:sanitizeConferenceForResponse(next,false)});
}));
