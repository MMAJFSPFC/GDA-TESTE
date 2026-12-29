import {chromium} from 'playwright-core';
import bundled from '@sparticuz/chromium';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import * as XLSX from 'xlsx';
const base=process.env.GDA_TEST_BASE||'http://127.0.0.1:3039';
const browser=await chromium.launch({executablePath:await bundled.executablePath(),args:bundled.args,headless:true});
const page=await browser.newPage({viewport:{width:1440,height:1100},serviceWorkers:'block'});page.setDefaultTimeout(12000);
const errors=[];page.on('pageerror',e=>errors.push(e.message));let token='';
async function login(p,email='admin-test@example.invalid'){await p.goto(base);await p.getByLabel('Usuário ou E-mail').fill(email);await p.getByLabel('Senha de acesso').fill('local-test-password-123');const response=p.waitForResponse(r=>r.url().endsWith('/api/auth/login')&&r.request().method()==='POST');await p.getByRole('button',{name:'Acessar Painel WMS'}).click();return (await (await response).json()).token;}
async function api(path,data,method=data===undefined?'GET':'POST'){const r=await page.request.fetch(base+'/api'+path,{method,headers:{Authorization:`Bearer ${token}`},...(data===undefined?{}:{data})});const body=await r.json();assert.ok(r.ok(),`${path}: ${JSON.stringify(body)}`);return body;}
async function readExcel(download){const book=XLSX.read(await fs.readFile(await download.path()));return XLSX.utils.sheet_to_json(book.Sheets[book.SheetNames[0]]);}
try{
 token=await login(page);await api('/products/p',{pricePerUnit:2,pricePerBox:100},'PUT');
 const q=(await api('/products',{entryCode:'Q-UNTOUCHED',name:'NÃO CONTADO',entryUnit:'UN',stockUnit:'CX',qtyPerBox:50,status:'Ativo',category:'Teste'})).product;
 for(const stockPool of ['normal','resale','improper'])await api('/entries/batch',{items:[{entryDate:'2020-01-01',entryCode:'ENT-P',originalQty:20,unitUsed:'CX',entryType:'Compra',stockPool}]});
 await api('/entries/batch',{items:[{entryDate:'2020-01-01',entryCode:'Q-UNTOUCHED',originalQty:10,unitUsed:'CX',entryType:'Compra',stockPool:'normal'}]});
 await page.getByRole('button',{name:'Leitor Código de Barras',exact:true}).click();assert.equal(await page.getByRole('button',{name:'CONTAGEM',exact:true}).count(),0);
 await page.getByRole('button',{name:'INVENTÁRIO',exact:true}).click();
 const saved={};
 for(const [stockPool,label] of [['normal','NORMAL'],['resale','GDA'],['improper','IMPRÓPRIO']]){
  await page.getByLabel('ESTOQUE DO NOVO INVENTÁRIO').selectOption(stockPool);await page.getByLabel('NOME DO INVENTÁRIO',{exact:true}).fill('PARCIAL-'+label);
  const created=page.waitForResponse(r=>r.url().endsWith('/api/inventory')&&r.request().method()==='POST');await page.getByRole('button',{name:'INICIAR INVENTÁRIO',exact:true}).click();const count=(await (await created).json()).count;saved[stockPool]=count.id;
  const region=page.getByRole('region',{name:'Inventário aberto'});await region.getByRole('heading',{name:'PARCIAL-'+label+' — '+label,exact:true}).waitFor();
  await page.getByLabel('PRODUTO DO INVENTÁRIO').fill('7891234567890');await page.getByLabel('PRODUTO DO INVENTÁRIO').press('Enter');assert.equal((await api('/inventory/'+count.id)).items.length,0);
  await page.getByLabel('QUANTIDADE DO INVENTÁRIO').fill('10');const reading=page.waitForResponse(r=>r.url().endsWith('/items')&&r.request().method()==='POST');await page.getByRole('button',{name:'REGISTRAR CONTAGEM',exact:true}).click();assert.equal((await reading).status(),201);
  await region.getByRole('row',{name:/ARROZ TESTE/i}).waitFor();assert.equal(await region.getByRole('row',{name:/NÃO CONTADO/}).count(),0);assert.equal((await api('/products/p')).product[stockPool==='normal'?'currentBalanceUnits':stockPool==='resale'?'resaleBalanceUnits':'improperBalanceUnits'],1000);
  await page.getByRole('button',{name:'FINALIZAR CONTAGEM',exact:true}).click();const adjust=page.getByRole('button',{name:/AJUSTAR ESTOQUE — SOMENTE SELECIONADOS \(1\)/});await adjust.waitFor();page.once('dialog',d=>d.accept());const applied=page.waitForResponse(r=>r.url().endsWith('/adjust')&&r.request().method()==='POST');await adjust.click();assert.equal((await applied).status(),200);
  await region.getByRole('cell',{name:'AJUSTADO',exact:true}).waitFor();assert.equal((await api('/products/p')).product[stockPool==='normal'?'currentBalanceUnits':stockPool==='resale'?'resaleBalanceUnits':'improperBalanceUnits'],500);assert.equal((await api('/products/'+q.id)).product.currentBalanceUnits,500);
 }
 console.log('OK INVENTÁRIO UI: Normal/GDA/Impróprio 20 -> 10 CX, não contado preservado; leitor sem CONTAGEM e Enter do EAN sem lançamento automático.');
 await page.getByRole('button',{name:/PARCIAL-GDA · GDA/}).click();const region=page.getByRole('region',{name:'Inventário aberto'});await region.getByRole('heading',{name:'PARCIAL-GDA — GDA',exact:true}).waitFor();
 let downloaded=page.waitForEvent('download');await region.getByRole('button',{name:'EXCEL',exact:true}).click();const data=await readExcel(await downloaded);assert.equal(data.length,1);assert.equal(data[0]['CONTADO (CX)'],10);assert.equal(data[0]['VALOR CONTADO (R$)'],1000);
 downloaded=page.waitForEvent('download');await region.getByRole('button',{name:'PDF',exact:true}).click();assert.equal((await fs.readFile(await (await downloaded).path())).subarray(0,4).toString(),'%PDF');
 await page.reload();await page.getByRole('button',{name:'INVENTÁRIO',exact:true}).click();await page.getByRole('button',{name:/PARCIAL-NORMAL · NORMAL/}).click();await page.getByRole('region',{name:'Inventário aberto'}).getByRole('cell',{name:'AJUSTADO',exact:true}).waitFor();console.log('OK persistência do inventário e exportações Excel/PDF com somente o produto contado.');
 const unpriced=(await api('/products',{entryCode:'RET-DECIMAL',name:'RETORNO DECIMAL',entryUnit:'UN',stockUnit:'CX',qtyPerBox:12,status:'Ativo',category:'Teste'})).product;
 await api('/entries/batch',{items:[{entryDate:'2020-01-01',entryCode:'RET-DECIMAL',originalQty:2,unitUsed:'CX',entryType:'Devolução',invoiceNumber:'RET-3050',returnReference:'123',returnReason:'LOTE',returnToStock:false}]});
 assert.equal((await api('/returns?invoiceNumber=RET-3050')).items[0].total,null);
 await page.getByRole('button',{name:'Cadastro de Produtos',exact:true}).click();const row=page.getByRole('row').filter({has:page.getByText('RETORNO DECIMAL',{exact:true})});await row.getByRole('button',{name:'Editar',exact:true}).click();await page.getByLabel('VALOR POR CAIXA',{exact:true}).fill('30.50');const priced=page.waitForResponse(r=>r.url().endsWith('/api/products/'+unpriced.id)&&r.request().method()==='PUT');await page.getByRole('button',{name:'Salvar Alterações',exact:true}).click();assert.equal((await priced).status(),200);
 await page.getByRole('button',{name:'Relatórios',exact:true}).click();await page.getByRole('button',{name:'DEVOLUÇÃO',exact:true}).click();await page.getByLabel('NOTA DO RELATÓRIO DE DEVOLUÇÃO').fill('RET-3050');await page.getByRole('button',{name:'GERAR O RELATÓRIO',exact:true}).click();await page.getByRole('cell',{name:'CADASTRO ATUAL — SEM VALOR NO LANÇAMENTO',exact:true}).waitFor();
 const returned=await api('/returns?invoiceNumber=RET-3050');assert.equal(returned.total,61);assert.equal(returned.items[0].price,30.5);
 downloaded=page.waitForEvent('download');await page.getByRole('button',{name:'EXPORTAR EXCEL',exact:true}).click();const rows=await readExcel(await downloaded);assert.equal(rows[0]['VALOR NA UNIDADE DA NOTA (R$)'],30.5);assert.equal(rows[0]['VALOR × QUANTIDADE (R$)'],61);assert.match(rows[0]['CÁLCULO DO ITEM'],/24 UN/);console.log('OK DEVOLUÇÃO UI: preço por caixa cadastrado depois R$ 30,50, 2 CX = R$ 61,00, origem e fórmula explícitas; Excel numérico.');
 await api('/users',{name:'Estoque',email:'estoque-test@example.invalid',password:'local-test-password-123',role:'operador'});const operatorContext=await browser.newContext({serviceWorkers:'block'});const operator=await operatorContext.newPage();await login(operator,'estoque-test@example.invalid');await operator.getByRole('button',{name:'INVENTÁRIO',exact:true}).waitFor();assert.equal(await operator.getByRole('button',{name:'Cadastro de Produtos',exact:true}).count(),0);await operator.getByRole('button',{name:'INVENTÁRIO',exact:true}).click();await operator.getByRole('button',{name:'INICIAR INVENTÁRIO',exact:true}).waitFor({timeout:5000}).catch(async e=>{console.log('OPERADOR:',await operator.locator('body').innerText());throw e;});await operator.getByLabel('ESTOQUE DO NOVO INVENTÁRIO').selectOption('normal');await operator.getByLabel('NOME DO INVENTÁRIO',{exact:true}).fill('OPERADOR-SEGURANCA');
 await operator.getByRole('button',{name:'INICIAR INVENTÁRIO',exact:true}).click();const operatorRegion=operator.getByRole('region',{name:'Inventário aberto'});await operatorRegion.getByRole('heading',{name:'OPERADOR-SEGURANCA — NORMAL',exact:true}).waitFor();
 await operator.getByLabel('PRODUTO DO INVENTÁRIO').fill('7891234567890');await operator.getByLabel('QUANTIDADE DO INVENTÁRIO').fill('10');await operator.getByRole('button',{name:'REGISTRAR CONTAGEM',exact:true}).click();await operatorRegion.getByRole('row',{name:/ARROZ TESTE/i}).waitFor();
 await operator.getByRole('button',{name:'FINALIZAR CONTAGEM',exact:true}).click();operator.once('dialog',d=>d.accept());await operator.getByRole('button',{name:/AJUSTAR ESTOQUE — SOMENTE SELECIONADOS \(1\)/}).click();await operatorRegion.getByRole('cell',{name:'AJUSTADO',exact:true}).waitFor();
 await operatorContext.close();console.log('OK operador Estoque cria, conta e ajusta inventário com catálogo restrito, sem acesso ao cadastro geral.');
 assert.deepEqual(errors,[]);
}catch(e){console.log((await page.locator('body').innerText()).slice(-10000));throw e;}finally{await browser.close();}
