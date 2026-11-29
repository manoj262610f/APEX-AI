import { useEffect, useState } from 'react';
import {
  DEFAULT_WATCHLIST_SYMBOLS,
  SUPPORTED_TIMEFRAMES,
  type Timeframe,
} from '../../shared/constants/trading.ts';
import type { AiMarketAnalysis, ModelRegistryEntry } from '../../shared/types/trading.ts';
import { EmptyState, Panel, StatusText } from '../components/UiPrimitives.tsx';
import { useAuth } from '../hooks/useAuth.tsx';
import { apiGet, apiPost } from '../services/api.ts';

export function AiIntelligencePage() {
  const { user, signIn } = useAuth();
  const [symbol, setSymbol] = useState('BTCUSD');
  const [availableSymbols, setAvailableSymbols] = useState<string[]>([...DEFAULT_WATCHLIST_SYMBOLS]);
  const [timeframe, setTimeframe] = useState<Timeframe>('15m');
  const [analyses, setAnalyses] = useState<AiMarketAnalysis[]>([]);
  const [models, setModels] = useState<ModelRegistryEntry[]>([]);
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
        subtitle="Purged time-series logistic regression with triple-barrier labeling & out-of-sample Brier calibration (zero future data leakage)"
        action={
          <button
            type="button"
            onClick={() => void handleTrainModel()}
            disabled={trainingModel}
            className="px-3.5 py-1.5 text-xs font-semibold rounded border border-neutral-300 dark:border-neutral-700 hover:bg-neutral-100 dark:hover:bg-neutral-800 disabled:opacity-50"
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
      <Panel
        title="Gemini AI Quantitative Market Analysis"
        subtitle="Server-side Gemini analysis of validated technical indicators · Strictly advisory; deterministic Strategy & Risk Engines govern execution"
        action={
          <div className="flex flex-wrap items-center gap-2">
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
              {SUPPORTED_TIMEFRAMES.slice(0, 8).map((tf) => (
                <option key={tf} value={tf} className="bg-[#111318]">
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
                    <span className="text-neutral-300">{selected.multi_timeframe_alignment}</span>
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
