-- 现金流水：记录「钱进出账户本身」的动作
--
-- 这张表只记四类现金变动，都是买卖之外的：
--   DEPOSIT  入金      +   从银行转进券商
--   WITHDRAW 出金      −   从券商转回银行
--   INTEREST 利息收入  +   闲置资金利息、货币基金收益
--   FEE      账户费用  −   平台月费、汇款手续费等与单笔交易无关的支出
--
-- 买入支出、卖出收入、分红到手同样会动现金，但**不**记在这里——
-- 它们已经在 transactions 里了，再记一遍就是双算。现金余额由两张表一起重放得出：
--   现金 = 入金 − 出金 + 利息 − 费用 − 买入支出 + 卖出收入 + 分红到手
-- 见 domain/returns.ts。余额本身不落库，符合「只存事实、不存结论」。
--
-- amount 一律为正数，方向由 type 决定，与 transactions 的 quantity 同一套约定。
-- 允许「负的出金」会让同一件事有两种记法，对账时先要统一口径才敢加总。

CREATE TABLE IF NOT EXISTS cash_flows (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  platform_id INTEGER NOT NULL REFERENCES platforms(id),
  type        TEXT    NOT NULL CHECK (type IN ('DEPOSIT', 'WITHDRAW', 'INTEREST', 'FEE')),
  amount      REAL    NOT NULL CHECK (amount > 0),
  date        TEXT    NOT NULL,                       -- YYYY-MM-DD
  note        TEXT,
  created_at  TEXT    NOT NULL,
  updated_at  TEXT    NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_cash_platform ON cash_flows(platform_id);
CREATE INDEX IF NOT EXISTS idx_cash_date     ON cash_flows(date);
