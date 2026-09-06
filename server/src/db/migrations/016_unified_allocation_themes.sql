-- 将已有主题成员保留下来，兼容用户提前创建同名主题的情况。
UPDATE asset_themes SET name = '加密生态'
WHERE builtin = 1 AND name = '加密与区块链'
  AND NOT EXISTS (SELECT 1 FROM asset_themes WHERE name = '加密生态');
INSERT OR IGNORE INTO asset_themes (name, builtin) VALUES ('加密生态', 1), ('现金仓位', 1);
UPDATE asset_themes SET builtin = 1 WHERE name IN ('加密生态', '现金仓位');
INSERT OR IGNORE INTO asset_theme_members (asset_id, theme_id)
SELECT m.asset_id, target.id
FROM asset_theme_members m
JOIN asset_themes old ON old.id = m.theme_id AND old.builtin = 1 AND old.name = '加密与区块链'
JOIN asset_themes target ON target.name = '加密生态';
DELETE FROM asset_themes WHERE builtin = 1 AND name = '加密与区块链';

CREATE TEMP TABLE allocation_sector_labels (sector TEXT PRIMARY KEY, label TEXT NOT NULL);
INSERT INTO allocation_sector_labels (sector, label) VALUES
  ('Technology', '科技'), ('Finance', '金融'), ('Financials', '金融'),
  ('Healthcare', '医疗健康'), ('Health Care', '医疗健康'), ('Energy', '能源'),
  ('Utilities', '公用事业'), ('Consumer Discretionary', '可选消费'),
  ('Consumer Staples', '必需消费'), ('Consumer Cyclical', '周期消费'),
  ('Consumer Defensive', '防御消费'), ('Industrials', '工业'),
  ('Basic Materials', '基础材料'), ('Materials', '原材料'), ('Real Estate', '房地产'),
  ('Communication Services', '通信服务'), ('Telecommunications', '电信'),
  ('Consumer Services', '消费服务'), ('Capital Goods', '资本品'), ('Miscellaneous', '其他');
INSERT OR IGNORE INTO asset_themes (name, builtin)
SELECT DISTINCT label, 1 FROM allocation_sector_labels;
INSERT OR IGNORE INTO asset_themes (name, builtin)
SELECT DISTINCT COALESCE(labels.label, cache.sector), 1
FROM asset_industry_cache cache
LEFT JOIN allocation_sector_labels labels ON labels.sector = cache.sector
WHERE cache.sector IS NOT NULL;
UPDATE asset_themes SET builtin = 1
WHERE name IN (
  SELECT label FROM allocation_sector_labels
  UNION
  SELECT COALESCE(labels.label, cache.sector)
  FROM asset_industry_cache cache
  LEFT JOIN allocation_sector_labels labels ON labels.sector = cache.sector
  WHERE cache.sector IS NOT NULL
);

-- 旧手动行业转换为主题；手动主题及手动清空始终优先。
INSERT OR IGNORE INTO asset_themes (name)
SELECT DISTINCT COALESCE(labels.label, c.industry)
FROM asset_classifications c
LEFT JOIN allocation_sector_labels labels ON labels.sector = c.industry
WHERE c.industry_mode = 'MANUAL' AND c.industry IS NOT NULL AND c.themes_mode = 'AUTO';
INSERT OR IGNORE INTO asset_theme_members (asset_id, theme_id)
SELECT c.asset_id, theme.id
FROM asset_classifications c
LEFT JOIN allocation_sector_labels labels ON labels.sector = c.industry
JOIN asset_themes theme ON theme.name = COALESCE(labels.label, c.industry)
WHERE c.industry_mode = 'MANUAL' AND c.themes_mode = 'AUTO';
UPDATE asset_classifications SET themes_mode = 'MANUAL'
WHERE industry_mode = 'MANUAL' AND themes_mode = 'AUTO';
DROP TABLE allocation_sector_labels;
