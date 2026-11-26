/**
 * 券商 CSV 导入命令行工具。
 *
 *   npm run import -- <csv 路径> -- --platform <平台名> [--yes] [--db <路径>]
 *
 * 默认只预览不写库；确认无误后加 --yes 才真正导入。
 * 重复导入同一份文件是幂等的（按指纹去重），所以每月拿到新导出直接重跑即可。
 *
 * 用 tsx 跑 TypeScript，与 server 复用同一套解析和落库逻辑——
 * 这里只做参数解析和报告排版，业务逻辑一行都不重复实现。
 */
import fs from 'node:fs'
import path from 'node:path'
import readline from 'node:readline'

interface Args {
  file: string
  platform: string
  yes: boolean
  note: string | null
  acceptEstimatedDividends: boolean
}

function parseArgs(argv: readonly string[]): Args {
  let file = ''
  let platform = ''
  let yes = false
  let note: string | null = null
  let acceptEstimatedDividends = false

  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (a === '--platform' || a === '-p') platform = argv[++i] ?? ''
    else if (a === '--note' || a === '-n') note = argv[++i] ?? null
    else if (a === '--yes' || a === '-y') yes = true
    else if (a === '--accept-estimated-dividends') acceptEstimatedDividends = true
    else if (a === '--db') process.env.PORTFOLIO_DB = argv[++i] ?? ''
    else if (!a.startsWith('-') && !file) file = a
  }

  if (!file || !platform) {
    console.error(`用法：npm run import -- <csv路径> -- --platform <平台名> [--yes] [--accept-estimated-dividends] [--note <备注>] [--db <路径>]

  <csv路径>     券商导出的交易记录文件
  --platform    导入到哪个平台（不存在会提示先创建）
  --yes         确认写入。不加则只预览不落库
  --accept-estimated-dividends
                接受嘉信未提供除权日、持股数只能按入账日前流水推导的分红
  --note        给这批记录统一加个备注
  --db          指定数据库文件，默认 data/portfolio.db

示例：
  npm run import -- "E:/investments/Schwab/txns.csv" -- --platform 嘉信
  npm run import -- "E:/investments/Schwab/txns.csv" -- --platform 嘉信 --yes --accept-estimated-dividends`)
    process.exit(1)
  }
  return { file, platform, yes, note, acceptEstimatedDividends }
}

const money = (n: number): string =>
  `${n < 0 ? '-' : ''}$${Math.abs(n).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`

async function confirm(question: string): Promise<boolean> {
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout })
  const answer = await new Promise<string>((resolve) => rl.question(question, resolve))
  rl.close()
  return /^(y|yes)$/i.test(answer.trim())
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2))

  const abs = path.resolve(args.file)
  if (!fs.existsSync(abs)) {
    console.error(`找不到文件：${abs}`)
    process.exit(1)
  }
  const content = fs.readFileSync(abs, 'utf8')

  // 这些 import 必须在设置 PORTFOLIO_DB 之后——db/index.ts 在模块加载时就打开了库
  const { migrate } = await import('../server/src/db/index.ts')
  const { detectAdapter } = await import('../server/src/services/import/registry.ts')
  const { planImport, commitImport } = await import('../server/src/services/import/commit.ts')
  const { listPlatforms } = await import('../server/src/repo/platforms.ts')
  const { allLotInputs } = await import('../server/src/repo/transactions.ts')

  migrate()

  const adapter = detectAdapter(content)
  if (!adapter) {
    console.error(`认不出这是哪家券商的导出文件：${path.basename(abs)}`)
    console.error(`当前支持：${(await import('../server/src/services/import/registry.ts')).ADAPTERS.map((a) => a.label).join('、')}`)
    console.error(`如果格式确实不同，需要在 server/src/services/import/ 下新增一个适配器。`)
    process.exit(1)
  }

  const platforms = listPlatforms()
  const platform = platforms.find((p) => p.name === args.platform)
  if (!platform) {
    console.error(`平台「${args.platform}」不存在。已有平台：${platforms.map((p) => p.name).join('、') || '（无）'}`)
    console.error(`请先在「平台管理」页创建，或换一个已有的平台名。`)
    process.exit(1)
  }

  // 传入同平台已有流水：分红要靠它回放出除权日持股数（这份导出可能不含更早的买入）
  const existing = allLotInputs().filter((t) => t.platformId === platform.id)
  const parsed = adapter.parse(content, { existing })
  const plan = planImport(platform.id, parsed)
  const newDividendLines = new Set(plan.newTransactions.filter((t) => t.type === 'DIVIDEND').map((t) => t.srcLine))
  const relevantWarnings = parsed.warnings.filter((w) => newDividendLines.has(w.srcLine))

  console.log()
  console.log(`文件    ${path.basename(abs)}`)
  console.log(`识别为  ${adapter.label}`)
  console.log(`导入到  ${platform.name}`)
  console.log()

  const byType = (t: string): number => plan.newTransactions.filter((x) => x.type === t).length
  console.log(`将写入 ${plan.newTransactions.length} 笔交易、${plan.newCashFlows.length} 笔资金记录`)
  if (plan.newTransactions.length > 0) {
    console.log(`  买入 ${byType('BUY')}   卖出 ${byType('SELL')}   分红 ${byType('DIVIDEND')}`)
    const optionOpenCount = byType('SELL_TO_OPEN')
    if (optionOpenCount > 0) console.log(`  期权卖出开仓 ${optionOpenCount}`)
  }
  if (plan.duplicates.length > 0) {
    console.log()
    console.log(`跳过 ${plan.duplicates.length} 笔重复记录：`)
    for (const d of plan.duplicates.slice(0, 10)) console.log(`  第 ${d.srcLine} 行  ${d.desc}`)
    if (plan.duplicates.length > 10) console.log(`  …… 另有 ${plan.duplicates.length - 10} 笔`)
  }
  if (parsed.skipped.length > 0) {
    console.log()
    console.log(`未导入 ${parsed.skipped.length} 行：`)
    for (const s of parsed.skipped) console.log(`  第 ${s.srcLine} 行  ${s.reason}`)
  }
  if (relevantWarnings.length > 0) {
    console.log()
    console.log(`需要核对 ${relevantWarnings.length} 项：`)
    for (const w of relevantWarnings) console.log(`  第 ${w.srcLine} 行  ${w.reason}`)
  }

  const { broker, computed, drift } = plan.reconciliation
  console.log()
  console.log(`对账（本文件对现金的净影响）`)
  console.log(`  券商 Amount 列合计   ${money(broker)}`)
  console.log(`  本系统重算           ${money(computed)}`)
  if (Math.abs(drift) < 0.005) {
    console.log(`  差额                 ${money(drift)}  ✓ 完全一致`)
  } else if (Math.abs(drift) < 1) {
    console.log(`  差额                 ${money(drift)}  ← 券商按整笔金额四舍五入，本系统按 股数 × 单价 重算，分位差异属正常`)
  } else {
    console.log(`  差额                 ${money(drift)}  ⚠ 超过 $1，可能有记录没被正确映射，建议核对上面的「未导入」清单`)
  }

  if (plan.blockers.length > 0) {
    console.log()
    console.log(`无法导入：`)
    for (const b of plan.blockers) console.log(`  ${b}`)
    process.exit(1)
  }

  const hasNewEstimatedDividends = relevantWarnings.length > 0
  if (args.yes && hasNewEstimatedDividends && !args.acceptEstimatedDividends) {
    console.log()
    console.error(`--yes 不会静默接受推导的分红持股数。核对上面的提示后，请显式加 --accept-estimated-dividends。`)
    process.exit(1)
  }

  if (plan.newTransactions.length === 0 && plan.newCashFlows.length === 0) {
    console.log()
    console.log(`没有新记录，数据库未改动。`)
    return
  }

  console.log()
  if (!args.yes) {
    const ok = await confirm(`以上为预览，未写入。确认导入？(y/N) `)
    if (!ok) {
      console.log(`已取消，数据库未改动。`)
      return
    }
  }

  const result = commitImport(plan, args.note)
  console.log(`已导入 ${result.insertedTransactions} 笔交易、${result.insertedCashFlows} 笔资金记录。`)
  console.log(`打开页面查看：npm run dev`)
}

main().catch((err: unknown) => {
  console.error(err instanceof Error ? err.message : String(err))
  process.exit(1)
})
