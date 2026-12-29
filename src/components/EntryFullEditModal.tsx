import React, { useState, useMemo, useEffect } from 'react';
import { Pencil, X, Save, History, Search } from 'lucide-react';
import { apiFetch } from '../utils/api';
import {
  calculateConvertedBoxes,
  formatBoxesAndUnits,
  formatDateTimeBR,
  formatQty,
  normalizePositionCode,
  parseNumberBR,
} from '../utils/formatters';
import { getStockPoolLabel, resolveEntryStockPoolFrontend } from '../utils/productIdentification';
import type { EntryRecord, MovementTypeItem, StockPool, StockSummaryItem, UnitItem } from '../types/wms';

interface EntryFullEditModalProps {
  entry: EntryRecord | null;
  products: StockSummaryItem[];
  positions?: Set<string>;
  entryTypes: MovementTypeItem[];
  units: UnitItem[];
  onClose: () => void;
  onSaved: () => void;
  notify: (type: 'success' | 'error' | 'warning', msg: string) => void;
}

export function EntryFullEditModal({
  entry,
  products,
  entryTypes,
  units,
  onClose,
  onSaved,
  notify,
}: EntryFullEditModalProps) {
  const [productSearch, setProductSearch] = useState('');
  const [form, setForm] = useState({
    entryDate: '',
    productId: '',
    entryCode: '',
    ean: '',
    description: '',
    unitUsed: '',
    originalQty: '',
    entryType: '',
    positionCode: '',
    invoiceNumber: '',
    lotNumber: '',
    manufactureDate: '',
    expiryDate: '',
    notes: '',
    reason: '',
  });
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    if (!entry) return;
    setProductSearch('');
    setForm({
      entryDate: (entry.entryDate || '').slice(0, 10),
      productId: entry.productId || '',
      entryCode: entry.entryCodeSnapshot || '',
      ean: entry.eanSnapshot || '',
      description: (entry.productNameSnapshot || '').toUpperCase(),
      unitUsed: (entry.unitUsed || 'UN').toUpperCase(),
      originalQty: String(entry.originalQty ?? ''),
      entryType: entry.entryType || entryTypes[0]?.name || 'Compra',
      positionCode: (entry.positionCode || '').toUpperCase(),
      invoiceNumber: entry.invoiceNumber || '',
      lotNumber: entry.lotNumber || '',
      manufactureDate: (entry.manufactureDate || '').slice(0, 10),
      expiryDate: (entry.expiryDate || '').slice(0, 10),
      notes: entry.notes || '',
      reason: '',
    });
  }, [entry, entryTypes]);

  const filteredProducts = useMemo(() => {
    const q = productSearch.trim().toLowerCase();
    const list = products.filter((p) => p.status === 'Ativo' || p.id === entry?.productId || p.id === form.productId);
    if (!q) return list.slice(0, 200);
    const matched = list.filter(
      (p) =>
        p.name.toLowerCase().includes(q) ||
        p.entryCode.toLowerCase().includes(q) ||
        p.exitCode.toLowerCase().includes(q) ||
        p.ean.toLowerCase().includes(q)
    );
    if (form.productId && !matched.some((p) => p.id === form.productId)) {
      const current = products.find((p) => p.id === form.productId);
      if (current) return [current, ...matched.slice(0, 199)];
    }
    return matched.slice(0, 200);
  }, [products, productSearch, entry?.productId, form.productId]);

  const selectedProduct = useMemo(
    () => products.find((p) => p.id === form.productId),
    [products, form.productId]
  );

  const unitOptions = useMemo(() => {
    const set = new Set<string>();
    if (form.unitUsed) set.add(form.unitUsed.toUpperCase());
    if (selectedProduct?.entryUnit) set.add(selectedProduct.entryUnit.toUpperCase());
    if (selectedProduct?.stockUnit) set.add(selectedProduct.stockUnit.toUpperCase());
    for (const u of units) {
      if (u.code) set.add(u.code.toUpperCase());
    }
    return Array.from(set);
  }, [form.unitUsed, selectedProduct, units]);

  const resolvedPool: StockPool = useMemo(
    () => resolveEntryStockPoolFrontend(form.entryType, entryTypes),
    [form.entryType, entryTypes]
  );

  const preview = useMemo(() => {
    if (!entry) return { factor: 0, convertedQty: 0, convertedUnits: 0, error: undefined as string | undefined };
    const qtyNum = parseNumberBR(form.originalQty);
    const stockUnit = selectedProduct?.stockUnit || 'CX';
    const qtyPerBox =
      selectedProduct?.qtyPerBox ?? (entry.conversionFactor > 1 ? entry.conversionFactor : 1);
    return calculateConvertedBoxes(qtyNum, form.unitUsed, stockUnit, qtyPerBox);
  }, [entry, selectedProduct, form.originalQty, form.unitUsed]);

  if (!entry) return null;

  const handleSelectProduct = (newProdId: string) => {
    const prod = products.find((p) => p.id === newProdId);
    if (!prod) {
      setForm((prev) => ({ ...prev, productId: newProdId }));
      return;
    }
    setForm((prev) => ({
      ...prev,
      productId: prod.id,
      entryCode: prod.entryCode || '',
      ean: prod.ean || '',
      description: prod.name.toUpperCase(),
      unitUsed: (prod.entryUnit || prev.unitUsed || 'UN').toUpperCase(),
    }));
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!form.entryDate) {
      notify('error', 'Informe a data da entrada.');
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
    if (!form.entryType.trim()) {
      notify('error', 'Informe o tipo de entrada.');
      return;
    }

    setSaving(true);
    try {
      await apiFetch(`/api/entries/${entry.id}`, {
        method: 'PUT',
        body: JSON.stringify({
          mode: 'full',
          entryDate: form.entryDate,
          productId: form.productId,
          entryCode: form.entryCode.trim(),
          ean: form.ean.trim(),
          description: form.description.trim().toUpperCase(),
          unitUsed: normalizedUnit,
          originalQty: qtyNum,
          entryType: form.entryType.trim(),
          positionCode: pos,
          invoiceNumber: form.invoiceNumber.trim(),
          lotNumber: form.lotNumber.trim(),
          manufactureDate: form.manufactureDate.trim(),
          expiryDate: form.expiryDate.trim(),
          notes: form.notes.trim(),
          reason: form.reason.trim(),
        }),
      });
      notify('success', 'Lançamento de entrada editado com sucesso. Estoques, lotes e paletes atualizados.');
      onSaved();
      onClose();
    } catch (err) {
      notify('error', err instanceof Error ? err.message : 'Erro ao editar lançamento de entrada.');
    } finally {
      setSaving(false);
    }
  };

  const editHistory = Array.isArray(entry.editHistory) ? entry.editHistory : [];

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/50 p-3 sm:p-4">
      <div className="w-full max-w-3xl max-h-[92vh] flex flex-col bg-white rounded-lg border border-slate-200 shadow-2xl overflow-hidden">
        <div className="px-5 py-3.5 border-b border-slate-200 flex items-center justify-between bg-slate-50 shrink-0">
          <div className="flex items-center gap-2">
            <Pencil className="w-4 h-4 text-blue-700" />
            <div>
              <h3 className="font-display text-sm font-semibold text-slate-900">
                Editar Lançamento de Entrada
              </h3>
              <p className="text-[11px] text-slate-500">
                Alteração completa dos dados originais com recálculo automático de saldo, lote e palete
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
                  {selectedProduct.name} (Cód: {selectedProduct.entryCode || '-'} | EAN: {selectedProduct.ean || '-'})
                </option>
              )}
              {filteredProducts.map((p) => (
                <option key={p.id} value={p.id}>
                  {p.name} — Cód: {p.entryCode || '-'} | EAN: {p.ean || '-'} ({p.qtyPerBox} {p.entryUnit}/{p.stockUnit})
                </option>
              ))}
            </select>
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-3">
            <div className="space-y-1">
              <label className="block font-medium text-slate-700">Data da Entrada *</label>
              <input
                type="date"
                required
                value={form.entryDate}
                onChange={(e) => setForm({ ...form, entryDate: e.target.value })}
                className="w-full px-3 py-2 text-xs font-mono border border-slate-300 rounded-md focus:outline-none focus:ring-2 focus:ring-blue-600"
              />
            </div>

            <div className="space-y-1">
              <label className="block font-medium text-slate-700">Código de Caixa (Entrada)</label>
              <input
                value={form.entryCode}
                onChange={(e) => setForm({ ...form, entryCode: e.target.value })}
                placeholder="Código de caixa"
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
                list="full-edit-entry-units-list"
                required
                value={form.unitUsed}
                onChange={(e) => setForm({ ...form, unitUsed: e.target.value.toUpperCase() })}
                placeholder="Ex: UN, CX, FD"
                className="w-full px-3 py-2 text-xs font-mono border border-slate-300 rounded-md focus:outline-none focus:ring-2 focus:ring-blue-600"
              />
              <datalist id="full-edit-entry-units-list">
                {unitOptions.map((u) => (
                  <option key={u} value={u} />
                ))}
              </datalist>
            </div>

            <div className="space-y-1">
              <label className="block font-medium text-slate-700">Tipo de Entrada *</label>
              <select
                required
                value={form.entryType}
                onChange={(e) => setForm({ ...form, entryType: e.target.value })}
                className="w-full px-3 py-2 text-xs border border-slate-300 rounded-md bg-white focus:outline-none focus:ring-2 focus:ring-blue-600"
              >
                {entryTypes.map((t) => (
                  <option key={t.id} value={t.name}>
                    {t.name} ({getStockPoolLabel(t.stockPool)})
                  </option>
                ))}
                {!entryTypes.some((t) => t.name.toLowerCase() === form.entryType.toLowerCase()) &&
                  form.entryType && <option value={form.entryType}>{form.entryType}</option>}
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
              <label className="block font-medium text-slate-700">Lote</label>
              <input
                value={form.lotNumber}
                onChange={(e) => setForm({ ...form, lotNumber: e.target.value })}
                placeholder="Número do lote"
                className="w-full px-3 py-2 text-xs font-mono border border-slate-300 rounded-md focus:outline-none focus:ring-2 focus:ring-blue-600"
              />
            </div>

            <div className="space-y-1">
              <label className="block font-medium text-slate-700">Data de Validade</label>
              <input
                type="date"
                value={form.expiryDate}
                onChange={(e) => setForm({ ...form, expiryDate: e.target.value })}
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

            <div className="space-y-1">
              <label className="block font-medium text-slate-700">Motivo da Edição (auditoria)</label>
              <input
                value={form.reason}
                onChange={(e) => setForm({ ...form, reason: e.target.value })}
                placeholder="Ex: Correção de NF, validade ou quantidade"
                className="w-full px-3 py-2 text-xs border border-slate-300 rounded-md focus:outline-none focus:ring-2 focus:ring-blue-600"
              />
            </div>

            <div className="sm:col-span-2 lg:col-span-3 space-y-1">
              <label className="block font-medium text-slate-700">Observações</label>
              <input
                value={form.notes}
                onChange={(e) => setForm({ ...form, notes: e.target.value })}
                placeholder="Observações do lançamento"
                className="w-full px-3 py-2 text-xs border border-slate-300 rounded-md focus:outline-none focus:ring-2 focus:ring-blue-600"
              />
            </div>
          </div>

          {/* Real-time conversion & destination pool summary */}
          <div className="px-3.5 py-2.5 text-xs bg-blue-50 border border-blue-200 rounded-md text-blue-900 flex flex-wrap items-center justify-between gap-2">
            <div>
              <span className="font-medium">Estoque de destino: </span>
              <strong
                className={
                  resolvedPool === 'improper'
                    ? 'text-amber-800'
                    : resolvedPool === 'resale'
                    ? 'text-indigo-800'
                    : 'text-blue-900'
                }
              >
                {getStockPoolLabel(resolvedPool)}
              </strong>
            </div>
            <div className="font-mono">
              Fator: {preview.factor || '-'} · Nova conv.:{' '}
              <strong>
                {formatBoxesAndUnits(
                  preview.convertedUnits ?? 0,
                  selectedProduct?.qtyPerBox ?? (entry.conversionFactor > 1 ? entry.conversionFactor : 1),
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
