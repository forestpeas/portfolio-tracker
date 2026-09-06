import { buildAllocation } from '../domain/allocation.js'
import type { AllocationIssue } from '../domain/allocation-types.js'
import { cacheIndustries, classificationCandidates, industryCache, readClassifications } from '../repo/asset-classifications.js'
import { getPortfolio } from './portfolio.js'
import { getCryptoOverview } from './crypto.js'
import { lookupIndustries } from './quote-sources.js'

let pendingIndustries: Promise<void> | null = null
async function refreshIndustries(): Promise<void> {
  if (pendingIndustries) return pendingIndustries
  const cache = industryCache()
  const now = Date.now()
  const symbols = classificationCandidates().filter((c) => c.kind === 'STOCK').map((c) => c.symbol).filter((s) => {
    const c = cache.get(s)
    return !c || (now - Date.parse(c.attempted_at) > 15 * 60_000 && (!c.fetched_at || now - Date.parse(c.fetched_at) > 24 * 3600_000))
  })
  if (!symbols.length) return
  pendingIndustries = (async () => {
    try { cacheIndustries(symbols, await lookupIndustries(symbols)) }
    catch (e) { cacheIndustries(symbols, null); throw e }
  })().finally(() => { pendingIndustries = null })
  return pendingIndustries
}
export async function getAllocation(opts: { refresh?: boolean; cachedOnly?: boolean } = {}) {
  const [stocks, crypto, industries] = await Promise.allSettled([
    getPortfolio(opts), getCryptoOverview(opts), opts.cachedOnly ? Promise.resolve() : refreshIndustries(),
  ])
  const issues: AllocationIssue[] = []
  if (stocks.status === 'rejected') issues.push({ code: 'SOURCE_FAILED', message: '股票、期权与券商现金加载失败，当前仅显示其他可用资产。请刷新重试。', href: '/dashboard', affectsValuation: true })
  if (crypto.status === 'rejected') issues.push({ code: 'SOURCE_FAILED', message: '加密资产加载失败，当前仅显示其他可用资产。请刷新重试。', href: '/crypto', affectsValuation: true })
  let classifications: ReturnType<typeof readClassifications>['items'] = []
  try {
    classifications = readClassifications().items
    if (industries.status === 'rejected' || [...industryCache().values()].some((c) => !c.fetched_at || c.attempted_at > c.fetched_at)) {
      issues.push({ code: 'CLASSIFICATION_FAILED', message: '部分自动主题暂不可用，保留已缓存主题与手动调整。', href: '/allocation', affectsValuation: false })
    }
  }
  catch { issues.push({ code: 'CLASSIFICATION_FAILED', message: '分类加载失败，暂以未分类展示。请刷新重试。', href: '/allocation', affectsValuation: false }) }
  return buildAllocation({ portfolio: stocks.status === 'fulfilled' ? stocks.value : null, crypto: crypto.status === 'fulfilled' ? crypto.value : null, classifications, issues })
}
