import { Router } from 'express'
import {
  getHoldingDetail,
  getHoldingSecurityTypes,
  getPortfolio,
  getStoredHoldingSecurityTypes,
} from '../services/portfolio.js'
import { asyncHandler } from '../util/async-handler.js'
import { normalizeInstrumentSymbol } from '../util/validate.js'

export const portfolioRouter = Router()

portfolioRouter.get(
  '/',
  asyncHandler(async (req, res) => {
    const refresh = req.query.refresh === '1' || req.query.refresh === 'true'
    const portfolio = await getPortfolio({ refresh })
    if (req.query.securityTypes === '1') {
      const securityTypes = Object.fromEntries(getStoredHoldingSecurityTypes([
        ...portfolio.holdings, ...portfolio.closedHoldings,
      ]))
      res.json({ ...portfolio, securityTypes })
      return
    }
    res.json(portfolio)
  }),
)

portfolioRouter.get(
  '/security-types',
  asyncHandler(async (req, res) => {
    const { holdings, closedHoldings } = await getPortfolio({ cachedOnly: true })
    const visible = req.query.includeClosed === '1' ? [...holdings, ...closedHoldings] : holdings
    res.json(await getHoldingSecurityTypes(visible))
  }),
)

portfolioRouter.get(
  '/holdings/:symbol',
  asyncHandler(async (req, res) => {
    const symbol = normalizeInstrumentSymbol(req.params.symbol)
    res.json(await getHoldingDetail(symbol))
  }),
)
