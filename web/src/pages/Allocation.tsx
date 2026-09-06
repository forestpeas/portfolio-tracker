/** 资产类型展示全局比例，主题直接列出跨资产组成，比例统一以正资产为分母。 */
import { useEffect, useRef, useState, type CSSProperties } from 'react'
import { Link } from 'react-router-dom'
import { api } from '../api/client'
import type { AllocationAsset, AllocationGroup, AllocationKind, AllocationResponse } from '../allocation-types'
import { AssetClassificationEditor } from '../components/AssetClassificationEditor'
import { ErrorAlert } from '../components/ErrorAlert'
import { EmptyState } from '../components/EmptyState'
import { IconRefresh } from '../components/icons'
import { errorMessage } from '../hooks/useAsyncData'
import { formatMoney, formatPct, formatQty, formatTime, pnlClass } from '../utils/format'
import '../allocation.css'

const KINDS: Record<AllocationKind, string> = {
  STOCK: '股票', CRYPTO: '加密资产', STABLECOIN: '稳定币', LONG_OPTION: '买入期权',
  SHORT_OPTION: '期权回补负债', CASH: '现金仓位', MARGIN: '融资欠款',
}
const TYPE_ORDER: AllocationKind[] = ['STOCK', 'CRYPTO', 'STABLECOIN', 'LONG_OPTION', 'CASH']
const kindStyle = (kind: string) => ({ '--allocation-fill': `var(--allocation-${kind.toLowerCase()})` }) as CSSProperties
const clampedWeight = (weight: number | null) => Math.min(1, Math.max(0, weight ?? 0))
function groupAmount(group: AllocationGroup, side: 'asset' | 'liability') {
  const missing = side === 'asset' ? group.missingAssetCount : group.missingLiabilityCount
  const count = side === 'asset' ? group.assetCount : group.liabilityCount
  return count > 0 && count === missing ? '未估值'
    : `${formatMoney(side === 'asset' ? group.assets : group.liabilities)}${missing > 0 ? '（部分）' : ''}`
}

function AssetTypes({ data, basis }: { data: AllocationResponse; basis: string }) {
  const positive = TYPE_ORDER.flatMap((kind) => data.distributions.assetType.filter((g) => g.id === kind))
  const debt = data.distributions.assetType.filter((g) => g.liabilityCount > 0)
  return <section className="card allocation-types" aria-labelledby="allocation-types-title">
    <div className="allocation-section-head"><h2 id="allocation-types-title">资产类型</h2><span>{basis} · {data.summary.positiveAssets > 0 ? '合计 100%' : '暂无可计算占比的正资产'}</span></div>
    <div className="allocation-composition" role="img" aria-label={`资产类型占比：${positive.map((g) => `${KINDS[g.id as AllocationKind]} ${formatPct(g.weight)}`).join('，') || '暂无正资产'}`}>
      {positive.filter((g) => (g.weight ?? 0) > 0).map((g) => <span key={g.id} style={{ ...kindStyle(g.id), width: `${clampedWeight(g.weight) * 100}%` }} title={`${KINDS[g.id as AllocationKind]} ${formatPct(g.weight)}`} />)}
    </div>
    <ul className="allocation-type-legend">
      {positive.map((g) => <li key={g.id} style={kindStyle(g.id)}>
        <span className="allocation-type-label"><i className="allocation-swatch" aria-hidden="true" />{KINDS[g.id as AllocationKind]}</span>
        <strong className="tnum">{formatPct(g.weight)}</strong>
        <span className="allocation-type-amount tnum">{groupAmount(g, 'asset')}</span>
        {g.missingAssetCount > 0 && <span className="allocation-subtext">{g.missingAssetCount} 项缺价</span>}
      </li>)}
    </ul>
    <p className="card__note">现金仓位含券商正现金余额与 SGOV；稳定币按市值单列。</p>
    {debt.length > 0 && <div className="allocation-debts" aria-label="负债构成"><span>负债 · 不计入上方占比</span>{debt.map((g) => <span key={g.id}>{g.label} <strong className="tnum">{groupAmount(g, 'liability')}</strong></span>)}</div>}
  </section>
}

function ThemeGroup({ group, assets, basis, onEdit }: { group: AllocationGroup; assets: AllocationAsset[]; basis: string; onEdit: (id: string, trigger: HTMLButtonElement) => void }) {
  const rows = assets.filter((a) => group.assetIds.includes(a.id))
  const breakdown = TYPE_ORDER.map((kind) => ({ kind, weight: rows.filter((a) => a.kind === kind && a.side === 'ASSET').reduce((sum, a) => sum + (a.weight ?? 0), 0) })).filter((part) => part.weight > 0)
  return <section className="allocation-theme" aria-label={`${group.label}组成`}>
    <div className="allocation-theme-summary">
      <h3>{group.label}</h3>
      {group.assetCount > 0 ? <>
        <strong className="allocation-theme-weight tnum">{formatPct(group.weight)}</strong>
        <span className="allocation-theme-amount tnum">{groupAmount(group, 'asset')}</span>
        <div className="allocation-theme-track" role="img" aria-label={`${group.label}占正资产 ${formatPct(group.weight)}`}>
          {breakdown.map((part) => <span key={part.kind} style={{ ...kindStyle(part.kind), width: `${clampedWeight(part.weight) * 100}%` }} />)}
        </div>
        {breakdown.length > 1 && <p className="allocation-theme-mix">{breakdown.map((part) => <span key={part.kind} style={kindStyle(part.kind)}><i className="allocation-swatch" aria-hidden="true" />{KINDS[part.kind]} {formatPct(part.weight)}</span>)}</p>}
      </> : <span className="allocation-theme-amount">仅含负债</span>}
      {group.liabilityCount > 0 && <span className="allocation-theme-debt">另列负债 <span className="tnum">{groupAmount(group, 'liability')}</span></span>}
      {group.missingCount > 0 && <span className="allocation-subtext">{group.missingCount} 项缺价，金额尚未计入</span>}
    </div>
    <div className="allocation-theme-members">
      <div className="allocation-members-head"><span>{rows.length} 项资产</span><span>金额 / {basis}</span></div>
      <ul>
        {rows.map((a) => <li key={a.id} className="allocation-member">
          <div className="allocation-member-name"><strong title={a.name ?? undefined}>{a.symbol}</strong><span>{a.classificationId === null ? a.name : KINDS[a.kind]}{a.kind === 'CASH' && a.symbol === 'SGOV' ? ' · 短期国债 ETF' : ''}</span>
            {(a.value === null || a.quoteStale || a.isManualPrice) && <span className="allocation-member-status">{a.value === null ? '缺少价格' : a.isManualPrice ? '手动价' : '过期缓存'}</span>}
            {a.uncoveredQuantity > 0 && <Link className="allocation-subtext" to="/dashboard">{formatQty(a.uncoveredQuantity)} 张未覆盖 · 查看期权</Link>}
          </div>
          <div className="allocation-member-value tnum"><span>{a.side === 'LIABILITY' ? '负债 ' : ''}{a.value === null ? '未估值' : formatMoney(a.value)}</span><span>{a.side === 'LIABILITY' ? '不计入占比' : formatPct(a.weight)}</span></div>
          {a.classificationId ? <button className="allocation-edit-link" aria-label={`调整 ${a.symbol} 主题`} onClick={(event) => onEdit(a.classificationId!, event.currentTarget)}>调整主题</button> : <span className="allocation-member-ledger">资金账本</span>}
        </li>)}
      </ul>
    </div>
  </section>
}

export function Allocation() {
  const [data, setData] = useState<AllocationResponse | null>(null)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)
  const [editor, setEditor] = useState<{ id: string | null; version: number } | null>(null)
  const sequence = useRef(0)
  const editorRef = useRef<HTMLDivElement>(null)
  const editorTrigger = useRef<HTMLButtonElement | null>(null)
  const initialData = useRef(false)
  async function load(options: { refresh?: boolean; cachedOnly?: boolean } = {}) {
    const run = ++sequence.current
    setLoading(true); setError(null)
    try { const next = await api.getAllocation(options); if (run === sequence.current) { setData(next); initialData.current = true } }
    catch (e) { if (run === sequence.current) setError(errorMessage(e)) }
    finally { if (run === sequence.current) setLoading(false) }
  }
  useEffect(() => { void load(); return () => { sequence.current++ } }, [])
  useEffect(() => { if (editor) { editorRef.current?.scrollIntoView?.({ block: 'start' }); editorRef.current?.focus() } }, [editor])
  function openEditor(id: string | null, trigger: HTMLButtonElement) {
    editorTrigger.current = trigger
    setEditor((current) => ({ id, version: (current?.version ?? 0) + 1 }))
  }
  const summary = data?.summary
  const basis = summary?.complete ? '占全部正资产' : '占已估值正资产'
  const overlaps = data?.assets.some((a) => a.themes.length > 1)
  return <main className="page allocation-page" id="main">
    <div className="page__header">
      <h1 className="page__title">资产分布</h1><span className="page__subtitle">看清不同资产之间的共同主题</span>
      <div className="page__actions"><button className="btn" onClick={(event) => openEditor(null, event.currentTarget)}>调整主题</button>
        <button className="btn" onClick={() => void load({ refresh: true })} disabled={loading}><IconRefresh size={14} className={loading ? 'spin' : undefined} />{loading && initialData.current ? '刷新中…' : '刷新行情'}</button>
      </div>
    </div>
    <ErrorAlert message={error} onDismiss={() => setError(null)} />
    {error && <button className="btn allocation-retry" onClick={() => void load()}>重试加载</button>}
    {editor && <div ref={editorRef} tabIndex={-1} className="allocation-editor-anchor"><AssetClassificationEditor initialId={editor.id} selectionVersion={editor.version} onChanged={() => void load({ cachedOnly: true })} onClose={() => { setEditor(null); editorTrigger.current?.focus() }} /></div>}
    <span role="status" className="sr-only">{loading ? '正在加载资产分布' : '资产分布已更新'}</span>
    {!data && loading && <div className="card allocation-loading" aria-label="正在加载资产分布"><span className="skeleton" /><span className="skeleton" /><span className="skeleton" /></div>}
    {data && <>
      <section className="allocation-overview" aria-label="资产与负债汇总">
        <div className="allocation-equation">
          <div><span>正资产</span><strong className="tnum">{formatMoney(summary!.positiveAssets)}</strong></div><span className="allocation-operator">−</span>
          <div><span>负债</span><strong className="tnum">{formatMoney(summary!.liabilities)}</strong></div><span className="allocation-operator">=</span>
          <div className="allocation-net"><span>{summary!.complete ? '净资产' : '已估值净额'}</span><strong className="tnum">{formatMoney(summary!.netAssets)}</strong></div>
        </div>
        <div className="allocation-concentration"><span>最大持仓 <strong>{summary!.largestHolding?.symbol ?? '—'} <span className="tnum">{formatPct(summary!.largestHolding?.weight)}</span></strong></span><span>前五大持仓 <strong className="tnum">{formatPct(summary!.topFiveWeight)}</strong></span><span className="allocation-subtext">现金仓位不参与集中度排名</span></div>
      </section>
      <section className="allocation-pnl" aria-label="盈亏汇总">
        <dl>
          {([
            ['总盈亏', summary!.totalPnl],
            ['股票盈亏', summary!.stockPnl],
            ['加密货币盈亏', summary!.cryptoPnl],
          ] as const).map(([label, value]) => <div key={label}>
            <dt>{label}</dt><dd className={`tnum ${pnlClass(value)} dir`}>{formatMoney(value, { sign: true })}</dd>
          </div>)}
        </dl>
        <p>总盈亏 = 股票盈亏（含期权的浮动盈亏、已实现盈亏及分红）+ 加密货币净收益（当前资产 − 净投入）。</p>
        {summary!.totalPnl === null && <p>暂无法计算总盈亏：请到{summary!.stockPnl === null && <Link to="/dashboard">股票总览</Link>}{summary!.stockPnl === null && summary!.cryptoPnl === null && '、'}{summary!.cryptoPnl === null && <Link to="/crypto">加密货币</Link>}检查行情与收益所需记录。</p>}
      </section>
      {data.issues.length > 0 && <section className="allocation-issues" aria-label="数据状态">
        <h2>{summary!.complete ? '数据范围' : '部分资产或负债尚未计入'}</h2>
        <ul>{data.issues.map((issue, index) => <li key={`${issue.code}-${index}`}>{issue.message} <Link to={issue.href}>查看</Link></li>)}</ul>
        {!summary!.complete && <p>缺失负债也可能使净值偏高。当前金额与占比只覆盖已估值部分。</p>}
      </section>}
      {!data.assets.length ? <div className="card"><EmptyState>还没有可统计的资产。先去<Link to="/transactions">交易流水</Link>录入持仓，或在<Link to="/crypto">加密货币</Link>记录快照；券商余额可在<Link to="/funds">资金</Link>补齐。</EmptyState></div> : <>
        <AssetTypes data={data} basis={basis} />
        <section className="card allocation-themes" aria-labelledby="allocation-themes-title">
          <div className="allocation-section-head"><h2 id="allocation-themes-title">投资主题</h2><span>{basis}</span></div>
          <p className="allocation-theme-intro">把有共同驱动因素的资产放在一起，直接查看各主题的组成。{overlaps ? '部分资产属于多个主题，主题占比不可相加。' : '每项资产当前只计入一个主题。'}</p>
          {data.distributions.theme.map((group) => <ThemeGroup key={group.id} group={group} assets={data.assets} basis={basis} onEdit={openEditor} />)}
        </section>
      </>}
      <div className="allocation-freshness"><span>股票行情 {formatTime(data.sources.stocksUpdatedAt)}</span><span>加密行情 {formatTime(data.sources.cryptoUpdatedAt)}</span><span>加密持仓快照 {data.sources.cryptoSnapshotDate ?? '未录入'}</span><span>金额均为 USD · 负债不抵减占比的分母</span></div>
      {data.assets.some((a) => a.kind.includes('OPTION')) && <p className="allocation-option-note">期权按当前市值或回补负债统计，不代表最大可能损失或标的价格敏感度。<Link to="/dashboard">查看期权覆盖状态</Link></p>}
    </>}
  </main>
}
