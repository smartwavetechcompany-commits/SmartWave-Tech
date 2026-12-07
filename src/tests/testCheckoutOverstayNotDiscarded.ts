import assert from 'node:assert/strict';
import { calculateStayDuration } from '../utils/dateUtils';
import {
  computeReceiptFinancialSummary,
  computeReservationTaxAwareDisplay,
  getUnpostedDueStayCharges,
  processLedgerTaxes,
} from '../utils/receiptStayReconciliation';
import { computeFolioSummary, computeReconciledLedgerTotals } from '../modules/shared/folioSummary';
import { calculateReservationAccount } from '../utils/financialUtils';
import { BillingEngine } from '../utils/billingEngine';
import type { Hotel, LedgerEntry, Reservation, Tax } from '../types';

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

const tideHotel: Hotel = {
  id: 'hotel-tide',
  name: "Tide' Hotels and Resorts",
  defaultCurrency: 'NGN',
  defaultCheckInTime: '14:00',
  defaultCheckOutTime: '12:00',
  overstayPolicy: 'grace',
  overstayGraceHours: 2,
  autoChargeOverstays: true,
  settings: {
    checkout: {
      defaultTime: '12:00',
      gracePeriod: 120,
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

const buildPokk4eInHouse = (overrides?: Partial<Reservation>): Reservation =>
  ({
    id: 'POKK4E_RES',
    hotelId: 'hotel-tide',
    guestId: 'guest-francis',
    guestName: 'Francis Royce',
    roomId: 'room-309',
    roomNumber: '309',
    checkIn: '2026-12-04',
    checkOut: '2026-12-06',
    checkOutTime: '12:00',
    nights: 2,
    status: 'checked_in',
    nightlyRate: 141500,
    originalNightlyRate: 141500,
    totalAmount: 315918.75,
    paidAmount: 326531.25,
    autoNightDeduction: true,
    ...overrides,
  } as unknown as Reservation);

const pokk4ePostedLedgerBeforeOverstay: LedgerEntry[] = [
  {
    id: 'le-night-1',
    hotelId: 'hotel-tide',
    reservationId: 'POKK4E_RES',
    guestId: 'guest-francis',
    type: 'debit',
    category: 'room',
    chargeType: 'room_rate',
    amount: 141500,
    description: 'Room Charge: Room 309 (Night of Dec 04, 2026)',
    referenceId: 'POKK4E_RES_NIGHT_1',
    timestamp: '2026-12-04T10:17:00.000Z',
  },
  {
    id: 'le-fb-1',
    hotelId: 'hotel-tide',
    reservationId: 'POKK4E_RES',
    guestId: 'guest-francis',
    type: 'debit',
    category: 'F & B',
    amount: 10750,
    preTaxAmount: 10000,
    taxAmount: 750,
    totalOrderAmount: 10750,
    billNumber: 'FB-20261205-1902',
    outletName: 'Main Restaurant',
    settlementSource: 'F&B Outlet',
    skipAutomaticTax: true,
    taxBreakdown: [{ id: 'tax-vat', name: 'VAT', percentage: 7.5, amount: 750, isInclusive: false }],
    description: 'Main Restaurant — F&B Charge (Bill #FB-20261205-1902): 1x Beans',
    referenceId: 'order-fb-1',
    timestamp: '2026-12-05T10:43:00.000Z',
  } as LedgerEntry,
  {
    id: 'le-pay-1',
    hotelId: 'hotel-tide',
    reservationId: 'POKK4E_RES',
    guestId: 'guest-francis',
    type: 'credit',
    category: 'payment',
    paymentMethod: 'deposit',
    amount: 15781.25,
    description: 'Paid from Guest Account Deposit (Room 309)',
    timestamp: '2026-12-05T11:26:00.000Z',
  },
  {
    id: 'le-night-2',
    hotelId: 'hotel-tide',
    reservationId: 'POKK4E_RES',
    guestId: 'guest-francis',
    type: 'debit',
    category: 'room',
    chargeType: 'stay_extension',
    amount: 141500,
    description: 'Nightly Room Charge [Extension]: 309 (Night of Dec 05, 2026) (Night 2 of 2)',
    referenceId: 'POKK4E_RES_NIGHT_2',
    timestamp: '2026-12-05T11:45:00.000Z',
  },
  {
    id: 'le-night-2-vat',
    hotelId: 'hotel-tide',
    reservationId: 'POKK4E_RES',
    guestId: 'guest-francis',
    type: 'debit',
    category: 'tax',
    amount: 10612.5,
    description: 'VAT (7.5%) for Nightly Room Charge [Extension]: 309 (Night of Dec 05, 2026) (Night 2 of 2)',
    timestamp: '2026-12-05T11:45:00.000Z',
  },
  {
    id: 'le-fb-2',
    hotelId: 'hotel-tide',
    reservationId: 'POKK4E_RES',
    guestId: 'guest-francis',
    type: 'debit',
    category: 'F & B',
    amount: 10750,
    description: 'F & B Order Additional Items (Room 309): 1x beans',
    referenceId: 'order-fb-1_ADD_1',
    timestamp: '2026-12-06T10:37:00.000Z',
  },
  {
    id: 'le-pay-2',
    hotelId: 'hotel-tide',
    reservationId: 'POKK4E_RES',
    guestId: 'guest-francis',
    type: 'credit',
    category: 'payment',
    paymentMethod: 'deposit',
    amount: 10750,
    description: 'Paid from Guest Account Deposit (Room 309)',
    timestamp: '2026-12-06T11:24:00.000Z',
  },
  {
    id: 'le-pay-3',
    hotelId: 'hotel-tide',
    reservationId: 'POKK4E_RES',
    guestId: 'guest-francis',
    type: 'credit',
    category: 'payment',
    paymentMethod: 'deposit',
    amount: 300000,
    description: 'Paid from Guest Account Deposit (Room 309)',
    timestamp: '2026-12-06T11:25:00.000Z',
  },
];

console.log('=== Checkout Overstay & Guard Regression Test Suite ===');

runTest('1. In-house overstay preserves bookedNights=2, overstayNights=1, totalNights=3 (Dec 4 -> Dec 6 on Dec 7 09:30)', () => {
  const checkoutClock = new Date(2026, 11, 7, 9, 30, 0); // Dec 7, 2026 09:30 local
  const res = buildPokk4eInHouse();
  const dur = calculateStayDuration(res.checkIn, res.checkOut, res.overstayNights, res.status, {
    hotel: tideHotel,
    res,
    currentTime: checkoutClock,
  });
  assert.equal(dur.bookedNights, 2);
  assert.equal(dur.overstayNights, 1);
  assert.equal(dur.totalNights, 3);
  assert.equal(dur.actualStayedNights, 3);

  // Even if res.nights was previously shrunk to 1 by the old bug while checkIn=Dec 4, checkOut=Dec 6
  const corruptedInHouse = buildPokk4eInHouse({ nights: 1 });
  const repairedDur = calculateStayDuration(
    corruptedInHouse.checkIn,
    corruptedInHouse.checkOut,
    corruptedInHouse.overstayNights,
    corruptedInHouse.status,
    { hotel: tideHotel, res: corruptedInHouse, currentTime: checkoutClock }
  );
  assert.equal(repairedDur.bookedNights, 2);
  assert.equal(repairedDur.overstayNights, 1);
  assert.equal(repairedDur.totalNights, 3);
});

runTest('2. Checked-out overstay & same-day late checkout preserve bookedNights=2 and 3 total nights', () => {
  // Normal next-day overstay checkout (Dec 4 -> Dec 7, nights=2, overstay=1)
  const normalCheckedOut = buildPokk4eInHouse({
    checkOut: '2026-12-07',
    nights: 2,
    overstayNights: 1,
    status: 'checked_out',
  });
  const dNormal = calculateStayDuration(
    normalCheckedOut.checkIn,
    normalCheckedOut.checkOut,
    normalCheckedOut.overstayNights,
    'checked_out',
    { hotel: tideHotel, res: normalCheckedOut }
  );
  assert.equal(dNormal.bookedNights, 2);
  assert.equal(dNormal.overstayNights, 1);
  assert.equal(dNormal.actualStayedNights, 3);

  // Same-day late checkout past grace (Dec 4 -> Dec 6, checked out Dec 6 15:00 with overstay=1)
  const sameDayLate = buildPokk4eInHouse({
    checkOut: '2026-12-06',
    nights: 2,
    overstayNights: 1,
    status: 'checked_out',
  });
  const dLate = calculateStayDuration(
    sameDayLate.checkIn,
    sameDayLate.checkOut,
    sameDayLate.overstayNights,
    'checked_out',
    { hotel: tideHotel, res: sameDayLate }
  );
  assert.equal(dLate.bookedNights, 2);
  assert.equal(dLate.overstayNights, 1);
  assert.equal(dLate.actualStayedNights, 3);

  // Existing corrupted checked-out record (#POKK4E: checkIn=Dec 4, checkOut=Dec 7, nights=1, overstay=1)
  const corruptedCheckedOut = buildPokk4eInHouse({
    checkOut: '2026-12-07',
    nights: 1,
    overstayNights: 1,
    status: 'checked_out',
  });
  const dRecovered = calculateStayDuration(
    corruptedCheckedOut.checkIn,
    corruptedCheckedOut.checkOut,
    corruptedCheckedOut.overstayNights,
    'checked_out',
    { hotel: tideHotel, res: corruptedCheckedOut }
  );
  assert.equal(dRecovered.bookedNights, 2);
  assert.equal(dRecovered.overstayNights, 1);
  assert.equal(dRecovered.actualStayedNights, 3);
});

runTest('3. Francis Royce pre-checkout at Dec 7 09:30 projects unposted Dec 6 overstay and blocks checkout before overstay posts', () => {
  const checkoutClock = new Date(2026, 11, 7, 9, 30, 0);
  const res = buildPokk4eInHouse();

  const preDisplay = computeReservationTaxAwareDisplay(res, tideHotel, pokk4ePostedLedgerBeforeOverstay, {
    folioType: 'all',
    taxVisibilityField: 'showOnFolio',
    currentTime: checkoutClock,
  });
  assert.equal(preDisplay.summary.unpostedOverstayNights, 1);
  assert.equal(preDisplay.summary.unpostedLiveOverstayAmount, 141500);
  assert.equal(preDisplay.summary.unpostedRoomExclusiveTax, 10612.5);
  assert.equal(preDisplay.summary.liveStayDuration?.actualStayedNights, 3);
  assert.equal(preDisplay.summary.liveStayDuration?.bookedNights, 2);
  assert.equal(preDisplay.summary.liveStayDuration?.overstayNights, 1);

  const preCheckoutGuard = getUnpostedDueStayCharges({
    reservation: res,
    hotel: tideHotel,
    ledgerEntries: pokk4ePostedLedgerBeforeOverstay,
    now: checkoutClock,
    isPreCheckout: true,
  });
  assert.equal(preCheckoutGuard.hasUnpostedCharges, true);
  assert.equal(preCheckoutGuard.unpostedOverstayNightsCount, 1);
  assert.equal(preCheckoutGuard.unpostedLiveOverstayAmount, 141500);
  assert.equal(preCheckoutGuard.unpostedExclusiveTax, 10612.5);
  assert.equal(preCheckoutGuard.totalUnpostedAmount, 152112.5);
});

runTest('4. Once Dec 6 overstay + VAT post to ledger, checkout guard clears and guest balance preserves full debt (~N141,500)', () => {
  const checkoutClock = new Date(2026, 11, 7, 9, 30, 0);
  const res = buildPokk4eInHouse({ overstayNights: 1 });
  const ledgerWithOverstay: LedgerEntry[] = [
    ...pokk4ePostedLedgerBeforeOverstay,
    {
      id: 'le-overstay-1',
      hotelId: 'hotel-tide',
      reservationId: 'POKK4E_RES',
      guestId: 'guest-francis',
      type: 'debit',
      category: 'room',
      chargeType: 'overstay',
      amount: 141500,
      description: 'Overstay Room Charge: 309 (Night of Dec 06, 2026) (Period 1 past checkout)',
      referenceId: 'POKK4E_RES_OVERSTAY_1',
      timestamp: '2026-12-07T09:30:00.000Z',
    },
    {
      id: 'le-overstay-1-vat',
      hotelId: 'hotel-tide',
      reservationId: 'POKK4E_RES',
      guestId: 'guest-francis',
      type: 'debit',
      category: 'tax',
      amount: 10612.5,
      description: 'VAT (7.5%) for Overstay Room Charge: 309 (Night of Dec 06, 2026) (Period 1 past checkout)',
      timestamp: '2026-12-07T09:30:00.000Z',
    },
  ];

  const guardAfterPost = getUnpostedDueStayCharges({
    reservation: res,
    hotel: tideHotel,
    ledgerEntries: ledgerWithOverstay,
    now: checkoutClock,
    isPreCheckout: true,
  });
  assert.equal(guardAfterPost.hasUnpostedCharges, false);
  assert.equal(guardAfterPost.totalUnpostedAmount, 0);

  const account = calculateReservationAccount(res, tideHotel, ledgerWithOverstay, { currentTime: checkoutClock });
  // Posted ledger charges: 315,112.50 (prior) + 152,112.50 (Dec 6 overstay + VAT) = 467,225.00; paid 326,531.25 => owing 140,693.75 (~N141,500)
  assert.equal(account.outstandingBalance, 140693.75);

  const postOverstayDisplay = computeReservationTaxAwareDisplay(res, tideHotel, ledgerWithOverstay, {
    folioType: 'all',
    taxVisibilityField: 'showOnFolio',
    currentTime: checkoutClock,
  });
  assert.equal(postOverstayDisplay.subtotal, 444500);
  assert.equal(postOverstayDisplay.netStayCharges, 477837.5);
  assert.equal(postOverstayDisplay.balance, 151306.25);
});

runTest('5. Early checkout and auto-overstay-disabled stays are never falsely blocked by checkout guard', () => {
  // Early checkout: booked Dec 4 -> Dec 8 (4 nights), checking out Dec 6 10:00 with Nights 1 & 2 posted
  const earlyClock = new Date(2026, 11, 6, 10, 0, 0);
  const longRes = buildPokk4eInHouse({ checkOut: '2026-12-08', nights: 4 });
  const twoNightsLedger = pokk4ePostedLedgerBeforeOverstay.filter(
    (e) => e.id === 'le-night-1' || e.id === 'le-night-2' || e.id === 'le-night-2-vat'
  );
  const earlyGuard = getUnpostedDueStayCharges({
    reservation: longRes,
    hotel: tideHotel,
    ledgerEntries: twoNightsLedger,
    now: earlyClock,
    isPreCheckout: true,
  });
  assert.equal(earlyGuard.hasUnpostedCharges, false);
  assert.equal(earlyGuard.totalUnpostedAmount, 0);

  // autoChargeOverstays: false -> overstay not blocked
  const checkoutClock = new Date(2026, 11, 7, 9, 30, 0);
  const noAutoOverstayHotel = { ...tideHotel, autoChargeOverstays: false } as Hotel;
  const noOverstayGuard = getUnpostedDueStayCharges({
    reservation: buildPokk4eInHouse(),
    hotel: noAutoOverstayHotel,
    ledgerEntries: pokk4ePostedLedgerBeforeOverstay,
    now: checkoutClock,
    isPreCheckout: true,
  });
  assert.equal(noOverstayGuard.hasUnpostedCharges, false);
});

runTest('6. Refund guard blocks refunds when unposted overstay charges exist (both in-house and already-checked-out #POKK4E)', () => {
  const checkoutClock = new Date(2026, 11, 7, 9, 30, 0);

  // In-house with unposted Dec 6 overstay
  const inHouseGuard = getUnpostedDueStayCharges({
    reservation: buildPokk4eInHouse(),
    hotel: tideHotel,
    ledgerEntries: pokk4ePostedLedgerBeforeOverstay,
    now: checkoutClock,
  });
  assert.equal(inHouseGuard.hasUnpostedCharges, true);
  assert.equal(inHouseGuard.totalUnpostedAmount, 152112.5);

  // Already checked-out #POKK4E state (overstayNights: 1, postedOverstayCount: 0)
  const brokenCheckedOut = buildPokk4eInHouse({
    checkOut: '2026-12-07',
    nights: 1,
    overstayNights: 1,
    status: 'checked_out',
  });
  const checkedOutGuard = getUnpostedDueStayCharges({
    reservation: brokenCheckedOut,
    hotel: tideHotel,
    ledgerEntries: pokk4ePostedLedgerBeforeOverstay,
    now: checkoutClock,
  });
  assert.equal(checkedOutGuard.hasUnpostedCharges, true);
  assert.equal(checkedOutGuard.unpostedOverstayNightsCount, 1);
  assert.equal(checkedOutGuard.totalUnpostedAmount, 152112.5);
});

runTest('7. BillingEngine.calculateStay matches 3 nights (2 booked + 1 overstay) for audit & billing', () => {
  const checkoutClock = new Date(2026, 11, 7, 9, 30, 0);
  const res = buildPokk4eInHouse();
  const stay = BillingEngine.calculateStay(res, tideHotel, checkoutClock);
  assert.equal(stay.bookedNights, 2);
  assert.equal(stay.overstayNights, 1);
  assert.equal(stay.totalNights, 3);
  const label =
    stay.overstayNights > 0
      ? `(${stay.actualStayedNights} ${stay.actualStayedNights === 1 ? 'night' : 'nights'}: ${stay.bookedNights} booked + ${stay.overstayNights} overstay)`
      : `(${stay.bookedNights} Nights)`;
  assert.equal(label, '(3 nights: 2 booked + 1 overstay)');
});

runTest('8. #POKK4E after approved Steps 1 & 2 (Dec 06 overstay + VAT, plus missing booked room VAT): Folio, Booking Row, Guest Profile & Receipt all show identical balance (N152,112.50) and VAT (N33,393.75)', () => {
  const checkedOutPokk4e = buildPokk4eInHouse({
    checkOut: '2026-12-07',
    nights: 2,
    overstayNights: 1,
    status: 'checked_out',
    totalAmount: 478643.75,
    ledgerBalance: 152112.5,
  });

  const repairedLedger: LedgerEntry[] = [
    ...pokk4ePostedLedgerBeforeOverstay,
    // Existing auto-VAT from Dec 06 F&B additional beans (untouched since Optional Step 3 not approved)
    {
      id: 'le-fb-2-vat',
      hotelId: 'hotel-tide',
      reservationId: 'POKK4E_RES',
      guestId: 'guest-francis',
      type: 'debit',
      category: 'tax',
      amount: 806.25,
      description: 'VAT (7.5%) for F & B Order Additional Items (Room 309): 1x beans',
      timestamp: '2026-12-06T10:37:00.000Z',
    },
    // Step 1A: Dec 06 overstay night
    {
      id: 'le-overstay-1',
      hotelId: 'hotel-tide',
      reservationId: 'POKK4E_RES',
      guestId: 'guest-francis',
      type: 'debit',
      category: 'room',
      chargeType: 'overstay',
      amount: 141500,
      description: 'Overstay Room Charge: 309 (Night of Dec 06, 2026) (Period 1 past checkout)',
      referenceId: 'POKK4E_RES_OVERSTAY_1',
      timestamp: '2026-12-07T09:35:00.000Z',
    },
    // Step 1B: Auto-VAT from postToLedger for Dec 06 overstay night
    {
      id: 'le-overstay-1-vat',
      hotelId: 'hotel-tide',
      reservationId: 'POKK4E_RES',
      guestId: 'guest-francis',
      type: 'debit',
      category: 'tax',
      amount: 10612.5,
      description: 'VAT (7.5%) for Overstay Room Charge: 309 (Night of Dec 06, 2026) (Period 1 past checkout)',
      timestamp: '2026-12-07T09:35:00.000Z',
    },
    // Step 2: Missing VAT for untaxed Night 1 (Dec 04)
    {
      id: 'le-night-1-vat',
      hotelId: 'hotel-tide',
      reservationId: 'POKK4E_RES',
      guestId: 'guest-francis',
      type: 'debit',
      category: 'tax',
      amount: 10612.5,
      description: 'VAT (7.5%) for Room Charge: Room 309 (Night of Dec 04, 2026)',
      referenceId: 'POKK4E_RES_MISSING_ROOM_VAT_1',
      timestamp: '2026-12-07T09:35:01.000Z',
    },
  ];

  // Raw ledger reconciliation (used by reconcileAndRepairReservationFinancials -> booking row / guest ledgerBalance / AR)
  const rawSummary = computeFolioSummary(repairedLedger, {
    currentRoomNumber: '309',
    reservationStatus: 'checked_out',
  });
  const reconciledTotals = computeReconciledLedgerTotals(repairedLedger, {
    currentRoomNumber: '309',
    reservationStatus: 'checked_out',
  });
  assert.equal(rawSummary.balanceDue, 152112.5);
  assert.equal(reconciledTotals.expectedBalance, 152112.5);
  assert.equal(reconciledTotals.totalPayments, 326531.25);

  // Guest Folio / Booking Row / Guest Profile view
  const folioAndProfileDisplay = computeReservationTaxAwareDisplay(checkedOutPokk4e, tideHotel, repairedLedger, {
    folioType: 'all',
    taxVisibilityField: 'showOnFolio',
  });
  assert.equal(folioAndProfileDisplay.subtotal, 445250);
  assert.equal(folioAndProfileDisplay.exclusiveTaxTotal, 33393.75);
  assert.equal(folioAndProfileDisplay.netStayCharges, 478643.75);
  assert.equal(folioAndProfileDisplay.netPaid, 326531.25);
  assert.equal(folioAndProfileDisplay.balance, 152112.5);

  // Official Receipt view
  const processedForReceipt = processLedgerTaxes(repairedLedger, tideHotel.taxes || [], 'showOnReceipt');
  const receiptSummary = computeReceiptFinancialSummary({
    hotel: tideHotel,
    reservation: checkedOutPokk4e,
    type: 'comprehensive',
    folioType: 'all',
    activeLedger: repairedLedger,
    filteredEntries: repairedLedger,
    reconciledEntries: repairedLedger,
    processedEntries: processedForReceipt,
  });
  assert.equal(receiptSummary.subtotal, 445250);
  assert.equal(receiptSummary.exclusiveTaxTotal, 33393.75);
  assert.equal(receiptSummary.grandTotal, 478643.75);
  assert.equal(receiptSummary.netPaid, 326531.25);
  assert.equal(receiptSummary.balance, 152112.5);

  // All 4 screens match identically
  assert.equal(folioAndProfileDisplay.balance, receiptSummary.balance);
  assert.equal(folioAndProfileDisplay.exclusiveTaxTotal, receiptSummary.exclusiveTaxTotal);
  assert.equal(reconciledTotals.expectedBalance, receiptSummary.balance);
});

console.log(`\nSummary: ${passed} passed, ${failed} failed\n`);
if (failed > 0) {
  process.exit(1);
}
