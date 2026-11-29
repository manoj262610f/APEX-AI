import { useEffect, useRef, useState } from 'react';
import type {
  AutonomousActivityEvent,
  AutonomousSessionState,
  ClosedTradeRecord,
  NormalizedCandle,
  NormalizedOrderBookDepth,
  NormalizedOrderBookL1,
  NormalizedTicker,
  NormalizedTrade,
  SystemMonitoringStatus,
} from '../../shared/types/trading.ts';
import { getActiveAccountId, subscribeActiveAccountChange } from '../services/api.ts';

export interface LiveTerminalState {
  connected: boolean;
  uiSocketStatus: 'connected' | 'reconnecting' | 'disconnected';
  uiSocketError: string | null;
  lastMessageAt: number | null;
  tickers: Record<string, NormalizedTicker>;
  orderBooks: Record<string, NormalizedOrderBookL1>;
  orderBookDepths: Record<string, NormalizedOrderBookDepth>;
  recentTrades: Record<string, NormalizedTrade[]>;
  latestCandle: NormalizedCandle | null;
  monitoring: SystemMonitoringStatus | null;
  autonomous: AutonomousSessionState | null;
  autonomousActivity: AutonomousActivityEvent[];
  latestClosedTrade: ClosedTradeRecord | null;
}

export function useLiveSocket(): LiveTerminalState {
  const [connected, setConnected] = useState(false);
  const [uiSocketStatus, setUiSocketStatus] = useState<LiveTerminalState['uiSocketStatus']>('disconnected');
  const [uiSocketError, setUiSocketError] = useState<string | null>(null);
  const [lastMessageAt, setLastMessageAt] = useState<number | null>(null);
  const [tickers, setTickers] = useState<Record<string, NormalizedTicker>>({});
  const [orderBooks, setOrderBooks] = useState<Record<string, NormalizedOrderBookL1>>({});
  const [orderBookDepths, setOrderBookDepths] = useState<Record<string, NormalizedOrderBookDepth>>({});
  const [recentTrades, setRecentTrades] = useState<Record<string, NormalizedTrade[]>>({});
  const [latestCandle, setLatestCandle] = useState<NormalizedCandle | null>(null);
  const [monitoring, setMonitoring] = useState<SystemMonitoringStatus | null>(null);
  const [autonomous, setAutonomous] = useState<AutonomousSessionState | null>(null);
  const [autonomousActivity, setAutonomousActivity] = useState<AutonomousActivityEvent[]>([]);
  const [latestClosedTrade, setLatestClosedTrade] = useState<ClosedTradeRecord | null>(null);
  const wsRef = useRef<WebSocket | null>(null);
  const retryRef = useRef<number | null>(null);
  const activeAccountRef = useRef<string | null>(getActiveAccountId());

  useEffect(() => {
    return subscribeActiveAccountChange((accId) => {
      activeAccountRef.current = accId;
      setAutonomous(null);
      setAutonomousActivity([]);
      setLatestClosedTrade(null);
    });
  }, []);

  useEffect(() => {
    let unmounted = false;

    const matchesActiveAccount = (payloadAccountId?: string | null): boolean => {
      const selected = activeAccountRef.current;
      if (!selected) return !payloadAccountId;
      return payloadAccountId === selected;
    };

    const connect = () => {
      if (unmounted) return;
      const proto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
      const url = `${proto}//${window.location.host}/ws`;
      const ws = new WebSocket(url);
      wsRef.current = ws;

      ws.onopen = () => {
        if (!unmounted) {
          setConnected(true);
          setUiSocketStatus('connected');
          setUiSocketError(null);
        }
      };

      ws.onmessage = (evt) => {
        if (unmounted) return;
        setLastMessageAt(Date.now());
        try {
          const msg = JSON.parse(evt.data) as { event: string; payload: unknown };
          if (msg.event === 'init') {
            const p = msg.payload as {
              monitoring?: SystemMonitoringStatus;
              tickers?: NormalizedTicker[];
              autonomous?: AutonomousSessionState;
            };
            if (p.monitoring) setMonitoring(p.monitoring);
            if (p.autonomous && matchesActiveAccount(p.autonomous.accountId)) {
              setAutonomous(p.autonomous);
            }
            if (Array.isArray(p.tickers)) {
              const map: Record<string, NormalizedTicker> = {};
              for (const t of p.tickers) map[t.symbol] = t;
              setTickers((prev) => ({ ...prev, ...map }));
            }
          } else if (msg.event === 'ticker') {
            const t = msg.payload as NormalizedTicker;
            setTickers((prev) => ({ ...prev, [t.symbol]: t }));
          } else if (msg.event === 'orderbook') {
            const b = msg.payload as NormalizedOrderBookL1;
            setOrderBooks((prev) => ({ ...prev, [b.symbol]: b }));
          } else if (msg.event === 'depth') {
            const d = msg.payload as NormalizedOrderBookDepth;
            setOrderBookDepths((prev) => ({ ...prev, [d.symbol]: d }));
          } else if (msg.event === 'trade') {
            const tr = msg.payload as NormalizedTrade;
            setRecentTrades((prev) => {
              const curr = prev[tr.symbol] || [];
              if (curr.some((x) => x.id === tr.id)) return prev;
              return { ...prev, [tr.symbol]: [tr, ...curr].slice(0, 40) };
            });
          } else if (msg.event === 'candle') {
            setLatestCandle(msg.payload as NormalizedCandle);
          } else if (msg.event === 'autonomous') {
            const ses = msg.payload as AutonomousSessionState;
            if (matchesActiveAccount(ses.accountId)) {
              setAutonomous(ses);
            }
          } else if (msg.event === 'autonomous_activity') {
            const act = msg.payload as AutonomousActivityEvent;
            setAutonomousActivity((prev) => {
              if (prev.some((x) => x.id === act.id)) return prev;
              return [act, ...prev].slice(0, 80);
            });
          } else if (msg.event === 'trade_closed') {
            const closed = msg.payload as ClosedTradeRecord;
            if (matchesActiveAccount(closed.accountId)) {
              setLatestClosedTrade(closed);
            }
          }
        } catch {
          // Ignore malformed WS frame
        }
      };

      ws.onerror = () => {
        if (unmounted) return;
        setUiSocketError('UI live stream (/ws) interrupted; Delta Testnet market feed runs server-side.');
      };

      ws.onclose = () => {
        if (unmounted) return;
        setConnected(false);
        setUiSocketStatus('reconnecting');
        retryRef.current = window.setTimeout(connect, 3000);
      };
    };

    connect();
    return () => {
      unmounted = true;
      if (retryRef.current) clearTimeout(retryRef.current);
      wsRef.current?.close();
    };
  }, []);

  return {
    connected,
    uiSocketStatus,
    uiSocketError,
    lastMessageAt,
    tickers,
    orderBooks,
    orderBookDepths,
    recentTrades,
    latestCandle,
    monitoring,
    autonomous,
    autonomousActivity,
    latestClosedTrade,
  };
}
