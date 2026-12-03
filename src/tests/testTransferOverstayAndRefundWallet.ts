import assert from 'node:assert/strict';
import { addDays, format, subDays } from 'date-fns';
import {
  BillingEngine,
  calculateBilling,
  calculateReservationAccount,
  getReservationLiveBalance,
} from '../utils/billingEngine';
import { calculateStayDuration } from '../utils/dateUtils';
import { hasReservationRoomTransfer, resolveOverstayNightlyRate } from '../utils/rateSnapshot';
import { computeEmailFinancialBreakdown } from '../modules/emailCustomization/shared/financialEmailBreakdown';
import { computeFolioSummary } from '../modules/shared/folioSummary';
import {
  buildDeterministicRefundTxId,
  buildRefundToGuestAccountRecord,
} from '../services/guestDepositService';
import type { CorporateRate, Hotel, LedgerEntry, Reservation, Room, RoomType } from '../types';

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
  { id: 'rt-exec', name: 'Executive Suite', basePrice: 180000, capacity: 2 },
];

const ROOMS: Room[] = [
  {
    id: 'r-209',
    roomNumber: '209',
    type: 'The Tranquil Room (Double)',
    roomTypeId: 'rt-tranquil',
    price: 141500,
    status: 'available',
    floor: '2',
  },
  {
    id: 'r-odyssey',
    roomNumber: 'ODYSSEY',
    type: 'Odyssey Suite',
    roomTypeId: 'rt-odyssey',
    price: 2493000,
    status: 'available',
    floor: '3',
  },
  {
    id: 'r-103',
    roomNumber: '103',
    type: 'The Sojourn Room (Double)',
    roomTypeId: 'rt-sojourn',
    price: 121800,
    status: 'occupied',
    floor: '1',
  },
  {
    id: 'r-401',
    roomNumber: '401',
    type: 'Executive Suite',
    roomTypeId: 'rt-exec',
    price: 180000,
    status: 'occupied',
    floor: '4',
  },
];

const CORPORATE_RATES: CorporateRate[] = [
  {
    id: 'cr-sojourn',
    corporateId: 'corp-acme',
    roomTypeId: 'rt-sojourn',
    roomType: 'The Sojourn Room (Double)',
    rate: 95000,
    status: 'active',
  },
];

function buildTestHotel(): Hotel {
  return {
    id: 'hotel-tide',
    name: "Tide' Hotels and Resorts",
    currency: 'NGN',
    defaultCheckInTime: '14:00',
    defaultCheckOutTime: '12:00',
    overstayGraceHours: 1,
    settings: {
      checkout: {
        defaultTime: '12:00',
        gracePeriod: 60, // 60m grace -> overstay kicks in past 13:00
      },
    },
    taxes: [],
    rooms: ROOMS,
    roomTypes: ROOM_TYPES,
    corporateRates: CORPORATE_RATES,
  } as unknown as Hotel;
}

// Pick checkout date dynamically so live `new Date()` is strictly between (12:00 + 60m) and +24h -> always 1 overstay night.
const now = new Date();
const todayOverstayDeadline = new Date(now.getFullYear(), now.getMonth(), now.getDate(), 13, 0, 0, 0);
const targetCheckoutDate = now.getTime() > todayOverstayDeadline.getTime() ? now : subDays(now, 1);
const checkInYmd = format(subDays(targetCheckoutDate, 1), 'yyyy-MM-dd');
const checkOutYmd = format(targetCheckoutDate, 'yyyy-MM-dd');
const overstayPastGraceClock = new Date(
  targetCheckoutDate.getFullYear(),
  targetCheckoutDate.getMonth(),
  targetCheckoutDate.getDate(),
  13,
  30,
  0,
  0
);
const withinGraceClock = new Date(
  targetCheckoutDate.getFullYear(),
  targetCheckoutDate.getMonth(),
  targetCheckoutDate.getDate(),
  12,
  30,
  0,
  0
);

function buildFrancisRoyceScenario(): {
  hotel: Hotel;
  reservation: Reservation;
  ledger: LedgerEntry[];
} {
  const hotel = buildTestHotel();
  const reservation: Reservation = {
    id: 'res-sf6qlw',
    hotelId: 'hotel-tide',
    reservationNumber: 'SF6QLW',
    guestId: 'guest-francis',
    guestName: 'Francis Royce',
    guestEmail: 'francis@example.com',
    guestPhone: '08000000001',
    roomId: 'r-103',
    roomNumber: '103',
    roomType: 'The Sojourn Room (Double)',
    checkIn: checkInYmd,
    checkOut: checkOutYmd,
    nights: 1,
    status: 'checked_in',
    originalNightlyRate: 141500,
    nightlyRate: 141500,
    totalAmount: 141500,
    paidAmount: 60000,
    rateSnapshot: {
      originalNightlyRate: 141500,
      originalRateSource: 'room_rate',
      originalEffectiveDate: checkInYmd,
      nightlyRates: [
        {
          nightIndex: 1,
          date: checkInYmd,
          rate: 141500,
          source: 'room_rate',
          segment: 'original',
          effectiveDate: checkInYmd,
        },
      ],
      extensions: [],
      lastUpdatedAt: new Date(subDays(now, 2)).toISOString(),
    },
  } as unknown as Reservation;

  const ledger: LedgerEntry[] = [
    {
      id: 'le-room-1',
      hotelId: 'hotel-tide',
      reservationId: 'res-sf6qlw',
      guestId: 'guest-francis',
      type: 'debit',
      category: 'room',
      chargeType: 'room_rate',
      amount: 141500,
      description: 'Room Charge: Room 209 (Night 1)',
      timestamp: `${checkInYmd}T14:00:00.000Z`,
    },
    {
      id: 'le-transfer-up',
      hotelId: 'hotel-tide',
      reservationId: 'res-sf6qlw',
      guestId: 'guest-francis',
      type: 'debit',
      category: 'room',
      amount: 2371200,
      description: 'Room Transfer: From 209 to ODYSSEY (Price Adj: +₦2,371,200)',
      timestamp: `${checkInYmd}T15:00:00.000Z`,
    },
    {
      id: 'le-transfer-down',
      hotelId: 'hotel-tide',
      reservationId: 'res-sf6qlw',
      guestId: 'guest-francis',
      type: 'credit',
      category: 'room',
      amount: 2390900,
      description: 'Room Transfer: From ODYSSEY to 103 (Price Adj: -₦2,390,900)',
      timestamp: `${checkInYmd}T16:00:00.000Z`,
    },
    {
      id: 'le-fnb',
      hotelId: 'hotel-tide',
      reservationId: 'res-sf6qlw',
      guestId: 'guest-francis',
      type: 'debit',
      category: 'F & B',
      amount: 20000,
      description: 'Main Restaurant — F&B Charge (Bill #FB-20261201-7020): 2x Meal',
      timestamp: `${checkInYmd}T18:00:00.000Z`,
    },
    {
      id: 'le-fnb-rev',
      hotelId: 'hotel-tide',
      reservationId: 'res-sf6qlw',
      guestId: 'guest-francis',
      type: 'credit',
      category: 'reversal',
      amount: 10000,
      description: 'Reversal: Partial F&B cancellation',
      timestamp: `${checkInYmd}T19:00:00.000Z`,
    },
    {
      id: 'le-payment',
      hotelId: 'hotel-tide',
      reservationId: 'res-sf6qlw',
      guestId: 'guest-francis',
      type: 'credit',
      category: 'payment',
      paymentMethod: 'transfer',
      amount: 60000,
      description: 'Guest Payment (Bank Transfer)',
      timestamp: `${checkInYmd}T20:00:00.000Z`,
    },
  ];

  return { hotel, reservation, ledger };
}

test('1. Part 1: Res #SF6QLW overstay nightly rate resolves to current transferred room rate (₦121,800)', () => {
  const { hotel, reservation, ledger } = buildFrancisRoyceScenario();

  assert.equal(hasReservationRoomTransfer(reservation, hotel, ledger), true);
  assert.equal(BillingEngine.getNightlyRate(reservation, hotel, ledger), 141500);
  assert.equal(BillingEngine.getOverstayNightlyRate(reservation, hotel, ledger), 121800);

  const overstayAmt = BillingEngine.calculateOverstay(reservation, hotel, {
    currentTime: overstayPastGraceClock,
    ledgerEntries: ledger,
  });
  assert.equal(overstayAmt, 121800);

  const billing = calculateBilling(reservation, hotel, ledger);
  assert.equal(billing.extraNights, 1);
  assert.equal(billing.nightlyRate, 121800);
  assert.equal(billing.overstayCharge, 121800);
});

test('2. Part 2: Folio, Account, and Booking/Live Balance reconcile Res #SF6QLW (Gross ₦283,300, Adj -₦19,700, Paid ₦60,000, Net Due ₦193,600)', () => {
  const { hotel, reservation, ledger } = buildFrancisRoyceScenario();

  const folio = BillingEngine.calculateFolioBreakdown(
    reservation,
    hotel,
    ledger,
    overstayPastGraceClock
  );
  assert.equal(folio.tier1.baseRoomGross, 141500);
  assert.equal(folio.tier1.overstayGross, 121800);
  assert.equal(folio.tier1.ancillaryTotal, 20000);
  assert.equal(folio.tier1.totalGrossRate, 283300);
  assert.equal(folio.overstayNights, 1);
  assert.equal(folio.overstayCharge, 121800);
  assert.equal(folio.tier3.netAmountDue, 193600);

  const account = calculateReservationAccount(reservation, hotel, ledger, {
    currentTime: overstayPastGraceClock,
  });
  assert.equal(account.overstayNights, 1);
  assert.equal(account.totalOverstayCharges, 121800);
  // Reversal (-₦10,000) reduces debt via totalCredits, NEVER counted as Paid / Total Spent:
  assert.equal(account.totalPayments, 60000);
  assert.equal(account.totalSpent, 60000);
  assert.equal(account.totalRateAdjustments, -19700);
  assert.equal(account.netCharges, 263600);
  assert.equal(account.netAmountDue, 193600);
  // Normalized gross charges exclude reversed Odyssey Suite upgrade debit (₦283,300 = 141,500 + 121,800 + 20,000)
  assert.equal(account.totalCharges, 283300);

  const summary = computeFolioSummary(ledger, {
    currentRoomNumber: reservation.roomNumber,
    reservationStatus: reservation.status,
  });
  assert.equal(summary.reversals, 10000);
  assert.equal(summary.paymentsReceived, 60000);
  assert.equal(summary.rateAdjustments, -19700);
  assert.equal(summary.balanceDue, 71800); // Posted-only ledger balance before live ₦121,800 overstay
  assert.equal(getReservationLiveBalance(reservation, hotel, ledger), 193600);
});

test('3. Part 2: Email breakdown includes live unposted overstay (₦121,800) without double-counting posted overstay', () => {
  const { hotel, reservation, ledger } = buildFrancisRoyceScenario();

  const emailLive = computeEmailFinancialBreakdown({
    hotel,
    reservation,
    ledgerEntries: ledger,
    currentTime: overstayPastGraceClock,
  });
  assert.equal(emailLive.originalAmount, 283300);
  assert.equal(emailLive.rateAdjustments, -19700);
  assert.equal(emailLive.netPayableAmount, 263600);
  assert.equal(emailLive.amountPaid, 60000);
  assert.equal(emailLive.remainingBalance, 193600);
  assert.equal(emailLive.paymentStatus, 'Partially Paid');

  // Once night audit actually posts the overstay debit into ledger, email MUST NOT double-count it:
  const ledgerWithPostedOverstay: LedgerEntry[] = [
    ...ledger,
    {
      id: 'le-overstay-1',
      hotelId: 'hotel-tide',
      reservationId: 'res-sf6qlw',
      guestId: 'guest-francis',
      type: 'debit',
      category: 'room',
      chargeType: 'overstay',
      amount: 121800,
      description: `Overstay Night 1 - Room 103`,
      timestamp: `${checkOutYmd}T13:05:00.000Z`,
    },
  ];
  const emailPosted = computeEmailFinancialBreakdown({
    hotel,
    reservation,
    ledgerEntries: ledgerWithPostedOverstay,
    currentTime: overstayPastGraceClock,
  });
  assert.equal(emailPosted.originalAmount, 283300);
  assert.equal(emailPosted.netPayableAmount, 263600);
  assert.equal(emailPosted.amountPaid, 60000);
  assert.equal(emailPosted.remainingBalance, 193600);
});

test('4. Controls: Non-transfer manual/promo rate, corporate transferred stay, and within-grace period', () => {
  const hotel = buildTestHotel();

  // Control A: Non-transferred stay with negotiated/manual override (₦90,000 vs catalog ₦180,000)
  const nonTransferRes: Reservation = {
    id: 'res-manual',
    hotelId: 'hotel-tide',
    guestName: 'Manual Rate Guest',
    roomId: 'r-401',
    roomNumber: '401',
    checkIn: checkInYmd,
    checkOut: checkOutYmd,
    nights: 1,
    status: 'checked_in',
    originalNightlyRate: 90000,
    nightlyRate: 90000,
    totalAmount: 90000,
    paidAmount: 0,
  } as unknown as Reservation;
  assert.equal(hasReservationRoomTransfer(nonTransferRes, hotel, []), false);
  assert.equal(resolveOverstayNightlyRate(nonTransferRes, hotel, []), 90000);

  // Control B: Corporate reservation transferred into Room 103 uses active corporate rate (₦95,000)
  const corpTransferredRes: Reservation = {
    id: 'res-corp',
    hotelId: 'hotel-tide',
    guestName: 'Corp Guest',
    corporateId: 'corp-acme',
    roomId: 'r-103',
    roomNumber: '103',
    checkIn: checkInYmd,
    checkOut: checkOutYmd,
    nights: 1,
    status: 'checked_in',
    originalNightlyRate: 141500,
    nightlyRate: 141500,
  } as unknown as Reservation;
  const corpTransferLedger: LedgerEntry[] = [
    {
      id: 'c-tr-1',
      hotelId: 'hotel-tide',
      reservationId: 'res-corp',
      type: 'credit',
      category: 'room',
      amount: 46500,
      description: 'Room Transfer: From 209 to 103 (Price Adj: -₦46,500)',
      timestamp: `${checkInYmd}T14:30:00.000Z`,
    },
  ];
  assert.equal(BillingEngine.getOverstayNightlyRate(corpTransferredRes, hotel, corpTransferLedger), 95000);

  // Control C: Within 60m grace period (12:30 on checkout day) -> 0 overstay nights
  const graceDuration = calculateStayDuration(checkInYmd, checkOutYmd, undefined, 'checked_in', {
    hotel,
    res: { checkIn: checkInYmd, checkOut: checkOutYmd, status: 'checked_in' },
    currentTime: withinGraceClock,
  });
  assert.equal(graceDuration.overstayNights, 0);

  const { reservation, ledger } = buildFrancisRoyceScenario();
  const graceEmail = computeEmailFinancialBreakdown({
    hotel,
    reservation,
    ledgerEntries: ledger,
    currentTime: withinGraceClock,
  });
  assert.equal(graceEmail.originalAmount, 161500);
  assert.equal(graceEmail.remainingBalance, 71800);

  // Control D: Next day would trigger 2 overstay nights if not checked out
  const dayPlus1Clock = addDays(overstayPastGraceClock, 1);
  const twoNightsDur = calculateStayDuration(checkInYmd, checkOutYmd, undefined, 'checked_in', {
    hotel,
    res: reservation,
    currentTime: dayPlus1Clock,
  });
  assert.equal(twoNightsDur.overstayNights, 2);
});

test('5. Part 3: Refund-to-Guest-Account builder produces deterministic idempotent refund_credit record', () => {
  const txId1 = buildDeterministicRefundTxId('refund_order_FB-20261202-001');
  const txId2 = buildDeterministicRefundTxId('refund_order_FB-20261202-001');
  assert.equal(txId1, txId2);

  const built = buildRefundToGuestAccountRecord({
    txId: txId1,
    hotelId: 'hotel-tide',
    guestId: 'guest-francis',
    guestName: 'Francis Royce',
    currentBalance: 15000,
    amount: 20000,
    paymentMethod: 'card',
    description: 'Cancelled Paid F&B Order FB-20261202-001',
    sourceRefundRef: 'refund_order_FB-20261202-001',
    userContext: { uid: 'u1', displayName: 'Front Desk' },
    reservationId: 'res-sf6qlw',
    roomNumber: '103',
    kitchenOrderId: 'order-1',
    billNumber: 'FB-20261202-001',
  });

  assert.equal(built.balanceBefore, 15000);
  assert.equal(built.balanceAfter, 35000);
  assert.equal(built.transaction.type, 'refund_credit');
  assert.equal(built.transaction.amount, 20000);
  assert.equal(built.transaction.paymentMethod, 'card');
  assert.equal(built.transaction.originalPaymentMethod, 'card');
  assert.ok(built.transaction.description.startsWith('Refund to Guest Account - '));
  assert.equal(built.transaction.sourceRefundRef, 'refund_order_FB-20261202-001');
});

console.log(`\nAll ${passed} tests passed!`);
