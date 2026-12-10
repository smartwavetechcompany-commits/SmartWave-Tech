import assert from 'node:assert/strict';
import {
  computeReceiptFinancialSummary,
  computeReservationTaxAwareDisplay,
  processLedgerTaxes,
  reconcileMissingRoomInclusiveTaxes,
} from '../utils/receiptStayReconciliation.ts';
import { calculateReservationAccount } from '../utils/financialUtils.ts';
import { calculateBilling } from '../utils/billingEngine.ts';
import {
  computeEmailFinancialBreakdown,
  resolveNotificationEventFinancials,
} from '../modules/emailCustomization/shared/financialEmailBreakdown.ts';
import { buildDefaultTemplateVariant } from '../modules/emailCustomization/shared/defaultTemplates.ts';
import { DEFAULT_HOTEL_EMAIL_SETTINGS } from '../modules/emailCustomization/shared/types.ts';
import { renderEmailTemplate } from '../modules/emailCustomization/shared/renderer.ts';
import {
  buildReservationTaxSnapshot,
  calculateStayTaxesFromRules,
  resolveEffectiveReservationTaxes,
} from '../utils/taxSnapshot.ts';
import { analyzeLegacyTaxSnapshots } from '../scripts/repairLegacyTaxSnapshots.ts';
import type { Hotel, LedgerEntry, Reservation, Tax } from '../types.ts';

let passed = 0;
let failed = 0;

function runTest(name: string, fn: () => void) {
  try {
    fn();
    console.log(`PASS: ${name}`);
    passed++;
  } catch (err: any) {
    console.error(`FAIL: ${name}`);
    console.error(err?.message || err);
    failed++;
  }
}

function approxEqual(actual: number, expected: number, label: string, tol = 1.0) {
  const diff = Math.abs(Number(actual) - Number(expected));
  assert.ok(
    diff <= tol,
    `${label}: expected ${expected} (+/-${tol}), got ${actual}`
  );
}

const vatExcl: Tax = {
  id: 'vat-1',
  name: 'VAT',
  percentage: 7.5,
  category: 'all',
  type: 'VAT',
  isInclusive: false,
  showOnReceipt: true,
  showOnFolio: true,
  discountReducesTaxableBase: true,
  status: 'active',
} as Tax;

const vatIncl: Tax = {
  ...vatExcl,
  isInclusive: true,
};

const makeHotel = (taxes: Tax[]): Hotel =>
  ({
    id: 'hotel-tide',
    name: "Tide' Hotels and Resorts",
    defaultCurrency: 'NGN',
    defaultCheckInTime: '14:00',
    defaultCheckOutTime: '12:00',
    taxes,
    settings: {
      billing: {
        autoNightlyRoomChargeTime: '00:00',
        gracePeriodHours: 0,
      },
      checkout: {
        allowBalanceOutstanding: true,
        requireZeroBalanceCheckout: false,
      },
    },
  } as unknown as Hotel);

const nowDec9 = new Date('2026-12-09T18:00:00.000Z');
const nowDec10Post = new Date('2026-12-10T18:00:00.000Z');

function evalAllEngines(hotel: Hotel, res: Reservation, ledger: LedgerEntry[], now: Date) {
  const active = ledger.filter((e) => !(e as any).voided && (e as any).status !== 'voided');
  const bookingDisplay = computeReservationTaxAwareDisplay(res, hotel, active, { currentTime: now });
  const reconciled = reconcileMissingRoomInclusiveTaxes(active, hotel, res);
  const processed = processLedgerTaxes(reconciled, hotel.taxes || [], 'showOnReceipt', res);
  const receipt = computeReceiptFinancialSummary({
    hotel,
    reservation: res,
    type: 'comprehensive',
    folioType: 'all',
    activeLedger: active,
    filteredEntries: active,
    reconciledEntries: reconciled,
    processedEntries: processed,
    currentTime: now,
  });
  const resAccount = calculateReservationAccount(res, hotel, active, { currentTime: now });
  const email = computeEmailFinancialBreakdown({
    hotel,
    reservation: res,
    ledgerEntries: active,
    currentTime: now,
  });
  const billing = calculateBilling(res, hotel, active, { currentTime: now });
  return { bookingDisplay, receipt, resAccount, email, billing };
}

console.log('=== Go-Forward Tax, Quick Check-In & Email Regression Guard (TF1-TF8) ===');

// TF1: Room 206 #WUHNXCJA evidence (created EXCL 7.5%, live switched to INCL 7.5%)
const tf1Res: Reservation = {
  id: 'WUHNXCJA',
  hotelId: 'hotel-tide',
  guestId: 'guest-goodness',
  guestName: 'Goodness Nkechi',
  guestEmail: 'okoronkwofrancis01@gmail.com',
  roomId: 'room-206',
  roomNumber: '206',
  checkIn: '2026-12-09',
  checkOut: '2026-12-10',
  nights: 1,
  status: 'checked_in',
  nightlyRate: 199100,
  originalNightlyRate: 199100,
  totalAmount: 214032.5,
  taxAmount: 14932.5,
  taxDetails: [{ id: 'vat-1', name: 'VAT', percentage: 7.5, amount: 14932.5, isInclusive: false, category: 'all' }],
  paidAmount: 19033,
  autoNightDeduction: true,
  createdAt: '2026-12-09T10:14:00.000Z',
} as unknown as Reservation;

const tf1Ledger: LedgerEntry[] = [
  {
    id: 'l1',
    hotelId: 'hotel-tide',
    reservationId: 'WUHNXCJA',
    type: 'debit',
    category: 'room',
    chargeType: 'room_rate',
    amount: 199100,
    description: 'Room Charge: Room 206',
    referenceId: 'WUHNXCJA_NIGHT_1',
    timestamp: '2026-12-09T10:15:00Z',
  },
  {
    id: 'l2',
    hotelId: 'hotel-tide',
    reservationId: 'WUHNXCJA',
    type: 'debit',
    category: 'tax',
    chargeType: 'vat',
    amount: 14932.5,
    description: 'VAT (7.5%) on Room Charge',
    referenceId: 'WUHNXCJA_NIGHT_1_TAX',
    timestamp: '2026-12-09T10:15:01Z',
  },
  {
    id: 'l3',
    hotelId: 'hotel-tide',
    reservationId: 'WUHNXCJA',
    type: 'credit',
    category: 'payment',
    amount: 14033,
    paymentMethod: 'transfer',
    description: 'Payment via TRANSFER',
    timestamp: '2026-12-09T10:16:00Z',
  },
  {
    id: 'l4',
    hotelId: 'hotel-tide',
    reservationId: 'WUHNXCJA',
    type: 'debit',
    category: 'F & B',
    amount: 10750,
    directPaidAmount: 5000,
    subtotal: 10000,
    taxAmount: 750,
    taxBreakdown: [{ taxId: 'vat-1', taxName: 'VAT', percentage: 7.5, amount: 750, isInclusive: false }],
    description: 'Main Restaurant — F&B Charge (Bill #FB-20261209-5336): 1x Beans',
    referenceId: 'ko1',
    timestamp: '2026-12-09T10:18:00Z',
  },
  {
    id: 'l5',
    hotelId: 'hotel-tide',
    reservationId: 'WUHNXCJA',
    type: 'credit',
    category: 'payment',
    amount: 5000,
    paymentMethod: 'transfer',
    description: 'F & B Direct Payment [F&B Outlet]',
    timestamp: '2026-12-09T10:18:01Z',
  },
] as any;

runTest('TF1: #WUHNXCJA (created EXCL 7.5%, live switched to INCL 7.5%) keeps 224,782.50 total & 205,749.50 balance across ALL engines', () => {
  const { bookingDisplay, receipt, resAccount, email, billing } = evalAllEngines(
    makeHotel([vatIncl]),
    tf1Res,
    tf1Ledger,
    nowDec9
  );
  approxEqual(bookingDisplay.netStayCharges, 224782.5, 'BookingDisplay grandTotal');
  approxEqual(bookingDisplay.balance, 205749.5, 'BookingDisplay balance');
  approxEqual(bookingDisplay.exclusiveTaxTotal, 15682.5, 'BookingDisplay exclTax');
  approxEqual(receipt.grandTotal, 224782.5, 'ReceiptSummary grandTotal');
  approxEqual(receipt.balance, 205749.5, 'ReceiptSummary balance');
  approxEqual(email.netPayableAmount, 224782.5, 'EmailBreakdown grandTotal');
  approxEqual(email.remainingBalance, 205749.5, 'EmailBreakdown balance');
  approxEqual(resAccount.totalCharges, 224782.5, 'ResAccount charges');
  approxEqual(resAccount.outstandingBalance, 205749.5, 'ResAccount balance');
  approxEqual(billing.totalCharges, 224782.5, 'BillingEngine charges');
  approxEqual(billing.outstandingBalance, 205749.5, 'BillingEngine balance');
});

// TF2: Reverse direction (created INCL 7.5%, live switched to EXCL 7.5%)
const tf2Res: Reservation = {
  id: 'TF2_INCL_STAY',
  hotelId: 'hotel-tide',
  guestId: 'guest-tf2',
  roomNumber: '201',
  checkIn: '2026-12-09',
  checkOut: '2026-12-10',
  nights: 1,
  status: 'checked_in',
  nightlyRate: 199100,
  originalNightlyRate: 199100,
  totalAmount: 199100,
  taxAmount: 13890.7,
  taxDetails: [{ id: 'vat-1', name: 'VAT', percentage: 7.5, amount: 13890.7, isInclusive: true, category: 'all' }],
  paidAmount: 0,
  autoNightDeduction: true,
  createdAt: '2026-12-09T09:00:00.000Z',
} as unknown as Reservation;

const tf2Ledger: LedgerEntry[] = [
  {
    id: 't2l1',
    hotelId: 'hotel-tide',
    reservationId: 'TF2_INCL_STAY',
    type: 'debit',
    category: 'room',
    chargeType: 'room_rate',
    amount: 199100,
    referenceId: 'TF2_INCL_STAY_NIGHT_1',
    timestamp: '2026-12-09T10:00:00Z',
  },
] as any;

runTest('TF2: Created INCL 7.5% (199,100), live switched to EXCL 7.5% stays 199,100 (13,890.70 incl tax) across ALL engines', () => {
  const { bookingDisplay, receipt, resAccount, email, billing } = evalAllEngines(
    makeHotel([vatExcl]),
    tf2Res,
    tf2Ledger,
    nowDec9
  );
  approxEqual(bookingDisplay.netStayCharges, 199100, 'BookingDisplay grandTotal');
  approxEqual(bookingDisplay.inclusiveTaxTotal, 13890.7, 'BookingDisplay inclTax');
  approxEqual(bookingDisplay.exclusiveTaxTotal, 0, 'BookingDisplay exclTax');
  approxEqual(receipt.grandTotal, 199100, 'ReceiptSummary grandTotal');
  approxEqual(email.netPayableAmount, 199100, 'EmailBreakdown grandTotal');
  approxEqual(resAccount.totalCharges, 199100, 'ResAccount charges');
  approxEqual(billing.totalCharges, 199100, 'BillingEngine charges');
});

// TF3: Tax turned off / 0% after reservation creation (created EXCL 7.5%, live inactive)
runTest('TF3: Created EXCL 7.5% (199,100), live VAT inactive/0% preserves 214,032.50 (14,932.50 excl VAT) across ALL engines', () => {
  const { bookingDisplay, receipt, resAccount, email, billing } = evalAllEngines(
    makeHotel([{ ...vatExcl, status: 'inactive' }]),
    tf1Res,
    tf1Ledger.slice(0, 2),
    nowDec9
  );
  approxEqual(bookingDisplay.netStayCharges, 214032.5, 'BookingDisplay grandTotal');
  approxEqual(bookingDisplay.exclusiveTaxTotal, 14932.5, 'BookingDisplay exclTax');
  approxEqual(receipt.grandTotal, 214032.5, 'ReceiptSummary grandTotal');
  approxEqual(email.netPayableAmount, 214032.5, 'EmailBreakdown grandTotal');
  approxEqual(resAccount.totalCharges, 214032.5, 'ResAccount charges');
  approxEqual(billing.totalCharges, 214032.5, 'BillingEngine charges');
});

// TF4: New booking after tax switch to INCL 7.5%
const tf4Res: Reservation = {
  id: 'TF4_NEW_INCL',
  hotelId: 'hotel-tide',
  guestId: 'guest-tf4',
  roomNumber: '202',
  checkIn: '2026-12-09',
  checkOut: '2026-12-10',
  nights: 1,
  status: 'checked_in',
  nightlyRate: 150000,
  totalAmount: 150000,
  taxAmount: 10465.12,
  taxDetails: [{ id: 'vat-1', name: 'VAT', percentage: 7.5, amount: 10465.12, isInclusive: true, category: 'all' }],
  paidAmount: 0,
  autoNightDeduction: true,
} as unknown as Reservation;

const tf4Ledger: LedgerEntry[] = [
  {
    id: 't4l1',
    hotelId: 'hotel-tide',
    reservationId: 'TF4_NEW_INCL',
    type: 'debit',
    category: 'room',
    chargeType: 'room_rate',
    amount: 150000,
    referenceId: 'TF4_NEW_INCL_NIGHT_1',
    timestamp: '2026-12-09T10:00:00Z',
  },
] as any;

runTest('TF4: New booking created under live INCL 7.5% stays 150,000 (10,465.12 incl tax) across ALL engines', () => {
  const { bookingDisplay, receipt, resAccount, email, billing } = evalAllEngines(
    makeHotel([vatIncl]),
    tf4Res,
    tf4Ledger,
    nowDec9
  );
  approxEqual(bookingDisplay.netStayCharges, 150000, 'BookingDisplay grandTotal');
  approxEqual(bookingDisplay.inclusiveTaxTotal, 10465.12, 'BookingDisplay inclTax');
  approxEqual(receipt.grandTotal, 150000, 'ReceiptSummary grandTotal');
  approxEqual(email.netPayableAmount, 150000, 'EmailBreakdown grandTotal');
  approxEqual(resAccount.totalCharges, 150000, 'ResAccount charges');
  approxEqual(billing.totalCharges, 150000, 'BillingEngine charges');
});

// TF5: F&B tax on stay with different room tax (Stay created INCL 7.5%, F&B placed EXCL 7.5%)
const tf5Ledger: LedgerEntry[] = [
  {
    id: 't5l1',
    hotelId: 'hotel-tide',
    reservationId: 'TF2_INCL_STAY',
    type: 'debit',
    category: 'room',
    chargeType: 'room_rate',
    amount: 199100,
    referenceId: 'TF2_INCL_STAY_NIGHT_1',
    timestamp: '2026-12-09T10:00:00Z',
  },
  {
    id: 't5l2',
    hotelId: 'hotel-tide',
    reservationId: 'TF2_INCL_STAY',
    type: 'debit',
    category: 'F & B',
    amount: 10750,
    subtotal: 10000,
    taxAmount: 750,
    taxBreakdown: [{ taxId: 'vat-1', taxName: 'VAT', percentage: 7.5, amount: 750, isInclusive: false }],
    referenceId: 'ko5',
    timestamp: '2026-12-09T11:00:00Z',
  },
] as any;

runTest('TF5: Stay INCL (199,100) + F&B EXCL (10,000 + 750) totals 209,850 across ALL engines', () => {
  const { bookingDisplay, receipt, resAccount, email, billing } = evalAllEngines(
    makeHotel([vatExcl]),
    tf2Res,
    tf5Ledger,
    nowDec9
  );
  approxEqual(bookingDisplay.netStayCharges, 209850, 'BookingDisplay grandTotal');
  approxEqual(receipt.grandTotal, 209850, 'ReceiptSummary grandTotal');
  approxEqual(email.netPayableAmount, 209850, 'EmailBreakdown grandTotal');
  approxEqual(resAccount.totalCharges, 209850, 'ResAccount charges');
  approxEqual(billing.totalCharges, 209850, 'BillingEngine charges');
});

// TF6: Extension / overstay after tax switch uses reservation tax snapshot (EXCL 7.5%, 2 nights = 215,000)
const tf6Res: Reservation = {
  id: 'TF6_OVERSTAY',
  hotelId: 'hotel-tide',
  guestId: 'guest-tf6',
  roomNumber: '203',
  checkIn: '2026-12-09',
  checkOut: '2026-12-10',
  nights: 1,
  status: 'checked_in',
  nightlyRate: 100000,
  totalAmount: 107500,
  taxAmount: 7500,
  taxDetails: [{ id: 'vat-1', name: 'VAT', percentage: 7.5, amount: 7500, isInclusive: false, category: 'all' }],
  paidAmount: 0,
  autoNightDeduction: true,
} as unknown as Reservation;

const tf6Ledger: LedgerEntry[] = [
  {
    id: 't6l1',
    hotelId: 'hotel-tide',
    reservationId: 'TF6_OVERSTAY',
    type: 'debit',
    category: 'room',
    chargeType: 'room_rate',
    amount: 100000,
    referenceId: 'TF6_OVERSTAY_NIGHT_1',
    timestamp: '2026-12-09T14:00:00Z',
  },
  {
    id: 't6l2',
    hotelId: 'hotel-tide',
    reservationId: 'TF6_OVERSTAY',
    type: 'debit',
    category: 'tax',
    chargeType: 'vat',
    amount: 7500,
    referenceId: 'TF6_OVERSTAY_NIGHT_1_TAX',
    timestamp: '2026-12-09T14:00:01Z',
  },
] as any;

runTest('TF6: Stay created EXCL 7.5% (100k/n), overstay after switch to INCL computes Night 2 EXCL too (215,000)', () => {
  const { bookingDisplay, receipt, resAccount, email, billing } = evalAllEngines(
    makeHotel([vatIncl]),
    tf6Res,
    tf6Ledger,
    nowDec10Post
  );
  approxEqual(bookingDisplay.netStayCharges, 215000, 'BookingDisplay grandTotal');
  approxEqual(receipt.grandTotal, 215000, 'ReceiptSummary grandTotal');
  approxEqual(email.netPayableAmount, 215000, 'EmailBreakdown grandTotal');
  approxEqual(resAccount.totalCharges, 215000, 'ResAccount charges');
  approxEqual(billing.totalCharges, 215000, 'BillingEngine charges');
});

// TF7: Checked-out history remains intact after live tax switch
const tf7Res: Reservation = { ...tf1Res, id: 'TF7_CO', status: 'checked_out' } as unknown as Reservation;
const tf7Ledger: LedgerEntry[] = tf1Ledger.map((l) => ({ ...l, reservationId: 'TF7_CO' }));

runTest('TF7: Checked-out stay created EXCL 7.5% stays 224,782.50 / 205,749.50 after live switch to INCL', () => {
  const { bookingDisplay, receipt, resAccount, email, billing } = evalAllEngines(
    makeHotel([vatIncl]),
    tf7Res,
    tf7Ledger,
    nowDec9
  );
  approxEqual(bookingDisplay.netStayCharges, 224782.5, 'BookingDisplay grandTotal');
  approxEqual(bookingDisplay.exclusiveTaxTotal, 15682.5, 'BookingDisplay exclTax');
  approxEqual(bookingDisplay.inclusiveTaxTotal, 0, 'BookingDisplay inclTax');
  approxEqual(receipt.grandTotal, 224782.5, 'ReceiptSummary grandTotal');
  approxEqual(email.netPayableAmount, 224782.5, 'EmailBreakdown grandTotal');
  approxEqual(resAccount.totalCharges, 224782.5, 'ResAccount charges');
  approxEqual(billing.totalCharges, 224782.5, 'BillingEngine charges');
});

// TF8: Email confirmation & check-in templates expose tax breakdown variables clearly
runTest('TF8-Email: booking_confirmation & checked_in render itemized tax / VAT when context provides breakdown', () => {
  const tf1Email = computeEmailFinancialBreakdown({
    hotel: makeHotel([vatIncl]),
    reservation: tf1Res,
    ledgerEntries: tf1Ledger,
    currentTime: nowDec9,
  });
  approxEqual(tf1Email.subtotalBeforeTax ?? 0, 209100, 'TF1 Email subtotalBeforeTax');
  approxEqual(tf1Email.taxAmount ?? 0, 15682.5, 'TF1 Email taxAmount');
  assert.ok(tf1Email.taxLabel && tf1Email.taxLabel.includes('VAT'), `Expected TF1 taxLabel to include VAT, got ${tf1Email.taxLabel}`);

  const tf2Email = computeEmailFinancialBreakdown({
    hotel: makeHotel([vatExcl]),
    reservation: tf2Res,
    ledgerEntries: tf2Ledger,
    currentTime: nowDec9,
  });
  approxEqual(tf2Email.subtotalBeforeTax ?? 0, 185209.3, 'TF2 Email subtotalBeforeTax');
  approxEqual(tf2Email.taxAmount ?? 0, 13890.7, 'TF2 Email taxAmount');
  assert.ok(tf2Email.taxLabel && tf2Email.taxLabel.includes('Incl.'), `Expected TF2 taxLabel to include Incl., got ${tf2Email.taxLabel}`);

  const stayEventFin = resolveNotificationEventFinancials({
    eventType: 'guest.checked_in',
    hotel: makeHotel([vatIncl]),
    reservation: tf1Res,
    ledgerEntries: tf1Ledger,
  });
  approxEqual(stayEventFin.taxAmount ?? 0, 15682.5, 'Stay event taxAmount');
  assert.ok(stayEventFin.taxLabel && stayEventFin.taxLabel.includes('VAT'), 'Stay event taxLabel');

  const fnbEventFin = resolveNotificationEventFinancials({
    eventType: 'fnb.order_posted',
    hotel: makeHotel([vatIncl]),
    reservation: tf1Res,
    ledgerEntries: tf1Ledger,
    meta: { amount: 10750 },
  });
  assert.equal(fnbEventFin.taxAmount, undefined, 'F&B event must not leak stay-level taxAmount');

  for (const eventKey of ['booking_confirmation', 'checked_in'] as const) {
    const variant = buildDefaultTemplateVariant(eventKey, 'en');
    const rendered = renderEmailTemplate({
      variant,
      context: {
        hotelId: 'hotel-tide',
        hotelName: "Tide' Hotels and Resorts",
        currencyCode: 'NGN',
        appUrl: '',
        guestName: 'Goodness Nkechi',
        bookingReference: 'WUHNXCJA',
        roomName: 'Room 206',
        nights: 1,
        subtotalAmount: 209100,
        taxAmount: 15682.5,
        taxLabel: 'VAT (7.5%) [Excl.]',
        totalAmount: 224782.5,
        amountPaid: 19033,
        balanceDue: 205749.5,
      } as any,
      settings: DEFAULT_HOTEL_EMAIL_SETTINGS,
      language: 'en',
    });
    assert.ok(
      rendered.text.includes('15,682') || rendered.text.includes('15,683'),
      `Expected VAT/tax line in rendered ${eventKey} text, got:\n${rendered.text}`
    );
    assert.ok(
      rendered.text.includes('209,100'),
      `Expected subtotal line in rendered ${eventKey} text, got:\n${rendered.text}`
    );
  }
});

// TF8b: Shared Quick Check-In & Booking tax helper + Legacy unknown fallback resolution
runTest('TF8-QuickCheckIn-Helper: calculateStayTaxesFromRules & resolveEffectiveReservationTaxes handle EXCL, INCL, and legacy-unknown', () => {
  const exclCalc = calculateStayTaxesFromRules(153350, [vatExcl]);
  approxEqual(exclCalc.baseAmount, 153350, 'Excl base');
  approxEqual(exclCalc.exclusiveTaxTotal, 11501.25, 'Excl VAT');
  approxEqual(exclCalc.totalAmount, 164851.25, 'Excl grandTotal');

  const inclCalc = calculateStayTaxesFromRules(153350, [vatIncl]);
  approxEqual(inclCalc.baseAmount, 153350, 'Incl base');
  approxEqual(inclCalc.inclusiveTaxTotal, 10698.84, 'Incl VAT');
  approxEqual(inclCalc.totalAmount, 153350, 'Incl grandTotal');

  const snap = buildReservationTaxSnapshot([vatExcl]);
  assert.equal(snap.taxes.length, 1);
  assert.equal(snap.taxes[0].isInclusive, false);

  const legacyBareRes = { id: 'LEGACY_BARE', status: 'checked_in' } as Reservation;
  const legacyRes = resolveEffectiveReservationTaxes(legacyBareRes, makeHotel([vatIncl]), []);
  assert.equal(legacyRes.source, 'legacy_unknown');
  assert.equal(legacyRes.taxModeLabel, 'legacy - tax mode unknown');
});

// TF8c: Dry-run legacy tax snapshot audit script classification & conflict report
runTest('TF8-AuditScript: analyzeLegacyTaxSnapshots classifies taxDetails, ledger-inferred, snapshotted, and legacy_unknown without guessing', () => {
  const snapRes = {
    ...tf4Res,
    id: 'SNAP_RES',
    taxSnapshot: buildReservationTaxSnapshot([vatIncl]),
  } as Reservation;
  const ledgerOnlyRes = {
    id: 'LEDGER_ONLY_RES',
    hotelId: 'hotel-tide',
    guestId: 'g-l',
    roomNumber: '205',
    checkIn: '2026-12-09',
    checkOut: '2026-12-10',
    status: 'checked_in',
  } as unknown as Reservation;
  const ledgerOnlyEntries: LedgerEntry[] = [
    {
      id: 'lo-t1',
      hotelId: 'hotel-tide',
      reservationId: 'LEDGER_ONLY_RES',
      type: 'debit',
      category: 'tax',
      amount: 7500,
      description: 'VAT (7.5%) on Room Charge',
      timestamp: '2026-12-09T10:00:00Z',
    } as any,
  ];
  const bareLegacy = {
    id: 'BARE_UNKNOWN',
    hotelId: 'hotel-tide',
    guestId: 'g-b',
    roomNumber: '207',
    checkIn: '2026-12-01',
    checkOut: '2026-12-02',
    status: 'checked_out',
  } as unknown as Reservation;

  const audit = analyzeLegacyTaxSnapshots({
    hotels: [makeHotel([vatIncl])],
    reservations: [tf1Res, snapRes, ledgerOnlyRes, bareLegacy],
    ledgerEntries: [...tf1Ledger, ...ledgerOnlyEntries],
    activityLogs: [
      {
        hotelId: 'hotel-tide',
        action: 'UPDATE_TAX_SETTINGS',
        timestamp: '2026-12-09T12:00:00Z',
        staffName: 'Admin',
        details: 'Switched VAT to Inclusive',
      },
    ],
  });

  assert.equal(audit.mode, 'dry_run');
  assert.equal(audit.summary.alreadySnapshotted, 1);
  assert.equal(audit.summary.eligibleBackfillFromTaxDetails, 1);
  assert.equal(audit.summary.eligibleBackfillFromLedger, 1);
  assert.equal(audit.summary.legacyUnknownManualReview, 1);
  assert.equal(audit.summary.taxSettingActivityLogsFound, 1);
  assert.equal(audit.proposedPatches.length, 2);
  assert.ok(!audit.proposedPatches.some((p) => p.reservationId === 'BARE_UNKNOWN'));
});

console.log(`\nTF1-TF8 Summary: ${passed} passed, ${failed} failed`);
if (failed > 0) {
  process.exit(1);
}
