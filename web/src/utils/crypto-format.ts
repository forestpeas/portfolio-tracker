/**
 * 加密专用的数字格式。
 *
 * 不复用股票那套：币的数量和单价跨的量级差太远。股票 6 位小数够用，
 * 0.00000001 BTC（1 聪）会被截成 0；股票单价 4 位小数够用，
 * SHIB 这类币会被印成 $0.0000。
 */

/**
 * 币的数量：最多 8 位小数，不补零。
 *
 * 8 位是比特币的精度上限。不补零是因为大部分持仓都是整数或一两位小数，
 * 统一补到 8 位会让 0.5 BTC 变成 0.50000000，一整列都是没有信息量的零。
 */
export function formatCryptoQty(v: number | null | undefined): string {
  if (v === null || v === undefined || !Number.isFinite(v)) return '—'
  return v.toLocaleString('en-US', { maximumFractionDigits: 8 })
}

/**
 * 币的单价：$1 以上两位小数，$1 以下最多 6 位。
 *
 * 只按两位印的话，DOGE、XLM 这类币的价格全成了 $0.20 / $0.30，
 * 涨了 10% 都看不出来。
 */
export function formatCryptoPrice(v: number | null | undefined): string {
  if (v === null || v === undefined || !Number.isFinite(v)) return '—'
  return `$${v.toLocaleString('en-US', {
    minimumFractionDigits: 2,
    maximumFractionDigits: Math.abs(v) < 1 ? 6 : 2,
  })}`
}
