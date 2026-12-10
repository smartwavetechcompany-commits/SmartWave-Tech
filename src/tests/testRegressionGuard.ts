import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { computeFolioSummary } from '../modules/shared/folioSummary.ts';
import {
  computeReservationTaxAwareDisplay,
  computeMonthlySalesReportRows,
} from '../utils/receiptStayReconciliation.ts';
import {
  calculateReservationAccount,
  calculateGuestAccount,
} from '../utils/financialUtils.ts';
import { BillingEngine, calculateBilling } from '../utils/billingEngine.ts';
import {
  calculateGuestFinancialPosition,
  validateGuestAccount,
} from '../services/financialService.ts';
import {
  computeEmailFinancialBreakdown,
  resolveNotificationEventFinancials,
} from '../modules/emailCustomization/shared/financialEmailBreakdown.ts';
import { buildTemplateVariablesMap } from '../modules/emailCustomization/shared/validation.ts';
import {
  hasPermission,
  isPMSModuleAssigned,
  isDepartmentModuleAllowed,
  hasFinancialVisibility,
  canViewTotalRevenueCollected,
} from '../utils/permissions.ts';
import {
  callerCan,
  callerHasStaffManagement,
} from '../utils/serverSecurity.ts';
import {
  parseSessionTimeoutMinutes,
  evaluateIdleTimeout,
  shouldRevokeExistingSessionOnLogin,
} from '../utils/sessionIdleUtils.ts';
import type { Hotel, LedgerEntry, Reservation, Tax, UserProfile } from '../types.ts';

interface GuardResult {
  name: string;
  passed: boolean;
  error?: string;
}

const results: GuardResult[] = [];

function check(name: string, fn: () => void) {
  try {
    fn();
    results.push({ name, passed: true });
    console.log(`PASS: ${name}`);
  } catch (err: any) {
    const msg = err?.message || String(err);
    results.push({ name, passed: false, error: msg });
    console.error(`FAIL: ${name}\n  -> ${msg}`);
  }
}

const vatExcl: Tax[] = [
  {
    id: 't1',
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
];

const vatIncl: Tax[] = [
  {
    id: 't2',
    name: 'VAT',
    percentage: 7.5,
    category: 'all',
    type: 'VAT',
    isInclusive: true,
    showOnReceipt: true,
    showOnFolio: true,
    discountsReduceTaxableBase: true,
    status: 'active',
  } as Tax,
];

const vatMixed: Tax[] = [
  {
    id: 't3',
    name: 'VAT',
    percentage: 7.5,
    category: 'all',
    type: 'VAT',
    isInclusive: true,
    showOnReceipt: true,
    showOnFolio: true,
    discountsReduceTaxableBase: true,
    status: 'active',
  } as Tax,
  {
    id: 't4',
    name: 'LCT',
    percentage: 5,
    category: 'all',
    type: 'other',
    isInclusive: false,
    showOnReceipt: true,
    showOnFolio: true,
    discountsReduceTaxableBase: true,
    status: 'active',
  } as Tax,
];

const rooms = [
  { id: 'r209', roomNumber: '209', type: 'Tranquil', roomTypeId: 'rt1', price: 141500 },
  { id: 'r204', roomNumber: '204', type: 'Luxury', roomTypeId: 'rt2', price: 153350 },
];
const roomTypes = [
  { id: 'rt1', name: 'Tranquil', basePrice: 141500 },
  { id: 'rt2', name: 'Luxury', basePrice: 153350 },
];
const makeHotel = (taxes: Tax[]): Hotel =>
  ({
    id: 'h1',
    name: "Tide' Hotels and Resorts",
    defaultCurrency: 'NGN',
    defaultCheckInTime: '14:00',
    defaultCheckOutTime: '12:00',
    taxes,
    rooms,
    roomTypes,
  }) as unknown as Hotel;

const clock = new Date('2026-12-08T10:00:00Z');

console.log('=== Regression Guard Suite (Section 9) ===');

// ---------------------------------------------------------------------------
// Section A: Financial Fixtures F1-F12
// ---------------------------------------------------------------------------

check('F1: Standard 1n exclusive VAT consistent across folio, receipt, account, billing, email & guest position (with clock)', () => {
  const hotel = makeHotel(vatExcl);
  const res = {
    id: 'f1',
    hotelId: 'h1',
    guestId: 'g1',
    guestName: 'G1',
    roomId: 'r209',
    roomNumber: '209',
    checkIn: '2026-12-07',
    checkOut: '2026-12-08',
    nights: 1,
    status: 'checked_in',
    nightlyRate: 141500,
    totalAmount: 152112.5,
    paidAmount: 0,
  } as unknown as Reservation;
  const ledger = [
    { id: 'l1', hotelId: 'h1', postedBy: 'sys', reservationId: 'f1', guestId: 'g1', type: 'debit', category: 'room', chargeType: 'room_rate', amount: 141500, description: 'Room Charge - Room 209', timestamp: '2026-12-07T14:00:00Z' },
    { id: 'l2', hotelId: 'h1', postedBy: 'sys', reservationId: 'f1', guestId: 'g1', type: 'debit', category: 'tax', amount: 10612.5, description: 'VAT (7.5%)', timestamp: '2026-12-07T14:00:01Z' },
  ] as LedgerEntry[];
  const guest = { id: 'g1', name: 'G1' } as any;

  assert.equal(computeFolioSummary(ledger, { currentRoomNumber: '209', reservationStatus: 'checked_in' }).balanceDue, 152112.5);
  assert.equal(computeReservationTaxAwareDisplay(res, hotel, ledger, { currentTime: clock }).balance, 152112.5);
  assert.equal(calculateReservationAccount(res, hotel, ledger, { currentTime: clock }).netAmountDue, 152112.5);
  assert.equal(calculateBilling(res, hotel, ledger, { currentTime: clock }).outstandingBalance, 152112.5);
  assert.equal(computeEmailFinancialBreakdown({ hotel, reservation: res, ledgerEntries: ledger, currentTime: clock }).remainingBalance, 152112.5);
  assert.equal(calculateGuestFinancialPosition(guest, [res], hotel, ledger, { currentTime: clock }).outstandingBalance, 152112.5);
  assert.equal(calculateGuestAccount(guest, [res], hotel, ledger, { currentTime: clock }).outstandingBalance, 152112.5);
});

check('F2: Standard 1n inclusive VAT consistent (141,500 gross; 9,872.09 inclusive VAT)', () => {
  const hotel = makeHotel(vatIncl);
  const res = {
    id: 'f2', hotelId: 'h1', guestId: 'g1', guestName: 'G2', roomId: 'r209', roomNumber: '209',
    checkIn: '2026-12-07', checkOut: '2026-12-08', nights: 1, status: 'checked_in',
    nightlyRate: 141500, totalAmount: 141500, paidAmount: 0,
  } as unknown as Reservation;
  const ledger: LedgerEntry[] = [
    { id: 'l1', hotelId: 'h1', reservationId: 'f2', guestId: 'g1', type: 'debit', category: 'room', chargeType: 'room_rate', amount: 141500, description: 'Room Charge - Room 209', tax_mode: 'inclusive', tax_rate: 7.5, tax_amount: 9872.09, net_amount: 131627.91, timestamp: '2026-12-07T14:00:00Z' } as any,
  ];
  const disp = computeReservationTaxAwareDisplay(res, hotel, ledger, { currentTime: clock });
  assert.equal(disp.balance, 141500);
  assert.equal(disp.inclusiveTaxTotal, 9872.09);
  assert.equal(disp.exclusiveTaxTotal, 0);
  assert.equal(calculateReservationAccount(res, hotel, ledger, { currentTime: clock }).netAmountDue, 141500);
});

check('F3: #POKK4E un-repaired broken baseline stays exact (-10,613 ledger credit, no fabricated entries)', () => {
  const hotel = makeHotel(vatExcl);
  const res = {
    id: 'f3', hotelId: 'h1', guestId: 'g1', guestName: 'Royce', roomId: 'r209', roomNumber: '309',
    checkIn: '2026-12-05', checkOut: '2026-12-06', nights: 1, overstayNights: 1, status: 'checked_out',
    nightlyRate: 141500, totalAmount: 326531, paidAmount: 326531,
  } as unknown as Reservation;
  const ledger = [
    { id: 'l1', hotelId: 'h1', reservationId: 'f3', guestId: 'g1', type: 'debit', category: 'room', chargeType: 'room_rate', amount: 141500, description: 'Room Charge Dec 5', timestamp: '2026-12-05T14:00:00Z' },
    { id: 'l2', hotelId: 'h1', reservationId: 'f3', guestId: 'g1', type: 'debit', category: 'room', chargeType: 'room_rate', amount: 141500, description: 'Room Charge Dec 4', timestamp: '2026-12-04T14:00:00Z' },
    { id: 'l3', hotelId: 'h1', reservationId: 'f3', guestId: 'g1', type: 'debit', category: 'tax', amount: 10612.5, description: 'VAT Dec 4', timestamp: '2026-12-04T14:00:01Z' },
    { id: 'l4', hotelId: 'h1', reservationId: 'f3', guestId: 'g1', type: 'debit', category: 'F & B', amount: 22305.5, skipAutomaticTax: true, preTaxAmount: 20750, taxAmount: 1555.5, description: 'Beans Order', timestamp: '2026-12-05T18:00:00Z' },
    { id: 'l5', hotelId: 'h1', reservationId: 'f3', guestId: 'g1', type: 'credit', category: 'payment', amount: 326531, description: 'Payment', timestamp: '2026-12-06T12:00:00Z' },
  ] as unknown as LedgerEntry[];
  assert.equal(computeFolioSummary(ledger, { currentRoomNumber: '309', reservationStatus: 'checked_out' }).balanceDue, -10613);
  assert.equal(computeReservationTaxAwareDisplay(res, hotel, ledger, { currentTime: clock }).balance, -10613);
});

check('F4: #YKCONZL4 upgrade 209->204 + 2x Rice (embedded F&B VAT) + payment = 34,238.25 across all views', () => {
  const hotel = makeHotel(vatExcl);
  const res = {
    id: 'YKCONZL4', hotelId: 'h1', guestId: 'g1', guestName: 'John D', roomId: 'r204', roomNumber: '204',
    checkIn: '2026-12-07', checkOut: '2026-12-08', nights: 1, status: 'checked_in',
    nightlyRate: 153350, originalNightlyRate: 141500, totalAmount: 164851.25, paidAmount: 152113, autoNightDeduction: true,
  } as unknown as Reservation;
  const ledger = [
    { id: 'l1', hotelId: 'h1', reservationId: 'YKCONZL4', guestId: 'g1', type: 'debit', category: 'room', chargeType: 'room_rate', amount: 141500, description: 'Room Charge: Room 209', timestamp: '2026-12-07T11:06:00Z' },
    { id: 'l2', hotelId: 'h1', reservationId: 'YKCONZL4', guestId: 'g1', type: 'debit', category: 'tax', amount: 10612.5, description: 'VAT (7.5%) Room 209', timestamp: '2026-12-07T11:06:01Z' },
    { id: 'l3', hotelId: 'h1', reservationId: 'YKCONZL4', guestId: 'g1', type: 'credit', category: 'payment', amount: 152113, description: 'Pay', timestamp: '2026-12-07T11:10:00Z' },
    { id: 'l4', hotelId: 'h1', reservationId: 'YKCONZL4', guestId: 'g1', type: 'debit', category: 'F & B', amount: 10750, skipAutomaticTax: true, preTaxAmount: 10000, taxAmount: 750, description: '1x Rice', timestamp: '2026-12-07T12:00:00Z' },
    { id: 'l5', hotelId: 'h1', reservationId: 'YKCONZL4', guestId: 'g1', type: 'debit', category: 'F & B', amount: 10750, skipAutomaticTax: true, preTaxAmount: 10000, taxAmount: 750, description: 'F & B Order Additional Items: 1x Rice', timestamp: '2026-12-07T12:15:00Z' },
    { id: 'l6', hotelId: 'h1', reservationId: 'YKCONZL4', guestId: 'g1', type: 'debit', category: 'room', amount: 11850, description: 'Room Transfer: From Room 209 to Room 204', timestamp: '2026-12-07T13:00:00Z' },
    { id: 'l7', hotelId: 'h1', reservationId: 'YKCONZL4', guestId: 'g1', type: 'debit', category: 'tax', amount: 888.75, description: 'VAT (7.5%) for Room Transfer: From Room 209 to Room 204', timestamp: '2026-12-07T13:00:01Z' },
  ] as unknown as LedgerEntry[];
  assert.equal(computeFolioSummary(ledger, { currentRoomNumber: '204', reservationStatus: 'checked_in' }).balanceDue, 34238.25);
  assert.equal(computeReservationTaxAwareDisplay(res, hotel, ledger, { currentTime: clock }).balance, 34238.25);
  assert.equal(calculateReservationAccount(res, hotel, ledger, { currentTime: clock }).netAmountDue, 34238.25);
  assert.equal(calculateBilling(res, hotel, ledger, { currentTime: clock }).outstandingBalance, 34238.25);
  assert.equal(computeEmailFinancialBreakdown({ hotel, reservation: res, ledgerEntries: ledger, currentTime: clock }).remainingBalance, 34238.25);
});

check('F5: F&B manual/extra posted debit with explicit taxAmount does not lose embedded tax on display', () => {
  const hotel = makeHotel(vatExcl);
  const res = {
    id: 'f5', hotelId: 'h1', guestId: 'g1', roomId: 'r209', roomNumber: '209',
    checkIn: '2026-12-07', checkOut: '2026-12-08', nights: 1, status: 'checked_in',
    nightlyRate: 141500, totalAmount: 152112.5, paidAmount: 0,
  } as unknown as Reservation;
  const ledger = [
    { id: 'l1', hotelId: 'h1', reservationId: 'f5', guestId: 'g1', type: 'debit', category: 'room', chargeType: 'room_rate', amount: 141500, description: 'Room Charge', timestamp: '2026-12-07T14:00:00Z' },
    { id: 'l2', hotelId: 'h1', reservationId: 'f5', guestId: 'g1', type: 'debit', category: 'tax', amount: 10612.5, description: 'VAT (7.5%)', timestamp: '2026-12-07T14:00:01Z' },
    { id: 'l3', hotelId: 'h1', reservationId: 'f5', guestId: 'g1', type: 'debit', category: 'F & B', amount: 10750, skipAutomaticTax: true, preTaxAmount: 10000, taxAmount: 750, description: 'F & B Order Additional Items', timestamp: '2026-12-07T15:00:00Z' },
  ] as unknown as LedgerEntry[];
  const disp = computeReservationTaxAwareDisplay(res, hotel, ledger, { currentTime: clock });
  assert.equal(disp.subtotal, 151500);
  assert.equal(disp.exclusiveTaxTotal, 11362.5);
  assert.equal(disp.balance, 162862.5);
});

check('F6: Unposted booked nights with active exclusive VAT produce consistent balance across receipt & email', () => {
  const hotel = makeHotel(vatExcl);
  const res = {
    id: 'f6', hotelId: 'h1', guestId: 'g1', roomId: 'r209', roomNumber: '209',
    checkIn: '2026-12-07', checkOut: '2026-12-09', nights: 2, status: 'confirmed',
    nightlyRate: 141500, totalAmount: 304225, paidAmount: 100000,
  } as unknown as Reservation;
  const ledger = [
    { id: 'l1', hotelId: 'h1', reservationId: 'f6', guestId: 'g1', type: 'credit', category: 'payment', amount: 100000, description: 'Deposit', timestamp: '2026-12-07T10:00:00Z' },
  ] as unknown as LedgerEntry[];
  const disp = computeReservationTaxAwareDisplay(res, hotel, ledger, { currentTime: clock });
  const email = computeEmailFinancialBreakdown({ hotel, reservation: res, ledgerEntries: ledger, currentTime: clock });
  assert.equal(disp.balance, 204225);
  assert.equal(email.remainingBalance, 204225);
});

check('F7: Discount reduces taxable base cleanly across calculators', () => {
  const hotel = makeHotel(vatExcl);
  const res = {
    id: 'f7', hotelId: 'h1', guestId: 'g1', roomId: 'r209', roomNumber: '209',
    checkIn: '2026-12-07', checkOut: '2026-12-08', nights: 1, status: 'checked_in',
    nightlyRate: 100000, discountAmount: 10000, totalAmount: 96750, paidAmount: 0,
  } as unknown as Reservation;
  const ledger = [
    { id: 'l1', hotelId: 'h1', reservationId: 'f7', guestId: 'g1', type: 'debit', category: 'room', chargeType: 'room_rate', amount: 100000, description: 'Room Charge', timestamp: '2026-12-07T14:00:00Z' },
    { id: 'l2', hotelId: 'h1', reservationId: 'f7', guestId: 'g1', type: 'credit', category: 'discount', amount: 10000, description: 'Discount 10%', timestamp: '2026-12-07T14:00:01Z' },
    { id: 'l3', hotelId: 'h1', reservationId: 'f7', guestId: 'g1', type: 'debit', category: 'tax', amount: 6750, description: 'VAT (7.5%)', timestamp: '2026-12-07T14:00:02Z' },
  ] as unknown as LedgerEntry[];
  assert.equal(computeReservationTaxAwareDisplay(res, hotel, ledger, { currentTime: clock }).balance, 96750);
  assert.equal(calculateReservationAccount(res, hotel, ledger, { currentTime: clock }).netAmountDue, 96750);
});

check('F8: Overpayment + partial refund preserves negative credit balance on folio/receipt and non-negative netDue on email', () => {
  const hotel = makeHotel(vatExcl);
  const res = {
    id: 'f8', hotelId: 'h1', guestId: 'g1', roomId: 'r209', roomNumber: '209',
    checkIn: '2026-12-07', checkOut: '2026-12-08', nights: 1, status: 'checked_out',
    nightlyRate: 100000, totalAmount: 107500, paidAmount: 110000,
  } as unknown as Reservation;
  const ledger = [
    { id: 'l1', hotelId: 'h1', reservationId: 'f8', guestId: 'g1', type: 'debit', category: 'room', chargeType: 'room_rate', amount: 100000, description: 'Room Charge', timestamp: '2026-12-07T14:00:00Z' },
    { id: 'l2', hotelId: 'h1', reservationId: 'f8', guestId: 'g1', type: 'debit', category: 'tax', amount: 7500, description: 'VAT', timestamp: '2026-12-07T14:00:01Z' },
    { id: 'l3', hotelId: 'h1', reservationId: 'f8', guestId: 'g1', type: 'credit', category: 'payment', amount: 120000, description: 'Paid', timestamp: '2026-12-07T14:05:00Z' },
    { id: 'l4', hotelId: 'h1', reservationId: 'f8', guestId: 'g1', type: 'debit', category: 'refund', amount: 10000, description: 'Refund', timestamp: '2026-12-08T10:00:00Z' },
  ] as unknown as LedgerEntry[];
  assert.equal(computeFolioSummary(ledger, { currentRoomNumber: '209', reservationStatus: 'checked_out' }).balanceDue, -2500);
  assert.equal(computeReservationTaxAwareDisplay(res, hotel, ledger, { currentTime: clock }).balance, -2500);
  assert.equal(calculateReservationAccount(res, hotel, ledger, { currentTime: clock }).creditBalance, 2500);
});

check('F9: Cancelled reservation with 0 posted entries has 0 debt', () => {
  const hotel = makeHotel(vatExcl);
  const res = {
    id: 'f9', hotelId: 'h1', guestId: 'g1', roomId: 'r209', roomNumber: '209',
    checkIn: '2026-12-07', checkOut: '2026-12-08', nights: 1, status: 'cancelled',
    nightlyRate: 141500, totalAmount: 152112.5, paidAmount: 0,
  } as unknown as Reservation;
  assert.equal(computeReservationTaxAwareDisplay(res, hotel, [], { currentTime: clock }).balance, 0);
  assert.equal(calculateReservationAccount(res, hotel, [], { currentTime: clock }).netAmountDue, 0);
});

check('F10: Corporate billed + settled reservation equals 0 balance everywhere', () => {
  const hotel = makeHotel(vatExcl);
  const res = {
    id: 'f10', hotelId: 'h1', guestId: 'g1', corporateId: 'c1', roomId: 'r209', roomNumber: '209',
    checkIn: '2026-12-07', checkOut: '2026-12-08', nights: 1, status: 'checked_out',
    nightlyRate: 141500, totalAmount: 152112.5, paidAmount: 152112.5,
  } as unknown as Reservation;
  const ledger = [
    { id: 'l1', hotelId: 'h1', reservationId: 'f10', guestId: 'g1', corporateId: 'c1', type: 'debit', category: 'room', chargeType: 'room_rate', amount: 141500, description: 'Room Charge', timestamp: '2026-12-07T14:00:00Z' },
    { id: 'l2', hotelId: 'h1', reservationId: 'f10', guestId: 'g1', corporateId: 'c1', type: 'debit', category: 'tax', amount: 10612.5, description: 'VAT', timestamp: '2026-12-07T14:00:01Z' },
    { id: 'l3', hotelId: 'h1', reservationId: 'f10', guestId: 'g1', corporateId: 'c1', type: 'credit', category: 'payment', amount: 152112.5, description: 'Settlement', timestamp: '2026-12-08T10:00:00Z' },
  ] as unknown as LedgerEntry[];
  assert.equal(computeReservationTaxAwareDisplay(res, hotel, ledger, { currentTime: clock }).balance, 0);
  assert.equal(calculateReservationAccount(res, hotel, ledger, { currentTime: clock }).netAmountDue, 0);
  assert.equal(
    computeMonthlySalesReportRows({ reservations: [res], hotel, ledgerEntries: ledger })[0][
      'Outstanding Balance'
    ],
    0
  );
});

check('F11: Voided ledger entry NEVER counted in calculateReservationAccount / calculateBilling / calculateGuestAccount / calculateGuestFinancialPosition', () => {
  const hotel = makeHotel(vatExcl);
  const res = {
    id: 'f11', hotelId: 'h1', guestId: 'g1', roomId: 'r209', roomNumber: '209',
    checkIn: '2026-12-07', checkOut: '2026-12-08', nights: 1, status: 'checked_in',
    nightlyRate: 141500, totalAmount: 152112.5, paidAmount: 0,
  } as unknown as Reservation;
  const ledger = [
    { id: 'l1', hotelId: 'h1', reservationId: 'f11', guestId: 'g1', type: 'debit', category: 'room', chargeType: 'room_rate', amount: 141500, description: 'Room Charge', timestamp: '2026-12-07T14:00:00Z' },
    { id: 'l2', hotelId: 'h1', reservationId: 'f11', guestId: 'g1', type: 'debit', category: 'tax', amount: 10612.5, description: 'VAT', timestamp: '2026-12-07T14:00:01Z' },
    { id: 'l3', hotelId: 'h1', reservationId: 'f11', guestId: 'g1', type: 'debit', category: 'F & B', amount: 50000, voided: true, status: 'voided', description: 'Voided Order', timestamp: '2026-12-07T15:00:00Z' },
  ] as unknown as LedgerEntry[];
  const guest = { id: 'g1', name: 'G11' } as any;
  assert.equal(computeFolioSummary(ledger, { currentRoomNumber: '209', reservationStatus: 'checked_in' }).balanceDue, 152112.5);
  assert.equal(computeReservationTaxAwareDisplay(res, hotel, ledger, { currentTime: clock }).balance, 152112.5);
  assert.equal(calculateReservationAccount(res, hotel, ledger, { currentTime: clock }).netAmountDue, 152112.5);
  assert.equal(calculateBilling(res, hotel, ledger, { currentTime: clock }).outstandingBalance, 152112.5);
  assert.equal(calculateGuestFinancialPosition(guest, [res], hotel, ledger, { currentTime: clock }).outstandingBalance, 152112.5);
  assert.equal(calculateGuestAccount(guest, [res], hotel, ledger, { currentTime: clock }).outstandingBalance, 152112.5);
});

check('F12: Corporate ₦1,000,000 credit balance (-1,000,000) renders NGN 1,000,000.00 (Credit) on email template vars', () => {
  const hotel = makeHotel(vatExcl);
  const fin = resolveNotificationEventFinancials({
    eventType: 'corporate.payment_settled',
    hotel,
    corporateCurrentBalance: -1000000,
    meta: { amount: 1000000, paymentMethod: 'transfer', corporateName: 'Zenith' },
  });
  assert.equal(fin.creditBalance, 1000000);
  const built = buildTemplateVariablesMap(
    {
      hotelName: 'Tide',
      corporateName: 'Zenith',
      amountPaid: fin.amountPaid,
      balanceDue: fin.balanceDue,
      creditBalance: fin.creditBalance,
      isCorporateContext: true,
      currencyCode: 'NGN',
    } as any,
    { currencyDisplay: 'symbol', dateFormat: 'MMM d, yyyy', timeFormat: '12h', timeZone: 'Africa/Lagos', defaultLanguage: 'en' } as any
  );
  assert.match(built.variables.remaining_balance, /1,000,000\.00 \(Credit\)/);
  assert.match(built.variables.balance_due, /1,000,000\.00 \(Credit\)/);
});

// ---------------------------------------------------------------------------
// Section B: Room Transfers R1-R8
// ---------------------------------------------------------------------------

check('R1: Upgrade Exclusive VAT reconciles to 164,851.25 (VAT 11,501.25)', () => {
  const hotel = makeHotel(vatExcl);
  const res = {
    id: 'r1', hotelId: 'h1', guestId: 'g1', roomId: 'r204', roomNumber: '204',
    checkIn: '2026-12-07', checkOut: '2026-12-08', nights: 1, status: 'checked_in',
    nightlyRate: 153350, originalNightlyRate: 141500, totalAmount: 164851.25,
  } as unknown as Reservation;
  const ledger = [
    { id: '1', reservationId: 'r1', guestId: 'g1', type: 'debit', category: 'room', chargeType: 'room_rate', amount: 141500, description: 'Room 209', timestamp: '2026-12-07T11:00:00Z' },
    { id: '2', reservationId: 'r1', guestId: 'g1', type: 'debit', category: 'tax', amount: 10612.5, description: 'VAT 7.5%', timestamp: '2026-12-07T11:00:01Z' },
    { id: '3', reservationId: 'r1', guestId: 'g1', type: 'debit', category: 'room', amount: 11850, description: 'Room Transfer: From 209 to 204', timestamp: '2026-12-07T13:00:00Z' },
    { id: '4', reservationId: 'r1', guestId: 'g1', type: 'debit', category: 'tax', amount: 888.75, description: 'VAT (7.5%) Room Transfer', timestamp: '2026-12-07T13:00:01Z' },
  ] as unknown as LedgerEntry[];
  const disp = computeReservationTaxAwareDisplay(res, hotel, ledger, { currentTime: clock });
  assert.equal(disp.balance, 164851.25);
  assert.equal(disp.exclusiveTaxTotal, 11501.25);
});

check('R3: Downgrade Exclusive VAT with tax credit adjustment reconciles to 152,112.50 (VAT 10,612.50)', () => {
  const hotel = makeHotel(vatExcl);
  const res = {
    id: 'r3', hotelId: 'h1', guestId: 'g1', roomId: 'r209', roomNumber: '209',
    checkIn: '2026-12-07', checkOut: '2026-12-08', nights: 1, status: 'checked_in',
    nightlyRate: 141500, originalNightlyRate: 153350, totalAmount: 152112.5,
  } as unknown as Reservation;
  const ledger = [
    { id: '1', reservationId: 'r3', guestId: 'g1', type: 'debit', category: 'room', chargeType: 'room_rate', amount: 153350, description: 'Room 204', timestamp: '2026-12-07T11:00:00Z' },
    { id: '2', reservationId: 'r3', guestId: 'g1', type: 'debit', category: 'tax', amount: 11501.25, description: 'VAT 7.5%', timestamp: '2026-12-07T11:00:01Z' },
    { id: '3', reservationId: 'r3', guestId: 'g1', type: 'credit', category: 'room', amount: 11850, description: 'Room Transfer: From 204 to 209', timestamp: '2026-12-07T13:00:00Z' },
    { id: '4', reservationId: 'r3', guestId: 'g1', type: 'credit', category: 'tax', amount: 888.75, description: 'VAT (7.5%) Credit Adjustment', timestamp: '2026-12-07T13:00:01Z' },
  ] as unknown as LedgerEntry[];
  const disp = computeReservationTaxAwareDisplay(res, hotel, ledger, { currentTime: clock });
  assert.equal(disp.exclusiveTaxTotal, 10612.5);
  assert.equal(disp.balance, 152112.5);
});

check('R4: Upgrade Inclusive VAT includes upgrade adjustment inclusive VAT (10,698.84)', () => {
  const hotel = makeHotel(vatIncl);
  const res = {
    id: 'r4', hotelId: 'h1', guestId: 'g1', roomId: 'r204', roomNumber: '204',
    checkIn: '2026-12-07', checkOut: '2026-12-08', nights: 1, status: 'checked_in',
    nightlyRate: 153350, originalNightlyRate: 141500, totalAmount: 153350,
  } as unknown as Reservation;
  const ledger = [
    { id: '1', reservationId: 'r4', guestId: 'g1', type: 'debit', category: 'room', chargeType: 'room_rate', amount: 141500, tax_mode: 'inclusive', tax_rate: 7.5, tax_amount: 9872.09, net_amount: 131627.91, description: 'Room 209', timestamp: '2026-12-07T11:00:00Z' },
    { id: '3', reservationId: 'r4', guestId: 'g1', type: 'debit', category: 'room', amount: 11850, skipAutomaticTax: true, tax_mode: 'inclusive', tax_rate: 7.5, tax_amount: 826.74, net_amount: 11023.26, description: 'Room Transfer: From 209 to 204', timestamp: '2026-12-07T13:00:00Z' },
  ] as unknown as LedgerEntry[];
  const disp = computeReservationTaxAwareDisplay(res, hotel, ledger, { currentTime: clock });
  assert.equal(disp.balance, 153350);
  assert.equal(disp.inclusiveTaxTotal, 10698.84);
});

check('R5: Downgrade Inclusive VAT reduces inclusive VAT cleanly to 9,872.09', () => {
  const hotel = makeHotel(vatIncl);
  const res = {
    id: 'r5', hotelId: 'h1', guestId: 'g1', roomId: 'r209', roomNumber: '209',
    checkIn: '2026-12-07', checkOut: '2026-12-08', nights: 1, status: 'checked_in',
    nightlyRate: 141500, originalNightlyRate: 153350, totalAmount: 141500,
  } as unknown as Reservation;
  const ledger = [
    { id: '1', reservationId: 'r5', guestId: 'g1', type: 'debit', category: 'room', chargeType: 'room_rate', amount: 153350, tax_mode: 'inclusive', tax_rate: 7.5, tax_amount: 10698.84, net_amount: 142651.16, description: 'Room 204', timestamp: '2026-12-07T11:00:00Z' },
    { id: '3', reservationId: 'r5', guestId: 'g1', type: 'credit', category: 'room', amount: 11850, skipAutomaticTax: true, tax_mode: 'inclusive', tax_rate: 7.5, tax_amount: 826.74, net_amount: 11023.26, description: 'Room Transfer: From 204 to 209', timestamp: '2026-12-07T13:00:00Z' },
  ] as unknown as LedgerEntry[];
  const disp = computeReservationTaxAwareDisplay(res, hotel, ledger, { currentTime: clock });
  assert.equal(disp.balance, 141500);
  assert.equal(disp.inclusiveTaxTotal, 9872.09);
});

check('R7: Upgrade + Overstay preserves transfer tax debit (888.75) yielding 329,702.50', () => {
  const hotel = makeHotel(vatExcl);
  const res = {
    id: 'r7', hotelId: 'h1', guestId: 'g1', roomId: 'r204', roomNumber: '204',
    checkIn: '2026-12-06', checkOut: '2026-12-07', nights: 1, overstayNights: 1, status: 'checked_in',
    nightlyRate: 153350, originalNightlyRate: 141500, totalAmount: 329702.5,
  } as unknown as Reservation;
  const ledger = [
    { id: '1', reservationId: 'r7', guestId: 'g1', type: 'debit', category: 'room', chargeType: 'room_rate', amount: 141500, description: 'Room 209 Night 1', timestamp: '2026-12-06T14:00:00Z' },
    { id: '2', reservationId: 'r7', guestId: 'g1', type: 'debit', category: 'tax', amount: 10612.5, description: 'VAT 7.5% Night 1', timestamp: '2026-12-06T14:00:01Z' },
    { id: '3', reservationId: 'r7', guestId: 'g1', type: 'debit', category: 'room', amount: 11850, description: 'Room Transfer: From 209 to 204', timestamp: '2026-12-06T18:00:00Z' },
    { id: '4', reservationId: 'r7', guestId: 'g1', type: 'debit', category: 'tax', amount: 888.75, description: 'VAT 7.5% Transfer', timestamp: '2026-12-06T18:00:01Z' },
    { id: '5', reservationId: 'r7', guestId: 'g1', type: 'debit', category: 'room', chargeType: 'overstay', amount: 153350, description: 'Overstay Night 1 - Room 204', timestamp: '2026-12-07T13:00:00Z' },
    { id: '6', reservationId: 'r7', guestId: 'g1', type: 'debit', category: 'tax', amount: 11501.25, description: 'VAT 7.5% Overstay', timestamp: '2026-12-07T13:00:01Z' },
  ] as unknown as LedgerEntry[];
  const disp = computeReservationTaxAwareDisplay(res, hotel, ledger, { currentTime: clock });
  assert.equal(disp.exclusiveTaxTotal, 23002.5);
  assert.equal(disp.balance, 329702.5);
});

check('R8: Mixed Tax Upgrade preserves LCT (7,667.50) and VAT inclusive (10,698.84)', () => {
  const hotel = makeHotel(vatMixed);
  const res = {
    id: 'r8', hotelId: 'h1', guestId: 'g1', roomId: 'r204', roomNumber: '204',
    checkIn: '2026-12-07', checkOut: '2026-12-08', nights: 1, status: 'checked_in',
    nightlyRate: 153350, originalNightlyRate: 141500, totalAmount: 161017.5,
  } as unknown as Reservation;
  const ledger = [
    { id: '1', reservationId: 'r8', guestId: 'g1', type: 'debit', category: 'room', chargeType: 'room_rate', amount: 141500, tax_mode: 'inclusive', tax_rate: 7.5, tax_amount: 9872.09, net_amount: 131627.91, description: 'Room 209', timestamp: '2026-12-07T11:00:00Z' },
    { id: '2', reservationId: 'r8', guestId: 'g1', type: 'debit', category: 'tax', amount: 7075, description: 'LCT (5%)', timestamp: '2026-12-07T11:00:01Z' },
    { id: '3', reservationId: 'r8', guestId: 'g1', type: 'debit', category: 'room', amount: 11850, description: 'Room Transfer: From 209 to 204', timestamp: '2026-12-07T13:00:00Z' },
    { id: '4', reservationId: 'r8', guestId: 'g1', type: 'debit', category: 'tax', amount: 592.5, description: 'LCT (5%) Transfer', timestamp: '2026-12-07T13:00:01Z' },
  ] as unknown as LedgerEntry[];
  const disp = computeReservationTaxAwareDisplay(res, hotel, ledger, { currentTime: clock });
  assert.equal(disp.balance, 161017.5);
  assert.equal(disp.exclusiveTaxTotal, 7667.5);
  assert.equal(disp.inclusiveTaxTotal, 10698.84);
});

// ---------------------------------------------------------------------------
// Section C: RBAC & Security Matrix B3 + Firestore Rules
// ---------------------------------------------------------------------------

check('B3-1: Fail-closed RBAC blocks staffRole=admin customRole bypass, role=admin bypass, suspended & guest', () => {
  const customRoles = [
    { id: 'cr-fd', name: 'Front Desk', status: 'active', permissions: ['view_reservations', 'check_in_guests'] },
    { id: 'cr-disabled', name: 'Disabled', status: 'disabled', permissions: ['all'] },
  ];
  const staffAdminRestricted = {
    uid: 'u1', role: 'staff', staffRole: 'admin', hotelId: 'h1', status: 'active', customRoleId: 'cr-fd',
  } as unknown as UserProfile;
  const legacyAdminRole = {
    uid: 'u2', role: 'admin', hotelId: 'h1', status: 'active', permissions: ['view_reservations'],
  } as unknown as UserProfile;
  const suspendedAdmin = {
    uid: 'u3', role: 'hotelAdmin', hotelId: 'h1', status: 'suspended',
  } as unknown as UserProfile;
  const guest = {
    uid: 'u4', role: 'guest', hotelId: 'h1', status: 'active',
  } as unknown as UserProfile;

  assert.equal(hasFinancialVisibility(staffAdminRestricted, customRoles), false);
  assert.equal(isPMSModuleAssigned(staffAdminRestricted, 'finance', customRoles), false);
  assert.equal(hasPermission(staffAdminRestricted, 'manage_staff', customRoles), false);
  assert.equal(isPMSModuleAssigned(legacyAdminRole, 'finance', customRoles), false);
  assert.equal(hasFinancialVisibility(legacyAdminRole, customRoles), false);
  assert.equal(isPMSModuleAssigned(suspendedAdmin, 'frontDesk', customRoles), false);
  assert.equal(isDepartmentModuleAllowed(guest, 'finance', { settings: { security: { restrictByDepartment: true } } }), false);
  assert.equal(callerHasStaffManagement({ email: 'a@t.com', profile: staffAdminRestricted, customRoles }, 'h1'), false);
  assert.equal(callerCan({ email: 'g@t.com', profile: guest, customRoles }, 'view_reservations', 'h1'), false);
});

check('B3-2: Department Silos enforce settings.security.restrictByDepartment AND fail closed for unassigned departments', () => {
  const hotelSecSilo = { settings: { security: { restrictByDepartment: true } } };
  const fnbStaff = { uid: 'u8', role: 'staff', staffRole: 'fnb', hotelId: 'h1', status: 'active', department: 'F & B' } as any;
  const staffAdminRole = { uid: 'u5', role: 'staff', staffRole: 'admin', hotelId: 'h1', status: 'active', department: 'F & B' } as any;
  const unknownDept = { uid: 'u9', role: 'staff', staffRole: 'frontDesk', hotelId: 'h1', status: 'active', department: 'Unknown Dept' } as any;

  assert.equal(isDepartmentModuleAllowed(fnbStaff, 'kitchen', hotelSecSilo), true);
  assert.equal(isDepartmentModuleAllowed(fnbStaff, 'finance', hotelSecSilo), false);
  assert.equal(isDepartmentModuleAllowed(staffAdminRole, 'finance', hotelSecSilo), false);
  assert.equal(isDepartmentModuleAllowed(unknownDept, 'finance', hotelSecSilo), false);
});

check('B3-3: Manager without customRole fails closed on callerHasStaffManagement (matches client hasPermission=false)', () => {
  const mgr = { uid: 'u3', role: 'manager', hotelId: 'h1', status: 'active' } as unknown as UserProfile;
  assert.equal(hasPermission(mgr, 'manage_staff', []), false);
  assert.equal(callerHasStaffManagement({ email: 'm@t.com', profile: mgr }, 'h1'), false);
});

check('B3-4: firestore.rules contains zero unauthenticated user/hotel reads, unauth user updates, or cross-tenant activityLogs reads', () => {
  const rulesText = fs.readFileSync(path.resolve(process.cwd(), 'firestore.rules'), 'utf8');
  const usersBlock = rulesText.match(/match \/users\/\{userId\} \{[\s\S]*?\n    \}/)?.[0] || '';
  const hotelsBlock = rulesText.match(/match \/hotels\/\{hotelId\} \{[\s\S]*?allow delete:[^\n]*/)?.[0] || '';
  assert.ok(usersBlock.length > 0 && hotelsBlock.length > 0, 'Expected users and hotels blocks in firestore.rules');
  assert.equal(/allow read: if true;/.test(usersBlock), false, 'users/{userId} must not allow unauthenticated read: if true');
  assert.equal(/allow update: if \(\s*\/\/ 1\.[^\n]*\n\s*\(\s*request\.resource\.data/.test(usersBlock), false, 'users/{userId} update must require authentication');
  assert.equal(/allow read: if true;/.test(hotelsBlock), false, 'hotels/{hotelId} must not allow unauthenticated read: if true');
  assert.equal(/allow read, list: if isSuperAdmin\(\) \|\| isAuthenticated\(\);/.test(rulesText), false, 'activityLogs must be tenant-isolated');
});

// ---------------------------------------------------------------------------
// Section D: Session & Idle Timeout Rules
// ---------------------------------------------------------------------------

check('C1: Session timeout parsing preserves explicit 0/empty disable and positive minutes', () => {
  assert.equal(parseSessionTimeoutMinutes(undefined), 30);
  assert.equal(parseSessionTimeoutMinutes(''), 0);
  assert.equal(parseSessionTimeoutMinutes(0), 0);
  assert.equal(parseSessionTimeoutMinutes(15), 15);
  const resActive = evaluateIdleTimeout(1000, 1000 + 10 * 60_000, 15);
  assert.equal(resActive.expired, false);
  const resExpired = evaluateIdleTimeout(1000, 1000 + 16 * 60_000, 15);
  assert.equal(resExpired.expired, true);
});

check('C2: Multi-tab same-browser login preserves sibling tabs while revoking different browser/device sessions', () => {
  // Same browser instance ID -> opening Tab 2 must NOT revoke Tab 1
  assert.equal(
    shouldRevokeExistingSessionOnLogin(
      { id: 'sess_tab1', browserInstanceId: 'br_chrome_1' },
      'sess_tab2',
      'br_chrome_1'
    ),
    false
  );
  // Same session ID -> never self-revoke
  assert.equal(
    shouldRevokeExistingSessionOnLogin(
      { id: 'sess_tab1', browserInstanceId: 'br_chrome_1' },
      'sess_tab1',
      'br_chrome_1'
    ),
    false
  );
  // Different browser or device -> MUST revoke previous session
  assert.equal(
    shouldRevokeExistingSessionOnLogin(
      { id: 'sess_tab1', browserInstanceId: 'br_chrome_1' },
      'sess_mobile_1',
      'br_safari_2'
    ),
    true
  );
});

const passedCount = results.filter(r => r.passed).length;
const failedCount = results.filter(r => !r.passed).length;
console.log(`\nRegression Guard Summary: ${passedCount} passed, ${failedCount} failed`);
if (failedCount > 0) process.exit(1);
