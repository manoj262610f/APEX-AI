import { RefreshCw } from 'lucide-react';
import { useCallback, useEffect, useState } from 'react';
import {
  DEFAULT_WATCHLIST_SYMBOLS,
  SUPPORTED_TIMEFRAMES,
  type Timeframe,
} from '../../shared/constants/trading.ts';
import type {
  ModelRegistryEntry,
  PerformanceAnalyticsSummary,
  TradeResearchAttribution,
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
import { apiGet, apiPost, subscribeActiveAccountChange } from '../services/api.ts';

interface ResearchResponse {
  models: ModelRegistryEntry[];
  attributions: TradeResearchAttribution[];
  performance: PerformanceAnalyticsSummary;
}

export function PerformancePage() {
  const { user, signIn } = useAuth();
  const [data, setData] = useState<ResearchResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [retrainSymbol, setRetrainSymbol] = useState('BTCUSD');
  const [retrainTf, setRetrainTf] = useState<Timeframe>('15m');
  const [retraining, setRetraining] = useState(false);
  const [retrainMessage, setRetrainMessage] = useState<string | null>(null);

  const loadAnalytics = useCallback(async () => {
    try {
      const res = await apiGet<ResearchResponse>('/research');
      setData(res);
      setError(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to load performance analytics.');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadAnalytics();
    const timer = window.setInterval(() => void loadAnalytics(), 12_000);
    return () => clearInterval(timer);
  }, [loadAnalytics]);

  useEffect(() => {
    return subscribeActiveAccountChange(() => {
      void loadAnalytics();
    });
  }, [loadAnalytics]);

  const handleRetrain = async () => {
    if (!user) {
      await signIn();
      return;
    }
    setRetraining(true);
    setRetrainMessage(null);
    setError(null);
    try {
      const res = await apiPost<{ model: ModelRegistryEntry }>('/research/retrain', {
        symbol: retrainSymbol,
        timeframe: retrainTf,
      });
      setRetrainMessage(
        `Trained ${res.model.symbol} (${res.model.timeframe}): Champion=${res.model.modelFamily} / ${res.model.calibrationMethod} · OOS Acc=${(res.model.outOfSampleAccuracy * 100).toFixed(1)}% · Brier=${res.model.brierScore} · ECE=${res.model.ece ?? '—'}`
      );
      await loadAnalytics();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Model retraining failed.');
    } finally {
      setRetraining(false);
    }
  };

  if (loading && !data) {
    return (
      <div className="grid grid-cols-2 md:grid-cols-4 gap-3">
        {Array.from({ length: 8 }).map((_, i) => (
          <div key={i} className="h-20 rounded-lg bg-neutral-200/60 dark:bg-neutral-800/50" />
        ))}
      </div>
    );
  }

  const perf = data?.performance;
  const models = data?.models ?? [];
  const attributions = data?.attributions ?? [];
  const primaryModel = models[0] ?? null;
  const benchmarks = primaryModel?.candidateBenchmarks ?? [];

  return (
    <div className="space-y-6">
      {error && (
        <div className="border border-rose-500/40 bg-rose-500/10 rounded-lg px-4 py-2.5 text-xs font-mono text-rose-500">
          {error}
        </div>
      )}

      {/* Section 1: Actual Realized Trading Performance (Never Mixed With Backtests) */}
      <div className="space-y-4">
        <div className="flex flex-wrap items-baseline justify-between gap-2">
          <div>
            <h1 className="text-base font-semibold text-neutral-900 dark:text-neutral-100 font-[var(--font-display)]">
              01. Actual Realized Trading Performance
            </h1>
            <p className="text-xs text-neutral-500 dark:text-neutral-400">
              Verified closed DEMO round-trip trades, realized net profit after fees/funding/slippage, and execution shortfall
            </p>
          </div>
          <span className="text-xs font-mono text-neutral-500 tabular-nums">
            Sample Size: n={perf?.sampleSize ?? 0} closed trades
          </span>
        </div>

        <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-6 gap-3">
          <StatCell
            label="Realized Net P&L"
            value={formatInr(perf?.realizedNetPnlInr ?? 0)}
            tone={
              (perf?.realizedNetPnlUsd ?? 0) > 0
                ? 'positive'
                : (perf?.realizedNetPnlUsd ?? 0) < 0
                  ? 'negative'
                  : 'neutral'
            }
            subtext={`USD: ${formatUsd(perf?.realizedNetPnlUsd ?? 0)} (Gross ${formatUsd(perf?.realizedGrossPnlUsd ?? 0)})`}
          />
          <StatCell
            label="Win Rate (95% CI)"
            value={`${(perf?.winRatePct ?? 0).toFixed(1)}%`}
            subtext={`CI: [${perf?.winRateCi95Pct[0] ?? 0}%, ${perf?.winRateCi95Pct[1] ?? 100}%]`}
          />
          <StatCell
            label="Profit Factor"
            value={String(perf?.profitFactor ?? 0)}
            subtext={`Target Met: ${(perf?.targetAchievementRatePct ?? 0).toFixed(1)}%`}
          />
          <StatCell
            label="Max Drawdown"
            value={`${(perf?.maxDrawdownPct ?? 0).toFixed(2)}%`}
            tone={(perf?.maxDrawdownPct ?? 0) > 5 ? 'warning' : 'neutral'}
            subtext={`Avg Hold: ${perf?.avgHoldingSeconds ?? 0}s`}
          />
          <StatCell
            label="Total Trading Costs"
            value={formatUsd((perf?.totalFeesUsd ?? 0) + (perf?.totalSlippageUsd ?? 0) + Math.max(0, perf?.totalFundingUsd ?? 0))}
            subtext={`Fees $${(perf?.totalFeesUsd ?? 0).toFixed(3)} · Fund $${(perf?.totalFundingUsd ?? 0).toFixed(3)}`}
          />
          <StatCell
            label="Avg Slippage / Shortfall"
            value={`${(perf?.avgSlippageBps ?? 0).toFixed(2)} bps`}
            subtext={`Impl. Shortfall: ${(perf?.avgImplementationShortfallBps ?? 0).toFixed(2)} bps`}
          />
        </div>

        <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
          <Panel
            title="Realized Performance by Market Regime"
            subtitle="Separates trend, breakout, and chop outcomes"
          >
            {!perf || perf.byRegime.length === 0 ? (
              <EmptyState
                title="No Closed Trades Recorded Yet"
                description="Regime attribution populates as autonomous DEMO round-trip trades complete."
              />
            ) : (
              <div className="overflow-x-auto">
                <table className="w-full text-xs">
                  <thead>
                    <tr className="text-neutral-500 border-b border-neutral-200 dark:border-neutral-800">
                      <th className="text-left py-2 font-medium">Regime</th>
                      <th className="text-right py-2 font-medium">Trades</th>
                      <th className="text-right py-2 font-medium">Win Rate</th>
                      <th className="text-right py-2 font-medium">Net P&L (INR)</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-neutral-100 dark:divide-neutral-800/70 font-mono tabular-nums">
                    {perf.byRegime.map((r) => (
                      <tr key={r.regime}>
                        <td className="py-2 font-sans capitalize">{r.regime.replace(/_/g, ' ')}</td>
                        <td className="py-2 text-right">{r.trades}</td>
                        <td className="py-2 text-right">{r.winRatePct.toFixed(1)}%</td>
                        <td
                          className={`py-2 text-right font-semibold ${
                            r.netPnlInr >= 0 ? 'text-emerald-500' : 'text-rose-500'
                          }`}
                        >
                          {formatInr(r.netPnlInr)}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </Panel>

          <Panel
            title="Realized Performance by Strategy"
            subtitle="Empirical expectancy & win rate per strategy module"
          >
            {!perf || perf.byStrategy.length === 0 ? (
              <EmptyState
                title="No Strategy Attribution Yet"
                description="Strategy-level realized expectancy appears once verified round-trip trades close."
              />
            ) : (
              <div className="overflow-x-auto">
                <table className="w-full text-xs">
                  <thead>
                    <tr className="text-neutral-500 border-b border-neutral-200 dark:border-neutral-800">
                      <th className="text-left py-2 font-medium">Strategy</th>
                      <th className="text-right py-2 font-medium">Trades</th>
                      <th className="text-right py-2 font-medium">Win %</th>
                      <th className="text-right py-2 font-medium">Expectancy</th>
                      <th className="text-right py-2 font-medium">Net P&L</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-neutral-100 dark:divide-neutral-800/70 font-mono tabular-nums">
                    {perf.byStrategy.map((s) => (
                      <tr key={s.strategyId}>
                        <td className="py-2 font-sans">{s.strategyId.replace(/_/g, ' ')}</td>
                        <td className="py-2 text-right">{s.trades}</td>
                        <td className="py-2 text-right">{s.winRatePct.toFixed(1)}%</td>
                        <td className="py-2 text-right">{formatInr(s.expectancyInr)}</td>
                        <td
                          className={`py-2 text-right font-semibold ${
                            s.netPnlInr >= 0 ? 'text-emerald-500' : 'text-rose-500'
                          }`}
                        >
                          {formatInr(s.netPnlInr)}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </Panel>
        </div>

        <Panel
          title="Execution Quality & Slippage Ledger"
          subtitle="Tracks expected entry/exit prices vs actual fills, implementation shortfall, TTL rejections & latency"
        >
          {!perf || perf.recentExecutionQuality.length === 0 ? (
            <EmptyState
              title="No Execution Records Logged"
              description="Submitted DEMO entries, exits, and stale-signal rejections are audited here."
            />
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full text-xs">
                <thead>
                  <tr className="text-neutral-500 border-b border-neutral-200 dark:border-neutral-800">
                    <th className="text-left py-2 font-medium">Symbol</th>
                    <th className="text-left py-2 font-medium">Purpose / Type</th>
                    <th className="text-right py-2 font-medium">Expected → Fill</th>
                    <th className="text-right py-2 font-medium">Fill Ratio</th>
                    <th className="text-right py-2 font-medium">Slippage</th>
                    <th className="text-right py-2 font-medium">Shortfall</th>
                    <th className="text-right py-2 font-medium">Latency</th>
                    <th className="text-left py-2 pl-3 font-medium">Status</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-neutral-100 dark:divide-neutral-800/70 font-mono tabular-nums">
                  {perf.recentExecutionQuality.slice(0, 15).map((eq) => (
                    <tr key={eq.id}>
                      <td className="py-2 font-semibold">
                        {eq.symbol} {eq.side.toUpperCase()}
                      </td>
                      <td className="py-2 text-neutral-500">
                        {eq.purpose} · {eq.orderType}
                      </td>
                      <td className="py-2 text-right">
                        ${formatPrice(eq.expectedPrice)} → ${formatPrice(eq.actualFillPrice)}
                      </td>
                      <td className="py-2 text-right">{Math.round(eq.fillRatio * 100)}%</td>
                      <td className="py-2 text-right">{eq.slippageBps.toFixed(2)} bps</td>
                      <td className="py-2 text-right">{eq.implementationShortfallBps.toFixed(2)} bps</td>
                      <td className="py-2 text-right">{eq.totalExecutionMs.toFixed(1)} ms</td>
                      <td className="py-2 pl-3">
                        {eq.staleRejected ? (
                          <StatusText label="STALE REJECTED" tone="warning" />
                        ) : (
                          <StatusText
                            label={eq.status.toUpperCase()}
                            tone={eq.status === 'filled' ? 'healthy' : 'warning'}
                          />
                        )}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </Panel>
      </div>

      {/* Section 2: AI Model Calibration, Multi-Model Champion Benchmarks & Pipeline Latency */}
      <div className="space-y-4 pt-2 border-t border-neutral-200 dark:border-neutral-800">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <h2 className="text-base font-semibold text-neutral-900 dark:text-neutral-100 font-[var(--font-display)]">
              02. AI Model Calibration, Champion Research & Pipeline Latency
            </h2>
            <p className="text-xs text-neutral-500 dark:text-neutral-400">
              Purged & embargoed walk-forward out-of-sample evaluation (Logistic vs Boosted Stumps across Raw / Platt / Isotonic)
            </p>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <select
              value={retrainSymbol}
              onChange={(e) => setRetrainSymbol(e.target.value)}
              className="px-2.5 py-1.5 text-xs font-mono rounded border border-neutral-300 dark:border-neutral-700 bg-white dark:bg-[#0D0E12]"
            >
              {DEFAULT_WATCHLIST_SYMBOLS.map((sym) => (
                <option key={sym} value={sym}>
                  {sym}
                </option>
              ))}
            </select>
            <select
              value={retrainTf}
              onChange={(e) => setRetrainTf(e.target.value as Timeframe)}
              className="px-2.5 py-1.5 text-xs font-mono rounded border border-neutral-300 dark:border-neutral-700 bg-white dark:bg-[#0D0E12]"
            >
              {SUPPORTED_TIMEFRAMES.slice(0, 7).map((tf) => (
                <option key={tf} value={tf}>
                  {tf}
                </option>
              ))}
            </select>
            <button
              type="button"
              onClick={() => void handleRetrain()}
              disabled={retraining}
              className="inline-flex items-center gap-1.5 px-3.5 py-1.5 text-xs font-semibold rounded bg-orange-500 text-black hover:bg-orange-400 disabled:opacity-50 whitespace-nowrap"
            >
              <RefreshCw className={`w-3.5 h-3.5 ${retraining ? 'animate-spin' : ''}`} />
              {retraining ? 'Retraining...' : 'Run Walk-Forward Retrain'}
            </button>
          </div>
        </div>

        {retrainMessage && (
          <div className="border border-emerald-500/35 bg-emerald-500/10 rounded-lg px-4 py-2 text-xs font-mono text-emerald-500">
            {retrainMessage}
          </div>
        )}

        <div className="grid grid-cols-1 xl:grid-cols-12 gap-4">
          <Panel
            title="Champion vs Challenger Out-of-Sample Benchmarks"
            subtitle={
              primaryModel
                ? `${primaryModel.symbol} (${primaryModel.timeframe}) · Active Champion: ${primaryModel.modelFamily} / ${primaryModel.calibrationMethod} · n=${primaryModel.sampleCount}`
                : 'Train a model to compare families & calibration schemes'
            }
            className="xl:col-span-7"
          >
            {benchmarks.length === 0 ? (
              <EmptyState
                title="No Model Benchmarks Trained Yet"
                description="Click Run Walk-Forward Retrain or start an autonomous session to evaluate Logistic Regression vs Boosted Stumps."
              />
            ) : (
              <div className="overflow-x-auto">
                <table className="w-full text-xs">
                  <thead>
                    <tr className="text-neutral-500 border-b border-neutral-200 dark:border-neutral-800">
                      <th className="text-left py-2 font-medium">Model Family</th>
                      <th className="text-left py-2 font-medium">Calibration</th>
                      <th className="text-right py-2 font-medium">LONG Acc</th>
                      <th className="text-right py-2 font-medium">LONG Brier</th>
                      <th className="text-right py-2 font-medium">ECE</th>
                      <th className="text-right py-2 font-medium">ROC-AUC</th>
                      <th className="text-right py-2 font-medium">SHORT Brier</th>
                      <th className="text-right py-2 font-medium">Train ms</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-neutral-100 dark:divide-neutral-800/70 font-mono tabular-nums">
                    {benchmarks.map((b, i) => {
                      const isChamp =
                        primaryModel?.modelFamily === b.family &&
                        primaryModel?.calibrationMethod === b.calibrationMethod;
                      return (
                        <tr key={`${b.family}_${b.calibrationMethod}_${i}`}>
                          <td className="py-2 font-sans">
                            {b.family.replace(/_/g, ' ')}
                            {isChamp ? ' (Champion)' : ''}
                          </td>
                          <td className="py-2">{b.calibrationMethod}</td>
                          <td className="py-2 text-right">
                            {(b.longMetrics.accuracy * 100).toFixed(1)}%
                          </td>
                          <td className="py-2 text-right">{b.longMetrics.brierScore}</td>
                          <td className="py-2 text-right">{b.longMetrics.ece}</td>
                          <td className="py-2 text-right">{b.longMetrics.rocAuc}</td>
                          <td className="py-2 text-right">{b.shortMetrics.brierScore}</td>
                          <td className="py-2 text-right">{b.trainTimeMs}</td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            )}
          </Panel>

          <Panel
            title="Pipeline Stage Latencies (p50 / p95)"
            subtitle="Live execution timing across market data, indicators, ML inference, risk & fills"
            className="xl:col-span-5"
          >
            {!perf || perf.latencies.length === 0 ? (
              <EmptyState
                title="No Latency Telemetry Recorded Yet"
                description="Latency stages populate automatically as ticks, indicators, predictions, and orders process."
              />
            ) : (
              <div className="overflow-x-auto">
                <table className="w-full text-xs">
                  <thead>
                    <tr className="text-neutral-500 border-b border-neutral-200 dark:border-neutral-800">
                      <th className="text-left py-2 font-medium">Stage</th>
                      <th className="text-right py-2 font-medium">Samples</th>
                      <th className="text-right py-2 font-medium">Avg ms</th>
                      <th className="text-right py-2 font-medium">p50 ms</th>
                      <th className="text-right py-2 font-medium">p95 ms</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-neutral-100 dark:divide-neutral-800/70 font-mono tabular-nums">
                    {perf.latencies.map((l) => (
                      <tr key={l.stage}>
                        <td className="py-2">{l.stage}</td>
                        <td className="py-2 text-right">{l.count}</td>
                        <td className="py-2 text-right">{l.avgMs.toFixed(2)}</td>
                        <td className="py-2 text-right">{l.p50Ms.toFixed(2)}</td>
                        <td className="py-2 text-right">{l.p95Ms.toFixed(2)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </Panel>
        </div>

        <Panel
          title="Post-Trade Research & Failure Attribution"
          subtitle={
            perf?.predictionBrierMean !== null && perf?.predictionBrierMean !== undefined
              ? `Realized Brier Error: ${perf.predictionBrierMean} · Calibration Gap: ${perf.predictionCalibrationGapPct ?? 0}%`
              : 'Categorizes why trades succeeded or failed to feed adaptive strategy research'
          }
        >
          {attributions.length === 0 ? (
            <EmptyState
              title="No Post-Trade Attribution Records Yet"
              description="Each closed trade receives automatic cost-drag, regime-mismatch, false-breakout, and calibration attribution."
            />
          ) : (
            <div className="grid grid-cols-1 lg:grid-cols-12 gap-4">
              <div className="lg:col-span-5 space-y-2">
                {perf?.failureDistribution.map((f) => (
                  <div
                    key={f.category}
                    className="flex items-center justify-between text-xs font-mono border-b border-neutral-100 dark:border-neutral-800/70 py-1.5"
                  >
                    <span className="font-sans capitalize">{f.category.replace(/_/g, ' ')}</span>
                    <span className="tabular-nums">
                      {f.count} ({f.pct}%) · {formatInr(f.totalImpactInr)}
                    </span>
                  </div>
                ))}
              </div>
              <div className="lg:col-span-7 overflow-x-auto">
                <table className="w-full text-xs">
                  <thead>
                    <tr className="text-neutral-500 border-b border-neutral-200 dark:border-neutral-800">
                      <th className="text-left py-2 font-medium">Outcome</th>
                      <th className="text-left py-2 font-medium">Regime</th>
                      <th className="text-right py-2 font-medium">Pred Prob</th>
                      <th className="text-right py-2 font-medium">Cost Drag</th>
                      <th className="text-right py-2 font-medium">Net INR</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-neutral-100 dark:divide-neutral-800/70 font-mono tabular-nums">
                    {attributions.slice(0, 12).map((a) => (
                      <tr key={a.tradeId}>
                        <td className="py-2 font-sans capitalize">
                          {a.outcomeCategory.replace(/_/g, ' ')}
                        </td>
                        <td className="py-2 font-sans text-neutral-500">
                          {String(a.regimeAtEntry).replace(/_/g, ' ')}
                        </td>
                        <td className="py-2 text-right">
                          {a.predictedProb !== null ? `${(a.predictedProb * 100).toFixed(1)}%` : '—'}
                        </td>
                        <td className="py-2 text-right">{a.costDragPct.toFixed(1)}%</td>
                        <td
                          className={`py-2 text-right font-semibold ${
                            a.netPnlInr >= 0 ? 'text-emerald-500' : 'text-rose-500'
                          }`}
                        >
                          {formatInr(a.netPnlInr)}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </div>
          )}
        </Panel>
      </div>
    </div>
  );
}
