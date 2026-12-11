// node:sqlite DatabaseSync subset on top of sql.js (in-browser SQLite).
let SQL = null;
let pendingBytes = null;
export let current = null;
export function configure(sqlModule, bytes) { SQL = sqlModule; pendingBytes = bytes; }

function bindArgs(args) {
  return args.map((a) => (typeof a === 'bigint' ? Number(a) : a === undefined ? null : a));
}

class Statement {
  constructor(db, sql) { this.db = db; this.sql = sql; }
  _run(args, each) {
    const st = this.db.prepare(this.sql);
    try {
      if (args.length) st.bind(bindArgs(args));
      while (st.step()) { if (each(st.getAsObject()) === false) break; }
    } finally { st.free(); }
  }
  all(...args) { const out = []; this._run(args, (r) => { out.push(r); }); return out; }
  get(...args) { let row; this._run(args, (r) => { row = r; return false; }); return row; }
  run(...args) {
    this._run(args, () => {});
    const changes = this.db.getRowsModified();
    const id = this.db.exec('SELECT last_insert_rowid() AS id')[0]?.values[0][0] ?? 0;
    return { changes, lastInsertRowid: id };
  }
}

export class DatabaseSync {
  constructor(_path) {
    if (!SQL) throw new Error('sql.js not initialised');
    this.db = new SQL.Database(pendingBytes ?? undefined);
    current = this;
  }
  exec(sql) {
    // sql.js cannot change journal mode/sync on an in-memory DB; drop those pragmas.
    const cleaned = sql.replace(/PRAGMA\s+(journal_mode|busy_timeout|synchronous)\s*=\s*\w+\s*;?/gi, '');
    if (cleaned.trim()) this.db.exec(cleaned);
  }
  prepare(sql) { return new Statement(this.db, sql); }
  close() { this.db.close(); }
  export() {
    const bytes = this.db.export();
    this.db.exec('PRAGMA foreign_keys = ON;'); // export() reopens the DB and resets pragmas
    return bytes;
  }
}
