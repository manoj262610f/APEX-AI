import { BrowserRouter, Navigate, Route, Routes } from 'react-router-dom';
import { ErrorBoundary } from './frontend/components/UiPrimitives.tsx';
import { AuthProvider } from './frontend/hooks/useAuth.tsx';
import { useLiveSocket } from './frontend/hooks/useLiveSocket.ts';
import { TerminalLayout } from './frontend/layouts/TerminalLayout.tsx';
import { AiIntelligencePage } from './frontend/pages/AiIntelligencePage.tsx';
import { BacktestingPage } from './frontend/pages/BacktestingPage.tsx';
import { DashboardPage } from './frontend/pages/DashboardPage.tsx';
import { DeploymentStatusPage } from './frontend/pages/DeploymentStatusPage.tsx';
import { LiveMarketsPage } from './frontend/pages/LiveMarketsPage.tsx';
import { PerformancePage } from './frontend/pages/PerformancePage.tsx';
import {
  OpenPositionsPage,
  OrderHistoryPage,
  PortfolioPage,
} from './frontend/pages/PortfolioAndExecutionPages.tsx';
import {
  MarketDataPage,
  RiskManagementPage,
  SettingsPage,
  SystemMonitoringPage,
} from './frontend/pages/RiskDataMonitoringSettingsPages.tsx';
import {
  StrategiesPage,
  TradingSignalsPage,
} from './frontend/pages/SignalsAndStrategiesPages.tsx';

function TerminalAppShell() {
  const liveState = useLiveSocket();

  return (
    <TerminalLayout liveState={liveState}>
      <Routes>
        <Route path="/" element={<DashboardPage liveState={liveState} />} />
        <Route path="/performance" element={<PerformancePage />} />
        <Route path="/markets" element={<LiveMarketsPage liveState={liveState} />} />
        <Route path="/ai" element={<AiIntelligencePage />} />
        <Route path="/signals" element={<TradingSignalsPage />} />
        <Route path="/strategies" element={<StrategiesPage />} />
        <Route path="/backtesting" element={<BacktestingPage />} />
        <Route path="/portfolio" element={<PortfolioPage />} />
        <Route path="/positions" element={<OpenPositionsPage />} />
        <Route path="/orders" element={<OrderHistoryPage />} />
        <Route path="/risk" element={<RiskManagementPage />} />
        <Route path="/market-data" element={<MarketDataPage />} />
        <Route path="/monitoring" element={<SystemMonitoringPage />} />
        <Route path="/deployment" element={<DeploymentStatusPage liveState={liveState} />} />
        <Route path="/settings" element={<SettingsPage />} />
        <Route path="*" element={<Navigate to="/" replace />} />
      </Routes>
    </TerminalLayout>
  );
}

export default function App() {
  return (
    <ErrorBoundary>
      <AuthProvider>
        <BrowserRouter>
          <TerminalAppShell />
        </BrowserRouter>
      </AuthProvider>
    </ErrorBoundary>
  );
}
