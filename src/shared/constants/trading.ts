export const TRADING_MODE = 'DEMO' as const;

export const DELTA_INDIA_TESTNET_REST_URL = 'https://cdn-ind.testnet.deltaex.org';
export const DELTA_INDIA_TESTNET_WS_URL = 'wss://socket-ind-pub.testnet.deltaex.org';

export const SUPPORTED_TIMEFRAMES = [
  '1m',
  '3m',
  '5m',
  '15m',
  '30m',
  '1h',
  '2h',
  '4h',
  '6h',
  '1d',
  '1w',
] as const;

export type Timeframe = (typeof SUPPORTED_TIMEFRAMES)[number];

export const TIMEFRAME_SECONDS: Record<Timeframe, number> = {
  '1m': 60,
  '3m': 180,
  '5m': 300,
  '15m': 900,
  '30m': 1800,
  '1h': 3600,
  '2h': 7200,
  '4h': 14400,
  '6h': 21600,
  '1d': 86400,
  '1w': 604800,
};

export const DEFAULT_WATCHLIST_SYMBOLS = [
  'BTCUSD',
  'ETHUSD',
  'SOLUSD',
  'XRPUSD',
  'BNBUSD',
] as const;

export const DEFAULT_RISK_LIMITS = {
  maxDailyLossPct: 3.0,
  maxDrawdownPct: 10.0,
  maxPositionSizeUsd: 10000,
  maxAccountExposurePct: 50.0,
  maxLeverage: 5,
  maxOpenPositions: 5,
  perTradeRiskPct: 1.0,
  minRiskRewardRatio: 1.5,
  maxSpreadPct: 0.35,
  minLiquidityUsd: 25000,
  maxVolatilityAtrPct: 8.0,
  maxConsecutiveLosses: 3,
  maxDataStalenessMs: 120000,
  killSwitchActive: false,
} as const;

export const AUTONOMOUS_SAFE_RISK_DEFAULTS = {
  maxLeverage: 1,
  maxOpenPositions: 1,
  perTradeRiskPct: 1.0,
  maxDailyLossPct: 3.0,
  maxDrawdownPct: 8.0,
  maxAccountExposurePct: 80.0,
  minRiskRewardRatio: 1.4,
  maxSpreadPct: 0.25,
  minLiquidityUsd: 10000,
  maxVolatilityAtrPct: 6.5,
  maxConsecutiveLosses: 3,
} as const;

export const DEFAULT_PROFIT_TARGET_PRESETS_INR = [10, 25, 50, 100, 250, 500] as const;

export const AUTONOMOUS_ANALYSIS_TIMEFRAMES: Timeframe[] = [
  '1m',
  '3m',
  '5m',
  '15m',
  '30m',
  '1h',
  '4h',
];

export const AUTONOMOUS_STATES = [
  'STOPPED',
  'INITIALIZING',
  'CONNECTING',
  'READY',
  'ANALYSING',
  'OPPORTUNITY_FOUND',
  'RISK_VALIDATION',
  'ORDER_PENDING',
  'POSITION_OPEN',
  'EXIT_PENDING',
  'RECONCILING',
  'PAUSED',
  'ERROR',
  'EMERGENCY_STOP',
] as const;

export const SUPPORTED_EXCHANGE_IDS = ['delta_india_testnet'] as const;
export type ExchangeId = (typeof SUPPORTED_EXCHANGE_IDS)[number];

export const DEFAULT_EXCHANGE_ID: ExchangeId = 'delta_india_testnet';


