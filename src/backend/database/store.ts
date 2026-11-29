import fs from 'fs';
import path from 'path';
import {
  DEFAULT_EXCHANGE_ID,
  DEFAULT_RISK_LIMITS,
  DEFAULT_WATCHLIST_SYMBOLS,
} from '../../shared/constants/trading.ts';
import type {
  AiMarketAnalysis,
  AutonomousActivityEvent,
  AutonomousSessionState,
  BacktestRunResult,
  CandleRevisionRecord,
  ClosedTradeRecord,
  DemoOrderRecord,
  DemoPositionRecord,
  ExecutionQualityRecord,
  ModelRegistryEntry,
  NormalizedCandle,
  NormalizedOrderBookDepth,
  NormalizedOrderBookL1,
  NormalizedTicker,
  NormalizedTrade,
  PortfolioSummary,
  ProductSpec,
  RiskConfig,
  RiskEventRecord,
  StrategyConfig,
  SystemEventRecord,
  TradeResearchAttribution,
  TradingSignal,
} from '../../shared/types/trading.ts';

export interface ExecutionLogRecord {
  id: string;
  clientOrderId: string;
  stage: string;
  detail: string;
  createdAt: string;
}

export interface BackfillStatusRecord {
  key: string;
  symbol: string;
  timeframe: string;
  lastBackfillAt: string;
  candlesInserted: number;
  missingIntervals: number[];
  incomplete: boolean;
  error?: string;
}

export interface PersistedStoreState {
  version: number;
  products: Record<string, ProductSpec>;
  candles: Record<string, NormalizedCandle[]>; // key: `${symbol}:${timeframe}`
  tickers: Record<string, NormalizedTicker>;
  orderBooks: Record<string, NormalizedOrderBookL1>;
  orderBookDepths: Record<string, NormalizedOrderBookDepth>;
  recentTrades: Record<string, NormalizedTrade[]>;
  candleRevisionsLog: CandleRevisionRecord[];
  strategies: StrategyConfig[];
  signals: TradingSignal[];
  aiAnalyses: AiMarketAnalysis[];
  backtestRuns: BacktestRunResult[];
  orders: DemoOrderRecord[];
  positions: DemoPositionRecord[];
  portfolioHistory: Array<{ timestamp: number; equity: number; unrealizedPnl: number; realizedPnl: number }>;
  peakEquityUsd: number | null;
  riskConfig: RiskConfig;
  riskEvents: RiskEventRecord[];
  systemEvents: SystemEventRecord[];
  executionLogs: ExecutionLogRecord[];
  backfillStatus: Record<string, BackfillStatusRecord>;
  duplicateCandleRejections: Record<string, number>;
  candleRevisionCounts: Record<string, number>;
  modelRegistry: Record<string, ModelRegistryEntry>;
  autonomousSession: AutonomousSessionState;
  closedTrades: ClosedTradeRecord[];
  autonomousActivity: AutonomousActivityEvent[];
  executionQualityRecords: ExecutionQualityRecord[];
  researchAttributions: TradeResearchAttribution[];
}

const DEFAULT_STRATEGIES: StrategyConfig[] = [
  {
    id: 'ema_crossover_trend',
    name: 'EMA 9/21/50 Crossover',
    category: 'ma_crossover',
    description: 'Enters in direction of EMA 9/21 crossover when price aligns with EMA 50 and ADX confirms trend strength.',
    timeframe: '15m',
    supportedSymbols: [...DEFAULT_WATCHLIST_SYMBOLS],
    enabled: true,
    maxRiskPct: 1.0,
    stopLossAtrMult: 1.8,
    takeProfitAtrMult: 3.2,
    entryRules: 'EMA9 crosses EMA21 in alignment with EMA50 slope and ADX(14) >= 20.',
    exitRules: 'Reverse EMA crossover or ATR-based stop-loss / take-profit hit.',
    params: { fastPeriod: 9, slowPeriod: 21, trendPeriod: 50, minAdx: 20 },
    updatedAt: new Date().toISOString(),
  },
  {
    id: 'trend_following',
    name: 'EMA 50/200 + ADX Trend Following',
    category: 'trend_following',
    description: 'Institutional macro trend follower using EMA 50/200 regime alignment, pullback bounce toward EMA21, and ADX >= 25.',
    timeframe: '1h',
    supportedSymbols: [...DEFAULT_WATCHLIST_SYMBOLS],
    enabled: true,
    maxRiskPct: 1.0,
    stopLossAtrMult: 2.0,
    takeProfitAtrMult: 4.0,
    entryRules: 'EMA50 > EMA200, ADX(14) >= 25, close reclaims EMA21 after pullback (inverse for short).',
    exitRules: 'Trend break below EMA50 or ATR stop-loss / take-profit.',
    params: { minAdx: 25 },
    updatedAt: new Date().toISOString(),
  },
  {
    id: 'rsi_momentum',
    name: 'RSI + StochRSI Momentum Continuation',
    category: 'momentum',
    description: 'Captures directional momentum impulses when RSI exits neutral zone accompanied by StochRSI %K/%D cross.',
    timeframe: '15m',
    supportedSymbols: [...DEFAULT_WATCHLIST_SYMBOLS],
    enabled: true,
    maxRiskPct: 0.9,
    stopLossAtrMult: 1.6,
    takeProfitAtrMult: 3.0,
    entryRules: 'RSI crosses 55 upward with StochRSI %K > %D (long) or crosses 45 downward with %K < %D (short).',
    exitRules: 'Momentum exhaustion or ATR stop-loss / take-profit.',
    params: { bullRsiLevel: 55, bearRsiLevel: 45 },
    updatedAt: new Date().toISOString(),
  },
  {
    id: 'rsi_mean_reversion',
    name: 'RSI + Bollinger Mean Reversion',
    category: 'rsi',
    description: 'Captures oversold/overbought extremes returning toward VWAP and Bollinger middle band in ranging regimes.',
    timeframe: '15m',
    supportedSymbols: [...DEFAULT_WATCHLIST_SYMBOLS],
    enabled: true,
    maxRiskPct: 0.75,
    stopLossAtrMult: 1.5,
    takeProfitAtrMult: 2.5,
    entryRules: 'RSI(14) <= 32 near lower Bollinger Band (long) or RSI(14) >= 68 near upper Bollinger Band (short).',
    exitRules: 'Mean return to BB middle band or ATR stop-loss.',
    params: { rsiOversold: 32, rsiOverbought: 68 },
    updatedAt: new Date().toISOString(),
  },
  {
    id: 'macd_momentum',
    name: 'MACD Histogram Momentum',
    category: 'macd',
    description: 'Trades MACD histogram expansion supported by above-average volume and positive directional movement.',
    timeframe: '1h',
    supportedSymbols: [...DEFAULT_WATCHLIST_SYMBOLS],
    enabled: true,
    maxRiskPct: 1.0,
    stopLossAtrMult: 2.0,
    takeProfitAtrMult: 3.5,
    entryRules: 'MACD line crosses Signal with expanding histogram and volume >= 1.1x SMA20.',
    exitRules: 'Histogram contraction reversal or ATR stop-loss / take-profit.',
    params: { volumeMultiplier: 1.1 },
    updatedAt: new Date().toISOString(),
  },
  {
    id: 'volatility_breakout',
    name: 'Donchian/Resistance Volatility Breakout',
    category: 'breakout',
    description: 'Detects compressed volatility breakouts above 30-bar resistance or below support confirmed by volume expansion.',
    timeframe: '1h',
    supportedSymbols: [...DEFAULT_WATCHLIST_SYMBOLS],
    enabled: true,
    maxRiskPct: 1.0,
    stopLossAtrMult: 1.7,
    takeProfitAtrMult: 3.4,
    entryRules: 'Close breaks 30-bar high/low with volume >= 1.3x average volume.',
    exitRules: 'Trailing ATR stop or target profit.',
    params: { volumeMultiplier: 1.3 },
    updatedAt: new Date().toISOString(),
  },
  {
    id: 'volume_confirmation',
    name: 'Relative Volume + VWAP Flow',
    category: 'volume',
    description: 'Identifies institutional participation spikes where relative volume >= 1.8x SMA20 confirms a directional close beyond VWAP.',
    timeframe: '15m',
    supportedSymbols: [...DEFAULT_WATCHLIST_SYMBOLS],
    enabled: true,
    maxRiskPct: 0.85,
    stopLossAtrMult: 1.6,
    takeProfitAtrMult: 2.9,
    entryRules: 'Relative Volume >= 1.8x SMA20 with bullish/bearish bar expanding away from session VWAP.',
    exitRules: 'VWAP reclaim failure or ATR stop-loss / take-profit.',
    params: { minRelVol: 1.8 },
    updatedAt: new Date().toISOString(),
  },
  {
    id: 'volatility_atr_regime',
    name: 'ATR Squeeze & Volatility Expansion',
    category: 'volatility',
    description: 'Trades volatility expansion transitions after Bollinger Band compression when ATR% normalizes within controlled risk bounds.',
    timeframe: '1h',
    supportedSymbols: [...DEFAULT_WATCHLIST_SYMBOLS],
    enabled: false,
    maxRiskPct: 0.8,
    stopLossAtrMult: 1.9,
    takeProfitAtrMult: 3.6,
    entryRules: 'Prior bar Bollinger width compressed while current bar closes outside 1.5x ATR move inside safe max ATR% regime.',
    exitRules: 'Return inside mid-band or ATR stop-loss / take-profit.',
    params: { maxAtrPct: 5.5 },
    updatedAt: new Date().toISOString(),
  },
  {
    id: 'multi_indicator_confluence',
    name: 'Multi-Timeframe & Multi-Indicator Confluence',
    category: 'multi_indicator',
    description: 'Requires agreement across higher-timeframe trend bias, EMA200 macro filter, VWAP positioning, RSI zone, and MACD alignment.',
    timeframe: '4h',
    supportedSymbols: [...DEFAULT_WATCHLIST_SYMBOLS],
    enabled: true,
    maxRiskPct: 1.25,
    stopLossAtrMult: 2.0,
    takeProfitAtrMult: 4.0,
    entryRules: 'Higher-timeframe bias aligned + EMA200 & VWAP agreement + RSI momentum zone + MACD crossover/shift.',
    exitRules: 'Multi-factor invalidation or ATR stop-loss / take-profit.',
    params: { minConfluenceScore: 4 },
    updatedAt: new Date().toISOString(),
  },
];

function createInitialAutonomousSession(): AutonomousSessionState {
  return {
    sessionId: null,
    ownerUid: null,
    exchangeId: DEFAULT_EXCHANGE_ID,
    accountId: null,
    state: 'STOPPED',
    config: {
      exchangeId: DEFAULT_EXCHANGE_ID,
      accountId: undefined,
      symbol: 'BTCUSD',
      targetNetProfitInr: 50,
      maxTrades: 50,
      leverage: 1,
      allowAiAdvisory: true,
    },
    tradingMode: 'DEMO',
    statusMessage: 'Idle. Select a cryptocurrency, INR target per trade, and press Start.',
    waitingReason: 'Autonomous engine is stopped.',
    startedAt: null,
    updatedAt: new Date().toISOString(),
    stoppedAt: null,
    startBalanceUsd: null,
    startEquityUsd: null,
    peakEquityUsd: null,
    completedTradesCount: 0,
    winningTradesCount: 0,
    targetMetTradesCount: 0,
    losingTradesCount: 0,
    rejectedAttemptsCount: 0,
    consecutiveLosses: 0,
    realizedGrossPnlUsd: 0,
    realizedNetPnlUsd: 0,
    realizedNetPnlInr: 0,
    totalFeesPaidUsd: 0,
    maxDrawdownPct: 0,
    isPauseSupervisingPosition: false,
    emergencyFlattenIncomplete: false,
    remainingOpenPositionsCount: 0,
    activeTrade: null,
    lastSuccessfulTrade: null,
    lastRejectedAttempt: null,
    lastAnalysis: null,
    lastPrediction: null,
    lastTargetPlan: null,
  };
}

function createInitialState(): PersistedStoreState {
  return {
    version: 3,
    products: {},
    candles: {},
    tickers: {},
    orderBooks: {},
    orderBookDepths: {},
    recentTrades: {},
    candleRevisionsLog: [],
    strategies: structuredClone(DEFAULT_STRATEGIES),
    signals: [],
    aiAnalyses: [],
    backtestRuns: [],
    orders: [],
    positions: [],
    portfolioHistory: [],
    peakEquityUsd: null,
    riskConfig: { ...DEFAULT_RISK_LIMITS },
    riskEvents: [],
    systemEvents: [],
    executionLogs: [],
    backfillStatus: {},
    duplicateCandleRejections: {},
    candleRevisionCounts: {},
    modelRegistry: {},
    autonomousSession: createInitialAutonomousSession(),
    closedTrades: [],
    autonomousActivity: [],
    executionQualityRecords: [],
    researchAttributions: [],
  };
}

export class DurableTradingStore {
  private state: PersistedStoreState;
  private readonly filePath: string;
  private persistenceFailures = 0;
  private lastPersistedAt: string | null = null;
  private saveTimer: NodeJS.Timeout | null = null;
  private readonly persistToDisk: boolean;

  constructor(filePath?: string, persistToDisk = true) {
    this.persistToDisk = persistToDisk;
    this.filePath = filePath || path.resolve(process.cwd(), 'data', 'apex_store.json');
    this.state = createInitialState();
    if (this.persistToDisk) {
      this.loadFromDisk();
    }
  }

  private mergeStrategiesWithDefaults(persisted?: StrategyConfig[]): StrategyConfig[] {
    if (!Array.isArray(persisted) || persisted.length === 0) {
      return structuredClone(DEFAULT_STRATEGIES);
    }
    const byId = new Map<string, StrategyConfig>();
    for (const def of DEFAULT_STRATEGIES) {
      byId.set(def.id, structuredClone(def));
    }
    for (const item of persisted) {
      const base = byId.get(item.id);
      if (base) {
        byId.set(item.id, {
          ...base,
          ...item,
          supportedSymbols: Array.from(new Set([...base.supportedSymbols, ...(item.supportedSymbols || [])])),
        });
      } else {
        byId.set(item.id, item);
      }
    }
    return Array.from(byId.values());
  }

  private loadFromDisk(): void {
    try {
      const dir = path.dirname(this.filePath);
      if (!fs.existsSync(dir)) {
        fs.mkdirSync(dir, { recursive: true });
      }
      if (!fs.existsSync(this.filePath)) {
        this.saveSync();
        return;
      }
      const raw = fs.readFileSync(this.filePath, 'utf-8');
      if (!raw.trim()) return;
      const parsed = JSON.parse(raw) as Partial<PersistedStoreState>;
      const base = createInitialState();
      this.state = {
        ...base,
        ...parsed,
        orderBookDepths: parsed.orderBookDepths || {},
        recentTrades: parsed.recentTrades || {},
        candleRevisionsLog: Array.isArray(parsed.candleRevisionsLog) ? parsed.candleRevisionsLog : [],
        peakEquityUsd: typeof parsed.peakEquityUsd === 'number' ? parsed.peakEquityUsd : null,
        riskConfig: {
          ...base.riskConfig,
          ...(parsed.riskConfig || {}),
        },
        strategies: this.mergeStrategiesWithDefaults(parsed.strategies),
        modelRegistry: parsed.modelRegistry || {},
        autonomousSession: {
          ...createInitialAutonomousSession(),
          ...(parsed.autonomousSession || {}),
          config: {
            ...createInitialAutonomousSession().config,
            ...(parsed.autonomousSession?.config || {}),
          },
        },
        closedTrades: Array.isArray(parsed.closedTrades) ? parsed.closedTrades : [],
        autonomousActivity: Array.isArray(parsed.autonomousActivity) ? parsed.autonomousActivity : [],
        executionQualityRecords: Array.isArray(parsed.executionQualityRecords)
          ? parsed.executionQualityRecords
          : [],
        researchAttributions: Array.isArray(parsed.researchAttributions)
          ? parsed.researchAttributions
          : [],
      };
    } catch (err) {
      this.persistenceFailures += 1;
      console.error('[APEX_AI Store] Failed to load persisted state, initializing clean store:', err);
      this.state = createInitialState();
    }
  }

  public scheduleSave(): void {
    if (!this.persistToDisk) return;
    if (this.saveTimer) return;
    this.saveTimer = setTimeout(() => {
      this.saveTimer = null;
      this.saveSync();
    }, 500);
    if (typeof this.saveTimer.unref === 'function') {
      this.saveTimer.unref();
    }
  }

  public saveSync(): boolean {
    if (!this.persistToDisk) return true;
    try {
      const dir = path.dirname(this.filePath);
      if (!fs.existsSync(dir)) {
        fs.mkdirSync(dir, { recursive: true });
      }
      const tmpPath = `${this.filePath}.tmp`;
      fs.writeFileSync(tmpPath, JSON.stringify(this.state), 'utf-8');
      fs.renameSync(tmpPath, this.filePath);
      this.lastPersistedAt = new Date().toISOString();
      return true;
    } catch (err) {
      this.persistenceFailures += 1;
      console.error('[APEX_AI Store] Persistence failure:', err);
      return false;
    }
  }

  public getState(): PersistedStoreState {
    return this.state;
  }

  public getPersistenceFailures(): number {
    return this.persistenceFailures;
  }

  public getLastPersistedAt(): string | null {
    return this.lastPersistedAt;
  }

  public getCandleSeriesKey(symbol: string, timeframe: string): string {
    return `${symbol.toUpperCase()}:${timeframe}`;
  }

  public upsertCandles(
    symbol: string,
    timeframe: string,
    incoming: NormalizedCandle[],
    options: { allowOverwriteNewerLive?: boolean } = {}
  ): { inserted: number; revised: number; duplicatesRejected: number } {
    const key = this.getCandleSeriesKey(symbol, timeframe);
    const existing = this.state.candles[key] || [];
    const byTimestamp = new Map<number, NormalizedCandle>();
    for (const c of existing) {
      byTimestamp.set(c.timestamp, c);
    }

    let inserted = 0;
    let revised = 0;
    let duplicatesRejected = 0;

    for (const candle of incoming) {
      const prev = byTimestamp.get(candle.timestamp);
      if (!prev) {
        byTimestamp.set(candle.timestamp, candle);
        inserted += 1;
      } else if (prev.source === 'ws_live' && candle.source === 'rest_backfill' && !options.allowOverwriteNewerLive) {
        // Protect newer live candles from being overwritten by historical REST backfill
        duplicatesRejected += 1;
      } else if (
        prev.open !== candle.open ||
        prev.high !== candle.high ||
        prev.low !== candle.low ||
        prev.close !== candle.close ||
        prev.volume !== candle.volume
      ) {
        byTimestamp.set(candle.timestamp, {
          ...candle,
          revised: true,
        });
        revised += 1;
        this.state.candleRevisionsLog.unshift({
          id: `rev_${candle.symbol}_${candle.timeframe}_${candle.timestamp}_${Date.now()}`,
          symbol: candle.symbol,
          timeframe: candle.timeframe,
          timestamp: candle.timestamp,
          prevClose: prev.close,
          newClose: candle.close,
          prevVolume: prev.volume,
          newVolume: candle.volume,
          source: candle.source,
          revisedAt: new Date().toISOString(),
        });
        this.state.candleRevisionsLog = this.state.candleRevisionsLog.slice(0, 300);
      } else {
        duplicatesRejected += 1;
      }
    }

    const sorted = Array.from(byTimestamp.values())
      .sort((a, b) => a.timestamp - b.timestamp)
      .slice(-2500); // Bounded retention per (symbol, timeframe)

    this.state.candles[key] = sorted;
    this.state.duplicateCandleRejections[key] =
      (this.state.duplicateCandleRejections[key] || 0) + duplicatesRejected;
    this.state.candleRevisionCounts[key] =
      (this.state.candleRevisionCounts[key] || 0) + revised;

    if (inserted > 0 || revised > 0) {
      this.scheduleSave();
    }

    return { inserted, revised, duplicatesRejected };
  }

  public getCandles(symbol: string, timeframe: string, limit = 500): NormalizedCandle[] {
    const key = this.getCandleSeriesKey(symbol, timeframe);
    const list = this.state.candles[key] || [];
    if (limit <= 0 || list.length <= limit) return [...list];
    return list.slice(-limit);
  }

  public upsertTicker(ticker: NormalizedTicker): void {
    this.state.tickers[ticker.symbol.toUpperCase()] = ticker;
    this.scheduleSave();
  }

  public upsertOrderBook(book: NormalizedOrderBookL1): void {
    this.state.orderBooks[book.symbol.toUpperCase()] = book;
    this.scheduleSave();
  }

  public upsertOrderBookDepth(depth: NormalizedOrderBookDepth): void {
    this.state.orderBookDepths[depth.symbol.toUpperCase()] = depth;
    this.scheduleSave();
  }

  public upsertTrades(symbol: string, trades: NormalizedTrade[]): void {
    const upper = symbol.toUpperCase();
    const existing = this.state.recentTrades[upper] || [];
    const byId = new Map<string, NormalizedTrade>();
    for (const t of existing) byId.set(t.id, t);
    for (const t of trades) byId.set(t.id, t);
    this.state.recentTrades[upper] = Array.from(byId.values())
      .sort((a, b) => b.timestamp - a.timestamp)
      .slice(0, 100);
    this.scheduleSave();
  }

  public upsertProducts(products: ProductSpec[]): void {
    for (const p of products) {
      this.state.products[p.symbol.toUpperCase()] = p;
    }
    this.scheduleSave();
  }

  public addSignal(signal: TradingSignal): void {
    const exists = this.state.signals.some((s) => s.id === signal.id);
    if (exists) return;
    this.state.signals.unshift(signal);
    this.state.signals = this.state.signals.slice(0, 500);
    this.scheduleSave();
  }

  public addAiAnalysis(analysis: AiMarketAnalysis): void {
    this.state.aiAnalyses.unshift(analysis);
    this.state.aiAnalyses = this.state.aiAnalyses.slice(0, 200);
    this.scheduleSave();
  }

  public addBacktestRun(run: BacktestRunResult): void {
    this.state.backtestRuns.unshift(run);
    this.state.backtestRuns = this.state.backtestRuns.slice(0, 50);
    this.scheduleSave();
  }

  public upsertOrder(order: DemoOrderRecord): void {
    const idx = this.state.orders.findIndex(
      (o) => o.clientOrderId === order.clientOrderId || o.id === order.id
    );
    if (idx >= 0) {
      this.state.orders[idx] = order;
    } else {
      this.state.orders.unshift(order);
    }
    this.state.orders = this.state.orders.slice(0, 1000);
    this.scheduleSave();
  }

  public findOrderByClientId(clientOrderId: string): DemoOrderRecord | undefined {
    return this.state.orders.find((o) => o.clientOrderId === clientOrderId);
  }

  public setPositions(positions: DemoPositionRecord[]): void {
    this.state.positions = positions;
    this.scheduleSave();
  }

  public addRiskEvent(event: RiskEventRecord): void {
    this.state.riskEvents.unshift(event);
    this.state.riskEvents = this.state.riskEvents.slice(0, 1000);
    this.scheduleSave();
  }

  public addSystemEvent(event: SystemEventRecord): void {
    this.state.systemEvents.unshift(event);
    this.state.systemEvents = this.state.systemEvents.slice(0, 1000);
    this.scheduleSave();
  }

  public addExecutionLog(log: ExecutionLogRecord): void {
    this.state.executionLogs.unshift(log);
    this.state.executionLogs = this.state.executionLogs.slice(0, 1000);
    this.scheduleSave();
  }

  public recordPortfolioSnapshot(summary: PortfolioSummary): void {
    if (summary.totalEquity === null) return;
    if (this.state.peakEquityUsd === null || summary.totalEquity > this.state.peakEquityUsd) {
      this.state.peakEquityUsd = summary.totalEquity;
    }
    this.state.portfolioHistory.push({
      timestamp: Date.now(),
      equity: summary.totalEquity,
      unrealizedPnl: summary.unrealizedPnl ?? 0,
      realizedPnl: summary.realizedPnl ?? 0,
    });
    if (this.state.portfolioHistory.length > 500) {
      this.state.portfolioHistory = this.state.portfolioHistory.slice(-500);
    }
    this.scheduleSave();
  }

  public upsertModelRegistryEntry(entry: ModelRegistryEntry): void {
    this.state.modelRegistry[entry.id] = entry;
    this.scheduleSave();
  }

  public getModelRegistryEntry(id: string): ModelRegistryEntry | null {
    return this.state.modelRegistry[id] || null;
  }

  public getModelRegistryList(): ModelRegistryEntry[] {
    return Object.values(this.state.modelRegistry);
  }

  public getAutonomousSession(): AutonomousSessionState {
    return this.state.autonomousSession;
  }

  public setAutonomousSession(session: AutonomousSessionState, syncImmediate = false): void {
    this.state.autonomousSession = session;
    if (syncImmediate) this.saveSync();
    else this.scheduleSave();
  }

  public addClosedTrade(trade: ClosedTradeRecord): void {
    if (this.state.closedTrades.some((t) => t.id === trade.id)) return;
    this.state.closedTrades.unshift(trade);
    this.state.closedTrades = this.state.closedTrades.slice(0, 1000);
    this.saveSync();
  }

  public addAutonomousActivity(event: AutonomousActivityEvent): void {
    this.state.autonomousActivity.unshift(event);
    this.state.autonomousActivity = this.state.autonomousActivity.slice(0, 500);
    this.scheduleSave();
  }

  public addExecutionQualityRecord(record: ExecutionQualityRecord): void {
    this.state.executionQualityRecords.unshift(record);
    this.state.executionQualityRecords = this.state.executionQualityRecords.slice(0, 500);
    this.scheduleSave();
  }

  public addResearchAttribution(attribution: TradeResearchAttribution): void {
    if (this.state.researchAttributions.some((r) => r.tradeId === attribution.tradeId)) return;
    this.state.researchAttributions.unshift(attribution);
    this.state.researchAttributions = this.state.researchAttributions.slice(0, 500);
    this.scheduleSave();
  }
}

export const defaultStore = new DurableTradingStore();
