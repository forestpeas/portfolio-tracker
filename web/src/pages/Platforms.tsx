import { useId, useState } from 'react'
import { api } from '../api/client'
import { useConfirm } from '../components/ConfirmDialog'
import { EmptyState } from '../components/EmptyState'
import { ErrorAlert } from '../components/ErrorAlert'
import { Modal } from '../components/Modal'
import { IconPencil, IconPlus, IconTrash } from '../components/icons'
import { errorMessage, useAsyncData } from '../hooks/useAsyncData'
import type { AccountType, Platform, PortfolioResponse } from '../types'
import { dividendClass, formatMoney, pnlClass } from '../utils/format'

/**
 * 两种账户类型的文案。
 *
 * 说的是「负现金怎么解释」，不是「允不允许负现金」——后者听起来像一道校验开关，
 * 用户会以为关掉只是少一条报错，实际上它改的是这个账户的记账口径：
 * 同样一笔负余额，现金账户当成漏录的入金（不可信，不计入总资产），
 * 融资账户当成向券商借的钱（真实负债，计入净资产）。
 */
const ACCOUNT_TYPE_META: Record<
  AccountType,
  { label: string; desc: string; tagClass: string; title: string }
> = {
  CASH: {
    label: '现金账户',
    desc: '现金支出不能超过已有现金。出现负余额说明入金或期初余额没录全，会提示你补录，那段余额不计入总资产。',
    tagClass: 'tag--account-cash',
    title: '负现金按漏录处理，不计入总资产',
  },
  MARGIN: {
    label: '融资账户',
    desc: '允许使用券商融资形成负现金。负数会作为融资负债计入净资产，不再提示补录。',
    tagClass: 'tag--account-margin',
    title: '负现金作为融资负债计入净资产',
  },
}

const ACCOUNT_TYPES: AccountType[] = ['CASH', 'MARGIN']

interface EditState {
  id: number | null
  name: string
  note: string
  accountType: AccountType
  /** 打开弹窗时的口径，用来判断这次改动会不会触发历史重算 */
  savedAccountType: AccountType
}

const EMPTY: EditState = { id: null, name: '', note: '', accountType: 'CASH', savedAccountType: 'CASH' }

export function Platforms() {
  const { data, loading, error, reload, setError } = useAsyncData(async () => {
    const [platforms, portfolio] = await Promise.all([api.listPlatforms(), api.getPortfolio()])
    return { platforms, portfolio }
  })
  const [edit, setEdit] = useState<EditState | null>(null)
  const [saving, setSaving] = useState(false)
  const { confirm, dialog } = useConfirm()
  const uid = useId()
  const fid = (name: string) => `${uid}-${name}`

  const save = async () => {
    if (!edit) return
    setSaving(true)
    try {
      const payload = {
        name: edit.name,
        note: edit.note || null,
        accountType: edit.accountType,
      }
      if (edit.id === null) {
        await api.createPlatform(payload)
      } else {
        await api.updatePlatform(edit.id, payload)
      }
      setEdit(null)
      reload()
    } catch (e) {
      setError(errorMessage(e))
    } finally {
      setSaving(false)
    }
  }

  const remove = (p: Platform) => {
    confirm({
      title: '删除平台',
      danger: true,
      confirmLabel: '删除',
      message: (
        <>
          确定删除平台 <strong>{p.name}</strong>？
          <br />
          如果这个平台下还有交易流水，删除会被拒绝。
        </>
      ),
      onConfirm: async () => {
        try {
          await api.deletePlatform(p.id)
          reload()
        } catch (e) {
          setError(errorMessage(e))
        }
      },
    })
  }

  const statsFor = (id: number): PortfolioResponse['platforms'][number] | undefined =>
    data?.portfolio.platforms.find((x) => x.platformId === id)

  return (
    <main className="page" id="main">
      <div className="page__header">
        <h1 className="page__title">平台管理</h1>
        <span className="page__subtitle">你的持仓分散在哪些券商</span>
        <div className="topbar__spacer" />
        <button className="btn btn--primary" onClick={() => setEdit({ ...EMPTY })}>
          <IconPlus size={14} />
          新增平台
        </button>
      </div>

      <ErrorAlert message={error} onDismiss={() => setError(null)} />

      <div className="table-wrap">
        <div className="table-scroll">
          <table>
            <thead>
              <tr>
                <th>平台</th>
                <th>账户类型</th>
                <th>持仓标的数</th>
                <th>持仓市值</th>
                <th>持仓成本</th>
                <th>浮动盈亏</th>
                <th>已实现盈亏</th>
                <th>累计分红</th>
                <th />
              </tr>
            </thead>
            <tbody>
              {data?.platforms.map((p) => {
                const s = statsFor(p.id)
                const account = ACCOUNT_TYPE_META[p.accountType]
                return (
                  <tr key={p.id}>
                    <td>
                      <div className="symbol-cell__text">
                        <span className="symbol-cell__ticker">{p.name}</span>
                        {p.note && <span className="symbol-cell__name">{p.note}</span>}
                      </div>
                    </td>
                    <td>
                      <span className={`tag ${account.tagClass}`} title={account.title}>
                        {account.label}
                      </span>
                    </td>
                    <td className="tnum">{s?.holdingCount ?? 0}</td>
                    <td className="tnum">{formatMoney(s?.marketValue ?? 0)}</td>
                    <td className="tnum">{formatMoney(s?.costBasis ?? 0)}</td>
                    <td className={`tnum ${pnlClass(s?.unrealizedPnl)}`}>
                      {formatMoney(s?.unrealizedPnl ?? 0, { sign: true })}
                    </td>
                    <td className={`tnum ${pnlClass(s?.realizedPnl)}`}>
                      {formatMoney(s?.realizedPnl ?? 0, { sign: true })}
                    </td>
                    <td className={`tnum ${dividendClass(s?.dividendIncome)}`}>
                      {formatMoney(s?.dividendIncome ?? 0, { sign: true })}
                    </td>
                    <td>
                      <div className="row-actions">
                        <button
                          className="btn btn--ghost btn--icon"
                          onClick={() =>
                            setEdit({
                              id: p.id,
                              name: p.name,
                              note: p.note ?? '',
                              accountType: p.accountType,
                              savedAccountType: p.accountType,
                            })
                          }
                          title="编辑"
                          aria-label={`编辑平台 ${p.name}`}
                        >
                          <IconPencil size={14} />
                        </button>
                        <button
                          className="btn btn--danger btn--icon"
                          onClick={() => remove(p)}
                          title="删除"
                          aria-label={`删除平台 ${p.name}`}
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
        {!loading && data?.platforms.length === 0 && (
          <EmptyState>还没有平台。先添加你使用的券商，再去录入交易流水。</EmptyState>
        )}
        {loading && <EmptyState icon={false}>加载中…</EmptyState>}
      </div>

      {edit && (
        <Modal
          title={edit.id === null ? '新增平台' : '编辑平台'}
          onClose={() => setEdit(null)}
          footer={
            <>
              <button className="btn" onClick={() => setEdit(null)}>
                取消
              </button>
              <button
                className="btn btn--primary"
                onClick={save}
                disabled={saving || !edit.name.trim()}
              >
                {saving ? '保存中…' : '保存'}
              </button>
            </>
          }
        >
          <div className="form-grid">
            <div className="field form-grid--full">
              <label className="field__label" htmlFor={fid('name')}>
                平台名称
              </label>
              <input
                id={fid('name')}
                autoFocus
                value={edit.name}
                placeholder="如 富途、老虎、盈透"
                onChange={(e) => setEdit({ ...edit, name: e.target.value })}
                onKeyDown={(e) => e.key === 'Enter' && edit.name.trim() && save()}
              />
            </div>
            <fieldset className="choice-field form-grid--full">
              <legend className="field__label choice-field__legend">账户类型</legend>
              <div className="choice-group">
                {ACCOUNT_TYPES.map((type) => {
                  const meta = ACCOUNT_TYPE_META[type]
                  const on = edit.accountType === type
                  return (
                    <label key={type} className={`choice${on ? ' choice--on' : ''}`}>
                      <input
                        className="choice__radio"
                        type="radio"
                        name={fid('account')}
                        value={type}
                        checked={on}
                        onChange={() => setEdit({ ...edit, accountType: type })}
                      />
                      <span className="choice__title">{meta.label}</span>
                      <span className="choice__desc">{meta.desc}</span>
                    </label>
                  )
                })}
              </div>
              {/* 换口径会让这个平台名下每一天的净值重算——负现金在两种口径下
                * 一个不计入总资产、一个算负债。收益曲线会跟着变，得先说一声。 */}
              <span
                className={`field__hint${
                  edit.accountType !== edit.savedAccountType ? ' field__hint--warn' : ''
                }`}
              >
                {edit.id === null
                  ? '决定这个账户出现负现金时怎么记账，之后随时可以改'
                  : edit.accountType !== edit.savedAccountType
                    ? '保存后会重算这个平台的历史净值与收益曲线'
                    : '随时可以改，改完会重算这个平台的历史净值'}
              </span>
            </fieldset>
            <div className="field form-grid--full">
              <label className="field__label" htmlFor={fid('note')}>
                备注（可选）
              </label>
              <input
                id={fid('note')}
                value={edit.note}
                placeholder="账号说明、用途等"
                onChange={(e) => setEdit({ ...edit, note: e.target.value })}
              />
            </div>
          </div>
        </Modal>
      )}

      {dialog}
    </main>
  )
}
