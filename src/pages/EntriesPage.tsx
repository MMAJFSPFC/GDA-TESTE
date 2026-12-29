import {ReturnFields} from '../components/ReturnFields';
import {isReturnType,returnInfo,returnInput,type ReturnInput} from '../../shared/returns.ts';
import React, { useState, useEffect, useCallback, useMemo } from 'react';
import {
  Plus,
  Trash2,
  Save,
  Upload,
  CheckCircle2,
  AlertTriangle,
  RotateCcw,
  ClipboardPaste,
  Eye,
  FileCode2,
  Pencil,
  SlidersHorizontal,
  X,
  ShieldCheck,
  Zap,
  AlertOctagon,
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
  todayISO,
  unitsFromBoxes,
} from '../utils/formatters';
import { parseSpreadsheetFile } from '../utils/exportUtils';
import { ConfirmModal } from '../components/ConfirmModal';
import { BulkFilterBar, type BulkFilterMode, type BulkSaveSummary } from '../components/BulkFilterBar';
import { ErrorDetailsModal, type ErrorDetailPayload } from '../components/ErrorDetailsModal';
import { EntryConferenceImportPanel } from '../components/EntryConferenceImportPanel';
import { EntryResolutionPanel } from '../components/EntryResolutionPanel';
import { EntryFullEditModal } from '../components/EntryFullEditModal';
import {
  buildProductLookupMaps,
  getStockPoolLabel,
  getStockPoolShortLabel,
  resolveEntryStockPoolFrontend,
  resolveMovementProduct,
} from '../utils/productIdentification';
import type {
  CategoryItem,
  EntryConferenceCounts,
  EntryRecord,
  MovementTypeItem,
  StockPool,
  StockSummaryItem,
  UnitItem,
  WarehousePosition,
} from '../types/wms';

interface BulkEntryRow extends ReturnInput {
  tempId: string;
  clientRequestId: string;
  entryDate: string; // DD/MM/YYYY or YYYY-MM-DD
  entryCode: string;
  description: string;
  unitUsed: string;
  originalQty: string;
  entryType: string;
  positionCode: string;
  invoiceNumber: string;
  ean: string;
  expiryDate: string; // optional extra
  notes: string;
}

function makeBulkEntryRow(defaultType = 'Transferência'): BulkEntryRow {
  const id = `${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
  return {
    tempId: id,
    clientRequestId: `ent_${id}`,
    entryDate: formatDateBR(todayISO()),
    entryCode: '',
    description: '',
    unitUsed: '',
    originalQty: '',
    entryType: defaultType,
    positionCode: '',
    invoiceNumber: '',
    ean: '',
    expiryDate: '',
    notes: '',
  };
}

interface EntriesPageProps {
  onOpenXmlHistory?: () => void;
}

export function EntriesPage({ onOpenXmlHistory }: EntriesPageProps) {
  const { user, notify, bumpRevision, dataRevision } = useAuth();
  const canEdit = user?.role === 'admin' || user?.role === 'operador';
  const isAdmin = user?.role === 'admin';

  const [tab, setTab] = useState<'conf_import' | 'conf_queue' | 'bulk' | 'single' | 'xml' | 'history'>(
    canEdit ? 'conf_import' : 'history'
  );
  const [products, setProducts] = useState<StockSummaryItem[]>([]);
  const [positions, setPositions] = useState<Set<string>>(new Set());
  const [categories, setCategories] = useState<CategoryItem[]>([]);
  const [entryTypes, setEntryTypes] = useState<MovementTypeItem[]>([]);
  const [units, setUnits] = useState<UnitItem[]>([]);
  const [entries, setEntries] = useState<EntryRecord[]>([]);
  const [confCounts, setConfCounts] = useState<EntryConferenceCounts>({
    awaitingConference: 0,
    inConference: 0,
    awaitingReconference: 0,
    pendingResolution: 0,
    completed: 0,
    queueTotal: 0,
  });
  const [loading, setLoading] = useState(true);

  // Single form state (Entrada Direta Individual)
  const [single, setSingle] = useState({
    ...({} as ReturnInput),
    entryDate: todayISO(),
    entryCode: '',
    ean: '',
    unitUsed: null as string | null,
    originalQty: '',
    expiryDate: '',
    lotNumber: '',
    entryType: 'Transferência',
    stockPool: 'normal' as StockPool,
    positionCode: '',
    invoiceNumber: '',
    notes: '',
  });
  const [savingSingle, setSavingSingle] = useState(false);

  // Bulk grid state
  const [bulkRows, setBulkRows] = useState<BulkEntryRow[]>([
    makeBulkEntryRow(),
    makeBulkEntryRow(),
    makeBulkEntryRow(),
  ]);
  const [bulkFilter, setBulkFilter] = useState<BulkFilterMode>('all');
  const [saveSummary, setSaveSummary] = useState<BulkSaveSummary | null>(null);
  const [detailRowId, setDetailRowId] = useState<string | null>(null);
  const [savingBulk, setSavingBulk] = useState(false);

  // Reversal modal
  const [reverseTarget, setReverseTarget] = useState<EntryRecord | null>(null);
  const [reversing, setReversing] = useState(false);

  // Admin quick adjust modal
  const [editTarget, setEditTarget] = useState<EntryRecord | null>(null);
  const [editQty, setEditQty] = useState('');
  const [editUnit, setEditUnit] = useState('');
  const [editReason, setEditReason] = useState('');
  const [savingEdit, setSavingEdit] = useState(false);

  // Admin full edit modal
  const [fullEditTarget, setFullEditTarget] = useState<EntryRecord | null>(null);

  const loadData = useCallback(async () => {
    setLoading(true);
    try {
      const [prodRes, posRes, cfgRes, entRes, confRes] = await Promise.all([
        apiFetch<{ products: StockSummaryItem[] }>('/api/products'),
        apiFetch<{ positions: WarehousePosition[] }>('/api/positions'),
        apiFetch<{ categories?: CategoryItem[]; movementTypes: MovementTypeItem[]; units: UnitItem[] }>('/api/config'),
        apiFetch<{ entries: EntryRecord[] }>('/api/entries'),
        apiFetch<{ counts: EntryConferenceCounts }>('/api/entry-conferences?scope=all').catch(() => null),
      ]);
      setProducts(prodRes.products);
      setPositions(new Set(posRes.positions.map((p) => p.code.toUpperCase())));
      setCategories((cfgRes.categories ?? []).filter((c) => c.active !== false));
      const eTypes = cfgRes.movementTypes.filter((m) => m.direction === 'entry' && m.active);
      setEntryTypes(eTypes);
      setUnits((cfgRes.units ?? []).filter((u) => u.active));
      setEntries(entRes.entries);
      if (confRes?.counts) {
        setConfCounts(confRes.counts);
      }
    } catch (err) {
      notify('error', err instanceof Error ? err.message : 'Erro ao carregar dados de entradas.');
    } finally {
      setLoading(false);
    }
  }, [notify]);

  useEffect(() => {
    loadData();
  }, [loadData, dataRevision]);

  const handleProductRegistered = useCallback((newProduct: StockSummaryItem) => {
    setProducts((prev) =>
      prev.some((p) => p.id === newProduct.id)
        ? prev
        : [...prev, newProduct].sort((a, b) => a.name.localeCompare(b.name))
    );
  }, []);

  const lookupMaps = useMemo(() => buildProductLookupMaps(products), [products]);
  const productsById = useMemo(() => new Map(products.map((p) => [p.id, p])), [products]);

  const singleIdentification = useMemo(
    () =>
      resolveMovementProduct({
        direction: 'entry',
        ean: single.ean,
        code: single.entryCode,
        byEan: lookupMaps.byEan,
        byCode: lookupMaps.byEntryCode,
      }),
    [lookupMaps, single.ean, single.entryCode]
  );

  const singleProduct = singleIdentification.error ? undefined : singleIdentification.product;
  const singlePool: StockPool = single.stockPool;

  const singleUnitInputValue = single.unitUsed !== null ? single.unitUsed : (singleProduct?.entryUnit || '');
  const singleEffectiveUnit = (singleUnitInputValue || singleProduct?.entryUnit || 'UN').trim().toUpperCase();
  const singleQtyNum = parseNumberBR(single.originalQty);
  const singleConv = singleProduct
    ? calculateConvertedBoxes(singleQtyNum, singleEffectiveUnit, singleProduct.stockUnit, singleProduct.qtyPerBox)
    : { factor: 0, convertedQty: 0, convertedUnits: 0 };

  const handleSaveSingle = async (e: React.FormEvent) => {
    e.preventDefault();
    if (singleIdentification.error || !singleProduct) {
      notify('error', singleIdentification.error || 'Informe um EAN ou código de caixa válido e cadastrado.');
      return;
    }
    const pos = normalizePositionCode(single.positionCode);
    if (singleConv.error) {
      notify('error', singleConv.error);
      return;
    }

    try { returnInfo(single,single.entryType,singleProduct,singleQtyNum,singleEffectiveUnit); } catch(e) { notify('error',e instanceof Error?e.message:'Devolução inválida.'); return; }
    setSavingSingle(true);
    try {
      await apiFetch('/api/entries/batch', {
        method: 'POST',
        body: JSON.stringify({
          items: [
            {
              ...returnInput(single),
              clientRequestId: `ent_single_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
              entryDate: single.entryDate,
              entryCode: single.entryCode.trim(),
              ean: single.ean.trim(),
              unitUsed: singleEffectiveUnit,
              originalQty: singleQtyNum,
              expiryDate: single.expiryDate,
              lotNumber: single.lotNumber.trim(),
              entryType: single.entryType,
              stockPool: single.stockPool,
              positionCode: pos,
              invoiceNumber: single.invoiceNumber.trim(),
              notes: single.notes.trim(),
            },
          ],
        }),
      });
      notify(
        'success',
        isReturnType(single.entryType) && single.returnToStock===false ? `Devolução de ${singleProduct.name} registrada sem retorno ao estoque.` : `Entrada Direta efetivada (${getStockPoolLabel(single.returnStockPool||singlePool)}): ${formatBoxesAndUnits(
          singleConv.convertedUnits,
          singleProduct.qtyPerBox,
          singleProduct.stockUnit,
          singleProduct.entryUnit
        )} de ${singleProduct.name}${pos ? ` no ${formatPalletLabel(pos)}` : ''}.`
      );
      setSingle({
        entryDate: single.entryDate,
        entryCode: '',
        ean: '',
        unitUsed: null,
        originalQty: '',
        expiryDate: '',
        lotNumber: '',
        entryType: single.entryType,
        stockPool: single.stockPool,
        positionCode: '',
        invoiceNumber: '',
        notes: '',
      });
      bumpRevision();
    } catch (err) {
      notify('error', err instanceof Error ? err.message : 'Erro ao gravar entrada.');
    } finally {
      setSavingSingle(false);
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

  const openEditModal = (ent: EntryRecord) => {
    setEditTarget(ent);
    setEditQty(String(ent.originalQty));
    setEditUnit((ent.unitUsed || 'UN').toUpperCase());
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
      await apiFetch(`/api/entries/${editTarget.id}`, {
        method: 'PUT',
        body: JSON.stringify({
          mode: 'adjust',
          originalQty: qtyNum,
          unitUsed: normalizedUnit,
          reason: editReason.trim(),
        }),
      });
      notify('success', 'Entrada ajustada com sucesso. Saldo e lote recalculados.');
      setEditTarget(null);
      bumpRevision();
    } catch (err) {
      notify('error', err instanceof Error ? err.message : 'Erro ao atualizar entrada.');
    } finally {
      setSavingEdit(false);
    }
  };

  // Validate Bulk Grid
  const bulkEvaluated = useMemo(() => {
    let validCount = 0;
    let errorCount = 0;
    let reviewCount = 0;
    let totalNonEmpty = 0;

    const evaluated = bulkRows.map((row, originalIndex) => {
      const hasContent = Boolean(
        row.entryCode.trim() ||
          row.description.trim() ||
          row.originalQty.trim() ||
          row.positionCode.trim() ||
          row.invoiceNumber.trim() ||
          row.ean.trim()
      );

      const identification = resolveMovementProduct({
        direction: 'entry',
        ean: row.ean,
        code: row.entryCode,
        description: row.description,
        byEan: lookupMaps.byEan,
        byCode: lookupMaps.byEntryCode,
      });

      const product = identification.error ? undefined : identification.product;
      const unitUsed = (row.unitUsed || product?.entryUnit || '').toUpperCase();
      const qtyNum = parseNumberBR(row.originalQty);
      const conv = product
        ? calculateConvertedBoxes(qtyNum, unitUsed, product.stockUnit, product.qtyPerBox)
        : { factor: 0, convertedQty: 0, convertedUnits: 0, error: undefined };

      const isoEntryDate = parseDateToISO(row.entryDate);
      const isoExpiryDate = row.expiryDate.trim() ? parseDateToISO(row.expiryDate) : '';
      const pos = normalizePositionCode(row.positionCode);
      const pool: StockPool = resolveEntryStockPoolFrontend(row.entryType, entryTypes);

      if (!hasContent) {
        return {
          row,
          originalIndex,
          hasContent: false,
          identification,
          product,
          pool,
          unitUsed,
          factor: 0,
          convertedQty: 0,
          convertedUnits: 0,
          isoEntryDate,
          isoExpiryDate: isoExpiryDate || '',
          pos,
          errors: [] as string[],
          warnings: [] as string[],
        };
      }

      totalNonEmpty += 1;
      const errors: string[] = [];
      const warnings: string[] = [];

      if (!row.entryDate.trim()) {
        errors.push('Data de entrada não informada');
      } else if (!isoEntryDate) {
        errors.push('Data de entrada inválida (use DD/MM/AAAA)');
      }
      if (identification.error) {
        errors.push(identification.error);
      } else if (!product) {
        errors.push('Produto não encontrado no cadastro');
      } else if (product.status !== 'Ativo') {
        errors.push(`Produto "${product.name}" está inativo`);
      }
      if (!row.originalQty.trim()) {
        errors.push('Quantidade não informada');
      } else if (!Number.isFinite(qtyNum) || qtyNum <= 0) {
        errors.push('Quantidade inválida (deve ser > 0)');
      } else if (conv.error) {
        errors.push(conv.error);
      }
      if (row.expiryDate.trim() && !isoExpiryDate) {
        errors.push('Data de vencimento inválida (use DD/MM/AAAA)');
      }
      if (!row.entryType.trim()) {
        errors.push('Tipo de entrada não informado');
      }

      if(product)try{returnInfo(row,row.entryType,product,qtyNum,unitUsed);}catch(e){errors.push(e instanceof Error?e.message:'Devolução inválida.');}
      if (product && errors.length === 0) {
        if (identification.descriptionMismatch) {
          warnings.push(`Descrição do produto divergente do cadastro ("${product.name}")`);
        }
        if (identification.codeDivergesFromProduct) {
          warnings.push('Código de Caixa divergente do cadastro (identificado pelo EAN)');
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
        factor: conv.factor,
        convertedQty: conv.convertedQty,
        convertedUnits: conv.convertedUnits,
        isoEntryDate,
        isoExpiryDate: isoExpiryDate || '',
        pos,
        errors,
        warnings,
      };
    });

    return { evaluated, validCount, errorCount, reviewCount, totalNonEmpty };
  }, [bulkRows, lookupMaps, positions, entryTypes]);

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
      title: ev.product?.name || r.description.trim() || r.ean.trim() || r.entryCode.trim() || 'Entrada sem identificação',
      status: ev.errors.length > 0 ? 'error' : ev.warnings.length > 0 ? 'review' : 'valid',
      errors: ev.errors,
      warnings: ev.warnings,
      matchedProductSummary: ev.product
        ? `${ev.product.name} (EAN: ${ev.product.ean || '-'} | Código de Caixa: ${ev.product.entryCode || '-'} | Fator: ${formatQty(ev.product.qtyPerBox)} ${ev.product.entryUnit}/${ev.product.stockUnit})`
        : undefined,
      fields: [
        { label: '1. Data de entrada', value: r.entryDate },
        { label: '2. Código de Caixa', value: r.entryCode },
        { label: '3. Descrição (Planilha)', value: r.description },
        { label: '4. Unidade', value: ev.unitUsed || r.unitUsed },
        { label: '5. Quantidade', value: r.originalQty },
        { label: '6. Tipo de entrada', value: r.entryType },
        {
          label: 'Estoque de Destino',
          value: getStockPoolLabel(ev.pool),
        },
        { label: '7. Número do Palete', value: formatPalletLabel(r.positionCode) },
        { label: '8. Nota Fiscal', value: r.invoiceNumber },
        { label: '9. Número EAN', value: r.ean },
        { label: 'Vencimento', value: r.expiryDate },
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

    // Exact 9-column order:
    // 1. Data | 2. Código entrada | 3. Descrição | 4. Unidade | 5. Quantidade
    // 6. Tipo | 7. Posição palete | 8. Nota fiscal | 9. Número EAN
    const defaultType = entryTypes[0]?.name || 'Transferência';
    const parsed: BulkEntryRow[] = dataRows.map((cols) => {
      const id = `${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
      const entryDate = (cols[0] || '').trim() || formatDateBR(todayISO());
      const entryCode = (cols[1] || '').trim();
      const description = (cols[2] || '').trim().toUpperCase();
      const unitUsed = (cols[3] || '').trim().toUpperCase();
      const originalQty = (cols[4] || '').trim();
      const entryType = (cols[5] || '').trim() || defaultType;
      const positionCode = (cols[6] || '').trim().toUpperCase();
      const invoiceNumber = (cols[7] || '').trim();
      const ean = (cols[8] || '').trim();
      const expiryDate = (cols[9] || '').trim();
      const notes = (cols[10] || '').trim();

      // Auto-complete recoverable fields from catalog if blank
      const resolved = resolveMovementProduct({
        direction: 'entry',
        ean,
        code: entryCode,
        description,
        byEan: lookupMaps.byEan,
        byCode: lookupMaps.byEntryCode,
      });
      const matched = resolved.error ? undefined : resolved.product;

      return {
        tempId: id,
        clientRequestId: `ent_${id}`,
        entryDate,
        entryCode,
        description: (description || matched?.name || '').toUpperCase(),
        unitUsed: unitUsed || matched?.entryUnit || '',
        originalQty,
        entryType,
        positionCode,
        invoiceNumber,
        ean,
        expiryDate,
        notes,
      };
    });

    setSaveSummary(null);
    setBulkFilter('all');
    setBulkRows((prev) => [...prev.slice(0, startIdx), ...parsed]);
    notify('success', `${parsed.length} entrada(s) colada(s) na ordem padrão de 9 colunas.`);
  };

  const handlePaste = (e: React.ClipboardEvent, rowIdx: number) => {
    const text = e.clipboardData.getData('text/plain');
    if (!text.includes('\t') && !text.includes('\n') && !text.includes(';') && !text.includes('|')) return;
    e.preventDefault();
    const matrix = parseClipboardGrid(text);
    applyMatrixToBulk(matrix, rowIdx);
  };

  const handleFileImport = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    try {
      const matrix = await parseSpreadsheetFile(file);
      applyMatrixToBulk(matrix, 0);
    } catch {
      notify('error', 'Erro ao importar planilha Excel/CSV.');
    } finally {
      e.target.value = '';
    }
  };

  const handleSaveBulk = async () => {
    const validEvaluated = bulkEvaluated.evaluated.filter((ev) => ev.hasContent && ev.errors.length === 0);
    if (bulkEvaluated.totalNonEmpty === 0) {
      notify('warning', 'Preencha ou cole ao menos uma entrada.');
      return;
    }
    if (validEvaluated.length === 0) {
      notify('error', 'Nenhum registro válido para salvar. Corrija os erros destacados antes de salvar.');
      return;
    }

    setSavingBulk(true);
    try {
      const items = validEvaluated.map((ev) => ({
        ...returnInput(ev.row),
        clientRequestId: ev.row.clientRequestId,
        entryDate: ev.isoEntryDate,
        entryCode: ev.row.entryCode.trim(),
        ean: ev.row.ean.trim(),
        unitUsed: ev.unitUsed,
        originalQty: parseNumberBR(ev.row.originalQty),
        expiryDate: ev.isoExpiryDate,
        entryType: ev.row.entryType.trim(),
        positionCode: ev.pos,
        invoiceNumber: ev.row.invoiceNumber.trim(),
        notes: ev.row.notes.trim(),
      }));

      const res = await apiFetch<{ count: number }>('/api/entries/batch', {
        method: 'POST',
        body: JSON.stringify({ items }),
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
          `${res.count} entrada(s) válida(s) salva(s) com sucesso. ${remainingErrorRows.length} registro(s) com erro permanecem na grade para correção.`
        );
      } else {
        setBulkRows([
          makeBulkEntryRow(entryTypes[0]?.name),
          makeBulkEntryRow(entryTypes[0]?.name),
          makeBulkEntryRow(entryTypes[0]?.name),
        ]);
        setBulkFilter('all');
        setSaveSummary(null);
        notify('success', `${res.count} entrada(s) salva(s). O saldo foi atualizado somente para itens com retorno ao estoque.`);
      }
      bumpRevision();
    } catch (err) {
      notify('error', err instanceof Error ? err.message : 'Falha ao salvar entradas.');
    } finally {
      setSavingBulk(false);
    }
  };

  const handleReverse = async (reason?: string) => {
    if (!reverseTarget || !reason) return;
    setReversing(true);
    try {
      await apiFetch(`/api/entries/${reverseTarget.id}/reverse`, {
        method: 'POST',
        body: JSON.stringify({ reason }),
      });
      notify('success', 'Entrada estornada com sucesso e saldo recalculado.');
      setReverseTarget(null);
      bumpRevision();
    } catch (err) {
      notify('error', err instanceof Error ? err.message : 'Erro ao estornar entrada.');
    } finally {
      setReversing(false);
    }
  };

  return (
    <div className="space-y-5">
      {/* Header & History Shortcut */}
      <div className="bg-white border border-slate-200 rounded-lg p-4 flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3">
        <div>
          <h1 className="font-display text-lg font-semibold text-slate-900">Entradas de Estoque</h1>
          <p className="text-xs text-slate-500">
            Escolha entre Entrada com Conferência Física (via leitor) ou Entrada Direta imediata · Conversão automática para CX
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2 self-start sm:self-auto">
          {confCounts.pendingResolution > 0 && canEdit && (
            <button
              type="button"
              onClick={() => setTab('conf_queue')}
              className="px-3 py-1.5 text-xs font-semibold rounded-md bg-red-600 hover:bg-red-700 text-white inline-flex items-center gap-1.5"
            >
              <AlertOctagon className="w-3.5 h-3.5" />
              <span>{confCounts.pendingResolution} Divergência(s) Pendente(s)</span>
            </button>
          )}
          <button
            type="button"
            onClick={() => setTab('history')}
            className={`px-3 py-1.5 text-xs font-medium rounded-md border transition-colors whitespace-nowrap ${
              tab === 'history'
                ? 'bg-slate-900 text-white border-slate-900'
                : 'bg-white text-slate-700 border-slate-300 hover:bg-slate-50'
            }`}
          >
            Histórico de Entradas ({entries.length})
          </button>
        </div>
      </div>

      {/* DUAL-MODALITY ENTRY CHOOSER */}
      {canEdit && (
        <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
          {/* OPÇÃO A – ENTRADA COM CONFERÊNCIA */}
          <div
            className={`rounded-lg border-2 p-4 transition-colors space-y-3 ${
              tab === 'conf_import' || tab === 'conf_queue'
                ? 'bg-indigo-50/40 border-indigo-600'
                : 'bg-white border-slate-200 hover:border-indigo-300'
            }`}
          >
            <div className="flex items-start justify-between gap-3">
              <div className="space-y-1">
                <div className="flex items-center gap-2">
                  <ShieldCheck className="w-4 h-4 text-indigo-700 shrink-0" />
                  <h2 className="font-display text-sm font-bold text-slate-900">
                    OPÇÃO A – ENTRADA COM CONFERÊNCIA
                  </h2>
                </div>
                <p className="text-xs text-slate-600">
                  Importa XML e cria pendência (sem alterar saldo) para conferência física cega no leitor, reconferência de divergências e efetivação após aprovação.
                </p>
              </div>
            </div>
            <div className="flex flex-wrap items-center gap-2">
              <button
                type="button"
                onClick={() => setTab('conf_import')}
                className={`px-3 py-1.5 text-xs font-semibold rounded-md transition-colors inline-flex items-center gap-1.5 ${
                  tab === 'conf_import'
                    ? 'bg-indigo-700 text-white shadow-sm'
                    : 'bg-white text-indigo-800 border border-indigo-200 hover:bg-indigo-50'
                }`}
              >
                <FileCode2 className="w-3.5 h-3.5" />
                <span>Importar XML p/ Conferência</span>
              </button>
              <button
                type="button"
                onClick={() => setTab('conf_queue')}
                className={`px-3 py-1.5 text-xs font-semibold rounded-md transition-colors inline-flex items-center gap-1.5 ${
                  tab === 'conf_queue'
                    ? 'bg-indigo-700 text-white shadow-sm'
                    : 'bg-white text-slate-700 border border-slate-300 hover:bg-slate-50'
                }`}
              >
                <span>Acompanhar & Resolver Divergências</span>
                {confCounts.queueTotal > 0 && (
                  <span className="px-1.5 py-0.5 text-[10px] font-mono font-bold rounded bg-amber-500 text-white">
                    {confCounts.queueTotal}
                  </span>
                )}
                {confCounts.pendingResolution > 0 && (
                  <span className="px-1.5 py-0.5 text-[10px] font-mono font-bold rounded bg-red-600 text-white">
                    {confCounts.pendingResolution}
                  </span>
                )}
              </button>
            </div>
          </div>

          {/* OPÇÃO B – ENTRADA DIRETA */}
          <div
            className={`rounded-lg border-2 p-4 transition-colors space-y-3 ${
              tab === 'single' || tab === 'xml' || tab === 'bulk'
                ? 'bg-emerald-50/40 border-emerald-600'
                : 'bg-white border-slate-200 hover:border-emerald-300'
            }`}
          >
            <div className="flex items-start justify-between gap-3">
              <div className="space-y-1">
                <div className="flex items-center gap-2">
                  <Zap className="w-4 h-4 text-emerald-700 shrink-0" />
                  <h2 className="font-display text-sm font-bold text-slate-900">
                    OPÇÃO B – ENTRADA DIRETA
                  </h2>
                </div>
                <p className="text-xs text-slate-600">
                  Lançamento imediato no estoque selecionado (manual sem XML, planilha Excel ou XML direto). Efetiva na hora como{' '}
                  <strong className="text-emerald-800">CONCLUÍDA – ENTRADA DIRETA</strong> sem passar pela fila de conferência.
                </p>
              </div>
            </div>
            <div className="flex flex-wrap items-center gap-2">
              <button
                type="button"
                onClick={() => setTab('single')}
                className={`px-3 py-1.5 text-xs font-semibold rounded-md transition-colors ${
                  tab === 'single'
                    ? 'bg-emerald-700 text-white shadow-sm'
                    : 'bg-white text-emerald-900 border border-emerald-200 hover:bg-emerald-50'
                }`}
              >
                Lançamento Individual (Sem XML)
              </button>
              <button
                type="button"
                onClick={() => setTab('xml')}
                className={`px-3 py-1.5 text-xs font-semibold rounded-md transition-colors inline-flex items-center gap-1.5 ${
                  tab === 'xml'
                    ? 'bg-blue-700 text-white shadow-sm'
                    : 'bg-white text-blue-800 border border-blue-200 hover:bg-blue-50'
                }`}
              >
                <FileCode2 className="w-3.5 h-3.5" />
                <span>Importar XML Direto</span>
              </button>
              <button
                type="button"
                onClick={() => setTab('bulk')}
                className={`px-3 py-1.5 text-xs font-semibold rounded-md transition-colors ${
                  tab === 'bulk'
                    ? 'bg-emerald-700 text-white shadow-sm'
                    : 'bg-white text-slate-700 border border-slate-300 hover:bg-slate-50'
                }`}
              >
                Entrada em Massa (Excel)
              </button>
            </div>
          </div>
        </div>
      )}

      {/* OPÇÃO A.1: IMPORTAR XML PARA CONFERÊNCIA */}
      {tab === 'conf_import' && canEdit && (
        <EntryConferenceImportPanel
          products={products}
          entryTypes={entryTypes}
          categories={categories}
          units={units}
          onProductRegistered={handleProductRegistered}
          onCreated={() => {
            bumpRevision();
            setTab('conf_queue');
          }}
        />
      )}

      {/* OPÇÃO A.2: ACOMPANHAR & RESOLVER DIVERGÊNCIAS */}
      {tab === 'conf_queue' && canEdit && (
        <EntryResolutionPanel
          onResolved={() => {
            bumpRevision();
          }}
        />
      )}

      {/* Both import modes deliberately share one editable form and validation path. */}
      {tab === 'xml' && canEdit && (
        <EntryConferenceImportPanel
          mode="direct"
          products={products}
          entryTypes={entryTypes}
          categories={categories}
          units={units}
          onProductRegistered={handleProductRegistered}
          onCreated={bumpRevision}
        />
      )}

      {/* TAB 1: BULK ENTRY GRID (OBRIGATÓRIO) */}
      {tab === 'bulk' && canEdit && (
        <div className="bg-white border border-slate-200 rounded-lg overflow-hidden">
          <div className="p-4 border-b border-slate-200 flex flex-col lg:flex-row lg:items-center justify-between gap-3">
            <div>
              <h2 className="font-display text-sm font-semibold text-slate-900 flex items-center gap-2">
                <ClipboardPaste className="w-4 h-4 text-blue-700" />
                <span>Grade de Entrada em Massa (CTRL + V do Excel)</span>
              </h2>
              <p className="text-xs text-slate-500 mt-0.5">
                Ordem exata (9 colunas):{' '}
                <span className="font-mono text-slate-700">
                  Data | Código de Caixa | Descrição | Unid. | Quantidade | Tipo | Nº Palete | Nota Fiscal | EAN
                </span>
              </p>
            </div>

            <div className="flex flex-wrap items-center gap-2">
              <label className="px-3 py-1.5 text-xs font-medium text-slate-700 bg-white border border-slate-300 hover:bg-slate-50 rounded-md flex items-center gap-1.5 cursor-pointer whitespace-nowrap">
                <Upload className="w-3.5 h-3.5" />
                <span>Importar Excel / CSV</span>
                <input type="file" accept=".xlsx,.xls,.csv" onChange={handleFileImport} className="hidden" />
              </label>

              <button
                type="button"
                onClick={() => setBulkRows((prev) => [...prev, makeBulkEntryRow(entryTypes[0]?.name)])}
                className="px-3 py-1.5 text-xs font-medium text-slate-700 bg-white border border-slate-300 hover:bg-slate-50 rounded-md flex items-center gap-1.5 whitespace-nowrap"
              >
                <Plus className="w-3.5 h-3.5" />
                <span>Adicionar Linha</span>
              </button>

              <button
                type="button"
                onClick={() => {
                  setBulkRows([
                    makeBulkEntryRow(entryTypes[0]?.name),
                    makeBulkEntryRow(entryTypes[0]?.name),
                    makeBulkEntryRow(entryTypes[0]?.name),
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
                  <th className="py-2 px-2 text-left font-semibold min-w-[125px]">2. Código de Caixa</th>
                  <th className="py-2 px-2 text-left font-semibold min-w-[170px]">3. Descrição (Planilha)</th>
                  <th className="py-2 px-2 text-left font-semibold w-20">4. Unid.</th>
                  <th className="py-2 px-2 text-right font-semibold w-24">5. Qtd. Ent. *</th>
                  <th className="py-2 px-2 text-left font-semibold min-w-[125px]">6. Tipo *</th>
                  <th className="py-2 px-2 text-left font-semibold min-w-[135px]">Estoque Destino</th>
                  <th className="py-2 px-2 text-left font-semibold w-24">7. Nº Palete</th>
                  <th className="py-2 px-2 text-left font-semibold w-24">8. NF</th>
                  <th className="py-2 px-2 text-left font-semibold min-w-[130px]">9. EAN</th>
                  <th className="py-2 px-2 text-left font-semibold min-w-[200px]">Produto / Conv. (CX + UN)</th>
                  <th className="py-2 px-2 text-left font-semibold w-28">Vencimento</th>
                  <th className="py-2 px-2 text-left font-semibold min-w-[215px]">Status</th>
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

                    const updateField = (field: keyof BulkEntryRow, value: string) => {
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
                            value={r.entryDate}
                            onChange={(e) => updateField('entryDate', e.target.value)}
                            placeholder="DD/MM/AAAA"
                            className="w-full px-2 py-1.5 font-mono border border-slate-200 rounded bg-white focus:border-blue-600 focus:outline-none"
                          />
                        </td>
                        <td className="p-1">
                          <input
                            value={r.entryCode}
                            onChange={(e) => updateField('entryCode', e.target.value)}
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
                            placeholder={ev.product?.entryUnit || 'UN'}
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
                          <select
                            value={r.entryType}
                            onChange={(e) => updateField('entryType', e.target.value)}
                            className="w-full px-2 py-1.5 border border-slate-200 rounded bg-white focus:border-blue-600 focus:outline-none"
                          >
                            {entryTypes.map((t) => (
                              <option key={t.id} value={t.name}>
                                {t.name}
                              </option>
                            ))}
                            {!entryTypes.some((t) => t.name.toLowerCase() === r.entryType.toLowerCase()) &&
                              r.entryType && <option value={r.entryType}>{r.entryType}</option>}
                          </select>{isReturnType(r.entryType)&&<ReturnFields value={r} label={`ITEM ${r.invoiceNumber||r.entryCode||r.tempId}`} onChange={patch=>setBulkRows(old=>old.map(row=>row.tempId===r.tempId?{...row,...patch}:row))}/>}
                        </td>
                        <td className="p-1">
                          <span
                            className={`inline-block px-2 py-1 text-[11px] font-medium border rounded whitespace-nowrap ${
                              ev.pool === 'improper'
                                ? 'text-amber-800 bg-amber-50 border-amber-200'
                                : ev.pool === 'resale'
                                ? 'text-indigo-800 bg-indigo-50 border-indigo-200'
                                : 'text-slate-700 bg-slate-50 border-slate-200'
                            }`}
                          >
                            {getStockPoolLabel(ev.pool)}
                          </span>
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
                              <div className="font-mono text-[11px] text-blue-700">
                                {ev.convertedUnits > 0
                                  ? formatBoxesAndUnits(
                                      ev.convertedUnits,
                                      ev.product.qtyPerBox,
                                      ev.product.stockUnit,
                                      ev.product.entryUnit
                                    )
                                  : `Fator: ${formatQty(ev.product.qtyPerBox)}`}
                              </div>
                            </div>
                          ) : (
                            <span className="text-slate-400">-</span>
                          )}
                        </td>
                        <td className="p-1">
                          <input
                            value={r.expiryDate}
                            onChange={(e) => updateField('expiryDate', e.target.value)}
                            placeholder="DD/MM/AAAA"
                            className="w-full px-2 py-1.5 font-mono border border-slate-200 rounded bg-white focus:border-blue-600 focus:outline-none"
                          />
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
                                  Válida ({ev.identification.identifiedBy === 'ean' ? 'via EAN' : 'via Código'})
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
                                prev.length > 1 ? prev.filter((item) => item.tempId !== r.tempId) : [makeBulkEntryRow()]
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
                  ? 'Salvando Entradas...'
                  : bulkEvaluated.errorCount > 0
                  ? `Salvar Registros Válidos (${bulkEvaluated.validCount})`
                  : `SALVAR TODAS AS ENTRADAS (${bulkEvaluated.validCount})`}
              </span>
            </button>
          </div>

          <ErrorDetailsModal detail={detailModalPayload} onClose={() => setDetailRowId(null)} />
        </div>
      )}

      {/* TAB 2: SINGLE ENTRY FORM (ENTRADA DIRETA SEM XML) */}
      {tab === 'single' && canEdit && (
        <div className="bg-white border border-slate-200 rounded-lg p-6">
          <div className="mb-4 pb-3 border-b border-slate-200 flex flex-wrap items-center justify-between gap-2">
            <div>
              <h2 className="font-display text-base font-semibold text-slate-900">
                Entrada Direta — Lançamento Individual (Sem XML)
              </h2>
              <p className="text-xs text-slate-500 mt-0.5">
                Efetivação imediata no estoque selecionado como <strong className="text-emerald-700">CONCLUÍDA – ENTRADA DIRETA</strong> (não entra na fila de conferência).
              </p>
            </div>
          </div>

          <form onSubmit={handleSaveSingle} className="grid grid-cols-1 md:grid-cols-3 gap-4">
            <div className="space-y-1">
              <label className="block text-xs font-medium text-slate-700">Data da entrada *</label>
              <input
                type="date"
                required
                value={single.entryDate}
                onChange={(e) => setSingle({ ...single, entryDate: e.target.value })}
                className="w-full px-3 py-2 text-sm font-mono border border-slate-300 rounded-md"
              />
            </div>

            <div className="space-y-1">
              <label className="block text-xs font-medium text-slate-700">EAN (prioritário)</label>
              <input
                list="entry-eans-list"
                value={single.ean}
                onChange={(e) =>
                  setSingle({
                    ...single,
                    ean: e.target.value,
                    unitUsed: null,
                  })
                }
                placeholder="Digite ou bipe o EAN"
                className="w-full px-3 py-2 text-sm font-mono border border-slate-300 rounded-md"
              />
              <datalist id="entry-eans-list">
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
              <label className="block text-xs font-medium text-slate-700">Código de Caixa</label>
              <input
                list="entry-codes-list"
                value={single.entryCode}
                onChange={(e) =>
                  setSingle({
                    ...single,
                    entryCode: e.target.value,
                    unitUsed: null,
                  })
                }
                placeholder="Opcional se informar EAN"
                className="w-full px-3 py-2 text-sm font-mono border border-slate-300 rounded-md"
              />
              <datalist id="entry-codes-list">
                {products
                  .filter((p) => p.entryCode)
                  .map((p) => (
                    <option key={p.id} value={p.entryCode}>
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
                    : 'Produto não localizado'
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
              <label className="block text-xs font-medium text-slate-700">Unidade de entrada</label>
              <input
                value={singleUnitInputValue}
                placeholder={singleProduct?.entryUnit || 'UN'}
                onChange={(e) => setSingle({ ...single, unitUsed: e.target.value.toUpperCase() })}
                className="w-full px-3 py-2 text-sm font-mono border border-slate-300 rounded-md"
              />
            </div>

            <div className="space-y-1">
              <label className="block text-xs font-medium text-slate-700">Quantidade recebida *</label>
              <input
                required
                type="number"
                step="any"
                min="0.0001"
                value={single.originalQty}
                onChange={(e) => setSingle({ ...single, originalQty: e.target.value })}
                className="w-full px-3 py-2 text-sm font-mono border border-slate-300 rounded-md"
              />
            </div>

            <div className="space-y-1">
              <label className="block text-xs font-medium text-slate-700">Conversão automática para estoque</label>
              <div className="px-3 py-2 text-xs font-mono bg-blue-50 border border-blue-200 rounded-md text-blue-800 flex items-center justify-between gap-2">
                <span>Fator: {singleConv.factor || '-'}</span>
                <strong>
                  {singleProduct && singleConv.convertedUnits > 0
                    ? formatBoxesAndUnits(
                        singleConv.convertedUnits,
                        singleProduct.qtyPerBox,
                        singleProduct.stockUnit,
                        singleProduct.entryUnit
                      )
                    : `0 ${singleProduct?.stockUnit || 'CX'}`}
                </strong>
              </div>
            </div>

            <div className="space-y-1">
              <label className="block text-xs font-medium text-slate-700">Lote (opcional)</label>
              <input
                value={single.lotNumber}
                onChange={(e) => setSingle({ ...single, lotNumber: e.target.value })}
                placeholder="Ex: L2026A"
                className="w-full px-3 py-2 text-sm font-mono border border-slate-300 rounded-md"
              />
            </div>

            <div className="space-y-1">
              <label className="block text-xs font-medium text-slate-700">Data de vencimento (opcional)</label>
              <input
                type="date"
                value={single.expiryDate}
                onChange={(e) => setSingle({ ...single, expiryDate: e.target.value })}
                className="w-full px-3 py-2 text-sm font-mono border border-slate-300 rounded-md"
              />
            </div>

            <div className="space-y-1">
              {isReturnType(single.entryType)&&<ReturnFields value={single} label="ENTRADA INDIVIDUAL" onChange={patch=>setSingle(f=>({...f,...patch}))}/>}
              <label className="block text-xs font-medium text-slate-700">Tipo de entrada *</label>
              <select
                value={single.entryType}
                onChange={(e) => {
                  const nextType = e.target.value;
                  setSingle({
                    ...single,
                    entryType: nextType,
                    stockPool: resolveEntryStockPoolFrontend(nextType, entryTypes),
                  });
                }}
                className="w-full px-3 py-2 text-sm border border-slate-300 rounded-md bg-white"
              >
                {entryTypes.map((t) => (
                  <option key={t.id} value={t.name}>
                    {t.name}{' '}
                    {t.stockPool === 'improper'
                      ? '(Estoque Impróprios)'
                      : t.stockPool === 'resale'
                      ? '(Estoque GDA)'
                      : ''}
                  </option>
                ))}
              </select>
            </div>

            <div className="space-y-1">
              <label className="block text-xs font-medium text-slate-700">Estoque de Destino *</label>
              <select
                value={single.stockPool}
                onChange={(e) => setSingle({ ...single, stockPool: e.target.value as StockPool })}
                className={`w-full px-3 py-2 text-sm border rounded-md font-semibold bg-white ${
                  singlePool === 'improper'
                    ? 'border-amber-400 text-amber-900'
                    : singlePool === 'resale'
                    ? 'border-indigo-400 text-indigo-900'
                    : 'border-slate-300 text-slate-900'
                }`}
              >
                <option value="normal">Estoque Normal</option>
                <option value="resale">Estoque GDA</option>
                <option value="improper">Estoque de Impróprios</option>
              </select>
              {singleProduct && (
                <p className="text-[11px] text-slate-500 font-mono">
                  Saldos: Normal{' '}
                  {formatBoxesAndUnits(
                    singleProduct.currentBalanceUnits ??
                      unitsFromBoxes(singleProduct.currentBalance, singleProduct.qtyPerBox),
                    singleProduct.qtyPerBox,
                    singleProduct.stockUnit,
                    singleProduct.entryUnit,
                    false
                  )}{' '}
                  · Estoque GDA{' '}
                  {formatBoxesAndUnits(
                    singleProduct.resaleBalanceUnits ??
                      unitsFromBoxes(singleProduct.resaleBalance ?? 0, singleProduct.qtyPerBox),
                    singleProduct.qtyPerBox,
                    singleProduct.stockUnit,
                    singleProduct.entryUnit,
                    false
                  )}{' '}
                  · Impróprios{' '}
                  {formatBoxesAndUnits(
                    singleProduct.improperBalanceUnits ??
                      unitsFromBoxes(singleProduct.improperBalance, singleProduct.qtyPerBox),
                    singleProduct.qtyPerBox,
                    singleProduct.stockUnit,
                    singleProduct.entryUnit,
                    false
                  )}
                </p>
              )}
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
            </div>

            <div className="space-y-1">
              <label className="block text-xs font-medium text-slate-700">Número da Nota Fiscal</label>
              <input
                value={single.invoiceNumber}
                onChange={(e) => setSingle({ ...single, invoiceNumber: e.target.value })}
                placeholder="Ex: 17744"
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

            <div className="md:col-span-3 flex justify-end pt-2">
              <button
                type="submit"
                disabled={savingSingle}
                className="px-5 py-2 text-sm font-medium text-white bg-blue-700 hover:bg-blue-800 rounded-md flex items-center gap-2 disabled:opacity-60"
              >
                <Save className="w-4 h-4" />
                <span>{savingSingle ? 'Registrando...' : 'Confirmar Entrada'}</span>
              </button>
            </div>
          </form>
        </div>
      )}

      {/* TAB 3: ENTRIES HISTORY */}
      {tab === 'history' && (
        <div className="bg-white border border-slate-200 rounded-lg overflow-hidden">
          <div className="overflow-x-auto">
            <table className="w-full text-xs">
              <thead className="bg-slate-50 border-b border-slate-200 text-slate-600">
                <tr>
                  <th className="py-2.5 px-3 text-left font-semibold">Data</th>
                  <th className="py-2.5 px-3 text-left font-semibold">Código de Caixa</th>
                  <th className="py-2.5 px-3 text-left font-semibold">EAN</th>
                  <th className="py-2.5 px-3 text-left font-semibold">Produto</th>
                  <th className="py-2.5 px-3 text-right font-semibold">Qtd. Orig.</th>
                  <th className="py-2.5 px-3 text-right font-semibold">Fator</th>
                  <th className="py-2.5 px-3 text-right font-semibold">Conv. (CX)</th>
                  <th className="py-2.5 px-3 text-left font-semibold">Vencimento</th>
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
                    <td colSpan={13} className="py-8 text-center text-slate-400">
                      Carregando histórico...
                    </td>
                  </tr>
                ) : entries.length === 0 ? (
                  <tr>
                    <td colSpan={13} className="py-10 text-center text-slate-400">
                      Nenhuma entrada registrada ainda.
                    </td>
                  </tr>
                ) : (
                  entries.map((ent) => {
                    const entProd = productsById.get(ent.productId);
                    const qtyPerBox = entProd?.qtyPerBox ?? (ent.conversionFactor > 1 ? ent.conversionFactor : 1);
                    const totalUnits = ent.convertedUnits ?? unitsFromBoxes(ent.convertedQty, qtyPerBox);
                    return (
                    <tr key={ent.id} className={ent.status === 'Estornada' ? 'bg-slate-50 text-slate-400' : 'hover:bg-slate-50'}>
                      <td className="py-2.5 px-3 font-mono tabular-nums whitespace-nowrap">{formatDateBR(ent.registeredDate || ent.entryDate)}</td>
                      <td className="py-2.5 px-3 font-mono">{ent.entryCodeSnapshot || '-'}</td>
                      <td className="py-2.5 px-3 font-mono text-slate-600">{ent.eanSnapshot || '-'}</td>
                      <td className="py-2.5 px-3 font-medium text-slate-900">{ent.productNameSnapshot}</td>
                      <td className="py-2.5 px-3 text-right font-mono tabular-nums whitespace-nowrap">
                        {formatQty(ent.originalQty)} {ent.unitUsed}
                      </td>
                      <td className="py-2.5 px-3 text-right font-mono tabular-nums">{formatQty(ent.conversionFactor)}</td>
                      <td className="py-2.5 px-3 text-right font-mono font-semibold tabular-nums text-emerald-700 whitespace-nowrap">
                        +{formatBoxesAndUnits(
                          totalUnits,
                          qtyPerBox,
                          entProd?.stockUnit || 'CX',
                          entProd?.entryUnit || 'UN',
                          false
                        )}
                      </td>
                      <td className="py-2.5 px-3 font-mono tabular-nums whitespace-nowrap">
                        <div>{formatDateBR(ent.expiryDate)}</div>
                        {ent.lotNumber && (
                          <div className="text-[11px] text-slate-500">Lote: {ent.lotNumber}</div>
                        )}
                      </td>
                      <td className="py-2.5 px-3 whitespace-nowrap">
                        {ent.entryType}
                        {ent.isReturn&&<div className="text-xs text-amber-900">REF.: {ent.returnReference} · {ent.returnReason} · {ent.returnToStock?'RETORNO AO ESTOQUE':'SEM RETORNO AO ESTOQUE'}</div>}
                        {ent.stockPool === 'improper' ? (
                          <span className="text-amber-700 font-medium"> · Impróprios</span>
                        ) : ent.stockPool === 'resale' ? (
                          <span className="text-indigo-700 font-medium"> · Estoque GDA</span>
                        ) : (
                          <span className="text-slate-500"> · {getStockPoolShortLabel(ent.stockPool)}</span>
                        )}
                      </td>
                      <td className="py-2.5 px-3 font-mono">{formatPalletLabel(ent.positionCode)}</td>
                      <td className="py-2.5 px-3 font-mono">{ent.invoiceNumber || '-'}</td>
                      <td className="py-2.5 px-3">
                        <div className="flex flex-col items-start gap-0.5">
                          {ent.status === 'Confirmada' ? (
                            <span className="text-emerald-700 font-medium">
                              {ent.conferenceStatus ||
                                (ent.entryModality === 'direta'
                                  ? 'CONCLUÍDA – ENTRADA DIRETA'
                                  : ent.entryModality === 'conferencia'
                                  ? 'CONCLUÍDA (Conferida)'
                                  : 'Confirmada')}
                            </span>
                          ) : (
                            <span className="text-red-600 font-medium" title={ent.reversalReason}>
                              Estornada
                            </span>
                          )}
                          {(ent.isEdited || ent.editedBy || (ent.editCount ?? 0) > 0) && (
                            <span
                              title={`Editado por ${ent.editedBy || 'Administrador'}${ent.editedAt ? ` em ${formatDateTimeBR(ent.editedAt)}` : ''}${ent.lastEditReason ? ` · Motivo: ${ent.lastEditReason}` : ''}`}
                              className="text-[10px] font-medium text-blue-700 bg-blue-50 border border-blue-200 rounded px-1.5 py-0.5 whitespace-nowrap"
                            >
                              Editado{(ent.editCount ?? 0) > 1 ? ` (${ent.editCount}x)` : ''}
                            </span>
                          )}
                        </div>
                      </td>
                      {canEdit && (
                        <td className="py-2.5 px-3 text-right whitespace-nowrap">
                          {ent.status === 'Confirmada' && (
                            <div className="inline-flex items-center gap-1">
                              {isAdmin && (
                                <>
                                  <button
                                    type="button"
                                    onClick={() => setFullEditTarget(ent)}
                                    title="Editar todos os dados deste lançamento"
                                    className="inline-flex items-center gap-1 px-2 py-1 text-xs font-medium text-blue-700 hover:bg-blue-50 rounded"
                                  >
                                    <Pencil className="w-3.5 h-3.5" />
                                    <span>Editar</span>
                                  </button>
                                  <button
                                    type="button"
                                    onClick={() => openEditModal(ent)}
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
                                onClick={() => setReverseTarget(ent)}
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
        title="Estornar Entrada de Estoque"
        description={
          reverseTarget
            ? `Deseja estornar a entrada de ${formatQty(reverseTarget.convertedQty)} CX de "${reverseTarget.productNameSnapshot}"${reverseTarget.positionCode ? ` no ${formatPalletLabel(reverseTarget.positionCode)}` : ''}? O saldo e o lote correspondente serão revertidos.`
            : ''
        }
        confirmLabel="Confirmar Estorno"
        variant="danger"
        requireReason
        reasonPlaceholder="Informe o motivo do estorno (obrigatório para auditoria)..."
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
                  Ajustar Entrada (Quantidade / Unidade)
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
                    list="edit-entry-units-list"
                    required
                    value={editUnit}
                    onChange={(e) => setEditUnit(e.target.value.toUpperCase())}
                    placeholder="Ex: UN, CX, FD"
                    className="w-full px-3 py-2 text-sm font-mono border border-slate-300 rounded-md focus:outline-none focus:ring-2 focus:ring-blue-600"
                  />
                  <datalist id="edit-entry-units-list">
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

      <EntryFullEditModal
        entry={fullEditTarget}
        products={products}
        positions={positions}
        entryTypes={entryTypes}
        units={units}
        onClose={() => setFullEditTarget(null)}
        onSaved={bumpRevision}
        notify={notify}
      />
    </div>
  );
}
