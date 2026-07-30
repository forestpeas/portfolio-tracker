-- 把早期的布尔能力升级为业务含义明确的账户类型。保留旧列只为兼容已经执行过
-- 010 的数据库；应用代码从本迁移起只读写 account_type。
ALTER TABLE platforms
ADD COLUMN account_type TEXT NOT NULL DEFAULT 'CASH'
CHECK (account_type IN ('CASH', 'MARGIN'));

UPDATE platforms
SET account_type = CASE WHEN allow_negative_cash = 1 THEN 'MARGIN' ELSE 'CASH' END;

DROP TRIGGER IF EXISTS daily_snapshots_platform_margin_update;

-- 修改账户类型会改变该平台自第一笔记录起的每日净值。
CREATE TRIGGER daily_snapshots_platform_account_type_update
AFTER UPDATE OF account_type ON platforms
WHEN OLD.account_type <> NEW.account_type
  AND EXISTS (
    SELECT 1 FROM transactions WHERE platform_id = NEW.id
    UNION ALL
    SELECT 1 FROM cash_flows WHERE platform_id = NEW.id
  )
BEGIN
  UPDATE snapshot_state SET
    revision = revision + 1,
    dirty_from = CASE
      WHEN dirty_from IS NULL OR (
        SELECT MIN(date) FROM (
          SELECT trade_date AS date FROM transactions WHERE platform_id = NEW.id
          UNION ALL
          SELECT date FROM cash_flows WHERE platform_id = NEW.id
        )
      ) < dirty_from THEN (
        SELECT MIN(date) FROM (
          SELECT trade_date AS date FROM transactions WHERE platform_id = NEW.id
          UNION ALL
          SELECT date FROM cash_flows WHERE platform_id = NEW.id
        )
      )
      ELSE dirty_from
    END
  WHERE id = 1;

  DELETE FROM daily_snapshots
  WHERE date >= (
    SELECT MIN(date) FROM (
      SELECT trade_date AS date FROM transactions WHERE platform_id = NEW.id
      UNION ALL
      SELECT date FROM cash_flows WHERE platform_id = NEW.id
    )
  );
END;
