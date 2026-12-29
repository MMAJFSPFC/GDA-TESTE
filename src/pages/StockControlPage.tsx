import React, { useState, useEffect, useCallback, useMemo } from 'react';
import { Search, ArrowUpDown, X, FileText, MapPin, Layers } from 'lucide-react';
import { apiFetch } from '../utils/api';
import { useAuth } from '../context/AuthContext';
import { formatBoxesAndUnits, formatDateBR, formatPalletLabel, formatQty, unitsFromBoxes } from '../utils/formatters';
import { getStockPoolShortLabel, normalizeTextForCompare } from '../utils/productIdentification';
import type { EntryRecord, ExitRecord, MovementTypeItem, StockLot, StockPool, StockSummaryItem } from '../types/wms';

interface ProductProfileResponse {
  product: StockSummaryItem;
  lots: StockLot[];
  entries: EntryRecord[];
  exits: ExitRecord[];
}

interface StockControlPageProps {
  initialProductId?: string | null;
  onClearContext?: () => void;
}

export function StockControlPage({ initialProductId, onClearContext }: StockControlPageProps) {
  const { notify, dataRevision } = useAuth();
  const [products, setProducts] = useState<StockSummaryItem[]>([]);
  const [entryTypes, setEntryTypes] = useState<MovementTypeItem[]>([]);
  const [loading, setLoading] = useState(true);
  const [search, setSearch] = useState('');
  const [categoryFilter, setCategoryFilter] = useState('Todas');
  const [entryTypeFilter, setEntryTypeFilter] = useState('Todas');
  const [poolFilter, setPoolFilter] = useState<'Todos' | StockPool>('Todos');
  const [situationFilter, setSituationFilter] = useState('Todas');
  const [sortField, setSortField] = useState<'name' | 'currentBalance' | 'totalEntries' | 'totalExits'>('name');
  const [sortAsc, setSortAsc] = useState(true);

  const [selectedProfile, setSelectedProfile] = useState<ProductProfileResponse | null>(null);
  const [profileLoading, setProfileLoading] = useState(false);

  const loadProducts = useCallback(async () => {
    setLoading(true);
    try {
      const [res, cfgRes] = await Promise.all([
        apiFetch<{ products: StockSummaryItem[] }>('/api/products'),
        apiFetch<{ movementTypes: MovementTypeItem[] }>('/api/config'),
      ]);
      setProducts(res.products);
      setEntryTypes((cfgRes.movementTypes ?? []).filter((m) => m.direction === 'entry' && m.active));
    } catch (err) {
      notify('error', err instanceof Error ? err.message : 'Erro ao consultar estoque.');
    } finally {
      setLoading(false);
    }
  }, [notify]);

  useEffect(() => {
    loadProducts();
  }, [loadProducts, dataRevision]);

  const openProductProfile = useCallback(
    async (id: string) => {
      setProfileLoading(true);
      try {
        const res = await apiFetch<ProductProfileResponse>(`/api/products/${id}`);
        setSelectedProfile(res);
      } catch (err) {
        notify('error', err instanceof Error ? err.message : 'Erro ao carregar ficha do produto.');
      } finally {
        setProfileLoading(false);
      }
    },
    [notify]
  );

  useEffect(() => {
    if (initialProductId) {
      openProductProfile(initialProductId);
      onClearContext?.();
    }
  }, [initialProductId, openProductProfile, onClearContext]);

  const categories = useMemo(
    () => ['Todas', ...Array.from(new Set(products.map((p) => p.category))).sort()],
    [products]
  );

  const entryTypeOptions = useMemo(() => {
    const names = new Set<string>(entryTypes.map((t) => t.name));
    for (const p of products) {
      for (const et of p.entryTypeBalances ?? []) {
        if (et.entryType) names.add(et.entryType);
      }
    }
    return Array.from(names).sort((a, b) => a.localeCompare(b));
  }, [entryTypes, products]);

  const getFilteredOriginBalanceUnits = useCallback(
    (p: StockSummaryItem): number | null => {
      if (entryTypeFilter === 'Todas') return null;
      const targetNorm = normalizeTextForCompare(entryTypeFilter);
      let units = 0;
      for (const et of p.entryTypeBalances ?? []) {
        if (normalizeTextForCompare(et.entryType) !== targetNorm) continue;
        if (poolFilter !== 'Todos' && et.stockPool !== poolFilter) continue;
        units += et.remainingQtyUnits ?? unitsFromBoxes(et.remainingQtyBoxes, p.qtyPerBox);
      }
      return units;
    },
    [entryTypeFilter, poolFilter]
  );

  const filtered = useMemo(() => {
    const q = search.trim().toLowerCase();
    return products
      .filter((p) => {
        if (categoryFilter !== 'Todas' && p.category !== categoryFilter) return false;
        if (entryTypeFilter !== 'Todas') {
          const originUnits = getFilteredOriginBalanceUnits(p) ?? 0;
          if (originUnits <= 1e-5) return false;
        } else if (poolFilter !== 'Todos') {
          const poolUnits =
            poolFilter === 'improper'
              ? p.improperBalanceUnits ?? unitsFromBoxes(p.improperBalance ?? 0, p.qtyPerBox)
              : poolFilter === 'resale'
              ? p.resaleBalanceUnits ?? unitsFromBoxes(p.resaleBalance ?? 0, p.qtyPerBox)
              : p.currentBalanceUnits ?? unitsFromBoxes(p.currentBalance, p.qtyPerBox);
          if (poolUnits <= 1e-5) return false;
        }
        if (situationFilter !== 'Todas' && p.situation !== situationFilter) return false;
        if (!q) return true;
        return (
          p.name.toLowerCase().includes(q) ||
          p.entryCode.toLowerCase().includes(q) ||
          p.exitCode.toLowerCase().includes(q) ||
          p.ean.toLowerCase().includes(q) ||
          p.category.toLowerCase().includes(q)
        );
      })
      .sort((a, b) => {
        const mul = sortAsc ? 1 : -1;
        if (sortField === 'name') return a.name.localeCompare(b.name) * mul;
        return (a[sortField] - b[sortField]) * mul;
      });
  }, [products, search, categoryFilter, entryTypeFilter, poolFilter, situationFilter, sortField, sortAsc, getFilteredOriginBalanceUnits]);

  const toggleSort = (field: typeof sortField) => {
    if (sortField === field) setSortAsc(!sortAsc);
    else {
      setSortField(field);
      setSortAsc(field === 'name');
    }
  };

  return (
    <div className="space-y-5">
      <div className="bg-white border border-slate-200 rounded-lg p-4 flex flex-col lg:flex-row lg:items-center justify-between gap-3">
        <div>
          <h1 className="font-display text-lg font-semibold text-slate-900">Controle de Estoque</h1>
          <p className="text-xs text-slate-500">
            Saldos contabilizados em caixas (CX) · Clique em qualquer produto para abrir a ficha completa
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <div className="relative w-full sm:w-64">
            <Search className="w-4 h-4 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2" />
            <input
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder="Código, nome, EAN, categoria..."
              className="w-full pl-9 pr-3 py-1.5 text-xs border border-slate-300 rounded-md focus:outline-none focus:ring-2 focus:ring-blue-600"
            />
          </div>

          <select
            value={categoryFilter}
            onChange={(e) => setCategoryFilter(e.target.value)}
            className="px-2.5 py-1.5 text-xs border border-slate-300 rounded-md bg-white"
          >
            {categories.map((c) => (
              <option key={c} value={c}>
                Categoria: {c}
              </option>
            ))}
          </select>

          <select
            value={entryTypeFilter}
            onChange={(e) => setEntryTypeFilter(e.target.value)}
            className="px-2.5 py-1.5 text-xs border border-slate-300 rounded-md bg-white"
            title="Filtrar por origem (Tipo de Entrada)"
          >
            <option value="Todas">Tipo Entrada: Todas</option>
            {entryTypeOptions.map((name) => (
              <option key={name} value={name}>
                Tipo Entrada: {name}
              </option>
            ))}
          </select>

          <select
            value={poolFilter}
            onChange={(e) => setPoolFilter(e.target.value as 'Todos' | StockPool)}
            className="px-2.5 py-1.5 text-xs border border-slate-300 rounded-md bg-white"
          >
            <option value="Todos">Estoque: Todos</option>
            <option value="normal">Estoque Normal</option>
            <option value="resale">Estoque GDA</option>
            <option value="improper">Estoque de Impróprios</option>
          </select>

          <select
            value={situationFilter}
            onChange={(e) => setSituationFilter(e.target.value)}
            className="px-2.5 py-1.5 text-xs border border-slate-300 rounded-md bg-white"
          >
            <option value="Todas">Situação: Todas</option>
            <option value="Estoque normal">Estoque normal</option>
            <option value="Abaixo do estoque mínimo">Abaixo do estoque mínimo</option>
            <option value="Sem estoque">Sem estoque</option>
            <option value="Saldo negativo / divergência">Saldo negativo / divergência</option>
          </select>
        </div>
      </div>

      {/* Main Stock Table */}
      <div className="bg-white border border-slate-200 rounded-lg overflow-hidden">
        <div className="overflow-x-auto">
          <table className="w-full text-xs">
            <thead className="bg-slate-50 border-b border-slate-200 text-slate-600">
              <tr>
                <th className="py-2.5 px-3 text-left font-semibold">Código de Caixa</th>
                <th className="py-2.5 px-3 text-left font-semibold">Cód. Saí.</th>
                <th className="py-2.5 px-3 text-left font-semibold">EAN</th>
                <th className="py-2.5 px-3 text-left font-semibold">
                  <button type="button" onClick={() => toggleSort('name')} className="inline-flex items-center gap-1 hover:text-slate-900">
                    <span>Produto</span>
                    <ArrowUpDown className="w-3 h-3" />
                  </button>
                </th>
                <th className="py-2.5 px-3 text-left font-semibold">Categoria</th>
                <th className="py-2.5 px-3 text-left font-semibold">Unid.</th>
                <th className="py-2.5 px-3 text-right font-semibold">
                  <button type="button" onClick={() => toggleSort('totalEntries')} className="inline-flex items-center gap-1 hover:text-slate-900">
                    <span>Entradas</span>
                    <ArrowUpDown className="w-3 h-3" />
                  </button>
                </th>
                <th className="py-2.5 px-3 text-right font-semibold">
                  <button type="button" onClick={() => toggleSort('totalExits')} className="inline-flex items-center gap-1 hover:text-slate-900">
                    <span>Saídas</span>
                    <ArrowUpDown className="w-3 h-3" />
                  </button>
                </th>
                <th className="py-2.5 px-3 text-right font-semibold">
                  <button type="button" onClick={() => toggleSort('currentBalance')} className="inline-flex items-center gap-1 hover:text-slate-900">
                    <span>Estoque Normal</span>
                    <ArrowUpDown className="w-3 h-3" />
                  </button>
                </th>
                <th className="py-2.5 px-3 text-right font-semibold">Estoque GDA</th>
                <th className="py-2.5 px-3 text-right font-semibold">Est. Impróprios</th>
                {entryTypeFilter !== 'Todas' && (
                  <th className="py-2.5 px-3 text-right font-semibold text-blue-700">
                    Origem ({entryTypeFilter})
                  </th>
                )}
                <th className="py-2.5 px-3 text-right font-semibold">Est. Mín.</th>
                <th className="py-2.5 px-3 text-left font-semibold">Vencimento</th>
                <th className="py-2.5 px-3 text-left font-semibold">Situação</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100">
              {loading ? (
                <tr>
                  <td colSpan={entryTypeFilter !== 'Todas' ? 15 : 14} className="py-8 text-center text-slate-400">
                    Carregando saldos de estoque...
                  </td>
                </tr>
              ) : filtered.length === 0 ? (
                <tr>
                  <td colSpan={entryTypeFilter !== 'Todas' ? 15 : 14} className="py-10 text-center text-slate-400">
                    Nenhum produto corresponde aos filtros aplicados.
                  </td>
                </tr>
              ) : (
                filtered.map((p) => {
                  const sitTone =
                    p.situation === 'Estoque normal'
                      ? 'text-emerald-700'
                      : p.situation === 'Abaixo do estoque mínimo'
                      ? 'text-amber-700'
                      : p.situation === 'Sem estoque'
                      ? 'text-slate-500'
                      : 'text-red-700';

                  const normalUnits = p.currentBalanceUnits ?? unitsFromBoxes(p.currentBalance, p.qtyPerBox);
                  const resaleUnits = p.resaleBalanceUnits ?? unitsFromBoxes(p.resaleBalance ?? 0, p.qtyPerBox);
                  const improperUnits = p.improperBalanceUnits ?? unitsFromBoxes(p.improperBalance ?? 0, p.qtyPerBox);
                  const entriesUnits = p.totalEntriesUnits ?? unitsFromBoxes(p.totalEntries, p.qtyPerBox);
                  const exitsUnits = p.totalExitsUnits ?? unitsFromBoxes(p.totalExits, p.qtyPerBox);
                  const originUnits = getFilteredOriginBalanceUnits(p);

                  return (
                    <tr
                      key={p.id}
                      onClick={() => openProductProfile(p.id)}
                      className="hover:bg-blue-50/40 cursor-pointer transition-colors"
                    >
                      <td className="py-2.5 px-3 font-mono text-slate-700">{p.entryCode || '-'}</td>
                      <td className="py-2.5 px-3 font-mono text-slate-700">{p.exitCode || '-'}</td>
                      <td className="py-2.5 px-3 font-mono text-slate-500">{p.ean || '-'}</td>
                      <td className="py-2.5 px-3 font-medium text-blue-700 hover:underline">{p.name}</td>
                      <td className="py-2.5 px-3 text-slate-600">{p.category}</td>
                      <td className="py-2.5 px-3 font-mono">{p.stockUnit}</td>
                      <td className="py-2.5 px-3 text-right font-mono tabular-nums text-emerald-700 whitespace-nowrap">
                        {formatBoxesAndUnits(entriesUnits, p.qtyPerBox, p.stockUnit, p.entryUnit, false)}
                      </td>
                      <td className="py-2.5 px-3 text-right font-mono tabular-nums text-slate-700 whitespace-nowrap">
                        {formatBoxesAndUnits(exitsUnits, p.qtyPerBox, p.stockUnit, p.entryUnit, false)}
                      </td>
                      <td className="py-2.5 px-3 text-right font-mono font-semibold tabular-nums text-slate-900 whitespace-nowrap">
                        <div>{formatBoxesAndUnits(normalUnits, p.qtyPerBox, p.stockUnit, p.entryUnit, false)}</div>
                        {p.entryUnit.toUpperCase() !== p.stockUnit.toUpperCase() && Math.abs(normalUnits) > 1e-5 && (
                          <div className="text-[10px] font-normal text-slate-500">
                            Total: {formatQty(normalUnits, 2)} {p.entryUnit}
                          </div>
                        )}
                      </td>
                      <td className="py-2.5 px-3 text-right font-mono tabular-nums whitespace-nowrap">
                        {Math.abs(resaleUnits) > 1e-5 ? (
                          <div>
                            <div className="font-semibold text-indigo-700">
                              {formatBoxesAndUnits(resaleUnits, p.qtyPerBox, p.stockUnit, p.entryUnit, false)}
                            </div>
                            {p.entryUnit.toUpperCase() !== p.stockUnit.toUpperCase() && (
                              <div className="text-[10px] text-indigo-500">
                                Total: {formatQty(resaleUnits, 2)} {p.entryUnit}
                              </div>
                            )}
                          </div>
                        ) : (
                          <span className="text-slate-400">0 {p.stockUnit}</span>
                        )}
                      </td>
                      <td className="py-2.5 px-3 text-right font-mono tabular-nums whitespace-nowrap">
                        {Math.abs(improperUnits) > 1e-5 ? (
                          <div className="font-semibold text-amber-700">
                            {formatBoxesAndUnits(improperUnits, p.qtyPerBox, p.stockUnit, p.entryUnit, false)}
                          </div>
                        ) : (
                          <span className="text-slate-400">0 {p.stockUnit}</span>
                        )}
                      </td>
                      {entryTypeFilter !== 'Todas' && (
                        <td className="py-2.5 px-3 text-right font-mono font-semibold tabular-nums text-blue-700 whitespace-nowrap">
                          {formatBoxesAndUnits(originUnits ?? 0, p.qtyPerBox, p.stockUnit, p.entryUnit, false)}
                        </td>
                      )}
                      <td className="py-2.5 px-3 text-right font-mono tabular-nums text-slate-500">
                        {formatQty(p.minStock)}
                      </td>
                      <td
                        className="py-2.5 px-3 font-mono tabular-nums text-slate-700 whitespace-nowrap"
                        title={
                          p.expiryDates && p.expiryDates.length > 0
                            ? p.expiryDates.map((d) => formatDateBR(d)).join(', ')
                            : p.nearestExpiryDate
                            ? formatDateBR(p.nearestExpiryDate)
                            : ''
                        }
                      >
                        {p.expiryDates && p.expiryDates.length > 0
                          ? p.expiryDates.length === 1
                            ? formatDateBR(p.expiryDates[0])
                            : `${formatDateBR(p.expiryDates[0])} (+${p.expiryDates.length - 1})`
                          : p.nearestExpiryDate
                          ? formatDateBR(p.nearestExpiryDate)
                          : '-'}
                      </td>
                      <td className={`py-2.5 px-3 font-medium whitespace-nowrap ${sitTone}`}>
                        {p.situation}
                      </td>
                    </tr>
                  );
                })
              )}
            </tbody>
          </table>
        </div>
      </div>

      {/* Product Complete Sheet Drawer/Modal */}
      {(selectedProfile || profileLoading) && (
        <div className="fixed inset-0 z-50 flex justify-end bg-slate-950/50">
          <div className="w-full max-w-4xl bg-white h-full overflow-y-auto shadow-2xl border-l border-slate-200 flex flex-col">
            <div className="px-6 py-4 border-b border-slate-200 flex items-center justify-between sticky top-0 bg-white z-10">
              <div>
                <h2 className="font-display text-base font-semibold text-slate-900 flex items-center gap-2">
                  <FileText className="w-4 h-4 text-blue-700" />
                  <span>Ficha Completa do Produto</span>
                </h2>
                {selectedProfile && (
                  <p className="text-xs text-slate-500 mt-0.5 font-mono">
                    {selectedProfile.product.name} · Código de Caixa: {selectedProfile.product.entryCode || '-'} · Saí: {selectedProfile.product.exitCode || '-'} · EAN: {selectedProfile.product.ean || '-'}
                  </p>
                )}
              </div>
              <button
                type="button"
                onClick={() => setSelectedProfile(null)}
                className="p-1.5 text-slate-400 hover:text-slate-700 rounded"
              >
                <X className="w-5 h-5" />
              </button>
            </div>

            {profileLoading || !selectedProfile ? (
              <div className="p-8 text-center text-xs text-slate-400">Carregando ficha completa...</div>
            ) : (
              <div className="p-6 space-y-6">
                {/* Summary Strip */}
                <div className="grid grid-cols-2 sm:grid-cols-5 gap-3">
                  <div className="p-3 bg-slate-50 border border-slate-200 rounded-md">
                    <p className="text-[11px] text-slate-500">Estoque Normal</p>
                    <p className="font-mono text-sm font-semibold text-slate-900 tabular-nums mt-0.5">
                      {formatBoxesAndUnits(
                        selectedProfile.product.currentBalanceUnits ??
                          unitsFromBoxes(selectedProfile.product.currentBalance, selectedProfile.product.qtyPerBox),
                        selectedProfile.product.qtyPerBox,
                        selectedProfile.product.stockUnit,
                        selectedProfile.product.entryUnit
                      )}
                    </p>
                  </div>
                  <div className="p-3 bg-indigo-50/70 border border-indigo-200 rounded-md">
                    <p className="text-[11px] text-indigo-700 font-medium">Estoque GDA</p>
                    <p className="font-mono text-sm font-semibold text-indigo-800 tabular-nums mt-0.5">
                      {formatBoxesAndUnits(
                        selectedProfile.product.resaleBalanceUnits ??
                          unitsFromBoxes(selectedProfile.product.resaleBalance ?? 0, selectedProfile.product.qtyPerBox),
                        selectedProfile.product.qtyPerBox,
                        selectedProfile.product.stockUnit,
                        selectedProfile.product.entryUnit
                      )}
                    </p>
                  </div>
                  <div className="p-3 bg-amber-50/70 border border-amber-200 rounded-md">
                    <p className="text-[11px] text-amber-700 font-medium">Estoque Impróprios</p>
                    <p className="font-mono text-sm font-semibold text-amber-800 tabular-nums mt-0.5">
                      {formatBoxesAndUnits(
                        selectedProfile.product.improperBalanceUnits ??
                          unitsFromBoxes(selectedProfile.product.improperBalance, selectedProfile.product.qtyPerBox),
                        selectedProfile.product.qtyPerBox,
                        selectedProfile.product.stockUnit,
                        selectedProfile.product.entryUnit
                      )}
                    </p>
                  </div>
                  <div className="p-3 bg-slate-50 border border-slate-200 rounded-md">
                    <p className="text-[11px] text-slate-500">Fator de Conversão</p>
                    <p className="font-mono text-sm font-semibold text-slate-900 tabular-nums mt-0.5">
                      {formatQty(selectedProfile.product.qtyPerBox)} {selectedProfile.product.entryUnit}/{selectedProfile.product.stockUnit}
                    </p>
                  </div>
                  <div className="p-3 bg-slate-50 border border-slate-200 rounded-md">
                    <p className="text-[11px] text-slate-500">Estoque Mínimo</p>
                    <p className="font-mono text-sm font-semibold text-slate-900 tabular-nums mt-0.5">
                      {formatQty(selectedProfile.product.minStock)} {selectedProfile.product.stockUnit}
                    </p>
                  </div>
                </div>

                {/* Active Balance by Entry Type Origin */}
                <div className="space-y-2">
                  <h3 className="font-display text-sm font-semibold text-slate-900 flex items-center gap-1.5">
                    <Layers className="w-4 h-4 text-blue-700" />
                    <span>Saldo Ativo por Origem (Tipo de Entrada)</span>
                  </h3>
                  <div className="border border-slate-200 rounded-md overflow-hidden">
                    <table className="w-full text-xs">
                      <thead className="bg-slate-50 border-b border-slate-200 text-slate-600">
                        <tr>
                          <th className="py-2 px-3 text-left font-semibold">Tipo de Entrada</th>
                          <th className="py-2 px-3 text-left font-semibold">Estoque</th>
                          <th className="py-2 px-3 text-right font-semibold">Saldo Ativo (CX + UN)</th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-slate-100">
                        {(selectedProfile.product.entryTypeBalances ?? []).length === 0 ? (
                          <tr>
                            <td colSpan={3} className="py-4 text-center text-slate-400">
                              Nenhum lote ativo em estoque para detalhar por origem.
                            </td>
                          </tr>
                        ) : (
                          (selectedProfile.product.entryTypeBalances ?? []).map((et, idx) => (
                            <tr key={`${et.entryType}_${et.stockPool}_${idx}`}>
                              <td className="py-2 px-3 font-medium text-slate-900">{et.entryType}</td>
                              <td className="py-2 px-3">
                                <span
                                  className={`font-medium ${
                                    et.stockPool === 'improper'
                                      ? 'text-amber-700'
                                      : et.stockPool === 'resale'
                                      ? 'text-indigo-700'
                                      : 'text-slate-700'
                                  }`}
                                >
                                  {getStockPoolShortLabel(et.stockPool)}
                                </span>
                              </td>
                              <td className="py-2 px-3 text-right font-mono font-semibold tabular-nums text-slate-900">
                                {formatBoxesAndUnits(
                                  et.remainingQtyUnits ?? unitsFromBoxes(et.remainingQtyBoxes, selectedProfile.product.qtyPerBox),
                                  selectedProfile.product.qtyPerBox,
                                  selectedProfile.product.stockUnit,
                                  selectedProfile.product.entryUnit
                                )}
                              </td>
                            </tr>
                          ))
                        )}
                      </tbody>
                    </table>
                  </div>
                </div>

                {/* Active Lots & Pallets */}
                <div className="space-y-2">
                  <h3 className="font-display text-sm font-semibold text-slate-900 flex items-center gap-1.5">
                    <MapPin className="w-4 h-4 text-slate-500" />
                    <span>Lotes Ativos e Paletes</span>
                  </h3>
                  <div className="border border-slate-200 rounded-md overflow-hidden">
                    <table className="w-full text-xs">
                      <thead className="bg-slate-50 border-b border-slate-200 text-slate-600">
                        <tr>
                          <th className="py-2 px-3 text-left font-semibold">Nº Palete</th>
                          <th className="py-2 px-3 text-left font-semibold">Estoque</th>
                          <th className="py-2 px-3 text-left font-semibold">Origem (Entrada)</th>
                          <th className="py-2 px-3 text-left font-semibold">Lote</th>
                          <th className="py-2 px-3 text-left font-semibold">Vencimento</th>
                          <th className="py-2 px-3 text-left font-semibold">Nota Fiscal</th>
                          <th className="py-2 px-3 text-right font-semibold">Saldo Lote</th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-slate-100">
                        {selectedProfile.lots.length === 0 ? (
                          <tr>
                            <td colSpan={7} className="py-4 text-center text-slate-400">
                              Nenhum lote ativo em estoque.
                            </td>
                          </tr>
                        ) : (
                          selectedProfile.lots.map((l) => (
                            <tr key={l.id}>
                              <td className="py-2 px-3 font-mono font-semibold text-slate-900">{formatPalletLabel(l.positionCode)}</td>
                              <td className="py-2 px-3">
                                {l.stockPool === 'improper' ? (
                                  <span className="text-amber-700 font-medium">Impróprios</span>
                                ) : l.stockPool === 'resale' ? (
                                  <span className="text-indigo-700 font-medium">Estoque GDA</span>
                                ) : (
                                  <span>Normal</span>
                                )}
                              </td>
                              <td className="py-2 px-3 text-slate-700 font-medium">{l.entryType || '-'}</td>
                              <td className="py-2 px-3 font-mono text-slate-700">{l.lotNumber || '-'}</td>
                              <td className="py-2 px-3 font-mono tabular-nums">{formatDateBR(l.expiryDate)}</td>
                              <td className="py-2 px-3 font-mono text-slate-600">{l.invoiceNumber || '-'}</td>
                              <td className="py-2 px-3 text-right font-mono font-semibold tabular-nums">
                                {formatBoxesAndUnits(
                                  l.remainingQtyUnits ?? unitsFromBoxes(l.remainingQtyBoxes, selectedProfile.product.qtyPerBox),
                                  selectedProfile.product.qtyPerBox,
                                  selectedProfile.product.stockUnit,
                                  selectedProfile.product.entryUnit
                                )}
                              </td>
                            </tr>
                          ))
                        )}
                      </tbody>
                    </table>
                  </div>
                </div>

                {/* Entries History */}
                <div className="space-y-2">
                  <h3 className="font-display text-sm font-semibold text-slate-900">Histórico de Entradas</h3>
                  <div className="border border-slate-200 rounded-md overflow-x-auto">
                    <table className="w-full text-xs">
                      <thead className="bg-slate-50 border-b border-slate-200 text-slate-600">
                        <tr>
                          <th className="py-2 px-2.5 text-left font-semibold">Data</th>
                          <th className="py-2 px-2.5 text-right font-semibold">Orig.</th>
                          <th className="py-2 px-2.5 text-right font-semibold">Fator</th>
                          <th className="py-2 px-2.5 text-right font-semibold">Conv.</th>
                          <th className="py-2 px-2.5 text-left font-semibold">Tipo / Estoque</th>
                          <th className="py-2 px-2.5 text-left font-semibold">Venc.</th>
                          <th className="py-2 px-2.5 text-left font-semibold">Nº Palete</th>
                          <th className="py-2 px-2.5 text-left font-semibold">NF</th>
                          <th className="py-2 px-2.5 text-left font-semibold">Usuário</th>
                          <th className="py-2 px-2.5 text-left font-semibold">Status</th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-slate-100">
                        {selectedProfile.entries.length === 0 ? (
                          <tr>
                            <td colSpan={10} className="py-4 text-center text-slate-400">
                              Sem entradas registradas.
                            </td>
                          </tr>
                        ) : (
                          selectedProfile.entries.map((e) => (
                            <tr key={e.id} className={e.status === 'Estornada' ? 'opacity-50 line-through' : ''}>
                              <td className="py-2 px-2.5 font-mono tabular-nums">{formatDateBR(e.entryDate)}</td>
                              <td className="py-2 px-2.5 text-right font-mono tabular-nums">
                                {formatQty(e.originalQty)} {e.unitUsed}
                              </td>
                              <td className="py-2 px-2.5 text-right font-mono tabular-nums">{formatQty(e.conversionFactor)}</td>
                              <td className="py-2 px-2.5 text-right font-mono font-semibold text-emerald-700 tabular-nums whitespace-nowrap">
                                +{formatBoxesAndUnits(
                                  e.convertedUnits ?? unitsFromBoxes(e.convertedQty, selectedProfile.product.qtyPerBox),
                                  selectedProfile.product.qtyPerBox,
                                  selectedProfile.product.stockUnit,
                                  selectedProfile.product.entryUnit,
                                  false
                                )}
                              </td>
                              <td className="py-2 px-2.5 whitespace-nowrap">
                                {e.entryType} ·{' '}
                                <span
                                  className={
                                    e.stockPool === 'improper'
                                      ? 'text-amber-700 font-medium'
                                      : e.stockPool === 'resale'
                                      ? 'text-indigo-700 font-medium'
                                      : 'text-slate-600'
                                  }
                                >
                                  {getStockPoolShortLabel(e.stockPool)}
                                </span>
                              </td>
                              <td className="py-2 px-2.5 font-mono tabular-nums">{formatDateBR(e.expiryDate)}</td>
                              <td className="py-2 px-2.5 font-mono">{formatPalletLabel(e.positionCode)}</td>
                              <td className="py-2 px-2.5 font-mono">{e.invoiceNumber || '-'}</td>
                              <td className="py-2 px-2.5 text-slate-700 font-medium">{e.userName || '-'}</td>
                              <td className="py-2 px-2.5">{e.status}</td>
                            </tr>
                          ))
                        )}
                      </tbody>
                    </table>
                  </div>
                </div>

                {/* Exits History */}
                <div className="space-y-2">
                  <h3 className="font-display text-sm font-semibold text-slate-900">Histórico de Saídas</h3>
                  <div className="border border-slate-200 rounded-md overflow-x-auto">
                    <table className="w-full text-xs">
                      <thead className="bg-slate-50 border-b border-slate-200 text-slate-600">
                        <tr>
                          <th className="py-2 px-2.5 text-left font-semibold">Data</th>
                          <th className="py-2 px-2.5 text-right font-semibold">Qtd.</th>
                          <th className="py-2 px-2.5 text-left font-semibold">Venc.</th>
                          <th className="py-2 px-2.5 text-left font-semibold">Tipo</th>
                          <th className="py-2 px-2.5 text-left font-semibold">Estoque</th>
                          <th className="py-2 px-2.5 text-left font-semibold">Nº Palete</th>
                          <th className="py-2 px-2.5 text-left font-semibold">NF</th>
                          <th className="py-2 px-2.5 text-left font-semibold">Usuário</th>
                          <th className="py-2 px-2.5 text-left font-semibold">Status</th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-slate-100">
                        {selectedProfile.exits.length === 0 ? (
                          <tr>
                            <td colSpan={9} className="py-4 text-center text-slate-400">
                              Sem saídas registradas.
                            </td>
                          </tr>
                        ) : (
                          selectedProfile.exits.map((x) => (
                            <tr key={x.id} className={x.status === 'Estornada' ? 'opacity-50 line-through' : ''}>
                              <td className="py-2 px-2.5 font-mono tabular-nums">{formatDateBR(x.exitDate)}</td>
                              <td className="py-2 px-2.5 text-right font-mono font-semibold text-blue-700 tabular-nums whitespace-nowrap">
                                -{formatBoxesAndUnits(
                                  x.convertedUnits ?? unitsFromBoxes(x.convertedQty, selectedProfile.product.qtyPerBox),
                                  selectedProfile.product.qtyPerBox,
                                  selectedProfile.product.stockUnit,
                                  selectedProfile.product.entryUnit,
                                  false
                                )}
                              </td>
                              <td className="py-2 px-2.5 font-mono tabular-nums">{formatDateBR(x.expiryDate)}</td>
                              <td className="py-2 px-2.5">{x.exitType}</td>
                              <td className="py-2 px-2.5">
                                <span
                                  className={
                                    x.stockPool === 'improper'
                                      ? 'text-amber-700 font-medium'
                                      : x.stockPool === 'resale'
                                      ? 'text-indigo-700 font-medium'
                                      : 'text-slate-600'
                                  }
                                >
                                  {getStockPoolShortLabel(x.stockPool)}
                                </span>
                              </td>
                              <td className="py-2 px-2.5 font-mono">{formatPalletLabel(x.positionCode)}</td>
                              <td className="py-2 px-2.5 font-mono">{x.invoiceNumber || '-'}</td>
                              <td className="py-2 px-2.5 text-slate-700 font-medium">{x.userName || '-'}</td>
                              <td className="py-2 px-2.5">{x.status}</td>
                            </tr>
                          ))
                        )}
                      </tbody>
                    </table>
                  </div>
                </div>
              </div>
            )}
          </div>
        </div>
      )}
    </div>
  );
}
