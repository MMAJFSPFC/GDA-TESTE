import React, { useEffect, useMemo, useState } from 'react';
import {
  Boxes,
  CalendarClock,
  Filter,
  Layers,
  Package,
  RefreshCw,
  Search,
  X,
} from 'lucide-react';
import { apiFetch } from '../utils/api';
import { useAuth } from '../context/AuthContext';
import type { PalletMapCard, PalletMapItem, PalletsMapResponse, StockPool } from '../types/wms';
import {
  formatBoxesAndUnits,
  formatDateBR,
  formatPalletLabel,
  formatQty,
  normalizePositionCode,
} from '../utils/formatters';

interface WarehouseMapPageProps {
  initialPositionCode?: string;
  onClearContext?: () => void;
}

function getPoolMeta(pool: StockPool): {
  label: string;
  shortLabel: string;
  textClass: string;
  bgClass: string;
  borderClass: string;
  dotClass: string;
} {
  if (pool === 'resale') {
    return {
      label: 'Estoque GDA',
      shortLabel: 'Estoque GDA',
      textClass: 'text-indigo-700',
      bgClass: 'bg-indigo-50',
      borderClass: 'border-indigo-200',
      dotClass: 'bg-indigo-600',
    };
  }
  if (pool === 'improper') {
    return {
      label: 'Estoque de Impróprios',
      shortLabel: 'Impróprios',
      textClass: 'text-red-700',
      bgClass: 'bg-red-50',
      borderClass: 'border-red-200',
      dotClass: 'bg-red-600',
    };
  }
  return {
    label: 'Estoque Normal',
    shortLabel: 'Normal',
    textClass: 'text-emerald-700',
    bgClass: 'bg-emerald-50',
    borderClass: 'border-emerald-200',
    dotClass: 'bg-emerald-600',
  };
}

function getExpirySeverity(expiryDate: string): 'expired' | 'soon' | 'ok' | 'none' {
  if (!expiryDate) return 'none';
  const todayStr = new Date().toISOString().slice(0, 10);
  const todayMs = new Date(`${todayStr}T00:00:00Z`).getTime();
  const expMs = new Date(`${expiryDate}T00:00:00Z`).getTime();
  if (Number.isNaN(expMs)) return 'none';
  const diffDays = Math.ceil((expMs - todayMs) / (1000 * 60 * 60 * 24));
  if (diffDays < 0) return 'expired';
  if (diffDays <= 30) return 'soon';
  return 'ok';
}

interface FilteredPalletView {
  pallet: PalletMapCard;
  matchingItems: PalletMapItem[];
  filteredBoxes: number;
  filteredUnits: number;
  filteredProductCount: number;
  filteredPools: StockPool[];
}

export function WarehouseMapPage({ initialPositionCode, onClearContext }: WarehouseMapPageProps) {
  const { notify } = useAuth();
  const [data, setData] = useState<PalletsMapResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);

  // Filters
  const [searchTerm, setSearchTerm] = useState('');
  const [categoryFilter, setCategoryFilter] = useState('');
  const [poolFilter, setPoolFilter] = useState<'all' | StockPool>('all');

  // Detail modal
  const [selectedPalletNumber, setSelectedPalletNumber] = useState<string | null>(null);
  const [modalPoolFilter, setModalPoolFilter] = useState<'all' | StockPool>('all');

  const loadMap = async (silent = false) => {
    if (silent) setRefreshing(true);
    else setLoading(true);
    try {
      const res = await apiFetch<PalletsMapResponse>('/api/pallets-map');
      setData(res);
    } catch (err) {
      notify('error', err instanceof Error ? err.message : 'Erro ao carregar mapa de paletes.');
    } finally {
      setLoading(false);
      setRefreshing(false);
    }
  };

  useEffect(() => {
    loadMap();
  }, []);

  useEffect(() => {
    if (!initialPositionCode || !data) return;
    const norm = normalizePositionCode(initialPositionCode);
    const exists = data.pallets.find((p) => p.palletNumber === norm);
    if (exists) {
      setSelectedPalletNumber(exists.palletNumber);
      setModalPoolFilter('all');
    } else if (norm) {
      setSearchTerm(norm);
    }
    onClearContext?.();
  }, [initialPositionCode, data, onClearContext]);

  const hasActiveFilters = Boolean(searchTerm.trim() || categoryFilter || poolFilter !== 'all');

  const filteredPallets: FilteredPalletView[] = useMemo(() => {
    if (!data) return [];
    const q = searchTerm.trim().toLowerCase();
    const qNorm = normalizePositionCode(searchTerm);

    const results: FilteredPalletView[] = [];
    for (const pallet of data.pallets) {
      const palletNumberMatches = Boolean(
        q &&
          (pallet.palletNumber.toLowerCase().includes(q) ||
            pallet.displayLabel.toLowerCase().includes(q) ||
            (qNorm && pallet.palletNumber === qNorm))
      );

      const matchingItems = pallet.items.filter((item) => {
        if (poolFilter !== 'all' && item.stockPool !== poolFilter) return false;
        if (categoryFilter && item.category.toUpperCase() !== categoryFilter.toUpperCase()) return false;
        if (q && !palletNumberMatches) {
          const hay = `${item.productName} ${item.entryCode} ${item.exitCode} ${item.ean} ${item.lotNumber} ${item.invoiceNumber} ${item.category}`.toLowerCase();
          if (!hay.includes(q)) return false;
        }
        return true;
      });

      if (matchingItems.length === 0) continue;

      const prodSet = new Set(matchingItems.map((i) => i.productId));
      const poolSet = new Set(matchingItems.map((i) => i.stockPool));
      const poolOrder: StockPool[] = ['normal', 'resale', 'improper'];

      results.push({
        pallet,
        matchingItems,
        filteredBoxes: Math.round(matchingItems.reduce((s, i) => s + i.remainingQtyBoxes, 0) * 10000) / 10000,
        filteredUnits: Math.round(matchingItems.reduce((s, i) => s + i.remainingQtyUnits, 0) * 10000) / 10000,
        filteredProductCount: prodSet.size,
        filteredPools: poolOrder.filter((p) => poolSet.has(p)),
      });
    }

    return results;
  }, [data, searchTerm, categoryFilter, poolFilter]);

  const selectedPallet = useMemo(() => {
    if (!selectedPalletNumber || !data) return null;
    return data.pallets.find((p) => p.palletNumber === selectedPalletNumber) ?? null;
  }, [selectedPalletNumber, data]);

  const modalItems = useMemo(() => {
    if (!selectedPallet) return [];
    return selectedPallet.items.filter((item) => {
      if (modalPoolFilter !== 'all' && item.stockPool !== modalPoolFilter) return false;
      if (categoryFilter && item.category.toUpperCase() !== categoryFilter.toUpperCase()) return false;
      return true;
    });
  }, [selectedPallet, modalPoolFilter, categoryFilter]);

  const handleOpenPallet = (palletNumber: string) => {
    setSelectedPalletNumber(palletNumber);
    setModalPoolFilter(poolFilter);
  };

  const clearFilters = () => {
    setSearchTerm('');
    setCategoryFilter('');
    setPoolFilter('all');
  };

  if (loading && !data) {
    return (
      <div className="py-20 text-center text-sm text-slate-500">
        Carregando mapa dinâmico de paletes...
      </div>
    );
  }

  const summary = data?.summary;

  return (
    <div className="space-y-6">
      {/* Header */}
      <div className="flex flex-col sm:flex-row sm:items-end justify-between gap-3">
        <div>
          <h1 className="font-display text-xl font-bold text-slate-900">Mapa de Paletes</h1>
          <p className="text-xs text-slate-500 mt-0.5">
            Visualização dinâmica em tempo real exibindo exclusivamente paletes com saldo disponível em estoque.
          </p>
        </div>
        <button
          type="button"
          onClick={() => loadMap(true)}
          disabled={refreshing}
          className="inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-semibold text-slate-700 bg-white border border-slate-300 rounded-md hover:bg-slate-50 disabled:opacity-60 self-start sm:self-auto"
        >
          <RefreshCw className={`w-3.5 h-3.5 ${refreshing ? 'animate-spin' : ''}`} />
          <span>{refreshing ? 'Atualizando...' : 'Atualizar Mapa'}</span>
        </button>
      </div>

      {/* KPI Strip */}
      <div className="grid grid-cols-2 lg:grid-cols-4 gap-4">
        <div className="bg-white border border-slate-200 rounded-lg p-4">
          <div className="flex items-center justify-between">
            <span className="text-xs font-medium text-slate-500">Paletes Ativos</span>
            <Layers className="w-4 h-4 text-blue-600" />
          </div>
          <p className="mt-2 font-display text-2xl font-bold text-slate-900 tabular-nums">
            {summary?.activePalletsCount ?? 0}
          </p>
          <p className="mt-0.5 text-[11px] text-slate-500">
            Somente paletes com saldo &gt; 0
          </p>
        </div>

        <div className="bg-white border border-slate-200 rounded-lg p-4">
          <div className="flex items-center justify-between">
            <span className="text-xs font-medium text-slate-500">Lotes Alocados</span>
            <Package className="w-4 h-4 text-slate-500" />
          </div>
          <p className="mt-2 font-display text-2xl font-bold text-slate-900 tabular-nums">
            {summary?.totalActiveLots ?? 0}
          </p>
          <p className="mt-0.5 text-[11px] text-slate-500">
            Separados por produto e validade
          </p>
        </div>

        <div className="bg-white border border-slate-200 rounded-lg p-4">
          <div className="flex items-center justify-between">
            <span className="text-xs font-medium text-slate-500">Volume nos Paletes</span>
            <Boxes className="w-4 h-4 text-emerald-600" />
          </div>
          <p className="mt-2 font-display text-2xl font-bold text-slate-900 tabular-nums">
            {formatQty(summary?.totalBoxes ?? 0)} <span className="text-sm font-semibold text-slate-500">CX</span>
          </p>
          <p className="mt-0.5 text-[11px] text-slate-500 tabular-nums">
            {formatQty(summary?.totalUnits ?? 0)} UN totais alocadas
          </p>
        </div>

        <div className="bg-white border border-slate-200 rounded-lg p-4">
          <div className="flex items-center justify-between">
            <span className="text-xs font-medium text-slate-500">Distribuição por Estoque</span>
            <Filter className="w-4 h-4 text-slate-400" />
          </div>
          <div className="mt-2 space-y-1 text-xs tabular-nums">
            <div className="flex items-center justify-between">
              <span className="text-emerald-700 font-medium">Normal</span>
              <span className="font-semibold text-slate-800">{formatQty(summary?.normalBoxes ?? 0)} CX</span>
            </div>
            <div className="flex items-center justify-between">
              <span className="text-indigo-700 font-medium">Estoque GDA</span>
              <span className="font-semibold text-slate-800">{formatQty(summary?.resaleBoxes ?? 0)} CX</span>
            </div>
            <div className="flex items-center justify-between">
              <span className="text-red-700 font-medium">Impróprios</span>
              <span className="font-semibold text-slate-800">{formatQty(summary?.improperBoxes ?? 0)} CX</span>
            </div>
          </div>
        </div>
      </div>

      {/* Filter Bar */}
      <div className="bg-white border border-slate-200 rounded-lg p-4 space-y-3">
        <div className="grid grid-cols-1 md:grid-cols-12 gap-3">
          <div className="md:col-span-5 relative">
            <Search className="w-4 h-4 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none" />
            <input
              type="text"
              value={searchTerm}
              onChange={(e) => setSearchTerm(e.target.value)}
              placeholder="Buscar por número do palete, código ou descrição do produto..."
              className="w-full pl-9 pr-8 py-2 text-sm border border-slate-300 rounded-md focus:outline-none focus:ring-2 focus:ring-blue-600 focus:border-blue-600"
            />
            {searchTerm && (
              <button
                type="button"
                onClick={() => setSearchTerm('')}
                className="absolute right-2.5 top-1/2 -translate-y-1/2 text-slate-400 hover:text-slate-700"
                aria-label="Limpar pesquisa"
              >
                <X className="w-3.5 h-3.5" />
              </button>
            )}
          </div>

          <div className="md:col-span-3">
            <select
              value={categoryFilter}
              onChange={(e) => setCategoryFilter(e.target.value)}
              aria-label="Filtrar por Categoria"
              className="w-full px-3 py-2 text-sm border border-slate-300 rounded-md bg-white focus:outline-none focus:ring-2 focus:ring-blue-600"
            >
              <option value="">Todas as Categorias</option>
              {(data?.categories ?? []).map((cat) => (
                <option key={cat} value={cat}>
                  {cat}
                </option>
              ))}
            </select>
          </div>

          <div className="md:col-span-3">
            <select
              value={poolFilter}
              onChange={(e) => setPoolFilter(e.target.value as 'all' | StockPool)}
              aria-label="Filtrar por Tipo de Estoque"
              className="w-full px-3 py-2 text-sm border border-slate-300 rounded-md bg-white focus:outline-none focus:ring-2 focus:ring-blue-600"
            >
              <option value="all">Todos os Estoques</option>
              <option value="normal">Estoque Normal</option>
              <option value="resale">Estoque GDA</option>
              <option value="improper">Estoque de Impróprios</option>
            </select>
          </div>

          <div className="md:col-span-1 flex items-center">
            <button
              type="button"
              onClick={clearFilters}
              disabled={!hasActiveFilters}
              className="w-full px-3 py-2 text-xs font-medium text-slate-700 bg-slate-100 hover:bg-slate-200 rounded-md disabled:opacity-40 transition-colors"
            >
              Limpar
            </button>
          </div>
        </div>

        <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-slate-500 pt-1 border-t border-slate-100">
          <span>
            Exibindo{' '}
            <strong className="text-slate-900 tabular-nums">{filteredPallets.length}</strong> de{' '}
            <strong className="text-slate-900 tabular-nums">{data?.pallets.length ?? 0}</strong> palete(s) ativo(s)
            {hasActiveFilters ? ' com os filtros aplicados' : ''}
          </span>
          {(summary?.itemsWithoutPalletCount ?? 0) > 0 && (
            <span className="text-slate-500">
              {summary?.itemsWithoutPalletCount} lote(s) ativo(s) registrado(s) sem número de palete informado.
            </span>
          )}
        </div>
      </div>

      {/* Pallets Grid */}
      {filteredPallets.length === 0 ? (
        <div className="bg-white border border-slate-200 rounded-lg py-16 px-6 text-center space-y-2">
          <Layers className="w-8 h-8 text-slate-300 mx-auto" />
          <p className="text-sm font-semibold text-slate-800">
            {hasActiveFilters
              ? 'Nenhum palete encontrado com os filtros selecionados'
              : 'Nenhum palete com saldo disponível no momento'}
          </p>
          <p className="text-xs text-slate-500 max-w-md mx-auto">
            {hasActiveFilters
              ? 'Ajuste a busca, a categoria ou o tipo de estoque para visualizar outros paletes ativos.'
              : 'Ao registrar entradas informando o Número do Palete, os paletes ocupados aparecerão automaticamente neste mapa.'}
          </p>
          {hasActiveFilters && (
            <button
              type="button"
              onClick={clearFilters}
              className="mt-2 inline-flex items-center gap-1.5 px-3.5 py-1.5 text-xs font-semibold text-blue-700 bg-blue-50 hover:bg-blue-100 rounded-md"
            >
              Limpar filtros
            </button>
          )}
        </div>
      ) : (
        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4 gap-4">
          {filteredPallets.map(
            ({ pallet, matchingItems, filteredBoxes, filteredUnits, filteredProductCount, filteredPools }) => {
              const nearestFilteredExpiry = matchingItems
                .map((i) => i.expiryDate)
                .filter(Boolean)
                .sort()[0] ?? '';
              const expirySeverity = getExpirySeverity(nearestFilteredExpiry);

              const borderAccent =
                filteredPools.length === 1 && filteredPools[0] === 'improper'
                  ? 'border-l-4 border-l-red-500'
                  : filteredPools.length === 1 && filteredPools[0] === 'resale'
                  ? 'border-l-4 border-l-indigo-500'
                  : 'border-l-4 border-l-blue-600';

              return (
                <button
                  key={pallet.palletNumber}
                  type="button"
                  onClick={() => handleOpenPallet(pallet.palletNumber)}
                  className={`group text-left bg-white border border-slate-200 ${borderAccent} rounded-lg p-4 hover:border-blue-400 hover:bg-slate-50/60 transition-colors focus:outline-none focus:ring-2 focus:ring-blue-600 flex flex-col justify-between gap-3`}
                >
                  <div className="space-y-2.5">
                    <div className="flex items-start justify-between gap-2">
                      <div className="min-w-0">
                        <h2 className="font-display text-base font-bold text-slate-900 group-hover:text-blue-700 truncate">
                          {pallet.displayLabel}
                        </h2>
                        <p className="text-[11px] text-slate-500 mt-0.5 tabular-nums">
                          {filteredProductCount} {filteredProductCount === 1 ? 'produto' : 'produtos'} ·{' '}
                          {matchingItems.length} {matchingItems.length === 1 ? 'lote' : 'lotes'}
                        </p>
                      </div>
                      <div className="text-right shrink-0">
                        <p className="font-mono text-sm font-bold text-slate-900 tabular-nums">
                          {formatQty(filteredBoxes)} CX
                        </p>
                        <p className="font-mono text-[11px] text-slate-500 tabular-nums">
                          {formatQty(filteredUnits)} UN
                        </p>
                      </div>
                    </div>

                    {/* Stock pools indicator */}
                    <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-[11px]">
                      {filteredPools.map((pool) => {
                        const meta = getPoolMeta(pool);
                        return (
                          <span key={pool} className={`inline-flex items-center gap-1.5 font-medium ${meta.textClass}`}>
                            <span className={`w-1.5 h-1.5 rounded-full ${meta.dotClass}`} />
                            {meta.shortLabel}
                          </span>
                        );
                      })}
                    </div>

                    {/* Preview of items */}
                    <div className="pt-2 border-t border-slate-100 space-y-1">
                      {matchingItems.slice(0, 2).map((item) => (
                        <div key={item.lotId} className="flex items-center justify-between gap-2 text-xs">
                          <span className="text-slate-700 truncate">{item.productName}</span>
                          <span className="font-mono text-[11px] text-slate-500 shrink-0 tabular-nums">
                            {formatQty(item.remainingQtyBoxes)} {item.stockUnit}
                          </span>
                        </div>
                      ))}
                      {matchingItems.length > 2 && (
                        <p className="text-[11px] font-medium text-blue-700">
                          + {matchingItems.length - 2} outro(s) lote(s) neste palete
                        </p>
                      )}
                    </div>
                  </div>

                  {/* Footer metadata */}
                  <div className="pt-2 border-t border-slate-100 flex items-center justify-between gap-2 text-[11px]">
                    <span className="text-slate-500 truncate">
                      {pallet.categories.slice(0, 2).join(', ')}
                      {pallet.categories.length > 2 ? ` +${pallet.categories.length - 2}` : ''}
                    </span>
                    {nearestFilteredExpiry ? (
                      <span
                        className={`inline-flex items-center gap-1 font-mono tabular-nums shrink-0 ${
                          expirySeverity === 'expired'
                            ? 'text-red-700 font-semibold'
                            : expirySeverity === 'soon'
                            ? 'text-amber-700 font-semibold'
                            : 'text-slate-500'
                        }`}
                      >
                        <CalendarClock className="w-3 h-3" />
                        {formatDateBR(nearestFilteredExpiry)}
                      </span>
                    ) : (
                      <span className="text-slate-400 shrink-0">Sem validade</span>
                    )}
                  </div>
                </button>
              );
            }
          )}
        </div>
      )}

      {/* Pallet Detail Modal */}
      {selectedPallet && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/50 p-3 sm:p-6"
          onClick={() => setSelectedPalletNumber(null)}
        >
          <div
            className="w-full max-w-5xl max-h-[90vh] bg-white rounded-lg border border-slate-200 shadow-2xl flex flex-col overflow-hidden"
            onClick={(e) => e.stopPropagation()}
          >
            {/* Modal Header */}
            <div className="px-5 py-4 border-b border-slate-200 bg-slate-50 flex items-start justify-between gap-4 shrink-0">
              <div>
                <div className="flex items-center gap-2.5 flex-wrap">
                  <h2 className="font-display text-lg font-bold text-slate-900">
                    {formatPalletLabel(selectedPallet.palletNumber)}
                  </h2>
                  <span className="font-mono text-xs text-slate-500">
                    Código: {selectedPallet.palletNumber}
                  </span>
                </div>
                <p className="text-xs text-slate-600 mt-1 tabular-nums">
                  {selectedPallet.productCount} {selectedPallet.productCount === 1 ? 'produto' : 'produtos'} ·{' '}
                  {selectedPallet.lotCount} {selectedPallet.lotCount === 1 ? 'lote ativo' : 'lotes ativos'} ·{' '}
                  <strong>{formatQty(selectedPallet.totalBoxes)} CX</strong> ({formatQty(selectedPallet.totalUnits)} UN)
                </p>
              </div>
              <button
                type="button"
                onClick={() => setSelectedPalletNumber(null)}
                className="p-1.5 text-slate-400 hover:text-slate-700 hover:bg-slate-200/60 rounded-md"
                aria-label="Fechar detalhes do palete"
              >
                <X className="w-5 h-5" />
              </button>
            </div>

            {/* Pool Breakdown & Filter inside Modal */}
            <div className="px-5 py-3 border-b border-slate-200 bg-white flex flex-wrap items-center justify-between gap-3 shrink-0">
              <div className="flex flex-wrap items-center gap-4 text-xs tabular-nums">
                {selectedPallet.normalUnits > 0 && (
                  <span className="inline-flex items-center gap-1.5 text-emerald-700 font-medium">
                    <span className="w-2 h-2 rounded-full bg-emerald-600" />
                    Normal: <strong>{formatQty(selectedPallet.normalBoxes)} CX</strong> ({formatQty(selectedPallet.normalUnits)} UN)
                  </span>
                )}
                {selectedPallet.resaleUnits > 0 && (
                  <span className="inline-flex items-center gap-1.5 text-indigo-700 font-medium">
                    <span className="w-2 h-2 rounded-full bg-indigo-600" />
                    Estoque GDA: <strong>{formatQty(selectedPallet.resaleBoxes)} CX</strong> ({formatQty(selectedPallet.resaleUnits)} UN)
                  </span>
                )}
                {selectedPallet.improperUnits > 0 && (
                  <span className="inline-flex items-center gap-1.5 text-red-700 font-medium">
                    <span className="w-2 h-2 rounded-full bg-red-600" />
                    Impróprios: <strong>{formatQty(selectedPallet.improperBoxes)} CX</strong> ({formatQty(selectedPallet.improperUnits)} UN)
                  </span>
                )}
              </div>

              <div className="flex items-center gap-2">
                <label className="text-xs text-slate-500">Filtrar estoque:</label>
                <select
                  value={modalPoolFilter}
                  onChange={(e) => setModalPoolFilter(e.target.value as 'all' | StockPool)}
                  className="px-2.5 py-1 text-xs border border-slate-300 rounded-md bg-white focus:outline-none focus:ring-2 focus:ring-blue-600"
                >
                  <option value="all">Todos ({selectedPallet.items.length})</option>
                  <option value="normal">Estoque Normal</option>
                  <option value="resale">Estoque GDA</option>
                  <option value="improper">Estoque de Impróprios</option>
                </select>
              </div>
            </div>

            {/* Detailed Items Table (separated by product & lot, never merged) */}
            <div className="flex-1 overflow-auto">
              {modalItems.length === 0 ? (
                <div className="py-12 text-center text-xs text-slate-500">
                  Nenhum lote corresponde ao filtro selecionado neste palete.
                </div>
              ) : (
                <table className="w-full text-left border-collapse text-xs">
                  <thead className="bg-slate-50 border-b border-slate-200 sticky top-0 z-10 text-slate-600">
                    <tr>
                      <th className="py-2.5 px-3 font-semibold whitespace-nowrap">Palete</th>
                      <th className="py-2.5 px-3 font-semibold whitespace-nowrap">Código</th>
                      <th className="py-2.5 px-3 font-semibold">Descrição do Produto</th>
                      <th className="py-2.5 px-3 font-semibold whitespace-nowrap">Categoria</th>
                      <th className="py-2.5 px-3 font-semibold whitespace-nowrap text-right">Saldo Disponível</th>
                      <th className="py-2.5 px-3 font-semibold whitespace-nowrap text-center">Unidade</th>
                      <th className="py-2.5 px-3 font-semibold whitespace-nowrap">Lote</th>
                      <th className="py-2.5 px-3 font-semibold whitespace-nowrap">Validade</th>
                      <th className="py-2.5 px-3 font-semibold whitespace-nowrap">Tipo de Estoque</th>
                      <th className="py-2.5 px-3 font-semibold whitespace-nowrap">NF</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-100">
                    {modalItems.map((item) => {
                      const poolMeta = getPoolMeta(item.stockPool);
                      const expSeverity = getExpirySeverity(item.expiryDate);
                      const productCodes = [
                        item.entryCode ? `Cx: ${item.entryCode}` : '',
                        item.exitCode ? `Saí: ${item.exitCode}` : '',
                      ]
                        .filter(Boolean)
                        .join(' · ');

                      return (
                        <tr key={item.lotId} className="hover:bg-slate-50/80">
                          <td className="py-2.5 px-3 font-mono font-semibold text-slate-900 whitespace-nowrap">
                            {formatPalletLabel(item.palletNumber)}
                          </td>
                          <td className="py-2.5 px-3 font-mono text-slate-700 whitespace-nowrap">
                            <div>{productCodes || item.ean || '-'}</div>
                            {item.ean && productCodes && (
                              <div className="text-[10px] text-slate-400">EAN: {item.ean}</div>
                            )}
                          </td>
                          <td className="py-2.5 px-3 font-medium text-slate-900 min-w-[200px]">
                            <div>{item.productName}</div>
                            {item.entryType && (
                              <div className="text-[10px] text-slate-500">Origem: {item.entryType}</div>
                            )}
                          </td>
                          <td className="py-2.5 px-3 text-slate-700 whitespace-nowrap">
                            {item.category || '-'}
                          </td>
                          <td className="py-2.5 px-3 text-right font-mono tabular-nums whitespace-nowrap">
                            <div className="font-semibold text-slate-900">
                              {formatBoxesAndUnits(
                                item.remainingQtyUnits,
                                item.qtyPerBox,
                                item.stockUnit,
                                item.entryUnit,
                                false
                              )}
                            </div>
                            <div className="text-[10px] text-slate-500">
                              {formatQty(item.remainingQtyBoxes)} {item.stockUnit} · {formatQty(item.remainingQtyUnits)} {item.entryUnit}
                            </div>
                          </td>
                          <td className="py-2.5 px-3 text-center font-mono text-slate-700 whitespace-nowrap">
                            {item.stockUnit} / {item.entryUnit}
                          </td>
                          <td className="py-2.5 px-3 font-mono text-slate-700 whitespace-nowrap">
                            {item.lotNumber || '-'}
                          </td>
                          <td className="py-2.5 px-3 font-mono whitespace-nowrap tabular-nums">
                            {item.expiryDate ? (
                              <span
                                className={
                                  expSeverity === 'expired'
                                    ? 'text-red-700 font-semibold'
                                    : expSeverity === 'soon'
                                    ? 'text-amber-700 font-semibold'
                                    : 'text-slate-700'
                                }
                              >
                                {formatDateBR(item.expiryDate)}
                                {expSeverity === 'expired' ? ' (Vencido)' : ''}
                              </span>
                            ) : (
                              <span className="text-slate-400">-</span>
                            )}
                          </td>
                          <td className="py-2.5 px-3 whitespace-nowrap">
                            <span className={`inline-flex items-center gap-1.5 font-semibold ${poolMeta.textClass}`}>
                              <span className={`w-1.5 h-1.5 rounded-full ${poolMeta.dotClass}`} />
                              {poolMeta.label}
                            </span>
                          </td>
                          <td className="py-2.5 px-3 font-mono text-slate-600 whitespace-nowrap">
                            {item.invoiceNumber || '-'}
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              )}
            </div>

            {/* Modal Footer */}
            <div className="px-5 py-3 border-t border-slate-200 bg-slate-50 flex items-center justify-between gap-2 text-xs text-slate-500 shrink-0">
              <span>Cada linha representa um lote individual com sua própria data de validade e saldo disponível.</span>
              <button
                type="button"
                onClick={() => setSelectedPalletNumber(null)}
                className="px-4 py-1.5 font-semibold text-slate-700 bg-white border border-slate-300 rounded-md hover:bg-slate-100"
              >
                Fechar
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
