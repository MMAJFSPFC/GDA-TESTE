import {useProductValues} from '../hooks/useProductValues';
import {VALUE_COLUMNS,reportValueFields} from '../utils/reportValues';
import {ReportValuesPanel} from '../components/ReportValuesPanel';
import React, { useState, useEffect, useCallback, useMemo, useRef } from 'react';
import {
  ScanBarcode,
  ArrowDownToLine,
  ArrowUpFromLine,
  ClipboardCheck,
  Camera,
  Keyboard,
  Plus,
  Trash2,
  CheckCircle2,
  AlertTriangle,
  XCircle,
  FileSpreadsheet,
  FileText,
  History,
  SlidersHorizontal,
  Play,
  Flag,
  RefreshCw,
  Search,
  PackageCheck,
  Save,
  ShieldCheck,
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
  parseNumberBR,
  roundUnits,
  unitsFromBoxes,
} from '../utils/formatters';
import { exportToExcel, exportToPDF, type ExportColumn } from '../utils/exportUtils';
import { BarcodeCameraScanner } from '../components/BarcodeCameraScanner';
import { BarcodeConferenceTab } from '../components/BarcodeConferenceTab';
import { ExitConferenceWorkspace } from '../components/ExitConferenceWorkspace';
import {
  getStockPoolLabel,
  getStockPoolShortLabel,
  resolveEntryStockPoolFrontend,
} from '../utils/productIdentification';
import type {
  BarcodeSessionItemRecord,
  BarcodeSessionSummary,
  CategoryItem,
  DivergenceReportRow,
  DivergenceStatus,
  EntryConferenceCounts,
  ExitConferenceCounts,
  InventoryCountItemRecord,
  InventoryCountSummary,
  MovementTypeItem,
  StockAdjustmentRecord,
  StockPool,
  UnitItem,
} from '../types/wms';

type BarcodeTab = 'conference' | 'exit_conference' | 'entry' | 'exit' | 'count';

interface LookupResponse {
  found: boolean;
  ean: string;
  message?: string;
  product?: {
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
    status: string;
  };
  balancesByPosition?: Array<{
    positionCode: string;
    stockPool: StockPool;
    qtyBoxes: number;
    qtyUnits?: number;
    earliestExpiry: string;
  }>;
  totalNormalBoxes?: number;
  totalImproperBoxes?: number;
  totalResaleBoxes?: number;
  totalNormalUnits?: number;
  totalImproperUnits?: number;
  totalResaleUnits?: number;
}

interface PendingScanRow {
  localId: string;
  clientRequestId: string;
  scannedEan: string;
  productId: string;
  entryCode: string;
  exitCode: string;
  description: string;
  isRegistered: boolean;
  entryUnit: string;
  stockUnit: string;
  qtyPerBox: number;
  originalQty: number;
  unitUsed: string;
  positionCode: string;
  movementType: string;
  stockPool: StockPool;
  expiryDate: string;
  lotNumber: string;
  scannedAt: string;
}

interface DivergenceApiResponse {
  count: InventoryCountSummary;
  movementsAfterReference: number;
  summary: {
    totalLines: number;
    conferido: number;
    divergente: number;
    falta: number;
    sobra: number;
    naoContado: number;
    naoCadastrado: number;
  };
  rows: DivergenceReportRow[];
  adjustments: StockAdjustmentRecord[];
}

export function BarcodeScannerPage() {
  const {products:valuedProducts,catalog,loading:valuesLoading}=useProductValues();
  const { user, notify, bumpRevision } = useAuth();
  const isConferente = user?.role === 'conferente';
  const canEdit = user?.role === 'admin' || user?.role === 'operador';

  const [activeTab, setActiveTab] = useState<BarcodeTab>('conference');
  const [confQueueCount, setConfQueueCount] = useState<number>(0);
  const [exitConfQueueCount, setExitConfQueueCount] = useState<number>(0);

  // Shared master config
  const [movementTypes, setMovementTypes] = useState<MovementTypeItem[]>([]);
  const [unitsList, setUnitsList] = useState<UnitItem[]>([]);
  const [categoriesList, setCategoriesList] = useState<CategoryItem[]>([]);

  // Scanner & Manual EAN Lookup state (shared across active tab)
  const [cameraOpen, setCameraOpen] = useState(false);
  const [manualEanInput, setManualEanInput] = useState('');
  const [lookupLoading, setLookupLoading] = useState(false);
  const [activeLookup, setActiveLookup] = useState<LookupResponse | null>(null);
  const manualInputRef = useRef<HTMLInputElement>(null);

  // Active item draft fields before clicking CONFIRMAR
  const [draftQty, setDraftQty] = useState('1');
  const [draftUnit, setDraftUnit] = useState('UN');
  const [draftPosition, setDraftPosition] = useState('');
  const [draftMovementType, setDraftMovementType] = useState('Compra');
  const [draftExitPool, setDraftExitPool] = useState<StockPool>('normal');
  const [draftExpiryDate, setDraftExpiryDate] = useState('');
  const [draftLotNumber, setDraftLotNumber] = useState('');
  const [draftManualDesc, setDraftManualDesc] = useState('');

  // Quick product registration state when scanned EAN is not registered
  const [quickRegisterOpen, setQuickRegisterOpen] = useState(true);
  const [quickEan, setQuickEan] = useState('');
  const [quickEntryCode, setQuickEntryCode] = useState('');
  const [quickExitCode, setQuickExitCode] = useState('');
  const [quickName, setQuickName] = useState('');
  const [quickCategory, setQuickCategory] = useState('Diversos');
  const [quickCreatingCategory, setQuickCreatingCategory] = useState(false);
  const [quickNewCategory, setQuickNewCategory] = useState('');
  const [quickEntryUnit, setQuickEntryUnit] = useState('UN');
  const [quickQtyPerBox, setQuickQtyPerBox] = useState('12');
  const [quickMinStock, setQuickMinStock] = useState('0');
  const [quickStatus, setQuickStatus] = useState<'Ativo' | 'Inativo'>('Ativo');
  const [savingQuickProduct, setSavingQuickProduct] = useState(false);

  // ENTRY & EXIT pending lists (kept in memory until CONFIRMAR ENTRADA/SAÍDA)
  const [entryScans, setEntryScans] = useState<PendingScanRow[]>([]);
  const [exitScans, setExitScans] = useState<PendingScanRow[]>([]);
  const [sessionNotes, setSessionNotes] = useState('');
  const [confirmingSession, setConfirmingSession] = useState(false);
  const [lastSessionResult, setLastSessionResult] = useState<{
    session: BarcodeSessionSummary;
    items: BarcodeSessionItemRecord[];
  } | null>(null);

  // Session History Drawer
  const [historyOpen, setHistoryOpen] = useState(false);
  const [recentSessions, setRecentSessions] = useState<BarcodeSessionSummary[]>([]);
  const [selectedHistorySession, setSelectedHistorySession] = useState<{
    session: BarcodeSessionSummary;
    items: BarcodeSessionItemRecord[];
  } | null>(null);

  // COUNT (CONTAGEM) state
  const [countsList, setCountsList] = useState<InventoryCountSummary[]>([]);
  const [selectedCount, setSelectedCount] = useState<InventoryCountSummary | null>(null);
  const [countItems, setCountItems] = useState<InventoryCountItemRecord[]>([]);
  const [newCountName, setNewCountName] = useState('');
  const [newCountNotes, setNewCountNotes] = useState('');
  const [creatingCount, setCreatingCount] = useState(false);
  const [savingCountItem, setSavingCountItem] = useState(false);
  const [countSubView, setCountSubView] = useState<'scan' | 'divergence'>('scan');

  // DIVERGENCE REPORT & ADJUSTMENT state
  const [divergenceData, setDivergenceData] = useState<DivergenceApiResponse | null>(null);
  const [loadingDivergence, setLoadingDivergence] = useState(false);
  const [divSearch, setDivSearch] = useState('');
  const [divPosFilter, setDivPosFilter] = useState('');
  const [divSituationFilter, setDivSituationFilter] = useState<'ALL' | 'DIVERGENT' | DivergenceStatus>('ALL');
  const [adjustModalOpen, setAdjustModalOpen] = useState(false);
  const [selectedAdjustKeys, setSelectedAdjustKeys] = useState<Record<string, boolean>>({});
  const [adjustReason, setAdjustReason] = useState('');
  const [applyingAdjust, setApplyingAdjust] = useState(false);

  const loadConfigAndPositions = useCallback(async (): Promise<CategoryItem[]> => {
    try {
      const cfgRes = await apiFetch<{
        categories: CategoryItem[];
        movementTypes: MovementTypeItem[];
        units: UnitItem[];
      }>('/api/config');
      const activeCats = (cfgRes.categories ?? []).filter((c) => c.active);
      setCategoriesList(activeCats);
      setMovementTypes(cfgRes.movementTypes.filter((m) => m.active));
      setUnitsList(cfgRes.units.filter((u) => u.active));
      return activeCats;
    } catch (err) {
      notify('error', err instanceof Error ? err.message : 'Erro ao carregar configurações.');
      return [];
    }
  }, [notify]);

  const loadCounts = useCallback(async () => {
    try {
      const res = await apiFetch<{ counts: InventoryCountSummary[] }>('/api/barcode/counts');
      setCountsList(res.counts);
    } catch (err) {
      notify('error', err instanceof Error ? err.message : 'Erro ao carregar contagens.');
    }
  }, [notify]);

  const loadRecentSessions = useCallback(async () => {
    try {
      const res = await apiFetch<{ sessions: BarcodeSessionSummary[] }>('/api/barcode/sessions');
      setRecentSessions(res.sessions);
    } catch (err) {
      notify('error', err instanceof Error ? err.message : 'Erro ao carregar histórico de leituras.');
    }
  }, [notify]);

  const loadConfQueueCount = useCallback(async () => {
    try {
      const [entryRes, exitRes] = await Promise.all([
        apiFetch<{ counts: EntryConferenceCounts }>('/api/entry-conferences?scope=queue&blind=true').catch(() => null),
        apiFetch<{ counts: ExitConferenceCounts }>('/api/exit-conferences?scope=queue').catch(() => null),
      ]);
      if (entryRes?.counts) setConfQueueCount(entryRes.counts.queueTotal ?? 0);
      if (exitRes?.counts) setExitConfQueueCount(exitRes.counts.queueTotal ?? 0);
    } catch {
      // ignore silently for non-permitted or transient errors
    }
  }, []);

  useEffect(() => {
    if (isConferente && activeTab !== 'conference' && activeTab !== 'exit_conference') {
      setActiveTab('conference');
    }
  }, [isConferente, activeTab]);

  useEffect(() => {
    void loadConfigAndPositions();
    void loadConfQueueCount();
    if (!isConferente) {
      void loadCounts();
      void loadRecentSessions();
    }
  }, [isConferente, loadConfigAndPositions, loadConfQueueCount, loadCounts, loadRecentSessions]);

  // Reset active lookup when switching tab
  const handleTabChange = (tab: BarcodeTab) => {
    if (isConferente && tab !== 'conference' && tab !== 'exit_conference') return;
    setActiveTab(tab);
    setActiveLookup(null);
    setManualEanInput('');
    setDraftManualDesc('');
    setDraftQty('1');
    setDraftExitPool('normal');
    setDraftExpiryDate('');
    setDraftLotNumber('');
    setLastSessionResult(null);
    if (tab === 'entry') {
      setDraftMovementType('Compra');
      setDraftPosition('');
    } else if (tab === 'exit') {
      setDraftMovementType('Venda');
      setDraftPosition('');
    } else {
      setDraftPosition('');
    }
    if (tab === 'conference' || tab === 'exit_conference') {
      void loadConfQueueCount();
    }
  };

  const entryTypes = useMemo(
    () => movementTypes.filter((m) => m.direction === 'entry'),
    [movementTypes]
  );
  const exitTypes = useMemo(
    () => movementTypes.filter((m) => m.direction === 'exit'),
    [movementTypes]
  );

  const currentScans = activeTab === 'entry' ? entryScans : exitScans;
  const setCurrentScans = activeTab === 'entry' ? setEntryScans : setExitScans;

  // Lookup EAN against database
  const performEanLookup = useCallback(
    async (rawCode: string) => {
      const clean = rawCode.trim();
      if (!clean) return;
      setLookupLoading(true);
      setManualEanInput(clean);
      try {
        const res = await apiFetch<LookupResponse>(
          `/api/barcode/lookup?ean=${encodeURIComponent(clean)}`
        );
        setActiveLookup(res);
        setDraftQty('1');
        setDraftManualDesc('');
        setDraftExpiryDate('');
        setDraftLotNumber('');

        if (res.found && res.product) {
          if (activeTab === 'entry') {
            setDraftUnit(res.product.stockUnit || 'CX');
          } else {
            setDraftUnit(res.product.stockUnit || 'CX');
          }
          if (activeTab === 'exit') {
            const preferredPos = res.balancesByPosition?.find(
              (b) => b.stockPool === draftExitPool && b.qtyBoxes > 0.0001
            );
            const normalPos = res.balancesByPosition?.find((b) => b.stockPool === 'normal' && b.qtyBoxes > 0.0001);
            const resalePos = res.balancesByPosition?.find((b) => b.stockPool === 'resale' && b.qtyBoxes > 0.0001);
            const improperPos = res.balancesByPosition?.find((b) => b.stockPool === 'improper' && b.qtyBoxes > 0.0001);
            const chosenPos = preferredPos || normalPos || resalePos || improperPos;
            if (chosenPos) {
              setDraftExitPool(chosenPos.stockPool);
              setDraftPosition(chosenPos.positionCode);
            }
          }
        } else {
          setDraftUnit('UN');
          setQuickRegisterOpen(true);
          setQuickEan(res.ean || clean);
          setQuickEntryCode('');
          setQuickExitCode('');
          setQuickName('');
          setQuickCategory(categoriesList[0]?.name || 'Diversos');
          setQuickCreatingCategory(categoriesList.length === 0);
          setQuickNewCategory('');
          setQuickEntryUnit('UN');
          setQuickQtyPerBox('12');
          setQuickMinStock('0');
          setQuickStatus('Ativo');
          notify('warning', `EAN ${clean}: PRODUTO NÃO CADASTRADO. Preencha os dados para cadastrar na hora.`);
        }
      } catch (err) {
        notify('error', err instanceof Error ? err.message : 'Erro ao consultar código de barras.');
      } finally {
        setLookupLoading(false);
      }
    },
    [activeTab, categoriesList, draftExitPool, notify]
  );

  const handleSaveQuickProduct = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!canEdit) {
      notify('error', 'Seu perfil não possui permissão para cadastrar produtos.');
      return;
    }

    const eanClean = quickEan.trim();
    const entryCodeClean = quickEntryCode.trim();
    const exitCodeClean = quickExitCode.trim();
    const nameClean = quickName.trim().toUpperCase();
    const resolvedCategory = quickCreatingCategory ? quickNewCategory.trim().toUpperCase() : quickCategory.trim();
    const entryUnitUpper = quickEntryUnit.trim().toUpperCase() || 'UN';
    const factor = entryUnitUpper === 'CX' ? 1 : parseNumberBR(quickQtyPerBox);
    const minStockNum = parseNumberBR(quickMinStock || '0');

    if (!eanClean && !entryCodeClean && !exitCodeClean) {
      notify('error', 'Informe ao menos um identificador (EAN, Código de Caixa ou Código de saída).');
      return;
    }
    if (!nameClean) {
      notify('error', 'Informe a descrição / nome do produto.');
      return;
    }
    if (!resolvedCategory) {
      notify('error', 'Informe ou selecione a categoria do produto.');
      return;
    }
    if (!Number.isFinite(factor) || factor <= 0) {
      notify('error', 'Quantidade por caixa deve ser maior que zero.');
      return;
    }
    if (entryUnitUpper === 'CX' && factor !== 1) {
      notify('error', 'Quando a unidade de entrada já é CX, a quantidade por caixa deve ser 1.');
      return;
    }
    if (!Number.isFinite(minStockNum) || minStockNum < 0) {
      notify('error', 'Estoque mínimo inválido.');
      return;
    }

    setSavingQuickProduct(true);
    try {
      const res = await apiFetch<{
        product: NonNullable<LookupResponse['product']>;
      }>('/api/barcode/products', {
        method: 'POST',
        body: JSON.stringify({
          entryCode: entryCodeClean,
          exitCode: exitCodeClean,
          ean: eanClean,
          name: nameClean,
          category: resolvedCategory,
          entryUnit: entryUnitUpper,
          stockUnit: 'CX',
          qtyPerBox: factor,
          minStock: minStockNum,
          status: quickStatus,
        }),
      });

      const created = res.product;
      await loadConfigAndPositions();
      bumpRevision();

      setActiveLookup({
        found: true,
        ean: created.ean || eanClean,
        product: created,
        balancesByPosition: [],
        totalNormalBoxes: 0,
        totalImproperBoxes: 0,
        totalResaleBoxes: 0,
        totalNormalUnits: 0,
        totalImproperUnits: 0,
        totalResaleUnits: 0,
      });
      setManualEanInput(created.ean || eanClean);
      setDraftUnit(created.stockUnit || 'CX');
      setQuickRegisterOpen(false);
      notify(
        'success',
        `Produto "${created.name}" cadastrado com sucesso! Informe a quantidade e clique em CONFIRMAR.`
      );
    } catch (err) {
      notify('error', err instanceof Error ? err.message : 'Erro ao cadastrar produto.');
    } finally {
      setSavingQuickProduct(false);
    }
  };

  const handleManualSearchSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    void performEanLookup(manualEanInput);
  };

  const handleResetForNewScan = (openCam: boolean) => {
    setActiveLookup(null);
    setManualEanInput('');
    setDraftQty('1');
    setDraftExitPool('normal');
    setDraftManualDesc('');
    setDraftExpiryDate('');
    setDraftLotNumber('');
    if (openCam) {
      setCameraOpen(true);
    } else {
      setTimeout(() => manualInputRef.current?.focus(), 50);
    }
  };

  const activeScannerPool: StockPool = useMemo(() => {
    if (activeTab === 'entry') {
      return resolveEntryStockPoolFrontend(draftMovementType, entryTypes);
    }
    return draftExitPool;
  }, [activeTab, entryTypes, draftMovementType, draftExitPool]);

  const activeExitPool: StockPool = draftExitPool;

  const activeExitAvailableUnitsInPos = useMemo(() => {
    if (!activeLookup?.found || !activeLookup.product || !activeLookup.balancesByPosition) return 0;
    const normPos = normalizePositionCode(draftPosition);
    const qtyPerBox = activeLookup.product.qtyPerBox || 1;
    return roundUnits(
      activeLookup.balancesByPosition
        .filter((b) => b.stockPool === activeExitPool && (!normPos || normalizePositionCode(b.positionCode) === normPos))
        .reduce((s, b) => s + (b.qtyUnits ?? unitsFromBoxes(b.qtyBoxes, qtyPerBox)), 0)
    );
  }, [activeLookup, draftPosition, activeExitPool]);

  // Also calculate how much is ALREADY queued in exitScans for same product + pallet + pool
  const alreadyQueuedExitUnits = useMemo(() => {
    if (activeTab !== 'exit' || !activeLookup?.found || !activeLookup.product) return 0;
    const normPos = normalizePositionCode(draftPosition);
    return roundUnits(
      exitScans
        .filter(
          (s) =>
            s.isRegistered &&
            s.productId === activeLookup.product!.id &&
            s.stockPool === activeExitPool &&
            (!normPos || normalizePositionCode(s.positionCode) === normPos || !normalizePositionCode(s.positionCode))
        )
        .reduce((sum, s) => {
          const conv = calculateConvertedBoxes(s.originalQty, s.unitUsed, s.stockUnit, s.qtyPerBox);
          return sum + (conv.error ? 0 : conv.convertedUnits);
        }, 0)
    );
  }, [activeTab, activeLookup, draftPosition, activeExitPool, exitScans]);

  const draftConvertedPreview = useMemo(() => {
    const qtyNum = parseNumberBR(draftQty);
    if (!Number.isFinite(qtyNum) || qtyNum <= 0) return null;
    if (!activeLookup?.found || !activeLookup.product) {
      return { qty: qtyNum, unit: draftUnit, convertedBoxes: qtyNum, convertedUnits: roundUnits(qtyNum) };
    }
    const conv = calculateConvertedBoxes(qtyNum, draftUnit, activeLookup.product.stockUnit, activeLookup.product.qtyPerBox);
    return {
      qty: qtyNum,
      unit: draftUnit,
      convertedBoxes: conv.convertedQty,
      convertedUnits: conv.convertedUnits,
      error: conv.error,
    };
  }, [draftQty, draftUnit, activeLookup]);

  // Confirm single scanned item into ENTRY / EXIT list (or auto-save into COUNT)
  const handleAddScannedItem = async () => {
    if (!canEdit) {
      notify('error', 'Seu perfil não possui permissão para lançar movimentações ou contagens.');
      return;
    }

    const qtyNum = parseNumberBR(draftQty);
    if (!Number.isFinite(qtyNum) || qtyNum <= 0) {
      notify('error', 'Informe uma quantidade válida maior que zero.');
      return;
    }

    const pos = normalizePositionCode(draftPosition);

    const eanClean = (activeLookup?.ean || manualEanInput).trim();
    const isReg = Boolean(activeLookup?.found && activeLookup.product);

    if (!isReg && !eanClean && !draftManualDesc.trim()) {
      notify('error', 'Leia um código de barras ou informe a descrição do produto.');
      return;
    }

    // COUNT TAB -> persist immediately to DB
    if (activeTab === 'count') {
      if (!selectedCount) {
        notify('error', 'Inicie ou selecione uma contagem antes de registrar leituras.');
        return;
      }
      if (selectedCount.status !== 'Em andamento') {
        notify('error', 'Esta contagem já foi finalizada.');
        return;
      }
      setSavingCountItem(true);
      try {
        const res = await apiFetch<{ item: InventoryCountItemRecord }>(
          `/api/barcode/counts/${selectedCount.id}/items`,
          {
            method: 'POST',
            body: JSON.stringify({
              scannedEan: eanClean,
              description: draftManualDesc.trim().toUpperCase(),
              originalQty: qtyNum,
              unitUsed: draftUnit,
              positionCode: pos,
            }),
          }
        );
        setCountItems((prev) => [...prev, res.item]);
        notify(
          isReg ? 'success' : 'warning',
          isReg
            ? `Leitura #${res.item.scanOrder} registrada na contagem (${res.item.descriptionSnapshot}).`
            : `Item não cadastrado #${res.item.scanOrder} registrado na contagem para análise.`
        );
        handleResetForNewScan(false);
        void loadCounts();
      } catch (err) {
        notify('error', err instanceof Error ? err.message : 'Erro ao registrar leitura na contagem.');
      } finally {
        setSavingCountItem(false);
      }
      return;
    }

    // EXIT TAB -> strictly forbid exceeding available balance in chosen stockPool
    if (activeTab === 'exit' && isReg && activeLookup?.product) {
      const conv = calculateConvertedBoxes(
        qtyNum,
        draftUnit,
        activeLookup.product.stockUnit,
        activeLookup.product.qtyPerBox
      );
      if (conv.error) {
        notify('error', conv.error);
        return;
      }
      const remainingAvailableUnits = Math.max(0, roundUnits(activeExitAvailableUnitsInPos - alreadyQueuedExitUnits));
      if (conv.convertedUnits > remainingAvailableUnits + 1e-5) {
        notify(
          'error',
          `Saída bloqueada (${getStockPoolLabel(activeExitPool)}): saldo insuficiente${pos ? ` no ${formatPalletLabel(pos)}` : ''}. Disponível: ${formatBoxesAndUnits(remainingAvailableUnits, activeLookup.product.qtyPerBox, activeLookup.product.entryUnit, activeLookup.product.stockUnit)}, solicitado: ${formatBoxesAndUnits(conv.convertedUnits, activeLookup.product.qtyPerBox, activeLookup.product.entryUnit, activeLookup.product.stockUnit)}.`
        );
        return;
      }
    }

    const newRow: PendingScanRow = {
      localId: crypto.randomUUID(),
      clientRequestId: crypto.randomUUID(),
      scannedEan: eanClean || (activeLookup?.product?.ean ?? ''),
      productId: isReg ? activeLookup!.product!.id : '',
      entryCode: isReg ? activeLookup!.product!.entryCode : '',
      exitCode: isReg ? activeLookup!.product!.exitCode : '',
      description: isReg
        ? activeLookup!.product!.name
        : draftManualDesc.trim().toUpperCase() || 'PRODUTO NÃO CADASTRADO',
      isRegistered: isReg,
      entryUnit: isReg ? activeLookup!.product!.entryUnit : draftUnit,
      stockUnit: isReg ? activeLookup!.product!.stockUnit : draftUnit,
      qtyPerBox: isReg ? activeLookup!.product!.qtyPerBox : 1,
      originalQty: qtyNum,
      unitUsed: draftUnit.trim().toUpperCase() || 'UN',
      positionCode: pos,
      movementType: draftMovementType.trim() || (activeTab === 'entry' ? 'Compra' : 'Venda'),
      stockPool: activeScannerPool,
      expiryDate: draftExpiryDate.trim(),
      lotNumber: draftLotNumber.trim(),
      scannedAt: new Date().toISOString(),
    };

    setCurrentScans((prev) => [...prev, newRow]);
    setLastSessionResult(null);
    notify(
      isReg ? 'success' : 'warning',
      isReg
        ? `"${newRow.description}" adicionado à lista de ${activeTab === 'entry' ? 'entrada' : 'saída'}.`
        : `Item não cadastrado adicionado como pendente de revisão (${newRow.scannedEan}).`
    );
    handleResetForNewScan(false);
  };

  // Accumulated summary grouped by product + stockPool for ENTRY / EXIT
  const groupedScanSummary = useMemo(() => {
    const map = new Map<
      string,
      {
        key: string;
        productId: string;
        scannedEan: string;
        description: string;
        stockPool: StockPool;
        isRegistered: boolean;
        scansCount: number;
        totalOriginalQty: number;
        totalConvertedBoxes: number;
        totalConvertedUnits: number;
        entryUnit: string;
        stockUnit: string;
        qtyPerBox: number;
        positions: string[];
      }
    >();

    for (const r of currentScans) {
      const key = r.isRegistered
        ? `reg:${r.productId}:${r.stockPool}`
        : `unreg:${r.scannedEan}:${r.description}`;
      const conv = r.isRegistered
        ? calculateConvertedBoxes(r.originalQty, r.unitUsed, r.stockUnit, r.qtyPerBox)
        : { convertedQty: r.originalQty, convertedUnits: roundUnits(r.originalQty) };
      const boxes = 'error' in conv && conv.error ? 0 : conv.convertedQty;
      const units = 'error' in conv && conv.error ? 0 : conv.convertedUnits;
      const existing = map.get(key);
      if (existing) {
        existing.scansCount += 1;
        existing.totalOriginalQty = roundUnits(existing.totalOriginalQty + r.originalQty);
        existing.totalConvertedUnits = roundUnits(existing.totalConvertedUnits + units);
        existing.totalConvertedBoxes = Number((existing.totalConvertedBoxes + boxes).toFixed(6));
        if (!existing.positions.includes(r.positionCode)) {
          existing.positions.push(r.positionCode);
        }
      } else {
        map.set(key, {
          key,
          productId: r.productId,
          scannedEan: r.scannedEan,
          description: r.description,
          stockPool: r.stockPool,
          isRegistered: r.isRegistered,
          scansCount: 1,
          totalOriginalQty: r.originalQty,
          totalConvertedBoxes: boxes,
          totalConvertedUnits: units,
          entryUnit: r.entryUnit,
          stockUnit: r.stockUnit,
          qtyPerBox: r.qtyPerBox,
          positions: [r.positionCode],
        });
      }
    }
    return Array.from(map.values());
  }, [currentScans]);

  const handleConfirmOperation = async () => {
    if (
      activeTab === 'count' ||
      activeTab === 'conference' ||
      activeTab === 'exit_conference' ||
      currentScans.length === 0
    )
      return;
    setConfirmingSession(true);
    try {
      const res = await apiFetch<{
        ok: boolean;
        idempotent: boolean;
        session: BarcodeSessionSummary;
        items: BarcodeSessionItemRecord[];
        confirmedCount: number;
        unregisteredCount: number;
      }>('/api/barcode/sessions/confirm', {
        method: 'POST',
        body: JSON.stringify({
          direction: activeTab,
          defaultMovementType: activeTab === 'entry' ? 'Compra' : 'Venda',
          defaultPositionCode: '',
          notes: sessionNotes,
          items: currentScans.map((s) => ({
            clientRequestId: s.clientRequestId,
            scannedEan: s.scannedEan,
            productId: s.productId,
            description: s.description,
            originalQty: s.originalQty,
            unitUsed: s.unitUsed,
            positionCode: s.positionCode,
            movementType: s.movementType,
            stockPool: s.stockPool,
            expiryDate: s.expiryDate,
            lotNumber: s.lotNumber,
            scannedAt: s.scannedAt,
          })),
        }),
      });

      setLastSessionResult({ session: res.session, items: res.items });
      setCurrentScans([]);
      setSessionNotes('');
      setActiveLookup(null);
      bumpRevision();
      void loadRecentSessions();

      if (res.unregisteredCount > 0 && res.confirmedCount > 0) {
        notify(
          'warning',
          `${res.confirmedCount} leitura(s) confirmada(s) no estoque. ${res.unregisteredCount} item(ns) não cadastrado(s) ficaram pendentes de revisão.`
        );
      } else if (res.confirmedCount > 0) {
        notify(
          'success',
          `${res.confirmedCount} ${activeTab === 'entry' ? 'entrada(s)' : 'saída(s)'} gravada(s) com sucesso no estoque oficial!`
        );
      } else {
        notify(
          'warning',
          'Nenhum item cadastrado foi confirmado. Itens não cadastrados foram registrados como pendentes.'
        );
      }
    } catch (err) {
      notify('error', err instanceof Error ? err.message : 'Erro ao confirmar operação.');
    } finally {
      setConfirmingSession(false);
    }
  };

  const handleCancelOperation = () => {
    if (currentScans.length > 0 && !window.confirm('Deseja limpar todas as leituras ainda não confirmadas?')) {
      return;
    }
    setCurrentScans([]);
    setActiveLookup(null);
    setManualEanInput('');
    setSessionNotes('');
    setLastSessionResult(null);
  };

  // ==================== CONTAGEM HANDLERS ====================

  const handleStartNewCount = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!canEdit) return;
    setCreatingCount(true);
    try {
      const res = await apiFetch<{ count: InventoryCountSummary; items: InventoryCountItemRecord[] }>(
        '/api/barcode/counts',
        {
          method: 'POST',
          body: JSON.stringify({ name: newCountName.trim().toUpperCase(), notes: newCountNotes.trim() }),
        }
      );
      setSelectedCount(res.count);
      setCountItems([]);
      setCountSubView('scan');
      setDivergenceData(null);
      setNewCountName('');
      setNewCountNotes('');
      notify('success', `Contagem "${res.count.name}" iniciada. O estoque oficial não foi alterado.`);
      void loadCounts();
    } catch (err) {
      notify('error', err instanceof Error ? err.message : 'Erro ao iniciar contagem.');
    } finally {
      setCreatingCount(false);
    }
  };

  const handleOpenCount = async (countId: string, subView: 'scan' | 'divergence' = 'scan') => {
    try {
      const res = await apiFetch<{ count: InventoryCountSummary; items: InventoryCountItemRecord[] }>(
        `/api/barcode/counts/${countId}`
      );
      setSelectedCount(res.count);
      setCountItems(res.items);
      setCountSubView(subView);
      if (subView === 'divergence') {
        void loadDivergenceReport(countId);
      }
    } catch (err) {
      notify('error', err instanceof Error ? err.message : 'Erro ao abrir contagem.');
    }
  };

  const handleUpdateCountItem = async (
    itemId: string,
    patch: { originalQty?: number; positionCode?: string; description?: string }
  ) => {
    if (!selectedCount || selectedCount.status !== 'Em andamento') return;
    try {
      const res = await apiFetch<{ item: InventoryCountItemRecord }>(
        `/api/barcode/counts/${selectedCount.id}/items/${itemId}`,
        {
          method: 'PUT',
          body: JSON.stringify(patch),
        }
      );
      setCountItems((prev) => prev.map((it) => (it.id === itemId ? res.item : it)));
      void loadCounts();
    } catch (err) {
      notify('error', err instanceof Error ? err.message : 'Erro ao atualizar item da contagem.');
    }
  };

  const handleDeleteCountItem = async (itemId: string) => {
    if (!selectedCount || selectedCount.status !== 'Em andamento') return;
    try {
      await apiFetch(`/api/barcode/counts/${selectedCount.id}/items/${itemId}`, { method: 'DELETE' });
      setCountItems((prev) => prev.filter((it) => it.id !== itemId));
      void loadCounts();
    } catch (err) {
      notify('error', err instanceof Error ? err.message : 'Erro ao remover item da contagem.');
    }
  };

  const handleFinishCount = async () => {
    if (!selectedCount || selectedCount.status === 'Finalizada') return;
    if (
      !window.confirm(
        `Finalizar a contagem "${selectedCount.name}"? Após finalizar, não será possível adicionar novas leituras (o estoque oficial permanece inalterado).`
      )
    ) {
      return;
    }
    try {
      const res = await apiFetch<{ count: InventoryCountSummary }>(
        `/api/barcode/counts/${selectedCount.id}/finish`,
        { method: 'POST' }
      );
      setSelectedCount(res.count);
      notify('success', 'Contagem finalizada com sucesso! Veja o Relatório de Divergência para análise.');
      void loadCounts();
      void loadDivergenceReport(res.count.id);
      setCountSubView('divergence');
    } catch (err) {
      notify('error', err instanceof Error ? err.message : 'Erro ao finalizar contagem.');
    }
  };

  // Count accumulated summaries: by (product + position) and overall by product
  const countSummaryByPos = useMemo(() => {
    const map = new Map<
      string,
      {
        key: string;
        ean: string;
        description: string;
        positionCode: string;
        isRegistered: boolean;
        scansCount: number;
        totalQty: number;
        unitLabel: string;
      }
    >();
    for (const item of countItems) {
      const key = item.isRegistered
        ? `reg:${item.productId}:${item.positionCode}`
        : `unreg:${item.scannedEan}:${item.descriptionSnapshot}:${item.positionCode}`;
      const existing = map.get(key);
      if (existing) {
        existing.scansCount += 1;
        existing.totalQty = Number((existing.totalQty + item.convertedQty).toFixed(4));
      } else {
        map.set(key, {
          key,
          ean: item.scannedEan,
          description: item.descriptionSnapshot,
          positionCode: item.positionCode,
          isRegistered: item.isRegistered,
          scansCount: 1,
          totalQty: item.convertedQty,
          unitLabel: item.isRegistered ? 'CX' : item.unitUsed,
        });
      }
    }
    return Array.from(map.values());
  }, [countItems]);

  const countSummaryOverall = useMemo(() => {
    const map = new Map<
      string,
      {
        key: string;
        ean: string;
        description: string;
        isRegistered: boolean;
        scansCount: number;
        totalQty: number;
        unitLabel: string;
        positionsCount: number;
        positions: string[];
      }
    >();
    for (const row of countSummaryByPos) {
      const key = row.isRegistered ? `reg:${row.description}:${row.ean}` : `unreg:${row.ean}:${row.description}`;
      const existing = map.get(key);
      if (existing) {
        existing.scansCount += row.scansCount;
        existing.totalQty = Number((existing.totalQty + row.totalQty).toFixed(4));
        if (!existing.positions.includes(row.positionCode)) {
          existing.positions.push(row.positionCode);
          existing.positionsCount = existing.positions.length;
        }
      } else {
        map.set(key, {
          key,
          ean: row.ean,
          description: row.description,
          isRegistered: row.isRegistered,
          scansCount: row.scansCount,
          totalQty: row.totalQty,
          unitLabel: row.unitLabel,
          positionsCount: 1,
          positions: [row.positionCode],
        });
      }
    }
    return Array.from(map.values());
  }, [countSummaryByPos]);

  // ==================== DIVERGENCE REPORT & ADJUST ====================

  const loadDivergenceReport = useCallback(
    async (countId: string) => {
      setLoadingDivergence(true);
      try {
        const res = await apiFetch<DivergenceApiResponse>(`/api/barcode/counts/${countId}/divergence`);
        setDivergenceData(res);
      } catch (err) {
        notify('error', err instanceof Error ? err.message : 'Erro ao gerar relatório de divergência.');
      } finally {
        setLoadingDivergence(false);
      }
    },
    [notify]
  );

  const filteredDivergenceRows = useMemo(() => {
    if (!divergenceData) return [];
    const q = divSearch.trim().toLowerCase();
    const posQ = normalizePositionCode(divPosFilter);
    return divergenceData.rows.filter((r) => {
      if (
        q &&
        !r.description.toLowerCase().includes(q) &&
        !r.ean.toLowerCase().includes(q) &&
        !r.entryCode.toLowerCase().includes(q) &&
        !r.exitCode.toLowerCase().includes(q)
      ) {
        return false;
      }
      if (posQ && !normalizePositionCode(r.positionCode).includes(posQ)) return false;
      if (divSituationFilter === 'DIVERGENT' && r.situation === 'Conferido') return false;
      if (divSituationFilter !== 'ALL' && divSituationFilter !== 'DIVERGENT' && r.situation !== divSituationFilter) {
        return false;
      }
      return true;
    });
  }, [divergenceData, divSearch, divPosFilter, divSituationFilter]);

  const adjustableRows = useMemo(() => {
    if (!divergenceData) return [];
    return divergenceData.rows.filter((r) => r.isRegistered && Math.abs(r.countedQty - r.liveSystemQty) > 0.0001);
  }, [divergenceData]);

  const handleOpenAdjustModal = () => {
    const initial: Record<string, boolean> = {};
    for (const r of adjustableRows) {
      if (!r.alreadyAdjusted) {
        initial[r.rowKey] = true;
      }
    }
    setSelectedAdjustKeys(initial);
    setAdjustReason('');
    setAdjustModalOpen(true);
  };

  const handleConfirmAdjustment = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!selectedCount || !divergenceData) return;
    const chosen = adjustableRows.filter((r) => selectedAdjustKeys[r.rowKey]);
    if (chosen.length === 0) {
      notify('error', 'Selecione ao menos uma divergência para ajustar.');
      return;
    }
    if (!adjustReason.trim()) {
      notify('error', 'Informe a justificativa do ajuste de inventário.');
      return;
    }
    setApplyingAdjust(true);
    try {
      const res = await apiFetch<{ adjustedCount: number }>(`/api/barcode/counts/${selectedCount.id}/adjust`, {
        method: 'POST',
        body: JSON.stringify({
          reason: adjustReason.trim(),
          items: chosen.map((r) => ({
            productId: r.productId,
            positionCode: r.positionCode,
            countedQty: r.countedQty,
          })),
        }),
      });
      notify('success', `${res.adjustedCount} ajuste(s) oficial(is) aplicado(s) no estoque com sucesso!`);
      setAdjustModalOpen(false);
      await loadDivergenceReport(selectedCount.id);
    } catch (err) {
      notify('error', err instanceof Error ? err.message : 'Erro ao aplicar ajuste no estoque.');
    } finally {
      setApplyingAdjust(false);
    }
  };

  const handleExportCountExcel = () => {
    if(valuesLoading){notify('warning','Aguarde o carregamento dos valores do cadastro.');return;}
    if (!selectedCount) return;
    const cols: ExportColumn[] = [
      ...VALUE_COLUMNS,
      { header: 'Ordem', key: 'scanOrder', align: 'right' },
      { header: 'EAN', key: 'scannedEan' },
      { header: 'Descrição', key: 'descriptionSnapshot' },
      { header: 'Cadastro', key: 'cadStatus' },
      { header: 'Número do Palete', key: 'palletLabel' },
      { header: 'Qtd. Original', key: 'originalQty', align: 'right' },
      { header: 'Unidade', key: 'unitUsed' },
      { header: 'Qtd. Convertida (CX)', key: 'convertedQty', align: 'right' },
      { header: 'Operador', key: 'userName' },
      { header: 'Data/Hora Leitura', key: 'scannedAtBr' },
    ];
    exportToExcel(
      `contagem-${selectedCount.name.replace(/\s+/g, '-').toLowerCase()}.xlsx`,
      'Contagem',
      cols,
      countItems.map((it) => ({
        ...it,
        ...reportValueFields(catalog.get(it.productId),it.convertedQty*(catalog.get(it.productId)?.qtyPerBox??1)),
        palletLabel: formatPalletLabel(it.positionCode),
        cadStatus: it.isRegistered ? 'Cadastrado' : 'Não cadastrado',
        scannedAtBr: formatDateTimeBR(it.scannedAt),
      }))
    );
  };

  const handleExportCountPDF = () => {
    if(valuesLoading){notify('warning','Aguarde o carregamento dos valores do cadastro.');return;}
    if (!selectedCount) return;
    const cols: ExportColumn[] = [
      ...VALUE_COLUMNS,
      { header: '#', key: 'scanOrder', align: 'right' },
      { header: 'EAN', key: 'scannedEan' },
      { header: 'Produto', key: 'descriptionSnapshot' },
      { header: 'Número do Palete', key: 'positionCode' },
      { header: 'Qtd. Lida', key: 'qtyLabel', align: 'right' },
      { header: 'Total CX', key: 'convertedLabel', align: 'right' },
      { header: 'Status', key: 'cadStatus' },
    ];
    exportToPDF(
      `contagem-${selectedCount.name.replace(/\s+/g, '-').toLowerCase()}.pdf`,
      `Contagem Física: ${selectedCount.name}`,
      `Status: ${selectedCount.status} · Referência: ${formatDateTimeBR(selectedCount.referenceAt)}`,
      cols,
      countItems.map((it) => ({
        ...reportValueFields(catalog.get(it.productId),it.convertedQty*(catalog.get(it.productId)?.qtyPerBox??1)),
        scanOrder: it.scanOrder,
        scannedEan: it.scannedEan || '-',
        descriptionSnapshot: it.descriptionSnapshot,
        positionCode: formatPalletLabel(it.positionCode),
        qtyLabel: `${formatQty(it.originalQty)} ${it.unitUsed}`,
        convertedLabel: it.isRegistered ? `${formatQty(it.convertedQty)} CX` : '-',
        cadStatus: it.isRegistered ? 'Cadastrado' : 'Não cadastrado',
      }))
    );
  };

  const handleExportDivergenceExcel = () => {
    if(valuesLoading){notify('warning','Aguarde o carregamento dos valores do cadastro.');return;}
    if (!selectedCount || !divergenceData) return;
    const cols: ExportColumn[] = [
      ...VALUE_COLUMNS,
      { header: 'Código de Caixa', key: 'entryCode' },
      { header: 'Código de saída', key: 'exitCode' },
      { header: 'EAN', key: 'ean' },
      { header: 'Descrição do produto', key: 'description' },
      { header: 'Número do Palete', key: 'palletLabel' },
      { header: 'Estoque registrado no sistema', key: 'systemQty', align: 'right' },
      { header: 'Quantidade contada', key: 'countedQty', align: 'right' },
      { header: 'Diferença', key: 'difference', align: 'right' },
      { header: 'Situação', key: 'situation' },
    ];
    exportToExcel(
      `divergencia-${selectedCount.name.replace(/\s+/g, '-').toLowerCase()}.xlsx`,
      'Divergências',
      cols,
      filteredDivergenceRows.map((r) => ({ ...r,...reportValueFields(catalog.get(r.productId),r.countedQty*(catalog.get(r.productId)?.qtyPerBox??1)), palletLabel: formatPalletLabel(r.positionCode) }))
    );
  };

  const handleExportDivergencePDF = () => {
    if(valuesLoading){notify('warning','Aguarde o carregamento dos valores do cadastro.');return;}
    if (!selectedCount || !divergenceData) return;
    const cols: ExportColumn[] = [
      ...VALUE_COLUMNS,
      { header: 'Código de Caixa', key: 'entryCode' },
      { header: 'Cód. Saí.', key: 'exitCode' },
      { header: 'EAN', key: 'ean' },
      { header: 'Descrição do produto', key: 'description' },
      { header: 'Número do Palete', key: 'positionCode' },
      { header: 'Sistema (CX)', key: 'systemLabel', align: 'right' },
      { header: 'Contada (CX)', key: 'countedLabel', align: 'right' },
      { header: 'Diferença', key: 'diffLabel', align: 'right' },
      { header: 'Situação', key: 'situation' },
    ];
    exportToPDF(
      `divergencia-${selectedCount.name.replace(/\s+/g, '-').toLowerCase()}.pdf`,
      'Relatório de Divergência de Estoque',
      `Contagem: ${selectedCount.name} · Referência: ${formatDateTimeBR(selectedCount.referenceAt)}`,
      cols,
      filteredDivergenceRows.map((r) => ({
        ...reportValueFields(catalog.get(r.productId),r.countedQty*(catalog.get(r.productId)?.qtyPerBox??1)),
        entryCode: r.entryCode || '-',
        exitCode: r.exitCode || '-',
        ean: r.ean || '-',
        description: r.description,
        positionCode: formatPalletLabel(r.positionCode),
        systemLabel: formatQty(r.systemQty, 4),
        countedLabel: formatQty(r.countedQty, 4),
        diffLabel: `${r.difference > 0 ? '+' : ''}${formatQty(r.difference, 4)}`,
        situation: r.situation,
      }))
    );
  };

  const openSessionDetail = async (id: string) => {
    try {
      const res = await apiFetch<{ session: BarcodeSessionSummary; items: BarcodeSessionItemRecord[] }>(
        `/api/barcode/sessions/${id}`
      );
      setSelectedHistorySession(res);
    } catch (err) {
      notify('error', err instanceof Error ? err.message : 'Erro ao carregar detalhes da sessão.');
    }
  };

  return (
    <div className="space-y-5">
      {activeTab==='count'&&selectedCount&&<details className="bg-white border rounded-lg p-3"><summary className="cursor-pointer text-sm font-semibold">VALORES DA CONTAGEM</summary><ReportValuesPanel products={valuedProducts} scope={countItems.map(it=>({productId:it.productId,quantityUnits:it.convertedQty*(catalog.get(it.productId)?.qtyPerBox??1)}))}/></details>}
      {/* Header & Top Submenu Tabs */}
      <div className="bg-white border border-slate-200 rounded-lg p-4 space-y-4">
        <div className="flex flex-col md:flex-row md:items-center md:justify-between gap-3">
          <div>
            <h1 className="font-display text-lg sm:text-xl font-bold text-slate-900 flex items-center gap-2">
              <ScanBarcode className="w-5 h-5 text-blue-700" />
              <span>{isConferente ? 'Conferência de Entradas' : 'Leitor de Código de Barras'}</span>
            </h1>
            <p className="text-xs sm:text-sm text-slate-500 mt-0.5">
              {isConferente
                ? 'Conferência física cega de notas fiscais pendentes pelo leitor de código de barras.'
                : 'Leitura por câmera do celular ou código manual integrada a Conferência de Entradas, Entradas e Saídas (FEFO). Para contagens, utilize o menu INVENTÁRIO.'}
            </p>
          </div>
          {!isConferente && (
            <button
              type="button"
              onClick={() => {
                setHistoryOpen((prev) => !prev);
                void loadRecentSessions();
              }}
              className="min-h-[44px] px-4 py-2 text-xs font-semibold border border-slate-300 rounded-md bg-white hover:bg-slate-50 text-slate-700 flex items-center justify-center gap-2 shrink-0"
            >
              <History className="w-4 h-4" />
              <span>{historyOpen ? 'Ocultar Histórico' : 'Histórico de Leituras'}</span>
            </button>
          )}
        </div>

        {/* Menu Principal do Leitor de Código de Barras: ENTRADAS | SAÍDAS | CONTAGEM */}
        <div className="space-y-3">
          <div className={`grid grid-cols-1 sm:grid-cols-2 gap-2.5`}>
            {/* 1. ENTRADAS */}
            <button
              type="button"
              onClick={() => handleTabChange(activeTab === 'entry' ? 'entry' : 'conference')}
              className={`min-h-[52px] px-4 py-3 rounded-lg text-xs sm:text-sm font-bold border-2 flex items-center justify-between gap-2 transition-all ${
                activeTab === 'conference' || activeTab === 'entry'
                  ? 'bg-indigo-700 border-indigo-700 text-white shadow-sm'
                  : 'bg-slate-50 border-slate-200 text-slate-800 hover:border-indigo-300 hover:bg-indigo-50/40'
              }`}
            >
              <div className="flex items-center gap-2">
                <ArrowDownToLine className="w-4 h-4 shrink-0" />
                <span>ENTRADAS</span>
              </div>
              {confQueueCount > 0 && (
                <span
                  className={`px-2 py-0.5 text-[11px] font-mono font-bold rounded ${
                    activeTab === 'conference' || activeTab === 'entry'
                      ? 'bg-white text-indigo-800'
                      : 'bg-indigo-600 text-white'
                  }`}
                >
                  {confQueueCount} NF(s)
                </span>
              )}
            </button>

            {/* 2. SAÍDAS */}
            <button
              type="button"
              onClick={() => handleTabChange(activeTab === 'exit' ? 'exit' : 'exit_conference')}
              className={`min-h-[52px] px-4 py-3 rounded-lg text-xs sm:text-sm font-bold border-2 flex items-center justify-between gap-2 transition-all ${
                activeTab === 'exit_conference' || activeTab === 'exit'
                  ? 'bg-blue-700 border-blue-700 text-white shadow-sm'
                  : 'bg-slate-50 border-slate-200 text-slate-800 hover:border-blue-300 hover:bg-blue-50/40'
              }`}
            >
              <div className="flex items-center gap-2">
                <ArrowUpFromLine className="w-4 h-4 shrink-0" />
                <span>SAÍDAS</span>
              </div>
              {exitConfQueueCount > 0 && (
                <span
                  className={`px-2 py-0.5 text-[11px] font-mono font-bold rounded ${
                    activeTab === 'exit_conference' || activeTab === 'exit'
                      ? 'bg-white text-blue-800'
                      : 'bg-blue-600 text-white'
                  }`}
                >
                  {exitConfQueueCount} Carga(s)
                </span>
              )}
            </button>



          </div>

          {/* Sub-options inside ENTRADAS */}
          {(activeTab === 'conference' || activeTab === 'entry') && !isConferente && (
            <div className="flex flex-wrap items-center gap-2 pt-1 border-t border-slate-100">
              <button
                type="button"
                onClick={() => handleTabChange('conference')}
                className={`px-3.5 py-1.5 text-xs font-semibold rounded-md border flex items-center gap-1.5 transition-colors ${
                  activeTab === 'conference'
                    ? 'bg-indigo-700 border-indigo-700 text-white'
                    : 'bg-white border-slate-300 text-slate-700 hover:bg-slate-50'
                }`}
              >
                <ShieldCheck className="w-3.5 h-3.5" />
                <span>Conferência de Entrada (Múltiplas Validades por Produto)</span>
                {confQueueCount > 0 && (
                  <span className="ml-1 px-1.5 py-0.2 bg-white/20 rounded font-mono text-[11px]">
                    {confQueueCount}
                  </span>
                )}
              </button>
              <button
                type="button"
                onClick={() => handleTabChange('entry')}
                className={`px-3.5 py-1.5 text-xs font-semibold rounded-md border flex items-center gap-1.5 transition-colors ${
                  activeTab === 'entry'
                    ? 'bg-indigo-700 border-indigo-700 text-white'
                    : 'bg-white border-slate-300 text-slate-700 hover:bg-slate-50'
                }`}
              >
                <ArrowDownToLine className="w-3.5 h-3.5" />
                <span>Leitura Rápida de Entrada Avulsa</span>
              </button>
            </div>
          )}

          {/* Sub-options inside SAÍDAS */}
          {(activeTab === 'exit_conference' || activeTab === 'exit') && !isConferente && (
            <div className="flex flex-wrap items-center gap-2 pt-1 border-t border-slate-100">
              <button
                type="button"
                onClick={() => handleTabChange('exit_conference')}
                className={`px-3.5 py-1.5 text-xs font-semibold rounded-md border flex items-center gap-1.5 transition-colors ${
                  activeTab === 'exit_conference'
                    ? 'bg-blue-700 border-blue-700 text-white'
                    : 'bg-white border-slate-300 text-slate-700 hover:bg-slate-50'
                }`}
              >
                <PackageCheck className="w-3.5 h-3.5" />
                <span>Conferência de Saída por Número da Carga</span>
                {exitConfQueueCount > 0 && (
                  <span className="ml-1 px-1.5 py-0.2 bg-white/20 rounded font-mono text-[11px]">
                    {exitConfQueueCount}
                  </span>
                )}
              </button>
              <button
                type="button"
                onClick={() => handleTabChange('exit')}
                className={`px-3.5 py-1.5 text-xs font-semibold rounded-md border flex items-center gap-1.5 transition-colors ${
                  activeTab === 'exit'
                    ? 'bg-blue-700 border-blue-700 text-white'
                    : 'bg-white border-slate-300 text-slate-700 hover:bg-slate-50'
                }`}
              >
                <ArrowUpFromLine className="w-3.5 h-3.5" />
                <span>Leitura Rápida de Saída Avulsa (FEFO)</span>
              </button>
            </div>
          )}
        </div>
      </div>

      {/* ==================== 7.1. ENTRADAS — CONFERÊNCIA DE ENTRADA ==================== */}
      {activeTab === 'conference' && (
        <BarcodeConferenceTab
          onStockCommitted={() => {
            bumpRevision();
            void loadConfQueueCount();
          }}
        />
      )}

      {/* ==================== 7.2. SAÍDAS — CONFERÊNCIA DE SAÍDA POR NÚMERO DA CARGA ==================== */}
      {activeTab === 'exit_conference' && (
        <ExitConferenceWorkspace
          compactHeader
          onStockCommitted={() => {
            bumpRevision();
            void loadConfQueueCount();
          }}
        />
      )}

      {/* Session History Drawer */}
      {!isConferente && historyOpen && (
        <div className="bg-white border border-slate-200 rounded-lg p-4 space-y-3">
          <div className="flex items-center justify-between">
            <h2 className="font-display text-sm font-semibold text-slate-900">
              Sessões Recentes de Entrada / Saída por Código de Barras
            </h2>
            <button
              type="button"
              onClick={() => setHistoryOpen(false)}
              className="text-xs text-slate-500 hover:text-slate-800"
            >
              Fechar
            </button>
          </div>
          {recentSessions.length === 0 ? (
            <p className="text-xs text-slate-500 py-3">Nenhuma operação por leitor registrada ainda.</p>
          ) : (
            <div className="overflow-x-auto border border-slate-200 rounded-md">
              <table className="w-full text-xs text-left">
                <thead className="bg-slate-50 border-b border-slate-200 text-slate-600">
                  <tr>
                    <th className="px-3 py-2 font-semibold">Data/Hora</th>
                    <th className="px-3 py-2 font-semibold">Operação</th>
                    <th className="px-3 py-2 font-semibold">Usuário</th>
                    <th className="px-3 py-2 font-semibold text-right">Leituras</th>
                    <th className="px-3 py-2 font-semibold text-right">Confirmadas</th>
                    <th className="px-3 py-2 font-semibold text-right">Pendentes</th>
                    <th className="px-3 py-2 font-semibold">Status</th>
                    <th className="px-3 py-2 font-semibold text-right">Detalhes</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100">
                  {recentSessions.map((s) => (
                    <tr key={s.id} className="hover:bg-slate-50">
                      <td className="px-3 py-2 tabular-nums text-slate-600">{formatDateTimeBR(s.createdAt)}</td>
                      <td className="px-3 py-2 font-semibold">
                        {s.direction === 'entry' ? 'Entrada' : 'Saída'}
                      </td>
                      <td className="px-3 py-2 text-slate-700">{s.userName}</td>
                      <td className="px-3 py-2 text-right font-mono tabular-nums">{s.totalScans}</td>
                      <td className="px-3 py-2 text-right font-mono tabular-nums text-emerald-700">{s.confirmedScans}</td>
                      <td className="px-3 py-2 text-right font-mono tabular-nums text-amber-700">{s.pendingScans}</td>
                      <td className="px-3 py-2">{s.status}</td>
                      <td className="px-3 py-2 text-right">
                        <button
                          type="button"
                          onClick={() => openSessionDetail(s.id)}
                          className="text-blue-700 hover:underline font-medium"
                        >
                          Ver itens
                        </button>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}

          {selectedHistorySession && (
            <div className="mt-3 p-3 bg-slate-50 border border-slate-200 rounded-md space-y-2">
              <div className="flex items-center justify-between text-xs">
                <span className="font-semibold text-slate-900">
                  Itens da Sessão ({selectedHistorySession.session.direction === 'entry' ? 'Entrada' : 'Saída'}) —{' '}
                  {formatDateTimeBR(selectedHistorySession.session.createdAt)}
                </span>
                <button
                  type="button"
                  onClick={() => setSelectedHistorySession(null)}
                  className="text-slate-500 hover:text-slate-900"
                >
                  Fechar detalhes
                </button>
              </div>
              <div className="overflow-x-auto bg-white border border-slate-200 rounded">
                <table className="w-full text-xs text-left">
                  <thead className="bg-slate-50 border-b border-slate-200">
                    <tr>
                      <th className="px-2.5 py-1.5">#</th>
                      <th className="px-2.5 py-1.5">EAN</th>
                      <th className="px-2.5 py-1.5">Produto</th>
                      <th className="px-2.5 py-1.5">Nº Palete</th>
                      <th className="px-2.5 py-1.5 text-right">Qtd.</th>
                      <th className="px-2.5 py-1.5">Status</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-100">
                    {selectedHistorySession.items.map((it) => (
                      <tr key={it.id}>
                        <td className="px-2.5 py-1.5 tabular-nums">{it.scanOrder}</td>
                        <td className="px-2.5 py-1.5 font-mono">{it.scannedEan || '-'}</td>
                        <td className="px-2.5 py-1.5">{it.descriptionSnapshot}</td>
                        <td className="px-2.5 py-1.5 font-mono">{formatPalletLabel(it.positionCode)}</td>
                        <td className="px-2.5 py-1.5 text-right font-mono tabular-nums">
                          {formatQty(it.originalQty)} {it.unitUsed} ({formatQty(it.convertedQty, 2)} CX)
                        </td>
                        <td className="px-2.5 py-1.5">
                          <span className={it.status === 'Confirmada' ? 'text-emerald-700 font-medium' : 'text-amber-700 font-medium'}>
                            {it.status}
                          </span>
                          {it.errorMessage ? <span className="block text-[11px] text-slate-500">{it.errorMessage}</span> : null}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </div>
          )}
        </div>
      )}

      {/* ==================== CONTAGEM HEADER / MANAGER ==================== */}
      {!isConferente && activeTab === 'count' && (
        <div className="bg-white border border-slate-200 rounded-lg p-4 space-y-4">
          {!selectedCount ? (
            <div className="space-y-4">
              <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-2">
                <div>
                  <h2 className="font-display text-base font-bold text-slate-900">
                    Contagens Físicas de Estoque (Independentes)
                  </h2>
                  <p className="text-xs text-slate-500">
                    A contagem nunca altera o estoque oficial automaticamente. Os ajustes só ocorrem após análise e confirmação manual.
                  </p>
                </div>
              </div>

              {canEdit && (
                <form
                  onSubmit={handleStartNewCount}
                  className="p-3.5 bg-slate-50 border border-slate-200 rounded-md grid grid-cols-1 sm:grid-cols-12 gap-3 items-end"
                >
                  <div className="sm:col-span-5 space-y-1">
                    <label className="block text-xs font-semibold text-slate-700">Nome da Nova Contagem</label>
                    <input
                      type="text"
                      value={newCountName}
                      onChange={(e) => setNewCountName(e.target.value.toUpperCase())}
                      placeholder="Ex.: INVENTÁRIO GERAL NOVEMBRO / RUA A"
                      className="w-full min-h-[44px] px-3 py-2 text-sm bg-white border border-slate-300 rounded-md focus:outline-none focus:ring-2 focus:ring-emerald-600"
                    />
                  </div>
                  <div className="sm:col-span-4 space-y-1">
                    <label className="block text-xs font-semibold text-slate-700">Observações (opcional)</label>
                    <input
                      type="text"
                      value={newCountNotes}
                      onChange={(e) => setNewCountNotes(e.target.value)}
                      placeholder="Turno, equipe ou setor..."
                      className="w-full min-h-[44px] px-3 py-2 text-sm bg-white border border-slate-300 rounded-md focus:outline-none focus:ring-2 focus:ring-emerald-600"
                    />
                  </div>
                  <div className="sm:col-span-3">
                    <button
                      type="submit"
                      disabled={creatingCount}
                      className="w-full min-h-[44px] px-4 py-2 bg-emerald-700 hover:bg-emerald-800 text-white text-xs sm:text-sm font-semibold rounded-md flex items-center justify-center gap-2 disabled:opacity-60"
                    >
                      <Plus className="w-4 h-4" />
                      <span>{creatingCount ? 'Iniciando...' : 'Iniciar Nova Contagem'}</span>
                    </button>
                  </div>
                </form>
              )}

              {/* Existing Counts List */}
              {countsList.length === 0 ? (
                <p className="text-xs text-slate-500 py-4 text-center">
                  Nenhuma contagem criada ainda. Inicie uma nova contagem acima.
                </p>
              ) : (
                <div className="overflow-x-auto border border-slate-200 rounded-md">
                  <table className="w-full text-xs text-left">
                    <thead className="bg-slate-50 border-b border-slate-200 text-slate-600">
                      <tr>
                        <th className="px-3 py-2.5 font-semibold">Contagem</th>
                        <th className="px-3 py-2.5 font-semibold">Status</th>
                        <th className="px-3 py-2.5 font-semibold">Início / Referência</th>
                        <th className="px-3 py-2.5 font-semibold">Responsável</th>
                        <th className="px-3 py-2.5 font-semibold text-right">Leituras</th>
                        <th className="px-3 py-2.5 font-semibold text-right">Total (CX)</th>
                        <th className="px-3 py-2.5 font-semibold text-right">Ações</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-slate-100">
                      {countsList.map((c) => (
                        <tr key={c.id} className="hover:bg-slate-50">
                          <td className="px-3 py-2.5">
                            <p className="font-semibold text-slate-900">{c.name}</p>
                            {c.notes && <p className="text-[11px] text-slate-500">{c.notes}</p>}
                          </td>
                          <td className="px-3 py-2.5">
                            <span
                              className={`font-semibold ${
                                c.status === 'Em andamento' ? 'text-amber-700' : 'text-emerald-700'
                              }`}
                            >
                              {c.status}
                            </span>
                          </td>
                          <td className="px-3 py-2.5 tabular-nums text-slate-600">{formatDateTimeBR(c.referenceAt)}</td>
                          <td className="px-3 py-2.5 text-slate-700">{c.userName}</td>
                          <td className="px-3 py-2.5 text-right font-mono tabular-nums">{c.totalScans ?? 0}</td>
                          <td className="px-3 py-2.5 text-right font-mono tabular-nums">
                            {formatQty(c.totalCountedBoxes ?? 0, 2)} CX
                          </td>
                          <td className="px-3 py-2.5 text-right">
                            <div className="inline-flex items-center gap-2">
                              <button
                                type="button"
                                onClick={() => handleOpenCount(c.id, 'scan')}
                                className="px-2.5 py-1.5 bg-blue-50 hover:bg-blue-100 text-blue-800 font-semibold rounded border border-blue-200 flex items-center gap-1"
                              >
                                <Play className="w-3 h-3" />
                                <span>{c.status === 'Em andamento' ? 'Continuar' : 'Ver Leituras'}</span>
                              </button>
                              <button
                                type="button"
                                onClick={() => handleOpenCount(c.id, 'divergence')}
                                className="px-2.5 py-1.5 bg-slate-100 hover:bg-slate-200 text-slate-800 font-semibold rounded border border-slate-300"
                              >
                                Relatório Divergência
                              </button>
                            </div>
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
            </div>
          ) : (
            <div className="flex flex-col lg:flex-row lg:items-center lg:justify-between gap-3">
              <div>
                <div className="flex items-center gap-2 flex-wrap">
                  <button
                    type="button"
                    onClick={() => {
                      setSelectedCount(null);
                      setDivergenceData(null);
                      setActiveLookup(null);
                    }}
                    className="text-xs font-semibold text-blue-700 hover:underline"
                  >
                    ← Todas as contagens
                  </button>
                  <span className="text-slate-300">|</span>
                  <h2 className="font-display text-base font-bold text-slate-900">{selectedCount.name}</h2>
                  <span
                    className={`text-xs font-semibold ${
                      selectedCount.status === 'Em andamento' ? 'text-amber-700' : 'text-emerald-700'
                    }`}
                  >
                    ({selectedCount.status})
                  </span>
                </div>
                <p className="text-xs text-slate-500 mt-0.5 tabular-nums">
                  Referência do saldo do sistema: {formatDateTimeBR(selectedCount.referenceAt)} · Salvamento automático por leitura
                </p>
              </div>

              <div className="flex flex-wrap items-center gap-2">
                <button
                  type="button"
                  onClick={() => setCountSubView('scan')}
                  className={`min-h-[44px] px-3.5 py-2 text-xs font-semibold rounded-md border ${
                    countSubView === 'scan'
                      ? 'bg-emerald-700 border-emerald-700 text-white'
                      : 'bg-white border-slate-300 text-slate-700 hover:bg-slate-50'
                  }`}
                >
                  Leitura de Contagem ({countItems.length})
                </button>
                <button
                  type="button"
                  onClick={() => {
                    setCountSubView('divergence');
                    void loadDivergenceReport(selectedCount.id);
                  }}
                  className={`min-h-[44px] px-3.5 py-2 text-xs font-semibold rounded-md border flex items-center gap-1.5 ${
                    countSubView === 'divergence'
                      ? 'bg-slate-900 border-slate-900 text-white'
                      : 'bg-white border-slate-300 text-slate-700 hover:bg-slate-50'
                  }`}
                >
                  <SlidersHorizontal className="w-4 h-4" />
                  <span>Relatório de Divergência</span>
                </button>
                {selectedCount.status === 'Em andamento' && canEdit && (
                  <button
                    type="button"
                    onClick={handleFinishCount}
                    className="min-h-[44px] px-4 py-2 text-xs font-semibold rounded-md bg-amber-600 hover:bg-amber-700 text-white flex items-center gap-1.5"
                  >
                    <Flag className="w-4 h-4" />
                    <span>FINALIZAR CONTAGEM</span>
                  </button>
                )}
              </div>
            </div>
          )}
        </div>
      )}

      {/* ==================== SCANNER CAPTURE WORKSPACE (ENTRADA, SAÍDA, OR ACTIVE COUNT) ==================== */}
      {!isConferente &&
        (activeTab === 'entry' ||
          activeTab === 'exit' ||
          (activeTab === 'count' && selectedCount && countSubView === 'scan')) && (
        <div className="grid grid-cols-1 xl:grid-cols-12 gap-5 items-start">
          {/* LEFT / TOP: Camera Trigger, Manual Input & Active Scanned Product Card */}
          <div className="xl:col-span-5 space-y-4">
            <div className="bg-white border border-slate-200 rounded-lg p-4 space-y-4">
              {/* Primary Mobile Touch Action */}
              <button
                type="button"
                disabled={activeTab === 'count' && selectedCount?.status === 'Finalizada'}
                onClick={() => setCameraOpen(true)}
                className="w-full min-h-[54px] px-4 py-3 bg-blue-700 hover:bg-blue-800 active:bg-blue-900 text-white text-sm sm:text-base font-bold rounded-lg flex items-center justify-center gap-2.5 shadow-sm disabled:opacity-50"
              >
                <Camera className="w-5 h-5" />
                <span>ABRIR LEITOR DE CÓDIGO DE BARRAS</span>
              </button>

              {/* Manual EAN / USB Scanner Input */}
              <form onSubmit={handleManualSearchSubmit} className="space-y-1.5">
                <label className="block text-xs font-semibold text-slate-700">
                  Informar Código Manualmente (ou Leitor USB/Bluetooth)
                </label>
                <div className="flex gap-2">
                  <div className="relative flex-1">
                    <Keyboard className="w-4 h-4 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none" />
                    <input
                      ref={manualInputRef}
                      type="text"
                      value={manualEanInput}
                      onChange={(e) => setManualEanInput(e.target.value)}
                      disabled={activeTab === 'count' && selectedCount?.status === 'Finalizada'}
                      placeholder="Digite ou bipe o código EAN..."
                      className="w-full min-h-[46px] pl-9 pr-3 py-2 text-sm font-mono bg-slate-50 border border-slate-300 rounded-md focus:bg-white focus:outline-none focus:ring-2 focus:ring-blue-600"
                    />
                  </div>
                  <button
                    type="submit"
                    disabled={lookupLoading || !manualEanInput.trim()}
                    className="min-h-[46px] px-4 py-2 bg-slate-900 hover:bg-slate-800 text-white text-xs font-semibold rounded-md disabled:opacity-50"
                  >
                    {lookupLoading ? '...' : 'BUSCAR'}
                  </button>
                </div>
              </form>

              {/* Lookup Result & Quantity Form */}
              {activeLookup && (
                <div
                  className={`p-4 rounded-lg border space-y-3.5 ${
                    activeLookup.found
                      ? 'bg-emerald-50/40 border-emerald-300'
                      : 'bg-amber-50/60 border-amber-300'
                  }`}
                >
                  {activeLookup.found && activeLookup.product ? (
                    <>
                      <div className="flex items-start justify-between gap-2">
                        <div className="min-w-0">
                          <div className="flex items-center gap-1.5 text-xs font-bold text-emerald-800">
                            <CheckCircle2 className="w-4 h-4 shrink-0" />
                            <span>PRODUTO IDENTIFICADO</span>
                          </div>
                          <h3 className="font-display text-sm sm:text-base font-bold text-slate-900 mt-1">
                            {activeLookup.product.name}
                          </h3>
                          <p className="text-xs text-slate-600 font-mono mt-0.5">
                            EAN: {activeLookup.product.ean || activeLookup.ean} ·{' '}
                            {activeTab === 'exit'
                              ? `Cód. Saída: ${activeLookup.product.exitCode || '-'}`
                              : `Código de Caixa: ${activeLookup.product.entryCode || '-'}`}
                          </p>
                          <p className="text-[11px] text-slate-500 mt-0.5">
                            Conversão: {activeLookup.product.qtyPerBox} {activeLookup.product.entryUnit} = 1{' '}
                            {activeLookup.product.stockUnit}
                          </p>
                        </div>
                        <button
                          type="button"
                          onClick={() => handleResetForNewScan(false)}
                          className="text-xs text-slate-500 hover:text-slate-800 px-2 py-1"
                        >
                          Limpar
                        </button>
                      </div>

                      {activeTab === 'exit' && (
                        <div className="p-2.5 bg-white border border-slate-200 rounded-md text-xs space-y-2">
                          <div className="grid grid-cols-3 gap-1.5">
                            {(
                              [
                                {
                                  pool: 'normal' as StockPool,
                                  label: 'Normal',
                                  units:
                                    activeLookup.totalNormalUnits ??
                                    unitsFromBoxes(activeLookup.totalNormalBoxes ?? 0, activeLookup.product.qtyPerBox),
                                },
                                {
                                  pool: 'resale' as StockPool,
                                  label: 'Estoque GDA',
                                  units:
                                    activeLookup.totalResaleUnits ??
                                    unitsFromBoxes(activeLookup.totalResaleBoxes ?? 0, activeLookup.product.qtyPerBox),
                                },
                                {
                                  pool: 'improper' as StockPool,
                                  label: 'Impróprios',
                                  units:
                                    activeLookup.totalImproperUnits ??
                                    unitsFromBoxes(activeLookup.totalImproperBoxes ?? 0, activeLookup.product.qtyPerBox),
                                },
                              ] as const
                            ).map((item) => {
                              const selected = activeExitPool === item.pool;
                              return (
                                <button
                                  key={item.pool}
                                  type="button"
                                  onClick={() => {
                                    setDraftExitPool(item.pool);
                                    const matchPos = activeLookup.balancesByPosition?.find(
                                      (bp) => bp.stockPool === item.pool && bp.qtyBoxes > 0.0001
                                    );
                                    if (matchPos) setDraftPosition(matchPos.positionCode);
                                  }}
                                  className={`px-2 py-1.5 rounded border text-left transition-colors ${
                                    selected
                                      ? item.pool === 'resale'
                                        ? 'bg-emerald-700 border-emerald-700 text-white'
                                        : item.pool === 'improper'
                                        ? 'bg-amber-700 border-amber-700 text-white'
                                        : 'bg-blue-700 border-blue-700 text-white'
                                      : 'bg-slate-50 border-slate-200 text-slate-700 hover:bg-slate-100'
                                  }`}
                                >
                                  <span className="block text-[10px] font-semibold uppercase opacity-85">
                                    {item.label}
                                  </span>
                                  <span className="block font-mono text-[11px] font-bold tabular-nums">
                                    {formatBoxesAndUnits(
                                      item.units,
                                      activeLookup.product!.qtyPerBox,
                                      activeLookup.product!.entryUnit,
                                      activeLookup.product!.stockUnit
                                    )}
                                  </span>
                                </button>
                              );
                            })}
                          </div>
                          <div className="flex items-center justify-between gap-2">
                            <span className="text-slate-600">
                              Disponível{' '}
                              {draftPosition.trim() ? (
                                <>
                                  no <span className="font-mono font-semibold">{formatPalletLabel(draftPosition)}</span>
                                </>
                              ) : (
                                'total'
                              )}{' '}
                              ({getStockPoolShortLabel(activeExitPool)}):
                            </span>
                            <span
                              className={`font-mono font-bold tabular-nums ${
                                activeExitAvailableUnitsInPos - alreadyQueuedExitUnits > 1e-5
                                  ? 'text-emerald-700'
                                  : 'text-red-700'
                              }`}
                            >
                              {formatBoxesAndUnits(
                                Math.max(0, roundUnits(activeExitAvailableUnitsInPos - alreadyQueuedExitUnits)),
                                activeLookup.product.qtyPerBox,
                                activeLookup.product.entryUnit,
                                activeLookup.product.stockUnit
                              )}
                            </span>
                          </div>
                          {activeLookup.balancesByPosition && activeLookup.balancesByPosition.length > 0 && (
                            <div className="pt-1 flex flex-wrap gap-1.5">
                              {activeLookup.balancesByPosition
                                .filter((b) => b.stockPool === activeExitPool && b.qtyBoxes > 0.0001)
                                .map((b, idx) => {
                                  const posUnits =
                                    b.qtyUnits ?? unitsFromBoxes(b.qtyBoxes, activeLookup.product!.qtyPerBox);
                                  const isSelectedChip =
                                    normalizePositionCode(draftPosition) === normalizePositionCode(b.positionCode) &&
                                    Boolean(b.positionCode);
                                  return (
                                    <button
                                      key={`${b.positionCode}_${b.stockPool}_${idx}`}
                                      type="button"
                                      onClick={() => {
                                        setDraftPosition(b.positionCode);
                                        setDraftExitPool(b.stockPool);
                                      }}
                                      className={`px-2 py-1 rounded border text-[11px] font-mono tabular-nums ${
                                        isSelectedChip
                                          ? 'bg-blue-700 border-blue-700 text-white'
                                          : 'bg-slate-50 border-slate-200 text-slate-700 hover:bg-slate-100'
                                      }`}
                                    >
                                      {formatPalletLabel(b.positionCode)}:{' '}
                                      {formatBoxesAndUnits(
                                        posUnits,
                                        activeLookup.product!.qtyPerBox,
                                        activeLookup.product!.entryUnit,
                                        activeLookup.product!.stockUnit
                                      )}
                                    </button>
                                  );
                                })}
                            </div>
                          )}
                        </div>
                      )}
                    </>
                  ) : (
                    <>
                      <div className="flex items-start justify-between gap-2">
                        <div>
                          <div className="flex items-center gap-1.5 text-xs font-bold text-amber-800">
                            <AlertTriangle className="w-4 h-4 shrink-0" />
                            <span>PRODUTO NÃO CADASTRADO</span>
                          </div>
                          <p className="text-xs text-amber-900 mt-1">
                            EAN identificado: <span className="font-mono font-bold">{activeLookup.ean}</span>.{' '}
                            {canEdit && quickRegisterOpen
                              ? 'Preencha os campos abaixo para cadastrar o produto na hora.'
                              : activeTab === 'count'
                              ? 'Você pode cadastrar o produto agora ou registrar na contagem com descrição manual.'
                              : 'Você pode cadastrar o produto agora ou registrar apenas como pendente para revisão.'}
                          </p>
                        </div>
                        <button
                          type="button"
                          onClick={() => handleResetForNewScan(false)}
                          className="text-xs text-slate-600 hover:text-slate-900 shrink-0"
                        >
                          Limpar
                        </button>
                      </div>

                      {canEdit && quickRegisterOpen ? (
                        <form
                          onSubmit={handleSaveQuickProduct}
                          className="p-3 bg-white border border-amber-300 rounded-md space-y-3"
                        >
                          <div className="flex items-center justify-between gap-2 pb-2 border-b border-slate-200">
                            <span className="text-xs font-bold text-slate-900">
                              Cadastrar Produto na Hora
                            </span>
                            <button
                              type="button"
                              onClick={() => setQuickRegisterOpen(false)}
                              className="text-[11px] font-medium text-slate-600 hover:text-slate-900 underline"
                            >
                              Registrar leitura sem cadastrar
                            </button>
                          </div>

                          <div className="space-y-1">
                            <label className="block text-xs font-semibold text-slate-700">
                              EAN identificado
                            </label>
                            <input
                              type="text"
                              value={quickEan}
                              onChange={(e) => setQuickEan(e.target.value)}
                              className="w-full min-h-[40px] px-3 py-1.5 text-sm font-mono font-semibold bg-amber-50/50 border border-slate-300 rounded-md focus:bg-white focus:outline-none focus:ring-2 focus:ring-blue-600"
                            />
                          </div>

                          <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
                            <div className="space-y-1">
                              <label className="block text-xs font-semibold text-slate-700">
                                Código de Caixa
                              </label>
                              <input
                                type="text"
                                value={quickEntryCode}
                                onChange={(e) => setQuickEntryCode(e.target.value)}
                                placeholder="Opcional"
                                className="w-full min-h-[40px] px-3 py-1.5 text-sm font-mono bg-white border border-slate-300 rounded-md focus:outline-none focus:ring-2 focus:ring-blue-600"
                              />
                            </div>

                            <div className="space-y-1">
                              <label className="block text-xs font-semibold text-slate-700">
                                Código saída
                              </label>
                              <input
                                type="text"
                                value={quickExitCode}
                                onChange={(e) => setQuickExitCode(e.target.value)}
                                placeholder="Opcional"
                                className="w-full min-h-[40px] px-3 py-1.5 text-sm font-mono bg-white border border-slate-300 rounded-md focus:outline-none focus:ring-2 focus:ring-blue-600"
                              />
                            </div>
                          </div>

                          <div className="space-y-1">
                            <label className="block text-xs font-semibold text-slate-700">
                              Descrição / Nome do produto *
                            </label>
                            <input
                              type="text"
                              required
                              value={quickName}
                              onChange={(e) => setQuickName(e.target.value.toUpperCase())}
                              placeholder="Ex: DETERGENTE NEUTRO 500ML"
                              className="w-full min-h-[42px] px-3 py-1.5 text-sm bg-white border border-slate-300 rounded-md focus:outline-none focus:ring-2 focus:ring-blue-600"
                            />
                          </div>

                          <div className="space-y-1">
                            <div className="flex items-center justify-between gap-2">
                              <label className="block text-xs font-semibold text-slate-700">
                                Categoria *
                              </label>
                              {categoriesList.length > 0 && (
                                <button
                                  type="button"
                                  onClick={() => {
                                    setQuickCreatingCategory((prev) => !prev);
                                    setQuickNewCategory('');
                                  }}
                                  className="text-[11px] font-semibold text-blue-700 hover:text-blue-800"
                                >
                                  {quickCreatingCategory
                                    ? 'Selecionar categoria existente'
                                    : '+ Criar nova categoria'}
                                </button>
                              )}
                            </div>

                            {quickCreatingCategory || categoriesList.length === 0 ? (
                              <input
                                type="text"
                                required
                                value={quickNewCategory}
                                onChange={(e) => setQuickNewCategory(e.target.value.toUpperCase())}
                                placeholder="Digite o nome da nova categoria..."
                                className="w-full min-h-[42px] px-3 py-1.5 text-sm bg-white border border-blue-400 rounded-md focus:outline-none focus:ring-2 focus:ring-blue-600"
                              />
                            ) : (
                              <select
                                value={quickCategory}
                                onChange={(e) => {
                                  if (e.target.value === '__NEW_CATEGORY__') {
                                    setQuickCreatingCategory(true);
                                    setQuickNewCategory('');
                                  } else {
                                    setQuickCategory(e.target.value);
                                  }
                                }}
                                className="w-full min-h-[42px] px-3 py-1.5 text-sm bg-white border border-slate-300 rounded-md focus:outline-none focus:ring-2 focus:ring-blue-600"
                              >
                                {categoriesList.map((c) => (
                                  <option key={c.id} value={c.name}>
                                    {c.name}
                                  </option>
                                ))}
                                <option value="__NEW_CATEGORY__">+ Nova categoria (digitar nome)...</option>
                              </select>
                            )}
                          </div>

                          <div className="grid grid-cols-2 gap-2.5">
                            <div className="space-y-1">
                              <label className="block text-xs font-semibold text-slate-700">
                                Unidade de entrada *
                              </label>
                              <select
                                value={quickEntryUnit}
                                onChange={(e) => {
                                  const nextUnit = e.target.value;
                                  setQuickEntryUnit(nextUnit);
                                  if (nextUnit.toUpperCase() === 'CX') {
                                    setQuickQtyPerBox('1');
                                  }
                                }}
                                className="w-full min-h-[42px] px-3 py-1.5 text-sm bg-white border border-slate-300 rounded-md focus:outline-none focus:ring-2 focus:ring-blue-600"
                              >
                                {unitsList.map((u) => (
                                  <option key={u.id} value={u.code}>
                                    {u.code} — {u.name}
                                  </option>
                                ))}
                              </select>
                            </div>

                            <div className="space-y-1">
                              <label className="block text-xs font-semibold text-slate-700">
                                Quantidade por caixa *
                              </label>
                              <input
                                type="number"
                                step="any"
                                min="0.0001"
                                required
                                value={quickEntryUnit.toUpperCase() === 'CX' ? '1' : quickQtyPerBox}
                                disabled={quickEntryUnit.toUpperCase() === 'CX'}
                                onChange={(e) => setQuickQtyPerBox(e.target.value)}
                                className="w-full min-h-[42px] px-3 py-1.5 text-sm font-mono bg-white border border-slate-300 rounded-md focus:outline-none focus:ring-2 focus:ring-blue-600 disabled:bg-slate-100"
                              />
                            </div>

                            <div className="space-y-1">
                              <label className="block text-xs font-semibold text-slate-700">
                                Estoque mínimo (CX)
                              </label>
                              <input
                                type="number"
                                step="any"
                                min="0"
                                value={quickMinStock}
                                onChange={(e) => setQuickMinStock(e.target.value)}
                                className="w-full min-h-[42px] px-3 py-1.5 text-sm font-mono bg-white border border-slate-300 rounded-md focus:outline-none focus:ring-2 focus:ring-blue-600"
                              />
                            </div>

                            <div className="space-y-1">
                              <label className="block text-xs font-semibold text-slate-700">
                                Situação do cadastro
                              </label>
                              <select
                                value={quickStatus}
                                onChange={(e) => setQuickStatus(e.target.value as 'Ativo' | 'Inativo')}
                                className="w-full min-h-[42px] px-3 py-1.5 text-sm bg-white border border-slate-300 rounded-md focus:outline-none focus:ring-2 focus:ring-blue-600"
                              >
                                <option value="Ativo">Ativo</option>
                                <option value="Inativo">Inativo</option>
                              </select>
                            </div>
                          </div>

                          <div className="grid grid-cols-1 sm:grid-cols-2 gap-2 pt-1">
                            <button
                              type="submit"
                              disabled={savingQuickProduct}
                              className="min-h-[46px] px-4 py-2 bg-blue-700 hover:bg-blue-800 text-white text-xs sm:text-sm font-bold rounded-md flex items-center justify-center gap-2 disabled:opacity-60"
                            >
                              <Save className="w-4 h-4" />
                              <span>{savingQuickProduct ? 'Cadastrando...' : 'CADASTRAR PRODUTO'}</span>
                            </button>

                            <button
                              type="button"
                              onClick={() => handleResetForNewScan(true)}
                              className="min-h-[46px] px-4 py-2 bg-white hover:bg-slate-50 text-slate-800 border border-slate-300 text-xs sm:text-sm font-semibold rounded-md flex items-center justify-center gap-2"
                            >
                              <Camera className="w-4 h-4 text-blue-700" />
                              <span>LER NOVO PRODUTO</span>
                            </button>
                          </div>
                        </form>
                      ) : (
                        <div className="space-y-2">
                          {canEdit && (
                            <button
                              type="button"
                              onClick={() => setQuickRegisterOpen(true)}
                              className="w-full min-h-[42px] px-3 py-2 text-xs font-bold text-blue-800 bg-blue-50 hover:bg-blue-100 border border-blue-300 rounded-md flex items-center justify-center gap-1.5"
                            >
                              <Plus className="w-4 h-4" />
                              <span>Cadastrar este produto agora</span>
                            </button>
                          )}
                          <div className="space-y-1">
                            <label className="block text-xs font-semibold text-slate-700">
                              Descrição manual do item não cadastrado
                            </label>
                            <input
                              type="text"
                              value={draftManualDesc}
                              onChange={(e) => setDraftManualDesc(e.target.value.toUpperCase())}
                              placeholder="Descreva o produto encontrado..."
                              className="w-full min-h-[44px] px-3 py-2 text-sm bg-white border border-amber-300 rounded-md focus:outline-none focus:ring-2 focus:ring-amber-600"
                            />
                          </div>
                        </div>
                      )}
                    </>
                  )}

                  {/* Qty, Unit, Position, Movement Type */}
                  {(activeLookup.found || !canEdit || !quickRegisterOpen) && (
                    <>
                      <div className="grid grid-cols-2 gap-2.5">
                        <div className="space-y-1">
                          <label className="block text-xs font-semibold text-slate-700">Quantidade *</label>
                          <input
                            type="text"
                            inputMode="decimal"
                            value={draftQty}
                            onChange={(e) => setDraftQty(e.target.value)}
                            className="w-full min-h-[46px] px-3 py-2 text-base font-mono font-bold bg-white border border-slate-300 rounded-md focus:outline-none focus:ring-2 focus:ring-blue-600"
                          />
                        </div>

                        <div className="space-y-1">
                          <label className="block text-xs font-semibold text-slate-700">Unidade *</label>
                          <select
                            value={draftUnit}
                            onChange={(e) => setDraftUnit(e.target.value)}
                            className="w-full min-h-[46px] px-3 py-2 text-sm font-medium bg-white border border-slate-300 rounded-md focus:outline-none focus:ring-2 focus:ring-blue-600"
                          >
                            {activeLookup.found && activeLookup.product ? (
                              <>
                                <option value={activeLookup.product.entryUnit}>{activeLookup.product.entryUnit}</option>
                                {activeLookup.product.stockUnit !== activeLookup.product.entryUnit && (
                                  <option value={activeLookup.product.stockUnit}>{activeLookup.product.stockUnit}</option>
                                )}
                              </>
                            ) : (
                              unitsList.map((u) => (
                                <option key={u.id} value={u.code}>
                                  {u.code} - {u.name}
                                </option>
                              ))
                            )}
                          </select>
                        </div>

                        <div className="space-y-1">
                          <label className="block text-xs font-semibold text-slate-700">Número do Palete</label>
                          <input
                            type="text"
                            value={draftPosition}
                            onChange={(e) => setDraftPosition(e.target.value.toUpperCase())}
                            placeholder="Ex: 1, 10 (opcional)"
                            className="w-full min-h-[46px] px-3 py-2 text-sm font-mono bg-white border border-slate-300 rounded-md focus:outline-none focus:ring-2 focus:ring-blue-600"
                          />
                        </div>

                        {activeTab !== 'count' && (
                          <div className="space-y-1">
                            <label className="block text-xs font-semibold text-slate-700">
                              {activeTab === 'entry' ? 'Tipo de Entrada *' : 'Tipo de Saída *'}
                            </label>
                            <select
                              value={draftMovementType}
                              onChange={(e) => setDraftMovementType(e.target.value)}
                              className="w-full min-h-[46px] px-3 py-2 text-sm bg-white border border-slate-300 rounded-md focus:outline-none focus:ring-2 focus:ring-blue-600"
                            >
                              {(activeTab === 'entry' ? entryTypes : exitTypes).map((t) => (
                                <option key={t.id} value={t.name}>
                                  {t.name}
                                </option>
                              ))}
                            </select>
                          </div>
                        )}

                        {activeTab !== 'count' && (
                          <div className="col-span-2 space-y-1">
                            <label className="block text-xs font-semibold text-slate-700">
                              {activeTab === 'entry' ? 'Estoque Destino' : 'Retirar do Estoque *'}
                            </label>
                            {activeTab === 'entry' ? (
                              <div
                                className={`w-full min-h-[42px] px-3 py-2 text-xs rounded-md border flex items-center justify-between font-medium ${
                                  activeScannerPool === 'improper'
                                    ? 'bg-amber-50 border-amber-200 text-amber-800'
                                    : activeScannerPool === 'resale'
                                    ? 'bg-emerald-50 border-emerald-200 text-emerald-800'
                                    : 'bg-slate-50 border-slate-200 text-slate-800'
                                }`}
                              >
                                <span>{getStockPoolLabel(activeScannerPool)}</span>
                                <span className="text-[11px] opacity-80">
                                  Direcionamento automático pelo tipo ({draftMovementType})
                                </span>
                              </div>
                            ) : (
                              <select
                                value={draftExitPool}
                                onChange={(e) => {
                                  const nextPool = e.target.value as StockPool;
                                  setDraftExitPool(nextPool);
                                  if (activeLookup?.balancesByPosition) {
                                    const matchPos = activeLookup.balancesByPosition.find(
                                      (bp) => bp.stockPool === nextPool && bp.qtyBoxes > 0.0001
                                    );
                                    if (matchPos) setDraftPosition(matchPos.positionCode);
                                  }
                                }}
                                className="w-full min-h-[46px] px-3 py-2 text-sm font-medium bg-white border border-slate-300 rounded-md focus:outline-none focus:ring-2 focus:ring-blue-600"
                              >
                                <option value="normal">Estoque Normal</option>
                                <option value="resale">Estoque GDA</option>
                                <option value="improper">Estoque de Impróprios</option>
                              </select>
                            )}
                          </div>
                        )}

                        {(activeTab === 'entry' || activeTab === 'exit') && (
                          <>
                            <div className="space-y-1">
                              <label className="block text-xs font-semibold text-slate-700">
                                Data de Vencimento (opcional)
                              </label>
                              <input
                                type="date"
                                value={draftExpiryDate}
                                onChange={(e) => setDraftExpiryDate(e.target.value)}
                                className="w-full min-h-[44px] px-3 py-2 text-xs bg-white border border-slate-300 rounded-md"
                              />
                            </div>
                            <div className="space-y-1">
                              <label className="block text-xs font-semibold text-slate-700">Lote (opcional)</label>
                              <input
                                type="text"
                                value={draftLotNumber}
                                onChange={(e) => setDraftLotNumber(e.target.value)}
                                placeholder="Ex.: L-2026"
                                className="w-full min-h-[44px] px-3 py-2 text-xs font-mono bg-white border border-slate-300 rounded-md"
                              />
                            </div>
                          </>
                        )}
                      </div>

                      {draftConvertedPreview && activeLookup.found && activeLookup.product && (
                        <div className="text-xs text-slate-700 bg-white px-3 py-2 rounded border border-slate-200 flex items-center justify-between gap-2">
                          <span>Equivalente em estoque:</span>
                          <span className="font-mono font-bold tabular-nums">
                            {formatBoxesAndUnits(
                              draftConvertedPreview.convertedUnits,
                              activeLookup.product.qtyPerBox,
                              activeLookup.product.entryUnit,
                              activeLookup.product.stockUnit
                            )}
                          </span>
                        </div>
                      )}

                      {/* Action buttons inside scanned card */}
                      <div className="grid grid-cols-1 sm:grid-cols-2 gap-2 pt-1">
                        <button
                          type="button"
                          disabled={savingCountItem || !canEdit}
                          onClick={handleAddScannedItem}
                          className="min-h-[48px] px-4 py-2.5 bg-emerald-700 hover:bg-emerald-800 text-white text-xs sm:text-sm font-bold rounded-md flex items-center justify-center gap-2 disabled:opacity-50"
                        >
                          <CheckCircle2 className="w-4 h-4" />
                          <span>{savingCountItem ? 'SALVANDO...' : 'CONFIRMAR'}</span>
                        </button>

                        <button
                          type="button"
                          onClick={() => handleResetForNewScan(true)}
                          className="min-h-[48px] px-4 py-2.5 bg-white hover:bg-slate-50 text-slate-800 border border-slate-300 text-xs sm:text-sm font-semibold rounded-md flex items-center justify-center gap-2"
                        >
                          <Camera className="w-4 h-4 text-blue-700" />
                          <span>LER NOVO PRODUTO</span>
                        </button>
                      </div>
                    </>
                  )}
                </div>
              )}

              {!activeLookup && (
                <div className="p-4 bg-slate-50 border border-dashed border-slate-300 rounded-md text-center space-y-1">
                  <p className="text-xs font-medium text-slate-700">
                    Pronto para leitura de código de barras
                  </p>
                  <p className="text-[11px] text-slate-500">
                    Bipe o mesmo produto quantas vezes precisar: cada leitura será registrada em uma linha independente.
                  </p>
                </div>
              )}
            </div>

            {/* Confirmation Result Banner */}
            {lastSessionResult && activeTab !== 'count' && (
              <div className="bg-white border border-emerald-300 rounded-lg p-4 space-y-2">
                <div className="flex items-center gap-2 text-emerald-800 font-bold text-sm">
                  <PackageCheck className="w-5 h-5" />
                  <span>
                    Operação registrada ({lastSessionResult.session.confirmedScans} confirmada(s),{' '}
                    {lastSessionResult.session.pendingScans} pendente(s))
                  </span>
                </div>
                <p className="text-xs text-slate-600">
                  Sessão gravada em {formatDateTimeBR(lastSessionResult.session.confirmedAt)}. O histórico completo pode ser consultado a qualquer momento.
                </p>
              </div>
            )}
          </div>

          {/* RIGHT / BOTTOM: Scan List + Accumulated Summaries + Finalize Bar */}
          <div className="xl:col-span-7 space-y-4">
            {activeTab !== 'count' ? (
              <>
                {/* ENTRY / EXIT Scan List */}
                <div className="bg-white border border-slate-200 rounded-lg overflow-hidden">
                  <div className="px-4 py-3 border-b border-slate-200 bg-slate-50 flex flex-wrap items-center justify-between gap-2">
                    <div>
                      <h2 className="font-display text-sm font-bold text-slate-900">
                        Leituras Realizadas ({currentScans.length})
                      </h2>
                      <p className="text-[11px] text-slate-500">
                        Cada leitura é preservada separadamente; edite quantidade, palete ou remova antes de confirmar.
                      </p>
                    </div>
                    {currentScans.length > 0 && (
                      <button
                        type="button"
                        onClick={() => handleResetForNewScan(true)}
                        className="min-h-[40px] px-3 py-1.5 text-xs font-semibold bg-blue-50 text-blue-800 border border-blue-200 rounded-md hover:bg-blue-100 flex items-center gap-1.5"
                      >
                        <Camera className="w-3.5 h-3.5" />
                        <span>LER NOVO PRODUTO</span>
                      </button>
                    )}
                  </div>

                  {currentScans.length === 0 ? (
                    <div className="p-8 text-center text-xs text-slate-500">
                      Nenhum produto lido ainda nesta operação. Clique em <strong>ABRIR LEITOR DE CÓDIGO DE BARRAS</strong> para começar.
                    </div>
                  ) : (
                    <div className="overflow-x-auto">
                      <table className="w-full text-xs text-left">
                        <thead className="bg-slate-50 border-b border-slate-200 text-slate-600">
                          <tr>
                            <th className="px-3 py-2 font-semibold">#</th>
                            <th className="px-3 py-2 font-semibold">EAN / Produto</th>
                            <th className="px-3 py-2 font-semibold">Nº Palete</th>
                            <th className="px-3 py-2 font-semibold">Tipo</th>
                            <th className="px-3 py-2 font-semibold">Estoque</th>
                            <th className="px-3 py-2 font-semibold text-right">Qtd.</th>
                            <th className="px-3 py-2 font-semibold text-right">Est.</th>
                            <th className="px-3 py-2 font-semibold text-right">Excluir</th>
                          </tr>
                        </thead>
                        <tbody className="divide-y divide-slate-100">
                          {currentScans.map((row, idx) => {
                            const conv = row.isRegistered
                              ? calculateConvertedBoxes(row.originalQty, row.unitUsed, row.stockUnit, row.qtyPerBox)
                              : { convertedQty: row.originalQty, convertedUnits: roundUnits(row.originalQty) };
                            const rowPool: StockPool =
                              activeTab === 'entry'
                                ? resolveEntryStockPoolFrontend(row.movementType, entryTypes)
                                : row.stockPool;
                            return (
                              <tr key={row.localId} className={!row.isRegistered ? 'bg-amber-50/50' : 'hover:bg-slate-50'}>
                                <td className="px-3 py-2 font-mono tabular-nums text-slate-500">{idx + 1}</td>
                                <td className="px-3 py-2">
                                  <p className="font-semibold text-slate-900">{row.description}</p>
                                  <p className="text-[11px] font-mono text-slate-500">
                                    EAN: {row.scannedEan || '-'}
                                    {!row.isRegistered && (
                                      <span className="ml-2 text-amber-800 font-sans font-semibold">
                                        · Pendente de cadastro
                                      </span>
                                    )}
                                  </p>
                                </td>
                                <td className="px-3 py-2">
                                  <input
                                    type="text"
                                    value={row.positionCode}
                                    placeholder="Opcional"
                                    onChange={(e) => {
                                      const val = e.target.value.toUpperCase();
                                      setCurrentScans((prev) =>
                                        prev.map((item) =>
                                          item.localId === row.localId ? { ...item, positionCode: val } : item
                                        )
                                      );
                                    }}
                                    className="w-20 px-2 py-1 text-xs font-mono border border-slate-300 rounded bg-white"
                                  />
                                </td>
                                <td className="px-3 py-2">
                                  <select
                                    value={row.movementType}
                                    onChange={(e) => {
                                      const val = e.target.value;
                                      const nextPool =
                                        activeTab === 'entry'
                                          ? resolveEntryStockPoolFrontend(val, entryTypes)
                                          : row.stockPool;
                                      setCurrentScans((prev) =>
                                        prev.map((item) =>
                                          item.localId === row.localId
                                            ? { ...item, movementType: val, stockPool: nextPool }
                                            : item
                                        )
                                      );
                                    }}
                                    className="px-2 py-1 text-xs border border-slate-300 rounded bg-white"
                                  >
                                    {(activeTab === 'entry' ? entryTypes : exitTypes).map((t) => (
                                      <option key={t.id} value={t.name}>
                                        {t.name}
                                      </option>
                                    ))}
                                  </select>
                                </td>
                                <td className="px-3 py-2">
                                  {activeTab === 'entry' ? (
                                    <span
                                      className={`inline-block px-2 py-0.5 rounded text-[11px] font-medium ${
                                        rowPool === 'improper'
                                          ? 'bg-amber-50 text-amber-800 border border-amber-200'
                                          : rowPool === 'resale'
                                          ? 'bg-emerald-50 text-emerald-800 border border-emerald-200'
                                          : 'bg-slate-100 text-slate-700 border border-slate-200'
                                      }`}
                                    >
                                      {getStockPoolShortLabel(rowPool)}
                                    </span>
                                  ) : (
                                    <select
                                      value={row.stockPool}
                                      onChange={(e) => {
                                        const nextPool = e.target.value as StockPool;
                                        setCurrentScans((prev) =>
                                          prev.map((item) =>
                                            item.localId === row.localId ? { ...item, stockPool: nextPool } : item
                                          )
                                        );
                                      }}
                                      className="px-2 py-1 text-xs border border-slate-300 rounded bg-white"
                                    >
                                      <option value="normal">Normal</option>
                                      <option value="resale">Estoque GDA</option>
                                      <option value="improper">Impróprios</option>
                                    </select>
                                  )}
                                </td>
                                <td className="px-3 py-2 text-right">
                                  <div className="inline-flex items-center gap-1">
                                    <input
                                      type="number"
                                      min="0.01"
                                      step="any"
                                      value={row.originalQty}
                                      onChange={(e) => {
                                        const v = Number(e.target.value);
                                        setCurrentScans((prev) =>
                                          prev.map((item) =>
                                            item.localId === row.localId
                                              ? { ...item, originalQty: Number.isFinite(v) && v > 0 ? v : 0 }
                                              : item
                                          )
                                        );
                                      }}
                                      className="w-20 px-2 py-1 text-xs font-mono text-right border border-slate-300 rounded bg-white"
                                    />
                                    <span className="text-[11px] font-mono text-slate-500">{row.unitUsed}</span>
                                  </div>
                                </td>
                                <td className="px-3 py-2 text-right font-mono font-semibold tabular-nums whitespace-nowrap">
                                  {row.isRegistered
                                    ? formatBoxesAndUnits(
                                        'error' in conv && conv.error ? 0 : conv.convertedUnits,
                                        row.qtyPerBox,
                                        row.entryUnit,
                                        row.stockUnit
                                      )
                                    : '-'}
                                </td>
                                <td className="px-3 py-2 text-right">
                                  <button
                                    type="button"
                                    onClick={() =>
                                      setCurrentScans((prev) => prev.filter((item) => item.localId !== row.localId))
                                    }
                                    title="Remover leitura"
                                    className="p-1.5 text-slate-400 hover:text-red-600 rounded"
                                  >
                                    <Trash2 className="w-4 h-4" />
                                  </button>
                                </td>
                              </tr>
                            );
                          })}
                        </tbody>
                      </table>
                    </div>
                  )}
                </div>

                {/* Accumulated Summary by Product */}
                {groupedScanSummary.length > 0 && (
                  <div className="bg-white border border-slate-200 rounded-lg overflow-hidden">
                    <div className="px-4 py-2.5 border-b border-slate-200 bg-slate-50">
                      <h3 className="font-display text-xs font-bold text-slate-800 uppercase tracking-wide">
                        Resumo Acumulado por Produto ({groupedScanSummary.length})
                      </h3>
                    </div>
                    <div className="overflow-x-auto">
                      <table className="w-full text-xs text-left">
                        <thead className="bg-slate-50 border-b border-slate-200 text-slate-600">
                          <tr>
                            <th className="px-3 py-2 font-semibold">Produto</th>
                            <th className="px-3 py-2 font-semibold">EAN</th>
                            <th className="px-3 py-2 font-semibold">Paletes</th>
                            <th className="px-3 py-2 font-semibold text-right">Leituras</th>
                            <th className="px-3 py-2 font-semibold text-right">Total Acumulado</th>
                          </tr>
                        </thead>
                        <tbody className="divide-y divide-slate-100">
                          {groupedScanSummary.map((g) => (
                            <tr key={g.key}>
                              <td className="px-3 py-2 font-medium text-slate-900">
                                {g.description}
                                {g.isRegistered && (
                                  <span
                                    className={`ml-2 text-[11px] font-semibold ${
                                      g.stockPool === 'improper'
                                        ? 'text-amber-700'
                                        : g.stockPool === 'resale'
                                        ? 'text-emerald-700'
                                        : 'text-blue-700'
                                    }`}
                                  >
                                    · {getStockPoolShortLabel(g.stockPool)}
                                  </span>
                                )}
                                {!g.isRegistered && (
                                  <span className="ml-2 text-[11px] text-amber-700 font-semibold">(Não cadastrado)</span>
                                )}
                              </td>
                              <td className="px-3 py-2 font-mono text-slate-600">{g.scannedEan || '-'}</td>
                              <td className="px-3 py-2 font-mono text-slate-600">
                                {g.positions.map((p) => formatPalletLabel(p)).join(', ')}
                              </td>
                              <td className="px-3 py-2 text-right font-mono tabular-nums">{g.scansCount}x</td>
                              <td className="px-3 py-2 text-right font-mono font-bold text-slate-900 tabular-nums whitespace-nowrap">
                                {g.isRegistered
                                  ? formatBoxesAndUnits(
                                      g.totalConvertedUnits,
                                      g.qtyPerBox,
                                      g.entryUnit,
                                      g.stockUnit
                                    )
                                  : `${formatQty(g.totalOriginalQty, 2)} UN`}
                              </td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                  </div>
                )}

                {/* Final Action Bar (Large Touch Buttons) */}
                {currentScans.length > 0 && (
                  <div className="bg-white border border-slate-200 rounded-lg p-4 space-y-3">
                    <input
                      type="text"
                      value={sessionNotes}
                      onChange={(e) => setSessionNotes(e.target.value)}
                      placeholder="Observação geral da operação (opcional)..."
                      className="w-full min-h-[42px] px-3 py-2 text-xs bg-slate-50 border border-slate-200 rounded-md focus:bg-white focus:outline-none focus:ring-2 focus:ring-blue-600"
                    />
                    <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
                      <button
                        type="button"
                        disabled={confirmingSession || !canEdit}
                        onClick={handleConfirmOperation}
                        className={`min-h-[50px] px-5 py-3 text-white text-sm font-bold rounded-md flex items-center justify-center gap-2 disabled:opacity-50 ${
                          activeTab === 'entry'
                            ? 'bg-blue-700 hover:bg-blue-800'
                            : 'bg-slate-900 hover:bg-slate-800'
                        }`}
                      >
                        <CheckCircle2 className="w-5 h-5" />
                        <span>
                          {confirmingSession
                            ? 'PROCESSANDO...'
                            : activeTab === 'entry'
                            ? 'CONFIRMAR ENTRADA'
                            : 'CONFIRMAR SAÍDA'}
                        </span>
                      </button>

                      <button
                        type="button"
                        onClick={handleCancelOperation}
                        className="min-h-[50px] px-5 py-3 bg-white hover:bg-red-50 text-red-700 border border-red-200 text-sm font-semibold rounded-md flex items-center justify-center gap-2"
                      >
                        <XCircle className="w-5 h-5" />
                        <span>CANCELAR</span>
                      </button>
                    </div>
                  </div>
                )}
              </>
            ) : (
              /* COUNT (CONTAGEM) SCAN LIST & SUMMARIES */
              <div className="space-y-4">
                <div className="bg-white border border-slate-200 rounded-lg overflow-hidden">
                  <div className="px-4 py-3 border-b border-slate-200 bg-slate-50 flex flex-wrap items-center justify-between gap-2">
                    <div>
                      <h3 className="font-display text-sm font-bold text-slate-900">
                        Leituras da Contagem ({countItems.length})
                      </h3>
                      <p className="text-[11px] text-slate-500">
                        Leituras gravadas em tempo real. Você pode pausar e continuar depois.
                      </p>
                    </div>
                    <div className="flex items-center gap-2">
                      <button
                        type="button"
                        onClick={handleExportCountExcel}
                        disabled={countItems.length === 0}
                        className="px-3 py-1.5 text-xs font-semibold bg-white border border-slate-300 rounded hover:bg-slate-50 flex items-center gap-1 disabled:opacity-50"
                      >
                        <FileSpreadsheet className="w-3.5 h-3.5 text-emerald-700" />
                        <span>Excel</span>
                      </button>
                      <button
                        type="button"
                        onClick={handleExportCountPDF}
                        disabled={countItems.length === 0}
                        className="px-3 py-1.5 text-xs font-semibold bg-white border border-slate-300 rounded hover:bg-slate-50 flex items-center gap-1 disabled:opacity-50"
                      >
                        <FileText className="w-3.5 h-3.5 text-red-700" />
                        <span>PDF</span>
                      </button>
                    </div>
                  </div>

                  {countItems.length === 0 ? (
                    <div className="p-8 text-center text-xs text-slate-500">
                      Nenhuma leitura registrada nesta contagem ainda.
                    </div>
                  ) : (
                    <div className="overflow-x-auto">
                      <table className="w-full text-xs text-left">
                        <thead className="bg-slate-50 border-b border-slate-200 text-slate-600">
                          <tr>
                            <th className="px-3 py-2 font-semibold">#</th>
                            <th className="px-3 py-2 font-semibold">EAN / Produto</th>
                            <th className="px-3 py-2 font-semibold">Nº Palete</th>
                            <th className="px-3 py-2 font-semibold text-right">Qtd. Lida</th>
                            <th className="px-3 py-2 font-semibold text-right">Total (CX)</th>
                            <th className="px-3 py-2 font-semibold text-right">Ação</th>
                          </tr>
                        </thead>
                        <tbody className="divide-y divide-slate-100">
                          {countItems.map((it) => {
                            const locked = selectedCount?.status !== 'Em andamento' || !canEdit;
                            return (
                              <tr key={it.id} className={!it.isRegistered ? 'bg-amber-50/50' : 'hover:bg-slate-50'}>
                                <td className="px-3 py-2 font-mono tabular-nums text-slate-500">{it.scanOrder}</td>
                                <td className="px-3 py-2">
                                  <p className="font-semibold text-slate-900">{it.descriptionSnapshot}</p>
                                  <p className="text-[11px] font-mono text-slate-500">
                                    EAN: {it.scannedEan || '-'}
                                    {!it.isRegistered && (
                                      <span className="ml-2 text-amber-800 font-sans font-semibold">· Não cadastrado</span>
                                    )}
                                  </p>
                                </td>
                                <td className="px-3 py-2">
                                  {locked ? (
                                    <span className="font-mono">{formatPalletLabel(it.positionCode)}</span>
                                  ) : (
                                    <input
                                      type="text"
                                      defaultValue={it.positionCode}
                                      placeholder="Opcional"
                                      onBlur={(e) => {
                                        const nextPos = normalizePositionCode(e.target.value);
                                        if (nextPos !== it.positionCode) {
                                          void handleUpdateCountItem(it.id, { positionCode: nextPos });
                                        }
                                      }}
                                      className="w-20 px-2 py-1 text-xs font-mono border border-slate-300 rounded bg-white"
                                    />
                                  )}
                                </td>
                                <td className="px-3 py-2 text-right">
                                  {locked ? (
                                    <span className="font-mono tabular-nums">
                                      {formatQty(it.originalQty)} {it.unitUsed}
                                    </span>
                                  ) : (
                                    <div className="inline-flex items-center gap-1">
                                      <input
                                        type="number"
                                        min="0.01"
                                        step="any"
                                        defaultValue={it.originalQty}
                                        onBlur={(e) => {
                                          const val = Number(e.target.value);
                                          if (Number.isFinite(val) && val > 0 && val !== it.originalQty) {
                                            void handleUpdateCountItem(it.id, { originalQty: val });
                                          }
                                        }}
                                        className="w-20 px-2 py-1 text-xs font-mono text-right border border-slate-300 rounded bg-white"
                                      />
                                      <span className="text-[11px] font-mono text-slate-500">{it.unitUsed}</span>
                                    </div>
                                  )}
                                </td>
                                <td className="px-3 py-2 text-right font-mono font-semibold tabular-nums">
                                  {it.isRegistered ? `${formatQty(it.convertedQty, 4)} CX` : '-'}
                                </td>
                                <td className="px-3 py-2 text-right">
                                  {!locked && (
                                    <button
                                      type="button"
                                      onClick={() => handleDeleteCountItem(it.id)}
                                      className="p-1.5 text-slate-400 hover:text-red-600 rounded"
                                      title="Excluir leitura"
                                    >
                                      <Trash2 className="w-4 h-4" />
                                    </button>
                                  )}
                                </td>
                              </tr>
                            );
                          })}
                        </tbody>
                      </table>
                    </div>
                  )}
                </div>

                {/* Sum by Product & Position + Overall Sum */}
                {countSummaryByPos.length > 0 && (
                  <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                    <div className="bg-white border border-slate-200 rounded-lg overflow-hidden">
                      <div className="px-3.5 py-2.5 border-b border-slate-200 bg-slate-50">
                        <h4 className="font-display text-xs font-bold text-slate-800 uppercase">
                          Total por Produto e Palete
                        </h4>
                      </div>
                      <div className="overflow-x-auto">
                        <table className="w-full text-xs text-left">
                          <thead className="bg-slate-50 border-b border-slate-200 text-slate-600">
                            <tr>
                              <th className="px-3 py-1.5">Produto</th>
                              <th className="px-3 py-1.5">Nº Palete</th>
                              <th className="px-3 py-1.5 text-right">Leituras</th>
                              <th className="px-3 py-1.5 text-right">Total</th>
                            </tr>
                          </thead>
                          <tbody className="divide-y divide-slate-100">
                            {countSummaryByPos.map((s) => (
                              <tr key={s.key}>
                                <td className="px-3 py-1.5 font-medium truncate max-w-[160px]">{s.description}</td>
                                <td className="px-3 py-1.5 font-mono">{formatPalletLabel(s.positionCode)}</td>
                                <td className="px-3 py-1.5 text-right font-mono tabular-nums">{s.scansCount}x</td>
                                <td className="px-3 py-1.5 text-right font-mono font-bold tabular-nums">
                                  {formatQty(s.totalQty, 2)} {s.unitLabel}
                                </td>
                              </tr>
                            ))}
                          </tbody>
                        </table>
                      </div>
                    </div>

                    <div className="bg-white border border-slate-200 rounded-lg overflow-hidden">
                      <div className="px-3.5 py-2.5 border-b border-slate-200 bg-slate-50">
                        <h4 className="font-display text-xs font-bold text-slate-800 uppercase">
                          Total Geral por Produto
                        </h4>
                      </div>
                      <div className="overflow-x-auto">
                        <table className="w-full text-xs text-left">
                          <thead className="bg-slate-50 border-b border-slate-200 text-slate-600">
                            <tr>
                              <th className="px-3 py-1.5">Produto</th>
                              <th className="px-3 py-1.5 text-right">Paletes</th>
                              <th className="px-3 py-1.5 text-right">Leituras</th>
                              <th className="px-3 py-1.5 text-right">Total Geral</th>
                            </tr>
                          </thead>
                          <tbody className="divide-y divide-slate-100">
                            {countSummaryOverall.map((s) => (
                              <tr key={s.key}>
                                <td className="px-3 py-1.5 font-medium truncate max-w-[160px]">{s.description}</td>
                                <td className="px-3 py-1.5 text-right font-mono tabular-nums">{s.positionsCount}</td>
                                <td className="px-3 py-1.5 text-right font-mono tabular-nums">{s.scansCount}x</td>
                                <td className="px-3 py-1.5 text-right font-mono font-bold tabular-nums">
                                  {formatQty(s.totalQty, 2)} {s.unitLabel}
                                </td>
                              </tr>
                            ))}
                          </tbody>
                        </table>
                      </div>
                    </div>
                  </div>
                )}
              </div>
            )}
          </div>
        </div>
      )}

      {/* ==================== RELATÓRIO DE DIVERGÊNCIA DE ESTOQUE ==================== */}
      {activeTab === 'count' && selectedCount && countSubView === 'divergence' && (
        <div className="space-y-4">
          {loadingDivergence && !divergenceData ? (
            <div className="bg-white border border-slate-200 rounded-lg p-8 text-center text-xs text-slate-500">
              Calculando comparativo de divergência de estoque...
            </div>
          ) : (
            divergenceData && (
              <>
                {divergenceData.movementsAfterReference > 0 && (
                  <div className="p-3.5 bg-amber-50 border border-amber-300 rounded-lg flex items-start gap-2.5 text-xs text-amber-950">
                    <AlertTriangle className="w-4 h-4 text-amber-700 shrink-0 mt-0.5" />
                    <div>
                      <p className="font-bold">
                        Atenção: ocorreram {divergenceData.movementsAfterReference} movimentação(ões) no estoque oficial após o início desta contagem ({formatDateTimeBR(divergenceData.count.referenceAt)}).
                      </p>
                      <p className="text-amber-800 mt-0.5">
                        O relatório compara a contagem contra o saldo registrado na data/hora de referência. Ao clicar em{' '}
                        <strong>ANALISAR E AJUSTAR ESTOQUE</strong>, o sistema recalculará a diferença exata contra o saldo atual ao vivo.
                      </p>
                    </div>
                  </div>
                )}

                {/* Summary Metrics Strip */}
                <div className="grid grid-cols-2 sm:grid-cols-4 lg:grid-cols-7 gap-2.5">
                  <div className="bg-white border border-slate-200 rounded-lg p-3">
                    <p className="text-[11px] font-medium text-slate-500">Linhas Analisadas</p>
                    <p className="text-lg font-bold font-mono tabular-nums text-slate-900">
                      {divergenceData.summary.totalLines}
                    </p>
                  </div>
                  <div className="bg-white border border-slate-200 rounded-lg p-3">
                    <p className="text-[11px] font-medium text-emerald-700">Conferidos</p>
                    <p className="text-lg font-bold font-mono tabular-nums text-emerald-700">
                      {divergenceData.summary.conferido}
                    </p>
                  </div>
                  <div className="bg-white border border-slate-200 rounded-lg p-3">
                    <p className="text-[11px] font-medium text-slate-700">Com Divergência</p>
                    <p className="text-lg font-bold font-mono tabular-nums text-slate-900">
                      {divergenceData.summary.divergente}
                    </p>
                  </div>
                  <div className="bg-white border border-slate-200 rounded-lg p-3">
                    <p className="text-[11px] font-medium text-red-700">Falta no Estoque</p>
                    <p className="text-lg font-bold font-mono tabular-nums text-red-700">
                      {divergenceData.summary.falta}
                    </p>
                  </div>
                  <div className="bg-white border border-slate-200 rounded-lg p-3">
                    <p className="text-[11px] font-medium text-blue-700">Sobra no Estoque</p>
                    <p className="text-lg font-bold font-mono tabular-nums text-blue-700">
                      {divergenceData.summary.sobra}
                    </p>
                  </div>
                  <div className="bg-white border border-slate-200 rounded-lg p-3">
                    <p className="text-[11px] font-medium text-slate-500">Não Contados</p>
                    <p className="text-lg font-bold font-mono tabular-nums text-slate-700">
                      {divergenceData.summary.naoContado}
                    </p>
                  </div>
                  <div className="bg-white border border-slate-200 rounded-lg p-3">
                    <p className="text-[11px] font-medium text-amber-700">Não Cadastrados</p>
                    <p className="text-lg font-bold font-mono tabular-nums text-amber-700">
                      {divergenceData.summary.naoCadastrado}
                    </p>
                  </div>
                </div>

                {/* Filters + Export + Analyze & Adjust Action */}
                <div className="bg-white border border-slate-200 rounded-lg p-4 space-y-3">
                  <div className="flex flex-col lg:flex-row lg:items-center justify-between gap-3">
                    <div>
                      <h3 className="font-display text-sm font-bold text-slate-900">
                        Relatório de Divergência de Estoque — {selectedCount.name}
                      </h3>
                      <p className="text-xs text-slate-500">
                        Data da contagem: {formatDateBR(selectedCount.startedAt)} · Quantidades convertidas em CX.
                      </p>
                    </div>
                    <div className="flex flex-wrap items-center gap-2">
                      <button
                        type="button"
                        onClick={() => loadDivergenceReport(selectedCount.id)}
                        className="min-h-[42px] px-3 py-2 text-xs font-semibold bg-white border border-slate-300 rounded-md hover:bg-slate-50 flex items-center gap-1.5"
                      >
                        <RefreshCw className="w-3.5 h-3.5" />
                        <span>Atualizar</span>
                      </button>
                      <button
                        type="button"
                        onClick={handleExportDivergenceExcel}
                        disabled={filteredDivergenceRows.length === 0}
                        className="min-h-[42px] px-3 py-2 text-xs font-semibold bg-white border border-slate-300 rounded-md hover:bg-slate-50 flex items-center gap-1.5 disabled:opacity-50"
                      >
                        <FileSpreadsheet className="w-4 h-4 text-emerald-700" />
                        <span>Exportar Excel</span>
                      </button>
                      <button
                        type="button"
                        onClick={handleExportDivergencePDF}
                        disabled={filteredDivergenceRows.length === 0}
                        className="min-h-[42px] px-3 py-2 text-xs font-semibold bg-white border border-slate-300 rounded-md hover:bg-slate-50 flex items-center gap-1.5 disabled:opacity-50"
                      >
                        <FileText className="w-4 h-4 text-red-700" />
                        <span>Exportar PDF</span>
                      </button>
                      {canEdit && (
                        <button
                          type="button"
                          onClick={handleOpenAdjustModal}
                          disabled={adjustableRows.length === 0}
                          className="min-h-[42px] px-4 py-2 text-xs font-bold bg-blue-700 hover:bg-blue-800 text-white rounded-md flex items-center gap-1.5 disabled:opacity-50"
                        >
                          <SlidersHorizontal className="w-4 h-4" />
                          <span>ANALISAR E AJUSTAR ESTOQUE</span>
                        </button>
                      )}
                    </div>
                  </div>

                  {/* Filters */}
                  <div className="grid grid-cols-1 sm:grid-cols-3 gap-2.5 pt-1">
                    <div className="relative">
                      <Search className="w-4 h-4 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2" />
                      <input
                        type="text"
                        value={divSearch}
                        onChange={(e) => setDivSearch(e.target.value)}
                        placeholder="Filtrar por produto, código ou EAN..."
                        className="w-full min-h-[40px] pl-9 pr-3 py-1.5 text-xs bg-slate-50 border border-slate-200 rounded-md focus:bg-white"
                      />
                    </div>
                    <input
                      type="text"
                      value={divPosFilter}
                      onChange={(e) => setDivPosFilter(e.target.value.toUpperCase())}
                      placeholder="Filtrar por palete (ex.: 1, 25)..."
                      className="w-full min-h-[40px] px-3 py-1.5 text-xs font-mono bg-slate-50 border border-slate-200 rounded-md focus:bg-white"
                    />
                    <select
                      value={divSituationFilter}
                      onChange={(e) => setDivSituationFilter(e.target.value as 'ALL' | 'DIVERGENT' | DivergenceStatus)}
                      className="w-full min-h-[40px] px-3 py-1.5 text-xs bg-slate-50 border border-slate-200 rounded-md focus:bg-white"
                    >
                      <option value="ALL">Situação: Todas</option>
                      <option value="DIVERGENT">Somente Divergências</option>
                      <option value="Conferido">Conferido</option>
                      <option value="Falta no estoque">Falta no estoque</option>
                      <option value="Sobra no estoque">Sobra no estoque</option>
                      <option value="Não contado">Não contado</option>
                      <option value="Não cadastrado">Não cadastrado</option>
                    </select>
                  </div>

                  {/* Exact 9-column Divergence Table */}
                  <div className="overflow-x-auto border border-slate-200 rounded-md">
                    <table className="w-full text-xs text-left">
                      <thead className="bg-slate-900 text-white">
                        <tr>
                          <th className="px-3 py-2.5 font-semibold whitespace-nowrap">Código de Caixa</th>
                          <th className="px-3 py-2.5 font-semibold whitespace-nowrap">Cód. saída</th>
                          <th className="px-3 py-2.5 font-semibold whitespace-nowrap">EAN</th>
                          <th className="px-3 py-2.5 font-semibold">Descrição do produto</th>
                          <th className="px-3 py-2.5 font-semibold whitespace-nowrap">Nº Palete</th>
                          <th className="px-3 py-2.5 font-semibold text-right whitespace-nowrap">Estoque sistema</th>
                          <th className="px-3 py-2.5 font-semibold text-right whitespace-nowrap">Qtd. contada</th>
                          <th className="px-3 py-2.5 font-semibold text-right whitespace-nowrap">Diferença</th>
                          <th className="px-3 py-2.5 font-semibold whitespace-nowrap">Situação</th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-slate-100">
                        {filteredDivergenceRows.length === 0 ? (
                          <tr>
                            <td colSpan={9} className="px-4 py-8 text-center text-slate-500">
                              Nenhum registro encontrado para os filtros aplicados.
                            </td>
                          </tr>
                        ) : (
                          filteredDivergenceRows.map((r) => {
                            const statusColor =
                              r.situation === 'Conferido'
                                ? 'text-emerald-700'
                                : r.situation === 'Falta no estoque'
                                ? 'text-red-700'
                                : r.situation === 'Sobra no estoque'
                                ? 'text-blue-700'
                                : r.situation === 'Não cadastrado'
                                ? 'text-amber-700'
                                : 'text-slate-700';

                            return (
                              <tr key={r.rowKey} className="hover:bg-slate-50">
                                <td className="px-3 py-2 font-mono text-slate-600">{r.entryCode || '-'}</td>
                                <td className="px-3 py-2 font-mono text-slate-600">{r.exitCode || '-'}</td>
                                <td className="px-3 py-2 font-mono text-slate-600">{r.ean || '-'}</td>
                                <td className="px-3 py-2 font-medium text-slate-900">
                                  {r.description}
                                  {r.alreadyAdjusted && (
                                    <span className="block text-[11px] text-emerald-700 font-normal">
                                      Ajustado ({r.adjustmentReason})
                                    </span>
                                  )}
                                </td>
                                <td className="px-3 py-2 font-mono font-semibold">{formatPalletLabel(r.positionCode)}</td>
                                <td className="px-3 py-2 text-right font-mono tabular-nums">
                                  {formatQty(r.systemQty, 4)}
                                </td>
                                <td className="px-3 py-2 text-right font-mono tabular-nums font-semibold">
                                  {formatQty(r.countedQty, 4)}
                                </td>
                                <td
                                  className={`px-3 py-2 text-right font-mono tabular-nums font-bold ${
                                    r.difference < -0.0001
                                      ? 'text-red-700'
                                      : r.difference > 0.0001
                                      ? 'text-blue-700'
                                      : 'text-emerald-700'
                                  }`}
                                >
                                  {r.difference > 0 ? '+' : ''}
                                  {formatQty(r.difference, 4)}
                                </td>
                                <td className={`px-3 py-2 font-semibold whitespace-nowrap ${statusColor}`}>
                                  {r.situation}
                                </td>
                              </tr>
                            );
                          })
                        )}
                      </tbody>
                    </table>
                  </div>
                </div>

                {/* Adjustments Audit History for this count */}
                {divergenceData.adjustments.length > 0 && (
                  <div className="bg-white border border-slate-200 rounded-lg p-4 space-y-2.5">
                    <h4 className="font-display text-xs font-bold text-slate-800 uppercase">
                      Histórico de Ajustes Oficiais Gerados a Partir desta Contagem
                    </h4>
                    <div className="overflow-x-auto border border-slate-200 rounded">
                      <table className="w-full text-xs text-left">
                        <thead className="bg-slate-50 border-b border-slate-200">
                          <tr>
                            <th className="px-3 py-2">Data/Hora</th>
                            <th className="px-3 py-2">Produto</th>
                            <th className="px-3 py-2">Nº Palete</th>
                            <th className="px-3 py-2 text-right">Antes</th>
                            <th className="px-3 py-2 text-right">Contado</th>
                            <th className="px-3 py-2 text-right">Ajuste</th>
                            <th className="px-3 py-2">Justificativa</th>
                            <th className="px-3 py-2">Usuário</th>
                          </tr>
                        </thead>
                        <tbody className="divide-y divide-slate-100">
                          {divergenceData.adjustments.map((a) => (
                            <tr key={a.id}>
                              <td className="px-3 py-2 tabular-nums text-slate-600">{formatDateTimeBR(a.createdAt)}</td>
                              <td className="px-3 py-2 font-medium">{a.productName}</td>
                              <td className="px-3 py-2 font-mono">{formatPalletLabel(a.positionCode)}</td>
                              <td className="px-3 py-2 text-right font-mono tabular-nums">{formatQty(a.systemQtyBefore, 4)}</td>
                              <td className="px-3 py-2 text-right font-mono tabular-nums">{formatQty(a.countedQty, 4)}</td>
                              <td
                                className={`px-3 py-2 text-right font-mono font-bold tabular-nums ${
                                  a.differenceQty >= 0 ? 'text-blue-700' : 'text-red-700'
                                }`}
                              >
                                {a.differenceQty > 0 ? '+' : ''}
                                {formatQty(a.differenceQty, 4)} ({a.adjustmentDirection === 'entry' ? 'Entrada Ajuste' : 'Saída Ajuste'})
                              </td>
                              <td className="px-3 py-2 text-slate-700">{a.reason}</td>
                              <td className="px-3 py-2 text-slate-600">{a.userName}</td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                  </div>
                )}
              </>
            )
          )}
        </div>
      )}

      {/* ==================== MODAL: ANALISAR E AJUSTAR ESTOQUE ==================== */}
      {adjustModalOpen && divergenceData && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/60 p-3 sm:p-4">
          <div className="w-full max-w-4xl bg-white rounded-lg border border-slate-200 shadow-2xl overflow-hidden flex flex-col max-h-[92vh]">
            <div className="px-5 py-3.5 bg-slate-900 text-white flex items-center justify-between">
              <div className="flex items-center gap-2">
                <SlidersHorizontal className="w-4 h-4 text-blue-400" />
                <h3 className="font-display text-sm sm:text-base font-bold">
                  Analisar e Ajustar Estoque Oficial
                </h3>
              </div>
              <button
                type="button"
                onClick={() => setAdjustModalOpen(false)}
                className="text-xs text-slate-300 hover:text-white"
              >
                Fechar
              </button>
            </div>

            <form onSubmit={handleConfirmAdjustment} className="p-5 space-y-4 overflow-y-auto text-xs">
              <div className="p-3 bg-blue-50 border border-blue-200 rounded-md text-blue-950">
                Selecione exatamente quais divergências deseja regularizar. O sistema gerará movimentações oficiais do tipo{' '}
                <strong>Ajuste</strong> (Entrada ou Saída FEFO) usando o <strong>saldo ao vivo</strong> atual e registrará tudo na auditoria. Itens não cadastrados não são ajustados automaticamente.
              </div>

              <div className="overflow-x-auto border border-slate-200 rounded-md">
                <table className="w-full text-xs text-left">
                  <thead className="bg-slate-50 border-b border-slate-200">
                    <tr>
                      <th className="px-3 py-2 w-10">
                        <input
                          type="checkbox"
                          checked={
                            adjustableRows.length > 0 &&
                            adjustableRows.every((r) => Boolean(selectedAdjustKeys[r.rowKey]))
                          }
                          onChange={(e) => {
                            const checked = e.target.checked;
                            const next: Record<string, boolean> = {};
                            for (const r of adjustableRows) next[r.rowKey] = checked;
                            setSelectedAdjustKeys(next);
                          }}
                        />
                      </th>
                      <th className="px-3 py-2 font-semibold">Produto</th>
                      <th className="px-3 py-2 font-semibold">Nº Palete</th>
                      <th className="px-3 py-2 font-semibold text-right">Saldo ao Vivo (CX)</th>
                      <th className="px-3 py-2 font-semibold text-right">Qtd. Contada (CX)</th>
                      <th className="px-3 py-2 font-semibold text-right">Movimento de Ajuste</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-100">
                    {adjustableRows.map((r) => {
                      const liveDiff = Number((r.countedQty - r.liveSystemQty).toFixed(4));
                      return (
                        <tr key={r.rowKey} className="hover:bg-slate-50">
                          <td className="px-3 py-2">
                            <input
                              type="checkbox"
                              checked={Boolean(selectedAdjustKeys[r.rowKey])}
                              onChange={(e) =>
                                setSelectedAdjustKeys((prev) => ({ ...prev, [r.rowKey]: e.target.checked }))
                              }
                            />
                          </td>
                          <td className="px-3 py-2">
                            <p className="font-semibold text-slate-900">{r.description}</p>
                            <p className="text-[11px] font-mono text-slate-500">EAN: {r.ean || '-'}</p>
                          </td>
                          <td className="px-3 py-2 font-mono">{formatPalletLabel(r.positionCode)}</td>
                          <td className="px-3 py-2 text-right font-mono tabular-nums">
                            {formatQty(r.liveSystemQty, 4)}
                          </td>
                          <td className="px-3 py-2 text-right font-mono font-semibold tabular-nums">
                            {formatQty(r.countedQty, 4)}
                          </td>
                          <td
                            className={`px-3 py-2 text-right font-mono font-bold tabular-nums ${
                              liveDiff >= 0 ? 'text-blue-700' : 'text-red-700'
                            }`}
                          >
                            {liveDiff > 0 ? '+' : ''}
                            {formatQty(liveDiff, 4)} CX ({liveDiff > 0 ? 'Entrada Ajuste' : 'Saída Ajuste'})
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>

              <div className="space-y-1.5">
                <label className="block font-semibold text-slate-800">
                  Motivo / Justificativa do Ajuste Oficial *
                </label>
                <input
                  type="text"
                  required
                  value={adjustReason}
                  onChange={(e) => setAdjustReason(e.target.value)}
                  placeholder="Ex.: Inventário físico conferido pelo supervisor e aprovado."
                  className="w-full min-h-[44px] px-3 py-2 text-sm border border-slate-300 rounded-md focus:outline-none focus:ring-2 focus:ring-blue-600"
                />
              </div>

              <div className="flex items-center justify-end gap-2 pt-2 border-t border-slate-200">
                <button
                  type="button"
                  onClick={() => setAdjustModalOpen(false)}
                  className="min-h-[44px] px-4 py-2 text-xs font-semibold text-slate-700 bg-white border border-slate-300 rounded-md hover:bg-slate-50"
                >
                  Cancelar
                </button>
                <button
                  type="submit"
                  disabled={applyingAdjust}
                  className="min-h-[44px] px-5 py-2 text-xs font-bold text-white bg-blue-700 hover:bg-blue-800 rounded-md disabled:opacity-60"
                >
                  {applyingAdjust ? 'Aplicando ajustes...' : 'Confirmar Ajuste no Estoque'}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* Camera Scanner Modal */}
      <BarcodeCameraScanner
        open={cameraOpen}
        onClose={() => setCameraOpen(false)}
        onDetected={(code) => {
          setCameraOpen(false);
          void performEanLookup(code);
        }}
        title={
          activeTab === 'entry'
            ? 'Leitor — Entrada de Estoque'
            : activeTab === 'exit'
            ? 'Leitor — Saída de Estoque'
            : 'Leitor — Contagem Física'
        }
      />
    </div>
  );
}
