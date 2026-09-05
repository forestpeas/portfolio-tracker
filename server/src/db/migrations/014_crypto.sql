-- 加密货币模块。四张表全部独立，不与股票的 instruments / transactions / quotes 共用。
--
-- 为什么不复用股票那一套：股票的持仓是从每一笔买卖重放出来的，为的是「和券商 App
-- 对得上、对不上能追溯到哪一笔」。加密这边不需要成本核算，用户想知道的只是「这堆币
-- 现在值多少、比投进去的钱多了多少」，逐笔成交和加权成本是在逼他维护自己不关心的东西。
--
-- 独立建表还顺手绕开了一个撞车面：SOL 既是 Solana 也是 Emeren Group（美股），LINK 既是
-- Chainlink 也是 Interlink Electronics。共用以 symbol 为主键的表就必须给币加 -USD 后缀，
-- 否则两个持仓会并成一个、两条行情会互相覆盖。这里的表只装币，裸符号不会撞上任何东西。

-- 法币层面的净投入变化。币换币（USDT 换 BTC）不记这里——那不改变总资产，
-- 只改变持仓构成，属于快照要反映的事。
--
-- 出金必须记，不能只记入金：投入 1000 翻倍到 2000 后提走 1500，只按「入过 1000」算
-- 会显示 (500−1000)/1000 = −50%，明明已经回本却报大亏。净投入 = 入金 − 出金。
--
-- amount 恒为正，方向由 type 决定，与股票模块 cash_flows 同一套约定。
CREATE TABLE IF NOT EXISTS crypto_cash_flows (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  type       TEXT    NOT NULL CHECK (type IN ('DEPOSIT', 'WITHDRAW')),
  amount     REAL    NOT NULL CHECK (amount > 0),
  date       TEXT    NOT NULL,                     -- YYYY-MM-DD
  note       TEXT,
  created_at TEXT    NOT NULL,
  updated_at TEXT    NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_crypto_cash_date ON crypto_cash_flows(date);

-- 持仓快照：用户直接维护的「此刻我有多少个币」，不是从流水重放出来的派生量。
-- 同一天只能有一份，重复创建按更新处理——同日两份快照没有先后可言，
-- 谁代表「当天的持仓」会变成一个无解的问题。
CREATE TABLE IF NOT EXISTS crypto_snapshots (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  date       TEXT    NOT NULL UNIQUE,              -- YYYY-MM-DD
  note       TEXT,
  created_at TEXT    NOT NULL,
  updated_at TEXT    NOT NULL
);

-- 快照里的各币种持有量。
--
-- frozen_price 是全模块唯一一处落库的派生数据，与「只存事实、不存结论」有意偏离。
-- 偏离的理由是它根本不可重算：股票有完整成交流水可以随时重放，加密这边不抓历史行情，
-- 「三个月前那天 BTC 多少钱」过后就无从得知，不在记录那一刻存住就永远丢了。
-- 当时也没取到价的币种存 NULL——按 0 记会让历史总值显示得比实际更少。
--
-- 主键带 symbol，同一快照内一个币种只能出现一次。
CREATE TABLE IF NOT EXISTS crypto_snapshot_holdings (
  snapshot_id  INTEGER NOT NULL REFERENCES crypto_snapshots(id) ON DELETE CASCADE,
  symbol       TEXT    NOT NULL,                   -- 裸币种符号，如 BTC，不带 -USD
  quantity     REAL    NOT NULL CHECK (quantity >= 0),
  frozen_price REAL,                               -- 记录当时的单价，NULL 表示当时也没取到
  PRIMARY KEY (snapshot_id, symbol)
);

-- 加密行情缓存，每币种一行。manual_price 非空时始终优先于抓取价。
--
-- 与股票的 quotes 分表，不只是为了躲开 SOL / LINK 的代码撞车：两边的取价链路完全不同，
-- 加密以 CNBC 为主、Binance 补充其平台资产；Nasdaq 对币种一律返回「Symbol not exists」。
--
-- name 直接存在这里，不另建 instruments：加密没有交易所、没有 multiplier、没有到期日，
-- 一张只有 symbol 和 name 两列的元信息表不值得存在。
CREATE TABLE IF NOT EXISTS crypto_quotes (
  symbol          TEXT PRIMARY KEY,
  name            TEXT,
  price           REAL,
  prev_close      REAL,
  market_time     TEXT,
  fetched_at      TEXT,
  last_attempt_at TEXT,
  source          TEXT,
  manual_price    REAL,
  manual_set_at   TEXT
);
