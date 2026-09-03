import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { render, screen, within } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import { ValuationIssues } from '../src/components/ValuationIssues'
import { snapshotSeries, valuationIssue } from './fixtures'

/**
 * 窄屏与无障碍。
 *
 * jsdom 不跑 CSS，所以布局分成两半验证：结构和标签在这里用 DOM 断言，
 * 断行、换列这类只有样式表能表达的，直接读 styles.css 检查规则在不在。
 * 后者比看起来有用——这些规则是「窄屏别把卡片撑破」的唯一实现，
 * 删掉了没有任何测试会红，直到有人拿手机打开这一页。
 *
 * 用 process.cwd() 而不是 import.meta.url：Vite 转换测试文件时会把它改写成
 * 一个 http 形式的模块 URL，fileURLToPath 当场抛「must be of scheme file」。
 * vitest 固定在 web/ 下跑（配置在这里），cwd 是稳的。
 */
const CSS = readFileSync(join(process.cwd(), 'src/styles.css'), 'utf8')

/**
 * 取出包含某条选择器的那个 @media 块。
 *
 * 不能按「最后一个 560px 断点」定位：同一个断点下可以有好几块互不相干的规则，
 * 新增一块就会把这里指到别处去，测试红了却和被测的东西毫无关系。
 * 按大括号配对切出完整块，断言才只依赖自己关心的那一块。
 */
function mediaBlockContaining(query: string, selector: string): string {
  for (let at = CSS.indexOf(query); at !== -1; at = CSS.indexOf(query, at + 1)) {
    const open = CSS.indexOf('{', at)
    let depth = 0
    for (let i = open; i < CSS.length; i++) {
      if (CSS[i] === '{') depth++
      else if (CSS[i] === '}' && --depth === 0) {
        const block = CSS.slice(open, i + 1)
        if (block.includes(selector)) return block
        at = i
        break
      }
    }
  }
  return ''
}

function renderIssues(data = snapshotSeries({ valuationIssues: [valuationIssue()] })) {
  return render(
    <ValuationIssues data={data} onRebuild={vi.fn()} rebuilding={false} onChanged={vi.fn()} />,
  )
}

describe('窄屏可读', () => {
  it('长合约名允许在任意位置断开，不会把卡片顶宽', () => {
    expect(CSS).toMatch(/\.issue__symbol\s*\{[^}]*overflow-wrap:\s*anywhere/)
    // 后端的 detail 里含着完整 OCC 代码和供应商报错，同样可能是一长串没有空格的字符
    expect(CSS).toMatch(/\.issue__detail\s*\{[^}]*overflow-wrap:\s*anywhere/)
  })

  it('补录按钮里的合约名可以折行，不用 nowrap 撑破布局', () => {
    // .btn 默认 white-space: nowrap，带合约名的按钮必须显式覆盖掉
    expect(CSS).toMatch(/\.issue__fix\s*\{[^}]*white-space:\s*normal/)
  })

  it('标签行在窄屏换行而不是挤成一行', () => {
    expect(CSS).toMatch(/\.issue__head\s*\{[^}]*flex-wrap:\s*wrap/)
    expect(CSS).toMatch(/\.issue-list__foot\s*\{[^}]*flex-wrap:\s*wrap/)
  })

  it('手工价列表在 560px 以下把备注放到独立一行', () => {
    const narrow = mediaBlockContaining('@media (max-width: 560px)', '.manual-history__note')
    expect(narrow).toMatch(/\.manual-history__note\s*\{[^}]*grid-column:\s*1 \/ -1/)
    expect(narrow).toMatch(/\.manual-history__note\s*\{[^}]*white-space:\s*normal/)
  })

  it('用列表而不是表格，窄屏不会产生横向滚动', () => {
    renderIssues()
    expect(screen.getByRole('list')).toBeInTheDocument()
    expect(screen.queryByRole('table')).not.toBeInTheDocument()
  })
})

describe('状态不只靠颜色', () => {
  it('自动重试与卡住各有自己的文字标签', () => {
    renderIssues(
      snapshotSeries({
        valuationIssues: [
          valuationIssue(),
          valuationIssue({
            reason: 'PENDING_RETRY',
            retryable: true,
            symbol: 'SGOV',
            assetClass: 'STOCK',
            from: '2026-02-10',
            to: '2026-02-10',
          }),
        ],
      }),
    )
    const [blocked, retrying] = screen.getAllByRole('listitem')
    expect(within(blocked).getByText('缺期权历史行情')).toBeInTheDocument()
    expect(within(retrying).getByText('自动重试中')).toBeInTheDocument()
  })

  it('两档状态标签的底色和文字色都取自主题变量，跟着明暗主题走', () => {
    for (const cls of ['.tag--blocked', '.tag--retrying', '.tag--asset']) {
      const rule = CSS.slice(CSS.indexOf(cls), CSS.indexOf(cls) + 260)
      expect(rule).toMatch(/background:\s*(var\(--|transparent)/)
      expect(rule).toMatch(/color:\s*var\(--/)
      // 硬编码的十六进制色在另一套主题下必然对比度失效
      expect(rule).not.toMatch(/#[0-9a-f]{3,6}/i)
    }
  })
})

describe('无障碍', () => {
  it('整块有可访问名，读屏能定位', () => {
    renderIssues()
    expect(screen.getByRole('region', { name: '估值问题' })).toBeInTheDocument()
  })

  it('诊断生成中的提示是 live region，会被自动播报', () => {
    renderIssues(snapshotSeries({ coverage: { valuationIssuesPendingFrom: '2026-01-05' } }))
    expect(screen.getByRole('status')).toBeInTheDocument()
  })

  it('操作按钮都有可读名字，不靠图标传意', () => {
    renderIssues()
    for (const button of screen.getAllByRole('button')) {
      expect(button).toHaveAccessibleName()
    }
  })
})
