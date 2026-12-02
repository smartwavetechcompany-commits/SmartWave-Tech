/**
 * PRESENTATION-ONLY, READ-ONLY Room Transfer Lookup & Formatting for F&B Orders & Dockets.
 *
 * STRICT GUARANTEES:
 * - Purely read-only: NEVER mutates kitchen_orders, reservations, ledger, activityLogs, or rooms.
 * - NEVER alters any price, total, tax, balance, status, or posting target.
 * - Strict reservation-link rule: ONLY matches transfers via explicit `reservationId`.
 *   If an order has no `reservationId` (room-number-only order), returns `null` rather than
 *   guessing from `roomNumber` strings.
 */

import {
  isRoomTransferLedgerEntry,
  parseRoomTransferDescription,
  RoomTransferActivityLogItem,
} from './receiptRoomTransferPresentation';

export interface FnbTransferHop {
  fromRoom: string;
  toRoom: string;
  timestampMs: number;
  timestampRaw?: any;
  source: 'activityLog' | 'ledger';
}

export interface FnbOrderTransferInfo {
  reservationId: string;
  originalRoomNumber: string;
  currentRoomNumber: string;
  roomPath: string[];
  shortRoute: string;
  asciiRoute: string;
  transferCount: number;
  latestTransferTimestamp?: any;
  formattedLatestTimestamp?: string;
  isOrderOnFormerRoom: boolean;
  isPreTransferOrder: boolean;
  badgeText: string;
  detailText: string;
  docketLine: string;
  docketSubLine?: string;
}

export interface FnbTransferLookupContext {
  reservations?: Array<Record<string, any>>;
  activityLogs?: RoomTransferActivityLogItem[];
  ledgerEntries?: Array<Record<string, any>>;
}

function normalizeRoom(room?: string | null): string {
  return String(room || '').trim().toLowerCase();
}

function toDateSafe(ts: any): Date | null {
  if (!ts) return null;
  if (ts instanceof Date) return isNaN(ts.getTime()) ? null : ts;
  if (typeof ts === 'object') {
    if (typeof ts.toDate === 'function') {
      const d = ts.toDate();
      return d instanceof Date && !isNaN(d.getTime()) ? d : null;
    }
    if (typeof ts.seconds === 'number') {
      const d = new Date(ts.seconds * 1000);
      return isNaN(d.getTime()) ? null : d;
    }
    if (typeof ts._seconds === 'number') {
      const d = new Date(ts._seconds * 1000);
      return isNaN(d.getTime()) ? null : d;
    }
  }
  if (typeof ts === 'string' || typeof ts === 'number') {
    const d = new Date(ts);
    return isNaN(d.getTime()) ? null : d;
  }
  return null;
}

function formatShortTransferTimestamp(ts: any): string | undefined {
  const d = toDateSafe(ts);
  if (!d) return undefined;
  try {
    return d.toLocaleString(undefined, {
      month: 'short',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
    });
  } catch {
    return d.toISOString();
  }
}

function parseRoomsFromActivityLog(log: RoomTransferActivityLogItem): {
  fromRoom?: string;
  toRoom?: string;
} {
  const oldRoom = log.oldValue?.roomNumber ? String(log.oldValue.roomNumber).trim() : '';
  const newRoom = log.newValue?.roomNumber ? String(log.newValue.roomNumber).trim() : '';
  if (oldRoom && newRoom && normalizeRoom(oldRoom) !== normalizeRoom(newRoom)) {
    return { fromRoom: oldRoom, toRoom: newRoom };
  }

  if (typeof log.details === 'string' && log.details.trim()) {
    const m = log.details.match(
      /(?:moved|transferred)\s+from\s+Room\s+([a-zA-Z0-9-]+)(?:\s*\(.*?\))?\s+to\s+Room\s+([a-zA-Z0-9-]+)/i
    );
    if (m) {
      const from = m[1].trim();
      const to = m[2].trim();
      if (from && to && normalizeRoom(from) !== normalizeRoom(to)) {
        return { fromRoom: from, toRoom: to };
      }
    }
  }

  return {};
}

/**
 * Extracts chronological transfer hops strictly for a given `reservationId` from
 * existing `activityLogs` (`ROOM_CHANGED` / `ROOM_TRANSFER`) and `ledger` room-transfer entries.
 */
export function extractReservationTransferHops(
  reservationId: string,
  context: FnbTransferLookupContext
): FnbTransferHop[] {
  if (!reservationId) return [];

  const hops: FnbTransferHop[] = [];
  const logs = Array.isArray(context.activityLogs) ? context.activityLogs : [];
  const ledger = Array.isArray(context.ledgerEntries) ? context.ledgerEntries : [];

  for (const log of logs) {
    if (!log) continue;
    const act = String(log.action || '').toUpperCase();
    if (act !== 'ROOM_CHANGED' && act !== 'ROOM_TRANSFER') continue;
    const logResId = log.reservationId || log.targetId;
    if (logResId !== reservationId) continue;

    const { fromRoom, toRoom } = parseRoomsFromActivityLog(log);
    if (!fromRoom || !toRoom) continue;

    const tsDate = toDateSafe(log.timestamp);
    hops.push({
      fromRoom,
      toRoom,
      timestampMs: tsDate ? tsDate.getTime() : 0,
      timestampRaw: log.timestamp,
      source: 'activityLog',
    });
  }

  for (const entry of ledger) {
    if (!entry || entry.reservationId !== reservationId) continue;
    if (!isRoomTransferLedgerEntry(entry)) continue;

    const parsed = parseRoomTransferDescription(entry.description);
    if (!parsed) continue;

    const tsDate = toDateSafe(entry.timestamp);
    const tsMs = tsDate ? tsDate.getTime() : 0;

    // Deduplicate against matching activity log hop within 90 seconds
    const isDuplicate = hops.some(
      h =>
        normalizeRoom(h.fromRoom) === normalizeRoom(parsed.fromRoom) &&
        normalizeRoom(h.toRoom) === normalizeRoom(parsed.toRoom) &&
        (h.timestampMs === 0 || tsMs === 0 || Math.abs(h.timestampMs - tsMs) <= 90_000)
    );
    if (isDuplicate) continue;

    hops.push({
      fromRoom: parsed.fromRoom,
      toRoom: parsed.toRoom,
      timestampMs: tsMs,
      timestampRaw: entry.timestamp,
      source: 'ledger',
    });
  }

  hops.sort((a, b) => a.timestampMs - b.timestampMs);
  return hops;
}

/**
 * Resolves presentation-only transfer info for a reservation (or an F&B order strictly via `order.reservationId`).
 * Returns `null` if `reservationId` is missing or the reservation has never transferred rooms.
 */
export function getTransferInfoForReservation(
  params: {
    reservationId?: string | null;
    orderRoomNumber?: string | null;
    orderTimestamp?: any;
  },
  context: FnbTransferLookupContext
): FnbOrderTransferInfo | null {
  const reservationId = params.reservationId ? String(params.reservationId).trim() : '';
  if (!reservationId) return null;

  const hops = extractReservationTransferHops(reservationId, context);
  if (hops.length === 0) return null;

  const linkedRes = (context.reservations || []).find(r => r && r.id === reservationId);
  const originalRoomNumber = hops[0].fromRoom;
  const lastHop = hops[hops.length - 1];
  const currentRoomNumber =
    (linkedRes?.roomNumber && String(linkedRes.roomNumber).trim()) || lastHop.toRoom;

  // Build deduplicated room chain (e.g. ["209", "211", "305"])
  const roomPath: string[] = [];
  for (const hop of hops) {
    if (roomPath.length === 0) {
      roomPath.push(hop.fromRoom);
    } else if (normalizeRoom(roomPath[roomPath.length - 1]) !== normalizeRoom(hop.fromRoom)) {
      roomPath.push(hop.fromRoom);
    }
    if (normalizeRoom(roomPath[roomPath.length - 1]) !== normalizeRoom(hop.toRoom)) {
      roomPath.push(hop.toRoom);
    }
  }
  if (normalizeRoom(roomPath[roomPath.length - 1]) !== normalizeRoom(currentRoomNumber)) {
    roomPath.push(currentRoomNumber);
  }

  const shortRoute = roomPath.join(' → ');
  const asciiRoute = roomPath.join(' -> ');
  const formattedLatestTimestamp = formatShortTransferTimestamp(lastHop.timestampRaw);

  const orderRoomClean = params.orderRoomNumber ? String(params.orderRoomNumber).trim() : '';
  const isRoomOrder = Boolean(orderRoomClean && orderRoomClean !== 'Walk-in');
  const isOrderOnFormerRoom =
    isRoomOrder && normalizeRoom(orderRoomClean) !== normalizeRoom(currentRoomNumber);

  const orderDate = toDateSafe(params.orderTimestamp);
  const transferDate = toDateSafe(lastHop.timestampRaw);
  const isPreTransferOrder =
    isOrderOnFormerRoom ||
    Boolean(orderDate && transferDate && orderDate.getTime() < transferDate.getTime());

  const badgeText =
    hops.length > 1
      ? `Guest Transferred (${shortRoute})`
      : `Guest Transferred: ${originalRoomNumber} → ${currentRoomNumber}`;

  const detailText = isOrderOnFormerRoom
    ? `Order placed on Room ${orderRoomClean}; guest currently in Room ${currentRoomNumber}${formattedLatestTimestamp ? ` (transferred ${formattedLatestTimestamp})` : ''}.`
    : `Originally Room ${originalRoomNumber} → Currently Room ${currentRoomNumber}${formattedLatestTimestamp ? ` (transferred ${formattedLatestTimestamp})` : ''}.`;

  const docketLine = `GUEST TRANSFERRED: Room ${asciiRoute}`;
  const docketSubLine = isOrderOnFormerRoom
    ? `Order on former Rm ${orderRoomClean}; now Rm ${currentRoomNumber}${formattedLatestTimestamp ? ` (${formattedLatestTimestamp})` : ''}`
    : formattedLatestTimestamp
      ? `Transferred ${formattedLatestTimestamp}`
      : undefined;

  return {
    reservationId,
    originalRoomNumber,
    currentRoomNumber,
    roomPath,
    shortRoute,
    asciiRoute,
    transferCount: hops.length,
    latestTransferTimestamp: lastHop.timestampRaw,
    formattedLatestTimestamp,
    isOrderOnFormerRoom,
    isPreTransferOrder,
    badgeText,
    detailText,
    docketLine,
    docketSubLine,
  };
}

/**
 * Identifies room-based F&B orders that lack `reservationId` (cannot safely verify transfer status
 * without guessing from room number string alone).
 */
export function findRoomNumberOnlyOrders<T extends { id: string; roomNumber?: string; reservationId?: string }>(
  orders: T[]
): T[] {
  return (orders || []).filter(
    o => o && o.roomNumber && o.roomNumber !== 'Walk-in' && !o.reservationId
  );
}
