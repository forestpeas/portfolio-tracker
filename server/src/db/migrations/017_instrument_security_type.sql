ALTER TABLE instruments ADD COLUMN security_type TEXT
  CHECK (security_type IN ('STOCK', 'ETF'));
