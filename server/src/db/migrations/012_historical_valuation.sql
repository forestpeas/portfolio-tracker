-- 用户补录的历史收盘价独立于可重抓的行情缓存，外部刷新不能覆盖它。
CREATE TABLE manual_historical_prices (
  symbol      TEXT NOT NULL REFERENCES instruments(symbol),
  date        TEXT NOT NULL,
  close       REAL NOT NULL CHECK (close >= 0),
  note        TEXT,
  created_at  TEXT NOT NULL,
  updated_at  TEXT NOT NULL,
  PRIMARY KEY (symbol, date),
  CHECK (
    length(date) = 10
    AND date GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]'
    AND date = strftime('%Y-%m-%d', date)
  )
);

CREATE INDEX idx_manual_historical_prices_date ON manual_historical_prices(date);

-- 供应商失败状态需要跨进程保留，才能区分永久缺数据和等待重试。
CREATE TABLE market_data_fetch_state (
  kind           TEXT NOT NULL CHECK (kind IN ('HISTORICAL_PRICE', 'SPLIT_COVERAGE')),
  symbol         TEXT NOT NULL,
  requested_from TEXT NOT NULL,
  requested_to   TEXT NOT NULL,
  status         TEXT NOT NULL CHECK (
    status IN ('VERIFIED', 'NOT_FOUND', 'SOURCE_UNAVAILABLE', 'PENDING_RETRY', 'PROTOCOL_ERROR')
  ),
  provider       TEXT,
  last_error     TEXT,
  retry_count    INTEGER NOT NULL DEFAULT 0 CHECK (retry_count >= 0),
  next_retry_at  TEXT,
  updated_at     TEXT NOT NULL,
  PRIMARY KEY (kind, symbol),
  CHECK (requested_from <= requested_to),
  CHECK ((status IN ('PENDING_RETRY', 'PROTOCOL_ERROR')) OR next_retry_at IS NULL)
);

-- 快照只保存是否缺价的快捷标记；可操作原因按标的逐日保存，再由 API 聚合日期范围。
CREATE TABLE snapshot_valuation_issues (
  date         TEXT NOT NULL REFERENCES daily_snapshots(date) ON DELETE CASCADE,
  symbol       TEXT NOT NULL,
  asset_class  TEXT NOT NULL CHECK (asset_class IN ('STOCK', 'OPTION')),
  reason       TEXT NOT NULL CHECK (reason IN (
    'PRICE_NOT_FOUND',
    'OPTION_HISTORY_UNAVAILABLE',
    'SPLIT_COVERAGE_UNVERIFIED',
    'SPLIT_CONFLICT',
    'STALE_PRICE_EXCEEDED',
    'PENDING_RETRY'
  )),
  detail       TEXT NOT NULL,
  action       TEXT NOT NULL,
  retryable    INTEGER NOT NULL CHECK (retryable IN (0, 1)),
  PRIMARY KEY (date, symbol)
);

CREATE INDEX idx_snapshot_valuation_issues_symbol_date
ON snapshot_valuation_issues(symbol, date);

-- 补录、修改或删除历史价都会改变该日及后续净值。
CREATE TRIGGER manual_historical_prices_snapshot_insert
AFTER INSERT ON manual_historical_prices
BEGIN
  UPDATE snapshot_state SET
    revision = revision + 1,
    dirty_from = CASE WHEN dirty_from IS NULL OR NEW.date < dirty_from THEN NEW.date ELSE dirty_from END
  WHERE id = 1;
  DELETE FROM daily_snapshots WHERE date >= NEW.date;
END;

CREATE TRIGGER manual_historical_prices_snapshot_update
AFTER UPDATE ON manual_historical_prices
BEGIN
  UPDATE snapshot_state SET
    revision = revision + 1,
    dirty_from = CASE
      WHEN dirty_from IS NULL THEN MIN(OLD.date, NEW.date)
      WHEN OLD.date < dirty_from OR NEW.date < dirty_from THEN MIN(OLD.date, NEW.date)
      ELSE dirty_from
    END
  WHERE id = 1;
  DELETE FROM daily_snapshots WHERE date >= MIN(OLD.date, NEW.date);
END;

CREATE TRIGGER manual_historical_prices_snapshot_delete
AFTER DELETE ON manual_historical_prices
BEGIN
  UPDATE snapshot_state SET
    revision = revision + 1,
    dirty_from = CASE WHEN dirty_from IS NULL OR OLD.date < dirty_from THEN OLD.date ELSE dirty_from END
  WHERE id = 1;
  DELETE FROM daily_snapshots WHERE date >= OLD.date;
END;
