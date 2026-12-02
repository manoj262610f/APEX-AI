# APEX_AI — Google Cloud India (`asia-south1`) Migration & Static Outbound IP Plan

**Prepared:** 2026-12-01  
**Mode Lock:** Strictly `TRADING_MODE=DEMO` (`https://cdn-ind.testnet.deltaex.org` & `wss://socket-ind-pub.testnet.deltaex.org`)

---

## 1. Verified Investigation Findings (Current Deployment)

| Property | Observed Value | Evidence Source |
| :--- | :--- | :--- |
| **Runtime Hostname** | `ais-dev-zz37zu7cuxls7w7ysdbsel-316718521676.asia-southeast1.run.app` | Environment / Metadata |
| **Runtime Hosting Project** | `ais-asia-southeast1-83d57ce6c7` (Project Number `316718521676`) | `metadata.google.internal/computeMetadata/v1/project/project-id` |
| **Runtime Deployment Region** | `asia-southeast1` (**Singapore**) | `metadata.google.internal/computeMetadata/v1/instance/region` |
| **Container Outbound Egress** | Local container egress proxy `127.0.0.1:59093` -> NAT IP **`34.34.254.86`** (also previously `.189`, non-static pool) | `https://api.ipify.org` & Delta `/v2/profile` `error.context.client_ip` |
| **Outbound IP Geolocation** | **Singapore (`SG`)** — `Google Cloud (asia-southeast1)`, `AS396982 Google LLC` | `ip-api.com/json/34.34.254.86` & Delta rejection |
| **App Firebase / Cloud Project** | `hypnic-factor-nlcf1` (App ID `1:89298859770:web:8a401db4beae18f184fb43`) | `firebase-applet-config.json` |
| **Firestore Database ID** | `ai-studio-a60b0458-a3e6-4a72-a226-d577a027b45b` | `firebase-applet-config.json` |
| **Current Delta Connectivity** | Public market data: `PUBLIC_MARKET_DATA_CONNECTED` · Private account API: `PRIVATE_ACCOUNT_API_DISCONNECTED` (`401 ip_not_whitelisted_for_api_key`) | `GET /api/delta/status` |

### Why This Cannot Be Fixed Inside AI Studio Preview Code Alone
The active preview container runs inside Google AI Studio's managed Cloud Run project (`316718521676`) in **`asia-southeast1` (Singapore)**. Application code cannot re-region that managed preview container, assign it a static NAT IP, or bypass Delta Exchange India's Indian-IP compliance restriction.

---

## 2. Target Architecture: Self-Hosted Cloud Run in `asia-south1` (Mumbai) with Static Indian Outbound IP

To connect privately to Delta Exchange India Testnet with a **verified, static Indian IP**, deploy the backend into your own Google Cloud project (`hypnic-factor-nlcf1` or a dedicated project linked to the same Firebase config) in **`asia-south1` (Mumbai)**:

```text
APEX_AI Cloud Run Service (asia-south1 / Mumbai)
  └── Direct VPC Egress (egress = all-traffic)
        └── VPC Subnet (asia-south1, e.g. 10.10.0.0/26)
              └── Cloud Router (asia-south1)
                    └── Cloud NAT (MANUAL_ONLY IP allocation)
                          └── Reserved Regional Static External IP (asia-south1 / India IN)
                                └── Delta Exchange India Testnet (cdn-ind.testnet.deltaex.org)
```

### Networking Option Evaluation
1. **Direct VPC Egress (Recommended over Serverless VPC Access Connector):**
   - Supported natively by Cloud Run in `asia-south1`.
   - Zero idle connector VM cost (Serverless VPC Access requires ≥2 `e2-micro`/`f1-micro` VMs 24/7).
   - Lower latency and simpler scaling.
2. **Cloud NAT + Static Regional External IP (Required):**
   - Standard Cloud Run egress uses rotating shared regional IPs, which break IP whitelists across container restarts.
   - Reserving a static external IP in **`asia-south1` (Mumbai)** provides a single permanent **Indian (`IN`)** IPv4 address for Delta Testnet API key whitelisting.
3. **Egress Setting `--vpc-egress=all-traffic` (Critical):**
   - Setting `private-ranges-only` would bypass Cloud NAT for public hosts (`cdn-ind.testnet.deltaex.org`) and fail IP whitelisting. **`all-traffic`** ensures every Delta REST/WS call exits through the Mumbai static IP.

---

## 3. Application, Database & Secrets Preservation Plan

- **Firebase Auth & Cloud Firestore (`hypnic-factor-nlcf1` / `ai-studio-a60b0458-a3e6-4a72-a226-d577a027b45b`):** Preserved intact with zero schema or rules changes. After deploying the new Cloud Run `*.asia-south1.run.app` URL, add its hostname to **Firebase Console -> Authentication -> Settings -> Authorized domains** so Google Sign-In works on the new domain.
- **Trading Mode & Environment Safety:** Lock `TRADING_MODE=DEMO`, `DELTA_REST_BASE_URL=https://cdn-ind.testnet.deltaex.org`, `DELTA_WS_URL=wss://socket-ind-pub.testnet.deltaex.org`. Never switch to production endpoints.
- **Secrets Management:** Store `DELTA_API_KEY`, `DELTA_API_SECRET`, `GEMINI_API_KEY`, and `CREDENTIALS_ENCRYPTION_KEY` in **Google Cloud Secret Manager** and mount them via `--set-secrets` (never bake secrets into the Docker image or `.env`).
- **Ephemeral Disk State (`data/apex_store.json`, `data/vault/accounts.enc.json`):** Cloud Run container filesystems reset on instance replacement. For persistent disk vault/store across revisions in Cloud Run, attach a **Cloud Storage bucket volume mount (`--add-volume` / `--add-volume-mount` at `/app/data`)** or keep `CREDENTIALS_ENCRYPTION_KEY` pinned in Secret Manager.

---

## 4. Step-by-Step Deployment & Verification Runbook (Requires User Approval & GCP Console/CLI Permissions)

Run these commands from an authenticated Google Cloud shell (`gcloud auth login`) targeting your project (`hypnic-factor-nlcf1` or chosen GCP project with billing enabled):

### Step 1: Set Project, Region & Enable Required APIs
```bash
export PROJECT_ID="hypnic-factor-nlcf1"
export REGION="asia-south1"
export SERVICE_NAME="apex-ai-demo"

gcloud config set project "$PROJECT_ID"
gcloud services enable \
  run.googleapis.com \
  compute.googleapis.com \
  cloudbuild.googleapis.com \
  artifactregistry.googleapis.com \
  secretmanager.googleapis.com
```

### Step 2: Create VPC Subnet, Static Indian IP, Cloud Router & Cloud NAT (`asia-south1`)
```bash
# 1. Create dedicated VPC & Mumbai subnet (minimum /26 recommended for Direct VPC Egress)
gcloud compute networks create apex-vpc --subnet-mode=custom
gcloud compute networks subnets create apex-mumbai-subnet \
  --network=apex-vpc \
  --region="$REGION" \
  --range=10.10.0.0/26

# 2. Reserve a static external IP in Mumbai (asia-south1)
gcloud compute addresses create apex-india-nat-ip \
  --region="$REGION"

# Print the reserved static IP and confirm geolocation is IN (India)
export STATIC_INDIA_IP=$(gcloud compute addresses describe apex-india-nat-ip \
  --region="$REGION" --format="value(address)")
echo "Reserved Static IP: $STATIC_INDIA_IP"

# 3. Create Cloud Router & Cloud NAT bound strictly to that static IP
gcloud compute routers create apex-mumbai-router \
  --network=apex-vpc \
  --region="$REGION"

gcloud compute routers nats create apex-mumbai-nat \
  --router=apex-mumbai-router \
  --region="$REGION" \
  --nat-all-subnet-ip-ranges \
  --nat-external-ip-pool=apex-india-nat-ip
```

### Step 3: Store Server Secrets in Secret Manager
```bash
printf '%s' "YOUR_DELTA_TESTNET_API_KEY" | gcloud secrets create DELTA_API_KEY --data-file=-
printf '%s' "YOUR_DELTA_TESTNET_API_SECRET" | gcloud secrets create DELTA_API_SECRET --data-file=-
printf '%s' "YOUR_GEMINI_API_KEY" | gcloud secrets create GEMINI_API_KEY --data-file=-
openssl rand -hex 32 | tr -d '\n' | gcloud secrets create CREDENTIALS_ENCRYPTION_KEY --data-file=-
```
Ensure the Cloud Run runtime service account has `roles/secretmanager.secretAccessor`.

### Step 4: Build & Deploy Container to Cloud Run (`asia-south1`)
(`Dockerfile` and `.dockerignore` are prepared and verified in the workspace root.)
```bash
gcloud run deploy "$SERVICE_NAME" \
  --source . \
  --region="$REGION" \
  --platform=managed \
  --allow-unauthenticated \
  --port=8080 \
  --min-instances=1 \
  --max-instances=2 \
  --timeout=300 \
  --network=apex-vpc \
  --subnet=apex-mumbai-subnet \
  --vpc-egress=all-traffic \
  --set-env-vars="NODE_ENV=production,TRADING_MODE=DEMO,GCP_PROJECT_ID=$PROJECT_ID,EXPECTED_CLOUD_RUN_REGION=$REGION,EXPECTED_OUTBOUND_IP=$STATIC_INDIA_IP,DELTA_REST_BASE_URL=https://cdn-ind.testnet.deltaex.org,DELTA_WS_URL=wss://socket-ind-pub.testnet.deltaex.org" \
  --set-secrets="DELTA_API_KEY=DELTA_API_KEY:latest,DELTA_API_SECRET=DELTA_API_SECRET:latest,GEMINI_API_KEY=GEMINI_API_KEY:latest,CREDENTIALS_ENCRYPTION_KEY=CREDENTIALS_ENCRYPTION_KEY:latest"
```
*(Update `APP_URL` env var after first deploy with the generated `https://...asia-south1.run.app` URL and add that domain to **Firebase Console -> Authentication -> Settings -> Authorized domains**.)*

### Step 5: Complete 12-Point Deployment Verification Checklist (Cloud Shell + `/deployment` UI)
Open `https://<your-mumbai-service>.asia-south1.run.app/deployment` (backed by `GET /api/deployment/status?refresh=true`) and verify **every** gate before authorizing any DEMO trade:

1. **Mumbai Cloud Run Service Healthy:** `GET /api/health` returns `200 OK`, and `currentRegion` reports `asia-south1` (`regionMatchesExpected: true`).
2. **Actual Outbound IP Matches Reserved Static IP:** `actualOutboundIp` equals `$STATIC_INDIA_IP` (`ipMatchesExpected: true`).
3. **Outbound IP Stability:** Repeat checks across instance recycles return the identical `$STATIC_INDIA_IP` (`curl -s "http://ip-api.com/json/$STATIC_INDIA_IP"` shows `countryCode: IN`).
4. **Secret Manager Values Loaded Server-Side:** `secrets.deltaApiKeyConfigured`, `deltaApiSecretConfigured`, `geminiApiKeyConfigured`, and `credentialVaultKeyConfigured` all report `true` (via env or `*_FILE` Secret Manager mounts) with zero secrets exposed in `/dist` or HTTP responses.
5. **Firebase Authentication Ready:** `firebase.projectId` equals `hypnic-factor-nlcf1`, `firebase.adminVerifierReady` is `true`, and Google Sign-In succeeds after adding the `asia-south1.run.app` host to Firebase Authorized Domains.
6. **Cloud Firestore Connectivity Ready:** `firebase.firestoreDatabaseId` equals `ai-studio-a60b0458-a3e6-4a72-a226-d577a027b45b` and `/deployment` shows live browser Firestore status `CONNECTED`.
7. **Delta India Testnet Authentication Connected:** After whitelisting `$STATIC_INDIA_IP` in Delta Testnet API permissions (Read + Trading only, Withdrawals **DISABLED**), click **Verify Exchange Auth** on `/deployment` and confirm `PRIVATE_ACCOUNT_API_CONNECTED`.
8. **Public Market Data & Scoped Circuit Breakers Healthy:** `publicMarketDataStatus` is `PUBLIC_MARKET_DATA_CONNECTED`, `restApiStatus` is `healthy`, and all 3 REST scopes (`public_backfill`, `public_core`, `private_account`) are `CLOSED`.
9. **WebSocket Connectivity Verified:** Delta Testnet WebSocket is `connected` and UI `/ws` bridge is connected.
10. **Demo Account Identity & Balances Retrieved:** `GET /api/delta/account` and `GET /api/delta/balances` return live Testnet profile and wallet balances.
11. **Demo Order Execution Tested Only After Authorization:** Orders remain blocked (`403` Read-Only Mode) by default and only execute on Testnet after explicit operator authorization on an armed session (`POST /api/autonomous/start` or explicit demo execution arm).
12. **Real-Money Execution Permanently Disabled:** `demoMode.tradingMode === 'DEMO'`, `demoMode.liveMoneyDisabled === true`, and production hosts remain blocked by URL/mode validation.

> **Current Status Note:** Application-side deployment readiness (Dockerfile, healthchecks, Secret Manager support, scoped REST circuit breakers, JSON API 404 safety, `/api/deployment/status`, and `/deployment` UI) is complete and verified locally. The Google Cloud `asia-south1` VPC/Cloud NAT/Cloud Run provisioning steps above still require running in your authenticated Google Cloud Shell against project `hypnic-factor-nlcf1`.

