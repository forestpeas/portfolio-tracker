import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { after, before, test } from 'node:test'
import { schwabAdapter } from '../src/services/import/schwab.ts'
import type { ParseResult, ParsedTx } from '../src/services/import/types.ts'

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'portfolio-import-commit-'))
process.env.PORTFOLIO_DB = path.join(tempDir, 'test.db')

const { db, migrate } = await import('../src/db/index.ts')
const { commitImport, planImport } = await import('../src/services/import/commit.ts')
const { allLotInputs } = await import('../src/repo/transactions.ts')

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
  assert.equal(plan.blockers.length, 1)
  assert.match(plan.blockers[0], /第 3 行.*仅支持自动导入卖出开仓/)
})

test('嘉信期权卖出开仓和融资利息可以对账、入库和重复导入', () => {
  const content = [
    '"Date","Action","Symbol","Description","Quantity","Price","Fees & Comm","Amount"',
    '"11/19/2026","Sell to Open","AAPL 01/15/2027 150.00 P","AAPL PUT","2","$0.54","$1.32","$106.68"',
    '"10/29/2026","Margin Interest","","MARGIN INTEREST","","","","-$0.50"',
  ].join('\n')
  const file = schwabAdapter.parse(content)
  assert.deepEqual(file.skipped, [])
  const plan = planImport(platformId, file)
  assert.deepEqual(plan.blockers, [])
  assert.deepEqual(plan.reconciliation, { broker: 106.18, computed: 106.18, drift: 0 })
  assert.deepEqual(commitImport(plan, null), { insertedTransactions: 1, insertedCashFlows: 1 })

  const [option] = allLotInputs().filter((t) => t.platformId === platformId)
  assert.equal(option.symbol, 'AAPL  270115P00150000')
  assert.equal(option.type, 'SELL_TO_OPEN')
  assert.equal(option.multiplier, 100)
  const fee = db.prepare('SELECT type, amount FROM cash_flows WHERE platform_id = ?').get(platformId)
  assert.deepEqual(fee, { type: 'FEE', amount: 0.5 })

  const repeat = planImport(platformId, file)
  assert.equal(repeat.duplicates.length, 2)
  assert.deepEqual(commitImport(repeat, null), { insertedTransactions: 0, insertedCashFlows: 0 })
})

test('卖出开仓的张数和费用必须通过预览校验', () => {
  const transactions: ParsedTx[] = [
    {
      symbol: 'AAPL  280121P00150000',
      type: 'SELL_TO_OPEN',
      tradeDate: '2027-01-02',
      quantity: 1.5,
      price: 5,
      fee: 0.65,
      note: null,
      srcLine: 2,
    },
    {
      symbol: 'AAPL  280121P00150000',
      type: 'SELL_TO_OPEN',
      tradeDate: '2027-01-03',
      quantity: 1,
      price: 0.01,
      fee: 1.1,
      note: null,
      srcLine: 3,
    },
  ]
  const plan = planImport(platformId, parsed(transactions, 0))
  assert.equal(plan.blockers.length, 2)
  assert.match(plan.blockers[0], /第 2 行.*整张/)
  assert.match(plan.blockers[1], /第 3 行.*费用不能超过/)
})
