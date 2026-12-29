import React, { useState, useEffect, useCallback } from 'react';
import {
  ResponsiveContainer,
  BarChart,
  Bar,
  XAxis,
  YAxis,
  CartesianGrid,
  Tooltip,
  Legend,
  AreaChart,
  Area,
} from 'recharts';
import { ArrowDownToLine, ArrowUpFromLine, Package, MapPin, RefreshCw } from 'lucide-react';
import { apiFetch } from '../utils/api';
import { useAuth } from '../context/AuthContext';
import { formatDateBR, formatPalletLabel, formatQty, todayISO } from '../utils/formatters';
import { getStockPoolShortLabel } from '../utils/productIdentification';
import type { DashboardData } from '../types/wms';
import type { PageId } from '../components/Layout';

interface DashboardPageProps {
  onNavigate: (page: PageId) => void;
}

type PeriodPreset = 'today' | '7d' | 'month' | '90d' | 'custom';

export function DashboardPage({ onNavigate }: DashboardPageProps) {
  const { dataRevision, notify } = useAuth();
  const [preset, setPreset] = useState<PeriodPreset>('month');
  const today = todayISO();
  const [startDate, setStartDate] = useState(`${today.slice(0, 7)}-01`);
  const [endDate, setEndDate] = useState(today);
  const [data, setData] = useState<DashboardData | null>(null);
  const [loading, setLoading] = useState(true);

  const applyPreset = (p: PeriodPreset) => {
    setPreset(p);
    const now = new Date();
    const end = todayISO();
    if (p === 'today') {
      setStartDate(end);
      setEndDate(end);
    } else if (p === '7d') {
      const d = new Date(now);
      d.setDate(d.getDate() - 6);
      setStartDate(d.toISOString().slice(0, 10));
      setEndDate(end);
    } else if (p === 'month') {
      setStartDate(`${end.slice(0, 7)}-01`);
      setEndDate(end);
    } else if (p === '90d') {
      const d = new Date(now);
      d.setDate(d.getDate() - 89);
      setStartDate(d.toISOString().slice(0, 10));
      setEndDate(end);
    }
  };

  const loadDashboard = useCallback(async () => {
    setLoading(true);
    try {
      const res = await apiFetch<DashboardData>(
        `/api/dashboard?startDate=${encodeURIComponent(startDate)}&endDate=${encodeURIComponent(endDate)}`
      );
      setData(res);
    } catch (err) {
      notify('error', err instanceof Error ? err.message : 'Erro ao carregar indicadores.');
    } finally {
      setLoading(false);
    }
  }, [startDate, endDate, notify]);

  useEffect(() => {
    loadDashboard();
  }, [loadDashboard, dataRevision]);

  const kpis = data?.kpis;

  return (
    <div className="space-y-6">
      {/* Header & Period Filter */}
      <div className="bg-white border border-slate-200 rounded-lg p-4 flex flex-col xl:flex-row xl:items-center xl:justify-between gap-4">
        <div>
          <h1 className="font-display text-lg font-semibold text-slate-900">
            Painel Operacional do Armazém
          </h1>
          <p className="text-xs text-slate-500 mt-0.5">
            Indicadores calculados em tempo real com base nas movimentações confirmadas · Período:{' '}
            <span className="font-mono text-slate-700">
              {formatDateBR(startDate)} a {formatDateBR(endDate)}
            </span>
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <div className="flex items-center gap-1 p-1 bg-slate-100 rounded-md">
            {(
              [
                ['today', 'Hoje'],
                ['7d', '7 dias'],
                ['month', 'Este mês'],
                ['90d', '90 dias'],
                ['custom', 'Personalizado'],
              ] as Array<[PeriodPreset, string]>
            ).map(([key, label]) => (
              <button
                key={key}
                type="button"
                onClick={() => applyPreset(key)}
                className={`px-3 py-1.5 text-xs font-medium rounded transition-colors whitespace-nowrap ${
                  preset === key
                    ? 'bg-white text-slate-900 shadow-sm'
                    : 'text-slate-600 hover:text-slate-900'
                }`}
              >
                {label}
              </button>
            ))}
          </div>

          {preset === 'custom' && (
            <div className="flex items-center gap-2">
              <input
                type="date"
                value={startDate}
                onChange={(e) => setStartDate(e.target.value)}
                className="px-2.5 py-1.5 text-xs border border-slate-300 rounded-md font-mono"
              />
              <span className="text-xs text-slate-400">até</span>
              <input
                type="date"
                value={endDate}
                onChange={(e) => setEndDate(e.target.value)}
                className="px-2.5 py-1.5 text-xs border border-slate-300 rounded-md font-mono"
              />
            </div>
          )}

          <button
            type="button"
            onClick={loadDashboard}
            className="px-3 py-1.5 text-xs font-medium text-slate-700 bg-white border border-slate-300 rounded-md hover:bg-slate-50 flex items-center gap-1.5 whitespace-nowrap"
          >
            <RefreshCw className={`w-3.5 h-3.5 ${loading ? 'animate-spin' : ''}`} />
            <span>Atualizar</span>
          </button>
        </div>
      </div>

      {/* Quick Actions */}
      <div className="grid grid-cols-2 lg:grid-cols-4 gap-3">
        <button
          type="button"
          onClick={() => onNavigate('entries')}
          className="bg-white border border-slate-200 hover:border-blue-600 rounded-lg p-3.5 flex items-center gap-3 text-left transition-colors"
        >
          <div className="w-9 h-9 rounded-md bg-blue-50 text-blue-700 flex items-center justify-center shrink-0">
            <ArrowDownToLine className="w-4 h-4" />
          </div>
          <div className="min-w-0">
            <p className="text-sm font-semibold text-slate-900 truncate">Lançar Entradas</p>
            <p className="text-xs text-slate-500 truncate">Individual ou colagem Excel</p>
          </div>
        </button>

        <button
          type="button"
          onClick={() => onNavigate('exits')}
          className="bg-white border border-slate-200 hover:border-blue-600 rounded-lg p-3.5 flex items-center gap-3 text-left transition-colors"
        >
          <div className="w-9 h-9 rounded-md bg-slate-100 text-slate-700 flex items-center justify-center shrink-0">
            <ArrowUpFromLine className="w-4 h-4" />
          </div>
          <div className="min-w-0">
            <p className="text-sm font-semibold text-slate-900 truncate">Lançar Saídas FEFO</p>
            <p className="text-xs text-slate-500 truncate">Baixa em massa com validação</p>
          </div>
        </button>

        <button
          type="button"
          onClick={() => onNavigate('products')}
          className="bg-white border border-slate-200 hover:border-blue-600 rounded-lg p-3.5 flex items-center gap-3 text-left transition-colors"
        >
          <div className="w-9 h-9 rounded-md bg-slate-100 text-slate-700 flex items-center justify-center shrink-0">
            <Package className="w-4 h-4" />
          </div>
          <div className="min-w-0">
            <p className="text-sm font-semibold text-slate-900 truncate">Cadastrar Produtos</p>
            <p className="text-xs text-slate-500 truncate">Grade Excel e fator por caixa</p>
          </div>
        </button>

        <button
          type="button"
          onClick={() => onNavigate('map')}
          className="bg-white border border-slate-200 hover:border-blue-600 rounded-lg p-3.5 flex items-center gap-3 text-left transition-colors"
        >
          <div className="w-9 h-9 rounded-md bg-slate-100 text-slate-700 flex items-center justify-center shrink-0">
            <MapPin className="w-4 h-4" />
          </div>
          <div className="min-w-0">
            <p className="text-sm font-semibold text-slate-900 truncate">Mapa de Paletes</p>
            <p className="text-xs text-slate-500 truncate">
              {kpis ? `${formatQty(kpis.activePalletsCount ?? 0, 0)} palete(s) ativos` : 'Paletes com saldo em estoque'}
            </p>
          </div>
        </button>
      </div>

      {/* KPI Grid */}
      <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-4 gap-3">
        <KpiCard label="Produtos cadastrados" value={kpis ? formatQty(kpis.totalProducts, 0) : '-'} />
        <KpiCard label="Produtos com estoque" value={kpis ? formatQty(kpis.productsWithStock, 0) : '-'} tone="emerald" />
        <KpiCard label="Produtos sem estoque" value={kpis ? formatQty(kpis.productsWithoutStock, 0) : '-'} tone={kpis && kpis.productsWithoutStock > 0 ? 'amber' : 'neutral'} />
        <KpiCard
          label="Abaixo do mínimo"
          value={kpis ? formatQty(kpis.productsBelowMin, 0) : '-'}
          tone={kpis && kpis.productsBelowMin > 0 ? 'amber' : 'neutral'}
        />
        <KpiCard
          label="Estoque Normal"
          value={kpis ? `${formatQty(kpis.totalStockBoxes)} CX` : '-'}
          subtext={kpis && kpis.totalStockUnits !== undefined ? `Total: ${formatQty(kpis.totalStockUnits, 0)} UN` : undefined}
          tone="blue"
        />
        <KpiCard
          label="Estoque GDA"
          value={kpis ? `${formatQty(kpis.resaleStockBoxes ?? 0)} CX` : '-'}
          subtext={kpis && kpis.resaleStockUnits !== undefined ? `Total: ${formatQty(kpis.resaleStockUnits, 0)} UN` : undefined}
          tone={kpis && (kpis.resaleStockBoxes ?? 0) > 0 ? 'indigo' : 'neutral'}
        />
        <KpiCard
          label="Estoque Impróprios"
          value={kpis ? `${formatQty(kpis.improperStockBoxes)} CX` : '-'}
          subtext={kpis && kpis.improperStockUnits !== undefined ? `Total: ${formatQty(kpis.improperStockUnits, 0)} UN` : undefined}
          tone={kpis && kpis.improperStockBoxes > 0 ? 'amber' : 'neutral'}
        />
        <KpiCard
          label="Paletes ativos"
          value={kpis ? formatQty(kpis.activePalletsCount ?? 0, 0) : '-'}
          subtext="Com saldo em estoque"
          tone="blue"
        />

        <KpiCard
          label="Próx. do vencimento"
          value={kpis ? `${formatQty(kpis.expiringSoonCount, 0)} lotes` : '-'}
          tone={kpis && kpis.expiringSoonCount > 0 ? 'amber' : 'neutral'}
        />
        <KpiCard
          label="Lotes vencidos"
          value={kpis ? `${formatQty(kpis.expiredCount, 0)} lotes` : '-'}
          tone={kpis && kpis.expiredCount > 0 ? 'red' : 'neutral'}
        />
        <KpiCard
          label="Entradas no período"
          value={kpis ? `${formatQty(kpis.entriesInPeriodQty)} CX` : '-'}
          tone="emerald"
        />
        <KpiCard
          label="Saídas no período"
          value={kpis ? `${formatQty(kpis.exitsInPeriodQty)} CX` : '-'}
          tone="neutral"
        />
      </div>

      {/* Charts Row */}
      <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
        <div className="bg-white border border-slate-200 rounded-lg p-5">
          <div className="mb-4">
            <h3 className="font-display text-sm font-semibold text-slate-900">
              Entradas e Saídas por Período (CX)
            </h3>
            <p className="text-xs text-slate-500">Volume diário convertido em caixas no intervalo selecionado</p>
          </div>
          <div className="h-64">
            {data && data.charts.movementsByDay.length > 0 ? (
              <ResponsiveContainer width="100%" height="100%">
                <AreaChart data={data.charts.movementsByDay}>
                  <CartesianGrid strokeDasharray="3 3" stroke="#e2e8f0" />
                  <XAxis dataKey="label" tick={{ fontSize: 11, fill: '#64748b' }} />
                  <YAxis tick={{ fontSize: 11, fill: '#64748b' }} />
                  <Tooltip
                    contentStyle={{ fontSize: 12, borderRadius: 6, borderColor: '#e2e8f0' }}
                    formatter={(val: unknown) => `${formatQty(Number(val))} CX`}
                  />
                  <Legend wrapperStyle={{ fontSize: 12 }} />
                  <Area type="monotone" dataKey="entries" name="Entradas (CX)" stroke="#16a34a" fill="#dcfce7" strokeWidth={2} />
                  <Area type="monotone" dataKey="exits" name="Saídas (CX)" stroke="#1d4ed8" fill="#dbeafe" strokeWidth={2} />
                </AreaChart>
              </ResponsiveContainer>
            ) : (
              <div className="h-full flex items-center justify-center text-xs text-slate-400">
                Sem movimentações registradas no período selecionado.
              </div>
            )}
          </div>
        </div>

        <div className="bg-white border border-slate-200 rounded-lg p-5">
          <div className="mb-4">
            <h3 className="font-display text-sm font-semibold text-slate-900">
              Produtos com Maior Movimentação
            </h3>
            <p className="text-xs text-slate-500">Entradas + saídas em caixas no período</p>
          </div>
          <div className="h-64">
            {data && data.charts.topMovedProducts.length > 0 ? (
              <ResponsiveContainer width="100%" height="100%">
                <BarChart data={data.charts.topMovedProducts} layout="vertical" margin={{ left: 10, right: 16 }}>
                  <CartesianGrid strokeDasharray="3 3" stroke="#e2e8f0" />
                  <XAxis type="number" tick={{ fontSize: 11, fill: '#64748b' }} />
                  <YAxis
                    dataKey="name"
                    type="category"
                    width={120}
                    tick={{ fontSize: 11, fill: '#334155' }}
                    tickFormatter={(v: string) => (v.length > 18 ? `${v.slice(0, 18)}…` : v)}
                  />
                  <Tooltip
                    contentStyle={{ fontSize: 12, borderRadius: 6, borderColor: '#e2e8f0' }}
                    formatter={(val: unknown) => `${formatQty(Number(val))} CX`}
                  />
                  <Legend wrapperStyle={{ fontSize: 11 }} />
                  <Bar dataKey="entries" name="Entradas" fill="#16a34a" />
                  <Bar dataKey="exits" name="Saídas" fill="#1d4ed8" />
                </BarChart>
              </ResponsiveContainer>
            ) : (
              <div className="h-full flex items-center justify-center text-xs text-slate-400">
                Nenhuma movimentação por produto no período.
              </div>
            )}
          </div>
        </div>
      </div>

      {/* Recent Movements */}
      <div className="bg-white border border-slate-200 rounded-lg overflow-hidden">
          <div className="px-5 py-4 border-b border-slate-200 flex items-center justify-between">
            <div>
              <h3 className="font-display text-sm font-semibold text-slate-900">
                Últimas Movimentações Realizadas
              </h3>
              <p className="text-xs text-slate-500">Histórico recente de entradas e saídas</p>
            </div>
            <button
              type="button"
              onClick={() => onNavigate('reports')}
              className="text-xs font-medium text-blue-700 hover:text-blue-800 whitespace-nowrap"
            >
              Ver relatório completo
            </button>
          </div>
          <div className="overflow-x-auto">
            <table className="w-full text-xs">
              <thead className="bg-slate-50 border-b border-slate-200 text-slate-600">
                <tr>
                  <th className="py-2.5 px-3 text-left font-semibold">Data</th>
                  <th className="py-2.5 px-3 text-left font-semibold">Operação</th>
                  <th className="py-2.5 px-3 text-left font-semibold">Produto</th>
                  <th className="py-2.5 px-3 text-right font-semibold">Qtd. Orig.</th>
                  <th className="py-2.5 px-3 text-right font-semibold">Conv. (CX)</th>
                  <th className="py-2.5 px-3 text-left font-semibold">Nº Palete</th>
                  <th className="py-2.5 px-3 text-left font-semibold">NF</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100">
                {!data || data.recentMovements.length === 0 ? (
                  <tr>
                    <td colSpan={7} className="py-10 text-center text-slate-400">
                      Nenhuma movimentação registrada ainda. Comece cadastrando produtos e lançando entradas.
                    </td>
                  </tr>
                ) : (
                  data.recentMovements.map((m) => (
                    <tr key={`${m.direction}_${m.id}`} className={`hover:bg-slate-50 ${m.status === 'Estornada' ? 'opacity-50 line-through' : ''}`}>
                      <td className="py-2.5 px-3 font-mono tabular-nums whitespace-nowrap">{formatDateBR(m.date)}</td>
                      <td className="py-2.5 px-3 whitespace-nowrap">
                        <span
                          className={`font-medium ${
                            m.direction === 'Entrada' ? 'text-emerald-700' : 'text-blue-700'
                          }`}
                        >
                          {m.direction}
                        </span>
                        <span className="text-slate-400"> · {m.type}</span>
                        {m.stockPool && m.stockPool !== 'normal' && (
                          <span
                            className={`ml-1 text-[10px] font-semibold ${
                              m.stockPool === 'resale' ? 'text-indigo-700' : 'text-amber-700'
                            }`}
                          >
                            ({getStockPoolShortLabel(m.stockPool)})
                          </span>
                        )}
                      </td>
                      <td className="py-2.5 px-3 font-medium text-slate-900 max-w-[240px] truncate">{m.productName}</td>
                      <td className="py-2.5 px-3 text-right font-mono tabular-nums whitespace-nowrap">
                        {formatQty(m.originalQty)} {m.unitUsed}
                      </td>
                      <td className="py-2.5 px-3 text-right font-mono font-semibold tabular-nums whitespace-nowrap">
                        {formatQty(m.convertedQty)} CX
                      </td>
                      <td className="py-2.5 px-3 font-mono whitespace-nowrap">{formatPalletLabel(m.positionCode)}</td>
                      <td className="py-2.5 px-3 font-mono text-slate-600 whitespace-nowrap">{m.invoiceNumber || '-'}</td>
                    </tr>
                  ))
                )}
              </tbody>
            </table>
          </div>
        </div>
    </div>
  );
}

function KpiCard({
  label,
  value,
  subtext,
  tone = 'neutral',
}: {
  label: string;
  value: string;
  subtext?: string;
  tone?: 'neutral' | 'blue' | 'emerald' | 'amber' | 'red' | 'indigo';
}) {
  const valueClass =
    tone === 'blue'
      ? 'text-blue-700'
      : tone === 'emerald'
      ? 'text-emerald-700'
      : tone === 'amber'
      ? 'text-amber-700'
      : tone === 'red'
      ? 'text-red-700'
      : tone === 'indigo'
      ? 'text-indigo-700'
      : 'text-slate-900';

  return (
    <div className="bg-white border border-slate-200 rounded-lg px-4 py-3.5">
      <p className="text-xs text-slate-500 truncate">{label}</p>
      <p className={`font-mono text-xl font-semibold tabular-nums mt-1 ${valueClass}`}>{value}</p>
      {subtext && <p className="font-mono text-[11px] text-slate-400 tabular-nums mt-0.5 truncate">{subtext}</p>}
    </div>
  );
}
