/**
 * PRESENTATION-ONLY, READ-ONLY Room Transfer Presentation Helper for Official Guest Receipts.
 *
 * STRICT GUARANTEES:
 * - Purely read-only: NEVER mutates ledger entries, reservations, rooms, or database records.
 * - NEVER alters any financial calculation, subtotal, tax, payment, or balance due.
 * - Derives transfer display metadata dynamically from existing PMS records:
 *     1. Posted ledger entries (including zero-price-difference transfers)
 *     2. ROOM_CHANGED activity logs (for historical room type names & metadata)
 *     3. Rooms & Room Types catalog (for room names and configured rate cross-check)
 *     4. Reservation stay dates & rate snapshot (read-only)
 * - When no valid room transfer exists, returns an empty array so non-transferred
 *   receipts remain 100% unchanged.
 */

import {
  formatRoomChargeDisplayLabel,
  isRateAdjustmentEntry,
  isValidPostedLedgerEntry,
} from '../modules/shared/folioSummary';

export interface RoomCatalogItem {
  id: string;
  roomNumber?: string;
  name?: string;
  type?: string;
  roomTypeId?: string;
  price?: number;
}

export interface RoomTypeCatalogItem {
  id: string;
  name?: string;
  basePrice?: number;
}

export interface RoomTransferActivityLogItem {
  id?: string;
  action?: string;
  reservationId?: string;
  targetId?: string;
  timestamp?: any;
  details?: string;
  oldValue?: {
    roomId?: string;
    roomNumber?: string;
    [key: string]: any;
  } | null;
  newValue?: {
    roomId?: string;
    roomNumber?: string;
    priceDifference?: number;
    [key: string]: any;
  } | null;
}

export interface RoomTransferDisplayRecord {
  id: string;
  sequence: number;
  originalRoomNumber: string;
  originalRoomName?: string;
  formerRoomRate?: number;
  transferredRoomNumber: string;
  transferredRoomName?: string;
  newRoomRate?: number;
  signedAdjustment: number;
  showAdjustmentLine: boolean;
  adjustmentLabel: string;
  isMultiNight: boolean;
  remainingNights?: number;
  /** Non-empty when a single-night ledger-derived new rate differs from configured catalog rate */
  rateMismatchNote?: string;
  /** Non-empty when a multi-night new nightly rate could not be verified and was therefore hidden */
  unverifiedNewRateNote?: string;
  timestamp?: any;
  referenceCode?: string;
  sourceLedgerEntryId?: string;
}

export interface ExtractRoomTransfersParams {
  ledgerEntries: Array<Record<string, any>>;
  reservation?: Record<string, any> | null;
  rooms?: RoomCatalogItem[];
  roomTypes?: RoomTypeCatalogItem[];
  activityLogs?: RoomTransferActivityLogItem[];
}

function round2(n: number): number {
  const rounded = Number(n.toFixed(2));
  return Math.abs(rounded) < 0.005 ? 0 : rounded;
}

function toSafeStr(val: unknown, fallback = ''): string {
  if (typeof val === 'string') return val;
  if (val && typeof val === 'object') {
    const obj = val as Record<string, unknown>;
    return String(obj.name || obj.text || obj.description || fallback);
  }
  return val === null || val === undefined ? fallback : String(val);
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

/**
 * Parses a YYYY-MM-DD stay date string into a UTC midnight Date object,
 * matching how `transferRoom()` evaluates `new Date(res.checkOut)`.
 */
function parseStayDateUtc(dateVal: any): Date | null {
  if (!dateVal) return null;
  if (typeof dateVal === 'string') {
    const m = dateVal.trim().match(/^(\d{4})-(\d{2})-(\d{2})/);
    if (m) {
      const d = new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3])));
      return isNaN(d.getTime()) ? null : d;
    }
  }
  const parsed = toDateSafe(dateVal);
  if (!parsed) return null;
  return new Date(Date.UTC(parsed.getUTCFullYear(), parsed.getUTCMonth(), parsed.getUTCDate()));
}

/**
 * Parses "Room Transfer: From 209 to 103..." from a ledger description.
 */
export function parseRoomTransferDescription(rawDesc: unknown): {
  fromRoom: string;
  toRoom: string;
} | null {
  const desc = toSafeStr(rawDesc).trim();
  if (!desc) return null;

  const isTransferText =
    /room\s+transfer/i.test(desc) ||
    /moved\s+from\s+room/i.test(desc) ||
    /transferred\s+from\s+room/i.test(desc);
  if (!isTransferText) return null;

  const match = desc.match(
    /from\s+(?:room\s+)?([a-zA-Z0-9-]+)(?:\s*\([^)]*\))?\s+to\s+(?:room\s+)?([a-zA-Z0-9-]+)/i
  );
  if (!match) return null;

  const fromRoom = match[1].trim();
  const toRoom = match[2].trim();
  if (!fromRoom || !toRoom || fromRoom.toLowerCase() === toRoom.toLowerCase()) {
    return null;
  }
  return { fromRoom, toRoom };
}

/**
 * Extracts room names (supporting nested parentheses such as "The Tranquil Room (Double)")
 * from a ROOM_CHANGED activity log details string written by FrontDesk.transferRoom().
 *
 * Example:
 *   "Guest PMS Training moved from Room 209 (The Tranquil Room (Double)) to Room 103 (The Sojourn Room (Double)) (Rate adjustment: -₦19,700)"
 */
function parseRoomNamesFromActivityDetails(details?: string): {
  fromRoom?: string;
  fromName?: string;
  toRoom?: string;
  toName?: string;
} {
  if (!details || typeof details !== 'string') return {};
  const m = details.match(
    /moved\s+from\s+Room\s+([a-zA-Z0-9-]+)\s*\((.+?)\)\s+to\s+Room\s+([a-zA-Z0-9-]+)\s*\((.+?)\)(?:\s*\(Rate adjustment:.*)?$/i
  );
  if (!m) return {};
  const cleanName = (raw: string): string | undefined => {
    const trimmed = raw.trim();
    if (!trimmed || trimmed.toLowerCase() === 'standard') return undefined;
    return trimmed;
  };
  return {
    fromRoom: m[1].trim(),
    fromName: cleanName(m[2]),
    toRoom: m[3].trim(),
    toName: cleanName(m[4]),
  };
}

/**
 * Checks whether a ledger entry represents a room transfer event (including zero-price-difference transfers).
 */
export function isRoomTransferLedgerEntry(entry: Record<string, any> | null | undefined): boolean {
  if (!entry || typeof entry !== 'object') return false;
  if (!isValidPostedLedgerEntry(entry)) return false;

  const cat = toSafeStr(entry.category).toLowerCase().trim();
  if (
    cat === 'payment' ||
    cat === 'corporate_payment' ||
    cat === 'deposit' ||
    cat === 'city_ledger' ||
    cat === 'refund' ||
    cat === 'discount' ||
    cat === 'reversal' ||
    cat === 'tax'
  ) {
    return false;
  }

  const parsed = parseRoomTransferDescription(entry.description);
  if (!parsed) return false;

  // Must be room-transfer related (either room category, adjustment category, or classified rate adjustment)
  return (
    cat === 'room' ||
    cat === 'rate_adjustment' ||
    cat === 'adjustment' ||
    isRateAdjustmentEntry(entry)
  );
}

function normalizeRoomKey(roomNum?: string | null): string {
  return String(roomNum || '').trim().toLowerCase();
}

function lookupCatalogRoomInfo(
  roomNumber: string,
  roomId: string | undefined,
  rooms: RoomCatalogItem[],
  roomTypes: RoomTypeCatalogItem[]
): { roomName?: string; configuredRate?: number } {
  const key = normalizeRoomKey(roomNumber);
  const room =
    (roomId ? rooms.find(r => r.id === roomId) : undefined) ||
    rooms.find(r => normalizeRoomKey(r.roomNumber) === key);

  if (!room) return {};

  const roomType =
    (room.roomTypeId ? roomTypes.find(t => t.id === room.roomTypeId) : undefined) ||
    (room.type
      ? roomTypes.find(t => String(t.name || '').trim().toLowerCase() === String(room.type || '').trim().toLowerCase())
      : undefined);

  const rawName = roomType?.name || room.type || room.name;
  const roomName = rawName && String(rawName).trim() ? String(rawName).trim() : undefined;

  const basePrice = Number(roomType?.basePrice);
  const roomPrice = Number(room.price);
  const configuredRate =
    Number.isFinite(basePrice) && basePrice > 0
      ? round2(basePrice)
      : Number.isFinite(roomPrice) && roomPrice > 0
        ? round2(roomPrice)
        : undefined;

  return { roomName, configuredRate };
}

/**
 * Extracts posted room-charge gross amounts by room number from existing ledger entries
 * (summing a room debit + any matching [Inclusive] tax debits attached to that same charge).
 */
function extractPostedRoomChargeRatesByRoom(
  validEntries: Array<Record<string, any>>
): Map<string, Array<{ amount: number; timestampMs: number }>> {
  const map = new Map<string, Array<{ amount: number; timestampMs: number }>>();

  const inclusiveTaxDebits = validEntries.filter(e => {
    const type = String(e.type || '').toLowerCase();
    const cat = toSafeStr(e.category).toLowerCase().trim();
    const desc = toSafeStr(e.description).toLowerCase();
    return type === 'debit' && cat === 'tax' && desc.includes('inclusive');
  });

  for (const e of validEntries) {
    if (String(e.type || '').toLowerCase() !== 'debit') continue;
    if (isRateAdjustmentEntry(e) || isRoomTransferLedgerEntry(e)) continue;

    const cat = toSafeStr(e.category).toLowerCase().trim();
    const chargeType = toSafeStr(e.chargeType).toLowerCase().trim();
    if (cat !== 'room' && chargeType !== 'room_rate' && chargeType !== 'overstay') continue;

    const amt = Number(e.amount);
    if (!Number.isFinite(amt) || amt <= 0.005) continue;

    const desc = toSafeStr(e.description);
    const roomMatch = desc.match(
      /\bRoom\s+(?!(?:Charge|Charges|Service|Transfer|Stay|Rate|Tax|Fee|Night|Extension|Upgrade|Downgrade)\b)([a-zA-Z0-9-]+)\b/i
    );
    if (!roomMatch) continue;

    const roomKey = normalizeRoomKey(roomMatch[1]);
    const entryTs = toDateSafe(e.timestamp)?.getTime() ?? 0;
    const descLower = desc.toLowerCase().trim();

    // Include any attached [Inclusive] taxes posted for this exact room charge
    let attachedInclusiveTax = 0;
    for (const tax of inclusiveTaxDebits) {
      const tDesc = toSafeStr(tax.description).toLowerCase();
      const forIdx = tDesc.lastIndexOf(' for ');
      if (forIdx === -1) continue;
      const parentDesc = tDesc.slice(forIdx + 5).trim();
      if (!parentDesc) continue;
      const descMatch =
        parentDesc === descLower ||
        parentDesc.includes(descLower) ||
        descLower.includes(parentDesc);
      if (!descMatch) continue;

      const taxTs = toDateSafe(tax.timestamp)?.getTime() ?? 0;
      const timeMatch =
        e.timestamp === tax.timestamp ||
        (entryTs > 0 && taxTs > 0 && Math.abs(entryTs - taxTs) < 5000);
      if (timeMatch) {
        attachedInclusiveTax += Number(tax.amount) || 0;
      }
    }

    const appliedRate = Number(e.appliedNightlyRate);
    const grossRate =
      Number.isFinite(appliedRate) && appliedRate > 0 && attachedInclusiveTax === 0
        ? round2(Math.max(amt, appliedRate))
        : round2(amt + attachedInclusiveTax);

    const list = map.get(roomKey) || [];
    list.push({ amount: grossRate, timestampMs: entryTs });
    map.set(roomKey, list);
  }

  return map;
}

/**
 * Calculates remaining nights from transfer timestamp vs reservation checkout date (read-only).
 * Returns undefined if dates are missing or cannot be calculated reliably.
 */
function calculateReliableRemainingNights(
  transferTimestamp: any,
  reservation?: Record<string, any> | null
): { remainingNights?: number; totalStayNights?: number } {
  const checkInUtc = parseStayDateUtc(reservation?.checkIn);
  const checkOutUtc = parseStayDateUtc(reservation?.checkOut);
  const transferDate = toDateSafe(transferTimestamp);

  let totalStayNights: number | undefined;
  if (checkInUtc && checkOutUtc && checkOutUtc.getTime() > checkInUtc.getTime()) {
    const diffDays = Math.round((checkOutUtc.getTime() - checkInUtc.getTime()) / 86400000);
    if (diffDays >= 1) totalStayNights = diffDays;
  } else if (Number.isInteger(Number(reservation?.nights)) && Number(reservation?.nights) >= 1) {
    totalStayNights = Number(reservation?.nights);
  }

  if (totalStayNights === 1) {
    return { remainingNights: 1, totalStayNights: 1 };
  }

  if (!checkOutUtc || !transferDate) {
    return { remainingNights: undefined, totalStayNights };
  }

  // If transfer happened before check-in (pre-arrival room reassignment), remaining nights = full booked stay
  if (checkInUtc && transferDate.getTime() < checkInUtc.getTime()) {
    return { remainingNights: totalStayNights, totalStayNights };
  }

  const diffMs = checkOutUtc.getTime() - transferDate.getTime();
  // If transfer occurred on or after check-out date, cannot reliably derive multi-night count
  if (diffMs <= 0) {
    return { remainingNights: undefined, totalStayNights };
  }

  const rawRemaining = Math.max(1, Math.ceil(diffMs / 86400000));
  const clamped =
    totalStayNights !== undefined ? Math.min(rawRemaining, totalStayNights) : rawRemaining;

  return { remainingNights: clamped, totalStayNights };
}

/**
 * Extracts chronological, presentation-only room transfer records for the Official Guest Receipt.
 * Returns [] if no valid room transfer exists (guaranteeing zero change to ordinary receipts).
 */
export function extractRoomTransfersForReceipt(
  params: ExtractRoomTransfersParams
): RoomTransferDisplayRecord[] {
  const {
    ledgerEntries = [],
    reservation,
    rooms = [],
    roomTypes = [],
    activityLogs = [],
  } = params;

  const validLedger = Array.isArray(ledgerEntries)
    ? ledgerEntries.filter(isValidPostedLedgerEntry)
    : [];

  // 1. Collect all room transfer ledger entries (including amount === 0)
  interface RawTransferEvent {
    id: string;
    fromRoom: string;
    toRoom: string;
    fromRoomId?: string;
    toRoomId?: string;
    fromNameFromLog?: string;
    toNameFromLog?: string;
    signedAdjustment: number;
    timestamp: any;
    timestampMs: number;
    referenceCode?: string;
    sourceLedgerEntryId?: string;
  }

  const transferLogs = (Array.isArray(activityLogs) ? activityLogs : []).filter(log => {
    const act = String(log?.action || '').toUpperCase();
    return act === 'ROOM_CHANGED' || act === 'ROOM_TRANSFER';
  });

  const usedLogIds = new Set<string>();
  const rawEvents: RawTransferEvent[] = [];

  for (let i = 0; i < validLedger.length; i++) {
    const e = validLedger[i];
    if (!isRoomTransferLedgerEntry(e)) continue;

    const parsed = parseRoomTransferDescription(e.description);
    if (!parsed) continue;

    const amt = Math.abs(Number(e.amount) || 0);
    const type = String(e.type || '').toLowerCase();
    const signedAdjustment = amt <= 0.005 ? 0 : round2(type === 'credit' ? -amt : amt);
    const tsDate = toDateSafe(e.timestamp);
    const timestampMs = tsDate ? tsDate.getTime() : i;

    // Match closest ROOM_CHANGED activity log for room IDs and historical room type names
    let bestLog: RoomTransferActivityLogItem | undefined;
    let bestDelta = Infinity;
    for (let j = 0; j < transferLogs.length; j++) {
      const log = transferLogs[j];
      const logKey = log.id || `log-${j}`;
      if (usedLogIds.has(logKey)) continue;

      const logDetails = parseRoomNamesFromActivityDetails(log.details);
      const logFrom = log.oldValue?.roomNumber || logDetails.fromRoom;
      const logTo = log.newValue?.roomNumber || logDetails.toRoom;
      if (
        normalizeRoomKey(logFrom) !== normalizeRoomKey(parsed.fromRoom) ||
        normalizeRoomKey(logTo) !== normalizeRoomKey(parsed.toRoom)
      ) {
        continue;
      }

      const logTs = toDateSafe(log.timestamp)?.getTime();
      const delta = tsDate && logTs !== undefined ? Math.abs(tsDate.getTime() - logTs) : 0;
      if (delta < bestDelta && delta < 5 * 60 * 1000) {
        bestDelta = delta;
        bestLog = log;
      }
    }

    let fromNameFromLog: string | undefined;
    let toNameFromLog: string | undefined;
    let fromRoomId: string | undefined;
    let toRoomId: string | undefined;

    if (bestLog) {
      const logIdx = transferLogs.indexOf(bestLog);
      usedLogIds.add(bestLog.id || `log-${logIdx}`);
      fromRoomId = bestLog.oldValue?.roomId;
      toRoomId = bestLog.newValue?.roomId;
      const parsedLogNames = parseRoomNamesFromActivityDetails(bestLog.details);
      fromNameFromLog = parsedLogNames.fromName;
      toNameFromLog = parsedLogNames.toName;
    }

    rawEvents.push({
      id: String(e.id || `transfer-${i}`),
      fromRoom: parsed.fromRoom,
      toRoom: parsed.toRoom,
      fromRoomId,
      toRoomId,
      fromNameFromLog,
      toNameFromLog,
      signedAdjustment,
      timestamp: e.timestamp,
      timestampMs,
      referenceCode: e.referenceCode,
      sourceLedgerEntryId: e.id ? String(e.id) : undefined,
    });
  }

  // 2. Also include any unmatched ROOM_CHANGED activity logs (e.g., legacy zero-diff transfers without a ledger row)
  for (let j = 0; j < transferLogs.length; j++) {
    const log = transferLogs[j];
    const logKey = log.id || `log-${j}`;
    if (usedLogIds.has(logKey)) continue;

    const parsedLogNames = parseRoomNamesFromActivityDetails(log.details);
    const fromRoom = String(log.oldValue?.roomNumber || parsedLogNames.fromRoom || '').trim();
    const toRoom = String(log.newValue?.roomNumber || parsedLogNames.toRoom || '').trim();
    if (!fromRoom || !toRoom || normalizeRoomKey(fromRoom) === normalizeRoomKey(toRoom)) continue;

    // Only surface activity-log-only transfers if they carry a zero adjustment (so we never invent unposted financial adjustments)
    const rawDiff = Number(log.newValue?.priceDifference ?? 0);
    if (Number.isFinite(rawDiff) && Math.abs(rawDiff) > 0.005) {
      // Avoid duplicating if a ledger transfer already exists with same rooms & adjustment
      const alreadyMatched = rawEvents.some(
        ev =>
          normalizeRoomKey(ev.fromRoom) === normalizeRoomKey(fromRoom) &&
          normalizeRoomKey(ev.toRoom) === normalizeRoomKey(toRoom) &&
          Math.abs(ev.signedAdjustment - rawDiff) <= 0.01
      );
      if (alreadyMatched) continue;
      // Do not surface financial adjustments that aren't in the ledger
      continue;
    }

    const tsDate = toDateSafe(log.timestamp);
    rawEvents.push({
      id: `log-transfer-${logKey}`,
      fromRoom,
      toRoom,
      fromRoomId: log.oldValue?.roomId,
      toRoomId: log.newValue?.roomId,
      fromNameFromLog: parsedLogNames.fromName,
      toNameFromLog: parsedLogNames.toName,
      signedAdjustment: 0,
      timestamp: log.timestamp,
      timestampMs: tsDate ? tsDate.getTime() : 100000 + j,
    });
  }

  if (rawEvents.length === 0) {
    return [];
  }

  // Sort strictly chronologically (oldest first so A -> B -> C renders in order)
  rawEvents.sort((a, b) => a.timestampMs - b.timestampMs);

  const postedRoomRatesByRoom = extractPostedRoomChargeRatesByRoom(validLedger);
  const results: RoomTransferDisplayRecord[] = [];

  for (let idx = 0; idx < rawEvents.length; idx++) {
    const ev = rawEvents[idx];
    const prevResult = idx > 0 ? results[idx - 1] : undefined;

    const oldCatalog = lookupCatalogRoomInfo(ev.fromRoom, ev.fromRoomId, rooms, roomTypes);
    const newCatalog = lookupCatalogRoomInfo(ev.toRoom, ev.toRoomId, rooms, roomTypes);

    const originalRoomName = ev.fromNameFromLog || oldCatalog.roomName;
    const transferredRoomName = ev.toNameFromLog || newCatalog.roomName;

    // Resolve former room rate from existing records (never guess or emit 0)
    let formerRoomRate: number | undefined;

    // Priority 1: Chained transfer A -> B -> C where transfer #1 already established room B's rate
    if (
      prevResult &&
      normalizeRoomKey(prevResult.transferredRoomNumber) === normalizeRoomKey(ev.fromRoom) &&
      prevResult.newRoomRate !== undefined &&
      prevResult.newRoomRate > 0
    ) {
      formerRoomRate = prevResult.newRoomRate;
    }

    // Priority 2: Actual posted room charge in ledger for the original room (prior to or closest to transfer)
    if (formerRoomRate === undefined) {
      const postedForOld = postedRoomRatesByRoom.get(normalizeRoomKey(ev.fromRoom));
      if (postedForOld && postedForOld.length > 0) {
        const beforeTransfer = postedForOld.filter(p => p.timestampMs <= ev.timestampMs);
        const chosen = beforeTransfer.length > 0
          ? beforeTransfer[beforeTransfer.length - 1]
          : postedForOld[0];
        if (chosen.amount > 0) {
          formerRoomRate = chosen.amount;
        }
      }
    }

    // Priority 3: Reservation original booked rate snapshot (for first transfer)
    if (formerRoomRate === undefined && idx === 0 && reservation) {
      const snapRate = Number(
        reservation.originalNightlyRate ||
        reservation.rateSnapshot?.originalNightlyRate ||
        reservation.nightlyRate ||
        0
      );
      if (Number.isFinite(snapRate) && snapRate > 0) {
        formerRoomRate = round2(snapRate);
      }
    }

    // Priority 4: Catalog configured rate for original room
    if (formerRoomRate === undefined && oldCatalog.configuredRate !== undefined) {
      formerRoomRate = oldCatalog.configuredRate;
    }

    const configuredNewRate = newCatalog.configuredRate;
    const postedForNew = postedRoomRatesByRoom.get(normalizeRoomKey(ev.toRoom)) || [];

    // Determine single-night vs multi-night read-only from existing transfer & stay dates
    const { remainingNights: calcRemainingNights, totalStayNights } =
      calculateReliableRemainingNights(ev.timestamp, reservation);

    const showAdjustmentLine = Math.abs(ev.signedAdjustment) > 0.005;

    let isMultiNight = false;
    let reliableRemainingNights: number | undefined;
    let newRoomRate: number | undefined;
    let adjustmentLabel = 'Room Rate Adjustment';
    let rateMismatchNote: string | undefined;
    let unverifiedNewRateNote: string | undefined;

    if (!showAdjustmentLine) {
      // Zero price difference: omit adjustment line, show both rooms and rates if available
      if (configuredNewRate !== undefined) {
        newRoomRate = configuredNewRate;
      } else if (postedForNew.length > 0 && postedForNew[0].amount > 0) {
        newRoomRate = postedForNew[0].amount;
      } else if (formerRoomRate !== undefined) {
        // Same-rate zero-difference transfer where former rate is known
        newRoomRate = formerRoomRate;
      }
      if (calcRemainingNights !== undefined && calcRemainingNights > 1) {
        isMultiNight = true;
        reliableRemainingNights = calcRemainingNights;
      }
    } else {
      // Non-zero adjustment: determine whether single-night or multi-night
      const exactOneNightCatalogMatch =
        formerRoomRate !== undefined &&
        configuredNewRate !== undefined &&
        Math.abs((configuredNewRate - formerRoomRate) - ev.signedAdjustment) <= 1;

      const impliesMultiNightByNegativeResult =
        formerRoomRate !== undefined && formerRoomRate + ev.signedAdjustment <= 0;

      const impliesMultiNightByCatalogMultiple =
        formerRoomRate !== undefined &&
        configuredNewRate !== undefined &&
        Math.abs(configuredNewRate - formerRoomRate) > 1 &&
        !exactOneNightCatalogMatch &&
        ((calcRemainingNights !== undefined && calcRemainingNights > 1) ||
          (totalStayNights !== undefined && totalStayNights > 1));

      if (
        (calcRemainingNights !== undefined && calcRemainingNights > 1 && !exactOneNightCatalogMatch) ||
        impliesMultiNightByNegativeResult ||
        impliesMultiNightByCatalogMultiple
      ) {
        isMultiNight = true;
      }

      if (isMultiNight) {
        // MULTI-NIGHT TRANSFER RULES (strictly read-only, never derive newRoomRate = former + adjustment)
        const hasReliableCount =
          calcRemainingNights !== undefined &&
          calcRemainingNights > 1 &&
          // If both configured rates are known, verify the night count matches the adjustment math
          (formerRoomRate === undefined ||
            configuredNewRate === undefined ||
            Math.abs((configuredNewRate - formerRoomRate) * calcRemainingNights - ev.signedAdjustment) <=
              Math.max(2, calcRemainingNights));

        if (hasReliableCount && calcRemainingNights !== undefined) {
          reliableRemainingNights = calcRemainingNights;
          adjustmentLabel = `Total Room Rate Adjustment (for ${calcRemainingNights} nights)`;
        } else {
          reliableRemainingNights = undefined;
          adjustmentLabel = 'Total Room Rate Adjustment for transfer';
        }

        // Show new nightly rate from transferred room's configured rate ONLY if verified
        let verifiedNewRate: number | undefined;
        if (configuredNewRate !== undefined) {
          // Verification A: matches (configuredNewRate - formerRoomRate) * reliableRemainingNights
          if (
            formerRoomRate !== undefined &&
            reliableRemainingNights !== undefined &&
            reliableRemainingNights > 1 &&
            Math.abs(
              (configuredNewRate - formerRoomRate) * reliableRemainingNights - ev.signedAdjustment
            ) <= Math.max(2, reliableRemainingNights)
          ) {
            verifiedNewRate = configuredNewRate;
          }
          // Verification B: matches an actual posted room debit for the transferred room
          if (
            verifiedNewRate === undefined &&
            postedForNew.some(p => Math.abs(p.amount - configuredNewRate) <= 2)
          ) {
            verifiedNewRate = configuredNewRate;
          }
        }

        if (verifiedNewRate !== undefined) {
          newRoomRate = verifiedNewRate;
        } else {
          // Cannot verify configured new nightly rate: hide field, never guess
          newRoomRate = undefined;
          unverifiedNewRateNote =
            'Multi-night transfer: new nightly rate hidden because it could not be independently verified from existing records.';
        }
      } else {
        // SINGLE-NIGHT TRANSFER RULES:
        // New room rate = former rate + adjustment, cross-checked against transferred room's configured rate
        adjustmentLabel = 'Room Rate Adjustment';

        if (formerRoomRate !== undefined) {
          const ledgerDerivedNewRate = round2(formerRoomRate + ev.signedAdjustment);
          if (ledgerDerivedNewRate > 0) {
            newRoomRate = ledgerDerivedNewRate;

            if (
              configuredNewRate !== undefined &&
              Math.abs(ledgerDerivedNewRate - configuredNewRate) > 1
            ) {
              rateMismatchNote = `Ledger-derived rate displayed (configured room rate is ${round2(configuredNewRate).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })})`;
            }
          }
        }
        // If formerRoomRate is missing (historical receipt missing data), leave newRoomRate undefined (hidden)
      }
    }

    results.push({
      id: ev.id,
      sequence: idx + 1,
      originalRoomNumber: ev.fromRoom,
      originalRoomName,
      formerRoomRate,
      transferredRoomNumber: ev.toRoom,
      transferredRoomName,
      newRoomRate,
      signedAdjustment: ev.signedAdjustment,
      showAdjustmentLine,
      adjustmentLabel,
      isMultiNight,
      remainingNights: reliableRemainingNights,
      rateMismatchNote,
      unverifiedNewRateNote,
      timestamp: ev.timestamp,
      referenceCode: ev.referenceCode,
      sourceLedgerEntryId: ev.sourceLedgerEntryId,
    });
  }

  return results;
}

/**
 * Formats an accommodation line item label at render time ONLY (never edits stored ledger text).
 *
 * - When `transfers.length === 0`: delegates directly to `formatRoomChargeDisplayLabel`
 *   so receipts without transfers remain 100% unchanged.
 * - When `transfers.length > 0` and the posted room charge references a former room:
 *   produces e.g. "Accommodation - Night of Dec 01, 2026 (Room 209, transferred to Room 103)"
 *   (or for chained transfers A -> B -> C: "(Room 209, transferred to Room 103 → Room 305)").
 */
export function formatReceiptAccommodationLabel(
  rawDescription: unknown,
  currentRoomNumber: string | null | undefined,
  transfers: RoomTransferDisplayRecord[]
): string {
  if (!transfers || transfers.length === 0) {
    return formatRoomChargeDisplayLabel(rawDescription, currentRoomNumber);
  }

  const cleaned = toSafeStr(rawDescription)
    .replace(/\s*[\[(]\s*(?:inclusive|exclusive|incl\.?|excl\.?)\s*[\])]/gi, '')
    .replace(/\s{2,}/g, ' ')
    .trim();

  if (!cleaned) return '';

  const targetRoom = currentRoomNumber ? String(currentRoomNumber).trim() : '';
  const roomRefMatch = cleaned.match(
    /\bRoom\s+(?!(?:Charge|Charges|Service|Transfer|Stay|Rate|Tax|Fee|Night|Extension|Upgrade|Downgrade)\b)([a-zA-Z0-9-]+)\b/i
  );

  if (!roomRefMatch) {
    return formatRoomChargeDisplayLabel(cleaned, targetRoom);
  }

  const billedRoom = roomRefMatch[1].trim();
  const finalRoom = targetRoom || transfers[transfers.length - 1].transferredRoomNumber;

  // If this night was already charged under the final/current room (e.g. later night of multi-night stay), keep as-is
  if (!finalRoom || normalizeRoomKey(billedRoom) === normalizeRoomKey(finalRoom)) {
    return cleaned;
  }

  // Trace the transfer chain starting from the room this night was billed to
  const startIdx = transfers.findIndex(
    t => normalizeRoomKey(t.originalRoomNumber) === normalizeRoomKey(billedRoom)
  );
  const destinationRooms: string[] = [];
  if (startIdx >= 0) {
    let cursor = billedRoom;
    for (let i = startIdx; i < transfers.length; i++) {
      if (normalizeRoomKey(transfers[i].originalRoomNumber) === normalizeRoomKey(cursor)) {
        destinationRooms.push(`Room ${transfers[i].transferredRoomNumber}`);
        cursor = transfers[i].transferredRoomNumber;
      }
    }
  }
  const transferredChainText =
    destinationRooms.length > 0 ? destinationRooms.join(' → ') : `Room ${finalRoom}`;

  // Extract night / date portion if present, e.g. "(Night of Dec 01, 2026)"
  const nightMatch = cleaned.match(/\((Night of [^)]+)\)/i);
  if (nightMatch) {
    const isOverstay = /overstay/i.test(cleaned);
    const isExtension = /extension/i.test(cleaned);
    const prefix = isOverstay
      ? 'Overstay Accommodation'
      : isExtension
        ? 'Accommodation Extension'
        : 'Accommodation';
    return `${prefix} - ${nightMatch[1].trim()} (Room ${billedRoom}, transferred to ${transferredChainText})`;
  }

  // Fallback for non-standard room charge wording without "(Night of ...)"
  const escapedRoom = billedRoom.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const stripped = cleaned
    .replace(new RegExp(`:\\s*Room\\s+${escapedRoom}\\b`, 'i'), '')
    .replace(new RegExp(`\\s*[-–—]\\s*Room\\s+${escapedRoom}\\b`, 'i'), '')
    .replace(new RegExp(`\\bRoom\\s+${escapedRoom}\\b\\s*`, 'i'), '')
    .replace(/^Room\s+Charge\b/i, 'Accommodation')
    .replace(/\s{2,}/g, ' ')
    .trim();

  const base = stripped || 'Accommodation';
  return `${base} (Room ${billedRoom}, transferred to ${transferredChainText})`;
}
