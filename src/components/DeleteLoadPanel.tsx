import React,{useEffect,useState} from 'react';
import {apiFetch} from '../utils/api';
import {useAuth} from '../context/AuthContext';
import {normalizeSearch,type MountedLoad} from '../utils/loadSearch';
export function DeleteLoadPanel(){
 const {notify,bumpRevision,dataRevision}=useAuth();
 const [loads,setLoads]=useState<MountedLoad[]>([]),[query,setQuery]=useState(''),[selected,setSelected]=useState(''),[busy,setBusy]=useState(false),[loading,setLoading]=useState(true),[error,setError]=useState('');
 useEffect(()=>{let live=true;setLoading(true);setError('');apiFetch<{loads:MountedLoad[]}>('/api/loads').then(r=>{if(live){setLoads(r.loads);setSelected('');}}).catch(e=>{if(live)setError(e.message);}).finally(()=>{if(live)setLoading(false);});return()=>{live=false;};},[dataRevision]);
 const filtered=loads.filter(l=>normalizeSearch([l.loadNumber,...l.invoices.flatMap(i=>[i.invoiceNumber,i.recipientName,i.recipientDoc])].join(' ')).includes(normalizeSearch(query)));
 const target=loads.find(l=>l.id===selected);
 async function remove(){
  if(!target||!window.confirm(`Excluir a montagem da carga ${target.loadNumber} e liberar suas ${target.invoices.length} nota(s)? As movimentações de estoque já realizadas serão preservadas.`))return;
  setBusy(true);
  try{await apiFetch(`/api/loads/${encodeURIComponent(target.id)}`,{method:'DELETE'});setSelected('');bumpRevision();notify('success','Montagem excluída. Notas disponíveis para nova carga; baixas de estoque preservadas.');}
  catch(e){notify('error',e instanceof Error?e.message:'Erro ao excluir montagem.');}finally{setBusy(false);}
 }
 return <section className="bg-white border rounded-lg p-5 space-y-4"><h2 className="font-bold">Exclusão de carga</h2><p className="text-sm text-slate-600">Selecione a montagem que deseja excluir. As notas ficam sem carga e voltam à montagem. Saídas já confirmadas mantêm a baixa; remontar essas notas não baixa o estoque novamente. As leituras e os vínculos anteriores ficam registrados na auditoria.</p><label className="block text-sm">Filtrar carga, nota ou destinatário<input aria-label="Filtrar cargas para exclusão" disabled={busy} className="border rounded px-3 py-2 w-full mt-1" value={query} onChange={e=>{setQuery(e.target.value);setSelected('');}} placeholder="Digite o número da carga, nota, nome ou CNPJ"/></label>{error&&<p role="alert" className="text-red-700">{error}</p>}<div className="max-h-96 overflow-auto"><table className="w-full text-sm"><thead><tr className="text-left"><th>Selecionar</th><th>Carga</th><th>Notas</th><th>Destinatários</th><th>Estoque</th></tr></thead><tbody>{filtered.map(l=><tr key={l.id} className="border-b"><td className="p-2"><input aria-label={`Selecionar carga ${l.loadNumber}`} type="radio" name="delete-load" disabled={busy||loading} checked={selected===l.id} onChange={()=>setSelected(l.id)}/></td><td>{l.loadNumber}</td><td>{l.invoices.map(i=>i.invoiceNumber).join(', ')}</td><td>{[...new Set(l.invoices.map(i=>i.recipientName))].join(', ')}</td><td>{l.committed?'Baixa confirmada':'Baixa pendente ou parcial'}</td></tr>)}</tbody></table>{loading?<p role="status">Carregando cargas…</p>:!filtered.length&&<p className="py-3">Nenhuma carga encontrada.</p>}</div><button type="button" disabled={busy||loading||!target} onClick={()=>void remove()} className="text-white bg-red-700 rounded px-4 py-2 disabled:opacity-50">{busy?'Excluindo…':'Excluir carga selecionada'}</button></section>;
}
