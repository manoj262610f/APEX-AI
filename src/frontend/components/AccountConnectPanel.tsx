import { CheckCircle2, KeyRound, RefreshCw, ShieldCheck, Trash2 } from 'lucide-react';
import { useCallback, useEffect, useRef, useState } from 'react';
import type {
  ConnectedExchangeAccountSummary,
  ExchangeRegistryItem,
} from '../../shared/types/trading.ts';
import { useAuth } from '../hooks/useAuth.tsx';
import {
  apiDelete,
  apiGet,
  apiPost,
  getActiveAccountId,
  setActiveAccountId,
  subscribeActiveAccountChange,
} from '../services/api.ts';
import { formatUsd, StatusText } from './UiPrimitives.tsx';

export interface AccountConnectPanelProps {
  exchanges: ExchangeRegistryItem[];
  selectedExchangeId: string;
  onExchangeChange?: (exchangeId: string) => void;
  onAccountChanged?: (account: ConnectedExchangeAccountSummary | null) => void;
  serverEnvConfigured?: boolean;
  compact?: boolean;
}

export function AccountConnectPanel({
  exchanges,
  selectedExchangeId,
  onExchangeChange,
  onAccountChanged,
  serverEnvConfigured = false,
  compact = false,
}: AccountConnectPanelProps) {
  const { user, signIn } = useAuth();
  const [accounts, setAccounts] = useState<ConnectedExchangeAccountSummary[]>([]);
  const [activeId, setActiveId] = useState<string | null>(() => getActiveAccountId());
  const [showConnectForm, setShowConnectForm] = useState<boolean>(false);
  const [rotatingId, setRotatingId] = useState<string | null>(null);
  const onAccountChangedRef = useRef(onAccountChanged);

  useEffect(() => {
    onAccountChangedRef.current = onAccountChanged;
  }, [onAccountChanged]);

  // Ephemeral credential fields — cleared immediately on submit, never persisted client-side
  const [label, setLabel] = useState('Delta Testnet Account');
  const [apiKey, setApiKey] = useState('');
  const [apiSecret, setApiSecret] = useState('');
  const [busy, setBusy] = useState<string | null>(null);
  const [feedback, setFeedback] = useState<{ tone: 'ok' | 'err'; text: string } | null>(null);

  useEffect(() => {
    return subscribeActiveAccountChange((id) => setActiveId(id));
  }, []);

  const loadAccounts = useCallback(async () => {
    if (!user) {
      setAccounts([]);
      return;
    }
    try {
      const res = await apiGet<{ accounts: ConnectedExchangeAccountSummary[] }>('/accounts');
      setAccounts(res.accounts);

      const currentActive = getActiveAccountId();
      const matched = res.accounts.find((a) => a.accountId === currentActive);
      if (matched) {
        onAccountChangedRef.current?.(matched);
      } else if (res.accounts.length > 0) {
        const preferred = res.accounts.find((a) => a.verified) ?? res.accounts[0];
        setActiveAccountId(preferred.accountId);
        onAccountChangedRef.current?.(preferred);
      } else {
        setActiveAccountId(null);
        onAccountChangedRef.current?.(null);
      }
    } catch {
      // Non-fatal
    }
  }, [user]);

  useEffect(() => {
    void loadAccounts();
  }, [loadAccounts]);

  const activeAccount = accounts.find((a) => a.accountId === activeId) ?? null;

  const handleConnect = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!user) {
      await signIn();
      return;
    }
    setBusy('connect');
    setFeedback(null);
    const submittedKey = apiKey.trim();
    const submittedSecret = apiSecret.trim();
    // Clear ephemeral secret fields immediately
    setApiKey('');
    setApiSecret('');

    try {
      if (rotatingId) {
        const res = await apiPost<{ account: ConnectedExchangeAccountSummary }>(
          `/accounts/${rotatingId}/rotate`,
          { apiKey: submittedKey, apiSecret: submittedSecret, label: label.trim() || undefined }
        );
        setRotatingId(null);
        setShowConnectForm(false);
        setActiveAccountId(res.account.accountId);
        setFeedback({
          tone: res.account.verified ? 'ok' : 'err',
          text: res.account.verified
            ? `Rotated & verified ${res.account.label} (${res.account.maskedApiKey}).`
            : res.account.statusMessage,
        });
      } else {
        const res = await apiPost<{ account: ConnectedExchangeAccountSummary }>(
          '/accounts/connect',
          {
            exchangeId: selectedExchangeId,
            label: label.trim() || 'Delta Testnet Account',
            apiKey: submittedKey,
            apiSecret: submittedSecret,
          }
        );
        setShowConnectForm(false);
        setActiveAccountId(res.account.accountId);
        setFeedback({
          tone: res.account.verified ? 'ok' : 'err',
          text: res.account.verified
            ? `Connected & verified ${res.account.label} (${res.account.maskedApiKey}).`
            : res.account.statusMessage,
        });
      }
      await loadAccounts();
    } catch (err) {
      setFeedback({
        tone: 'err',
        text: err instanceof Error ? err.message : 'Failed to connect exchange account.',
      });
    } finally {
      setBusy(null);
    }
  };

  const handleVerify = async (accountId: string) => {
    setBusy(`verify:${accountId}`);
    setFeedback(null);
    try {
      const res = await apiPost<{ account: ConnectedExchangeAccountSummary }>(
        `/accounts/${accountId}/verify`
      );
      setFeedback({
        tone: res.account.verified ? 'ok' : 'err',
        text: res.account.verified
          ? `Verified ${res.account.label} (Balance ${formatUsd(res.account.availableBalanceUsd)})`
          : res.account.statusMessage,
      });
      await loadAccounts();
    } catch (err) {
      setFeedback({
        tone: 'err',
        text: err instanceof Error ? err.message : 'Verification failed.',
      });
    } finally {
      setBusy(null);
    }
  };

  const handleDisconnect = async (accountId: string) => {
    setBusy(`disconnect:${accountId}`);
    setFeedback(null);
    try {
      await apiDelete(`/accounts/${accountId}`);
      if (getActiveAccountId() === accountId) {
        setActiveAccountId(null);
      }
      setFeedback({ tone: 'ok', text: 'Exchange account disconnected & removed from server vault.' });
      await loadAccounts();
    } catch (err) {
      setFeedback({
        tone: 'err',
        text: err instanceof Error ? err.message : 'Disconnect failed.',
      });
    } finally {
      setBusy(null);
    }
  };

  const selectedExchange = exchanges.find((x) => x.id === selectedExchangeId) ?? exchanges[0];

  return (
    <div className="border border-neutral-200 dark:border-neutral-800/90 rounded-lg bg-white dark:bg-[#111318] p-4 space-y-3">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="space-y-0.5">
          <div className="flex items-center gap-2">
            <ShieldCheck className="w-4 h-4 text-orange-500" />
            <h3 className="text-xs font-semibold uppercase tracking-wide text-neutral-800 dark:text-neutral-200">
              Exchange Account Connection (Server-Encrypted Vault · DEMO Only)
            </h3>
          </div>
          <p className="text-xs text-neutral-500 dark:text-neutral-400">
            API credentials are encrypted server-side (AES-256-GCM), isolated to your Google session, and never stored in browser or Firestore.
          </p>
        </div>

        <div className="flex items-center gap-2">
          {user ? (
            <button
              type="button"
              onClick={() => {
                setRotatingId(null);
                setShowConnectForm((v) => !v);
              }}
              className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-semibold rounded border border-neutral-300 dark:border-neutral-700 hover:bg-neutral-100 dark:hover:bg-neutral-800 transition-colors"
            >
              <KeyRound className="w-3.5 h-3.5" />
              {showConnectForm ? 'Cancel' : accounts.length > 0 ? 'Add Exchange Account' : 'Connect Exchange Account'}
            </button>
          ) : (
            <button
              type="button"
              onClick={() => void signIn()}
              className="px-3 py-1.5 text-xs font-semibold rounded bg-orange-500 text-black hover:bg-orange-400 transition-colors"
            >
              Sign In with Google to Connect Account
            </button>
          )}
        </div>
      </div>

      {/* Active summary bar when collapsed */}
      {!showConnectForm && activeAccount && (
        <div className="flex flex-wrap items-center justify-between gap-3 bg-neutral-50 dark:bg-[#0B0C10] border border-neutral-200 dark:border-neutral-800 rounded-md px-3.5 py-2.5 text-xs">
          <div className="flex flex-wrap items-center gap-x-4 gap-y-1">
            <span className="font-semibold text-neutral-900 dark:text-neutral-100">
              {activeAccount.label}
            </span>
            <span className="font-mono text-neutral-500">{activeAccount.exchangeName}</span>
            <span className="font-mono text-neutral-500">{activeAccount.maskedApiKey}</span>
            <StatusText
              label={activeAccount.verified ? 'VERIFIED DEMO' : activeAccount.status.toUpperCase()}
              tone={activeAccount.verified ? 'healthy' : 'error'}
            />
            {activeAccount.availableBalanceUsd !== null && (
              <span className="font-mono text-emerald-500">
                Avail: {formatUsd(activeAccount.availableBalanceUsd)}
              </span>
            )}
          </div>

          <div className="flex items-center gap-2">
            <button
              type="button"
              disabled={busy !== null}
              onClick={() => void handleVerify(activeAccount.accountId)}
              className="inline-flex items-center gap-1 px-2.5 py-1 text-[11px] font-medium rounded border border-neutral-300 dark:border-neutral-700 hover:bg-neutral-100 dark:hover:bg-neutral-800 disabled:opacity-50"
            >
              <RefreshCw className="w-3 h-3" />
              {busy === `verify:${activeAccount.accountId}` ? 'Verifying...' : 'Re-Verify'}
            </button>
            <button
              type="button"
              disabled={busy !== null}
              onClick={() => {
                setRotatingId(activeAccount.accountId);
                setLabel(activeAccount.label);
                setShowConnectForm(true);
              }}
              className="px-2.5 py-1 text-[11px] font-medium rounded border border-neutral-300 dark:border-neutral-700 hover:bg-neutral-100 dark:hover:bg-neutral-800"
            >
              Rotate Keys
            </button>
            <button
              type="button"
              disabled={busy !== null}
              onClick={() => void handleDisconnect(activeAccount.accountId)}
              className="inline-flex items-center gap-1 px-2.5 py-1 text-[11px] font-medium rounded text-rose-500 border border-rose-500/30 hover:bg-rose-500/10"
            >
              <Trash2 className="w-3 h-3" />
              Disconnect
            </button>
          </div>
        </div>
      )}

      {/* Server-env fallback note when user has not connected personal vault keys yet */}
      {!showConnectForm && !activeAccount && user && (
        <div className="text-xs text-neutral-600 dark:text-neutral-400 bg-neutral-50 dark:bg-[#0B0C10] border border-neutral-200 dark:border-neutral-800 rounded-md px-3.5 py-2.5">
          {serverEnvConfigured
            ? 'Using default server Testnet credentials (DEMO). You can optionally click "Connect Exchange Account" above to bind your own encrypted Delta India Testnet API key.'
            : 'No exchange account connected yet. Click "Connect Exchange Account" above and paste your Delta India Testnet read/trade API key & secret (withdrawals disabled).'}
        </div>
      )}

      {/* Account switcher when user has multiple accounts */}
      {accounts.length > 1 && !compact && (
        <div className="space-y-1.5">
          <div className="text-[11px] font-medium text-neutral-500 uppercase">
            Your Connected Accounts ({accounts.length})
          </div>
          <div className="grid grid-cols-1 md:grid-cols-2 gap-2">
            {accounts.map((acc) => {
              const isSelected = acc.accountId === activeId;
              return (
                <div
                  key={acc.accountId}
                  className={`flex items-center justify-between gap-2 px-3 py-2 rounded border text-xs ${
                    isSelected
                      ? 'border-orange-500 bg-orange-500/5'
                      : 'border-neutral-200 dark:border-neutral-800'
                  }`}
                >
                  <div className="min-w-0">
                    <div className="font-semibold truncate">{acc.label}</div>
                    <div className="font-mono text-[11px] text-neutral-500">
                      {acc.maskedApiKey} · {acc.verified ? formatUsd(acc.availableBalanceUsd) : acc.status}
                    </div>
                  </div>
                  <div className="flex items-center gap-1.5 shrink-0">
                    {isSelected ? (
                      <span className="inline-flex items-center gap-1 text-[11px] font-mono text-orange-500 font-semibold">
                        <CheckCircle2 className="w-3.5 h-3.5" /> Active
                      </span>
                    ) : (
                      <button
                        type="button"
                        onClick={() => {
                          setActiveAccountId(acc.accountId);
                          onAccountChanged?.(acc);
                        }}
                        className="px-2 py-1 text-[11px] rounded border border-neutral-300 dark:border-neutral-700 hover:bg-neutral-100 dark:hover:bg-neutral-800"
                      >
                        Select
                      </button>
                    )}
                  </div>
                </div>
              );
            })}
          </div>
        </div>
      )}

      {/* Security warnings / IP diagnostics for active account */}
      {activeAccount && !activeAccount.verified && (
        <div className="text-xs border border-rose-500/35 bg-rose-500/5 rounded-md px-3.5 py-2.5 space-y-1">
          <div className="font-semibold text-rose-500">
            Account Verification Failed: {activeAccount.statusMessage}
          </div>
          {activeAccount.outboundIp && (
            <div className="font-mono text-[11px] text-neutral-600 dark:text-neutral-300">
              Server Outbound IP: <strong>{activeAccount.outboundIp}</strong> — whitelist this IP in Delta India Testnet if permitted. If Delta rejects it as a non-Indian IP (Cloud Run asia-southeast1 Singapore egress), run/deploy the backend from an Indian IP (e.g., Cloud Run asia-south1 Mumbai) and Re-Verify.
            </div>
          )}
        </div>
      )}

      {activeAccount?.permissions?.withdrawalCheckSupported === false && !compact && (
        <div className="text-[11px] text-neutral-500">
          Security Check: {activeAccount.permissions.withdrawalWarning}
        </div>
      )}

      {/* Connect / Rotate Form */}
      {showConnectForm && (
        <form
          onSubmit={handleConnect}
          className="border border-neutral-200 dark:border-neutral-800 rounded-md p-3.5 bg-neutral-50 dark:bg-[#0B0C10] space-y-3 text-xs"
        >
          <div className="font-semibold text-neutral-800 dark:text-neutral-200">
            {rotatingId ? 'Rotate Exchange API Credentials' : 'Connect Verified Testnet Exchange Account'}
          </div>
          <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
            {!rotatingId && (
              <label className="block space-y-1">
                <span className="text-neutral-500">Exchange Platform (Verified Registry)</span>
                <select
                  value={selectedExchangeId}
                  onChange={(e) => onExchangeChange?.(e.target.value)}
                  className="w-full px-2.5 py-1.5 rounded border border-neutral-300 dark:border-neutral-700 bg-white dark:bg-[#0D0E12] font-mono"
                >
                  {exchanges.map((ex) => (
                    <option key={ex.id} value={ex.id}>
                      {ex.name} ({ex.tradingMode})
                    </option>
                  ))}
                </select>
              </label>
            )}
            <label className="block space-y-1">
              <span className="text-neutral-500">Account Label</span>
              <input
                type="text"
                value={label}
                onChange={(e) => setLabel(e.target.value)}
                required
                maxLength={60}
                className="w-full px-2.5 py-1.5 rounded border border-neutral-300 dark:border-neutral-700 bg-white dark:bg-[#0D0E12]"
              />
            </label>
            <label className="block space-y-1">
              <span className="text-neutral-500">Testnet API Key</span>
              <input
                type="password"
                autoComplete="off"
                value={apiKey}
                onChange={(e) => setApiKey(e.target.value)}
                required
                placeholder="Paste Delta India Testnet API Key"
                className="w-full px-2.5 py-1.5 rounded border border-neutral-300 dark:border-neutral-700 bg-white dark:bg-[#0D0E12] font-mono"
              />
            </label>
            <label className="block space-y-1">
              <span className="text-neutral-500">Testnet API Secret</span>
              <input
                type="password"
                autoComplete="off"
                value={apiSecret}
                onChange={(e) => setApiSecret(e.target.value)}
                required
                placeholder="Paste Delta India Testnet API Secret"
                className="w-full px-2.5 py-1.5 rounded border border-neutral-300 dark:border-neutral-700 bg-white dark:bg-[#0D0E12] font-mono"
              />
            </label>
          </div>
          {selectedExchange && (
            <p className="text-[11px] text-neutral-500">
              {selectedExchange.securityGuidance}
            </p>
          )}
          <div className="flex items-center gap-2.5">
            <button
              type="submit"
              disabled={busy !== null}
              className="px-4 py-1.5 rounded bg-orange-500 text-black font-semibold hover:bg-orange-400 disabled:opacity-50"
            >
              {busy === 'connect' ? 'Encrypting & Verifying...' : rotatingId ? 'Rotate & Verify' : 'Save Encrypted & Verify'}
            </button>
          </div>
        </form>
      )}

      {feedback && (
        <div
          className={`text-xs font-mono px-3 py-2 rounded border ${
            feedback.tone === 'ok'
              ? 'text-emerald-500 bg-emerald-500/10 border-emerald-500/30'
              : 'text-rose-500 bg-rose-500/10 border-rose-500/30'
          }`}
        >
          {feedback.text}
        </div>
      )}
    </div>
  );
}
