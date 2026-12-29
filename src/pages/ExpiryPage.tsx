import {useProductValues} from '../hooks/useProductValues';
import {VALUE_COLUMNS,reportValueFields} from '../utils/reportValues';
import {ReportValuesPanel} from '../components/ReportValuesPanel';
import React, { useState, useEffect, useCallback, useMemo } from 'react';
import { Search, FileSpreadsheet, FileText } from 'lucide-react';
import { apiFetch } from '../utils/api';
import { useAuth } from '../context/AuthContext';
import { formatBoxesAndUnits, formatDateBR, formatPalletLabel, unitsFromBoxes } from '../utils/formatters';
import { exportToExcel, exportToPDF, type ExportColumn } from '../utils/exportUtils';
import { getStockPoolShortLabel } from '../utils/productIdentification';
import type { StockLot, StockPool } from '../types/wms';

type BucketFilter = 'all' | 'expired' | 'alert1' | 'alert2' | 'alert3';

export function ExpiryPage() {
  const {products:valuedProducts,catalog,loading:valuesLoading}=useProductValues();
  const { notify, dataRevision } = useAuth();
  const [lots, setLots] = useState<StockLot[]>([]);
  const [thresholds, setThresholds] = useState({ alert1: 30, alert2: 60, alert3: 90 });
  const [loading, setLoading] = useState(true);
  const [bucket, setBucket] = useState<BucketFilter>('all');
  const [poolFilter, setPoolFilter] = useState<'Todos' | StockPool>('Todos');
  const [search, setSearch] = useState('');

  const loadLots = useCallback(async () => {
    setLoading(true);
    try {
      const res = await apiFetch<{
        lots: StockLot[];
        thresholds: { alert1: number; alert2: number; alert3: number };
      }>('/api/lots/expiry');
      setLots(res.lots);
      setThresholds(res.thresholds);
    } catch (err) {
      notify('error', err instanceof Error ? err.message : 'Erro ao carregar lotes.');
    } finally {
      setLoading(false);
    }
  }, [notify]);

  useEffect(() => {
    loadLots();
  }, [loadLots, dataRevision]);

  const counts = useMemo(() => {
    let expired = 0;
    let a1 = 0;
    let a2 = 0;
    let a3 = 0;
    for (const l of lots) {
      const d = l.daysUntilExpiry;
      if (d === null || d === undefined) continue;
      if (d < 0) expired += 1;
      else if (d <= thresholds.alert1) a1 += 1;
      else if (d <= thresholds.alert2) a2 += 1;
      else if (d <= thresholds.alert3) a3 += 1;
    }
    return { total: lots.length, expired, a1, a2, a3 };
  }, [lots, thresholds]);

  const filtered = useMemo(() => {
    const q = search.trim().toLowerCase();
    return lots.filter((l) => {
      const d = l.daysUntilExpiry;
      if (bucket === 'expired' && !(d !== null && d !== undefined && d < 0)) return false;
      if (bucket === 'alert1' && !(d !== null && d !== undefined && d >= 0 && d <= thresholds.alert1)) return false;
      if (bucket === 'alert2' && !(d !== null && d !== undefined && d >= 0 && d <= thresholds.alert2)) return false;
      if (bucket === 'alert3' && !(d !== null && d !== undefined && d >= 0 && d <= thresholds.alert3)) return false;
      if (poolFilter !== 'Todos' && l.stockPool !== poolFilter) return false;

      if (!q) return true;
      return (
        (l.productName || '').toLowerCase().includes(q) ||
        (l.entryCode || '').toLowerCase().includes(q) ||
        (l.lotNumber || '').toLowerCase().includes(q) ||
        (l.entryType || '').toLowerCase().includes(q) ||
        l.positionCode.toLowerCase().includes(q) ||
        l.invoiceNumber.toLowerCase().includes(q)
      );
    });
  }, [lots, bucket, poolFilter, search, thresholds]);

  const handleExport = (format: 'xlsx' | 'pdf') => {
    const cols:ExportColumn[] = [
      ...VALUE_COLUMNS,
      { header: 'Produto', key: 'productName' },
      { header: 'Código de Caixa', key: 'entryCode' },
      { header: 'Número do Palete', key: 'palletLabel' },
      { header: 'Estoque', key: 'poolLabel' },
      { header: 'Origem', key: 'entryTypeLabel' },
      { header: 'Vencimento', key: 'expiryBR' },
      { header: 'Dias Restantes', key: 'daysLabel', align: 'right' as const },
      { header: 'Nota Fiscal', key: 'invoiceNumber' },
      { header: 'Saldo Lote', key: 'balanceLabel', align: 'right' as const },
    ];
    const rows = filtered.map((l) => {
      const qpb = l.qtyPerBox ?? 1;
      const units = l.remainingQtyUnits ?? unitsFromBoxes(l.remainingQtyBoxes, qpb);
      return {
        ...l,
        ...reportValueFields(catalog.get(l.productId),units),
        palletLabel: formatPalletLabel(l.positionCode),
        poolLabel: getStockPoolShortLabel(l.stockPool),
        entryTypeLabel: l.entryType || '-',
        expiryBR: formatDateBR(l.expiryDate),
        balanceLabel: formatBoxesAndUnits(units, qpb, l.stockUnit || 'CX', l.entryUnit || 'UN'),
        daysLabel:
          l.daysUntilExpiry === null || l.daysUntilExpiry === undefined
            ? 'Sem validade'
            : l.daysUntilExpiry < 0
            ? `Vencido (${Math.abs(l.daysUntilExpiry)}d)`
            : `${l.daysUntilExpiry} dias`,
      };
    });

    if (format === 'xlsx') {
      exportToExcel('controle_vencimentos_lotes.xlsx', 'Vencimentos', cols, rows);
    } else {
      exportToPDF(
        'controle_vencimentos_lotes.pdf',
        'Controle de Vencimentos por Lote',
        `Prazos configurados: ${thresholds.alert1} / ${thresholds.alert2} / ${thresholds.alert3} dias`,
        cols,
        rows
      );
    }
  };

  return (
    <div className="space-y-5">
      <details className="bg-white border rounded-lg p-3"><summary className="cursor-pointer text-sm font-semibold">VALORES DOS PRODUTOS FILTRADOS</summary><ReportValuesPanel products={valuedProducts} scope={filtered.map(l=>({productId:l.productId,quantityUnits:l.remainingQtyUnits??unitsFromBoxes(l.remainingQtyBoxes,l.qtyPerBox??1)}))}/></details>
      {/* Header */}
      <div className="bg-white border border-slate-200 rounded-lg p-4 flex flex-col lg:flex-row lg:items-center justify-between gap-3">
        <div>
          <h1 className="font-display text-lg font-semibold text-slate-900">Controle de Vencimentos por Lote</h1>
          <p className="text-xs text-slate-500 mt-0.5">
            Rastreabilidade individual por lote, nota fiscal e número do palete · Prazos de alerta:{' '}
            <span className="font-mono text-slate-700">
              {thresholds.alert1} / {thresholds.alert2} / {thresholds.alert3} dias
            </span>
          </p>
        </div>

        <div className="flex items-center gap-2">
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

      {/* Filter Buckets */}
      <div className="grid grid-cols-2 lg:grid-cols-5 gap-3">
        <button
          type="button"
          onClick={() => setBucket('all')}
          className={`p-3.5 rounded-lg border text-left transition-colors ${
            bucket === 'all' ? 'bg-blue-50 border-blue-600' : 'bg-white border-slate-200 hover:border-slate-300'
          }`}
        >
          <p className="text-xs text-slate-500">Todos os Lotes Ativos</p>
          <p className="font-mono text-xl font-semibold text-slate-900 mt-1 tabular-nums">{counts.total}</p>
        </button>

        <button
          type="button"
          onClick={() => setBucket('expired')}
          className={`p-3.5 rounded-lg border text-left transition-colors ${
            bucket === 'expired' ? 'bg-red-50 border-red-600' : 'bg-white border-slate-200 hover:border-slate-300'
          }`}
        >
          <p className="text-xs text-red-700 font-medium">Produtos Vencidos</p>
          <p className="font-mono text-xl font-semibold text-red-700 mt-1 tabular-nums">{counts.expired}</p>
        </button>

        <button
          type="button"
          onClick={() => setBucket('alert1')}
          className={`p-3.5 rounded-lg border text-left transition-colors ${
            bucket === 'alert1' ? 'bg-amber-50 border-amber-600' : 'bg-white border-slate-200 hover:border-slate-300'
          }`}
        >
          <p className="text-xs text-amber-700 font-medium">Vencem em até {thresholds.alert1} dias</p>
          <p className="font-mono text-xl font-semibold text-amber-700 mt-1 tabular-nums">{counts.a1}</p>
        </button>

        <button
          type="button"
          onClick={() => setBucket('alert2')}
          className={`p-3.5 rounded-lg border text-left transition-colors ${
            bucket === 'alert2' ? 'bg-amber-50 border-amber-500' : 'bg-white border-slate-200 hover:border-slate-300'
          }`}
        >
          <p className="text-xs text-slate-600 font-medium">Vencem em até {thresholds.alert2} dias</p>
          <p className="font-mono text-xl font-semibold text-slate-900 mt-1 tabular-nums">{counts.a1 + counts.a2}</p>
        </button>

        <button
          type="button"
          onClick={() => setBucket('alert3')}
          className={`p-3.5 rounded-lg border text-left transition-colors ${
            bucket === 'alert3' ? 'bg-blue-50 border-blue-500' : 'bg-white border-slate-200 hover:border-slate-300'
          }`}
        >
          <p className="text-xs text-slate-600 font-medium">Vencem em até {thresholds.alert3} dias</p>
          <p className="font-mono text-xl font-semibold text-slate-900 mt-1 tabular-nums">
            {counts.a1 + counts.a2 + counts.a3}
          </p>
        </button>
      </div>

      {/* Lots Table */}
      <div className="bg-white border border-slate-200 rounded-lg overflow-hidden">
        <div className="p-4 border-b border-slate-200 flex flex-wrap items-center gap-3">
          <div className="relative flex-1 min-w-[220px] max-w-sm">
            <Search className="w-4 h-4 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2" />
            <input
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder="Buscar por produto, código, palete ou NF..."
              className="w-full pl-9 pr-3 py-1.5 text-xs border border-slate-300 rounded-md"
            />
          </div>
          <select
            value={poolFilter}
            onChange={(e) => setPoolFilter(e.target.value as 'Todos' | StockPool)}
            className="px-2.5 py-1.5 text-xs border border-slate-300 rounded-md bg-white"
          >
            <option value="Todos">Estoque: Todos</option>
            <option value="normal">Somente Normal</option>
            <option value="resale">Somente Estoque GDA</option>
            <option value="improper">Somente Impróprios</option>
          </select>
        </div>

        <div className="overflow-x-auto">
          <table className="w-full text-xs">
            <thead className="bg-slate-50 border-b border-slate-200 text-slate-600">
              <tr>
                <th className="py-2.5 px-3 text-left font-semibold">Vencimento</th>
                <th className="py-2.5 px-3 text-left font-semibold">Prazo / Alerta</th>
                <th className="py-2.5 px-3 text-left font-semibold">Código de Caixa</th>
                <th className="py-2.5 px-3 text-left font-semibold">Produto</th>
                <th className="py-2.5 px-3 text-left font-semibold">Nº Palete</th>
                <th className="py-2.5 px-3 text-left font-semibold">Estoque</th>
                <th className="py-2.5 px-3 text-left font-semibold">Origem</th>
                <th className="py-2.5 px-3 text-left font-semibold">Nota Fiscal</th>
                <th className="py-2.5 px-3 text-right font-semibold">Saldo Lote</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100">
              {loading ? (
                <tr>
                  <td colSpan={9} className="py-8 text-center text-slate-400">
                    Carregando lotes...
                  </td>
                </tr>
              ) : filtered.length === 0 ? (
                <tr>
                  <td colSpan={9} className="py-10 text-center text-slate-400">
                    Nenhum lote encontrado para este filtro.
                  </td>
                </tr>
              ) : (
                filtered.map((lot) => {
                  const d = lot.daysUntilExpiry;
                  let statusText = 'Prazo normal';
                  let statusClass = 'text-emerald-700';

                  if (d === null || d === undefined) {
                    statusText = 'Sem data informada';
                    statusClass = 'text-slate-400';
                  } else if (d < 0) {
                    statusText = `Vencido há ${Math.abs(d)} dia(s)`;
                    statusClass = 'text-red-700 font-semibold';
                  } else if (d <= thresholds.alert1) {
                    statusText = `Crítico: vence em ${d} dia(s)`;
                    statusClass = 'text-amber-700 font-semibold';
                  } else if (d <= thresholds.alert2) {
                    statusText = `Atenção: ${d} dia(s)`;
                    statusClass = 'text-amber-600 font-medium';
                  } else if (d <= thresholds.alert3) {
                    statusText = `${d} dia(s)`;
                    statusClass = 'text-blue-700';
                  } else {
                    statusText = `${d} dia(s)`;
                  }

                  return (
                    <tr key={lot.id} className="hover:bg-slate-50">
                      <td className="py-2.5 px-3 font-mono tabular-nums font-semibold text-slate-900">
                        {formatDateBR(lot.expiryDate)}
                      </td>
                      <td className={`py-2.5 px-3 ${statusClass}`}>{statusText}</td>
                      <td className="py-2.5 px-3 font-mono">{lot.entryCode}</td>
                      <td className="py-2.5 px-3 font-medium text-slate-900">
                        <div>{lot.productName}</div>
                        {lot.lotNumber && (
                          <div className="text-[11px] font-mono text-slate-500">Lote: {lot.lotNumber}</div>
                        )}
                      </td>
                      <td className="py-2.5 px-3 font-mono font-semibold text-blue-700">{formatPalletLabel(lot.positionCode)}</td>
                      <td className="py-2.5 px-3">
                        <span
                          className={
                            lot.stockPool === 'improper'
                              ? 'text-amber-700 font-medium'
                              : lot.stockPool === 'resale'
                              ? 'text-indigo-700 font-medium'
                              : 'text-slate-700'
                          }
                        >
                          {getStockPoolShortLabel(lot.stockPool)}
                        </span>
                      </td>
                      <td className="py-2.5 px-3 text-slate-600">{lot.entryType || '-'}</td>
                      <td className="py-2.5 px-3 font-mono">{lot.invoiceNumber || '-'}</td>
                      <td className="py-2.5 px-3 text-right font-mono font-semibold tabular-nums whitespace-nowrap">
                        {formatBoxesAndUnits(
                          lot.remainingQtyUnits ?? unitsFromBoxes(lot.remainingQtyBoxes, lot.qtyPerBox ?? 1),
                          lot.qtyPerBox ?? 1,
                          lot.stockUnit || 'CX',
                          lot.entryUnit || 'UN'
                        )}
                      </td>
                    </tr>
                  );
                })
              )}
            </tbody>
          </table>
        </div>
      </div>
    </div>
  );
}
