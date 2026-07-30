import { render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ValuationIssues } from '../src/components/ValuationIssues'
import { api } from '../src/api/client'
import type { ManualHistoricalPrice } from '../src/types'
import { snapshotSeries, valuationIssue } from './fixtures'

const OCC = 'AAPL  260116C00150000'
const CONTRACT = 'AAPL $150 Call 01/16/26'

function renderIssues(
  data = snapshotSeries({ valuationIssues: [valuationIssue()] }),
  props: Partial<Parameters<typeof ValuationIssues>[0]> = {},
) {
  const onRebuild = props.onRebuild ?? vi.fn()
  const onChanged = props.onChanged ?? vi.fn()
  const view = render(
    <ValuationIssues
      data={data}
      onRebuild={onRebuild}
      rebuilding={props.rebuilding ?? false}
      onChanged={onChanged}
    />,
  )
  return { ...view, onRebuild, onChanged }
}

describe('ValuationIssues', () => {
  it('没有问题也没有待生成诊断时整块不出现', () => {
    const { container } = renderIssues(snapshotSeries())
    expect(container).toBeEmptyDOMElement()
  })

  it('逐条列出标的、资产类型、日期范围、原因、后端建议', () => {
    renderIssues()
    const item = screen.getByRole('listitem')
    expect(within(item).getByText(CONTRACT)).toBeInTheDocument()
    expect(within(item).getByText('期权')).toBeInTheDocument()
    expect(within(item).getByText('2026-02-02 至 2026-02-06')).toBeInTheDocument()
    expect(within(item).getByText('缺期权历史行情')).toBeInTheDocument()
    // 后端的 detail 和 action 原样展示，不在前端重新编一套说法
    expect(within(item).getByText(/缓存中没有真实的历史期权收盘价/)).toBeInTheDocument()
    expect(within(item).getByText(/按合约和日期补录真实收盘价/)).toBeInTheDocument()
  })

  it('只影响一天时日期不写成「X 至 X」', () => {
    renderIssues(
      snapshotSeries({
        valuationIssues: [valuationIssue({ from: '2026-02-02', to: '2026-02-02' })],
      }),
    )
    expect(screen.getByText('2026-02-02')).toBeInTheDocument()
    expect(screen.queryByText(/2026-02-02 至/)).not.toBeInTheDocument()
  })

  it('OCC 合约用可读合约名，不印 21 字符机器码', () => {
    renderIssues()
    expect(screen.queryByText(new RegExp(OCC.replace(/\s/g, '\\s')))).not.toBeInTheDocument()
  })

  describe('自动重试', () => {
    it('retryable 时说明系统会自动重试，且不给手工入口', () => {
      renderIssues(
        snapshotSeries({
          valuationIssues: [
            valuationIssue({ reason: 'PENDING_RETRY', retryable: true, symbol: 'SGOV', assetClass: 'STOCK' }),
          ],
        }),
      )
      expect(screen.getByText(/系统会自动重试，无需手工操作/)).toBeInTheDocument()
      expect(screen.getByText('自动重试中')).toBeInTheDocument()
      expect(screen.queryByRole('button', { name: /补录/ })).not.toBeInTheDocument()
    })

    // 状态不能只靠颜色：标签本身要带文字
    it('卡住的问题标出原因文字而不是只有颜色', () => {
      renderIssues()
      expect(screen.getByText('缺期权历史行情')).toBeInTheDocument()
      expect(screen.queryByText('自动重试中')).not.toBeInTheDocument()
    })

    it('原因是 PENDING_RETRY 但 retryable 未置位时同样按自动重试展示', () => {
      renderIssues(
        snapshotSeries({
          valuationIssues: [valuationIssue({ reason: 'PENDING_RETRY', retryable: false })],
        }),
      )
      expect(screen.getByText(/系统会自动重试/)).toBeInTheDocument()
    })
  })

  describe('拆股类问题', () => {
    it('拆股覆盖未验证指向覆盖验证与证券代码，不给补价入口', () => {
      renderIssues(
        snapshotSeries({
          valuationIssues: [
            valuationIssue({
              reason: 'SPLIT_COVERAGE_UNVERIFIED',
              assetClass: 'STOCK',
              symbol: 'GOOGL',
              detail: 'GOOGL 缺少公司行动覆盖验证',
              action: '请检查证券代码或补录缺少的拆股流水',
            }),
          ],
        }),
      )
      expect(screen.getByText(/缺少公司行动覆盖验证/)).toBeInTheDocument()
      expect(screen.getByText(/请检查证券代码/)).toBeInTheDocument()
      expect(screen.getByText(/手工价格没有用/)).toBeInTheDocument()
      expect(screen.queryByRole('button', { name: /补录/ })).not.toBeInTheDocument()
    })

    it('拆股冲突指向核对补齐拆股流水', () => {
      renderIssues(
        snapshotSeries({
          valuationIssues: [
            valuationIssue({
              reason: 'SPLIT_CONFLICT',
              assetClass: 'STOCK',
              symbol: 'GOOGL',
              detail: 'GOOGL 的市场拆股记录与本地拆股流水不一致',
              action: '请核对并补齐所有持有平台的拆股流水后重建快照',
            }),
          ],
        }),
      )
      expect(screen.getByText(/请核对并补齐所有持有平台的拆股流水/)).toBeInTheDocument()
      expect(screen.getByText(/拆股流水，不是价格/)).toBeInTheDocument()
    })

    it('旧价格超期说明的是结转期限', () => {
      renderIssues(
        snapshotSeries({
          valuationIssues: [
            valuationIssue({
              reason: 'STALE_PRICE_EXCEEDED',
              assetClass: 'STOCK',
              symbol: 'SGOV',
              detail: 'SGOV 最近的可用收盘价为 2026-01-20，超过 7 天结转上限',
              action: '请刷新历史行情或检查证券代码',
            }),
          ],
        }),
      )
      expect(screen.getByText('旧价格已超期')).toBeInTheDocument()
      expect(screen.getByText(/超过允许结转的期限/)).toBeInTheDocument()
    })
  })

  describe('旧快照的诊断生成状态', () => {
    // 需求 8：valuationIssues 为空但旧快照仍缺价时，不能继续显示入金归因
    it('显示正在生成详细诊断，并否掉入金归因', () => {
      renderIssues(
        snapshotSeries({ coverage: { valuationIssuesPendingFrom: '2026-01-05' } }),
      )
      const status = screen.getByRole('status')
      expect(within(status).getByText(/正在生成详细诊断/)).toBeInTheDocument()
      expect(within(status).getByText(/现金流水齐不齐全跟它无关/)).toBeInTheDocument()
    })

    it('诊断已经齐全时不显示这条', () => {
      renderIssues()
      expect(screen.queryByText(/正在生成详细诊断/)).not.toBeInTheDocument()
    })
  })

  it('有排队重试的行情时告诉用户不用守着', () => {
    renderIssues(
      snapshotSeries({
        valuationIssues: [valuationIssue()],
        coverage: { marketDataRetryFrom: '2026-02-10' },
      }),
    )
    expect(screen.getByText(/起有行情抓取失败已排队重试/)).toBeInTheDocument()
  })

  it('重算按钮在重算中禁用', () => {
    renderIssues(undefined, { rebuilding: true })
    expect(screen.getByRole('button', { name: /重算中/ })).toBeDisabled()
  })
})

describe('手工补录历史收盘价', () => {
  let items: ManualHistoricalPrice[]

  beforeEach(() => {
    items = []
    vi.spyOn(api, 'listManualHistoricalPrices').mockImplementation(async () => items)
    vi.spyOn(api, 'setManualHistoricalPrice').mockImplementation(async (symbol, date, price, note) => {
      const row: ManualHistoricalPrice = {
        symbol,
        date,
        close: price,
        note: note ?? null,
        createdAt: '2026-03-01T00:00:00Z',
        updatedAt: '2026-03-01T00:00:00Z',
      }
      items = [...items.filter((item) => item.date !== date), row]
      return row
    })
    vi.spyOn(api, 'deleteManualHistoricalPrice').mockImplementation(async (_symbol, date) => {
      items = items.filter((item) => item.date !== date)
    })
  })

  afterEach(() => vi.restoreAllMocks())

  const openDialog = async () => {
    const user = userEvent.setup()
    const view = renderIssues()
    await user.click(screen.getByRole('button', { name: new RegExp(`补录 ${CONTRACT.replace(/\$/g, '\\$')}`) }))
    await screen.findByRole('dialog')
    return { user, ...view }
  }

  it('只对不可自动恢复的期权缺价开放入口', async () => {
    const { user } = await openDialog()
    const dialog = screen.getByRole('dialog')
    expect(within(dialog).getByText(/2026-02-02 至 2026-02-06/)).toBeInTheDocument()
    // 键盘可关闭
    await user.keyboard('{Escape}')
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument())
  })

  // 标题栏的 × 和页脚按钮曾经都叫「关闭」，读屏会连着听到两个同名按钮，
  // 没法判断哪个是哪个
  it('弹窗里没有两个同名按钮', async () => {
    await openDialog()
    const names = screen
      .getAllByRole('button')
      .map((button) => button.getAttribute('aria-label') ?? button.textContent)
    expect(new Set(names).size).toBe(names.length)
  })

  it('保存后提示快照失效并给出重建入口', async () => {
    const { user, onRebuild } = await openDialog()
    await user.type(screen.getByLabelText('收盘价'), '3.25')
    await user.click(screen.getByRole('button', { name: '保存这一天' }))

    await waitFor(() =>
      expect(api.setManualHistoricalPrice).toHaveBeenCalledWith(OCC, '2026-02-02', 3.25, null),
    )
    const receipt = await screen.findByRole('status')
    expect(within(receipt).getByText(/快照已经失效，需要重建/)).toBeInTheDocument()

    await user.click(within(receipt).getByRole('button', { name: '立即重建快照' }))
    expect(onRebuild).toHaveBeenCalled()
  })

  it('价格必须大于 0', async () => {
    const { user } = await openDialog()
    const save = screen.getByRole('button', { name: '保存这一天' })
    expect(save).toBeDisabled()

    await user.type(screen.getByLabelText('收盘价'), '0')
    expect(save).toBeDisabled()
    expect(api.setManualHistoricalPrice).not.toHaveBeenCalled()
  })

  it('已补录的价格列出来，点日期可以改', async () => {
    items = [
      {
        symbol: OCC,
        date: '2026-02-03',
        close: 4.5,
        note: '券商月结单',
        createdAt: '2026-03-01T00:00:00Z',
        updatedAt: '2026-03-01T00:00:00Z',
      },
    ]
    const { user } = await openDialog()
    await screen.findByText('券商月结单')

    // 点日期把原值填回表单：这个界面上「改一条」和「加一条」走同一个 PUT，
    // 表单空着会让人以为原值没了
    await user.click(screen.getByRole('button', { name: '编辑 2026-02-03 的收盘价' }))
    await waitFor(() => expect(screen.getByLabelText('收盘价')).toHaveValue(4.5))
    expect(screen.getByLabelText('来源备注（可选）')).toHaveValue('券商月结单')
  })

  it('删除已补录的价格前确认合约、日期、价格和影响', async () => {
    items = [
      {
        symbol: OCC,
        date: '2026-02-03',
        close: 4.5,
        note: null,
        createdAt: '2026-03-01T00:00:00Z',
        updatedAt: '2026-03-01T00:00:00Z',
      },
    ]
    const { user } = await openDialog()
    await user.click(await screen.findByRole('button', { name: '删除 2026-02-03 的手工收盘价' }))

    const confirmation = screen.getByRole('dialog', { name: '删除手工历史收盘价' })
    expect(within(confirmation).getByText(/2026-02-03/)).toBeInTheDocument()
    expect(within(confirmation).getByText(/\$4\.50/)).toBeInTheDocument()
    expect(within(confirmation).getByText(/重新补录前.*恢复为缺价/)).toBeInTheDocument()
    expect(api.deleteManualHistoricalPrice).not.toHaveBeenCalled()

    await user.click(within(confirmation).getByRole('button', { name: '确认删除' }))

    await waitFor(() =>
      expect(api.deleteManualHistoricalPrice).toHaveBeenCalledWith(OCC, '2026-02-03'),
    )
    expect(await screen.findByText(/快照已经失效，需要重建/)).toBeInTheDocument()
  })

  it('取消删除会保留手工价', async () => {
    items = [
      {
        symbol: OCC,
        date: '2026-02-03',
        close: 4.5,
        note: '券商月结单',
        createdAt: '2026-03-01T00:00:00Z',
        updatedAt: '2026-03-01T00:00:00Z',
      },
    ]
    const { user } = await openDialog()
    await user.click(await screen.findByRole('button', { name: '删除 2026-02-03 的手工收盘价' }))
    expect(screen.getByText(/来源备注为“券商月结单”/)).toBeInTheDocument()

    await user.click(screen.getByRole('button', { name: '取消' }))

    expect(api.deleteManualHistoricalPrice).not.toHaveBeenCalled()
    expect(screen.getByRole('dialog', { name: new RegExp(CONTRACT.replace(/\$/g, '\\$')) }))
      .toBeInTheDocument()
    expect(await screen.findByText('券商月结单')).toBeInTheDocument()
  })

  it('关闭时把「改过数据」告诉页面，页面据此重取快照', async () => {
    const { user, onChanged } = await openDialog()
    await user.type(screen.getByLabelText('收盘价'), '3.25')
    await user.click(screen.getByRole('button', { name: '保存这一天' }))
    await screen.findByRole('status')

    await user.click(screen.getByRole('button', { name: '完成' }))
    await waitFor(() => expect(onChanged).toHaveBeenCalled())
  })

  it('没改过任何东西就关闭，不触发重取', async () => {
    const { user, onChanged } = await openDialog()
    await user.click(screen.getByRole('button', { name: '完成' }))
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument())
    expect(onChanged).not.toHaveBeenCalled()
  })
})
