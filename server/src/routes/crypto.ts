import { Router } from 'express'
import type { CryptoCashFlowType } from '../domain/crypto.js'
import {
  deleteCryptoCashFlow,
  insertCryptoCashFlow,
  listCryptoCashFlows,
  requireCryptoCashFlow,
  updateCryptoCashFlow,
} from '../repo/crypto-cash-flows.js'
import {
  deleteCryptoSnapshot,
  insertCryptoSnapshot,
  listCryptoSnapshots,
  requireCryptoSnapshot,
  updateCryptoSnapshot,
} from '../repo/crypto-snapshots.js'
import { searchCryptoSymbols } from '../services/crypto-quote-sources.js'
import { clearCryptoManualPrice, setCryptoManualPrice } from '../services/crypto-quotes.js'
import {
  freezeHoldingPrices,
  getCryptoOverview,
  previewSnapshotTotal,
  type HoldingInput,
} from '../services/crypto.js'
import { badRequest } from '../util/http-error.js'
import {
  normalizeSymbol,
  optionalNumber,
  optionalString,
  requireDate,
  requireEnum,
  requireId,
  requireNumber,
} from '../util/validate.js'

export const cryptoRouter = Router()

const CASH_TYPES = ['DEPOSIT', 'WITHDRAW'] as const

function parseBody(body: unknown): Record<string, unknown> {
  if (typeof body !== 'object' || body === null) throw badRequest('请求体必须是对象')
  return body as Record<string, unknown>
}

/** 币种符号：裸符号，不带 -USD 后缀。库里只装币，不会和股票代码撞车 */
function parseSymbol(v: unknown): string {
  return normalizeSymbol(v, '币种')
}

// ---- 总览 ----

cryptoRouter.get('/overview', async (req, res, next) => {
  try {
    res.json(await getCryptoOverview({ refresh: req.query.refresh === '1' }))
  } catch (e) {
    next(e)
  }
})

// ---- 出入金 ----

function amountLabel(type: CryptoCashFlowType): string {
  return type === 'DEPOSIT' ? '入金金额' : '出金金额'
}

function parseCashFlowBody(body: unknown) {
  const b = parseBody(body)
  const type = requireEnum(b.type, '类型', CASH_TYPES)
  return {
    type,
    // 金额恒为正，方向由 type 决定
    amount: requireNumber(b.amount, amountLabel(type), { exclusiveMin: 0 }),
    date: requireDate(b.date, '日期'),
    note: optionalString(b.note, '备注'),
  }
}

cryptoRouter.get('/cash-flows', (_req, res, next) => {
  try {
    res.json({ items: listCryptoCashFlows() })
  } catch (e) {
    next(e)
  }
})

cryptoRouter.post('/cash-flows', (req, res, next) => {
  try {
    res.status(201).json(insertCryptoCashFlow(parseCashFlowBody(req.body)))
  } catch (e) {
    next(e)
  }
})

cryptoRouter.patch('/cash-flows/:id', (req, res, next) => {
  try {
    const id = requireId(req.params.id, 'id')
    const existing = requireCryptoCashFlow(id)
    const b = parseBody(req.body)
    const type = b.type === undefined ? existing.type : requireEnum(b.type, '类型', CASH_TYPES)
    res.json(
      updateCryptoCashFlow(id, {
        type,
        amount:
          b.amount === undefined
            ? existing.amount
            : requireNumber(b.amount, amountLabel(type), { exclusiveMin: 0 }),
        date: b.date === undefined ? existing.date : requireDate(b.date, '日期'),
        note: b.note === undefined ? existing.note : optionalString(b.note, '备注'),
      }),
    )
  } catch (e) {
    next(e)
  }
})

cryptoRouter.delete('/cash-flows/:id', (req, res, next) => {
  try {
    const id = requireId(req.params.id, 'id')
    requireCryptoCashFlow(id)
    deleteCryptoCashFlow(id)
    res.status(204).end()
  } catch (e) {
    next(e)
  }
})

// ---- 快照 ----

/**
 * 解析持仓行。
 *
 * 数量允许为 0：清仓的币种留在快照里显示 $0，比悄悄消失更能说明「这个币我已经没有了」。
 * 同一币种重复出现直接报错，不做合并——两行 BTC 到底是笔误还是想分交易所记，
 * 系统猜不出来，而猜错会把数量翻倍。
 */
function parseHoldings(v: unknown): HoldingInput[] {
  if (!Array.isArray(v)) throw badRequest('持仓必须是数组')
  const seen = new Set<string>()
  return v.map((raw) => {
    const h = parseBody(raw)
    const symbol = parseSymbol(h.symbol)
    if (seen.has(symbol)) throw badRequest(`${symbol} 重复出现，请合并成一行`)
    seen.add(symbol)
    return {
      symbol,
      quantity: requireNumber(h.quantity, `${symbol} 数量`, { min: 0 }),
      manualPrice: optionalNumber(h.manualPrice, `${symbol} 单价`, { exclusiveMin: 0 }) ?? null,
    }
  })
}

function parseSnapshotBody(body: unknown) {
  const b = parseBody(body)
  return {
    date: requireDate(b.date, '日期'),
    note: optionalString(b.note, '备注'),
    holdings: parseHoldings(b.holdings),
  }
}

cryptoRouter.get('/snapshots', (_req, res, next) => {
  try {
    res.json({ items: listCryptoSnapshots() })
  } catch (e) {
    next(e)
  }
})

/**
 * 提交前的总值预览。
 *
 * 单独开一个端点而不是让前端自己乘：缺价的币种必须在提交前当场暴露出来。
 * 快照一旦存下去，当时的价格就再也补不回来——本模块不抓历史行情。
 */
cryptoRouter.post('/snapshots/preview', async (req, res, next) => {
  try {
    res.json(await previewSnapshotTotal(parseHoldings(parseBody(req.body).holdings)))
  } catch (e) {
    next(e)
  }
})

cryptoRouter.post('/snapshots', async (req, res, next) => {
  try {
    const input = parseSnapshotBody(req.body)
    const holdings = await freezeHoldingPrices(input.holdings)
    res.status(201).json(insertCryptoSnapshot({ ...input, holdings }))
  } catch (e) {
    next(e)
  }
})

/**
 * 编辑快照时保留已有币种的冻结价格。
 *
 * frozen_price 描述的是快照日期当时的价格，不能因为用户后来改了备注或数量就拿
 * 编辑当天的行情补写。尤其原来缺价的行必须继续为 null，否则会制造一条看似完整、
 * 实际混入未来价格的历史记录。只有新增币种才按当前取价链补价格。
 */
cryptoRouter.put('/snapshots/:id', async (req, res, next) => {
  try {
    const id = requireId(req.params.id, 'id')
    const existing = requireCryptoSnapshot(id)
    const input = parseSnapshotBody(req.body)
    const existingPrices = new Map(existing.holdings.map((h) => [h.symbol, h.frozenPrice]))
    const holdings = await freezeHoldingPrices(input.holdings, { preservePrices: existingPrices })
    res.json(updateCryptoSnapshot(id, { ...input, holdings }))
  } catch (e) {
    next(e)
  }
})

cryptoRouter.delete('/snapshots/:id', (req, res, next) => {
  try {
    const id = requireId(req.params.id, 'id')
    requireCryptoSnapshot(id)
    deleteCryptoSnapshot(id)
    res.status(204).end()
  } catch (e) {
    next(e)
  }
})

// ---- 行情 ----

cryptoRouter.get('/search', (req, res, next) => {
  try {
    res.json({ items: searchCryptoSymbols(typeof req.query.q === 'string' ? req.query.q : '') })
  } catch (e) {
    next(e)
  }
})

cryptoRouter.put('/quotes/:symbol/manual-price', (req, res, next) => {
  try {
    const symbol = parseSymbol(req.params.symbol)
    const price = requireNumber(parseBody(req.body).price, '单价', { exclusiveMin: 0 })
    res.json(setCryptoManualPrice(symbol, price))
  } catch (e) {
    next(e)
  }
})

cryptoRouter.delete('/quotes/:symbol/manual-price', (req, res, next) => {
  try {
    clearCryptoManualPrice(parseSymbol(req.params.symbol))
    res.status(204).end()
  } catch (e) {
    next(e)
  }
})
