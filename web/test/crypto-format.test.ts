import { describe, expect, it } from 'vitest'
import { formatCryptoPrice, formatCryptoQty } from '../src/utils/crypto-format'

describe('formatCryptoQty', () => {
  it('整数不补小数位', () => {
    expect(formatCryptoQty(3)).toBe('3')
  })

  it('不把尾数补齐到 8 位', () => {
    expect(formatCryptoQty(0.5)).toBe('0.5')
  })

  // 1 聪 = 1e-8 BTC。股票那套 6 位小数会把它截成 0，
  // 一个真实存在的持仓会显示成空仓。
  it('保留到 8 位小数', () => {
    expect(formatCryptoQty(0.00000001)).toBe('0.00000001')
  })

  it('超过 8 位按 8 位四舍五入', () => {
    expect(formatCryptoQty(0.000000015)).toBe('0.00000002')
  })

  it('大数字带千分位', () => {
    expect(formatCryptoQty(12345.5)).toBe('12,345.5')
  })

  // 数量是「不知道」时不能印成 0：0 张和没录过在一列里长得一模一样
  it('null 和非数字给一个破折号', () => {
    expect(formatCryptoQty(null)).toBe('—')
    expect(formatCryptoQty(undefined)).toBe('—')
    expect(formatCryptoQty(Number.NaN)).toBe('—')
    expect(formatCryptoQty(Number.POSITIVE_INFINITY)).toBe('—')
  })
})

describe('formatCryptoPrice', () => {
  it('$1 以上两位小数', () => {
    expect(formatCryptoPrice(77592.0123)).toBe('$77,592.01')
  })

  it('$1 整两位小数不多印', () => {
    expect(formatCryptoPrice(1)).toBe('$1.00')
  })

  // 只印两位的话 DOGE、XLM 这类币全是 $0.20 / $0.30，涨了 10% 都看不出来
  it('$1 以下最多 6 位小数', () => {
    expect(formatCryptoPrice(0.245678)).toBe('$0.245678')
  })

  it('$1 以下也至少两位，不印成 $0.2', () => {
    expect(formatCryptoPrice(0.2)).toBe('$0.20')
  })

  it('稳定币的微小偏离看得见', () => {
    expect(formatCryptoPrice(0.99945825)).toBe('$0.999458')
  })

  it('null 和非数字给一个破折号', () => {
    expect(formatCryptoPrice(null)).toBe('—')
    expect(formatCryptoPrice(undefined)).toBe('—')
    expect(formatCryptoPrice(Number.NaN)).toBe('—')
  })
})
