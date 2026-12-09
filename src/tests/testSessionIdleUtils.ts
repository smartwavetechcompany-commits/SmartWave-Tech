import assert from 'node:assert/strict';
import {
  DEFAULT_SESSION_TIMEOUT_MINUTES,
  IDLE_ACTIVITY_EVENTS,
  MAX_TIMER_SLICE_MS,
  BROWSER_INSTANCE_STORAGE_KEY,
  evaluateIdleTimeout,
  parseSessionTimeoutMinutes,
  readStoredLastActivity,
  writeStoredLastActivity,
  clearStoredLastActivity,
  getOrCreateBrowserInstanceId,
  shouldRevokeExistingSessionOnLogin,
} from '../utils/sessionIdleUtils';

function runTest(name: string, fn: () => void) {
  try {
    fn();
    console.log(`PASS: ${name}`);
  } catch (err) {
    console.error(`FAIL: ${name}`);
    throw err;
  }
}

runTest('parseSessionTimeoutMinutes honors Admin settings, zero/disabled, and numeric strings', () => {
  assert.equal(parseSessionTimeoutMinutes(undefined), DEFAULT_SESSION_TIMEOUT_MINUTES);
  assert.equal(parseSessionTimeoutMinutes(null), DEFAULT_SESSION_TIMEOUT_MINUTES);
  assert.equal(parseSessionTimeoutMinutes(''), 0);
  assert.equal(parseSessionTimeoutMinutes(0), 0);
  assert.equal(parseSessionTimeoutMinutes('0'), 0);
  assert.equal(parseSessionTimeoutMinutes(-10), 0);
  assert.equal(parseSessionTimeoutMinutes('15'), 15);
  assert.equal(parseSessionTimeoutMinutes(45), 45);
  assert.equal(parseSessionTimeoutMinutes(100000), 100000);
});

runTest('evaluateIdleTimeout stays active below configured buffer and expires at exact buffer', () => {
  const start = 1_700_000_000_000;
  // 15 minute admin setting
  const active = evaluateIdleTimeout(start, start + 14 * 60_000 + 59_000, 15);
  assert.equal(active.enabled, true);
  assert.equal(active.expired, false);
  assert.equal(active.remainingMs, 1_000);
  assert.equal(active.nextCheckDelayMs, 1_000);

  const exactExpiry = evaluateIdleTimeout(start, start + 15 * 60_000, 15);
  assert.equal(exactExpiry.enabled, true);
  assert.equal(exactExpiry.expired, true);
  assert.equal(exactExpiry.remainingMs, 0);
});

runTest('evaluateIdleTimeout prevents 32-bit setTimeout overflow on large timeout values', () => {
  const start = 1_700_000_000_000;
  // 100,000 mins (~69 days) exceeds 2^31 - 1 ms (~24.8 days)
  const res = evaluateIdleTimeout(start, start + 5_000, 100_000);
  assert.equal(res.enabled, true);
  assert.equal(res.expired, false);
  assert.equal(res.nextCheckDelayMs, MAX_TIMER_SLICE_MS);
  assert.ok(res.nextCheckDelayMs <= 2_147_483_647);
});

runTest('evaluateIdleTimeout disables auto-logout when setting is 0', () => {
  const start = 1_700_000_000_000;
  const res = evaluateIdleTimeout(start, start + 10 * 60 * 60_000, 0);
  assert.equal(res.enabled, false);
  assert.equal(res.expired, false);
});

runTest('IDLE_ACTIVITY_EVENTS covers non-bubbling scroll and full user interactions', () => {
  for (const ev of ['scroll', 'wheel', 'pointerdown', 'pointermove', 'click', 'keydown', 'input', 'touchstart', 'touchmove']) {
    assert.ok((IDLE_ACTIVITY_EVENTS as readonly string[]).includes(ev), `Missing event ${ev}`);
  }
});

runTest('localStorage cross-tab activity sync reads, writes, and clears per UID safely', () => {
  const store = new Map<string, string>();
  (globalThis as any).localStorage = {
    getItem: (k: string) => store.get(k) ?? null,
    setItem: (k: string, v: string) => { store.set(k, v); },
    removeItem: (k: string) => { store.delete(k); },
  };

  assert.equal(readStoredLastActivity('user_1'), 0);
  writeStoredLastActivity('user_1', 1_700_000_123_456);
  assert.equal(readStoredLastActivity('user_1'), 1_700_000_123_456);
  assert.equal(readStoredLastActivity('user_2'), 0);
  clearStoredLastActivity('user_1');
  assert.equal(readStoredLastActivity('user_1'), 0);
});

runTest('getOrCreateBrowserInstanceId persists per-browser ID across calls and tabs', () => {
  const store = new Map<string, string>();
  const mockStorage = {
    getItem: (k: string) => store.get(k) ?? null,
    setItem: (k: string, v: string) => { store.set(k, v); },
  };
  const first = getOrCreateBrowserInstanceId(mockStorage);
  const second = getOrCreateBrowserInstanceId(mockStorage);
  assert.ok(first.startsWith('br_'));
  assert.equal(first, second);
  assert.equal(store.get(BROWSER_INSTANCE_STORAGE_KEY), first);
});

runTest('shouldRevokeExistingSessionOnLogin keeps same-browser tabs active while revoking other browsers', () => {
  assert.equal(
    shouldRevokeExistingSessionOnLogin({ id: 's1', browserInstanceId: 'br_1' }, 's2', 'br_1'),
    false
  );
  assert.equal(
    shouldRevokeExistingSessionOnLogin({ id: 's1', browserInstanceId: 'br_1' }, 's1', 'br_2'),
    false
  );
  assert.equal(
    shouldRevokeExistingSessionOnLogin({ id: 's1', browserInstanceId: 'br_1' }, 's2', 'br_2'),
    true
  );
  assert.equal(
    shouldRevokeExistingSessionOnLogin({ id: 's_legacy' }, 's2', 'br_1'),
    true
  );
});

console.log('ALL SESSION IDLE TESTS PASSED');
