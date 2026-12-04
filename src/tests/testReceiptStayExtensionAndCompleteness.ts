import assert from 'node:assert/strict';
import { addDays, format, subDays } from 'date-fns';
import {
  computeReceiptFinancialSummary,
  computeReceiptUnpostedBookedNights,
  isBookedRoomChargeLedgerEntry,
} from '../utils/receiptStayReconciliation';
import { appendExtensionToRateSnapshot, buildInitialRateSnapshot } from '../utils/rateSnapshot';
import { isValidPostedLedgerEntry } from '../modules/shared/folioSummary';
import type { Hotel, LedgerEntry, Reservation, Room, RoomType, Tax } from '../types';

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

function buildHotel(taxes: Tax[] = []): Hotel {
  return {
    id: 'hotel-tide',
    name: "Tide' Hotels and Resorts",
    currency: 'NGN',
    defaultCheckInTime: '14:00',
    defaultCheckOutTime: '12:00',
    overstayGraceHours: 1,
    taxes,
    rooms: ROOMS,
    roomTypes: ROOM_TYPES,
  } as unknown as Hotel;
}

const now = new Date();
const todayDeadline = new Date(now.getFullYear(), now.getMonth(), now.getDate(), 13, 0, 0, 0);
const targetCheckout = now.getTime() > todayDeadline.getTime() ? now : subDays(now, 1);
const checkInYmd = format(subDays(targetCheckout, 1), 'yyyy-MM-dd');
const checkOutYmd = format(targetCheckout, 'yyyy-MM-dd');
const todayYmd = format(now, 'yyyy-MM-dd');

function runSummary(params: {
  hotel: Hotel;
  reservation: Reservation;
  ledger: LedgerEntry[];
  folioType?: 'guest' | 'company' | 'all';
}) {
  const { hotel, reservation, ledger, folioType = 'all' } = params;
  const scoped =
    reservation.corporateId && folioType !== 'all'
      ? ledger.filter((e) => (folioType === 'company' ? !!e.corporateId : !e.corporateId || e.type === 'credit'))
      : ledger;
  const filteredEntries = scoped.filter(isValidPostedLedgerEntry);
  return computeReceiptFinancialSummary({
    hotel,
    reservation,
    type: 'comprehensive',
    folioType,
    activeLedger: ledger,
    filteredEntries,
    reconciledEntries: filteredEntries,
    processedEntries: filteredEntries,
  });
}

test('1. Checked-in 1-night stay with Night 1 + F&B + Payment, extended by +2 nights shows extension nights & updated stay totals', () => {
  const hotel = buildHotel();
  const baseCheckIn = format(now, 'yyyy-MM-dd');
  const prevCheckOut = format(addDays(now, 1), 'yyyy-MM-dd');
  const newCheckOut = format(addDays(now, 3), 'yyyy-MM-dd');

  const baseRes: Reservation = {
    id: 'res-ext-1',
    hotelId: hotel.id,
    guestId: 'guest-1',
    guestName: 'Adaeze Obi',
    roomId: 'r-211',
    roomNumber: '211',
    checkIn: baseCheckIn,
    checkOut: prevCheckOut,
    nights: 1,
    status: 'checked_in',
    originalNightlyRate: 141500,
    nightlyRate: 141500,
    totalAmount: 141500,
    paidAmount: 141500,
    rateSnapshot: buildInitialRateSnapshot({
      checkIn: baseCheckIn,
      nights: 1,
      nightlyRate: 141500,
    }),
  } as unknown as Reservation;

  const updatedSnapshot = appendExtensionToRateSnapshot({
    res: baseRes,
    previousCheckOut: prevCheckOut,
    newCheckOut,
    extraNights: 2,
    extensionRate: 150000,
    hotel,
  });

  const extendedRes: Reservation = {
    ...baseRes,
    checkOut: newCheckOut,
    nights: 3,
    totalAmount: 141500 + 2 * 150000,
    rateSnapshot: updatedSnapshot,
  };

  // Night 1 posted + F&B 15,000 + Initial payment 141,500
  const ledger: LedgerEntry[] = [
    {
      id: 'n1',
      hotelId: hotel.id,
      reservationId: extendedRes.id,
      guestId: 'guest-1',
      type: 'debit',
      category: 'room',
      chargeType: 'room_rate',
      referenceId: `${extendedRes.id}_NIGHT_1`,
      amount: 141500,
      description: `Nightly Room Charge: 211 (Night 1 of 1)`,
      timestamp: `${baseCheckIn}T14:00:00.000Z`,
    } as LedgerEntry,
    {
      id: 'fb1',
      hotelId: hotel.id,
      reservationId: extendedRes.id,
      guestId: 'guest-1',
      type: 'debit',
      category: 'F & B',
      amount: 15000,
      description: 'Room Service Dinner',
      timestamp: `${baseCheckIn}T19:00:00.000Z`,
    } as LedgerEntry,
    {
      id: 'pay1',
      hotelId: hotel.id,
      reservationId: extendedRes.id,
      guestId: 'guest-1',
      type: 'credit',
      category: 'payment',
      amount: 141500,
      description: 'Payment Received (Card)',
      timestamp: `${baseCheckIn}T14:05:00.000Z`,
    } as LedgerEntry,
  ];

  const summary = runSummary({ hotel, reservation: extendedRes, ledger });
  assert.equal(summary.unpostedBookedStay.bookedNightsCount, 3);
  assert.equal(summary.unpostedBookedStay.unpostedNights.length, 2);
  assert.equal(summary.unpostedBookedStay.unpostedNights[0].nightIndex, 2);
  assert.equal(summary.unpostedBookedStay.unpostedNights[0].segment, 'extension');
  assert.equal(summary.unpostedBookedStay.unpostedNights[0].rate, 150000);
  assert.equal(summary.unpostedBookedStay.unpostedNights[1].nightIndex, 3);
  assert.equal(summary.unpostedBookedStay.unpostedNights[1].segment, 'extension');
  assert.equal(summary.unpostedBookedStay.unpostedNights[1].rate, 150000);
  assert.equal(summary.unpostedRoomBase, 300000);
  // Subtotal = Night 1 (141,500) + F&B (15,000) + Unposted Extensions (300,000) = 456,500
  assert.equal(summary.subtotal, 456500);
  assert.equal(summary.grandTotal, 456500);
  assert.equal(summary.totalPayments, 141500);
  assert.equal(summary.balance, 315000);
});

test('2. Partial night audit after extension (Night 2 posted, Night 3 unposted) avoids double-counting', () => {
  const hotel = buildHotel();
  const baseCheckIn = format(subDays(now, 1), 'yyyy-MM-dd');
  const prevCheckOut = format(now, 'yyyy-MM-dd');
  const newCheckOut = format(addDays(now, 2), 'yyyy-MM-dd');

  const baseRes: Reservation = {
    id: 'res-ext-partial',
    hotelId: hotel.id,
    guestId: 'guest-2',
    guestName: 'Chidi Okoro',
    roomId: 'r-103',
    roomNumber: '103',
    checkIn: baseCheckIn,
    checkOut: prevCheckOut,
    nights: 1,
    status: 'checked_in',
    originalNightlyRate: 121800,
    nightlyRate: 121800,
    totalAmount: 121800,
    rateSnapshot: buildInitialRateSnapshot({
      checkIn: baseCheckIn,
      nights: 1,
      nightlyRate: 121800,
    }),
  } as unknown as Reservation;

  const updatedSnapshot = appendExtensionToRateSnapshot({
    res: baseRes,
    previousCheckOut: prevCheckOut,
    newCheckOut,
    extraNights: 2,
    extensionRate: 130000,
    hotel,
  });

  const extendedRes: Reservation = {
    ...baseRes,
    checkOut: newCheckOut,
    nights: 3,
    totalAmount: 121800 + 2 * 130000,
    rateSnapshot: updatedSnapshot,
  };

  const ledger: LedgerEntry[] = [
    {
      id: 'p1',
      hotelId: hotel.id,
      reservationId: extendedRes.id,
      guestId: 'guest-2',
      type: 'debit',
      category: 'room',
      chargeType: 'room_rate',
      referenceId: `${extendedRes.id}_NIGHT_1`,
      amount: 121800,
      description: 'Nightly Room Charge: 103 (Night 1 of 3)',
      timestamp: `${baseCheckIn}T14:00:00.000Z`,
    } as LedgerEntry,
    {
      id: 'p2',
      hotelId: hotel.id,
      reservationId: extendedRes.id,
      guestId: 'guest-2',
      type: 'debit',
      category: 'room',
      chargeType: 'stay_extension',
      referenceId: `${extendedRes.id}_NIGHT_2`,
      amount: 130000,
      description: 'Nightly Room Charge [Extension]: 103 (Night 2 of 3)',
      timestamp: `${todayYmd}T01:00:00.000Z`,
    } as LedgerEntry,
  ];

  const summary = runSummary({ hotel, reservation: extendedRes, ledger });
  assert.equal(summary.unpostedBookedStay.unpostedNights.length, 1);
  assert.equal(summary.unpostedBookedStay.unpostedNights[0].nightIndex, 3);
  assert.equal(summary.unpostedBookedStay.unpostedNights[0].segment, 'extension');
  assert.equal(summary.unpostedRoomBase, 130000);
  assert.equal(summary.subtotal, 381800);
  assert.equal(summary.grandTotal, 381800);
  assert.equal(summary.balance, 381800);
});

test('3. Extended stay with active Exclusive taxes (VAT 7.5% + Dev Levy 5%) AND Restaurant-only tax excludes Restaurant tax from room extensions', () => {
  const taxes: Tax[] = [
    { id: 't-vat', name: 'VAT', percentage: 7.5, isInclusive: false, status: 'active', category: 'all', showOnReceipt: true } as Tax,
    { id: 't-levy', name: 'Consumption Tax', percentage: 5, isInclusive: false, status: 'active', category: 'room', showOnReceipt: true } as Tax,
    { id: 't-fb', name: 'F&B Service Charge', percentage: 10, isInclusive: false, status: 'active', category: 'restaurant', showOnReceipt: true } as Tax,
  ];
  const hotel = buildHotel(taxes);
  const baseCheckIn = format(now, 'yyyy-MM-dd');
  const prevCheckOut = format(addDays(now, 1), 'yyyy-MM-dd');
  const newCheckOut = format(addDays(now, 2), 'yyyy-MM-dd');

  const baseRes: Reservation = {
    id: 'res-tax-ext',
    hotelId: hotel.id,
    guestId: 'guest-tax',
    guestName: 'Tunde Balogun',
    roomId: 'r-211',
    roomNumber: '211',
    checkIn: baseCheckIn,
    checkOut: prevCheckOut,
    nights: 1,
    status: 'checked_in',
    originalNightlyRate: 100000,
    nightlyRate: 100000,
    totalAmount: 112500,
    rateSnapshot: buildInitialRateSnapshot({
      checkIn: baseCheckIn,
      nights: 1,
      nightlyRate: 100000,
    }),
  } as unknown as Reservation;

  const extendedRes: Reservation = {
    ...baseRes,
    checkOut: newCheckOut,
    nights: 2,
    totalAmount: 225000,
    rateSnapshot: appendExtensionToRateSnapshot({
      res: baseRes,
      previousCheckOut: prevCheckOut,
      newCheckOut,
      extraNights: 1,
      extensionRate: 100000,
      hotel,
    }),
  };

  const ledger: LedgerEntry[] = [
    {
      id: 'tx-n1',
      hotelId: hotel.id,
      reservationId: extendedRes.id,
      guestId: 'guest-tax',
      type: 'debit',
      category: 'room',
      chargeType: 'room_rate',
      referenceId: `${extendedRes.id}_NIGHT_1`,
      amount: 100000,
      description: 'Room Charge Night 1',
      timestamp: `${baseCheckIn}T14:00:00.000Z`,
    } as LedgerEntry,
    {
      id: 'tx-vat1',
      hotelId: hotel.id,
      reservationId: extendedRes.id,
      guestId: 'guest-tax',
      type: 'debit',
      category: 'tax',
      amount: 7500,
      description: 'VAT (7.5%) for Room Charge Night 1',
      timestamp: `${baseCheckIn}T14:00:00.000Z`,
    } as LedgerEntry,
    {
      id: 'tx-levy1',
      hotelId: hotel.id,
      reservationId: extendedRes.id,
      guestId: 'guest-tax',
      type: 'debit',
      category: 'tax',
      amount: 5000,
      description: 'Consumption Tax (5%) for Room Charge Night 1',
      timestamp: `${baseCheckIn}T14:00:00.000Z`,
    } as LedgerEntry,
  ];

  const summary = runSummary({ hotel, reservation: extendedRes, ledger });
  assert.equal(summary.subtotal, 200000);
  const vatLine = summary.taxBreakdown.find((t) => t.id === 't-vat');
  const levyLine = summary.taxBreakdown.find((t) => t.id === 't-levy');
  const fbLine = summary.taxBreakdown.find((t) => t.id === 't-fb');
  assert.equal(vatLine?.amount, 15000);
  assert.equal(levyLine?.amount, 10000);
  assert.equal(fbLine?.amount, 0);
  assert.equal(summary.unpostedRoomExclusiveTax, 12500);
  assert.equal(summary.grandTotal, 225000);
  assert.equal(summary.balance, 225000);
});

test('4. Confirmed reservation with advance deposit payment only (0 room debits) shows full booked stay & taxes minus deposit', () => {
  const taxes: Tax[] = [
    { id: 't-vat', name: 'VAT', percentage: 7.5, isInclusive: false, status: 'active', category: 'all', showOnReceipt: true } as Tax,
  ];
  const hotel = buildHotel(taxes);
  const baseCheckIn = format(addDays(now, 2), 'yyyy-MM-dd');
  const checkOut = format(addDays(now, 4), 'yyyy-MM-dd');

  const confirmedRes: Reservation = {
    id: 'res-conf-1',
    hotelId: hotel.id,
    guestId: 'guest-conf',
    guestName: 'Ngozi Eze',
    roomId: 'r-211',
    roomNumber: '211',
    checkIn: baseCheckIn,
    checkOut,
    nights: 2,
    status: 'confirmed',
    originalNightlyRate: 100000,
    nightlyRate: 100000,
    totalAmount: 215000,
    paidAmount: 50000,
    rateSnapshot: buildInitialRateSnapshot({
      checkIn: baseCheckIn,
      nights: 2,
      nightlyRate: 100000,
    }),
  } as unknown as Reservation;

  const ledger: LedgerEntry[] = [
    {
      id: 'dep-pay',
      hotelId: hotel.id,
      reservationId: confirmedRes.id,
      guestId: 'guest-conf',
      type: 'credit',
      category: 'payment',
      paymentMethod: 'deposit',
      fromGuestDeposit: true,
      amount: 50000,
      description: 'Guest Wallet / Deposit Applied',
      timestamp: `${todayYmd}T10:00:00.000Z`,
    } as unknown as LedgerEntry,
  ];

  const summary = runSummary({ hotel, reservation: confirmedRes, ledger });
  assert.equal(summary.unpostedBookedStay.unpostedNights.length, 2);
  assert.equal(summary.unpostedRoomBase, 200000);
  assert.equal(summary.subtotal, 200000);
  assert.equal(summary.taxBreakdown[0].amount, 15000);
  assert.equal(summary.grandTotal, 215000);
  assert.equal(summary.totalPayments, 50000);
  assert.equal(summary.balance, 165000);
});

test('5. Stay room transfer followed by stay extension keeps adjustment & renders extension at transferred room rate', () => {
  const hotel = buildHotel();
  const baseCheckIn = format(now, 'yyyy-MM-dd');
  const prevCheckOut = format(addDays(now, 1), 'yyyy-MM-dd');
  const newCheckOut = format(addDays(now, 2), 'yyyy-MM-dd');

  const transferredBaseRes: Reservation = {
    id: 'res-xfer-ext',
    hotelId: hotel.id,
    guestId: 'guest-xe',
    guestName: 'Seyi Ade',
    roomId: 'r-103',
    roomNumber: '103',
    checkIn: baseCheckIn,
    checkOut: prevCheckOut,
    nights: 1,
    status: 'checked_in',
    originalNightlyRate: 141500,
    nightlyRate: 121800,
    totalAmount: 121800,
    rateSnapshot: buildInitialRateSnapshot({
      checkIn: baseCheckIn,
      nights: 1,
      nightlyRate: 141500,
    }),
  } as unknown as Reservation;

  const extendedRes: Reservation = {
    ...transferredBaseRes,
    checkOut: newCheckOut,
    nights: 2,
    totalAmount: 121800 + 121800,
    rateSnapshot: appendExtensionToRateSnapshot({
      res: transferredBaseRes,
      previousCheckOut: prevCheckOut,
      newCheckOut,
      extraNights: 1,
      extensionRate: 121800,
      hotel,
    }),
  };

  const ledger: LedgerEntry[] = [
    {
      id: 'xe-1',
      hotelId: hotel.id,
      reservationId: extendedRes.id,
      guestId: 'guest-xe',
      type: 'debit',
      category: 'room',
      chargeType: 'room_rate',
      referenceId: `${extendedRes.id}_NIGHT_1`,
      amount: 141500,
      description: 'Room Charge: Room 211 (Night 1)',
      timestamp: `${baseCheckIn}T14:00:00.000Z`,
    } as LedgerEntry,
    {
      id: 'xe-tr',
      hotelId: hotel.id,
      reservationId: extendedRes.id,
      guestId: 'guest-xe',
      type: 'credit',
      category: 'room',
      amount: 19700,
      description: 'Room Transfer: From 211 to 103 (Price Adj: -₦19,700)',
      timestamp: `${baseCheckIn}T15:00:00.000Z`,
    } as LedgerEntry,
  ];

  const summary = runSummary({ hotel, reservation: extendedRes, ledger });
  assert.equal(summary.unpostedBookedStay.unpostedNights.length, 1);
  assert.equal(summary.unpostedBookedStay.unpostedNights[0].rate, 121800);
  assert.equal(summary.unpostedBookedStay.unpostedNights[0].segment, 'extension');
  assert.equal(summary.subtotal, 263300);
  assert.equal(summary.totalRateAdjustments, -19700);
  assert.equal(summary.grandTotal, 243600);
  assert.equal(summary.balance, 243600);
});

test('6. Voided and virtual projection ledger entries are completely excluded from line items and totals', () => {
  const hotel = buildHotel();
  const baseCheckIn = format(now, 'yyyy-MM-dd');
  const checkOut = format(addDays(now, 1), 'yyyy-MM-dd');

  const res: Reservation = {
    id: 'res-void-test',
    hotelId: hotel.id,
    guestId: 'guest-v',
    guestName: 'Kemi Musa',
    roomId: 'r-103',
    roomNumber: '103',
    checkIn: baseCheckIn,
    checkOut,
    nights: 1,
    status: 'checked_in',
    originalNightlyRate: 121800,
    nightlyRate: 121800,
    totalAmount: 121800,
  } as unknown as Reservation;

  const ledger: LedgerEntry[] = [
    {
      id: 'v-1',
      hotelId: hotel.id,
      reservationId: res.id,
      guestId: 'guest-v',
      type: 'debit',
      category: 'room',
      chargeType: 'room_rate',
      referenceId: `${res.id}_NIGHT_1`,
      amount: 121800,
      description: 'Room Charge Night 1',
      timestamp: `${baseCheckIn}T14:00:00.000Z`,
    } as LedgerEntry,
    {
      id: 'v-void-fb',
      hotelId: hotel.id,
      reservationId: res.id,
      guestId: 'guest-v',
      type: 'debit',
      category: 'F & B',
      amount: 25000,
      voided: true,
      description: 'Voided F&B Order',
      timestamp: `${baseCheckIn}T18:00:00.000Z`,
    } as LedgerEntry,
    {
      id: 'v-virtual-night',
      hotelId: hotel.id,
      reservationId: res.id,
      guestId: 'guest-v',
      type: 'debit',
      category: 'room',
      isVirtual: true,
      source: 'projection',
      amount: 121800,
      description: 'Virtual Projected Night',
      timestamp: `${baseCheckIn}T19:00:00.000Z`,
    } as unknown as LedgerEntry,
  ];

  const summary = runSummary({ hotel, reservation: res, ledger });
  assert.equal(summary.chargeDebits.length, 1);
  assert.equal(summary.subtotal, 121800);
  assert.equal(summary.grandTotal, 121800);
  assert.equal(summary.balance, 121800);
});

test('7. Regression: Res #SF6QLW (transfer + 1 overstay + F&B + reversal + payment) matches ₦283,300 / -₦19,700 / ₦263,600 / ₦93,600', () => {
  const hotel = buildHotel();
  const ledger: LedgerEntry[] = [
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

  const sf6qlw: Reservation = {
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
    totalAmount: 263600,
    paidAmount: 160000,
    ledgerBalance: 93600,
  } as unknown as Reservation;

  const summary = runSummary({ hotel, reservation: sf6qlw, ledger });
  assert.equal(summary.unpostedBookedStay.unpostedNights.length, 0);
  assert.equal(summary.unpostedOverstayNights, 0);
  assert.equal(summary.subtotal, 283300);
  assert.equal(summary.totalRateAdjustments, -19700);
  assert.equal(summary.grandTotal, 263600);
  assert.equal(summary.totalPayments, 160000);
  assert.equal(summary.totalReversals, 10000);
  assert.equal(summary.balance, 93600);
});

test('8. Corporate guest-only vs consolidated folio scoping & checked-out stay isolation', () => {
  const hotel = buildHotel();
  const baseCheckIn = format(now, 'yyyy-MM-dd');
  const checkOut = format(addDays(now, 3), 'yyyy-MM-dd');

  const corpRes: Reservation = {
    id: 'res-corp-1',
    hotelId: hotel.id,
    guestId: 'guest-corp',
    guestName: 'Corp Guest',
    corporateId: 'corp-acme',
    roomId: 'r-211',
    roomNumber: '211',
    checkIn: baseCheckIn,
    checkOut,
    nights: 3,
    status: 'checked_in',
    originalNightlyRate: 100000,
    nightlyRate: 100000,
    totalAmount: 300000,
  } as unknown as Reservation;

  const corpLedger: LedgerEntry[] = [
    {
      id: 'c-n1',
      hotelId: hotel.id,
      reservationId: corpRes.id,
      guestId: 'guest-corp',
      corporateId: 'corp-acme',
      type: 'debit',
      category: 'room',
      chargeType: 'room_rate',
      referenceId: `${corpRes.id}_NIGHT_1`,
      amount: 100000,
      description: 'Room Charge Night 1',
      timestamp: `${baseCheckIn}T14:00:00.000Z`,
    } as LedgerEntry,
    {
      id: 'c-fb',
      hotelId: hotel.id,
      reservationId: corpRes.id,
      guestId: 'guest-corp',
      type: 'debit',
      category: 'F & B',
      amount: 12000,
      description: 'Personal Bar Charge',
      timestamp: `${baseCheckIn}T18:00:00.000Z`,
    } as LedgerEntry,
  ];

  // Guest personal receipt must NOT inject unposted company-billed room nights
  const guestFolioSummary = runSummary({
    hotel,
    reservation: corpRes,
    ledger: corpLedger,
    folioType: 'guest',
  });
  assert.equal(guestFolioSummary.unpostedBookedStay.unpostedNights.length, 0);
  assert.equal(guestFolioSummary.unpostedRoomBase, 0);
  assert.equal(guestFolioSummary.grandTotal, 12000);
  assert.equal(guestFolioSummary.balance, 12000);

  // Consolidated ('all') includes Night 1 + Night 2 & 3 unposted + Personal Bar = 312,000
  const allFolioSummary = runSummary({
    hotel,
    reservation: corpRes,
    ledger: corpLedger,
    folioType: 'all',
  });
  assert.equal(allFolioSummary.unpostedBookedStay.unpostedNights.length, 2);
  assert.equal(allFolioSummary.grandTotal, 312000);

  // Checked-out stay with posted room charges strictly uses posted room ledger (no future unposted nights)
  const checkedOutRes: Reservation = {
    ...corpRes,
    corporateId: undefined,
    status: 'checked_out',
  };
  const checkedOutUnposted = computeReceiptUnpostedBookedNights({
    reservation: checkedOutRes,
    hotel,
    reconciledEntries: [corpLedger[0]],
  });
  assert.equal(checkedOutUnposted.unpostedNights.length, 0);
  assert.equal(isBookedRoomChargeLedgerEntry(corpLedger[0], corpRes.id), true);
});

console.log(`\nAll ${passed} Receipt Stay Extension & Completeness tests passed!`);
