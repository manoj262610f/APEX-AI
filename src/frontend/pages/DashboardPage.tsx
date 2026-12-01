import { AlertTriangle, Pause, Play, ShieldAlert, Square } from 'lucide-react';
import { useCallback, useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import {
  DEFAULT_EXCHANGE_ID,
  DEFAULT_PROFIT_TARGET_PRESETS_INR,
} from '../../shared/constants/trading.ts';
import type {
  AutonomousActivityEvent,
  AutonomousSessionState,
  CalibratedPredictionResult,
  ClosedTradeRecord,
  ConnectedExchangeAccountSummary,
  DemoPositionRecord,
  ExchangeRegistryItem,
  FxRateQuote,
  MarketAnalysisReport,
  NormalizedTicker,
  OpportunityScoreReport,
  PortfolioSummary,
  ProfitTargetPlan,
  SystemMonitoringStatus,
  ValidatedExchangeInstrument,
} from '../../shared/types/trading.ts';
import { AccountConnectPanel } from '../components/AccountConnectPanel.tsx';
import {
  EmptyState,
  formatInr,
  formatPrice,
  formatUsd,
  Panel,
  StatCell,
  StatusText,
} from '../components/UiPrimitives.tsx';
import { useAuth } from '../hooks/useAuth.tsx';
import type { LiveTerminalState } from '../hooks/useLiveSocket.ts';
import { apiGet, apiPost, subscribeActiveAccountChange } from '../services/api.ts';

interface DashboardPayload {
  monitoring: SystemMonitoringStatus;
  portfolio: PortfolioSummary;
  accountId: string | null;
  marketVolatilityPct: number | null;
  activeStrategiesCount: number;
  openPositions: DemoPositionRecord[];
  tickers: NormalizedTicker[];
}

interface AutonomousStatusResponse {
  session: AutonomousSessionState;
  activity: AutonomousActivityEvent[];
  closedTrades: ClosedTradeRecord[];
  fxQuote: FxRateQuote | null;
  opportunity?: OpportunityScoreReport | null;
}

interface PreviewTargetPayload {
  fxQuote: FxRateQuote;
  analysis: MarketAnalysisReport;
  plan: ProfitTargetPlan;
  prediction: CalibratedPredictionResult | null;
}

export function DashboardPage({ liveState }: { liveState: LiveTerminalState }) {
  const { user, signIn } = useAuth();
  const [dashboard, setDashboard] = useState<DashboardPayload | null>(null);
  const [autoData, setAutoData] = useState<AutonomousStatusResponse | null>(null);
  const [exchanges, setExchanges] = useState<ExchangeRegistryItem[]>([]);
  const [instruments, setInstruments] = useState<ValidatedExchangeInstrument[]>([]);
  const [instrumentsError, setInstrumentsError] = useState<string | null>(null);
  const [activeAccount, setActiveAccount] = useState<ConnectedExchangeAccountSummary | null>(null);

  // Operator workflow parameters
  const [exchangeId, setExchangeId] = useState<string>(DEFAULT_EXCHANGE_ID);
  const [symbol, setSymbol] = useState<string>('BTCUSD');
  const [targetNetInr, setTargetNetInr] = useState<string>('50');
  const [maxTrades, setMaxTrades] = useState<string>('100');
  const [leverage, setLeverage] = useState<number>(1);
  const [allowAiAdvisory, setAllowAiAdvisory] = useState<boolean>(true);
  const [inputsSynced, setInputsSynced] = useState<boolean>(false);

  const [preview, setPreview] = useState<PreviewTargetPayload | null>(null);
  const [previewLoading, setPreviewLoading] = useState<boolean>(false);
  const [previewError, setPreviewError] = useState<string | null>(null);
  const [actionBusy, setActionBusy] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [loading, setLoading] = useState<boolean>(true);
  const [error, setError] = useState<string | null>(null);

  const loadExchangesAndInstruments = useCallback(async (selectedExchange: string) => {
    try {
      const [exRes, instRes] = await Promise.all([
        apiGet<{ exchanges: ExchangeRegistryItem[]; defaultExchangeId?: string }>('/exchanges'),
        apiGet<{ instruments: ValidatedExchangeInstrument[] }>(
          `/instruments?exchangeId=${encodeURIComponent(selectedExchange)}&eligibleOnly=true`
        ),
      ]);
      setExchanges(exRes.exchanges);
      setInstruments(instRes.instruments);
      setInstrumentsError(null);
      setSymbol((prevSymbol) => {
        if (
          instRes.instruments.length > 0 &&
          !instRes.instruments.some((i) => i.symbol === prevSymbol)
        ) {
          return instRes.instruments[0].symbol;
        }
        return prevSymbol;
      });
    } catch (err) {
      setInstrumentsError(
        err instanceof Error ? err.message : 'Unable to load verified exchange instruments.'
      );
    }
  }, []);

  const loadAll = useCallback(async () => {
    try {
      const [dashRes, autoRes] = await Promise.all([
        apiGet<DashboardPayload>('/dashboard'),
        apiGet<AutonomousStatusResponse>('/autonomous/status'),
      ]);

      setDashboard(dashRes);
      setAutoData(autoRes);

      if (!inputsSynced && autoRes.session?.config) {
        if (autoRes.session.config.exchangeId) {
          setExchangeId(autoRes.session.config.exchangeId);
        }
        setSymbol(autoRes.session.config.symbol);
        setTargetNetInr(String(autoRes.session.config.targetNetProfitInr));
        setMaxTrades(String(autoRes.session.config.maxTrades));
        setLeverage(autoRes.session.config.leverage || 1);
        setAllowAiAdvisory(autoRes.session.config.allowAiAdvisory ?? true);
        setInputsSynced(true);
      }
      setError(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to load trading dashboard');
    } finally {
      setLoading(false);
    }
  }, [inputsSynced]);

  useEffect(() => {
    void loadExchangesAndInstruments(exchangeId);
  }, [exchangeId, loadExchangesAndInstruments]);

  useEffect(() => {
    void loadAll();
    const intervalMs = liveState.connected ? 25_000 : 12_000;
    const timer = window.setInterval(() => {
      void loadAll();
    }, intervalMs);
    return () => clearInterval(timer);
  }, [loadAll, liveState.connected]);

  useEffect(() => {
    return subscribeActiveAccountChange(() => {
      setInputsSynced(false);
      void loadAll();
    });
  }, [loadAll]);

  useEffect(() => {
    if (liveState.latestClosedTrade) {
      void loadAll();
    }
  }, [liveState.latestClosedTrade, loadAll]);

  useEffect(() => {
    const parsedTarget = Number(targetNetInr);
    if (!Number.isFinite(parsedTarget) || parsedTarget <= 0 || !symbol) return;

    const timer = window.setTimeout(() => {
      setPreviewLoading(true);
      void apiPost<PreviewTargetPayload>('/autonomous/preview-target', {
        exchangeId,
        symbol,
        targetNetProfitInr: parsedTarget,
        leverage,
      })
        .then((res) => {
          setPreview(res);
          setPreviewError(null);
        })
        .catch((err) => {
          setPreviewError(err instanceof Error ? err.message : 'Target calculation unavailable');
        })
        .finally(() => setPreviewLoading(false));
    }, 300);

    return () => clearTimeout(timer);
  }, [exchangeId, symbol, targetNetInr, leverage, activeAccount?.accountId]);

  const handleAction = async (
    kind: 'start' | 'pause' | 'stop' | 'emergency-stop'
  ) => {
    if (!user) {
      await signIn();
      return;
    }
    setActionError(null);
    setActionBusy(kind);
    try {
      if (kind === 'start') {
        const parsedTarget = Number(targetNetInr);
        const parsedMaxTrades = Number(maxTrades);
        if (!Number.isFinite(parsedTarget) || parsedTarget <= 0) {
          throw new Error('Enter a positive Target Net Profit in INR (e.g., 50).');
        }
        if (!Number.isInteger(parsedMaxTrades) || parsedMaxTrades < 1 || parsedMaxTrades > 500) {
          throw new Error('Max completed trades must be a whole number between 1 and 500.');
        }
        if (instruments.length === 0) {
          throw new Error('No verified tradeable instruments loaded from selected exchange.');
        }
        const res = await apiPost<{ session: AutonomousSessionState }>('/autonomous/start', {
          exchangeId,
          accountId: activeAccount?.accountId,
          symbol,
          targetNetProfitInr: parsedTarget,
          maxTrades: parsedMaxTrades,
          leverage,
          allowAiAdvisory,
        });
        setAutoData((prev) => (prev ? { ...prev, session: res.session } : prev));
      } else if (kind === 'pause') {
        const res = await apiPost<{ session: AutonomousSessionState }>('/autonomous/pause');
        setAutoData((prev) => (prev ? { ...prev, session: res.session } : prev));
      } else if (kind === 'stop') {
        const res = await apiPost<{ session: AutonomousSessionState }>('/autonomous/stop', {
          closeOpenPosition: true,
        });
        setAutoData((prev) => (prev ? { ...prev, session: res.session } : prev));
      } else {
        const res = await apiPost<{ session: AutonomousSessionState }>('/autonomous/emergency-stop', {
          reason: 'Operator clicked Emergency Stop from Dashboard',
        });
        setAutoData((prev) => (prev ? { ...prev, session: res.session } : prev));
      }
      await loadAll();
    } catch (err) {
      setActionError(err instanceof Error ? err.message : `Failed to execute ${kind}`);
    } finally {
      setActionBusy(null);
    }
  };

  if (loading && !dashboard) {
    return (
      <div className="grid grid-cols-2 md:grid-cols-4 gap-3">
        {Array.from({ length: 8 }).map((_, i) => (
          <div
            key={i}
            className="h-20 rounded-lg bg-neutral-200/60 dark:bg-neutral-800/50"
          />
        ))}
      </div>
    );
  }

  if (error && !dashboard) {
    return (
      <Panel title="Dashboard Unavailable">
        <p className="text-xs text-rose-500 font-mono">{error}</p>
      </Panel>
    );
  }

  if (!dashboard) return null;

  const p = dashboard.portfolio;
  const mon = liveState.monitoring ?? dashboard.monitoring;
  const session = liveState.autonomous ?? autoData?.session ?? null;
  const activityFeed =
    liveState.autonomousActivity.length > 0
      ? liveState.autonomousActivity
      : autoData?.activity ?? [];
  const closedTrades = autoData?.closedTrades ?? [];
  const fxQuote = preview?.fxQuote ?? autoData?.fxQuote ?? null;

  const sessionState = session?.state ?? 'STOPPED';
  const isRunning = ![
    'STOPPED',
    'PAUSED',
    'ERROR',
    'EMERGENCY_STOP',
  ].includes(sessionState);

  const selectedInstrument = instruments.find((i) => i.symbol === symbol) ?? null;
  const selectedTicker =
    liveState.tickers[symbol] ??
    dashboard.tickers.find((t) => t.symbol === symbol) ??
    null;

  const openPositions = dashboard.openPositions ?? [];
  const activePos = openPositions.find((pos) => pos.symbol === symbol) ?? openPositions[0] ?? null;
  const unavailText = p.credentialsConfigured ? 'Unavailable' : 'Unconfigured (Read-Only)';
  const winRatePct =
    session && session.completedTradesCount > 0
      ? ((session.winningTradesCount / session.completedTradesCount) * 100).toFixed(1)
      : '—';

  const unrealizedUsd = activePos?.unrealizedPnl ?? p.unrealizedPnl;
  const unrealizedInr =
    unrealizedUsd !== null && fxQuote && fxQuote.rate > 0 ? unrealizedUsd * fxQuote.rate : null;

  const stateTone: 'healthy' | 'warning' | 'error' | 'neutral' =
    sessionState === 'POSITION_OPEN' || sessionState === 'READY' || sessionState === 'ANALYSING'
      ? 'healthy'
      : sessionState === 'ERROR' || sessionState === 'EMERGENCY_STOP'
        ? 'error'
        : sessionState === 'PAUSED' || sessionState === 'RECONCILING'
          ? 'warning'
          : 'neutral';

  const accountReadyForExecution = Boolean(
    activeAccount?.verified || (mon.credentialsConfigured && mon.privateAccountApiStatus === 'PRIVATE_ACCOUNT_API_CONNECTED')
  );

  return (
    <div className="space-y-5">
      {/* Inline Encrypted Exchange Account Connection & Diagnostics */}
      <AccountConnectPanel
        exchanges={exchanges}
        selectedExchangeId={exchangeId}
        onExchangeChange={(id) => {
          setExchangeId(id);
        }}
        onAccountChanged={(acc) => {
          setActiveAccount(acc);
          if (acc?.exchangeId) setExchangeId(acc.exchangeId);
        }}
        serverEnvConfigured={mon.credentialsConfigured}
        compact
      />

      {/* Emergency Stop Incomplete Flatten Critical Alert */}
      {session?.emergencyFlattenIncomplete && (
        <div className="border border-rose-500/50 bg-rose-500/10 rounded-lg px-4 py-3 text-xs text-rose-500 font-medium">
          CRITICAL WARNING: Emergency Stop triggered, but {session.remainingOpenPositionsCount || 1} exchange position(s) remain unflattened. Verify and close directly on Delta Exchange Testnet immediately.
        </div>
      )}

      {/* Primary Autonomous Control Panel + Live Profit Target Preview */}
      <div className="grid grid-cols-1 xl:grid-cols-12 gap-4">
        <Panel
          title="Autonomous Profit-Target Controller"
          subtitle="Select verified exchange, cryptocurrency, INR target per trade, and trade cap — strictly DEMO / Testnet"
          className="xl:col-span-7"
          action={
            <StatusText
              label={
                session?.isPauseSupervisingPosition
                  ? 'ENGINE: PAUSED (SUPERVISING)'
                  : `ENGINE: ${sessionState}`
              }
              tone={stateTone}
            />
          }
        >
          <div className="space-y-4">
            <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3">
              {/* 1. Exchange Platform */}
              <label className="block space-y-1">
                <span className="text-xs font-medium text-neutral-600 dark:text-neutral-400">
                  1. Exchange Platform
                </span>
                <select
                  value={exchangeId}
                  disabled={isRunning || exchanges.length === 0}
                  onChange={(e) => setExchangeId(e.target.value)}
                  className="w-full px-3 py-2 text-xs font-mono font-semibold rounded-md border border-neutral-300 dark:border-neutral-700 bg-white dark:bg-[#0D0E12] disabled:opacity-60"
                >
                  {exchanges.length === 0 ? (
                    <option value={DEFAULT_EXCHANGE_ID}>Delta India Testnet (Loading...)</option>
                  ) : (
                    exchanges.map((ex) => (
                      <option key={ex.id} value={ex.id}>
                        {ex.shortName} (DEMO)
                      </option>
                    ))
                  )}
                </select>
                <div className="text-[11px] text-neutral-500">Verified adapter only</div>
              </label>

              {/* 2. Cryptocurrency */}
              <label className="block space-y-1">
                <span className="text-xs font-medium text-neutral-600 dark:text-neutral-400">
                  2. Cryptocurrency
                </span>
                <select
                  value={symbol}
                  disabled={isRunning || instruments.length === 0}
                  onChange={(e) => setSymbol(e.target.value)}
                  className="w-full px-3 py-2 text-xs font-mono font-semibold rounded-md border border-neutral-300 dark:border-neutral-700 bg-white dark:bg-[#0D0E12] disabled:opacity-60"
                >
                  {instruments.length === 0 ? (
                    <option value="">Unavailable — loading instruments</option>
                  ) : (
                    instruments.map((inst) => (
                      <option key={inst.symbol} value={inst.symbol}>
                        {inst.symbol}
                      </option>
                    ))
                  )}
                </select>
                <div className="text-[11px] font-mono tabular-nums text-neutral-500">
                  {selectedTicker
                    ? `Mark: $${formatPrice(selectedTicker.markPrice)}`
                    : instrumentsError || 'Loading feed...'}
                </div>
              </label>

              {/* 3. Target Net Profit INR */}
              <label className="block space-y-1">
                <span className="text-xs font-medium text-neutral-600 dark:text-neutral-400">
                  3. Target Net Profit / Trade (₹ INR)
                </span>
                <input
                  type="number"
                  min={1}
                  step="any"
                  disabled={isRunning}
                  value={targetNetInr}
                  onChange={(e) => setTargetNetInr(e.target.value)}
                  placeholder="50"
                  className="w-full px-3 py-2 text-xs font-mono tabular-nums font-semibold rounded-md border border-neutral-300 dark:border-neutral-700 bg-white dark:bg-[#0D0E12] disabled:opacity-60"
                />
                <div className="text-[11px] text-neutral-500">Target only (losses can occur)</div>
              </label>

              {/* 4. Max Completed Trades */}
              <label className="block space-y-1">
                <span className="text-xs font-medium text-neutral-600 dark:text-neutral-400">
                  4. Max Completed Trades
                </span>
                <input
                  type="number"
                  min={1}
                  max={500}
                  step={1}
                  disabled={isRunning}
                  value={maxTrades}
                  onChange={(e) => setMaxTrades(e.target.value)}
                  placeholder="100"
                  className="w-full px-3 py-2 text-xs font-mono tabular-nums font-semibold rounded-md border border-neutral-300 dark:border-neutral-700 bg-white dark:bg-[#0D0E12] disabled:opacity-60"
                />
                <div className="text-[11px] text-neutral-500">Rejected attempts do not count</div>
              </label>
            </div>

            {selectedInstrument && (
              <div className="text-[11px] font-mono text-neutral-500 flex flex-wrap items-center gap-x-4 gap-y-1 bg-neutral-50 dark:bg-[#0B0C10] px-3 py-1.5 rounded border border-neutral-200 dark:border-neutral-800/70">
                <span>Contract: {selectedInstrument.contractType}</span>
                <span>Value: {selectedInstrument.contractValue}</span>
                <span>Tick: {selectedInstrument.tickSize}</span>
                <span>Taker Fee: {(selectedInstrument.takerFeeRate * 100).toFixed(3)}%</span>
                <span>Settle: {selectedInstrument.settlingAsset}</span>
              </div>
            )}

            {/* Presets + Leverage + Advisory Toggle */}
            <div className="flex flex-wrap items-center justify-between gap-3 pt-1">
              <div className="flex flex-wrap items-center gap-1.5">
                <span className="text-xs text-neutral-500 mr-1">INR Targets:</span>
                {DEFAULT_PROFIT_TARGET_PRESETS_INR.map((amt) => (
                  <button
                    key={amt}
                    type="button"
                    disabled={isRunning}
                    onClick={() => setTargetNetInr(String(amt))}
                    className={`px-2.5 py-1 text-xs font-mono tabular-nums rounded border transition-colors disabled:opacity-50 ${
                      Number(targetNetInr) === amt
                        ? 'border-orange-500 bg-orange-500/15 text-orange-600 dark:text-orange-400 font-semibold'
                        : 'border-neutral-300 dark:border-neutral-700 hover:bg-neutral-100 dark:hover:bg-neutral-800'
                    }`}
                  >
                    ₹{amt}
                  </button>
                ))}
              </div>

              <div className="flex flex-wrap items-center gap-4">
                <label className="flex items-center gap-2 text-xs text-neutral-600 dark:text-neutral-400">
                  <span>Leverage Cap</span>
                  <select
                    value={leverage}
                    disabled={isRunning}
                    onChange={(e) => setLeverage(Number(e.target.value))}
                    className="px-2 py-1 text-xs font-mono rounded border border-neutral-300 dark:border-neutral-700 bg-white dark:bg-[#0D0E12]"
                  >
                    <option value={1}>1x</option>
                    <option value={2}>2x</option>
                    <option value={3}>3x</option>
                  </select>
                </label>

                <label className="flex items-center gap-2 text-xs text-neutral-600 dark:text-neutral-400 cursor-pointer">
                  <input
                    type="checkbox"
                    disabled={isRunning}
                    checked={allowAiAdvisory}
                    onChange={(e) => setAllowAiAdvisory(e.target.checked)}
                    className="rounded border-neutral-400"
                  />
                  <span>Gemini Advisory</span>
                </label>
              </div>
            </div>

            {/* Action Buttons */}
            <div className="flex flex-wrap items-center gap-2.5 pt-2 border-t border-neutral-200 dark:border-neutral-800">
              <button
                type="button"
                disabled={isRunning || actionBusy !== null || instruments.length === 0}
                onClick={() => void handleAction('start')}
                className="inline-flex items-center gap-1.5 px-4 py-2 text-xs font-semibold rounded-md bg-emerald-600 text-white hover:bg-emerald-500 disabled:opacity-45 transition-colors"
              >
                <Play className="w-3.5 h-3.5" />
                {actionBusy === 'start'
                  ? 'Starting...'
                  : sessionState === 'PAUSED'
                    ? 'Resume Trading'
                    : 'Start Autonomous Trading'}
              </button>

              <button
                type="button"
                disabled={!isRunning || actionBusy !== null}
                onClick={() => void handleAction('pause')}
                className="inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-medium rounded-md border border-neutral-300 dark:border-neutral-700 hover:bg-neutral-100 dark:hover:bg-neutral-800 disabled:opacity-40 transition-colors"
              >
                <Pause className="w-3.5 h-3.5" />
                Pause
              </button>

              <button
                type="button"
                disabled={sessionState === 'STOPPED' || actionBusy !== null}
                onClick={() => void handleAction('stop')}
                className="inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-medium rounded-md border border-neutral-300 dark:border-neutral-700 hover:bg-neutral-100 dark:hover:bg-neutral-800 disabled:opacity-40 transition-colors"
              >
                <Square className="w-3.5 h-3.5" />
                Stop Safely
              </button>

              <button
                type="button"
                disabled={actionBusy !== null}
                onClick={() => void handleAction('emergency-stop')}
                className="inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-semibold rounded-md bg-rose-600 text-white hover:bg-rose-500 disabled:opacity-45 transition-colors ml-auto"
              >
                <ShieldAlert className="w-3.5 h-3.5" />
                {actionBusy === 'emergency-stop' ? 'Halting...' : 'Emergency Stop'}
              </button>
            </div>

            {!accountReadyForExecution && (
              <div className="text-[11px] text-amber-600 dark:text-amber-400">
                Note: Trading execution requires a verified DEMO exchange account above. Pre-trade math and market feeds run live while unauthenticated.
              </div>
            )}

            {actionError && (
              <div className="text-xs font-mono text-rose-500 bg-rose-500/10 border border-rose-500/30 rounded px-3 py-2">
                {actionError}
              </div>
            )}

            {/* Current Engine Reason / Live Decision Readout */}
            <div className="bg-neutral-50 dark:bg-[#0B0C10] border border-neutral-200 dark:border-neutral-800/80 rounded-md px-3.5 py-2.5 text-xs space-y-1">
              <div className="flex items-center justify-between gap-2">
                <span className="font-semibold text-neutral-800 dark:text-neutral-200">
                  {session?.statusMessage || 'Idle. Configure inputs and press Start.'}
                </span>
                <span className="font-mono text-[11px] text-neutral-500 shrink-0">
                  {session?.completedTradesCount ?? 0} / {session?.config.maxTrades ?? maxTrades} Trades
                </span>
              </div>
              <p className="text-neutral-600 dark:text-neutral-400">
                {session?.waitingReason || preview?.analysis.waitingReason || 'Awaiting start.'}
              </p>
            </div>
          </div>
        </Panel>

        {/* Live Target Math & Pre-Start Max Risk Disclosure */}
        <Panel
          title="Profit Target Math & Risk Disclosure"
          subtitle="Verified USD/INR conversion, full round-trip fees, worst-case stop risk & calibrated win probability"
          className="xl:col-span-5"
          action={
            preview?.plan ? (
              <StatusText
                label={preview.plan.feasible ? 'FEASIBLE' : 'UNAVAILABLE'}
                tone={preview.plan.feasible ? 'healthy' : 'warning'}
              />
            ) : null
          }
        >
          {previewLoading && !preview ? (
            <p className="text-xs text-neutral-500 font-mono">Calculating target feasibility...</p>
          ) : previewError && !preview ? (
            <p className="text-xs text-rose-500 font-mono">{previewError}</p>
          ) : preview ? (
            <div className="space-y-3 text-xs">
              {!preview.plan.feasible && (
                <div className="flex items-start gap-2 border border-amber-500/35 bg-amber-500/10 rounded px-3 py-2 text-amber-700 dark:text-amber-300">
                  <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5" />
                  <span>{preview.plan.reason}</span>
                </div>
              )}

              <div className="grid grid-cols-2 gap-x-4 gap-y-2 font-mono tabular-nums">
                <div className="flex justify-between border-b border-neutral-100 dark:border-neutral-800/70 py-1">
                  <span className="text-neutral-500">Market Regime</span>
                  <span className="font-semibold uppercase">{preview.analysis.regime.replace(/_/g, ' ')}</span>
                </div>
                <div className="flex justify-between border-b border-neutral-100 dark:border-neutral-800/70 py-1">
                  <span className="text-neutral-500">Signal Decision</span>
                  <span
                    className={`font-semibold ${
                      preview.analysis.decision === 'BUY'
                        ? 'text-emerald-500'
                        : preview.analysis.decision === 'SELL'
                          ? 'text-rose-500'
                          : 'text-amber-500'
                    }`}
                  >
                    {preview.analysis.decision}
                  </span>
                </div>
                <div className="flex justify-between border-b border-neutral-100 dark:border-neutral-800/70 py-1">
                  <span className="text-neutral-500">Live USD/INR</span>
                  <span>
                    {preview.fxQuote.verified
                      ? `₹${preview.fxQuote.rate.toFixed(2)} (${preview.fxQuote.source})`
                      : 'Unavailable'}
                  </span>
                </div>
                <div className="flex justify-between border-b border-neutral-100 dark:border-neutral-800/70 py-1">
                  <span className="text-neutral-500">Safe Size</span>
                  <span className="font-semibold">
                    {preview.plan.quantity} {preview.plan.isInverseContract ? 'inv. ' : ''}contracts
                  </span>
                </div>
                <div className="flex justify-between border-b border-neutral-100 dark:border-neutral-800/70 py-1">
                  <span className="text-neutral-500">Entry / Stop Loss</span>
                  <span>
                    ${formatPrice(preview.plan.entryPrice)} / ${formatPrice(preview.plan.stopLossPrice)}
                  </span>
                </div>
                <div className="flex justify-between border-b border-neutral-100 dark:border-neutral-800/70 py-1">
                  <span className="text-neutral-500">Take Profit / R:R</span>
                  <span>
                    ${formatPrice(preview.plan.takeProfitPrice)} ({preview.plan.riskRewardRatio}R)
                  </span>
                </div>
                <div className="flex justify-between border-b border-neutral-100 dark:border-neutral-800/70 py-1">
                  <span className="text-neutral-500">Entry + Exit Fees</span>
                  <span className="text-neutral-400">
                    -${preview.plan.estimatedFeesUsd.toFixed(4)}
                  </span>
                </div>
                <div className="flex justify-between border-b border-neutral-100 dark:border-neutral-800/70 py-1">
                  <span className="text-neutral-500">Slip + Spread + Fund</span>
                  <span className="text-neutral-400">
                    -${(
                      preview.plan.estimatedSlippageUsd +
                      preview.plan.estimatedSpreadCostUsd +
                      preview.plan.estimatedFundingUsd
                    ).toFixed(4)}
                  </span>
                </div>
                <div className="flex justify-between py-1 font-semibold">
                  <span className="text-neutral-500">Target Net</span>
                  <span className="text-emerald-500">
                    {formatInr(preview.plan.estimatedNetProfitInr)} (${preview.plan.estimatedNetProfitUsd.toFixed(3)})
                  </span>
                </div>
                <div className="flex justify-between py-1 font-semibold">
                  <span className="text-neutral-500">Max Loss @ Stop</span>
                  <span className="text-rose-500">
                    -{formatInr(preview.plan.maxLossAtStopInr)}
                  </span>
                </div>
              </div>

              {preview.prediction && (
                <div className="pt-2 border-t border-neutral-200 dark:border-neutral-800 space-y-1 text-[11px] font-mono text-neutral-500">
                  <div className="flex items-center justify-between">
                    <span>
                      Calibrated Prob (TP &lt; SL):{' '}
                      <strong className="text-neutral-900 dark:text-neutral-100">
                        {(preview.prediction.tpBeforeSlProbability * 100).toFixed(1)}%
                      </strong>
                    </span>
                    <StatusText
                      label={preview.prediction.approved ? 'ML GATE PASS' : 'ML GATE HOLD'}
                      tone={preview.prediction.approved ? 'healthy' : 'warning'}
                    />
                  </div>
                  <div>
                    Brier={preview.prediction.brierScore} · n={preview.prediction.trainingSampleCount}
                    {preview.prediction.rejectionReason ? ` · ${preview.prediction.rejectionReason}` : ''}
                  </div>
                </div>
              )}

              <p className="text-[11px] text-neutral-500 pt-1 border-t border-neutral-200 dark:border-neutral-800">
                Profit targets represent net take-profit sizing objectives under risk caps and are not guaranteed; adverse market moves can trigger stop-losses.
              </p>
            </div>
          ) : null}
        </Panel>
      </div>

      {/* Real-Time Session & Demo Account Metrics */}
      <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-6 gap-3">
        <StatCell
          label="Available / Equity"
          value={formatUsd(p.availableBalance, unavailText)}
          subtext={`Equity: ${formatUsd(p.totalEquity, '—')} · Start: ${formatUsd(session?.startBalanceUsd, '—')}`}
        />
        <StatCell
          label="Realized Net P&L"
          value={formatInr(session?.realizedNetPnlInr ?? 0)}
          tone={
            (session?.realizedNetPnlUsd ?? 0) > 0
              ? 'positive'
              : (session?.realizedNetPnlUsd ?? 0) < 0
                ? 'negative'
                : 'neutral'
          }
          subtext={`USD: ${formatUsd(session?.realizedNetPnlUsd ?? 0)} (Gross ${formatUsd(session?.realizedGrossPnlUsd ?? 0)})`}
        />
        <StatCell
          label="Unrealized Open P&L"
          value={formatUsd(unrealizedUsd, '—')}
          tone={
            unrealizedUsd === null ? 'neutral' : unrealizedUsd >= 0 ? 'positive' : 'negative'
          }
          subtext={unrealizedInr !== null ? `Approx ${formatInr(unrealizedInr)}` : 'No open exposure'}
        />
        <StatCell
          label="Completed / Limit"
          value={`${session?.completedTradesCount ?? 0} / ${session?.config.maxTrades ?? maxTrades}`}
          subtext={`Won: ${session?.winningTradesCount ?? 0} (Target Met: ${session?.targetMetTradesCount ?? 0}) · Win: ${winRatePct}%`}
        />
        <StatCell
          label="Fees & Drawdown"
          value={`$${(session?.totalFeesPaidUsd ?? 0).toFixed(4)}`}
          subtext={`Max DD: ${(session?.maxDrawdownPct ?? 0).toFixed(2)}%`}
        />
        <StatCell
          label="Rejected / Unfilled"
          value={String(session?.rejectedAttemptsCount ?? 0)}
          subtext="Excluded from trade limit"
          tone={(session?.rejectedAttemptsCount ?? 0) > 0 ? 'warning' : 'neutral'}
        />
      </div>

      {/* Secondary AI & Quantitative Intelligence Readout (Zero Manual Clutter) */}
      {(preview?.analysis || session?.lastAnalysis) && (
        <Panel
          title="AI & Quantitative Intelligence"
          subtitle="Live regime classification, calibrated probabilities, target feasibility & data quality"
          action={
            <Link to="/performance" className="text-xs text-orange-500 hover:underline whitespace-nowrap">
              Performance &amp; Research
            </Link>
          }
        >
          {(() => {
            const activeAnalysis = preview?.analysis ?? session?.lastAnalysis ?? null;
            const activePred = preview?.prediction ?? session?.lastPrediction ?? null;
            const activeOpp =
              activeAnalysis?.opportunity ??
              session?.lastOpportunity ??
              autoData?.opportunity ??
              null;
            const v2Dec =
              activeOpp?.decision ??
              activeAnalysis?.v2Decision ??
              (activeAnalysis?.decision === 'BUY'
                ? 'LONG'
                : activeAnalysis?.decision === 'SELL'
                  ? 'SHORT'
                  : activeAnalysis?.decision ?? 'WAIT');
            return (
              <div className="grid grid-cols-2 sm:grid-cols-4 lg:grid-cols-8 gap-3 text-xs font-mono tabular-nums">
                <div>
                  <div className="text-neutral-500 font-sans">Market Regime</div>
                  <div className="font-semibold uppercase mt-0.5">
                    {(activeAnalysis?.regime ?? 'uncertain').replace(/_/g, ' ')}
                  </div>
                  <div className="text-[11px] text-neutral-500">
                    Conf {Math.round((activeAnalysis?.regimeConfidence ?? 0) * 100)}%
                  </div>
                </div>
                <div>
                  <div className="text-neutral-500 font-sans">AI Decision</div>
                  <div
                    className={`font-semibold mt-0.5 ${
                      v2Dec === 'LONG'
                        ? 'text-emerald-500'
                        : v2Dec === 'SHORT'
                          ? 'text-rose-500'
                          : 'text-amber-500'
                    }`}
                  >
                    {v2Dec}
                  </div>
                  <div className="text-[11px] text-neutral-500">
                    Score {activeOpp?.opportunityScore ?? activeAnalysis?.signalStrength ?? 0}/100
                  </div>
                </div>
                <div>
                  <div className="text-neutral-500 font-sans">Probabilities (L/S/NT)</div>
                  <div className="font-semibold mt-0.5">
                    {activePred?.longProbability !== undefined
                      ? `${Math.round(activePred.longProbability * 100)}% / ${Math.round((activePred.shortProbability ?? 0.5) * 100)}% / ${Math.round((activePred.noTradeProbability ?? 0) * 100)}%`
                      : '—'}
                  </div>
                  <div className="text-[11px] text-neutral-500">
                    TP&lt;SL {activePred ? `${(activePred.tpBeforeSlProbability * 100).toFixed(1)}%` : '—'}
                  </div>
                </div>
                <div>
                  <div className="text-neutral-500 font-sans">Calibration</div>
                  <div className="font-semibold mt-0.5">
                    {activePred ? `Brier ${activePred.brierScore}` : 'Pending'}
                  </div>
                  <div className="text-[11px] text-neutral-500">
                    ECE {activePred?.ece ?? '—'} · AUC {activePred?.rocAuc ?? '—'}
                  </div>
                </div>
                <div>
                  <div className="text-neutral-500 font-sans">Target &amp; Net EV</div>
                  <div className="font-semibold mt-0.5">
                    {preview?.plan?.feasible ? 'FEASIBLE' : 'HOLD'}
                  </div>
                  <div className="text-[11px] text-neutral-500">
                    {activeOpp
                      ? `EV ${formatInr(activeOpp.expectedNetRewardInr)}`
                      : preview?.plan
                        ? `Net ${formatInr(preview.plan.estimatedNetProfitInr)}`
                        : '—'}
                  </div>
                </div>
                <div>
                  <div className="text-neutral-500 font-sans">Risk &amp; ML Gate</div>
                  <div className="font-semibold mt-0.5">
                    {activePred?.approved ? 'PASS' : activePred ? 'HOLD' : 'STANDBY'}
                  </div>
                  <div className="text-[11px] text-neutral-500">
                    {activeOpp?.recommendedOrderType ?? 'market_order'}
                  </div>
                </div>
                <div>
                  <div className="text-neutral-500 font-sans">Data Quality</div>
                  <div className="font-semibold mt-0.5">
                    {activeAnalysis?.dataFresh ? 'FRESH' : 'STALE'}
                  </div>
                  <div className="text-[11px] text-neutral-500">
                    Spread {activeAnalysis?.spreadPct !== null && activeAnalysis?.spreadPct !== undefined ? `${activeAnalysis.spreadPct.toFixed(3)}%` : '—'}
                  </div>
                </div>
                <div>
                  <div className="text-neutral-500 font-sans">Active Model</div>
                  <div className="font-semibold mt-0.5 truncate">
                    {activePred?.modelFamily ? activePred.modelFamily.replace(/_/g, ' ') : 'Walk-Forward V2'}
                  </div>
                  <div className="text-[11px] text-neutral-500 truncate">
                    v{activePred?.modelVersion ?? '2.0'} · TTL {activeOpp ? `${Math.round(activeOpp.signalTtlMs / 1000)}s` : '90s'}
                  </div>
                </div>
              </div>
            );
          })()}
        </Panel>
      )}

      {/* Active Open Position Supervision Card + Last Outcomes */}
      <div className="grid grid-cols-1 lg:grid-cols-3 gap-4">
        <Panel
          title="Current Open Position"
          subtitle="Verified against exchange margined positions"
          action={
            <Link to="/positions" className="text-xs text-orange-500 hover:underline">
              Positions
            </Link>
          }
        >
          {activePos || session?.activeTrade ? (
            <div className="space-y-2 text-xs font-mono tabular-nums">
              <div className="flex items-center justify-between">
                <span className="font-semibold text-sm">
                  {(activePos?.symbol || session?.activeTrade?.symbol)} ·{' '}
                  <span
                    className={
                      (activePos?.side || session?.activeTrade?.side) === 'long'
                        ? 'text-emerald-500'
                        : 'text-rose-500'
                    }
                  >
                    {(activePos?.side || session?.activeTrade?.side)?.toUpperCase()}
                  </span>
                </span>
                <span>Qty: {activePos?.size ?? session?.activeTrade?.quantity}</span>
              </div>
              <div className="grid grid-cols-2 gap-2 pt-1 text-neutral-600 dark:text-neutral-300">
                <div>Entry: ${formatPrice(activePos?.entryPrice ?? session?.activeTrade?.entryPrice)}</div>
                <div>Mark: ${formatPrice(activePos?.markPrice ?? selectedTicker?.markPrice)}</div>
                <div className="text-rose-500">
                  SL: ${formatPrice(session?.activeTrade?.stopLossPrice)}
                </div>
                <div className="text-emerald-500">
                  TP: ${formatPrice(session?.activeTrade?.takeProfitPrice)}
                </div>
              </div>
              {session?.activeTrade && (
                <div className="text-[11px] text-neutral-500 pt-1 border-t border-neutral-200 dark:border-neutral-800">
                  Protection: {session.activeTrade.protectionMode || 'server_supervised_reduce_only'} · Target:{' '}
                  {formatInr(session.activeTrade.expectedNetProfitInr)}
                </div>
              )}
            </div>
          ) : (
            <EmptyState
              title="No Open Demo Position"
              description="Only 1 active autonomous trade is allowed at a time. New entries require confirmed strategy, calibration & risk validation."
            />
          )}
        </Panel>

        <Panel title="Last Completed Trade" subtitle="Realized outcome vs configured INR target">
          {session?.lastSuccessfulTrade ? (
            <div className="space-y-1.5 text-xs font-mono tabular-nums">
              <div className="flex justify-between font-semibold">
                <span>
                  {session.lastSuccessfulTrade.symbol} {session.lastSuccessfulTrade.side.toUpperCase()} x
                  {session.lastSuccessfulTrade.quantity}
                </span>
                <span
                  className={
                    session.lastSuccessfulTrade.realizedNetPnlUsd >= 0
                      ? 'text-emerald-500'
                      : 'text-rose-500'
                  }
                >
                  {formatInr(session.lastSuccessfulTrade.realizedNetPnlInr)}
                </span>
              </div>
              <div className="text-neutral-500">
                Entry ${formatPrice(session.lastSuccessfulTrade.entryPrice)} → Exit $
                {formatPrice(session.lastSuccessfulTrade.exitPrice)} ({session.lastSuccessfulTrade.exitReason})
              </div>
              <div className="text-neutral-500">
                Gross ${session.lastSuccessfulTrade.realizedGrossPnlUsd.toFixed(4)} · Fees $
                {session.lastSuccessfulTrade.feesPaidUsd.toFixed(4)} · Net $
                {session.lastSuccessfulTrade.realizedNetPnlUsd.toFixed(4)}
              </div>
            </div>
          ) : (
            <EmptyState
              title="No Completed Trades in Session"
              description="Verified closed trades will report entry, exit, fees, and exact INR/USD net result here."
            />
          )}
        </Panel>

        <Panel title="Last Rejected / Skipped Attempt" subtitle="Does not consume session trade limit">
          {session?.lastRejectedAttempt ? (
            <div className="space-y-2 text-xs">
              <div className="font-mono text-[11px] text-neutral-500">
                {new Date(session.lastRejectedAttempt.timestamp).toLocaleString()}
              </div>
              <p className="text-amber-600 dark:text-amber-400">
                {session.lastRejectedAttempt.reason}
              </p>
            </div>
          ) : (
            <EmptyState
              title="No Rejected Orders"
              description="If a setup breaches risk caps, liquidity, spread, or exchange fills, it is logged cleanly without consuming attempts."
            />
          )}
        </Panel>
      </div>

      {/* Live Activity Feed + Verified Closed Trades Table */}
      <div className="grid grid-cols-1 xl:grid-cols-12 gap-4">
        <Panel
          title="Autonomous Activity Stream"
          subtitle="Chronological decisions, waiting explanations, risk checks & fills"
          className="xl:col-span-5"
        >
          {activityFeed.length === 0 ? (
            <EmptyState
              title="No Autonomous Activity Yet"
              description="Start a session or inspect live system diagnostics on the Monitoring page."
            />
          ) : (
            <div className="max-h-96 overflow-y-auto divide-y divide-neutral-100 dark:divide-neutral-800/70 pr-1">
              {activityFeed.slice(0, 25).map((evt) => (
                <div key={evt.id} className="py-2.5 text-xs space-y-0.5">
                  <div className="flex items-center justify-between gap-2">
                    <span
                      className={`font-mono font-semibold ${
                        evt.level === 'SUCCESS'
                          ? 'text-emerald-500'
                          : evt.level === 'WARN'
                            ? 'text-amber-500'
                            : evt.level === 'ERROR'
                              ? 'text-rose-500'
                              : 'text-neutral-700 dark:text-neutral-200'
                      }`}
                    >
                      {evt.title}
                    </span>
                    <span className="font-mono text-[11px] text-neutral-500 shrink-0">
                      {new Date(evt.timestamp).toLocaleTimeString()}
                    </span>
                  </div>
                  <p className="text-neutral-600 dark:text-neutral-400">{evt.detail}</p>
                </div>
              ))}
            </div>
          )}
        </Panel>

        <Panel
          title="Verified Closed Trades Journal"
          subtitle="Expected vs Realized Gross & Realized Net (USD / INR)"
          className="xl:col-span-7"
          action={
            <Link to="/orders" className="text-xs text-orange-500 hover:underline">
              Order Ledger
            </Link>
          }
        >
          {closedTrades.length === 0 ? (
            <EmptyState
              title="No Closed Autonomous Trades Recorded"
              description="Completed round-trip Demo trades with verified exit fills appear here with full cost attribution."
            />
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full text-xs">
                <thead>
                  <tr className="text-neutral-500 dark:text-neutral-400 border-b border-neutral-200 dark:border-neutral-800">
                    <th className="text-left py-2 font-medium">Symbol</th>
                    <th className="text-right py-2 font-medium">Qty</th>
                    <th className="text-right py-2 font-medium">Entry / Exit</th>
                    <th className="text-right py-2 font-medium">Target ₹</th>
                    <th className="text-right py-2 font-medium">Gross $</th>
                    <th className="text-right py-2 font-medium">Fees $</th>
                    <th className="text-right py-2 font-medium">Realized Net</th>
                    <th className="text-left py-2 pl-3 font-medium">Reason</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-neutral-100 dark:divide-neutral-800/70 font-mono tabular-nums">
                  {closedTrades.slice(0, 20).map((t) => (
                    <tr key={t.id} className="hover:bg-neutral-50 dark:hover:bg-neutral-800/30">
                      <td className="py-2 font-semibold">
                        {t.symbol}{' '}
                        <span className={t.side === 'long' ? 'text-emerald-500' : 'text-rose-500'}>
                          {t.side.toUpperCase()}
                        </span>
                      </td>
                      <td className="py-2 text-right">{t.quantity}</td>
                      <td className="py-2 text-right">
                        ${formatPrice(t.entryPrice)} → ${formatPrice(t.exitPrice)}
                      </td>
                      <td className="py-2 text-right text-neutral-500">
                        {formatInr(t.targetNetProfitInr ?? t.expectedProfitInr)}
                      </td>
                      <td className="py-2 text-right">${t.realizedGrossPnlUsd.toFixed(3)}</td>
                      <td className="py-2 text-right text-neutral-500">-${t.feesPaidUsd.toFixed(4)}</td>
                      <td
                        className={`py-2 text-right font-semibold ${
                          t.realizedNetPnlUsd >= 0 ? 'text-emerald-500' : 'text-rose-500'
                        }`}
                      >
                        {formatInr(t.realizedNetPnlInr)} (${t.realizedNetPnlUsd.toFixed(3)})
                      </td>
                      <td className="py-2 pl-3 text-neutral-500 font-sans">{t.exitReason}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </Panel>
      </div>
    </div>
  );
}
