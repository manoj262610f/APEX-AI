import crypto from 'crypto';
import type {
  DemoOrderRecord,
  ExecutionQualityRecord,
  ProfitTargetPlan,
  RiskEvaluationResult,
} from '../../shared/types/trading.ts';
import { TRADING_MODE } from '../../shared/constants/trading.ts';
import type { DurableTradingStore } from '../database/store.ts';
import type { DeltaExchangeClient } from '../exchange/exchangeClient.ts';
import { computeIndicatorSeriesCached } from '../indicators/cachedIndicators.ts';
import type { MarketDataEngine } from '../market-data/engine.ts';
import { defaultLatencyProfiler } from '../monitoring/latencyProfiler.ts';
import type { SystemMonitor } from '../monitoring/logger.ts';
import type { PortfolioManager } from '../portfolio/manager.ts';
import { computeContractNotionalUsd } from '../profit-target/engine.ts';
import type { RiskEngine } from '../risk/engine.ts';

export interface SubmitDemoOrderRequest {
  clientOrderId: string;
  symbol: string;
  side: 'buy' | 'sell';
  orderType: 'market_order' | 'limit_order';
  size: number;
  limitPrice?: number;
  stopLoss: number;
  takeProfit: number;
  leverage: number;
  strategyId?: string;
  reduceOnly?: boolean;
  autonomousMode?: boolean;
  profitTargetPlan?: ProfitTargetPlan | null;
  sessionDailyPnlUsd?: number | null;
  waitForTerminalMs?: number;
  cancelOnTimeout?: boolean;
  expectedPrice?: number;
  signalGeneratedAt?: string;
  signalExpiresAt?: string;
  maxPriceDriftPct?: number;
}

export interface SubmitDemoOrderResult {
  order: DemoOrderRecord | null;
  riskEvaluation: RiskEvaluationResult;
  executionQuality?: ExecutionQualityRecord;
}

export interface ClosePositionResult {
  order: DemoOrderRecord;
  exitPrice: number;
  filledSize: number;
  feesUsd: number;
  realizedPnlFromExchangeUsd: number | null;
  executionQuality?: ExecutionQualityRecord;
}

export class DemoExecutionEngine {
  private readonly store: DurableTradingStore;
  private readonly exchange: DeltaExchangeClient;
  private readonly marketData: MarketDataEngine;
  private readonly riskEngine: RiskEngine;
  private readonly portfolio: PortfolioManager;
  private readonly monitor: SystemMonitor;

  constructor(params: {
    store: DurableTradingStore;
    exchange: DeltaExchangeClient;
    marketData: MarketDataEngine;
    riskEngine: RiskEngine;
    portfolio: PortfolioManager;
    monitor: SystemMonitor;
  }) {
    this.store = params.store;
    this.exchange = params.exchange;
    this.marketData = params.marketData;
    this.riskEngine = params.riskEngine;
    this.portfolio = params.portfolio;
    this.monitor = params.monitor;
  }

  private logStage(clientOrderId: string, stage: string, detail: string): void {
    this.store.addExecutionLog({
      id: `exe_${crypto.randomUUID()}`,
      clientOrderId,
      stage,
      detail,
      createdAt: new Date().toISOString(),
    });
  }

  private checkOrderExecutionAllowed(): boolean {
    if (this.exchange.isReadOnly()) return false;
    return typeof (this.exchange as { isOrderExecutionEnabled?: () => boolean }).isOrderExecutionEnabled === 'function'
      ? this.exchange.isOrderExecutionEnabled()
      : true;
  }

  private async reconcileAmbiguousOrder(clientOrderId: string): Promise<DemoOrderRecord | null> {
    try {
      const [openOrders, historyOrders] = await Promise.all([
        this.exchange.orders.fetchOpenOrders().catch(() => []),
        this.exchange.orders.fetchOrderHistory(40).catch(() => []),
      ]);
      const match = [...openOrders, ...historyOrders].find(
        (o) => o.clientOrderId === clientOrderId || o.id === clientOrderId
      );
      if (match) {
        this.store.upsertOrder(match);
        return match;
      }
    } catch {
      // ignore reconciliation lookup failure
    }
    return null;
  }

  public async verifyOrderUntilTerminal(
    order: DemoOrderRecord,
    maxWaitMs = 4000,
    cancelOnTimeout = false
  ): Promise<DemoOrderRecord> {
    let current = order;
    if (
      current.status === 'filled' ||
      current.status === 'cancelled' ||
      current.status === 'rejected'
    ) {
      return current;
    }

    const deadline = Date.now() + Math.max(0, maxWaitMs);
    const lookupId = current.exchangeOrderId || current.id;

    while (Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 350));
      let refreshed: DemoOrderRecord | null = null;
      if (typeof this.exchange.orders.fetchOrderById === 'function' && lookupId) {
        refreshed = await this.exchange.orders.fetchOrderById(lookupId).catch(() => null);
      }
      if (!refreshed) {
        refreshed = await this.reconcileAmbiguousOrder(current.clientOrderId);
      }
      if (refreshed) {
        current = {
          ...current,
          ...refreshed,
          stopLoss: current.stopLoss,
          takeProfit: current.takeProfit,
          strategyId: current.strategyId,
        };
        this.store.upsertOrder(current);
        if (
          current.status === 'filled' ||
          current.status === 'cancelled' ||
          current.status === 'rejected'
        ) {
          return current;
        }
      }
    }

    if (
      cancelOnTimeout &&
      (current.status === 'open' || current.status === 'partially_filled' || current.status === 'pending') &&
      current.productId &&
      current.exchangeOrderId
    ) {
      try {
        const cancelled = await this.exchange.orders.cancelOrder(current.exchangeOrderId, current.productId);
        if (cancelled) {
          current = {
            ...current,
            ...cancelled,
            status: cancelled.filledSize > 0 && cancelled.filledSize >= current.size ? 'filled' : cancelled.status || 'cancelled',
            updatedAt: new Date().toISOString(),
          };
          this.store.upsertOrder(current);
          this.logStage(
            current.clientOrderId,
            'TIMEOUT_CANCELLED',
            `Cancelled unfilled order remainder after ${maxWaitMs}ms (filled=${current.filledSize}/${current.size})`
          );
        }
      } catch (err) {
        this.logStage(
          current.clientOrderId,
          'CANCEL_CHECK_WARN',
          err instanceof Error ? err.message : 'Timeout cancel check failed'
        );
      }
    }

    return current;
  }

  public async submitDemoOrder(req: SubmitDemoOrderRequest): Promise<SubmitDemoOrderResult> {
    const symbol = req.symbol.toUpperCase();

    // Idempotency: reject duplicate clientOrderId immediately
    const duplicate = this.store.findOrderByClientId(req.clientOrderId);
    if (duplicate) {
      throw new Error(`Duplicate clientOrderId (${req.clientOrderId}) already exists with status ${duplicate.status}.`);
    }

    const submitStartMs = performance.now();
    const signalGenMs = req.signalGeneratedAt ? new Date(req.signalGeneratedAt).getTime() : submitStartMs;
    const ticker = this.marketData.getTicker(symbol);
    const orderBook = this.marketData.getOrderBook(symbol);
    const orderBookDepth = this.marketData.getOrderBookDepth(symbol);
    const product = this.marketData.getProduct(symbol);
    const expectedPrice =
      req.expectedPrice && req.expectedPrice > 0
        ? req.expectedPrice
        : req.limitPrice && req.limitPrice > 0
          ? req.limitPrice
          : ticker?.markPrice ?? ticker?.lastPrice ?? 0;

    // Stale-signal & price-drift invalidation prior to order submission
    if (req.signalExpiresAt) {
      const expMs = new Date(req.signalExpiresAt).getTime();
      if (Number.isFinite(expMs) && Date.now() > expMs) {
        const msg = `Signal expired before execution (${req.signalExpiresAt}).`;
        this.logStage(req.clientOrderId, 'STALE_SIGNAL_REJECTED', msg);
        this.store.addExecutionQualityRecord({
          id: `eq_${crypto.randomUUID()}`,
          clientOrderId: req.clientOrderId,
          symbol,
          side: req.side,
          orderType: req.orderType,
          purpose: 'entry',
          expectedPrice,
          actualFillPrice: 0,
          requestedSize: req.size,
          filledSize: 0,
          fillRatio: 0,
          spreadAtSignalPct: orderBook?.spreadPct ?? null,
          slippageBps: 0,
          implementationShortfallBps: 0,
          feesPaidUsd: 0,
          signalToSubmitMs: Math.max(0, Math.round(Date.now() - signalGenMs)),
          submitToAckMs: 0,
          ackToFillMs: 0,
          totalExecutionMs: 0,
          status: 'rejected',
          cancelledOnTimeout: false,
          staleRejected: true,
          timestamp: new Date().toISOString(),
        });
        throw new Error(msg);
      }
    }

    const livePriceNow = ticker?.markPrice ?? ticker?.lastPrice ?? 0;
    const maxDriftPct = req.maxPriceDriftPct ?? 0.45;
    if (req.expectedPrice && req.expectedPrice > 0 && livePriceNow > 0) {
      const driftPct = Math.abs((livePriceNow - req.expectedPrice) / req.expectedPrice) * 100;
      if (driftPct > maxDriftPct) {
        const msg = `Signal invalidated by price drift (${driftPct.toFixed(3)}% > ${maxDriftPct}% limit).`;
        this.logStage(req.clientOrderId, 'STALE_SIGNAL_REJECTED', msg);
        this.store.addExecutionQualityRecord({
          id: `eq_${crypto.randomUUID()}`,
          clientOrderId: req.clientOrderId,
          symbol,
          side: req.side,
          orderType: req.orderType,
          purpose: 'entry',
          expectedPrice: req.expectedPrice,
          actualFillPrice: livePriceNow,
          requestedSize: req.size,
          filledSize: 0,
          fillRatio: 0,
          spreadAtSignalPct: orderBook?.spreadPct ?? null,
          slippageBps: Number((driftPct * 100).toFixed(2)),
          implementationShortfallBps: Number((driftPct * 100).toFixed(2)),
          feesPaidUsd: 0,
          signalToSubmitMs: Math.max(0, Math.round(Date.now() - signalGenMs)),
          submitToAckMs: 0,
          ackToFillMs: 0,
          totalExecutionMs: 0,
          status: 'rejected',
          cancelledOnTimeout: false,
          staleRejected: true,
          timestamp: new Date().toISOString(),
        });
        throw new Error(msg);
      }
    }

    const portfolioSummary = await this.portfolio.reconcile();
    const monitorStatus = this.monitor.getStatus();

    const candles = this.marketData.getCandles(symbol, '15m', 60);
    const indicators = candles.length > 0 ? computeIndicatorSeriesCached(symbol, '15m', candles) : [];
    const lastInd = indicators.length > 0 ? indicators[indicators.length - 1] : null;
    const volatilityAtrPct =
      lastInd?.atr14 && lastInd.close > 0 ? (lastInd.atr14 / lastInd.close) * 100 : null;

    let consecutiveLosses = 0;
    if (!this.exchange.isReadOnly()) {
      const fills = await this.exchange.orders.fetchFills(30).catch(() => []);
      for (const fill of fills) {
        const pnl = Number(fill.realized_pnl ?? 0);
        if (!Number.isFinite(pnl) || pnl === 0) continue;
        if (pnl < 0) consecutiveLosses += 1;
        else break;
      }
    }

    const riskStart = performance.now();
    const riskEvaluation = this.riskEngine.evaluateOrder({
      tradingMode: TRADING_MODE,
      clientOrderId: req.clientOrderId,
      symbol,
      side: req.side,
      orderType: req.orderType,
      requestedSize: req.size,
      limitPrice: req.limitPrice,
      stopLoss: req.stopLoss,
      takeProfit: req.takeProfit,
      leverage: req.leverage,
      exchangeRestHealthy: monitorStatus.restApiStatus === 'healthy',
      dataIsStale: this.marketData.isSymbolDataStale(symbol, this.riskEngine.getConfig().maxDataStalenessMs),
      ticker,
      orderBook,
      orderBookDepth,
      product,
      portfolio: portfolioSummary,
      peakEquityUsd: this.store.getState().peakEquityUsd,
      openPositions: this.portfolio.getOpenPositions(),
      existingOrders: this.store.getState().orders,
      volatilityAtrPct,
      consecutiveLosses,
      autonomousMode: req.autonomousMode,
      profitTargetPlan: req.profitTargetPlan,
      sessionDailyPnlUsd: req.sessionDailyPnlUsd,
    });
    defaultLatencyProfiler.record('risk_check_ms', performance.now() - riskStart);

    if (!riskEvaluation.approved) {
      this.logStage(req.clientOrderId, 'RISK_REJECTED', riskEvaluation.reason);
      return { order: null, riskEvaluation };
    }

    if (this.exchange.isReadOnly() || !product) {
      this.logStage(req.clientOrderId, 'READ_ONLY_BLOCKED', 'Testnet API credentials not configured.');
      return { order: null, riskEvaluation };
    }

    if (!this.checkOrderExecutionAllowed()) {
      this.logStage(
        req.clientOrderId,
        'READ_ONLY_ORDER_LOCKED',
        'Order placement is disabled while Delta DEMO account is in read-only mode.'
      );
      return { order: null, riskEvaluation };
    }

    const pendingRecord: DemoOrderRecord = {
      id: req.clientOrderId,
      clientOrderId: req.clientOrderId,
      productId: product.id,
      symbol,
      side: req.side,
      orderType: req.orderType,
      size: req.size,
      filledSize: 0,
      limitPrice: req.limitPrice,
      stopLoss: req.stopLoss,
      takeProfit: req.takeProfit,
      status: 'pending',
      tradingMode: 'DEMO',
      strategyId: req.strategyId,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    };
    this.store.upsertOrder(pendingRecord);
    this.logStage(req.clientOrderId, 'SUBMITTING', `Sending ${req.orderType} to Delta Testnet`);

    try {
      const submitCallStart = performance.now();
      await this.exchange.positions.changeLeverage(product.id, req.leverage).catch(() => undefined);
      const exchangeOrder = await this.exchange.orders.placeDemoOrder({
        productId: product.id,
        symbol,
        side: req.side,
        orderType: req.orderType,
        size: req.size,
        limitPrice: req.limitPrice,
        clientOrderId: req.clientOrderId,
        reduceOnly: req.reduceOnly,
      });
      const ackMs = performance.now() - submitCallStart;
      defaultLatencyProfiler.record('order_submit_ms', ackMs);
      defaultLatencyProfiler.record('order_ack_ms', ackMs);

      let merged: DemoOrderRecord = {
        ...pendingRecord,
        ...exchangeOrder,
        stopLoss: req.stopLoss,
        takeProfit: req.takeProfit,
        strategyId: req.strategyId,
      };
      this.store.upsertOrder(merged);

      const fillWaitStart = performance.now();
      if (req.waitForTerminalMs && req.waitForTerminalMs > 0) {
        merged = await this.verifyOrderUntilTerminal(
          merged,
          req.waitForTerminalMs,
          Boolean(req.cancelOnTimeout)
        );
      }
      const fillWaitMs = performance.now() - fillWaitStart;
      defaultLatencyProfiler.record('fill_ms', ackMs + fillWaitMs);

      const actualFill = merged.avgFillPrice || expectedPrice;
      const slipDir = req.side === 'buy' ? 1 : -1;
      const rawSlipBps =
        expectedPrice > 0 && actualFill > 0
          ? ((actualFill - expectedPrice) / expectedPrice) * 10000 * slipDir
          : 0;
      const fillNotional =
        actualFill > 0 && product.contractValue > 0
          ? computeContractNotionalUsd({
              contractType: product.contractType,
              settlingAsset: product.settlingAsset,
              underlyingAsset: product.underlyingAsset,
              contractValue: product.contractValue,
              quantity: merged.filledSize || req.size,
              price: actualFill,
            })
          : 0;
      const feeRate = req.orderType === 'limit_order' ? product.makerFeeRate : product.takerFeeRate;
      const estEntryFees = Number((fillNotional * feeRate).toFixed(6));
      const executionQuality: ExecutionQualityRecord = {
        id: `eq_${crypto.randomUUID()}`,
        clientOrderId: req.clientOrderId,
        symbol,
        side: req.side,
        orderType: req.orderType,
        purpose: 'entry',
        expectedPrice,
        actualFillPrice: actualFill,
        requestedSize: req.size,
        filledSize: merged.filledSize,
        fillRatio: req.size > 0 ? Number((merged.filledSize / req.size).toFixed(4)) : 0,
        spreadAtSignalPct: orderBook?.spreadPct ?? null,
        slippageBps: Number(rawSlipBps.toFixed(2)),
        implementationShortfallBps: Number((rawSlipBps + feeRate * 10000).toFixed(2)),
        feesPaidUsd: estEntryFees,
        signalToSubmitMs: Math.max(0, Math.round(Date.now() - signalGenMs)),
        submitToAckMs: Number(ackMs.toFixed(2)),
        ackToFillMs: Number(fillWaitMs.toFixed(2)),
        totalExecutionMs: Number((performance.now() - submitStartMs).toFixed(2)),
        status: merged.status,
        cancelledOnTimeout: merged.status === 'cancelled' && merged.filledSize < req.size,
        staleRejected: false,
        timestamp: new Date().toISOString(),
      };
      this.store.addExecutionQualityRecord(executionQuality);

      this.logStage(
        req.clientOrderId,
        'EXCHANGE_ACK',
        `Order ${merged.exchangeOrderId || merged.id} status=${merged.status}, filled=${merged.filledSize}/${merged.size}`
      );
      await this.portfolio.reconcile();
      return { order: merged, riskEvaluation, executionQuality };
    } catch (err) {
      // Reconcile on ambiguous timeout/network error before marking rejected so we never double-enter
      const recovered = await this.reconcileAmbiguousOrder(req.clientOrderId);
      if (recovered && recovered.status !== 'rejected') {
        const recoveredMerged: DemoOrderRecord = {
          ...pendingRecord,
          ...recovered,
          stopLoss: req.stopLoss,
          takeProfit: req.takeProfit,
          strategyId: req.strategyId,
        };
        this.store.upsertOrder(recoveredMerged);
        this.logStage(
          req.clientOrderId,
          'AMBIGUOUS_RECONCILED',
          `Recovered order ${recoveredMerged.exchangeOrderId || recoveredMerged.id} status=${recoveredMerged.status} from exchange.`
        );
        await this.portfolio.reconcile();
        return { order: recoveredMerged, riskEvaluation };
      }

      const msg = err instanceof Error ? err.message : 'Order execution failed';
      this.monitor.incrementOrderExecutionErrors();
      const failedRecord: DemoOrderRecord = {
        ...pendingRecord,
        status: 'rejected',
        errorMessage: msg,
        updatedAt: new Date().toISOString(),
      };
      this.store.upsertOrder(failedRecord);
      this.logStage(req.clientOrderId, 'EXECUTION_FAILED', msg);
      throw err;
    }
  }

  public async closePositionSafely(params: {
    symbol: string;
    side: 'long' | 'short';
    size: number;
    clientOrderId: string;
    strategyId?: string;
    fallbackPrice?: number;
  }): Promise<ClosePositionResult> {
    const symbol = params.symbol.toUpperCase();
    if (!this.checkOrderExecutionAllowed()) {
      throw new Error('Order placement is disabled while Delta DEMO account is in read-only mode.');
    }

    const product = this.marketData.getProduct(symbol);
    if (!product) {
      throw new Error(`Product specification unavailable for closing ${symbol}.`);
    }

    const exitSide: 'buy' | 'sell' = params.side === 'long' ? 'sell' : 'buy';
    const pending: DemoOrderRecord = {
      id: params.clientOrderId,
      clientOrderId: params.clientOrderId,
      productId: product.id,
      symbol,
      side: exitSide,
      orderType: 'market_order',
      size: params.size,
      filledSize: 0,
      status: 'pending',
      tradingMode: 'DEMO',
      strategyId: params.strategyId,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    };
    this.store.upsertOrder(pending);
    this.logStage(params.clientOrderId, 'EXIT_SUBMITTING', `Closing ${params.size} ${symbol} (${params.side}) via reduce_only market order`);

    try {
      const exitStartMs = performance.now();
      const placed = await this.exchange.orders.placeDemoOrder({
        productId: product.id,
        symbol,
        side: exitSide,
        orderType: 'market_order',
        size: params.size,
        clientOrderId: params.clientOrderId,
        reduceOnly: true,
      });
      const exitAckMs = performance.now() - exitStartMs;
      defaultLatencyProfiler.record('order_submit_ms', exitAckMs);

      let merged: DemoOrderRecord = { ...pending, ...placed };
      this.store.upsertOrder(merged);
      const fillStartMs = performance.now();
      merged = await this.verifyOrderUntilTerminal(merged, 4000, false);
      const exitFillMs = performance.now() - fillStartMs;
      defaultLatencyProfiler.record('fill_ms', exitAckMs + exitFillMs);

      const ticker = this.marketData.getTicker(symbol);
      const orderBook = this.marketData.getOrderBook(symbol);
      const expectedExitPrice = ticker?.markPrice || params.fallbackPrice || 0;
      const exitPrice = merged.avgFillPrice || expectedExitPrice;
      const filledSize = merged.filledSize > 0 ? merged.filledSize : merged.status === 'filled' ? params.size : params.size;

      let feesUsd = 0;
      let realizedFromExchange: number | null = null;
      const fills = await this.exchange.orders.fetchFills(30).catch(() => []);
      const matchingFills = fills.filter(
        (f) =>
          (merged.exchangeOrderId && String(f.order_id ?? '') === merged.exchangeOrderId) ||
          String(f.client_order_id ?? '') === params.clientOrderId
      );
      if (matchingFills.length > 0) {
        feesUsd = matchingFills.reduce((acc, f) => acc + Math.abs(Number(f.commission ?? 0) || 0), 0);
        const rpnl = matchingFills.reduce((acc, f) => acc + (Number(f.realized_pnl ?? 0) || 0), 0);
        if (matchingFills.some((f) => f.realized_pnl !== undefined && f.realized_pnl !== null)) {
          realizedFromExchange = rpnl;
        }
      }
      if (feesUsd === 0 && exitPrice > 0 && product.contractValue > 0) {
        const exitNotional = computeContractNotionalUsd({
          contractType: product.contractType,
          settlingAsset: product.settlingAsset,
          underlyingAsset: product.underlyingAsset,
          contractValue: product.contractValue,
          quantity: filledSize,
          price: exitPrice,
        });
        feesUsd = exitNotional * product.takerFeeRate;
      }

      const slipDir = exitSide === 'buy' ? 1 : -1;
      const exitSlipBps =
        expectedExitPrice > 0 && exitPrice > 0
          ? ((exitPrice - expectedExitPrice) / expectedExitPrice) * 10000 * slipDir
          : 0;
      const exitEq: ExecutionQualityRecord = {
        id: `eq_${crypto.randomUUID()}`,
        clientOrderId: params.clientOrderId,
        symbol,
        side: exitSide,
        orderType: 'market_order',
        purpose: 'exit',
        expectedPrice: expectedExitPrice,
        actualFillPrice: exitPrice,
        requestedSize: params.size,
        filledSize,
        fillRatio: params.size > 0 ? Number((filledSize / params.size).toFixed(4)) : 1,
        spreadAtSignalPct: orderBook?.spreadPct ?? null,
        slippageBps: Number(exitSlipBps.toFixed(2)),
        implementationShortfallBps: Number((exitSlipBps + product.takerFeeRate * 10000).toFixed(2)),
        feesPaidUsd: Number(feesUsd.toFixed(6)),
        signalToSubmitMs: 0,
        submitToAckMs: Number(exitAckMs.toFixed(2)),
        ackToFillMs: Number(exitFillMs.toFixed(2)),
        totalExecutionMs: Number((performance.now() - exitStartMs).toFixed(2)),
        status: merged.status,
        cancelledOnTimeout: false,
        staleRejected: false,
        timestamp: new Date().toISOString(),
      };
      this.store.addExecutionQualityRecord(exitEq);

      this.logStage(
        params.clientOrderId,
        'EXIT_FILLED',
        `Closed ${filledSize} ${symbol} at $${exitPrice.toFixed(2)} (fees $${feesUsd.toFixed(4)})`
      );
      await this.portfolio.reconcile();

      return {
        order: merged,
        exitPrice,
        filledSize,
        feesUsd,
        realizedPnlFromExchangeUsd: realizedFromExchange,
        executionQuality: exitEq,
      };
    } catch (err) {
      const recovered = await this.reconcileAmbiguousOrder(params.clientOrderId);
      if (recovered && (recovered.status === 'filled' || recovered.filledSize > 0)) {
        const ticker = this.marketData.getTicker(symbol);
        const exitPrice = recovered.avgFillPrice || ticker?.markPrice || params.fallbackPrice || 0;
        const filledSize = recovered.filledSize > 0 ? recovered.filledSize : params.size;
        const exitNotional =
          product.contractValue > 0 && exitPrice > 0
            ? computeContractNotionalUsd({
                contractType: product.contractType,
                settlingAsset: product.settlingAsset,
                underlyingAsset: product.underlyingAsset,
                contractValue: product.contractValue,
                quantity: filledSize,
                price: exitPrice,
              })
            : 0;
        await this.portfolio.reconcile();
        return {
          order: recovered,
          exitPrice,
          filledSize,
          feesUsd: exitNotional * product.takerFeeRate,
          realizedPnlFromExchangeUsd: null,
        };
      }
      const msg = err instanceof Error ? err.message : 'Reduce-only close order failed';
      this.monitor.incrementOrderExecutionErrors();
      this.store.upsertOrder({
        ...pending,
        status: 'rejected',
        errorMessage: msg,
        updatedAt: new Date().toISOString(),
      });
      this.logStage(params.clientOrderId, 'EXIT_FAILED', msg);
      throw err;
    }
  }

  public async cancelDemoOrder(orderId: string): Promise<DemoOrderRecord> {
    if (this.exchange.isReadOnly()) {
      throw new Error('Cannot cancel exchange order in read-only mode (missing Delta credentials).');
    }
    if (!this.checkOrderExecutionAllowed()) {
      throw new Error(
        'Order cancellation is disabled while Delta DEMO account is in read-only mode.'
      );
    }
    const existing = this.store.getState().orders.find(
      (o) => o.id === orderId || o.exchangeOrderId === orderId || o.clientOrderId === orderId
    );
    if (!existing || !existing.productId) {
      throw new Error(`Order ${orderId} not found with valid productId.`);
    }

    const cancelled = await this.exchange.orders.cancelOrder(
      existing.exchangeOrderId || existing.id,
      existing.productId
    );
    const updated: DemoOrderRecord = {
      ...existing,
      ...(cancelled || {}),
      status: cancelled?.status || 'cancelled',
      updatedAt: new Date().toISOString(),
    };
    this.store.upsertOrder(updated);
    this.logStage(existing.clientOrderId, 'CANCELLED', `Order ${orderId} cancelled on Delta Testnet`);
    return updated;
  }

  public async reconcileOpenOrders(): Promise<DemoOrderRecord[]> {
    const authBlocked =
      typeof this.exchange.account?.isAuthBlocked === 'function' &&
      this.exchange.account.isAuthBlocked();
    if (this.exchange.isReadOnly() || authBlocked) {
      return this.store.getState().orders;
    }
    try {
      const [openOrders, historyOrders] = await Promise.all([
        this.exchange.orders.fetchOpenOrders(),
        this.exchange.orders.fetchOrderHistory(30),
      ]);
      for (const ord of [...openOrders, ...historyOrders]) {
        const prev = this.store.findOrderByClientId(ord.clientOrderId);
        this.store.upsertOrder({
          ...prev,
          ...ord,
        });
      }
      return this.store.getState().orders;
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Order reconciliation failed';
      this.monitor.log('WARN', 'Execution', msg);
      return this.store.getState().orders;
    }
  }
}
