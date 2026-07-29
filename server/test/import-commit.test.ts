import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { after, before, test } from 'node:test'
import type { ParseResult, ParsedTx } from '../src/services/import/types.ts'

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'portfolio-import-commit-'))
process.env.PORTFOLIO_DB = path.join(tempDir, 'test.db')

const { db, migrate } = await import('../src/db/index.ts')
const { planImport } = await import('../src/services/import/commit.ts')

let platformId = 0

before(() => {
  migrate()
  platformId = Number(db.prepare(
    `INSERT INTO platforms (name, note, sort_order, created_at)
     VALUES ('测试平台', NULL, 1, '2026-01-01T00:00:00.000Z')`,
  ).run().lastInsertRowid)
})

after(() => {
  db.close()
  fs.rmSync(tempDir, { recursive: true, force: true })
})

function parsed(transactions: ParsedTx[], brokerCashTotal: number): ParseResult {
  return {
    transactions,
    cashFlows: [],
    skipped: [],
    warnings: [],
    brokerCashTotal,
  }
}

test('导入预览按 OCC 合约乘数重算期权权利金现金', () => {
  const transactions: ParsedTx[] = [
    {
      symbol: 'AAPL  280121P00150000',
      type: 'SELL_TO_OPEN',
      tradeDate: '2027-01-02',
      quantity: 1,
      price: 5,
      fee: 0.65,
      note: null,
      srcLine: 2,
    },
    {
      symbol: 'AAPL  280121P00150000',
      type: 'BUY_TO_CLOSE',
      tradeDate: '2027-01-03',
      quantity: 1,
      price: 2,
      fee: 0.65,
      note: null,
      srcLine: 3,
    },
  ]

  const plan = planImport(platformId, parsed(transactions, 298.7))

  assert.equal(plan.reconciliation.computed, 298.7)
  assert.equal(plan.reconciliation.drift, 0)
  assert.equal(plan.blockers.length, 2, '当前导入器仍要求期权行手工录入')
  assert.ok(plan.blockers.every((message) => message.includes('期权合约')))
})
