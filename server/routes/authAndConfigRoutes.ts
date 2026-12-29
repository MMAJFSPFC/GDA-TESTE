import {registrationDate} from '../registrationDate.ts';
import type * as Store from '../postgresDocumentStore.ts';
import express, { type Request, type Response } from 'express';
import crypto from 'node:crypto';
import { protectLogin, loginAttempts, validNewPassword } from '../authSecurity.ts';
import {isPrivilegedAdministrator, isReservedAdministratorEmail} from '../../shared/adminPolicy.ts';
import {
  db,
  COLLECTIONS,
  UNITS_EPSILON,
  roundBoxes,
  roundUnits,
  normalizePos,
  hashPassword,
  verifyPassword,
  commitInChunks,
  writeAuditLog,
  buildAuditLogDoc,
  initDatabase,
} from '../database.ts';
import { pool } from '../postgresDocumentStore.ts';
import {
  type AuthedRequest,
  asyncHandler,
  extractSessionToken,
  setSessionCookie,
  clearSessionCookie,
  requireAuth,
  requireRole,
  requirePrivilegedAdministrator,
  getSettingNumber,
  mapProductRow,
  normalizeCategoryName,
  normalizeStockPool,
} from '../helpers.ts';

export const authAndConfigRouter = express.Router();

// ==================== HEALTH ====================

authAndConfigRouter.get(
  '/health',
  asyncHandler(async (_req: Request, res: Response) => {
    await pool.query('SELECT 1');
    res.json({ ok: true, database: 'postgresql', storage: 'vps', version: '1.0.9-vps.1', revision: process.env.GDA_REVISION || '' });
  })
);

// ==================== AUTH ====================

authAndConfigRouter.post(
  '/auth/login',
  protectLogin,
  asyncHandler(async (req: Request, res: Response) => {
    await initDatabase();

    const { email, password } = req.body ?? {};
    if (!email || !password) {
      res.status(400).json({ error: 'Informe e-mail (ou usuário) e senha.' });
      return;
    }

    const identifier = String(email).trim().toLowerCase();
    const usersSnap = await db.collection(COLLECTIONS.users).get();
    const normalized = (value:unknown) => String(value ?? '').trim().toLowerCase();
    const byEmail = usersSnap.docs.find(d => normalized(d.data().email) === identifier);
    const aliases = new Map([['admin','admin@armazem.com.br'],['alexandre','alexandre@armazem.com.br']]);
    const reservedEmail = aliases.get(identifier);
    const reserved = reservedEmail ? usersSnap.docs.find(d => normalized(d.data().email) === reservedEmail) : undefined;
    const named = usersSnap.docs.filter(d => normalized(d.data().name) === identifier);
    // Prefer immutable email identities; ambiguous display names require the email.
    const matchedDoc = byEmail || reserved || (named.length === 1 ? named[0] : undefined);

    if (!matchedDoc) {
      res.status(401).json({ error: 'Usuário/e-mail ou senha inválidos.' });
      return;
    }

    const user = matchedDoc.data() as {
      id: string;
      name: string;
      email: string;
      passwordHash: string;
      role: 'admin' | 'operador' | 'consulta' | 'conferente';
      active: boolean;
      createdAt: string;
    };
    const userId = user.id || matchedDoc.id;

    if (!verifyPassword(String(password), String(user.passwordHash ?? ''))) {
      res.status(401).json({ error: 'Usuário/e-mail ou senha inválidos.' });
      return;
    }

    if (!user.active) {
      res.status(403).json({ error: 'Usuário desativado. Contate o administrador.' });
      return;
    }

    const token = crypto.randomBytes(32).toString('hex');
    const now = new Date();
    const expiresAt = new Date(now.getTime() + 30 * 24 * 60 * 60 * 1000).toISOString();

    await db.collection(COLLECTIONS.sessions).doc(token).set({
      token,
      userId,
      expiresAt,
      createdAt: now.toISOString(),
    });

    setSessionCookie(req, res, token);
    loginAttempts.success(req.ip || req.socket.remoteAddress || 'unknown', identifier);

    await writeAuditLog({
      userId,
      userName: user.name,
      operationType: 'LOGIN',
      entityType: 'user',
      entityId: userId,
      details: 'Acesso ao sistema realizado com sucesso',
    });

    res.json({
      token,
      user: {
        id: userId,
        name: user.name,
        email: user.email,
        role: user.role,
        active: Boolean(user.active),
        createdAt: user.createdAt,
      },
    });
  })
);

authAndConfigRouter.post(
  '/auth/logout',
  requireAuth,
  asyncHandler(async (req: AuthedRequest, res: Response) => {
    const { token } = extractSessionToken(req);
    if (token) {
      await db.collection(COLLECTIONS.sessions).doc(token).delete();
    }
    clearSessionCookie(req, res);
    res.json({ ok: true });
  })
);

authAndConfigRouter.post(
  '/auth/change-password',
  requireAuth,
  asyncHandler(async (req: AuthedRequest, res: Response) => {
    const { currentPassword, newPassword } = req.body ?? {};
    const curr = typeof currentPassword === 'string' ? currentPassword : '';
    const nextPwd = typeof newPassword === 'string' ? newPassword : '';

    if (!curr || !nextPwd) {
      res.status(400).json({ error: 'Informe a senha atual e a nova senha.' });
      return;
    }
    if (!validNewPassword(nextPwd)) {
      res.status(400).json({ error: 'A nova senha deve ter entre 12 e 128 caracteres.' });
      return;
    }

    await db.runTransaction(async tx => {
      const userRef = db.collection(COLLECTIONS.users).doc(req.user!.id);
      const userSnap = await tx.get(userRef);
      if (!userSnap.exists || !verifyPassword(curr, String(userSnap.data()?.passwordHash ?? ''))) {
        throw Object.assign(new Error('Senha atual incorreta.'), {statusCode:400});
      }
      const {token} = extractSessionToken(req);
      const sessions = await tx.get(db.collection(COLLECTIONS.sessions).where('userId', '==', req.user!.id));
      tx.update(userRef, {passwordHash:hashPassword(nextPwd)});
      for (const session of sessions.docs) if (session.id !== token) tx.delete(session.ref);
      const audit = buildAuditLogDoc({userId:req.user!.id,userName:req.user!.name,operationType:'SEGURANCA',entityType:'user',entityId:req.user!.id,details:'Usuário alterou a própria senha de acesso'});
      tx.set(db.collection(COLLECTIONS.auditLogs).doc(audit.id),audit);
    });

    res.json({ ok: true });
  })
);

authAndConfigRouter.get('/auth/me', requireAuth, (req: AuthedRequest, res: Response) => {
  res.json({ user: req.user });
});

// ==================== GLOBAL SEARCH ====================

authAndConfigRouter.get(
  '/search',
  requireAuth,
  asyncHandler(async (req: AuthedRequest, res: Response) => {
    const q = String(req.query.q ?? '').trim().toLowerCase();
    if (!q) {
      res.json({ products: [], positions: [], invoices: [] });
      return;
    }

    const [prodSnap, balSnap, activeLotsSnap, entriesSnap, exitsSnap] = await Promise.all([
      db.collection(COLLECTIONS.products).get(),
      db.collection(COLLECTIONS.stockBalances).where('stockPool', '==', 'normal').get(),
      db.collection(COLLECTIONS.stockLots).where('remainingQtyBoxes', '>', 0).get(),
      db.collection(COLLECTIONS.entries).orderBy('createdAt', 'desc').limit(500).get(),
      db.collection(COLLECTIONS.exits).orderBy('createdAt', 'desc').limit(500).get(),
    ]);

    const balByProduct = new Map<string, number>();
    for (const d of balSnap.docs) {
      const b = d.data() as { productId: string; currentBalance?: number };
      balByProduct.set(b.productId, roundBoxes(Number(b.currentBalance ?? 0)));
    }

    const products = prodSnap.docs
      .map((d) => d.data() as Record<string, unknown>)
      .filter((p) => {
        const hay = `${p.name ?? ''} ${p.entryCode ?? ''} ${p.exitCode ?? ''} ${p.ean ?? ''}`.toLowerCase();
        return hay.includes(q);
      })
      .slice(0, 8)
      .map((p) => ({
        id: String(p.id),
        entryCode: String(p.entryCode ?? ''),
        exitCode: String(p.exitCode ?? ''),
        ean: String(p.ean ?? ''),
        name: String(p.name ?? ''),
        category: String(p.category ?? ''),
        currentBalance: balByProduct.get(String(p.id)) ?? 0,
      }));

    const palletStats = new Map<string, { lotCount: number; totalBoxes: number }>();
    for (const d of activeLotsSnap.docs) {
      const l = d.data() as Record<string, unknown>;
      const remBoxes = Number(l.remainingQtyBoxes ?? 0);
      const remUnits = l.remainingQtyUnits !== undefined ? Number(l.remainingQtyUnits) : remBoxes;
      if (remUnits <= UNITS_EPSILON && remBoxes <= 0.0001) continue;
      const palletCode = normalizePos(String(l.positionCode ?? ''));
      if (!palletCode) continue;
      const cur = palletStats.get(palletCode) ?? { lotCount: 0, totalBoxes: 0 };
      cur.lotCount += 1;
      cur.totalBoxes = roundBoxes(cur.totalBoxes + remBoxes);
      palletStats.set(palletCode, cur);
    }

    const positions = Array.from(palletStats.entries())
      .filter(([code]) => {
        const label = /^\d+$/.test(code) ? `palete ${code}` : code.toLowerCase();
        return code.toLowerCase().includes(q) || label.includes(q);
      })
      .sort((a, b) => a[0].localeCompare(b[0], 'pt-BR', { numeric: true }))
      .slice(0, 8)
      .map(([code, stats]) => ({
        code,
        streetCode: '',
        side: '',
        number: stats.lotCount,
        status: `${stats.lotCount} lote(s) · ${stats.totalBoxes} CX`,
      }));

    const seenInvoices = new Set<string>();
    const invoices: Array<{ invoiceNumber: string; direction: string; date: string; productName: string }> = [];

    for (const d of entriesSnap.docs) {
      const e = d.data() as Record<string, unknown>;
      const nf = String(e.invoiceNumber ?? '').trim();
      if (!nf || !nf.toLowerCase().includes(q)) continue;
      const key = `Entrada::${nf}::${e.entryDate}::${e.productNameSnapshot}`;
      if (seenInvoices.has(key)) continue;
      seenInvoices.add(key);
      invoices.push({
        invoiceNumber: nf,
        direction: 'Entrada',
        date: registrationDate(e.createdAt, String(e.entryDate ?? '')),
        productName: String(e.productNameSnapshot ?? ''),
      });
      if (invoices.length >= 8) break;
    }

    if (invoices.length < 8) {
      for (const d of exitsSnap.docs) {
        const x = d.data() as Record<string, unknown>;
        const nf = String(x.invoiceNumber ?? '').trim();
        if (!nf || !nf.toLowerCase().includes(q)) continue;
        const key = `Saída::${nf}::${x.exitDate}::${x.productNameSnapshot}`;
        if (seenInvoices.has(key)) continue;
        seenInvoices.add(key);
        invoices.push({
          invoiceNumber: nf,
          direction: 'Saída',
          date: registrationDate(x.createdAt, String(x.exitDate ?? '')),
          productName: String(x.productNameSnapshot ?? ''),
        });
        if (invoices.length >= 8) break;
      }
    }

    res.json({ products, positions, invoices });
  })
);

// ==================== DASHBOARD ====================

authAndConfigRouter.get(
  '/dashboard',
  requireAuth,
  asyncHandler(async (req: AuthedRequest, res: Response) => {
    const today = new Date();
    const todayStr = registrationDate(today.toISOString());
    const firstOfMonth = `${todayStr.slice(0, 7)}-01`;

    const startDate = String(req.query.startDate || firstOfMonth).slice(0, 10);
    const endDate = String(req.query.endDate || todayStr).slice(0, 10);

    const [
      alertDays,
      prodSnap,
      balSnap,
      posSnap,
      streetsSnap,
      activeLotsSnap,
      entriesPeriodSnap,
      exitsPeriodSnap,
      recentEntriesSnap,
      recentExitsSnap,
    ] = await Promise.all([
      getSettingNumber('expiry_alert_1', 30),
      db.collection(COLLECTIONS.products).get(),
      db.collection(COLLECTIONS.stockBalances).get(),
      db.collection(COLLECTIONS.warehousePositions).get(),
      db.collection(COLLECTIONS.streets).get(),
      db.collection(COLLECTIONS.stockLots).where('remainingQtyBoxes', '>', 0).get(),
      db.collection(COLLECTIONS.entries).get(),
      db.collection(COLLECTIONS.exits).get(),
      db.collection(COLLECTIONS.entries).orderBy('createdAt', 'desc').limit(12).get(),
      db.collection(COLLECTIONS.exits).orderBy('createdAt', 'desc').limit(12).get(),
    ]);

    const normalBalMap = new Map<
      string,
      {
        totalEntries: number;
        totalExits: number;
        currentBalance: number;
        totalEntriesUnits?: number;
        totalExitsUnits?: number;
        currentBalanceUnits?: number;
      }
    >();
    const improperBalMap = new Map<string, { currentBalance: number; currentBalanceUnits?: number }>();
    const resaleBalMap = new Map<string, { currentBalance: number; currentBalanceUnits?: number }>();

    for (const d of balSnap.docs) {
      const b = d.data() as {
        productId: string;
        stockPool: string;
        totalEntries?: number;
        totalExits?: number;
        currentBalance?: number;
        totalEntriesUnits?: number;
        totalExitsUnits?: number;
        currentBalanceUnits?: number;
      };
      const pool = normalizeStockPool(b.stockPool);
      if (pool === 'improper') {
        improperBalMap.set(b.productId, {
          currentBalance: Number(b.currentBalance ?? 0),
          currentBalanceUnits: b.currentBalanceUnits !== undefined ? Number(b.currentBalanceUnits) : undefined,
        });
      } else if (pool === 'resale') {
        resaleBalMap.set(b.productId, {
          currentBalance: Number(b.currentBalance ?? 0),
          currentBalanceUnits: b.currentBalanceUnits !== undefined ? Number(b.currentBalanceUnits) : undefined,
        });
      } else {
        normalBalMap.set(b.productId, {
          totalEntries: Number(b.totalEntries ?? 0),
          totalExits: Number(b.totalExits ?? 0),
          currentBalance: Number(b.currentBalance ?? 0),
          totalEntriesUnits: b.totalEntriesUnits !== undefined ? Number(b.totalEntriesUnits) : undefined,
          totalExitsUnits: b.totalExitsUnits !== undefined ? Number(b.totalExitsUnits) : undefined,
          currentBalanceUnits: b.currentBalanceUnits !== undefined ? Number(b.currentBalanceUnits) : undefined,
        });
      }
    }

    const productNameById = new Map<string, string>();
    const mappedProducts = prodSnap.docs.map((d) => {
      const p = d.data() as Record<string, unknown>;
      const pid = String(p.id ?? d.id);
      productNameById.set(pid, String(p.name ?? ''));
      return mapProductRow(p, normalBalMap.get(pid), improperBalMap.get(pid), resaleBalMap.get(pid));
    });

    const totalProducts = mappedProducts.length;
    const productsWithStock = mappedProducts.filter((p) => p.currentBalance > 0.0001).length;
    const productsWithoutStock = mappedProducts.filter((p) => p.currentBalance <= 0.0001).length;
    const productsBelowMin = mappedProducts.filter(
      (p) => p.minStock > 0 && p.currentBalance > 0.0001 && p.currentBalance < p.minStock
    ).length;
    const totalStockBoxes = roundBoxes(mappedProducts.reduce((acc, p) => acc + Math.max(0, p.currentBalance), 0));
    const improperStockBoxes = roundBoxes(
      mappedProducts.reduce((acc, p) => acc + Math.max(0, p.improperBalance), 0)
    );
    const resaleStockBoxes = roundBoxes(
      mappedProducts.reduce((acc, p) => acc + Math.max(0, p.resaleBalance), 0)
    );
    const totalStockUnits = roundUnits(
      mappedProducts.reduce((acc, p) => acc + Math.max(0, p.currentBalanceUnits ?? 0), 0)
    );
    const improperStockUnits = roundUnits(
      mappedProducts.reduce((acc, p) => acc + Math.max(0, p.improperBalanceUnits ?? 0), 0)
    );
    const resaleStockUnits = roundUnits(
      mappedProducts.reduce((acc, p) => acc + Math.max(0, p.resaleBalanceUnits ?? 0), 0)
    );

    let totalPositions = 0;
    let occupiedPositions = 0;
    let freePositions = 0;
    let verifyPositions = 0;
    const streetCounts = new Map<string, { occupied: number; free: number; verify: number }>();

    for (const d of posSnap.docs) {
      const pos = d.data() as { streetCode?: string; status?: string };
      totalPositions += 1;
      const sc = String(pos.streetCode ?? '');
      const stCount = streetCounts.get(sc) ?? { occupied: 0, free: 0, verify: 0 };
      if (pos.status === 'Ocupada') {
        occupiedPositions += 1;
        stCount.occupied += 1;
      } else if (pos.status === 'Livre') {
        freePositions += 1;
        stCount.free += 1;
      } else if (pos.status === 'Verificar') {
        verifyPositions += 1;
        stCount.verify += 1;
      }
      streetCounts.set(sc, stCount);
    }

    const occupancyPercent =
      totalPositions > 0 ? Math.round(((occupiedPositions + verifyPositions) / totalPositions) * 1000) / 10 : 0;

    let expiredCount = 0;
    let expiringSoonCount = 0;
    const activePalletSet = new Set<string>();
    const todayMidnight = new Date(`${todayStr}T00:00:00Z`).getTime();

    for (const d of activeLotsSnap.docs) {
      const lot = d.data() as {
        expiryDate?: string;
        positionCode?: string;
        remainingQtyBoxes?: number;
        remainingQtyUnits?: number;
      };
      const remUnits =
        lot.remainingQtyUnits !== undefined
          ? Number(lot.remainingQtyUnits)
          : Number(lot.remainingQtyBoxes ?? 0);
      if (remUnits > UNITS_EPSILON) {
        const pCode = normalizePos(String(lot.positionCode ?? ''));
        if (pCode) activePalletSet.add(pCode);
      }
      if (!lot.expiryDate) continue;
      const expTime = new Date(`${lot.expiryDate}T00:00:00Z`).getTime();
      if (Number.isNaN(expTime)) continue;
      const diffDays = Math.ceil((expTime - todayMidnight) / (1000 * 60 * 60 * 24));
      if (diffDays < 0) expiredCount += 1;
      else if (diffDays <= alertDays) expiringSoonCount += 1;
    }
    const activePalletsCount = activePalletSet.size;

    let entriesInPeriodQty = 0;
    let exitsInPeriodQty = 0;
    const dayMap = new Map<string, { entries: number; exits: number }>();
    const prodMovedMap = new Map<string, { name: string; entries: number; exits: number }>();

    for (const d of entriesPeriodSnap.docs) {
      const e = d.data() as {
        status?: string;
        entryDate?: string;
        createdAt?: string;
        convertedQty?: number;
        productId?: string;
        productNameSnapshot?: string;
      };
      if (e.status !== 'Confirmada') continue;
      const dt = registrationDate(e.createdAt, String(e.entryDate ?? ''));
      if (!dt || dt < startDate || dt > endDate) continue;
      const qty = Number(e.convertedQty ?? 0);
      entriesInPeriodQty += qty;

      const dayCur = dayMap.get(dt) ?? { entries: 0, exits: 0 };
      dayCur.entries = roundBoxes(dayCur.entries + qty);
      dayMap.set(dt, dayCur);

      const pid = String(e.productId ?? '');
      if (pid) {
        const pm = prodMovedMap.get(pid) ?? {
          name: productNameById.get(pid) ?? String(e.productNameSnapshot ?? ''),
          entries: 0,
          exits: 0,
        };
        pm.entries = roundBoxes(pm.entries + qty);
        prodMovedMap.set(pid, pm);
      }
    }

    for (const d of exitsPeriodSnap.docs) {
      const x = d.data() as {
        status?: string;
        exitDate?: string;
        createdAt?: string;
        convertedQty?: number;
        productId?: string;
        productNameSnapshot?: string;
      };
      if (x.status !== 'Confirmada') continue;
      const dt = registrationDate(x.createdAt, String(x.exitDate ?? ''));
      if (!dt || dt < startDate || dt > endDate) continue;
      const qty = Number(x.convertedQty ?? 0);
      exitsInPeriodQty += qty;

      const dayCur = dayMap.get(dt) ?? { entries: 0, exits: 0 };
      dayCur.exits = roundBoxes(dayCur.exits + qty);
      dayMap.set(dt, dayCur);

      const pid = String(x.productId ?? '');
      if (pid) {
        const pm = prodMovedMap.get(pid) ?? {
          name: productNameById.get(pid) ?? String(x.productNameSnapshot ?? ''),
          entries: 0,
          exits: 0,
        };
        pm.exits = roundBoxes(pm.exits + qty);
        prodMovedMap.set(pid, pm);
      }
    }

    const movementsByDay = Array.from(dayMap.entries())
      .sort((a, b) => a[0].localeCompare(b[0]))
      .map(([dt, vals]) => {
        const parts = dt.split('-');
        return {
          date: dt,
          label: parts.length === 3 ? `${parts[2]}/${parts[1]}` : dt,
          entries: vals.entries,
          exits: vals.exits,
        };
      });

    const topMovedProducts = Array.from(prodMovedMap.values())
      .map((r) => ({
        name: r.name,
        entries: roundBoxes(r.entries),
        exits: roundBoxes(r.exits),
        total: roundBoxes(r.entries + r.exits),
      }))
      .filter((r) => r.total > 0)
      .sort((a, b) => b.total - a.total)
      .slice(0, 8);

    const occupancyByStreet = streetsSnap.docs
      .map((d) => d.data() as { code: string; name: string })
      .sort((a, b) => a.code.localeCompare(b.code))
      .map((s) => {
        const cnt = streetCounts.get(s.code) ?? { occupied: 0, free: 0, verify: 0 };
        return {
          street: s.name,
          occupied: cnt.occupied,
          free: cnt.free,
          verify: cnt.verify,
        };
      });

    const recentMovements = [
      ...recentEntriesSnap.docs.map((d) => {
        const e = d.data() as Record<string, unknown>;
        return {
          id: String(e.id ?? d.id),
          direction: 'Entrada',
          date: registrationDate(e.createdAt, String(e.entryDate ?? '')),
          createdAt: String(e.createdAt ?? ''),
          productName: String(e.productNameSnapshot ?? ''),
          code: String(e.entryCodeSnapshot ?? ''),
          originalQty: Number(e.originalQty ?? 0),
          unitUsed: String(e.unitUsed ?? ''),
          convertedQty: Number(e.convertedQty ?? 0),
          convertedUnits: e.convertedUnits !== undefined ? Number(e.convertedUnits) : undefined,
          type: String(e.entryType ?? ''),
          stockPool: normalizeStockPool(e.stockPool),
          positionCode: String(e.positionCode ?? ''),
          invoiceNumber: String(e.invoiceNumber ?? ''),
          status: String(e.status ?? ''),
          userName: String(e.userName ?? ''),
        };
      }),
      ...recentExitsSnap.docs.map((d) => {
        const x = d.data() as Record<string, unknown>;
        return {
          id: String(x.id ?? d.id),
          direction: 'Saída',
          date: registrationDate(x.createdAt, String(x.exitDate ?? '')),
          createdAt: String(x.createdAt ?? ''),
          productName: String(x.productNameSnapshot ?? ''),
          code: String(x.exitCodeSnapshot ?? ''),
          originalQty: Number(x.originalQty ?? 0),
          unitUsed: String(x.unitUsed ?? ''),
          convertedQty: Number(x.convertedQty ?? 0),
          convertedUnits: x.convertedUnits !== undefined ? Number(x.convertedUnits) : undefined,
          type: String(x.exitType ?? ''),
          stockPool: normalizeStockPool(x.stockPool),
          positionCode: String(x.positionCode ?? ''),
          invoiceNumber: String(x.invoiceNumber ?? ''),
          status: String(x.status ?? ''),
          userName: String(x.userName ?? ''),
        };
      }),
    ]
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
      .slice(0, 12);

    res.json({
      kpis: {
        totalProducts,
        productsWithStock,
        productsWithoutStock,
        productsBelowMin,
        totalStockBoxes,
        totalPositions,
        occupiedPositions,
        freePositions,
        verifyPositions,
        occupancyPercent,
        activePalletsCount,
        expiringSoonCount,
        expiredCount,
        entriesInPeriodQty: roundBoxes(entriesInPeriodQty),
        exitsInPeriodQty: roundBoxes(exitsInPeriodQty),
        improperStockBoxes,
        resaleStockBoxes,
        totalStockUnits,
        improperStockUnits,
        resaleStockUnits,
      },
      charts: {
        movementsByDay,
        topMovedProducts,
        occupancyByStreet,
      },
      recentMovements,
    });
  })
);

// ==================== CONFIG & SETTINGS ====================

authAndConfigRouter.get(
  '/config',
  requireAuth,
  asyncHandler(async (_req: AuthedRequest, res: Response) => {
    const [catSnap, unitSnap, typeSnap, streetSnap, settingSnap] = await Promise.all([
      db.collection(COLLECTIONS.categories).get(),
      db.collection(COLLECTIONS.units).get(),
      db.collection(COLLECTIONS.movementTypes).get(),
      db.collection(COLLECTIONS.streets).get(),
      db.collection(COLLECTIONS.settings).get(),
    ]);

    const categories = catSnap.docs
      .map((d) => {
        const c = d.data() as Record<string, unknown>;
        return {
          id: String(c.id ?? d.id),
          name: String(c.name ?? ''),
          description: String(c.description ?? ''),
          active: Boolean(c.active ?? true),
        };
      })
      .sort((a, b) => a.name.localeCompare(b.name));

    const units = unitSnap.docs
      .map((d) => {
        const u = d.data() as Record<string, unknown>;
        return {
          id: String(u.id ?? d.id),
          code: String(u.code ?? ''),
          name: String(u.name ?? ''),
          active: Boolean(u.active ?? true),
        };
      })
      .sort((a, b) => a.code.localeCompare(b.code));

    const movementTypes = typeSnap.docs
      .map((d) => {
        const m = d.data() as Record<string, unknown>;
        return {
          id: String(m.id ?? d.id),
          direction: String(m.direction ?? 'entry'),
          name: String(m.name ?? ''),
          stockPool: String(m.stockPool ?? 'normal'),
          active: Boolean(m.active ?? true),
        };
      })
      .sort((a, b) => a.direction.localeCompare(b.direction) || a.name.localeCompare(b.name));

    const streets = streetSnap.docs
      .map((d) => {
        const s = d.data() as Record<string, unknown>;
        return {
          code: String(s.code ?? d.id),
          name: String(s.name ?? ''),
          sides: String(s.sides ?? 'E,D'),
          positionsPerSide: Number(s.positionsPerSide ?? 75),
        };
      })
      .sort((a, b) => a.code.localeCompare(b.code));

    const settingsMap = Object.fromEntries(
      settingSnap.docs.map((d) => {
        const s = d.data() as { key?: string; value?: string };
        return [s.key || d.id, String(s.value ?? '')];
      })
    );

    res.json({
      categories,
      units,
      movementTypes,
      streets,
      settings: {
        expiryAlert1: Number(settingsMap.expiry_alert_1 ?? 30),
        expiryAlert2: Number(settingsMap.expiry_alert_2 ?? 60),
        expiryAlert3: Number(settingsMap.expiry_alert_3 ?? 90),
        defaultStockUnit: settingsMap.default_stock_unit ?? 'CX',
        warehouseName: settingsMap.warehouse_name ?? 'Armazém Central',
      },
    });
  })
);

authAndConfigRouter.put(
  '/config/streets/:code',
  requireAuth,
  requireRole(['admin']),
  asyncHandler(async (req: AuthedRequest, res: Response) => {
    const code = String(req.params.code).trim().toUpperCase();
    const name = String(req.body?.name ?? '').trim().toUpperCase();
    if (!name) {
      res.status(400).json({ error: 'Nome da rua obrigatório.' });
      return;
    }
    const streetRef = db.collection(COLLECTIONS.streets).doc(code);
    const snap = await streetRef.get();
    if (!snap.exists) {
      res.status(404).json({ error: 'Rua não encontrada.' });
      return;
    }
    await streetRef.update({ name });
    await writeAuditLog({
      userId: req.user!.id,
      userName: req.user!.name,
      operationType: 'CONFIGURACAO',
      entityType: 'street',
      entityId: code,
      details: `Rua ${code} renomeada para "${name}"`,
    });
    res.json({ ok: true });
  })
);

authAndConfigRouter.post(
  '/config/categories',
  requireAuth,
  requireRole(['admin']),
  asyncHandler(async (req: AuthedRequest, res: Response) => {
    const name = normalizeCategoryName(String(req.body?.name ?? ''));
    const description = normalizeCategoryName(String(req.body?.description ?? ''));
    if (!name) {
      res.status(400).json({ error: 'Nome da categoria obrigatório.' });
      return;
    }
    const existingSnap = await db.collection(COLLECTIONS.categories).get();
    if (
      existingSnap.docs.some(
        (d) => normalizeCategoryName(String(d.data().name ?? '')).toLowerCase() === name.toLowerCase()
      )
    ) {
      res.status(400).json({ error: 'Categoria já cadastrada.' });
      return;
    }
    const id = crypto.randomUUID();
    await db.collection(COLLECTIONS.categories).doc(id).set({ id, name, description, active: true });
    await writeAuditLog({
      userId: req.user!.id,
      userName: req.user!.name,
      operationType: 'CADASTRO_CATEGORIA',
      entityType: 'category',
      entityId: id,
      details: `Categoria criada: "${name}"${description ? ` (${description})` : ''}`,
    });
    res.status(201).json({ id, name, description, active: true });
  })
);

authAndConfigRouter.delete(
  '/config/categories/:id',
  requireAuth,
  requireRole(['admin']),
  asyncHandler(async (req: AuthedRequest, res: Response) => {
    const catId = String(req.params.id);
    const catSnap = await db.collection(COLLECTIONS.categories).doc(catId).get();
    if (!catSnap.exists) {
      res.status(404).json({ error: 'Categoria não encontrada.' });
      return;
    }
    const catName = normalizeCategoryName(String(catSnap.data()?.name ?? ''));
    const prodSnap = await db.collection(COLLECTIONS.products).get();
    const inUse = prodSnap.docs.some(
      (d) => normalizeCategoryName(String(d.data().category ?? '')) === catName && Boolean(catName)
    );
    if (inUse) {
      res.status(400).json({
        error: 'Não é possível excluir esta categoria pois há produtos cadastrados vinculados a ela.',
      });
      return;
    }
    await db.collection(COLLECTIONS.categories).doc(catId).delete();
    await writeAuditLog({
      userId: req.user!.id,
      userName: req.user!.name,
      operationType: 'EXCLUSAO_CATEGORIA',
      entityType: 'category',
      entityId: catId,
      details: `Categoria excluída (${catName || catId})`,
    });
    res.json({ ok: true });
  })
);

authAndConfigRouter.post(
  '/config/units',
  requireAuth,
  requireRole(['admin']),
  asyncHandler(async (req: AuthedRequest, res: Response) => {
    const code = String(req.body?.code ?? '').trim().toUpperCase();
    const name = String(req.body?.name ?? '').trim().toUpperCase();
    if (!code || !name) {
      res.status(400).json({ error: 'Sigla e nome da unidade são obrigatórios.' });
      return;
    }
    const existingSnap = await db.collection(COLLECTIONS.units).get();
    if (existingSnap.docs.some((d) => String(d.data().code ?? '').trim().toUpperCase() === code)) {
      res.status(400).json({ error: 'Unidade já cadastrada.' });
      return;
    }
    const id = crypto.randomUUID();
    await db.collection(COLLECTIONS.units).doc(id).set({ id, code, name, active: true });
    res.status(201).json({ id, code, name, active: true });
  })
);

authAndConfigRouter.delete(
  '/config/units/:id',
  requireAuth,
  requireRole(['admin']),
  asyncHandler(async (req: AuthedRequest, res: Response) => {
    await db.collection(COLLECTIONS.units).doc(String(req.params.id)).delete();
    res.json({ ok: true });
  })
);

authAndConfigRouter.post(
  '/config/movement-types',
  requireAuth,
  requireRole(['admin']),
  asyncHandler(async (req: AuthedRequest, res: Response) => {
    const direction = req.body?.direction === 'exit' ? 'exit' : 'entry';
    const name = String(req.body?.name ?? '').trim().toUpperCase();
    const stockPool = normalizeStockPool(req.body?.stockPool);
    if (!name) {
      res.status(400).json({ error: 'Nome do tipo de movimentação obrigatório.' });
      return;
    }
    const existingSnap = await db.collection(COLLECTIONS.movementTypes).get();
    if (
      existingSnap.docs.some(
        (d) =>
          d.data().direction === direction &&
          String(d.data().name ?? '').trim().toLowerCase() === name.toLowerCase()
      )
    ) {
      res.status(400).json({ error: 'Tipo de movimentação já existe.' });
      return;
    }
    const id = crypto.randomUUID();
    await db
      .collection(COLLECTIONS.movementTypes)
      .doc(id)
      .set({ id, direction, name, stockPool, active: true });
    res.status(201).json({ id, direction, name, stockPool, active: true });
  })
);

authAndConfigRouter.delete(
  '/config/movement-types/:id',
  requireAuth,
  requireRole(['admin']),
  asyncHandler(async (req: AuthedRequest, res: Response) => {
    await db.collection(COLLECTIONS.movementTypes).doc(String(req.params.id)).delete();
    res.json({ ok: true });
  })
);

authAndConfigRouter.put(
  '/config/settings',
  requireAuth,
  requireRole(['admin']),
  asyncHandler(async (req: AuthedRequest, res: Response) => {
    const { expiryAlert1, expiryAlert2, expiryAlert3, defaultStockUnit, warehouseName } = req.body ?? {};
    const ops: Array<(batch: Store.WriteBatch) => void> = [];

    if (Number(expiryAlert1) > 0) {
      ops.push((b) =>
        b.set(db.collection(COLLECTIONS.settings).doc('expiry_alert_1'), {
          key: 'expiry_alert_1',
          value: String(Number(expiryAlert1)),
        })
      );
    }
    if (Number(expiryAlert2) > 0) {
      ops.push((b) =>
        b.set(db.collection(COLLECTIONS.settings).doc('expiry_alert_2'), {
          key: 'expiry_alert_2',
          value: String(Number(expiryAlert2)),
        })
      );
    }
    if (Number(expiryAlert3) > 0) {
      ops.push((b) =>
        b.set(db.collection(COLLECTIONS.settings).doc('expiry_alert_3'), {
          key: 'expiry_alert_3',
          value: String(Number(expiryAlert3)),
        })
      );
    }
    if (defaultStockUnit) {
      ops.push((b) =>
        b.set(db.collection(COLLECTIONS.settings).doc('default_stock_unit'), {
          key: 'default_stock_unit',
          value: String(defaultStockUnit).trim().toUpperCase(),
        })
      );
    }
    if (warehouseName) {
      ops.push((b) =>
        b.set(db.collection(COLLECTIONS.settings).doc('warehouse_name'), {
          key: 'warehouse_name',
          value: String(warehouseName).trim().toUpperCase(),
        })
      );
    }

    if (ops.length > 0) {
      await commitInChunks(ops);
    }

    await writeAuditLog({
      userId: req.user!.id,
      userName: req.user!.name,
      operationType: 'CONFIGURACAO',
      entityType: 'settings',
      entityId: 'global',
      details: `Alertas de vencimento: ${expiryAlert1}/${expiryAlert2}/${expiryAlert3} dias`,
    });

    res.json({ ok: true });
  })
);

authAndConfigRouter.put(
  '/config/min-stock/batch',
  requireAuth,
  requireRole(['admin', 'operador']),
  asyncHandler(async (req: AuthedRequest, res: Response) => {
    const updates = Array.isArray(req.body?.updates) ? req.body.updates : [];
    const now = new Date().toISOString();
    const ops: Array<(batch: Store.WriteBatch) => void> = [];
    for (const u of updates) {
      const val = Number(u?.minStock);
      if (u?.id && Number.isFinite(val) && val >= 0) {
        ops.push((b) =>
          b.update(db.collection(COLLECTIONS.products).doc(String(u.id)), {
            minStock: val,
            updatedAt: now,
          })
        );
      }
    }
    if (ops.length > 0) {
      await commitInChunks(ops);
    }
    res.json({ ok: true });
  })
);

// ==================== USERS & AUDIT ====================

authAndConfigRouter.get(
  '/users',
  requireAuth,
  requireRole(['admin']),
  asyncHandler(async (_req: AuthedRequest, res: Response) => {
    const snap = await db.collection(COLLECTIONS.users).get();
    const users = snap.docs
      .map((d) => {
        const u = d.data() as Record<string, unknown>;
        return {
          id: String(u.id ?? d.id),
          name: String(u.name ?? ''),
          email: String(u.email ?? ''),
          role: String(u.role ?? 'consulta'),
          active: Boolean(u.active),
          createdAt: String(u.createdAt ?? ''),
        };
      })
      .sort((a, b) => a.name.localeCompare(b.name));
    res.json({ users });
  })
);

authAndConfigRouter.post(
  '/users',
  requireAuth,
  requireRole(['admin']),
  asyncHandler(async (req: AuthedRequest, res: Response) => {
    const { name, email, password, role } = req.body ?? {};
    if (!name || !email || !password || !['admin', 'operador', 'consulta', 'conferente'].includes(role)) {
      res.status(400).json({ error: 'Preencha nome, e-mail, senha e perfil válido.' });
      return;
    }
    const cleanEmail = String(email).trim().toLowerCase();
    if (isReservedAdministratorEmail(cleanEmail) && !isPrivilegedAdministrator(req.user!)) {
      res.status(403).json({error:'Somente os administradores responsáveis podem cadastrar esta identidade.'}); return;
    }
    if (!String(name).trim() || !validNewPassword(password) || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(cleanEmail)) {
      res.status(400).json({error:'Informe nome, e-mail válido e senha entre 12 e 128 caracteres.'}); return;
    }
    const id = crypto.randomUUID(), now = new Date().toISOString();
    await db.runTransaction(async tx => {
      const existing=await tx.get(db.collection(COLLECTIONS.users));
      if(existing.docs.some(d=>String(d.data().email||'').trim().toLowerCase()===cleanEmail)) throw Object.assign(new Error('E-mail já cadastrado.'),{statusCode:409});
      tx.set(db.collection(COLLECTIONS.users).doc(id),{id,name:String(name).trim(),email:cleanEmail,passwordHash:hashPassword(password),role,active:true,createdAt:now});
      const audit=buildAuditLogDoc({userId:req.user!.id,userName:req.user!.name,operationType:'CONFIGURACAO',entityType:'user',entityId:id,details:`Usuário ${String(name).trim()} (${role}) criado`});
      tx.set(db.collection(COLLECTIONS.auditLogs).doc(audit.id),audit);
    });

    res.status(201).json({ id });
  })
);

authAndConfigRouter.put(
  '/users/:id',
  requireAuth,
  requireRole(['admin']),
  asyncHandler(async (req: AuthedRequest, res: Response) => {
    const id = String(req.params.id);
    const { name, role, active, password } = req.body ?? {};
    const userRef = db.collection(COLLECTIONS.users).doc(id);
    await db.runTransaction(async tx => {
    const existing = await tx.get(userRef);
    if (!existing.exists) {
      throw Object.assign(new Error('Usuário não encontrado.'),{statusCode:404});
    }

    const previous = existing.data()!;
    if (isReservedAdministratorEmail(previous.email) && !isPrivilegedAdministrator(req.user!)) {
      throw Object.assign(new Error('Esta conta só pode ser alterada pelos administradores responsáveis.'),{statusCode:403});
    }
    if ((name !== undefined && !String(name).trim()) || (role !== undefined && !['admin', 'operador', 'consulta', 'conferente'].includes(role)) || (active !== undefined && typeof active !== 'boolean')) {
      throw Object.assign(new Error('Nome, perfil ou situação inválidos.'),{statusCode:400});
    }
    if (password !== undefined && !validNewPassword(password)) {
      throw Object.assign(new Error('A senha deve ter entre 12 e 128 caracteres.'),{statusCode:400});
    }
    if (previous.active === true && previous.role === 'admin' && (active === false || (role !== undefined && role !== 'admin'))) {
      const users = await tx.get(db.collection(COLLECTIONS.users));
      if (!users.docs.some(d => d.id !== id && d.data().active === true && d.data().role === 'admin')) {
        throw Object.assign(new Error('Mantenha ao menos um administrador ativo no sistema.'), {statusCode:400});
      }
      if (isPrivilegedAdministrator(previous) && !users.docs.some(d => d.id !== id && isPrivilegedAdministrator(d.data()))) {
        throw Object.assign(new Error('Mantenha ao menos um administrador responsável ativo.'), {statusCode:400});
      }
    }
    const updateData: Record<string, unknown> = {
      name: name === undefined ? previous.name : String(name).trim(),
      role: role === undefined ? previous.role : role,
      active: active === undefined ? previous.active : active,
      updatedAt: new Date().toISOString(),
    };
    if (password !== undefined) {
      updateData.passwordHash = hashPassword(String(password));
    }
    if (password !== undefined || active === false) {
      // A reset/deactivation must revoke already-issued credentials atomically.
      const sessions = await tx.get(db.collection(COLLECTIONS.sessions).where('userId', '==', id));
      for (const session of sessions.docs) tx.delete(session.ref);
    }

    tx.update(userRef,updateData);

    const audit=buildAuditLogDoc({
      userId: req.user!.id,
      userName: req.user!.name,
      operationType: 'CONFIGURACAO',
      entityType: 'user',
      entityId: id,
      details: `Usuário "${updateData.name}" atualizado (${updateData.role}, ${updateData.active ? 'Ativo' : 'Inativo'})`,
    });
    tx.set(db.collection(COLLECTIONS.auditLogs).doc(audit.id),audit);
    });

    res.json({ ok: true });
  })
);

authAndConfigRouter.get(
  '/audit-logs',
  requireAuth,
  asyncHandler(async (req: AuthedRequest, res: Response) => {
    const op = String(req.query.operationType ?? '').trim();
    const search = String(req.query.q ?? '').trim().toLowerCase();

    const snap = op
      ? await db.collection(COLLECTIONS.auditLogs).where('operationType', '==', op).get()
      : await db.collection(COLLECTIONS.auditLogs).orderBy('timestamp', 'desc').limit(300).get();

    let logs = snap.docs.map((d) => {
      const l = d.data() as Record<string, unknown>;
      return {
        id: String(l.id ?? d.id),
        timestamp: String(l.timestamp ?? ''),
        userId: String(l.userId ?? ''),
        userName: String(l.userName ?? ''),
        operationType: String(l.operationType ?? ''),
        entityType: String(l.entityType ?? ''),
        entityId: String(l.entityId ?? ''),
        productName: String(l.productName ?? ''),
        originalQty: l.originalQty ?? null,
        unitUsed: String(l.unitUsed ?? ''),
        convertedQty: l.convertedQty ?? null,
        positionCode: String(l.positionCode ?? ''),
        invoiceNumber: String(l.invoiceNumber ?? ''),
        details: String(l.details ?? ''),
      };
    });

    if (search) {
      logs = logs.filter((l) => {
        const hay = `${l.productName} ${l.userName} ${l.positionCode} ${l.invoiceNumber} ${l.details}`.toLowerCase();
        return hay.includes(search);
      });
    }

    logs.sort((a, b) => b.timestamp.localeCompare(a.timestamp));
    res.json({ logs: logs.slice(0, 300) });
  })
);

// ==================== ADMIN BACKUP EXPORT / IMPORT ====================

authAndConfigRouter.get(
  '/admin/backup/export',
  requireAuth,
  requireRole(['admin']),
  requirePrivilegedAdministrator,
  asyncHandler(async (req: AuthedRequest, res: Response) => {
    const exportable = Object.entries(COLLECTIONS).filter(([k]) => k !== 'sessions');
    const collectionsData: Record<string, Array<{ docId: string; data: Record<string, unknown> }>> = {};

    const client = await pool.connect();
    try {
      await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
      for (const [, colName] of exportable) {
        const result = await client.query('SELECT doc_id, data FROM gda_documents WHERE collection=$1 ORDER BY doc_id', [colName]);
        collectionsData[colName] = result.rows.map(row => ({docId:row.doc_id,data:row.data}));
      }
      await client.query('COMMIT');
    } catch (error) { await client.query('ROLLBACK'); throw error; }
    finally { client.release(); }

    await writeAuditLog({
      userId: req.user!.id,
      userName: req.user!.name,
      operationType: 'BACKUP_EXPORTACAO',
      entityType: 'system',
      entityId: 'postgresql_snapshot',
      details: `Exportação manual de snapshot PostgreSQL realizada (${exportable.length} coleções).`,
    });

    res.json({
      exportedAt: new Date().toISOString(),
      exportedBy: req.user!.name,
      collections: collectionsData,
    });
  })
);

authAndConfigRouter.post(
  '/admin/backup/import',
  requireAuth,
  requireRole(['admin']),
  requirePrivilegedAdministrator,
  asyncHandler(async (req: AuthedRequest, res: Response) => {
    const payload = req.body?.collections;
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
      res.status(400).json({ error: 'Formato de backup inválido.' });
      return;
    }

    const allowedCollections = new Set<string>(Object.values(COLLECTIONS).filter(c => c !== COLLECTIONS.sessions));
    const documents:Array<{collection:string;ref:Store.DocumentReference;data:Record<string,unknown>}>=[];
    for (const [collection, docs] of Object.entries(payload as Record<string,unknown>)) {
      if (!allowedCollections.has(collection)) throw Object.assign(new Error('Coleção não permitida no backup.'),{statusCode:400});
      if (!Array.isArray(docs)) throw Object.assign(new Error('Documentos de backup inválidos.'),{statusCode:400});
      const seen = new Set<string>();
      for (const item of docs) {
        const {docId,data} = item ?? {};
        if (typeof docId !== 'string' || !docId || /[\/\u0000]/.test(docId) || !data || typeof data !== 'object' || Array.isArray(data) || seen.has(docId)) {
          throw Object.assign(new Error('Documento de backup inválido ou repetido.'),{statusCode:400});
        }
        seen.add(docId);documents.push({collection,ref:db.collection(collection).doc(docId),data});
      }
    }
    if (documents.length > 50000) throw Object.assign(new Error('Use a restauração administrativa da VPS para backups com mais de 50 mil documentos.'),{statusCode:400});
    await db.runTransaction(async tx => {
      const incomingUsers=documents.filter(d=>d.collection===COLLECTIONS.users);
      if (incomingUsers.length) {
        const users=await tx.get(db.collection(COLLECTIONS.users));const merged=new Map(users.docs.map(d=>[d.id,d.data()]));
        for (const doc of incomingUsers) {
          const user={...merged.get(doc.ref.id),...doc.data};
          if (typeof user.name !== 'string' || !user.name.trim() || typeof user.email !== 'string' || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(user.email) || !['admin','operador','consulta','conferente'].includes(user.role) || typeof user.active !== 'boolean' || !/^[a-f0-9]{32}:[a-f0-9]{128}$/i.test(String(user.passwordHash||''))) {
            throw Object.assign(new Error('Cadastro de usuário inválido no backup.'),{statusCode:400});
          }
          merged.set(doc.ref.id,user);
        }
        if (![...merged.values()].some(isPrivilegedAdministrator)) throw Object.assign(new Error('A restauração deve manter um administrador responsável ativo.'),{statusCode:400});
        for (const doc of incomingUsers) {
          const sessions=await tx.get(db.collection(COLLECTIONS.sessions).where('userId','==',doc.ref.id));
          for (const session of sessions.docs) tx.delete(session.ref);
        }
      }
      // One transaction prevents a late invalid document from leaving a partial restore.
      for (const doc of documents) tx.set(doc.ref,doc.data,{merge:true});
      const audit=buildAuditLogDoc({userId:req.user!.id,userName:req.user!.name,operationType:'BACKUP_RESTAURACAO',entityType:'system',entityId:'postgresql_restore',details:`Restauração mesclada de snapshot aplicada (${documents.length} documento(s)).`});
      tx.set(db.collection(COLLECTIONS.auditLogs).doc(audit.id),audit);
    });
    const importedDocs = documents.length;

    res.json({ ok: true, importedDocs });
  })
);
