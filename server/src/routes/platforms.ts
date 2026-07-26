import { Router } from 'express'
import {
  createPlatform,
  deletePlatform,
  listPlatforms,
  updatePlatform,
} from '../repo/platforms.js'
import { optionalNumber, optionalString, requireId, requireString } from '../util/validate.js'

export const platformsRouter = Router()

platformsRouter.get('/', (_req, res) => {
  res.json({ items: listPlatforms() })
})

platformsRouter.post('/', (req, res) => {
  const platform = createPlatform({
    name: requireString(req.body?.name, '平台名称', 60),
    note: optionalString(req.body?.note, '备注'),
  })
  res.status(201).json(platform)
})

platformsRouter.patch('/:id', (req, res) => {
  const id = requireId(req.params.id, '平台 ID')
  const platform = updatePlatform(id, {
    name: req.body?.name === undefined ? undefined : requireString(req.body.name, '平台名称', 60),
    note: req.body?.note === undefined ? undefined : optionalString(req.body.note, '备注'),
    sortOrder: optionalNumber(req.body?.sortOrder, '排序', { min: 0 }),
  })
  res.json(platform)
})

platformsRouter.delete('/:id', (req, res) => {
  deletePlatform(requireId(req.params.id, '平台 ID'))
  res.status(204).end()
})
