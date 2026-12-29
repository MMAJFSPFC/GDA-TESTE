import React, { useState, useEffect, useCallback, useMemo } from 'react';
import {
  FileCode2,
  Search,
  Eye,
  X,
  CheckCircle2,
  AlertTriangle,
  RotateCcw,
  Layers,
  Filter,
} from 'lucide-react';
import { apiFetch } from '../utils/api';
import { useAuth } from '../context/AuthContext';
import { formatDateBR, formatDateTimeBR, formatPalletLabel, formatQty } from '../utils/formatters';
import type {
  XmlImportSummary,
  XmlInvoiceItemRecord,
  XmlLotTrackingRecord,
} from '../types/wms';

interface XmlImportDetailResponse {
  xmlImport: XmlImportSummary;
  items: XmlInvoiceItemRecord[];
  lotTracking: XmlLotTrackingRecord[];
}

export function XmlImportHistoryPage() {
  const { notify, dataRevision } = useAuth();
  const [imports, setImports] = useState<XmlImportSummary[]>([]);
  const [loading, setLoading] = useState(true);

  // Filters
  const [startDate, setStartDate] = useState('');
  const [endDate, setEndDate] = useState('');
  const [invoiceNumber, setInvoiceNumber] = useState('');
  const [accessKey, setAccessKey] = useState('');
  const [issuer, setIssuer] = useState('');
  const [userName, setUserName] = useState('');
  const [direction, setDirection] = useState<string>('');
  const [status, setStatus] = useState<string>('');

  // Detail modal
  const [selectedDetail, setSelectedDetail] = useState<XmlImportDetailResponse | null>(null);
  const [detailLoading, setDetailLoading] = useState(false);

  const loadImports = useCallback(async () => {
    setLoading(true);
    try {
      const params = new URLSearchParams();
      if (startDate) params.set('startDate', startDate);
      if (endDate) params.set('endDate', endDate);
      if (invoiceNumber.trim()) params.set('invoiceNumber', invoiceNumber.trim());
      if (accessKey.trim()) params.set('accessKey', accessKey.trim());
      if (issuer.trim()) params.set('issuer', issuer.trim());
      if (userName.trim()) params.set('userName', userName.trim());
      if (direction) params.set('direction', direction);
      if (status) params.set('status', status);

      const qs = params.toString();
      const res = await apiFetch<{ imports: XmlImportSummary[] }>(
        `/api/xml-imports${qs ? `?${qs}` : ''}`
      );
      setImports(res.imports);
    } catch (err) {
      notify('error', err instanceof Error ? err.message : 'Erro ao carregar histórico de XML.');
    } finally {
      setLoading(false);
    }
  }, [startDate, endDate, invoiceNumber, accessKey, issuer, userName, direction, status, notify]);

  useEffect(() => {
    loadImports();
  }, [loadImports, dataRevision]);

  const openDetail = async (id: string) => {
    setDetailLoading(true);
    try {
      const res = await apiFetch<XmlImportDetailResponse>(`/api/xml-imports/${id}`);
      setSelectedDetail(res);
    } catch (err) {
      notify('error', err instanceof Error ? err.message : 'Erro ao carregar detalhes do XML.');
    } finally {
      setDetailLoading(false);
    }
  };

  const clearFilters = () => {
    setStartDate('');
    setEndDate('');
    setInvoiceNumber('');
    setAccessKey('');
    setIssuer('');
    setUserName('');
    setDirection('');
    setStatus('');
  };

  const summary = useMemo(() => {
    let confirmed = 0;
    let partialOrError = 0;
    let reversed = 0;
    let totalLots = 0;
    for (const imp of imports) {
      if (imp.status === 'Confirmada') confirmed += 1;
      else if (imp.status === 'Estornada') reversed += 1;
      else partialOrError += 1;
      totalLots += Number(imp.lotsRegistered || 0);
    }
    return { total: imports.length, confirmed, partialOrError, reversed, totalLots };
  }, [imports]);

  const renderStatus = (st: string) => {
    if (st === 'Confirmada') {
      return (
        <span className="inline-flex items-center gap-1 text-emerald-700 font-medium">
          <CheckCircle2 className="w-3.5 h-3.5" />
          <span>Confirmada</span>
        </span>
      );
    }
    if (st === 'Estornada') {
      return (
        <span className="inline-flex items-center gap-1 text-slate-600 font-medium">
          <RotateCcw className="w-3.5 h-3.5" />
          <span>Estornada</span>
        </span>
      );
    }
    if (st === 'Parcial') {
      return (
        <span className="inline-flex items-center gap-1 text-amber-700 font-medium">
          <AlertTriangle className="w-3.5 h-3.5" />
          <span>Parcial</span>
        </span>
      );
    }
    return (
      <span className="inline-flex items-center gap-1 text-red-700 font-medium">
        <AlertTriangle className="w-3.5 h-3.5" />
        <span>{st}</span>
      </span>
    );
  };

  return (
    <div className="space-y-5">
      {/* Header */}
      <div className="bg-white border border-slate-200 rounded-lg p-4 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
        <div>
          <h1 className="font-display text-lg font-semibold text-slate-900 flex items-center gap-2">
            <FileCode2 className="w-5 h-5 text-blue-700" />
            <span>Histórico e Auditoria de Importações XML (NF-e)</span>
          </h1>
          <p className="text-xs text-slate-500 mt-0.5">
            Rastreabilidade completa por chave de acesso de 44 dígitos, lotes importados e preservação histórica após estornos
          </p>
        </div>
      </div>

      {/* KPI Strip */}
      <div className="grid grid-cols-2 lg:grid-cols-5 gap-3">
        <div className="bg-white border border-slate-200 rounded-lg p-3.5">
          <p className="text-xs text-slate-500">Total de NF-e Importadas</p>
          <p className="font-mono text-xl font-semibold text-slate-900 mt-1 tabular-nums">{summary.total}</p>
        </div>
        <div className="bg-white border border-slate-200 rounded-lg p-3.5">
          <p className="text-xs text-emerald-700 font-medium">Confirmadas</p>
          <p className="font-mono text-xl font-semibold text-emerald-700 mt-1 tabular-nums">{summary.confirmed}</p>
        </div>
        <div className="bg-white border border-slate-200 rounded-lg p-3.5">
          <p className="text-xs text-amber-700 font-medium">Parciais / Com Erro</p>
          <p className="font-mono text-xl font-semibold text-amber-700 mt-1 tabular-nums">{summary.partialOrError}</p>
        </div>
        <div className="bg-white border border-slate-200 rounded-lg p-3.5">
          <p className="text-xs text-slate-600 font-medium">Estornadas</p>
          <p className="font-mono text-xl font-semibold text-slate-700 mt-1 tabular-nums">{summary.reversed}</p>
        </div>
        <div className="bg-white border border-slate-200 rounded-lg p-3.5">
          <p className="text-xs text-blue-700 font-medium">Lotes Rastreados</p>
          <p className="font-mono text-xl font-semibold text-blue-700 mt-1 tabular-nums">{summary.totalLots}</p>
        </div>
      </div>

      {/* Filters */}
      <div className="bg-white border border-slate-200 rounded-lg p-4 space-y-3">
        <div className="flex items-center justify-between">
          <span className="text-xs font-semibold text-slate-700 flex items-center gap-1.5">
            <Filter className="w-3.5 h-3.5 text-slate-500" />
            <span>Filtros de Consulta</span>
          </span>
          <button
            type="button"
            onClick={clearFilters}
            className="text-xs text-blue-700 hover:underline font-medium"
          >
            Limpar filtros
          </button>
        </div>

        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3 text-xs">
          <div className="space-y-1">
            <label className="block text-slate-600 font-medium">Importação De</label>
            <input
              type="date"
              value={startDate}
              onChange={(e) => setStartDate(e.target.value)}
              className="w-full px-2.5 py-1.5 font-mono border border-slate-300 rounded-md"
            />
          </div>
          <div className="space-y-1">
            <label className="block text-slate-600 font-medium">Importação Até</label>
            <input
              type="date"
              value={endDate}
              onChange={(e) => setEndDate(e.target.value)}
              className="w-full px-2.5 py-1.5 font-mono border border-slate-300 rounded-md"
            />
          </div>
          <div className="space-y-1">
            <label className="block text-slate-600 font-medium">Número NF</label>
            <div className="relative">
              <Search className="w-3.5 h-3.5 text-slate-400 absolute left-2.5 top-1/2 -translate-y-1/2" />
              <input
                value={invoiceNumber}
                onChange={(e) => setInvoiceNumber(e.target.value)}
                placeholder="Ex: 17744"
                className="w-full pl-8 pr-2.5 py-1.5 font-mono border border-slate-300 rounded-md"
              />
            </div>
          </div>
          <div className="space-y-1">
            <label className="block text-slate-600 font-medium">Chave de Acesso (44 dígitos)</label>
            <input
              value={accessKey}
              onChange={(e) => setAccessKey(e.target.value)}
              placeholder="Parte da chave..."
              className="w-full px-2.5 py-1.5 font-mono border border-slate-300 rounded-md"
            />
          </div>
          <div className="space-y-1">
            <label className="block text-slate-600 font-medium">Emitente / Destinatário</label>
            <input
              value={issuer}
              onChange={(e) => setIssuer(e.target.value)}
              placeholder="Nome ou razão social"
              className="w-full px-2.5 py-1.5 border border-slate-300 rounded-md"
            />
          </div>
          <div className="space-y-1">
            <label className="block text-slate-600 font-medium">Usuário</label>
            <input
              value={userName}
              onChange={(e) => setUserName(e.target.value)}
              placeholder="Nome do usuário"
              className="w-full px-2.5 py-1.5 border border-slate-300 rounded-md"
            />
          </div>
          <div className="space-y-1">
            <label className="block text-slate-600 font-medium">Tipo de Operação</label>
            <select
              value={direction}
              onChange={(e) => setDirection(e.target.value)}
              className="w-full px-2.5 py-1.5 border border-slate-300 rounded-md bg-white"
            >
              <option value="">Todas (Entrada e Saída)</option>
              <option value="entry">Entrada</option>
              <option value="exit">Saída</option>
            </select>
          </div>
          <div className="space-y-1">
            <label className="block text-slate-600 font-medium">Status</label>
            <select
              value={status}
              onChange={(e) => setStatus(e.target.value)}
              className="w-full px-2.5 py-1.5 border border-slate-300 rounded-md bg-white"
            >
              <option value="">Todos</option>
              <option value="Confirmada">Confirmada</option>
              <option value="Parcial">Parcial</option>
              <option value="Estornada">Estornada</option>
              <option value="Erro">Erro</option>
            </select>
          </div>
        </div>
      </div>

      {/* Imports Table */}
      <div className="bg-white border border-slate-200 rounded-lg overflow-hidden">
        <div className="overflow-x-auto">
          <table className="w-full text-xs">
            <thead className="bg-slate-50 border-b border-slate-200 text-slate-600">
              <tr>
                <th className="py-2.5 px-3 text-left font-semibold">Importação</th>
                <th className="py-2.5 px-3 text-left font-semibold">Operação</th>
                <th className="py-2.5 px-3 text-left font-semibold">NF / Série</th>
                <th className="py-2.5 px-3 text-left font-semibold">Emissão</th>
                <th className="py-2.5 px-3 text-left font-semibold">Emitente / Destinatário</th>
                <th className="py-2.5 px-3 text-left font-semibold">Chave de Acesso</th>
                <th className="py-2.5 px-3 text-right font-semibold">Itens</th>
                <th className="py-2.5 px-3 text-right font-semibold">Lotes</th>
                <th className="py-2.5 px-3 text-left font-semibold">Usuário</th>
                <th className="py-2.5 px-3 text-left font-semibold">Status</th>
                <th className="py-2.5 px-3 text-right font-semibold">Detalhes</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100">
              {loading ? (
                <tr>
                  <td colSpan={11} className="py-8 text-center text-slate-400">
                    Carregando histórico de XML...
                  </td>
                </tr>
              ) : imports.length === 0 ? (
                <tr>
                  <td colSpan={11} className="py-10 text-center text-slate-400">
                    Nenhuma importação XML encontrada para os filtros aplicados.
                  </td>
                </tr>
              ) : (
                imports.map((imp) => (
                  <tr key={imp.id} className="hover:bg-slate-50">
                    <td className="py-2.5 px-3 font-mono tabular-nums whitespace-nowrap">
                      {formatDateTimeBR(imp.importedAt)}
                    </td>
                    <td className="py-2.5 px-3 whitespace-nowrap font-medium">
                      {imp.direction === 'entry' ? (
                        <span className="text-emerald-700">Entrada</span>
                      ) : (
                        <span className="text-blue-700">Saída</span>
                      )}
                    </td>
                    <td className="py-2.5 px-3 font-mono whitespace-nowrap">
                      {imp.invoiceNumber || '-'}
                      {imp.series ? ` / S.${imp.series}` : ''}
                    </td>
                    <td className="py-2.5 px-3 font-mono tabular-nums whitespace-nowrap">
                      {formatDateBR(imp.issueDate)}
                    </td>
                    <td className="py-2.5 px-3 max-w-[240px]">
                      <div className="font-medium text-slate-900 truncate" title={imp.issuerName}>
                        {imp.issuerName || '-'}
                      </div>
                      {imp.recipientName && (
                        <div className="text-[11px] text-slate-500 truncate" title={imp.recipientName}>
                          Dest: {imp.recipientName}
                        </div>
                      )}
                    </td>
                    <td className="py-2.5 px-3 font-mono text-[11px] text-slate-600" title={imp.accessKey}>
                      {imp.accessKey ? `${imp.accessKey.slice(0, 12)}...${imp.accessKey.slice(-8)}` : '-'}
                    </td>
                    <td className="py-2.5 px-3 text-right font-mono tabular-nums">
                      {imp.processedItems}/{imp.totalItems}
                    </td>
                    <td className="py-2.5 px-3 text-right font-mono tabular-nums">
                      {imp.lotsRegistered}
                    </td>
                    <td className="py-2.5 px-3 whitespace-nowrap text-slate-700">{imp.userName}</td>
                    <td className="py-2.5 px-3 whitespace-nowrap">{renderStatus(imp.status)}</td>
                    <td className="py-2.5 px-3 text-right">
                      <button
                        type="button"
                        onClick={() => openDetail(imp.id)}
                        className="inline-flex items-center gap-1 px-2 py-1 text-xs font-medium text-blue-700 hover:bg-blue-50 rounded"
                      >
                        <Eye className="w-3.5 h-3.5" />
                        <span>Abrir</span>
                      </button>
                    </td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </div>
      </div>

      {/* Detail Drawer / Modal */}
      {(selectedDetail || detailLoading) && (
        <div className="fixed inset-0 z-50 flex justify-end bg-slate-950/50">
          <div className="w-full max-w-5xl bg-white h-full overflow-y-auto shadow-2xl border-l border-slate-200 flex flex-col">
            <div className="px-6 py-4 border-b border-slate-200 flex items-center justify-between sticky top-0 bg-white z-10">
              <div>
                <h2 className="font-display text-base font-semibold text-slate-900 flex items-center gap-2">
                  <FileCode2 className="w-4 h-4 text-blue-700" />
                  <span>
                    Detalhes da NF-e {selectedDetail?.xmlImport.invoiceNumber || ''} (
                    {selectedDetail?.xmlImport.direction === 'entry' ? 'Entrada' : 'Saída'})
                  </span>
                </h2>
                {selectedDetail && (
                  <p className="text-xs font-mono text-slate-500 mt-0.5 break-all">
                    Chave: {selectedDetail.xmlImport.accessKey} · Arquivo: {selectedDetail.xmlImport.fileName}
                  </p>
                )}
              </div>
              <button
                type="button"
                onClick={() => setSelectedDetail(null)}
                className="p-1.5 text-slate-400 hover:text-slate-700 rounded"
              >
                <X className="w-5 h-5" />
              </button>
            </div>

            {detailLoading || !selectedDetail ? (
              <div className="p-8 text-center text-xs text-slate-400">Carregando dados da NF-e...</div>
            ) : (
              <div className="p-6 space-y-6">
                {/* NF-e Metadata */}
                <div className="grid grid-cols-2 sm:grid-cols-4 gap-3 text-xs">
                  <div className="p-3 bg-slate-50 border border-slate-200 rounded-md">
                    <p className="text-slate-500">NF / Série / Emissão</p>
                    <p className="font-mono font-semibold text-slate-900 mt-0.5">
                      {selectedDetail.xmlImport.invoiceNumber} / S.{selectedDetail.xmlImport.series || '-'} ·{' '}
                      {formatDateBR(selectedDetail.xmlImport.issueDate)}
                    </p>
                  </div>
                  <div className="p-3 bg-slate-50 border border-slate-200 rounded-md">
                    <p className="text-slate-500">Status da Importação</p>
                    <div className="mt-0.5">{renderStatus(selectedDetail.xmlImport.status)}</div>
                  </div>
                  <div className="p-3 bg-slate-50 border border-slate-200 rounded-md">
                    <p className="text-slate-500">Usuário / Data Importação</p>
                    <p className="font-medium text-slate-900 mt-0.5">{selectedDetail.xmlImport.userName}</p>
                    <p className="font-mono text-[11px] text-slate-500">
                      {formatDateTimeBR(selectedDetail.xmlImport.importedAt)}
                    </p>
                  </div>
                  <div className="p-3 bg-slate-50 border border-slate-200 rounded-md">
                    <p className="text-slate-500">Resumo</p>
                    <p className="font-mono font-semibold text-slate-900 mt-0.5">
                      {selectedDetail.xmlImport.processedItems}/{selectedDetail.xmlImport.totalItems} itens ·{' '}
                      {selectedDetail.xmlImport.lotsRegistered} lote(s)
                    </p>
                  </div>
                </div>

                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 text-xs">
                  <div className="p-3 border border-slate-200 rounded-md">
                    <p className="text-slate-500 font-medium">Emitente</p>
                    <p className="text-slate-900 font-medium mt-0.5">
                      {selectedDetail.xmlImport.issuerName || '-'}
                    </p>
                    <p className="font-mono text-[11px] text-slate-500">
                      Doc: {selectedDetail.xmlImport.issuerDoc || '-'}
                    </p>
                  </div>
                  <div className="p-3 border border-slate-200 rounded-md">
                    <p className="text-slate-500 font-medium">Destinatário</p>
                    <p className="text-slate-900 font-medium mt-0.5">
                      {selectedDetail.xmlImport.recipientName || '-'}
                    </p>
                    <p className="font-mono text-[11px] text-slate-500">
                      Doc: {selectedDetail.xmlImport.recipientDoc || '-'}
                    </p>
                  </div>
                </div>

                {selectedDetail.xmlImport.resultSummary && (
                  <div className="p-3 bg-slate-50 border border-slate-200 rounded-md text-xs text-slate-700">
                    <strong>Observação de processamento:</strong> {selectedDetail.xmlImport.resultSummary}
                  </div>
                )}

                {/* Original Snapshot Items */}
                <div className="space-y-2">
                  <h3 className="font-display text-sm font-semibold text-slate-900">
                    Itens Originais da NF-e e Conversão Aplicada ({selectedDetail.items.length})
                  </h3>
                  <div className="border border-slate-200 rounded-md overflow-x-auto">
                    <table className="w-full text-xs">
                      <thead className="bg-slate-50 border-b border-slate-200 text-slate-600">
                        <tr>
                          <th className="py-2 px-2.5 text-center font-semibold">#</th>
                          <th className="py-2 px-2.5 text-left font-semibold">Cód. XML</th>
                          <th className="py-2 px-2.5 text-left font-semibold">EAN XML</th>
                          <th className="py-2 px-2.5 text-left font-semibold">Produto (XML → Cadastro)</th>
                          <th className="py-2 px-2.5 text-right font-semibold">Qtd. XML</th>
                          <th className="py-2 px-2.5 text-right font-semibold">Fator</th>
                          <th className="py-2 px-2.5 text-right font-semibold">Conv. (CX)</th>
                          <th className="py-2 px-2.5 text-left font-semibold">Lote / Fabr. / Venc.</th>
                          <th className="py-2 px-2.5 text-left font-semibold">Palete / Tipo</th>
                          <th className="py-2 px-2.5 text-left font-semibold">Situação</th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-slate-100">
                        {selectedDetail.items.length === 0 ? (
                          <tr>
                            <td colSpan={10} className="py-6 text-center text-slate-400">
                              Nenhum item registrado nesta importação.
                            </td>
                          </tr>
                        ) : (
                          selectedDetail.items.map((it) => {
                            const effectiveStatus = it.liveMovementStatus || it.status;
                            return (
                              <tr
                                key={it.id}
                                className={effectiveStatus === 'Estornada' ? 'bg-slate-50 text-slate-500' : ''}
                              >
                                <td className="py-2 px-2.5 text-center font-mono">{it.itemIndex}</td>
                                <td className="py-2 px-2.5 font-mono">{it.xmlProductCode || '-'}</td>
                                <td className="py-2 px-2.5 font-mono">{it.xmlEan || '-'}</td>
                                <td className="py-2 px-2.5 max-w-[240px]">
                                  <div className="font-medium text-slate-900 truncate" title={it.productName}>
                                    {it.productName}
                                  </div>
                                  {it.xmlDescription && it.xmlDescription !== it.productName && (
                                    <div className="text-[11px] text-slate-500 truncate" title={it.xmlDescription}>
                                      XML: {it.xmlDescription}
                                    </div>
                                  )}
                                </td>
                                <td className="py-2 px-2.5 text-right font-mono tabular-nums whitespace-nowrap">
                                  {formatQty(it.originalQty)} {it.unitUsed}
                                </td>
                                <td className="py-2 px-2.5 text-right font-mono tabular-nums">
                                  {formatQty(it.conversionFactor)}
                                </td>
                                <td className="py-2 px-2.5 text-right font-mono font-semibold tabular-nums whitespace-nowrap">
                                  {formatQty(it.convertedQty)} CX
                                </td>
                                <td className="py-2 px-2.5 font-mono text-[11px] whitespace-nowrap">
                                  <div>Lote: {it.lotNumber || '-'}</div>
                                  <div className="text-slate-500">
                                    Fab: {formatDateBR(it.manufactureDate)} · Venc: {formatDateBR(it.expiryDate)}
                                  </div>
                                </td>
                                <td className="py-2 px-2.5 whitespace-nowrap">
                                  <span className="font-mono font-semibold">{formatPalletLabel(it.positionCode)}</span>
                                  <span className="text-slate-500"> · {it.movementType}</span>
                                </td>
                                <td className="py-2 px-2.5 whitespace-nowrap">{renderStatus(effectiveStatus)}</td>
                              </tr>
                            );
                          })
                        )}
                      </tbody>
                    </table>
                  </div>
                </div>

                {/* Lot Tracking */}
                <div className="space-y-2">
                  <h3 className="font-display text-sm font-semibold text-slate-900 flex items-center gap-1.5">
                    <Layers className="w-4 h-4 text-slate-500" />
                    <span>Rastreabilidade de Lotes Movimentados ({selectedDetail.lotTracking.length})</span>
                  </h3>
                  <div className="border border-slate-200 rounded-md overflow-x-auto">
                    <table className="w-full text-xs">
                      <thead className="bg-slate-50 border-b border-slate-200 text-slate-600">
                        <tr>
                          <th className="py-2 px-2.5 text-left font-semibold">Lote</th>
                          <th className="py-2 px-2.5 text-left font-semibold">Fabricação</th>
                          <th className="py-2 px-2.5 text-left font-semibold">Vencimento</th>
                          <th className="py-2 px-2.5 text-left font-semibold">Nº Palete</th>
                          <th className="py-2 px-2.5 text-right font-semibold">Qtd. Mov. (CX)</th>
                          <th className="py-2 px-2.5 text-left font-semibold">Usuário</th>
                          <th className="py-2 px-2.5 text-left font-semibold">Registrado em</th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-slate-100">
                        {selectedDetail.lotTracking.length === 0 ? (
                          <tr>
                            <td colSpan={7} className="py-6 text-center text-slate-400">
                              Nenhum registro de lote vinculado.
                            </td>
                          </tr>
                        ) : (
                          selectedDetail.lotTracking.map((lt) => (
                            <tr key={lt.id}>
                              <td className="py-2 px-2.5 font-mono">{lt.lotNumber || '(Sem lote XML)'}</td>
                              <td className="py-2 px-2.5 font-mono tabular-nums">
                                {formatDateBR(lt.manufactureDate)}
                              </td>
                              <td className="py-2 px-2.5 font-mono tabular-nums">
                                {formatDateBR(lt.expiryDate)}
                              </td>
                              <td className="py-2 px-2.5 font-mono font-semibold">{formatPalletLabel(lt.positionCode)}</td>
                              <td className="py-2 px-2.5 text-right font-mono font-semibold tabular-nums">
                                {formatQty(lt.qtyBoxes)} CX
                              </td>
                              <td className="py-2 px-2.5 text-slate-700">{lt.userName}</td>
                              <td className="py-2 px-2.5 font-mono tabular-nums text-slate-500">
                                {formatDateTimeBR(lt.createdAt)}
                              </td>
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
