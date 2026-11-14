import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';

const MIGRATIONS_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), 'migrations');

function listMigrationFiles() {
  return fs
    .readdirSync(MIGRATIONS_DIR)
    .filter((name) => name.endsWith('.sql'))
    .sort();
}

export function migrate(db) {
  db.exec(
    'CREATE TABLE IF NOT EXISTS _migrations (name TEXT PRIMARY KEY, applied_at TEXT NOT NULL)'
  );
  const applied = new Set(
    db.prepare('SELECT name FROM _migrations').all().map((row) => row.name)
  );
  for (const name of listMigrationFiles()) {
    if (applied.has(name)) continue;
    const sql = fs.readFileSync(path.join(MIGRATIONS_DIR, name), 'utf8');
    db.exec('BEGIN IMMEDIATE');
    try {
      const alreadyApplied = db.prepare('SELECT 1 FROM _migrations WHERE name = ?').get(name);
      if (!alreadyApplied) {
        db.exec(sql);
        db.prepare('INSERT INTO _migrations (name, applied_at) VALUES (?, ?)').run(
          name,
          new Date().toISOString()
        );
      }
      db.exec('COMMIT');
      applied.add(name);
    } catch (error) {
      db.exec('ROLLBACK');
      throw new Error(`migration failed: ${name}: ${error.message}`, { cause: error });
    }
  }
}

/**
 * Open (and migrate) the UniteX SQLite database.
 * Both the web app and the Discord bot share one database file.
 *
 * @param {string} [filePath] path to sqlite file, or ':memory:' for tests.
 * @returns {import('node:sqlite').DatabaseSync}
 */
export function openDatabase(filePath = ':memory:') {
  if (filePath !== ':memory:') {
    fs.mkdirSync(path.dirname(path.resolve(filePath)), { recursive: true });
  }
  const db = new DatabaseSync(filePath);
  db.exec('PRAGMA busy_timeout = 5000');
  db.exec('PRAGMA journal_mode = WAL');
  db.exec('PRAGMA foreign_keys = ON');
  migrate(db);
  return db;
}
