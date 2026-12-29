import {formatMoney,formatPrice} from '../../shared/productValues.ts';
import React, { useState, useEffect, useCallback, useMemo } from 'react';
import {
  Search,
  Printer,
  FileDown,
  FileText,
  RefreshCw,
  AlertCircle,
  ClipboardList,
  CheckCircle2,
} from 'lucide-react';
import jsPDF from 'jspdf';
import autoTable from 'jspdf-autotable';
import { apiFetch, ApiError } from '../utils/api';
import { useAuth } from '../context/AuthContext';
import { formatDateBR, formatQty } from '../utils/formatters';

interface BlindReceptionInvoiceOption {
  refId: string;
  source: 'conference' | 'xml_import' | 'entries';
  invoiceNumber: string;
  supplierName: string;
  issueDate: string;
  status: string;
  itemsCount: number;
  createdAt: string;
}

interface BlindReceptionLotDetail {
  lotLabel: string;
  lotNumber: string;
  qty: number;
  unitUsed: string;
  expiryDate: string;
  positionCode?: string;
}

interface BlindReceptionItemRow {
  catalogUnitPrice?:number|null;catalogBoxPrice?:number|null;quantityValue?:number|null;currentStockValue?:number|null;
  itemIndex: number;
  entryCode: string;
  ean: string;
  productName: string;
  entryUnit: string;
  invoiceQty: number;
  conferredQty: number;
  expiryDate: string;
  lotNumber: string;
  hasMultipleValidities?: boolean;
  lots?: BlindReceptionLotDetail[];
  divergent?: boolean;
}

interface BlindReceptionPendingProduct {
  itemIndex: number;
  entryCode: string;
  ean: string;
  productName: string;
  entryUnit: string;
  invoiceQty: number;
  expectedQty?: number;
  unit?: string;
  reason: string;
}

interface BlindReceptionReportPayload {
  refId: string;
  source: 'conference' | 'xml_import' | 'entries';
  invoiceNumber: string;
  series: string;
  accessKey: string;
  issueDate: string;
  supplierName: string;
  supplierDoc: string;
  stockPoolLabel: string;
  status: string;
  itemsCount: number;
  items: BlindReceptionItemRow[];
}

function valueText(item:BlindReceptionItemRow){return `VALOR/UN: ${formatPrice(item.catalogUnitPrice)} · VALOR/CX: ${formatMoney(item.catalogBoxPrice)} · TOTAL QTD: ${formatMoney(item.quantityValue)} · ESTOQUE ATUAL: ${formatMoney(item.currentStockValue)}`;}

function formatLotsAndValiditiesText(item: BlindReceptionItemRow): string {
  const lots = item.lots ?? [];
  if (lots.length > 1) {
    return lots
      .map((l, idx) => {
        const label = l.lotNumber ? `${l.lotLabel} (${l.lotNumber})` : l.lotLabel || `Lote ${idx + 1}`;
        const exp = l.expiryDate ? formatDateBR(l.expiryDate) : 'Sem validade';
        return `${label}: ${formatQty(l.qty)} ${l.unitUsed || item.entryUnit} · Val: ${exp}`;
      })
      .join('\n');
  }
  const singleLot = lots[0];
  const expRaw = singleLot?.expiryDate || item.expiryDate || '';
  const lotRaw = singleLot?.lotNumber || item.lotNumber || '';
  const expFormatted = expRaw ? (/^\d{4}-\d{2}-\d{2}$/.test(expRaw) ? formatDateBR(expRaw) : expRaw) : 'Não informada';
  return lotRaw ? `Lote: ${lotRaw} · Val: ${expFormatted}` : `Val: ${expFormatted}`;
}

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function formatSourceLabel(source: BlindReceptionReportPayload['source']): string {
  if (source === 'conference') return 'Entrada com Conferência';
  if (source === 'xml_import') return 'XML de Entrada';
  return 'Entrada Confirmada';
}

export function BlindReceptionReportPanel() {
  const { notify, dataRevision } = useAuth();

  const [invoiceQuery, setInvoiceQuery] = useState('');
  const [recentInvoices, setRecentInvoices] = useState<BlindReceptionInvoiceOption[]>([]);
  const [loadingList, setLoadingList] = useState(true);

  const [searching, setSearching] = useState(false);
  const [searchError, setSearchError] = useState('');
  const [blockedPayload, setBlockedPayload] = useState<{
    error?: string;
    message: string;
    invoiceNumber: string;
    supplierName: string;
    status: string;
    conferenceStatus?: string;
    pendingProducts: BlindReceptionPendingProduct[];
  } | null>(null);
  const [matchedReports, setMatchedReports] = useState<BlindReceptionReportPayload[]>([]);
  const [selectedRefId, setSelectedRefId] = useState<string | null>(null);

  const loadRecentInvoices = useCallback(async () => {
    setLoadingList(true);
    try {
      const res = await apiFetch<{ invoices: BlindReceptionInvoiceOption[] }>(
        '/api/reports/blind-reception/invoices'
      );
      setRecentInvoices(res.invoices ?? []);
    } catch (err) {
      notify(
        'error',
        err instanceof Error ? err.message : 'Erro ao listar notas fiscais de entrada.'
      );
    } finally {
      setLoadingList(false);
    }
  }, [notify]);

  useEffect(() => {
    loadRecentInvoices();
  }, [loadRecentInvoices, dataRevision]);

  const activeReport = useMemo(() => {
    if (matchedReports.length === 0) return null;
    if (selectedRefId) {
      return matchedReports.find((r) => r.refId === selectedRefId) ?? matchedReports[0];
    }
    return matchedReports[0];
  }, [matchedReports, selectedRefId]);

  const filteredRecent = useMemo(() => {
    const q = invoiceQuery.trim().toLowerCase();
    if (!q) return recentInvoices.slice(0, 12);
    return recentInvoices
      .filter(
        (inv) =>
          inv.invoiceNumber.toLowerCase().includes(q) ||
          inv.supplierName.toLowerCase().includes(q)
      )
      .slice(0, 12);
  }, [recentInvoices, invoiceQuery]);

  const fetchReport = async (params: { invoiceNumber?: string; refId?: string }) => {
    const nf = (params.invoiceNumber ?? '').trim();
    const ref = (params.refId ?? '').trim();
    if (!nf && !ref) {
      setSearchError('Informe o número da Nota Fiscal de Entrada.');
      return;
    }

    setSearching(true);
    setSearchError('');
    setBlockedPayload(null);
    try {
      const qs = new URLSearchParams();
      if (nf) qs.set('invoiceNumber', nf);
      if (ref) qs.set('refId', ref);

      const res = await apiFetch<{ reports: BlindReceptionReportPayload[] }>(
        `/api/reports/blind-reception?${qs.toString()}`
      );
      const list = res.reports ?? [];
      setMatchedReports(list);
      setSelectedRefId(list[0]?.refId ?? null);
      if (list[0]?.invoiceNumber) {
        setInvoiceQuery(list[0].invoiceNumber);
      }
      if (list.length > 1) {
        notify(
          'warning',
          `Foram encontradas ${list.length} notas fiscais com o número ${nf}. Selecione a nota desejada abaixo.`
        );
      }
    } catch (err) {
      setMatchedReports([]);
      setSelectedRefId(null);
      if (err instanceof ApiError && Array.isArray(err.data?.pendingProducts)) {
        setBlockedPayload({
          message:
            err.message ||
            'Não é possível gerar a Listagem Cega. Existem produtos pendentes de conferência.',
          invoiceNumber: String(err.data?.invoiceNumber ?? nf),
          supplierName: String(err.data?.supplierName ?? ''),
          status: String(err.data?.status ?? ''),
          pendingProducts: err.data.pendingProducts as BlindReceptionPendingProduct[],
        });
      } else {
        const msg =
          err instanceof Error ? err.message : 'Nota Fiscal de Entrada não encontrada.';
        setSearchError(msg);
      }
    } finally {
      setSearching(false);
    }
  };

  const handleSearchSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    void fetchReport({ invoiceNumber: invoiceQuery });
  };

  const handleSavePdf = () => {
    if (!activeReport) return;

    const doc = new jsPDF({ orientation: 'portrait', unit: 'mm', format: 'a4' });
    const pageWidth = doc.internal.pageSize.getWidth();
    const pageHeight = doc.internal.pageSize.getHeight();
    const marginX = 12;
    const contentWidth = pageWidth - marginX * 2;
    const supplierDisplay = activeReport.supplierName || 'Não informado no XML';

    // Top Header Banner
    doc.setDrawColor(15, 23, 42);
    doc.setFillColor(248, 250, 252);
    doc.roundedRect(marginX, 11, contentWidth, 27, 1.5, 1.5, 'FD');

    doc.setFont('helvetica', 'bold');
    doc.setFontSize(13.5);
    doc.setTextColor(15, 23, 42);
    doc.text('LISTAGEM CEGA PARA RECEPÇÃO DE MERCADORIAS', pageWidth / 2, 18.5, {
      align: 'center',
    });

    doc.setDrawColor(203, 213, 225);
    doc.setLineWidth(0.3);
    doc.line(marginX + 4, 21.5, pageWidth - marginX - 4, 21.5);

    doc.setFont('helvetica', 'bold');
    doc.setFontSize(10);
    doc.setTextColor(15, 23, 42);
    const supplierLine = `Fornecedor: ${supplierDisplay}`;
    const wrappedSupplier = doc.splitTextToSize(supplierLine, contentWidth - 8);
    doc.text(wrappedSupplier[0] || supplierLine, marginX + 4, 27);

    doc.setFont('helvetica', 'normal');
    doc.setFontSize(8.5);
    doc.setTextColor(71, 85, 105);
    const metaLine = [
      `Nota Fiscal: ${activeReport.invoiceNumber}`,
      activeReport.series ? `Série: ${activeReport.series}` : null,
      activeReport.issueDate ? `Emissão: ${formatDateBR(activeReport.issueDate)}` : null,
      `Itens: ${activeReport.items.length}`,
    ]
      .filter(Boolean)
      .join('   |   ');
    doc.text(metaLine, marginX + 4, 33.5);

    const head = [
      [
        'Código do Produto',
        'Código de Barras',
        'Descrição do Produto',
        'Unid.',
        'Qtd. Recebida (NF)',
        'Qtd. Conferida',
        'Lote(s) / Data de Vencimento',
      ],
    ];

    const body = activeReport.items.map((item) => [
      item.entryCode || '-',
      item.ean || '-',
      (item.productName || '-')+'\n'+valueText(item),
      item.entryUnit || '-',
      formatQty(item.invoiceQty),
      formatQty(item.conferredQty ?? item.invoiceQty),
      formatLotsAndValiditiesText(item),
    ]);

    autoTable(doc, {
      startY: 43,
      head,
      body,
      theme: 'grid',
      showHead: 'everyPage',
      rowPageBreak: 'avoid',
      margin: { left: marginX, right: marginX, top: 14, bottom: 16 },
      styles: {
        font: 'helvetica',
        fontSize: 8,
        cellPadding: { top: 2.5, right: 2, bottom: 2.5, left: 2 },
        minCellHeight: 8.5,
        valign: 'middle',
        textColor: [15, 23, 42],
        lineColor: [100, 116, 139],
        lineWidth: 0.25,
      },
      headStyles: {
        fillColor: [15, 23, 42],
        textColor: [255, 255, 255],
        fontStyle: 'bold',
        fontSize: 8,
        halign: 'center',
        valign: 'middle',
        minCellHeight: 9,
      },
      alternateRowStyles: {
        fillColor: [248, 250, 252],
      },
      columnStyles: {
        0: { cellWidth: 21, halign: 'left', fontStyle: 'bold' },
        1: { cellWidth: 27, halign: 'center' },
        2: { cellWidth: 'auto', halign: 'left' },
        3: { cellWidth: 13, halign: 'center' },
        4: { cellWidth: 22, halign: 'right', fontStyle: 'bold' },
        5: { cellWidth: 22, halign: 'right', fontStyle: 'bold' },
        6: { cellWidth: 42, halign: 'left' },
      },
    });

    const finalY =
      (doc as unknown as { lastAutoTable?: { finalY?: number } }).lastAutoTable?.finalY ?? 55;

    let sigTopY = finalY + 18;
    if (sigTopY + 18 > pageHeight - 14) {
      doc.addPage();
      sigTopY = 32;
    }

    const lineWidth = 86;
    const lineStartX = (pageWidth - lineWidth) / 2;
    doc.setDrawColor(15, 23, 42);
    doc.setLineWidth(0.45);
    doc.line(lineStartX, sigTopY + 10, lineStartX + lineWidth, sigTopY + 10);

    doc.setFont('helvetica', 'bold');
    doc.setFontSize(9.5);
    doc.setTextColor(15, 23, 42);
    doc.text('VISTO DO CONFERENTE', pageWidth / 2, sigTopY + 15.5, { align: 'center' });

    // Page footer numbering on every page
    const totalPages = doc.getNumberOfPages();
    const generatedAt = new Date().toLocaleString('pt-BR');
    for (let p = 1; p <= totalPages; p += 1) {
      doc.setPage(p);
      doc.setFont('helvetica', 'normal');
      doc.setFontSize(7.5);
      doc.setTextColor(100, 116, 139);
      doc.text(
        `GDA Estoque · NF ${activeReport.invoiceNumber} · Gerado em ${generatedAt}`,
        marginX,
        pageHeight - 8
      );
      doc.text(`Página ${p} de ${totalPages}`, pageWidth - marginX, pageHeight - 8, {
        align: 'right',
      });
    }

    const safeNf = activeReport.invoiceNumber.replace(/[^a-zA-Z0-9_-]/g, '_') || 'NF';
    doc.save(`listagem_cega_nf_${safeNf}.pdf`);
    notify('success', `PDF da Listagem Cega (NF ${activeReport.invoiceNumber}) gerado com sucesso.`);
  };

  const handlePrint = () => {
    if (!activeReport) return;

    const supplierDisplay = activeReport.supplierName || 'Não informado no XML';
    const generatedAt = new Date().toLocaleString('pt-BR');

    const rowsHtml = activeReport.items
      .map((item) => {
        const lotsHtml = escapeHtml(formatLotsAndValiditiesText(item)).replace(/\n/g, '<br/>');
        return `
          <tr>
            <td class="mono bold">${escapeHtml(item.entryCode || '-')}</td>
            <td class="mono center">${escapeHtml(item.ean || '-')}</td>
            <td class="desc">${escapeHtml(item.productName || '-')}<br><small>${escapeHtml(valueText(item))}</small></td>
            <td class="mono center">${escapeHtml(item.entryUnit || '-')}</td>
            <td class="mono right bold">${escapeHtml(formatQty(item.invoiceQty))}</td>
            <td class="mono right bold">${escapeHtml(formatQty(item.conferredQty ?? item.invoiceQty))}</td>
            <td class="mono">${lotsHtml}</td>
          </tr>`;
      })
      .join('');

    const html = `<!DOCTYPE html>
<html lang="pt-BR">
<head>
  <meta charset="utf-8" />
  <title>LISTAGEM CEGA PARA RECEPÇÃO DE MERCADORIAS - NF ${escapeHtml(activeReport.invoiceNumber)}</title>
  <style>
    @page {
      size: A4 portrait;
      margin: 12mm;
    }
    * {
      box-sizing: border-box;
    }
    body {
      margin: 0;
      padding: 0;
      font-family: Arial, Helvetica, sans-serif;
      color: #0f172a;
      background: #ffffff;
      -webkit-print-color-adjust: exact;
      print-color-adjust: exact;
    }
    .header-box {
      border: 1.5px solid #0f172a;
      border-radius: 4px;
      padding: 12px 14px;
      background: #f8fafc;
      margin-bottom: 14px;
    }
    .report-title {
      margin: 0 0 8px 0;
      text-align: center;
      font-size: 16px;
      font-weight: 700;
      letter-spacing: 0.4px;
      text-transform: uppercase;
      padding-bottom: 8px;
      border-bottom: 1px solid #cbd5e1;
    }
    .supplier-line {
      margin: 0 0 5px 0;
      font-size: 13px;
      font-weight: 700;
      color: #0f172a;
    }
    .meta-line {
      margin: 0;
      font-size: 11px;
      color: #475569;
    }
    table {
      width: 100%;
      border-collapse: collapse;
      font-size: 11px;
    }
    thead {
      display: table-header-group;
    }
    tr {
      page-break-inside: avoid;
      break-inside: avoid;
    }
    th {
      background: #0f172a;
      color: #ffffff;
      font-weight: 700;
      text-align: center;
      padding: 7px 6px;
      border: 1px solid #334155;
      font-size: 10.5px;
    }
    td {
      padding: 7px 6px;
      border: 1px solid #64748b;
      vertical-align: middle;
    }
    tbody tr:nth-child(even) td {
      background: #f8fafc;
    }
    tbody tr td.blank-cell {
      background: #ffffff !important;
      min-width: 98px;
      height: 28px;
    }
    .mono {
      font-family: "Courier New", Courier, monospace;
    }
    .bold {
      font-weight: 700;
    }
    .center {
      text-align: center;
    }
    .right {
      text-align: right;
    }
    .desc {
      word-break: break-word;
    }
    .signature-block {
      margin-top: 52px;
      page-break-inside: avoid;
      break-inside: avoid;
      text-align: center;
    }
    .signature-line {
      width: 300px;
      margin: 0 auto 8px auto;
      border-top: 1.5px solid #0f172a;
    }
    .signature-label {
      font-size: 12px;
      font-weight: 700;
      letter-spacing: 0.6px;
      text-transform: uppercase;
    }
    .print-footer {
      margin-top: 24px;
      font-size: 9.5px;
      color: #64748b;
      display: flex;
      justify-content: space-between;
    }
  </style>
</head>
<body>
  <div class="header-box">
    <h1 class="report-title">LISTAGEM CEGA PARA RECEPÇÃO DE MERCADORIAS</h1>
    <p class="supplier-line">Fornecedor: ${escapeHtml(supplierDisplay)}</p>
    <p class="meta-line">
      Nota Fiscal: <strong>${escapeHtml(activeReport.invoiceNumber)}</strong>
      ${activeReport.series ? ` &nbsp;|&nbsp; Série: <strong>${escapeHtml(activeReport.series)}</strong>` : ''}
      ${activeReport.issueDate ? ` &nbsp;|&nbsp; Emissão: <strong>${escapeHtml(formatDateBR(activeReport.issueDate))}</strong>` : ''}
      &nbsp;|&nbsp; Total de Itens: <strong>${activeReport.items.length}</strong>
    </p>
  </div>

  <table>
    <thead>
      <tr>
        <th style="width: 11%;">Código do Produto</th>
        <th style="width: 14%;">Código de Barras</th>
        <th>Descrição do Produto</th>
        <th style="width: 7%;">Unid.</th>
        <th style="width: 12%;">Qtd. Recebida (NF)</th>
        <th style="width: 12%;">Qtd. Conferida</th>
        <th style="width: 22%;">Lote(s) / Data de Vencimento</th>
      </tr>
    </thead>
    <tbody>
      ${rowsHtml}
    </tbody>
  </table>

  <div class="signature-block">
    <div class="signature-line"></div>
    <div class="signature-label">VISTO DO CONFERENTE</div>
  </div>

  <div class="print-footer">
    <span>GDA Estoque — Conferência de Recebimento</span>
    <span>Emitido em ${escapeHtml(generatedAt)}</span>
  </div>
</body>
</html>`;

    const iframe = document.createElement('iframe');
    iframe.setAttribute('aria-hidden', 'true');
    iframe.style.position = 'fixed';
    iframe.style.right = '0';
    iframe.style.bottom = '0';
    iframe.style.width = '0';
    iframe.style.height = '0';
    iframe.style.border = '0';
    document.body.appendChild(iframe);

    const frameDoc = iframe.contentDocument || iframe.contentWindow?.document;
    if (!frameDoc || !iframe.contentWindow) {
      document.body.removeChild(iframe);
      notify('error', 'Não foi possível preparar a janela de impressão. Utilize o botão SALVAR PDF.');
      return;
    }

    frameDoc.open();
    frameDoc.write(html);
    frameDoc.close();

    const cleanup = () => {
      setTimeout(() => {
        if (iframe.parentNode) {
          iframe.parentNode.removeChild(iframe);
        }
      }, 1500);
    };

    setTimeout(() => {
      try {
        iframe.contentWindow?.focus();
        iframe.contentWindow?.print();
      } catch {
        notify('warning', 'A impressão direta foi bloqueada pelo navegador. Utilize SALVAR PDF.');
      } finally {
        cleanup();
      }
    }, 250);
  };

  return (
    <div className="space-y-4">
      {/* Search & Invoice Selector Card */}
      <div className="bg-white border border-slate-200 rounded-lg p-4 space-y-4">
        <div className="flex flex-col md:flex-row md:items-center justify-between gap-3">
          <div>
            <h2 className="font-display text-sm font-bold text-slate-900 flex items-center gap-2">
              <ClipboardList className="w-4 h-4 text-blue-700" />
              <span>LISTAGEM CEGA PARA RECEPÇÃO DE MERCADORIAS</span>
            </h2>
            <p className="text-xs text-slate-500 mt-0.5">
              Informe o número da Nota Fiscal de Entrada para gerar a Listagem Cega com Quantidade Recebida (NF), Quantidade Conferida, Data de Vencimento e Lotes.
            </p>
          </div>

          {activeReport && (
            <div className="flex flex-wrap items-center gap-2 shrink-0">
              <button
                type="button"
                onClick={handlePrint}
                className="px-4 py-2 text-xs font-semibold text-white bg-slate-900 hover:bg-slate-800 rounded-md inline-flex items-center gap-1.5"
              >
                <Printer className="w-4 h-4" />
                <span>IMPRIMIR</span>
              </button>
              <button
                type="button"
                onClick={handleSavePdf}
                className="px-4 py-2 text-xs font-semibold text-white bg-blue-700 hover:bg-blue-800 rounded-md inline-flex items-center gap-1.5"
              >
                <FileDown className="w-4 h-4" />
                <span>SALVAR PDF</span>
              </button>
            </div>
          )}
        </div>

        {/* Search Input Form */}
        <form onSubmit={handleSearchSubmit} className="flex flex-col sm:flex-row gap-2">
          <div className="relative flex-1 max-w-md">
            <Search className="w-4 h-4 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2" />
            <input
              value={invoiceQuery}
              onChange={(e) => {
                setInvoiceQuery(e.target.value);
                if (searchError) setSearchError('');
              }}
              placeholder="Digite o número da Nota Fiscal de Entrada (ex: 12345)..."
              className="w-full pl-9 pr-3 py-2 text-xs font-mono border border-slate-300 rounded-md bg-white focus:outline-none focus:ring-2 focus:ring-blue-600"
            />
          </div>
          <button
            type="submit"
            disabled={searching}
            className="px-4 py-2 text-xs font-semibold text-white bg-blue-700 hover:bg-blue-800 rounded-md inline-flex items-center justify-center gap-1.5 disabled:opacity-60"
          >
            <FileText className="w-4 h-4" />
            <span>{searching ? 'Localizando...' : 'Localizar Nota Fiscal'}</span>
          </button>
          <button
            type="button"
            onClick={() => void loadRecentInvoices()}
            disabled={loadingList}
            className="px-3 py-2 text-xs font-medium text-slate-700 bg-white border border-slate-300 hover:bg-slate-50 rounded-md inline-flex items-center justify-center gap-1.5"
            title="Atualizar lista de notas fiscais de entrada"
          >
            <RefreshCw className={`w-3.5 h-3.5 ${loadingList ? 'animate-spin' : ''}`} />
            <span>Atualizar NFs</span>
          </button>
        </form>

        {/* Quick Recent Entry Invoices Selector */}
        {recentInvoices.length > 0 && (
          <div className="space-y-1.5 pt-2 border-t border-slate-100">
            <div className="text-[11px] font-medium text-slate-500">
              Notas Fiscais de Entrada recentes (clique para abrir imediatamente):
            </div>
            <div className="flex flex-wrap gap-1.5">
              {filteredRecent.map((inv) => {
                const isSelected = activeReport?.refId === inv.refId;
                return (
                  <button
                    key={inv.refId}
                    type="button"
                    onClick={() =>
                      void fetchReport({ invoiceNumber: inv.invoiceNumber, refId: inv.refId })
                    }
                    className={`px-2.5 py-1.5 text-[11px] rounded border text-left transition-colors ${
                      isSelected
                        ? 'bg-blue-50 border-blue-600 text-blue-950 font-semibold'
                        : 'bg-slate-50 border-slate-200 text-slate-700 hover:bg-slate-100 hover:border-slate-300'
                    }`}
                  >
                    <span className="font-mono font-semibold">NF {inv.invoiceNumber}</span>
                    {inv.supplierName && (
                      <span className="text-slate-500">
                        {' '}
                        · {inv.supplierName.length > 26 ? `${inv.supplierName.slice(0, 26)}…` : inv.supplierName}
                      </span>
                    )}
                    <span className="text-slate-400 font-mono"> ({inv.itemsCount})</span>
                  </button>
                );
              })}
            </div>
          </div>
        )}

        {/* Blocked Conference Rule Alert */}
        {blockedPayload && (
          <div className="p-4 rounded-lg bg-red-50 border-2 border-red-300 text-xs text-red-900 space-y-2.5">
            <div className="flex items-start gap-2.5">
              <AlertCircle className="w-5 h-5 text-red-600 shrink-0 mt-0.5" />
              <div className="space-y-1">
                <div className="font-bold text-sm text-red-900">
                  {blockedPayload.error ||
                    blockedPayload.message ||
                    'Não é possível gerar a Listagem Cega. Existem produtos pendentes de conferência.'}
                </div>
                <p className="text-red-800">
                  A Listagem Cega somente pode ser gerada após a conferência física de todos os produtos da entrada no leitor de código de barras (incluindo o registro de eventual divergência).
                </p>
                {(blockedPayload.conferenceStatus || blockedPayload.status) && (
                  <div className="text-[11px] font-semibold text-red-800">
                    Nota Fiscal: <span className="font-mono">{blockedPayload.invoiceNumber || '-'}</span> · Situação atual da conferência:{' '}
                    <span className="px-2 py-0.5 rounded bg-red-100 border border-red-300 font-mono">
                      {blockedPayload.conferenceStatus || blockedPayload.status}
                    </span>
                  </div>
                )}
              </div>
            </div>

            {blockedPayload.pendingProducts && blockedPayload.pendingProducts.length > 0 && (
              <div className="bg-white border border-red-200 rounded-md overflow-hidden">
                <div className="px-3 py-1.5 bg-red-100/80 border-b border-red-200 font-semibold text-[11px] text-red-950">
                  Produtos pendentes de conferência ({blockedPayload.pendingProducts.length}):
                </div>
                <div className="max-h-44 overflow-y-auto divide-y divide-red-100">
                  {blockedPayload.pendingProducts.map((p, i) => (
                    <div key={`${p.entryCode}_${i}`} className="px-3 py-1.5 flex items-center justify-between gap-2 text-[11px]">
                      <div>
                        <span className="font-mono font-bold text-slate-900">{p.entryCode || '-'}</span>
                        <span className="mx-1.5 text-slate-400">·</span>
                        <span className="font-medium text-slate-800">{p.productName}</span>
                        {p.ean && <span className="ml-2 font-mono text-slate-500">EAN: {p.ean}</span>}
                      </div>
                      <span className="font-mono text-red-700 font-semibold shrink-0">
                        Previsto NF: {formatQty(p.invoiceQty ?? p.expectedQty ?? 0)} {p.entryUnit || p.unit || 'UN'} (Não conferido)
                      </span>
                    </div>
                  ))}
                </div>
              </div>
            )}
          </div>
        )}

        {/* Generic Error state */}
        {searchError && !blockedPayload && (
          <div className="p-3 rounded-md bg-red-50 border border-red-200 text-xs text-red-800 flex items-center gap-2">
            <AlertCircle className="w-4 h-4 text-red-600 shrink-0" />
            <span>{searchError}</span>
          </div>
        )}

        {/* Disambiguation selector when multiple NFs share the exact same number */}
        {matchedReports.length > 1 && (
          <div className="p-3 rounded-md bg-amber-50 border border-amber-200 space-y-2">
            <div className="text-xs font-semibold text-amber-900">
              Foram encontradas {matchedReports.length} Notas Fiscais distintas com este número. Selecione exatamente uma nota (os itens nunca são misturados):
            </div>
            <div className="grid grid-cols-1 md:grid-cols-2 gap-2">
              {matchedReports.map((rep) => {
                const selected = activeReport?.refId === rep.refId;
                return (
                  <button
                    key={rep.refId}
                    type="button"
                    onClick={() => setSelectedRefId(rep.refId)}
                    className={`p-2.5 rounded border text-left text-xs transition-colors ${
                      selected
                        ? 'bg-white border-blue-600 ring-1 ring-blue-600'
                        : 'bg-white/70 border-amber-200 hover:bg-white'
                    }`}
                  >
                    <div className="flex items-center justify-between gap-2">
                      <span className="font-mono font-bold text-slate-900">
                        NF {rep.invoiceNumber}
                        {rep.series ? ` · Série ${rep.series}` : ''}
                      </span>
                      {selected && <CheckCircle2 className="w-4 h-4 text-blue-700 shrink-0" />}
                    </div>
                    <div className="text-slate-700 truncate mt-0.5">
                      Fornecedor: {rep.supplierName || 'Não informado no XML'}
                    </div>
                    <div className="text-[11px] text-slate-500 mt-0.5">
                      {formatSourceLabel(rep.source)} · Emissão: {formatDateBR(rep.issueDate)} ·{' '}
                      {rep.items.length} item(ns)
                    </div>
                  </button>
                );
              })}
            </div>
          </div>
        )}
      </div>

      {/* A4 Document Preview */}
      {activeReport ? (
        <div className="bg-slate-100 border border-slate-200 rounded-lg p-4 sm:p-6 overflow-x-auto">
          <div className="mx-auto bg-white border border-slate-300 shadow-sm rounded-sm p-6 sm:p-8 max-w-[960px] min-w-[740px]">
            {/* Report Header */}
            <div className="border-2 border-slate-900 rounded-sm bg-slate-50 px-5 py-4 mb-5">
              <h1 className="text-center font-display text-base sm:text-lg font-bold tracking-wide text-slate-950 uppercase pb-2.5 border-b border-slate-300">
                LISTAGEM CEGA PARA RECEPÇÃO DE MERCADORIAS
              </h1>
              <div className="mt-3 space-y-1">
                <p className="text-sm font-bold text-slate-900">
                  Fornecedor:{' '}
                  <span className="font-semibold">
                    {activeReport.supplierName || 'Não informado no XML'}
                  </span>
                </p>
                <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-xs text-slate-600">
                  <span>
                    Nota Fiscal:{' '}
                    <strong className="font-mono text-slate-900">{activeReport.invoiceNumber}</strong>
                  </span>
                  {activeReport.series && (
                    <span>
                      Série: <strong className="font-mono text-slate-900">{activeReport.series}</strong>
                    </span>
                  )}
                  {activeReport.issueDate && (
                    <span>
                      Emissão:{' '}
                      <strong className="font-mono text-slate-900">
                        {formatDateBR(activeReport.issueDate)}
                      </strong>
                    </span>
                  )}
                  <span>
                    Total de Itens:{' '}
                    <strong className="font-mono text-slate-900">{activeReport.items.length}</strong>
                  </span>
                  <span className="text-slate-500">
                    Origem: {formatSourceLabel(activeReport.source)} ({activeReport.status})
                  </span>
                </div>
              </div>
            </div>

            {/* 7-Column Table with Conferred Qty and Validity / Multi-Lot Breakdown */}
            <table className="w-full border-collapse text-xs">
              <thead>
                <tr className="bg-slate-900 text-white">
                  <th className="border border-slate-700 py-2.5 px-2.5 text-left font-semibold w-[11%]">
                    Código do Produto
                  </th>
                  <th className="border border-slate-700 py-2.5 px-2.5 text-center font-semibold w-[14%]">
                    Código de Barras
                  </th>
                  <th className="border border-slate-700 py-2.5 px-2.5 text-left font-semibold">
                    Descrição do Produto
                  </th>
                  <th className="border border-slate-700 py-2.5 px-2.5 text-center font-semibold w-[7%]">
                    Unid.
                  </th>
                  <th className="border border-slate-700 py-2.5 px-2.5 text-right font-semibold w-[12%]">
                    Qtd. Recebida (NF)
                  </th>
                  <th className="border border-slate-700 py-2.5 px-2.5 text-right font-semibold w-[12%]">
                    Qtd. Conferida
                  </th>
                  <th className="border border-slate-700 py-2.5 px-2.5 text-left font-semibold w-[22%]">
                    Lote(s) / Data de Vencimento
                  </th>
                </tr>
              </thead>
              <tbody>
                {activeReport.items.map((item, idx) => {
                  const hasConferred =
                    item.conferredQty !== null &&
                    item.conferredQty !== undefined &&
                    Number.isFinite(Number(item.conferredQty));
                  const lotsList = Array.isArray(item.lots) ? item.lots : [];
                  return (
                    <tr
                      key={`${activeReport.refId}_${item.itemIndex}_${idx}`}
                      className={idx % 2 === 1 ? 'bg-slate-50' : 'bg-white'}
                    >
                      <td className="border border-slate-500 py-2.5 px-2.5 font-mono font-semibold text-slate-900">
                        {item.entryCode || '-'}
                      </td>
                      <td className="border border-slate-500 py-2.5 px-2.5 font-mono text-center text-slate-800">
                        {item.ean || '-'}
                      </td>
                      <td className="border border-slate-500 py-2.5 px-2.5 font-medium text-slate-900">
                        {item.productName || '-'}<div className="text-xs mt-1">{valueText(item)}</div>
                      </td>
                      <td className="border border-slate-500 py-2.5 px-2.5 font-mono text-center text-slate-800">
                        {item.entryUnit || '-'}
                      </td>
                      <td className="border border-slate-500 py-2.5 px-2.5 font-mono font-bold text-right tabular-nums text-slate-900">
                        {formatQty(item.invoiceQty)}
                      </td>
                      <td className="border border-slate-500 py-2.5 px-2.5 font-mono font-bold text-right tabular-nums text-blue-950 bg-blue-50/40">
                        {hasConferred ? formatQty(Number(item.conferredQty)) : '-'}
                      </td>
                      <td className="border border-slate-500 py-2 px-2.5 font-mono text-[11px] text-slate-800">
                        {lotsList.length > 1 ? (
                          <div className="space-y-1">
                            {lotsList.map((lot, lIdx) => (
                              <div key={lIdx} className="leading-tight">
                                <span className="font-bold text-slate-900">
                                  Lote {lIdx + 1}
                                  {lot.lotNumber ? ` (${lot.lotNumber})` : ''}:
                                </span>{' '}
                                {formatQty(lot.qty)} {lot.unitUsed || item.entryUnit} · Venc:{' '}
                                <span className="font-semibold">
                                  {lot.expiryDate ? formatDateBR(lot.expiryDate) : 'Sem validade'}
                                </span>
                              </div>
                            ))}
                          </div>
                        ) : (
                          <span>{formatLotsAndValiditiesText(item)}</span>
                        )}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>

            {/* Signature Block */}
            <div className="mt-14 pt-6 flex flex-col items-center justify-center">
              <div className="w-72 border-t-2 border-slate-900 mb-2" />
              <span className="text-xs font-bold tracking-wider uppercase text-slate-900">
                VISTO DO CONFERENTE
              </span>
            </div>
          </div>
        </div>
      ) : (
        <div className="bg-white border border-slate-200 rounded-lg p-10 text-center space-y-2">
          <FileText className="w-8 h-8 text-slate-300 mx-auto" />
          <p className="text-sm font-medium text-slate-700">
            Informe o número de uma Nota Fiscal de Entrada para gerar a Listagem Cega
          </p>
          <p className="text-xs text-slate-500 max-w-md mx-auto">
            Você pode digitar o número da nota acima ou selecionar uma das notas recentes para visualizar, imprimir em A4 ou salvar em PDF.
          </p>
        </div>
      )}
    </div>
  );
}
