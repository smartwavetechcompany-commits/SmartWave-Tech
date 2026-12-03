import assert from 'node:assert/strict';
import { addDays, format, subDays } from 'date-fns';
import {
  BillingEngine,
  calculateBilling,
  calculateReservationAccount,
  getReservationLiveBalance,
} from '../utils/billingEngine';
import { calculateGuestFinancialPosition, validateGuestAccount } from '../services/financialService';
import { canCheckout, isCheckoutBlockedOnlyByPendingReconciliation } from '../utils/policyUtils';
import { settingsManager } from '../services/settingsManager';
import { DEFAULT_SETTINGS } from '../constants';
import { computeEmailFinancialBreakdown } from '../modules/emailCustomization/shared/financialEmailBreakdown';
import { computeFolioSummary, computeReconciledLedgerTotals } from '../modules/shared/folioSummary';
import type { Guest, Hotel, LedgerEntry, Reservation, Room, RoomType, UserProfile } from '../types';

let passed = 0;
function test(name: string, fn: () => void) {
  fn();
  passed++;
  console.log(`PASS [${passed}]: ${name}`);
}

const ROOM_TYPES: RoomType[] = [
  { id: 'rt-tranquil', name: 'The Tranquil Room (Double)', basePrice: 141500, capacity: 2 },
  { id: 'rt-odyssey', name: 'Odyssey Suite', basePrice: 2493000, capacity: 4 },
  { id: 'rt-sojourn', name: 'The Sojourn Room (Double)', basePrice: 121800, capacity: 2 },
  { id: 'rt-exec', name: 'Executive Suite', basePrice: 160000, capacity: 2 },
];

const ROOMS: Room[] = [
  { id: 'r-211', roomNumber: '211', type: 'The Tranquil Room (Double)', roomTypeId: 'rt-tranquil', price: 141500, status: 'available', floor: '2' },
  { id: 'r-312', roomNumber: '312', type: 'The Sojourn Room (Double)', roomTypeId: 'rt-sojourn', price: 121800, status: 'available', floor: '3' },
  { id: 'r-203', roomNumber: '203', type: 'Odyssey Suite', roomTypeId: 'rt-odyssey', price: 2493000, status: 'available', floor: '2' },
  { id: 'r-103', roomNumber: '103', type: 'The Sojourn Room (Double)', roomTypeId: 'rt-sojourn', price: 121800, status: 'occupied', floor: '1' },
  { id: 'r-305', roomNumber: '305', type: 'Executive Suite', roomTypeId: 'rt-exec', price: 160000, status: 'available', floor: '3' },
];

function buildHotel(): Hotel {
  return {
    id: 'hotel-tide',
    name: "Tide' Hotels and Resorts",
    currency: 'NGN',
    defaultCheckInTime: '14:00',
    defaultCheckOutTime: '12:00',
    overstayGraceHours: 1,
    settings: {
      checkout: {
        allowBalanceOutstanding: true,
        requireFullPaymentBeforeCheckout: false,
        allowPostpaidCheckout: false,
        gracePeriod: 60,
      },
    },
    taxes: [],
    rooms: ROOMS,
    roomTypes: ROOM_TYPES,
  } as unknown as Hotel;
}

function buildAdminProfile(): UserProfile {
  return {
    uid: 'admin-1',
    email: 'admin@tidehotels.test',
    displayName: 'Hotel Admin',
    role: 'hotelAdmin',
    hotelId: 'hotel-tide',
    permissions: ['check_out_guests'],
  } as unknown as UserProfile;
}

const now = new Date();
const todayDeadline = new Date(now.getFullYear(), now.getMonth(), now.getDate(), 13, 0, 0, 0);
const targetCheckout = now.getTime() > todayDeadline.getTime() ? now : subDays(now, 1);
const checkInYmd = format(subDays(targetCheckout, 1), 'yyyy-MM-dd');
const checkOutYmd = format(targetCheckout, 'yyyy-MM-dd');
const todayYmd = format(now, 'yyyy-MM-dd');
const futureCheckOutYmd = format(addDays(now, 1), 'yyyy-MM-dd');
const overstayClock = new Date(
  targetCheckout.getFullYear(),
  targetCheckout.getMonth(),
  targetCheckout.getDate(),
  13,
  30,
  0,
  0
);

function buildSf6qlwLedger(): LedgerEntry[] {
  return [
    {
      id: 'le-base',
      hotelId: 'hotel-tide',
      reservationId: 'res-sf6qlw',
      guestId: 'guest-francis',
      type: 'debit',
      category: 'room',
      chargeType: 'room_rate',
      amount: 141500,
      description: 'Room Charge: Room 211 (Night 1)',
      timestamp: `${checkInYmd}T12:28:00.000Z`,
    },
    {
      id: 'le-tr-1',
      hotelId: 'hotel-tide',
      reservationId: 'res-sf6qlw',
      guestId: 'guest-francis',
      type: 'credit',
      category: 'room',
      amount: 19700,
      description: 'Room Transfer: From 211 to 312 (Price Adj: -₦19,700)',
      timestamp: `${checkInYmd}T13:00:00.000Z`,
    },
    {
      id: 'le-tr-2',
      hotelId: 'hotel-tide',
      reservationId: 'res-sf6qlw',
      guestId: 'guest-francis',
      type: 'debit',
      category: 'room',
      amount: 2371200,
      description: 'Room Transfer: From 312 to 203 (Price Adj: +₦2,371,200)',
      timestamp: `${checkInYmd}T13:30:00.000Z`,
    },
    {
      id: 'le-tr-3',
      hotelId: 'hotel-tide',
      reservationId: 'res-sf6qlw',
      guestId: 'guest-francis',
      type: 'credit',
      category: 'room',
      amount: 2371200,
      description: 'Room Transfer: From 203 to 103 (Price Adj: -₦2,371,200)',
      timestamp: `${checkInYmd}T14:00:00.000Z`,
    },
    {
      id: 'le-fb-1',
      hotelId: 'hotel-tide',
      reservationId: 'res-sf6qlw',
      guestId: 'guest-francis',
      type: 'debit',
      category: 'F & B',
      amount: 10000,
      description: 'Main Restaurant — F&B Order 1',
      timestamp: `${checkInYmd}T18:00:00.000Z`,
    },
    {
      id: 'le-fb-2',
      hotelId: 'hotel-tide',
      reservationId: 'res-sf6qlw',
      guestId: 'guest-francis',
      type: 'debit',
      category: 'F & B',
      amount: 10000,
      description: 'Main Restaurant — F&B Order 2',
      timestamp: `${checkInYmd}T19:00:00.000Z`,
    },
    {
      id: 'le-fb-rev',
      hotelId: 'hotel-tide',
      reservationId: 'res-sf6qlw',
      guestId: 'guest-francis',
      type: 'credit',
      category: 'F & B',
      amount: 10000,
      description: 'REVERSAL: Main Restaurant — F&B Order 2 cancelled',
      timestamp: `${checkInYmd}T19:15:00.000Z`,
    },
    {
      id: 'le-pay-1',
      hotelId: 'hotel-tide',
      reservationId: 'res-sf6qlw',
      guestId: 'guest-francis',
      type: 'credit',
      category: 'payment',
      paymentMethod: 'transfer',
      amount: 160000,
      description: 'Guest Payment (Bank Transfer)',
      timestamp: `${checkInYmd}T20:00:00.000Z`,
    },
    {
      id: 'le-overstay-1',
      hotelId: 'hotel-tide',
      reservationId: 'res-sf6qlw',
      guestId: 'guest-francis',
      type: 'debit',
      category: 'room',
      chargeType: 'overstay',
      amount: 121800,
      description: 'Overstay Charge: Room 103 (+1 Night)',
      timestamp: `${checkOutYmd}T13:05:00.000Z`,
    },
  ];
}

test('1. SF6QLW: Reconcile totals & all views agree (Gross ₦283,300, Adj -₦19,700, Net ₦263,600, Paid ₦160,000, Rev ₦10,000, Bal ₦93,600)', () => {
  const hotel = buildHotel();
  const profile = buildAdminProfile();
  const ledger = buildSf6qlwLedger();

  const metrics = computeReconciledLedgerTotals(ledger, { currentRoomNumber: '103', reservationStatus: 'checked_in' });
  assert.equal(metrics.reversedUpgradeAmount, 2371200);
  assert.equal(metrics.grossCharges, 283300);
  assert.equal(metrics.rateAdjustments, -19700);
  assert.equal(metrics.netCharges, 263600);
  assert.equal(metrics.netChargesBeforeDiscounts, 263600);
  assert.equal(metrics.totalPayments, 160000);
  assert.equal(metrics.reversals, 10000);
  assert.equal(metrics.expectedBalance, 93600);

  const reconciledRes: Reservation = {
    id: 'res-sf6qlw',
    hotelId: 'hotel-tide',
    reservationNumber: 'SF6QLW',
    guestId: 'guest-francis',
    guestName: 'Francis Royce',
    roomId: 'r-103',
    roomNumber: '103',
    checkIn: checkInYmd,
    checkOut: checkOutYmd,
    nights: 1,
    overstayNights: 1,
    status: 'checked_in',
    originalNightlyRate: 141500,
    nightlyRate: 121800,
    totalAmount: metrics.netChargesBeforeDiscounts,
    paidAmount: metrics.totalPayments,
    ledgerBalance: metrics.expectedBalance,
  } as unknown as Reservation;

  const account = calculateReservationAccount(reconciledRes, hotel, ledger, { currentTime: overstayClock });
  assert.equal(account.totalCharges, 283300);
  assert.equal(account.totalRateAdjustments, -19700);
  assert.equal(account.netCharges, 263600);
  assert.equal(account.totalPayments, 160000);
  assert.equal(account.totalSpent, 160000);
  assert.equal(account.outstandingBalance, 93600);

  const billing = calculateBilling(reconciledRes, hotel, ledger);
  assert.equal(billing.totalCharges, 283300);
  assert.equal(billing.netCharges, 263600);
  assert.equal(billing.nightlyRate, 121800);
  assert.equal(billing.overstayCharge, 121800);
  assert.equal(billing.totalPayments, 160000);
  assert.equal(billing.outstandingBalance, 93600);

  const folioBreakdown = BillingEngine.calculateFolioBreakdown(reconciledRes, hotel, ledger, overstayClock);
  assert.equal(folioBreakdown.tier3.totalCharges, 283300);
  assert.equal(folioBreakdown.tier3.outstandingBalance, 93600);

  const summary = computeFolioSummary(ledger, { currentRoomNumber: '103', reservationStatus: 'checked_in' });
  assert.equal(summary.grossTotal, 283300);
  assert.equal(summary.rateAdjustments, -19700);
  assert.equal(summary.netCharges, 263600);
  assert.equal(summary.paymentsReceived, 160000);
  assert.equal(summary.reversals, 10000);
  assert.equal(summary.balanceDue, 93600);

  const emailBreakdown = computeEmailFinancialBreakdown({
    hotel,
    reservation: reconciledRes,
    ledgerEntries: ledger,
    currentTime: overstayClock,
  });
  assert.equal(emailBreakdown.originalAmount, 283300);
  assert.equal(emailBreakdown.netPayableAmount, 263600);
  assert.equal(emailBreakdown.amountPaid, 160000);
  assert.equal(emailBreakdown.remainingBalance, 93600);

  const guestProfile: Guest = {
    id: 'guest-francis',
    name: 'Francis Royce',
    ledgerBalance: 93600,
  } as unknown as Guest;
  const guestPos = calculateGuestFinancialPosition(guestProfile, [reconciledRes], hotel, ledger);
  assert.equal(guestPos.totalCharges, 283300);
  assert.equal(guestPos.totalSpent, 160000);
  assert.equal(guestPos.outstandingBalance, 93600);

  assert.equal(getReservationLiveBalance(reconciledRes, hotel, ledger), 93600);

  const validation = validateGuestAccount('guest-francis', {
    reservations: [reconciledRes],
    hotel,
    ledgerEntries: ledger,
    guestProfile,
    folioBalance: reconciledRes.ledgerBalance,
  });
  assert.equal(validation.isValid, true);

  const checkoutResult = canCheckout(hotel, profile, reconciledRes, ledger);
  assert.equal(checkoutResult.allowed, true);
});

test('2. Audit Gate remains strict: stale or tampered ledgerBalance still blocks checkout even for admin', () => {
  const hotel = buildHotel();
  const profile = buildAdminProfile();
  const ledger = buildSf6qlwLedger();

  const staleRes: Reservation = {
    id: 'res-sf6qlw',
    hotelId: 'hotel-tide',
    reservationNumber: 'SF6QLW',
    guestId: 'guest-francis',
    guestName: 'Francis Royce',
    roomId: 'r-103',
    roomNumber: '103',
    checkIn: checkInYmd,
    checkOut: checkOutYmd,
    nights: 1,
    overstayNights: 1,
    status: 'checked_in',
    originalNightlyRate: 141500,
    nightlyRate: 141500,
    totalAmount: 2654500,
    paidAmount: 160000,
    ledgerBalance: 2494500, // Stale pre-reconcile figure from screenshot
  } as unknown as Reservation;

  const blocked = canCheckout(hotel, profile, staleRes, ledger);
  assert.equal(blocked.allowed, false);
  assert.ok(blocked.message?.includes('Financial Consistency Audit Gate'));
  assert.ok(blocked.message?.includes('2,494,500'));
  assert.ok(blocked.message?.includes('93,600'));
});

test('3. Single upgrade without downgrade (103 -> 305, +₦38,200) keeps upgrade debit in charges & clears Audit Gate', () => {
  const hotel = buildHotel();
  const profile = buildAdminProfile();
  const ledger: LedgerEntry[] = [
    {
      id: 'up-1',
      hotelId: 'hotel-tide',
      reservationId: 'res-upg',
      guestId: 'guest-upg',
      type: 'debit',
      category: 'room',
      chargeType: 'room_rate',
      amount: 121800,
      description: 'Room Charge: Room 103 (Night 1)',
      timestamp: `${checkInYmd}T14:00:00.000Z`,
    },
    {
      id: 'up-2',
      hotelId: 'hotel-tide',
      reservationId: 'res-upg',
      guestId: 'guest-upg',
      type: 'debit',
      category: 'room',
      amount: 38200,
      description: 'Room Transfer: From 103 to 305 (Price Adj: +₦38,200)',
      timestamp: `${checkInYmd}T15:00:00.000Z`,
    },
    {
      id: 'up-3',
      hotelId: 'hotel-tide',
      reservationId: 'res-upg',
      guestId: 'guest-upg',
      type: 'credit',
      category: 'payment',
      amount: 60000,
      description: 'Guest Payment',
      timestamp: `${checkInYmd}T16:00:00.000Z`,
    },
  ];

  const metrics = computeReconciledLedgerTotals(ledger, { currentRoomNumber: '305', reservationStatus: 'checked_in' });
  assert.equal(metrics.reversedUpgradeAmount, 0);
  assert.equal(metrics.grossCharges, 160000);
  assert.equal(metrics.netCharges, 160000);
  assert.equal(metrics.totalPayments, 60000);
  assert.equal(metrics.expectedBalance, 100000);

  const res: Reservation = {
    id: 'res-upg',
    hotelId: 'hotel-tide',
    guestId: 'guest-upg',
    roomId: 'r-305',
    roomNumber: '305',
    checkIn: todayYmd,
    checkOut: futureCheckOutYmd,
    nights: 1,
    status: 'checked_in',
    totalAmount: metrics.netChargesBeforeDiscounts,
    paidAmount: metrics.totalPayments,
    ledgerBalance: metrics.expectedBalance,
  } as unknown as Reservation;

  assert.equal(canCheckout(hotel, profile, res, ledger).allowed, true);
});

test('4. Multi-night stay with upgrade then downgrade nets out intermediate suite rate', () => {
  const ledger: LedgerEntry[] = [
    {
      id: 'mn-1',
      hotelId: 'hotel-tide',
      reservationId: 'res-mn',
      guestId: 'guest-mn',
      type: 'debit',
      category: 'room',
      chargeType: 'room_rate',
      amount: 141500,
      description: 'Room Charge: Room 211 (Night 1)',
      timestamp: `${checkInYmd}T14:00:00.000Z`,
    },
    {
      id: 'mn-2',
      hotelId: 'hotel-tide',
      reservationId: 'res-mn',
      guestId: 'guest-mn',
      type: 'debit',
      category: 'room',
      chargeType: 'room_rate',
      amount: 121800,
      description: 'Room Charge: Room 103 (Night 2)',
      timestamp: `${checkOutYmd}T01:00:00.000Z`,
    },
    {
      id: 'mn-up',
      hotelId: 'hotel-tide',
      reservationId: 'res-mn',
      guestId: 'guest-mn',
      type: 'debit',
      category: 'room',
      amount: 2351500,
      description: 'Room Transfer: From 211 to 203 (Price Adj: +₦2,351,500)',
      timestamp: `${checkInYmd}T15:00:00.000Z`,
    },
    {
      id: 'mn-down',
      hotelId: 'hotel-tide',
      reservationId: 'res-mn',
      guestId: 'guest-mn',
      type: 'credit',
      category: 'room',
      amount: 2371200,
      description: 'Room Transfer: From 203 to 103 (Price Adj: -₦2,371,200)',
      timestamp: `${checkInYmd}T16:00:00.000Z`,
    },
  ];

  const metrics = computeReconciledLedgerTotals(ledger, { currentRoomNumber: '103', reservationStatus: 'checked_in' });
  assert.equal(metrics.reversedUpgradeAmount, 2351500);
  assert.equal(metrics.grossCharges, 263300);
  assert.equal(metrics.rateAdjustments, -19700);
  assert.equal(metrics.netCharges, 243600);
  assert.equal(metrics.expectedBalance, 243600);
});

test('5. Ordinary stay (no transfer) with F&B reversal credit under category "F & B" does not count reversal as payment', () => {
  const hotel = buildHotel();
  const profile = buildAdminProfile();
  const ledger: LedgerEntry[] = [
    {
      id: 'ord-1',
      hotelId: 'hotel-tide',
      reservationId: 'res-ord',
      guestId: 'guest-ord',
      type: 'debit',
      category: 'room',
      chargeType: 'room_rate',
      amount: 141500,
      description: 'Room Charge: Room 211 (Night 1)',
      timestamp: `${checkInYmd}T14:00:00.000Z`,
    },
    {
      id: 'ord-2',
      hotelId: 'hotel-tide',
      reservationId: 'res-ord',
      guestId: 'guest-ord',
      type: 'debit',
      category: 'F & B',
      amount: 20000,
      description: 'F&B Order',
      timestamp: `${checkInYmd}T18:00:00.000Z`,
    },
    {
      id: 'ord-3',
      hotelId: 'hotel-tide',
      reservationId: 'res-ord',
      guestId: 'guest-ord',
      type: 'credit',
      category: 'F & B',
      amount: 10000,
      description: 'REVERSAL: Partial F&B void',
      timestamp: `${checkInYmd}T18:10:00.000Z`,
    },
    {
      id: 'ord-4',
      hotelId: 'hotel-tide',
      reservationId: 'res-ord',
      guestId: 'guest-ord',
      type: 'credit',
      category: 'payment',
      amount: 50000,
      description: 'Cash payment',
      timestamp: `${checkInYmd}T19:00:00.000Z`,
    },
  ];

  const metrics = computeReconciledLedgerTotals(ledger, { currentRoomNumber: '211', reservationStatus: 'checked_in' });
  assert.equal(metrics.grossCharges, 161500);
  assert.equal(metrics.totalPayments, 50000);
  assert.equal(metrics.reversals, 10000);
  assert.equal(metrics.expectedBalance, 101500);

  const res: Reservation = {
    id: 'res-ord',
    hotelId: 'hotel-tide',
    guestId: 'guest-ord',
    roomId: 'r-211',
    roomNumber: '211',
    checkIn: todayYmd,
    checkOut: futureCheckOutYmd,
    nights: 1,
    status: 'checked_in',
    totalAmount: metrics.netChargesBeforeDiscounts,
    paidAmount: metrics.totalPayments,
    ledgerBalance: metrics.expectedBalance,
  } as unknown as Reservation;

  assert.equal(canCheckout(hotel, profile, res, ledger).allowed, true);
});

test('6. SF6QLW stale folioBalance: Audit Gate blocks raw state, while pending-reconcile helper unlocks preview when policies allow', () => {
  const hotel = buildHotel();
  const profile = buildAdminProfile();
  const ledger = buildSf6qlwLedger();

  const staleRes: Reservation = {
    id: 'res-sf6qlw',
    hotelId: 'hotel-tide',
    reservationNumber: 'SF6QLW',
    guestId: 'guest-francis',
    guestName: 'Francis Royce',
    roomId: 'r-103',
    roomNumber: '103',
    checkIn: checkInYmd,
    checkOut: checkOutYmd,
    nights: 1,
    overstayNights: 1,
    status: 'checked_in',
    originalNightlyRate: 141500,
    nightlyRate: 141500,
    totalAmount: 2654500,
    paidAmount: 160000,
    ledgerBalance: 2494500,
  } as unknown as Reservation;

  const rawPolicy = canCheckout(hotel, profile, staleRes, ledger);
  assert.equal(rawPolicy.allowed, false);
  assert.equal(
    isCheckoutBlockedOnlyByPendingReconciliation(rawPolicy, hotel, profile, staleRes, ledger),
    true
  );
});

test('7. Checkout stays strictly locked when disabled by policy, missing permission, or corrupted ledger entries', () => {
  const ledger = buildSf6qlwLedger();
  const profile = buildAdminProfile();
  const staleRes: Reservation = {
    id: 'res-sf6qlw',
    hotelId: 'hotel-tide',
    reservationNumber: 'SF6QLW',
    guestId: 'guest-francis',
    guestName: 'Francis Royce',
    roomId: 'r-103',
    roomNumber: '103',
    checkIn: checkInYmd,
    checkOut: checkOutYmd,
    nights: 1,
    overstayNights: 1,
    status: 'checked_in',
    originalNightlyRate: 141500,
    nightlyRate: 141500,
    totalAmount: 2654500,
    paidAmount: 160000,
    ledgerBalance: 2494500,
  } as unknown as Reservation;

  // a) Allow Checkout with Outstanding Balance = OFF -> stays locked
  const hotelDisallowOutstanding = buildHotel();
  hotelDisallowOutstanding.settings!.checkout.allowBalanceOutstanding = false;
  const polDisallow = canCheckout(hotelDisallowOutstanding, profile, staleRes, ledger);
  assert.equal(polDisallow.allowed, false);
  assert.equal(
    isCheckoutBlockedOnlyByPendingReconciliation(polDisallow, hotelDisallowOutstanding, profile, staleRes, ledger),
    false
  );

  // b) Hard Pay-First Rule = ON -> stays locked
  const hotelHardPayFirst = buildHotel();
  hotelHardPayFirst.settings!.checkout.requireFullPaymentBeforeCheckout = true;
  const polHardPay = canCheckout(hotelHardPayFirst, profile, staleRes, ledger);
  assert.equal(polHardPay.allowed, false);
  assert.equal(
    isCheckoutBlockedOnlyByPendingReconciliation(polHardPay, hotelHardPayFirst, profile, staleRes, ledger),
    false
  );

  // c) Missing check_out_guests permission -> stays locked
  const hotelNormal = buildHotel();
  const unauthorizedStaff = {
    uid: 'staff-1',
    email: 'staff@tidehotels.test',
    role: 'receptionist',
    hotelId: 'hotel-tide',
    permissions: ['view_reservations'],
  } as unknown as UserProfile;
  const polNoPerm = canCheckout(hotelNormal, unauthorizedStaff, staleRes, ledger);
  assert.equal(polNoPerm.allowed, false);
  assert.equal(
    isCheckoutBlockedOnlyByPendingReconciliation(polNoPerm, hotelNormal, unauthorizedStaff, staleRes, ledger),
    false
  );

  // d) Corrupted ledger entry -> stays locked
  const corruptedLedger: LedgerEntry[] = [
    ...ledger,
    {
      id: 'le-bad',
      hotelId: 'hotel-tide',
      reservationId: 'res-sf6qlw',
      guestId: 'guest-francis',
      type: 'debit',
      category: 'room',
      amount: 5000,
      description: 'Forecast projected charge',
      source: 'projection',
      timestamp: `${checkOutYmd}T14:00:00.000Z`,
    } as unknown as LedgerEntry,
  ];
  const polCorrupted = canCheckout(hotelNormal, profile, staleRes, corruptedLedger);
  assert.equal(polCorrupted.allowed, false);
  assert.equal(
    isCheckoutBlockedOnlyByPendingReconciliation(polCorrupted, hotelNormal, profile, staleRes, corruptedLedger),
    false
  );
});

test('8. settingsManager syncFromHotelSnapshot & setSettings propagate Admin Controls cleanly without false client flag', () => {
  const snapshots: boolean[] = [];
  const unsub = settingsManager.subscribe((s) => {
    snapshots.push(Boolean(s.checkout?.allowBalanceOutstanding));
  });

  const base = JSON.parse(JSON.stringify(DEFAULT_SETTINGS));
  base.checkout.allowBalanceOutstanding = false;
  settingsManager.syncFromHotelSnapshot(base);
  assert.equal((settingsManager as any).clientInitiatedUpdate, false);
  assert.equal(settingsManager.getSettings().checkout.allowBalanceOutstanding, false);

  const toggled = JSON.parse(JSON.stringify(base));
  toggled.checkout.allowBalanceOutstanding = true;
  settingsManager.setSettings(toggled);
  assert.equal(settingsManager.getSettings().checkout.allowBalanceOutstanding, true);
  assert.ok(snapshots.includes(false) && snapshots.includes(true));

  unsub();
  settingsManager.cleanup();
});

console.log(`\nAll ${passed} Checkout Audit Gate & Reconcile tests passed!`);
