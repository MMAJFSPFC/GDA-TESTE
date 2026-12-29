import 'dotenv/config';
import { Pool, type PoolClient } from 'pg';
import crypto from 'node:crypto';
import { readFileSync } from 'node:fs';

// PostgreSQL JSONB preserves original fields, document IDs and historical values.
// This is a small application-local repository, not a Firestore emulator.
export type DocumentData = Record<string, any>;
export type WhereFilterOp = '==' | '>' | '>=' | '<' | '<=' | 'array-contains';
type Executor = Pick<Pool, 'query'> | PoolClient;
type Operation = { kind: 'set' | 'update' | 'delete'; ref: DocumentReference; data?: DocumentData; merge?: boolean };
const WRITE_LOCK = 719402811;
const password = process.env.PG_PASSWORD_FILE
  ? readFileSync(process.env.PG_PASSWORD_FILE, 'utf8').trim()
  : process.env.PGPASSWORD;
export const pool = new Pool({
  ...(process.env.DATABASE_URL ? { connectionString: process.env.DATABASE_URL } : {}),
  ...(password ? { password } : {}),
  max: Number(process.env.PG_POOL_MAX || 8),
  connectionTimeoutMillis: 10000,
  idleTimeoutMillis: 30000,
  statement_timeout: 120000,
  application_name: 'gda-vps',
});
pool.on('error', err => console.error('Conexão PostgreSQL indisponível:', (err as {code?:string}).code || 'DATABASE_ERROR'));

export async function ensureSchema(): Promise<void> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query('SELECT pg_advisory_xact_lock($1)', [WRITE_LOCK]);
    await client.query(`
      CREATE TABLE IF NOT EXISTS gda_collections (name text PRIMARY KEY);
      CREATE TABLE IF NOT EXISTS gda_documents (
        collection text NOT NULL REFERENCES gda_collections(name),
        doc_id text NOT NULL,
        data jsonb NOT NULL CHECK (jsonb_typeof(data) = 'object'),
        PRIMARY KEY (collection, doc_id)
      );
      CREATE INDEX IF NOT EXISTS gda_documents_data_gin ON gda_documents USING gin (data jsonb_path_ops);
      CREATE TABLE IF NOT EXISTS gda_migration_log (
        id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
        imported_at timestamptz NOT NULL DEFAULT now(),
        source_exported_at text NOT NULL,
        source_sha256 text NOT NULL,
        document_count integer NOT NULL,
        verified boolean NOT NULL
      );
    `);
    const fields = ['productId', 'positionCode', 'userId', 'clientRequestId', 'xmlImportId', 'stockPool',
      'createdAt', 'timestamp', 'startedAt', 'importedAt', 'entryDate', 'exitDate', 'remainingQtyBoxes'];
    for (const field of fields) {
      // Identifiers here are fixed constants, never user input.
      await client.query(`CREATE INDEX IF NOT EXISTS gda_field_${field.toLowerCase()} ON gda_documents (collection, (data #> '{${field}}'))`);
    }
    await client.query('COMMIT');
  } catch (err) { await client.query('ROLLBACK'); throw err; }
  finally { client.release(); }
}

function validName(name: string): string {
  if (typeof name !== 'string' || !name || name.includes('/') || name.includes('\0')) throw new Error('Identificador inválido.');
  return name;
}
function json(data: unknown): string {
  if (!data || typeof data !== 'object' || Array.isArray(data)) throw new Error('Documento inválido.');
  return JSON.stringify(data, (_key, value) => {
    if (value === undefined || (typeof value === 'number' && !Number.isFinite(value))) throw new Error('Valor não serializável.');
    return value;
  });
}
function mergeMaps(base: DocumentData, patch: DocumentData): DocumentData {
  const result = structuredClone(base);
  for (const [key, value] of Object.entries(patch)) {
    if (['__proto__', 'constructor', 'prototype'].includes(key)) throw new Error('Campo inválido.');
    if (value && typeof value === 'object' && !Array.isArray(value) && Object.keys(value).length) {
      const previous = result[key];
      result[key] = mergeMaps(previous && typeof previous === 'object' && !Array.isArray(previous) ? previous : {}, value);
    } else result[key] = structuredClone(value);
  }
  return result;
}
function updateFields(base: DocumentData, patch: DocumentData): DocumentData {
  const result = structuredClone(base);
  for (const [key, value] of Object.entries(patch)) {
    const parts = key.split('.');
    if (parts.some(p => !p || ['__proto__', 'constructor', 'prototype'].includes(p))) throw new Error('Campo inválido.');
    let node = result;
    for (const part of parts.slice(0, -1)) {
      if (!node[part] || typeof node[part] !== 'object' || Array.isArray(node[part])) node[part] = {};
      node = node[part];
    }
    node[parts.at(-1)!] = structuredClone(value);
  }
  return result;
}

export class DocumentSnapshot {
  constructor(public readonly ref: DocumentReference, private readonly value: DocumentData | undefined) {}
  get id(): string { return this.ref.id; }
  get exists(): boolean { return this.value !== undefined; }
  data(): DocumentData | undefined { return this.value === undefined ? undefined : structuredClone(this.value); }
}
export class QueryDocumentSnapshot extends DocumentSnapshot {
  override data(): DocumentData { return super.data()!; }
}
export class QuerySnapshot {
  constructor(public readonly docs: QueryDocumentSnapshot[]) {}
  get empty(): boolean { return this.docs.length === 0; }
  get size(): number { return this.docs.length; }
  forEach(fn: (doc: QueryDocumentSnapshot) => void): void { this.docs.forEach(fn); }
}

export class DocumentReference {
  constructor(public readonly collectionName: string, public readonly id: string) { validName(collectionName); validName(id); }
  get path(): string { return `${this.collectionName}/${this.id}`; }
  async read(executor: Executor): Promise<DocumentSnapshot> {
    const r = await executor.query('SELECT data FROM gda_documents WHERE collection=$1 AND doc_id=$2', [this.collectionName, this.id]);
    return new DocumentSnapshot(this, r.rows[0]?.data);
  }
  get(): Promise<DocumentSnapshot> { return this.read(pool); }
  async set(data: DocumentData, options?: { merge?: boolean }): Promise<void> {
    await store.runTransaction(async tx => { tx.set(this, data, options); });
  }
  async update(data: DocumentData): Promise<void> { await store.runTransaction(async tx => { tx.update(this, data); }); }
  async delete(): Promise<void> { await store.runTransaction(async tx => { tx.delete(this); }); }
}

type Filter = { field: string; op: WhereFilterOp; value: unknown };
type Ordering = { field: string; direction: 'asc' | 'desc' };
export class Query {
  constructor(public readonly collectionName: string, private filters: Filter[] = [],
    private ordering: Ordering[] = [], private take?: number, private fields?: string[]) { validName(collectionName); }
  where(field: string, op: WhereFilterOp, value: unknown): Query {
    if (!['==','>','>=','<','<=','array-contains'].includes(op) || value === undefined) throw new Error('Filtro inválido.');
    return new Query(this.collectionName, [...this.filters, { field, op, value }], this.ordering, this.take, this.fields);
  }
  orderBy(field: string, direction: 'asc' | 'desc' = 'asc'): Query {
    if (!['asc', 'desc'].includes(direction)) throw new Error('Ordenação inválida.');
    return new Query(this.collectionName, this.filters, [...this.ordering, { field, direction }], this.take, this.fields);
  }
  limit(n: number): Query {
    if (!Number.isSafeInteger(n) || n <= 0) throw new Error('Limite inválido.');
    return new Query(this.collectionName, this.filters, this.ordering, n, this.fields);
  }
  select(...fields: string[]): Query { return new Query(this.collectionName, this.filters, this.ordering, this.take, fields); }
  async read(executor: Executor): Promise<QuerySnapshot> {
    const values: unknown[] = [this.collectionName];
    const param = (value: unknown) => { values.push(value); return `$${values.length}`; };
    const clauses = ['collection=$1'];
    for (const f of this.filters) {
      const expression = `(data #> ${param(f.field.split('.'))}::text[])`;
      const value = `${param(JSON.stringify(f.value))}::jsonb`;
      if (f.op === 'array-contains') clauses.push(`jsonb_typeof(${expression})='array' AND ${expression} @> jsonb_build_array(${value})`);
      else {
        const op = f.op === '==' ? '=' : f.op;
        clauses.push(`${expression} ${op} ${value}`);
        if (op !== '=') clauses.push(`jsonb_typeof(${expression}) = jsonb_typeof(${value})`);
      }
    }
    const order = this.ordering.map(o => {
      const expr = `(data #> ${param(o.field.split('.'))}::text[])`;
      clauses.push(`${expr} IS NOT NULL`);
      return `${expr} ${o.direction.toUpperCase()}`;
    });
    order.push(`doc_id COLLATE "C" ${this.ordering.at(-1)?.direction === 'desc' ? 'DESC' : 'ASC'}`);
    const sql = `SELECT doc_id,data FROM gda_documents WHERE ${clauses.join(' AND ')} ORDER BY ${order.join(', ')}${this.take ? ` LIMIT ${param(this.take)}` : ''}`;
    const result = await executor.query(sql, values);
    return new QuerySnapshot(result.rows.map(row => {
      let data = row.data;
      if (this.fields) {
        data = {};
        for (const field of this.fields) if (Object.hasOwn(row.data, field)) data[field] = row.data[field];
      }
      return new QueryDocumentSnapshot(new DocumentReference(this.collectionName, row.doc_id), data);
    }));
  }
  get(): Promise<QuerySnapshot> { return this.read(pool); }
}
export class CollectionReference extends Query {
  doc(id: string = crypto.randomUUID()): DocumentReference { return new DocumentReference(this.collectionName, id); }
}

export class Transaction {
  private operations: Operation[] = [];
  private reads: Promise<unknown> = Promise.resolve();
  constructor(private client: PoolClient) {}
  get(ref: DocumentReference): Promise<DocumentSnapshot>;
  get(ref: Query): Promise<QuerySnapshot>;
  get(ref: DocumentReference | Query): Promise<DocumentSnapshot | QuerySnapshot> {
    const result = this.reads.then(async (): Promise<DocumentSnapshot | QuerySnapshot> => await ref.read(this.client));
    this.reads = result.catch(() => undefined);
    return result;
  }
  set(ref: DocumentReference, data: DocumentData, options?: { merge?: boolean }): this {
    json(data); this.operations.push({ kind: 'set', ref, data: structuredClone(data), merge: options?.merge }); return this;
  }
  update(ref: DocumentReference, data: DocumentData): this {
    json(data); this.operations.push({ kind: 'update', ref, data: structuredClone(data) }); return this;
  }
  delete(ref: DocumentReference): this { this.operations.push({ kind: 'delete', ref }); return this; }
  async flush(): Promise<void> {
    await this.reads;
    for (const op of this.operations) {
      const keys = [op.ref.collectionName, op.ref.id];
      if (op.kind === 'delete') { await this.client.query('DELETE FROM gda_documents WHERE collection=$1 AND doc_id=$2', keys); continue; }
      let data = op.data!;
      if (op.merge || op.kind === 'update') {
        const existing = await op.ref.read(this.client);
        if (op.kind === 'update' && !existing.exists) throw new Error('Documento não encontrado para atualização.');
        data = op.kind === 'update' ? updateFields(existing.data()!, data) : mergeMaps(existing.data() || {}, data);
      }
      await this.client.query('INSERT INTO gda_collections(name) VALUES($1) ON CONFLICT DO NOTHING', [keys[0]]);
      await this.client.query(`INSERT INTO gda_documents(collection,doc_id,data) VALUES($1,$2,$3::jsonb)
        ON CONFLICT(collection,doc_id) DO UPDATE SET data=excluded.data`, [...keys, json(data)]);
    }
  }
}
export class WriteBatch {
  private ops: Array<(tx: Transaction) => void> = [];
  set(ref: DocumentReference, data: DocumentData, options?: { merge?: boolean }): this {
    const copy = structuredClone(data); this.ops.push(tx => { tx.set(ref, copy, options); }); return this;
  }
  update(ref: DocumentReference, data: DocumentData): this {
    const copy = structuredClone(data); this.ops.push(tx => { tx.update(ref, copy); }); return this;
  }
  delete(ref: DocumentReference): this { this.ops.push(tx => { tx.delete(ref); }); return this; }
  async commit(): Promise<void> { await store.runTransaction(async tx => { for (const op of this.ops) op(tx); }); }
}
export const store = {
  collection(name: string): CollectionReference { return new CollectionReference(name); },
  batch(): WriteBatch { return new WriteBatch(); },
  async runTransaction<T>(fn: (tx: Transaction) => Promise<T>): Promise<T> {
    const client = await pool.connect();
    try {
      await client.query('BEGIN ISOLATION LEVEL READ COMMITTED');
      // All application mutations use this cross-process lock. Read/modify/write
      // operations, stock updates and idempotency checks cannot interleave.
      await client.query('SET LOCAL lock_timeout = \'30s\'');
      await client.query('SELECT pg_advisory_xact_lock($1)', [WRITE_LOCK]);
      const tx = new Transaction(client);
      const result = await fn(tx);
      await tx.flush();
      await client.query('COMMIT');
      return result;
    } catch (err) { await client.query('ROLLBACK'); throw err; }
    finally { client.release(); }
  },
};

// Migration tooling uses the same lock as the running application.
export { WRITE_LOCK };
