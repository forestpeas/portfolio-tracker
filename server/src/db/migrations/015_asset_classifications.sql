-- 仅持久化分类事实与行业来源缓存；金额和占比随持仓实时派生。
CREATE TABLE asset_classifications (
  asset_id TEXT PRIMARY KEY,
  industry_mode TEXT NOT NULL DEFAULT 'AUTO' CHECK (industry_mode IN ('AUTO', 'MANUAL')),
  industry TEXT,
  themes_mode TEXT NOT NULL DEFAULT 'AUTO' CHECK (themes_mode IN ('AUTO', 'MANUAL')),
  stablecoin_mode TEXT NOT NULL DEFAULT 'AUTO' CHECK (stablecoin_mode IN ('AUTO', 'MANUAL')),
  stablecoin INTEGER NOT NULL DEFAULT 0 CHECK (stablecoin IN (0, 1))
);
CREATE TABLE asset_industry_cache (
  symbol TEXT PRIMARY KEY,
  sector TEXT,
  fetched_at TEXT,
  attempted_at TEXT NOT NULL
);
CREATE TABLE asset_themes (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL UNIQUE COLLATE NOCASE,
  builtin INTEGER NOT NULL DEFAULT 0 CHECK (builtin IN (0, 1))
);
INSERT INTO asset_themes (name, builtin) VALUES ('加密与区块链', 1);
CREATE TABLE asset_theme_members (
  asset_id TEXT NOT NULL REFERENCES asset_classifications(asset_id) ON DELETE CASCADE,
  theme_id INTEGER NOT NULL REFERENCES asset_themes(id) ON DELETE CASCADE,
  PRIMARY KEY (asset_id, theme_id)
);
