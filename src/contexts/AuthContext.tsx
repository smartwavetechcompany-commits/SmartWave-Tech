import React, { createContext, useContext, useEffect, useLayoutEffect, useState, useMemo, useCallback, useRef } from 'react';
import { onAuthStateChanged, User, signOut as fbSignOut } from 'firebase/auth';
import { doc, onSnapshot, getDoc, collection, query, where, getDocs, setDoc, updateDoc } from 'firebase/firestore';
import { auth, db, handleFirestoreError } from '../firebase';
import { database } from '../utils/database';
import { UserProfile, Hotel, SystemSettings, OperationType, HotelSettings, CustomRole, ActiveSession } from '../types';
import { DEFAULT_SETTINGS } from '../constants';
import { settingsManager, mergeHotelSettings } from '../services/settingsManager';
import { Permission, hasPermission as checkUserPermission } from '../utils/permissions';
import { computeAuthLoadingState } from '../utils/rbacNavigation';
import { logActivity } from '../utils/activityLogger';
import { toast } from 'sonner';
import { queryClient } from '../queryClient';
import { safeStringify } from '../utils';
import {
  IDLE_ACTIVITY_EVENTS,
  ACTIVITY_THROTTLE_MS,
  parseSessionTimeoutMinutes,
  evaluateIdleTimeout,
  getIdleActivityStorageKey,
  readStoredLastActivity,
  writeStoredLastActivity,
  clearStoredLastActivity,
  getOrCreateBrowserInstanceId,
  shouldRevokeExistingSessionOnLogin,
} from '../utils/sessionIdleUtils';
import {
  recordAuthDiagnostic,
  markAuthDiagLoginAt,
  getAuthDiagLoginAt,
  broadcastSignoutToOtherTabs,
  checkRecentCrossTabSignout,
  registerAuthDiagConfigProvider,
} from '../utils/authDiagnosticLog';

const SUPER_ADMIN_EMAILS = ['admin@tyyltech.com', 'smartwavetechcompany@gmail.com'];

export function getClientDeviceInfo() {
  const ua = typeof navigator !== 'undefined' ? navigator.userAgent : '';
  let browser = 'Unknown Browser';
  if (ua.includes('Firefox')) browser = 'Firefox';
  else if (ua.includes('Edg')) browser = 'Edge';
  else if (ua.includes('Chrome')) browser = 'Chrome';
  else if (ua.includes('Safari')) browser = 'Safari';

  let os = 'Unknown OS';
  if (ua.includes('Win')) os = 'Windows';
  else if (ua.includes('Mac')) os = 'macOS';
  else if (ua.includes('Linux')) os = 'Linux';
  else if (ua.includes('Android')) os = 'Android';
  else if (ua.includes('iPhone') || ua.includes('iPad')) os = 'iOS';

  const isMobile = /Mobi|Android/i.test(ua);
  const device = isMobile ? 'Mobile' : 'Desktop';

  return {
    browser,
    os,
    device,
    screen: typeof window !== 'undefined' ? `${window.screen.width}x${window.screen.height}` : 'N/A',
    userAgent: ua,
    language: typeof navigator !== 'undefined' ? navigator.language : 'en'
  };
}

interface AuthContextType {
  user: User | null;
  profile: UserProfile | null;
  hotel: Hotel | null;
  customRoles: CustomRole[];
  loading: boolean;
  isSubscriptionActive: boolean;
  currency: 'NGN' | 'USD';
  setCurrency: (currency: 'NGN' | 'USD') => void;
  exchangeRate: number;
  systemSettings: SystemSettings | null;
  theme: 'light' | 'dark';
  setTheme: (theme: 'light' | 'dark') => void;
  isOffline: boolean;
  retryConnection: () => void;
  setSelectedHotelId: (id: string | null) => void;
  currentSessionId: string | null;
  hasPermission: (permission: Permission) => boolean;
  signOut: (reasonOrEvent?: unknown, detail?: string) => Promise<void>;
  hasHotelError: boolean;
}

const AuthContext = createContext<AuthContextType | undefined>(undefined);

export function AuthProvider({ children }: { children: React.ReactNode }) {
  const [user, setUser] = useState<User | null>(null);
  const [profile, setProfile] = useState<UserProfile | null>(null);
  const [hotel, setHotel] = useState<Hotel | null>(null);
  const [customRoles, setCustomRoles] = useState<CustomRole[]>([]);
  const [authResolved, setAuthResolved] = useState(false);
  const [profileResolved, setProfileResolved] = useState(false);
  const [hotelResolved, setHotelResolved] = useState(false);
  const [customRolesResolved, setCustomRolesResolved] = useState(false);
  const [hasProfileError, setHasProfileError] = useState(false);
  const [hasHotelError, setHasHotelError] = useState(false);
  const [currentSessionId, setCurrentSessionId] = useState<string | null>(() => {
    return typeof sessionStorage !== 'undefined' ? sessionStorage.getItem('pms_session_id') : null;
  });
  const isSigningOutRef = useRef(false);
  const localSignoutReasonRef = useRef<string | null>(null);
  const currentAuthUidRef = useRef<string | null>(null);
  const activeSessionIdRef = useRef<string | null>(currentSessionId);
  const enforcedSingleLoginSessionRef = useRef<string | null>(null);
  const profileHotelIdRef = useRef<string | undefined>(undefined);
  const userUidRef = useRef<string | undefined>(undefined);
  profileHotelIdRef.current = profile?.hotelId;
  userUidRef.current = user?.uid;
  const [currency, setCurrencyState] = useState<'NGN' | 'USD'>(() => {
    return (typeof localStorage !== 'undefined' ? localStorage.getItem('pms_currency') as 'NGN' | 'USD' : null) || 'NGN';
  });
  const [theme, setThemeState] = useState<'light' | 'dark'>(() => {
    return (typeof localStorage !== 'undefined' ? localStorage.getItem('pms_theme') as 'light' | 'dark' : null) || 'dark';
  });
  const [systemSettings, setSystemSettings] = useState<SystemSettings | null>(null);
  const [isOffline, setIsOffline] = useState(false);
  const [selectedHotelId, setSelectedHotelIdState] = useState<string | null>(() => {
    return typeof localStorage !== 'undefined' ? localStorage.getItem('pms_selected_hotel_id') : null;
  });

  // Loading state remains true until auth is settled and necessary profile/hotel/custom-role documents are resolved
  const loading = useMemo(() => {
    return computeAuthLoadingState({
      authResolved,
      hasUser: Boolean(user),
      profileResolved,
      profile,
      hotelResolved,
      customRolesResolved,
    });
  }, [authResolved, user, profileResolved, profile, hotelResolved, customRolesResolved]);

  const setSelectedHotelId = (id: string | null) => {
    setSelectedHotelIdState(id);
    if (id) {
      localStorage.setItem('pms_selected_hotel_id', id);
    } else {
      localStorage.removeItem('pms_selected_hotel_id');
    }
  };

  const retryConnection = () => {
    setIsOffline(false);
    recordAuthDiagnostic('version/service-worker reload', {
      uid: userUidRef.current,
      user: auth.currentUser,
      detail: 'retryConnection triggered window.location.reload()',
    });
    window.location.reload();
  };

  const setCurrency = (newCurrency: 'NGN' | 'USD') => {
    setCurrencyState(newCurrency);
    localStorage.setItem('pms_currency', newCurrency);
  };

  const setTheme = (newTheme: 'light' | 'dark') => {
    setThemeState(newTheme);
    localStorage.setItem('pms_theme', newTheme);
    if (typeof document !== 'undefined') {
      document.documentElement.classList.toggle('dark', newTheme === 'dark');
    }
  };

  // Sign out helper
  const signOut = useCallback(async (reasonOrEvent?: unknown, detail?: string) => {
    if (isSigningOutRef.current) return;
    isSigningOutRef.current = true;
    const resolvedReason =
      typeof reasonOrEvent === 'string' && reasonOrEvent.trim().length > 0
        ? reasonOrEvent.trim()
        : 'manual-sign-out';
    localSignoutReasonRef.current = resolvedReason;

    const sessionIdToRevoke =
      activeSessionIdRef.current ||
      (typeof sessionStorage !== 'undefined' ? sessionStorage.getItem('pms_session_id') : null);
    const activeHotelId = profileHotelIdRef.current;
    const activeUid = userUidRef.current || auth.currentUser?.uid || null;

    recordAuthDiagnostic(resolvedReason, {
      uid: activeUid,
      user: auth.currentUser,
      detail: detail || (resolvedReason === 'manual-sign-out' ? 'User clicked Sign Out / signOut() invoked' : undefined),
    });
    broadcastSignoutToOtherTabs(resolvedReason);

    try {
      if (typeof sessionStorage !== 'undefined') {
        sessionStorage.removeItem('pms_session_id');
        sessionStorage.removeItem('pms_session_uid');
      }
      clearStoredLastActivity(activeUid);
      activeSessionIdRef.current = null;
      setCurrentSessionId(null);
      settingsManager.cleanup();
      if (sessionIdToRevoke && activeHotelId && activeHotelId !== 'system') {
        const sessionRef = doc(db, 'hotels', activeHotelId, 'sessions', sessionIdToRevoke);
        await updateDoc(sessionRef, {
          status: 'revoked',
          lastActivityAt: new Date().toISOString()
        }).catch(() => {});
      }
      queryClient.clear();
      await fbSignOut(auth);
    } catch (err) {
      console.error('Sign out error:', err);
    } finally {
      activeSessionIdRef.current = null;
      setCurrentSessionId(null);
      isSigningOutRef.current = false;
    }
  }, []);

  // Apply theme class synchronously before paint
  useLayoutEffect(() => {
    const root = document.documentElement;
    if (theme === 'dark') {
      root.classList.add('dark');
    } else {
      root.classList.remove('dark');
    }
  }, [theme]);

  // 1. Auth State Listener
  useEffect(() => {
    let isMounted = true;
    let onlineRetryHandler: (() => void) | null = null;

    const cleanupOnlineRetry = () => {
      if (onlineRetryHandler && typeof window !== 'undefined') {
        window.removeEventListener('online', onlineRetryHandler);
        onlineRetryHandler = null;
      }
    };

    const scheduleSilentOnlineReload = () => {
      if (typeof window === 'undefined' || onlineRetryHandler) return;
      onlineRetryHandler = () => {
        cleanupOnlineRetry();
        if (!isMounted || !auth.currentUser) return;
        auth.currentUser.reload()
          .then(() => {
            if (!isMounted) return;
            if (auth.currentUser) {
              setUser(auth.currentUser);
            }
          })
          .catch(() => {});
      };
      window.addEventListener('online', onlineRetryHandler, { once: true });
    };

    const unsubscribe = onAuthStateChanged(auth, (firebaseUser) => {
      if (!isMounted) return;
      cleanupOnlineRetry();
      
      if (firebaseUser) {
        const isUidChange = currentAuthUidRef.current !== firebaseUser.uid;
        currentAuthUidRef.current = firebaseUser.uid;
        localSignoutReasonRef.current = null;

        if (isUidChange) {
          queryClient.clear();
          const storedUid = typeof sessionStorage !== 'undefined' ? sessionStorage.getItem('pms_session_uid') : null;
          const isSameTabReload = storedUid === firebaseUser.uid;
          if (!isSameTabReload) {
            if (typeof sessionStorage !== 'undefined') {
              sessionStorage.removeItem('pms_session_id');
              sessionStorage.removeItem('pms_session_uid');
            }
            activeSessionIdRef.current = null;
            setCurrentSessionId(null);
            // Fresh sign-in or reopened browser tab: start idle clock cleanly from now
            const nowMs = Date.now();
            writeStoredLastActivity(firebaseUser.uid, nowMs);
            markAuthDiagLoginAt(firebaseUser.uid, nowMs);
          } else if (!getAuthDiagLoginAt(firebaseUser.uid)) {
            markAuthDiagLoginAt(firebaseUser.uid, Date.now());
          }
          setProfile(null);
          setHotel(null);
          setProfileResolved(false);
          setHotelResolved(false);
          setHasProfileError(false);
          setHasHotelError(false);
        }

        // Resolve user immediately so login transitions on the first click without stalling AuthPage behind reload()
        setUser(firebaseUser);
        setAuthResolved(true);

        if (typeof navigator !== 'undefined' && navigator.onLine === false) {
          scheduleSilentOnlineReload();
          return;
        }
        
        firebaseUser.reload()
          .then(() => {
            if (!isMounted || auth.currentUser?.uid !== firebaseUser.uid) return;
            const freshUser = auth.currentUser;
            if (freshUser) {
              setUser(freshUser);
            }
          })
          .catch((err: any) => {
            if (!isMounted) return;
            const code = err?.code || '';
            const message = typeof err?.message === 'string' ? err.message : '';
            const isNetworkError =
              code === 'auth/network-request-failed' ||
              code === 'network-request-failed' ||
              message.includes('network-request-failed') ||
              (typeof navigator !== 'undefined' && navigator.onLine === false);

            if (
              code === 'auth/user-disabled' ||
              code === 'auth/user-token-expired' ||
              code === 'auth/user-not-found' ||
              code === 'auth/invalid-user-token'
            ) {
              localSignoutReasonRef.current = 'token-refresh-failed';
              recordAuthDiagnostic('token-refresh-failed', {
                uid: firebaseUser.uid,
                user: firebaseUser,
                detail: `firebaseUser.reload() rejected (${code})`,
              });
              broadcastSignoutToOtherTabs('token-refresh-failed');
              void fbSignOut(auth);
              return;
            }

            if (isNetworkError) {
              console.warn("Session re-validation deferred due to network connectivity; using active cached session.");
              scheduleSilentOnlineReload();
            } else {
              console.error("Session re-validation error:", err);
            }
          });
      } else {
        const prevUid = currentAuthUidRef.current;
        currentAuthUidRef.current = null;
        if (prevUid && !localSignoutReasonRef.current) {
          const crossTab = checkRecentCrossTabSignout(10_000);
          if (crossTab.detected) {
            recordAuthDiagnostic('cross-tab-signout', {
              uid: prevUid,
              detail: `Triggered by tab ${crossTab.fromTabId} (${crossTab.reason || 'signout'})`,
            });
          } else {
            recordAuthDiagnostic('auth-state-null', {
              uid: prevUid,
              detail: 'onAuthStateChanged fired with null while previously signed in',
            });
          }
        }
        localSignoutReasonRef.current = null;
        queryClient.clear();
        settingsManager.cleanup();
        clearStoredLastActivity(prevUid);
        if (typeof sessionStorage !== 'undefined') {
          sessionStorage.removeItem('pms_session_id');
          sessionStorage.removeItem('pms_session_uid');
        }
        activeSessionIdRef.current = null;
        setCurrentSessionId(null);
        setUser(null);
        setProfile(null);
        setHotel(null);
        setCustomRoles([]);
        setProfileResolved(true);
        setHotelResolved(true);
        setHasProfileError(false);
        setHasHotelError(false);
        setAuthResolved(true);
      }
    });
    
    return () => {
      isMounted = false;
      cleanupOnlineRetry();
      try {
        unsubscribe();
      } catch (_) {}
    };
  }, []);

  // 2. Profile Fetcher (Real-time Live Sync)
  useEffect(() => {
    if (!authResolved) return;
    if (!user) {
      setProfile(null);
      setProfileResolved(true);
      return;
    }
    if (hasProfileError) {
      setProfileResolved(true);
      return;
    }

    const currentUid = user.uid;
    const profileRef = doc(db, 'users', currentUid);
    const unsubscribe = onSnapshot(profileRef, async (snap) => {
      if (auth.currentUser?.uid !== currentUid) return;

      if (snap.exists()) {
        const rawData = snap.data() as UserProfile;
        const data: UserProfile = {
          ...rawData,
          uid: rawData.uid || currentUid
        };
        
        // Check for Force Logout trigger
        if (data.forceLogout) {
          toast.error("Your session was terminated by an administrator.");
          localSignoutReasonRef.current = 'force-logout-flag';
          recordAuthDiagnostic('force-logout-flag', {
            uid: currentUid,
            user: auth.currentUser,
            detail: 'users/{uid}.forceLogout === true',
          });
          broadcastSignoutToOtherTabs('force-logout-flag');
          // Clear flag in background so they can log back in later if unlocked
          await updateDoc(profileRef, { forceLogout: false }).catch(() => {});
          await fbSignOut(auth);
          setProfileResolved(true);
          return;
        }

        // Enforce account activation & status checks
        if (data.status === 'pending_activation') {
          toast.error("Your account is pending activation. Please use the activation link sent to your email to set your password.");
          localSignoutReasonRef.current = 'account-pending-or-suspended';
          recordAuthDiagnostic('account-pending-or-suspended', {
            uid: currentUid,
            user: auth.currentUser,
            detail: 'users/{uid}.status === pending_activation',
          });
          broadcastSignoutToOtherTabs('account-pending-or-suspended');
          await fbSignOut(auth);
          setProfileResolved(true);
          return;
        }

        if (data.status === 'suspended') {
          toast.error("Your account has been suspended. Please contact your Hotel Administrator.");
          localSignoutReasonRef.current = 'account-pending-or-suspended';
          recordAuthDiagnostic('account-pending-or-suspended', {
            uid: currentUid,
            user: auth.currentUser,
            detail: 'users/{uid}.status === suspended',
          });
          broadcastSignoutToOtherTabs('account-pending-or-suspended');
          await fbSignOut(auth);
          setProfileResolved(true);
          return;
        }

        setProfile(data);
        setProfileResolved(true);
      } else if (user.email && SUPER_ADMIN_EMAILS.some(email => email.toLowerCase() === user.email?.toLowerCase())) {
        const bootstrapProfile: UserProfile = {
          email: user.email,
          hotelId: 'system',
          role: 'superAdmin',
          displayName: user.displayName || 'System Owner',
          createdAt: new Date().toISOString(),
          status: 'active',
          uid: currentUid
        };
        await database.safeSet(profileRef, bootstrapProfile, {
          hotelId: 'system',
          module: 'Auth',
          action: 'BOOTSTRAP_PROFILE',
          details: `Bootstrapped superAdmin profile for ${user.email}`
        });
        if (auth.currentUser?.uid === currentUid) {
          setProfile(bootstrapProfile);
          setProfileResolved(true);
        }
      } else {
        if (user.email) {
          try {
            const userQuery = query(collection(db, 'users'), where('email', '==', user.email.toLowerCase()));
            const querySnap = await getDocs(userQuery);
            if (!querySnap.empty && auth.currentUser?.uid === currentUid) {
              const tempDoc = querySnap.docs[0];
              const tempData = tempDoc.data() as UserProfile;
              
              if (tempDoc.id !== currentUid) {
                const migratedProfile: UserProfile = {
                  ...tempData,
                  uid: currentUid,
                  initialPassword: null,
                  status: tempData.status || 'active',
                  updatedAt: new Date().toISOString()
                };
                
                await database.safeSet(profileRef, migratedProfile, {
                  hotelId: tempData.hotelId || 'system',
                  module: 'Auth',
                  action: 'MIGRATE_RECREATED_PROFILE',
                  details: `Migrated recreated staff profile for ${user.email} from temp ID ${tempDoc.id} to permanent UID ${currentUid}`
                });
                
                await database.safeDelete(doc(db, 'users', tempDoc.id), {
                  hotelId: tempData.hotelId || 'system',
                  module: 'Auth',
                  action: 'DELETE_TEMP_RECREATED_PROFILE',
                  details: `Deleted old temporary recreated profile ID ${tempDoc.id} for ${user.email}`
                });
                
                if (auth.currentUser?.uid === currentUid) {
                  setProfile(migratedProfile);
                  setProfileResolved(true);
                }
                return;
              }
            }
          } catch (migrateErr) {
            console.error("Error auto-healing/migrating profile:", migrateErr);
          }
        }
        if (auth.currentUser?.uid === currentUid) {
          recordAuthDiagnostic('profile-missing-redirect', {
            uid: currentUid,
            user: auth.currentUser,
            detail: 'users/{uid} missing and email fallback returned no profile -> setProfile(null)',
          });
          setProfile(null);
          setProfileResolved(true);
        }
      }
    }, (err: any) => {
      if (auth.currentUser?.uid !== currentUid) return;
      if (err.message?.includes('offline') || err.code === 'unavailable' || err.code === 'network-request-failed') {
        setIsOffline(true);
      }
      handleFirestoreError(err, OperationType.GET, `users/${currentUid}`);
      if (err.code === 'permission-denied') {
        recordAuthDiagnostic('permission-denied/401/403 handler', {
          uid: currentUid,
          user: auth.currentUser,
          detail: `users/${currentUid} listener permission-denied`,
        });
        setHasProfileError(true);
      }
      setProfileResolved(true);
    });

    return () => {
      try {
        unsubscribe();
      } catch (_) {}
    };
  }, [user?.uid, authResolved, hasProfileError]);

  // 3. Hotel Fetcher (Real-time Live Sync)
  useEffect(() => {
    if (!profileResolved) return;

    let hotelId = profile?.hotelId;
    const role = profile?.role;
    const currentProfileUid = profile?.uid;

    if (role === 'superAdmin' && selectedHotelId) {
      hotelId = selectedHotelId;
    }

    if (!hotelId || (hotelId === 'system' && role !== 'superAdmin') || hasHotelError) {
      settingsManager.cleanup();
      setHotel(null);
      setHotelResolved(true);
      return;
    }

    if (hotelId === 'system' && role === 'superAdmin' && !selectedHotelId) {
      settingsManager.cleanup();
      setHotel(null);
      setHotelResolved(true);
      return;
    }

    if (hotel?.id !== hotelId) {
      setHotel(null);
      setHotelResolved(false);
    }

    settingsManager.initialize(hotelId);

    const hotelRef = doc(db, 'hotels', hotelId);
    const unsub = onSnapshot(hotelRef, (snap) => {
      if (profile?.uid !== currentProfileUid) return;

      if (snap.exists()) {
        const data = snap.data() as Hotel;
        const settings = mergeHotelSettings(data.settings);
        
        settingsManager.syncFromHotelSnapshot(settings);
        setHotel({ id: snap.id, ...data, settings } as Hotel);
        setHotelResolved(true);
      } else {
        setHotel(null);
        setHotelResolved(true);
      }
    }, (err: any) => {
      if (profile?.uid !== currentProfileUid) return;
      if (err.message?.includes('offline') || err.code === 'unavailable' || err.code === 'network-request-failed') {
        setIsOffline(true);
      }
      if (err.code === 'permission-denied') {
        recordAuthDiagnostic('permission-denied/401/403 handler', {
          uid: profile?.uid,
          user: auth.currentUser,
          detail: `hotels/${hotelId} listener permission-denied`,
        });
        setHasHotelError(true);
      }
      setHotelResolved(true);
    });

    return () => {
      try {
        unsub();
      } catch (_) {}
    };
  }, [profile?.hotelId, profile?.role, profileResolved, selectedHotelId, hasHotelError]);

  // Keep AuthContext hotel.settings immediately synchronized when Admin Settings updates settingsManager locally
  useEffect(() => {
    const unsubSettings = settingsManager.subscribe((nextSettings) => {
      setHotel(prev => {
        if (!prev) return prev;
        if (safeStringify(prev.settings) === safeStringify(nextSettings)) return prev;
        return { ...prev, settings: nextSettings };
      });
    });
    return () => {
      unsubSettings();
    };
  }, []);

  // 4. Custom Roles Listener (Real-time Live RBAC Synchronization)
  useEffect(() => {
    if (!profileResolved) return;
    const hotelId = profile?.hotelId;
    if (!hotelId || hotelId === 'system') {
      setCustomRoles([]);
      setCustomRolesResolved(true);
      return;
    }

    setCustomRolesResolved(false);
    const rolesRef = collection(db, 'hotels', hotelId, 'customRoles');
    const unsubRoles = onSnapshot(rolesRef, (snap) => {
      const roles: CustomRole[] = snap.docs.map(d => ({
        id: d.id,
        hotelId,
        name: d.data().name || 'Custom Role',
        description: d.data().description || '',
        permissions: d.data().permissions || [],
        inheritsFrom: d.data().inheritsFrom,
        isSystem: d.data().isSystem || false,
        status: d.data().status || 'active',
        createdAt: d.data().createdAt || '',
        updatedAt: d.data().updatedAt || '',
        createdBy: d.data().createdBy || ''
      }));
      setCustomRoles(roles);
      setCustomRolesResolved(true);
    }, (err) => {
      console.warn("Custom roles real-time sync notice:", err);
      setCustomRolesResolved(true);
    });

    return () => {
      try {
        unsubRoles();
      } catch (_) {}
    };
  }, [profile?.hotelId, profileResolved]);

  // 5. Active Session Management & Heartbeat
  useEffect(() => {
    const hotelId = profile?.hotelId;
    const userId = user?.uid;
    if (!hotelId || hotelId === 'system' || !userId || !profile || isSigningOutRef.current || auth.currentUser?.uid !== userId) return;

    let isCancelled = false;
    let unsubSession: (() => void) | null = null;

    const storedSessionId = typeof sessionStorage !== 'undefined' ? sessionStorage.getItem('pms_session_id') : null;
    const storedSessionUid = typeof sessionStorage !== 'undefined' ? sessionStorage.getItem('pms_session_uid') : null;
    let sessionId =
      (activeSessionIdRef.current && storedSessionUid === userId ? activeSessionIdRef.current : null) ||
      (storedSessionId && storedSessionUid === userId ? storedSessionId : null);

    if (!sessionId) {
      sessionId = `sess_${Date.now()}_${Math.random().toString(36).substring(2, 9)}`;
    }
    if (typeof sessionStorage !== 'undefined') {
      sessionStorage.setItem('pms_session_id', sessionId);
      sessionStorage.setItem('pms_session_uid', userId);
    }
    activeSessionIdRef.current = sessionId;
    setCurrentSessionId(sessionId);

    const sessionDocRef = doc(db, 'hotels', hotelId, 'sessions', sessionId);
    const info = getClientDeviceInfo();
    const browserInstanceId = getOrCreateBrowserInstanceId();

    const initSession = async () => {
      const liveSec = settingsManager.getSecuritySettings() || hotel?.settings?.security;
      const trackDeviceAndIp = liveSec?.enableIpTracking !== false;
      const blockMultipleLogins = liveSec?.restrictMultipleLogins === true;

      let registered = false;
      // Register/activate session before attaching revocation listener to avoid stale revoked snapshots
      try {
        await setDoc(sessionDocRef, {
          id: sessionId,
          userId,
          userEmail: profile.email,
          userName: profile.displayName || profile.email.split('@')[0],
          userRole: profile.staffRole || profile.role,
          hotelId,
          browserInstanceId,
          device: trackDeviceAndIp ? info.device : 'Private (Tracking Disabled)',
          browser: trackDeviceAndIp ? info.browser : 'Private',
          os: trackDeviceAndIp ? info.os : 'Private',
          loginAt: new Date().toISOString(),
          lastActivityAt: new Date().toISOString(),
          status: 'active'
        }, { merge: true });
        registered = true;

        if (trackDeviceAndIp) {
          void logActivity(
            hotelId,
            profile,
            'SESSION_LOGIN',
            'Auth',
            `Session started on ${info.device} (${info.browser} / ${info.os})`,
            sessionId,
            null,
            { device: info.device, browser: info.browser, os: info.os, screen: info.screen },
            { metadata: { deviceInfo: info, sessionId, browserInstanceId } }
          );
        }

        // Enforce Security -> Block Simultaneous Logins (restrictMultipleLogins) across OTHER browsers/devices
        // Same-browser tabs share browserInstanceId and are never self-revoked.
        if (blockMultipleLogins) {
          enforcedSingleLoginSessionRef.current = sessionId;
          const activeSessQuery = query(
            collection(db, 'hotels', hotelId, 'sessions'),
            where('userId', '==', userId),
            where('status', '==', 'active')
          );
          const activeSessSnap = await getDocs(activeSessQuery);
          const revokeTasks = activeSessSnap.docs
            .filter(d =>
              shouldRevokeExistingSessionOnLogin(
                { id: d.id, browserInstanceId: (d.data() as ActiveSession)?.browserInstanceId },
                sessionId!,
                browserInstanceId
              )
            )
            .map(d =>
              updateDoc(d.ref, {
                status: 'revoked',
                revokedReason: 'New login started on another browser or device (Block Simultaneous Logins policy)',
                lastActivityAt: new Date().toISOString()
              }).catch(() => {})
            );
          await Promise.all(revokeTasks);
        }
      } catch (err) {
        console.warn("Session doc registration notice:", err);
      }

      if (!registered || isCancelled || isSigningOutRef.current || auth.currentUser?.uid !== userId) return;

      // Listen to session document - if admin revokes it, logout immediately
      let hadSessionDoc = false;
      unsubSession = onSnapshot(sessionDocRef, (snap) => {
        if (isCancelled || isSigningOutRef.current || auth.currentUser?.uid !== userId) return;
        if (snap.exists()) {
          hadSessionDoc = true;
          const sessData = snap.data() as ActiveSession;
          if (sessData.status === 'revoked') {
            localSignoutReasonRef.current = 'session-revoked-by-another-login';
            recordAuthDiagnostic('session-revoked-by-another-login', {
              uid: userId,
              user: auth.currentUser,
              detail: `sessionId=${sessionId}; revokedReason=${(sessData as any).revokedReason || 'revoked'}`,
            });
            broadcastSignoutToOtherTabs('session-revoked-by-another-login');
            if (typeof sessionStorage !== 'undefined') {
              sessionStorage.removeItem('pms_session_id');
              sessionStorage.removeItem('pms_session_uid');
            }
            clearStoredLastActivity(userId);
            activeSessionIdRef.current = null;
            setCurrentSessionId(null);
            toast.error((sessData as any).revokedReason || "Your session has been revoked by an administrator.");
            fbSignOut(auth);
          }
        } else if (hadSessionDoc) {
          recordAuthDiagnostic('session-document-missing', {
            uid: userId,
            user: auth.currentUser,
            detail: `sessions/${sessionId} disappeared after initial registration`,
          });
        }
      }, (sessErr: any) => {
        if (isCancelled || isSigningOutRef.current) return;
        recordAuthDiagnostic('permission-denied/401/403 handler', {
          uid: userId,
          user: auth.currentUser,
          detail: `sessions/${sessionId} listener error: ${sessErr?.code || sessErr?.message || 'unknown'}`,
        });
      });
    };

    initSession();

    // Periodic heartbeat to refresh lastActivityAt (throttled to 5 minutes)
    const heartbeat = setInterval(() => {
      if (isCancelled || isSigningOutRef.current) return;
      updateDoc(sessionDocRef, {
        lastActivityAt: new Date().toISOString()
      }).catch((hbErr: any) => {
        if (isCancelled || isSigningOutRef.current) return;
        recordAuthDiagnostic('heartbeat-failed', {
          uid: userId,
          user: auth.currentUser,
          detail: `heartbeat updateDoc failed (${hbErr?.code || hbErr?.message || 'unknown'})`,
        });
      });
    }, 300000); // every 5 minutes

    return () => {
      isCancelled = true;
      clearInterval(heartbeat);
      try {
        if (unsubSession) unsubSession();
      } catch (_) {}
    };
  }, [profile?.hotelId, user?.uid]);

  // Ensure restrictMultipleLogins is also enforced once hotel security settings resolve on cold-cache devices
  useEffect(() => {
    const hotelId = profile?.hotelId;
    const userId = user?.uid;
    const sessionId = currentSessionId;
    const blockMultipleLogins = hotel?.settings?.security?.restrictMultipleLogins === true;
    if (!blockMultipleLogins || !hotelId || hotelId === 'system' || !userId || !sessionId || isSigningOutRef.current) {
      return;
    }
    if (enforcedSingleLoginSessionRef.current === sessionId) return;
    enforcedSingleLoginSessionRef.current = sessionId;

    const browserInstanceId = getOrCreateBrowserInstanceId();
    const activeSessQuery = query(
      collection(db, 'hotels', hotelId, 'sessions'),
      where('userId', '==', userId),
      where('status', '==', 'active')
    );
    void getDocs(activeSessQuery)
      .then((snap) => Promise.all(
        snap.docs
          .filter(d =>
            shouldRevokeExistingSessionOnLogin(
              { id: d.id, browserInstanceId: (d.data() as ActiveSession)?.browserInstanceId },
              sessionId,
              browserInstanceId
            )
          )
          .map(d =>
            updateDoc(d.ref, {
              status: 'revoked',
              revokedReason: 'New login started on another browser or device (Block Simultaneous Logins policy)',
              lastActivityAt: new Date().toISOString()
            }).catch(() => {})
          )
      ))
      .catch(() => {});
  }, [hotel?.settings?.security?.restrictMultipleLogins, profile?.hotelId, user?.uid, currentSessionId]);

  // 5b. Idle Session Timeout Enforcement (Admin Controls -> Security -> Auto-Logout Buffer)
  const configuredTimeoutMinutes = parseSessionTimeoutMinutes(
    hotel?.settings?.security?.sessionTimeoutMinutes
  );

  // Keep temporary diagnostic logger supplied with live Auto-Logout Buffer value/unit
  const diagConfigSnapshotRef = useRef({
    autoLogoutBufferValue: hotel?.settings?.security?.sessionTimeoutMinutes ?? null as number | string | null,
    autoLogoutBufferUnit: 'minutes' as const,
    effectiveIdleTimeoutMinutes: configuredTimeoutMinutes,
    restrictMultipleLogins: hotel?.settings?.security?.restrictMultipleLogins ?? null as boolean | null,
  });
  const liveSecForDiag = hotel?.settings?.security || settingsManager.getSecuritySettings();
  diagConfigSnapshotRef.current = {
    autoLogoutBufferValue: liveSecForDiag?.sessionTimeoutMinutes ?? null,
    autoLogoutBufferUnit: 'minutes',
    effectiveIdleTimeoutMinutes: configuredTimeoutMinutes,
    restrictMultipleLogins:
      typeof liveSecForDiag?.restrictMultipleLogins === 'boolean'
        ? liveSecForDiag.restrictMultipleLogins
        : null,
  };
  useEffect(() => {
    registerAuthDiagConfigProvider(() => diagConfigSnapshotRef.current);
    return () => {
      registerAuthDiagConfigProvider(null);
    };
  }, []);

  useEffect(() => {
    const userId = user?.uid;
    const profileUid = profile?.uid;
    if (!userId || !profileUid || configuredTimeoutMinutes <= 0) return;

    let isDisposed = false;
    let idleTimer: ReturnType<typeof setTimeout> | null = null;
    const initialNow = Date.now();
    const storedInitial = readStoredLastActivity(userId);
    let lastActivityAt = storedInitial > 0 ? storedInitial : initialNow;
    if (storedInitial <= 0) {
      writeStoredLastActivity(userId, lastActivityAt);
    }
    let lastWriteAt = lastActivityAt;

    const clearIdleTimer = () => {
      if (idleTimer !== null) {
        clearTimeout(idleTimer);
        idleTimer = null;
      }
    };

    const evaluateAndSchedule = () => {
      if (isDisposed || isSigningOutRef.current) return;

      const now = Date.now();
      const storedActivity = readStoredLastActivity(userId);
      if (storedActivity > lastActivityAt) {
        lastActivityAt = storedActivity;
      }

      const evalResult = evaluateIdleTimeout(lastActivityAt, now, configuredTimeoutMinutes);
      if (!evalResult.enabled) {
        clearIdleTimer();
        return;
      }

      if (evalResult.expired) {
        clearIdleTimer();
        toast.info(`Session timed out after ${configuredTimeoutMinutes} minutes of inactivity.`);
        void signOut(
          'idle-timeout',
          `elapsedMs=${Math.round(evalResult.elapsedMs)}, timeoutMinutes=${configuredTimeoutMinutes}`
        );
        return;
      }

      clearIdleTimer();
      idleTimer = setTimeout(evaluateAndSchedule, evalResult.nextCheckDelayMs);
    };

    const recordActivity = () => {
      if (isDisposed || isSigningOutRef.current) return;
      const now = Date.now();
      lastActivityAt = now;
      if (now - lastWriteAt >= ACTIVITY_THROTTLE_MS) {
        lastWriteAt = now;
        writeStoredLastActivity(userId, now);
        evaluateAndSchedule();
      }
    };

    const handleVisibilityChange = () => {
      if (typeof document !== 'undefined' && document.visibilityState === 'visible') {
        evaluateAndSchedule();
      }
    };

    const activityStorageKey = getIdleActivityStorageKey(userId);
    const handleStorageSync = (e: StorageEvent) => {
      if (e.key !== activityStorageKey || !e.newValue) return;
      const remoteTs = Number(e.newValue);
      if (Number.isFinite(remoteTs) && remoteTs > lastActivityAt) {
        lastActivityAt = remoteTs;
        evaluateAndSchedule();
      }
    };

    evaluateAndSchedule();

    // Capture phase is required so non-bubbling scroll events inside inner containers
    // and interactions inside stopPropagation() overlays still count as active usage.
    if (typeof document !== 'undefined') {
      IDLE_ACTIVITY_EVENTS.forEach(ev =>
        document.addEventListener(ev, recordActivity, { capture: true, passive: true })
      );
      document.addEventListener('visibilitychange', handleVisibilityChange);
    }
    if (typeof window !== 'undefined') {
      window.addEventListener('storage', handleStorageSync);
    }

    return () => {
      isDisposed = true;
      clearIdleTimer();
      if (typeof document !== 'undefined') {
        IDLE_ACTIVITY_EVENTS.forEach(ev =>
          document.removeEventListener(ev, recordActivity, { capture: true })
        );
        document.removeEventListener('visibilitychange', handleVisibilityChange);
      }
      if (typeof window !== 'undefined') {
        window.removeEventListener('storage', handleStorageSync);
      }
    };
  }, [user?.uid, profile?.uid, configuredTimeoutMinutes, signOut]);

  // 6. Real-Time System Settings Listener (propagates SuperAdmin support email & platform settings live to all accounts)
  useEffect(() => {
    const unsub = onSnapshot(
      doc(db, 'system', 'settings'),
      (snap) => {
        if (snap.exists()) {
          setSystemSettings(snap.data() as SystemSettings);
        }
        setIsOffline(false);
      },
      (err: any) => {
        if (err.message?.includes('offline') || err.code === 'unavailable' || err.code === 'network-request-failed') {
          setIsOffline(true);
        }
        handleFirestoreError(err, OperationType.GET, 'system/settings');
      }
    );

    return () => unsub();
  }, []);

  // 7. Branding Color Application
  useEffect(() => {
    if (hotel?.branding) {
      const { primaryColor, secondaryColor, statusColors } = hotel.branding;
      const root = document.documentElement;
      
      if (primaryColor) root.style.setProperty('--primary-color', primaryColor);
      if (secondaryColor) root.style.setProperty('--secondary-color', secondaryColor);
      
      if (statusColors) {
        Object.entries(statusColors).forEach(([status, color]) => {
          if (color) root.style.setProperty(`--status-${status}-color`, color);
        });
      }
    }
  }, [hotel?.branding]);

  const isSubscriptionActive = (profile?.role === 'superAdmin' || (auth.currentUser?.email && SUPER_ADMIN_EMAILS.some(email => email.toLowerCase() === auth.currentUser?.email?.toLowerCase())))
    ? true 
    : (hotel ? (
        hotel.subscriptionStatus === 'active' && 
        (() => {
          const expiryStr = hotel.subscriptionExpiry || '';
          const expiryDate = new Date(expiryStr);
          return !isNaN(expiryDate.getTime()) && expiryDate.getTime() > (Date.now() - 3600000);
        })()
      ) : false);

  const exchangeRate = hotel?.exchangeRate || systemSettings?.exchangeRate || 1500;

  const hasPermission = useCallback((permission: Permission): boolean => {
    return checkUserPermission(profile, permission, customRoles);
  }, [profile, customRoles]);

  return (
    <AuthContext.Provider value={{ 
      user, 
      profile, 
      hotel, 
      customRoles,
      loading, 
      isSubscriptionActive,
      currency,
      setCurrency,
      exchangeRate,
      systemSettings,
      theme,
      setTheme,
      isOffline,
      retryConnection,
      setSelectedHotelId,
      currentSessionId,
      hasPermission,
      signOut,
      hasHotelError
    }}>
      {children}
    </AuthContext.Provider>
  );
}

export function useAuth() {
  const context = useContext(AuthContext);
  if (context === undefined) {
    throw new Error('useAuth must be used within an AuthProvider');
  }
  return context;
}
