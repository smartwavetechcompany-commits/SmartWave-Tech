import assert from 'node:assert/strict';
import { computeFolioSummary, formatRoomChargeDisplayLabel } from '../modules/shared/folioSummary';
import {
  extractRoomTransfersForReceipt,
  formatReceiptAccommodationLabel,
  isRoomTransferLedgerEntry,
  type RoomCatalogItem,
  type RoomTypeCatalogItem,
  type RoomTransferActivityLogItem,
} from '../utils/receiptRoomTransferPresentation';

const ROOM_TYPES: RoomTypeCatalogItem[] = [
  { id: 'rt-tranquil', name: 'The Tranquil Room (Double)', basePrice: 141500 },
  { id: 'rt-sojourn', name: 'The Sojourn Room (Double)', basePrice: 121800 },
  { id: 'rt-executive', name: 'Executive Suite', basePrice: 160000 },
];

const ROOMS: RoomCatalogItem[] = [
  { id: 'r-209', roomNumber: '209', type: 'The Tranquil Room (Double)', roomTypeId: 'rt-tranquil', price: 141500 },
  { id: 'r-210', roomNumber: '210', type: 'The Tranquil Room (Double)', roomTypeId: 'rt-tranquil', price: 141500 },
  { id: 'r-103', roomNumber: '103', type: 'The Sojourn Room (Double)', roomTypeId: 'rt-sojourn', price: 121800 },
  { id: 'r-305', roomNumber: '305', type: 'Executive Suite', roomTypeId: 'rt-executive', price: 160000 },
];

let passed = 0;
function test(name: string, fn: () => void) {
  fn();
  passed++;
  console.log(`PASS [${passed}]: ${name}`);
}

// =========================================================================
// TEST 1: Higher-priced to lower-priced room (Exact live PMS Training case)
// =========================================================================
test('1. Higher-priced to lower-priced room (PMS Training: 209 -> 103, -19,700)', () => {
  const reservation = {
    id: 'res-51SVUF',
    guestName: 'PMS Training',
    roomId: 'r-103',
    roomNumber: '103',
    checkIn: '2026-12-01',
    checkOut: '2026-12-02',
    nights: 1,
    originalNightlyRate: 141500,
    nightlyRate: 141500,
    status: 'checked_in',
  };

  const ledger = [
    {
      id: 'l1',
      type: 'debit',
      category: 'room',
      amount: 141500,
      description: 'Room Charge: Room 209 (Night of Dec 01, 2026)',
      timestamp: '2026-12-01T09:39:00.000Z',
    },
    {
      id: 'l2',
      type: 'debit',
      category: 'F & B',
      amount: 10000,
      description: 'Main Restaurant — F&B Charge (Bill #FB-20261201-4044): 1x Rice',
      timestamp: '2026-12-01T10:05:00.000Z',
    },
    {
      id: 'l3',
      type: 'credit',
      category: 'payment',
      amount: 50000,
      description: 'Paid from Guest Account Deposit (Room 209)',
      timestamp: '2026-12-01T10:06:00.000Z',
    },
    {
      id: 'l4',
      type: 'credit',
      category: 'room',
      amount: 19700,
      description: 'Room Transfer: From 209 to 103 (Price Adj: -₦19,700)',
      timestamp: '2026-12-01T10:15:00.000Z',
      referenceCode: '6AIJWUSLJV',
    },
  ];

  const activityLogs: RoomTransferActivityLogItem[] = [
    {
      id: 'act-1',
      action: 'ROOM_CHANGED',
      reservationId: 'res-51SVUF',
      timestamp: '2026-12-01T10:15:01.000Z',
      details:
        'Guest PMS Training moved from Room 209 (The Tranquil Room (Double)) to Room 103 (The Sojourn Room (Double)) (Rate adjustment: -₦19,700)',
      oldValue: { roomId: 'r-209', roomNumber: '209' },
      newValue: { roomId: 'r-103', roomNumber: '103', priceDifference: -19700 },
    },
  ];

  const summary = computeFolioSummary(ledger, { currentRoomNumber: reservation.roomNumber });
  assert.equal(summary.grossTotal, 151500);
  assert.equal(summary.rateAdjustments, -19700);
  assert.equal(summary.netCharges, 131800);
  assert.equal(summary.paymentsReceived, 50000);
  assert.equal(summary.cityLedgerTransfers, 0);
  assert.equal(summary.balanceDue, 81800);

  const transfers = extractRoomTransfersForReceipt({
    ledgerEntries: ledger,
    reservation,
    rooms: ROOMS,
    roomTypes: ROOM_TYPES,
    activityLogs,
  });

  assert.equal(transfers.length, 1);
  assert.equal(transfers[0].originalRoomNumber, '209');
  assert.equal(transfers[0].originalRoomName, 'The Tranquil Room (Double)');
  assert.equal(transfers[0].formerRoomRate, 141500);
  assert.equal(transfers[0].transferredRoomNumber, '103');
  assert.equal(transfers[0].transferredRoomName, 'The Sojourn Room (Double)');
  assert.equal(transfers[0].newRoomRate, 121800);
  assert.equal(transfers[0].signedAdjustment, -19700);
  assert.equal(transfers[0].showAdjustmentLine, true);
  assert.equal(transfers[0].adjustmentLabel, 'Room Rate Adjustment');
  assert.equal(transfers[0].isMultiNight, false);
  assert.equal(transfers[0].rateMismatchNote, undefined);

  const accomLabel = formatReceiptAccommodationLabel(
    ledger[0].description,
    reservation.roomNumber,
    transfers
  );
  assert.equal(
    accomLabel,
    'Accommodation - Night of Dec 01, 2026 (Room 209, transferred to Room 103)'
  );
  // Confirm stored ledger description is completely untouched
  assert.equal(ledger[0].description, 'Room Charge: Room 209 (Night of Dec 01, 2026)');
});

// =========================================================================
// TEST 2: Lower-priced to higher-priced room (Upgrade)
// =========================================================================
test('2. Lower-priced to higher-priced room (Upgrade: 103 -> 209, +19,700)', () => {
  const reservation = {
    id: 'res-upg',
    roomId: 'r-209',
    roomNumber: '209',
    checkIn: '2026-12-01',
    checkOut: '2026-12-02',
    nights: 1,
    originalNightlyRate: 121800,
    status: 'checked_in',
  };

  const ledger = [
    {
      id: 'u1',
      type: 'debit',
      category: 'room',
      amount: 121800,
      description: 'Room Charge: Room 103 (Night of Dec 01, 2026)',
      timestamp: '2026-12-01T09:00:00.000Z',
    },
    {
      id: 'u2',
      type: 'debit',
      category: 'room',
      amount: 19700,
      description: 'Room Transfer: From 103 to 209 (Price Adj: ₦19,700)',
      timestamp: '2026-12-01T11:00:00.000Z',
    },
  ];

  const summary = computeFolioSummary(ledger, { currentRoomNumber: '209' });
  assert.equal(summary.roomCharges, 121800);
  assert.equal(summary.rateAdjustments, 19700);
  assert.equal(summary.netCharges, 141500);
  assert.equal(summary.balanceDue, 141500);

  const transfers = extractRoomTransfersForReceipt({
    ledgerEntries: ledger,
    reservation,
    rooms: ROOMS,
    roomTypes: ROOM_TYPES,
  });

  assert.equal(transfers.length, 1);
  assert.equal(transfers[0].formerRoomRate, 121800);
  assert.equal(transfers[0].newRoomRate, 141500);
  assert.equal(transfers[0].signedAdjustment, 19700);
  assert.equal(transfers[0].showAdjustmentLine, true);
  assert.equal(transfers[0].adjustmentLabel, 'Room Rate Adjustment');
});

// =========================================================================
// TEST 3: Zero price difference (omit adjustment line, show both rooms & rates)
// =========================================================================
test('3. Zero price difference (209 -> 210, same rate 141,500 — omit adjustment line)', () => {
  const reservation = {
    id: 'res-zero',
    roomId: 'r-210',
    roomNumber: '210',
    checkIn: '2026-12-01',
    checkOut: '2026-12-02',
    nights: 1,
    originalNightlyRate: 141500,
    status: 'checked_in',
  };

  const ledger = [
    {
      id: 'z1',
      type: 'debit',
      category: 'room',
      amount: 141500,
      description: 'Room Charge: Room 209 (Night of Dec 01, 2026)',
      timestamp: '2026-12-01T09:00:00.000Z',
    },
    {
      id: 'z2',
      type: 'debit',
      category: 'room',
      amount: 0,
      description: 'Room Transfer: From 209 to 210',
      timestamp: '2026-12-01T11:30:00.000Z',
    },
  ];

  const summary = computeFolioSummary(ledger, { currentRoomNumber: '210' });
  assert.equal(summary.roomCharges, 141500);
  assert.equal(summary.rateAdjustments, 0);
  assert.equal(summary.balanceDue, 141500);

  assert.equal(isRoomTransferLedgerEntry(ledger[1]), true);

  const transfers = extractRoomTransfersForReceipt({
    ledgerEntries: ledger,
    reservation,
    rooms: ROOMS,
    roomTypes: ROOM_TYPES,
  });

  assert.equal(transfers.length, 1);
  assert.equal(transfers[0].originalRoomNumber, '209');
  assert.equal(transfers[0].formerRoomRate, 141500);
  assert.equal(transfers[0].transferredRoomNumber, '210');
  assert.equal(transfers[0].newRoomRate, 141500);
  assert.equal(transfers[0].signedAdjustment, 0);
  assert.equal(transfers[0].showAdjustmentLine, false);
});

// =========================================================================
// TEST 4: Multiple transfers (A -> B -> C in chronological order)
// =========================================================================
test('4. Multiple transfers (209 -> 103 -> 305 in order)', () => {
  const reservation = {
    id: 'res-multi',
    roomId: 'r-305',
    roomNumber: '305',
    checkIn: '2026-12-01',
    checkOut: '2026-12-02',
    nights: 1,
    originalNightlyRate: 141500,
    status: 'checked_in',
  };

  const ledger = [
    {
      id: 'm1',
      type: 'debit',
      category: 'room',
      amount: 141500,
      description: 'Room Charge: Room 209 (Night of Dec 01, 2026)',
      timestamp: '2026-12-01T09:00:00.000Z',
    },
    // Intentionally pass out of order to verify chronological sorting
    {
      id: 'm3',
      type: 'debit',
      category: 'room',
      amount: 38200,
      description: 'Room Transfer: From 103 to 305 (Price Adj: ₦38,200)',
      timestamp: '2026-12-01T14:30:00.000Z',
    },
    {
      id: 'm2',
      type: 'credit',
      category: 'room',
      amount: 19700,
      description: 'Room Transfer: From 209 to 103 (Price Adj: -₦19,700)',
      timestamp: '2026-12-01T10:15:00.000Z',
    },
  ];

  const summary = computeFolioSummary(ledger, { currentRoomNumber: '305' });
  assert.equal(summary.roomCharges, 141500);
  assert.equal(summary.rateAdjustments, 18500);
  assert.equal(summary.balanceDue, 160000);

  const transfers = extractRoomTransfersForReceipt({
    ledgerEntries: ledger,
    reservation,
    rooms: ROOMS,
    roomTypes: ROOM_TYPES,
  });

  assert.equal(transfers.length, 2);
  assert.equal(transfers[0].originalRoomNumber, '209');
  assert.equal(transfers[0].transferredRoomNumber, '103');
  assert.equal(transfers[0].formerRoomRate, 141500);
  assert.equal(transfers[0].newRoomRate, 121800);
  assert.equal(transfers[0].signedAdjustment, -19700);

  assert.equal(transfers[1].originalRoomNumber, '103');
  assert.equal(transfers[1].transferredRoomNumber, '305');
  assert.equal(transfers[1].formerRoomRate, 121800);
  assert.equal(transfers[1].newRoomRate, 160000);
  assert.equal(transfers[1].signedAdjustment, 38200);

  const accomLabel = formatReceiptAccommodationLabel(
    ledger[0].description,
    reservation.roomNumber,
    transfers
  );
  assert.equal(
    accomLabel,
    'Accommodation - Night of Dec 01, 2026 (Room 209, transferred to Room 103 → Room 305)'
  );
});

// =========================================================================
// TEST 5a & 5b: Multi-night stay transferred partway (verified vs unverified)
// =========================================================================
test('5a. Multi-night stay transferred partway (3 nights, transferred on night 2 -> 2 remaining nights verified)', () => {
  const reservation = {
    id: 'res-mn-1',
    roomId: 'r-103',
    roomNumber: '103',
    checkIn: '2026-12-01',
    checkOut: '2026-12-04',
    nights: 3,
    originalNightlyRate: 141500,
    status: 'checked_in',
  };

  const ledger = [
    {
      id: 'mn1',
      type: 'debit',
      category: 'room',
      amount: 141500,
      description: 'Room Charge: Room 209 (Night of Dec 01, 2026)',
      timestamp: '2026-12-01T09:00:00.000Z',
    },
    {
      id: 'mn2',
      type: 'debit',
      category: 'room',
      amount: 141500,
      description: 'Room Charge: Room 209 (Night of Dec 02, 2026)',
      timestamp: '2026-12-02T00:05:00.000Z',
    },
    {
      id: 'mn3',
      type: 'credit',
      category: 'room',
      amount: 39400, // (-19,700 * 2 remaining nights)
      description: 'Room Transfer: From 209 to 103 (Price Adj: -₦39,400)',
      timestamp: '2026-12-02T10:15:00.000Z',
    },
  ];

  const summary = computeFolioSummary(ledger, { currentRoomNumber: '103' });
  assert.equal(summary.roomCharges, 283000);
  assert.equal(summary.rateAdjustments, -39400);
  assert.equal(summary.balanceDue, 243600);

  const transfers = extractRoomTransfersForReceipt({
    ledgerEntries: ledger,
    reservation,
    rooms: ROOMS,
    roomTypes: ROOM_TYPES,
  });

  assert.equal(transfers.length, 1);
  assert.equal(transfers[0].isMultiNight, true);
  assert.equal(transfers[0].remainingNights, 2);
  assert.equal(transfers[0].adjustmentLabel, 'Total Room Rate Adjustment (for 2 nights)');
  assert.equal(transfers[0].formerRoomRate, 141500);
  // Verified configured rate 121,800 — NOT formerRate + adjustment (102,100)!
  assert.equal(transfers[0].newRoomRate, 121800);
  assert.equal(transfers[0].signedAdjustment, -39400);
});

test('5b. Multi-night stay where configured rate cannot be verified & dates missing -> hide new rate & omit night count', () => {
  const reservation = {
    id: 'res-mn-2',
    roomId: 'r-103',
    roomNumber: '103',
    checkIn: '2026-12-01',
    checkOut: '', // Missing check-out date
    nights: 3,
    originalNightlyRate: 141500,
    status: 'checked_in',
  };

  const ledger = [
    {
      id: 'mn2-1',
      type: 'debit',
      category: 'room',
      amount: 141500,
      description: 'Room Charge: Room 209 (Night of Dec 01, 2026)',
      timestamp: '2026-12-01T09:00:00.000Z',
    },
    {
      id: 'mn2-2',
      type: 'credit',
      category: 'room',
      amount: 39400,
      description: 'Room Transfer: From 209 to 103 (Price Adj: -₦39,400)',
      timestamp: '2026-12-02T10:15:00.000Z',
    },
  ];

  const transfers = extractRoomTransfersForReceipt({
    ledgerEntries: ledger,
    reservation,
    rooms: ROOMS,
    roomTypes: ROOM_TYPES,
  });

  assert.equal(transfers.length, 1);
  assert.equal(transfers[0].isMultiNight, true);
  assert.equal(transfers[0].remainingNights, undefined);
  assert.equal(transfers[0].adjustmentLabel, 'Total Room Rate Adjustment for transfer');
  assert.equal(transfers[0].newRoomRate, undefined); // Hidden, never derived as 141,500 - 39,400!
});

// =========================================================================
// TEST 6 & 7: With/without restaurant charges & with/without payments
// =========================================================================
test('6 & 7. Without restaurant charges and without deposit/payments', () => {
  const reservation = {
    id: 'res-nopay',
    roomNumber: '103',
    checkIn: '2026-12-01',
    checkOut: '2026-12-02',
    nights: 1,
    originalNightlyRate: 141500,
    status: 'checked_in',
  };

  const ledger = [
    {
      id: 'np1',
      type: 'debit',
      category: 'room',
      amount: 141500,
      description: 'Room Charge: Room 209 (Night of Dec 01, 2026)',
      timestamp: '2026-12-01T09:00:00.000Z',
    },
    {
      id: 'np2',
      type: 'credit',
      category: 'room',
      amount: 19700,
      description: 'Room Transfer: From 209 to 103 (Price Adj: -₦19,700)',
      timestamp: '2026-12-01T10:15:00.000Z',
    },
  ];

  const summary = computeFolioSummary(ledger, { currentRoomNumber: '103' });
  assert.equal(summary.ancillaryCharges, 0);
  assert.equal(summary.paymentsReceived, 0);
  assert.equal(summary.grossTotal, 141500);
  assert.equal(summary.rateAdjustments, -19700);
  assert.equal(summary.balanceDue, 121800);

  const transfers = extractRoomTransfersForReceipt({
    ledgerEntries: ledger,
    reservation,
    rooms: ROOMS,
    roomTypes: ROOM_TYPES,
  });
  assert.equal(transfers.length, 1);
  assert.equal(transfers[0].newRoomRate, 121800);
});

// =========================================================================
// TEST 8: Ordinary receipt, no transfer (must be 100% identical to before)
// =========================================================================
test('8. Ordinary receipt, no transfer -> returns [] and leaves label unchanged', () => {
  const reservation = {
    id: 'res-normal',
    roomId: 'r-209',
    roomNumber: '209',
    checkIn: '2026-12-01',
    checkOut: '2026-12-02',
    nights: 1,
    originalNightlyRate: 141500,
    status: 'checked_in',
  };

  const ledger = [
    {
      id: 'n1',
      type: 'debit',
      category: 'room',
      amount: 141500,
      description: 'Room Charge: Room 209 (Night of Dec 01, 2026)',
      timestamp: '2026-12-01T09:00:00.000Z',
    },
    {
      id: 'n2',
      type: 'credit',
      category: 'payment',
      amount: 50000,
      description: 'Payment (Cash)',
      timestamp: '2026-12-01T10:00:00.000Z',
    },
  ];

  const transfers = extractRoomTransfersForReceipt({
    ledgerEntries: ledger,
    reservation,
    rooms: ROOMS,
    roomTypes: ROOM_TYPES,
  });
  assert.equal(transfers.length, 0);

  const beforeLabel = formatRoomChargeDisplayLabel(ledger[0].description, reservation.roomNumber);
  const afterLabel = formatReceiptAccommodationLabel(
    ledger[0].description,
    reservation.roomNumber,
    transfers
  );
  assert.equal(afterLabel, beforeLabel);
  assert.equal(afterLabel, 'Room Charge: Room 209 (Night of Dec 01, 2026)');
});

// =========================================================================
// TEST 9: Historical transfer receipt missing rate/room catalog data
// =========================================================================
test('9. Historical transfer missing rate & room catalog data -> hides unavailable rate fields, never guesses or shows 0', () => {
  const reservation = {
    id: 'res-legacy',
    roomNumber: '103',
    checkIn: '2025-05-01',
    checkOut: '2025-05-02',
    nights: 1,
    status: 'checked_out',
  };

  const ledger = [
    {
      id: 'leg1',
      type: 'credit',
      category: 'room',
      amount: 19700,
      description: 'Room Transfer: From 209 to 103 (Price Adj: -₦19,700)',
      timestamp: '2025-05-01T10:15:00.000Z',
    },
  ];

  const transfers = extractRoomTransfersForReceipt({
    ledgerEntries: ledger,
    reservation,
    rooms: [], // Missing catalog
    roomTypes: [],
    activityLogs: [],
  });

  assert.equal(transfers.length, 1);
  assert.equal(transfers[0].originalRoomNumber, '209');
  assert.equal(transfers[0].originalRoomName, undefined);
  assert.equal(transfers[0].formerRoomRate, undefined);
  assert.equal(transfers[0].transferredRoomNumber, '103');
  assert.equal(transfers[0].transferredRoomName, undefined);
  assert.equal(transfers[0].newRoomRate, undefined);
  assert.equal(transfers[0].signedAdjustment, -19700);
  assert.equal(transfers[0].showAdjustmentLine, true);
});

// =========================================================================
// TEST 9b: Single-night catalog mismatch -> displays ledger-derived rate & reports mismatch
// =========================================================================
test('9b. Single-night ledger-derived rate vs configured catalog mismatch -> shows ledger-derived rate & reports note', () => {
  const reservation = {
    id: 'res-mismatch',
    roomNumber: '103',
    checkIn: '2026-12-01',
    checkOut: '2026-12-02',
    nights: 1,
    originalNightlyRate: 141500,
    status: 'checked_in',
  };

  const ledger = [
    {
      id: 'mm1',
      type: 'debit',
      category: 'room',
      amount: 141500,
      description: 'Room Charge: Room 209 (Night of Dec 01, 2026)',
      timestamp: '2026-12-01T09:00:00.000Z',
    },
    {
      id: 'mm2',
      type: 'credit',
      category: 'room',
      amount: 15000, // Ledger-derived new rate = 126,500 vs catalog 121,800
      description: 'Room Transfer: From 209 to 103 (Price Adj: -₦15,000)',
      timestamp: '2026-12-01T10:15:00.000Z',
    },
  ];

  const transfers = extractRoomTransfersForReceipt({
    ledgerEntries: ledger,
    reservation,
    rooms: ROOMS,
    roomTypes: ROOM_TYPES,
  });

  assert.equal(transfers.length, 1);
  assert.equal(transfers[0].newRoomRate, 126500);
  assert.ok(transfers[0].rateMismatchNote && transfers[0].rateMismatchNote.includes('121,800'));
});

console.log(`\nALL ${passed} RECEIPT ROOM TRANSFER PRESENTATION TESTS PASSED!`);
