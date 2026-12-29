import {formatMoney,formatPrice} from '../../shared/productValues.ts';
import * as XLSX from 'xlsx';
import jsPDF from 'jspdf';
import autoTable from 'jspdf-autotable';

export interface ExportColumn {
  format?: 'currency'|'price';
  header: string;
  key: string;
  align?: 'left' | 'right' | 'center';
}

export function exportToExcel(
  filename: string,
  sheetName: string,
  columns: ExportColumn[],
  rows: Record<string, unknown>[]
): void {
  const formattedRows = rows.map((row) => {
    const obj: Record<string, unknown> = {};
    for (const col of columns) {
      obj[col.header] = row[col.key] ?? '';
    }
    return obj;
  });

  const worksheet = XLSX.utils.json_to_sheet(formattedRows);
  columns.forEach((col,c)=>{if(!col.format)return;rows.forEach((_,r)=>{const cell=worksheet[XLSX.utils.encode_cell({r:r+1,c})];if(cell&&typeof cell.v==='number')cell.z=col.format==='price'?'"R$" #,##0.00########':'"R$" #,##0.00';});});
  const colWidths = columns.map((col) => {
    const maxDataLen = rows.reduce((max, r) => {
      const val = String(r[col.key] ?? '');
      return Math.max(max, val.length);
    }, col.header.length);
    return { wch: Math.min(Math.max(maxDataLen + 3, 12), 45) };
  });
  worksheet['!cols'] = colWidths;

  const workbook = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(workbook, worksheet, sheetName.slice(0, 31));
  XLSX.writeFile(workbook, filename.endsWith('.xlsx') ? filename : `${filename}.xlsx`);
}

export function exportToPDF(
  filename: string,
  title: string,
  subtitle: string,
  columns: ExportColumn[],
  rows: Record<string, unknown>[]
): void {
  const doc = new jsPDF({ orientation: columns.length > 6 ? 'landscape' : 'portrait', unit: 'mm', format: 'a4' });

  doc.setFontSize(14);
  doc.setTextColor(15, 23, 42);
  doc.text(title, 14, 15);

  doc.setFontSize(9);
  doc.setTextColor(71, 85, 105);
  const generatedAt = new Date().toLocaleString('pt-BR');
  doc.text(`${subtitle} · Gerado em ${generatedAt}`, 14, 21);

  const head = [columns.map((c) => c.header)];
  const body = rows.map((r) => columns.map((c) => c.format==='price'?formatPrice(r[c.key] as number|null):c.format==='currency'?formatMoney(r[c.key] as number|null):String(r[c.key] ?? '-')));

  autoTable(doc, {
    startY: 26,
    head,
    body,
    styles: {
      fontSize: 8,
      cellPadding: 2.5,
      textColor: [15, 23, 42],
      lineColor: [226, 232, 240],
      lineWidth: 0.1,
    },
    headStyles: {
      fillColor: [15, 23, 42],
      textColor: [255, 255, 255],
      fontStyle: 'bold',
    },
    alternateRowStyles: {
      fillColor: [248, 250, 252],
    },
    columnStyles: columns.reduce<Record<number, { halign: 'left' | 'right' | 'center' }>>((acc, col, idx) => {
      if (col.align) {
        acc[idx] = { halign: col.align };
      }
      return acc;
    }, {}),
    margin: { left: 14, right: 14 },
  });

  doc.save(filename.endsWith('.pdf') ? filename : `${filename}.pdf`);
}

export async function parseSpreadsheetFile(file: File): Promise<string[][]> {
  if (file.size > 5 * 1024 * 1024) throw new Error('A planilha deve ter no máximo 5 MB.');
  const buffer = await file.arrayBuffer();
  const workbook = XLSX.read(buffer, { type: 'array', cellDates: false, raw: false, sheets: 0, sheetRows: 10002 });
  const firstSheetName = workbook.SheetNames[0];
  if (!firstSheetName) return [];
  const sheet = workbook.Sheets[firstSheetName];
  const matrix = XLSX.utils.sheet_to_json<unknown[]>(sheet, { header: 1, defval: '', raw: false });
  if (matrix.length > 10001) throw new Error('A planilha deve ter no máximo 10 mil linhas de dados. Divida o arquivo para importar.');
  return matrix
    .map((row) => (Array.isArray(row) ? row.map((cell) => String(cell ?? '').trim()) : []))
    .filter((row) => row.some((cell) => cell.length > 0));
}
