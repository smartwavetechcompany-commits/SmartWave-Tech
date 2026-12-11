import React from 'react';
import { BrowserRouter as Router, Routes, Route, Navigate, useLocation } from 'react-router-dom';
import { AuthProvider, useAuth } from './contexts/AuthContext';
import { useSettings } from './hooks/useSettings';
import { isPasswordExpired } from './utils/policyUtils';
import { EmailAuthProvider, reauthenticateWithCredential } from 'firebase/auth';
import { auth } from './firebase';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { Sidebar } from './components/Sidebar';
import { WifiOff, RefreshCw, ShieldCheck, ShieldAlert } from 'lucide-react';
import { toast } from 'sonner';
import { AuthPage } from './components/AuthPage';
import { Dashboard } from './components/Dashboard';
import { SuperAdmin } from './components/SuperAdmin';
import { GlobalErrorBoundary } from './components/GlobalErrorBoundary';
import { ModuleErrorBoundary } from './components/ModuleErrorBoundary';
import { Rooms } from './components/Rooms';
import { FrontDesk } from './components/FrontDesk';
import { StaffManagement } from './components/StaffManagement';
import { AdminSettings } from './components/AdminSettings';
import { Settings } from './components/Settings';
import { Housekeeping } from './components/Housekeeping';
import { FandB } from './components/FandB';
import { Inventory } from './components/Inventory';
import { Maintenance } from './components/Maintenance';
import { GuestManagement } from './components/GuestManagement';
import { CorporateManagement } from './components/CorporateManagement';
import { OperationsDashboard } from './components/OperationsDashboard';
import { Finance } from './components/Finance';
import { OutstandingGuestLedger } from './components/OutstandingGuestLedger';
import { PromotionsManagement } from './components/PromotionsManagement';
import { Reports } from './components/Reports';
import { BreakfastList } from './components/BreakfastList';
import { DSSGuestReport } from './components/DSSGuestReport';
import { RoomStatusDashboard } from './components/RoomStatusDashboard';
import { Notifications } from './components/Notifications';
import { AuditLogs } from './components/AuditLogs';
import { Tasks } from './components/Tasks';
import { TopBar } from './components/TopBar';
import { PermissionGuard, useModuleAccess } from './components/PermissionGuard';
import { cn } from './utils';
import { motion, AnimatePresence } from 'motion/react';

import { Toaster } from 'sonner';

import { SubscriptionExpiredPage } from './components/SubscriptionExpiredPage';
import { OnboardingTour } from './components/OnboardingTour';
import { CommandPalette } from './components/CommandPalette';
import { ForcePasswordChangeModal } from './components/ForcePasswordChangeModal';
import { AccountSuspendedModal } from './components/AccountSuspendedModal';
import { ResetPasswordPage } from './components/ResetPasswordPage';
import { SetPasswordPage } from './components/SetPasswordPage';
import { LandingLoadingScreen } from './components/LandingLoadingScreen';
import { EmailTemplatesPage } from './modules/emailCustomization/ui/EmailTemplatesPage';
import { emailCustomizationApi } from './modules/emailCustomization/ui/apiClient';
import { recordAuthDiagnostic } from './utils/authDiagnosticLog';
import { repairMissingCheckedOutOverstayPokk4e } from './services/ledgerService';

function DashboardRoute() {
  const { profile } = useAuth();
  const { canAccessPMSModule } = useModuleAccess();

  if (!profile) return null;
  if (profile.role === 'superAdmin' || profile.role === 'hotelAdmin' || (profile.role as string) === 'hotel_admin') {
    return <Dashboard />;
  }

  if (canAccessPMSModule('dashboard')) {
    return <Dashboard />;
  }

  // Find first assigned module route for regular staff
  const moduleRoutes: Record<string, string> = {
    reservations: '/operations',
    frontDesk: '/front-desk',
    rooms: '/rooms',
    housekeeping: '/housekeeping',
    kitchen: '/f-and-b',
    inventory: '/inventory',
    maintenance: '/maintenance',
    guests: '/guests',
    corporate: '/corporate',
    finance: '/finance',
    reports: '/reports',
    staff: '/staff',
    settings: '/settings',
    email_templates: '/email-templates'
  };

  const moduleCheckOrder = ['reservations', 'frontDesk', 'rooms', 'housekeeping', 'kitchen', 'inventory', 'maintenance', 'guests', 'corporate', 'finance', 'reports', 'staff', 'settings', 'email_templates'];
  for (const mod of moduleCheckOrder) {
    if (canAccessPMSModule(mod) && moduleRoutes[mod]) {
      return <Navigate to={moduleRoutes[mod]} replace />;
    }
  }

  return (
    <div className="p-12 text-center flex flex-col items-center justify-center space-y-4">
      <div className="w-16 h-16 rounded-full bg-amber-500/10 flex items-center justify-center text-amber-500">
        <ShieldCheck size={32} />
      </div>
      <div className="space-y-1">
        <h2 className="text-xl font-bold text-zinc-50">No Modules Assigned</h2>
        <p className="text-sm text-zinc-400">Please contact your Hotel Administrator to assign operational modules to your account.</p>
      </div>
    </div>
  );
}

function AppContent() {
  const { user, loading, profile, hotel, isSubscriptionActive, isOffline, retryConnection, hasHotelError, theme } = useAuth();
  const { settings: liveSettings } = useSettings(hotel?.id || (profile?.hotelId && profile.hotelId !== 'system' ? profile.hotelId : undefined));
  const { canAccessPMSModule } = useModuleAccess();
  const [sidebarOpen, setSidebarOpen] = React.useState(false);
  const [resetCompletedInfo, setResetCompletedInfo] = React.useState<{ email?: string; message?: string } | null>(null);
  const [showAdminMfaModal, setShowAdminMfaModal] = React.useState(false);
  const [mfaPassword, setMfaPassword] = React.useState('');
  const [verifyingMfa, setVerifyingMfa] = React.useState(false);
  const [mfaSessionVersion, setMfaSessionVersion] = React.useState(0);
  const location = useLocation();

  const searchParams = new URLSearchParams(location.search);
  const resetTokenParam = searchParams.get('resetToken') || searchParams.get('token');
  const oobCodeParam = searchParams.get('oobCode') || searchParams.get('code');
  const modeParam = searchParams.get('mode');
  
  // Detect activation or password reset flows
  const isSetPasswordRoute = location.pathname === '/set-password' || location.pathname === '/token-act';
  const isResetFlow = !!resetTokenParam || (modeParam === 'resetPassword') || !!oobCodeParam || isSetPasswordRoute || location.pathname === '/reset-password';

  const currency: 'NGN' | 'USD' = hotel?.defaultCurrency || 'NGN';
  const exchangeRate: number = hotel?.exchangeRate || 1500;
  const activeSecuritySettings = liveSettings?.security || hotel?.settings?.security;
  const scheduledReportsAllowed =
    (liveSettings?.reporting?.allowScheduledReports ?? hotel?.settings?.reporting?.allowScheduledReports) === true;

  // Dynamic branding: Update document title to Hotel Name so browser tab and print headers reflect their hotel
  React.useEffect(() => {
    if (hotel?.name) {
      document.title = `${hotel.name} | Property Management System`;
    } else {
      document.title = 'Hotel Property Management System';
    }
  }, [hotel?.name]);

  // Close sidebar on route change (mobile)
  React.useEffect(() => {
    setSidebarOpen(false);
  }, [location.pathname]);

  // Silent background heartbeat for Automated Daily Operations Report schedule
  // Strictly gated by Admin Controls -> Reporting -> Automated Email Reports (`allowScheduledReports`).
  const dailyOpsActiveHotelId =
    hotel?.id || (profile?.hotelId && profile.hotelId !== 'system' ? profile.hotelId : '');
  const canTriggerDailyOpsHeartbeat = Boolean(
    user &&
      profile &&
      profile.status === 'active' &&
      !profile.forcePasswordChange &&
      scheduledReportsAllowed &&
      dailyOpsActiveHotelId &&
      (profile.role === 'hotelAdmin' ||
        (profile.role as string) === 'hotel_admin' ||
        profile.role === 'superAdmin' ||
        canAccessPMSModule('email_templates'))
  );

  React.useEffect(() => {
    if (!canTriggerDailyOpsHeartbeat || !dailyOpsActiveHotelId) return;
    let cancelled = false;

    const runCheck = () => {
      if (cancelled) return;
      void emailCustomizationApi.checkDailyOpsDue(dailyOpsActiveHotelId).catch(() => {});
    };

    const initialTimer = window.setTimeout(runCheck, 5_000);
    const intervalTimer = window.setInterval(runCheck, 30_000);

    return () => {
      cancelled = true;
      window.clearTimeout(initialTimer);
      window.clearInterval(intervalTimer);
    };
  }, [canTriggerDailyOpsHeartbeat, dailyOpsActiveHotelId]);

  React.useEffect(() => {
    if (
      !user ||
      !profile ||
      profile.status !== 'active' ||
      profile.forcePasswordChange ||
      !hotel?.id
    ) {
      return;
    }
    const isAdmin =
      profile.role === 'hotelAdmin' ||
      (profile.role as string) === 'hotel_admin' ||
      profile.role === 'superAdmin';
    if (!isAdmin) return;

    void repairMissingCheckedOutOverstayPokk4e(hotel, profile);
  }, [user, profile, hotel]);

  // Temporary auth diagnostic: detect unexpected UI gate transitions away from active workspace
  const prevAppGateRef = React.useRef<string>('init');
  React.useEffect(() => {
    if (loading) return;
    let nextGate = 'active';
    if (!user) nextGate = 'no-user-authpage';
    else if (!profile) nextGate = 'no-profile-authpage';
    else if (profile.status === 'suspended') nextGate = 'suspended-modal';
    else {
      const expCheck = isPasswordExpired(profile, activeSecuritySettings?.forcePasswordResetDays);
      if (profile.forcePasswordChange || (expCheck.expired && profile.role !== 'superAdmin')) {
        nextGate = 'force-password-change';
      } else if (!isSubscriptionActive && profile.role !== 'superAdmin') {
        nextGate = 'subscription-expired';
      }
    }
    const prevGate = prevAppGateRef.current;
    prevAppGateRef.current = nextGate;
    if (prevGate === 'active' && nextGate !== 'active') {
      recordAuthDiagnostic(
        nextGate === 'no-profile-authpage' ? 'profile-missing-redirect' : 'auth-state-null',
        {
          uid: user?.uid || null,
          user: user || null,
          detail: `App gate transitioned from active -> ${nextGate} on route ${location.pathname}`,
        }
      );
    }
  }, [loading, user, profile, activeSecuritySettings?.forcePasswordResetDays, isSubscriptionActive, location.pathname]);

  if (loading) {
    return <LandingLoadingScreen />;
  }

  // If user is already active and verified, redirect away from bare activation routes to main application immediately
  const isUserActive = Boolean(user && profile && profile.status === 'active' && !profile.forcePasswordChange);
  const hasExplicitPasswordReset = Boolean(resetTokenParam || oobCodeParam || modeParam === 'resetPassword');

  if (isUserActive && (isSetPasswordRoute || location.pathname === '/reset-password') && !hasExplicitPasswordReset) {
    return <Navigate to="/" replace />;
  }

  // Intercept password reset/activation link (always allow explicit password reset links, including Hotel Admin self-reset)
  if (isResetFlow && (!isUserActive || hasExplicitPasswordReset)) {
    return (
      <>
        <Toaster position="top-right" theme={theme} richColors />
        {(oobCodeParam || isSetPasswordRoute) && !resetTokenParam ? (
          <SetPasswordPage
            onNavigateToLogin={(prefilledEmail, msg) => {
              setResetCompletedInfo({ email: prefilledEmail, message: msg });
              if (typeof window !== 'undefined') {
                window.location.replace('/');
              }
            }}
          />
        ) : (
          <ResetPasswordPage
            tokenParam={resetTokenParam || ''}
            emailParam={searchParams.get('email') || ''}
            onNavigateToLogin={(prefilledEmail, msg) => {
              setResetCompletedInfo({ email: prefilledEmail, message: msg });
              if (typeof window !== 'undefined') {
                window.location.replace('/');
              }
            }}
          />
        )}
      </>
    );
  }

  // If no user is logged in, show AuthPage
  if (!user) {
    const sessionEmail = typeof window !== 'undefined' ? sessionStorage.getItem('pms_prefilled_email') : null;
    const sessionMsg = typeof window !== 'undefined' ? sessionStorage.getItem('pms_login_success_msg') : null;
    return (
      <>
        <Toaster position="top-right" theme={theme} richColors />
        <AuthPage 
          initialEmail={resetCompletedInfo?.email || sessionEmail || undefined}
          initialSuccessMessage={resetCompletedInfo?.message || sessionMsg || undefined}
        />
      </>
    );
  }

  // If user is logged in but has no profile, they need to complete registration
  if (!profile) {
    return (
      <>
        <Toaster position="top-right" theme="dark" richColors />
        <AuthPage />
      </>
    );
  }

  // If user is suspended, lock them out immediately
  if (profile.status === 'suspended') {
    return (
      <>
        <Toaster position="top-right" theme="dark" richColors />
        <AccountSuspendedModal />
      </>
    );
  }

  // If user must change password on first login, after admin reset, OR password expiry policy elapsed
  const passwordExpiryStatus = isPasswordExpired(profile, activeSecuritySettings?.forcePasswordResetDays);
  if (profile.forcePasswordChange || (passwordExpiryStatus.expired && profile.role !== 'superAdmin')) {
    return (
      <>
        <Toaster position="top-right" theme="dark" richColors />
        <ForcePasswordChangeModal />
      </>
    );
  }

  // If subscription is expired and user is not superAdmin, show Expired page
  if (!isSubscriptionActive && profile.role !== 'superAdmin') {
    // If hotel is still resolving for a hotel staff/admin account, keep showing landing loader to eliminate any interim flicker
    if (!hotel && !hasHotelError && profile.hotelId && profile.hotelId !== 'system') {
      return <LandingLoadingScreen />;
    }
    return (
      <>
        <Toaster position="top-right" theme="dark" richColors />
        <SubscriptionExpiredPage />
      </>
    );
  }

  return (
    <div className="flex h-screen h-[100dvh] bg-zinc-950 overflow-hidden relative">
      <Toaster position="top-right" theme="dark" richColors />
      
      {isOffline && (
        <div className="fixed top-0 left-0 right-0 z-[100] bg-red-500 text-white px-4 py-2 flex items-center justify-center gap-4 animate-in slide-in-from-top duration-300">
          <div className="flex items-center gap-2">
            <WifiOff size={16} />
            <span className="text-sm font-bold">You are currently offline. Some features may be unavailable.</span>
          </div>
          <button 
            onClick={retryConnection}
            className="flex items-center gap-1 px-3 py-1 bg-white/20 hover:bg-white/30 rounded-lg text-xs font-bold transition-all"
          >
            <RefreshCw size={12} />
            Retry Connection
          </button>
        </div>
      )}

      <OnboardingTour />
      <CommandPalette />
      
      {/* Overlay for mobile sidebar */}
      <AnimatePresence>
        {sidebarOpen && (
          <motion.div 
            initial={{ opacity: 0 }}
            animate={{ opacity: 1 }}
            exit={{ opacity: 0 }}
            onClick={() => setSidebarOpen(false)}
            className="fixed inset-0 bg-black/60 backdrop-blur-sm z-[50] lg:hidden"
          />
        )}
      </AnimatePresence>

      <div className={cn(
        "fixed inset-y-0 left-0 z-[60] lg:static lg:block transition-transform duration-300 transform print:hidden",
        sidebarOpen ? "translate-x-0" : "-translate-x-full lg:translate-x-0"
      )}>
        <Sidebar onClose={() => setSidebarOpen(false)} />
      </div>

      <main className="flex-1 flex flex-col overflow-hidden w-full print:overflow-visible print:h-auto print:block">
        <div className="print:hidden">
          <TopBar onMenuClick={() => setSidebarOpen(true)} />
        </div>
        {(() => {
          const isAdminAccount = profile.role === 'hotelAdmin' || profile.staffRole === 'admin';
          const mfaRequired = activeSecuritySettings?.require2FAForAdmins === true && isAdminAccount;
          const mfaStorageKey = `pms_admin_mfa_verified_${user.uid}`;
          const hasMfaVerified =
            mfaSessionVersion >= 0 &&
            typeof sessionStorage !== 'undefined' &&
            sessionStorage.getItem(mfaStorageKey) === '1';
          if (!mfaRequired || hasMfaVerified) return null;
          return (
            <div className="print:hidden px-4 py-2 bg-amber-500/10 border-b border-amber-500/30 flex items-center justify-between gap-3">
              <div className="flex items-center gap-2 text-xs text-amber-200">
                <ShieldAlert size={15} className="text-amber-400 shrink-0" />
                <span>
                  <strong className="font-bold">Admin MFA Enforcement Active:</strong> Verify your administrator session credentials per Admin Controls → Hardened Security.
                </span>
              </div>
              <button
                type="button"
                onClick={() => setShowAdminMfaModal(true)}
                className="px-3 py-1 rounded-lg bg-amber-500 hover:bg-amber-400 text-zinc-950 text-xs font-bold shrink-0 cursor-pointer transition-colors"
              >
                Verify Session
              </button>
            </div>
          );
        })()}
        {showAdminMfaModal && (
          <div className="fixed inset-0 z-[120] bg-black/80 backdrop-blur-sm flex items-center justify-center p-4">
            <form
              onSubmit={async (e) => {
                e.preventDefault();
                if (!auth.currentUser || !user?.email || !mfaPassword) return;
                setVerifyingMfa(true);
                try {
                  const cred = EmailAuthProvider.credential(user.email, mfaPassword);
                  await reauthenticateWithCredential(auth.currentUser, cred);
                  if (typeof sessionStorage !== 'undefined') {
                    sessionStorage.setItem(`pms_admin_mfa_verified_${user.uid}`, '1');
                  }
                  setMfaSessionVersion((v) => v + 1);
                  setShowAdminMfaModal(false);
                  setMfaPassword('');
                  toast.success('Administrator session credentials verified.');
                } catch (err: any) {
                  toast.error(err?.message || 'Verification failed. Please check your password.');
                } finally {
                  setVerifyingMfa(false);
                }
              }}
              className="w-full max-w-md bg-zinc-900 border border-zinc-800 rounded-2xl p-6 space-y-4 shadow-2xl"
            >
              <div className="flex items-center gap-3">
                <div className="w-10 h-10 rounded-xl bg-amber-500/15 text-amber-400 flex items-center justify-center">
                  <ShieldCheck size={20} />
                </div>
                <div>
                  <h3 className="text-sm font-bold text-zinc-100">Verify Administrator Session</h3>
                  <p className="text-xs text-zinc-400">Re-authenticate {user.email} for Admin Controls MFA compliance.</p>
                </div>
              </div>
              <input
                type="password"
                required
                value={mfaPassword}
                onChange={(e) => setMfaPassword(e.target.value)}
                placeholder="Enter current administrator password"
                className="w-full px-3.5 py-2.5 rounded-xl bg-zinc-950 border border-zinc-800 text-sm text-zinc-100 focus:outline-none focus:border-amber-500"
              />
              <div className="flex items-center justify-end gap-2">
                <button
                  type="button"
                  onClick={() => {
                    setShowAdminMfaModal(false);
                    setMfaPassword('');
                  }}
                  className="px-3.5 py-2 rounded-xl text-xs font-semibold text-zinc-400 hover:text-zinc-200 cursor-pointer"
                >
                  Later
                </button>
                <button
                  type="submit"
                  disabled={verifyingMfa || !mfaPassword}
                  className="px-4 py-2 rounded-xl bg-amber-500 hover:bg-amber-400 disabled:opacity-50 text-zinc-950 text-xs font-bold cursor-pointer"
                >
                  {verifyingMfa ? 'Verifying...' : 'Confirm Identity'}
                </button>
              </div>
            </form>
          </div>
        )}
        <div className="flex-1 overflow-y-auto relative print:overflow-visible print:h-auto">
          <ModuleErrorBoundary key={location.pathname}>
            <AnimatePresence mode="wait">
            <Routes location={location} key={location.pathname}>
            <Route path="/" element={<DashboardRoute />} />
            <Route path="/rooms" element={
              <PermissionGuard moduleId="rooms" showError>
                <Rooms />
              </PermissionGuard>
            } />
            <Route path="/room-status" element={
              <PermissionGuard moduleId="room_status" showError>
                <RoomStatusDashboard />
              </PermissionGuard>
            } />
            <Route path="/breakfast-list" element={
              <PermissionGuard moduleId="breakfast_list" showError>
                <BreakfastList />
              </PermissionGuard>
            } />
            <Route path="/dss-report" element={
              <PermissionGuard moduleId="dss_report" showError>
                <DSSGuestReport />
              </PermissionGuard>
            } />
            <Route path="/front-desk" element={
              <PermissionGuard moduleId="reservations" showError>
                <FrontDesk />
              </PermissionGuard>
            } />
            <Route path="/housekeeping" element={
              <PermissionGuard moduleId="housekeeping" showError>
                <Housekeeping />
              </PermissionGuard>
            } />
            <Route path="/f-and-b" element={
              <PermissionGuard moduleId="kitchen" showError>
                <FandB />
              </PermissionGuard>
            } />
            <Route path="/inventory" element={
              <PermissionGuard moduleId="inventory" showError>
                <Inventory />
              </PermissionGuard>
            } />
            <Route path="/maintenance" element={
              <PermissionGuard moduleId="maintenance" showError>
                <Maintenance />
              </PermissionGuard>
            } />
            <Route path="/guests" element={
              <PermissionGuard moduleId="guests" showError>
                <GuestManagement />
              </PermissionGuard>
            } />
            <Route path="/corporate" element={
              <PermissionGuard moduleId="corporate" showError>
                <CorporateManagement />
              </PermissionGuard>
            } />
            <Route path="/operations" element={
              <PermissionGuard moduleId="operations" showError>
                <OperationsDashboard />
              </PermissionGuard>
            } />
            <Route path="/finance" element={
              <PermissionGuard moduleId="finance" showError>
                <Finance />
              </PermissionGuard>
            } />
            <Route path="/debt-ledger" element={
              <PermissionGuard moduleId="debt_ledger" showError>
                <div className="p-4 sm:p-8 h-full">
                  <OutstandingGuestLedger 
                    hotel={hotel} 
                    profile={profile} 
                    currency={currency} 
                    exchangeRate={exchangeRate} 
                  />
                </div>
              </PermissionGuard>
            } />
            <Route path="/reports" element={
              <PermissionGuard moduleId="reports" showError>
                <Reports />
              </PermissionGuard>
            } />
            <Route path="/super-admin" element={
              <PermissionGuard permission="access_super_admin">
                <GlobalErrorBoundary>
                  <SuperAdmin />
                </GlobalErrorBoundary>
              </PermissionGuard>
            } />
            <Route path="/staff" element={
              <PermissionGuard moduleId="staff" showError>
                <StaffManagement />
              </PermissionGuard>
            } />
            <Route path="/admin-settings" element={
              <PermissionGuard moduleId="settings" showError>
                <AdminSettings />
              </PermissionGuard>
            } />
            <Route path="/email-templates" element={
              <PermissionGuard moduleId="email_templates" showError>
                <EmailTemplatesPage />
              </PermissionGuard>
            } />
            <Route path="/promotions" element={
              <PermissionGuard moduleId="promotions" showError>
                <PromotionsManagement />
              </PermissionGuard>
            } />
            <Route path="/activity-logs" element={
              <PermissionGuard moduleId="activity_logs" showError>
                <div className="p-4 sm:p-8 h-full">
                  <AuditLogs />
                </div>
              </PermissionGuard>
            } />
            <Route path="/tasks" element={
              <PermissionGuard moduleId="tasks" showError>
                <Tasks />
              </PermissionGuard>
            } />
            <Route path="/settings" element={
              <PermissionGuard permission="view_settings" showError>
                <Settings />
              </PermissionGuard>
            } />

            {/* Alias & Friendly Redirect Routes */}
            <Route path="/reservations" element={<Navigate to="/operations" replace />} />
            <Route path="/food-beverage" element={<Navigate to="/f-and-b" replace />} />
            <Route path="/food-and-beverage" element={<Navigate to="/f-and-b" replace />} />
            <Route path="/kitchen" element={<Navigate to="/f-and-b" replace />} />
            <Route path="/debtors" element={<Navigate to="/debt-ledger" replace />} />
            <Route path="/guest-ledger" element={<Navigate to="/debt-ledger" replace />} />
            <Route path="/audit-logs" element={<Navigate to="/activity-logs" replace />} />
            <Route path="*" element={<div className="p-8 text-zinc-500">Module under development...</div>} />
          </Routes>
        </AnimatePresence>
        </ModuleErrorBoundary>
      </div>
    </main>
  </div>
);
}

import { queryClient } from './queryClient';
import { RequestManagerProvider } from './contexts/RequestManagerContext';

export default function App() {
  return (
    <QueryClientProvider client={queryClient}>
      <GlobalErrorBoundary>
        <AuthProvider>
          <RequestManagerProvider>
            <Router>
              <AppContent />
            </Router>
          </RequestManagerProvider>
        </AuthProvider>
      </GlobalErrorBoundary>
    </QueryClientProvider>
  );
}
