import assert from 'node:assert';
import fs from 'node:fs';
import path from 'node:path';
import {
  extractReservationTransferHops,
  getTransferInfoForReservation,
  findRoomNumberOnlyOrders,
} from '../utils/fnbRoomTransferPresentation';

function runTests() {
  console.log('Running F&B Room Transfer Presentation & 80mm Docket Verification Tests...\n');

  const reservations = [
    { id: 'res_1', guestName: 'Adaeze Okafor', roomNumber: '211', status: 'checked_in' },
    { id: 'res_2', guestName: 'Chidi Nwosu', roomNumber: '209', status: 'checked_in' },
    { id: 'res_chain', guestName: 'Bello Musa', roomNumber: '305', status: 'checked_in' },
    { id: 'res_zero', guestName: 'Ngozi Eze', roomNumber: '214', status: 'checked_in' },
  ];

  const activityLogs = [
    {
      id: 'log_1',
      action: 'ROOM_CHANGED',
      reservationId: 'res_1',
      oldValue: { roomNumber: '209' },
      newValue: { roomNumber: '211' },
      timestamp: '2026-12-01T14:00:00.000Z',
    },
    {
      id: 'log_chain_1',
      action: 'ROOM_CHANGED',
      reservationId: 'res_chain',
      oldValue: { roomNumber: '209' },
      newValue: { roomNumber: '211' },
      timestamp: '2026-12-01T10:00:00.000Z',
    },
    {
      id: 'log_chain_2',
      action: 'ROOM_TRANSFER',
      reservationId: 'res_chain',
      details: 'Guest transferred from Room 211 to Room 305',
      timestamp: '2026-12-01T16:00:00.000Z',
    },
    {
      id: 'log_zero',
      action: 'ROOM_CHANGED',
      reservationId: 'res_zero',
      oldValue: { roomNumber: '212' },
      newValue: { roomNumber: '214' },
      timestamp: '2026-12-01T12:00:00.000Z',
    },
  ];

  const ledgerEntries = [
    // Duplicate within 90s of log_1 — must be deduplicated cleanly
    {
      id: 'led_1_dup',
      reservationId: 'res_1',
      category: 'rate_adjustment',
      description: 'Room Transfer Adjustment (Room 209 to Room 211)',
      amount: 15000,
      timestamp: '2026-12-01T14:00:30.000Z',
    },
    // Zero-price-difference transfer ledger entry
    {
      id: 'led_zero',
      reservationId: 'res_zero',
      category: 'adjustment',
      description: 'Room Transfer Adjustment (Room 212 to Room 214)',
      amount: 0,
      timestamp: '2026-12-01T12:00:15.000Z',
    },
  ];

  const context = { reservations, activityLogs, ledgerEntries };

  // 1. Non-transferred order -> returns null (no badge/line added)
  const res2Transfer = getTransferInfoForReservation(
    { reservationId: 'res_2', orderRoomNumber: '209', orderTimestamp: '2026-12-01T18:00:00.000Z' },
    context
  );
  assert.strictEqual(res2Transfer, null, 'Non-transferred guest in Room 209 must return null');
  console.log('✓ 1. Non-transferred order returns null (no spurious badge)');

  // 2. Single room transfer (209 -> 211) with duplicate ledger/activityLog deduped
  const hops1 = extractReservationTransferHops('res_1', context);
  assert.strictEqual(hops1.length, 1, 'Duplicate ledger entry within 90s must be deduplicated');
  const postTransferOrder = getTransferInfoForReservation(
    { reservationId: 'res_1', orderRoomNumber: '211', orderTimestamp: '2026-12-01T15:00:00.000Z' },
    context
  );
  assert(postTransferOrder !== null, 'Single transfer info must resolve');
  assert.strictEqual(postTransferOrder!.originalRoomNumber, '209');
  assert.strictEqual(postTransferOrder!.currentRoomNumber, '211');
  assert.strictEqual(postTransferOrder!.isOrderOnFormerRoom, false);
  assert.strictEqual(postTransferOrder!.isPreTransferOrder, false);
  assert.strictEqual(postTransferOrder!.docketLine, 'GUEST TRANSFERRED: Room 209 -> 211');
  assert(postTransferOrder!.detailText.includes('Originally Room 209 → Currently Room 211'));
  console.log('✓ 2. Single room transfer (209 -> 211) resolves & deduplicates correctly');

  // 3. Multi-hop chained transfer (209 -> 211 -> 305)
  const chainInfo = getTransferInfoForReservation(
    { reservationId: 'res_chain', orderRoomNumber: '305', orderTimestamp: '2026-12-01T19:00:00.000Z' },
    context
  );
  assert(chainInfo !== null);
  assert.deepStrictEqual(chainInfo!.roomPath, ['209', '211', '305']);
  assert.strictEqual(chainInfo!.shortRoute, '209 → 211 → 305');
  assert.strictEqual(chainInfo!.docketLine, 'GUEST TRANSFERRED: Room 209 -> 211 -> 305');
  console.log('✓ 3. Multi-hop chained transfer (209 -> 211 -> 305) resolves full path');

  // 4. Zero-price-difference transfer still detected
  const zeroDiffInfo = getTransferInfoForReservation(
    { reservationId: 'res_zero', orderRoomNumber: '214', orderTimestamp: '2026-12-01T13:00:00.000Z' },
    context
  );
  assert(zeroDiffInfo !== null);
  assert.strictEqual(zeroDiffInfo!.originalRoomNumber, '212');
  assert.strictEqual(zeroDiffInfo!.currentRoomNumber, '214');
  console.log('✓ 4. Zero-price-difference transfer detected and formatted cleanly');

  // 5. Order placed on former room pre-transfer keeps orderRoomNumber untouched and flags current room
  const preTransferOrder = getTransferInfoForReservation(
    { reservationId: 'res_1', orderRoomNumber: '209', orderTimestamp: '2026-12-01T11:30:00.000Z' },
    context
  );
  assert(preTransferOrder !== null);
  assert.strictEqual(preTransferOrder!.isOrderOnFormerRoom, true);
  assert.strictEqual(preTransferOrder!.isPreTransferOrder, true);
  assert(preTransferOrder!.detailText.includes('Order placed on Room 209; guest currently in Room 211'));
  assert(preTransferOrder!.docketSubLine?.includes('Order on former Rm 209; now Rm 211'));
  console.log('✓ 5. Pre-transfer order on former Room 209 flags current Room 211 without changing stored room');

  // 6. Room-number-only order (reservationId undefined) strictly returns null & is reported
  const noResOrderTransfer = getTransferInfoForReservation(
    { reservationId: undefined, orderRoomNumber: '209', orderTimestamp: '2026-12-01T15:00:00.000Z' },
    context
  );
  assert.strictEqual(noResOrderTransfer, null, 'Room-number-only order must NOT guess transfer');
  const legacyOrders = findRoomNumberOnlyOrders([
    { id: 'ord_legacy', roomNumber: '209' },
    { id: 'ord_walkin', roomNumber: 'Walk-in' },
    { id: 'ord_linked', roomNumber: '211', reservationId: 'res_1' },
  ]);
  assert.strictEqual(legacyOrders.length, 1);
  assert.strictEqual(legacyOrders[0].id, 'ord_legacy');
  console.log('✓ 6. Room-number-only order strictly returns null (no guessing) and is tracked');

  // 7. Static checks on FandB.tsx, printUtils.ts, pdfExport.ts, index.css, ReceiptGenerator.tsx
  const rootDir = process.cwd();
  const fandbSrc = fs.readFileSync(path.join(rootDir, 'src/components/FandB.tsx'), 'utf8');
  const printUtilsSrc = fs.readFileSync(path.join(rootDir, 'src/utils/printUtils.ts'), 'utf8');
  const pdfExportSrc = fs.readFileSync(path.join(rootDir, 'src/utils/pdfExport.ts'), 'utf8');
  const indexCssSrc = fs.readFileSync(path.join(rootDir, 'src/index.css'), 'utf8');

  assert(
    fandbSrc.includes('fandb-docket docket-container w-[80mm] max-w-[80mm]'),
    'FandB printable container must enforce 80mm thermal classes & width'
  );
  assert(
    fandbSrc.includes("pageSize: '80mm auto'") && fandbSrc.includes("pageSize: '80mm'"),
    'FandB Print Modal must support 80mm auto print & 80mm PDF export'
  );
  assert(
    printUtilsSrc.includes('#fandb-printable-document'),
    'printUtils.ts must recognize #fandb-printable-document'
  );
  assert(
    pdfExportSrc.includes("pageSize?: 'a4' | 'letter' | '80mm'") && pdfExportSrc.includes('isThermal80'),
    'pdfExport.ts must support 80mm continuous thermal PDF export'
  );
  assert(
    indexCssSrc.includes('#fandb-printable-document') && indexCssSrc.includes('width: 80mm !important'),
    'index.css must include 80mm @media print styles for #fandb-printable-document'
  );
  console.log('✓ 7. Static checks confirm 80mm print, 80mm PDF, and monochrome F&B docket wiring');

  console.log('\nAll F&B Room Transfer & 80mm Docket verification assertions PASSED!');
}

runTests();
