import { useEffect, useState } from 'react';
import {
  DEFAULT_EXCHANGE_ID,
  DEFAULT_WATCHLIST_SYMBOLS,
  SUPPORTED_TIMEFRAMES,
  type Timeframe,
} from '../../shared/constants/trading.ts';
import type {
  CandleRevisionRecord,
  DataQualityReport,
  DeltaConnectionStatus,
  ExchangeRegistryItem,
  RateLimitDiagnostics,
  RiskConfig,
  RiskEventRecord,
  SystemEventRecord,
  SystemMonitoringStatus,
} from '../../shared/types/trading.ts';
import { AccountConnectPanel } from '../components/AccountConnectPanel.tsx';
import { EmptyState, Panel, StatCell, StatusText } from '../components/UiPrimitives.tsx';
import { useAuth } from '../hooks/useAuth.tsx';
import { apiGet, apiPost } from '../services/api.ts';
import { loadOperatorSettingsDoc, syncOperatorSettingsDoc } from '../services/firebase.ts';

export function RiskManagementPage() {
  const { user, signIn } = useAuth();
  const [config, setConfig] = useState<RiskConfig | null>(null);
  const [events, setEvents] = useState<RiskEventRecord[]>([]);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [msg, setMsg] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const load = async () => {
    const res = await apiGet<{ config: RiskConfig; events: RiskEventRecord[] }>('/risk');
    setConfig(res.config);
    setEvents(res.events);
  };

  useEffect(() => {
    setLoading(true);
    void load()
      .catch((err) => setError(err instanceof Error ? err.message : 'Failed to load risk config'))
      .finally(() => setLoading(false));
  }, []);

  const handleSave = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!config) return;
    if (!user) {
      await signIn();
      return;
    }
    setSaving(true);
    setMsg(null);
    setError(null);
    try {
      const res = await apiPost<{ config: RiskConfig }>('/risk/config', config);
      setConfig(res.config);
      setMsg('Risk limits saved.');
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to save risk config');
    } finally {
      setSaving(false);
    }
  };

  const handleKillSwitch = async () => {
    if (!config) return;
    if (!user) {
      await signIn();
      return;
    }
    setError(null);
    try {
      const res = await apiPost<{ config: RiskConfig }>('/risk/kill-switch', {
        active: !config.killSwitchActive,
      });
      setConfig(res.config);
      await load();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to toggle kill switch');
    }
  };

  if (loading && !config) {
    return <p className="text-xs font-mono text-neutral-500">Loading risk configuration...</p>;
  }
  if (!config) return null;

  return (
    <div className="space-y-4">
      <Panel
        title="Independent Risk Management Engine"
        subtitle="AI never overrides these deterministic capital-preservation controls"
        action={
          <button
            type="button"
            onClick={() => void handleKillSwitch()}
            className={`px-3.5 py-1.5 text-xs font-semibold rounded transition-colors ${
              config.killSwitchActive
                ? 'bg-emerald-600 text-white hover:bg-emerald-500'
                : 'bg-rose-600 text-white hover:bg-rose-500'
            }`}
          >
            {config.killSwitchActive ? 'Reset Kill Switch' : 'Activate Kill Switch'}
          </button>
        }
      >
        <form onSubmit={handleSave} className="grid grid-cols-2 md:grid-cols-4 gap-3 text-xs">
          <div>
            <label className="block text-neutral-500 mb-1">Max Daily Loss (%)</label>
            <input
              type="number"
              step="0.1"
              min="0.1"
              max="50"
              value={config.maxDailyLossPct}
              onChange={(e) => setConfig({ ...config, maxDailyLossPct: Number(e.target.value) })}
              className="w-full px-2.5 py-1.5 rounded border border-neutral-300 dark:border-neutral-700 bg-transparent font-mono"
            />
          </div>
          <div>
            <label className="block text-neutral-500 mb-1">Max Drawdown (%)</label>
            <input
              type="number"
              step="0.5"
              min="0.5"
              max="80"
              value={config.maxDrawdownPct}
              onChange={(e) => setConfig({ ...config, maxDrawdownPct: Number(e.target.value) })}
              className="w-full px-2.5 py-1.5 rounded border border-neutral-300 dark:border-neutral-700 bg-transparent font-mono"
            />
          </div>
          <div>
            <label className="block text-neutral-500 mb-1">Max Position Size ($)</label>
            <input
              type="number"
              step="100"
              min="10"
              value={config.maxPositionSizeUsd}
              onChange={(e) => setConfig({ ...config, maxPositionSizeUsd: Number(e.target.value) })}
              className="w-full px-2.5 py-1.5 rounded border border-neutral-300 dark:border-neutral-700 bg-transparent font-mono"
            />
          </div>
          <div>
            <label className="block text-neutral-500 mb-1">Max Exposure (%)</label>
            <input
              type="number"
              step="1"
              min="1"
              max="100"
              value={config.maxAccountExposurePct}
              onChange={(e) =>
                setConfig({ ...config, maxAccountExposurePct: Number(e.target.value) })
              }
              className="w-full px-2.5 py-1.5 rounded border border-neutral-300 dark:border-neutral-700 bg-transparent font-mono"
            />
          </div>
          <div>
            <label className="block text-neutral-500 mb-1">Max Leverage (x)</label>
            <input
              type="number"
              step="1"
              min="1"
              max="25"
              value={config.maxLeverage}
              onChange={(e) => setConfig({ ...config, maxLeverage: Number(e.target.value) })}
              className="w-full px-2.5 py-1.5 rounded border border-neutral-300 dark:border-neutral-700 bg-transparent font-mono"
            />
          </div>
          <div>
            <label className="block text-neutral-500 mb-1">Max Open Positions</label>
            <input
              type="number"
              step="1"
              min="1"
              max="20"
              value={config.maxOpenPositions}
              onChange={(e) => setConfig({ ...config, maxOpenPositions: Number(e.target.value) })}
              className="w-full px-2.5 py-1.5 rounded border border-neutral-300 dark:border-neutral-700 bg-transparent font-mono"
            />
          </div>
          <div>
            <label className="block text-neutral-500 mb-1">Per-Trade Risk (%)</label>
            <input
              type="number"
              step="0.1"
              min="0.1"
              max="10"
              value={config.perTradeRiskPct}
              onChange={(e) => setConfig({ ...config, perTradeRiskPct: Number(e.target.value) })}
              className="w-full px-2.5 py-1.5 rounded border border-neutral-300 dark:border-neutral-700 bg-transparent font-mono"
            />
          </div>
          <div>
            <label className="block text-neutral-500 mb-1">Min Risk/Reward</label>
            <input
              type="number"
              step="0.1"
              min="0.5"
              max="10"
              value={config.minRiskRewardRatio}
              onChange={(e) => setConfig({ ...config, minRiskRewardRatio: Number(e.target.value) })}
              className="w-full px-2.5 py-1.5 rounded border border-neutral-300 dark:border-neutral-700 bg-transparent font-mono"
            />
          </div>
          <div>
            <label className="block text-neutral-500 mb-1">Max Spread (%)</label>
            <input
              type="number"
              step="0.05"
              min="0.01"
              max="10"
              value={config.maxSpreadPct}
              onChange={(e) => setConfig({ ...config, maxSpreadPct: Number(e.target.value) })}
              className="w-full px-2.5 py-1.5 rounded border border-neutral-300 dark:border-neutral-700 bg-transparent font-mono"
            />
          </div>
          <div>
            <label className="block text-neutral-500 mb-1">Min Liquidity ($)</label>
            <input
              type="number"
              step="500"
              min="0"
              value={config.minLiquidityUsd}
              onChange={(e) => setConfig({ ...config, minLiquidityUsd: Number(e.target.value) })}
              className="w-full px-2.5 py-1.5 rounded border border-neutral-300 dark:border-neutral-700 bg-transparent font-mono"
            />
          </div>
          <div>
            <label className="block text-neutral-500 mb-1">Max ATR Volatility (%)</label>
            <input
              type="number"
              step="0.5"
              min="0.5"
              max="50"
              value={config.maxVolatilityAtrPct}
              onChange={(e) => setConfig({ ...config, maxVolatilityAtrPct: Number(e.target.value) })}
              className="w-full px-2.5 py-1.5 rounded border border-neutral-300 dark:border-neutral-700 bg-transparent font-mono"
            />
          </div>
          <div>
            <label className="block text-neutral-500 mb-1">Max Loss Streak / Staleness (ms)</label>
            <div className="flex gap-1">
              <input
                type="number"
                step="1"
                min="1"
                max="20"
                value={config.maxConsecutiveLosses}
                onChange={(e) =>
                  setConfig({ ...config, maxConsecutiveLosses: Number(e.target.value) })
                }
                className="w-1/3 px-2 py-1.5 rounded border border-neutral-300 dark:border-neutral-700 bg-transparent font-mono"
              />
              <input
                type="number"
                step="5000"
                min="5000"
                value={config.maxDataStalenessMs}
                onChange={(e) =>
                  setConfig({ ...config, maxDataStalenessMs: Number(e.target.value) })
                }
                className="w-2/3 px-2 py-1.5 rounded border border-neutral-300 dark:border-neutral-700 bg-transparent font-mono"
              />
            </div>
          </div>

          <div className="col-span-2 md:col-span-4 flex items-center gap-3 pt-1">
            <button
              type="submit"
              disabled={saving}
              className="px-4 py-1.5 rounded bg-orange-500 text-black font-semibold hover:bg-orange-400 disabled:opacity-50"
            >
              {saving ? 'Saving...' : 'Save Risk Parameters'}
            </button>
            {msg && <span className="font-mono text-emerald-500">{msg}</span>}
            {error && <span className="font-mono text-rose-500">{error}</span>}
          </div>
        </form>
      </Panel>

      <Panel title="Risk Decision Audit Log">
        {events.length === 0 ? (
          <EmptyState
            title="No Risk Events Logged"
            description="Every order check and kill-switch toggle is recorded here."
          />
        ) : (
          <div className="space-y-2 text-xs">
            {events.map((ev) => (
              <div
                key={ev.id}
                className="flex flex-wrap items-center justify-between gap-2 py-2 border-b border-neutral-100 dark:border-neutral-800/70"
              >
                <div>
                  <span
                    className={`font-mono font-semibold mr-2 ${
                      ev.decision === 'APPROVED' ? 'text-emerald-500' : 'text-rose-500'
                    }`}
                  >
                    {ev.decision}
                  </span>
                  <span className="font-mono">{ev.symbol}</span> ·{' '}
                  <span className="text-neutral-500">{ev.reason}</span>
                </div>
                <span className="font-mono text-neutral-500">
                  {new Date(ev.createdAt).toLocaleString()}
                </span>
              </div>
            ))}
          </div>
        )}
      </Panel>
    </div>
  );
}

export function MarketDataPage() {
  const { user, signIn } = useAuth();
  const [reports, setReports] = useState<DataQualityReport[]>([]);
  const [revisions, setRevisions] = useState<CandleRevisionRecord[]>([]);
  const [availableSymbols, setAvailableSymbols] = useState<string[]>([...DEFAULT_WATCHLIST_SYMBOLS]);
  const [symbol, setSymbol] = useState('BTCUSD');
  const [timeframe, setTimeframe] = useState<Timeframe>('15m');
  const [running, setRunning] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const load = async () => {
    setError(null);
    const [monRes, revRes, mktRes] = await Promise.all([
      apiGet<{ qualityReports: DataQualityReport[] }>('/monitoring'),
      apiGet<{ revisions: CandleRevisionRecord[] }>('/markets/revisions').catch(() => ({
        revisions: [],
      })),
      apiGet<{ availableSymbols?: string[]; watchlist?: string[] }>('/markets/overview').catch(() => ({
        availableSymbols: [],
        watchlist: [...DEFAULT_WATCHLIST_SYMBOLS],
      })),
    ]);
    setReports(monRes.qualityReports);
    setRevisions(revRes.revisions);
    const merged = Array.from(
      new Set([
        ...(mktRes.watchlist || DEFAULT_WATCHLIST_SYMBOLS),
        ...(mktRes.availableSymbols || []),
      ])
    );
    if (merged.length > 0) setAvailableSymbols(merged);
  };

  useEffect(() => {
    void load().catch((err) => setError(err instanceof Error ? err.message : 'Failed to load data reports'));
  }, []);

  const handleBackfill = async () => {
    if (!user) {
      await signIn();
      return;
    }
    setRunning(true);
    setError(null);
    try {
      await apiPost('/markets/backfill', { symbol, timeframe, bars: 500 });
      await load();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Backfill failed');
    } finally {
      setRunning(false);
    }
  };

  return (
    <div className="space-y-4">
      <Panel
        title="Market Data Quality & Historical Backfill"
        subtitle="Idempotent candle persistence, gap detection, duplicate rejection, and live revision tracking"
        action={
          <div className="flex items-center gap-2">
            <select
              value={symbol}
              onChange={(e) => setSymbol(e.target.value)}
              className="px-2.5 py-1.5 text-xs font-mono rounded border border-neutral-300 dark:border-neutral-700 bg-transparent"
            >
              {availableSymbols.map((s) => (
                <option key={s} value={s} className="bg-[#111318]">
                  {s}
                </option>
              ))}
            </select>
            <select
              value={timeframe}
              onChange={(e) => setTimeframe(e.target.value as Timeframe)}
              className="px-2.5 py-1.5 text-xs font-mono rounded border border-neutral-300 dark:border-neutral-700 bg-transparent"
            >
              {SUPPORTED_TIMEFRAMES.map((tf) => (
                <option key={tf} value={tf} className="bg-[#111318]">
                  {tf}
                </option>
              ))}
            </select>
            <button
              type="button"
              onClick={() => void handleBackfill()}
              disabled={running}
              className="px-3 py-1.5 text-xs font-semibold rounded bg-orange-500 text-black hover:bg-orange-400 disabled:opacity-50"
            >
              {running ? 'Backfilling...' : 'Trigger Backfill'}
            </button>
          </div>
        }
      >
        {error && <p className="text-xs text-rose-500 font-mono mb-3">{error}</p>}

        <table className="w-full text-xs">
          <thead>
            <tr className="text-neutral-500 border-b border-neutral-200 dark:border-neutral-800">
              <th className="text-left py-2">Series</th>
              <th className="text-right py-2">Candles</th>
              <th className="text-right py-2">Missing Gaps</th>
              <th className="text-right py-2">Duplicates Rejected</th>
              <th className="text-right py-2">Revisions</th>
              <th className="text-left py-2 pl-4">Freshness</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-neutral-100 dark:divide-neutral-800/70">
            {reports.map((r) => (
              <tr key={`${r.symbol}_${r.timeframe}`}>
                <td className="py-2 font-mono font-semibold">
                  {r.symbol} · {r.timeframe}
                </td>
                <td className="py-2 text-right font-mono tabular-nums">{r.candleCount}</td>
                <td className="py-2 text-right font-mono tabular-nums">
                  {r.missingIntervals.length}
                </td>
                <td className="py-2 text-right font-mono tabular-nums">{r.duplicateRejections}</td>
                <td className="py-2 text-right font-mono tabular-nums">{r.revisionCount}</td>
                <td className="py-2 pl-4">
                  <StatusText
                    label={r.isStale ? 'STALE' : 'FRESH'}
                    tone={r.isStale ? 'warning' : 'healthy'}
                  />
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </Panel>

      <Panel title="Candle Revision Audit Log" subtitle="Tracks intra-bar live WS updates and corrections">
        {revisions.length === 0 ? (
          <p className="text-xs text-neutral-500">No candle revisions logged yet.</p>
        ) : (
          <div className="overflow-x-auto max-h-64">
            <table className="w-full text-xs font-mono">
              <thead>
                <tr className="text-neutral-500 border-b border-neutral-200 dark:border-neutral-800">
                  <th className="text-left py-2">Series</th>
                  <th className="text-left py-2">Bar Time</th>
                  <th className="text-right py-2">Prev Close</th>
                  <th className="text-right py-2">New Close</th>
                  <th className="text-left py-2 pl-4">Source</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-neutral-100 dark:divide-neutral-800/70">
                {revisions.slice(0, 30).map((rev) => (
                  <tr key={rev.id}>
                    <td className="py-1.5">
                      {rev.symbol} · {rev.timeframe}
                    </td>
                    <td className="py-1.5">{new Date(rev.timestamp * 1000).toLocaleString()}</td>
                    <td className="py-1.5 text-right">{rev.prevClose}</td>
                    <td className="py-1.5 text-right">{rev.newClose}</td>
                    <td className="py-1.5 pl-4 text-neutral-400">{rev.source}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </Panel>
    </div>
  );
}

export function SystemMonitoringPage() {
  const [status, setStatus] = useState<SystemMonitoringStatus | null>(null);
  const [events, setEvents] = useState<SystemEventRecord[]>([]);
  const [rateLimits, setRateLimits] = useState<RateLimitDiagnostics | null>(null);

  useEffect(() => {
    const load = () =>
      void apiGet<{
        status: SystemMonitoringStatus;
        events: SystemEventRecord[];
        rateLimits?: RateLimitDiagnostics;
      }>('/monitoring')
        .then((res) => {
          setStatus(res.status);
          setEvents(res.events);
          if (res.rateLimits) setRateLimits(res.rateLimits);
        })
        .catch(() => undefined);
    load();
    const timer = window.setInterval(load, 20_000);
    return () => clearInterval(timer);
  }, []);

  if (!status) return null;

  return (
    <div className="space-y-4">
      <div className="grid grid-cols-2 md:grid-cols-4 gap-3">
        <StatCell
          label="Public Market Data"
          value={status.publicMarketDataStatus}
          tone={status.publicMarketDataStatus === 'PUBLIC_MARKET_DATA_CONNECTED' ? 'positive' : 'warning'}
          subtext={`REST: ${status.restApiStatus.toUpperCase()} · Worker: ${status.workerStatus}`}
        />
        <StatCell
          label="Delta Testnet WebSocket"
          value={status.wsStatus.toUpperCase()}
          tone={status.wsStatus === 'connected' ? 'positive' : 'warning'}
          subtext={`Reconnects: ${status.reconnectionCount} (Independent of Vite HMR)`}
        />
        <StatCell
          label="Private Account API"
          value={status.privateAccountApiStatus}
          tone={
            status.privateAccountApiStatus === 'PRIVATE_ACCOUNT_API_CONNECTED'
              ? 'positive'
              : status.privateAccountApiStatus === 'PRIVATE_ACCOUNT_API_UNCONFIGURED'
                ? 'neutral'
                : 'negative'
          }
          subtext={
            status.outboundIp
              ? `Outbound IP: ${status.outboundIp}`
              : `Mode: ${status.tradingMode} (Read-Only)`
          }
        />
        <StatCell
          label="Persistence & Services"
          value={status.databaseHealth.toUpperCase()}
          tone={status.persistenceFailures === 0 ? 'positive' : 'negative'}
          subtext={`Uptime: ${status.uptimeSeconds}s · Gemini: ${status.geminiStatus}`}
        />
      </div>

      {status.privateAccountApiStatus === 'PRIVATE_ACCOUNT_API_DISCONNECTED' && status.privateAccountError && (
        <Panel
          title="Private Account Authentication Diagnostic"
          subtitle="Public market data remains connected; private account calls are paused under retry cooldown."
        >
          <div className="text-xs space-y-2">
            <p className="text-rose-600 dark:text-rose-400 font-medium">{status.privateAccountError}</p>
            <div className="grid grid-cols-1 sm:grid-cols-3 gap-2 font-mono text-[11px] bg-neutral-100 dark:bg-neutral-900/70 rounded p-2.5">
              <div>Status: {status.privateAccountApiStatus}</div>
              <div>Server Outbound IP: {status.outboundIp || 'Not observed yet'}</div>
              <div>
                Next Retry:{' '}
                {status.privateAuthNextRetryAt
                  ? new Date(status.privateAuthNextRetryAt).toLocaleTimeString()
                  : 'On manual check'}
              </div>
            </div>
          </div>
        </Panel>
      )}

      {rateLimits && (
        <Panel
          title="API & Upstream Rate-Limit Hardening"
          subtitle="Request deduplication, jittered retry backoff, TTL caching & upstream circuit-breaker health"
        >
          <div className="grid grid-cols-1 md:grid-cols-3 gap-3 text-xs font-mono tabular-nums">
            <div className="border border-neutral-200 dark:border-neutral-800 rounded p-3 space-y-1">
              <div className="font-sans font-semibold text-neutral-800 dark:text-neutral-200">
                Express /api Limiter
              </div>
              <div>
                Read/Write Caps: {rateLimits.backendLimiter.maxReadRequests}R /{' '}
                {rateLimits.backendLimiter.maxWriteRequests}W per min
              </div>
              <div>
                Allowed: {rateLimits.backendLimiter.totalAllowed} · 429 Blocks:{' '}
                {rateLimits.backendLimiter.totalRejected429}
              </div>
            </div>
            {rateLimits.deltaRest && (
              <div className="border border-neutral-200 dark:border-neutral-800 rounded p-3 space-y-1">
                <div className="font-sans font-semibold text-neutral-800 dark:text-neutral-200">
                  Delta Testnet REST Client
                </div>
                <div>
                  Requests: {rateLimits.deltaRest.totalRequests} · Cache Hits:{' '}
                  {rateLimits.deltaRest.cacheHits} · Dedup:{' '}
                  {rateLimits.deltaRest.deduplicatedInFlightHits}
                </div>
                <div>
                  429s: {rateLimits.deltaRest.rateLimit429Count} · Circuit:{' '}
                  {rateLimits.deltaRest.circuitOpenUntil ? 'OPEN' : 'CLOSED'}
                </div>
              </div>
            )}
            {rateLimits.gemini && (
              <div className="border border-neutral-200 dark:border-neutral-800 rounded p-3 space-y-1">
                <div className="font-sans font-semibold text-neutral-800 dark:text-neutral-200">
                  Gemini Analyzer Client
                </div>
                <div>
                  Calls: {rateLimits.gemini.totalCalls} · Cache Hits: {rateLimits.gemini.cacheHits}{' '}
                  · Dedup: {rateLimits.gemini.deduplicatedHits}
                </div>
                <div>
                  429s: {rateLimits.gemini.rateLimitHits} · Cooldown:{' '}
                  {rateLimits.gemini.cooldownUntil ? 'ACTIVE' : 'NONE'}
                </div>
              </div>
            )}
          </div>
        </Panel>
      )}

      <Panel
        title="Structured System Event Log"
        subtitle={`Last market update: ${
          status.lastMarketDataUpdate ? new Date(status.lastMarketDataUpdate).toLocaleString() : '—'
        } · Last backfill: ${
          status.lastSuccessfulBackfill ? new Date(status.lastSuccessfulBackfill).toLocaleString() : '—'
        }`}
      >
        <div className="space-y-1.5 text-xs font-mono max-h-[420px] overflow-y-auto">
          {events.map((e) => (
            <div
              key={e.id}
              className="flex flex-wrap items-center justify-between gap-2 py-1.5 border-b border-neutral-100 dark:border-neutral-800/70"
            >
              <div>
                <span
                  className={`mr-2 font-semibold ${
                    e.level === 'ERROR' || e.level === 'CRITICAL'
                      ? 'text-rose-500'
                      : e.level === 'WARN'
                        ? 'text-amber-500'
                        : 'text-emerald-500'
                  }`}
                >
                  [{e.level}]
                </span>
                <span className="text-neutral-400 mr-2">{e.component}:</span>
                <span>{e.message}</span>
              </div>
              <span className="text-neutral-500">{new Date(e.createdAt).toLocaleTimeString()}</span>
            </div>
          ))}
        </div>
      </Panel>
    </div>
  );
}

export function SettingsPage() {
  const { user, signIn, firestoreStatus } = useAuth();
  const [defaultSymbol, setDefaultSymbol] = useState('BTCUSD');
  const [defaultTimeframe, setDefaultTimeframe] = useState<Timeframe>('15m');
  const [status, setStatus] = useState<string | null>(null);
  const [deltaStatus, setDeltaStatus] = useState<DeltaConnectionStatus | null>(null);
  const [deltaChecking, setDeltaChecking] = useState(false);
  const [exchanges, setExchanges] = useState<ExchangeRegistryItem[]>([]);
  const [selectedExchangeId, setSelectedExchangeId] = useState<string>(DEFAULT_EXCHANGE_ID);

  const checkDeltaConnection = async (force = false) => {
    setDeltaChecking(true);
    try {
      const res = await apiGet<DeltaConnectionStatus>(force ? '/delta/status?force=true' : '/delta/status');
      setDeltaStatus(res);
    } catch (err) {
      setDeltaStatus({
        connected: false,
        publicMarketDataConnected: false,
        privateAccountApiConnected: false,
        publicMarketDataStatus: 'PUBLIC_MARKET_DATA_DISCONNECTED',
        privateAccountApiStatus: 'PRIVATE_ACCOUNT_API_DISCONNECTED',
        status: 'api_error',
        tradingMode: 'DEMO',
        readOnlyMode: true,
        orderExecutionEnabled: false,
        environment: 'DELTA_INDIA_TESTNET',
        restBaseUrl: 'https://cdn-ind.testnet.deltaex.org',
        wsUrl: 'wss://socket-ind-pub.testnet.deltaex.org',
        credentialsConfigured: false,
        environmentValid: false,
        accountVerified: false,
        outboundIp: null,
        message: err instanceof Error ? err.message : 'Failed to query Delta testnet status',
        account: null,
        checkedAt: new Date().toISOString(),
      });
    } finally {
      setDeltaChecking(false);
    }
  };

  useEffect(() => {
    void checkDeltaConnection(false);
    void apiGet<{ exchanges: ExchangeRegistryItem[] }>('/exchanges')
      .then((res) => setExchanges(res.exchanges))
      .catch(() => undefined);
  }, []);

  useEffect(() => {
    if (!user?.uid) return;
    void loadOperatorSettingsDoc(user.uid).then((saved) => {
      if (!saved) return;
      if (saved.defaultSymbol) setDefaultSymbol(saved.defaultSymbol);
      if (saved.defaultTimeframe) setDefaultTimeframe(saved.defaultTimeframe as Timeframe);
    });
  }, [user?.uid]);

  const handleSaveToFirestore = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!user) {
      await signIn();
      return;
    }
    setStatus('Saving to Cloud Firestore...');
    try {
      await syncOperatorSettingsDoc(user.uid, {
        defaultSymbol,
        defaultTimeframe,
        theme: document.documentElement.classList.contains('dark') ? 'dark' : 'light',
        killSwitchActive: false,
      });
      setStatus('Operator preferences synced to Cloud Firestore.');
    } catch (err) {
      setStatus(err instanceof Error ? err.message : 'Firestore sync failed');
    }
  };

  return (
    <div className="space-y-4 max-w-4xl">
      <AccountConnectPanel
        exchanges={exchanges}
        selectedExchangeId={selectedExchangeId}
        onExchangeChange={(id) => setSelectedExchangeId(id)}
        serverEnvConfigured={Boolean(deltaStatus?.credentialsConfigured)}
      />

      <Panel
        title="Delta Exchange India Testnet (Authenticated Diagnostics)"
        subtitle="Separates public market data connectivity from private authenticated account API health · Order execution remains disabled"
        action={
          <button
            type="button"
            onClick={() => void checkDeltaConnection(true)}
            disabled={deltaChecking}
            className="px-3 py-1.5 text-xs font-semibold rounded border border-neutral-300 dark:border-neutral-700 hover:bg-neutral-100 dark:hover:bg-neutral-800 disabled:opacity-50"
          >
            {deltaChecking ? 'Checking...' : 'Verify Connection'}
          </button>
        }
      >
        {!deltaStatus ? (
          <p className="text-xs font-mono text-neutral-500">Checking Delta India Testnet connectivity...</p>
        ) : (
          <div className="space-y-3 text-xs">
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
              <div className="rounded border border-neutral-200 dark:border-neutral-800 px-3 py-2 flex items-center justify-between gap-2">
                <span className="text-neutral-500">Public Market Data</span>
                <StatusText
                  label={deltaStatus.publicMarketDataStatus}
                  tone={
                    deltaStatus.publicMarketDataStatus === 'PUBLIC_MARKET_DATA_CONNECTED'
                      ? 'healthy'
                      : deltaStatus.publicMarketDataStatus === 'PUBLIC_MARKET_DATA_DEGRADED'
                        ? 'warning'
                        : 'error'
                  }
                />
              </div>
              <div className="rounded border border-neutral-200 dark:border-neutral-800 px-3 py-2 flex items-center justify-between gap-2">
                <span className="text-neutral-500">Private Account API</span>
                <StatusText
                  label={deltaStatus.privateAccountApiStatus}
                  tone={
                    deltaStatus.privateAccountApiConnected
                      ? 'healthy'
                      : deltaStatus.privateAccountApiStatus === 'PRIVATE_ACCOUNT_API_UNCONFIGURED'
                        ? 'warning'
                        : 'error'
                  }
                />
              </div>
            </div>

            <div className="flex flex-wrap items-center justify-between gap-2">
              <StatusText
                label={
                  deltaStatus.privateAccountApiConnected && deltaStatus.connected
                    ? 'PRIVATE ACCOUNT VERIFIED (READ-ONLY DEMO)'
                    : deltaStatus.status === 'missing_credentials'
                      ? 'PRIVATE ACCOUNT UNCONFIGURED'
                      : deltaStatus.status === 'environment_error'
                        ? 'ENVIRONMENT BLOCKED'
                        : deltaStatus.status === 'auth_failed'
                          ? 'PRIVATE AUTH FAILED'
                          : 'PRIVATE API ERROR'
                }
                tone={
                  deltaStatus.privateAccountApiConnected && deltaStatus.connected
                    ? 'healthy'
                    : deltaStatus.status === 'missing_credentials'
                      ? 'warning'
                      : 'error'
                }
              />
              <span className="font-mono text-neutral-500">
                Mode: {deltaStatus.tradingMode} · Execution:{' '}
                {deltaStatus.orderExecutionEnabled ? 'Enabled' : 'Disabled'}
              </span>
            </div>

            <p className="text-neutral-700 dark:text-neutral-300">{deltaStatus.message}</p>

            {!deltaStatus.privateAccountApiConnected && deltaStatus.outboundIp && (
              <div className="border border-amber-500/35 bg-amber-500/5 rounded p-3 space-y-1.5">
                <div className="font-mono font-semibold text-amber-600 dark:text-amber-400">
                  Server-Observed Outbound IP: {deltaStatus.outboundIp}
                </div>
                <p className="text-neutral-600 dark:text-neutral-300">
                  Your Delta Exchange India Testnet API key must whitelist this outbound IP ({deltaStatus.outboundIp}). Note: Preview servers hosted in Google Cloud Singapore (asia-southeast1) emit a Singapore egress IP, which Delta Exchange India may reject as a non-Indian IP address. To connect a private Delta India account, deploy/run the backend in an Indian region (e.g., asia-south1 Mumbai or an Indian host) and whitelist that Indian IP, or use public market data + local DEMO simulation here.
                </p>
              </div>
            )}

            <div className="grid grid-cols-1 sm:grid-cols-2 gap-2 font-mono text-[11px] bg-neutral-100 dark:bg-neutral-900/70 rounded p-3">
              <div>REST: {deltaStatus.restBaseUrl}</div>
              <div>WS: {deltaStatus.wsUrl}</div>
              <div>Env Validated: {deltaStatus.environmentValid ? 'Yes (Testnet)' : 'No'}</div>
              <div>Credentials Present: {deltaStatus.credentialsConfigured ? 'Yes (Server-Only)' : 'No'}</div>
              <div>Server Outbound IP: {deltaStatus.outboundIp || 'Not observed'}</div>
              <div>
                Next Auto-Retry:{' '}
                {deltaStatus.nextRetryAt
                  ? new Date(deltaStatus.nextRetryAt).toLocaleTimeString()
                  : 'None active'}
              </div>
              {deltaStatus.account && (
                <>
                  <div>Account ID: {deltaStatus.account.userId}</div>
                  <div>Identity: {deltaStatus.account.accountName}</div>
                  {deltaStatus.account.emailMasked && (
                    <div>Email: {deltaStatus.account.emailMasked}</div>
                  )}
                  <div>Testnet Verified: {deltaStatus.account.validatedTestnet ? 'Yes' : 'No'}</div>
                </>
              )}
            </div>
          </div>
        )}
      </Panel>

      <Panel
        title="Terminal & Cloud Firestore Preferences"
        subtitle={`Trading Mode: DEMO (Locked) · Firestore Status: ${firestoreStatus}`}
      >
        <form onSubmit={handleSaveToFirestore} className="space-y-4 text-xs">
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <div>
              <label className="block text-neutral-500 mb-1">Default Market Symbol</label>
              <select
                value={defaultSymbol}
                onChange={(e) => setDefaultSymbol(e.target.value)}
                className="w-full px-2.5 py-1.5 rounded border border-neutral-300 dark:border-neutral-700 bg-transparent font-mono"
              >
                {DEFAULT_WATCHLIST_SYMBOLS.map((s) => (
                  <option key={s} value={s} className="bg-[#111318]">
                    {s}
                  </option>
                ))}
              </select>
            </div>
            <div>
              <label className="block text-neutral-500 mb-1">Default Timeframe</label>
              <select
                value={defaultTimeframe}
                onChange={(e) => setDefaultTimeframe(e.target.value as Timeframe)}
                className="w-full px-2.5 py-1.5 rounded border border-neutral-300 dark:border-neutral-700 bg-transparent font-mono"
              >
                {SUPPORTED_TIMEFRAMES.map((tf) => (
                  <option key={tf} value={tf} className="bg-[#111318]">
                    {tf}
                  </option>
                ))}
              </select>
            </div>
          </div>

          <button
            type="submit"
            className="px-4 py-2 rounded bg-orange-500 text-black font-semibold hover:bg-orange-400"
          >
            {user ? 'Sync Preferences to Firestore' : 'Sign In with Google to Sync'}
          </button>

          {status && <p className="font-mono text-neutral-400">{status}</p>}
        </form>
      </Panel>

      <Panel
        title="Server-Side Secrets & Exchange Security"
        subtitle="Private API credentials are never stored in browser code or Firestore client documents"
      >
        <div className="space-y-2 text-xs text-neutral-600 dark:text-neutral-400">
          <p>
            <strong className="text-neutral-800 dark:text-neutral-200">Trading Mode Lock:</strong>{' '}
            <code className="font-mono">TRADING_MODE=DEMO</code> is enforced on both backend and
            Firestore security rules. Live real-money execution is disabled.
          </p>
          <p>
            <strong className="text-neutral-800 dark:text-neutral-200">
              Delta Exchange India Testnet:
            </strong>{' '}
            Set <code className="font-mono">DELTA_API_KEY</code> and{' '}
            <code className="font-mono">DELTA_API_SECRET</code> in server-side Secrets to enable
            authenticated read-only account, balance, position, and open-order verification on{' '}
            <code className="font-mono">https://cdn-ind.testnet.deltaex.org</code>.
          </p>
          <p>
            <strong className="text-neutral-800 dark:text-neutral-200">Gemini AI Service:</strong>{' '}
            Configured via server-side <code className="font-mono">GEMINI_API_KEY</code> in{' '}
            <strong>Settings &gt; Secrets</strong>.
          </p>
        </div>
      </Panel>
    </div>
  );
}
