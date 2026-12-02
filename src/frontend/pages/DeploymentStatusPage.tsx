import { RefreshCw } from 'lucide-react';
import { useCallback, useEffect, useState } from 'react';
import type {
  DeltaConnectionStatus,
  DeploymentChecklistItem,
  DeploymentStatusReport,
} from '../../shared/types/trading.ts';
import { Panel, StatCell, StatusText } from '../components/UiPrimitives.tsx';
import { useAuth } from '../hooks/useAuth.tsx';
import type { LiveTerminalState } from '../hooks/useLiveSocket.ts';
import { apiGet } from '../services/api.ts';

type ChecklistFilter = 'all' | DeploymentChecklistItem['category'];

function formatChecklistStateLabel(state: DeploymentChecklistItem['state']): {
  label: string;
  tone: 'healthy' | 'warning' | 'error';
} {
  if (state === 'passed') return { label: 'VERIFIED', tone: 'healthy' };
  if (state === 'action_required') return { label: 'ACTION REQUIRED', tone: 'warning' };
  return { label: 'FAILED', tone: 'error' };
}

function formatDeploymentStatusLabel(
  status: DeploymentStatusReport['deploymentStatus']
): { label: string; tone: 'positive' | 'warning' | 'negative' } {
  if (status === 'READY_INDIA_VERIFIED') return { label: 'INDIA VERIFIED', tone: 'positive' };
  if (status === 'PENDING_INDIA_INFRA') return { label: 'PENDING INDIA INFRA', tone: 'warning' };
  if (status === 'LOCAL_DEVELOPMENT') return { label: 'LOCAL RUNTIME', tone: 'warning' };
  return { label: 'DEGRADED', tone: 'negative' };
}

export function DeploymentStatusPage({ liveState }: { liveState: LiveTerminalState }) {
  const { user, authReady, firestoreStatus, signIn } = useAuth();
  const [report, setReport] = useState<DeploymentStatusReport | null>(null);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [verifyingAuth, setVerifyingAuth] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [filter, setFilter] = useState<ChecklistFilter>('all');

  const loadReport = useCallback(async (forceRefresh = false) => {
    setError(null);
    if (forceRefresh) setRefreshing(true);
    try {
      const data = await apiGet<DeploymentStatusReport>(
        forceRefresh ? '/deployment/status?refresh=true' : '/deployment/status'
      );
      setReport(data);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to fetch deployment status');
    } finally {
      setLoading(false);
      setRefreshing(false);
    }
  }, []);

  useEffect(() => {
    void loadReport(false);
    const timer = window.setInterval(() => {
      void loadReport(false);
    }, 30_000);
    return () => clearInterval(timer);
  }, [loadReport]);

  const handleVerifyExchangeAuth = async () => {
    setVerifyingAuth(true);
    setError(null);
    try {
      await apiGet<DeltaConnectionStatus>('/delta/status?force=true');
      await loadReport(true);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Exchange authentication check failed');
    } finally {
      setVerifyingAuth(false);
    }
  };

  if (loading && !report) {
    return (
      <div className="space-y-4">
        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3">
          {[0, 1, 2, 3].map((idx) => (
            <div
              key={idx}
              className="h-24 rounded-lg border border-neutral-200 dark:border-neutral-800 bg-white dark:bg-[#111318] animate-pulse"
            />
          ))}
        </div>
        <div className="h-64 rounded-lg border border-neutral-200 dark:border-neutral-800 bg-white dark:bg-[#111318] animate-pulse" />
      </div>
    );
  }

  if (error && !report) {
    return (
      <Panel
        title="Deployment Status"
        subtitle="Real-time infrastructure, Firebase, and Delta Exchange India verification"
        action={
          <button
            type="button"
            onClick={() => void loadReport(true)}
            className="px-3 py-1.5 text-xs font-medium rounded-md border border-neutral-300 dark:border-neutral-700 hover:bg-neutral-100 dark:hover:bg-neutral-800 whitespace-nowrap shrink-0"
          >
            Retry Probe
          </button>
        }
      >
        <p className="text-xs text-rose-600 dark:text-rose-400 font-mono">{error}</p>
      </Panel>
    );
  }

  if (!report) return null;

  const overall = formatDeploymentStatusLabel(report.deploymentStatus);
  const filteredChecklist = report.checklist.filter((item) =>
    filter === 'all' ? true : item.category === filter
  );
  const passedCount = report.checklist.filter((c) => c.state === 'passed').length;
  const firebaseHealthy = firestoreStatus === 'connected' && report.firebase.configPresent;

  return (
    <div className="space-y-4 max-w-6xl">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="text-base font-semibold text-neutral-900 dark:text-neutral-100 font-[var(--font-display)]">
            India Cloud Run & Exchange Deployment Readiness
          </h1>
          <div className="flex flex-wrap items-center gap-2 text-xs text-neutral-500 dark:text-neutral-400 mt-0.5">
            <span>Target Project: {report.expectedProjectId}</span>
            <span aria-hidden="true">·</span>
            <span>Expected Region: {report.expectedRegion}</span>
            <span aria-hidden="true">·</span>
            <span>Checked {new Date(report.checkedAt).toLocaleTimeString()}</span>
          </div>
        </div>
        <div className="flex items-center gap-2 shrink-0">
          <button
            type="button"
            onClick={() => void handleVerifyExchangeAuth()}
            disabled={verifyingAuth}
            className="px-3 py-1.5 text-xs font-medium rounded-md border border-neutral-300 dark:border-neutral-700 text-neutral-800 dark:text-neutral-200 hover:bg-neutral-100 dark:hover:bg-neutral-800 disabled:opacity-50 whitespace-nowrap shrink-0"
          >
            {verifyingAuth ? 'Verifying Exchange...' : 'Verify Exchange Auth'}
          </button>
          <button
            type="button"
            onClick={() => void loadReport(true)}
            disabled={refreshing}
            className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-semibold rounded-md bg-orange-500 text-black hover:bg-orange-400 disabled:opacity-50 whitespace-nowrap shrink-0"
          >
            <RefreshCw className={`w-3.5 h-3.5 ${refreshing ? 'animate-spin' : ''}`} />
            <span>{refreshing ? 'Probing...' : 'Refresh Diagnostics'}</span>
          </button>
        </div>
      </div>

      {error && (
        <div className="rounded-lg border border-rose-500/40 bg-rose-500/5 px-4 py-2.5 text-xs text-rose-600 dark:text-rose-400 font-mono">
          {error}
        </div>
      )}

      {/* Primary KPI Strip */}
      <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3">
        <StatCell
          label="Deployment Status"
          value={overall.label}
          tone={overall.tone}
          subtext={`${passedCount} / ${report.checklist.length} verification gates passed`}
        />
        <StatCell
          label="Runtime Region vs Expected"
          value={`${report.currentRegion || 'LOCAL'} -> ${report.expectedRegion}`}
          tone={report.regionMatchesExpected ? 'positive' : 'warning'}
          subtext={
            report.regionMatchesExpected
              ? 'Running inside target Mumbai region'
              : `Environment: ${report.currentEnvironment} (${report.hostingPlatform})`
          }
        />
        <StatCell
          label="Actual Outbound IP"
          value={report.actualOutboundIp || 'Unobserved'}
          tone={report.ipMatchesExpected ? 'positive' : 'warning'}
          subtext={`Expected IP: ${report.expectedOutboundIp || 'Not assigned yet'}`}
        />
        <StatCell
          label="Execution Safety Mode"
          value={
            report.demoMode.orderExecutionEnabled
              ? `${report.demoMode.tradingMode} (ARMED)`
              : `${report.demoMode.tradingMode} (READ-ONLY)`
          }
          tone={report.demoMode.environmentValid ? 'positive' : 'negative'}
          subtext="Real-money execution permanently disabled"
        />
      </div>

      <Panel
        title="Runtime, Network, Firebase & Exchange Diagnostics"
        subtitle={report.summaryMessage}
      >
        <div className="grid grid-cols-1 md:grid-cols-2 gap-4 text-xs">
          {/* Runtime & Egress Column */}
          <div className="space-y-2.5">
            <div className="font-semibold text-neutral-800 dark:text-neutral-200 pb-1 border-b border-neutral-200 dark:border-neutral-800">
              Runtime & India Cloud Network
            </div>
            <div className="flex items-center justify-between gap-2">
              <span className="text-neutral-500">Current Environment</span>
              <span className="font-mono text-neutral-900 dark:text-neutral-100">
                {report.currentEnvironment} ({report.hostingPlatform})
              </span>
            </div>
            <div className="flex items-center justify-between gap-2">
              <span className="text-neutral-500">Cloud Run Service / Revision</span>
              <span className="font-mono text-neutral-900 dark:text-neutral-100 truncate max-w-[240px]">
                {report.cloudRunService || 'Managed Preview / Local'}{' '}
                {report.cloudRunRevision ? `(${report.cloudRunRevision})` : ''}
              </span>
            </div>
            <div className="flex items-center justify-between gap-2">
              <span className="text-neutral-500">Current Region</span>
              <StatusText
                label={report.currentRegion || 'Local / Non-GCP'}
                tone={report.regionMatchesExpected ? 'healthy' : 'warning'}
              />
            </div>
            <div className="flex items-center justify-between gap-2">
              <span className="text-neutral-500">Expected Region</span>
              <span className="font-mono text-neutral-900 dark:text-neutral-100">
                {report.expectedRegion} ({report.expectedProjectId})
              </span>
            </div>
            <div className="flex items-center justify-between gap-2">
              <span className="text-neutral-500">Actual Outbound IP</span>
              <span className="font-mono tabular-nums text-neutral-900 dark:text-neutral-100">
                {report.actualOutboundIp || 'Not detected'}
              </span>
            </div>
            <div className="flex items-center justify-between gap-2">
              <span className="text-neutral-500">Expected Static Outbound IP</span>
              <StatusText
                label={
                  report.expectedOutboundIp
                    ? report.ipMatchesExpected
                      ? `${report.expectedOutboundIp} (MATCHED)`
                      : `${report.expectedOutboundIp} (MISMATCH)`
                    : 'Not configured (EXPECTED_OUTBOUND_IP unset)'
                }
                tone={report.ipMatchesExpected ? 'healthy' : 'warning'}
              />
            </div>
          </div>

          {/* Firebase & Exchange Auth Column */}
          <div className="space-y-2.5">
            <div className="font-semibold text-neutral-800 dark:text-neutral-200 pb-1 border-b border-neutral-200 dark:border-neutral-800">
              Firebase, Secrets & Exchange Connectivity
            </div>
            <div className="flex items-center justify-between gap-2">
              <span className="text-neutral-500">Firebase Project / Auth</span>
              <StatusText
                label={
                  report.firebase.configPresent
                    ? `${report.firebase.projectId} · ${authReady ? (user ? `Signed in (${user.email})` : 'Auth ready') : 'Initializing'}`
                    : 'Missing config'
                }
                tone={report.firebase.configPresent ? 'healthy' : 'error'}
              />
            </div>
            <div className="flex items-center justify-between gap-2">
              <span className="text-neutral-500">Firestore Connectivity</span>
              <div className="flex items-center gap-2">
                <StatusText
                  label={`${firestoreStatus.toUpperCase()} (${report.firebase.firestoreDatabaseId || 'default'})`}
                  tone={firebaseHealthy ? 'healthy' : firestoreStatus === 'checking' ? 'warning' : 'error'}
                />
                {!user && authReady && (
                  <button
                    type="button"
                    onClick={() => void signIn()}
                    className="text-xs font-medium text-orange-600 dark:text-orange-400 hover:underline whitespace-nowrap"
                  >
                    Sign in
                  </button>
                )}
              </div>
            </div>
            <div className="flex items-center justify-between gap-2">
              <span className="text-neutral-500">Public Market Data (REST)</span>
              <StatusText
                label={`${report.exchange.publicMarketDataStatus} (${report.exchange.restApiStatus})`}
                tone={
                  report.exchange.restApiStatus === 'healthy'
                    ? 'healthy'
                    : report.exchange.restApiStatus === 'degraded'
                      ? 'warning'
                      : 'error'
                }
              />
            </div>
            <div className="flex items-center justify-between gap-2">
              <span className="text-neutral-500">WebSocket Streams</span>
              <StatusText
                label={`Delta WS: ${report.exchange.wsStatus} · UI /ws: ${liveState.connected ? 'connected' : 'reconnecting'}`}
                tone={report.exchange.wsStatus === 'connected' ? 'healthy' : 'warning'}
              />
            </div>
            <div className="flex items-center justify-between gap-2">
              <span className="text-neutral-500">Exchange Private Auth</span>
              <StatusText
                label={report.exchange.privateAccountApiStatus}
                tone={
                  report.exchange.privateAccountApiStatus === 'PRIVATE_ACCOUNT_API_CONNECTED'
                    ? 'healthy'
                    : report.exchange.privateAccountApiStatus === 'PRIVATE_ACCOUNT_API_UNCONFIGURED'
                      ? 'warning'
                      : 'error'
                }
              />
            </div>
            <div className="flex items-center justify-between gap-2">
              <span className="text-neutral-500">Secret Presence (Server-Only)</span>
              <span className="font-mono text-neutral-700 dark:text-neutral-300">
                Delta: {report.secrets.deltaApiKeyConfigured && report.secrets.deltaApiSecretConfigured ? 'Set' : 'Missing'} · Gemini:{' '}
                {report.secrets.geminiApiKeyConfigured ? 'Set' : 'Missing'} · Vault:{' '}
                {report.secrets.credentialVaultKeyConfigured ? 'Secret' : 'Local'}
              </span>
            </div>
          </div>
        </div>

        {report.exchange.privateAccountError && (
          <div className="mt-4 pt-3 border-t border-neutral-200 dark:border-neutral-800 text-xs space-y-1">
            <div className="font-medium text-rose-600 dark:text-rose-400">
              {report.exchange.privateAccountError}
            </div>
            {report.exchange.nextRetryAt && (
              <div className="text-neutral-500 font-mono">
                Cooldown active — next automatic auth retry after{' '}
                {new Date(report.exchange.nextRetryAt).toLocaleString()}
              </div>
            )}
          </div>
        )}
      </Panel>

      {/* Scoped Rate-Limit & Circuit-Breaker Telemetry */}
      {report.exchange.restDiagnostics && (
        <Panel
          title="Delta Exchange Scoped Circuit Breakers & Pacing"
          subtitle="Independent failure isolation prevents historical candle throttling from blocking core market data or private auth"
        >
          <div className="overflow-x-auto">
            <table className="w-full text-xs font-mono tabular-nums">
              <thead>
                <tr className="text-neutral-500 border-b border-neutral-200 dark:border-neutral-800">
                  <th className="text-left py-2">Scope / Metric</th>
                  <th className="text-left py-2">Breaker State</th>
                  <th className="text-right py-2">Consecutive Failures</th>
                  <th className="text-right py-2">Cooldown Until</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-neutral-100 dark:divide-neutral-800/70">
                {(['public_backfill', 'public_core', 'private_account'] as const).map((scopeKey) => {
                  const sc = report.exchange.restDiagnostics?.scopes?.[scopeKey];
                  const isOpen = Boolean(sc?.circuitOpenUntil);
                  return (
                    <tr key={scopeKey}>
                      <td className="py-2 text-neutral-900 dark:text-neutral-100">{scopeKey}</td>
                      <td className="py-2">
                        <StatusText label={isOpen ? 'OPEN' : 'CLOSED'} tone={isOpen ? 'error' : 'healthy'} />
                      </td>
                      <td className="py-2 text-right">{sc?.consecutiveUpstreamFailures ?? 0}</td>
                      <td className="py-2 text-right text-neutral-500">
                        {sc?.circuitOpenUntil ? new Date(sc.circuitOpenUntil).toLocaleTimeString() : '—'}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
          <div className="flex flex-wrap items-center gap-3 text-xs font-mono tabular-nums text-neutral-500 dark:text-neutral-400 mt-3 pt-2 border-t border-neutral-200 dark:border-neutral-800">
            <span>Requests: {report.exchange.restDiagnostics.totalRequests}</span>
            <span aria-hidden="true">·</span>
            <span>Cache Hits: {report.exchange.restDiagnostics.cacheHits}</span>
            <span aria-hidden="true">·</span>
            <span>In-Flight Dedup: {report.exchange.restDiagnostics.deduplicatedInFlightHits}</span>
            <span aria-hidden="true">·</span>
            <span>429 Count: {report.exchange.restDiagnostics.rateLimit429Count}</span>
            <span aria-hidden="true">·</span>
            <span>Pacing: {report.exchange.restDiagnostics.minRequestIntervalMs ?? 55}ms</span>
          </div>
        </Panel>
      )}

      {/* 12-Point Deployment Verification Checklist */}
      <Panel
        title="12-Point India Cloud & Exchange Verification Checklist"
        subtitle="Evaluated dynamically from runtime telemetry; no simulated or hardcoded passing states"
        action={
          <div className="flex items-center gap-1 p-1 bg-neutral-100 dark:bg-neutral-900 rounded-md">
            {(
              [
                { id: 'all', label: 'All' },
                { id: 'infrastructure', label: 'Infra' },
                { id: 'security', label: 'Security' },
                { id: 'firebase', label: 'Firebase' },
                { id: 'exchange', label: 'Exchange' },
              ] as const
            ).map((tab) => (
              <button
                key={tab.id}
                type="button"
                onClick={() => setFilter(tab.id)}
                className={`px-2.5 py-1 text-xs font-medium rounded transition-colors whitespace-nowrap shrink-0 ${
                  filter === tab.id
                    ? 'bg-white dark:bg-[#1A1D24] text-neutral-900 dark:text-neutral-100'
                    : 'text-neutral-600 dark:text-neutral-400 hover:text-neutral-900 dark:hover:text-neutral-200'
                }`}
              >
                {tab.label}
              </button>
            ))}
          </div>
        }
      >
        <div className="overflow-x-auto">
          <table className="w-full text-xs">
            <thead>
              <tr className="text-neutral-500 border-b border-neutral-200 dark:border-neutral-800">
                <th className="text-left py-2 pr-3">Verification Gate</th>
                <th className="text-left py-2 pr-3">Status</th>
                <th className="text-left py-2">Observed Evidence</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-neutral-100 dark:divide-neutral-800/70">
              {filteredChecklist.map((item) => {
                const st = formatChecklistStateLabel(item.state);
                return (
                  <tr key={item.id}>
                    <td className="py-2.5 pr-3 font-medium text-neutral-900 dark:text-neutral-100 whitespace-nowrap">
                      {item.label}
                    </td>
                    <td className="py-2.5 pr-3 whitespace-nowrap">
                      <StatusText label={st.label} tone={st.tone} />
                    </td>
                    <td className="py-2.5 font-mono text-neutral-600 dark:text-neutral-400">
                      {item.detail}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      </Panel>
    </div>
  );
}
