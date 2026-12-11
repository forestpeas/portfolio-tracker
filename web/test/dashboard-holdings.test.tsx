import { fireEvent, render, screen, within } from '@testing-library/react'
import { MemoryRouter } from 'react-router-dom'
import { afterEach, expect, it, vi } from 'vitest'
import { api } from '../src/api/client'
import { Dashboard } from '../src/pages/Dashboard'
import type { Holding, HoldingSecurityTypes, PortfolioResponse } from '../src/types'
import { snapshotSeries } from './fixtures'

function holding(symbol: string, patch: Partial<Holding> = {}): Holding {
  return {
    symbol, name: null, assetClass: 'STOCK', multiplier: 1,
    underlyingSymbol: null, expiry: null, strike: null, optionRight: null,
    quantity: 1, optionPosition: null, avgCost: 100, costBasis: 100, openingPremium: 0,
    price: 100, prevClose: 100, marketValue: 100, unrealizedPnl: 0, unrealizedPnlPct: 0,
    dayChange: 0, dayChangePct: 0, realizedPnl: 0, dividendIncome: 0, dividendYield: 0,
    totalReturn: 0, weight: 0.25, isManualPrice: false, manualSetAt: null,
    quoteStale: false, quoteFetchedAt: null, coverageStatus: null, coveredQuantity: 0,
    uncoveredQuantity: 0, underlyingSharesRequired: 0, cashCollateralRequired: 0,
    platforms: [],
    ...patch,
  }
}

function mount(
  holdings: Holding[],
  closedHoldings: Holding[] = [],
  enrichment: Promise<HoldingSecurityTypes> = Promise.resolve({}),
  summaryPatch: Partial<PortfolioResponse['summary']> = {},
) {
  const portfolio: PortfolioResponse = {
    holdings, closedHoldings,
    securityTypes: { AAPL: 'STOCK', QQQ: 'ETF', GLD: 'ETF' },
    platforms: [],
    quotesUpdatedAt: null,
    summary: {
      marketValue: 100, costBasis: 100, unrealizedPnl: 0, unrealizedPnlPct: 0,
      dayChange: 0, dayChangePct: 0, realizedPnl: 0, dividendIncome: 0, totalPnl: 0,
      cashBalance: 0, totalAssets: 100, cashTracked: false, cashPartial: false,
      holdingCount: holdings.length, hasMissingPrice: false,
      ...summaryPatch,
    },
  }
  vi.spyOn(api, 'getPortfolio').mockResolvedValue(portfolio)
  const lookup = vi.spyOn(api, 'getHoldingSecurityTypes').mockReturnValue(enrichment)
  vi.spyOn(api, 'getSnapshots').mockResolvedValue(snapshotSeries())
  render(<MemoryRouter><Dashboard /></MemoryRouter>)
  return lookup
}

afterEach(() => vi.restoreAllMocks())

it.each([
  { cashBalance: 300, totalAssets: 400, label: '（75.00%）' },
  { cashBalance: -50, totalAssets: 50, label: '（-100.00%）' },
  { cashBalance: -100, totalAssets: 0, label: null },
])('总览现金占比使用同一笔总资产金额（$totalAssets）', async ({ cashBalance, totalAssets, label }) => {
  mount([holding('AAPL')], [], undefined, { cashBalance, totalAssets, cashPartial: true })

  const overview = screen.getByRole('region', { name: '资产总览' })
  await within(overview).findByText('部分现金未录')
  const weight = within(overview).queryByTitle('现金占总资产比例')
  if (label === null) {
    expect(weight).not.toBeInTheDocument()
  } else {
    expect(weight).toHaveTextContent(label)
  }
})

it('个股、ETF、待确认标的和期权分别展示，已清仓 ETF 回到其类别', async () => {
  mount([
    holding('QQQ'),
    holding('AAPL'),
    holding('UNKNOWN'),
    holding('AAPL  300118C00150000', {
      assetClass: 'OPTION', multiplier: 100, expiry: '2030-01-18',
      strike: 150, optionRight: 'CALL', underlyingSymbol: 'AAPL', optionPosition: 'LONG',
    }),
  ], [holding('GLD', { quantity: 0 })])

  const stocks = await screen.findByRole('table', { name: '个股持仓' })
  const etfs = screen.getByRole('table', { name: 'ETF 持仓' })
  expect(screen.queryByRole('heading', { name: '持仓明细' })).not.toBeInTheDocument()
  expect(screen.getAllByRole('heading', { name: '个股持仓' })).toHaveLength(1)
  expect(within(stocks).getByText('AAPL')).toBeInTheDocument()
  expect(within(stocks).queryByText('QQQ')).not.toBeInTheDocument()
  expect(within(etfs).getByText('QQQ')).toBeInTheDocument()
  expect(within(screen.getByRole('table', { name: '类型待确认' })).getByText('UNKNOWN')).toBeInTheDocument()
  expect(screen.getByRole('table', { name: '期权持仓' })).toBeInTheDocument()
  expect(within(etfs).queryByText('GLD')).not.toBeInTheDocument()

  fireEvent.click(screen.getByRole('button', { name: '显示已清仓（1）' }))
  expect(within(etfs).getByText('GLD')).toBeInTheDocument()
  fireEvent.click(screen.getByRole('button', { name: '隐藏已清仓' }))
  expect(within(etfs).queryByText('GLD')).not.toBeInTheDocument()
})

it('仅持有 ETF 时不渲染空的个股区块', async () => {
  mount([holding('QQQ')])
  expect(await screen.findByRole('table', { name: 'ETF 持仓' })).toBeInTheDocument()
  expect(screen.queryByRole('heading', { name: '个股持仓' })).not.toBeInTheDocument()
})

it('显示已清仓个股时首个分组标题更新，开关保留键盘焦点', async () => {
  mount([holding('QQQ')], [holding('AAPL', { quantity: 0 })])
  const toggle = await screen.findByRole('button', { name: '显示已清仓（1）' })
  expect(within(toggle.parentElement!).getByRole('heading', { name: 'ETF 持仓' })).toBeInTheDocument()

  toggle.focus()
  fireEvent.click(toggle)
  expect(within(toggle.parentElement!).getByRole('heading', { name: '个股持仓' })).toBeInTheDocument()
  expect(screen.getAllByRole('heading', { name: 'ETF 持仓' })).toHaveLength(1)
  expect(toggle).toHaveFocus()
})

it('展开已清仓持仓后先显示标的，分类返回后再移入 ETF 区块', async () => {
  let resolveTypes!: (types: HoldingSecurityTypes) => void
  const enrichment = new Promise<HoldingSecurityTypes>((resolve) => { resolveTypes = resolve })
  const lookup = mount([holding('AAPL')], [holding('IEF', { quantity: 0 })], enrichment)

  const toggle = await screen.findByRole('button', { name: '显示已清仓（1）' })
  expect(lookup).not.toHaveBeenCalled()
  fireEvent.click(toggle)
  expect(lookup).toHaveBeenCalledWith(true)
  const unknown = screen.getByRole('table', { name: '类型待确认' })
  expect(within(unknown).getByText('IEF')).toBeInTheDocument()

  resolveTypes({ IEF: 'ETF' })
  expect(within(await screen.findByRole('table', { name: 'ETF 持仓' })).getByText('IEF')).toBeInTheDocument()
  expect(screen.queryByRole('table', { name: '类型待确认' })).not.toBeInTheDocument()
})
