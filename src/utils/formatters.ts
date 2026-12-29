export function formatDateBR(isoDate?: string | null): string {
  if (!isoDate) return '-';
  const clean = isoDate.trim().slice(0, 10);
  const match = clean.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (match) {
    return `${match[3]}/${match[2]}/${match[1]}`;
  }
  const brMatch = clean.match(/^(\d{2})\/(\d{2})\/(\d{4})$/);
  if (brMatch) return clean;
  return isoDate;
}

export function formatDateTimeBR(isoDateTime?: string | null): string {
  if (!isoDateTime) return '-';
  const d = new Date(isoDateTime);
  if (Number.isNaN(d.getTime())) return isoDateTime;
  return d.toLocaleString('pt-BR', {
    day: '2-digit',
    month: '2-digit',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  });
}

export function parseDateToISO(input?: string | null): string | null {
  if (!input) return null;
  const trimmed = String(input).trim();
  if (!trimmed) return null;

  // DD/MM/YYYY or D/M/YYYY
  const brMatch = trimmed.match(/^(\d{1,2})[\/\-](\d{1,2})[\/\-](\d{4})$/);
  if (brMatch) {
    const day = parseInt(brMatch[1], 10);
    const month = parseInt(brMatch[2], 10);
    const year = parseInt(brMatch[3], 10);
    if (month >= 1 && month <= 12 && day >= 1 && day <= 31 && year >= 1900 && year <= 2200) {
      const dd = String(day).padStart(2, '0');
      const mm = String(month).padStart(2, '0');
      return `${year}-${mm}-${dd}`;
    }
    return null;
  }

  // YYYY-MM-DD
  const isoMatch = trimmed.match(/^(\d{4})[\/\-](\d{1,2})[\/\-](\d{1,2})$/);
  if (isoMatch) {
    const year = parseInt(isoMatch[1], 10);
    const month = parseInt(isoMatch[2], 10);
    const day = parseInt(isoMatch[3], 10);
    if (month >= 1 && month <= 12 && day >= 1 && day <= 31) {
      return `${year}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
    }
    return null;
  }

  return null;
}

export function todayISO(): string {
  const now = new Date();
  const y = now.getFullYear();
  const m = String(now.getMonth() + 1).padStart(2, '0');
  const d = String(now.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

export function formatQty(value: number | null | undefined, maxDecimals = 2): string {
  if (value === null || value === undefined || !Number.isFinite(value)) return '0';
  const safeMax = Math.max(0, Math.min(20, Math.floor(maxDecimals)));
  const safeMin = Number.isInteger(value) ? 0 : Math.min(2, safeMax);
  return new Intl.NumberFormat('pt-BR', {
    minimumFractionDigits: safeMin,
    maximumFractionDigits: safeMax,
  }).format(value);
}

export function parseNumberBR(input: string | number | null | undefined): number {
  if (typeof input === 'number') return Number.isFinite(input) ? input : NaN;
  if (input === null || input === undefined) return NaN;
  const raw = String(input).trim();
  if (!raw) return NaN;
  // Handle Brazilian formatted numbers like 1.250,50 vs 1250.50
  if (raw.includes(',') && raw.includes('.')) {
    const normalized = raw.replace(/\./g, '').replace(',', '.');
    return Number(normalized);
  }
  if (raw.includes(',')) {
    return Number(raw.replace(',', '.'));
  }
  return Number(raw);
}

export function roundUnits(val: number): number {
  if (!Number.isFinite(val)) return 0;
  const rounded = Math.round(val * 1_000_000) / 1_000_000;
  if (Math.abs(rounded - Math.round(rounded)) < 1e-5) {
    return Math.round(rounded);
  }
  return rounded;
}

export function unitsFromBoxes(boxes: number, qtyPerBox: number): number {
  const safePerBox = Number.isFinite(qtyPerBox) && qtyPerBox > 0 ? qtyPerBox : 1;
  return roundUnits((Number.isFinite(boxes) ? boxes : 0) * safePerBox);
}

export function splitBoxesAndUnits(
  totalUnitsInput: number,
  qtyPerBox: number
): { closedBoxes: number; looseUnits: number; totalUnits: number; isNegative: boolean } {
  const safePerBox = Number.isFinite(qtyPerBox) && qtyPerBox > 0 ? qtyPerBox : 1;
  const safeTotal = roundUnits(Number.isFinite(totalUnitsInput) ? totalUnitsInput : 0);
  if (Math.abs(safeTotal) <= 1e-5) {
    return { closedBoxes: 0, looseUnits: 0, totalUnits: 0, isNegative: false };
  }
  const isNegative = safeTotal < 0;
  const absUnits = Math.abs(safeTotal);
  let closedBoxes = Math.trunc(absUnits / safePerBox + 1e-6);
  let looseUnits = roundUnits(absUnits - closedBoxes * safePerBox);
  if (looseUnits >= safePerBox - 1e-5) {
    closedBoxes += 1;
    looseUnits = 0;
  }
  if (looseUnits < 1e-5) looseUnits = 0;
  return {
    closedBoxes: isNegative ? -closedBoxes : closedBoxes,
    looseUnits: isNegative ? -looseUnits : looseUnits,
    totalUnits: safeTotal,
    isNegative,
  };
}

export function formatBoxesAndUnits(
  totalUnitsInput: number,
  qtyPerBox: number,
  stockUnit = 'CX',
  entryUnit = 'UN',
  includeTotal = true
): string {
  const sUnit = (stockUnit || 'CX').toUpperCase();
  const eUnit = (entryUnit || 'UN').toUpperCase();
  const { closedBoxes, looseUnits, totalUnits, isNegative } = splitBoxesAndUnits(totalUnitsInput, qtyPerBox);
  if (totalUnits === 0) {
    return `0 ${sUnit}`;
  }
  const absClosed = Math.abs(closedBoxes);
  const absLoose = Math.abs(looseUnits);
  const absTotal = Math.abs(totalUnits);
  const sign = isNegative ? '-' : '';
  const unitDisplay = eUnit === sUnit ? 'UN' : eUnit;

  let mainPart = '';
  if (absClosed > 0 && absLoose > 0) {
    mainPart = `${sign}${formatQty(absClosed, 0)} ${sUnit} + ${formatQty(absLoose, 2)} ${unitDisplay}`;
  } else if (absClosed > 0) {
    mainPart = `${sign}${formatQty(absClosed, 0)} ${sUnit}`;
  } else {
    mainPart = `${sign}${formatQty(absLoose, 2)} ${unitDisplay}`;
  }

  if (!includeTotal || eUnit === sUnit) {
    return mainPart;
  }
  return `${mainPart} (Total: ${sign}${formatQty(absTotal, 2)} ${unitDisplay})`;
}

export function calculateConvertedBoxes(
  originalQty: number,
  unitUsed: string,
  stockUnit: string,
  qtyPerBox: number
): { factor: number; convertedQty: number; convertedUnits: number; error?: string } {
  if (!Number.isFinite(originalQty) || originalQty <= 0) {
    return { factor: 0, convertedQty: 0, convertedUnits: 0, error: 'Quantidade deve ser maior que zero.' };
  }
  const normalizedUsed = (unitUsed || '').trim().toUpperCase();
  const normalizedStock = (stockUnit || 'CX').trim().toUpperCase();
  const safeQtyPerBox = Number.isFinite(qtyPerBox) && qtyPerBox > 0 ? qtyPerBox : 1;

  const isStock = normalizedUsed === normalizedStock;
  const factor = isStock ? 1 : qtyPerBox;
  if (!Number.isFinite(factor) || factor <= 0) {
    return { factor: 0, convertedQty: 0, convertedUnits: 0, error: 'Fator de conversão inválido (deve ser > 0).' };
  }

  const convertedUnits = isStock ? roundUnits(originalQty * safeQtyPerBox) : roundUnits(originalQty);
  const convertedQty = Number((convertedUnits / safeQtyPerBox).toFixed(4));
  return { factor, convertedQty, convertedUnits };
}

export function parseClipboardGrid(text: string): string[][] {
  const clean = text.replace(/\r\n/g, '\n').replace(/\r/g, '\n').replace(/^\n+|\n+$/g, '');
  if (!clean) return [];
  const lines = clean.split('\n').filter((line) => line.replace(/[\t;|\s]/g, '').length > 0);
  return lines.map((line) => {
    if (line.includes('\t')) {
      return line.split('\t').map((cell) => cell.trim());
    }
    if (line.includes(';')) {
      return line.split(';').map((cell) => cell.trim());
    }
    if (line.includes('|')) {
      return line.split('|').map((cell) => cell.trim());
    }
    return line.split(',').map((cell) => cell.trim());
  });
}

export function normalizePositionCode(code: string): string {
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

export function formatPalletLabel(code?: string | null): string {
  const normalized = normalizePositionCode(code ?? '');
  if (!normalized) return '-';
  if (/^\d+$/.test(normalized)) {
    return `Palete ${normalized}`;
  }
  return normalized;
}

