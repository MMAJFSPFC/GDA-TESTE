export type UserRole = 'admin' | 'operador' | 'consulta' | 'conferente';

export interface User {
  id: string;
  name: string;
  email: string;
  role: UserRole;
  active: boolean;
  createdAt: string;
}

export interface Product {
  pricePerUnit?:number|null;
  pricePerBox?:number|null;
  id: string;
  entryCode: string;
  exitCode: string;
  ean: string;
  name: string;
  category: string;
  entryUnit: string;
  stockUnit: string;
  qtyPerBox: number;
  minStock: number;
  status: 'Ativo' | 'Inativo';
  createdAt: string;
  updatedAt: string;
}

export type StockPool = 'normal' | 'improper' | 'resale';

export interface EntryTypeBalanceItem {
  entryType: string;
  stockPool: StockPool;
  remainingQtyBoxes: number;
  remainingQtyUnits: number;
}

export interface StockSummaryItem extends Product {
  totalEntries: number;
  totalExits: number;
  currentBalance: number;
  improperBalance: number;
  resaleBalance: number;
  totalEntriesUnits?: number;
  totalExitsUnits?: number;
  currentBalanceUnits?: number;
  improperBalanceUnits?: number;
  resaleBalanceUnits?: number;
  entryTypeBalances?: EntryTypeBalanceItem[];
  nearestExpiryDate?: string;
  expiryDates?: string[];
  situation:
    | 'Estoque normal'
    | 'Abaixo do estoque mínimo'
    | 'Sem estoque'
    | 'Saldo negativo / divergência';
}

export interface StockLot {
  id: string;
  productId: string;
  productName?: string;
  entryCode?: string;
  exitCode?: string;
  ean?: string;
  category?: string;
  entryUnit?: string;
  stockUnit?: string;
  qtyPerBox?: number;
  positionCode: string;
  stockPool: StockPool;
  entryType?: string;
  lotNumber?: string;
  manufactureDate?: string; // YYYY-MM-DD or ''
  expiryDate: string; // YYYY-MM-DD or ''
  invoiceNumber: string;
  entryId: string;
  initialQtyBoxes: number;
  remainingQtyBoxes: number;
  initialQtyUnits?: number;
  remainingQtyUnits?: number;
  createdAt: string;
  daysUntilExpiry?: number | null;
}

export interface MovementEditHistoryItem {
  editedAt: string;
  editedBy: string;
  editedById?: string;
  mode: 'adjust' | 'full';
  reason?: string;
  before: Record<string, unknown>;
  after: Record<string, unknown>;
}

export interface EntryRecord extends Partial<import('../../shared/returns.ts').ReturnInfo> {
  registeredDate?: string;
  id: string;
  clientRequestId?: string;
  entryDate: string;
  productId: string;
  entryCodeSnapshot: string;
  eanSnapshot?: string;
  productNameSnapshot: string;
  originalQty: number;
  unitUsed: string;
  conversionFactor: number;
  convertedQty: number;
  convertedUnits?: number;
  lotNumber?: string;
  manufactureDate?: string;
  expiryDate: string;
  entryType: string;
  stockPool: StockPool;
  positionCode: string;
  invoiceNumber: string;
  xmlImportId?: string;
  accessKey?: string;
  xmlProductCode?: string;
  notes: string;
  entryModality?: 'direta' | 'conferencia';
  conferenceStatus?: string;
  conferenceId?: string;
  status: 'Confirmada' | 'Estornada';
  reversalReason?: string;
  reversedBy?: string;
  reversedAt?: string;
  isEdited?: boolean;
  editedAt?: string;
  editedBy?: string;
  editedById?: string;
  editCount?: number;
  lastEditReason?: string;
  editHistory?: MovementEditHistoryItem[];
  updatedAt?: string;
  userId: string;
  userName: string;
  createdAt: string;
}

export interface LotAllocation {
  lotId: string | null;
  lotNumber?: string;
  positionCode: string;
  expiryDate: string;
  qtyBoxes: number;
  qtyUnits?: number;
  entryType?: string;
  isDeficit?: boolean;
}

export interface ExitRecord {
  registeredDate?: string;
  id: string;
  clientRequestId?: string;
  exitDate: string;
  productId: string;
  exitCodeSnapshot: string;
  eanSnapshot?: string;
  productNameSnapshot: string;
  originalQty: number;
  unitUsed: string;
  conversionFactor: number;
  convertedQty: number;
  convertedUnits?: number;
  lotNumber?: string;
  manufactureDate?: string;
  expiryDate: string;
  lotAllocations: LotAllocation[];
  exitType: string;
  stockPool: StockPool;
  positionCode: string;
  invoiceNumber: string;
  xmlImportId?: string;
  accessKey?: string;
  xmlProductCode?: string;
  notes: string;
  loadNumber?: string;
  exitModality?: 'direta' | 'conferencia' | 'xml_sem_conferencia' | 'manual';
  conferenceId?: string;
  nfQtySnapshot?: number;
  countedQtySnapshot?: number;
  negativeAuthorized: boolean;
  negativeJustification?: string;
  status: 'Confirmada' | 'Estornada';
  reversalReason?: string;
  reversedBy?: string;
  reversedAt?: string;
  isEdited?: boolean;
  editedAt?: string;
  editedBy?: string;
  editedById?: string;
  editCount?: number;
  lastEditReason?: string;
  editHistory?: MovementEditHistoryItem[];
  updatedAt?: string;
  userId: string;
  userName: string;
  createdAt: string;
}

export interface XmlImportSummary {
  id: string;
  direction: 'entry' | 'exit';
  fileName: string;
  accessKey: string;
  invoiceNumber: string;
  series: string;
  issueDate: string;
  issuerName: string;
  issuerDoc: string;
  recipientName: string;
  recipientDoc: string;
  xmlSha256: string;
  totalItems: number;
  processedItems: number;
  pendingItems: number;
  lotsRegistered: number;
  status: 'Confirmada' | 'Parcial' | 'Estornada' | 'Erro';
  resultSummary: string;
  loadNumber?: string;
  exitModality?: string;
  userId: string;
  userName: string;
  importedAt: string;
}

export interface XmlInvoiceItemRecord {
  id: string;
  xmlImportId: string;
  accessKey: string;
  invoiceNumber: string;
  direction: 'entry' | 'exit';
  itemIndex: number;
  xmlProductCode: string;
  xmlDescription: string;
  xmlEan: string;
  productId: string;
  productName: string;
  originalQty: number;
  unitUsed: string;
  conversionFactor: number;
  convertedQty: number;
  convertedUnits?: number;
  lotNumber: string;
  manufactureDate: string;
  expiryDate: string;
  positionCode: string;
  movementType: string;
  stockPool?: StockPool;
  movementId: string;
  status: string;
  liveMovementStatus?: string;
  createdAt: string;
}

export interface XmlLotTrackingRecord {
  id: string;
  stockLotId: string;
  productId: string;
  direction: 'entry' | 'exit';
  movementId: string;
  accessKey: string;
  invoiceNumber: string;
  lotNumber: string;
  manufactureDate: string;
  expiryDate: string;
  positionCode: string;
  qtyBoxes: number;
  qtyUnits?: number;
  userId: string;
  userName: string;
  createdAt: string;
}

export interface WarehouseStreet {
  code: string;
  name: string;
  sides: string;
  positionsPerSide: number;
}

export interface WarehousePosition {
  code: string;
  streetCode: string;
  streetName?: string;
  side: 'E' | 'D';
  number: number;
  status: 'Livre' | 'Ocupada' | 'Verificar';
  statusNote: string;
  updatedAt: string;
  totalBoxes: number;
  improperBoxes: number;
  resaleBoxes: number;
  totalUnits?: number;
  improperUnits?: number;
  resaleUnits?: number;
  productsSummary: Array<{
    productId: string;
    productName: string;
    entryCode: string;
    exitCode: string;
    qtyBoxes: number;
    qtyUnits?: number;
    qtyPerBox?: number;
    entryUnit?: string;
    stockUnit?: string;
    stockPool: StockPool;
    earliestExpiry: string;
  }>;
}

export interface CategoryItem {
  id: string;
  name: string;
  description: string;
  active: boolean;
}

export interface UnitItem {
  id: string;
  code: string;
  name: string;
  active: boolean;
}

export interface MovementTypeItem {
  id: string;
  direction: 'entry' | 'exit';
  name: string;
  stockPool: StockPool;
  active: boolean;
}

export interface SystemSettings {
  expiryAlert1: number;
  expiryAlert2: number;
  expiryAlert3: number;
  defaultStockUnit: string;
  warehouseName: string;
}

export interface AuditLogItem {
  id: string;
  timestamp: string;
  userId: string;
  userName: string;
  operationType: string;
  entityType: string;
  entityId: string;
  productName: string;
  originalQty: number | null;
  unitUsed: string;
  convertedQty: number | null;
  positionCode: string;
  invoiceNumber: string;
  details: string;
  beforeData?: Record<string, unknown>;
  afterData?: Record<string, unknown>;
}

export interface DashboardData {
  kpis: {
    totalProducts: number;
    productsWithStock: number;
    productsWithoutStock: number;
    productsBelowMin: number;
    totalStockBoxes: number;
    totalPositions: number;
    occupiedPositions: number;
    freePositions: number;
    verifyPositions: number;
    occupancyPercent: number;
    activePalletsCount?: number;
    expiringSoonCount: number;
    expiredCount: number;
    entriesInPeriodQty: number;
    exitsInPeriodQty: number;
    improperStockBoxes: number;
    resaleStockBoxes: number;
    totalStockUnits?: number;
    improperStockUnits?: number;
    resaleStockUnits?: number;
  };
  charts: {
    movementsByDay: Array<{ date: string; label: string; entries: number; exits: number }>;
    topMovedProducts: Array<{ name: string; entries: number; exits: number; total: number }>;
    occupancyByStreet: Array<{ street: string; occupied: number; free: number; verify: number }>;
  };
  recentMovements: Array<{
    id: string;
    direction: 'Entrada' | 'Saída';
    date: string;
    createdAt: string;
    productName: string;
    code: string;
    originalQty: number;
    unitUsed: string;
    convertedQty: number;
    convertedUnits?: number;
    type: string;
    stockPool: StockPool;
    positionCode: string;
    invoiceNumber: string;
    status: 'Confirmada' | 'Estornada';
    userName: string;
  }>;
}

export interface BarcodeSessionSummary {
  id: string;
  direction: 'entry' | 'exit';
  status: 'Aberta' | 'Confirmada' | 'Parcial' | 'Cancelada';
  defaultMovementType: string;
  defaultPositionCode: string;
  notes: string;
  totalScans: number;
  confirmedScans: number;
  pendingScans: number;
  userId: string;
  userName: string;
  createdAt: string;
  confirmedAt: string;
}

export interface BarcodeSessionItemRecord {
  id: string;
  sessionId: string;
  clientRequestId: string;
  scanOrder: number;
  scannedEan: string;
  productId: string;
  productCodeSnapshot: string;
  descriptionSnapshot: string;
  isRegistered: boolean;
  originalQty: number;
  unitUsed: string;
  conversionFactor: number;
  convertedQty: number;
  convertedUnits?: number;
  positionCode: string;
  movementType: string;
  stockPool?: StockPool;
  expiryDate: string;
  lotNumber: string;
  status: 'Pendente' | 'Confirmada' | 'Erro';
  movementId: string;
  errorMessage: string;
  userId: string;
  userName: string;
  scannedAt: string;
}

export interface InventoryCountSummary {
  id: string;
  name: string;
  status: 'Em andamento' | 'Finalizada';
  referenceAt: string;
  notes: string;
  userId: string;
  userName: string;
  startedAt: string;
  finishedAt: string;
  updatedAt: string;
  totalScans?: number;
  totalCountedBoxes?: number;
  unregisteredScans?: number;
}

export interface InventoryCountItemRecord {
  id: string;
  countId: string;
  scanOrder: number;
  scannedEan: string;
  productId: string;
  productCodeSnapshot: string;
  descriptionSnapshot: string;
  isRegistered: boolean;
  originalQty: number;
  unitUsed: string;
  conversionFactor: number;
  convertedQty: number;
  positionCode: string;
  userId: string;
  userName: string;
  scannedAt: string;
}

export type DivergenceStatus =
  | 'Conferido'
  | 'Falta no estoque'
  | 'Sobra no estoque'
  | 'Não cadastrado'
  | 'Não contado';

export interface DivergenceReportRow {
  rowKey: string;
  productId: string;
  entryCode: string;
  exitCode: string;
  ean: string;
  description: string;
  positionCode: string;
  systemQty: number;
  liveSystemQty: number;
  countedQty: number;
  difference: number;
  situation: DivergenceStatus;
  isRegistered: boolean;
  alreadyAdjusted: boolean;
  adjustmentReason?: string;
}

export interface StockAdjustmentRecord {
  id: string;
  countId: string;
  productId: string;
  productName: string;
  positionCode: string;
  systemQtyBefore: number;
  countedQty: number;
  differenceQty: number;
  adjustmentDirection: 'entry' | 'exit';
  movementId: string;
  reason: string;
  userId: string;
  userName: string;
  createdAt: string;
}

export interface PalletMapItem {
  lotId: string;
  palletNumber: string;
  productId: string;
  entryCode: string;
  exitCode: string;
  ean: string;
  productName: string;
  category: string;
  entryUnit: string;
  stockUnit: string;
  qtyPerBox: number;
  remainingQtyBoxes: number;
  remainingQtyUnits: number;
  lotNumber: string;
  manufactureDate: string;
  expiryDate: string;
  invoiceNumber: string;
  entryType: string;
  stockPool: StockPool;
  entryId: string;
  createdAt: string;
}

export interface PalletMapCard {
  palletNumber: string;
  displayLabel: string;
  totalBoxes: number;
  totalUnits: number;
  normalBoxes: number;
  normalUnits: number;
  resaleBoxes: number;
  resaleUnits: number;
  improperBoxes: number;
  improperUnits: number;
  productCount: number;
  lotCount: number;
  poolsPresent: StockPool[];
  categories: string[];
  nearestExpiryDate: string;
  items: PalletMapItem[];
}

export interface PalletsMapResponse {
  pallets: PalletMapCard[];
  categories: string[];
  summary: {
    activePalletsCount: number;
    totalActiveLots: number;
    totalBoxes: number;
    totalUnits: number;
    normalBoxes: number;
    resaleBoxes: number;
    improperBoxes: number;
    itemsWithoutPalletCount: number;
  };
}

export type EntryConferenceStatus =
  | 'AGUARDANDO CONFERÊNCIA'
  | 'EM CONFERÊNCIA'
  | 'AGUARDANDO RECONFERÊNCIA'
  | 'PENDENTE DE RESOLUÇÃO'
  | 'CONCLUÍDA';

export interface EntryConferenceScanLog {
  scanId: string;
  phase: 'conferencia' | 'reconferencia';
  mode: 'add' | 'set';
  scannedCode: string;
  qty: number;
  unitUsed: string;
  units: number;
  positionCode: string;
  userId: string;
  userName: string;
  scannedAt: string;
}

export interface EntryConferenceCountedLot {
  lotId: string;
  qty: number;
  unitUsed: string;
  convertedUnits: number;
  convertedBoxes: number;
  expiryDate: string;
  lotNumber: string;
  positionCode: string;
  userId: string;
  userName: string;
  scannedAt: string;
}

export interface EntryConferenceItem {
  returnInfo?: import('../../shared/returns.ts').ReturnInfo;
  itemId: string;
  itemIndex: number;
  nItem: number;
  lotIndex: number;
  productId: string;
  entryCode: string;
  ean: string;
  xmlEan: string;
  xmlProductCode: string;
  productName: string;
  xmlDescription: string;
  entryUnit: string;
  stockUnit: string;
  qtyPerBox: number;
  xmlUnit: string;
  xmlQty?: number;
  xmlConversionFactor?: number;
  xmlConvertedQty?: number;
  xmlConvertedUnits?: number;
  diffUnits?: number;
  lotNumber: string;
  manufactureDate: string;
  expiryDate: string;
  positionCode: string;
  countedQty: number;
  countedUnit: string;
  countedBoxes: number;
  countedUnits: number;
  countedLots?: EntryConferenceCountedLot[];
  conferred?: boolean;
  firstConferenceQty: number | null;
  firstConferenceUnits: number | null;
  reconferenceQty: number | null;
  reconferenceUnits: number | null;
  scans: EntryConferenceScanLog[];
  divergent: boolean;
  resolutionChoice?: 'xml' | 'conferente' | null;
  resolutionNote?: string;
  approvedQty?: number | null;
  approvedUnit?: string;
  approvedBoxes?: number | null;
  approvedUnits?: number | null;
  resolvedById?: string;
  resolvedByName?: string;
  resolvedAt?: string;
  invoiceNumber?: string;
  accessKey?: string;
  issueDate?: string;
  supplierName?: string;
  series?: string;
  fileName?: string;
}

export interface EntryConferenceHistoryEvent {
  eventId: string;
  type: string;
  statusBefore: string;
  statusAfter: string;
  userId: string;
  userName: string;
  timestamp: string;
  message: string;
}

export interface EntryConferenceSummary {
  id: string;
  modality: 'conferencia';
  status: EntryConferenceStatus;
  pendingFlag: 'FALTA CONFERÊNCIA' | '';
  invoiceNumber: string;
  series: string;
  accessKey: string;
  issueDate: string;
  supplierName: string;
  fileName: string;
  stockPool: StockPool;
  stockPoolLabel: string;
  entryType: string;
  defaultPositionCode: string;
  itemsCount: number;
  countedItemsCount: number;
  divergentCount: number;
  createdByName: string;
  createdAt: string;
  updatedAt: string;
  conferenceStartedByName: string;
  firstConferenceFinishedByName: string;
  reconferenceFinishedByName: string;
  resolvedByName: string;
  resolvedAt: string;
  committed: boolean;
  committedAt: string;
  blindMode: boolean;
  sourceType?: 'xml' | 'multi_xml' | 'excel';
  invoicesCount?: number;
}

export interface EntryConferenceDetail extends EntryConferenceSummary {
  supplierDoc: string;
  recipientName: string;
  recipientDoc: string;
  notes: string;
  items: EntryConferenceItem[];
  history: EntryConferenceHistoryEvent[];
  createdById: string;
  conferenceStartedAt: string;
  conferenceStartedById: string;
  firstConferenceFinishedAt: string;
  firstConferenceFinishedById: string;
  reconferenceFinishedAt: string;
  reconferenceFinishedById: string;
  resolvedById: string;
  committedById: string;
  committedByName: string;
  committedEntryIds: string[];
}

export interface EntryConferenceCounts {
  awaitingConference: number;
  inConference: number;
  awaitingReconference: number;
  pendingResolution: number;
  completed: number;
  queueTotal: number;
}

export type ExitConferenceStatus =
  | 'AGUARDANDO CONFERÊNCIA'
  | 'EM CONFERÊNCIA'
  | 'CONCLUÍDA';

export type ExitConferenceItemStatus =
  | 'PENDENTE'
  | 'FALTAM'
  | 'EXCESSO'
  | 'CONFERIDO';

export interface ExitConferenceScanLog {
  scanId: string;
  mode: 'scan' | 'adjust' | 'undo';
  scannedCode: string;
  qty: number;
  unitUsed: string;
  deltaUnits: number;
  beforeUnits: number;
  afterUnits: number;
  expiryDate?: string;
  reason?: string;
  undoesScanId?: string;
  undone?: boolean;
  userId: string;
  userName: string;
  scannedAt: string;
}

export interface ExitConferenceInvoiceMeta {
  invoiceKey: string;
  fileName: string;
  xmlSha256: string;
  accessKey: string;
  invoiceNumber: string;
  series: string;
  issueDate: string;
  issuerName: string;
  issuerDoc: string;
  recipientName: string;
  recipientDoc: string;
  addedAt: string;
  addedByName: string;
}

export interface ExitConferenceItemEditLog {
  editedAt: string;
  editedBy: string;
  editedById: string;
  changes: Record<string, { before: unknown; after: unknown }>;
}

export interface ExitConferenceItem {
  itemId: string;
  itemIndex: number;
  nItem: number;
  source: 'xml' | 'manual';
  invoiceKey: string;
  invoiceNumber: string;
  accessKey: string;
  issueDate: string;
  recipientName: string;
  fileName: string;
  productId: string;
  entryCode: string;
  exitCode: string;
  ean: string;
  xmlProductCode: string;
  productName: string;
  xmlDescription: string;
  entryUnit: string;
  stockUnit: string;
  qtyPerBox: number;
  xmlUnit: string;
  xmlQty: number;
  nfConversionFactor: number;
  nfConvertedQty: number;
  nfConvertedUnits: number;
  originalXmlProductCode: string;
  originalXmlDescription: string;
  originalXmlEan: string;
  originalXmlUnit: string;
  originalXmlQty: number;
  edited?: boolean;
  editHistory?: ExitConferenceItemEditLog[];
  lotNumber: string;
  manufactureDate: string;
  expiryDate: string;
  exitType: string;
  stockPool: StockPool;
  positionCode: string;
  countedQty: number;
  countedBoxes: number;
  countedUnits: number;
  remainingQty: number;
  remainingUnits: number;
  excessQty: number;
  excessUnits: number;
  status: ExitConferenceItemStatus;
  scans: ExitConferenceScanLog[];
}

export interface ExitConferenceHistoryEvent {
  eventId: string;
  type: string;
  statusBefore: string;
  statusAfter: string;
  userId: string;
  userName: string;
  timestamp: string;
  message: string;
}

export interface ExitConferenceInvoiceSummary {
  invoiceKey: string;
  invoiceNumber: string;
  accessKey: string;
  issueDate: string;
  recipientName: string;
  fileName: string;
  isManual: boolean;
  totalItems: number;
  conferidosCount: number;
  pendentesCount: number;
  faltandoCount: number;
  excessoCount: number;
  allConferido: boolean;
}

export interface ExitConferenceFinalizationSummary {
  totalInvoices: number;
  totalItems: number;
  conferidosCount: number;
  pendentesCount: number;
  faltandoCount: number;
  excessoCount: number;
  canFinalize: boolean;
  blockingItems: Array<{
    itemId: string;
    invoiceNumber: string;
    productName: string;
    xmlProductCode: string;
    ean: string;
    xmlUnit: string;
    nfQty: number;
    countedQty: number;
    status: ExitConferenceItemStatus;
    remainingQty: number;
    excessQty: number;
  }>;
}

export interface ExitConferenceUnexpectedScanLog {
  id: string;
  scannedCode: string;
  catalogProductId?: string;
  catalogProductName?: string;
  catalogEntryCode?: string;
  userId: string;
  userName: string;
  scannedAt: string;
}

export interface ExitConferenceSummary {
  id: string;
  loadNumber: string;
  modality: 'conferencia';
  status: ExitConferenceStatus;
  invoiceNumbers: string[];
  invoiceNumberLabel: string;
  invoicesCount: number;
  itemsCount: number;
  conferidosCount: number;
  pendentesCount: number;
  faltandoCount: number;
  excessoCount: number;
  unexpectedScansCount?: number;
  hasDivergence: boolean;
  canFinalize: boolean;
  defaultExitType: string;
  defaultStockPool: StockPool;
  defaultPositionCode: string;
  createdByName: string;
  createdAt: string;
  updatedAt: string;
  committed: boolean;
  committedAt: string;
  committedByName: string;
}

export interface ExitConferenceDetail extends ExitConferenceSummary {
  notes: string;
  invoices: ExitConferenceInvoiceMeta[];
  invoicesSummary: ExitConferenceInvoiceSummary[];
  items: ExitConferenceItem[];
  unexpectedScans?: ExitConferenceUnexpectedScanLog[];
  history: ExitConferenceHistoryEvent[];
  summary: ExitConferenceFinalizationSummary;
  createdById: string;
  committedById: string;
  committedExitIds: string[];
}

export interface ExitConferenceCounts {
  awaitingConference: number;
  inConference: number;
  withDivergence: number;
  readyToFinalize: number;
  completed: number;
  queueTotal: number;
}




