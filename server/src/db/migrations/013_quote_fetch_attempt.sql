-- 只记录成功时间的话，抓不到价的标的每次请求都会重抓一遍：fetched_at 停在上一次
-- 成功的时刻，永远算不新鲜。单独记下最近一次尝试，才能让失败也享受同样的静默期。
ALTER TABLE quotes ADD COLUMN last_attempt_at TEXT;
