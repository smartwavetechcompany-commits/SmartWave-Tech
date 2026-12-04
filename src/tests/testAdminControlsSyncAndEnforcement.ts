import assert from 'node:assert/strict';
import { mergeHotelSettings, settingsManager } from '../services/settingsManager';
import {
  canCheckout,
  canCheckIn,
  validateCheckoutPartialPayment,
  resolvePaymentStaffMetadata,
  isPasswordExpired,
  evaluateLoginLockout,
  canPerformSensitiveAction,
} from '../utils/policyUtils';
import { isDepartmentModuleAllowed, isPMSModuleAssigned } from '../utils/permissions';
import type { Hotel, LedgerEntry, Reservation, Room, UserProfile } from '../types';

let passed = 0;
function test(name: string, fn: () => void) {
  fn();
  passed++;
  console.log(`PASS [${passed}]: ${name}`);
}

import { addDays, format } from 'date-fns';

function makeHotel(settingsOverrides: Record<string, any> = {}): Hotel {
  return {
    id: 'hotel-sync-test',
    name: "Tide' Hotels and Resorts",
    currency: 'NGN',
    defaultCurrency: 'NGN',
    defaultCheckInTime: '14:00',
    defaultCheckOutTime: '12:00',
    taxes: [],
    rooms: [
      {
        id: 'room-101',
        roomNumber: '101',
        type: 'Deluxe',
        roomTypeId: 'rt-deluxe',
        price: 100000,
        status: 'occupied',
        floor: '1',
      },
    ],
    roomTypes: [{ id: 'rt-deluxe', name: 'Deluxe', basePrice: 100000, capacity: 2 }],
    settings: mergeHotelSettings(settingsOverrides),
  } as unknown as Hotel;
}

function makeStaff(overrides: Partial<UserProfile> = {}): UserProfile {
  return {
    uid: 'staff-1',
    email: 'staff@tidehotels.test',
    displayName: 'Test Staff',
    role: 'staff',
    staffRole: 'frontDesk',
    hotelId: 'hotel-sync-test',
    status: 'active',
    createdAt: '2026-01-01T00:00:00.000Z',
    permissions: [
      'check_in_guests',
      'check_out_guests',
      'view_reservations',
      'view_fb_orders',
      'create_fb_orders',
      'view_housekeeping',
      'view_financial_records',
      'view_ledger',
    ],
    ...overrides,
  };
}

function makeBalancedReservation(overrides: Partial<Reservation> = {}): {
  reservation: Reservation;
  ledgerEntries: LedgerEntry[];
} {
  const now = new Date();
  const checkInYmd = format(now, 'yyyy-MM-dd');
  const checkOutYmd = format(addDays(now, 1), 'yyyy-MM-dd');
  const reservation: Reservation = {
    id: 'res-101',
    hotelId: 'hotel-sync-test',
    guestId: 'guest-101',
    guestName: 'Test Guest',
    roomId: 'room-101',
    roomNumber: '101',
    checkIn: checkInYmd,
    checkOut: checkOutYmd,
    nights: 1,
    nightlyRate: 100000,
    totalAmount: 100000,
    paidAmount: 0,
    totalDiscount: 0,
    ledgerBalance: 100000,
    paymentStatus: 'unpaid',
    status: 'checked_in',
    createdAt: `${checkInYmd}T12:00:00.000Z`,
    ...overrides,
  };

  const ledgerEntries: LedgerEntry[] = [
    {
      id: 'chg-1',
      hotelId: 'hotel-sync-test',
      guestId: 'guest-101',
      reservationId: 'res-101',
      type: 'debit',
      category: 'room',
      chargeType: 'room_rate',
      amount: reservation.totalAmount,
      description: 'Room Charge: Room 101 (Night 1)',
      timestamp: `${checkInYmd}T12:05:00.000Z`,
      postedBy: 'staff-1',
    },
  ];

  if ((reservation.paidAmount || 0) > 0) {
    ledgerEntries.push({
      id: 'pay-1',
      hotelId: 'hotel-sync-test',
      guestId: 'guest-101',
      reservationId: 'res-101',
      type: 'credit',
      category: 'payment',
      amount: reservation.paidAmount!,
      description: 'Payment',
      timestamp: '2026-12-01T12:10:00.000Z',
      postedBy: 'staff-1',
    });
  }

  return { reservation, ledgerEntries };
}

test('1. mergeHotelSettings normalizes coupled checkout rules and default booking source safely', () => {
  const legacyAllowOutstanding = mergeHotelSettings({
    checkout: { allowBalanceOutstanding: true },
    reservations: { defaultBookingSourceId: 'Walk-in' },
  });
  assert.equal(legacyAllowOutstanding.checkout.allowBalanceOutstanding, true);
  assert.equal(legacyAllowOutstanding.checkout.preventOwingGuestCheckout, false);
  assert.equal(legacyAllowOutstanding.checkout.requireFullPaymentBeforeCheckout, false);
  assert.ok(Array.isArray(legacyAllowOutstanding.reservations.bookingSources));
  assert.ok(legacyAllowOutstanding.reservations.bookingSources.length > 0);
  assert.ok(
    legacyAllowOutstanding.reservations.bookingSources.some(
      (s) => s.id === legacyAllowOutstanding.reservations.defaultBookingSourceId
    )
  );

  const strictPayFirst = mergeHotelSettings({
    checkout: { requireFullPaymentBeforeCheckout: true },
  });
  assert.equal(strictPayFirst.checkout.requireFullPaymentBeforeCheckout, true);
  assert.equal(strictPayFirst.checkout.allowBalanceOutstanding, false);
});

test('2. settingsManager synchronizes key subscribers across snapshot and client updates', () => {
  const received: boolean[] = [];
  settingsManager.syncFromHotelSnapshot(
    mergeHotelSettings({ checkout: { allowBalanceOutstanding: false } })
  );
  const unsub = settingsManager.subscribeToKey('checkout.allowBalanceOutstanding', (val) => {
    received.push(Boolean(val));
  });
  settingsManager.setSettings(
    mergeHotelSettings({ checkout: { allowBalanceOutstanding: true } })
  );
  unsub();
  assert.deepEqual(received, [false, true]);
  assert.equal(settingsManager.getCheckoutSettings().allowBalanceOutstanding, true);
});

test('3. canCheckout enforces Strict Zero-Balance Checkout and Require Approval for Debt Checkout', () => {
  const { reservation, ledgerEntries } = makeBalancedReservation({
    corporateId: 'corp-1',
    totalAmount: 100000,
    paidAmount: 0,
    ledgerBalance: 100000,
  });

  // Strict Zero-Balance blocks even corporate postpaid accounts
  const strictHotel = makeHotel({
    checkout: {
      allowBalanceOutstanding: false,
      preventOwingGuestCheckout: true,
      allowPostpaidCheckout: true,
    },
  });
  const strictResult = canCheckout(strictHotel, makeStaff(), reservation, ledgerEntries);
  assert.equal(strictResult.allowed, false);
  assert.match(strictResult.detail?.policyName || '', /Strict Zero-Balance/i);

  // Require Approval for Debt Checkout blocks regular front desk, allows manager or admin
  const approvalHotel = makeHotel({
    checkout: {
      allowBalanceOutstanding: true,
      preventOwingGuestCheckout: false,
      requireApprovalForDebtCheckout: true,
    },
  });
  const regularStaffRes = canCheckout(approvalHotel, makeStaff({ staffRole: 'frontDesk' }), reservation, ledgerEntries);
  assert.equal(regularStaffRes.allowed, false);
  assert.match(regularStaffRes.detail?.policyName || '', /Require Approval for Debt Checkout/i);

  const managerRes = canCheckout(approvalHotel, makeStaff({ staffRole: 'manager' }), reservation, ledgerEntries);
  assert.equal(managerRes.allowed, true);

  const adminRes = canCheckout(approvalHotel, makeStaff({ role: 'hotelAdmin' }), reservation, ledgerEntries);
  assert.equal(adminRes.allowed, true);
});

test('4. validateCheckoutPartialPayment enforces Allow Partial Payment Checkout', () => {
  const fullOnlyHotel = makeHotel({ checkout: { allowPartialPaymentCheckout: false } });
  const partialBlocked = validateCheckoutPartialPayment(fullOnlyHotel, 50000, 100000, true);
  assert.equal(partialBlocked.allowed, false);
  assert.match(partialBlocked.detail?.policyName || '', /Allow Partial Payment Checkout/i);

  const fullAllowed = validateCheckoutPartialPayment(fullOnlyHotel, 100000, 100000, true);
  assert.equal(fullAllowed.allowed, true);

  const partialAllowedHotel = makeHotel({ checkout: { allowPartialPaymentCheckout: true } });
  assert.equal(validateCheckoutPartialPayment(partialAllowedHotel, 50000, 100000, true).allowed, true);
});

test('5. canCheckIn enforces Housekeeping Hand-off (requireConfirmationForAvailability)', () => {
  const handoffHotel = makeHotel({
    housekeeping: { requireConfirmationForAvailability: true },
    checkIn: { allowManualRoomOverride: false },
  });
  const res = makeBalancedReservation({ paidAmount: 100000, ledgerBalance: 0, status: 'confirmed' }).reservation;
  const inspectedRoom: Room = {
    id: 'room-101',
    roomNumber: '101',
    type: 'Deluxe',
    price: 100000,
    status: 'inspected',
    housekeepingStatus: 'inspected',
    floor: '1',
  };
  const readyRoom: Room = {
    ...inspectedRoom,
    status: 'clean',
    housekeepingStatus: 'ready',
  };

  const blocked = canCheckIn(handoffHotel, makeStaff(), res, inspectedRoom);
  assert.equal(blocked.allowed, false);
  assert.match(blocked.detail?.policyName || '', /Housekeeping Hand-off/i);

  const ready = canCheckIn(handoffHotel, makeStaff(), res, readyRoom);
  assert.equal(ready.allowed, true);
});

test('6. Department Silos restrict cross-department visibility when restrictByDepartment is true', () => {
  const siloHotel = makeHotel({ staff: { restrictByDepartment: true } });
  const openHotel = makeHotel({ staff: { restrictByDepartment: false } });

  const fbStaff = makeStaff({
    department: 'Food & Beverage',
    permissions: ['view_fb_orders', 'create_fb_orders', 'view_reservations', 'view_housekeeping'],
  });

  // When silo disabled: inherits granular permissions
  assert.equal(isPMSModuleAssigned(fbStaff, 'kitchen', [], openHotel), true);
  assert.equal(isPMSModuleAssigned(fbStaff, 'reservations', [], openHotel), true);

  // When silo enabled: F&B sees kitchen, blocked from reservations & housekeeping
  assert.equal(isDepartmentModuleAllowed(fbStaff, 'kitchen', siloHotel), true);
  assert.equal(isPMSModuleAssigned(fbStaff, 'kitchen', [], siloHotel), true);
  assert.equal(isPMSModuleAssigned(fbStaff, 'reservations', [], siloHotel), false);
  assert.equal(isPMSModuleAssigned(fbStaff, 'housekeeping', [], siloHotel), false);

  // Admins & Managers retain cross-department access even with silos enabled
  const adminUser = makeStaff({ role: 'hotelAdmin', department: 'Management' });
  const managerUser = makeStaff({ staffRole: 'manager', department: 'Front Office' });
  assert.equal(isPMSModuleAssigned(adminUser, 'kitchen', [], siloHotel), true);
  assert.equal(isPMSModuleAssigned(managerUser, 'kitchen', [], siloHotel), true);
});

test('7. Payment Ownership Tracking and Hardened Security helpers behave consistently', () => {
  const trackedHotel = makeHotel({ payments: { trackPaymentStaff: true } });
  const untrackedHotel = makeHotel({ payments: { trackPaymentStaff: false } });
  const staff = makeStaff({ uid: 'cashier-9', displayName: 'Jane Cashier' });

  const trackedMeta = resolvePaymentStaffMetadata(trackedHotel, staff);
  assert.equal(trackedMeta.trackPaymentStaff, true);
  assert.equal(trackedMeta.postedBy, 'cashier-9');
  assert.equal(trackedMeta.userContext?.displayName, 'Jane Cashier');

  const untrackedMeta = resolvePaymentStaffMetadata(untrackedHotel, staff);
  assert.equal(untrackedMeta.trackPaymentStaff, false);
  assert.equal(untrackedMeta.postedBy, 'system');
  assert.equal(untrackedMeta.userContext, undefined);

  // Password expiry
  const now = Date.parse('2026-12-04T00:00:00.000Z');
  const oldPassStaff = makeStaff({ passwordChangedAt: '2026-09-01T00:00:00.000Z' });
  assert.equal(isPasswordExpired(oldPassStaff, 90, now).expired, true);
  assert.equal(isPasswordExpired(oldPassStaff, 0, now).expired, false);
  assert.equal(isPasswordExpired(makeStaff({ passwordChangedAt: '2026-12-01T00:00:00.000Z' }), 90, now).expired, false);

  // Lockout threshold
  const lock3 = evaluateLoginLockout(3, 5, null, now);
  assert.equal(lock3.isLocked, false);
  assert.equal(lock3.remainingAttempts, 2);
  const lock5 = evaluateLoginLockout(5, 5, null, now);
  assert.equal(lock5.isLocked, true);
  assert.equal(lock5.shouldLock, true);

  // Consent for high-risk actions
  const highRiskHotel = makeHotel({ security: { requireApprovalForSensitiveActions: true } });
  assert.equal(canPerformSensitiveAction(highRiskHotel, makeStaff({ staffRole: 'frontDesk' })).allowed, false);
  assert.equal(canPerformSensitiveAction(highRiskHotel, makeStaff({ staffRole: 'manager' })).allowed, true);
  assert.equal(canPerformSensitiveAction(highRiskHotel, makeStaff({ role: 'hotelAdmin' })).allowed, true);
});

console.log(`\nAll ${passed} tests passed!`);
