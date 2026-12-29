import {PriceFields,type PriceForm} from '../components/PriceFields';
import {formatMoney} from '../../shared/productValues.ts';
import React, { useState, useEffect, useCallback, useMemo } from 'react';
import {
  Plus,
  Trash2,
  Upload,
  Save,
  Search,
  Edit3,
  CheckCircle2,
  AlertTriangle,
  ClipboardPaste,
  X,
  Eye,
  ScanBarcode,
} from 'lucide-react';
import { apiFetch, ApiError } from '../utils/api';
import { useAuth } from '../context/AuthContext';
import { formatQty, parseClipboardGrid, parseNumberBR } from '../utils/formatters';
import { parseSpreadsheetFile } from '../utils/exportUtils';
import { BulkFilterBar, type BulkFilterMode, type BulkSaveSummary } from '../components/BulkFilterBar';
import { ErrorDetailsModal, type ErrorDetailPayload } from '../components/ErrorDetailsModal';
import { BarcodeCameraScanner } from '../components/BarcodeCameraScanner';
import type { CategoryItem, StockSummaryItem, UnitItem } from '../types/wms';

interface BulkProductRow extends PriceForm {
  tempId: string;
  entryCode: string;
  exitCode: string;
  ean: string;
  name: string;
  category: string;
  entryUnit: string;
  stockUnit: string;
  qtyPerBox: string;
  minStock: string;
  status: 'Ativo' | 'Inativo';
}

function createEmptyBulkRow(): BulkProductRow {
  return {
    tempId: `${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
    entryCode: '',
    exitCode: '',
    ean: '',
    name: '',
    category: 'Diversos',
    entryUnit: 'UN',
    stockUnit: 'CX',
    qtyPerBox: '12',
    pricePerUnit:'',pricePerBox:'',
    minStock: '0',
    status: 'Ativo',
  };
}

export function ProductsPage() {
  const { user, notify, bumpRevision, dataRevision } = useAuth();
  const canEdit = user?.role === 'admin' || user?.role === 'operador';

  const [tab, setTab] = useState<'list' | 'single' | 'bulk'>('list');
  const [products, setProducts] = useState<StockSummaryItem[]>([]);
  const [categories, setCategories] = useState<CategoryItem[]>([]);
  const [units, setUnits] = useState<UnitItem[]>([]);
  const [loading, setLoading] = useState(true);
  const [search, setSearch] = useState('');

  // Single form / edit modal state
  const [editingId, setEditingId] = useState<string | null>(null);
  const [form, setForm] = useState({
    entryCode: '',
    exitCode: '',
    ean: '',
    name: '',
    category: 'Diversos',
    entryUnit: 'UN',
    stockUnit: 'CX',
    qtyPerBox: '12',
    pricePerUnit:'',pricePerBox:'',
    minStock: '0',
    status: 'Ativo' as 'Ativo' | 'Inativo',
  });
  const [simQty, setSimQty] = useState('120');
  const [savingSingle, setSavingSingle] = useState(false);
  const [eanScannerOpen, setEanScannerOpen] = useState(false);

  // Bulk Excel-like grid state
  const [bulkRows, setBulkRows] = useState<BulkProductRow[]>([
    createEmptyBulkRow(),
    createEmptyBulkRow(),
    createEmptyBulkRow(),
  ]);
  const [bulkFilter, setBulkFilter] = useState<BulkFilterMode>('all');
  const [saveSummary, setSaveSummary] = useState<BulkSaveSummary | null>(null);
  const [detailRowId, setDetailRowId] = useState<string | null>(null);
  const [savingBulk, setSavingBulk] = useState(false);

  const loadData = useCallback(async () => {
    setLoading(true);
    try {
      const [prodRes, cfgRes] = await Promise.all([
        apiFetch<{ products: StockSummaryItem[] }>('/api/products'),
        apiFetch<{ categories: CategoryItem[]; units: UnitItem[] }>('/api/config'),
      ]);
      setProducts(prodRes.products);
      setCategories(cfgRes.categories);
      setUnits(cfgRes.units);
    } catch (err) {
      notify('error', err instanceof Error ? err.message : 'Erro ao carregar produtos.');
    } finally {
      setLoading(false);
    }
  }, [notify]);

  useEffect(() => {
    loadData();
  }, [loadData, dataRevision]);

  const resetSingleForm = () => {
    setEditingId(null);
    setForm({
      entryCode: '',
      exitCode: '',
      ean: '',
      name: '',
      category: categories[0]?.name || 'Diversos',
      entryUnit: 'UN',
      stockUnit: 'CX',
      qtyPerBox: '12',
    pricePerUnit:'',pricePerBox:'',
      minStock: '0',
      status: 'Ativo',
    });
  };

  const handleSaveSingle = async (e: React.FormEvent) => {
    e.preventDefault();
    const factor = form.entryUnit.toUpperCase() === 'CX' ? 1 : parseNumberBR(form.qtyPerBox);
    const minStock = parseNumberBR(form.minStock || '0');

    if (!form.entryCode.trim() && !form.exitCode.trim() && !form.ean.trim()) {
      notify('error', 'Informe ao menos um identificador: EAN, Código de Caixa ou Código de saída.');
      return;
    }
    if (!form.name.trim()) {
      notify('error', 'Informe a descrição / nome do produto.');
      return;
    }
    if (!Number.isFinite(factor) || factor <= 0) {
      notify('error', 'Quantidade por caixa deve ser maior que zero.');
      return;
    }
    if (form.entryUnit.toUpperCase() === 'CX' && factor !== 1) {
      notify('error', 'Quando a unidade de entrada já é CX, o fator de conversão deve ser 1.');
      return;
    }

    setSavingSingle(true);
    try {
      const payload = {
        ...form,
        pricePerUnit:form.pricePerUnit===''?null:parseNumberBR(form.pricePerUnit),pricePerBox:form.pricePerBox===''?null:parseNumberBR(form.pricePerBox),
        name: form.name.trim().toUpperCase(),
        stockUnit: 'CX',
        qtyPerBox: factor,
        minStock: Number.isFinite(minStock) ? minStock : 0,
      };
      if (editingId) {
        await apiFetch(`/api/products/${editingId}`, {
          method: 'PUT',
          body: JSON.stringify(payload),
        });
        notify('success', 'Produto atualizado com sucesso. Conversões históricas preservadas.');
      } else {
        await apiFetch('/api/products', {
          method: 'POST',
          body: JSON.stringify(payload),
        });
        notify('success', 'Produto cadastrado com sucesso.');
      }
      resetSingleForm();
      setTab('list');
      bumpRevision();
    } catch (err) {
      notify('error', err instanceof Error ? err.message : 'Erro ao salvar produto.');
    } finally {
      setSavingSingle(false);
    }
  };

  const openEdit = (p: StockSummaryItem) => {
    setEditingId(p.id);
    setForm({
      entryCode: p.entryCode,
      exitCode: p.exitCode,
      ean: p.ean,
      name: p.name,
      category: p.category,
      entryUnit: p.entryUnit,
      stockUnit: p.stockUnit,
      qtyPerBox: String(p.qtyPerBox),
      pricePerUnit:p.pricePerUnit==null?'':String(p.pricePerUnit),pricePerBox:p.pricePerBox==null?'':String(p.pricePerBox),
      minStock: String(p.minStock),
      status: p.status,
    });
    setTab('single');
  };

  // Validate bulk grid rows client-side in real time (and server enforces too)
  const bulkValidation = useMemo(() => {
    const existingEan = new Set(products.filter((p) => p.ean).map((p) => p.ean.trim().toUpperCase()));
    const activeUnitCodes = new Set(units.filter((u) => u.active).map((u) => u.code.trim().toUpperCase()));
    const batchEanCounts = new Map<string, number>();

    const hasRowContent = (r: BulkProductRow) =>
      Boolean(r.entryCode.trim() || r.exitCode.trim() || r.name.trim() || r.ean.trim());

    for (const r of bulkRows) {
      if (!hasRowContent(r)) continue;
      if (r.ean.trim()) {
        const k = r.ean.trim().toUpperCase();
        batchEanCounts.set(k, (batchEanCounts.get(k) || 0) + 1);
      }
    }

    let validCount = 0;
    let errorCount = 0;
    let reviewCount = 0;
    let totalNonEmpty = 0;

    const evaluated = bulkRows.map((r, originalIndex) => {
      const hasContent = hasRowContent(r);
      if (!hasContent) {
        return {
          row: r,
          originalIndex,
          hasContent: false,
          errors: [] as string[],
          warnings: [] as string[],
        };
      }

      totalNonEmpty += 1;
      const errs: string[] = [];
      const warnings: string[] = [];

      if (!r.entryCode.trim() && !r.exitCode.trim() && !r.ean.trim()) {
        errs.push('Identificador ausente: informe EAN, Código de Caixa ou Cód. Saída');
      }
      if (!r.name.trim()) {
        errs.push('Descrição do produto não informada');
      }

      const entryUnitUpper = r.entryUnit.trim().toUpperCase();
      if (!entryUnitUpper) {
        errs.push('Unidade de medida não informada');
      } else if (activeUnitCodes.size > 0 && !activeUnitCodes.has(entryUnitUpper)) {
        warnings.push(`Unidade de medida "${entryUnitUpper}" não cadastrada nas configurações`);
      }

      if (!r.qtyPerBox.trim()) {
        errs.push('Quantidade por caixa não informada');
      } else {
        const factor = parseNumberBR(r.qtyPerBox);
        if (!Number.isFinite(factor) || factor <= 0) {
          errs.push('Fator de conversão inválido (Qtd/Caixa deve ser > 0)');
        } else if (entryUnitUpper === 'CX' && factor !== 1) {
          errs.push('Fator de conversão inválido: para unidade CX deve ser 1');
        }
      }

      const minNum = parseNumberBR(r.minStock || '0');
      if (!Number.isFinite(minNum) || minNum < 0) {
        errs.push('Estoque mínimo inválido');
      }

      const eanUpper = r.ean.trim().toUpperCase();
      if (eanUpper) {
        if (existingEan.has(eanUpper)) {
          errs.push(`Produto já cadastrado (EAN "${r.ean.trim()}" já existe)`);
        } else if ((batchEanCounts.get(eanUpper) || 0) > 1) {
          errs.push(`EAN "${r.ean.trim()}" duplicado na grade`);
        }
      }

      if (errs.length > 0) {
        errorCount += 1;
      } else {
        validCount += 1;
        if (warnings.length > 0) reviewCount += 1;
      }

      return {
        row: r,
        originalIndex,
        hasContent: true,
        errors: errs,
        warnings,
      };
    });

    return { evaluated, validCount, errorCount, reviewCount, totalNonEmpty };
  }, [bulkRows, products, units]);

  const visibleBulkEvaluated = useMemo(() => {
    if (bulkFilter === 'errors') {
      return bulkValidation.evaluated.filter((ev) => ev.hasContent && ev.errors.length > 0);
    }
    if (bulkFilter === 'valid') {
      return bulkValidation.evaluated.filter((ev) => ev.hasContent && ev.errors.length === 0);
    }
    if (bulkFilter === 'review') {
      return bulkValidation.evaluated.filter((ev) => ev.hasContent && ev.errors.length === 0 && ev.warnings.length > 0);
    }
    return bulkValidation.evaluated;
  }, [bulkValidation.evaluated, bulkFilter]);

  const detailModalPayload: ErrorDetailPayload | null = useMemo(() => {
    if (!detailRowId) return null;
    const ev = bulkValidation.evaluated.find((item) => item.row.tempId === detailRowId);
    if (!ev) return null;
    const r = ev.row;
    return {
      rowNumber: ev.originalIndex + 1,
      title: r.name.trim() || r.ean.trim() || r.entryCode.trim() || 'Produto sem descrição',
      status: ev.errors.length > 0 ? 'error' : ev.warnings.length > 0 ? 'review' : 'valid',
      errors: ev.errors,
      warnings: ev.warnings,
      fields: [
        { label: '1. Código de Caixa', value: r.entryCode },
        { label: '2. Descrição', value: r.name },
        { label: '3. Un. Medida', value: r.entryUnit },
        { label: '4. Categoria', value: r.category },
        { label: '5. Est. Mínimo', value: r.minStock },
        { label: '6. Cód. Saída', value: r.exitCode },
        { label: '7. EAN', value: r.ean },
        { label: '8. Qtd/Caixa', value: r.qtyPerBox },
        { label: '9. Un. Saída', value: 'CX' },
      ],
    };
  }, [detailRowId, bulkValidation.evaluated]);

  const applyMatrixToBulkGrid = (matrix: string[][], startIndex = 0) => {
    if (matrix.length === 0) return;

    // Detect if first row is a header row matching the 9-column product layout
    const c0 = (matrix[0][0] || '').toLowerCase();
    const c1 = (matrix[0][1] || '').toLowerCase();
    const c3 = (matrix[0][3] || '').toLowerCase();
    const c6 = (matrix[0][6] || '').toLowerCase();
    const hasHeader =
      (c0.includes('cód') || c0.includes('cod') || c0.includes('entrada') || c0.includes('caixa')) &&
      (c1.includes('descri') || c1.includes('produto') || c1.includes('nome') || c3.includes('categ') || c6.includes('ean'));
    const dataRows = hasHeader ? matrix.slice(1) : matrix;

    if (dataRows.length === 0) return;

    // Exact 9-column order:
    // 1. Código da entrada | 2. Descrição | 3. Unidade de medida | 4. Categoria
    // 5. Estoque mínimo | 6. Código de saída | 7. EAN | 8. Qtd itens por caixa | 9. Unidade de saída (CX)
    const parsedRows: BulkProductRow[] = dataRows.map((cols) => {
      const entryCode = (cols[0] ?? '').trim();
      const name = (cols[1] ?? '').trim().toUpperCase();
      const entryUnit = (cols[2] || 'UN').trim().toUpperCase() || 'UN';
      const category = (cols[3] || 'Diversos').trim() || 'Diversos';
      const minStock = (cols[4] ?? '').trim() || '0';
      const exitCode = (cols[5] ?? '').trim();
      const ean = (cols[6] ?? '').trim();
      const rawQtyPerBox = (cols[7] ?? '').trim();
      const qtyPerBox = rawQtyPerBox || (entryUnit === 'CX' ? '1' : '12');
      const stockUnit = 'CX';
      const status = (cols[9] || '').toLowerCase().includes('inat') ? 'Inativo' : 'Ativo';
      return {
        tempId: `${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
        entryCode,
        exitCode,
        ean,
        name,
        category,
        entryUnit,
        stockUnit,
        qtyPerBox,
        minStock,
        status,
      };
    });

    setSaveSummary(null);
    setBulkFilter('all');
    setBulkRows((prev) => {
      const nonEmptyBefore = prev.slice(0, startIndex);
      return [...nonEmptyBefore, ...parsedRows];
    });
    notify('success', `${parsedRows.length} produto(s) colado(s) na ordem padrão de 9 colunas.`);
  };

  const handleBulkPaste = (e: React.ClipboardEvent, rowIndex: number) => {
    const text = e.clipboardData.getData('text/plain');
    if (!text.includes('\t') && !text.includes('\n') && !text.includes(';') && !text.includes('|')) return;
    e.preventDefault();
    const matrix = parseClipboardGrid(text);
    applyMatrixToBulkGrid(matrix, rowIndex);
  };

  const handleFileImport = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    try {
      const matrix = await parseSpreadsheetFile(file);
      applyMatrixToBulkGrid(matrix, 0);
    } catch {
      notify('error', 'Não foi possível ler o arquivo Excel/CSV.');
    } finally {
      e.target.value = '';
    }
  };

  const handleSaveBulk = async () => {
    const validEvaluated = bulkValidation.evaluated.filter((ev) => ev.hasContent && ev.errors.length === 0);
    if (bulkValidation.totalNonEmpty === 0) {
      notify('warning', 'Preencha ou cole ao menos um produto na grade.');
      return;
    }
    if (validEvaluated.length === 0) {
      notify('error', 'Nenhum registro válido para salvar. Corrija os erros destacados antes de salvar.');
      return;
    }

    setSavingBulk(true);
    try {
      const payload = validEvaluated.map((ev) => ({
        entryCode: ev.row.entryCode.trim(),
        exitCode: ev.row.exitCode.trim(),
        ean: ev.row.ean.trim(),
        name: ev.row.name.trim().toUpperCase(),
        category: ev.row.category.trim() || 'Diversos',
        entryUnit: ev.row.entryUnit.trim().toUpperCase() || 'UN',
        stockUnit: ev.row.stockUnit.trim().toUpperCase() || 'CX',
        qtyPerBox: parseNumberBR(ev.row.qtyPerBox),
        minStock: parseNumberBR(ev.row.minStock || '0') || 0,
        status: ev.row.status,
      }));
      const res = await apiFetch<{ count: number }>('/api/products/batch', {
        method: 'POST',
        body: JSON.stringify({ items: payload }),
      });

      const savedIds = new Set(validEvaluated.map((ev) => ev.row.tempId));
      const remainingErrorRows = bulkValidation.evaluated
        .filter((ev) => ev.hasContent && !savedIds.has(ev.row.tempId))
        .map((ev) => ev.row);

      if (remainingErrorRows.length > 0) {
        setBulkRows(remainingErrorRows);
        setSaveSummary({ savedCount: res.count, pendingErrorCount: remainingErrorRows.length });
        notify(
          'warning',
          `${res.count} produto(s) válido(s) salvo(s) com sucesso. ${remainingErrorRows.length} registro(s) com erro permanecem na grade para correção.`
        );
      } else {
        setBulkRows([createEmptyBulkRow(), createEmptyBulkRow(), createEmptyBulkRow()]);
        setBulkFilter('all');
        setSaveSummary(null);
        notify('success', `${res.count} produto(s) cadastrado(s) em massa com sucesso.`);
        setTab('list');
      }
      bumpRevision();
    } catch (err) {
      if (err instanceof ApiError && err.errors) {
        notify('error', err.message);
      } else {
        notify('error', err instanceof Error ? err.message : 'Erro ao salvar produtos em massa.');
      }
    } finally {
      setSavingBulk(false);
    }
  };

  const filteredProducts = useMemo(() => {
    const q = search.trim().toLowerCase();
    if (!q) return products;
    return products.filter(
      (p) =>
        p.name.toLowerCase().includes(q) ||
        p.entryCode.toLowerCase().includes(q) ||
        p.exitCode.toLowerCase().includes(q) ||
        p.ean.toLowerCase().includes(q) ||
        p.category.toLowerCase().includes(q)
    );
  }, [products, search]);

  const simFactor = form.entryUnit.toUpperCase() === form.stockUnit.toUpperCase() ? 1 : parseNumberBR(form.qtyPerBox);
  const simInput = parseNumberBR(simQty);
  const simConverted =
    Number.isFinite(simInput) && simInput > 0 && Number.isFinite(simFactor) && simFactor > 0
      ? simInput / simFactor
      : 0;

  return (
    <div className="space-y-5">
      {/* Navigation Tabs */}
      <div className="bg-white border border-slate-200 rounded-lg p-4 flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3">
        <div>
          <h1 className="font-display text-lg font-semibold text-slate-900">Cadastro de Produtos</h1>
          <p className="text-xs text-slate-500">
            Unidade padrão de estoque: <span className="font-mono font-semibold text-slate-700">CX</span> · Conversão automática por produto
          </p>
        </div>

        <div className="flex items-center gap-1 p-1 bg-slate-100 rounded-md self-start sm:self-auto">
          <button
            type="button"
            onClick={() => setTab('list')}
            className={`px-3 py-1.5 text-xs font-medium rounded transition-colors whitespace-nowrap ${
              tab === 'list' ? 'bg-white text-slate-900 shadow-sm' : 'text-slate-600 hover:text-slate-900'
            }`}
          >
            Produtos ({products.length})
          </button>
          {canEdit && (
            <>
              <button
                type="button"
                onClick={() => {
                  resetSingleForm();
                  setTab('single');
                }}
                className={`px-3 py-1.5 text-xs font-medium rounded transition-colors whitespace-nowrap ${
                  tab === 'single' ? 'bg-white text-slate-900 shadow-sm' : 'text-slate-600 hover:text-slate-900'
                }`}
              >
                {editingId ? 'Editar Produto' : 'Novo Produto'}
              </button>
              <button
                type="button"
                onClick={() => setTab('bulk')}
                className={`px-3 py-1.5 text-xs font-medium rounded transition-colors whitespace-nowrap ${
                  tab === 'bulk' ? 'bg-white text-slate-900 shadow-sm' : 'text-slate-600 hover:text-slate-900'
                }`}
              >
                Cadastro em Massa (Excel)
              </button>
            </>
          )}
        </div>
      </div>

      {/* TAB 1: PRODUCTS LIST */}
      {tab === 'list' && (
        <div className="bg-white border border-slate-200 rounded-lg overflow-hidden">
          <div className="p-4 border-b border-slate-200 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
            <div className="relative w-full sm:max-w-sm">
              <Search className="w-4 h-4 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2" />
              <input
                type="text"
                value={search}
                onChange={(e) => setSearch(e.target.value)}
                placeholder="Buscar por código, EAN, nome ou categoria..."
                className="w-full pl-9 pr-3 py-2 text-xs border border-slate-300 rounded-md focus:outline-none focus:ring-2 focus:ring-blue-600"
              />
            </div>
            {canEdit && (
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  onClick={() => {
                    resetSingleForm();
                    setTab('single');
                  }}
                  className="px-3.5 py-2 text-xs font-medium text-white bg-blue-700 hover:bg-blue-800 rounded-md flex items-center gap-1.5 whitespace-nowrap"
                >
                  <Plus className="w-3.5 h-3.5" />
                  <span>Novo Produto</span>
                </button>
                <button
                  type="button"
                  onClick={() => setTab('bulk')}
                  className="px-3.5 py-2 text-xs font-medium text-slate-700 bg-white border border-slate-300 hover:bg-slate-50 rounded-md flex items-center gap-1.5 whitespace-nowrap"
                >
                  <ClipboardPaste className="w-3.5 h-3.5" />
                  <span>Colar do Excel</span>
                </button>
              </div>
            )}
          </div>

          <div className="overflow-x-auto">
            <table className="w-full text-xs">
              <thead className="bg-slate-50 border-b border-slate-200 text-slate-600">
                <tr>
                  <th className="py-2.5 px-3 text-left font-semibold">Código de Caixa</th>
                  <th className="py-2.5 px-3 text-left font-semibold">Cód. Saída</th>
                  <th className="py-2.5 px-3 text-left font-semibold">EAN</th>
                  <th className="py-2.5 px-3 text-left font-semibold">Nome do Produto</th>
                  <th className="py-2.5 px-3 text-left font-semibold">Categoria</th>
                  <th className="py-2.5 px-3 text-left font-semibold">Conversão</th>
                  <th className="py-2.5 px-3 text-right font-semibold">Est. Mínimo</th>
                  <th className="py-2.5 px-3 text-right font-semibold">Saldo (CX)</th>
                  <th className="py-2.5 px-3 text-left font-semibold">Situação</th>
                  {canEdit && <th className="py-2.5 px-3 text-right font-semibold">Ações</th>}
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100">
                {loading ? (
                  <tr>
                    <td colSpan={10} className="py-8 text-center text-slate-400">
                      Carregando produtos...
                    </td>
                  </tr>
                ) : filteredProducts.length === 0 ? (
                  <tr>
                    <td colSpan={10} className="py-10 text-center text-slate-400">
                      Nenhum produto encontrado. Use &ldquo;Novo Produto&rdquo; ou &ldquo;Cadastro em Massa (Excel)&rdquo;.
                    </td>
                  </tr>
                ) : (
                  filteredProducts.map((p) => (
                    <tr key={p.id} className="hover:bg-slate-50">
                      <td className="py-2.5 px-3 font-mono font-medium text-slate-900">{p.entryCode || '-'}</td>
                      <td className="py-2.5 px-3 font-mono text-slate-700">{p.exitCode || '-'}</td>
                      <td className="py-2.5 px-3 font-mono text-slate-500">{p.ean || '-'}</td>
                      <td className="py-2.5 px-3 font-medium text-slate-900">{p.name}</td>
                      <td className="py-2.5 px-3 text-slate-600">{p.category}</td>
                      <td className="py-2.5 px-3 font-mono tabular-nums text-slate-700 whitespace-nowrap">
                        1 {p.stockUnit} = {formatQty(p.qtyPerBox)} {p.entryUnit}
                      </td>
                      <td className="py-2.5 px-3 text-right font-mono tabular-nums">{formatQty(p.minStock)}</td>
                      <td className="py-2.5 px-3 text-right font-mono font-semibold tabular-nums">
                        {formatQty(p.currentBalance)}
                      </td>
                      <td className="py-2.5 px-3">
                        <span className={p.status === 'Ativo' ? 'text-emerald-700 font-medium' : 'text-slate-400'}>
                          {p.status}
                        </span>
                      </td>
                      {canEdit && (
                        <td className="py-2.5 px-3 text-right">
                          <button
                            type="button"
                            onClick={() => openEdit(p)}
                            className="inline-flex items-center gap-1 px-2 py-1 text-xs font-medium text-blue-700 hover:bg-blue-50 rounded"
                          >
                            <Edit3 className="w-3.5 h-3.5" />
                            <span>Editar</span>
                          </button>
                        </td>
                      )}
                    </tr>
                  ))
                )}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {/* TAB 2: SINGLE PRODUCT FORM */}
      {tab === 'single' && canEdit && (
        <div className="bg-white border border-slate-200 rounded-lg p-6">
          <div className="flex items-center justify-between pb-4 mb-5 border-b border-slate-200">
            <div>
              <h2 className="font-display text-base font-semibold text-slate-900">
                {editingId ? 'Editar Cadastro de Produto' : 'Novo Cadastro de Produto'}
              </h2>
              <p className="text-xs text-slate-500 mt-0.5">
                Alterações futuras no fator de conversão não modificam movimentações já registradas.
              </p>
            </div>
            {editingId && (
              <button
                type="button"
                onClick={() => {
                  resetSingleForm();
                  setTab('list');
                }}
                className="text-xs text-slate-500 hover:text-slate-800 flex items-center gap-1"
              >
                <X className="w-4 h-4" />
                <span>Cancelar edição</span>
              </button>
            )}
          </div>

          <form onSubmit={handleSaveSingle} className="grid grid-cols-1 md:grid-cols-3 gap-4">
            <div className="space-y-1">
              <label className="block text-xs font-medium text-slate-700">Código de Caixa</label>
              <input
                value={form.entryCode}
                onChange={(e) => setForm({ ...form, entryCode: e.target.value })}
                placeholder="Opcional se informar EAN/Saída"
                className="w-full px-3 py-2 text-sm font-mono border border-slate-300 rounded-md focus:outline-none focus:ring-2 focus:ring-blue-600"
              />
            </div>

            <div className="space-y-1">
              <label className="block text-xs font-medium text-slate-700">Código de saída</label>
              <input
                value={form.exitCode}
                onChange={(e) => setForm({ ...form, exitCode: e.target.value })}
                placeholder="Opcional se informar EAN/Entrada"
                className="w-full px-3 py-2 text-sm font-mono border border-slate-300 rounded-md focus:outline-none focus:ring-2 focus:ring-blue-600"
              />
            </div>

            <div className="space-y-1">
              <label className="block text-xs font-medium text-slate-700">EAN / Código de barras (único)</label>
              <div className="flex gap-2">
                <input
                  value={form.ean}
                  onChange={(e) => setForm({ ...form, ean: e.target.value })}
                  placeholder="Ex: 7891000100103"
                  className="w-full px-3 py-2 text-sm font-mono border border-slate-300 rounded-md focus:outline-none focus:ring-2 focus:ring-blue-600"
                />
                <button
                  type="button"
                  onClick={() => setEanScannerOpen(true)}
                  title="Ler código de barras EAN pela câmera"
                  className="px-3 py-2 text-xs font-semibold text-blue-700 bg-blue-50 hover:bg-blue-100 border border-blue-200 rounded-md flex items-center gap-1.5 shrink-0 whitespace-nowrap"
                >
                  <ScanBarcode className="w-4 h-4" />
                  <span>Ler EAN</span>
                </button>
              </div>
            </div>

            <div className="md:col-span-2 space-y-1">
              <label className="block text-xs font-medium text-slate-700">Descrição / Nome do produto *</label>
              <input
                required
                value={form.name}
                onChange={(e) => setForm({ ...form, name: e.target.value.toUpperCase() })}
                placeholder="Ex: DETERGENTE NEUTRO 500ML"
                className="w-full px-3 py-2 text-sm border border-slate-300 rounded-md focus:outline-none focus:ring-2 focus:ring-blue-600"
              />
            </div>

            <div className="space-y-1">
              <label className="block text-xs font-medium text-slate-700">Categoria *</label>
              <select
                value={form.category}
                onChange={(e) => setForm({ ...form, category: e.target.value })}
                className="w-full px-3 py-2 text-sm border border-slate-300 rounded-md focus:outline-none focus:ring-2 focus:ring-blue-600 bg-white"
              >
                {categories.map((c) => (
                  <option key={c.id} value={c.name}>
                    {c.name}
                  </option>
                ))}
              </select>
            </div>

            <div className="space-y-1">
              <label className="block text-xs font-medium text-slate-700">Unidade de entrada *</label>
              <select
                value={form.entryUnit}
                onChange={(e) => {
                  const nextUnit = e.target.value;
                  setForm({
                    ...form,
                    entryUnit: nextUnit,
                    qtyPerBox: nextUnit === 'CX' ? '1' : form.qtyPerBox,
                  });
                }}
                className="w-full px-3 py-2 text-sm border border-slate-300 rounded-md focus:outline-none focus:ring-2 focus:ring-blue-600 bg-white"
              >
                {units.map((u) => (
                  <option key={u.id} value={u.code}>
                    {u.code} — {u.name}
                  </option>
                ))}
              </select>
            </div>

            <div className="space-y-1">
              <label className="block text-xs font-medium text-slate-700">Unidade padrão de estoque/saída</label>
              <input
                readOnly
                value="CX"
                className="w-full px-3 py-2 text-sm font-mono border border-slate-300 rounded-md bg-slate-100 text-slate-700"
              />
            </div>

            <div className="space-y-1">
              <label className="block text-xs font-medium text-slate-700">Quantidade por caixa *</label>
              <input
                required
                type="number"
                step="any"
                min="0.0001"
                value={form.entryUnit === form.stockUnit ? '1' : form.qtyPerBox}
                disabled={form.entryUnit === form.stockUnit}
                onChange={(e) => setForm({ ...form, qtyPerBox: e.target.value })}
                className="w-full px-3 py-2 text-sm font-mono border border-slate-300 rounded-md focus:outline-none focus:ring-2 focus:ring-blue-600 disabled:bg-slate-100"
              />
            </div>

            <div className="space-y-1">
              <label className="block text-xs font-medium text-slate-700">Estoque mínimo (CX)</label>
              <input
                type="number"
                step="any"
                min="0"
                value={form.minStock}
                onChange={(e) => setForm({ ...form, minStock: e.target.value })}
                className="w-full px-3 py-2 text-sm font-mono border border-slate-300 rounded-md focus:outline-none focus:ring-2 focus:ring-blue-600"
              />
            </div>

            <div className="space-y-1">
              <label className="block text-xs font-medium text-slate-700">Situação do cadastro</label>
              <select
                value={form.status}
                onChange={(e) => setForm({ ...form, status: e.target.value as 'Ativo' | 'Inativo' })}
                className="w-full px-3 py-2 text-sm border border-slate-300 rounded-md focus:outline-none focus:ring-2 focus:ring-blue-600 bg-white"
              >
                <option value="Ativo">Ativo</option>
                <option value="Inativo">Inativo</option>
              </select>
            </div>

            <div className="md:col-span-3"><PriceFields value={form} factor={form.entryUnit==='CX'?1:parseNumberBR(form.qtyPerBox)} onChange={patch=>setForm(f=>({...f,...patch}))}/></div>
            {/* Live Conversion Simulator */}
            <div className="md:col-span-3 p-4 bg-slate-50 border border-slate-200 rounded-md flex flex-col sm:flex-row sm:items-center justify-between gap-4">
              <div className="space-y-0.5">
                <p className="text-xs font-semibold text-slate-800">Simulador de Conversão de Unidades</p>
                <p className="text-xs text-slate-500">
                  Fórmula aplicada na entrada: Quantidade recebida ÷ Quantidade por caixa = Caixas no estoque
                </p>
              </div>
              <div className="flex items-center gap-2 text-xs font-mono">
                <input
                  type="number"
                  value={simQty}
                  onChange={(e) => setSimQty(e.target.value)}
                  className="w-24 px-2.5 py-1.5 border border-slate-300 rounded bg-white text-right"
                />
                <span className="text-slate-600">{form.entryUnit}</span>
                <span className="text-slate-400">÷</span>
                <span className="font-semibold text-slate-800">{formatQty(simFactor)}</span>
                <span className="text-slate-400">=</span>
                <span className="px-2.5 py-1.5 bg-blue-50 text-blue-800 font-semibold rounded border border-blue-200">
                  {formatQty(simConverted)} {form.stockUnit}
                </span>
              </div>
            </div>

            <div className="md:col-span-3 flex items-center justify-end gap-2.5 pt-2">
              <button
                type="button"
                onClick={() => {
                  resetSingleForm();
                  setTab('list');
                }}
                className="px-4 py-2 text-sm font-medium text-slate-700 bg-white border border-slate-300 rounded-md hover:bg-slate-50"
              >
                Cancelar
              </button>
              <button
                type="submit"
                disabled={savingSingle}
                className="px-5 py-2 text-sm font-medium text-white bg-blue-700 hover:bg-blue-800 rounded-md flex items-center gap-2 disabled:opacity-60"
              >
                <Save className="w-4 h-4" />
                <span>{savingSingle ? 'Salvando...' : editingId ? 'Salvar Alterações' : 'Cadastrar Produto'}</span>
              </button>
            </div>
          </form>
        </div>
      )}

      {/* TAB 3: BULK EXCEL-LIKE GRID */}
      {tab === 'bulk' && canEdit && (
        <div className="bg-white border border-slate-200 rounded-lg overflow-hidden">
          <div className="p-4 border-b border-slate-200 flex flex-col lg:flex-row lg:items-center justify-between gap-3">
            <div>
              <h2 className="font-display text-base font-semibold text-slate-900">
                Grade de Cadastro em Massa (Colagem CTRL + V / Excel / CSV)
              </h2>
              <p className="text-xs text-slate-500 mt-0.5">
                Ordem exata (9 colunas):{' '}
                <span className="font-mono text-slate-700">
                  Código de Caixa | Descrição | Un. Medida | Categoria | Est. Mínimo | Cód. Saída | EAN | Qtd/Caixa | Un. Saída (CX)
                </span>
              </p>
            </div>

            <div className="flex flex-wrap items-center gap-2">
              <label className="px-3 py-1.5 text-xs font-medium text-slate-700 bg-white border border-slate-300 hover:bg-slate-50 rounded-md flex items-center gap-1.5 cursor-pointer whitespace-nowrap">
                <Upload className="w-3.5 h-3.5" />
                <span>Importar Excel / CSV</span>
                <input
                  type="file"
                  accept=".xlsx,.xls,.csv"
                  onChange={handleFileImport}
                  className="hidden"
                />
              </label>

              <button
                type="button"
                onClick={() => setBulkRows((prev) => [...prev, createEmptyBulkRow()])}
                className="px-3 py-1.5 text-xs font-medium text-slate-700 bg-white border border-slate-300 hover:bg-slate-50 rounded-md flex items-center gap-1.5 whitespace-nowrap"
              >
                <Plus className="w-3.5 h-3.5" />
                <span>Adicionar Linha</span>
              </button>

              <button
                type="button"
                onClick={() => {
                  setBulkRows([createEmptyBulkRow(), createEmptyBulkRow(), createEmptyBulkRow()]);
                  setBulkFilter('all');
                  setSaveSummary(null);
                }}
                className="px-3 py-1.5 text-xs font-medium text-slate-600 hover:text-slate-900 rounded-md whitespace-nowrap"
              >
                Limpar Grade
              </button>
            </div>
          </div>

          <BulkFilterBar
            filter={bulkFilter}
            onChangeFilter={setBulkFilter}
            totalCount={bulkValidation.totalNonEmpty}
            validCount={bulkValidation.validCount}
            errorCount={bulkValidation.errorCount}
            reviewCount={bulkValidation.reviewCount}
            saveSummary={saveSummary}
            onDismissSummary={() => setSaveSummary(null)}
          />

          <div className="overflow-x-auto">
            <table className="w-full text-xs border-collapse">
              <thead className="bg-slate-50 border-b border-slate-200 text-slate-600">
                <tr>
                  <th className="py-2 px-2 text-center font-semibold w-10">#</th>
                  <th className="py-2 px-2 text-left font-semibold min-w-[125px]">1. Código de Caixa</th>
                  <th className="py-2 px-2 text-left font-semibold min-w-[200px]">2. Descrição *</th>
                  <th className="py-2 px-2 text-left font-semibold w-24">3. Un. Med.</th>
                  <th className="py-2 px-2 text-left font-semibold min-w-[120px]">4. Categoria</th>
                  <th className="py-2 px-2 text-right font-semibold w-24">5. Est. Mín.</th>
                  <th className="py-2 px-2 text-left font-semibold min-w-[110px]">6. Cód. Saída</th>
                  <th className="py-2 px-2 text-left font-semibold min-w-[130px]">7. EAN</th>
                  <th className="py-2 px-2 text-right font-semibold w-24">8. Qtd/Cx *</th>
                  <th className="py-2 px-2 text-left font-semibold w-20">9. Un. Saída</th>
                  <th className="py-2 px-2 text-left font-semibold min-w-[210px]">Validação</th>
                  <th className="py-2 px-2 w-10"></th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-200">
                {visibleBulkEvaluated.length === 0 ? (
                  <tr>
                    <td colSpan={12} className="py-10 text-center text-slate-500">
                      {bulkFilter === 'errors' ? (
                        <div className="space-y-2">
                          <p className="font-medium text-emerald-700">
                            Nenhum registro com erro pendente no momento.
                          </p>
                          <button
                            type="button"
                            onClick={() => setBulkFilter('all')}
                            className="px-3 py-1 text-xs font-medium text-slate-700 bg-white border border-slate-300 rounded hover:bg-slate-50"
                          >
                            Visualizar todos os registros ({bulkValidation.totalNonEmpty})
                          </button>
                        </div>
                      ) : (
                        'Nenhum registro corresponde ao filtro selecionado.'
                      )}
                    </td>
                  </tr>
                ) : (
                  visibleBulkEvaluated.map((ev) => {
                    const row = ev.row;
                    const errs = ev.errors;
                    const warnings = ev.warnings;
                    const hasContent = ev.hasContent;
                    const rowTone = !hasContent
                      ? 'hover:bg-slate-50'
                      : errs.length > 0
                      ? 'bg-red-50/60'
                      : warnings.length > 0
                      ? 'bg-amber-50/50'
                      : 'bg-emerald-50/25 hover:bg-emerald-50/40';

                    const updateField = (field: keyof BulkProductRow, value: string) => {
                      setBulkRows((prev) =>
                        prev.map((item) => {
                          if (item.tempId !== row.tempId) return item;
                          const updated = { ...item, [field]: value };
                          if (field === 'entryUnit' && value.toUpperCase() === 'CX') {
                            updated.qtyPerBox = '1';
                          }
                          return updated;
                        })
                      );
                    };

                    return (
                      <tr
                        key={row.tempId}
                        onPaste={(e) => handleBulkPaste(e, ev.originalIndex)}
                        className={rowTone}
                      >
                        <td className="p-1.5 text-center font-mono text-slate-500">{ev.originalIndex + 1}</td>
                        <td className="p-1">
                          <input
                            value={row.entryCode}
                            onChange={(e) => updateField('entryCode', e.target.value)}
                            placeholder="Cole (CTRL+V)"
                            className="w-full px-2 py-1.5 font-mono border border-slate-200 rounded focus:border-blue-600 focus:outline-none bg-white"
                          />
                        </td>
                        <td className="p-1">
                          <input
                            value={row.name}
                            onChange={(e) => updateField('name', e.target.value.toUpperCase())}
                            placeholder="Descrição do produto"
                            className="w-full px-2 py-1.5 border border-slate-200 rounded focus:border-blue-600 focus:outline-none bg-white"
                          />
                        </td>
                        <td className="p-1">
                          <input
                            value={row.entryUnit}
                            onChange={(e) => updateField('entryUnit', e.target.value.toUpperCase())}
                            className="w-full px-2 py-1.5 font-mono border border-slate-200 rounded focus:border-blue-600 focus:outline-none bg-white"
                          />
                        </td>
                        <td className="p-1">
                          <input
                            value={row.category}
                            onChange={(e) => updateField('category', e.target.value)}
                            className="w-full px-2 py-1.5 border border-slate-200 rounded focus:border-blue-600 focus:outline-none bg-white"
                          />
                        </td>
                        <td className="p-1">
                          <input
                            value={row.minStock}
                            onChange={(e) => updateField('minStock', e.target.value)}
                            className="w-full px-2 py-1.5 font-mono text-right border border-slate-200 rounded focus:border-blue-600 focus:outline-none bg-white"
                          />
                        </td>
                        <td className="p-1">
                          <input
                            value={row.exitCode}
                            onChange={(e) => updateField('exitCode', e.target.value)}
                            className="w-full px-2 py-1.5 font-mono border border-slate-200 rounded focus:border-blue-600 focus:outline-none bg-white"
                          />
                        </td>
                        <td className="p-1">
                          <input
                            value={row.ean}
                            onChange={(e) => updateField('ean', e.target.value)}
                            className="w-full px-2 py-1.5 font-mono border border-slate-200 rounded focus:border-blue-600 focus:outline-none bg-white"
                          />
                        </td>
                        <td className="p-1">
                          <input
                            value={row.qtyPerBox}
                            onChange={(e) => updateField('qtyPerBox', e.target.value)}
                            className="w-full px-2 py-1.5 font-mono text-right border border-slate-200 rounded focus:border-blue-600 focus:outline-none bg-white"
                          />
                        </td>
                        <td className="p-1">
                          <input
                            readOnly
                            value="CX"
                            className="w-full px-2 py-1.5 font-mono border border-slate-200 rounded bg-slate-100 text-slate-600 text-center"
                          />
                        </td>
                        <td className="p-1.5">
                          {!hasContent ? (
                            <span className="text-slate-400">Linha vazia</span>
                          ) : errs.length > 0 ? (
                            <div className="space-y-1">
                              <span className="text-red-700 font-medium flex items-start gap-1">
                                <AlertTriangle className="w-3.5 h-3.5 shrink-0 mt-0.5" />
                                <span>{errs.join('; ')}</span>
                              </span>
                              <button
                                type="button"
                                onClick={() => setDetailRowId(row.tempId)}
                                className="inline-flex items-center gap-1 px-1.5 py-0.5 text-[11px] font-medium text-red-800 bg-red-100 hover:bg-red-200 rounded"
                              >
                                <Eye className="w-3 h-3" />
                                <span>Ver detalhes</span>
                              </button>
                            </div>
                          ) : (
                            <div className="space-y-1">
                              <span className="text-emerald-700 font-medium flex items-center gap-1">
                                <CheckCircle2 className="w-3.5 h-3.5 shrink-0" />
                                <span>Válido</span>
                              </span>
                              {warnings.length > 0 && (
                                <button
                                  type="button"
                                  onClick={() => setDetailRowId(row.tempId)}
                                  className="text-left text-amber-800 bg-amber-100 hover:bg-amber-200 px-1.5 py-0.5 rounded text-[11px] font-medium block"
                                >
                                  {warnings[0]}
                                </button>
                              )}
                            </div>
                          )}
                        </td>
                        <td className="p-1 text-center">
                          <button
                            type="button"
                            onClick={() =>
                              setBulkRows((prev) =>
                                prev.length > 1 ? prev.filter((item) => item.tempId !== row.tempId) : [createEmptyBulkRow()]
                              )
                            }
                            title="Excluir linha"
                            className="p-1 text-slate-400 hover:text-red-600 rounded"
                          >
                            <Trash2 className="w-3.5 h-3.5" />
                          </button>
                        </td>
                      </tr>
                    );
                  })
                )}
              </tbody>
            </table>
          </div>

          <div className="p-4 bg-slate-50 border-t border-slate-200 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
            <div className="flex flex-wrap items-center gap-4 text-xs">
              <span className="text-slate-600">
                Total de registros: <strong className="font-mono">{bulkValidation.totalNonEmpty}</strong>
              </span>
              <span className="text-emerald-700">
                Válidos: <strong className="font-mono">{bulkValidation.validCount}</strong>
              </span>
              <span className={bulkValidation.errorCount > 0 ? 'text-red-700' : 'text-slate-500'}>
                Com erro: <strong className="font-mono">{bulkValidation.errorCount}</strong>
              </span>
              {bulkValidation.errorCount > 0 && bulkValidation.validCount > 0 && (
                <span className="text-amber-700 font-medium">
                  Somente os válidos serão salvos; erros continuarão na grade.
                </span>
              )}
            </div>

            <button
              type="button"
              onClick={handleSaveBulk}
              disabled={savingBulk || bulkValidation.validCount === 0}
              className="px-5 py-2 text-xs font-semibold text-white bg-blue-700 hover:bg-blue-800 rounded-md flex items-center gap-2 disabled:opacity-50"
            >
              <Save className="w-4 h-4" />
              <span>
                {savingBulk
                  ? 'Salvando...'
                  : bulkValidation.errorCount > 0
                  ? `Salvar Registros Válidos (${bulkValidation.validCount})`
                  : `Salvar Todos os Produtos (${bulkValidation.validCount})`}
              </span>
            </button>
          </div>

          <ErrorDetailsModal detail={detailModalPayload} onClose={() => setDetailRowId(null)} />
        </div>
      )}

      <BarcodeCameraScanner
        open={eanScannerOpen}
        onClose={() => setEanScannerOpen(false)}
        pauseOnDetect={false}
        onDetected={(code) => {
          setForm((prev) => ({ ...prev, ean: code }));
          setEanScannerOpen(false);
          notify('success', `Código EAN ${code} capturado com sucesso.`);
        }}
        title="Ler Código de Barras (EAN)"
      />
    </div>
  );
}
