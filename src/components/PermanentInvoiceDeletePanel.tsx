import React, { useState, useEffect, useCallback } from 'react';
import {
  Search,
  Trash2,
  AlertTriangle,
  ArrowDownToLine,
  ArrowUpFromLine,
  ShieldAlert,
  CheckCircle2,
  X,
  ArrowLeft,
  Loader2,
  FileText,
  Lock,
} from 'lucide-react';
import { apiFetch } from '../utils/api';
import { useAuth } from '../context/AuthContext';
import { formatDateBR, formatDateTimeBR, formatPalletLabel, formatQty } from '../utils/formatters';
import type { StockPool, User } from '../types/wms';
import {isPrivilegedAdministrator} from '../../shared/adminPolicy';

export function canPermanentDeleteInvoice(user: User | null | undefined): boolean {
  return Boolean(user && isPrivilegedAdministrator(user));
}

interface InvoiceMovementItemView {
  movementId: string;
  productId: string;
  productCode: string;
  ean: string;
  productName: string;
  originalQty: number;
  unitUsed: string;
  convertedQty: number;
  convertedUnits: number;
  stockUnit: string;
  stockPool: StockPool;
  stockPoolLabel: string;
  movementType: string;
  positionCode: string;
  lotNumber: string;
  expiryDate: string;
  status: string;
  movementDate: string;
  createdAt: string;
}

interface InvoiceGroupSummary {
  groupKey: string;
  direction: 'entry' | 'exit';
  invoiceNumber: string;
  accessKey: string;
  xmlImportIds: string[];
  conferenceIds: string[];
  launchDate: string;
  createdAt: string;
  counterparty: string;
  loadNumber: string;
  sourceLabel: string;
  stockPools: StockPool[];
  stockPoolLabels: string[];
  productsCount: number;
  movementsCount: number;
  activeMovementsCount: number;
  reversedMovementsCount: number;
  totalBoxes: number;
  totalUnits: number;
  movementIds: string[];
  items: InvoiceMovementItemView[];
}

interface IntegrityPreviewResponse {
  canDelete: boolean;
  blockingReasons: string[];
  matchedCount: number;
  activeCount: number;
}

const WARNING_MESSAGE =
  'ATENÇÃO! Você está prestes a excluir permanentemente esta Nota Fiscal e todas as movimentações de estoque vinculadas a ela. Essa operação não poderá ser desfeita.';

export function PermanentInvoiceDeletePanel() {
  const { user, notify, bumpRevision } = useAuth();
  const allowed = canPermanentDeleteInvoice(user);

  const [direction, setDirection] = useState<'entry' | 'exit'>('entry');
  const [invoiceNumberQuery, setInvoiceNumberQuery] = useState('');
  const [productQuery, setProductQuery] = useState('');
  const [loadingList, setLoadingList] = useState(false);
  const [invoices, setInvoices] = useState<InvoiceGroupSummary[]>([]);
  const [hasSearched, setHasSearched] = useState(false);

  const [selectedInvoice, setSelectedInvoice] = useState<InvoiceGroupSummary | null>(null);
  const [loadingPreview, setLoadingPreview] = useState(false);
  const [previewCheck, setPreviewCheck] = useState<IntegrityPreviewResponse | null>(null);

  const [reason, setReason] = useState('');
  const [showSecondConfirmModal, setShowSecondConfirmModal] = useState(false);
  const [secondConfirmChecked, setSecondConfirmChecked] = useState(false);
  const [deleting, setDeleting] = useState(false);

  const searchInvoices = useCallback(
    async (
      dir: 'entry' | 'exit',
      nfText: string,
      prodText: string
    ) => {
      if (!allowed) return;
      setLoadingList(true);
      try {
        const params = new URLSearchParams({ direction: dir });
        if (nfText.trim()) params.set('invoiceNumber', nfText.trim());
        if (prodText.trim()) params.set('productQuery', prodText.trim());

        const res = await apiFetch<{ invoices: InvoiceGroupSummary[] }>(
          `/api/admin/permanent-invoices/search?${params.toString()}`
        );
        setInvoices(res.invoices);
        setHasSearched(true);
      } catch (err) {
        notify(
          'error',
          err instanceof Error ? err.message : 'Erro ao pesquisar notas fiscais.'
        );
        setInvoices([]);
      } finally {
        setLoadingList(false);
      }
    },
    [allowed, notify]
  );

  useEffect(() => {
    if (allowed) {
      searchInvoices(direction, '', '');
    }
  }, [allowed, direction, searchInvoices]);

  const handleDirectionChange = (nextDir: 'entry' | 'exit') => {
    setDirection(nextDir);
    setSelectedInvoice(null);
    setPreviewCheck(null);
    setReason('');
    setShowSecondConfirmModal(false);
    setSecondConfirmChecked(false);
    setInvoiceNumberQuery('');
    setProductQuery('');
  };

  const handleSearchSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    setSelectedInvoice(null);
    setPreviewCheck(null);
    searchInvoices(direction, invoiceNumberQuery, productQuery);
  };

  const handleSelectInvoice = async (inv: InvoiceGroupSummary) => {
    setSelectedInvoice(inv);
    setReason('');
    setPreviewCheck(null);
    setShowSecondConfirmModal(false);
    setSecondConfirmChecked(false);
    setLoadingPreview(true);

    try {
      const params = new URLSearchParams({
        direction: inv.direction,
        groupKey: inv.groupKey,
      });
      const check = await apiFetch<IntegrityPreviewResponse>(
        `/api/admin/permanent-invoices/preview?${params.toString()}`
      );
      setPreviewCheck(check);
    } catch (err) {
      notify(
        'error',
        err instanceof Error
          ? err.message
          : 'Erro ao validar a integridade de estoque da Nota Fiscal.'
      );
      setPreviewCheck({
        canDelete: false,
        blockingReasons: [
          err instanceof Error
            ? err.message
            : 'Não foi possível verificar a integridade do estoque.',
        ],
        matchedCount: inv.movementsCount,
        activeCount: inv.activeMovementsCount,
      });
    } finally {
      setLoadingPreview(false);
    }
  };

  const handleOpenSecondConfirmation = () => {
    if (!selectedInvoice || !previewCheck?.canDelete) return;
    if (reason.trim().length < 3) {
      notify(
        'error',
        'Informe o motivo obrigatório para a exclusão permanente (mínimo 3 caracteres).'
      );
      return;
    }
    setSecondConfirmChecked(false);
    setShowSecondConfirmModal(true);
  };

  const handleExecutePermanentDelete = async () => {
    if (!selectedInvoice || deleting || !secondConfirmChecked) return;
    const cleanReason = reason.trim();
    if (cleanReason.length < 3) {
      notify('error', 'Informe o motivo obrigatório para a exclusão permanente.');
      return;
    }

    setDeleting(true);
    try {
      const res = await apiFetch<{ ok: boolean; message: string }>(
        '/api/admin/permanent-invoices/delete',
        {
          method: 'POST',
          body: JSON.stringify({
            direction: selectedInvoice.direction,
            groupKey: selectedInvoice.groupKey,
            reason: cleanReason,
            secondConfirmation: true,
          }),
        }
      );

      notify('success', res.message || 'Nota Fiscal excluída permanentemente com sucesso.');
      setShowSecondConfirmModal(false);
      setSecondConfirmChecked(false);
      setSelectedInvoice(null);
      setPreviewCheck(null);
      setReason('');
      bumpRevision();
      await searchInvoices(direction, invoiceNumberQuery, productQuery);
    } catch (err) {
      notify(
        'error',
        err instanceof Error
          ? err.message
          : 'Erro ao excluir Nota Fiscal permanentemente.'
      );
      setShowSecondConfirmModal(false);
      // Re-run preview check so user sees updated integrity state
      if (selectedInvoice) {
        await handleSelectInvoice(selectedInvoice);
      }
    } finally {
      setDeleting(false);
    }
  };

  if (!allowed) {
    return (
      <div className="bg-white border border-red-200 rounded-lg p-6 text-center space-y-2">
        <Lock className="w-8 h-8 text-red-600 mx-auto" />
        <h2 className="font-display text-sm font-semibold text-slate-900">Acesso Restrito</h2>
        <p className="text-xs text-slate-600">
          Esta funcionalidade é exclusiva para os usuários autorizados (Admin e Alexandre).
        </p>
      </div>
    );
  }

  return (
    <div className="space-y-5">
      {/* Header & Search Card */}
      <div className="bg-white border border-slate-200 rounded-lg p-5 space-y-4">
        <div className="flex flex-col sm:flex-row sm:items-start justify-between gap-3 border-b border-slate-100 pb-4">
          <div className="space-y-1">
            <h2 className="font-display text-base font-semibold text-slate-900 flex items-center gap-2">
              <ShieldAlert className="w-5 h-5 text-red-600" />
              <span>Exclusão Permanente de Notas Fiscais</span>
            </h2>
            <p className="text-xs text-slate-500">
              Localize uma Nota Fiscal de Entrada ou Saída já lançada para exclusão definitiva com reversão automática e íntegra dos saldos de estoque.
            </p>
          </div>
          <div className="text-xs font-medium text-red-700 bg-red-50 border border-red-200 rounded px-3 py-1.5 whitespace-nowrap">
            Acesso Exclusivo: {user?.name}
          </div>
        </div>

        {/* Movement Type Selector */}
        <div className="space-y-2">
          <label className="block text-xs font-semibold text-slate-700 uppercase tracking-wide">
            1. Tipo de Movimentação
          </label>
          <div className="grid grid-cols-2 gap-3 max-w-md">
            <button
              type="button"
              onClick={() => handleDirectionChange('entry')}
              className={`flex items-center justify-center gap-2 px-4 py-2.5 text-xs font-semibold rounded-md border transition-colors ${
                direction === 'entry'
                  ? 'bg-emerald-700 text-white border-emerald-700 shadow-sm'
                  : 'bg-white text-slate-700 border-slate-300 hover:bg-slate-50'
              }`}
            >
              <ArrowDownToLine className="w-4 h-4" />
              <span>ENTRADA</span>
            </button>
            <button
              type="button"
              onClick={() => handleDirectionChange('exit')}
              className={`flex items-center justify-center gap-2 px-4 py-2.5 text-xs font-semibold rounded-md border transition-colors ${
                direction === 'exit'
                  ? 'bg-blue-700 text-white border-blue-700 shadow-sm'
                  : 'bg-white text-slate-700 border-slate-300 hover:bg-slate-50'
              }`}
            >
              <ArrowUpFromLine className="w-4 h-4" />
              <span>SAÍDA</span>
            </button>
          </div>
        </div>

        {/* Search Filters */}
        <form onSubmit={handleSearchSubmit} className="grid grid-cols-1 md:grid-cols-12 gap-3 items-end">
          <div className="md:col-span-4 space-y-1">
            <label className="block text-xs font-medium text-slate-700">
              Número da Nota Fiscal (ou Chave de Acesso)
            </label>
            <input
              type="text"
              value={invoiceNumberQuery}
              onChange={(e) => setInvoiceNumberQuery(e.target.value)}
              placeholder="Ex: 109085"
              className="w-full px-3 py-2 text-xs font-mono border border-slate-300 rounded-md focus:outline-none focus:ring-2 focus:ring-blue-500"
            />
          </div>
          <div className="md:col-span-5 space-y-1">
            <label className="block text-xs font-medium text-slate-700">
              Descrição ou Código do Produto (opcional)
            </label>
            <input
              type="text"
              value={productQuery}
              onChange={(e) => setProductQuery(e.target.value)}
              placeholder="Pesquisar por descrição, código de caixa/saída ou EAN..."
              className="w-full px-3 py-2 text-xs border border-slate-300 rounded-md focus:outline-none focus:ring-2 focus:ring-blue-500"
            />
          </div>
          <div className="md:col-span-3 flex gap-2">
            <button
              type="submit"
              disabled={loadingList}
              className="flex-1 px-4 py-2 text-xs font-semibold text-white bg-slate-900 hover:bg-slate-800 rounded-md flex items-center justify-center gap-1.5 disabled:opacity-60"
            >
              {loadingList ? (
                <Loader2 className="w-3.5 h-3.5 animate-spin" />
              ) : (
                <Search className="w-3.5 h-3.5" />
              )}
              <span>Pesquisar</span>
            </button>
            {(invoiceNumberQuery || productQuery) && (
              <button
                type="button"
                onClick={() => {
                  setInvoiceNumberQuery('');
                  setProductQuery('');
                  setSelectedInvoice(null);
                  searchInvoices(direction, '', '');
                }}
                className="px-3 py-2 text-xs font-medium text-slate-600 bg-white border border-slate-300 hover:bg-slate-50 rounded-md"
              >
                Limpar
              </button>
            )}
          </div>
        </form>
      </div>

      {/* Selected Invoice Confirmation Screen */}
      {selectedInvoice ? (
        <div className="bg-white border-2 border-red-200 rounded-lg overflow-hidden shadow-sm">
          <div className="px-5 py-4 bg-red-50/70 border-b border-red-200 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
            <div className="flex items-center gap-3">
              <button
                type="button"
                onClick={() => {
                  setSelectedInvoice(null);
                  setPreviewCheck(null);
                  setReason('');
                }}
                className="p-1.5 text-slate-600 hover:text-slate-900 bg-white border border-slate-300 rounded-md"
                title="Voltar aos resultados"
              >
                <ArrowLeft className="w-4 h-4" />
              </button>
              <div>
                <h3 className="font-display text-sm font-semibold text-slate-900 flex items-center gap-2">
                  <FileText className="w-4 h-4 text-red-600" />
                  <span>
                    Conferência para Exclusão Permanente — NF {selectedInvoice.invoiceNumber}
                  </span>
                </h3>
                <p className="text-xs text-slate-600">
                  Revise todos os dados da nota e dos produtos movimentados antes de confirmar.
                </p>
              </div>
            </div>
            <span
              className={`px-3 py-1 text-xs font-semibold rounded border ${
                selectedInvoice.direction === 'entry'
                  ? 'bg-emerald-50 text-emerald-800 border-emerald-200'
                  : 'bg-blue-50 text-blue-800 border-blue-200'
              }`}
            >
              {selectedInvoice.direction === 'entry' ? 'ENTRADA' : 'SAÍDA'} · {selectedInvoice.sourceLabel}
            </span>
          </div>

          <div className="p-5 space-y-5">
            {/* Summary Metadata Grid */}
            <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-5 gap-3">
              <div className="p-3 bg-slate-50 border border-slate-200 rounded-md">
                <div className="text-[11px] font-medium text-slate-500 uppercase">Número da Nota Fiscal</div>
                <div className="mt-1 font-mono text-sm font-bold text-slate-900">
                  {selectedInvoice.invoiceNumber}
                </div>
                {selectedInvoice.loadNumber && (
                  <div className="text-[11px] text-slate-600 mt-0.5">
                    Carga: <span className="font-mono font-semibold">{selectedInvoice.loadNumber}</span>
                  </div>
                )}
              </div>

              <div className="p-3 bg-slate-50 border border-slate-200 rounded-md">
                <div className="text-[11px] font-medium text-slate-500 uppercase">Tipo de Movimentação</div>
                <div
                  className={`mt-1 text-sm font-bold ${
                    selectedInvoice.direction === 'entry' ? 'text-emerald-700' : 'text-blue-700'
                  }`}
                >
                  {selectedInvoice.direction === 'entry' ? 'Entrada' : 'Saída'}
                </div>
                <div className="text-[11px] text-slate-500 mt-0.5">{selectedInvoice.sourceLabel}</div>
              </div>

              <div className="p-3 bg-slate-50 border border-slate-200 rounded-md">
                <div className="text-[11px] font-medium text-slate-500 uppercase">Data do Lançamento</div>
                <div className="mt-1 font-mono text-sm font-bold text-slate-900">
                  {formatDateBR(selectedInvoice.launchDate)}
                </div>
                {selectedInvoice.createdAt && (
                  <div className="text-[11px] text-slate-500 mt-0.5">
                    Reg.: {formatDateTimeBR(selectedInvoice.createdAt)}
                  </div>
                )}
              </div>

              <div className="p-3 bg-slate-50 border border-slate-200 rounded-md">
                <div className="text-[11px] font-medium text-slate-500 uppercase">Estoque Relacionado</div>
                <div className="mt-1 text-xs font-bold text-slate-900">
                  {selectedInvoice.stockPoolLabels.join(', ')}
                </div>
                {selectedInvoice.counterparty && (
                  <div className="text-[11px] text-slate-500 mt-0.5 truncate" title={selectedInvoice.counterparty}>
                    {selectedInvoice.direction === 'entry' ? 'Fornec.: ' : 'Dest.: '}
                    {selectedInvoice.counterparty}
                  </div>
                )}
              </div>

              <div className="p-3 bg-slate-50 border border-slate-200 rounded-md">
                <div className="text-[11px] font-medium text-slate-500 uppercase">Quantidade de Produtos</div>
                <div className="mt-1 font-mono text-sm font-bold text-slate-900">
                  {selectedInvoice.productsCount} produto(s)
                </div>
                <div className="text-[11px] font-mono text-slate-600 mt-0.5">
                  {selectedInvoice.movementsCount} item(ns) · {formatQty(selectedInvoice.totalBoxes)} CX ({formatQty(selectedInvoice.totalUnits, 0)} UN)
                </div>
              </div>
            </div>

            {selectedInvoice.accessKey && (
              <div className="px-3 py-2 bg-slate-50 border border-slate-200 rounded text-xs text-slate-600">
                <span className="font-semibold text-slate-700">Chave de Acesso NF-e:</span>{' '}
                <span className="font-mono break-all">{selectedInvoice.accessKey}</span>
              </div>
            )}

            {/* Products Table */}
            <div className="space-y-2">
              <h4 className="text-xs font-semibold text-slate-800 uppercase tracking-wide">
                Relação dos Produtos e Quantidades Movimentadas
              </h4>
              <div className="overflow-x-auto border border-slate-200 rounded-md">
                <table className="w-full text-xs">
                  <thead className="bg-slate-50 border-b border-slate-200 text-slate-600">
                    <tr>
                      <th className="py-2 px-3 text-left font-semibold">Código / EAN</th>
                      <th className="py-2 px-3 text-left font-semibold">Produto</th>
                      <th className="py-2 px-3 text-left font-semibold">Estoque</th>
                      <th className="py-2 px-3 text-left font-semibold">Palete / Lote / Val.</th>
                      <th className="py-2 px-3 text-right font-semibold">Qtd. Original</th>
                      <th className="py-2 px-3 text-right font-semibold">Qtd. Movimentada</th>
                      <th className="py-2 px-3 text-left font-semibold">Situação</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-100">
                    {selectedInvoice.items.length === 0 ? (
                      <tr>
                        <td colSpan={7} className="py-4 px-3 text-center text-slate-500">
                          Nenhum item de movimentação ativo vinculado (apenas registro/trava de importação XML).
                        </td>
                      </tr>
                    ) : (
                      selectedInvoice.items.map((item) => (
                        <tr key={item.movementId} className="hover:bg-slate-50">
                          <td className="py-2 px-3 font-mono text-slate-700 whitespace-nowrap">
                            <div>{item.productCode || '-'}</div>
                            {item.ean && <div className="text-[11px] text-slate-400">{item.ean}</div>}
                          </td>
                          <td className="py-2 px-3 font-medium text-slate-900">
                            <div>{item.productName}</div>
                            <div className="text-[11px] text-slate-500">{item.movementType}</div>
                          </td>
                          <td className="py-2 px-3 whitespace-nowrap">
                            <span
                              className={`text-xs font-medium ${
                                item.stockPool === 'improper'
                                  ? 'text-amber-700'
                                  : item.stockPool === 'resale'
                                  ? 'text-indigo-700'
                                  : 'text-slate-700'
                              }`}
                            >
                              {item.stockPoolLabel}
                            </span>
                          </td>
                          <td className="py-2 px-3 font-mono text-[11px] text-slate-600 whitespace-nowrap">
                            <div>{formatPalletLabel(item.positionCode)}</div>
                            <div>
                              Lote: {item.lotNumber || '-'} · Val: {item.expiryDate ? formatDateBR(item.expiryDate) : '-'}
                            </div>
                          </td>
                          <td className="py-2 px-3 text-right font-mono tabular-nums whitespace-nowrap">
                            {formatQty(item.originalQty)} {item.unitUsed}
                          </td>
                          <td className="py-2 px-3 text-right font-mono tabular-nums whitespace-nowrap font-semibold text-slate-900">
                            {formatQty(item.convertedQty)} {item.stockUnit}
                            <div className="text-[11px] font-normal text-slate-500">
                              ({formatQty(item.convertedUnits, 0)} UN)
                            </div>
                          </td>
                          <td className="py-2 px-3 whitespace-nowrap">
                            <span
                              className={
                                item.status === 'Confirmada'
                                  ? 'text-emerald-700 font-medium'
                                  : 'text-slate-400 line-through'
                              }
                            >
                              {item.status}
                            </span>
                          </td>
                        </tr>
                      ))
                    )}
                  </tbody>
                </table>
              </div>
            </div>

            {/* Integrity Check Status */}
            {loadingPreview ? (
              <div className="p-4 bg-slate-50 border border-slate-200 rounded-md flex items-center gap-2 text-xs text-slate-700">
                <Loader2 className="w-4 h-4 animate-spin text-blue-700" />
                <span>Verificando integridade de saldos e lotes no banco de dados...</span>
              </div>
            ) : previewCheck && !previewCheck.canDelete ? (
              <div className="p-4 bg-red-50 border border-red-300 rounded-md space-y-2">
                <div className="flex items-center gap-2 text-xs font-bold text-red-800">
                  <AlertTriangle className="w-4 h-4 shrink-0" />
                  <span>EXCLUSÃO BLOQUEADA POR INTEGRIDADE DE ESTOQUE</span>
                </div>
                <p className="text-xs text-red-700">
                  Esta Nota Fiscal não pode ser excluída no momento pelos seguintes motivos:
                </p>
                <ul className="list-disc pl-5 space-y-1 text-xs text-red-800">
                  {previewCheck.blockingReasons.map((msg, idx) => (
                    <li key={idx}>{msg}</li>
                  ))}
                </ul>
              </div>
            ) : previewCheck && previewCheck.canDelete ? (
              <div className="space-y-4">
                <div className="p-3 bg-emerald-50 border border-emerald-200 rounded-md flex items-start gap-2 text-xs text-emerald-900">
                  <CheckCircle2 className="w-4 h-4 text-emerald-700 shrink-0 mt-0.5" />
                  <div>
                    <span className="font-semibold">Integridade de estoque validada.</span>{' '}
                    {selectedInvoice.direction === 'entry'
                      ? 'Nenhum lote desta entrada foi consumido por saídas posteriores. A exclusão removerá os lotes gerados, reduzirá os saldos correspondentes e liberará a NF para nova importação.'
                      : 'Todos os lotes retirados por esta saída serão restaurados aos seus estoques de origem e a NF será liberada para novo lançamento ou importação.'}
                  </div>
                </div>

                {/* Mandatory Warning Banner */}
                <div className="p-4 bg-red-50 border-2 border-red-300 rounded-md flex items-start gap-3">
                  <AlertTriangle className="w-5 h-5 text-red-600 shrink-0 mt-0.5" />
                  <div className="space-y-1">
                    <p className="text-xs font-bold text-red-900 leading-relaxed">
                      {WARNING_MESSAGE}
                    </p>
                    <p className="text-[11px] text-red-700">
                      Esta ação será registrada permanentemente na Auditoria com seu usuário, data/hora e motivo informado.
                    </p>
                  </div>
                </div>

                {/* Mandatory Reason Input */}
                <div className="space-y-1.5">
                  <label className="block text-xs font-semibold text-slate-800">
                    Motivo da Exclusão Permanente <span className="text-red-600">*</span>
                  </label>
                  <textarea
                    rows={3}
                    maxLength={500}
                    value={reason}
                    onChange={(e) => setReason(e.target.value)}
                    placeholder="Descreva claramente o motivo desta exclusão (ex: Nota fiscal lançada no estoque incorreto, XML importado com erro de cadastro, duplicidade operacional)..."
                    className="w-full px-3 py-2 text-xs border border-slate-300 rounded-md focus:outline-none focus:ring-2 focus:ring-red-500"
                  />
                  <div className="flex justify-between text-[11px] text-slate-500">
                    <span>Obrigatório para registro na auditoria (mín. 3 caracteres).</span>
                    <span>{reason.trim().length}/500</span>
                  </div>
                </div>

                {/* Action Bar */}
                <div className="flex flex-wrap items-center justify-end gap-3 pt-2 border-t border-slate-100">
                  <button
                    type="button"
                    onClick={() => {
                      setSelectedInvoice(null);
                      setPreviewCheck(null);
                      setReason('');
                    }}
                    className="px-4 py-2 text-xs font-medium text-slate-700 bg-white border border-slate-300 hover:bg-slate-50 rounded-md"
                  >
                    Cancelar
                  </button>
                  <button
                    type="button"
                    onClick={handleOpenSecondConfirmation}
                    disabled={reason.trim().length < 3 || deleting}
                    className="px-4 py-2 text-xs font-semibold text-white bg-red-600 hover:bg-red-700 rounded-md flex items-center gap-1.5 disabled:opacity-50 disabled:cursor-not-allowed"
                  >
                    <Trash2 className="w-4 h-4" />
                    <span>Excluir Nota Fiscal Permanentemente</span>
                  </button>
                </div>
              </div>
            ) : null}
          </div>
        </div>
      ) : (
        /* Search Results Table */
        <div className="bg-white border border-slate-200 rounded-lg overflow-hidden">
          <div className="px-5 py-3.5 border-b border-slate-200 flex items-center justify-between">
            <div>
              <h3 className="font-display text-sm font-semibold text-slate-900">
                Notas Fiscais de {direction === 'entry' ? 'Entrada' : 'Saída'} Localizadas
              </h3>
              <p className="text-xs text-slate-500">
                {loadingList
                  ? 'Consultando registros no banco de dados...'
                  : `${invoices.length} nota(s) fiscal(is) encontrada(s)`}
              </p>
            </div>
          </div>

          <div className="overflow-x-auto">
            <table className="w-full text-xs">
              <thead className="bg-slate-50 border-b border-slate-200 text-slate-600">
                <tr>
                  <th className="py-2.5 px-3 text-left font-semibold">Nº Nota Fiscal</th>
                  <th className="py-2.5 px-3 text-left font-semibold">Data Lanç.</th>
                  <th className="py-2.5 px-3 text-left font-semibold">Origem / Modalidade</th>
                  <th className="py-2.5 px-3 text-left font-semibold">Estoque Relacionado</th>
                  <th className="py-2.5 px-3 text-right font-semibold">Produtos</th>
                  <th className="py-2.5 px-3 text-right font-semibold">Total Movimentado</th>
                  <th className="py-2.5 px-3 text-right font-semibold">Ação</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100">
                {loadingList ? (
                  <tr>
                    <td colSpan={7} className="py-8 px-4 text-center text-slate-500">
                      <Loader2 className="w-5 h-5 animate-spin mx-auto mb-2 text-blue-700" />
                      Carregando notas fiscais...
                    </td>
                  </tr>
                ) : invoices.length === 0 ? (
                  <tr>
                    <td colSpan={7} className="py-8 px-4 text-center text-slate-500">
                      {hasSearched
                        ? 'Nenhuma Nota Fiscal encontrada com os filtros informados.'
                        : 'Utilize os filtros acima para localizar uma Nota Fiscal.'}
                    </td>
                  </tr>
                ) : (
                  invoices.map((inv) => (
                    <tr key={inv.groupKey} className="hover:bg-slate-50">
                      <td className="py-2.5 px-3 font-mono font-semibold text-slate-900 whitespace-nowrap">
                        <div>NF {inv.invoiceNumber}</div>
                        {inv.loadNumber && (
                          <div className="text-[11px] font-normal text-slate-500">
                            Carga: {inv.loadNumber}
                          </div>
                        )}
                      </td>
                      <td className="py-2.5 px-3 font-mono tabular-nums text-slate-700 whitespace-nowrap">
                        {formatDateBR(inv.launchDate)}
                      </td>
                      <td className="py-2.5 px-3 text-slate-700">
                        <div className="font-medium">{inv.sourceLabel}</div>
                        {inv.counterparty && (
                          <div className="text-[11px] text-slate-500 truncate max-w-xs" title={inv.counterparty}>
                            {inv.counterparty}
                          </div>
                        )}
                      </td>
                      <td className="py-2.5 px-3 text-slate-700 whitespace-nowrap">
                        {inv.stockPoolLabels.join(', ')}
                      </td>
                      <td className="py-2.5 px-3 text-right font-mono tabular-nums whitespace-nowrap">
                        {inv.productsCount} prod. ({inv.movementsCount} item)
                      </td>
                      <td className="py-2.5 px-3 text-right font-mono tabular-nums whitespace-nowrap">
                        <span className="font-semibold text-slate-900">{formatQty(inv.totalBoxes)} CX</span>
                        <span className="text-slate-500"> ({formatQty(inv.totalUnits, 0)} UN)</span>
                      </td>
                      <td className="py-2.5 px-3 text-right whitespace-nowrap">
                        <button
                          type="button"
                          onClick={() => handleSelectInvoice(inv)}
                          className="px-3 py-1.5 text-xs font-semibold text-red-700 bg-red-50 hover:bg-red-100 border border-red-200 rounded"
                        >
                          Selecionar
                        </button>
                      </td>
                    </tr>
                  ))
                )}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {/* Second Confirmation Modal */}
      {showSecondConfirmModal && selectedInvoice && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/60 p-4">
          <div className="w-full max-w-lg bg-white rounded-lg border-2 border-red-300 shadow-2xl overflow-hidden">
            <div className="px-5 py-3.5 bg-red-600 text-white flex items-center justify-between">
              <h3 className="font-display text-sm font-bold flex items-center gap-2">
                <AlertTriangle className="w-4 h-4" />
                <span>Segunda Confirmação — Exclusão Irreversível</span>
              </h3>
              <button
                type="button"
                disabled={deleting}
                onClick={() => setShowSecondConfirmModal(false)}
                className="p-1 text-red-100 hover:text-white rounded disabled:opacity-50"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            <div className="p-5 space-y-4 text-xs">
              <div className="p-3.5 bg-red-50 border border-red-200 rounded-md text-red-900 font-semibold leading-relaxed">
                {WARNING_MESSAGE}
              </div>

              <div className="bg-slate-50 border border-slate-200 rounded-md p-3.5 space-y-1.5">
                <div className="flex justify-between">
                  <span className="text-slate-500">Nota Fiscal:</span>
                  <span className="font-mono font-bold text-slate-900">
                    NF {selectedInvoice.invoiceNumber}
                  </span>
                </div>
                <div className="flex justify-between">
                  <span className="text-slate-500">Tipo:</span>
                  <span className="font-semibold text-slate-900">
                    {selectedInvoice.direction === 'entry' ? 'ENTRADA' : 'SAÍDA'}
                  </span>
                </div>
                <div className="flex justify-between">
                  <span className="text-slate-500">Estoque Relacionado:</span>
                  <span className="font-semibold text-slate-900">
                    {selectedInvoice.stockPoolLabels.join(', ')}
                  </span>
                </div>
                <div className="flex justify-between">
                  <span className="text-slate-500">Itens / Quantidade:</span>
                  <span className="font-mono font-semibold text-slate-900">
                    {selectedInvoice.productsCount} produto(s) · {formatQty(selectedInvoice.totalBoxes)} CX ({formatQty(selectedInvoice.totalUnits, 0)} UN)
                  </span>
                </div>
                <div className="pt-1.5 border-t border-slate-200">
                  <div className="text-slate-500 mb-0.5">Motivo informado:</div>
                  <div className="text-slate-900 font-medium break-words">{reason.trim()}</div>
                </div>
              </div>

              <label className="flex items-start gap-2.5 p-3 bg-amber-50 border border-amber-200 rounded-md cursor-pointer select-none">
                <input
                  type="checkbox"
                  checked={secondConfirmChecked}
                  onChange={(e) => setSecondConfirmChecked(e.target.checked)}
                  disabled={deleting}
                  className="mt-0.5 rounded border-amber-400 text-red-600 focus:ring-red-500"
                />
                <span className="text-amber-950 font-medium leading-snug">
                  Confirmo que revisei os dados acima e autorizo a exclusão permanente desta Nota Fiscal, a reversão das movimentações de estoque correspondentes e o registro definitivo na Auditoria.
                </span>
              </label>

              <div className="flex justify-end gap-2 pt-2 border-t border-slate-100">
                <button
                  type="button"
                  disabled={deleting}
                  onClick={() => setShowSecondConfirmModal(false)}
                  className="px-4 py-2 text-xs font-medium text-slate-700 bg-white border border-slate-300 hover:bg-slate-50 rounded-md disabled:opacity-50"
                >
                  Voltar
                </button>
                <button
                  type="button"
                  disabled={!secondConfirmChecked || deleting}
                  onClick={handleExecutePermanentDelete}
                  className="px-4 py-2 text-xs font-bold text-white bg-red-600 hover:bg-red-700 rounded-md flex items-center gap-1.5 disabled:opacity-50 disabled:cursor-not-allowed"
                >
                  {deleting ? (
                    <>
                      <Loader2 className="w-3.5 h-3.5 animate-spin" />
                      <span>Excluindo permanentemente...</span>
                    </>
                  ) : (
                    <>
                      <Trash2 className="w-3.5 h-3.5" />
                      <span>Confirmar Exclusão Permanente</span>
                    </>
                  )}
                </button>
              </div>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
