/**
 * Pure Read-Only Calculation Engine for "The Morning Five" Daily KPI Panel (K1).
 * Zero DOM dependencies — runs identically in Vite client fallback and Node.js server APIs.
 *
 * Rules:
 * - Strictly READ-ONLY: never mutates PMS billing, folios, tax rates, check-in/out, or stored records.
 * - D1: Business date evaluated in Africa/Lagos using the hotel's business-day/night-audit cutoff.
 * - D2: Rooms available = sellable rooms minus OOO/blocked rooms for each night.
 *       Complimentary / house-use rooms are excluded from paid rooms sold and tracked separately.
 * - D3: Precision: KPI amounts to 2dp (kobo), Occupancy % and GOP % to 1dp, Rating /5 and /10 to 2dp;
 *       single roundHalfUp rule (Math.round((n + EPSILON) * 10^dp) / 10^dp); "-" (null) on 0 denominator.
 * - D4: Net Room Revenue excludes VAT/LCT using each reservation's own historical taxSnapshot/resolution
 *       and includes room-rate adjustments, upgrades/downgrades, and room discounts, excluding F&B/extras/payments.
 * - D6: MTD GOP % = (MTD Total Net Revenue - MTD USALI Operating Expenses) / MTD Total Net Revenue.
 * - D7: Weighted Review Score across OTAs & Google normalized to /5 and /10.
 */

import type {
  CompetitorBenchmark,
  Hotel,
  LedgerEntry,
  MorningFiveExpenseEntry,
  OooHistoryEntry,
  Reservation,
  ReviewIntegrationConfig,
  ReviewPlatformMetric,
  Room,
  RoomBlocking,
  Tax,
} from '../../types.ts';
import {
  isRateAdjustmentEntry,
  isValidPostedLedgerEntry,
  round2,
  toKobo,
} from '../shared/folioSummary.ts';

function isActualPaymentLedgerEntry(e: LedgerEntry): boolean {
  if (e.type !== 'credit') return false;
  const cat = (e.category || '').toLowerCase();
  const desc = (e.description || '').toLowerCase();
  if (cat === 'payment' || cat === 'corporate_payment') return true;
  if (cat === 'city_ledger' && !desc.includes('transfer')) return true;
  return false;
}
import { resolveEffectiveReservationTaxes } from '../../utils/taxSnapshot.ts';
import { resolveFnbDebitTaxSplit } from '../../utils/receiptStayReconciliation.ts';
import type {
  ComputeMorningFiveInput,
  MorningFiveBenchmarkSummary,
  MorningFiveChannelAdrRow,
  MorningFiveCoreMetrics,
  MorningFiveDataQualityIssue,
  MorningFiveDateWindow,
  MorningFiveGopMtdSummary,
  MorningFivePeriodComparison,
  MorningFivePeriodPreset,
  MorningFiveReviewSummary,
  MorningFiveSnapshot,
  MorningFiveSparklinePoint,
} from './morningFiveTypes.ts';

export const HOTEL_TIMEZONE = 'Africa/Lagos';

export function roundHalfUp(value: number, decimals = 2): number {
  if (!Number.isFinite(value)) return 0;
  const factor = Math.pow(10, decimals);
  const sign = value < 0 ? -1 : 1;
  return (sign * Math.round((Math.abs(value) + 1e-11) * factor)) / factor;
}

export function normalizeDateStr(value: unknown): string {
  if (!value) return '';
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (/^\d{4}-\d{2}-\d{2}/.test(trimmed)) {
      return trimmed.slice(0, 10);
    }
    const parsed = new Date(trimmed);
    if (!Number.isNaN(parsed.getTime())) {
      return toLagosDateStr(parsed);
    }
    return '';
  }
  if (typeof (value as any)?.toDate === 'function') {
    try {
      return toLagosDateStr((value as any).toDate());
    } catch {
      return '';
    }
  }
  if (typeof (value as any)?.seconds === 'number') {
    return toLagosDateStr(new Date((value as any).seconds * 1000));
  }
  if (value instanceof Date && !Number.isNaN(value.getTime())) {
    return toLagosDateStr(value);
  }
  return '';
}

export function toLagosDateStr(date: Date): string {
  try {
    const parts = new Intl.DateTimeFormat('en-CA', {
      timeZone: HOTEL_TIMEZONE,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    }).formatToParts(date);
    const y = parts.find((p) => p.type === 'year')?.value;
    const m = parts.find((p) => p.type === 'month')?.value;
    const d = parts.find((p) => p.type === 'day')?.value;
    if (y && m && d) return `${y}-${m}-${d}`;
  } catch {
    // fallback UTC+1 Africa/Lagos
  }
  const shifted = new Date(date.getTime() + 60 * 60 * 1000);
  return shifted.toISOString().slice(0, 10);
}

export function getLagosTimeMinutes(date: Date): number {
  try {
    const parts = new Intl.DateTimeFormat('en-GB', {
      timeZone: HOTEL_TIMEZONE,
      hour: '2-digit',
      minute: '2-digit',
      hour12: false,
    }).formatToParts(date);
    const h = Number(parts.find((p) => p.type === 'hour')?.value || 0);
    const m = Number(parts.find((p) => p.type === 'minute')?.value || 0);
    return (h % 24) * 60 + m;
  } catch {
    const shifted = new Date(date.getTime() + 60 * 60 * 1000);
    return shifted.getUTCHours() * 60 + shifted.getUTCMinutes();
  }
}

export function parseCutoffMinutes(cutoff?: string | null): { minutes: number; formatted: string } {
  const raw = typeof cutoff === 'string' ? cutoff.trim() : '';
  const match = raw.match(/^(\d{1,2}):(\d{2})$/);
  if (!match) return { minutes: 0, formatted: '00:00' };
  const hh = Math.min(23, Math.max(0, Number(match[1])));
  const mm = Math.min(59, Math.max(0, Number(match[2])));
  return {
    minutes: hh * 60 + mm,
    formatted: `${String(hh).padStart(2, '0')}:${String(mm).padStart(2, '0')}`,
  };
}

export function shiftDateStr(dateStr: string, deltaDays: number): string {
  const [y, m, d] = dateStr.split('-').map(Number);
  const utc = new Date(Date.UTC(y, m - 1, d + deltaDays));
  return utc.toISOString().slice(0, 10);
}

export function enumerateDateRange(startDate: string, endDate: string, maxDays = 400): string[] {
  if (!startDate || !endDate || startDate > endDate) return [];
  const dates: string[] = [];
  let cur = startDate;
  while (cur <= endDate && dates.length < maxDays) {
    dates.push(cur);
    cur = shiftDateStr(cur, 1);
  }
  return dates;
}

export function daysBetweenInclusive(startDate: string, endDate: string): number {
  const [y1, m1, d1] = startDate.split('-').map(Number);
  const [y2, m2, d2] = endDate.split('-').map(Number);
  const t1 = Date.UTC(y1, m1 - 1, d1);
  const t2 = Date.UTC(y2, m2 - 1, d2);
  return Math.max(1, Math.round((t2 - t1) / 86_400_000) + 1);
}

/**
 * D1: Business date determination using Africa/Lagos timezone and hotel cutoff.
 * If the hotel sets an early-morning audit cutoff (00:00..05:59, e.g. 03:00),
 * timestamps between 00:00 and cutoff belong to the prior calendar date.
 */
export function resolveCurrentBusinessDate(
  hotel?: Partial<Hotel> | null,
  now: Date = new Date()
): { businessDate: string; cutoffTime: string } {
  const calendarToday = toLagosDateStr(now);
  const cutoffStr =
    hotel?.overstayChargeTime ||
    (hotel?.settings as any)?.nightAuditCutoffTime ||
    (hotel?.settings as any)?.businessDayCutoffTime ||
    '00:00';
  const { minutes: cutoffMin, formatted } = parseCutoffMinutes(cutoffStr);
  const nowMin = getLagosTimeMinutes(now);

  if (cutoffMin > 0 && cutoffMin < 360 && nowMin < cutoffMin) {
    return { businessDate: shiftDateStr(calendarToday, -1), cutoffTime: formatted };
  }
  return { businessDate: calendarToday, cutoffTime: formatted };
}

export function getEntryBusinessDate(entry: LedgerEntry, hotel?: Partial<Hotel> | null): string {
  const explicitNight = normalizeDateStr((entry as any).nightDate || (entry as any).businessDate);
  if (explicitNight) return explicitNight;

  const desc = String(entry.description || '');
  const nightMatch = desc.match(/Night of ([A-Za-z]{3,9} \d{1,2}, \d{4})/i);
  if (nightMatch?.[1]) {
    const parsed = new Date(nightMatch[1]);
    if (!Number.isNaN(parsed.getTime())) {
      return toLagosDateStr(parsed);
    }
  }

  const tsRaw = entry.timestamp || (entry as any).createdAt || (entry as any).date;
  if (!tsRaw) return '';
  let dt: Date;
  if (typeof (tsRaw as any)?.toDate === 'function') {
    dt = (tsRaw as any).toDate();
  } else if (typeof (tsRaw as any)?.seconds === 'number') {
    dt = new Date((tsRaw as any).seconds * 1000);
  } else {
    dt = new Date(tsRaw);
  }
  if (Number.isNaN(dt.getTime())) {
    return normalizeDateStr(tsRaw);
  }

  const calDate = toLagosDateStr(dt);
  const cutoffStr =
    hotel?.overstayChargeTime ||
    (hotel?.settings as any)?.nightAuditCutoffTime ||
    (hotel?.settings as any)?.businessDayCutoffTime ||
    '00:00';
  const { minutes: cutoffMin } = parseCutoffMinutes(cutoffStr);
  if (cutoffMin > 0 && cutoffMin < 360) {
    const entryMin = getLagosTimeMinutes(dt);
    if (entryMin < cutoffMin) {
      return shiftDateStr(calDate, -1);
    }
  }
  return calDate;
}

export function resolveMorningFiveDateWindow(
  preset: MorningFivePeriodPreset = 'yesterday',
  hotel?: Partial<Hotel> | null,
  customStart?: string,
  customEnd?: string,
  now: Date = new Date()
): MorningFiveDateWindow {
  const { businessDate: todayBiz, cutoffTime } = resolveCurrentBusinessDate(hotel, now);
  const yesterdayBiz = shiftDateStr(todayBiz, -1);

  let startDate = yesterdayBiz;
  let endDate = yesterdayBiz;
  let label = `Yesterday (${yesterdayBiz})`;

  if (preset === 'today') {
    startDate = todayBiz;
    endDate = todayBiz;
    label = `Today Live (${todayBiz})`;
  } else if (preset === 'last7') {
    endDate = yesterdayBiz;
    startDate = shiftDateStr(yesterdayBiz, -6);
    label = `Last 7 Days (${startDate} – ${endDate})`;
  } else if (preset === 'mtd') {
    startDate = `${yesterdayBiz.slice(0, 7)}-01`;
    endDate = yesterdayBiz < startDate ? todayBiz : yesterdayBiz;
    label = `Month to Date (${startDate} – ${endDate})`;
  } else if (preset === 'custom') {
    const s = normalizeDateStr(customStart) || yesterdayBiz;
    const e = normalizeDateStr(customEnd) || s;
    startDate = s <= e ? s : e;
    endDate = s <= e ? e : s;
    label = startDate === endDate ? startDate : `${startDate} – ${endDate}`;
  }

  return {
    preset,
    startDate,
    endDate,
    daysCount: daysBetweenInclusive(startDate, endDate),
    isLivePartial: endDate >= todayBiz,
    businessDateToday: todayBiz,
    timezone: HOTEL_TIMEZONE,
    cutoffTime,
    label,
  };
}

/**
 * D2: Complimentary or house-use rooms are tracked separately and excluded from paid rooms sold.
 */
export function isComplimentaryOrHouseUse(res: Reservation | null | undefined): boolean {
  if (!res) return false;
  const anyRes = res as any;
  if (anyRes.isComplimentary === true || anyRes.isHouseUse === true || anyRes.complimentary === true) {
    return true;
  }
  const typeLower = String(anyRes.ratePlan || anyRes.reservationType || anyRes.bookingType || '')
    .toLowerCase()
    .trim();
  if (
    typeLower.includes('complimentary') ||
    typeLower === 'comp' ||
    typeLower.includes('house use') ||
    typeLower === 'house_use'
  ) {
    return true;
  }
  const sourceLower = String(res.bookingSource || res.source || '').toLowerCase().trim();
  if (sourceLower === 'complimentary' || sourceLower === 'house use' || sourceLower === 'house_use') {
    return true;
  }
  return false;
}

/**
 * D2: Reconstructs out-of-order / blocked rooms per business date using:
 * 1) `oooHistory` audit records (earliest authoritative history)
 * 2) Active `room_blockings`
 * 3) Live room status (`out_of_order`, `out_of_service`, `maintenance`) for current business day if unrecorded
 */
export function buildOooRoomsByDate(
  rooms: Room[],
  roomBlockings: RoomBlocking[] = [],
  oooHistory: OooHistoryEntry[] = [],
  businessDateToday: string
): Map<string, Set<string>> {
  const oooByDate = new Map<string, Set<string>>();
  const validRoomIds = new Set(rooms.map((r) => r.id));

  const markRange = (roomId: string, startRaw: string, endRaw: string, inclusiveEnd = true) => {
    if (!roomId || (validRoomIds.size > 0 && !validRoomIds.has(roomId))) return;
    const s = normalizeDateStr(startRaw);
    const e = normalizeDateStr(endRaw) || s;
    if (!s) return;
    const effectiveEnd = inclusiveEnd ? e : shiftDateStr(e, -1);
    if (effectiveEnd < s) return;
    for (const d of enumerateDateRange(s, effectiveEnd, 400)) {
      if (!oooByDate.has(d)) oooByDate.set(d, new Set());
      oooByDate.get(d)!.add(roomId);
    }
  };

  for (const blk of roomBlockings || []) {
    if (!blk || !blk.roomId) continue;
    const typeLower = String((blk as any).type || '').toLowerCase().trim();
    const reasonLower = String(blk.reason || '').toLowerCase().trim();
    const isOooBlock =
      typeLower === 'out_of_order' ||
      typeLower === 'out_of_service' ||
      typeLower === 'maintenance' ||
      typeLower === 'temporary' ||
      reasonLower === 'maintenance' ||
      reasonLower === 'out_of_order' ||
      reasonLower === 'temporary' ||
      reasonLower === 'permanent';
    if (!isOooBlock && typeLower !== '') {
      // vip/event blocks that hold rooms for guests remain sellable unless explicitly maintenance/OOO
      if (typeLower === 'vip' || typeLower === 'event') continue;
    }
    if (reasonLower === 'vip' || reasonLower === 'event') continue;
    markRange(blk.roomId, blk.startDate, blk.endDate || blk.startDate, true);
  }

  // Pair OOO history logs chronologically
  const sortedHistory = [...(oooHistory || [])].sort((a, b) =>
    String(a.timestamp || a.startDate || '').localeCompare(String(b.timestamp || b.startDate || ''))
  );
  const openStatusStarts = new Map<string, string>();

  for (const entry of sortedHistory) {
    if (!entry || !entry.roomId) continue;
    if (entry.action === 'blocked') {
      const end = entry.effectiveEndDate || entry.endDate || entry.startDate;
      markRange(entry.roomId, entry.startDate, end, true);
    } else if (entry.action === 'unblocked') {
      const end = entry.effectiveEndDate || entry.endDate || entry.startDate;
      markRange(entry.roomId, entry.startDate, end, true);
    } else if (entry.action === 'status_ooo_started') {
      openStatusStarts.set(entry.roomId, normalizeDateStr(entry.startDate) || businessDateToday);
    } else if (entry.action === 'status_ooo_ended') {
      const started = openStatusStarts.get(entry.roomId) || normalizeDateStr(entry.startDate);
      const ended = normalizeDateStr(entry.effectiveEndDate || entry.startDate) || businessDateToday;
      openStatusStarts.delete(entry.roomId);
      if (started) markRange(entry.roomId, started, ended, true);
    }
  }

  // Open status_ooo_started entries remain OOO up to current business day
  for (const [roomId, started] of openStatusStarts.entries()) {
    markRange(roomId, started, businessDateToday, true);
  }

  // Live fallback: if a room is currently marked OOO/maintenance today with no open blocking or history record
  const oooRoomStatuses = new Set(['out_of_order', 'out_of_service', 'maintenance']);
  for (const r of rooms) {
    if (oooRoomStatuses.has(String(r.status || '').toLowerCase().trim())) {
      if (!oooByDate.has(businessDateToday)) oooByDate.set(businessDateToday, new Set());
      oooByDate.get(businessDateToday)!.add(r.id);
    }
  }

  return oooByDate;
}

const FNB_CATEGORIES = new Set(['restaurant', 'f & b', 'f&b', 'food', 'drink', 'bar', 'beverage', 'minibar']);
const EXCLUDED_NON_REVENUE_CATEGORIES = new Set(['tax', 'payment', 'refund', 'transfer', 'city_ledger', 'deposit']);

function isRoomDebitOrAdjustment(entry: LedgerEntry): boolean {
  const cat = String(entry.category || '').toLowerCase().trim();
  const cType = String(entry.chargeType || '').toLowerCase().trim();
  if (isRateAdjustmentEntry(entry)) return true;
  if (cat === 'room' && entry.type === 'debit') return true;
  if (['room_rate', 'overstay', 'early_checkin', 'late_checkout'].includes(cType) && entry.type === 'debit') {
    return true;
  }
  return false;
}

function getInclusiveStayRoomTaxes(
  res: Reservation | undefined,
  hotel: Hotel,
  allLedger: LedgerEntry[]
): Tax[] {
  const effective = resolveEffectiveReservationTaxes(res, hotel, allLedger);
  return (effective.taxes || []).filter(
    (t) =>
      String(t.status || '').toLowerCase() === 'active' &&
      Boolean(t.isInclusive) &&
      String(t.category || 'all').toLowerCase() !== 'restaurant' &&
      (Number(t.percentage) || 0) > 0
  );
}

/**
 * Strips any inclusive VAT/LCT embedded inside a room debit ONLY if the ledger did NOT
 * already split tax out onto separate `category === 'tax'` lines for that reservation.
 */
function resolveNetRoomLedgerAmount(
  entry: LedgerEntry,
  res: Reservation | undefined,
  hotel: Hotel,
  allLedger: LedgerEntry[],
  resHasSeparateTaxDebits: boolean
): { netSigned: number; missingTaxSnapshot: boolean } {
  const rawAmt = Number(entry.amount) || 0;
  const sign = entry.type === 'credit' ? -1 : 1;

  // Room-level discounts reduce net room revenue (never tax-inflated if separate tax debit exists)
  if (String(entry.category || '').toLowerCase().trim() === 'discount') {
    return { netSigned: -Math.abs(rawAmt), missingTaxSnapshot: false };
  }

  const effective = resolveEffectiveReservationTaxes(res, hotel, allLedger);
  const missingTaxSnapshot = Boolean(res && !res.taxSnapshot && effective.isLegacyUnknown);

  if (resHasSeparateTaxDebits) {
    // Exclusive tax mode: tax is posted separately in `category === 'tax'`, so room debit is already net!
    return { netSigned: sign * rawAmt, missingTaxSnapshot };
  }

  const inclusiveTaxes = getInclusiveStayRoomTaxes(res, hotel, allLedger);
  if (inclusiveTaxes.length === 0) {
    return { netSigned: sign * rawAmt, missingTaxSnapshot };
  }

  // Inclusive unsplit mode: compute embedded tax sum via effective reservation rules
  const totalInclusivePct = inclusiveTaxes.reduce((acc, t) => acc + (Number(t.percentage) || 0), 0);
  if (totalInclusivePct <= 0) {
    return { netSigned: sign * rawAmt, missingTaxSnapshot };
  }
  // Exact additive tax formula matching taxSnapshot.ts (`amt - amt / (1 + pct/100)` per rule)
  let embeddedTax = 0;
  for (const t of inclusiveTaxes) {
    const pct = Number(t.percentage) || 0;
    embeddedTax += round2(rawAmt - rawAmt / (1 + pct / 100));
  }
  const net = Math.max(0, round2(rawAmt - embeddedTax));
  return { netSigned: sign * net, missingTaxSnapshot };
}

function getNormalizedChannelName(res: Reservation | undefined): string {
  if (!res) return 'Unattributed / Manual';
  const raw = String(res.bookingSource || res.source || '').trim();
  if (raw) return raw;
  if (res.corporateId) return 'Corporate Account';
  return 'Direct / Walk-In';
}

interface DailyMetricsBucket {
  date: string;
  roomsTotal: number;
  oooRooms: number;
  roomsAvailable: number;
  paidRoomNights: number;
  compRoomNights: number;
  netRoomRevenue: number;
  netFnbRevenue: number;
  netOtherRevenue: number;
  unpostedIssues: MorningFiveDataQualityIssue[];
  missingSnapshotCount: number;
  channelStats: Map<string, { roomsSold: number; netRoomRevenue: number }>;
}

/**
 * Core daily builder spanning a bounded calendar range [rangeStart..rangeEnd].
 * Accurately reconciles posted ledger charges against checked-in/out stay nights.
 */
function computeDailySeries(
  input: ComputeMorningFiveInput,
  rangeStart: string,
  rangeEnd: string,
  businessDateToday: string
): {
  days: DailyMetricsBucket[];
  allIssues: MorningFiveDataQualityIssue[];
  ledgerTotalRoomNetInPeriod: number;
} {
  const { hotel, rooms, reservations, ledgerEntries, roomBlockings = [], oooHistory = [] } = input;
  const oooByDate = buildOooRoomsByDate(rooms, roomBlockings, oooHistory, businessDateToday);

  const resById = new Map<string, Reservation>();
  const activeReservations: Reservation[] = [];
  for (const res of reservations || []) {
    if (!res || !res.id) continue;
    resById.set(res.id, res);
    if (res.status === 'cancelled' || res.status === 'no_show') continue;
    activeReservations.push(res);
  }

  // Detect which reservations have separate tax debits in ledger (exclusive mode)
  const validLedger = (ledgerEntries || []).filter((e) => e && isValidPostedLedgerEntry(e));
  const resWithSeparateTax = new Set<string>();
  for (const e of validLedger) {
    if (e.reservationId && String(e.category || '').toLowerCase().trim() === 'tax') {
      resWithSeparateTax.add(e.reservationId);
    }
  }

  // Group valid room & revenue ledger entries by businessDate -> reservationId
  type ResDayLedger = {
    roomNet: number;
    hasPostedRoomCharge: boolean;
    hasRateAdj: boolean;
    missingSnapshot: boolean;
  };
  const roomLedgerByDayAndRes = new Map<string, Map<string, ResDayLedger>>();
  const fnbNetByDay = new Map<string, number>();
  const otherNetByDay = new Map<string, number>();
  const ledgerTotalByDay = new Map<string, number>();

  for (const entry of validLedger) {
    if (isActualPaymentLedgerEntry(entry)) continue;
    const cat = String(entry.category || '').toLowerCase().trim();
    if (EXCLUDED_NON_REVENUE_CATEGORIES.has(cat) && !isRateAdjustmentEntry(entry)) continue;

    const bizDate = getEntryBusinessDate(entry, hotel);
    if (!bizDate || bizDate < rangeStart || bizDate > rangeEnd) continue;

    const linkedRes = entry.reservationId ? resById.get(entry.reservationId) : undefined;
    if (linkedRes && (linkedRes.status === 'cancelled' || linkedRes.status === 'no_show')) {
      continue;
    }

    if (isRoomDebitOrAdjustment(entry) || cat === 'discount') {
      // Only attribute discount to room if not explicitly restaurant/F&B discount
      const descLower = String(entry.description || '').toLowerCase();
      if (cat === 'discount' && (descLower.includes('restaurant') || descLower.includes('f&b'))) {
        fnbNetByDay.set(bizDate, round2((fnbNetByDay.get(bizDate) || 0) - Math.abs(Number(entry.amount) || 0)));
        continue;
      }

      const resKey = entry.reservationId || '__unlinked_room__';
      const { netSigned, missingTaxSnapshot } = resolveNetRoomLedgerAmount(
        entry,
        linkedRes,
        hotel,
        validLedger,
        Boolean(entry.reservationId && resWithSeparateTax.has(entry.reservationId))
      );

      if (!roomLedgerByDayAndRes.has(bizDate)) roomLedgerByDayAndRes.set(bizDate, new Map());
      const dayMap = roomLedgerByDayAndRes.get(bizDate)!;
      const cur = dayMap.get(resKey) || {
        roomNet: 0,
        hasPostedRoomCharge: false,
        hasRateAdj: false,
        missingSnapshot: false,
      };
      cur.roomNet = round2(cur.roomNet + netSigned);
      if (entry.type === 'debit' && !isRateAdjustmentEntry(entry) && cat === 'room') {
        cur.hasPostedRoomCharge = true;
      }
      if (isRateAdjustmentEntry(entry)) {
        cur.hasRateAdj = true;
      }
      if (missingTaxSnapshot) cur.missingSnapshot = true;
      dayMap.set(resKey, cur);

      ledgerTotalByDay.set(bizDate, round2((ledgerTotalByDay.get(bizDate) || 0) + netSigned));
      continue;
    }

    if (FNB_CATEGORIES.has(cat)) {
      const split =
        entry.type === 'debit'
          ? resolveFnbDebitTaxSplit(entry, hotel, validLedger)
          : { preTaxAmount: -(Number(entry.amount) || 0), embeddedExclusiveTax: 0 };
      fnbNetByDay.set(bizDate, round2((fnbNetByDay.get(bizDate) || 0) + split.preTaxAmount));
      continue;
    }

    // Other ancillary revenue (laundry, spa, transport, extras)
    const amtSigned = (entry.type === 'credit' ? -1 : 1) * (Number(entry.amount) || 0);
    otherNetByDay.set(bizDate, round2((otherNetByDay.get(bizDate) || 0) + amtSigned));
  }

  // Attribute actual stay nights for complimentary tracking and unposted-night auditing
  const stayResByDay = new Map<string, Set<string>>();
  for (const res of activeReservations) {
    if (res.status !== 'checked_in' && res.status !== 'checked_out') continue;
    const ci = normalizeDateStr(res.checkIn);
    const co = normalizeDateStr(res.checkOut);
    if (!ci) continue;

    // Last billable stay night: max(checkOut - 1, overstay-extended last night)
    const scheduledLastNight = co && co > ci ? shiftDateStr(co, -1) : ci;
    const overstay = Math.max(0, Number(res.overstayNights || 0));
    let lastNight = overstay > 0 && co ? shiftDateStr(co, overstay - 1) : scheduledLastNight;
    if (res.status === 'checked_in' && businessDateToday > lastNight) {
      // Currently checked-in past checkout up to previous night / today
      lastNight = businessDateToday;
    }
    const clampedStart = ci > rangeStart ? ci : rangeStart;
    const clampedEnd = lastNight < rangeEnd ? lastNight : rangeEnd;
    if (clampedEnd < clampedStart) continue;

    for (const d of enumerateDateRange(clampedStart, clampedEnd, 400)) {
      if (!stayResByDay.has(d)) stayResByDay.set(d, new Set());
      stayResByDay.get(d)!.add(res.id);
    }
  }

  const allDates = enumerateDateRange(rangeStart, rangeEnd, 400);
  const days: DailyMetricsBucket[] = [];
  const allIssues: MorningFiveDataQualityIssue[] = [];
  let ledgerTotalRoomNetInPeriod = 0;

  for (const dateStr of allDates) {
    const oooCount = Math.min(rooms.length, oooByDate.get(dateStr)?.size || 0);
    const avail = Math.max(0, rooms.length - oooCount);
    const dayLedgerMap = roomLedgerByDayAndRes.get(dateStr) || new Map<string, ResDayLedger>();
    const stayingIds = stayResByDay.get(dateStr) || new Set<string>();

    const paidRoomKeys = new Set<string>();
    const compRoomKeys = new Set<string>();
    const channelStats = new Map<string, { roomsSold: number; netRoomRevenue: number }>();
    const dayIssues: MorningFiveDataQualityIssue[] = [];
    let dayRoomRev = 0;
    let missingSnapCount = 0;

    // Track all reservationIds touched by ledger on this day
    for (const [resId, entryAgg] of dayLedgerMap.entries()) {
      const res = resId !== '__unlinked_room__' ? resById.get(resId) : undefined;
      if (isComplimentaryOrHouseUse(res)) {
        const roomKey = res?.roomId || res?.roomNumber || resId;
        compRoomKeys.add(roomKey);
        continue;
      }

      dayRoomRev = round2(dayRoomRev + entryAgg.roomNet);
      if (entryAgg.missingSnapshot) missingSnapCount += 1;

      const isPaidSold = entryAgg.hasPostedRoomCharge || entryAgg.roomNet > 0;
      const channel = getNormalizedChannelName(res);
      if (!channelStats.has(channel)) {
        channelStats.set(channel, { roomsSold: 0, netRoomRevenue: 0 });
      }
      const ch = channelStats.get(channel)!;
      ch.netRoomRevenue = round2(ch.netRoomRevenue + entryAgg.roomNet);

      if (isPaidSold) {
        const roomKey = res?.roomId || res?.roomNumber || resId;
        if (!paidRoomKeys.has(roomKey)) {
          paidRoomKeys.add(roomKey);
          ch.roomsSold += 1;
        }
      }
    }

    // Check active stay nights with ZERO posted room charge (D2 complimentary vs unposted audit issue)
    for (const stayResId of stayingIds) {
      const res = resById.get(stayResId);
      if (!res) continue;
      const roomKey = res.roomId || res.roomNumber || res.id;

      if (isComplimentaryOrHouseUse(res)) {
        if (!paidRoomKeys.has(roomKey)) {
          compRoomKeys.add(roomKey);
        }
        continue;
      }

      if (!dayLedgerMap.has(stayResId)) {
        // Only flag unposted nights for closed days (past dates) so today live pre-audit is not noisy
        if (dateStr < businessDateToday) {
          const iss: MorningFiveDataQualityIssue = {
            code: 'unposted_night',
            date: dateStr,
            reservationId: res.id,
            guestName: res.guestName,
            roomNumber: res.roomNumber,
            message: `Room ${res.roomNumber || '?'} (${res.guestName || 'Guest'}) checked in on ${dateStr} with no posted room charge.`,
          };
          dayIssues.push(iss);
          allIssues.push(iss);
        }
      }
    }

    const dayLedgerSum = ledgerTotalByDay.get(dateStr) || 0;
    ledgerTotalRoomNetInPeriod = round2(ledgerTotalRoomNetInPeriod + dayLedgerSum);

    days.push({
      date: dateStr,
      roomsTotal: rooms.length,
      oooRooms: oooCount,
      roomsAvailable: avail,
      paidRoomNights: paidRoomKeys.size,
      compRoomNights: compRoomKeys.size,
      netRoomRevenue: dayRoomRev,
      netFnbRevenue: fnbNetByDay.get(dateStr) || 0,
      netOtherRevenue: otherNetByDay.get(dateStr) || 0,
      unpostedIssues: dayIssues,
      missingSnapshotCount: missingSnapCount,
      channelStats,
    });
  }

  return { days, allIssues, ledgerTotalRoomNetInPeriod };
}

function aggregateDaysToCore(days: DailyMetricsBucket[]): MorningFiveCoreMetrics {
  const roomsTotal = days[0]?.roomsTotal || 0;
  const roomsTotalNights = days.reduce((s, d) => s + d.roomsTotal, 0);
  const oooRoomNights = days.reduce((s, d) => s + d.oooRooms, 0);
  const roomsAvailable = days.reduce((s, d) => s + d.roomsAvailable, 0);
  const roomsSold = days.reduce((s, d) => s + d.paidRoomNights, 0);
  const compRooms = days.reduce((s, d) => s + d.compRoomNights, 0);

  const netRoomRevenue = roundHalfUp(
    days.reduce((s, d) => s + d.netRoomRevenue, 0),
    2
  );
  const netFnbRevenue = roundHalfUp(
    days.reduce((s, d) => s + d.netFnbRevenue, 0),
    2
  );
  const netOtherRevenue = roundHalfUp(
    days.reduce((s, d) => s + d.netOtherRevenue, 0),
    2
  );
  const netTotalRevenue = roundHalfUp(netRoomRevenue + netFnbRevenue + netOtherRevenue, 2);

  const occupancyPct =
    roomsAvailable > 0 ? roundHalfUp((roomsSold / roomsAvailable) * 100, 1) : null;
  const adr = roomsSold > 0 ? roundHalfUp(netRoomRevenue / roomsSold, 2) : null;
  const revpar = roomsAvailable > 0 ? roundHalfUp(netRoomRevenue / roomsAvailable, 2) : null;

  return {
    roomsTotal,
    roomsTotalNights,
    oooRoomNights,
    roomsAvailable,
    roomsSold,
    compRooms,
    occupancyPct,
    netRoomRevenue,
    netFnbRevenue,
    netOtherRevenue,
    netTotalRevenue,
    adr,
    revpar,
  };
}

function buildComparison(
  current: MorningFiveCoreMetrics,
  prior: MorningFiveCoreMetrics,
  previousStartDate: string,
  previousEndDate: string,
  currentGopPct: number | null = null,
  priorGopPct: number | null = null
): MorningFivePeriodComparison {
  const occupancyPctDelta =
    current.occupancyPct !== null && prior.occupancyPct !== null
      ? roundHalfUp(current.occupancyPct - prior.occupancyPct, 1)
      : null;

  const adrDeltaPct =
    current.adr !== null && prior.adr !== null && prior.adr > 0
      ? roundHalfUp(((current.adr - prior.adr) / prior.adr) * 100, 1)
      : null;

  const revparDeltaPct =
    current.revpar !== null && prior.revpar !== null && prior.revpar > 0
      ? roundHalfUp(((current.revpar - prior.revpar) / prior.revpar) * 100, 1)
      : null;

  const gopPctDelta =
    currentGopPct !== null && priorGopPct !== null
      ? roundHalfUp(currentGopPct - priorGopPct, 1)
      : null;

  return {
    previousStartDate,
    previousEndDate,
    occupancyPctDelta,
    adrDeltaPct,
    revparDeltaPct,
    gopPctDelta,
  };
}

function computeGopForMonth(
  month: string,
  throughDate: string,
  daysSeries: DailyMetricsBucket[],
  expenseEntries: MorningFiveExpenseEntry[]
): MorningFiveGopMtdSummary {
  const monthStart = `${month}-01`;
  const monthDays = daysSeries.filter((d) => d.date >= monthStart && d.date <= throughDate);
  const mtdTotalNetRevenue = roundHalfUp(
    monthDays.reduce((s, d) => s + d.netRoomRevenue + d.netFnbRevenue + d.netOtherRevenue, 0),
    2
  );

  const monthExpenses = (expenseEntries || []).filter((exp) => {
    const expDate = normalizeDateStr(exp.date);
    const expMonth = exp.month || (expDate ? expDate.slice(0, 7) : '');
    if (expMonth !== month) return false;
    if (expDate && expDate > throughDate) return false;
    return true;
  });

  if (monthExpenses.length === 0) {
    return {
      month,
      hasExpenseData: false,
      expenseEntriesCount: 0,
      mtdTotalNetRevenue,
      departmentalExpenses: null,
      undistributedExpenses: null,
      totalOperatingExpenses: null,
      excludedBelowGopExpenses: null,
      gopAmount: null,
      gopPct: null,
    };
  }

  let departmental = 0;
  let undistributed = 0;
  let excluded = 0;

  for (const exp of monthExpenses) {
    const amt = round2(Number(exp.amount) || 0);
    if (exp.excludedFromGop) {
      excluded = round2(excluded + amt);
      continue;
    }
    if (exp.usaliGroup === 'departmental') {
      departmental = round2(departmental + amt);
    } else {
      undistributed = round2(undistributed + amt);
    }
  }

  const totalOpEx = roundHalfUp(departmental + undistributed, 2);
  const gopAmount = roundHalfUp(mtdTotalNetRevenue - totalOpEx, 2);
  const gopPct =
    mtdTotalNetRevenue > 0 ? roundHalfUp((gopAmount / mtdTotalNetRevenue) * 100, 1) : null;

  return {
    month,
    hasExpenseData: true,
    expenseEntriesCount: monthExpenses.length,
    mtdTotalNetRevenue,
    departmentalExpenses: roundHalfUp(departmental, 2),
    undistributedExpenses: roundHalfUp(undistributed, 2),
    totalOperatingExpenses: totalOpEx,
    excludedBelowGopExpenses: roundHalfUp(excluded, 2),
    gopAmount,
    gopPct,
  };
}

export function computeReviewSummary(
  reviewMetrics: ReviewPlatformMetric[] = [],
  reviewIntegrations: ReviewIntegrationConfig[] = []
): MorningFiveReviewSummary {
  const validMetrics = (reviewMetrics || []).filter(
    (m) => m && Number.isFinite(Number(m.ratingRaw)) && Number(m.scaleMax) > 0
  );
  const integrationsConfiguredCount = (reviewIntegrations || []).filter(
    (i) => i && i.enabled && Boolean(i.externalPropertyId)
  ).length;

  if (validMetrics.length === 0) {
    return {
      hasReviewData: false,
      weightedScoreOutOf5: null,
      weightedScoreOutOf10: null,
      deltaOutOf5: null,
      totalReviews: 0,
      platforms: [],
      integrationsConfiguredCount,
    };
  }

  let totalWeight = 0;
  let weightedSumOutOf5 = 0;
  let priorWeight = 0;
  let priorWeightedSumOutOf5 = 0;
  let totalReviews = 0;

  const platforms = validMetrics.map((m) => {
    const scale: 5 | 10 = m.scaleMax === 10 ? 10 : 5;
    const raw = Number(m.ratingRaw);
    const outOf5 = scale === 10 ? raw / 2 : raw;
    const count = Math.max(0, Math.floor(Number(m.reviewCount) || 0));
    const weight = count > 0 ? count : 1;

    totalWeight += weight;
    weightedSumOutOf5 += outOf5 * weight;
    totalReviews += count;

    if (typeof m.previousRatingRaw === 'number' && Number.isFinite(m.previousRatingRaw)) {
      const prevOutOf5 = scale === 10 ? m.previousRatingRaw / 2 : m.previousRatingRaw;
      priorWeight += weight;
      priorWeightedSumOutOf5 += prevOutOf5 * weight;
    }

    return {
      platform: m.platform,
      platformLabel: m.platformLabel || m.platform,
      ratingRaw: roundHalfUp(raw, 2),
      scaleMax: scale,
      normalizedOutOf5: roundHalfUp(outOf5, 2),
      reviewCount: count,
      sourceType: m.sourceType,
      lastSyncedAt: m.lastSyncedAt,
    };
  });

  const weightedScoreOutOf5 = totalWeight > 0 ? roundHalfUp(weightedSumOutOf5 / totalWeight, 2) : null;
  const weightedScoreOutOf10 =
    weightedScoreOutOf5 !== null ? roundHalfUp(weightedScoreOutOf5 * 2, 2) : null;

  const deltaOutOf5 =
    weightedScoreOutOf5 !== null && priorWeight > 0
      ? roundHalfUp(weightedScoreOutOf5 - priorWeightedSumOutOf5 / priorWeight, 2)
      : null;

  return {
    hasReviewData: true,
    weightedScoreOutOf5,
    weightedScoreOutOf10,
    deltaOutOf5,
    totalReviews,
    platforms,
    integrationsConfiguredCount,
  };
}

function buildChannelAdrRows(
  days: DailyMetricsBucket[],
  totalRoomsSold: number
): MorningFiveChannelAdrRow[] {
  const agg = new Map<string, { roomsSold: number; netRoomRevenue: number }>();
  for (const d of days) {
    for (const [ch, stats] of d.channelStats.entries()) {
      const prev = agg.get(ch) || { roomsSold: 0, netRoomRevenue: 0 };
      prev.roomsSold += stats.roomsSold;
      prev.netRoomRevenue = round2(prev.netRoomRevenue + stats.netRoomRevenue);
      agg.set(ch, prev);
    }
  }

  return Array.from(agg.entries())
    .map(([channel, stats]) => ({
      channel,
      roomsSold: stats.roomsSold,
      netRoomRevenue: roundHalfUp(stats.netRoomRevenue, 2),
      adr: stats.roomsSold > 0 ? roundHalfUp(stats.netRoomRevenue / stats.roomsSold, 2) : null,
      sharePct: totalRoomsSold > 0 ? roundHalfUp((stats.roomsSold / totalRoomsSold) * 100, 1) : 0,
    }))
    .sort((a, b) => b.netRoomRevenue - a.netRoomRevenue);
}

function buildBenchmarkSummary(
  current: MorningFiveCoreMetrics,
  window: MorningFiveDateWindow,
  benchmarks: CompetitorBenchmark[] = []
): MorningFiveBenchmarkSummary {
  if (!benchmarks || benchmarks.length === 0) {
    return {
      hasBenchmark: false,
      periodDate: null,
      compSetName: null,
      compOccupancyPct: null,
      compAdr: null,
      compRevpar: null,
      mpi: null,
      ari: null,
      rgi: null,
    };
  }

  const endMonth = window.endDate.slice(0, 7);
  const match =
    benchmarks.find((b) => b.periodDate === window.endDate) ||
    benchmarks.find((b) => b.periodDate === endMonth) ||
    [...benchmarks].sort((a, b) => b.periodDate.localeCompare(a.periodDate))[0];

  if (!match) {
    return {
      hasBenchmark: false,
      periodDate: null,
      compSetName: null,
      compOccupancyPct: null,
      compAdr: null,
      compRevpar: null,
      mpi: null,
      ari: null,
      rgi: null,
    };
  }

  const mpi =
    current.occupancyPct !== null && match.compOccupancyPct > 0
      ? roundHalfUp((current.occupancyPct / match.compOccupancyPct) * 100, 1)
      : null;
  const ari =
    current.adr !== null && match.compAdr > 0
      ? roundHalfUp((current.adr / match.compAdr) * 100, 1)
      : null;
  const rgi =
    current.revpar !== null && match.compRevpar > 0
      ? roundHalfUp((current.revpar / match.compRevpar) * 100, 1)
      : null;

  return {
    hasBenchmark: true,
    periodDate: match.periodDate,
    compSetName: match.compSetName || 'Comp Set',
    compOccupancyPct: roundHalfUp(match.compOccupancyPct, 1),
    compAdr: roundHalfUp(match.compAdr, 2),
    compRevpar: roundHalfUp(match.compRevpar, 2),
    mpi,
    ari,
    rgi,
  };
}

/**
 * Computes the authoritative Morning Five KPI snapshot for any hotel dataset.
 */
export function computeMorningFiveSnapshot(input: ComputeMorningFiveInput): MorningFiveSnapshot {
  const now = input.now || new Date();
  const preset: MorningFivePeriodPreset = input.preset || 'yesterday';
  const window = resolveMorningFiveDateWindow(
    preset,
    input.hotel,
    input.startDate,
    input.endDate,
    now
  );

  // Previous equal-length window
  const prevEnd = shiftDateStr(window.startDate, -1);
  const prevStart = shiftDateStr(prevEnd, -(window.daysCount - 1));

  // Same window last year (approx -364 days to preserve weekday alignment)
  const yoyStart = shiftDateStr(window.startDate, -364);
  const yoyEnd = shiftDateStr(window.endDate, -364);

  // MTD month + prior month for GOP % delta
  const mtdMonth = window.endDate.slice(0, 7);
  const mtdStart = `${mtdMonth}-01`;
  const [yr, mo] = mtdMonth.split('-').map(Number);
  const prevMoDate = new Date(Date.UTC(yr, mo - 2, 1));
  const prevMonthStr = `${prevMoDate.getUTCFullYear()}-${String(prevMoDate.getUTCMonth() + 1).padStart(2, '0')}`;
  const prevMonthStart = `${prevMonthStr}-01`;
  const prevMonthLastDay = new Date(Date.UTC(yr, mo - 1, 0)).toISOString().slice(0, 10);

  // Sparkline covers 30 days ending on window.endDate
  const sparkStart = shiftDateStr(window.endDate, -29);

  // Compute daily series across main + prev + spark + MTD in one pass
  const mainRangeCandidates = [window.startDate, prevStart, mtdStart, prevMonthStart, sparkStart];
  const minMainDate = mainRangeCandidates.reduce((a, b) => (a < b ? a : b));
  const maxMainDate = [window.endDate, prevEnd, prevMonthLastDay].reduce((a, b) => (a > b ? a : b));

  const mainSeries = computeDailySeries(input, minMainDate, maxMainDate, window.businessDateToday);
  const yoySeries = computeDailySeries(input, yoyStart, yoyEnd, window.businessDateToday);

  const curDays = mainSeries.days.filter((d) => d.date >= window.startDate && d.date <= window.endDate);
  const prevDays = mainSeries.days.filter((d) => d.date >= prevStart && d.date <= prevEnd);
  const yoyDays = yoySeries.days;
  const sparkDays = mainSeries.days.filter((d) => d.date >= sparkStart && d.date <= window.endDate);

  const current = aggregateDaysToCore(curDays);
  const previous = aggregateDaysToCore(prevDays);
  const yoy = aggregateDaysToCore(yoyDays);

  const gopMtd = computeGopForMonth(
    mtdMonth,
    window.endDate,
    mainSeries.days,
    input.expenseEntries || []
  );
  const gopPrevMonth = computeGopForMonth(
    prevMonthStr,
    prevMonthLastDay,
    mainSeries.days,
    input.expenseEntries || []
  );

  const vsPrevious = buildComparison(
    current,
    previous,
    prevStart,
    prevEnd,
    gopMtd.gopPct,
    gopPrevMonth.gopPct
  );
  const vsYoy = buildComparison(current, yoy, yoyStart, yoyEnd, null, null);

  const reviews = computeReviewSummary(input.reviewMetrics, input.reviewIntegrations);
  const channelAdr = buildChannelAdrRows(curDays, current.roomsSold);
  const benchmarks = buildBenchmarkSummary(current, window, input.competitorBenchmarks);

  const sparkline30d: MorningFiveSparklinePoint[] = sparkDays.map((d) => ({
    date: d.date,
    occupancyPct:
      d.roomsAvailable > 0 ? roundHalfUp((d.paidRoomNights / d.roomsAvailable) * 100, 1) : null,
    adr: d.paidRoomNights > 0 ? roundHalfUp(d.netRoomRevenue / d.paidRoomNights, 2) : null,
    revpar:
      d.roomsAvailable > 0 ? roundHalfUp(d.netRoomRevenue / d.roomsAvailable, 2) : null,
    roomsSold: d.paidRoomNights,
    roomsAvailable: d.roomsAvailable,
  }));

  const currentIssues = curDays.flatMap((d) => d.unpostedIssues);
  const accruedNet = current.netRoomRevenue ?? 0;
  // Compare period ledger room net sum across days in [window.startDate..window.endDate]
  const curLedgerNet = roundHalfUp(
    curDays.reduce((s, d) => s + d.netRoomRevenue, 0),
    2
  );
  const reconciliationDiff = roundHalfUp(curLedgerNet - accruedNet, 2);
  const reconciledToKobo = Math.abs(toKobo(reconciliationDiff)) === 0;

  if (!reconciledToKobo) {
    currentIssues.push({
      code: 'reconciliation_diff',
      date: window.endDate,
      message: `Period room accrual differs from ledger sum by ${reconciliationDiff.toFixed(2)}.`,
      amountDiff: reconciliationDiff,
    });
  }

  return {
    id: `${window.preset}_${window.startDate}_${window.endDate}`,
    hotelId: input.hotel.id,
    window,
    current,
    vsPrevious,
    vsYoy,
    gopMtd,
    reviews,
    channelAdr,
    benchmarks,
    dataQuality: {
      unpostedRoomNightsCount: curDays.reduce((s, d) => s + d.unpostedIssues.length, 0),
      ledgerRoomNetRevenue: curLedgerNet,
      accruedNightRoomNetRevenue: accruedNet,
      reconciliationDiff,
      reconciledToKobo,
      issues: currentIssues,
    },
    sparkline30d,
    asOfTimestamp: now.toISOString(),
    computedAt: new Date().toISOString(),
    computedBy: input.actor || 'system',
    isImmutableClosedDay: window.preset === 'yesterday' && !window.isLivePartial,
    financialsRedacted: false,
  };
}
