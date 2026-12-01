# APEX_AI — System Architecture

## 1. Overview & Operating Posture
APEX_AI (`Advanced Autonomous Quantitative Research & Demo Execution Terminal`) is a full-stack TypeScript application designed for **Delta Exchange India Testnet (`TRADING_MODE=DEMO`)**. Live real-money execution and production Delta endpoints (`api.india.delta.exchange`, `api.delta.exchange`, `socket.india.delta.exchange`, `socket.delta.exchange`) are hard-blocked in configuration, REST client, WebSocket client, exchange adapter, and Firestore security rules.

## 2. Layered Module Topology

### 2.1 Shared Domain Layer (`/src/shared`)
- `constants/trading.ts`: Locked `TRADING_MODE = 'DEMO'`, Delta India Testnet REST/WS URLs, supported timeframes (`1m`..`1d`), default watchlist symbols, fee rates, and conservative default risk caps.
- `types/trading.ts`: Canonical interfaces for market candles/tickers/order books, `IndicatorSnapshot` (including Ichimoku Tenkan/Kijun/SenkouA/B), `FeatureVector`, `ModelRegistryEntry`, `AiMarketAnalysis`, `QuantitativeOverview`, `DeepLearningEngineStatus`, `DerivativesIntelligenceReport`, `AutonomousSessionState`, `DeltaConnectionStatus`, and `RateLimitDiagnostics`.
- `schemas/trading.ts`: Zod runtime schemas validating all REST inputs (`AiAnalyzeRequestSchema`, `AutonomousStartSchema`, `BacktestRequestSchema`, `ConnectExchangeAccountSchema`, `PlaceDemoOrderSchema`, `ProfitTargetPreviewSchema`, `RiskConfigUpdateSchema`, `SymbolSchema`, `TimeframeSchema`) and Gemini structured JSON output (`GeminiAnalysisOutputSchema`).

### 2.2 Server & Network Layer (`/server.ts`, `/src/backend/middleware`)
- **HTTP Server (`Express` on port `3000`)**:
  - `createCorsMiddleware`: Reflects same-host forwarded origins, `APP_URL`, and localhost origins.
  - `createRateLimiter`: Sliding-window per-IP rate limiter separating `GET`/`HEAD` read quotas (`600 req/min`) from state-changing write quotas (`140 req/min`), exempting `GET /api/health`, emitting `X-RateLimit-*` and `Retry-After` headers, and exporting live `getRateLimiterMetrics()`.
  - `attachOptionalOperator` & `requireOperatorAuth`: Verifies Firebase ID tokens via `firebase-admin/auth` against `hypnic-factor-nlcf1`.
- **Dual WebSocket Handling**:
  - `/ws` (`WebSocketServer` with `noServer: true`): Streams `init`, `ticker`, `orderbook`, `depth`, `trade`, `candle`, `autonomous`, `autonomous_activity`, and `trade_closed` JSON frames.
  - Vite Dev Middleware (`middlewareMode: { server: httpServer }`): Configured for Vite 8 with `server.ws: { server: httpServer, path: '/vite-hmr' }` or `ws: false, hmr: false` when `DISABLE_HMR=true` in managed preview environments. Never opens port `24678`.
- **Static Production Mode (`NODE_ENV=production`)**: Serves Vite-compiled `dist/` assets with SPA fallback.

### 2.3 Exchange Integration & Credential Security (`/src/backend/exchange`, `/src/backend/exchanges`, `/src/backend/security`)
- `auth.ts`: Official Delta HMAC-SHA256 prehash (`METHOD + timestamp + path + queryString + body`).
- `restClient.ts`: Hardened `DeltaRestClient` enforcing testnet-only URLs, concurrency semaphore (`maxConcurrent = 4`), in-flight GET request deduplication, short-TTL public GET cache (`/v2/products` 30s, `/v2/tickers` 2.5s, `/v2/history/candles` 5s), jittered retry backoff honoring `Retry-After`, and a 30s circuit breaker after 5 consecutive `429`/`5xx` failures.
- `errorHandler.ts`: Secret scrubbing (`redactSecretsFromText`) and structured IP whitelist `AUTH_ERROR` classification (`clientIp` extraction).
- `accountClient.ts`: Implements separated `PUBLIC_MARKET_DATA_CONNECTED` vs `PRIVATE_ACCOUNT_API_CONNECTED` / `PRIVATE_ACCOUNT_API_DISCONNECTED` health checks with exponential retry cooldown (`120s`–`900s`).
- `wsClient.ts`: Subscribes to Delta India Testnet public WebSocket channels (`v2/ticker`, `l1_orderbook`, `l2_orderbook`, `all_trades`, `candlestick_*`) with heartbeat watchdog and automatic reconnection.
- `orderClient.ts` / `positionClient.ts`: Exchange write methods carry a `writeEnabled` safety gate defaulting to `false` for read-only connectivity unless explicitly enabled inside the workspace orchestrator.
- `fxRateService.ts`: Fetches live `USD -> INR` FX quotes with fallback metadata and auditability.
- `credentialVault.ts` & `workspaceManager.ts`: AES-256-GCM encrypted disk vault (`data/vault/accounts.enc.json`) keyed by `CREDENTIALS_ENCRYPTION_KEY` or `0600` `.master.key`, isolating workspaces strictly per verified Firebase `ownerUid` + `accountId`.

### 2.4 Quantitative Research, Prediction, AI & Derivatives (`/src/backend/*`)
- **Indicators (`/indicators`)**: Incremental/cached series (`SMA`, `EMA 9/21/50/200`, `RSI 14`, `MACD`, `Bollinger Bands`, `ATR 14`, `ADX 14`, `Stochastic RSI`, `VWAP`, `OBV`, `Relative Volume 20`, `Ichimoku 9/26/52`, `Support/Resistance`). Preserves strict zero-look-ahead alignment via `filterConfirmedCandles`.
- **Features & Analysis (`/features`, `/analysis`)**: Normalized bar-level `FeatureVector` pipeline feeding deterministic multi-timeframe scoring and `MarketAnalysisEngine`.
- **Calibrated Prediction (`/prediction/calibratedModel.ts`)**: Walk-forward purged cross-validation training competing families (`boosted_stump_ensemble`, `logistic_regression`) and calibrators (`raw`, `isotonic`, `platt`), outputting out-of-sample `LONG` / `SHORT` / `NO_TRADE` probabilities, Wilson 95% confidence intervals, Brier score, log loss, ECE, ROC-AUC, and PR-AUC.
- **Quantitative Research (`/research/quantitativeEngine.ts`)**: Multi-asset rolling return Z-score (20), price Z-score (20), realized volatility regimes (`low`/`normal`/`elevated`/`extreme`), Ichimoku cloud bias, and pairwise Pearson correlation, covariance, hedge beta, spread Z-score, and statistical arbitrage cues.
- **Deep Learning Telemetry (`/research/deepLearningEngine.ts`)**: Computes rolling sequence drift and volatility anomaly telemetry while transparently flagging `LSTM_PriceSequence`, `GRU_OrderBookFlow`, and `TemporalTransformer` as `inactive` (no fabricated weights).
- **Derivatives Intelligence (`/research/derivativesIntelligence.ts`)**: Computes perpetual/dated futures carry (`annualizedCarryPct`), basis %, 2x long/short liquidation distance, and Black-Scholes-Merton pricing, full Greeks (`delta`, `gamma`, `theta`, `vega`, `rho`), Newton-Raphson implied volatility solver, and 8 multi-leg option strategy payoffs (explicitly tagged `simulationOnly` when live testnet option ticker quotes are unavailable).
- **Gemini Advisory (`/ai/geminiAnalyzer.ts`)**: Server-side `@google/genai` integration targeting `gemini-4-hydrogen` with in-flight deduplication, 90s TTL cache, `429` 45s cooldown circuit breaker, and strict `advisoryOnly: true` enforcement.

### 2.5 Execution, Risk, Profit Target & Persistence (`/src/backend/*`)
- **Risk Engine (`/risk/engine.ts`)**: Independent deterministic pre-trade validation gate (kill switch, staleness check, spread ceiling, daily loss %, max drawdown %, leverage cap, max open positions, risk/reward floor, position notional limits) that AI outputs can never bypass.
- **Profit Target Engine (`/profit-target/engine.ts`)**: Inverse and linear contract notional/margin/fee/slippage modeling targeting net USD/INR profit goals.
- **Autonomous Orchestrator (`/orchestrator/autonomousOrchestrator.ts`)**: Coordinates multi-symbol opportunity scanning, prediction gating, execution lifecycle, ATR trailing bracket tightening, and crash recovery.
- **Persistence (`/database/store.ts` & `/firestore.rules`)**: Atomic JSON disk persistence (`data/apex_store.json`) plus Firebase Firestore rules enforcing email-verified per-owner isolation, `tradingMode == 'DEMO'`, terminal order locks, and append-only audit collections.

### 2.6 Frontend SPA (`/src/frontend`)
- **Theme & Primitives**: Light `#F8FAFC` / Dark `#090A0D` institutional surfaces, tabular monospace telemetry, `ErrorBoundary`, and `StatusText`.
- **Pages (14 routes)**: `/` (`DashboardPage`), `/performance` (`PerformancePage`), `/markets` (`LiveMarketsPage`), `/ai` (`AiIntelligencePage`), `/signals` (`TradingSignalsPage`), `/strategies` (`StrategiesPage`), `/backtesting` (`BacktestingPage`), `/portfolio` (`PortfolioPage`), `/positions` (`OpenPositionsPage`), `/orders` (`OrderHistoryPage`), `/risk` (`RiskManagementPage`), `/market-data` (`MarketDataPage`), `/monitoring` (`SystemMonitoringPage`), `/settings` (`SettingsPage`).
