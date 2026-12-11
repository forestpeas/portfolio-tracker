import { useEffect, useState } from 'react'
import { Link } from 'react-router-dom'
import { api } from '../api/client'
import { EmptyState } from '../components/EmptyState'
import { ErrorAlert } from '../components/ErrorAlert'
import {
  IconAlertTriangle,
  IconCheck,
  IconChevronRight,
  IconRefresh,
  IconRotateCcw,
  IconX,
} from '../components/icons'
import { ReturnsCurve } from '../components/ReturnsCurve'
import { errorMessage, useAsyncData } from '../hooks/useAsyncData'
import { useSnapshots } from '../hooks/useSnapshots'
import type { Holding, HoldingSecurityTypes, OptionCoverageStatus } from '../types'
import {
  dividendClass,
  formatMoney,
  formatPct,
  formatPrice,
  formatQty,
  formatTime,
  pnlClass,
  shiftDays,
  todayLocal,
} from '../utils/format'
import {
  displaySymbol,
  expiryStatus,
  formatExpiry,
  formatExpiryCountdown,
  isOption,
} from '../utils/occ'

/** 涨跌胶囊的配色后缀 */
function toneName(v: number | null | undefined): 'up' | 'down' | 'flat' {
  if (v === null || v === undefined || !Number.isFinite(v) || v === 0) return 'flat'
  return v > 0 ? 'up' : 'down'
}

/**
 * 这张合约是不是已经了结了。
 *
 * 不能只看净张数是不是 0：同一张合约在 A 平台多头一张、B 平台空头一张，
 * 净张数正好是 0，但两边都还挂着，任何一边都可能被行权。后端把这种情形标成
 * MIXED 并仍然放在未平仓列表里，这里跟着它走，不要自己用 quantity 判断。
 */
function isClosedHolding(h: Holding) {
  return h.optionPosition === null && h.quantity === 0
}

/**
 * 空头覆盖状态的展示口径。
 *
 * 覆盖不足是这一页唯一一处真正的风险信号：正股或现金兜不住的那部分空头，
 * 被指派时需要追加正股、现金或保证金。所以它是唯一涂色的一档，走橙——同
 * 「行情过期」「临近到期」，都是「这条数据要你去处理」，而不是红绿那套涨跌方向。
 * 备兑和现金担保是「已经安排妥了」，走中性描边，不占颜色预算。
 */
const COVERAGE_META: Record<
  OptionCoverageStatus,
  { label: string; className: string; hint: string }
> = {
  COVERED: {
    label: '备兑',
    className: 'tag--covered',
    hint: '同平台持有足够正股，被行权时直接交股，不用另外掏钱',
  },
  CASH_SECURED: {
    label: '现金担保',
    className: 'tag--covered',
    hint: '同平台现金足够买下被指派的正股',
  },
  NAKED_OR_MARGIN: {
    label: '裸卖 / 保证金',
    className: 'tag--naked',
    hint: '正股或现金不足以覆盖，被行权时需要补足保证金',
  },
}

/** 裸卖 Call 与 Put 的最坏风险不同，不能共用“亏损没有上限”的说明。 */
function coverageMeta(status: OptionCoverageStatus | null, right: Holding['optionRight']) {
  if (!status) return null
  const meta = COVERAGE_META[status]
  if (status !== 'NAKED_OR_MARGIN') return meta
  return {
    ...meta,
    hint:
      right === 'CALL'
        ? '未覆盖的 Call 随正股上涨可能产生没有上限的亏损'
        : '未全额担保的 Put 被指派时需要补足买入正股的现金；最大损失有限',
  }
}

export function Dashboard() {
  const { data, loading, error, reload, setError } = useAsyncData(() =>
    api.getPortfolio({ includeSecurityTypes: true }),
  )
  // 缩略图固定看近三月，不给这一页加区间切换：需要挑区间的人已经该去分析页了。
  // 起点在每次渲染时都算一遍会得到同一个字符串（todayLocal 一天内不变），
  // 所以 useSnapshots 的依赖不会因此反复触发。
  const {
    data: snapshots,
    loading: snapshotsLoading,
    reload: reloadSnapshots,
  } = useSnapshots({
    from: shiftDays(todayLocal(), -90),
  })
  const [expanded, setExpanded] = useState<Set<string>>(new Set())
  const [refreshing, setRefreshing] = useState(false)
  const [showClosed, setShowClosed] = useState(false)
  const [enrichedSecurityTypes, setEnrichedSecurityTypes] = useState<HoldingSecurityTypes>({})
  const [editingPrice, setEditingPrice] = useState<{ symbol: string; value: string } | null>(null)

  useEffect(() => {
    if (!data) return
    const visible = showClosed ? [...data.holdings, ...data.closedHoldings] : data.holdings
    if (!visible.some((h) => h.assetClass === 'STOCK' && !data.securityTypes?.[h.symbol])) return

    let active = true
    api.getHoldingSecurityTypes(showClosed).then((types) => {
      if (active) setEnrichedSecurityTypes((previous) => ({ ...previous, ...types }))
    }).catch(() => {
      // 补录失败时继续显示已加载的持仓，缺少分类的标的留在「类型待确认」。
    })
    return () => { active = false }
  }, [data, showClosed])

  const toggle = (symbol: string) => {
    setExpanded((prev) => {
      const next = new Set(prev)
      if (next.has(symbol)) next.delete(symbol)
      else next.add(symbol)
      return next
    })
  }

  const refresh = async () => {
    setRefreshing(true)
    try {
      await api.refreshQuotes()
      reload()
      reloadSnapshots()
    } catch (e) {
      setError(errorMessage(e))
    } finally {
      setRefreshing(false)
    }
  }

  const saveManualPrice = async () => {
    if (!editingPrice) return
    const price = Number(editingPrice.value)
    if (!Number.isFinite(price) || price < 0) {
      setError('请输入有效价格')
      return
    }
    try {
      await api.setManualPrice(editingPrice.symbol, price)
      setEditingPrice(null)
      reload()
      reloadSnapshots()
    } catch (e) {
      setError(errorMessage(e))
    }
  }

  const clearManualPrice = async (symbol: string) => {
    try {
      await api.clearManualPrice(symbol)
      reload()
      reloadSnapshots()
    } catch (e) {
      setError(errorMessage(e))
    }
  }

  const summary = data?.summary
  const all = showClosed
    ? [...(data?.holdings ?? []), ...(data?.closedHoldings ?? [])]
    : data?.holdings ?? []
  const securities = all.filter((h) => !isOption(h))
  const options = all.filter((h) => isOption(h))
  const securityTypes = { ...enrichedSecurityTypes, ...data?.securityTypes }
  const securityGroups = [
    { title: '个股持仓', holdings: securities.filter((h) => securityTypes[h.symbol] === 'STOCK') },
    { title: 'ETF 持仓', holdings: securities.filter((h) => securityTypes[h.symbol] === 'ETF') },
    { title: '类型待确认', holdings: securities.filter((h) => !securityTypes[h.symbol]) },
  ].filter(({ holdings }) => holdings.length > 0)
  const [firstSecurityGroup] = securityGroups
  const optionsFirst = !firstSecurityGroup && options.length > 0
  // 期权到期不会自动归零——持仓要等用户补一笔终结事件。所以「已过期还挂着」
  // 是一条待办，光靠行内的倒计时不够，得在区块顶上说一次。
  // 空头同样要算进来：卖出的合约过期后不补一笔到期作废或被指派，回补负债会
  // 一直挂在市值里，已收的权利金也永远转不成已实现收益。
  const expiredOpen = options.filter(
    (h) => !isClosedHolding(h) && h.expiry !== null && expiryStatus(h.expiry) === 'expired',
  )
  // 过期未了结的空头单独数一次：多头放着不管只是数字不准，空头放着不管是
  // 「可能已经被指派、正股已经变动，而账上还没记」——两者的紧迫程度不一样。
  const expiredShort = expiredOpen.filter((h) => h.optionPosition !== 'LONG')
  // 覆盖不足的空头是这一页唯一没有上限的风险，必须在区块顶上单说，
  // 不能只靠行内一个胶囊。
  const nakedShort = options.filter(
    (h) => !isClosedHolding(h) && h.coverageStatus === 'NAKED_OR_MARGIN',
  )
  const nakedCallCount = nakedShort.filter((h) => h.optionRight === 'CALL').length
  const nakedPutCount = nakedShort.filter((h) => h.optionRight === 'PUT').length
  // 缺价的到底是哪几只，直接点名。「部分标的取不到行情」逼着用户自己扫一遍表
  // 找哪一行的现价是空的——这个信息我们手上就有。
  const missingPriceSymbols = (data?.holdings ?? [])
    .filter((h) => !isClosedHolding(h) && h.price === null)
    .map((h) => displaySymbol(h))
  // 多空各几个摆在标题旁：卖出的合约是负债不是资产，一个合并的总数会让人
  // 以为这一整块都是自己买来的东西。全是多头时不啰嗦，只报总数。
  // 按 optionPosition 分而不是按张数正负分：已了结的合约那一项是 null，
  // 打开「显示已清仓」时不该被算进任何一边。
  const optionCount = (() => {
    const shorts = options.filter((h) => h.optionPosition === 'SHORT').length
    const mixed = options.filter((h) => h.optionPosition === 'MIXED').length
    const longs = options.filter((h) => h.optionPosition === 'LONG').length
    if (shorts === 0 && mixed === 0) return `${options.length} 个合约`
    const parts = [`买入 ${longs}`, `卖出 ${shorts}`]
    if (mixed > 0) parts.push(`多空并存 ${mixed}`)
    return `${options.length} 个合约 · ${parts.join(' · ')}`
  })()
  // 首屏还没有数据时，指标区显示骨架而不是「—」，少一次数字跳动
  const pending = loading && !data
  // 现金支出缺少资金来源时，流水净额不能当真实现金展示
  const cashTracked = summary?.cashTracked ?? false
  // 只有部分平台的现金可信：总资产含着这些平台的现金，是个「至少这么多」的下限。
  // 融资账户的负现金属于可信的一档，所以这一档必须照样显示，否则欠券商的钱会被藏掉。
  const cashPartial = summary?.cashPartial ?? false
  const showsAssets = cashTracked || cashPartial
  const cashWeight = summary && summary.totalAssets > 0
    ? summary.cashBalance / summary.totalAssets
    : null

  const closedCount = data?.closedHoldings.length ?? 0
  const closedToggle =
    closedCount > 0 ? (
      <button
        className="btn btn--ghost btn--sm"
        aria-expanded={showClosed}
        onClick={() => setShowClosed((v) => !v)}
      >
        {showClosed ? '隐藏已清仓' : `显示已清仓（${closedCount}）`}
      </button>
    ) : null

  const priceHandlers = (h: Holding) => ({
    editing: editingPrice?.symbol === h.symbol ? editingPrice.value : null,
    onStart: () => setEditingPrice({ symbol: h.symbol, value: h.price?.toString() ?? '' }),
    onChange: (v: string) => setEditingPrice({ symbol: h.symbol, value: v }),
    onSave: saveManualPrice,
    onCancel: () => setEditingPrice(null),
    onClearManual: () => clearManualPrice(h.symbol),
  })

  return (
    <main className="page" id="main">
      <div className="page__header">
        <h1 className="page__title">总览</h1>
        <span className="page__subtitle">行情更新于 {formatTime(data?.quotesUpdatedAt)}</span>
        <div className="topbar__spacer" />
        <button className="btn" onClick={refresh} disabled={refreshing}>
          <IconRefresh size={14} className={refreshing ? 'spin' : undefined} />
          {refreshing ? '刷新中…' : '刷新行情'}
        </button>
      </div>

      {/* 刷新是异步的，视觉上靠数字变化提示，读屏用户需要一条明确播报 */}
      <span className="sr-only" role="status">
        {refreshing ? '正在刷新行情' : data ? `行情已更新，共 ${summary?.holdingCount ?? 0} 只标的` : ''}
      </span>

      <ErrorAlert message={error} onDismiss={() => setError(null)} />

      {summary?.hasMissingPrice && (
        <div className="alert alert--warn">
          <IconAlertTriangle size={15} className="alert__icon" />
          <div className="alert__text">
            {missingPriceSymbols.length > 0
              ? `${missingPriceSymbols.join('、')} 取不到现价，下方总额未包含它们。`
              : '部分标的取不到现价，下方总额未包含它们。'}
            点击该行的现价可以手动填入。
            {/* 这里说的是「现在值多少」用的现价，跟收益曲线缺的历史收盘价是两回事：
              * 手动现价只影响此刻的市值，不会补上过去某天的净值快照。
              * 不指路的话，用户在这儿填完一个价，会以为分析页的曲线也该跟着补齐。 */}
            历史某几天的净值缺价是另一回事，去<Link to="/analysis" className="alert__link">分析</Link>
            页的「估值问题」看。
          </div>
        </div>
      )}

      {/* 总览：左边是「现在值多少」，右边是「怎么来的」。
        * 七张等权卡片说的是「这里有七个数」，而这个产品真正的主张是
        * 总回报 = 浮动 + 已实现 + 分红——所以把它排成一条等式，而不是一排卡片。 */}
      <section className="overview" aria-label="资产总览">
        <div className="overview__value">
          {/* 现金可重建后，最大的那个数改成总资产：持仓市值只是资产的一部分，
            * 拿它当「我有多少钱」会漏掉账上闲置的现金。
            *
            * 只有部分平台可信时也照样显示总资产，并在标签上标出「部分」——
            * 退回总市值会把融资平台已经确认的欠款一起藏掉，那是高估而不是保守。
            * 一个平台都不可信时才退回总市值，那时流水净额确实不是余额。 */}
          <div className="overview__label">
            {showsAssets ? '总资产' : '总市值'}
            {cashPartial && <span className="overview__qualifier">部分现金未录</span>}
          </div>
          <div className="overview__market tnum">
            {pending ? (
              <span className="skeleton skeleton--hero" />
            ) : (
              formatMoney(showsAssets ? summary?.totalAssets : summary?.marketValue)
            )}
          </div>
          {showsAssets && (
            <div className="overview__meta">
              <span>
                持仓 <strong className="tnum">{formatMoney(summary?.marketValue)}</strong>
              </span>
              <span className="overview__op" aria-hidden="true">
                +
              </span>
              <span>
                现金 <strong className="tnum">{formatMoney(summary?.cashBalance)}</strong>
                {cashWeight !== null && (
                  <span className="tnum" title="现金占总资产比例">（{formatPct(cashWeight)}）</span>
                )}
              </span>
            </div>
          )}
          <div className="overview__meta">
            {pending ? (
              <span className="skeleton" style={{ width: 132 }} />
            ) : (
              <>
                <span className={`delta delta--${toneName(summary?.dayChange)}`}>
                  {formatPct(summary?.dayChangePct, { sign: true })}
                </span>
                <span>
                  今日 {formatMoney(summary?.dayChange, { sign: true })}
                </span>
              </>
            )}
          </div>
          <div className="overview__cost">
            {pending ? (
              <span className="skeleton" style={{ width: 150 }} />
            ) : (
              <>
                <span>
                  成本 <strong className="tnum">{formatMoney(summary?.costBasis)}</strong>
                </span>
                <span>持有 {summary?.holdingCount ?? 0} 只标的</span>
              </>
            )}
          </div>
        </div>

        <div className="returns">
          <div className="returns__head">
            <span className="overview__label">总回报</span>
            {/* 不加正号，理由同 ReturnPart：这块区域的方向由 ▲/▼ 表达。
              * 表格里的盈亏列没有 ▲/▼，正负号在那边必须保留。 */}
            <span className={`returns__total tnum ${pnlClass(summary?.totalPnl)} dir`}>
              {pending ? (
                <span className="skeleton skeleton--value" />
              ) : (
                formatMoney(summary?.totalPnl)
              )}
            </span>
          </div>

          {/* 加号和它前面那一项绑成一个不可拆的 .returns__term：
            * 等式换行时加号必须留在上一行的行尾。落到下一行行首，它就紧挨着
            * 下一个数的第一个字符，读成那个数的正号——而副标签本来就有
            * 「+59.18%」这种以 + 开头的写法，两者会撞在同一个位置上。 */}
          <div className="returns__eq">
            <div className="returns__term">
              <ReturnPart
                kind="unrealized"
                label="浮动盈亏"
                value={summary?.unrealizedPnl}
                sub={pending ? undefined : formatPct(summary?.unrealizedPnlPct, { sign: true })}
                pending={pending}
              />
              <span className="returns__op" aria-hidden="true">
                +
              </span>
            </div>
            <div className="returns__term">
              <ReturnPart
                kind="realized"
                label="已实现盈亏"
                value={summary?.realizedPnl}
                sub="卖出结算"
                pending={pending}
              />
              <span className="returns__op" aria-hidden="true">
                +
              </span>
            </div>
            <ReturnPart
              kind="dividend"
              label="累计分红"
              value={summary?.dividendIncome}
              sub="税后到手"
              pending={pending}
            />
          </div>
        </div>
      </section>

      {/* 总览到这里为止都是一个时点的快照。曲线补上「怎么变过来的」那一半，
        * 但只给一张近三月的缩略图——完整的区间切换、区间收益和口径说明在分析页，
        * 这一页的主角仍然是持仓明细。 */}
      <section className="card dashboard-curve" aria-label="近三月收益曲线">
        <div className="chart-head">
          <h2 className="card__title chart-head__title">近三月收益</h2>
          <p className="chart-head__note">起点归一到 100，与 SPY / QQQ 同框对比</p>
          <div className="topbar__spacer" />
          <Link className="btn btn--sm" to="/analysis">
            查看分析
          </Link>
        </div>
        <ReturnsCurve data={snapshots} loading={snapshotsLoading && !snapshots} height={220} />
      </section>

      <div className="dashboard-grid">
        <section className="dashboard-positions" aria-label="持仓明细">
          <div className="section-head">
            <h2 className="section-head__title">
              {firstSecurityGroup?.title ?? (optionsFirst ? '期权持仓' : '持仓明细')}
            </h2>
            {optionsFirst && <span className="section-head__count">{optionCount}</span>}
            <div className="topbar__spacer" />
            {closedToggle}
          </div>
          {securityGroups.map(({ title, holdings }, index) => (
            <div className="dashboard-positions__group" key={title}>
              {index > 0 && (
                <div className="section-head">
                  <h2 className="section-head__title">{title}</h2>
                </div>
              )}

              <div className="table-wrap">
                <div className="table-scroll">
                  <table aria-label={title}>
                    <thead>
                      <tr>
                        <th>标的</th>
                        <th>数量</th>
                        <th>成本价</th>
                        <th>现价</th>
                        <th>市值</th>
                        <th>浮动盈亏</th>
                        <th>累计分红</th>
                        <th>今日</th>
                        <th>{showsAssets ? '占总资产' : '占总市值'}</th>
                      </tr>
                    </thead>
                    <tbody>
                      {holdings.map((h) => (
                        <HoldingRows
                          key={h.symbol}
                          holding={h}
                          expanded={expanded.has(h.symbol)}
                          onToggle={() => toggle(h.symbol)}
                          price={priceHandlers(h)}
                        />
                      ))}
                    </tbody>
                  </table>
                </div>
              </div>
            </div>
          ))}
          {all.length === 0 && (
            <div className="table-wrap">
              {loading ? (
                <EmptyState icon={false}>加载中…</EmptyState>
              ) : (
                <EmptyState>
                  还没有持仓。
                  <br />
                  先在「平台管理」创建平台，再到「交易流水」录入买入记录。
                </EmptyState>
              )}
            </div>
          )}

          {/* 期权单列一块，不与股票混排：数量的单位是张不是股，成本价和现价都是
            * 每股权利金（一张对应 100 股），分红和今日涨跌两列对期权永远是空的，
            * 还多一个股票没有的到期日。硬塞进同一张表，两种行会互相解释不通。 */}
          {options.length > 0 && (
            <div className="dashboard-positions__group">
              {!optionsFirst && (
                <div className="section-head">
                  <h2 className="section-head__title">期权持仓</h2>
                  <span className="section-head__count">{optionCount}</span>
                </div>
              )}

              {/* 到期不会自动平仓：合约过期后持仓还挂在这里，得补一笔终结事件
                * 才会归零。不说一句的话，这些行看起来就只是「行情没更新」。 */}
              {expiredOpen.length > 0 && (
                <div className="alert alert--warn">
                  <IconAlertTriangle size={15} className="alert__icon" />
                  <div className="alert__text">
                    有 {expiredOpen.length} 个合约已过到期日但仍计为持仓。到期不会自动平仓，
                    请到「交易流水」录入到期作废
                    {expiredShort.length > 0 ? '、行权或被指派' : '或行权'}
                    ，持仓和已实现盈亏才会结清。
                    {expiredShort.length > 0 && (
                      <>
                        其中 {expiredShort.length} 个是卖出的合约——如果被对手方行权，
                        正股已经成交了，还要另录一笔正股买卖。
                      </>
                    )}
                  </div>
                </div>
              )}

              {/* 覆盖不足会在被行权时产生额外资金需求；其中只有未覆盖 Call 的
                * 潜在亏损没有上限。这里按 Call / Put 分开说明，避免夸大 Put 风险。 */}
              {nakedShort.length > 0 && (
                <div className="alert alert--warn">
                  <IconAlertTriangle size={15} className="alert__icon" />
                  <div className="alert__text">
                    有 {nakedShort.length} 个卖出的合约缺少足额的正股或现金覆盖，
                    被指派时需要补足保证金。
                    {nakedCallCount > 0 && (
                      <>其中 {nakedCallCount} 个 Call 的未覆盖部分可能产生没有上限的亏损。</>
                    )}
                    {nakedPutCount > 0 && (
                      <>
                        其中 {nakedPutCount} 个 Put 的最大损失有限，但被指派时仍要补足买入正股的现金。
                      </>
                    )}
                    展开对应行可查看每个平台的未覆盖张数和全部仓位所需的正股或现金。
                  </div>
                </div>
              )}

              <div className="table-wrap">
                <div className="table-scroll">
                  <table aria-label="期权持仓">
                    <thead>
                      <tr>
                        <th>合约</th>
                        {/* 「张数」对空头是负数，「成本价」对空头是收到的权利金，
                          * 「市值」对空头是买回来要付的钱。三列的含义都随方向翻转，
                          * 表头写死一个说法必然有一半的行对不上，所以由行内的
                          * 小标签逐格说明，表头只留最中性的名字。 */}
                        <th>方向 / 张数</th>
                        <th>开仓权利金</th>
                        <th>现价</th>
                        <th>市值 / 回补负债</th>
                        <th>浮动盈亏</th>
                        <th>到期</th>
                        <th title="空头按回补负债的绝对值计算">{showsAssets ? '占总资产' : '占总市值'}</th>
                      </tr>
                    </thead>
                    <tbody>
                      {options.map((h) => (
                        <OptionRows
                          key={h.symbol}
                          holding={h}
                          expanded={expanded.has(h.symbol)}
                          onToggle={() => toggle(h.symbol)}
                          price={priceHandlers(h)}
                        />
                      ))}
                    </tbody>
                  </table>
                </div>
                {/* 这几句摆在表下而不是塞进表头：它们解释的是「市值为什么是这个数」，
                  * 而那正是这张表最容易被读错的地方——1 张 × $8.00 看起来该是 $8。 */}
                <p className="table-note">
                  权利金与现价都是每股报价，1 张合约对应 100 股正股，金额 = 张数 × 价格 × 100。
                  期权没有行情源，现价需要自己点开填写并在价格变动后更新。
                  卖出的合约张数记为负数，市值是「现在买回来要付多少」，
                  所以现价涨了反而是浮亏。
                </p>
              </div>
            </div>
          )}
        </section>

        <div className="card">
          <h2 className="card__title">平台分布</h2>
          <div className="bar-list">
            {(data?.platforms ?? [])
              // 平台权重按绝对市值敞口计算；只有空头的平台净市值为负，也必须展示。
              .filter((p) => (p.weight ?? 0) > 0)
              .map((p) => (
                <div key={p.platformId}>
                  <div className="bar-row__head">
                    <span className="bar-row__name">{p.platformName}</span>
                    <span className="bar-row__value tnum">
                      {p.marketValue < 0
                        ? `净负债 ${formatMoney(Math.abs(p.marketValue))}`
                        : formatMoney(p.marketValue)}{' '}
                      · {formatPct(p.weight)}
                    </span>
                  </div>
                  <div className="bar-row__track">
                    {/* scaleX 而不是 width：动 width 每帧重排，动 transform 只走合成层 */}
                    <div
                      className="bar-row__fill"
                      style={{ transform: `scaleX(${Math.min(1, Math.max(0.004, p.weight ?? 0))})` }}
                    />
                  </div>
                  <div className="bar-row__sub">
                    <span>{p.holdingCount} 只标的</span>
                    <span className={`tnum ${pnlClass(p.unrealizedPnl)}`}>
                      浮动 {formatMoney(p.unrealizedPnl, { sign: true })}
                    </span>
                  </div>
                </div>
              ))}
            {(data?.platforms ?? []).every((p) => (p.weight ?? 0) === 0) && (
              <EmptyState compact>暂无持仓市值</EmptyState>
            )}
          </div>
        </div>
      </div>
    </main>
  )
}

interface ReturnPartProps {
  kind: 'unrealized' | 'realized' | 'dividend'
  label: string
  value: number | null | undefined
  sub?: string
  pending?: boolean
}

/**
 * 等式里的一项。分红不走红绿——它没有方向，见 dividendClass 的说明。
 *
 * 数值不加 + 前缀（不传 sign）：这一行里的 + 是运算符，专属于加号；
 * 正号跟运算符同字体同字号同颜色并排出现会互相冒充，
 * 而方向已经由 ▲/▼（.dir）和颜色各表达过一次了，正号是第三份冗余。
 * 负数的 − 由 formatMoney 本身带出，不受影响。
 * 副标签的 +59.18% 保留符号——它在另一行，且自己没有方向记号。
 */
function ReturnPart({ kind, label, value, sub, pending }: ReturnPartProps) {
  const tone = kind === 'dividend' ? dividendClass(value) : pnlClass(value)
  const dir = kind === 'dividend' ? '' : ' dir'

  return (
    <div className="returns__part">
      <div className="returns__part-label">{label}</div>
      <div className={`returns__part-value tnum ${tone}${dir}`}>
        {/* 骨架宽度贴着真实数值：等式装不装得下一行由内容宽度决定，
          * 占位比真值宽就会先排成两行、拿到数据再跳回一行。
          * 72px 约等于 $12,345.67 加方向记号，是这三项最常见的量级。 */}
        {pending ? <span className="skeleton" style={{ width: 72 }} /> : formatMoney(value)}
      </div>
      <div className="returns__part-sub">
        {pending ? <span className="skeleton" style={{ width: 44 }} /> : sub}
      </div>
    </div>
  )
}

/** 手动价编辑的一组回调，股票行和期权行共用 */
interface PriceCellProps {
  editing: string | null
  onStart: () => void
  onChange: (v: string) => void
  onSave: () => void
  onCancel: () => void
  onClearManual: () => void
}

/**
 * 现价格子：点一下就地改成手动价。
 *
 * 股票和期权共用同一套交互，但对期权来说这是唯一的定价途径——没有行情源，
 * 不填就永远没有市值。所以 label 用可读合约名而不是 symbol：读屏用户听到的
 * 必须是「AAPL $150 Call 01/16/26 手动价格」，不是一串 21 位机器码。
 */
function PriceCell({ holding: h, price }: { holding: Holding; price: PriceCellProps }) {
  if (price.editing !== null) {
    return (
      <span className="price-edit">
        <input
          autoFocus
          type="number"
          inputMode="decimal"
          step="any"
          aria-label={`${displaySymbol(h)} 手动价格`}
          value={price.editing}
          onChange={(e) => price.onChange(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter') price.onSave()
            if (e.key === 'Escape') price.onCancel()
          }}
        />
        <button
          className="btn btn--ghost btn--icon"
          onClick={price.onSave}
          title="保存"
          aria-label="保存价格"
        >
          <IconCheck size={14} />
        </button>
        <button
          className="btn btn--ghost btn--icon"
          onClick={price.onCancel}
          title="取消"
          aria-label="取消编辑"
        >
          <IconX size={14} />
        </button>
      </span>
    )
  }
  return (
    <span className="price-edit">
      <button className="link-btn tnum" onClick={price.onStart} title="点击手动设定价格">
        {formatPrice(h.price)}
      </button>
      {h.isManualPrice && (
        <button
          className="btn btn--ghost btn--icon"
          onClick={price.onClearManual}
          title="恢复自动抓取"
          aria-label="恢复自动抓取"
        >
          <IconRotateCcw size={13} />
        </button>
      )}
    </span>
  )
}

interface RowProps {
  holding: Holding
  expanded: boolean
  onToggle: () => void
  price: PriceCellProps
}

function HoldingRows({ holding: h, expanded, onToggle, price }: RowProps) {
  const isClosed = h.quantity === 0
  return (
    <>
      <tr className={`clickable${expanded ? ' expanded' : ''}`} onClick={onToggle}>
        <td>
          <div className="symbol-cell">
            <IconChevronRight
              size={14}
              className={`row-chevron${expanded ? ' row-chevron--open' : ''}`}
            />
            <span className="symbol-cell__text">
              <span className="symbol-cell__ticker">
                {h.symbol}
                {isClosed && <span className="tag tag--closed">已清仓</span>}
                {h.isManualPrice && <span className="tag tag--manual">手动价</span>}
                {h.quoteStale && <span className="tag tag--stale">行情过期</span>}
              </span>
              {h.name && <span className="symbol-cell__name">{h.name}</span>}
            </span>
          </div>
        </td>
        <td className="tnum">{isClosed ? '—' : formatQty(h.quantity)}</td>
        <td className="tnum">{isClosed ? '—' : formatPrice(h.avgCost)}</td>
        <td className="tnum" onClick={(e) => e.stopPropagation()}>
          <PriceCell holding={h} price={price} />
        </td>
        <td className="tnum">{isClosed ? '—' : formatMoney(h.marketValue)}</td>
        <td className={`tnum ${pnlClass(h.unrealizedPnl)}`}>
          {isClosed ? (
            <span className={pnlClass(h.realizedPnl)}>
              {formatMoney(h.realizedPnl, { sign: true })}
              <div className="cell-sub">已实现</div>
            </span>
          ) : (
            <>
              {formatMoney(h.unrealizedPnl, { sign: true })}
              <div className="cell-sub">{formatPct(h.unrealizedPnlPct, { sign: true })}</div>
            </>
          )}
        </td>
        {/* 分红为 0 的标的显示「—」而不是 $0.00，避免一整列零把有分红的行淹没 */}
        <td className={`tnum ${dividendClass(h.dividendIncome)}`}>
          {h.dividendIncome === 0 ? (
            '—'
          ) : (
            <>
              {formatMoney(h.dividendIncome, { sign: true })}
              {h.dividendYield !== null && (
                <div className="cell-sub" title="近 12 个月分红 / 当前市值">
                  股息率 {formatPct(h.dividendYield)}
                </div>
              )}
            </>
          )}
        </td>
        <td className={`tnum ${pnlClass(h.dayChange)}`}>
          {isClosed ? '—' : formatMoney(h.dayChange, { sign: true })}
          {!isClosed && h.dayChangePct !== null && (
            <div className="cell-sub">{formatPct(h.dayChangePct, { sign: true })}</div>
          )}
        </td>
        <td className="tnum">
          {isClosed ? (
            '—'
          ) : (
            <span className="weight-cell">
              <span className="weight-cell__track">
                {/* 不设下限：Math.max(2,…) 会把 0.3% 和 5% 画成同样长，
                  * 那就不是「看得见」，而是读错。极小值由 CSS 的 min-width 兜底成一根发丝。 */}
                <span
                  className="weight-cell__fill"
                  style={{ width: `${Math.min(100, Math.max(0, (h.weight ?? 0) * 100))}%` }}
                />
              </span>
              <span className="weight-cell__pct">{formatPct(h.weight)}</span>
            </span>
          )}
        </td>
      </tr>

      {expanded &&
        h.platforms.map((p, i) => (
          <tr
            key={p.platformId}
            className={`subrow${i === h.platforms.length - 1 ? ' subrow--last' : ''}`}
          >
            <td>{p.platformName}</td>
            <td className="tnum">{p.quantity > 0 ? formatQty(p.quantity) : '—'}</td>
            <td className="tnum">{p.quantity > 0 ? formatPrice(p.avgCost) : '—'}</td>
            <td />
            <td className="tnum">{p.quantity > 0 ? formatMoney(p.marketValue) : '—'}</td>
            <td className={`tnum ${pnlClass(p.unrealizedPnl)}`}>
              {p.quantity > 0 ? formatMoney(p.unrealizedPnl, { sign: true }) : '—'}
            </td>
            <td className={`tnum ${dividendClass(p.dividendIncome)}`}>
              {p.dividendIncome !== 0 ? formatMoney(p.dividendIncome, { sign: true }) : '—'}
            </td>
            <td className={`tnum ${pnlClass(p.realizedPnl)}`} colSpan={2}>
              {p.realizedPnl !== 0 ? `已实现 ${formatMoney(p.realizedPnl, { sign: true })}` : ''}
            </td>
          </tr>
        ))}
    </>
  )
}

/**
 * 期权持仓行。列少一格分红、少一格今日涨跌，多一格到期。
 *
 * 分红和今日涨跌不是「暂时没数据」而是「不存在」：期权不分红，也没有前收价
 * 可比。留着两个永远是「—」的列，会让人以为总有一天它们会填上数字。
 * 到期那一列反过来——它是期权独有的，且过了期不会自动平仓，必须常驻可见。
 *
 * 多头和空头共用这张表，但同一列的含义会翻转：空头的张数是负数，「成本价」
 * 是收到的权利金而不是付出的钱，市值是买回来要付的负债而不是资产。
 * 所以每一格都带一行小标签说明自己是哪一种，不靠表头统一解释。
 */
function OptionRows({ holding: h, expanded, onToggle, price }: RowProps) {
  const isClosed = isClosedHolding(h)
  const short = h.optionPosition === 'SHORT'
  const mixed = h.optionPosition === 'MIXED'
  const status = h.expiry ? expiryStatus(h.expiry) : 'normal'
  // 已了结的合约不再提醒到期：它已经结清了，那条倒计时只会干扰
  const flag = isClosed ? 'normal' : status
  const coverage = coverageMeta(h.coverageStatus, h.optionRight)
  // 空头的成本价是「当初每股收了多少」，从已收净权利金反推。costBasis 对空头是
  // 负数，avgCost 跟着也是负数，直接印出来是个没人认得的 −$3.20。
  const openPrice = short ? Math.abs(h.avgCost) : h.avgCost
  return (
    <>
      <tr className={`clickable${expanded ? ' expanded' : ''}`} onClick={onToggle}>
        <td>
          <div className="symbol-cell">
            <IconChevronRight
              size={14}
              className={`row-chevron${expanded ? ' row-chevron--open' : ''}`}
            />
            <span className="symbol-cell__text">
              {/* 库里存的是 21 字符 OCC 机器码，这里显示的是它的人话形式 */}
              <span className="symbol-cell__ticker">
                {displaySymbol(h)}
                {isClosed && <span className="tag tag--closed">已了结</span>}
                {/* 覆盖不足需要用户追加正股、现金或保证金，优先于其他状态显示。 */}
                {!isClosed && coverage && (
                  <span className={`tag ${coverage.className}`} title={coverage.hint}>
                    {coverage.label}
                  </span>
                )}
                {/* 已过期还挂在持仓里是一条待办，不是一个状态装饰 */}
                {flag === 'expired' && <span className="tag tag--expired">已过期未了结</span>}
                {flag === 'soon' && <span className="tag tag--expiring">临近到期</span>}
                {/* 期权没有自动行情，缺价时市值整行是空的，得说明是因为还没填 */}
                {!isClosed && h.price === null && <span className="tag tag--manual">待填现价</span>}
              </span>
              {/* 同一张合约一个平台买、另一个平台卖时，净张数可能正好是 0，
                * 但两边都还挂着，任何一边都可能被行权。这一行不解释的话，
                * 上面那个 0 张会被读成「已经平掉了」。 */}
              {mixed && (
                <span className="symbol-cell__name">
                  多头与空头分别在不同平台，展开可见各自张数
                </span>
              )}
              {/* 手动价的时间就是这个数字的全部可信度来源：期权没有行情源，
                * 不说「什么时候填的」，$8.00 看起来和实时报价没有区别。 */}
              {!mixed && h.isManualPrice && h.manualSetAt && (
                <span className="symbol-cell__name">手动价 · {formatTime(h.manualSetAt)}</span>
              )}
            </span>
          </div>
        </td>
        {/* 方向必须和张数同格：−1 张在一列数字里太容易被看成排版问题，
          * 而「买入 1 张」和「卖出 1 张」是完全相反的两笔仓位。 */}
        <td className="tnum">
          {isClosed ? (
            '—'
          ) : (
            <span className="tx-cell">
              <span className="tx-cell__label">
                {mixed ? '多空并存' : short ? '卖出' : '买入'}
              </span>
              <span>{formatQty(Math.abs(h.quantity))} 张</span>
            </span>
          )}
        </td>
        {/* 多头这一格是「每股付了多少」，空头是「每股收了多少」——同一个数字，
          * 相反的方向。空头还要给出已收净权利金总额：那是这笔仓位最好的结果，
          * 合约作废时全部落袋。 */}
        <td className="tnum">
          {isClosed || mixed ? (
            '—'
          ) : short ? (
            <span className="tx-cell">
              <span className="tx-cell__label">已收权利金</span>
              <span>{formatPrice(openPrice)}</span>
              <span className="cell-sub">共 {formatMoney(h.openingPremium)}</span>
            </span>
          ) : (
            formatPrice(openPrice)
          )}
        </td>
        {/* 已了结的合约不给编辑现价：股票清仓后现价还有意义（那只股票还在交易），
          * 期权了结后合约本身已经不存在了，一个可点的价格只会让人以为还能改出点什么。 */}
        <td className="tnum" onClick={(e) => e.stopPropagation()}>
          {isClosed ? '—' : <PriceCell holding={h} price={price} />}
        </td>
        {/* 空头的市值是负数，它不是「值这么多钱」而是「买回来要付这么多」。
          * 直接印一个 −$450.00 在「市值」列下，会被读成资产亏了 450，
          * 实际是一笔还没结清的负债。 */}
        <td className="tnum">
          {isClosed ? (
            '—'
          ) : short && h.marketValue !== null ? (
            <span className="tx-cell">
              <span className="tx-cell__label">回补负债</span>
              <span>{formatMoney(Math.abs(h.marketValue))}</span>
            </span>
          ) : (
            formatMoney(h.marketValue)
          )}
        </td>
        <td className={`tnum ${pnlClass(h.unrealizedPnl)}`}>
          {isClosed ? (
            <span className={pnlClass(h.realizedPnl)}>
              {formatMoney(h.realizedPnl, { sign: true })}
              <div className="cell-sub">已实现</div>
            </span>
          ) : (
            <>
              {formatMoney(h.unrealizedPnl, { sign: true })}
              <div className="cell-sub">{formatPct(h.unrealizedPnlPct, { sign: true })}</div>
            </>
          )}
        </td>
        {/* 日期在上、倒计时在下：日期是事实，倒计时是它离今天多远。
          * 只给日期的话，「01/16/26 还剩几天」得靠心算；只给倒计时的话，
          * 又对不上券商 App 里的合约。 */}
        <td className={`tnum expiry-cell expiry-cell--${flag}`}>
          {h.expiry ? (
            <>
              {formatExpiry(h.expiry)}
              <div className="cell-sub">
                {isClosed ? '已了结' : formatExpiryCountdown(h.expiry)}
              </div>
            </>
          ) : (
            '—'
          )}
        </td>
        {/* 占比按市值绝对值算：空头的市值是负数，照原样除下去会得到一个负占比，
          * 而它占用的风险敞口和同等规模的多头一样真实。 */}
        <td className="tnum">
          {isClosed ? (
            '—'
          ) : (
            <span className="weight-cell">
              <span className="weight-cell__track">
                <span
                  className="weight-cell__fill"
                  style={{ width: `${Math.min(100, Math.max(0, (h.weight ?? 0) * 100))}%` }}
                />
              </span>
              <span className="weight-cell__pct">{formatPct(h.weight)}</span>
            </span>
          )}
        </td>
      </tr>

      {expanded &&
        h.platforms.map((p, i) => {
          // 空头在这里是负数，用绝对值判断有没有仓位——写 p.quantity > 0
          // 会让整行空头连一个数字都显示不出来
          const open = Math.abs(p.quantity) > 0
          const pShort = p.optionPosition === 'SHORT'
          const pCoverage = coverageMeta(p.coverageStatus, p.optionRight)
          return (
            <tr
              key={p.platformId}
              className={`subrow${i === h.platforms.length - 1 ? ' subrow--last' : ''}`}
            >
              <td>
                <span className="symbol-cell__text">
                  <span className="symbol-cell__ticker">
                    {p.platformName}
                    {pCoverage && (
                      <span className={`tag ${pCoverage.className}`} title={pCoverage.hint}>
                        {pCoverage.label}
                      </span>
                    )}
                  </span>
                  {/* 覆盖靠的是同平台的正股和现金，跨平台不算。接口只返回整个
                    * 仓位的总需求，没有返回不足部分的精确差额，所以不能写成“还需”。 */}
                  {pShort && p.uncoveredQuantity > 0 && (
                    <span className="symbol-cell__name">
                      {p.underlyingSharesRequired > 0
                        ? `${formatQty(p.uncoveredQuantity)} 张未覆盖；全部仓位备兑共需 ${formatQty(p.underlyingSharesRequired)} 股正股`
                        : `${formatQty(p.uncoveredQuantity)} 张未覆盖；全部仓位全额担保共需 ${formatMoney(p.cashCollateralRequired)} 现金`}
                    </span>
                  )}
                </span>
              </td>
              <td className="tnum">
                {open ? (
                  <span className="tx-cell">
                    <span className="tx-cell__label">{pShort ? '卖出' : '买入'}</span>
                    <span>{formatQty(Math.abs(p.quantity))} 张</span>
                  </span>
                ) : (
                  '—'
                )}
              </td>
              <td className="tnum">
                {!open ? (
                  '—'
                ) : pShort ? (
                  <span className="tx-cell">
                    <span>{formatPrice(Math.abs(p.avgCost))}</span>
                    <span className="cell-sub">共 {formatMoney(p.openingPremium)}</span>
                  </span>
                ) : (
                  formatPrice(p.avgCost)
                )}
              </td>
              <td />
              <td className="tnum">
                {!open || p.marketValue === null
                  ? '—'
                  : formatMoney(pShort ? Math.abs(p.marketValue) : p.marketValue)}
              </td>
              <td className={`tnum ${pnlClass(p.unrealizedPnl)}`}>
                {open ? formatMoney(p.unrealizedPnl, { sign: true }) : '—'}
              </td>
              <td className={`tnum ${pnlClass(p.realizedPnl)}`} colSpan={2}>
                {p.realizedPnl !== 0 ? `已实现 ${formatMoney(p.realizedPnl, { sign: true })}` : ''}
              </td>
            </tr>
          )
        })}
    </>
  )
}
