import type {
  DemoPositionRecord,
  PortfolioSummary,
} from '../../shared/types/trading.ts';
import type { DurableTradingStore } from '../database/store.ts';
import type { DeltaExchangeClient } from '../exchange/exchangeClient.ts';
import type { MarketDataEngine } from '../market-data/engine.ts';
import type { SystemMonitor } from '../monitoring/logger.ts';

export class PortfolioManager {
  private readonly store: DurableTradingStore;
  private readonly exchange: DeltaExchangeClient;
  private readonly marketData: MarketDataEngine;
  private readonly monitor: SystemMonitor;
  private lastSummary: PortfolioSummary;

  constructor(params: {
    store: DurableTradingStore;
    exchange: DeltaExchangeClient;
    marketData: MarketDataEngine;
    monitor: SystemMonitor;
  }) {
    this.store = params.store;
    this.exchange = params.exchange;
    this.marketData = params.marketData;
    this.monitor = params.monitor;
    this.lastSummary = this.buildUnavailableSummary();
  }

  private buildUnavailableSummary(): PortfolioSummary {
    const orders = this.store.getState().orders;
    return {
      tradingMode: 'DEMO',
      credentialsConfigured: !this.exchange.isReadOnly(),
      source: 'read_only_unconfigured',
      totalEquity: null,
      availableBalance: null,
      usedMargin: null,
      unrealizedPnl: null,
      realizedPnl: null,
      dailyPnl: null,
      winRate: null,
      totalTrades: orders.filter((o) => o.status === 'filled').length,
      openPositionsCount: this.store.getState().positions.length,
      totalExposureUsd: 0,
      effectiveLeverage: 0,
      assetAllocations: [],
      reconciliationDiscrepancies: [],
      lastReconciledAt: null,
    };
  }

  public getSummary(): PortfolioSummary {
    return this.lastSummary;
  }

  public async reconcile(): Promise<PortfolioSummary> {
    if (this.exchange.isReadOnly()) {
      this.lastSummary = this.buildUnavailableSummary();
      return this.lastSummary;
    }

    const isBlocked =
      typeof this.exchange.account?.isAuthBlocked === 'function' &&
      this.exchange.account.isAuthBlocked();
    if (isBlocked) {
      return this.lastSummary;
    }

    const discrepancies: string[] = [];
    try {
      const [balances, exchangePositions, fills] = await Promise.all([
        this.exchange.account.fetchWalletBalances(),
        this.exchange.positions.fetchMarginedPositions(),
        this.exchange.orders.fetchFills(50).catch(() => []),
      ]);

      const localPositions = this.store.getState().positions;
      for (const exPos of exchangePositions) {
        const local = localPositions.find((p) => p.symbol === exPos.symbol);
        if (!local) {
          discrepancies.push(`Exchange position ${exPos.symbol} (${exPos.size}) missing locally; synced.`);
        } else if (Math.abs(local.size - exPos.size) > 1e-6) {
          discrepancies.push(
            `Position size discrepancy on ${exPos.symbol}: local=${local.size}, exchange=${exPos.size}; reconciled to exchange.`
          );
        }
      }

      for (const loc of localPositions) {
        if (!exchangePositions.some((p) => p.symbol === loc.symbol)) {
          discrepancies.push(`Local position ${loc.symbol} closed on exchange; removed.`);
        }
      }

      this.store.setPositions(exchangePositions);

      let totalBalance = 0;
      let availableBalance = 0;
      let usedMargin = 0;
      const allocations: PortfolioSummary['assetAllocations'] = [];

      for (const b of balances) {
        totalBalance += b.balance;
        availableBalance += b.availableBalance;
        usedMargin += b.orderMargin + b.positionMargin;
        allocations.push({
          asset: b.assetSymbol,
          balance: b.balance,
          available: b.availableBalance,
          usdValue: b.assetSymbol === 'USD' || b.assetSymbol === 'USDT' ? b.balance : null,
        });
      }

      const unrealizedPnl = exchangePositions.reduce((acc, p) => acc + p.unrealizedPnl, 0);
      const realizedPnl = exchangePositions.reduce((acc, p) => acc + p.realizedPnl, 0);
      const totalEquity = totalBalance + unrealizedPnl;

      const { computeContractNotionalUsd } = await import('../profit-target/engine.ts');
      const totalExposureUsd = exchangePositions.reduce((acc, pos) => {
        const product = this.marketData.getProduct(pos.symbol);
        if (!product || product.contractValue <= 0) {
          discrepancies.push(`Product metadata unavailable for open position ${pos.symbol}; exposure skipped.`);
          return acc;
        }
        return (
          acc +
          computeContractNotionalUsd({
            contractType: product.contractType,
            settlingAsset: product.settlingAsset,
            underlyingAsset: product.underlyingAsset,
            contractValue: product.contractValue,
            quantity: pos.size,
            price: pos.markPrice,
          })
        );
      }, 0);

      const effectiveLeverage = totalEquity > 0 ? totalExposureUsd / totalEquity : 0;

      const fillPnls = fills
        .map((f) => Number(f.realized_pnl ?? 0))
        .filter((n) => Number.isFinite(n) && n !== 0);
      const winFills = fillPnls.filter((n) => n > 0).length;
      const winRate = fillPnls.length > 0 ? (winFills / fillPnls.length) * 100 : null;

      this.lastSummary = {
        tradingMode: 'DEMO',
        credentialsConfigured: true,
        source: 'exchange_testnet',
        totalEquity: Number(totalEquity.toFixed(2)),
        availableBalance: Number(availableBalance.toFixed(2)),
        usedMargin: Number(usedMargin.toFixed(2)),
        unrealizedPnl: Number(unrealizedPnl.toFixed(2)),
        realizedPnl: Number(realizedPnl.toFixed(2)),
        dailyPnl: Number((unrealizedPnl + realizedPnl).toFixed(2)),
        winRate: winRate !== null ? Number(winRate.toFixed(2)) : null,
        totalTrades: fills.length,
        openPositionsCount: exchangePositions.length,
        totalExposureUsd: Number(totalExposureUsd.toFixed(2)),
        effectiveLeverage: Number(effectiveLeverage.toFixed(2)),
        assetAllocations: allocations,
        reconciliationDiscrepancies: discrepancies,
        lastReconciledAt: new Date().toISOString(),
      };

      this.store.recordPortfolioSnapshot(this.lastSummary);
      if (discrepancies.length > 0) {
        this.monitor.log('WARN', 'Portfolio', `Reconciled ${discrepancies.length} discrepancy(ies)`);
      }
      return this.lastSummary;
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Portfolio reconciliation error';
      if (err && typeof err === 'object' && 'category' in err) {
        const exErr = err as import('../exchange/errorHandler.ts').ExchangeApiError;
        if (exErr.category === 'AUTH_ERROR') {
          const until =
            typeof this.exchange.account?.recordAuthFailure === 'function'
              ? this.exchange.account.recordAuthFailure(exErr)
              : null;
          this.monitor.setPrivateAuthFailure({
            status: 'PRIVATE_ACCOUNT_API_DISCONNECTED',
            error: msg,
            errorCode: exErr.exchangeCode ?? exErr.category,
            outboundIp: exErr.clientIp ?? null,
            nextRetryAt: until ? new Date(until).toISOString() : null,
          });
        }
      }
      this.monitor.log('ERROR', 'Portfolio', msg);
      this.lastSummary = {
        ...this.lastSummary,
        reconciliationDiscrepancies: [msg],
      };
      return this.lastSummary;
    }
  }

  public getOpenPositions(): DemoPositionRecord[] {
    return this.store.getState().positions;
  }
}
