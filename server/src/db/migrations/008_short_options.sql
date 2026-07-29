-- 卖方期权与显式开平仓方向。
--
-- 旧期权 BUY / SELL 分别表示买入开仓 / 卖出平仓；迁移为明确方向后，
-- 股票 BUY / SELL 保持原语义。ASSIGN 只核销期权空头，不自动生成股票流水。

-- 这些触发器引用 transactions；重建表前先删除，否则 SQLite 在 DROP 后解析
-- instruments 上的触发器时会因为引用目标暂时不存在而中止迁移。
DROP TRIGGER IF EXISTS transactions_terminal_option_insert;
DROP TRIGGER IF EXISTS transactions_terminal_option_update;
DROP TRIGGER IF EXISTS instruments_terminal_option_delete;
DROP TRIGGER IF EXISTS instruments_terminal_option_update;
DROP TRIGGER IF EXISTS transactions_option_integer_quantity_insert;
DROP TRIGGER IF EXISTS transactions_option_integer_quantity_update;

-- 重建 AUTOINCREMENT 表时，显式复制现存 id 只能恢复到当前最大值；已经发放后又删除的
-- 更大 id 也必须保留，否则迁移后会复用历史交易编号。
CREATE TEMP TABLE _transactions_sequence_008 (seq INTEGER NOT NULL);
INSERT INTO _transactions_sequence_008 (seq)
SELECT COALESCE((SELECT seq FROM sqlite_sequence WHERE name = 'transactions'), 0);

-- 早期版本允许直接写入 transactions，可能留下没有 instruments 元数据的标准 OCC 流水。
-- 在改写交易方向前先按严格的 21 字符格式补齐合约，之后数据库约束才能统一识别它们。
CREATE TEMP TABLE _legacy_occ_008 (
  symbol            TEXT PRIMARY KEY,
  underlying_symbol TEXT NOT NULL,
  expiry            TEXT NOT NULL,
  strike            REAL NOT NULL,
  option_right      TEXT NOT NULL,
  updated_at        TEXT NOT NULL
);

INSERT INTO _legacy_occ_008
  (symbol, underlying_symbol, expiry, strike, option_right, updated_at)
SELECT
  t.symbol,
  rtrim(substr(t.symbol, 1, 6), ' '),
  '20' || substr(t.symbol, 7, 2) || '-' || substr(t.symbol, 9, 2) || '-' || substr(t.symbol, 11, 2),
  CAST(substr(t.symbol, 14, 8) AS INTEGER) / 1000.0,
  CASE substr(t.symbol, 13, 1) WHEN 'C' THEN 'CALL' ELSE 'PUT' END,
  MAX(t.updated_at)
FROM transactions t
WHERE length(t.symbol) = 21
  AND length(rtrim(substr(t.symbol, 1, 6), ' ')) BETWEEN 1 AND 6
  AND substr(t.symbol, 1, 6) = printf('%-6s', rtrim(substr(t.symbol, 1, 6), ' '))
  AND rtrim(substr(t.symbol, 1, 6), ' ') NOT GLOB '*[^A-Z0-9]*'
  AND substr(t.symbol, 7, 6) GLOB '[0-9][0-9][0-9][0-9][0-9][0-9]'
  AND CAST(substr(t.symbol, 9, 2) AS INTEGER) BETWEEN 1 AND 12
  AND CAST(substr(t.symbol, 11, 2) AS INTEGER) BETWEEN 1 AND CAST(
    strftime(
      '%d',
      date(
        '20' || substr(t.symbol, 7, 2) || '-' || substr(t.symbol, 9, 2) || '-01',
        '+1 month',
        '-1 day'
      )
    ) AS INTEGER
  )
  AND substr(t.symbol, 13, 1) IN ('C', 'P')
  AND substr(t.symbol, 14, 8) GLOB '[0-9][0-9][0-9][0-9][0-9][0-9][0-9][0-9]'
  AND CAST(substr(t.symbol, 14, 8) AS INTEGER) > 0
GROUP BY t.symbol;

INSERT OR IGNORE INTO instruments
  (symbol, name, exchange, currency, updated_at, asset_class, multiplier,
   underlying_symbol, expiry, strike, option_right)
SELECT
  symbol, NULL, NULL, 'USD', updated_at, 'OPTION', 100,
  underlying_symbol, expiry, strike, option_right
FROM _legacy_occ_008;

UPDATE instruments
SET asset_class = 'OPTION',
    multiplier = 100,
    underlying_symbol = (SELECT underlying_symbol FROM _legacy_occ_008 WHERE symbol = instruments.symbol),
    expiry = (SELECT expiry FROM _legacy_occ_008 WHERE symbol = instruments.symbol),
    strike = (SELECT strike FROM _legacy_occ_008 WHERE symbol = instruments.symbol),
    option_right = (SELECT option_right FROM _legacy_occ_008 WHERE symbol = instruments.symbol)
WHERE symbol IN (SELECT symbol FROM _legacy_occ_008);

CREATE TABLE transactions_new (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  platform_id INTEGER NOT NULL REFERENCES platforms(id),
  symbol      TEXT    NOT NULL,
  type        TEXT    NOT NULL CHECK (
    type IN (
      'BUY', 'SELL', 'DIVIDEND', 'EQUITY_AWARD', 'SPLIT',
      'EXPIRE', 'EXERCISE', 'BUY_TO_OPEN', 'SELL_TO_CLOSE',
      'SELL_TO_OPEN', 'BUY_TO_CLOSE', 'ASSIGN'
    )
  ),
  trade_date  TEXT    NOT NULL,
  quantity    REAL    NOT NULL CHECK (quantity > 0),
  price       REAL    NOT NULL CHECK (price >= 0),
  fee         REAL    NOT NULL DEFAULT 0 CHECK (fee >= 0),
  note        TEXT,
  created_at  TEXT    NOT NULL,
  updated_at  TEXT    NOT NULL,
  CHECK (type <> 'SPLIT' OR (price = 0 AND fee = 0)),
  CHECK (type NOT IN ('EXPIRE', 'EXERCISE', 'ASSIGN') OR (price = 0 AND fee = 0)),
  -- 标准 OCC 代码不能再搭配股票动作。除了约束后续直接 SQL，这也会让无法安全
  -- 推断的历史脏数据中止迁移，而不是留下“期权标的 + 股票事件”的矛盾状态。
  CHECK (
    type NOT IN ('BUY', 'SELL', 'DIVIDEND', 'EQUITY_AWARD', 'SPLIT')
    OR NOT (
      length(symbol) = 21
      AND length(rtrim(substr(symbol, 1, 6), ' ')) BETWEEN 1 AND 6
      AND substr(symbol, 1, 6) = printf('%-6s', rtrim(substr(symbol, 1, 6), ' '))
      AND rtrim(substr(symbol, 1, 6), ' ') NOT GLOB '*[^A-Z0-9]*'
      AND substr(symbol, 7, 6) GLOB '[0-9][0-9][0-9][0-9][0-9][0-9]'
      AND CAST(substr(symbol, 9, 2) AS INTEGER) BETWEEN 1 AND 12
      AND CAST(substr(symbol, 11, 2) AS INTEGER) BETWEEN 1 AND CAST(
        strftime(
          '%d',
          date(
            '20' || substr(symbol, 7, 2) || '-' || substr(symbol, 9, 2) || '-01',
            '+1 month',
            '-1 day'
          )
        ) AS INTEGER
      )
      AND substr(symbol, 13, 1) IN ('C', 'P')
      AND substr(symbol, 14, 8) GLOB '[0-9][0-9][0-9][0-9][0-9][0-9][0-9][0-9]'
      AND CAST(substr(symbol, 14, 8) AS INTEGER) > 0
    )
  )
);

-- 触发器通常只约束迁移后的新写入；复制旧流水时也要执行同一条整张约束。
-- 这会同时覆盖已有期权元数据和上面刚恢复元数据的标准 OCC 流水。
CREATE TRIGGER _transactions_new_option_integer_quantity_008
BEFORE INSERT ON transactions_new
WHEN EXISTS (
    SELECT 1 FROM instruments
    WHERE symbol = NEW.symbol AND asset_class = 'OPTION'
  )
  AND NEW.quantity <> CAST(NEW.quantity AS INTEGER)
BEGIN
  SELECT RAISE(ABORT, 'option quantity must be an integer');
END;

INSERT INTO transactions_new
  (id, platform_id, symbol, type, trade_date, quantity, price, fee, note, created_at, updated_at)
SELECT
  t.id,
  t.platform_id,
  t.symbol,
  CASE
    WHEN i.asset_class = 'OPTION' AND t.type = 'BUY' THEN 'BUY_TO_OPEN'
    WHEN i.asset_class = 'OPTION' AND t.type = 'SELL' THEN 'SELL_TO_CLOSE'
    ELSE t.type
  END,
  t.trade_date,
  t.quantity,
  t.price,
  t.fee,
  t.note,
  t.created_at,
  t.updated_at
FROM transactions t
LEFT JOIN instruments i ON i.symbol = t.symbol;

DROP TRIGGER _transactions_new_option_integer_quantity_008;

DROP TABLE transactions;
ALTER TABLE transactions_new RENAME TO transactions;

DELETE FROM sqlite_sequence WHERE name IN ('transactions', 'transactions_new');
INSERT INTO sqlite_sequence (name, seq)
SELECT
  'transactions',
  CASE
    WHEN old.seq > COALESCE((SELECT MAX(id) FROM transactions), 0) THEN old.seq
    ELSE COALESCE((SELECT MAX(id) FROM transactions), 0)
  END
FROM _transactions_sequence_008 old;

DROP TABLE _transactions_sequence_008;
DROP TABLE _legacy_occ_008;

CREATE INDEX IF NOT EXISTS idx_tx_symbol      ON transactions(symbol);
CREATE INDEX IF NOT EXISTS idx_tx_platform    ON transactions(platform_id);
CREATE INDEX IF NOT EXISTS idx_tx_trade_date  ON transactions(trade_date);

CREATE TRIGGER transactions_terminal_option_insert
BEFORE INSERT ON transactions
WHEN NEW.type IN ('EXPIRE', 'EXERCISE', 'ASSIGN')
  AND NOT EXISTS (
    SELECT 1 FROM instruments
    WHERE symbol = NEW.symbol AND asset_class = 'OPTION'
  )
BEGIN
  SELECT RAISE(ABORT, 'terminal event requires an option instrument');
END;

CREATE TRIGGER transactions_terminal_option_update
BEFORE UPDATE OF symbol, type ON transactions
WHEN NEW.type IN ('EXPIRE', 'EXERCISE', 'ASSIGN')
  AND NOT EXISTS (
    SELECT 1 FROM instruments
    WHERE symbol = NEW.symbol AND asset_class = 'OPTION'
  )
BEGIN
  SELECT RAISE(ABORT, 'terminal event requires an option instrument');
END;

CREATE TRIGGER instruments_option_transactions_delete
BEFORE DELETE ON instruments
WHEN OLD.asset_class = 'OPTION'
  AND EXISTS (
    SELECT 1 FROM transactions
    WHERE symbol = OLD.symbol
  )
BEGIN
  SELECT RAISE(ABORT, 'option instrument is used by transactions');
END;

CREATE TRIGGER instruments_option_transactions_update
BEFORE UPDATE OF symbol, asset_class ON instruments
WHEN OLD.asset_class = 'OPTION'
  AND EXISTS (
    SELECT 1 FROM transactions
    WHERE symbol = OLD.symbol
  )
  AND (NEW.symbol <> OLD.symbol OR NEW.asset_class <> 'OPTION')
BEGIN
  SELECT RAISE(ABORT, 'option instrument is used by transactions');
END;

CREATE TRIGGER instruments_option_type_insert
BEFORE INSERT ON instruments
WHEN NEW.asset_class = 'OPTION'
  AND EXISTS (
    SELECT 1 FROM transactions
    WHERE symbol = NEW.symbol
      AND type IN ('BUY', 'SELL', 'DIVIDEND', 'EQUITY_AWARD', 'SPLIT')
  )
BEGIN
  SELECT RAISE(ABORT, 'stock transactions cannot use an option instrument');
END;

CREATE TRIGGER instruments_option_type_update
BEFORE UPDATE OF symbol, asset_class ON instruments
WHEN NEW.asset_class = 'OPTION'
  AND EXISTS (
    SELECT 1 FROM transactions
    WHERE symbol = NEW.symbol
      AND type IN ('BUY', 'SELL', 'DIVIDEND', 'EQUITY_AWARD', 'SPLIT')
  )
BEGIN
  SELECT RAISE(ABORT, 'stock transactions cannot use an option instrument');
END;

CREATE TRIGGER transactions_option_direction_insert
BEFORE INSERT ON transactions
WHEN NEW.type IN ('BUY_TO_OPEN', 'SELL_TO_CLOSE', 'SELL_TO_OPEN', 'BUY_TO_CLOSE')
  AND NOT EXISTS (
    SELECT 1 FROM instruments
    WHERE symbol = NEW.symbol AND asset_class = 'OPTION'
  )
BEGIN
  SELECT RAISE(ABORT, 'option direction requires an option instrument');
END;

CREATE TRIGGER transactions_option_direction_update
BEFORE UPDATE OF symbol, type ON transactions
WHEN NEW.type IN ('BUY_TO_OPEN', 'SELL_TO_CLOSE', 'SELL_TO_OPEN', 'BUY_TO_CLOSE')
  AND NOT EXISTS (
    SELECT 1 FROM instruments
    WHERE symbol = NEW.symbol AND asset_class = 'OPTION'
  )
BEGIN
  SELECT RAISE(ABORT, 'option direction requires an option instrument');
END;

CREATE TRIGGER transactions_option_legacy_type_insert
BEFORE INSERT ON transactions
WHEN NEW.type IN ('BUY', 'SELL', 'DIVIDEND', 'EQUITY_AWARD', 'SPLIT')
  AND EXISTS (
    SELECT 1 FROM instruments
    WHERE symbol = NEW.symbol AND asset_class = 'OPTION'
  )
BEGIN
  SELECT RAISE(ABORT, 'option instrument requires an explicit option transaction type');
END;

CREATE TRIGGER transactions_option_legacy_type_update
BEFORE UPDATE OF symbol, type ON transactions
WHEN NEW.type IN ('BUY', 'SELL', 'DIVIDEND', 'EQUITY_AWARD', 'SPLIT')
  AND EXISTS (
    SELECT 1 FROM instruments
    WHERE symbol = NEW.symbol AND asset_class = 'OPTION'
  )
BEGIN
  SELECT RAISE(ABORT, 'option instrument requires an explicit option transaction type');
END;

CREATE TRIGGER transactions_option_integer_quantity_insert
BEFORE INSERT ON transactions
WHEN EXISTS (
    SELECT 1 FROM instruments
    WHERE symbol = NEW.symbol AND asset_class = 'OPTION'
  )
  AND NEW.quantity <> CAST(NEW.quantity AS INTEGER)
BEGIN
  SELECT RAISE(ABORT, 'option quantity must be an integer');
END;

CREATE TRIGGER transactions_option_integer_quantity_update
BEFORE UPDATE OF symbol, quantity ON transactions
WHEN EXISTS (
    SELECT 1 FROM instruments
    WHERE symbol = NEW.symbol AND asset_class = 'OPTION'
  )
  AND NEW.quantity <> CAST(NEW.quantity AS INTEGER)
BEGIN
  SELECT RAISE(ABORT, 'option quantity must be an integer');
END;
