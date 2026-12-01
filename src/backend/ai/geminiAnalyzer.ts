import { GoogleGenAI, Type } from '@google/genai';
import crypto from 'crypto';
import type { Timeframe } from '../../shared/constants/trading.ts';
import { GeminiAnalysisOutputSchema } from '../../shared/schemas/trading.ts';
import type {
  AiMarketAnalysis,
  FeatureVector,
  IndicatorSnapshot,
  TradingSignal,
} from '../../shared/types/trading.ts';
import { getAppConfig, hasGeminiKey } from '../config/env.ts';
import type { DurableTradingStore } from '../database/store.ts';
import type { SystemMonitor } from '../monitoring/logger.ts';

export interface GeminiAnalyzerDiagnostics {
  totalCalls: number;
  cacheHits: number;
  deduplicatedHits: number;
  rateLimitHits: number;
  cooldownUntil: string | null;
}

export class GeminiMarketAnalyzer {
  private readonly store: DurableTradingStore;
  private readonly monitor: SystemMonitor;
  private readonly cache = new Map<string, { expiresAt: number; analysis: AiMarketAnalysis }>();
  private readonly inFlight = new Map<string, Promise<AiMarketAnalysis>>();
  private readonly cacheTtlMs = 90_000;
  private cooldownUntil = 0;
  private totalCalls = 0;
  private cacheHits = 0;
  private deduplicatedHits = 0;
  private rateLimitHits = 0;

  constructor(store: DurableTradingStore, monitor: SystemMonitor) {
    this.store = store;
    this.monitor = monitor;
  }

  public clearCache(): void {
    this.cache.clear();
    this.inFlight.clear();
    this.cooldownUntil = 0;
  }

  public getDiagnostics(): GeminiAnalyzerDiagnostics {
    return {
      totalCalls: this.totalCalls,
      cacheHits: this.cacheHits,
      deduplicatedHits: this.deduplicatedHits,
      rateLimitHits: this.rateLimitHits,
      cooldownUntil: this.cooldownUntil > Date.now() ? new Date(this.cooldownUntil).toISOString() : null,
    };
  }

  public async analyzeMarket(params: {
    symbol: string;
    timeframe: Timeframe;
    indicators: IndicatorSnapshot;
    features: FeatureVector;
    higherTimeframeContext?: {
      timeframe: Timeframe;
      trendBias: 'bullish' | 'bearish' | 'neutral';
      rsi14: number | null;
      adx14: number | null;
    } | null;
    latestSignal?: TradingSignal | null;
    marketMicrostructure?: {
      spreadPct: number | null;
      liquidityUsd: number | null;
      fundingRate: number | null;
      candleCount: number;
    } | null;
    dataIsStale?: boolean;
    bypassCache?: boolean;
  }): Promise<AiMarketAnalysis> {
    if (params.dataIsStale) {
      throw new Error(
        `Market data for ${params.symbol} is stale or unavailable. Refresh or backfill before running AI analysis.`
      );
    }

    const cacheKey = `${params.symbol.toUpperCase()}:${params.timeframe}:${params.indicators.timestamp}:${params.features.marketRegime}:${params.latestSignal?.direction ?? 'NONE'}`;
    if (!params.bypassCache) {
      const hit = this.cache.get(cacheKey);
      if (hit && hit.expiresAt > Date.now()) {
        this.cacheHits += 1;
        return hit.analysis;
      }
      const existing = this.inFlight.get(cacheKey);
      if (existing) {
        this.deduplicatedHits += 1;
        return existing;
      }
    }

    const nowCheck = Date.now();
    if (this.cooldownUntil > nowCheck) {
      const waitSec = Math.max(1, Math.ceil((this.cooldownUntil - nowCheck) / 1000));
      throw new Error(`Gemini API rate-limit cooldown active (${waitSec}s remaining). Deterministic quantitative engines remain active.`);
    }

    const config = getAppConfig();
    if (!hasGeminiKey(config)) {
      this.monitor.setGeminiError('GEMINI_API_KEY not configured');
      throw new Error(
        'GEMINI_API_KEY is not configured in server secrets. Configure it in Secrets to enable AI market analysis.'
      );
    }

    const runAnalysis = async (): Promise<AiMarketAnalysis> => {
      this.totalCalls += 1;
      const ai = new GoogleGenAI({
        apiKey: config.geminiApiKey,
        httpOptions: {
          headers: {
            'User-Agent': 'aistudio-build',
          },
        },
      });

      const sanitizedPayload = {
        symbol: params.symbol,
        timeframe: params.timeframe,
        price: params.indicators.close,
        indicators: {
          ema9: params.indicators.ema9,
          ema21: params.indicators.ema21,
          ema50: params.indicators.ema50,
          ema200: params.indicators.ema200,
          rsi14: params.indicators.rsi14,
          macd: params.indicators.macd,
          macdSignal: params.indicators.macdSignal,
          macdHistogram: params.indicators.macdHistogram,
          bbUpper: params.indicators.bbUpper,
          bbMiddle: params.indicators.bbMiddle,
          bbLower: params.indicators.bbLower,
          atr14: params.indicators.atr14,
          adx14: params.indicators.adx14,
          stochRsiK: params.indicators.stochRsiK,
          vwap: params.indicators.vwap,
          ichimokuTenkan: params.indicators.ichimokuTenkan ?? null,
          ichimokuKijun: params.indicators.ichimokuKijun ?? null,
          relativeVolume20: params.indicators.relativeVolume20,
          supportLevel: params.indicators.supportLevel,
          resistanceLevel: params.indicators.resistanceLevel,
        },
        features: {
          marketRegime: params.features.marketRegime,
          trendStrength: params.features.trendStrength,
          momentumScore: params.features.momentumScore,
          volatilityAtrPct: params.features.volatilityAtrPct,
          volumeRatio: params.features.volumeRatio,
          return1BarPct: params.features.return1BarPct,
          return5BarPct: params.features.return5BarPct,
          return20BarPct: params.features.return20BarPct,
          candlePattern: params.features.candlePattern,
          rsiState: params.features.rsiState,
          macdState: params.features.macdState,
          orderBookImbalance: params.features.orderBookImbalance,
        },
        higherTimeframeContext: params.higherTimeframeContext || null,
        marketMicrostructure: params.marketMicrostructure || null,
        latestDeterministicSignal: params.latestSignal
          ? {
              strategyName: params.latestSignal.strategyName,
              direction: params.latestSignal.direction,
              signalStrength: params.latestSignal.signalStrength,
              riskRewardRatio: params.latestSignal.riskRewardRatio,
              evidence: params.latestSignal.evidence,
            }
          : null,
      };

      const prompt = `Analyze the following normalized quantitative cryptocurrency market snapshot for ${params.symbol} (${params.timeframe}).
Identify the market regime, evaluate multi-timeframe alignment and any indicator/timeframe conflicts, comment on liquidity & spread suitability if provided, explain bullish vs bearish evidence, define potential entry conditions (non-binding setups), highlight downside risks, and state strict invalidation conditions.
Remember: your analysis is strictly advisory for risk-aware traders. Never guarantee profits or certainty, and remember confidence is a heuristic score rather than a calibrated probability.

Market Snapshot:
${JSON.stringify(sanitizedPayload)}`;

      const maxAttempts = 2;
      let lastError: Error | null = null;

      for (let attempt = 0; attempt < maxAttempts; attempt++) {
        const timeoutMs = 20000;
        const apiPromise = ai.models.generateContent({
          model: 'gemini-4-hydrogen',
          contents: prompt,
          config: {
            systemInstruction:
              'You are an institutional quantitative cryptocurrency risk analyst. Return strictly structured, objective technical analysis grounded only in the provided numerical indicators. Never claim guaranteed outcomes or fabricate metrics.',
            responseMimeType: 'application/json',
            responseSchema: {
              type: Type.OBJECT,
              properties: {
                symbol: { type: Type.STRING },
                market_regime: { type: Type.STRING },
                direction: { type: Type.STRING, enum: ['bullish', 'bearish', 'neutral'] },
                confidence: { type: Type.NUMBER },
                reasoning: {
                  type: Type.ARRAY,
                  items: { type: Type.STRING },
                },
                risk_factors: {
                  type: Type.ARRAY,
                  items: { type: Type.STRING },
                },
                potential_entry_conditions: {
                  type: Type.ARRAY,
                  items: { type: Type.STRING },
                },
                invalidation_conditions: {
                  type: Type.ARRAY,
                  items: { type: Type.STRING },
                },
                multi_timeframe_alignment: { type: Type.STRING },
                recommendation: {
                  type: Type.STRING,
                  enum: ['long_bias', 'short_bias', 'wait', 'reduce_risk'],
                },
              },
              required: [
                'symbol',
                'market_regime',
                'direction',
                'confidence',
                'reasoning',
                'risk_factors',
                'potential_entry_conditions',
                'invalidation_conditions',
                'multi_timeframe_alignment',
                'recommendation',
              ],
            },
          },
        });

        const timeoutPromise = new Promise<never>((_, reject) => {
          const t = setTimeout(() => reject(new Error('Gemini analysis request timed out after 20s')), timeoutMs);
          if (typeof t.unref === 'function') t.unref();
        });

        try {
          const response = await Promise.race([apiPromise, timeoutPromise]);
          const rawText = (response.text ?? '').trim();
          if (!rawText) {
            throw new Error('Gemini returned an empty response.');
          }

          const parsedJson = JSON.parse(rawText);
          const validated = GeminiAnalysisOutputSchema.parse(parsedJson);
          const nowMs = Date.now();

          const record: AiMarketAnalysis = {
            id: `ai_${crypto.randomUUID()}`,
            symbol: params.symbol.toUpperCase(),
            timeframe: params.timeframe,
            timestamp: nowMs,
            market_regime: validated.market_regime,
            direction: validated.direction,
            confidence: validated.confidence,
            confidenceIsModelReported: true,
            confidenceNote:
              'Model-reported heuristic confidence (not statistically calibrated probability).',
            reasoning: validated.reasoning,
            risk_factors: validated.risk_factors,
            potential_entry_conditions: validated.potential_entry_conditions,
            invalidation_conditions: validated.invalidation_conditions,
            multi_timeframe_alignment: validated.multi_timeframe_alignment,
            recommendation: validated.recommendation,
            model: 'gemini-4-hydrogen',
            createdAt: new Date(nowMs).toISOString(),
            advisoryOnly: true,
          };

          this.cache.set(cacheKey, {
            expiresAt: nowMs + this.cacheTtlMs,
            analysis: record,
          });
          if (this.cache.size > 60) {
            const firstKey = this.cache.keys().next().value;
            if (firstKey) this.cache.delete(firstKey);
          }

          this.store.addAiAnalysis(record);
          this.monitor.setGeminiError(null);
          this.monitor.log(
            'INFO',
            'GeminiAI',
            `Generated advisory analysis for ${record.symbol} (${record.timeframe}): ${record.direction} (${Math.round(record.confidence * 100)}%)`
          );
          return record;
        } catch (err) {
          const message = err instanceof Error ? err.message : 'Gemini AI analysis failed';
          lastError = new Error(message);
          const isRateLimit = message.includes('429') || /RESOURCE_EXHAUSTED|quota|rate limit/i.test(message);
          if (isRateLimit) {
            this.rateLimitHits += 1;
            this.cooldownUntil = Date.now() + 45_000;
          }
          const retryable =
            isRateLimit ||
            message.includes('503') ||
            message.includes('500') ||
            message.includes('timed out');
          if (retryable && attempt < maxAttempts - 1) {
            const jitter = Math.floor(Math.random() * 400);
            await new Promise((r) => setTimeout(r, 900 * Math.pow(2, attempt) + jitter));
            continue;
          }
          break;
        }
      }

      const finalMsg = lastError?.message || 'Gemini AI analysis failed';
      this.monitor.setGeminiError(finalMsg);
      this.monitor.log('ERROR', 'GeminiAI', `Analysis error for ${params.symbol}: ${finalMsg}`);
      throw lastError || new Error(finalMsg);
    };

    const promise = runAnalysis();
    this.inFlight.set(cacheKey, promise);
    try {
      return await promise;
    } finally {
      this.inFlight.delete(cacheKey);
    }
  }
}
