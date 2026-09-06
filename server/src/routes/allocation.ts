import { Router } from 'express'
import type { ClassificationPatch } from '../domain/allocation-types.js'
import { deleteTheme, listThemes, patchClassifications, readClassifications, saveTheme } from '../repo/asset-classifications.js'
import { getAllocation } from '../services/allocation.js'
import { asyncHandler } from '../util/async-handler.js'
import { badRequest } from '../util/http-error.js'
import { requireEnum, requireId, requireString } from '../util/validate.js'

function object(v: unknown): Record<string, unknown> {
  if (!v || typeof v !== 'object' || Array.isArray(v)) throw badRequest('请求体必须是对象')
  return v as Record<string, unknown>
}
export const allocationRouter = Router()
allocationRouter.get('/', asyncHandler(async (req, res) => {
  res.json(await getAllocation({ refresh: req.query.refresh === '1', cachedOnly: req.query.cached === '1' && req.query.refresh !== '1' }))
}))
export const classificationsRouter = Router()
classificationsRouter.get('/', (_req, res) => { res.json(readClassifications()) })
classificationsRouter.patch('/', (req, res) => {
  const b = object(req.body)
  if (!Array.isArray(b.assetIds) || !b.assetIds.length || b.assetIds.length > 500) throw badRequest('请选择 1 至 500 个资产')
  const patch: ClassificationPatch = { assetIds: [...new Set(b.assetIds.map((id) => requireString(id, '资产标识', 64)))] }
  if (b.industry !== undefined) {
    const v = object(b.industry)
    const mode = requireEnum(v.mode, '行业模式', ['AUTO', 'MANUAL'] as const)
    if (mode === 'MANUAL' && v.value === undefined) throw badRequest('手动行业必须传入行业名称或 null')
    patch.industry = { mode, value: v.value === null || mode === 'AUTO' ? null : requireString(v.value, '行业', 100) }
  }
  if (b.themes !== undefined) {
    const v = object(b.themes)
    const mode = requireEnum(v.mode, '主题模式', ['AUTO', 'REPLACE', 'ADD', 'REMOVE'] as const)
    if (mode !== 'AUTO' && (!Array.isArray(v.ids) || v.ids.length > 100)) throw badRequest('主题必须是最多 100 项的列表')
    patch.themes = { mode, ids: mode === 'AUTO' ? [] : [...new Set((v.ids as unknown[]).map((id) => requireId(id, '主题')))] }
  }
  if (b.stablecoin !== undefined) {
    const v = object(b.stablecoin)
    const mode = requireEnum(v.mode, '稳定币模式', ['AUTO', 'MANUAL'] as const)
    if (mode === 'MANUAL' && typeof v.value !== 'boolean') throw badRequest('稳定币归类必须为 true 或 false')
    patch.stablecoin = { mode, value: v.value === true }
  }
  if (!patch.industry && !patch.themes && !patch.stablecoin) throw badRequest('请选择要修改的分类字段')
  res.json(patchClassifications(patch))
})
export const themesRouter = Router()
themesRouter.get('/', (_req, res) => { res.json({ items: listThemes() }) })
themesRouter.post('/', (req, res) => { res.status(201).json(saveTheme(requireString(object(req.body).name, '主题名称', 60))) })
themesRouter.patch('/:id', (req, res) => { res.json(saveTheme(requireString(object(req.body).name, '主题名称', 60), requireId(req.params.id, '主题'))) })
themesRouter.delete('/:id', (req, res) => { deleteTheme(requireId(req.params.id, '主题')); res.status(204).end() })
