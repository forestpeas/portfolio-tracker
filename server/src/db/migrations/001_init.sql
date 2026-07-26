-- 初始建表：平台、标的、交易流水、行情缓存
-- 设计原则：只落地「事实」（流水），持仓等派生数据一律实时计算。

CREATE TABLE IF NOT EXISTS platforms (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  name        TEXT    NOT NULL UNIQUE,
  note        TEXT,
  sort_order  INTEGER NOT NULL DEFAULT 0,
  created_at  TEXT    NOT NULL
);

-- 标的元信息缓存，首次录入时从行情源拉一次，避免每次展示都要请求
CREATE TABLE IF NOT EXISTS instruments (
  symbol      TEXT PRIMARY KEY,
  name        TEXT,
  exchange    TEXT,
  currency    TEXT NOT NULL DEFAULT 'USD',
  updated_at  TEXT NOT NULL
);

-- 交易流水。当前只有 BUY / SELL；将来的 DIVIDEND / SPLIT 等直接扩展 CHECK 取值即可。
CREATE TABLE IF NOT EXISTS transactions (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  platform_id INTEGER NOT NULL REFERENCES platforms(id),
  symbol      TEXT    NOT NULL,
  type        TEXT    NOT NULL CHECK (type IN ('BUY', 'SELL')),
  trade_date  TEXT    NOT NULL,                      -- YYYY-MM-DD
  quantity    REAL    NOT NULL CHECK (quantity > 0), -- 支持碎股
  price       REAL    NOT NULL CHECK (price >= 0),   -- 每股成交价
  fee         REAL    NOT NULL DEFAULT 0 CHECK (fee >= 0),
  note        TEXT,
  created_at  TEXT    NOT NULL,
  updated_at  TEXT    NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_tx_symbol      ON transactions(symbol);
CREATE INDEX IF NOT EXISTS idx_tx_platform    ON transactions(platform_id);
CREATE INDEX IF NOT EXISTS idx_tx_trade_date  ON transactions(trade_date);

-- 行情缓存，每标的一行。manual_price 非空时始终优先于抓取价。
CREATE TABLE IF NOT EXISTS quotes (
  symbol        TEXT PRIMARY KEY,
  price         REAL,
  prev_close    REAL,
  market_time   TEXT,
  fetched_at    TEXT,
  source        TEXT,
  manual_price  REAL,
  manual_set_at TEXT
);
