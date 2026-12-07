// TEMPORARY AUTH DIAGNOSTIC INSTRUMENTATION (Step 1)
// Logs every sign-out, auth-null transition, session revocation, token error,
// 401/403 redirect, reload, and error boundary reset with timing/visibility context.
// Strictly stores NO tokens, passwords, or secrets. Remove once root cause is proven.

import type { User } from 'firebase/auth';
import { readStoredLastActivity } from './sessionIdleUtils';

export type AuthDiagReason =
  | 'idle-timeout'
  | 'token-refresh-failed'
  | 'auth-state-null'
  | 'permission-denied/401/403 handler'
  | 'session-revoked-by-another-login'
  | 'session-document-missing'
  | 'heartbeat-failed'
  | 'interval-session-check-failed'
  | 'manual-sign-out'
  | 'cross-tab-signout'
  | 'version/service-worker reload'
  | 'error-boundary reset'
  | 'force-logout-flag'
  | 'account-pending-or-suspended'
  | 'profile-missing-redirect'
  | 'login-attempt'
  | 'login-success'
  | 'login-error';

export interface AuthDiagBufferSnapshot {
  autoLogoutBufferValue: number | string | null;
  autoLogoutBufferUnit: 'minutes' | 'unknown';
  effectiveIdleTimeoutMinutes: number | null;
  restrictMultipleLogins: boolean | null;
}

export interface AuthDiagEntry {
  reason: AuthDiagReason | string;
  timestamp: string;
  secondsSinceLastActivity: number | null;
  secondsSinceLogin: number | null;
  tokenExpiryTime: string | null;
  autoLogoutBufferValue: number | string | null;
  autoLogoutBufferUnit: 'minutes' | 'unknown';
  effectiveIdleTimeoutMinutes: number | null;
  restrictMultipleLogins: boolean | null;
  visibility: DocumentVisibilityState | 'unknown';
  online: boolean | null;
  tabId: string;
  detail?: string;
}

export const AUTH_DIAG_STORAGE_KEY = 'pms_auth_diag_v1';
export const AUTH_DIAG_SIGNOUT_BROADCAST_KEY = 'pms_auth_diag_last_signout';
const AUTH_DIAG_TAB_KEY = 'pms_diag_tab_id';
const AUTH_DIAG_LOGIN_AT_PREFIX = 'pms_diag_login_at_';
const MAX_AUTH_DIAG_ENTRIES = 50;

let inMemoryLastActivityMs: number = Date.now();
let activityListenersInstalled = false;
let configProvider: (() => Partial<AuthDiagBufferSnapshot>) | null = null;

export function registerAuthDiagConfigProvider(
  provider: (() => Partial<AuthDiagBufferSnapshot>) | null
): void {
  configProvider = provider;
}

export function getDiagTabId(): string {
  if (typeof sessionStorage === 'undefined') return 'tab_ssr';
  try {
    let existing = sessionStorage.getItem(AUTH_DIAG_TAB_KEY);
    if (!existing) {
      existing = `tab_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}`;
      sessionStorage.setItem(AUTH_DIAG_TAB_KEY, existing);
    }
    return existing;
  } catch {
    return 'tab_unknown';
  }
}

export function installAuthDiagActivityTracker(): void {
  if (activityListenersInstalled || typeof document === 'undefined') return;
  activityListenersInstalled = true;
  inMemoryLastActivityMs = Date.now();
  const bump = () => {
    inMemoryLastActivityMs = Date.now();
  };
  const events = ['mousemove', 'mousedown', 'pointerdown', 'click', 'keydown', 'scroll', 'wheel', 'touchstart', 'input'];
  events.forEach((ev) => document.addEventListener(ev, bump, { capture: true, passive: true }));
}

export function markAuthDiagLoginAt(uid: string | null | undefined, timestampMs: number = Date.now()): void {
  if (!uid || typeof localStorage === 'undefined') return;
  try {
    localStorage.setItem(`${AUTH_DIAG_LOGIN_AT_PREFIX}${uid}`, String(Math.floor(timestampMs)));
  } catch {
    // Ignore storage errors
  }
}

export function getAuthDiagLoginAt(uid: string | null | undefined): number | null {
  if (!uid || typeof localStorage === 'undefined') return null;
  try {
    const raw = localStorage.getItem(`${AUTH_DIAG_LOGIN_AT_PREFIX}${uid}`);
    if (!raw) return null;
    const parsed = Number(raw);
    return Number.isFinite(parsed) && parsed > 0 ? parsed : null;
  } catch {
    return null;
  }
}

export function extractSafeTokenExpiryIso(user: User | null | undefined): string | null {
  if (!user) return null;
  try {
    const sts = (user as unknown as { stsTokenManager?: { expirationTime?: number | string } })?.stsTokenManager;
    const rawExp = sts?.expirationTime;
    const expMs = typeof rawExp === 'number' ? rawExp : Number(rawExp);
    if (Number.isFinite(expMs) && expMs > 0) {
      return new Date(expMs).toISOString();
    }
  } catch {
    // Ignore
  }
  return null;
}

export function readAuthDiagLog(): AuthDiagEntry[] {
  if (typeof localStorage === 'undefined') return [];
  try {
    const raw = localStorage.getItem(AUTH_DIAG_STORAGE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

function syncWindowAuthLog(entries: AuthDiagEntry[]): void {
  if (typeof window !== 'undefined') {
    (window as unknown as { __authLog?: AuthDiagEntry[] }).__authLog = entries;
  }
}

export function recordAuthDiagnostic(
  reason: AuthDiagReason | string,
  options?: {
    uid?: string | null;
    user?: User | null;
    detail?: string;
    autoLogoutBufferValue?: number | string | null;
    autoLogoutBufferUnit?: 'minutes' | 'unknown';
    effectiveIdleTimeoutMinutes?: number | null;
    restrictMultipleLogins?: boolean | null;
  }
): AuthDiagEntry {
  const nowMs = Date.now();
  const uid = options?.uid ?? options?.user?.uid ?? null;
  const storedLastAct = uid ? readStoredLastActivity(uid) : 0;
  const effectiveLastAct = Math.max(storedLastAct || 0, inMemoryLastActivityMs || 0);
  const secondsSinceLastActivity =
    effectiveLastAct > 0 ? Number(((nowMs - effectiveLastAct) / 1000).toFixed(1)) : null;

  const loginAtMs = getAuthDiagLoginAt(uid);
  const secondsSinceLogin =
    loginAtMs && loginAtMs > 0 ? Number(((nowMs - loginAtMs) / 1000).toFixed(1)) : null;

  const liveSnapshot = configProvider ? configProvider() : {};

  const entry: AuthDiagEntry = {
    reason,
    timestamp: new Date(nowMs).toISOString(),
    secondsSinceLastActivity,
    secondsSinceLogin,
    tokenExpiryTime: extractSafeTokenExpiryIso(options?.user),
    autoLogoutBufferValue:
      options?.autoLogoutBufferValue !== undefined
        ? options.autoLogoutBufferValue
        : (liveSnapshot.autoLogoutBufferValue ?? null),
    autoLogoutBufferUnit:
      options?.autoLogoutBufferUnit ?? liveSnapshot.autoLogoutBufferUnit ?? 'minutes',
    effectiveIdleTimeoutMinutes:
      options?.effectiveIdleTimeoutMinutes !== undefined
        ? options.effectiveIdleTimeoutMinutes
        : (liveSnapshot.effectiveIdleTimeoutMinutes ?? null),
    restrictMultipleLogins:
      options?.restrictMultipleLogins !== undefined
        ? options.restrictMultipleLogins
        : (liveSnapshot.restrictMultipleLogins ?? null),
    visibility: typeof document !== 'undefined' ? document.visibilityState : 'unknown',
    online: typeof navigator !== 'undefined' ? navigator.onLine : null,
    tabId: getDiagTabId(),
    ...(options?.detail ? { detail: options.detail } : {}),
  };

  const prev = readAuthDiagLog();
  const next = [...prev, entry].slice(-MAX_AUTH_DIAG_ENTRIES);
  if (typeof localStorage !== 'undefined') {
    try {
      localStorage.setItem(AUTH_DIAG_STORAGE_KEY, JSON.stringify(next));
    } catch {
      // Ignore storage quota errors
    }
  }
  syncWindowAuthLog(next);

  if (typeof console !== 'undefined' && typeof console.info === 'function') {
    console.info('[AuthDiag]', entry.reason, entry);
  }

  return entry;
}

export function broadcastSignoutToOtherTabs(reason: string): void {
  if (typeof localStorage === 'undefined') return;
  try {
    localStorage.setItem(
      AUTH_DIAG_SIGNOUT_BROADCAST_KEY,
      JSON.stringify({
        tabId: getDiagTabId(),
        reason,
        timestampMs: Date.now(),
      })
    );
  } catch {
    // Ignore storage errors
  }
}

export function checkRecentCrossTabSignout(maxAgeMs: number = 10_000): {
  detected: boolean;
  fromTabId?: string;
  reason?: string;
} {
  if (typeof localStorage === 'undefined') return { detected: false };
  try {
    const raw = localStorage.getItem(AUTH_DIAG_SIGNOUT_BROADCAST_KEY);
    if (!raw) return { detected: false };
    const parsed = JSON.parse(raw);
    const currentTab = getDiagTabId();
    const age = Date.now() - Number(parsed?.timestampMs || 0);
    if (parsed?.tabId && parsed.tabId !== currentTab && age >= 0 && age <= maxAgeMs) {
      return {
        detected: true,
        fromTabId: String(parsed.tabId),
        reason: typeof parsed.reason === 'string' ? parsed.reason : undefined,
      };
    }
  } catch {
    // Ignore
  }
  return { detected: false };
}

// Initialize window.__authLog immediately when module loads
installAuthDiagActivityTracker();
syncWindowAuthLog(readAuthDiagLog());
