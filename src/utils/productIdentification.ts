import type { MovementTypeItem, StockPool, StockSummaryItem } from '../types/wms';

export function normalizeCategoryName(raw?: string | null): string {
  return String(raw ?? '')
    .trim()
    .replace(/\s+/g, ' ')
    .toUpperCase();
}

export function normalizeTextForCompare(value?: string | null): string {
  return String(value ?? '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .trim()
    .toLowerCase()
    .replace(/\s+/g, ' ');
}

export function getStockPoolLabel(pool?: string | null): string {
  if (pool === 'improper') return 'Estoque de Impróprios';
  if (pool === 'resale') return 'Estoque GDA';
  return 'Estoque Normal';
}

export function getStockPoolShortLabel(pool?: string | null): string {
  if (pool === 'improper') return 'Impróprios';
  if (pool === 'resale') return 'Estoque GDA';
  return 'Normal';
}

export function resolveEntryStockPoolFrontend(
  entryTypeName: string,
  movementTypes: MovementTypeItem[]
): StockPool {
  const clean = entryTypeName.trim();
  if (!clean) return 'normal';
  const norm = normalizeTextForCompare(clean);
  const found = movementTypes.find(
    (m) => m.direction === 'entry' && normalizeTextForCompare(m.name) === norm
  );
  if (found) {
    if (found.stockPool === 'improper' || found.stockPool === 'resale' || found.stockPool === 'normal') {
      return found.stockPool;
    }
  }
  if (norm.includes('impr')) return 'improper';
  if (norm.includes('gda')) return 'resale';
  return 'normal';
}

export interface MovementIdentificationResult {
  product?: StockSummaryItem;
  identifiedBy?: 'ean' | 'code';
  error?: string;
  descriptionMatches: boolean;
  descriptionMismatch: boolean;
  codeDivergesFromProduct: boolean;
}

export function buildProductLookupMaps(products: StockSummaryItem[]) {
  const byEan = new Map<string, StockSummaryItem[]>();
  const byEntryCode = new Map<string, StockSummaryItem[]>();
  const byExitCode = new Map<string, StockSummaryItem[]>();

  for (const p of products) {
    const eanKey = (p.ean || '').trim().toUpperCase();
    if (eanKey) {
      const list = byEan.get(eanKey) ?? [];
      list.push(p);
      byEan.set(eanKey, list);
    }
    const entryKey = (p.entryCode || '').trim().toUpperCase();
    if (entryKey) {
      const list = byEntryCode.get(entryKey) ?? [];
      list.push(p);
      byEntryCode.set(entryKey, list);
    }
    const exitKey = (p.exitCode || '').trim().toUpperCase();
    if (exitKey) {
      const list = byExitCode.get(exitKey) ?? [];
      list.push(p);
      byExitCode.set(exitKey, list);
    }
  }

  return { byEan, byEntryCode, byExitCode };
}

export function resolveMovementProduct(params: {
  direction: 'entry' | 'exit';
  ean: string;
  code: string;
  description?: string;
  byEan: Map<string, StockSummaryItem[]>;
  byCode: Map<string, StockSummaryItem[]>;
}): MovementIdentificationResult {
  const eanTrim = (params.ean || '').trim();
  const codeTrim = (params.code || '').trim();
  const eanKey = eanTrim.toUpperCase();
  const codeKey = codeTrim.toUpperCase();
  const codeLabel = params.direction === 'entry' ? 'código de caixa' : 'código de saída';

  let product: StockSummaryItem | undefined;
  let identifiedBy: 'ean' | 'code' | undefined;

  if (eanKey) {
    const eanMatches = params.byEan.get(eanKey) ?? [];
    if (eanMatches.length === 0) {
      return {
        error: `EAN "${eanTrim}" não cadastrado (produto não encontrado no cadastro)`,
        descriptionMatches: false,
        descriptionMismatch: false,
        codeDivergesFromProduct: false,
      };
    }
    if (eanMatches.length > 1) {
      return {
        error: `EAN duplicado no cadastro: múltiplos produtos encontrados para "${eanTrim}"`,
        descriptionMatches: false,
        descriptionMismatch: false,
        codeDivergesFromProduct: false,
      };
    }
    product = eanMatches[0];
    identifiedBy = 'ean';

    // Conflict check: if informed code explicitly belongs to another registered product
    if (codeKey) {
      const codeMatches = params.byCode.get(codeKey) ?? [];
      if (codeMatches.length > 0 && !codeMatches.some((m) => m.id === product!.id)) {
        return {
          product,
          identifiedBy,
          error: `Conflito: EAN "${eanTrim}" é de "${product.name}", mas ${codeLabel} "${codeTrim}" pertence a "${codeMatches[0].name}"`,
          descriptionMatches: false,
          descriptionMismatch: false,
          codeDivergesFromProduct: true,
        };
      }
    }
  } else {
    if (!codeKey) {
      return {
        error: `Produto não identificado: informe o EAN ou o ${codeLabel}`,
        descriptionMatches: false,
        descriptionMismatch: false,
        codeDivergesFromProduct: false,
      };
    }
    const codeMatches = params.byCode.get(codeKey) ?? [];
    if (codeMatches.length === 0) {
      return {
        error: `${params.direction === 'entry' ? 'Código de Caixa' : 'Código de saída'} "${codeTrim}" inválido (produto não encontrado no cadastro)`,
        descriptionMatches: false,
        descriptionMismatch: false,
        codeDivergesFromProduct: false,
      };
    }
    if (codeMatches.length > 1) {
      return {
        error: `${params.direction === 'entry' ? 'Código de Caixa' : 'Código de saída'} "${codeTrim}" pertence a mais de um produto — informe o EAN`,
        descriptionMatches: false,
        descriptionMismatch: false,
        codeDivergesFromProduct: false,
      };
    }
    product = codeMatches[0];
    identifiedBy = 'code';
  }

  const expectedCode = (params.direction === 'entry' ? product.entryCode : product.exitCode).trim().toUpperCase();
  const codeDivergesFromProduct = Boolean(codeKey && codeKey !== expectedCode);

  const descTrim = (params.description || '').trim();
  const normDesc = normalizeTextForCompare(descTrim);
  const normProdName = normalizeTextForCompare(product.name);
  const descriptionMatches = Boolean(normDesc && normDesc === normProdName);
  const descriptionMismatch = Boolean(normDesc && normDesc !== normProdName);

  return {
    product,
    identifiedBy,
    descriptionMatches,
    descriptionMismatch,
    codeDivergesFromProduct,
  };
}

export function normalizeGtinInput(raw?: string | null): string {
  const s = String(raw ?? '').trim().toUpperCase();
  if (!s || s === 'SEM GTIN' || s === 'SEMGTIN' || s === 'NAO INFORMADO' || s === 'NÃO INFORMADO' || /^0+$/.test(s)) {
    return '';
  }
  return s;
}

export function checkUnitCompatibility(
  unitUsed: string,
  product: Pick<StockSummaryItem, 'entryUnit' | 'stockUnit'>
): { compatible: boolean; normalizedUnit: string; error?: string } {
  const norm = (unitUsed || '').trim().toUpperCase();
  const entryU = (product.entryUnit || '').trim().toUpperCase();
  const stockU = (product.stockUnit || 'CX').trim().toUpperCase();

  if (!norm) {
    return { compatible: false, normalizedUnit: '', error: 'Unidade de medida não informada.' };
  }
  if (norm === entryU || norm === stockU) {
    return { compatible: true, normalizedUnit: norm };
  }
  return {
    compatible: false,
    normalizedUnit: norm,
    error: `Unidade "${norm}" incompatível com o cadastro (${entryU} ou ${stockU}). Confira ou ajuste antes de confirmar.`,
  };
}

export interface XmlProductResolutionResult {
  product?: StockSummaryItem;
  identifiedBy?: 'ean' | 'code' | 'manual';
  error?: string;
  warnings: string[];
  codeConflict: boolean;
}

export function resolveXmlMovementProduct(params: {
  direction: 'entry' | 'exit';
  ean: string;
  xmlProductCode: string;
  manualProductId?: string;
  description?: string;
  productsById: Map<string, StockSummaryItem>;
  byEan: Map<string, StockSummaryItem[]>;
  byCode: Map<string, StockSummaryItem[]>;
}): XmlProductResolutionResult {
  const warnings: string[] = [];
  const eanClean = normalizeGtinInput(params.ean);
  const codeClean = (params.xmlProductCode || '').trim();
  const codeKey = codeClean.toUpperCase();
  const codeLabel = params.direction === 'entry' ? 'código de caixa' : 'código de saída';

  // Manual reconciliation selected explicitly by operator
  if (params.manualProductId) {
    const manualProd = params.productsById.get(params.manualProductId);
    if (!manualProd) {
      return {
        error: 'Produto selecionado manualmente não encontrado no cadastro.',
        warnings,
        codeConflict: false,
      };
    }
    if (eanClean && manualProd.ean && manualProd.ean.trim().toUpperCase() !== eanClean) {
      warnings.push(`Conferência manual: EAN do XML (${eanClean}) difere do cadastro (${manualProd.ean}).`);
    }
    return {
      product: manualProd,
      identifiedBy: 'manual',
      warnings,
      codeConflict: false,
    };
  }

  // Priority 1: EAN
  if (eanClean) {
    const eanMatches = params.byEan.get(eanClean) ?? [];
    if (eanMatches.length === 0) {
      return {
        error: `Produto não identificado pelo EAN "${eanClean}". Selecione manualmente ou cadastre o produto antes de importar.`,
        warnings,
        codeConflict: false,
      };
    }
    if (eanMatches.length > 1) {
      return {
        error: `EAN "${eanClean}" duplicado no cadastro (${eanMatches.length} produtos). Conferência manual obrigatória.`,
        warnings,
        codeConflict: true,
      };
    }
    const product = eanMatches[0];

    // Check if the XML code conflicts with a DIFFERENT registered product in the catalog
    if (codeKey) {
      const codeMatches = params.byCode.get(codeKey) ?? [];
      if (codeMatches.length > 0 && !codeMatches.some((m) => m.id === product.id)) {
        return {
          product,
          identifiedBy: 'ean',
          error: `Conflito de identificação: EAN "${eanClean}" pertence a "${product.name}", mas o código "${codeClean}" pertence a "${codeMatches[0].name}". Exige conferência manual.`,
          warnings,
          codeConflict: true,
        };
      }
      const expectedCode = (params.direction === 'entry' ? product.entryCode : product.exitCode).trim().toUpperCase();
      if (expectedCode && codeKey !== expectedCode) {
        warnings.push(
          `Código do fornecedor no XML (${codeClean}) difere do ${codeLabel} interno (${expectedCode}) — identificado pelo EAN.`
        );
      }
    }

    const normXmlDesc = normalizeTextForCompare(params.description);
    const normProdName = normalizeTextForCompare(product.name);
    if (normXmlDesc && normXmlDesc !== normProdName) {
      warnings.push(`Descrição XML diferente do cadastro ("${product.name}").`);
    }

    return {
      product,
      identifiedBy: 'ean',
      warnings,
      codeConflict: false,
    };
  }

  // Priority 2 / 3: Fallback to internal operation code when EAN is missing or SEM GTIN
  if (!codeKey) {
    return {
      error: `EAN ausente (ou SEM GTIN) e código do produto não informado no XML. Selecione o produto manualmente.`,
      warnings,
      codeConflict: false,
    };
  }

  const codeMatches = params.byCode.get(codeKey) ?? [];
  if (codeMatches.length === 0) {
    return {
      error: `Sem EAN válido (SEM GTIN) e código "${codeClean}" não encontrado no cadastro (${codeLabel}). Selecione o produto manualmente.`,
      warnings,
      codeConflict: false,
    };
  }
  if (codeMatches.length > 1) {
    return {
      error: `Código "${codeClean}" corresponde a mais de um produto no cadastro. Selecione manualmente.`,
      warnings,
      codeConflict: true,
    };
  }

  const product = codeMatches[0];
  const normXmlDesc = normalizeTextForCompare(params.description);
  const normProdName = normalizeTextForCompare(product.name);
  if (normXmlDesc && normXmlDesc !== normProdName) {
    warnings.push(`Descrição XML diferente do cadastro ("${product.name}").`);
  }

  return {
    product,
    identifiedBy: 'code',
    warnings,
    codeConflict: false,
  };
}
