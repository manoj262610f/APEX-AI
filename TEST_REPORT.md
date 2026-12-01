# APEX_AI — Automated Test, Benchmark & Live Verification Report

**Verified Timestamp:** 2026-12-01T15:48Z  
**Suite Status:** **ALL PASSING (`14/14` Test Files, `55/55` Tests)**

---

## 1. Automated Unit & Integration Test Summary (`npx vitest run`)

| Test File | Scope Covered | Tests | Result |
| :--- | :--- | :---: | :--- |
| `tests/unit/analysisAndModel.test.ts` | Multi-timeframe analysis engine & prediction scoring | 2 | Passed |
| `tests/unit/autonomous100TradeSim.test.ts` | Full 100-trade DEMO orchestrator loop, net PnL, INR target accounting | 1 | Passed |
| `tests/unit/credentialVaultAndRegistry.test.ts` | AES-256-GCM vault encryption, key masking, per-UID isolation, registry validation | 3 | Passed |
| `tests/unit/deltaConnectivity.test.ts` | HMAC-SHA256 signing, production env block, IP whitelist 401 diagnostics, public/private status split, cooldown retry blocking | 5 | Passed |
| `tests/unit/indicators.test.ts` | Look-ahead safety (`filterConfirmedCandles`), EMA, RSI, MACD, BB, ATR, ADX, StochRSI | 5 | Passed |
| `tests/unit/marketData.test.ts` | Normalization, backfill retry logic, missing candle gap detection, disk persistence recovery | 4 | Passed |
| `tests/unit/orchestratorAndRecovery.test.ts` | Orchestrator start/pause/stop/emergency lifecycle, error counters, crash recovery | 3 | Passed |
| `tests/unit/predictionAndRisk.test.ts` | Purged walk-forward calibration & deterministic risk rules | 2 | Passed |
| `tests/unit/profitTarget.test.ts` | Inverse/linear contract sizing, fees, slippage, INR profit target math | 5 | Passed |
| `tests/unit/quantDerivativesAndRateLimit.test.ts` | Ichimoku `(9,26,52)`, Pearson correlation/covariance/Z-scores, honest DL drift telemetry, BSM Greeks & Put-Call Parity & IV solver, Futures carry, 8 option strategies, `DeltaRestClient` dedup/cache/`Retry-After`, Express limiter headers & `/health` bypass | 5 | Passed |
| `tests/unit/riskAndExecution.test.ts` | Kill switch, drawdown ceiling, leverage cap, spread filter, execution logs | 6 | Passed |
| `tests/unit/strategiesAndBacktest.test.ts` | Strategy evaluation, realistic walk-forward backtest simulation & metrics | 2 | Passed |
| `tests/unit/v2QuantAndExecution.test.ts` | V2 indicator cache, boosted stump/calibration family tournament, ATR trailing stop tightening, attribution | 7 | Passed |
| `tests/integration/api.test.ts` | Express API routes, FX INR rate, autonomous target preview/lifecycle, model registry | 3 | Passed |
| **Total** | **`14` Test Files** | **`55`** | **55 Passed / 0 Failed** |

---

## 2. Static Checks & Production Build

| Command | Purpose | Observed Result |
| :--- | :--- | :--- |
| `npm run lint` (`tsc --noEmit`) | Strict TypeScript type checking across backend, frontend & tests | **Passed (0 errors)** |
| `npm run lint:rules` (`eslint firestore.rules`) | Security rules validation (`@firebase/eslint-plugin-security-rules`) | **Passed (0 errors)** |
| `npm run build` (`vite build`) | Production client bundle (`dist/assets/index-*.js`) | **Passed in `1.68s`** (`2303` modules transformed) |

---

## 3. Quantitative V1 vs V2 Benchmark Evidence (`reports/comparison_v1_vs_v2.json`)

Evaluated over **720 confirmed `BTCUSD` `15m` bars** across `bull`, `sideways`, `bear`, and `volatile_breakout` regimes (`reports/baseline_v1.json` preserved untouched):
- **Indicator Computation Speedup:** V1 `0.628 ms` -> V2 Cached `0.003 ms` (**`209.3x` speedup**, `481` cache hits vs `324` misses).
- **Prediction & Calibration (Champion: `boosted_stump_ensemble` / `raw`):**
  - Long OOS Accuracy: **`90.37%`** (V1: `79.36%`, 95% CI `[85.3%, 93.82%]`, Long Brier `0.1015` vs `0.1564`, ROC-AUC `0.6012`).
  - Short OOS Accuracy: **`85.03%`** (V1: `64.61%`, Short Brier `0.1579` vs `0.1905`, ROC-AUC `0.8514`).
  - Zero look-ahead leakage check: **Passed**.
- **100-Trade Autonomous V2 DEMO Simulation:**
  - Sample Size: `100` trades | Win Rate: `80%` (95% CI `[71.12%, 86.66%]`)
  - Realized Net PnL: **`+$42.682 USD` (`+₹3,628.20 INR`)** after `$6.378` fees & `$1.276` slippage
  - Profit Factor: `6.03` | Max Drawdown: `0.01%` | Avg Implementation Shortfall: `5.08 bps`

---

## 4. Live Server, API & WebSocket Checks (Port `3000` & Nginx `8080`)

- **Listening Ports Check (`ss -tlnp`):** Express/Node bound to `0.0.0.0:3000`; standalone HMR port `24678` is **NOT listening**.
- **Application WebSocket (`/ws`):**
  - `ws://127.0.0.1:3000/ws` -> **Connected**, immediately received `{ event: "init" }`.
  - `ws://127.0.0.1:8080/ws` (via Nginx proxy) -> **Connected**, immediately received `{ event: "init" }`.
- **Delta Exchange India Testnet Live Feed:** `wsStatus: "connected"`, `restApiStatus: "healthy"`, `BTCUSD` live mark/candles flowing (`publicMarketDataStatus: "PUBLIC_MARKET_DATA_CONNECTED"`).
- **Live HTTP Endpoint Smoke Tests (`127.0.0.1:3000`):**
  - `GET /api/health` -> `HTTP 200`
  - `GET /api/dashboard` -> `HTTP 200`
  - `GET /api/performance` -> `HTTP 200`
  - `GET /api/research` -> `HTTP 200`
  - `GET /api/quant/overview?symbol=BTCUSD&timeframe=15m` -> `HTTP 200`
  - `GET /api/derivatives/intelligence?underlying=BTC` -> `HTTP 200`
  - `GET /api/monitoring` -> `HTTP 200` (includes `rateLimits` telemetry)
