import { useId, useMemo, useState } from 'react'
import { Link } from 'react-router-dom'
import { api } from '../api/client'
import { useConfirm } from '../components/ConfirmDialog'
import { EmptyState } from '../components/EmptyState'
import { ErrorAlert } from '../components/ErrorAlert'
import { OptionForm } from '../components/OptionForm'
import { SplitForm } from '../components/SplitForm'
import { TransactionForm } from '../components/TransactionForm'
import {
  IconAlertTriangle,
  IconCheck,
  IconPencil,
  IconPlus,
  IconTrash,
  IconX,
} from '../components/icons'
import { errorMessage, useAsyncData } from '../hooks/useAsyncData'
import type { Transaction, TransactionType } from '../types'
import {
  formatMoney,
  formatPrice,
  formatQty,
  formatSplitEvent,
  formatSplitRatio,
  splitDirection,
} from '../utils/format'
import { displaySymbol, isOption } from '../utils/occ'

interface Filter {
  symbol: string
  platformId: string
  type: string
  from: string
  to: string
}

const EMPTY_FILTER: Filter = { symbol: '', platformId: '', type: '', from: '', to: '' }

/**
 * 流水类型的展示口径：标签文字 + 胶囊配色 + 金额列的含义 + 费用怎么并进金额。
 *
 * `amount` 说明这一行的金额是什么，各类型都不同——买入是支出、卖出是到手、
 * 分红是税后到手、股权激励是归属价值（不动现金）。混成一句「金额」会让人
 * 把归属价值读成一笔买入支出。拆合股和期权终结事件根本没有金额，`amount` 为 null。
 *
 * `feeSign` 是费用并进金额的方向：付钱的一边费用推高成本（+1），收钱的一边
 * 费用从收入里扣（−1）。恒为 0 的费用直接标 0，不必假装它有方向。
 */
const TYPE_META: Record<
  TransactionType,
  { label: string; className: string; amount: string | null; feeSign: 1 | -1 | 0 }
> = {
  BUY: { label: '买入', className: 'tag--buy', amount: '本次支出', feeSign: 1 },
  SELL: { label: '卖出', className: 'tag--sell', amount: '本次到手', feeSign: -1 },
  DIVIDEND: { label: '分红', className: 'tag--dividend', amount: '税后到手', feeSign: -1 },
  // 股权激励既不是买也不是卖，也不是分红——用中性描边档，同 tag--cash-minor 的理由：
  // 它没有方向，涂红绿会在「绿涨红跌」开关上线时传达一个不存在的方向。
  EQUITY_AWARD: { label: '股权激励', className: 'tag--award', amount: '归属价值', feeSign: 0 },
  // 拆合股同理没有方向，而且连金额都没有：不产生现金流，也不改变总成本。
  // 与股权激励共用中性档但走描边，两者会在同一列里出现，实心/描边才分得开。
  SPLIT: { label: '拆股 / 合股', className: 'tag--split', amount: null, feeSign: 0 },
  // 到期、行权和被指派都是「合约归零」：不产生现金流，未了结部分的权利金一次性
  // 转成已实现盈亏。盈亏是结果不是方向，涂成买卖那两档会让人以为账上进出了钱，
  // 所以同拆合股走中性描边档。
  // 三者分开成三个标签而不是合成「终结」：行权后账户里会多出正股，被指派后会少掉
  // （或多出）正股，到期什么都不会发生。事后核对时这个区别决定了该不该再去找一笔正股流水。
  EXPIRE: { label: '到期作废', className: 'tag--expire', amount: null, feeSign: 0 },
  EXERCISE: { label: '行权', className: 'tag--exercise', amount: null, feeSign: 0 },
  ASSIGN: { label: '被指派', className: 'tag--assign', amount: null, feeSign: 0 },
  // 期权四个方向写全名，不用「买入 / 卖出」：买入既可能建立多头也可能回补空头，
  // 卖出既可能了结多头也可能卖出开仓，两个字承载不了这个区别，而两边的成本、
  // 现金和盈亏算法完全相反。
  //
  // 配色分两个轴，比四种互不相干的颜色更好记：色系跟着现金方向走（同股票买卖，
  // 买入档 = 付钱，卖出档 = 收钱），实心 / 描边跟着开仓平仓走（实心 = 建立了仓位，
  // 描边 = 仓位正在消失）。光靠标签文字区分的话，「卖出开仓」和「卖出平仓」
  // 只差一个字，恰恰是最需要分清的一对。
  BUY_TO_OPEN: {
    label: '买入开仓',
    className: 'tag--buy-open',
    amount: '本次支出',
    feeSign: 1,
  },
  SELL_TO_CLOSE: {
    label: '卖出平仓',
    className: 'tag--sell-close',
    amount: '本次到手',
    feeSign: -1,
  },
  SELL_TO_OPEN: {
    label: '卖出开仓',
    className: 'tag--sell-open',
    amount: '收到权利金',
    feeSign: -1,
  },
  BUY_TO_CLOSE: {
    label: '买入平仓',
    className: 'tag--buy-close',
    amount: '支付回补权利金',
    feeSign: 1,
  },
}


/** 期权终结事件：合约归零，没有价格、费用与现金流，日期是事件日而非成交日 */
const isTerminalType = (type: TransactionType) =>
  type === 'EXPIRE' || type === 'EXERCISE' || type === 'ASSIGN'

export function Transactions() {
  const [filter, setFilter] = useState<Filter>(EMPTY_FILTER)
  const [showForm, setShowForm] = useState(false)
  const [showSplitForm, setShowSplitForm] = useState(false)
  const [showOptionForm, setShowOptionForm] = useState(false)
  const [editing, setEditing] = useState<Transaction | null>(null)
  // 批量拆股写了几笔只有这一刻知道：刷新之后流水里就只是普通几行了。
  // 不说一句，用户没法确认「所有平台都记上了」。
  const [notice, setNotice] = useState<string | null>(null)
  const { confirm, dialog } = useConfirm()
  const uid = useId()
  const fid = (name: string) => `${uid}-${name}`

  const { data, loading, error, reload, setError } = useAsyncData(async () => {
    const [platforms, txs] = await Promise.all([
      api.listPlatforms(),
      api.listTransactions({
        symbol: filter.symbol.trim().toUpperCase() || undefined,
        platformId: filter.platformId ? Number(filter.platformId) : undefined,
        type: (filter.type as TransactionType) || undefined,
        from: filter.from || undefined,
        to: filter.to || undefined,
      }),
    ])
    return { platforms, txs }
  }, [filter])

  const platformName = useMemo(() => {
    const m = new Map<number, string>()
    for (const p of data?.platforms ?? []) m.set(p.id, p.name)
    return m
  }, [data?.platforms])

  const remove = (t: Transaction) => {
    const meta = TYPE_META[t.type]
    // 期权在库里是 OCC 机器码，确认框里必须换成可读合约名，否则用户根本
    // 认不出自己要删的是哪一张
    const name = displaySymbol(t)
    const unit = isOption(t) ? '张' : '股'
    confirm({
      title: `删除${meta.label}`,
      danger: true,
      confirmLabel: '删除',
      message:
        t.type === 'DIVIDEND' ? (
          <>
            确定删除 <strong>{t.tradeDate}</strong> 这笔 <strong>{name}</strong> 分红
            （{formatQty(t.quantity)} 股 × {formatPrice(t.price)}/股）？
            <br />
            删除后总回报里的累计分红会相应减少。
          </>
        ) : t.type === 'EQUITY_AWARD' ? (
          <>
            确定删除 <strong>{t.tradeDate}</strong> 这笔 <strong>{name}</strong> 股权激励
            （{formatQty(t.quantity)} 股 × {formatPrice(t.price)}/股）？
            <br />
            删除后持仓和成本会相应减少，资金页的总投入与收益率也会跟着变。
          </>
        ) : t.type === 'SPLIT' ? (
          /* 删掉一笔就只有这个平台的股数变回去，其他平台还停在拆股后——
           * 这个「删一半」的中间态才是真正的风险，必须说在前面。 */
          <>
            确定删除 <strong>{t.tradeDate}</strong> 在
            「{platformName.get(t.platformId) ?? `#${t.platformId}`}」上的{' '}
            <strong>{name}</strong> {formatSplitEvent(t.quantity)}？
            <br />
            同一次拆股在其他平台上是各自独立的记录，只删这一笔的话，其余平台的股数仍按
            拆股后计算。
          </>
        ) : isTerminalType(t.type) ? (
          /* 终结事件删掉之后合约会「复活」成未平仓持仓，而它多半早就过期了——
           * 这个后果比一笔普通买卖的撤销更违反直觉，值得单独说一句。
           * 多头和空头复活出来的东西不一样：行权撤销的是一笔已实现亏损，
           * 被指派撤销的是一笔已实现收益，还会把回补负债重新挂回账上。
           * 到期两边都可能，只能说盈亏。 */
          <>
            确定删除 <strong>{t.tradeDate}</strong> 这笔 <strong>{name}</strong> {meta.label}
            （{formatQty(t.quantity)} 张）？
            <br />
            {t.type === 'EXERCISE'
              ? `删除后这 ${formatQty(t.quantity)} 张会重新计为未平仓多头，已实现亏损相应转回浮动亏损。`
              : t.type === 'ASSIGN'
                ? `删除后这 ${formatQty(t.quantity)} 张会重新计为未平仓空头，已收权利金从已实现收益转回浮动盈亏，回补负债重新计入持仓。`
                : `删除后这 ${formatQty(t.quantity)} 张会重新计为未平仓持仓，已实现盈亏相应转回浮动盈亏。`}
          </>
        ) : (
          <>
            确定删除 <strong>{t.tradeDate}</strong> 这笔 <strong>{name}</strong>{' '}
            {meta.label}
            （{formatQty(t.quantity)} {unit} @ {formatPrice(t.price)}）？
            <br />
            删除后所有持仓和盈亏数字会重新计算。
          </>
        ),
      onConfirm: async () => {
        try {
          await api.deleteTransaction(t.id)
          setNotice(null)
          reload()
        } catch (e) {
          setError(errorMessage(e))
        }
      },
    })
  }

  const openNew = () => {
    setEditing(null)
    setNotice(null)
    setShowForm(true)
  }

  const openNewSplit = () => {
    setEditing(null)
    setNotice(null)
    setShowSplitForm(true)
  }

  const openNewOption = () => {
    setEditing(null)
    setNotice(null)
    setShowOptionForm(true)
  }

  /**
   * 编辑时按流水本身挑表单，而不是按用户从哪个按钮进来的。
   *
   * SPLIT 没有平台、价格和费用；期权的标的是四个字段拼出来的合约、数量单位是张，
   * 到期、行权和被指派连价格都没有。两者都放不进通用表单，各有专用入口。
   */
  const openEdit = (t: Transaction) => {
    setEditing(t)
    setNotice(null)
    if (t.type === 'SPLIT') setShowSplitForm(true)
    else if (isOption(t)) setShowOptionForm(true)
    else setShowForm(true)
  }


  const hasFilter = Object.values(filter).some((v) => v !== '')
  // 交易必须归属到平台，没有平台时不能录入
  const noPlatform = data !== null && data.platforms.length === 0

  return (
    <main className="page" id="main">
      <div className="page__header">
        <h1 className="page__title">交易流水</h1>
        {data && <span className="page__subtitle">共 {data.txs.total} 笔</span>}
        {/* 三个入口而不是一个下拉里的三个选项：拆股是市场公告，期权的标的是四个字段
          * 拼出来的合约，买卖是自己的决策——字段几乎不重叠，混进同一张表单的话
          * 「类型」会从一个字段变成会重排半张表的模式开关。
          * 次要按钮在左，主操作在右，符合从左到右递进的阅读顺序。
          * 包一层是为了窄屏：几个按钮要么同行，要么整组一起换行，不能只掉下去一个。 */}
        <div className="page__actions">
          <button
            className="btn"
            onClick={openNewSplit}
            disabled={noPlatform}
            title={noPlatform ? '请先在「平台管理」创建平台' : '按持仓自动记录到每个平台'}
          >
            拆股 / 合股
          </button>
          <button
            className="btn"
            onClick={openNewOption}
            disabled={noPlatform}
            title={noPlatform ? '请先在「平台管理」创建平台' : '开仓、平仓、到期与行权'}
          >
            期权
          </button>
          <button
            className="btn btn--primary"
            onClick={openNew}
            disabled={noPlatform}
            title={noPlatform ? '请先在「平台管理」创建平台' : ''}
          >
            <IconPlus size={14} />
            新增交易
          </button>
        </div>
      </div>

      <ErrorAlert message={error} onDismiss={() => setError(null)} />

      {/* 批量拆股写了几笔，刷新之后就看不出来了——这条提示是唯一的回执。
        * role="status" 让读屏用户也能听到，不然这次操作对他们是完全无声的。 */}
      {notice && (
        <div className="alert alert--ok" role="status">
          <IconCheck size={15} className="alert__icon" />
          <div className="alert__text">{notice}</div>
          <button
            className="btn btn--ghost btn--sm alert__close"
            onClick={() => setNotice(null)}
            aria-label="关闭提示"
          >
            <IconX size={14} />
          </button>
        </div>
      )}

      {noPlatform && (
        <div className="alert alert--warn">
          <IconAlertTriangle size={15} className="alert__icon" />
          <div className="alert__text">
            每笔交易都要归属到一个券商平台，所以得先去
            <Link to="/platforms" className="alert__link">
              平台管理
            </Link>
            添加你用的券商，回来才能录入交易。
          </div>
        </div>
      )}

      <div className="toolbar">
        <div className="field">
          <label className="field__label" htmlFor={fid('f-symbol')}>
            代码
          </label>
          <input
            id={fid('f-symbol')}
            value={filter.symbol}
            placeholder="股票或期权正股代码"
            onChange={(e) => setFilter({ ...filter, symbol: e.target.value.toUpperCase() })}
          />
        </div>
        <div className="field">
          <label className="field__label" htmlFor={fid('f-platform')}>
            平台
          </label>
          <select
            id={fid('f-platform')}
            value={filter.platformId}
            onChange={(e) => setFilter({ ...filter, platformId: e.target.value })}
          >
            <option value="">全部</option>
            {data?.platforms.map((p) => (
              <option key={p.id} value={p.id}>
                {p.name}
              </option>
            ))}
          </select>
        </div>
        <div className="field">
          <label className="field__label" htmlFor={fid('f-type')}>
            类型
          </label>
          <select
            id={fid('f-type')}
            value={filter.type}
            onChange={(e) => setFilter({ ...filter, type: e.target.value })}
          >
            <option value="">全部</option>
            <option value="BUY">买入</option>
            <option value="SELL">卖出</option>
            <option value="DIVIDEND">分红</option>
            <option value="EQUITY_AWARD">股权激励</option>
            <option value="SPLIT">拆股 / 合股</option>
            {/* 期权单独分一组：这七项只对期权成立，混在股票动作里会让人以为
              * 「卖出开仓」也能用在股票上。四个方向写全名，理由同类型标签。 */}
            <optgroup label="期权">
              <option value="BUY_TO_OPEN">买入开仓</option>
              <option value="SELL_TO_CLOSE">卖出平仓</option>
              <option value="SELL_TO_OPEN">卖出开仓</option>
              <option value="BUY_TO_CLOSE">买入平仓</option>
              <option value="EXPIRE">到期作废</option>
              <option value="EXERCISE">行权</option>
              <option value="ASSIGN">被指派</option>
            </optgroup>
          </select>
        </div>
        <div className="field">
          <label className="field__label" htmlFor={fid('f-from')}>
            起始日期
          </label>
          <input
            id={fid('f-from')}
            type="date"
            value={filter.from}
            onChange={(e) => setFilter({ ...filter, from: e.target.value })}
          />
        </div>
        <div className="field">
          <label className="field__label" htmlFor={fid('f-to')}>
            截止日期
          </label>
          <input
            id={fid('f-to')}
            type="date"
            value={filter.to}
            onChange={(e) => setFilter({ ...filter, to: e.target.value })}
          />
        </div>
        {hasFilter && (
          <button className="btn" onClick={() => setFilter(EMPTY_FILTER)}>
            清除筛选
          </button>
        )}
      </div>

      <div className="table-wrap">
        <div className="table-scroll">
          <table>
            <thead>
              <tr>
                <th>日期</th>
                <th>代码</th>
                <th>平台</th>
                <th>类型</th>
                <th>数量</th>
                <th>单价</th>
                <th>费用 / 税</th>
                <th>金额</th>
                <th>备注</th>
                <th />
              </tr>
            </thead>
            <tbody>
              {data?.txs.items.map((t) => {
                const meta = TYPE_META[t.type]
                const isSplit = t.type === 'SPLIT'
                const option = isOption(t)
                const terminal = isTerminalType(t.type)
                const name = displaySymbol(t)
                // 期权按每股权利金报价，一张合约对应 multiplier 股。漏掉乘数的话
                // 一笔 $5 的买入会显示成 $5 而不是 $500，整整差 100 倍——这是本页
                // 唯一一处「不报错但数字全错」的地方。
                const gross = t.quantity * t.price * t.multiplier
                // 付钱的一边（买入、买入开仓、买入平仓）费用推高支出，收钱的一边
                // （卖出、卖出平仓、卖出开仓、分红）费用从收入里扣。
                // 股权激励没有现金进出，这一列是归属价值本身（fee 恒为 0，不参与）。
                // 拆合股连金额都没有：不动现金、不动总成本，quantity 是比例不是股数，
                // 乘出来的 0 是个纯粹的伪数字，整列显示 —。
                // 到期、行权和被指派同样没有金额：合约归零不产生任何现金流。
                const net = gross + meta.feeSign * t.fee
                const noAmount = isSplit || terminal
                // 归属价值不是现金流，说什么必须直接写在格子里。
                // 期权四个方向同理：同一列里「收到权利金」和「支付回补权利金」
                // 都是不带符号的正数，光看数字分不出钱是进来还是出去，
                // 而这恰恰是卖方期权最容易记反的一件事。
                const amountLabel = noAmount ? null : option || t.type === 'EQUITY_AWARD' ? meta.amount : null
                return (
                  <tr key={t.id}>
                    {/* 拆合股的日期是「生效日」——换股在这天开盘前就完成了，不是一次成交。
                      * 期权终结事件的日期同理是「事件日期」，不是成交日。
                      * 和下面的换股比例同一个处理：改了含义的格子都把新名字摆在明面上，
                      * 只挂 title 的话触屏和读屏都读不到。 */}
                    <td className="tnum">
                      {isSplit || terminal ? (
                        <span className="tx-cell">
                          <span className="tx-cell__label">{isSplit ? '生效日' : '事件日期'}</span>
                          <span>{t.tradeDate}</span>
                        </span>
                      ) : (
                        t.tradeDate
                      )}
                    </td>
                    {/* 期权在库里是 21 字符的 OCC 机器码，这里显示的是它的可读形式。
                      * 机器码不进界面：没有人能从 `AAPL  260116C00150000` 一眼读出
                      * 这是哪只票、什么价、什么时候到期。 */}
                    <td>
                      <span className="symbol-cell__ticker">{name}</span>
                    </td>
                    <td>{platformName.get(t.platformId) ?? `#${t.platformId}`}</td>
                    <td>
                      <span className={`tag ${meta.className}`}>{meta.label}</span>
                    </td>
                    {/* 拆合股这一格不是股数而是比例，`4` 摆在「数量」列下会被读成 4 股；
                      * 期权是张不是股，1 张对应 100 股，两个数差一百倍，单位必须写出来 */}
                    <td className="tnum">
                      {isSplit ? (
                        <span className="tx-cell">
                          <span className="tx-cell__label">换股比例</span>
                          <span>
                            <span className="tnum">{formatSplitRatio(t.quantity)}</span>{' '}
                            {splitDirection(t.quantity)}
                          </span>
                        </span>
                      ) : option ? (
                        <span className="tx-cell">
                          <span className="tx-cell__label">{terminal ? '终结张数' : '张数'}</span>
                          <span className="tnum">{formatQty(t.quantity)}</span>
                        </span>
                      ) : (
                        formatQty(t.quantity)
                      )}
                    </td>
                    {/* 期权的单价是每股权利金，不是一张合约的价钱——同一列里
                      * 股票的 $200.50 和期权的 $5.00 差着一个 100 倍的乘数 */}
                    <td className="tnum">
                      {isSplit || terminal ? (
                        '—'
                      ) : option ? (
                        <span className="tx-cell">
                          <span className="tx-cell__label">每股权利金</span>
                          <span className="tnum">{formatPrice(t.price)}</span>
                        </span>
                      ) : (
                        formatPrice(t.price)
                      )}
                    </td>
                    <td className="tnum">{!noAmount && t.fee ? formatMoney(t.fee) : '—'}</td>
                    <td
                      title={
                        meta.amount ??
                        (isSplit ? '拆股/合股不产生现金流' : '到期/行权/被指派不产生现金流')
                      }
                    >
                      {noAmount ? (
                        <span className="tnum">—</span>
                      ) : amountLabel ? (
                        <span className="tx-cell">
                          <span className="tx-cell__label">{amountLabel}</span>
                          <span className="tnum">{formatMoney(net)}</span>
                        </span>
                      ) : (
                        <span className="tnum">{formatMoney(net)}</span>
                      )}
                    </td>
                    <td className="tx-note" title={t.note ?? ''}>
                      {t.note ?? ''}
                    </td>
                    <td>
                      <div className="row-actions">
                        <button
                          className="btn btn--ghost btn--icon"
                          onClick={() => openEdit(t)}
                          title="编辑"
                          aria-label={`编辑 ${t.tradeDate} 的 ${name}`}
                        >
                          <IconPencil size={14} />
                        </button>
                        <button
                          className="btn btn--danger btn--icon"
                          onClick={() => remove(t)}
                          title="删除"
                          aria-label={`删除 ${t.tradeDate} 的 ${name}`}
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
        {!loading && data?.txs.items.length === 0 && (
          <EmptyState>
            {hasFilter
              ? '没有符合条件的交易记录'
              : noPlatform
                ? '还没有交易记录'
                : '还没有交易记录，点右上角「新增交易」开始录入'}
          </EmptyState>
        )}
      </div>

      {showForm && data && (
        <TransactionForm
          platforms={data.platforms}
          editing={editing}
          onClose={() => setShowForm(false)}
          onSaved={() => {
            setShowForm(false)
            reload()
          }}
        />
      )}

      {showSplitForm && data && (
        <SplitForm
          platforms={data.platforms}
          editing={editing}
          onClose={() => setShowSplitForm(false)}
          onSaved={(createdCount) => {
            setShowSplitForm(false)
            setNotice(
              createdCount === null
                ? '已更新这笔拆股 / 合股记录，其他平台的记录不受影响。'
                : `已为 ${createdCount} 个平台创建记录，持仓股数与均价已按比例更新。`,
            )
            reload()
          }}
        />
      )}

      {showOptionForm && data && (
        <OptionForm
          platforms={data.platforms}
          editing={editing}
          onClose={() => setShowOptionForm(false)}
          onSaved={() => {
            setShowOptionForm(false)
            reload()
          }}
        />
      )}

      {dialog}
    </main>
  )
}
