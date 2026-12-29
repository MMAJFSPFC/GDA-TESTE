import {catalogPrices} from '../shared/productValues.ts';
import {isPrivilegedAdministrator} from '../shared/adminPolicy.ts';
import type { Request, Response, NextFunction, RequestHandler } from 'express';
import {
  db,
  COLLECTIONS,
  UNITS_EPSILON,
  roundBoxes,
  roundUnits,
  roundUnitsToBoxes,
  getDocUnits,
  normalizePos,
  isDatabaseConnectionError,
  initDatabase,
} from './database.ts';

export type UserRole = 'admin' | 'operador' | 'consulta' | 'conferente';

export interface AuthUser {
  id: string;
  name: string;
  email: string;
  role: UserRole;
  active: boolean;
  createdAt: string;
}

export interface AuthedRequest extends Request {
  user?: AuthUser;
}

export const SESSION_COOKIE_NAME = 'armazempro_session';

export function asyncHandler(
  fn: (req: AuthedRequest, res: Response, next: NextFunction) => Promise<void>
): RequestHandler {
  return (req, res, next) => {
    Promise.resolve(fn(req as AuthedRequest, res, next)).catch(next);
  };
}

export function parseCookies(cookieHeader: string | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  if (!cookieHeader) return out;
  for (const part of cookieHeader.split(';')) {
    const eqIdx = part.indexOf('=');
    if (eqIdx === -1) continue;
    const k = part.slice(0, eqIdx).trim();
    const v = part.slice(eqIdx + 1).trim();
    if (!k || ['__proto__', 'constructor', 'prototype'].includes(k)) continue;
    try { out[k] = decodeURIComponent(v); } catch { /* Ignore malformed cookie components. */ }
  }
  return out;
}

export function extractSessionToken(req: Request): { token: string; viaCookie: boolean } {
  const authHeader = req.headers.authorization || '';
  if (authHeader.startsWith('Bearer ')) {
    const bearer = authHeader.slice(7).trim();
    if (bearer) return { token: bearer, viaCookie: false };
  }
  const cookies = parseCookies(req.headers.cookie);
  const cookieToken = (cookies[SESSION_COOKIE_NAME] || '').trim();
  if (cookieToken) return { token: cookieToken, viaCookie: true };
  return { token: '', viaCookie: false };
}

export function setSessionCookie(req: Request, res: Response, token: string): void {
  const isHttps = req.secure || req.headers['x-forwarded-proto'] === 'https';
  const attrs = [
    `${SESSION_COOKIE_NAME}=${encodeURIComponent(token)}`,
    'HttpOnly',
    'Path=/',
    'Max-Age=2592000',
  ];
  if (isHttps) {
    attrs.push('Secure', 'SameSite=None', 'Partitioned');
  } else {
    attrs.push('SameSite=Lax');
  }
  res.setHeader('Set-Cookie', attrs.join('; '));
}

export function clearSessionCookie(req: Request, res: Response): void {
  const isHttps = req.secure || req.headers['x-forwarded-proto'] === 'https';
  const attrs = [`${SESSION_COOKIE_NAME}=`, 'HttpOnly', 'Path=/', 'Max-Age=0'];
  if (isHttps) {
    attrs.push('Secure', 'SameSite=None', 'Partitioned');
  } else {
    attrs.push('SameSite=Lax');
  }
  res.setHeader('Set-Cookie', attrs.join('; '));
}

export const requireAuth: RequestHandler = async (req: AuthedRequest, res: Response, next: NextFunction) => {
  try {
    await initDatabase();

    const { token, viaCookie } = extractSessionToken(req);
    if (!token || token.length > 256 || /[\/\u0000]/.test(token)) {
      res.status(401).json({ error: 'Sessão não autenticada. Faça login para continuar.' });
      return;
    }

    if (viaCookie && ['POST', 'PUT', 'PATCH', 'DELETE'].includes(req.method.toUpperCase())) {
      const hasCustomHeader = req.headers['x-requested-with'] === 'XMLHttpRequest';
      const expectedHost = String(req.headers['x-forwarded-host'] || req.headers.host || '').split(',')[0].trim();
      const originHeader = String(req.headers.origin || '');
      let sameOrigin = false;
      if (originHeader && expectedHost) {
        try {
          sameOrigin = new URL(originHeader).host === expectedHost;
        } catch {
          sameOrigin = false;
        }
      }
      if (!hasCustomHeader && !sameOrigin) {
        res.status(403).json({ error: 'Requisição bloqueada pela verificação de origem.' });
        return;
      }
    }

    const sessionSnap = await db.collection(COLLECTIONS.sessions).doc(token).get();
    if (!sessionSnap.exists) {
      res.status(401).json({ error: 'Sessão expirada ou inválida. Faça login novamente.' });
      return;
    }
    const session = sessionSnap.data() as { userId: string; expiresAt: string };
    const expiresAt = Date.parse(session.expiresAt);
    if (!Number.isFinite(expiresAt) || expiresAt <= Date.now() || typeof session.userId !== 'string' || !session.userId || /[\/\u0000]/.test(session.userId)) {
      res.status(401).json({ error: 'Sessão expirada ou inválida. Faça login novamente.' });
      return;
    }

    const userSnap = await db.collection(COLLECTIONS.users).doc(session.userId).get();
    if (!userSnap.exists) {
      res.status(401).json({ error: 'Sessão expirada ou inválida. Faça login novamente.' });
      return;
    }
    const userRow = userSnap.data() as {
      id: string;
      name: string;
      email: string;
      role: UserRole;
      active: boolean;
      createdAt: string;
    };

    if (userRow.active !== true || !['admin', 'operador', 'consulta', 'conferente'].includes(userRow.role)) {
      res.status(401).json({ error: 'Sessão expirada ou inválida. Faça login novamente.' });
      return;
    }

    req.user = {
      id: userRow.id || userSnap.id,
      name: userRow.name,
      email: userRow.email,
      role: userRow.role,
      active: Boolean(userRow.active),
      createdAt: userRow.createdAt,
    };

    const fullPath = `${req.baseUrl || ''}${req.path || ''}`;
    const method = req.method.toUpperCase();
    const isConferenteConferenceEndpoint =
      (method === 'GET' && /^\/api\/entry-conferences(\/[^/]+)?$/.test(fullPath)) ||
      (method === 'POST' && /^\/api\/entry-conferences\/[^/]+\/(scan|finish|finish-reconference)$/.test(fullPath)) ||
      (method === 'PUT' && /^\/api\/entry-conferences\/[^/]+\/items\/[^/]+$/.test(fullPath)) ||
      (method === 'GET' && /^\/api\/exit-conferences(\/[^/]+)?$/.test(fullPath)) ||
      (method === 'POST' && /^\/api\/exit-conferences\/[^/]+\/(scan|finalize)$/.test(fullPath)) ||
      (method === 'POST' && /^\/api\/exit-conferences\/[^/]+\/items\/[^/]+\/(adjust|undo-scan)$/.test(fullPath));

    if (req.user.role === 'conferente') {
      const allowedForConferente =
        isConferenteConferenceEndpoint ||
        (method === 'GET' && fullPath === '/api/barcode/lookup') ||
        fullPath === '/api/auth/me' ||
        fullPath === '/api/auth/logout' ||
        fullPath === '/api/auth/change-password' ||
        (method === 'GET' && fullPath === '/api/config');

      if (!allowedForConferente) {
        res.status(403).json({
          error:
            'Acesso restrito: o perfil Conferente possui permissão apenas para Conferência de Entradas e Saídas no Leitor de Código de Barras.',
        });
        return;
      }
    }

    const uName = req.user.name.trim().toLowerCase();
    const uEmail = req.user.email.trim().toLowerCase();
    const isBarcodeOnlyUser =
      uName === 'estoque' ||
      uEmail === 'estoque@armazem.com.br' ||
      uName === 'ualace' ||
      uEmail === 'ualace@armazem.com.br';

    if (isBarcodeOnlyUser) {
      const allowedForBarcodeOnly =
        ((req.user.role === 'admin' || req.user.role === 'operador') && /^\/api\/inventory(?:\/|$)/.test(fullPath)) ||
        fullPath.startsWith('/api/barcode') ||
        isConferenteConferenceEndpoint ||
        fullPath === '/api/auth/me' ||
        fullPath === '/api/auth/logout' ||
        fullPath === '/api/auth/change-password' ||
        (method === 'GET' && (fullPath === '/api/config' || fullPath === '/api/positions'));

      if (!allowedForBarcodeOnly) {
        res.status(403).json({
          error: 'Acesso restrito: este usuário possui permissão apenas no Leitor Código de Barras e no Inventário.',
        });
        return;
      }
    }

    next();
  } catch (err) {
    if (isDatabaseConnectionError(err)) {
      res.status(503).json({ error: 'Sem conexão com o banco de dados.', code: 'DB_UNAVAILABLE' });
      return;
    }
    next(err);
  }
};

export function requireRole(roles: UserRole[]): RequestHandler {
  return (req: AuthedRequest, res: Response, next: NextFunction): void => {
    if (!req.user || !roles.includes(req.user.role)) {
      res.status(403).json({ error: 'Permissão insuficiente para executar esta operação.' });
      return;
    }
    next();
  };
}

export const requirePrivilegedAdministrator: RequestHandler = (req: AuthedRequest, res, next) => {
  if (!req.user || !isPrivilegedAdministrator(req.user)) {
    res.status(403).json({error:'Esta operação é restrita aos administradores responsáveis.'}); return;
  }
  next();
};

export async function getSettingNumber(key: string, fallback: number): Promise<number> {
  const snap = await db.collection(COLLECTIONS.settings).doc(key).get();
  if (!snap.exists) return fallback;
  const parsed = Number((snap.data() as { value?: string })?.value);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

export type StockPool = 'normal' | 'improper' | 'resale';

export function normalizeTextForPoolCompare(raw?: string | null): string {
  return String(raw ?? '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .trim()
    .toLowerCase()
    .replace(/\s+/g, ' ');
}

export function normalizeStockPool(raw?: unknown): StockPool {
  const s = String(raw ?? '').trim().toLowerCase();
  if (s === 'improper') return 'improper';
  if (s === 'resale') return 'resale';
  return 'normal';
}

export function getStockPoolLabel(pool: StockPool): string {
  if (pool === 'improper') return 'Estoque de Impróprios';
  if (pool === 'resale') return 'Estoque GDA';
  return 'Estoque Normal';
}

export function resolveEntryStockPool(
  entryTypeInput: string,
  entryTypesMap: Map<string, StockPool>
): StockPool {
  const clean = entryTypeInput.trim().toLowerCase();
  const mapped = entryTypesMap.get(clean);
  if (mapped) return mapped;
  const norm = normalizeTextForPoolCompare(entryTypeInput);
  if (norm.includes('impr')) return 'improper';
  if (norm.includes('gda')) return 'resale';
  return 'normal';
}

export function resolveEntryStockPoolWithOverride(
  rawStockPool: unknown,
  entryTypeInput: string,
  entryTypesMap: Map<string, StockPool>
): { stockPool?: StockPool; error?: string } {
  const rawStr =
    rawStockPool !== undefined && rawStockPool !== null ? String(rawStockPool).trim().toLowerCase() : '';
  if (rawStr) {
    if (rawStr === 'normal' || rawStr === 'improper' || rawStr === 'resale') {
      return { stockPool: rawStr };
    }
    return {
      error: `Estoque de destino "${rawStockPool}" inválido. Selecione Estoque Normal, Estoque GDA ou Estoque de Impróprios.`,
    };
  }
  return { stockPool: resolveEntryStockPool(entryTypeInput, entryTypesMap) };
}

export function resolveExitStockPool(
  rawStockPool: unknown,
  exitTypeInput: string,
  exitTypesMap: Map<string, StockPool>
): { stockPool?: StockPool; error?: string } {
  const rawStr = rawStockPool !== undefined && rawStockPool !== null ? String(rawStockPool).trim().toLowerCase() : '';
  if (rawStr) {
    if (rawStr === 'normal' || rawStr === 'improper' || rawStr === 'resale') {
      return { stockPool: rawStr };
    }
    return {
      error: `Estoque de origem "${rawStockPool}" inválido. Selecione Estoque Normal, Estoque GDA ou Estoque de Impróprios.`,
    };
  }
  const mapped = exitTypesMap.get(exitTypeInput.trim().toLowerCase());
  if (mapped) return { stockPool: mapped };
  const norm = normalizeTextForPoolCompare(exitTypeInput);
  if (norm.includes('impr')) return { stockPool: 'improper' };
  return { stockPool: 'normal' };
}

export function normalizeCategoryName(raw?: string | null): string {
  return String(raw ?? '')
    .trim()
    .replace(/\s+/g, ' ')
    .toUpperCase();
}

export interface EntryTypeBalanceSummary {
  entryType: string;
  stockPool: StockPool;
  remainingQtyBoxes: number;
  remainingQtyUnits: number;
}

export function mapProductRow(
  p: Record<string, unknown>,
  normalBal?: {
    totalEntries?: number;
    totalExits?: number;
    currentBalance?: number;
    totalEntriesUnits?: number;
    totalExitsUnits?: number;
    currentBalanceUnits?: number;
  },
  improperBal?: { currentBalance?: number; currentBalanceUnits?: number },
  resaleBal?: { currentBalance?: number; currentBalanceUnits?: number },
  expiryInfo?: { nearestExpiryDate?: string; expiryDates?: string[] },
  entryTypeBalances?: EntryTypeBalanceSummary[]
) {
  const qtyPerBox = Number(p.qtyPerBox ?? 1);
  const safePerBox = Number.isFinite(qtyPerBox) && qtyPerBox > 0 ? qtyPerBox : 1;

  const totalEntriesUnits = getDocUnits(
    normalBal?.totalEntriesUnits,
    normalBal?.totalEntries ?? p.totalEntries ?? 0,
    safePerBox
  );
  const totalExitsUnits = getDocUnits(
    normalBal?.totalExitsUnits,
    normalBal?.totalExits ?? p.totalExits ?? 0,
    safePerBox
  );
  const currentBalanceUnits =
    normalBal?.currentBalanceUnits !== undefined && Number.isFinite(Number(normalBal.currentBalanceUnits))
      ? roundUnits(Number(normalBal.currentBalanceUnits))
      : normalBal?.totalEntriesUnits !== undefined || normalBal?.totalExitsUnits !== undefined
      ? roundUnits(totalEntriesUnits - totalExitsUnits)
      : getDocUnits(undefined, normalBal?.currentBalance ?? p.currentBalance ?? 0, safePerBox);

  const improperBalanceUnits = getDocUnits(
    improperBal?.currentBalanceUnits,
    improperBal?.currentBalance ?? p.improperBalance ?? 0,
    safePerBox
  );
  const resaleBalanceUnits = getDocUnits(
    resaleBal?.currentBalanceUnits,
    resaleBal?.currentBalance ?? p.resaleBalance ?? 0,
    safePerBox
  );

  const totalEntries =
    normalBal?.totalEntriesUnits !== undefined
      ? roundUnitsToBoxes(totalEntriesUnits, safePerBox)
      : roundBoxes(Number(normalBal?.totalEntries ?? p.totalEntries ?? 0));
  const totalExits =
    normalBal?.totalExitsUnits !== undefined
      ? roundUnitsToBoxes(totalExitsUnits, safePerBox)
      : roundBoxes(Number(normalBal?.totalExits ?? p.totalExits ?? 0));
  const currentBalance =
    normalBal?.currentBalanceUnits !== undefined
      ? roundUnitsToBoxes(currentBalanceUnits, safePerBox)
      : roundBoxes(Number(normalBal?.currentBalance ?? p.currentBalance ?? 0));
  const improperBalance =
    improperBal?.currentBalanceUnits !== undefined
      ? roundUnitsToBoxes(improperBalanceUnits, safePerBox)
      : roundBoxes(Number(improperBal?.currentBalance ?? p.improperBalance ?? 0));
  const resaleBalance =
    resaleBal?.currentBalanceUnits !== undefined
      ? roundUnitsToBoxes(resaleBalanceUnits, safePerBox)
      : roundBoxes(Number(resaleBal?.currentBalance ?? p.resaleBalance ?? 0));

  const minStock = Number(p.minStock ?? 0);

  let situation:
    | 'Estoque normal'
    | 'Abaixo do estoque mínimo'
    | 'Sem estoque'
    | 'Saldo negativo / divergência' = 'Estoque normal';

  if (currentBalanceUnits < -UNITS_EPSILON || currentBalance < -0.0001) {
    situation = 'Saldo negativo / divergência';
  } else if (currentBalanceUnits <= UNITS_EPSILON && currentBalance <= 0.0001) {
    situation = 'Sem estoque';
  } else if (minStock > 0 && currentBalance < minStock - 0.0001) {
    situation = 'Abaixo do estoque mínimo';
  }

  return {
    id: String(p.id),
    entryCode: p.entryCode ? String(p.entryCode) : '',
    exitCode: p.exitCode ? String(p.exitCode) : '',
    ean: p.ean ? String(p.ean) : '',
    name: String(p.name),
    category: String(p.category ?? 'Diversos'),
    entryUnit: String(p.entryUnit ?? 'UN'),
    stockUnit: String(p.stockUnit ?? 'CX'),
    qtyPerBox: safePerBox,
    ...catalogPrices({...p,qtyPerBox:safePerBox}),
    minStock,
    status: String(p.status ?? 'Ativo') as 'Ativo' | 'Inativo',
    createdAt: String(p.createdAt ?? ''),
    updatedAt: String(p.updatedAt ?? ''),
    totalEntries,
    totalExits,
    currentBalance,
    improperBalance,
    resaleBalance,
    totalEntriesUnits,
    totalExitsUnits,
    currentBalanceUnits,
    improperBalanceUnits,
    resaleBalanceUnits,
    entryTypeBalances: entryTypeBalances ?? [],
    nearestExpiryDate: expiryInfo?.nearestExpiryDate ?? '',
    expiryDates: expiryInfo?.expiryDates ?? [],
    situation,
  };
}

export interface ProductLookupRow {
  pricePerUnit?:number|null;pricePerBox?:number|null;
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
  status: string;
}

export async function loadProductLookupIndices() {
  const byId = new Map<string, ProductLookupRow>();
  const byEan = new Map<string, ProductLookupRow[]>();
  const byEntryCode = new Map<string, ProductLookupRow[]>();
  const byExitCode = new Map<string, ProductLookupRow[]>();

  const snap = await db.collection(COLLECTIONS.products).get();
  for (const doc of snap.docs) {
    const r = doc.data() as Record<string, unknown>;
    if (r.deletedAt) continue;
    const prod: ProductLookupRow = {
      id: String(r.id ?? doc.id),
      entryCode: r.entryCode ? String(r.entryCode).trim() : '',
      exitCode: r.exitCode ? String(r.exitCode).trim() : '',
      ean: r.ean ? String(r.ean).trim() : '',
      name: String(r.name ?? ''),
      category: String(r.category ?? 'Diversos'),
      entryUnit: String(r.entryUnit ?? 'UN'),
      stockUnit: String(r.stockUnit ?? 'CX'),
      qtyPerBox: Number(r.qtyPerBox ?? 1),
      ...catalogPrices({...r,qtyPerBox:Number(r.qtyPerBox)||1}),
      minStock: Number(r.minStock ?? 0),
      status: String(r.status ?? 'Ativo'),
    };
    byId.set(prod.id, prod);

    if (prod.ean) {
      const k = prod.ean.toUpperCase();
      const arr = byEan.get(k) ?? [];
      arr.push(prod);
      byEan.set(k, arr);
    }
    if (prod.entryCode) {
      const k = prod.entryCode.toUpperCase();
      const arr = byEntryCode.get(k) ?? [];
      arr.push(prod);
      byEntryCode.set(k, arr);
    }
    if (prod.exitCode) {
      const k = prod.exitCode.toUpperCase();
      const arr = byExitCode.get(k) ?? [];
      arr.push(prod);
      byExitCode.set(k, arr);
    }
  }

  return { byId, byEan, byEntryCode, byExitCode };
}

export function resolveProductForMovement(params: {
  direction: 'entry' | 'exit';
  ean: string;
  code: string;
  byEan: Map<string, ProductLookupRow[]>;
  byCode: Map<string, ProductLookupRow[]>;
}): { product?: ProductLookupRow; identifiedBy?: 'ean' | 'code'; error?: string } {
  const eanTrim = params.ean.trim();
  const codeTrim = params.code.trim();
  const eanKey = eanTrim.toUpperCase();
  const codeKey = codeTrim.toUpperCase();
  const codeLabel = params.direction === 'entry' ? 'código de caixa' : 'código de saída';

  if (eanKey) {
    const eanMatches = params.byEan.get(eanKey) ?? [];
    if (eanMatches.length === 0) {
      return { error: `Produto não identificado pelo EAN "${eanTrim}".` };
    }
    if (eanMatches.length > 1) {
      return { error: `Mais de um produto encontrado para o EAN "${eanTrim}". Revise o cadastro.` };
    }
    const product = eanMatches[0];

    if (codeKey) {
      const codeMatches = params.byCode.get(codeKey) ?? [];
      if (codeMatches.length > 0 && !codeMatches.some((m) => m.id === product.id)) {
        return {
          error: `Divergência detectada: o EAN "${eanTrim}" pertence a "${product.name}", mas o ${codeLabel} "${codeTrim}" pertence a "${codeMatches[0].name}". Revise os dados antes de confirmar.`,
        };
      }
    }

    return { product, identifiedBy: 'ean' };
  }

  if (!codeKey) {
    return { error: `Informe o EAN ou o ${codeLabel} para identificar o produto.` };
  }

  const codeMatches = params.byCode.get(codeKey) ?? [];
  if (codeMatches.length === 0) {
    return { error: `Produto não identificado pelo ${codeLabel} "${codeTrim}".` };
  }
  if (codeMatches.length > 1) {
    return {
      error: `Mais de um produto encontrado para o ${codeLabel} "${codeTrim}". Informe o EAN para confirmar.`,
    };
  }

  return { product: codeMatches[0], identifiedBy: 'code' };
}

export function sortLotsFEFO<T extends { expiryDate?: string; createdAt?: string }>(lots: T[]): T[] {
  return [...lots].sort((a, b) => {
    const expA = a.expiryDate ? a.expiryDate : '9999-12-31';
    const expB = b.expiryDate ? b.expiryDate : '9999-12-31';
    if (expA !== expB) return expA.localeCompare(expB);
    return String(a.createdAt ?? '').localeCompare(String(b.createdAt ?? ''));
  });
}

export { normalizePos, roundBoxes };
