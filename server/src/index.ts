import './config/env.js'
import express, { type NextFunction, type Request, type Response } from 'express'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { dbPath, migrate } from './db/index.js'
import { cashFlowsRouter } from './routes/cash-flows.js'
import { cryptoRouter } from './routes/crypto.js'
import { platformsRouter } from './routes/platforms.js'
import { portfolioRouter } from './routes/portfolio.js'
import { quotesRouter, symbolsRouter } from './routes/quotes.js'
import { transactionsRouter } from './routes/transactions.js'
import { snapshotsRouter } from './routes/snapshots.js'
import { queueTodaySnapshot } from './services/snapshots.js'
import { HttpError } from './util/http-error.js'
import { allocationRouter, classificationsRouter, themesRouter } from './routes/allocation.js'

const here = path.dirname(fileURLToPath(import.meta.url))
const PORT = Number(process.env.PORT ?? 5174)

migrate()

const app = express()
app.use(express.json({ limit: '2mb' }))

app.get('/api/health', (_req, res) => {
  res.json({ ok: true, dbPath })
})

app.use('/api/platforms', platformsRouter)
app.use('/api/transactions', transactionsRouter)
app.use('/api/cash-flows', cashFlowsRouter)
app.use('/api/portfolio', portfolioRouter)
app.use('/api/quotes', quotesRouter)
app.use('/api/symbols', symbolsRouter)
app.use('/api/snapshots', snapshotsRouter)
app.use('/api/crypto', cryptoRouter)
app.use('/api/allocation', allocationRouter)
app.use('/api/asset-classifications', classificationsRouter)
app.use('/api/asset-themes', themesRouter)

app.use('/api', (_req, res) => {
  res.status(404).json({ error: '接口不存在' })
})

// 生产模式下由后端一并托管前端构建产物，单进程即可使用
const webDist = path.resolve(here, '..', '..', 'web', 'dist')
if (fs.existsSync(webDist)) {
  app.use(express.static(webDist))
  app.get('*', (_req, res) => {
    res.sendFile(path.join(webDist, 'index.html'))
  })
}

// eslint-disable-next-line @typescript-eslint/no-unused-vars
app.use((err: unknown, _req: Request, res: Response, _next: NextFunction) => {
  if (err instanceof HttpError) {
    res.status(err.status).json({ error: err.message, details: err.details })
    return
  }
  console.error('[server] 未处理的错误:', err)
  const message = err instanceof Error ? err.message : '服务器内部错误'
  res.status(500).json({ error: message })
})

app.listen(PORT, () => {
  console.log(`[server] 已启动 http://localhost:${PORT}`)
  console.log(`[server] 数据文件 ${dbPath}`)
  queueTodaySnapshot()
})
