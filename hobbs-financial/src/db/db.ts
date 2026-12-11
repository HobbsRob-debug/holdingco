import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { migrations } from './schema.ts';

export type Param = SQLInputValue | boolean | undefined;
type Row = Record<string, any>;

function norm(params: Param[]): SQLInputValue[] {
  return params.map((p) => (p === undefined ? null : typeof p === 'boolean' ? (p ? 1 : 0) : p));
}

export class Db {
  readonly raw: DatabaseSync;
  private depth = 0;

  constructor(path: string) {
    if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true });
    this.raw = new DatabaseSync(path);
    this.raw.exec('PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000; PRAGMA synchronous = FULL;');
  }

  one<T = Row>(sql: string, ...params: Param[]): T | undefined {
    return this.raw.prepare(sql).get(...norm(params)) as T | undefined;
  }

  all<T = Row>(sql: string, ...params: Param[]): T[] {
    return this.raw.prepare(sql).all(...norm(params)) as T[];
  }

  run(sql: string, ...params: Param[]): { changes: number; lastId: number } {
    const r = this.raw.prepare(sql).run(...norm(params));
    return { changes: Number(r.changes), lastId: Number(r.lastInsertRowid) };
  }

  scalar<T = number>(sql: string, ...params: Param[]): T {
    const row = this.raw.prepare(sql).get(...norm(params)) as Row | undefined;
    return (row ? Object.values(row)[0] : undefined) as T;
  }

  /** Atomic unit of work. Nested calls use savepoints, so inner failures roll back cleanly. */
  tx<T>(fn: () => T): T {
    const sp = `sp_${this.depth}`;
    if (this.depth === 0) this.raw.exec('BEGIN IMMEDIATE');
    else this.raw.exec(`SAVEPOINT ${sp}`);
    this.depth++;
    try {
      const result = fn();
      this.depth--;
      if (this.depth === 0) this.raw.exec('COMMIT');
      else this.raw.exec(`RELEASE ${sp}`);
      return result;
    } catch (err) {
      this.depth--;
      if (this.depth === 0) this.raw.exec('ROLLBACK');
      else this.raw.exec(`ROLLBACK TO ${sp}; RELEASE ${sp}`);
      throw err;
    }
  }

  migrate(): void {
    this.raw.exec('CREATE TABLE IF NOT EXISTS schema_migrations (version INTEGER PRIMARY KEY, applied_at TEXT NOT NULL)');
    const applied = new Set(this.all<{ version: number }>('SELECT version FROM schema_migrations').map((r) => r.version));
    for (const m of migrations) {
      if (applied.has(m.version)) continue;
      // Table rebuilds (SQLite's documented 12-step ALTER) need foreign keys off outside the transaction.
      if (m.rebuild) this.raw.exec('PRAGMA foreign_keys = OFF');
      try {
        this.tx(() => {
          this.raw.exec(m.sql);
          if (m.rebuild) {
            const bad = this.all('PRAGMA foreign_key_check');
            if (bad.length) throw new Error(`Migration ${m.version} broke ${bad.length} foreign key reference(s)`);
          }
          this.run('INSERT INTO schema_migrations (version, applied_at) VALUES (?, ?)', m.version, new Date().toISOString());
        });
      } finally {
        if (m.rebuild) this.raw.exec('PRAGMA foreign_keys = ON');
      }
    }
  }

  close(): void {
    this.raw.close();
  }
}

let current: Db | undefined;

export function initDb(path: string): Db {
  current?.close();
  current = new Db(path);
  current.migrate();
  return current;
}

export function db(): Db {
  if (!current) throw new Error('Database not initialised');
  return current;
}
