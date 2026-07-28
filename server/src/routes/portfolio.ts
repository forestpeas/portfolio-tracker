import { Router } from 'express'
import { getHoldingDetail, getPortfolio } from '../services/portfolio.js'
import { asyncHandler } from '../util/async-handler.js'
import { normalizeInstrumentSymbol } from '../util/validate.js'

export const portfolioRouter = Router()

portfolioRouter.get(
  '/',
  asyncHandler(async (req, res) => {
    const refresh = req.query.refresh === '1' || req.query.refresh === 'true'
    res.json(await getPortfolio({ refresh }))
  }),
)

portfolioRouter.get(
  '/holdings/:symbol',
  asyncHandler(async (req, res) => {
    const symbol = normalizeInstrumentSymbol(req.params.symbol)
    res.json(await getHoldingDetail(symbol))
  }),
)
