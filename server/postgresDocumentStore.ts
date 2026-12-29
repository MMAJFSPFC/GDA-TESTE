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
const hasPgConfig = Boolean(
  process.env.DATABASE_URL ||
  process.env.PGHOST ||
  process.env.PGDATABASE ||
  process.env.PGUSER ||
  process.env.PGPASSWORD ||
  process.env.PG_PASSWORD_FILE
);
export const isMemoryStore = !hasPgConfig && process.env.NODE_ENV !== 'production';

const memoryCollections = new Map<string, Map<string, DocumentData>>();
let memoryTxQueue: Promise<unknown> = Promise.resolve();
let memoryNoticeLogged = false;

function getMemoryCollection(name: string): Map<string, DocumentData> {
  let col = memoryCollections.get(name);
  if (!col) {
    col = new Map<string, DocumentData>();
    memoryCollections.set(name, col);
  }
  return col;
}

function getPathValue(doc: DocumentData, fieldPath: string): unknown {
  const parts = fieldPath.split('.');
  let current: unknown = doc;
  for (const part of parts) {
    if (current === null || current === undefined || typeof current !== 'object' || Array.isArray(current)) {
      return undefined;
    }
    if (!Object.hasOwn(current as Record<string, unknown>, part)) {
      return undefined;
    }
    current = (current as Record<string, unknown>)[part];
  }
  return current;
}

function jsonTypeOf(val: unknown): string {
  if (val === null) return 'null';
  if (Array.isArray(val)) return 'array';
  return typeof val;
}

function deepEqual(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (a === null || b === null || typeof a !== 'object' || typeof b !== 'object') return false;
  if (Array.isArray(a) !== Array.isArray(b)) return false;
  if (Array.isArray(a) && Array.isArray(b)) {
    if (a.length !== b.length) return false;
    return a.every((item, idx) => deepEqual(item, b[idx]));
  }
  const aKeys = Object.keys(a as Record<string, unknown>);
  const bKeys = Object.keys(b as Record<string, unknown>);
  if (aKeys.length !== bKeys.length) return false;
  return aKeys.every(
    (key) =>
      Object.hasOwn(b as Record<string, unknown>, key) &&
      deepEqual((a as Record<string, unknown>)[key], (b as Record<string, unknown>)[key])
  );
}

function compareJsonValues(a: unknown, b: unknown): number {
  if (typeof a === 'number' && typeof b === 'number') return a - b;
  if (typeof a === 'string' && typeof b === 'string') return a < b ? -1 : a > b ? 1 : 0;
  if (typeof a === 'boolean' && typeof b === 'boolean') return Number(a) - Number(b);
  const sa = JSON.stringify(a);
  const sb = JSON.stringify(b);
  return sa < sb ? -1 : sa > sb ? 1 : 0;
}

async function memoryQuery(sql: string, params?: unknown[]): Promise<{ rows: any[] }> {
  const trimmed = sql.trim();
  if (/^SELECT\s+1\b/i.test(trimmed)) {
    return { rows: [{ '?column?': 1 }] };
  }
  if (/^SELECT\s+doc_id,\s*data\s+FROM\s+gda_documents\s+WHERE\s+collection=\$1/i.test(trimmed)) {
    const colName = String(params?.[0] ?? '');
    const col = memoryCollections.get(colName);
    if (!col) return { rows: [] };
    const rows = [...col.entries()]
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .map(([doc_id, data]) => ({ doc_id, data: structuredClone(data) }));
    return { rows };
  }
  return { rows: [] };
}

function createMemoryPool(): Pool {
  const stub = {
    query: (sql: string, params?: unknown[]) => memoryQuery(sql, params),
    connect: async () => ({
      query: (sql: string, params?: unknown[]) => memoryQuery(sql, params),
      release: () => {},
    }),
    end: async () => {},
    on: () => stub,
  };
  return stub as unknown as Pool;
}

const password = process.env.PG_PASSWORD_FILE
  ? readFileSync(process.env.PG_PASSWORD_FILE, 'utf8').trim()
  : process.env.PGPASSWORD;
export const pool: Pool = isMemoryStore
  ? createMemoryPool()
  : new Pool({
      ...(process.env.DATABASE_URL ? { connectionString: process.env.DATABASE_URL } : {}),
      ...(password ? { password } : {}),
      max: Number(process.env.PG_POOL_MAX || 8),
      connectionTimeoutMillis: 10000,
      idleTimeoutMillis: 30000,
      statement_timeout: 120000,
      application_name: 'gda-vps',
    });
if (!isMemoryStore) {
  pool.on('error', err => console.error('Conexão PostgreSQL indisponível:', (err as {code?:string}).code || 'DATABASE_ERROR'));
}

export async function ensureSchema(): Promise<void> {
  if (isMemoryStore) {
    if (!memoryNoticeLogged) {
      memoryNoticeLogged = true;
      console.warn('[Dev] PostgreSQL não configurado — executando com armazenamento em memória local.');
    }
    return;
  }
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
    if (isMemoryStore) {
      const stored = memoryCollections.get(this.collectionName)?.get(this.id);
      return new DocumentSnapshot(this, stored === undefined ? undefined : structuredClone(stored));
    }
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
  private readFromMemory(): QuerySnapshot {
    const col = memoryCollections.get(this.collectionName);
    if (!col || col.size === 0) return new QuerySnapshot([]);
    let entries = [...col.entries()].filter(([, doc]) => {
      for (const f of this.filters) {
        const val = getPathValue(doc, f.field);
        if (f.op === 'array-contains') {
          if (!Array.isArray(val) || !val.some(el => deepEqual(el, f.value))) return false;
        } else if (f.op === '==') {
          if (val === undefined || !deepEqual(val, f.value)) return false;
        } else {
          if (val === undefined || jsonTypeOf(val) !== jsonTypeOf(f.value)) return false;
          const cmp = compareJsonValues(val, f.value);
          if (f.op === '>' && !(cmp > 0)) return false;
          if (f.op === '>=' && !(cmp >= 0)) return false;
          if (f.op === '<' && !(cmp < 0)) return false;
          if (f.op === '<=' && !(cmp <= 0)) return false;
        }
      }
      for (const o of this.ordering) {
        if (getPathValue(doc, o.field) === undefined) return false;
      }
      return true;
    });

    const idDir = this.ordering.at(-1)?.direction === 'desc' ? -1 : 1;
    entries.sort(([idA, docA], [idB, docB]) => {
      for (const o of this.ordering) {
        const cmp = compareJsonValues(getPathValue(docA, o.field), getPathValue(docB, o.field));
        if (cmp !== 0) return o.direction === 'desc' ? -cmp : cmp;
      }
      return idA < idB ? -idDir : idA > idB ? idDir : 0;
    });

    if (this.take !== undefined) entries = entries.slice(0, this.take);

    return new QuerySnapshot(entries.map(([docId, raw]) => {
      let data: DocumentData;
      if (this.fields) {
        data = {};
        for (const field of this.fields) if (Object.hasOwn(raw, field)) data[field] = structuredClone(raw[field]);
      } else {
        data = structuredClone(raw);
      }
      return new QueryDocumentSnapshot(new DocumentReference(this.collectionName, docId), data);
    }));
  }
  async read(executor: Executor): Promise<QuerySnapshot> {
    if (isMemoryStore) return this.readFromMemory();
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
    if (isMemoryStore) {
      // Validate and stage all mutations before committing so any failure leaves memory untouched.
      const staged = new Map<string, DocumentData | null>();
      const readCurrent = (ref: DocumentReference): DocumentData | undefined => {
        const key = `${ref.collectionName}\0${ref.id}`;
        if (staged.has(key)) {
          const val = staged.get(key);
          return val === null ? undefined : val;
        }
        return memoryCollections.get(ref.collectionName)?.get(ref.id);
      };
      for (const op of this.operations) {
        const key = `${op.ref.collectionName}\0${op.ref.id}`;
        if (op.kind === 'delete') {
          staged.set(key, null);
          continue;
        }
        let data = op.data!;
        if (op.merge || op.kind === 'update') {
          const existing = readCurrent(op.ref);
          if (op.kind === 'update' && existing === undefined) throw new Error('Documento não encontrado para atualização.');
          data = op.kind === 'update' ? updateFields(existing!, data) : mergeMaps(existing || {}, data);
        }
        const parsed = JSON.parse(json(data)) as DocumentData;
        staged.set(key, parsed);
      }
      for (const [key, value] of staged.entries()) {
        const sep = key.indexOf('\0');
        const colName = key.slice(0, sep);
        const docId = key.slice(sep + 1);
        if (value === null) {
          memoryCollections.get(colName)?.delete(docId);
        } else {
          getMemoryCollection(colName).set(docId, value);
        }
      }
      return;
    }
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
    if (isMemoryStore) {
      const execute = async (): Promise<T> => {
        const client = await pool.connect();
        try {
          const tx = new Transaction(client);
          const result = await fn(tx);
          await tx.flush();
          return result;
        } finally {
          client.release();
        }
      };
      const run = memoryTxQueue.then(execute, execute);
      memoryTxQueue = run.then(() => undefined, () => undefined);
      return run;
    }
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
