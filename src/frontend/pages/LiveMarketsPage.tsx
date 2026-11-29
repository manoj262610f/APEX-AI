import { useCallback, useEffect, useState } from 'react';
import {
  DEFAULT_WATCHLIST_SYMBOLS,
  SUPPORTED_TIMEFRAMES,
  type Timeframe,
} from '../../shared/constants/trading.ts';
import type {
  DataQualityReport,
  FeatureVector,
  IndicatorSnapshot,
  NormalizedCandle,
  NormalizedOrderBookDepth,
  NormalizedOrderBookL1,
  NormalizedTicker,
  NormalizedTrade,
} from '../../shared/types/trading.ts';
import { OscillatorChart, PriceAndOverlayChart } from '../charts/TradingCharts.tsx';
import { formatPrice, Panel, StatCell } from '../components/UiPrimitives.tsx';
import { useAuth } from '../hooks/useAuth.tsx';
import type { LiveTerminalState } from '../hooks/useLiveSocket.ts';
import { apiGet, apiPost } from '../services/api.ts';

interface PositionSizeCalc {
  recommendedSize: number;
  notionalUsd: number;
  riskUsd: number;
  requiredMarginUsd: number;
  riskRewardRatio: number | null;
  cappedByMaxPosition: boolean;
  valid: boolean;
  reason?: string;
}

export function LiveMarketsPage({ liveState }: { liveState: LiveTerminalState }) {
  const { user, signIn } = useAuth();
  const [symbol, setSymbol] = useState<string>('BTCUSD');
  const [availableSymbols, setAvailableSymbols] = useState<string[]>([...DEFAULT_WATCHLIST_SYMBOLS]);
  const [timeframe, setTimeframe] = useState<Timeframe>('15m');
  const [candles, setCandles] = useState<NormalizedCandle[]>([]);
  const [quality, setQuality] = useState<DataQualityReport | null>(null);
  const [indicators, setIndicators] = useState<IndicatorSnapshot[]>([]);
  const [latestInd, setLatestInd] = useState<IndicatorSnapshot | null>(null);
  const [features, setFeatures] = useState<FeatureVector | null>(null);
  const [depth, setDepth] = useState<NormalizedOrderBookDepth | null>(null);
  const [trades, setTrades] = useState<NormalizedTrade[]>([]);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [backfilling, setBackfilling] = useState(false);

  // Demo order ticket state
  const [side, setSide] = useState<'buy' | 'sell'>('buy');
  const [orderType, setOrderType] = useState<'market_order' | 'limit_order'>('market_order');
  const [size, setSize] = useState('1');
  const [limitPrice, setLimitPrice] = useState('');
  const [stopLoss, setStopLoss] = useState('');
  const [takeProfit, setTakeProfit] = useState('');
  const [leverage, setLeverage] = useState('2');
  const [sizingCalc, setSizingCalc] = useState<PositionSizeCalc | null>(null);
  const [sizingLoading, setSizingLoading] = useState(false);
  const [orderStatusMsg, setOrderStatusMsg] = useState<{ type: 'ok' | 'err'; text: string } | null>(
    null
  );
  const [submitting, setSubmitting] = useState(false);

  useEffect(() => {
    void apiGet<{ availableSymbols?: string[]; watchlist?: string[] }>('/markets/overview')
      .then((res) => {
        const merged = Array.from(
          new Set([
            ...(res.watchlist || DEFAULT_WATCHLIST_SYMBOLS),
            ...(res.availableSymbols || []),
          ])
        );
        if (merged.length > 0) setAvailableSymbols(merged);
      })
      .catch(() => undefined);
  }, []);

  const loadMarketData = useCallback(async () => {
    setLoading(true);
    setLoadError(null);
    try {
      const [candleRes, indRes, depthRes, tradesRes] = await Promise.all([
        apiGet<{ candles: NormalizedCandle[]; quality: DataQualityReport }>(
          `/markets/candles?symbol=${symbol}&timeframe=${timeframe}&limit=300`
        ),
        apiGet<{
          latest: IndicatorSnapshot | null;
          features: FeatureVector | null;
          series: IndicatorSnapshot[];
        }>(`/indicators?symbol=${symbol}&timeframe=${timeframe}`),
        apiGet<{ depth: NormalizedOrderBookDepth | null }>(`/markets/depth?symbol=${symbol}`).catch(
          () => ({ depth: null })
        ),
        apiGet<{ trades: NormalizedTrade[] }>(`/markets/trades?symbol=${symbol}`).catch(() => ({
          trades: [],
        })),
      ]);
      setCandles(candleRes.candles);
      setQuality(candleRes.quality);
      setIndicators(indRes.series);
      setLatestInd(indRes.latest);
      setFeatures(indRes.features);
      setDepth(depthRes.depth);
      setTrades(tradesRes.trades);

      const refPrice = indRes.latest?.close;
      const atr = indRes.latest?.atr14 ?? (refPrice ? refPrice * 0.015 : 0);
      if (refPrice && !stopLoss && !takeProfit) {
        setStopLoss((side === 'buy' ? refPrice - atr * 1.8 : refPrice + atr * 1.8).toFixed(2));
        setTakeProfit((side === 'buy' ? refPrice + atr * 3.2 : refPrice - atr * 3.2).toFixed(2));
      }
    } catch (err) {
      setLoadError(err instanceof Error ? err.message : 'Failed to load market data');
    } finally {
      setLoading(false);
    }
  }, [symbol, timeframe]);

  useEffect(() => {
    void loadMarketData();
  }, [loadMarketData]);

  // Append/update live candle from WS when matching active symbol & timeframe
  useEffect(() => {
    const lc = liveState.latestCandle;
    if (!lc || lc.symbol !== symbol || lc.timeframe !== timeframe) return;
    setCandles((prev) => {
      const idx = prev.findIndex((c) => c.timestamp === lc.timestamp);
      if (idx >= 0) {
        const next = [...prev];
        next[idx] = lc;
        return next;
      }
      return [...prev, lc].slice(-300);
    });
  }, [liveState.latestCandle, symbol, timeframe]);

  const ticker: NormalizedTicker | undefined = liveState.tickers[symbol];
  const orderBook: NormalizedOrderBookL1 | undefined = liveState.orderBooks[symbol];
  const liveDepth = liveState.orderBookDepths[symbol] || depth;
  const liveTrades =
    (liveState.recentTrades[symbol]?.length ?? 0) > 0 ? liveState.recentTrades[symbol] : trades;
  const currentPrice = ticker?.lastPrice ?? latestInd?.close ?? null;

  const handleBackfill = async () => {
    if (!user) {
      await signIn();
      return;
    }
    setBackfilling(true);
    setOrderStatusMsg(null);
    try {
      await apiPost('/markets/backfill', { symbol, timeframe, bars: 300 });
      await loadMarketData();
    } catch (err) {
      setOrderStatusMsg({
        type: 'err',
        text: err instanceof Error ? err.message : 'Backfill failed',
      });
    } finally {
      setBackfilling(false);
    }
  };

  const handleCalculatePositionSize = async () => {
    const entry =
      orderType === 'limit_order' && Number(limitPrice) > 0
        ? Number(limitPrice)
        : currentPrice ?? 0;
    const sl = Number(stopLoss);
    const tp = Number(takeProfit);
    if (!entry || !sl) return;
    setSizingLoading(true);
    try {
      const res = await apiPost<{ calculation: PositionSizeCalc }>('/risk/position-size', {
        symbol,
        entryPrice: entry,
        stopLoss: sl,
        takeProfit: tp > 0 ? tp : undefined,
        leverage: Number(leverage) || 2,
      });
      setSizingCalc(res.calculation);
      if (res.calculation.valid && res.calculation.recommendedSize >= 1) {
        setSize(String(Math.max(1, Math.floor(res.calculation.recommendedSize))));
      }
    } catch {
      // ignore sizing failure
    } finally {
      setSizingLoading(false);
    }
  };

  const handlePlaceDemoOrder = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!user) {
      await signIn();
      return;
    }
    setSubmitting(true);
    setOrderStatusMsg(null);
    try {
      const res = await apiPost<{ order?: { id: string; status: string } }>('/orders', {
        clientOrderId: `apex_${symbol}_${Date.now()}`,
        symbol,
        side,
        orderType,
        size: Number(size),
        limitPrice: orderType === 'limit_order' ? Number(limitPrice) : undefined,
        stopLoss: Number(stopLoss),
        takeProfit: Number(takeProfit),
        leverage: Number(leverage),
      });
      setOrderStatusMsg({
        type: 'ok',
        text: `Demo order submitted (${res.order?.id}): status=${res.order?.status}`,
      });
    } catch (err) {
      setOrderStatusMsg({
        type: 'err',
        text: err instanceof Error ? err.message : 'Order rejected by risk or exchange gate',
      });
    } finally {
      setSubmitting(false);
    }
  };

  const quickWatchlist = availableSymbols.slice(0, 6);

  return (
    <div className="space-y-4">
      {/* Symbol & Timeframe Controls */}
      <div className="flex flex-wrap items-center justify-between gap-3 bg-white dark:bg-[#111318] border border-neutral-200 dark:border-neutral-800/90 rounded-lg px-4 py-3">
        <div className="flex flex-wrap items-center gap-1.5">
          {quickWatchlist.map((sym) => (
            <button
              key={sym}
              type="button"
              onClick={() => {
                setSymbol(sym);
                setStopLoss('');
                setTakeProfit('');
                setSizingCalc(null);
              }}
              className={`px-3 py-1.5 text-xs font-mono font-medium rounded-md transition-colors ${
                symbol === sym
                  ? 'bg-orange-500 text-black'
                  : 'text-neutral-600 dark:text-neutral-300 hover:bg-neutral-100 dark:hover:bg-neutral-800'
              }`}
            >
              {sym}
            </button>
          ))}
          {availableSymbols.length > 6 && (
            <select
              value={symbol}
              onChange={(e) => {
                setSymbol(e.target.value);
                setStopLoss('');
                setTakeProfit('');
                setSizingCalc(null);
              }}
              className="px-2.5 py-1.5 text-xs font-mono rounded border border-neutral-300 dark:border-neutral-700 bg-transparent"
            >
              {availableSymbols.map((s) => (
                <option key={s} value={s} className="bg-[#111318]">
                  {s}
                </option>
              ))}
            </select>
          )}
        </div>

        <div className="flex flex-wrap items-center gap-1">
          {SUPPORTED_TIMEFRAMES.map((tf) => (
            <button
              key={tf}
              type="button"
              onClick={() => setTimeframe(tf)}
              className={`px-2 py-1 text-xs font-mono rounded transition-colors ${
                timeframe === tf
                  ? 'bg-neutral-900 dark:bg-neutral-100 text-white dark:text-black font-semibold'
                  : 'text-neutral-500 hover:text-neutral-900 dark:hover:text-neutral-100'
              }`}
            >
              {tf}
            </button>
          ))}
          <button
            type="button"
            onClick={() => void handleBackfill()}
            disabled={backfilling}
            className="ml-2 px-3 py-1 text-xs font-medium rounded border border-neutral-300 dark:border-neutral-700 hover:bg-neutral-100 dark:hover:bg-neutral-800 disabled:opacity-50 whitespace-nowrap"
          >
            {backfilling ? 'Syncing...' : 'Sync Candles'}
          </button>
        </div>
      </div>

      {loadError && (
        <div className="border border-rose-500/40 bg-rose-500/10 text-rose-400 rounded-lg px-4 py-2 text-xs font-mono">
          {loadError}
        </div>
      )}

      {/* Top Market Metrics */}
      <div className="grid grid-cols-2 md:grid-cols-5 gap-3">
        <StatCell
          label={`${symbol} Price`}
          value={currentPrice !== null ? `$${formatPrice(currentPrice)}` : '—'}
          subtext={`Mark: ${ticker ? `$${formatPrice(ticker.markPrice)}` : '—'}`}
        />
        <StatCell
          label="L1 Best Bid / Ask"
          value={
            orderBook
              ? `${formatPrice(orderBook.bestBid)} / ${formatPrice(orderBook.bestAsk)}`
              : 'Waiting L1'
          }
          subtext={orderBook ? `Spread: ${orderBook.spreadPct.toFixed(3)}%` : 'WS/REST L1 Book'}
        />
        <StatCell
          label="RSI (14) / ADX (14)"
          value={`${latestInd?.rsi14 !== null && latestInd?.rsi14 !== undefined ? latestInd.rsi14.toFixed(1) : '—'} / ${
            latestInd?.adx14 !== null && latestInd?.adx14 !== undefined ? latestInd.adx14.toFixed(1) : '—'
          }`}
          subtext={`Regime: ${features?.marketRegime ?? '—'}`}
        />
        <StatCell
          label="ATR (14) / RelVol"
          value={latestInd?.atr14 ? `$${formatPrice(latestInd.atr14)}` : '—'}
          subtext={`ATR%: ${features ? `${features.volatilityAtrPct.toFixed(2)}%` : '—'} · RelVol: ${
            latestInd?.relativeVolume20 !== null && latestInd?.relativeVolume20 !== undefined
              ? `${latestInd.relativeVolume20.toFixed(2)}x`
              : '—'
          }`}
        />
        <StatCell
          label="Candle Quality"
          value={`${candles.length} Bars`}
          subtext={
            quality
              ? `Gaps: ${quality.missingIntervals.length} · ${quality.isStale ? 'Stale' : 'Fresh'}`
              : 'Checking...'
          }
        />
      </div>

      <div className="grid grid-cols-1 xl:grid-cols-4 gap-4">
        {/* Main Chart + Oscillator + Depth & Trades */}
        <div className="xl:col-span-3 space-y-4">
          <Panel
            title={`${symbol} · ${timeframe} Price & Moving Averages`}
            subtitle={
              loading
                ? 'Loading historical candles...'
                : `EMA9 / EMA21 / VWAP overlay · Support $${formatPrice(latestInd?.supportLevel)} · Resistance $${formatPrice(latestInd?.resistanceLevel)}`
            }
          >
            <PriceAndOverlayChart candles={candles} indicators={indicators} />
          </Panel>

          <Panel title="RSI (14) & MACD Histogram">
            <OscillatorChart indicators={indicators} />
          </Panel>

          <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
            <Panel
              title="L2 Order Book Depth"
              subtitle={
                liveDepth
                  ? `Spread ${liveDepth.spreadPct.toFixed(3)}% · Bid Liq $${liveDepth.bidLiquidityUsd.toLocaleString()} · Ask Liq $${liveDepth.askLiquidityUsd.toLocaleString()}`
                  : 'Waiting for Delta Testnet L2 depth'
              }
            >
              {liveDepth ? (
                <div className="grid grid-cols-2 gap-3 text-xs font-mono">
                  <div>
                    <div className="text-emerald-500 font-semibold mb-1">Bids (Price · Size)</div>
                    <div className="space-y-1">
                      {liveDepth.bids.slice(0, 8).map((b, i) => (
                        <div key={i} className="flex justify-between">
                          <span className="text-emerald-400">${formatPrice(b.price)}</span>
                          <span className="text-neutral-400">{b.size}</span>
                        </div>
                      ))}
                    </div>
                  </div>
                  <div>
                    <div className="text-rose-500 font-semibold mb-1">Asks (Price · Size)</div>
                    <div className="space-y-1">
                      {liveDepth.asks.slice(0, 8).map((a, i) => (
                        <div key={i} className="flex justify-between">
                          <span className="text-rose-400">${formatPrice(a.price)}</span>
                          <span className="text-neutral-400">{a.size}</span>
                        </div>
                      ))}
                    </div>
                  </div>
                </div>
              ) : (
                <p className="text-xs text-neutral-500">Order book depth unavailable for {symbol}.</p>
              )}
            </Panel>

            <Panel title="Recent Market Trades" subtitle="Live normalized Delta Exchange Testnet prints">
              {liveTrades.length > 0 ? (
                <div className="space-y-1 text-xs font-mono max-h-52 overflow-y-auto">
                  {liveTrades.slice(0, 14).map((t) => (
                    <div
                      key={t.id}
                      className="flex items-center justify-between py-0.5 border-b border-neutral-100 dark:border-neutral-800/60"
                    >
                      <span
                        className={
                          t.side === 'buy'
                            ? 'text-emerald-400'
                            : t.side === 'sell'
                              ? 'text-rose-400'
                              : 'text-neutral-300'
                        }
                      >
                        ${formatPrice(t.price)}
                      </span>
                      <span className="text-neutral-400">{t.size}</span>
                      <span className="text-neutral-500">
                        {new Date(t.timestamp).toLocaleTimeString()}
                      </span>
                    </div>
                  ))}
                </div>
              ) : (
                <p className="text-xs text-neutral-500">No recent trades recorded for {symbol}.</p>
              )}
            </Panel>
          </div>
        </div>

        {/* Right Column: Demo Order Ticket + Quantitative Feature Snapshot */}
        <div className="space-y-4">
          <Panel
            title="Demo Order Ticket"
            subtitle="TRADING_MODE=DEMO · 12-Step Risk Gate Enforced"
          >
            <form onSubmit={handlePlaceDemoOrder} className="space-y-3 text-xs">
              <div className="grid grid-cols-2 gap-1.5">
                <button
                  type="button"
                  onClick={() => setSide('buy')}
                  className={`py-2 rounded font-semibold transition-colors ${
                    side === 'buy'
                      ? 'bg-emerald-600 text-white'
                      : 'bg-neutral-100 dark:bg-neutral-800 text-neutral-500'
                  }`}
                >
                  BUY / LONG
                </button>
                <button
                  type="button"
                  onClick={() => setSide('sell')}
                  className={`py-2 rounded font-semibold transition-colors ${
                    side === 'sell'
                      ? 'bg-rose-600 text-white'
                      : 'bg-neutral-100 dark:bg-neutral-800 text-neutral-500'
                  }`}
                >
                  SELL / SHORT
                </button>
              </div>

              <div className="grid grid-cols-2 gap-2">
                <div>
                  <label className="block text-neutral-500 mb-1">Order Type</label>
                  <select
                    value={orderType}
                    onChange={(e) =>
                      setOrderType(e.target.value as 'market_order' | 'limit_order')
                    }
                    className="w-full px-2.5 py-1.5 rounded border border-neutral-300 dark:border-neutral-700 bg-transparent"
                  >
                    <option value="market_order" className="bg-[#111318]">
                      Market
                    </option>
                    <option value="limit_order" className="bg-[#111318]">
                      Limit
                    </option>
                  </select>
                </div>
                <div>
                  <label className="block text-neutral-500 mb-1">Leverage (x)</label>
                  <input
                    type="number"
                    min="1"
                    max="25"
                    step="1"
                    value={leverage}
                    onChange={(e) => setLeverage(e.target.value)}
                    className="w-full px-2.5 py-1.5 rounded border border-neutral-300 dark:border-neutral-700 bg-transparent font-mono"
                  />
                </div>
              </div>

              <div>
                <div className="flex items-center justify-between mb-1">
                  <label className="text-neutral-500">Contracts (Size)</label>
                  <button
                    type="button"
                    onClick={() => void handleCalculatePositionSize()}
                    disabled={sizingLoading}
                    className="text-[11px] font-mono text-orange-500 hover:underline disabled:opacity-50"
                  >
                    {sizingLoading ? 'Calculating...' : 'Auto-Size Risk'}
                  </button>
                </div>
                <input
                  type="number"
                  min="1"
                  step="1"
                  required
                  value={size}
                  onChange={(e) => setSize(e.target.value)}
                  className="w-full px-2.5 py-1.5 rounded border border-neutral-300 dark:border-neutral-700 bg-transparent font-mono"
                />
                {sizingCalc && sizingCalc.valid && (
                  <p className="text-[11px] font-mono text-neutral-400 mt-1">
                    Rec: {sizingCalc.recommendedSize} · Notional ${sizingCalc.notionalUsd} · Risk ${sizingCalc.riskUsd} · R:R{' '}
                    {sizingCalc.riskRewardRatio ?? '—'}
                  </p>
                )}
              </div>

              {orderType === 'limit_order' && (
                <div>
                  <label className="block text-neutral-500 mb-1">Limit Price (USD)</label>
                  <input
                    type="number"
                    step="any"
                    required
                    value={limitPrice}
                    onChange={(e) => setLimitPrice(e.target.value)}
                    className="w-full px-2.5 py-1.5 rounded border border-neutral-300 dark:border-neutral-700 bg-transparent font-mono"
                  />
                </div>
              )}

              <div className="grid grid-cols-2 gap-2">
                <div>
                  <label className="block text-neutral-500 mb-1">Stop Loss (Required)</label>
                  <input
                    type="number"
                    step="any"
                    required
                    value={stopLoss}
                    onChange={(e) => setStopLoss(e.target.value)}
                    className="w-full px-2.5 py-1.5 rounded border border-neutral-300 dark:border-neutral-700 bg-transparent font-mono"
                  />
                </div>
                <div>
                  <label className="block text-neutral-500 mb-1">Take Profit (Required)</label>
                  <input
                    type="number"
                    step="any"
                    required
                    value={takeProfit}
                    onChange={(e) => setTakeProfit(e.target.value)}
                    className="w-full px-2.5 py-1.5 rounded border border-neutral-300 dark:border-neutral-700 bg-transparent font-mono"
                  />
                </div>
              </div>

              <button
                type="submit"
                disabled={submitting}
                className="w-full py-2 rounded font-semibold bg-orange-500 text-black hover:bg-orange-400 transition-colors disabled:opacity-50"
              >
                {submitting ? 'Validating Risk...' : 'Submit Demo Order'}
              </button>

              {orderStatusMsg && (
                <p
                  className={`text-xs font-mono break-words ${
                    orderStatusMsg.type === 'ok' ? 'text-emerald-500' : 'text-rose-500'
                  }`}
                >
                  {orderStatusMsg.text}
                </p>
              )}
            </form>
          </Panel>

          <Panel title="Feature Vector Snapshot">
            {features ? (
              <div className="space-y-1.5 text-xs font-mono">
                <div className="flex justify-between">
                  <span className="text-neutral-500">Regime</span>
                  <span>{features.marketRegime}</span>
                </div>
                <div className="flex justify-between">
                  <span className="text-neutral-500">Trend Strength</span>
                  <span>{features.trendStrength.toFixed(2)}</span>
                </div>
                <div className="flex justify-between">
                  <span className="text-neutral-500">Momentum Score</span>
                  <span>{features.momentumScore.toFixed(2)}</span>
                </div>
                <div className="flex justify-between">
                  <span className="text-neutral-500">Volume Ratio</span>
                  <span>{features.volumeRatio.toFixed(2)}x</span>
                </div>
                <div className="flex justify-between">
                  <span className="text-neutral-500">Dist EMA21 / EMA200</span>
                  <span>
                    {features.distFromEma21Pct.toFixed(2)}% / {features.distFromEma200Pct.toFixed(2)}%
                  </span>
                </div>
                <div className="flex justify-between">
                  <span className="text-neutral-500">Candle Pattern</span>
                  <span>{features.candlePattern}</span>
                </div>
                <div className="flex justify-between">
                  <span className="text-neutral-500">L1 Book Imbalance</span>
                  <span>
                    {features.orderBookImbalance !== null
                      ? features.orderBookImbalance.toFixed(2)
                      : '—'}
                  </span>
                </div>
              </div>
            ) : (
              <p className="text-xs text-neutral-500">Waiting for candle history.</p>
            )}
          </Panel>
        </div>
      </div>
    </div>
  );
}
