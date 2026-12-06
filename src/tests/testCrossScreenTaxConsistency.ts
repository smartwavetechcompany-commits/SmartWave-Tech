import assert from 'node:assert/strict';
import {
  computeReceiptFinancialSummary,
  computeReservationTaxAwareDisplay,
  processLedgerTaxes,
  reconcileMissingRoomInclusiveTaxes,
} from '../utils/receiptStayReconciliation.ts';
import {
  computeEmailFinancialBreakdown,
  resolveNotificationEventFinancials,
} from '../modules/emailCustomization/shared/financialEmailBreakdown.ts';
import { validateGuestAccount } from '../services/financialService.ts';
import { canCheckout } from '../utils/policyUtils.ts';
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

const makeHotelWithTax = (tax: Partial<Tax>): Hotel =>
  ({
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
        ...tax,
      } as Tax,
    ],
  } as unknown as Hotel);

const buildJepokk4eReservation = (overrides?: Partial<Reservation>): Reservation =>
  ({
    id: 'JEPOKK4E_RES',
    hotelId: 'hotel-tide',
    guestId: 'guest-francis',
    guestName: 'Francis Royce',
    roomId: 'room-309',
    roomNumber: '309',
    checkIn: '2026-12-04',
    checkOut: '2026-12-06',
    nights: 2,
    status: 'checked_in',
    nightlyRate: 141500,
    originalNightlyRate: 141500,
    totalAmount: 283000,
    paidAmount: 0,
    autoNightDeduction: true,
    ...overrides,
  } as unknown as Reservation);

const night1OnlyLedger: LedgerEntry[] = [
  {
    id: 'le-night-1',
    hotelId: 'hotel-tide',
    reservationId: 'JEPOKK4E_RES',
    guestId: 'guest-francis',
    type: 'debit',
    category: 'room',
    chargeType: 'room_rate',
    amount: 141500,
    description: 'Room Charge - Room 309 (Night 1 of 2 - Dec 04, 2026)',
    referenceId: 'JEPOKK4E_RES_NIGHT_1',
    timestamp: '2026-12-04T10:17:00.000Z',
  },
];

function runReceiptSummary(hotel: Hotel, reservation: Reservation, ledger: LedgerEntry[]) {
  const activeLedger = ledger.filter((e) => !e.voided && e.status !== 'voided');
  const reconciled = reconcileMissingRoomInclusiveTaxes(activeLedger, hotel, reservation);
  const processed = processLedgerTaxes(reconciled, hotel.taxes || [], 'showOnReceipt');
  return computeReceiptFinancialSummary({
    hotel,
    reservation,
    type: 'comprehensive',
    folioType: 'all',
    activeLedger,
    filteredEntries: activeLedger,
    reconciledEntries: reconciled,
    processedEntries: processed,
  });
}

console.log('=== Cross-Screen Tax Consistency Test Suite ===');

runTest('1. #JEPOKK4E EXCLUSIVE (Night 1 posted 141,500 + Night 2 unposted 141,500, 0 ledger VAT): all screens show 304,225 (VAT 21,225)', () => {
  const hotel = makeHotelWithTax({ isInclusive: false });
  const res = buildJepokk4eReservation();

  const receipt = runReceiptSummary(hotel, res, night1OnlyLedger);
  const display = computeReservationTaxAwareDisplay(res, hotel, night1OnlyLedger);
  const email = computeEmailFinancialBreakdown({ hotel, reservation: res, ledgerEntries: night1OnlyLedger });
  const notif = resolveNotificationEventFinancials({
    eventType: 'reservation.checked_in',
    hotel,
    reservation: res,
    ledgerEntries: night1OnlyLedger,
  });

  assert.equal(receipt.subtotal, 283000);
  assert.equal(receipt.exclusiveTaxTotal, 21225);
  assert.equal(receipt.grandTotal, 304225);
  assert.equal(receipt.balance, 304225);

  assert.equal(display.subtotal, 283000);
  assert.equal(display.exclusiveTaxTotal, 21225);
  assert.equal(display.inclusiveTaxTotal, 0);
  assert.equal(display.netStayCharges, 304225);
  assert.equal(display.balance, 304225);
  assert.equal(display.displayMode, 'exclusive');

  assert.equal(email.originalAmount, 304225);
  assert.equal(email.netPayableAmount, 304225);
  assert.equal(email.remainingBalance, 304225);
  assert.equal(notif.totalAmount, 304225);
  assert.equal(notif.balanceDue, 304225);
});

runTest('2. #JEPOKK4E INCLUSIVE (VAT 7.5% isInclusive: true): all screens keep 283,000 total and 19,744.19 included VAT', () => {
  const hotel = makeHotelWithTax({ isInclusive: true });
  const res = buildJepokk4eReservation();

  const receipt = runReceiptSummary(hotel, res, night1OnlyLedger);
  const display = computeReservationTaxAwareDisplay(res, hotel, night1OnlyLedger);
  const email = computeEmailFinancialBreakdown({ hotel, reservation: res, ledgerEntries: night1OnlyLedger });

  const expectedInclVat = Number((283000 - 283000 / 1.075).toFixed(2));
  assert.equal(expectedInclVat, 19744.19);

  assert.equal(receipt.subtotal, 283000);
  assert.equal(receipt.exclusiveTaxTotal, 0);
  assert.equal(receipt.taxTotal, 19744.19);
  assert.equal(receipt.grandTotal, 283000);
  assert.equal(receipt.balance, 283000);

  assert.equal(display.subtotal, 283000);
  assert.equal(display.exclusiveTaxTotal, 0);
  assert.equal(display.inclusiveTaxTotal, 19744.19);
  assert.equal(display.netStayCharges, 283000);
  assert.equal(display.balance, 283000);
  assert.equal(display.displayMode, 'inclusive');

  assert.equal(email.originalAmount, 283000);
  assert.equal(email.netPayableAmount, 283000);
  assert.equal(email.remainingBalance, 283000);
});

runTest('3. Toggling Inclusive -> Exclusive after Night 1 split [Inclusive] ledger posting updates all screens to 304,225', () => {
  const hotel = makeHotelWithTax({ isInclusive: false });
  const res = buildJepokk4eReservation({
    taxDetails: [{ name: 'VAT', percentage: 7.5, amount: 19744.19, isInclusive: true }] as any,
  });
  const splitInclNight1Ledger: LedgerEntry[] = [
    {
      id: 'le-n1-net',
      hotelId: 'hotel-tide',
      reservationId: 'JEPOKK4E_RES',
      type: 'debit',
      category: 'room',
      chargeType: 'room_rate',
      amount: 131627.91,
      description: 'Room Charge - Room 309 (Night 1 of 2 - Dec 04, 2026)',
      referenceId: 'JEPOKK4E_RES_NIGHT_1',
      timestamp: '2026-12-04T10:17:00.000Z',
    },
    {
      id: 'le-n1-tax',
      hotelId: 'hotel-tide',
      reservationId: 'JEPOKK4E_RES',
      type: 'debit',
      category: 'tax',
      amount: 9872.09,
      description: 'VAT (7.5%) [Inclusive] for Room Charge - Room 309 (Night 1 of 2 - Dec 04, 2026)',
      timestamp: '2026-12-04T10:17:00.000Z',
    },
  ];

  const receipt = runReceiptSummary(hotel, res, splitInclNight1Ledger);
  const display = computeReservationTaxAwareDisplay(res, hotel, splitInclNight1Ledger);
  const email = computeEmailFinancialBreakdown({ hotel, reservation: res, ledgerEntries: splitInclNight1Ledger });

  assert.equal(receipt.subtotal, 283000);
  assert.equal(receipt.exclusiveTaxTotal, 21225);
  assert.equal(receipt.grandTotal, 304225);
  assert.equal(receipt.balance, 304225);

  assert.equal(display.netStayCharges, 304225);
  assert.equal(display.balance, 304225);

  assert.equal(email.originalAmount, 304225);
  assert.equal(email.netPayableAmount, 304225);
  assert.equal(email.remainingBalance, 304225);
});

runTest('4. Toggling Exclusive -> Inclusive strips stale exclusive tax debits AND ignores stale res.totalAmount when ledger empty', () => {
  const hotel = makeHotelWithTax({ isInclusive: true });
  const staleExclRes = buildJepokk4eReservation({
    totalAmount: 304225,
    ledgerBalance: 304225,
    taxDetails: [{ name: 'VAT', percentage: 7.5, amount: 21225, isInclusive: false }] as any,
  });

  // Case 4A: Ledger has Night 1 + stale Exclusive VAT debit
  const staleExclLedger: LedgerEntry[] = [
    ...night1OnlyLedger,
    {
      id: 'le-n1-excl-vat',
      hotelId: 'hotel-tide',
      reservationId: 'JEPOKK4E_RES',
      type: 'debit',
      category: 'tax',
      amount: 10612.5,
      description: 'VAT (7.5%) for Room Charge - Room 309 (Night 1 of 2 - Dec 04, 2026)',
      timestamp: '2026-12-04T10:17:00.000Z',
    },
  ];

  const receiptA = runReceiptSummary(hotel, staleExclRes, staleExclLedger);
  const displayA = computeReservationTaxAwareDisplay(staleExclRes, hotel, staleExclLedger);
  const emailA = computeEmailFinancialBreakdown({ hotel, reservation: staleExclRes, ledgerEntries: staleExclLedger });

  assert.equal(receiptA.grandTotal, 283000);
  assert.equal(receiptA.balance, 283000);
  assert.equal(displayA.netStayCharges, 283000);
  assert.equal(displayA.balance, 283000);
  assert.equal(emailA.originalAmount, 283000);
  assert.equal(emailA.remainingBalance, 283000);

  // Case 4B: Pre-check-in / empty ledger with stale res.totalAmount = 304,225
  const receiptB = runReceiptSummary(hotel, staleExclRes, []);
  const displayB = computeReservationTaxAwareDisplay(staleExclRes, hotel, []);
  const emailB = computeEmailFinancialBreakdown({ hotel, reservation: staleExclRes, ledgerEntries: [] });

  assert.equal(receiptB.grandTotal, 283000);
  assert.equal(receiptB.balance, 283000);
  assert.equal(displayB.netStayCharges, 283000);
  assert.equal(displayB.balance, 283000);
  assert.equal(emailB.originalAmount, 283000);
  assert.equal(emailB.remainingBalance, 283000);
});

runTest('5. Partial payment + rate adjustment stays consistent across all screens in Exclusive and Inclusive modes', () => {
  const res = buildJepokk4eReservation();
  const ledgerWithPayAndAdj: LedgerEntry[] = [
    ...night1OnlyLedger,
    {
      id: 'le-adj',
      hotelId: 'hotel-tide',
      reservationId: 'JEPOKK4E_RES',
      type: 'credit',
      category: 'rate_adjustment',
      amount: 19700,
      description: 'Room Transfer Price Adjustment',
      timestamp: '2026-12-04T12:00:00.000Z',
    },
    {
      id: 'le-pay',
      hotelId: 'hotel-tide',
      reservationId: 'JEPOKK4E_RES',
      type: 'credit',
      category: 'payment',
      amount: 100000,
      description: 'Guest Payment (Card)',
      timestamp: '2026-12-04T13:00:00.000Z',
    },
  ];

  // Exclusive
  const hotelExcl = makeHotelWithTax({ isInclusive: false });
  const rExcl = runReceiptSummary(hotelExcl, res, ledgerWithPayAndAdj);
  const dExcl = computeReservationTaxAwareDisplay(res, hotelExcl, ledgerWithPayAndAdj);
  const eExcl = computeEmailFinancialBreakdown({ hotel: hotelExcl, reservation: res, ledgerEntries: ledgerWithPayAndAdj });

  assert.equal(rExcl.grandTotal, 284525); // 283,000 + 21,225 - 19,700
  assert.equal(rExcl.balance, 184525);
  assert.equal(dExcl.grossChargesBeforeAdjustments, 304225);
  assert.equal(dExcl.netStayCharges, 284525);
  assert.equal(dExcl.balance, 184525);
  assert.equal(eExcl.originalAmount, 304225);
  assert.equal(eExcl.netPayableAmount, 284525);
  assert.equal(eExcl.remainingBalance, 184525);

  // Inclusive
  const hotelIncl = makeHotelWithTax({ isInclusive: true });
  const rIncl = runReceiptSummary(hotelIncl, res, ledgerWithPayAndAdj);
  const dIncl = computeReservationTaxAwareDisplay(res, hotelIncl, ledgerWithPayAndAdj);
  const eIncl = computeEmailFinancialBreakdown({ hotel: hotelIncl, reservation: res, ledgerEntries: ledgerWithPayAndAdj });

  assert.equal(rIncl.grandTotal, 263300); // 283,000 - 19,700
  assert.equal(rIncl.balance, 163300);
  assert.equal(dIncl.grossChargesBeforeAdjustments, 283000);
  assert.equal(dIncl.netStayCharges, 263300);
  assert.equal(dIncl.balance, 163300);
  assert.equal(eIncl.originalAmount, 283000);
  assert.equal(eIncl.netPayableAmount, 263300);
  assert.equal(eIncl.remainingBalance, 163300);
});

runTest('6. Checked-out reservations strictly preserve historical ledger/taxes even when active hotel setting changes', () => {
  const checkedOutRes = buildJepokk4eReservation({ status: 'checked_out' });
  const checkedOutLedger: LedgerEntry[] = [
    ...night1OnlyLedger,
    {
      id: 'le-night-2',
      hotelId: 'hotel-tide',
      reservationId: 'JEPOKK4E_RES',
      type: 'debit',
      category: 'room',
      chargeType: 'room_rate',
      amount: 141500,
      description: 'Room Charge - Room 309 (Night 2 of 2 - Dec 05, 2026)',
      referenceId: 'JEPOKK4E_RES_NIGHT_2',
      timestamp: '2026-12-05T10:17:00.000Z',
    },
  ];

  const hotelExcl = makeHotelWithTax({ isInclusive: false });
  const r = runReceiptSummary(hotelExcl, checkedOutRes, checkedOutLedger);
  const d = computeReservationTaxAwareDisplay(checkedOutRes, hotelExcl, checkedOutLedger);
  const e = computeEmailFinancialBreakdown({ hotel: hotelExcl, reservation: checkedOutRes, ledgerEntries: checkedOutLedger });

  assert.equal(r.grandTotal, 283000);
  assert.equal(r.balance, 283000);
  assert.equal(d.netStayCharges, 283000);
  assert.equal(d.balance, 283000);
  assert.equal(e.netPayableAmount, 283000);
  assert.equal(e.remainingBalance, 283000);
});

runTest('7. Audit Gate business logic (validateGuestAccount / canCheckout) remains completely untouched', () => {
  const hotel = makeHotelWithTax({ isInclusive: false });
  const now = new Date();
  const fmt = (d: Date) =>
    `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  const todayStr = fmt(now);
  const tomorrowDate = new Date(now);
  tomorrowDate.setDate(tomorrowDate.getDate() + 1);
  const tomorrowStr = fmt(tomorrowDate);
  const res = buildJepokk4eReservation({
    status: 'checked_in',
    checkIn: todayStr,
    checkOut: tomorrowStr,
    nights: 1,
    totalAmount: 141500,
    ledgerBalance: 141500,
  });
  const staff = {
    uid: 'admin-1',
    role: 'hotel_admin',
    hotelId: 'hotel-tide',
    permissions: ['check_out_guests'],
  } as unknown as UserProfile;

  const audit = validateGuestAccount('guest-francis', {
    reservations: [res],
    hotel,
    ledgerEntries: night1OnlyLedger,
    guestProfile: { id: 'guest-francis', name: 'Francis Royce', ledgerBalance: 141500 } as any,
    folioBalance: 141500,
  });
  assert.equal(audit.isValid, true);
  assert.equal(canCheckout(hotel, staff, res, night1OnlyLedger).allowed, true);
});

runTest('8. #JEPOKK4E 12:01 partial exclusive tax (Night 1 untaxed + F&B 10,750 + Deposit -15,781 + Night 2 + Night 2 VAT 10,612.50): reconciles consistently across all screens', () => {
  const partialTaxLedger: LedgerEntry[] = [
    ...night1OnlyLedger,
    {
      id: 'le-fb-beans',
      hotelId: 'hotel-tide',
      reservationId: 'JEPOKK4E_RES',
      guestId: 'guest-francis',
      type: 'debit',
      category: 'F & B',
      amount: 10750,
      description: 'Main Restaurant — F&B Charge (Bill #FB-20261205-1902): 1x Beans',
      timestamp: '2026-12-05T10:43:00.000Z',
    },
    {
      id: 'le-dep-pay',
      hotelId: 'hotel-tide',
      reservationId: 'JEPOKK4E_RES',
      guestId: 'guest-francis',
      type: 'credit',
      category: 'payment',
      paymentMethod: 'deposit',
      amount: 15781,
      description: 'Paid from Guest Account Deposit',
      timestamp: '2026-12-05T11:26:00.000Z',
    },
    {
      id: 'le-night-2',
      hotelId: 'hotel-tide',
      reservationId: 'JEPOKK4E_RES',
      guestId: 'guest-francis',
      type: 'debit',
      category: 'room',
      chargeType: 'stay_extension',
      amount: 141500,
      description: 'Nightly Room Charge [Extension]: 309 (Night of Dec 05, 2026) (Night 2 of 2)',
      referenceId: 'JEPOKK4E_RES_NIGHT_2',
      timestamp: '2026-12-05T11:45:00.000Z',
    },
    {
      id: 'le-night-2-vat',
      hotelId: 'hotel-tide',
      reservationId: 'JEPOKK4E_RES',
      guestId: 'guest-francis',
      type: 'debit',
      category: 'tax',
      amount: 10612.5,
      description: 'VAT (7.5%) for Nightly Room Charge [Extension]: 309 (Night of Dec 05, 2026) (Night 2 of 2)',
      timestamp: '2026-12-05T11:45:00.000Z',
    },
  ];

  // 8A: Applicability = 'all' -> matches 10:47 baseline (VAT 22,031.25, Total 315,781.25, Balance 300,000.25)
  const hotelAll = makeHotelWithTax({ isInclusive: false, category: 'all' });
  const res = buildJepokk4eReservation();

  const receiptAll = runReceiptSummary(hotelAll, res, partialTaxLedger);
  const displayAll = computeReservationTaxAwareDisplay(res, hotelAll, partialTaxLedger);
  const emailAll = computeEmailFinancialBreakdown({
    hotel: hotelAll,
    reservation: res,
    ledgerEntries: partialTaxLedger,
  });

  assert.equal(receiptAll.subtotal, 293750);
  assert.equal(receiptAll.exclusiveTaxTotal, 22031.25);
  assert.equal(receiptAll.grandTotal, 315781.25);
  assert.equal(receiptAll.balance, 300000.25);

  assert.equal(displayAll.exclusiveTaxTotal, 22031.25);
  assert.equal(displayAll.netStayCharges, 315781.25);
  assert.equal(displayAll.balance, 300000.25);
  assert.equal(Math.round(displayAll.balance), 300000);
  assert.equal(Math.round(displayAll.netStayCharges), 315781);

  assert.equal(emailAll.originalAmount, 315781.25);
  assert.equal(emailAll.netPayableAmount, 315781.25);
  assert.equal(emailAll.remainingBalance, 300000.25);

  // Settle Payment breakdown math check
  const settleTaxes = Number((displayAll.exclusiveTaxTotal + displayAll.inclusiveTaxTotal).toFixed(2));
  const settlePayments = displayAll.netPaid;
  const settleTotalCharges = Number((displayAll.balance + settlePayments).toFixed(2));
  const settlePrincipal = Number((settleTotalCharges - settleTaxes).toFixed(2));
  assert.equal(settlePrincipal, 293750);
  assert.equal(settleTaxes, 22031.25);
  assert.equal(settlePayments, 15781);
  assert.equal(Number((settlePrincipal + settleTaxes - settlePayments).toFixed(2)), displayAll.balance);

  // 8B: Applicability = 'room' -> VAT = 7.5% of 283,000 = 21,225, Total = 314,975, Balance = 299,194
  const hotelRoom = makeHotelWithTax({ isInclusive: false, category: 'room' });
  const receiptRoom = runReceiptSummary(hotelRoom, res, partialTaxLedger);
  const displayRoom = computeReservationTaxAwareDisplay(res, hotelRoom, partialTaxLedger);
  const emailRoom = computeEmailFinancialBreakdown({
    hotel: hotelRoom,
    reservation: res,
    ledgerEntries: partialTaxLedger,
  });

  assert.equal(receiptRoom.subtotal, 293750);
  assert.equal(receiptRoom.exclusiveTaxTotal, 21225);
  assert.equal(receiptRoom.grandTotal, 314975);
  assert.equal(receiptRoom.balance, 299194);
  assert.equal(displayRoom.exclusiveTaxTotal, 21225);
  assert.equal(displayRoom.netStayCharges, 314975);
  assert.equal(displayRoom.balance, 299194);
  assert.equal(emailRoom.netPayableAmount, 314975);
  assert.equal(emailRoom.remainingBalance, 299194);
});

runTest('9. Mixed [Inclusive] Night 1 + Exclusive Night 2 ledger debits under active Exclusive rule still computes full exclusive tax', () => {
  const hotelExcl = makeHotelWithTax({ isInclusive: false, category: 'room' });
  const res = buildJepokk4eReservation();
  const mixedLedger: LedgerEntry[] = [
    {
      id: 'mix-n1-net',
      hotelId: 'hotel-tide',
      reservationId: 'JEPOKK4E_RES',
      type: 'debit',
      category: 'room',
      chargeType: 'room_rate',
      amount: 131627.91,
      description: 'Room Charge Night 1',
      referenceId: 'JEPOKK4E_RES_NIGHT_1',
      timestamp: '2026-12-04T10:17:00.000Z',
    },
    {
      id: 'mix-n1-incl-tax',
      hotelId: 'hotel-tide',
      reservationId: 'JEPOKK4E_RES',
      type: 'debit',
      category: 'tax',
      amount: 9872.09,
      description: 'VAT (7.5%) [Inclusive] for Room Charge Night 1',
      timestamp: '2026-12-04T10:17:00.000Z',
    },
    {
      id: 'mix-n2',
      hotelId: 'hotel-tide',
      reservationId: 'JEPOKK4E_RES',
      type: 'debit',
      category: 'room',
      chargeType: 'room_rate',
      amount: 141500,
      description: 'Room Charge Night 2',
      referenceId: 'JEPOKK4E_RES_NIGHT_2',
      timestamp: '2026-12-05T10:17:00.000Z',
    },
    {
      id: 'mix-n2-excl-tax',
      hotelId: 'hotel-tide',
      reservationId: 'JEPOKK4E_RES',
      type: 'debit',
      category: 'tax',
      amount: 10612.5,
      description: 'VAT (7.5%) for Room Charge Night 2',
      timestamp: '2026-12-05T10:17:00.000Z',
    },
  ];

  const receipt = runReceiptSummary(hotelExcl, res, mixedLedger);
  const display = computeReservationTaxAwareDisplay(res, hotelExcl, mixedLedger);
  const email = computeEmailFinancialBreakdown({ hotel: hotelExcl, reservation: res, ledgerEntries: mixedLedger });

  assert.equal(receipt.subtotal, 283000);
  assert.equal(receipt.exclusiveTaxTotal, 21225);
  assert.equal(receipt.grandTotal, 304225);
  assert.equal(receipt.balance, 304225);
  assert.equal(display.netStayCharges, 304225);
  assert.equal(display.balance, 304225);
  assert.equal(email.netPayableAmount, 304225);
  assert.equal(email.remainingBalance, 304225);
});

console.log(`\nSummary: ${passed} passed, ${failed} failed\n`);
if (failed > 0) {
  process.exit(1);
}
