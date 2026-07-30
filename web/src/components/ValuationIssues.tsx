/**
 * 估值问题清单：哪只标的、哪几天、为什么算不出市值、该做什么。
 *
 * 这块取代的是一句笼统的「缺现金来源或缺行情，请补入金或手动填价」。那句话把六种
 * 成因压成一句，代价是每一种都说错：现金账本齐全的用户被指去补入金；等系统自动重试的
 * 用户被催着手工操作；拆股覆盖没验证的标的被引去补价格——补完价格问题还在，
 * 而净值反而错得更隐蔽（缺的是拆股验证，不是价格）。
 *
 * 所以这里逐条摆开，每条都带上后端给的 detail 和 action。
 */
import { useState } from 'react'
import { ManualHistoryDialog } from './ManualHistoryDialog'
import { IconAlertTriangle, IconRefresh } from './icons'
import type { SnapshotSeries, SnapshotValuationIssue } from '../types'
import {
  ASSET_CLASS_LABEL,
  VALUATION_REASON,
  acceptsManualHistory,
  formatDateRange,
  isAutoRetrying,
  issueSymbol,
} from '../utils/valuation'

interface Props {
  data: SnapshotSeries
  /** 现有的快照重建流程 */
  onRebuild: () => void | Promise<void>
  rebuilding: boolean
  /** 补录或删除手工价之后重取快照 */
  onChanged: () => void
}

function IssueRow({
  issue,
  onFix,
}: {
  issue: SnapshotValuationIssue
  onFix: (issue: SnapshotValuationIssue) => void
}) {
  const meta = VALUATION_REASON[issue.reason]
  const retrying = isAutoRetrying(issue)
  return (
    <li className="issue">
      <div className="issue__head">
        <span className="issue__symbol">{issueSymbol(issue)}</span>
        <span className="tag tag--asset">{ASSET_CLASS_LABEL[issue.assetClass]}</span>
        {/* 状态不只靠颜色：橙底之外还有一句文字，色觉障碍和灰度打印下同样成立。
          * 自动重试的写「自动重试中」而不是原因标签——用户此刻要判断的是
          * 「我要不要动手」，不是「它为什么失败」。 */}
        <span className={`tag ${retrying ? 'tag--retrying' : 'tag--blocked'}`}>
          {retrying ? '自动重试中' : meta.label}
        </span>
      </div>

      <p className="issue__range">
        受影响日期 <span className="tnum">{formatDateRange(issue.from, issue.to)}</span>
      </p>

      <p className="issue__explain">{meta.explain}</p>

      {/* detail 是后端对这一次的交代（含供应商报错），跟上面那句通用解释分开摆：
        * 混成一段时，用户分不清哪句讲「这类问题」、哪句讲「我这一次」。 */}
      <p className="issue__detail">{issue.detail}</p>

      <p className={`issue__action${retrying ? ' issue__action--auto' : ''}`}>
        <strong className="issue__action-lead">
          {retrying ? '系统会自动重试，无需手工操作。' : '建议操作：'}
        </strong>
        {issue.action}
      </p>

      {/* 期权历史缺价没有别的出路，给一个明确入口。能自动重试的不给，
        * 免得用户手抄一个下一分钟就被覆盖掉的数字。 */}
      {acceptsManualHistory(issue) && (
        <button className="btn btn--sm issue__fix" onClick={() => onFix(issue)}>
          补录 {issueSymbol(issue)} 的历史收盘价
        </button>
      )}
    </li>
  )
}

export function ValuationIssues({ data, onRebuild, rebuilding, onChanged }: Props) {
  const [fixing, setFixing] = useState<SnapshotValuationIssue | null>(null)
  const issues = data.valuationIssues
  // 老快照建于诊断表之前，只留了一个「这天缺价」的标记，说不出是哪只标的。
  // 后端正在逐日补算，这期间既不能说「没有问题」，也不能沿用那句「补入金或手动填价」——
  // 那个归因在现金账本齐全时是错的，何况此刻根本没人知道缺的是什么。
  const pendingFrom = data.coverage.valuationIssuesPendingFrom
  const retryFrom = data.coverage.marketDataRetryFrom

  if (issues.length === 0 && pendingFrom === null) return null

  return (
    <section className="card" aria-label="估值问题">
      <h2 className="card__title">估值问题</h2>

      {issues.length > 0 && (
        <>
          <p className="card__note card__note--lead">
            下面这些标的在对应日期估不出市值，那几天的净值不完整，不参与曲线与收益计算。
            系统不会拿邻近价格补点、也不会把缺的部分当成 0——那样得到的是一条看着完整、
            实则编造的曲线。
          </p>
          <ul className="issue-list">
            {issues.map((issue) => (
              <IssueRow
                key={`${issue.symbol} ${issue.reason} ${issue.from}`}
                issue={issue}
                onFix={setFixing}
              />
            ))}
          </ul>
        </>
      )}

      {pendingFrom !== null && (
        <div className="alert alert--warn" role="status">
          <IconAlertTriangle size={15} className="alert__icon" />
          <div className="alert__text">
            <span className="tnum">{pendingFrom}</span>{' '}
            起还有缺价的旧快照没有逐标的诊断，正在生成详细诊断，稍后这里会列出具体标的与原因。
            在那之前别按「缺入金记录」理解这段区间——现金流水齐不齐全跟它无关。
          </div>
        </div>
      )}

      {retryFrom !== null && (
        <p className="card__note">
          <span className="tnum">{retryFrom}</span>{' '}
          起有行情抓取失败已排队重试，成功后受影响的快照会自动重算，不用一直守在这页。
        </p>
      )}

      <div className="issue-list__foot">
        <button className="btn btn--sm" onClick={onRebuild} disabled={rebuilding}>
          <IconRefresh size={13} className={rebuilding ? 'spin' : undefined} />
          {rebuilding ? '重算中…' : '重算快照'}
        </button>
        <span className="issue-list__foot-note">补完数据后重算，曲线才会用上新值</span>
      </div>

      {fixing && (
        <ManualHistoryDialog
          issue={fixing}
          rebuilding={rebuilding}
          onRebuild={onRebuild}
          onClose={(changed) => {
            setFixing(null)
            if (changed) onChanged()
          }}
        />
      )}
    </section>
  )
}
