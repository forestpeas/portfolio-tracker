import Database from 'better-sqlite3'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const here = path.dirname(fileURLToPath(import.meta.url))

/**
 * 数据文件默认落在仓库根的 data/portfolio.db，可用 PORTFOLIO_DB 覆盖。
 * 备份就是拷这一个文件。
 */
function resolveDbPath(): string {
  if (process.env.PORTFOLIO_DB) return path.resolve(process.env.PORTFOLIO_DB)
  // src/db -> src -> server -> 仓库根
  const repoRoot = path.resolve(here, '..', '..', '..')
  return path.join(repoRoot, 'data', 'portfolio.db')
}

export const dbPath = resolveDbPath()
fs.mkdirSync(path.dirname(dbPath), { recursive: true })

export const db = new Database(dbPath)
db.pragma('journal_mode = WAL')
db.pragma('foreign_keys = ON')

/**
 * 极简迁移：按文件名顺序执行 migrations/*.sql，已执行的记在 _migrations 表里。
 * 新增迁移只需往目录里放一个序号更大的 .sql 文件。
 */
export function migrate(): void {
  db.exec(`CREATE TABLE IF NOT EXISTS _migrations (
    name       TEXT PRIMARY KEY,
    applied_at TEXT NOT NULL
  )`)

  const dir = path.join(here, 'migrations')
  const files = fs.readdirSync(dir).filter((f) => f.endsWith('.sql')).sort()
  const applied = new Set(
    db.prepare('SELECT name FROM _migrations').all().map((r) => (r as { name: string }).name),
  )

  for (const file of files) {
    if (applied.has(file)) continue
    const sql = fs.readFileSync(path.join(dir, file), 'utf8')
    db.transaction(() => {
      db.exec(sql)
      db.prepare('INSERT INTO _migrations (name, applied_at) VALUES (?, ?)').run(
        file,
        new Date().toISOString(),
      )
    })()
    console.log(`[db] applied migration ${file}`)
  }
}

export function nowIso(): string {
  return new Date().toISOString()
}
