import React from 'react';

interface ErrorBoundaryState {
  hasError: boolean;
  message: string;
}

export class ErrorBoundary extends React.Component<
  { children: React.ReactNode },
  ErrorBoundaryState
> {
  constructor(props: { children: React.ReactNode }) {
    super(props);
    this.state = { hasError: false, message: '' };
  }

  static getDerivedStateFromError(error: Error): ErrorBoundaryState {
    return { hasError: true, message: error.message };
  }

  override render() {
    if (this.state.hasError) {
      return (
        <div className="min-h-screen flex items-center justify-center bg-[#090A0D] text-neutral-100 p-6">
          <div className="max-w-lg w-full border border-neutral-800 bg-[#111318] rounded-lg p-6 space-y-4">
            <h2 className="text-lg font-semibold font-[var(--font-display)]">
              Terminal View Encountered an Error
            </h2>
            <p className="text-sm text-neutral-400 break-words font-mono">{this.state.message}</p>
            <button
              onClick={() => this.setState({ hasError: false, message: '' })}
              className="px-4 py-2 text-xs font-medium bg-orange-500 text-black rounded-md hover:bg-orange-400 transition-colors"
            >
              Recover View
            </button>
          </div>
        </div>
      );
    }
    return this.props.children;
  }
}

export function Panel({
  title,
  subtitle,
  action,
  children,
  className = '',
}: {
  title: string;
  subtitle?: string;
  action?: React.ReactNode;
  children: React.ReactNode;
  className?: string;
}) {
  return (
    <section
      className={`bg-white dark:bg-[#111318] border border-neutral-200 dark:border-neutral-800/90 rounded-lg ${className}`}
    >
      <div className="flex items-center justify-between gap-4 px-4 py-3 border-b border-neutral-200 dark:border-neutral-800/80">
        <div className="min-w-0">
          <h2 className="text-sm font-semibold text-neutral-900 dark:text-neutral-100 truncate font-[var(--font-display)]">
            {title}
          </h2>
          {subtitle && (
            <p className="text-xs text-neutral-500 dark:text-neutral-400 truncate mt-0.5">
              {subtitle}
            </p>
          )}
        </div>
        {action && <div className="shrink-0">{action}</div>}
      </div>
      <div className="p-4">{children}</div>
    </section>
  );
}

export function StatCell({
  label,
  value,
  subtext,
  tone = 'neutral',
}: {
  label: string;
  value: string;
  subtext?: string;
  tone?: 'neutral' | 'positive' | 'negative' | 'warning';
}) {
  const toneClass =
    tone === 'positive'
      ? 'text-emerald-600 dark:text-emerald-400'
      : tone === 'negative'
        ? 'text-rose-600 dark:text-rose-400'
        : tone === 'warning'
          ? 'text-amber-600 dark:text-amber-400'
          : 'text-neutral-900 dark:text-neutral-100';

  return (
    <div className="bg-white dark:bg-[#111318] border border-neutral-200 dark:border-neutral-800/90 rounded-lg px-4 py-3">
      <div className="text-xs text-neutral-500 dark:text-neutral-400 truncate">{label}</div>
      <div className={`text-lg font-semibold font-mono tabular-nums mt-1 ${toneClass}`}>{value}</div>
      {subtext && (
        <div className="text-xs text-neutral-500 dark:text-neutral-400 truncate mt-0.5">
          {subtext}
        </div>
      )}
    </div>
  );
}

export function StatusText({
  label,
  tone,
}: {
  label: string;
  tone: 'healthy' | 'warning' | 'error' | 'neutral';
}) {
  const color =
    tone === 'healthy'
      ? 'text-emerald-600 dark:text-emerald-400'
      : tone === 'warning'
        ? 'text-amber-600 dark:text-amber-400'
        : tone === 'error'
          ? 'text-rose-600 dark:text-rose-400'
          : 'text-neutral-500 dark:text-neutral-400';
  return <span className={`text-xs font-medium font-mono ${color}`}>{label}</span>;
}

export function EmptyState({
  title,
  description,
  action,
}: {
  title: string;
  description: string;
  action?: React.ReactNode;
}) {
  return (
    <div className="py-10 px-4 text-center space-y-2">
      <p className="text-sm font-medium text-neutral-800 dark:text-neutral-200">{title}</p>
      <p className="text-xs text-neutral-500 dark:text-neutral-400 max-w-md mx-auto">
        {description}
      </p>
      {action && <div className="pt-2">{action}</div>}
    </div>
  );
}

export function formatUsd(val: number | null | undefined, unavailableLabel = 'Unavailable'): string {
  if (val === null || val === undefined || !Number.isFinite(val)) return unavailableLabel;
  return new Intl.NumberFormat('en-US', {
    style: 'currency',
    currency: 'USD',
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  }).format(val);
}

export function formatInr(val: number | null | undefined, unavailableLabel = 'Unavailable'): string {
  if (val === null || val === undefined || !Number.isFinite(val)) return unavailableLabel;
  return new Intl.NumberFormat('en-IN', {
    style: 'currency',
    currency: 'INR',
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  }).format(val);
}

export function formatPrice(val: number | null | undefined): string {
  if (val === null || val === undefined || !Number.isFinite(val)) return '—';
  const decimals = val >= 1000 ? 2 : val >= 10 ? 3 : 4;
  return val.toLocaleString('en-US', {
    minimumFractionDigits: decimals,
    maximumFractionDigits: decimals,
  });
}
