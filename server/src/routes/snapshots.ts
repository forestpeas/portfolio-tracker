import { Router } from 'express'
import {
  getSnapshotSeries,
  queueSnapshotRebuild,
  snapshotBuildStatus,
} from '../services/snapshots.js'
import { optionalDate } from '../util/validate.js'
import { unprocessable } from '../util/http-error.js'
import { todayLocal } from '../util/date.js'

export const snapshotsRouter = Router()

snapshotsRouter.get('/', (req, res) => {
  const from = optionalDate(req.query.from, '起始日期')
  const to = optionalDate(req.query.to, '截止日期')
  const effectiveTo = to ?? todayLocal()
  if (effectiveTo > todayLocal()) throw unprocessable('截止日期不能晚于今天')
  if (from && from > effectiveTo) throw unprocessable('起始日期不能晚于截止日期')
  const series = getSnapshotSeries(from, to)
  const expectedFrom = series.coverage.recordedFrom === null
    ? null
    : from && from > series.coverage.recordedFrom
      ? from
      : series.coverage.recordedFrom
  const missingPrefix = expectedFrom !== null && expectedFrom <= effectiveTo &&
    (series.coverage.from === null || series.coverage.from > expectedFrom)
  const missingCalculationPrefix = series.coverage.recordedFrom !== null &&
    series.coverage.recordedFrom <= effectiveTo &&
    (series.coverage.calculationFrom === null ||
      series.coverage.calculationFrom > series.coverage.recordedFrom)
  const intersectsRecordedHistory = series.coverage.recordedFrom !== null &&
    series.coverage.recordedFrom <= effectiveTo
  const needsBuild = intersectsRecordedHistory && (
    series.items.length === 0 ||
      missingPrefix ||
      missingCalculationPrefix ||
      series.coverage.valuationIssuesPendingFrom !== null ||
      series.coverage.marketDataRetryFrom !== null ||
      (series.coverage.dirtyFrom !== null && series.coverage.dirtyFrom <= effectiveTo) ||
      series.coverage.to === null || series.coverage.to < effectiveTo
  )
  const benchmarkNeedsBuild = intersectsRecordedHistory &&
    Object.values(series.coverage.benchmarks)
      .some((benchmark) => benchmark.unavailable === 'PENDING_RETRY')
  if ((needsBuild || benchmarkNeedsBuild) && !series.coverage.building) {
    const activeDirtyFrom = series.coverage.dirtyFrom !== null &&
      series.coverage.dirtyFrom <= effectiveTo
      ? series.coverage.dirtyFrom
      : null
    const rebuildFrom = [
      activeDirtyFrom,
      missingPrefix ? expectedFrom : null,
      missingCalculationPrefix ? series.coverage.recordedFrom : null,
      series.coverage.valuationIssuesPendingFrom,
      series.coverage.marketDataRetryFrom,
    ].filter((date): date is string => date !== null)
      .reduce<string | null>(
        (earliest, date) => earliest === null || date < earliest ? date : earliest,
        null,
      )
    queueSnapshotRebuild({ from: rebuildFrom ?? undefined, to: effectiveTo })
    series.coverage.building = true
  }
  res.json(series)
})

snapshotsRouter.get('/status', (_req, res) => {
  res.json(snapshotBuildStatus())
})

snapshotsRouter.post('/rebuild', (req, res) => {
  const body = (req.body ?? {}) as Record<string, unknown>
  const from = optionalDate(body.from, '起始日期')
  const to = optionalDate(body.to, '截止日期')
  const effectiveTo = to ?? todayLocal()
  if (effectiveTo > todayLocal()) throw unprocessable('截止日期不能晚于今天')
  if (from && from > effectiveTo) throw unprocessable('起始日期不能晚于截止日期')
  res.status(202).json(queueSnapshotRebuild({ from, to }))
})
