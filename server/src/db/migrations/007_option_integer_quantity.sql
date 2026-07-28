-- 标准美股期权不能交易碎片合约。仓储会先登记 instruments，因此应用写入和
-- 直接 SQL 都在这里得到同一条数据约束。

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
