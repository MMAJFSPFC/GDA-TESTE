import React, { useState, useMemo, useEffect, useCallback } from 'react';
import { Pencil, X, Save, History, Search, AlertTriangle } from 'lucide-react';
import { apiFetch } from '../utils/api';
import {
  calculateConvertedBoxes,
  formatBoxesAndUnits,
  formatDateBR,
  formatDateTimeBR,
  formatPalletLabel,
  formatQty,
  normalizePositionCode,
  parseNumberBR,
  roundUnits,
  unitsFromBoxes,
} from '../utils/formatters';
import { getStockPoolLabel } from '../utils/productIdentification';
import type { ExitRecord, MovementTypeItem, StockLot, StockPool, StockSummaryItem, UnitItem } from '../types/wms';

interface ExitFullEditModalProps {
  exit: ExitRecord | null;
  products: StockSummaryItem[];
  positions?: Set<string>;
  activeLots: StockLot[];
  exitTypes: MovementTypeItem[];
  units: UnitItem[];
  onClose: () => void;
  onSaved: () => void;
  notify: (type: 'success' | 'error' | 'warning', msg: string) => void;
}

export function ExitFullEditModal({
  exit,
  products,
  activeLots,
  exitTypes,
  units,
  onClose,
  onSaved,
  notify,
}: ExitFullEditModalProps) {
  const [productSearch, setProductSearch] = useState('');
  const [form, setForm] = useState({
    exitDate: '',
    productId: '',
    exitCode: '',
    ean: '',
    description: '',
    unitUsed: '',
    originalQty: '',
    expiryDate: '',
    exitType: '',
    stockPool: 'normal' as StockPool,
    positionCode: '',
    invoiceNumber: '',
    lotNumber: '',
    manufactureDate: '',
    notes: '',
    reason: '',
  });
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    if (!exit) return;
    setProductSearch('');
    setForm({
      exitDate: (exit.exitDate || '').slice(0, 10),
      productId: exit.productId || '',
      exitCode: exit.exitCodeSnapshot || '',
      ean: exit.eanSnapshot || '',
      description: (exit.productNameSnapshot || '').toUpperCase(),
      unitUsed: (exit.unitUsed || 'CX').toUpperCase(),
      originalQty: String(exit.originalQty ?? ''),
      expiryDate: (exit.expiryDate || '').slice(0, 10),
      exitType: exit.exitType || exitTypes[0]?.name || 'Venda',
      stockPool: exit.stockPool || 'normal',
      positionCode: (exit.positionCode || '').toUpperCase(),
      invoiceNumber: exit.invoiceNumber || '',
      lotNumber: exit.lotNumber || '',
      manufactureDate: (exit.manufactureDate || '').slice(0, 10),
      notes: exit.notes || '',
      reason: '',
    });
  }, [exit, exitTypes]);

  const productsById = useMemo(() => new Map(products.map((p) => [p.id, p])), [products]);

  const filteredProducts = useMemo(() => {
    const q = productSearch.trim().toLowerCase();
    const list = products.filter((p) => p.status === 'Ativo' || p.id === exit?.productId || p.id === form.productId);
    if (!q) return list.slice(0, 200);
    const matched = list.filter(
      (p) =>
        p.name.toLowerCase().includes(q) ||
        p.exitCode.toLowerCase().includes(q) ||
        p.entryCode.toLowerCase().includes(q) ||
        p.ean.toLowerCase().includes(q)
    );
    if (form.productId && !matched.some((p) => p.id === form.productId)) {
      const current = products.find((p) => p.id === form.productId);
      if (current) return [current, ...matched.slice(0, 199)];
    }
    return matched.slice(0, 200);
  }, [products, productSearch, exit?.productId, form.productId]);

  const selectedProduct = useMemo(
    () => productsById.get(form.productId),
    [productsById, form.productId]
  );

  const unitOptions = useMemo(() => {
    const set = new Set<string>();
    if (form.unitUsed) set.add(form.unitUsed.toUpperCase());
    if (selectedProduct?.stockUnit) set.add(selectedProduct.stockUnit.toUpperCase());
    if (selectedProduct?.entryUnit) set.add(selectedProduct.entryUnit.toUpperCase());
    for (const u of units) {
      if (u.code) set.add(u.code.toUpperCase());
    }
    return Array.from(set);
  }, [form.unitUsed, selectedProduct, units]);

  const getLotUnits = useCallback(
    (l: StockLot) => {
      const prod = productsById.get(l.productId);
      const qpb = l.qtyPerBox ?? prod?.qtyPerBox ?? 1;
      return l.remainingQtyUnits ?? unitsFromBoxes(l.remainingQtyBoxes, qpb);
    },
    [productsById]
  );

  // Units from the original exit that will be returned to its original product+pool+position upon edit
  const returnedOriginalUnitsByPos = useMemo(() => {
    const map = new Map<string, number>();
    if (!exit) return map;
    const oldProd = productsById.get(exit.productId);
    const oldQpb = oldProd?.qtyPerBox ?? (exit.conversionFactor > 1 ? exit.conversionFactor : 1);
    for (const alloc of exit.lotAllocations ?? []) {
      if (!alloc.lotId || alloc.isDeficit) continue;
      const pos = normalizePositionCode(alloc.positionCode || exit.positionCode);
      const u = alloc.qtyUnits ?? unitsFromBoxes(alloc.qtyBoxes, oldQpb);
      map.set(pos, roundUnits((map.get(pos) ?? 0) + u));
    }
    return map;
  }, [exit, productsById]);

  const suggestedPositions = useMemo(() => {
    if (!selectedProduct) return [];
    const byPos = new Map<string, { positionCode: string; units: number; earliestExpiry: string }>();
    for (const l of activeLots) {
      if (l.productId !== selectedProduct.id || l.stockPool !== form.stockPool) continue;
      const lotUnits = getLotUnits(l);
      const pos = normalizePositionCode(l.positionCode);
      const cur = byPos.get(pos);
      if (cur) {
        cur.units = roundUnits(cur.units + lotUnits);
        if (l.expiryDate && (!cur.earliestExpiry || l.expiryDate < cur.earliestExpiry)) {
          cur.earliestExpiry = l.expiryDate;
        }
      } else {
        byPos.set(pos, {
          positionCode: pos,
          units: lotUnits,
          earliestExpiry: l.expiryDate,
        });
      }
    }
    // Include units that will be freed from the original exit if same product and pool
    if (exit && exit.productId === selectedProduct.id && exit.stockPool === form.stockPool) {
      for (const [pos, freedUnits] of returnedOriginalUnitsByPos.entries()) {
        if (freedUnits <= 0) continue;
        const cur = byPos.get(pos);
        if (cur) {
          cur.units = roundUnits(cur.units + freedUnits);
        } else {
          byPos.set(pos, {
            positionCode: pos,
            units: freedUnits,
            earliestExpiry: exit.expiryDate || '',
          });
        }
      }
    }
    return Array.from(byPos.values()).sort((a, b) =>
      (a.earliestExpiry || '9999-12-31').localeCompare(b.earliestExpiry || '9999-12-31')
    );
  }, [activeLots, selectedProduct, form.stockPool, getLotUnits, exit, returnedOriginalUnitsByPos]);

  const normalizedPos = normalizePositionCode(form.positionCode);
  const availableUnitsInPos = useMemo(() => {
    if (!normalizedPos) {
      return roundUnits(suggestedPositions.reduce((s, sp) => s + sp.units, 0));
    }
    const found = suggestedPositions.find((sp) => sp.positionCode === normalizedPos);
    return found?.units ?? 0;
  }, [suggestedPositions, normalizedPos]);

  const preview = useMemo(() => {
    if (!exit) return { factor: 0, convertedQty: 0, convertedUnits: 0, error: undefined as string | undefined };
    const qtyNum = parseNumberBR(form.originalQty);
    const stockUnit = selectedProduct?.stockUnit || 'CX';
    const qtyPerBox =
      selectedProduct?.qtyPerBox ?? (exit.conversionFactor > 1 ? exit.conversionFactor : 1);
    return calculateConvertedBoxes(qtyNum, form.unitUsed, stockUnit, qtyPerBox);
  }, [exit, selectedProduct, form.originalQty, form.unitUsed]);

  const insufficientStock = Boolean(
    selectedProduct &&
      (preview.convertedUnits ?? 0) > 0 &&
      availableUnitsInPos < (preview.convertedUnits ?? 0) - 1e-5
  );

  if (!exit) return null;

  const handleSelectProduct = (newProdId: string) => {
    const prod = productsById.get(newProdId);
    if (!prod) {
      setForm((prev) => ({ ...prev, productId: newProdId }));
      return;
    }
    setForm((prev) => ({
      ...prev,
      productId: prod.id,
      exitCode: prod.exitCode || '',
      ean: prod.ean || '',
      description: prod.name.toUpperCase(),
      unitUsed: (prod.stockUnit || prev.unitUsed || 'CX').toUpperCase(),
    }));
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!form.exitDate) {
      notify('error', 'Informe a data da saída.');
      return;
    }
    if (!form.productId) {
      notify('error', 'Selecione o produto.');
      return;
    }
    const qtyNum = parseNumberBR(form.originalQty);
    if (!Number.isFinite(qtyNum) || qtyNum <= 0) {
      notify('error', 'Informe uma quantidade maior que zero.');
      return;
    }
    const normalizedUnit = form.unitUsed.trim().toUpperCase();
    if (!normalizedUnit) {
      notify('error', 'Informe a unidade de medida.');
      return;
    }
    const pos = normalizePositionCode(form.positionCode);
    if (!form.exitType.trim()) {
      notify('error', 'Informe o tipo de saída.');
      return;
    }

    setSaving(true);
    try {
      await apiFetch(`/api/exits/${exit.id}`, {
        method: 'PUT',
        body: JSON.stringify({
          mode: 'full',
          exitDate: form.exitDate,
          productId: form.productId,
          exitCode: form.exitCode.trim(),
          ean: form.ean.trim(),
          description: form.description.trim().toUpperCase(),
          unitUsed: normalizedUnit,
          originalQty: qtyNum,
          expiryDate: form.expiryDate.trim(),
          exitType: form.exitType.trim(),
          stockPool: form.stockPool,
          positionCode: pos,
          invoiceNumber: form.invoiceNumber.trim(),
          lotNumber: form.lotNumber.trim(),
          manufactureDate: form.manufactureDate.trim(),
          notes: form.notes.trim(),
          reason: form.reason.trim(),
        }),
      });
      notify('success', 'Lançamento de saída editado com sucesso. Lotes FEFO, saldos e paletes atualizados.');
      onSaved();
      onClose();
    } catch (err) {
      notify('error', err instanceof Error ? err.message : 'Erro ao editar lançamento de saída.');
    } finally {
      setSaving(false);
    }
  };

  const editHistory = Array.isArray(exit.editHistory) ? exit.editHistory : [];

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/50 p-3 sm:p-4">
      <div className="w-full max-w-3xl max-h-[92vh] flex flex-col bg-white rounded-lg border border-slate-200 shadow-2xl overflow-hidden">
        <div className="px-5 py-3.5 border-b border-slate-200 flex items-center justify-between bg-slate-50 shrink-0">
          <div className="flex items-center gap-2">
            <Pencil className="w-4 h-4 text-blue-700" />
            <div>
              <h3 className="font-display text-sm font-semibold text-slate-900">
                Editar Lançamento de Saída
              </h3>
              <p className="text-[11px] text-slate-500">
                Estorna o efeito original, valida saldo disponível e aplica nova baixa FEFO no estoque selecionado
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="p-1 text-slate-400 hover:text-slate-700 rounded"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        <form onSubmit={handleSubmit} className="p-5 overflow-y-auto space-y-4 text-xs">
          {/* Product selector with search */}
          <div className="p-3 bg-slate-50 border border-slate-200 rounded-md space-y-2">
            <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2">
              <label className="font-semibold text-slate-700">Produto Vinculado *</label>
              <div className="relative w-full sm:w-64">
                <Search className="w-3.5 h-3.5 text-slate-400 absolute left-2.5 top-1/2 -translate-y-1/2" />
                <input
                  value={productSearch}
                  onChange={(e) => setProductSearch(e.target.value)}
                  placeholder="Filtrar produto por nome, código ou EAN..."
                  className="w-full pl-8 pr-2.5 py-1 text-xs border border-slate-300 rounded bg-white focus:outline-none focus:ring-2 focus:ring-blue-600"
                />
              </div>
            </div>
            <select
              required
              value={form.productId}
              onChange={(e) => handleSelectProduct(e.target.value)}
              className="w-full px-3 py-2 text-xs border border-slate-300 rounded-md bg-white focus:outline-none focus:ring-2 focus:ring-blue-600"
            >
              {!filteredProducts.some((p) => p.id === form.productId) && selectedProduct && (
                <option value={selectedProduct.id}>
                  {selectedProduct.name} (Cód: {selectedProduct.exitCode || '-'} | EAN: {selectedProduct.ean || '-'})
                </option>
              )}
              {filteredProducts.map((p) => (
                <option key={p.id} value={p.id}>
                  {p.name} — Cód. Saí: {p.exitCode || '-'} | EAN: {p.ean || '-'} ({p.qtyPerBox} {p.entryUnit}/{p.stockUnit})
                </option>
              ))}
            </select>
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-3">
            <div className="space-y-1">
              <label className="block font-medium text-slate-700">Data da Saída *</label>
              <input
                type="date"
                required
                value={form.exitDate}
                onChange={(e) => setForm({ ...form, exitDate: e.target.value })}
                className="w-full px-3 py-2 text-xs font-mono border border-slate-300 rounded-md focus:outline-none focus:ring-2 focus:ring-blue-600"
              />
            </div>

            <div className="space-y-1">
              <label className="block font-medium text-slate-700">Código de Saída</label>
              <input
                value={form.exitCode}
                onChange={(e) => setForm({ ...form, exitCode: e.target.value })}
                placeholder="Código de saída"
                className="w-full px-3 py-2 text-xs font-mono border border-slate-300 rounded-md focus:outline-none focus:ring-2 focus:ring-blue-600"
              />
            </div>

            <div className="space-y-1">
              <label className="block font-medium text-slate-700">Código EAN</label>
              <input
                value={form.ean}
                onChange={(e) => setForm({ ...form, ean: e.target.value })}
                placeholder="Código de barras EAN"
                className="w-full px-3 py-2 text-xs font-mono border border-slate-300 rounded-md focus:outline-none focus:ring-2 focus:ring-blue-600"
              />
            </div>

            <div className="sm:col-span-2 lg:col-span-3 space-y-1">
              <label className="block font-medium text-slate-700">Descrição do Produto *</label>
              <input
                required
                value={form.description}
                onChange={(e) => setForm({ ...form, description: e.target.value.toUpperCase() })}
                placeholder="DESCRIÇÃO EM LETRAS MAIÚSCULAS"
                className="w-full px-3 py-2 text-xs border border-slate-300 rounded-md uppercase focus:outline-none focus:ring-2 focus:ring-blue-600"
              />
            </div>

            <div className="space-y-1">
              <label className="block font-medium text-slate-700">Quantidade *</label>
              <input
                type="number"
                step="any"
                min="0.0001"
                required
                value={form.originalQty}
                onChange={(e) => setForm({ ...form, originalQty: e.target.value })}
                className="w-full px-3 py-2 text-xs font-mono border border-slate-300 rounded-md focus:outline-none focus:ring-2 focus:ring-blue-600"
              />
            </div>

            <div className="space-y-1">
              <label className="block font-medium text-slate-700">Unidade de Medida *</label>
              <input
                list="full-edit-exit-units-list"
                required
                value={form.unitUsed}
                onChange={(e) => setForm({ ...form, unitUsed: e.target.value.toUpperCase() })}
                placeholder="Ex: CX, UN, FD"
                className="w-full px-3 py-2 text-xs font-mono border border-slate-300 rounded-md focus:outline-none focus:ring-2 focus:ring-blue-600"
              />
              <datalist id="full-edit-exit-units-list">
                {unitOptions.map((u) => (
                  <option key={u} value={u} />
                ))}
              </datalist>
            </div>

            <div className="space-y-1">
              <label className="block font-medium text-slate-700">Tipo de Saída *</label>
              <select
                required
                value={form.exitType}
                onChange={(e) => setForm({ ...form, exitType: e.target.value })}
                className="w-full px-3 py-2 text-xs border border-slate-300 rounded-md bg-white focus:outline-none focus:ring-2 focus:ring-blue-600"
              >
                {exitTypes.map((t) => (
                  <option key={t.id} value={t.name}>
                    {t.name}
                  </option>
                ))}
                {!exitTypes.some((t) => t.name.toLowerCase() === form.exitType.toLowerCase()) &&
                  form.exitType && <option value={form.exitType}>{form.exitType}</option>}
              </select>
            </div>

            <div className="space-y-1">
              <label className="block font-medium text-slate-700">Retirar do Estoque *</label>
              <select
                required
                value={form.stockPool}
                onChange={(e) => setForm({ ...form, stockPool: e.target.value as StockPool })}
                className="w-full px-3 py-2 text-xs font-medium border border-slate-300 rounded-md bg-white focus:outline-none focus:ring-2 focus:ring-blue-600"
              >
                <option value="normal">Estoque Normal</option>
                <option value="resale">Estoque GDA</option>
                <option value="improper">Estoque de Impróprios</option>
              </select>
            </div>

            <div className="space-y-1">
              <label className="block font-medium text-slate-700">Número do Palete</label>
              <input
                value={form.positionCode}
                onChange={(e) => setForm({ ...form, positionCode: e.target.value.toUpperCase() })}
                placeholder="Ex: 1, 10, 25 (opcional)"
                className="w-full px-3 py-2 text-xs font-mono border border-slate-300 rounded-md focus:outline-none focus:ring-2 focus:ring-blue-600"
              />
            </div>

            <div className="space-y-1">
              <label className="block font-medium text-slate-700">Número da Nota Fiscal</label>
              <input
                value={form.invoiceNumber}
                onChange={(e) => setForm({ ...form, invoiceNumber: e.target.value })}
                placeholder="Ex: 17744"
                className="w-full px-3 py-2 text-xs font-mono border border-slate-300 rounded-md focus:outline-none focus:ring-2 focus:ring-blue-600"
              />
            </div>

            <div className="space-y-1">
              <label className="block font-medium text-slate-700">Data de Validade (FEFO)</label>
              <input
                type="date"
                value={form.expiryDate}
                onChange={(e) => setForm({ ...form, expiryDate: e.target.value })}
                className="w-full px-3 py-2 text-xs font-mono border border-slate-300 rounded-md focus:outline-none focus:ring-2 focus:ring-blue-600"
              />
            </div>

            <div className="space-y-1">
              <label className="block font-medium text-slate-700">Lote</label>
              <input
                value={form.lotNumber}
                onChange={(e) => setForm({ ...form, lotNumber: e.target.value })}
                placeholder="Número do lote"
                className="w-full px-3 py-2 text-xs font-mono border border-slate-300 rounded-md focus:outline-none focus:ring-2 focus:ring-blue-600"
              />
            </div>

            <div className="space-y-1">
              <label className="block font-medium text-slate-700">Data de Fabricação</label>
              <input
                type="date"
                value={form.manufactureDate}
                onChange={(e) => setForm({ ...form, manufactureDate: e.target.value })}
                className="w-full px-3 py-2 text-xs font-mono border border-slate-300 rounded-md focus:outline-none focus:ring-2 focus:ring-blue-600"
              />
            </div>

            <div className="sm:col-span-2 space-y-1">
              <label className="block font-medium text-slate-700">Observações</label>
              <input
                value={form.notes}
                onChange={(e) => setForm({ ...form, notes: e.target.value })}
                placeholder="Observações do lançamento"
                className="w-full px-3 py-2 text-xs border border-slate-300 rounded-md focus:outline-none focus:ring-2 focus:ring-blue-600"
              />
            </div>

            <div className="space-y-1">
              <label className="block font-medium text-slate-700">Motivo da Edição (auditoria)</label>
              <input
                value={form.reason}
                onChange={(e) => setForm({ ...form, reason: e.target.value })}
                placeholder="Ex: Correção de quantidade ou palete"
                className="w-full px-3 py-2 text-xs border border-slate-300 rounded-md focus:outline-none focus:ring-2 focus:ring-blue-600"
              />
            </div>
          </div>

          {/* FEFO Pallet suggestions */}
          {selectedProduct && suggestedPositions.length > 0 && (
            <div className="p-3 bg-slate-50 border border-slate-200 rounded-md space-y-1.5">
              <p className="text-[11px] font-semibold text-slate-700">
                Paletes disponíveis ({getStockPoolLabel(form.stockPool)}) — considerando devolução da saída original:
              </p>
              <div className="flex flex-wrap gap-1.5">
                {suggestedPositions.map((sp) => (
                  <button
                    key={sp.positionCode || '__EMPTY__'}
                    type="button"
                    onClick={() =>
                      setForm((prev) => ({
                        ...prev,
                        positionCode: sp.positionCode,
                        expiryDate: sp.earliestExpiry || prev.expiryDate,
                      }))
                    }
                    className={`px-2.5 py-1 text-[11px] font-mono border rounded transition-colors ${
                      normalizedPos === sp.positionCode
                        ? 'bg-blue-700 text-white border-blue-700'
                        : 'bg-white text-slate-700 border-slate-300 hover:border-blue-600'
                    }`}
                  >
                    {sp.positionCode ? formatPalletLabel(sp.positionCode) : 'Sem palete'} ·{' '}
                    {formatBoxesAndUnits(
                      sp.units,
                      selectedProduct.qtyPerBox,
                      selectedProduct.stockUnit,
                      selectedProduct.entryUnit,
                      false
                    )}{' '}
                    · Venc: {formatDateBR(sp.earliestExpiry)}
                  </button>
                ))}
              </div>
            </div>
          )}

          {/* Real-time conversion & availability summary */}
          <div
            className={`px-3.5 py-2.5 text-xs border rounded-md flex flex-wrap items-center justify-between gap-2 ${
              insufficientStock
                ? 'bg-red-50 border-red-200 text-red-900'
                : 'bg-blue-50 border-blue-200 text-blue-900'
            }`}
          >
            <div className="flex items-center gap-1.5">
              {insufficientStock && <AlertTriangle className="w-4 h-4 text-red-600 shrink-0" />}
              <span>
                {normalizedPos ? (
                  <>
                    Disponível em <strong>{formatPalletLabel(normalizedPos)}</strong> ({getStockPoolLabel(form.stockPool)}):{' '}
                  </>
                ) : (
                  <>
                    Disponível no estoque ({getStockPoolLabel(form.stockPool)} · FEFO automático):{' '}
                  </>
                )}
                <strong className="font-mono">
                  {selectedProduct
                    ? formatBoxesAndUnits(
                        availableUnitsInPos,
                        selectedProduct.qtyPerBox,
                        selectedProduct.stockUnit,
                        selectedProduct.entryUnit
                      )
                    : '-'}
                </strong>
              </span>
            </div>
            <div className="font-mono">
              Nova baixa:{' '}
              <strong>
                {formatBoxesAndUnits(
                  preview.convertedUnits ?? 0,
                  selectedProduct?.qtyPerBox ?? (exit.conversionFactor > 1 ? exit.conversionFactor : 1),
                  selectedProduct?.stockUnit || 'CX',
                  selectedProduct?.entryUnit || 'UN'
                )}
              </strong>
            </div>
          </div>

          {preview.error && (
            <p className="text-xs font-medium text-red-700 bg-red-50 border border-red-200 rounded-md px-3 py-2">
              {preview.error}
            </p>
          )}

          {/* Previous edit audit trail */}
          {editHistory.length > 0 && (
            <div className="p-3 bg-slate-50 border border-slate-200 rounded-md space-y-1.5">
              <div className="flex items-center gap-1.5 text-[11px] font-semibold text-slate-700">
                <History className="w-3.5 h-3.5 text-slate-500" />
                <span>Histórico de Edições deste Lançamento ({editHistory.length})</span>
              </div>
              <div className="max-h-28 overflow-y-auto space-y-1">
                {[...editHistory].reverse().map((item, idx) => (
                  <div
                    key={`${item.editedAt}_${idx}`}
                    className="text-[11px] text-slate-600 bg-white border border-slate-200 rounded px-2.5 py-1.5"
                  >
                    <span className="font-mono text-slate-500">{formatDateTimeBR(item.editedAt)}</span> ·{' '}
                    <strong className="text-slate-800">{item.editedBy}</strong> ({item.mode === 'full' ? 'Edição completa' : 'Ajuste'})
                    {' — '}
                    <span>
                      {formatQty(Number(item.before.originalQty ?? 0))} {String(item.before.unitUsed ?? '')} →{' '}
                      {formatQty(Number(item.after.originalQty ?? 0))} {String(item.after.unitUsed ?? '')}
                    </span>
                    {item.reason ? <span className="text-slate-500"> · Motivo: {item.reason}</span> : null}
                  </div>
                ))}
              </div>
            </div>
          )}

          <div className="pt-2 border-t border-slate-200 flex items-center justify-end gap-2">
            <button
              type="button"
              onClick={onClose}
              className="px-4 py-2 text-xs font-medium text-slate-700 bg-white border border-slate-300 rounded-md hover:bg-slate-50"
            >
              Cancelar
            </button>
            <button
              type="submit"
              disabled={saving || Boolean(preview.error)}
              className="px-4 py-2 text-xs font-semibold text-white bg-blue-700 hover:bg-blue-800 rounded-md flex items-center gap-1.5 disabled:opacity-60"
            >
              <Save className="w-3.5 h-3.5" />
              <span>{saving ? 'Salvando...' : 'Salvar Edição'}</span>
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}
