# APEX_AI — API & Integration Specification

## 1. External Integrations

### 1.1 Delta Exchange India Testnet (DEMO Only)
- **REST Base URL:** `https://cdn-ind.testnet.deltaex.org` (production hosts explicitly rejected by `isAllowedTestnetUrl` with HTTP `403 ENVIRONMENT_MISMATCH`).
- **WebSocket URL:** `wss://socket-ind-pub.testnet.deltaex.org` (channels: `v2/ticker`, `l1_orderbook`, `l2_orderbook`, `all_trades`, `candlestick_*`).
- **Authentication:** HMAC-SHA256 prehash `METHOD + timestamp + path + queryString + body` sent in headers `api-key`, `timestamp`, `signature`.
- **Rate-Limit & Fault Hardening (`DeltaRestClient`):**
  - Semaphore concurrency cap: `4` concurrent requests.
  - In-flight `GET` request coalescing.
  - Short-TTL public `GET` cache (`/v2/products` 30s, `/v2/tickers` 2.5s, `/v2/tickers/*` 2s, `/v2/history/candles` 5s).
  - Exponential jittered backoff respecting `Retry-After` headers.
  - 30s circuit breaker after 5 consecutive `429`/`5xx` upstream errors.

### 1.2 Google Gemini API (`@google/genai` v2.32.0)
- **Model:** `gemini-4-hydrogen` (`src/backend/ai/geminiAnalyzer.ts`).
- **Security:** Server-side `GEMINI_API_KEY` only; never exposed to browser bundle.
- **Role:** Strictly `advisoryOnly: true` structured technical & microstructure analysis validated by `GeminiAnalysisOutputSchema`; deterministic `RiskEngine` retains veto authority.
- **Rate-Limit Protection:** 90s response cache, in-flight request deduplication, 2-attempt jittered retry, and 45s cooldown circuit breaker on `429` / `RESOURCE_EXHAUSTED`.

### 1.3 Firebase Authentication & Cloud Firestore
- **Project:** `hypnic-factor-nlcf1`, Database ID `ai-studio-a60b0458-a3e6-4a72-a226-d577a027b45b` (`firebase-applet-config.json`).
- **Usage:** Google Sign-In operator authentication on client; Bearer ID token verification on backend (`requireOperatorAuth`) scoping vaults, orders, risk updates, and autonomous engine actions per `uid`.

### 1.4 Live Backend WebSocket (`/ws`)
- Attached to port `3000` (`httpServer` upgrade handler on path `/ws`).
- **Emitted JSON Envelope:** `{ event, payload, timestamp }`
  - `init`: `{ monitoring, tickers, autonomous }`
  - `ticker`, `orderbook`, `depth`, `trade`, `candle`
  - `autonomous`, `autonomous_activity`, `trade_closed`

---

## 2. Internal Backend REST API (`/api/*`)

All `/api/*` routes are protected by per-IP sliding-window rate limiting (`600 GET/min`, `140 write/min`, `GET /api/health` exempt) with standard `X-RateLimit-*` and `Retry-After` response headers. Protected routes (`[AUTH]`) require a valid Firebase ID token (`Authorization: Bearer <token>`), and workspace-aware routes accept `X-Apex-Account-Id`.

### Health, Exchange & Accounts
- `GET /api/health` — Basic service health & `TRADING_MODE=DEMO` check.
- `GET /api/exchanges` — Verified exchange registry metadata (`delta_india_testnet`).
- `GET /api/instruments?exchangeId=...&eligibleOnly=true` — Dynamic product specs + contract validation.
- `GET /api/accounts` `[AUTH]` — Operator's encrypted vault account summaries (secrets stripped).
- `POST /api/accounts/connect` `[AUTH]` — Encrypts & validates Testnet key/secret into per-user vault.
- `POST /api/accounts/:accountId/verify` `[AUTH]` — Re-verifies account connectivity & permissions.
- `POST /api/accounts/:accountId/rotate` `[AUTH]` — Rotates key/secret atomically.
- `DELETE /api/accounts/:accountId` `[AUTH]` — Disconnects & removes vault entry.

### Delta Read-Only Connectivity & Account Telemetry
- `GET /api/delta/status` & `GET /api/delta/health` — Separated `publicMarketDataStatus` vs `privateAccountApiStatus`, `outboundIp`, cooldown timer, and safe error diagnostic (`?force=true` bypasses cooldown).
- `GET /api/delta/account` — Masked Delta Testnet profile identity & environment check.
- `GET /api/delta/balances` — Testnet wallet balances.
- `GET /api/delta/positions` — Testnet margined positions.
- `GET /api/delta/orders` — Testnet open orders.

### Market Data, Indicators, Quantitative & Derivatives Intelligence
- `GET /api/dashboard` — Aggregated monitoring status, portfolio summary, volatility, active strategies, positions, signals, orders, events, and watchlist tickers.
- `GET /api/markets/overview` — Products, tickers, order books, and available symbols.
- `GET /api/markets/candles?symbol=...&timeframe=...&limit=...` — Confirmed candles + data quality report.
- `GET /api/markets/depth?symbol=...` — L1 + L2 liquidity depth snapshot.
- `GET /api/markets/trades?symbol=...` — Recent fills tape.
- `GET /api/markets/revisions` — Candle revision log.
- `POST /api/markets/backfill` `[AUTH]` — Historical candle backfill & strategy re-evaluation.
- `GET /api/indicators?symbol=...&timeframe=...` — Latest `IndicatorSnapshot` (including Ichimoku), `FeatureVector`, and trailing 120 bars.
- `GET /api/quant/overview?symbol=...&timeframe=...` — Multi-asset Z-scores, volatility regimes, Ichimoku bias, Pearson correlation matrix, stat-arb spreads, and Deep Learning sequence drift/readiness status.
- `GET /api/derivatives/intelligence?underlying=...` — Futures carry/liquidation metrics plus BSM option Greeks, implied volatility, and 8 multi-leg option strategy payoffs.
- `GET /api/fx/inr` — Live USD -> INR exchange rate quote.

### AI, Signals, Strategies, Backtesting & V2 Research
- `GET /api/ai/history` — Recent Gemini advisory reports.
- `POST /api/ai/analyze` `[AUTH]` — Generates advisory analysis via `gemini-4-hydrogen`.
- `GET /api/strategies` / `POST /api/strategies/:id/toggle` `[AUTH]`
- `GET /api/signals` / `POST /api/signals/evaluate` `[AUTH]`
- `GET /api/backtest/history` / `POST /api/backtest/run` `[AUTH]`
- `GET /api/analytics/models` / `POST /api/analytics/models/train` `[AUTH]`
- `GET /api/performance` — V2 trading/execution analytics summary.
- `GET /api/research` — Model registry, attributions, execution quality, and performance summary.
- `POST /api/research/retrain` `[AUTH]` — Purged walk-forward retraining & candidate family benchmarking.

### Execution, Portfolio, Risk, Autonomous Engine & Monitoring
- `GET /api/portfolio` / `POST /api/portfolio/reconcile` `[AUTH]`
- `GET /api/positions`
- `GET /api/orders` / `POST /api/orders` `[AUTH]` / `DELETE /api/orders/:id` `[AUTH]`
- `GET /api/risk` / `POST /api/risk/config` `[AUTH]` / `POST /api/risk/kill-switch` `[AUTH]` / `POST /api/risk/position-size`
- `GET /api/autonomous/status` / `GET /api/autonomous/trades` / `GET /api/autonomous/activity`
- `POST /api/autonomous/preview-target`
- `POST /api/autonomous/start` `[AUTH]` / `/pause` `[AUTH]` / `/stop` `[AUTH]` / `/emergency-stop` `[AUTH]`
- `GET /api/monitoring` — Full `SystemMonitoringStatus`, event log, backfill status, data quality reports, and `rateLimits` telemetry (`backendLimiter`, `deltaRest`, `gemini`).
