import {test} from 'node:test';
import assert from 'node:assert/strict';
import * as XLSX from 'xlsx';
import {parseSpreadsheetFile} from '../src/utils/exportUtils.ts';

test('planilha: versão corrigida mantém CSV/XLSX, primeira aba e valores literais',async()=>{
 assert.equal(XLSX.version,'0.20.3');
 const matrix=[['CÓDIGO','QTD'],['=2+3','12']];const book=XLSX.utils.book_new();XLSX.utils.book_append_sheet(book,XLSX.utils.aoa_to_sheet(matrix),'ENTRADA');XLSX.utils.book_append_sheet(book,XLSX.utils.aoa_to_sheet([['IGNORAR']]),'OUTRA');
 const data=XLSX.write(book,{type:'array',bookType:'xlsx'});const file=new File([data],'test.xlsx');assert.deepEqual(await parseSpreadsheetFile(file),matrix);
 const recovered=XLSX.read(data,{type:'array'});assert.equal(recovered.Sheets.ENTRADA.A2.t,'s');assert.equal(recovered.Sheets.ENTRADA.A2.f,undefined);
 assert.deepEqual(await parseSpreadsheetFile(new File(['COD;QTD\nABC;2\n'],'test.csv')),[['COD','QTD'],['ABC','2']]);
});
test('planilha: limita tamanho antes da leitura e recusa truncamento silencioso de linhas',async()=>{
 const oversized={size:6*1024*1024,arrayBuffer:()=>{throw new Error('não deve ler');}} as unknown as File;
 await assert.rejects(()=>parseSpreadsheetFile(oversized),/5 MB/);
 const large=new File(['COD;QTD\n'+Array.from({length:10001},(_,i)=>`P${i};1`).join('\n')],'large.csv');await assert.rejects(()=>parseSpreadsheetFile(large),/10 mil/);
});
