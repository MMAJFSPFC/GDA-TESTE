import 'dotenv/config';
import { readFileSync, writeFileSync } from 'node:fs';
import crypto from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { pool, ensureSchema, WRITE_LOCK } from '../server/postgresDocumentStore.ts';
import { COLLECTIONS } from '../server/database.ts';
import type { PoolClient } from 'pg';

export type Backup = { exportedAt: string; exportedBy?: string; collections: Record<string, Array<{docId: string; data: Record<string, unknown>}>> };
export function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if (value !== null && typeof value === 'object') return `{${Object.entries(value).sort(([a],[b]) => a < b ? -1 : a > b ? 1 : 0).map(([k,v]) => `${JSON.stringify(k)}:${canonical(v)}`).join(',')}}`;
  return JSON.stringify(value);
}
export function validateBackup(input: unknown): Backup {
  if (!input || typeof input !== 'object') throw new Error('Backup inválido.');
  const b = input as Backup;
  if (!b.exportedAt || !Number.isFinite(Date.parse(b.exportedAt)) || !b.collections || typeof b.collections !== 'object' || Array.isArray(b.collections)) throw new Error('Metadados do backup inválidos.');
  for (const name of Object.values(COLLECTIONS).filter(n => n !== COLLECTIONS.sessions && n !== COLLECTIONS.loadInvoices)) {
    if (!Array.isArray(b.collections[name])) throw new Error(`Coleção ausente: ${name}`);
  }
  if (Object.hasOwn(b.collections, 'sessions')) throw new Error('Sessões de acesso não devem ser importadas.');
  for (const [name, docs] of Object.entries(b.collections)) {
    if (!name || name.includes('/') || name.includes('\0') || !Array.isArray(docs)) throw new Error('Coleção inválida.');
    const seen = new Set<string>();
    for (const doc of docs) {
      if (!doc || typeof doc.docId !== 'string' || !doc.docId || doc.docId.includes('/') || doc.docId.includes('\0') || !doc.data || typeof doc.data !== 'object' || Array.isArray(doc.data)) throw new Error(`Documento inválido em ${name}.`);
      if (seen.has(doc.docId)) throw new Error(`ID duplicado em ${name}.`);
      seen.add(doc.docId);
    }
  }
  const users = b.collections.users;
  if (!users.some(u => u.data.active && u.data.role === 'admin')) throw new Error('Backup sem administrador ativo.');
  if (users.some(u => !/^[a-f0-9]{32}:[a-f0-9]{128}$/i.test(String(u.data.passwordHash || '')))) throw new Error('Hash de senha inválido. Nenhuma senha será substituída.');
  return b;
}
export async function verifyBackup(client: PoolClient, b: Backup): Promise<Record<string, number>> {
  const counts: Record<string, number> = {};
  const actualNames = (await client.query("SELECT name FROM gda_collections WHERE name <> 'sessions' ORDER BY name")).rows.map(r => r.name);
  if (canonical(actualNames) !== canonical(Object.keys(b.collections).sort())) throw new Error('Lista de coleções diverge do backup.');
  for (const [name, docs] of Object.entries(b.collections)) {
    const rows = (await client.query('SELECT doc_id,data FROM gda_documents WHERE collection=$1', [name])).rows;
    if (rows.length !== docs.length) throw new Error(`Contagem divergente em ${name}.`);
    const byId = new Map(rows.map(r => [r.doc_id, r.data]));
    for (const doc of docs) if (!byId.has(doc.docId) || canonical(byId.get(doc.docId)) !== canonical(doc.data)) throw new Error(`Conteúdo divergente em ${name}.`);
    counts[name] = rows.length;
  }
  return counts;
}
export async function importBackup(b: Backup, sha256: string): Promise<Record<string, number>> {
  validateBackup(b);
  await ensureSchema();
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query('SELECT pg_advisory_xact_lock($1)', [WRITE_LOCK]);
    const count = await client.query('SELECT count(*)::int AS n FROM gda_documents');
    if (count.rows[0].n !== 0) throw new Error('Banco contém dados. Importação recusada: use uma instância/volume novo; não apague a base atual.');
    for (const [name, docs] of Object.entries(b.collections)) {
      await client.query('INSERT INTO gda_collections(name) VALUES($1) ON CONFLICT DO NOTHING', [name]);
      for (let offset = 0; offset < docs.length; offset += 200) {
        const chunk = docs.slice(offset, offset + 200);
        await client.query(`INSERT INTO gda_documents(collection,doc_id,data)
          SELECT $1, d->>'docId', d->'data' FROM jsonb_array_elements($2::jsonb) AS d`, [name, JSON.stringify(chunk)]);
      }
    }
    const counts = await verifyBackup(client, b);
    await client.query('INSERT INTO gda_migration_log(source_exported_at,source_sha256,document_count,verified) VALUES($1,$2,$3,true)', [b.exportedAt, sha256, Object.values(counts).reduce((a,b) => a+b,0)]);
    await client.query('COMMIT');
    return counts;
  } catch(err) { await client.query('ROLLBACK'); throw err; }
  finally { client.release(); }
}
export async function main(): Promise<void> {
  const [action, file] = process.argv.slice(2);
  try {
    if (action === 'schema') { await ensureSchema(); console.log('Schema PostgreSQL pronto.'); return; }
    if (!file) throw new Error('Informe o caminho do arquivo JSON.');
    if (action === 'import' || action === 'verify') {
      const bytes = readFileSync(file);
      const b = validateBackup(JSON.parse(bytes.toString('utf8')));
      let counts: Record<string, number>;
      if (action === 'import') counts = await importBackup(b, crypto.createHash('sha256').update(bytes).digest('hex'));
      else {
        const client = await pool.connect();
        try {
          await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
          counts = await verifyBackup(client, b);
          await client.query('COMMIT');
        } catch (err) { await client.query('ROLLBACK'); throw err; } finally { client.release(); }
      }
      console.log(JSON.stringify({ok:true, action, documents:Object.values(counts).reduce((a,b)=>a+b,0), collections:counts, passwords:'hashes preservados; sem senhas em texto'},null,2));
    } else if (action === 'export') {
      const client = await pool.connect();
      const backup: Backup = { exportedAt: new Date().toISOString(), exportedBy: 'vps-admin', collections: {} };
      try {
        await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
        const names = (await client.query("SELECT name FROM gda_collections WHERE name <> 'sessions' ORDER BY name")).rows;
        for (const {name} of names) backup.collections[name] = (await client.query('SELECT doc_id,data FROM gda_documents WHERE collection=$1 ORDER BY doc_id',[name])).rows.map(r => ({docId:r.doc_id,data:r.data}));
        await client.query('COMMIT');
      } catch(err) { await client.query('ROLLBACK'); throw err; } finally { client.release(); }
      writeFileSync(file, JSON.stringify(backup), {mode:0o600,flag:'wx'});
      console.log('Backup criado. Arquivo existente nunca é sobrescrito.');
    } else throw new Error('Ação inválida: import, verify, export ou schema.');
  } finally { await pool.end(); }
}
if (import.meta.url === pathToFileURL(process.argv[1] || '').href) main().catch(err => {
  console.error('Operação interrompida:', err.message); process.exitCode=1;
});
