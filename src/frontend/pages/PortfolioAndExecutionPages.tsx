import { useEffect, useState } from 'react';
import type {
  DemoOrderRecord,
  DemoPositionRecord,
  PortfolioSummary,
} from '../../shared/types/trading.ts';
import { EmptyState, formatPrice, formatUsd, Panel, StatCell } from '../components/UiPrimitives.tsx';
import { useAuth } from '../hooks/useAuth.tsx';
import { apiDelete, apiGet, apiPost } from '../services/api.ts';

export function PortfolioPage() {
  const { user, signIn } = useAuth();
  const [summary, setSummary] = useState<PortfolioSummary | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [reconciling, setReconciling] = useState(false);

  const load = async () => {
    const res = await apiGet<{ summary: PortfolioSummary }>('/portfolio');
    if (res?.summary) {
      setSummary(res.summary);
      setError(null);
    }
  };

  useEffect(() => {
    void load().catch((err) => {
      setError(err instanceof Error ? err.message : 'Failed to load portfolio');
    });
  }, []);

  const handleReconcile = async () => {
    if (!user) {
      await signIn();
      return;
    }
    setReconciling(true);
    setError(null);
    try {
      const res = await apiPost<{ summary: PortfolioSummary }>('/portfolio/reconcile');
      if (res?.summary) setSummary(res.summary);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Portfolio reconciliation failed');
    } finally {
      setReconciling(false);
    }
  };

  if (error && !summary) {
    return (
      <Panel title="Portfolio Unavailable">
        <p className="text-xs text-rose-500 font-mono">{error}</p>
      </Panel>
    );
  }
  if (!summary) return null;
  const unavail = summary.credentialsConfigured ? 'Unavailable' : 'Unavailable (Read-Only)';

  return (
    <div className="space-y-4">
      <div className="grid grid-cols-2 md:grid-cols-4 gap-3">
        <StatCell label="Total Equity" value={formatUsd(summary.totalEquity, unavail)} />
        <StatCell label="Available Balance" value={formatUsd(summary.availableBalance, unavail)} />
        <StatCell label="Used Margin" value={formatUsd(summary.usedMargin, unavail)} />
        <StatCell
          label="Exposure & Leverage"
          value={formatUsd(summary.totalExposureUsd)}
          subtext={`Effective Leverage: ${summary.effectiveLeverage}x`}
        />
      </div>

      <Panel
        title="Asset Allocations & Exchange Reconciliation"
        subtitle={
          summary.lastReconciledAt
            ? `Last reconciled: ${new Date(summary.lastReconciledAt).toLocaleString()}`
            : 'Credentials not configured — running in read-only mode'
        }
        action={
          <button
            type="button"
            onClick={() => void handleReconcile()}
            disabled={reconciling}
            className="px-3 py-1.5 text-xs font-semibold rounded bg-orange-500 text-black hover:bg-orange-400 disabled:opacity-50"
          >
            {reconciling ? 'Reconciling...' : 'Reconcile with Delta Testnet'}
          </button>
        }
      >
        {summary.reconciliationDiscrepancies.length > 0 && (
          <div className="mb-4 border border-amber-500/30 bg-amber-500/5 rounded p-3 text-xs space-y-1">
            {summary.reconciliationDiscrepancies.map((d, idx) => (
              <div key={idx} className="font-mono text-amber-500">
                {d}
              </div>
            ))}
          </div>
        )}

        {summary.assetAllocations.length === 0 ? (
          <EmptyState
            title="No Wallet Balances Available"
            description="Configure DELTA_API_KEY and DELTA_API_SECRET in server Secrets to reconcile Delta India testnet wallet balances."
          />
        ) : (
          <table className="w-full text-xs">
            <thead>
              <tr className="text-neutral-500 border-b border-neutral-200 dark:border-neutral-800">
                <th className="text-left py-2">Asset</th>
                <th className="text-right py-2">Total Balance</th>
                <th className="text-right py-2">Available</th>
                <th className="text-right py-2">USD Value</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-neutral-100 dark:divide-neutral-800/70">
              {summary.assetAllocations.map((a) => (
                <tr key={a.asset}>
                  <td className="py-2 font-mono font-semibold">{a.asset}</td>
                  <td className="py-2 text-right font-mono tabular-nums">{a.balance.toFixed(6)}</td>
                  <td className="py-2 text-right font-mono tabular-nums">{a.available.toFixed(6)}</td>
                  <td className="py-2 text-right font-mono tabular-nums">
                    {formatUsd(a.usdValue, '—')}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </Panel>
    </div>
  );
}

export function OpenPositionsPage() {
  const [positions, setPositions] = useState<DemoPositionRecord[]>([]);
  const [credsOk, setCredsOk] = useState(false);

  useEffect(() => {
    void apiGet<{ positions: DemoPositionRecord[]; credentialsConfigured: boolean }>('/positions')
      .then((res) => {
        setPositions(res.positions);
        setCredsOk(res.credentialsConfigured);
      })
      .catch(() => undefined);
  }, []);

  return (
    <Panel
      title="Open Demo Positions"
      subtitle="Margined positions synchronized from Delta Exchange India Testnet"
    >
      {positions.length === 0 ? (
        <EmptyState
          title="No Open Positions"
          description={
            credsOk
              ? 'No active margined positions on your Delta testnet account.'
              : 'Read-only mode active: configure Delta testnet credentials to track live demo positions.'
          }
        />
      ) : (
        <div className="overflow-x-auto">
          <table className="w-full text-xs">
            <thead>
              <tr className="text-neutral-500 border-b border-neutral-200 dark:border-neutral-800">
                <th className="text-left py-2">Symbol</th>
                <th className="text-left py-2">Side</th>
                <th className="text-right py-2">Size</th>
                <th className="text-right py-2">Entry Price</th>
                <th className="text-right py-2">Mark Price</th>
                <th className="text-right py-2">Leverage</th>
                <th className="text-right py-2">Unrealized P&L</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-neutral-100 dark:divide-neutral-800/70">
              {positions.map((pos) => (
                <tr key={pos.id}>
                  <td className="py-2 font-mono font-semibold">{pos.symbol}</td>
                  <td className="py-2 font-mono uppercase">{pos.side}</td>
                  <td className="py-2 text-right font-mono tabular-nums">{pos.size}</td>
                  <td className="py-2 text-right font-mono tabular-nums">
                    ${formatPrice(pos.entryPrice)}
                  </td>
                  <td className="py-2 text-right font-mono tabular-nums">
                    ${formatPrice(pos.markPrice)}
                  </td>
                  <td className="py-2 text-right font-mono tabular-nums">{pos.leverage}x</td>
                  <td
                    className={`py-2 text-right font-mono tabular-nums ${
                      pos.unrealizedPnl >= 0 ? 'text-emerald-500' : 'text-rose-500'
                    }`}
                  >
                    {formatUsd(pos.unrealizedPnl)}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </Panel>
  );
}

export function OrderHistoryPage() {
  const { user, signIn } = useAuth();
  const [orders, setOrders] = useState<DemoOrderRecord[]>([]);
  const [logs, setLogs] = useState<
    Array<{ id: string; clientOrderId: string; stage: string; detail: string; createdAt: string }>
  >([]);

  const load = async () => {
    const res = await apiGet<{
      orders: DemoOrderRecord[];
      executionLogs: Array<{
        id: string;
        clientOrderId: string;
        stage: string;
        detail: string;
        createdAt: string;
      }>;
    }>('/orders');
    setOrders(res.orders);
    setLogs(res.executionLogs);
  };

  useEffect(() => {
    void load().catch(() => undefined);
  }, []);

  const handleCancel = async (orderId: string) => {
    if (!user) {
      await signIn();
      return;
    }
    await apiDelete(`/orders/${encodeURIComponent(orderId)}`);
    await load();
  };

  return (
    <div className="space-y-4">
      <Panel
        title="Demo Order History"
        subtitle="TRADING_MODE=DEMO · Every order requires prior 12-step risk approval"
      >
        {orders.length === 0 ? (
          <EmptyState
            title="No Demo Orders Found"
            description="Orders placed via Live Markets will appear here with fill status and execution logs."
          />
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-xs">
              <thead>
                <tr className="text-neutral-500 border-b border-neutral-200 dark:border-neutral-800">
                  <th className="text-left py-2">Time</th>
                  <th className="text-left py-2">Client ID</th>
                  <th className="text-left py-2">Symbol</th>
                  <th className="text-left py-2">Side / Type</th>
                  <th className="text-right py-2">Filled / Size</th>
                  <th className="text-left py-2 pl-3">Status</th>
                  <th className="text-right py-2">Action</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-neutral-100 dark:divide-neutral-800/70">
                {orders.map((o) => (
                  <tr key={o.id}>
                    <td className="py-2 font-mono">{new Date(o.createdAt).toLocaleString()}</td>
                    <td className="py-2 font-mono">{o.clientOrderId}</td>
                    <td className="py-2 font-mono font-semibold">{o.symbol}</td>
                    <td className="py-2 font-mono">
                      {o.side.toUpperCase()} · {o.orderType}
                    </td>
                    <td className="py-2 text-right font-mono tabular-nums">
                      {o.filledSize} / {o.size}
                    </td>
                    <td className="py-2 pl-3 font-mono">{o.status}</td>
                    <td className="py-2 text-right">
                      {(o.status === 'open' || o.status === 'partially_filled') && (
                        <button
                          type="button"
                          onClick={() => void handleCancel(o.id)}
                          className="text-rose-500 hover:underline font-medium"
                        >
                          Cancel
                        </button>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </Panel>

      <Panel title="Execution Engine Audit Logs">
        {logs.length === 0 ? (
          <p className="text-xs text-neutral-500">No execution lifecycle logs yet.</p>
        ) : (
          <div className="space-y-1.5 text-xs font-mono max-h-64 overflow-y-auto">
            {logs.map((l) => (
              <div
                key={l.id}
                className="flex flex-wrap items-center justify-between gap-2 py-1 border-b border-neutral-100 dark:border-neutral-800/60"
              >
                <span>
                  [{l.stage}] {l.clientOrderId}: {l.detail}
                </span>
                <span className="text-neutral-500">{new Date(l.createdAt).toLocaleTimeString()}</span>
              </div>
            ))}
          </div>
        )}
      </Panel>
    </div>
  );
}
