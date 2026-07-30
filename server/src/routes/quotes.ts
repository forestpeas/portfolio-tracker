import { Router } from 'express'
import { refreshAllQuotes } from '../services/portfolio.js'
import { clearManualPrice, searchSymbols, setManualPrice } from '../services/quotes.js'
import {
  deleteManualHistoricalPrice,
  listManualHistoricalPrices,
  setManualHistoricalPrice,
} from '../repo/daily-snapshots.js'
import { getInstrument } from '../repo/instruments.js'
import { asyncHandler } from '../util/async-handler.js'
import { notFound, unprocessable } from '../util/http-error.js'
import { todayLocal } from '../util/date.js'
import {
  normalizeInstrumentSymbol,
  optionalDate,
  optionalString,
  requireDate,
  requireNumber,
  requireString,
} from '../util/validate.js'

export const quotesRouter = Router()

quotesRouter.post(
  '/refresh',
  asyncHandler(async (_req, res) => {
    res.json(await refreshAllQuotes())
  }),
)

quotesRouter.put('/:symbol/manual', (req, res) => {
  const symbol = normalizeInstrumentSymbol(req.params.symbol)
  const price = requireNumber(req.body?.price, '价格', { min: 0 })
  res.json(setManualPrice(symbol, price))
})

quotesRouter.delete('/:symbol/manual', (req, res) => {
  clearManualPrice(normalizeInstrumentSymbol(req.params.symbol))
  res.status(204).end()
})

quotesRouter.get('/:symbol/history/manual', (req, res) => {
  const symbol = normalizeInstrumentSymbol(req.params.symbol)
  const from = optionalDate(req.query.from, '起始日期')
  const to = optionalDate(req.query.to, '截止日期')
  res.json({ items: listManualHistoricalPrices(symbol, from, to) })
})

quotesRouter.put('/:symbol/history/:date/manual', (req, res) => {
  const symbol = normalizeInstrumentSymbol(req.params.symbol)
  if (getInstrument(symbol) === null) throw notFound('标的不存在')
  const date = requireDate(req.params.date, '日期')
  if (date > todayLocal()) throw unprocessable('历史价格日期不能晚于今天')
  const price = requireNumber(req.body?.price, '收盘价', { exclusiveMin: 0 })
  const note = optionalString(req.body?.note, '备注', 500)
  res.json(setManualHistoricalPrice(symbol, date, price, note))
})

quotesRouter.delete('/:symbol/history/:date/manual', (req, res) => {
  const symbol = normalizeInstrumentSymbol(req.params.symbol)
  const date = requireDate(req.params.date, '日期')
  if (!deleteManualHistoricalPrice(symbol, date)) throw notFound('该日没有手工历史价')
  res.status(204).end()
})

export const symbolsRouter = Router()

symbolsRouter.get(
  '/search',
  asyncHandler(async (req, res) => {
    const q = requireString(req.query.q, '搜索关键词', 60)
    res.json({ items: await searchSymbols(q) })
  }),
)
