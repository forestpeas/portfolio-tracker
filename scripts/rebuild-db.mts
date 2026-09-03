/**
 * 把一个库重建成「迁移文件从零跑一遍」应有的样子，数据原样搬过去。
 *
 * 用途是修复**库结构漂移**：在带迁移的分支之间来回切换时，一个分支的迁移会在库里留下
 * 另一个分支的表结构，而 `_migrations` 里也留下了对方的文件名。迁移器只按文件名判断
 * 是否执行过，所以这两样都不会被自动纠正——库会长期停在一个任何迁移文件都产生不出来
 * 的状态，且没有任何东西会报错。
 *
 * 为什么不写一个 `016_repair.sql` 修补迁移：
 *
 * - 修不掉 `_migrations` 里的假记录。那几行才是问题的根源（它们让迁移器以为跑过了），
 *   而在迁移里 DELETE 迁移历史是自指的，下一个人完全看不懂。
 * - 它会在**所有**库上执行，包括结构本来就正确的。让每台机器把好好的表重建一遍，
 *   只为了修某一台机器的意外，风险和收益完全不成比例。
 * - 它把一次事故永久写进了项目的结构演进史。三年后读迁移目录的人会以为
 *   `instruments` 真的在这个时间点变过。
 *
 * 重建则是：拿干净的迁移文件生成一个新库，把数据搬过去，扔掉旧壳。结束后
 * `_migrations` 恰好等于迁移目录的内容，一行不多一行不少，什么痕迹都不留。
 *
 * 用法：
 *   npx tsx scripts/rebuild-db.mts [库路径]        # 预演，不写任何东西
 *   npx tsx scripts/rebuild-db.mts [库路径] --yes  # 真的重建（目前仅支持 Windows）
 *
 * 不传路径时用 PORTFOLIO_DB，再退回 data/portfolio.db。
 */
import Database from 'better-sqlite3'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

/**
 * 这几张表要最后写。
 *
 * transactions / cash_flows / manual_historical_prices 上挂着「流水一变就作废快照」的
 * 触发器，搬数据时每插一行都会触发一次，把已经搬好的 daily_snapshots 删掉。
 * 快照是拿历史行情逐日算出来的，重算要重新联网抓一遍，不能就这么弄丢。
 */
const DEFERRED = ['daily_snapshots', 'snapshot_state', 'benchmark_price_state']

type Col = { name: string }

function tablesOf(db: Database.Database): string[] {
  return db
    .prepare(
      `SELECT name FROM sqlite_master
       WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name <> '_migrations'
       ORDER BY name`,
    )
    .all()
    .map((r) => (r as { name: string }).name)
}

function columnsOf(db: Database.Database, table: string): string[] {
  return (db.prepare(`PRAGMA table_info("${table}")`).all() as Col[]).map((c) => c.name)
}

function count(db: Database.Database, table: string): number {
  return (db.prepare(`SELECT COUNT(*) n FROM "${table}"`).get() as { n: number }).n
}

/**
 * 确认没有别的进程连着这个库。
 *
 * 试的就是改名，因为最后真正要做的就是改名。Windows 上打开文件不带 FILE_SHARE_DELETE，
 * 只要还有进程连着，rename 和 unlink 一律 EBUSY；而换库发生在备份之后，是最不该失败的位置。
 *
 * 不用 `BEGIN EXCLUSIVE` 试探：WAL 模式下空闲连接不持有任何锁，排它锁拿得到只能说明
 * 此刻没人在读写，不说明没人连着。开着 npm run dev 也照样能拿到，等于没检查。
 */
function heldByAnotherProcess(dbPath: string): boolean {
  const probe = `${dbPath}.rename-probe`
  try {
    fs.renameSync(dbPath, probe)
  } catch {
    return true
  }
  try {
    fs.renameSync(probe, dbPath)
  } catch (e) {
    console.error(`探测时改名成功但没能改回来。库现在叫 ${probe}，请手动改回 ${dbPath}。`)
    throw e
  }
  return false
}

function requireExclusive(dbPath: string): void {
  if (!heldByAnotherProcess(dbPath)) return
  console.error(`\n库正被别的进程占着：${dbPath}`)
  console.error('先停掉 npm run dev（以及任何跑着 server 的终端）再重跑。')
  console.error('Windows 上查是谁：  netstat -ano | findstr :5174')
  process.exit(1)
}

const args = process.argv.slice(2)
const apply = args.includes('--yes')
const target = path.resolve(
  args.find((a) => !a.startsWith('--')) ??
    process.env.PORTFOLIO_DB ??
    path.join(repoRoot, 'data', 'portfolio.db'),
)

/*
 * 打开的文件在 Windows 上不能被改名，因此下面的改名探测可以确认没有别的进程仍持有
 * 数据库连接。POSIX 允许改名已打开的文件；在那里继续执行会让旧连接写进已经脱离原路径
 * 的文件，而新连接写进重建后的文件，造成两个互相分叉的数据库。没有可靠的连接检测前，
 * 非 Windows 平台只提供预演，绝不替换目标库。
 */
if (apply && process.platform !== 'win32') {
  console.error(`此平台不支持安全地替换正在使用的 SQLite 数据库：${process.platform}`)
  console.error('请不要使用 --yes；可以不带 --yes 运行预演。')
  process.exit(1)
}

if (!fs.existsSync(target)) {
  console.error(`找不到库：${target}`)
  process.exit(1)
}

const stamp = new Date().toISOString().slice(0, 10).replace(/-/g, '')
const backupPath = target.replace(/\.db$/, '') + `-before-rebuild-${stamp}.db`
const freshPath = target.replace(/\.db$/, '') + '.rebuild-tmp.db'

console.log(`目标库：${target}`)
if (!apply) console.log('（预演模式，不会改动目标库。加 --yes 真的执行）\n')

// 先探一次，别让人等完整个搬运和校验才发现 dev server 还开着
if (apply) requireExclusive(target)

for (const p of [freshPath, `${freshPath}-wal`, `${freshPath}-shm`]) fs.rmSync(p, { force: true })

// 用迁移文件生成一个干净库。migrate() 读 PORTFOLIO_DB，所以只能起子进程。
const { execFileSync } = await import('node:child_process')
execFileSync(
  process.execPath,
  ['--import', 'tsx', '-e', "import { migrate } from './server/src/db/index.ts'; migrate()"],
  { cwd: repoRoot, env: { ...process.env, PORTFOLIO_DB: freshPath }, stdio: 'pipe' },
)

const old = new Database(target, { readonly: true })
const fresh = new Database(freshPath)

const oldTables = new Set(tablesOf(old))
const freshTables = tablesOf(fresh)

const dropped = [...oldTables].filter((t) => !freshTables.includes(t))
const added = freshTables.filter((t) => !oldTables.has(t))

// 迁移历史的差异才是这个脚本存在的理由，先把它摆出来
const oldMig = old
  .prepare('SELECT name FROM _migrations ORDER BY name')
  .all()
  .map((r) => (r as { name: string }).name)
const freshMig = fresh
  .prepare('SELECT name FROM _migrations ORDER BY name')
  .all()
  .map((r) => (r as { name: string }).name)
const phantom = oldMig.filter((m) => !freshMig.includes(m))

if (phantom.length) {
  console.log('会从 _migrations 移除的假记录（迁移目录里没有这些文件）：')
  for (const m of phantom) console.log(`  - ${m}`)
  console.log()
}

if (dropped.length) {
  console.log('会丢弃的表（当前迁移文件不产生它们）：')
  for (const t of dropped) console.log(`  - ${t}（${count(old, t)} 行）`)
  console.log()
}

if (added.length) {
  console.log('会补上的表：')
  for (const t of added) console.log(`  + ${t}`)
  console.log()
}

// 搬数据：以新库的列为准，旧库没有的列留给默认值，旧库多出的列自然被丢掉
const order = [
  ...freshTables.filter((t) => !DEFERRED.includes(t)),
  ...DEFERRED.filter((t) => freshTables.includes(t)),
]

const moved: { table: string; rows: number }[] = []

const load = fresh.transaction(() => {
  /*
   * 搬运期间把外键检查推迟到提交时。
   *
   * 表是按名字排的，子表经常排在父表前面（cash_flows 在 platforms 前面），逐行插入时
   * 父行还不存在。推迟到提交那一刻，全部数据都已就位，检查照常执行——不是关掉检查，
   * 只是换个时间点。提交后 SQLite 自动恢复，脚本末尾还会再跑一次 foreign_key_check。
   */
  fresh.pragma('defer_foreign_keys = ON')

  for (const table of order) {
    if (!oldTables.has(table)) continue
    const shared = columnsOf(fresh, table).filter((c) => columnsOf(old, table).includes(c))
    if (!shared.length) continue

    const rows = old.prepare(`SELECT ${shared.map((c) => `"${c}"`).join(', ')} FROM "${table}"`).all()
    if (!rows.length) continue

    // snapshot_state / benchmark_price_state 这类单行状态表在新库里已经有初始行了
    const insert = fresh.prepare(
      `INSERT OR REPLACE INTO "${table}" (${shared.map((c) => `"${c}"`).join(', ')})
       VALUES (${shared.map((c) => `@${c}`).join(', ')})`,
    )
    for (const row of rows) insert.run(row as Record<string, unknown>)
    moved.push({ table, rows: rows.length })
  }

  /*
   * AUTOINCREMENT 的游标要单独搬。
   *
   * 按 id 插入只能把游标顶到当前最大 id，而发放过又被删掉的更大 id 是不会回来的。
   * 不搬这一步，重建后新记录会复用已经用过的交易编号。
   */
  for (const r of old.prepare('SELECT name, seq FROM sqlite_sequence').all() as {
    name: string
    seq: number
  }[]) {
    if (!freshTables.includes(r.name)) continue
    fresh
      .prepare('UPDATE sqlite_sequence SET seq = ? WHERE name = ? AND seq < ?')
      .run(r.seq, r.name, r.seq)
  }
})

load()

console.log('搬运的数据：')
for (const m of moved) console.log(`  ${m.table.padEnd(32)} ${m.rows} 行`)
console.log()

// 逐表核对，对不上就地中止，绝不把一个没验过的库换上去
const mismatch: string[] = []
for (const table of freshTables) {
  if (!oldTables.has(table)) continue
  const before = count(old, table)
  const after = count(fresh, table)
  if (before !== after) mismatch.push(`${table}: 旧 ${before} 行 → 新 ${after} 行`)
}

const fk = fresh.pragma('foreign_key_check') as unknown[]
const integrity = fresh.pragma('integrity_check', { simple: true })

old.close()
fresh.close()

if (mismatch.length || fk.length || integrity !== 'ok') {
  console.error('校验没过，已中止，原库未被改动：')
  for (const m of mismatch) console.error(`  行数对不上 ${m}`)
  if (fk.length) console.error(`  外键检查失败 ${JSON.stringify(fk)}`)
  if (integrity !== 'ok') console.error(`  完整性检查 ${integrity}`)
  process.exit(1)
}

console.log(`校验通过：${moved.length} 张表行数一致，外键与完整性检查均通过。`)

if (!apply) {
  for (const p of [freshPath, `${freshPath}-wal`, `${freshPath}-shm`]) fs.rmSync(p, { force: true })
  console.log('\n预演结束，目标库未被改动。确认无误后加 --yes 重跑。')
  process.exit(0)
}

// 备份走 db.backup() 而不是复制文件：WAL 模式下 .db 本身可能只是个壳
const src = new Database(target, { readonly: true })
await src.backup(backupPath)
src.close()
console.log(`\n已备份原库 → ${backupPath}`)

// 备份期间可能有人把 dev server 开起来了，换库前再确认一次
requireExclusive(target)

/*
 * 换库前把 WAL 并回主文件再让 SQLite 自己删掉它。
 *
 * 不能直接 unlink `-wal`：里面装着已提交但还没并回 .db 的事务，删掉等于回滚它们。
 * 这里其实已经用不上旧库的数据了，但新库马上要占用同一组文件名，留一个属于旧库的
 * `-wal` 在旁边，下次打开会被当成新库的日志去重放。
 */
for (const p of [target, freshPath]) {
  const h = new Database(p)
  h.pragma('wal_checkpoint(TRUNCATE)')
  h.pragma('journal_mode = DELETE') // 关闭时连 -wal / -shm 一起收走
  h.close()
}

fs.rmSync(target)
fs.renameSync(freshPath, target)

// 新库以 DELETE 模式落地，改回仓库标准的 WAL
const restored = new Database(target)
restored.pragma('journal_mode = WAL')
restored.close()

console.log(`已重建 → ${target}`)
