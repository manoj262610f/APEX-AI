import type { Timeframe } from '../constants/trading.ts';

export type TradingMode = 'DEMO';

export interface ProductSpec {
  id: number;
  symbol: string;
  description: string;
  contractType: string;
  settlingAsset: string;
  quotingAsset: string;
  underlyingAsset: string;
  tickSize: number;
  contractValue: number;
  initialMargin: number;
  maintenanceMargin: number;
  makerFeeRate: number;
  takerFeeRate: number;
  state: string;
}

export interface NormalizedCandle {
  id: string;
  symbol: string;
  timeframe: Timeframe;
  timestamp: number; // Unix seconds (bar open time)
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number;
  source: 'rest_backfill' | 'ws_live';
  revised?: boolean;
  updatedAt: string;
}

export interface NormalizedTicker {
  symbol: string;
  productId?: number;
  lastPrice: number;
  markPrice: number;
  spotPrice?: number;
  high24h?: number;
  low24h?: number;
  volume24h: number;
  turnover24h?: number;
  openInterest?: number;
  fundingRate?: number;
  change24hPct?: number;
  timestamp: number; // Unix ms
  receivedAt: number; // Local ms
}

export interface OrderBookLevel {
  price: number;
  size: number;
}

export interface NormalizedOrderBookL1 {
  symbol: string;
  bestBid: number;
  bestBidSize: number;
  bestAsk: number;
  bestAskSize: number;
  spread: number;
  spreadPct: number;
  timestamp: number;
  receivedAt: number;
}

export interface NormalizedOrderBookDepth {
  symbol: string;
  bids: OrderBookLevel[];
  asks: OrderBookLevel[];
  bestBid: number;
  bestAsk: number;
  spreadPct: number;
  bidLiquidityUsd: number;
  askLiquidityUsd: number;
  timestamp: number;
  receivedAt: number;
}

export interface NormalizedTrade {
  id: string;
  symbol: string;
  price: number;
  size: number;
  side: 'buy' | 'sell' | 'unknown';
  timestamp: number; // Unix ms
  receivedAt: number;
}

export interface CandleRevisionRecord {
  id: string;
  symbol: string;
  timeframe: Timeframe;
  timestamp: number;
  prevClose: number;
  newClose: number;
  prevVolume: number;
  newVolume: number;
  source: 'rest_backfill' | 'ws_live';
  revisedAt: string;
}

export interface DataQualityReport {
  symbol: string;
  timeframe: Timeframe;
  candleCount: number;
  missingIntervals: number[];
  duplicateRejections: number;
  revisionCount: number;
  lastCandleTimestamp: number | null;
  lastUpdatedAt: number | null;
  isStale: boolean;
  incompleteBackfill: boolean;
  backfillError?: string;
}

export interface IndicatorSnapshot {
  timestamp: number;
  close: number;
  ema9: number | null;
  ema21: number | null;
  ema50: number | null;
  ema100: number | null;
  ema200: number | null;
  sma20: number | null;
  rsi14: number | null;
  macd: number | null;
  macdSignal: number | null;
  macdHistogram: number | null;
  bbUpper: number | null;
  bbMiddle: number | null;
  bbLower: number | null;
  atr14: number | null;
  adx14: number | null;
  stochRsiK: number | null;
  stochRsiD: number | null;
  vwap: number | null;
  volumeSma20: number | null;
  relativeVolume20: number | null;
  avgVolume: number | null;
  supportLevel: number | null;
  resistanceLevel: number | null;
  volatilityPct: number | null;
}

export type MarketRegime = 'trending_up' | 'trending_down' | 'ranging' | 'volatile_breakout' | 'low_liquidity';

export interface FeatureVector {
  symbol: string;
  timeframe: Timeframe;
  timestamp: number;
  price: number;
  trendStrength: number;
  momentumScore: number;
  volatilityAtrPct: number;
  realizedVolatilityPct: number;
  volumeRatio: number;
  return1BarPct: number;
  return5BarPct: number;
  return20BarPct: number;
  candlePattern: 'bullish_engulfing' | 'bearish_engulfing' | 'doji' | 'hammer' | 'shooting_star' | 'neutral';
  distFromEma21Pct: number;
  distFromEma50Pct: number;
  distFromEma200Pct: number;
  rsiState: 'oversold' | 'neutral' | 'overbought';
  macdState: 'bullish_cross' | 'bearish_cross' | 'bullish_momentum' | 'bearish_momentum' | 'neutral';
  marketRegime: MarketRegime;
  orderBookImbalance: number | null;
}

export interface AiMarketAnalysis {
  id: string;
  symbol: string;
  timeframe: Timeframe;
  timestamp: number; // Unix ms
  market_regime: string;
  direction: 'bullish' | 'bearish' | 'neutral';
  confidence: number;
  confidenceIsModelReported: true;
  confidenceNote: string;
  reasoning: string[];
  risk_factors: string[];
  potential_entry_conditions: string[];
  invalidation_conditions: string[];
  multi_timeframe_alignment: string;
  recommendation: 'long_bias' | 'short_bias' | 'wait' | 'reduce_risk';
  model: string;
  createdAt: string;
  advisoryOnly: true;
}

export type SignalDirection = 'BUY' | 'SELL' | 'HOLD';

export interface StrategyConfig {
  id: string;
  name: string;
  category:
    | 'trend_following'
    | 'ma_crossover'
    | 'momentum'
    | 'rsi'
    | 'macd'
    | 'breakout'
    | 'volume'
    | 'volatility'
    | 'multi_indicator';
  description: string;
  timeframe: Timeframe;
  supportedSymbols: string[];
  enabled: boolean;
  maxRiskPct: number;
  stopLossAtrMult: number;
  takeProfitAtrMult: number;
  entryRules: string;
  exitRules: string;
  params: Record<string, number>;
  updatedAt: string;
}

export interface TradingSignal {
  id: string;
  symbol: string;
  timeframe: Timeframe;
  timestamp: number;
  direction: SignalDirection;
  signalStrength: number; // 0-100 deterministic score
  entryPrice: number;
  stopLoss: number;
  takeProfit: number;
  riskRewardRatio: number;
  strategyId: string;
  strategyName: string;
  evidence: string[];
  requiredConfirmations: string[];
  isConfirmedClose: boolean;
  aiAnalysisId?: string;
  createdAt: string;
}

export interface BacktestTradeRecord {
  id: string;
  runId: string;
  symbol: string;
  side: 'long' | 'short';
  entryTime: number;
  exitTime: number;
  entryPrice: number;
  exitPrice: number;
  quantity: number;
  grossPnl: number;
  feesPaid: number;
  slippagePaid: number;
  fundingPaid: number;
  netPnl: number;
  exitReason: 'stop_loss' | 'take_profit' | 'signal_exit' | 'end_of_window';
  holdingSeconds: number;
}

export interface BacktestMetrics {
  netProfit: number;
  grossProfit: number;
  grossLoss: number;
  winRate: number;
  profitFactor: number;
  maxDrawdown: number;
  maxDrawdownPct: number;
  averageWin: number;
  averageLoss: number;
  sharpeRatio: number;
  sortinoRatio: number;
  tradeCount: number;
  averageHoldingSeconds: number;
  expectancy: number;
  insufficientDataWarning: boolean;
}

export interface BacktestRunResult {
  id: string;
  strategyId: string;
  strategyName: string;
  symbol: string;
  timeframe: Timeframe;
  initialCapital: number;
  feeRateBps: number;
  slippageBps: number;
  fundingRatePer8hBps: number;
  trainRatio: number;
  validationRatio: number;
  inSampleMetrics: BacktestMetrics;
  validationMetrics: BacktestMetrics;
  outOfSampleMetrics: BacktestMetrics;
  walkForwardWindows: Array<{
    windowIndex: number;
    startTime: number;
    endTime: number;
    netProfit: number;
    winRate: number;
    tradeCount: number;
  }>;
  equityCurve: Array<{ timestamp: number; equity: number; drawdownPct: number; segment: 'train' | 'validation' | 'oos' }>;
  trades: BacktestTradeRecord[];
  createdAt: string;
}

export interface RiskConfig {
  maxDailyLossPct: number;
  maxDrawdownPct: number;
  maxPositionSizeUsd: number;
  maxAccountExposurePct: number;
  maxLeverage: number;
  maxOpenPositions: number;
  perTradeRiskPct: number;
  minRiskRewardRatio: number;
  maxSpreadPct: number;
  minLiquidityUsd: number;
  maxVolatilityAtrPct: number;
  maxConsecutiveLosses: number;
  maxDataStalenessMs: number;
  killSwitchActive: boolean;
}

export interface RiskCheckStep {
  step: string;
  passed: boolean;
  detail: string;
}

export interface RiskEvaluationResult {
  approved: boolean;
  decision: 'APPROVED' | 'REJECTED' | 'KILL_SWITCH';
  reason: string;
  calculatedQuantity: number;
  calculatedRiskUsd: number;
  steps: RiskCheckStep[];
  timestamp: string;
}

export interface RiskEventRecord {
  id: string;
  decision: 'APPROVED' | 'REJECTED' | 'KILL_SWITCH';
  symbol: string;
  side: 'buy' | 'sell';
  requestedSize: number;
  reason: string;
  steps: RiskCheckStep[];
  createdAt: string;
}

export type OrderStatus = 'pending' | 'open' | 'partially_filled' | 'filled' | 'cancelled' | 'rejected';

export interface DemoOrderRecord {
  id: string;
  exchangeOrderId?: string;
  clientOrderId: string;
  productId?: number;
  symbol: string;
  side: 'buy' | 'sell';
  orderType: 'market_order' | 'limit_order';
  size: number;
  filledSize: number;
  limitPrice?: number;
  avgFillPrice?: number;
  stopLoss?: number;
  takeProfit?: number;
  status: OrderStatus;
  tradingMode: 'DEMO';
  strategyId?: string;
  errorMessage?: string;
  createdAt: string;
  updatedAt: string;
}

export interface DemoPositionRecord {
  id: string;
  productId?: number;
  symbol: string;
  side: 'long' | 'short';
  size: number;
  entryPrice: number;
  markPrice: number;
  unrealizedPnl: number;
  realizedPnl: number;
  leverage: number;
  marginUsed: number;
  liquidationPrice?: number;
  source: 'exchange_testnet' | 'unavailable';
  updatedAt: string;
}

export interface PortfolioSummary {
  tradingMode: 'DEMO';
  credentialsConfigured: boolean;
  source: 'exchange_testnet' | 'read_only_unconfigured';
  totalEquity: number | null;
  availableBalance: number | null;
  usedMargin: number | null;
  unrealizedPnl: number | null;
  realizedPnl: number | null;
  dailyPnl: number | null;
  winRate: number | null;
  totalTrades: number;
  openPositionsCount: number;
  totalExposureUsd: number;
  effectiveLeverage: number;
  assetAllocations: Array<{ asset: string; balance: number; available: number; usdValue: number | null }>;
  reconciliationDiscrepancies: string[];
  lastReconciledAt: string | null;
}

export interface SystemEventRecord {
  id: string;
  level: 'INFO' | 'WARN' | 'ERROR' | 'CRITICAL';
  component: string;
  message: string;
  metadata?: Record<string, unknown>;
  createdAt: string;
}

export type PublicMarketDataConnectionStatus =
  | 'PUBLIC_MARKET_DATA_CONNECTED'
  | 'PUBLIC_MARKET_DATA_DEGRADED'
  | 'PUBLIC_MARKET_DATA_DISCONNECTED';

export type PrivateAccountApiConnectionStatus =
  | 'PRIVATE_ACCOUNT_API_CONNECTED'
  | 'PRIVATE_ACCOUNT_API_DISCONNECTED'
  | 'PRIVATE_ACCOUNT_API_UNCONFIGURED';

export interface SystemMonitoringStatus {
  tradingMode: 'DEMO';
  uptimeSeconds: number;
  restApiStatus: 'healthy' | 'degraded' | 'unreachable';
  wsStatus: 'connected' | 'reconnecting' | 'disconnected';
  lastMarketDataUpdate: string | null;
  databaseHealth: 'healthy' | 'degraded';
  geminiStatus: 'configured' | 'missing_key' | 'error';
  workerStatus: 'running' | 'stopped';
  lastSuccessfulBackfill: string | null;
  pendingRecoveryJobs: number;
  persistenceFailures: number;
  reconnectionCount: number;
  orderExecutionErrors: number;
  credentialsConfigured: boolean;
  readOnlyMode: boolean;
  publicMarketDataStatus: PublicMarketDataConnectionStatus;
  privateAccountApiStatus: PrivateAccountApiConnectionStatus;
  privateAccountError: string | null;
  privateAccountErrorCode: string | null;
  outboundIp: string | null;
  privateAuthNextRetryAt: string | null;
}

export interface DeltaAccountIdentity {
  userId: string;
  accountName: string;
  emailMasked?: string;
  isSubaccount: boolean;
  marginMode?: string;
  kycStatus?: string;
  country?: string;
  environment: 'DELTA_INDIA_TESTNET';
  validatedTestnet: boolean;
  verifiedAt: string;
}

export type DeltaConnectionState =
  | 'connected_read_only'
  | 'missing_credentials'
  | 'auth_failed'
  | 'environment_error'
  | 'api_error';

export interface DeltaConnectionStatus {
  connected: boolean;
  publicMarketDataConnected: boolean;
  privateAccountApiConnected: boolean;
  publicMarketDataStatus: PublicMarketDataConnectionStatus;
  privateAccountApiStatus: PrivateAccountApiConnectionStatus;
  status: DeltaConnectionState;
  tradingMode: 'DEMO';
  readOnlyMode: boolean;
  orderExecutionEnabled: boolean;
  environment: 'DELTA_INDIA_TESTNET';
  restBaseUrl: string;
  wsUrl: string;
  credentialsConfigured: boolean;
  environmentValid: boolean;
  accountVerified: boolean;
  outboundIp: string | null;
  message: string;
  errorCategory?: string;
  errorCode?: string;
  nextRetryAt?: string | null;
  cooldownActive?: boolean;
  account: DeltaAccountIdentity | null;
  checkedAt: string;
}

export interface FxRateQuote {
  base: 'USD';
  quote: 'INR';
  rate: number;
  source: string;
  verified: boolean;
  fetchedAt: string;
  staleAgeMs: number;
  isStale: boolean;
  warning?: string;
}

export interface ProfitTargetPlan {
  symbol: string;
  side: 'buy' | 'sell';
  feasible: boolean;
  reason: string;
  targetNetProfitInr: number;
  targetNetProfitUsd: number;
  fxRateUsdToInr: number;
  fxSource: string;
  fxVerified: boolean;
  contractType: string;
  contractValue: number;
  tickSize: number;
  entryPrice: number;
  takeProfitPrice: number;
  stopLossPrice: number;
  requiredPriceMoveUsd: number;
  requiredPriceMovePct: number;
  quantity: number;
  quantityUnitLabel: string;
  cappedBy: 'target_requirement' | 'risk_budget' | 'exposure_limit' | 'exchange_liquidity' | 'infeasible';
  notionalUsd: number;
  requiredMarginUsd: number;
  leverage: number;
  estimatedGrossProfitUsd: number;
  estimatedFeesUsd: number;
  estimatedSlippageUsd: number;
  estimatedFundingUsd: number;
  estimatedSpreadCostUsd: number;
  estimatedNetProfitUsd: number;
  estimatedNetProfitInr: number;
  maxLossAtStopUsd: number;
  maxLossAtStopInr: number;
  riskRewardRatio: number;
  warnings: string[];
  calculatedAt: string;
}

export type DetailedMarketRegime =
  | 'trending_up'
  | 'trending_down'
  | 'sideways'
  | 'breakout'
  | 'failed_breakout'
  | 'high_volatility'
  | 'low_liquidity'
  | 'abnormal_spread';

export interface MarketAnalysisReport {
  symbol: string;
  timestamp: string;
  decision: 'BUY' | 'SELL' | 'WAIT' | 'NO_TRADE';
  regime: DetailedMarketRegime;
  regimeConfidence: number;
  waitingReason: string;
  selectedStrategyId: string | null;
  selectedStrategyName: string | null;
  entryPrice: number | null;
  stopLoss: number | null;
  takeProfit: number | null;
  signalStrength: number;
  timeframeAlignment: Array<{
    timeframe: Timeframe;
    trend: 'bullish' | 'bearish' | 'neutral';
    rsi14: number | null;
    adx14: number | null;
    atrPct: number | null;
    vwapRelation: 'above' | 'below' | 'near' | 'unknown';
  }>;
  spreadPct: number | null;
  liquidityUsd: number | null;
  dataFresh: boolean;
  evidence: string[];
}

export interface CalibrationBin {
  binLabel: string;
  predictedMean: number;
  empiricalWinRate: number;
  count: number;
}

export interface CalibratedPredictionResult {
  symbol: string;
  timeframe: Timeframe;
  modelId: string;
  modelVersion: string;
  side: 'buy' | 'sell';
  rawScore: number;
  calibratedProbability: number;
  tpBeforeSlProbability: number;
  expectedMovePct: number;
  expectedHoldingMinutes: number;
  estimatedNetRiskReward: number;
  brierScore: number;
  trainingSampleCount: number;
  leakageCheckPassed: boolean;
  insufficientData: boolean;
  note: string;
  evaluatedAt: string;
}

export interface ModelRegistryEntry {
  id: string;
  symbol: string;
  timeframe: Timeframe;
  algorithm: 'walk_forward_logistic_calibrated';
  version: string;
  trainedAt: string;
  sampleCount: number;
  walkForwardFolds: number;
  outOfSampleAccuracy: number;
  brierScore: number;
  logLoss: number;
  leakageCheckPassed: boolean;
  calibrationBins: CalibrationBin[];
  featureNames: string[];
  weights: number[];
  bias: number;
  driftWarning: boolean;
}

export type AutonomousState =
  | 'STOPPED'
  | 'INITIALIZING'
  | 'CONNECTING'
  | 'READY'
  | 'ANALYSING'
  | 'OPPORTUNITY_FOUND'
  | 'RISK_VALIDATION'
  | 'ORDER_PENDING'
  | 'POSITION_OPEN'
  | 'EXIT_PENDING'
  | 'RECONCILING'
  | 'PAUSED'
  | 'ERROR'
  | 'EMERGENCY_STOP';

export interface ClosedTradeRecord {
  id: string;
  sessionId: string;
  symbol: string;
  side: 'long' | 'short';
  quantity: number;
  entryOrderId: string;
  exitOrderId?: string;
  entryPrice: number;
  exitPrice: number;
  predictedProfitInr: number | null;
  expectedProfitInr: number;
  realizedGrossPnlUsd: number;
  feesPaidUsd: number;
  slippagePaidUsd: number;
  fundingPaidUsd: number;
  realizedNetPnlUsd: number;
  realizedNetPnlInr: number;
  fxRateUsdToInr: number;
  exitReason: 'take_profit' | 'stop_loss' | 'signal_exit' | 'manual_stop' | 'emergency_stop' | 'reconciled_close';
  strategyId?: string;
  openedAt: string;
  closedAt: string;
  durationSeconds: number;
  verifiedByExchange: boolean;
}

export interface AutonomousActivityEvent {
  id: string;
  sessionId: string;
  state: AutonomousState;
  level: 'INFO' | 'WARN' | 'ERROR' | 'SUCCESS';
  title: string;
  detail: string;
  symbol?: string;
  timestamp: string;
}

export interface ActiveAutonomousTradeTracker {
  tradeId: string;
  symbol: string;
  side: 'long' | 'short';
  quantity: number;
  entryOrderId: string;
  entryClientOrderId: string;
  entryPrice: number;
  stopLossPrice: number;
  takeProfitPrice: number;
  slOrderId?: string;
  tpOrderId?: string;
  expectedNetProfitUsd: number;
  expectedNetProfitInr: number;
  predictedProfitInr: number | null;
  fxRateUsdToInr: number;
  entryFeesUsd: number;
  strategyId?: string;
  openedAt: string;
  verifiedOpen: boolean;
}

export interface AutonomousSessionConfig {
  symbol: string;
  targetNetProfitInr: number;
  maxTrades: number;
  leverage: number;
  allowAiAdvisory: boolean;
}

export interface AutonomousSessionState {
  sessionId: string | null;
  state: AutonomousState;
  config: AutonomousSessionConfig;
  tradingMode: 'DEMO';
  statusMessage: string;
  waitingReason: string;
  startedAt: string | null;
  updatedAt: string;
  stoppedAt: string | null;
  startBalanceUsd: number | null;
  startEquityUsd: number | null;
  peakEquityUsd: number | null;
  completedTradesCount: number;
  winningTradesCount: number;
  losingTradesCount: number;
  rejectedAttemptsCount: number;
  consecutiveLosses: number;
  realizedGrossPnlUsd: number;
  realizedNetPnlUsd: number;
  realizedNetPnlInr: number;
  totalFeesPaidUsd: number;
  maxDrawdownPct: number;
  activeTrade: ActiveAutonomousTradeTracker | null;
  lastSuccessfulTrade: ClosedTradeRecord | null;
  lastRejectedAttempt: { reason: string; timestamp: string } | null;
  lastAnalysis: MarketAnalysisReport | null;
  lastPrediction: CalibratedPredictionResult | null;
  lastTargetPlan: ProfitTargetPlan | null;
}

