import { describe, expect, it } from 'vitest'
import { curveNotes } from '../src/components/ReturnsCurve'
import { TWR_MISSING } from '../src/utils/returns'
import {
  ASSET_CLASS_LABEL,
  VALUATION_REASON,
  acceptsManualHistory,
  formatDateRange,
  gapCause,
  isAutoRetrying,
  issueSymbol,
} from '../src/utils/valuation'
import { dailySnapshot, snapshotSeries, valuationIssue } from './fixtures'

describe('formatDateRange', () => {
  it('只影响一天时只显示那一天', () => {
    expect(formatDateRange('2026-02-02', '2026-02-02')).toBe('2026-02-02')
  })

  it('跨日显示起止', () => {
    expect(formatDateRange('2026-02-02', '2026-02-06')).toBe('2026-02-02 至 2026-02-06')
  })
})

describe('isAutoRetrying', () => {
  it('retryable 为真时成立', () => {
    expect(isAutoRetrying(valuationIssue({ reason: 'PRICE_NOT_FOUND', retryable: true }))).toBe(true)
  })

  // 后端给的是两个独立信号：原因说「这次为什么失败」，retryable 说「还会不会再试」。
  // 只认其中一个，另一种组合就会被催着手工操作。
  it('原因是 PENDING_RETRY 时成立，即使 retryable 没置位', () => {
    expect(isAutoRetrying(valuationIssue({ reason: 'PENDING_RETRY', retryable: false }))).toBe(true)
  })

  it('两者都没有时不成立', () => {
    expect(isAutoRetrying(valuationIssue())).toBe(false)
  })
})

describe('acceptsManualHistory', () => {
  it('不可自动恢复的期权缺价可以手工补录', () => {
    expect(acceptsManualHistory(valuationIssue())).toBe(true)
  })

  it('会自动重试的期权不给手工入口', () => {
    expect(acceptsManualHistory(valuationIssue({ reason: 'PENDING_RETRY', retryable: true }))).toBe(
      false,
    )
  })

  // 拆股两类缺的不是价格，补一个手工价只会让净值错得更隐蔽
  it.each(['SPLIT_COVERAGE_UNVERIFIED', 'SPLIT_CONFLICT', 'PRICE_NOT_FOUND'] as const)(
    '股票的 %s 不给手工补价入口',
    (reason) => {
      expect(acceptsManualHistory(valuationIssue({ reason, assetClass: 'STOCK', symbol: 'GOOGL' })))
        .toBe(false)
    },
  )
})

describe('VALUATION_REASON', () => {
  it('六种原因都有标签和解释', () => {
    const reasons = [
      'PRICE_NOT_FOUND',
      'OPTION_HISTORY_UNAVAILABLE',
      'SPLIT_COVERAGE_UNVERIFIED',
      'SPLIT_CONFLICT',
      'STALE_PRICE_EXCEEDED',
      'PENDING_RETRY',
    ] as const
    for (const reason of reasons) {
      expect(VALUATION_REASON[reason].label.length).toBeGreaterThan(0)
      expect(VALUATION_REASON[reason].explain.length).toBeGreaterThan(0)
    }
  })

  // 需求 7 的核心：拆股类问题不能被误导成「补个手工价就好了」
  it('拆股覆盖未验证明说手工价格没用，要的是覆盖验证', () => {
    const { explain } = VALUATION_REASON.SPLIT_COVERAGE_UNVERIFIED
    expect(explain).toContain('公司行动')
    expect(explain).toContain('手工价格没有用')
  })

  it('拆股冲突指向补拆股流水而不是价格', () => {
    expect(VALUATION_REASON.SPLIT_CONFLICT.explain).toContain('拆股流水，不是价格')
  })

  it('旧价格超期说明的是结转期限，不是抓不到价', () => {
    expect(VALUATION_REASON.STALE_PRICE_EXCEEDED.explain).toContain('超过允许结转的期限')
  })

  it('等待重试明说不需要动手', () => {
    expect(VALUATION_REASON.PENDING_RETRY.explain).toContain('不需要动手')
  })
})

describe('issueSymbol', () => {
  it('OCC 合约翻成可读合约名', () => {
    expect(issueSymbol(valuationIssue())).toBe('AAPL $150 Call 01/16/26')
  })

  it('股票原样', () => {
    expect(issueSymbol(valuationIssue({ symbol: 'SGOV', assetClass: 'STOCK' }))).toBe('SGOV')
  })
})

// 以前不管实际缺什么，一律说成「缺现金来源或缺行情」，两个原因的处理方式毫无关系
describe('gapCause', () => {
  it('只缺行情时不提现金', () => {
    const cause = gapCause([dailySnapshot({ hasMissingPrice: true })])
    expect(cause).toMatchObject({ cash: false, price: true })
    expect(cause.text).toBe('缺当天的行情')
  })

  it('只缺现金来源时不提行情', () => {
    const cause = gapCause([dailySnapshot({ cashTracked: false })])
    expect(cause).toMatchObject({ cash: true, price: false })
    expect(cause.text).toContain('入金或期初余额')
  })

  it('两样都缺时都说', () => {
    const cause = gapCause([
      dailySnapshot({ cashTracked: false }),
      dailySnapshot({ date: '2026-02-03', hasMissingPrice: true }),
    ])
    expect(cause).toMatchObject({ cash: true, price: true })
  })
})

describe('curveNotes', () => {
  it('现金账本齐全、只缺行情时不引导用户去补入金', () => {
    const notes = curveNotes(
      snapshotSeries({
        items: [dailySnapshot({ hasMissingPrice: true })],
        valuationIssues: [valuationIssue()],
        coverage: { gaps: ['2026-02-02'] },
      }),
    ).join('\n')
    expect(notes).toContain('缺当天的行情')
    expect(notes).not.toContain('入金')
    expect(notes).toContain('估值问题')
  })

  it('缺现金来源时才给补入金的建议', () => {
    const notes = curveNotes(
      snapshotSeries({
        items: [dailySnapshot({ cashTracked: false })],
        coverage: { gaps: ['2026-02-02'] },
      }),
    ).join('\n')
    expect(notes).toContain('入金或期初余额')
  })
})

describe('TWR_MISSING', () => {
  // 这句话看不到缺的是哪一样，硬给「补入金或手动填价」会把现金齐全的用户支去补入金
  it('快照不完整不再笼统建议补入金或填价', () => {
    const { help } = TWR_MISSING.INCOMPLETE_SNAPSHOTS
    expect(help).not.toContain('补齐入金记录')
    expect(help).toContain('估值问题')
  })
})

describe('ASSET_CLASS_LABEL', () => {
  it('两种资产类型都有中文标签', () => {
    expect(ASSET_CLASS_LABEL.STOCK).toBe('股票')
    expect(ASSET_CLASS_LABEL.OPTION).toBe('期权')
  })
})
