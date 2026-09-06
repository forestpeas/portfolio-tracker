import { render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { MemoryRouter } from 'react-router-dom'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Allocation } from '../src/pages/Allocation'
import { api } from '../src/api/client'
import type { AllocationAsset, AllocationGroup, AllocationResponse, ClassificationResponse } from '../src/allocation-types'

const theme = { id: 1, name: '加密生态', builtin: true }
const cash = { id: 2, name: '现金仓位', builtin: true }
function asset(id: string, kind: AllocationAsset['kind'], value: number | null, extra: Partial<AllocationAsset> = {}): AllocationAsset {
  const symbol = id.split(':')[1]
  return { id, classificationId: id, symbol, name: null, kind, side: 'ASSET', value, weight: value === null ? null : value / 1000, industry: 'unclassified', industryLabel: '未分类', themes: [theme], parts: [], isManualPrice: false, quoteStale: false, priceUpdatedAt: null, uncoveredQuantity: 0, ...extra }
}
function group(id: string, label: string, rows: AllocationAsset[]): AllocationGroup {
  const positive = rows.filter((a) => a.side === 'ASSET')
  const debt = rows.filter((a) => a.side === 'LIABILITY')
  const assets = positive.reduce((sum, a) => sum + (a.value ?? 0), 0)
  return { id, label, assets, liabilities: debt.reduce((sum, a) => sum + (a.value ?? 0), 0), weight: positive.length && positive.every((a) => a.value === null) ? null : assets / 1000, count: rows.length, missingCount: rows.filter((a) => a.value === null).length, assetCount: positive.length, liabilityCount: debt.length, missingAssetCount: positive.filter((a) => a.value === null).length, missingLiabilityCount: debt.filter((a) => a.value === null).length, assetIds: rows.map((a) => a.id) }
}
function overview(): AllocationResponse {
  const assets = [asset('STOCK:MSTR', 'STOCK', 300), asset('STOCK:CRCL', 'STOCK', 100), asset('CRYPTO:BTC', 'CRYPTO', 400), asset('STOCK:SGOV', 'CASH', 200, { themes: [cash] })]
  return {
    summary: { positiveAssets: 1000, liabilities: 0, netAssets: 1000, stockPnl: 150, cryptoPnl: -25, totalPnl: 125, complete: true, largestHolding: { id: 'CRYPTO:BTC', symbol: 'BTC', value: 400, weight: 0.4 }, topFiveWeight: 0.8, cashWeight: 0.2, stablecoinWeight: 0 },
    assets, distributions: { assetType: [group('STOCK', '股票', assets.slice(0, 2)), group('CRYPTO', '加密资产', [assets[2]]), group('CASH', '现金仓位', [assets[3]])], theme: [group('1', theme.name, assets.slice(0, 3)), group('cash', cash.name, [assets[3]])] },
    issues: [], sources: { stocksUpdatedAt: null, cryptoUpdatedAt: null, cryptoSnapshotDate: '2026-09-01' },
  }
}
function classifications(): ClassificationResponse {
  return { themes: [theme, cash], industries: [], items: overview().assets.map((a) => ({
    assetId: a.id, kind: a.id.startsWith('STOCK') ? 'STOCK' : 'CRYPTO', symbol: a.symbol, name: null, industry: null, industryLabel: '未分类', automaticIndustry: null, industryMode: 'AUTO', industryUpdatedAt: null, themes: a.themes, themesMode: 'AUTO', stablecoin: false, stablecoinMode: 'AUTO',
  })) }
}
function mount(data = overview()) {
  vi.spyOn(api, 'getAllocation').mockResolvedValue(data)
  vi.spyOn(api, 'getAssetClassifications').mockResolvedValue(classifications())
  render(<MemoryRouter><Allocation /></MemoryRouter>)
}
afterEach(() => vi.restoreAllMocks())
describe('资产分布', () => {
  it('展示带盈亏符号的合计与两本账明细，未知收益不显示为零', async () => {
    const data = overview()
    mount(data)
    const pnl = within(await screen.findByRole('region', { name: '盈亏汇总' }))
    expect(pnl.getByText('+$125.00')).toHaveClass('pnl-up')
    expect(pnl.getByText('+$150.00')).toBeInTheDocument()
    expect(pnl.getByText('-$25.00')).toHaveClass('pnl-down')
    vi.mocked(api.getAllocation).mockResolvedValue({ ...data, summary: { ...data.summary, cryptoPnl: null, totalPnl: null } })
    await userEvent.setup().click(screen.getByRole('button', { name: '刷新行情' }))
    await waitFor(() => expect(pnl.getAllByText('—')).toHaveLength(2))
    expect(pnl.getByRole('link', { name: '加密货币' })).toHaveAttribute('href', '/crypto')
  })
  it('直接展示跨资产主题成员、总占比和类型贡献，移除重复视图', async () => {
    mount()
    const crypto = within(await screen.findByRole('region', { name: '加密生态组成' }))
    expect(crypto.getByText('MSTR')).toBeInTheDocument()
    expect(crypto.getByText('CRCL')).toBeInTheDocument()
    expect(crypto.getByText('BTC')).toBeInTheDocument()
    expect(crypto.getByText('80.00%')).toBeInTheDocument()
    expect(crypto.getByText('股票 40.00%')).toBeInTheDocument()
    expect(crypto.getByText('加密资产 40.00%')).toBeInTheDocument()
    expect(screen.getByRole('img', { name: '资产类型占比：股票 40.00%，加密资产 40.00%，现金仓位 20.00%' })).toBeInTheDocument()
    expect(screen.queryByRole('table')).not.toBeInTheDocument()
    for (const label of ['行业分布', '平台分布', '持仓明细', '管理分类']) expect(screen.queryByText(label)).not.toBeInTheDocument()
    const cashGroup = within(screen.getByRole('region', { name: '现金仓位组成' }))
    expect(cashGroup.getByText('SGOV')).toBeInTheDocument()
    expect(cashGroup.getAllByText('20.00%')).toHaveLength(2)
    expect(screen.getByText(/现金仓位含券商正现金余额与 SGOV/)).toBeInTheDocument()
  })
  it('主题重叠时提示不能相加，仍直接显示各主题成员', async () => {
    const data = overview(); const custom = { id: 3, name: '成长', builtin: false }
    data.assets[0].themes.push(custom)
    data.distributions.theme.push(group('3', '成长', [data.assets[0]]))
    mount(data)
    expect(await screen.findByText(/主题占比不可相加/)).toBeInTheDocument()
    expect(within(screen.getByRole('region', { name: '成长组成' })).getByText('MSTR')).toBeInTheDocument()
  })
  it('缺价负债保留于主题内，使用已估值口径且不显示零金额', async () => {
    const data = overview(); data.summary.complete = false
    const debt = asset('OPTION:MSTR CALL:SHORT', 'SHORT_OPTION', null, { classificationId: 'STOCK:MSTR', side: 'LIABILITY', uncoveredQuantity: 1 })
    data.assets.push(debt)
    data.distributions.assetType.push(group('SHORT_OPTION', '期权回补负债', [debt]))
    data.distributions.theme[0] = group('1', theme.name, [...data.assets.slice(0, 3), debt])
    data.issues = [{ code: 'MISSING_PRICE', message: 'MSTR CALL 回补负债缺少价格，尚未计入。', href: '/dashboard', affectsValuation: true }]
    mount(data)
    expect(await screen.findByText('已估值净额')).toBeInTheDocument()
    expect(screen.getByText(/缺失负债也可能使净值偏高/)).toBeInTheDocument()
    const crypto = within(screen.getByRole('region', { name: '加密生态组成' }))
    expect(crypto.getByText('负债 未估值')).toBeInTheDocument()
    expect(crypto.getByText('不计入占比')).toBeInTheDocument()
    expect(crypto.getByRole('link', { name: '1 张未覆盖 · 查看期权' })).toHaveAttribute('href', '/dashboard')
    expect(crypto.queryByText('$0.00')).not.toBeInTheDocument()
  })
  it('从成员直接编辑并在保存后用缓存重算，关闭后焦点回到入口', async () => {
    const user = userEvent.setup(); mount()
    const next = classifications(); next.items[0].themes = []; next.items[0].themesMode = 'MANUAL'
    const save = vi.spyOn(api, 'patchAssetClassifications').mockResolvedValue(next)
    const entry = await screen.findByRole('button', { name: '调整 MSTR 主题' })
    await user.click(entry)
    const checkbox = await screen.findByRole('checkbox', { name: '加密生态' })
    expect(checkbox).toBeChecked()
    await user.click(checkbox)
    await user.click(screen.getByRole('button', { name: '保存主题' }))
    await waitFor(() => expect(save).toHaveBeenCalledWith({ assetIds: ['STOCK:MSTR'], themes: { mode: 'REPLACE', ids: [] } }))
    await waitFor(() => expect(api.getAllocation).toHaveBeenLastCalledWith({ cachedOnly: true }))
    await user.click(screen.getByRole('button', { name: '完成' }))
    expect(entry).toHaveFocus()
  })
  it('零分母不会画出有效占比，仍保留未估值资产', async () => {
    const data = overview(); data.assets = [asset('STOCK:MSTR', 'STOCK', null)]
    data.summary = { ...data.summary, positiveAssets: 0, netAssets: 0, complete: false, largestHolding: null, topFiveWeight: null, cashWeight: null }
    data.distributions = { assetType: [group('STOCK', '股票', data.assets)], theme: [group('1', theme.name, data.assets)] }
    mount(data)
    expect(await screen.findByText(/暂无可计算占比的正资产/)).toBeInTheDocument()
    expect(screen.getByRole('img', { name: '资产类型占比：股票 —' })).toBeEmptyDOMElement()
    expect(within(screen.getByRole('region', { name: '加密生态组成' })).getByText('MSTR')).toBeInTheDocument()
  })
  it('刷新失败保留结果并可重试；空数据提供录入入口', async () => {
    const user = userEvent.setup(); const data = overview(); data.assets = []; data.summary.largestHolding = null
    mount(data)
    expect(await screen.findByText(/还没有可统计的资产/)).toBeInTheDocument()
    vi.mocked(api.getAllocation).mockRejectedValueOnce(new Error('连接中断'))
    await user.click(screen.getByRole('button', { name: '刷新行情' }))
    expect(await screen.findByText('连接中断')).toBeInTheDocument()
    expect(screen.getByRole('region', { name: '资产与负债汇总' })).toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: '重试加载' }))
    await waitFor(() => expect(screen.queryByText('连接中断')).not.toBeInTheDocument())
  })
})
