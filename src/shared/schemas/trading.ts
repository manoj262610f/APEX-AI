import { z } from 'zod';
import { SUPPORTED_TIMEFRAMES } from '../constants/trading.ts';

export const TimeframeSchema = z.enum(SUPPORTED_TIMEFRAMES);

export const SymbolSchema = z
  .string()
  .trim()
  .min(2)
  .max(24)
  .regex(/^[A-Z0-9_-]+$/, 'Invalid trading symbol format');

export const PlaceDemoOrderSchema = z.object({
  clientOrderId: z
    .string()
    .trim()
    .min(4)
    .max(64)
    .regex(/^[a-zA-Z0-9_-]+$/),
  symbol: SymbolSchema,
  side: z.enum(['buy', 'sell']),
  orderType: z.enum(['market_order', 'limit_order']),
  size: z.number().positive().max(100000),
  limitPrice: z.number().positive().optional(),
  stopLoss: z.number().positive(),
  takeProfit: z.number().positive(),
  leverage: z.number().min(1).max(25).default(2),
  strategyId: z.string().max(80).optional(),
});

export const BacktestRequestSchema = z.object({
  strategyId: z.string().min(1).max(80),
  symbol: SymbolSchema,
  timeframe: TimeframeSchema,
  initialCapital: z.number().min(100).max(10000000).default(10000),
  feeRateBps: z.number().min(0).max(100).default(5),
  slippageBps: z.number().min(0).max(100).default(3),
  fundingRatePer8hBps: z.number().min(-50).max(50).default(1),
  limit: z.number().int().min(50).max(2000).default(500),
  exitOnOppositeSignal: z.boolean().optional(),
});

export const PositionSizeRequestSchema = z.object({
  symbol: SymbolSchema,
  entryPrice: z.number().positive(),
  stopLoss: z.number().positive(),
  takeProfit: z.number().positive().optional(),
  accountEquityUsd: z.number().positive().max(100000000).optional(),
  riskPct: z.number().gt(0).lte(10).optional(),
  leverage: z.number().gte(1).lte(25).optional(),
});

export const AiAnalyzeRequestSchema = z.object({
  symbol: SymbolSchema,
  timeframe: TimeframeSchema,
  strategyId: z.string().max(80).optional(),
});

export const GeminiAnalysisOutputSchema = z.object({
  symbol: z.string().min(2).max(24),
  market_regime: z.string().min(2).max(80),
  direction: z.enum(['bullish', 'bearish', 'neutral']),
  confidence: z.number().min(0).max(1),
  reasoning: z.array(z.string().max(350)).min(1).max(8),
  risk_factors: z.array(z.string().max(350)).min(1).max(8),
  potential_entry_conditions: z.array(z.string().max(350)).min(1).max(8),
  invalidation_conditions: z.array(z.string().max(350)).min(1).max(8),
  multi_timeframe_alignment: z.string().min(2).max(350),
  recommendation: z.enum(['long_bias', 'short_bias', 'wait', 'reduce_risk']),
});

export const RiskConfigUpdateSchema = z.object({
  maxDailyLossPct: z.number().gt(0).lte(50).optional(),
  maxDrawdownPct: z.number().gt(0).lte(80).optional(),
  maxPositionSizeUsd: z.number().gt(0).lte(1000000).optional(),
  maxAccountExposurePct: z.number().gt(0).lte(100).optional(),
  maxLeverage: z.number().gte(1).lte(25).optional(),
  maxOpenPositions: z.number().int().gte(1).lte(20).optional(),
  perTradeRiskPct: z.number().gt(0).lte(10).optional(),
  minRiskRewardRatio: z.number().gte(0.5).lte(10).optional(),
  maxSpreadPct: z.number().gt(0).lte(10).optional(),
  minLiquidityUsd: z.number().gte(0).lte(10000000).optional(),
  maxVolatilityAtrPct: z.number().gt(0).lte(50).optional(),
  maxConsecutiveLosses: z.number().int().gte(1).lte(20).optional(),
  maxDataStalenessMs: z.number().int().gte(5000).lte(3600000).optional(),
  killSwitchActive: z.boolean().optional(),
});

export const ProfitTargetPreviewSchema = z.object({
  exchangeId: z.string().trim().min(2).max(64).default('delta_india_testnet'),
  accountId: z.string().trim().min(2).max(128).optional(),
  symbol: SymbolSchema,
  targetNetProfitInr: z.number().positive().max(1_000_000),
  side: z.enum(['buy', 'sell']).optional(),
  entryPrice: z.number().positive().optional(),
  stopLossPrice: z.number().positive().optional(),
  leverage: z.number().gte(1).lte(5).optional(),
});

export const AutonomousStartSchema = z.object({
  exchangeId: z.string().trim().min(2).max(64).default('delta_india_testnet'),
  accountId: z.string().trim().min(2).max(128).optional(),
  symbol: SymbolSchema,
  targetNetProfitInr: z.number().positive().max(500_000),
  maxTrades: z.number().int().min(1).max(500).default(50),
  leverage: z.number().gte(1).lte(3).default(1),
  allowAiAdvisory: z.boolean().default(true),
});

export const ConnectExchangeAccountSchema = z.object({
  exchangeId: z.enum(['delta_india_testnet']).default('delta_india_testnet'),
  label: z.string().trim().min(2).max(80).default('Delta Testnet Account'),
  apiKey: z.string().trim().min(6).max(256),
  apiSecret: z.string().trim().min(6).max(512),
});

export const RotateExchangeAccountSchema = z.object({
  label: z.string().trim().min(2).max(80).optional(),
  apiKey: z.string().trim().min(6).max(256),
  apiSecret: z.string().trim().min(6).max(512),
});


