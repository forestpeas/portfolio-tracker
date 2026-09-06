import { render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { AssetClassificationEditor } from '../src/components/AssetClassificationEditor'
import { api } from '../src/api/client'
import type { AssetClassification, ClassificationResponse } from '../src/allocation-types'

const cryptoTheme = { id: 1, name: '加密与区块链', builtin: true }
const growthTheme = { id: 2, name: '成长股', builtin: false }

function classifications(): ClassificationResponse {
  function asset(assetId: string): AssetClassification {
    return {
      assetId, symbol: assetId.split(':')[1], kind: assetId.startsWith('STOCK') ? 'STOCK' : 'CRYPTO', name: null,
      industry: null, industryLabel: '未分类', automaticIndustry: null, industryMode: 'AUTO', industryUpdatedAt: null,
      themes: [cryptoTheme], themesMode: 'AUTO', stablecoin: false, stablecoinMode: 'AUTO',
    }
  }
  return { themes: [cryptoTheme, growthTheme], industries: [], items: ['STOCK:MSTR', 'STOCK:CRCL', 'CRYPTO:BTC'].map(asset) }
}

function mount(initialId: string | null = 'STOCK:MSTR', data = classifications()) {
  vi.spyOn(api, 'getAssetClassifications').mockResolvedValue(data)
  const onChanged = vi.fn()
  const onClose = vi.fn()
  const result = render(<AssetClassificationEditor initialId={initialId} onChanged={onChanged} onClose={onClose} />)
  return { ...result, onChanged, onClose }
}

afterEach(() => vi.restoreAllMocks())

describe('调整资产主题', () => {
  it('直接展示所选资产的主题，搜索不丢失当前选择', async () => {
    const user = userEvent.setup()
    mount('STOCK:CRCL')
    expect(await screen.findByRole('heading', { name: 'CRCL 的主题' })).toBeInTheDocument()
    expect(screen.getByRole('checkbox', { name: '加密与区块链' })).toBeChecked()
    expect(screen.queryByLabelText('行业')).not.toBeInTheDocument()
    expect(screen.queryByRole('combobox')).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: '保存主题' })).toBeDisabled()
    await user.type(screen.getByRole('searchbox', { name: '查找资产' }), 'mstr')
    expect(screen.getByRole('button', { name: '选择 MSTR 股票' })).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: '选择 CRCL 股票' })).not.toBeInTheDocument()
    expect(screen.getByRole('heading', { name: 'CRCL 的主题' })).toBeInTheDocument()
  })

  it('保存失败保留勾选，重试成功只提交当前资产的主题', async () => {
    const user = userEvent.setup()
    const { onChanged } = mount()
    const result = classifications()
    result.items[0].themes = [cryptoTheme, growthTheme]
    result.items[0].themesMode = 'MANUAL'
    const save = vi.spyOn(api, 'patchAssetClassifications').mockRejectedValueOnce(new Error('保存失败，请重试')).mockResolvedValue(result)
    await user.click(await screen.findByRole('checkbox', { name: '成长股' }))
    await user.click(screen.getByRole('button', { name: '保存主题' }))
    expect(await screen.findByRole('alert')).toHaveTextContent('保存失败，请重试')
    expect(screen.getByRole('checkbox', { name: '成长股' })).toBeChecked()
    expect(onChanged).not.toHaveBeenCalled()
    await user.click(screen.getByRole('button', { name: '保存主题' }))
    await waitFor(() => expect(screen.getByRole('button', { name: '保存主题' })).toBeDisabled())
    expect(save).toHaveBeenLastCalledWith({ assetIds: ['STOCK:MSTR'], themes: { mode: 'REPLACE', ids: [1, 2] } })
    expect(onChanged).toHaveBeenCalledTimes(1)
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
  })

  it('未使用的内置主题折叠展示，隐藏草稿在切换和保存其他资产后仍保留', async () => {
    const user = userEvent.setup()
    const technology = { id: 3, name: '科技', builtin: true }
    const energy = { id: 4, name: '能源', builtin: true }
    const data = classifications()
    data.themes.push(technology, energy)
    mount('STOCK:MSTR', data)
    await screen.findByRole('heading', { name: 'MSTR 的主题' })
    expect(screen.getByRole('checkbox', { name: '成长股' })).toBeVisible()
    expect(screen.getByRole('checkbox', { name: '科技' })).not.toBeVisible()
    const more = screen.getByText('更多主题（2）')
    await user.click(more)
    const technologyChoice = screen.getByRole('checkbox', { name: '科技' })
    await user.click(technologyChoice)
    expect(technologyChoice.closest('details')).toBe(more.closest('details'))
    expect(more.closest('details')).toHaveAttribute('open')
    await user.click(more)
    await user.click(screen.getByRole('button', { name: '选择 CRCL 股票' }))
    await user.click(screen.getByRole('checkbox', { name: '成长股' }))
    const afterCrcl = structuredClone(data)
    afterCrcl.items[1].themes = [cryptoTheme, growthTheme]
    afterCrcl.items[1].themesMode = 'MANUAL'
    const afterMstr = structuredClone(afterCrcl)
    afterMstr.items[0].themes = [cryptoTheme, technology]
    afterMstr.items[0].themesMode = 'MANUAL'
    const save = vi.spyOn(api, 'patchAssetClassifications').mockResolvedValueOnce(afterCrcl).mockResolvedValueOnce(afterMstr)
    await user.click(screen.getByRole('button', { name: '保存主题' }))
    await waitFor(() => expect(screen.getByRole('button', { name: '保存主题' })).toBeDisabled())
    await user.click(screen.getByRole('button', { name: '选择 MSTR 股票' }))
    await user.click(more)
    expect(screen.getByRole('checkbox', { name: '科技' })).toBeChecked()
    await user.click(more)
    await user.click(screen.getByRole('button', { name: '保存主题' }))
    await waitFor(() => expect(screen.getByRole('checkbox', { name: '科技' })).toBeVisible())
    expect(save).toHaveBeenLastCalledWith({ assetIds: ['STOCK:MSTR'], themes: { mode: 'REPLACE', ids: [1, 3] } })
    expect(screen.getByRole('checkbox', { name: '科技' }).closest('details')).toBeNull()
    expect(screen.getByText('更多主题（1）')).toBeInTheDocument()
    expect(screen.getByRole('checkbox', { name: '能源' })).not.toBeVisible()
  })

  it('切换资产和来自页面的选择都保留各自草稿，关闭前提示未保存', async () => {
    const user = userEvent.setup()
    const { rerender, onClose, onChanged } = mount()
    await user.click(await screen.findByRole('checkbox', { name: '成长股' }))
    await user.click(screen.getByRole('button', { name: '选择 CRCL 股票' }))
    expect(screen.getByRole('checkbox', { name: '成长股' })).not.toBeChecked()
    expect(screen.getByText('另有 1 个资产尚未保存，切换回来可继续编辑。')).toBeInTheDocument()
    rerender(<AssetClassificationEditor initialId="STOCK:MSTR" selectionVersion={1} onChanged={onChanged} onClose={onClose} />)
    expect(screen.getByRole('heading', { name: 'MSTR 的主题' })).toBeInTheDocument()
    expect(screen.getByRole('checkbox', { name: '成长股' })).toBeChecked()
    rerender(<AssetClassificationEditor initialId="CRYPTO:BTC" onChanged={onChanged} onClose={onClose} />)
    expect(screen.getByRole('heading', { name: 'BTC 的主题' })).toBeInTheDocument()
    rerender(<AssetClassificationEditor initialId="STOCK:MSTR" onChanged={onChanged} onClose={onClose} />)
    expect(screen.getByRole('checkbox', { name: '成长股' })).toBeChecked()
    await user.click(screen.getByRole('button', { name: '完成' }))
    const dialog = within(screen.getByRole('dialog', { name: '还有未保存的修改' }))
    expect(onClose).not.toHaveBeenCalled()
    await user.click(dialog.getByRole('button', { name: '取消' }))
    expect(screen.getByRole('checkbox', { name: '成长股' })).toBeChecked()
    await user.click(screen.getByRole('button', { name: '完成' }))
    await user.click(screen.getByRole('button', { name: '放弃修改并关闭' }))
    expect(onClose).toHaveBeenCalledTimes(1)
  })

  it('可以清空主题，也能用一个动作恢复自动主题', async () => {
    const user = userEvent.setup()
    mount()
    const cleared = classifications()
    cleared.items[0].themes = []
    cleared.items[0].themesMode = 'MANUAL'
    const save = vi.spyOn(api, 'patchAssetClassifications').mockResolvedValueOnce(cleared).mockResolvedValueOnce(classifications())
    await user.click(await screen.findByRole('checkbox', { name: '加密与区块链' }))
    expect(screen.getByText('未勾选主题，保存后会显示为“未分类”。')).toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: '保存主题' }))
    await waitFor(() => expect(save).toHaveBeenCalledWith({ assetIds: ['STOCK:MSTR'], themes: { mode: 'REPLACE', ids: [] } }))
    await user.click(screen.getByRole('button', { name: '恢复自动主题' }))
    await waitFor(() => expect(screen.getByRole('checkbox', { name: '加密与区块链' })).toBeChecked())
    expect(save).toHaveBeenLastCalledWith({ assetIds: ['STOCK:MSTR'], themes: { mode: 'AUTO' } })
    expect(screen.getByRole('button', { name: '恢复自动主题' })).toBeDisabled()
  })

  it('新建主题失败保留名称，成功后自动勾选且不覆盖已有草稿', async () => {
    const user = userEvent.setup()
    mount()
    const created = { id: 3, name: '金融科技', builtin: false }
    const create = vi.spyOn(api, 'createAssetTheme').mockRejectedValueOnce(new Error('名称保存失败')).mockResolvedValue(created)
    const save = vi.spyOn(api, 'patchAssetClassifications').mockResolvedValue(classifications())
    await user.click(await screen.findByRole('checkbox', { name: '成长股' }))
    await user.type(screen.getByRole('textbox', { name: '新建主题' }), '金融科技')
    await user.click(screen.getByRole('button', { name: '新建并勾选' }))
    expect(await screen.findByRole('alert')).toHaveTextContent('名称保存失败')
    expect(screen.getByRole('textbox', { name: '新建主题' })).toHaveValue('金融科技')
    await user.click(screen.getByRole('button', { name: '新建并勾选' }))
    expect(await screen.findByRole('checkbox', { name: '金融科技' })).toBeChecked()
    expect(screen.getByRole('checkbox', { name: '成长股' })).toBeChecked()
    expect(create).toHaveBeenLastCalledWith('金融科技')
    await user.click(screen.getByRole('button', { name: '保存主题' }))
    expect(save).toHaveBeenCalledWith({ assetIds: ['STOCK:MSTR'], themes: { mode: 'REPLACE', ids: [1, 2, 3] } })
  })

  it('稳定币调整可独立保存，恢复自动主题保留稳定币草稿', async () => {
    const user = userEvent.setup()
    const data = classifications()
    data.items[2].themesMode = 'MANUAL'
    data.items[2].themes = [growthTheme]
    mount('CRYPTO:BTC', data)
    const automatic = classifications()
    const stable = classifications()
    stable.items[2].stablecoin = true
    stable.items[2].stablecoinMode = 'MANUAL'
    const save = vi.spyOn(api, 'patchAssetClassifications').mockResolvedValueOnce(automatic).mockResolvedValueOnce(stable)
    await user.click(await screen.findByText('稳定币归类'))
    await user.selectOptions(screen.getByRole('combobox', { name: '资产类型' }), 'YES')
    await user.click(screen.getByRole('button', { name: '恢复自动主题' }))
    await waitFor(() => expect(screen.getByRole('checkbox', { name: '加密与区块链' })).toBeChecked())
    expect(screen.getByRole('combobox', { name: '资产类型' })).toHaveValue('YES')
    await user.click(screen.getByRole('button', { name: '保存主题' }))
    expect(save).toHaveBeenLastCalledWith({ assetIds: ['CRYPTO:BTC'], stablecoin: { mode: 'MANUAL', value: true } })
  })

  it('主题改名和删除收在次要入口，删除后去除草稿中的失效选择', async () => {
    const user = userEvent.setup()
    mount()
    vi.spyOn(api, 'renameAssetTheme').mockResolvedValue({ ...growthTheme, name: '长期成长' })
    vi.spyOn(api, 'deleteAssetTheme').mockResolvedValue(undefined)
    await user.click(await screen.findByRole('checkbox', { name: '成长股' }))
    await user.click(screen.getByText('编辑主题名称'))
    await user.click(screen.getByRole('button', { name: '修改 成长股 的名称' }))
    await user.clear(screen.getByRole('textbox', { name: '主题名称' }))
    await user.type(screen.getByRole('textbox', { name: '主题名称' }), '长期成长')
    await user.click(screen.getByRole('button', { name: '保存名称' }))
    expect(await screen.findByRole('checkbox', { name: '长期成长' })).toBeChecked()
    await user.click(screen.getByRole('button', { name: '删除 长期成长' }))
    await user.click(within(screen.getByRole('dialog', { name: '删除主题' })).getByRole('button', { name: '删除主题' }))
    await waitFor(() => expect(screen.queryByRole('checkbox', { name: '长期成长' })).not.toBeInTheDocument())
    expect(screen.getByRole('button', { name: '保存主题' })).toBeDisabled()
    expect(api.deleteAssetTheme).toHaveBeenCalledWith(2)
  })

  it('请求失败可重试，空资产时给出明确下一步', async () => {
    const user = userEvent.setup()
    const empty = classifications(); empty.items = []
    vi.spyOn(api, 'getAssetClassifications').mockRejectedValueOnce(new Error('网络中断')).mockResolvedValueOnce(empty)
    render(<AssetClassificationEditor initialId={null} onChanged={vi.fn()} onClose={vi.fn()} />)
    expect(await screen.findByRole('alert')).toHaveTextContent('网络中断')
    await user.click(screen.getByRole('button', { name: '重试读取主题' }))
    expect(await screen.findByText(/录入股票交易或加密持仓后/)).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: '保存主题' })).not.toBeInTheDocument()
  })
})
