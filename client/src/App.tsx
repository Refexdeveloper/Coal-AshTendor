import type { ReactNode } from "react";
import { BrowserRouter, Navigate, Route, Routes } from "react-router-dom";
import AdminPage from "@client/pages/admin/Admin";
import CostingAdminPage from "@client/pages/admin/CostingAdmin";
import GemResultsAdminPage from "@client/pages/admin/GemResultsAdmin";
import LoginPage, { AdminLoginPage } from "@client/pages/Login";
import AppLayout from "@client/layout/AppLayout";
import { canSeeBondBoards, canSeeSalesExtras } from "@client/layout/navConfig";
import { useActor } from "@client/api/session";
import NewTenderPage from "@client/pages/tenders/NewTender";
import NotificationsPage from "@client/pages/Notifications";
import EmailLogsPage from "@client/pages/EmailLogs";
import DashboardPage from "@client/pages/Dashboard";
import PortalsPage from "@client/pages/portals/Portals";
import FoundTendersPage from "@client/pages/portals/FoundTenders";
import AiDashboardPage from "@client/pages/portals/AiDashboard";
import RegisterPage from "@client/pages/Register";
import ReportsPage from "@client/pages/Reports";
import UserReportPage from "@client/pages/UserReport";
import WhatsAppLogsPage from "@client/pages/WhatsAppLogs";
import TenderPage from "@client/pages/tenders/TenderDetail";
import BgLetterPage from "@client/pages/tenders/BgLetter";
import WorklistPage from "@client/pages/Worklist";
import BondsPage from "@client/pages/bonds/Bonds";
import BondDetailPage from "@client/pages/bonds/BondDetail";
import GuaranteesPage from "@client/pages/guarantees/Guarantees";
import GuaranteeDetailPage from "@client/pages/guarantees/GuaranteeDetail";

/** Blocks Sales Team from restricted routes. */
function RoleGate({ allow, children }: { allow: (role: string) => boolean; children: ReactNode }) {
  const user = useActor();
  if (!allow(user.role)) return <Navigate to="/" replace />;
  return children;
}

export default function App() {
  return (
    <BrowserRouter>
      <Routes>
      <Route path="/login" element={<LoginPage />} />
      <Route path="/admin/login" element={<AdminLoginPage />} />
      <Route path="/tenders/:id/bg-letter" element={<BgLetterPage />} />
      <Route element={<AppLayout />}>
        <Route index element={<DashboardPage />} />
        <Route path="worklist" element={<WorklistPage />} />
        <Route path="register" element={<RegisterPage />} />
        <Route path="tenders/new" element={<NewTenderPage />} />
        <Route path="tenders/:id" element={<TenderPage />} />
        <Route path="bonds" element={<RoleGate allow={canSeeBondBoards}><BondsPage /></RoleGate>} />
        <Route path="bonds/:id" element={<RoleGate allow={canSeeBondBoards}><BondDetailPage /></RoleGate>} />
        <Route path="guarantees" element={<RoleGate allow={canSeeBondBoards}><GuaranteesPage /></RoleGate>} />
        <Route path="guarantees/:id" element={<RoleGate allow={canSeeBondBoards}><GuaranteeDetailPage /></RoleGate>} />
        <Route path="reports" element={<RoleGate allow={(role) => role === "ADMIN"}><ReportsPage /></RoleGate>} />
        <Route path="reports/users" element={<RoleGate allow={canSeeSalesExtras}><UserReportPage /></RoleGate>} />
        <Route path="notifications" element={<NotificationsPage />} />
        <Route path="email-logs" element={<EmailLogsPage />} />
        <Route path="whatsapp-logs" element={<WhatsAppLogsPage />} />
        <Route path="portals" element={<RoleGate allow={canSeeSalesExtras}><PortalsPage /></RoleGate>} />
        <Route path="ai-dashboard" element={<RoleGate allow={canSeeSalesExtras}><AiDashboardPage /></RoleGate>} />
        <Route path="found-tenders" element={<RoleGate allow={canSeeSalesExtras}><FoundTendersPage /></RoleGate>} />
        <Route path="admin" element={<AdminPage />} />
        <Route path="admin/costing" element={<CostingAdminPage />} />
        <Route path="admin/gem-results" element={<GemResultsAdminPage />} />
        <Route path="*" element={<p className="panel">That page does not exist.</p>} />
      </Route>
      </Routes>
    </BrowserRouter>
  );
}
