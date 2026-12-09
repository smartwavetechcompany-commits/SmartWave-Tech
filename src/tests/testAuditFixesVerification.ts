import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { computeFolioSummary, computeReconciledLedgerTotals } from '../modules/shared/folioSummary';
import { computeReservationTaxAwareDisplay } from '../utils/receiptStayReconciliation';
import { calculateReservationAccount } from '../utils/financialUtils';
import { calculateBilling } from '../utils/billingEngine';
import {
  computeEmailFinancialBreakdown,
  resolveNotificationEventFinancials,
} from '../modules/emailCustomization/shared/financialEmailBreakdown';
import { hasPermission, hasFinancialVisibility } from '../utils/permissions';
import {
  callerIsHotelStaff,
  callerCan,
  callerHasAnyPermission,
  callerHasStaffManagement,
} from '../utils/serverSecurity';
import type { Hotel, LedgerEntry, Reservation, Tax, UserProfile } from '../types';

let passed = 0;
let failed = 0;

function test(name: string, fn: () => void) {
  try {
    fn();
    console.log(`PASS [${passed + 1}]: ${name}`);
    passed++;
  } catch (err: any) {
    console.error(`FAIL: ${name}`);
    console.error(err?.stack || err);
    failed++;
  }
}

const tideHotelExclusive: Hotel = {
  id: 'hotel-tide',
  name: "Tide' Hotels and Resorts",
  defaultCurrency: 'NGN',
  defaultCheckInTime: '14:00',
  defaultCheckOutTime: '12:00',
  rooms: [
    { id: 'r-209', roomNumber: '209', type: 'Tranquil Room Double', roomTypeId: 'rt-1', price: 141500 },
    { id: 'r-204', roomNumber: '204', type: 'Luxury Double', roomTypeId: 'rt-2', price: 153350 },
  ],
  roomTypes: [
    { id: 'rt-1', name: 'Tranquil Room Double', basePrice: 141500 },
    { id: 'rt-2', name: 'Luxury Double', basePrice: 153350 },
  ],
  taxes: [
    {
      id: 'tax-vat',
      name: 'VAT',
      percentage: 7.5,
      category: 'all',
      type: 'VAT',
      isInclusive: false,
      showOnReceipt: true,
      showOnFolio: true,
      discountsReduceTaxableBase: true,
      status: 'active',
    } as Tax,
  ],
} as unknown as Hotel;

console.log('=== Audit Fixes End-to-End Verification Suite ===');

// 1. #YKCONZL4 (John D): Room 209 -> Room 204 upgrade + 2x Rice (no double VAT) + 152,113 paid = 34,238.25
test('FIX-1: #YKCONZL4 room upgrade (209->204), 2x Rice (no double tax), and payment reconcile across all views to exact 34,238.25', () => {
  const clock = new Date('2026-12-07T18:00:00.000Z');
  const res = {
    id: 'YKCONZL4',
    hotelId: 'hotel-tide',
    guestId: 'guest-johnd',
    guestName: 'John D',
    roomId: 'r-204',
    roomNumber: '204',
    checkIn: '2026-12-07',
    checkOut: '2026-12-08',
    nights: 1,
    status: 'checked_in',
    nightlyRate: 153350,
    originalNightlyRate: 141500,
    totalAmount: 164851.25,
    paidAmount: 152113,
    autoNightDeduction: true,
  } as unknown as Reservation;

  const ledger: LedgerEntry[] = [
    {
      id: 'le-room-209',
      hotelId: 'hotel-tide',
      reservationId: 'YKCONZL4',
      guestId: 'guest-johnd',
      type: 'debit',
      category: 'room',
      chargeType: 'room_rate',
      amount: 141500,
      description: 'Room Charge: Room 209 (Night of Dec 07, 2026)',
      referenceId: 'YKCONZL4_NIGHT_1',
      timestamp: '2026-12-07T11:06:00.000Z',
    },
    {
      id: 'le-room-vat',
      hotelId: 'hotel-tide',
      reservationId: 'YKCONZL4',
      guestId: 'guest-johnd',
      type: 'debit',
      category: 'tax',
      amount: 10612.5,
      description: 'VAT (7.5%) for Room Charge: Room 209 (Night of Dec 07, 2026)',
      timestamp: '2026-12-07T11:06:01.000Z',
    },
    {
      id: 'le-pay-1',
      hotelId: 'hotel-tide',
      reservationId: 'YKCONZL4',
      guestId: 'guest-johnd',
      type: 'credit',
      category: 'payment',
      amount: 152113,
      description: 'Payment Received (Transfer)',
      timestamp: '2026-12-07T11:10:00.000Z',
    },
    {
      id: 'le-fnb-1',
      hotelId: 'hotel-tide',
      reservationId: 'YKCONZL4',
      guestId: 'guest-johnd',
      type: 'debit',
      category: 'F & B',
      amount: 10750,
      skipAutomaticTax: true,
      preTaxAmount: 10000,
      taxAmount: 750,
      totalOrderAmount: 10750,
      description: 'Main Restaurant — F&B Charge (Bill #FB-20261207-7436): 1x rice',
      billNumber: 'FB-20261207-7436',
      referenceId: 'ord-7436',
      timestamp: '2026-12-07T12:00:00.000Z',
    } as any,
    {
      id: 'le-fnb-add',
      hotelId: 'hotel-tide',
      reservationId: 'YKCONZL4',
      guestId: 'guest-johnd',
      type: 'debit',
      category: 'F & B',
      amount: 10750,
      skipAutomaticTax: true,
      preTaxAmount: 10000,
      taxAmount: 750,
      totalOrderAmount: 10750,
      description: 'F & B Order Additional Items (Room 209): 1x rice',
      referenceId: 'ord-7436_ADD_1',
      timestamp: '2026-12-07T12:15:00.000Z',
    } as any,
    {
      id: 'le-xfer-upgrade',
      hotelId: 'hotel-tide',
      reservationId: 'YKCONZL4',
      guestId: 'guest-johnd',
      type: 'debit',
      category: 'room',
      amount: 11850,
      description: 'Room Transfer: From Room 209 to Room 204 (Upgrade: 1 night(s) @ +₦11,850/nt)',
      timestamp: '2026-12-07T13:00:00.000Z',
    },
    {
      id: 'le-xfer-upgrade-vat',
      hotelId: 'hotel-tide',
      reservationId: 'YKCONZL4',
      guestId: 'guest-johnd',
      type: 'debit',
      category: 'tax',
      amount: 888.75,
      description: 'VAT (7.5%) for Room Transfer: From Room 209 to Room 204',
      timestamp: '2026-12-07T13:00:01.000Z',
    },
  ];

  const folio = computeFolioSummary(ledger, { currentRoomNumber: '204', reservationStatus: 'checked_in' });
  const reconciled = computeReconciledLedgerTotals(ledger, { currentRoomNumber: '204', reservationStatus: 'checked_in' });
  const receipt = computeReservationTaxAwareDisplay(res, tideHotelExclusive, ledger, { currentTime: clock });
  const account = calculateReservationAccount(res, tideHotelExclusive, ledger, { currentTime: clock });
  const billing = calculateBilling(res, tideHotelExclusive, ledger, { currentTime: clock });
  const email = computeEmailFinancialBreakdown({
    hotel: tideHotelExclusive,
    reservation: res,
    ledgerEntries: ledger,
    currentTime: clock,
  });

  // 141,500 (room) + 20,000 (2x rice net) = 161,500 pre-adjustment subtotal; +11,850 transfer upgrade => 173,350 net room+F&B
  // 10,612.50 + 888.75 + 1,500 (2x 750) = 13,001.25 VAT
  // Grand total = 186,351.25; Paid = 152,113; Balance = 34,238.25
  assert.equal(receipt.subtotal, 161500);
  assert.equal(receipt.totalRateAdjustments, 11850);
  assert.equal(Number((receipt.subtotal + receipt.totalRateAdjustments).toFixed(2)), 173350);
  assert.equal(receipt.exclusiveTaxTotal, 13001.25);
  assert.equal(receipt.netStayCharges, 186351.25);
  assert.equal(receipt.balance, 34238.25);
  assert.equal(folio.balanceDue, 34238.25);
  assert.equal(reconciled.expectedBalance, 34238.25);
  assert.equal(account.netAmountDue, 34238.25);
  assert.equal(billing.outstandingBalance, 34238.25);
  assert.equal(email.remainingBalance, 34238.25);
});

// 2. Room Downgrade with exclusive tax credit adjustment (204 -> 209: -11,850 + -888.75 VAT)
test('FIX-2: Room transfer downgrade nets exclusive VAT credit cleanly and never counts tax credit as payment', () => {
  const clock = new Date('2026-12-07T18:00:00.000Z');
  const res = {
    id: 'DOWNGRADE_1',
    hotelId: 'hotel-tide',
    guestId: 'guest-d',
    guestName: 'Downgrade Guest',
    roomId: 'r-209',
    roomNumber: '209',
    checkIn: '2026-12-07',
    checkOut: '2026-12-08',
    nights: 1,
    status: 'checked_in',
    nightlyRate: 141500,
    originalNightlyRate: 153350,
    totalAmount: 152112.5,
    paidAmount: 0,
    autoNightDeduction: true,
  } as unknown as Reservation;

  const ledger: LedgerEntry[] = [
    {
      id: 'd-room',
      hotelId: 'hotel-tide',
      reservationId: 'DOWNGRADE_1',
      guestId: 'guest-d',
      type: 'debit',
      category: 'room',
      chargeType: 'room_rate',
      amount: 153350,
      description: 'Room Charge: Room 204 (Night of Dec 07, 2026)',
      timestamp: '2026-12-07T11:00:00.000Z',
    },
    {
      id: 'd-vat',
      hotelId: 'hotel-tide',
      reservationId: 'DOWNGRADE_1',
      guestId: 'guest-d',
      type: 'debit',
      category: 'tax',
      amount: 11501.25,
      description: 'VAT (7.5%) for Room Charge: Room 204 (Night of Dec 07, 2026)',
      timestamp: '2026-12-07T11:00:01.000Z',
    },
    {
      id: 'd-adj',
      hotelId: 'hotel-tide',
      reservationId: 'DOWNGRADE_1',
      guestId: 'guest-d',
      type: 'credit',
      category: 'room',
      amount: 11850,
      description: 'Room Transfer: From Room 204 to Room 209 (Price Adj: -₦11,850)',
      timestamp: '2026-12-07T13:00:00.000Z',
    },
    {
      id: 'd-adj-vat',
      hotelId: 'hotel-tide',
      reservationId: 'DOWNGRADE_1',
      guestId: 'guest-d',
      type: 'credit',
      category: 'tax',
      amount: 888.75,
      description: 'VAT (7.5%) Credit Adjustment for Room Transfer: From Room 204 to Room 209',
      timestamp: '2026-12-07T13:00:01.000Z',
    },
  ];

  const folio = computeFolioSummary(ledger, { currentRoomNumber: '209', reservationStatus: 'checked_in' });
  const receipt = computeReservationTaxAwareDisplay(res, tideHotelExclusive, ledger, { currentTime: clock });
  const account = calculateReservationAccount(res, tideHotelExclusive, ledger, { currentTime: clock });
  const email = computeEmailFinancialBreakdown({
    hotel: tideHotelExclusive,
    reservation: res,
    ledgerEntries: ledger,
    currentTime: clock,
  });

  // 153,350 - 11,850 = 141,500; VAT 11,501.25 - 888.75 = 10,612.50; Total = 152,112.50
  assert.equal(folio.paymentsReceived, 0);
  assert.equal(folio.taxes, 10612.5);
  assert.equal(folio.balanceDue, 152112.5);
  assert.equal(receipt.exclusiveTaxTotal, 10612.5);
  assert.equal(receipt.netPaid, 0);
  assert.equal(receipt.balance, 152112.5);
  assert.equal(account.totalPayments, 0);
  assert.equal(account.netAmountDue, 152112.5);
  assert.equal(email.remainingBalance, 152112.5);
});

// 3. Corporate Credit Balance Email (-1,000,000 => Credit 1,000,000)
test('FIX-3: Corporate payment settled email renders credit balance (1,000,000) cleanly when currentBalance is -1,000,000', () => {
  const ctx = resolveNotificationEventFinancials({
    eventType: 'corporate.payment_settled',
    hotel: tideHotelExclusive,
    corporateCurrentBalance: -1000000,
    meta: { amount: 1000000, paymentMethod: 'transfer', corporateName: 'Zenith Corp' },
  });
  assert.equal(ctx.amountPaid, 1000000);
  assert.equal(ctx.balanceDue, 0);
  assert.equal(ctx.creditBalance, 1000000);
});

// 4. Integer-kobo precision + genuine NGN 4,056 F&B item preservation
test('FIX-4: Integer-kobo arithmetic eliminates float drift and preserves real ₦4,056 items', () => {
  const clock = new Date('2026-12-07T18:00:00.000Z');
  const res = {
    id: 'KOBO_4056',
    hotelId: 'hotel-tide',
    guestId: 'g-4056',
    guestName: 'Precision Guest',
    roomId: 'r-209',
    roomNumber: '209',
    checkIn: '2026-12-07',
    checkOut: '2026-12-08',
    nights: 1,
    status: 'checked_in',
    nightlyRate: 141500.33,
    totalAmount: 152112.85,
    paidAmount: 152112.85,
  } as unknown as Reservation;

  const ledger: LedgerEntry[] = [
    {
      id: 'k-1',
      hotelId: 'hotel-tide',
      reservationId: 'KOBO_4056',
      guestId: 'g-4056',
      type: 'debit',
      category: 'room',
      chargeType: 'room_rate',
      amount: 141500.33,
      description: 'Room Charge - Room 209',
      timestamp: '2026-12-07T11:00:00.000Z',
    },
    {
      id: 'k-2',
      hotelId: 'hotel-tide',
      reservationId: 'KOBO_4056',
      guestId: 'g-4056',
      type: 'debit',
      category: 'tax',
      amount: 10612.52,
      description: 'VAT (7.5%)',
      timestamp: '2026-12-07T11:00:01.000Z',
    },
    {
      id: 'k-3',
      hotelId: 'hotel-tide',
      reservationId: 'KOBO_4056',
      guestId: 'g-4056',
      type: 'debit',
      category: 'F & B',
      amount: 4056,
      description: 'Bar Snack: 1x Platter',
      timestamp: '2026-12-07T13:00:00.000Z',
    },
    {
      id: 'k-4',
      hotelId: 'hotel-tide',
      reservationId: 'KOBO_4056',
      guestId: 'g-4056',
      type: 'credit',
      category: 'payment',
      amount: 152112.85,
      description: 'Card Settlement',
      timestamp: '2026-12-07T14:00:00.000Z',
    },
  ];

  const folio = computeFolioSummary(ledger, { currentRoomNumber: '209', reservationStatus: 'checked_in' });
  const account = calculateReservationAccount(res, tideHotelExclusive, ledger, { currentTime: clock });
  assert.equal(folio.balanceDue, 4056);
  assert.equal(account.totalServiceCharges, 14668.52); // 10612.52 VAT + 4056 F&B
  assert.equal(account.netAmountDue, 4056);
});

// 5. End-to-End RBAC & Firestore Rules hardening checks
test('FIX-5: Unified RBAC blocks manager/staffRole/guest/suspended/disabled-custom-role bypasses & enforces tenant isolation', () => {
  const customRoles = [
    { id: 'cr-limited-mgr', name: 'Limited Manager', status: 'active', permissions: ['view_reservations', 'check_in_guests'] },
    { id: 'cr-disabled', name: 'Disabled Role', status: 'disabled', permissions: ['all'] },
    { id: 'cr-cashier', name: 'Cashier', status: 'active', permissions: ['view_ledger', 'receive_payments'] },
  ];

  // Manager with customRoleId lacking manage_staff or post_charges CANNOT manage staff or post charges
  const restrictedManager = {
    uid: 'u-mgr',
    role: 'manager',
    staffRole: 'admin',
    hotelId: 'hotel-tide',
    status: 'active',
    customRoleId: 'cr-limited-mgr',
  } as unknown as UserProfile;

  assert.equal(callerHasStaffManagement({ uid: 'u-mgr', email: 'm@t.com', profile: restrictedManager, customRoles }, 'hotel-tide'), false);
  assert.equal(callerCan({ uid: 'u-mgr', email: 'm@t.com', profile: restrictedManager, customRoles }, 'post_charges', 'hotel-tide'), false);
  assert.equal(callerCan({ uid: 'u-mgr', email: 'm@t.com', profile: restrictedManager, customRoles }, 'check_in_guests', 'hotel-tide'), true);
  assert.equal(hasFinancialVisibility(restrictedManager, customRoles), false);

  // Disabled customRoleId denies everything
  const disabledRoleUser = {
    uid: 'u-dis',
    role: 'staff',
    hotelId: 'hotel-tide',
    status: 'active',
    customRoleId: 'cr-disabled',
  } as unknown as UserProfile;
  assert.equal(callerCan({ uid: 'u-dis', email: 'd@t.com', profile: disabledRoleUser, customRoles }, 'view_reservations', 'hotel-tide'), false);

  // Guest & corporate profiles never pass callerIsHotelStaff
  const guestCaller = {
    uid: 'u-guest',
    email: 'g@t.com',
    profile: { uid: 'u-guest', role: 'guest', hotelId: 'hotel-tide', status: 'active' },
  };
  assert.equal(callerIsHotelStaff(guestCaller, 'hotel-tide'), false);
  assert.equal(callerCan(guestCaller, 'view_reservations', 'hotel-tide'), false);

  // Cross-tenant isolation strictly blocked
  const cashierCaller = {
    uid: 'u-cash',
    email: 'c@t.com',
    profile: { uid: 'u-cash', role: 'staff', hotelId: 'hotel-tide', status: 'active', customRoleId: 'cr-cashier' },
    customRoles,
  };
  assert.equal(callerHasAnyPermission(cashierCaller, ['receive_payments'], 'hotel-tide'), true);
  assert.equal(callerHasAnyPermission(cashierCaller, ['receive_payments'], 'other-hotel'), false);
  assert.equal(hasPermission(cashierCaller.profile, 'view_ledger', customRoles), true);
  assert.equal(hasFinancialVisibility(cashierCaller.profile, customRoles), true);

  // Verify firestore.rules contains zero dangerous cross-tenant `|| isAuthenticated()` or anonymous `kitchen_orders` rules
  const rulesText = fs.readFileSync(path.resolve(process.cwd(), 'firestore.rules'), 'utf8');
  assert.equal(rulesText.includes('allow read, delete: if true'), false, 'kitchen_orders public read/delete must be removed');
  assert.equal(rulesText.includes("allow read: if isSuperAdmin() || \n                       isStaffOf(hotelId) || \n                       sameHotel(hotelId) || \n                       isAuthenticated()"), false);
  assert.equal(rulesText.includes('match /ledger/{entryId} {\n        allow read: if isSuperAdmin() || isStaffOf(hotelId) || isHotelAdminUID(hotelId);'), true);
});

console.log(`\nVerification Summary: ${passed} passed, ${failed} failed`);
if (failed > 0) process.exit(1);
