import React, { useState, useEffect, useMemo } from 'react';
import { X, Save, AlertTriangle, Link2, PackagePlus } from 'lucide-react';
import { apiFetch, ApiError } from '../utils/api';
import { useAuth } from '../context/AuthContext';
import { parseNumberBR } from '../utils/formatters';
import type { CategoryItem, StockSummaryItem, UnitItem } from '../types/wms';

export interface QuickProductInitialValues {
  entryCode: string;
  name: string;
  ean: string;
  entryUnit: string;
}

interface QuickProductRegisterModalProps {
  open: boolean;
  initialValues: QuickProductInitialValues | null;
  products: StockSummaryItem[];
  categories: CategoryItem[];
  units: UnitItem[];
  onClose: () => void;
  onCreated: (product: StockSummaryItem) => void;
  onLinkExisting: (product: StockSummaryItem) => void;
}

const FALLBACK_UNITS = ['UN', 'CX', 'FD', 'PCT', 'KG', 'LT', 'DP', 'SC'];

export function QuickProductRegisterModal({
  open,
  initialValues,
  products,
  categories,
  units,
  onClose,
  onCreated,
  onLinkExisting,
}: QuickProductRegisterModalProps) {
  const { notify } = useAuth();

  const [entryCode, setEntryCode] = useState('');
  const [name, setName] = useState('');
  const [entryUnit, setEntryUnit] = useState('UN');
  const [category, setCategory] = useState('DIVERSOS');
  const [minStock, setMinStock] = useState('0');
  const [exitCode, setExitCode] = useState('');
  const [ean, setEan] = useState('');
  const [qtyPerBox, setQtyPerBox] = useState('1');
  const [stockUnit, setStockUnit] = useState('CX');

  const [saving, setSaving] = useState(false);
  const [serverError, setServerError] = useState('');
  const [serverDuplicate, setServerDuplicate] = useState<StockSummaryItem | null>(null);

  const unitOptions = useMemo(() => {
    const set = new Set<string>(FALLBACK_UNITS);
    for (const u of units) {
      const code = String(u.code ?? '').trim().toUpperCase();
      if (code) set.add(code);
    }
    if (entryUnit.trim()) set.add(entryUnit.trim().toUpperCase());
    if (stockUnit.trim()) set.add(stockUnit.trim().toUpperCase());
    return Array.from(set);
  }, [units, entryUnit, stockUnit]);

  const categoryOptions = useMemo(() => {
    const map = new Map<string, string>();
    for (const c of categories) {
      const n = String(c.name ?? '').trim();
      if (n && c.active !== false) map.set(n.toLowerCase(), n);
    }
    for (const p of products) {
      const n = String(p.category ?? '').trim();
      if (n && !map.has(n.toLowerCase())) map.set(n.toLowerCase(), n);
    }
    if (!map.has('diversos')) map.set('diversos', 'DIVERSOS');
    return Array.from(map.values()).sort((a, b) => a.localeCompare(b));
  }, [categories, products]);

  useEffect(() => {
    if (!open || !initialValues) return;
    const initEntryUnit = (initialValues.entryUnit || 'UN').trim().toUpperCase() || 'UN';
    const initStockUnit = 'CX';
    setEntryCode((initialValues.entryCode || '').trim());
    setName((initialValues.name || '').trim().toUpperCase());
    setEntryUnit(initEntryUnit);
    setStockUnit(initStockUnit);
    setCategory(categoryOptions[0] || 'DIVERSOS');
    setMinStock('0');
    setExitCode('');
    setEan((initialValues.ean || '').trim());
    setQtyPerBox(initEntryUnit === initStockUnit ? '1' : '');
    setServerError('');
    setServerDuplicate(null);
  }, [open, initialValues]);

  // Keep qtyPerBox = '1' whenever entryUnit === stockUnit
  useEffect(() => {
    if (entryUnit.trim().toUpperCase() && entryUnit.trim().toUpperCase() === stockUnit.trim().toUpperCase()) {
      setQtyPerBox('1');
    }
  }, [entryUnit, stockUnit]);

  // Live duplicate detection by EAN or Código de Entrada
  const localDuplicate = useMemo(() => {
    const cleanEan = ean.trim().toUpperCase();
    const cleanCode = entryCode.trim().toUpperCase();
    if (!cleanEan && !cleanCode) return null;

    for (const p of products) {
      if (cleanEan && p.ean && p.ean.trim().toUpperCase() === cleanEan) {
        return { product: p, reason: `EAN "${ean.trim()}" já está cadastrado no produto "${p.name}".` };
      }
      if (cleanCode && p.entryCode && p.entryCode.trim().toUpperCase() === cleanCode) {
        return {
          product: p,
          reason: `Código de Entrada "${entryCode.trim()}" já está cadastrado no produto "${p.name}".`,
        };
      }
    }
    return null;
  }, [products, ean, entryCode]);

  const activeDuplicate = localDuplicate?.product ?? serverDuplicate;
  const duplicateMessage =
    localDuplicate?.reason ||
    (serverDuplicate
      ? serverError || `Produto já cadastrado: "${serverDuplicate.name}".`
      : '');

  if (!open) return null;

  const sameUnit = entryUnit.trim().toUpperCase() === stockUnit.trim().toUpperCase();

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setServerError('');
    setServerDuplicate(null);

    if (localDuplicate) {
      setServerError(localDuplicate.reason);
      return;
    }

    const cleanName = name.trim().toUpperCase();
    const cleanEntryCode = entryCode.trim();
    const cleanExitCode = exitCode.trim();
    const cleanEan = ean.trim();
    const cleanEntryUnit = entryUnit.trim().toUpperCase() || 'UN';
    const cleanStockUnit = stockUnit.trim().toUpperCase() || 'CX';
    const cleanCategory = category.trim() || 'DIVERSOS';

    if (!cleanName) {
      setServerError('Informe a Descrição do Produto.');
      return;
    }
    if (!cleanEntryCode && !cleanExitCode && !cleanEan) {
      setServerError('Informe ao menos um identificador (Código de Entrada, Código de Saída ou EAN).');
      return;
    }

    const parsedQtyPerBox = sameUnit ? 1 : parseNumberBR(qtyPerBox);
    if (!Number.isFinite(parsedQtyPerBox) || parsedQtyPerBox <= 0) {
      setServerError('Informe uma Quantidade de itens por caixa maior que zero.');
      return;
    }

    const parsedMinStock = minStock.trim() ? parseNumberBR(minStock) : 0;
    if (!Number.isFinite(parsedMinStock) || parsedMinStock < 0) {
      setServerError('Estoque mínimo inválido (deve ser maior ou igual a zero).');
      return;
    }

    setSaving(true);
    try {
      const res = await apiFetch<{ product: StockSummaryItem }>('/api/products', {
        method: 'POST',
        body: JSON.stringify({
          entryCode: cleanEntryCode,
          name: cleanName,
          entryUnit: cleanEntryUnit,
          category: cleanCategory,
          minStock: parsedMinStock,
          exitCode: cleanExitCode,
          ean: cleanEan,
          qtyPerBox: parsedQtyPerBox,
          stockUnit: cleanStockUnit,
          status: 'Ativo',
          checkDuplicateEntryCode: true,
        }),
      });

      notify(
        'success',
        `Produto "${res.product.name}" cadastrado com sucesso e vinculado automaticamente ao item do XML.`
      );
      onCreated(res.product);
      onClose();
    } catch (err) {
      if (err instanceof ApiError) {
        const dup = err.data?.duplicateProduct as StockSummaryItem | undefined;
        if (dup && dup.id) {
          setServerDuplicate(dup);
        }
        setServerError(err.message);
      } else {
        setServerError(err instanceof Error ? err.message : 'Erro ao cadastrar produto.');
      }
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/55 p-4">
      <div className="w-full max-w-2xl bg-white rounded-lg border border-slate-200 shadow-2xl overflow-hidden">
        {/* Header */}
        <div className="px-5 py-3.5 border-b border-slate-200 flex items-center justify-between bg-slate-50">
          <div className="flex items-center gap-2">
            <PackagePlus className="w-4 h-4 text-blue-700" />
            <div>
              <h3 className="font-display text-sm font-bold text-slate-900">
                Cadastrar Produto pelo XML
              </h3>
              <p className="text-[11px] text-slate-500">
                Salva permanentemente no cadastro de produtos sem perder os XMLs importados
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={onClose}
            disabled={saving}
            className="p-1 text-slate-400 hover:text-slate-700 rounded"
            title="Fechar"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        {/* Form Body */}
        <form onSubmit={handleSubmit} className="p-5 space-y-4 max-h-[82vh] overflow-y-auto">
          {/* Duplicate Warning with 1-Click Link */}
          {activeDuplicate && (
            <div className="p-3 rounded-md bg-amber-50 border border-amber-300 text-xs text-amber-950 space-y-2">
              <div className="flex items-start gap-2">
                <AlertTriangle className="w-4 h-4 text-amber-600 shrink-0 mt-0.5" />
                <div className="space-y-0.5">
                  <div className="font-bold">Produto já existente no cadastro (duplicidade bloqueada)</div>
                  <div>{duplicateMessage}</div>
                  <div className="font-mono text-[11px] text-amber-900">
                    Cadastro atual: {activeDuplicate.name} · Cód. Entrada:{' '}
                    {activeDuplicate.entryCode || '-'} · EAN: {activeDuplicate.ean || '-'}
                  </div>
                </div>
              </div>
              <button
                type="button"
                onClick={() => {
                  onLinkExisting(activeDuplicate);
                  onClose();
                }}
                className="px-3 py-1.5 text-xs font-semibold text-white bg-blue-700 hover:bg-blue-800 rounded inline-flex items-center gap-1.5"
              >
                <Link2 className="w-3.5 h-3.5" />
                <span>Vincular Produto Já Cadastrado</span>
              </button>
            </div>
          )}

          {serverError && !activeDuplicate && (
            <div className="p-3 rounded-md bg-red-50 border border-red-200 text-xs text-red-800 flex items-start gap-2">
              <AlertTriangle className="w-4 h-4 text-red-600 shrink-0 mt-0.5" />
              <span>{serverError}</span>
            </div>
          )}

          {/* 9 Required Fields Grid */}
          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-3.5 text-xs">
            {/* 1. Código de Entrada */}
            <div className="space-y-1">
              <label className="block font-semibold text-slate-700">
                1. Código de Entrada *
              </label>
              <input
                value={entryCode}
                onChange={(e) => {
                  setEntryCode(e.target.value);
                  setServerDuplicate(null);
                  setServerError('');
                }}
                placeholder="Ex: 102030"
                className="w-full px-3 py-2 font-mono border border-slate-300 rounded-md bg-white focus:outline-none focus:ring-2 focus:ring-blue-600"
              />
            </div>

            {/* 6. Código de Saída */}
            <div className="space-y-1">
              <label className="block font-semibold text-slate-700">
                2. Código de Saída
              </label>
              <input
                value={exitCode}
                onChange={(e) => setExitCode(e.target.value)}
                placeholder="Ex: 5001 (opcional)"
                className="w-full px-3 py-2 font-mono border border-slate-300 rounded-md bg-white focus:outline-none focus:ring-2 focus:ring-blue-600"
              />
            </div>

            {/* 7. EAN */}
            <div className="space-y-1">
              <label className="block font-semibold text-slate-700">
                3. EAN (Código de Barras)
              </label>
              <input
                value={ean}
                onChange={(e) => {
                  setEan(e.target.value.replace(/\s+/g, ''));
                  setServerDuplicate(null);
                  setServerError('');
                }}
                placeholder="Ex: 7891234567890"
                className="w-full px-3 py-2 font-mono border border-slate-300 rounded-md bg-white focus:outline-none focus:ring-2 focus:ring-blue-600"
              />
            </div>

            {/* 2. Descrição do Produto */}
            <div className="sm:col-span-2 lg:col-span-3 space-y-1">
              <label className="block font-semibold text-slate-700">
                4. Descrição do Produto *
              </label>
              <input
                required
                value={name}
                onChange={(e) => setName(e.target.value.toUpperCase())}
                placeholder="Descrição completa do produto"
                className="w-full px-3 py-2 border border-slate-300 rounded-md bg-white focus:outline-none focus:ring-2 focus:ring-blue-600 font-medium"
              />
            </div>

            {/* 4. Categoria */}
            <div className="space-y-1">
              <label className="block font-semibold text-slate-700">
                5. Categoria *
              </label>
              <input
                list="quick-product-categories-list"
                required
                value={category}
                onChange={(e) => setCategory(e.target.value)}
                placeholder="Selecione ou digite..."
                className="w-full px-3 py-2 border border-slate-300 rounded-md bg-white focus:outline-none focus:ring-2 focus:ring-blue-600"
              />
              <datalist id="quick-product-categories-list">
                {categoryOptions.map((cat) => (
                  <option key={cat} value={cat} />
                ))}
              </datalist>
            </div>

            {/* 3. Unidade de Medida de Entrada */}
            <div className="space-y-1">
              <label className="block font-semibold text-slate-700">
                6. Unid. Medida de Entrada *
              </label>
              <select
                required
                value={entryUnit}
                onChange={(e) => setEntryUnit(e.target.value.toUpperCase())}
                className="w-full px-3 py-2 font-mono border border-slate-300 rounded-md bg-white focus:outline-none focus:ring-2 focus:ring-blue-600"
              >
                {unitOptions.map((u) => (
                  <option key={u} value={u}>
                    {u}
                  </option>
                ))}
              </select>
            </div>

            {/* 9. Unidade de Medida de Saída */}
            <div className="space-y-1">
              <label className="block font-semibold text-slate-700">
                7. Unid. Medida de Saída *
              </label>
              <select
                required
                value={stockUnit}
                onChange={(e) => setStockUnit(e.target.value.toUpperCase())}
                className="w-full px-3 py-2 font-mono border border-slate-300 rounded-md bg-white focus:outline-none focus:ring-2 focus:ring-blue-600"
              >
                {unitOptions.map((u) => (
                  <option key={u} value={u}>
                    {u}
                  </option>
                ))}
              </select>
            </div>

            {/* 8. Quantidade de itens por caixa */}
            <div className="space-y-1">
              <label className="block font-semibold text-slate-700">
                8. Qtd. de itens por caixa *
              </label>
              <input
                required
                value={sameUnit ? '1' : qtyPerBox}
                disabled={sameUnit}
                inputMode="decimal"
                onChange={(e) => setQtyPerBox(e.target.value)}
                placeholder="Ex: 12"
                className="w-full px-3 py-2 font-mono text-right border border-slate-300 rounded-md bg-white disabled:bg-slate-100 disabled:text-slate-500 focus:outline-none focus:ring-2 focus:ring-blue-600"
              />
              {sameUnit && (
                <p className="text-[10px] text-slate-500">
                  Fator fixo em 1 quando entrada e saída têm a mesma unidade.
                </p>
              )}
            </div>

            {/* 5. Estoque Mínimo */}
            <div className="space-y-1">
              <label className="block font-semibold text-slate-700">
                9. Estoque Mínimo ({stockUnit || 'CX'})
              </label>
              <input
                value={minStock}
                inputMode="decimal"
                onChange={(e) => setMinStock(e.target.value)}
                placeholder="0"
                className="w-full px-3 py-2 font-mono text-right border border-slate-300 rounded-md bg-white focus:outline-none focus:ring-2 focus:ring-blue-600"
              />
            </div>
          </div>

          <div className="p-2.5 rounded bg-blue-50/70 border border-blue-200 text-[11px] text-blue-900">
            O produto será salvo permanentemente no cadastro do sistema com saldo inicial zero. Nenhuma movimentação de estoque será criada até a confirmação da entrada.
          </div>

          {/* Footer Actions */}
          <div className="pt-2 border-t border-slate-200 flex items-center justify-end gap-2">
            <button
              type="button"
              onClick={onClose}
              disabled={saving}
              className="px-4 py-2 text-xs font-medium text-slate-700 bg-white border border-slate-300 hover:bg-slate-50 rounded-md"
            >
              Cancelar
            </button>
            <button
              type="submit"
              disabled={saving || Boolean(localDuplicate)}
              className="px-4 py-2 text-xs font-semibold text-white bg-emerald-700 hover:bg-emerald-800 rounded-md inline-flex items-center gap-1.5 disabled:opacity-50"
            >
              <Save className="w-3.5 h-3.5" />
              <span>{saving ? 'Salvando...' : 'Salvar e Vincular Produto'}</span>
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}
