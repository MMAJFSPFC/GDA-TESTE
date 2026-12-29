import {ReturnFields} from './ReturnFields';
import {isReturnType,returnInfo,returnInput,type ReturnInput} from '../../shared/returns.ts';
import React, { useState, useRef, useMemo } from 'react';
import {
  Upload,
  FileCode2,
  AlertTriangle,
  CheckCircle2,
  ShieldAlert,
  Send,
  Search,
  X,
  ClipboardList,
  ClipboardPaste,
  FileSpreadsheet,
  Plus,
  Trash2,
  Link2,
  PackagePlus,
} from 'lucide-react';
import { apiFetch } from '../utils/api';
import { useAuth } from '../context/AuthContext';
import {
  calculateConvertedBoxes,
  formatBoxesAndUnits,
  formatDateBR,
  formatDateTimeBR,
  formatQty,
  normalizePositionCode,
  parseClipboardGrid,
  parseDateToISO,
  parseNumberBR,
  todayISO,
} from '../utils/formatters';
import { parseSpreadsheetFile } from '../utils/exportUtils';
import {
  buildProductLookupMaps,
  getStockPoolLabel,
  resolveMovementProduct,
} from '../utils/productIdentification';
import { QuickProductRegisterModal } from './QuickProductRegisterModal';
import type { CategoryItem, MovementTypeItem, StockPool, StockSummaryItem, UnitItem } from '../types/wms';

const MAX_XML_FILES_PER_BATCH = 50;

interface ParsedConferenceInvoice {
  fileName: string;
  xmlSha256: string;
  accessKey: string;
  invoiceNumber: string;
  series: string;
  issueDate: string;
  supplierName: string;
  supplierDoc: string;
  recipientName: string;
  recipientDoc: string;
  duplicateConfirmed: {
    invoiceNumber: string;
    confirmedAt: string;
    confirmedByName: string;
  } | null;
  duplicateConference: {
    id: string;
    status: string;
    createdAt: string;
    createdByName: string;
  } | null;
}

interface ParsedConferenceItemApi extends ReturnInput {
  rowKey: string;
  nItem: number;
  lotIndex: number;
  invoiceNumber?: string;
  accessKey?: string;
  issueDate?: string;
  supplierName?: string;
  series?: string;
  fileName?: string;
  xmlProductCode: string;
  xmlDescription: string;
  ean: string;
  xmlQty: number;
  xmlUnit: string;
  lotNumber: string;
  manufactureDate: string;
  expiryDate: string;
  hasLotInXml: boolean;
  lotSumDivergence: boolean;
  lotSumMessage: string;
  matchedProduct: {
    id: string;
    entryCode: string;
    ean: string;
    name: string;
    entryUnit: string;
    stockUnit: string;
    qtyPerBox: number;
    status: string;
  } | null;
  identifiedBy: 'ean' | 'code' | 'manual' | null;
  matchError: string;
  unitError: string;
  conversionFactor: number;
  convertedQty: number;
  convertedUnits: number;
}

interface EditableConferenceRow extends ReturnInput {
  rowKey: string;
  nItem: number;
  lotIndex: number;
  invoiceNumber: string;
  accessKey: string;
  issueDateStr: string; // DD/MM/AAAA or YYYY-MM-DD
  supplierName: string;
  series: string;
  fileName: string;
  xmlProductCode: string;
  xmlDescription: string;
  originalXmlDescription: string;
  descriptionEdited: boolean;
  ean: string;
  xmlQtyStr: string;
  xmlUnit: string;
  lotNumber: string;
  manufactureDate: string;
  expiryDateStr: string; // DD/MM/AAAA or YYYY-MM-DD
  positionCode: string;
  lotSumDivergence: boolean;
  lotSumMessage: string;
  initialMatchedProductId?: string;
  manualProductId?: string;
  sourceCodeEdited: boolean;
}

interface XmlParseErrorItem {
  fileName: string;
  error: string;
}

interface EntryConferenceImportPanelProps {
  mode?:'conference'|'direct';
  products: StockSummaryItem[];
  entryTypes: MovementTypeItem[];
  categories?: CategoryItem[];
  units?: UnitItem[];
  onProductRegistered?: (product: StockSummaryItem) => void;
  onCreated: () => void;
}

function makeEmptyExcelRow(index: number): EditableConferenceRow {
  const id = `excel_${Date.now()}_${index}_${Math.random().toString(36).slice(2, 7)}`;
  return {
    rowKey: id,
    nItem: index + 1,
    lotIndex: 0,
    invoiceNumber: '',
    accessKey: '',
    issueDateStr: formatDateBR(todayISO()),
    supplierName: 'Planilha Excel',
    series: '',
    fileName: 'colagem_excel',
    xmlProductCode: '',
    xmlDescription: '',
    originalXmlDescription: '',
    descriptionEdited: false,
    ean: '',
    xmlQtyStr: '',
    xmlUnit: '',
    lotNumber: '',
    manufactureDate: '',
    expiryDateStr: '',
    positionCode: '',
    lotSumDivergence: false,
    lotSumMessage: '',
    sourceCodeEdited: true,
  };
}

function fromApiItem(
  it: ParsedConferenceItemApi,
  inv: ParsedConferenceInvoice
): EditableConferenceRow {
  return {
    ...returnInput(it),
    rowKey: it.rowKey || `${inv.accessKey}_${it.nItem}_${it.lotIndex}_${Math.random().toString(36).slice(2, 6)}`,
    nItem: it.nItem,
    lotIndex: it.lotIndex,
    invoiceNumber: it.invoiceNumber || inv.invoiceNumber || '',
    accessKey: it.accessKey || inv.accessKey || '',
    issueDateStr: formatDateBR(it.issueDate || inv.issueDate || todayISO()),
    supplierName: it.supplierName || inv.supplierName || '',
    series: it.series || inv.series || '',
    fileName: it.fileName || inv.fileName || '',
    xmlProductCode: it.xmlProductCode || '',
    xmlDescription: it.xmlDescription || '',
    originalXmlDescription: it.xmlDescription || '',
    descriptionEdited: false,
    // Strictly keep blank when XML had no valid 13-digit EAN starting with 7
    ean: it.ean || '',
    xmlQtyStr: Number.isFinite(it.xmlQty) ? String(it.xmlQty) : '',
    xmlUnit: (it.xmlUnit || '').toUpperCase(),
    lotNumber: it.lotNumber || '',
    manufactureDate: it.manufactureDate || '',
    expiryDateStr: it.expiryDate ? formatDateBR(it.expiryDate) : '',
    positionCode: '',
    lotSumDivergence: Boolean(it.lotSumDivergence),
    lotSumMessage: it.lotSumMessage || '',
    initialMatchedProductId: it.matchedProduct?.id,
    sourceCodeEdited: false,
  };
}

export function EntryConferenceImportPanel({
  mode='conference',
  products,
  entryTypes,
  categories = [],
  units = [],
  onProductRegistered,
  onCreated,
}: EntryConferenceImportPanelProps) {
  const direct=mode==='direct';
  const requestCache=useRef<{signature:string;key:string}|null>(null);
  const { notify } = useAuth();
  const xmlInputRef = useRef<HTMLInputElement>(null);
  const excelInputRef = useRef<HTMLInputElement>(null);

  const [sourceMode, setSourceMode] = useState<'xml' | 'excel'>('xml');
  const [dragging, setDragging] = useState(false);
  const [parsing, setParsing] = useState(false);
  const [submitting, setSubmitting] = useState(false);

  const [invoices, setInvoices] = useState<ParsedConferenceInvoice[]>([]);
  const [parseErrors, setParseErrors] = useState<XmlParseErrorItem[]>([]);
  const [rows, setRows] = useState<EditableConferenceRow[]>([]);
  const [excelPasteText, setExcelPasteText] = useState('');

  // Mandatory destination stock pool (starts blank to force conscious selection)
  const [stockPool, setStockPool] = useState<StockPool | ''>('');
  const [entryType, setEntryType] = useState('');
  const [returnReference,setReturnReference]=useState('');
  const [defaultPositionCode, setDefaultPositionCode] = useState('');
  const [notes, setNotes] = useState('');

  // Manual product picker for any row
  const [pickerRowKey, setPickerRowKey] = useState<string | null>(null);
  const [pickerQuery, setPickerQuery] = useState('');

  // Inline quick product registration modal for unregistered XML items
  const [registerRowKey, setRegisterRowKey] = useState<string | null>(null);

  const productsById = useMemo(() => new Map(products.map((p) => [p.id, p])), [products]);
  const lookupMaps = useMemo(() => buildProductLookupMaps(products), [products]);

  const resetAll = () => {
    requestCache.current=null;
    setInvoices([]);
    setParseErrors([]);
    setRows([]);
    setExcelPasteText('');
    setStockPool('');
    setEntryType('');
    setDefaultPositionCode('');
    setNotes('');
  };

  const handleSwitchSourceMode = (nextMode: 'xml' | 'excel') => {
    if (nextMode === sourceMode) return;
    setSourceMode(nextMode);
    setInvoices([]);
    setParseErrors([]);
    setRows([]);
    setExcelPasteText('');
  };

  const handleSelectPool = (pool: StockPool | '') => {
    setStockPool(pool);
    if (!pool) {
      setEntryType('');
      return;
    }
    if (pool === 'improper') {
      const imp = entryTypes.find((t) => t.stockPool === 'improper');
      setEntryType(imp?.name || 'Impróprios');
    } else if (pool === 'resale') {
      const gda = entryTypes.find((t) => t.stockPool === 'resale');
      setEntryType(gda?.name || 'Estoque GDA');
    } else {
      const norm =
        entryTypes.find((t) => t.name.toLowerCase() === 'compra') ||
        entryTypes.find((t) => t.stockPool === 'normal');
      setEntryType(norm?.name || 'Compra');
    }
  };

  // ==================== MULTI-XML IMPORT ====================
  const handleXmlFiles = async (fileList: FileList | File[]) => {
    const filesArr = Array.from(fileList);
    if (filesArr.length === 0) return;

    if (invoices.length + filesArr.length > MAX_XML_FILES_PER_BATCH) {
      notify('error', `Limite máximo de ${MAX_XML_FILES_PER_BATCH} arquivos XML por importação.`);
      return;
    }

    const localErrors: XmlParseErrorItem[] = [];
    const validFiles: Array<{ fileName: string; content: string }> = [];

    for (const file of filesArr) {
      const isXml =
        file.name.toLowerCase().endsWith('.xml') ||
        file.type === 'text/xml' ||
        file.type === 'application/xml';
      if (!isXml) {
        localErrors.push({ fileName: file.name, error: 'Formato inválido (esperado arquivo .xml).' });
        continue;
      }
      if (file.size > 5 * 1024 * 1024) {
        localErrors.push({ fileName: file.name, error: 'Arquivo excede o limite de 5 MB.' });
        continue;
      }
      try {
        const content = await file.text();
        validFiles.push({ fileName: file.name, content });
      } catch {
        localErrors.push({ fileName: file.name, error: 'Não foi possível ler o arquivo selecionado.' });
      }
    }

    if (validFiles.length === 0) {
      setParseErrors(localErrors);
      notify('error', localErrors[0]?.error || 'Nenhum arquivo XML válido selecionado.');
      return;
    }

    setParsing(true);
    try {
      const res = await apiFetch<{
        invoices: Array<{
          invoice: ParsedConferenceInvoice;
          items: ParsedConferenceItemApi[];
        }>;
        parseErrors: XmlParseErrorItem[];
      }>('/api/entry-conferences/parse-xml', {
        method: 'POST',
        body: JSON.stringify({ files: validFiles }),
      });

      const allErrors = [...localErrors, ...(res.parseErrors ?? [])];
      const existingKeys = new Set(invoices.map((i) => i.accessKey));
      const newInvoices: ParsedConferenceInvoice[] = [];
      const newRows: EditableConferenceRow[] = [];

      for (const entry of res.invoices ?? []) {
        if (existingKeys.has(entry.invoice.accessKey)) {
          allErrors.push({
            fileName: entry.invoice.fileName,
            error: `NF ${entry.invoice.invoiceNumber} já está carregada nesta lista.`,
          });
          continue;
        }
        existingKeys.add(entry.invoice.accessKey);
        newInvoices.push(entry.invoice);
        for (const it of entry.items) {
          newRows.push(fromApiItem(it, entry.invoice));
        }
      }

      if (newInvoices.length > 0) {
        setInvoices((prev) => [...prev, ...newInvoices]);
        setRows((prev) => [...prev, ...newRows]);
      }
      setParseErrors(allErrors);

      const dupCount = newInvoices.filter((i) => i.duplicateConfirmed || i.duplicateConference).length;
      if (newInvoices.length > 0) {
        notify(
          dupCount > 0 || allErrors.length > 0 ? 'warning' : 'success',
          `${newInvoices.length} XML(s) carregado(s) com ${newRows.length} item(ns) editável(is).${
            allErrors.length > 0 ? ` ${allErrors.length} arquivo(s) com erro.` : ''
          }${dupCount > 0 ? ` ${dupCount} NF(s) já registrada(s).` : ''}`
        );
      } else if (allErrors.length > 0) {
        notify('error', `Falha ao ler ${allErrors.length} arquivo(s) XML.`);
      }
    } catch (err) {
      notify('error', err instanceof Error ? err.message : 'Erro ao interpretar arquivo(s) XML.');
    } finally {
      setParsing(false);
      if (xmlInputRef.current) xmlInputRef.current.value = '';
    }
  };

  const handleRemoveInvoice = (accessKey: string) => {
    setInvoices((prev) => prev.filter((inv) => inv.accessKey !== accessKey));
    setRows((prev) => prev.filter((r) => r.accessKey !== accessKey));
  };

  // ==================== EXCEL PASTE / SPREADSHEET IMPORT ====================
  const applyMatrixToExcelRows = (matrix: string[][], append = true) => {
    if (matrix.length === 0) return;
    const c0 = (matrix[0][0] || '').toLowerCase();
    const c1 = (matrix[0][1] || '').toLowerCase();
    const c2 = (matrix[0][2] || '').toLowerCase();
    const hasHeader =
      (c0.includes('data') || c1.includes('cód') || c1.includes('cod')) &&
      (c2.includes('descri') || c0.includes('data'));
    const dataRows = hasHeader ? matrix.slice(1) : matrix;
    if (dataRows.length === 0) {
      notify('warning', 'Nenhuma linha de dados encontrada na colagem.');
      return;
    }

    // Exact 9-column order from Entrada sem Conferência:
    // 1. Data | 2. Código de Caixa | 3. Descrição | 4. Unidade | 5. Quantidade
    // 6. Tipo | 7. Nº Palete | 8. Nota Fiscal | 9. EAN (+ optional 10. Vencimento | 11. Lote)
    const parsedRows: EditableConferenceRow[] = [];
    dataRows.forEach((cols, idx) => {
      const hasAny = cols.some((c) => String(c ?? '').trim().length > 0);
      if (!hasAny) return;

      const entryDate = (cols[0] || '').trim() || formatDateBR(todayISO());
      const entryCode = (cols[1] || '').trim();
      const description = (cols[2] || '').trim().toUpperCase();
      const unitUsed = (cols[3] || '').trim().toUpperCase();
      const originalQty = (cols[4] || '').trim();
      const positionCode = (cols[6] || '').trim().toUpperCase();
      const invoiceNumber = (cols[7] || '').trim();
      const ean = (cols[8] || '').trim();
      const expiryDate = (cols[9] || '').trim();
      const lotNumber = (cols[10] || '').trim();

      const resolved = resolveMovementProduct({
        direction: 'entry',
        ean,
        code: entryCode,
        description,
        byEan: lookupMaps.byEan,
        byCode: lookupMaps.byEntryCode,
      });
      const matched = resolved.error ? undefined : resolved.product;

      const id = `excel_${Date.now()}_${idx}_${Math.random().toString(36).slice(2, 7)}`;
      parsedRows.push({
        rowKey: id,
        nItem: idx + 1,
        lotIndex: 0,
        invoiceNumber,
        accessKey: '',
        issueDateStr: entryDate,
        supplierName: 'Planilha Excel',
        series: '',
        fileName: 'colagem_excel',
        xmlProductCode: entryCode,
        xmlDescription: description || matched?.name || '',
        originalXmlDescription: description || matched?.name || '',
        descriptionEdited: Boolean(description && matched && description !== matched.name.toUpperCase()),
        ean,
        xmlQtyStr: originalQty,
        xmlUnit: unitUsed || matched?.entryUnit?.toUpperCase() || '',
        lotNumber,
        manufactureDate: '',
        expiryDateStr: expiryDate,
        positionCode,
        lotSumDivergence: false,
        lotSumMessage: '',
        sourceCodeEdited: true,
      });
    });

    if (parsedRows.length === 0) {
      notify('warning', 'Nenhuma linha preenchida encontrada.');
      return;
    }

    setRows((prev) => (append ? [...prev, ...parsedRows] : parsedRows));
    setExcelPasteText('');
    notify(
      'success',
      `${parsedRows.length} item(ns) interpretado(s) do Excel na ordem padrão de 9 colunas. Revise ou edite os campos antes de confirmar a importação.`
    );
  };

  const handleExcelTextPaste = (e: React.ClipboardEvent<HTMLTextAreaElement>) => {
    const text = e.clipboardData.getData('text/plain');
    if (!text.includes('\t') && !text.includes('\n') && !text.includes(';') && !text.includes('|')) {
      return;
    }
    e.preventDefault();
    const matrix = parseClipboardGrid(text);
    applyMatrixToExcelRows(matrix, true);
  };

  const handleParseManualTextarea = () => {
    if (!excelPasteText.trim()) {
      notify('warning', 'Cole os dados copiados do Excel na área de texto antes de interpretar.');
      return;
    }
    const matrix = parseClipboardGrid(excelPasteText);
    applyMatrixToExcelRows(matrix, true);
  };

  const handleSpreadsheetUpload = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    try {
      const matrix = await parseSpreadsheetFile(file);
      applyMatrixToExcelRows(matrix, true);
    } catch {
      notify('error', 'Erro ao ler planilha Excel/CSV.');
    } finally {
      e.target.value = '';
    }
  };

  // ==================== ROW FIELD UPDATERS ====================
  const updateRow = (rowKey: string, patch: Partial<EditableConferenceRow>) => {
    setRows((prev) =>
      prev.map((r) => (r.rowKey === rowKey ? { ...r, ...patch } : r))
    );
  };

  const removeRow = (rowKey: string) => {
    setRows((prev) => {
      const next = prev.filter((r) => r.rowKey !== rowKey);
      if (sourceMode === 'xml') {
        const remainingKeys = new Set(next.map((r) => r.accessKey).filter(Boolean));
        setInvoices((prevInv) => prevInv.filter((inv) => remainingKeys.has(inv.accessKey)));
      }
      return next;
    });
  };

  const handleAssignManualProduct = (rowKey: string, prodId: string, directProd?: StockSummaryItem) => {
    const prod = directProd ?? productsById.get(prodId);
    setRows((prev) =>
      prev.map((r) => {
        if (r.rowKey !== rowKey) return r;
        const unitUp = r.xmlUnit.trim().toUpperCase();
        const nextUnit =
          prod &&
          (!unitUp ||
            (unitUp !== prod.entryUnit.toUpperCase() && unitUp !== prod.stockUnit.toUpperCase()))
            ? prod.entryUnit.toUpperCase()
            : unitUp;
        return {
          ...r,
          manualProductId: prodId,
          xmlUnit: nextUnit,
          xmlDescription: r.xmlDescription.trim() ? r.xmlDescription : prod?.name || '',
          ean: r.ean.trim() ? r.ean : prod?.ean || '',
          xmlProductCode: r.xmlProductCode.trim() ? r.xmlProductCode : prod?.entryCode || '',
        };
      })
    );
    setPickerRowKey(null);
    setPickerQuery('');
  };

  const registerTargetRow = useMemo(
    () => (registerRowKey ? rows.find((r) => r.rowKey === registerRowKey) ?? null : null),
    [registerRowKey, rows]
  );

  // ==================== LIVE VALIDATION ====================
  const evaluatedRows = useMemo(() => {
    return rows.map((row) => {
      let product: StockSummaryItem | undefined;
      let matchError = '';

      if (row.manualProductId) {
        product = productsById.get(row.manualProductId);
        if (!product) matchError = 'Produto selecionado manualmente não encontrado';
      } else {
        const hasSearchKeys = Boolean(row.ean.trim() || row.xmlProductCode.trim());
        if (hasSearchKeys) {
          const resolved = resolveMovementProduct({
            direction: 'entry',
            ean: row.ean,
            code: row.xmlProductCode,
            description: row.xmlDescription,
            byEan: lookupMaps.byEan,
            byCode: lookupMaps.byEntryCode,
          });
          if (resolved.error) {
            matchError = resolved.error;
          } else {
            product = resolved.product;
          }
        } else if (!row.sourceCodeEdited && row.initialMatchedProductId) {
          product = productsById.get(row.initialMatchedProductId);
        } else {
          matchError = 'Informe o EAN, o código do produto ou vincule manualmente';
        }
      }

      const errors: string[] = [];
      if (!product) {
        errors.push(matchError || 'Produto não identificado no cadastro');
      } else if (product.status !== 'Ativo') {
        errors.push(`Produto "${product.name}" está inativo`);
      }

      if (row.lotSumDivergence && row.lotSumMessage) {
        errors.push(row.lotSumMessage);
      }

      const qtyNum = parseNumberBR(row.xmlQtyStr);
      if(product)try{returnInfo({...row,returnReference:row.returnReference||returnReference},entryType,product,qtyNum,row.xmlUnit);}catch(e){errors.push(e instanceof Error?e.message:'Devolução inválida.');}
      if (!row.xmlQtyStr.trim() || !Number.isFinite(qtyNum) || qtyNum <= 0) {
        errors.push('Quantidade inválida (deve ser > 0)');
      }

      const isoIssueDate = row.issueDateStr.trim()
        ? parseDateToISO(row.issueDateStr)
        : todayISO();
      if (row.issueDateStr.trim() && !isoIssueDate) {
        errors.push('Data inválida (use DD/MM/AAAA)');
      }

      const isoExpiryDate = row.expiryDateStr.trim()
        ? parseDateToISO(row.expiryDateStr)
        : '';
      if (row.expiryDateStr.trim() && !isoExpiryDate) {
        errors.push('Validade inválida (use DD/MM/AAAA)');
      }

      let convertedUnits = 0;
      let convertedQty = 0;
      const uNorm = (row.xmlUnit || product?.entryUnit || '').trim().toUpperCase();
      if (product) {
        const entryU = product.entryUnit.toUpperCase();
        const stockU = product.stockUnit.toUpperCase();
        if (!uNorm || (uNorm !== entryU && uNorm !== stockU)) {
          errors.push(`Unidade "${uNorm || '-'}" incompatível (${entryU} / ${stockU})`);
        } else if (Number.isFinite(qtyNum) && qtyNum > 0) {
          const calc = calculateConvertedBoxes(qtyNum, uNorm, stockU, product.qtyPerBox);
          if (calc.error) errors.push(calc.error);
          else {
            convertedUnits = calc.convertedUnits;
            convertedQty = calc.convertedQty;
          }
        }
      }

      return {
        row,
        product,
        qtyNum,
        unitNorm: uNorm,
        isoIssueDate: isoIssueDate || todayISO(),
        isoExpiryDate: isoExpiryDate || '',
        convertedUnits,
        convertedQty,
        errors,
      };
    });
  }, [rows, productsById, lookupMaps,entryType,returnReference]);

  const [rowErrorFilter, setRowErrorFilter] = useState<'all' | 'with_error' | 'without_error'>('all');
  const invalidCount = evaluatedRows.filter((ev) => ev.errors.length > 0).length;
  const validCount = evaluatedRows.length - invalidCount;
  const filteredEvaluatedRows = useMemo(() => {
    if (rowErrorFilter === 'with_error') return evaluatedRows.filter((ev) => ev.errors.length > 0);
    if (rowErrorFilter === 'without_error') return evaluatedRows.filter((ev) => ev.errors.length === 0);
    return evaluatedRows;
  }, [evaluatedRows, rowErrorFilter]);
  const blockedInvoices = invoices.filter((i) => i.duplicateConfirmed || i.duplicateConference);
  const canSubmit = Boolean(
    rows.length > 0 &&
      (stockPool || isReturnType(entryType)) &&
      invalidCount === 0 &&
      blockedInvoices.length === 0 &&
      !submitting
  );

  // ==================== SUBMIT PENDING CONFERENCE ====================
  const handleCreatePendingConference = async () => {
    if (rows.length === 0) return;
    if (!stockPool && !isReturnType(entryType)) {
      notify('error', 'Selecione o ESTOQUE DE DESTINO obrigatório antes de confirmar a importação.');
      return;
    }
    if (blockedInvoices.length > 0) {
      notify(
        'error',
        `Remova a(s) NF(s) bloqueada(s) por duplicidade (${blockedInvoices
          .map((b) => b.invoiceNumber)
          .join(', ')}) antes de enviar.`
      );
      return;
    }
    if (invalidCount > 0) {
      notify('error', `Corrija os ${invalidCount} item(ns) com erro antes de confirmar a importação.`);
      return;
    }

    const effectiveSourceType: 'xml' | 'multi_xml' | 'excel' =
      sourceMode === 'excel'
        ? 'excel'
        : invoices.length > 1
        ? 'multi_xml'
        : 'xml';

    const uniqueNfs = Array.from(
      new Set(evaluatedRows.map((ev) => ev.row.invoiceNumber.trim()).filter(Boolean))
    );
    const headerInvoiceNumber =
      uniqueNfs.length === 1
        ? uniqueNfs[0]
        : uniqueNfs.length > 1
        ? uniqueNfs.length <= 4
          ? uniqueNfs.join(', ')
          : `${uniqueNfs.slice(0, 3).join(', ')} (+${uniqueNfs.length - 3} NFs)`
        : sourceMode === 'excel'
        ? ''
        : invoices[0]?.invoiceNumber || '';

    const primaryInv = invoices[0];
    const reqKey =
      sourceMode === 'excel'
        ? `conf_excel_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`
        : `conf_${invoices.map((i) => i.accessKey.slice(-8)).join('_')}_${Date.now()}`;

    setSubmitting(true);
    try {
      const payload={
          clientRequestId: reqKey,
          sourceType: effectiveSourceType,
          invoiceNumber: headerInvoiceNumber,
          series: primaryInv?.series || '',
          accessKey: invoices.length === 1 ? primaryInv?.accessKey || '' : '',
          issueDate: primaryInv?.issueDate || evaluatedRows[0]?.isoIssueDate || todayISO(),
          supplierName:
            sourceMode === 'excel'
              ? 'Planilha Excel'
              : invoices.length === 1
              ? primaryInv?.supplierName || ''
              : '',
          supplierDoc: invoices.length === 1 ? primaryInv?.supplierDoc || '' : '',
          recipientName: invoices.length === 1 ? primaryInv?.recipientName || '' : '',
          recipientDoc: invoices.length === 1 ? primaryInv?.recipientDoc || '' : '',
          fileName:
            sourceMode === 'excel'
              ? 'colagem_excel'
              : invoices.length > 1
              ? `${invoices.length} arquivos XML`
              : primaryInv?.fileName || 'nfe.xml',
          xmlSha256: invoices.length === 1 ? primaryInv?.xmlSha256 || '' : '',
          invoices:
            sourceMode === 'xml'
              ? invoices.map((inv) => ({
                  fileName: inv.fileName,
                  xmlSha256: inv.xmlSha256,
                  accessKey: inv.accessKey,
                  invoiceNumber: inv.invoiceNumber,
                  series: inv.series,
                  issueDate: inv.issueDate,
                  supplierName: inv.supplierName,
                  supplierDoc: inv.supplierDoc,
                  recipientName: inv.recipientName,
                  recipientDoc: inv.recipientDoc,
                }))
              : [],
          stockPool:stockPool||'normal',
          entryType: entryType || undefined,
          defaultPositionCode: normalizePositionCode(defaultPositionCode),
          notes: notes.trim(),
          items: evaluatedRows.map((ev, idx) => ({
            ...returnInput(ev.row),returnReference:ev.row.returnReference||returnReference,
            nItem: ev.row.nItem || idx + 1,
            lotIndex: ev.row.lotIndex || 0,
            productId: ev.product!.id,
            invoiceNumber: ev.row.invoiceNumber.trim(),
            accessKey: ev.row.accessKey,
            issueDate: ev.isoIssueDate,
            supplierName: ev.row.supplierName,
            series: ev.row.series,
            fileName: ev.row.fileName,
            xmlProductCode: ev.row.xmlProductCode.trim(),
            xmlDescription: ev.row.xmlDescription.trim() || ev.product!.name,
            descriptionEdited: ev.row.descriptionEdited,
            ean: ev.row.ean.trim(),
            xmlQty: ev.qtyNum,
            xmlUnit: ev.unitNorm,
            lotNumber: ev.row.lotNumber.trim(),
            manufactureDate: ev.row.manufactureDate,
            expiryDate: ev.isoExpiryDate,
            positionCode: normalizePositionCode(ev.row.positionCode || defaultPositionCode),
          })),
        };
      const {clientRequestId:_ignore,...signaturePayload}=payload;
      const signature=JSON.stringify(signaturePayload);
      if(!requestCache.current||requestCache.current.signature!==signature)requestCache.current={signature,key:reqKey};
      payload.clientRequestId=requestCache.current.key;
      const res=await apiFetch<{conference:{invoiceNumber:string;committedEntryIds?:string[]}}>(direct?'/api/entry-imports/direct':'/api/entry-conferences',{method:'POST',body:JSON.stringify(payload)});

      notify(
        'success',
        direct ? `Entrada XML direta (${res.conference.invoiceNumber}) concluída: ${res.conference.committedEntryIds?.length||evaluatedRows.length} item(ns) registrado(s). O saldo foi atualizado somente para itens com retorno ao estoque; nenhuma conferência foi criada.` : `Conferência (${res.conference?.invoiceNumber || headerInvoiceNumber || 'Excel'}) criada com ${
          evaluatedRows.length
        } item(ns) para ${getStockPoolLabel(stockPool)}. Status: AGUARDANDO CONFERÊNCIA (nenhum saldo adicionado ao estoque).`
      );
      resetAll();
      onCreated();
    } catch (err) {
      notify('error', err instanceof Error ? err.message : direct?'Erro ao confirmar entrada XML direta.':'Erro ao criar entrada pendente de conferência.');
    } finally {
      setSubmitting(false);
    }
  };

  const pickerResults = useMemo(() => {
    const q = pickerQuery.trim().toLowerCase();
    const active = products.filter((p) => p.status === 'Ativo');
    const filtered = q
      ? active.filter(
          (p) =>
            p.name.toLowerCase().includes(q) ||
            p.ean.toLowerCase().includes(q) ||
            p.entryCode.toLowerCase().includes(q)
        )
      : active;
    return filtered.slice(0, 35);
  }, [products, pickerQuery]);

  return (
    <div className="space-y-4">
      <div className="bg-white border border-slate-200 rounded-lg overflow-hidden">
        {/* Panel Header + Source Mode Chooser */}
        <div className="p-4 border-b border-slate-200 space-y-3">
          <div className="flex flex-col lg:flex-row lg:items-center justify-between gap-3">
            <div>
              <h2 className="font-display text-sm font-semibold text-slate-900 flex items-center gap-2">
                <ClipboardList className="w-4 h-4 text-blue-700" />
                <span>{direct?'Opção B — Importar XML Direto':'Opção A — Entrada com Conferência Física Cega'}</span>
              </h2>
              <p className="text-xs text-slate-500 mt-0.5">
                {direct?'Importe XMLs ou cole dados do Excel e revise campos, vínculos, quantidades, lotes e estoque de destino. As mesmas regras da Opção A são aplicadas; a confirmação registra a entrada imediatamente, sem conferência.':'Importe um ou vários arquivos XML ou cole dados do Excel. Todos os campos podem ser editados antes de enviar à conferência; o estoque só é atualizado após a conferência.'}
              </p>
            </div>
            {rows.length > 0 && (
              <button
                type="button"
                onClick={resetAll}
                className="px-3 py-1.5 text-xs font-medium text-slate-600 hover:text-slate-900 border border-slate-200 rounded-md self-start lg:self-auto"
              >
                Limpar Tudo
              </button>
            )}
          </div>

          {/* 2-Option Source Chooser */}
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
            <button
              type="button"
              onClick={() => handleSwitchSourceMode('xml')}
              className={`px-3.5 py-2.5 rounded-md border text-left transition-colors flex items-center gap-2.5 ${
                sourceMode === 'xml'
                  ? 'border-blue-700 bg-blue-50/70 text-blue-950'
                  : 'border-slate-200 bg-white hover:bg-slate-50 text-slate-700'
              }`}
            >
              <FileCode2
                className={`w-4 h-4 shrink-0 ${
                  sourceMode === 'xml' ? 'text-blue-700' : 'text-slate-400'
                }`}
              />
              <div className="min-w-0">
                <div className="text-xs font-semibold">Importar XML (1 ou vários)</div>
                <div className="text-[11px] text-slate-500 truncate">
                  Selecione vários arquivos .xml de uma vez · EAN 13 dígitos iniciado em 7
                </div>
              </div>
            </button>

            <button
              type="button"
              onClick={() => handleSwitchSourceMode('excel')}
              className={`px-3.5 py-2.5 rounded-md border text-left transition-colors flex items-center gap-2.5 ${
                sourceMode === 'excel'
                  ? 'border-blue-700 bg-blue-50/70 text-blue-950'
                  : 'border-slate-200 bg-white hover:bg-slate-50 text-slate-700'
              }`}
            >
              <ClipboardPaste
                className={`w-4 h-4 shrink-0 ${
                  sourceMode === 'excel' ? 'text-blue-700' : 'text-slate-400'
                }`}
              />
              <div className="min-w-0">
                <div className="text-xs font-semibold">Colar Dados do Excel (Sem XML)</div>
                <div className="text-[11px] text-slate-500 truncate">
                  Mesmo padrão de 9 colunas da Entrada Direta · sem precisar de arquivo XML
                </div>
              </div>
            </button>
          </div>
        </div>

        {/* ==================== SOURCE MODE: XML (SINGLE OR MULTI) ==================== */}
        {sourceMode === 'xml' && (
          <div className="p-4 space-y-4">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex flex-wrap items-center gap-2">
                <button
                  type="button"
                  onClick={() => xmlInputRef.current?.click()}
                  disabled={parsing}
                  className="px-3.5 py-2 text-xs font-semibold text-white bg-blue-700 hover:bg-blue-800 rounded-md inline-flex items-center gap-1.5 disabled:opacity-60"
                >
                  <Upload className="w-3.5 h-3.5" />
                  <span>
                    {parsing
                      ? 'Lendo XML(s)...'
                      : invoices.length > 0
                      ? 'Adicionar Mais XML(s)'
                      : 'Selecionar Arquivo(s) XML'}
                  </span>
                </button>
                <input
                  ref={xmlInputRef}
                  type="file"
                  multiple
                  accept=".xml,text/xml,application/xml"
                  onChange={(e) => {
                    if (e.target.files && e.target.files.length > 0) {
                      void handleXmlFiles(e.target.files);
                    }
                  }}
                  className="hidden"
                />
                <span className="text-[11px] text-slate-500">
                  Múltiplos arquivos suportados (até {MAX_XML_FILES_PER_BATCH} NF-es em uma única conferência).
                </span>
              </div>
            </div>

            {invoices.length === 0 && (
              <div
                onDragOver={(e) => {
                  e.preventDefault();
                  setDragging(true);
                }}
                onDragLeave={() => setDragging(false)}
                onDrop={(e) => {
                  e.preventDefault();
                  setDragging(false);
                  if (e.dataTransfer.files && e.dataTransfer.files.length > 0) {
                    void handleXmlFiles(e.dataTransfer.files);
                  }
                }}
                onClick={() => xmlInputRef.current?.click()}
                className={`border-2 border-dashed rounded-lg px-4 py-8 text-center cursor-pointer transition-colors ${
                  dragging
                    ? 'border-blue-600 bg-blue-50/70'
                    : 'border-slate-300 bg-slate-50/60 hover:border-blue-500 hover:bg-slate-50'
                }`}
              >
                <FileCode2 className="w-7 h-7 text-blue-700 mx-auto mb-2" />
                <p className="text-xs font-semibold text-slate-800">
                  Arraste um ou vários arquivos XML de NF-e aqui, ou clique para selecionar
                </p>
                <p className="text-[11px] text-slate-500 mt-1">
                  Todos os campos importados poderão ser editados livremente antes de confirmar. Somente EAN de 13 dígitos iniciado por 7 é capturado automaticamente; caso contrário fica em branco para preenchimento manual.
                </p>
              </div>
            )}

            {/* Per-file XML Parse Errors (isolated — never blocks valid files) */}
            {parseErrors.length > 0 && (
              <div className="p-3 rounded-md bg-amber-50 border border-amber-200 text-xs text-amber-900 space-y-1.5">
                <div className="flex items-center justify-between gap-2">
                  <span className="font-semibold inline-flex items-center gap-1.5">
                    <AlertTriangle className="w-4 h-4 text-amber-600 shrink-0" />
                    <span>
                      {parseErrors.length} arquivo(s) apresentaram erro na leitura (os demais XMLs válidos foram mantidos):
                    </span>
                  </span>
                  <button
                    type="button"
                    onClick={() => setParseErrors([])}
                    className="p-0.5 text-amber-700 hover:text-amber-950"
                    title="Fechar aviso"
                  >
                    <X className="w-3.5 h-3.5" />
                  </button>
                </div>
                <ul className="list-disc pl-5 space-y-0.5 text-[11px]">
                  {parseErrors.map((err, idx) => (
                    <li key={`${err.fileName}_${idx}`}>
                      <strong className="font-mono">{err.fileName}:</strong> {err.error}
                    </li>
                  ))}
                </ul>
              </div>
            )}

            {/* Loaded Invoices Cards (1 or many NFs) */}
            {invoices.length > 0 && (
              <div className="space-y-2">
                <div className="text-xs font-semibold text-slate-700">
                  Notas Fiscais Carregadas ({invoices.length} NF{invoices.length > 1 ? 's' : ''} · {rows.length} item(ns))
                </div>
                <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-2.5">
                  {invoices.map((inv) => {
                    const invItemCount = rows.filter((r) => r.accessKey === inv.accessKey).length;
                    const isDup = Boolean(inv.duplicateConfirmed || inv.duplicateConference);
                    return (
                      <div
                        key={inv.accessKey}
                        className={`p-3 rounded-md border text-xs flex flex-col justify-between gap-2 ${
                          isDup ? 'bg-red-50/70 border-red-300' : 'bg-slate-50 border-slate-200'
                        }`}
                      >
                        <div className="flex items-start justify-between gap-2">
                          <div className="min-w-0">
                            <div className="font-mono font-semibold text-slate-900">
                              NF {inv.invoiceNumber}
                              {inv.series ? ` (Série ${inv.series})` : ''}
                            </div>
                            <div className="text-[11px] text-slate-600 truncate" title={inv.supplierName}>
                              {inv.supplierName || '-'}
                            </div>
                            <div className="text-[11px] text-slate-500 font-mono">
                              {formatDateBR(inv.issueDate)} · {invItemCount} item(ns)
                            </div>
                          </div>
                          <button
                            type="button"
                            onClick={() => handleRemoveInvoice(inv.accessKey)}
                            className="p-1 text-slate-400 hover:text-red-600 rounded"
                            title={`Remover NF ${inv.invoiceNumber}`}
                          >
                            <X className="w-3.5 h-3.5" />
                          </button>
                        </div>

                        {inv.duplicateConfirmed && (
                          <div className="text-[11px] text-red-800 flex items-start gap-1.5 pt-1 border-t border-red-200">
                            <ShieldAlert className="w-3.5 h-3.5 text-red-600 shrink-0 mt-0.5" />
                            <span>
                              Bloqueada: já confirmada em {formatDateTimeBR(inv.duplicateConfirmed.confirmedAt)}.
                            </span>
                          </div>
                        )}
                        {!inv.duplicateConfirmed && inv.duplicateConference && (
                          <div className="text-[11px] text-amber-900 flex items-start gap-1.5 pt-1 border-t border-amber-200">
                            <AlertTriangle className="w-3.5 h-3.5 text-amber-600 shrink-0 mt-0.5" />
                            <span>
                              Já existe conferência ({inv.duplicateConference.status}). Remova para prosseguir.
                            </span>
                          </div>
                        )}
                      </div>
                    );
                  })}
                </div>
              </div>
            )}
          </div>
        )}

        {/* ==================== SOURCE MODE: EXCEL PASTE (NO XML) ==================== */}
        {sourceMode === 'excel' && (
          <div className="p-4 space-y-3 border-b border-slate-200 bg-slate-50/40">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="text-xs text-slate-700">
                <strong>Ordem padrão de colunas (igual à Entrada Direta):</strong>{' '}
                <span className="font-mono text-[11px] text-slate-600">
                  1. Data | 2. Cód. Caixa | 3. Descrição | 4. Unid. | 5. Quantidade | 6. Tipo | 7. Nº Palete | 8. NF | 9. EAN
                </span>
                <span className="text-[11px] text-slate-500"> (opcionais: 10. Validade | 11. Lote)</span>
              </div>
              <div className="flex flex-wrap items-center gap-2">
                <button
                  type="button"
                  onClick={() => excelInputRef.current?.click()}
                  className="px-3 py-1.5 text-xs font-medium text-slate-700 bg-white border border-slate-300 hover:bg-slate-50 rounded-md inline-flex items-center gap-1.5"
                >
                  <FileSpreadsheet className="w-3.5 h-3.5 text-emerald-700" />
                  <span>Importar Excel / CSV</span>
                </button>
                <input
                  ref={excelInputRef}
                  type="file"
                  accept=".xlsx,.xls,.csv"
                  onChange={handleSpreadsheetUpload}
                  className="hidden"
                />
                <button
                  type="button"
                  onClick={() => setRows((prev) => [...prev, makeEmptyExcelRow(prev.length)])}
                  className="px-3 py-1.5 text-xs font-medium text-blue-700 bg-blue-50 border border-blue-200 hover:bg-blue-100 rounded-md inline-flex items-center gap-1"
                >
                  <Plus className="w-3.5 h-3.5" />
                  <span>Adicionar Linha</span>
                </button>
              </div>
            </div>

            <div className="flex flex-col sm:flex-row gap-2">
              <textarea
                value={excelPasteText}
                onChange={(e) => setExcelPasteText(e.target.value)}
                onPaste={handleExcelTextPaste}
                rows={3}
                placeholder="Clique aqui e pressione Ctrl+V para colar linhas diretamente do Excel ou Google Sheets (interpretação automática ao colar)..."
                className="flex-1 px-3 py-2 text-xs font-mono border border-slate-300 rounded-md bg-white focus:outline-none focus:ring-2 focus:ring-blue-600"
              />
              <button
                type="button"
                onClick={handleParseManualTextarea}
                disabled={!excelPasteText.trim()}
                className="px-4 py-2 text-xs font-semibold text-white bg-blue-700 hover:bg-blue-800 rounded-md inline-flex items-center justify-center gap-1.5 disabled:opacity-50 shrink-0 self-stretch sm:self-end"
              >
                <ClipboardPaste className="w-3.5 h-3.5" />
                <span>Interpretar Colagem</span>
              </button>
            </div>
          </div>
        )}

        {/* ==================== DESTINATION POOL + FULLY EDITABLE TABLE ==================== */}
        {rows.length > 0 && (
          <div className="p-4 space-y-4 border-t border-slate-200">
            {/* Mandatory Destination Stock Pool + Optional Pallet */}
            <div className="grid grid-cols-1 md:grid-cols-3 gap-4 p-4 border border-blue-200 bg-blue-50/40 rounded-md">
              <div className="space-y-1">
                <label className="block text-xs font-semibold text-slate-900">
                  ESTOQUE DE DESTINO * (obrigatório)
                </label>
                <select
                  required
                  aria-label="ESTOQUE DE DESTINO DA IMPORTAÇÃO"
                  value={stockPool}
                  onChange={(e) => handleSelectPool(e.target.value as StockPool | '')}
                  className={`w-full px-3 py-2 text-sm font-medium border rounded-md bg-white focus:outline-none focus:ring-2 focus:ring-blue-600 ${
                    !stockPool ? 'border-amber-400 text-amber-900' : 'border-slate-300 text-slate-900'
                  }`}
                >
                  <option value="">-- Selecione o Estoque de Destino --</option>
                  <option value="normal">Estoque Normal</option>
                  <option value="resale">Estoque GDA</option>
                  <option value="improper">Estoque de Impróprios</option>
                </select>
              </div>

              <div className="space-y-1">
                <label className="block text-xs font-medium text-slate-700">Tipo de Entrada</label>
                <select
                  aria-label="TIPO DE ENTRADA DA IMPORTAÇÃO"
                  value={entryType}
                  onChange={(e) => setEntryType(e.target.value)}
                  className="w-full px-3 py-2 text-sm border border-slate-300 rounded-md bg-white"
                >
                  <option value="">Padrão do estoque selecionado</option>
                  {entryTypes.map((t) => (
                    <option key={t.id} value={t.name}>
                      {t.name}
                    </option>
                  ))}
                </select>
              </div>

              <div className="space-y-1">
                <label className="block text-xs font-medium text-slate-700">
                  Número do Palete padrão (opcional)
                </label>
                <input
                  value={defaultPositionCode}
                  onChange={(e) => setDefaultPositionCode(e.target.value.toUpperCase())}
                  placeholder="Ex: 1, 10, 25 (opcional)"
                  className="w-full px-3 py-2 text-sm font-mono border border-slate-300 rounded-md bg-white"
                />
              </div>

              <div className="md:col-span-3 space-y-1">
                <label className="block text-xs font-medium text-slate-700">
                  {direct?'Observações da entrada (opcional)':'Observações da conferência (opcional)'}
                </label>
                <input
                  value={notes}
                  onChange={(e) => setNotes(e.target.value)}
                  placeholder={direct?'Observações do lançamento':'Informações úteis para o conferente (sem revelar quantidades)'}
                  className="w-full px-3 py-1.5 text-xs border border-slate-300 rounded-md bg-white"
                />
              </div>
            </div>

            {/* Editable Items Table — EVERY imported field is an editable <input> */}
            <div className="space-y-2">
              <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
                <span className="font-semibold text-slate-800">
                  {direct?'Itens da Entrada Direta':'Itens para Conferência'} ({rows.length}) — Todos os campos são editáveis antes da confirmação
                </span>
                {invalidCount > 0 ? (
                  <span className="text-red-700 font-medium">
                    {invalidCount} item(ns) pendente(s) de ajuste
                  </span>
                ) : (
                  <span className="text-emerald-700 font-medium">
                    {direct?'Todos os itens válidos e prontos para entrada direta':'Todos os itens válidos e prontos para conferência'}
                  </span>
                )}
              </div>

              {/* Filter Bar: Todos os produtos | Somente produtos com erro | Somente produtos sem erro */}
              <div className="flex flex-wrap items-center gap-2 p-2.5 bg-slate-50 border border-slate-200 rounded-md text-xs">
                <span className="font-semibold text-slate-700 mr-1">Filtrar produtos:</span>
                <button
                  type="button"
                  onClick={() => setRowErrorFilter('all')}
                  className={`px-3 py-1.5 rounded-md font-semibold border transition-colors ${
                    rowErrorFilter === 'all'
                      ? 'bg-slate-900 text-white border-slate-900'
                      : 'bg-white text-slate-700 border-slate-300 hover:bg-slate-100'
                  }`}
                >
                  Todos os produtos ({evaluatedRows.length})
                </button>
                <button
                  type="button"
                  onClick={() => setRowErrorFilter('with_error')}
                  className={`px-3 py-1.5 rounded-md font-semibold border transition-colors inline-flex items-center gap-1.5 ${
                    rowErrorFilter === 'with_error'
                      ? 'bg-red-700 text-white border-red-700'
                      : invalidCount > 0
                      ? 'bg-red-50 text-red-800 border-red-300 hover:bg-red-100'
                      : 'bg-white text-slate-700 border-slate-300 hover:bg-slate-100'
                  }`}
                >
                  <AlertTriangle className="w-3.5 h-3.5" />
                  <span>Somente produtos com erro ({invalidCount})</span>
                </button>
                <button
                  type="button"
                  onClick={() => setRowErrorFilter('without_error')}
                  className={`px-3 py-1.5 rounded-md font-semibold border transition-colors inline-flex items-center gap-1.5 ${
                    rowErrorFilter === 'without_error'
                      ? 'bg-emerald-700 text-white border-emerald-700'
                      : 'bg-white text-emerald-800 border-emerald-300 hover:bg-emerald-50'
                  }`}
                >
                  <CheckCircle2 className="w-3.5 h-3.5" />
                  <span>Somente produtos sem erro ({validCount})</span>
                </button>
              </div>

              {isReturnType(entryType)&&<label className="block p-3 text-xs font-semibold bg-amber-50">REFERÊNCIA PADRÃO DA DEVOLUÇÃO (NOTA DE SAÍDA)<input aria-label="REFERÊNCIA PADRÃO DA DEVOLUÇÃO" maxLength={100} className="border rounded p-2 ml-2" value={returnReference} onChange={e=>setReturnReference(e.target.value.toUpperCase())} placeholder="NOTA DE SAÍDA"/></label>}
              <div className="border border-slate-200 rounded-md overflow-hidden">
                <div className="overflow-x-auto">
                  <table className="w-full text-xs border-collapse">
                    <thead className="bg-slate-50 border-b border-slate-200 text-slate-600">
                      <tr>
                        <th className="py-2 px-2 text-center font-semibold w-8">#</th>{isReturnType(entryType)&&<th className="p-2 min-w-64">DEVOLUÇÃO</th>}
                        <th className="py-2 px-2 text-left font-semibold min-w-[92px]">NF / Data</th>
                        <th className="py-2 px-2 text-left font-semibold min-w-[145px]">EAN / Cód. Prod.</th>
                        <th className="py-2 px-2 text-left font-semibold min-w-[230px]">Descrição / Produto</th>
                        <th className="py-2 px-2 text-left font-semibold w-20">Unid.</th>
                        <th className="py-2 px-2 text-right font-semibold w-24">Qtd.</th>
                        <th className="py-2 px-2 text-right font-semibold whitespace-nowrap">Equiv. Estoque</th>
                        <th className="py-2 px-2 text-left font-semibold min-w-[115px]">Lote / Validade</th>
                        <th className="py-2 px-2 text-left font-semibold w-20">Nº Palete</th>
                        <th className="py-2 px-2 text-left font-semibold min-w-[140px]">Situação</th>
                        <th className="py-2 px-1.5 text-center font-semibold w-8" />
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-slate-200">
                      {filteredEvaluatedRows.length === 0 ? (
                        <tr>
                          <td colSpan={11} className="py-6 text-center text-slate-500">
                            {rowErrorFilter === 'with_error'
                              ? 'Nenhum produto com erro encontrado. Todos os produtos estão prontos!'
                              : rowErrorFilter === 'without_error'
                              ? 'Nenhum produto sem erro no momento.'
                              : 'Nenhum produto na lista.'}
                          </td>
                        </tr>
                      ) : null}
                      {filteredEvaluatedRows.map((ev, idx) => (
                        <tr
                          key={ev.row.rowKey}
                          className={ev.errors.length > 0 ? 'bg-red-50/50' : 'hover:bg-slate-50'}
                        >
                          <td className="py-2 px-2 text-center font-mono text-slate-500 align-top">
                            {idx + 1}
                          </td>

                          {isReturnType(entryType)&&<td className="p-2 align-top"><ReturnFields value={ev.row} defaultReference={returnReference} label={`ITEM ${idx+1}`} onChange={patch=>updateRow(ev.row.rowKey,patch)}/></td>}
                          {/* NF & Data (editable) */}
                          <td className="py-1.5 px-2 align-top space-y-1">
                            <input
                              aria-label={`NF item ${idx + 1}`}
                              value={ev.row.invoiceNumber}
                              placeholder="Nº NF"
                              onChange={(e) =>
                                updateRow(ev.row.rowKey, { invoiceNumber: e.target.value })
                              }
                              className="w-full px-1.5 py-1 font-mono text-[11px] border border-slate-200 rounded bg-white focus:border-blue-500 focus:outline-none"
                            />
                            <input
                              aria-label={`Data item ${idx + 1}`}
                              value={ev.row.issueDateStr}
                              placeholder="DD/MM/AAAA"
                              onChange={(e) =>
                                updateRow(ev.row.rowKey, { issueDateStr: e.target.value })
                              }
                              className="w-full px-1.5 py-1 font-mono text-[11px] border border-slate-200 rounded bg-white focus:border-blue-500 focus:outline-none text-slate-600"
                            />
                          </td>

                          {/* EAN & Product Code (editable; blank when XML had no valid 13-digit '7*' EAN) */}
                          <td className="py-1.5 px-2 align-top space-y-1">
                            <input
                              aria-label={`EAN item ${idx + 1}`}
                              value={ev.row.ean}
                              placeholder="Digitar EAN (13 dígitos)"
                              onChange={(e) =>
                                updateRow(ev.row.rowKey, {
                                  ean: e.target.value.replace(/\s+/g, ''),
                                  manualProductId: undefined,
                                  sourceCodeEdited: true,
                                })
                              }
                              className={`w-full px-1.5 py-1 font-mono text-[11px] border rounded bg-white focus:border-blue-500 focus:outline-none ${
                                !ev.row.ean ? 'border-amber-300 bg-amber-50/30' : 'border-slate-200'
                              }`}
                            />
                            <input
                              aria-label={`Código do produto item ${idx + 1}`}
                              value={ev.row.xmlProductCode}
                              placeholder="Código do produto"
                              onChange={(e) =>
                                updateRow(ev.row.rowKey, {
                                  xmlProductCode: e.target.value,
                                  manualProductId: undefined,
                                  sourceCodeEdited: true,
                                })
                              }
                              className="w-full px-1.5 py-1 font-mono text-[11px] border border-slate-200 rounded bg-white focus:border-blue-500 focus:outline-none text-slate-600"
                            />
                          </td>

                          {/* Description (editable) + Linked Catalog Product */}
                          <td className="py-1.5 px-2 align-top space-y-1">
                            <input
                              aria-label={`Descrição item ${idx + 1}`}
                              value={ev.row.xmlDescription}
                              placeholder="Descrição do produto"
                              onChange={(e) => {
                                const val = e.target.value;
                                updateRow(ev.row.rowKey, {
                                  xmlDescription: val,
                                  descriptionEdited: val.trim() !== ev.row.originalXmlDescription.trim(),
                                });
                              }}
                              className="w-full px-2 py-1 text-xs font-medium border border-slate-200 rounded bg-white focus:border-blue-500 focus:outline-none text-slate-900"
                            />
                            <div className="flex flex-wrap items-center justify-between gap-1.5">
                              {ev.product ? (
                                <span
                                  className="text-[11px] text-slate-500 truncate max-w-[180px]"
                                  title={`Cadastro: ${ev.product.name}`}
                                >
                                  Cad: <strong className="text-slate-700">{ev.product.name}</strong>
                                </span>
                              ) : (
                                <span className="text-[11px] font-bold text-red-700 tracking-tight">
                                  PRODUTO NÃO CADASTRADO!
                                </span>
                              )}
                              <div className="flex items-center gap-1 shrink-0">
                                {!ev.product && (
                                  <button
                                    type="button"
                                    onClick={() => setRegisterRowKey(ev.row.rowKey)}
                                    className="px-2 py-0.5 text-[10px] font-bold text-white bg-emerald-700 hover:bg-emerald-800 rounded inline-flex items-center gap-1"
                                  >
                                    <PackagePlus className="w-3 h-3" />
                                    <span>CADASTRAR PRODUTO</span>
                                  </button>
                                )}
                                <button
                                  type="button"
                                  onClick={() => {
                                    setPickerRowKey(ev.row.rowKey);
                                    setPickerQuery(
                                      ev.row.ean || ev.row.xmlProductCode || ev.row.xmlDescription || ''
                                    );
                                  }}
                                  className="px-1.5 py-0.5 text-[10px] font-medium text-blue-700 bg-blue-50 border border-blue-200 hover:bg-blue-100 rounded inline-flex items-center gap-1"
                                >
                                  <Link2 className="w-3 h-3" />
                                  <span>{ev.product ? 'Trocar' : 'Vincular'}</span>
                                </button>
                              </div>
                            </div>
                          </td>

                          {/* Unit (editable) */}
                          <td className="py-1.5 px-2 align-top">
                            <input
                              aria-label={`Unidade item ${idx + 1}`}
                              value={ev.row.xmlUnit}
                              placeholder={ev.product?.entryUnit || 'UN'}
                              onChange={(e) =>
                                updateRow(ev.row.rowKey, {
                                  xmlUnit: e.target.value.toUpperCase(),
                                })
                              }
                              className="w-16 px-1.5 py-1 font-mono text-xs border border-slate-200 rounded bg-white focus:border-blue-500 focus:outline-none"
                            />
                          </td>

                          {/* Quantity (editable) */}
                          <td className="py-1.5 px-2 align-top">
                            <input
                              aria-label={`Quantidade item ${idx + 1}`}
                              value={ev.row.xmlQtyStr}
                              inputMode="decimal"
                              placeholder="0"
                              onChange={(e) =>
                                updateRow(ev.row.rowKey, { xmlQtyStr: e.target.value })
                              }
                              className="w-20 px-1.5 py-1 font-mono font-semibold text-right tabular-nums border border-slate-200 rounded bg-white focus:border-blue-500 focus:outline-none text-slate-900"
                            />
                          </td>

                          {/* Live Stock Equivalence */}
                          <td className="py-2 px-2 text-right font-mono tabular-nums text-blue-800 whitespace-nowrap align-top">
                            {ev.product && ev.convertedUnits > 0
                              ? formatBoxesAndUnits(
                                  ev.convertedUnits,
                                  ev.product.qtyPerBox,
                                  ev.product.stockUnit,
                                  ev.product.entryUnit,
                                  false
                                )
                              : '-'}
                          </td>

                          {/* Lot & Expiry (editable) */}
                          <td className="py-1.5 px-2 align-top space-y-1">
                            <input
                              aria-label={`Lote item ${idx + 1}`}
                              value={ev.row.lotNumber}
                              placeholder="Lote (opc.)"
                              onChange={(e) =>
                                updateRow(ev.row.rowKey, { lotNumber: e.target.value })
                              }
                              className="w-full px-1.5 py-1 font-mono text-[11px] border border-slate-200 rounded bg-white focus:border-blue-500 focus:outline-none"
                            />
                            <input
                              aria-label={`Validade item ${idx + 1}`}
                              value={ev.row.expiryDateStr}
                              placeholder="Val. DD/MM/AAAA"
                              onChange={(e) =>
                                updateRow(ev.row.rowKey, { expiryDateStr: e.target.value })
                              }
                              className="w-full px-1.5 py-1 font-mono text-[11px] border border-slate-200 rounded bg-white focus:border-blue-500 focus:outline-none text-slate-600"
                            />
                          </td>

                          {/* Pallet Number (editable) */}
                          <td className="py-1.5 px-2 align-top">
                            <input
                              aria-label={`Palete item ${idx + 1}`}
                              value={ev.row.positionCode}
                              placeholder={defaultPositionCode || 'Opc.'}
                              onChange={(e) =>
                                updateRow(ev.row.rowKey, {
                                  positionCode: e.target.value.toUpperCase(),
                                })
                              }
                              className="w-16 px-1.5 py-1 font-mono text-xs border border-slate-200 rounded bg-white focus:border-blue-500 focus:outline-none"
                            />
                          </td>

                          {/* Validation Status */}
                          <td className="py-2 px-2 align-top">
                            {ev.errors.length > 0 ? (
                              <span className="text-red-700 font-medium inline-flex items-start gap-1 text-[11px]">
                                <AlertTriangle className="w-3.5 h-3.5 shrink-0 mt-0.5" />
                                <span>{ev.errors.join('; ')}</span>
                              </span>
                            ) : (
                              <span className="text-emerald-700 font-medium inline-flex items-center gap-1 text-[11px]">
                                <CheckCircle2 className="w-3.5 h-3.5 shrink-0" />
                                <span>Pronto</span>
                              </span>
                            )}
                          </td>

                          {/* Remove Row */}
                          <td className="py-1.5 px-1.5 text-center align-top">
                            <button
                              type="button"
                              onClick={() => removeRow(ev.row.rowKey)}
                              className="p-1 text-slate-400 hover:text-red-600 rounded"
                              title="Remover linha"
                            >
                              <Trash2 className="w-3.5 h-3.5" />
                            </button>
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </div>
            </div>

            {/* Footer Action Bar */}
            <div className="p-3.5 bg-slate-50 border border-slate-200 rounded-md flex flex-col sm:flex-row sm:items-center justify-between gap-3">
              <div className="text-xs text-slate-600 space-y-0.5">
                <p className="font-semibold text-slate-900">
                  {direct?'Importante: a confirmação efetiva imediatamente os itens no estoque de destino, sem conferência. Devoluções sem retorno são registradas sem aumentar saldo.':'Importante: esta ação cria uma entrada pendente (FALTA CONFERÊNCIA) e NÃO adiciona saldo ao estoque.'}
                </p>
                <p>
                  {direct?'Revise os dados antes de confirmar. Nenhuma pendência será enviada ao leitor.':<>Os itens ficarão disponíveis imediatamente no <strong>Leitor de Código de Barras → Conferência de Entradas</strong> sem revelar as quantidades ao conferente.</>}
                </p>
              </div>
              <button
                type="button"
                onClick={handleCreatePendingConference}
                disabled={!canSubmit}
                className="px-5 py-2.5 text-xs font-semibold text-white bg-blue-700 hover:bg-blue-800 rounded-md inline-flex items-center justify-center gap-2 disabled:opacity-50 whitespace-nowrap shrink-0"
              >
                <Send className="w-4 h-4" />
                <span>
                  {submitting
                    ? (direct?'Confirmando...':'Enviando...')
                    : direct ? 'Confirmar Entrada Direta no Estoque' : sourceMode === 'xml' && invoices.length > 1
                    ? `Enviar ${invoices.length} NFs para Conferência`
                    : 'Enviar para Conferência'}
                </span>
              </button>
            </div>
          </div>
        )}
      </div>

      {/* Manual Product Picker Modal */}
      {pickerRowKey && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/50 p-4">
          <div className="w-full max-w-lg bg-white rounded-lg border border-slate-200 shadow-2xl overflow-hidden">
            <div className="px-4 py-3 border-b border-slate-200 flex items-center justify-between bg-slate-50">
              <h3 className="font-display text-sm font-semibold text-slate-900">
                Vincular Produto do Cadastro
              </h3>
              <button
                type="button"
                onClick={() => setPickerRowKey(null)}
                className="p-1 text-slate-400 hover:text-slate-700"
              >
                <X className="w-4 h-4" />
              </button>
            </div>
            <div className="p-4 space-y-3">
              <div className="relative">
                <Search className="w-4 h-4 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2" />
                <input
                  autoFocus
                  value={pickerQuery}
                  onChange={(e) => setPickerQuery(e.target.value)}
                  placeholder="Buscar por nome, EAN ou código de caixa..."
                  className="w-full pl-9 pr-3 py-2 text-xs border border-slate-300 rounded-md"
                />
              </div>
              <div className="max-h-72 overflow-y-auto divide-y divide-slate-100 border border-slate-200 rounded-md">
                {pickerResults.map((p) => (
                  <button
                    key={p.id}
                    type="button"
                    onClick={() => handleAssignManualProduct(pickerRowKey, p.id)}
                    className="w-full px-3 py-2 text-left hover:bg-blue-50 flex items-center justify-between gap-2 text-xs"
                  >
                    <div className="min-w-0">
                      <div className="font-medium text-slate-900 truncate">{p.name}</div>
                      <div className="font-mono text-[11px] text-slate-500">
                        EAN: {p.ean || '-'} · Cód: {p.entryCode || '-'} · {p.entryUnit}/{p.stockUnit} (x
                        {formatQty(p.qtyPerBox)})
                      </div>
                    </div>
                    <span className="text-blue-700 font-semibold shrink-0">Selecionar</span>
                  </button>
                ))}
                {pickerResults.length === 0 && (
                  <div className="p-4 text-center text-xs text-slate-400">
                    Nenhum produto ativo encontrado.
                  </div>
                )}
              </div>
            </div>
          </div>
        </div>
      )}
      {/* Inline Quick Product Registration Modal */}
      <QuickProductRegisterModal
        open={Boolean(registerRowKey && registerTargetRow)}
        initialValues={
          registerTargetRow
            ? {
                entryCode: registerTargetRow.xmlProductCode,
                name: registerTargetRow.xmlDescription,
                ean: registerTargetRow.ean,
                entryUnit: registerTargetRow.xmlUnit || 'UN',
              }
            : null
        }
        products={products}
        categories={categories}
        units={units}
        onClose={() => setRegisterRowKey(null)}
        onCreated={(newProd) => {
          onProductRegistered?.(newProd);
          if (registerRowKey) {
            handleAssignManualProduct(registerRowKey, newProd.id, newProd);
          }
          setRegisterRowKey(null);
        }}
        onLinkExisting={(existingProd) => {
          if (registerRowKey) {
            handleAssignManualProduct(registerRowKey, existingProd.id, existingProd);
          }
          setRegisterRowKey(null);
        }}
      />
    </div>
  );
}
