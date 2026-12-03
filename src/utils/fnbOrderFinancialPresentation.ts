/**
 * PRESENTATION-ONLY, READ-ONLY Financial Breakdown & Reconciliation for F&B Orders,
 * Order Cards, 80mm Dockets (Direct Receipt & Room Voucher), and F&B Reporting.
 *
 * STRICT GUARANTEES:
 * - Purely read-only: NEVER mutates kitchen_orders, reservations, ledger, finance, or guests.
 * - NEVER changes any business logic, posting target, price, tax, or stored balance.
 * - Eliminates double-counting between "Amount Paid" and "Charged to Room", accounts for
 *   outlet Deposit payments in tender reports, and reconciles additional room-charged items
 *   (e.g. Add More Items) with the linked reservation's Front Desk settlement state so every
 *   receipt and report balances cleanly to Grand Total.
 */

import type { KitchenOrder, Reservation } from '../types';

export interface OrderPaymentRecord {
  amount: number;
  method: string;
  settlementSource?: 'Front Desk' | 'F&B Outlet' | string;
  date?: string;
  reference?: string;
  processedBy?: {
    uid?: string;
    name?: string;
    role?: string;
  };
}

export interface ResolvedOrderFinancialPresentation {
  orderTotal: number;
  cash: number;
  card: number;
  transfer: number;
  deposit: number;
  otherOutlet: number;
  directPaid: number;
  outletPayments: OrderPaymentRecord[];
  frontDeskPayments: OrderPaymentRecord[];
  recordedFrontDeskSettled: number;
  roomCharged: number;
  frontDeskSettled: number;
  folioAdjustmentSettled: number;
  roomPendingOnFolio: number;
  totalPaidOrSettled: number;
  balanceOwingUnposted: number;
  balanceDue: number;
  weOweGuest: number;
  isCompletelySettled: boolean;
  hasRoomLinkage: boolean;
  linkedReservation?: Reservation;
}

export function isFrontDeskOrderPayment(p: any): boolean {
  if (!p) return false;
  if (p.method === 'room') return false;
  return (
    p.settlementSource === 'Front Desk' ||
    (typeof p.reference === 'string' &&
      (p.reference.includes('Front Desk') || p.reference.includes('Corporate')))
  );
}

function normalizeRoom(room?: string | null): string {
  return String(room || '').trim().toLowerCase();
}

function findLinkedReservation(
  order: KitchenOrder,
  reservations: Reservation[]
): Reservation | undefined {
  if (!Array.isArray(reservations) || reservations.length === 0) return undefined;

  if (order.reservationId) {
    const byId = reservations.find(r => r && r.id === order.reservationId);
    if (byId) return byId;
  }

  const orderRoom = normalizeRoom(order.roomNumber);
  if (!orderRoom || orderRoom === 'walk-in') return undefined;

  const nonCancelled = reservations.filter(
    r => r && r.status !== 'cancelled' && r.status !== 'no_show'
  );

  if (order.guestId) {
    const byGuestAndRoom = nonCancelled.find(
      r => r.guestId === order.guestId && normalizeRoom(r.roomNumber) === orderRoom
    );
    if (byGuestAndRoom) return byGuestAndRoom;
  }

  const activeByRoom = nonCancelled.find(
    r => normalizeRoom(r.roomNumber) === orderRoom && r.status === 'checked_in'
  );
  if (activeByRoom) return activeByRoom;

  return nonCancelled.find(r => normalizeRoom(r.roomNumber) === orderRoom);
}

export function resolveOrderFinancialPresentation(
  order: KitchenOrder,
  reservations: Reservation[] = []
): ResolvedOrderFinancialPresentation {
  const orderTotal = Math.max(0, Number((order.totalAmount ?? order.price ?? 0).toFixed(2)));

  let paymentsList: OrderPaymentRecord[] = [];
  if (Array.isArray(order.payments) && order.payments.length > 0) {
    paymentsList = order.payments;
  } else if (order.paidAmount !== undefined && order.paidAmount > 0) {
    paymentsList = [
      {
        amount: order.paidAmount,
        method: order.paymentMethod || 'cash',
        settlementSource: (order as any).settlementSource,
      },
    ];
    if (order.paymentMethod === 'room' && order.paidAmount < orderTotal) {
      paymentsList.push({
        amount: Number((orderTotal - order.paidAmount).toFixed(2)),
        method: 'room',
      });
    }
  } else if (order.paymentMethod) {
    paymentsList = [
      {
        amount: orderTotal,
        method: order.paymentMethod,
        settlementSource: (order as any).settlementSource,
      },
    ];
  }

  const outletPayments = paymentsList.filter(
    p => p && p.method !== 'room' && !isFrontDeskOrderPayment(p) && (Number(p.amount) || 0) > 0
  );
  const frontDeskPayments = paymentsList.filter(
    p => p && isFrontDeskOrderPayment(p) && (Number(p.amount) || 0) > 0
  );

  let cash = outletPayments
    .filter(p => p.method === 'cash')
    .reduce((s, p) => s + (Number(p.amount) || 0), 0);
  let card = outletPayments
    .filter(p => p.method === 'card')
    .reduce((s, p) => s + (Number(p.amount) || 0), 0);
  let transfer = outletPayments
    .filter(p => p.method === 'transfer')
    .reduce((s, p) => s + (Number(p.amount) || 0), 0);
  let deposit = outletPayments
    .filter(p => p.method === 'deposit')
    .reduce((s, p) => s + (Number(p.amount) || 0), 0);
  let otherOutlet = outletPayments
    .filter(
      p =>
        p.method !== 'cash' &&
        p.method !== 'card' &&
        p.method !== 'transfer' &&
        p.method !== 'deposit'
    )
    .reduce((s, p) => s + (Number(p.amount) || 0), 0);

  const outletSum = cash + card + transfer + deposit + otherOutlet;
  const recordedFrontDeskSettled = Number(
    frontDeskPayments.reduce((s, p) => s + (Number(p.amount) || 0), 0).toFixed(2)
  );
  const roomFromArray = Number(
    paymentsList
      .filter(p => p && p.method === 'room')
      .reduce((s, p) => s + (Number(p.amount) || 0), 0)
      .toFixed(2)
  );

  let directPaid = 0;
  if (paymentsList.length > 0) {
    directPaid = outletSum;
  } else if (order.directPaidAmount !== undefined) {
    directPaid = Number(order.directPaidAmount) || 0;
    if (directPaid > 0) {
      const m = order.paymentMethod === 'room' ? 'cash' : order.paymentMethod || 'cash';
      if (m === 'cash') cash = directPaid;
      else if (m === 'card') card = directPaid;
      else if (m === 'transfer') transfer = directPaid;
      else if (m === 'deposit') deposit = directPaid;
      else otherOutlet = directPaid;
    }
  } else if (
    order.paidAmount !== undefined &&
    order.paidAmount > 0 &&
    order.paymentMethod !== 'room' &&
    recordedFrontDeskSettled === 0 &&
    order.financialStatus !== 'posted_to_room'
  ) {
    directPaid = Number(order.paidAmount) || 0;
    const m = order.paymentMethod || 'cash';
    if (m === 'cash') cash = directPaid;
    else if (m === 'card') card = directPaid;
    else if (m === 'transfer') transfer = directPaid;
    else if (m === 'deposit') deposit = directPaid;
    else otherOutlet = directPaid;
  } else if (
    order.roomChargedAmount === undefined &&
    recordedFrontDeskSettled === 0 &&
    order.status === 'paid' &&
    order.paymentMethod !== 'room'
  ) {
    directPaid = orderTotal;
    const m = order.paymentMethod || 'cash';
    if (m === 'cash') cash = directPaid;
    else if (m === 'card') card = directPaid;
    else if (m === 'transfer') transfer = directPaid;
    else if (m === 'deposit') deposit = directPaid;
    else otherOutlet = directPaid;
  }
  directPaid = Number(directPaid.toFixed(2));

  const legacyIsRoomOrder =
    paymentsList.length === 0 &&
    order.roomChargedAmount === undefined &&
    (order.paymentMethod === 'room' || order.financialStatus === 'posted_to_room');

  const rawRoomCharged =
    order.roomChargedAmount !== undefined
      ? Number(order.roomChargedAmount) || 0
      : paymentsList.length > 0
      ? roomFromArray
      : legacyIsRoomOrder
      ? Math.max(0, orderTotal - directPaid)
      : 0;

  const isRoomOrder = Boolean(
    order.roomNumber && String(order.roomNumber).trim() !== '' && order.roomNumber !== 'Walk-in'
  );
  const hasRoomLinkage = Boolean(
    isRoomOrder &&
      (rawRoomCharged > 0.01 ||
        recordedFrontDeskSettled > 0.01 ||
        roomFromArray > 0.01 ||
        order.financialStatus === 'posted_to_room' ||
        Boolean(order.ledgerEntryId) ||
        order.paymentMethod === 'room')
  );

  // Any remaining portion of a room-linked order not paid at the outlet belongs to the room folio
  // (e.g. when Add More Items increases totalAmount and posts directly to the room ledger).
  const unpaidByOutlet = Math.max(0, Number((orderTotal - directPaid).toFixed(2)));
  const roomCharged = hasRoomLinkage
    ? Number(Math.max(rawRoomCharged, recordedFrontDeskSettled, unpaidByOutlet).toFixed(2))
    : Number(Math.max(rawRoomCharged, recordedFrontDeskSettled).toFixed(2));

  const linkedReservation = hasRoomLinkage
    ? findLinkedReservation(order, reservations)
    : undefined;
  const isOrderMarkedPaid =
    order.financialStatus === 'paid' || order.status === 'paid';
  const isReservationSettled = Boolean(
    linkedReservation && Number(linkedReservation.ledgerBalance ?? 0) <= 0.01
  );

  const frontDeskSettled =
    hasRoomLinkage && (isOrderMarkedPaid || isReservationSettled)
      ? Number(Math.max(recordedFrontDeskSettled, roomCharged).toFixed(2))
      : recordedFrontDeskSettled;

  const folioAdjustmentSettled = Math.max(
    0,
    Number((frontDeskSettled - recordedFrontDeskSettled).toFixed(2))
  );
  const roomPendingOnFolio = Math.max(
    0,
    Number((roomCharged - frontDeskSettled).toFixed(2))
  );
  const totalPaidOrSettled = Math.min(
    orderTotal,
    Number((directPaid + frontDeskSettled).toFixed(2))
  );
  const balanceOwingUnposted = hasRoomLinkage
    ? Math.max(0, Number((orderTotal - directPaid - roomCharged).toFixed(2)))
    : Math.max(0, Number((orderTotal - directPaid - frontDeskSettled).toFixed(2)));
  const balanceDue = Math.max(0, Number((orderTotal - totalPaidOrSettled).toFixed(2)));
  const weOweGuest = Math.max(0, Number((directPaid - orderTotal).toFixed(2)));

  const isCompletelySettled =
    (balanceDue <= 0.01 && weOweGuest <= 0.01) ||
    (isOrderMarkedPaid && roomPendingOnFolio <= 0.01 && balanceOwingUnposted <= 0.01);

  return {
    orderTotal,
    cash: Number(cash.toFixed(2)),
    card: Number(card.toFixed(2)),
    transfer: Number(transfer.toFixed(2)),
    deposit: Number(deposit.toFixed(2)),
    otherOutlet: Number(otherOutlet.toFixed(2)),
    directPaid,
    outletPayments,
    frontDeskPayments,
    recordedFrontDeskSettled,
    roomCharged,
    frontDeskSettled,
    folioAdjustmentSettled,
    roomPendingOnFolio,
    totalPaidOrSettled,
    balanceOwingUnposted,
    balanceDue,
    weOweGuest,
    isCompletelySettled,
    hasRoomLinkage,
    linkedReservation,
  };
}
