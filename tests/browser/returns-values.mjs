import {chromium} from 'playwright-core';
import bundled from '@sparticuz/chromium';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import * as XLSX from 'xlsx';
const base=process.env.GDA_TEST_BASE||'http://127.0.0.1:3039';
const artifacts=process.env.GDA_TEST_ARTIFACTS||os.tmpdir();
const browser=await chromium.launch({executablePath:await bundled.executablePath(),args:bundled.args,headless:true});
const page=await browser.newPage({viewport:{width:1440,height:1000},serviceWorkers:'block'});page.setDefaultTimeout(12000);
const errors=[];page.on('pageerror',e=>errors.push(e.message));let token='';
async function api(path,data,method=data===undefined?'GET':'POST'){const r=await page.request.fetch(base+'/api'+path,{method,headers:{Authorization:`Bearer ${token}`},...(data===undefined?{}:{data})});const b=await r.json();assert.ok(r.ok(),JSON.stringify(b));return b;}
const xml=`<NFe><infNFe Id="NFe${'5'.repeat(44)}" versao="4.00"><ide><nNF>9016</nNF><serie>1</serie><dhEmi>2020-01-01T12:00:00-03:00</dhEmi><tpNF>0</tpNF></ide><emit><xNome>Fornecedor Teste</xNome><CNPJ>12345678000100</CNPJ></emit><dest><xNome>GDA TESTE</xNome><CNPJ>98765432000100</CNPJ></dest><det nItem="1"><prod><cProd>ENT-P</cProd><xProd>Arroz Teste</xProd><cEAN>7891234567890</cEAN><uCom>UN</uCom><qCom>50</qCom><vUnCom>3</vUnCom><vProd>150</vProd></prod></det></infNFe></NFe>`;
try{
 await page.goto(base);await page.getByLabel('Usuário ou E-mail').fill('admin-test@example.invalid');await page.getByLabel('Senha de acesso').fill('local-test-password-123');const login=page.waitForResponse(r=>r.url().endsWith('/api/auth/login')&&r.request().method()==='POST');await page.getByRole('button',{name:'Acessar Painel WMS'}).click();token=(await (await login).json()).token;
 await page.getByRole('button',{name:'Cadastro de Produtos',exact:true}).click();await page.getByRole('button',{name:'Editar',exact:true}).first().click();
 await page.getByLabel('VALOR POR CAIXA',{exact:true}).fill('100');assert.equal(await page.getByLabel('VALOR POR UNIDADE',{exact:true}).inputValue(),'2');
 const save=page.waitForResponse(r=>r.url().endsWith('/api/products/p')&&r.request().method()==='PUT');await page.getByRole('button',{name:'Salvar Alterações',exact:true}).click();assert.equal((await save).status(),200);
 assert.equal((await api('/products/p')).product.pricePerUnit,2);console.log('OK cadastro: valor por caixa preenche unidade e persiste.');
 await page.getByRole('button',{name:'Entradas de Estoque',exact:true}).click();await page.getByRole('button',{name:'Importar XML Direto',exact:true}).click();await page.locator('input[type=file]').setInputFiles({name:'devolucao-teste.xml',mimeType:'text/xml',buffer:Buffer.from(xml)});
 await page.getByLabel('ESTOQUE DE DESTINO DA IMPORTAÇÃO').selectOption('normal');await page.getByLabel('TIPO DE ENTRADA DA IMPORTAÇÃO').selectOption('Devolução');
 await page.getByLabel('REFERÊNCIA PADRÃO DA DEVOLUÇÃO',{exact:true}).fill('123');
 await page.getByLabel('MOTIVO DA DEVOLUÇÃO ITEM 1',{exact:true}).selectOption('VENCIDO');await page.getByLabel('RETORNAR AO ESTOQUE ITEM 1',{exact:true}).selectOption('no');
 const confirm=page.getByRole('button',{name:'Confirmar Entrada Direta no Estoque',exact:true});await confirm.waitFor();assert.ok(await confirm.isEnabled());
 const done=page.waitForResponse(r=>r.url().endsWith('/api/entry-imports/direct')&&r.request().method()==='POST');await confirm.click();const doneResponse=await done;assert.equal(doneResponse.status(),201,JSON.stringify(await doneResponse.json()));
 assert.equal((await api('/products/p')).product.currentBalanceUnits,0);const report=await api('/returns?invoiceNumber=9016');assert.equal(report.total,150);assert.equal(report.items[0].reference,'123');console.log('OK devolução XML: referência, motivo, sem retorno, valor XML 150 e saldo zero.');
 await page.getByRole('button',{name:'Relatórios',exact:true}).click();await page.getByRole('button',{name:'DEVOLUÇÃO',exact:true}).click();await page.getByLabel('NOTA DO RELATÓRIO DE DEVOLUÇÃO').fill('9016');await page.getByRole('button',{name:'GERAR O RELATÓRIO',exact:true}).click();await page.getByRole('cell',{name:'SEM RETORNO AO ESTOQUE',exact:true}).waitFor();
 const excelDownload=page.waitForEvent('download');await page.getByRole('button',{name:'EXPORTAR EXCEL',exact:true}).click();const excel=await excelDownload;const bytes=await fs.readFile(await excel.path());const book=XLSX.read(bytes);const rows=XLSX.utils.sheet_to_json(book.Sheets[book.SheetNames[0]]);assert.equal(rows[0]['VALOR × QUANTIDADE (R$)'],150);assert.equal(rows[0]['VALOR NA UNIDADE DA NOTA (R$)'],3);
 const pdfDownload=page.waitForEvent('download');await page.getByRole('button',{name:'EXPORTAR PDF',exact:true}).click();const pdf=await pdfDownload;assert.equal((await fs.readFile(await pdf.path())).subarray(0,4).toString(),'%PDF');console.log('OK relatório devolução: pesquisa, valores numéricos no Excel e PDF gerado.');
 await page.screenshot({path:path.join(artifacts,'gda-returns-report.png'),fullPage:true});
 await api('/entries/batch',{items:[{entryDate:'2020-01-01',entryCode:'ENT-P',originalQty:2,unitUsed:'CX',entryType:'Compra',stockPool:'normal',expiryDate:'2027-01-01'},{entryDate:'2020-01-01',entryCode:'ENT-P',originalQty:1,unitUsed:'CX',entryType:'Impróprios',stockPool:'improper',expiryDate:'2027-01-02'}]});
 for(const menu of ['Controle de Vencimento','Produtos Impróprios']){
  await page.getByRole('button',{name:menu,exact:true}).click();await page.getByText('VALORES DOS PRODUTOS FILTRADOS',{exact:true}).click();await page.getByRole('heading',{name:'VALORES DOS PRODUTOS DO RELATÓRIO',exact:true}).waitFor();
  const downloaded=page.waitForEvent('download');await page.getByRole('button',{name:'Excel',exact:true}).click();const file=await downloaded;const b=XLSX.read(await fs.readFile(await file.path()));const data=XLSX.utils.sheet_to_json(b.Sheets[b.SheetNames[0]]);assert.ok(data.length);assert.equal(data[0]['VALOR/UNIDADE ATUAL (R$)'],2);assert.equal(data[0]['VALOR ESTOQUE ATUAL (R$)'],300);
 }
 console.log('OK relatórios de vencimento e impróprios: valores do cadastro e estoque atual 300 no Excel.');
 assert.deepEqual(errors,[]);
}catch(e){console.log((await page.locator('body').innerText()).slice(-6500));await page.screenshot({path:path.join(artifacts,'gda-browser-failure.png'),fullPage:true});throw e;}finally{await browser.close();}
