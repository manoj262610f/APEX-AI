import { describe, expect, it } from 'vitest';
import { DEFAULT_RISK_LIMITS } from '../../src/shared/constants/trading.ts';
import type { FxRateQuote, ProductSpec, RiskConfig } from '../../src/shared/types/trading.ts';
import { FxRateService } from '../../src/backend/exchange/fxRateService.ts';
import {
  calculateProfitTargetPlan,
  computeContractGrossPnlUsd,
  roundToTick,
} from '../../src/backend/profit-target/engine.ts';

const BTC_PRODUCT: ProductSpec = {
  id: 27,
  symbol: 'BTCUSD',
  description: 'BTC Perpetual',
  contractType: 'perpetual_futures',
  settlingAsset: 'USD',
  quotingAsset: 'USD',
  underlyingAsset: 'BTC',
  tickSize: 0.5,
  contractValue: 0.001,
  initialMargin: 0.01,
  maintenanceMargin: 0.005,
  makerFeeRate: 0.0002,
  takerFeeRate: 0.0005,
  state: 'live',
};

const VERIFIED_FX: FxRateQuote = {
  base: 'USD',
  quote: 'INR',
  rate: 85.0,
  source: 'open.er-api.com',
  verified: true,
  fetchedAt: new Date().toISOString(),
  staleAgeMs: 0,
  isStale: false,
};

const SAFE_RISK: RiskConfig = {
  ...DEFAULT_RISK_LIMITS,
  maxLeverage: 1,
  maxOpenPositions: 1,
  perTradeRiskPct: 1.0,
  maxPositionSizeUsd: 10000,
  maxAccountExposurePct: 80,
  minRiskRewardRatio: 1.5,
};

describe('FX Rate Service & Profit Target Engine', () => {
  it('fetches live USD/INR via fallback provider and detects staleness cleanly', async () => {
    let now = 1_700_000_000_000;
    let callIdx = 0;
    let offline = false;
    const fx = new FxRateService({
      cacheTtlMs: 60_000,
      maxStaleMs: 120_000,
      nowMs: () => now,
      fetchImpl: (async (url: string | URL | Request) => {
        if (offline) {
          return new Response('offline', { status: 503 });
        }
        callIdx += 1;
        const u = String(url);
        if (callIdx === 1 && u.includes('open.er-api.com')) {
          return new Response('upstream error', { status: 503 });
        }
        if (u.includes('frankfurter.app')) {
          return new Response(JSON.stringify({ rates: { INR: 84.75 } }), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          });
        }
        return new Response('fail', { status: 500 });
      }) as typeof fetch,
    });

    const first = await fx.getUsdToInrRate();
    expect(first.verified).toBe(true);
    expect(first.rate).toBe(84.75);
    expect(first.source).toBe('frankfurter.app');
    expect(first.isStale).toBe(false);

    // Advance past cache TTL and simulate offline failure -> stale flag turns true after maxStaleMs
    now += 200_000;
    offline = true;
    const staleQuote = await fx.getUsdToInrRate(true);
    expect(staleQuote.isStale).toBe(true);
    expect(staleQuote.verified).toBe(false);
    expect(staleQuote.warning).toContain('stale');
  });

  it('calculates ₹50 and ₹100 net profit targets accurately after fees, slippage, spread & funding', () => {
    const plan50 = calculateProfitTargetPlan({
      symbol: 'BTCUSD',
      side: 'buy',
      targetNetProfitInr: 50,
      fxQuote: VERIFIED_FX,
      product: BTC_PRODUCT,
      entryPrice: 60000,
      stopLossPrice: 59500,
      accountEquityUsd: 1000,
      availableBalanceUsd: 1000,
      currentExposureUsd: 0,
      leverage: 1,
      riskConfig: SAFE_RISK,
    });

    expect(plan50.feasible).toBe(true);
    expect(plan50.quantity).toBeGreaterThanOrEqual(1);
    expect(plan50.takeProfitPrice).toBeGreaterThan(60000);
    expect(plan50.takeProfitPrice % BTC_PRODUCT.tickSize).toBe(0);
    expect(plan50.estimatedFeesUsd).toBeGreaterThan(0);
    expect(plan50.estimatedGrossProfitUsd).toBeGreaterThan(plan50.estimatedNetProfitUsd);
    expect(plan50.estimatedNetProfitInr).toBeGreaterThanOrEqual(49.5);
    expect(plan50.riskRewardRatio).toBeGreaterThanOrEqual(SAFE_RISK.minRiskRewardRatio);

    const plan100 = calculateProfitTargetPlan({
      symbol: 'BTCUSD',
      side: 'sell',
      targetNetProfitInr: 100,
      fxQuote: VERIFIED_FX,
      product: BTC_PRODUCT,
      entryPrice: 60000,
      stopLossPrice: 60500,
      accountEquityUsd: 2000,
      availableBalanceUsd: 2000,
      currentExposureUsd: 0,
      leverage: 1,
      riskConfig: SAFE_RISK,
    });

    expect(plan100.feasible).toBe(true);
    expect(plan100.takeProfitPrice).toBeLessThan(60000);
    expect(plan100.estimatedNetProfitInr).toBeGreaterThanOrEqual(99);
  });

  it('rejects impractical micro targets (₹1) and excessive targets (₹50,000 on $1000 account)', () => {
    const tiny = calculateProfitTargetPlan({
      symbol: 'BTCUSD',
      side: 'buy',
      targetNetProfitInr: 1,
      fxQuote: VERIFIED_FX,
      product: BTC_PRODUCT,
      entryPrice: 60000,
      stopLossPrice: 59500,
      accountEquityUsd: 1000,
      availableBalanceUsd: 1000,
      currentExposureUsd: 0,
      leverage: 1,
      riskConfig: SAFE_RISK,
    });
    expect(tiny.feasible).toBe(false);
    expect(tiny.reason).toContain('Target currently unavailable under safe trading conditions');

    const huge = calculateProfitTargetPlan({
      symbol: 'BTCUSD',
      side: 'buy',
      targetNetProfitInr: 50000,
      fxQuote: VERIFIED_FX,
      product: BTC_PRODUCT,
      entryPrice: 60000,
      stopLossPrice: 59400,
      accountEquityUsd: 1000,
      availableBalanceUsd: 1000,
      currentExposureUsd: 0,
      leverage: 1,
      riskConfig: SAFE_RISK,
    });

    expect(huge.feasible).toBe(false);
    expect(huge.reason).toContain('Target currently unavailable under safe trading conditions');
    expect(huge.quantity).toBe(0);
  });

  it('rejects planning when FX rate is unverified or stale and supports inverse contracts', () => {
    const stalePlan = calculateProfitTargetPlan({
      symbol: 'BTCUSD',
      side: 'buy',
      targetNetProfitInr: 50,
      fxQuote: { ...VERIFIED_FX, verified: false, isStale: true },
      product: BTC_PRODUCT,
      entryPrice: 60000,
      stopLossPrice: 59500,
      accountEquityUsd: 1000,
      availableBalanceUsd: 1000,
      currentExposureUsd: 0,
      leverage: 1,
      riskConfig: SAFE_RISK,
    });
    expect(stalePlan.feasible).toBe(false);
    expect(stalePlan.reason).toContain('FX rate');

    const inversePnl = computeContractGrossPnlUsd({
      contractType: 'inverse_futures',
      settlingAsset: 'BTC',
      underlyingAsset: 'BTC',
      contractValue: 1,
      side: 'buy',
      quantity: 100,
      entryPrice: 50000,
      exitPrice: 55000,
    });
    expect(inversePnl).toBeGreaterThan(0);
    expect(roundToTick(60123.37, 0.5, 'up')).toBe(60123.5);
  });

  it('rejects missing, inactive, or zero contract metadata and solves inverse contract targets cleanly', () => {
    const missingMetaPlan = calculateProfitTargetPlan({
      symbol: 'BTCUSD',
      side: 'buy',
      targetNetProfitInr: 50,
      fxQuote: VERIFIED_FX,
      product: { ...BTC_PRODUCT, contractValue: 0 },
      entryPrice: 60000,
      stopLossPrice: 59500,
      accountEquityUsd: 1000,
      availableBalanceUsd: 1000,
      currentExposureUsd: 0,
      leverage: 1,
      riskConfig: SAFE_RISK,
    });
    expect(missingMetaPlan.feasible).toBe(false);
    expect(missingMetaPlan.reason).toContain('contractValue');

    const inactiveMetaPlan = calculateProfitTargetPlan({
      symbol: 'BTCUSD',
      side: 'buy',
      targetNetProfitInr: 50,
      fxQuote: VERIFIED_FX,
      product: { ...BTC_PRODUCT, state: 'settled' },
      entryPrice: 60000,
      stopLossPrice: 59500,
      accountEquityUsd: 1000,
      availableBalanceUsd: 1000,
      currentExposureUsd: 0,
      leverage: 1,
      riskConfig: SAFE_RISK,
    });
    expect(inactiveMetaPlan.feasible).toBe(false);

    const INVERSE_BTC: ProductSpec = {
      ...BTC_PRODUCT,
      symbol: 'BTCUSD_INV',
      contractType: 'inverse_futures',
      settlingAsset: 'BTC',
      contractValue: 1,
    };
    const invPlan = calculateProfitTargetPlan({
      symbol: 'BTCUSD_INV',
      side: 'buy',
      targetNetProfitInr: 50,
      fxQuote: VERIFIED_FX,
      product: INVERSE_BTC,
      entryPrice: 60000,
      stopLossPrice: 59400,
      accountEquityUsd: 2000,
      availableBalanceUsd: 2000,
      currentExposureUsd: 0,
      leverage: 1,
      riskConfig: SAFE_RISK,
    });
    expect(invPlan.feasible).toBe(true);
    expect(invPlan.isInverseContract).toBe(true);
    expect(invPlan.estimatedEntryFeeUsd).toBeGreaterThan(0);
    expect(invPlan.estimatedExitFeeUsd).toBeGreaterThan(0);
    expect(invPlan.estimatedNetProfitInr).toBeGreaterThanOrEqual(49.5);
  });
});
