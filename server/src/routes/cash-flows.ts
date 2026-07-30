import { Router } from 'express'
import { computeCashLedger } from '../domain/returns.js'
import type { CashFlowType } from '../domain/types.js'
import {
  allCashFlowInputs,
  deleteCashFlow,
  insertCashFlow,
  listCashFlows,
  requireCashFlow,
  updateCashFlow,
  type CashFlowInput,
} from '../repo/cash-flows.js'
import { listPlatforms, requirePlatform } from '../repo/platforms.js'
import { allLotInputs } from '../repo/transactions.js'
import { getFundsOverview } from '../services/portfolio.js'
import { asyncHandler } from '../util/async-handler.js'
import {
  optionalDate,
  optionalNumber,
  optionalString,
  requireDate,
  requireEnum,
  requireId,
  requireNumber,
} from '../util/validate.js'

export const cashFlowsRouter = Router()

const CASH_TYPES = ['DEPOSIT', 'WITHDRAW', 'INTEREST', 'FEE'] as const

/** 同一个 amount 字段，四种语境下叫法不同，报错文案跟着换 */
function amountLabel(type: CashFlowType): string {
  if (type === 'DEPOSIT') return '入金金额'
  if (type === 'WITHDRAW') return '出金金额'
  if (type === 'INTEREST') return '利息金额'
  return '费用金额'
}

function parseBody(body: unknown): CashFlowInput {
  const b = (body ?? {}) as Record<string, unknown>
  const type = requireEnum<CashFlowType>(b.type, '资金类型', CASH_TYPES)
  return {
    platformId: requireId(b.platformId, '平台'),
    type,
    amount: requireNumber(b.amount, amountLabel(type), { exclusiveMin: 0 }),
    date: requireDate(b.date, '日期'),
    note: optionalString(b.note, '备注'),
  }
}

cashFlowsRouter.get('/', (req, res) => {
  const q = req.query
  res.json(
    listCashFlows({
      platformId: q.platformId ? requireId(q.platformId, '平台') : undefined,
      from: optionalDate(q.from, '起始日期'),
      to: optionalDate(q.to, '截止日期'),
      type: q.type ? requireEnum<CashFlowType>(q.type, '资金类型', CASH_TYPES) : undefined,
      limit: optionalNumber(q.limit, '每页条数', { min: 1, max: 2000 }),
      offset: optionalNumber(q.offset, '偏移', { min: 0 }),
    }),
  )
})

/**
 * 资金总览：现金账本 + 真实收益率。
 *
 * 买卖也会动现金，所以余额要把交易流水一起重放——单看 cash_flows 只能得到
 * 「转进转出了多少」，不是账上还剩多少。XIRR 还需要当前市值，所以这个接口
 * 会取行情（走缓存，不强制刷新）。
 */
cashFlowsRouter.get(
  '/overview',
  asyncHandler(async (_req, res) => {
    const led = computeCashLedger(allLotInputs(), allCashFlowInputs(), {
      marginAccountPlatformIds: new Set(
        listPlatforms().filter((platform) => platform.accountType === 'MARGIN').map((platform) => platform.id),
      ),
    })
    const { returns, summary, platforms } = await getFundsOverview()
    res.json({
      ledger: {
        balance: led.balance,
        deposit: led.deposit,
        withdraw: led.withdraw,
        interest: led.interest,
        fee: led.fee,
        buyCost: led.buyCost,
        sellProceeds: led.sellProceeds,
        dividend: led.dividend,
        netContribution: led.netContribution,
        tracked: led.tracked,
      },
      returns,
      marketValue: summary.marketValue,
      totalAssets: summary.totalAssets,
      cashBalance: summary.cashBalance,
      cashTracked: summary.cashTracked,
      cashPartial: summary.cashPartial,
      hasMissingPrice: summary.hasMissingPrice,
      platforms: platforms.map((p) => ({
        platformId: p.platformId,
        platformName: p.platformName,
        marketValue: p.marketValue,
        cashBalance: p.cashBalance,
        cashTracked: p.cashTracked,
        totalAssets: p.totalAssets,
      })),
    })
  }),
)

cashFlowsRouter.post('/', (req, res) => {
  const input = parseBody(req.body)
  requirePlatform(input.platformId)
  res.status(201).json(insertCashFlow(input))
})

cashFlowsRouter.patch('/:id', (req, res) => {
  const id = requireId(req.params.id, '资金记录 ID')
  const existing = requireCashFlow(id)
  const b = (req.body ?? {}) as Record<string, unknown>
  const type =
    b.type === undefined ? existing.type : requireEnum<CashFlowType>(b.type, '资金类型', CASH_TYPES)
  const merged: CashFlowInput = {
    platformId: b.platformId === undefined ? existing.platformId : requireId(b.platformId, '平台'),
    type,
    amount:
      b.amount === undefined
        ? existing.amount
        : requireNumber(b.amount, amountLabel(type), { exclusiveMin: 0 }),
    date: b.date === undefined ? existing.date : requireDate(b.date, '日期'),
    note: b.note === undefined ? existing.note : optionalString(b.note, '备注'),
  }
  requirePlatform(merged.platformId)
  res.json(updateCashFlow(id, merged))
})

cashFlowsRouter.delete('/:id', (req, res) => {
  const id = requireId(req.params.id, '资金记录 ID')
  requireCashFlow(id)
  deleteCashFlow(id)
  res.status(204).end()
})
