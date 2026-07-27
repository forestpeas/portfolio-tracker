import { useMemo, useState } from 'react'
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

/**
 * XIRR 算不出来时给出原因，而不是干摆一个「—」。
 * 三种原因缺的东西不一样，用户能做的事也不一样，所以分开说。
 */
const XIRR_MISSING: Record<XirrUnavailable, { short: string; help: string }> = {
  NO_FLOWS: {
    short: '待录入金',
    help: '年化要知道每笔钱是什么时候进场的。录入第一笔入金后这里就有数了。',
  },
  NO_TIME_SPAN: {
    short: '待跨日',
    help: '所有资金都是同一天进的账，还没有时间跨度，年化无从谈起。',
  },
  NO_SOLUTION: {
    short: '无解',
    help: '资金进出的形态让方程没有实数解，例如只有出金没有入金。补齐入金记录通常就能算出来。',
  },
}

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
  // 首屏还没有数据时显示骨架而不是「—」，少一次数字跳动
  const pending = loading && !data
  const noPlatform = data !== null && data.platforms.length === 0
  const untracked = data !== null && led?.tracked === false
  const missing = ret?.xirrUnavailable ? XIRR_MISSING[ret.xirrUnavailable] : null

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
            还没有任何入金记录，下面的现金余额只是买卖净额，对不上券商账户。
            补齐入金流水后，余额才是真实余额，年化收益率也才算得出来。
          </div>
        </div>
      )}

      {overview?.hasMissingPrice && (
        <div className="alert alert--warn">
          <IconAlertTriangle size={15} className="alert__icon" />
          <div className="alert__text">
            部分标的取不到行情，它们的市值按 0 计入总资产，收益率会因此偏低。
          </div>
        </div>
      )}

      {/* 左边「我现在有多少」，右边「这些钱赚得怎么样」，与总览页同一套面板结构。
        * 总览的右区是一条加法等式，这里不是——三个收益率是同一件事的三种口径，
        * 彼此不能相加，所以没有运算符，靠字号分主次。 */}
      <section className="overview" aria-label="资金总览">
        <div className="overview__value">
          {/* 和总览页用同一套口径：没录过现金流水时现金不计入，那个数就还是总市值。
            * 两页显示同一个数字却挂着不同的名字，比任何解释文案都更容易让人以为出了错。 */}
          <div className="overview__label">{led?.tracked ? '总资产' : '总市值'}</div>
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
            * 没录过现金流水时不摆这一行——那种情况下账本余额只是买卖净额（负数），
            * 后端也没把它计入总资产，摆出来就是一条不成立的等式。 */}
          <div className="overview__meta">
            {pending ? (
              <span className="skeleton" style={{ width: 200 }} />
            ) : led?.tracked ? (
              <>
                <span>
                  持仓 <strong className="tnum">{formatMoney(overview?.marketValue)}</strong>
                </span>
                <span className="overview__op" aria-hidden="true">
                  +
                </span>
                <span>
                  现金 <strong className="tnum">{formatMoney(led.balance)}</strong>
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
            ) : led?.tracked ? (
              <>
                <span title="入金 − 出金。利息和账户费用不算本金投入，不在这里面。">
                  净入金 <strong className="tnum">{formatMoney(ret?.netContribution)}</strong>
                </span>
                {/* 这个数会比总览的「总回报」多出「利息 − 账户费用」：那边只算投资本身
                  * 赚了多少，这边算的是账户整体多出来多少钱。两页并排看必然对不上，
                  * 与其让人以为哪个算错了，不如把差在哪写清楚。 */}
                <span
                  className={`tnum ${pnlClass(ret?.netGain)}`}
                  title="总资产 − 净入金。含利息与账户费用，所以会和总览的「总回报」差一点。"
                >
                  净收益 {formatMoney(ret?.netGain, { sign: true })}
                </span>
              </>
            ) : (
              /* 净入金为 0 时，「净收益」等于总市值本身——把整笔市值当成赚来的，
               * 数字虽然是对的，读出来却是假的。这种时候不如什么都不摆。 */
              <span>净入金与净收益需要入金记录才能算</span>
            )}
          </div>
        </div>

        <div className="returns">
          <div className="returns__head">
            <span className="overview__label">收益率</span>
            <span className="returns__since">
              {ret?.firstFlowDate ? `自 ${ret.firstFlowDate} 首笔入金起` : '尚无入金记录'}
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
                '衡量「我的钱赚了多少」。每笔入金按在账户里待的天数加权，所以入金时点会影响它。'
              }
              pending={pending}
            />
            <Rate
              title="简单收益率"
              value={ret?.simpleReturn}
              fallback="待入金"
              desc="（总资产 − 净入金）÷ 净入金。完全不看时间，摆在这里是给 XIRR 当参照物。"
              pending={pending}
            />
            <Rate
              title="TWR · 时间加权"
              value={null}
              fallback="待建"
              desc="衡量「我的选股能力」，剔除入金时点的影响。需要每日净值序列，等每日快照做完才能算。"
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
            {/* 没录入金时这个负数不是余额，只是买卖净额——右边「各平台资产」的现金列
              * 同时显示着 $0.00（后端按未知处理），两个数摆在一页上必须各自说清楚
              * 自己是什么，否则看起来就是同一个字段自相矛盾。 */}
            <p className="card__note">
              {led?.tracked
                ? '后三项来自「交易流水」，不用在这里重复录入，余额会自动把它们算进去。'
                : '后三项来自「交易流水」。缺了入金记录，这个数只是买卖进出的净额，不是账上的真实余额，所以总资产里按 0 计。'}
            </p>
          </div>

          <div className="card">
            <h2 className="card__title">各平台资产</h2>
            <div className="table-scroll">
              <table className="table--compact">
                <thead>
                  <tr>
                    <th>平台</th>
                    {/* 未录入金时每个平台的现金都是 0，那一整列既没有信息也不是真的，
                      * 不如收起来，只留市值。 */}
                    {led?.tracked && <th>现金</th>}
                    <th>{led?.tracked ? '合计' : '市值'}</th>
                  </tr>
                </thead>
                <tbody>
                  {(overview?.platforms ?? [])
                    .filter((p) => p.marketValue !== 0 || p.cashBalance !== 0)
                    .map((p) => (
                      <tr key={p.platformId}>
                        <td>{p.platformName}</td>
                        {led?.tracked && <td className="tnum">{formatMoney(p.cashBalance)}</td>}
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
