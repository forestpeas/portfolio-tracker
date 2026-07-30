-- 融资账户允许现金余额为负。负数是券商融资负债，仍是可追溯的账户现金，
-- 不能像来源不明的普通现金支出一样把整本现金账标为不完整。
ALTER TABLE platforms
ADD COLUMN allow_negative_cash INTEGER NOT NULL DEFAULT 0
CHECK (allow_negative_cash IN (0, 1));

-- 修改账户现金口径会改变该平台自第一笔记录起的每日净值。
CREATE TRIGGER daily_snapshots_platform_margin_update
AFTER UPDATE OF allow_negative_cash ON platforms
WHEN OLD.allow_negative_cash <> NEW.allow_negative_cash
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
