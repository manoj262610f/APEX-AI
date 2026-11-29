import { SUPPORTED_TIMEFRAMES, type Timeframe } from '../../shared/constants/trading.ts';
import type {
  DemoOrderRecord,
  DemoPositionRecord,
  NormalizedCandle,
  NormalizedOrderBookDepth,
  NormalizedOrderBookL1,
  NormalizedTicker,
  NormalizedTrade,
  OrderBookLevel,
  OrderStatus,
  ProductSpec,
} from '../../shared/types/trading.ts';

function toNum(value: unknown): number | null {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string' && value.trim() !== '') {
    const parsed = Number(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  return null;
}

export function isValidSymbol(symbol: unknown): symbol is string {
  return typeof symbol === 'string' && /^[A-Z0-9_-]{2,24}$/.test(symbol.trim().toUpperCase());
}

export function normalizeTimeframe(tf: unknown): Timeframe | null {
  if (typeof tf !== 'string') return null;
  const trimmed = tf.trim() as Timeframe;
  return (SUPPORTED_TIMEFRAMES as readonly string[]).includes(trimmed) ? trimmed : null;
}

export function normalizeUnixSeconds(ts: unknown): number | null {
  const num = toNum(ts);
  if (num === null || num <= 0) return null;
  // Delta candles use seconds (1e9..2e9), ticks often use microseconds (1e15) or ms (1e12)
  if (num > 1e14) return Math.floor(num / 1_000_000);
  if (num > 1e11) return Math.floor(num / 1000);
  return Math.floor(num);
}

export function normalizeUnixMs(ts: unknown): number {
  const num = toNum(ts);
  if (num === null || num <= 0) return Date.now();
  if (num > 1e14) return Math.floor(num / 1000); // microseconds -> ms
  if (num < 1e11) return Math.floor(num * 1000); // seconds -> ms
  return Math.floor(num);
}

export function normalizeProduct(raw: Record<string, unknown>): ProductSpec | null {
  const id = toNum(raw.id);
  const symbol = typeof raw.symbol === 'string' ? raw.symbol.trim().toUpperCase() : '';
  if (id === null || !isValidSymbol(symbol)) return null;

  const settlingAssetObj = raw.settling_asset as { symbol?: string } | undefined;
  const quotingAssetObj = raw.quoting_asset as { symbol?: string } | undefined;
  const underlyingAssetObj = raw.underlying_asset as { symbol?: string } | undefined;

  return {
    id,
    symbol,
    description: typeof raw.description === 'string' ? raw.description : symbol,
    contractType: typeof raw.contract_type === 'string' ? raw.contract_type : 'perpetual_futures',
    settlingAsset: settlingAssetObj?.symbol || 'USD',
    quotingAsset: quotingAssetObj?.symbol || 'USD',
    underlyingAsset: underlyingAssetObj?.symbol || symbol.replace(/USD.*$/, ''),
    tickSize: toNum(raw.tick_size) ?? 0.5,
    contractValue: toNum(raw.contract_value) ?? 0.001,
    initialMargin: toNum(raw.initial_margin) ?? 0.01,
    maintenanceMargin: toNum(raw.maintenance_margin) ?? 0.005,
    makerFeeRate: toNum(raw.maker_commission_rate) ?? 0.0002,
    takerFeeRate: toNum(raw.taker_commission_rate) ?? 0.0005,
    state: typeof raw.state === 'string' ? raw.state : 'live',
  };
}

export function normalizeCandle(
  raw: Record<string, unknown>,
  symbolInput: string,
  timeframeInput: Timeframe,
  source: 'rest_backfill' | 'ws_live'
): NormalizedCandle | null {
  const symbol = symbolInput.trim().toUpperCase();
  if (!isValidSymbol(symbol)) return null;

  // Support both REST format (time/open/high/low/close/volume) and Delta WS format (cst/o/h/l/c/v)
  const timestamp = normalizeUnixSeconds(
    raw.time ?? raw.timestamp ?? raw.candle_start_time ?? raw.cst
  );
  const open = toNum(raw.open ?? raw.o);
  const high = toNum(raw.high ?? raw.h);
  const low = toNum(raw.low ?? raw.l);
  const close = toNum(raw.close ?? raw.c);
  const volume = toNum(raw.volume ?? raw.v) ?? 0;

  if (
    timestamp === null ||
    open === null ||
    high === null ||
    low === null ||
    close === null ||
    open <= 0 ||
    high <= 0 ||
    low <= 0 ||
    close <= 0 ||
    volume < 0
  ) {
    return null;
  }

  // Strict OHLCV consistency check
  const fixedHigh = Math.max(high, open, close);
  const fixedLow = Math.min(low, open, close);
  if (fixedHigh < fixedLow) return null;

  return {
    id: `${symbol}_${timeframeInput}_${timestamp}`,
    symbol,
    timeframe: timeframeInput,
    timestamp,
    open,
    high: fixedHigh,
    low: fixedLow,
    close,
    volume,
    source,
    updatedAt: new Date().toISOString(),
  };
}

export function normalizeTicker(raw: Record<string, unknown>): NormalizedTicker | null {
  // Support both REST ticker and Delta India WS ticker item (`s`, `m`, `ohlc`, `m24hc`, `oi`, `to`, `v`)
  const symbolRaw =
    typeof raw.symbol === 'string'
      ? raw.symbol
      : typeof raw.s === 'string'
        ? raw.s
        : '';
  const symbol = symbolRaw.trim().toUpperCase();
  if (!isValidSymbol(symbol)) return null;

  const ohlc = Array.isArray(raw.ohlc) ? raw.ohlc : null;
  const open24h = toNum(raw.open ?? (ohlc ? ohlc[0] : undefined));
  const high24h = toNum(raw.high ?? (ohlc ? ohlc[1] : undefined)) ?? undefined;
  const low24h = toNum(raw.low ?? (ohlc ? ohlc[2] : undefined)) ?? undefined;
  const ohlcClose = ohlc ? toNum(ohlc[3]) : null;

  const markPrice = toNum(raw.mark_price ?? raw.m) ?? toNum(raw.close) ?? ohlcClose ?? toNum(raw.spot_price);
  const lastPrice = toNum(raw.close ?? ohlcClose) ?? toNum(raw.last_price) ?? markPrice;
  if (lastPrice === null || markPrice === null || lastPrice <= 0 || markPrice <= 0) {
    return null;
  }

  const change24hPct =
    toNum(raw.mark_change_24h ?? raw.m24hc) ??
    (open24h && open24h > 0 ? ((lastPrice - open24h) / open24h) * 100 : undefined);

  const oiArr = Array.isArray(raw.oi) ? raw.oi : null;
  const toArr = Array.isArray(raw.to) ? raw.to : null;

  return {
    symbol,
    productId: toNum(raw.product_id ?? raw.i) ?? undefined,
    lastPrice,
    markPrice,
    spotPrice: toNum(raw.spot_price) ?? undefined,
    high24h,
    low24h,
    volume24h: toNum(raw.volume ?? raw.v) ?? 0,
    turnover24h: toNum(raw.turnover ?? raw.turnover_usd ?? (toArr ? toArr[0] : undefined)) ?? undefined,
    openInterest: toNum(raw.oi && !Array.isArray(raw.oi) ? raw.oi : raw.open_interest ?? (oiArr ? oiArr[0] : undefined)) ?? undefined,
    fundingRate: toNum(raw.funding_rate) ?? undefined,
    change24hPct,
    timestamp: normalizeUnixMs(raw.timestamp ?? raw.ts),
    receivedAt: Date.now(),
  };
}

export function normalizeOrderBookL1(raw: Record<string, unknown>): NormalizedOrderBookL1 | null {
  const symbolRaw =
    typeof raw.symbol === 'string'
      ? raw.symbol
      : typeof raw.sy === 'string'
        ? raw.sy
        : '';
  const symbol = symbolRaw.trim().toUpperCase();
  if (!isValidSymbol(symbol)) return null;

  const quotes = raw.quotes as { best_bid?: unknown; best_ask?: unknown; bid_size?: unknown; ask_size?: unknown } | undefined;
  // Delta WS `ob_l1` uses bp, bs, ap, as
  const bestBid = toNum(raw.best_bid ?? raw.bp ?? quotes?.best_bid);
  const bestAsk = toNum(raw.best_ask ?? raw.ap ?? quotes?.best_ask);
  if (bestBid === null || bestAsk === null || bestBid <= 0 || bestAsk <= 0 || bestAsk < bestBid) {
    return null;
  }

  const spread = bestAsk - bestBid;
  const mid = (bestAsk + bestBid) / 2;
  const spreadPct = mid > 0 ? (spread / mid) * 100 : 0;

  return {
    symbol,
    bestBid,
    bestBidSize: toNum(raw.bid_qty ?? raw.best_bid_size ?? raw.bs ?? quotes?.bid_size) ?? 0,
    bestAsk,
    bestAskSize: toNum(raw.ask_qty ?? raw.best_ask_size ?? raw.as ?? quotes?.ask_size) ?? 0,
    spread,
    spreadPct,
    timestamp: normalizeUnixMs(raw.timestamp ?? raw.ts),
    receivedAt: Date.now(),
  };
}

function parseBookLevels(rawLevels: unknown, maxLevels = 15): OrderBookLevel[] {
  if (!Array.isArray(rawLevels)) return [];
  const levels: OrderBookLevel[] = [];
  for (const lvl of rawLevels.slice(0, maxLevels)) {
    if (Array.isArray(lvl) && lvl.length >= 2) {
      const price = toNum(lvl[0]);
      const size = toNum(lvl[1]);
      if (price !== null && size !== null && price > 0 && size >= 0) {
        levels.push({ price, size });
      }
    } else if (lvl && typeof lvl === 'object') {
      const rec = lvl as Record<string, unknown>;
      const price = toNum(rec.price ?? rec.limit_price);
      const size = toNum(rec.size ?? rec.depth);
      if (price !== null && size !== null && price > 0 && size >= 0) {
        levels.push({ price, size });
      }
    }
  }
  return levels;
}

export function normalizeOrderBookDepth(
  raw: Record<string, unknown>,
  symbolOverride?: string,
  contractValue = 1
): { depth: NormalizedOrderBookDepth; l1: NormalizedOrderBookL1 } | null {
  const symbolRaw =
    symbolOverride ||
    (typeof raw.symbol === 'string'
      ? raw.symbol
      : typeof raw.sy === 'string'
        ? raw.sy
        : '');
  const symbol = symbolRaw.trim().toUpperCase();
  if (!isValidSymbol(symbol)) return null;

  // REST `/v2/l2orderbook/:symbol` uses `buy`/`sell`, WS `ob_l2` uses `b`/`a`
  const bids = parseBookLevels(raw.buy ?? raw.b, 15).sort((a, b) => b.price - a.price);
  const asks = parseBookLevels(raw.sell ?? raw.a, 15).sort((a, b) => a.price - b.price);
  if (bids.length === 0 || asks.length === 0) return null;

  const bestBid = bids[0].price;
  const bestAsk = asks[0].price;
  if (bestBid <= 0 || bestAsk <= 0 || bestAsk < bestBid) return null;

  const spread = bestAsk - bestBid;
  const mid = (bestBid + bestAsk) / 2;
  const spreadPct = mid > 0 ? (spread / mid) * 100 : 0;
  const timestamp = normalizeUnixMs(raw.timestamp ?? raw.ts);
  const receivedAt = Date.now();

  const bidLiquidityUsd = bids.reduce((acc, lvl) => acc + lvl.price * lvl.size * contractValue, 0);
  const askLiquidityUsd = asks.reduce((acc, lvl) => acc + lvl.price * lvl.size * contractValue, 0);

  return {
    depth: {
      symbol,
      bids,
      asks,
      bestBid,
      bestAsk,
      spreadPct,
      bidLiquidityUsd: Number(bidLiquidityUsd.toFixed(2)),
      askLiquidityUsd: Number(askLiquidityUsd.toFixed(2)),
      timestamp,
      receivedAt,
    },
    l1: {
      symbol,
      bestBid,
      bestBidSize: bids[0].size,
      bestAsk,
      bestAskSize: asks[0].size,
      spread,
      spreadPct,
      timestamp,
      receivedAt,
    },
  };
}

export function normalizeTrade(raw: Record<string, unknown>, symbolOverride?: string): NormalizedTrade | null {
  const symbolRaw =
    symbolOverride ||
    (typeof raw.symbol === 'string'
      ? raw.symbol
      : typeof raw.sy === 'string'
        ? raw.sy
        : '');
  const symbol = symbolRaw.trim().toUpperCase();
  if (!isValidSymbol(symbol)) return null;

  const price = toNum(raw.price ?? raw.p);
  const size = toNum(raw.size ?? raw.s);
  if (price === null || size === null || price <= 0 || size <= 0) return null;

  const roleRaw = String(raw.buyer_role ?? raw.side ?? raw.r ?? '').toLowerCase();
  let side: NormalizedTrade['side'] = 'unknown';
  if (roleRaw === 'buy' || roleRaw === 'taker_buy' || roleRaw === 'b') {
    side = 'buy';
  } else if (roleRaw === 'sell' || roleRaw === 'taker_sell' || roleRaw === 's') {
    side = 'sell';
  } else if (roleRaw === 't') {
    side = 'buy';
  } else if (roleRaw === 'm') {
    side = 'sell';
  }

  const timestamp = normalizeUnixMs(raw.timestamp ?? raw.t ?? raw.ts);
  const idRaw = raw.id !== undefined ? String(raw.id) : `${symbol}_${timestamp}_${price}_${size}`;

  return {
    id: idRaw,
    symbol,
    price,
    size,
    side,
    timestamp,
    receivedAt: Date.now(),
  };
}

export function normalizeExchangeOrderStatus(rawState: unknown): OrderStatus {
  const s = typeof rawState === 'string' ? rawState.toLowerCase() : '';
  if (s === 'closed' || s === 'filled') return 'filled';
  if (s === 'cancelled' || s === 'canceled') return 'cancelled';
  if (s === 'rejected') return 'rejected';
  if (s === 'partially_filled') return 'partially_filled';
  if (s === 'open') return 'open';
  return 'pending';
}

export function normalizeExchangeOrder(raw: Record<string, unknown>): DemoOrderRecord | null {
  const symbol = typeof raw.product_symbol === 'string'
    ? raw.product_symbol.toUpperCase()
    : typeof raw.symbol === 'string'
      ? raw.symbol.toUpperCase()
      : '';
  if (!isValidSymbol(symbol)) return null;

  const idNum = raw.id !== undefined ? String(raw.id) : undefined;
  const clientOrderId =
    typeof raw.client_order_id === 'string' && raw.client_order_id
      ? raw.client_order_id
      : `delta_${idNum || Date.now()}`;

  const size = toNum(raw.size) ?? 0;
  const unfilled = toNum(raw.unfilled_size) ?? 0;
  const filledSize = Math.max(0, size - unfilled);
  let status = normalizeExchangeOrderStatus(raw.state);
  if (status === 'open' && filledSize > 0 && filledSize < size) {
    status = 'partially_filled';
  }

  return {
    id: idNum || clientOrderId,
    exchangeOrderId: idNum,
    clientOrderId,
    productId: toNum(raw.product_id) ?? undefined,
    symbol,
    side: raw.side === 'sell' ? 'sell' : 'buy',
    orderType: raw.order_type === 'limit_order' ? 'limit_order' : 'market_order',
    size,
    filledSize,
    limitPrice: toNum(raw.limit_price) ?? undefined,
    avgFillPrice: toNum(raw.average_fill_price) ?? undefined,
    status,
    tradingMode: 'DEMO',
    createdAt: typeof raw.created_at === 'string' ? raw.created_at : new Date().toISOString(),
    updatedAt: typeof raw.updated_at === 'string' ? raw.updated_at : new Date().toISOString(),
  };
}

export function normalizeExchangePosition(raw: Record<string, unknown>): DemoPositionRecord | null {
  const symbol = typeof raw.product_symbol === 'string'
    ? raw.product_symbol.toUpperCase()
    : typeof raw.symbol === 'string'
      ? raw.symbol.toUpperCase()
      : '';
  if (!isValidSymbol(symbol)) return null;

  const rawSize = toNum(raw.size) ?? 0;
  if (rawSize === 0) return null;

  return {
    id: `pos_${symbol}`,
    productId: toNum(raw.product_id) ?? undefined,
    symbol,
    side: rawSize > 0 ? 'long' : 'short',
    size: Math.abs(rawSize),
    entryPrice: toNum(raw.entry_price) ?? 0,
    markPrice: toNum(raw.mark_price) ?? toNum(raw.entry_price) ?? 0,
    unrealizedPnl: toNum(raw.unrealized_pnl) ?? 0,
    realizedPnl: toNum(raw.realized_pnl) ?? 0,
    leverage: toNum(raw.leverage) ?? 1,
    marginUsed: toNum(raw.margin) ?? 0,
    liquidationPrice: toNum(raw.liquidation_price) ?? undefined,
    source: 'exchange_testnet',
    updatedAt: new Date().toISOString(),
  };
}
