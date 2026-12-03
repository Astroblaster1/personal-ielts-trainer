// A stand-in for Cloudflare D1 built on Node's SQLite, so the real SQL of the Worker runs against the real migration.
import { readdirSync, readFileSync } from 'node:fs';
import type { D1Database, D1PreparedStatement, D1Result } from '../worker/types';

const sqlite = await import('node:sqlite').catch(() => null);
export const sqliteAvailable = sqlite !== null;

type Db = InstanceType<NonNullable<typeof sqlite>['DatabaseSync']>;
type Value = string | number | null;

const plain = (row: unknown) => ({ ...(row as Record<string, unknown>) });

class Statement implements D1PreparedStatement {
  readonly db: Db;
  readonly sql: string;
  readonly values: Value[];
  readonly onExecute: () => void;

  constructor(db: Db, sql: string, values: Value[] = [], onExecute: () => void = () => {}) {
    this.db = db;
    this.sql = sql;
    this.values = values;
    this.onExecute = onExecute;
  }

  bind(...values: unknown[]): D1PreparedStatement {
    for (const v of values) {
      if (v !== null && typeof v !== 'string' && typeof v !== 'number') throw new TypeError(`D1 cannot bind ${typeof v}`);
    }
    return new Statement(this.db, this.sql, values as Value[], this.onExecute);
  }

  execSync(): D1Result {
    this.onExecute();
    const stmt = this.db.prepare(this.sql);
    if (/^\s*select/i.test(this.sql)) {
      return { results: stmt.all(...this.values).map(plain), success: true, meta: {} };
    }
    const info = stmt.run(...this.values);
    return { results: [], success: true, meta: { changes: Number(info.changes), last_row_id: Number(info.lastInsertRowid) } };
  }

  async first<T = unknown>(): Promise<T | null> {
    this.onExecute();
    const row = this.db.prepare(this.sql).get(...this.values);
    return row ? (plain(row) as T) : null;
  }
  async all<T = unknown>(): Promise<D1Result<T>> {
    return this.execSync() as D1Result<T>;
  }
  async run<T = unknown>(): Promise<D1Result<T>> {
    return this.execSync() as D1Result<T>;
  }
}

export interface FakeD1 extends D1Database {
  raw: Db;
  /** how many times the database was called, to check that one request stays within D1's limit */
  queries: number;
  /** statements executed so far: D1 counts each of them against its limit per request */
  executed: number;
}

/** A database with every migration applied. `beforeBatch` lets a test change the data between reading and writing. */
export function createFakeD1(options: { beforeBatch?: (raw: Db) => void; migrate?: boolean } = {}): FakeD1 {
  const raw = new sqlite!.DatabaseSync(':memory:');
  raw.exec('PRAGMA foreign_keys = ON');
  const dir = new URL('../migrations/', import.meta.url);
  if (options.migrate !== false) {
    for (const file of readdirSync(dir).filter((f) => f.endsWith('.sql')).sort()) raw.exec(readFileSync(new URL(file, dir), 'utf8'));
  }

  const fake: FakeD1 = {
    raw,
    queries: 0,
    executed: 0,
    prepare(sql: string) {
      fake.queries += 1;
      return new Statement(raw, sql, [], () => {
        fake.executed += 1;
      });
    },
    async batch(statements: D1PreparedStatement[]) {
      options.beforeBatch?.(raw);
      raw.exec('BEGIN');
      try {
        const results = (statements as Statement[]).map((s) => s.execSync());
        raw.exec('COMMIT');
        return results;
      } catch (error) {
        raw.exec('ROLLBACK');
        throw error;
      }
    },
  };
  return fake;
}
