# 持仓管理

[简体中文](README.md) · [English](README.en.md)

把分散在多个券商平台的股票持仓统一到一处查看。本地运行，数据存在自己的电脑上。

- **跨平台合并** —— 同一只股票在不同券商的持仓自动合并，加权成本正确计算
- **流水驱动** —— 只记录流水，持仓和盈亏实时算出来。改一笔历史记录，所有数字自动更新
- **总回报分三条线** —— 浮动盈亏 + 已实现价差 + 累计分红，分红不冲减成本价
- **真实回报率** —— XIRR（按天贴现的年化）、简单收益率、TWR 三个口径并列
- **单腿期权** —— 买方卖方都支持，开平仓四个方向显式区分，含备兑与现金担保的覆盖状态
- **每日净值快照** —— 对标 SPY / QQQ 的收益曲线与五个固定区间收益
- **加密货币** —— 独立一页，手记持仓快照 + 出入金，不算成本不记逐笔流水
- **自动行情** —— 实时价自动抓取，也可以手动改价
- **单文件数据** —— 一个 SQLite 文件，复制走就是完整备份

当前范围：美股、USD。交易记买入 / 卖出 / 现金分红 / 已归属股权激励 / 拆股合股 / 单腿期权，资金记入金 / 出金 / 利息 / 账户费用；加密货币走另一套快照式记账。不做多用户、云同步、券商 API 直连和下单。

![总览页](docs/screenshots/dashboard.png)

![收益分析](docs/screenshots/analysis.png)

---

## 快速开始

需要 **Node 22 或更高版本**。

```bash
npm install
npm run dev
```

打开 http://localhost:5173 。首次运行会自动建库并执行迁移，数据文件在 `data/portfolio.db`。

想先看看长什么样，用演示数据启动（需要配好 `MASSIVE_API_KEY` 并联网）：

```bash
npm run seed:demo    # 重建 data/demo.db
npm run dev:demo     # 用演示数据启动，不碰真实库
```

生产模式是单进程同时提供 API 和前端，适合平时长期开着：

```bash
npm run build && npm start   # http://localhost:5174
```

---

## 命令

| 命令 | 说明 |
|---|---|
| `npm run dev` | 同时启动后端（5174）和前端 dev server（5173，带热更新） |
| `npm run dev:server` / `npm run dev:web` | 单独启动其中一个 |
| `npm run dev:demo` | 用演示数据启动，真实持仓不受影响 |
| `npm run seed:demo` | 重建演示数据库 `data/demo.db` |
| `npm run import` | 导入券商导出的 CSV（见「导入券商流水」） |
| `npm run build` / `npm start` | 构建 / 生产模式单进程 |
| `npm test` / `npm run typecheck` | 单元测试 / 类型检查 |

环境变量：

- `PORT` —— 后端端口，默认 `5174`
- `PORTFOLIO_DB` —— 数据文件路径，默认 `<仓库根目录>/data/portfolio.db`
- `MASSIVE_API_KEY` —— Massive 的 API key，用于期权历史日线与拆股覆盖验证（`POLYGON_API_KEY` 是兼容旧名）

开发环境可以复制 `.env.example` 为仓库根目录的 `.env`。`.env` 已被 Git 忽略；操作系统中已有的同名环境变量优先。

没有配置 Massive 凭据时，系统**不会**用成交成本、当前价或 0 去估算历史期权价格——缺口会如实报在分析页的估值问题里。补配凭据后调用 `POST /api/snapshots/rebuild` 重新抓取。

---

## 几个不那么显然的地方

界面上大部分东西点开就懂，这里只记容易踩的：

**先建平台，再录流水。** 平台要选账户类型：**现金账户**的负余额被视为「入金没录全」，会提示补录且不计入总资产；**保证金账户**的负现金是券商融资，作为真实负债计入净资产。

**拆股和期权有独立入口**，不在「新增交易」的类型下拉里——它们没有平台或没有价格，塞进交易表单会让半张表单消失。拆股只填生效日 / 代码 / 比例，后端自动找出持有该标的的所有平台各记一笔。比例是「一股变几股」：4:1 拆股填 `4`，1:10 合股填 `0.1`，**填反了不会报错**，照着表单下方那句翻译核一遍方向。

**期权的开平仓方向必须显式选。** 「买入」有歧义（开多头还是回补空头，两者算法完全相反），所以只有买入开仓 / 卖出平仓 / 卖出开仓 / 买入平仓四个选项。数量单位是张，乘数 100。

**没录过任何入金时，现金账本整个按不存在处理。** 这时算出来的「余额」只是买卖净额（只买不卖是个大负数），所以按 0 计入总资产，顶部的大数仍叫「总市值」，XIRR 显示「待录入金」。

**算不出来的数字显示原因，不显示 `—`。** XIRR 和 TWR 各有几种算不出的情形（缺快照、缺行情、缺口跨了入金、期初净值非正、后台正在重建……），要做的事完全不同，一个占位符会让人猜。

**加密货币是另一本账，和股票不合并。** 它不记逐笔买卖，只记「现在各有多少个」的持仓快照和出入金；没有成本价，也就没有已实现/浮动盈亏的拆分，收益率只有一个口径：`(当前总资产 − 净投入) ÷ 净投入`。总览页的总资产不包含加密持仓。最新那份快照按实时价估值，更早的快照按**记录当时的价格**估值并存下来——本系统不抓加密历史行情，那个价格删了就补不回来。

当前行为与计算口径以代码和测试为准，重要设计理由写在相关代码的自解释注释中。可能要做的事项见 [待办](docs/ROADMAP.md)；[旧需求](docs/archive/REQUIREMENTS.md) 仅供历史参考，不再随功能更新。

---

## 导入券商流水

券商导出的 CSV 可以直接导入，目前支持**嘉信理财（Charles Schwab）**，识别靠表头不靠文件名。

嘉信的 `Sell to Open` 会转成标准 OCC 期权代码并记为卖出开仓。`Margin Interest` 扣款记为费用。

```bash
# 先预览，不写库
npm run import -- "E:/investments/Schwab/txns.csv" -- --platform 嘉信

# 确认无误后加 --yes 真正写入
npm run import -- "E:/investments/Schwab/txns.csv" -- --platform 嘉信 --yes --accept-estimated-dividends
```

平台要**先在「平台管理」页建好**，脚本不会自动创建——平台名是后面所有数字的归属依据。

三件事值得知道：

- **每次导入都打印对账**（券商 Amount 列合计 vs 本系统按 `股数 × 单价` 重算）。差额在 $1 以内是券商的整笔四舍五入，超过 $1 会明确警告，通常意味着有记录没被映射上
- **重复导入是安全的**，按 `(平台, 代码, 日期, 类型, 股数, 价格)` 去重。反过来说同一天同价同量的两笔真实交易会被误判成重复，脚本会把跳过的每一笔都列出来供核对
- **没能翻译的行全部列出**而不是静默丢弃。分红需要人工核对：嘉信 CSV 只给入账日和总额，持股数是脚本重放推导的，所以非交互式写入还要求显式加 `--accept-estimated-dividends`

要加一家新券商，在 [server/src/services/import/](server/src/services/import/) 下照着 `schwab.ts` 写一个适配器，再加进 `registry.ts` 的数组。解析是纯函数，可以脱离数据库单独测。

---

## 项目结构

```
portfolio-tracker/
├── docs/                    # 简要待办、历史归档与截图
├── data/                    # SQLite 数据文件（git 忽略）：portfolio.db 真实、demo.db 演示
├── scripts/                 # 开发编排、导入 CLI、演示数据种子
├── server/src/
│   ├── db/                  # 连接、迁移（唯一的数据库驱动依赖点）
│   ├── domain/              # 纯计算：持仓、收益率、期权、快照绩效、加密估值，无 IO
│   ├── repo/                # 表读写
│   ├── services/            # 行情、历史行情、公司行动、快照、加密、券商 CSV 适配
│   └── routes/              # HTTP 接口
└── web/src/                 # api / components / hooks / pages / styles.css / theme.ts
```

技术栈：Node 22、Express 4 + TypeScript、SQLite（`better-sqlite3`，WAL 模式）、Vite + React 18 + react-router，纯 CSS 不引 UI 框架，npm workspaces 组织（`server` + `web`）。

几条开发上的约定：

- **核心逻辑是纯函数**，不碰数据库不发请求：[positions.ts](server/src/domain/positions.ts)（流水 → 持仓）、[returns.ts](server/src/domain/returns.ts)（现金余额与 XIRR）、[options.ts](server/src/domain/options.ts)、[performance.ts](server/src/domain/performance.ts)、[crypto.ts](server/src/domain/crypto.ts)。改口径先改这里，测试跑得起来再谈接线
- **数据库操作全部收在** [server/src/db/index.ts](server/src/db/index.ts)，换驱动只改这一处
- **改表结构**在 `server/src/db/migrations/` 新建序号大于现有迁移的 SQL 文件，启动时按文件名顺序自动执行。SQLite 改不掉 CHECK 约束，遇到要改约束的照 [002_dividend.sql](server/src/db/migrations/002_dividend.sql) 那样重建表——重建后索引会一起没掉，要在同一个文件里补回来
- **颜色一律走 token**，都在 [web/src/styles.css](web/src/styles.css) 顶部，两套主题是同一组 token 的不同取值。新增颜色不要在样式里写死色值，否则换主题就会瞎掉
- **演示数据是脚本生成的**（[scripts/seed-demo.mts](scripts/seed-demo.mts)）而不是一个 `.db` 文件，日期相对今天算、行情实时抓，所以不会随时间腐坏

---

## 数据与备份

备份就是复制 `data/` 整个目录。SQLite 用了 WAL 模式，所以**要么先停止服务再复制，要么把 `-wal` 和 `-shm` 文件一起复制**——服务运行时 `.db` 本身可能只有几 KB，内容全在 `-wal` 里，单独复制会得到一个空库。

不会有任何持仓数据离开你的电脑。只有行情抓取会向外发请求，内容仅包含股票代码或币种代码（不含 OCC 期权代码、持仓数量、成本、持仓快照、出入金金额）。服务默认只监听 `localhost`。

**库结构漂移了怎么办。** 在各自带迁移的分支之间来回切换，可能让库停在一个任何迁移文件都产生不出来的状态：一个分支的表结构留在库里，`_migrations` 里也留着对方的文件名。迁移器只按文件名判断是否执行过，这两样都不会被自动纠正，也不会有任何东西报错。

```bash
npx tsx scripts/rebuild-db.mts          # 预演，列出差异，什么都不写
npx tsx scripts/rebuild-db.mts --yes    # 真的重建
```

做的事是拿干净的迁移文件生成一个新库、把数据搬过去、扔掉旧壳，结束后 `_migrations` 恰好等于迁移目录的内容。**先停掉 `npm run dev`**——库被占着换不了名，脚本会直接拒绝执行。原库会先备份成 `portfolio-before-rebuild-<日期>.db`，行数与外键校验不过就中止，原库不动。

---

## 常见问题

**端口被占用** —— Windows 上查占用：`netstat -ano | findstr :5174`，然后 `taskkill /PID <pid> /F`。

**页面全是 500，但服务看起来是好的** —— Windows 上可能是 IPv6 抢占了端口：后端监听在 `127.0.0.1`，而浏览器把 `localhost` 解析成了 `::1`。把地址栏里的 `localhost` 换成 `127.0.0.1` 试一下。

**`better-sqlite3` 安装失败** —— 原生模块，Node 22 + Windows x64 有官方预编译包。卡住先检查 Node 版本是否 ≥ 22。

**行情抓不到** —— 用的是公开的非官方接口，可能临时失效。先试试「刷新行情」，不行就手动改价顶一下，或者在 `server/src/services/quote-sources.ts` 的 `SOURCES` 数组里加一个源。加密货币走的是另一份 `crypto-quote-sources.ts`，别把币种源塞进股票那个数组——`SOL`、`LINK` 这些代码在股票市场上是另外的公司。

**导入后数字对不上券商** —— 先看导入时打印的对账行。持仓股数不对多半是导出文件缺了更早的买卖，把完整历史那份也导一遍（重复的会自动跳过）。

**演示数据和真实数据会混吗** —— 不会：`npm run dev` 只读 `data/portfolio.db`，`npm run dev:demo` 只读 `data/demo.db`，两个进程各认各的库。
