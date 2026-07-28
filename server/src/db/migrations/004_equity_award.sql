-- 已归属股权激励：transactions.type 增加 'EQUITY_AWARD'
--
-- 复用交易事实表，避免为 MVP 建一套平行持仓：
--   trade_date = 归属/到账日
--   quantity   = 实际到账股数
--   price      = 归属日每股公允价值（工资形式取得的成本基准）
--   fee        = 0
--
-- 它和 BUY 一样增加持仓与成本，但不改变券商现金余额；在收益率计算中，
-- quantity × price 会作为归属日的一笔实物外部投入，避免把工资价值误算成投资收益。

CREATE TABLE transactions_new (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  platform_id INTEGER NOT NULL REFERENCES platforms(id),
  symbol      TEXT    NOT NULL,
  type        TEXT    NOT NULL CHECK (type IN ('BUY', 'SELL', 'DIVIDEND', 'EQUITY_AWARD')),
  trade_date  TEXT    NOT NULL,
  quantity    REAL    NOT NULL CHECK (quantity > 0),
  price       REAL    NOT NULL CHECK (price >= 0),
  fee         REAL    NOT NULL DEFAULT 0 CHECK (fee >= 0),
  note        TEXT,
  created_at  TEXT    NOT NULL,
  updated_at  TEXT    NOT NULL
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
