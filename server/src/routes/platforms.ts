import { Router } from 'express'
import {
  createPlatform,
  deletePlatform,
  listPlatforms,
  updatePlatform,
} from '../repo/platforms.js'
import {
  optionalNumber,
  optionalString,
  requireEnum,
  requireId,
  requireString,
} from '../util/validate.js'
import type { AccountType } from '../domain/types.js'

export const platformsRouter = Router()
const ACCOUNT_TYPES = ['CASH', 'MARGIN'] as const

platformsRouter.get('/', (_req, res) => {
  res.json({ items: listPlatforms() })
})

platformsRouter.post('/', (req, res) => {
  const platform = createPlatform({
    name: requireString(req.body?.name, '平台名称', 60),
    note: optionalString(req.body?.note, '备注'),
    accountType: req.body?.accountType === undefined
      ? undefined
      : requireEnum<AccountType>(req.body.accountType, '账户类型', ACCOUNT_TYPES),
  })
  res.status(201).json(platform)
})

platformsRouter.patch('/:id', (req, res) => {
  const id = requireId(req.params.id, '平台 ID')
  const platform = updatePlatform(id, {
    name: req.body?.name === undefined ? undefined : requireString(req.body.name, '平台名称', 60),
    note: req.body?.note === undefined ? undefined : optionalString(req.body.note, '备注'),
    accountType: req.body?.accountType === undefined
      ? undefined
      : requireEnum<AccountType>(req.body.accountType, '账户类型', ACCOUNT_TYPES),
    sortOrder: optionalNumber(req.body?.sortOrder, '排序', { min: 0 }),
  })
  res.json(platform)
})

platformsRouter.delete('/:id', (req, res) => {
  deletePlatform(requireId(req.params.id, '平台 ID'))
  res.status(204).end()
})
