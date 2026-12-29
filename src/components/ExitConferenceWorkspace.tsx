import React, { useState, useEffect, useCallback, useMemo, useRef } from 'react';
import {
  ScanBarcode,
  Camera,
  CheckCircle2,
  AlertTriangle,
  XCircle,
  Clock,
  Undo2,
  SlidersHorizontal,
  Pencil,
  Trash2,
  History,
  Plus,
  Upload,
  RefreshCw,
  Layers,
  ShieldCheck,
  X,
  Save,
  PackagePlus,
  Link2,
  Calendar,
} from 'lucide-react';
import { apiFetch } from '../utils/api';
import { useAuth } from '../context/AuthContext';
import { formatDateBR, formatDateTimeBR, formatQty, normalizePositionCode, parseNumberBR } from '../utils/formatters';
import { getStockPoolShortLabel } from '../utils/productIdentification';
import { BarcodeCameraScanner } from './BarcodeCameraScanner';
import { ConfirmModal } from './ConfirmModal';
import {
  QuickProductRegisterModal,
  type QuickProductInitialValues,
} from './QuickProductRegisterModal';
import type {
  CategoryItem,
  ExitConferenceCounts,
  ExitConferenceDetail,
  ExitConferenceItem,
  ExitConferenceSummary,
  MovementTypeItem,
  StockPool,
  StockSummaryItem,
  UnitItem,
} from '../types/wms';

interface ExitConferenceWorkspaceProps {
  initialConferenceId?: string | null;
  products?: StockSummaryItem[];
  categories?: CategoryItem[];
  units?: UnitItem[];
  exitTypes?: MovementTypeItem[];
  onProductRegistered?: (product: StockSummaryItem) => void;
  onCountsChange?: (counts: ExitConferenceCounts) => void;
  onFinalized?: () => void;
  onStockCommitted?: () => void;
  compactHeader?: boolean;
}

const FALLBACK_UNITS = ['UN', 'CX', 'FD', 'PCT', 'KG', 'LT', 'DP', 'SC'];

function normalizeDigitsOnly(raw: string): string {
  const digits = String(raw || '').replace(/\D/g, '');
  return digits.replace(/^0+/, '') || digits;
}

function clientItemMatchesCode(item: ExitConferenceItem, rawCode: string): boolean {
  const codeUpper = String(rawCode || '').trim().toUpperCase();
  if (!codeUpper) return false;
  const candidates = [item.ean, item.xmlProductCode, item.exitCode, item.entryCode]
    .map((v) => String(v || '').trim().toUpperCase())
    .filter(Boolean);
  if (candidates.includes(codeUpper)) return true;

  const scannedDigits = normalizeDigitsOnly(codeUpper);
  if (scannedDigits && scannedDigits.length >= 8) {
    const itemEanDigits = normalizeDigitsOnly(item.ean || '');
    if (itemEanDigits && itemEanDigits === scannedDigits) return true;
  }
  return false;
}

function itemStatusBadge(item: ExitConferenceItem) {
  if (item.status === 'CONFERIDO') {
    return (
      <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[11px] font-bold bg-emerald-100 text-emerald-800">
        <CheckCircle2 className="w-3.5 h-3.5" />
        CONFERIDO
      </span>
    );
  }
  if (item.status === 'FALTAM') {
    return (
      <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[11px] font-bold bg-amber-100 text-amber-900">
        <AlertTriangle className="w-3.5 h-3.5" />
        FALTAM {formatQty(item.remainingQty)} {item.xmlUnit}
      </span>
    );
  }
  if (item.status === 'EXCESSO') {
    return (
      <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[11px] font-bold bg-red-100 text-red-800">
        <XCircle className="w-3.5 h-3.5" />
        EXCESSO DE {formatQty(item.excessQty)} {item.xmlUnit}
      </span>
    );
  }
  return (
    <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[11px] font-bold bg-slate-100 text-slate-700">
      <Clock className="w-3.5 h-3.5" />
      PENDENTE
    </span>
  );
}

export function ExitConferenceWorkspace({
  initialConferenceId,
  products: propProducts,
  categories: propCategories,
  units: propUnits,
  exitTypes: propExitTypes,
  onProductRegistered,
  onCountsChange,
  onFinalized,
  onStockCommitted,
  compactHeader = false,
}: ExitConferenceWorkspaceProps) {
  const { user, notify, bumpRevision } = useAuth();
  const canManageStructure = user?.role === 'admin' || user?.role === 'operador';
  const canScan = user?.role === 'admin' || user?.role === 'operador' || user?.role === 'conferente';
  const isAdmin = user?.role === 'admin';

  const [scope, setScope] = useState<'queue' | 'completed' | 'all'>('queue');
  const [conferences, setConferences] = useState<ExitConferenceSummary[]>([]);
  const [counts, setCounts] = useState<ExitConferenceCounts>({
    awaitingConference: 0,
    inConference: 0,
    withDivergence: 0,
    readyToFinalize: 0,
    completed: 0,
    queueTotal: 0,
  });
  const [loadingList, setLoadingList] = useState(true);
  const [loadSearchQuery, setLoadSearchQuery] = useState('');
  const [selectedId, setSelectedId] = useState<string>(initialConferenceId || '');
  const [detail, setDetail] = useState<ExitConferenceDetail | null>(null);
  const [loadingDetail, setLoadingDetail] = useState(false);

  // View filter inside open conference: 'ALL' or invoiceKey
  const [nfFilter, setNfFilter] = useState<string>('ALL');

  // Scanner state
  const scannerSectionRef = useRef<HTMLDivElement>(null);
  const scanInputRef = useRef<HTMLInputElement>(null);
  const qtyInputRef = useRef<HTMLInputElement>(null);
  const expiryInputRef = useRef<HTMLInputElement>(null);
  const [selectedScanItemId, setSelectedScanItemId] = useState<string>('');
  const [barcodeReadValidated, setBarcodeReadValidated] = useState<boolean>(false);
  const [scanCode, setScanCode] = useState('');
  const [scanQty, setScanQty] = useState('1');
  const [scanUnit, setScanUnit] = useState('__STOCK__');
  const [scanExpiryDate, setScanExpiryDate] = useState('');
  const [scanning, setScanning] = useState(false);
  const [cameraOpen, setCameraOpen] = useState(false);
  const [lastScanFeedback, setLastScanFeedback] = useState<{
    ok: boolean;
    title: string;
    subtitle: string;
    status?: ExitConferenceItem['status'];
  } | null>(null);

  // Count adjust modal
  const [adjustTarget, setAdjustTarget] = useState<ExitConferenceItem | null>(null);
  const [adjustNewQty, setAdjustNewQty] = useState('');
  const [adjustReason, setAdjustReason] = useState('');
  const [savingAdjust, setSavingAdjust] = useState(false);

  // Item scan history modal
  const [historyItem, setHistoryItem] = useState<ExitConferenceItem | null>(null);

  // Edit item modal (pre-finalization)
  const [editTarget, setEditTarget] = useState<ExitConferenceItem | null>(null);
  const [editForm, setEditForm] = useState({
    xmlProductCode: '',
    xmlDescription: '',
    ean: '',
    xmlUnit: 'UN',
    xmlQty: '1',
    expiryDate: '',
    lotNumber: '',
    exitType: 'Venda',
    stockPool: 'normal' as StockPool,
    positionCode: '',
  });
  const [savingEdit, setSavingEdit] = useState(false);

  // Add manual item modal (in-progress conference)
  const [addManualOpen, setAddManualOpen] = useState(false);
  const [manualSearch, setManualSearch] = useState('');
  const [manualProductId, setManualProductId] = useState('');
  const [manualQty, setManualQty] = useState('1');
  const [manualUnit, setManualUnit] = useState('UN');
  const [manualInvKey, setManualInvKey] = useState('MANUAL');
  const [addingManual, setAddingManual] = useState(false);

  // Add new XML(s) to live conference
  const addXmlFileRef = useRef<HTMLInputElement>(null);
  const [addingXmlModal, setAddingXmlModal] = useState<{
    invoices: Array<Record<string, unknown>>;
    items: Array<{
      localId: string;
      invoiceKey: string;
      invoiceNumber: string;
      accessKey: string;
      issueDate: string;
      recipientName: string;
      fileName: string;
      nItem: number;
      productId: string;
      xmlProductCode: string;
      xmlDescription: string;
      ean: string;
      xmlUnit: string;
      xmlQty: number;
      lotNumber: string;
      manufactureDate: string;
      expiryDate: string;
    }>;
  } | null>(null);
  const [submittingAddXml, setSubmittingAddXml] = useState(false);
  const [quickRegItemLocalId, setQuickRegItemLocalId] = useState<string | null>(null);
  const [quickRegInitial, setQuickRegInitial] = useState<QuickProductInitialValues | null>(null);

  // Finalize state & admin overrides
  const [confirmFinalizeOpen, setConfirmFinalizeOpen] = useState(false);
  const [finalizing, setFinalizing] = useState(false);
  const [allowNegativeOverride, setAllowNegativeOverride] = useState(false);
  const [negativeJustification, setNegativeJustification] = useState('');
  const [allowExpiredOverride, setAllowExpiredOverride] = useState(false);
  const [expiredJustification, setExpiredJustification] = useState('');

  // Confirm cancel conference / remove NF
  const [confirmCancelConf, setConfirmCancelConf] = useState(false);
  const [removeNfTarget, setRemoveNfTarget] = useState<{ invoiceKey: string; invoiceNumber: string } | null>(null);

  // Fallback loaded products/config if component is rendered inside BarcodeScannerPage without props
  const [localProducts, setLocalProducts] = useState<StockSummaryItem[]>([]);
  const [localCategories, setLocalCategories] = useState<CategoryItem[]>([]);
  const [localUnits, setLocalUnits] = useState<UnitItem[]>([]);
  const [localExitTypes, setLocalExitTypes] = useState<MovementTypeItem[]>([]);

  const products = propProducts && propProducts.length > 0 ? propProducts : localProducts;
  const categories = propCategories && propCategories.length > 0 ? propCategories : localCategories;
  const units = propUnits && propUnits.length > 0 ? propUnits : localUnits;
  const exitTypes = propExitTypes && propExitTypes.length > 0 ? propExitTypes : localExitTypes;

  const unitOptions = useMemo(() => {
    const s = new Set<string>(FALLBACK_UNITS);
    for (const u of units) {
      const c = String(u.code ?? '').trim().toUpperCase();
      if (c) s.add(c);
    }
    return Array.from(s);
  }, [units]);

  useEffect(() => {
    if (!canManageStructure) return;
    if (propProducts && propProducts.length > 0) return;
    Promise.all([
      apiFetch<{ products: StockSummaryItem[] }>('/api/products?activeOnly=false').catch(() => ({ products: [] })),
      apiFetch<{ categories: CategoryItem[]; units: UnitItem[]; movementTypes: MovementTypeItem[] }>('/api/config').catch(
        () => ({ categories: [], units: [], movementTypes: [] })
      ),
    ]).then(([pRes, cRes]) => {
      setLocalProducts(pRes.products || []);
      setLocalCategories(cRes.categories || []);
      setLocalUnits(cRes.units || []);
      setLocalExitTypes((cRes.movementTypes || []).filter((t) => t.direction === 'exit'));
    });
  }, [canManageStructure, propProducts]);

  const loadList = useCallback(async () => {
    setLoadingList(true);
    try {
      const resp = await apiFetch<{ conferences: ExitConferenceSummary[]; counts: ExitConferenceCounts }>(
        `/api/exit-conferences?scope=${scope}`
      );
      setConferences(resp.conferences || []);
      setCounts(resp.counts);
      onCountsChange?.(resp.counts);
    } catch (err) {
      notify('error', err instanceof Error ? err.message : 'Erro ao carregar conferências de saída.');
    } finally {
      setLoadingList(false);
    }
  }, [scope, notify, onCountsChange]);

  const loadDetail = useCallback(
    async (confId: string) => {
      if (!confId) {
        setDetail(null);
        return;
      }
      setLoadingDetail(true);
      try {
        const resp = await apiFetch<{ conference: ExitConferenceDetail }>(`/api/exit-conferences/${confId}`);
        setDetail(resp.conference);
      } catch (err) {
        notify('error', err instanceof Error ? err.message : 'Erro ao carregar detalhes da conferência.');
      } finally {
        setLoadingDetail(false);
      }
    },
    [notify]
  );

  useEffect(() => {
    loadList();
  }, [loadList]);

  useEffect(() => {
    if (initialConferenceId) {
      setSelectedId(initialConferenceId);
    }
  }, [initialConferenceId]);

  useEffect(() => {
    if (selectedId) {
      setNfFilter('ALL');
      setSelectedScanItemId('');
      setBarcodeReadValidated(false);
      setScanCode('');
      setScanQty('1');
      setScanUnit('__STOCK__');
      setScanExpiryDate('');
      loadDetail(selectedId);
    } else {
      setDetail(null);
    }
  }, [selectedId, loadDetail]);

  const visibleItems = useMemo(() => {
    if (!detail) return [];
    if (nfFilter === 'ALL') return detail.items;
    return detail.items.filter((it) => it.invoiceKey === nfFilter);
  }, [detail, nfFilter]);

  const selectedScanItem = useMemo(() => {
    if (!detail || !selectedScanItemId) return null;
    return detail.items.find((it) => it.itemId === selectedScanItemId) ?? null;
  }, [detail, selectedScanItemId]);

  const handleSelectProductToRead = (item: ExitConferenceItem) => {
    if (!detail || detail.committed) return;
    if (selectedScanItemId === item.itemId && !barcodeReadValidated && !scanCode) {
      setSelectedScanItemId('');
      setBarcodeReadValidated(false);
      setScanCode('');
      setScanUnit('__STOCK__');
      setScanExpiryDate('');
      return;
    }
    setSelectedScanItemId(item.itemId);
    setBarcodeReadValidated(false);
    setScanCode('');
    setScanQty('1');
    setScanUnit(item.stockUnit || 'CX');
    setScanExpiryDate(item.expiryDate || '');
    setLastScanFeedback({
      ok: true,
      title: `Produto selecionado para leitura: ${item.xmlDescription} (NF ${item.invoiceNumber})`,
      subtitle: `Passo 1: Leia o código de barras (${item.ean || item.xmlProductCode || '-'}) no leitor ou câmera. Depois digite a quantidade e a data de vencimento.`,
      status: item.status,
    });
    scannerSectionRef.current?.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
    setTimeout(() => scanInputRef.current?.focus(), 80);
  };

  const handleBarcodeReadStep = (codeRaw: string) => {
    if (!detail || detail.committed) return;
    const trimmed = codeRaw.trim();
    if (!trimmed) {
      notify('error', 'Leia ou digite o código de barras do produto.');
      return;
    }
    setCameraOpen(false);

    if (selectedScanItem) {
      if (!clientItemMatchesCode(selectedScanItem, trimmed)) {
        const expectedLabel =
          selectedScanItem.ean || selectedScanItem.xmlProductCode || selectedScanItem.exitCode || '-';
        const errMsg = `O código de barras lido ("${trimmed}") não corresponde ao produto selecionado "${selectedScanItem.xmlDescription}" (Esperado: ${expectedLabel}).`;
        setLastScanFeedback({
          ok: false,
          title: 'ALERTA — Código diferente do produto selecionado',
          subtitle: errMsg,
        });
        notify('error', errMsg);
        setScanCode('');
        setBarcodeReadValidated(false);
        setTimeout(() => scanInputRef.current?.focus(), 50);
        return;
      }

      setScanCode(trimmed);
      setBarcodeReadValidated(true);
      setScanUnit((prev) => prev || selectedScanItem.stockUnit || 'CX');
      setScanExpiryDate((prev) => prev || selectedScanItem.expiryDate || '');
      setLastScanFeedback({
        ok: true,
        title: `Código de barras validado: ${selectedScanItem.xmlDescription} (NF ${selectedScanItem.invoiceNumber})`,
        subtitle: `Passo 2: Digite a Quantidade (faltam ${formatQty(selectedScanItem.remainingQty)} ${selectedScanItem.xmlUnit}), informe a Data de Vencimento (opcional) e confirme.`,
        status: selectedScanItem.status,
      });
      setTimeout(() => {
        qtyInputRef.current?.focus();
        qtyInputRef.current?.select();
      }, 60);
      return;
    }

    // No product pre-selected: find matching item in visibleItems or detail.items
    const pool = visibleItems.length > 0 ? visibleItems : detail.items;
    const candidates = pool.filter((it) => clientItemMatchesCode(it, trimmed));
    if (candidates.length === 0) {
      // Trigger server scan so unexpected product in load is logged and alerted
      void executeScan(trimmed);
      return;
    }

    const matched =
      candidates.find((it) => it.status === 'PENDENTE' || it.status === 'FALTAM') ??
      candidates[candidates.length - 1];

    setSelectedScanItemId(matched.itemId);
    setScanCode(trimmed);
    setBarcodeReadValidated(true);
    setScanUnit(matched.stockUnit || 'CX');
    setScanExpiryDate((prev) => prev || matched.expiryDate || '');
    setLastScanFeedback({
      ok: true,
      title: `Produto identificado: ${matched.xmlDescription} (NF ${matched.invoiceNumber})`,
      subtitle: `Passo 2: Digite a Quantidade (faltam ${formatQty(matched.remainingQty)} ${matched.xmlUnit}), informe a Data de Vencimento (opcional) e clique em Confirmar Leitura.`,
      status: matched.status,
    });
    setTimeout(() => {
      qtyInputRef.current?.focus();
      qtyInputRef.current?.select();
    }, 60);
  };

  const executeScan = async (
    codeRaw: string,
    explicitItemId?: string,
    qtyOverride?: number,
    expiryOverride?: string,
    skipCodeValidation?: boolean
  ) => {
    if (!detail || detail.committed) return;
    const trimmed = codeRaw.trim();
    const targetItemId = explicitItemId ?? (selectedScanItemId || undefined);
    if (!trimmed && !targetItemId) {
      notify('error', 'Leia o código de barras do produto antes de confirmar.');
      return;
    }
    const qtyVal = qtyOverride !== undefined ? qtyOverride : parseNumberBR(scanQty || '1');
    if (!Number.isFinite(qtyVal) || qtyVal <= 0) {
      notify('error', 'Informe uma quantidade válida maior que zero.');
      return;
    }
    const expiryVal = expiryOverride !== undefined ? expiryOverride.trim() : scanExpiryDate.trim();

    setScanning(true);
    try {
      const resp = await apiFetch<{
        conference: ExitConferenceDetail;
        matchedItem: ExitConferenceItem;
      }>(`/api/exit-conferences/${detail.id}/scan`, {
        method: 'POST',
        body: JSON.stringify({
          scannedCode: trimmed,
          itemId: targetItemId,
          invoiceKey: nfFilter !== 'ALL' ? nfFilter : undefined,
          qty: qtyVal,
          unitUsed: scanUnit || undefined,
          expiryDate: expiryVal || undefined,
          validateCodeForItem: !skipCodeValidation,
        }),
      });

      setDetail(resp.conference);
      setScanCode('');
      setBarcodeReadValidated(false);
      setScanQty('1');
      setScanExpiryDate('');
      const m = resp.matchedItem;
      if (m.status === 'CONFERIDO') {
        setSelectedScanItemId('');
        setScanUnit('__STOCK__');
      } else {
        setSelectedScanItemId(m.itemId);
        setScanUnit(m.stockUnit || 'CX');
      }
      const expiryBadge = expiryVal ? ` · Validade: ${formatDateBR(expiryVal)}` : '';
      setLastScanFeedback({
        ok: m.status !== 'EXCESSO',
        title: `${m.xmlDescription} (NF ${m.invoiceNumber})${expiryBadge}`,
        subtitle:
          m.status === 'CONFERIDO'
            ? `CONFERIDO! ${formatQty(m.countedQty)} / ${formatQty(m.xmlQty)} ${m.xmlUnit}. Selecione o próximo produto em "Ler Produto".`
            : m.status === 'FALTAM'
            ? `Conferido ${formatQty(m.countedQty)} / ${formatQty(m.xmlQty)} ${m.xmlUnit} · FALTAM ${formatQty(m.remainingQty)} ${m.xmlUnit}`
            : `ATENÇÃO: QUANTIDADE ACIMA DA PREVISTA! EXCESSO DE ${formatQty(m.excessQty)} ${m.xmlUnit} (${formatQty(m.countedQty)} / ${formatQty(m.xmlQty)} ${m.xmlUnit})`,
        status: m.status,
      });
      if (m.status === 'EXCESSO') {
        notify(
          'warning',
          `ALERTA DE EXCESSO: "${m.xmlDescription}" ultrapassou a quantidade prevista na carga (+${formatQty(m.excessQty)} ${m.xmlUnit}).`
        );
      } else {
        notify(
          'success',
          `Leitura registrada: +${formatQty(qtyVal)} ${scanUnit==='__STOCK__' ? m.stockUnit : scanUnit || m.xmlUnit} em "${m.xmlDescription}"${expiryBadge}.`
        );
      }
      loadList();
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Produto não previsto nesta carga.';
      setLastScanFeedback({ ok: false, title: `ALERTA — Código "${trimmed}"`, subtitle: msg });
      notify('error', msg);
      // Refresh conference detail so unexpectedScans list updates immediately
      void loadDetail(detail.id);
      void loadList();
    } finally {
      setScanning(false);
      setTimeout(() => scanInputRef.current?.focus(), 40);
    }
  };

  const handleUndoLastScan = async (item: ExitConferenceItem) => {
    if (!detail || detail.committed) return;
    try {
      const resp = await apiFetch<{ conference: ExitConferenceDetail }>(
        `/api/exit-conferences/${detail.id}/items/${item.itemId}/undo-scan`,
        { method: 'POST', body: JSON.stringify({ reason: 'Desfazer última leitura na conferência' }) }
      );
      setDetail(resp.conference);
      notify('warning', `Última leitura desfeita em "${item.xmlDescription}". Histórico preservado.`);
      loadList();
    } catch (err) {
      notify('error', err instanceof Error ? err.message : 'Não foi possível desfazer leitura.');
    }
  };

  const openAdjustModal = (item: ExitConferenceItem) => {
    setAdjustTarget(item);
    setAdjustNewQty(String(item.xmlQty));
    setAdjustReason(
      item.status === 'EXCESSO' ? 'Correção de excesso de bipagem na separação' : 'Ajuste manual na conferência'
    );
  };

  const handleSaveAdjust = async () => {
    if (!detail || !adjustTarget) return;
    const val = parseNumberBR(adjustNewQty);
    if (!Number.isFinite(val) || val < 0) {
      notify('error', 'Informe uma quantidade conferida válida (0 ou maior).');
      return;
    }
    setSavingAdjust(true);
    try {
      const resp = await apiFetch<{ conference: ExitConferenceDetail }>(
        `/api/exit-conferences/${detail.id}/items/${adjustTarget.itemId}/adjust`,
        {
          method: 'POST',
          body: JSON.stringify({
            countedQty: val,
            unitUsed: adjustTarget.xmlUnit,
            reason: adjustReason.trim() || 'Ajuste manual na conferência',
          }),
        }
      );
      setDetail(resp.conference);
      setAdjustTarget(null);
      notify('success', 'Quantidade conferida corrigida com sucesso! Histórico completo preservado.');
      loadList();
    } catch (err) {
      notify('error', err instanceof Error ? err.message : 'Erro ao corrigir quantidade.');
    } finally {
      setSavingAdjust(false);
    }
  };

  const openEditModal = (item: ExitConferenceItem) => {
    setEditTarget(item);
    setEditForm({
      xmlProductCode: item.xmlProductCode,
      xmlDescription: item.xmlDescription,
      ean: item.ean,
      xmlUnit: item.xmlUnit,
      xmlQty: String(item.xmlQty),
      expiryDate: item.expiryDate || '',
      lotNumber: item.lotNumber || '',
      exitType: item.exitType || 'Venda',
      stockPool: item.stockPool || 'normal',
      positionCode: item.positionCode || '',
    });
  };

  const handleSaveEdit = async () => {
    if (!detail || !editTarget) return;
    const qtyNum = parseNumberBR(editForm.xmlQty);
    if (!Number.isFinite(qtyNum) || qtyNum <= 0) {
      notify('error', 'A quantidade da NF deve ser maior que zero.');
      return;
    }
    setSavingEdit(true);
    try {
      const resp = await apiFetch<{ conference: ExitConferenceDetail }>(
        `/api/exit-conferences/${detail.id}/items/${editTarget.itemId}`,
        {
          method: 'PUT',
          body: JSON.stringify({
            xmlProductCode: editForm.xmlProductCode.trim(),
            xmlDescription: editForm.xmlDescription.trim(),
            ean: editForm.ean.trim(),
            xmlUnit: editForm.xmlUnit.trim().toUpperCase(),
            xmlQty: qtyNum,
            expiryDate: editForm.expiryDate.trim(),
            lotNumber: editForm.lotNumber.trim(),
            exitType: editForm.exitType,
            stockPool: editForm.stockPool,
            positionCode: normalizePositionCode(editForm.positionCode),
          }),
        }
      );
      setDetail(resp.conference);
      setEditTarget(null);
      notify('success', 'Item atualizado somente nesta conferência! Cadastro original preservado.');
      loadList();
    } catch (err) {
      notify('error', err instanceof Error ? err.message : 'Erro ao editar item.');
    } finally {
      setSavingEdit(false);
    }
  };

  const handleDeleteItem = async (item: ExitConferenceItem) => {
    if (!detail || detail.committed) return;
    try {
      const resp = await apiFetch<{ conference: ExitConferenceDetail }>(
        `/api/exit-conferences/${detail.id}/items/${item.itemId}`,
        { method: 'DELETE' }
      );
      setDetail(resp.conference);
      notify('warning', `Item "${item.xmlDescription}" removido da conferência.`);
      loadList();
    } catch (err) {
      notify('error', err instanceof Error ? err.message : 'Erro ao excluir item.');
    }
  };

  const handleRemoveInvoiceConfirmed = async () => {
    if (!detail || !removeNfTarget) return;
    try {
      const resp = await apiFetch<{ conference: ExitConferenceDetail }>(
        `/api/exit-conferences/${detail.id}/invoices/${encodeURIComponent(removeNfTarget.invoiceKey)}`,
        { method: 'DELETE' }
      );
      setDetail(resp.conference);
      if (nfFilter === removeNfTarget.invoiceKey) setNfFilter('ALL');
      setRemoveNfTarget(null);
      notify('warning', `NF ${removeNfTarget.invoiceNumber} removida da conferência.`);
      loadList();
    } catch (err) {
      notify('error', err instanceof Error ? err.message : 'Erro ao remover NF.');
    }
  };

  const handleAddManualItemSubmit = async () => {
    if (!detail) return;
    const qtyNum = parseNumberBR(manualQty);
    if (!manualProductId || !Number.isFinite(qtyNum) || qtyNum <= 0) {
      notify('error', 'Selecione um produto e informe uma quantidade maior que zero.');
      return;
    }
    setAddingManual(true);
    try {
      const resp = await apiFetch<{ conference: ExitConferenceDetail }>(
        `/api/exit-conferences/${detail.id}/items`,
        {
          method: 'POST',
          body: JSON.stringify({
            productId: manualProductId,
            xmlQty: qtyNum,
            xmlUnit: manualUnit,
            invoiceKey: manualInvKey,
            invoiceNumber: manualInvKey === 'MANUAL' ? 'MANUAL' : undefined,
          }),
        }
      );
      setDetail(resp.conference);
      setAddManualOpen(false);
      setManualProductId('');
      setManualSearch('');
      setManualQty('1');
      notify('success', 'Produto adicionado à conferência em andamento!');
      loadList();
    } catch (err) {
      notify('error', err instanceof Error ? err.message : 'Erro ao adicionar produto.');
    } finally {
      setAddingManual(false);
    }
  };

  const handleAddMoreXmlFiles = async (fileList: FileList | null) => {
    if (!detail || !fileList || fileList.length === 0) return;
    try {
      const filesPayload: Array<{ fileName: string; content: string }> = [];
      for (let i = 0; i < fileList.length; i++) {
        filesPayload.push({ fileName: fileList[i].name, content: await fileList[i].text() });
      }
      const parsed = await apiFetch<{
        invoices: Array<{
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
          duplicateConfirmed: { invoiceNumber: string } | null;
          items: Array<{
            nItem: number;
            xmlProductCode: string;
            xmlDescription: string;
            ean: string;
            xmlUnit: string;
            xmlQty: number;
            lotNumber: string;
            manufactureDate: string;
            expiryDate: string;
            matchedProduct: { id: string } | null;
          }>;
        }>;
        parseErrors: Array<{ fileName: string; error: string }>;
      }>('/api/exit-conferences/parse-xml', {
        method: 'POST',
        body: JSON.stringify({ files: filesPayload, excludeConferenceId: detail.id }),
      });

      if (parsed.parseErrors?.length) {
        notify('error', parsed.parseErrors[0].error);
      }

      const existingKeys = new Set(detail.invoices.map((i) => i.accessKey || i.invoiceKey));
      const validInvs = [];
      const flatItems = [];

      for (const inv of parsed.invoices || []) {
        if (existingKeys.has(inv.accessKey || inv.invoiceKey)) {
          notify('error', `NF ${inv.invoiceNumber} já está nesta conferência.`);
          continue;
        }
        if (inv.duplicateConfirmed) {
          notify('error', `NF ${inv.invoiceNumber} já teve saída confirmada anteriormente.`);
          continue;
        }
        validInvs.push(inv);
        for (const it of inv.items) {
          flatItems.push({
            localId: `add_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
            invoiceKey: inv.invoiceKey,
            invoiceNumber: inv.invoiceNumber,
            accessKey: inv.accessKey,
            issueDate: inv.issueDate,
            recipientName: inv.recipientName,
            fileName: inv.fileName,
            nItem: it.nItem,
            productId: it.matchedProduct?.id || '',
            xmlProductCode: it.xmlProductCode,
            xmlDescription: it.xmlDescription,
            ean: it.ean,
            xmlUnit: it.xmlUnit,
            xmlQty: it.xmlQty,
            lotNumber: it.lotNumber,
            manufactureDate: it.manufactureDate,
            expiryDate: it.expiryDate,
          });
        }
      }

      if (validInvs.length === 0) return;

      // If all items are registered, append immediately; otherwise open resolution modal
      if (flatItems.every((it) => Boolean(it.productId))) {
        const resp = await apiFetch<{ conference: ExitConferenceDetail }>(
          `/api/exit-conferences/${detail.id}/invoices`,
          {
            method: 'POST',
            body: JSON.stringify({ invoices: validInvs, items: flatItems }),
          }
        );
        setDetail(resp.conference);
        notify('success', `${validInvs.length} nova(s) NF(s) adicionada(s) à Carga Nº ${detail.loadNumber || '-'}!`);
        loadList();
      } else {
        setAddingXmlModal({ invoices: validInvs, items: flatItems });
      }
    } catch (err) {
      notify('error', err instanceof Error ? err.message : 'Erro ao importar XML adicional.');
    } finally {
      if (addXmlFileRef.current) addXmlFileRef.current.value = '';
    }
  };

  const handleConfirmAddXmlModal = async () => {
    if (!detail || !addingXmlModal) return;
    if (addingXmlModal.items.some((i) => !i.productId)) {
      notify('error', 'Cadastre ou vincule todos os produtos antes de adicionar as notas.');
      return;
    }
    setSubmittingAddXml(true);
    try {
      const resp = await apiFetch<{ conference: ExitConferenceDetail }>(
        `/api/exit-conferences/${detail.id}/invoices`,
        {
          method: 'POST',
          body: JSON.stringify({ invoices: addingXmlModal.invoices, items: addingXmlModal.items }),
        }
      );
      setDetail(resp.conference);
      setAddingXmlModal(null);
      notify('success', 'Nota(s) fiscal(is) adicionada(s) à conferência!');
      loadList();
    } catch (err) {
      notify('error', err instanceof Error ? err.message : 'Erro ao adicionar notas.');
    } finally {
      setSubmittingAddXml(false);
    }
  };

  const handleFinalizeConference = async () => {
    if (!detail) return;
    setFinalizing(true);
    try {
      const effectiveNegJust =
        allowNegativeOverride && !negativeJustification.trim()
          ? 'Autorização administrativa na finalização da conferência de saída'
          : negativeJustification.trim();
      const effectiveExpJust =
        allowExpiredOverride && !expiredJustification.trim()
          ? 'Autorização administrativa para saída de lote vencido na conferência'
          : expiredJustification.trim();

      const resp = await apiFetch<{ conference: ExitConferenceDetail; message: string }>(
        `/api/exit-conferences/${detail.id}/finalize`,
        {
          method: 'POST',
          body: JSON.stringify({
            allowNegativeOverride,
            negativeJustification: effectiveNegJust,
            allowExpiredOverride,
            expiredJustification: effectiveExpJust,
            multiPositionFefo: true,
          }),
        }
      );
      setDetail(resp.conference);
      setConfirmFinalizeOpen(false);
      setAllowNegativeOverride(false);
      setNegativeJustification('');
      setAllowExpiredOverride(false);
      setExpiredJustification('');
      notify('success', resp.message || 'Saída finalizada e estoque baixado com sucesso!');
      bumpRevision();
      loadList();
      onFinalized?.();
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Erro ao finalizar conferência de saída.';
      setConfirmFinalizeOpen(false);
      if (isAdmin && msg.includes('Saldo insuficiente') && !allowNegativeOverride) {
        setAllowNegativeOverride(true);
        setNegativeJustification(
          (prev) => prev.trim() || 'Autorização administrativa para baixa de carga conferida com saldo insuficiente'
        );
        notify(
          'warning',
          `${msg} A opção "Autorizar saldo negativo (Admin)" foi habilitada automaticamente abaixo — clique novamente em FINALIZAR para confirmar a baixa.`
        );
      } else if (isAdmin && msg.includes('Lote vencido') && !allowExpiredOverride) {
        setAllowExpiredOverride(true);
        setExpiredJustification(
          (prev) => prev.trim() || 'Autorização administrativa para baixa de lote vencido na conferência'
        );
        notify(
          'warning',
          `${msg} A opção "Autorizar lote vencido (Admin)" foi habilitada automaticamente abaixo — clique novamente em FINALIZAR para confirmar a baixa.`
        );
      } else {
        notify('error', msg);
      }
    } finally {
      setFinalizing(false);
    }
  };

  const handleCancelConference = async () => {
    if (!detail) return;
    try {
      await apiFetch(`/api/exit-conferences/${detail.id}`, { method: 'DELETE' });
      notify('warning', 'Conferência de saída pendente cancelada. Nenhum estoque foi movimentado.');
      setConfirmCancelConf(false);
      setSelectedId('');
      setDetail(null);
      loadList();
    } catch (err) {
      notify('error', err instanceof Error ? err.message : 'Erro ao cancelar conferência.');
    }
  };

  const filteredManualProducts = useMemo(() => {
    const q = manualSearch.trim().toLowerCase();
    const actives = products.filter((p) => p.status === 'Ativo');
    if (!q) return actives.slice(0, 25);
    return actives
      .filter(
        (p) =>
          p.name.toLowerCase().includes(q) ||
          p.entryCode.toLowerCase().includes(q) ||
          p.exitCode.toLowerCase().includes(q) ||
          p.ean.toLowerCase().includes(q)
      )
      .slice(0, 30);
  }, [products, manualSearch]);

  const filteredConferences = useMemo(() => {
    const q = loadSearchQuery.trim().toLowerCase();
    if (!q) return conferences;
    return conferences.filter(
      (c) =>
        String(c.loadNumber || '').toLowerCase().includes(q) ||
        String(c.invoiceNumberLabel || '').toLowerCase().includes(q) ||
        String(c.createdByName || '').toLowerCase().includes(q)
    );
  }, [conferences, loadSearchQuery]);

  return (
    <div className="space-y-4">
      {/* Top Queue Bar — Search by Número da Carga */}
      <div className="bg-white rounded-xl border border-slate-200 p-4 space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div>
            {!compactHeader && (
              <h2 className="text-base font-bold text-slate-900 flex items-center gap-2">
                <ScanBarcode className="w-5 h-5 text-blue-700" />
                Conferência de Saída por Número da Carga
              </h2>
            )}
            <p className="text-xs text-slate-500">
              Informe ou selecione o <strong>NÚMERO DA CARGA</strong> para visualizar todas as notas fiscais e produtos vinculados e realizar a conferência pelo leitor.
            </p>
          </div>
          <div className="flex flex-wrap items-center gap-1.5">
            {(['queue', 'completed', 'all'] as const).map((sc) => (
              <button
                key={sc}
                type="button"
                onClick={() => setScope(sc)}
                className={`px-3 py-1.5 rounded-lg text-xs font-semibold transition cursor-pointer ${
                  scope === sc
                    ? 'bg-slate-900 text-white'
                    : 'bg-slate-100 text-slate-700 hover:bg-slate-200'
                }`}
              >
                {sc === 'queue'
                  ? `Cargas em Aberto (${counts.queueTotal})`
                  : sc === 'completed'
                  ? `Cargas Concluídas (${counts.completed})`
                  : 'Todas as Cargas'}
              </button>
            ))}
            <button
              type="button"
              onClick={() => {
                loadList();
                if (selectedId) loadDetail(selectedId);
              }}
              className="p-1.5 rounded-lg border border-slate-200 hover:bg-slate-100 text-slate-600 cursor-pointer"
              title="Atualizar lista"
            >
              <RefreshCw className={`w-4 h-4 ${loadingList ? 'animate-spin' : ''}`} />
            </button>
          </div>
        </div>

        {/* Search by Load Number */}
        <div className="flex flex-col sm:flex-row gap-2">
          <input
            type="text"
            value={loadSearchQuery}
            onChange={(e) => setLoadSearchQuery(e.target.value)}
            placeholder="Digite o NÚMERO DA CARGA (ou número da Nota Fiscal) para localizar..."
            className="flex-1 px-3 py-2 text-xs font-mono border border-slate-300 rounded-lg bg-white focus:outline-none focus:ring-2 focus:ring-blue-600"
          />
          {loadSearchQuery && (
            <button
              type="button"
              onClick={() => setLoadSearchQuery('')}
              className="px-3 py-2 text-xs font-semibold text-slate-600 bg-slate-100 hover:bg-slate-200 rounded-lg cursor-pointer"
            >
              Limpar Busca
            </button>
          )}
        </div>

        {/* Conference Selector Strip */}
        {filteredConferences.length === 0 ? (
          <div className="text-center py-6 text-xs text-slate-500 bg-slate-50 rounded-lg border border-dashed border-slate-200">
            {loadingList
              ? 'Carregando fila de cargas para conferência de saída...'
              : 'Nenhuma carga encontrada neste filtro.'}
          </div>
        ) : (
          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-2.5 max-h-56 overflow-y-auto pr-1">
            {filteredConferences.map((c) => {
              const active = c.id === selectedId;
              return (
                <button
                  key={c.id}
                  type="button"
                  onClick={() => setSelectedId(c.id)}
                  className={`text-left p-3 rounded-lg border transition cursor-pointer ${
                    active
                      ? 'border-blue-600 bg-blue-50/70 ring-1 ring-blue-600'
                      : 'border-slate-200 hover:border-slate-300 bg-white'
                  }`}
                >
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-xs font-extrabold font-mono text-blue-950 truncate">
                      CARGA Nº {c.loadNumber || 'S/N'}
                    </span>
                    <span
                      className={`text-[10px] font-bold px-2 py-0.5 rounded-full shrink-0 ${
                        c.committed
                          ? 'bg-emerald-100 text-emerald-800'
                          : c.canFinalize
                          ? 'bg-blue-100 text-blue-800'
                          : c.hasDivergence
                          ? 'bg-red-100 text-red-800'
                          : 'bg-amber-100 text-amber-800'
                      }`}
                    >
                      {c.committed
                        ? 'CONCLUÍDA'
                        : c.canFinalize
                        ? 'PRONTA P/ BAIXA'
                        : c.hasDivergence
                        ? 'DIVERGÊNCIA'
                        : c.status}
                    </span>
                  </div>
                  <div className="text-[11px] font-semibold text-slate-700 truncate mt-0.5">
                    NF(s): {c.invoiceNumberLabel}
                  </div>
                  <div className="mt-1 flex items-center justify-between text-[11px] text-slate-600">
                    <span>
                      {c.invoicesCount} NF(s) · {c.conferidosCount}/{c.itemsCount} conferidos
                    </span>
                    <span className="text-slate-400">{formatDateTimeBR(c.createdAt)}</span>
                  </div>
                </button>
              );
            })}
          </div>
        )}
      </div>

      {/* Active Conference Detail */}
      {loadingDetail && !detail && (
        <div className="bg-white rounded-xl border border-slate-200 p-8 text-center text-sm text-slate-500">
          Carregando conferência da carga...
        </div>
      )}

      {detail && (
        <div className="space-y-4">
          {/* Conference Header + NF Filter Chips + Live Management Actions */}
          <div className="bg-white rounded-xl border border-slate-200 p-4 space-y-3">
            <div className="flex flex-col lg:flex-row lg:items-center justify-between gap-3">
              <div>
                <div className="flex flex-wrap items-center gap-2">
                  <span className="px-2.5 py-1 rounded-md bg-blue-900 text-white font-mono text-xs font-extrabold">
                    CARGA Nº {detail.loadNumber || 'S/N'}
                  </span>
                  <h3 className="text-base font-bold text-slate-900">
                    NF(s): {detail.invoiceNumberLabel}
                  </h3>
                  <span
                    className={`text-xs font-bold px-2.5 py-0.5 rounded-full ${
                      detail.committed
                        ? 'bg-emerald-100 text-emerald-800'
                        : detail.canFinalize
                        ? 'bg-blue-100 text-blue-800'
                        : 'bg-amber-100 text-amber-900'
                    }`}
                  >
                    {detail.status}
                  </span>
                </div>
                <p className="text-xs text-slate-500 mt-0.5">
                  Criada por <strong>{detail.createdByName}</strong> em {formatDateTimeBR(detail.createdAt)}
                  {detail.committed && detail.committedAt
                    ? ` · Finalizada por ${detail.committedByName} em ${formatDateTimeBR(detail.committedAt)}`
                    : ''}
                </p>
              </div>

              {!detail.committed && canManageStructure && (
                <div className="flex flex-wrap items-center gap-2">
                  <input
                    ref={addXmlFileRef}
                    type="file"
                    accept=".xml,text/xml,application/xml"
                    multiple
                    className="hidden"
                    onChange={(e) => handleAddMoreXmlFiles(e.target.files)}
                  />
                  <button
                    type="button"
                    onClick={() => addXmlFileRef.current?.click()}
                    className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-blue-700 hover:bg-blue-800 text-white text-xs font-semibold cursor-pointer"
                  >
                    <Upload className="w-3.5 h-3.5" />
                    Adicionar Nova NF (XML)
                  </button>
                  <button
                    type="button"
                    onClick={() => setAddManualOpen(true)}
                    className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg border border-slate-300 bg-white hover:bg-slate-50 text-slate-700 text-xs font-semibold cursor-pointer"
                  >
                    <Plus className="w-3.5 h-3.5" />
                    Produto Manual
                  </button>
                  <button
                    type="button"
                    onClick={() => setConfirmCancelConf(true)}
                    className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg border border-red-200 bg-red-50 hover:bg-red-100 text-red-700 text-xs font-semibold cursor-pointer"
                  >
                    <Trash2 className="w-3.5 h-3.5" />
                    Cancelar Operação
                  </button>
                </div>
              )}
            </div>

            {/* NF Filter Bar (Visão Geral vs Individual NF) */}
            <div className="flex flex-wrap items-center gap-1.5 pt-2 border-t border-slate-100">
              <button
                type="button"
                onClick={() => setNfFilter('ALL')}
                className={`inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-semibold cursor-pointer ${
                  nfFilter === 'ALL'
                    ? 'bg-slate-900 text-white'
                    : 'bg-slate-100 text-slate-700 hover:bg-slate-200'
                }`}
              >
                <Layers className="w-3.5 h-3.5" />
                Todas as NFs ({detail.items.length})
              </button>
              {detail.invoicesSummary.map((inv) => (
                <div
                  key={inv.invoiceKey}
                  className={`inline-flex items-center rounded-lg border text-xs font-semibold overflow-hidden ${
                    nfFilter === inv.invoiceKey
                      ? 'border-blue-600 bg-blue-600 text-white'
                      : inv.allConferido && inv.totalItems > 0
                      ? 'border-emerald-300 bg-emerald-50 text-emerald-800'
                      : 'border-slate-300 bg-white text-slate-700'
                  }`}
                >
                  <button
                    type="button"
                    onClick={() => setNfFilter(inv.invoiceKey)}
                    className="px-2.5 py-1.5 cursor-pointer flex items-center gap-1.5"
                  >
                    <span>{inv.isManual ? 'MANUAL' : `NF ${inv.invoiceNumber}`}</span>
                    <span className="opacity-80">
                      ({inv.conferidosCount}/{inv.totalItems})
                    </span>
                    {inv.allConferido && inv.totalItems > 0 && <CheckCircle2 className="w-3.5 h-3.5" />}
                  </button>
                  {!detail.committed && canManageStructure && !inv.isManual && (
                    <button
                      type="button"
                      onClick={() =>
                        setRemoveNfTarget({ invoiceKey: inv.invoiceKey, invoiceNumber: inv.invoiceNumber })
                      }
                      title={`Remover NF ${inv.invoiceNumber} antes da confirmação`}
                      className={`px-1.5 py-1.5 border-l cursor-pointer ${
                        nfFilter === inv.invoiceKey
                          ? 'border-blue-500 hover:bg-blue-700 text-white'
                          : 'border-slate-200 hover:bg-red-100 text-red-600'
                      }`}
                    >
                      <X className="w-3.5 h-3.5" />
                    </button>
                  )}
                </div>
              ))}
            </div>
          </div>

          {/* Barcode Scanner Bar (active when not finalized) */}
          {!detail.committed && canScan && (
            <div ref={scannerSectionRef} className="bg-slate-900 text-white rounded-xl p-4 space-y-3 shadow-sm">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div>
                  <div className="flex items-center gap-2">
                    <ScanBarcode className="w-5 h-5 text-emerald-400" />
                    <span className="text-sm font-bold">
                      Leitor de Código de Barras · Conferência de Saída (Um por Um)
                    </span>
                  </div>
                  <p className="text-[11px] text-slate-300 mt-0.5">
                    1º Clique em <strong>Ler Produto</strong> na lista abaixo (ou bipe o código) → 2º Digite a <strong>Quantidade</strong> e a <strong>Data de Vencimento</strong> → 3º Clique em <strong>Confirmar Leitura</strong>.
                  </p>
                </div>
                <button
                  type="button"
                  onClick={() => setCameraOpen((v) => !v)}
                  className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-slate-800 hover:bg-slate-700 text-xs font-semibold text-white border border-slate-700 cursor-pointer"
                >
                  <Camera className="w-4 h-4 text-emerald-400" />
                  {cameraOpen ? 'Fechar Câmera' : 'Ler Código pela Câmera'}
                </button>
              </div>

              {/* Active Selected Product Banner (One-by-One Reading Mode) */}
              {selectedScanItem && (
                <div className="rounded-lg bg-blue-950/90 border border-blue-500/70 p-3 flex flex-col sm:flex-row sm:items-center justify-between gap-2.5">
                  <div className="space-y-0.5">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="px-2 py-0.5 rounded bg-blue-500 text-white text-[10px] font-extrabold uppercase tracking-wide">
                        PRODUTO SELECIONADO PARA LEITURA
                      </span>
                      <span className="text-xs font-bold text-blue-200">
                        NF {selectedScanItem.invoiceNumber}
                      </span>
                      {barcodeReadValidated && (
                        <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded bg-emerald-500/20 border border-emerald-400 text-emerald-300 text-[10px] font-bold">
                          <CheckCircle2 className="w-3 h-3" />
                          Código de Barras Validado
                        </span>
                      )}
                    </div>
                    <div className="text-sm font-extrabold text-white">
                      {selectedScanItem.xmlDescription}
                    </div>
                    <div className="text-xs text-slate-300 flex flex-wrap items-center gap-x-3 gap-y-1">
                      <span>
                        EAN esperado: <strong className="font-mono text-emerald-300">{selectedScanItem.ean || '-'}</strong>
                      </span>
                      <span>
                        Código: <strong className="font-mono text-white">{selectedScanItem.xmlProductCode || selectedScanItem.exitCode || selectedScanItem.entryCode}</strong>
                      </span>
                      <span>
                        Conferido: <strong className="text-emerald-300">{formatQty(selectedScanItem.countedQty)}</strong> /{' '}
                        <strong>{formatQty(selectedScanItem.xmlQty)} {selectedScanItem.xmlUnit}</strong>
                      </span>
                      {selectedScanItem.remainingQty > 0 && (
                        <span className="text-amber-300 font-bold">
                          (Faltam: {formatQty(selectedScanItem.remainingQty)} {selectedScanItem.xmlUnit})
                        </span>
                      )}
                    </div>
                  </div>
                  <div className="flex flex-wrap items-center gap-1.5 shrink-0">
                    {selectedScanItem.remainingQty > 0 && (
                      <button
                        type="button"
                        onClick={() => {
                          setScanQty(String(selectedScanItem.remainingQty));
                          setScanUnit(selectedScanItem.stockUnit || 'CX');
                          setTimeout(() => expiryInputRef.current?.focus(), 40);
                        }}
                        className="px-2.5 py-1.5 rounded-lg bg-emerald-600/30 hover:bg-emerald-600/50 border border-emerald-400/60 text-emerald-200 text-xs font-bold cursor-pointer"
                      >
                        Usar Qtd. Restante ({formatQty(selectedScanItem.remainingQty)})
                      </button>
                    )}
                    <button
                      type="button"
                      onClick={() => {
                        setSelectedScanItemId('');
                        setBarcodeReadValidated(false);
                        setScanCode('');
                        setScanUnit('__STOCK__');
                        setScanExpiryDate('');
                      }}
                      className="px-2.5 py-1.5 rounded-lg bg-slate-800 hover:bg-slate-700 border border-slate-600 text-slate-200 text-xs font-semibold cursor-pointer"
                    >
                      Trocar Produto
                    </button>
                  </div>
                </div>
              )}

              <form
                onSubmit={(e) => {
                  e.preventDefault();
                  void executeScan(scanCode);
                }}
                className="grid grid-cols-1 sm:grid-cols-12 gap-2.5 items-end"
              >
                {/* Step 1: Barcode Input */}
                <div className="sm:col-span-4 space-y-1">
                  <label className="block text-[11px] font-bold text-slate-300">
                    1. Código de Barras (EAN / Código) *
                  </label>
                  <div className="flex gap-1.5">
                    <input
                      ref={scanInputRef}
                      type="text"
                      value={scanCode}
                      onChange={(e) => {
                        setScanCode(e.target.value);
                        if (barcodeReadValidated) setBarcodeReadValidated(false);
                      }}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter') {
                          e.preventDefault();
                          handleBarcodeReadStep(scanCode);
                        }
                      }}
                      placeholder={
                        selectedScanItem
                          ? `Bipe o código de "${selectedScanItem.xmlDescription.slice(0, 22)}..."`
                          : 'Bipe o EAN ou clique em "Ler Produto" abaixo...'
                      }
                      autoFocus
                      className={`w-full px-3 py-2.5 rounded-lg bg-white text-slate-900 font-mono text-sm focus:outline-none focus:ring-2 ${
                        barcodeReadValidated ? 'ring-2 ring-emerald-400 bg-emerald-50' : 'focus:ring-emerald-400'
                      }`}
                    />
                    <button
                      type="button"
                      onClick={() => handleBarcodeReadStep(scanCode)}
                      disabled={!scanCode.trim()}
                      title="Validar código de barras e ir para Quantidade e Data de Vencimento"
                      className="px-2.5 py-2 rounded-lg bg-blue-600 hover:bg-blue-500 text-white text-xs font-bold shrink-0 cursor-pointer disabled:opacity-40"
                    >
                      Ler
                    </button>
                  </div>
                </div>

                {/* Step 2: Quantity */}
                <div className="sm:col-span-2 space-y-1">
                  <label className="block text-[11px] font-bold text-slate-300">
                    2. Quantidade *
                  </label>
                  <input
                    ref={qtyInputRef}
                    type="text"
                    inputMode="decimal"
                    value={scanQty}
                    onChange={(e) => setScanQty(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter') {
                        e.preventDefault();
                        expiryInputRef.current?.focus();
                      }
                    }}
                    placeholder="Qtd (1)"
                    title="Digite a quantidade conferida após ler o código de barras"
                    className="w-full px-3 py-2.5 rounded-lg bg-white text-slate-900 text-sm font-bold text-center focus:outline-none focus:ring-2 focus:ring-emerald-400"
                  />
                </div>

                {/* Unit */}
                <div className="sm:col-span-1 space-y-1">
                  <label className="block text-[11px] font-bold text-slate-300">
                    Unid.
                  </label>
                  <select
                    value={scanUnit}
                    onChange={(e) => setScanUnit(e.target.value)}
                    className="w-full px-2 py-2.5 rounded-lg bg-white text-slate-900 text-sm font-semibold"
                  >
                    <option value="__STOCK__">Caixa (estoque)</option><option value="">Unidade da NF</option>
                    {unitOptions.map((u) => (
                      <option key={u} value={u}>
                        {u}
                      </option>
                    ))}
                  </select>
                </div>

                {/* Step 3: Expiry Date (Data de Vencimento) */}
                <div className="sm:col-span-3 space-y-1">
                  <label className="block text-[11px] font-bold text-emerald-300 flex items-center gap-1">
                    <Calendar className="w-3.5 h-3.5" />
                    <span>3. Data de Vencimento (opc.)</span>
                  </label>
                  <input
                    ref={expiryInputRef}
                    type="date"
                    value={scanExpiryDate}
                    onChange={(e) => setScanExpiryDate(e.target.value)}
                    title="Informe a data de vencimento do produto conferido"
                    className="w-full px-2.5 py-2.5 rounded-lg bg-white text-slate-900 text-xs font-mono focus:outline-none focus:ring-2 focus:ring-emerald-400"
                  />
                </div>

                {/* Confirm Button */}
                <div className="sm:col-span-2">
                  <button
                    type="submit"
                    disabled={scanning || (!scanCode.trim() && !selectedScanItemId)}
                    className="w-full inline-flex items-center justify-center gap-1.5 px-3 py-2.5 rounded-lg bg-emerald-500 hover:bg-emerald-600 text-white text-xs sm:text-sm font-bold cursor-pointer disabled:opacity-50 shadow-sm"
                  >
                    <CheckCircle2 className="w-4 h-4 shrink-0" />
                    <span>{scanning ? 'Salvando...' : 'Confirmar Leitura'}</span>
                  </button>
                </div>
              </form>

              {lastScanFeedback && (
                <div
                  className={`rounded-lg px-3 py-2 text-xs font-semibold flex items-center justify-between gap-2 ${
                    !lastScanFeedback.ok
                      ? 'bg-red-900/80 border border-red-500 text-red-100'
                      : lastScanFeedback.status === 'CONFERIDO'
                      ? 'bg-emerald-900/70 border border-emerald-500 text-emerald-100'
                      : 'bg-blue-900/70 border border-blue-400 text-blue-100'
                  }`}
                >
                  <div>
                    <div className="font-bold">{lastScanFeedback.title}</div>
                    <div>{lastScanFeedback.subtitle}</div>
                  </div>
                  <button
                    type="button"
                    onClick={() => setLastScanFeedback(null)}
                    className="opacity-70 hover:opacity-100 cursor-pointer"
                  >
                    <X className="w-4 h-4" />
                  </button>
                </div>
              )}

              {cameraOpen && (
                <BarcodeCameraScanner
                  open={cameraOpen}
                  onClose={() => setCameraOpen(false)}
                  onDetected={(code) => handleBarcodeReadStep(code)}
                  title={
                    selectedScanItem
                      ? `Câmera · Ler "${selectedScanItem.xmlDescription}"`
                      : 'Câmera · Conferência de Saída'
                  }
                />
              )}
            </div>
          )}

          {/* Alerts for Unexpected Products in Load or Excess Quantities */}
          {detail.unexpectedScans && detail.unexpectedScans.length > 0 && (
            <div className="rounded-xl bg-red-50 border-2 border-red-300 p-3.5 space-y-2">
              <div className="text-xs font-bold text-red-900 flex items-center gap-2">
                <AlertTriangle className="w-4 h-4 text-red-600 shrink-0" />
                <span>
                  ALERTA — Produtos NÃO PREVISTOS na Carga Nº {detail.loadNumber || '-'} detectados durante a leitura ({detail.unexpectedScans.length}):
                </span>
              </div>
              <div className="max-h-36 overflow-y-auto divide-y divide-red-200 bg-white border border-red-200 rounded-lg">
                {[...detail.unexpectedScans].reverse().map((u) => (
                  <div key={u.id} className="px-3 py-1.5 text-xs flex flex-wrap items-center justify-between gap-2">
                    <div>
                      <span className="font-mono font-bold text-red-800">EAN/Código: {u.scannedCode}</span>
                      <span className="mx-1.5 text-slate-400">·</span>
                      <span className="font-semibold text-slate-900">
                        {u.catalogProductName
                          ? `${u.catalogProductName}${u.catalogEntryCode ? ` (${u.catalogEntryCode})` : ''}`
                          : 'Produto não identificado nas NFs desta carga'}
                      </span>
                    </div>
                    <span className="text-[11px] text-slate-500">
                      {u.userName} · {formatDateTimeBR(u.scannedAt)}
                    </span>
                  </div>
                ))}
              </div>
            </div>
          )}

          {detail.summary.excessoCount > 0 && (
            <div className="rounded-xl bg-amber-50 border-2 border-amber-300 p-3 text-xs font-bold text-amber-950 flex items-center gap-2">
              <AlertTriangle className="w-4 h-4 text-amber-700 shrink-0" />
              <span>
                ATENÇÃO: Existem {detail.summary.excessoCount} produto(s) com QUANTIDADE CONFERIDA ACIMA DA PREVISTA NA CARGA (EXCESSO). Utilize o botão de ajuste ou desfazer leitura antes de finalizar.
              </span>
            </div>
          )}

          {/* Separation & Conference Items Table */}
          <div className="bg-white rounded-xl border border-slate-200 overflow-hidden">
            <div className="px-4 py-3 bg-slate-50 border-b border-slate-200 flex flex-wrap items-center justify-between gap-2">
              <div>
                <h4 className="text-xs sm:text-sm font-bold text-slate-900">
                  Listagem dos Produtos da Conferência ({visibleItems.length})
                </h4>
                <p className="text-[11px] text-slate-500">
                  Aperte em <strong>Ler Produto</strong> no item que deseja conferir para ler o código de barras um por um, informar a quantidade e a data de vencimento.
                </p>
              </div>
              {selectedScanItem && (
                <span className="text-xs font-bold text-blue-800 bg-blue-100 border border-blue-300 px-2.5 py-1 rounded-md">
                  Lendo agora: {selectedScanItem.xmlDescription}
                </span>
              )}
            </div>
            <div className="overflow-x-auto">
              <table className="w-full text-xs text-left border-collapse">
                <thead>
                  <tr className="bg-slate-100 text-slate-600 uppercase text-[11px] border-b border-slate-200">
                    <th className="py-2.5 px-3">NF</th>
                    <th className="py-2.5 px-2.5">Código</th>
                    <th className="py-2.5 px-2.5">EAN</th>
                    <th className="py-2.5 px-2.5">Descrição / Validade</th>
                    <th className="py-2.5 px-2 text-center">Unid.</th>
                    <th className="py-2.5 px-2.5 text-right bg-blue-50/70 text-blue-900">Qtd. NF (Separar)</th>
                    <th className="py-2.5 px-2.5 text-right bg-emerald-50/70 text-emerald-900">Conferida (Bipada)</th>
                    <th className="py-2.5 px-2.5 text-right">Restante</th>
                    <th className="py-2.5 px-2.5">Status</th>
                    <th className="py-2.5 px-3 text-right">Ler Produto / Ações</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100">
                  {visibleItems.map((it) => {
                    const hasUndoableScan = it.scans.some((s) => s.mode === 'scan' && s.deltaUnits > 0 && !s.undone);
                    const isSelectedForScan = selectedScanItemId === it.itemId;
                    const scannedExpiries = Array.from(
                      new Set(
                        [
                          ...it.scans.filter((s) => !s.undone && s.expiryDate).map((s) => s.expiryDate!),
                          ...(it.expiryDate ? [it.expiryDate] : []),
                        ].filter(Boolean)
                      )
                    );
                    return (
                      <tr
                        key={it.itemId}
                        className={
                          isSelectedForScan
                            ? 'bg-blue-50/90 ring-2 ring-inset ring-blue-600'
                            : it.status === 'EXCESSO'
                            ? 'bg-red-50/50'
                            : it.status === 'CONFERIDO'
                            ? 'bg-emerald-50/30'
                            : 'hover:bg-slate-50'
                        }
                      >
                        <td className="py-2.5 px-3 whitespace-nowrap">
                          <span className="inline-flex px-2 py-0.5 rounded bg-blue-100 text-blue-800 font-bold text-[11px]">
                            {it.invoiceNumber}
                          </span>
                        </td>
                        <td className="py-2.5 px-2.5 font-mono text-slate-700 whitespace-nowrap">
                          {it.xmlProductCode || it.exitCode || it.entryCode}
                        </td>
                        <td className="py-2.5 px-2.5 font-mono text-slate-700 whitespace-nowrap">
                          {it.ean || '-'}
                        </td>
                        <td className="py-2.5 px-2.5">
                          <div className="font-semibold text-slate-900">{it.xmlDescription}</div>
                          <div className="text-[10px] text-slate-500">
                            {getStockPoolShortLabel(it.stockPool)} · {it.exitType}
                            {it.positionCode ? ` · Palete ${it.positionCode}` : ' · FEFO auto'}
                            {it.edited ? ' · Editado na conferência' : ''}
                          </div>
                          {scannedExpiries.length > 0 && (
                            <div className="mt-1 flex flex-wrap items-center gap-1">
                              {scannedExpiries.map((exp) => (
                                <span
                                  key={exp}
                                  className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded bg-amber-50 border border-amber-200 text-amber-900 text-[10px] font-mono font-bold"
                                >
                                  <Calendar className="w-3 h-3 text-amber-700" />
                                  Venc: {formatDateBR(exp)}
                                </span>
                              ))}
                            </div>
                          )}
                        </td>
                        <td className="py-2.5 px-2 text-center font-semibold text-slate-700">{it.xmlUnit}</td>
                        <td className="py-2.5 px-2.5 text-right font-extrabold text-blue-900 bg-blue-50/40 text-sm">
                          {formatQty(it.xmlQty)}
                        </td>
                        <td className="py-2.5 px-2.5 text-right font-extrabold text-emerald-900 bg-emerald-50/40 text-sm">
                          {formatQty(it.countedQty)}
                        </td>
                        <td className="py-2.5 px-2.5 text-right font-bold">
                          {it.status === 'EXCESSO' ? (
                            <span className="text-red-700">+{formatQty(it.excessQty)}</span>
                          ) : (
                            <span className={it.remainingQty > 0 ? 'text-amber-700' : 'text-emerald-700'}>
                              {formatQty(it.remainingQty)}
                            </span>
                          )}
                        </td>
                        <td className="py-2.5 px-2.5 whitespace-nowrap">{itemStatusBadge(it)}</td>
                        <td className="py-2.5 px-3 whitespace-nowrap text-right">
                          <div className="inline-flex items-center gap-1">
                            {!detail.committed && canScan && (
                              <>
                                <button
                                  type="button"
                                  onClick={() => handleSelectProductToRead(it)}
                                  title="Selecionar este produto para ler o código de barras, digitar quantidade e data de vencimento"
                                  className={`inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg font-bold text-[11px] cursor-pointer shadow-sm transition ${
                                    isSelectedForScan
                                      ? 'bg-blue-900 text-white ring-2 ring-blue-400'
                                      : 'bg-blue-700 hover:bg-blue-800 text-white'
                                  }`}
                                >
                                  <ScanBarcode className="w-3.5 h-3.5" />
                                  <span>{isSelectedForScan ? 'Lendo Produto...' : 'Ler Produto'}</span>
                                </button>
                                <button
                                  type="button"
                                  onClick={() => executeScan(it.ean || it.xmlProductCode, it.itemId, 1, undefined, true)}
                                  title="Adicionar +1 unidade conferida rapidamente"
                                  className="px-2 py-1.5 rounded bg-emerald-600 hover:bg-emerald-700 text-white font-bold text-[11px] cursor-pointer"
                                >
                                  +1
                                </button>
                                <button
                                  type="button"
                                  onClick={() => handleUndoLastScan(it)}
                                  disabled={!hasUndoableScan}
                                  title="Desfazer última leitura (sem apagar histórico)"
                                  className="p-1.5 rounded border border-slate-300 bg-white hover:bg-amber-50 text-amber-700 disabled:opacity-40 cursor-pointer"
                                >
                                  <Undo2 className="w-3.5 h-3.5" />
                                </button>
                                <button
                                  type="button"
                                  onClick={() => openAdjustModal(it)}
                                  title="Corrigir quantidade conferida manualmente (ideal para corrigir excesso)"
                                  className="p-1.5 rounded border border-slate-300 bg-white hover:bg-blue-50 text-blue-700 cursor-pointer"
                                >
                                  <SlidersHorizontal className="w-3.5 h-3.5" />
                                </button>
                              </>
                            )}
                            {!detail.committed && canManageStructure && (
                              <>
                                <button
                                  type="button"
                                  onClick={() => openEditModal(it)}
                                  title="Editar dados do produto nesta conferência"
                                  className="p-1.5 rounded border border-slate-300 bg-white hover:bg-slate-100 text-slate-700 cursor-pointer"
                                >
                                  <Pencil className="w-3.5 h-3.5" />
                                </button>
                                <button
                                  type="button"
                                  onClick={() => handleDeleteItem(it)}
                                  title="Excluir produto antes da confirmação"
                                  className="p-1.5 rounded border border-red-200 bg-white hover:bg-red-50 text-red-600 cursor-pointer"
                                >
                                  <Trash2 className="w-3.5 h-3.5" />
                                </button>
                              </>
                            )}
                            <button
                              type="button"
                              onClick={() => setHistoryItem(it)}
                              title={`Ver histórico de leituras e ajustes (${it.scans.length})`}
                              className="inline-flex items-center gap-1 px-2 py-1 rounded border border-slate-200 bg-slate-50 hover:bg-slate-100 text-slate-700 text-[11px] font-semibold cursor-pointer"
                            >
                              <History className="w-3.5 h-3.5" />
                              {it.scans.length}
                            </button>
                          </div>
                        </td>
                      </tr>
                    );
                  })}
                  {visibleItems.length === 0 && (
                    <tr>
                      <td colSpan={10} className="py-8 text-center text-slate-400">
                        Nenhum produto encontrado nesta visualização.
                      </td>
                    </tr>
                  )}
                </tbody>
              </table>
            </div>
          </div>

          {/* Finalization Summary & Strict Gate Card (Resumo da Carga) */}
          <div className="bg-white rounded-xl border border-slate-200 p-4 sm:p-5 space-y-4">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <h3 className="text-sm font-bold text-slate-900 flex items-center gap-2">
                <ShieldCheck className="w-4 h-4 text-blue-700" />
                Resumo da Carga — Finalização da Conferência
              </h3>
              <span
                className={`text-xs font-bold px-2.5 py-1 rounded-full ${
                  detail.committed
                    ? 'bg-emerald-100 text-emerald-800'
                    : detail.summary.canFinalize
                    ? 'bg-blue-100 text-blue-800'
                    : detail.hasDivergence
                    ? 'bg-red-100 text-red-800'
                    : 'bg-amber-100 text-amber-900'
                }`}
              >
                Situação:{' '}
                {detail.committed
                  ? 'CONCLUÍDA (Estoque Baixado)'
                  : detail.summary.canFinalize
                  ? '100% CONFERIDA (Pronta para Baixa)'
                  : detail.hasDivergence
                  ? 'COM DIVERGÊNCIA'
                  : detail.status}
              </span>
            </div>

            {/* Required Load Summary Details */}
            <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-2.5 text-xs bg-slate-50 border border-slate-200 rounded-lg p-3">
              <div>
                <span className="text-slate-500 font-medium">Número da Carga:</span>{' '}
                <strong className="font-mono text-slate-900">{detail.loadNumber || 'S/N'}</strong>
              </div>
              <div>
                <span className="text-slate-500 font-medium">Notas Fiscais Vinculadas:</span>{' '}
                <strong className="font-mono text-slate-900">
                  {detail.invoiceNumbers.length > 0 ? detail.invoiceNumbers.join(', ') : 'MANUAL'}
                </strong>{' '}
                ({detail.summary.totalInvoices} NF)
              </div>
              <div>
                <span className="text-slate-500 font-medium">Situação da Conferência:</span>{' '}
                <strong className="text-slate-900">{detail.status}</strong>
              </div>
            </div>

            <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-5 gap-2.5">
              <div className="rounded-lg bg-slate-50 border border-slate-200 p-3 text-center">
                <div className="text-[11px] font-semibold text-slate-500 uppercase">Total Produtos Previstos</div>
                <div className="text-xl font-extrabold text-slate-900 mt-0.5">{detail.summary.totalItems}</div>
              </div>
              <div className="rounded-lg bg-emerald-50 border border-emerald-200 p-3 text-center">
                <div className="text-[11px] font-semibold text-emerald-700 uppercase">Total Produtos Conferidos</div>
                <div className="text-xl font-extrabold text-emerald-800 mt-0.5">{detail.summary.conferidosCount}</div>
              </div>
              <div className="rounded-lg bg-red-50 border border-red-200 p-3 text-center">
                <div className="text-[11px] font-semibold text-red-700 uppercase">Produtos com Divergência</div>
                <div className="text-xl font-extrabold text-red-800 mt-0.5">
                  {detail.summary.faltandoCount + detail.summary.excessoCount}
                </div>
                <div className="text-[10px] text-red-700">
                  Faltam: {detail.summary.faltandoCount} · Excesso: {detail.summary.excessoCount}
                </div>
              </div>
              <div className="rounded-lg bg-slate-100 border border-slate-200 p-3 text-center">
                <div className="text-[11px] font-semibold text-slate-600 uppercase">Produtos Não Conferidos</div>
                <div className="text-xl font-extrabold text-slate-800 mt-0.5">{detail.summary.pendentesCount}</div>
              </div>
              <div className="rounded-lg bg-blue-50 border border-blue-200 p-3 text-center col-span-2 sm:col-span-1">
                <div className="text-[11px] font-semibold text-blue-700 uppercase">Notas Fiscais na Carga</div>
                <div className="text-xl font-extrabold text-blue-900 mt-0.5">{detail.summary.totalInvoices}</div>
              </div>
            </div>

            {!detail.committed && detail.summary.blockingItems.length > 0 && (
              <div className="rounded-lg bg-red-50 border border-red-200 p-3.5 space-y-2">
                <div className="text-xs font-bold text-red-800 flex items-center gap-2">
                  <XCircle className="w-4 h-4 shrink-0" />
                  Finalização bloqueada: 100% dos itens de todas as notas devem estar CONFERIDOS (sem compensação entre produtos ou notas).
                </div>
                <div className="max-h-36 overflow-y-auto space-y-1">
                  {detail.summary.blockingItems.map((b) => (
                    <div key={b.itemId} className="text-xs text-red-700 flex flex-wrap items-center gap-2">
                      <span className="font-bold">NF {b.invoiceNumber}</span>
                      <span>· {b.productName}</span>
                      <span className="font-semibold">
                        ({b.status === 'PENDENTE'
                          ? `PENDENTE: 0 / ${formatQty(b.nfQty)} ${b.xmlUnit}`
                          : b.status === 'FALTAM'
                          ? `FALTAM ${formatQty(b.remainingQty)} ${b.xmlUnit}`
                          : `EXCESSO DE ${formatQty(b.excessQty)} ${b.xmlUnit}`})
                      </span>
                    </div>
                  ))}
                </div>
              </div>
            )}

            {!detail.committed && isAdmin && detail.summary.canFinalize && (
              <div className="rounded-lg bg-slate-50 border border-slate-200 p-3 space-y-2">
                <div className="text-xs font-bold text-slate-700">Opções Administrativas (somente se necessário)</div>
                <div className="flex flex-col sm:flex-row gap-3">
                  <label className="inline-flex items-center gap-2 text-xs text-slate-700 cursor-pointer">
                    <input
                      type="checkbox"
                      checked={allowNegativeOverride}
                      onChange={(e) => setAllowNegativeOverride(e.target.checked)}
                    />
                    Autorizar saldo negativo (Admin)
                  </label>
                  <label className="inline-flex items-center gap-2 text-xs text-slate-700 cursor-pointer">
                    <input
                      type="checkbox"
                      checked={allowExpiredOverride}
                      onChange={(e) => setAllowExpiredOverride(e.target.checked)}
                    />
                    Autorizar lote vencido (Admin)
                  </label>
                </div>
                {allowNegativeOverride && (
                  <input
                    type="text"
                    value={negativeJustification}
                    onChange={(e) => setNegativeJustification(e.target.value)}
                    placeholder="Justificativa obrigatória para saldo negativo..."
                    className="w-full px-3 py-1.5 text-xs border border-slate-300 rounded-lg bg-white"
                  />
                )}
                {allowExpiredOverride && (
                  <input
                    type="text"
                    value={expiredJustification}
                    onChange={(e) => setExpiredJustification(e.target.value)}
                    placeholder="Justificativa obrigatória para saída de lote vencido..."
                    className="w-full px-3 py-1.5 text-xs border border-slate-300 rounded-lg bg-white"
                  />
                )}
              </div>
            )}

            {!detail.committed ? (
              <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 pt-1">
                <div className="text-xs text-slate-600">
                  {detail.summary.canFinalize
                    ? 'Todos os itens estão 100% conferidos! Você já pode finalizar e efetivar a baixa FEFO no estoque.'
                    : 'Conclua a bipagem ou corrija as divergências acima para liberar a finalização.'}
                </div>
                <button
                  type="button"
                  disabled={!detail.summary.canFinalize || finalizing}
                  onClick={() => setConfirmFinalizeOpen(true)}
                  className="inline-flex items-center justify-center gap-2 px-5 py-2.5 rounded-lg bg-emerald-600 hover:bg-emerald-700 text-white text-sm font-bold shadow-sm transition cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed"
                >
                  <CheckCircle2 className="w-4 h-4" />
                  {finalizing ? 'Finalizando e Baixando Estoque...' : 'FINALIZAR SAÍDA E BAIXAR ESTOQUE'}
                </button>
              </div>
            ) : (
              <div className="rounded-lg bg-emerald-50 border border-emerald-200 p-3 text-xs font-semibold text-emerald-900 flex items-center gap-2">
                <CheckCircle2 className="w-4 h-4 shrink-0" />
                Saída finalizada e baixada no estoque em {formatDateTimeBR(detail.committedAt)} por{' '}
                {detail.committedByName} ({detail.committedExitIds.length} baixa(s) FEFO registradas). Reenvio bloqueado.
              </div>
            )}
          </div>

          {/* Audit History Timeline */}
          <details className="bg-white rounded-xl border border-slate-200 overflow-hidden">
            <summary className="px-4 py-3 text-xs font-bold text-slate-700 cursor-pointer hover:bg-slate-50 flex items-center gap-2">
              <History className="w-4 h-4 text-slate-500" />
              Histórico Completo da Conferência ({detail.history.length} evento(s))
            </summary>
            <div className="divide-y divide-slate-100 max-h-64 overflow-y-auto border-t border-slate-100">
              {[...detail.history].reverse().map((ev) => (
                <div key={ev.eventId} className="px-4 py-2 text-xs flex flex-col sm:flex-row sm:items-center justify-between gap-1">
                  <div>
                    <span className="font-bold text-slate-800 mr-2">[{ev.type}]</span>
                    <span className="text-slate-700">{ev.message}</span>
                  </div>
                  <div className="text-[11px] text-slate-400 whitespace-nowrap">
                    {ev.userName} · {formatDateTimeBR(ev.timestamp)}
                  </div>
                </div>
              ))}
            </div>
          </details>
        </div>
      )}

      {/* Adjust Count Modal (Correct Excess without rescanning) */}
      {adjustTarget && (
        <div className="fixed inset-0 z-50 bg-slate-900/50 flex items-center justify-center p-4">
          <div className="bg-white rounded-xl shadow-xl max-w-md w-full p-5 space-y-4">
            <div className="flex items-center justify-between">
              <h3 className="text-base font-bold text-slate-900">Corrigir Quantidade Conferida</h3>
              <button type="button" onClick={() => setAdjustTarget(null)} className="text-slate-400 hover:text-slate-700 cursor-pointer">
                <X className="w-5 h-5" />
              </button>
            </div>
            <div className="text-xs bg-slate-50 border border-slate-200 rounded-lg p-3 space-y-1">
              <div className="font-bold text-slate-900">{adjustTarget.xmlDescription}</div>
              <div className="text-slate-600">
                NF {adjustTarget.invoiceNumber} · Qtd. NF: <strong>{formatQty(adjustTarget.xmlQty)} {adjustTarget.xmlUnit}</strong> · Atual Conferida:{' '}
                <strong>{formatQty(adjustTarget.countedQty)} {adjustTarget.xmlUnit}</strong>
              </div>
              <div className="text-[11px] text-emerald-700 font-medium">
                As bipagens anteriores permanecerão registradas no histórico de auditoria.
              </div>
            </div>
            <div className="space-y-3">
              <div>
                <label className="block text-xs font-semibold text-slate-700 mb-1">
                  Nova Quantidade Conferida ({adjustTarget.xmlUnit})
                </label>
                <div className="flex gap-2">
                  <input
                    type="text"
                    value={adjustNewQty}
                    onChange={(e) => setAdjustNewQty(e.target.value)}
                    className="flex-1 px-3 py-2 border border-slate-300 rounded-lg text-sm font-bold"
                  />
                  <button
                    type="button"
                    onClick={() => setAdjustNewQty(String(adjustTarget.xmlQty))}
                    className="px-3 py-2 rounded-lg bg-blue-50 text-blue-700 border border-blue-200 text-xs font-semibold cursor-pointer"
                  >
                    Igualar à NF ({formatQty(adjustTarget.xmlQty)})
                  </button>
                </div>
              </div>
              <div>
                <label className="block text-xs font-semibold text-slate-700 mb-1">Motivo da Correção</label>
                <input
                  type="text"
                  value={adjustReason}
                  onChange={(e) => setAdjustReason(e.target.value)}
                  className="w-full px-3 py-2 border border-slate-300 rounded-lg text-xs"
                />
              </div>
            </div>
            <div className="flex justify-end gap-2 pt-2">
              <button
                type="button"
                onClick={() => setAdjustTarget(null)}
                className="px-4 py-2 rounded-lg border border-slate-300 text-xs font-semibold text-slate-700 cursor-pointer"
              >
                Cancelar
              </button>
              <button
                type="button"
                onClick={handleSaveAdjust}
                disabled={savingAdjust}
                className="inline-flex items-center gap-1.5 px-4 py-2 rounded-lg bg-blue-700 hover:bg-blue-800 text-white text-xs font-bold cursor-pointer disabled:opacity-50"
              >
                <Save className="w-3.5 h-3.5" />
                {savingAdjust ? 'Salvando...' : 'Salvar Correção'}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Item Scan & Correction History Modal */}
      {historyItem && (
        <div className="fixed inset-0 z-50 bg-slate-900/50 flex items-center justify-center p-4">
          <div className="bg-white rounded-xl shadow-xl max-w-2xl w-full p-5 space-y-4 max-h-[85vh] flex flex-col">
            <div className="flex items-center justify-between">
              <div>
                <h3 className="text-base font-bold text-slate-900">Histórico de Leituras e Ajustes do Item</h3>
                <p className="text-xs text-slate-500">
                  {historyItem.xmlDescription} · NF {historyItem.invoiceNumber}
                </p>
              </div>
              <button type="button" onClick={() => setHistoryItem(null)} className="text-slate-400 hover:text-slate-700 cursor-pointer">
                <X className="w-5 h-5" />
              </button>
            </div>

            {historyItem.edited && (
              <div className="text-xs bg-amber-50 border border-amber-200 rounded-lg p-2.5 text-amber-900">
                <strong>Valores originais importados do XML:</strong> Cód: {historyItem.originalXmlProductCode || '-'} ·
                EAN: {historyItem.originalXmlEan || '-'} · Desc: {historyItem.originalXmlDescription} · Qtd:{' '}
                {formatQty(historyItem.originalXmlQty)} {historyItem.originalXmlUnit}
              </div>
            )}

            <div className="overflow-y-auto flex-1 border border-slate-200 rounded-lg">
              {historyItem.scans.length === 0 ? (
                <div className="p-6 text-center text-xs text-slate-400">Nenhuma leitura registrada para este item ainda.</div>
              ) : (
                <table className="w-full text-xs text-left">
                  <thead className="bg-slate-100 text-[11px] text-slate-600 uppercase">
                    <tr>
                      <th className="py-2 px-3">Tipo</th>
                      <th className="py-2 px-2">Código / Motivo</th>
                      <th className="py-2 px-2 text-right">Delta (UN)</th>
                      <th className="py-2 px-2 text-right">Saldo (UN)</th>
                      <th className="py-2 px-3">Usuário / Data</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-100">
                    {historyItem.scans.map((s) => (
                      <tr key={s.scanId} className={s.undone ? 'bg-slate-50 opacity-70' : ''}>
                        <td className="py-2 px-3 font-bold">
                          {s.mode === 'scan' ? (
                            <span className="text-emerald-700">BIPAGEM{s.undone ? ' (Desfeita)' : ''}</span>
                          ) : s.mode === 'undo' ? (
                            <span className="text-amber-700">DESFAZER</span>
                          ) : (
                            <span className="text-blue-700">AJUSTE MANUAL</span>
                          )}
                        </td>
                        <td className="py-2 px-2">
                          <div className="font-mono text-slate-700">{s.scannedCode}</div>
                          {s.expiryDate && (
                            <div className="text-[11px] font-mono font-bold text-amber-800">
                              Data de Vencimento: {formatDateBR(s.expiryDate)}
                            </div>
                          )}
                          {s.reason && <div className="text-[11px] text-slate-500">{s.reason}</div>}
                        </td>
                        <td className={`py-2 px-2 text-right font-bold ${s.deltaUnits >= 0 ? 'text-emerald-700' : 'text-red-700'}`}>
                          {s.deltaUnits >= 0 ? `+${formatQty(s.deltaUnits)}` : formatQty(s.deltaUnits)}
                        </td>
                        <td className="py-2 px-2 text-right font-semibold text-slate-800">
                          {formatQty(s.beforeUnits)} → {formatQty(s.afterUnits)}
                        </td>
                        <td className="py-2 px-3 text-[11px] text-slate-500 whitespace-nowrap">
                          {s.userName} · {formatDateTimeBR(s.scannedAt)}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              )}
            </div>
          </div>
        </div>
      )}

      {/* Edit Item Modal (Pre-Finalization, never modifies catalog) */}
      {editTarget && (
        <div className="fixed inset-0 z-50 bg-slate-900/50 flex items-center justify-center p-4">
          <div className="bg-white rounded-xl shadow-xl max-w-lg w-full p-5 space-y-4">
            <div className="flex items-center justify-between">
              <div>
                <h3 className="text-base font-bold text-slate-900">Editar Produto na Conferência</h3>
                <p className="text-xs text-slate-500">
                  Alteração válida somente para esta saída (não altera o cadastro original do produto).
                </p>
              </div>
              <button type="button" onClick={() => setEditTarget(null)} className="text-slate-400 hover:text-slate-700 cursor-pointer">
                <X className="w-5 h-5" />
              </button>
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 text-xs">
              <div>
                <label className="block font-semibold text-slate-700 mb-1">Código do Produto</label>
                <input
                  type="text"
                  value={editForm.xmlProductCode}
                  onChange={(e) => setEditForm((f) => ({ ...f, xmlProductCode: e.target.value }))}
                  className="w-full px-2.5 py-1.5 border border-slate-300 rounded-lg font-mono"
                />
              </div>
              <div>
                <label className="block font-semibold text-slate-700 mb-1">EAN (Atualiza Leitor)</label>
                <input
                  type="text"
                  value={editForm.ean}
                  onChange={(e) => setEditForm((f) => ({ ...f, ean: e.target.value }))}
                  className="w-full px-2.5 py-1.5 border border-slate-300 rounded-lg font-mono"
                />
              </div>
              <div className="sm:col-span-2">
                <label className="block font-semibold text-slate-700 mb-1">Descrição</label>
                <input
                  type="text"
                  value={editForm.xmlDescription}
                  onChange={(e) => setEditForm((f) => ({ ...f, xmlDescription: e.target.value }))}
                  className="w-full px-2.5 py-1.5 border border-slate-300 rounded-lg"
                />
              </div>
              <div>
                <label className="block font-semibold text-slate-700 mb-1">Quantidade NF (A Separar)</label>
                <input
                  type="text"
                  value={editForm.xmlQty}
                  onChange={(e) => setEditForm((f) => ({ ...f, xmlQty: e.target.value }))}
                  className="w-full px-2.5 py-1.5 border border-slate-300 rounded-lg font-bold"
                />
              </div>
              <div>
                <label className="block font-semibold text-slate-700 mb-1">Unidade de Medida</label>
                <select
                  value={editForm.xmlUnit}
                  onChange={(e) => setEditForm((f) => ({ ...f, xmlUnit: e.target.value }))}
                  className="w-full px-2.5 py-1.5 border border-slate-300 rounded-lg bg-white"
                >
                  {unitOptions.map((u) => (
                    <option key={u} value={u}>
                      {u}
                    </option>
                  ))}
                </select>
              </div>
              <div>
                <label className="block font-semibold text-slate-700 mb-1">Data de Vencimento</label>
                <input
                  type="date"
                  value={editForm.expiryDate}
                  onChange={(e) => setEditForm((f) => ({ ...f, expiryDate: e.target.value }))}
                  className="w-full px-2.5 py-1.5 border border-slate-300 rounded-lg"
                />
              </div>
              <div>
                <label className="block font-semibold text-slate-700 mb-1">Nº do Palete</label>
                <input
                  type="text"
                  value={editForm.positionCode}
                  onChange={(e) => setEditForm((f) => ({ ...f, positionCode: e.target.value }))}
                  placeholder="Automático FEFO"
                  className="w-full px-2.5 py-1.5 border border-slate-300 rounded-lg"
                />
              </div>
              <div>
                <label className="block font-semibold text-slate-700 mb-1">Tipo de Saída</label>
                <select
                  value={editForm.exitType}
                  onChange={(e) => setEditForm((f) => ({ ...f, exitType: e.target.value }))}
                  className="w-full px-2.5 py-1.5 border border-slate-300 rounded-lg bg-white"
                >
                  {exitTypes.map((t) => (
                    <option key={t.id} value={t.name}>
                      {t.name}
                    </option>
                  ))}
                  {exitTypes.length === 0 && <option value="Venda">Venda</option>}
                </select>
              </div>
              <div>
                <label className="block font-semibold text-slate-700 mb-1">Estoque de Origem</label>
                <select
                  value={editForm.stockPool}
                  onChange={(e) => setEditForm((f) => ({ ...f, stockPool: e.target.value as StockPool }))}
                  className="w-full px-2.5 py-1.5 border border-slate-300 rounded-lg bg-white"
                >
                  <option value="normal">Estoque Normal</option>
                  <option value="resale">Estoque GDA</option>
                  <option value="improper">Estoque de Impróprios</option>
                </select>
              </div>
            </div>

            <div className="flex justify-end gap-2 pt-2">
              <button
                type="button"
                onClick={() => setEditTarget(null)}
                className="px-4 py-2 rounded-lg border border-slate-300 text-xs font-semibold text-slate-700 cursor-pointer"
              >
                Cancelar
              </button>
              <button
                type="button"
                onClick={handleSaveEdit}
                disabled={savingEdit}
                className="inline-flex items-center gap-1.5 px-4 py-2 rounded-lg bg-blue-700 hover:bg-blue-800 text-white text-xs font-bold cursor-pointer disabled:opacity-50"
              >
                <Save className="w-3.5 h-3.5" />
                {savingEdit ? 'Salvando...' : 'Salvar Alterações'}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Add Manual Product Modal (Live Conference) */}
      {addManualOpen && detail && (
        <div className="fixed inset-0 z-50 bg-slate-900/50 flex items-center justify-center p-4">
          <div className="bg-white rounded-xl shadow-xl max-w-lg w-full p-5 space-y-4">
            <div className="flex items-center justify-between">
              <h3 className="text-base font-bold text-slate-900">Incluir Produto Manual na Conferência</h3>
              <button type="button" onClick={() => setAddManualOpen(false)} className="text-slate-400 hover:text-slate-700 cursor-pointer">
                <X className="w-5 h-5" />
              </button>
            </div>
            <div className="space-y-3 text-xs">
              <div>
                <label className="block font-semibold text-slate-700 mb-1">Buscar Produto</label>
                <input
                  type="text"
                  value={manualSearch}
                  onChange={(e) => setManualSearch(e.target.value)}
                  placeholder="Digite código de entrada, código de saída, EAN ou descrição..."
                  className="w-full px-3 py-2 border border-slate-300 rounded-lg mb-1.5"
                />
                <select
                  value={manualProductId}
                  onChange={(e) => {
                    const pid = e.target.value;
                    setManualProductId(pid);
                    const p = products.find((x) => x.id === pid);
                    if (p) setManualUnit(p.entryUnit || 'UN');
                  }}
                  className="w-full px-3 py-2 border border-slate-300 rounded-lg bg-white"
                >
                  <option value="">-- Selecione o produto --</option>
                  {filteredManualProducts.map((p) => (
                    <option key={p.id} value={p.id}>
                      [{p.exitCode || p.entryCode}] {p.name} {p.ean ? `· EAN ${p.ean}` : ''}
                    </option>
                  ))}
                </select>
              </div>
              <div className="grid grid-cols-3 gap-2">
                <div>
                  <label className="block font-semibold text-slate-700 mb-1">Qtd. a Separar</label>
                  <input
                    type="text"
                    value={manualQty}
                    onChange={(e) => setManualQty(e.target.value)}
                    className="w-full px-2.5 py-2 border border-slate-300 rounded-lg font-bold"
                  />
                </div>
                <div>
                  <label className="block font-semibold text-slate-700 mb-1">Unidade</label>
                  <select
                    value={manualUnit}
                    onChange={(e) => setManualUnit(e.target.value)}
                    className="w-full px-2.5 py-2 border border-slate-300 rounded-lg bg-white"
                  >
                    {unitOptions.map((u) => (
                      <option key={u} value={u}>
                        {u}
                      </option>
                    ))}
                  </select>
                </div>
                <div>
                  <label className="block font-semibold text-slate-700 mb-1">NF Origem</label>
                  <select
                    value={manualInvKey}
                    onChange={(e) => setManualInvKey(e.target.value)}
                    className="w-full px-2.5 py-2 border border-slate-300 rounded-lg bg-white"
                  >
                    <option value="MANUAL">MANUAL</option>
                    {detail.invoices.map((inv) => (
                      <option key={inv.invoiceKey} value={inv.invoiceKey}>
                        NF {inv.invoiceNumber}
                      </option>
                    ))}
                  </select>
                </div>
              </div>
            </div>
            <div className="flex justify-end gap-2 pt-2">
              <button
                type="button"
                onClick={() => setAddManualOpen(false)}
                className="px-4 py-2 rounded-lg border border-slate-300 text-xs font-semibold text-slate-700 cursor-pointer"
              >
                Cancelar
              </button>
              <button
                type="button"
                onClick={handleAddManualItemSubmit}
                disabled={addingManual}
                className="px-4 py-2 rounded-lg bg-emerald-600 hover:bg-emerald-700 text-white text-xs font-bold cursor-pointer disabled:opacity-50"
              >
                {addingManual ? 'Adicionando...' : 'Adicionar Produto'}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Modal for Unregistered Products when Adding New XML to In-Progress Conference */}
      {addingXmlModal && (
        <div className="fixed inset-0 z-50 bg-slate-900/50 flex items-center justify-center p-4">
          <div className="bg-white rounded-xl shadow-xl max-w-2xl w-full p-5 space-y-4 max-h-[85vh] flex flex-col">
            <div className="flex items-center justify-between">
              <h3 className="text-base font-bold text-slate-900">
                Produtos Não Cadastrados na Nova NF Importada
              </h3>
              <button type="button" onClick={() => setAddingXmlModal(null)} className="text-slate-400 hover:text-slate-700 cursor-pointer">
                <X className="w-5 h-5" />
              </button>
            </div>
            <div className="overflow-y-auto flex-1 space-y-2">
              {addingXmlModal.items.map((it) => (
                <div
                  key={it.localId}
                  className={`p-3 rounded-lg border text-xs flex flex-wrap items-center justify-between gap-2 ${
                    it.productId ? 'border-emerald-200 bg-emerald-50/40' : 'border-red-200 bg-red-50/60'
                  }`}
                >
                  <div>
                    <div className="font-bold text-slate-900">
                      NF {it.invoiceNumber} · {it.xmlDescription}
                    </div>
                    <div className="text-slate-600">
                      Cód: {it.xmlProductCode} · EAN: {it.ean || '-'} · Qtd: {formatQty(it.xmlQty)} {it.xmlUnit}
                    </div>
                  </div>
                  {it.productId ? (
                    <span className="inline-flex items-center gap-1 text-emerald-700 font-bold">
                      <CheckCircle2 className="w-4 h-4" /> Vinculado
                    </span>
                  ) : (
                    <div className="flex items-center gap-1.5">
                      <span className="text-red-700 font-extrabold">PRODUTO NÃO CADASTRADO!</span>
                      <button
                        type="button"
                        onClick={() => {
                          setQuickRegItemLocalId(it.localId);
                          setQuickRegInitial({
                            entryCode: it.xmlProductCode,
                            name: it.xmlDescription,
                            ean: it.ean,
                            entryUnit: it.xmlUnit || 'UN',
                          });
                        }}
                        className="inline-flex items-center gap-1 px-2.5 py-1 rounded bg-red-600 text-white font-bold cursor-pointer"
                      >
                        <PackagePlus className="w-3.5 h-3.5" /> CADASTRAR PRODUTO
                      </button>
                      <select
                        value=""
                        onChange={(e) => {
                          const pid = e.target.value;
                          if (!pid) return;
                          setAddingXmlModal((prev) =>
                            prev
                              ? {
                                  ...prev,
                                  items: prev.items.map((x) =>
                                    x.localId === it.localId ? { ...x, productId: pid } : x
                                  ),
                                }
                              : null
                          );
                        }}
                        className="px-2 py-1 border border-slate-300 rounded bg-white text-xs"
                      >
                        <option value="">Vincular existente...</option>
                        {products
                          .filter((p) => p.status === 'Ativo')
                          .map((p) => (
                            <option key={p.id} value={p.id}>
                              [{p.exitCode || p.entryCode}] {p.name}
                            </option>
                          ))}
                      </select>
                    </div>
                  )}
                </div>
              ))}
            </div>
            <div className="flex justify-end gap-2">
              <button
                type="button"
                onClick={() => setAddingXmlModal(null)}
                className="px-4 py-2 rounded-lg border border-slate-300 text-xs font-semibold cursor-pointer"
              >
                Cancelar
              </button>
              <button
                type="button"
                onClick={handleConfirmAddXmlModal}
                disabled={submittingAddXml || addingXmlModal.items.some((i) => !i.productId)}
                className="inline-flex items-center gap-1.5 px-4 py-2 rounded-lg bg-blue-700 text-white text-xs font-bold cursor-pointer disabled:opacity-50"
              >
                <Link2 className="w-3.5 h-3.5" />
                {submittingAddXml ? 'Adicionando...' : 'Confirmar Inclusão na Conferência'}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Quick Product Register Modal for Live XML Addition */}
      <QuickProductRegisterModal
        open={Boolean(quickRegItemLocalId && quickRegInitial)}
        initialValues={quickRegInitial}
        products={products}
        categories={categories}
        units={units}
        onClose={() => {
          setQuickRegItemLocalId(null);
          setQuickRegInitial(null);
        }}
        onCreated={(prod) => {
          onProductRegistered?.(prod);
          setLocalProducts((prev) => (prev.some((p) => p.id === prod.id) ? prev : [...prev, prod]));
          setAddingXmlModal((prev) =>
            prev
              ? {
                  ...prev,
                  items: prev.items.map((x) =>
                    x.localId === quickRegItemLocalId ? { ...x, productId: prod.id } : x
                  ),
                }
              : null
          );
          setQuickRegItemLocalId(null);
          setQuickRegInitial(null);
        }}
        onLinkExisting={(prod) => {
          setAddingXmlModal((prev) =>
            prev
              ? {
                  ...prev,
                  items: prev.items.map((x) =>
                    x.localId === quickRegItemLocalId ? { ...x, productId: prod.id } : x
                  ),
                }
              : null
          );
          setQuickRegItemLocalId(null);
          setQuickRegInitial(null);
        }}
      />

      {/* Confirm Finalize Modal */}
      <ConfirmModal
        open={confirmFinalizeOpen}
        title="Confirmar Finalização e Baixa no Estoque"
        description={
          detail
            ? `Todos os ${detail.summary.totalItems} produto(s) das ${detail.summary.totalInvoices} nota(s) da Carga Nº ${detail.loadNumber || '-'} estão 100% CONFERIDOS. Deseja efetivar a baixa definitiva no estoque (FEFO)? Esta operação não poderá ser confirmada novamente.`
            : ''
        }
        confirmLabel={finalizing ? 'Finalizando...' : 'Sim, Finalizar e Baixar Estoque'}
        variant="primary"
        loading={finalizing}
        onConfirm={handleFinalizeConference}
        onClose={() => setConfirmFinalizeOpen(false)}
      />

      {/* Confirm Remove NF Modal */}
      <ConfirmModal
        open={Boolean(removeNfTarget)}
        title="Remover Nota Fiscal da Conferência"
        description={
          removeNfTarget
            ? `Deseja remover a NF ${removeNfTarget.invoiceNumber} e todos os seus produtos desta conferência antes da confirmação?`
            : ''
        }
        confirmLabel="Remover NF"
        variant="danger"
        onConfirm={handleRemoveInvoiceConfirmed}
        onClose={() => setRemoveNfTarget(null)}
      />

      {/* Confirm Cancel Conference Modal */}
      <ConfirmModal
        open={confirmCancelConf}
        title="Cancelar Conferência de Saída"
        description="Deseja cancelar e excluir esta conferência pendente? Nenhum saldo de estoque será alterado."
        confirmLabel="Sim, Cancelar Operação"
        variant="danger"
        onConfirm={handleCancelConference}
        onClose={() => setConfirmCancelConf(false)}
      />
    </div>
  );
}
