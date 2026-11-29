import { useEffect, useState } from 'react';
import {
  DEFAULT_WATCHLIST_SYMBOLS,
  SUPPORTED_TIMEFRAMES,
  type Timeframe,
} from '../../shared/constants/trading.ts';
import type { BacktestRunResult, StrategyConfig } from '../../shared/types/trading.ts';
import { BacktestEquityChart } from '../charts/TradingCharts.tsx';
import { EmptyState, formatPrice, formatUsd, Panel, StatCell } from '../components/UiPrimitives.tsx';
import { useAuth } from '../hooks/useAuth.tsx';
import { apiGet, apiPost } from '../services/api.ts';

export function BacktestingPage() {
  const { user, signIn } = useAuth();
  const [strategies, setStrategies] = useState<StrategyConfig[]>([]);
  const [availableSymbols, setAvailableSymbols] = useState<string[]>([...DEFAULT_WATCHLIST_SYMBOLS]);
  const [runs, setRuns] = useState<BacktestRunResult[]>([]);
  const [selectedRun, setSelectedRun] = useState<BacktestRunResult | null>(null);

  const [strategyId, setStrategyId] = useState('ema_crossover_trend');
  const [symbol, setSymbol] = useState('BTCUSD');
  const [timeframe, setTimeframe] = useState<Timeframe>('15m');
  const [initialCapital, setInitialCapital] = useState('10000');
  const [feeRateBps, setFeeRateBps] = useState('5');
  const [slippageBps, setSlippageBps] = useState('3');
  const [fundingBps, setFundingBps] = useState('1');
  const [exitOnOppositeSignal, setExitOnOppositeSignal] = useState(false);
  const [loading, setLoading] = useState(true);
  const [running, setRunning] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    setLoading(true);
    void Promise.all([
      apiGet<{ strategies: StrategyConfig[] }>('/strategies'),
      apiGet<{ runs: BacktestRunResult[] }>('/backtest/history'),
      apiGet<{ availableSymbols?: string[]; watchlist?: string[] }>('/markets/overview').catch(() => ({
        availableSymbols: [],
        watchlist: [...DEFAULT_WATCHLIST_SYMBOLS],
      })),
    ])
      .then(([sRes, bRes, mktRes]) => {
        setStrategies(sRes.strategies);
        setRuns(bRes.runs);
        if (bRes.runs.length > 0) setSelectedRun(bRes.runs[0]);
        const merged = Array.from(
          new Set([
            ...(mktRes.watchlist || DEFAULT_WATCHLIST_SYMBOLS),
            ...(mktRes.availableSymbols || []),
          ])
        );
        if (merged.length > 0) setAvailableSymbols(merged);
      })
      .catch((err) => {
        setError(err instanceof Error ? err.message : 'Failed to load backtest workspace');
      })
      .finally(() => setLoading(false));
  }, []);

  const handleRunBacktest = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!user) {
      await signIn();
      return;
    }
    setRunning(true);
    setError(null);
    try {
      const res = await apiPost<{ run: BacktestRunResult }>('/backtest/run', {
        strategyId,
        symbol,
        timeframe,
        initialCapital: Number(initialCapital),
        feeRateBps: Number(feeRateBps),
        slippageBps: Number(slippageBps),
        fundingRatePer8hBps: Number(fundingBps),
        limit: 500,
        exitOnOppositeSignal,
      });
      setRuns((prev) => [res.run, ...prev]);
      setSelectedRun(res.run);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Backtest failed');
    } finally {
      setRunning(false);
    }
  };

  const oos = selectedRun?.outOfSampleMetrics;

  return (
    <div className="space-y-4">
      <Panel
        title="Historical Backtesting & Out-of-Sample Walk-Forward Engine"
        subtitle="Zero look-ahead bar-by-bar simulation with taker fees, slippage, and 8h perpetual funding costs"
        action={
          <span className="text-[11px] font-mono px-2.5 py-1 rounded border border-amber-500/40 bg-amber-500/10 text-amber-400">
            SIMULATED HISTORICAL RESULTS
          </span>
        }
      >
        <form onSubmit={handleRunBacktest} className="grid grid-cols-2 md:grid-cols-4 lg:grid-cols-8 gap-3 text-xs">
          <div className="col-span-2">
            <label className="block text-neutral-500 mb-1">Strategy</label>
            <select
              value={strategyId}
              onChange={(e) => setStrategyId(e.target.value)}
              className="w-full px-2.5 py-1.5 rounded border border-neutral-300 dark:border-neutral-700 bg-transparent"
            >
              {strategies.map((s) => (
                <option key={s.id} value={s.id} className="bg-[#111318]">
                  {s.name}
                </option>
              ))}
            </select>
          </div>
          <div>
            <label className="block text-neutral-500 mb-1">Symbol</label>
            <select
              value={symbol}
              onChange={(e) => setSymbol(e.target.value)}
              className="w-full px-2.5 py-1.5 rounded border border-neutral-300 dark:border-neutral-700 bg-transparent font-mono"
            >
              {availableSymbols.map((s) => (
                <option key={s} value={s} className="bg-[#111318]">
                  {s}
                </option>
              ))}
            </select>
          </div>
          <div>
            <label className="block text-neutral-500 mb-1">Timeframe</label>
            <select
              value={timeframe}
              onChange={(e) => setTimeframe(e.target.value as Timeframe)}
              className="w-full px-2.5 py-1.5 rounded border border-neutral-300 dark:border-neutral-700 bg-transparent font-mono"
            >
              {SUPPORTED_TIMEFRAMES.slice(0, 8).map((tf) => (
                <option key={tf} value={tf} className="bg-[#111318]">
                  {tf}
                </option>
              ))}
            </select>
          </div>
          <div>
            <label className="block text-neutral-500 mb-1">Capital ($)</label>
            <input
              type="number"
              value={initialCapital}
              onChange={(e) => setInitialCapital(e.target.value)}
              className="w-full px-2.5 py-1.5 rounded border border-neutral-300 dark:border-neutral-700 bg-transparent font-mono"
            />
          </div>
          <div>
            <label className="block text-neutral-500 mb-1">Fee / Slip (bps)</label>
            <div className="flex gap-1">
              <input
                type="number"
                value={feeRateBps}
                onChange={(e) => setFeeRateBps(e.target.value)}
                className="w-1/2 px-2 py-1.5 rounded border border-neutral-300 dark:border-neutral-700 bg-transparent font-mono"
              />
              <input
                type="number"
                value={slippageBps}
                onChange={(e) => setSlippageBps(e.target.value)}
                className="w-1/2 px-2 py-1.5 rounded border border-neutral-300 dark:border-neutral-700 bg-transparent font-mono"
              />
            </div>
          </div>
          <div>
            <label className="block text-neutral-500 mb-1">Funding (bps/8h)</label>
            <input
              type="number"
              value={fundingBps}
              onChange={(e) => setFundingBps(e.target.value)}
              className="w-full px-2.5 py-1.5 rounded border border-neutral-300 dark:border-neutral-700 bg-transparent font-mono"
            />
          </div>
          <div className="flex items-end">
            <button
              type="submit"
              disabled={running}
              className="w-full py-1.5 px-3 rounded bg-orange-500 text-black font-semibold hover:bg-orange-400 disabled:opacity-50"
            >
              {running ? 'Simulating...' : 'Run Backtest'}
            </button>
          </div>
          <div className="col-span-2 md:col-span-4 lg:col-span-8 flex items-center justify-between pt-1">
            <label className="inline-flex items-center gap-2 text-neutral-400 cursor-pointer">
              <input
                type="checkbox"
                checked={exitOnOppositeSignal}
                onChange={(e) => setExitOnOppositeSignal(e.target.checked)}
                className="rounded border-neutral-700"
              />
              Exit open positions on opposite deterministic strategy signal
            </label>
            {runs.length > 1 && (
              <select
                value={selectedRun?.id || ''}
                onChange={(e) => {
                  const found = runs.find((r) => r.id === e.target.value);
                  if (found) setSelectedRun(found);
                }}
                className="px-2.5 py-1 rounded border border-neutral-300 dark:border-neutral-700 bg-transparent font-mono"
              >
                {runs.map((r) => (
                  <option key={r.id} value={r.id} className="bg-[#111318]">
                    {r.symbol} {r.timeframe} · {r.strategyName} ({new Date(r.createdAt).toLocaleTimeString()})
                  </option>
                ))}
              </select>
            )}
          </div>
        </form>
        {error && <p className="text-xs text-rose-500 font-mono mt-2">{error}</p>}
      </Panel>

      {loading && !selectedRun ? (
        <Panel title="Backtest Results">
          <p className="text-xs text-neutral-500 font-mono">Loading saved backtest runs...</p>
        </Panel>
      ) : selectedRun && oos ? (
        <>
          {oos.insufficientDataWarning && (
            <div className="border border-amber-500/30 bg-amber-500/5 rounded-lg px-4 py-2.5 text-xs text-amber-600 dark:text-amber-400">
              Statistical Warning: Fewer than 10 out-of-sample trades ({oos.tradeCount} executed). Do not infer live profitability from small sample sizes.
            </div>
          )}

          <div className="grid grid-cols-2 md:grid-cols-6 gap-3">
            <StatCell
              label="OOS Net Profit"
              value={formatUsd(oos.netProfit)}
              tone={oos.netProfit >= 0 ? 'positive' : 'negative'}
              subtext={`Train: ${formatUsd(selectedRun.inSampleMetrics.netProfit)}`}
            />
            <StatCell
              label="OOS Win Rate"
              value={`${oos.winRate}%`}
              subtext={`Trades: ${oos.tradeCount} (Total ${selectedRun.trades.length})`}
            />
            <StatCell
              label="Profit Factor"
              value={oos.profitFactor.toFixed(2)}
              subtext={`Expectancy: ${formatUsd(oos.expectancy)}`}
            />
            <StatCell
              label="Max Drawdown"
              value={`${oos.maxDrawdownPct.toFixed(2)}%`}
              tone="negative"
              subtext={formatUsd(oos.maxDrawdown)}
            />
            <StatCell
              label="Sharpe / Sortino"
              value={`${oos.sharpeRatio.toFixed(2)} / ${oos.sortinoRatio.toFixed(2)}`}
              subtext={`Avg Hold: ${Math.round(oos.averageHoldingSeconds / 60)}m`}
            />
            <StatCell
              label="Validation Net P&L"
              value={formatUsd(selectedRun.validationMetrics.netProfit)}
              subtext={`Win: ${selectedRun.validationMetrics.winRate}%`}
            />
          </div>

          <Panel
            title={`Equity Curve · ${selectedRun.strategyName} (${selectedRun.symbol} ${selectedRun.timeframe})`}
            subtitle="Combined Train (50%) -> Validation (25%) -> Out-of-Sample (25%) equity progression · Simulated historical results"
          >
            <BacktestEquityChart curve={selectedRun.equityCurve} />
          </Panel>

          <div className="grid grid-cols-1 lg:grid-cols-3 gap-4">
            <Panel title="Walk-Forward Windows">
              <div className="space-y-2 text-xs font-mono">
                {selectedRun.walkForwardWindows.map((w) => (
                  <div
                    key={w.windowIndex}
                    className="flex items-center justify-between py-1.5 border-b border-neutral-100 dark:border-neutral-800/70"
                  >
                    <span>Window #{w.windowIndex}</span>
                    <span>{w.tradeCount} trades</span>
                    <span>{w.winRate}% WR</span>
                    <span className={w.netProfit >= 0 ? 'text-emerald-500' : 'text-rose-500'}>
                      {formatUsd(w.netProfit)}
                    </span>
                  </div>
                ))}
              </div>
            </Panel>

            <Panel title="Simulated Trade History" className="lg:col-span-2">
              {selectedRun.trades.length === 0 ? (
                <p className="text-xs text-neutral-500">No trades triggered during simulation window.</p>
              ) : (
                <div className="overflow-x-auto max-h-72">
                  <table className="w-full text-xs">
                    <thead>
                      <tr className="text-neutral-500 border-b border-neutral-200 dark:border-neutral-800">
                        <th className="text-left py-2">Side</th>
                        <th className="text-right py-2">Entry</th>
                        <th className="text-right py-2">Exit</th>
                        <th className="text-right py-2">Fees + Funding</th>
                        <th className="text-right py-2">Net P&L</th>
                        <th className="text-left py-2 pl-3">Exit Reason</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-neutral-100 dark:divide-neutral-800/70">
                      {selectedRun.trades.slice(0, 50).map((t) => (
                        <tr key={t.id}>
                          <td className="py-1.5 font-mono uppercase">{t.side}</td>
                          <td className="py-1.5 text-right font-mono tabular-nums">
                            ${formatPrice(t.entryPrice)}
                          </td>
                          <td className="py-1.5 text-right font-mono tabular-nums">
                            ${formatPrice(t.exitPrice)}
                          </td>
                          <td className="py-1.5 text-right font-mono tabular-nums text-neutral-500">
                            ${(t.feesPaid + t.fundingPaid).toFixed(2)}
                          </td>
                          <td
                            className={`py-1.5 text-right font-mono tabular-nums ${
                              t.netPnl >= 0 ? 'text-emerald-500' : 'text-rose-500'
                            }`}
                          >
                            {formatUsd(t.netPnl)}
                          </td>
                          <td className="py-1.5 pl-3 font-mono text-neutral-400">
                            {t.exitReason}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
            </Panel>
          </div>
        </>
      ) : (
        <Panel title="Backtest Results">
          <EmptyState
            title="No Backtest Runs Executed Yet"
            description="Configure a strategy and symbol above to run a realistic historical simulation."
          />
        </Panel>
      )}
    </div>
  );
}
