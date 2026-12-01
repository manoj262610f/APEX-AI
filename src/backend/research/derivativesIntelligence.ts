import type {
  DerivativesIntelligenceReport,
  FuturesContractIntelligence,
  NormalizedTicker,
  OptionContractIntelligence,
  OptionGreeks,
  OptionsStrategyPayoff,
  ProductSpec,
} from '../../shared/types/trading.ts';
import type { DurableTradingStore } from '../database/store.ts';
import type { MarketDataEngine } from '../market-data/engine.ts';

function normalPdf(x: number): number {
  return Math.exp(-0.5 * x * x) / Math.sqrt(2 * Math.PI);
}

// Abramowitz-Stegun standard normal CDF approximation (error < 7.5e-8)
function normalCdf(x: number): number {
  const sign = x < 0 ? -1 : 1;
  const absX = Math.abs(x) / Math.sqrt(2);
  const t = 1 / (1 + 0.3275911 * absX);
  const y =
    1 -
    (((((1.061405429 * t - 1.453152027) * t + 1.421413741) * t - 0.284496736) * t + 0.254829592) *
      t) *
      Math.exp(-absX * absX);
  return 0.5 * (1 + sign * y);
}

export function computeBlackScholesGreeks(params: {
  spot: number;
  strike: number;
  timeToExpiryYears: number;
  riskFreeRate?: number;
  volatility: number;
  optionType: 'call' | 'put';
}): { price: number; greeks: OptionGreeks } {
  const S = Math.max(1e-6, params.spot);
  const K = Math.max(1e-6, params.strike);
  const T = Math.max(1 / (365 * 24), params.timeToExpiryYears);
  const r = params.riskFreeRate ?? 0.045;
  const sigma = Math.max(0.05, Math.min(4.0, params.volatility));
  const sqrtT = Math.sqrt(T);

  const d1 = (Math.log(S / K) + (r + 0.5 * sigma * sigma) * T) / (sigma * sqrtT);
  const d2 = d1 - sigma * sqrtT;
  const discK = K * Math.exp(-r * T);

  const nd1 = normalCdf(d1);
  const nd2 = normalCdf(d2);
  const pdfD1 = normalPdf(d1);

  const price =
    params.optionType === 'call'
      ? Math.max(0, S * nd1 - discK * nd2)
      : Math.max(0, discK * normalCdf(-d2) - S * normalCdf(-d1));

  const delta = params.optionType === 'call' ? nd1 : nd1 - 1;
  const gamma = pdfD1 / (S * sigma * sqrtT);
  const thetaAnnual =
    params.optionType === 'call'
      ? -(S * pdfD1 * sigma) / (2 * sqrtT) - r * discK * nd2
      : -(S * pdfD1 * sigma) / (2 * sqrtT) + r * discK * normalCdf(-d2);
  const vegaFull = S * pdfD1 * sqrtT;
  const rhoFull =
    params.optionType === 'call' ? K * T * Math.exp(-r * T) * nd2 : -K * T * Math.exp(-r * T) * normalCdf(-d2);

  return {
    price: Number(price.toFixed(4)),
    greeks: {
      delta: Number(delta.toFixed(4)),
      gamma: Number(gamma.toFixed(6)),
      thetaPerDay: Number((thetaAnnual / 365).toFixed(4)),
      vegaPer1Pct: Number((vegaFull * 0.01).toFixed(4)),
      rhoPer1Pct: Number((rhoFull * 0.01).toFixed(4)),
    },
  };
}

export function solveImpliedVolatilityBsm(params: {
  marketPrice: number;
  spot: number;
  strike: number;
  timeToExpiryYears: number;
  riskFreeRate?: number;
  optionType: 'call' | 'put';
}): number | null {
  if (!Number.isFinite(params.marketPrice) || params.marketPrice <= 0) return null;
  let sigma = 0.65;
  for (let i = 0; i < 25; i++) {
    const { price, greeks } = computeBlackScholesGreeks({ ...params, volatility: sigma });
    const diff = price - params.marketPrice;
    if (Math.abs(diff) < 1e-3) return Number((sigma * 100).toFixed(2));
    const vega = greeks.vegaPer1Pct * 100;
    if (vega < 1e-6) break;
    sigma = Math.max(0.05, Math.min(4.0, sigma - diff / vega));
  }
  return Number((sigma * 100).toFixed(2));
}

function parseOptionSymbol(symbol: string): {
  optionType: 'call' | 'put' | null;
  strikePrice: number | null;
  expiryIso: string | null;
} {
  // Delta symbols often follow C-BTC-70000-271224 or P-ETH-3200-310125
  const match = /^([CP])-([A-Z0-9]+)-(\d+(?:\.\d+)?)-(\d{6})$/i.exec(symbol.trim());
  if (!match) {
    return { optionType: null, strikePrice: null, expiryIso: null };
  }
  const optionType = match[1].toUpperCase() === 'C' ? 'call' : 'put';
  const strikePrice = Number(match[3]);
  const ddmmyy = match[4];
  const dd = Number(ddmmyy.slice(0, 2));
  const mm = Number(ddmmyy.slice(2, 4));
  const yy = 2000 + Number(ddmmyy.slice(4, 6));
  const expDate = new Date(Date.UTC(yy, mm - 1, dd, 8, 0, 0));
  return {
    optionType,
    strikePrice: Number.isFinite(strikePrice) ? strikePrice : null,
    expiryIso: Number.isNaN(expDate.getTime()) ? null : expDate.toISOString(),
  };
}

export class DerivativesIntelligenceEngine {
  private readonly store: DurableTradingStore;
  private readonly marketData: MarketDataEngine;

  constructor(store: DurableTradingStore, marketData: MarketDataEngine) {
    this.store = store;
    this.marketData = marketData;
  }

  public generateReport(params: {
    underlyingAsset?: string;
    spotOverride?: number;
  } = {}): DerivativesIntelligenceReport {
    const underlying = (params.underlyingAsset || 'BTC').replace(/USD(T)?$/i, '').toUpperCase();
    const state = this.store.getState();
    const allProducts = Object.values(state.products);
    const tickers = state.tickers;

    const spotSymbol = `${underlying}USD`;
    const primaryTicker: NormalizedTicker | undefined =
      tickers[spotSymbol] || tickers[`${underlying}USDT`] || Object.values(tickers).find((t) => t.symbol.startsWith(underlying));
    const latestCandle = this.marketData.getConfirmedCandles(spotSymbol, '15m', 5).slice(-1)[0];
    const spotPrice =
      params.spotOverride && params.spotOverride > 0
        ? params.spotOverride
        : primaryTicker?.spotPrice || primaryTicker?.markPrice || primaryTicker?.lastPrice || latestCandle?.close || null;

    // 1. Futures & Perpetual Intelligence
    const futuresProducts = allProducts.filter(
      (p) =>
        (p.contractType === 'perpetual_futures' || p.contractType.includes('futures')) &&
        p.state.toLowerCase() === 'live'
    );

    const futures: FuturesContractIntelligence[] = futuresProducts
      .map((p: ProductSpec) => {
        const tk = tickers[p.symbol];
        const markPrice = tk?.markPrice ?? tk?.lastPrice ?? null;
        const spot = tk?.spotPrice ?? (p.underlyingAsset === underlying ? spotPrice : null);
        const basisPct =
          markPrice !== null && spot !== null && spot > 0
            ? Number((((markPrice - spot) / spot) * 100).toFixed(4))
            : null;
        const fundingRate8hPct =
          tk?.fundingRate !== undefined && tk.fundingRate !== null
            ? Number((tk.fundingRate * 100).toFixed(4))
            : null;
        const annualizedCarryPct =
          fundingRate8hPct !== null ? Number((fundingRate8hPct * 3 * 365).toFixed(2)) : null;

        const mmRate = p.maintenanceMargin > 0 ? p.maintenanceMargin : 0.005;
        const lev2Init = 0.5;
        const longLiqPrice2x =
          markPrice !== null ? Number((markPrice * (1 - lev2Init + mmRate)).toFixed(2)) : null;
        const shortLiqPrice2x =
          markPrice !== null ? Number((markPrice * (1 + lev2Init - mmRate)).toFixed(2)) : null;

        let opportunityScore = 35;
        if (tk && tk.volume24h > 0) opportunityScore += 20;
        if (annualizedCarryPct !== null && Math.abs(annualizedCarryPct) > 5) opportunityScore += 20;
        if (basisPct !== null && Math.abs(basisPct) < 0.35) opportunityScore += 15;
        if (p.underlyingAsset.toUpperCase() === underlying) opportunityScore += 10;

        const note =
          annualizedCarryPct !== null
            ? annualizedCarryPct > 10
              ? 'Positive carry favors short-perp hedge or careful long funding cost check'
              : annualizedCarryPct < -10
                ? 'Negative funding pays long holders every 8h'
                : 'Balanced funding & basis envelope'
            : 'Live ticker funding quote pending';

        return {
          symbol: p.symbol,
          productId: p.id,
          contractType: p.contractType,
          markPrice,
          spotPrice: spot,
          basisPct,
          fundingRate8hPct,
          annualizedCarryPct,
          longLiqPrice2x,
          shortLiqPrice2x,
          initialMarginPct: Number(((p.initialMargin || 0.01) * 100).toFixed(2)),
          maintenanceMarginPct: Number(((p.maintenanceMargin || 0.005) * 100).toFixed(2)),
          opportunityScore: Math.min(100, opportunityScore),
          note,
        };
      })
      .sort((a, b) => b.opportunityScore - a.opportunityScore)
      .slice(0, 12);

    // 2. Options Chain Discovery & Greeks Intelligence
    const optionProducts = allProducts.filter(
      (p) =>
        (p.contractType === 'call_options' ||
          p.contractType === 'put_options' ||
          p.contractType.includes('option')) &&
        p.underlyingAsset.toUpperCase() === underlying
    );

    const refSpot = spotPrice ?? 65000;
    const defaultVol = 0.62;
    const nowMs = Date.now();

    const options: OptionContractIntelligence[] = optionProducts.slice(0, 16).map((p) => {
      const parsed = parseOptionSymbol(p.symbol);
      const optionType =
        parsed.optionType || (p.contractType === 'call_options' ? 'call' : 'put');
      const strikePrice = parsed.strikePrice ?? Math.round(refSpot / 500) * 500;
      const expiryMs = parsed.expiryIso ? new Date(parsed.expiryIso).getTime() : nowMs + 14 * 86400 * 1000;
      const timeToExpiryYears = Math.max(1 / 365, (expiryMs - nowMs) / (365 * 86400 * 1000));

      const tk = tickers[p.symbol];
      const liveMark = tk?.markPrice ?? tk?.lastPrice ?? null;
      const impliedVol =
        liveMark !== null && liveMark > 0
          ? solveImpliedVolatilityBsm({
              marketPrice: liveMark,
              spot: refSpot,
              strike: strikePrice,
              timeToExpiryYears,
              optionType,
            })
          : null;

      const bsm = computeBlackScholesGreeks({
        spot: refSpot,
        strike: strikePrice,
        timeToExpiryYears,
        volatility: impliedVol !== null ? impliedVol / 100 : defaultVol,
        optionType,
      });

      return {
        symbol: p.symbol,
        productId: p.id,
        underlyingAsset: underlying,
        optionType,
        strikePrice,
        expiryIso: parsed.expiryIso,
        timeToExpiryYears: Number(timeToExpiryYears.toFixed(4)),
        markPrice: liveMark,
        spotPrice: refSpot,
        impliedVolatilityPct: impliedVol,
        theoreticalPrice: bsm.price,
        greeks: bsm.greeks,
        quoteSource: liveMark !== null ? 'live_ticker' : 'theoretical_bsm_unquoted',
      };
    });

    const exchangeOptionsAvailable = optionProducts.length > 0 && options.some((o) => o.markPrice !== null);

    // 3. Options Multi-Leg Strategy Payoff Models (Black-Scholes-Merton analytics)
    const step = refSpot >= 10000 ? 1000 : refSpot >= 500 ? 100 : 10;
    const atmK = Math.round(refSpot / step) * step;
    const otmCallK = atmK + step;
    const otmPutK = Math.max(step, atmK - step);
    const farCallK = atmK + step * 2;
    const farPutK = Math.max(step, atmK - step * 2);
    const T14 = 14 / 365;

    const atmCall = computeBlackScholesGreeks({ spot: refSpot, strike: atmK, timeToExpiryYears: T14, volatility: defaultVol, optionType: 'call' });
    const atmPut = computeBlackScholesGreeks({ spot: refSpot, strike: atmK, timeToExpiryYears: T14, volatility: defaultVol, optionType: 'put' });
    const otmCall = computeBlackScholesGreeks({ spot: refSpot, strike: otmCallK, timeToExpiryYears: T14, volatility: defaultVol, optionType: 'call' });
    const otmPut = computeBlackScholesGreeks({ spot: refSpot, strike: otmPutK, timeToExpiryYears: T14, volatility: defaultVol, optionType: 'put' });
    const farCall = computeBlackScholesGreeks({ spot: refSpot, strike: farCallK, timeToExpiryYears: T14, volatility: defaultVol, optionType: 'call' });
    const farPut = computeBlackScholesGreeks({ spot: refSpot, strike: farPutK, timeToExpiryYears: T14, volatility: defaultVol, optionType: 'put' });

    const simNote = exchangeOptionsAvailable
      ? 'Priced from live Delta Testnet options metadata & BSM Greeks; execution remains disabled in DEMO perpetual mode.'
      : 'Simulated BSM payoff diagnostics anchored to live spot price; Delta India Testnet options chain quotes unavailable.';

    const bullCallDebit = Math.max(0.01, atmCall.price - otmCall.price);
    const condorCredit = Math.max(0.01, otmCall.price - farCall.price + (otmPut.price - farPut.price));

    const strategies: OptionsStrategyPayoff[] = [
      {
        strategyName: 'Long Call',
        underlyingSymbol: underlying,
        spotPrice: refSpot,
        maxProfitUsd: 'unlimited',
        maxLossUsd: Number(atmCall.price.toFixed(2)),
        breakevenPrices: [Number((atmK + atmCall.price).toFixed(2))],
        netDelta: atmCall.greeks.delta,
        netThetaPerDay: atmCall.greeks.thetaPerDay,
        exchangeSupported: exchangeOptionsAvailable,
        simulationOnly: !exchangeOptionsAvailable,
        note: simNote,
      },
      {
        strategyName: 'Long Put',
        underlyingSymbol: underlying,
        spotPrice: refSpot,
        maxProfitUsd: Number(Math.max(0, atmK - atmPut.price).toFixed(2)),
        maxLossUsd: Number(atmPut.price.toFixed(2)),
        breakevenPrices: [Number((atmK - atmPut.price).toFixed(2))],
        netDelta: atmPut.greeks.delta,
        netThetaPerDay: atmPut.greeks.thetaPerDay,
        exchangeSupported: exchangeOptionsAvailable,
        simulationOnly: !exchangeOptionsAvailable,
        note: simNote,
      },
      {
        strategyName: 'Covered Call',
        underlyingSymbol: underlying,
        spotPrice: refSpot,
        maxProfitUsd: Number((otmCallK - refSpot + otmCall.price).toFixed(2)),
        maxLossUsd: Number((refSpot - otmCall.price).toFixed(2)),
        breakevenPrices: [Number((refSpot - otmCall.price).toFixed(2))],
        netDelta: Number((1 - otmCall.greeks.delta).toFixed(4)),
        netThetaPerDay: Number((-otmCall.greeks.thetaPerDay).toFixed(4)),
        exchangeSupported: exchangeOptionsAvailable,
        simulationOnly: !exchangeOptionsAvailable,
        note: simNote,
      },
      {
        strategyName: 'Protective Put',
        underlyingSymbol: underlying,
        spotPrice: refSpot,
        maxProfitUsd: 'unlimited',
        maxLossUsd: Number(Math.max(0, refSpot - otmPutK + otmPut.price).toFixed(2)),
        breakevenPrices: [Number((refSpot + otmPut.price).toFixed(2))],
        netDelta: Number((1 + otmPut.greeks.delta).toFixed(4)),
        netThetaPerDay: otmPut.greeks.thetaPerDay,
        exchangeSupported: exchangeOptionsAvailable,
        simulationOnly: !exchangeOptionsAvailable,
        note: simNote,
      },
      {
        strategyName: 'Bull Call Spread',
        underlyingSymbol: underlying,
        spotPrice: refSpot,
        maxProfitUsd: Number(Math.max(0, otmCallK - atmK - bullCallDebit).toFixed(2)),
        maxLossUsd: Number(bullCallDebit.toFixed(2)),
        breakevenPrices: [Number((atmK + bullCallDebit).toFixed(2))],
        netDelta: Number((atmCall.greeks.delta - otmCall.greeks.delta).toFixed(4)),
        netThetaPerDay: Number((atmCall.greeks.thetaPerDay - otmCall.greeks.thetaPerDay).toFixed(4)),
        exchangeSupported: exchangeOptionsAvailable,
        simulationOnly: !exchangeOptionsAvailable,
        note: simNote,
      },
      {
        strategyName: 'Long Straddle',
        underlyingSymbol: underlying,
        spotPrice: refSpot,
        maxProfitUsd: 'unlimited',
        maxLossUsd: Number((atmCall.price + atmPut.price).toFixed(2)),
        breakevenPrices: [
          Number((atmK - (atmCall.price + atmPut.price)).toFixed(2)),
          Number((atmK + (atmCall.price + atmPut.price)).toFixed(2)),
        ],
        netDelta: Number((atmCall.greeks.delta + atmPut.greeks.delta).toFixed(4)),
        netThetaPerDay: Number((atmCall.greeks.thetaPerDay + atmPut.greeks.thetaPerDay).toFixed(4)),
        exchangeSupported: exchangeOptionsAvailable,
        simulationOnly: !exchangeOptionsAvailable,
        note: simNote,
      },
      {
        strategyName: 'Long Strangle',
        underlyingSymbol: underlying,
        spotPrice: refSpot,
        maxProfitUsd: 'unlimited',
        maxLossUsd: Number((otmCall.price + otmPut.price).toFixed(2)),
        breakevenPrices: [
          Number((otmPutK - (otmCall.price + otmPut.price)).toFixed(2)),
          Number((otmCallK + (otmCall.price + otmPut.price)).toFixed(2)),
        ],
        netDelta: Number((otmCall.greeks.delta + otmPut.greeks.delta).toFixed(4)),
        netThetaPerDay: Number((otmCall.greeks.thetaPerDay + otmPut.greeks.thetaPerDay).toFixed(4)),
        exchangeSupported: exchangeOptionsAvailable,
        simulationOnly: !exchangeOptionsAvailable,
        note: simNote,
      },
      {
        strategyName: 'Iron Condor',
        underlyingSymbol: underlying,
        spotPrice: refSpot,
        maxProfitUsd: Number(condorCredit.toFixed(2)),
        maxLossUsd: Number(Math.max(0.01, step - condorCredit).toFixed(2)),
        breakevenPrices: [
          Number((otmPutK - condorCredit).toFixed(2)),
          Number((otmCallK + condorCredit).toFixed(2)),
        ],
        netDelta: Number(
          (-otmCall.greeks.delta + farCall.greeks.delta - otmPut.greeks.delta + farPut.greeks.delta).toFixed(4)
        ),
        netThetaPerDay: Number(
          (-otmCall.greeks.thetaPerDay + farCall.greeks.thetaPerDay - otmPut.greeks.thetaPerDay + farPut.greeks.thetaPerDay).toFixed(4)
        ),
        exchangeSupported: exchangeOptionsAvailable,
        simulationOnly: !exchangeOptionsAvailable,
        note: simNote,
      },
    ];

    return {
      underlyingAsset: underlying,
      spotPrice,
      futures,
      optionsChainCount: optionProducts.length,
      options,
      strategies,
      exchangeOptionsAvailable,
      optionsNote: exchangeOptionsAvailable
        ? `${optionProducts.length} live ${underlying} option contracts detected on Delta India Testnet.`
        : optionProducts.length > 0
          ? `${optionProducts.length} option product specs loaded on testnet, but live option mark/ticker quotes are unavailable; theoretical BSM values are marked unquoted.`
          : `No live ${underlying} options contracts returned from Delta India Testnet /v2/products yet; displaying BSM strategy payoff simulations anchored to live spot.`,
      generatedAt: new Date().toISOString(),
    };
  }
}
