import {chromium} from 'playwright-core';
import bundled from '@sparticuz/chromium';
import assert from 'node:assert/strict';
const base='http://127.0.0.1:3039';
const browser=await chromium.launch({executablePath:await bundled.executablePath(),args:bundled.args,headless:true});
const page=await browser.newPage({viewport:{width:1440,height:1000},serviceWorkers:'block'});page.setDefaultTimeout(12000);
let apiToken='';
const errors=[];page.on('pageerror',e=>errors.push(e.message));
async function api(path,data,method=data===undefined?'GET':'POST'){const r=await page.request.fetch(base+'/api'+path,{method,headers:{'X-Requested-With':'XMLHttpRequest',Authorization:`Bearer ${apiToken}`},...(data===undefined?{}:{data})});const body=await r.json();assert.ok(r.ok(),`${path} ${r.status()} ${JSON.stringify(body)}`);return body;}
function xml(n){return `<NFe><infNFe Id="NFe${String(n).padStart(44,'1')}" versao="4.00"><ide><nNF>${n}</nNF><serie>1</serie><dhEmi>2026-01-01T12:00:00-03:00</dhEmi><tpNF>1</tpNF></ide><emit><xNome>Fornecedor Teste</xNome><CNPJ>12345678000100</CNPJ></emit><dest><xNome>Mercado Teste ${n}</xNome><CNPJ>98765432000100</CNPJ><enderDest><xLgr>Rua Teste</xLgr><nro>10</nro><xMun>Juiz de Fora</xMun><UF>MG</UF></enderDest></dest>${[1,2].map(i=>`<det nItem="${i}"><prod><cProd>FORNECEDOR-SEM-EAN</cProd><xProd>Arroz do fornecedor</xProd><cEAN>SEM GTIN</cEAN><uCom>UN</uCom><qCom>25</qCom></prod></det>`).join('')}</infNFe></NFe>`;}
const files=ns=>ns.map(n=>({name:`teste-${n}.xml`,mimeType:'text/xml',buffer:Buffer.from(xml(n))}));
try{
 await page.goto(base);await page.getByLabel('Usuário ou E-mail').fill('admin-test@example.invalid');await page.getByLabel('Senha de acesso').fill('local-test-password-123');const login=page.waitForResponse(r=>r.url().endsWith('/api/auth/login')&&r.request().method()==='POST');await page.getByRole('button',{name:'Acessar Painel WMS'}).click();apiToken=(await (await login).json()).token;await page.getByRole('button',{name:'Saídas de Estoque',exact:true}).waitFor();
 await api('/entries/batch',{items:[{clientRequestId:'browser-stock',entryDate:'2026-12-17',entryCode:'ENT-P',originalQty:10,unitUsed:'CX',entryType:'Compra',stockPool:'normal'}]});
 await page.getByRole('button',{name:'Saídas de Estoque',exact:true}).click();await page.getByRole('button').filter({has:page.getByRole('heading',{name:'IMPORTAR XML SEM CONFERÊNCIA',exact:true})}).click();
 await page.locator('input[type=file]').setInputFiles(files([2501,2502]));await page.getByRole('button',{name:'Selecionar Produto',exact:true}).first().waitFor();assert.equal(await page.getByRole('button',{name:'Selecionar Produto',exact:true}).count(),4);
 await page.getByRole('button',{name:'Selecionar Produto',exact:true}).first().click();await page.getByPlaceholder('Buscar por descrição, EAN, código de caixa ou código de saída...').fill('Arroz Teste');await page.getByRole('button').filter({has:page.getByText('Arroz Teste',{exact:true})}).last().click();
 assert.equal(await page.getByRole('button',{name:'Selecionar Produto',exact:true}).count(),0);assert.equal(await page.getByRole('button',{name:'Trocar',exact:true}).count(),4);
 const grid=page.locator('table').filter({has:page.getByRole('columnheader',{name:'3. Descrição (XML)',exact:true})});
 // The source quantities and units stay unchanged after propagation.
 assert.equal(await page.locator('input[value="25"]').count(),4);
 // Type selected on the first line is copied by the pre-existing batch rule.
 const movement=page.locator('select').filter({has:page.locator('option[value="Venda"]')});await movement.first().selectOption('Venda');
 await page.getByRole('button',{name:/CONFIRMAR SAÍDA XML SEM CONFERÊNCIA/}).click();
 await page.getByRole('button',{name:'Confirmar e Gravar Estoque',exact:true}).click();await page.getByText('Resultado da Confirmação XML',{exact:true}).waitFor();assert.equal((await api('/products/p')).product.currentBalanceUnits,400);
 console.log('OK: XML direto sem EAN, vínculo único aplicado a 4 linhas de 2 XMLs, unidade e quantidade intactas, baixa de 100 UN.');
 await page.getByRole('button').filter({has:page.getByRole('heading',{name:'IMPORTAR XML PARA CONFERÊNCIA',exact:true})}).click();
 await page.locator('input[type=file]').setInputFiles(files([2503,2504]));await page.getByRole('button',{name:'Vincular',exact:true}).first().waitFor();assert.equal(await page.getByRole('button',{name:'Vincular',exact:true}).count(),4);
 await page.getByRole('button',{name:'Vincular',exact:true}).first().click();await page.getByPlaceholder('Pesquisar produto cadastrado...').fill('Arroz Teste');await page.getByRole('button').filter({has:page.getByText('Arroz Teste',{exact:true})}).last().click();assert.equal(await page.getByRole('button',{name:'Vincular',exact:true}).count(),0);
 await page.getByRole('button',{name:'Trocar vínculo',exact:true}).first().click();await page.getByPlaceholder('Pesquisar produto cadastrado...').fill('Arroz Teste');await page.getByRole('button').filter({has:page.getByText('Arroz Teste',{exact:true})}).last().click();assert.equal(await page.getByRole('button',{name:'Trocar vínculo',exact:true}).count(),4);
 const save=page.getByRole('button',{name:'Salvar notas para montagem de carga',exact:true});assert.ok(await save.isEnabled());const saved=page.waitForResponse(r=>r.url().endsWith('/api/exit-conferences')&&r.request().method()==='POST');await save.click();await saved;assert.equal((await api('/products/p')).product.currentBalanceUnits,400);
 console.log('OK: XML para montagem sem EAN, vínculo único aplicado a 4 linhas, sem baixa antes da conferência.');
 const drafts=(await api('/load-invoices')).invoices;assert.equal(drafts.length,4);
 const mounted=await api('/loads',{invoiceIds:drafts.filter(d=>d.alreadyDispatched).map(d=>d.id),loadNumber:'PW105-CARGA',mode:'direct'});await api(`/exit-conferences/${mounted.load.id}/dispatch-direct`,{});
 await page.getByRole('button',{name:'Relatórios',exact:true}).click();await page.getByRole('button',{name:'Saídas por carga',exact:true}).click();await page.getByLabel('Tipo de relatório da carga').selectOption('products');await page.getByRole('button',{name:'Detalhes',exact:true}).click();
 const report=page.getByRole('region',{name:'Relatório detalhado da carga',exact:true});await report.getByRole('cell',{name:'100 UN',exact:true}).waitFor();await report.getByRole('cell',{name:'2',exact:true}).waitFor();
 const download=page.waitForEvent('download');await page.getByRole('button',{name:'Excel',exact:true}).click();assert.match((await download).suggestedFilename(),/products.xlsx$/);
 await page.getByLabel('Tipo de relatório da carga').selectOption('invoiceProducts');assert.equal(await report.getByText(/^NF 250/).count(),2);await report.getByRole('cell',{name:'50 UN',exact:true}).first().waitFor();
 const pdf=page.waitForEvent('download');await page.getByRole('button',{name:'PDF',exact:true}).click();assert.match((await pdf).suggestedFilename(),/invoiceProducts.pdf$/);
 console.log('OK: relatórios de carga consolidado e por nota, total em unidades e caixas, exportações PDF e Excel.');
 await page.getByRole('button',{name:'Configurações & Auditoria',exact:true}).click();await page.getByRole('button',{name:'Exclusão de carga',exact:true}).click();await page.getByLabel('Filtrar cargas para exclusão').fill('PW105');await page.getByRole('radio',{name:'Selecionar carga PW105-CARGA',exact:true}).check();page.once('dialog',d=>d.accept());await page.getByRole('button',{name:'Excluir carga selecionada',exact:true}).click();await page.getByRole('radio',{name:'Selecionar carga PW105-CARGA',exact:true}).waitFor({state:'hidden'});assert.equal((await api('/products/p')).product.currentBalanceUnits,400);assert.equal((await api('/load-invoices')).invoices.length,4);
 console.log('OK: exclusão de carga em Configurações, filtro, seleção, notas liberadas e saldo preservado.');
 const conf=await api('/entry-conferences',{invoiceNumber:'2505',supplierName:'Fornecedor Caixa',entryType:'Compra',stockPool:'normal',items:[{productId:'p',xmlUnit:'UN',xmlQty:50,xmlProductCode:'ENT-P'}]});
 await page.getByRole('button',{name:'Leitor Código de Barras',exact:true}).click();await page.getByRole('button').filter({has:page.getByText('NF 2505',{exact:true})}).click();assert.equal(await page.getByLabel('Unidade conferida',{exact:true}).inputValue(),'__STOCK__');await page.getByPlaceholder('Bipe ou digite o EAN...').fill('7891234567890');const scan=page.waitForResponse(r=>r.url().endsWith(`/api/entry-conferences/${conf.conference.id}/scan`)&&r.request().method()==='POST');await page.getByRole('button',{name:'Registrar Leitura',exact:true}).click();assert.equal((await scan).status(),200);
 const state=await api(`/entry-conferences/${conf.conference.id}?blind=false`);assert.equal(state.conference.items[0].countedUnits,50);assert.equal(state.conference.items[0].countedBoxes,1);
 await page.screenshot({path:'/workspace/scratch/a2ecea55b2a1/qa-caixa-v105.png',fullPage:true});assert.deepEqual(errors,[]);
 console.log('OK: leitor inicia em caixa, seletor visível e 1 caixa conta 50 unidades. Zero erros JavaScript.');
} catch(e){console.error((await page.locator('body').innerText()).slice(-5000));await page.screenshot({path:'/workspace/scratch/a2ecea55b2a1/qa-failure-v105.png',fullPage:true});throw e;}finally{await browser.close();}
