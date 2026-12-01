# APEX_AI — Cybersecurity & Compliance Audit Report

**Audit Date:** 2026-12-01  
**Target Environment:** Delta Exchange India Testnet (`TRADING_MODE=DEMO`) + Firebase Auth/Firestore + Server-Side Gemini API

---

## 1. Critical Security Controls Verified

1. **Strict DEMO-Only / Non-Production Enforcement (`src/backend/config/env.ts`, `restClient.ts`, `wsClient.ts`):**
   - `TRADING_MODE` is locked to `'DEMO'`; any override (`LIVE`, etc.) is rejected.
   - `isAllowedTestnetUrl()` explicitly blocks `api.india.delta.exchange`, `api.delta.exchange`, `socket.india.delta.exchange`, and `socket.delta.exchange`, allowing only verified testnet hosts (or loopback `localhost`/`127.0.0.1` in local/unit tests). Attempts throw `ExchangeApiError('ENVIRONMENT_MISMATCH')` (HTTP `403`).
   - Account profile verification rejects any profile payload returning `is_testnet === false` or `environment: 'production' | 'mainnet' | 'live'`.

2. **Server-Side Credential Isolation & Encrypted Vault (`src/backend/security/credentialVault.ts`):**
   - `DELTA_API_KEY`, `DELTA_API_SECRET`, and `GEMINI_API_KEY` reside exclusively in backend `process.env` / encrypted vault storage and are never embedded into `VITE_*` variables or client bundles.
   - User-connected testnet credentials are encrypted at rest with **AES-256-GCM** (`data/vault/accounts.enc.json`, `12`-byte random IV, GCM auth tag, atomic `.tmp` write with `0600` file permissions) keyed by `CREDENTIALS_ENCRYPTION_KEY` or `0600` `.master.key`.
   - Frontend secret fields clear immediately after submission; public summaries strip raw credentials (`toPublicAccountSummary`).
   - Secret scrubbing (`redactSecretsFromText`) strips known API keys/secrets and regex-matched `api_key`, `api_secret`, `signature`, `authorization` tokens from logs, error messages, and HTTP responses (`tests/unit/deltaConnectivity.test.ts` verified).

3. **Request Signing (`src/backend/exchange/auth.ts`):**
   - Implements Delta's official HMAC-SHA256 prehash (`METHOD + timestamp + path + queryString + body`) over UTF-8 using `crypto.createHmac('sha256', apiSecret)`.

4. **Authentication, Tenant Isolation & Schema Validation (`src/backend/middleware/auth.ts`, `src/backend/workspace/workspaceManager.ts`, `firestore.rules`):**
   - Protected `/api/*` write and vault endpoints require Firebase ID token verification (`firebase-admin/auth`) via `Authorization: Bearer <token>`.
   - `WorkspaceManager.resolveWorkspace(uid, accountId)` enforces strict `ownerUid === operator.uid` access control, preventing cross-user workspace or credential access (`WorkspaceAccessError 403/404`).
   - All request payloads are validated with Zod (`src/shared/schemas/trading.ts`).
   - `firestore.rules` (validated clean via `npm run lint:rules`) enforces `request.auth.token.email_verified == true`, per-owner UID checks, `tradingMode == 'DEMO'`, terminal order state locking (`filled`/`cancelled`/`rejected` immutable), and append-only audit collections (`risk_events`, `system_events`, `execution_logs`).

5. **CORS & Rate-Limit Hardening (`src/backend/middleware/auth.ts`, `server.ts`):**
   - Explicit origin allowlist + forwarded same-host check (`createCorsMiddleware`).
   - Sliding-window per-IP rate limiter (`600` GET/min, `140` mutations/min, `GET /api/health` exempt) returning `Retry-After` and `X-RateLimit-*` headers.

6. **Independent Deterministic Risk Authority (`src/backend/risk/engine.ts`):**
   - Gemini (`advisoryOnly: true`) and quantitative prediction scores cannot override `RiskEngine` limits (kill switch, staleness cutoff, spread threshold, max drawdown/daily loss, leverage ceiling, open position count, risk/reward floor).

---

## 2. Static Code Scan & Dependency Audit Results

- **DOM / Code Injection Grep Scan (`src/`, `server.ts`):**
  - `dangerouslySetInnerHTML`, `innerHTML`, `eval(`, `new Function`, hardcoded private keys / API key prefixes (`AIza`, `sk-`, `BEGIN PRIVATE KEY`): **0 unsafe occurrences found**.
- **Dependency Vulnerability Scan (`bun audit --json`):**
  - `@grpc/grpc-js` (`<1.13.6`, transitive via `firebase-admin`): `GHSA-m9gg-hp2v-232j` (High, CWE-295 — gRPC server auth context certificate handling) and `GHSA-f596-whhp-79r4` (Low, CWE-550). *Assessment:* APEX_AI does not host a `@grpc/grpc-js` server; impact in current client-outbound usage is low, though upgrading Firebase Admin when compatible minor/major bumps land is recommended.
  - `cross-spawn` (`>=7.0.0 <7.1.0`, transitive dev/CLI dep): `GHSA-ghv9-86vm-4v8m` (Windows batch command injection CWE-78). *Assessment:* Non-applicable on Linux x64 container runtime; upgrade when parent CLI dependencies bump.
