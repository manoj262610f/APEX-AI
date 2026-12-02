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
  ichimokuTenkan?: number | null;
  ichimokuKijun?: number | null;
  ichimokuSenkouA?: number | null;
  ichimokuSenkouB?: number | null;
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
  momentumAcceleration?: number;
  volatilityExpansionRatio?: number;
  rangeCompressionRatio?: number;
  bollingerWidthPct?: number;
  swingStructureBias?: number; // -1 bearish LH/LL, 0 neutral, +1 bullish HH/HL
  orderBookTop3Concentration?: number | null;
  tradeAggressionImbalance?: number | null;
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
  regime?: string;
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
  calmarRatio?: number;
  targetAchievementRatePct?: number;
  stopLossFrequencyPct?: number;
  winRateCi95Pct?: [number, number];
  regimeBreakdown?: Array<{
    regime: string;
    trades: number;
    wins: number;
    winRatePct: number;
    netProfit: number;
  }>;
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
  executionDelayBars?: number;
  partialFillAssumptionRatio?: number;
  assumptionNote?: string;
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
  computedNotionalUsd?: number;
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
  estimatedEntryFeeUsd?: number;
  estimatedExitFeeUsd?: number;
  estimatedFeesUsd: number;
  estimatedSlippageUsd: number;
  estimatedFundingUsd: number;
  estimatedSpreadCostUsd: number;
  estimatedNetProfitUsd: number;
  estimatedNetProfitInr: number;
  maxLossAtStopUsd: number;
  maxLossAtStopInr: number;
  isInverseContract?: boolean;
  riskRewardRatio: number;
  warnings: string[];
  calculatedAt: string;
}

export type DetailedMarketRegime =
  | 'strong_bullish_trend'
  | 'weak_bullish_trend'
  | 'strong_bearish_trend'
  | 'weak_bearish_trend'
  | 'trending_up'
  | 'trending_down'
  | 'sideways'
  | 'breakout'
  | 'failed_breakout'
  | 'reversal'
  | 'high_volatility'
  | 'low_liquidity'
  | 'abnormal_spread'
  | 'uncertain';

export type SwingStructurePattern =
  | 'HH_HL'
  | 'LH_LL'
  | 'CONSOLIDATION'
  | 'REVERSAL_TOP'
  | 'REVERSAL_BOTTOM'
  | 'MIXED';

export interface PriceActionAnalysis {
  swingPattern: SwingStructurePattern;
  structureBias: 'bullish' | 'bearish' | 'neutral';
  recentSwingHigh: number | null;
  recentSwingLow: number | null;
  breakoutState: 'upside_breakout' | 'downside_breakout' | 'failed_upside' | 'failed_downside' | 'inside_range';
  pullbackState: 'bullish_pullback' | 'bearish_pullback' | 'extended' | 'none';
  compressionRatio: number; // < 0.7 indicates range compression
  momentumAcceleration: number; // positive = accelerating, negative = exhausting
  exhaustionWarning: boolean;
  volatilityState: 'contracting' | 'normal' | 'expanding' | 'spike';
}

export interface MicrostructureAnalysis {
  spreadPct: number | null;
  liquidityUsd: number | null;
  top3LiquidityUsd: number | null;
  top3ConcentrationRatio: number | null;
  liquidityChangePct: number | null;
  suddenLiquidityWithdrawal: boolean;
  estimatedSlippage1kBps: number | null;
  tradeAggressionImbalance: number | null; // -1 (aggressive sells) to +1 (aggressive buys)
  abnormalSpread: boolean;
}

export interface OpportunityScoreReport {
  symbol: string;
  decision: 'LONG' | 'SHORT' | 'WAIT' | 'NO_TRADE';
  rawDirection: 'BUY' | 'SELL' | 'HOLD';
  opportunityScore: number; // 0-100 cost-adjusted edge score
  expectedNetRewardUsd: number;
  expectedNetRewardInr: number;
  expectedGrossMoveUsd: number;
  estimatedCostDragUsd: number;
  expectedMfePct: number;
  expectedMaePct: number;
  calibratedLongProb: number;
  calibratedShortProb: number;
  noTradeProb: number;
  regimeSuitability: number; // 0-1
  liquidityScore: number; // 0-1
  recommendedOrderType: 'market_order' | 'limit_order';
  recommendedEntryPrice: number | null;
  signalGeneratedAt: string;
  signalTtlMs: number;
  signalExpiresAt: string;
  reason: string;
}

export interface LatencyStageMetric {
  stage: string;
  count: number;
  avgMs: number;
  p50Ms: number;
  p95Ms: number;
  maxMs: number;
  lastMs: number;
}

export interface ExecutionQualityRecord {
  id: string;
  clientOrderId: string;
  symbol: string;
  side: 'buy' | 'sell';
  orderType: 'market_order' | 'limit_order';
  purpose: 'entry' | 'exit';
  expectedPrice: number;
  actualFillPrice: number;
  requestedSize: number;
  filledSize: number;
  fillRatio: number;
  spreadAtSignalPct: number | null;
  slippageBps: number;
  implementationShortfallBps: number;
  feesPaidUsd: number;
  signalToSubmitMs: number;
  submitToAckMs: number;
  ackToFillMs: number;
  totalExecutionMs: number;
  status: OrderStatus;
  cancelledOnTimeout: boolean;
  staleRejected: boolean;
  timestamp: string;
}

export interface MarketAnalysisReport {
  symbol: string;
  timestamp: string;
  decision: 'BUY' | 'SELL' | 'WAIT' | 'NO_TRADE';
  v2Decision?: 'LONG' | 'SHORT' | 'WAIT' | 'NO_TRADE';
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
    role?: 'execution_timing' | 'setup_detection' | 'macro_context';
    trend: 'bullish' | 'bearish' | 'neutral';
    rsi14: number | null;
    adx14: number | null;
    atrPct: number | null;
    vwapRelation: 'above' | 'below' | 'near' | 'unknown';
  }>;
  priceAction?: PriceActionAnalysis;
  microstructure?: MicrostructureAnalysis;
  opportunity?: OpportunityScoreReport;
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

export interface CalibrationEvaluationMetrics {
  sampleCount: number;
  accuracy: number;
  balancedAccuracy: number;
  precision: number;
  recall: number;
  brierScore: number;
  logLoss: number;
  ece: number;
  rocAuc: number;
  prAuc: number;
  accuracyCi95: [number, number];
  calibrationMethod: 'raw' | 'platt' | 'isotonic';
}

export interface CalibratedPredictionResult {
  symbol: string;
  timeframe: Timeframe;
  modelId: string;
  modelVersion: string;
  modelFamily?: 'logistic_regression' | 'boosted_stump_ensemble';
  calibrationMethod?: 'raw' | 'platt' | 'isotonic';
  side: 'buy' | 'sell';
  rawScore: number;
  calibratedProbability: number;
  tpBeforeSlProbability: number;
  longProbability?: number;
  shortProbability?: number;
  noTradeProbability?: number;
  expectedMovePct: number;
  expectedMfePct?: number;
  expectedMaePct?: number;
  expectedVolatilityPct?: number;
  expectedHoldingMinutes: number;
  estimatedNetRiskReward: number;
  brierScore: number;
  ece?: number;
  rocAuc?: number;
  confidenceInterval95?: [number, number];
  trainingSampleCount: number;
  leakageCheckPassed: boolean;
  insufficientData: boolean;
  driftWarning?: boolean;
  approved: boolean;
  rejectionReason?: string;
  note: string;
  evaluatedAt: string;
}

export interface ModelCandidateBenchmark {
  family: 'logistic_regression' | 'boosted_stump_ensemble';
  calibrationMethod: 'raw' | 'platt' | 'isotonic';
  longMetrics: CalibrationEvaluationMetrics;
  shortMetrics: CalibrationEvaluationMetrics;
  noTradeBrier: number;
  compositeOosScore: number;
  trainTimeMs: number;
}

export interface ModelRegistryEntry {
  id: string;
  symbol: string;
  timeframe: Timeframe;
  algorithm: 'walk_forward_logistic_calibrated' | 'walk_forward_v2_champion';
  modelFamily?: 'logistic_regression' | 'boosted_stump_ensemble';
  calibrationMethod?: 'raw' | 'platt' | 'isotonic';
  version: string;
  trainedAt: string;
  trainStartTs?: number;
  trainEndTs?: number;
  sampleCount: number;
  walkForwardFolds: number;
  outOfSampleAccuracy: number;
  brierScore: number;
  logLoss: number;
  ece?: number;
  balancedAccuracy?: number;
  rocAuc?: number;
  prAuc?: number;
  accuracyCi95?: [number, number];
  leakageCheckPassed: boolean;
  calibrationBins: CalibrationBin[];
  shortCalibrationBins?: CalibrationBin[];
  shortOutOfSampleAccuracy?: number;
  shortBrierScore?: number;
  shortEce?: number;
  shortRocAuc?: number;
  noTradeBrierScore?: number;
  featureNames: string[];
  weights: number[];
  bias: number;
  shortWeights?: number[];
  shortBias?: number;
  noTradeWeights?: number[];
  noTradeBias?: number;
  plattLong?: { a: number; b: number };
  plattShort?: { a: number; b: number };
  plattNoTrade?: { a: number; b: number };
  isotonicLong?: Array<{ xMax: number; y: number }>;
  isotonicShort?: Array<{ xMax: number; y: number }>;
  boostedLongJson?: string;
  boostedShortJson?: string;
  boostedNoTradeJson?: string;
  candidateBenchmarks?: ModelCandidateBenchmark[];
  driftWarning: boolean;
  promotionStatus?: 'champion' | 'challenger_rejected' | 'shadow_testing';
  promotionReason?: string;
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
  exchangeId?: string;
  accountId?: string;
  symbol: string;
  side: 'long' | 'short';
  quantity: number;
  entryOrderId: string;
  exitOrderId?: string;
  entryPrice: number;
  exitPrice: number;
  predictedProfitInr: number | null;
  expectedProfitInr: number;
  targetNetProfitInr?: number;
  targetMet?: boolean;
  realizedGrossPnlUsd: number;
  feesPaidUsd: number;
  slippagePaidUsd: number;
  fundingPaidUsd: number;
  realizedNetPnlUsd: number;
  realizedNetPnlInr: number;
  fxRateUsdToInr: number;
  exitReason:
    | 'take_profit'
    | 'stop_loss'
    | 'trailing_stop'
    | 'signal_exit'
    | 'time_exit'
    | 'volatility_exit'
    | 'manual_stop'
    | 'emergency_stop'
    | 'reconciled_close';
  strategyId?: string;
  regimeAtEntry?: DetailedMarketRegime;
  modelVersionAtEntry?: string;
  calibratedProbAtEntry?: number;
  implementationShortfallBps?: number;
  orderTypeUsed?: 'market_order' | 'limit_order';
  openedAt: string;
  closedAt: string;
  durationSeconds: number;
  verifiedByExchange: boolean;
}

export interface TradeResearchAttribution {
  tradeId: string;
  symbol: string;
  outcomeCategory:
    | 'target_met_win'
    | 'partial_win'
    | 'stop_loss_adverse'
    | 'false_breakout'
    | 'high_slippage_drag'
    | 'regime_mismatch'
    | 'time_decay_exit';
  strategyId: string;
  regimeAtEntry: DetailedMarketRegime | 'unknown';
  predictedProb: number | null;
  actualWin: boolean;
  brierError: number | null;
  netPnlInr: number;
  costDragPct: number;
  note: string;
  recordedAt: string;
}

export interface PerformanceAnalyticsSummary {
  sampleSize: number;
  realizedNetPnlUsd: number;
  realizedNetPnlInr: number;
  realizedGrossPnlUsd: number;
  totalFeesUsd: number;
  totalFundingUsd: number;
  totalSlippageUsd: number;
  winRatePct: number;
  winRateCi95Pct: [number, number];
  profitFactor: number;
  maxDrawdownPct: number;
  targetAchievementRatePct: number;
  avgSlippageBps: number;
  avgImplementationShortfallBps: number;
  avgHoldingSeconds: number;
  predictionBrierMean: number | null;
  predictionCalibrationGapPct: number | null;
  byRegime: Array<{
    regime: string;
    trades: number;
    wins: number;
    winRatePct: number;
    netPnlInr: number;
  }>;
  byStrategy: Array<{
    strategyId: string;
    trades: number;
    wins: number;
    winRatePct: number;
    netPnlInr: number;
    expectancyInr: number;
  }>;
  failureDistribution: Array<{ category: string; count: number; pct: number; totalImpactInr: number }>;
  latencies: LatencyStageMetric[];
  recentExecutionQuality: ExecutionQualityRecord[];
  championModels: ModelRegistryEntry[];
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
  initialStopLossPrice?: number;
  stopLossPrice: number;
  takeProfitPrice: number;
  highestFavorablePrice?: number;
  trailingActivated?: boolean;
  slOrderId?: string;
  tpOrderId?: string;
  expectedNetProfitUsd: number;
  expectedNetProfitInr: number;
  predictedProfitInr: number | null;
  fxRateUsdToInr: number;
  entryFeesUsd: number;
  strategyId?: string;
  regimeAtEntry?: DetailedMarketRegime;
  modelVersionAtEntry?: string;
  calibratedProbAtEntry?: number;
  implementationShortfallBps?: number;
  orderTypeUsed?: 'market_order' | 'limit_order';
  maxHoldMinutes?: number;
  openedAt: string;
  verifiedOpen: boolean;
  protectionMode?: 'exchange_bracket' | 'server_supervised_reduce_only';
  recoveredFromExchange?: boolean;
}

export interface AutonomousSessionConfig {
  exchangeId?: string;
  accountId?: string;
  symbol: string;
  targetNetProfitInr: number;
  maxTrades: number;
  leverage: number;
  allowAiAdvisory: boolean;
}

export interface AutonomousSessionState {
  sessionId: string | null;
  ownerUid?: string | null;
  exchangeId?: string;
  accountId?: string | null;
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
  targetMetTradesCount?: number;
  losingTradesCount: number;
  rejectedAttemptsCount: number;
  consecutiveLosses: number;
  realizedGrossPnlUsd: number;
  realizedNetPnlUsd: number;
  realizedNetPnlInr: number;
  totalFeesPaidUsd: number;
  maxDrawdownPct: number;
  isPauseSupervisingPosition?: boolean;
  emergencyFlattenIncomplete?: boolean;
  remainingOpenPositionsCount?: number;
  activeTrade: ActiveAutonomousTradeTracker | null;
  lastSuccessfulTrade: ClosedTradeRecord | null;
  lastRejectedAttempt: { reason: string; timestamp: string } | null;
  lastAnalysis: MarketAnalysisReport | null;
  lastPrediction: CalibratedPredictionResult | null;
  lastTargetPlan: ProfitTargetPlan | null;
  lastOpportunity?: OpportunityScoreReport | null;
}

export interface ExchangeCapabilities {
  supportsDemo: boolean;
  supportsLive: false;
  supportsSpot: boolean;
  supportsMarginFutures: boolean;
  supportsPerpetuals: boolean;
  supportsInverseContracts: boolean;
  supportsLinearContracts: boolean;
  supportsPublicWs: boolean;
  supportsClientOrderId: boolean;
  supportsReduceOnlyExit: boolean;
  supportsExchangeNativeBrackets: boolean;
  supportsLeverageConfig: boolean;
  supportsAccountIdentity: boolean;
  supportsPermissionInspection: boolean;
  supportsWithdrawalPermissionCheck: boolean;
}

export interface ExchangeRegistryItem {
  id: string;
  name: string;
  shortName: string;
  environment: string;
  tradingMode: 'DEMO';
  restBaseUrl: string;
  wsUrl: string;
  verifiedAdapter: boolean;
  status: 'available';
  description: string;
  securityGuidance: string;
  capabilities: ExchangeCapabilities;
}

export interface ExchangePermissionReport {
  canReadAccount: boolean;
  canTradeDemo: boolean;
  withdrawalCheckSupported: boolean;
  withdrawalWarning: string;
  ipWhitelistRequired: boolean;
  verifiedAt: string;
}

export interface ConnectedExchangeAccountSummary {
  accountId: string;
  ownerUid: string;
  exchangeId: string;
  exchangeName: string;
  label: string;
  maskedApiKey: string;
  environment: string;
  tradingMode: 'DEMO';
  source: 'user_vault' | 'server_env';
  verified: boolean;
  status: 'connected_verified' | 'auth_failed' | 'unverified' | 'environment_blocked';
  statusMessage: string;
  outboundIp: string | null;
  accountIdentity: DeltaAccountIdentity | null;
  permissions: ExchangePermissionReport | null;
  availableBalanceUsd: number | null;
  totalEquityUsd: number | null;
  lastVerifiedAt: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface ValidatedExchangeInstrument {
  exchangeId: string;
  symbol: string;
  productId: number;
  description: string;
  contractType: string;
  settlingAsset: string;
  quotingAsset: string;
  underlyingAsset: string;
  tickSize: number;
  contractValue: number;
  makerFeeRate: number;
  takerFeeRate: number;
  initialMargin: number;
  maintenanceMargin: number;
  state: string;
  minOrderSize: number;
  eligibleForTrading: boolean;
  ineligibleReason?: string;
}

export interface RateLimitDiagnostics {
  backendLimiter: {
    windowMs: number;
    maxReadRequests: number;
    maxWriteRequests: number;
    totalAllowed: number;
    totalRejected429: number;
    activeBuckets: number;
    lastRejectedAt: string | null;
  };
  deltaRest: {
    baseUrl: string;
    totalRequests: number;
    cacheHits: number;
    deduplicatedInFlightHits: number;
    retryAttempts: number;
    rateLimit429Count: number;
    circuitOpenUntil: string | null;
    consecutiveUpstreamFailures: number;
    activeRequests: number;
    queuedRequests: number;
    minRequestIntervalMs?: number;
    scopes?: {
      public_backfill: { circuitOpenUntil: string | null; consecutiveUpstreamFailures: number };
      public_core: { circuitOpenUntil: string | null; consecutiveUpstreamFailures: number };
      private_account: { circuitOpenUntil: string | null; consecutiveUpstreamFailures: number };
    };
  } | null;
  gemini: {
    totalCalls: number;
    cacheHits: number;
    deduplicatedHits: number;
    rateLimitHits: number;
    cooldownUntil: string | null;
  } | null;
}

export interface DeploymentChecklistItem {
  id: string;
  label: string;
  category: 'infrastructure' | 'security' | 'firebase' | 'exchange';
  state: 'passed' | 'action_required' | 'failed';
  detail: string;
}

export interface DeploymentStatusReport {
  checkedAt: string;
  deploymentStatus: 'READY_INDIA_VERIFIED' | 'PENDING_INDIA_INFRA' | 'LOCAL_DEVELOPMENT' | 'DEGRADED';
  summaryMessage: string;
  currentEnvironment: string;
  hostingPlatform: 'google_cloud_run' | 'local_node';
  cloudRunService: string | null;
  cloudRunRevision: string | null;
  currentRegion: string | null;
  expectedRegion: string;
  expectedProjectId: string;
  regionMatchesExpected: boolean;
  actualOutboundIp: string | null;
  outboundIpSource: string | null;
  expectedOutboundIp: string | null;
  ipMatchesExpected: boolean;
  demoMode: {
    tradingMode: 'DEMO';
    readOnlyMode: boolean;
    orderExecutionEnabled: boolean;
    liveMoneyDisabled: true;
    restBaseUrl: string;
    wsUrl: string;
    environmentValid: boolean;
  };
  secrets: {
    deltaApiKeyConfigured: boolean;
    deltaApiSecretConfigured: boolean;
    geminiApiKeyConfigured: boolean;
    credentialVaultKeyConfigured: boolean;
  };
  firebase: {
    projectId: string | null;
    firestoreDatabaseId: string | null;
    authDomain: string | null;
    configPresent: boolean;
    adminVerifierReady: boolean;
  };
  exchange: {
    publicMarketDataStatus: PublicMarketDataConnectionStatus;
    privateAccountApiStatus: PrivateAccountApiConnectionStatus;
    privateAccountError: string | null;
    privateAccountErrorCode: string | null;
    restApiStatus: SystemMonitoringStatus['restApiStatus'];
    wsStatus: SystemMonitoringStatus['wsStatus'];
    reconnectionCount: number;
    nextRetryAt: string | null;
    accountVerified: boolean;
    accountUserId: string | null;
    restDiagnostics: RateLimitDiagnostics['deltaRest'];
  };
  checklist: DeploymentChecklistItem[];
}

export interface QuantitativeAssetMetrics {
  symbol: string;
  timeframe: Timeframe;
  candleCount: number;
  lastClose: number;
  returnZScore20: number;
  priceZScore20: number;
  realizedVol20Pct: number;
  realizedVol60Pct: number | null;
  volClusterRatio: number | null;
  volRegime: 'low_vol_compression' | 'normal_vol' | 'high_vol_expansion';
  meanReversionSignal: 'oversold_reversion_candidate' | 'overbought_reversion_candidate' | 'neutral';
  momentumSignal: 'strong_positive' | 'strong_negative' | 'neutral';
  ichimokuCloudBias: 'above_cloud' | 'inside_cloud' | 'below_cloud' | 'insufficient_history';
}

export interface QuantitativePairCorrelation {
  symbolA: string;
  symbolB: string;
  alignedSamples: number;
  pearsonCorrelation: number;
  covariance: number;
  hedgeBeta: number;
  spreadZScore: number;
  statArbSignal: 'long_a_short_b' | 'short_a_long_b' | 'neutral';
}

export interface QuantitativeOverview {
  timeframe: Timeframe;
  assets: QuantitativeAssetMetrics[];
  correlationMatrix: QuantitativePairCorrelation[];
  generatedAt: string;
}

export interface DeepLearningArchitectureSpec {
  id: 'lstm_sequence' | 'gru_orderflow' | 'temporal_transformer';
  name: string;
  targetTask: string;
  sequenceLengthBars: number;
  featureCount: number;
  status: 'inactive';
  trainedWeightsAvailable: false;
  reason: string;
}

export interface DeepLearningEngineStatus {
  overallStatus: 'deterministic_telemetry_only' | 'neural_active';
  neuralTrainingEnabled: false;
  sequenceDriftScore: number | null;
  volatilityAnomalyScore: number | null;
  temporalConsistencyNote: string;
  architectures: DeepLearningArchitectureSpec[];
  evaluatedAt: string;
}

export interface FuturesContractIntelligence {
  symbol: string;
  productId: number;
  contractType: string;
  markPrice: number | null;
  spotPrice: number | null;
  basisPct: number | null;
  fundingRate8hPct: number | null;
  annualizedCarryPct: number | null;
  longLiqPrice2x: number | null;
  shortLiqPrice2x: number | null;
  initialMarginPct: number;
  maintenanceMarginPct: number;
  opportunityScore: number;
  note: string;
}

export interface OptionGreeks {
  delta: number;
  gamma: number;
  thetaPerDay: number;
  vegaPer1Pct: number;
  rhoPer1Pct: number;
}

export interface OptionContractIntelligence {
  symbol: string;
  productId: number;
  underlyingAsset: string;
  optionType: 'call' | 'put';
  strikePrice: number | null;
  expiryIso: string | null;
  timeToExpiryYears: number;
  markPrice: number | null;
  spotPrice: number;
  impliedVolatilityPct: number | null;
  theoreticalPrice: number;
  greeks: OptionGreeks;
  quoteSource: 'live_ticker' | 'theoretical_bsm_unquoted';
}

export interface OptionsStrategyPayoff {
  strategyName:
    | 'Long Call'
    | 'Long Put'
    | 'Covered Call'
    | 'Protective Put'
    | 'Bull Call Spread'
    | 'Long Straddle'
    | 'Long Strangle'
    | 'Iron Condor';
  underlyingSymbol: string;
  spotPrice: number;
  maxProfitUsd: number | 'unlimited';
  maxLossUsd: number;
  breakevenPrices: number[];
  netDelta: number;
  netThetaPerDay: number;
  exchangeSupported: boolean;
  simulationOnly: boolean;
  note: string;
}

export interface DerivativesIntelligenceReport {
  underlyingAsset: string;
  spotPrice: number | null;
  futures: FuturesContractIntelligence[];
  optionsChainCount: number;
  options: OptionContractIntelligence[];
  strategies: OptionsStrategyPayoff[];
  exchangeOptionsAvailable: boolean;
  optionsNote: string;
  generatedAt: string;
}


