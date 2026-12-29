import {ReturnFields} from './ReturnFields';
import {isReturnType,returnInfo,returnInput,type ReturnInput} from '../../shared/returns.ts';
import {batchMappingTargets, type XmlIdentity} from '../utils/xmlBatchMapping';
import React, { useState, useMemo, useRef, useEffect } from 'react';
import {
  FileCode2,
  Upload,
  Trash2,
  CheckCircle2,
  AlertTriangle,
  Eye,
  Search,
  X,
  Copy,
  History,
  Layers,
  ShieldAlert,
  ArrowRight,
  FileWarning,
  PackagePlus,
} from 'lucide-react';
import { apiFetch } from '../utils/api';
import { useAuth } from '../context/AuthContext';
import {
  calculateConvertedBoxes,
  formatBoxesAndUnits,
  formatDateBR,
  formatDateTimeBR,
  formatPalletLabel,
  formatQty,
  normalizePositionCode,
  parseDateToISO,
  parseNumberBR,
  roundUnits,
  todayISO,
  unitsFromBoxes,
} from '../utils/formatters';
import {
  buildProductLookupMaps,
  checkUnitCompatibility,
  getStockPoolShortLabel,
  resolveEntryStockPoolFrontend,
  resolveXmlMovementProduct,
} from '../utils/productIdentification';
import { BulkFilterBar, type BulkFilterMode, type BulkSaveSummary } from './BulkFilterBar';
import { ErrorDetailsModal, type ErrorDetailPayload } from './ErrorDetailsModal';
import { QuickProductRegisterModal } from './QuickProductRegisterModal';
import type { CategoryItem, MovementTypeItem, StockLot, StockPool, StockSummaryItem, UnitItem } from '../types/wms';

interface ParsedXmlFileDoc {
  fileName: string;
  xmlSha256: string;
  accessKey: string;
  invoiceNumber: string;
  series: string;
  issueDate: string; // YYYY-MM-DD
  tpNF: string;
  issuerName: string;
  issuerDoc: string;
  recipientName: string;
  recipientDoc: string;
  recipientAddress?: string;
  version: string;
  duplicateConfirmed: {
    invoiceNumber: string;
    confirmedAt: string;
    confirmedByName: string;
    xmlImportId: string;
  } | null;
  oppositeDirectionConfirmed: {
    invoiceNumber: string;
    direction: string;
    confirmedAt: string;
    confirmedByName: string;
  } | null;
  items: Array<ReturnInput & {
    nItem: number;
    lotIndex: number;
    xmlProductCode: string;
    xmlDescription: string;
    unit: string;
    qty: number;
    ean: string;
    cEANRaw: string;
    cEANTribRaw: string;
    lotNumber: string;
    manufactureDate: string;
    xmlExpiryDate: string;
    hasLotInXml: boolean;
    lotSumDivergence: boolean;
    lotSumMessage: string;
  }>;
}

interface XmlGridRow extends ReturnInput {
  mappingSource?: string;
  sourceIdentity?: XmlIdentity;
  tempId: string;
  importBatchId: string;
  clientRequestId: string;
  accessKey: string;
  invoiceNumber: string;
  nItem: number;
  lotIndex: number;
  issueDate: string; // DD/MM/YYYY
  xmlProductCode: string;
  xmlDescription: string;
  unitUsed: string;
  originalQty: string;
  movementType: string; // MUST start blank ''
  typeManuallyEdited: boolean;
  positionCode: string;
  ean: string;
  lotNumber: string;
  manufactureDate: string; // DD/MM/YYYY
  expiryDate: string; // DD/MM/YYYY (starts blank '' on exit!)
  hasLotInXml: boolean;
  lotSumDivergence: boolean;
  lotSumMessage: string;
  manualProductId: string;
  multiPositionFefo: boolean;
  stockPool: StockPool;
}

interface FefoPlannedAllocation {
  lotId: string;
  lotNumber: string;
  positionCode: string;
  expiryDate: string;
  qtyBoxes: number;
  qtyUnits: number;
  isExpired: boolean;
}

interface ConfirmResultPayload {
  processedInvoicesCount: number;
  movedProductsCount: number;
  totalLotsCount: number;
  pendingCount: number;
  savedRowKeys: string[];
  rowErrors: Array<{ rowKey: string; accessKey: string; invoiceNumber: string; message: string }>;
  invoiceResults: Array<{
    accessKey: string;
    invoiceNumber: string;
    status: string;
    processedItems: number;
    pendingItems: number;
    lotsRegistered: number;
    errors: string[];
  }>;
}

interface XmlImportPanelProps {
  direction: 'entry' | 'exit';
  products: StockSummaryItem[];
  positions?: Set<string>;
  movementTypes: MovementTypeItem[];
  categories?: CategoryItem[];
  units?: UnitItem[];
  activeLots?: StockLot[];
  onProductRegistered?: (product: StockSummaryItem) => void;
  onConfirmed: () => void;
  onOpenXmlHistory?: () => void;
}

export function XmlImportPanel({
  direction,
  products,
  movementTypes,
  categories = [],
  units = [],
  activeLots = [],
  onProductRegistered,
  onConfirmed,
  onOpenXmlHistory,
}: XmlImportPanelProps) {
  const { user, notify } = useAuth();
  const isAdmin = user?.role === 'admin';
  const fileInputRef = useRef<HTMLInputElement>(null);

  const [selectedFileCount, setSelectedFileCount] = useState(0);
  const [dragging, setDragging] = useState(false);
  const [parsing, setParsing] = useState(false);
  const [invoices, setInvoices] = useState<ParsedXmlFileDoc[]>([]);
  const [parseErrors, setParseErrors] = useState<Array<{ fileName: string; error: string }>>([]);
  const [rows, setRows] = useState<XmlGridRow[]>([]);
  const [returnReference,setReturnReference]=useState('');

  // Filters
  const [statusFilter, setStatusFilter] = useState<BulkFilterMode>('all');
  const [invoiceFilter, setInvoiceFilter] = useState<string>('TODAS');
  const [searchText, setSearchText] = useState('');

  // Exit load number (mandatory for direction === 'exit' — Opção 2: Importar XML sem Conferência)

  // Exit overrides (admin)
  const [allowNegativeOverride, setAllowNegativeOverride] = useState(false);
  const [negativeJustification, setNegativeJustification] = useState('');
  const [allowExpiredOverride, setAllowExpiredOverride] = useState(false);
  const [expiredJustification, setExpiredJustification] = useState('');

  // Modals & confirmations
  const [detailRowId, setDetailRowId] = useState<string | null>(null);
  const [pickerRowId, setPickerRowId] = useState<string | null>(null);
  const [pickerQuery, setPickerQuery] = useState('');
  const [registerRowId, setRegisterRowId] = useState<string | null>(null);
  const [confirmModalOpen, setConfirmModalOpen] = useState(false);
  const [confirming, setConfirming] = useState(false);
  const [saveSummary, setSaveSummary] = useState<BulkSaveSummary | null>(null);
  const [confirmResult, setConfirmResult] = useState<ConfirmResultPayload | null>(null);

  const registerTargetRow = useMemo(
    () => (registerRowId ? rows.find((r) => r.tempId === registerRowId) ?? null : null),
    [registerRowId, rows]
  );

  const bindRegisteredOrExistingProduct = (rowId: string, prod: StockSummaryItem) => {
    updateRowField(rowId, 'manualProductId', prod.id);
  };

  const lookupMaps = useMemo(() => buildProductLookupMaps(products), [products]);
  const productsById = useMemo(() => {
    const m = new Map<string, StockSummaryItem>();
    for (const p of products) m.set(p.id, p);
    return m;
  }, [products]);

  const lotsByProductPos = useMemo(() => {
    const m = new Map<string, StockLot[]>();
    for (const l of activeLots) {
      const k = `${l.productId}_${normalizePositionCode(l.positionCode)}_${l.stockPool}`;
      const list = m.get(k) ?? [];
      list.push(l);
      m.set(k, list);
    }
    for (const list of m.values()) {
      list.sort((a, b) =>
        (a.expiryDate || '9999-12-31').localeCompare(b.expiryDate || '9999-12-31')
      );
    }
    return m;
  }, [activeLots]);

  const lotsByProductAll = useMemo(() => {
    const m = new Map<string, StockLot[]>();
    for (const l of activeLots) {
      const k = `${l.productId}_${l.stockPool}`;
      const list = m.get(k) ?? [];
      list.push(l);
      m.set(k, list);
    }
    for (const list of m.values()) {
      list.sort((a, b) => {
        const aEmpty = normalizePositionCode(a.positionCode) === '' ? 0 : 1;
        const bEmpty = normalizePositionCode(b.positionCode) === '' ? 0 : 1;
        if (aEmpty !== bEmpty) return aEmpty - bEmpty;
        return (a.expiryDate || '9999-12-31').localeCompare(b.expiryDate || '9999-12-31');
      });
    }
    return m;
  }, [activeLots]);

  const handleFilesSelected = async (fileList: FileList | File[]) => {
    const filesArr = Array.from(fileList);
    if (filesArr.length === 0) return;

    const validFiles: File[] = [];
    const rejected: Array<{ fileName: string; error: string }> = [];

    for (const f of filesArr) {
      if (!f.name.toLowerCase().endsWith('.xml') && f.type !== 'text/xml' && f.type !== 'application/xml') {
        rejected.push({ fileName: f.name, error: 'Formato não aceito. Selecione apenas arquivos .xml de NF-e.' });
        continue;
      }
      if (f.size > 5 * 1024 * 1024) {
        rejected.push({ fileName: f.name, error: 'Arquivo excede o limite de 5 MB.' });
        continue;
      }
      validFiles.push(f);
    }

    setSelectedFileCount((prev) => prev + filesArr.length);
    if (validFiles.length === 0) {
      setParseErrors((prev) => [...prev, ...rejected]);
      notify('error', rejected[0]?.error || 'Nenhum arquivo XML válido selecionado.');
      return;
    }

    setParsing(true);
    setConfirmResult(null);
    setSaveSummary(null);

    try {
      const payloads = await Promise.all(
        validFiles.map(async (f) => ({
          fileName: f.name,
          content: await f.text(),
        }))
      );

      const res = await apiFetch<{
        invoices: ParsedXmlFileDoc[];
        parseErrors: Array<{ fileName: string; error: string }>;
      }>('/api/xml-imports/parse', {
        method: 'POST',
        body: JSON.stringify({ direction, files: payloads }),
      });

      const allParseErrors = [...rejected, ...(res.parseErrors || [])];
      setParseErrors((prev) => [...prev, ...allParseErrors]);

      const existingKeys = new Set(invoices.map((i) => i.accessKey));
      const newInvoices = res.invoices.filter((doc) => {
        if (existingKeys.has(doc.accessKey)) {
          allParseErrors.push({
            fileName: doc.fileName,
            error: `NF ${doc.invoiceNumber} já está carregada nesta importação.`,
          });
          return false;
        }
        return true;
      });

      if (newInvoices.length > 0) {
        const batchId = `batch_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
        const newRows: XmlGridRow[] = [];

        for (const doc of newInvoices) {
          doc.items.forEach((item, idx) => {
            const tempId = `${doc.accessKey}_${item.nItem}_${item.lotIndex}_${idx}`;
            newRows.push({
              tempId,
              importBatchId: batchId,
              clientRequestId: `xml_${direction}_${doc.accessKey}_${item.nItem}_${item.lotIndex}`,
              accessKey: doc.accessKey,
              invoiceNumber: doc.invoiceNumber,
              nItem: item.nItem,
              lotIndex: item.lotIndex,
              issueDate: formatDateBR(doc.issueDate) === '-' ? formatDateBR(todayISO()) : formatDateBR(doc.issueDate),
              xmlProductCode: item.xmlProductCode,
              xmlDescription: item.xmlDescription,
              unitUsed: item.unit,
              originalQty: String(item.qty || ''),
              movementType: '', // MUST start blank (§3.2 & §4.3)
              typeManuallyEdited: false,
              positionCode: '',
              ean: item.ean,
              lotNumber: item.lotNumber,
              manufactureDate: item.manufactureDate ? formatDateBR(item.manufactureDate) : '',
              // Exit expiry date MUST start blank even if XML has dVal (§4.2)
              expiryDate: direction === 'entry' && item.xmlExpiryDate ? formatDateBR(item.xmlExpiryDate) : '',
              hasLotInXml: item.hasLotInXml,
              lotSumDivergence: item.lotSumDivergence,
              lotSumMessage: item.lotSumMessage,
              manualProductId: '',
              ...returnInput(item),
              sourceIdentity:{ean:item.ean,code:item.xmlProductCode,description:item.xmlDescription,issuer:doc.issuerDoc},
              multiPositionFefo: false,
              stockPool: 'normal',
            });
          });
        }

        setInvoices((prev) => [...prev, ...newInvoices]);
        setRows((prev) => [...prev, ...newRows]);
        setStatusFilter('all');

        const dupCount = newInvoices.filter((d) => Boolean(d.duplicateConfirmed)).length;
        if (dupCount > 0) {
          notify(
            'warning',
            `${newInvoices.length} XML(s) lido(s), mas ${dupCount} nota(s) já foram confirmadas anteriormente e estão bloqueadas contra duplicidade.`
          );
        } else {
          notify(
            'success',
            `${newInvoices.length} XML(s) processado(s) com ${newRows.length} linha(s). Confira e preencha os campos obrigatórios.`
          );
        }
      } else if (allParseErrors.length > 0) {
        notify('error', allParseErrors[0].error);
      }
    } catch (err) {
      notify('error', err instanceof Error ? err.message : 'Erro ao processar arquivos XML.');
    } finally {
      setParsing(false);
      if (fileInputRef.current) fileInputRef.current.value = '';
    }
  };

  const handleRemoveInvoice = (accessKey: string) => {
    setInvoices((prev) => prev.filter((inv) => inv.accessKey !== accessKey));
    setRows((prev) => prev.filter((r) => r.accessKey !== accessKey));
    if (invoiceFilter === accessKey) setInvoiceFilter('TODAS');
  };

  const handleClearAll = () => {
    setInvoices([]);
    setRows([]);
    setParseErrors([]);
    setSelectedFileCount(0);
    setInvoiceFilter('TODAS');
    setSearchText('');
    setStatusFilter('all');
    setSaveSummary(null);
    setConfirmResult(null);
    setAllowNegativeOverride(false);
    setNegativeJustification('');
    setAllowExpiredOverride(false);
    setExpiredJustification('');
  };

  const updateRowField = (tempId: string, field: keyof XmlGridRow, value: string | boolean) => {
    setRows((prev) => {
      const targetIdx = prev.findIndex((r) => r.tempId === tempId);
      if (targetIdx === -1) return prev;
      const targetRow = prev[targetIdx];

      if (field === 'manualProductId' && typeof value === 'string' && value) {
        const identities=prev.map(r=>({id:r.tempId,identity:r.sourceIdentity||{ean:r.ean,code:r.xmlProductCode,description:r.xmlDescription,issuer:invoices.find(i=>i.accessKey===r.accessKey)?.issuerDoc},productId:r.manualProductId || resolveXmlMovementProduct({direction,ean:r.ean,xmlProductCode:r.xmlProductCode,productsById,byEan:lookupMaps.byEan,byCode:direction==='entry'?lookupMaps.byEntryCode:lookupMaps.byExitCode}).product?.id||'',mappingSource:r.mappingSource}));
        const targets=direction==='exit'?batchMappingTargets(identities,tempId,value):new Set([tempId]);
        return prev.map(r=>targets.has(r.tempId)?{...r,manualProductId:value,mappingSource:r.tempId===tempId?undefined:tempId}:r);
      }
      // §3.2 & §4.3: Selecting movementType in the first row auto-copies to remaining rows of the same import batch
      if (field === 'movementType' && typeof value === 'string') {
        const batchId = targetRow.importBatchId;
        const firstBatchRowIdx = prev.findIndex((r) => r.importBatchId === batchId);
        const derivedEntryPool =
          direction === 'entry' ? resolveEntryStockPoolFrontend(value, movementTypes) : null;
        if (targetIdx === firstBatchRowIdx) {
          return prev.map((r, i) => {
            if (r.importBatchId !== batchId) return r;
            if (i === targetIdx) {
              return {
                ...r,
                movementType: value,
                ...(derivedEntryPool ? { stockPool: derivedEntryPool } : {}),
                typeManuallyEdited: false,
              };
            }
            if (!r.typeManuallyEdited) {
              return {
                ...r,
                movementType: value,
                ...(derivedEntryPool ? { stockPool: derivedEntryPool } : {}),
              };
            }
            return r;
          });
        }
        return prev.map((r) =>
          r.tempId === tempId
            ? {
                ...r,
                movementType: value,
                ...(derivedEntryPool ? { stockPool: derivedEntryPool } : {}),
                typeManuallyEdited: true,
              }
            : r
        );
      }

      return prev.map((r) => (r.tempId === tempId ? { ...r, [field]: value } : r));
    });
  };

  const copyFirstFieldToOthers = (field: 'movementType' | 'positionCode' | 'expiryDate' | 'stockPool') => {
    if (rows.length <= 1) return;
    const firstVal = rows[0][field];
    if (!String(firstVal).trim()) {
      notify(
        'warning',
        `Preencha primeiro o campo na linha #1 antes de copiar para as demais.`
      );
      return;
    }
    setRows((prev) =>
      prev.map((r, idx) =>
        idx === 0
          ? r
          : {
              ...r,
              [field]: firstVal,
              ...(field === 'movementType' ? { typeManuallyEdited: false } : {}),
            }
      )
    );
    const labelMap = {
      movementType: 'Tipo',
      positionCode: 'Número do Palete',
      expiryDate: 'Data de vencimento',
      stockPool: direction === 'entry' ? 'Estoque de destino' : 'Estoque de origem',
    };
    notify('success', `${labelMap[field]} da 1ª linha copiado(a) para as demais linhas.`);
  };

  // Real-time Evaluation of Every Row (including cumulative FEFO deduction on Exit in exact units)
  const evaluatedData = useMemo(() => {
    const invoiceByKey = new Map(invoices.map((i) => [i.accessKey, i]));
    const today = todayISO();
    const cumulativeLotUsedUnits = new Map<string, number>();

    let validCount = 0;
    let errorCount = 0;
    let reviewCount = 0;
    let identifiedCount = 0;
    let unidentifiedCount = 0;
    let lotsIdentifiedCount = 0;
    let lotsWithoutExpiryCount = 0;

    const evaluated = rows.map((row, originalIndex) => {
      const inv = invoiceByKey.get(row.accessKey);
      const isDuplicateInvoice = Boolean(inv?.duplicateConfirmed);

      const identification = resolveXmlMovementProduct({
        direction,
        ean: row.ean,
        xmlProductCode: row.xmlProductCode,
        manualProductId: row.manualProductId || undefined,
        description: row.xmlDescription,
        productsById,
        byEan: lookupMaps.byEan,
        byCode: direction === 'entry' ? lookupMaps.byEntryCode : lookupMaps.byExitCode,
      });

      const product = identification.product && !identification.codeConflict ? identification.product : undefined;
      if (product) identifiedCount += 1;
      else unidentifiedCount += 1;

      const qtyNum = parseNumberBR(row.originalQty);
      const unitCheck = product
        ? checkUnitCompatibility(row.unitUsed, product)
        : { compatible: false, normalizedUnit: row.unitUsed.trim().toUpperCase(), error: undefined };

      const conv =
        product && unitCheck.compatible
          ? calculateConvertedBoxes(qtyNum, unitCheck.normalizedUnit, product.stockUnit, product.qtyPerBox)
          : { factor: 0, convertedQty: 0, convertedUnits: 0, error: undefined };

      const isoIssueDate = parseDateToISO(row.issueDate);
      const isoManufactureDate = row.manufactureDate.trim() ? parseDateToISO(row.manufactureDate) : '';
      const isoExpiryDate = row.expiryDate.trim() ? parseDateToISO(row.expiryDate) : '';
      const pos = normalizePositionCode(row.positionCode);

      const errors: string[] = [];
      const warnings: string[] = [...identification.warnings];
      if(direction==='entry'&&product)try{returnInfo({...row,returnReference:row.returnReference||returnReference},row.movementType,product,qtyNum,unitCheck.normalizedUnit);}catch(e){errors.push(e instanceof Error?e.message:'Devolução inválida.');}

      if (isDuplicateInvoice && inv?.duplicateConfirmed) {
        errors.push(
          `NF ${inv.invoiceNumber} já importada e confirmada em ${formatDateTimeBR(
            inv.duplicateConfirmed.confirmedAt
          )} (${inv.duplicateConfirmed.confirmedByName}).`
        );
      }
      if (inv?.oppositeDirectionConfirmed) {
        warnings.push(
          `Chave já importada na operação de ${
            inv.oppositeDirectionConfirmed.direction === 'entry' ? 'Entrada' : 'Saída'
          } em ${formatDateTimeBR(inv.oppositeDirectionConfirmed.confirmedAt)}.`
        );
      }

      if (row.lotSumDivergence && row.lotSumMessage) {
        errors.push(row.lotSumMessage);
      }
      if (!row.issueDate.trim()) {
        errors.push('Data de emissão não informada');
      } else if (!isoIssueDate) {
        errors.push('Data de emissão inválida (use DD/MM/AAAA)');
      }

      if (direction === 'exit') {
        const cleanEanDigits = row.ean.trim().replace(/\D+/g, '');
        if (!cleanEanDigits) {
          warnings.push('EAN válido (13 dígitos iniciado com 7) não encontrado no XML — corrija manualmente se necessário');
        } else if (!/^7\d{12}$/.test(cleanEanDigits)) {
          errors.push('EAN de saída inválido: deve ter exatamente 13 dígitos e iniciar com o dígito 7');
        }
      }

      if (identification.error) {
        errors.push(identification.error);
      } else if (!product) {
        errors.push('Produto não identificado no cadastro');
      } else if (direction === 'entry' && product.status !== 'Ativo') {
        errors.push(`Produto "${product.name}" está inativo`);
      }

      if (!row.originalQty.trim() || !Number.isFinite(qtyNum) || qtyNum <= 0) {
        errors.push('Quantidade inválida (deve ser > 0)');
      }
      if (product && !unitCheck.compatible && unitCheck.error) {
        errors.push(unitCheck.error);
      } else if (conv.error) {
        errors.push(conv.error);
      }

      const pool: StockPool =
        row.stockPool ||
        (direction === 'entry'
          ? resolveEntryStockPoolFrontend(row.movementType, movementTypes)
          : 'normal');

      if (!row.movementType.trim()) {
        errors.push(direction === 'entry' ? 'Selecione o tipo de entrada' : 'Selecione o tipo de saída');
      }
      if (!['normal', 'resale', 'improper'].includes(pool)) {
        errors.push(
          direction === 'entry' ? 'Selecione o estoque de destino' : 'Selecione o estoque de onde retirar'
        );
      }
      if (row.manufactureDate.trim() && !isoManufactureDate) {
        errors.push('Data de fabricação inválida (use DD/MM/AAAA)');
      }
      if (row.expiryDate.trim() && !isoExpiryDate) {
        errors.push('Data de vencimento inválida (use DD/MM/AAAA)');
      }

      if (row.hasLotInXml || row.lotNumber.trim()) lotsIdentifiedCount += 1;
      if (!row.expiryDate.trim()) lotsWithoutExpiryCount += 1;

      if (!row.hasLotInXml && !row.lotNumber.trim()) {
        warnings.push('Informação de lote/validade não encontrada no XML (preenchimento manual opcional)');
      }

      // Exit-specific FEFO balance & expiry checks in exact units
      let availableInPos = 0;
      let availableInPosUnits = 0;
      let totalProductAvailable = 0;
      let totalProductAvailableUnits = 0;
      let fefoPreview: FefoPlannedAllocation[] = [];
      let hasExpiredLotInFefo = false;
      let suggestedPositions: Array<{ positionCode: string; qty: number; qtyUnits: number; earliestExpiry: string }> = [];

      if (direction === 'exit' && product) {
        const safePerBox = Number.isFinite(product.qtyPerBox) && product.qtyPerBox > 0 ? product.qtyPerBox : 1;
        const getLotUnits = (l: StockLot) => l.remainingQtyUnits ?? unitsFromBoxes(l.remainingQtyBoxes, safePerBox);

        const allProductLots = lotsByProductAll.get(`${product.id}_${pool}`) ?? [];
        const byPosAgg = new Map<string, { positionCode: string; qtyUnits: number; earliestExpiry: string }>();
        for (const l of allProductLots) {
          const usedUnits = cumulativeLotUsedUnits.get(l.id) ?? 0;
          const remUnits = Math.max(0, roundUnits(getLotUnits(l) - usedUnits));
          if (remUnits <= 1e-5) continue;
          totalProductAvailableUnits = roundUnits(totalProductAvailableUnits + remUnits);
          const posKey = normalizePositionCode(l.positionCode);
          const cur = byPosAgg.get(posKey);
          if (cur) {
            cur.qtyUnits = roundUnits(cur.qtyUnits + remUnits);
            if (l.expiryDate && (!cur.earliestExpiry || l.expiryDate < cur.earliestExpiry)) {
              cur.earliestExpiry = l.expiryDate;
            }
          } else {
            byPosAgg.set(posKey, {
              positionCode: posKey,
              qtyUnits: remUnits,
              earliestExpiry: l.expiryDate,
            });
          }
        }
        totalProductAvailable = Number((totalProductAvailableUnits / safePerBox).toFixed(4));
        suggestedPositions = Array.from(byPosAgg.values())
          .map((sp) => ({
            positionCode: sp.positionCode,
            qtyUnits: sp.qtyUnits,
            qty: Number((sp.qtyUnits / safePerBox).toFixed(4)),
            earliestExpiry: sp.earliestExpiry,
          }))
          .sort((a, b) => (a.earliestExpiry || '9999-12-31').localeCompare(b.earliestExpiry || '9999-12-31'));

        const posLotsRaw = pos
          ? lotsByProductPos.get(`${product.id}_${pos}_${pool}`) ?? []
          : allProductLots;
        const posLotsWithRem = posLotsRaw
          .map((l) => ({
            ...l,
            availUnits: Math.max(0, roundUnits(getLotUnits(l) - (cumulativeLotUsedUnits.get(l.id) ?? 0))),
          }))
          .filter((l) => l.availUnits > 1e-5);

        availableInPosUnits = roundUnits(posLotsWithRem.reduce((s, l) => s + l.availUnits, 0));
        availableInPos = Number((availableInPosUnits / safePerBox).toFixed(4));
        let candidateLots = posLotsWithRem;
        if (pos && row.multiPositionFefo) {
          const otherPos = allProductLots
            .filter((l) => normalizePositionCode(l.positionCode) !== pos)
            .map((l) => ({
              ...l,
              availUnits: Math.max(0, roundUnits(getLotUnits(l) - (cumulativeLotUsedUnits.get(l.id) ?? 0))),
            }))
            .filter((l) => l.availUnits > 1e-5);
          candidateLots = [...posLotsWithRem, ...otherPos];
        }

        candidateLots.sort((a, b) => (a.expiryDate || "9999-12-31").localeCompare(b.expiryDate || "9999-12-31") || (a.createdAt || "").localeCompare(b.createdAt || ""));
        if (isoExpiryDate || row.lotNumber.trim()) {
          const lnUpper = row.lotNumber.trim().toUpperCase();
          const exact = candidateLots.filter(
            (l) =>
              (!isoExpiryDate || l.expiryDate === isoExpiryDate) &&
              (!lnUpper || (l.lotNumber || '').toUpperCase() === lnUpper)
          );
          const expOnly = candidateLots.filter(
            (l) => isoExpiryDate && l.expiryDate === isoExpiryDate && !exact.includes(l)
          );
          const rest = candidateLots.filter((l) => !exact.includes(l) && !expOnly.includes(l));
          candidateLots = [...exact, ...expOnly, ...rest];
        }

        const poolAvailUnits = !pos || row.multiPositionFefo ? totalProductAvailableUnits : availableInPosUnits;
        if (conv.convertedUnits > 0) {
          let remToTakeUnits = conv.convertedUnits;
          for (const l of candidateLots) {
            if (remToTakeUnits <= 1e-5) break;
            const takeUnits = roundUnits(Math.min(l.availUnits, remToTakeUnits));
            const takeBoxes = Number((takeUnits / safePerBox).toFixed(4));
            const expired = Boolean(l.expiryDate && l.expiryDate < today);
            if (expired) hasExpiredLotInFefo = true;
            fefoPreview.push({
              lotId: l.id,
              lotNumber: l.lotNumber || '',
              positionCode: l.positionCode,
              expiryDate: l.expiryDate,
              qtyBoxes: takeBoxes,
              qtyUnits: takeUnits,
              isExpired: expired,
            });
            remToTakeUnits = roundUnits(remToTakeUnits - takeUnits);
          }

          if (poolAvailUnits < conv.convertedUnits - 1e-5) {
            if (!(isAdmin && allowNegativeOverride)) {
              errors.push(
                `Saldo insuficiente em ${getStockPoolShortLabel(pool)}${
                  !pos || row.multiPositionFefo ? '' : ` no ${formatPalletLabel(pos)}`
                } (disp: ${formatBoxesAndUnits(
                  poolAvailUnits,
                  safePerBox,
                  product.stockUnit,
                  product.entryUnit
                )}, solic: ${formatBoxesAndUnits(
                  conv.convertedUnits,
                  safePerBox,
                  product.stockUnit,
                  product.entryUnit
                )})`
              );
            } else {
              warnings.push('Saída com saldo negativo autorizada por Administrador');
            }
          }

          if (hasExpiredLotInFefo) {
            if (!(isAdmin && allowExpiredOverride)) {
              errors.push('Lote vencido selecionado pelo FEFO — exige autorização administrativa para saída');
            } else {
              warnings.push('Lote vencido autorizado por Administrador');
            }
          }

          if (errors.length === 0) {
            for (const alloc of fefoPreview) {
              cumulativeLotUsedUnits.set(
                alloc.lotId,
                roundUnits((cumulativeLotUsedUnits.get(alloc.lotId) ?? 0) + alloc.qtyUnits)
              );
            }
          }
        }
      }

      if (errors.length > 0) errorCount += 1;
      else {
        validCount += 1;
        if (warnings.length > 0) reviewCount += 1;
      }

      return {
        row,
        originalIndex,
        invoice: inv,
        identification,
        product,
        pool,
        unitCheck,
        factor: conv.factor,
        convertedQty: conv.convertedQty,
        convertedUnits: conv.convertedUnits,
        isoIssueDate,
        isoManufactureDate: isoManufactureDate || '',
        isoExpiryDate: isoExpiryDate || '',
        pos,
        availableInPos,
        availableInPosUnits,
        totalProductAvailable,
        totalProductAvailableUnits,
        suggestedPositions,
        fefoPreview,
        hasExpiredLotInFefo,
        errors,
        warnings,
      };
    });

    const duplicateInvoicesCount = invoices.filter((i) => Boolean(i.duplicateConfirmed)).length;

    return {
      evaluated,
      validCount,
      errorCount,
      reviewCount,
      identifiedCount,
      unidentifiedCount,
      lotsIdentifiedCount,
      lotsWithoutExpiryCount,
      duplicateInvoicesCount,
    };
  }, [
    returnReference,
    rows,
    invoices,
    direction,
    productsById,
    lookupMaps,
    movementTypes,
    lotsByProductAll,
    lotsByProductPos,
    isAdmin,
    allowNegativeOverride,
    allowExpiredOverride,
  ]);

  const visibleRows = useMemo(() => {
    const q = searchText.trim().toLowerCase();
    return evaluatedData.evaluated.filter((ev) => {
      if (invoiceFilter !== 'TODAS' && ev.row.accessKey !== invoiceFilter) return false;
      if (statusFilter === 'errors' && ev.errors.length === 0) return false;
      if (statusFilter === 'valid' && ev.errors.length > 0) return false;
      if (statusFilter === 'review' && (ev.errors.length > 0 || ev.warnings.length === 0)) return false;
      if (!q) return true;
      return (
        ev.row.invoiceNumber.toLowerCase().includes(q) ||
        ev.row.xmlProductCode.toLowerCase().includes(q) ||
        ev.row.xmlDescription.toLowerCase().includes(q) ||
        ev.row.ean.toLowerCase().includes(q) ||
        ev.row.lotNumber.toLowerCase().includes(q) ||
        ev.pos.toLowerCase().includes(q) ||
        (ev.product?.name || '').toLowerCase().includes(q) ||
        (ev.product?.entryCode || '').toLowerCase().includes(q) ||
        (ev.product?.exitCode || '').toLowerCase().includes(q)
      );
    });
  }, [evaluatedData.evaluated, invoiceFilter, statusFilter, searchText]);

  const detailPayload: ErrorDetailPayload | null = useMemo(() => {
    if (!detailRowId) return null;
    const ev = evaluatedData.evaluated.find((item) => item.row.tempId === detailRowId);
    if (!ev) return null;
    const r = ev.row;
    return {
      rowNumber: ev.originalIndex + 1,
      title: ev.product?.name || r.xmlDescription || r.ean || r.xmlProductCode || 'Item XML',
      status: ev.errors.length > 0 ? 'error' : ev.warnings.length > 0 ? 'review' : 'valid',
      errors: ev.errors,
      warnings: ev.warnings,
      matchedProductSummary: ev.product
        ? `${ev.product.name} · Código de Caixa: ${ev.product.entryCode || '-'} · Cód.Saí: ${ev.product.exitCode || '-'} · EAN: ${ev.product.ean || '-'} · Fator: ${formatQty(ev.product.qtyPerBox)} ${ev.product.entryUnit}/${ev.product.stockUnit}`
        : undefined,
      fields: [
        { label: 'Nota Fiscal / Chave', value: `NF ${r.invoiceNumber} · ${r.accessKey}` },
        { label: 'Emitente', value: ev.invoice?.issuerName || '-' },
        { label: 'Data de emissão', value: r.issueDate },
        { label: 'Código XML (cProd)', value: r.xmlProductCode },
        { label: 'Descrição XML (xProd)', value: r.xmlDescription },
        { label: 'Unidade / Quantidade', value: `${r.originalQty} ${r.unitUsed}` },
        { label: 'EAN (cEAN / cEANTrib)', value: r.ean || 'SEM GTIN' },
        { label: 'Lote / Fabricação', value: `${r.lotNumber || '(sem lote)'} · Fab: ${r.manufactureDate || '-'}` },
        { label: 'Vencimento informado', value: r.expiryDate || '(em branco)' },
        { label: 'Número do Palete / Tipo', value: `${formatPalletLabel(ev.pos)} · ${r.movementType || '(não selecionado)'}` },
      ],
    };
  }, [detailRowId, evaluatedData.evaluated]);

  const pickerFilteredProducts = useMemo(() => {
    const q = pickerQuery.trim().toLowerCase();
    const list = q
      ? products.filter(
          (p) =>
            p.name.toLowerCase().includes(q) ||
            p.ean.toLowerCase().includes(q) ||
            p.entryCode.toLowerCase().includes(q) ||
            p.exitCode.toLowerCase().includes(q)
        )
      : products;
    return list.slice(0, 40);
  }, [products, pickerQuery]);

  const validEvaluatedRows = useMemo(
    () => evaluatedData.evaluated.filter((ev) => ev.errors.length === 0),
    [evaluatedData.evaluated]
  );

  const handleConfirmMovements = async () => {
    if (validEvaluatedRows.length === 0) {
      notify('error', 'Nenhum registro válido para confirmar. Corrija os erros na grade primeiro.');
      return;
    }
    if (direction === 'exit' && allowNegativeOverride && !negativeJustification.trim()) {
      notify('error', 'Informe a justificativa administrativa para autorização de saldo negativo.');
      return;
    }
    if (direction === 'exit' && allowExpiredOverride && !expiredJustification.trim()) {
      notify('error', 'Informe a justificativa administrativa para saída de lote vencido.');
      return;
    }

    setConfirming(true);
    try {
      const relevantKeys = new Set(validEvaluatedRows.map((ev) => ev.row.accessKey));
      const invoicePayload = invoices
        .filter((inv) => relevantKeys.has(inv.accessKey))
        .map((inv) => ({
          accessKey: inv.accessKey,
          invoiceNumber: inv.invoiceNumber,
          series: inv.series,
          issueDate: inv.issueDate,
          issuerName: inv.issuerName,
          issuerDoc: inv.issuerDoc,
          recipientName: inv.recipientName,
          recipientDoc: inv.recipientDoc,
          recipientAddress: inv.recipientAddress,
          fileName: inv.fileName,
          xmlSha256: inv.xmlSha256,
          totalOriginalRows: rows.filter((r) => r.accessKey === inv.accessKey).length,
        }));

      const rowsPayload = validEvaluatedRows.map((ev) => ({
        rowKey: ev.row.tempId,
        ...returnInput(ev.row),returnReference:ev.row.returnReference||returnReference,
        clientRequestId: ev.row.clientRequestId,
        accessKey: ev.row.accessKey,
        invoiceNumber: ev.row.invoiceNumber,
        nItem: ev.row.nItem,
        lotIndex: ev.row.lotIndex,
        issueDate: ev.isoIssueDate,
        xmlProductCode: ev.row.xmlProductCode,
        xmlDescription: ev.row.xmlDescription,
        ean: ev.row.ean,
        manualProductId: ev.row.manualProductId,
        unitUsed: ev.unitCheck.normalizedUnit,
        originalQty: parseNumberBR(ev.row.originalQty),
        movementType: ev.row.movementType.trim(),
        stockPool: ev.pool,
        positionCode: ev.pos,
        lotNumber: ev.row.lotNumber.trim(),
        manufactureDate: ev.isoManufactureDate,
        expiryDate: ev.isoExpiryDate,
        lotSumDivergence: ev.row.lotSumDivergence,
        multiPositionFefo: ev.row.multiPositionFefo,
      }));

      const res = await apiFetch<ConfirmResultPayload>('/api/xml-imports/confirm', {
        method: 'POST',
        body: JSON.stringify({
          direction,
          invoices: invoicePayload,
          rows: rowsPayload,
          allowNegativeOverride: isAdmin && allowNegativeOverride,
          negativeJustification: isAdmin && allowNegativeOverride ? negativeJustification.trim() : '',
          allowExpiredOverride: isAdmin && allowExpiredOverride,
          expiredJustification: isAdmin && allowExpiredOverride ? expiredJustification.trim() : '',
        }),
      });

      setConfirmModalOpen(false);
      setConfirmResult(res);

      const savedSet = new Set(res.savedRowKeys);
      const remainingRows = rows.filter((r) => !savedSet.has(r.tempId));
      const remainingKeys = new Set(remainingRows.map((r) => r.accessKey));

      if (remainingRows.length > 0) {
        setRows(remainingRows);
        setInvoices((prev) => prev.filter((inv) => remainingKeys.has(inv.accessKey)));
        setSaveSummary({
          savedCount: res.savedRowKeys.length,
          pendingErrorCount: remainingRows.length,
        });
        notify(
          'warning',
          `${res.movedProductsCount} item(ns) salvo(s) em ${res.processedInvoicesCount} nota(s). ${remainingRows.length} linha(s) pendente(s) permanecem para conferência.`
        );
      } else {
        setRows([]);
        setInvoices([]);
        setParseErrors([]);
        setSaveSummary(null);
        setAllowNegativeOverride(false);
        setNegativeJustification('');
        setAllowExpiredOverride(false);
        setExpiredJustification('');
        notify(
          'success',
          `Importação XML concluída: ${res.processedInvoicesCount} nota(s), ${res.movedProductsCount} produto(s) e ${res.totalLotsCount} lote(s) registrado(s).`
        );
      }
      onConfirmed();
    } catch (err) {
      notify('error', err instanceof Error ? err.message : 'Falha ao confirmar movimentações do XML.');
    } finally {
      setConfirming(false);
    }
  };

  const totalBoxesSummary = useMemo(
    () =>
      Math.round(validEvaluatedRows.reduce((s, ev) => s + (ev.convertedQty || 0), 0) * 10000) / 10000,
    [validEvaluatedRows]
  );

  return (
    <div className="space-y-4">
      {/* Header & Dropzone Card */}
      <div className="bg-white border border-slate-200 rounded-lg overflow-hidden">
        <div className="p-4 border-b border-slate-200 flex flex-col lg:flex-row lg:items-center justify-between gap-3">
          <div>
            <h2 className="font-display text-sm font-semibold text-slate-900 flex items-center gap-2">
              <FileCode2 className="w-4 h-4 text-blue-700" />
              <span>
                {direction === 'entry'
                  ? 'Importação Automática de NF-e (XML) — Entrada Direta no Estoque'
                  : 'OPÇÃO 2 — Importar XML sem Conferência (Baixa Direta FEFO por Número da Carga)'}
              </span>
            </h2>
            <p className="text-xs text-slate-500 mt-0.5">
              {direction === 'entry'
                ? 'Efetivação imediata (CONCLUÍDA – ENTRADA DIRETA) · Selecione o Estoque de Destino · Não entra na fila de conferência'
                : 'EAN de Saída: 13 dígitos iniciado com 7. A identificação manual é repetida nos itens equivalentes ainda não vinculados do lote · Número da carga opcional · Baixa imediata no estoque como Saída XML sem Conferência'}
            </p>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            {onOpenXmlHistory && (
              <button
                type="button"
                onClick={onOpenXmlHistory}
                className="px-3 py-1.5 text-xs font-medium text-slate-700 bg-white border border-slate-300 hover:bg-slate-50 rounded-md flex items-center gap-1.5 whitespace-nowrap"
              >
                <History className="w-3.5 h-3.5 text-blue-700" />
                <span>Histórico XML (NF-e)</span>
              </button>
            )}

            <button
              type="button"
              onClick={() => fileInputRef.current?.click()}
              disabled={parsing}
              className="px-3.5 py-1.5 text-xs font-semibold text-white bg-blue-700 hover:bg-blue-800 rounded-md flex items-center gap-1.5 whitespace-nowrap disabled:opacity-60"
            >
              <Upload className="w-3.5 h-3.5" />
              <span>{parsing ? 'Processando XMLs...' : 'Selecionar Arquivos XML'}</span>
            </button>
            <input
              ref={fileInputRef}
              type="file"
              accept=".xml,text/xml,application/xml"
              multiple
              onChange={(e) => e.target.files && handleFilesSelected(e.target.files)}
              className="hidden"
            />

            {(rows.length > 0 || parseErrors.length > 0) && (
              <button
                type="button"
                onClick={handleClearAll}
                className="px-3 py-1.5 text-xs font-medium text-slate-600 hover:text-slate-900 whitespace-nowrap"
              >
                Limpar Tudo
              </button>
            )}
          </div>
        </div>

        {/* Drag and Drop Area */}
        <div className="p-4">
          <div
            onDragOver={(e) => {
              e.preventDefault();
              setDragging(true);
            }}
            onDragLeave={() => setDragging(false)}
            onDrop={(e) => {
              e.preventDefault();
              setDragging(false);
              if (e.dataTransfer.files?.length) {
                handleFilesSelected(e.dataTransfer.files);
              }
            }}
            onClick={() => fileInputRef.current?.click()}
            className={`border-2 border-dashed rounded-lg px-4 py-6 text-center cursor-pointer transition-colors ${
              dragging
                ? 'border-blue-600 bg-blue-50/70'
                : 'border-slate-300 bg-slate-50/60 hover:border-blue-500 hover:bg-slate-50'
            }`}
          >
            <Upload className="w-6 h-6 text-blue-700 mx-auto mb-2" />
            <p className="text-xs font-semibold text-slate-800">
              Arraste e solte um ou vários arquivos XML de NF-e aqui, ou clique para selecionar
            </p>
            <p className="text-[11px] text-slate-500 mt-1">
              Suporta NF-e 2.00 / 3.10 / 4.00 com ou sem protocolo (nfeProc) · Até 50 notas por lote · Limite de 5 MB por XML
            </p>
          </div>
        </div>

        {/* Parse Errors */}
        {parseErrors.length > 0 && (
          <div className="px-4 pb-4 space-y-1.5">
            {parseErrors.map((pe, idx) => (
              <div
                key={`${pe.fileName}_${idx}`}
                className="px-3 py-2 bg-red-50 border border-red-200 rounded-md text-xs text-red-800 flex items-start justify-between gap-2"
              >
                <div className="flex items-start gap-2">
                  <FileWarning className="w-4 h-4 text-red-600 shrink-0 mt-0.5" />
                  <span>
                    <strong className="font-mono">{pe.fileName}:</strong> {pe.error}
                  </span>
                </div>
                <button
                  type="button"
                  onClick={() => setParseErrors((prev) => prev.filter((_, i) => i !== idx))}
                  className="text-red-500 hover:text-red-800"
                >
                  <X className="w-3.5 h-3.5" />
                </button>
              </div>
            ))}
          </div>
        )}

        {/* Selected & Parsed Invoices List */}
        {invoices.length > 0 && (
          <div className="px-4 pb-4 space-y-2">
            <p className="text-xs font-semibold text-slate-700">
              Notas Fiscais Carregadas ({invoices.length})
            </p>
            <div className="grid grid-cols-1 md:grid-cols-2 gap-2.5">
              {invoices.map((inv) => {
                const isDup = Boolean(inv.duplicateConfirmed);
                return (
                  <div
                    key={inv.accessKey}
                    className={`p-3 rounded-md border text-xs flex items-start justify-between gap-2 ${
                      isDup
                        ? 'bg-red-50/70 border-red-300'
                        : 'bg-slate-50 border-slate-200'
                    }`}
                  >
                    <div className="min-w-0 space-y-1">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <span className="font-mono font-semibold text-slate-900">
                          NF {inv.invoiceNumber}
                          {inv.series ? ` (Série ${inv.series})` : ''}
                        </span>
                        <span className="text-slate-400">·</span>
                        <span className="font-mono text-slate-600">{formatDateBR(inv.issueDate)}</span>
                        <span className="text-slate-400">·</span>
                        <span className="text-slate-600">{inv.items.length} registro(s)</span>
                      </div>
                      <p className="text-slate-700 truncate" title={inv.issuerName}>
                        Emitente: <strong>{inv.issuerName || '-'}</strong>
                      </p>
                      <p className="font-mono text-[11px] text-slate-500 truncate" title={inv.accessKey}>
                        Chave: {inv.accessKey} · Arquivo: {inv.fileName}
                      </p>
                      {inv.duplicateConfirmed && (
                        <p className="text-red-700 font-medium flex items-center gap-1">
                          <ShieldAlert className="w-3.5 h-3.5 shrink-0" />
                          <span>
                            Nota já importada em {formatDateTimeBR(inv.duplicateConfirmed.confirmedAt)} por{' '}
                            {inv.duplicateConfirmed.confirmedByName} — bloqueada contra duplicidade.
                          </span>
                        </p>
                      )}
                    </div>
                    <button
                      type="button"
                      onClick={() => handleRemoveInvoice(inv.accessKey)}
                      title="Remover nota desta importação"
                      className="p-1 text-slate-400 hover:text-red-600 rounded shrink-0"
                    >
                      <Trash2 className="w-3.5 h-3.5" />
                    </button>
                  </div>
                );
              })}
            </div>
          </div>
        )}
      </div>

      {/* Post-confirmation Result Summary */}
      {confirmResult && (
        <div className="bg-white border border-slate-200 rounded-lg p-4 space-y-3">
          <div className="flex items-center justify-between">
            <h3 className="font-display text-sm font-semibold text-slate-900 flex items-center gap-2">
              <CheckCircle2 className="w-4 h-4 text-emerald-700" />
              <span>Resultado da Confirmação XML</span>
            </h3>
            <button
              type="button"
              onClick={() => setConfirmResult(null)}
              className="text-slate-400 hover:text-slate-700"
            >
              <X className="w-4 h-4" />
            </button>
          </div>
          <div className="grid grid-cols-2 sm:grid-cols-4 gap-3 text-xs">
            <div className="p-2.5 bg-slate-50 border border-slate-200 rounded">
              <span className="text-slate-500 block">Notas Processadas</span>
              <strong className="font-mono text-base text-slate-900 tabular-nums">
                {confirmResult.processedInvoicesCount}
              </strong>
            </div>
            <div className="p-2.5 bg-slate-50 border border-slate-200 rounded">
              <span className="text-slate-500 block">Produtos Movimentados</span>
              <strong className="font-mono text-base text-emerald-700 tabular-nums">
                {confirmResult.movedProductsCount}
              </strong>
            </div>
            <div className="p-2.5 bg-slate-50 border border-slate-200 rounded">
              <span className="text-slate-500 block">Lotes Registrados/Baixados</span>
              <strong className="font-mono text-base text-blue-700 tabular-nums">
                {confirmResult.totalLotsCount}
              </strong>
            </div>
            <div className="p-2.5 bg-slate-50 border border-slate-200 rounded">
              <span className="text-slate-500 block">Registros Pendentes</span>
              <strong
                className={`font-mono text-base tabular-nums ${
                  confirmResult.pendingCount > 0 ? 'text-amber-700' : 'text-slate-600'
                }`}
              >
                {confirmResult.pendingCount}
              </strong>
            </div>
          </div>
          {confirmResult.invoiceResults.some((ir) => ir.errors.length > 0) && (
            <div className="p-3 bg-amber-50 border border-amber-200 rounded text-xs space-y-1 text-amber-900">
              <p className="font-semibold">Ocorrências por Nota Fiscal:</p>
              {confirmResult.invoiceResults.map((ir) => (
                <p key={ir.accessKey}>
                  <strong>NF {ir.invoiceNumber}</strong> ({ir.status}): {ir.processedItems} salvo(s),{' '}
                  {ir.pendingItems} pendente(s)
                  {ir.errors.length > 0 ? ` · ${ir.errors[0]}` : ''}
                </p>
              ))}
            </div>
          )}
        </div>
      )}

      {/* Indicators + Editable Grid */}
      {rows.length > 0 && (
        <div className="bg-white border border-slate-200 rounded-lg overflow-hidden">
          {/* Indicators Strip (§11) */}
          <div className="grid grid-cols-2 sm:grid-cols-5 lg:grid-cols-10 divide-y sm:divide-y-0 sm:divide-x divide-slate-200 border-b border-slate-200 bg-slate-50/70 text-[11px]">
            <div className="p-2.5">
              <span className="text-slate-500 block">XMLs selec.</span>
              <strong className="font-mono text-sm text-slate-900 tabular-nums">{selectedFileCount}</strong>
            </div>
            <div className="p-2.5">
              <span className="text-slate-500 block">XMLs proc.</span>
              <strong className="font-mono text-sm text-slate-900 tabular-nums">{invoices.length}</strong>
            </div>
            <div className="p-2.5">
              <span className="text-slate-500 block">NF duplicadas</span>
              <strong
                className={`font-mono text-sm tabular-nums ${
                  evaluatedData.duplicateInvoicesCount > 0 ? 'text-red-700' : 'text-slate-700'
                }`}
              >
                {evaluatedData.duplicateInvoicesCount}
              </strong>
            </div>
            <div className="p-2.5">
              <span className="text-slate-500 block">Total itens</span>
              <strong className="font-mono text-sm text-slate-900 tabular-nums">{rows.length}</strong>
            </div>
            <div className="p-2.5">
              <span className="text-slate-500 block">Identificados</span>
              <strong className="font-mono text-sm text-emerald-700 tabular-nums">
                {evaluatedData.identifiedCount}
              </strong>
            </div>
            <div className="p-2.5">
              <span className="text-slate-500 block">Não identif.</span>
              <strong
                className={`font-mono text-sm tabular-nums ${
                  evaluatedData.unidentifiedCount > 0 ? 'text-red-700' : 'text-slate-700'
                }`}
              >
                {evaluatedData.unidentifiedCount}
              </strong>
            </div>
            <div className="p-2.5">
              <span className="text-slate-500 block">Válidos</span>
              <strong className="font-mono text-sm text-emerald-700 tabular-nums">
                {evaluatedData.validCount}
              </strong>
            </div>
            <div className="p-2.5">
              <span className="text-slate-500 block">Com erro</span>
              <strong
                className={`font-mono text-sm tabular-nums ${
                  evaluatedData.errorCount > 0 ? 'text-red-700' : 'text-slate-700'
                }`}
              >
                {evaluatedData.errorCount}
              </strong>
            </div>
            <div className="p-2.5">
              <span className="text-slate-500 block">Lotes identif.</span>
              <strong className="font-mono text-sm text-blue-700 tabular-nums">
                {evaluatedData.lotsIdentifiedCount}
              </strong>
            </div>
            <div className="p-2.5">
              <span className="text-slate-500 block">Sem validade</span>
              <strong
                className={`font-mono text-sm tabular-nums ${
                  evaluatedData.lotsWithoutExpiryCount > 0 ? 'text-amber-700' : 'text-slate-700'
                }`}
              >
                {evaluatedData.lotsWithoutExpiryCount}
              </strong>
            </div>
          </div>

          {/* Filter Bar */}
          <BulkFilterBar
            filter={statusFilter}
            onChangeFilter={setStatusFilter}
            totalCount={rows.length}
            validCount={evaluatedData.validCount}
            errorCount={evaluatedData.errorCount}
            reviewCount={evaluatedData.reviewCount}
            saveSummary={saveSummary}
            onDismissSummary={() => setSaveSummary(null)}
          />

          {/* Secondary Filter & Quick-Fill Bar */}
          <div className="px-4 py-2.5 border-b border-slate-200 bg-white flex flex-col lg:flex-row lg:items-center justify-between gap-2.5 text-xs">
            <div className="flex flex-wrap items-center gap-2">
              <select
                value={invoiceFilter}
                onChange={(e) => setInvoiceFilter(e.target.value)}
                className="px-2.5 py-1.5 text-xs border border-slate-300 rounded-md bg-white"
              >
                <option value="TODAS">Todas as NFs ({invoices.length})</option>
                {invoices.map((inv) => (
                  <option key={inv.accessKey} value={inv.accessKey}>
                    NF {inv.invoiceNumber} — {inv.issuerName || inv.fileName}
                  </option>
                ))}
              </select>

              <div className="relative w-64">
                <Search className="w-3.5 h-3.5 text-slate-400 absolute left-2.5 top-1/2 -translate-y-1/2" />
                <input
                  value={searchText}
                  onChange={(e) => setSearchText(e.target.value)}
                  placeholder="Filtrar produto, EAN, código, lote..."
                  className="w-full pl-8 pr-3 py-1.5 text-xs border border-slate-300 rounded-md"
                />
              </div>
            </div>

            <div className="flex flex-wrap items-center gap-2">
              <button
                type="button"
                onClick={() => copyFirstFieldToOthers('movementType')}
                className="px-2.5 py-1.5 text-xs font-medium text-slate-700 bg-slate-50 border border-slate-300 hover:bg-slate-100 rounded flex items-center gap-1"
              >
                <Copy className="w-3 h-3" />
                <span>Copiar 1º Tipo</span>
              </button>
              <button
                type="button"
                onClick={() => copyFirstFieldToOthers('stockPool')}
                className="px-2.5 py-1.5 text-xs font-medium text-indigo-800 bg-indigo-50 border border-indigo-200 hover:bg-indigo-100 rounded flex items-center gap-1"
              >
                <Copy className="w-3 h-3" />
                <span>Copiar 1º Estoque</span>
              </button>
              <button
                type="button"
                onClick={() => copyFirstFieldToOthers('positionCode')}
                className="px-2.5 py-1.5 text-xs font-medium text-slate-700 bg-slate-50 border border-slate-300 hover:bg-slate-100 rounded flex items-center gap-1"
              >
                <Copy className="w-3 h-3" />
                <span>Copiar 1º Palete</span>
              </button>
              {direction === 'exit' && (
                <button
                  type="button"
                  onClick={() => copyFirstFieldToOthers('expiryDate')}
                  className="px-2.5 py-1.5 text-xs font-medium text-blue-800 bg-blue-50 border border-blue-200 hover:bg-blue-100 rounded flex items-center gap-1"
                >
                  <Copy className="w-3 h-3" />
                  <span>Copiar 1ª Validade</span>
                </button>
              )}
            </div>
          </div>

          {direction==='entry'&&rows.some(r=>isReturnType(r.movementType))&&<label className="block p-3 text-xs font-semibold bg-amber-50">REFERÊNCIA PADRÃO DA DEVOLUÇÃO (NOTA DE SAÍDA)<input aria-label="REFERÊNCIA PADRÃO DA DEVOLUÇÃO" maxLength={100} className="border rounded p-2 ml-2" value={returnReference} onChange={e=>setReturnReference(e.target.value.toUpperCase())} placeholder="NOTA DE SAÍDA"/></label>}
          {/* Editable Grid with Exact Specification Column Order */}
          <div className="overflow-x-auto">
            <table className="w-full text-xs border-collapse">
              <thead className="bg-slate-50 border-b border-slate-200 text-slate-600">
                {direction === 'entry' ? (
                  <tr>
                    <th className="py-2 px-2 text-center font-semibold w-8">#</th>
                    <th className="py-2 px-2 text-left font-semibold w-28">1. Emissão *</th>
                    <th className="py-2 px-2 text-left font-semibold min-w-[100px]">2. Cód. Prod.</th>
                    <th className="py-2 px-2 text-left font-semibold min-w-[175px]">3. Descrição (XML)</th>
                    {rows.some(r=>isReturnType(r.movementType))&&<th className="p-2 min-w-64">DEVOLUÇÃO</th>}
                    <th className="py-2 px-2 text-left font-semibold w-16">4. Unid.</th>
                    <th className="py-2 px-2 text-right font-semibold w-24">5. Qtd. *</th>
                    <th className="py-2 px-2 text-left font-semibold min-w-[130px]">6. Tipo Ent. *</th>
                    <th className="py-2 px-2 text-left font-semibold min-w-[125px]">Estoque Destino</th>
                    <th className="py-2 px-2 text-left font-semibold w-24">7. Nº Palete</th>
                    <th className="py-2 px-2 text-left font-semibold w-24">8. NF Ent.</th>
                    <th className="py-2 px-2 text-left font-semibold min-w-[125px]">9. EAN</th>
                    <th className="py-2 px-2 text-left font-semibold w-24">10. Lote</th>
                    <th className="py-2 px-2 text-left font-semibold w-28">11. Fabricação</th>
                    <th className="py-2 px-2 text-left font-semibold w-28">12. Vencimento</th>
                    <th className="py-2 px-2 text-left font-semibold min-w-[190px]">Cadastro / Saldo</th>
                    <th className="py-2 px-2 text-left font-semibold min-w-[205px]">Status</th>
                    <th className="py-2 px-2 w-8"></th>
                  </tr>
                ) : (
                  <tr>
                    <th className="py-2 px-2 text-center font-semibold w-8">#</th>
                    <th className="py-2 px-2 text-left font-semibold w-28">1. Emissão *</th>
                    <th className="py-2 px-2 text-left font-semibold min-w-[100px]">2. Cód. Prod.</th>
                    <th className="py-2 px-2 text-left font-semibold min-w-[175px]">3. Descrição (XML)</th>
                    <th className="py-2 px-2 text-left font-semibold w-16">4. Unid.</th>
                    <th className="py-2 px-2 text-right font-semibold w-24">5. Qtd. *</th>
                    <th className="py-2 px-2 text-left font-semibold w-28">6. Vencimento (opcional)</th>
                    <th className="py-2 px-2 text-left font-semibold min-w-[130px]">7. Tipo Saída *</th>
                    <th className="py-2 px-2 text-left font-semibold min-w-[165px]">Retirar do Estoque *</th>
                    <th className="py-2 px-2 text-left font-semibold w-28">8. Nº Palete</th>
                    <th className="py-2 px-2 text-left font-semibold w-24">9. NF Saída</th>
                    <th className="py-2 px-2 text-left font-semibold min-w-[125px]">10. EAN</th>
                    <th className="py-2 px-2 text-left font-semibold w-24">11. Lote</th>
                    <th className="py-2 px-2 text-left font-semibold w-28">12. Fabricação</th>
                    <th className="py-2 px-2 text-left font-semibold min-w-[220px]">FEFO / Lotes Previstos</th>
                    <th className="py-2 px-2 text-left font-semibold min-w-[205px]">Status</th>
                    <th className="py-2 px-2 w-8"></th>
                  </tr>
                )}
              </thead>
              <tbody className="divide-y divide-slate-200">
                {visibleRows.length === 0 ? (
                  <tr>
                    <td colSpan={17} className="py-8 text-center text-slate-500">
                      Nenhum item XML corresponde aos filtros aplicados.
                    </td>
                  </tr>
                ) : (
                  visibleRows.map((ev) => {
                    const r = ev.row;
                    const tone =
                      ev.errors.length > 0
                        ? 'bg-red-50/60'
                        : ev.warnings.length > 0
                        ? 'bg-amber-50/40'
                        : 'bg-emerald-50/20 hover:bg-emerald-50/40';

                    const dateCell = (
                      <td className="p-1">
                        <input
                          value={r.issueDate}
                          onChange={(e) => updateRowField(r.tempId, 'issueDate', e.target.value)}
                          placeholder="DD/MM/AAAA"
                          className="w-full px-2 py-1.5 font-mono border border-slate-200 rounded bg-white"
                        />
                      </td>
                    );
                    const codeCell = (
                      <td className="p-1">
                        <input
                          value={r.xmlProductCode}
                          onChange={(e) => updateRowField(r.tempId, 'xmlProductCode', e.target.value)}
                          className="w-full px-2 py-1.5 font-mono border border-slate-200 rounded bg-white"
                        />
                      </td>
                    );
                    const descCell = (
                      <td className="p-1">
                        <input
                          value={r.xmlDescription}
                          onChange={(e) => updateRowField(r.tempId, 'xmlDescription', e.target.value)}
                          className="w-full px-2 py-1.5 border border-slate-200 rounded bg-white"
                        />
                      </td>
                    );
                    const unitCell = (
                      <td className="p-1">
                        <input
                          value={r.unitUsed}
                          onChange={(e) => updateRowField(r.tempId, 'unitUsed', e.target.value.toUpperCase())}
                          className="w-full px-2 py-1.5 font-mono border border-slate-200 rounded bg-white"
                        />
                      </td>
                    );
                    const qtyCell = (
                      <td className="p-1">
                        <input
                          value={r.originalQty}
                          onChange={(e) => updateRowField(r.tempId, 'originalQty', e.target.value)}
                          className="w-full px-2 py-1.5 font-mono text-right border border-slate-200 rounded bg-white"
                        />
                      </td>
                    );
                    const typeCell = (
                      <td className="p-1">
                        <select
                          value={r.movementType}
                          onChange={(e) => updateRowField(r.tempId, 'movementType', e.target.value)}
                          className={`w-full px-2 py-1.5 border rounded bg-white ${
                            !r.movementType ? 'border-amber-400 text-amber-800 font-medium' : 'border-slate-200'
                          }`}
                        >
                          <option value="">-- Selecione --</option>
                          {movementTypes.map((t) => (
                            <option key={t.id} value={t.name}>
                              {t.name}
                            </option>
                          ))}
                        </select>
                      </td>
                    );
                    const posCell = (
                      <td className="p-1">
                        <div className="space-y-1">
                          <input
                            value={r.positionCode}
                            onChange={(e) => updateRowField(r.tempId, 'positionCode', e.target.value.toUpperCase())}
                            placeholder="Ex: 1, 10"
                            className="w-full px-2 py-1.5 font-mono border border-slate-200 rounded bg-white"
                          />
                          {direction === 'exit' && ev.suggestedPositions.length > 0 && (
                            <div className="flex flex-wrap gap-1">
                              {ev.suggestedPositions.slice(0, 2).map((sp) => (
                                <button
                                  key={sp.positionCode || '__EMPTY__'}
                                  type="button"
                                  onClick={() => updateRowField(r.tempId, 'positionCode', sp.positionCode)}
                                  className={`px-1 py-0.5 text-[10px] font-mono rounded border ${
                                    ev.pos === sp.positionCode
                                      ? 'bg-blue-700 text-white border-blue-700'
                                      : 'bg-white text-slate-700 border-slate-300 hover:border-blue-500'
                                  }`}
                                  title={`Saldo: ${formatQty(sp.qty)} CX · Venc: ${formatDateBR(sp.earliestExpiry)}`}
                                >
                                  {sp.positionCode ? formatPalletLabel(sp.positionCode) : 'Sem palete'} ({formatQty(sp.qty)})
                                </button>
                              ))}
                            </div>
                          )}
                        </div>
                      </td>
                    );
                    const nfCell = (
                      <td className="p-1">
                        <input
                          value={r.invoiceNumber}
                          onChange={(e) => updateRowField(r.tempId, 'invoiceNumber', e.target.value)}
                          className="w-full px-2 py-1.5 font-mono border border-slate-200 rounded bg-white"
                        />
                      </td>
                    );
                    const eanCell = (
                      <td className="p-1">
                        <input
                          value={r.ean}
                          onChange={(e) => updateRowField(r.tempId, 'ean', e.target.value)}
                          placeholder="SEM GTIN"
                          className="w-full px-2 py-1.5 font-mono border border-slate-200 rounded bg-white"
                        />
                      </td>
                    );
                    const lotCell = (
                      <td className="p-1">
                        <input
                          value={r.lotNumber}
                          onChange={(e) => updateRowField(r.tempId, 'lotNumber', e.target.value)}
                          placeholder="Sem lote"
                          className="w-full px-2 py-1.5 font-mono border border-slate-200 rounded bg-white"
                        />
                      </td>
                    );
                    const fabCell = (
                      <td className="p-1">
                        <input
                          value={r.manufactureDate}
                          onChange={(e) => updateRowField(r.tempId, 'manufactureDate', e.target.value)}
                          placeholder="DD/MM/AAAA"
                          className="w-full px-2 py-1.5 font-mono border border-slate-200 rounded bg-white"
                        />
                      </td>
                    );
                    const expCell = (
                      <td className="p-1">
                        <input
                          value={r.expiryDate}
                          onChange={(e) => updateRowField(r.tempId, 'expiryDate', e.target.value)}
                          placeholder={direction === 'exit' ? (ev.fefoPreview[0]?.expiryDate ? formatDateBR(ev.fefoPreview[0].expiryDate) : 'FEFO automático') : 'DD/MM/AAAA'}
                          className="w-full px-2 py-1.5 font-mono border border-slate-200 rounded bg-white"
                        />
                      </td>
                    );

                    const poolCell = (
                      <td className="p-1">
                        <select
                          value={r.stockPool}
                          onChange={(e) =>
                            updateRowField(r.tempId, 'stockPool', e.target.value as StockPool)
                          }
                          className={`w-full px-2 py-1.5 border rounded bg-white text-xs font-medium ${
                            r.stockPool === 'resale'
                              ? 'border-indigo-300 text-indigo-800'
                              : r.stockPool === 'improper'
                              ? 'border-amber-300 text-amber-800'
                              : 'border-slate-200 text-slate-800'
                          }`}
                        >
                          <option value="normal">Estoque Normal</option>
                          <option value="resale">Estoque GDA</option>
                          <option value="improper">Estoque de Impróprios</option>
                        </select>
                      </td>
                    );

                    return (
                      <tr key={r.tempId} className={tone}>
                        <td className="p-1.5 text-center font-mono text-slate-500">{ev.originalIndex + 1}</td>

                        {direction === 'entry' ? (
                          <>
                            {dateCell}
                            {codeCell}
                            {descCell}
                            {direction==='entry'&&rows.some(r=>isReturnType(r.movementType))&&<td className="p-2">{isReturnType(r.movementType)?<ReturnFields value={r} defaultReference={returnReference} label={`ITEM ${ev.originalIndex+1}`} onChange={patch=>setRows(old=>old.map(row=>row.tempId===r.tempId?{...row,...patch}:row))}/>: '—'}</td>}
                            {unitCell}
                            {qtyCell}
                            {typeCell}
                            {poolCell}
                            {posCell}
                            {nfCell}
                            {eanCell}
                            {lotCell}
                            {fabCell}
                            {expCell}
                            <td className="p-1.5">
                              {ev.product ? (
                                <div className="space-y-0.5 max-w-[205px]">
                                  <div className="font-medium text-slate-900 truncate" title={ev.product.name}>
                                    {ev.product.name}
                                  </div>
                                  <div className="font-mono text-[11px] text-blue-700">
                                    {ev.convertedUnits > 0
                                      ? formatBoxesAndUnits(
                                          ev.convertedUnits,
                                          ev.product.qtyPerBox,
                                          ev.product.stockUnit,
                                          ev.product.entryUnit
                                        )
                                      : `Fator: ${formatQty(ev.product.qtyPerBox)}`}
                                  </div>
                                  <button
                                    type="button"
                                    onClick={() => {
                                      setPickerRowId(r.tempId);
                                      setPickerQuery(r.xmlDescription || r.ean || '');
                                    }}
                                    className="text-[11px] text-slate-500 hover:text-blue-700 underline"
                                  >
                                    Trocar produto
                                  </button>
                                </div>
                              ) : (
                                <div className="space-y-1.5">
                                  <div className="text-[11px] font-bold text-red-700 leading-tight">
                                    PRODUTO NÃO CADASTRADO!
                                  </div>
                                  <div className="flex flex-wrap items-center gap-1">
                                    <button
                                      type="button"
                                      onClick={() => setRegisterRowId(r.tempId)}
                                      className="px-2 py-1 text-[11px] font-bold text-white bg-emerald-700 hover:bg-emerald-800 rounded inline-flex items-center gap-1"
                                    >
                                      <PackagePlus className="w-3 h-3" />
                                      <span>CADASTRAR PRODUTO</span>
                                    </button>
                                    <button
                                      type="button"
                                      onClick={() => {
                                        setPickerRowId(r.tempId);
                                        setPickerQuery(r.xmlDescription || r.ean || '');
                                      }}
                                      className="px-2 py-1 text-[11px] font-medium text-blue-700 bg-blue-50 hover:bg-blue-100 border border-blue-200 rounded"
                                    >
                                      Selecionar Produto
                                    </button>
                                  </div>
                                </div>
                              )}
                            </td>
                          </>
                        ) : (
                          <>
                            {dateCell}
                            {codeCell}
                            {descCell}
                            {unitCell}
                            {qtyCell}
                            {expCell}
                            {typeCell}
                            {poolCell}
                            {posCell}
                            {nfCell}
                            {eanCell}
                            {lotCell}
                            {fabCell}
                            <td className="p-1.5">
                              {ev.product ? (
                                <div className="space-y-1 max-w-[235px]">
                                  <div className="flex items-center justify-between gap-1">
                                    <span className="font-medium text-slate-900 truncate" title={ev.product.name}>
                                      {ev.product.name}
                                    </span>
                                    <button
                                      type="button"
                                      onClick={() => {
                                        setPickerRowId(r.tempId);
                                        setPickerQuery(r.xmlDescription || r.ean || '');
                                      }}
                                      className="text-[10px] text-slate-500 hover:text-blue-700 underline shrink-0"
                                    >
                                      Trocar
                                    </button>
                                  </div>
                                  <div className="font-mono text-[11px] text-slate-700">
                                    {ev.convertedUnits > 0
                                      ? `${formatBoxesAndUnits(
                                          ev.convertedUnits,
                                          ev.product.qtyPerBox,
                                          ev.product.stockUnit,
                                          ev.product.entryUnit,
                                          false
                                        )} · `
                                      : ''}
                                    Disp. {ev.pos ? formatPalletLabel(ev.pos) : 'FEFO'} ({getStockPoolShortLabel(ev.pool)}):{' '}
                                    <strong>
                                      {formatBoxesAndUnits(
                                        ev.availableInPosUnits,
                                        ev.product.qtyPerBox,
                                        ev.product.stockUnit,
                                        ev.product.entryUnit,
                                        false
                                      )}
                                    </strong>
                                  </div>
                                  {ev.fefoPreview.length > 0 && (
                                    <div className="space-y-0.5 text-[10px] font-mono text-slate-600">
                                      {ev.fefoPreview.map((fp, idx) => (
                                        <div
                                          key={`${fp.lotId}_${idx}`}
                                          className={fp.isExpired ? 'text-red-700 font-semibold' : ''}
                                        >
                                          • {fp.positionCode ? formatPalletLabel(fp.positionCode) : 'Sem palete'} {fp.lotNumber ? `L:${fp.lotNumber}` : ''}{' '}
                                          V:{formatDateBR(fp.expiryDate)} (
                                          {formatBoxesAndUnits(
                                            fp.qtyUnits,
                                            ev.product!.qtyPerBox,
                                            ev.product!.stockUnit,
                                            ev.product!.entryUnit,
                                            false
                                          )}
                                          ){fp.isExpired ? ' [VENCIDO]' : ''}
                                        </div>
                                      ))}
                                    </div>
                                  )}
                                  {ev.pos && ev.totalProductAvailableUnits > ev.availableInPosUnits && (
                                    <label className="flex items-center gap-1 text-[10px] text-blue-800 cursor-pointer">
                                      <input
                                        type="checkbox"
                                        checked={r.multiPositionFefo}
                                        onChange={(e) =>
                                          updateRowField(r.tempId, 'multiPositionFefo', e.target.checked)
                                        }
                                      />
                                      <span>Dividir FEFO entre paletes</span>
                                    </label>
                                  )}
                                </div>
                              ) : (
                                <button
                                  type="button"
                                  onClick={() => {
                                    setPickerRowId(r.tempId);
                                    setPickerQuery(r.xmlDescription || r.ean || '');
                                  }}
                                  className="px-2 py-1 text-[11px] font-medium text-blue-700 bg-blue-50 hover:bg-blue-100 border border-blue-200 rounded"
                                >
                                  Selecionar Produto
                                </button>
                              )}
                            </td>
                          </>
                        )}

                        <td className="p-1.5">
                          {ev.errors.length > 0 ? (
                            <div className="space-y-1">
                              <span className="text-red-700 font-medium flex items-start gap-1">
                                <AlertTriangle className="w-3.5 h-3.5 shrink-0 mt-0.5" />
                                <span>{ev.errors.join('; ')}</span>
                              </span>
                              <button
                                type="button"
                                onClick={() => setDetailRowId(r.tempId)}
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
                                <span>
                                  Válido (
                                  {ev.identification.identifiedBy === 'ean'
                                    ? 'via EAN'
                                    : ev.identification.identifiedBy === 'manual'
                                    ? 'manual'
                                    : 'via Código'}
                                  )
                                </span>
                              </span>
                              {ev.warnings.length > 0 && (
                                <button
                                  type="button"
                                  onClick={() => setDetailRowId(r.tempId)}
                                  className="text-left text-amber-800 bg-amber-100 hover:bg-amber-200 px-1.5 py-0.5 rounded text-[11px] font-medium block"
                                >
                                  {ev.warnings[0]}
                                  {ev.warnings.length > 1 ? ` (+${ev.warnings.length - 1})` : ''}
                                </button>
                              )}
                            </div>
                          )}
                        </td>

                        <td className="p-1 text-center">
                          <button
                            type="button"
                            onClick={() => setRows((prev) => prev.filter((item) => item.tempId !== r.tempId))}
                            title="Excluir linha antes da confirmação"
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

          {/* Admin Overrides for Exit */}
          {direction === 'exit' && isAdmin && (
            <div className="px-4 py-3 bg-amber-50/70 border-t border-amber-200 space-y-2 text-xs">
              <div className="flex flex-col sm:flex-row sm:items-center gap-2">
                <label className="flex items-center gap-2 font-medium text-amber-900 cursor-pointer shrink-0">
                  <input
                    type="checkbox"
                    checked={allowNegativeOverride}
                    onChange={(e) => setAllowNegativeOverride(e.target.checked)}
                  />
                  <span>Autorização administrativa para saldo negativo</span>
                </label>
                {allowNegativeOverride && (
                  <input
                    value={negativeJustification}
                    onChange={(e) => setNegativeJustification(e.target.value)}
                    placeholder="Justificativa obrigatória para saldo negativo..."
                    className="flex-1 px-3 py-1.5 border border-amber-300 rounded bg-white"
                  />
                )}
              </div>

              <div className="flex flex-col sm:flex-row sm:items-center gap-2">
                <label className="flex items-center gap-2 font-medium text-amber-900 cursor-pointer shrink-0">
                  <input
                    type="checkbox"
                    checked={allowExpiredOverride}
                    onChange={(e) => setAllowExpiredOverride(e.target.checked)}
                  />
                  <span>Autorizar saída de lote vencido (ocorrência auditada)</span>
                </label>
                {allowExpiredOverride && (
                  <input
                    value={expiredJustification}
                    onChange={(e) => setExpiredJustification(e.target.value)}
                    placeholder="Justificativa obrigatória para lote vencido..."
                    className="flex-1 px-3 py-1.5 border border-amber-300 rounded bg-white"
                  />
                )}
              </div>
            </div>
          )}

          {/* Footer Confirmation Action */}
          <div className="p-4 bg-slate-50 border-t border-slate-200 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
            <div className="flex flex-wrap items-center gap-4 text-xs">
              <span className="text-slate-600">
                Total: <strong className="font-mono">{rows.length}</strong>
              </span>
              <span className="text-emerald-700">
                Válidos: <strong className="font-mono">{evaluatedData.validCount}</strong>
              </span>
              <span className={evaluatedData.errorCount > 0 ? 'text-red-700' : 'text-slate-500'}>
                Com erro: <strong className="font-mono">{evaluatedData.errorCount}</strong>
              </span>
              <span className="text-blue-700 font-mono">
                Total válido: <strong>{formatQty(totalBoxesSummary, 4)} CX</strong>
              </span>
            </div>

            <button
              type="button"
              onClick={() => {
                setConfirmModalOpen(true);
              }}
              disabled={confirming || evaluatedData.validCount === 0}
              className="px-5 py-2.5 text-xs font-semibold text-white bg-blue-700 hover:bg-blue-800 rounded-md flex items-center gap-2 disabled:opacity-50"
            >
              <Layers className="w-4 h-4" />
              <span>
                {direction === 'exit'
                  ? `CONFIRMAR SAÍDA XML SEM CONFERÊNCIA (${evaluatedData.validCount})`
                  : `CONFIRMAR E SALVAR MOVIMENTAÇÕES (${evaluatedData.validCount})`}
              </span>
            </button>
          </div>
        </div>
      )}

      {/* Row Details Modal */}
      <ErrorDetailsModal detail={detailPayload} onClose={() => setDetailRowId(null)} />

      {/* Manual Product Reconciliation Modal */}
      {pickerRowId && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/50 p-4">
          <div className="w-full max-w-2xl bg-white rounded-lg border border-slate-200 shadow-2xl overflow-hidden">
            <div className="px-5 py-3.5 border-b border-slate-200 flex items-center justify-between bg-slate-50">
              <h3 className="font-display text-sm font-semibold text-slate-900">
                Conferência Manual — Selecionar Produto Cadastrado
              </h3>
              <button
                type="button"
                onClick={() => setPickerRowId(null)}
                className="p-1 text-slate-400 hover:text-slate-700 rounded"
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
                  placeholder="Buscar por descrição, EAN, código de caixa ou código de saída..."
                  className="w-full pl-9 pr-3 py-2 text-xs border border-slate-300 rounded-md"
                />
              </div>
              <div className="max-h-72 overflow-y-auto border border-slate-200 rounded divide-y divide-slate-100">
                {pickerFilteredProducts.length === 0 ? (
                  <p className="p-4 text-xs text-center text-slate-400">
                    Nenhum produto encontrado. Cadastre o produto na tela de Produtos caso ainda não exista.
                  </p>
                ) : (
                  pickerFilteredProducts.map((p) => (
                    <button
                      key={p.id}
                      type="button"
                      onClick={() => {
                        updateRowField(pickerRowId, 'manualProductId', p.id);
                        setPickerRowId(null);
                      }}
                      className="w-full text-left px-3 py-2.5 hover:bg-blue-50 flex items-center justify-between gap-3 text-xs"
                    >
                      <div className="min-w-0">
                        <p className="font-medium text-slate-900 truncate">{p.name}</p>
                        <p className="font-mono text-[11px] text-slate-500">
                          EAN: {p.ean || '-'} · Ent: {p.entryCode || '-'} · Saí: {p.exitCode || '-'} · Unid:{' '}
                          {p.entryUnit} ({formatQty(p.qtyPerBox)}/{p.stockUnit})
                        </p>
                      </div>
                      <span className="font-mono text-slate-700 shrink-0">
                        {formatQty(p.currentBalance)} CX
                      </span>
                    </button>
                  ))
                )}
              </div>
            </div>
          </div>
        </div>
      )}

      {/* Pre-Confirmation Summary Modal (§13) */}
      {confirmModalOpen && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/50 p-4">
          <div className="w-full max-w-2xl bg-white rounded-lg border border-slate-200 shadow-2xl overflow-hidden">
            <div className="px-5 py-3.5 border-b border-slate-200 flex items-center justify-between bg-slate-50">
              <h3 className="font-display text-sm font-semibold text-slate-900">
                Resumo antes da Confirmação — {direction === 'entry' ? 'Entradas NF-e' : 'Saídas FEFO NF-e'}
              </h3>
              <button
                type="button"
                onClick={() => setConfirmModalOpen(false)}
                className="p-1 text-slate-400 hover:text-slate-700 rounded"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            <div className="p-5 space-y-4 max-h-[70vh] overflow-y-auto text-xs">
              <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
                <div className="p-3 bg-slate-50 border border-slate-200 rounded">
                  <span className="text-slate-500 block">Registros válidos</span>
                  <strong className="font-mono text-base text-emerald-700 tabular-nums">
                    {validEvaluatedRows.length}
                  </strong>
                </div>
                <div className="p-3 bg-slate-50 border border-slate-200 rounded">
                  <span className="text-slate-500 block">Pendentes (com erro)</span>
                  <strong className="font-mono text-base text-amber-700 tabular-nums">
                    {evaluatedData.errorCount}
                  </strong>
                </div>
                <div className="p-3 bg-slate-50 border border-slate-200 rounded">
                  <span className="text-slate-500 block">Volume Total (CX)</span>
                  <strong className="font-mono text-base text-blue-700 tabular-nums">
                    {formatQty(totalBoxesSummary, 4)} CX
                  </strong>
                </div>
                <div className="p-3 bg-slate-50 border border-slate-200 rounded">
                  <span className="text-slate-500 block">Notas envolvidas</span>
                  <strong className="font-mono text-base text-slate-900 tabular-nums">
                    {new Set(validEvaluatedRows.map((ev) => ev.row.accessKey)).size}
                  </strong>
                </div>
              </div>

              {evaluatedData.errorCount > 0 && (
                <div className="p-3 bg-amber-50 border border-amber-200 rounded text-amber-900">
                  Apenas os <strong>{validEvaluatedRows.length}</strong> registro(s) válido(s) serão gravados agora. Os{' '}
                  <strong>{evaluatedData.errorCount}</strong> registro(s) com erro permanecerão na grade para você
                  corrigir em seguida sem perder os dados.
                </div>
              )}

              <div className="border border-slate-200 rounded overflow-hidden">
                <table className="w-full text-[11px]">
                  <thead className="bg-slate-50 border-b border-slate-200 text-slate-600">
                    <tr>
                      <th className="py-2 px-2.5 text-left font-semibold">NF</th>
                      <th className="py-2 px-2.5 text-left font-semibold">Produto</th>
                      <th className="py-2 px-2.5 text-left font-semibold">Palete / Tipo</th>
                      <th className="py-2 px-2.5 text-right font-semibold">Qtd. Conv.</th>
                      <th className="py-2 px-2.5 text-left font-semibold">
                        {direction === 'entry' ? 'Lote / Validade' : 'Lotes FEFO Previstos'}
                      </th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-100">
                    {validEvaluatedRows.slice(0, 50).map((ev) => (
                      <tr key={ev.row.tempId}>
                        <td className="py-1.5 px-2.5 font-mono">{ev.row.invoiceNumber}</td>
                        <td className="py-1.5 px-2.5 font-medium text-slate-900">{ev.product?.name}</td>
                        <td className="py-1.5 px-2.5 font-mono">
                          {formatPalletLabel(ev.pos)} · {ev.row.movementType}
                          <span
                            className={`block text-[10px] font-sans font-semibold ${
                              ev.pool === 'improper'
                                ? 'text-amber-700'
                                : ev.pool === 'resale'
                                ? 'text-indigo-700'
                                : 'text-slate-600'
                            }`}
                          >
                            Estoque: {getStockPoolShortLabel(ev.pool)}
                          </span>
                        </td>
                        <td className="py-1.5 px-2.5 text-right font-mono font-semibold tabular-nums whitespace-nowrap">
                          {ev.product
                            ? formatBoxesAndUnits(
                                ev.convertedUnits,
                                ev.product.qtyPerBox,
                                ev.product.stockUnit,
                                ev.product.entryUnit
                              )
                            : `${formatQty(ev.convertedQty, 4)} CX`}
                        </td>
                        <td className="py-1.5 px-2.5 font-mono">
                          {direction === 'entry'
                            ? `${ev.row.lotNumber || '-'} · ${ev.row.expiryDate || 'Sem val.'}`
                            : ev.fefoPreview.length > 0
                            ? ev.fefoPreview
                                .map(
                                  (f) =>
                                    `${formatPalletLabel(f.positionCode)}(${formatBoxesAndUnits(
                                      f.qtyUnits,
                                      ev.product?.qtyPerBox ?? 1,
                                      ev.product?.stockUnit || 'CX',
                                      ev.product?.entryUnit || 'UN',
                                      false
                                    )} · V:${formatDateBR(f.expiryDate)})`
                                )
                                .join(' + ')
                            : 'Autorizado saldo neg.'}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
                {validEvaluatedRows.length > 50 && (
                  <p className="p-2 text-[11px] text-slate-500 bg-slate-50 border-t border-slate-200">
                    Exibindo os primeiros 50 de {validEvaluatedRows.length} itens válidos.
                  </p>
                )}
              </div>
            </div>

            <div className="px-5 py-3 bg-slate-50 border-t border-slate-200 flex items-center justify-end gap-2">
              <button
                type="button"
                onClick={() => setConfirmModalOpen(false)}
                className="px-4 py-2 text-xs font-medium text-slate-700 bg-white border border-slate-300 rounded-md hover:bg-slate-50"
              >
                Voltar e Conferir
              </button>
              <button
                type="button"
                onClick={handleConfirmMovements}
                disabled={confirming}
                className="px-4 py-2 text-xs font-semibold text-white bg-blue-700 hover:bg-blue-800 rounded-md flex items-center gap-1.5 disabled:opacity-60"
              >
                <span>{confirming ? 'Confirmando...' : 'Confirmar e Gravar Estoque'}</span>
                <ArrowRight className="w-3.5 h-3.5" />
              </button>
            </div>
          </div>
        </div>
      )}
      {/* Inline Quick Product Registration Modal (Entry XML only) */}
      {direction === 'entry' && (
        <QuickProductRegisterModal
          open={Boolean(registerRowId && registerTargetRow)}
          initialValues={
            registerTargetRow
              ? {
                  entryCode: registerTargetRow.xmlProductCode,
                  name: registerTargetRow.xmlDescription,
                  ean: registerTargetRow.ean,
                  entryUnit: registerTargetRow.unitUsed || 'UN',
                }
              : null
          }
          products={products}
          categories={categories}
          units={units}
          onClose={() => setRegisterRowId(null)}
          onCreated={(newProd) => {
            onProductRegistered?.(newProd);
            if (registerRowId) {
              bindRegisteredOrExistingProduct(registerRowId, newProd);
            }
            setRegisterRowId(null);
          }}
          onLinkExisting={(existingProd) => {
            if (registerRowId) {
              bindRegisteredOrExistingProduct(registerRowId, existingProd);
            }
            setRegisterRowId(null);
          }}
        />
      )}
    </div>
  );
}
