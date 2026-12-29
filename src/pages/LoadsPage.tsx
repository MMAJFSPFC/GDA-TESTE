import type {StockSummaryItem} from '../types/wms';
import {reportValueFields} from '../utils/reportValues';
import {formatMoney,formatPrice} from '../../shared/productValues.ts';
import {loadReport,productsForReport,priceLoadProduct,itemsForReport,LOAD_REPORT_LABELS,type LoadReportType} from '../utils/loadReports';
import React, {useCallback,useEffect,useId,useMemo,useRef,useState} from 'react';
import {apiFetch} from '../utils/api';
import {useAuth} from '../context/AuthContext';
import {formatDateBR,formatQty} from '../utils/formatters';
import {exportToExcel,exportToPDF} from '../utils/exportUtils';
import {
  availableMatches,destinationKey,emptyLoadFilters,importDay,loadStatus,matchingLoadInvoices,MODE_LABELS,normalizeSearch,
  sortAvailable,sortLoads,STATUS_LABELS,validateLoadFilters,
  type AvailableInvoice,type LoadFilters,type LoadInvoice,type MountedLoad,
} from '../utils/loadSearch';
const input='w-full border border-slate-300 rounded-lg px-3 py-2 text-sm bg-white text-slate-900 focus:outline-none focus:ring-2 focus:ring-blue-500';
const button='border border-slate-300 rounded-lg px-3 py-2 text-sm font-semibold cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed';
const primary=button+' bg-blue-700 text-white hover:bg-blue-800';
export function LoadsPage({reportOnly=false}:{reportOnly?:boolean}){
 const {user,notify,bumpRevision,dataRevision}=useAuth();
 const [products,setProducts]=useState<StockSummaryItem[]>([]);
 const catalog=useMemo(()=>new Map(products.map(p=>[p.id,p])),[products]);
 const [reportType,setReportType]=useState<LoadReportType>('invoices');
 const canEdit=user?.role==='admin'||user?.role==='operador';
 const prefix=useId();const filterButton=useRef<HTMLButtonElement>(null);const destinationInput=useRef<HTMLInputElement>(null);
 const [drafts,setDrafts]=useState<AvailableInvoice[]>([]),[loads,setLoads]=useState<MountedLoad[]>([]);
 const [filters,setFilters]=useState<LoadFilters>(emptyLoadFilters),[working,setWorking]=useState<LoadFilters>(emptyLoadFilters);
 const [quick,setQuick]=useState(''),[filterOpen,setFilterOpen]=useState(false),[filterError,setFilterError]=useState('');
 const [loading,setLoading]=useState(false),[loadError,setLoadError]=useState(''),[searched,setSearched]=useState(false),[searchedAt,setSearchedAt]=useState('');
 const [selected,setSelected]=useState<string[]>([]),[number,setNumber]=useState(''),[mode,setMode]=useState<'conference'|'direct'>('conference');
 const [plate,setPlate]=useState(''),[mountOpen,setMountOpen]=useState(false),[busy,setBusy]=useState(false),[detail,setDetail]=useState<MountedLoad|null>(null);
 const reload=useCallback(async()=>{
  setLoading(true);setLoadError('');
  const [history,available,priceData]=await Promise.allSettled([
   apiFetch<{loads:MountedLoad[]}>('/api/loads'),
   canEdit&&!reportOnly?apiFetch<{invoices:AvailableInvoice[]}>('/api/load-invoices'):Promise.resolve({invoices:[] as AvailableInvoice[]}),
   apiFetch<{products:StockSummaryItem[]}>('/api/products'),
  ]);
  if(priceData.status==='fulfilled')setProducts(priceData.value.products);
  if(history.status==='fulfilled')setLoads(history.value.loads);
  if(available.status==='fulfilled'){setDrafts(available.value.invoices);setSelected(old=>old.filter(id=>available.value.invoices.some(d=>d.id===id)));}
  const failed=history.status==='rejected'?history.reason:available.status==='rejected'?available.reason:priceData.status==='rejected'?priceData.reason:null;
  setLoading(false);
  if(failed){const message=failed instanceof Error?failed.message:'Falha ao buscar notas e cargas.';setLoadError(message);return null;}
  return true;
 },[canEdit,reportOnly]);
 useEffect(()=>{void reload();},[reload,dataRevision]);
 function closeFilters(){setFilterOpen(false);setTimeout(()=>filterButton.current?.focus(),0);}
 useEffect(()=>{if(!filterOpen)return;destinationInput.current?.focus();const escape=(e:KeyboardEvent)=>{if(e.key==='Escape'){e.preventDefault();setFilterOpen(false);filterButton.current?.focus();}};document.addEventListener('keydown',escape);return()=>document.removeEventListener('keydown',escape);},[filterOpen]);
 const destinations=useMemo(()=>{
  const map=new Map<string,{key:string;name:string;doc:string}>();
  for(const i of [...drafts.map(d=>d.invoice),...loads.flatMap(l=>l.invoices)]){const key=destinationKey(i);if(key&&!map.has(key))map.set(key,{key,name:i.recipientName||'Destinatário sem nome',doc:i.recipientDoc||''});}
  return [...map.values()].sort((a,b)=>a.name.localeCompare(b.name,'pt-BR'));
 },[drafts,loads]);
 const destinationChoices=destinations.filter(d=>!working.destinationText.trim()||normalizeSearch(`${d.name} ${d.doc}`).includes(normalizeSearch(working.destinationText)));
 const available=useMemo(()=>searched?sortAvailable(drafts.filter(d=>availableMatches(d,filters)),filters.order):[],[drafts,filters,searched]);
 const matchedLoads=useMemo(()=>sortLoads(loads.filter(l=>matchingLoadInvoices(l,filters).length>0),filters.order),[loads,filters]);
 const chips=useMemo(()=>{
  const result:Array<{key:keyof LoadFilters;label:string}>=[];
  const names:Partial<Record<keyof LoadFilters,string>>={query:'Busca',destinationText:'Destinatário',invoiceNumbers:'Notas fiscais',accessKey:'Chave da NF',importStart:'Importado de',importEnd:'Importado até',issueStart:'Emitido de',issueEnd:'Emitido até',loadStart:'Montado de',loadEnd:'Montado até',loadNumber:'Carga',truckPlate:'Placa',product:'Produto / código',minInvoices:'Mínimo de notas',maxInvoices:'Máximo de notas'};
  for(const [key,label] of Object.entries(names)){const value=filters[key as keyof LoadFilters];if(value&&!(key==='destinationText'&&filters.destinations.length))result.push({key:key as keyof LoadFilters,label:`${label}: ${String(value)}`});}
  if(filters.destinations.length)result.push({key:'destinations',label:`Destinatários: ${filters.destinations.map(k=>destinations.find(d=>d.key===k)?.name||k).join(', ')}`});
  if(filters.kind!=='all')result.push({key:'kind',label:filters.kind==='available'?'Somente notas disponíveis':'Somente cargas montadas'});
  if(filters.modes.length)result.push({key:'modes',label:`Modalidade: ${filters.modes.map(v=>MODE_LABELS[v]).join(', ')}`});
  if(filters.statuses.length)result.push({key:'statuses',label:`Situação: ${filters.statuses.map(v=>STATUS_LABELS[v]).join(', ')}`});
  if(filters.platePresence!=='any')result.push({key:'platePresence',label:filters.platePresence==='yes'?'Com placa':'Sem placa'});
  return result;
 },[filters,destinations]);
 async function runSearch(next:LoadFilters){
  const error=validateLoadFilters(next);if(error){setFilterError(error);notify('error',error);return;}
  setFilterError('');if(!await reload())return;
  setFilters({...next});setQuick(next.query);setWorking({...next});setSearched(true);setSearchedAt(new Date().toLocaleTimeString('pt-BR'));setSelected([]);closeFilters();
 }
 function removeFilter(key:keyof LoadFilters){const next={...filters,[key]:emptyLoadFilters()[key]};setFilters(next);setWorking(next);setQuick(next.query);setSelected([]);setSearched(true);}
 function toggle(field:'destinations'|'modes'|'statuses',value:string){setWorking(f=>({...f,[field]:f[field].includes(value)?f[field].filter(v=>v!==value):[...f[field],value],...(field==='destinations'?{destinationText:''}:{})}));}
 async function dispatch(l:MountedLoad){await apiFetch(`/api/exit-conferences/${l.id}/dispatch-direct`,{method:'POST',body:JSON.stringify({})});notify('success',`Carga ${l.loadNumber} concluída. Baixas anteriores preservadas; baixas pendentes confirmadas por vencimento.`);}
 async function assemble(){
  if(!number.trim()||!selected.length){notify('error','Informe o número da carga e selecione as notas disponíveis.');return;}
  if(!window.confirm(`Montar carga ${number.trim()} com ${selected.length} nota(s), ${mode==='direct'?'sem conferência':'para conferência no leitor'}?`))return;
  setBusy(true);
  try{
   const r=await apiFetch<{load:MountedLoad}>('/api/loads',{method:'POST',body:JSON.stringify({loadNumber:number,invoiceIds:selected,mode,truckPlate:plate})});
   setMountOpen(false);setNumber('');setPlate('');setSelected([]);
   if(mode==='direct')await dispatch(r.load);else notify('success',`Carga ${r.load.loadNumber} disponível no Leitor → Saída. Itens ainda pendentes só terão baixa após finalizar a conferência.`);
   bumpRevision();await reload();
  }catch(e){notify('error',e instanceof Error?e.message:'Erro ao montar carga.');await reload();}finally{setBusy(false);}
 }
 async function cancel(l:MountedLoad){
  if(!window.confirm(`Cancelar carga ${l.loadNumber}? As notas voltam à montagem; as leituras permanecem na auditoria.`))return;
  setBusy(true);try{await apiFetch(`/api/loads/${l.id}/cancel`,{method:'POST',body:JSON.stringify({})});bumpRevision();await reload();notify('success','Carga cancelada. Notas liberadas para montagem.');}catch(e){notify('error',e instanceof Error?e.message:'Erro ao cancelar carga.');}finally{setBusy(false);}
 }
 function exportLoad(l:MountedLoad,pdf:boolean){
  const {rows,columns}=loadReport(l,reportType,catalog);
  const name=`Carga-${l.loadNumber.replace(/[^a-zA-Z0-9_-]/g,'_')}-${reportType}`;
  if(pdf)exportToPDF(name,`Carga ${l.loadNumber} · ${LOAD_REPORT_LABELS[reportType]}`,'Todas as notas e itens da carga',columns,rows);else exportToExcel(name,LOAD_REPORT_LABELS[reportType],columns,rows);

 }
 const field=(key:keyof LoadFilters,label:string,type='text',placeholder='')=><label className="block text-xs font-medium text-slate-700" htmlFor={`${prefix}-${key}`}>{label}<input id={`${prefix}-${key}`} className={`${input} mt-1`} type={type} value={String(working[key])} onChange={e=>setWorking(f=>({...f,[key]:e.target.value}))} placeholder={placeholder} min={type==='number'?1:undefined}/></label>;
 return <div className="space-y-5">
  <header><h1 className="text-xl font-bold text-slate-900">{reportOnly?'Relatório de saída por carga':'Montagem de carga'}</h1><p className="text-sm text-slate-600">Combine os filtros para pesquisar notas disponíveis e cargas já montadas.</p></header>
  <section className="bg-white border border-slate-200 rounded-xl p-4 space-y-3" aria-label="Pesquisa de notas e cargas">
   <form onSubmit={e=>{e.preventDefault();void runSearch({...filters,query:quick});}} className="flex flex-wrap items-end gap-3">
    <label className="block text-sm font-medium flex-1 min-w-56" htmlFor={`${prefix}-quick`}>Pesquisar notas e cargas<input id={`${prefix}-quick`} className={`${input} mt-1`} value={quick} onChange={e=>setQuick(e.target.value)} placeholder="Destinatário, CNPJ, nota, carga, placa ou produto"/></label>
    <button className={primary} type="submit" disabled={loading||busy}>{loading?'Pesquisando…':'Pesquisar'}</button>
    <button className={button+' bg-white hover:bg-slate-50'} type="button" ref={filterButton} onClick={()=>{setWorking({...filters,query:quick});setFilterError('');setFilterOpen(true);}}>Filtros completos{chips.length?` (${chips.length})`:''}</button>
    {chips.length>0&&<button className={button} type="button" disabled={loading} onClick={()=>void runSearch(emptyLoadFilters())}>Limpar filtros</button>}
   </form>
   {chips.length>0&&<div className="flex flex-wrap gap-2" aria-label="Filtros aplicados">{chips.map(c=><button key={c.key} type="button" onClick={()=>removeFilter(c.key)} aria-label={`Remover filtro ${c.label}`} className="max-w-full px-2 py-1 rounded-full bg-blue-50 border border-blue-200 text-blue-900 text-xs text-left break-words">{c.label} <span aria-hidden="true">×</span></button>)}</div>}
   {loadError?<div role="alert" className="rounded-lg p-3 bg-red-50 border border-red-200 text-red-800 text-sm">Não foi possível carregar a pesquisa: {loadError} <button className="font-semibold underline" type="button" onClick={()=>void runSearch({...filters,query:quick})}>Tentar novamente</button></div>:<p role="status" aria-live="polite" className="rounded-lg p-3 bg-slate-50 text-slate-700 text-sm">{loading?'Buscando notas e cargas…':searched?`Pesquisa concluída às ${searchedAt}: ${available.length} nota(s) disponível(is) para montagem e ${matchedLoads.length} carga(s) montada(s).`:`Há ${drafts.length} nota(s) disponível(is) e ${loads.length} carga(s) montada(s). Digite sua busca ou abra Filtros completos e clique em Pesquisar.`}</p>}
  </section>
  {canEdit&&!reportOnly&&filters.kind!=='loads'&&<section className="bg-white border border-slate-200 rounded-xl p-4 space-y-4" aria-label="Notas disponíveis para montagem">
   <div><h2 className="font-semibold text-slate-900">Notas disponíveis para montar carga</h2><p className="text-sm text-slate-600">Marque uma ou mais notas desta tabela. Notas já vinculadas a cargas aparecem no histórico abaixo.</p></div>
   <div className="overflow-x-auto"><table className="w-full text-sm"><thead><tr className="text-left border-b"><th className="p-2"><input type="checkbox" aria-label="Marcar todas as notas filtradas" disabled={!available.length} checked={available.length>0&&available.every(d=>selected.includes(d.id))} onChange={e=>setSelected(e.target.checked?available.map(d=>d.id):[])}/></th>{['Nota fiscal','Importação','Destinatário','Itens','Estoque','Ações'].map(t=><th key={t} className="p-2">{t}</th>)}</tr></thead><tbody>{available.map(d=><tr key={d.id} className="border-b"><td className="p-2"><input type="checkbox" aria-label={`Selecionar nota ${d.invoice.invoiceNumber}`} checked={selected.includes(d.id)} onChange={e=>setSelected(e.target.checked?[...selected,d.id]:selected.filter(id=>id!==d.id))}/></td><td className="p-2">{d.invoice.invoiceNumber}<div className="text-xs text-slate-500">Emissão: {formatDateBR(d.invoice.issueDate)}</div></td><td className="p-2">{formatDateBR(importDay(d.createdAt))}</td><td className="p-2">{d.invoice.recipientName}<div className="text-xs text-slate-500">{d.invoice.recipientDoc}</div><div className="text-xs">{d.invoice.recipientAddress||'Endereço não informado'}</div></td><td className="p-2">{d.items.length}</td><td className="p-2">{d.alreadyDispatched?'Baixa já realizada':'Baixa pendente'}</td><td className="p-2">{!d.alreadyDispatched&&<button type="button" className={button} disabled={busy} onClick={async()=>{if(!window.confirm(`Remover a NF ${d.invoice.invoiceNumber} da montagem? O estoque não será alterado.`))return;setBusy(true);try{await apiFetch(`/api/load-invoices/${d.id}`,{method:'DELETE'});bumpRevision();await reload();}catch(e){notify('error',e instanceof Error?e.message:'Erro ao remover nota.');}finally{setBusy(false);}}}>Remover nota</button>}</td></tr>)}</tbody></table>
    {!available.length&&<p className="p-4 text-sm text-slate-600">{!searched?'Clique em Pesquisar para listar as notas disponíveis.':drafts.length?'Nenhuma nota disponível corresponde à combinação de filtros. Limpe ou ajuste os critérios.':'Não há notas livres para uma nova montagem. As notas já vinculadas estão em Cargas montadas. Novos XMLs podem ser importados em Saídas de Estoque.'}</p>}
   </div>
   <p className="text-sm font-medium">{selected.length} nota(s) selecionada(s). {!selected.length&&'Selecione notas da tabela para habilitar a montagem.'}</p>
   <div className="flex flex-wrap gap-3">{(['conference','direct'] as const).map(m=><button type="button" key={m} className={primary} disabled={busy||loading||!selected.length} title={!selected.length?'Selecione ao menos uma nota disponível na tabela.':undefined} onClick={()=>{setMode(m);setMountOpen(true);}}>Montar carga com as notas selecionadas {m==='conference'?'para conferência':'sem conferência'}</button>)}</div>
   {mountOpen&&<div role="dialog" aria-label="Concluir montagem de carga" className="border border-blue-200 rounded-lg p-4 space-y-3"><h3 className="font-bold">Concluir montagem de carga</h3><label className="block text-sm">Número da carga (obrigatório)<input required className={`${input} mt-1`} value={number} onChange={e=>setNumber(e.target.value)}/></label><label className="block text-sm">Placa do caminhão (opcional)<input maxLength={10} className={`${input} mt-1`} value={plate} onChange={e=>setPlate(e.target.value.toUpperCase())}/></label><div className="flex flex-wrap gap-2"><button type="button" disabled={busy||!number.trim()} className={primary} onClick={()=>void assemble()}>Concluir montagem de carga</button><button type="button" className={button} disabled={busy} onClick={()=>setMountOpen(false)}>Cancelar</button></div></div>}
   <p className="text-xs text-slate-500">Na saída com conferência, os itens ainda pendentes só têm baixa após finalizar as leituras. A saída preserva baixas já realizadas e usa os lotes que vencem primeiro.</p>
  </section>}
  {filters.kind!=='available'&&<section className="bg-white border border-slate-200 rounded-xl p-4 space-y-3" aria-label="Histórico de cargas montadas">
   <label className="block text-sm font-semibold">Tipo de relatório<select aria-label="Tipo de relatório da carga" value={reportType} onChange={e=>setReportType(e.target.value as LoadReportType)} className={`${input} mt-1 max-w-md`}>{Object.entries(LOAD_REPORT_LABELS).map(([value,label])=><option key={value} value={value}>{label}</option>)}</select></label>
   <p className="text-xs text-slate-500">O tipo selecionado é aplicado aos detalhes, ao PDF e ao Excel. Quantidades em unidades e caixas seguem a conversão registrada.</p>
   <h2 className="font-semibold text-slate-900">Cargas montadas ({matchedLoads.length})</h2><p className="text-sm text-slate-600">Esta tabela também segue os filtros aplicados acima. Os detalhes e relatórios mostram todas as notas da carga.</p>
   <div className="overflow-x-auto"><table className="w-full text-sm"><thead><tr className="border-b text-left">{['Carga / placa','Destinatários correspondentes','Notas fiscais','Situação','Ações'].map(t=><th key={t} className="p-2">{t}</th>)}</tr></thead><tbody>{matchedLoads.map(l=>{const invoices=matchingLoadInvoices(l,filters);return <tr className="border-b align-top" key={l.id}><td className="p-2"><strong>{l.loadNumber}</strong><div className="text-xs">Placa: {l.truckPlate||'Não informada'}</div></td><td className="p-2">{Array.from(new Set(invoices.map(i=>i.recipientName))).join(', ')||'Não informado'}</td><td className="p-2">{invoices.map(i=>i.invoiceNumber).join(', ')}{invoices.length!==l.invoices.length&&<div className="text-xs text-slate-500">{invoices.length} nota(s) corresponde(m) aos filtros; a carga contém {l.invoices.length}.</div>}</td><td className="p-2">{STATUS_LABELS[loadStatus(l)]}</td><td className="p-2"><div className="flex flex-wrap gap-2"><button type="button" className={button} onClick={()=>setDetail(l)}>Detalhes</button><button type="button" className={button} onClick={()=>exportLoad(l,true)}>PDF</button><button type="button" className={button} onClick={()=>exportLoad(l,false)}>Excel</button>{!reportOnly&&canEdit&&!l.committed&&l.deliveryMode!=='legacy'&&<button type="button" className={button} disabled={busy} onClick={()=>void cancel(l)}>Cancelar carga</button>}{!reportOnly&&canEdit&&!l.committed&&l.deliveryMode==='direct'&&<button type="button" className={button} disabled={busy} onClick={async()=>{if(!window.confirm(`Confirmar baixa da carga ${l.loadNumber}?`))return;setBusy(true);try{await dispatch(l);bumpRevision();await reload();}catch(e){notify('error',e instanceof Error?e.message:'Erro na saída direta.');}finally{setBusy(false);}}}>Confirmar saída direta</button>}</div></td></tr>;})}</tbody></table>{!matchedLoads.length&&<p className="p-4 text-sm text-slate-600">Nenhuma carga corresponde aos filtros aplicados. Ajuste os critérios ou limpe os filtros.</p>}</div>
  </section>}
  {detail&&<section className="bg-white border border-slate-200 rounded-xl p-4 space-y-3" aria-label="Relatório detalhado da carga"><div className="flex justify-between gap-3"><h2 className="font-bold">Carga {detail.loadNumber} · {LOAD_REPORT_LABELS[reportType]}{detail.truckPlate?` · Placa ${detail.truckPlate}`:''}</h2><button type="button" className={button} onClick={()=>setDetail(null)}>Fechar detalhes</button></div>
   {reportType==='products'?<ProductTotals items={detail.items} catalog={catalog}/>:detail.invoices.map(i=><div className="border-b py-2 space-y-2" key={i.invoiceKey}><strong>NF {i.invoiceNumber}</strong> · Emissão: {formatDateBR(i.issueDate)}<p>{i.recipientName} · {i.recipientDoc}</p><p>{i.recipientAddress||'Endereço não informado no XML'}</p>{<ProductTotals items={itemsForReport(detail,i)} catalog={catalog}/>}</div>)}
  </section>}

  {filterOpen&&<div className="fixed inset-0 z-[70] bg-slate-950/50 p-2 sm:p-5 flex items-center justify-center" onMouseDown={e=>{if(e.target===e.currentTarget)closeFilters();}}><div role="dialog" aria-modal="true" aria-label="Filtros de notas e cargas" className="w-full max-w-4xl max-h-[94vh] flex flex-col bg-white rounded-xl shadow-xl border border-slate-200">
   <header className="p-4 border-b flex items-center justify-between gap-3"><div><h2 className="font-bold text-lg">Filtros de notas e cargas</h2><p className="text-xs text-slate-600">Combine grupos de filtros. Dentro de cada lista, qualquer opção marcada pode corresponder.</p></div><button type="button" className={button} aria-label="Fechar filtros" onClick={closeFilters}>Fechar ×</button></header>
   <form className="flex flex-col min-h-0" onSubmit={e=>{e.preventDefault();void runSearch(working);}}><div className="p-4 space-y-5 overflow-y-auto">
    <fieldset className="space-y-2"><legend className="font-semibold text-sm">Onde pesquisar</legend><div className="flex flex-wrap gap-4">{([['all','Notas disponíveis e cargas montadas'],['available','Somente notas disponíveis'],['loads','Somente cargas montadas']] as const).map(([value,label])=><label key={value} className="text-sm flex items-center gap-2"><input type="radio" name={`${prefix}-kind`} checked={working.kind===value} onChange={()=>setWorking(f=>({...f,kind:value}))}/>{label}</label>)}</div></fieldset>
    <fieldset className="space-y-2"><legend className="font-semibold text-sm">Destinatários</legend><label className="block text-xs font-medium" htmlFor={`${prefix}-destination-text`}>Buscar destinatário por nome ou CNPJ<input ref={destinationInput} id={`${prefix}-destination-text`} className={`${input} mt-1`} value={working.destinationText} onChange={e=>setWorking(f=>({...f,destinationText:e.target.value}))} placeholder="Digite o nome ou CNPJ; você também pode marcar vários abaixo"/></label><p className="text-xs text-slate-500">Sem marcar opções, o texto digitado será usado na pesquisa. Ao marcar destinatários, a pesquisa considera os selecionados.</p><div className="max-h-40 overflow-y-auto border rounded-lg p-2 space-y-1">{destinationChoices.map(d=><label key={d.key} className="flex items-start gap-2 px-2 py-1 text-sm hover:bg-slate-50"><input type="checkbox" className="mt-1" aria-label={`Selecionar destinatário ${d.key}`} checked={working.destinations.includes(d.key)} onChange={()=>toggle('destinations',d.key)}/><span>{d.name}<span className="block text-xs text-slate-500">{d.doc}</span></span></label>)}{!destinationChoices.length&&<p className="text-xs p-2 text-slate-600">Nenhum destinatário na lista para esse texto. Você pode aplicar a busca digitada mesmo assim.</p>}</div>{working.destinations.length>0&&<p className="text-xs text-blue-800">{working.destinations.length} destinatário(s) marcado(s). <button type="button" className="underline" onClick={()=>setWorking(f=>({...f,destinations:[]}))}>Desmarcar todos</button></p>}</fieldset>
    <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">{field('query','Busca geral','text','Nome, documento, nota, carga, placa ou produto')}{field('invoiceNumbers','Números de notas fiscais','text','Uma ou várias notas, separadas por vírgula')}{field('accessKey','Chave de acesso da NF','text','Chave completa ou parte dela')}{field('product','Produto, código ou EAN','text','Nome do produto ou código')}</div>
    <fieldset><legend className="font-semibold text-sm mb-2">Datas de importação dos XMLs</legend><div className="grid grid-cols-2 gap-3">{field('importStart','Importado de','date')}{field('importEnd','Importado até','date')}</div></fieldset>
    <fieldset><legend className="font-semibold text-sm mb-2">Datas de emissão das notas</legend><div className="grid grid-cols-2 gap-3">{field('issueStart','Emitido de','date')}{field('issueEnd','Emitido até','date')}</div></fieldset>
    <fieldset><legend className="font-semibold text-sm mb-2">Dados das cargas montadas</legend><p className="text-xs text-slate-500 mb-2">Número, placa, período de montagem e quantidade de notas aplicam-se às cargas já montadas.</p><div className="grid grid-cols-1 sm:grid-cols-2 gap-3">{field('loadNumber','Número da carga','text','Número completo ou parte dele')}{field('truckPlate','Placa do caminhão','text','Placa completa ou parte dela')}{field('loadStart','Montado de','date')}{field('loadEnd','Montado até','date')}{field('minInvoices','Quantidade mínima de notas por carga','number')}{field('maxInvoices','Quantidade máxima de notas por carga','number')}<label className="block text-xs font-medium">Informação de placa<select aria-label="Informação de placa" className={`${input} mt-1`} value={working.platePresence} onChange={e=>setWorking(f=>({...f,platePresence:e.target.value as LoadFilters['platePresence']}))}><option value="any">Com ou sem placa</option><option value="yes">Somente com placa informada</option><option value="no">Somente sem placa informada</option></select></label></div></fieldset>
    <div className="grid grid-cols-1 sm:grid-cols-2 gap-4"><fieldset className="space-y-2"><legend className="font-semibold text-sm">Modalidades</legend>{Object.entries(MODE_LABELS).map(([key,label])=><label key={key} className="flex gap-2 text-sm"><input type="checkbox" checked={working.modes.includes(key)} onChange={()=>toggle('modes',key)}/>{label}</label>)}</fieldset><fieldset className="space-y-2"><legend className="font-semibold text-sm">Situações</legend>{Object.entries(STATUS_LABELS).map(([key,label])=><label key={key} className="flex gap-2 text-sm"><input type="checkbox" checked={working.statuses.includes(key)} onChange={()=>toggle('statuses',key)}/>{label}</label>)}</fieldset></div>
    <label className="block text-xs font-medium">Ordenar resultados<select aria-label="Ordenar resultados" className={`${input} mt-1`} value={working.order} onChange={e=>setWorking(f=>({...f,order:e.target.value as LoadFilters['order']}))}><option value="newest">Mais recentes primeiro</option><option value="oldest">Mais antigos primeiro</option><option value="destination">Destinatário de A a Z</option><option value="invoice">Número da nota fiscal</option></select></label>
    {filterError&&<p role="alert" className="text-sm text-red-800 bg-red-50 rounded p-3">{filterError}</p>}
   </div><footer className="p-4 border-t flex flex-wrap gap-2 justify-end bg-slate-50 rounded-b-xl"><button type="button" className={button} onClick={()=>{setWorking(emptyLoadFilters());setFilterError('');}}>Limpar campos</button><button type="button" className={button} onClick={closeFilters}>Cancelar</button><button type="submit" className={primary} disabled={loading}>{loading?'Pesquisando…':'Aplicar filtros e pesquisar'}</button></footer></form>
  </div></div>}
 </div>;
}

function ProductTotals({items,catalog}:{items:MountedLoad['items'];catalog:Map<string,StockSummaryItem>}){
 return <div className="overflow-x-auto"><table className="text-sm w-full"><thead><tr className="text-left">{['Código','Produto','Quantidade total','Caixas','Observação','VALOR/UN.','VALOR/CX','TOTAL DA QUANTIDADE','VALOR ESTOQUE ATUAL'].map(h=><th className="p-2" key={h}>{h}</th>)}</tr></thead><tbody>{productsForReport(items).map((r,i)=>{const v=priceLoadProduct(r,catalog);return <tr key={i} className="border-b"><td className="p-2">{r.code}</td><td className="p-2">{r.product}</td><td className="p-2">{formatQty(r.qty)} {r.unit}</td><td className="p-2">{r.boxes===undefined?'—':formatQty(r.boxes)}</td><td className="p-2 text-xs">{r.warning}</td><td className="p-2">{formatPrice(v.catalogUnitPrice)}</td><td className="p-2">{formatMoney(v.catalogBoxPrice)}</td><td className="p-2">{formatMoney(v.quantityValue)}</td><td className="p-2">{formatMoney(v.currentStockValue)}</td></tr>;})}</tbody></table></div>;
}
