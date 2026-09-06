import assert from 'node:assert/strict'
import fs from 'node:fs'
import { test } from 'node:test'
import Database from 'better-sqlite3'

test('统一主题迁移保留手动主题和清空，转换旧行业且处理同名加密生态', () => {
  const db = new Database(':memory:')
  db.pragma('foreign_keys = ON')
  try {
    db.exec(fs.readFileSync(new URL('../src/db/migrations/015_asset_classifications.sql', import.meta.url), 'utf8'))
    db.exec(`
      INSERT INTO asset_themes (name) VALUES ('加密生态'), ('长期配置'), ('科技'), ('新来源行业');
      INSERT INTO asset_classifications (asset_id, industry_mode, industry, themes_mode) VALUES
        ('STOCK:A', 'MANUAL', 'Technology', 'AUTO'),
        ('STOCK:B', 'MANUAL', 'Finance', 'MANUAL'),
        ('STOCK:C', 'MANUAL', NULL, 'AUTO'),
        ('STOCK:D', 'MANUAL', 'Finance', 'MANUAL'),
        ('STOCK:E', 'MANUAL', '自选行业', 'AUTO'),
        ('STOCK:MSTR', 'AUTO', NULL, 'MANUAL'),
        ('STOCK:F', 'AUTO', NULL, 'MANUAL');
      INSERT INTO asset_theme_members (asset_id, theme_id) VALUES ('STOCK:B', 3), ('STOCK:MSTR', 1), ('STOCK:F', 4);
      INSERT INTO asset_industry_cache (symbol, sector, attempted_at) VALUES ('F', '新来源行业', '2026-09-01');
    `)
    db.exec(fs.readFileSync(new URL('../src/db/migrations/016_unified_allocation_themes.sql', import.meta.url), 'utf8'))
    const names = (id: string) => (db.prepare('SELECT name FROM asset_theme_members m JOIN asset_themes t ON t.id = m.theme_id WHERE asset_id = ?').all(id) as { name: string }[]).map((t) => t.name)
    assert.deepEqual(names('STOCK:A'), ['科技'])
    assert.deepEqual(names('STOCK:B'), ['长期配置'])
    assert.deepEqual(names('STOCK:C'), [])
    assert.deepEqual(names('STOCK:D'), [])
    assert.deepEqual(names('STOCK:E'), ['自选行业'])
    assert.deepEqual(names('STOCK:MSTR'), ['加密生态'])
    assert.deepEqual(names('STOCK:F'), ['科技'])
    assert.equal((db.prepare("SELECT themes_mode FROM asset_classifications WHERE asset_id = 'STOCK:C'").get() as { themes_mode: string }).themes_mode, 'MANUAL')
    assert.equal((db.prepare("SELECT builtin FROM asset_themes WHERE name = '加密生态'").get() as { builtin: number }).builtin, 1)
    assert.deepEqual(db.prepare("SELECT id, builtin FROM asset_themes WHERE name = '科技'").get(), { id: 4, builtin: 1 })
    assert.deepEqual(db.prepare("SELECT id, builtin FROM asset_themes WHERE name = '新来源行业'").get(), { id: 5, builtin: 1 })
    assert.equal(db.prepare("SELECT id FROM asset_themes WHERE name = '加密与区块链'").get(), undefined)
  } finally { db.close() }
})
