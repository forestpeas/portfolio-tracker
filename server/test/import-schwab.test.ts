import { test } from 'node:test'
import assert from 'node:assert/strict'
import { schwabAdapter } from '../src/services/import/schwab.ts'
import { parseAmount, parseCsvLine, parseUsDate } from '../src/services/import/csv.ts'
import type { LotInput } from '../src/domain/positions.ts'

const HEADER = '"Date","Action","Symbol","Description","Quantity","Price","Fees & Comm","Amount"'

/** 拼一份最小 CSV，行序与 Schwab 导出一致（倒序） */
function csv(...rows: string[]): string {
  return [HEADER, ...rows].join('\n')
}

const parse = (content: string, existing?: readonly LotInput[]) =>
  schwabAdapter.parse(content, { existing })

// ---------- 基础清洗 ----------

test('parseCsvLine 不会被字段内的逗号拆错', () => {
  // Schwab 的 Description 里真的有逗号，用 split(',') 会让后面所有列错位
  const cols = parseCsvLine('"07/07/2026","Buy","CRCL","CIRCLE, INC","10","$1.00","","-$10.00"')
  assert.equal(cols.length, 8)
  assert.equal(cols[3], 'CIRCLE, INC')
  assert.equal(cols[7], '-$10.00')
})

test('parseCsvLine 处理转义的双引号', () => {
  const cols = parseCsvLine('"a","b ""quoted"" c"')
  assert.equal(cols[1], 'b "quoted" c')
})

test('parseAmount 清洗美元符号与千分位，并识别括号负数', () => {
  assert.equal(parseAmount('-$12,345.67'), -12345.67)
  assert.equal(parseAmount('$100.6299'), 100.6299)
  assert.equal(parseAmount('(1,234.56)'), -1234.56)
  assert.equal(parseAmount(''), null)
  assert.equal(parseAmount('  '), null)
})

test('parseUsDate 只认四位年份的美式日期，认不出返回 null', () => {
  assert.equal(parseUsDate('07/07/2026'), '2026-07-07')
  assert.equal(parseUsDate('6/4/2026'), '2026-06-04')
  // 歧义格式不猜：猜错是整份文件的系统性偏移，且看不出来
  assert.equal(parseUsDate('2026-07-07'), null)
  assert.equal(parseUsDate('Transactions Total'), null)
})

// ---------- 识别 ----------

test('detect 认表头而不是文件名', () => {
  assert.equal(schwabAdapter.detect(csv()), true)
  assert.equal(schwabAdapter.detect('"日期","类型","代码"\n"2026-01-01","买入","AAPL"'), false)
  assert.equal(schwabAdapter.detect(''), false)
})

// ---------- 买卖 ----------

test('买入的费用进 fee，金额与券商 Amount 列一致', () => {
  const r = parse(csv('"06/12/2026","Sell","SGOV","ETF","10","$100.5137","$0.02","$1005.12"'))
  assert.equal(r.transactions.length, 1)
  const t = r.transactions[0]
  assert.equal(t.type, 'SELL')
  assert.equal(t.tradeDate, '2026-06-12')
  assert.equal(t.quantity, 10)
  assert.equal(t.price, 100.5137)
  assert.equal(t.fee, 0.02)
})

test('普通买卖动作携带 OCC 代码时明确跳过，不会误按股票乘数导入', () => {
  const r = parse(
    csv(
      '"06/12/2026","Buy","AAPL  260116C00150000","AAPL CALL","1","$5.00","$0.65","-$500.65"',
    ),
  )

  assert.equal(r.transactions.length, 0)
  assert.equal(r.skipped.length, 1)
  assert.match(r.skipped[0].reason, /期权成交缺少明确的开平仓方向/)
})

test('卖出开仓合约格式无效或普通卖出缺少开平仓方向时跳过', () => {
  const r = parse(csv(
    '"11/19/2026","Sell to Open","AAPL 02/30/2027 150.00 C","AAPL CALL","1","$0.54","$0.66","$53.34"',
    '"11/19/2026","Sell","AAPL 01/15/2027 150.00 C","AAPL CALL","1","$0.54","$0.66","$53.34"',
  ))
  assert.deepEqual(r.transactions, [])
  assert.equal(r.skipped.length, 2)
  assert.match(r.skipped[0].reason, /无法识别卖出开仓的期权合约代码/)
  assert.match(r.skipped[1].reason, /期权成交缺少明确的开平仓方向/)
})

test('Schwab 导出是倒序的，解析后按日期升序', () => {
  const r = parse(
    csv(
      '"06/26/2026","Buy","MSTR","X","6","$82.00","","-$492.00"',
      '"02/05/2026","Buy","CRCL","Y","50","$50.00","","-$2500.00"',
    ),
  )
  assert.deepEqual(
    r.transactions.map((t) => t.tradeDate),
    ['2026-02-05', '2026-06-26'],
  )
})

// ---------- 分红：这个适配器最容易出错的地方 ----------

test('分红与同日同标的的 NRA Tax Adj 合并，税进 fee', () => {
  const r = parse(
    csv(
      '"07/07/2026","NRA Tax Adj","SGOV","ETF","","","","-$3.00"',
      '"07/07/2026","Cash Dividend","SGOV","ETF","","","","$30.00"',
      '"01/06/2026","Buy","SGOV","ETF","100","$100.00","","-$10000.00"',
    ),
  )
  const div = r.transactions.find((t) => t.type === 'DIVIDEND')
  assert.ok(div, '应解析出一笔分红')
  assert.equal(div.quantity, 100)
  assert.equal(div.fee, 3, '预扣税应进 fee')
  // 税后到手 = quantity × price − fee
  assert.ok(Math.abs(div.quantity * div.price - div.fee - (30 - 3)) < 0.005)
  // 税行不应再单独产生一笔资金流水，否则税被扣两次
  assert.equal(r.cashFlows.length, 0)
  assert.equal(r.warnings.length, 1)
  assert.match(r.warnings[0].reason, /只给分红入账日、不提供除权日/)
})

test('分红入账日当天有卖出时，推导持股数取当天交易之前的', () => {
  // 同一天既付息又清仓：若按「含当日」重放，持股数是 0，
  // 每股股息除出来是 Infinity，整笔分红归零。
  const r = parse(
    csv(
      '"02/05/2026","Sell","SGOV","ETF","100","$100.41","$0.01","$10040.99"',
      '"02/05/2026","NRA Tax Adj","SGOV","ETF","","","","-$3.00"',
      '"02/05/2026","Cash Dividend","SGOV","ETF","","","","$30.00"',
      '"12/09/2025","Buy","SGOV","ETF","100","$100.47","","-$10047.00"',
    ),
  )
  const div = r.transactions.find((t) => t.type === 'DIVIDEND')
  assert.ok(div, '不应因当日清仓而丢掉这笔分红')
  assert.equal(div.quantity, 100)
  assert.ok(Number.isFinite(div.price))
  // 每股股息应落在合理区间（短债 ETF 月息 $0.29~$0.32）
  assert.ok(div.price > 0.28 && div.price < 0.33, `每股股息 ${div.price} 不合理`)
})

test('同日同标的多笔分红先聚合，再合并整组预扣税', () => {
  const r = parse(
    csv(
      '"07/07/2026","NRA Tax Adj","SGOV","ETF","","","","-$1.50"',
      '"07/07/2026","NRA Tax Adj","SGOV","ETF","","","","-$0.50"',
      '"07/07/2026","Special Dividend","SGOV","ETF","","","","$5.00"',
      '"07/07/2026","Cash Dividend","SGOV","ETF","","","","$15.00"',
      '"01/06/2026","Buy","SGOV","ETF","10","$100.00","","-$1000.00"',
    ),
  )
  const divs = r.transactions.filter((t) => t.type === 'DIVIDEND')
  assert.equal(divs.length, 1)
  assert.equal(divs[0].quantity, 10)
  assert.equal(divs[0].price, 2)
  assert.equal(divs[0].fee, 2)
})

test('同日同标的预扣税超过合计分红时拒绝生成分红流水', () => {
  const r = parse(
    csv(
      '"07/07/2026","NRA Tax Adj","SGOV","ETF","","","","-$21.00"',
      '"07/07/2026","Cash Dividend","SGOV","ETF","","","","$20.00"',
      '"01/06/2026","Buy","SGOV","ETF","10","$100.00","","-$1000.00"',
    ),
  )
  assert.equal(r.transactions.filter((t) => t.type === 'DIVIDEND').length, 0)
  assert.match(r.skipped[0].reason, /预扣税 .* 超过分红总额/)
})

test('分红能用库里已有的买入回放持股数', () => {
  // 增量导出只含最近一段，买入在更早的文件里 —— 只看本文件会算不出持股数
  const existing: LotInput[] = [
    { id: 1, platformId: 1, symbol: 'META', type: 'BUY', tradeDate: '2026-03-18', quantity: 2, price: 615, fee: 0 },
  ]
  const r = parse(
    csv(
      '"06/25/2026","NRA Tax Adj","META","X","","","","-$0.11"',
      '"06/25/2026","Qualified Dividend","META","X","","","","$1.05"',
    ),
    existing,
  )
  const div = r.transactions.find((t) => t.type === 'DIVIDEND')
  assert.ok(div)
  assert.equal(div.quantity, 2)
  assert.equal(div.fee, 0.11)
})

test('回放不出持股数时，分红进 skipped 而不是静默丢弃或算成 0 股', () => {
  const r = parse(csv('"07/07/2026","Cash Dividend","SGOV","ETF","","","","$30.00"'))
  assert.equal(r.transactions.length, 0)
  assert.equal(r.skipped.length, 1)
  assert.match(r.skipped[0].reason, /没有 SGOV 的持仓记录/)
})

test('配不上分红的税行会被报出来', () => {
  const r = parse(csv('"07/07/2026","NRA Tax Adj","SGOV","ETF","","","","-$3.00"'))
  assert.equal(r.transactions.length, 0)
  assert.equal(r.skipped.length, 1)
  assert.match(r.skipped[0].reason, /找不到同日同标的的分红/)
})

test('重复导入同一份文件时，持股数不会因库里已有同样的买入而翻倍', () => {
  // 回归：第一次导入把买入写进了库，第二次导入时 existing 里就有了这笔买入，
  // 若不排重就会和文件里的原始行一起数两遍 —— SGOV 100 股变 200 股，
  // 每股股息对半砍。税前总额碰巧不变，所以从金额上看不出来，只有股数是错的。
  const file = csv(
    '"07/07/2026","NRA Tax Adj","SGOV","ETF","","","","-$3.00"',
    '"07/07/2026","Cash Dividend","SGOV","ETF","","","","$30.00"',
    '"01/06/2026","Buy","SGOV","ETF","100","$100.00","","-$10000.00"',
  )
  const first = parse(file)
  const div1 = first.transactions.find((t) => t.type === 'DIVIDEND')
  assert.equal(div1?.quantity, 100)

  // 模拟第一次导入后的库状态
  const afterFirst: LotInput[] = [
    { id: 1, platformId: 1, symbol: 'SGOV', type: 'BUY', tradeDate: '2026-01-06', quantity: 100, price: 100, fee: 0 },
  ]
  const second = parse(file, afterFirst)
  const div2 = second.transactions.find((t) => t.type === 'DIVIDEND')
  assert.equal(div2?.quantity, 100, '持股数应与第一次一致，不能翻倍')
  assert.ok(Math.abs((div2?.price ?? 0) - (div1?.price ?? 0)) < 1e-9, '每股股息应与第一次一致')
})

test('库里有文件之外的更早买入时，仍要计入持股数', () => {
  // 上一条的排重不能矫枉过正：不在文件里的历史买入是必须算的
  const file = csv(
    '"07/07/2026","NRA Tax Adj","SGOV","ETF","","","","-$3.00"',
    '"07/07/2026","Cash Dividend","SGOV","ETF","","","","$30.00"',
    '"01/06/2026","Buy","SGOV","ETF","40","$100.00","","-$4000.00"',
  )
  const existing: LotInput[] = [
    { id: 1, platformId: 1, symbol: 'SGOV', type: 'BUY', tradeDate: '2025-11-01', quantity: 60, price: 100.2, fee: 0 },
  ]
  const r = parse(file, existing)
  const div = r.transactions.find((t) => t.type === 'DIVIDEND')
  assert.equal(div?.quantity, 100, '文件内 40 股 + 库里更早的 60 股')
})

test('推导分红持股数时，库内拆股与文件内新买入按日期合并重放', () => {
  const file = csv(
    '"03/01/2026","Cash Dividend","AAPL","APPLE INC","","","","$30.00"',
    '"01/15/2026","Buy","AAPL","APPLE INC","5","$160.00","","-$800.00"',
  )
  const existing: LotInput[] = [
    { id: 1, platformId: 1, symbol: 'AAPL', type: 'BUY', tradeDate: '2026-01-01', quantity: 10, price: 200, fee: 0 },
    { id: 2, platformId: 1, symbol: 'AAPL', type: 'SPLIT', tradeDate: '2026-02-01', quantity: 4, price: 0, fee: 0 },
  ]

  const r = parse(file, existing)
  assert.equal(
    r.transactions.find((t) => t.type === 'DIVIDEND')?.quantity,
    60,
    '应先合并为 15 股再执行 4:1 拆股，不能把文件与库分别回放成 5 + 10×4 = 45',
  )
})

test('历史排重包含价格，不会误排掉同日同股数但不同价的买入', () => {
  const file = csv(
    '"07/07/2026","Cash Dividend","SGOV","ETF","","","","$6.00"',
    '"01/06/2026","Buy","SGOV","ETF","10","$100.00","","-$1000.00"',
  )
  const existing: LotInput[] = [
    { id: 1, platformId: 1, symbol: 'SGOV', type: 'BUY', tradeDate: '2026-01-06', quantity: 10, price: 100, fee: 0 },
    { id: 2, platformId: 1, symbol: 'SGOV', type: 'BUY', tradeDate: '2026-01-06', quantity: 10, price: 101, fee: 0 },
  ]
  const r = parse(file, existing)
  assert.equal(r.transactions.find((t) => t.type === 'DIVIDEND')?.quantity, 20)
})

test('校验失败的买卖行不会参与分红持股数回放', () => {
  const file = csv(
    '"07/07/2026","Cash Dividend","SGOV","ETF","","","","$3.00"',
    '"01/06/2026","Buy","SGOV","ETF","90","","","-$9000.00"',
  )
  const existing: LotInput[] = [
    { id: 1, platformId: 1, symbol: 'SGOV', type: 'BUY', tradeDate: '2025-12-01', quantity: 10, price: 100, fee: 0 },
  ]
  const r = parse(file, existing)
  assert.equal(r.transactions.find((t) => t.type === 'DIVIDEND')?.quantity, 10)
  assert.match(r.skipped[0].reason, /成交价为空或为负/)
})

// ---------- 资金流水 ----------

test('入金、利息按类型映射，金额恒为正', () => {
  const r = parse(
    csv(
      '"03/30/2026","Credit Interest","","SCHWAB1 INT 02/26-03/29","","","","$0.02"',
      '"03/25/2026","Wire Received","","WIRED FUNDS RECEIVED","","","","$50000.00"',
    ),
  )
  assert.equal(r.cashFlows.length, 2)
  const dep = r.cashFlows.find((c) => c.type === 'DEPOSIT')
  const int = r.cashFlows.find((c) => c.type === 'INTEREST')
  assert.equal(dep?.amount, 50000)
  assert.equal(int?.amount, 0.02)
})

test('金额为负的转账记成 WITHDRAW，金额取绝对值', () => {
  const r = parse(csv('"03/25/2026","Journal","","TRANSFER OUT","","","","-$5000.00"'))
  assert.equal(r.cashFlows[0].type, 'WITHDRAW')
  assert.equal(r.cashFlows[0].amount, 5000)
})

test('融资利息退款不会被当成费用扣款', () => {
  const r = parse(csv('"10/29/2026","Margin Interest","","MARGIN INTEREST","","","","$0.50"'))
  assert.deepEqual(r.cashFlows, [])
  assert.match(r.skipped[0].reason, /融资利息为正/)
})

// ---------- 未识别的行 ----------

test('不支持的动作类型进 skipped，不影响其他行', () => {
  const r = parse(
    csv(
      '"06/26/2026","Stock Split","AAPL","APPLE INC","24","","",""',
      '"06/25/2026","Buy","MSTR","X","6","$86.00","","-$516.00"',
    ),
  )
  assert.equal(r.transactions.length, 1)
  assert.equal(r.skipped.length, 1)
  assert.match(r.skipped[0].reason, /暂不支持的动作类型：Stock Split/)
})

test('文件末尾的合计行/免责声明不会让解析崩掉', () => {
  const r = parse(csv('"06/26/2026","Buy","MSTR","X","6","$82.00","","-$492.00"', '"Transactions Total","","","","","","",""'))
  assert.equal(r.transactions.length, 1)
  assert.equal(r.skipped.length, 1)
})

// ---------- 对账 ----------

test('brokerCashTotal 汇总 Amount 列，用于与本系统重算结果比对', () => {
  const r = parse(
    csv(
      '"06/25/2026","Buy","SGOV","ETF","50","$100.6299","","-$5031.50"',
      '"06/22/2026","Wire Received","","DEPOSIT","","","","$8000.00"',
    ),
  )
  assert.ok(Math.abs(r.brokerCashTotal - (8000 - 5031.5)) < 0.005)
})
