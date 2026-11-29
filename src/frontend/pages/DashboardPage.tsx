import { AlertTriangle, Pause, Play, ShieldAlert, Square } from 'lucide-react';
import { useCallback, useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import {
  DEFAULT_PROFIT_TARGET_PRESETS_INR,
  DEFAULT_WATCHLIST_SYMBOLS,
} from '../../shared/constants/trading.ts';
import type {
  AutonomousActivityEvent,
  AutonomousSessionState,
  CalibratedPredictionResult,
  ClosedTradeRecord,
  DemoPositionRecord,
  FxRateQuote,
  MarketAnalysisReport,
  NormalizedTicker,
  PortfolioSummary,
  ProfitTargetPlan,
  SystemMonitoringStatus,
} from '../../shared/types/trading.ts';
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
import { apiGet, apiPost } from '../services/api.ts';

interface DashboardPayload {
  monitoring: SystemMonitoringStatus;
  portfolio: PortfolioSummary;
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
  const [availableSymbols, setAvailableSymbols] = useState<string[]>([...DEFAULT_WATCHLIST_SYMBOLS]);

  // Simple 3-step operator inputs
  const [symbol, setSymbol] = useState<string>('BTCUSD');
  const [targetNetInr, setTargetNetInr] = useState<string>('50');
  const [maxTrades, setMaxTrades] = useState<string>('50');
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

  const loadAll = useCallback(async () => {
    try {
      const [dashRes, autoRes, mktRes] = await Promise.all([
        apiGet<DashboardPayload>('/dashboard'),
        apiGet<AutonomousStatusResponse>('/autonomous/status'),
        apiGet<{ availableSymbols?: string[]; watchlist?: string[] }>('/markets/overview').catch(() => ({
          availableSymbols: [],
          watchlist: [...DEFAULT_WATCHLIST_SYMBOLS],
        })),
      ]);

      setDashboard(dashRes);
      setAutoData(autoRes);

      const merged = Array.from(
        new Set([...(mktRes.watchlist || DEFAULT_WATCHLIST_SYMBOLS), ...(mktRes.availableSymbols || [])])
      );
      if (merged.length > 0) setAvailableSymbols(merged);

      if (!inputsSynced && autoRes.session?.config) {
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
    void loadAll();
    const timer = window.setInterval(() => {
      void loadAll();
    }, 10_000);
    return () => clearInterval(timer);
  }, [loadAll]);

  // Refresh trades/status immediately when a closed trade event arrives over WS
  useEffect(() => {
    if (liveState.latestClosedTrade) {
      void loadAll();
    }
  }, [liveState.latestClosedTrade, loadAll]);

  // Debounced live Profit-Target & Feasibility Preview
  useEffect(() => {
    const parsedTarget = Number(targetNetInr);
    if (!Number.isFinite(parsedTarget) || parsedTarget <= 0 || !symbol) return;

    const timer = window.setTimeout(() => {
      setPreviewLoading(true);
      void apiPost<PreviewTargetPayload>('/autonomous/preview-target', {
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
  }, [symbol, targetNetInr, leverage]);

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
          throw new Error('Enter a positive Net Profit Target in INR (e.g., 50).');
        }
        if (!Number.isInteger(parsedMaxTrades) || parsedMaxTrades < 1 || parsedMaxTrades > 500) {
          throw new Error('Max trading attempts must be a whole number between 1 and 500.');
        }
        const res = await apiPost<{ session: AutonomousSessionState }>('/autonomous/start', {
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
            className="h-20 rounded-lg bg-neutral-200/60 dark:bg-neutral-800/50 animate-pulse"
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

  return (
    <div className="space-y-5">
      {/* Safety Diagnostics Banners */}
      {!mon.credentialsConfigured && (
        <div className="border border-amber-500/35 bg-amber-500/5 rounded-lg px-4 py-3 flex flex-wrap items-center justify-between gap-3">
          <div className="text-xs text-neutral-700 dark:text-neutral-300">
            <span className="font-semibold text-amber-600 dark:text-amber-400">
              Private Testnet API Key Required to Start Autonomous DEMO Trading:
            </span>{' '}
            Public market feeds, FX conversion, and target feasibility calculations are live, while private
            order execution requires <code className="font-mono">DELTA_API_KEY</code> and{' '}
            <code className="font-mono">DELTA_API_SECRET</code> in server secrets.
          </div>
          <Link
            to="/settings"
            className="text-xs font-medium text-orange-600 dark:text-orange-400 hover:underline whitespace-nowrap"
          >
            Check Diagnostics
          </Link>
        </div>
      )}

      {mon.credentialsConfigured && mon.privateAccountApiStatus === 'PRIVATE_ACCOUNT_API_DISCONNECTED' && (
        <div className="border border-rose-500/35 bg-rose-500/5 rounded-lg px-4 py-3 flex flex-wrap items-start justify-between gap-3">
          <div className="text-xs text-neutral-700 dark:text-neutral-300 space-y-1">
            <div>
              <span className="font-semibold text-rose-600 dark:text-rose-400">
                PRIVATE_ACCOUNT_API_DISCONNECTED:
              </span>{' '}
              {mon.privateAccountError || 'Delta Exchange India Testnet private authentication failed.'}
            </div>
            {mon.outboundIp && (
              <div className="font-mono text-[11px] text-neutral-600 dark:text-neutral-400">
                Server Outbound IP:{' '}
                <span className="text-neutral-900 dark:text-neutral-100 font-semibold">{mon.outboundIp}</span> ·
                Whitelist this IP in your Delta Testnet API key permissions.
              </div>
            )}
          </div>
          <Link
            to="/settings"
            className="text-xs font-medium text-orange-600 dark:text-orange-400 hover:underline whitespace-nowrap"
          >
            Account Diagnostics
          </Link>
        </div>
      )}

      {/* Primary Autonomous Control Panel + Live Profit Target Preview */}
      <div className="grid grid-cols-1 xl:grid-cols-12 gap-4">
        <Panel
          title="Autonomous Profit-Target Controller"
          subtitle="Pick symbol, set verified INR net profit target per trade and session limit, then Start (Delta India Testnet DEMO)"
          className="xl:col-span-7"
          action={<StatusText label={`ENGINE: ${sessionState}`} tone={stateTone} />}
        >
          <div className="space-y-4">
            <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3">
              {/* Step 1: Symbol */}
              <label className="block space-y-1">
                <span className="text-xs font-medium text-neutral-600 dark:text-neutral-400">
                  1. Cryptocurrency
                </span>
                <select
                  value={symbol}
                  disabled={isRunning}
                  onChange={(e) => setSymbol(e.target.value)}
                  className="w-full px-3 py-2 text-xs font-mono font-semibold rounded-md border border-neutral-300 dark:border-neutral-700 bg-white dark:bg-[#0D0E12] disabled:opacity-60"
                >
                  {availableSymbols.map((sym) => (
                    <option key={sym} value={sym}>
                      {sym}
                    </option>
                  ))}
                </select>
                <div className="text-[11px] font-mono tabular-nums text-neutral-500">
                  Mark: {selectedTicker ? `$${formatPrice(selectedTicker.markPrice)}` : 'Loading...'}
                </div>
              </label>

              {/* Step 2: Net Profit Target INR */}
              <label className="block space-y-1">
                <span className="text-xs font-medium text-neutral-600 dark:text-neutral-400">
                  2. Net Target / Trade (₹ INR)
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
                <div className="text-[11px] text-neutral-500">Net after fees, slippage & spread</div>
              </label>

              {/* Step 3: Max Trades */}
              <label className="block space-y-1">
                <span className="text-xs font-medium text-neutral-600 dark:text-neutral-400">
                  3. Max Trades Limit
                </span>
                <input
                  type="number"
                  min={1}
                  max={500}
                  step={1}
                  disabled={isRunning}
                  value={maxTrades}
                  onChange={(e) => setMaxTrades(e.target.value)}
                  placeholder="50"
                  className="w-full px-3 py-2 text-xs font-mono tabular-nums font-semibold rounded-md border border-neutral-300 dark:border-neutral-700 bg-white dark:bg-[#0D0E12] disabled:opacity-60"
                />
                <div className="text-[11px] text-neutral-500">Rejected attempts do not count</div>
              </label>

              {/* Leverage Cap */}
              <label className="block space-y-1">
                <span className="text-xs font-medium text-neutral-600 dark:text-neutral-400">
                  Safe Leverage Cap
                </span>
                <select
                  value={leverage}
                  disabled={isRunning}
                  onChange={(e) => setLeverage(Number(e.target.value))}
                  className="w-full px-3 py-2 text-xs font-mono font-semibold rounded-md border border-neutral-300 dark:border-neutral-700 bg-white dark:bg-[#0D0E12] disabled:opacity-60"
                >
                  <option value={1}>1x (Safest Default)</option>
                  <option value={2}>2x (Conservative)</option>
                  <option value={3}>3x (Max Allowed Cap)</option>
                </select>
                <div className="text-[11px] text-neutral-500">Single open trade at a time</div>
              </label>
            </div>

            {/* INR Presets + Advisory Toggle */}
            <div className="flex flex-wrap items-center justify-between gap-3 pt-1">
              <div className="flex flex-wrap items-center gap-1.5">
                <span className="text-xs text-neutral-500 mr-1">Target Presets:</span>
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

              <label className="flex items-center gap-2 text-xs text-neutral-600 dark:text-neutral-400 cursor-pointer">
                <input
                  type="checkbox"
                  disabled={isRunning}
                  checked={allowAiAdvisory}
                  onChange={(e) => setAllowAiAdvisory(e.target.checked)}
                  className="rounded border-neutral-400"
                />
                <span>Include Gemini Advisory Summary</span>
              </label>
            </div>

            {/* Action Buttons */}
            <div className="flex flex-wrap items-center gap-2.5 pt-2 border-t border-neutral-200 dark:border-neutral-800">
              <button
                type="button"
                disabled={isRunning || actionBusy !== null}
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

        {/* Live Target Math & Regime Feasibility Preview */}
        <Panel
          title="Profit Target Math & Market Regime"
          subtitle="Real-time USD/INR conversion, fee/slippage deduction & risk-capped contract sizing"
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
                    {preview.plan.quantity} contracts (cap: {preview.plan.cappedBy})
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
                  <span className="text-neutral-500">Est. Gross Profit</span>
                  <span>${preview.plan.estimatedGrossProfitUsd.toFixed(4)}</span>
                </div>
                <div className="flex justify-between border-b border-neutral-100 dark:border-neutral-800/70 py-1">
                  <span className="text-neutral-500">Est. Fees + Slip</span>
                  <span className="text-neutral-400">
                    -${(
                      preview.plan.estimatedFeesUsd +
                      preview.plan.estimatedSlippageUsd +
                      preview.plan.estimatedSpreadCostUsd
                    ).toFixed(4)}
                  </span>
                </div>
                <div className="flex justify-between py-1 font-semibold">
                  <span className="text-neutral-500">Expected Net</span>
                  <span className="text-emerald-500">
                    {formatInr(preview.plan.estimatedNetProfitInr)} (${preview.plan.estimatedNetProfitUsd.toFixed(3)})
                  </span>
                </div>
                <div className="flex justify-between py-1">
                  <span className="text-neutral-500">Max Risk @ Stop</span>
                  <span className="text-rose-500">
                    -{formatInr(preview.plan.maxLossAtStopInr)}
                  </span>
                </div>
              </div>

              {preview.prediction && (
                <div className="pt-2 border-t border-neutral-200 dark:border-neutral-800 flex items-center justify-between text-[11px] font-mono text-neutral-500">
                  <span>
                    Calibrated TP-Before-SL Prob:{' '}
                    <strong className="text-neutral-900 dark:text-neutral-100">
                      {(preview.prediction.tpBeforeSlProbability * 100).toFixed(1)}%
                    </strong>
                  </span>
                  <span>Brier={preview.prediction.brierScore} · n={preview.prediction.trainingSampleCount}</span>
                </div>
              )}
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
          label="Completed / Target"
          value={`${session?.completedTradesCount ?? 0} / ${session?.config.maxTrades ?? maxTrades}`}
          subtext={`Won: ${session?.winningTradesCount ?? 0} · Lost: ${session?.losingTradesCount ?? 0} · Win: ${winRatePct}%`}
        />
        <StatCell
          label="Fees & Drawdown"
          value={`$${(session?.totalFeesPaidUsd ?? 0).toFixed(4)}`}
          subtext={`Max DD: ${(session?.maxDrawdownPct ?? 0).toFixed(2)}%`}
        />
        <StatCell
          label="Rejected / Unfilled"
          value={String(session?.rejectedAttemptsCount ?? 0)}
          subtext="Not counted toward trade limit"
          tone={(session?.rejectedAttemptsCount ?? 0) > 0 ? 'warning' : 'neutral'}
        />
      </div>

      {/* Active Open Position Supervision Card + Last Outcomes */}
      <div className="grid grid-cols-1 lg:grid-cols-3 gap-4">
        <Panel
          title="Current Open Position"
          subtitle="Verified against Delta Testnet /v2/positions/margined"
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
                  Expected Net: {formatInr(session.activeTrade.expectedNetProfitInr)} · Strategy:{' '}
                  {session.activeTrade.strategyId || 'deterministic'}
                </div>
              )}
            </div>
          ) : (
            <EmptyState
              title="No Open Demo Position"
              description="Only 1 active autonomous trade is allowed at a time. New entries require confirmed strategy & risk validation."
            />
          )}
        </Panel>

        <Panel title="Last Successful Trade" subtitle="Actual realized vs expected">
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
          subtitle="Separated Expected vs Predicted vs Realized Gross & Realized Net (USD / INR)"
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
                    <th className="text-right py-2 font-medium">Expected ₹</th>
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
                        {formatInr(t.expectedProfitInr)}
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

