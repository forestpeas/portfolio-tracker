/**
 * 各家券商导出文件的公共清洗工具。放在适配器外面，因为
 * 「带引号的 CSV」「$1,234.56」「MM/DD/YYYY」这几样几乎人人都有。
 */

/**
 * 解析一行 CSV，处理引号包裹与转义的双引号（"" → "）。
 *
 * 不能用 split(',')：Schwab 的 Description 列里就有逗号
 * （"CIRCLE INTERNET GROUP INCLASS A"、"SCHWAB1 INT 02/26-03/29"），
 * 一拆字段就全部错位，而且错得很安静——列数对不上才会暴露。
 */
export function parseCsvLine(line: string): string[] {
  const out: string[] = []
  let field = ''
  let inQuotes = false

  for (let i = 0; i < line.length; i++) {
    const ch = line[i]
    if (inQuotes) {
      if (ch === '"') {
        if (line[i + 1] === '"') {
          field += '"'
          i++
        } else {
          inQuotes = false
        }
      } else {
        field += ch
      }
      continue
    }
    if (ch === '"') {
      inQuotes = true
    } else if (ch === ',') {
      out.push(field)
      field = ''
    } else {
      field += ch
    }
  }
  out.push(field)
  return out.map((f) => f.trim())
}

/** 按行切分并丢掉空行，兼容 CRLF */
export function splitLines(content: string): { text: string; lineNo: number }[] {
  return content
    .split(/\r?\n/)
    .map((text, i) => ({ text, lineNo: i + 1 }))
    .filter((l) => l.text.trim() !== '')
}

/**
 * 金额清洗：去掉 $、千分位逗号、空格，并把会计写法的括号负数转成负号。
 * 空串返回 null（「没有这个值」与「值是 0」必须区分：
 * 免佣交易的 Fees 列是空的，不是 0 —— 虽然结果一样，但判空逻辑靠它）。
 */
export function parseAmount(raw: string | undefined): number | null {
  if (raw === undefined) return null
  const s = raw.trim()
  if (s === '') return null

  const negated = /^\((.*)\)$/.exec(s)
  const body = (negated ? negated[1] : s).replace(/[$,\s]/g, '')
  if (body === '') return null

  const n = Number(body)
  if (!Number.isFinite(n)) return null
  return negated ? -n : n
}

/** parseAmount 的「空当 0」版本，用于费用这类缺省即 0 的列 */
export function parseAmountOr0(raw: string | undefined): number {
  return parseAmount(raw) ?? 0
}

/**
 * MM/DD/YYYY → YYYY-MM-DD。
 *
 * 只接受四位年份的美式格式，不做「智能猜测」：03/04/2026 到底是 3 月 4 日
 * 还是 4 月 3 日无法从字符串本身判断，猜错了是一整份文件的日期系统性偏移，
 * 而且完全看不出来。认不出的格式返回 null，让调用方把这一行列进 skipped。
 */
export function parseUsDate(raw: string | undefined): string | null {
  if (!raw) return null
  // 有些导出会带成交时间或 "as of" 后缀，取第一段日期即可
  const m = /^(\d{1,2})\/(\d{1,2})\/(\d{4})/.exec(raw.trim())
  if (!m) return null
  const [, mm, dd, yyyy] = m
  const month = Number(mm)
  const day = Number(dd)
  if (month < 1 || month > 12 || day < 1 || day > 31) return null
  return `${yyyy}-${mm.padStart(2, '0')}-${dd.padStart(2, '0')}`
}

/** 截断过长的原始行，避免报告里刷屏 */
export function truncate(s: string, max = 120): string {
  const t = s.trim()
  return t.length <= max ? t : `${t.slice(0, max - 1)}…`
}
