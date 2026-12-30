// Minimal Cloudflare D1 shim on top of Node's built-in SQLite (node:sqlite).
// Implements exactly the surface worker.js uses: prepare().bind().first()/all()/run(),
// batch(), exec(). Numbered parameters (?1, ?2 ...) work natively in SQLite.
import { DatabaseSync } from 'node:sqlite';

function plain(row) {
  return row === undefined || row === null ? null : Object.assign({}, row);
}

class Statement {
  constructor(db, sql, params = []) {
    this.db = db;
    this.sql = sql;
    this.params = params;
  }
  bind(...params) {
    for (const p of params) {
      if (p === undefined) throw new Error('D1_TYPE_ERROR: Type \'undefined\' not supported for value \'undefined\'');
    }
    return new Statement(this.db, this.sql, params);
  }
  _meta(info) {
    return {
      last_row_id: Number(info.lastInsertRowid ?? 0),
      changes: Number(info.changes ?? 0),
      duration: 0,
    };
  }
  async first(column) {
    const row = plain(this.db.prepare(this.sql).get(...this.params));
    if (!row) return null;
    return column ? row[column] : row;
  }
  async all() {
    const rows = this.db.prepare(this.sql).all(...this.params).map(plain);
    return { results: rows, success: true, meta: { duration: 0 } };
  }
  async run() {
    const info = this.db.prepare(this.sql).run(...this.params);
    return { results: [], success: true, meta: this._meta(info) };
  }
}

export class D1Shim {
  constructor(path = ':memory:') {
    this.sqlite = new DatabaseSync(path);
    this.sqlite.exec('PRAGMA foreign_keys = ON');
  }
  prepare(sql) {
    return new Statement(this.sqlite, sql);
  }
  async exec(sql) {
    this.sqlite.exec(sql);
    return { count: 1, duration: 0 };
  }
  async batch(statements) {
    const out = [];
    this.sqlite.exec('BEGIN');
    try {
      for (const s of statements) {
        const r = /^\s*(select|with|pragma)/i.test(s.sql) ? await s.all() : await s.run();
        out.push(r);
      }
      this.sqlite.exec('COMMIT');
    } catch (err) {
      this.sqlite.exec('ROLLBACK');
      throw err;
    }
    return out;
  }
  // test-only helpers (not part of the D1 API)
  rows(sql, ...params) {
    return this.sqlite.prepare(sql).all(...params).map(plain);
  }
  get(sql, ...params) {
    return plain(this.sqlite.prepare(sql).get(...params));
  }
  run(sql, ...params) {
    return this.sqlite.prepare(sql).run(...params);
  }
}
