-- 现金分红：transactions.type 增加 'DIVIDEND'
--
-- SQLite 不能 ALTER 掉一个 CHECK 约束，只能重建表再搬数据。
-- transactions 没有被任何表外键引用，所以 DROP + RENAME 是安全的；
-- AUTOINCREMENT 的 sqlite_sequence 记录会跟着 RENAME 一起改名，id 不会回退。
--
-- 分红复用已有字段，不新增列：
--   quantity = 除权日持股数
--   price    = 每股股息（含税）
--   fee      = 预扣税（美股对非美国居民通常预扣 30%）
-- 于是「股息总额 = quantity × price」「税后到手 = quantity × price − fee」，
-- 含税/税后两个口径都能还原，不需要额外的 gross_amount / tax 字段。

CREATE TABLE transactions_new (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  platform_id INTEGER NOT NULL REFERENCES platforms(id),
  symbol      TEXT    NOT NULL,
  type        TEXT    NOT NULL CHECK (type IN ('BUY', 'SELL', 'DIVIDEND')),
  trade_date  TEXT    NOT NULL,                      -- YYYY-MM-DD，分红时为除权日
  quantity    REAL    NOT NULL CHECK (quantity > 0), -- 支持碎股
  price       REAL    NOT NULL CHECK (price >= 0),   -- 每股成交价 / 每股股息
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

-- 索引随旧表一起被 DROP 掉了，要重建
CREATE INDEX IF NOT EXISTS idx_tx_symbol      ON transactions(symbol);
CREATE INDEX IF NOT EXISTS idx_tx_platform    ON transactions(platform_id);
CREATE INDEX IF NOT EXISTS idx_tx_trade_date  ON transactions(trade_date);
