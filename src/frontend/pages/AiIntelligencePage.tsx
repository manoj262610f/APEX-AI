import { useEffect, useState } from 'react';
import {
  DEFAULT_WATCHLIST_SYMBOLS,
  SUPPORTED_TIMEFRAMES,
  type Timeframe,
} from '../../shared/constants/trading.ts';
import type {
  AiMarketAnalysis,
  DeepLearningEngineStatus,
  DerivativesIntelligenceReport,
  ModelRegistryEntry,
  QuantitativeOverview,
} from '../../shared/types/trading.ts';
import { EmptyState, formatPrice, Panel, StatusText } from '../components/UiPrimitives.tsx';
import { useAuth } from '../hooks/useAuth.tsx';
import { apiGet, apiPost } from '../services/api.ts';

export function AiIntelligencePage() {
  const { user, signIn } = useAuth();
  const [symbol, setSymbol] = useState('BTCUSD');
  const [availableSymbols, setAvailableSymbols] = useState<string[]>([...DEFAULT_WATCHLIST_SYMBOLS]);
  const [timeframe, setTimeframe] = useState<Timeframe>('15m');
  const [analyses, setAnalyses] = useState<AiMarketAnalysis[]>([]);
  const [models, setModels] = useState<ModelRegistryEntry[]>([]);
  const [quant, setQuant] = useState<QuantitativeOverview | null>(null);
  const [deepLearning, setDeepLearning] = useState<DeepLearningEngineStatus | null>(null);
  const [derivatives, setDerivatives] = useState<DerivativesIntelligenceReport | null>(null);
  const [selected, setSelected] = useState<AiMarketAnalysis | null>(null);
  const [loading, setLoading] = useState(true);
  const [running, setRunning] = useState(false);
  const [trainingModel, setTrainingModel] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    setLoading(true);
    void Promise.all([
      apiGet<{ analyses: AiMarketAnalysis[] }>('/ai/history'),
      apiGet<{ models: ModelRegistryEntry[] }>('/analytics/models').catch(() => ({ models: [] })),
      apiGet<{ availableSymbols?: string[]; watchlist?: string[] }>('/markets/overview').catch(() => ({
        availableSymbols: [],
        watchlist: [...DEFAULT_WATCHLIST_SYMBOLS],
      })),
    ])
      .then(([aiRes, mdlRes, mktRes]) => {
        setAnalyses(aiRes.analyses);
        setModels(mdlRes.models || []);
        if (aiRes.analyses.length > 0) setSelected(aiRes.analyses[0]);
        const merged = Array.from(
          new Set([
            ...(mktRes.watchlist || DEFAULT_WATCHLIST_SYMBOLS),
            ...(mktRes.availableSymbols || []),
          ])
        );
        if (merged.length > 0) setAvailableSymbols(merged);
      })
      .catch((err) => {
        setError(err instanceof Error ? err.message : 'Failed to load AI analysis history');
      })
      .finally(() => setLoading(false));
  }, []);

  useEffect(() => {
    const underlying = symbol.replace(/USD(T)?$/i, '') || 'BTC';
    void Promise.all([
      apiGet<{ quantitative: QuantitativeOverview; deepLearning: DeepLearningEngineStatus }>(
        `/quant/overview?symbol=${encodeURIComponent(symbol)}&timeframe=${encodeURIComponent(timeframe)}`
      ).catch(() => null),
      apiGet<{ report: DerivativesIntelligenceReport }>(
        `/derivatives/intelligence?underlying=${encodeURIComponent(underlying)}`
      ).catch(() => null),
    ]).then(([qRes, dRes]) => {
      if (qRes) {
        setQuant(qRes.quantitative);
        setDeepLearning(qRes.deepLearning);
      }
      if (dRes) {
        setDerivatives(dRes.report);
      }
    });
  }, [symbol, timeframe]);

  const handleAnalyze = async () => {
    if (!user) {
      await signIn();
      return;
    }
    setRunning(true);
    setError(null);
    try {
      const res = await apiPost<{ analysis: AiMarketAnalysis }>('/ai/analyze', {
        symbol,
        timeframe,
      });
      setAnalyses((prev) => [res.analysis, ...prev]);
      setSelected(res.analysis);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'AI analysis failed');
    } finally {
      setRunning(false);
    }
  };

  const handleTrainModel = async () => {
    if (!user) {
      await signIn();
      return;
    }
    setTrainingModel(true);
    setError(null);
    try {
      const res = await apiPost<{ model: ModelRegistryEntry }>('/analytics/models/train', {
        symbol,
        timeframe,
      });
      setModels((prev) => [res.model, ...prev.filter((m) => m.id !== res.model.id)]);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Model training failed');
    } finally {
      setTrainingModel(false);
    }
  };

  return (
    <div className="space-y-4">
      {/* Calibrated Statistical Prediction Registry */}
      <Panel
        title="Calibrated Walk-Forward Prediction Models"
        subtitle="Purged time-series Logistic & Boosted Stump ensembles with triple-barrier labeling & out-of-sample calibration (zero future data leakage)"
        action={
          <button
            type="button"
            onClick={() => void handleTrainModel()}
            disabled={trainingModel}
            className="px-3.5 py-1.5 text-xs font-semibold rounded border border-neutral-300 dark:border-neutral-700 hover:bg-neutral-100 dark:hover:bg-neutral-800 disabled:opacity-50 whitespace-nowrap"
          >
            {trainingModel ? 'Training...' : `Train ${symbol} (${timeframe})`}
          </button>
        }
      >
        {models.length === 0 ? (
          <EmptyState
            title="No Calibrated Models Registered Yet"
            description="Click Train above or start an autonomous session to generate out-of-sample calibrated walk-forward probabilities."
          />
        ) : (
          <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
            {models.slice(0, 4).map((m) => (
              <div
                key={m.id}
                className="border border-neutral-200 dark:border-neutral-800 rounded-md p-3.5 space-y-2.5 text-xs"
              >
                <div className="flex items-center justify-between gap-2">
                  <span className="font-mono font-semibold">
                    {m.symbol} · {m.timeframe} (v{m.version})
                  </span>
                  <StatusText
                    label={
                      m.driftWarning
                        ? 'DRIFT WARNING'
                        : m.leakageCheckPassed
                          ? 'LEAKAGE GUARD PASSED'
                          : 'UNVERIFIED'
                    }
                    tone={m.driftWarning ? 'warning' : 'healthy'}
                  />
                </div>
                <div className="grid grid-cols-4 gap-2 font-mono tabular-nums text-[11px] bg-neutral-50 dark:bg-[#0B0C10] p-2 rounded">
                  <div>
                    <div className="text-neutral-500">OOS Acc</div>
                    <div className="font-semibold">{(m.outOfSampleAccuracy * 100).toFixed(1)}%</div>
                  </div>
                  <div>
                    <div className="text-neutral-500">Brier Score</div>
                    <div className="font-semibold">{m.brierScore}</div>
                  </div>
                  <div>
                    <div className="text-neutral-500">LogLoss</div>
                    <div className="font-semibold">{m.logLoss}</div>
                  </div>
                  <div>
                    <div className="text-neutral-500">Samples / Folds</div>
                    <div className="font-semibold">
                      {m.sampleCount} / {m.walkForwardFolds}
                    </div>
                  </div>
                </div>
                <div className="space-y-1">
                  <div className="text-[11px] text-neutral-500">Empirical Calibration Bins (Pred vs Actual):</div>
                  <div className="grid grid-cols-5 gap-1 text-[10px] font-mono tabular-nums">
                    {m.calibrationBins.map((b) => (
                      <div
                        key={b.binLabel}
                        className="border border-neutral-200 dark:border-neutral-800 rounded px-1.5 py-1 text-center"
                      >
                        <div className="text-neutral-500">{b.binLabel}</div>
                        <div className="font-semibold">
                          {Math.round(b.empiricalWinRate * 100)}% (n={b.count})
                        </div>
                      </div>
                    ))}
                  </div>
                </div>
              </div>
            ))}
          </div>
        )}
      </Panel>

      {/* Gemini AI Quantitative Market Analysis */}
      <Panel
        title="Gemini AI Quantitative Market Analysis"
        subtitle="Server-side Gemini analysis of validated technical indicators · Strictly advisory; deterministic Strategy & Risk Engines govern execution"
        action={
          <div className="flex flex-wrap items-center gap-2">
            <select
              value={symbol}
              onChange={(e) => setSymbol(e.target.value)}
              className="px-2.5 py-1.5 text-xs font-mono rounded border border-neutral-300 dark:border-neutral-700 bg-white dark:bg-[#0D0E12]"
            >
              {availableSymbols.map((s) => (
                <option key={s} value={s}>
                  {s}
                </option>
              ))}
            </select>
            <select
              value={timeframe}
              onChange={(e) => setTimeframe(e.target.value as Timeframe)}
              className="px-2.5 py-1.5 text-xs font-mono rounded border border-neutral-300 dark:border-neutral-700 bg-white dark:bg-[#0D0E12]"
            >
              {SUPPORTED_TIMEFRAMES.slice(0, 8).map((tf) => (
                <option key={tf} value={tf}>
                  {tf}
                </option>
              ))}
            </select>
            <button
              type="button"
              onClick={() => void handleAnalyze()}
              disabled={running}
              className="px-3.5 py-1.5 text-xs font-semibold rounded bg-orange-500 text-black hover:bg-orange-400 disabled:opacity-50 whitespace-nowrap"
            >
              {running ? 'Analyzing...' : 'Run Gemini Analysis'}
            </button>
          </div>
        }
      >
        {error && <p className="text-xs text-rose-500 font-mono mb-3">{error}</p>}

        {loading && !selected ? (
          <p className="text-xs text-neutral-500 font-mono">Loading AI intelligence history...</p>
        ) : selected ? (
          <div className="grid grid-cols-1 lg:grid-cols-3 gap-4">
            <div className="space-y-3 border border-neutral-200 dark:border-neutral-800 rounded-md p-4">
              <div className="text-xs text-neutral-500 font-mono">
                {selected.symbol} · {selected.timeframe} · {selected.model}
              </div>
              <div className="text-lg font-semibold capitalize">
                {selected.direction} ({Math.round(selected.confidence * 100)}% model confidence)
              </div>
              <p className="text-[11px] text-neutral-500">
                {selected.confidenceNote ||
                  'Model-reported heuristic confidence (not statistically calibrated probability).'}
              </p>
              <div className="text-xs space-y-1.5 font-mono pt-1">
                <div className="flex justify-between">
                  <span className="text-neutral-500">Market Regime</span>
                  <span>{selected.market_regime}</span>
                </div>
                <div className="flex justify-between">
                  <span className="text-neutral-500">Advisory Bias</span>
                  <span className="text-orange-500">{selected.recommendation}</span>
                </div>
                <div className="flex justify-between">
                  <span className="text-neutral-500">Generated</span>
                  <span>{new Date(selected.createdAt).toLocaleString()}</span>
                </div>
                {selected.multi_timeframe_alignment && (
                  <div className="pt-2 border-t border-neutral-200 dark:border-neutral-800 font-sans">
                    <span className="text-neutral-500 block mb-0.5 font-semibold">
                      Multi-Timeframe Alignment
                    </span>
                    <span className="text-neutral-700 dark:text-neutral-300">
                      {selected.multi_timeframe_alignment}
                    </span>
                  </div>
                )}
              </div>
            </div>

            <div className="space-y-3">
              <div>
                <h3 className="text-xs font-semibold text-neutral-700 dark:text-neutral-200 mb-1.5">
                  Indicator Reasoning
                </h3>
                <ul className="space-y-1 text-xs text-neutral-600 dark:text-neutral-400 list-disc pl-4">
                  {selected.reasoning.map((r, idx) => (
                    <li key={idx}>{r}</li>
                  ))}
                </ul>
              </div>
              {Array.isArray(selected.potential_entry_conditions) &&
                selected.potential_entry_conditions.length > 0 && (
                  <div>
                    <h3 className="text-xs font-semibold text-emerald-500 mb-1.5">
                      Potential Entry Conditions (Advisory)
                    </h3>
                    <ul className="space-y-1 text-xs text-neutral-600 dark:text-neutral-400 list-disc pl-4">
                      {selected.potential_entry_conditions.map((r, idx) => (
                        <li key={idx}>{r}</li>
                      ))}
                    </ul>
                  </div>
                )}
            </div>

            <div className="space-y-3">
              <div>
                <h3 className="text-xs font-semibold text-amber-600 dark:text-amber-400 mb-1.5">
                  Risk Factors
                </h3>
                <ul className="space-y-1 text-xs text-neutral-600 dark:text-neutral-400 list-disc pl-4">
                  {selected.risk_factors.map((r, idx) => (
                    <li key={idx}>{r}</li>
                  ))}
                </ul>
              </div>
              <div>
                <h3 className="text-xs font-semibold text-rose-600 dark:text-rose-400 mb-1.5">
                  Invalidation Conditions
                </h3>
                <ul className="space-y-1 text-xs text-neutral-600 dark:text-neutral-400 list-disc pl-4">
                  {selected.invalidation_conditions.map((r, idx) => (
                    <li key={idx}>{r}</li>
                  ))}
                </ul>
              </div>
              <p className="text-[11px] text-neutral-500 border-t border-neutral-200 dark:border-neutral-800 pt-2">
                Advisory Notice: AI interpretations are non-binding summaries of technical indicators
                and never execute trades directly or bypass risk checks.
              </p>
            </div>
          </div>
        ) : (
          <EmptyState
            title="No AI Analyses Recorded Yet"
            description="Select a symbol and timeframe above, then run a structured Gemini analysis on live market indicators."
          />
        )}
      </Panel>

      {/* Quantitative Multi-Asset Correlation, Z-Score & Ichimoku Matrix */}
      <div className="grid grid-cols-1 xl:grid-cols-12 gap-4">
        <Panel
          title="Quantitative Research Matrix"
          subtitle={`Z-scores, realized volatility clustering & Ichimoku bias across confirmed ${timeframe} candles`}
          className="xl:col-span-7"
        >
          {!quant || quant.assets.length === 0 ? (
            <EmptyState
              title="Awaiting Confirmed Candle History"
              description="Multi-asset Z-score and correlation calculations populate automatically as backfill completes."
            />
          ) : (
            <div className="space-y-4">
              <div className="overflow-x-auto">
                <table className="w-full text-xs">
                  <thead>
                    <tr className="text-neutral-500 border-b border-neutral-200 dark:border-neutral-800">
                      <th className="text-left py-2 font-medium">Asset</th>
                      <th className="text-right py-2 font-medium">Price Z(20)</th>
                      <th className="text-right py-2 font-medium">Ret Z(20)</th>
                      <th className="text-right py-2 font-medium">Vol(20)</th>
                      <th className="text-left py-2 pl-3 font-medium">Vol Regime</th>
                      <th className="text-left py-2 font-medium">Ichimoku Cloud</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-neutral-100 dark:divide-neutral-800/70 font-mono tabular-nums">
                    {quant.assets.map((a) => (
                      <tr key={a.symbol}>
                        <td className="py-2 font-semibold">{a.symbol}</td>
                        <td className="py-2 text-right">{a.priceZScore20}</td>
                        <td className="py-2 text-right">{a.returnZScore20}</td>
                        <td className="py-2 text-right">{a.realizedVol20Pct}%</td>
                        <td className="py-2 pl-3 font-sans capitalize text-neutral-500">
                          {a.volRegime.replace(/_/g, ' ')}
                        </td>
                        <td className="py-2 font-sans capitalize">
                          {a.ichimokuCloudBias.replace(/_/g, ' ')}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>

              {quant.correlationMatrix.length > 0 && (
                <div className="overflow-x-auto pt-2 border-t border-neutral-200 dark:border-neutral-800">
                  <div className="text-[11px] font-medium text-neutral-500 mb-1.5">
                    Cross-Asset Pearson Correlation &amp; Stat-Arb Spreads
                  </div>
                  <table className="w-full text-xs">
                    <thead>
                      <tr className="text-neutral-500 border-b border-neutral-200 dark:border-neutral-800">
                        <th className="text-left py-1.5 font-medium">Pair</th>
                        <th className="text-right py-1.5 font-medium">Samples</th>
                        <th className="text-right py-1.5 font-medium">Pearson r</th>
                        <th className="text-right py-1.5 font-medium">Beta</th>
                        <th className="text-right py-1.5 font-medium">Spread Z</th>
                        <th className="text-left py-1.5 pl-3 font-medium">Stat-Arb Bias</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-neutral-100 dark:divide-neutral-800/70 font-mono tabular-nums">
                      {quant.correlationMatrix.map((c) => (
                        <tr key={`${c.symbolA}_${c.symbolB}`}>
                          <td className="py-1.5 font-semibold">
                            {c.symbolA}/{c.symbolB}
                          </td>
                          <td className="py-1.5 text-right">{c.alignedSamples}</td>
                          <td className="py-1.5 text-right">{c.pearsonCorrelation}</td>
                          <td className="py-1.5 text-right">{c.hedgeBeta}</td>
                          <td className="py-1.5 text-right">{c.spreadZScore}</td>
                          <td className="py-1.5 pl-3 font-sans capitalize text-neutral-500">
                            {c.statArbSignal.replace(/_/g, ' ')}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
            </div>
          )}
        </Panel>

        {/* Deep Learning Sequence Readiness & Honest Status */}
        <Panel
          title="Deep Learning & Sequence Anomaly Engine"
          subtitle="Extensible LSTM/GRU/Transformer registry with live deterministic sequence drift telemetry"
          className="xl:col-span-5"
          action={
            <StatusText
              label={deepLearning?.neuralTrainingEnabled ? 'NEURAL ACTIVE' : 'INACTIVE (TRANSPARENT)'}
              tone="warning"
            />
          }
        >
          {!deepLearning ? (
            <p className="text-xs text-neutral-500 font-mono">Loading sequence engine status...</p>
          ) : (
            <div className="space-y-3 text-xs">
              <div className="grid grid-cols-2 gap-2 font-mono tabular-nums bg-neutral-50 dark:bg-[#0B0C10] border border-neutral-200 dark:border-neutral-800 rounded p-2.5">
                <div>
                  <div className="text-neutral-500 font-sans text-[11px]">Sequence Drift (σ)</div>
                  <div className="font-semibold">
                    {deepLearning.sequenceDriftScore !== null ? deepLearning.sequenceDriftScore : '—'}
                  </div>
                </div>
                <div>
                  <div className="text-neutral-500 font-sans text-[11px]">Volatility Anomaly Ratio</div>
                  <div className="font-semibold">
                    {deepLearning.volatilityAnomalyScore !== null
                      ? `${deepLearning.volatilityAnomalyScore}x`
                      : '—'}
                  </div>
                </div>
              </div>
              <p className="text-neutral-600 dark:text-neutral-400">
                {deepLearning.temporalConsistencyNote}
              </p>
              <div className="space-y-2">
                {deepLearning.architectures.map((arch) => (
                  <div
                    key={arch.id}
                    className="border border-neutral-200 dark:border-neutral-800 rounded p-2.5 space-y-1"
                  >
                    <div className="flex items-center justify-between gap-2">
                      <span className="font-semibold">{arch.name}</span>
                      <StatusText label={arch.status.toUpperCase()} tone="warning" />
                    </div>
                    <div className="text-[11px] font-mono text-neutral-500">
                      Seq={arch.sequenceLengthBars} bars · Features={arch.featureCount} · Weights=None
                    </div>
                    <p className="text-[11px] text-neutral-600 dark:text-neutral-400">{arch.reason}</p>
                  </div>
                ))}
              </div>
            </div>
          )}
        </Panel>
      </div>

      {/* Futures Carry/Liquidation & Options BSM Greeks Intelligence */}
      <Panel
        title="Futures Carry & Options BSM Intelligence"
        subtitle={
          derivatives?.optionsNote ||
          'Live Delta Exchange India Testnet futures carry/liquidation ranking and Black-Scholes-Merton options analytics'
        }
        action={
          derivatives ? (
            <StatusText
              label={
                derivatives.exchangeOptionsAvailable
                  ? `LIVE OPTIONS (${derivatives.optionsChainCount})`
                  : 'OPTIONS: BSM ANALYTICS / TESTNET READ-ONLY'
              }
              tone={derivatives.exchangeOptionsAvailable ? 'healthy' : 'warning'}
            />
          ) : null
        }
      >
        {!derivatives ? (
          <p className="text-xs text-neutral-500 font-mono">Loading derivatives intelligence...</p>
        ) : (
          <div className="grid grid-cols-1 xl:grid-cols-2 gap-4">
            <div className="overflow-x-auto">
              <div className="text-xs font-semibold mb-2">
                Top Perpetual &amp; Futures Contracts ({derivatives.underlyingAsset} · Spot{' '}
                {derivatives.spotPrice ? `$${formatPrice(derivatives.spotPrice)}` : '—'})
              </div>
              <table className="w-full text-xs">
                <thead>
                  <tr className="text-neutral-500 border-b border-neutral-200 dark:border-neutral-800">
                    <th className="text-left py-2 font-medium">Contract</th>
                    <th className="text-right py-2 font-medium">Mark</th>
                    <th className="text-right py-2 font-medium">Carry/yr</th>
                    <th className="text-right py-2 font-medium">2x Liq (L/S)</th>
                    <th className="text-right py-2 font-medium">Score</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-neutral-100 dark:divide-neutral-800/70 font-mono tabular-nums">
                  {derivatives.futures.slice(0, 8).map((f) => (
                    <tr key={f.symbol}>
                      <td className="py-2 font-semibold">{f.symbol}</td>
                      <td className="py-2 text-right">
                        {f.markPrice !== null ? `$${formatPrice(f.markPrice)}` : '—'}
                      </td>
                      <td className="py-2 text-right">
                        {f.annualizedCarryPct !== null ? `${f.annualizedCarryPct}%` : '—'}
                      </td>
                      <td className="py-2 text-right text-[11px]">
                        {f.longLiqPrice2x !== null && f.shortLiqPrice2x !== null
                          ? `$${Math.round(f.longLiqPrice2x)} / $${Math.round(f.shortLiqPrice2x)}`
                          : '—'}
                      </td>
                      <td className="py-2 text-right font-semibold">{f.opportunityScore}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>

            <div className="overflow-x-auto">
              <div className="text-xs font-semibold mb-2">
                Options Strategy Payoff &amp; Greeks Profiles (14D Horizon · BSM)
              </div>
              <table className="w-full text-xs">
                <thead>
                  <tr className="text-neutral-500 border-b border-neutral-200 dark:border-neutral-800">
                    <th className="text-left py-2 font-medium">Strategy</th>
                    <th className="text-right py-2 font-medium">Max Profit</th>
                    <th className="text-right py-2 font-medium">Max Loss</th>
                    <th className="text-right py-2 font-medium">Net Δ</th>
                    <th className="text-right py-2 font-medium">Net Θ/d</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-neutral-100 dark:divide-neutral-800/70 font-mono tabular-nums">
                  {derivatives.strategies.map((s) => (
                    <tr key={s.strategyName}>
                      <td className="py-2 font-sans font-medium">
                        {s.strategyName}{' '}
                        <span className="text-[10px] text-neutral-500">
                          ({s.simulationOnly ? 'Sim' : 'Live'})
                        </span>
                      </td>
                      <td className="py-2 text-right">
                        {s.maxProfitUsd === 'unlimited' ? 'Unlimited' : `$${s.maxProfitUsd}`}
                      </td>
                      <td className="py-2 text-right text-rose-500">${s.maxLossUsd}</td>
                      <td className="py-2 text-right">{s.netDelta}</td>
                      <td className="py-2 text-right">{s.netThetaPerDay}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>
        )}
      </Panel>

      <Panel title="Analysis History">
        {analyses.length === 0 ? (
          <p className="text-xs text-neutral-500">No historical analyses stored.</p>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-xs">
              <thead>
                <tr className="text-neutral-500 border-b border-neutral-200 dark:border-neutral-800">
                  <th className="text-left py-2">Time</th>
                  <th className="text-left py-2">Symbol</th>
                  <th className="text-left py-2">Regime</th>
                  <th className="text-left py-2">Direction</th>
                  <th className="text-right py-2">Model Confidence</th>
                  <th className="text-left py-2">Recommendation</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-neutral-100 dark:divide-neutral-800/70">
                {analyses.map((a) => (
                  <tr
                    key={a.id}
                    onClick={() => setSelected(a)}
                    className="cursor-pointer hover:bg-neutral-50 dark:hover:bg-neutral-800/40"
                  >
                    <td className="py-2 font-mono">{new Date(a.createdAt).toLocaleString()}</td>
                    <td className="py-2 font-mono font-semibold">
                      {a.symbol} · {a.timeframe}
                    </td>
                    <td className="py-2">{a.market_regime}</td>
                    <td className="py-2 capitalize">{a.direction}</td>
                    <td className="py-2 text-right font-mono tabular-nums">
                      {Math.round(a.confidence * 100)}%
                    </td>
                    <td className="py-2 font-mono">{a.recommendation}</td>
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
