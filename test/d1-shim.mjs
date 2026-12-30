// ============================================================
// Local Cloudflare D1-compatible SQLite shim using Node's built-in node:sqlite
// Lets the exact Cloudflare Worker code run & test locally in < 1s.
// ============================================================

import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SCHEMA_PATH = path.resolve(__dirname, '../worker/schema.sql');

export function createLocalD1(dbPath = ':memory:') {
  const raw = new DatabaseSync(dbPath);
  const schema = fs.readFileSync(SCHEMA_PATH, 'utf8');
  raw.exec(schema);

  function makePrepared(sql, params = []) {
    return {
      _sql: sql,
      _params: params,
      bind(...args) {
        return makePrepared(sql, args);
      },
      async first(colName) {
        const stmt = raw.prepare(sql);
        const row = stmt.get(...params);
        if (!row) return null;
        return colName ? row[colName] : { ...row };
      },
      async all() {
        const stmt = raw.prepare(sql);
        const rows = stmt.all(...params).map(r => ({ ...r }));
        return { results: rows, success: true };
      },
      async run() {
        const stmt = raw.prepare(sql);
        const info = stmt.run(...params);
        return { success: true, meta: { changes: info.changes, last_row_id: info.lastInsertRowid } };
      }
    };
  }

  return {
    raw,
    prepare(sql) {
      return makePrepared(sql);
    },
    async batch(stmts) {
      raw.exec('BEGIN IMMEDIATE');
      try {
        const results = [];
        for (const s of stmts) {
          const sqlTrim = s._sql.trim().toUpperCase();
          if (sqlTrim.startsWith('SELECT')) {
            results.push(await s.all());
          } else {
            results.push(await s.run());
          }
        }
        raw.exec('COMMIT');
        return results;
      } catch (err) {
        try { raw.exec('ROLLBACK'); } catch {}
        throw err;
      }
    },
    close() {
      raw.close();
    }
  };
}
