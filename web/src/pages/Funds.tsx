import { useEffect, useMemo, useState } from 'react'
import { Link } from 'react-router-dom'
import { api } from '../api/client'
import { CASH_TYPE_META, CashFlowForm } from '../components/CashFlowForm'
import { useConfirm } from '../components/ConfirmDialog'
import { EmptyState } from '../components/EmptyState'
import { ErrorAlert } from '../components/ErrorAlert'
import { IconAlertTriangle, IconPencil, IconPlus, IconTrash } from '../components/icons'
import { errorMessage, useAsyncData } from '../hooks/useAsyncData'
import type { CashFlow, XirrUnavailable } from '../types'
import { formatMoney, formatPct, pnlClass } from '../utils/format'
import { TWR_MISSING } from '../utils/returns'

/**
 * XIRR 算不出来时给出原因，而不是干摆一个「—」。
 * 三种原因缺的东西不一样，用户能做的事也不一样，所以分开说。
 */
const XIRR_MISSING: Record<XirrUnavailable, { short: string; help: string }> = {
  NO_FLOWS: {
    short: '待录投入',
    help: '年化要知道每笔钱是什么时候进场的。录入第一笔入金或股权激励归属后这里就有数了。',
  },
  NO_TIME_SPAN: {
    short: '待跨日',
    help: '所有资金都是同一天进的账，还没有时间跨度，年化无从谈起。',
  },
  INCOMPLETE_ASSETS: {
    short: '资产不完整',
    // 「部分现金支出缺少资金来源」和「部分持仓缺少行情」是两件独立的事，
    // 各自有各自的修法。这里只说事实，不给做法——上面两条警告已经分别指了路，
    // 在这儿再合并成一句「补入金或填价」会把它们又搅回一起。
    help: '部分现金支出缺少资金来源，或部分持仓缺少行情，期末总资产还不完整，因此暂不计算收益率。上面的提示说明了缺的是哪一样。',
  },
  NO_SOLUTION: {
    short: '无解',
    help: '资金进出的形态让方程没有实数解，例如只有出金没有入金。补齐入金记录通常就能算出来。',
  },
}

/** 快照补算通常是秒级任务；两秒轮询一次能及时更新，也不会频繁打接口。 */
const SNAPSHOT_POLL_MS = 2000

export function Funds() {
  const [showForm, setShowForm] = useState(false)
  const [editing, setEditing] = useState<CashFlow | null>(null)
  const [platformFilter, setPlatformFilter] = useState('')
  const { confirm, dialog } = useConfirm()

  const { data, loading, error, reload, setError } = useAsyncData(async () => {
    const [platforms, overview, flows] = await Promise.all([
      api.listPlatforms(),
      api.getFundsOverview(),
      api.listCashFlows({ platformId: platformFilter ? Number(platformFilter) : undefined }),
    ])
    return { platforms, overview, flows }
  }, [platformFilter])

  const platformName = useMemo(() => {
    const m = new Map<number, string>()
    for (const p of data?.platforms ?? []) m.set(p.id, p.name)
    return m
  }, [data?.platforms])

  const remove = (f: CashFlow) => {
    const meta = CASH_TYPE_META[f.type]
    confirm({
      title: `删除${meta.label}记录`,
      danger: true,
      confirmLabel: '删除',
      message: (
        <>
          确定删除 <strong>{f.date}</strong> 这笔{meta.label}
          <strong>{formatMoney(f.amount)}</strong>？
          <br />
          {f.type === 'DEPOSIT' || f.type === 'WITHDRAW'
            ? '入金和出金是年化收益率的计算依据，删除后现金余额和收益率都会变。'
            : '删除后现金余额会相应变化。'}
        </>
      ),
      onConfirm: async () => {
        try {
          await api.deleteCashFlow(f.id)
          reload()
        } catch (e) {
          setError(errorMessage(e))
        }
      },
    })
  }

  const overview = data?.overview
  const ret = overview?.returns
  const led = overview?.ledger

  // 资金接口会先排队补算今日快照，再立即返回已有结果。若此时 TWR 仍在重算，
  // 等后台任务结束后重新读取整份资金总览，让这一格自行从“重算中”变成最终结果。
  useEffect(() => {
    if (ret?.twrUnavailable !== 'PENDING_REBUILD') return
    let alive = true
    const timer = setInterval(async () => {
      try {
        const status = await api.getSnapshotStatus()
        if (alive && !status.building) reload()
      } catch {
        // 短暂的请求失败不打断页面；下一轮继续确认后台任务状态。
      }
    }, SNAPSHOT_POLL_MS)
    return () => {
      alive = false
      clearInterval(timer)
    }
  }, [ret?.twrUnavailable, reload])

  // 首屏还没有数据时显示骨架而不是「—」，少一次数字跳动
  const pending = loading && !data
  const noPlatform = data !== null && data.platforms.length === 0
  const hasCashActivity =
    led !== undefined &&
    [
      led.deposit,
      led.withdraw,
      led.interest,
      led.fee,
      led.buyCost,
      led.sellProceeds,
      led.dividend,
    ].some((value) => Math.abs(value) >= 0.005)
  const untracked = data !== null && led?.tracked === false && hasCashActivity
  // 部分平台的现金可信：总资产含着这些平台的现金，是个「至少这么多」的下限。
  // 融资账户的负现金属于可信的一档，必须照常计入，否则欠券商的钱会被藏掉。
  const cashPartial = overview?.cashPartial ?? false
  const showsAssets = (led?.tracked ?? false) || cashPartial
  const missing = ret?.xirrUnavailable ? XIRR_MISSING[ret.xirrUnavailable] : null
  const twrMissing = ret?.twrUnavailable ? TWR_MISSING[ret.twrUnavailable] : null
  // 有股权激励时「投入」不再只有现金一条来源，得把三个数拆开摆
  const hasAward = (ret?.equityAwardContribution ?? 0) > 0
  // 收益率的分母是总投入。只有股权激励、没录过现金入金时它照样成立——
  // 这时不能再提示「需要入金记录」，那句话会让用户去补一笔不存在的入金。
  const hasContribution = (ret?.totalContribution ?? 0) > 0

  return (
    <main className="page" id="main">
      <div className="page__header">
        <h1 className="page__title">资金</h1>
        <span className="page__subtitle">钱什么时候进场，决定了真实回报率</span>
        <div className="topbar__spacer" />
        <button
          className="btn btn--primary"
          onClick={() => {
            setEditing(null)
            setShowForm(true)
          }}
          disabled={noPlatform}
          title={noPlatform ? '请先在「平台管理」创建平台' : ''}
        >
          <IconPlus size={14} />
          新增资金记录
        </button>
      </div>

      <ErrorAlert message={error} onDismiss={() => setError(null)} />

      {noPlatform && (
        <div className="alert alert--warn">
          <IconAlertTriangle size={15} className="alert__icon" />
          <div className="alert__text">
            每笔资金都要归属到一个券商平台，所以得先去
            <Link to="/platforms" className="alert__link">
              平台管理
            </Link>
            添加你用的券商，回来才能录入。
          </div>
        </div>
      )}

      {untracked && !noPlatform && (
        <div className="alert alert--warn">
          <IconAlertTriangle size={15} className="alert__icon" />
          <div className="alert__text">
            {cashPartial
              ? '部分平台的现金支出缺少对应的入金或期初余额记录，这些平台的现金暂未计入总资产，下面的现金余额也不含它们。补齐资金来源后，余额才能对上券商账户，收益率也才可靠。'
              : '部分现金支出缺少对应的入金或期初余额记录，下面的现金余额只是已录流水净额。补齐资金来源后，余额才能对上券商账户，收益率也才可靠。'}
          </div>
        </div>
      )}

      {overview?.hasMissingPrice && (
        <div className="alert alert--warn">
          <IconAlertTriangle size={15} className="alert__icon" />
          <div className="alert__text">
            部分标的取不到现价，它们的市值暂未计入总资产，因此收益率暂不计算。
            {/* 不写「补齐入金记录或手动填价」：这条警告说的是行情，跟资金流水无关。
              * 在资金页给出这个建议，用户第一反应是自己漏记过入金——而那是另一条警告
              * （untracked）的事，它就在上面几行，两者混起来只会让人分不清该修哪个。 */}
            去<Link to="/dashboard" className="alert__link">总览</Link>
            页点那一行的现价可以手动填入；如果缺的是历史某几天的价格，
            <Link to="/analysis" className="alert__link">分析</Link>
            页的「估值问题」会逐个标的说明原因。
          </div>
        </div>
      )}

      {/* 左边「我现在有多少」，右边「这些钱赚得怎么样」，与总览页同一套面板结构。
        * 总览的右区是一条加法等式，这里不是——三个收益率是同一件事的三种口径，
        * 彼此不能相加，所以没有运算符，靠字号分主次。 */}
      <section className="overview" aria-label="资金总览">
        <div className="overview__value">
          {/* 和总览页用同一套口径：一个平台的现金都不可信时才退回总市值。
            * 两页显示同一个数字却挂着不同的名字，比任何解释文案都更容易让人以为出了错。 */}
          <div className="overview__label">
            {showsAssets ? '总资产' : '总市值'}
            {cashPartial && <span className="overview__qualifier">部分现金未录</span>}
          </div>
          <div className="overview__market tnum">
            {pending ? (
              <span className="skeleton skeleton--hero" />
            ) : (
              formatMoney(overview?.totalAssets)
            )}
          </div>
          {/* 总资产是加出来的，把加数摆出来：不然「总资产」和总览页的「总市值」
            * 是两个不同的数，用户会以为其中一个错了。
            *
            * 这里的现金取 overview.cashBalance 而不是账本的 led.balance：
            * 部分平台不可信时，账本余额含着那些平台的流水净额，摆出来加不平。 */}
          <div className="overview__meta">
            {pending ? (
              <span className="skeleton" style={{ width: 200 }} />
            ) : showsAssets ? (
              <>
                <span>
                  持仓 <strong className="tnum">{formatMoney(overview?.marketValue)}</strong>
                </span>
                <span className="overview__op" aria-hidden="true">
                  +
                </span>
                <span>
                  现金 <strong className="tnum">{formatMoney(overview?.cashBalance)}</strong>
                </span>
              </>
            ) : (
              <span>
                全部为持仓市值，现金未计入
              </span>
            )}
          </div>
          <div className="overview__cost">
            {pending ? (
              <span className="skeleton" style={{ width: 170 }} />
            ) : hasContribution ? (
              <>
                <span
                  title={
                    hasAward
                      ? '现金净入金（入金 − 出金）+ 股权激励归属价值。收益率拿它当分母。'
                      : '入金 − 出金。利息和账户费用不算本金投入，不在这里面。'
                  }
                >
                  {hasAward ? '总投入' : '净入金'}{' '}
                  <strong className="tnum">
                    {formatMoney(hasAward ? ret?.totalContribution : ret?.netContribution)}
                  </strong>
                </span>
                {/* 这个数会比总览的「总回报」多出「利息 − 账户费用」：那边只算投资本身
                  * 赚了多少，这边算的是账户整体多出来多少钱。两页并排看必然对不上，
                  * 与其让人以为哪个算错了，不如把差在哪写清楚。 */}
                <span
                  className={`tnum ${pnlClass(ret?.netGain)}`}
                  title="总资产 − 总投入。含利息与账户费用，所以会和总览的「总回报」差一点。"
                >
                  净收益 {formatMoney(ret?.netGain, { sign: true })}
                </span>
              </>
            ) : (
              /* 总投入为 0 时，「净收益」等于总市值本身——把整笔市值当成赚来的，
               * 数字虽然是对的，读出来却是假的。这种时候不如什么都不摆。 */
              <span>总投入与净收益需要入金或股权激励记录才能算</span>
            )}
          </div>

          {/* 有股权激励时「投入」不再只有现金一条来源，把两个加数摆出来。
            * 和上面「持仓 + 现金」同一个排版：加号是布局的一部分，不是文案里的字符。
            * 没有股权激励时整行不渲染——那种情况下总投入就是净入金，
            * 摆一条「现金 $X + 股权激励 $0」只是在说一件没发生的事。 */}
          {!pending && hasAward && (
            <div className="overview__split">
              <span title="入金 − 出金">
                现金 <strong className="tnum">{formatMoney(ret?.netContribution)}</strong>
              </span>
              <span className="overview__op" aria-hidden="true">
                +
              </span>
              <span title="各笔归属的「到账股数 × 归属日每股公允价值」之和。不进现金余额。">
                股权激励{' '}
                <strong className="tnum">{formatMoney(ret?.equityAwardContribution)}</strong>
              </span>
            </div>
          )}
        </div>

        <div className="returns">
          <div className="returns__head">
            <span className="overview__label">收益率</span>
            <span className="returns__since">
              {ret?.firstFlowDate ? `自 ${ret.firstFlowDate} 首笔投入起` : '尚无投入记录'}
            </span>
          </div>

          <div className="rates">
            <Rate
              lead
              title="XIRR · 资金加权"
              value={ret?.xirr}
              fallback={missing?.short}
              desc={
                missing?.help ??
                (hasAward
                  ? '衡量「我的钱赚了多少」。每笔投入按在账户里待的天数加权，股权激励按归属日公允价值算作那天的一笔非现金投入。'
                  : '衡量「我的钱赚了多少」。每笔入金按在账户里待的天数加权，所以入金时点会影响它。')
              }
              pending={pending}
            />
            <Rate
              title="简单收益率"
              value={ret?.simpleReturn}
              fallback={
                ret?.xirrUnavailable === 'INCOMPLETE_ASSETS' ? '资产不完整' : '待录投入'
              }
              desc="（总资产 − 总投入）÷ 总投入。完全不看时间，摆在这里是给 XIRR 当参照物。"
              pending={pending}
            />
            <Rate
              title="TWR · 时间加权"
              value={ret?.twr}
              fallback={twrMissing?.short}
              desc={
                twrMissing?.help ??
                '衡量「我的选股能力」，剔除入金时点的影响。把每天的收益一段段链起来，所以入金再多也不会被算成上涨。'
              }
              pending={pending}
            />
          </div>
        </div>
      </section>

      <div className="dashboard-grid">
        <div>
          <div className="section-head">
            <h2 className="section-head__title">资金流水</h2>
            {data && <span className="section-head__count">共 {data.flows.total} 笔</span>}
            <div className="topbar__spacer" />
            <label className="sr-only" htmlFor="funds-platform">
              按平台筛选
            </label>
            <select
              id="funds-platform"
              value={platformFilter}
              onChange={(e) => setPlatformFilter(e.target.value)}
            >
              <option value="">全部平台</option>
              {data?.platforms.map((p) => (
                <option key={p.id} value={p.id}>
                  {p.name}
                </option>
              ))}
            </select>
          </div>

          <div className="table-wrap">
            <div className="table-scroll">
              <table>
                <thead>
                  <tr>
                    <th>日期</th>
                    <th>平台</th>
                    <th>类型</th>
                    <th>金额</th>
                    <th>备注</th>
                    <th />
                  </tr>
                </thead>
                <tbody>
                  {data?.flows.items.map((f) => {
                    const meta = CASH_TYPE_META[f.type]
                    return (
                      <tr key={f.id}>
                        <td className="tnum">{f.date}</td>
                        <td>{platformName.get(f.platformId) ?? `#${f.platformId}`}</td>
                        <td>
                          <span className={`tag ${meta.className}`} title={meta.title}>
                            {meta.label}
                          </span>
                        </td>
                        {/* 进出方向靠正负号表达，不涂红绿：入金不是「涨」，出金也不是「跌」 */}
                        <td className="tnum">{formatMoney(meta.sign * f.amount, { sign: true })}</td>
                        <td className="tx-note" title={f.note ?? ''}>
                          {f.note ?? ''}
                        </td>
                        <td>
                          <div className="row-actions">
                            <button
                              className="btn btn--ghost btn--icon"
                              onClick={() => {
                                setEditing(f)
                                setShowForm(true)
                              }}
                              title="编辑"
                              aria-label={`编辑 ${f.date} 的${meta.label}记录`}
                            >
                              <IconPencil size={14} />
                            </button>
                            <button
                              className="btn btn--danger btn--icon"
                              onClick={() => remove(f)}
                              title="删除"
                              aria-label={`删除 ${f.date} 的${meta.label}记录`}
                            >
                              <IconTrash size={14} />
                            </button>
                          </div>
                        </td>
                      </tr>
                    )
                  })}
                </tbody>
              </table>
            </div>
            {loading && <EmptyState icon={false}>加载中…</EmptyState>}
            {!loading && data?.flows.items.length === 0 && (
              <EmptyState>
                {platformFilter ? (
                  '这个平台还没有资金记录'
                ) : noPlatform ? (
                  '还没有资金记录'
                ) : hasAward ? (
                  /* 只有股权激励时收益率已经算得出来了，不能再让用户去补一笔
                    * 不存在的入金——那句话会把「还没做的事」说成「做错了的事」。 */
                  <>
                    还没有现金进出记录。
                    <br />
                    收益率已按股权激励的归属价值算出；真金白银入过金的话，补录后会更完整。
                  </>
                ) : (
                  <>
                    还没有资金记录。
                    <br />
                    先录一笔入金，现金余额和年化收益率就都有了。
                  </>
                )}
              </EmptyState>
            )}
          </div>
        </div>

        <div className="side-stack">
          {/* 余额是算出来的，不是存下来的。把算式一行行摊开，才好拿去和券商账户对账——
            * 对不上时一眼看出是哪一项漏了，而不是只知道「差了 371 块」。 */}
          <div className="card">
            <h2 className="card__title">现金余额怎么来的</h2>
            <div className="ledger">
              <LedgerRow label="入金" value={led?.deposit} sign={1} pending={pending} />
              <LedgerRow label="出金" value={led?.withdraw} sign={-1} pending={pending} />
              <LedgerRow label="利息收入" value={led?.interest} sign={1} pending={pending} />
              <LedgerRow label="账户费用" value={led?.fee} sign={-1} pending={pending} />
              <LedgerRow label="买入支出" value={led?.buyCost} sign={-1} pending={pending} />
              <LedgerRow label="卖出到手" value={led?.sellProceeds} sign={1} pending={pending} />
              <LedgerRow label="分红到手" value={led?.dividend} sign={1} pending={pending} />
              <div className="ledger__row ledger__row--total">
                <span>{led?.tracked ? '现金余额' : '买卖净额'}</span>
                <span className="tnum">
                  {pending ? (
                    <span className="skeleton" style={{ width: 84 }} />
                  ) : (
                    formatMoney(led?.balance)
                  )}
                </span>
              </div>
            </div>
            {/* 这张卡是「已录流水的全貌」，右边「各平台资产」是「哪些平台的余额可信」，
              * 两个口径不一样：部分平台缺记录时，这里的净额含着那些平台的流水，
              * 而总资产只采信可信平台的现金。两个数摆在一页上必须各自说清楚自己是什么，
              * 否则看起来就是同一个字段自相矛盾。 */}
            <p className="card__note">
              {led?.tracked
                ? '后三项来自「交易流水」，不用在这里重复录入，余额会自动把它们算进去。'
                : cashPartial
                  ? '后三项来自「交易流水」。这个净额含着资金来源尚未录全的平台，所以不是账上的真实余额；总资产只计入了现金可信的那些平台，两个数因此对不上。'
                  : '后三项来自「交易流水」。资金来源记录不完整时，这个数只是已录流水净额，不是账上的真实余额，所以总资产里按 0 计。'}
              {/* 股权激励是这张卡里唯一「在交易流水里、却不出现在这个算式中」的类型。
                * 不说一句，用户会以为漏算了一项。 */}
              {hasAward && '股权激励是实物到账，不经过现金，所以不在这个算式里。'}
            </p>
          </div>

          <div className="card">
            <h2 className="card__title">各平台资产</h2>
            <div className="table-scroll">
              <table className="table--compact">
                <thead>
                  <tr>
                    <th>平台</th>
                    {/* 一个平台的现金都不可信时整列都是未知，收起来只留市值。
                      * 部分可信时这一列要留着——可信平台的现金（含融资负债）是真数，
                      * 藏起来等于把已经确认的钱和欠款一起抹掉。 */}
                    {showsAssets && <th>现金</th>}
                    <th>{showsAssets ? '合计' : '市值'}</th>
                  </tr>
                </thead>
                <tbody>
                  {(overview?.platforms ?? [])
                    .filter((p) => p.marketValue !== 0 || p.cashBalance !== 0 || !p.cashTracked)
                    .map((p) => (
                      <tr key={p.platformId}>
                        <td>{p.platformName}</td>
                        {showsAssets && (
                          <td className="tnum">
                            {/* 未录全的平台余额是「还不知道」，不是 0。
                              * 印成 $0.00 会和真的空账户长得一模一样。 */}
                            {p.cashTracked ? (
                              formatMoney(p.cashBalance)
                            ) : (
                              <span className="cell-unknown" title="该平台的现金支出缺少入金或期初余额记录">
                                未录全
                              </span>
                            )}
                          </td>
                        )}
                        <td className="tnum">{formatMoney(p.totalAssets)}</td>
                      </tr>
                    ))}
                </tbody>
              </table>
            </div>
            {!loading &&
              (overview?.platforms ?? []).every((p) => p.marketValue === 0 && p.cashBalance === 0) && (
                <EmptyState compact>暂无资产</EmptyState>
              )}
          </div>
        </div>
      </div>

      {showForm && data && (
        <CashFlowForm
          platforms={data.platforms}
          editing={editing}
          onClose={() => setShowForm(false)}
          onSaved={() => {
            setShowForm(false)
            reload()
          }}
        />
      )}

      {dialog}
    </main>
  )
}

interface RateProps {
  title: string
  value: number | null | undefined
  /** 算不出来时代替数值显示的短语 */
  fallback?: string
  /** 这个口径衡量的是什么；算不出来时换成「缺什么」 */
  desc: string
  /** 主口径，字号大一档 */
  lead?: boolean
  pending?: boolean
}

/**
 * 一个收益率口径。
 *
 * 三个口径含义不同：XIRR 测资金回报，TWR 测选股能力，简单收益率完全不看时间。
 * 光并排摆三个百分比，会被读成三个可比的数——所以每个都必须带一句「它衡量的是什么」。
 * 说明文字不是可选的装饰，是这块 UI 成立的前提。
 */
function Rate({ title, value, fallback, desc, lead, pending }: RateProps) {
  const has = value !== null && value !== undefined && Number.isFinite(value)
  return (
    <div className={`rate${lead ? ' rate--lead' : ''}`}>
      <div className="rate__title">{title}</div>
      <div className={`rate__value tnum ${has ? `${pnlClass(value)} dir` : 'rate__value--na'}`}>
        {pending ? (
          <span className="skeleton" style={{ width: lead ? 92 : 66 }} />
        ) : has ? (
          formatPct(value)
        ) : (
          (fallback ?? '—')
        )}
      </div>
      <p className="rate__desc">{desc}</p>
    </div>
  )
}

interface LedgerRowProps {
  label: string
  value: number | undefined
  /** 这一项对余额的方向，决定显示 + 还是 − */
  sign: 1 | -1
  pending?: boolean
}

function LedgerRow({ label, value, sign, pending }: LedgerRowProps) {
  return (
    <div className="ledger__row">
      <span>{label}</span>
      <span className="tnum">
        {pending ? (
          <span className="skeleton" style={{ width: 72 }} />
        ) : value ? (
          formatMoney(sign * value, { sign: true })
        ) : (
          '—'
        )}
      </span>
    </div>
  )
}
