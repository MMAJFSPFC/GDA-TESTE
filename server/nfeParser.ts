import {optionalPrice} from '../shared/productValues.ts';
import crypto from 'node:crypto';
import { XMLParser } from 'fast-xml-parser';

export const MAX_XML_FILE_BYTES = 5 * 1024 * 1024; // 5 MB per NF-e XML
export const MAX_XML_FILES_PER_BATCH = 50;

export interface ParsedNfeItemRow {
  nItem: number;
  lotIndex: number;
  xmlProductCode: string;
  xmlDescription: string;
  unit: string;
  qty: number;
  xmlUnitPrice?:number|null;xmlLineTotal?:number|null;xmlPriceQty?:number;xmlPriceUnit?:string;
  ean: string;
  cEANRaw: string;
  cEANTribRaw: string;
  lotNumber: string;
  manufactureDate: string; // YYYY-MM-DD or ''
  xmlExpiryDate: string; // YYYY-MM-DD or ''
  hasLotInXml: boolean;
  lotSumDivergence: boolean;
  lotSumMessage: string;
}

export interface ParsedNfeDocument {
  fileName: string;
  xmlSha256: string;
  accessKey: string;
  invoiceNumber: string;
  series: string;
  issueDate: string; // YYYY-MM-DD
  tpNF: string; // '0' Entrada, '1' Saída, '' unknown
  issuerName: string;
  issuerDoc: string;
  recipientName: string;
  recipientDoc: string;
  recipientAddress: string;
  version: string;
  items: ParsedNfeItemRow[];
}

function asArray<T>(val: T | T[] | undefined | null): T[] {
  if (val === undefined || val === null) return [];
  return Array.isArray(val) ? val : [val];
}

function asStr(val: unknown): string {
  if (val === undefined || val === null) return '';
  if (typeof val === 'object') {
    if ('#text' in (val as Record<string, unknown>)) {
      return String((val as Record<string, unknown>)['#text'] ?? '').trim();
    }
    return '';
  }
  return String(val).trim();
}

function parseXmlNumber(val: unknown): number {
  const s = asStr(val).replace(',', '.');
  if (!s) return NaN;
  const n = Number(s);
  return Number.isFinite(n) ? n : NaN;
}

function parseNfeDate(raw: unknown): string {
  const s = asStr(raw);
  if (!s) return '';
  // Matches YYYY-MM-DD or YYYY-MM-DDTHH:mm:ss...
  const isoMatch = s.match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (isoMatch) {
    return `${isoMatch[1]}-${isoMatch[2]}-${isoMatch[3]}`;
  }
  const brMatch = s.match(/^(\d{2})\/(\d{2})\/(\d{4})/);
  if (brMatch) {
    return `${brMatch[3]}-${brMatch[2]}-${brMatch[1]}`;
  }
  return '';
}

export function normalizeNfeGtin(raw: unknown): string {
  const s = asStr(raw).toUpperCase();
  if (!s) return '';
  if (
    s === 'SEM GTIN' ||
    s === 'SEMGTIN' ||
    s === 'NAO INFORMADO' ||
    s === 'NÃO INFORMADO' ||
    /^0+$/.test(s)
  ) {
    return '';
  }
  return s;
}

export function isValidXmlEan13StartingWith7(raw: unknown): boolean {
  const s = asStr(raw);
  return /^7\d{12}$/.test(s);
}

/**
 * Special XML EAN rule for Entrada com Conferência:
 * Inspects all EAN/GTIN tags on <prod> (including repeated tags or delimited values)
 * and exclusively selects a code with EXACTLY 13 digits starting with '7'.
 * Never falls back to 8-digit, 14-digit, or non-7-prefixed codes; returns '' if none match.
 */
export function pickStrictXmlEan13StartingWith7(prod: Record<string, unknown>): string {
  const candidates: string[] = [];
  const collect = (val: unknown) => {
    if (Array.isArray(val)) {
      for (const entry of val) collect(entry);
      return;
    }
    const s = asStr(val);
    if (!s) return;
    // Also handle rare cases where multiple codes appear separated by spaces, commas, semicolons, or pipes
    for (const part of s.split(/[\s,;|/]+/)) {
      const trimmed = part.trim();
      if (trimmed) candidates.push(trimmed);
    }
  };

  for (const field of ['cEAN', 'cEANTrib', 'cBarra', 'cBarraTrib', 'EAN', 'ean']) {
    if (field in prod) collect(prod[field]);
  }

  for (const candidate of candidates) {
    if (/^7\d{12}$/.test(candidate)) {
      return candidate;
    }
  }
  return '';
}

export interface ParseNfeOptions {
  strictEan13StartingWith7?: boolean;
}

const xmlParser = new XMLParser({
  ignoreAttributes: false,
  attributeNamePrefix: '@_',
  removeNSPrefix: true,
  processEntities: false,
  parseTagValue: false,
  parseAttributeValue: false,
  trimValues: true,
  isArray: (name) => name === 'det' || name === 'rastro' || name === 'med',
});

export function parseNfeXml(
  fileName: string,
  rawContent: string,
  options: ParseNfeOptions = {}
): ParsedNfeDocument {
  if (typeof rawContent !== 'string' || !rawContent.trim()) {
    throw new Error(`Arquivo "${fileName}" está vazio.`);
  }

  const byteLen = Buffer.byteLength(rawContent, 'utf8');
  if (byteLen > MAX_XML_FILE_BYTES) {
    throw new Error(`Arquivo "${fileName}" excede o limite máximo de 5 MB por XML.`);
  }

  // Strip UTF-8 BOM if present
  const content = rawContent.replace(/^\uFEFF/, '').trim();

  // Security validation: block DTD, XXE entities, external references, and unsafe XML processing instructions
  const forbiddenPatterns: Array<[RegExp, string]> = [
    [/<!DOCTYPE\b/i, 'Declaração DOCTYPE não permitida em XML de NF-e.'],
    [/<!ENTITY\b/i, 'Entidade XML externa/interna não permitida (proteção XXE).'],
    [/<!ELEMENT\b/i, 'Declaração ELEMENT não permitida em XML de NF-e.'],
    [/<!ATTLIST\b/i, 'Declaração ATTLIST não permitida em XML de NF-e.'],
    [/<!NOTATION\b/i, 'Declaração NOTATION não permitida em XML de NF-e.'],
    [/<\?xml-stylesheet\b/i, 'Instrução xml-stylesheet não permitida.'],
    [/<script\b/i, 'Conteúdo script não permitido dentro de XML.'],
  ];
  for (const [re, msg] of forbiddenPatterns) {
    if (re.test(content)) {
      throw new Error(`Arquivo "${fileName}" rejeitado por segurança: ${msg}`);
    }
  }

  if (!content.startsWith('<')) {
    throw new Error(`Arquivo "${fileName}" não é um XML válido.`);
  }

  let parsed: Record<string, unknown>;
  try {
    parsed = xmlParser.parse(content) as Record<string, unknown>;
  } catch {
    throw new Error(`Arquivo "${fileName}" possui sintaxe XML inválida.`);
  }

  const nfeProc = (parsed.nfeProc ?? parsed.NFeProc) as Record<string, unknown> | undefined;
  const nfeRoot = (nfeProc?.NFe ?? parsed.NFe) as Record<string, unknown> | undefined;
  const infNFe = (nfeRoot?.infNFe ?? parsed.infNFe) as Record<string, unknown> | undefined;

  if (!infNFe || typeof infNFe !== 'object') {
    throw new Error(`Arquivo "${fileName}" não é uma NF-e válida (tag <infNFe> não localizada).`);
  }

  const ide = infNFe.ide as Record<string, unknown> | undefined;
  const emit = infNFe.emit as Record<string, unknown> | undefined;
  const dest = infNFe.dest as Record<string, unknown> | undefined;
  const detList = asArray(infNFe.det as Record<string, unknown> | Record<string, unknown>[]);

  if (!ide || !emit || detList.length === 0) {
    throw new Error(
      `Arquivo "${fileName}" não possui a estrutura obrigatória de NF-e (<ide>, <emit> e <det>).`
    );
  }

  // Extract 44-digit NF-e access key
  const protNFe = nfeProc?.protNFe as Record<string, unknown> | undefined;
  const infProt = protNFe?.infProt as Record<string, unknown> | undefined;
  const chNFe = asStr(infProt?.chNFe).replace(/\D/g, '');
  const attrId = asStr(infNFe['@_Id']).replace(/^NFe/i, '').replace(/\D/g, '');
  const accessKey = /^\d{44}$/.test(chNFe) ? chNFe : /^\d{44}$/.test(attrId) ? attrId : '';

  if (!accessKey) {
    throw new Error(
      `Arquivo "${fileName}" não possui chave de acesso de 44 dígitos válida (chNFe ou infNFe/@Id).`
    );
  }

  const invoiceNumber = asStr(ide.nNF);
  if (!invoiceNumber) {
    throw new Error(`Arquivo "${fileName}" não possui número da nota fiscal (<nNF>).`);
  }

  const series = asStr(ide.serie);
  const issueDate = parseNfeDate(ide.dhEmi) || parseNfeDate(ide.dEmi);
  const tpNF = asStr(ide.tpNF);
  const version = asStr(infNFe['@_versao']);

  const issuerName = asStr(emit.xNome) || asStr(emit.xFant);
  const issuerDoc = asStr(emit.CNPJ) || asStr(emit.CPF);
  const recipientName = asStr(dest?.xNome);
  const recipientDoc = asStr(dest?.CNPJ) || asStr(dest?.CPF);

  const items: ParsedNfeItemRow[] = [];

  detList.forEach((det, detIdx) => {
    const prod = det.prod as Record<string, unknown> | undefined;
    if (!prod) return;

    const nItemAttr = Number(asStr(det['@_nItem']));
    const nItem = Number.isInteger(nItemAttr) && nItemAttr > 0 ? nItemAttr : detIdx + 1;
    const xmlProductCode = asStr(prod.cProd);
    const xmlDescription = asStr(prod.xProd);
    const unit = asStr(prod.uCom).toUpperCase();
    const qCom = parseXmlNumber(prod.qCom);
    const xmlUnitPrice=optionalPrice(asStr(prod.vUnCom),'Valor unitário do XML');
    const xmlTotal=optionalPrice(asStr(prod.vProd),'Valor total do XML');
    const cEANRaw = Array.isArray(prod.cEAN) ? prod.cEAN.map(asStr).filter(Boolean).join(', ') : asStr(prod.cEAN);
    const cEANTribRaw = Array.isArray(prod.cEANTrib)
      ? prod.cEANTrib.map(asStr).filter(Boolean).join(', ')
      : asStr(prod.cEANTrib);
    const ean = options.strictEan13StartingWith7
      ? pickStrictXmlEan13StartingWith7(prod)
      : normalizeNfeGtin(cEANRaw) || normalizeNfeGtin(cEANTribRaw);

    const rastroRaw = asArray(prod.rastro as Record<string, unknown> | Record<string, unknown>[]);
    const medRaw = asArray(prod.med as Record<string, unknown> | Record<string, unknown>[]);
    const lotsSource = rastroRaw.length > 0 ? rastroRaw : medRaw;

    if (lotsSource.length === 0) {
      items.push({
        nItem,
        lotIndex: 0,
        xmlProductCode,
        xmlDescription,
        unit,
        qty: Number.isFinite(qCom) ? qCom : 0,
        xmlUnitPrice,xmlLineTotal:xmlTotal,xmlPriceQty:qCom,xmlPriceUnit:unit,
        ean,
        cEANRaw,
        cEANTribRaw,
        lotNumber: '',
        manufactureDate: '',
        xmlExpiryDate: '',
        hasLotInXml: false,
        lotSumDivergence: false,
        lotSumMessage: '',
      });
      return;
    }

    // Multiple or single lot tracking entries (det/prod/rastro)
    let sumLots = 0;
    let hasPositiveLotQtys = false;
    const lotQtys = lotsSource.map((r) => {
      const ql = parseXmlNumber(r.qLote);
      if (Number.isFinite(ql) && ql > 0) {
        sumLots += ql;
        hasPositiveLotQtys = true;
      }
      return ql;
    });

    const round4 = (v: number) => Math.round(v * 10000) / 10000;
    const lotSumDivergence =
      Number.isFinite(qCom) &&
      qCom > 0 &&
      hasPositiveLotQtys &&
      Math.abs(round4(sumLots) - round4(qCom)) > 0.001;

    const lotSumMessage = lotSumDivergence
      ? `Divergência entre lotes do XML e quantidade da nota (soma dos lotes: ${round4(sumLots)}, item na NF: ${round4(qCom)})`
      : '';

    let allocatedCents=0,allocatedQty=0;
    const allocationQty=sumLots>0?sumLots:Number.isFinite(qCom)&&qCom>0?qCom:1;
    lotsSource.forEach((lotObj, lotIdx) => {
      const ql = lotQtys[lotIdx];
      const resolvedQty =
        Number.isFinite(ql) && ql > 0
          ? ql
          : lotsSource.length === 1 && Number.isFinite(qCom)
          ? qCom
          : 0;

      allocatedQty+=resolvedQty;
      const cents=xmlTotal===null?null:lotIdx===lotsSource.length-1?Math.round(xmlTotal*100)-allocatedCents:Math.round(Math.round(xmlTotal*100)*allocatedQty/allocationQty)-allocatedCents;
      if(cents!==null)allocatedCents+=cents;
      items.push({
        nItem,
        lotIndex: lotIdx,
        xmlProductCode,
        xmlDescription,
        unit,
        qty: resolvedQty,
        xmlUnitPrice,xmlLineTotal:cents===null?null:cents/100,xmlPriceQty:resolvedQty,xmlPriceUnit:unit,
        ean,
        cEANRaw,
        cEANTribRaw,
        lotNumber: asStr(lotObj.nLote),
        manufactureDate: parseNfeDate(lotObj.dFab),
        xmlExpiryDate: parseNfeDate(lotObj.dVal),
        hasLotInXml: true,
        lotSumDivergence,
        lotSumMessage,
      });
    });
  });

  if (items.length === 0) {
    throw new Error(`Arquivo "${fileName}" não contém itens de produtos (<det>/<prod>).`);
  }

  const xmlSha256 = crypto.createHash('sha256').update(content, 'utf8').digest('hex');

  return {
    fileName,
    xmlSha256,
    accessKey,
    invoiceNumber,
    series,
    issueDate,
    tpNF,
    issuerName,
    issuerDoc,
    recipientName,
    recipientDoc,
    recipientAddress: (() => { const a = (dest?.enderDest || {}) as Record<string, unknown>; return [asStr(a.xLgr), asStr(a.nro), asStr(a.xCpl), asStr(a.xBairro), asStr(a.xMun), asStr(a.UF), asStr(a.CEP)].filter(Boolean).join(', '); })(),
    version,
    items,
  };
}
