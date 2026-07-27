---
target: 总览页
total_score: 20
max_score: 40
na_heuristics: 
p0_count: 2
p1_count: 4
timestamp: 2026-07-26T13-53-01Z
slug: web-src-pages-dashboard-tsx
---
# UX 评审：总览页

Target: web/src/pages/Dashboard.tsx · Mode: Operate
Method: dual-agent (A: acf55c3ed61db522c · B: ac63f586c3f21e282)
Nielsen 20/40 — Acceptable（下沿）· 认知负荷 5/8 不合格 — critical
限制：无浏览器自动化，像素数字为盒模型推算。

## 判定
品类通用底盘 + 产品特有装饰。差异化能力（跨平台合并、三条收益线、流水可追溯）未进入主视觉层级。PRODUCT.md 声明主任务是「深入分析持仓结构」，当前页面只支持「扫一眼总盈亏」。

## Nielsen
状态可见 2 / 匹配现实 3 / 用户控制 2 / 一致性 2 / 错误预防 1 / 识别优于回忆 2 / 灵活高效 1 / 美学极简 3 / 错误恢复 2 / 帮助文档 2 = 20/40

## P0
1. 表格答不了核心问题：无排序（服务端写死 aggregate.ts:115 市值 desc）；Holding.totalReturn 已算(aggregate.ts:95)已传(types.ts:110 / web types.ts:58)但 web/src 零处渲染；开仓标的无已实现列。
2. 行展开鼠标专用：Dashboard.tsx:323 无 tabIndex/role/onKeyDown/aria-expanded，键盘完全不可达；th 无 scope；子行 colSpan={2} (L463) 使已实现错位到今日/占比表头下；L455 裸 td。

## P1
3. 分红用 pnlClass 涂红绿（Dashboard.tsx:148/409/460, Platforms.tsx:124），违反 PRODUCT.md 与 REQUIREMENTS §7；配色开关上线后会集体变绿。
4. 对比度：--accent-fg on --accent 夜间 3.20（.btn--primary + .skip-link）；#fff on --up 3.53（.btn--danger-solid）；.cell-sub opacity .8 六组合中五组 3.64–3.99；.link-btn 下划线 1.59/1.52（非文本 3:1）；--up on --tint-up 4.40/4.41。styles.css:25 的 --text-faint ≥4.5:1 注释在其点名表面成立，但 --bg-hover(4.47)/--bg-active 上破。
5. stat-grid auto-fit minmax(190px) 在 1440px 得 6 轨，第 7 张总回报孤立第二行；核心等式仅以 12px caption 出现。
6. 表格零响应式：全 nowrap，min-content ≈1012px；288px 侧栏撑到 1060px 断点，存在 1152px 比 1024px 更挤的反向区间。

## P2
占比迷你条无共同基线（flex-end）+ Math.max(2,…) 地板 → 长度不可比；侧栏丢弃 PlatformBreakdown 7 字段中 5 个；refresh() 未 await reload() 先报成功（L40-50）；formatPct 大值输出 1e+23%，formatPrice `$-1.00` 与 formatMoney `-$1.00` 同表相邻；空状态 [].every() 恒真（L241）；saveManualPrice 接受 0（L52-66）；无目标达 44×44，.link-btn 20.5px。

## P3
detect.mjs 唯一命中 styles.css:1226 .bar-row__fill transition:width，真阳性但影响极小；表格无 caption。

## 交叉结果
一致命中：键盘不可达、分红配色、无排序。
检测器独有：全部对比度数值、44×44、格式化不一致、1152px 反向区间。
假安全：detect.mjs 按组件文件跑返回 [] exit 0，按 web/src 目录跑才报 1 条——视觉层在共享 styles.css，必须按目录跑。
反向确认：prefers-reduced-motion 四动画全覆盖；styles.css:25 注释在其范围内成立。两处不用动。
