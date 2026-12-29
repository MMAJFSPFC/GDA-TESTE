import React, { useState, useEffect, useCallback } from 'react';
import {
  AlertTriangle,
  CheckCircle2,
  Clock,
  Eye,
  RefreshCw,
  ShieldCheck,
  Trash2,
  X,
  History,
} from 'lucide-react';
import { apiFetch } from '../utils/api';
import { useAuth } from '../context/AuthContext';
import {
  formatBoxesAndUnits,
  formatDateBR,
  formatDateTimeBR,
  formatPalletLabel,
  formatQty,
} from '../utils/formatters';
import { getStockPoolLabel } from '../utils/productIdentification';
import type {
  EntryConferenceCounts,
  EntryConferenceDetail,
  EntryConferenceStatus,
  EntryConferenceSummary,
} from '../types/wms';

interface EntryResolutionPanelProps {
  initialScope?: 'resolution' | 'queue' | 'completed' | 'all';
  onResolved: () => void;
}

function statusToneClass(status: EntryConferenceStatus): string {
  switch (status) {
    case 'PENDENTE DE RESOLUÇÃO':
      return 'bg-red-50 text-red-800 border-red-200';
    case 'AGUARDANDO RECONFERÊNCIA':
      return 'bg-amber-50 text-amber-800 border-amber-200';
    case 'EM CONFERÊNCIA':
      return 'bg-blue-50 text-blue-800 border-blue-200';
    case 'CONCLUÍDA':
      return 'bg-emerald-50 text-emerald-800 border-emerald-200';
    default:
      return 'bg-slate-100 text-slate-800 border-slate-300';
  }
}

export function EntryResolutionPanel({ initialScope = 'all', onResolved }: EntryResolutionPanelProps) {
  const { user, notify, dataRevision } = useAuth();
  const canResolve = user?.role === 'admin' || user?.role === 'operador';
  const isAdmin = user?.role === 'admin';

  const [scope, setScope] = useState<'resolution' | 'queue' | 'completed' | 'all'>(initialScope);
  const [search, setSearch] = useState('');
  const [loading, setLoading] = useState(true);
  const [conferences, setConferences] = useState<EntryConferenceSummary[]>([]);
  const [counts, setCounts] = useState<EntryConferenceCounts>({
    awaitingConference: 0,
    inConference: 0,
    awaitingReconference: 0,
    pendingResolution: 0,
    completed: 0,
    queueTotal: 0,
  });

  // Detail & resolution modal state
  const [selectedDetail, setSelectedDetail] = useState<EntryConferenceDetail | null>(null);
  const [loadingDetail, setLoadingDetail] = useState(false);
  const [decisions, setDecisions] = useState<Record<string, 'xml' | 'conferente'>>({});
  const [notesByItem, setNotesByItem] = useState<Record<string, string>>({});
  const [resolving, setResolving] = useState(false);

  const loadList = useCallback(async () => {
    setLoading(true);
    try {
      const qs = new URLSearchParams({ scope });
      if (search.trim()) qs.set('q', search.trim());
      const res = await apiFetch<{
        counts: EntryConferenceCounts;
        conferences: EntryConferenceSummary[];
      }>(`/api/entry-conferences?${qs.toString()}`);
      setCounts(res.counts);
      setConferences(res.conferences);
    } catch (err) {
      notify('error', err instanceof Error ? err.message : 'Erro ao carregar conferências de entrada.');
    } finally {
      setLoading(false);
    }
  }, [scope, search, notify]);

  useEffect(() => {
    void loadList();
  }, [loadList, dataRevision]);

  const openDetail = async (id: string) => {
    setLoadingDetail(true);
    try {
      const res = await apiFetch<{ conference: EntryConferenceDetail }>(`/api/entry-conferences/${id}`);
      setSelectedDetail(res.conference);
      const initDecisions: Record<string, 'xml' | 'conferente'> = {};
      const initNotes: Record<string, string> = {};
      for (const it of res.conference.items) {
        if (it.resolutionChoice) {
          initDecisions[it.itemId] = it.resolutionChoice;
        }
        if (it.resolutionNote) {
          initNotes[it.itemId] = it.resolutionNote;
        }
      }
      setDecisions(initDecisions);
      setNotesByItem(initNotes);
    } catch (err) {
      notify('error', err instanceof Error ? err.message : 'Erro ao carregar detalhes da conferência.');
    } finally {
      setLoadingDetail(false);
    }
  };

  const handleResolveSubmit = async () => {
    if (!selectedDetail || !canResolve) return;
    const divergentItems = selectedDetail.items.filter((it) => it.divergent);
    const missing = divergentItems.filter((it) => !decisions[it.itemId]);
    if (missing.length > 0) {
      notify(
        'error',
        `Escolha a decisão ("Confirmar Quantidade da Nota" ou "Confirmar Quantidade do Conferente") para todos os ${missing.length} item(ns) divergente(s).`
      );
      return;
    }

    setResolving(true);
    try {
      await apiFetch(`/api/entry-conferences/${selectedDetail.id}/resolve`, {
        method: 'POST',
        body: JSON.stringify({
          decisions: divergentItems.map((it) => ({
            itemId: it.itemId,
            choice: decisions[it.itemId],
            note: (notesByItem[it.itemId] ?? '').trim(),
          })),
        }),
      });
      notify(
        'success',
        `NF ${selectedDetail.invoiceNumber} resolvida e efetivada no ${getStockPoolLabel(selectedDetail.stockPool)} com sucesso!`
      );
      setSelectedDetail(null);
      void loadList();
      onResolved();
    } catch (err) {
      notify('error', err instanceof Error ? err.message : 'Erro ao efetivar resolução administrativa.');
    } finally {
      setResolving(false);
    }
  };

  const handleDeletePending = async (conf: EntryConferenceSummary) => {
    if (!isAdmin || conf.committed) return;
    if (
      !window.confirm(
        `Cancelar a conferência pendente da NF ${conf.invoiceNumber}? Nenhum saldo foi movimentado ainda.`
      )
    ) {
      return;
    }
    try {
      await apiFetch(`/api/entry-conferences/${conf.id}`, { method: 'DELETE' });
      notify('success', `Conferência pendente da NF ${conf.invoiceNumber} cancelada.`);
      void loadList();
      onResolved();
    } catch (err) {
      notify('error', err instanceof Error ? err.message : 'Erro ao cancelar conferência.');
    }
  };

  const divergentItemsInModal = selectedDetail?.items.filter((it) => it.divergent) ?? [];
  const allDivergentDecided =
    divergentItemsInModal.length > 0 && divergentItemsInModal.every((it) => Boolean(decisions[it.itemId]));

  return (
    <div className="space-y-4">
      {/* Status Filter Bar */}
      <div className="bg-white border border-slate-200 rounded-lg p-4 space-y-3">
        <div className="flex flex-col lg:flex-row lg:items-center justify-between gap-3">
          <div>
            <h2 className="font-display text-sm font-semibold text-slate-900 flex items-center gap-2">
              <ShieldCheck className="w-4 h-4 text-blue-700" />
              <span>Acompanhamento de Conferências & Resolução de Divergências</span>
            </h2>
            <p className="text-xs text-slate-500 mt-0.5">
              Notas em <strong className="text-red-700">PENDENTE DE RESOLUÇÃO</strong> exigem decisão administrativa antes de entrar no estoque.
            </p>
          </div>
          <div className="flex items-center gap-2">
            <input
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder="Buscar NF, fornecedor, estoque..."
              className="px-3 py-1.5 text-xs border border-slate-300 rounded-md w-56"
            />
            <button
              type="button"
              onClick={() => void loadList()}
              className="p-2 text-slate-600 hover:text-slate-900 border border-slate-300 rounded-md bg-white hover:bg-slate-50"
              title="Atualizar lista"
            >
              <RefreshCw className="w-3.5 h-3.5" />
            </button>
          </div>
        </div>

        <div className="flex flex-wrap gap-1.5">
          <button
            type="button"
            onClick={() => setScope('resolution')}
            className={`px-3 py-1.5 text-xs font-semibold rounded-md border transition-colors ${
              scope === 'resolution'
                ? 'bg-red-700 text-white border-red-700'
                : 'bg-red-50/70 text-red-800 border-red-200 hover:bg-red-100'
            }`}
          >
            Pendentes de Resolução ({counts.pendingResolution})
          </button>
          <button
            type="button"
            onClick={() => setScope('queue')}
            className={`px-3 py-1.5 text-xs font-medium rounded-md border transition-colors ${
              scope === 'queue'
                ? 'bg-blue-700 text-white border-blue-700'
                : 'bg-white text-slate-700 border-slate-300 hover:bg-slate-50'
            }`}
          >
            Na Fila de Conferência ({counts.queueTotal})
          </button>
          <button
            type="button"
            onClick={() => setScope('completed')}
            className={`px-3 py-1.5 text-xs font-medium rounded-md border transition-colors ${
              scope === 'completed'
                ? 'bg-emerald-700 text-white border-emerald-700'
                : 'bg-white text-slate-700 border-slate-300 hover:bg-slate-50'
            }`}
          >
            Concluídas ({counts.completed})
          </button>
          <button
            type="button"
            onClick={() => setScope('all')}
            className={`px-3 py-1.5 text-xs font-medium rounded-md border transition-colors ${
              scope === 'all'
                ? 'bg-slate-900 text-white border-slate-900'
                : 'bg-white text-slate-700 border-slate-300 hover:bg-slate-50'
            }`}
          >
            Todas ({counts.queueTotal + counts.pendingResolution + counts.completed})
          </button>
        </div>
      </div>

      {/* Table */}
      <div className="bg-white border border-slate-200 rounded-lg overflow-hidden">
        <div className="overflow-x-auto">
          <table className="w-full text-xs">
            <thead className="bg-slate-50 border-b border-slate-200 text-slate-600">
              <tr>
                <th className="py-2.5 px-3 text-left font-semibold">Nota Fiscal</th>
                <th className="py-2.5 px-3 text-left font-semibold">Emissão</th>
                <th className="py-2.5 px-3 text-left font-semibold">Fornecedor</th>
                <th className="py-2.5 px-3 text-left font-semibold">Estoque de Destino</th>
                <th className="py-2.5 px-3 text-right font-semibold">Itens</th>
                <th className="py-2.5 px-3 text-left font-semibold">Conferente / Resp.</th>
                <th className="py-2.5 px-3 text-left font-semibold">Status</th>
                <th className="py-2.5 px-3 text-right font-semibold">Ação</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100">
              {loading ? (
                <tr>
                  <td colSpan={8} className="py-8 text-center text-slate-400">
                    Carregando conferências...
                  </td>
                </tr>
              ) : conferences.length === 0 ? (
                <tr>
                  <td colSpan={8} className="py-10 text-center text-slate-400">
                    Nenhuma conferência encontrada para este filtro.
                  </td>
                </tr>
              ) : (
                conferences.map((c) => (
                  <tr key={c.id} className={c.status === 'PENDENTE DE RESOLUÇÃO' ? 'bg-red-50/40' : 'hover:bg-slate-50'}>
                    <td className="py-2.5 px-3 font-mono font-semibold text-slate-900 whitespace-nowrap">
                      NF {c.invoiceNumber}
                      {c.pendingFlag === 'FALTA CONFERÊNCIA' && (
                        <div className="text-[10px] font-semibold text-amber-700 mt-0.5">FALTA CONFERÊNCIA</div>
                      )}
                    </td>
                    <td className="py-2.5 px-3 font-mono tabular-nums whitespace-nowrap">{formatDateBR(c.issueDate)}</td>
                    <td className="py-2.5 px-3 max-w-[220px] truncate" title={c.supplierName}>
                      {c.supplierName || '-'}
                    </td>
                    <td className="py-2.5 px-3 whitespace-nowrap font-medium text-slate-800">{c.stockPoolLabel}</td>
                    <td className="py-2.5 px-3 text-right font-mono tabular-nums whitespace-nowrap">
                      {c.itemsCount}
                      {c.divergentCount > 0 && (
                        <span className="ml-1.5 text-red-700 font-semibold">({c.divergentCount} div.)</span>
                      )}
                    </td>
                    <td className="py-2.5 px-3 text-slate-600">
                      <div>{c.reconferenceFinishedByName || c.firstConferenceFinishedByName || c.conferenceStartedByName || '-'}</div>
                      <div className="text-[11px] text-slate-400 font-mono">{formatDateTimeBR(c.updatedAt)}</div>
                    </td>
                    <td className="py-2.5 px-3 whitespace-nowrap">
                      <span
                        className={`inline-block px-2 py-0.5 text-[11px] font-semibold border rounded ${statusToneClass(
                          c.status
                        )}`}
                      >
                        {c.status}
                      </span>
                    </td>
                    <td className="py-2.5 px-3 text-right whitespace-nowrap">
                      <div className="inline-flex items-center gap-1.5">
                        <button
                          type="button"
                          onClick={() => void openDetail(c.id)}
                          disabled={loadingDetail}
                          className={`px-2.5 py-1 text-xs font-semibold rounded inline-flex items-center gap-1 ${
                            c.status === 'PENDENTE DE RESOLUÇÃO' && canResolve
                              ? 'bg-red-700 text-white hover:bg-red-800'
                              : 'text-blue-700 bg-blue-50 hover:bg-blue-100'
                          }`}
                        >
                          <Eye className="w-3.5 h-3.5" />
                          <span>{c.status === 'PENDENTE DE RESOLUÇÃO' && canResolve ? 'Resolver' : 'Detalhes'}</span>
                        </button>
                        {isAdmin && !c.committed && (
                          <button
                            type="button"
                            onClick={() => void handleDeletePending(c)}
                            title="Cancelar conferência pendente"
                            className="p-1.5 text-slate-400 hover:text-red-600 rounded"
                          >
                            <Trash2 className="w-3.5 h-3.5" />
                          </button>
                        )}
                      </div>
                    </td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </div>
      </div>

      {/* Resolution / Detail Modal */}
      {selectedDetail && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/60 p-4">
          <div className="w-full max-w-5xl max-h-[92vh] bg-white rounded-lg border border-slate-200 shadow-2xl flex flex-col overflow-hidden">
            {/* Modal Header */}
            <div className="px-5 py-3.5 border-b border-slate-200 flex items-center justify-between bg-slate-50 shrink-0">
              <div>
                <h3 className="font-display text-sm font-bold text-slate-900 flex items-center gap-2">
                  <span>
                    NF {selectedDetail.invoiceNumber} — {selectedDetail.supplierName || 'Fornecedor não informado'}
                  </span>
                  <span
                    className={`px-2 py-0.5 text-[11px] font-semibold border rounded ${statusToneClass(
                      selectedDetail.status
                    )}`}
                  >
                    {selectedDetail.status}
                  </span>
                </h3>
                <p className="text-xs text-slate-500 mt-0.5">
                  Destino: <strong className="text-slate-800">{selectedDetail.stockPoolLabel}</strong> · Emissão:{' '}
                  {formatDateBR(selectedDetail.issueDate)} · Criada por {selectedDetail.createdByName} em{' '}
                  {formatDateTimeBR(selectedDetail.createdAt)}
                </p>
              </div>
              <button
                type="button"
                onClick={() => setSelectedDetail(null)}
                className="p-1.5 text-slate-400 hover:text-slate-700 rounded"
              >
                <X className="w-5 h-5" />
              </button>
            </div>

            {/* Modal Body */}
            <div className="flex-1 overflow-y-auto p-5 space-y-5">
              {selectedDetail.status === 'PENDENTE DE RESOLUÇÃO' && (
                <div className="p-3.5 rounded-md bg-red-50 border border-red-200 text-xs text-red-900 flex items-start gap-2.5">
                  <AlertTriangle className="w-4 h-4 text-red-600 shrink-0 mt-0.5" />
                  <div className="space-y-1">
                    <p className="font-semibold">
                      Divergência mantida após reconferência — Nenhum item desta nota entrou no estoque ainda.
                    </p>
                    <p>
                      Para cada produto divergente abaixo, escolha entre{' '}
                      <strong>CONFIRMAR QUANTIDADE DA NOTA</strong> ou{' '}
                      <strong>CONFIRMAR QUANTIDADE DO CONFERENTE</strong>. Ao salvar, toda a nota será efetivada de forma atômica no{' '}
                      <strong>{selectedDetail.stockPoolLabel}</strong>.
                    </p>
                  </div>
                </div>
              )}

              {/* Items Comparison Table */}
              <div className="border border-slate-200 rounded-md overflow-hidden">
                <div className="overflow-x-auto">
                  <table className="w-full text-xs border-collapse">
                    <thead className="bg-slate-50 border-b border-slate-200 text-slate-600">
                      <tr>
                        <th className="py-2 px-3 text-left font-semibold">Produto / EAN</th>
                        <th className="py-2 px-3 text-right font-semibold">Qtd. XML</th>
                        <th className="py-2 px-3 text-right font-semibold">Qtd. Conferente</th>
                        <th className="py-2 px-3 text-right font-semibold">Diferença</th>
                        <th className="py-2 px-3 text-left font-semibold">Palete / Lote</th>
                        <th className="py-2 px-3 text-left font-semibold">Situação / Resolução</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-slate-200">
                      {selectedDetail.items.map((it) => {
                        const xmlUnits = Number(it.xmlConvertedUnits ?? 0);
                        const confUnits = Number(it.countedUnits ?? 0);
                        const diffUnits = Number((confUnits - xmlUnits).toFixed(4));
                        const choice = decisions[it.itemId] ?? it.resolutionChoice ?? null;

                        return (
                          <tr key={it.itemId} className={it.divergent ? 'bg-red-50/40' : 'hover:bg-slate-50'}>
                            <td className="py-2.5 px-3">
                              <div className="font-semibold text-slate-900">{it.productName}</div>
                              <div className="font-mono text-[11px] text-slate-500 flex flex-wrap items-center gap-x-2 gap-y-0.5">
                                {it.invoiceNumber && (
                                  <span className="px-1.5 py-0.5 rounded bg-slate-100 border border-slate-200 text-slate-700 font-semibold">
                                    NF {it.invoiceNumber}
                                  </span>
                                )}
                                <span>EAN: {it.ean || '-'} · Cód: {it.entryCode || '-'}</span>
                              </div>
                            </td>
                            <td className="py-2.5 px-3 text-right font-mono tabular-nums whitespace-nowrap">
                              <div className="font-semibold text-slate-900">
                                {formatQty(it.xmlQty ?? 0)} {it.xmlUnit}
                              </div>
                              <div className="text-[11px] text-slate-500">
                                {formatBoxesAndUnits(xmlUnits, it.qtyPerBox, it.stockUnit, it.entryUnit, false)}
                              </div>
                            </td>
                            <td className="py-2.5 px-3 text-right font-mono tabular-nums whitespace-nowrap">
                              <div className="font-semibold text-blue-800">
                                {formatQty(it.countedQty)} {it.countedUnit}
                              </div>
                              <div className="text-[11px] text-slate-500">
                                {formatBoxesAndUnits(confUnits, it.qtyPerBox, it.stockUnit, it.entryUnit, false)}
                              </div>
                            </td>
                            <td
                              className={`py-2.5 px-3 text-right font-mono font-semibold tabular-nums whitespace-nowrap ${
                                Math.abs(diffUnits) > 1e-5 ? 'text-red-700' : 'text-emerald-700'
                              }`}
                            >
                              {Math.abs(diffUnits) <= 1e-5
                                ? '0 (OK)'
                                : `${diffUnits > 0 ? '+' : ''}${formatQty(diffUnits)} ${it.entryUnit}`}
                            </td>
                            <td className="py-2.5 px-3 font-mono text-[11px] whitespace-nowrap">
                              <div>{formatPalletLabel(it.positionCode)}</div>
                              {it.lotNumber && <div className="text-slate-500">Lote: {it.lotNumber}</div>}
                            </td>
                            <td className="py-2.5 px-3">
                              {!it.divergent ? (
                                <span className="inline-flex items-center gap-1 text-emerald-700 font-semibold">
                                  <CheckCircle2 className="w-3.5 h-3.5" />
                                  <span>Conferido sem divergência</span>
                                </span>
                              ) : selectedDetail.status === 'PENDENTE DE RESOLUÇÃO' && canResolve ? (
                                <div className="space-y-1.5 min-w-[260px]">
                                  <div className="flex flex-col sm:flex-row gap-1.5">
                                    <button
                                      type="button"
                                      onClick={() => setDecisions((prev) => ({ ...prev, [it.itemId]: 'xml' }))}
                                      className={`flex-1 px-2.5 py-1.5 text-[11px] font-semibold rounded border text-center transition-colors ${
                                        choice === 'xml'
                                          ? 'bg-blue-700 text-white border-blue-700'
                                          : 'bg-white text-slate-700 border-slate-300 hover:bg-slate-50'
                                      }`}
                                    >
                                      CONFIRMAR QUANTIDADE DA NOTA
                                    </button>
                                    <button
                                      type="button"
                                      onClick={() => setDecisions((prev) => ({ ...prev, [it.itemId]: 'conferente' }))}
                                      className={`flex-1 px-2.5 py-1.5 text-[11px] font-semibold rounded border text-center transition-colors ${
                                        choice === 'conferente'
                                          ? 'bg-emerald-700 text-white border-emerald-700'
                                          : 'bg-white text-slate-700 border-slate-300 hover:bg-slate-50'
                                      }`}
                                    >
                                      CONFIRMAR QUANTIDADE DO CONFERENTE
                                    </button>
                                  </div>
                                  <input
                                    value={notesByItem[it.itemId] ?? ''}
                                    onChange={(e) =>
                                      setNotesByItem((prev) => ({ ...prev, [it.itemId]: e.target.value }))
                                    }
                                    placeholder="Observação / justificativa da decisão (opcional)"
                                    className="w-full px-2 py-1 text-[11px] border border-slate-300 rounded bg-white"
                                  />
                                </div>
                              ) : selectedDetail.status === 'CONCLUÍDA' ? (
                                <div className="space-y-0.5 text-[11px]">
                                  <div className="font-semibold text-slate-900">
                                    {it.resolutionChoice === 'conferente'
                                      ? 'Confirmada Qtd. do Conferente'
                                      : 'Confirmada Qtd. da Nota (XML)'}
                                  </div>
                                  <div className="text-slate-500">
                                    Efetivado: {formatQty(it.approvedQty ?? 0)} {it.approvedUnit} · por {it.resolvedByName}
                                  </div>
                                  {it.resolutionNote && <div className="text-slate-600">Obs: {it.resolutionNote}</div>}
                                </div>
                              ) : (
                                <span className="text-amber-800 font-medium inline-flex items-center gap-1">
                                  <Clock className="w-3.5 h-3.5" />
                                  <span>Aguardando reconferência</span>
                                </span>
                              )}
                            </td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </div>
              </div>

              {/* Full Conference & Reconference History */}
              <div className="space-y-2">
                <h4 className="font-display text-xs font-semibold text-slate-800 flex items-center gap-1.5">
                  <History className="w-3.5 h-3.5 text-slate-500" />
                  <span>Histórico Completo da Conferência e Reconferência</span>
                </h4>
                <div className="border border-slate-200 rounded-md divide-y divide-slate-100 bg-slate-50/50">
                  {(selectedDetail.history ?? []).map((h) => (
                    <div key={h.eventId} className="px-3.5 py-2 text-xs flex flex-col sm:flex-row sm:items-center justify-between gap-1">
                      <div>
                        <span className="font-semibold text-slate-900">{h.userName}</span>{' '}
                        <span className="text-slate-600">— {h.message}</span>
                      </div>
                      <span className="font-mono text-[11px] text-slate-400 tabular-nums shrink-0">
                        {formatDateTimeBR(h.timestamp)}
                      </span>
                    </div>
                  ))}
                </div>
              </div>
            </div>

            {/* Modal Footer */}
            <div className="px-5 py-3.5 border-t border-slate-200 bg-slate-50 flex items-center justify-between gap-3 shrink-0">
              <div className="text-xs text-slate-500">
                {selectedDetail.committed ? (
                  <span className="text-emerald-700 font-semibold">
                    Efetivada no estoque em {formatDateTimeBR(selectedDetail.committedAt)} por {selectedDetail.committedByName}.
                  </span>
                ) : (
                  <span>Nenhum saldo adicionado ao estoque até a aprovação final.</span>
                )}
              </div>
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  onClick={() => setSelectedDetail(null)}
                  className="px-4 py-2 text-xs font-medium text-slate-700 bg-white border border-slate-300 rounded-md hover:bg-slate-50"
                >
                  Fechar
                </button>
                {selectedDetail.status === 'PENDENTE DE RESOLUÇÃO' && canResolve && <button disabled={resolving} className="px-4 py-2 text-xs font-semibold border rounded-md" onClick={async () => {
                  if (!window.confirm('Enviar novamente ao leitor? Os itens divergentes serão recontados do zero, com histórico preservado.')) return;
                  setResolving(true);
                  try { await apiFetch(`/api/entry-conferences/${selectedDetail.id}/requeue`, {method:'POST',body:JSON.stringify({})}); setSelectedDetail(null); await loadList(); onResolved(); notify('success','Conferência reenviada ao leitor.'); }
                  catch(err) {notify('error',err instanceof Error?err.message:'Erro ao reenviar.');} finally {setResolving(false);}
                }}>Enviar novamente para conferência</button>}
                {selectedDetail.status === 'PENDENTE DE RESOLUÇÃO' && canResolve && (
                  <button
                    type="button"
                    onClick={() => void handleResolveSubmit()}
                    disabled={resolving || !allDivergentDecided}
                    className="px-5 py-2 text-xs font-semibold text-white bg-emerald-700 hover:bg-emerald-800 rounded-md disabled:opacity-50"
                  >
                    {resolving ? 'Efetivando no Estoque...' : 'Aprovar Resolução e Efetivar Entrada no Estoque'}
                  </button>
                )}
              </div>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
