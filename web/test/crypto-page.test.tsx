import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { MemoryRouter } from 'react-router-dom'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { api } from '../src/api/client'
import { Crypto } from '../src/pages/Crypto'
import type { CryptoHolding, CryptoOverview } from '../src/types'

function holding(patch: Partial<CryptoHolding> = {}): CryptoHolding {
  return {
    symbol: 'BTC',
    name: 'Bitcoin',
    quantity: 0.5,
    price: 77592.01,
    value: 38796.01,
    weight: 1,
    isManualPrice: false,
    manualSetAt: null,
    quoteStale: false,
    quoteFetchedAt: '2026-09-02T06:00:00Z',
    hasAutoQuote: true,
    ...patch,
  }
}

function overview(patch: Partial<CryptoOverview> = {}): CryptoOverview {
  return {
    snapshotDate: '2026-09-01',
    snapshotId: 1,
    totalAssets: 38796.01,
    complete: true,
    missingPriceCount: 0,
    deposit: 30000,
    withdraw: 0,
    netContribution: 30000,
    netGain: 8796.01,
    returnRate: 0.29320033,
    returnUnavailable: null,
    holdings: [holding()],
    quotesUpdatedAt: '2026-09-02T06:00:00Z',
    ...patch,
  }
}

/** 三个接口都要打桩：页面一进来就并发拉总览、快照、出入金 */
function mount(patch: Partial<CryptoOverview> = {}) {
  vi.spyOn(api, 'getCryptoOverview').mockResolvedValue(overview(patch))
  vi.spyOn(api, 'listCryptoSnapshots').mockResolvedValue([])
  vi.spyOn(api, 'listCryptoCashFlows').mockResolvedValue([])
  return render(
    <MemoryRouter>
      <Crypto />
    </MemoryRouter>,
  )
}

afterEach(() => {
  vi.restoreAllMocks()
})

describe('加密货币页', () => {
  it('总资产标明是按实时价，不和历史快照的口径混起来', async () => {
    mount()
    // 只有一个币种时总资产和那一行的价值是同一个数，得指名问总览区那个
    const panel = await screen.findByRole('region', { name: '加密货币总览' })
    expect(within(panel).getByText('$38,796.01')).toBeInTheDocument()
    expect(within(panel).getByText('按实时价')).toBeInTheDocument()
  })

  it('持仓表不出现成本、盈亏、日涨跌这些本模块根本没有的列', async () => {
    mount()
    await screen.findByText('Bitcoin')
    const head = screen.getAllByRole('table')[0].querySelectorAll('thead th')
    expect([...head].map((th) => th.textContent)).toEqual(['币种', '数量', '价格', '价值', '占比'])
  })

  // 缺价的币按 0 计入总资产，数字上完全看不出来。必须有一句话说总资产偏低，
  // 否则用户会拿一个偏低的数当真。
  it('有币种取不到价时说明总资产可能偏低，并给出补救办法', async () => {
    mount({
      complete: false,
      missingPriceCount: 1,
      holdings: [holding(), holding({ symbol: 'FOO', name: null, quantity: 10, price: null, value: null, weight: null, hasAutoQuote: false })],
    })
    expect(await screen.findByText(/1 个币种未取到价格，总资产可能偏低/)).toBeInTheDocument()
    expect(screen.getByText(/点那一行的价格可以手填一个/)).toBeInTheDocument()
  })

  // $0.00 和真的空仓长得一模一样
  it('取不到价的行价值显示成「未知」而不是 $0.00', async () => {
    mount({
      complete: false,
      missingPriceCount: 1,
      holdings: [holding({ symbol: 'FOO', name: null, quantity: 10, price: null, value: null, weight: null, hasAutoQuote: false })],
    })
    const row = (await screen.findByText('FOO')).closest('tr')!
    expect(within(row).getByText('未取到价')).toBeInTheDocument()
    expect(within(row).queryByText('$0.00')).not.toBeInTheDocument()
    expect(within(row).getAllByText('未知')).toHaveLength(2)
  })

  it('清单外的币种标出来需要手填价，不让用户干等自动更新', async () => {
    mount({
      holdings: [holding({ symbol: 'FOO', name: null, price: null, value: null, weight: null, hasAutoQuote: false })],
    })
    expect(await screen.findByText('需手填价')).toBeInTheDocument()
  })

  it('手填过价的行标出来源和时间', async () => {
    mount({
      holdings: [holding({ isManualPrice: true, manualSetAt: '2026-09-02T06:00:00Z' })],
    })
    expect(await screen.findByText('手动价')).toBeInTheDocument()
    expect(screen.getByText(/手动价 ·/)).toBeInTheDocument()
  })

  it('收益率按（当前总资产 − 净投入）÷ 净投入，只有这一个口径', async () => {
    mount()
    expect(await screen.findByText('29.32%')).toBeInTheDocument()
    expect(screen.getByText('（当前总资产 − 净投入）÷ 净投入')).toBeInTheDocument()
    // 用户明确不要时间加权和 XIRR：摆出来只会逼人比较两个本来不可比的数
    expect(screen.queryByText(/XIRR/)).not.toBeInTheDocument()
    expect(screen.queryByText(/时间加权|TWR/)).not.toBeInTheDocument()
  })

  it('还没录入金时说「待录入金」，不印 NaN 或 ∞', async () => {
    mount({
      deposit: 0,
      withdraw: 0,
      netContribution: 0,
      netGain: null,
      returnRate: null,
      returnUnavailable: 'NO_CONTRIBUTION',
    })
    expect(await screen.findByText('待录入金')).toBeInTheDocument()
    expect(screen.queryByText(/NaN|Infinity|∞/)).not.toBeInTheDocument()
  })

  it('净投入为负时说清是本金已全部拿回，不催用户去改什么', async () => {
    mount({
      deposit: 10000,
      withdraw: 15000,
      netContribution: -5000,
      netGain: null,
      returnRate: null,
      returnUnavailable: 'NEGATIVE_CONTRIBUTION',
    })
    expect(await screen.findByText('净投入为负')).toBeInTheDocument()
    expect(screen.getByText(/出金总额已经超过入金总额/)).toBeInTheDocument()
  })

  it('还没建快照时总资产和收益率都说「待建快照」', async () => {
    mount({
      snapshotDate: null,
      snapshotId: null,
      totalAssets: null,
      deposit: 0,
      withdraw: 0,
      netContribution: 0,
      netGain: null,
      returnRate: null,
      returnUnavailable: 'NO_SNAPSHOT',
      holdings: [],
      quotesUpdatedAt: null,
    })
    await waitFor(() => expect(screen.getAllByText('待建快照')).toHaveLength(2))
    expect(screen.getByText(/记一份快照，填上各个币种和数量/)).toBeInTheDocument()
  })

  it('新建快照说明同日冲突不会覆盖，并指向可恢复的编辑入口', async () => {
    mount()
    fireEvent.click(await screen.findByRole('button', { name: '记录快照' }))
    const dialog = await screen.findByRole('dialog', { name: '记录持仓快照' })

    expect(
      within(dialog).getByText(
        '一天只能有一份快照。若这天已有记录，请取消后在「快照历史」中编辑。',
      ),
    ).toBeInTheDocument()
    expect(screen.queryByText(/同一天再记会覆盖/)).not.toBeInTheDocument()
  })

  // 数字本身是对的，只是偏低。不提示的话用户会拿它当准数
  it('总资产不完整时收益率照算，但注明这是下限', async () => {
    mount({
      complete: false,
      missingPriceCount: 1,
      holdings: [holding(), holding({ symbol: 'FOO', name: null, price: null, value: null, weight: null })],
    })
    expect(await screen.findByText('29.32%')).toBeInTheDocument()
    expect(screen.getByText(/基于不完整的总资产计算，实际收益率会更高/)).toBeInTheDocument()
  })
})
