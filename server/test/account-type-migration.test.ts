import assert from 'node:assert/strict'
import Database from 'better-sqlite3'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { test } from 'node:test'

const here = path.dirname(fileURLToPath(import.meta.url))
const migrationsDir = path.resolve(here, '../src/db/migrations')

function migration(name: string): string {
  return fs.readFileSync(path.join(migrationsDir, name), 'utf8')
}

test('账户类型迁移把旧布尔值映射为 CASH / MARGIN 并替换失效触发器', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'portfolio-account-type-migration-'))
  const db = new Database(path.join(dir, 'test.db'))
  try {
    db.exec(`
      CREATE TABLE platforms (
        id INTEGER PRIMARY KEY,
        name TEXT NOT NULL,
        note TEXT,
        sort_order INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL
      );
      CREATE TABLE transactions (
        id INTEGER PRIMARY KEY,
        platform_id INTEGER NOT NULL,
        trade_date TEXT NOT NULL
      );
      CREATE TABLE cash_flows (
        id INTEGER PRIMARY KEY,
        platform_id INTEGER NOT NULL,
        date TEXT NOT NULL
      );
      CREATE TABLE daily_snapshots (date TEXT PRIMARY KEY);
      CREATE TABLE snapshot_state (
        id INTEGER PRIMARY KEY,
        revision INTEGER NOT NULL,
        dirty_from TEXT
      );
      INSERT INTO snapshot_state VALUES (1, 0, NULL);
      INSERT INTO platforms VALUES
        (1, '现金账户', NULL, 1, 'x'),
        (2, '融资账户', NULL, 2, 'x');
    `)

    db.exec(migration('010_margin_cash.sql'))
    db.prepare('UPDATE platforms SET allow_negative_cash = 1 WHERE id = 2').run()
    db.exec(migration('011_account_type.sql'))

    assert.deepEqual(
      db.prepare('SELECT id, account_type FROM platforms ORDER BY id').all(),
      [
        { id: 1, account_type: 'CASH' },
        { id: 2, account_type: 'MARGIN' },
      ],
    )
    const triggers = db.prepare(
      `SELECT name FROM sqlite_master
       WHERE type = 'trigger' AND name LIKE 'daily_snapshots_platform_%'
       ORDER BY name`,
    ).all()
    assert.deepEqual(triggers, [{ name: 'daily_snapshots_platform_account_type_update' }])
  } finally {
    db.close()
    fs.rmSync(dir, { recursive: true, force: true })
  }
})
