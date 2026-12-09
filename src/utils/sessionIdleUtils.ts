export const DEFAULT_SESSION_TIMEOUT_MINUTES = 30;
// Cap each individual setTimeout wait so large timeouts (> ~24.8 days) never overflow 32-bit signed ints
// and background/throttled browser timers are re-evaluated against wall-clock time.
export const MAX_TIMER_SLICE_MS = 60_000;
export const ACTIVITY_THROTTLE_MS = 1_000;

export const IDLE_ACTIVITY_EVENTS = [
  'mousemove',
  'mousedown',
  'pointerdown',
  'pointermove',
  'click',
  'keydown',
  'wheel',
  'touchstart',
  'touchmove',
  'input',
  'scroll',
] as const;

export function parseSessionTimeoutMinutes(
  rawValue: unknown,
  fallbackMinutes: number = DEFAULT_SESSION_TIMEOUT_MINUTES
): number {
  if (rawValue === undefined || rawValue === null) {
    return fallbackMinutes;
  }
  if (typeof rawValue === 'string' && rawValue.trim() === '') {
    return 0;
  }
  const parsed = typeof rawValue === 'number' ? rawValue : Number(rawValue);
  if (!Number.isFinite(parsed)) {
    return fallbackMinutes;
  }
  if (parsed <= 0) {
    return 0;
  }
  return parsed;
}

export interface IdleEvaluation {
  enabled: boolean;
  timeoutMs: number;
  elapsedMs: number;
  remainingMs: number;
  expired: boolean;
  nextCheckDelayMs: number;
}

export function evaluateIdleTimeout(
  lastActivityAtMs: number,
  nowMs: number,
  rawTimeoutMinutes: unknown
): IdleEvaluation {
  const timeoutMinutes = parseSessionTimeoutMinutes(rawTimeoutMinutes);
  if (timeoutMinutes <= 0) {
    return {
      enabled: false,
      timeoutMs: 0,
      elapsedMs: 0,
      remainingMs: Infinity,
      expired: false,
      nextCheckDelayMs: 0,
    };
  }

  const timeoutMs = timeoutMinutes * 60 * 1000;
  const safeLastActivity = Number.isFinite(lastActivityAtMs) && lastActivityAtMs > 0 ? lastActivityAtMs : nowMs;
  const elapsedMs = Math.max(0, nowMs - safeLastActivity);
  const remainingMs = Math.max(0, timeoutMs - elapsedMs);
  const expired = elapsedMs >= timeoutMs;
  const nextCheckDelayMs = expired ? 0 : Math.max(250, Math.min(remainingMs, MAX_TIMER_SLICE_MS));

  return {
    enabled: true,
    timeoutMs,
    elapsedMs,
    remainingMs,
    expired,
    nextCheckDelayMs,
  };
}

export function getIdleActivityStorageKey(userId: string): string {
  return `pms_last_activity_at_${userId}`;
}

export function readStoredLastActivity(userId: string): number {
  if (typeof localStorage === 'undefined' || !userId) return 0;
  try {
    const raw = localStorage.getItem(getIdleActivityStorageKey(userId));
    if (!raw) return 0;
    const parsed = Number(raw);
    return Number.isFinite(parsed) && parsed > 0 ? parsed : 0;
  } catch {
    return 0;
  }
}

export function writeStoredLastActivity(userId: string, timestampMs: number): void {
  if (typeof localStorage === 'undefined' || !userId || !Number.isFinite(timestampMs)) return;
  try {
    localStorage.setItem(getIdleActivityStorageKey(userId), String(Math.floor(timestampMs)));
  } catch {
    // Ignore storage quota/privacy mode errors
  }
}

export function clearStoredLastActivity(userId: string | null | undefined): void {
  if (typeof localStorage === 'undefined' || !userId) return;
  try {
    localStorage.removeItem(getIdleActivityStorageKey(userId));
  } catch {
    // Ignore storage errors
  }
}

export const BROWSER_INSTANCE_STORAGE_KEY = 'pms_browser_instance_id';
let fallbackBrowserInstanceId: string | null = null;

export function getOrCreateBrowserInstanceId(
  storage?: Pick<Storage, 'getItem' | 'setItem'> | null
): string {
  const targetStorage = storage !== undefined
    ? storage
    : (typeof localStorage !== 'undefined' ? localStorage : null);

  if (targetStorage) {
    try {
      const existing = targetStorage.getItem(BROWSER_INSTANCE_STORAGE_KEY);
      if (existing && existing.trim()) {
        return existing.trim();
      }
      const created = `br_${Date.now()}_${Math.random().toString(36).substring(2, 10)}`;
      targetStorage.setItem(BROWSER_INSTANCE_STORAGE_KEY, created);
      return created;
    } catch {
      // Fall through to in-memory fallback
    }
  }

  if (!fallbackBrowserInstanceId) {
    fallbackBrowserInstanceId = `br_${Date.now()}_${Math.random().toString(36).substring(2, 10)}`;
  }
  return fallbackBrowserInstanceId;
}

export function shouldRevokeExistingSessionOnLogin(
  existingSession: { id?: string | null; browserInstanceId?: string | null },
  currentSessionId: string,
  currentBrowserInstanceId: string | null | undefined
): boolean {
  if (!existingSession?.id || existingSession.id === currentSessionId) {
    return false;
  }
  if (
    currentBrowserInstanceId &&
    existingSession.browserInstanceId &&
    existingSession.browserInstanceId === currentBrowserInstanceId
  ) {
    return false;
  }
  return true;
}

