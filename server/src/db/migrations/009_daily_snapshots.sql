-- 日终价格与组合快照都是由流水和行情重建出来的缓存，不是新的业务事实。
-- 历史流水发生变化时会删除受影响日期起的快照，再用保留的逐标的日价重算。

CREATE TABLE daily_prices (
  symbol       TEXT NOT NULL,
  date         TEXT NOT NULL,
  close        REAL NOT NULL CHECK (close >= 0),
  source       TEXT NOT NULL,
  price_basis  TEXT NOT NULL CHECK (price_basis IN ('RAW', 'SPLIT_ADJUSTED')),
  adjusted_through TEXT,
  fetched_at   TEXT NOT NULL,
  PRIMARY KEY (symbol, date, price_basis),
  CHECK (
    length(date) = 10
    AND date GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]'
    AND date = strftime('%Y-%m-%d', date)
  ),
  CHECK (
    (price_basis = 'RAW' AND adjusted_through IS NULL)
    OR (
      price_basis = 'SPLIT_ADJUSTED'
      AND adjusted_through IS NOT NULL
      AND length(adjusted_through) = 10
      AND adjusted_through = strftime('%Y-%m-%d', adjusted_through)
    )
  )
);

CREATE INDEX idx_daily_prices_date ON daily_prices(date);

-- 拆股调整日价要还原为当时成交口径，必须用独立市场数据核对完整的公司行动。
-- 本表只缓存可重抓的外部数据，不替代用户的交易流水。
CREATE TABLE market_splits (
  symbol      TEXT NOT NULL,
  date        TEXT NOT NULL,
  ratio       REAL NOT NULL CHECK (ratio > 0),
  source      TEXT NOT NULL,
  fetched_at  TEXT NOT NULL,
  PRIMARY KEY (symbol, date),
  CHECK (
    length(date) = 10
    AND date GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]'
    AND date = strftime('%Y-%m-%d', date)
  )
);

CREATE TABLE market_split_coverage (
  symbol        TEXT PRIMARY KEY,
  covered_from  TEXT NOT NULL,
  covered_to    TEXT NOT NULL,
  source        TEXT NOT NULL,
  fetched_at    TEXT NOT NULL,
  CHECK (
    length(covered_from) = 10
    AND covered_from = strftime('%Y-%m-%d', covered_from)
    AND length(covered_to) = 10
    AND covered_to = strftime('%Y-%m-%d', covered_to)
    AND covered_from <= covered_to
  )
);

CREATE TABLE daily_snapshots (
  date               TEXT PRIMARY KEY,
  market_value       REAL NOT NULL,
  cost_basis         REAL NOT NULL,
  unrealized_pnl     REAL NOT NULL,
  realized_pnl       REAL NOT NULL,
  dividend_income    REAL NOT NULL,
  cash_balance       REAL NOT NULL,
  total_assets       REAL NOT NULL,
  cash_tracked       INTEGER NOT NULL CHECK (cash_tracked IN (0, 1)),
  has_missing_price  INTEGER NOT NULL CHECK (has_missing_price IN (0, 1)),
  generated_at       TEXT NOT NULL,
  CHECK (
    length(date) = 10
    AND date GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]'
    AND date = strftime('%Y-%m-%d', date)
  )
);

CREATE TABLE snapshot_state (
  id         INTEGER PRIMARY KEY CHECK (id = 1),
  revision   INTEGER NOT NULL DEFAULT 0 CHECK (revision >= 0),
  dirty_from TEXT,
  CHECK (
    dirty_from IS NULL OR (
      length(dirty_from) = 10
      AND dirty_from GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]'
      AND dirty_from = strftime('%Y-%m-%d', dirty_from)
    )
  )
);

INSERT INTO snapshot_state (id, revision, dirty_from) VALUES (1, 0, NULL);

-- 基准曲线的失败区间必须跨进程保留，否则重启会把局部缓存误当完整历史。
CREATE TABLE benchmark_price_state (
  symbol     TEXT PRIMARY KEY CHECK (symbol IN ('SPY', 'QQQ')),
  retry_from TEXT,
  retry_to   TEXT,
  CHECK ((retry_from IS NULL) = (retry_to IS NULL)),
  CHECK (
    retry_from IS NULL OR (
      length(retry_from) = 10
      AND retry_from = strftime('%Y-%m-%d', retry_from)
      AND length(retry_to) = 10
      AND retry_to = strftime('%Y-%m-%d', retry_to)
      AND retry_from <= retry_to
    )
  )
);

INSERT INTO benchmark_price_state (symbol, retry_from, retry_to)
VALUES ('SPY', NULL, NULL), ('QQQ', NULL, NULL);

-- 失效规则放在数据库层，确保 HTTP、命令行导入和未来的批量写入走同一口径。
CREATE TRIGGER daily_snapshots_transaction_insert
AFTER INSERT ON transactions
BEGIN
  UPDATE snapshot_state SET
    revision = revision + 1,
    dirty_from = CASE
      WHEN NEW.type = 'SPLIT' THEN CASE
        WHEN dirty_from IS NULL OR COALESCE(
          (SELECT MIN(trade_date) FROM transactions WHERE symbol = NEW.symbol),
          NEW.trade_date
        ) < dirty_from THEN COALESCE(
          (SELECT MIN(trade_date) FROM transactions WHERE symbol = NEW.symbol),
          NEW.trade_date
        )
        ELSE dirty_from
      END
      WHEN dirty_from IS NULL OR NEW.trade_date < dirty_from THEN NEW.trade_date
      ELSE dirty_from
    END
  WHERE id = 1;
  DELETE FROM daily_snapshots WHERE date >= CASE
    WHEN NEW.type = 'SPLIT' THEN COALESCE(
      (SELECT MIN(trade_date) FROM transactions WHERE symbol = NEW.symbol),
      NEW.trade_date
    )
    ELSE NEW.trade_date
  END;
END;

CREATE TRIGGER daily_snapshots_transaction_update
AFTER UPDATE ON transactions
BEGIN
  UPDATE snapshot_state SET
    revision = revision + 1,
    dirty_from = CASE
      WHEN OLD.type = 'SPLIT' OR NEW.type = 'SPLIT' THEN CASE
        WHEN dirty_from IS NULL OR MIN(
          OLD.trade_date,
          NEW.trade_date,
          COALESCE(
            (SELECT MIN(trade_date) FROM transactions WHERE symbol = OLD.symbol),
            OLD.trade_date
          ),
          COALESCE(
            (SELECT MIN(trade_date) FROM transactions WHERE symbol = NEW.symbol),
            NEW.trade_date
          )
        ) < dirty_from THEN MIN(
          OLD.trade_date,
          NEW.trade_date,
          COALESCE(
            (SELECT MIN(trade_date) FROM transactions WHERE symbol = OLD.symbol),
            OLD.trade_date
          ),
          COALESCE(
            (SELECT MIN(trade_date) FROM transactions WHERE symbol = NEW.symbol),
            NEW.trade_date
          )
        )
        ELSE dirty_from
      END
      WHEN dirty_from IS NULL THEN
        CASE WHEN OLD.trade_date < NEW.trade_date THEN OLD.trade_date ELSE NEW.trade_date END
      WHEN OLD.trade_date < dirty_from OR NEW.trade_date < dirty_from THEN
        CASE WHEN OLD.trade_date < NEW.trade_date THEN OLD.trade_date ELSE NEW.trade_date END
      ELSE dirty_from
    END
  WHERE id = 1;
  DELETE FROM daily_snapshots
  WHERE date >= CASE
    WHEN OLD.type = 'SPLIT' OR NEW.type = 'SPLIT' THEN COALESCE(
      MIN(
        OLD.trade_date,
        NEW.trade_date,
        COALESCE(
          (SELECT MIN(trade_date) FROM transactions WHERE symbol = OLD.symbol),
          OLD.trade_date
        ),
        COALESCE(
          (SELECT MIN(trade_date) FROM transactions WHERE symbol = NEW.symbol),
          NEW.trade_date
        )
      ),
      OLD.trade_date
    )
    WHEN OLD.trade_date < NEW.trade_date THEN OLD.trade_date
    ELSE NEW.trade_date
  END;
END;

CREATE TRIGGER daily_snapshots_transaction_delete
AFTER DELETE ON transactions
BEGIN
  UPDATE snapshot_state SET
    revision = revision + 1,
    dirty_from = CASE
      WHEN OLD.type = 'SPLIT' THEN CASE
        WHEN dirty_from IS NULL OR MIN(
          OLD.trade_date,
          COALESCE(
            (SELECT MIN(trade_date) FROM transactions WHERE symbol = OLD.symbol),
            OLD.trade_date
          )
        ) < dirty_from THEN MIN(
          OLD.trade_date,
          COALESCE(
            (SELECT MIN(trade_date) FROM transactions WHERE symbol = OLD.symbol),
            OLD.trade_date
          )
        )
        ELSE dirty_from
      END
      WHEN dirty_from IS NULL OR OLD.trade_date < dirty_from THEN OLD.trade_date
      ELSE dirty_from
    END
  WHERE id = 1;
  DELETE FROM daily_snapshots WHERE date >= CASE
    WHEN OLD.type = 'SPLIT' THEN COALESCE(
      MIN(
        OLD.trade_date,
        COALESCE(
          (SELECT MIN(trade_date) FROM transactions WHERE symbol = OLD.symbol),
          OLD.trade_date
        )
      ),
      OLD.trade_date
    )
    ELSE OLD.trade_date
  END;
END;

CREATE TRIGGER daily_snapshots_cash_flow_insert
AFTER INSERT ON cash_flows
BEGIN
  UPDATE snapshot_state SET
    revision = revision + 1,
    dirty_from = CASE WHEN dirty_from IS NULL OR NEW.date < dirty_from THEN NEW.date ELSE dirty_from END
  WHERE id = 1;
  DELETE FROM daily_snapshots WHERE date >= NEW.date;
END;

CREATE TRIGGER daily_snapshots_cash_flow_update
AFTER UPDATE ON cash_flows
BEGIN
  UPDATE snapshot_state SET
    revision = revision + 1,
    dirty_from = CASE
      WHEN dirty_from IS NULL THEN CASE WHEN OLD.date < NEW.date THEN OLD.date ELSE NEW.date END
      WHEN OLD.date < dirty_from OR NEW.date < dirty_from THEN
        CASE WHEN OLD.date < NEW.date THEN OLD.date ELSE NEW.date END
      ELSE dirty_from
    END
  WHERE id = 1;
  DELETE FROM daily_snapshots
  WHERE date >= CASE WHEN OLD.date < NEW.date THEN OLD.date ELSE NEW.date END;
END;

CREATE TRIGGER daily_snapshots_cash_flow_delete
AFTER DELETE ON cash_flows
BEGIN
  UPDATE snapshot_state SET
    revision = revision + 1,
    dirty_from = CASE WHEN dirty_from IS NULL OR OLD.date < dirty_from THEN OLD.date ELSE dirty_from END
  WHERE id = 1;
  DELETE FROM daily_snapshots WHERE date >= OLD.date;
END;
