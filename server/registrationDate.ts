/** Operational dates use the instant the system saved the record, in Brasilia. */
export function registrationDate(timestamp: unknown, fallback = ''): string {
 const raw=String(timestamp||'');
 if(!raw)return fallback;
 const date=new Date(raw);
 if(!Number.isFinite(date.getTime()))return fallback;
 const parts=new Intl.DateTimeFormat('en-CA',{timeZone:'America/Sao_Paulo',year:'numeric',month:'2-digit',day:'2-digit'}).formatToParts(date);
 const part=(name:string)=>parts.find(p=>p.type===name)?.value||'';
 return `${part('year')}-${part('month')}-${part('day')}`;
}
