import assert from 'node:assert/strict';
import {
  computeFolioSummary,
  computeReconciledLedgerTotals,
} from '../modules/shared/folioSummary.ts';
import {
  computeReceiptFinancialSummary,
  computeReservationTaxAwareDisplay,
  processLedgerTaxes,
  reconcileMissingRoomInclusiveTaxes,
  resolveFnbDebitTaxSplit,
} from '../utils/receiptStayReconciliation.ts';
import { calculateReservationAccount } from '../utils/financialUtils.ts';
import { BillingEngine, calculateBilling, getReservationLiveBalance } from '../utils/billingEngine.ts';
import {
  calculateBookedRoomTotal,
  hasReservationRoomTransfer,
  resolveOverstayNightlyRate,
} from '../utils/rateSnapshot.ts';
import {
  computeEmailFinancialBreakdown,
  resolveNotificationEventFinancials,
} from '../modules/emailCustomization/shared/financialEmailBreakdown.ts';
import { hasPermission } from '../utils/permissions.ts';
import { callerIsHotelStaff, callerHasStaffManagement } from '../utils/serverSecurity.ts';
import type { Hotel, LedgerEntry, Reservation, Tax, UserProfile } from '../types.ts';

let passed = 0;
let failed = 0;

function runTest(name: string, fn: () => void) {
  try {
    fn();
    console.log(`PASS: ${name}`);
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
  settings: {
    checkout: {
      allowBalanceOutstanding: true,
      requireZeroBalanceCheckout: false,
    },
  },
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

console.log('=== Phase 1 Baseline Characterization Suite ===');

// 1. Corporate Deposit Email Characterization (after Step 2 fix: -1,000,000 maps to creditBalance = 1,000,000)
runTest('CHAR-1: Corporate account payment_settled with -1,000,000 credit balance resolves email context', () => {
  const res = resolveNotificationEventFinancials({
    eventType: 'corporate.payment_settled',
    hotel: tideHotelExclusive,
    corporateCurrentBalance: -1000000,
    meta: {
      amount: 1000000,
      paymentMethod: 'transfer',
      corporateName: 'Acme Corp',
    },
  });
  assert.equal(res.amountPaid, 1000000);
  assert.equal(res.balanceDue, 0);
  assert.equal(res.creditBalance, 1000000);
});

// 2. #YKCONZL4 Baseline Characterization (2x Rice without extra ledger tax = 23,488.25)
runTest('CHAR-2: #YKCONZL4 clean F&B + Room VAT 7.5% exclusive reconciles to 23,488.25', () => {
  const clock = new Date('2026-12-08T10:00:00.000Z');
  const res = {
    id: 'YKCONZL4_RES',
    hotelId: 'hotel-tide',
    guestId: 'guest-johnd',
    guestName: 'John D',
    roomId: 'room-204',
    roomNumber: '204',
    checkIn: '2026-12-07',
    checkOut: '2026-12-08',
    nights: 1,
    status: 'checked_in',
    nightlyRate: 153350,
    originalNightlyRate: 153350,
    totalAmount: 164851.25,
    paidAmount: 162863,
    autoNightDeduction: true,
  } as unknown as Reservation;

  const cleanLedger: LedgerEntry[] = [
    {
      id: 'le-room-1',
      hotelId: 'hotel-tide',
      reservationId: 'YKCONZL4_RES',
      guestId: 'guest-johnd',
      type: 'debit',
      category: 'room',
      chargeType: 'room_rate',
      amount: 153350,
      description: 'Room Charge - Room 204 (Night 1 of 1)',
      referenceId: 'YKCONZL4_RES_NIGHT_1',
      timestamp: '2026-12-07T14:00:00.000Z',
    },
    {
      id: 'le-room-vat',
      hotelId: 'hotel-tide',
      reservationId: 'YKCONZL4_RES',
      guestId: 'guest-johnd',
      type: 'debit',
      category: 'tax',
      amount: 11501.25,
      description: 'VAT (7.5%) for Room Charge - Room 204 (Night 1 of 1)',
      timestamp: '2026-12-07T14:00:00.000Z',
    },
    {
      id: 'le-fnb-1',
      hotelId: 'hotel-tide',
      reservationId: 'YKCONZL4_RES',
      guestId: 'guest-johnd',
      type: 'debit',
      category: 'F & B',
      amount: 10750,
      skipAutomaticTax: true,
      preTaxAmount: 10000,
      taxAmount: 750,
      totalOrderAmount: 10750,
      description: 'Main Restaurant — F&B Charge (Bill #FB-101): 1x Rice',
      referenceId: 'ord-1',
      timestamp: '2026-12-07T16:00:00.000Z',
    } as any,
    {
      id: 'le-fnb-add',
      hotelId: 'hotel-tide',
      reservationId: 'YKCONZL4_RES',
      guestId: 'guest-johnd',
      type: 'debit',
      category: 'F & B',
      amount: 10750,
      skipAutomaticTax: true,
      preTaxAmount: 10000,
      taxAmount: 750,
      totalOrderAmount: 10750,
      description: 'F & B Order Additional Items (Room 204): 1x Rice',
      referenceId: 'ord-1_ADD_1',
      timestamp: '2026-12-07T16:05:00.000Z',
    } as any,
    {
      id: 'le-pay-1',
      hotelId: 'hotel-tide',
      reservationId: 'YKCONZL4_RES',
      guestId: 'guest-johnd',
      type: 'credit',
      category: 'payment',
      amount: 162863,
      description: 'Guest Payment',
      timestamp: '2026-12-07T17:00:00.000Z',
    },
  ];

  const disp = computeReservationTaxAwareDisplay(res, tideHotelExclusive, cleanLedger, {
    currentTime: clock,
  });
  const acc = calculateReservationAccount(res, tideHotelExclusive, cleanLedger, {
    currentTime: clock,
  });
  const folio = computeFolioSummary(cleanLedger, {
    currentRoomNumber: '204',
    reservationStatus: 'checked_in',
  });
  const email = computeEmailFinancialBreakdown({
    hotel: tideHotelExclusive,
    reservation: res,
    ledgerEntries: cleanLedger,
    currentTime: clock,
  });

  assert.equal(disp.subtotal, 173350);
  assert.equal(disp.exclusiveTaxTotal, 13001.25);
  assert.equal(disp.netStayCharges, 186351.25);
  assert.equal(disp.balance, 23488.25);
  assert.equal(acc.netAmountDue, 23488.25);
  assert.equal(folio.balanceDue, 23488.25);
  assert.equal(email.remainingBalance, 23488.25);
});

// 3. Room Transfer Rate Snapshot & Overstay Characterization
runTest('CHAR-3: Room transfer preserves pre-transfer rate resolution and detects transfer', () => {
  const rooms = [
    { id: 'r-209', roomNumber: '209', type: 'Tranquil', roomTypeId: 'rt-1', price: 141500 },
    { id: 'r-204', roomNumber: '204', type: 'Luxury', roomTypeId: 'rt-2', price: 153350 },
  ];
  const roomTypes = [
    { id: 'rt-1', name: 'Tranquil', basePrice: 141500 },
    { id: 'rt-2', name: 'Luxury', basePrice: 153350 },
  ];
  const hotel = { ...tideHotelExclusive, rooms, roomTypes } as any;
  const res = {
    id: 'res-xfer',
    hotelId: 'hotel-tide',
    guestId: 'guest-1',
    guestName: 'John D',
    roomId: 'r-204',
    roomNumber: '204',
    checkIn: '2026-12-06',
    checkOut: '2026-12-08',
    nights: 2,
    status: 'checked_in',
    nightlyRate: 141500,
    originalNightlyRate: 141500,
    totalAmount: 294850,
    paidAmount: 0,
  } as unknown as Reservation;

  const ledger: LedgerEntry[] = [
    {
      id: 'le-1',
      hotelId: 'hotel-tide',
      reservationId: 'res-xfer',
      guestId: 'guest-1',
      type: 'debit',
      category: 'room',
      chargeType: 'room_rate',
      amount: 141500,
      description: 'Room Charge - Room 209 (Night 1 of 2)',
      referenceId: 'res-xfer_NIGHT_1',
      timestamp: '2026-12-06T14:00:00.000Z',
    },
    {
      id: 'le-2',
      hotelId: 'hotel-tide',
      reservationId: 'res-xfer',
      guestId: 'guest-1',
      type: 'debit',
      category: 'room',
      description: 'Room Transfer: From 209 to 204 (Price Adj: ₦11,850)',
      amount: 11850,
      timestamp: '2026-12-07T14:00:00.000Z',
    },
  ];

  assert.equal(hasReservationRoomTransfer(res, hotel, ledger), true);
  assert.equal(resolveOverstayNightlyRate(res, hotel, ledger), 153350);
  assert.equal(calculateBookedRoomTotal(res, 2, hotel, ledger), 283000);
});

// 4. Current RBAC / Permission Characterization
runTest('CHAR-4: Current frontend hasPermission and serverSecurity baseline behavior', () => {
  const frontDeskProfile = {
    uid: 'u-fd',
    role: 'staff',
    staffRole: 'frontDesk',
    hotelId: 'hotel-tide',
    status: 'active',
    customRoleId: 'cr-fd',
    permissions: ['view_reservations'],
  } as unknown as UserProfile;

  const customRoles = [
    {
      id: 'cr-fd',
      name: 'Front Desk Custom',
      status: 'active',
      permissions: ['view_reservations', 'check_in_guests'],
    },
  ];

  assert.equal(hasPermission(frontDeskProfile, 'check_in_guests', customRoles), true);
  assert.equal(hasPermission(frontDeskProfile, 'process_payments', customRoles), false);

  const caller = { uid: 'u-fd', email: 'fd@tide.com', profile: frontDeskProfile };
  assert.equal(callerIsHotelStaff(caller, 'hotel-tide'), true);
  assert.equal(callerIsHotelStaff(caller, 'other-hotel'), false);
  assert.equal(callerHasStaffManagement(caller, 'hotel-tide'), false);
});

console.log(`\nCharacterization Summary: ${passed} passed, ${failed} failed`);
if (failed > 0) process.exit(1);
