-- 期权合约元数据与多头期权流水。
--
-- 期权价格按每股权利金记录，multiplier 把一张标准美股期权换算为 100 股。
-- 合约拆解信息放在 instruments，交易流水继续只保存唯一的 OCC 合约代码。

CREATE TABLE instruments_new (
  symbol            TEXT PRIMARY KEY,
  name              TEXT,
  exchange          TEXT,
  currency          TEXT NOT NULL DEFAULT 'USD',
  updated_at        TEXT NOT NULL,
  asset_class       TEXT NOT NULL DEFAULT 'STOCK'
    CHECK (asset_class IN ('STOCK', 'OPTION')),
  multiplier        REAL NOT NULL DEFAULT 1,
  underlying_symbol TEXT,
  expiry            TEXT,
  strike            REAL,
  option_right      TEXT,
  CHECK (
    (
      asset_class = 'STOCK'
      AND multiplier = 1
      AND underlying_symbol IS NULL
      AND expiry IS NULL
      AND strike IS NULL
      AND option_right IS NULL
    )
    OR
    (
      asset_class = 'OPTION'
      AND multiplier = 100
      AND underlying_symbol IS NOT NULL
      AND length(underlying_symbol) > 0
      AND expiry IS NOT NULL
      AND strike IS NOT NULL
      AND strike > 0
      AND option_right IS NOT NULL
      AND option_right IN ('CALL', 'PUT')
    )
  )
);

INSERT INTO instruments_new
  (symbol, name, exchange, currency, updated_at, asset_class, multiplier,
   underlying_symbol, expiry, strike, option_right)
SELECT
  symbol, name, exchange, currency, updated_at, 'STOCK', 1,
  NULL, NULL, NULL, NULL
FROM instruments;

DROP TABLE instruments;
ALTER TABLE instruments_new RENAME TO instruments;

-- SQLite 不能原地修改 CHECK，增加事件类型时需要重建交易表。
-- EXPIRE 与 EXERCISE 只负责把期权持仓归零，不携带成交价或费用；
-- 行权产生的正股买卖由独立的 BUY / SELL 流水记录。
CREATE TABLE transactions_new (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  platform_id INTEGER NOT NULL REFERENCES platforms(id),
  symbol      TEXT    NOT NULL,
  type        TEXT    NOT NULL CHECK (
    type IN ('BUY', 'SELL', 'DIVIDEND', 'EQUITY_AWARD', 'SPLIT', 'EXPIRE', 'EXERCISE')
  ),
  trade_date  TEXT    NOT NULL,
  quantity    REAL    NOT NULL CHECK (quantity > 0),
  price       REAL    NOT NULL CHECK (price >= 0),
  fee         REAL    NOT NULL DEFAULT 0 CHECK (fee >= 0),
  note        TEXT,
  created_at  TEXT    NOT NULL,
  updated_at  TEXT    NOT NULL,
  CHECK (type <> 'SPLIT' OR (price = 0 AND fee = 0)),
  CHECK (type NOT IN ('EXPIRE', 'EXERCISE') OR (price = 0 AND fee = 0))
);

INSERT INTO transactions_new
  (id, platform_id, symbol, type, trade_date, quantity, price, fee, note, created_at, updated_at)
SELECT
  id, platform_id, symbol, type, trade_date, quantity, price, fee, note, created_at, updated_at
FROM transactions;

DROP TABLE transactions;
ALTER TABLE transactions_new RENAME TO transactions;

CREATE INDEX IF NOT EXISTS idx_tx_symbol      ON transactions(symbol);
CREATE INDEX IF NOT EXISTS idx_tx_platform    ON transactions(platform_id);
CREATE INDEX IF NOT EXISTS idx_tx_trade_date  ON transactions(trade_date);

-- 终结事件必须引用已经登记的期权合约。仓储会先原子写入合约元数据；
-- 触发器负责拦住绕过仓储的直接 SQL，避免股票流水被错误核销。
CREATE TRIGGER transactions_terminal_option_insert
BEFORE INSERT ON transactions
WHEN NEW.type IN ('EXPIRE', 'EXERCISE')
  AND NOT EXISTS (
    SELECT 1 FROM instruments
    WHERE symbol = NEW.symbol AND asset_class = 'OPTION'
  )
BEGIN
  SELECT RAISE(ABORT, 'terminal event requires an option instrument');
END;

CREATE TRIGGER transactions_terminal_option_update
BEFORE UPDATE OF symbol, type ON transactions
WHEN NEW.type IN ('EXPIRE', 'EXERCISE')
  AND NOT EXISTS (
    SELECT 1 FROM instruments
    WHERE symbol = NEW.symbol AND asset_class = 'OPTION'
  )
BEGIN
  SELECT RAISE(ABORT, 'terminal event requires an option instrument');
END;

CREATE TRIGGER instruments_terminal_option_delete
BEFORE DELETE ON instruments
WHEN OLD.asset_class = 'OPTION'
  AND EXISTS (
    SELECT 1 FROM transactions
    WHERE symbol = OLD.symbol AND type IN ('EXPIRE', 'EXERCISE')
  )
BEGIN
  SELECT RAISE(ABORT, 'option instrument is used by a terminal event');
END;

CREATE TRIGGER instruments_terminal_option_update
BEFORE UPDATE OF symbol, asset_class ON instruments
WHEN EXISTS (
    SELECT 1 FROM transactions
    WHERE symbol = OLD.symbol AND type IN ('EXPIRE', 'EXERCISE')
  )
  AND (NEW.symbol <> OLD.symbol OR NEW.asset_class <> 'OPTION')
BEGIN
  SELECT RAISE(ABORT, 'option instrument is used by a terminal event');
END;
