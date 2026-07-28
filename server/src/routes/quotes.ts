import { Router } from 'express'
import { refreshAllQuotes } from '../services/portfolio.js'
import { clearManualPrice, searchSymbols, setManualPrice } from '../services/quotes.js'
import { asyncHandler } from '../util/async-handler.js'
import { normalizeInstrumentSymbol, requireNumber, requireString } from '../util/validate.js'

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

export const symbolsRouter = Router()

symbolsRouter.get(
  '/search',
  asyncHandler(async (req, res) => {
    const q = requireString(req.query.q, '搜索关键词', 60)
    res.json({ items: await searchSymbols(q) })
  }),
)
