import {stockValues,moneyTotal} from '../../shared/productValues.ts';
import {returnInfo,type ReturnInfo} from '../../shared/returns.ts';
import {recordNoStockReturn} from '../returnRecords.ts';
import {registrationDate} from '../registrationDate.ts';
import type * as Store from '../postgresDocumentStore.ts';
import express, { type Response } from 'express';
import crypto from 'node:crypto';
import {
  db,
  COLLECTIONS,
  UNITS_EPSILON,
  roundUnits,
  roundUnitsToBoxes,
  computeMovementUnitsAndBoxes,
  getDocUnits,
  normalizePos,
  buildAuditLogDoc,
  computeNextPositionStatus,
} from '../database.ts';
import {
  type AuthedRequest,
  type ProductLookupRow,
  type StockPool,
  asyncHandler,
  requireAuth,
  requireRole,
  loadProductLookupIndices,
  normalizeStockPool,
  getStockPoolLabel,
  resolveEntryStockPool,
  resolveEntryStockPoolWithOverride,
  resolveExitStockPool,
  sortLotsFEFO,
  mapProductRow,
} from '../helpers.ts';
import { MAX_XML_FILES_PER_BATCH, normalizeNfeGtin, parseNfeXml } from '../nfeParser.ts';

export const xmlImportRouter = express.Router();

function resolveXmlRowProductServer(params: {
  direction: 'entry' | 'exit';
  ean: string;
  xmlProductCode: string;
  manualProductId: string;
  byId: Map<string, ProductLookupRow>;
  byEan: Map<string, ProductLookupRow[]>;
  byCode: Map<string, ProductLookupRow[]>;
}): { product?: ProductLookupRow; identifiedBy?: 'ean' | 'code' | 'manual'; error?: string } {
  const eanClean = normalizeNfeGtin(params.ean);
  const codeClean = params.xmlProductCode.trim();
  const codeKey = codeClean.toUpperCase();
  const codeLabel = params.direction === 'entry' ? 'código de caixa' : 'código de saída';

  if (params.manualProductId) {
    const manualProd = params.byId.get(params.manualProductId);
    if (!manualProd) {
      return { error: 'Produto selecionado manualmente não encontrado no cadastro.' };
    }
    return { product: manualProd, identifiedBy: 'manual' };
  }

  if (eanClean) {
    const eanMatches = params.byEan.get(eanClean) ?? [];
    if (eanMatches.length === 0) {
      return { error: `Produto não identificado pelo EAN "${eanClean}".` };
    }
    if (eanMatches.length > 1) {
      return { error: `EAN "${eanClean}" duplicado no cadastro. Conferência manual obrigatória.` };
    }
    const product = eanMatches[0];
    if (codeKey) {
      const codeMatches = params.byCode.get(codeKey) ?? [];
      if (codeMatches.length > 0 && !codeMatches.some((m) => m.id === product.id)) {
        return {
          error: `Conflito: EAN "${eanClean}" pertence a "${product.name}", mas o código "${codeClean}" pertence a "${codeMatches[0].name}".`,
        };
      }
    }
    return { product, identifiedBy: 'ean' };
  }

  if (!codeKey) {
    return { error: 'EAN ausente (SEM GTIN) e código do produto não informado.' };
  }

  const codeMatches = params.byCode.get(codeKey) ?? [];
  if (codeMatches.length === 0) {
    return { error: `Sem EAN válido e ${codeLabel} "${codeClean}" não encontrado no cadastro.` };
  }
  if (codeMatches.length > 1) {
    return { error: `Mais de um produto encontrado para o código "${codeClean}". Selecione manualmente.` };
  }
  return { product: codeMatches[0], identifiedBy: 'code' };
}

xmlImportRouter.post(
  '/xml-imports/parse',
  requireAuth,
  requireRole(['admin', 'operador']),
  asyncHandler(async (req: AuthedRequest, res: Response) => {
    const direction = req.body?.direction === 'exit' ? 'exit' : 'entry';
    const otherDirection = direction === 'entry' ? 'exit' : 'entry';
    const files = Array.isArray(req.body?.files) ? req.body.files : [];

    if (files.length === 0) {
      res.status(400).json({ error: 'Selecione ao menos um arquivo XML de NF-e.' });
      return;
    }
    if (files.length > MAX_XML_FILES_PER_BATCH) {
      res.status(400).json({ error: `Limite máximo de ${MAX_XML_FILES_PER_BATCH} arquivos XML por operação.` });
      return;
    }

    const parsedDocs: Array<
      ReturnType<typeof parseNfeXml> & {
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
      }
    > = [];
    const parseErrors: Array<{ fileName: string; error: string }> = [];
    const seenKeysInBatch = new Set<string>();
    const rawDocs: ReturnType<typeof parseNfeXml>[] = [];

    for (const rawFile of files) {
      const fileName = String(rawFile?.fileName ?? 'arquivo.xml').slice(0, 200);
      const content = typeof rawFile?.content === 'string' ? rawFile.content : '';
      try {
        const doc = parseNfeXml(fileName, content, {
          strictEan13StartingWith7: direction === 'exit',
        });
        if (seenKeysInBatch.has(doc.accessKey)) {
          parseErrors.push({
            fileName,
            error: `Nota NF ${doc.invoiceNumber} (chave ${doc.accessKey}) selecionada em duplicidade neste lote.`,
          });
          continue;
        }
        seenKeysInBatch.add(doc.accessKey);
        rawDocs.push(doc);
      } catch (err) {
        parseErrors.push({
          fileName,
          error: err instanceof Error ? err.message : 'Erro ao interpretar arquivo XML.',
        });
      }
    }

    const [sameSnaps, oppSnaps] = await Promise.all([
      Promise.all(
        rawDocs.map((d) => db.collection(COLLECTIONS.importedInvoices).doc(`${d.accessKey}_${direction}`).get())
      ),
      Promise.all(
        rawDocs.map((d) => db.collection(COLLECTIONS.importedInvoices).doc(`${d.accessKey}_${otherDirection}`).get())
      ),
    ]);

    rawDocs.forEach((doc, i) => {
      const sameData = sameSnaps[i].exists ? (sameSnaps[i].data() as Record<string, unknown>) : null;
      const oppData = oppSnaps[i].exists ? (oppSnaps[i].data() as Record<string, unknown>) : null;

      parsedDocs.push({
        ...doc,
        duplicateConfirmed:
          sameData && sameData.status === 'Confirmada'
            ? {
                invoiceNumber: String(sameData.invoiceNumber ?? ''),
                confirmedAt: String(sameData.confirmedAt ?? ''),
                confirmedByName: String(sameData.confirmedByName ?? ''),
                xmlImportId: String(sameData.xmlImportId ?? ''),
              }
            : null,
        oppositeDirectionConfirmed:
          oppData && oppData.status === 'Confirmada'
            ? {
                invoiceNumber: String(oppData.invoiceNumber ?? ''),
                direction: String(oppData.direction ?? otherDirection),
                confirmedAt: String(oppData.confirmedAt ?? ''),
                confirmedByName: String(oppData.confirmedByName ?? ''),
              }
            : null,
      });
    });

    res.json({ invoices: parsedDocs, parseErrors });
  })
);

xmlImportRouter.post(
  '/xml-imports/confirm',
  requireAuth,
  requireRole(['admin', 'operador']),
  asyncHandler(async (req: AuthedRequest, res: Response) => {
    const direction: 'entry' | 'exit' = req.body?.direction === 'exit' ? 'exit' : 'entry';
    const invoices = Array.isArray(req.body?.invoices) ? req.body.invoices : [];
    const rows = Array.isArray(req.body?.rows) ? req.body.rows : [];
    const allowNegativeOverride = Boolean(req.body?.allowNegativeOverride);
    const negativeJustification = String(req.body?.negativeJustification ?? '').trim();
    const allowExpiredOverride = Boolean(req.body?.allowExpiredOverride);
    const expiredJustification = String(req.body?.expiredJustification ?? '').trim();
    const loadNumber = ''; // Assigned only when assembling a load.

    if (invoices.length === 0 || rows.length === 0) {
      res.status(400).json({ error: 'Nenhuma nota ou item válido enviado para confirmação.' });
      return;
    }
    const [{ byId, byEan, byEntryCode, byExitCode }, typesSnap] = await Promise.all([
      loadProductLookupIndices(),
      db.collection(COLLECTIONS.movementTypes).where('direction', '==', direction).get(),
    ]);

    const typesMap = new Map<string, StockPool>();
    for (const d of typesSnap.docs) {
      const t = d.data() as { name: string; stockPool?: string; active?: boolean };
      if (t.active === false) continue;
      typesMap.set(String(t.name).trim().toLowerCase(), normalizeStockPool(t.stockPool));
    }

    const invoiceMetaMap = new Map<
      string,
      {
        xmlImportId: string;
        existingPartial: boolean;
        existingProcessed: number;
        existingLots: number;
        accessKey: string;
        invoiceNumber: string;
        series: string;
        issueDate: string;
        issuerName: string;
        issuerDoc: string;
        recipientName: string;
        recipientDoc: string;
        recipientAddress: string;
        fileName: string;
        xmlSha256: string;
        totalOriginalRows: number;
        savedInCall: number;
        lotsInCall: number;
        errorsInCall: string[];
        alreadyConfirmedError: string;
      }
    >();

    const accessKeys: string[] = [];
    for (const inv of invoices) {
      const ak = String(inv.accessKey ?? '').replace(/\D/g, '');
      if (/^\d{44}$/.test(ak)) accessKeys.push(ak);
    }

    const [dupSnaps, partialSnaps] = await Promise.all([
      Promise.all(
        accessKeys.map((ak) => db.collection(COLLECTIONS.importedInvoices).doc(`${ak}_${direction}`).get())
      ),
      Promise.all(accessKeys.map((ak) => db.collection(COLLECTIONS.xmlImports).where('accessKey', '==', ak).get())),
    ]);

    let keyIdx = 0;
    for (const inv of invoices) {
      const accessKey = String(inv.accessKey ?? '').replace(/\D/g, '');
      if (!/^\d{44}$/.test(accessKey)) continue;

      const dupSnap = dupSnaps[keyIdx];
      const dupData = dupSnap.exists ? (dupSnap.data() as Record<string, unknown>) : null;
      const dupConfirmed = dupData && !['Estornada','Processando XML'].includes(String(dupData.status)) ? dupData : null;

      const partialDocs = partialSnaps[keyIdx].docs
        .map((d) => d.data() as Record<string, unknown>)
        .filter((x) => x.direction === direction && x.status === 'Parcial')
        .sort((a, b) => String(b.importedAt ?? '').localeCompare(String(a.importedAt ?? '')));
      const partial = partialDocs[0] ?? null;

      keyIdx += 1;

      invoiceMetaMap.set(accessKey, {
        xmlImportId: partial ? String(partial.id) : crypto.randomUUID(),
        existingPartial: Boolean(partial),
        existingProcessed: partial ? Number(partial.processedItems ?? 0) : 0,
        existingLots: partial ? Number(partial.lotsRegistered ?? 0) : 0,
        accessKey,
        invoiceNumber: String(inv.invoiceNumber ?? ''),
        series: String(inv.series ?? ''),
        issueDate: String(inv.issueDate ?? ''),
        issuerName: String(inv.issuerName ?? ''),
        issuerDoc: String(inv.issuerDoc ?? ''),
        recipientName: String(inv.recipientName ?? ''),
        recipientDoc: String(inv.recipientDoc ?? ''),
        recipientAddress: String(inv.recipientAddress ?? ''),
        fileName: String(inv.fileName ?? 'nfe.xml'),
        xmlSha256: String(inv.xmlSha256 ?? ''),
        totalOriginalRows: Math.max(
          Number(inv.totalOriginalRows ?? 0),
          partial ? Number(partial.totalItems ?? 0) : 0
        ),
        savedInCall: 0,
        lotsInCall: 0,
        errorsInCall: [],
        alreadyConfirmedError: dupConfirmed
          ? `Nota NF ${String(dupConfirmed.invoiceNumber ?? '')} já foi importada e confirmada em ${String(
              dupConfirmed.confirmedAt ?? ''
            )} por ${String(dupConfirmed.confirmedByName ?? '')}.`
          : '',
      });
    }

    const todayStr = registrationDate(new Date().toISOString());
    const now = new Date().toISOString();
    const savedRowKeys: string[] = [];
    const rowErrors: Array<{ rowKey: string; accessKey: string; invoiceNumber: string; message: string }> = [];
    let movedProductsCount = 0;
    let totalLotsCount = 0;

    // Process each row inside its own isolated Firestore transaction (mirrors SQLite SAVEPOINT isolation)
    for (let idx = 0; idx < rows.length; idx++) {
      const raw = rows[idx] as Record<string, unknown>;
      const rowKey = String(raw.rowKey ?? idx);
      const accessKey = String(raw.accessKey ?? '').replace(/\D/g, '');
      const invMeta = invoiceMetaMap.get(accessKey);
      const invoiceNumber = String(raw.invoiceNumber ?? invMeta?.invoiceNumber ?? '').trim();

      if (!invMeta) {
        rowErrors.push({ rowKey, accessKey, invoiceNumber, message: 'Nota fiscal de origem não informada.' });
        continue;
      }
      if (invMeta.alreadyConfirmedError) {
        invMeta.errorsInCall.push(invMeta.alreadyConfirmedError);
        rowErrors.push({ rowKey, accessKey, invoiceNumber, message: invMeta.alreadyConfirmedError });
        continue;
      }

      try {
        const clientRequestId = String(raw.clientRequestId ?? '').trim() || `xml_${direction}_${accessKey}_${idx}`;
        const issueDate = String(raw.issueDate ?? '').trim();
        const xmlProductCode = String(raw.xmlProductCode ?? '').trim();
        const xmlDescription = String(raw.xmlDescription ?? '').trim();
        const eanInput = normalizeNfeGtin(raw.ean);
        const manualProductId = String(raw.manualProductId ?? '').trim();
        const unitUsed = String(raw.unitUsed ?? '').trim().toUpperCase();
        const originalQty = Number(raw.originalQty);
        const movementType = String(raw.movementType ?? '').trim();
        const positionCode = normalizePos(String(raw.positionCode ?? ''));
        const lotNumber = String(raw.lotNumber ?? '').trim();
        const manufactureDate = String(raw.manufactureDate ?? '').trim();
        const expiryDate = String(raw.expiryDate ?? '').trim();
        const lotSumDivergence = Boolean(raw.lotSumDivergence);
        const multiPositionFefo = Boolean(raw.multiPositionFefo);
        const nItem = Number(raw.nItem ?? idx + 1);

        const msgs: string[] = [];
        if (!/^\d{4}-\d{2}-\d{2}$/.test(issueDate)) msgs.push('Data de emissão inválida');
        if (lotSumDivergence) msgs.push('Divergência entre soma das quantidades dos lotes e total do item no XML');

        const resolved = resolveXmlRowProductServer({
          direction,
          ean: eanInput,
          xmlProductCode,
          manualProductId,
          byId,
          byEan,
          byCode: direction === 'entry' ? byEntryCode : byExitCode,
        });
        const product = resolved.product;
        if (resolved.error) msgs.push(resolved.error);
        else if (product && direction === 'entry' && product.status !== 'Ativo') {
          msgs.push(`Produto "${product.name}" está inativo`);
        }

        if (!Number.isFinite(originalQty) || originalQty <= 0) {
          msgs.push('Quantidade do item deve ser maior que zero');
        }
        if (!movementType) {
          msgs.push(direction === 'entry' ? 'Tipo de entrada obrigatório' : 'Tipo de saída obrigatório');
        }
        if (manufactureDate && !/^\d{4}-\d{2}-\d{2}$/.test(manufactureDate)) {
          msgs.push('Data de fabricação inválida');
        }
        if (expiryDate && !/^\d{4}-\d{2}-\d{2}$/.test(expiryDate)) {
          msgs.push('Data de vencimento inválida');
        }

        let conversionFactor = 1;
        let convertedQty = 0;
        let convertedUnits = 0;
        if (product) {
          const entryU = product.entryUnit.toUpperCase();
          const stockU = product.stockUnit.toUpperCase();
          if (unitUsed !== entryU && unitUsed !== stockU) {
            msgs.push(`Unidade "${unitUsed || '-'}" incompatível com o cadastro (${entryU} / ${stockU})`);
          } else if (!Number.isFinite(product.qtyPerBox) || product.qtyPerBox <= 0) {
            msgs.push('Fator de conversão inválido');
          } else if (Number.isFinite(originalQty) && originalQty > 0) {
            const calc = computeMovementUnitsAndBoxes(originalQty, unitUsed, stockU, product.qtyPerBox);
            conversionFactor = calc.conversionFactor;
            convertedUnits = calc.convertedUnits;
            convertedQty = calc.convertedQty;
          }
        }

        let stockPool: StockPool = 'normal';
        if (direction === 'entry') {
          const entryPoolRes = resolveEntryStockPoolWithOverride(raw.stockPool, movementType, typesMap);
          if (entryPoolRes.error || !entryPoolRes.stockPool) {
            msgs.push(entryPoolRes.error || 'Estoque de destino inválido.');
          } else {
            stockPool = entryPoolRes.stockPool;
          }
        } else {
          const exitPoolRes = resolveExitStockPool(raw.stockPool, movementType, typesMap);
          if (exitPoolRes.error || !exitPoolRes.stockPool) {
            msgs.push(exitPoolRes.error || 'Estoque de origem inválido.');
          } else {
            stockPool = exitPoolRes.stockPool;
          }
        }

        let info:ReturnInfo|undefined;
        if(direction==='entry'&&product)try{info=returnInfo(raw,movementType,product,originalQty,unitUsed);if(info?.returnStockPool)stockPool=info.returnStockPool;}catch(e){msgs.push(e instanceof Error?e.message:'Devolução inválida.');}
        if (msgs.length > 0 || !product) {
          throw new Error(msgs.join('; '));
        }

        const safePerBox = Number.isFinite(product.qtyPerBox) && product.qtyPerBox > 0 ? product.qtyPerBox : 1;

        const rowOutcome = await db.runTransaction(async (tx) => {
          const idemCol = direction === 'entry' ? COLLECTIONS.entries : COLLECTIONS.exits;
          const idemSnap = await tx.get(db.collection(idemCol).where('clientRequestId', '==', clientRequestId).limit(1));
          if (!idemSnap.empty) {
            return { skippedIdem: true, lotsAdded: 0 };
          }

          if (direction === 'exit') {
            const lockRef = db.collection(COLLECTIONS.importedInvoices).doc(`${accessKey}_exit`);
            const lock = await tx.get(lockRef);
            if (lock.exists && lock.data()?.status !== 'Estornada' && !(lock.data()?.status === 'Processando XML' && lock.data()?.xmlImportId === invMeta.xmlImportId)) throw new Error('Nota já importada ou reservada para uma carga/conferência.');
            tx.set(lockRef, {id:`${accessKey}_exit`,accessKey,invoiceNumber,direction:'exit',status:'Processando XML',xmlImportId:invMeta.xmlImportId});
          }
          const balRef = db.collection(COLLECTIONS.stockBalances).doc(`${product.id}__${stockPool}`);

          if (direction === 'entry') {
            if(info&&!info.returnToStock){const id=crypto.randomUUID();recordNoStockReturn(tx,{id,clientRequestId,entryDate:registrationDate(now),issueDate,productId:product.id,entryCodeSnapshot:product.entryCode||xmlProductCode,eanSnapshot:eanInput||product.ean,productNameSnapshot:product.name,originalQty,unitUsed,conversionFactor,entryType:movementType,invoiceNumber,xmlImportId:invMeta.xmlImportId,accessKey,xmlProductCode,itemIndex:nItem,entryModality:'direta',conferenceStatus:'CONCLUÍDA – SEM RETORNO AO ESTOQUE',notes:String(raw.notes||'')},info,req.user!,now);return {skippedIdem:false,lotsAdded:0};}
            const posRef = positionCode ? db.collection(COLLECTIONS.warehousePositions).doc(positionCode) : null;
            const [balSnap, posSnap, posLotsSnap, posExitsSnap] = await Promise.all([
              tx.get(balRef),
              posRef ? tx.get(posRef) : Promise.resolve(null),
              positionCode
                ? tx.get(db.collection(COLLECTIONS.stockLots).where('positionCode', '==', positionCode))
                : Promise.resolve(null),
              positionCode
                ? tx.get(db.collection(COLLECTIONS.exits).where('positionCode', '==', positionCode))
                : Promise.resolve(null),
            ]);

            const entryId = crypto.randomUUID();
            const lotId = crypto.randomUUID();
            const entryCodeSnapshot = product.entryCode || xmlProductCode || '';
            const eanSnapshot = eanInput || product.ean || '';

            tx.set(db.collection(COLLECTIONS.entries).doc(entryId), {
              id: entryId,
              ...(info||{}),
              clientRequestId,
              entryDate: registrationDate(now),
              issueDate,
              productId: product.id,
              entryCodeSnapshot,
              eanSnapshot,
              productNameSnapshot: product.name,
              originalQty,
              unitUsed,
              conversionFactor,
              convertedQty,
              convertedUnits,
              lotNumber,
              manufactureDate,
              expiryDate,
              entryType: movementType,
              stockPool,
              positionCode,
              invoiceNumber,
              xmlImportId: invMeta.xmlImportId,
              accessKey,
              xmlProductCode,
              notes: `Entrada Direta XML (${invMeta.fileName}) · Emitente: ${invMeta.issuerName || '-'}`,
              entryModality: 'direta',
              conferenceStatus: 'CONCLUÍDA – ENTRADA DIRETA',
              status: 'Confirmada',
              reversalReason: '',
              reversedBy: '',
              reversedAt: '',
              userId: req.user!.id,
              userName: req.user!.name,
              createdAt: now,
            });

            tx.set(db.collection(COLLECTIONS.stockLots).doc(lotId), {
              id: lotId,
              productId: product.id,
              positionCode,
              stockPool,
              entryType: movementType,
              lotNumber,
              manufactureDate,
              expiryDate,
              invoiceNumber,
              entryId,
              initialQtyBoxes: convertedQty,
              remainingQtyBoxes: convertedQty,
              initialQtyUnits: convertedUnits,
              remainingQtyUnits: convertedUnits,
              createdAt: now,
              updatedAt: now,
            });

            const bData = balSnap.exists
              ? (balSnap.data() as {
                  totalEntries?: number;
                  totalExits?: number;
                  totalEntriesUnits?: number;
                  totalExitsUnits?: number;
                })
              : {};
            const prevEntriesUnits = getDocUnits(bData.totalEntriesUnits, bData.totalEntries, safePerBox);
            const totalExitsUnits = getDocUnits(bData.totalExitsUnits, bData.totalExits, safePerBox);
            const totalEntriesUnits = roundUnits(prevEntriesUnits + convertedUnits);
            const currentBalanceUnits = roundUnits(totalEntriesUnits - totalExitsUnits);
            tx.set(balRef, {
              productId: product.id,
              stockPool,
              totalEntriesUnits,
              totalExitsUnits,
              currentBalanceUnits,
              totalEntries: roundUnitsToBoxes(totalEntriesUnits, safePerBox),
              totalExits: roundUnitsToBoxes(totalExitsUnits, safePerBox),
              currentBalance: roundUnitsToBoxes(currentBalanceUnits, safePerBox),
              updatedAt: now,
            });

            if (posRef && posSnap && posSnap.exists && posLotsSnap && posExitsSnap) {
              const pData = posSnap.data() as { status?: string; statusNote?: string };
              let totalLotBoxes = convertedQty;
              let totalLotUnits = convertedUnits;
              for (const d of posLotsSnap.docs) {
                const ld = d.data();
                totalLotBoxes += Number(ld.remainingQtyBoxes ?? 0);
                totalLotUnits += Number(ld.remainingQtyUnits ?? ld.remainingQtyBoxes ?? 0);
              }
              const hasDeficit = posExitsSnap.docs.some(
                (ed) => ed.data().status === 'Confirmada' && Boolean(ed.data().negativeAuthorized)
              );
              const nextStatus = computeNextPositionStatus({
                currentStatus: String(pData.status ?? 'Livre'),
                statusNote: String(pData.statusNote ?? ''),
                totalLotBoxes,
                totalLotUnits,
                hasNegativeDeficitExit: hasDeficit,
              });
              tx.update(posRef, { status: nextStatus, updatedAt: now });
            }

            const invItemId = crypto.randomUUID();
            tx.set(db.collection(COLLECTIONS.invoiceItems).doc(invItemId), {
              id: invItemId,
              xmlImportId: invMeta.xmlImportId,
              accessKey,
              invoiceNumber,
              direction: 'entry',
              itemIndex: nItem,
              xmlProductCode,
              xmlDescription,
              xmlEan: eanInput,
              productId: product.id,
              productName: product.name,
              originalQty,
              unitUsed,
              conversionFactor,
              convertedQty,
              convertedUnits,
              lotNumber,
              manufactureDate,
              expiryDate,
              positionCode,
              movementType,
              stockPool,
              movementId: entryId,
              status: 'Confirmada',
              createdAt: now,
            });

            const trackId = crypto.randomUUID();
            tx.set(db.collection(COLLECTIONS.lotTracking).doc(trackId), {
              id: trackId,
              stockLotId: lotId,
              productId: product.id,
              direction: 'entry',
              movementId: entryId,
              accessKey,
              invoiceNumber,
              lotNumber,
              manufactureDate,
              expiryDate,
              positionCode,
              stockPool,
              qtyBoxes: convertedQty,
              qtyUnits: convertedUnits,
              userId: req.user!.id,
              userName: req.user!.name,
              createdAt: now,
            });

            const auditDoc = buildAuditLogDoc({
              userId: req.user!.id,
              userName: req.user!.name,
              operationType: 'IMPORTACAO_XML_ENTRADA',
              entityType: 'entry',
              entityId: entryId,
              productName: product.name,
              originalQty,
              unitUsed,
              convertedQty,
              positionCode,
              invoiceNumber,
              details: `Entrada Direta XML (CONCLUÍDA – ENTRADA DIRETA) | NF-e ${invoiceNumber} (${accessKey}) | ${getStockPoolLabel(stockPool)} | Tipo: ${movementType} | Lote: ${lotNumber || '-'} | Val: ${expiryDate || '-'} | Via ${resolved.identifiedBy}`,
            });
            tx.set(db.collection(COLLECTIONS.auditLogs).doc(auditDoc.id), auditDoc);

            return { skippedIdem: false, lotsAdded: 1 };
          } else {
            // EXIT with FEFO control
            const [prodLotsSnap, balSnap] = await Promise.all([
              tx.get(db.collection(COLLECTIONS.stockLots).where('productId', '==', product.id)),
              tx.get(balRef),
            ]);

            const allProdLots = sortLotsFEFO(
              prodLotsSnap.docs
                .map((d) => {
                  const l = d.data() as Record<string, unknown>;
                  const remUnits = getDocUnits(l.remainingQtyUnits, l.remainingQtyBoxes, safePerBox);
                  return {
                    id: String(l.id ?? d.id),
                    positionCode: normalizePos(String(l.positionCode ?? '')),
                    stockPool: normalizeStockPool(l.stockPool),
                    entryType: String(l.entryType ?? ''),
                    lotNumber: String(l.lotNumber ?? ''),
                    manufactureDate: String(l.manufactureDate ?? ''),
                    expiryDate: String(l.expiryDate ?? ''),
                    remainingQtyBoxes: roundUnitsToBoxes(remUnits, safePerBox),
                    remainingQtyUnits: remUnits,
                    createdAt: String(l.createdAt ?? ''),
                  };
                })
                .filter((l) => l.stockPool === stockPool && l.remainingQtyUnits > UNITS_EPSILON)
            );

            const posLots = positionCode
              ? allProdLots.filter((l) => l.positionCode === positionCode)
              : [
                  ...allProdLots.filter((l) => !l.positionCode),
                  ...allProdLots.filter((l) => Boolean(l.positionCode)),
                ];
            let candidateLots = posLots;
            if (multiPositionFefo && positionCode) {
              const otherPosLots = allProdLots.filter((l) => l.positionCode !== positionCode);
              candidateLots = [...posLots, ...otherPosLots];
            }

            candidateLots = sortLotsFEFO(candidateLots);
            if (expiryDate || lotNumber) {
              const exact = candidateLots.filter(
                (l) =>
                  (!expiryDate || l.expiryDate === expiryDate) &&
                  (!lotNumber || l.lotNumber.toUpperCase() === lotNumber.toUpperCase())
              );
              const expOnly = candidateLots.filter(
                (l) => expiryDate && l.expiryDate === expiryDate && !exact.includes(l)
              );
              const rest = candidateLots.filter((l) => !exact.includes(l) && !expOnly.includes(l));
              candidateLots = [...exact, ...expOnly, ...rest];
            }

            const totalAvailableUnits = roundUnits(candidateLots.reduce((s, l) => s + l.remainingQtyUnits, 0));
            const totalAvailableBoxes = roundUnitsToBoxes(totalAvailableUnits, safePerBox);
            let isNegativeAuth = false;

            if (totalAvailableUnits < convertedUnits - UNITS_EPSILON) {
              if (!allowNegativeOverride) {
                throw new Error(
                  `Saldo insuficiente${multiPositionFefo || !positionCode ? ' no estoque' : ` no Palete ${positionCode}`} (${getStockPoolLabel(
                    stockPool
                  )}). Disponível: ${totalAvailableBoxes} ${product.stockUnit} (${totalAvailableUnits} ${product.entryUnit}), solicitado: ${convertedQty} ${product.stockUnit} (${convertedUnits} ${product.entryUnit})`
                );
              }
              if (req.user!.role !== 'admin') {
                throw new Error('Somente um Administrador pode autorizar saída com saldo negativo.');
              }
              if (!negativeJustification) {
                throw new Error('Justificativa obrigatória para autorização de saldo negativo.');
              }
              isNegativeAuth = true;
            }

            let remainingToTakeUnits = convertedUnits;
            const plannedAllocations: Array<{
              lotId: string | null;
              lotNumber: string;
              manufactureDate: string;
              positionCode: string;
              expiryDate: string;
              qtyBoxes: number;
              qtyUnits: number;
              entryType?: string;
              isDeficit?: boolean;
            }> = [];

            for (const lot of candidateLots) {
              if (remainingToTakeUnits <= UNITS_EPSILON) break;
              if (lot.expiryDate && lot.expiryDate < todayStr) {
                if (!allowExpiredOverride) {
                  throw new Error(
                    `Lote vencido detectado (${lot.expiryDate}${lot.lotNumber ? ` · Lote ${lot.lotNumber}` : ''}${lot.positionCode ? ` no Palete ${lot.positionCode}` : ''}). Autorize saída de lote vencido ou selecione outro lote.`
                  );
                }
                if (req.user!.role !== 'admin') {
                  throw new Error('Somente um Administrador pode autorizar saída de lote vencido.');
                }
                if (!expiredJustification) {
                  throw new Error('Informe a justificativa para autorizar saída de lote vencido.');
                }
              }

              const takeUnits = roundUnits(Math.min(lot.remainingQtyUnits, remainingToTakeUnits));
              const takeBoxes = roundUnitsToBoxes(takeUnits, safePerBox);
              plannedAllocations.push({
                lotId: lot.id,
                lotNumber: lot.lotNumber || lotNumber,
                manufactureDate: lot.manufactureDate || manufactureDate,
                positionCode: lot.positionCode,
                expiryDate: lot.expiryDate,
                qtyBoxes: takeBoxes,
                qtyUnits: takeUnits,
                entryType: lot.entryType || undefined,
              });
              remainingToTakeUnits = roundUnits(remainingToTakeUnits - takeUnits);
            }

            if (remainingToTakeUnits > UNITS_EPSILON && isNegativeAuth) {
              plannedAllocations.push({
                lotId: null,
                lotNumber,
                manufactureDate,
                positionCode,
                expiryDate,
                qtyBoxes: roundUnitsToBoxes(remainingToTakeUnits, safePerBox),
                qtyUnits: remainingToTakeUnits,
                isDeficit: true,
              });
            }

            const touchedPosList = Array.from(
              new Set([positionCode, ...plannedAllocations.map((a) => a.positionCode)].filter(Boolean))
            );
            const [posSnaps, posLotsSnaps, posExitsSnaps] = await Promise.all([
              Promise.all(touchedPosList.map((p) => tx.get(db.collection(COLLECTIONS.warehousePositions).doc(p)))),
              Promise.all(
                touchedPosList.map((p) => tx.get(db.collection(COLLECTIONS.stockLots).where('positionCode', '==', p)))
              ),
              Promise.all(
                touchedPosList.map((p) => tx.get(db.collection(COLLECTIONS.exits).where('positionCode', '==', p)))
              ),
            ]);

            // WRITE PHASE
            const deductedUnitsByLot = new Map<string, number>();
            const deductedBoxesByLot = new Map<string, number>();
            for (const alloc of plannedAllocations) {
              if (alloc.lotId) {
                deductedUnitsByLot.set(
                  alloc.lotId,
                  roundUnits((deductedUnitsByLot.get(alloc.lotId) ?? 0) + alloc.qtyUnits)
                );
                deductedBoxesByLot.set(
                  alloc.lotId,
                  roundUnitsToBoxes(deductedUnitsByLot.get(alloc.lotId) ?? 0, safePerBox)
                );
                const lotRow = candidateLots.find((l) => l.id === alloc.lotId)!;
                const nextRemUnits = roundUnits(lotRow.remainingQtyUnits - alloc.qtyUnits);
                lotRow.remainingQtyUnits = nextRemUnits <= UNITS_EPSILON ? 0 : nextRemUnits;
                lotRow.remainingQtyBoxes = roundUnitsToBoxes(lotRow.remainingQtyUnits, safePerBox);
                tx.update(db.collection(COLLECTIONS.stockLots).doc(alloc.lotId), {
                  remainingQtyUnits: lotRow.remainingQtyUnits,
                  remainingQtyBoxes: lotRow.remainingQtyBoxes,
                  updatedAt: now,
                });
              }
            }

            const exitId = crypto.randomUUID();
            const exitCodeSnapshot = product.exitCode || xmlProductCode || '';
            const eanSnapshot = eanInput || product.ean || '';
            const primaryExpiry = plannedAllocations.find((a) => a.expiryDate)?.expiryDate || expiryDate || '';
            const primaryLotNum = plannedAllocations.find((a) => a.lotNumber)?.lotNumber || lotNumber || '';

            tx.set(db.collection(COLLECTIONS.exits).doc(exitId), {
              id: exitId,
              clientRequestId,
              exitDate: registrationDate(now),
              issueDate,
              productId: product.id,
              exitCodeSnapshot,
              eanSnapshot,
              productNameSnapshot: product.name,
              originalQty,
              unitUsed,
              conversionFactor,
              convertedQty,
              convertedUnits,
              lotNumber: primaryLotNum,
              manufactureDate,
              expiryDate: primaryExpiry,
              lotAllocations: plannedAllocations.map((a) => ({
                lotId: a.lotId,
                lotNumber: a.lotNumber,
                positionCode: a.positionCode,
                expiryDate: a.expiryDate,
                qtyBoxes: a.qtyBoxes,
                qtyUnits: a.qtyUnits,
                ...(a.entryType ? { entryType: a.entryType } : {}),
                ...(a.isDeficit ? { isDeficit: true } : {}),
              })),
              exitType: movementType,
              stockPool,
              positionCode,
              invoiceNumber,
              loadNumber,
              exitModality: 'xml_sem_conferencia',
              xmlImportId: invMeta.xmlImportId,
              accessKey,
              xmlProductCode,
              notes: `Saída XML sem Conferência · Carga ${loadNumber} (${invMeta.fileName})${
                allowExpiredOverride && expiredJustification
                  ? ` | Lote vencido autorizado: ${expiredJustification}`
                  : ''
              }`,
              negativeAuthorized: isNegativeAuth,
              negativeJustification,
              status: 'Confirmada',
              reversalReason: '',
              reversedBy: '',
              reversedAt: '',
              userId: req.user!.id,
              userName: req.user!.name,
              createdAt: now,
            });

            const bData = balSnap.exists
              ? (balSnap.data() as {
                  totalEntries?: number;
                  totalExits?: number;
                  totalEntriesUnits?: number;
                  totalExitsUnits?: number;
                })
              : {};
            const totalEntriesUnits = getDocUnits(bData.totalEntriesUnits, bData.totalEntries, safePerBox);
            const prevExitsUnits = getDocUnits(bData.totalExitsUnits, bData.totalExits, safePerBox);
            const totalExitsUnits = roundUnits(prevExitsUnits + convertedUnits);
            const currentBalanceUnits = roundUnits(totalEntriesUnits - totalExitsUnits);
            tx.set(balRef, {
              productId: product.id,
              stockPool,
              totalEntriesUnits,
              totalExitsUnits,
              currentBalanceUnits,
              totalEntries: roundUnitsToBoxes(totalEntriesUnits, safePerBox),
              totalExits: roundUnitsToBoxes(totalExitsUnits, safePerBox),
              currentBalance: roundUnitsToBoxes(currentBalanceUnits, safePerBox),
              updatedAt: now,
            });

            touchedPosList.forEach((pos, pIdx) => {
              if (!posSnaps[pIdx].exists) return;
              if (isNegativeAuth && pos === positionCode) {
                tx.update(db.collection(COLLECTIONS.warehousePositions).doc(pos), {
                  status: 'Verificar',
                  statusNote: `Saldo negativo autorizado (XML): ${negativeJustification}`,
                  updatedAt: now,
                });
              } else {
                const pData = posSnaps[pIdx].data() as { status?: string; statusNote?: string };
                let totalLotBoxes = 0;
                let totalLotUnits = 0;
                for (const d of posLotsSnaps[pIdx].docs) {
                  const ld = d.data();
                  const dedBoxes = deductedBoxesByLot.get(d.id) ?? 0;
                  const dedUnits = deductedUnitsByLot.get(d.id) ?? 0;
                  totalLotBoxes += Math.max(0, Number(ld.remainingQtyBoxes ?? 0) - dedBoxes);
                  totalLotUnits += Math.max(0, Number(ld.remainingQtyUnits ?? ld.remainingQtyBoxes ?? 0) - dedUnits);
                }
                const hasDeficit = posExitsSnaps[pIdx].docs.some(
                  (ed) => ed.data().status === 'Confirmada' && Boolean(ed.data().negativeAuthorized)
                );
                const nextStatus = computeNextPositionStatus({
                  currentStatus: String(pData.status ?? 'Livre'),
                  statusNote: String(pData.statusNote ?? ''),
                  totalLotBoxes,
                  totalLotUnits,
                  hasNegativeDeficitExit: hasDeficit,
                });
                tx.update(db.collection(COLLECTIONS.warehousePositions).doc(pos), {
                  status: nextStatus,
                  updatedAt: now,
                });
              }
            });

            const invItemId = crypto.randomUUID();
            tx.set(db.collection(COLLECTIONS.invoiceItems).doc(invItemId), {
              id: invItemId,
              xmlImportId: invMeta.xmlImportId,
              accessKey,
              invoiceNumber,
              direction: 'exit',
              itemIndex: nItem,
              xmlProductCode,
              xmlDescription,
              xmlEan: eanInput,
              productId: product.id,
              productName: product.name,
              originalQty,
              unitUsed,
              conversionFactor,
              convertedQty,
              convertedUnits,
              lotNumber: primaryLotNum,
              manufactureDate,
              expiryDate: primaryExpiry,
              positionCode,
              movementType,
              stockPool,
              movementId: exitId,
              status: 'Confirmada',
              createdAt: now,
            });

            for (const alloc of plannedAllocations) {
              const trackId = crypto.randomUUID();
              tx.set(db.collection(COLLECTIONS.lotTracking).doc(trackId), {
                id: trackId,
                stockLotId: alloc.lotId || '',
                productId: product.id,
                direction: 'exit',
                movementId: exitId,
                accessKey,
                invoiceNumber,
                lotNumber: alloc.lotNumber || '',
                manufactureDate: alloc.manufactureDate || '',
                expiryDate: alloc.expiryDate || '',
                positionCode: alloc.positionCode,
                stockPool,
                qtyBoxes: alloc.qtyBoxes,
                qtyUnits: alloc.qtyUnits,
                userId: req.user!.id,
                userName: req.user!.name,
                createdAt: now,
              });
            }

            const auditDoc = buildAuditLogDoc({
              userId: req.user!.id,
              userName: req.user!.name,
              operationType: 'IMPORTACAO_XML_SAIDA',
              entityType: 'exit',
              entityId: exitId,
              productName: product.name,
              originalQty,
              unitUsed,
              convertedQty,
              positionCode,
              invoiceNumber,
              details: `NF-e ${invoiceNumber} (${accessKey}) | ${getStockPoolLabel(stockPool)} | Tipo: ${movementType} | Lotes FEFO: ${plannedAllocations.length} | Val: ${primaryExpiry || '-'} | Via ${resolved.identifiedBy}`,
            });
            tx.set(db.collection(COLLECTIONS.auditLogs).doc(auditDoc.id), auditDoc);

            return { skippedIdem: false, lotsAdded: plannedAllocations.length };
          }
        });

        if (rowOutcome.skippedIdem) {
          savedRowKeys.push(rowKey);
          continue;
        }

        invMeta.savedInCall += 1;
        invMeta.lotsInCall += rowOutcome.lotsAdded;
        movedProductsCount += 1;
        totalLotsCount += rowOutcome.lotsAdded;
        savedRowKeys.push(rowKey);
      } catch (rowErr) {
        const msg = rowErr instanceof Error ? rowErr.message : 'Erro ao processar item do XML.';
        invMeta.errorsInCall.push(msg);
        rowErrors.push({ rowKey, accessKey, invoiceNumber, message: msg });
      }
    }

    // Finalize xml_imports & imported_invoices per NF-e
    const invoiceResults: Array<{
      accessKey: string;
      invoiceNumber: string;
      status: string;
      processedItems: number;
      pendingItems: number;
      lotsRegistered: number;
      errors: string[];
    }> = [];

    for (const meta of invoiceMetaMap.values()) {
      const totalProcessed = meta.existingProcessed + meta.savedInCall;
      const totalLots = meta.existingLots + meta.lotsInCall;
      const pendingItems = Math.max(0, meta.totalOriginalRows - totalProcessed);
      const importStatus: 'Confirmada' | 'Parcial' | 'Erro' = meta.alreadyConfirmedError
        ? 'Erro'
        : totalProcessed === 0
        ? 'Erro'
        : pendingItems > 0
        ? 'Parcial'
        : 'Confirmada';

      if (meta.savedInCall > 0) {
        const loadLabel = direction === 'exit' && loadNumber ? ` [Carga ${loadNumber} · Sem Conferência]` : '';
        const summaryText =
          importStatus === 'Confirmada'
            ? `Importação concluída${loadLabel}: ${totalProcessed} item(ns), ${totalLots} lote(s).`
            : `Importação parcial${loadLabel}: ${totalProcessed}/${meta.totalOriginalRows} item(ns) processado(s), ${pendingItems} pendente(s).`;

        if (meta.existingPartial) {
          await db.collection(COLLECTIONS.xmlImports).doc(meta.xmlImportId).update({
            processedItems: totalProcessed,
            pendingItems,
            lotsRegistered: totalLots,
            status: importStatus,
            resultSummary: summaryText,
            ...(direction === 'exit' && loadNumber ? { loadNumber, exitModality: 'xml_sem_conferencia' } : {}),
            importedAt: now,
          });
        } else {
          await db.collection(COLLECTIONS.xmlImports).doc(meta.xmlImportId).set({
            id: meta.xmlImportId,
            direction,
            fileName: meta.fileName,
            accessKey: meta.accessKey,
            invoiceNumber: meta.invoiceNumber,
            series: meta.series,
            issueDate: meta.issueDate,
            issuerName: meta.issuerName,
            issuerDoc: meta.issuerDoc,
            recipientName: meta.recipientName,
            recipientDoc: meta.recipientDoc,
            recipientAddress: meta.recipientAddress,
            xmlSha256: meta.xmlSha256,
            totalItems: meta.totalOriginalRows,
            processedItems: totalProcessed,
            pendingItems,
            lotsRegistered: totalLots,
            status: importStatus,
            resultSummary: summaryText,
            ...(direction === 'exit' && loadNumber ? { loadNumber, exitModality: 'xml_sem_conferencia' } : {}),
            userId: req.user!.id,
            userName: req.user!.name,
            importedAt: now,
          });
        }

        if (importStatus === 'Confirmada') {
          await db.collection(COLLECTIONS.importedInvoices).doc(`${meta.accessKey}_${direction}`).set({
            id: crypto.randomUUID(),
            accessKey: meta.accessKey,
            direction,
            invoiceNumber: meta.invoiceNumber,
            series: meta.series,
            issueDate: meta.issueDate,
            issuerName: meta.issuerName,
            issuerDoc: meta.issuerDoc,
            recipientName: meta.recipientName,
            recipientDoc: meta.recipientDoc,
            recipientAddress: meta.recipientAddress,
            xmlImportId: meta.xmlImportId,
            status: 'Confirmada',
            confirmedById: req.user!.id,
            confirmedByName: req.user!.name,
            confirmedAt: now,
          });
        }
      }

      invoiceResults.push({
        accessKey: meta.accessKey,
        invoiceNumber: meta.invoiceNumber,
        status: importStatus,
        processedItems: meta.savedInCall,
        pendingItems,
        lotsRegistered: meta.lotsInCall,
        errors: meta.errorsInCall,
      });
    }

    const processedInvoicesCount = invoiceResults.filter((r) => r.processedItems > 0).length;
    const totalPending = invoiceResults.reduce((s, r) => s + r.pendingItems, 0);

    const payload = {
      processedInvoicesCount,
      movedProductsCount,
      totalLotsCount,
      pendingCount: totalPending,
      savedRowKeys,
      rowErrors,
      invoiceResults,
    };

    if (savedRowKeys.length === 0 && rowErrors.length > 0) {
      res.status(400).json({ error: rowErrors[0].message, ...payload });
      return;
    }

    res.status(201).json(payload);
  })
);

xmlImportRouter.get(
  '/xml-imports',
  requireAuth,
  asyncHandler(async (req: AuthedRequest, res: Response) => {
    const { startDate, endDate, invoiceNumber, accessKey, issuer, userName, direction, status } = req.query;

    const snap = await db.collection(COLLECTIONS.xmlImports).orderBy('importedAt', 'desc').limit(300).get();
    const nfFilter = invoiceNumber ? String(invoiceNumber).trim().toLowerCase() : '';
    const akFilter = accessKey ? String(accessKey).trim().toLowerCase() : '';
    const issuerFilter = issuer ? String(issuer).trim().toLowerCase() : '';
    const userFilter = userName ? String(userName).trim().toLowerCase() : '';

    let imports: Array<Record<string, unknown>> = snap.docs.map((d) => ({
      ...(d.data() as Record<string, unknown>),
      id: String(d.data().id ?? d.id),
    }));

    imports = imports.filter((im) => {
      const impDate = String(im.importedAt ?? '').slice(0, 10);
      if (startDate && impDate < String(startDate)) return false;
      if (endDate && impDate > String(endDate)) return false;
      if (nfFilter && !String(im.invoiceNumber ?? '').toLowerCase().includes(nfFilter)) return false;
      if (akFilter && !String(im.accessKey ?? '').toLowerCase().includes(akFilter)) return false;
      if (
        issuerFilter &&
        !String(im.issuerName ?? '').toLowerCase().includes(issuerFilter) &&
        !String(im.recipientName ?? '').toLowerCase().includes(issuerFilter)
      ) {
        return false;
      }
      if (userFilter && !String(im.userName ?? '').toLowerCase().includes(userFilter)) return false;
      if (direction && ['entry', 'exit'].includes(String(direction)) && String(im.direction ?? '') !== String(direction)) {
        return false;
      }
      if (status && String(im.status ?? '') !== String(status)) return false;
      return true;
    });

    res.json({ imports });
  })
);

xmlImportRouter.get(
  '/xml-imports/:id',
  requireAuth,
  asyncHandler(async (req: AuthedRequest, res: Response) => {
    const id = String(req.params.id);
    const xmlSnap = await db.collection(COLLECTIONS.xmlImports).doc(id).get();
    if (!xmlSnap.exists) {
      res.status(404).json({ error: 'Importação XML não encontrada.' });
      return;
    }
    const xmlImport = xmlSnap.data() as Record<string, unknown>;
    const accessKey = String(xmlImport.accessKey ?? '');
    const direction = String(xmlImport.direction ?? 'entry');

    const [itemsSnap, trackSnap, movSnap] = await Promise.all([
      db.collection(COLLECTIONS.invoiceItems).where('xmlImportId', '==', id).get(),
      db.collection(COLLECTIONS.lotTracking).where('accessKey', '==', accessKey).get(),
      db
        .collection(direction === 'entry' ? COLLECTIONS.entries : COLLECTIONS.exits)
        .where('xmlImportId', '==', id)
        .get(),
    ]);

    const liveStatusByMovId = new Map<string, string>();
    for (const d of movSnap.docs) {
      liveStatusByMovId.set(String(d.data().id ?? d.id), String(d.data().status ?? 'Confirmada'));
    }

    const items = itemsSnap.docs
      .map((d) => {
        const it = d.data() as Record<string, unknown>;
        const movId = String(it.movementId ?? '');
        return {
          ...it,
          id: String(it.id ?? d.id),
          liveMovementStatus: liveStatusByMovId.get(movId) ?? String(it.status ?? 'Confirmada'),
        };
      })
      .sort(
        (a: Record<string, unknown>, b: Record<string, unknown>) =>
          Number(a.itemIndex ?? 0) - Number(b.itemIndex ?? 0) ||
          String(a.createdAt ?? '').localeCompare(String(b.createdAt ?? ''))
      );

    const lotTracking = trackSnap.docs
      .map((d) => ({ ...(d.data() as Record<string, unknown>), id: String(d.data().id ?? d.id) }))
      .filter((t) => String((t as Record<string, unknown>).direction ?? '') === direction)
      .sort((a: Record<string, unknown>, b: Record<string, unknown>) =>
        String(a.createdAt ?? '').localeCompare(String(b.createdAt ?? ''))
      );

    res.json({ xmlImport, items, lotTracking });
  })
);

// ==================== RELATÓRIO: LISTAGEM CEGA PARA RECEPÇÃO DE MERCADORIAS ====================

function normalizeInvoiceNumberForMatch(raw: unknown): string {
  const s = String(raw ?? '').trim().toUpperCase();
  if (!s) return '';
  if (/^\d+$/.test(s)) {
    return s.replace(/^0+/, '') || '0';
  }
  return s;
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
  hasMultipleValidities: boolean;
  lots: BlindReceptionLotDetail[];
  divergent: boolean;
}

interface BlindReceptionPendingProduct {
  itemIndex: number;
  entryCode: string;
  ean: string;
  productName: string;
  entryUnit: string;
  invoiceQty: number;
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

function buildProductMapFromDocs(
  docs: Store.QueryDocumentSnapshot[]
): Map<string, { entryCode: string; ean: string; name: string; entryUnit: string }> {
  const map = new Map<string, { entryCode: string; ean: string; name: string; entryUnit: string }>();
  for (const d of docs) {
    const p = d.data() as Record<string, unknown>;
    const id = String(p.id ?? d.id);
    map.set(id, {
      entryCode: String(p.entryCode ?? '').trim(),
      ean: String(p.ean ?? '').trim(),
      name: String(p.name ?? '').trim(),
      entryUnit: String(p.entryUnit ?? 'UN').trim().toUpperCase() || 'UN',
    });
  }
  return map;
}

xmlImportRouter.get(
  '/reports/blind-reception/invoices',
  requireAuth,
  asyncHandler(async (_req: AuthedRequest, res: Response) => {
    const [confSnap, xmlSnap, entriesSnap] = await Promise.all([
      db.collection(COLLECTIONS.entryConferences).get(),
      db.collection(COLLECTIONS.xmlImports).where('direction', '==', 'entry').get(),
      db.collection(COLLECTIONS.entries).get(),
    ]);

    const seenKeys = new Set<string>();
    const options: Array<{
      refId: string;
      source: 'conference' | 'xml_import' | 'entries';
      invoiceNumber: string;
      supplierName: string;
      issueDate: string;
      status: string;
      itemsCount: number;
      createdAt: string;
    }> = [];

    // 1. Entry conferences (pending or completed, including multi-XML individual NFs)
    for (const d of confSnap.docs) {
      const c = d.data() as Record<string, unknown>;
      const confId = String(c.id ?? d.id);
      const items = Array.isArray(c.items) ? (c.items as Array<Record<string, unknown>>) : [];
      const invoicesArr = Array.isArray(c.invoices) ? (c.invoices as Array<Record<string, unknown>>) : [];

      if (invoicesArr.length > 0) {
        for (const invMeta of invoicesArr) {
          const nf = String(invMeta.invoiceNumber ?? '').trim();
          const ak = String(invMeta.accessKey ?? '').trim();
          if (!nf) continue;
          const matchingItems = items.filter((it) =>
            ak ? String(it.accessKey ?? '').trim() === ak : normalizeInvoiceNumberForMatch(it.invoiceNumber) === normalizeInvoiceNumberForMatch(nf)
          );
          const dedupKey = ak || `conf_${confId}_${normalizeInvoiceNumberForMatch(nf)}`;
          if (seenKeys.has(dedupKey)) continue;
          seenKeys.add(dedupKey);
          options.push({
            refId: `conf:${confId}:${ak || nf}`,
            source: 'conference',
            invoiceNumber: nf,
            supplierName: String(invMeta.supplierName ?? c.supplierName ?? '').trim(),
            issueDate: String(invMeta.issueDate ?? c.issueDate ?? '').trim(),
            status: String(c.status ?? ''),
            itemsCount: matchingItems.length || items.length,
            createdAt: String(c.createdAt ?? ''),
          });
        }
      } else {
        const nf = String(c.invoiceNumber ?? '').trim();
        const ak = String(c.accessKey ?? '').trim();
        if (!nf) continue;
        const dedupKey = ak || `conf_${confId}_${normalizeInvoiceNumberForMatch(nf)}`;
        if (seenKeys.has(dedupKey)) continue;
        seenKeys.add(dedupKey);
        options.push({
          refId: `conf:${confId}:${ak || nf}`,
          source: 'conference',
          invoiceNumber: nf,
          supplierName: String(c.supplierName ?? '').trim(),
          issueDate: String(c.issueDate ?? '').trim(),
          status: String(c.status ?? ''),
          itemsCount: items.length,
          createdAt: String(c.createdAt ?? ''),
        });
      }
    }

    // 2. XML imports (entry)
    for (const d of xmlSnap.docs) {
      const im = d.data() as Record<string, unknown>;
      const impId = String(im.id ?? d.id);
      const nf = String(im.invoiceNumber ?? '').trim();
      const ak = String(im.accessKey ?? '').trim();
      if (!nf) continue;
      const dedupKey = ak || `xml_${impId}`;
      if (seenKeys.has(dedupKey)) continue;
      seenKeys.add(dedupKey);
      options.push({
        refId: `xml:${impId}`,
        source: 'xml_import',
        invoiceNumber: nf,
        supplierName: String(im.issuerName ?? '').trim(),
        issueDate: String(im.issueDate ?? '').trim(),
        status: String(im.status ?? 'Confirmada'),
        itemsCount: Number(im.processedItems ?? im.totalItems ?? 0),
        createdAt: String(im.importedAt ?? ''),
      });
    }

    // 3. Confirmed manual/Excel entries grouped by invoiceNumber (only when not already covered by XML/conference)
    const coveredNfNorms = new Set(options.map((o) => normalizeInvoiceNumberForMatch(o.invoiceNumber)));
    const entryGroups = new Map<
      string,
      { invoiceNumber: string; issueDate: string; count: number; createdAt: string }
    >();
    for (const d of entriesSnap.docs) {
      const e = d.data() as Record<string, unknown>;
      if (String(e.status ?? '') === 'Estornada') continue;
      const nf = String(e.invoiceNumber ?? '').trim();
      if (!nf) continue;
      const norm = normalizeInvoiceNumberForMatch(nf);
      if (coveredNfNorms.has(norm)) continue;
      const g = entryGroups.get(norm);
      const edate = String(e.entryDate ?? '');
      const cat = String(e.createdAt ?? '');
      if (g) {
        g.count += 1;
        if (cat > g.createdAt) g.createdAt = cat;
      } else {
        entryGroups.set(norm, { invoiceNumber: nf, issueDate: edate, count: 1, createdAt: cat });
      }
    }
    for (const [norm, g] of entryGroups.entries()) {
      options.push({
        refId: `entries:${norm}`,
        source: 'entries',
        invoiceNumber: g.invoiceNumber,
        supplierName: '',
        issueDate: g.issueDate,
        status: 'Confirmada',
        itemsCount: g.count,
        createdAt: g.createdAt,
      });
    }

    options.sort((a, b) => b.createdAt.localeCompare(a.createdAt) || b.issueDate.localeCompare(a.issueDate));
    res.json({ invoices: options.slice(0, 150) });
  })
);

xmlImportRouter.get(
  '/reports/blind-reception',
  requireAuth,
  asyncHandler(async (req: AuthedRequest, res: Response) => {
    const rawNf = String(req.query.invoiceNumber ?? '').trim();
    const refIdFilter = String(req.query.refId ?? '').trim();
    const targetNorm = normalizeInvoiceNumberForMatch(rawNf);

    if (!targetNorm && !refIdFilter) {
      res.status(400).json({ error: 'Informe o número da Nota Fiscal de Entrada para gerar o relatório.' });
      return;
    }

    const [prodSnap, confSnap, xmlSnap, entriesSnap, balancesSnap] = await Promise.all([
      db.collection(COLLECTIONS.products).get(),
      db.collection(COLLECTIONS.entryConferences).get(),
      db.collection(COLLECTIONS.xmlImports).where('direction', '==', 'entry').get(),
      db.collection(COLLECTIONS.entries).get(),
      db.collection(COLLECTIONS.stockBalances).get(),
    ]);

    const balanceMap=new Map(balancesSnap.docs.map(d=>[d.id,d.data()]));
    const valuedProducts=new Map(prodSnap.docs.map(d=>[d.id,mapProductRow({...d.data(),id:d.id},balanceMap.get(d.id+'__normal'),balanceMap.get(d.id+'__improper'),balanceMap.get(d.id+'__resale'))]));
    const prodMap = buildProductMapFromDocs(prodSnap.docs);
    const reports: BlindReceptionReportPayload[] = [];
    const seenAccessKeys = new Set<string>();
    const blockedConferences: Array<{
      invoiceNumber: string;
      supplierName: string;
      status: string;
      pendingProducts: BlindReceptionPendingProduct[];
    }> = [];

    // Helper to map an item using registered product data + conference/lot data
    const mapItem = (params: {
      itemIndex: number;
      productId: string;
      fallbackEntryCode: string;
      fallbackEan: string;
      fallbackName: string;
      fallbackUnit: string;
      invoiceQty: number;
      conferredQty: number;
      expiryDate?: string;
      lotNumber?: string;
      countedLots?: Array<Record<string, unknown>>;
    }): BlindReceptionItemRow => {
      const prod = prodMap.get(params.productId);
      const entryUnit = (params.fallbackUnit || prod?.entryUnit || 'UN').toUpperCase();
      const rawLots = Array.isArray(params.countedLots) ? params.countedLots : [];

      const lots: BlindReceptionLotDetail[] =
        rawLots.length > 0
          ? rawLots.map((cl, idx) => ({
              lotLabel: `Lote ${idx + 1}`,
              lotNumber: String(cl.lotNumber ?? '').trim(),
              qty: Number(cl.qty ?? 0),
              unitUsed: String(cl.unitUsed || entryUnit).toUpperCase(),
              expiryDate: String(cl.expiryDate ?? '').trim(),
              positionCode: String(cl.positionCode ?? '').trim(),
            }))
          : [
              {
                lotLabel: 'Lote 1',
                lotNumber: String(params.lotNumber ?? '').trim(),
                qty: Number(params.conferredQty ?? 0),
                unitUsed: entryUnit,
                expiryDate: String(params.expiryDate ?? '').trim(),
              },
            ];

      const expiryStr =
        rawLots.length > 1
          ? rawLots
              .map((cl, idx) => `Lote ${idx + 1}: ${String(cl.expiryDate ?? '').trim() || 'Sem val.'}`)
              .join(' | ')
          : String(rawLots[0]?.expiryDate ?? params.expiryDate ?? '').trim();

      const lotStr =
        rawLots.length > 1
          ? rawLots
              .map((cl, idx) => String(cl.lotNumber ?? '').trim() || `Lote ${idx + 1}`)
              .join(' | ')
          : String(rawLots[0]?.lotNumber ?? params.lotNumber ?? '').trim();

      const invQ = Number(params.invoiceQty ?? 0);
      const confQ = Number(params.conferredQty ?? 0);

      return {
        ...(()=>{const p=valuedProducts.get(params.productId);const v=p?stockValues(p):null;return {catalogUnitPrice:v?.pricePerUnit??null,catalogBoxPrice:v?.pricePerBox??null,quantityValue:moneyTotal(confQ*(entryUnit===p?.stockUnit?Number(p.qtyPerBox)||1:1),v?.pricePerUnit),currentStockValue:v?.stockValue??null};})(),
        itemIndex: params.itemIndex,
        entryCode: prod?.entryCode || params.fallbackEntryCode || '-',
        ean: prod?.ean || params.fallbackEan || '-',
        productName: prod?.name || params.fallbackName || '-',
        entryUnit,
        invoiceQty: invQ,
        conferredQty: confQ,
        expiryDate: expiryStr,
        lotNumber: lotStr,
        hasMultipleValidities: lots.length > 1,
        lots,
        divergent: Math.abs(confQ - invQ) > 1e-4,
      };
    };

    // Helper to evaluate whether all items of a conference NF have had their conference completed
    const evaluateConferenceItemsForBlindReport = (
      confStatus: string,
      confCommitted: boolean,
      nfItems: Array<Record<string, unknown>>
    ): BlindReceptionPendingProduct[] => {
      const pending: BlindReceptionPendingProduct[] = [];
      const isConferenceOpen =
        !confCommitted &&
        (confStatus === 'AGUARDANDO CONFERÊNCIA' || confStatus === 'EM CONFERÊNCIA');

      nfItems.forEach((it, idx) => {
        const prod = prodMap.get(String(it.productId ?? ''));
        const entryCode = prod?.entryCode || String(it.entryCode ?? it.xmlProductCode ?? '-');
        const ean = prod?.ean || String(it.ean ?? it.xmlEan ?? '-');
        const productName = prod?.name || String(it.productName ?? it.xmlDescription ?? '-');
        const entryUnit = String(it.xmlUnit ?? it.entryUnit ?? prod?.entryUnit ?? 'UN').toUpperCase();
        const invoiceQty = Number(it.xmlQty ?? 0);

        const scans = Array.isArray(it.scans) ? it.scans : [];
        const countedLots = Array.isArray(it.countedLots) ? it.countedLots : [];
        // CRITICAL RULE: Never consider an empty/uninformed/unscanned quantity as conferred equal to zero!
        const wasPhysicallyConferred = Boolean(
          it.conferred === true ||
            scans.length > 0 ||
            countedLots.length > 0 ||
            (it.firstConferenceQty !== null && it.firstConferenceQty !== undefined) ||
            confCommitted ||
            confStatus === 'CONCLUÍDA'
        );

        const xmlUnits = Number(it.xmlConvertedUnits ?? it.xmlQty ?? 0);
        const countedUnits = Number(it.countedUnits ?? it.countedQty ?? 0);
        const hasQtyDivergence = Math.abs(countedUnits - xmlUnits) > 1e-4;

        if (!wasPhysicallyConferred) {
          pending.push({
            itemIndex: Number(it.nItem ?? idx + 1),
            entryCode,
            ean,
            productName,
            entryUnit,
            invoiceQty,
            reason: 'Produto ainda não conferido no Leitor de Código de Barras',
          });
        } else if (isConferenceOpen && hasQtyDivergence) {
          pending.push({
            itemIndex: Number(it.nItem ?? idx + 1),
            entryCode,
            ean,
            productName,
            entryUnit,
            invoiceQty,
            reason: 'Conferência em andamento com divergência ainda não finalizada/registrada',
          });
        } else if (isConferenceOpen) {
          pending.push({
            itemIndex: Number(it.nItem ?? idx + 1),
            entryCode,
            ean,
            productName,
            entryUnit,
            invoiceQty,
            reason: `Conferência da nota ainda não concluída (status: ${confStatus})`,
          });
        }
      });

      return pending;
    };

    // 1. Search in entry_conferences (handles pending AND completed, single AND multi-XML without mixing NFs)
    for (const d of confSnap.docs) {
      const c = d.data() as Record<string, unknown>;
      const confId = String(c.id ?? d.id);
      const confStatus = String(c.status ?? '').trim();
      const confCommitted = Boolean(c.committed);
      const items = Array.isArray(c.items) ? (c.items as Array<Record<string, unknown>>) : [];
      const invoicesArr = Array.isArray(c.invoices) ? (c.invoices as Array<Record<string, unknown>>) : [];
      const poolLabel = getStockPoolLabel(normalizeStockPool(c.stockPool));

      if (invoicesArr.length > 0) {
        for (const invMeta of invoicesArr) {
          const nf = String(invMeta.invoiceNumber ?? '').trim();
          const ak = String(invMeta.accessKey ?? '').trim();
          const thisRefId = `conf:${confId}:${ak || nf}`;
          const matches = refIdFilter
            ? thisRefId === refIdFilter
            : normalizeInvoiceNumberForMatch(nf) === targetNorm;
          if (!matches) continue;
          if (ak && seenAccessKeys.has(ak)) continue;
          if (ak) seenAccessKeys.add(ak);

          const nfItems = items.filter((it) =>
            ak
              ? String(it.accessKey ?? '').trim() === ak
              : normalizeInvoiceNumberForMatch(it.invoiceNumber || c.invoiceNumber) === normalizeInvoiceNumberForMatch(nf)
          );
          if (nfItems.length === 0) continue;

          const pendingProducts = evaluateConferenceItemsForBlindReport(confStatus, confCommitted, nfItems);
          if (pendingProducts.length > 0) {
            blockedConferences.push({
              invoiceNumber: nf,
              supplierName: String(invMeta.supplierName ?? c.supplierName ?? '').trim(),
              status: confStatus,
              pendingProducts,
            });
            continue;
          }

          reports.push({
            refId: thisRefId,
            source: 'conference',
            invoiceNumber: nf,
            series: String(invMeta.series ?? c.series ?? '').trim(),
            accessKey: ak,
            issueDate: String(invMeta.issueDate ?? c.issueDate ?? '').trim(),
            supplierName: String(invMeta.supplierName ?? c.supplierName ?? '').trim(),
            supplierDoc: String(invMeta.supplierDoc ?? c.supplierDoc ?? '').trim(),
            stockPoolLabel: poolLabel,
            status: confStatus,
            itemsCount: nfItems.length,
            items: nfItems.map((it, idx) =>
              mapItem({
                itemIndex: Number(it.nItem ?? idx + 1),
                productId: String(it.productId ?? ''),
                fallbackEntryCode: String(it.entryCode ?? it.xmlProductCode ?? ''),
                fallbackEan: String(it.ean ?? it.xmlEan ?? ''),
                fallbackName: String(it.productName ?? it.xmlDescription ?? ''),
                fallbackUnit: String(it.xmlUnit ?? it.entryUnit ?? ''),
                invoiceQty: Number(it.xmlQty ?? 0),
                conferredQty: Number(it.countedQty ?? 0),
                expiryDate: String(it.expiryDate ?? ''),
                lotNumber: String(it.lotNumber ?? ''),
                countedLots: Array.isArray(it.countedLots) ? (it.countedLots as Array<Record<string, unknown>>) : [],
              })
            ),
          });
        }
      } else {
        const nf = String(c.invoiceNumber ?? '').trim();
        const ak = String(c.accessKey ?? '').trim();
        const thisRefId = `conf:${confId}:${ak || nf}`;
        const matchesHeader = refIdFilter
          ? thisRefId === refIdFilter
          : normalizeInvoiceNumberForMatch(nf) === targetNorm;
        const matchingItemRows = refIdFilter
          ? matchesHeader
            ? items
            : []
          : items.filter(
              (it) => normalizeInvoiceNumberForMatch(it.invoiceNumber || nf) === targetNorm
            );

        if (!matchesHeader && matchingItemRows.length === 0) continue;
        const scopedItems = matchingItemRows.length > 0 ? matchingItemRows : items;
        if (scopedItems.length === 0) continue;
        if (ak && seenAccessKeys.has(ak)) continue;
        if (ak) seenAccessKeys.add(ak);

        const resolvedNf = matchesHeader ? nf : String(scopedItems[0].invoiceNumber ?? rawNf).trim();
        const pendingProducts = evaluateConferenceItemsForBlindReport(confStatus, confCommitted, scopedItems);
        if (pendingProducts.length > 0) {
          blockedConferences.push({
            invoiceNumber: resolvedNf,
            supplierName: String(scopedItems[0].supplierName ?? c.supplierName ?? '').trim(),
            status: confStatus,
            pendingProducts,
          });
          continue;
        }

        reports.push({
          refId: thisRefId,
          source: 'conference',
          invoiceNumber: resolvedNf,
          series: String(c.series ?? '').trim(),
          accessKey: ak,
          issueDate: String(scopedItems[0].issueDate ?? c.issueDate ?? '').trim(),
          supplierName: String(scopedItems[0].supplierName ?? c.supplierName ?? '').trim(),
          supplierDoc: String(c.supplierDoc ?? '').trim(),
          stockPoolLabel: poolLabel,
          status: confStatus,
          itemsCount: scopedItems.length,
          items: scopedItems.map((it, idx) =>
            mapItem({
              itemIndex: Number(it.nItem ?? idx + 1),
              productId: String(it.productId ?? ''),
              fallbackEntryCode: String(it.entryCode ?? it.xmlProductCode ?? ''),
              fallbackEan: String(it.ean ?? it.xmlEan ?? ''),
              fallbackName: String(it.productName ?? it.xmlDescription ?? ''),
              fallbackUnit: String(it.xmlUnit ?? it.entryUnit ?? ''),
              invoiceQty: Number(it.xmlQty ?? 0),
              conferredQty: Number(it.countedQty ?? 0),
              expiryDate: String(it.expiryDate ?? ''),
              lotNumber: String(it.lotNumber ?? ''),
              countedLots: Array.isArray(it.countedLots) ? (it.countedLots as Array<Record<string, unknown>>) : [],
            })
          ),
        });
      }
    }

    // If a conference matched the requested NF but has pending products, block report generation immediately!
    if (blockedConferences.length > 0 && reports.length === 0) {
      const firstBlocked = blockedConferences[0];
      res.status(400).json({
        error: 'Não é possível gerar a Listagem Cega. Existem produtos pendentes de conferência.',
        code: 'BLIND_REPORT_PENDING_CONFERENCE',
        invoiceNumber: firstBlocked.invoiceNumber,
        supplierName: firstBlocked.supplierName,
        status: firstBlocked.status,
        pendingProducts: firstBlocked.pendingProducts,
      });
      return;
    }

    // 2. Search in xml_imports (entry)
    for (const d of xmlSnap.docs) {
      const im = d.data() as Record<string, unknown>;
      const impId = String(im.id ?? d.id);
      const nf = String(im.invoiceNumber ?? '').trim();
      const ak = String(im.accessKey ?? '').trim();
      const thisRefId = `xml:${impId}`;
      const matches = refIdFilter
        ? thisRefId === refIdFilter
        : normalizeInvoiceNumberForMatch(nf) === targetNorm;
      if (!matches) continue;
      if (ak && seenAccessKeys.has(ak)) continue;
      if (ak) seenAccessKeys.add(ak);

      const invItemsSnap = await db
        .collection(COLLECTIONS.invoiceItems)
        .where('xmlImportId', '==', impId)
        .get();

      let reportItems: BlindReceptionItemRow[] = [];
      let poolLabel = 'Estoque Normal';

      if (!invItemsSnap.empty) {
        const sortedDocs = invItemsSnap.docs
          .map((docSnap) => docSnap.data() as Record<string, unknown>)
          .filter((it) => String(it.direction ?? 'entry') === 'entry' && String(it.status ?? '') !== 'Estornada')
          .sort(
            (a, b) =>
              Number(a.itemIndex ?? 0) - Number(b.itemIndex ?? 0) ||
              String(a.createdAt ?? '').localeCompare(String(b.createdAt ?? ''))
          );
        if (sortedDocs[0]?.stockPool) {
          poolLabel = getStockPoolLabel(normalizeStockPool(sortedDocs[0].stockPool));
        }
        reportItems = sortedDocs.map((it, idx) =>
          mapItem({
            itemIndex: Number(it.itemIndex ?? idx + 1),
            productId: String(it.productId ?? ''),
            fallbackEntryCode: String(it.xmlProductCode ?? ''),
            fallbackEan: String(it.xmlEan ?? ''),
            fallbackName: String(it.productName ?? it.xmlDescription ?? ''),
            fallbackUnit: String(it.unitUsed ?? ''),
            invoiceQty: Number(it.originalQty ?? 0),
            conferredQty: Number(it.originalQty ?? 0),
            expiryDate: String(it.expiryDate ?? ''),
            lotNumber: String(it.lotNumber ?? ''),
          })
        );
      }

      if (reportItems.length === 0) {
        const linkedEntries = entriesSnap.docs
          .map((ed) => ed.data() as Record<string, unknown>)
          .filter(
            (e) =>
              String(e.status ?? '') !== 'Estornada' &&
              (String(e.xmlImportId ?? '') === impId || (ak && String(e.accessKey ?? '') === ak))
          );
        if (linkedEntries[0]?.stockPool) {
          poolLabel = getStockPoolLabel(normalizeStockPool(linkedEntries[0].stockPool));
        }
        reportItems = linkedEntries.map((e, idx) =>
          mapItem({
            itemIndex: idx + 1,
            productId: String(e.productId ?? ''),
            fallbackEntryCode: String(e.entryCodeSnapshot ?? e.xmlProductCode ?? ''),
            fallbackEan: String(e.eanSnapshot ?? ''),
            fallbackName: String(e.productNameSnapshot ?? ''),
            fallbackUnit: String(e.unitUsed ?? ''),
            invoiceQty: Number(e.originalQty ?? 0),
            conferredQty: Number(e.originalQty ?? 0),
            expiryDate: String(e.expiryDate ?? ''),
            lotNumber: String(e.lotNumber ?? ''),
          })
        );
      }

      if (reportItems.length === 0) continue;

      reports.push({
        refId: thisRefId,
        source: 'xml_import',
        invoiceNumber: nf,
        series: String(im.series ?? '').trim(),
        accessKey: ak,
        issueDate: String(im.issueDate ?? '').trim(),
        supplierName: String(im.issuerName ?? '').trim(),
        supplierDoc: String(im.issuerDoc ?? '').trim(),
        stockPoolLabel: poolLabel,
        status: String(im.status ?? 'Confirmada'),
        itemsCount: reportItems.length,
        items: reportItems,
      });
    }

    // 3. Fallback to confirmed entries if no XML import or conference matched
    if (reports.length === 0) {
      const targetEntryNorm = refIdFilter.startsWith('entries:')
        ? refIdFilter.slice('entries:'.length)
        : targetNorm;

      const matchingEntries = entriesSnap.docs
        .map((ed) => ed.data() as Record<string, unknown>)
        .filter(
          (e) =>
            String(e.status ?? '') !== 'Estornada' &&
            normalizeInvoiceNumberForMatch(e.invoiceNumber) === targetEntryNorm
        )
        .sort((a, b) => String(a.createdAt ?? '').localeCompare(String(b.createdAt ?? '')));

      if (matchingEntries.length > 0) {
        const first = matchingEntries[0];
        let supplierName = '';
        const xmlImportId = String(first.xmlImportId ?? '').trim();
        if (xmlImportId) {
          const xi = await db.collection(COLLECTIONS.xmlImports).doc(xmlImportId).get();
          if (xi.exists) supplierName = String(xi.data()?.issuerName ?? '').trim();
        }
        reports.push({
          refId: `entries:${targetEntryNorm}`,
          source: 'entries',
          invoiceNumber: String(first.invoiceNumber ?? rawNf).trim(),
          series: '',
          accessKey: String(first.accessKey ?? '').trim(),
          issueDate: String(first.entryDate ?? '').trim(),
          supplierName,
          supplierDoc: '',
          stockPoolLabel: getStockPoolLabel(normalizeStockPool(first.stockPool)),
          status: 'Confirmada',
          itemsCount: matchingEntries.length,
          items: matchingEntries.map((e, idx) =>
            mapItem({
              itemIndex: idx + 1,
              productId: String(e.productId ?? ''),
              fallbackEntryCode: String(e.entryCodeSnapshot ?? e.xmlProductCode ?? ''),
              fallbackEan: String(e.eanSnapshot ?? ''),
              fallbackName: String(e.productNameSnapshot ?? ''),
              fallbackUnit: String(e.unitUsed ?? ''),
              invoiceQty: Number(e.originalQty ?? 0),
              conferredQty: Number(e.originalQty ?? 0),
              expiryDate: String(e.expiryDate ?? ''),
              lotNumber: String(e.lotNumber ?? ''),
            })
          ),
        });
      }
    }

    if (reports.length === 0) {
      res.status(404).json({
        error: `Nenhuma Nota Fiscal de Entrada encontrada com o número "${rawNf}".`,
      });
      return;
    }

    res.json({ reports });
  })
);

