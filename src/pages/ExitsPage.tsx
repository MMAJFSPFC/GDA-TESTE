import React, { useState, useEffect, useCallback, useMemo } from 'react';
import {
  Plus,
  Trash2,
  Save,
  Upload,
  Copy,
  CheckCircle2,
  AlertTriangle,
  RotateCcw,
  ClipboardPaste,
  Eye,
  FileCode2,
  Pencil,
  SlidersHorizontal,
  X,
} from 'lucide-react';
import { apiFetch } from '../utils/api';
import { useAuth } from '../context/AuthContext';
import {
  calculateConvertedBoxes,
  formatBoxesAndUnits,
  formatDateBR,
  formatDateTimeBR,
  formatPalletLabel,
  formatQty,
  normalizePositionCode,
  parseClipboardGrid,
  parseDateToISO,
  parseNumberBR,
  roundUnits,
  todayISO,
  unitsFromBoxes,
} from '../utils/formatters';
import { parseSpreadsheetFile } from '../utils/exportUtils';
import { ConfirmModal } from '../components/ConfirmModal';
import { BulkFilterBar, type BulkFilterMode, type BulkSaveSummary } from '../components/BulkFilterBar';
import { ErrorDetailsModal, type ErrorDetailPayload } from '../components/ErrorDetailsModal';
import { XmlImportPanel } from '../components/XmlImportPanel';
import { ExitConferenceImportPanel } from '../components/ExitConferenceImportPanel';
import { ExitConferenceWorkspace } from '../components/ExitConferenceWorkspace';
import { ExitFullEditModal } from '../components/ExitFullEditModal';
import {
  buildProductLookupMaps,
  getStockPoolLabel,
  getStockPoolShortLabel,
  resolveMovementProduct,
} from '../utils/productIdentification';
import type {
  ExitRecord,
  MovementTypeItem,
  StockLot,
  StockPool,
  StockSummaryItem,
  UnitItem,
  WarehousePosition,
} from '../types/wms';

interface BulkExitRow {
  tempId: string;
  clientRequestId: string;
  exitDate: string;
  exitCode: string;
  description: string;
  unitUsed: string;
  originalQty: string;
  expiryDate: string;
  exitType: string;
  stockPool: StockPool;
  positionCode: string;
  invoiceNumber: string;
  ean: string;
  notes: string;
}

function makeBulkExitRow(defaultType = 'Venda'): BulkExitRow {
  const id = `${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
  return {
    tempId: id,
    clientRequestId: `sai_${id}`,
    exitDate: formatDateBR(todayISO()),
    exitCode: '',
    description: '',
    unitUsed: 'CX',
    originalQty: '',
    expiryDate: '',
    exitType: defaultType,
    stockPool: 'normal',
    positionCode: '',
    invoiceNumber: '',
    ean: '',
    notes: '',
  };
}

interface ExitsPageProps {
  onOpenXmlHistory?: () => void;
}

export function ExitsPage({ onOpenXmlHistory }: ExitsPageProps) {
  const { user, notify, bumpRevision, dataRevision } = useAuth();
  const canEdit = user?.role === 'admin' || user?.role === 'operador';
  const isAdmin = user?.role === 'admin';

  const [tab, setTab] = useState<'op1_conf' | 'op2_xml' | 'op3_manual' | 'history'>(
    canEdit ? 'op1_conf' : 'history'
  );
  const [op1SubTab, setOp1SubTab] = useState<'import' | 'workspace'>('import');
  const [op3SubTab, setOp3SubTab] = useState<'manual_form' | 'bulk_excel'>('manual_form');
  const [products, setProducts] = useState<StockSummaryItem[]>([]);
  const [positions, setPositions] = useState<Set<string>>(new Set());
  const [activeLots, setActiveLots] = useState<StockLot[]>([]);
  const [exitTypes, setExitTypes] = useState<MovementTypeItem[]>([]);
  const [units, setUnits] = useState<UnitItem[]>([]);
  const [exits, setExits] = useState<ExitRecord[]>([]);
  const [loading, setLoading] = useState(true);

  // Opção 3 — Manual exit form & multi-product staging list identified by Load Number
  const [manualLoadNumber, setManualLoadNumber] = useState('');
  const [manualProductSearch, setManualProductSearch] = useState('');
  const [manualStagedItems, setManualStagedItems] = useState<
    Array<{
      stagedId: string;
      clientRequestId: string;
      productId: string;
      productName: string;
      exitCode: string;
      ean: string;
      unitUsed: string;
      originalQty: number;
      convertedUnits: number;
      convertedQty: number;
      stockUnit: string;
      entryUnit: string;
      qtyPerBox: number;
      expiryDate: string;
      exitType: string;
      stockPool: StockPool;
      positionCode: string;
      invoiceNumber: string;
      notes: string;
    }>
  >([]);
  const [single, setSingle] = useState({
    exitDate: todayISO(),
    exitCode: '',
    ean: '',
    unitUsed: 'CX',
    originalQty: '',
    expiryDate: '',
    exitType: 'Venda',
    stockPool: 'normal' as StockPool,
    positionCode: '',
    invoiceNumber: '',
    notes: '',
    allowNegativeOverride: false,
    negativeJustification: '',
  });
  const [savingSingle, setSavingSingle] = useState(false);

  // Bulk grid state (inside Opção 3 sub-tab)
  const [bulkLoadNumber, setBulkLoadNumber] = useState('');
  const [bulkRows, setBulkRows] = useState<BulkExitRow[]>([
    makeBulkExitRow(),
    makeBulkExitRow(),
    makeBulkExitRow(),
  ]);
  const [bulkFilter, setBulkFilter] = useState<BulkFilterMode>('all');
  const [saveSummary, setSaveSummary] = useState<BulkSaveSummary | null>(null);
  const [detailRowId, setDetailRowId] = useState<string | null>(null);
  const [bulkNegativeOverride, setBulkNegativeOverride] = useState(false);
  const [bulkNegativeJustification, setBulkNegativeJustification] = useState('');
  const [savingBulk, setSavingBulk] = useState(false);

  // Reversal modal
  const [reverseTarget, setReverseTarget] = useState<ExitRecord | null>(null);
  const [reversing, setReversing] = useState(false);

  // Admin quick adjust modal
  const [editTarget, setEditTarget] = useState<ExitRecord | null>(null);
  const [editQty, setEditQty] = useState('');
  const [editUnit, setEditUnit] = useState('');
  const [editReason, setEditReason] = useState('');
  const [savingEdit, setSavingEdit] = useState(false);

  // Admin full edit modal
  const [fullEditTarget, setFullEditTarget] = useState<ExitRecord | null>(null);

  const loadData = useCallback(async () => {
    setLoading(true);
    try {
      const [prodRes, posRes, cfgRes, lotsRes, exitRes] = await Promise.all([
        apiFetch<{ products: StockSummaryItem[] }>('/api/products'),
        apiFetch<{ positions: WarehousePosition[] }>('/api/positions'),
        apiFetch<{ movementTypes: MovementTypeItem[]; units: UnitItem[] }>('/api/config'),
        apiFetch<{ lots: StockLot[] }>('/api/lots/expiry'),
        apiFetch<{ exits: ExitRecord[] }>('/api/exits'),
      ]);
      setProducts(prodRes.products);
      setPositions(new Set(posRes.positions.map((p) => p.code.toUpperCase())));
      setExitTypes(cfgRes.movementTypes.filter((m) => m.direction === 'exit' && m.active));
      setUnits((cfgRes.units ?? []).filter((u) => u.active));
      setActiveLots(lotsRes.lots);
      setExits(exitRes.exits);
    } catch (err) {
      notify('error', err instanceof Error ? err.message : 'Erro ao carregar dados de saídas.');
    } finally {
      setLoading(false);
    }
  }, [notify]);

  useEffect(() => {
    loadData();
  }, [loadData, dataRevision]);

  const lookupMaps = useMemo(() => buildProductLookupMaps(products), [products]);
  const productsById = useMemo(() => new Map(products.map((p) => [p.id, p])), [products]);

  const getLotUnits = useCallback(
    (l: StockLot) => {
      const prod = productsById.get(l.productId);
      const qpb = l.qtyPerBox ?? prod?.qtyPerBox ?? 1;
      return l.remainingQtyUnits ?? unitsFromBoxes(l.remainingQtyBoxes, qpb);
    },
    [productsById]
  );

  // Available lots lookup per (productId + positionCode + stockPool) and per (productId + stockPool)
  const lotsByKey = useMemo(() => {
    const map = new Map<string, StockLot[]>();
    for (const l of activeLots) {
      const key = `${l.productId}_${normalizePositionCode(l.positionCode)}_${l.stockPool}`;
      const list = map.get(key) ?? [];
      list.push(l);
      map.set(key, list);
    }
    return map;
  }, [activeLots]);

  const lotsByProductPool = useMemo(() => {
    const map = new Map<string, StockLot[]>();
    for (const l of activeLots) {
      const key = `${l.productId}_${l.stockPool}`;
      const list = map.get(key) ?? [];
      list.push(l);
      map.set(key, list);
    }
    for (const list of map.values()) {
      list.sort((a, b) => {
        const aEmpty = normalizePositionCode(a.positionCode) === '' ? 0 : 1;
        const bEmpty = normalizePositionCode(b.positionCode) === '' ? 0 : 1;
        if (aEmpty !== bEmpty) return aEmpty - bEmpty;
        return (a.expiryDate || '9999-12-31').localeCompare(b.expiryDate || '9999-12-31');
      });
    }
    return map;
  }, [activeLots]);

  const singleIdentification = useMemo(
    () =>
      resolveMovementProduct({
        direction: 'exit',
        ean: single.ean,
        code: single.exitCode,
        byEan: lookupMaps.byEan,
        byCode: lookupMaps.byExitCode,
      }),
    [lookupMaps, single.ean, single.exitCode]
  );

  const singleProduct = singleIdentification.error ? undefined : singleIdentification.product;
  const singlePool: StockPool = single.stockPool;

  const singlePos = normalizePositionCode(single.positionCode);
  const singlePosLots = useMemo(() => {
    if (!singleProduct) return [];
    if (!singlePos) {
      return lotsByProductPool.get(`${singleProduct.id}_${singlePool}`) ?? [];
    }
    return lotsByKey.get(`${singleProduct.id}_${singlePos}_${singlePool}`) ?? [];
  }, [lotsByKey, lotsByProductPool, singleProduct, singlePos, singlePool]);

  const singleAvailableUnitsInPos = useMemo(
    () => roundUnits(singlePosLots.reduce((sum, l) => sum + getLotUnits(l), 0)),
    [singlePosLots, getLotUnits]
  );

  const singleConv = useMemo(() => {
    if (!singleProduct) return { factor: 0, convertedQty: 0, convertedUnits: 0 };
    const qtyNum = parseNumberBR(single.originalQty);
    return calculateConvertedBoxes(
      qtyNum,
      single.unitUsed || singleProduct.stockUnit,
      singleProduct.stockUnit,
      singleProduct.qtyPerBox
    );
  }, [singleProduct, single.originalQty, single.unitUsed]);

  // Suggest positions where this product has stock in the selected pool
  const singleSuggestedPositions = useMemo(() => {
    if (!singleProduct) return [];
    const byPos = new Map<string, { positionCode: string; units: number; earliestExpiry: string }>();
    for (const l of activeLots) {
      if (l.productId !== singleProduct.id || l.stockPool !== singlePool) continue;
      const lotUnits = getLotUnits(l);
      const posKey = normalizePositionCode(l.positionCode);
      const cur = byPos.get(posKey);
      if (cur) {
        cur.units = roundUnits(cur.units + lotUnits);
        if (l.expiryDate && (!cur.earliestExpiry || l.expiryDate < cur.earliestExpiry)) {
          cur.earliestExpiry = l.expiryDate;
        }
      } else {
        byPos.set(posKey, {
          positionCode: posKey,
          units: lotUnits,
          earliestExpiry: l.expiryDate,
        });
      }
    }
    return Array.from(byPos.values()).sort((a, b) =>
      (a.earliestExpiry || '9999-12-31').localeCompare(b.earliestExpiry || '9999-12-31')
    );
  }, [activeLots, singleProduct, singlePool, getLotUnits]);

  const manualFilteredProducts = useMemo(() => {
    const q = manualProductSearch.trim().toLowerCase();
    if (!q) return [];
    return products
      .filter(
        (p) =>
          p.name.toLowerCase().includes(q) ||
          (p.ean || '').toLowerCase().includes(q) ||
          (p.exitCode || '').toLowerCase().includes(q) ||
          (p.entryCode || '').toLowerCase().includes(q)
      )
      .slice(0, 12);
  }, [products, manualProductSearch]);

  const handleAddProductToManualList = () => {
    if (singleIdentification.error || !singleProduct) {
      notify('error', singleIdentification.error || 'Selecione ou informe um produto válido (código, descrição ou EAN).');
      return;
    }
    const qtyNum = parseNumberBR(single.originalQty);
    if (!Number.isFinite(qtyNum) || qtyNum <= 0) {
      notify('error', 'Informe uma quantidade maior que zero para adicionar à saída.');
      return;
    }
    if (singleConv.error) {
      notify('error', singleConv.error);
      return;
    }
    const unitNorm = (single.unitUsed || singleProduct.stockUnit).trim().toUpperCase();
    const stagedId = `${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
    setManualStagedItems((prev) => [
      ...prev,
      {
        stagedId,
        clientRequestId: `sai_manual_${stagedId}`,
        productId: singleProduct.id,
        productName: singleProduct.name,
        exitCode: single.exitCode.trim() || singleProduct.exitCode || singleProduct.entryCode || '',
        ean: single.ean.trim() || singleProduct.ean || '',
        unitUsed: unitNorm,
        originalQty: qtyNum,
        convertedUnits: singleConv.convertedUnits,
        convertedQty: singleConv.convertedQty,
        stockUnit: singleProduct.stockUnit || 'CX',
        entryUnit: singleProduct.entryUnit || 'UN',
        qtyPerBox: singleProduct.qtyPerBox || 1,
        expiryDate: single.expiryDate || singlePosLots[0]?.expiryDate || '',
        exitType: single.exitType,
        stockPool: singlePool,
        positionCode: singlePos,
        invoiceNumber: single.invoiceNumber.trim(),
        notes: single.notes.trim(),
      },
    ]);
    setSingle({
      ...single,
      exitCode: '',
      ean: '',
      originalQty: '',
      expiryDate: '',
      positionCode: '',
    });
    setManualProductSearch('');
    notify('success', `"${singleProduct.name}" adicionado à lista de revisão da saída manual.`);
  };

  const handleSaveSingle = async (e: React.FormEvent) => {
    e.preventDefault();


    // Build payload items: if user staged items in the review list, use them (plus current form item if filled); otherwise use the current form item
    const itemsToSubmit: Array<{
      clientRequestId: string;
      exitDate: string;
      exitCode: string;
      ean: string;
      unitUsed: string;
      originalQty: number;
      expiryDate: string;
      exitType: string;
      stockPool: StockPool;
      positionCode: string;
      invoiceNumber: string;
      notes: string;
      allowNegativeOverride: boolean;
      negativeJustification: string;
    }> = manualStagedItems.map((it) => ({
      clientRequestId: it.clientRequestId,
      exitDate: single.exitDate,
      exitCode: it.exitCode,
      ean: it.ean,
      unitUsed: it.unitUsed,
      originalQty: it.originalQty,
      expiryDate: it.expiryDate,
      exitType: it.exitType,
      stockPool: it.stockPool,
      positionCode: it.positionCode,
      invoiceNumber: it.invoiceNumber || single.invoiceNumber.trim(),
      notes: it.notes || single.notes.trim(),
      allowNegativeOverride: single.allowNegativeOverride,
      negativeJustification: single.negativeJustification.trim(),
    }));

    const hasCurrentFormInput = Boolean(single.ean.trim() || single.exitCode.trim() || single.originalQty.trim());
    if (itemsToSubmit.length === 0 || hasCurrentFormInput) {
      if (singleIdentification.error || !singleProduct) {
        notify('error', singleIdentification.error || 'Informe um EAN, código ou selecione um produto cadastrado.');
        return;
      }
      const qtyNum = parseNumberBR(single.originalQty);
      if (!Number.isFinite(qtyNum) || qtyNum <= 0) {
        notify('error', 'Quantidade retirada deve ser maior que zero.');
        return;
      }
      if (singleConv.error) {
        notify('error', singleConv.error);
        return;
      }
      itemsToSubmit.push({
        clientRequestId: `sai_single_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
        exitDate: single.exitDate,
        exitCode: single.exitCode.trim() || singleProduct.exitCode || singleProduct.entryCode || '',
        ean: single.ean.trim() || singleProduct.ean || '',
        unitUsed: (single.unitUsed || singleProduct.stockUnit).trim().toUpperCase(),
        originalQty: qtyNum,
        expiryDate: single.expiryDate || singlePosLots[0]?.expiryDate || '',
        exitType: single.exitType,
        stockPool: singlePool,
        positionCode: singlePos,
        invoiceNumber: single.invoiceNumber.trim(),
        notes: single.notes.trim(),
        allowNegativeOverride: single.allowNegativeOverride,
        negativeJustification: single.negativeJustification.trim(),
      });
    }

    setSavingSingle(true);
    try {
      const res = await apiFetch<{ count: number }>('/api/exits/batch', {
        method: 'POST',
        body: JSON.stringify({
          loadNumber: manualLoadNumber.trim(),
          exitModality: 'manual',
          items: itemsToSubmit,
        }),
      });
      notify(
        'success',
        `Saída Manual da Carga Nº ${manualLoadNumber.trim()} finalizada com sucesso (${res.count} movimentação(ões) FEFO registrada(s)).`
      );
      setManualStagedItems([]);
      setManualProductSearch('');
      setSingle({
        ...single,
        exitCode: '',
        ean: '',
        originalQty: '',
        expiryDate: '',
        positionCode: '',
        invoiceNumber: '',
        notes: '',
        allowNegativeOverride: false,
        negativeJustification: '',
      });
      bumpRevision();
    } catch (err) {
      notify('error', err instanceof Error ? err.message : 'Erro ao registrar saída manual.');
    } finally {
      setSavingSingle(false);
    }
  };

  // Bulk grid validation (including cumulative stock deduction check across rows in the same batch!)
  const bulkEvaluated = useMemo(() => {
    const cumulativeLotUsed = new Map<string, number>();
    let validCount = 0;
    let errorCount = 0;
    let reviewCount = 0;
    let totalNonEmpty = 0;

    const evaluated = bulkRows.map((row, originalIndex) => {
      const hasContent = Boolean(
        row.exitCode.trim() ||
          row.description.trim() ||
          row.originalQty.trim() ||
          row.positionCode.trim() ||
          row.invoiceNumber.trim() ||
          row.ean.trim()
      );

      const identification = resolveMovementProduct({
        direction: 'exit',
        ean: row.ean,
        code: row.exitCode,
        description: row.description,
        byEan: lookupMaps.byEan,
        byCode: lookupMaps.byExitCode,
      });

      const product = identification.error ? undefined : identification.product;
      const unitUsed = (row.unitUsed || product?.stockUnit || 'CX').toUpperCase();
      const qtyNum = parseNumberBR(row.originalQty);
      const conv = product
        ? calculateConvertedBoxes(qtyNum, unitUsed, product.stockUnit, product.qtyPerBox)
        : { factor: 0, convertedQty: 0, convertedUnits: 0, error: undefined };

      const isoExitDate = parseDateToISO(row.exitDate);
      const isoExpiryDate = row.expiryDate.trim() ? parseDateToISO(row.expiryDate) : '';
      const pos = normalizePositionCode(row.positionCode);
      const pool: StockPool = row.stockPool || 'normal';

      if (!hasContent) {
        return {
          row,
          originalIndex,
          hasContent: false,
          identification,
          product,
          pool,
          unitUsed,
          convertedQty: 0,
          convertedUnits: 0,
          isoExitDate,
          isoExpiryDate: isoExpiryDate || '',
          pos,
          availableUnitsInPos: 0,
          fefoExpiry: '',
          errors: [] as string[],
          warnings: [] as string[],
        };
      }

      totalNonEmpty += 1;
      const errors: string[] = [];
      const warnings: string[] = [];

      if (!row.exitDate.trim()) {
        errors.push('Data de saída não informada');
      } else if (!isoExitDate) {
        errors.push('Data de saída inválida (use DD/MM/AAAA)');
      }
      if (identification.error) {
        errors.push(identification.error);
      } else if (!product) {
        errors.push('Produto não encontrado no cadastro');
      }
      if (!row.originalQty.trim()) {
        errors.push('Quantidade não informada');
      } else if (!Number.isFinite(qtyNum) || qtyNum <= 0) {
        errors.push('Quantidade inválida (deve ser > 0)');
      } else if (conv.error) {
        errors.push(conv.error);
      }
      if (!row.exitType.trim()) errors.push('Tipo de saída não informado');
      if (row.expiryDate.trim() && !isoExpiryDate) {
        errors.push('Data de vencimento inválida (use DD/MM/AAAA)');
      }

      let availableUnitsInPos = 0;
      let fefoExpiry = '';
      if (product) {
        const candidateLots = pos
          ? lotsByKey.get(`${product.id}_${pos}_${pool}`) ?? []
          : lotsByProductPool.get(`${product.id}_${pool}`) ?? [];
        const lotsWithAvail = candidateLots
          .map((l) => ({
            lot: l,
            avail: Math.max(0, roundUnits(getLotUnits(l) - (cumulativeLotUsed.get(l.id) ?? 0))),
          }))
          .filter((x) => x.avail > 1e-5);

        availableUnitsInPos = roundUnits(lotsWithAvail.reduce((s, x) => s + x.avail, 0));
        fefoExpiry = lotsWithAvail[0]?.lot.expiryDate || candidateLots[0]?.expiryDate || '';

        if (conv.convertedUnits > 0 && errors.length === 0) {
          if (availableUnitsInPos < conv.convertedUnits - 1e-5 && !(isAdmin && bulkNegativeOverride)) {
            errors.push(
              `Estoque insuficiente em "${getStockPoolLabel(pool)}"${pos ? ` no ${formatPalletLabel(pos)}` : ''} (disponível: ${formatBoxesAndUnits(
                availableUnitsInPos,
                product.qtyPerBox,
                product.stockUnit,
                product.entryUnit
              )}, solicitado: ${formatBoxesAndUnits(
                conv.convertedUnits,
                product.qtyPerBox,
                product.stockUnit,
                product.entryUnit
              )})`
            );
          } else {
            let remToDeduct = conv.convertedUnits;
            for (const item of lotsWithAvail) {
              if (remToDeduct <= 1e-5) break;
              const take = roundUnits(Math.min(item.avail, remToDeduct));
              cumulativeLotUsed.set(
                item.lot.id,
                roundUnits((cumulativeLotUsed.get(item.lot.id) ?? 0) + take)
              );
              remToDeduct = roundUnits(remToDeduct - take);
            }
          }
        }
      }

      if (product && errors.length === 0) {
        if (identification.descriptionMismatch) {
          warnings.push(`Descrição do produto divergente do cadastro ("${product.name}")`);
        }
        if (identification.codeDivergesFromProduct) {
          warnings.push('Código de saída divergente do cadastro (identificado pelo EAN)');
        }
      }

      if (errors.length > 0) {
        errorCount += 1;
      } else {
        validCount += 1;
        if (warnings.length > 0) reviewCount += 1;
      }

      return {
        row,
        originalIndex,
        hasContent: true,
        identification,
        product,
        pool,
        unitUsed,
        convertedQty: conv.convertedQty,
        convertedUnits: conv.convertedUnits,
        isoExitDate,
        isoExpiryDate: isoExpiryDate || fefoExpiry,
        pos,
        availableUnitsInPos,
        fefoExpiry,
        errors,
        warnings,
      };
    });

    return { evaluated, validCount, errorCount, reviewCount, totalNonEmpty };
  }, [bulkRows, lookupMaps, lotsByKey, lotsByProductPool, isAdmin, bulkNegativeOverride, getLotUnits]);

  const visibleBulkEvaluated = useMemo(() => {
    if (bulkFilter === 'errors') {
      return bulkEvaluated.evaluated.filter((ev) => ev.hasContent && ev.errors.length > 0);
    }
    if (bulkFilter === 'valid') {
      return bulkEvaluated.evaluated.filter((ev) => ev.hasContent && ev.errors.length === 0);
    }
    if (bulkFilter === 'review') {
      return bulkEvaluated.evaluated.filter((ev) => ev.hasContent && ev.errors.length === 0 && ev.warnings.length > 0);
    }
    return bulkEvaluated.evaluated;
  }, [bulkEvaluated.evaluated, bulkFilter]);

  const detailModalPayload: ErrorDetailPayload | null = useMemo(() => {
    if (!detailRowId) return null;
    const ev = bulkEvaluated.evaluated.find((item) => item.row.tempId === detailRowId);
    if (!ev) return null;
    const r = ev.row;
    return {
      rowNumber: ev.originalIndex + 1,
      title: ev.product?.name || r.description.trim() || r.ean.trim() || r.exitCode.trim() || 'Saída sem identificação',
      status: ev.errors.length > 0 ? 'error' : ev.warnings.length > 0 ? 'review' : 'valid',
      errors: ev.errors,
      warnings: ev.warnings,
      matchedProductSummary: ev.product
        ? `${ev.product.name} (EAN: ${ev.product.ean || '-'} | Cód. Saí: ${ev.product.exitCode || '-'} | Disp. ${ev.pos ? formatPalletLabel(ev.pos) : 'FEFO'}: ${formatBoxesAndUnits(
            ev.availableUnitsInPos,
            ev.product.qtyPerBox,
            ev.product.stockUnit,
            ev.product.entryUnit
          )})`
        : undefined,
      fields: [
        { label: '1. Data de saída', value: r.exitDate },
        { label: '2. Código de saída', value: r.exitCode },
        { label: '3. Descrição (Planilha)', value: r.description },
        { label: '4. Unidade', value: ev.unitUsed || r.unitUsed },
        { label: '5. Quantidade', value: r.originalQty },
        { label: '6. Vencimento', value: r.expiryDate || (ev.fefoExpiry ? formatDateBR(ev.fefoExpiry) : '') },
        { label: '7. Tipo de saída', value: r.exitType },
        { label: 'Retirar do Estoque', value: getStockPoolLabel(ev.pool) },
        { label: '8. Número do Palete', value: formatPalletLabel(r.positionCode) },
        { label: '9. Nota Fiscal', value: r.invoiceNumber },
        { label: '10. Número EAN', value: r.ean },
      ],
    };
  }, [detailRowId, bulkEvaluated.evaluated]);

  const applyMatrixToBulk = (matrix: string[][], startIdx = 0) => {
    if (matrix.length === 0) return;
    const c0 = (matrix[0][0] || '').toLowerCase();
    const c1 = (matrix[0][1] || '').toLowerCase();
    const c2 = (matrix[0][2] || '').toLowerCase();
    const hasHeader =
      (c0.includes('data') || c1.includes('cód') || c1.includes('cod')) &&
      (c2.includes('descri') || c0.includes('data'));
    const dataRows = hasHeader ? matrix.slice(1) : matrix;
    if (dataRows.length === 0) return;

    // Exact 10-column order:
    // 1. Data | 2. Cód. Saída | 3. Descrição | 4. Unidade | 5. Quantidade
    // 6. Data Vencimento | 7. Tipo | 8. Posição Palete | 9. Nota Fiscal | 10. Número EAN
    const defaultType = exitTypes[0]?.name || 'Venda';
    const parsed: BulkExitRow[] = dataRows.map((cols) => {
      const id = `${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
      const exitDate = (cols[0] || '').trim() || formatDateBR(todayISO());
      const exitCode = (cols[1] || '').trim();
      const description = (cols[2] || '').trim().toUpperCase();
      const unitUsed = (cols[3] || '').trim().toUpperCase();
      const originalQty = (cols[4] || '').trim();
      const expiryDate = (cols[5] || '').trim();
      const exitType = (cols[6] || '').trim() || defaultType;
      const positionCode = (cols[7] || '').trim().toUpperCase();
      const invoiceNumber = (cols[8] || '').trim();
      const ean = (cols[9] || '').trim();
      const col10 = (cols[10] || '').trim();
      const col10Lower = col10.toLowerCase();
      let stockPool: StockPool = 'normal';
      let notes = col10;
      if (col10Lower === 'gda' || col10Lower === 'estoque gda' || col10Lower === 'revenda' || col10Lower === 'estoque de revenda') {
        stockPool = 'resale';
        notes = (cols[11] || '').trim();
      } else if (col10Lower === 'impróprios' || col10Lower === 'improprios' || col10Lower === 'estoque de impróprios') {
        stockPool = 'improper';
        notes = (cols[11] || '').trim();
      } else if (col10Lower === 'normal' || col10Lower === 'estoque normal') {
        stockPool = 'normal';
        notes = (cols[11] || '').trim();
      }

      const resolved = resolveMovementProduct({
        direction: 'exit',
        ean,
        code: exitCode,
        description,
        byEan: lookupMaps.byEan,
        byCode: lookupMaps.byExitCode,
      });
      const matched = resolved.error ? undefined : resolved.product;

      return {
        tempId: id,
        clientRequestId: `sai_${id}`,
        exitDate,
        exitCode,
        description: (description || matched?.name || '').toUpperCase(),
        unitUsed: unitUsed || matched?.stockUnit || 'CX',
        originalQty,
        expiryDate,
        exitType,
        stockPool,
        positionCode,
        invoiceNumber,
        ean,
        notes,
      };
    });

    setSaveSummary(null);
    setBulkFilter('all');
    setBulkRows((prev) => [...prev.slice(0, startIdx), ...parsed]);
    notify('success', `${parsed.length} saída(s) colada(s) na ordem padrão de 10 colunas.`);
  };

  const handlePaste = (e: React.ClipboardEvent, rowIdx: number) => {
    const text = e.clipboardData.getData('text/plain');
    if (!text.includes('\t') && !text.includes('\n') && !text.includes(';') && !text.includes('|')) return;
    e.preventDefault();
    const matrix = parseClipboardGrid(text);
    applyMatrixToBulk(matrix, rowIdx);
  };

  const handleCopyBulkGrid = async () => {
    const header = 'Data\tCódigo Saída\tDescrição\tUnidade\tQuantidade\tVencimento\tTipo\tNº Palete\tNota Fiscal\tEAN';
    const lines = bulkEvaluated.evaluated
      .filter((ev) => ev.hasContent)
      .map((ev) =>
        [
          ev.row.exitDate,
          ev.row.exitCode,
          ev.row.description || ev.product?.name || '',
          ev.unitUsed,
          ev.row.originalQty,
          ev.row.expiryDate || formatDateBR(ev.fefoExpiry),
          ev.row.exitType,
          ev.row.positionCode,
          ev.row.invoiceNumber,
          ev.row.ean || ev.product?.ean || '',
        ].join('\t')
      );
    if (lines.length === 0) {
      notify('warning', 'Nenhuma linha preenchida para copiar.');
      return;
    }
    try {
      await navigator.clipboard.writeText([header, ...lines].join('\n'));
      notify('success', `${lines.length} linha(s) copiada(s) para a área de transferência (CTRL + C).`);
    } catch {
      notify('error', 'Não foi possível copiar para a área de transferência.');
    }
  };

  const handleFileImport = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    try {
      const matrix = await parseSpreadsheetFile(file);
      applyMatrixToBulk(matrix, 0);
    } catch {
      notify('error', 'Erro ao ler arquivo Excel/CSV.');
    } finally {
      e.target.value = '';
    }
  };

  const handleSaveBulk = async () => {
    const validEvaluated = bulkEvaluated.evaluated.filter((ev) => ev.hasContent && ev.errors.length === 0);
    if (!bulkLoadNumber.trim()) {
      notify('error', 'Informe o NÚMERO DA CARGA obrigatório para salvar as saídas manuais em massa.');
      return;
    }
    if (bulkEvaluated.totalNonEmpty === 0) {
      notify('warning', 'Preencha ou cole ao menos uma saída.');
      return;
    }
    if (validEvaluated.length === 0) {
      notify('error', 'Nenhum registro válido para salvar. Corrija os erros destacados antes de salvar.');
      return;
    }
    if (bulkNegativeOverride && !bulkNegativeJustification.trim()) {
      notify('error', 'Informe a justificativa administrativa para autorização de saldo negativo.');
      return;
    }

    setSavingBulk(true);
    try {
      const items = validEvaluated.map((ev) => ({
        clientRequestId: ev.row.clientRequestId,
        exitDate: ev.isoExitDate,
        exitCode: ev.row.exitCode.trim(),
        ean: ev.row.ean.trim(),
        unitUsed: ev.unitUsed,
        originalQty: parseNumberBR(ev.row.originalQty),
        expiryDate: ev.isoExpiryDate,
        exitType: ev.row.exitType.trim(),
        stockPool: ev.pool,
        positionCode: ev.pos,
        invoiceNumber: ev.row.invoiceNumber.trim(),
        notes: ev.row.notes.trim(),
        allowNegativeOverride: isAdmin && bulkNegativeOverride,
        negativeJustification: isAdmin && bulkNegativeOverride ? bulkNegativeJustification.trim() : '',
      }));

      const res = await apiFetch<{ count: number }>('/api/exits/batch', {
        method: 'POST',
        body: JSON.stringify({
          loadNumber: bulkLoadNumber.trim(),
          exitModality: 'manual',
          items,
        }),
      });

      const savedIds = new Set(validEvaluated.map((ev) => ev.row.tempId));
      const remainingErrorRows = bulkEvaluated.evaluated
        .filter((ev) => ev.hasContent && !savedIds.has(ev.row.tempId))
        .map((ev) => ev.row);

      if (remainingErrorRows.length > 0) {
        setBulkRows(remainingErrorRows);
        setSaveSummary({ savedCount: res.count, pendingErrorCount: remainingErrorRows.length });
        notify(
          'warning',
          `${res.count} saída(s) válida(s) registrada(s) via FEFO. ${remainingErrorRows.length} registro(s) com erro permanecem na grade para correção.`
        );
      } else {
        setBulkRows([
          makeBulkExitRow(exitTypes[0]?.name),
          makeBulkExitRow(exitTypes[0]?.name),
          makeBulkExitRow(exitTypes[0]?.name),
        ]);
        setBulkNegativeOverride(false);
        setBulkNegativeJustification('');
        setBulkFilter('all');
        setSaveSummary(null);
        notify('success', `${res.count} saída(s) registrada(s) via FEFO com sucesso.`);
      }
      bumpRevision();
    } catch (err) {
      notify('error', err instanceof Error ? err.message : 'Erro ao gravar saídas.');
    } finally {
      setSavingBulk(false);
    }
  };

  const handleReverse = async (reason?: string) => {
    if (!reverseTarget || !reason) return;
    setReversing(true);
    try {
      await apiFetch(`/api/exits/${reverseTarget.id}/reverse`, {
        method: 'POST',
        body: JSON.stringify({ reason }),
      });
      notify('success', 'Saída estornada com sucesso. Lotes e saldo restaurados.');
      setReverseTarget(null);
      bumpRevision();
    } catch (err) {
      notify('error', err instanceof Error ? err.message : 'Erro ao estornar saída.');
    } finally {
      setReversing(false);
    }
  };

  const editProduct = useMemo(
    () => (editTarget ? products.find((p) => p.id === editTarget.productId) : undefined),
    [editTarget, products]
  );

  const editUnitOptions = useMemo(() => {
    const set = new Set<string>();
    if (editTarget?.unitUsed) set.add(editTarget.unitUsed.toUpperCase());
    if (editProduct?.entryUnit) set.add(editProduct.entryUnit.toUpperCase());
    if (editProduct?.stockUnit) set.add(editProduct.stockUnit.toUpperCase());
    for (const u of units) {
      if (u.code) set.add(u.code.toUpperCase());
    }
    return Array.from(set);
  }, [editTarget, editProduct, units]);

  const editPreview = useMemo(() => {
    if (!editTarget) return { factor: 0, convertedQty: 0, convertedUnits: 0 };
    const qtyNum = parseNumberBR(editQty);
    const stockUnit = editProduct?.stockUnit || 'CX';
    const qtyPerBox =
      editProduct?.qtyPerBox ??
      (editTarget.conversionFactor > 1 ? editTarget.conversionFactor : 1);
    return calculateConvertedBoxes(qtyNum, editUnit, stockUnit, qtyPerBox);
  }, [editTarget, editProduct, editQty, editUnit]);

  const openEditModal = (ex: ExitRecord) => {
    setEditTarget(ex);
    setEditQty(String(ex.originalQty));
    setEditUnit((ex.unitUsed || 'CX').toUpperCase());
    setEditReason('');
  };

  const handleSaveEdit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!editTarget) return;
    const qtyNum = parseNumberBR(editQty);
    if (!Number.isFinite(qtyNum) || qtyNum <= 0) {
      notify('error', 'Informe uma quantidade maior que zero.');
      return;
    }
    const normalizedUnit = editUnit.trim().toUpperCase();
    if (!normalizedUnit) {
      notify('error', 'Informe a unidade de medida.');
      return;
    }

    setSavingEdit(true);
    try {
      await apiFetch(`/api/exits/${editTarget.id}`, {
        method: 'PUT',
        body: JSON.stringify({
          mode: 'adjust',
          originalQty: qtyNum,
          unitUsed: normalizedUnit,
          reason: editReason.trim(),
        }),
      });
      notify('success', 'Saída ajustada com sucesso. Lotes FEFO e saldo recalculados.');
      setEditTarget(null);
      bumpRevision();
    } catch (err) {
      notify('error', err instanceof Error ? err.message : 'Erro ao atualizar saída.');
    } finally {
      setSavingEdit(false);
    }
  };

  return (
    <div className="space-y-5">
      {/* Header & 3 Modalities Selector */}
      <div className="bg-white border border-slate-200 rounded-lg p-4 space-y-4">
        <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3">
          <div>
            <h1 className="font-display text-lg font-semibold text-slate-900">
              Saídas de Mercadorias — Processo por Número da Carga (FEFO)
            </h1>
            <p className="text-xs text-slate-500">
              Número da carga opcional na saída direta · Baixa automática dos lotes que vencem primeiro
            </p>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              onClick={() => setTab('history')}
              className={`px-3.5 py-2 text-xs font-semibold rounded-md border transition-colors whitespace-nowrap ${
                tab === 'history'
                  ? 'bg-slate-900 border-slate-900 text-white shadow-sm'
                  : 'bg-white border-slate-300 text-slate-700 hover:bg-slate-50'
              }`}
            >
              Histórico de Saídas ({exits.length})
            </button>
          </div>
        </div>

        {canEdit && (
          <div className="grid grid-cols-1 md:grid-cols-3 gap-3">
            {/* OPÇÃO 1 – IMPORTAR XML PARA CONFERÊNCIA */}
            <button
              type="button"
              onClick={() => setTab('op1_conf')}
              className={`text-left p-3.5 rounded-lg border-2 transition-all ${
                tab === 'op1_conf'
                  ? 'border-indigo-700 bg-indigo-50/70 shadow-sm'
                  : 'border-slate-200 bg-white hover:border-indigo-300 hover:bg-slate-50'
              }`}
            >
              <div className="flex items-center justify-between gap-2">
                <span className="px-2 py-0.5 text-[10px] font-bold uppercase tracking-wider rounded bg-indigo-700 text-white">
                  OPÇÃO 1
                </span>
                <span className="text-[11px] font-mono font-semibold text-indigo-800">Com Conferência Física</span>
              </div>
              <h3 className="font-display text-sm font-bold text-slate-900 mt-2">
                IMPORTAR XML PARA CONFERÊNCIA
              </h3>
              <p className="text-[11px] text-slate-600 mt-1">
                Importa os XMLs e deixa as notas disponíveis em Montagem de Carga. A baixa ocorre após montar e finalizar a conferência por código de barras.
              </p>
            </button>

            {/* OPÇÃO 2 – IMPORTAR XML SEM CONFERÊNCIA */}
            <button
              type="button"
              onClick={() => setTab('op2_xml')}
              className={`text-left p-3.5 rounded-lg border-2 transition-all ${
                tab === 'op2_xml'
                  ? 'border-blue-700 bg-blue-50/70 shadow-sm'
                  : 'border-slate-200 bg-white hover:border-blue-300 hover:bg-slate-50'
              }`}
            >
              <div className="flex items-center justify-between gap-2">
                <span className="px-2 py-0.5 text-[10px] font-bold uppercase tracking-wider rounded bg-blue-700 text-white">
                  OPÇÃO 2
                </span>
                <span className="text-[11px] font-mono font-semibold text-blue-800">Baixa Direta FEFO</span>
              </div>
              <h3 className="font-display text-sm font-bold text-slate-900 mt-2">
                IMPORTAR XML SEM CONFERÊNCIA
              </h3>
              <p className="text-[11px] text-slate-600 mt-1">
                Importa os XMLs e realiza a baixa imediata após confirmar a saída. O número da carga é definido depois, em Montagem de Carga.
              </p>
            </button>

            {/* OPÇÃO 3 – SAÍDA MANUAL */}
            <button
              type="button"
              onClick={() => setTab('op3_manual')}
              className={`text-left p-3.5 rounded-lg border-2 transition-all ${
                tab === 'op3_manual'
                  ? 'border-emerald-700 bg-emerald-50/70 shadow-sm'
                  : 'border-slate-200 bg-white hover:border-emerald-300 hover:bg-slate-50'
              }`}
            >
              <div className="flex items-center justify-between gap-2">
                <span className="px-2 py-0.5 text-[10px] font-bold uppercase tracking-wider rounded bg-emerald-700 text-white">
                  OPÇÃO 3
                </span>
                <span className="text-[11px] font-mono font-semibold text-emerald-800">Sem Arquivo XML</span>
              </div>
              <h3 className="font-display text-sm font-bold text-slate-900 mt-2">
                SAÍDA MANUAL
              </h3>
              <p className="text-[11px] text-slate-600 mt-1">
                Informe o <strong>Número da Carga</strong>, selecione um ou vários produtos por código, descrição ou EAN, revise a lista e finalize a baixa no estoque.
              </p>
            </button>
          </div>
        )}
      </div>

      {/* ==================== OPÇÃO 1: IMPORTAR XML PARA CONFERÊNCIA ==================== */}
      {tab === 'op1_conf' && canEdit && (
        <div className="space-y-4">
          <div className="bg-white border border-slate-200 rounded-lg p-3 flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2">
              <span className="px-2 py-0.5 text-[11px] font-bold rounded bg-indigo-100 text-indigo-900">
                OPÇÃO 1 — SAÍDA COM CONFERÊNCIA PELO NÚMERO DA CARGA
              </span>
            </div>
            <div className="flex flex-wrap items-center gap-2">
              <button
                type="button"
                onClick={() => setOp1SubTab('import')}
                className={`px-3.5 py-1.5 text-xs font-semibold rounded-md border transition-colors ${
                  op1SubTab === 'import'
                    ? 'bg-indigo-700 border-indigo-700 text-white'
                    : 'bg-white border-slate-300 text-slate-700 hover:bg-slate-50'
                }`}
              >
                1. Importar XML(s) para montagem de carga
              </button>
              <button
                type="button"
                onClick={() => setOp1SubTab('workspace')}
                className={`px-3.5 py-1.5 text-xs font-semibold rounded-md border transition-colors ${
                  op1SubTab === 'workspace'
                    ? 'bg-indigo-700 border-indigo-700 text-white'
                    : 'bg-white border-slate-300 text-slate-700 hover:bg-slate-50'
                }`}
              >
                2. Conferência de Saída por Número da Carga (Leitor)
              </button>
            </div>
          </div>

          {op1SubTab === 'import' ? (
            <ExitConferenceImportPanel
              prepareForLoad
              products={products}
              exitTypes={exitTypes}
              categories={[]}
              units={units}
              onProductRegistered={() => bumpRevision()}
              onCreated={() => {
                bumpRevision();

              }}
            />
          ) : (
            <ExitConferenceWorkspace
              onStockCommitted={bumpRevision}
            />
          )}
        </div>
      )}

      {/* ==================== OPÇÃO 2: IMPORTAR XML SEM CONFERÊNCIA ==================== */}
      {tab === 'op2_xml' && canEdit && (
        <XmlImportPanel
          direction="exit"
          products={products}
          movementTypes={exitTypes}
          activeLots={activeLots}
          onConfirmed={bumpRevision}
          onOpenXmlHistory={onOpenXmlHistory}
        />
      )}

      {/* ==================== OPÇÃO 3: SAÍDA MANUAL (SUB-TAB: GRADE EM MASSA EXCEL) ==================== */}
      {tab === 'op3_manual' && canEdit && (
        <div className="bg-white border border-slate-200 rounded-lg p-3 flex flex-wrap items-center justify-between gap-2">
          <span className="px-2 py-0.5 text-[11px] font-bold rounded bg-emerald-100 text-emerald-900">
            OPÇÃO 3 — SAÍDA MANUAL IDENTIFICADA PELO NÚMERO DA CARGA
          </span>
          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              onClick={() => setOp3SubTab('manual_form')}
              className={`px-3.5 py-1.5 text-xs font-semibold rounded-md border transition-colors ${
                op3SubTab === 'manual_form'
                  ? 'bg-emerald-700 border-emerald-700 text-white'
                  : 'bg-white border-slate-300 text-slate-700 hover:bg-slate-50'
              }`}
            >
              Saída Manual por Lista de Produtos
            </button>
            <button
              type="button"
              onClick={() => setOp3SubTab('bulk_excel')}
              className={`px-3.5 py-1.5 text-xs font-semibold rounded-md border transition-colors ${
                op3SubTab === 'bulk_excel'
                  ? 'bg-emerald-700 border-emerald-700 text-white'
                  : 'bg-white border-slate-300 text-slate-700 hover:bg-slate-50'
              }`}
            >
              Grade de Saída Manual em Massa (Excel / CTRL+V)
            </button>
          </div>
        </div>
      )}

      {tab === 'op3_manual' && op3SubTab === 'bulk_excel' && canEdit && (
        <div className="bg-white border border-slate-200 rounded-lg overflow-hidden">
          <div className="px-4 py-3 bg-emerald-50/70 border-b border-emerald-200 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
            <div>
              <label className="block text-xs font-bold text-emerald-950 uppercase tracking-wide">
                NÚMERO DA CARGA (OPCIONAL) (Obrigatório para Grade de Saída Manual)
              </label>
              <p className="text-[11px] text-emerald-800 mt-0.5">
                Identifica todas as saídas manuais lançadas nesta grade.
              </p>
            </div>
            <div className="w-full sm:w-72">
              <input
                type="text"
                required
                value={bulkLoadNumber}
                onChange={(e) => setBulkLoadNumber(e.target.value.toUpperCase())}
                placeholder="Ex: CARGA-1050, ROTA-01..."
                className="w-full px-3 py-2 text-xs font-mono font-bold border border-emerald-400 rounded-md bg-white focus:outline-none focus:ring-2 focus:ring-emerald-600"
              />
            </div>
          </div>
          <div className="p-4 border-b border-slate-200 flex flex-col lg:flex-row lg:items-center justify-between gap-3">
            <div>
              <h2 className="font-display text-sm font-semibold text-slate-900 flex items-center gap-2">
                <ClipboardPaste className="w-4 h-4 text-blue-700" />
                <span>Grade de Saída em Massa (CTRL + V / CTRL + C)</span>
              </h2>
              <p className="text-xs text-slate-500 mt-0.5">
                Ordem exata (10 colunas):{' '}
                <span className="font-mono text-slate-700">
                  Data | Cód. Saída | Descrição | Unid. | Quantidade | Vencimento | Tipo | Nº Palete | Nota Fiscal | EAN
                </span>
              </p>
            </div>

            <div className="flex flex-wrap items-center gap-2">
              <button
                type="button"
                onClick={() => {
                  const firstPool = bulkRows[0]?.stockPool || 'normal';
                  setBulkRows((prev) => prev.map((row) => ({ ...row, stockPool: firstPool })));
                  notify('success', `Estoque "${getStockPoolLabel(firstPool)}" aplicado a todas as linhas.`);
                }}
                className="px-3 py-1.5 text-xs font-medium text-indigo-700 bg-indigo-50 border border-indigo-200 hover:bg-indigo-100 rounded-md whitespace-nowrap"
                title="Replica o estoque selecionado na primeira linha para toda a grade"
              >
                Copiar 1º Estoque
              </button>

              <button
                type="button"
                onClick={handleCopyBulkGrid}
                className="px-3 py-1.5 text-xs font-medium text-slate-700 bg-white border border-slate-300 hover:bg-slate-50 rounded-md flex items-center gap-1.5 whitespace-nowrap"
              >
                <Copy className="w-3.5 h-3.5" />
                <span>Copiar Dados (CTRL+C)</span>
              </button>

              <label className="px-3 py-1.5 text-xs font-medium text-slate-700 bg-white border border-slate-300 hover:bg-slate-50 rounded-md flex items-center gap-1.5 cursor-pointer whitespace-nowrap">
                <Upload className="w-3.5 h-3.5" />
                <span>Importar Excel / CSV</span>
                <input type="file" accept=".xlsx,.xls,.csv" onChange={handleFileImport} className="hidden" />
              </label>

              <button
                type="button"
                onClick={() => setBulkRows((prev) => [...prev, makeBulkExitRow(exitTypes[0]?.name)])}
                className="px-3 py-1.5 text-xs font-medium text-slate-700 bg-white border border-slate-300 hover:bg-slate-50 rounded-md flex items-center gap-1.5 whitespace-nowrap"
              >
                <Plus className="w-3.5 h-3.5" />
                <span>Adicionar Linha</span>
              </button>

              <button
                type="button"
                onClick={() => {
                  setBulkRows([
                    makeBulkExitRow(exitTypes[0]?.name),
                    makeBulkExitRow(exitTypes[0]?.name),
                    makeBulkExitRow(exitTypes[0]?.name),
                  ]);
                  setBulkFilter('all');
                  setSaveSummary(null);
                }}
                className="px-3 py-1.5 text-xs font-medium text-slate-600 hover:text-slate-900 whitespace-nowrap"
              >
                Limpar
              </button>
            </div>
          </div>

          <BulkFilterBar
            filter={bulkFilter}
            onChangeFilter={setBulkFilter}
            totalCount={bulkEvaluated.totalNonEmpty}
            validCount={bulkEvaluated.validCount}
            errorCount={bulkEvaluated.errorCount}
            reviewCount={bulkEvaluated.reviewCount}
            saveSummary={saveSummary}
            onDismissSummary={() => setSaveSummary(null)}
          />

          <div className="overflow-x-auto">
            <table className="w-full text-xs border-collapse">
              <thead className="bg-slate-50 border-b border-slate-200 text-slate-600">
                <tr>
                  <th className="py-2 px-2 text-center font-semibold w-9">#</th>
                  <th className="py-2 px-2 text-left font-semibold w-28">1. Data *</th>
                  <th className="py-2 px-2 text-left font-semibold min-w-[105px]">2. Cód. Saída</th>
                  <th className="py-2 px-2 text-left font-semibold min-w-[170px]">3. Descrição (Planilha)</th>
                  <th className="py-2 px-2 text-left font-semibold w-20">4. Unid.</th>
                  <th className="py-2 px-2 text-right font-semibold w-24">5. Qtd. *</th>
                  <th className="py-2 px-2 text-left font-semibold w-28">6. Venc. FEFO</th>
                  <th className="py-2 px-2 text-left font-semibold min-w-[125px]">7. Tipo *</th>
                  <th className="py-2 px-2 text-left font-semibold min-w-[160px]">Retirar do Estoque *</th>
                  <th className="py-2 px-2 text-left font-semibold w-24">8. Nº Palete</th>
                  <th className="py-2 px-2 text-left font-semibold w-24">9. NF</th>
                  <th className="py-2 px-2 text-left font-semibold min-w-[130px]">10. EAN</th>
                  <th className="py-2 px-2 text-left font-semibold min-w-[200px]">Produto / Saldo Disp.</th>
                  <th className="py-2 px-2 text-left font-semibold min-w-[215px]">Validação</th>
                  <th className="py-2 px-2 w-9"></th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-200">
                {visibleBulkEvaluated.length === 0 ? (
                  <tr>
                    <td colSpan={15} className="py-10 text-center text-slate-500">
                      {bulkFilter === 'errors' ? (
                        <div className="space-y-2">
                          <p className="font-medium text-emerald-700">
                            Nenhum registro com erro pendente no momento.
                          </p>
                          <button
                            type="button"
                            onClick={() => setBulkFilter('all')}
                            className="px-3 py-1 text-xs font-medium text-slate-700 bg-white border border-slate-300 rounded hover:bg-slate-50"
                          >
                            Visualizar todos os registros ({bulkEvaluated.totalNonEmpty})
                          </button>
                        </div>
                      ) : (
                        'Nenhum registro corresponde ao filtro selecionado.'
                      )}
                    </td>
                  </tr>
                ) : (
                  visibleBulkEvaluated.map((ev) => {
                    const r = ev.row;
                    const rowTone = !ev.hasContent
                      ? 'hover:bg-slate-50'
                      : ev.errors.length > 0
                      ? 'bg-red-50/60'
                      : ev.warnings.length > 0
                      ? 'bg-amber-50/50'
                      : 'bg-emerald-50/25 hover:bg-emerald-50/40';

                    const updateField = (field: keyof BulkExitRow, value: string) => {
                      setBulkRows((prev) =>
                        prev.map((item) => (item.tempId === r.tempId ? { ...item, [field]: value } : item))
                      );
                    };

                    return (
                      <tr
                        key={r.tempId}
                        onPaste={(e) => handlePaste(e, ev.originalIndex)}
                        className={rowTone}
                      >
                        <td className="p-1.5 text-center font-mono text-slate-500">{ev.originalIndex + 1}</td>
                        <td className="p-1">
                          <input
                            value={r.exitDate}
                            onChange={(e) => updateField('exitDate', e.target.value)}
                            placeholder="DD/MM/AAAA"
                            className="w-full px-2 py-1.5 font-mono border border-slate-200 rounded bg-white focus:border-blue-600 focus:outline-none"
                          />
                        </td>
                        <td className="p-1">
                          <input
                            value={r.exitCode}
                            onChange={(e) => updateField('exitCode', e.target.value)}
                            placeholder="Cole (CTRL+V)"
                            className="w-full px-2 py-1.5 font-mono border border-slate-200 rounded bg-white focus:border-blue-600 focus:outline-none"
                          />
                        </td>
                        <td className="p-1">
                          <input
                            value={r.description}
                            onChange={(e) => updateField('description', e.target.value.toUpperCase())}
                            placeholder={ev.product?.name || 'Descrição'}
                            className="w-full px-2 py-1.5 border border-slate-200 rounded bg-white focus:border-blue-600 focus:outline-none"
                          />
                        </td>
                        <td className="p-1">
                          <input
                            value={r.unitUsed}
                            onChange={(e) => updateField('unitUsed', e.target.value.toUpperCase())}
                            className="w-full px-2 py-1.5 font-mono border border-slate-200 rounded bg-white focus:border-blue-600 focus:outline-none"
                          />
                        </td>
                        <td className="p-1">
                          <input
                            value={r.originalQty}
                            onChange={(e) => updateField('originalQty', e.target.value)}
                            className="w-full px-2 py-1.5 font-mono text-right border border-slate-200 rounded bg-white focus:border-blue-600 focus:outline-none"
                          />
                        </td>
                        <td className="p-1">
                          <input
                            value={r.expiryDate}
                            onChange={(e) => updateField('expiryDate', e.target.value)}
                            placeholder={ev.fefoExpiry ? formatDateBR(ev.fefoExpiry) : 'FEFO auto'}
                            className="w-full px-2 py-1.5 font-mono border border-slate-200 rounded bg-white focus:border-blue-600 focus:outline-none"
                          />
                        </td>
                        <td className="p-1">
                          <select
                            value={r.exitType}
                            onChange={(e) => updateField('exitType', e.target.value)}
                            className="w-full px-2 py-1.5 border border-slate-200 rounded bg-white focus:border-blue-600 focus:outline-none"
                          >
                            {exitTypes.map((t) => (
                              <option key={t.id} value={t.name}>
                                {t.name}
                              </option>
                            ))}
                            {!exitTypes.some((t) => t.name.toLowerCase() === r.exitType.toLowerCase()) &&
                              r.exitType && <option value={r.exitType}>{r.exitType}</option>}
                          </select>
                        </td>
                        <td className="p-1">
                          <select
                            value={r.stockPool}
                            onChange={(e) => updateField('stockPool', e.target.value)}
                            className={`w-full min-w-[145px] px-2 py-1.5 border rounded bg-white focus:border-blue-600 focus:outline-none font-medium ${
                              r.stockPool === 'resale'
                                ? 'border-indigo-300 text-indigo-800 bg-indigo-50/40'
                                : r.stockPool === 'improper'
                                ? 'border-amber-300 text-amber-800 bg-amber-50/40'
                                : 'border-slate-200 text-slate-800'
                            }`}
                          >
                            <option value="normal">Estoque Normal</option>
                            <option value="resale">Estoque GDA</option>
                            <option value="improper">Estoque de Impróprios</option>
                          </select>
                        </td>
                        <td className="p-1">
                          <input
                            value={r.positionCode}
                            onChange={(e) => updateField('positionCode', e.target.value.toUpperCase())}
                            placeholder="Ex: 1, 10"
                            className="w-full px-2 py-1.5 font-mono border border-slate-200 rounded bg-white focus:border-blue-600 focus:outline-none"
                          />
                        </td>
                        <td className="p-1">
                          <input
                            value={r.invoiceNumber}
                            onChange={(e) => updateField('invoiceNumber', e.target.value)}
                            className="w-full px-2 py-1.5 font-mono border border-slate-200 rounded bg-white focus:border-blue-600 focus:outline-none"
                          />
                        </td>
                        <td className="p-1">
                          <input
                            value={r.ean}
                            onChange={(e) => updateField('ean', e.target.value)}
                            placeholder="EAN prioritário"
                            className="w-full px-2 py-1.5 font-mono border border-slate-200 rounded bg-white focus:border-blue-600 focus:outline-none"
                          />
                        </td>
                        <td className="p-1.5">
                          {ev.product ? (
                            <div className="space-y-0.5 max-w-[220px]">
                              <div className="font-medium text-slate-900 truncate" title={ev.product.name}>
                                {ev.product.name}
                              </div>
                              <div className="font-mono text-[11px] text-slate-600">
                                {`Disp. ${ev.pos ? formatPalletLabel(ev.pos) : 'FEFO'} (${getStockPoolShortLabel(ev.pool)}): ${formatBoxesAndUnits(
                                  ev.availableUnitsInPos,
                                  ev.product.qtyPerBox,
                                  ev.product.stockUnit,
                                  ev.product.entryUnit,
                                  false
                                )}`}
                              </div>
                            </div>
                          ) : (
                            <span className="text-slate-400">-</span>
                          )}
                        </td>
                        <td className="p-1.5">
                          {!ev.hasContent ? (
                            <span className="text-slate-400">Vazia</span>
                          ) : ev.errors.length > 0 ? (
                            <div className="space-y-1">
                              <span className="text-red-700 font-medium flex items-start gap-1">
                                <AlertTriangle className="w-3.5 h-3.5 shrink-0 mt-0.5" />
                                <span>{ev.errors.join('; ')}</span>
                              </span>
                              <button
                                type="button"
                                onClick={() => setDetailRowId(r.tempId)}
                                className="inline-flex items-center gap-1 px-1.5 py-0.5 text-[11px] font-medium text-red-800 bg-red-100 hover:bg-red-200 rounded"
                              >
                                <Eye className="w-3 h-3" />
                                <span>Ver detalhes</span>
                              </button>
                            </div>
                          ) : (
                            <div className="space-y-1">
                              <span className="text-emerald-700 font-medium flex items-center gap-1">
                                <CheckCircle2 className="w-3.5 h-3.5 shrink-0" />
                                <span>
                                  Válida (
                                  {ev.product
                                    ? formatBoxesAndUnits(
                                        ev.convertedUnits,
                                        ev.product.qtyPerBox,
                                        ev.product.stockUnit,
                                        ev.product.entryUnit,
                                        false
                                      )
                                    : `${formatQty(ev.convertedQty)} CX`}{' '}
                                  · {ev.identification.identifiedBy === 'ean' ? 'via EAN' : 'via Código'})
                                </span>
                              </span>
                              {ev.warnings.length > 0 && (
                                <button
                                  type="button"
                                  onClick={() => setDetailRowId(r.tempId)}
                                  className="text-left text-amber-800 bg-amber-100 hover:bg-amber-200 px-1.5 py-0.5 rounded text-[11px] font-medium block"
                                >
                                  {ev.warnings.join(' · ')}
                                </button>
                              )}
                            </div>
                          )}
                        </td>
                        <td className="p-1 text-center">
                          <button
                            type="button"
                            onClick={() =>
                              setBulkRows((prev) =>
                                prev.length > 1 ? prev.filter((item) => item.tempId !== r.tempId) : [makeBulkExitRow()]
                              )
                            }
                            className="p-1 text-slate-400 hover:text-red-600 rounded"
                          >
                            <Trash2 className="w-3.5 h-3.5" />
                          </button>
                        </td>
                      </tr>
                    );
                  })
                )}
              </tbody>
            </table>
          </div>

          {isAdmin && (
            <div className="px-4 py-3 bg-amber-50/70 border-t border-amber-200 flex flex-col sm:flex-row sm:items-center gap-3">
              <label className="flex items-center gap-2 text-xs font-medium text-amber-900 cursor-pointer shrink-0">
                <input
                  type="checkbox"
                  checked={bulkNegativeOverride}
                  onChange={(e) => setBulkNegativeOverride(e.target.checked)}
                  className="rounded border-amber-400"
                />
                <span>Autorização administrativa para saldo negativo (ocorrência auditada)</span>
              </label>
              {bulkNegativeOverride && (
                <input
                  value={bulkNegativeJustification}
                  onChange={(e) => setBulkNegativeJustification(e.target.value)}
                  placeholder="Justificativa obrigatória da autorização..."
                  className="flex-1 px-3 py-1.5 text-xs border border-amber-300 rounded bg-white"
                />
              )}
            </div>
          )}

          <div className="p-4 bg-slate-50 border-t border-slate-200 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
            <div className="flex flex-wrap items-center gap-4 text-xs">
              <span className="text-slate-600">
                Total de registros: <strong className="font-mono">{bulkEvaluated.totalNonEmpty}</strong>
              </span>
              <span className="text-emerald-700">
                Válidos: <strong className="font-mono">{bulkEvaluated.validCount}</strong>
              </span>
              <span className={bulkEvaluated.errorCount > 0 ? 'text-red-700' : 'text-slate-500'}>
                Com erro: <strong className="font-mono">{bulkEvaluated.errorCount}</strong>
              </span>
              {bulkEvaluated.errorCount > 0 && bulkEvaluated.validCount > 0 && (
                <span className="text-amber-700 font-medium">
                  Somente os válidos serão salvos; erros continuarão na grade.
                </span>
              )}
            </div>

            <button
              type="button"
              onClick={handleSaveBulk}
              disabled={savingBulk || bulkEvaluated.validCount === 0}
              className="px-5 py-2.5 text-xs font-semibold text-white bg-blue-700 hover:bg-blue-800 rounded-md flex items-center gap-2 disabled:opacity-50"
            >
              <Save className="w-4 h-4" />
              <span>
                {savingBulk
                  ? 'Registrando Saídas...'
                  : bulkEvaluated.errorCount > 0
                  ? `Salvar Registros Válidos (${bulkEvaluated.validCount})`
                  : `SALVAR TODAS AS SAÍDAS (${bulkEvaluated.validCount})`}
              </span>
            </button>
          </div>

          <ErrorDetailsModal detail={detailModalPayload} onClose={() => setDetailRowId(null)} />
        </div>
      )}

      {/* OPÇÃO 3: SAÍDA MANUAL FORM & MULTI-ITEM STAGING LIST */}
      {tab === 'op3_manual' && op3SubTab === 'manual_form' && canEdit && (
        <div className="bg-white border border-slate-200 rounded-lg p-6 space-y-5">
          <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 pb-3 border-b border-slate-200">
            <div>
              <h2 className="font-display text-base font-semibold text-slate-900">
                OPÇÃO 3 — Saída Manual por Número da Carga (Sem Arquivo XML)
              </h2>
              <p className="text-xs text-slate-500">
                Número da Carga opcional; adicione um ou vários produtos (busca por código, descrição ou EAN), revise a lista e finalize a saída.
              </p>
            </div>
          </div>

          <form onSubmit={handleSaveSingle} className="grid grid-cols-1 md:grid-cols-3 gap-4">
            <div className="space-y-1">
              <label className="block text-xs font-bold text-emerald-900 uppercase">
                NÚMERO DA CARGA (OPCIONAL)
              </label>
              <input
                type="text"
                value={manualLoadNumber}
                onChange={(e) => setManualLoadNumber(e.target.value.toUpperCase())}
                placeholder="Ex: CARGA-1050, ROTA-01..."
                className="w-full px-3 py-2 text-sm font-mono font-bold border-2 border-emerald-500 rounded-md bg-emerald-50/30 focus:bg-white focus:outline-none focus:ring-2 focus:ring-emerald-600"
              />
            </div>

            <div className="space-y-1">
              <label className="block text-xs font-medium text-slate-700">Data da saída *</label>
              <input
                type="date"
                required
                value={single.exitDate}
                onChange={(e) => setSingle({ ...single, exitDate: e.target.value })}
                className="w-full px-3 py-2 text-sm font-mono border border-slate-300 rounded-md"
              />
            </div>

            <div className="space-y-1">
              <label className="block text-xs font-medium text-slate-700">
                Buscar produto por Descrição, Código ou EAN
              </label>
              <div className="relative">
                <input
                  type="text"
                  value={manualProductSearch}
                  onChange={(e) => setManualProductSearch(e.target.value)}
                  placeholder="Digite nome, código ou EAN para selecionar..."
                  className="w-full px-3 py-2 text-sm border border-blue-300 rounded-md bg-blue-50/20 focus:bg-white"
                />
                {manualFilteredProducts.length > 0 && (
                  <div className="absolute z-20 left-0 right-0 mt-1 max-h-56 overflow-y-auto bg-white border border-slate-300 rounded-md shadow-lg divide-y divide-slate-100">
                    {manualFilteredProducts.map((p) => (
                      <button
                        key={p.id}
                        type="button"
                        onClick={() => {
                          setSingle({
                            ...single,
                            ean: p.ean || '',
                            exitCode: p.exitCode || p.entryCode || '',
                            unitUsed: p.stockUnit || 'CX',
                          });
                          setManualProductSearch('');
                        }}
                        className="w-full text-left px-3 py-2 hover:bg-blue-50 text-xs flex items-center justify-between gap-2"
                      >
                        <div className="min-w-0">
                          <div className="font-semibold text-slate-900 truncate">{p.name}</div>
                          <div className="font-mono text-[11px] text-slate-500">
                            Cód.Saí: {p.exitCode || '-'} · Cód.Ent: {p.entryCode || '-'} · EAN: {p.ean || '-'}
                          </div>
                        </div>
                        <span className="font-mono text-[11px] font-semibold text-blue-700 shrink-0">
                          {formatQty(p.currentBalance)} {p.stockUnit}
                        </span>
                      </button>
                    ))}
                  </div>
                )}
              </div>
            </div>

            <div className="space-y-1">
              <label className="block text-xs font-medium text-slate-700">EAN (prioritário)</label>
              <input
                list="exit-eans-list"
                value={single.ean}
                onChange={(e) =>
                  setSingle({
                    ...single,
                    ean: e.target.value,
                  })
                }
                placeholder="Digite ou bipe o EAN"
                className="w-full px-3 py-2 text-sm font-mono border border-slate-300 rounded-md"
              />
              <datalist id="exit-eans-list">
                {products
                  .filter((p) => p.ean)
                  .map((p) => (
                    <option key={p.id} value={p.ean}>
                      {p.name}
                    </option>
                  ))}
              </datalist>
            </div>

            <div className="space-y-1">
              <label className="block text-xs font-medium text-slate-700">Código de saída</label>
              <input
                list="exit-codes-list"
                value={single.exitCode}
                onChange={(e) =>
                  setSingle({
                    ...single,
                    exitCode: e.target.value,
                  })
                }
                placeholder="Opcional se informar EAN"
                className="w-full px-3 py-2 text-sm font-mono border border-slate-300 rounded-md"
              />
              <datalist id="exit-codes-list">
                {products
                  .filter((p) => p.exitCode)
                  .map((p) => (
                    <option key={p.id} value={p.exitCode}>
                      {p.name}
                    </option>
                  ))}
              </datalist>
            </div>

            <div className="space-y-1">
              <label className="block text-xs font-medium text-slate-700">Produto (identificação automática)</label>
              <input
                readOnly
                value={
                  singleIdentification.error
                    ? singleIdentification.error
                    : singleProduct
                    ? `${singleProduct.name} (${singleIdentification.identifiedBy === 'ean' ? 'via EAN' : 'via Código'})`
                    : 'Não localizado'
                }
                className={`w-full px-3 py-2 text-sm border rounded-md bg-slate-50 ${
                  singleIdentification.error
                    ? 'border-red-300 text-red-700 font-medium'
                    : singleProduct
                    ? 'border-emerald-300 text-slate-900 font-medium'
                    : 'border-slate-200 text-slate-400'
                }`}
              />
            </div>

            <div className="space-y-1">
              <label className="block text-xs font-medium text-slate-700">Tipo de saída (motivo) *</label>
              <select
                value={single.exitType}
                onChange={(e) => setSingle({ ...single, exitType: e.target.value })}
                className="w-full px-3 py-2 text-sm border border-slate-300 rounded-md bg-white"
              >
                {exitTypes.map((t) => (
                  <option key={t.id} value={t.name}>
                    {t.name}
                  </option>
                ))}
              </select>
            </div>

            <div className="space-y-1">
              <label className="block text-xs font-medium text-slate-700">RETIRAR DO ESTOQUE *</label>
              <select
                required
                value={single.stockPool}
                onChange={(e) => setSingle({ ...single, stockPool: e.target.value as StockPool })}
                className={`w-full px-3 py-2 text-sm border rounded-md font-medium ${
                  single.stockPool === 'resale'
                    ? 'border-indigo-300 bg-indigo-50 text-indigo-800'
                    : single.stockPool === 'improper'
                    ? 'border-amber-300 bg-amber-50 text-amber-800'
                    : 'border-slate-300 bg-white text-slate-800'
                }`}
              >
                <option value="normal">Estoque Normal</option>
                <option value="resale">Estoque GDA</option>
                <option value="improper">Estoque de Impróprios</option>
              </select>
            </div>

            <div className="space-y-1">
              <label className="block text-xs font-medium text-slate-700">
                Número do Palete (opcional)
              </label>
              <input
                value={single.positionCode}
                onChange={(e) => setSingle({ ...single, positionCode: e.target.value.toUpperCase() })}
                placeholder="Ex: 1, 10, 25 (opcional)"
                className="w-full px-3 py-2 text-sm font-mono border border-slate-300 rounded-md"
              />
              {singleProduct && (
                <p className="text-[11px] text-slate-500 font-mono">
                  Disp. {singlePos ? formatPalletLabel(singlePos) : 'FEFO auto'} ({getStockPoolShortLabel(singlePool)}):{' '}
                  <strong>
                    {formatBoxesAndUnits(
                      singleAvailableUnitsInPos,
                      singleProduct.qtyPerBox,
                      singleProduct.stockUnit,
                      singleProduct.entryUnit
                    )}
                  </strong>
                </p>
              )}
            </div>

            <div className="space-y-1">
              <label className="block text-xs font-medium text-slate-700">Unidade de saída *</label>
              <input
                list="single-exit-units"
                required
                value={single.unitUsed}
                onChange={(e) => setSingle({ ...single, unitUsed: e.target.value.toUpperCase() })}
                placeholder="CX ou UN"
                className="w-full px-3 py-2 text-sm font-mono border border-slate-300 rounded-md"
              />
              <datalist id="single-exit-units">
                <option value={singleProduct?.stockUnit || 'CX'} />
                {singleProduct?.entryUnit && singleProduct.entryUnit !== singleProduct.stockUnit && (
                  <option value={singleProduct.entryUnit} />
                )}
                {units.map((u) => (
                  <option key={u.id} value={u.code} />
                ))}
              </datalist>
            </div>

            <div className="space-y-1">
              <label className="block text-xs font-medium text-slate-700">Quantidade retirada *</label>
              <input
                required
                type="number"
                step="any"
                min="0.0001"
                value={single.originalQty}
                onChange={(e) => setSingle({ ...single, originalQty: e.target.value })}
                className="w-full px-3 py-2 text-sm font-mono border border-slate-300 rounded-md"
              />
              {singleProduct && singleConv.convertedUnits > 0 && (
                <p className="text-[11px] text-blue-700 font-mono">
                  Equivale:{' '}
                  <strong>
                    {formatBoxesAndUnits(
                      singleConv.convertedUnits,
                      singleProduct.qtyPerBox,
                      singleProduct.stockUnit,
                      singleProduct.entryUnit
                    )}
                  </strong>
                </p>
              )}
            </div>

            <div className="space-y-1">
              <label className="block text-xs font-medium text-slate-700">Vencimento (FEFO automático se vazio)</label>
              <input
                type="date"
                value={single.expiryDate}
                onChange={(e) => setSingle({ ...single, expiryDate: e.target.value })}
                className="w-full px-3 py-2 text-sm font-mono border border-slate-300 rounded-md"
              />
            </div>

            <div className="space-y-1">
              <label className="block text-xs font-medium text-slate-700">Nota Fiscal</label>
              <input
                value={single.invoiceNumber}
                onChange={(e) => setSingle({ ...single, invoiceNumber: e.target.value })}
                className="w-full px-3 py-2 text-sm font-mono border border-slate-300 rounded-md"
              />
            </div>

            <div className="md:col-span-2 space-y-1">
              <label className="block text-xs font-medium text-slate-700">Observações</label>
              <input
                value={single.notes}
                onChange={(e) => setSingle({ ...single, notes: e.target.value })}
                className="w-full px-3 py-2 text-sm border border-slate-300 rounded-md"
              />
            </div>

            {singleProduct && (
              <div className="md:col-span-3 p-3.5 bg-blue-50/50 border border-blue-200 rounded-md space-y-2">
                <p className="text-xs font-semibold text-blue-900">
                  Saldos disponíveis do produto — clique para escolher de qual estoque retirar:
                </p>
                <div className="flex flex-wrap gap-2">
                  {(
                    [
                      {
                        pool: 'normal' as StockPool,
                        label: 'Estoque Normal',
                        units:
                          singleProduct.currentBalanceUnits ??
                          unitsFromBoxes(singleProduct.currentBalance, singleProduct.qtyPerBox),
                      },
                      {
                        pool: 'resale' as StockPool,
                        label: 'Estoque GDA',
                        units:
                          singleProduct.resaleBalanceUnits ??
                          unitsFromBoxes(singleProduct.resaleBalance ?? 0, singleProduct.qtyPerBox),
                      },
                      {
                        pool: 'improper' as StockPool,
                        label: 'Estoque de Impróprios',
                        units:
                          singleProduct.improperBalanceUnits ??
                          unitsFromBoxes(singleProduct.improperBalance, singleProduct.qtyPerBox),
                      },
                    ] as const
                  ).map((item) => (
                    <button
                      key={item.pool}
                      type="button"
                      onClick={() => setSingle({ ...single, stockPool: item.pool })}
                      className={`px-3 py-1.5 text-xs font-medium border rounded transition-colors ${
                        single.stockPool === item.pool
                          ? item.pool === 'resale'
                            ? 'bg-indigo-700 text-white border-indigo-700'
                            : item.pool === 'improper'
                            ? 'bg-amber-600 text-white border-amber-600'
                            : 'bg-blue-700 text-white border-blue-700'
                          : 'bg-white text-slate-700 border-slate-300 hover:border-blue-600'
                      }`}
                    >
                      {item.label}:{' '}
                      <strong className="font-mono">
                        {formatBoxesAndUnits(
                          item.units,
                          singleProduct.qtyPerBox,
                          singleProduct.stockUnit,
                          singleProduct.entryUnit
                        )}
                      </strong>
                    </button>
                  ))}
                </div>
              </div>
            )}

            {/* Suggested FEFO pallets for selected product & stockPool */}
            {singleProduct && singleSuggestedPositions.length > 0 && (
              <div className="md:col-span-3 p-3.5 bg-slate-50 border border-slate-200 rounded-md space-y-2">
                <p className="text-xs font-semibold text-slate-700">
                  Sugestão FEFO — Paletes com saldo disponível ({getStockPoolLabel(singlePool)}):
                </p>
                <div className="flex flex-wrap gap-2">
                  {singleSuggestedPositions.map((sp) => (
                    <button
                      key={sp.positionCode || '__EMPTY__'}
                      type="button"
                      onClick={() =>
                        setSingle({
                          ...single,
                          positionCode: sp.positionCode,
                          expiryDate: sp.earliestExpiry || '',
                        })
                      }
                      className={`px-3 py-1.5 text-xs font-mono border rounded transition-colors ${
                        singlePos === sp.positionCode
                          ? 'bg-blue-700 text-white border-blue-700'
                          : 'bg-white text-slate-700 border-slate-300 hover:border-blue-600'
                      }`}
                    >
                      {sp.positionCode ? formatPalletLabel(sp.positionCode) : 'Sem palete'} ·{' '}
                      {formatBoxesAndUnits(
                        sp.units,
                        singleProduct.qtyPerBox,
                        singleProduct.stockUnit,
                        singleProduct.entryUnit,
                        false
                      )}{' '}
                      · Venc: {formatDateBR(sp.earliestExpiry)}
                    </button>
                  ))}
                </div>
              </div>
            )}

            {isAdmin && (
              <div className="md:col-span-3 p-3.5 bg-amber-50 border border-amber-200 rounded-md space-y-2">
                <label className="flex items-center gap-2 text-xs font-medium text-amber-900 cursor-pointer">
                  <input
                    type="checkbox"
                    checked={single.allowNegativeOverride}
                    onChange={(e) => setSingle({ ...single, allowNegativeOverride: e.target.checked })}
                  />
                  <span>Autorizar saída com saldo negativo (somente Administrador)</span>
                </label>
                {single.allowNegativeOverride && (
                  <input
                    required
                    value={single.negativeJustification}
                    onChange={(e) => setSingle({ ...single, negativeJustification: e.target.value })}
                    placeholder="Informe a justificativa administrativa obrigatória..."
                    className="w-full px-3 py-1.5 text-xs border border-amber-300 rounded bg-white"
                  />
                )}
              </div>
            )}

            {/* Staged Products Review List before Finalizing Manual Exit */}
            {manualStagedItems.length > 0 && (
              <div className="md:col-span-3 border border-emerald-300 rounded-lg overflow-hidden bg-emerald-50/20">
                <div className="px-4 py-2.5 bg-emerald-100/80 border-b border-emerald-200 flex items-center justify-between">
                  <span className="text-xs font-bold text-emerald-950">
                    LISTA DE PRODUTOS PARA REVISÃO DA CARGA Nº {manualLoadNumber || '(SEM CARGA)'} ({manualStagedItems.length} item(ns))
                  </span>
                  <button
                    type="button"
                    onClick={() => setManualStagedItems([])}
                    className="text-[11px] font-semibold text-red-700 hover:underline"
                  >
                    Limpar Lista
                  </button>
                </div>
                <div className="overflow-x-auto">
                  <table className="w-full text-xs">
                    <thead className="bg-white border-b border-emerald-200 text-slate-600">
                      <tr>
                        <th className="py-2 px-3 text-left font-semibold">#</th>
                        <th className="py-2 px-3 text-left font-semibold">Código</th>
                        <th className="py-2 px-3 text-left font-semibold">EAN</th>
                        <th className="py-2 px-3 text-left font-semibold">Produto</th>
                        <th className="py-2 px-3 text-left font-semibold">Estoque</th>
                        <th className="py-2 px-3 text-left font-semibold">Nº Palete</th>
                        <th className="py-2 px-3 text-right font-semibold">Qtd. Retirada</th>
                        <th className="py-2 px-3 text-right font-semibold">Equiv. FEFO</th>
                        <th className="py-2 px-3 text-center font-semibold">Ação</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-emerald-100 bg-white">
                      {manualStagedItems.map((it, idx) => (
                        <tr key={it.stagedId}>
                          <td className="py-2 px-3 font-mono text-slate-500">{idx + 1}</td>
                          <td className="py-2 px-3 font-mono">{it.exitCode || '-'}</td>
                          <td className="py-2 px-3 font-mono text-slate-600">{it.ean || '-'}</td>
                          <td className="py-2 px-3 font-medium text-slate-900">{it.productName}</td>
                          <td className="py-2 px-3">{getStockPoolShortLabel(it.stockPool)}</td>
                          <td className="py-2 px-3 font-mono">{formatPalletLabel(it.positionCode)}</td>
                          <td className="py-2 px-3 text-right font-mono font-semibold">
                            {formatQty(it.originalQty)} {it.unitUsed}
                          </td>
                          <td className="py-2 px-3 text-right font-mono text-blue-700">
                            {formatBoxesAndUnits(it.convertedUnits, it.qtyPerBox, it.stockUnit, it.entryUnit, false)}
                          </td>
                          <td className="py-2 px-3 text-center">
                            <button
                              type="button"
                              onClick={() =>
                                setManualStagedItems((prev) => prev.filter((x) => x.stagedId !== it.stagedId))
                              }
                              className="p-1 text-red-600 hover:bg-red-50 rounded"
                              title="Remover item da lista"
                            >
                              <Trash2 className="w-3.5 h-3.5" />
                            </button>
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </div>
            )}

            <div className="md:col-span-3 flex flex-wrap items-center justify-between gap-3 pt-2 border-t border-slate-200">
              <button
                type="button"
                onClick={handleAddProductToManualList}
                className="px-4 py-2 text-xs font-semibold text-emerald-800 bg-emerald-50 border border-emerald-300 hover:bg-emerald-100 rounded-md flex items-center gap-1.5"
              >
                <Plus className="w-4 h-4" />
                <span>Adicionar Produto à Lista de Revisão da Carga</span>
              </button>

              <button
                type="submit"
                disabled={savingSingle}
                className="px-5 py-2.5 text-sm font-semibold text-white bg-blue-700 hover:bg-blue-800 rounded-md flex items-center gap-2 disabled:opacity-60"
              >
                <Save className="w-4 h-4" />
                <span>
                  {savingSingle
                    ? 'Registrando Saída Manual...'
                    : manualStagedItems.length > 0
                    ? `Finalizar Saída Manual da Carga (${manualStagedItems.length} item(ns))`
                    : 'Confirmar e Finalizar Saída Manual FEFO'}
                </span>
              </button>
            </div>
          </form>
        </div>
      )}

      {/* TAB 3: EXITS HISTORY */}
      {tab === 'history' && (
        <div className="bg-white border border-slate-200 rounded-lg overflow-hidden">
          <div className="overflow-x-auto">
            <table className="w-full text-xs">
              <thead className="bg-slate-50 border-b border-slate-200 text-slate-600">
                <tr>
                  <th className="py-2.5 px-3 text-left font-semibold">Data</th>
                  <th className="py-2.5 px-3 text-left font-semibold">Nº da Carga</th>
                  <th className="py-2.5 px-3 text-left font-semibold">Cód. Saída</th>
                  <th className="py-2.5 px-3 text-left font-semibold">EAN</th>
                  <th className="py-2.5 px-3 text-left font-semibold">Produto</th>
                  <th className="py-2.5 px-3 text-right font-semibold">Qtd. (CX)</th>
                  <th className="py-2.5 px-3 text-left font-semibold">Venc. FEFO</th>
                  <th className="py-2.5 px-3 text-left font-semibold">Tipo</th>
                  <th className="py-2.5 px-3 text-left font-semibold">Nº Palete</th>
                  <th className="py-2.5 px-3 text-left font-semibold">NF</th>
                  <th className="py-2.5 px-3 text-left font-semibold">Situação</th>
                  {canEdit && <th className="py-2.5 px-3 text-right font-semibold">Ação</th>}
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100">
                {loading ? (
                  <tr>
                    <td colSpan={12} className="py-8 text-center text-slate-400">
                      Carregando saídas...
                    </td>
                  </tr>
                ) : exits.length === 0 ? (
                  <tr>
                    <td colSpan={12} className="py-10 text-center text-slate-400">
                      Nenhuma saída registrada ainda.
                    </td>
                  </tr>
                ) : (
                  exits.map((ex) => {
                    const exProd = productsById.get(ex.productId);
                    const qtyPerBox = exProd?.qtyPerBox ?? (ex.conversionFactor > 1 ? ex.conversionFactor : 1);
                    const totalUnits = ex.convertedUnits ?? unitsFromBoxes(ex.convertedQty, qtyPerBox);
                    const modalityLabel =
                      ex.exitModality === 'conferencia'
                        ? 'Com Conferência'
                        : ex.exitModality === 'xml_sem_conferencia'
                        ? 'XML s/ Conf.'
                        : ex.exitModality === 'manual'
                        ? 'Saída Manual'
                        : ex.exitModality === 'direta'
                        ? 'Saída Direta'
                        : '';
                    return (
                    <tr key={ex.id} className={ex.status === 'Estornada' ? 'bg-slate-50 text-slate-400' : 'hover:bg-slate-50'}>
                      <td className="py-2.5 px-3 font-mono tabular-nums whitespace-nowrap">{formatDateBR(ex.registeredDate || ex.exitDate)}</td>
                      <td className="py-2.5 px-3 whitespace-nowrap">
                        {ex.loadNumber ? (
                          <div className="flex flex-col items-start gap-0.5">
                            <span className="font-mono font-bold text-indigo-900 bg-indigo-50 border border-indigo-200 rounded px-1.5 py-0.5 text-[11px]">
                              {ex.loadNumber}
                            </span>
                            {modalityLabel && (
                              <span className="text-[10px] text-slate-500">{modalityLabel}</span>
                            )}
                          </div>
                        ) : (
                          <span className="text-slate-400 font-mono">-</span>
                        )}
                      </td>
                      <td className="py-2.5 px-3 font-mono">{ex.exitCodeSnapshot || '-'}</td>
                      <td className="py-2.5 px-3 font-mono text-slate-600">{ex.eanSnapshot || '-'}</td>
                      <td className="py-2.5 px-3 font-medium text-slate-900">
                        {ex.productNameSnapshot}
                        {ex.negativeAuthorized && (
                          <span className="ml-1.5 text-[11px] text-amber-700 font-medium">
                            (Saldo neg. autorizado)
                          </span>
                        )}
                      </td>
                      <td className="py-2.5 px-3 text-right font-mono font-semibold tabular-nums text-blue-700 whitespace-nowrap">
                        <div>
                          -{formatBoxesAndUnits(
                            totalUnits,
                            qtyPerBox,
                            exProd?.stockUnit || 'CX',
                            exProd?.entryUnit || 'UN',
                            false
                          )}
                        </div>
                        {ex.unitUsed && ex.unitUsed.toUpperCase() !== 'CX' && (
                          <div className="text-[11px] font-normal text-slate-500">
                            {formatQty(ex.originalQty)} {ex.unitUsed}
                          </div>
                        )}
                      </td>
                      <td className="py-2.5 px-3 font-mono tabular-nums whitespace-nowrap">
                        <div>{formatDateBR(ex.expiryDate)}</div>
                        {ex.lotNumber && (
                          <div className="text-[11px] text-slate-500">Lote: {ex.lotNumber}</div>
                        )}
                      </td>
                      <td className="py-2.5 px-3 whitespace-nowrap">
                        {ex.exitType}
                        {ex.stockPool === 'improper' ? (
                          <span className="text-amber-700 font-medium"> · Impróprios</span>
                        ) : ex.stockPool === 'resale' ? (
                          <span className="text-indigo-700 font-medium"> · Estoque GDA</span>
                        ) : (
                          <span className="text-slate-500"> · {getStockPoolShortLabel(ex.stockPool)}</span>
                        )}
                      </td>
                      <td className="py-2.5 px-3 font-mono">{formatPalletLabel(ex.positionCode)}</td>
                      <td className="py-2.5 px-3 font-mono">{ex.invoiceNumber || '-'}</td>
                      <td className="py-2.5 px-3">
                        <div className="flex flex-col items-start gap-0.5">
                          {ex.status === 'Confirmada' ? (
                            <span className="text-emerald-700 font-medium">Confirmada</span>
                          ) : (
                            <span className="text-red-600 font-medium" title={ex.reversalReason}>
                              Estornada
                            </span>
                          )}
                          {(ex.isEdited || ex.editedBy || (ex.editCount ?? 0) > 0) && (
                            <span
                              title={`Editado por ${ex.editedBy || 'Administrador'}${ex.editedAt ? ` em ${formatDateTimeBR(ex.editedAt)}` : ''}${ex.lastEditReason ? ` · Motivo: ${ex.lastEditReason}` : ''}`}
                              className="text-[10px] font-medium text-blue-700 bg-blue-50 border border-blue-200 rounded px-1.5 py-0.5 whitespace-nowrap"
                            >
                              Editado{(ex.editCount ?? 0) > 1 ? ` (${ex.editCount}x)` : ''}
                            </span>
                          )}
                        </div>
                      </td>
                      {canEdit && (
                        <td className="py-2.5 px-3 text-right whitespace-nowrap">
                          {ex.status === 'Confirmada' && (
                            <div className="inline-flex items-center gap-1">
                              {isAdmin && (
                                <>
                                  <button
                                    type="button"
                                    onClick={() => setFullEditTarget(ex)}
                                    title="Editar todos os dados deste lançamento"
                                    className="inline-flex items-center gap-1 px-2 py-1 text-xs font-medium text-blue-700 hover:bg-blue-50 rounded"
                                  >
                                    <Pencil className="w-3.5 h-3.5" />
                                    <span>Editar</span>
                                  </button>
                                  <button
                                    type="button"
                                    onClick={() => openEditModal(ex)}
                                    title="Ajustar quantidade e unidade de medida"
                                    className="inline-flex items-center gap-1 px-2 py-1 text-xs font-medium text-amber-700 hover:bg-amber-50 rounded"
                                  >
                                    <SlidersHorizontal className="w-3.5 h-3.5" />
                                    <span>Ajustar</span>
                                  </button>
                                </>
                              )}
                              <button
                                type="button"
                                onClick={() => setReverseTarget(ex)}
                                className="inline-flex items-center gap-1 px-2 py-1 text-xs font-medium text-red-700 hover:bg-red-50 rounded"
                              >
                                <RotateCcw className="w-3.5 h-3.5" />
                                <span>Estornar</span>
                              </button>
                            </div>
                          )}
                        </td>
                      )}
                    </tr>
                    );
                  })
                )}
              </tbody>
            </table>
          </div>
        </div>
      )}

      <ConfirmModal
        open={Boolean(reverseTarget)}
        title="Estornar Saída de Estoque"
        description={
          reverseTarget
            ? `Deseja estornar a saída de ${formatQty(reverseTarget.convertedQty)} CX de "${reverseTarget.productNameSnapshot}"${reverseTarget.positionCode ? ` do ${formatPalletLabel(reverseTarget.positionCode)}` : ''}? Os lotes FEFO e o saldo serão restaurados.`
            : ''
        }
        confirmLabel="Confirmar Estorno"
        variant="danger"
        requireReason
        reasonPlaceholder="Informe a justificativa do estorno..."
        loading={reversing}
        onConfirm={handleReverse}
        onClose={() => setReverseTarget(null)}
      />

      {editTarget && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/50 p-4">
          <div className="w-full max-w-md bg-white rounded-lg border border-slate-200 shadow-2xl overflow-hidden">
            <div className="px-5 py-3.5 border-b border-slate-200 flex items-center justify-between bg-slate-50">
              <div className="flex items-center gap-2">
                <SlidersHorizontal className="w-4 h-4 text-amber-700" />
                <h3 className="font-display text-sm font-semibold text-slate-900">
                  Ajustar Saída (Quantidade / Unidade)
                </h3>
              </div>
              <button
                type="button"
                onClick={() => setEditTarget(null)}
                className="p-1 text-slate-400 hover:text-slate-700 rounded"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            <form onSubmit={handleSaveEdit} className="p-5 space-y-3.5 text-xs">
              <div className="p-3 bg-slate-50 border border-slate-200 rounded-md space-y-1">
                <p className="font-semibold text-slate-900">{editTarget.productNameSnapshot}</p>
                <p className="text-slate-600 font-mono">
                  Palete: {formatPalletLabel(editTarget.positionCode)} {editTarget.invoiceNumber ? `· NF: ${editTarget.invoiceNumber}` : ''}
                </p>
                <p className="text-slate-500 font-mono">
                  Atual: {formatQty(editTarget.originalQty)} {editTarget.unitUsed} → {formatQty(editTarget.convertedQty)}{' '}
                  {editProduct?.stockUnit || 'CX'}
                </p>
              </div>

              <div className="grid grid-cols-2 gap-3">
                <div className="space-y-1">
                  <label className="block font-medium text-slate-700">Quantidade *</label>
                  <input
                    type="number"
                    step="any"
                    min="0.0001"
                    required
                    value={editQty}
                    onChange={(e) => setEditQty(e.target.value)}
                    className="w-full px-3 py-2 text-sm font-mono border border-slate-300 rounded-md focus:outline-none focus:ring-2 focus:ring-blue-600"
                  />
                </div>

                <div className="space-y-1">
                  <label className="block font-medium text-slate-700">Unidade de Medida *</label>
                  <input
                    list="edit-exit-units-list"
                    required
                    value={editUnit}
                    onChange={(e) => setEditUnit(e.target.value.toUpperCase())}
                    placeholder="Ex: CX, UN, FD"
                    className="w-full px-3 py-2 text-sm font-mono border border-slate-300 rounded-md focus:outline-none focus:ring-2 focus:ring-blue-600"
                  />
                  <datalist id="edit-exit-units-list">
                    {editUnitOptions.map((u) => (
                      <option key={u} value={u} />
                    ))}
                  </datalist>
                </div>
              </div>

              <div className="px-3 py-2 text-xs font-mono bg-blue-50 border border-blue-200 rounded-md text-blue-900 flex items-center justify-between gap-2">
                <span>Fator: {editPreview.factor || '-'}</span>
                <strong>
                  Nova conv.:{' '}
                  {formatBoxesAndUnits(
                    editPreview.convertedUnits ?? 0,
                    editProduct?.qtyPerBox ?? (editTarget.conversionFactor > 1 ? editTarget.conversionFactor : 1),
                    editProduct?.stockUnit || 'CX',
                    editProduct?.entryUnit || 'UN'
                  )}
                </strong>
              </div>

              <div className="space-y-1">
                <label className="block font-medium text-slate-700">Motivo da alteração (opcional)</label>
                <input
                  value={editReason}
                  onChange={(e) => setEditReason(e.target.value)}
                  placeholder="Ex: Ajuste de unidade/quantidade digitada"
                  className="w-full px-3 py-2 text-sm border border-slate-300 rounded-md focus:outline-none focus:ring-2 focus:ring-blue-600"
                />
              </div>

              <div className="pt-2 flex items-center justify-end gap-2">
                <button
                  type="button"
                  onClick={() => setEditTarget(null)}
                  className="px-4 py-2 text-xs font-medium text-slate-700 bg-white border border-slate-300 rounded-md hover:bg-slate-50"
                >
                  Cancelar
                </button>
                <button
                  type="submit"
                  disabled={savingEdit || Boolean(editPreview.error)}
                  className="px-4 py-2 text-xs font-semibold text-white bg-blue-700 hover:bg-blue-800 rounded-md disabled:opacity-60"
                >
                  {savingEdit ? 'Salvando...' : 'Salvar Ajuste'}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      <ExitFullEditModal
        exit={fullEditTarget}
        products={products}
        positions={positions}
        activeLots={activeLots}
        exitTypes={exitTypes}
        units={units}
        onClose={() => setFullEditTarget(null)}
        onSaved={bumpRevision}
        notify={notify}
      />
    </div>
  );
}
