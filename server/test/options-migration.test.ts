import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import Database from 'better-sqlite3'

const here = path.dirname(fileURLToPath(import.meta.url))
const migrationsDir = path.resolve(here, '../src/db/migrations')

function migration(name: string): string {
  return fs.readFileSync(path.join(migrationsDir, name), 'utf8')
}

function createTempDb(): { db: Database.Database; cleanup: () => void } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'portfolio-options-migration-'))
  const db = new Database(path.join(dir, 'test.db'))
  db.pragma('foreign_keys = ON')
  return {
    db,
    cleanup: () => {
      db.close()
      fs.rmSync(dir, { recursive: true, force: true })
    },
  }
}

function apply(db: Database.Database, names: readonly string[]): void {
  for (const name of names) db.exec(migration(name))
}

const BEFORE_OPTIONS = [
  '001_init.sql',
  '002_dividend.sql',
  '003_cash_flows.sql',
  '004_equity_award.sql',
  '005_split.sql',
] as const

test('期权迁移保留旧流水、索引和自增序列，并给旧标的默认股票元数据', () => {
  const { db, cleanup } = createTempDb()
  try {
    apply(db, BEFORE_OPTIONS)
    db.prepare(
      `INSERT INTO platforms (id, name, sort_order, created_at)
       VALUES (1, '测试平台', 0, '2026-01-01T00:00:00.000Z')`,
    ).run()
    db.prepare(
      `INSERT INTO instruments (symbol, name, exchange, currency, updated_at)
       VALUES ('AAPL', 'Apple', 'NASDAQ', 'USD', '2026-01-01T00:00:00.000Z')`,
    ).run()

    const insert = db.prepare(
      `INSERT INTO transactions
         (id, platform_id, symbol, type, trade_date, quantity, price, fee, note, created_at, updated_at)
       VALUES
         (@id, 1, 'AAPL', @type, @date, @quantity, @price, @fee, NULL,
          '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z')`,
    )
    insert.run({ id: 41, type: 'BUY', date: '2026-01-01', quantity: 10, price: 100, fee: 1 })
    insert.run({ id: 42, type: 'SELL', date: '2026-01-02', quantity: 1, price: 110, fee: 1 })
    insert.run({ id: 43, type: 'DIVIDEND', date: '2026-01-03', quantity: 9, price: 0.2, fee: 0 })
    insert.run({ id: 44, type: 'EQUITY_AWARD', date: '2026-01-04', quantity: 1, price: 90, fee: 0 })
    insert.run({ id: 45, type: 'SPLIT', date: '2026-01-05', quantity: 4, price: 0, fee: 0 })

    db.exec(migration('006_options.sql'))

    const instrument = db.prepare('SELECT * FROM instruments WHERE symbol = ?').get('AAPL') as {
      asset_class: string
      multiplier: number
      underlying_symbol: string | null
      expiry: string | null
      strike: number | null
      option_right: string | null
    }
    assert.equal(instrument.asset_class, 'STOCK')
    assert.equal(instrument.multiplier, 1)
    assert.equal(instrument.underlying_symbol, null)
    assert.equal(instrument.expiry, null)
    assert.equal(instrument.strike, null)
    assert.equal(instrument.option_right, null)

    const transactions = db
      .prepare('SELECT id, type FROM transactions ORDER BY id')
      .all() as { id: number; type: string }[]
    assert.deepEqual(transactions, [
      { id: 41, type: 'BUY' },
      { id: 42, type: 'SELL' },
      { id: 43, type: 'DIVIDEND' },
      { id: 44, type: 'EQUITY_AWARD' },
      { id: 45, type: 'SPLIT' },
    ])

    const indexes = db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'transactions'")
      .all()
      .map((row) => (row as { name: string }).name)
      .sort()
    assert.deepEqual(indexes, ['idx_tx_platform', 'idx_tx_symbol', 'idx_tx_trade_date'])

    const next = db.prepare(
      `INSERT INTO transactions
         (platform_id, symbol, type, trade_date, quantity, price, fee, note, created_at, updated_at)
       VALUES (1, 'AAPL', 'BUY', '2026-02-01', 1, 100, 0, NULL, 'x', 'x')`,
    ).run()
    assert.equal(Number(next.lastInsertRowid), 46)
  } finally {
    cleanup()
  }
})

test('期权迁移接受多头终结事件，并拒绝非法价格、费用和小数张数', () => {
  const { db, cleanup } = createTempDb()
  try {
    apply(db, [...BEFORE_OPTIONS, '006_options.sql', '007_option_integer_quantity.sql'])
    db.prepare(
      `INSERT INTO platforms (id, name, sort_order, created_at)
       VALUES (1, '测试平台', 0, '2026-01-01T00:00:00.000Z')`,
    ).run()
    db.prepare(
      `INSERT INTO instruments
         (symbol, name, exchange, currency, asset_class, multiplier,
          underlying_symbol, expiry, strike, option_right, updated_at)
       VALUES
         ('AAPL  260116C00150000', 'AAPL $150 Call 01/16/26', NULL, 'USD',
          'OPTION', 100, 'AAPL', '2026-01-16', 150, 'CALL', 'x')`,
    ).run()

    const insert = db.prepare(
      `INSERT INTO transactions
         (platform_id, symbol, type, trade_date, quantity, price, fee, note, created_at, updated_at)
       VALUES (1, 'AAPL  260116C00150000', @type, '2026-01-16', 1, @price, @fee, NULL, 'x', 'x')`,
    )
    assert.doesNotThrow(() => insert.run({ type: 'EXPIRE', price: 0, fee: 0 }))
    assert.doesNotThrow(() => insert.run({ type: 'EXERCISE', price: 0, fee: 0 }))
    assert.throws(() => insert.run({ type: 'EXPIRE', price: 0.01, fee: 0 }), /CHECK constraint/)
    assert.throws(() => insert.run({ type: 'EXERCISE', price: 0, fee: 0.01 }), /CHECK constraint/)
    assert.throws(() => insert.run({ type: 'UNKNOWN', price: 0, fee: 0 }), /CHECK constraint/)
    assert.throws(
      () =>
        db.prepare(
          `INSERT INTO transactions
             (platform_id, symbol, type, trade_date, quantity, price, fee, note, created_at, updated_at)
           VALUES (1, 'AAPL  260116C00150000', 'BUY', '2026-01-01', 0.5, 5, 0,
                   NULL, 'x', 'x')`,
        ).run(),
      /option quantity must be an integer/,
    )

    assert.throws(
      () =>
        db.prepare(
          `INSERT INTO instruments
             (symbol, name, exchange, currency, asset_class, multiplier,
              underlying_symbol, expiry, strike, option_right, updated_at)
           VALUES ('BROKEN', NULL, NULL, 'USD', 'OPTION', 1, NULL, NULL, NULL, NULL, 'x')`,
        ).run(),
      /CHECK constraint/,
    )
    for (const [strike, optionRight] of [
      [null, 'CALL'],
      [150, null],
    ] as const) {
      assert.throws(
        () =>
          db.prepare(
            `INSERT INTO instruments
               (symbol, name, exchange, currency, asset_class, multiplier,
                underlying_symbol, expiry, strike, option_right, updated_at)
             VALUES (@symbol, NULL, NULL, 'USD', 'OPTION', 100,
                     'AAPL', '2026-01-16', @strike, @optionRight, 'x')`,
          ).run({
            symbol: strike === null ? 'NULLSTRIKE' : 'NULLRIGHT',
            strike,
            optionRight,
          }),
        /CHECK constraint/,
      )
    }
    assert.throws(
      () =>
        db.prepare(
          `INSERT INTO transactions
             (platform_id, symbol, type, trade_date, quantity, price, fee, note, created_at, updated_at)
           VALUES (1, 'AAPL', 'EXPIRE', '2026-01-16', 1, 0, 0, NULL, 'x', 'x')`,
        ).run(),
      /terminal event requires an option instrument/,
    )
  } finally {
    cleanup()
  }
})
