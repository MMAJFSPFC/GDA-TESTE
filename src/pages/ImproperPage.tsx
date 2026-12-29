import {useProductValues} from '../hooks/useProductValues';
import {VALUE_COLUMNS,reportValueFields} from '../utils/reportValues';
import {ReportValuesPanel} from '../components/ReportValuesPanel';
import React, { useState, useEffect, useCallback, useMemo } from 'react';
import { FileSpreadsheet, FileText, Search, ScanBarcode, X } from 'lucide-react';
import { apiFetch } from '../utils/api';
import { useAuth } from '../context/AuthContext';
import { formatBoxesAndUnits, formatDateBR, formatPalletLabel, formatQty, unitsFromBoxes } from '../utils/formatters';
import { exportToExcel, exportToPDF, type ExportColumn } from '../utils/exportUtils';
import { BarcodeCameraScanner } from '../components/BarcodeCameraScanner';
import { normalizeTextForCompare } from '../utils/productIdentification';
import type { CategoryItem } from '../types/wms';

interface ImproperSummary {
  id: string;
  entryCode: string;
  exitCode: string;
  ean: string;
  name: string;
  category: string;
  entryUnit?: string;
  stockUnit: string;
  qtyPerBox?: number;
  totalEntries: number;
  totalExits: number;
  balance: number;
  totalEntriesUnits?: number;
  totalExitsUnits?: number;
  balanceUnits?: number;
  nearestExpiryDate?: string;
  expiryDates?: string[];
}

interface ImproperHistory {
  id: string;
  direction: 'Entrada' | 'Saída';
  date: string;
  productId: string;
  productName: string;
  category?: string;
  ean?: string;
  code: string;
  originalQty: number;
  unitUsed: string;
  conversionFactor: number;
  convertedQty: number;
  convertedUnits?: number;
  type: string;
  positionCode: string;
  invoiceNumber: string;
  expiryDate: string;
  status: string;
  userName: string;
  notes: string;
}

function matchesEanQuery(ean: string | undefined, q: string): boolean {
  const e = (ean ?? '').trim().toLowerCase();
  if (!e) return false;
  if (e.includes(q)) return true;
  if (/^\d+$/.test(q)) {
    const qNoZero = q.replace(/^0+/, '');
    const eNoZero = e.replace(/\D/g, '').replace(/^0+/, '');
    if (qNoZero && eNoZero && eNoZero.includes(qNoZero)) return true;
  }
  return false;
}

function formatExpiryLabel(expiryDates?: string[], nearestExpiryDate?: string): string {
  if (expiryDates && expiryDates.length > 0) {
    return expiryDates.map((d) => formatDateBR(d)).join(', ');
  }
  if (nearestExpiryDate) {
    return formatDateBR(nearestExpiryDate);
  }
  return '-';
}

export function ImproperPage() {
  const {products:valuedProducts,catalog,loading:valuesLoading}=useProductValues();
  const { notify, dataRevision } = useAuth();
  const [summary, setSummary] = useState<ImproperSummary[]>([]);
  const [history, setHistory] = useState<ImproperHistory[]>([]);
  const [registeredCategories, setRegisteredCategories] = useState<CategoryItem[]>([]);
  const [loading, setLoading] = useState(true);
  const [search, setSearch] = useState('');
  const [categoryFilter, setCategoryFilter] = useState('ALL');
  const [view, setView] = useState<'summary' | 'history'>('summary');
  const [scannerOpen, setScannerOpen] = useState(false);

  const loadData = useCallback(async () => {
    setLoading(true);
    try {
      const [res, cfgRes] = await Promise.all([
        apiFetch<{ summary: ImproperSummary[]; history: ImproperHistory[] }>('/api/improper'),
        apiFetch<{ categories: CategoryItem[] }>('/api/config'),
      ]);
      setSummary(res.summary);
      setHistory(res.history);
      setRegisteredCategories(cfgRes.categories ?? []);
    } catch (err) {
      notify('error', err instanceof Error ? err.message : 'Erro ao carregar estoque de impróprios.');
    } finally {
      setLoading(false);
    }
  }, [notify]);

  useEffect(() => {
    loadData();
  }, [loadData, dataRevision]);

  const categoryOptions = useMemo(() => {
    const map = new Map<string, string>();
    for (const c of registeredCategories) {
      if (c.active === false) continue;
      const label = (c.name ?? '').trim();
      if (!label) continue;
      const key = normalizeTextForCompare(label);
      if (key && !map.has(key)) map.set(key, label);
    }
    for (const s of summary) {
      const label = (s.category ?? '').trim();
      if (!label) continue;
      const key = normalizeTextForCompare(label);
      if (key && !map.has(key)) map.set(key, label);
    }
    for (const h of history) {
      const label = (h.category ?? '').trim();
      if (!label) continue;
      const key = normalizeTextForCompare(label);
      if (key && !map.has(key)) map.set(key, label);
    }
    return Array.from(map.values()).sort((a, b) => a.localeCompare(b, 'pt-BR'));
  }, [registeredCategories, summary, history]);

  const summaryCategoryByProductId = useMemo(() => {
    const map = new Map<string, string>();
    for (const s of summary) {
      if (s.id && s.category) map.set(s.id, s.category);
    }
    return map;
  }, [summary]);

  const filteredSummary = useMemo(() => {
    const q = search.trim().toLowerCase();
    const targetCategory = categoryFilter === 'ALL' ? '' : normalizeTextForCompare(categoryFilter);
    return summary.filter((s) => {
      if (targetCategory && normalizeTextForCompare(s.category) !== targetCategory) {
        return false;
      }
      if (!q) return true;
      return (
        s.name.toLowerCase().includes(q) ||
        s.entryCode.toLowerCase().includes(q) ||
        s.exitCode.toLowerCase().includes(q) ||
        matchesEanQuery(s.ean, q)
      );
    });
  }, [summary, search, categoryFilter]);

  const filteredHistory = useMemo(() => {
    const q = search.trim().toLowerCase();
    const targetCategory = categoryFilter === 'ALL' ? '' : normalizeTextForCompare(categoryFilter);
    return history.filter((h) => {
      if (targetCategory) {
        const itemCategory = h.category || summaryCategoryByProductId.get(h.productId) || '';
        if (normalizeTextForCompare(itemCategory) !== targetCategory) {
          return false;
        }
      }
      if (!q) return true;
      return (
        h.productName.toLowerCase().includes(q) ||
        h.code.toLowerCase().includes(q) ||
        h.invoiceNumber.toLowerCase().includes(q) ||
        h.positionCode.toLowerCase().includes(q) ||
        matchesEanQuery(h.ean, q)
      );
    });
  }, [history, search, categoryFilter, summaryCategoryByProductId]);

  const totalImproperBalance = useMemo(
    () => summary.reduce((sum, s) => sum + s.balance, 0),
    [summary]
  );

  const handleExport = (format: 'xlsx' | 'pdf') => {
    if (view === 'summary') {
      const cols:ExportColumn[] = [
        ...VALUE_COLUMNS,
        { header: 'Código de Caixa', key: 'entryCode' },
        { header: 'Cód. Saída', key: 'exitCode' },
        { header: 'EAN', key: 'ean' },
        { header: 'Produto', key: 'name' },
        { header: 'Vencimento', key: 'expiryLabel' },
        { header: 'Entradas Impr.', key: 'entriesLabel', align: 'right' as const },
        { header: 'Saídas Impr.', key: 'exitsLabel', align: 'right' as const },
        { header: 'Saldo Impróprio', key: 'balanceLabel', align: 'right' as const },
      ];
      const rows = filteredSummary.map((s) => {
        const qpb = s.qtyPerBox ?? 1;
        return {
          ...s,
          ...reportValueFields(catalog.get(s.id),s.balanceUnits??unitsFromBoxes(s.balance,qpb)),
          entriesLabel: formatBoxesAndUnits(
            s.totalEntriesUnits ?? unitsFromBoxes(s.totalEntries, qpb),
            qpb,
            s.stockUnit || 'CX',
            s.entryUnit || 'UN'
          ),
          exitsLabel: formatBoxesAndUnits(
            s.totalExitsUnits ?? unitsFromBoxes(s.totalExits, qpb),
            qpb,
            s.stockUnit || 'CX',
            s.entryUnit || 'UN'
          ),
          balanceLabel: formatBoxesAndUnits(
            s.balanceUnits ?? unitsFromBoxes(s.balance, qpb),
            qpb,
            s.stockUnit || 'CX',
            s.entryUnit || 'UN'
          ),
          expiryLabel: formatExpiryLabel(s.expiryDates, s.nearestExpiryDate),
        };
      });
      if (format === 'xlsx') {
        exportToExcel('relatorio_improprios_saldo.xlsx', 'Impróprios Saldo', cols, rows);
      } else {
        exportToPDF('relatorio_improprios_saldo.pdf', 'Relatório de Produtos Impróprios (Saldo)', 'Estoque segregado do saldo normal com vencimentos', cols, rows);
      }
    } else {
      const cols:ExportColumn[] = [
        ...VALUE_COLUMNS,
        { header: 'Data', key: 'dateBR' },
        { header: 'Operação', key: 'direction' },
        { header: 'EAN', key: 'ean' },
        { header: 'Produto', key: 'productName' },
        { header: 'Qtd. (CX)', key: 'convertedQty', align: 'right' as const },
        { header: 'Vencimento', key: 'expiryBR' },
        { header: 'Número do Palete', key: 'palletLabel' },
        { header: 'Nota Fiscal', key: 'invoiceNumber' },
        { header: 'Responsável', key: 'userName' },
        { header: 'Situação', key: 'status' },
      ];
      const rows = filteredHistory.map((h) => ({
        ...h,
        ...reportValueFields(catalog.get(h.productId),h.convertedUnits??unitsFromBoxes(h.convertedQty,catalog.get(h.productId)?.qtyPerBox??1)),
        ean: h.ean || '-',
        palletLabel: formatPalletLabel(h.positionCode),
        dateBR: formatDateBR(h.date),
        expiryBR: formatDateBR(h.expiryDate),
      }));
      if (format === 'xlsx') {
        exportToExcel('relatorio_improprios_historico.xlsx', 'Impróprios Histórico', cols, rows);
      } else {
        exportToPDF('relatorio_improprios_historico.pdf', 'Histórico de Movimentações Impróprias', 'Entradas e saídas classificadas como Impróprios', cols, rows);
      }
    }
  };

  return (
    <div className="space-y-5">
      <details className="bg-white border rounded-lg p-3"><summary className="cursor-pointer text-sm font-semibold">VALORES DOS PRODUTOS FILTRADOS</summary><ReportValuesPanel products={valuedProducts} scope={view==='summary'?filteredSummary.map(s=>({productId:s.id,quantityUnits:s.balanceUnits??unitsFromBoxes(s.balance,s.qtyPerBox??1)})):filteredHistory.map(h=>({productId:h.productId,quantityUnits:h.convertedUnits??unitsFromBoxes(h.convertedQty,catalog.get(h.productId)?.qtyPerBox??1)}))}/></details>
      <div className="bg-white border border-slate-200 rounded-lg p-4 flex flex-col lg:flex-row lg:items-center justify-between gap-3">
        <div>
          <h1 className="font-display text-lg font-semibold text-slate-900">Controle de Produtos Impróprios</h1>
          <p className="text-xs text-slate-500 mt-0.5">
            Estoque segregado (não somado ao estoque normal) · Saldo atual em impróprios:{' '}
            <strong className="font-mono text-amber-700">{formatQty(totalImproperBalance)} CX</strong>
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <div className="flex items-center gap-1 p-1 bg-slate-100 rounded-md">
            <button
              type="button"
              onClick={() => setView('summary')}
              className={`px-3 py-1.5 text-xs font-medium rounded transition-colors ${
                view === 'summary' ? 'bg-white text-slate-900 shadow-sm' : 'text-slate-600 hover:text-slate-900'
              }`}
            >
              Saldo por Produto
            </button>
            <button
              type="button"
              onClick={() => setView('history')}
              className={`px-3 py-1.5 text-xs font-medium rounded transition-colors ${
                view === 'history' ? 'bg-white text-slate-900 shadow-sm' : 'text-slate-600 hover:text-slate-900'
              }`}
            >
              Histórico Completo
            </button>
          </div>

          <button
            type="button"
            disabled={valuesLoading} onClick={() => handleExport('xlsx')}
            className="px-3 py-1.5 text-xs font-medium text-slate-700 bg-white border border-slate-300 hover:bg-slate-50 rounded-md flex items-center gap-1.5"
          >
            <FileSpreadsheet className="w-3.5 h-3.5 text-emerald-700" />
            <span>Excel</span>
          </button>
          <button
            type="button"
            disabled={valuesLoading} onClick={() => handleExport('pdf')}
            className="px-3 py-1.5 text-xs font-medium text-slate-700 bg-white border border-slate-300 hover:bg-slate-50 rounded-md flex items-center gap-1.5"
          >
            <FileText className="w-3.5 h-3.5 text-red-700" />
            <span>PDF</span>
          </button>
        </div>
      </div>

      <div className="bg-white border border-slate-200 rounded-lg overflow-hidden">
        <div className="p-4 border-b border-slate-200 flex flex-col md:flex-row md:items-center gap-2.5">
          <div className="relative flex-1 md:max-w-md">
            <Search className="w-4 h-4 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2" />
            <input
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder="Filtrar por produto, EAN, código, palete ou NF..."
              className="w-full pl-9 pr-8 py-1.5 text-xs border border-slate-300 rounded-md focus:outline-none focus:ring-2 focus:ring-blue-600"
            />
            {search && (
              <button
                type="button"
                onClick={() => setSearch('')}
                title="Limpar filtro"
                className="absolute right-2 top-1/2 -translate-y-1/2 text-slate-400 hover:text-slate-700"
              >
                <X className="w-3.5 h-3.5" />
              </button>
            )}
          </div>

          <div className="flex flex-col sm:flex-row sm:items-center gap-2 w-full md:w-auto">
            <div className="flex items-center gap-2 w-full sm:w-auto">
              <label
                htmlFor="improper-category-filter"
                className="text-xs font-medium text-slate-600 whitespace-nowrap shrink-0"
              >
                Filtrar por Categoria
              </label>
              <select
                id="improper-category-filter"
                aria-label="Filtrar por Categoria"
                value={categoryFilter}
                onChange={(e) => setCategoryFilter(e.target.value)}
                className="flex-1 sm:w-52 px-2.5 py-1.5 text-xs border border-slate-300 rounded-md bg-white text-slate-800 focus:outline-none focus:ring-2 focus:ring-blue-600"
              >
                <option value="ALL">Todas as Categorias</option>
                {categoryOptions.map((cat) => (
                  <option key={cat} value={cat}>
                    {cat}
                  </option>
                ))}
              </select>
            </div>

            <button
              type="button"
              onClick={() => setScannerOpen(true)}
              title="Ler código de barras EAN pela câmera"
              className="px-3 py-1.5 text-xs font-semibold text-blue-700 bg-blue-50 hover:bg-blue-100 border border-blue-200 rounded-md flex items-center justify-center gap-1.5 shrink-0 whitespace-nowrap"
            >
              <ScanBarcode className="w-4 h-4" />
              <span>Ler EAN</span>
            </button>
          </div>
        </div>

        {view === 'summary' ? (
          <div className="overflow-x-auto">
            <table className="w-full text-xs">
              <thead className="bg-slate-50 border-b border-slate-200 text-slate-600">
                <tr>
                  <th className="py-2.5 px-3 text-left font-semibold">Código de Caixa</th>
                  <th className="py-2.5 px-3 text-left font-semibold">Cód. Saí.</th>
                  <th className="py-2.5 px-3 text-left font-semibold">EAN</th>
                  <th className="py-2.5 px-3 text-left font-semibold">Produto</th>
                  <th className="py-2.5 px-3 text-left font-semibold">Categoria</th>
                  <th className="py-2.5 px-3 text-left font-semibold">Vencimento</th>
                  <th className="py-2.5 px-3 text-right font-semibold">Entradas Impr.</th>
                  <th className="py-2.5 px-3 text-right font-semibold">Saídas Impr.</th>
                  <th className="py-2.5 px-3 text-right font-semibold">Saldo Impróprio</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100">
                {loading ? (
                  <tr>
                    <td colSpan={9} className="py-8 text-center text-slate-400">
                      Carregando...
                    </td>
                  </tr>
                ) : filteredSummary.length === 0 ? (
                  <tr>
                    <td colSpan={9} className="py-10 text-center text-slate-400">
                      {search.trim() || categoryFilter !== 'ALL'
                        ? 'Nenhum produto impróprio encontrado para o filtro informado.'
                        : 'Nenhuma movimentação classificada como Impróprios foi registrada ainda.'}
                    </td>
                  </tr>
                ) : (
                  filteredSummary.map((s) => {
                    const qpb = s.qtyPerBox ?? 1;
                    return (
                      <tr key={s.id} className="hover:bg-slate-50">
                        <td className="py-2.5 px-3 font-mono">{s.entryCode || '-'}</td>
                        <td className="py-2.5 px-3 font-mono">{s.exitCode || '-'}</td>
                        <td className="py-2.5 px-3 font-mono text-slate-500">{s.ean || '-'}</td>
                        <td className="py-2.5 px-3 font-medium text-slate-900">{s.name}</td>
                        <td className="py-2.5 px-3 text-slate-600">{s.category}</td>
                        <td
                          className="py-2.5 px-3 font-mono tabular-nums text-slate-700 whitespace-nowrap"
                          title={formatExpiryLabel(s.expiryDates, s.nearestExpiryDate)}
                        >
                          {s.expiryDates && s.expiryDates.length > 1
                            ? `${formatDateBR(s.expiryDates[0])} (+${s.expiryDates.length - 1})`
                            : formatExpiryLabel(s.expiryDates, s.nearestExpiryDate)}
                        </td>
                        <td className="py-2.5 px-3 text-right font-mono tabular-nums text-emerald-700 whitespace-nowrap">
                          {formatBoxesAndUnits(
                            s.totalEntriesUnits ?? unitsFromBoxes(s.totalEntries, qpb),
                            qpb,
                            s.stockUnit || 'CX',
                            s.entryUnit || 'UN'
                          )}
                        </td>
                        <td className="py-2.5 px-3 text-right font-mono tabular-nums text-slate-700 whitespace-nowrap">
                          {formatBoxesAndUnits(
                            s.totalExitsUnits ?? unitsFromBoxes(s.totalExits, qpb),
                            qpb,
                            s.stockUnit || 'CX',
                            s.entryUnit || 'UN'
                          )}
                        </td>
                        <td className="py-2.5 px-3 text-right font-mono font-semibold tabular-nums text-amber-700 whitespace-nowrap">
                          {formatBoxesAndUnits(
                            s.balanceUnits ?? unitsFromBoxes(s.balance, qpb),
                            qpb,
                            s.stockUnit || 'CX',
                            s.entryUnit || 'UN'
                          )}
                        </td>
                      </tr>
                    );
                  })
                )}
              </tbody>
            </table>
          </div>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-xs">
              <thead className="bg-slate-50 border-b border-slate-200 text-slate-600">
                <tr>
                  <th className="py-2.5 px-3 text-left font-semibold">Data</th>
                  <th className="py-2.5 px-3 text-left font-semibold">Operação</th>
                  <th className="py-2.5 px-3 text-left font-semibold">EAN</th>
                  <th className="py-2.5 px-3 text-left font-semibold">Produto</th>
                  <th className="py-2.5 px-3 text-right font-semibold">Qtd. Orig.</th>
                  <th className="py-2.5 px-3 text-right font-semibold">Conv. (CX)</th>
                  <th className="py-2.5 px-3 text-left font-semibold">Vencimento</th>
                  <th className="py-2.5 px-3 text-left font-semibold">Nº Palete</th>
                  <th className="py-2.5 px-3 text-left font-semibold">NF</th>
                  <th className="py-2.5 px-3 text-left font-semibold">Responsável</th>
                  <th className="py-2.5 px-3 text-left font-semibold">Situação</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100">
                {filteredHistory.length === 0 ? (
                  <tr>
                    <td colSpan={11} className="py-10 text-center text-slate-400">
                      {search.trim() || categoryFilter !== 'ALL'
                        ? 'Nenhuma movimentação imprópria encontrada para o filtro informado.'
                        : 'Sem histórico de movimentações impróprias.'}
                    </td>
                  </tr>
                ) : (
                  filteredHistory.map((h) => (
                    <tr key={`${h.direction}_${h.id}`} className={h.status === 'Estornada' ? 'opacity-50 line-through' : 'hover:bg-slate-50'}>
                      <td className="py-2.5 px-3 font-mono tabular-nums">{formatDateBR(h.date)}</td>
                      <td className="py-2.5 px-3 font-medium text-amber-700">{h.direction}</td>
                      <td className="py-2.5 px-3 font-mono text-slate-500">{h.ean || '-'}</td>
                      <td className="py-2.5 px-3 font-medium text-slate-900">{h.productName}</td>
                      <td className="py-2.5 px-3 text-right font-mono tabular-nums">
                        {formatQty(h.originalQty)} {h.unitUsed}
                      </td>
                      <td className="py-2.5 px-3 text-right font-mono font-semibold tabular-nums">
                        {formatQty(h.convertedQty)} CX
                      </td>
                      <td className="py-2.5 px-3 font-mono tabular-nums">{formatDateBR(h.expiryDate)}</td>
                      <td className="py-2.5 px-3 font-mono">{formatPalletLabel(h.positionCode)}</td>
                      <td className="py-2.5 px-3 font-mono">{h.invoiceNumber || '-'}</td>
                      <td className="py-2.5 px-3 text-slate-600">{h.userName || '-'}</td>
                      <td className="py-2.5 px-3">{h.status}</td>
                    </tr>
                  ))
                )}
              </tbody>
            </table>
          </div>
        )}
      </div>

      <BarcodeCameraScanner
        open={scannerOpen}
        onClose={() => setScannerOpen(false)}
        pauseOnDetect={false}
        onDetected={(code) => {
          const clean = code.trim();
          setSearch(clean);
          setScannerOpen(false);
          notify('success', `Filtro aplicado para o código EAN ${clean}.`);
        }}
        title="Buscar Produto Impróprio por EAN"
      />
    </div>
  );
}
