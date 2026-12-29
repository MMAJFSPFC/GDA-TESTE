import {isNonStockReturn} from '../../shared/returns.ts';
import {isPrivilegedAdministrator} from '../../shared/adminPolicy.ts';
import type * as Store from '../postgresDocumentStore.ts';
import express, { type Response, type NextFunction, type RequestHandler } from 'express';
import {
  db,
  COLLECTIONS,
  UNITS_EPSILON,
  roundBoxes,
  roundUnits,
  roundUnitsToBoxes,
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
  normalizeStockPool,
  getStockPoolLabel,
  loadProductLookupIndices,
} from '../helpers.ts';

export const invoiceDeletionRouter = express.Router();

export function isPermanentInvoiceDeleteAuthorized(user: {
  name?: unknown;
  email?: unknown;
  role?: unknown;
  active?: unknown;
}): boolean {
  return isPrivilegedAdministrator(user);
}

/**
 * Strict server-side authorization middleware backed by live PostgreSQL user verification.
 * Uses reserved administrator emails, never an editable display name.
 * Blocks Mauro and all other users regardless of role.
 */
const requirePermanentInvoiceDeleteAccess: RequestHandler = async (
  req: AuthedRequest,
  res: Response,
  next: NextFunction
) => {
  try {
    if (!req.user?.id) {
      res.status(401).json({ error: 'Sessão não autenticada.' });
      return;
    }

    const userSnap = await db.collection(COLLECTIONS.users).doc(req.user.id).get();
    if (!userSnap.exists) {
      res.status(403).json({
        error: 'Acesso negado: usuário não autorizado para exclusão permanente de notas fiscais.',
      });
      return;
    }

    const liveUser = userSnap.data() as {
      name?: string;
      email?: string;
      role?: string;
      active?: boolean;
    };

    if (!isPermanentInvoiceDeleteAuthorized(liveUser)) {
      res.status(403).json({
        error:
          'Acesso negado: a exclusão permanente de notas fiscais é permitida exclusivamente aos usuários Admin e Alexandre.',
      });
      return;
    }

    next();
  } catch (err) {
    next(err);
  }
};

function normalizeInvoiceNumber(raw: unknown): string {
  const s = String(raw ?? '').trim();
  if (!s) return '';
  return s.toUpperCase();
}

function stripLeadingZeros(raw: string): string {
  const trimmed = raw.trim().toUpperCase();
  if (/^\d+$/.test(trimmed)) {
    return trimmed.replace(/^0+/, '') || '0';
  }
  return trimmed;
}

function normalizeSearchText(raw: unknown): string {
  return String(raw ?? '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .trim()
    .toLowerCase();
}

function parseDirection(raw: unknown): 'entry' | 'exit' | null {
  const s = String(raw ?? '').trim().toLowerCase();
  if (s === 'entry' || s === 'entrada') return 'entry';
  if (s === 'exit' || s === 'saida' || s === 'saída') return 'exit';
  return null;
}

interface InvoiceMovementItemView {
  movementId: string;
  productId: string;
  productCode: string;
  ean: string;
  productName: string;
  originalQty: number;
  unitUsed: string;
  convertedQty: number;
  convertedUnits: number;
  stockUnit: string;
  stockPool: StockPool;
  stockPoolLabel: string;
  movementType: string;
  positionCode: string;
  lotNumber: string;
  expiryDate: string;
  status: string;
  movementDate: string;
  createdAt: string;
}

interface InvoiceGroupSummary {
  groupKey: string;
  direction: 'entry' | 'exit';
  invoiceNumber: string;
  accessKey: string;
  xmlImportIds: string[];
  conferenceIds: string[];
  launchDate: string;
  createdAt: string;
  counterparty: string;
  loadNumber: string;
  sourceLabel: string;
  stockPools: StockPool[];
  stockPoolLabels: string[];
  productsCount: number;
  movementsCount: number;
  activeMovementsCount: number;
  reversedMovementsCount: number;
  totalBoxes: number;
  totalUnits: number;
  movementIds: string[];
  items: InvoiceMovementItemView[];
}

function buildGroupKey(params: {
  accessKey?: string;
  xmlImportId?: string;
  invoiceNumber?: string;
}): string | null {
  const ak = String(params.accessKey ?? '').replace(/\D/g, '');
  if (/^\d{44}$/.test(ak)) return `ak:${ak}`;
  const xmlId = String(params.xmlImportId ?? '').trim();
  if (xmlId) return `xml:${xmlId}`;
  const nf = normalizeInvoiceNumber(params.invoiceNumber);
  if (nf) return `manual:${stripLeadingZeros(nf)}`;
  return null;
}

interface ParsedGroupKey {
  kind: 'ak' | 'xml' | 'manual';
  value: string;
}

function parseGroupKey(raw: string): ParsedGroupKey | null {
  const s = String(raw ?? '').trim();
  if (s.startsWith('ak:')) {
    const val = s.slice(3).replace(/\D/g, '');
    if (/^\d{44}$/.test(val)) return { kind: 'ak', value: val };
    return null;
  }
  if (s.startsWith('xml:')) {
    const val = s.slice(4).trim();
    if (val.length > 0 && val.length <= 128) return { kind: 'xml', value: val };
    return null;
  }
  if (s.startsWith('manual:')) {
    const val = s.slice(7).trim().toUpperCase();
    if (val.length > 0 && val.length <= 128) return { kind: 'manual', value: val };
    return null;
  }
  return null;
}

function movementMatchesGroup(
  m: Record<string, unknown>,
  parsed: ParsedGroupKey,
  linkedXmlImportIds?: Set<string>
): boolean {
  const ak = String(m.accessKey ?? '').replace(/\D/g, '');
  const xmlId = String(m.xmlImportId ?? '').trim();
  const nf = normalizeInvoiceNumber(m.invoiceNumber);

  if (parsed.kind === 'ak') {
    if (ak === parsed.value) return true;
    if (linkedXmlImportIds && xmlId && linkedXmlImportIds.has(xmlId)) return true;
    return false;
  }
  if (parsed.kind === 'xml') {
    return xmlId === parsed.value;
  }
  // manual: only match movements without a 44-digit accessKey and without xmlImportId
  if (/^\d{44}$/.test(ak) || xmlId) return false;
  return Boolean(nf) && stripLeadingZeros(nf) === parsed.value;
}

// ==================== 1. SEARCH INVOICES ====================

invoiceDeletionRouter.get(
  '/admin/permanent-invoices/search',
  requireAuth,
  requirePermanentInvoiceDeleteAccess,
  asyncHandler(async (req: AuthedRequest, res: Response) => {
    const direction = parseDirection(req.query.direction);
    if (!direction) {
      res.status(400).json({ error: 'Selecione o tipo de movimentação: ENTRADA ou SAÍDA.' });
      return;
    }

    const invoiceQueryRaw = String(req.query.invoiceNumber ?? '').trim();
    const productQueryRaw = String(req.query.productQuery ?? '').trim();
    const nfQueryNorm = normalizeSearchText(invoiceQueryRaw);
    const nfQueryDigits = stripLeadingZeros(invoiceQueryRaw);
    const prodQueryNorm = normalizeSearchText(productQueryRaw);

    const movCollection = direction === 'entry' ? COLLECTIONS.entries : COLLECTIONS.exits;

    const [movSnap, xmlSnap, impInvSnap, { byId: prodById }] = await Promise.all([
      db.collection(movCollection).get(),
      db.collection(COLLECTIONS.xmlImports).where('direction', '==', direction).get(),
      db.collection(COLLECTIONS.importedInvoices).where('direction', '==', direction).get(),
      loadProductLookupIndices(),
    ]);

    const xmlById = new Map<string, Record<string, unknown>>();
    const xmlByAccessKey = new Map<string, Record<string, unknown>[]>();
    for (const d of xmlSnap.docs) {
      const id = String(d.data().id ?? d.id);
      const data: Record<string, unknown> = { ...(d.data() as Record<string, unknown>), id };
      xmlById.set(id, data);
      const ak = String(data.accessKey ?? '').replace(/\D/g, '');
      if (/^\d{44}$/.test(ak)) {
        const arr = xmlByAccessKey.get(ak) ?? [];
        arr.push(data);
        xmlByAccessKey.set(ak, arr);
      }
    }

    const impInvByAccessKey = new Map<string, Record<string, unknown>>();
    for (const d of impInvSnap.docs) {
      const data = d.data() as Record<string, unknown>;
      const ak = String(data.accessKey ?? '').replace(/\D/g, '');
      if (/^\d{44}$/.test(ak)) {
        impInvByAccessKey.set(ak, data);
      }
    }

    type InternalGroup = {
      groupKey: string;
      direction: 'entry' | 'exit';
      invoiceNumber: string;
      accessKey: string;
      xmlImportIds: Set<string>;
      conferenceIds: Set<string>;
      launchDate: string;
      createdAt: string;
      counterparty: string;
      loadNumber: string;
      hasXml: boolean;
      hasConference: boolean;
      stockPools: Set<StockPool>;
      productIds: Set<string>;
      activeMovementsCount: number;
      reversedMovementsCount: number;
      totalBoxes: number;
      totalUnits: number;
      items: InvoiceMovementItemView[];
      searchableProductText: string[];
    };

    const groups = new Map<string, InternalGroup>();

    const ensureGroup = (
      groupKey: string,
      seed: {
        invoiceNumber?: string;
        accessKey?: string;
        launchDate?: string;
        createdAt?: string;
        counterparty?: string;
      }
    ): InternalGroup => {
      let g = groups.get(groupKey);
      if (!g) {
        g = {
          groupKey,
          direction,
          invoiceNumber: String(seed.invoiceNumber ?? '').trim(),
          accessKey: String(seed.accessKey ?? '').replace(/\D/g, ''),
          xmlImportIds: new Set<string>(),
          conferenceIds: new Set<string>(),
          launchDate: String(seed.launchDate ?? ''),
          createdAt: String(seed.createdAt ?? ''),
          counterparty: String(seed.counterparty ?? ''),
          loadNumber: '',
          hasXml: false,
          hasConference: false,
          stockPools: new Set<StockPool>(),
          productIds: new Set<string>(),
          activeMovementsCount: 0,
          reversedMovementsCount: 0,
          totalBoxes: 0,
          totalUnits: 0,
          items: [],
          searchableProductText: [],
        };
        groups.set(groupKey, g);
      }
      if (!g.invoiceNumber && seed.invoiceNumber) g.invoiceNumber = String(seed.invoiceNumber).trim();
      if (!g.accessKey && seed.accessKey) g.accessKey = String(seed.accessKey).replace(/\D/g, '');
      if (!g.counterparty && seed.counterparty) g.counterparty = String(seed.counterparty).trim();
      return g;
    };

    for (const doc of movSnap.docs) {
      const m = doc.data() as Record<string, unknown>;
      const id = String(m.id ?? doc.id);
      const xmlImportId = String(m.xmlImportId ?? '').trim();
      const xmlMeta = xmlImportId ? xmlById.get(xmlImportId) : undefined;
      const akRaw = String(m.accessKey ?? xmlMeta?.accessKey ?? '').replace(/\D/g, '');
      const accessKey = /^\d{44}$/.test(akRaw) ? akRaw : '';
      const invoiceNumber = String(m.invoiceNumber ?? xmlMeta?.invoiceNumber ?? '').trim();

      const groupKey = buildGroupKey({ accessKey, xmlImportId, invoiceNumber });
      if (!groupKey) continue; // Movements without any NF identifier are skipped

      const movementDate = String(direction === 'entry' ? m.entryDate ?? '' : m.exitDate ?? '');
      const createdAt = String(m.createdAt ?? '');
      const productId = String(m.productId ?? '');
      const prod = prodById.get(productId);
      const safePerBox =
        prod && Number.isFinite(prod.qtyPerBox) && prod.qtyPerBox > 0
          ? prod.qtyPerBox
          : Number(m.conversionFactor ?? 1) > 1
          ? Number(m.conversionFactor)
          : 1;

      const convertedQty = roundBoxes(Number(m.convertedQty ?? 0));
      const convertedUnits = getDocUnits(m.convertedUnits, convertedQty, safePerBox);
      const stockPool = normalizeStockPool(m.stockPool);
      const status = String(m.status ?? 'Confirmada');
      const productCode =
        direction === 'entry'
          ? String(m.entryCodeSnapshot ?? prod?.entryCode ?? m.xmlProductCode ?? '')
          : String(m.exitCodeSnapshot ?? prod?.exitCode ?? m.xmlProductCode ?? '');
      const ean = String(m.eanSnapshot ?? prod?.ean ?? '');
      const productName = String(m.productNameSnapshot ?? prod?.name ?? 'Produto sem descrição');
      const stockUnit = String(prod?.stockUnit ?? 'CX');
      const movementType = String(direction === 'entry' ? m.entryType ?? '' : m.exitType ?? '');
      const positionCode = normalizePos(String(m.positionCode ?? ''));
      const lotNumber = String(m.lotNumber ?? '');
      const expiryDate = String(m.expiryDate ?? '');
      const conferenceId = String(m.conferenceId ?? '').trim();
      const loadNumber = String(m.loadNumber ?? '').trim();

      const counterparty =
        direction === 'entry'
          ? String(xmlMeta?.issuerName ?? '')
          : String(xmlMeta?.recipientName ?? '');

      const g = ensureGroup(groupKey, {
        invoiceNumber,
        accessKey,
        launchDate: movementDate,
        createdAt,
        counterparty,
      });

      if (xmlImportId) {
        g.xmlImportIds.add(xmlImportId);
        g.hasXml = true;
      }
      if (accessKey) {
        g.hasXml = true;
        const akXmls = xmlByAccessKey.get(accessKey) ?? [];
        for (const x of akXmls) {
          g.xmlImportIds.add(String(x.id));
          if (x.conferenceId) {
            g.conferenceIds.add(String(x.conferenceId));
            g.hasConference = true;
          }
          if (!g.counterparty) {
            g.counterparty =
              direction === 'entry' ? String(x.issuerName ?? '') : String(x.recipientName ?? '');
          }
        }
      }
      if (conferenceId) {
        g.conferenceIds.add(conferenceId);
        g.hasConference = true;
      }
      if (
        String(m.entryModality ?? '') === 'conferencia' ||
        String(m.exitModality ?? '') === 'conferencia'
      ) {
        g.hasConference = true;
      }
      if (loadNumber && !g.loadNumber) g.loadNumber = loadNumber;
      if (movementDate && (!g.launchDate || movementDate > g.launchDate)) g.launchDate = movementDate;
      if (createdAt && (!g.createdAt || createdAt > g.createdAt)) g.createdAt = createdAt;

      g.stockPools.add(stockPool);
      if (productId) g.productIds.add(productId);
      if (status === 'Confirmada') {
        g.activeMovementsCount += 1;
        g.totalBoxes = roundBoxes(g.totalBoxes + convertedQty);
        g.totalUnits = roundUnits(g.totalUnits + convertedUnits);
      } else {
        g.reversedMovementsCount += 1;
      }

      g.items.push({
        movementId: id,
        productId,
        productCode,
        ean,
        productName,
        originalQty: Number(m.originalQty ?? 0),
        unitUsed: String(m.unitUsed ?? ''),
        convertedQty,
        convertedUnits,
        stockUnit,
        stockPool,
        stockPoolLabel: getStockPoolLabel(stockPool),
        movementType,
        positionCode,
        lotNumber,
        expiryDate,
        status,
        movementDate,
        createdAt,
      });

      g.searchableProductText.push(
        normalizeSearchText(
          `${productName} ${productCode} ${ean} ${String(m.xmlProductCode ?? '')} ${prod?.name ?? ''} ${prod?.entryCode ?? ''} ${prod?.exitCode ?? ''} ${prod?.ean ?? ''} ${lotNumber}`
        )
      );
    }

    // Also surface any xml_imports / imported_invoices that no longer have movement rows
    // (e.g., all rows estornadas or orphaned lock) so Admin/Alexandre can still clean them up
    for (const [ak, invData] of impInvByAccessKey.entries()) {
      const groupKey = `ak:${ak}`;
      if (!groups.has(groupKey)) {
        const akXmls = xmlByAccessKey.get(ak) ?? [];
        const firstXml = akXmls[0];
        const g = ensureGroup(groupKey, {
          invoiceNumber: String(invData.invoiceNumber ?? firstXml?.invoiceNumber ?? ''),
          accessKey: ak,
          launchDate: String(firstXml?.issueDate ?? String(invData.confirmedAt ?? '').slice(0, 10)),
          createdAt: String(invData.confirmedAt ?? firstXml?.importedAt ?? ''),
          counterparty:
            direction === 'entry'
              ? String(firstXml?.issuerName ?? '')
              : String(firstXml?.recipientName ?? ''),
        });
        g.hasXml = true;
        if (invData.xmlImportId) g.xmlImportIds.add(String(invData.xmlImportId));
        if (invData.conferenceId) {
          g.conferenceIds.add(String(invData.conferenceId));
          g.hasConference = true;
        }
        for (const x of akXmls) {
          g.xmlImportIds.add(String(x.id));
          if (x.conferenceId) {
            g.conferenceIds.add(String(x.conferenceId));
            g.hasConference = true;
          }
        }
      }
    }

    let results: InvoiceGroupSummary[] = [];

    for (const g of groups.values()) {
      // Filter by invoice number / access key
      if (nfQueryNorm) {
        const nfNorm = normalizeSearchText(g.invoiceNumber);
        const nfStripped = stripLeadingZeros(g.invoiceNumber);
        const akNorm = g.accessKey.toLowerCase();
        const matchesNf =
          nfNorm.includes(nfQueryNorm) ||
          (nfQueryDigits && nfStripped.includes(nfQueryDigits)) ||
          akNorm.includes(nfQueryNorm);
        if (!matchesNf) continue;
      }

      // Filter by product description / code / EAN
      if (prodQueryNorm) {
        const matchesProd = g.searchableProductText.some((txt) => txt.includes(prodQueryNorm));
        if (!matchesProd) continue;
      }

      const pools = Array.from(g.stockPools);
      const sourceLabel = g.hasConference
        ? direction === 'entry'
          ? 'Entrada com Conferência'
          : 'Saída com Conferência'
        : g.hasXml
        ? direction === 'entry'
          ? 'Entrada Direta (XML)'
          : 'Saída Direta (XML)'
        : direction === 'entry'
        ? 'Entrada Manual'
        : 'Saída Manual';

      results.push({
        groupKey: g.groupKey,
        direction: g.direction,
        invoiceNumber: g.invoiceNumber || '(Sem número)',
        accessKey: g.accessKey,
        xmlImportIds: Array.from(g.xmlImportIds),
        conferenceIds: Array.from(g.conferenceIds),
        launchDate: g.launchDate,
        createdAt: g.createdAt,
        counterparty: g.counterparty,
        loadNumber: g.loadNumber,
        sourceLabel,
        stockPools: pools,
        stockPoolLabels: pools.length > 0 ? pools.map(getStockPoolLabel) : ['Sem movimentação ativa'],
        productsCount: g.productIds.size,
        movementsCount: g.items.length,
        activeMovementsCount: g.activeMovementsCount,
        reversedMovementsCount: g.reversedMovementsCount,
        totalBoxes: roundBoxes(g.totalBoxes),
        totalUnits: roundUnits(g.totalUnits),
        movementIds: g.items.map((it) => it.movementId),
        items: g.items.sort((a, b) => a.productName.localeCompare(b.productName)),
      });
    }

    results.sort(
      (a, b) =>
        String(b.launchDate ?? '').localeCompare(String(a.launchDate ?? '')) ||
        String(b.createdAt ?? '').localeCompare(String(a.createdAt ?? ''))
    );

    res.json({ invoices: results.slice(0, 150) });
  })
);

// ==================== 2. PREVIEW & INTEGRITY CHECK ====================

async function evaluateInvoiceDeletionIntegrity(params: {
  direction: 'entry' | 'exit';
  parsedGroup: ParsedGroupKey;
}) {
  const { direction, parsedGroup } = params;
  const movCollection = direction === 'entry' ? COLLECTIONS.entries : COLLECTIONS.exits;

  const [movSnap, xmlSnap, { byId: prodById }] = await Promise.all([
    db.collection(movCollection).get(),
    db.collection(COLLECTIONS.xmlImports).where('direction', '==', direction).get(),
    loadProductLookupIndices(),
  ]);

  const linkedXmlImportIds = new Set<string>();
  for (const d of xmlSnap.docs) {
    const data = d.data() as Record<string, unknown>;
    const id = String(data.id ?? d.id);
    const ak = String(data.accessKey ?? '').replace(/\D/g, '');
    if (parsedGroup.kind === 'ak' && ak === parsedGroup.value) {
      linkedXmlImportIds.add(id);
    } else if (parsedGroup.kind === 'xml' && id === parsedGroup.value) {
      linkedXmlImportIds.add(id);
    }
  }

  const matchedMovs = movSnap.docs
    .map((d) => ({ ref: d.ref, id: d.id, data: d.data() as Record<string, unknown> }))
    .filter((m) => movementMatchesGroup(m.data, parsedGroup, linkedXmlImportIds));

  const blockingReasons: string[] = [];
  const activeMovs = matchedMovs.filter((m) => String(m.data.status ?? 'Confirmada') === 'Confirmada');

  if (direction === 'entry') {
    const deltaByBalKey = new Map<
      string,
      { productId: string; stockPool: StockPool; productName: string; stockUnit: string; qtyPerBox: number; units: number }
    >();

    // Check every active entry's created stock lots
    const lotSnaps = await Promise.all(
      matchedMovs.map((m) => db.collection(COLLECTIONS.stockLots).where('entryId', '==', m.id).get())
    );

    const createdLotIds = new Set<string>();
    for (let i = 0; i < matchedMovs.length; i++) {
      const m = matchedMovs[i];
      const isActive = String(m.data.status ?? 'Confirmada') === 'Confirmada';
      const productId = String(m.data.productId ?? '');
      const prod = prodById.get(productId);
      const safePerBox =
        prod && Number.isFinite(prod.qtyPerBox) && prod.qtyPerBox > 0
          ? prod.qtyPerBox
          : Number(m.data.conversionFactor ?? 1) > 1
          ? Number(m.data.conversionFactor)
          : 1;
      const stockUnit = String(prod?.stockUnit ?? 'CX');
      const productName = String(m.data.productNameSnapshot ?? prod?.name ?? productId);
      const stockPool = normalizeStockPool(m.data.stockPool);

      for (const lDoc of lotSnaps[i].docs) {
        createdLotIds.add(lDoc.id);
        if (!isActive) continue;
        const ld = lDoc.data() as Record<string, unknown>;
        const initUnits = getDocUnits(ld.initialQtyUnits, ld.initialQtyBoxes, safePerBox);
        const remUnits = getDocUnits(ld.remainingQtyUnits, ld.remainingQtyBoxes, safePerBox);
        if (remUnits < initUnits - UNITS_EPSILON) {
          const consumedUnits = roundUnits(initUnits - remUnits);
          const consumedBoxes = roundUnitsToBoxes(consumedUnits, safePerBox);
          const lotLabel = String(ld.lotNumber ?? '').trim() || 'S/L';
          const posLabel = normalizePos(String(ld.positionCode ?? '')) || 'Sem palete';
          blockingReasons.push(
            `Produto "${productName}" (Lote ${lotLabel}, Palete ${posLabel}): ${consumedBoxes} ${stockUnit} (${consumedUnits} UN) já foram consumidos por saídas posteriores. Exclua ou estorne as saídas vinculadas primeiro.`
          );
        }
      }

      if (isActive && !isNonStockReturn(m.data)) {
        const entryUnits = getDocUnits(m.data.convertedUnits, Number(m.data.convertedQty ?? 0), safePerBox);
        const balKey = `${productId}__${stockPool}`;
        const prev = deltaByBalKey.get(balKey);
        if (prev) {
          prev.units = roundUnits(prev.units + entryUnits);
        } else {
          deltaByBalKey.set(balKey, {
            productId,
            stockPool,
            productName,
            stockUnit,
            qtyPerBox: safePerBox,
            units: entryUnits,
          });
        }
      }
    }

    // Check stock_balances won't go negative
    const balKeys = Array.from(deltaByBalKey.keys());
    const balSnaps = await Promise.all(
      balKeys.map((k) => db.collection(COLLECTIONS.stockBalances).doc(k).get())
    );
    balKeys.forEach((k, idx) => {
      const info = deltaByBalKey.get(k)!;
      const b = balSnaps[idx].exists ? (balSnaps[idx].data() as Record<string, unknown>) : {};
      const prevEntriesUnits = getDocUnits(b.totalEntriesUnits, b.totalEntries, info.qtyPerBox);
      const totalExitsUnits = getDocUnits(b.totalExitsUnits, b.totalExits, info.qtyPerBox);
      const nextEntriesUnits = roundUnits(prevEntriesUnits - info.units);
      const nextBalUnits = roundUnits(nextEntriesUnits - totalExitsUnits);

      if (nextEntriesUnits < -UNITS_EPSILON || nextBalUnits < -UNITS_EPSILON) {
        blockingReasons.push(
          `Produto "${info.productName}" (${getStockPoolLabel(info.stockPool)}): a exclusão deixaria o saldo negativo (${roundUnitsToBoxes(nextBalUnits, info.qtyPerBox)} ${info.stockUnit} / ${nextBalUnits} UN).`
        );
      }
    });

    // Double check: ensure no active exit still points to any of these createdLotIds
    if (createdLotIds.size > 0 && blockingReasons.length === 0) {
      const activeExitsSnap = await db.collection(COLLECTIONS.exits).where('status', '==', 'Confirmada').get();
      for (const eDoc of activeExitsSnap.docs) {
        const eData = eDoc.data() as Record<string, unknown>;
        const allocs = Array.isArray(eData.lotAllocations) ? eData.lotAllocations : [];
        for (const a of allocs) {
          const lid = String((a as { lotId?: string }).lotId ?? '');
          if (lid && createdLotIds.has(lid)) {
            const exitNf = String(eData.invoiceNumber ?? '').trim() || eDoc.id.slice(0, 8);
            blockingReasons.push(
              `Existe uma saída confirmada (NF/Ref. ${exitNf}) vinculada diretamente a um lote desta Nota Fiscal de Entrada. Exclua ou estorne a saída primeiro.`
            );
            break;
          }
        }
      }
    }
  } else {
    // EXIT integrity check
    const deltaByBalKey = new Map<
      string,
      { productId: string; stockPool: StockPool; productName: string; stockUnit: string; qtyPerBox: number; units: number }
    >();
    const restoreUnitsByLot = new Map<string, { units: number; productName: string; qtyPerBox: number; stockUnit: string }>();

    for (const m of activeMovs) {
      const productId = String(m.data.productId ?? '');
      const prod = prodById.get(productId);
      const safePerBox =
        prod && Number.isFinite(prod.qtyPerBox) && prod.qtyPerBox > 0
          ? prod.qtyPerBox
          : Number(m.data.conversionFactor ?? 1) > 1
          ? Number(m.data.conversionFactor)
          : 1;
      const stockUnit = String(prod?.stockUnit ?? 'CX');
      const productName = String(m.data.productNameSnapshot ?? prod?.name ?? productId);
      const stockPool = normalizeStockPool(m.data.stockPool);
      const exitUnits = getDocUnits(m.data.convertedUnits, Number(m.data.convertedQty ?? 0), safePerBox);

      const balKey = `${productId}__${stockPool}`;
      const prev = deltaByBalKey.get(balKey);
      if (prev) {
        prev.units = roundUnits(prev.units + exitUnits);
      } else {
        deltaByBalKey.set(balKey, {
          productId,
          stockPool,
          productName,
          stockUnit,
          qtyPerBox: safePerBox,
          units: exitUnits,
        });
      }

      const allocs = (
        Array.isArray(m.data.lotAllocations)
          ? m.data.lotAllocations
          : typeof m.data.lotAllocations === 'string'
          ? JSON.parse(m.data.lotAllocations || '[]')
          : []
      ) as Array<{ lotId: string | null; qtyBoxes: number; qtyUnits?: number }>;

      for (const a of allocs) {
        if (!a.lotId) continue;
        const aUnits = getDocUnits(a.qtyUnits, a.qtyBoxes, safePerBox);
        const existing = restoreUnitsByLot.get(a.lotId);
        if (existing) {
          existing.units = roundUnits(existing.units + aUnits);
        } else {
          restoreUnitsByLot.set(a.lotId, {
            units: aUnits,
            productName,
            qtyPerBox: safePerBox,
            stockUnit,
          });
        }
      }
    }

    const balKeys = Array.from(deltaByBalKey.keys());
    const lotIds = Array.from(restoreUnitsByLot.keys());
    const [balSnaps, lotSnaps] = await Promise.all([
      Promise.all(balKeys.map((k) => db.collection(COLLECTIONS.stockBalances).doc(k).get())),
      Promise.all(lotIds.map((lid) => db.collection(COLLECTIONS.stockLots).doc(lid).get())),
    ]);

    balKeys.forEach((k, idx) => {
      const info = deltaByBalKey.get(k)!;
      const b = balSnaps[idx].exists ? (balSnaps[idx].data() as Record<string, unknown>) : {};
      const prevExitsUnits = getDocUnits(b.totalExitsUnits, b.totalExits, info.qtyPerBox);
      const nextExitsUnits = roundUnits(prevExitsUnits - info.units);
      if (nextExitsUnits < -UNITS_EPSILON) {
        blockingReasons.push(
          `Produto "${info.productName}" (${getStockPoolLabel(info.stockPool)}): inconsistência no saldo de saídas acumulados (resultaria em valor negativo).`
        );
      }
    });

    lotIds.forEach((lid, idx) => {
      const info = restoreUnitsByLot.get(lid)!;
      if (!lotSnaps[idx].exists) {
        blockingReasons.push(
          `Produto "${info.productName}": o lote original (${lid.slice(0, 8)}) utilizado nesta saída não foi encontrado no banco de dados. Restauração bloqueada para manter integridade.`
        );
        return;
      }
      const ld = lotSnaps[idx].data() as Record<string, unknown>;
      const initUnits = getDocUnits(ld.initialQtyUnits, ld.initialQtyBoxes, info.qtyPerBox);
      const remUnits = getDocUnits(ld.remainingQtyUnits, ld.remainingQtyBoxes, info.qtyPerBox);
      if (remUnits + info.units > initUnits + UNITS_EPSILON) {
        blockingReasons.push(
          `Produto "${info.productName}" (Lote ${String(ld.lotNumber ?? 'S/L')}): a devolução de ${info.units} UN excederia a quantidade inicial do lote (${initUnits} UN).`
        );
      }
    });
  }

  return {
    canDelete: blockingReasons.length === 0,
    blockingReasons: Array.from(new Set(blockingReasons)),
    matchedCount: matchedMovs.length,
    activeCount: activeMovs.length,
  };
}

invoiceDeletionRouter.get(
  '/admin/permanent-invoices/preview',
  requireAuth,
  requirePermanentInvoiceDeleteAccess,
  asyncHandler(async (req: AuthedRequest, res: Response) => {
    const direction = parseDirection(req.query.direction);
    const groupKey = String(req.query.groupKey ?? '').trim();
    const parsedGroup = parseGroupKey(groupKey);

    if (!direction || !parsedGroup) {
      res.status(400).json({ error: 'Parâmetros inválidos para verificação da Nota Fiscal.' });
      return;
    }

    const check = await evaluateInvoiceDeletionIntegrity({ direction, parsedGroup });
    res.json(check);
  })
);

// ==================== 3. PERMANENT ATOMIC DELETION ====================

invoiceDeletionRouter.post(
  '/admin/permanent-invoices/delete',
  requireAuth,
  requirePermanentInvoiceDeleteAccess,
  asyncHandler(async (req: AuthedRequest, res: Response) => {
    const direction = parseDirection(req.body?.direction);
    const groupKey = String(req.body?.groupKey ?? '').trim();
    const parsedGroup = parseGroupKey(groupKey);
    const reason = String(req.body?.reason ?? '').trim();
    const secondConfirmation = req.body?.secondConfirmation === true;

    if (!direction || !parsedGroup) {
      res.status(400).json({ error: 'Nota Fiscal ou tipo de movimentação inválido.' });
      return;
    }
    if (!reason || reason.length < 3) {
      res.status(400).json({ error: 'Informe o motivo obrigatório para a exclusão permanente (mínimo 3 caracteres).' });
      return;
    }
    if (reason.length > 500) {
      res.status(400).json({ error: 'O motivo da exclusão deve ter no máximo 500 caracteres.' });
      return;
    }
    if (!secondConfirmation) {
      res.status(400).json({ error: 'A segunda confirmação explícita é obrigatória para executar a exclusão permanente.' });
      return;
    }

    const movCollection = direction === 'entry' ? COLLECTIONS.entries : COLLECTIONS.exits;
    const { byId: prodById } = await loadProductLookupIndices();

    // Pre-discover candidate document IDs outside the transaction so that inside db.runTransaction
    // EVERY document is locked & re-read atomically (preventing concurrent/duplicate deletion).
    const [allMovsSnap, allXmlSnap, allImpInvSnap, allConfSnap] = await Promise.all([
      db.collection(movCollection).get(),
      db.collection(COLLECTIONS.xmlImports).where('direction', '==', direction).get(),
      db.collection(COLLECTIONS.importedInvoices).where('direction', '==', direction).get(),
      db
        .collection(direction === 'entry' ? COLLECTIONS.entryConferences : COLLECTIONS.exitConferences)
        .get(),
    ]);

    const candidateXmlImportIds = new Set<string>();
    const candidateAccessKeys = new Set<string>();
    if (parsedGroup.kind === 'ak') candidateAccessKeys.add(parsedGroup.value);
    if (parsedGroup.kind === 'xml') candidateXmlImportIds.add(parsedGroup.value);

    for (const d of allXmlSnap.docs) {
      const data = d.data() as Record<string, unknown>;
      const id = String(data.id ?? d.id);
      const ak = String(data.accessKey ?? '').replace(/\D/g, '');
      if (
        (parsedGroup.kind === 'ak' && ak === parsedGroup.value) ||
        (parsedGroup.kind === 'xml' && id === parsedGroup.value)
      ) {
        candidateXmlImportIds.add(id);
        if (/^\d{44}$/.test(ak)) candidateAccessKeys.add(ak);
      }
    }

    const candidateMovIds: string[] = [];
    const candidateConferenceIds = new Set<string>();
    for (const d of allMovsSnap.docs) {
      const data = d.data() as Record<string, unknown>;
      if (movementMatchesGroup(data, parsedGroup, candidateXmlImportIds)) {
        candidateMovIds.push(d.id);
        const xmlId = String(data.xmlImportId ?? '').trim();
        if (xmlId) candidateXmlImportIds.add(xmlId);
        const ak = String(data.accessKey ?? '').replace(/\D/g, '');
        if (/^\d{44}$/.test(ak)) candidateAccessKeys.add(ak);
        const confId = String(data.conferenceId ?? '').trim();
        if (confId) candidateConferenceIds.add(confId);
      }
    }

    const candidateImpInvDocIds = new Set<string>();
    for (const ak of candidateAccessKeys) {
      candidateImpInvDocIds.add(`${ak}_${direction}`);
    }
    for (const d of allImpInvSnap.docs) {
      const data = d.data() as Record<string, unknown>;
      const ak = String(data.accessKey ?? '').replace(/\D/g, '');
      const xmlId = String(data.xmlImportId ?? '').trim();
      if (candidateAccessKeys.has(ak) || (xmlId && candidateXmlImportIds.has(xmlId))) {
        candidateImpInvDocIds.add(d.id);
        if (data.conferenceId) candidateConferenceIds.add(String(data.conferenceId));
      }
    }

    // Find conferences referencing this invoice or its movements
    const movIdSet = new Set(candidateMovIds);
    for (const d of allConfSnap.docs) {
      const data = d.data() as Record<string, unknown>;
      const cId = d.id;
      if (candidateConferenceIds.has(cId)) continue;

      if (direction === 'entry') {
        const cAk = String(data.accessKey ?? '').replace(/\D/g, '');
        const cAks = Array.isArray(data.accessKeys)
          ? (data.accessKeys as unknown[]).map((k) => String(k ?? '').replace(/\D/g, ''))
          : [];
        const cEntryIds = Array.isArray(data.committedEntryIds)
          ? (data.committedEntryIds as unknown[]).map(String)
          : [];
        if (
          (cAk && candidateAccessKeys.has(cAk)) ||
          cAks.some((k) => candidateAccessKeys.has(k)) ||
          cEntryIds.some((eid) => movIdSet.has(eid))
        ) {
          candidateConferenceIds.add(cId);
        }
      } else {
        const cInvs = Array.isArray(data.invoices) ? (data.invoices as Array<Record<string, unknown>>) : [];
        const cExitIds = Array.isArray(data.committedExitIds)
          ? (data.committedExitIds as unknown[]).map(String)
          : [];
        if (
          cInvs.some((inv) => {
            const iAk = String(inv.accessKey ?? '').replace(/\D/g, '');
            return Boolean(iAk && candidateAccessKeys.has(iAk));
          }) ||
          cExitIds.some((eid) => movIdSet.has(eid))
        ) {
          candidateConferenceIds.add(cId);
        }
      }
    }

    // Discover invoice_items and lot_tracking linked to these movements / xmlImports / accessKeys
    const [invItemsByXmlSnaps, invItemsByMovSnaps, trackByMovSnaps, trackByAkSnaps] = await Promise.all([
      Promise.all(
        Array.from(candidateXmlImportIds).map((xid) =>
          db.collection(COLLECTIONS.invoiceItems).where('xmlImportId', '==', xid).get()
        )
      ),
      Promise.all(
        candidateMovIds.map((mid) =>
          db.collection(COLLECTIONS.invoiceItems).where('movementId', '==', mid).get()
        )
      ),
      Promise.all(
        candidateMovIds.map((mid) =>
          db.collection(COLLECTIONS.lotTracking).where('movementId', '==', mid).get()
        )
      ),
      Promise.all(
        Array.from(candidateAccessKeys).map((ak) =>
          db.collection(COLLECTIONS.lotTracking).where('accessKey', '==', ak).get()
        )
      ),
    ]);

    const candidateInvoiceItemIds = new Set<string>();
    for (const s of [...invItemsByXmlSnaps, ...invItemsByMovSnaps]) {
      for (const d of s.docs) candidateInvoiceItemIds.add(d.id);
    }

    const candidateLotTrackingIds = new Set<string>();
    for (const s of trackByMovSnaps) {
      for (const d of s.docs) candidateLotTrackingIds.add(d.id);
    }
    for (const s of trackByAkSnaps) {
      for (const d of s.docs) {
        if (String(d.data().direction ?? '') === direction) {
          candidateLotTrackingIds.add(d.id);
        }
      }
    }

    // If direction === 'entry', check active exits referencing created lots outside tx too
    // (we also verify lot remaining == initial inside tx!)
    const entryCreatedLotIds = new Set<string>();
    if (direction === 'entry' && candidateMovIds.length > 0) {
      const lotSnaps = await Promise.all(
        candidateMovIds.map((mid) => db.collection(COLLECTIONS.stockLots).where('entryId', '==', mid).get())
      );
      for (const s of lotSnaps) {
        for (const d of s.docs) entryCreatedLotIds.add(d.id);
      }
      if (entryCreatedLotIds.size > 0) {
        const activeExitsSnap = await db.collection(COLLECTIONS.exits).where('status', '==', 'Confirmada').get();
        for (const eDoc of activeExitsSnap.docs) {
          const eData = eDoc.data() as Record<string, unknown>;
          const allocs = Array.isArray(eData.lotAllocations) ? eData.lotAllocations : [];
          for (const a of allocs) {
            const lid = String((a as { lotId?: string }).lotId ?? '');
            if (lid && entryCreatedLotIds.has(lid)) {
              const exitNf = String(eData.invoiceNumber ?? '').trim() || eDoc.id.slice(0, 8);
              res.status(409).json({
                error: `Exclusão bloqueada: a saída confirmada (NF/Ref. ${exitNf}) está vinculada a um lote gerado por esta Nota Fiscal de Entrada. Exclua ou estorne a saída primeiro.`,
              });
              return;
            }
          }
        }
      }
    }

    if (
      candidateMovIds.length === 0 &&
      candidateXmlImportIds.size === 0 &&
      candidateImpInvDocIds.size === 0
    ) {
      res.status(404).json({
        error: 'Nota Fiscal não encontrada ou já foi excluída anteriormente.',
      });
      return;
    }

    const now = new Date().toISOString();

    try {
      const summary = await db.runTransaction(async (tx) => {
        // ==================== ATOMIC READ PHASE ====================
        const movRefs = candidateMovIds.map((id) => db.collection(movCollection).doc(id));
        const xmlRefs = Array.from(candidateXmlImportIds).map((id) =>
          db.collection(COLLECTIONS.xmlImports).doc(id)
        );
        const impInvRefs = Array.from(candidateImpInvDocIds).map((id) =>
          db.collection(COLLECTIONS.importedInvoices).doc(id)
        );
        const confCol = direction === 'entry' ? COLLECTIONS.entryConferences : COLLECTIONS.exitConferences;
        const confRefs = Array.from(candidateConferenceIds).map((id) => db.collection(confCol).doc(id));

        const [movSnaps, xmlSnaps, impInvSnaps, confSnaps] = await Promise.all([
          Promise.all(movRefs.map((r) => tx.get(r))),
          Promise.all(xmlRefs.map((r) => tx.get(r))),
          Promise.all(impInvRefs.map((r) => tx.get(r))),
          Promise.all(confRefs.map((r) => tx.get(r))),
        ]);

        const existingMovs = movSnaps
          .filter((s) => s.exists)
          .map((s) => ({ ref: s.ref, id: s.id, data: s.data() as Record<string, unknown> }));
        const existingXmls = xmlSnaps.filter((s) => s.exists);
        const existingImpInvs = impInvSnaps.filter((s) => s.exists);
        const existingConfs = confSnaps.filter((s) => s.exists);

        if (existingMovs.length === 0 && existingXmls.length === 0 && existingImpInvs.length === 0) {
          throw new Error('CONFLICT:Esta Nota Fiscal já foi excluída por outra operação.');
        }

        // Gather metadata for audit log
        let resolvedInvoiceNumber = '';
        let resolvedAccessKey = parsedGroup.kind === 'ak' ? parsedGroup.value : '';
        const stockPoolsSet = new Set<StockPool>();
        const distinctProducts = new Set<string>();
        let singleProductName = '';
        let totalBoxes = 0;
        let totalUnits = 0;

        for (const m of existingMovs) {
          if (!resolvedInvoiceNumber && m.data.invoiceNumber) {
            resolvedInvoiceNumber = String(m.data.invoiceNumber).trim();
          }
          if (!resolvedAccessKey && m.data.accessKey) {
            resolvedAccessKey = String(m.data.accessKey).replace(/\D/g, '');
          }
          stockPoolsSet.add(normalizeStockPool(m.data.stockPool));
          const pid = String(m.data.productId ?? '');
          if (pid) distinctProducts.add(pid);
          if (!singleProductName && m.data.productNameSnapshot) {
            singleProductName = String(m.data.productNameSnapshot);
          }
        }
        if (!resolvedInvoiceNumber) {
          for (const x of existingXmls) {
            const nf = String(x.data()?.invoiceNumber ?? '').trim();
            if (nf) {
              resolvedInvoiceNumber = nf;
              break;
            }
          }
        }
        if (!resolvedInvoiceNumber) {
          for (const inv of existingImpInvs) {
            const nf = String(inv.data()?.invoiceNumber ?? '').trim();
            if (nf) {
              resolvedInvoiceNumber = nf;
              break;
            }
          }
        }
        if (!resolvedInvoiceNumber && parsedGroup.kind === 'manual') {
          resolvedInvoiceNumber = parsedGroup.value;
        }

        // Collect balance keys, lot IDs, and touched positions to read inside tx
        const balDeltaByKey = new Map<
          string,
          { productId: string; stockPool: StockPool; qtyPerBox: number; stockUnit: string; productName: string; units: number }
        >();
        const touchedPositions = new Set<string>();
        const exitRestoreByLotId = new Map<
          string,
          { units: number; qtyPerBox: number; productName: string; stockUnit: string }
        >();

        for (const m of existingMovs) {
          const pos = normalizePos(String(m.data.positionCode ?? ''));
          if (pos) touchedPositions.add(pos);

          if (String(m.data.status ?? 'Confirmada') !== 'Confirmada' || isNonStockReturn(m.data)) continue;

          const productId = String(m.data.productId ?? '');
          const prod = prodById.get(productId);
          const safePerBox =
            prod && Number.isFinite(prod.qtyPerBox) && prod.qtyPerBox > 0
              ? prod.qtyPerBox
              : Number(m.data.conversionFactor ?? 1) > 1
              ? Number(m.data.conversionFactor)
              : 1;
          const stockUnit = String(prod?.stockUnit ?? 'CX');
          const productName = String(m.data.productNameSnapshot ?? prod?.name ?? productId);
          const stockPool = normalizeStockPool(m.data.stockPool);
          const movBoxes = roundBoxes(Number(m.data.convertedQty ?? 0));
          const movUnits = getDocUnits(m.data.convertedUnits, movBoxes, safePerBox);

          totalBoxes = roundBoxes(totalBoxes + movBoxes);
          totalUnits = roundUnits(totalUnits + movUnits);

          const balKey = `${productId}__${stockPool}`;
          const prevBal = balDeltaByKey.get(balKey);
          if (prevBal) {
            prevBal.units = roundUnits(prevBal.units + movUnits);
          } else {
            balDeltaByKey.set(balKey, {
              productId,
              stockPool,
              qtyPerBox: safePerBox,
              stockUnit,
              productName,
              units: movUnits,
            });
          }

          if (direction === 'exit') {
            const allocs = (
              Array.isArray(m.data.lotAllocations)
                ? m.data.lotAllocations
                : typeof m.data.lotAllocations === 'string'
                ? JSON.parse(m.data.lotAllocations || '[]')
                : []
            ) as Array<{ lotId: string | null; positionCode?: string; qtyBoxes: number; qtyUnits?: number }>;

            for (const a of allocs) {
              const aPos = normalizePos(String(a.positionCode ?? ''));
              if (aPos) touchedPositions.add(aPos);
              if (!a.lotId) continue;
              const aUnits = getDocUnits(a.qtyUnits, a.qtyBoxes, safePerBox);
              const existing = exitRestoreByLotId.get(a.lotId);
              if (existing) {
                existing.units = roundUnits(existing.units + aUnits);
              } else {
                exitRestoreByLotId.set(a.lotId, {
                  units: aUnits,
                  qtyPerBox: safePerBox,
                  productName,
                  stockUnit,
                });
              }
            }
          }
        }

        const balKeys = Array.from(balDeltaByKey.keys());
        const entryLotIdsList = direction === 'entry' ? Array.from(entryCreatedLotIds) : [];
        const exitLotIdsList = direction === 'exit' ? Array.from(exitRestoreByLotId.keys()) : [];
        const posList = Array.from(touchedPositions);

        // Read balances, lots, and position states inside transaction
        const [
          balSnaps,
          entryLotSnaps,
          exitLotSnaps,
          posSnaps,
          posLotsSnaps,
          posExitsSnaps,
        ] = await Promise.all([
          Promise.all(balKeys.map((k) => tx.get(db.collection(COLLECTIONS.stockBalances).doc(k)))),
          Promise.all(entryLotIdsList.map((lid) => tx.get(db.collection(COLLECTIONS.stockLots).doc(lid)))),
          Promise.all(exitLotIdsList.map((lid) => tx.get(db.collection(COLLECTIONS.stockLots).doc(lid)))),
          Promise.all(posList.map((p) => tx.get(db.collection(COLLECTIONS.warehousePositions).doc(p)))),
          Promise.all(
            posList.map((p) => tx.get(db.collection(COLLECTIONS.stockLots).where('positionCode', '==', p)))
          ),
          Promise.all(
            posList.map((p) => tx.get(db.collection(COLLECTIONS.exits).where('positionCode', '==', p)))
          ),
        ]);

        // Also check via tx.get if any entry has a lot created after our pre-discovery
        const activeEntryIds = new Set(
          existingMovs
            .filter((m) => String(m.data.status ?? 'Confirmada') === 'Confirmada')
            .map((m) => m.id)
        );

        // ==================== INTEGRITY VALIDATION INSIDE TX ====================
        const entryLotsToDelete: Store.DocumentReference[] = [];
        const entryLotDeletedIdSet = new Set<string>();

        if (direction === 'entry') {
          for (let i = 0; i < entryLotIdsList.length; i++) {
            const snap = entryLotSnaps[i];
            if (!snap.exists) continue;
            const ld = snap.data() as Record<string, unknown>;
            const entryId = String(ld.entryId ?? '');
            const productId = String(ld.productId ?? '');
            const prod = prodById.get(productId);
            const safePerBox = prod && prod.qtyPerBox > 0 ? prod.qtyPerBox : 1;
            const stockUnit = String(prod?.stockUnit ?? 'CX');

            if (activeEntryIds.has(entryId)) {
              const initUnits = getDocUnits(ld.initialQtyUnits, ld.initialQtyBoxes, safePerBox);
              const remUnits = getDocUnits(ld.remainingQtyUnits, ld.remainingQtyBoxes, safePerBox);
              if (remUnits < initUnits - UNITS_EPSILON) {
                const consumedUnits = roundUnits(initUnits - remUnits);
                const consumedBoxes = roundUnitsToBoxes(consumedUnits, safePerBox);
                throw new Error(
                  `BLOCKED:Não é possível excluir esta Nota Fiscal de Entrada pois ${consumedBoxes} ${stockUnit} (${consumedUnits} UN) do produto "${prod?.name ?? productId}" (Lote ${String(ld.lotNumber ?? 'S/L')}) já foram consumidos por saídas posteriores.`
                );
              }
            }
            entryLotsToDelete.push(snap.ref);
            entryLotDeletedIdSet.add(snap.id);
          }

          // Validate balances
          balKeys.forEach((k, idx) => {
            const info = balDeltaByKey.get(k)!;
            const b = balSnaps[idx].exists ? (balSnaps[idx].data() as Record<string, unknown>) : {};
            const prevEntriesUnits = getDocUnits(b.totalEntriesUnits, b.totalEntries, info.qtyPerBox);
            const totalExitsUnits = getDocUnits(b.totalExitsUnits, b.totalExits, info.qtyPerBox);
            const nextEntriesUnits = roundUnits(prevEntriesUnits - info.units);
            const nextBalUnits = roundUnits(nextEntriesUnits - totalExitsUnits);
            if (nextEntriesUnits < -UNITS_EPSILON || nextBalUnits < -UNITS_EPSILON) {
              throw new Error(
                `BLOCKED:A exclusão deixaria o saldo do produto "${info.productName}" em ${getStockPoolLabel(info.stockPool)} negativo (${roundUnitsToBoxes(nextBalUnits, info.qtyPerBox)} ${info.stockUnit}). Operação bloqueada.`
              );
            }
          });
        } else {
          // Exit validation inside TX
          exitLotIdsList.forEach((lid, idx) => {
            const info = exitRestoreByLotId.get(lid)!;
            const snap = exitLotSnaps[idx];
            if (!snap.exists) {
              throw new Error(
                `BLOCKED:O lote original (${lid.slice(0, 8)}) do produto "${info.productName}" não existe mais no estoque. Restauração bloqueada para manter a integridade.`
              );
            }
            const ld = snap.data() as Record<string, unknown>;
            const initUnits = getDocUnits(ld.initialQtyUnits, ld.initialQtyBoxes, info.qtyPerBox);
            const remUnits = getDocUnits(ld.remainingQtyUnits, ld.remainingQtyBoxes, info.qtyPerBox);
            if (remUnits + info.units > initUnits + UNITS_EPSILON) {
              throw new Error(
                `BLOCKED:A devolução de ${info.units} UN ao lote ${String(ld.lotNumber ?? 'S/L')} de "${info.productName}" excederia a quantidade original do lote (${initUnits} UN).`
              );
            }
          });

          balKeys.forEach((k, idx) => {
            const info = balDeltaByKey.get(k)!;
            const b = balSnaps[idx].exists ? (balSnaps[idx].data() as Record<string, unknown>) : {};
            const prevExitsUnits = getDocUnits(b.totalExitsUnits, b.totalExits, info.qtyPerBox);
            const nextExitsUnits = roundUnits(prevExitsUnits - info.units);
            if (nextExitsUnits < -UNITS_EPSILON) {
              throw new Error(
                `BLOCKED:Inconsistência detectada ao reverter saídas do produto "${info.productName}" em ${getStockPoolLabel(info.stockPool)} (total de saídas ficaria negativo).`
              );
            }
          });
        }

        // Check Firestore 500-op transaction budget
        const plannedWrites =
          balKeys.length +
          entryLotsToDelete.length +
          exitLotIdsList.length +
          existingMovs.length +
          posList.length +
          existingXmls.length +
          existingImpInvs.length +
          existingConfs.length +
          candidateInvoiceItemIds.size +
          candidateLotTrackingIds.size +
          1; // audit log

        if (plannedWrites > 490) {
          throw new Error(
            `BAD_REQ:Esta Nota Fiscal possui ${plannedWrites} registros vinculados, excedendo o limite de transação atômica única do Firestore (500 operações). Contate o suporte técnico.`
          );
        }

        // ==================== ATOMIC WRITE PHASE ====================

        // 1. Update stock_balances
        balKeys.forEach((k, idx) => {
          const info = balDeltaByKey.get(k)!;
          const b = balSnaps[idx].exists ? (balSnaps[idx].data() as Record<string, unknown>) : {};
          const prevEntriesUnits = getDocUnits(b.totalEntriesUnits, b.totalEntries, info.qtyPerBox);
          const prevExitsUnits = getDocUnits(b.totalExitsUnits, b.totalExits, info.qtyPerBox);

          const nextEntriesUnits =
            direction === 'entry' ? roundUnits(prevEntriesUnits - info.units) : prevEntriesUnits;
          const nextExitsUnits =
            direction === 'exit' ? roundUnits(prevExitsUnits - info.units) : prevExitsUnits;
          const nextBalUnits = roundUnits(nextEntriesUnits - nextExitsUnits);

          const balRef = db.collection(COLLECTIONS.stockBalances).doc(k);
          tx.set(balRef, {
            productId: info.productId,
            stockPool: info.stockPool,
            totalEntriesUnits: nextEntriesUnits,
            totalExitsUnits: nextExitsUnits,
            currentBalanceUnits: nextBalUnits,
            totalEntries: roundUnitsToBoxes(nextEntriesUnits, info.qtyPerBox),
            totalExits: roundUnitsToBoxes(nextExitsUnits, info.qtyPerBox),
            currentBalance: roundUnitsToBoxes(nextBalUnits, info.qtyPerBox),
            updatedAt: now,
          });
        });

        // 2. Delete entry lots OR restore exit lots
        if (direction === 'entry') {
          for (const lotRef of entryLotsToDelete) {
            tx.delete(lotRef);
          }
        } else {
          exitLotIdsList.forEach((lid, idx) => {
            const info = exitRestoreByLotId.get(lid)!;
            const snap = exitLotSnaps[idx];
            const ld = snap.data() as Record<string, unknown>;
            const prevUnits = getDocUnits(ld.remainingQtyUnits, ld.remainingQtyBoxes, info.qtyPerBox);
            const nextUnits = roundUnits(prevUnits + info.units);
            tx.update(snap.ref, {
              remainingQtyUnits: nextUnits,
              remainingQtyBoxes: roundUnitsToBoxes(nextUnits, info.qtyPerBox),
              updatedAt: now,
            });
          });
        }

        // 3. Permanently delete movement records (entries or exits)
        const deletedMovIdSet = new Set<string>();
        for (const m of existingMovs) {
          tx.delete(m.ref);
          deletedMovIdSet.add(m.id);
        }

        // 4. Recompute affected warehouse_positions
        posList.forEach((pos, idx) => {
          if (!posSnaps[idx].exists) return;
          const pData = posSnaps[idx].data() as { status?: string; statusNote?: string };
          let totalLotBoxes = 0;
          let totalLotUnits = 0;

          for (const lDoc of posLotsSnaps[idx].docs) {
            if (direction === 'entry' && entryLotDeletedIdSet.has(lDoc.id)) continue;
            const ld = lDoc.data() as Record<string, unknown>;
            const restored = direction === 'exit' ? exitRestoreByLotId.get(lDoc.id) : undefined;
            const addedUnits = restored?.units ?? 0;
            const addedBoxes = restored ? roundUnitsToBoxes(addedUnits, restored.qtyPerBox) : 0;
            const prevUnits = Number(ld.remainingQtyUnits ?? Number(ld.remainingQtyBoxes ?? 0));
            totalLotUnits += prevUnits + addedUnits;
            totalLotBoxes += Number(ld.remainingQtyBoxes ?? 0) + addedBoxes;
          }

          const hasDeficit = posExitsSnaps[idx].docs.some((ed) => {
            if (direction === 'exit' && deletedMovIdSet.has(ed.id)) return false;
            return ed.data().status === 'Confirmada' && Boolean(ed.data().negativeAuthorized);
          });

          const nextStatus = computeNextPositionStatus({
            currentStatus: String(pData.status ?? 'Livre'),
            statusNote: String(pData.statusNote ?? ''),
            totalLotBoxes,
            totalLotUnits,
            hasNegativeDeficitExit: hasDeficit,
          });
          tx.update(posSnaps[idx].ref, { status: nextStatus, updatedAt: now });
        });

        // 5. Permanently delete xml_imports & imported_invoices locks (releases NF for re-import)
        for (const xSnap of existingXmls) {
          tx.delete(xSnap.ref);
        }
        for (const invSnap of existingImpInvs) {
          tx.delete(invSnap.ref);
        }

        // 6. Permanently delete invoice_items & lot_tracking linked to this invoice
        for (const itemId of candidateInvoiceItemIds) {
          tx.delete(db.collection(COLLECTIONS.invoiceItems).doc(itemId));
        }
        for (const trackId of candidateLotTrackingIds) {
          tx.delete(db.collection(COLLECTIONS.lotTracking).doc(trackId));
        }

        // 7. Clean up linked entry_conferences / exit_conferences
        for (const cSnap of existingConfs) {
          const cData = cSnap.data() as Record<string, unknown>;
          if (direction === 'entry') {
            const cInvoices = Array.isArray(cData.invoices)
              ? (cData.invoices as Array<Record<string, unknown>>)
              : [];
            const cAccessKeys = Array.isArray(cData.accessKeys)
              ? (cData.accessKeys as unknown[]).map((k) => String(k ?? '').replace(/\D/g, ''))
              : [];
            const remainingAks = cAccessKeys.filter((k) => k && !candidateAccessKeys.has(k));
            const remainingInvoices = cInvoices.filter((inv) => {
              const iAk = String(inv.accessKey ?? '').replace(/\D/g, '');
              if (iAk && candidateAccessKeys.has(iAk)) return false;
              if (
                !iAk &&
                parsedGroup.kind === 'manual' &&
                stripLeadingZeros(String(inv.invoiceNumber ?? '')) === parsedGroup.value
              ) {
                return false;
              }
              return true;
            });
            const cItems = Array.isArray(cData.items)
              ? (cData.items as Array<Record<string, unknown>>)
              : [];
            const remainingItems = cItems.filter((it) => {
              const itAk = String(it.accessKey ?? '').replace(/\D/g, '');
              if (itAk && candidateAccessKeys.has(itAk)) return false;
              if (
                !itAk &&
                parsedGroup.kind === 'manual' &&
                stripLeadingZeros(String(it.invoiceNumber ?? cData.invoiceNumber ?? '')) === parsedGroup.value
              ) {
                return false;
              }
              return true;
            });
            const cCommittedIds = Array.isArray(cData.committedEntryIds)
              ? (cData.committedEntryIds as unknown[]).map(String)
              : [];
            const remainingCommittedIds = cCommittedIds.filter((eid) => !deletedMovIdSet.has(eid));

            if (remainingInvoices.length === 0 && remainingAks.length === 0 && remainingCommittedIds.length === 0) {
              tx.delete(cSnap.ref);
            } else {
              const nextPrimaryAk = remainingAks[0] || String(remainingInvoices[0]?.accessKey ?? '');
              const nextPrimaryNf =
                remainingInvoices.map((i) => String(i.invoiceNumber ?? '')).filter(Boolean).join(', ') ||
                String(cData.invoiceNumber ?? '');
              tx.update(cSnap.ref, {
                accessKey: nextPrimaryAk,
                accessKeys: remainingAks,
                invoiceNumber: nextPrimaryNf,
                invoices: remainingInvoices,
                items: remainingItems,
                committedEntryIds: remainingCommittedIds,
                updatedAt: now,
              });
            }
          } else {
            const cInvoices = Array.isArray(cData.invoices)
              ? (cData.invoices as Array<Record<string, unknown>>)
              : [];
            const remainingInvoices = cInvoices.filter((inv) => {
              const iAk = String(inv.accessKey ?? '').replace(/\D/g, '');
              if (iAk && candidateAccessKeys.has(iAk)) return false;
              if (
                !iAk &&
                parsedGroup.kind === 'manual' &&
                stripLeadingZeros(String(inv.invoiceNumber ?? '')) === parsedGroup.value
              ) {
                return false;
              }
              return true;
            });
            const cItems = Array.isArray(cData.items)
              ? (cData.items as Array<Record<string, unknown>>)
              : [];
            const remainingItems = cItems.filter((it) => {
              const itAk = String(it.accessKey ?? '').replace(/\D/g, '');
              if (itAk && candidateAccessKeys.has(itAk)) return false;
              if (
                !itAk &&
                parsedGroup.kind === 'manual' &&
                stripLeadingZeros(String(it.invoiceNumber ?? '')) === parsedGroup.value
              ) {
                return false;
              }
              return true;
            });
            const cCommittedIds = Array.isArray(cData.committedExitIds)
              ? (cData.committedExitIds as unknown[]).map(String)
              : [];
            const remainingCommittedIds = cCommittedIds.filter((eid) => !deletedMovIdSet.has(eid));

            if (remainingInvoices.length === 0 && remainingItems.length === 0 && remainingCommittedIds.length === 0) {
              tx.delete(cSnap.ref);
            } else {
              tx.update(cSnap.ref, {
                invoices: remainingInvoices,
                items: remainingItems,
                committedExitIds: remainingCommittedIds,
                updatedAt: now,
              });
            }
          }
        }

        // 8. Write immutable Audit Log inside the same atomic transaction
        const directionLabel = direction === 'entry' ? 'Entrada' : 'Saída';
        const poolLabels =
          stockPoolsSet.size > 0
            ? Array.from(stockPoolsSet).map(getStockPoolLabel).join(', ')
            : 'N/A';
        const productLabel =
          distinctProducts.size === 1 && singleProductName
            ? singleProductName
            : `${distinctProducts.size} produto(s)`;

        const auditDoc = buildAuditLogDoc({
          userId: req.user!.id,
          userName: req.user!.name,
          operationType:
            direction === 'entry'
              ? 'EXCLUSAO_PERMANENTE_NF_ENTRADA'
              : 'EXCLUSAO_PERMANENTE_NF_SAIDA',
          entityType: 'invoice',
          entityId: resolvedAccessKey || groupKey,
          productName: productLabel,
          originalQty: totalUnits,
          unitUsed: 'UN',
          convertedQty: totalBoxes,
          positionCode: '',
          invoiceNumber: resolvedInvoiceNumber,
          details: `Exclusão Permanente de Nota Fiscal (${directionLabel}) | NF: ${resolvedInvoiceNumber || '-'}${
            resolvedAccessKey ? ` | Chave: ${resolvedAccessKey}` : ''
          } | Estoque(s): ${poolLabels} | Movimentações excluídas: ${existingMovs.length} | Responsável: ${
            req.user!.name
          } | Motivo: ${reason}`,
        });
        tx.set(db.collection(COLLECTIONS.auditLogs).doc(auditDoc.id), auditDoc);

        return {
          invoiceNumber: resolvedInvoiceNumber,
          direction,
          directionLabel,
          deletedMovementsCount: existingMovs.length,
          deletedXmlImportsCount: existingXmls.length,
          deletedLocksCount: existingImpInvs.length,
          revertedBoxes: totalBoxes,
          revertedUnits: totalUnits,
          auditLogId: auditDoc.id,
        };
      });

      res.json({
        ok: true,
        message: `Nota Fiscal ${summary.invoiceNumber} (${summary.directionLabel}) excluída permanentemente com sucesso. O número da nota foi liberado para novo lançamento ou importação.`,
        summary,
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Erro ao excluir Nota Fiscal permanentemente.';
      if (msg.startsWith('CONFLICT:')) {
        res.status(409).json({ error: msg.slice(9) });
      } else if (msg.startsWith('BLOCKED:')) {
        res.status(409).json({ error: msg.slice(8) });
      } else if (msg.startsWith('BAD_REQ:')) {
        res.status(400).json({ error: msg.slice(8) });
      } else {
        throw err;
      }
    }
  })
);
