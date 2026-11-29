import {
  Area,
  AreaChart,
  Bar,
  CartesianGrid,
  ComposedChart,
  Line,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from 'recharts';
import type { IndicatorSnapshot, NormalizedCandle } from '../../shared/types/trading.ts';

function formatShortTime(tsSec: number): string {
  const d = new Date(tsSec * 1000);
  return d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
}

export function PriceAndOverlayChart({
  candles,
  indicators,
}: {
  candles: NormalizedCandle[];
  indicators: IndicatorSnapshot[];
}) {
  const indByTs = new Map<number, IndicatorSnapshot>();
  for (const ind of indicators) indByTs.set(ind.timestamp, ind);

  const data = candles.slice(-120).map((c) => {
    const ind = indByTs.get(c.timestamp);
    return {
      time: formatShortTime(c.timestamp),
      close: c.close,
      ema9: ind?.ema9 ?? undefined,
      ema21: ind?.ema21 ?? undefined,
      ema50: ind?.ema50 ?? undefined,
      bbUpper: ind?.bbUpper ?? undefined,
      bbLower: ind?.bbLower ?? undefined,
      vwap: ind?.vwap ?? undefined,
      volume: c.volume,
    };
  });

  if (data.length === 0) {
    return (
      <div className="h-[320px] flex items-center justify-center text-xs text-neutral-500">
        No candlestick data loaded yet. Run backfill or wait for live feed.
      </div>
    );
  }

  return (
    <div className="h-[320px] w-full">
      <ResponsiveContainer width="100%" height="100%">
        <ComposedChart data={data} margin={{ top: 8, right: 12, left: 0, bottom: 0 }}>
          <defs>
            <linearGradient id="priceFill" x1="0" y1="0" x2="0" y2="1">
              <stop offset="5%" stopColor="#F97316" stopOpacity={0.22} />
              <stop offset="95%" stopColor="#F97316" stopOpacity={0} />
            </linearGradient>
          </defs>
          <CartesianGrid strokeDasharray="3 3" stroke="rgba(120,120,130,0.14)" vertical={false} />
          <XAxis
            dataKey="time"
            tick={{ fontSize: 11, fill: '#737373' }}
            tickLine={false}
            axisLine={false}
            minTickGap={28}
          />
          <YAxis
            domain={['auto', 'auto']}
            tick={{ fontSize: 11, fill: '#737373' }}
            tickLine={false}
            axisLine={false}
            width={64}
          />
          <Tooltip
            contentStyle={{
              backgroundColor: '#111318',
              borderColor: '#262626',
              borderRadius: 6,
              fontSize: 12,
              color: '#f5f5f5',
            }}
          />
          <Area
            type="monotone"
            dataKey="close"
            name="Close"
            stroke="#F97316"
            strokeWidth={2}
            fill="url(#priceFill)"
            isAnimationActive={false}
          />
          <Line
            type="monotone"
            dataKey="ema9"
            name="EMA 9"
            stroke="#38BDF8"
            strokeWidth={1.3}
            dot={false}
            isAnimationActive={false}
          />
          <Line
            type="monotone"
            dataKey="ema21"
            name="EMA 21"
            stroke="#A78BFA"
            strokeWidth={1.3}
            dot={false}
            isAnimationActive={false}
          />
          <Line
            type="monotone"
            dataKey="vwap"
            name="VWAP"
            stroke="#10B981"
            strokeWidth={1.2}
            strokeDasharray="4 3"
            dot={false}
            isAnimationActive={false}
          />
        </ComposedChart>
      </ResponsiveContainer>
    </div>
  );
}

export function OscillatorChart({ indicators }: { indicators: IndicatorSnapshot[] }) {
  const data = indicators.slice(-100).map((ind) => ({
    time: formatShortTime(ind.timestamp),
    rsi14: ind.rsi14 !== null ? Number(ind.rsi14.toFixed(2)) : undefined,
    macdHist: ind.macdHistogram !== null ? Number(ind.macdHistogram.toFixed(4)) : undefined,
  }));

  if (data.length === 0) return null;

  return (
    <div className="h-[180px] w-full">
      <ResponsiveContainer width="100%" height="100%">
        <ComposedChart data={data} margin={{ top: 8, right: 12, left: 0, bottom: 0 }}>
          <CartesianGrid strokeDasharray="3 3" stroke="rgba(120,120,130,0.14)" vertical={false} />
          <XAxis
            dataKey="time"
            tick={{ fontSize: 10, fill: '#737373' }}
            tickLine={false}
            axisLine={false}
            minTickGap={28}
          />
          <YAxis
            yAxisId="rsi"
            domain={[0, 100]}
            tick={{ fontSize: 10, fill: '#737373' }}
            tickLine={false}
            axisLine={false}
            width={34}
          />
          <YAxis yAxisId="macd" orientation="right" hide />
          <Tooltip
            contentStyle={{
              backgroundColor: '#111318',
              borderColor: '#262626',
              borderRadius: 6,
              fontSize: 12,
              color: '#f5f5f5',
            }}
          />
          <Bar
            yAxisId="macd"
            dataKey="macdHist"
            name="MACD Hist"
            fill="rgba(249,115,22,0.35)"
            isAnimationActive={false}
          />
          <Line
            yAxisId="rsi"
            type="monotone"
            dataKey="rsi14"
            name="RSI (14)"
            stroke="#F97316"
            strokeWidth={1.6}
            dot={false}
            isAnimationActive={false}
          />
        </ComposedChart>
      </ResponsiveContainer>
    </div>
  );
}

export function BacktestEquityChart({
  curve,
}: {
  curve: Array<{ timestamp: number; equity: number; drawdownPct: number; segment: string }>;
}) {
  const data = curve.map((pt) => ({
    time: new Date(pt.timestamp * 1000).toLocaleDateString([], { month: 'short', day: 'numeric' }),
    equity: pt.equity,
    drawdownPct: pt.drawdownPct,
    segment: pt.segment,
  }));

  if (data.length === 0) return null;

  return (
    <div className="h-[280px] w-full">
      <ResponsiveContainer width="100%" height="100%">
        <AreaChart data={data} margin={{ top: 8, right: 12, left: 0, bottom: 0 }}>
          <defs>
            <linearGradient id="equityGrad" x1="0" y1="0" x2="0" y2="1">
              <stop offset="5%" stopColor="#10B981" stopOpacity={0.25} />
              <stop offset="95%" stopColor="#10B981" stopOpacity={0} />
            </linearGradient>
          </defs>
          <CartesianGrid strokeDasharray="3 3" stroke="rgba(120,120,130,0.14)" vertical={false} />
          <XAxis
            dataKey="time"
            tick={{ fontSize: 11, fill: '#737373' }}
            tickLine={false}
            axisLine={false}
            minTickGap={30}
          />
          <YAxis
            domain={['auto', 'auto']}
            tick={{ fontSize: 11, fill: '#737373' }}
            tickLine={false}
            axisLine={false}
            width={64}
          />
          <Tooltip
            contentStyle={{
              backgroundColor: '#111318',
              borderColor: '#262626',
              borderRadius: 6,
              fontSize: 12,
              color: '#f5f5f5',
            }}
          />
          <Area
            type="monotone"
            dataKey="equity"
            name="Equity ($)"
            stroke="#10B981"
            strokeWidth={2}
            fill="url(#equityGrad)"
            isAnimationActive={false}
          />
        </AreaChart>
      </ResponsiveContainer>
    </div>
  );
}
