# Portfolio Tracker

[English](README.en.md) · [简体中文](README.md)

See stock holdings scattered across multiple brokerages in one place. Runs locally; your data stays on your own machine.

- **Merges across brokers** — the same ticker held at different brokers is combined automatically, with a correctly weighted cost basis
- **Transaction-driven** — you record only transactions; positions and P&L are computed on the fly. Edit a historical record and every number updates
- **Total return in three lines** — unrealized + realized + dividends, with dividends never netted against cost basis
- **Real rate of return** — XIRR (annualized, discounted by day), simple return, and TWR side by side
- **Single-leg options** — long and short, with open/close direction always explicit, plus covered-call / cash-secured-put coverage status
- **Daily NAV snapshots** — a return curve benchmarked against SPY / QQQ, and five fixed period returns
- **Crypto** — its own page: hand-recorded holding snapshots plus deposits and withdrawals, with no cost basis and no per-trade ledger
- **Automatic quotes** — live prices are fetched for you, and you can always override a price by hand
- **One file of data** — a single SQLite file; copy it and you have a complete backup

Current scope: US equities, USD. Transactions cover buy / sell / cash dividend / vested equity award / split / single-leg options; cash flows cover deposit / withdrawal / interest / account fee; crypto uses a separate snapshot-based ledger. Explicitly out of scope: multiple users, cloud sync, broker API integration, and placing orders.

![Dashboard](docs/screenshots/dashboard.png)

![Analysis](docs/screenshots/analysis.png)

---

## Quick start

Requires **Node 22 or later**.

```bash
npm install
npm run dev
```

Open http://localhost:5173 . The first run creates the database and applies migrations automatically; the data file lives at `data/portfolio.db`.

To see what it looks like with data in it, start against the demo database (needs `MASSIVE_API_KEY` and a network connection):

```bash
npm run seed:demo    # rebuild data/demo.db
npm run dev:demo     # start against demo data; the real database is untouched
```

Production mode serves the API and the frontend from a single process — convenient if you keep it running all the time:

```bash
npm run build && npm start   # http://localhost:5174
```

---

## Commands

| Command | What it does |
|---|---|
| `npm run dev` | Starts the backend (5174) and the frontend dev server (5173, with HMR) together |
| `npm run dev:server` / `npm run dev:web` | Start just one of them |
| `npm run dev:demo` | Start against demo data; your real holdings are untouched |
| `npm run seed:demo` | Rebuild the demo database `data/demo.db` |
| `npm run import` | Import a broker CSV export (see "Importing broker transactions") |
| `npm run build` / `npm start` | Build / production mode, single process |
| `npm test` / `npm run typecheck` | Unit tests / type-check |

Environment variables:

- `PORT` — backend port, defaults to `5174`
- `PORTFOLIO_DB` — path to the data file, defaults to `<repo root>/data/portfolio.db`
- `MASSIVE_API_KEY` — Massive API key, used for historical option bars and split-coverage verification (`POLYGON_API_KEY` is a legacy alias)

For development, copy `.env.example` to `.env` in the repo root. `.env` is gitignored, and an environment variable already set in your OS takes precedence over the file.

Without Massive credentials the system will **not** substitute trade cost, current price, or 0 for a historical option price — gaps are reported honestly under valuation issues on the Analysis page. Once credentials are in place, call `POST /api/snapshots/rebuild` to re-fetch.

---

## Things that aren't obvious

Most of the UI explains itself. These are the parts that trip people up:

**Create platforms before recording anything.** Each platform has an account type: a negative balance on a **cash account** means deposits are missing, so you're prompted to backfill and that balance is excluded from total assets; negative cash on a **margin account** is broker margin, counted as a real liability against net assets.

**Splits and options have their own entry points**, not a value in the "New transaction" type dropdown — they have no platform or no price, and folding them in would make half the form disappear. A split takes only effective date / ticker / ratio; the backend finds every platform holding the ticker and writes one entry each. The ratio is "one share becomes how many" — a 4:1 split is `4`, a 1:10 reverse split is `0.1` — and **getting it backwards raises no error**, so check the direction against the sentence the form spells out below it.

**Option direction must be explicit.** "Buy" is ambiguous (opening a long and covering a short have opposite math), so the only choices are buy to open / sell to close / sell to open / buy to close. Quantity is in contracts, with a 100× multiplier.

**Until a deposit is recorded, the whole cash ledger is treated as nonexistent.** The "balance" derivable from trades alone is just net trade flow (a large negative number if you've only ever bought), so it counts as 0 toward total assets, the headline number stays "Market value", and XIRR reads "Awaiting deposits".

**Numbers that can't be computed show the reason, not `—`.** XIRR and TWR each have several distinct failure modes (no snapshots yet, missing quotes, a gap spanning a deposit, a non-positive starting NAV, a rebuild in progress…). They call for completely different actions, and a single placeholder would leave you guessing.

**Crypto is a separate ledger and is never merged with stocks.** It records no individual trades — only snapshots of "how much of each coin I hold right now" plus deposits and withdrawals. There is no cost basis, hence no realized/unrealized split, and exactly one return metric: `(current total assets − net contribution) ÷ net contribution`. Total assets on the Dashboard excludes crypto. The latest snapshot is valued at live prices; earlier ones are valued at **the prices captured when they were recorded** and stored — this system does not fetch historical crypto quotes, so once those are deleted they can't be recovered.

Code and tests define current behavior and calculations; explain important design decisions in self-contained code comments. Possible future work is in the [short backlog](docs/ROADMAP.md). The [old requirements](docs/archive/REQUIREMENTS.md) (Chinese) are historical reference and are no longer updated with feature changes.

---

## Importing broker transactions

Broker CSV exports can be imported directly. **Charles Schwab** is supported today; detection is based on the file header rather than the filename.

Schwab `Sell to Open` rows use standard OCC option symbols and are recorded as short openings. `Margin Interest` debits are recorded as fees.

```bash
# Preview first; nothing is written
npm run import -- "E:/investments/Schwab/txns.csv" -- --platform Schwab

# Once it looks right, add --yes to actually write
npm run import -- "E:/investments/Schwab/txns.csv" -- --platform Schwab --yes --accept-estimated-dividends
```

The platform must **already exist on the "Platforms" page** — the script won't create one, and the platform name is what every subsequent number is attributed to.

Three things worth knowing:

- **Every import prints a reconciliation** (the broker's Amount column total vs. this system recomputing from `quantity × price`). A difference under $1 is the broker's whole-amount rounding; over $1 gets an explicit warning and usually means a record wasn't mapped
- **Re-importing is safe** — rows are deduplicated by `(platform, ticker, date, type, quantity, price)`. The flip side is that two genuine trades on the same day at the same price and quantity look like duplicates, so the script lists every skipped row for you to eyeball
- **Rows that couldn't be translated are all listed** rather than silently dropped. Dividends need review: Schwab's CSV gives only the pay date and total, so the share count is derived by replay — which is why non-interactive writes additionally require `--accept-estimated-dividends`

To add a broker, write an adapter under [server/src/services/import/](server/src/services/import/) modeled on `schwab.ts` and add it to the array in `registry.ts`. Parsing is a pure function and can be tested without a database.

---

## Project layout

```
portfolio-tracker/
├── docs/                    # short backlog, historical archives, and screenshots
├── data/                    # SQLite data files (gitignored): portfolio.db real, demo.db demo
├── scripts/                 # dev orchestration, import CLI, demo data seed
├── server/src/
│   ├── db/                  # connection and migrations (the only place the driver is touched)
│   ├── domain/              # pure math: positions, returns, options, snapshot performance, crypto valuation. No IO
│   ├── repo/                # table reads and writes
│   ├── services/            # quotes, historical quotes, corporate actions, snapshots, crypto, broker CSV adapters
│   └── routes/              # HTTP endpoints
└── web/src/                 # api / components / hooks / pages / styles.css / theme.ts
```

Stack: Node 22, Express 4 + TypeScript, SQLite via `better-sqlite3` (WAL mode), Vite + React 18 + react-router with plain CSS and no UI framework, organized as npm workspaces (`server` + `web`).

A few working conventions:

- **The core logic is pure functions** that touch neither the database nor the network: [positions.ts](server/src/domain/positions.ts) (transactions → positions), [returns.ts](server/src/domain/returns.ts) (cash ledger and XIRR), [options.ts](server/src/domain/options.ts), [performance.ts](server/src/domain/performance.ts), [crypto.ts](server/src/domain/crypto.ts). Change definitions here first, get the tests passing, then wire it up
- **All database access is confined to** [server/src/db/index.ts](server/src/db/index.ts); swapping drivers means changing that one file
- **To change the schema**, add a SQL file with a sequence number higher than the existing migrations under `server/src/db/migrations/`; they run in filename order at startup. SQLite can't alter a CHECK constraint, so rebuild the table as [002_dividend.sql](server/src/db/migrations/002_dividend.sql) does — and note that rebuilding drops the indexes, which must be recreated in the same file
- **Every color goes through a token** at the top of [web/src/styles.css](web/src/styles.css); the two themes are the same tokens with different values. Never hardcode a color in a style rule, or the other theme will break
- **Demo data is generated by a script** ([scripts/seed-demo.mts](scripts/seed-demo.mts)) rather than a checked-in `.db`, with dates relative to today and quotes fetched live, so it doesn't rot over time

---

## Data and backups

Backing up means copying the whole `data/` directory. SQLite runs in WAL mode, so **either stop the service before copying, or copy the `-wal` and `-shm` files along with it** — while the service is running, the `.db` file itself may be only a few KB with everything still in the `-wal`, and copying it alone yields an empty database.

No holdings data ever leaves your computer. The only outbound requests are quote fetches, and they contain nothing but ticker and coin symbols (no OCC option symbols, quantities, cost data, holding snapshots, or deposit and withdrawal amounts). The server listens on `localhost` only.

**If the schema drifts.** Switching back and forth between branches that each carry their own migrations can leave the database in a state no set of migration files would produce: one branch's table structure stays behind, and its filenames stay in `_migrations`. The runner only checks filenames, so neither is corrected automatically and nothing reports an error.

```bash
npx tsx scripts/rebuild-db.mts          # dry run: list the differences, write nothing
npx tsx scripts/rebuild-db.mts --yes    # actually rebuild
```

It builds a fresh database from the migration files, moves the data across, and discards the old shell; afterwards `_migrations` matches the migrations directory exactly. **Stop `npm run dev` first** — a database held open can't be renamed, and the script refuses to run. The original is backed up to `portfolio-before-rebuild-<date>.db` first, and the run aborts leaving it untouched if the row-count or foreign-key checks don't pass.

---

## FAQ

**Port already in use** — on Windows: `netstat -ano | findstr :5174`, then `taskkill /PID <pid> /F`.

**Every page 500s, but the server looks fine** — on Windows this is often IPv6 taking the port: the backend listens on `127.0.0.1` while the browser resolves `localhost` to `::1`. Swap `localhost` for `127.0.0.1` in the address bar.

**`better-sqlite3` fails to install** — it's a native module; Node 22 + Windows x64 has official prebuilt binaries. If it hangs, check that your Node version is ≥ 22.

**Quotes aren't loading** — the sources are public unofficial endpoints and can break temporarily. Try "Refresh quotes" first; failing that, override the price by hand, or add a source to the `SOURCES` array in `server/src/services/quote-sources.ts`. Crypto uses a separate `crypto-quote-sources.ts` — don't add coin sources to the stock array, since symbols like `SOL` and `LINK` belong to different companies on the stock market.

**Numbers don't match my broker after an import** — start with the reconciliation line printed during the import. If share counts are off, the export is usually missing earlier trades; import the full-history file too (duplicates are skipped automatically).

**Can demo data get mixed into my real data?** — no: `npm run dev` only ever reads `data/portfolio.db` and `npm run dev:demo` only ever reads `data/demo.db`; each process knows only its own.
