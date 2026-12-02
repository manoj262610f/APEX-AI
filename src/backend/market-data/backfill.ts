import { TIMEFRAME_SECONDS, type Timeframe } from '../../shared/constants/trading.ts';
import type { DurableTradingStore } from '../database/store.ts';
import type { DeltaMarketDataClient } from '../exchange/marketDataClient.ts';
import { classifyUnknownError } from '../exchange/errorHandler.ts';
import type { SystemMonitor } from '../monitoring/logger.ts';
import { detectMissingCandleIntervals, type MarketDataEngine } from './engine.ts';

export interface BackfillResult {
  symbol: string;
  timeframe: Timeframe;
  fetched: number;
  inserted: number;
  revised: number;
  duplicatesRejected: number;
  remainingMissingCount: number;
  incomplete: boolean;
  rateLimited?: boolean;
  error?: string;
}

export class HistoricalBackfillService {
  private readonly marketDataClient: DeltaMarketDataClient;
  private readonly marketDataEngine: MarketDataEngine;
  private readonly store: DurableTradingStore;
  private readonly monitor: SystemMonitor;

  constructor(params: {
    marketDataClient: DeltaMarketDataClient;
    marketDataEngine: MarketDataEngine;
    store: DurableTradingStore;
    monitor: SystemMonitor;
  }) {
    this.marketDataClient = params.marketDataClient;
    this.marketDataEngine = params.marketDataEngine;
    this.store = params.store;
    this.monitor = params.monitor;
  }

  public async backfillSeries(
    symbol: string,
    timeframe: Timeframe,
    barsRequested = 500
  ): Promise<BackfillResult> {
    const upper = symbol.toUpperCase();
    const stepSec = TIMEFRAME_SECONDS[timeframe];
    const nowSec = Math.floor(Date.now() / 1000);
    const endSec = nowSec - (nowSec % stepSec);
    const totalNeededBars = Math.min(Math.max(barsRequested, 50), 2000);
    const startSec = endSec - totalNeededBars * stepSec;

    // Bounded batch size respecting Delta Exchange history limit (max 1500 per batch)
    const batchBars = 500;
    let cursorStart = startSec;
    let totalFetched = 0;
    let totalInserted = 0;
    let totalRevised = 0;
    let totalDuplicates = 0;
    const batchErrors: string[] = [];
    let rateLimited = false;

    this.monitor.setPendingRecoveryJobs(this.monitor.getStatus().pendingRecoveryJobs + 1);

    try {
      while (cursorStart < endSec) {
        const cursorEnd = Math.min(endSec, cursorStart + batchBars * stepSec);
        let abortSeries = false;

        // Retry at most once locally for generic direct client timeouts; never stack retries on RATE_LIMIT / UNAVAILABLE already handled by DeltaRestClient
        for (let attempt = 0; attempt < 2; attempt++) {
          try {
            const candles = await this.marketDataClient.fetchHistoricalCandles({
              symbol: upper,
              timeframe,
              startSeconds: cursorStart,
              endSeconds: cursorEnd,
            });
            totalFetched += candles.length;
            const res = this.marketDataEngine.ingestHistoricalCandles(upper, timeframe, candles);
            totalInserted += res.inserted;
            totalRevised += res.revised;
            totalDuplicates += res.duplicatesRejected;
            break;
          } catch (err) {
            const classified = classifyUnknownError(err);
            const isBreakerOrLimit =
              classified.category === 'RATE_LIMIT' ||
              /circuit breaker/i.test(classified.message);

            if (isBreakerOrLimit) {
              rateLimited = true;
              batchErrors.push(classified.message);
              abortSeries = true;
              break;
            }

            if (!classified.retryable || attempt === 1 || classified.category === 'UNAVAILABLE') {
              batchErrors.push(classified.message);
              if (classified.statusCode === 400 || classified.statusCode === 404) {
                abortSeries = true;
              }
              break;
            }
            await new Promise((r) => setTimeout(r, 350));
          }
        }

        if (abortSeries) {
          break;
        }

        cursorStart = cursorEnd + stepSec;
        // Polite rate-limit pause between batches
        if (cursorStart < endSec) {
          await new Promise((r) => setTimeout(r, 220));
        }
      }

      const persisted = this.marketDataEngine.getCandles(upper, timeframe, totalNeededBars);
      const remainingMissing = detectMissingCandleIntervals(persisted, timeframe);
      const incomplete = batchErrors.length > 0 || persisted.length === 0;
      const errorMsg = batchErrors.length > 0 ? batchErrors.join('; ') : undefined;

      const key = this.store.getCandleSeriesKey(upper, timeframe);
      this.store.getState().backfillStatus[key] = {
        key,
        symbol: upper,
        timeframe,
        lastBackfillAt: new Date().toISOString(),
        candlesInserted: totalInserted,
        missingIntervals: remainingMissing,
        incomplete,
        error: errorMsg,
      };
      this.store.scheduleSave();

      if (!incomplete) {
        this.monitor.markSuccessfulBackfill();
        this.monitor.setRestApiStatus('healthy');
        this.monitor.log(
          'INFO',
          'Backfill',
          `Backfilled ${upper} (${timeframe}): fetched=${totalFetched}, inserted=${totalInserted}, gaps=${remainingMissing.length}`
        );
      } else {
        this.monitor.log(
          'WARN',
          'Backfill',
          `Incomplete backfill for ${upper} (${timeframe}): ${errorMsg || 'no candles returned'}`
        );
      }

      return {
        symbol: upper,
        timeframe,
        fetched: totalFetched,
        inserted: totalInserted,
        revised: totalRevised,
        duplicatesRejected: totalDuplicates,
        remainingMissingCount: remainingMissing.length,
        incomplete,
        rateLimited,
        error: errorMsg,
      };
    } finally {
      this.monitor.setPendingRecoveryJobs(
        Math.max(0, this.monitor.getStatus().pendingRecoveryJobs - 1)
      );
    }
  }
}
