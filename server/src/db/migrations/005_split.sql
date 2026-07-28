-- 拆股 / 合股：transactions.type 增加 'SPLIT'
--
--   trade_date = 生效日
--   quantity   = 换股比例（4:1 拆股存 4；1:10 合股存 0.1）
--   price      = 0
--   fee        = 0
--
-- SQLite 不能原地修改 CHECK，重建表后必须恢复三个查询索引。

CREATE TABLE transactions_new (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  platform_id INTEGER NOT NULL REFERENCES platforms(id),
  symbol      TEXT    NOT NULL,
  type        TEXT    NOT NULL CHECK (type IN ('BUY', 'SELL', 'DIVIDEND', 'EQUITY_AWARD', 'SPLIT')),
  trade_date  TEXT    NOT NULL,
  quantity    REAL    NOT NULL CHECK (quantity > 0),
  price       REAL    NOT NULL CHECK (price >= 0),
  fee         REAL    NOT NULL DEFAULT 0 CHECK (fee >= 0),
  note        TEXT,
  created_at  TEXT    NOT NULL,
  updated_at  TEXT    NOT NULL,
  CHECK (type <> 'SPLIT' OR (price = 0 AND fee = 0))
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
