import { EventEmitter } from 'events';
import WebSocket from 'ws';
import type { Timeframe } from '../../shared/constants/trading.ts';
import type {
  NormalizedCandle,
  NormalizedOrderBookL1,
  NormalizedTicker,
  NormalizedTrade,
} from '../../shared/types/trading.ts';
import { isAllowedTestnetUrl } from '../config/env.ts';
import {
  normalizeCandle,
  normalizeOrderBookDepth,
  normalizeOrderBookL1,
  normalizeTicker,
  normalizeTimeframe,
  normalizeTrade,
} from './normalizer.ts';

export interface DeltaWsStatus {
  status: 'connected' | 'reconnecting' | 'disconnected';
  reconnectionCount: number;
  lastMessageAt: number | null;
  lastError: string | null;
}

export class DeltaWebSocketClient extends EventEmitter {
  private readonly wsUrl: string;
  private symbols: string[];
  private readonly candleTimeframes: Timeframe[];
  private ws: WebSocket | null = null;
  private reconnectAttempts = 0;
  private reconnectionCount = 0;
  private reconnectTimer: NodeJS.Timeout | null = null;
  private heartbeatTimer: NodeJS.Timeout | null = null;
  private staleWatchdogTimer: NodeJS.Timeout | null = null;
  private lastMessageAt: number | null = null;
  private status: DeltaWsStatus['status'] = 'disconnected';
  private lastError: string | null = null;
  private stopped = false;
  private recentMessageHashes = new Set<string>();

  constructor(options: {
    wsUrl: string;
    symbols: string[];
    candleTimeframes?: Timeframe[];
  }) {
    super();
    if (!isAllowedTestnetUrl(options.wsUrl)) {
      throw new Error(`Security block: non-testnet Delta WebSocket URL rejected (${options.wsUrl})`);
    }
    this.wsUrl = options.wsUrl;
    this.symbols = [...new Set(options.symbols.map((s) => s.toUpperCase()))];
    this.candleTimeframes = options.candleTimeframes ?? ['1m', '5m', '15m', '1h'];
  }

  public getStatus(): DeltaWsStatus {
    return {
      status: this.status,
      reconnectionCount: this.reconnectionCount,
      lastMessageAt: this.lastMessageAt,
      lastError: this.lastError,
    };
  }

  public updateSymbols(symbols: string[]): void {
    const cleaned = [...new Set(symbols.map((s) => s.trim().toUpperCase()).filter(Boolean))];
    if (cleaned.length === 0) return;
    const same =
      cleaned.length === this.symbols.length && cleaned.every((s, idx) => s === this.symbols[idx]);
    this.symbols = cleaned;
    if (!same && this.ws && this.ws.readyState === WebSocket.OPEN) {
      this.subscribeChannels();
    }
  }

  public start(): void {
    this.stopped = false;
    this.connect();
  }

  public stop(): void {
    this.stopped = true;
    this.clearTimers();
    if (this.ws) {
      this.ws.removeAllListeners();
      this.ws.close();
      this.ws = null;
    }
    this.status = 'disconnected';
    this.emit('status', this.getStatus());
  }

  private clearTimers(): void {
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
    if (this.staleWatchdogTimer) {
      clearInterval(this.staleWatchdogTimer);
      this.staleWatchdogTimer = null;
    }
  }

  private connect(): void {
    if (this.stopped) return;
    this.clearTimers();

    try {
      const ws = new WebSocket(this.wsUrl);
      this.ws = ws;

      ws.on('open', () => {
        this.reconnectAttempts = 0;
        this.status = 'connected';
        this.lastError = null;
        this.lastMessageAt = Date.now();
        this.emit('status', this.getStatus());
        this.subscribeChannels();
        this.startHeartbeats();
      });

      ws.on('message', (data) => {
        this.lastMessageAt = Date.now();
        const rawStr = data.toString();
        this.handleMessage(rawStr);
      });

      ws.on('pong', () => {
        this.lastMessageAt = Date.now();
      });

      ws.on('error', (err) => {
        this.lastError = err.message;
        this.emit('ws_error', err);
      });

      ws.on('close', () => {
        this.clearTimers();
        if (!this.stopped) {
          this.scheduleReconnect();
        }
      });
    } catch (err) {
      this.lastError = err instanceof Error ? err.message : 'WS connect failed';
      this.scheduleReconnect();
    }
  }

  private subscribeChannels(): void {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN || this.symbols.length === 0) return;

    // Verified live channel names on Delta Exchange India Testnet (wss://socket-ind-pub.testnet.deltaex.org)
    const channels: Array<{ name: string; symbols?: string[] }> = [
      { name: 'ticker', symbols: this.symbols },
      { name: 'ob_l1', symbols: this.symbols },
      { name: 'ob_l2', symbols: this.symbols },
      { name: 'trades', symbols: this.symbols },
      ...this.candleTimeframes.map((tf) => ({
        name: `candlestick_${tf}`,
        symbols: this.symbols,
      })),
    ];

    this.ws.send(
      JSON.stringify({
        type: 'subscribe',
        payload: { channels },
      })
    );
  }

  private startHeartbeats(): void {
    this.heartbeatTimer = setInterval(() => {
      if (this.ws && this.ws.readyState === WebSocket.OPEN) {
        try {
          this.ws.ping();
        } catch {
          // Handled by watchdog
        }
      }
    }, 20000);
    if (typeof this.heartbeatTimer.unref === 'function') this.heartbeatTimer.unref();

    this.staleWatchdogTimer = setInterval(() => {
      if (this.lastMessageAt && Date.now() - this.lastMessageAt > 55000) {
        this.lastError = 'WebSocket heartbeat/data timeout (>55s)';
        this.ws?.terminate();
      }
    }, 15000);
    if (typeof this.staleWatchdogTimer.unref === 'function') this.staleWatchdogTimer.unref();
  }

  private scheduleReconnect(): void {
    if (this.stopped || this.reconnectTimer) return;
    this.status = 'reconnecting';
    this.reconnectionCount += 1;
    this.emit('status', this.getStatus());

    const delayMs = Math.min(30000, 1000 * Math.pow(2, this.reconnectAttempts));
    this.reconnectAttempts += 1;

    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      this.connect();
    }, delayMs);
    if (typeof this.reconnectTimer.unref === 'function') this.reconnectTimer.unref();
  }

  public handleMessage(rawStr: string): void {
    // Duplicate frame guard over bounded rolling window
    const hash = `${rawStr.slice(0, 160)}_${rawStr.length}`;
    if (this.recentMessageHashes.has(hash)) return;
    this.recentMessageHashes.add(hash);
    if (this.recentMessageHashes.size > 500) {
      const first = this.recentMessageHashes.values().next().value;
      if (first) this.recentMessageHashes.delete(first);
    }

    let msg: Record<string, unknown>;
    try {
      msg = JSON.parse(rawStr) as Record<string, unknown>;
    } catch {
      return;
    }

    const msgType = typeof msg.type === 'string' ? msg.type : '';
    if (!msgType || msgType === 'heartbeat') return;

    if (msgType === 'error') {
      const errMsg = typeof msg.message === 'string' ? msg.message : 'WS error frame';
      this.lastError = errMsg;
      this.emit('subscription_error', errMsg);
      return;
    }

    if (msgType === 'subscriptions') {
      const channels = Array.isArray(msg.channels) ? msg.channels : [];
      for (const ch of channels) {
        if (ch && typeof ch === 'object' && 'error' in ch && (ch as { error?: unknown }).error) {
          const chErr = String((ch as { error?: unknown }).error);
          this.lastError = chErr;
          this.emit('subscription_error', chErr);
        }
      }
      return;
    }

    // Verified WS ticker frame: `{ type: 'ticker', d: [{ s: 'BTCUSD', m: '...', ohlc: [...] }] }`
    if (msgType === 'ticker' || msgType === 'v2/ticker') {
      if (Array.isArray(msg.d)) {
        for (const item of msg.d) {
          if (item && typeof item === 'object') {
            const ticker = normalizeTicker({ ...(item as Record<string, unknown>), ts: msg.ts });
            if (ticker) this.emit('ticker', ticker);
          }
        }
      } else {
        const ticker: NormalizedTicker | null = normalizeTicker(msg);
        if (ticker) this.emit('ticker', ticker);
      }
      return;
    }

    if (msgType === 'ob_l1' || msgType === 'l1_orderbook') {
      const book: NormalizedOrderBookL1 | null = normalizeOrderBookL1(msg);
      if (book) this.emit('orderbook', book);
      return;
    }

    if (msgType === 'ob_l2' || msgType === 'l2_orderbook') {
      const parsed = normalizeOrderBookDepth(msg);
      if (parsed) {
        this.emit('depth', parsed.depth);
        this.emit('orderbook', parsed.l1);
      }
      return;
    }

    if (msgType === 'trades' || msgType === 'all_trades') {
      const trade: NormalizedTrade | null = normalizeTrade(msg);
      if (trade) this.emit('trade', trade);
      return;
    }

    if (msgType.startsWith('candlestick_')) {
      const tf = normalizeTimeframe(msgType.replace('candlestick_', ''));
      const symbol =
        typeof msg.sy === 'string'
          ? msg.sy
          : typeof msg.symbol === 'string'
            ? msg.symbol
            : '';
      if (!tf || !symbol) return;
      const candle: NormalizedCandle | null = normalizeCandle(msg, symbol, tf, 'ws_live');
      if (candle) this.emit('candle', candle);
    }
  }
}
