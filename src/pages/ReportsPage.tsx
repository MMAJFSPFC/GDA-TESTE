import {ReturnReportPanel} from '../components/ReturnReportPanel';
import {ReportValuesPanel,type ValueScope} from '../components/ReportValuesPanel';
import {VALUE_COLUMNS,enrichRows,reportProductValueText,reportValueFields} from '../utils/reportValues';
import React, { useState, useEffect, useCallback, useMemo } from 'react';
import { FileSpreadsheet, FileText } from 'lucide-react';
import { apiFetch } from '../utils/api';
import { useAuth } from '../context/AuthContext';
import { formatBoxesAndUnits, formatDateBR, formatPalletLabel, formatQty, todayISO, unitsFromBoxes } from '../utils/formatters';
import { exportToExcel, exportToPDF, type ExportColumn } from '../utils/exportUtils';
import { getStockPoolShortLabel } from '../utils/productIdentification';
import { BlindReceptionReportPanel } from '../components/BlindReceptionReportPanel';
import type {
  EntryRecord,
  ExitRecord,
  PalletMapCard,
  PalletsMapResponse,
  StockPool,
  StockSummaryItem,
} from '../types/wms';

import {LoadsPage} from './LoadsPage';

type ReportTab =
  | 'returns'
  | 'loads'
  | 'stock'
  | 'entries'
  | 'exits'
  | 'improper'
  | 'positions'
  | 'movements'
  | 'blind_reception';

interface ReportsPageProps {
  initialInvoice?: string | null;
  onClearContext?: () => void;
}

function formatExpiryLabel(expiryDates?: string[], nearestExpiryDate?: string): string {
  if (expiryDates && expiryDates.length > 0) {
    return expiryDates.map((d) => formatDateBR(d)).join(', ');
  }
  if (nearestExpiryDate) {
    return formatDateBR(nearestExpiryDate);
  }
  return '-';
}

export function ReportsPage({ initialInvoice, onClearContext }: ReportsPageProps) {
  const { notify, dataRevision } = useAuth();
  const [tab, setTab] = useState<ReportTab>(initialInvoice ? 'movements' : 'stock');

  const today = todayISO();
  const [startDate, setStartDate] = useState(`${today.slice(0, 7)}-01`);
  const [endDate, setEndDate] = useState(today);
  const [productFilter, setProductFilter] = useState('Todos');
  const [invoiceFilter, setInvoiceFilter] = useState(initialInvoice || '');
  const [typeFilter, setTypeFilter] = useState('Todos');
  const [poolFilter, setPoolFilter] = useState<'Todos' | StockPool>('Todos');
  const [userFilter, setUserFilter] = useState('Todos');
  const [palletSearch, setPalletSearch] = useState('');

  const [products, setProducts] = useState<StockSummaryItem[]>([]);
  const [entries, setEntries] = useState<EntryRecord[]>([]);
  const [exits, setExits] = useState<ExitRecord[]>([]);
  const [pallets, setPallets] = useState<PalletMapCard[]>([]);
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    if (initialInvoice) {
      setInvoiceFilter(initialInvoice);
      setTab('movements');
      onClearContext?.();
    }
  }, [initialInvoice, onClearContext]);

  const loadAll = useCallback(async () => {
    setLoading(true);
    try {
      const [prodRes, entRes, extRes, palletsRes] = await Promise.all([
        apiFetch<{ products: StockSummaryItem[] }>('/api/products'),
        apiFetch<{ entries: EntryRecord[] }>('/api/entries'),
        apiFetch<{ exits: ExitRecord[] }>('/api/exits'),
        apiFetch<PalletsMapResponse>('/api/pallets-map'),
      ]);
      setProducts(prodRes.products);
      setEntries(entRes.entries);
      setExits(extRes.exits);
      setPallets(palletsRes.pallets || []);
    } catch (err) {
      notify('error', err instanceof Error ? err.message : 'Erro ao carregar dados de relatórios.');
    } finally {
      setLoading(false);
    }
  }, [notify]);

  useEffect(() => {
    loadAll();
  }, [loadAll, dataRevision]);

  const allUsers = useMemo(() => {
    const set = new Set<string>();
    entries.forEach((e) => {
      const name = String(e.userName ?? '').trim();
      if (name) set.add(name);
    });
    exits.forEach((x) => {
      const name = String(x.userName ?? '').trim();
      if (name) set.add(name);
    });
    return ['Todos', ...Array.from(set).sort((a, b) => a.localeCompare(b))];
  }, [entries, exits]);

  const productById = useMemo(() => new Map(products.map((p) => [p.id, p])), [products]);

  const filteredEntries = useMemo(() => {
    const inv = invoiceFilter.trim().toLowerCase();
    return entries.filter((e) => {
      if (startDate && (e.registeredDate || e.entryDate) < startDate) return false;
      if (endDate && (e.registeredDate || e.entryDate) > endDate) return false;
      if (productFilter !== 'Todos' && e.productId !== productFilter) return false;
      if (typeFilter !== 'Todos' && e.entryType !== typeFilter) return false;
      if (userFilter !== 'Todos' && String(e.userName ?? '').trim() !== userFilter) return false;
      if (poolFilter !== 'Todos' && tab !== 'improper' && e.stockPool !== poolFilter) return false;
      if (inv && !e.invoiceNumber.toLowerCase().includes(inv)) return false;
      return true;
    });
  }, [entries, startDate, endDate, productFilter, typeFilter, userFilter, poolFilter, tab, invoiceFilter]);

  const filteredExits = useMemo(() => {
    const inv = invoiceFilter.trim().toLowerCase();
    return exits.filter((x) => {
      if (startDate && (x.registeredDate || x.exitDate) < startDate) return false;
      if (endDate && (x.registeredDate || x.exitDate) > endDate) return false;
      if (productFilter !== 'Todos' && x.productId !== productFilter) return false;
      if (typeFilter !== 'Todos' && x.exitType !== typeFilter) return false;
      if (userFilter !== 'Todos' && String(x.userName ?? '').trim() !== userFilter) return false;
      if (poolFilter !== 'Todos' && tab !== 'improper' && x.stockPool !== poolFilter) return false;
      if (inv && !x.invoiceNumber.toLowerCase().includes(inv)) return false;
      return true;
    });
  }, [exits, startDate, endDate, productFilter, typeFilter, userFilter, poolFilter, tab, invoiceFilter]);

  const combinedMovements = useMemo(() => {
    const list = [
      ...filteredEntries.map((e) => {
        const prod = productById.get(e.productId);
        const qpb = prod?.qtyPerBox ?? 1;
        const convUnits = e.convertedUnits ?? unitsFromBoxes(e.convertedQty, qpb);
        return {
          id: e.id,productId:e.productId,
          direction: 'Entrada' as const,
          date: (e.registeredDate || e.entryDate),
          createdAt: e.createdAt,
          code: e.entryCodeSnapshot,
          ean: e.eanSnapshot || '',
          productName: e.productNameSnapshot,
          originalQty: e.originalQty,
          unitUsed: e.unitUsed,
          conversionFactor: e.conversionFactor,
          convertedQty: e.convertedQty,
          convertedUnits: convUnits,
          qtyPerBox: qpb,
          stockUnit: prod?.stockUnit || 'CX',
          entryUnit: prod?.entryUnit || 'UN',
          type: e.entryType,
          stockPool: e.stockPool,
          poolLabel: getStockPoolShortLabel(e.stockPool),
          positionCode: e.positionCode,
          invoiceNumber: e.invoiceNumber,
          expiryDate: e.expiryDate,
          userName: e.userName || '-',
          status: e.status,
        };
      }),
      ...filteredExits.map((x) => {
        const prod = productById.get(x.productId);
        const qpb = prod?.qtyPerBox ?? 1;
        const convUnits = x.convertedUnits ?? unitsFromBoxes(x.convertedQty, qpb);
        return {
          id: x.id,productId:x.productId,
          direction: 'Saída' as const,
          date: (x.registeredDate || x.exitDate),
          createdAt: x.createdAt,
          code: x.exitCodeSnapshot,
          ean: x.eanSnapshot || '',
          productName: x.productNameSnapshot,
          originalQty: x.originalQty,
          unitUsed: x.unitUsed,
          conversionFactor: x.conversionFactor,
          convertedQty: x.convertedQty,
          convertedUnits: convUnits,
          qtyPerBox: qpb,
          stockUnit: prod?.stockUnit || 'CX',
          entryUnit: prod?.entryUnit || 'UN',
          type: x.exitType,
          stockPool: x.stockPool,
          poolLabel: getStockPoolShortLabel(x.stockPool),
          positionCode: x.positionCode,
          invoiceNumber: x.invoiceNumber,
          expiryDate: x.expiryDate,
          userName: x.userName || '-',
          status: x.status,
        };
      }),
    ];
    return list.sort((a, b) => b.date.localeCompare(a.date) || b.createdAt.localeCompare(a.createdAt));
  }, [filteredEntries, filteredExits, productById]);

  const improperMovements = useMemo(
    () => combinedMovements.filter((m) => m.stockPool === 'improper'),
    [combinedMovements]
  );

  const movementsList = useMemo(
    () =>
      poolFilter === 'Todos'
        ? combinedMovements
        : combinedMovements.filter((m) => m.stockPool === poolFilter),
    [combinedMovements, poolFilter]
  );

  const filteredPallets = useMemo(() => {
    const q = palletSearch.trim().toLowerCase();
    return pallets.filter((p) => {
      if (poolFilter !== 'Todos' && !p.poolsPresent.includes(poolFilter)) return false;
      if (!q) return true;
      if (p.palletNumber.toLowerCase().includes(q) || formatPalletLabel(p.palletNumber).toLowerCase().includes(q)) {
        return true;
      }
      return p.items.some(
        (it) =>
          it.productName.toLowerCase().includes(q) ||
          it.entryCode.toLowerCase().includes(q) ||
          it.exitCode.toLowerCase().includes(q) ||
          it.category.toLowerCase().includes(q)
      );
    });
  }, [pallets, palletSearch, poolFilter]);

  const allTypes = useMemo(() => {
    const set = new Set<string>();
    entries.forEach((e) => set.add(e.entryType));
    exits.forEach((x) => set.add(x.exitType));
    return ['Todos', ...Array.from(set).sort()];
  }, [entries, exits]);

  const filteredStockProducts = useMemo(
    () =>
      products.filter((p) => {
        if (productFilter !== 'Todos' && p.id !== productFilter) return false;
        if (poolFilter === 'normal' && Math.abs(p.currentBalance) <= 0.0001) return false;
        if (poolFilter === 'resale' && Math.abs(p.resaleBalance ?? 0) <= 0.0001) return false;
        if (poolFilter === 'improper' && Math.abs(p.improperBalance ?? 0) <= 0.0001) return false;
        return true;
      }),
    [products, productFilter, poolFilter]
  );

  const handleExport = (format: 'xlsx' | 'pdf') => {
    let columns: ExportColumn[] = [];
    let rows: Record<string, unknown>[] = [];
    let filename = 'relatorio';
    let title = 'Relatório WMS';
    let subtitle = `Período ${formatDateBR(startDate)} a ${formatDateBR(endDate)}`;

    if (tab === 'stock') {
      filename = 'relatorio_estoque';
      title = 'Relatório Geral de Estoque';
      subtitle = 'Saldos independentes (Normal, Estoque GDA e Impróprios) com datas de vencimento dos lotes ativos';
      columns = [
        { header: 'Código de Caixa', key: 'entryCode' },
        { header: 'Cód. Saída', key: 'exitCode' },
        { header: 'EAN', key: 'ean' },
        { header: 'Produto', key: 'name' },
        { header: 'Categoria', key: 'category' },
        { header: 'Entradas (CX)', key: 'totalEntries', align: 'right' },
        { header: 'Saídas (CX)', key: 'totalExits', align: 'right' },
        { header: 'Estoque Normal', key: 'normalLabel', align: 'right' },
        { header: 'Estoque GDA', key: 'resaleLabel', align: 'right' },
        { header: 'Est. Impróprios', key: 'improperLabel', align: 'right' },
        { header: 'Est. Mínimo', key: 'minStock', align: 'right' },
        { header: 'Vencimento', key: 'expiryLabel' },
        { header: 'Situação', key: 'situation' },
      ];
      rows = filteredStockProducts.map((p) => ({
        ...p,
        normalLabel: formatBoxesAndUnits(
          p.currentBalanceUnits ?? unitsFromBoxes(p.currentBalance, p.qtyPerBox),
          p.qtyPerBox,
          p.stockUnit,
          p.entryUnit
        ),
        resaleLabel: formatBoxesAndUnits(
          p.resaleBalanceUnits ?? unitsFromBoxes(p.resaleBalance ?? 0, p.qtyPerBox),
          p.qtyPerBox,
          p.stockUnit,
          p.entryUnit
        ),
        improperLabel: formatBoxesAndUnits(
          p.improperBalanceUnits ?? unitsFromBoxes(p.improperBalance ?? 0, p.qtyPerBox),
          p.qtyPerBox,
          p.stockUnit,
          p.entryUnit
        ),
        expiryLabel: formatExpiryLabel(p.expiryDates, p.nearestExpiryDate),
      }));
    } else if (tab === 'entries') {
      filename = 'relatorio_entradas';
      title = 'Relatório de Entradas de Estoque';
      columns = [
        { header: 'Data', key: 'dateBR' },
        { header: 'Estoque', key: 'poolLabel' },
        { header: 'Código', key: 'entryCodeSnapshot' },
        { header: 'EAN', key: 'eanSnapshot' },
        { header: 'Produto', key: 'productNameSnapshot' },
        { header: 'Qtd. Orig.', key: 'origLabel', align: 'right' },
        { header: 'Fator', key: 'conversionFactor', align: 'right' },
        { header: 'Convertido', key: 'convLabel', align: 'right' },
        { header: 'Vencimento', key: 'expiryBR' },
        { header: 'Tipo', key: 'entryType' },
        { header: 'Número do Palete', key: 'palletLabel' },
        { header: 'Nota Fiscal', key: 'invoiceNumber' },
        { header: 'Usuário', key: 'userNameLabel' },
        { header: 'Situação', key: 'status' },
      ];
      rows = filteredEntries.map((e) => {
        const prod = productById.get(e.productId);
        const qpb = prod?.qtyPerBox ?? 1;
        return {
          ...e,
          dateBR: formatDateBR((e.registeredDate || e.entryDate)),
          poolLabel: getStockPoolShortLabel(e.stockPool),
          expiryBR: formatDateBR(e.expiryDate),
          palletLabel: formatPalletLabel(e.positionCode),
          origLabel: `${formatQty(e.originalQty)} ${e.unitUsed}`,
          convLabel: formatBoxesAndUnits(
            e.convertedUnits ?? unitsFromBoxes(e.convertedQty, qpb),
            qpb,
            prod?.stockUnit || 'CX',
            prod?.entryUnit || 'UN'
          ),
          userNameLabel: e.userName || '-',
        };
      });
    } else if (tab === 'exits') {
      filename = 'relatorio_saidas';
      title = 'Relatório de Saídas de Estoque';
      columns = [
        { header: 'Data', key: 'dateBR' },
        { header: 'Estoque', key: 'poolLabel' },
        { header: 'Código', key: 'exitCodeSnapshot' },
        { header: 'EAN', key: 'eanSnapshot' },
        { header: 'Produto', key: 'productNameSnapshot' },
        { header: 'Convertido', key: 'convLabel', align: 'right' },
        { header: 'Vencimento', key: 'expiryBR' },
        { header: 'Tipo', key: 'exitType' },
        { header: 'Número do Palete', key: 'palletLabel' },
        { header: 'Nota Fiscal', key: 'invoiceNumber' },
        { header: 'Usuário', key: 'userNameLabel' },
        { header: 'Situação', key: 'status' },
      ];
      rows = filteredExits.map((x) => {
        const prod = productById.get(x.productId);
        const qpb = prod?.qtyPerBox ?? 1;
        return {
          ...x,
          dateBR: formatDateBR((x.registeredDate || x.exitDate)),
          poolLabel: getStockPoolShortLabel(x.stockPool),
          palletLabel: formatPalletLabel(x.positionCode),
          convLabel: formatBoxesAndUnits(
            x.convertedUnits ?? unitsFromBoxes(x.convertedQty, qpb),
            qpb,
            prod?.stockUnit || 'CX',
            prod?.entryUnit || 'UN'
          ),
          expiryBR: formatDateBR(x.expiryDate),
          userNameLabel: x.userName || '-',
        };
      });
    } else if (tab === 'improper') {
      filename = 'relatorio_improprios';
      title = 'Relatório de Movimentações Impróprias';
      columns = [
        { header: 'Data', key: 'dateBR' },
        { header: 'Operação', key: 'direction' },
        { header: 'Código', key: 'code' },
        { header: 'EAN', key: 'ean' },
        { header: 'Produto', key: 'productName' },
        { header: 'Convertido', key: 'convLabel', align: 'right' },
        { header: 'Vencimento', key: 'expiryBR' },
        { header: 'Número do Palete', key: 'palletLabel' },
        { header: 'Nota Fiscal', key: 'invoiceNumber' },
        { header: 'Usuário', key: 'userName' },
        { header: 'Situação', key: 'status' },
      ];
      rows = improperMovements.map((m) => ({
        ...m,
        dateBR: formatDateBR(m.date),
        palletLabel: formatPalletLabel(m.positionCode),
        convLabel: formatBoxesAndUnits(m.convertedUnits, m.qtyPerBox, m.stockUnit, m.entryUnit),
        expiryBR: formatDateBR(m.expiryDate),
      }));
    } else if (tab === 'positions') {
      filename = 'relatorio_paletes';
      title = 'Relatório de Paletes Ativos';
      subtitle = `${filteredPallets.length} palete(s) com saldo disponível`;
      columns = [
        { header: 'Número do Palete', key: 'palletLabel' },
        { header: 'Produtos Distintos', key: 'productCount', align: 'right' },
        { header: 'Lotes Ativos', key: 'lotCount', align: 'right' },
        { header: 'Itens / Lotes Armazenados', key: 'productsText' },
        { header: 'Qtd. Normal (CX)', key: 'normalBoxes', align: 'right' },
        { header: 'Qtd. Estoque GDA (CX)', key: 'resaleBoxes', align: 'right' },
        { header: 'Qtd. Impróprios (CX)', key: 'improperBoxes', align: 'right' },
      ];
      rows = filteredPallets.map((p) => ({
        ...p,
        palletLabel: formatPalletLabel(p.palletNumber),
        productsText:
          p.items
            .map(
              (it) =>
                `${it.productName}${
                  it.stockPool === 'improper'
                    ? ' [Impróprios]'
                    : it.stockPool === 'resale'
                    ? ' [Estoque GDA]'
                    : ''
                }${it.lotNumber ? ` Lote ${it.lotNumber}` : ''}${it.expiryDate ? ` Val ${formatDateBR(it.expiryDate)}` : ''} (${formatBoxesAndUnits(
                  it.remainingQtyUnits,
                  it.qtyPerBox,
                  it.stockUnit || 'CX',
                  it.entryUnit || 'UN',
                  false
                )})`
            )
            .join('; ') || '-',
      }));
    } else {
      filename = 'relatorio_movimentacoes';
      title = 'Relatório de Movimentações (Normal, Estoque GDA e Impróprios)';
      subtitle = `Período ${formatDateBR(startDate)} a ${formatDateBR(endDate)} · Estoque: ${
        poolFilter === 'Todos' ? 'Todos os Estoques' : getStockPoolShortLabel(poolFilter)
      }`;
      columns = [
        { header: 'Data', key: 'dateBR' },
        { header: 'Operação', key: 'direction' },
        { header: 'Estoque', key: 'poolLabel' },
        { header: 'Código', key: 'code' },
        { header: 'EAN', key: 'ean' },
        { header: 'Produto', key: 'productName' },
        { header: 'Qtd. Orig.', key: 'origLabel', align: 'right' },
        { header: 'Fator', key: 'conversionFactor', align: 'right' },
        { header: 'Convertido', key: 'convLabel', align: 'right' },
        { header: 'Vencimento', key: 'expiryBR' },
        { header: 'Tipo', key: 'type' },
        { header: 'Número do Palete', key: 'palletLabel' },
        { header: 'NF', key: 'invoiceNumber' },
        { header: 'Usuário', key: 'userName' },
        { header: 'Situação', key: 'status' },
      ];
      rows = movementsList.map((m) => ({
        ...m,
        dateBR: formatDateBR(m.date),
        expiryBR: formatDateBR(m.expiryDate),
        palletLabel: formatPalletLabel(m.positionCode),
        origLabel: `${formatQty(m.originalQty)} ${m.unitUsed}`,
        convLabel: formatBoxesAndUnits(m.convertedUnits, m.qtyPerBox, m.stockUnit, m.entryUnit),
      }));
    }

    if(tab==='positions'){rows=rows.map((r,i)=>{const p=filteredPallets[i];const items=p.items;const prices=items.map(it=>{const prod=productById.get(it.productId);return {productId:it.productId,name:it.productName,...reportValueFields(prod,it.remainingQtyUnits)};});return {...r,catalogUnitPrice:prices.map(v=>v.name+': '+String(v.catalogUnitPrice??'NÃO INFORMADO')).join('; '),catalogBoxPrice:prices.map(v=>v.name+': '+String(v.catalogBoxPrice??'NÃO INFORMADO')).join('; '),quantityValue:prices.some(v=>v.quantityValue===null)?null:Math.round(prices.reduce((s,v)=>s+(v.quantityValue||0),0)*100)/100,currentStockValue:prices.some(v=>v.currentStockValue===null)?null:Math.round([...new Map(prices.map(v=>[v.productId,v.currentStockValue])).values()].reduce<number>((s,v)=>s+(v||0),0)*100)/100};});}else rows=enrichRows(rows,productById,tab==='stock');
    columns=[...columns,...VALUE_COLUMNS.map(c=>tab==='positions'&&(c.key==='catalogUnitPrice'||c.key==='catalogBoxPrice')?{...c,format:undefined}:c)];
    subtitle+=' · Valores do cadastro atual; estoque atual separado da quantidade filtrada';
    if (format === 'xlsx') {
      exportToExcel(`${filename}.xlsx`, title.slice(0, 30), columns, rows);
    } else {
      exportToPDF(`${filename}.pdf`, title, subtitle, columns, rows);
    }
  };

  const totalEntriesCX = filteredEntries
    .filter((e) => e.status === 'Confirmada')
    .reduce((s, e) => s + e.convertedQty, 0);
  const totalExitsCX = filteredExits
    .filter((x) => x.status === 'Confirmada')
    .reduce((s, x) => s + x.convertedQty, 0);

  const activeMovementsRows =
    tab === 'entries'
      ? combinedMovements.filter((m) => m.direction === 'Entrada')
      : tab === 'exits'
      ? combinedMovements.filter((m) => m.direction === 'Saída')
      : tab === 'improper'
      ? improperMovements
      : movementsList;

  const valueScope:ValueScope[]=tab==='stock'?filteredStockProducts.map(p=>({productId:p.id,quantityUnits:Number(p.currentBalanceUnits??p.currentBalance*p.qtyPerBox)+Number(p.resaleBalanceUnits??p.resaleBalance*p.qtyPerBox)+Number(p.improperBalanceUnits??p.improperBalance*p.qtyPerBox)})):tab==='positions'?filteredPallets.flatMap(p=>p.items.map(it=>({productId:it.productId,quantityUnits:it.remainingQtyUnits,context:formatPalletLabel(p.palletNumber)}))):activeMovementsRows.map(m=>({productId:m.productId,quantityUnits:m.convertedUnits}));
  return (
    <div className="space-y-5">
      {/* Header & Report Selector */}
      <div className="bg-white border border-slate-200 rounded-lg p-4 space-y-4">
        <div className="flex flex-col lg:flex-row lg:items-center justify-between gap-3">
          <div>
            <h1 className="font-display text-lg font-semibold text-slate-900">Relatórios Gerenciais</h1>
            <p className="text-xs text-slate-500">
              Consultas filtradas com vencimentos, responsável pelo lançamento e exportação imediata para Excel (.xlsx) e PDF
            </p>
          </div>

          {tab !== 'blind_reception' && tab !== 'loads' && tab !== 'returns' && (
            <div className="flex items-center gap-2">
              <button
                type="button"
                onClick={() => handleExport('xlsx')}
                className="px-3.5 py-2 text-xs font-medium text-slate-800 bg-white border border-slate-300 hover:bg-slate-50 rounded-md flex items-center gap-1.5"
              >
                <FileSpreadsheet className="w-4 h-4 text-emerald-700" />
                <span>Exportar Excel (.xlsx)</span>
              </button>
              <button
                type="button"
                onClick={() => handleExport('pdf')}
                className="px-3.5 py-2 text-xs font-medium text-slate-800 bg-white border border-slate-300 hover:bg-slate-50 rounded-md flex items-center gap-1.5"
              >
                <FileText className="w-4 h-4 text-red-700" />
                <span>Exportar PDF</span>
              </button>
            </div>
          )}
        </div>

        {/* Report Tabs */}
        <div className="flex flex-wrap items-center gap-1 p-1 bg-slate-100 rounded-md w-fit">
          {(
            [
              ['stock', 'Estoque'],
              ['entries', 'Entradas'],
              ['exits', 'Saídas'],
              ['loads', 'Saídas por carga'],
              ['returns','DEVOLUÇÃO'],
              ['improper', 'Impróprios'],
              ['positions', 'Paletes'],
              ['movements', 'Movimentações'],
              ['blind_reception', 'LISTAGEM CEGA PARA RECEPÇÃO DE MERCADORIAS'],
            ] as Array<[ReportTab, string]>
          ).map(([id, label]) => (
            <button
              key={id}
              type="button"
              onClick={() => setTab(id)}
              className={`px-3 py-1.5 text-xs font-medium rounded transition-colors whitespace-nowrap ${
                tab === id ? 'bg-white text-slate-900 shadow-sm' : 'text-slate-600 hover:text-slate-900'
              }`}
            >
              {label}
            </button>
          ))}
        </div>

        {/* Filters */}
        {tab !== 'blind_reception' && tab !== 'loads' && tab !== 'returns' && (
        <div className="flex flex-wrap items-center gap-3 pt-2 border-t border-slate-100">
          {tab !== 'stock' && tab !== 'positions' && (
            <>
              <div className="flex items-center gap-1.5 text-xs">
                <span className="text-slate-500">De:</span>
                <input
                  type="date"
                  value={startDate}
                  onChange={(e) => setStartDate(e.target.value)}
                  className="px-2.5 py-1.5 border border-slate-300 rounded font-mono"
                />
              </div>
              <div className="flex items-center gap-1.5 text-xs">
                <span className="text-slate-500">Até:</span>
                <input
                  type="date"
                  value={endDate}
                  onChange={(e) => setEndDate(e.target.value)}
                  className="px-2.5 py-1.5 border border-slate-300 rounded font-mono"
                />
              </div>
              <input
                value={invoiceFilter}
                onChange={(e) => setInvoiceFilter(e.target.value)}
                placeholder="Filtrar Nota Fiscal..."
                className="px-3 py-1.5 text-xs border border-slate-300 rounded font-mono w-40"
              />
              <select
                value={typeFilter}
                onChange={(e) => setTypeFilter(e.target.value)}
                className="px-2.5 py-1.5 text-xs border border-slate-300 rounded bg-white"
              >
                {allTypes.map((t) => (
                  <option key={t} value={t}>
                    Tipo: {t}
                  </option>
                ))}
              </select>
              <select
                value={userFilter}
                onChange={(e) => setUserFilter(e.target.value)}
                className="px-2.5 py-1.5 text-xs border border-slate-300 rounded bg-white"
              >
                {allUsers.map((u) => (
                  <option key={u} value={u}>
                    Usuário: {u}
                  </option>
                ))}
              </select>
            </>
          )}

          {tab !== 'improper' && (
            <select
              value={poolFilter}
              onChange={(e) => setPoolFilter(e.target.value as 'Todos' | StockPool)}
              className="px-2.5 py-1.5 text-xs border border-slate-300 rounded bg-white"
            >
              <option value="Todos">Estoque: Todos (Normal + Estoque GDA + Impróprios)</option>
              <option value="normal">Estoque: Somente Normal</option>
              <option value="resale">Estoque: Somente Estoque GDA</option>
              <option value="improper">Estoque: Somente Impróprios</option>
            </select>
          )}

          {tab !== 'positions' && (
            <select
              value={productFilter}
              onChange={(e) => setProductFilter(e.target.value)}
              className="px-2.5 py-1.5 text-xs border border-slate-300 rounded bg-white max-w-xs"
            >
              <option value="Todos">Produto: Todos</option>
              {products.map((p) => (
                <option key={p.id} value={p.id}>
                  {p.name}
                </option>
              ))}
            </select>
          )}

          {tab === 'positions' && (
            <input
              value={palletSearch}
              onChange={(e) => setPalletSearch(e.target.value)}
              placeholder="Filtrar nº palete, produto ou categoria..."
              className="px-3 py-1.5 text-xs border border-slate-300 rounded w-64"
            />
          )}

          {tab === 'entries' && (
            <span className="text-xs font-mono text-emerald-700 ml-auto">
              Total recebido (confirmado): <strong>{formatQty(totalEntriesCX)} CX</strong>
            </span>
          )}
          {tab === 'exits' && (
            <span className="text-xs font-mono text-blue-700 ml-auto">
              Total retirado (confirmado): <strong>{formatQty(totalExitsCX)} CX</strong>
            </span>
          )}
          {tab === 'movements' && (
            <span className="text-xs font-mono text-slate-600 ml-auto">
              Registros: <strong>{movementsList.length}</strong> ({poolFilter === 'Todos' ? 'Todos os estoques' : getStockPoolShortLabel(poolFilter)})
            </span>
          )}
        </div>
        )}
      </div>

      {/* Blind Reception Report */}
      {tab === 'returns' ? <ReturnReportPanel /> : tab === 'loads' ? <LoadsPage reportOnly /> : tab === 'blind_reception' ? (
        <BlindReceptionReportPanel />
      ) : (
      /* Report Table */
      <div className="bg-white border border-slate-200 rounded-lg overflow-hidden">
        <div className="overflow-x-auto">
          {loading ? (
            <div className="p-8 text-center text-xs text-slate-400">Carregando relatório...</div>
          ) : tab === 'stock' ? (
            <table className="w-full text-xs">
              <thead className="bg-slate-50 border-b border-slate-200 text-slate-600">
                <tr>
                  <th className="py-2.5 px-3 text-left font-semibold">Código de Caixa</th>
                  <th className="py-2.5 px-3 text-left font-semibold">Cód. Saí.</th>
                  <th className="py-2.5 px-3 text-left font-semibold">Produto</th>
                  <th className="py-2.5 px-3 text-right font-semibold">Entradas (CX)</th>
                  <th className="py-2.5 px-3 text-right font-semibold">Saídas (CX)</th>
                  <th className="py-2.5 px-3 text-right font-semibold">Estoque Normal</th>
                  <th className="py-2.5 px-3 text-right font-semibold">Estoque GDA</th>
                  <th className="py-2.5 px-3 text-right font-semibold">Est. Impróprios</th>
                  <th className="py-2.5 px-3 text-right font-semibold">Mínimo</th>
                  <th className="py-2.5 px-3 text-left font-semibold">Vencimento</th>
                  <th className="py-2.5 px-3 text-left font-semibold">Situação</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100">
                {filteredStockProducts.map((p) => (
                  <tr key={p.id} className="hover:bg-slate-50">
                    <td className="py-2 px-3 font-mono">{p.entryCode || '-'}</td>
                    <td className="py-2 px-3 font-mono">{p.exitCode || '-'}</td>
                    <td className="py-2 px-3 font-medium text-slate-900">{p.name}</td>
                    <td className="py-2 px-3 text-right font-mono tabular-nums">{formatQty(p.totalEntries)}</td>
                    <td className="py-2 px-3 text-right font-mono tabular-nums">{formatQty(p.totalExits)}</td>
                    <td className="py-2 px-3 text-right font-mono font-semibold tabular-nums whitespace-nowrap">
                      {formatBoxesAndUnits(
                        p.currentBalanceUnits ?? unitsFromBoxes(p.currentBalance, p.qtyPerBox),
                        p.qtyPerBox,
                        p.stockUnit,
                        p.entryUnit
                      )}
                    </td>
                    <td className="py-2 px-3 text-right font-mono tabular-nums text-indigo-700 whitespace-nowrap">
                      {formatBoxesAndUnits(
                        p.resaleBalanceUnits ?? unitsFromBoxes(p.resaleBalance ?? 0, p.qtyPerBox),
                        p.qtyPerBox,
                        p.stockUnit,
                        p.entryUnit
                      )}
                    </td>
                    <td className="py-2 px-3 text-right font-mono tabular-nums text-amber-700 whitespace-nowrap">
                      {formatBoxesAndUnits(
                        p.improperBalanceUnits ?? unitsFromBoxes(p.improperBalance ?? 0, p.qtyPerBox),
                        p.qtyPerBox,
                        p.stockUnit,
                        p.entryUnit
                      )}
                    </td>
                    <td className="py-2 px-3 text-right font-mono tabular-nums">{formatQty(p.minStock)}</td>
                    <td
                      className="py-2 px-3 font-mono tabular-nums text-slate-700 whitespace-nowrap"
                      title={formatExpiryLabel(p.expiryDates, p.nearestExpiryDate)}
                    >
                      {p.expiryDates && p.expiryDates.length > 1
                        ? `${formatDateBR(p.expiryDates[0])} (+${p.expiryDates.length - 1})`
                        : formatExpiryLabel(p.expiryDates, p.nearestExpiryDate)}
                    </td>
                    <td className="py-2 px-3">{p.situation}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          ) : tab === 'positions' ? (
            <table className="w-full text-xs">
              <thead className="bg-slate-50 border-b border-slate-200 text-slate-600">
                <tr>
                  <th className="py-2.5 px-3 text-left font-semibold">Nº Palete</th>
                  <th className="py-2.5 px-3 text-right font-semibold">Produtos</th>
                  <th className="py-2.5 px-3 text-right font-semibold">Lotes</th>
                  <th className="py-2.5 px-3 text-left font-semibold">Itens Armazenados (por lote)</th>
                  <th className="py-2.5 px-3 text-right font-semibold">Normal (CX)</th>
                  <th className="py-2.5 px-3 text-right font-semibold">Estoque GDA (CX)</th>
                  <th className="py-2.5 px-3 text-right font-semibold">Impróprios (CX)</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100">
                {filteredPallets.length === 0 ? (
                  <tr>
                    <td colSpan={7} className="py-10 text-center text-slate-400">
                      Nenhum palete com saldo disponível encontrado para o filtro selecionado.
                    </td>
                  </tr>
                ) : (
                  filteredPallets.map((p) => (
                    <tr key={p.palletNumber} className="hover:bg-slate-50">
                      <td className="py-2 px-3 font-mono font-semibold whitespace-nowrap">{formatPalletLabel(p.palletNumber)}</td>
                      <td className="py-2 px-3 text-right font-mono tabular-nums">{p.productCount}</td>
                      <td className="py-2 px-3 text-right font-mono tabular-nums">{p.lotCount}</td>
                      <td className="py-2 px-3">
                        {p.items
                          .map(
                            (it) =>
                              `${it.productName}${
                                it.stockPool === 'improper'
                                  ? ' [Impróprios]'
                                  : it.stockPool === 'resale'
                                  ? ' [Estoque GDA]'
                                  : ''
                              }${it.lotNumber ? ` · L:${it.lotNumber}` : ''}${it.expiryDate ? ` · Val:${formatDateBR(it.expiryDate)}` : ''} (${formatBoxesAndUnits(
                                it.remainingQtyUnits,
                                it.qtyPerBox,
                                it.stockUnit || 'CX',
                                it.entryUnit || 'UN',
                                false
                              )})`
                          )
                          .join(' | ') || '-'}
                      </td>
                      <td className="py-2 px-3 text-right font-mono tabular-nums">{formatQty(p.normalBoxes)}</td>
                      <td className="py-2 px-3 text-right font-mono tabular-nums text-indigo-700">{formatQty(p.resaleBoxes)}</td>
                      <td className="py-2 px-3 text-right font-mono tabular-nums text-amber-700">{formatQty(p.improperBoxes)}</td>
                    </tr>
                  ))
                )}
              </tbody>
            </table>
          ) : (
            <table className="w-full text-xs">
              <thead className="bg-slate-50 border-b border-slate-200 text-slate-600">
                <tr>
                  <th className="py-2.5 px-3 text-left font-semibold">Data</th>
                  <th className="py-2.5 px-3 text-left font-semibold">Operação</th>
                  <th className="py-2.5 px-3 text-left font-semibold">Estoque</th>
                  <th className="py-2.5 px-3 text-left font-semibold">Código</th>
                  <th className="py-2.5 px-3 text-left font-semibold">EAN</th>
                  <th className="py-2.5 px-3 text-left font-semibold">Produto</th>
                  <th className="py-2.5 px-3 text-right font-semibold">Qtd. Orig.</th>
                  <th className="py-2.5 px-3 text-right font-semibold">Fator</th>
                  <th className="py-2.5 px-3 text-right font-semibold">Saldo / Conv.</th>
                  <th className="py-2.5 px-3 text-left font-semibold">Vencimento</th>
                  <th className="py-2.5 px-3 text-left font-semibold">Tipo</th>
                  <th className="py-2.5 px-3 text-left font-semibold">Nº Palete</th>
                  <th className="py-2.5 px-3 text-left font-semibold">NF</th>
                  <th className="py-2.5 px-3 text-left font-semibold">Usuário</th>
                  <th className="py-2.5 px-3 text-left font-semibold">Situação</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100">
                {activeMovementsRows.length === 0 ? (
                  <tr>
                    <td colSpan={15} className="py-10 text-center text-slate-400">
                      Nenhuma movimentação encontrada para os filtros selecionados.
                    </td>
                  </tr>
                ) : (
                  activeMovementsRows.map((m) => (
                    <tr key={`${m.direction}_${m.id}`} className={m.status === 'Estornada' ? 'opacity-50 line-through' : 'hover:bg-slate-50'}>
                      <td className="py-2 px-3 font-mono tabular-nums whitespace-nowrap">{formatDateBR(m.date)}</td>
                      <td className="py-2 px-3 font-medium">{m.direction}</td>
                      <td className="py-2 px-3 font-medium">
                        <span
                          className={
                            m.stockPool === 'improper'
                              ? 'text-amber-700'
                              : m.stockPool === 'resale'
                              ? 'text-indigo-700'
                              : 'text-slate-700'
                          }
                        >
                          {m.poolLabel}
                        </span>
                      </td>
                      <td className="py-2 px-3 font-mono">{m.code || '-'}</td>
                      <td className="py-2 px-3 font-mono text-slate-500">{m.ean || '-'}</td>
                      <td className="py-2 px-3 font-medium text-slate-900">{m.productName}</td>
                      <td className="py-2 px-3 text-right font-mono tabular-nums whitespace-nowrap">
                        {formatQty(m.originalQty)} {m.unitUsed}
                      </td>
                      <td className="py-2 px-3 text-right font-mono tabular-nums">{formatQty(m.conversionFactor)}</td>
                      <td className="py-2 px-3 text-right font-mono font-semibold tabular-nums whitespace-nowrap">
                        {formatBoxesAndUnits(m.convertedUnits, m.qtyPerBox, m.stockUnit, m.entryUnit)}
                      </td>
                      <td className="py-2 px-3 font-mono tabular-nums whitespace-nowrap">{formatDateBR(m.expiryDate)}</td>
                      <td className="py-2 px-3">{m.type}</td>
                      <td className="py-2 px-3 font-mono">{formatPalletLabel(m.positionCode)}</td>
                      <td className="py-2 px-3 font-mono">{m.invoiceNumber || '-'}</td>
                      <td className="py-2 px-3 text-slate-700 whitespace-nowrap">{m.userName}</td>
                      <td className="py-2 px-3">{m.status}</td>
                    </tr>
                  ))
                )}
              </tbody>
            </table>
          )}
        </div>
      </div>
      )}
      {!['loads','blind_reception','returns'].includes(tab)&&<ReportValuesPanel products={products} scope={valueScope}/>}
    </div>
  );
}
