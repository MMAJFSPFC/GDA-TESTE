import React, { useState, useEffect, useCallback, useRef } from 'react';
import {
  ArrowLeft,
  Camera,
  CheckCircle2,
  AlertTriangle,
  ClipboardCheck,
  RefreshCw,
  ScanBarcode,
  Pencil,
  Check,
  X,
  Trash2,
  Calendar,
} from 'lucide-react';
import { apiFetch } from '../utils/api';
import { useAuth } from '../context/AuthContext';
import {
  formatBoxesAndUnits,
  formatDateBR,
  formatPalletLabel,
  formatQty,
  normalizePositionCode,
  parseDateToISO,
  parseNumberBR,
} from '../utils/formatters';
import { BarcodeCameraScanner } from './BarcodeCameraScanner';
import type {
  EntryConferenceCountedLot,
  EntryConferenceDetail,
  EntryConferenceItem,
  EntryConferenceSummary,
} from '../types/wms';

interface BarcodeConferenceTabProps {
  onStockCommitted: () => void;
}

export function BarcodeConferenceTab({ onStockCommitted }: BarcodeConferenceTabProps) {
  const { notify, dataRevision } = useAuth();

  const [loadingQueue, setLoadingQueue] = useState(true);
  const [queue, setQueue] = useState<EntryConferenceSummary[]>([]);
  const [activeConf, setActiveConf] = useState<EntryConferenceDetail | null>(null);
  const [loadingConf, setLoadingConf] = useState(false);

  // Scanner & Input state
  const [cameraOpen, setCameraOpen] = useState(false);
  const [scanCode, setScanCode] = useState('');
  const [scanQty, setScanQty] = useState('1');
  const [scanUnit, setScanUnit] = useState('__STOCK__');
  const [scanExpiryDate, setScanExpiryDate] = useState('');
  const [scanLotNumber, setScanLotNumber] = useState('');
  const [scanPallet, setScanPallet] = useState('');
  const [scanMode, setScanMode] = useState<'add' | 'set'>('add');
  const [submittingScan, setSubmittingScan] = useState(false);
  const [scanFeedback, setScanFeedback] = useState<{ type: 'error' | 'success' | 'warning'; text: string } | null>(null);

  // Quick inline edit for correcting physical count or individual validity lot during conference / reconference
  const [editingItemId, setEditingItemId] = useState<string | null>(null);
  const [editingLotId, setEditingLotId] = useState<string | null>(null);
  const [editItemQty, setEditItemQty] = useState('');
  const [editItemUnit, setEditItemUnit] = useState('');
  const [editItemExpiry, setEditItemExpiry] = useState('');
  const [editItemLot, setEditItemLot] = useState('');
  const [editItemPallet, setEditItemPallet] = useState('');
  const [savingItemEdit, setSavingItemEdit] = useState(false);

  // Finish state
  const [finishing, setFinishing] = useState(false);
  const [finalOutcomeBanner, setFinalOutcomeBanner] = useState<{
    type: 'success' | 'warning' | 'danger';
    title: string;
    detail: string;
  } | null>(null);

  const codeInputRef = useRef<HTMLInputElement>(null);
  const qtyInputRef = useRef<HTMLInputElement>(null);

  const loadQueue = useCallback(async () => {
    setLoadingQueue(true);
    try {
      const res = await apiFetch<{ conferences: EntryConferenceSummary[] }>(
        '/api/entry-conferences?scope=queue&blind=true'
      );
      setQueue(res.conferences);
    } catch (err) {
      notify('error', err instanceof Error ? err.message : 'Erro ao carregar fila de conferência.');
    } finally {
      setLoadingQueue(false);
    }
  }, [notify]);

  useEffect(() => {
    void loadQueue();
  }, [loadQueue, dataRevision]);

  const openConference = async (id: string) => {
    setLoadingConf(true);
    setScanFeedback(null);
    setFinalOutcomeBanner(null);
    setEditingItemId(null);
    try {
      const res = await apiFetch<{ conference: EntryConferenceDetail }>(
        `/api/entry-conferences/${id}?blind=true`
      );
      setActiveConf(res.conference);
      setScanCode('');
      setScanQty('1');
      setScanUnit('__STOCK__');
      setScanExpiryDate('');
      setScanLotNumber('');
      setScanPallet(res.conference.defaultPositionCode || '');
      setScanMode(res.conference.status === 'AGUARDANDO RECONFERÊNCIA' ? 'set' : 'add');
      setTimeout(() => codeInputRef.current?.focus(), 80);
    } catch (err) {
      notify('error', err instanceof Error ? err.message : 'Erro ao abrir nota para conferência.');
    } finally {
      setLoadingConf(false);
    }
  };

  const handleScanSubmit = async (e?: React.FormEvent, overrideCode?: string) => {
    if (e) e.preventDefault();
    if (!activeConf) return;
    const codeClean = (overrideCode ?? scanCode).trim();
    if (!codeClean) {
      setScanFeedback({ type: 'error', text: 'Leia ou digite o código de barras do produto.' });
      return;
    }
    const qtyNum = parseNumberBR(scanQty);
    if (!Number.isFinite(qtyNum) || (scanMode === 'add' ? qtyNum <= 0 : qtyNum < 0)) {
      setScanFeedback({
        type: 'error',
        text: scanMode === 'add' ? 'Informe uma quantidade física maior que zero.' : 'Informe uma quantidade física válida (≥ 0).',
      });
      return;
    }

    let isoExpiry: string | undefined;
    if (scanExpiryDate.trim()) {
      const parsedExp = /^\d{4}-\d{2}-\d{2}$/.test(scanExpiryDate.trim())
        ? scanExpiryDate.trim()
        : parseDateToISO(scanExpiryDate.trim());
      if (!parsedExp) {
        setScanFeedback({ type: 'error', text: 'Data de vencimento inválida.' });
        return;
      }
      isoExpiry = parsedExp;
    }

    setSubmittingScan(true);
    setScanFeedback(null);
    try {
      const res = await apiFetch<{
        conference: EntryConferenceDetail;
        matchedItem?: EntryConferenceItem;
      }>(`/api/entry-conferences/${activeConf.id}/scan`, {
        method: 'POST',
        body: JSON.stringify({
          scannedCode: codeClean,
          qty: qtyNum,
          unitUsed: scanUnit.trim().toUpperCase() || undefined,
          mode: scanMode,
          expiryDate: isoExpiry,
          lotNumber: scanLotNumber.trim() || undefined,
          positionCode: scanPallet.trim() ? normalizePositionCode(scanPallet) : undefined,
        }),
      });
      setActiveConf(res.conference);
      setScanCode('');
      setScanQty('1');
      setScanUnit('__STOCK__');
      if (res.matchedItem) {
        const lotsCount = res.matchedItem.countedLots?.length ?? 0;
        const expiryInfo = isoExpiry ? ` (Validade: ${formatDateBR(isoExpiry)})` : '';
        const multiValidityNote = lotsCount > 1 ? ` [${lotsCount} validades registradas para este produto]` : '';
        setScanFeedback({
          type: 'success',
          text: `${res.matchedItem.productName}${expiryInfo}: total conferido agora é ${formatQty(res.matchedItem.countedQty)} ${res.matchedItem.countedUnit}.${multiValidityNote}`,
        });
      }
      setTimeout(() => codeInputRef.current?.focus(), 50);
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Erro ao registrar leitura.';
      setScanFeedback({ type: 'error', text: msg });
      notify('error', msg);
    } finally {
      setSubmittingScan(false);
    }
  };

  const handleStartInlineEdit = (it: EntryConferenceItem, specificLot?: EntryConferenceCountedLot) => {
    setEditingItemId(it.itemId);
    if (specificLot) {
      setEditingLotId(specificLot.lotId);
      setEditItemQty(String(specificLot.qty));
      setEditItemUnit(specificLot.unitUsed || it.countedUnit || it.xmlUnit || it.entryUnit);
      setEditItemExpiry(specificLot.expiryDate || '');
      setEditItemLot(specificLot.lotNumber || '');
      setEditItemPallet(specificLot.positionCode || it.positionCode || '');
    } else {
      setEditingLotId(null);
      setEditItemQty(String(it.countedQty));
      setEditItemUnit(it.countedUnit || it.xmlUnit || it.entryUnit);
      setEditItemExpiry(it.expiryDate || '');
      setEditItemLot(it.lotNumber || '');
      setEditItemPallet(it.positionCode || '');
    }
  };

  const handleSaveInlineEdit = async (itemId: string) => {
    if (!activeConf) return;
    const qtyNum = parseNumberBR(editItemQty);
    if (!Number.isFinite(qtyNum) || qtyNum < 0) {
      notify('error', 'Informe uma quantidade física válida (≥ 0).');
      return;
    }
    let isoExpiry = '';
    if (editItemExpiry.trim()) {
      const parsedExp = /^\d{4}-\d{2}-\d{2}$/.test(editItemExpiry.trim())
        ? editItemExpiry.trim()
        : parseDateToISO(editItemExpiry.trim());
      if (!parsedExp) {
        notify('error', 'Data de vencimento inválida.');
        return;
      }
      isoExpiry = parsedExp;
    }
    setSavingItemEdit(true);
    try {
      const res = await apiFetch<{ conference: EntryConferenceDetail }>(
        `/api/entry-conferences/${activeConf.id}/items/${itemId}`,
        {
          method: 'PUT',
          body: JSON.stringify({
            ...(editingLotId ? { lotId: editingLotId } : {}),
            countedQty: qtyNum,
            unitUsed: editItemUnit.trim().toUpperCase(),
            expiryDate: isoExpiry,
            lotNumber: editItemLot.trim(),
            positionCode: normalizePositionCode(editItemPallet),
          }),
        }
      );
      setActiveConf(res.conference);
      setEditingItemId(null);
      setEditingLotId(null);
      notify('success', editingLotId ? 'Lote/validade atualizado com sucesso.' : 'Quantidade e validade atualizadas.');
    } catch (err) {
      notify('error', err instanceof Error ? err.message : 'Erro ao atualizar contagem.');
    } finally {
      setSavingItemEdit(false);
    }
  };

  const handleRemoveCountedLot = async (itemId: string, lotId: string) => {
    if (!activeConf) return;
    setSavingItemEdit(true);
    try {
      const res = await apiFetch<{ conference: EntryConferenceDetail }>(
        `/api/entry-conferences/${activeConf.id}/items/${itemId}`,
        {
          method: 'PUT',
          body: JSON.stringify({ removeLotId: lotId }),
        }
      );
      setActiveConf(res.conference);
      if (editingLotId === lotId) {
        setEditingItemId(null);
        setEditingLotId(null);
      }
      notify('success', 'Validade/lote removido da contagem.');
    } catch (err) {
      notify('error', err instanceof Error ? err.message : 'Erro ao remover lote da contagem.');
    } finally {
      setSavingItemEdit(false);
    }
  };

  const handleFinishConference = async () => {
    if (!activeConf) return;
    const isReconference = activeConf.status === 'AGUARDANDO RECONFERÊNCIA';
    const endpoint = isReconference
      ? `/api/entry-conferences/${activeConf.id}/finish-reconference`
      : `/api/entry-conferences/${activeConf.id}/finish`;

    setFinishing(true);
    setScanFeedback(null);
    try {
      const res = await apiFetch<{
        status: EntryConferenceDetail['status'];
        committed: boolean;
        hasDivergence: boolean;
        divergentCount?: number;
        alert: string;
        conference: EntryConferenceDetail;
      }>(endpoint, { method: 'POST' });

      setActiveConf(res.conference);
      void loadQueue();

      if (res.committed && res.status === 'CONCLUÍDA') {
        setFinalOutcomeBanner({
          type: 'success',
          title: 'ENTRADA EFETIVADA NO ESTOQUE (CONCLUÍDA)',
          detail: res.alert,
        });
        notify('success', res.alert);
        onStockCommitted();
      } else if (res.status === 'AGUARDANDO RECONFERÊNCIA') {
        setScanMode('set');
        setFinalOutcomeBanner({
          type: 'warning',
          title: 'DIVERGÊNCIA ENCONTRADA – NECESSÁRIA RECONFERÊNCIA',
          detail: `${res.divergentCount ?? 1} produto(s) destacado(s) abaixo precisa(m) de reconferência física. Bipe novamente ou corrija a quantidade física e clique em RECONFERÊNCIA FINALIZADA.`,
        });
        notify('warning', 'DIVERGÊNCIA ENCONTRADA – NECESSÁRIA RECONFERÊNCIA');
      } else if (res.status === 'PENDENTE DE RESOLUÇÃO') {
        setFinalOutcomeBanner({
          type: 'danger',
          title: 'PENDENTE DE RESOLUÇÃO ADMINISTRATIVA',
          detail: res.alert,
        });
        notify('warning', res.alert);
      }
    } catch (err) {
      notify('error', err instanceof Error ? err.message : 'Erro ao finalizar conferência.');
    } finally {
      setFinishing(false);
    }
  };

  // ==================== QUEUE LIST VIEW ====================
  if (!activeConf) {
    return (
      <div className="space-y-4">
        <div className="bg-white border border-slate-200 rounded-lg p-4 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
          <div>
            <h2 className="font-display text-base font-bold text-slate-900 flex items-center gap-2">
              <ClipboardCheck className="w-5 h-5 text-blue-700" />
              <span>Conferência de Entradas (Fila Pendente)</span>
            </h2>
            <p className="text-xs text-slate-500 mt-0.5">
              Selecione uma nota fiscal aguardando conferência ou reconferência cega. As quantidades do XML permanecem ocultas durante toda a contagem.
            </p>
          </div>
          <button
            type="button"
            onClick={() => void loadQueue()}
            className="min-h-[44px] px-4 py-2 text-xs font-semibold text-slate-700 bg-white border border-slate-300 hover:bg-slate-50 rounded-md inline-flex items-center justify-center gap-1.5 shrink-0"
          >
            <RefreshCw className="w-4 h-4" />
            <span>Atualizar Fila</span>
          </button>
        </div>

        {loadingQueue ? (
          <div className="bg-white border border-slate-200 rounded-lg p-10 text-center text-sm text-slate-400">
            Carregando notas aguardando conferência...
          </div>
        ) : queue.length === 0 ? (
          <div className="bg-white border border-slate-200 rounded-lg p-10 text-center space-y-1.5">
            <CheckCircle2 className="w-8 h-8 text-emerald-600 mx-auto" />
            <p className="text-sm font-semibold text-slate-800">Nenhuma nota pendente na fila de conferência</p>
            <p className="text-xs text-slate-500">
              Quando novas notas fiscais forem importadas em Entradas com Conferência, elas aparecerão aqui automaticamente.
            </p>
          </div>
        ) : (
          <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
            {queue.map((conf) => {
              const isReconf = conf.status === 'AGUARDANDO RECONFERÊNCIA';
              return (
                <button
                  key={conf.id}
                  type="button"
                  onClick={() => void openConference(conf.id)}
                  disabled={loadingConf}
                  className={`text-left p-4 rounded-lg border transition-colors bg-white hover:border-blue-500 ${
                    isReconf ? 'border-amber-300 bg-amber-50/30' : 'border-slate-200'
                  }`}
                >
                  <div className="flex items-start justify-between gap-2">
                    <div>
                      <p className="font-mono text-sm font-bold text-slate-900">NF {conf.invoiceNumber}</p>
                      <p className="text-xs text-slate-600 mt-0.5 truncate max-w-[260px]">
                        {conf.supplierName || 'Fornecedor não informado'}
                      </p>
                    </div>
                    <span
                      className={`px-2 py-1 text-[11px] font-semibold border rounded shrink-0 ${
                        isReconf
                          ? 'bg-amber-100 text-amber-900 border-amber-300'
                          : conf.status === 'EM CONFERÊNCIA'
                          ? 'bg-blue-50 text-blue-800 border-blue-200'
                          : 'bg-slate-100 text-slate-800 border-slate-300'
                      }`}
                    >
                      {conf.status}
                    </span>
                  </div>

                  <div className="mt-3 pt-3 border-t border-slate-100 grid grid-cols-3 gap-2 text-xs">
                    <div>
                      <span className="text-slate-400 block text-[11px]">Data</span>
                      <strong className="font-mono text-slate-800 tabular-nums">{formatDateBR(conf.issueDate)}</strong>
                    </div>
                    <div>
                      <span className="text-slate-400 block text-[11px]">Destino</span>
                      <strong className="text-slate-800">{conf.stockPoolLabel}</strong>
                    </div>
                    <div className="text-right">
                      <span className="text-slate-400 block text-[11px]">Produtos</span>
                      <strong className="font-mono text-slate-900 tabular-nums">
                        {conf.countedItemsCount}/{conf.itemsCount} bipados
                      </strong>
                    </div>
                  </div>
                </button>
              );
            })}
          </div>
        )}
      </div>
    );
  }

  // ==================== ACTIVE BLIND CONFERENCE / RECONFERENCE VIEW ====================
  const isReconference = activeConf.status === 'AGUARDANDO RECONFERÊNCIA';
  const isEditablePhase =
    activeConf.status === 'AGUARDANDO CONFERÊNCIA' ||
    activeConf.status === 'EM CONFERÊNCIA' ||
    activeConf.status === 'AGUARDANDO RECONFERÊNCIA';

  return (
    <div className="space-y-4">
      {/* Top Bar */}
      <div className="bg-white border border-slate-200 rounded-lg p-4 space-y-3">
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
          <div className="flex items-start gap-3">
            <button
              type="button"
              onClick={() => {
                setActiveConf(null);
                setCameraOpen(false);
                void loadQueue();
              }}
              className="min-h-[44px] px-3 py-2 text-xs font-semibold text-slate-700 bg-slate-100 hover:bg-slate-200 rounded-md inline-flex items-center gap-1.5 shrink-0"
            >
              <ArrowLeft className="w-4 h-4" />
              <span>Voltar à Fila</span>
            </button>
            <div>
              <h2 className="font-display text-base font-bold text-slate-900 flex flex-wrap items-center gap-2">
                <span>NF {activeConf.invoiceNumber}</span>
                <span
                  className={`px-2 py-0.5 text-[11px] font-semibold border rounded ${
                    isReconference
                      ? 'bg-amber-100 text-amber-900 border-amber-300'
                      : activeConf.status === 'CONCLUÍDA'
                      ? 'bg-emerald-50 text-emerald-800 border-emerald-200'
                      : activeConf.status === 'PENDENTE DE RESOLUÇÃO'
                      ? 'bg-red-50 text-red-800 border-red-200'
                      : 'bg-blue-50 text-blue-800 border-blue-200'
                  }`}
                >
                  {activeConf.status}
                </span>
              </h2>
              <p className="text-xs text-slate-500 mt-0.5">
                {activeConf.supplierName || '-'} · Destino: <strong className="text-slate-800">{activeConf.stockPoolLabel}</strong> ·{' '}
                {activeConf.itemsCount} produto(s) · <strong>Conferência Cega</strong>
              </p>
            </div>
          </div>

          {isEditablePhase && (
            <button
              type="button"
              onClick={() => void handleFinishConference()}
              disabled={finishing}
              className={`min-h-[44px] px-5 py-2.5 text-xs sm:text-sm font-bold text-white rounded-md inline-flex items-center justify-center gap-2 shrink-0 disabled:opacity-50 ${
                isReconference
                  ? 'bg-amber-600 hover:bg-amber-700'
                  : 'bg-emerald-700 hover:bg-emerald-800'
              }`}
            >
              <CheckCircle2 className="w-4 h-4" />
              <span>
                {finishing
                  ? 'Validando...'
                  : isReconference
                  ? 'RECONFERÊNCIA FINALIZADA'
                  : 'CONFERÊNCIA FINALIZADA'}
              </span>
            </button>
          )}
        </div>

        {/* Divergence Alert Banner */}
        {isReconference && !finalOutcomeBanner && (
          <div className="p-3.5 rounded-md bg-amber-50 border border-amber-300 text-xs text-amber-950 flex items-start gap-2.5">
            <AlertTriangle className="w-5 h-5 text-amber-600 shrink-0 mt-0.5" />
            <div>
              <p className="font-bold text-sm text-amber-900">
                DIVERGÊNCIA ENCONTRADA – NECESSÁRIA RECONFERÊNCIA
              </p>
              <p className="mt-0.5">
                Confira fisicamente os produtos destacados em amarelo abaixo, bipe o código de barras ou clique em <strong>Corrigir</strong> para informar a nova quantidade e finalize em <strong>RECONFERÊNCIA FINALIZADA</strong>.
              </p>
            </div>
          </div>
        )}

        {finalOutcomeBanner && (
          <div
            className={`p-3.5 rounded-md border text-xs flex items-start gap-2.5 ${
              finalOutcomeBanner.type === 'success'
                ? 'bg-emerald-50 border-emerald-300 text-emerald-950'
                : finalOutcomeBanner.type === 'warning'
                ? 'bg-amber-50 border-amber-300 text-amber-950'
                : 'bg-red-50 border-red-300 text-red-950'
            }`}
          >
            {finalOutcomeBanner.type === 'success' ? (
              <CheckCircle2 className="w-5 h-5 text-emerald-600 shrink-0 mt-0.5" />
            ) : (
              <AlertTriangle
                className={`w-5 h-5 shrink-0 mt-0.5 ${
                  finalOutcomeBanner.type === 'warning' ? 'text-amber-600' : 'text-red-600'
                }`}
              />
            )}
            <div>
              <p className="font-bold text-sm">{finalOutcomeBanner.title}</p>
              <p className="mt-0.5">{finalOutcomeBanner.detail}</p>
            </div>
          </div>
        )}
      </div>

      {/* Scanner Input Card (Only during active conference / reconference) */}
      {isEditablePhase && (
        <div className="bg-white border border-slate-200 rounded-lg p-4 space-y-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h3 className="font-display text-sm font-semibold text-slate-900 flex items-center gap-2">
              <ScanBarcode className="w-4 h-4 text-blue-700" />
              <span>{isReconference ? 'Reconferir Produto pelo Código de Barras' : 'Bipar Produto da Nota Fiscal'}</span>
            </h3>
            <div className="flex items-center gap-2">
              <button
                type="button"
                onClick={() => setCameraOpen((prev) => !prev)}
                className="min-h-[44px] px-3.5 py-2 text-xs font-semibold text-blue-800 bg-blue-50 border border-blue-200 hover:bg-blue-100 rounded-md inline-flex items-center gap-1.5"
              >
                <Camera className="w-4 h-4" />
                <span>{cameraOpen ? 'Fechar Câmera' : 'Usar Câmera'}</span>
              </button>
            </div>
          </div>

          <BarcodeCameraScanner
            open={cameraOpen}
            onDetected={(code) => {
              setScanCode(code);
              setCameraOpen(false);
              setScanFeedback({
                type: 'success',
                text: `Código de barras "${code}" lido. Digite a Quantidade e a Data de Vencimento e clique em Registrar Leitura.`,
              });
              setTimeout(() => {
                qtyInputRef.current?.focus();
                qtyInputRef.current?.select();
              }, 60);
            }}
            onClose={() => setCameraOpen(false)}
          />

          <form onSubmit={handleScanSubmit} className="grid grid-cols-1 sm:grid-cols-12 gap-3 items-end">
            <div className="sm:col-span-3 space-y-1">
              <label className="block text-xs font-semibold text-slate-700">Código de Barras (EAN) ou Código *</label>
              <input
                ref={codeInputRef}
                value={scanCode}
                onChange={(e) => setScanCode(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' && scanCode.trim()) {
                    e.preventDefault();
                    qtyInputRef.current?.focus();
                    qtyInputRef.current?.select();
                  }
                }}
                placeholder="Bipe ou digite o EAN..."
                className="w-full min-h-[44px] px-3 py-2 text-sm font-mono border border-slate-300 rounded-md focus:outline-none focus:ring-2 focus:ring-blue-600"
              />
            </div>

            <div className="sm:col-span-2 space-y-1">
              <label className="block text-xs font-semibold text-slate-700">Quantidade física *</label>
              <input
                ref={qtyInputRef}
                type="number"
                step="any"
                min={scanMode === 'add' ? '0.0001' : '0'}
                value={scanQty}
                onChange={(e) => setScanQty(e.target.value)}
                className="w-full min-h-[44px] px-3 py-2 text-sm font-mono text-right border border-slate-300 rounded-md focus:outline-none focus:ring-2 focus:ring-blue-600"
              />
            </div>

            <div className="sm:col-span-2 space-y-1">
              <label className="block text-xs font-semibold text-slate-700">Unidade conferida *</label>
              <select aria-label="Unidade conferida" value={scanUnit} onChange={e=>setScanUnit(e.target.value)} className="w-full min-h-[44px] border rounded-md px-2 bg-white text-sm">
                <option value="__STOCK__">Caixa (unidade de estoque)</option>
                {[...new Set(['UN', ...(activeConf?.items || []).flatMap(it=>[it.entryUnit,it.stockUnit]).filter(Boolean)])].map(u=><option key={u} value={u}>{u}</option>)}
              </select>
              <p className="text-xs text-slate-500">Caixas são convertidas pela quantidade por caixa do cadastro. A unidade original da nota é preservada.</p>
            </div>
            <div className="sm:col-span-2 space-y-1">
              <label className="block text-xs font-semibold text-slate-700 flex items-center gap-1">
                <Calendar className="w-3.5 h-3.5 text-blue-700" />
                <span>Data de Vencimento</span>
              </label>
              <input
                type="date"
                value={scanExpiryDate}
                onChange={(e) => setScanExpiryDate(e.target.value)}
                title="Informe a data de vencimento do lote conferido (suporta múltiplas validades para o mesmo produto)"
                className="w-full min-h-[44px] px-2.5 py-2 text-xs font-mono border border-slate-300 rounded-md bg-white focus:outline-none focus:ring-2 focus:ring-blue-600"
              />
            </div>

            <div className="sm:col-span-1 space-y-1">
              <label className="block text-xs font-medium text-slate-700">Lote (opc.)</label>
              <input
                value={scanLotNumber}
                onChange={(e) => setScanLotNumber(e.target.value)}
                placeholder="Lote"
                className="w-full min-h-[44px] px-2 py-2 text-xs font-mono border border-slate-300 rounded-md"
              />
            </div>

            <div className="sm:col-span-1 space-y-1">
              <label className="block text-xs font-medium text-slate-700">Modo</label>
              <select
                value={scanMode}
                onChange={(e) => setScanMode(e.target.value as 'add' | 'set')}
                className="w-full min-h-[44px] px-2 py-2 text-xs font-medium border border-slate-300 rounded-md bg-white"
              >
                <option value="add">Somar (+)</option>
                <option value="set">Substituir (=)</option>
              </select>
            </div>

            <div className="sm:col-span-1 space-y-1">
              <label className="block text-xs font-medium text-slate-700">Nº Palete</label>
              <input
                value={scanPallet}
                onChange={(e) => setScanPallet(e.target.value.toUpperCase())}
                placeholder="Ex: 1"
                className="w-full min-h-[44px] px-2 py-2 text-xs font-mono border border-slate-300 rounded-md"
              />
            </div>

            <div className="sm:col-span-2">
              <button
                type="submit"
                disabled={submittingScan}
                className="w-full min-h-[44px] px-4 py-2 text-xs font-bold text-white bg-blue-700 hover:bg-blue-800 rounded-md disabled:opacity-50"
              >
                {submittingScan ? 'Registrando...' : 'Registrar Leitura'}
              </button>
            </div>
          </form>

          <p className="text-[11px] text-slate-500">
            <strong>Múltiplas validades:</strong> se o mesmo produto possuir mais de uma data de vencimento na entrada, basta bipar cada lote informando sua quantidade e respectiva data de vencimento. O sistema manterá os registros separados por validade sem sobrescrever o anterior.
          </p>

          {scanFeedback && (
            <div
              className={`p-3 rounded-md border text-xs font-semibold flex items-center gap-2 ${
                scanFeedback.type === 'error'
                  ? 'bg-red-50 border-red-200 text-red-800'
                  : 'bg-emerald-50 border-emerald-200 text-emerald-800'
              }`}
            >
              {scanFeedback.type === 'error' ? (
                <AlertTriangle className="w-4 h-4 text-red-600 shrink-0" />
              ) : (
                <CheckCircle2 className="w-4 h-4 text-emerald-600 shrink-0" />
              )}
              <span>{scanFeedback.text}</span>
            </div>
          )}
        </div>
      )}

      {/* Products List (STRICTLY BLIND — NO XML QUANTITY COLUMN!) */}
      <div className="bg-white border border-slate-200 rounded-lg overflow-hidden">
        <div className="px-4 py-3 border-b border-slate-200 flex items-center justify-between">
          <h3 className="font-display text-sm font-semibold text-slate-900">
            Produtos da Nota Fiscal ({activeConf.itemsCount}) — Quantidade do XML oculta
          </h3>
          <span className="text-xs font-mono text-slate-500 tabular-nums">
            {activeConf.countedItemsCount}/{activeConf.itemsCount} conferido(s)
          </span>
        </div>

        <div className="overflow-x-auto">
          <table className="w-full text-xs border-collapse">
            <thead className="bg-slate-50 border-b border-slate-200 text-slate-600">
              <tr>
                <th className="py-2.5 px-3 text-left font-semibold">Produto</th>
                <th className="py-2.5 px-3 text-left font-semibold">EAN / Código</th>
                <th className="py-2.5 px-3 text-left font-semibold">Unid.</th>
                <th className="py-2.5 px-3 text-right font-semibold">Qtd. Conferida</th>
                <th className="py-2.5 px-3 text-left font-semibold min-w-[230px]">Lotes / Validades Conferidas</th>
                <th className="py-2.5 px-3 text-left font-semibold">Nº Palete</th>
                <th className="py-2.5 px-3 text-left font-semibold">Situação</th>
                {isEditablePhase && <th className="py-2.5 px-3 text-right font-semibold">Ação</th>}
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100">
              {activeConf.items.map((it) => {
                const isEditingItem = editingItemId === it.itemId && !editingLotId;
                const countedLots = it.countedLots ?? [];
                const rowHighlight =
                  it.divergent && isReconference
                    ? 'bg-amber-50/70'
                    : it.divergent && activeConf.status === 'PENDENTE DE RESOLUÇÃO'
                    ? 'bg-red-50/50'
                    : it.countedUnits > 0
                    ? 'bg-emerald-50/25'
                    : 'hover:bg-slate-50';

                return (
                  <tr key={it.itemId} className={rowHighlight}>
                    <td className="py-2.5 px-3 align-top">
                      <div className="font-semibold text-slate-900">{it.productName}</div>
                      {countedLots.length > 1 && (
                        <span className="inline-block mt-1 px-1.5 py-0.5 text-[10px] font-bold bg-blue-100 text-blue-800 rounded">
                          {countedLots.length} validades registradas
                        </span>
                      )}
                    </td>
                    <td className="py-2.5 px-3 font-mono text-slate-700 whitespace-nowrap align-top">
                      <div>{it.ean || '-'}</div>
                      <div className="text-[11px] text-slate-400">Cód: {it.entryCode || '-'}</div>
                    </td>
                    <td className="py-2.5 px-3 font-mono text-slate-700 align-top">{it.countedUnit || it.xmlUnit}</td>
                    <td className="py-2.5 px-3 text-right font-mono tabular-nums whitespace-nowrap align-top">
                      {isEditingItem ? (
                        <div className="inline-flex items-center gap-1">
                          <input
                            type="number"
                            step="any"
                            min="0"
                            value={editItemQty}
                            onChange={(e) => setEditItemQty(e.target.value)}
                            className="w-24 px-2 py-1 text-right font-mono border border-blue-400 rounded bg-white"
                          />
                          <select
                            value={editItemUnit}
                            onChange={(e) => setEditItemUnit(e.target.value)}
                            className="px-1.5 py-1 font-mono border border-slate-300 rounded bg-white"
                          >
                            <option value={it.entryUnit}>{it.entryUnit}</option>
                            {it.stockUnit !== it.entryUnit && <option value={it.stockUnit}>{it.stockUnit}</option>}
                          </select>
                        </div>
                      ) : (
                        <div>
                          <div className="font-bold text-slate-900">
                            {formatQty(it.countedQty)} {it.countedUnit}
                          </div>
                          {it.countedUnits > 0 && (
                            <div className="text-[11px] text-slate-500">
                              {formatBoxesAndUnits(it.countedUnits, it.qtyPerBox, it.stockUnit, it.entryUnit, false)}
                            </div>
                          )}
                        </div>
                      )}
                    </td>

                    {/* Lotes / Validades Conferidas column */}
                    <td className="py-2.5 px-3 align-top">
                      {isEditingItem ? (
                        <div className="flex flex-wrap items-center gap-1.5">
                          <input
                            type="date"
                            value={editItemExpiry}
                            onChange={(e) => setEditItemExpiry(e.target.value)}
                            className="px-2 py-1 text-xs font-mono border border-blue-400 rounded bg-white"
                          />
                          <input
                            value={editItemLot}
                            onChange={(e) => setEditItemLot(e.target.value)}
                            placeholder="Nº Lote"
                            className="w-24 px-2 py-1 text-xs font-mono border border-slate-300 rounded bg-white"
                          />
                        </div>
                      ) : countedLots.length > 0 ? (
                        <div className="space-y-1.5">
                          {countedLots.map((cl, lotIdx) => {
                            const isEditingThisLot = editingItemId === it.itemId && editingLotId === cl.lotId;
                            if (isEditingThisLot) {
                              return (
                                <div
                                  key={cl.lotId}
                                  className="p-2 rounded bg-blue-50 border border-blue-300 flex flex-wrap items-center gap-1.5"
                                >
                                  <span className="font-bold text-[11px] text-blue-900">
                                    Lote {lotIdx + 1}:
                                  </span>
                                  <input
                                    type="number"
                                    step="any"
                                    min="0"
                                    value={editItemQty}
                                    onChange={(e) => setEditItemQty(e.target.value)}
                                    className="w-20 px-1.5 py-1 text-xs font-mono text-right border border-blue-400 rounded bg-white"
                                  />
                                  <span className="font-mono text-[11px]">{cl.unitUsed || it.countedUnit}</span>
                                  <input
                                    type="date"
                                    value={editItemExpiry}
                                    onChange={(e) => setEditItemExpiry(e.target.value)}
                                    className="px-1.5 py-1 text-xs font-mono border border-blue-400 rounded bg-white"
                                  />
                                  <input
                                    value={editItemLot}
                                    onChange={(e) => setEditItemLot(e.target.value)}
                                    placeholder="Lote"
                                    className="w-20 px-1.5 py-1 text-xs font-mono border border-slate-300 rounded bg-white"
                                  />
                                  <button
                                    type="button"
                                    onClick={() => void handleSaveInlineEdit(it.itemId)}
                                    disabled={savingItemEdit}
                                    className="p-1 text-white bg-emerald-700 hover:bg-emerald-800 rounded"
                                    title="Salvar lote"
                                  >
                                    <Check className="w-3 h-3" />
                                  </button>
                                  <button
                                    type="button"
                                    onClick={() => {
                                      setEditingItemId(null);
                                      setEditingLotId(null);
                                    }}
                                    className="p-1 text-slate-600 bg-white border border-slate-300 hover:bg-slate-100 rounded"
                                    title="Cancelar"
                                  >
                                    <X className="w-3 h-3" />
                                  </button>
                                </div>
                              );
                            }
                            return (
                              <div
                                key={cl.lotId}
                                className="px-2 py-1 rounded bg-slate-50 border border-slate-200 flex items-center justify-between gap-2 text-[11px]"
                              >
                                <div className="font-mono">
                                  <strong className="text-slate-800">Lote {lotIdx + 1}:</strong>{' '}
                                  <span className="font-bold text-blue-800">
                                    {formatQty(cl.qty)} {cl.unitUsed || it.countedUnit}
                                  </span>
                                  {' · '}
                                  <span className={cl.expiryDate ? 'text-slate-900 font-semibold' : 'text-amber-700'}>
                                    Val: {cl.expiryDate ? formatDateBR(cl.expiryDate) : 'Não informada'}
                                  </span>
                                  {cl.lotNumber ? ` · Cód.Lote: ${cl.lotNumber}` : ''}
                                </div>
                                {isEditablePhase && (
                                  <div className="inline-flex items-center gap-1 shrink-0">
                                    <button
                                      type="button"
                                      onClick={() => handleStartInlineEdit(it, cl)}
                                      className="p-1 text-blue-700 hover:bg-blue-100 rounded"
                                      title="Editar quantidade ou validade deste lote"
                                    >
                                      <Pencil className="w-3 h-3" />
                                    </button>
                                    {countedLots.length > 1 && (
                                      <button
                                        type="button"
                                        onClick={() => void handleRemoveCountedLot(it.itemId, cl.lotId)}
                                        disabled={savingItemEdit}
                                        className="p-1 text-red-600 hover:bg-red-100 rounded"
                                        title="Remover esta validade"
                                      >
                                        <Trash2 className="w-3 h-3" />
                                      </button>
                                    )}
                                  </div>
                                )}
                              </div>
                            );
                          })}
                        </div>
                      ) : it.expiryDate || it.lotNumber ? (
                        <div className="font-mono text-[11px] text-slate-700">
                          {it.expiryDate ? `Val: ${formatDateBR(it.expiryDate)}` : 'Sem validade'}
                          {it.lotNumber ? ` · Lote: ${it.lotNumber}` : ''}
                        </div>
                      ) : (
                        <span className="text-slate-400 text-[11px]">Aguardando leitura</span>
                      )}
                    </td>

                    <td className="py-2.5 px-3 font-mono align-top">
                      {isEditingItem ? (
                        <input
                          value={editItemPallet}
                          onChange={(e) => setEditItemPallet(e.target.value.toUpperCase())}
                          placeholder="Palete"
                          className="w-20 px-2 py-1 font-mono border border-slate-300 rounded bg-white"
                        />
                      ) : (
                        formatPalletLabel(it.positionCode)
                      )}
                    </td>
                    <td className="py-2.5 px-3 whitespace-nowrap align-top">
                      {it.divergent && isReconference ? (
                        <span className="inline-flex items-center gap-1 px-2 py-0.5 text-[11px] font-bold text-amber-900 bg-amber-100 border border-amber-300 rounded">
                          <AlertTriangle className="w-3 h-3" />
                          <span>Divergente — Reconferir</span>
                        </span>
                      ) : it.divergent && activeConf.status === 'PENDENTE DE RESOLUÇÃO' ? (
                        <span className="inline-flex items-center gap-1 px-2 py-0.5 text-[11px] font-bold text-red-800 bg-red-100 border border-red-200 rounded">
                          <AlertTriangle className="w-3 h-3" />
                          <span>Divergente (Resolução Admin)</span>
                        </span>
                      ) : it.countedUnits > 0 || it.conferred ? (
                        <span className="text-emerald-700 font-semibold">
                          Conferido ({it.scans.length} leitura{it.scans.length === 1 ? '' : 's'})
                        </span>
                      ) : (
                        <span className="text-slate-400">Não bipado</span>
                      )}
                    </td>
                    {isEditablePhase && (
                      <td className="py-2.5 px-3 text-right whitespace-nowrap align-top">
                        {isEditingItem ? (
                          <div className="inline-flex items-center gap-1">
                            <button
                              type="button"
                              onClick={() => void handleSaveInlineEdit(it.itemId)}
                              disabled={savingItemEdit}
                              className="p-1.5 text-white bg-emerald-700 hover:bg-emerald-800 rounded"
                              title="Salvar quantidade e validade"
                            >
                              <Check className="w-3.5 h-3.5" />
                            </button>
                            <button
                              type="button"
                              onClick={() => {
                                setEditingItemId(null);
                                setEditingLotId(null);
                              }}
                              className="p-1.5 text-slate-600 bg-slate-100 hover:bg-slate-200 rounded"
                              title="Cancelar"
                            >
                              <X className="w-3.5 h-3.5" />
                            </button>
                          </div>
                        ) : (
                          <div className="inline-flex items-center gap-1.5">
                            <button
                              type="button"
                              onClick={() => {
                                setScanCode(it.ean || it.entryCode || '');
                                setScanUnit('__STOCK__');
                                setScanFeedback({
                                  type: 'success',
                                  text: `Produto "${it.productName}" selecionado para leitura. Confirme/bipe o código de barras, digite a quantidade e a data de vencimento.`,
                                });
                                codeInputRef.current?.scrollIntoView({ behavior: 'smooth', block: 'center' });
                                setTimeout(() => {
                                  codeInputRef.current?.focus();
                                  codeInputRef.current?.select();
                                }, 60);
                              }}
                              className="px-2.5 py-1 text-xs font-bold text-white bg-blue-700 hover:bg-blue-800 rounded inline-flex items-center gap-1 cursor-pointer"
                            >
                              <ScanBarcode className="w-3.5 h-3.5" />
                              <span>Ler Produto</span>
                            </button>
                            <button
                              type="button"
                              onClick={() => handleStartInlineEdit(it)}
                              className="px-2.5 py-1 text-xs font-medium text-blue-700 bg-blue-50 hover:bg-blue-100 rounded inline-flex items-center gap-1"
                            >
                              <Pencil className="w-3 h-3" />
                              <span>Corrigir</span>
                            </button>
                          </div>
                        )}
                      </td>
                    )}
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      </div>
    </div>
  );
}
