import crypto from 'node:crypto';
import { store as adminDb, ensureSchema, isMemoryStore } from './postgresDocumentStore.ts';
import type { DocumentData, Transaction, WriteBatch } from './postgresDocumentStore.ts';
import type * as Store from './postgresDocumentStore.ts';

export const db = adminDb;

export const COLLECTIONS = {
  users: 'users',
  sessions: 'sessions',
  categories: 'categories',
  units: 'units',
  movementTypes: 'movement_types',
  streets: 'streets',
  warehousePositions: 'warehouse_positions',
  products: 'products',
  stockBalances: 'stock_balances',
  categoryStockBalances: 'category_stock_balances',
  stockLots: 'stock_lots',
  entries: 'entries',
  exits: 'exits',
  settings: 'settings',
  auditLogs: 'audit_logs',
  xmlImports: 'xml_imports',
  importedInvoices: 'imported_invoices',
  invoiceItems: 'invoice_items',
  lotTracking: 'lot_tracking',
  barcodeSessions: 'barcode_sessions',
  barcodeSessionItems: 'barcode_session_items',
  inventoryCounts: 'inventory_counts',
  inventoryCountItems: 'inventory_count_items',
  stockAdjustments: 'stock_adjustments',
  entryConferences: 'entry_conferences',
  exitConferences: 'exit_conferences',
  loadInvoices: 'load_invoices',
} as const;

export const UNITS_EPSILON = 1e-6;

export function roundBoxes(val: number): number {
  return Math.round(val * 10000) / 10000;
}

export function roundUnits(val: number): number {
  if (!Number.isFinite(val)) return 0;
  const rounded = Math.round(val * 1_000_000) / 1_000_000;
  if (Math.abs(rounded - Math.round(rounded)) < 1e-5) {
    return Math.round(rounded);
  }
  return rounded;
}

export function roundUnitsToBoxes(units: number, qtyPerBox: number): number {
  const safePerBox = Number.isFinite(qtyPerBox) && qtyPerBox > 0 ? qtyPerBox : 1;
  if (Math.abs(units) <= UNITS_EPSILON) return 0;
  return roundBoxes(units / safePerBox);
}

export function computeMovementUnitsAndBoxes(
  originalQty: number,
  unitUsed: string,
  stockUnit: string,
  qtyPerBox: number
): { conversionFactor: number; convertedUnits: number; convertedQty: number } {
  const safePerBox = Number.isFinite(qtyPerBox) && qtyPerBox > 0 ? qtyPerBox : 1;
  const safeUsed = String(unitUsed || '').trim().toUpperCase();
  const safeStock = String(stockUnit || 'CX').trim().toUpperCase() || 'CX';
  const isStockUnit = safeUsed === safeStock;
  const conversionFactor = isStockUnit ? 1 : safePerBox;
  const convertedUnits = isStockUnit
    ? roundUnits(originalQty * safePerBox)
    : roundUnits(originalQty);
  const convertedQty = roundUnitsToBoxes(convertedUnits, safePerBox);
  return { conversionFactor, convertedUnits, convertedQty };
}

export function getDocUnits(storedUnits: unknown, storedBoxes: unknown, qtyPerBox: number): number {
  if (storedUnits !== undefined && storedUnits !== null && storedUnits !== '' && Number.isFinite(Number(storedUnits))) {
    return roundUnits(Number(storedUnits));
  }
  const safePerBox = Number.isFinite(qtyPerBox) && qtyPerBox > 0 ? qtyPerBox : 1;
  return roundUnits(Number(storedBoxes ?? 0) * safePerBox);
}

export function normalizePos(code: string): string {
  const raw = String(code ?? '')
    .trim()
    .toUpperCase()
    .replace(/\//g, '')
    .replace(/\s+/g, ' ');
  if (!raw) return '';
  const stripped = raw.replace(/^PALETE[\s\-:#]+/, '').trim();
  const value = stripped || raw;
  return value.replace(/\s+/g, ' ').slice(0, 40);
}

export function hashPassword(password: string): string {
  const salt = crypto.randomBytes(16).toString('hex');
  const derived = crypto.scryptSync(password, salt, 64).toString('hex');
  return `${salt}:${derived}`;
}

export function verifyPassword(password: string, storedHash: string): boolean {
  const parts = storedHash.split(':');
  if (parts.length !== 2) return false;
  const [salt, keyHex] = parts;
  const keyBuf = Buffer.from(keyHex, 'hex');
  const derivedBuf = crypto.scryptSync(password, salt, 64);
  if (keyBuf.length !== derivedBuf.length) return false;
  return crypto.timingSafeEqual(keyBuf, derivedBuf);
}

export function isDatabaseConnectionError(err: unknown): boolean {
  const code = String((err as { code?: string })?.code || '');
  return code.startsWith('08') || ['57P01','57P02','57P03','53300','ECONNREFUSED','ENOTFOUND','ETIMEDOUT','EAI_AGAIN'].includes(code);
}

export async function commitInChunks(
  operations: Array<(batch: WriteBatch) => void>,
  chunkSize = 400
): Promise<void> {
  for (let i = 0; i < operations.length; i += chunkSize) {
    const batch = adminDb.batch();
    const slice = operations.slice(i, i + chunkSize);
    for (const op of slice) {
      op(batch);
    }
    await batch.commit();
  }
}

export async function getAllDocs<T = DocumentData>(collectionName: string): Promise<Array<T & { _docId: string }>> {
  const snap = await adminDb.collection(collectionName).get();
  return snap.docs.map((d) => ({ ...(d.data() as T), _docId: d.id }));
}

export async function getDocById<T = DocumentData>(
  collectionName: string,
  docId: string
): Promise<(T & { _docId: string }) | null> {
  const snap = await adminDb.collection(collectionName).doc(docId).get();
  if (!snap.exists) return null;
  return { ...(snap.data() as T), _docId: snap.id };
}

export async function getDocsWhere<T = DocumentData>(
  collectionName: string,
  field: string,
  op: Store.WhereFilterOp,
  value: unknown
): Promise<Array<T & { _docId: string }>> {
  const snap = await adminDb.collection(collectionName).where(field, op, value).get();
  return snap.docs.map((d) => ({ ...(d.data() as T), _docId: d.id }));
}

export function buildAuditLogDoc(params: {
  userId: string;
  userName: string;
  operationType: string;
  entityType: string;
  entityId: string;
  productName?: string;
  originalQty?: number | null;
  unitUsed?: string;
  convertedQty?: number | null;
  positionCode?: string;
  invoiceNumber?: string;
  details?: string;
  beforeData?: Record<string, unknown>;
  afterData?: Record<string, unknown>;
}) {
  const id = crypto.randomUUID();
  return {
    id,
    timestamp: new Date().toISOString(),
    userId: params.userId,
    userName: params.userName,
    operationType: params.operationType,
    entityType: params.entityType,
    entityId: params.entityId,
    productName: params.productName ?? '',
    originalQty: params.originalQty ?? null,
    unitUsed: params.unitUsed ?? '',
    convertedQty: params.convertedQty ?? null,
    positionCode: params.positionCode ?? '',
    invoiceNumber: params.invoiceNumber ?? '',
    details: params.details ?? '',
    ...(params.beforeData ? { beforeData: params.beforeData } : {}),
    ...(params.afterData ? { afterData: params.afterData } : {}),
  };
}

export async function writeAuditLog(
  params: Parameters<typeof buildAuditLogDoc>[0],
  tx?: Transaction
): Promise<void> {
  const docData = buildAuditLogDoc(params);
  const ref = adminDb.collection(COLLECTIONS.auditLogs).doc(docData.id);
  if (tx) {
    tx.set(ref, docData);
  } else {
    await ref.set(docData);
  }
}

export function computeNextPositionStatus(params: {
  currentStatus: string;
  statusNote: string;
  totalLotBoxes: number;
  totalLotUnits?: number;
  hasNegativeDeficitExit: boolean;
}): 'Livre' | 'Ocupada' | 'Verificar' {
  if (params.currentStatus === 'Verificar' && params.statusNote) {
    return 'Verificar';
  }
  if (params.hasNegativeDeficitExit && params.currentStatus === 'Verificar') {
    return 'Verificar';
  }
  if (params.totalLotBoxes > 0.0001 || (params.totalLotUnits !== undefined && params.totalLotUnits > UNITS_EPSILON)) {
    return 'Ocupada';
  }
  return 'Livre';
}

export async function recomputePositionStatus(positionCode: string): Promise<void> {
  if (!positionCode) return;
  const posRef = adminDb.collection(COLLECTIONS.warehousePositions).doc(positionCode);
  const [posSnap, lotsSnap, exitsSnap] = await Promise.all([
    posRef.get(),
    adminDb.collection(COLLECTIONS.stockLots).where('positionCode', '==', positionCode).get(),
    adminDb.collection(COLLECTIONS.exits).where('positionCode', '==', positionCode).get(),
  ]);

  if (!posSnap.exists) return;
  const pos = posSnap.data() as { status?: string; statusNote?: string };

  let totalLotBoxes = 0;
  let totalLotUnits = 0;
  for (const d of lotsSnap.docs) {
    const data = d.data();
    totalLotBoxes += Number(data.remainingQtyBoxes ?? 0);
    if (data.remainingQtyUnits !== undefined && Number.isFinite(Number(data.remainingQtyUnits))) {
      totalLotUnits += Number(data.remainingQtyUnits);
    }
  }

  const hasDeficit = exitsSnap.docs.some((d) => {
    const data = d.data();
    return data.status === 'Confirmada' && Boolean(data.negativeAuthorized);
  });

  const nextStatus = computeNextPositionStatus({
    currentStatus: String(pos.status ?? 'Livre'),
    statusNote: String(pos.statusNote ?? ''),
    totalLotBoxes,
    totalLotUnits: lotsSnap.docs.some((d) => d.data().remainingQtyUnits !== undefined) ? totalLotUnits : undefined,
    hasNegativeDeficitExit: hasDeficit,
  });

  await posRef.update({
    status: nextStatus,
    updatedAt: new Date().toISOString(),
  });
}

let initializedPromise: Promise<void> | null = null;

async function seedMemoryPreviewData(): Promise<void> {
  const now = new Date().toISOString();
  const batch = adminDb.batch();
  const devPassword = process.env.DEV_ADMIN_PASSWORD || 'admin12345678';
  batch.set(adminDb.collection(COLLECTIONS.users).doc('dev-admin'), {
    id: 'dev-admin',
    name: 'Admin',
    email: 'admin@armazem.com.br',
    role: 'admin',
    active: true,
    passwordHash: hashPassword(devPassword),
    createdAt: now,
  });
  for (const [code, name] of [
    ['CX', 'Caixa'],
    ['UN', 'Unidade'],
    ['FD', 'Fardo'],
    ['PCT', 'Pacote'],
  ]) {
    batch.set(adminDb.collection(COLLECTIONS.units).doc(code), { id: code, code, name, active: true });
  }
  for (const [name, direction, stockPool] of [
    ['Compra', 'entry', 'normal'],
    ['Devolução', 'entry', 'normal'],
    ['Estoque GDA', 'entry', 'resale'],
    ['Impróprios', 'entry', 'improper'],
    ['Venda', 'exit', 'normal'],
    ['Transferência', 'exit', 'normal'],
  ]) {
    batch.set(adminDb.collection(COLLECTIONS.movementTypes).doc(name), {
      id: name,
      name,
      direction,
      active: true,
      stockPool,
    });
  }
  batch.set(adminDb.collection(COLLECTIONS.settings).doc('expiry_alert_1'), {
    key: 'expiry_alert_1',
    value: '30',
  });
  await batch.commit();
}

export async function initDatabase(): Promise<void> {
  if (initializedPromise) return initializedPromise;
  initializedPromise = (async () => {
    await ensureSchema();
    const users = await db.collection(COLLECTIONS.users).get();
    if (users.empty || !users.docs.some(d => d.data().active && d.data().role === 'admin')) {
      if (isMemoryStore) {
        await seedMemoryPreviewData();
        return;
      }
      throw new Error('Banco sem administrador ativo. Importe e verifique o backup antes de iniciar. Nenhum usuário padrão será criado.');
    }
  })().catch(err => { initializedPromise = null; throw err; });
  return initializedPromise;
}
