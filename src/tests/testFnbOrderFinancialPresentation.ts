import assert from 'node:assert';
import { resolveOrderFinancialPresentation } from '../utils/fnbOrderFinancialPresentation';
import type { KitchenOrder, Reservation } from '../types';

function makeOrder(overrides: Partial<KitchenOrder>): KitchenOrder {
  return {
    id: 'order_1',
    hotelId: 'hotel_1',
    roomNumber: '205',
    guestName: 'Francis Royce',
    items: '1x Beans, 1x rice',
    price: 30000,
    totalAmount: 30000,
    category: 'food',
    status: 'delivered',
    timestamp: '2026-12-02T16:41:31.000Z',
    ...overrides,
  } as KitchenOrder;
}

function makeReservation(overrides: Partial<Reservation>): Reservation {
  return {
    id: 'res_205',
    hotelId: 'hotel_1',
    guestId: 'guest_1',
    guestName: 'Francis Royce',
    guestEmail: 'francis@example.com',
    roomId: 'room_205',
    roomNumber: '205',
    checkIn: '2026-12-02',
    checkOut: '2026-12-03',
    nights: 1,
    totalAmount: 273700,
    paidAmount: 253700,
    ledgerBalance: 0,
    status: 'checked_in',
    ...overrides,
  } as Reservation;
}

function runTests() {
  console.log('Running F&B Order Financial Presentation & Reporting Tests...\n');

  // 1. Exact FB-20261202-6795 case (10k outlet deposit + 10k initial room settled at Front Desk + 10k Add More Items to room settled on folio)
  const fb6795Order = makeOrder({
    billNumber: 'FB-20261202-6795',
    totalAmount: 30000,
    price: 30000,
    roomNumber: '205',
    reservationId: 'res_205',
    roomChargedAmount: 10000,
    directPaidAmount: 10000,
    financialStatus: 'paid',
    payments: [
      { amount: 10000, method: 'deposit', settlementSource: 'F&B Outlet' },
      { amount: 10000, method: 'room' },
      { amount: 10000, method: 'deposit', settlementSource: 'Front Desk' },
    ],
  });
  const res205Settled = makeReservation({ id: 'res_205', roomNumber: '205', ledgerBalance: 0 });
  const r1 = resolveOrderFinancialPresentation(fb6795Order, [res205Settled]);

  assert.strictEqual(r1.orderTotal, 30000, 'Order total should be 30,000');
  assert.strictEqual(r1.directPaid, 10000, 'Outlet direct paid should ONLY count outlet payments (10,000), not Front Desk settlement');
  assert.strictEqual(r1.deposit, 10000, 'Outlet Deposit should be recorded as 10,000');
  assert.strictEqual(r1.roomCharged, 20000, 'Reconciled roomCharged should include initial 10k + Add More Items 10k = 20,000');
  assert.strictEqual(r1.frontDeskSettled, 20000, 'Front Desk settled should reconcile to 20,000');
  assert.strictEqual(r1.folioAdjustmentSettled, 10000, 'Folio adjustment settled line should be 10,000 so receipt lines sum to 30,000');
  assert.strictEqual(r1.roomPendingOnFolio, 0, 'Nothing should remain pending on folio');
  assert.strictEqual(r1.totalPaidOrSettled, 30000, 'Total Paid / Settled should equal 30,000');
  assert.strictEqual(r1.balanceDue, 0, 'Balance Due should be 0');
  assert.strictEqual(r1.isCompletelySettled, true, 'Order should be Completely Settled');
  assert.strictEqual(r1.directPaid + r1.roomCharged, r1.orderTotal, 'Direct + Room must equal Grand Total (no double-counting)');
  console.log('✓ Test 1 passed: FB-20261202-6795 reconciles cleanly to ₦30,000 (₦10k Outlet Deposit + ₦20k Room Settled via Front Desk)');

  // 2. Split order WITHOUT Add More Items (10k outlet deposit + 10k Front Desk settled = 20k) — ZERO double-counting
  const splitOrder = makeOrder({
    totalAmount: 20000,
    price: 20000,
    roomNumber: '205',
    reservationId: 'res_205',
    roomChargedAmount: 10000,
    directPaidAmount: 10000,
    financialStatus: 'paid',
    payments: [
      { amount: 10000, method: 'deposit', settlementSource: 'F&B Outlet' },
      { amount: 10000, method: 'room' },
      { amount: 10000, method: 'cash', settlementSource: 'Front Desk' },
    ],
  });
  const r2 = resolveOrderFinancialPresentation(splitOrder, [res205Settled]);

  assert.strictEqual(r2.directPaid, 10000, 'Direct paid should remain 10,000 without Front Desk overlap');
  assert.strictEqual(r2.roomCharged, 10000, 'Room charged should be 10,000');
  assert.strictEqual(r2.frontDeskSettled, 10000, 'Front Desk settled should be 10,000');
  assert.strictEqual(r2.folioAdjustmentSettled, 0, 'No extra folio adjustment line needed when recorded Front Desk matches roomCharged');
  assert.strictEqual(r2.totalPaidOrSettled, 20000, 'Total Paid / Settled should be 20,000');
  assert.strictEqual(r2.balanceDue, 0, 'Balance Due should be 0');
  assert.strictEqual(r2.isCompletelySettled, true, 'Order should be completely settled');
  console.log('✓ Test 2 passed: Split order without Add More Items has zero double-counting');

  // 3. Split order still pending on room folio (res.ledgerBalance = 50,000, financialStatus = 'partially_settled')
  const pendingFolioOrder = makeOrder({
    totalAmount: 25000,
    price: 25000,
    roomNumber: '205',
    reservationId: 'res_pending',
    roomChargedAmount: 15000,
    directPaidAmount: 10000,
    financialStatus: 'partially_settled',
    payments: [
      { amount: 10000, method: 'card', settlementSource: 'F&B Outlet' },
      { amount: 15000, method: 'room' },
    ],
  });
  const resPending = makeReservation({ id: 'res_pending', roomNumber: '205', ledgerBalance: 50000 });
  const r3 = resolveOrderFinancialPresentation(pendingFolioOrder, [resPending]);

  assert.strictEqual(r3.directPaid, 10000);
  assert.strictEqual(r3.card, 10000);
  assert.strictEqual(r3.roomCharged, 15000);
  assert.strictEqual(r3.frontDeskSettled, 0, 'Pending room charge should have 0 Front Desk settled');
  assert.strictEqual(r3.roomPendingOnFolio, 15000, '15,000 should remain pending on folio');
  assert.strictEqual(r3.balanceDue, 15000, 'Balance due should be 15,000');
  assert.strictEqual(r3.isCompletelySettled, false, 'Order should NOT be marked completely settled');
  console.log('✓ Test 3 passed: Split order pending on room folio keeps ₦15,000 pending balance');

  // 4. Pure Walk-in / outlet Deposit payment only (10,000)
  const walkinDepositOrder = makeOrder({
    roomNumber: 'Walk-in',
    reservationId: undefined,
    totalAmount: 10000,
    price: 10000,
    financialStatus: 'paid',
    status: 'delivered',
    payments: [{ amount: 10000, method: 'deposit', settlementSource: 'F&B Outlet' }],
  });
  const r4 = resolveOrderFinancialPresentation(walkinDepositOrder, []);

  assert.strictEqual(r4.deposit, 10000, 'Outlet deposit tender should be counted as 10,000');
  assert.strictEqual(r4.directPaid, 10000, 'Direct paid should be 10,000');
  assert.strictEqual(r4.roomCharged, 0, 'Walk-in deposit order must have 0 roomCharged');
  assert.strictEqual(r4.totalPaidOrSettled, 10000);
  assert.strictEqual(r4.balanceDue, 0);
  assert.strictEqual(r4.isCompletelySettled, true);
  console.log('✓ Test 4 passed: Pure outlet Deposit payment counted in tender breakdown with 0 room charge');

  // 5. Unposted pending order assigned a room number without room-charge linkage (e.g. direct payment order not yet paid)
  const unpostedRoomOrder = makeOrder({
    roomNumber: '205',
    reservationId: 'res_205',
    totalAmount: 18000,
    price: 18000,
    roomChargedAmount: 0,
    financialStatus: 'unpaid',
    status: 'pending',
    paymentMethod: undefined,
    ledgerEntryId: undefined,
    payments: [],
  });
  const r5 = resolveOrderFinancialPresentation(unpostedRoomOrder, [res205Settled]);

  assert.strictEqual(r5.hasRoomLinkage, false, 'Unposted order without room ledger/payment linkage should not auto-assume room charge');
  assert.strictEqual(r5.roomCharged, 0);
  assert.strictEqual(r5.balanceOwingUnposted, 18000);
  assert.strictEqual(r5.balanceDue, 18000);
  assert.strictEqual(r5.isCompletelySettled, false);
  console.log('✓ Test 5 passed: Unposted pending order preserves full unpaid balance without room charge assumption');

  console.log('\nAll F&B Order Financial Presentation tests passed!');
}

runTests();
