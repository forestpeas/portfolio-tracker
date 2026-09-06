import { useEffect, useRef, useState } from 'react'
import { api } from '../api/client'
import type { AssetClassification, AssetTheme, ClassificationPatch, ClassificationResponse } from '../allocation-types'
import { useAsyncData, errorMessage } from '../hooks/useAsyncData'
import { ErrorAlert } from './ErrorAlert'
import { useConfirm } from './ConfirmDialog'
import '../asset-theme-editor.css'

type StablecoinChoice = 'AUTO' | 'YES' | 'NO'
interface AssetDraft { themeIds: number[]; stablecoin: StablecoinChoice }

function draftFrom(asset: AssetClassification): AssetDraft {
  return {
    themeIds: asset.themes.map((theme) => theme.id),
    stablecoin: asset.stablecoinMode === 'AUTO' ? 'AUTO' : asset.stablecoin ? 'YES' : 'NO',
  }
}

function sameThemes(a: number[], b: number[]) {
  return a.length === b.length && a.every((id) => b.includes(id))
}

function isDirty(asset: AssetClassification, draft?: AssetDraft) {
  if (!draft) return false
  const original = draftFrom(asset)
  return !sameThemes(original.themeIds, draft.themeIds) || original.stablecoin !== draft.stablecoin
}

export function AssetClassificationEditor({ initialId, selectionVersion, onClose, onChanged }: {
  initialId: string | null; selectionVersion?: number; onClose: () => void; onChanged: () => void
}) {
  const { data: loaded, loading, error, setError, reload } = useAsyncData(api.getAssetClassifications, [])
  const [data, setData] = useState<ClassificationResponse | null>(null)
  const [selectedId, setSelectedId] = useState(initialId)
  const [drafts, setDrafts] = useState<Record<string, AssetDraft>>({})
  const [query, setQuery] = useState('')
  const [saving, setSaving] = useState(false)
  const [saved, setSaved] = useState('')
  const [themeName, setThemeName] = useState('')
  const [renaming, setRenaming] = useState<AssetTheme | null>(null)
  const [renameValue, setRenameValue] = useState('')
  const [themeBusy, setThemeBusy] = useState(false)
  const assetList = useRef<HTMLUListElement>(null)
  const { confirm, dialog } = useConfirm()

  useEffect(() => { if (loaded) setData(loaded) }, [loaded])
  useEffect(() => { if (initialId) setSelectedId(initialId) }, [initialId, selectionVersion])

  const items = data?.items ?? []
  const selected = items.find((item) => item.assetId === selectedId) ?? items[0]
  const draft = selected ? drafts[selected.assetId] ?? draftFrom(selected) : null
  const themeDirty = !!selected && !!draft && !sameThemes(draft.themeIds, selected.themes.map((theme) => theme.id))
  const dirty = !!selected && isDirty(selected, draft ?? undefined)
  const pendingCount = items.filter((item) => isDirty(item, drafts[item.assetId])).length
  const otherPendingCount = pendingCount - (dirty ? 1 : 0)
  const busy = saving || themeBusy
  const visible = items.filter((item) => `${item.symbol} ${item.name ?? ''}`.toLowerCase().includes(query.trim().toLowerCase()))
  const customThemes = data?.themes.filter((theme) => !theme.builtin) ?? []
  const usedThemeIds = new Set(items.flatMap((item) => item.themes.map((theme) => theme.id)))
  const primaryThemes = data?.themes.filter((theme) => !theme.builtin || usedThemeIds.has(theme.id)) ?? []
  const moreThemes = data?.themes.filter((theme) => theme.builtin && !usedThemeIds.has(theme.id)) ?? []

  useEffect(() => {
    const list = assetList.current
    const button = list?.querySelector<HTMLElement>('[aria-pressed="true"]')
    if (!list || !button) return
    const listBounds = list.getBoundingClientRect()
    const buttonBounds = button.getBoundingClientRect()
    if (buttonBounds.top < listBounds.top) list.scrollTop += buttonBounds.top - listBounds.top
    else if (buttonBounds.bottom > listBounds.bottom) list.scrollTop += buttonBounds.bottom - listBounds.bottom
  }, [selected?.assetId, query])

  function updateDraft(next: Partial<AssetDraft>) {
    if (!selected || !draft) return
    setDrafts((previous) => ({ ...previous, [selected.assetId]: { ...draft, ...next } }))
    setSaved('')
  }

  function themeChoice(theme: AssetTheme) {
    if (!draft) return null
    return <label key={theme.id}>
      <input type="checkbox" checked={draft.themeIds.includes(theme.id)} onChange={(e) => updateDraft({ themeIds: e.target.checked ? [...draft.themeIds, theme.id] : draft.themeIds.filter((id) => id !== theme.id) })} />
      <span>{theme.name}</span>
    </label>
  }

  function close() {
    const hasText = themeName.trim() || (renaming && renameValue.trim() !== renaming.name)
    if (!pendingCount && !hasText) { onClose(); return }
    confirm({
      title: '还有未保存的修改',
      message: pendingCount ? `还有 ${pendingCount} 个资产的调整未保存。关闭后，这些修改会丢失。` : '还有未保存的主题名称。关闭后，输入的名称会丢失。',
      confirmLabel: '放弃修改并关闭',
      onConfirm: onClose,
    })
  }

  async function save() {
    if (!selected || !draft || !dirty || busy) return
    const patch: ClassificationPatch = { assetIds: [selected.assetId] }
    if (themeDirty) patch.themes = { mode: 'REPLACE', ids: draft.themeIds }
    if (selected.kind === 'CRYPTO' && draft.stablecoin !== draftFrom(selected).stablecoin) {
      patch.stablecoin = draft.stablecoin === 'AUTO' ? { mode: 'AUTO' } : { mode: 'MANUAL', value: draft.stablecoin === 'YES' }
    }
    setSaving(true); setError(null); setSaved('')
    try {
      setData(await api.patchAssetClassifications(patch))
      setDrafts((previous) => { const next = { ...previous }; delete next[selected.assetId]; return next })
      setSaved(`已保存 ${selected.symbol} 的调整。`)
      onChanged()
    } catch (e) { setError(errorMessage(e)) } finally { setSaving(false) }
  }

  async function restoreAutomatic() {
    if (!selected || !draft || busy) return
    setSaving(true); setError(null); setSaved('')
    try {
      const result = await api.patchAssetClassifications({ assetIds: [selected.assetId], themes: { mode: 'AUTO' } })
      setData(result)
      const restored = result.items.find((item) => item.assetId === selected.assetId)
      if (restored) setDrafts((previous) => ({ ...previous, [selected.assetId]: { ...draft, themeIds: restored.themes.map((theme) => theme.id) } }))
      setSaved(`已恢复 ${selected.symbol} 的自动主题。`)
      onChanged()
    } catch (e) { setError(errorMessage(e)) } finally { setSaving(false) }
  }

  async function createTheme() {
    if (!themeName.trim() || busy) return
    setThemeBusy(true); setError(null); setSaved('')
    try {
      const theme = await api.createAssetTheme(themeName.trim())
      setData((previous) => previous ? { ...previous, themes: [...previous.themes, theme] } : previous)
      if (selected && draft) setDrafts((previous) => ({ ...previous, [selected.assetId]: { ...draft, themeIds: [...draft.themeIds, theme.id] } }))
      setThemeName('')
      setSaved(selected ? `已新建并勾选“${theme.name}”，保存后应用到 ${selected.symbol}。` : `已新建“${theme.name}”。`)
      onChanged()
    } catch (e) { setError(errorMessage(e)) } finally { setThemeBusy(false) }
  }

  async function renameTheme() {
    if (!renaming || !renameValue.trim() || busy) return
    setThemeBusy(true); setError(null)
    try {
      const theme = await api.renameAssetTheme(renaming.id, renameValue.trim())
      setData((previous) => previous ? {
        ...previous,
        themes: previous.themes.map((item) => item.id === theme.id ? theme : item),
        items: previous.items.map((item) => ({ ...item, themes: item.themes.map((current) => current.id === theme.id ? theme : current) })),
      } : previous)
      setRenaming(null); setRenameValue(''); setSaved(`主题已改名为“${theme.name}”。`)
      onChanged()
    } catch (e) { setError(errorMessage(e)) } finally { setThemeBusy(false) }
  }

  function deleteTheme(theme: AssetTheme) {
    confirm({
      title: '删除主题', danger: true, confirmLabel: '删除主题',
      message: `删除“${theme.name}”会解除所有资产与它的关联，资产记录不变。`,
      onConfirm: async () => {
        setThemeBusy(true); setError(null)
        try {
          await api.deleteAssetTheme(theme.id)
          setData((previous) => previous ? {
            ...previous,
            themes: previous.themes.filter((item) => item.id !== theme.id),
            items: previous.items.map((item) => ({ ...item, themes: item.themes.filter((current) => current.id !== theme.id) })),
          } : previous)
          setDrafts((previous) => Object.fromEntries(Object.entries(previous).map(([id, current]) => [id, { ...current, themeIds: current.themeIds.filter((themeId) => themeId !== theme.id) }])))
          if (renaming?.id === theme.id) { setRenaming(null); setRenameValue('') }
          setSaved(`已删除“${theme.name}”。`)
          onChanged()
        } catch (e) { setError(errorMessage(e)) } finally { setThemeBusy(false) }
      },
    })
  }

  return (
    <section className="card asset-theme-editor" aria-label="调整资产主题">
      <div className="asset-theme-editor__header">
        <div>
          <h2 className="card__title">调整资产主题</h2>
          <p className="card__note">将相关的股票、期权和加密资产归入同一主题。一个资产可以属于多个主题。</p>
        </div>
        <button className="btn" onClick={close} disabled={busy}>完成</button>
      </div>
      <ErrorAlert message={error} onDismiss={() => setError(null)} />
      <p className="asset-theme-editor__status" role="status">{saved || (loading ? '正在读取资产主题…' : '')}</p>
      {!data && error && <button className="btn" onClick={reload} disabled={loading}>重试读取主题</button>}
      {data && !items.length && <p className="card__note">还没有可以调整的资产。录入股票交易或加密持仓后，可在这里设置主题。</p>}
      {data && !!items.length && <div className="asset-theme-editor__layout">
        <div className="asset-theme-editor__assets">
          <label className="asset-theme-editor__input">查找资产
            <input type="search" value={query} onChange={(e) => setQuery(e.target.value)} placeholder="代码或名称" />
          </label>
          <ul ref={assetList} className="asset-theme-editor__asset-list" aria-label="选择要调整的资产">
            {visible.map((item) => <li key={item.assetId}>
              <button type="button" className="asset-theme-editor__asset" aria-pressed={selected?.assetId === item.assetId} disabled={busy}
                aria-label={`选择 ${item.symbol} ${item.kind === 'STOCK' ? '股票' : '加密资产'}`}
                onClick={() => { setSelectedId(item.assetId); setSaved('') }}>
                <span className="asset-theme-editor__asset-head"><strong>{item.symbol}</strong><span>{isDirty(item, drafts[item.assetId]) ? '未保存' : item.kind === 'STOCK' ? '股票 / 期权' : '加密资产'}</span></span>
                {item.name && <span className="asset-theme-editor__asset-name">{item.name}</span>}
                <span className="asset-theme-editor__asset-themes">{item.themes.map((theme) => theme.name).join('、') || '未分类'}</span>
              </button>
            </li>)}
          </ul>
          {!visible.length && <p className="card__note">没有匹配的资产，换个代码或名称试试。</p>}
        </div>
        {selected && draft && <div className="asset-theme-editor__selection">
          <div className="asset-theme-editor__selection-head">
            <h3>{selected.symbol} 的主题</h3>
            <span>{selected.themesMode === 'AUTO' ? '自动归类' : '自定义'}</span>
          </div>
          {selected.kind === 'STOCK' && <p className="card__note">股票与对应期权共用这里的主题。</p>}
          {!!primaryThemes.length && <fieldset className="asset-theme-editor__choices" disabled={busy}>
            <legend className="sr-only">选择 {selected.symbol} 的主题</legend>
            {primaryThemes.map(themeChoice)}
          </fieldset>}
          {!!moreThemes.length && <details className="asset-theme-editor__more">
            <summary>更多主题（{moreThemes.length}）</summary>
            <fieldset className="asset-theme-editor__choices" disabled={busy}>
              <legend className="sr-only">更多可选主题</legend>
              {moreThemes.map(themeChoice)}
            </fieldset>
          </details>}
          {!draft.themeIds.length && <p className="card__note">未勾选主题，保存后会显示为“未分类”。</p>}
          <form className="asset-theme-editor__create" onSubmit={(e) => { e.preventDefault(); void createTheme() }}>
            <label className="asset-theme-editor__input">新建主题
              <input value={themeName} onChange={(e) => setThemeName(e.target.value)} placeholder="例如：人工智能" maxLength={60} disabled={busy} />
            </label>
            <button className="btn" disabled={busy || !themeName.trim()}>{themeBusy && !renaming ? '处理中…' : '新建并勾选'}</button>
          </form>
          {selected.kind === 'CRYPTO' && <details className="asset-theme-editor__secondary" key={selected.assetId}>
            <summary>稳定币归类</summary>
            <label className="asset-theme-editor__input">资产类型
              <select value={draft.stablecoin} disabled={busy} onChange={(e) => updateDraft({ stablecoin: e.target.value as StablecoinChoice })}>
                <option value="AUTO">自动识别{selected.stablecoinMode === 'AUTO' ? `（${selected.stablecoin ? '稳定币' : '加密资产'}）` : ''}</option>
                <option value="YES">稳定币</option>
                <option value="NO">其他加密资产</option>
              </select>
            </label>
          </details>}
          <div className="asset-theme-editor__actions">
            <button type="button" className="btn btn--primary" onClick={() => void save()} disabled={busy || !dirty}>{saving ? '保存中…' : '保存主题'}</button>
            <button type="button" className="btn btn--ghost" onClick={() => void restoreAutomatic()} disabled={busy || (selected.themesMode === 'AUTO' && !themeDirty)}>恢复自动主题</button>
          </div>
          {otherPendingCount > 0 && <p className="card__note">另有 {otherPendingCount} 个资产尚未保存，切换回来可继续编辑。</p>}
        </div>}
      </div>}
      {data && <details className="asset-theme-editor__management">
        <summary>编辑主题名称</summary>
        {!customThemes.length && <p className="card__note">新建的主题可以在这里改名或删除。</p>}
        {!!customThemes.length && <ul className="asset-theme-editor__theme-list">{customThemes.map((theme) => <li key={theme.id}>
          <span>{theme.name}</span>
          <span className="asset-theme-editor__theme-actions">
            <button className="btn btn--sm" disabled={busy} onClick={() => { setRenaming(theme); setRenameValue(theme.name) }} aria-label={`修改 ${theme.name} 的名称`}>改名</button>
            <button className="btn btn--sm" disabled={busy} onClick={() => deleteTheme(theme)} aria-label={`删除 ${theme.name}`}>删除</button>
          </span>
        </li>)}</ul>}
        {renaming && <form className="asset-theme-editor__rename" onSubmit={(e) => { e.preventDefault(); void renameTheme() }}>
          <label className="asset-theme-editor__input">主题名称<input value={renameValue} onChange={(e) => setRenameValue(e.target.value)} maxLength={60} required disabled={busy} autoFocus /></label>
          <button className="btn" disabled={busy || !renameValue.trim() || renameValue.trim() === renaming.name}>{themeBusy ? '保存中…' : '保存名称'}</button>
          <button type="button" className="btn btn--ghost" disabled={busy} onClick={() => { setRenaming(null); setRenameValue('') }}>取消</button>
        </form>}
      </details>}
      {dialog}
    </section>
  )
}
