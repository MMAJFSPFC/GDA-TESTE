export interface LoadInvoice {
  invoiceKey:string; invoiceNumber:string; issueDate:string; recipientName:string; recipientDoc:string;
  recipientAddress?:string; accessKey:string; addedAt?:string; importedAt?:string;
}
export interface LoadItem {
  nfConvertedUnits?:number;nfConvertedQty?:number;qtyPerBox?:number;entryUnit?:string;stockUnit?:string;
  productName?:string; xmlDescription?:string; xmlQty:number; xmlUnit:string;
  productId?:string; ean?:string; entryCode?:string; exitCode?:string; xmlProductCode?:string;
  invoiceKey?:string; accessKey?:string; invoiceNumber?:string;
}
export interface AvailableInvoice {id:string;createdAt:string;alreadyDispatched?:boolean;invoice:LoadInvoice;items:LoadItem[]}
export interface MountedLoad {id:string;loadNumber:string;truckPlate?:string;deliveryMode?:string;committed:boolean;status:string;invoices:LoadInvoice[];items:LoadItem[];createdAt:string;committedAt:string;legacy?:boolean}
export interface LoadFilters {
  query:string; kind:'all'|'available'|'loads'; destinationText:string; destinations:string[]; invoiceNumbers:string; accessKey:string;
  importStart:string;importEnd:string;issueStart:string;issueEnd:string;loadStart:string;loadEnd:string;
  loadNumber:string;truckPlate:string;platePresence:'any'|'yes'|'no';product:string;
  modes:string[];statuses:string[];minInvoices:string;maxInvoices:string;order:'newest'|'oldest'|'destination'|'invoice';
}
export const emptyLoadFilters=():LoadFilters=>({query:'',kind:'all',destinationText:'',destinations:[],invoiceNumbers:'',accessKey:'',importStart:'',importEnd:'',issueStart:'',issueEnd:'',loadStart:'',loadEnd:'',loadNumber:'',truckPlate:'',platePresence:'any',product:'',modes:[],statuses:[],minInvoices:'',maxInvoices:'',order:'newest'});
export const normalizeSearch=(value:unknown)=>String(value||'').normalize('NFD').replace(/[\u0300-\u036f]/g,'').toLowerCase().replace(/[^a-z0-9]+/g,'');
const contains=(value:unknown,query:string)=>!query.trim()||normalizeSearch(value).includes(normalizeSearch(query));
export const destinationKey=(i:LoadInvoice)=>normalizeSearch(i.recipientDoc||i.recipientName);
export function importDay(timestamp:string){const date=new Date(timestamp);if(!timestamp||!Number.isFinite(date.getTime()))return '';const p=new Intl.DateTimeFormat('en-CA',{timeZone:'America/Sao_Paulo',year:'numeric',month:'2-digit',day:'2-digit'}).formatToParts(date);return ['year','month','day'].map(k=>p.find(v=>v.type===k)?.value||'').join('-');}
function inPeriod(date:string,start:string,end:string){return (!start&&!end)||Boolean(date&&(!start||date>=start)&&(!end||date<=end));}
export function validateLoadFilters(f:LoadFilters):string {
  for(const [start,end,label] of [[f.importStart,f.importEnd,'importação'],[f.issueStart,f.issueEnd,'emissão'],[f.loadStart,f.loadEnd,'montagem']])if(start&&end&&start>end)return `O início do período de ${label} deve ser anterior ou igual ao fim.`;
  for(const v of [f.minInvoices,f.maxInvoices])if(v&&(!/^\d+$/.test(v)||Number(v)<1))return 'A quantidade de notas deve ser um número inteiro maior que zero.';
  if(f.minInvoices&&f.maxInvoices&&Number(f.minInvoices)>Number(f.maxInvoices))return 'A quantidade mínima de notas deve ser menor ou igual à máxima.';
  return '';
}
const itemMatches=(items:LoadItem[],query:string)=>!query.trim()||items.some(it=>contains([it.productName,it.xmlDescription,it.ean,it.entryCode,it.exitCode,it.xmlProductCode].join(' '),query));
function itemsForInvoice(load:MountedLoad,inv:LoadInvoice){return load.items.filter(it=>it.invoiceKey===inv.invoiceKey||Boolean(inv.accessKey&&it.accessKey===inv.accessKey)||Boolean(inv.invoiceNumber&&it.invoiceNumber===inv.invoiceNumber)||(!it.invoiceKey&&!it.accessKey&&!it.invoiceNumber&&load.invoices.length===1));}
function invoiceMatches(inv:LoadInvoice,createdAt:string,items:LoadItem[],f:LoadFilters,load?:MountedLoad){
  if(f.destinations.length&&!f.destinations.includes(destinationKey(inv)))return false;
  if(!f.destinations.length&&!contains(`${inv.recipientName} ${inv.recipientDoc}`,f.destinationText))return false;
  const numbers=f.invoiceNumbers.split(/[,;\n]+/).map(s=>s.trim()).filter(Boolean);
  if(numbers.length&&!numbers.some(n=>normalizeSearch(inv.invoiceNumber)===normalizeSearch(n)))return false;
  if(!contains(inv.accessKey,f.accessKey))return false;
  if(!inPeriod(importDay(inv.addedAt||inv.importedAt||createdAt),f.importStart,f.importEnd))return false;
  if(!inPeriod(String(inv.issueDate||'').slice(0,10),f.issueStart,f.issueEnd))return false;
  if(!itemMatches(items,f.product))return false;
  return contains([inv.invoiceNumber,inv.accessKey,inv.recipientName,inv.recipientDoc,inv.recipientAddress,load?.loadNumber,load?.truckPlate,...items.flatMap(i=>[i.productName,i.xmlDescription,i.ean,i.exitCode,i.entryCode,i.xmlProductCode])].join(' '),f.query);
}
export function availableMatches(d:AvailableInvoice,f:LoadFilters){
  if(f.kind==='loads'||f.loadNumber||f.truckPlate||f.platePresence==='yes'||f.loadStart||f.loadEnd||f.minInvoices||f.maxInvoices)return false;
  const status=d.alreadyDispatched?'dispatched':'available';
  if(f.statuses.length&&!f.statuses.includes(status))return false;
  if(f.modes.length&&!f.modes.includes(d.alreadyDispatched?'direct':'conference'))return false;
  return invoiceMatches(d.invoice,d.createdAt,d.items,f);
}
export function loadStatus(l:MountedLoad){return l.status==='CONTÉM ESTORNOS'?'reversed':l.committed?'dispatched':l.deliveryMode==='direct'?'direct_pending':'conference_pending';}
export function loadMode(l:MountedLoad){return l.legacy||l.deliveryMode==='legacy'?'legacy':l.deliveryMode==='direct'?'direct':'conference';}
export function matchingLoadInvoices(l:MountedLoad,f:LoadFilters){
  if(f.kind==='available'||!contains(l.loadNumber,f.loadNumber)||!contains(l.truckPlate,f.truckPlate))return [];
  if((f.platePresence==='yes'&&!l.truckPlate)||(f.platePresence==='no'&&l.truckPlate))return [];
  if(!inPeriod(importDay(l.createdAt),f.loadStart,f.loadEnd))return [];
  if((f.minInvoices&&l.invoices.length<Number(f.minInvoices))||(f.maxInvoices&&l.invoices.length>Number(f.maxInvoices)))return [];
  if(f.statuses.length&&!f.statuses.includes(loadStatus(l)))return [];
  if(f.modes.length&&!f.modes.includes(loadMode(l)))return [];
  return l.invoices.filter(i=>invoiceMatches(i,l.createdAt,itemsForInvoice(l,i),f,l));
}
export function sortAvailable(rows:AvailableInvoice[],order:LoadFilters['order']){return [...rows].sort((a,b)=>order==='destination'?a.invoice.recipientName.localeCompare(b.invoice.recipientName,'pt-BR'):order==='invoice'?a.invoice.invoiceNumber.localeCompare(b.invoice.invoiceNumber,'pt-BR',{numeric:true}):order==='oldest'?a.createdAt.localeCompare(b.createdAt):b.createdAt.localeCompare(a.createdAt));}
export function sortLoads(rows:MountedLoad[],order:LoadFilters['order']){return [...rows].sort((a,b)=>order==='destination'?(a.invoices[0]?.recipientName||'').localeCompare(b.invoices[0]?.recipientName||'','pt-BR'):order==='invoice'?(a.invoices[0]?.invoiceNumber||'').localeCompare(b.invoices[0]?.invoiceNumber||'','pt-BR',{numeric:true}):order==='oldest'?a.createdAt.localeCompare(b.createdAt):b.createdAt.localeCompare(a.createdAt));}
export const STATUS_LABELS:Record<string,string>={available:'Aguardando montagem e baixa',dispatched:'Saída já confirmada',conference_pending:'Carga pendente de conferência',direct_pending:'Carga com saída direta pendente',reversed:'Carga contém estornos'};
export const MODE_LABELS:Record<string,string>={conference:'Com conferência',direct:'Sem conferência',legacy:'Registro anterior / legado'};
