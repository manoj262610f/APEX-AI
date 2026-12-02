import {
  Activity,
  BarChart3,
  Bot,
  Briefcase,
  CandlestickChart,
  Cpu,
  Database,
  History,
  LayoutDashboard,
  Layers,
  Menu,
  Moon,
  Radio,
  Server,
  Settings,
  ShieldAlert,
  Sliders,
  Sun,
  TrendingUp,
  X,
} from 'lucide-react';
import React, { useEffect, useState } from 'react';
import { NavLink, useLocation } from 'react-router-dom';
import { useAuth } from '../hooks/useAuth.tsx';
import type { LiveTerminalState } from '../hooks/useLiveSocket.ts';

const NAV_ITEMS = [
  { to: '/', label: 'Dashboard', icon: LayoutDashboard },
  { to: '/performance', label: 'Performance', icon: TrendingUp },
  { to: '/markets', label: 'Live Markets', icon: CandlestickChart },
  { to: '/ai', label: 'AI Intelligence', icon: Bot },
  { to: '/signals', label: 'Trading Signals', icon: Radio },
  { to: '/strategies', label: 'Strategies', icon: Cpu },
  { to: '/backtesting', label: 'Backtesting', icon: BarChart3 },
  { to: '/portfolio', label: 'Portfolio', icon: Briefcase },
  { to: '/positions', label: 'Open Positions', icon: Layers },
  { to: '/orders', label: 'Order History', icon: History },
  { to: '/risk', label: 'Risk Management', icon: ShieldAlert },
  { to: '/market-data', label: 'Market Data', icon: Database },
  { to: '/monitoring', label: 'System Monitoring', icon: Activity },
  { to: '/deployment', label: 'Deployment', icon: Server },
  { to: '/settings', label: 'Settings', icon: Settings },
] as const;

export function TerminalLayout({
  children,
  liveState,
}: {
  children: React.ReactNode;
  liveState: LiveTerminalState;
}) {
  const { user, signIn, signOut } = useAuth();
  const location = useLocation();
  const [mobileOpen, setMobileOpen] = useState(false);
  const [dark, setDark] = useState(true);

  useEffect(() => {
    const root = document.documentElement;
    if (dark) root.classList.add('dark');
    else root.classList.remove('dark');
  }, [dark]);

  const currentNav = NAV_ITEMS.find((item) => item.to === location.pathname) ?? NAV_ITEMS[0];
  const monitoring = liveState.monitoring;

  return (
    <div className="min-h-screen flex bg-[#F8FAFC] dark:bg-[#090A0D] text-neutral-900 dark:text-neutral-100">
      {/* Mobile Sidebar Overlay */}
      {mobileOpen && (
        <div
          className="fixed inset-0 z-40 bg-black/60 lg:hidden"
          onClick={() => setMobileOpen(false)}
        />
      )}

      {/* Institutional Sidebar */}
      <aside
        className={`fixed inset-y-0 left-0 z-50 w-60 bg-white dark:bg-[#0D0E12] border-r border-neutral-200 dark:border-neutral-800/90 flex flex-col transition-transform duration-200 lg:static lg:translate-x-0 ${
          mobileOpen ? 'translate-x-0' : '-translate-x-full'
        }`}
      >
        <div className="h-14 px-4 flex items-center justify-between border-b border-neutral-200 dark:border-neutral-800/90">
          <div className="flex items-center gap-2.5">
            <div className="w-6 h-6 rounded bg-orange-500 flex items-center justify-center text-black font-bold text-xs font-mono">
              AX
            </div>
            <span className="text-sm font-bold tracking-tight font-[var(--font-display)] whitespace-nowrap">
              APEX_AI
            </span>
          </div>
          <button
            type="button"
            onClick={() => setMobileOpen(false)}
            className="lg:hidden p-1.5 text-neutral-500 hover:text-neutral-900 dark:hover:text-white"
            aria-label="Close navigation"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        <nav className="flex-1 overflow-y-auto py-3 px-2.5 space-y-0.5">
          {NAV_ITEMS.map((item) => {
            const Icon = item.icon;
            return (
              <NavLink
                key={item.to}
                to={item.to}
                onClick={() => setMobileOpen(false)}
                className={({ isActive }) =>
                  `flex items-center gap-2.5 px-3 py-2 rounded-md text-xs font-medium transition-colors whitespace-nowrap ${
                    isActive
                      ? 'bg-orange-500/12 text-orange-600 dark:text-orange-400'
                      : 'text-neutral-600 dark:text-neutral-400 hover:bg-neutral-100 dark:hover:bg-neutral-800/60 hover:text-neutral-900 dark:hover:text-neutral-100'
                  }`
                }
              >
                <Icon className="w-4 h-4 shrink-0" />
                <span>{item.label}</span>
              </NavLink>
            );
          })}
        </nav>

        <div className="p-3 border-t border-neutral-200 dark:border-neutral-800/90 space-y-1.5 text-xs">
          <div className="flex items-center justify-between text-neutral-500 dark:text-neutral-400">
            <span>Mode</span>
            <span className="font-mono font-semibold text-orange-600 dark:text-orange-400">
              DEMO ONLY
            </span>
          </div>
          <div className="flex items-center justify-between text-neutral-500 dark:text-neutral-400">
            <span>Public Feed</span>
            <span
              className={`font-mono ${
                monitoring?.publicMarketDataStatus === 'PUBLIC_MARKET_DATA_CONNECTED'
                  ? 'text-emerald-600 dark:text-emerald-400'
                  : 'text-amber-600 dark:text-amber-400'
              }`}
            >
              {monitoring?.publicMarketDataStatus === 'PUBLIC_MARKET_DATA_CONNECTED'
                ? 'Connected'
                : monitoring?.publicMarketDataStatus === 'PUBLIC_MARKET_DATA_DEGRADED'
                  ? 'Degraded'
                  : 'Offline'}
            </span>
          </div>
          <div className="flex items-center justify-between text-neutral-500 dark:text-neutral-400">
            <span>Private API</span>
            <span
              className={`font-mono ${
                monitoring?.privateAccountApiStatus === 'PRIVATE_ACCOUNT_API_CONNECTED'
                  ? 'text-emerald-600 dark:text-emerald-400'
                  : monitoring?.privateAccountApiStatus === 'PRIVATE_ACCOUNT_API_UNCONFIGURED'
                    ? 'text-amber-600 dark:text-amber-400'
                    : 'text-rose-600 dark:text-rose-400'
              }`}
            >
              {monitoring?.privateAccountApiStatus === 'PRIVATE_ACCOUNT_API_CONNECTED'
                ? 'Connected'
                : monitoring?.privateAccountApiStatus === 'PRIVATE_ACCOUNT_API_UNCONFIGURED'
                  ? 'Unconfigured'
                  : 'Disconnected'}
            </span>
          </div>
          <div className="flex items-center justify-between text-neutral-500 dark:text-neutral-400">
            <span>UI Bridge (/ws)</span>
            <span
              className={`font-mono ${
                liveState.connected
                  ? 'text-emerald-600 dark:text-emerald-400'
                  : 'text-amber-600 dark:text-amber-400'
              }`}
            >
              {liveState.connected ? 'Connected' : 'Reconnecting'}
            </span>
          </div>
        </div>
      </aside>

      {/* Main Content Shell */}
      <div className="flex-1 flex flex-col min-w-0">
        <header className="h-14 px-4 lg:px-6 bg-white dark:bg-[#0D0E12] border-b border-neutral-200 dark:border-neutral-800/90 flex items-center justify-between gap-4">
          <div className="flex items-center gap-3 min-w-0">
            <button
              type="button"
              onClick={() => setMobileOpen(true)}
              className="lg:hidden p-1.5 text-neutral-500 hover:text-neutral-900 dark:hover:text-white"
              aria-label="Open navigation"
            >
              <Menu className="w-5 h-5" />
            </button>
            <div className="flex items-center gap-2 text-xs text-neutral-500 dark:text-neutral-400 truncate">
              <span className="font-medium text-neutral-900 dark:text-neutral-100">
                {currentNav.label}
              </span>
              <span aria-hidden="true">·</span>
              <span className="hidden sm:inline font-mono">Delta India Testnet</span>
              <span className="hidden sm:inline" aria-hidden="true">
                ·
              </span>
              <span className="hidden md:inline font-mono">
                {liveState.autonomous && liveState.autonomous.state !== 'STOPPED'
                  ? `Autonomous: ${liveState.autonomous.state} (DEMO)`
                  : monitoring?.readOnlyMode === false
                    ? 'Demo Execution Ready'
                    : 'Read-Only DEMO Mode'}
              </span>
            </div>
          </div>

          <div className="flex items-center gap-3 shrink-0">
            <button
              type="button"
              onClick={() => setDark((d) => !d)}
              className="p-2 rounded-md border border-neutral-200 dark:border-neutral-800 text-neutral-600 dark:text-neutral-300 hover:bg-neutral-100 dark:hover:bg-neutral-800 transition-colors"
              aria-label="Toggle theme"
            >
              {dark ? <Sun className="w-4 h-4" /> : <Moon className="w-4 h-4" />}
            </button>

            {user ? (
              <div className="flex items-center gap-2">
                <span className="hidden sm:inline text-xs text-neutral-600 dark:text-neutral-300 truncate max-w-[160px]">
                  {user.email}
                </span>
                <button
                  type="button"
                  onClick={() => void signOut()}
                  className="px-3 py-1.5 text-xs font-medium rounded-md border border-neutral-200 dark:border-neutral-700 hover:bg-neutral-100 dark:hover:bg-neutral-800 transition-colors whitespace-nowrap"
                >
                  Sign Out
                </button>
              </div>
            ) : (
              <button
                type="button"
                onClick={() => void signIn()}
                className="px-3.5 py-1.5 text-xs font-semibold rounded-md bg-orange-500 text-black hover:bg-orange-400 transition-colors whitespace-nowrap"
              >
                Sign In with Google
              </button>
            )}
          </div>
        </header>

        <main className="flex-1 p-4 lg:p-6 max-w-[1600px] w-full mx-auto">{children}</main>
      </div>
    </div>
  );
}
