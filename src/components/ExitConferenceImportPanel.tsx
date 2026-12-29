import {batchMappingTargets} from '../utils/xmlBatchMapping';
import React, { useState, useMemo, useRef } from 'react';
import {
  Upload,
  FileCode2,
  Trash2,
  Plus,
  AlertTriangle,
  CheckCircle2,
  PackagePlus,
  Link2,
  ArrowRight,
  Layers,
  FileText,
  X,
} from 'lucide-react';
import { apiFetch } from '../utils/api';
import { useAuth } from '../context/AuthContext';
import { formatDateBR, formatQty, normalizePositionCode, parseNumberBR } from '../utils/formatters';
import { getStockPoolShortLabel } from '../utils/productIdentification';
import {
  QuickProductRegisterModal,
  type QuickProductInitialValues,
} from './QuickProductRegisterModal';
import type {
  CategoryItem,
  ExitConferenceDetail,
  MovementTypeItem,
  StockPool,
  StockSummaryItem,
  UnitItem,
} from '../types/wms';

interface ParsedXmlInvoiceResp {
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
  duplicateConfirmed: { invoiceNumber: string; confirmedAt: string; confirmedByName: string } | null;
  duplicateInActiveConference: { conferenceId: string; invoiceNumber: string } | null;
  items: Array<{
    nItem: number;
    xmlProductCode: string;
    xmlDescription: string;
    ean: string;
    eanRaw: string;
    xmlUnit: string;
    xmlQty: number;
    lotNumber: string;
    manufactureDate: string;
    expiryDate: string;
    identifiedBy: 'ean' | 'exitCode' | 'entryCode' | null;
    matchedProduct: {
      id: string;
      entryCode: string;
      exitCode: string;
      ean: string;
      name: string;
      entryUnit: string;
      stockUnit: string;
      qtyPerBox: number;
    } | null;
  }>;
}

interface StagedInvoice {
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
  duplicateConfirmed: { invoiceNumber: string; confirmedAt: string; confirmedByName: string } | null;
  duplicateInActiveConference: { conferenceId: string; invoiceNumber: string } | null;
}

interface StagedItem {
  mappingSource?: string;
  localId: string;
  source: 'xml' | 'manual';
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
  xmlQty: string;
  originalXmlProductCode: string;
  originalXmlDescription: string;
  originalXmlEan: string;
  originalXmlUnit: string;
  originalXmlQty: number;
  lotNumber: string;
  manufactureDate: string;
  expiryDate: string;
  exitType: string;
  stockPool: StockPool;
  positionCode: string;
}

interface ExitConferenceImportPanelProps {
  prepareForLoad?: boolean;
  products: StockSummaryItem[];
  categories: CategoryItem[];
  units: UnitItem[];
  exitTypes: MovementTypeItem[];
  onProductRegistered?: (product: StockSummaryItem) => void;
  onCreated: (conference: ExitConferenceDetail) => void;
}

const FALLBACK_UNITS = ['UN', 'CX', 'FD', 'PCT', 'KG', 'LT', 'DP', 'SC'];

export function ExitConferenceImportPanel({
  prepareForLoad = false,
  products,
  categories,
  units,
  exitTypes,
  onProductRegistered,
  onCreated,
}: ExitConferenceImportPanelProps) {
  const { notify } = useAuth();
  const fileInputRef = useRef<HTMLInputElement>(null);

  const [stagedInvoices, setStagedInvoices] = useState<StagedInvoice[]>([]);
  const [stagedItems, setStagedItems] = useState<StagedItem[]>([]);
  const [parseErrors, setParseErrors] = useState<Array<{ fileName: string; error: string }>>([]);
  const [parsing, setParsing] = useState(false);
  const [creating, setCreating] = useState(false);

  const [loadNumber, setLoadNumber] = useState<string>('');
  const [defaultExitType, setDefaultExitType] = useState<string>(exitTypes[0]?.name || 'Venda');
  const [defaultStockPool, setDefaultStockPool] = useState<StockPool>('normal');
  const [defaultPositionCode, setDefaultPositionCode] = useState('');
  const [notes, setNotes] = useState('');

  // View filter: 'ALL' (consolidado) or a specific invoiceKey / 'MANUAL'
  const [activeNfFilter, setActiveNfFilter] = useState<string>('ALL');
  // Error filter: 'all' | 'with_error' | 'without_error'
  const [rowErrorFilter, setRowErrorFilter] = useState<'all' | 'with_error' | 'without_error'>('all');

  // Manual product add form
  const [showManualAdd, setShowManualAdd] = useState(false);
  const [manualSearch, setManualSearch] = useState('');
  const [manualProductId, setManualProductId] = useState('');
  const [manualQty, setManualQty] = useState('1');
  const [manualUnit, setManualUnit] = useState('UN');
  const [manualInvoiceKey, setManualInvoiceKey] = useState('MANUAL');

  // Link existing product popover per row
  const [linkingRowId, setLinkingRowId] = useState<string | null>(null);
  const [linkSearch, setLinkSearch] = useState('');

  // Quick product registration modal
  const [registerRowId, setRegisterRowId] = useState<string | null>(null);
  const [registerInitial, setRegisterInitial] = useState<QuickProductInitialValues | null>(null);

  const unitOptions = useMemo(() => {
    const s = new Set<string>(FALLBACK_UNITS);
    for (const u of units) {
      const c = String(u.code ?? '').trim().toUpperCase();
      if (c) s.add(c);
    }
    return Array.from(s);
  }, [units]);

  const productById = useMemo(() => {
    const map = new Map<string, StockSummaryItem>();
    for (const p of products) map.set(p.id, p);
    return map;
  }, [products]);

  const activeProducts = useMemo(() => products.filter((p) => p.status === 'Ativo'), [products]);

  const filteredManualProducts = useMemo(() => {
    const q = manualSearch.trim().toLowerCase();
    if (!q) return activeProducts.slice(0, 25);
    return activeProducts
      .filter(
        (p) =>
          p.name.toLowerCase().includes(q) ||
          p.entryCode.toLowerCase().includes(q) ||
          p.exitCode.toLowerCase().includes(q) ||
          p.ean.toLowerCase().includes(q)
      )
      .slice(0, 30);
  }, [activeProducts, manualSearch]);

  const filteredLinkProducts = useMemo(() => {
    const q = linkSearch.trim().toLowerCase();
    if (!q) return activeProducts.slice(0, 20);
    return activeProducts
      .filter(
        (p) =>
          p.name.toLowerCase().includes(q) ||
          p.entryCode.toLowerCase().includes(q) ||
          p.exitCode.toLowerCase().includes(q) ||
          p.ean.toLowerCase().includes(q)
      )
      .slice(0, 25);
  }, [activeProducts, linkSearch]);

  const handleFilesSelected = async (fileList: FileList | null) => {
    if (!fileList || fileList.length === 0) return;
    setParsing(true);
    setParseErrors([]);
    try {
      const filesPayload: Array<{ fileName: string; content: string }> = [];
      for (let i = 0; i < fileList.length; i++) {
        const f = fileList[i];
        const content = await f.text();
        filesPayload.push({ fileName: f.name, content });
      }

      const resp = await apiFetch<{
        invoices: ParsedXmlInvoiceResp[];
        parseErrors: Array<{ fileName: string; error: string }>;
      }>('/api/exit-conferences/parse-xml', {
        method: 'POST',
        body: JSON.stringify({ files: filesPayload }),
      });

      const localErrors = [...(resp.parseErrors || [])];
      const existingKeys = new Set(stagedInvoices.map((i) => i.accessKey || i.invoiceKey));
      const newInvoices: StagedInvoice[] = [];
      const newItems: StagedItem[] = [];

      for (const inv of resp.invoices || []) {
        if (existingKeys.has(inv.accessKey || inv.invoiceKey)) {
          localErrors.push({
            fileName: inv.fileName,
            error: `NF ${inv.invoiceNumber} já foi importada nesta operação (duplicidade ignorada).`,
          });
          continue;
        }
        existingKeys.add(inv.accessKey || inv.invoiceKey);
        newInvoices.push({
          invoiceKey: inv.invoiceKey,
          fileName: inv.fileName,
          xmlSha256: inv.xmlSha256,
          accessKey: inv.accessKey,
          invoiceNumber: inv.invoiceNumber,
          series: inv.series,
          issueDate: inv.issueDate,
          issuerName: inv.issuerName,
          issuerDoc: inv.issuerDoc,
          recipientName: inv.recipientName,
          recipientDoc: inv.recipientDoc,
          recipientAddress: inv.recipientAddress,
          duplicateConfirmed: inv.duplicateConfirmed,
          duplicateInActiveConference: inv.duplicateInActiveConference,
        });

        for (const it of inv.items || []) {
          const mp = it.matchedProduct;
          newItems.push({
            localId: `${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
            source: 'xml',
            invoiceKey: inv.invoiceKey,
            invoiceNumber: inv.invoiceNumber,
            accessKey: inv.accessKey,
            issueDate: inv.issueDate,
            recipientName: inv.recipientName,
            fileName: inv.fileName,
            nItem: it.nItem,
            productId: mp?.id || '',
            xmlProductCode: it.xmlProductCode || mp?.exitCode || mp?.entryCode || '',
            xmlDescription: it.xmlDescription || mp?.name || '',
            // Strict Exit XML EAN rule: keep empty if XML did not provide a valid 13-digit EAN starting with '7'
            ean: it.ean || '',
            xmlUnit: (it.xmlUnit || mp?.entryUnit || 'UN').toUpperCase(),
            xmlQty: String(it.xmlQty ?? 1),
            originalXmlProductCode: it.xmlProductCode || '',
            originalXmlDescription: it.xmlDescription || '',
            originalXmlEan: it.ean || '',
            originalXmlUnit: (it.xmlUnit || 'UN').toUpperCase(),
            originalXmlQty: Number(it.xmlQty ?? 1),
            lotNumber: it.lotNumber || '',
            manufactureDate: it.manufactureDate || '',
            expiryDate: it.expiryDate || '',
            exitType: defaultExitType,
            stockPool: defaultStockPool,
            positionCode: defaultPositionCode,
          });
        }
      }

      if (newInvoices.length > 0) {
        setStagedInvoices((prev) => [...prev, ...newInvoices]);
        setStagedItems((prev) => [...prev, ...newItems]);
        notify(
          'success',
          `${newInvoices.length} nota(s) fiscal(is) carregada(s) com ${newItems.length} produto(s) para separação.`
        );
      }
      if (localErrors.length > 0) {
        setParseErrors(localErrors);
      }
    } catch (err) {
      notify('error', err instanceof Error ? err.message : 'Erro ao ler arquivos XML.');
    } finally {
      setParsing(false);
      if (fileInputRef.current) fileInputRef.current.value = '';
    }
  };

  const removeInvoice = (invoiceKey: string) => {
    setStagedInvoices((prev) => prev.filter((i) => i.invoiceKey !== invoiceKey));
    setStagedItems((prev) => prev.filter((it) => it.invoiceKey !== invoiceKey));
    if (activeNfFilter === invoiceKey) setActiveNfFilter('ALL');
    notify('warning', 'Nota fiscal removida antes da confirmação.');
  };

  const updateItem = (localId: string, patch: Partial<StagedItem>) => {
    setStagedItems(prev=>{
      if (patch.productId) {
        const targets=batchMappingTargets(prev.filter(r=>r.source==='xml').map(r=>({id:r.localId,identity:{ean:r.originalXmlEan,code:r.originalXmlProductCode,description:r.originalXmlDescription,issuer:stagedInvoices.find(i=>i.invoiceKey===r.invoiceKey)?.issuerDoc},productId:r.productId,mappingSource:r.mappingSource})),localId,patch.productId);
        return prev.map(r=>r.localId===localId?{...r,...patch,mappingSource:undefined}:targets.has(r.localId)?{...r,productId:patch.productId!,mappingSource:localId}:r);
      }
      return prev.map(it=>it.localId===localId?{...it,...patch}:it);
    });
  };

  const removeItem = (localId: string) => {
    setStagedItems((prev) => prev.filter((it) => it.localId !== localId));
  };

  const handleAddManualItem = () => {
    const prod = productById.get(manualProductId);
    if (!prod) {
      notify('error', 'Selecione um produto cadastrado.');
      return;
    }
    const qtyNum = parseNumberBR(manualQty);
    if (!Number.isFinite(qtyNum) || qtyNum <= 0) {
      notify('error', 'Informe uma quantidade maior que zero.');
      return;
    }
    const matchedInv = stagedInvoices.find((i) => i.invoiceKey === manualInvoiceKey);
    const newRow: StagedItem = {
      localId: `man_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
      source: 'manual',
      invoiceKey: matchedInv ? matchedInv.invoiceKey : 'MANUAL',
      invoiceNumber: matchedInv ? matchedInv.invoiceNumber : 'MANUAL',
      accessKey: matchedInv ? matchedInv.accessKey : '',
      issueDate: matchedInv ? matchedInv.issueDate : new Date().toISOString().slice(0, 10),
      recipientName: matchedInv ? matchedInv.recipientName : '',
      fileName: matchedInv ? matchedInv.fileName : '',
      nItem: stagedItems.length + 1,
      productId: prod.id,
      xmlProductCode: prod.exitCode || prod.entryCode,
      xmlDescription: prod.name,
      ean: prod.ean,
      xmlUnit: manualUnit || prod.entryUnit || 'UN',
      xmlQty: String(qtyNum),
      originalXmlProductCode: prod.exitCode || prod.entryCode,
      originalXmlDescription: prod.name,
      originalXmlEan: prod.ean,
      originalXmlUnit: manualUnit || prod.entryUnit || 'UN',
      originalXmlQty: qtyNum,
      lotNumber: '',
      manufactureDate: '',
      expiryDate: '',
      exitType: defaultExitType,
      stockPool: defaultStockPool,
      positionCode: defaultPositionCode,
    };
    setStagedItems((prev) => [...prev, newRow]);
    setManualProductId('');
    setManualSearch('');
    setManualQty('1');
    setShowManualAdd(false);
    notify('success', `Produto "${prod.name}" adicionado à lista de separação.`);
  };

  const openQuickRegister = (row: StagedItem) => {
    setRegisterRowId(row.localId);
    setRegisterInitial({
      entryCode: row.xmlProductCode,
      name: row.xmlDescription,
      ean: row.ean,
      entryUnit: row.xmlUnit || 'UN',
    });
  };

  const handleProductRegisteredOrLinked = (prod: StockSummaryItem) => {
    onProductRegistered?.(prod);
    if (registerRowId) {
      updateItem(registerRowId, {productId:prod.id});
    }
    setRegisterRowId(null);
    setRegisterInitial(null);
  };

  const getRowErrors = (row: StagedItem): string[] => {
    const errs: string[] = [];
    const linked = row.productId ? productById.get(row.productId) : null;
    if (!linked) {
      errs.push('Produto não cadastrado ou não vinculado');
    }
    const eanDigits = row.ean.trim().replace(/\D+/g, '');
    if (!eanDigits && !linked) {
      errs.push('Identifique o produto manualmente quando o XML não contém EAN');
    } else if (eanDigits && row.source === 'xml' && !/^7\d{12}$/.test(eanDigits)) {
      errs.push('EAN deve ter 13 dígitos e iniciar com 7');
    }
    if (!row.xmlProductCode.trim() && !linked) {
      errs.push('Código do produto não informado');
    }
    const q = parseNumberBR(row.xmlQty);
    if (!Number.isFinite(q) || q <= 0) {
      errs.push('Quantidade inválida');
    }
    return errs;
  };

  const nfFilteredItems = useMemo(() => {
    if (activeNfFilter === 'ALL') return stagedItems;
    return stagedItems.filter((it) => it.invoiceKey === activeNfFilter);
  }, [stagedItems, activeNfFilter]);

  const errorStats = useMemo(() => {
    let withError = 0;
    let withoutError = 0;
    for (const it of nfFilteredItems) {
      if (getRowErrors(it).length > 0) withError += 1;
      else withoutError += 1;
    }
    return { total: nfFilteredItems.length, withError, withoutError };
  }, [nfFilteredItems, productById]);

  const visibleItems = useMemo(() => {
    if (rowErrorFilter === 'with_error') {
      return nfFilteredItems.filter((it) => getRowErrors(it).length > 0);
    }
    if (rowErrorFilter === 'without_error') {
      return nfFilteredItems.filter((it) => getRowErrors(it).length === 0);
    }
    return nfFilteredItems;
  }, [nfFilteredItems, rowErrorFilter, productById]);

  const hasManualItems = useMemo(() => stagedItems.some((it) => it.invoiceKey === 'MANUAL'), [stagedItems]);
  const unregisteredCount = useMemo(() => stagedItems.filter((it) => !it.productId).length, [stagedItems]);
  const duplicateConfirmedInvoices = useMemo(
    () => stagedInvoices.filter((i) => Boolean(i.duplicateConfirmed)),
    [stagedInvoices]
  );

  const handleCreateConference = async () => {
    if (!prepareForLoad && !loadNumber.trim()) {
      notify('error', 'Informe o NÚMERO DA CARGA obrigatório para criar a conferência de saída.');
      return;
    }
    if (stagedItems.length === 0) {
      notify('error', 'Importe ao menos um XML ou adicione um produto manual para iniciar a conferência.');
      return;
    }
    if (duplicateConfirmedInvoices.length > 0) {
      notify(
        'error',
        `Remova a(s) NF(s) já confirmada(s) anteriormente (${duplicateConfirmedInvoices
          .map((d) => d.invoiceNumber)
          .join(', ')}) antes de prosseguir.`
      );
      return;
    }
    if (unregisteredCount > 0) {
      notify(
        'error',
        `Existem ${unregisteredCount} produto(s) não cadastrado(s). Clique em "CADASTRAR PRODUTO" ou "Vincular" antes de iniciar a conferência.`
      );
      return;
    }

    const payloadItems = [];
    for (const it of stagedItems) {
      const q = parseNumberBR(it.xmlQty);
      if (!Number.isFinite(q) || q <= 0) {
        notify('error', `Quantidade inválida no produto "${it.xmlDescription}".`);
        return;
      }
      payloadItems.push({
        source: it.source,
        invoiceKey: it.invoiceKey,
        invoiceNumber: it.invoiceNumber,
        accessKey: it.accessKey,
        issueDate: it.issueDate,
        recipientName: it.recipientName,
        fileName: it.fileName,
        nItem: it.nItem,
        productId: it.productId,
        xmlProductCode: it.xmlProductCode.trim(),
        xmlDescription: it.xmlDescription.trim(),
        ean: it.ean.trim(),
        xmlUnit: it.xmlUnit.trim().toUpperCase(),
        xmlQty: q,
        originalXmlProductCode: it.originalXmlProductCode,
        originalXmlDescription: it.originalXmlDescription,
        originalXmlEan: it.originalXmlEan,
        originalXmlUnit: it.originalXmlUnit,
        originalXmlQty: it.originalXmlQty,
        lotNumber: it.lotNumber.trim(),
        manufactureDate: it.manufactureDate.trim(),
        expiryDate: it.expiryDate.trim(),
        exitType: it.exitType,
        stockPool: it.stockPool,
        positionCode: normalizePositionCode(it.positionCode),
      });
    }

    setCreating(true);
    try {
      const resp = await apiFetch<{ conference: ExitConferenceDetail }>('/api/exit-conferences', {
        method: 'POST',
        body: JSON.stringify({
          prepareForLoad,
          loadNumber: loadNumber.trim(),
          invoices: stagedInvoices,
          items: payloadItems,
          defaultExitType,
          defaultStockPool,
          defaultPositionCode: normalizePositionCode(defaultPositionCode),
          notes,
          clientRequestId: `exit_conf_create_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
        }),
      });
      notify(
        'success',
        prepareForLoad ? 'Notas salvas para montagem de carga. O estoque não foi alterado.' : `Conferência da Carga Nº ${loadNumber.trim()} criada! Nenhum estoque foi baixado ainda — realize a conferência no leitor de código de barras pelo Número da Carga.`
      );
      setStagedInvoices([]);
      setStagedItems([]);
      setLoadNumber('');
      setNotes('');
      setActiveNfFilter('ALL');
      setRowErrorFilter('all');
      onCreated(resp.conference);
    } catch (err) {
      notify('error', err instanceof Error ? err.message : 'Erro ao criar conferência de saída.');
    } finally {
      setCreating(false);
    }
  };

  return (
    <div className="space-y-4">
      {/* Top Upload & Defaults Card */}
      <div className="bg-white rounded-xl border border-slate-200 p-4 sm:p-5 space-y-4">
        <div className="flex flex-col md:flex-row md:items-center justify-between gap-3">
          <div>
            <h2 className="text-base font-bold text-slate-900 flex items-center gap-2">
              <FileCode2 className="w-5 h-5 text-blue-700" />
              {prepareForLoad ? 'Importar notas para montagem de carga' : 'Importação de NF-e XML para Saída com Conferência'}
            </h2>
            <p className="text-xs text-slate-500 mt-0.5">
              {prepareForLoad ? 'Importe as notas e confira os produtos. Elas ficarão aguardando montagem, sem baixa no estoque. Depois, selecione as notas no menu Montagem de carga.' : 'Importe 1 ou várias Notas Fiscais simultaneamente, edite qualquer dado antes da confirmação e inicie a separação pelo leitor de código de barras. O estoque só é baixado após 100% de conferência.'}
            </p>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <input
              ref={fileInputRef}
              type="file"
              accept=".xml,text/xml,application/xml"
              multiple
              className="hidden"
              onChange={(e) => handleFilesSelected(e.target.files)}
            />
            <button
              type="button"
              onClick={() => fileInputRef.current?.click()}
              disabled={parsing}
              className="inline-flex items-center gap-2 px-4 py-2 rounded-lg bg-blue-700 hover:bg-blue-800 text-white text-sm font-semibold shadow-sm transition cursor-pointer disabled:opacity-60"
            >
              <Upload className="w-4 h-4" />
              {parsing
                ? 'Lendo XML(s)...'
                : stagedInvoices.length > 0
                ? 'Adicionar Mais XML(s)'
                : 'Importar XML(s) de Saída'}
            </button>
            <button
              type="button"
              onClick={() => setShowManualAdd((v) => !v)}
              className="inline-flex items-center gap-1.5 px-3 py-2 rounded-lg border border-slate-300 bg-white hover:bg-slate-50 text-slate-700 text-sm font-medium transition cursor-pointer"
            >
              <Plus className="w-4 h-4" />
              Incluir Produto Manual
            </button>
          </div>
        </div>

        {/* Mandatory Load Number + Default parameters for imported items */}
        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-5 gap-3 pt-3 border-t border-slate-100">
          {!prepareForLoad && <div className="sm:col-span-2 lg:col-span-1">
            <label className="block text-[11px] font-bold text-blue-900 uppercase mb-1">
              {prepareForLoad ? 'NÚMERO DA CARGA (DEFINIDO NA MONTAGEM)' : 'NÚMERO DA CARGA *'}
            </label>
            <input
              type="text"
              disabled={prepareForLoad}
              value={loadNumber}
              onChange={(e) => setLoadNumber(e.target.value)}
              placeholder="Ex: CARGA-1050"
              className="w-full px-3 py-1.5 text-sm font-mono font-bold border-2 border-blue-500 rounded-lg bg-blue-50/40 text-slate-900 focus:outline-none focus:ring-2 focus:ring-blue-600"
            />
          </div>}
          <div>
            <label className="block text-[11px] font-semibold text-slate-600 uppercase mb-1">
              Tipo de Saída Padrão
            </label>
            <select
              value={defaultExitType}
              onChange={(e) => setDefaultExitType(e.target.value)}
              className="w-full px-2.5 py-1.5 text-sm border border-slate-300 rounded-lg bg-white"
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
            <label className="block text-[11px] font-semibold text-slate-600 uppercase mb-1">
              Estoque de Origem Padrão
            </label>
            <select
              value={defaultStockPool}
              onChange={(e) => setDefaultStockPool(e.target.value as StockPool)}
              className="w-full px-2.5 py-1.5 text-sm border border-slate-300 rounded-lg bg-white"
            >
              <option value="normal">Estoque Normal</option>
              <option value="resale">Estoque GDA</option>
              <option value="improper">Estoque de Impróprios</option>
            </select>
          </div>
          <div>
            <label className="block text-[11px] font-semibold text-slate-600 uppercase mb-1">
              Nº do Palete Padrão (opcional)
            </label>
            <input
              type="text"
              value={defaultPositionCode}
              onChange={(e) => setDefaultPositionCode(e.target.value)}
              placeholder="Automático via FEFO"
              className="w-full px-2.5 py-1.5 text-sm border border-slate-300 rounded-lg"
            />
          </div>
          <div>
            <label className="block text-[11px] font-semibold text-slate-600 uppercase mb-1">
              Observações da Separação
            </label>
            <input
              type="text"
              value={notes}
              onChange={(e) => setNotes(e.target.value)}
              placeholder="Ex: Carga rota sul / cliente..."
              className="w-full px-2.5 py-1.5 text-sm border border-slate-300 rounded-lg"
            />
          </div>
        </div>

        {/* Parse Errors */}
        {parseErrors.length > 0 && (
          <div className="bg-amber-50 border border-amber-200 rounded-lg p-3 space-y-1">
            <div className="flex items-center justify-between">
              <span className="text-xs font-bold text-amber-800 flex items-center gap-1.5">
                <AlertTriangle className="w-4 h-4" />
                Avisos na leitura de XML ({parseErrors.length})
              </span>
              <button
                type="button"
                onClick={() => setParseErrors([])}
                className="text-amber-700 hover:text-amber-900 cursor-pointer"
              >
                <X className="w-4 h-4" />
              </button>
            </div>
            {parseErrors.map((e, idx) => (
              <p key={idx} className="text-xs text-amber-800">
                <strong>{e.fileName}:</strong> {e.error}
              </p>
            ))}
          </div>
        )}

        {/* Manual Product Add Inline Panel */}
        {showManualAdd && (
          <div className="bg-slate-50 border border-slate-200 rounded-lg p-3 space-y-3">
            <div className="flex items-center justify-between">
              <h3 className="text-xs font-bold text-slate-800 uppercase">Adicionar Produto Manual à Operação</h3>
              <button
                type="button"
                onClick={() => setShowManualAdd(false)}
                className="text-slate-400 hover:text-slate-700 cursor-pointer"
              >
                <X className="w-4 h-4" />
              </button>
            </div>
            <div className="grid grid-cols-1 md:grid-cols-12 gap-2.5 items-end">
              <div className="md:col-span-5">
                <label className="block text-[11px] font-semibold text-slate-600 mb-1">
                  Buscar Produto (Cód. Entrada, Cód. Saída, EAN ou Descrição)
                </label>
                <input
                  type="text"
                  value={manualSearch}
                  onChange={(e) => setManualSearch(e.target.value)}
                  placeholder="Digite código, EAN ou nome..."
                  className="w-full px-2.5 py-1.5 text-sm border border-slate-300 rounded-lg bg-white mb-1"
                />
                <select
                  value={manualProductId}
                  onChange={(e) => {
                    const pid = e.target.value;
                    setManualProductId(pid);
                    const p = productById.get(pid);
                    if (p) setManualUnit(p.entryUnit || 'UN');
                  }}
                  className="w-full px-2.5 py-1.5 text-sm border border-slate-300 rounded-lg bg-white"
                >
                  <option value="">-- Selecione o produto ({filteredManualProducts.length}) --</option>
                  {filteredManualProducts.map((p) => (
                    <option key={p.id} value={p.id}>
                      [{p.exitCode || p.entryCode}] {p.name} {p.ean ? `· EAN ${p.ean}` : ''}
                    </option>
                  ))}
                </select>
              </div>
              <div className="md:col-span-2">
                <label className="block text-[11px] font-semibold text-slate-600 mb-1">Qtd. a Separar</label>
                <input
                  type="text"
                  value={manualQty}
                  onChange={(e) => setManualQty(e.target.value)}
                  className="w-full px-2.5 py-1.5 text-sm border border-slate-300 rounded-lg bg-white"
                />
              </div>
              <div className="md:col-span-1">
                <label className="block text-[11px] font-semibold text-slate-600 mb-1">Unid.</label>
                <select
                  value={manualUnit}
                  onChange={(e) => setManualUnit(e.target.value)}
                  className="w-full px-2 py-1.5 text-sm border border-slate-300 rounded-lg bg-white"
                >
                  {unitOptions.map((u) => (
                    <option key={u} value={u}>
                      {u}
                    </option>
                  ))}
                </select>
              </div>
              <div className="md:col-span-2">
                <label className="block text-[11px] font-semibold text-slate-600 mb-1">Vincular à NF</label>
                <select
                  value={manualInvoiceKey}
                  onChange={(e) => setManualInvoiceKey(e.target.value)}
                  className="w-full px-2 py-1.5 text-sm border border-slate-300 rounded-lg bg-white"
                >
                  <option value="MANUAL">MANUAL (Sem NF)</option>
                  {stagedInvoices.map((inv) => (
                    <option key={inv.invoiceKey} value={inv.invoiceKey}>
                      NF {inv.invoiceNumber}
                    </option>
                  ))}
                </select>
              </div>
              <div className="md:col-span-2">
                <button
                  type="button"
                  onClick={handleAddManualItem}
                  className="w-full inline-flex items-center justify-center gap-1.5 px-3 py-1.5 rounded-lg bg-emerald-600 hover:bg-emerald-700 text-white text-sm font-semibold cursor-pointer"
                >
                  <Plus className="w-4 h-4" />
                  Adicionar
                </button>
              </div>
            </div>
          </div>
        )}
      </div>

      {/* Imported NFs Summary Cards */}
      {stagedInvoices.length > 0 && (
        <div className="bg-white rounded-xl border border-slate-200 p-4 space-y-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h3 className="text-sm font-bold text-slate-800 flex items-center gap-2">
              <FileText className="w-4 h-4 text-blue-600" />
              Notas Fiscais Carregadas ({stagedInvoices.length})
            </h3>
            <span className="text-xs text-slate-500">
              Cada produto mantém o vínculo da NF de origem — clique em uma NF para filtrar ou visualize tudo junto.
            </span>
          </div>

          <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-2.5">
            {stagedInvoices.map((inv) => {
              const nfItemsCount = stagedItems.filter((it) => it.invoiceKey === inv.invoiceKey).length;
              const isSelected = activeNfFilter === inv.invoiceKey;
              return (
                <div
                  key={inv.invoiceKey}
                  className={`rounded-lg border p-3 transition ${
                    inv.duplicateConfirmed
                      ? 'border-red-300 bg-red-50'
                      : isSelected
                      ? 'border-blue-500 bg-blue-50/50 ring-1 ring-blue-500'
                      : 'border-slate-200 bg-slate-50/70'
                  }`}
                >
                  <div className="flex items-start justify-between gap-2">
                    <button
                      type="button"
                      onClick={() => setActiveNfFilter(isSelected ? 'ALL' : inv.invoiceKey)}
                      className="text-left flex-1 cursor-pointer"
                    >
                      <div className="flex items-center gap-2">
                        <span className="font-bold text-sm text-slate-900">NF {inv.invoiceNumber}</span>
                        <span className="text-[11px] font-semibold px-1.5 py-0.5 rounded bg-slate-200 text-slate-700">
                          {nfItemsCount} {nfItemsCount === 1 ? 'item' : 'itens'}
                        </span>
                      </div>
                      <p className="text-xs text-slate-600 truncate mt-0.5">
                        {inv.recipientName || inv.issuerName || inv.fileName}
                      </p>
                      <p className="text-[11px] text-slate-400 mt-0.5">
                        Emissão: {inv.issueDate ? formatDateBR(inv.issueDate) : '-'} · {inv.fileName}
                      </p>
                    </button>
                    <button
                      type="button"
                      onClick={() => removeInvoice(inv.invoiceKey)}
                      title="Remover NF antes da confirmação"
                      className="p-1.5 rounded-lg text-red-600 hover:bg-red-100 transition cursor-pointer"
                    >
                      <Trash2 className="w-4 h-4" />
                    </button>
                  </div>
                  {inv.duplicateConfirmed && (
                    <div className="mt-2 text-[11px] font-semibold text-red-700 bg-red-100 rounded px-2 py-1 flex items-center gap-1">
                      <AlertTriangle className="w-3.5 h-3.5 shrink-0" />
                      NF já teve saída confirmada anteriormente! Remova esta NF.
                    </div>
                  )}
                  {!inv.duplicateConfirmed && inv.duplicateInActiveConference && (
                    <div className="mt-2 text-[11px] font-semibold text-amber-800 bg-amber-100 rounded px-2 py-1 flex items-center gap-1">
                      <AlertTriangle className="w-3.5 h-3.5 shrink-0" />
                      Atenção: NF já presente em outra conferência em aberto.
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        </div>
      )}

      {/* Editable Items Table */}
      {stagedItems.length > 0 && (
        <div className="bg-white rounded-xl border border-slate-200 overflow-hidden">
          <div className="p-3 sm:p-4 border-b border-slate-200 flex flex-wrap items-center justify-between gap-2 bg-slate-50">
            <div className="flex flex-wrap items-center gap-1.5">
              <button
                type="button"
                onClick={() => setActiveNfFilter('ALL')}
                className={`inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-semibold transition cursor-pointer ${
                  activeNfFilter === 'ALL'
                    ? 'bg-slate-900 text-white'
                    : 'bg-white border border-slate-300 text-slate-700 hover:bg-slate-100'
                }`}
              >
                <Layers className="w-3.5 h-3.5" />
                Visão Consolidada ({stagedItems.length})
              </button>
              {stagedInvoices.map((inv) => {
                const count = stagedItems.filter((it) => it.invoiceKey === inv.invoiceKey).length;
                return (
                  <button
                    key={inv.invoiceKey}
                    type="button"
                    onClick={() => setActiveNfFilter(inv.invoiceKey)}
                    className={`px-3 py-1.5 rounded-lg text-xs font-semibold transition cursor-pointer ${
                      activeNfFilter === inv.invoiceKey
                        ? 'bg-blue-700 text-white'
                        : 'bg-white border border-slate-300 text-slate-700 hover:bg-slate-100'
                    }`}
                  >
                    NF {inv.invoiceNumber} ({count})
                  </button>
                );
              })}
              {hasManualItems && (
                <button
                  type="button"
                  onClick={() => setActiveNfFilter('MANUAL')}
                  className={`px-3 py-1.5 rounded-lg text-xs font-semibold transition cursor-pointer ${
                    activeNfFilter === 'MANUAL'
                      ? 'bg-emerald-700 text-white'
                      : 'bg-white border border-slate-300 text-slate-700 hover:bg-slate-100'
                  }`}
                >
                  MANUAL ({stagedItems.filter((it) => it.invoiceKey === 'MANUAL').length})
                </button>
              )}
            </div>
            <div className="flex flex-wrap items-center gap-1.5">
              <span className="text-[11px] font-bold text-slate-600 uppercase mr-1">Filtrar Produtos:</span>
              <button
                type="button"
                onClick={() => setRowErrorFilter('all')}
                className={`px-2.5 py-1 rounded text-xs font-semibold border cursor-pointer ${
                  rowErrorFilter === 'all'
                    ? 'bg-slate-800 text-white border-slate-800'
                    : 'bg-white text-slate-700 border-slate-300 hover:bg-slate-100'
                }`}
              >
                Todos os produtos ({errorStats.total})
              </button>
              <button
                type="button"
                onClick={() => setRowErrorFilter('with_error')}
                className={`px-2.5 py-1 rounded text-xs font-semibold border cursor-pointer ${
                  rowErrorFilter === 'with_error'
                    ? 'bg-red-700 text-white border-red-700'
                    : 'bg-white text-red-700 border-red-300 hover:bg-red-50'
                }`}
              >
                Somente produtos com erro ({errorStats.withError})
              </button>
              <button
                type="button"
                onClick={() => setRowErrorFilter('without_error')}
                className={`px-2.5 py-1 rounded text-xs font-semibold border cursor-pointer ${
                  rowErrorFilter === 'without_error'
                    ? 'bg-emerald-700 text-white border-emerald-700'
                    : 'bg-white text-emerald-700 border-emerald-300 hover:bg-emerald-50'
                }`}
              >
                Somente produtos sem erro ({errorStats.withoutError})
              </button>
            </div>
          </div>

          {unregisteredCount > 0 && (
            <div className="px-4 py-2.5 bg-red-50 border-b border-red-200 text-xs font-semibold text-red-800 flex items-center gap-2">
              <AlertTriangle className="w-4 h-4 shrink-0" />
              {unregisteredCount} produto(s) não cadastrado(s) detectado(s). Clique em &quot;CADASTRAR PRODUTO&quot; ou &quot;Vincular&quot; na linha correspondente.
            </div>
          )}

          <div className="overflow-x-auto">
            <table className="w-full text-xs text-left border-collapse">
              <thead>
                <tr className="bg-slate-100 text-slate-600 uppercase text-[11px] border-b border-slate-200">
                  <th className="py-2.5 px-2.5">NF Origem</th>
                  <th className="py-2.5 px-2">Código</th>
                  <th className="py-2.5 px-2">EAN (13 díg. inic. 7)</th>
                  <th className="py-2.5 px-2 min-w-[210px]">Descrição (Editável)</th>
                  <th className="py-2.5 px-2">Unid.</th>
                  <th className="py-2.5 px-2 w-24">Qtd. NF</th>
                  <th className="py-2.5 px-2">Vencimento</th>
                  <th className="py-2.5 px-2">Tipo / Estoque</th>
                  <th className="py-2.5 px-2 w-24">Nº Palete</th>
                  <th className="py-2.5 px-2">Cadastro / Diagnóstico</th>
                  <th className="py-2.5 px-2 text-center">Ação</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100">
                {visibleItems.map((row) => {
                  const linkedProd = row.productId ? productById.get(row.productId) : null;
                  const rowErrors = getRowErrors(row);
                  const eanInvalid =
                    !row.ean.trim() ||
                    (row.source === 'xml' && !/^7\d{12}$/.test(row.ean.trim().replace(/\D+/g, '')));
                  return (
                    <tr
                      key={row.localId}
                      className={rowErrors.length > 0 ? 'bg-red-50/40' : 'hover:bg-slate-50'}
                    >
                      <td className="py-2 px-2.5 whitespace-nowrap">
                        <span
                          className={`inline-flex items-center px-2 py-0.5 rounded font-bold text-[11px] ${
                            row.invoiceKey === 'MANUAL'
                              ? 'bg-emerald-100 text-emerald-800'
                              : 'bg-blue-100 text-blue-800'
                          }`}
                        >
                          {row.invoiceKey === 'MANUAL' ? 'MANUAL' : `NF ${row.invoiceNumber}`}
                        </span>
                      </td>
                      <td className="py-2 px-1.5">
                        <input
                          type="text"
                          value={row.xmlProductCode}
                          onChange={(e) => updateItem(row.localId, { xmlProductCode: e.target.value })}
                          className="w-24 px-2 py-1 border border-slate-300 rounded bg-white text-xs font-mono"
                        />
                      </td>
                      <td className="py-2 px-1.5">
                        <div className="space-y-1">
                          <input
                            type="text"
                            value={row.ean}
                            onChange={(e) => updateItem(row.localId, { ean: e.target.value })}
                            placeholder="7XXXXXXXXXXXX"
                            className={`w-32 px-2 py-1 border rounded bg-white text-xs font-mono ${
                              eanInvalid ? 'border-amber-500 bg-amber-50/50' : 'border-slate-300'
                            }`}
                          />
                          {eanInvalid && linkedProd?.ean && (
                            <button
                              type="button"
                              onClick={() => updateItem(row.localId, { ean: linkedProd.ean })}
                              className="block text-[10px] font-semibold text-blue-700 hover:underline cursor-pointer"
                            >
                              Usar EAN cadastro ({linkedProd.ean})
                            </button>
                          )}
                        </div>
                      </td>
                      <td className="py-2 px-1.5">
                        <input
                          type="text"
                          value={row.xmlDescription}
                          onChange={(e) => updateItem(row.localId, { xmlDescription: e.target.value })}
                          className="w-full px-2 py-1 border border-slate-300 rounded bg-white text-xs"
                        />
                      </td>
                      <td className="py-2 px-1.5">
                        <select
                          value={row.xmlUnit}
                          onChange={(e) => updateItem(row.localId, { xmlUnit: e.target.value })}
                          className="px-1.5 py-1 border border-slate-300 rounded bg-white text-xs font-semibold"
                        >
                          {!unitOptions.includes(row.xmlUnit) && (
                            <option value={row.xmlUnit}>{row.xmlUnit}</option>
                          )}
                          {unitOptions.map((u) => (
                            <option key={u} value={u}>
                              {u}
                            </option>
                          ))}
                        </select>
                      </td>
                      <td className="py-2 px-1.5">
                        <input
                          type="text"
                          value={row.xmlQty}
                          onChange={(e) => updateItem(row.localId, { xmlQty: e.target.value })}
                          className="w-20 px-2 py-1 border border-slate-300 rounded bg-white text-xs font-bold text-right"
                        />
                      </td>
                      <td className="py-2 px-1.5">
                        <input
                          type="date"
                          value={row.expiryDate}
                          onChange={(e) => updateItem(row.localId, { expiryDate: e.target.value })}
                          className="px-1.5 py-1 border border-slate-300 rounded bg-white text-xs"
                        />
                      </td>
                      <td className="py-2 px-1.5">
                        <div className="flex flex-col gap-1">
                          <select
                            value={row.exitType}
                            onChange={(e) => updateItem(row.localId, { exitType: e.target.value })}
                            className="px-1.5 py-1 border border-slate-300 rounded bg-white text-[11px]"
                          >
                            {exitTypes.map((t) => (
                              <option key={t.id} value={t.name}>
                                {t.name}
                              </option>
                            ))}
                            {exitTypes.length === 0 && <option value="Venda">Venda</option>}
                          </select>
                          <select
                            value={row.stockPool}
                            onChange={(e) => updateItem(row.localId, { stockPool: e.target.value as StockPool })}
                            className="px-1.5 py-1 border border-slate-300 rounded bg-white text-[11px]"
                          >
                            <option value="normal">{getStockPoolShortLabel('normal')}</option>
                            <option value="resale">{getStockPoolShortLabel('resale')}</option>
                            <option value="improper">{getStockPoolShortLabel('improper')}</option>
                          </select>
                        </div>
                      </td>
                      <td className="py-2 px-1.5">
                        <input
                          type="text"
                          value={row.positionCode}
                          onChange={(e) => updateItem(row.localId, { positionCode: e.target.value })}
                          placeholder="FEFO"
                          className="w-20 px-2 py-1 border border-slate-300 rounded bg-white text-xs"
                        />
                      </td>
                      <td className="py-2 px-2">
                        {linkedProd ? (
                          <div className="space-y-1">
                            <span className="inline-flex items-center gap-1 text-emerald-700 font-semibold">
                              <CheckCircle2 className="w-3.5 h-3.5 shrink-0" />
                              <span className="truncate max-w-[140px]" title={linkedProd.name}>
                                {linkedProd.name}
                              </span>
                            </span>
                            <div className="text-[10px] text-slate-500">
                              Saldo: {formatQty(linkedProd.currentBalanceUnits ?? 0)} {linkedProd.entryUnit}
                            </div><button type="button" className="text-blue-700 underline text-xs" onClick={()=>{setLinkingRowId(row.localId);setLinkSearch('');}}>Trocar vínculo</button>
                          </div>
                        ) : (
                          <div className="space-y-1.5">
                            <div className="text-[11px] font-extrabold text-red-700 flex items-center gap-1">
                              <AlertTriangle className="w-3.5 h-3.5 shrink-0" />
                              PRODUTO NÃO CADASTRADO!
                            </div>
                            <div className="flex flex-wrap gap-1">
                              <button
                                type="button"
                                onClick={() => openQuickRegister(row)}
                                className="inline-flex items-center gap-1 px-2 py-1 rounded bg-red-600 hover:bg-red-700 text-white text-[11px] font-bold cursor-pointer"
                              >
                                <PackagePlus className="w-3 h-3" />
                                CADASTRAR PRODUTO
                              </button>
                              <button
                                type="button"
                                onClick={() => {
                                  setLinkingRowId(linkingRowId === row.localId ? null : row.localId);
                                  setLinkSearch('');
                                }}
                                className="inline-flex items-center gap-1 px-2 py-1 rounded border border-slate-300 bg-white hover:bg-slate-50 text-slate-700 text-[11px] font-semibold cursor-pointer"
                              >
                                <Link2 className="w-3 h-3" />
                                Vincular
                              </button>
                            </div>

                          </div>
                        )}
                            {linkingRowId === row.localId && (
                              <div className="mt-1 p-2 rounded-lg border border-slate-300 bg-white shadow-md space-y-1.5 min-w-[220px]">
                                <input
                                  type="text"
                                  value={linkSearch}
                                  onChange={(e) => setLinkSearch(e.target.value)}
                                  placeholder="Pesquisar produto cadastrado..."
                                  className="w-full px-2 py-1 border border-slate-300 rounded text-xs"
                                />
                                <div className="max-h-36 overflow-y-auto divide-y divide-slate-100">
                                  {filteredLinkProducts.map((p) => (
                                    <button
                                      key={p.id}
                                      type="button"
                                      onClick={() => {
                                        updateItem(row.localId, { productId: p.id });
                                        setLinkingRowId(null);
                                      }}
                                      className="w-full text-left px-1.5 py-1 hover:bg-blue-50 text-[11px] cursor-pointer"
                                    >
                                      <div className="font-semibold text-slate-800">{p.name}</div>
                                      <div className="text-[10px] text-slate-500">
                                        Cód: {p.exitCode || p.entryCode} · EAN: {p.ean || '-'}
                                      </div>
                                    </button>
                                  ))}
                                </div>
                              </div>
                            )}
                      </td>
                      <td className="py-2 px-2 text-center">
                        <button
                          type="button"
                          onClick={() => removeItem(row.localId)}
                          title="Excluir produto antes da confirmação"
                          className="p-1.5 rounded text-red-600 hover:bg-red-50 cursor-pointer"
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

          {/* Footer Submit */}
          <div className="p-4 bg-slate-50 border-t border-slate-200 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
            <div className="text-xs text-slate-600 space-y-0.5">
              <div>
                <strong>{stagedInvoices.length}</strong> NF(s) · <strong>{stagedItems.length}</strong> produto(s) pronto(s) para separação e conferência.
              </div>
              <div className="text-[11px] text-slate-500">
                Ao criar a conferência, o saldo de estoque NÃO é alterado. A baixa FEFO só ocorre após 100% dos itens serem conferidos.
              </div>
            </div>
            <button
              type="button"
              onClick={handleCreateConference}
              disabled={creating || unregisteredCount > 0 || duplicateConfirmedInvoices.length > 0}
              className="inline-flex items-center justify-center gap-2 px-5 py-2.5 rounded-lg bg-emerald-600 hover:bg-emerald-700 text-white text-sm font-bold shadow-sm transition cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed"
            >
              {creating ? 'Criando Conferência...' : prepareForLoad ? 'Salvar notas para montagem de carga' : 'Criar Conferência e Iniciar Separação'}
              <ArrowRight className="w-4 h-4" />
            </button>
          </div>
        </div>
      )}

      {/* Empty State */}
      {stagedItems.length === 0 && stagedInvoices.length === 0 && (
        <div className="bg-white rounded-xl border border-dashed border-slate-300 p-10 text-center space-y-3">
          <FileCode2 className="w-10 h-10 text-slate-300 mx-auto" />
          <div className="text-sm font-semibold text-slate-700">
            Nenhuma Nota Fiscal carregada ainda
          </div>
          <p className="text-xs text-slate-500 max-w-md mx-auto">
            Clique em <strong>Importar XML(s) de Saída</strong> para carregar uma ou várias NF-e simultaneamente (ex: NF 1001, 1002, 1003), ou inclua produtos manualmente para iniciar a conferência pelo leitor.
          </p>
        </div>
      )}

      {/* Quick Product Register Modal (Reused, zero stock movement) */}
      <QuickProductRegisterModal
        open={Boolean(registerRowId && registerInitial)}
        initialValues={registerInitial}
        products={products}
        categories={categories}
        units={units}
        onClose={() => {
          setRegisterRowId(null);
          setRegisterInitial(null);
        }}
        onCreated={handleProductRegisteredOrLinked}
        onLinkExisting={handleProductRegisteredOrLinked}
      />
    </div>
  );
}
