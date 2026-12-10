import { addDays, differenceInDays, format, startOfDay } from 'date-fns';
import type { Hotel, LedgerEntry, Reservation, Tax } from '../types';
import {
  calculateBookedRoomTotal,
  getNightlyRateForStayIndex,
  hasReservationRoomTransfer,
} from './rateSnapshot';
import { BillingEngine, getReservationLiveBalance } from './billingEngine';
import { resolveEffectiveReservationTaxes, withEffectiveReservationTaxes } from './taxSnapshot';
import {
  calculateCorporateUnpostedStayBreakdown,
  calculateReservationAccount,
} from './financialUtils';
import { calculateStayDuration, parseTimestampToDate, safeFormatDate } from './dateUtils';
import { isPostedPenaltyLedgerEntry } from './policyUtils';
import {
  computeFolioSummary,
  isRateAdjustmentEntry,
  isValidPostedLedgerEntry,
  type FolioSummary,
} from '../modules/shared/folioSummary';

const getSafeStr = (val: any, fallback = ''): string => {
  if (typeof val === 'string') return val;
  if (val && typeof val === 'object') return String(val.name || val.text || val.description || fallback);
  return String(val || fallback);
};

export function processLedgerTaxes(
  entries: LedgerEntry[],
  taxes: Tax[] = [],
  showOnField: 'showOnReceipt' | 'showOnFolio',
  reservation?: Reservation
): LedgerEntry[] {
  const effectiveTaxes = reservation
    ? resolveEffectiveReservationTaxes(reservation, { taxes } as Hotel, entries).taxes
    : taxes;
  const result: LedgerEntry[] = [];
  const taxEntriesToMerge: { taxEntry: LedgerEntry; targetParentDesc: string }[] = [];

  const nonTaxEntries = entries
    .filter((e) => String(e.category) !== 'tax' || e.type !== 'debit')
    .map((e) => ({ ...e }));

  const taxDebits = entries.filter((e) => String(e.category) === 'tax' && e.type === 'debit');
  const sortedTaxes = [...(effectiveTaxes || [])].sort((a, b) => b.name.length - a.name.length);

  for (const taxEntry of taxDebits) {
    const taxDesc = getSafeStr(taxEntry.description).toLowerCase();
    const matchedTax = sortedTaxes.find((t) =>
      taxDesc.includes((t.name || '').toLowerCase())
    );

    const isVisible = matchedTax ? matchedTax[showOnField] !== false : true;

    if (!isVisible) {
      let parentDesc = '';
      const forIndex = taxDesc.lastIndexOf(' for ');
      if (forIndex !== -1) {
        parentDesc = taxDesc.slice(forIndex + 5).trim();
      }

      taxEntriesToMerge.push({
        taxEntry,
        targetParentDesc: parentDesc.toLowerCase(),
      });
    } else {
      result.push({ ...taxEntry });
    }
  }

  for (const { taxEntry, targetParentDesc } of taxEntriesToMerge) {
    let merged = false;

    const parent = nonTaxEntries.find((parentEntry) => {
      if (parentEntry.type !== 'debit') return false;
      const pDesc = getSafeStr(parentEntry.description).toLowerCase();
      const descMatches =
        pDesc === targetParentDesc ||
        targetParentDesc.includes(pDesc) ||
        pDesc.includes(targetParentDesc);

      const timeMatches =
        parentEntry.timestamp === taxEntry.timestamp ||
        Math.abs(
          parseTimestampToDate(parentEntry.timestamp).getTime() -
            parseTimestampToDate(taxEntry.timestamp).getTime()
        ) < 5000;
      return descMatches && timeMatches;
    });

    if (parent) {
      parent.amount += taxEntry.amount;
      merged = true;
    }

    if (!merged) {
      result.push({ ...taxEntry });
    }
  }

  return [...nonTaxEntries, ...result];
}

/**
 * Safeguard for receipt/display accuracy when a posted room or overstay debit was split to its
 * pre-tax net base (e.g. ₦73,016 from a ₦90,000 inclusive rate) but one or more of its
 * matching [Inclusive] tax ledger entries are missing from the ledger.
 * Pure read-only reconciliation for totals/taxes; never mutates stored data or
 * alters business logic, and only triggers when the posted debit mathematically matches
 * the exact pre-tax split of its gross rate.
 */
export function reconcileMissingRoomInclusiveTaxes(
  entries: LedgerEntry[],
  hotel: Hotel | null | undefined,
  reservation?: Reservation,
  corporateReservations?: Reservation[]
): LedgerEntry[] {
  if (!entries || entries.length === 0 || !hotel) {
    return entries;
  }

  const getActiveRoomInclusiveTaxes = (h: Hotel | null | undefined) =>
    (h?.taxes || []).filter((t) => {
      const status = (t.status || '').toLowerCase().trim();
      const category = (t.category || '').toLowerCase().trim();
      return (
        status === 'active' &&
        Boolean(t.isInclusive) &&
        (t.percentage || 0) > 0 &&
        category !== 'f & b' &&
        category !== 'restaurant' &&
        category !== 'food'
      );
    });

  const existingTaxDebits = entries.filter(
    (e) => e.type === 'debit' && getSafeStr(e.category).toLowerCase() === 'tax'
  );

  const synthesizedTaxes: LedgerEntry[] = [];

  for (const entry of entries) {
    if (entry.type !== 'debit') continue;
    const cat = getSafeStr(entry.category).toLowerCase();
    const isRoomCharge =
      cat === 'room' || entry.chargeType === 'room_rate' || entry.chargeType === 'overstay';
    if (!isRoomCharge || !(entry.amount > 0)) continue;

    const matchedRes =
      reservation && (!entry.reservationId || entry.reservationId === reservation.id)
        ? reservation
        : corporateReservations?.find((r) => r.id === entry.reservationId);

    const entryHotel = matchedRes
      ? withEffectiveReservationTaxes(hotel, matchedRes, entries) || hotel
      : hotel;
    const activeRoomInclusiveTaxes = getActiveRoomInclusiveTaxes(entryHotel);
    if (activeRoomInclusiveTaxes.length === 0) continue;

    const taxFractionSum = activeRoomInclusiveTaxes.reduce(
      (sum, t) => sum + t.percentage / (100 + t.percentage),
      0
    );
    if (taxFractionSum <= 0 || taxFractionSum >= 1) continue;

    const entryDesc = getSafeStr(entry.description).toLowerCase().trim();
    const entryTime = entry.timestamp ? parseTimestampToDate(entry.timestamp).getTime() : NaN;

    const missingTaxes = activeRoomInclusiveTaxes.filter((tax) => {
      const taxNameLower = (tax.name || '').toLowerCase().trim();
      const hasMatchingTax = existingTaxDebits.some((t) => {
        const tDesc = getSafeStr(t.description).toLowerCase();
        if (!tDesc.includes('inclusive')) return false;
        if (taxNameLower && !tDesc.includes(taxNameLower)) return false;

        const forIndex = tDesc.lastIndexOf(' for ');
        if (forIndex === -1) return false;
        const parentDesc = tDesc.slice(forIndex + 5).trim();
        const descMatches =
          parentDesc.length > 0 &&
          (entryDesc === parentDesc || parentDesc.includes(entryDesc) || entryDesc.includes(parentDesc));
        if (!descMatches) return false;

        if (entry.timestamp === t.timestamp) return true;
        if (!isNaN(entryTime) && t.timestamp) {
          const tTime = parseTimestampToDate(t.timestamp).getTime();
          if (!isNaN(tTime)) {
            return Math.abs(entryTime - tTime) < 5000;
          }
        }
        return true;
      });
      return !hasMatchingTax;
    });

    if (missingTaxes.length === 0) continue;

    const candidateGrossRates: number[] = [];
    const appliedRate = Number((entry as any).appliedNightlyRate || 0);
    if (appliedRate > 0) candidateGrossRates.push(appliedRate);

    if (matchedRes) {
      const engineRate = BillingEngine.getNightlyRate(matchedRes, entryHotel, entries);
      if (engineRate > 0 && !candidateGrossRates.includes(engineRate)) {
        candidateGrossRates.push(engineRate);
      }
      const snapshotRates = matchedRes.rateSnapshot?.nightlyRates || [];
      snapshotRates.forEach((sn) => {
        if (sn.rate > 0 && !candidateGrossRates.includes(sn.rate)) {
          candidateGrossRates.push(sn.rate);
        }
      });
    }

    const matchedGross = candidateGrossRates.find((gross) => {
      if (gross <= entry.amount + 0.5) return false;
      const expectedPreTax = gross * (1 - taxFractionSum);
      const tolerance = Math.max(2, gross * 0.005);
      return Math.abs(entry.amount - expectedPreTax) <= tolerance;
    });

    if (!matchedGross) continue;

    for (const tax of missingTaxes) {
      const taxAmount = matchedGross - matchedGross / (1 + tax.percentage / 100);
      synthesizedTaxes.push({
        id: `reconciled-tax-${entry.id || entryDesc}-${tax.id || tax.name}`,
        hotelId: entry.hotelId || entryHotel.id,
        guestId: entry.guestId || matchedRes?.guestId || '',
        reservationId: entry.reservationId || matchedRes?.id,
        corporateId: entry.corporateId,
        type: 'debit',
        category: 'tax',
        amount: taxAmount,
        description: `${tax.name} (${tax.percentage}%) [Inclusive] for ${getSafeStr(entry.description)}`,
        timestamp: entry.timestamp,
        postedBy: entry.postedBy || 'system',
      });
    }
  }

  return synthesizedTaxes.length > 0 ? [...entries, ...synthesizedTaxes] : entries;
}

export interface ReceiptRoomTaxContext {
  activeRoomExclusiveTaxes: Tax[];
  exclusiveRoomTaxRatePct: number;
}

export interface ReceiptUnpostedBookedNightItem {
  nightIndex: number;
  date: Date;
  dateFormatted: string;
  rate: number;
  segment: 'original' | 'extension';
  totalBookedNights: number;
}

export interface ReceiptUnpostedBookedStayResult {
  unpostedNights: ReceiptUnpostedBookedNightItem[];
  unpostedBookedRoomBase: number;
  bookedNightsCount: number;
  postedBookedNightsCount: number;
}

export function isBookedRoomChargeLedgerEntry(
  entry: LedgerEntry,
  reservationId?: string
): boolean {
  if (!entry || entry.type !== 'debit') return false;
  if (reservationId && entry.reservationId && entry.reservationId !== reservationId) return false;
  if (isRateAdjustmentEntry(entry)) return false;
  const desc = getSafeStr(entry.description).toLowerCase();
  const cat = getSafeStr(entry.category).toLowerCase().trim();
  const chargeType = getSafeStr(entry.chargeType).toLowerCase().trim();
  if (chargeType === 'overstay' || desc.includes('overstay')) return false;
  return (
    cat === 'room' ||
    chargeType === 'room_rate' ||
    chargeType === 'stay_extension' ||
    chargeType === 'extension'
  );
}

/**
 * Pure, read-only resolver for unposted booked & stay-extension nights on a reservation.
 * Ensures that stay extensions and future unposted nights appear accurately on receipts
 * even after partial ledger entries (Night 1, payments, F&B, transfers) already exist,
 * while never double-counting posted nights and never inflating transferred reservations
 * with stale pre-transfer `reservation.totalAmount`.
 */
export function computeReceiptUnpostedBookedNights(params: {
  reservation: Reservation;
  hotel: Hotel;
  reconciledEntries: LedgerEntry[];
  postedBookedRoomDebits?: LedgerEntry[];
  folioType?: 'guest' | 'company' | 'all';
  currentTime?: Date;
}): ReceiptUnpostedBookedStayResult {
  const { reservation, hotel, reconciledEntries, folioType = 'all', currentTime } = params;

  if (
    !reservation ||
    reservation.status === 'no_show' ||
    reservation.status === 'cancelled' ||
    (reservation.corporateId && folioType === 'guest')
  ) {
    return {
      unpostedNights: [],
      unpostedBookedRoomBase: 0,
      bookedNightsCount: 0,
      postedBookedNightsCount: 0,
    };
  }

  const scopedPostedBookedDebits = (
    params.postedBookedRoomDebits ||
    reconciledEntries.filter((e) => isBookedRoomChargeLedgerEntry(e, reservation.id))
  ).filter((e) => !reservation.id || !e.reservationId || e.reservationId === reservation.id);

  const duration = calculateStayDuration(
    reservation.checkIn,
    reservation.checkOut,
    reservation.overstayNights,
    reservation.status,
    { hotel, res: reservation, ...(currentTime ? { currentTime } : {}) }
  );
  const bookedNightsCount = Math.max(1, duration.bookedNights || reservation.nights || 1);

  // Checked-out stays with posted room charges strictly reflect their final posted room ledger
  if (reservation.status === 'checked_out' && scopedPostedBookedDebits.length > 0) {
    return {
      unpostedNights: [],
      unpostedBookedRoomBase: 0,
      bookedNightsCount,
      postedBookedNightsCount: scopedPostedBookedDebits.length,
    };
  }

  // Checked-in stays with Auto Night Deduction explicitly paused do not project unposted nights
  if (
    reservation.status === 'checked_in' &&
    reservation.autoNightDeduction === false &&
    scopedPostedBookedDebits.length > 0
  ) {
    return {
      unpostedNights: [],
      unpostedBookedRoomBase: 0,
      bookedNightsCount,
      postedBookedNightsCount: scopedPostedBookedDebits.length,
    };
  }

  const checkInDate = parseTimestampToDate(reservation.checkIn);
  const hasValidCheckIn = Boolean(checkInDate && !isNaN(checkInDate.getTime()) && checkInDate.getTime() > 0);
  const usedDebitIndices = new Set<number>();
  const matchedNightIndices = new Set<number>();

  // Pass 1: Match explicitly indexed or date-tagged posted room charges
  for (let nightIndex = 1; nightIndex <= bookedNightsCount; nightIndex++) {
    const nightDate = hasValidCheckIn ? addDays(checkInDate, nightIndex - 1) : new Date();
    const dateYmd = hasValidCheckIn ? format(nightDate, 'yyyy-MM-dd') : '';
    const dateFormatted = hasValidCheckIn ? safeFormatDate(nightDate, 'MMM dd, yyyy', '') : '';
    const nightRegex = new RegExp(`\\bnight\\s*${nightIndex}(?:\\s+of\\s+\\d+|\\b)`, 'i');

    const matchIdx = scopedPostedBookedDebits.findIndex((debit, idx) => {
      if (usedDebitIndices.has(idx)) return false;
      if (reservation.id && debit.referenceId === `${reservation.id}_NIGHT_${nightIndex}`) {
        return true;
      }
      if (dateYmd && debit.chargePeriodStart) {
        const periodDay = safeFormatDate(debit.chargePeriodStart, 'yyyy-MM-dd', '');
        if (periodDay && periodDay === dateYmd) return true;
      }
      const desc = getSafeStr(debit.description);
      if (dateFormatted && desc.includes(dateFormatted)) return true;
      if (nightRegex.test(desc)) return true;
      return false;
    });

    if (matchIdx !== -1) {
      usedDebitIndices.add(matchIdx);
      matchedNightIndices.add(nightIndex);
    }
  }

  // Pass 2: Assign any remaining legacy/undated posted room debits positionally
  for (let idx = 0; idx < scopedPostedBookedDebits.length; idx++) {
    if (usedDebitIndices.has(idx)) continue;
    for (let nightIndex = 1; nightIndex <= bookedNightsCount; nightIndex++) {
      if (!matchedNightIndices.has(nightIndex)) {
        matchedNightIndices.add(nightIndex);
        usedDebitIndices.add(idx);
        break;
      }
    }
  }

  const fallbackSingleRate =
    reservation.originalNightlyRate ||
    reservation.nightlyRate ||
    (reservation.nights ? (reservation.totalAmount || 0) / reservation.nights : 0);

  const unpostedNights: ReceiptUnpostedBookedNightItem[] = [];
  for (let nightIndex = 1; nightIndex <= bookedNightsCount; nightIndex++) {
    if (matchedNightIndices.has(nightIndex)) continue;

    const nightDate = hasValidCheckIn ? addDays(checkInDate, nightIndex - 1) : new Date();
    const dateFormatted = hasValidCheckIn
      ? safeFormatDate(nightDate, 'MMM dd, yyyy', 'Date N/A')
      : 'Date N/A';

    const nightSnapshot = getNightlyRateForStayIndex(
      reservation,
      nightIndex,
      hotel,
      reconciledEntries
    );
    const resolvedRate = Number(
      (nightSnapshot?.rate > 0 ? nightSnapshot.rate : fallbackSingleRate) || 0
    );

    if (resolvedRate <= 0.01 && bookedNightsCount > 1 && nightIndex === bookedNightsCount) {
      continue;
    }

    unpostedNights.push({
      nightIndex,
      date: nightDate,
      dateFormatted,
      rate: Number(resolvedRate.toFixed(2)),
      segment: nightSnapshot?.segment === 'extension' ? 'extension' : 'original',
      totalBookedNights: bookedNightsCount,
    });
  }

  const unpostedBookedRoomBase = Number(
    unpostedNights.reduce((sum, n) => sum + n.rate, 0).toFixed(2)
  );

  return {
    unpostedNights,
    unpostedBookedRoomBase,
    bookedNightsCount,
    postedBookedNightsCount: scopedPostedBookedDebits.length,
  };
}

export function getActiveRoomExclusiveTaxes(hotel: Hotel | null | undefined): ReceiptRoomTaxContext {
  const activeRoomExclusiveTaxes = (hotel?.taxes || []).filter((t) => {
    const status = (t.status || '').toLowerCase().trim();
    const category = (t.category || '').toLowerCase().trim();
    return (
      status === 'active' &&
      !t.isInclusive &&
      (Number(t.percentage) || 0) > 0 &&
      category !== 'restaurant' &&
      category !== 'f & b' &&
      category !== 'food' &&
      category !== 'service'
    );
  });
  const exclusiveRoomTaxRatePct = activeRoomExclusiveTaxes.reduce(
    (sum, t) => sum + (Number(t.percentage) || 0),
    0
  );
  return { activeRoomExclusiveTaxes, exclusiveRoomTaxRatePct };
}

/**
 * Pure, read-only calculation of unposted room accommodation base for ReceiptGenerator.
 * Never mutates Firestore or alters PMS business logic — only ensures stay extensions,
 * updated extension nightly rates, and pre-checkout room totals appear accurately on receipts.
 */
export function computeReceiptUnpostedRoomBase(params: {
  reservation: Reservation;
  hotel: Hotel;
  reconciledEntries: LedgerEntry[];
  roomDebits: LedgerEntry[];
  reconstructedRoomDebits: LedgerEntry[];
  folioType?: 'guest' | 'company' | 'all';
}): {
  unpostedRoomBase: number;
  postedRoomAmount: number;
  targetRoomBase: number;
  totalNights: number;
  bookedNightsCount: number;
  postedNightsCount: number;
} {
  const {
    reservation,
    hotel,
    reconciledEntries,
    roomDebits,
    reconstructedRoomDebits,
    folioType = 'all',
  } = params;

  const resAccount = calculateReservationAccount(reservation, hotel, reconciledEntries);
  const totalNights = resAccount.totalNights || reservation.nights || 1;
  const bookedNightsCount = resAccount.bookingNights || reservation.nights || 1;
  const postedNightsCount = roomDebits.length;

  const postedRoomAmount =
    reconstructedRoomDebits.length > 0
      ? reconstructedRoomDebits.reduce((sum, e) => sum + (Number(e.amount) || 0), 0)
      : roomDebits.reduce((sum, e) => sum + (Number(e.amount) || 0), 0);

  // Company-only folio receipts for corporate bookings should not inject guest stay totals
  if (reservation.corporateId && folioType === 'company') {
    if (reservation.status !== 'checked_out' && totalNights > postedNightsCount) {
      const expectedTotalRoom =
        calculateBookedRoomTotal(reservation, bookedNightsCount, hotel, reconciledEntries) +
        (resAccount.totalOverstayCharges || 0);
      return {
        unpostedRoomBase: Math.max(0, Number((expectedTotalRoom - postedRoomAmount).toFixed(2))),
        postedRoomAmount,
        targetRoomBase: expectedTotalRoom,
        totalNights,
        bookedNightsCount,
        postedNightsCount,
      };
    }
    return {
      unpostedRoomBase: 0,
      postedRoomAmount,
      targetRoomBase: postedRoomAmount,
      totalNights,
      bookedNightsCount,
      postedNightsCount,
    };
  }

  const { exclusiveRoomTaxRatePct } = getActiveRoomExclusiveTaxes(hotel);
  const resTotalAmount = Math.max(0, Number(reservation.totalAmount) || 0);
  const hasTransfer = hasReservationRoomTransfer(reservation, hotel, reconciledEntries);

  // Infer the authoritative room base implied by reservation.totalAmount (stripping active exclusive room taxes)
  // Only trust totalAmount when there is no room transfer (transfer stays can carry stale pre-transfer totals).
  const inferredBaseFromTotalAmount =
    !hasTransfer && resTotalAmount > 0
      ? exclusiveRoomTaxRatePct > 0
        ? Number((resTotalAmount / (1 + exclusiveRoomTaxRatePct / 100)).toFixed(2))
        : Number(resTotalAmount.toFixed(2))
      : 0;

  const snapshotRoomTotal =
    calculateBookedRoomTotal(reservation, bookedNightsCount, hotel, reconciledEntries) +
    (resAccount.totalOverstayCharges || 0);

  if (reservation.status !== 'checked_out') {
    const targetRoomBase = Number(
      Math.max(snapshotRoomTotal, inferredBaseFromTotalAmount).toFixed(2)
    );
    const unpostedRoomBase =
      targetRoomBase - postedRoomAmount > 0.01
        ? Number((targetRoomBase - postedRoomAmount).toFixed(2))
        : 0;

    return {
      unpostedRoomBase,
      postedRoomAmount,
      targetRoomBase,
      totalNights,
      bookedNightsCount,
      postedNightsCount,
    };
  }

  // Checked-out fallback when zero room nights exist in ledger
  if (postedNightsCount === 0 && resTotalAmount > 0) {
    const hasExtensions = Boolean(reservation.rateSnapshot?.extensions?.length);
    const stayExclusiveTax = hasExtensions
      ? Number((resTotalAmount - inferredBaseFromTotalAmount).toFixed(2))
      : (reservation.taxDetails || [])
          .filter((t) => !t.isInclusive)
          .reduce((sum, t) => sum + (Number(t.amount) || 0), 0) ||
        Number((resTotalAmount - inferredBaseFromTotalAmount).toFixed(2));
    const base = Math.max(0, Number((resTotalAmount - stayExclusiveTax).toFixed(2)));
    return {
      unpostedRoomBase: base,
      postedRoomAmount: 0,
      targetRoomBase: base,
      totalNights,
      bookedNightsCount,
      postedNightsCount,
    };
  }

  return {
    unpostedRoomBase: 0,
    postedRoomAmount,
    targetRoomBase: postedRoomAmount,
    totalNights,
    bookedNightsCount,
    postedNightsCount,
  };
}

/**
 * Determines whether stored reservation.taxDetails are still aligned with the current
 * receipt subtotal, or have become stale after a stay extension / rate update.
 */
export function shouldUseStoredReservationTax(params: {
  reservation?: Reservation;
  tax: Tax;
  subtotal: number;
  storedTaxAmount: number;
}): boolean {
  const { reservation, tax, subtotal, storedTaxAmount } = params;
  if (!reservation) return false;
  if (reservation.rateSnapshot?.extensions && reservation.rateSnapshot.extensions.length > 0) {
    return false;
  }
  const storedTax = reservation.taxDetails?.find((t) => t.name === tax.name);
  if (storedTax && Boolean((storedTax as any).isInclusive) !== Boolean(tax.isInclusive)) {
    return false;
  }
  if (storedTax && Math.abs((Number((storedTax as any).percentage) || 0) - (Number(tax.percentage) || 0)) > 0.001) {
    return false;
  }
  const pct = Number(tax.percentage) || 0;
  if (pct <= 0) return true;
  const expectedFromSubtotal = tax.isInclusive
    ? subtotal - subtotal / (1 + pct / 100)
    : subtotal * (pct / 100);
  // If stored tax differs meaningfully from subtotal-derived tax (e.g. stay extended or edited),
  // compute dynamically from the updated subtotal so receipt taxes & grand total remain accurate.
  if (Math.abs(expectedFromSubtotal - storedTaxAmount) > 1) {
    return false;
  }
  return true;
}

/**
 * Checks whether a tax applies to room accommodation charges (excludes restaurant-only and service-only taxes).
 */
export function isRoomApplicableTax(tax: Tax): boolean {
  const taxCat = getSafeStr(tax.category).toLowerCase().trim();
  return taxCat !== 'restaurant' && taxCat !== 'f & b' && taxCat !== 'food' && taxCat !== 'service';
}

const isFnbLedgerBucket = (entry: LedgerEntry): boolean => {
  const cat = getSafeStr(entry.category).toLowerCase().trim();
  return (
    cat === 'f & b' ||
    cat === 'f&b' ||
    cat === 'restaurant' ||
    cat === 'food' ||
    cat === 'drink' ||
    cat === 'bar' ||
    cat === 'beverage'
  );
};

export interface FnbDebitTaxSplitResult {
  grossAmount: number;
  preTaxAmount: number;
  embeddedExclusiveTax: number;
  carriesOwnExclusiveTax: boolean;
  embeddedTaxByRuleKey: Record<string, number>;
  unattributedEmbeddedTax: number;
}

const getTaxRuleMatchKey = (t: Pick<Tax, 'id' | 'name'>): string =>
  t.id ? `id:${String(t.id)}` : `name:${getSafeStr(t.name).toLowerCase().trim()}`;

const isFnbApplicableTaxRule = (t: Tax): boolean => {
  const cat = getSafeStr(t.category).toLowerCase().trim();
  return (
    cat === '' ||
    cat === 'all' ||
    cat === 'restaurant' ||
    cat === 'f & b' ||
    cat === 'f&b' ||
    cat === 'food'
  );
};

/**
 * Pure read-only resolver determining whether a posted F&B debit entry already carries its own
 * embedded POS exclusive tax (explicit via taxBreakdown/taxAmount/preTaxAmount or unsplit from POS
 * e.g. "Add More Items") vs requiring folio-level tax calculation.
 * Never mutates ledger data or changes POS/tax business logic.
 */
export function resolveFnbDebitTaxSplit(
  entry: LedgerEntry,
  hotel: Hotel | null | undefined,
  reconciledEntries?: LedgerEntry[],
  options?: { allowLiveTaxModeSync?: boolean }
): FnbDebitTaxSplitResult {
  const grossAmount = Number(entry?.amount) || 0;
  const zeroResult: FnbDebitTaxSplitResult = {
    grossAmount,
    preTaxAmount: grossAmount,
    embeddedExclusiveTax: 0,
    carriesOwnExclusiveTax: false,
    embeddedTaxByRuleKey: {},
    unattributedEmbeddedTax: 0,
  };

  if (!entry || entry.type !== 'debit' || isRateAdjustmentEntry(entry) || !isFnbLedgerBucket(entry)) {
    return zeroResult;
  }
  if (grossAmount <= 0.005) {
    return zeroResult;
  }

  const allowLiveTaxModeSync = options?.allowLiveTaxModeSync ?? true;
  const allTaxes = hotel?.taxes || [];

  // Check 1: If a separate category:'tax' ledger debit was posted alongside this F&B charge,
  // `entry.amount` is already the pre-tax base and ledger tax entries handle its tax.
  const eDesc = getSafeStr(entry.description).toLowerCase().trim();
  const eTime = entry.timestamp ? parseTimestampToDate(entry.timestamp).getTime() : NaN;
  if (reconciledEntries && reconciledEntries.length > 0 && eDesc) {
    const hasSeparateLedgerTax = reconciledEntries.some((t) => {
      if (t.type !== 'debit' || getSafeStr(t.category).toLowerCase() !== 'tax') return false;
      const tDesc = getSafeStr(t.description).toLowerCase();
      const forIdx = tDesc.lastIndexOf(' for ');
      if (forIdx === -1) return false;
      const parentDesc = tDesc.slice(forIdx + 5).trim();
      if (!parentDesc) return false;
      const exactMatch = parentDesc === eDesc;
      const fuzzyMatch = parentDesc.includes(eDesc) || eDesc.includes(parentDesc);
      if (!exactMatch && !fuzzyMatch) return false;

      if (entry.timestamp && t.timestamp) {
        if (entry.timestamp === t.timestamp) return true;
        const tTime = parseTimestampToDate(t.timestamp).getTime();
        if (!isNaN(eTime) && !isNaN(tTime)) {
          return Math.abs(eTime - tTime) < 5000;
        }
      }
      return exactMatch;
    });
    if (hasSeparateLedgerTax) {
      return zeroResult;
    }
  }

  const activeFnbExclusiveTaxes = allTaxes.filter(
    (t) =>
      getSafeStr(t.status).toLowerCase().trim() === 'active' &&
      (Number(t.percentage) || 0) > 0 &&
      !t.isInclusive &&
      isFnbApplicableTaxRule(t)
  );

  const allocateAcrossActiveFnbTaxes = (
    totalTaxToAllocate: number
  ): { byKey: Record<string, number>; unattributed: number } => {
    const byKey: Record<string, number> = {};
    if (totalTaxToAllocate <= 0.005) return { byKey, unattributed: 0 };
    if (activeFnbExclusiveTaxes.length === 0) {
      return { byKey, unattributed: Number(totalTaxToAllocate.toFixed(2)) };
    }
    const pctSum = activeFnbExclusiveTaxes.reduce((s, t) => s + (Number(t.percentage) || 0), 0);
    if (pctSum <= 0) {
      return { byKey, unattributed: Number(totalTaxToAllocate.toFixed(2)) };
    }
    let remaining = Number(totalTaxToAllocate.toFixed(2));
    activeFnbExclusiveTaxes.forEach((t, idx) => {
      const key = getTaxRuleMatchKey(t);
      const share =
        idx === activeFnbExclusiveTaxes.length - 1
          ? Number(remaining.toFixed(2))
          : Number(((totalTaxToAllocate * (Number(t.percentage) || 0)) / pctSum).toFixed(2));
      remaining = Number((remaining - share).toFixed(2));
      byKey[key] = Number(((byKey[key] || 0) + share).toFixed(2));
    });
    return { byKey, unattributed: 0 };
  };

  const entryTaxBreakdown = Array.isArray((entry as any).taxBreakdown)
    ? ((entry as any).taxBreakdown as Array<Record<string, any>>)
    : [];
  const totalOrderAmt = Number((entry as any).totalOrderAmount) || 0;
  const orderScale =
    totalOrderAmt > 0.01 && Math.abs(grossAmount - totalOrderAmt) > 0.05
      ? grossAmount / totalOrderAmt
      : 1;

  // Check 2A: Explicit taxBreakdown metadata (primary POS path from FandB.tsx)
  if (entryTaxBreakdown.length > 0) {
    const embeddedTaxByRuleKey: Record<string, number> = {};
    let unattributedEmbeddedTax = 0;
    let totalExcl = 0;

    for (const tb of entryTaxBreakdown) {
      if (tb?.isInclusive) continue;
      const rawAmt = Number(tb?.amount) || 0;
      if (rawAmt <= 0.005) continue;
      const scaledAmt = Number((rawAmt * orderScale).toFixed(2));
      const tbName = getSafeStr(tb?.name).toLowerCase().trim();
      const matchedRule = allTaxes.find(
        (t) =>
          (tb?.id && t.id && String(t.id) === String(tb.id)) ||
          (tbName && getSafeStr(t.name).toLowerCase().trim() === tbName)
      );

      if (matchedRule && allowLiveTaxModeSync && matchedRule.isInclusive) {
        continue;
      }

      if (
        matchedRule &&
        getSafeStr(matchedRule.status).toLowerCase().trim() === 'active' &&
        !matchedRule.isInclusive &&
        (Number(matchedRule.percentage) || 0) > 0
      ) {
        const key = getTaxRuleMatchKey(matchedRule);
        embeddedTaxByRuleKey[key] = Number(((embeddedTaxByRuleKey[key] || 0) + scaledAmt).toFixed(2));
        totalExcl += scaledAmt;
      } else {
        unattributedEmbeddedTax = Number((unattributedEmbeddedTax + scaledAmt).toFixed(2));
        totalExcl += scaledAmt;
      }
    }

    totalExcl = Math.min(grossAmount, Number(totalExcl.toFixed(2)));
    if (totalExcl > 0.005) {
      return {
        grossAmount,
        preTaxAmount: Math.max(0, Number((grossAmount - totalExcl).toFixed(2))),
        embeddedExclusiveTax: totalExcl,
        carriesOwnExclusiveTax: true,
        embeddedTaxByRuleKey,
        unattributedEmbeddedTax,
      };
    }
    return zeroResult;
  }

  // Check 2B: Explicit taxAmount metadata
  const explicitTaxAmt = Number((entry as any).taxAmount);
  if (Number.isFinite(explicitTaxAmt) && explicitTaxAmt > 0.005) {
    const scaledTax = Math.min(grossAmount, Number((explicitTaxAmt * orderScale).toFixed(2)));
    if (!allowLiveTaxModeSync || activeFnbExclusiveTaxes.length > 0) {
      const { byKey, unattributed } = allocateAcrossActiveFnbTaxes(scaledTax);
      return {
        grossAmount,
        preTaxAmount: Math.max(0, Number((grossAmount - scaledTax).toFixed(2))),
        embeddedExclusiveTax: scaledTax,
        carriesOwnExclusiveTax: true,
        embeddedTaxByRuleKey: byKey,
        unattributedEmbeddedTax: unattributed,
      };
    }
  }

  // Check 2C: Explicit preTaxAmount metadata (e.g. Charge-to-Room in FandB.tsx)
  const explicitPreTax = Number((entry as any).preTaxAmount);
  if (Number.isFinite(explicitPreTax) && explicitPreTax > 0.005) {
    const refTotal = totalOrderAmt > 0.01 ? totalOrderAmt : grossAmount;
    if (refTotal > explicitPreTax + 0.01) {
      const preTax = Math.min(
        grossAmount,
        Number((explicitPreTax * (grossAmount / refTotal)).toFixed(2))
      );
      const excl = Number((grossAmount - preTax).toFixed(2));
      if (excl > 0.005 && (!allowLiveTaxModeSync || activeFnbExclusiveTaxes.length > 0)) {
        const { byKey, unattributed } = allocateAcrossActiveFnbTaxes(excl);
        return {
          grossAmount,
          preTaxAmount: preTax,
          embeddedExclusiveTax: excl,
          carriesOwnExclusiveTax: true,
          embeddedTaxByRuleKey: byKey,
          unattributedEmbeddedTax: unattributed,
        };
      }
    }
    return zeroResult;
  }

  // Check 3: Unsplit POS F&B entry (e.g. "Add More Items" in FandB.tsx or POS Bill without metadata)
  const refLower = getSafeStr((entry as any).referenceId).toLowerCase();
  const isPosFnbEntry = Boolean(
    (entry as any).skipAutomaticTax === true ||
      (entry as any).billNumber ||
      (entry as any).outletName ||
      getSafeStr((entry as any).settlementSource).toLowerCase() === 'f&b outlet' ||
      (entry as any).totalOrderAmount !== undefined ||
      eDesc.includes('f & b order additional items') ||
      eDesc.includes('f&b order additional items') ||
      eDesc.includes('f&b charge') ||
      eDesc.includes('f & b charge') ||
      eDesc.includes('(bill #') ||
      refLower.includes('_add_')
  );

  if (isPosFnbEntry && activeFnbExclusiveTaxes.length > 0) {
    const pctSum = activeFnbExclusiveTaxes.reduce((s, t) => s + (Number(t.percentage) || 0), 0);
    if (pctSum > 0) {
      const preTax = Number((grossAmount / (1 + pctSum / 100)).toFixed(2));
      const excl = Math.max(0, Number((grossAmount - preTax).toFixed(2)));
      if (excl > 0.005) {
        const { byKey } = allocateAcrossActiveFnbTaxes(excl);
        return {
          grossAmount,
          preTaxAmount: preTax,
          embeddedExclusiveTax: excl,
          carriesOwnExclusiveTax: true,
          embeddedTaxByRuleKey: byKey,
          unattributedEmbeddedTax: 0,
        };
      }
    }
  }

  return zeroResult;
}

const isLinkedRoomCreditAllocationEntry = (e: LedgerEntry): boolean => {
  const desc = getSafeStr(e.description).toLowerCase();
  return desc.includes('linked room') || desc.includes('master credit applied');
};

export interface ReceiptTaxBreakdownItem extends Tax {
  amount: number;
}

export interface ReceiptFinancialSummaryResult {
  isNoShowOrCancelledRes: boolean;
  folioSummary: FolioSummary;
  useLedgerAsSingleSource: boolean;
  debits: LedgerEntry[];
  chargeDebits: LedgerEntry[];
  credits: LedgerEntry[];
  nonAdjustmentCredits: LedgerEntry[];
  rateAdjustmentItems: FolioSummary['lineItems'];
  postedBookedRoomDebits: LedgerEntry[];
  postedOverstayDebits: LedgerEntry[];
  postedOverstayCount: number;
  liveStayDuration: ReturnType<typeof calculateStayDuration> | null;
  unpostedBookedStay: ReceiptUnpostedBookedStayResult;
  unpostedRoomBase: number;
  unpostedOverstayNights: number;
  overstayNightlyRate: number;
  unpostedLiveOverstayAmount: number;
  fnbEmbeddedExclusiveTax: number;
  subtotal: number;
  taxBreakdown: ReceiptTaxBreakdownItem[];
  taxTotal: number;
  exclusiveTaxTotal: number;
  unpostedRoomExclusiveTax: number;
  otherTaxAmount: number;
  totalTaxDebits: number;
  totalExclusiveTaxDebits: number;
  totalRateAdjustments: number;
  totalPayments: number;
  totalDiscounts: number;
  reservationDiscountFallback: number;
  totalTransfers: number;
  totalReversals: number;
  linkedRoomAllocations: LedgerEntry[];
  totalLinkedRoomAllocations: number;
  refundDebits: LedgerEntry[];
  totalRefunds: number;
  hasPaymentInLedger: boolean;
  netPaid: number;
  grandTotal: number;
  balance: number;
}

/**
 * Single pure, read-only financial & line-item reconciler for ReceiptGenerator.tsx.
 * Guarantees stay extensions, unposted booked/overstay nights, room transfers, F&B,
 * taxes, discounts, reversals, refunds, and guest wallet deposits reconcile 1:1 with
 * PMS calculations without mutating any business logic or persisted data.
 */
export function computeReceiptFinancialSummary(params: {
  hotel: Hotel;
  reservation?: Reservation;
  type: 'restaurant' | 'comprehensive' | 'corporate';
  folioType?: 'guest' | 'company' | 'all';
  activeLedger: LedgerEntry[];
  filteredEntries: LedgerEntry[];
  reconciledEntries: LedgerEntry[];
  processedEntries: LedgerEntry[];
  activeCorpReservations?: Reservation[];
  currentTime?: Date;
}): ReceiptFinancialSummaryResult {
  const {
    hotel,
    reservation,
    type,
    folioType = 'all',
    activeLedger,
    filteredEntries,
    reconciledEntries,
    processedEntries,
    activeCorpReservations = [],
    currentTime,
  } = params;

  const isNoShowOrCancelledRes =
    reservation?.status === 'no_show' || reservation?.status === 'cancelled';

  const folioSummary = computeFolioSummary(processedEntries, {
    currentRoomNumber: reservation?.roomNumber,
    reservationStatus: reservation?.status,
  });
  const useLedgerAsSingleSource = Boolean(
    type !== 'corporate' && type !== 'restaurant' && folioSummary.hasEntries
  );

  const debits = processedEntries.filter((e) => e.type === 'debit');
  const chargeDebits = debits.filter((e) => {
    if (getSafeStr(e.category).toLowerCase() === 'refund') return false;
    if (isNoShowOrCancelledRes) return isPostedPenaltyLedgerEntry(e, reservation?.status);
    return true;
  });
  const credits = processedEntries.filter((e) => e.type === 'credit');
  const nonAdjustmentCredits = credits.filter(
    (e) => !isRateAdjustmentEntry(e) && getSafeStr(e.category).toLowerCase() !== 'tax'
  );
  const rateAdjustmentItems = folioSummary.lineItems.filter(
    (item) => item.kind === 'rate_adjustment'
  );

  const reservationDiscountFallback =
    !folioSummary.hasEntries &&
    reservation &&
    type !== 'corporate' &&
    type !== 'restaurant' &&
    !isNoShowOrCancelledRes
      ? Math.max(
          0,
          Number((reservation as any).totalDiscount || (reservation as any).discountAmount || 0)
        )
      : 0;

  const totalDiscounts = Number((folioSummary.discounts + reservationDiscountFallback).toFixed(2));
  const totalTransfers = folioSummary.cityLedgerTransfers;
  const totalReversals = folioSummary.reversals;
  const totalPayments = folioSummary.paymentsReceived;
  const totalRateAdjustments = folioSummary.rateAdjustments;

  const allRefundCategoryDebits = debits.filter(
    (e) => getSafeStr(e.category).toLowerCase() === 'refund'
  );
  const linkedRoomAllocations = allRefundCategoryDebits.filter(isLinkedRoomCreditAllocationEntry);
  const totalLinkedRoomAllocations = linkedRoomAllocations.reduce(
    (acc, e) => acc + (Number(e.amount) || 0),
    0
  );
  const refundDebits = allRefundCategoryDebits.filter((e) => !isLinkedRoomCreditAllocationEntry(e));
  const totalRefunds = refundDebits.reduce((acc, e) => acc + (Number(e.amount) || 0), 0);

  const totalTaxCredits = processedEntries
    .filter((e) => getSafeStr(e.category).toLowerCase() === 'tax' && e.type === 'credit')
    .reduce((acc, e) => acc + (Number(e.amount) || 0), 0);

  const totalExclusiveTaxCredits = processedEntries
    .filter(
      (e) =>
        getSafeStr(e.category).toLowerCase() === 'tax' &&
        e.type === 'credit' &&
        !getSafeStr(e.description).toLowerCase().includes('inclusive')
    )
    .reduce((acc, e) => acc + (Number(e.amount) || 0), 0);

  const totalTaxDebits = Math.max(
    0,
    Number(
      (
        processedEntries
          .filter((e) => getSafeStr(e.category).toLowerCase() === 'tax' && e.type === 'debit')
          .reduce((acc, e) => acc + (Number(e.amount) || 0), 0) - totalTaxCredits
      ).toFixed(2)
    )
  );

  const totalExclusiveTaxDebits = Math.max(
    0,
    Number(
      (
        processedEntries
          .filter(
            (e) =>
              getSafeStr(e.category).toLowerCase() === 'tax' &&
              e.type === 'debit' &&
              !getSafeStr(e.description).toLowerCase().includes('inclusive')
          )
          .reduce((acc, e) => acc + (Number(e.amount) || 0), 0) - totalExclusiveTaxCredits
      ).toFixed(2)
    )
  );

  const postedBookedRoomDebits = debits.filter((e) =>
    isBookedRoomChargeLedgerEntry(e, reservation?.id)
  );
  const postedOverstayDebits = debits.filter(
    (e) =>
      !isRateAdjustmentEntry(e) &&
      (e.chargeType === 'overstay' || getSafeStr(e.description).toLowerCase().includes('overstay'))
  );
  const postedOverstayCount = postedOverstayDebits.length;

  const liveStayDuration = reservation
    ? calculateStayDuration(
        reservation.checkIn,
        reservation.checkOut,
        reservation.overstayNights,
        reservation.status,
        { hotel, res: reservation, ...(currentTime ? { currentTime } : {}) }
      )
    : null;

  let unpostedBookedStay: ReceiptUnpostedBookedStayResult = {
    unpostedNights: [],
    unpostedBookedRoomBase: 0,
    bookedNightsCount: liveStayDuration ? liveStayDuration.bookedNights : reservation?.nights || 1,
    postedBookedNightsCount: postedBookedRoomDebits.length,
  };

  let unpostedRoomBase = 0;
  if (reservation && type !== 'corporate' && type !== 'restaurant' && !isNoShowOrCancelledRes) {
    unpostedBookedStay = computeReceiptUnpostedBookedNights({
      reservation,
      hotel,
      reconciledEntries,
      postedBookedRoomDebits,
      folioType,
      currentTime,
    });
    unpostedRoomBase = unpostedBookedStay.unpostedBookedRoomBase;

    // Fallback for legacy checked-out or pre-check-in reservations without per-night snapshot rates
    if (
      unpostedRoomBase <= 0.01 &&
      (!folioSummary.hasEntries ||
        (reservation.status === 'checked_out' && postedBookedRoomDebits.length === 0))
    ) {
      const reconstructedEntries = BillingEngine.reconstructInclusiveTaxes(reconciledEntries);
      const reconstructedRoomDebits = reconstructedEntries.filter(
        (e) =>
          e.type === 'debit' &&
          !isRateAdjustmentEntry(e) &&
          (getSafeStr(e.category).toLowerCase() === 'room' ||
            e.chargeType === 'room_rate' ||
            e.chargeType === 'overstay')
      );
      const stayRecon = computeReceiptUnpostedRoomBase({
        reservation,
        hotel,
        reconciledEntries,
        roomDebits: postedBookedRoomDebits,
        reconstructedRoomDebits,
        folioType,
      });
      unpostedRoomBase = stayRecon.unpostedRoomBase;
    }
  } else if (type === 'corporate' && activeCorpReservations.length > 0) {
    unpostedRoomBase = Number(
      activeCorpReservations
        .reduce((sum, corpRes) => {
          const corpResEntries = filteredEntries.filter((e) => e.reservationId === corpRes.id);
          return (
            sum +
            calculateCorporateUnpostedStayBreakdown(corpRes, hotel, corpResEntries).unpostedRoomBase
          );
        }, 0)
        .toFixed(2)
    );
  }

  const shouldIncludeUnpostedLiveOverstay = Boolean(
    type !== 'corporate' &&
      type !== 'restaurant' &&
      reservation &&
      !isNoShowOrCancelledRes &&
      reservation.status === 'checked_in' &&
      reservation.autoNightDeduction !== false &&
      !(reservation.corporateId && folioType === 'guest') &&
      folioType !== 'company'
  );
  const unpostedOverstayNights =
    shouldIncludeUnpostedLiveOverstay && liveStayDuration
      ? Math.max(0, liveStayDuration.overstayNights - postedOverstayCount)
      : 0;
  const overstayNightlyRate =
    unpostedOverstayNights > 0 && reservation
      ? BillingEngine.getOverstayNightlyRate(reservation, hotel, reconciledEntries)
      : 0;
  const unpostedLiveOverstayAmount =
    unpostedOverstayNights > 0 && overstayNightlyRate > 0
      ? Number((unpostedOverstayNights * overstayNightlyRate).toFixed(2))
      : 0;

  const taxResolution =
    reservation && type !== 'corporate' && type !== 'restaurant'
      ? resolveEffectiveReservationTaxes(reservation, hotel, reconciledEntries)
      : null;
  const effectiveHotel: Hotel = taxResolution ? { ...hotel, taxes: taxResolution.taxes } : hotel;

  const isCheckedOutRes = reservation?.status === 'checked_out';
  const allowLiveTaxModeSync = Boolean(
    !isCheckedOutRes &&
      !isNoShowOrCancelledRes &&
      (!taxResolution || taxResolution.source === 'legacy_unknown')
  );

  const activeTaxes = (effectiveHotel.taxes || []).filter((t) => {
    const status = (t.status || '').toLowerCase();
    const category = (t.category || '').toLowerCase();
    if (status !== 'active') return false;
    if (type === 'restaurant') {
      return category === 'restaurant' || category === 'all';
    }
    if (type === 'comprehensive' || type === 'corporate') {
      return true;
    }
    return category === 'all';
  });

  // For active (non-checked-out) legacy stays without a snapshot, detect any stale non-inclusive tax debits in ledger
  // that belong to a tax rule currently configured as Inclusive, Inactive, or 0% so Grand Total / Balance stays synced.
  let staleExclusiveTaxDebits = 0;
  let staleMergedExclusiveTax = 0;
  if (allowLiveTaxModeSync && useLedgerAsSingleSource && (effectiveHotel.taxes || []).length > 0) {
    const sortedTaxes = [...(effectiveHotel.taxes || [])].sort(
      (a, b) => getSafeStr(b.name).length - getSafeStr(a.name).length
    );
    const isRuleNoLongerExclusive = (t: Tax) =>
      (t.status || '').toLowerCase() !== 'active' ||
      (Number(t.percentage) || 0) <= 0 ||
      Boolean(t.isInclusive);
    const processedIdSet = new Set(processedEntries.map((e) => e.id).filter(Boolean));
    for (const e of processedEntries) {
      if (getSafeStr(e.category).toLowerCase() !== 'tax' || e.type !== 'debit') continue;
      const desc = getSafeStr(e.description).toLowerCase();
      if (desc.includes('inclusive')) continue;
      const matched = sortedTaxes.find((t) => desc.includes(getSafeStr(t.name).toLowerCase()));
      if (matched && isRuleNoLongerExclusive(matched)) {
        staleExclusiveTaxDebits += Number(e.amount) || 0;
      }
    }
    for (const e of reconciledEntries) {
      if (getSafeStr(e.category).toLowerCase() !== 'tax' || e.type !== 'debit') continue;
      if (e.id && processedIdSet.has(e.id)) continue;
      const desc = getSafeStr(e.description).toLowerCase();
      if (desc.includes('inclusive')) continue;
      const matched = sortedTaxes.find((t) => desc.includes(getSafeStr(t.name).toLowerCase()));
      if (matched && isRuleNoLongerExclusive(matched)) {
        staleMergedExclusiveTax += Number(e.amount) || 0;
      }
    }
  }

  // Separate out embedded POS exclusive taxes already carried inside F&B debits so
  // room+F&B subtotal is pre-tax and F&B bills are never double-taxed on receipts/folios/dashboards.
  const embeddedFnbTaxByRuleKey: Record<string, number> = {};
  let totalFnbEmbeddedExclTax = 0;
  let totalUnattributedFnbEmbeddedExclTax = 0;
  let totalFnbSelfTaxedPreTaxBase = 0;
  if (type !== 'restaurant' && !isNoShowOrCancelledRes) {
    for (const e of debits) {
      if (isRateAdjustmentEntry(e) || !isFnbLedgerBucket(e)) continue;
      const split = resolveFnbDebitTaxSplit(e, effectiveHotel, reconciledEntries, { allowLiveTaxModeSync });
      if (!split.carriesOwnExclusiveTax) continue;
      totalFnbEmbeddedExclTax += split.embeddedExclusiveTax;
      totalFnbSelfTaxedPreTaxBase += split.preTaxAmount;
      totalUnattributedFnbEmbeddedExclTax += split.unattributedEmbeddedTax;
      for (const [k, v] of Object.entries(split.embeddedTaxByRuleKey)) {
        embeddedFnbTaxByRuleKey[k] = Number(((embeddedFnbTaxByRuleKey[k] || 0) + v).toFixed(2));
      }
    }
    totalFnbEmbeddedExclTax = Number(totalFnbEmbeddedExclTax.toFixed(2));
    totalUnattributedFnbEmbeddedExclTax = Number(totalUnattributedFnbEmbeddedExclTax.toFixed(2));
    totalFnbSelfTaxedPreTaxBase = Number(totalFnbSelfTaxedPreTaxBase.toFixed(2));
  }

  const totalChargeDebits = chargeDebits.reduce((acc, e) => acc + (Number(e.amount) || 0), 0);
  const postedTransferDebits = debits
    .filter((e) => {
      if (isRateAdjustmentEntry(e)) return false;
      const cat = getSafeStr(e.category).toLowerCase().trim();
      return cat === 'transfer' || cat === 'city_ledger';
    })
    .reduce((acc, e) => acc + (Number(e.amount) || 0), 0);

  const subtotal = useLedgerAsSingleSource
    ? Math.max(
        0,
        Number(
          (
            folioSummary.grossTotal -
            folioSummary.exclusiveTaxes -
            totalFnbEmbeddedExclTax -
            staleMergedExclusiveTax -
            postedTransferDebits +
            unpostedRoomBase +
            unpostedLiveOverstayAmount
          ).toFixed(2)
        )
      )
    : Math.max(
        0,
        Number(
          (
            totalChargeDebits -
            folioSummary.rateAdjustmentIncreases -
            totalExclusiveTaxDebits -
            totalFnbEmbeddedExclTax -
            postedTransferDebits +
            unpostedRoomBase +
            unpostedLiveOverstayAmount
          ).toFixed(2)
        )
      );

  const unpostedRoomTaxBase = Number((unpostedRoomBase + unpostedLiveOverstayAmount).toFixed(2));
  const postedRoomNonTaxSum = debits
    .filter((e) => {
      if (isRateAdjustmentEntry(e)) return false;
      const cat = getSafeStr(e.category).toLowerCase();
      const ct = getSafeStr(e.chargeType).toLowerCase();
      return cat === 'room' || ct === 'room_rate' || ct === 'overstay' || ct === 'stay_extension' || ct === 'extension';
    })
    .reduce((acc, e) => acc + (Number(e.amount) || 0), 0);
  const postedServiceDescriptions = debits
    .filter((e) => {
      if (isRateAdjustmentEntry(e)) return false;
      const cat = getSafeStr(e.category).toLowerCase().trim();
      const ct = getSafeStr(e.chargeType).toLowerCase().trim();
      if (cat === 'tax' || cat === 'refund' || cat === 'transfer' || cat === 'city_ledger') return false;
      if (cat === 'room' || ct === 'room_rate' || ct === 'overstay' || ct === 'stay_extension' || ct === 'extension') return false;
      if (isFnbLedgerBucket(e)) return false;
      return true;
    })
    .map((e) => getSafeStr(e.description).toLowerCase().trim())
    .filter(Boolean);

  const isServiceInclusiveTaxEntry = (desc: string) =>
    desc.includes('inclusive') &&
    (desc.includes('service') ||
      desc.includes('laundry') ||
      postedServiceDescriptions.some((sd) => desc.includes(sd)));

  const postedRoomInclusiveTaxSum = processedEntries
    .filter((e) => {
      if (e.type !== 'debit' || getSafeStr(e.category).toLowerCase() !== 'tax') return false;
      const desc = getSafeStr(e.description).toLowerCase();
      return (
        desc.includes('inclusive') &&
        !desc.includes('restaurant') &&
        !desc.includes('f & b') &&
        !desc.includes('f&b') &&
        !desc.includes('food') &&
        !isServiceInclusiveTaxEntry(desc)
      );
    })
    .reduce((acc, e) => acc + (Number(e.amount) || 0), 0);
  const roomOnlySubtotal = Math.max(
    0,
    Number((postedRoomNonTaxSum + postedRoomInclusiveTaxSum + unpostedRoomTaxBase).toFixed(2))
  );
  const postedFnbNonTaxSum = debits
    .filter((e) => !isRateAdjustmentEntry(e) && isFnbLedgerBucket(e))
    .reduce((acc, e) => acc + (Number(e.amount) || 0), 0);
  const postedFnbInclusiveTaxSum = processedEntries
    .filter((e) => {
      if (e.type !== 'debit' || getSafeStr(e.category).toLowerCase() !== 'tax') return false;
      const desc = getSafeStr(e.description).toLowerCase();
      return (
        desc.includes('inclusive') &&
        (desc.includes('restaurant') || desc.includes('f & b') || desc.includes('f&b') || desc.includes('food'))
      );
    })
    .reduce((acc, e) => acc + (Number(e.amount) || 0), 0);
  const fbSubtotal =
    type === 'restaurant'
      ? subtotal
      : Math.max(
          0,
          Number((postedFnbNonTaxSum - totalFnbEmbeddedExclTax + postedFnbInclusiveTaxSum).toFixed(2))
        );
  const serviceOnlySubtotal =
    type === 'restaurant'
      ? 0
      : Math.max(0, Number((subtotal - roomOnlySubtotal - fbSubtotal).toFixed(2)));

  let taxTotal = 0;
  let exclusiveTaxTotal = 0;
  let unpostedRoomExclusiveTax = 0;
  let missingPostedExclusiveTax = 0;
  let taxSyncAdjustment = 0;

  const processedIdSetForHiddenCheck = new Set(processedEntries.map((e) => e.id).filter(Boolean));
  const discountRatio =
    subtotal > 0 ? Math.max(0, (subtotal - totalDiscounts) / subtotal) : 0;

  const taxBreakdown: ReceiptTaxBreakdownItem[] = activeTaxes.map((tax) => {
    let amount = 0;

    if (isNoShowOrCancelledRes) {
      return { ...tax, amount: 0 };
    }

    const taxNameLower = getSafeStr(tax.name).toLowerCase();
    const taxCat = getSafeStr(tax.category).toLowerCase().trim();
    const pct = Number(tax.percentage) || 0;
    const taxRuleKey = getTaxRuleMatchKey(tax);
    const embeddedFnbTaxForThisTax =
      type !== 'restaurant' && !tax.isInclusive
        ? Number((embeddedFnbTaxByRuleKey[taxRuleKey] || 0).toFixed(2))
        : 0;
    const fnbPreTaxToExclude =
      type !== 'restaurant' && !tax.isInclusive
        ? totalFnbSelfTaxedPreTaxBase
        : 0;
    const rawApplicableSubtotal =
      taxCat === 'room'
        ? roomOnlySubtotal
        : taxCat === 'restaurant' || taxCat === 'f & b' || taxCat === 'f&b' || taxCat === 'food'
          ? Math.max(0, Number((fbSubtotal - fnbPreTaxToExclude).toFixed(2)))
          : taxCat === 'service'
            ? serviceOnlySubtotal
            : Math.max(0, Number((subtotal - fnbPreTaxToExclude).toFixed(2)));
    const inclusiveRoomAdjustment = isRoomApplicableTax(tax) ? totalRateAdjustments : 0;
    const rawInclusiveApplicableSubtotal = Math.max(
      0,
      Number((rawApplicableSubtotal + inclusiveRoomAdjustment).toFixed(2))
    );
    const isActiveStay = !isCheckedOutRes && !isNoShowOrCancelledRes;
    const reducesTaxableBase =
      isActiveStay &&
      totalDiscounts > 0.01 &&
      tax.discountReducesTaxableBase !== false;
    const nonPreTaxedDiscountRatio =
      rawApplicableSubtotal > 0 && fnbPreTaxToExclude > 0 && (taxCat === 'all' || !taxCat)
        ? Math.max(0, (rawApplicableSubtotal - totalDiscounts) / rawApplicableSubtotal)
        : discountRatio;
    const inclusiveDiscountRatio =
      rawInclusiveApplicableSubtotal > 0 && fnbPreTaxToExclude > 0 && (taxCat === 'all' || !taxCat)
        ? Math.max(0, (rawInclusiveApplicableSubtotal - totalDiscounts) / rawInclusiveApplicableSubtotal)
        : rawInclusiveApplicableSubtotal > 0
          ? Math.max(0, (rawInclusiveApplicableSubtotal - totalDiscounts) / rawInclusiveApplicableSubtotal)
          : 0;
    const applicableSubtotal = reducesTaxableBase
      ? taxCat === 'all' || !taxCat
        ? Math.max(0, Number((rawApplicableSubtotal - totalDiscounts).toFixed(2)))
        : Math.max(0, Number((rawApplicableSubtotal * nonPreTaxedDiscountRatio).toFixed(2)))
      : rawApplicableSubtotal;
    const inclusiveApplicableSubtotal = reducesTaxableBase
      ? taxCat === 'all' || !taxCat
        ? Math.max(0, Number((rawInclusiveApplicableSubtotal - totalDiscounts).toFixed(2)))
        : Math.max(0, Number((rawInclusiveApplicableSubtotal * inclusiveDiscountRatio).toFixed(2)))
      : rawInclusiveApplicableSubtotal;

    if (totalTaxDebits > 0) {
      const matchingAllTaxDebits = processedEntries.filter(
        (e) =>
          getSafeStr(e.category).toLowerCase() === 'tax' &&
          e.type === 'debit' &&
          taxNameLower.length > 0 &&
          (getSafeStr(e.description).toLowerCase().includes(taxNameLower) ||
            getSafeStr((e as any).chargeType).toLowerCase().includes(taxNameLower))
      );
      const matchingAllTaxCredits = processedEntries.filter(
        (e) =>
          getSafeStr(e.category).toLowerCase() === 'tax' &&
          e.type === 'credit' &&
          taxNameLower.length > 0 &&
          (getSafeStr(e.description).toLowerCase().includes(taxNameLower) ||
            getSafeStr((e as any).chargeType).toLowerCase().includes(taxNameLower))
      );
      const matchingExclusiveTaxDebits = matchingAllTaxDebits.filter(
        (e) => !getSafeStr(e.description).toLowerCase().includes('inclusive')
      );
      const matchingExclusiveTaxCredits = matchingAllTaxCredits.filter(
        (e) => !getSafeStr(e.description).toLowerCase().includes('inclusive')
      );
      const matchingInclusiveTaxDebits = matchingAllTaxDebits.filter((e) =>
        getSafeStr(e.description).toLowerCase().includes('inclusive')
      );
      const matchingInclusiveTaxCredits = matchingAllTaxCredits.filter((e) =>
        getSafeStr(e.description).toLowerCase().includes('inclusive')
      );
      const isAdjustmentTaxDesc = (desc: string) => {
        const dl = desc.toLowerCase();
        return (
          dl.includes('room transfer') ||
          dl.includes('transfer') ||
          dl.includes('credit adjustment') ||
          dl.includes('rate adjustment') ||
          dl.includes('price adj') ||
          dl.includes('upgrade') ||
          dl.includes('downgrade')
        );
      };
      const rateAdjustmentExclusiveTaxPosted = Number(
        (
          matchingExclusiveTaxDebits
            .filter((e) => isAdjustmentTaxDesc(getSafeStr(e.description)))
            .reduce((acc, e) => acc + (Number(e.amount) || 0), 0) -
          matchingExclusiveTaxCredits.reduce((acc, e) => acc + (Number(e.amount) || 0), 0)
        ).toFixed(2)
      );

      if (allowLiveTaxModeSync && tax.isInclusive) {
        // Active stay switched to or configured as Inclusive: compute built-in portion on applicable subtotal (incl. rate adjustments)
        amount = Number((inclusiveApplicableSubtotal - inclusiveApplicableSubtotal / (1 + pct / 100)).toFixed(2));
      } else if (allowLiveTaxModeSync && !tax.isInclusive && matchingExclusiveTaxDebits.length === 0) {
        // Active stay configured as Exclusive, but this tax rule has 0 posted exclusive debits
        // (e.g. only [Inclusive] debits exist after toggling Inclusive -> Exclusive, or another tax posted while this didn't)
        const hasMergedHiddenExclTax =
          useLedgerAsSingleSource &&
          reconciledEntries.some(
            (e) =>
              getSafeStr(e.category).toLowerCase() === 'tax' &&
              e.type === 'debit' &&
              !getSafeStr(e.description).toLowerCase().includes('inclusive') &&
              taxNameLower.length > 0 &&
              getSafeStr(e.description).toLowerCase().includes(taxNameLower) &&
              (!e.id || !processedIdSetForHiddenCheck.has(e.id))
          );

        if (hasMergedHiddenExclTax) {
          const addedExcl =
            (type === 'corporate' || type === 'comprehensive') &&
            unpostedRoomTaxBase > 0 &&
            isRoomApplicableTax(tax)
              ? Number(
                  (
                    (reducesTaxableBase ? unpostedRoomTaxBase * discountRatio : unpostedRoomTaxBase) *
                    (pct / 100)
                  ).toFixed(2)
                )
              : 0;
          amount = Number((embeddedFnbTaxForThisTax + addedExcl).toFixed(2));
          unpostedRoomExclusiveTax += addedExcl;
          if (reducesTaxableBase) {
            const fullTaxEst = Number((rawApplicableSubtotal * (pct / 100)).toFixed(2));
            const reducedTaxEst = Number((applicableSubtotal * (pct / 100)).toFixed(2));
            taxSyncAdjustment += Number((reducedTaxEst - fullTaxEst).toFixed(2));
          }
        } else {
          const nonPreTaxedExcl = Number((applicableSubtotal * (pct / 100)).toFixed(2));
          const totalExcl = Number((nonPreTaxedExcl + embeddedFnbTaxForThisTax).toFixed(2));
          const unpostedPart =
            (type === 'corporate' || type === 'comprehensive') &&
            unpostedRoomTaxBase > 0 &&
            isRoomApplicableTax(tax)
              ? Number(
                  (
                    (reducesTaxableBase ? unpostedRoomTaxBase * discountRatio : unpostedRoomTaxBase) *
                    (pct / 100)
                  ).toFixed(2)
                )
              : 0;
          // Only add missing non-pre-taxed portion: embeddedFnbTaxForThisTax is already included in folioSummary.grossTotal
          const postedPart = Math.max(0, Number((nonPreTaxedExcl - unpostedPart).toFixed(2)));
          amount = totalExcl;
          unpostedRoomExclusiveTax += unpostedPart;
          missingPostedExclusiveTax += postedPart;
        }
      } else {
        const taxDebitsList =
          tax.isInclusive && matchingInclusiveTaxDebits.length > 0
            ? matchingInclusiveTaxDebits
            : !tax.isInclusive && matchingExclusiveTaxDebits.length > 0
              ? matchingExclusiveTaxDebits
              : matchingAllTaxDebits;
        const taxCreditsList =
          tax.isInclusive && matchingInclusiveTaxCredits.length > 0
            ? matchingInclusiveTaxCredits
            : !tax.isInclusive && matchingExclusiveTaxCredits.length > 0
              ? matchingExclusiveTaxCredits
              : matchingAllTaxCredits;
        amount = Math.max(
          0,
          Number(
            (
              taxDebitsList.reduce((acc, e) => acc + (Number(e.amount) || 0), 0) -
              taxCreditsList.reduce((acc, e) => acc + (Number(e.amount) || 0), 0)
            ).toFixed(2)
          )
        );

        if (embeddedFnbTaxForThisTax > 0) {
          amount += embeddedFnbTaxForThisTax;
        }

        const baseUnpostedExcl =
          (type === 'corporate' || type === 'comprehensive') &&
          unpostedRoomTaxBase > 0 &&
          !tax.isInclusive &&
          isRoomApplicableTax(tax)
            ? Number((unpostedRoomTaxBase * (pct / 100)).toFixed(2))
            : 0;

        if (baseUnpostedExcl > 0) {
          amount += baseUnpostedExcl;
          unpostedRoomExclusiveTax += baseUnpostedExcl;
        }

        if (
          amount > 0 &&
          tax.isInclusive &&
          unpostedRoomTaxBase > 0 &&
          isRoomApplicableTax(tax)
        ) {
          amount += Number((unpostedRoomTaxBase - unpostedRoomTaxBase / (1 + pct / 100)).toFixed(2));
        }

        // If inclusive tax wasn't split into a separate ledger entry, compute from subtotal
        if (amount === 0 && tax.isInclusive) {
          amount = Number((inclusiveApplicableSubtotal - inclusiveApplicableSubtotal / (1 + pct / 100)).toFixed(2));
        }

        // For active stays with exclusive tax debits: keep display synced if discounts reduce taxable base,
        // if the configured tax percentage changed after earlier nights posted,
        // or if earlier/other applicable charges were posted without matching exclusive tax debits
        const pctRegex = new RegExp(`(?:^|[^0-9.])${String(pct).replace('.', '\\.')}\\s*%`);
        const hasRateChangeInLedger =
          allowLiveTaxModeSync &&
          !tax.isInclusive &&
          pct > 0 &&
          matchingExclusiveTaxDebits.some((e) => {
            const d = getSafeStr(e.description);
            return /\d+(?:\.\d+)?\s*%/.test(d) && !pctRegex.test(d);
          });
        if (isActiveStay && !tax.isInclusive && pct > 0) {
          const nonPreTaxedTargetExcl = Number((applicableSubtotal * (pct / 100)).toFixed(2));
          const targetExcl = Math.max(
            0,
            Number((nonPreTaxedTargetExcl + embeddedFnbTaxForThisTax + rateAdjustmentExclusiveTaxPosted).toFixed(2))
          );
          if (reducesTaxableBase || hasRateChangeInLedger) {
            taxSyncAdjustment += Number((targetExcl - amount).toFixed(2));
            amount = targetExcl;
          } else if (targetExcl > amount + 0.05) {
            missingPostedExclusiveTax += Number((targetExcl - amount).toFixed(2));
            amount = targetExcl;
          }
        }
      }

      taxTotal += amount;
      if (!tax.isInclusive) {
        exclusiveTaxTotal += amount;
      }
    } else {
      const hasMergedHiddenTaxInLedger =
        useLedgerAsSingleSource &&
        reconciledEntries.some(
          (e) =>
            getSafeStr(e.category).toLowerCase() === 'tax' &&
            e.type === 'debit' &&
            taxNameLower.length > 0 &&
            getSafeStr(e.description).toLowerCase().includes(taxNameLower)
        );
      const hasMergedHiddenExclTaxInLedger =
        useLedgerAsSingleSource &&
        reconciledEntries.some(
          (e) =>
            getSafeStr(e.category).toLowerCase() === 'tax' &&
            e.type === 'debit' &&
            !getSafeStr(e.description).toLowerCase().includes('inclusive') &&
            taxNameLower.length > 0 &&
            getSafeStr(e.description).toLowerCase().includes(taxNameLower)
        );

      if (useLedgerAsSingleSource) {
        if (tax.isInclusive) {
          amount = Number((inclusiveApplicableSubtotal - inclusiveApplicableSubtotal / (1 + pct / 100)).toFixed(2));
        } else if (
          allowLiveTaxModeSync &&
          !hasMergedHiddenExclTaxInLedger &&
          (applicableSubtotal > 0.01 || embeddedFnbTaxForThisTax > 0.01)
        ) {
          // Active stay with Exclusive tax rule and ZERO posted exclusive tax entries in ledger
          // (e.g., Night 1 posted at pre-tax rate ₦141,500 + Night 2 unposted ₦141,500):
          // apply Exclusive tax to non-pre-taxed charges + preserve F&B embedded tax once.
          const nonPreTaxedExcl = Number((applicableSubtotal * (pct / 100)).toFixed(2));
          const totalExcl = Number((nonPreTaxedExcl + embeddedFnbTaxForThisTax).toFixed(2));
          const unpostedPart =
            (type === 'corporate' || type === 'comprehensive') &&
            unpostedRoomTaxBase > 0 &&
            isRoomApplicableTax(tax)
              ? Number(
                  (
                    (reducesTaxableBase ? unpostedRoomTaxBase * discountRatio : unpostedRoomTaxBase) *
                    (pct / 100)
                  ).toFixed(2)
                )
              : 0;
          const postedPart = Math.max(0, Number((nonPreTaxedExcl - unpostedPart).toFixed(2)));
          amount = totalExcl;
          unpostedRoomExclusiveTax += unpostedPart;
          missingPostedExclusiveTax += postedPart;
        } else if (hasMergedHiddenTaxInLedger || folioSummary.grossTotal > 0.01) {
          // Historical checked-out stay or hidden merged exclusive tax: only compute on unposted booked/overstay nights
          // while preserving any embedded exclusive tax already extracted from POS F&B debits
          let addedExcl = 0;
          if (unpostedRoomTaxBase > 0 && isRoomApplicableTax(tax)) {
            addedExcl = Number((unpostedRoomTaxBase * (pct / 100)).toFixed(2));
            unpostedRoomExclusiveTax += addedExcl;
          }
          amount = Number((embeddedFnbTaxForThisTax + addedExcl).toFixed(2));
          if (hasMergedHiddenExclTaxInLedger && reducesTaxableBase) {
            const fullTaxEst = Number((rawApplicableSubtotal * (pct / 100)).toFixed(2));
            const reducedTaxEst = Number((applicableSubtotal * (pct / 100)).toFixed(2));
            taxSyncAdjustment += Number((reducedTaxEst - fullTaxEst).toFixed(2));
          }
        } else {
          if (unpostedRoomTaxBase > 0 && isRoomApplicableTax(tax)) {
            const addedExcl = Number(
              (
                (reducesTaxableBase ? unpostedRoomTaxBase * discountRatio : unpostedRoomTaxBase) *
                (pct / 100)
              ).toFixed(2)
            );
            amount = addedExcl;
            unpostedRoomExclusiveTax += addedExcl;
          }
        }
      } else {
        const storedTax = reservation?.taxDetails?.find((t) => t.name === tax.name);
        if (
          !reducesTaxableBase &&
          storedTax &&
          shouldUseStoredReservationTax({
            reservation,
            tax,
            subtotal: applicableSubtotal,
            storedTaxAmount: Number(storedTax.amount) || 0,
          })
        ) {
          const baseTaxAmount = Number(storedTax.amount) || 0;
          const overstayCharge = reservation
            ? calculateReservationAccount(reservation, effectiveHotel, filteredEntries, { ...(currentTime ? { currentTime } : {}) }).totalOverstayCharges
            : 0;
          const overstayTaxAmount = tax.isInclusive
            ? overstayCharge - overstayCharge / (1 + pct / 100)
            : overstayCharge * (pct / 100);
          amount = Number((baseTaxAmount + overstayTaxAmount + embeddedFnbTaxForThisTax).toFixed(2));
        } else if (tax.isInclusive) {
          amount = Number((inclusiveApplicableSubtotal - inclusiveApplicableSubtotal / (1 + pct / 100)).toFixed(2));
        } else if (type === 'restaurant' || applicableSubtotal > unpostedRoomTaxBase + 0.01) {
          amount = Number((applicableSubtotal * (pct / 100) + embeddedFnbTaxForThisTax).toFixed(2));
        } else if (isRoomApplicableTax(tax)) {
          amount = Number((applicableSubtotal * (pct / 100) + embeddedFnbTaxForThisTax).toFixed(2));
        } else if (embeddedFnbTaxForThisTax > 0) {
          amount = embeddedFnbTaxForThisTax;
        }
      }

      taxTotal += amount;
      if (!tax.isInclusive) {
        exclusiveTaxTotal += amount;
      }
    }

    return { ...tax, amount: Number(amount.toFixed(2)) };
  });

  let otherTaxAmount = 0;
  const effectiveTotalExclusiveTaxDebits = Math.max(
    0,
    Number((totalExclusiveTaxDebits - staleExclusiveTaxDebits).toFixed(2))
  );
  if (totalTaxDebits > 0 && !isNoShowOrCancelledRes && Math.abs(taxSyncAdjustment) <= 0.01) {
    const matchedExclusiveTaxTotal = taxBreakdown
      .filter((t) => !t.isInclusive)
      .reduce((acc, t) => acc + t.amount, 0);
    otherTaxAmount =
      effectiveTotalExclusiveTaxDebits > matchedExclusiveTaxTotal
        ? Number((effectiveTotalExclusiveTaxDebits - matchedExclusiveTaxTotal).toFixed(2))
        : 0;
    if (otherTaxAmount > 0.01) {
      exclusiveTaxTotal += otherTaxAmount;
      taxTotal += otherTaxAmount;
    }
  }
  if (totalUnattributedFnbEmbeddedExclTax > 0.005) {
    otherTaxAmount = Number((otherTaxAmount + totalUnattributedFnbEmbeddedExclTax).toFixed(2));
    exclusiveTaxTotal += totalUnattributedFnbEmbeddedExclTax;
    taxTotal += totalUnattributedFnbEmbeddedExclTax;
  }

  unpostedRoomExclusiveTax = Number(unpostedRoomExclusiveTax.toFixed(2));
  missingPostedExclusiveTax = Number(missingPostedExclusiveTax.toFixed(2));
  taxSyncAdjustment = Number(taxSyncAdjustment.toFixed(2));
  const totalStaleExclusiveToStrip = Number(
    (staleExclusiveTaxDebits + staleMergedExclusiveTax).toFixed(2)
  );
  const unpostedChargesWithTax = Number(
    (unpostedRoomBase + unpostedLiveOverstayAmount + unpostedRoomExclusiveTax).toFixed(2)
  );

  let grandTotal = useLedgerAsSingleSource
    ? Number(
        (
          folioSummary.grossTotal +
          folioSummary.rateAdjustments +
          unpostedChargesWithTax +
          missingPostedExclusiveTax +
          taxSyncAdjustment -
          totalStaleExclusiveToStrip
        ).toFixed(2)
      )
    : Number((subtotal + exclusiveTaxTotal + totalRateAdjustments).toFixed(2));

  const hasTransfer =
    reservation ? hasReservationRoomTransfer(reservation, hotel, reconciledEntries) : false;

  const hasStoredTaxInclusivityConflict = Boolean(
    allowLiveTaxModeSync &&
      reservation &&
      ((reservation.taxDetails || []).some((st) => {
        const stName = getSafeStr(st?.name).toLowerCase().trim();
        const matchedActive = (effectiveHotel.taxes || []).find(
          (t) =>
            (t.status || '').toLowerCase() === 'active' &&
            getSafeStr(t.name).toLowerCase().trim() === stName
        );
        if (matchedActive) {
          return Boolean((st as any).isInclusive) !== Boolean(matchedActive.isInclusive);
        }
        return !st.isInclusive;
      }) ||
        (() => {
          const resTot = Number(reservation.totalAmount) || 0;
          if (resTot <= subtotal + 0.5 || subtotal <= 0) return false;
          const activeInclPct = activeTaxes
            .filter((t) => t.isInclusive)
            .reduce((s, t) => s + (Number(t.percentage) || 0), 0);
          if (activeInclPct <= 0) return false;
          const expectedOldExcl = subtotal * (1 + activeInclPct / 100);
          return Math.abs(resTot - expectedOldExcl) <= Math.max(2, resTot * 0.005);
        })())
  );

  if (
    !useLedgerAsSingleSource &&
    reservation &&
    type !== 'corporate' &&
    type !== 'restaurant' &&
    folioType !== 'company' &&
    !isNoShowOrCancelledRes &&
    !hasTransfer &&
    !hasStoredTaxInclusivityConflict &&
    (reservation.totalAmount || 0) > grandTotal + 0.01
  ) {
    grandTotal = Number((reservation.totalAmount || 0).toFixed(2));
  }

  const hasPaymentInLedger = activeLedger.some(
    (e) =>
      !(e as any).voided &&
      String((e as any).status || '').toLowerCase() !== 'voided' &&
      getSafeStr(e.category).toLowerCase() === 'payment' &&
      e.type === 'credit'
  );
  const totalNonAdjustmentCredits =
    totalPayments +
    totalDiscounts +
    totalTransfers +
    totalReversals +
    (type === 'corporate'
      ? 0
      : hasPaymentInLedger || useLedgerAsSingleSource
        ? 0
        : reservation?.paidAmount || 0);
  const netPaid = Math.max(
    0,
    Number((totalNonAdjustmentCredits - totalRefunds - totalLinkedRoomAllocations).toFixed(2))
  );

  let balance = useLedgerAsSingleSource
    ? Number(
        (
          folioSummary.balanceDue +
          unpostedChargesWithTax +
          missingPostedExclusiveTax +
          taxSyncAdjustment -
          totalStaleExclusiveToStrip
        ).toFixed(2)
      )
    : Number((grandTotal - netPaid).toFixed(2));

  if (!useLedgerAsSingleSource && reservation && type !== 'corporate' && type !== 'restaurant') {
    const liveBal = getReservationLiveBalance(reservation, effectiveHotel, activeLedger);
    if (isNoShowOrCancelledRes) {
      grandTotal = Math.max(0, Number(totalChargeDebits.toFixed(2)));
      balance = Number((grandTotal - netPaid).toFixed(2));
    } else if (!hasStoredTaxInclusivityConflict && liveBal > balance + 0.01) {
      balance = liveBal;
      if (grandTotal < netPaid + liveBal) {
        grandTotal = Number((netPaid + liveBal).toFixed(2));
      }
    }
  }

  return {
    isNoShowOrCancelledRes,
    folioSummary,
    useLedgerAsSingleSource,
    debits,
    chargeDebits,
    credits,
    nonAdjustmentCredits,
    rateAdjustmentItems,
    postedBookedRoomDebits,
    postedOverstayDebits,
    postedOverstayCount,
    liveStayDuration,
    unpostedBookedStay,
    unpostedRoomBase,
    unpostedOverstayNights,
    overstayNightlyRate,
    unpostedLiveOverstayAmount,
    fnbEmbeddedExclusiveTax: totalFnbEmbeddedExclTax,
    subtotal,
    taxBreakdown,
    taxTotal: Number(taxTotal.toFixed(2)),
    exclusiveTaxTotal: Number(exclusiveTaxTotal.toFixed(2)),
    unpostedRoomExclusiveTax,
    otherTaxAmount,
    totalTaxDebits: Number(totalTaxDebits.toFixed(2)),
    totalExclusiveTaxDebits: Number(totalExclusiveTaxDebits.toFixed(2)),
    totalRateAdjustments,
    totalPayments,
    totalDiscounts,
    reservationDiscountFallback,
    totalTransfers,
    totalReversals,
    linkedRoomAllocations,
    totalLinkedRoomAllocations,
    refundDebits,
    totalRefunds,
    hasPaymentInLedger,
    netPaid,
    grandTotal,
    balance,
  };
}

export interface ReservationTaxAwareDisplay {
  summary: ReceiptFinancialSummaryResult;
  subtotal: number;
  taxBreakdown: ReceiptTaxBreakdownItem[];
  taxTotal: number;
  exclusiveTaxTotal: number;
  inclusiveTaxTotal: number;
  otherTaxAmount: number;
  grossChargesBeforeAdjustments: number;
  netStayCharges: number;
  totalRateAdjustments: number;
  totalPayments: number;
  totalDiscounts: number;
  totalTransfers: number;
  totalReversals: number;
  totalRefunds: number;
  totalLinkedRoomAllocations: number;
  netPaid: number;
  balance: number;
  displayMode: 'inclusive' | 'exclusive' | 'none';
}

/**
 * Unified, strictly read-only tax-aware display resolver used across Booking Rows,
 * Guest Profile Debt, Guest Folio, Room Calendar, and Checkout Preview so every screen
 * produces identical numbers to the Official Receipt without modifying PMS business logic.
 */
export function computeReservationTaxAwareDisplay(
  reservation: Reservation,
  hotel: Hotel,
  ledgerEntries: LedgerEntry[] = [],
  options?: {
    folioType?: 'guest' | 'company' | 'all';
    taxVisibilityField?: 'showOnReceipt' | 'showOnFolio';
    currentTime?: Date;
  }
): ReservationTaxAwareDisplay {
  const folioType = options?.folioType || 'all';
  const showField = options?.taxVisibilityField || 'showOnFolio';
  const currentTime = options?.currentTime;

  const activeLedger = (ledgerEntries || []).filter(isValidPostedLedgerEntry);
  const resLedger = activeLedger.filter(
    (e) => !e.reservationId || e.reservationId === reservation.id
  );

  let filteredEntries = resLedger;
  if (reservation.corporateId && folioType !== 'all') {
    const companyEntries = resLedger.filter((e) => Boolean(e.corporateId));
    const guestEntries = resLedger.filter(
      (e) =>
        !e.corporateId ||
        (e.type === 'credit' && (e.category === 'payment' || e.category === 'city_ledger'))
    );
    if (folioType === 'company') {
      filteredEntries = companyEntries;
    } else {
      filteredEntries = guestEntries;
      const cityLedgerCredits = guestEntries.filter(
        (e) => e.category === 'city_ledger' && e.type === 'credit'
      );
      if (cityLedgerCredits.length > 0) {
        const corpPayments = companyEntries
          .filter((e) => e.type === 'credit' && e.category === 'payment')
          .reduce((acc, e) => acc + (Number(e.amount) || 0), 0);
        const totalTransferred = cityLedgerCredits.reduce(
          (acc, e) => acc + (Number(e.amount) || 0),
          0
        );
        if (totalTransferred - corpPayments > 0) {
          let remainingCorpPayments = corpPayments;
          filteredEntries = guestEntries.map((entry) => {
            if (entry.category === 'city_ledger' && entry.type === 'credit') {
              const applicableCredit = Math.min(Number(entry.amount) || 0, remainingCorpPayments);
              remainingCorpPayments -= applicableCredit;
              return { ...entry, amount: applicableCredit };
            }
            return entry;
          });
        }
      }
    }
  }

  const effectiveHotel = withEffectiveReservationTaxes(hotel, reservation, filteredEntries) || hotel;
  const reconciledEntries = reconcileMissingRoomInclusiveTaxes(filteredEntries, effectiveHotel, reservation);
  const processedEntries = processLedgerTaxes(reconciledEntries, effectiveHotel?.taxes || [], showField, reservation);

  const summary = computeReceiptFinancialSummary({
    hotel: effectiveHotel,
    reservation,
    type: 'comprehensive',
    folioType,
    activeLedger: resLedger,
    filteredEntries,
    reconciledEntries,
    processedEntries,
    currentTime,
  });

  const inclusiveTaxTotal = Number(
    summary.taxBreakdown
      .filter((t) => t.isInclusive)
      .reduce((acc, t) => acc + t.amount, 0)
      .toFixed(2)
  );
  const grossChargesBeforeAdjustments = Math.max(
    0,
    Number((summary.grandTotal - summary.totalRateAdjustments).toFixed(2))
  );
  const displayMode: 'inclusive' | 'exclusive' | 'none' =
    summary.exclusiveTaxTotal > 0.01
      ? 'exclusive'
      : inclusiveTaxTotal > 0.01
        ? 'inclusive'
        : 'none';

  return {
    summary,
    subtotal: summary.subtotal,
    taxBreakdown: summary.taxBreakdown,
    taxTotal: summary.taxTotal,
    exclusiveTaxTotal: summary.exclusiveTaxTotal,
    inclusiveTaxTotal,
    otherTaxAmount: summary.otherTaxAmount,
    grossChargesBeforeAdjustments,
    netStayCharges: summary.grandTotal,
    totalRateAdjustments: summary.totalRateAdjustments,
    totalPayments: summary.totalPayments,
    totalDiscounts: summary.totalDiscounts,
    totalTransfers: summary.totalTransfers,
    totalReversals: summary.totalReversals,
    totalRefunds: summary.totalRefunds,
    totalLinkedRoomAllocations: summary.totalLinkedRoomAllocations,
    netPaid: summary.netPaid,
    balance: summary.balance,
    displayMode,
  };
}

export interface UnpostedDueStayChargesResult {
  hasUnpostedCharges: boolean;
  unpostedRoomBase: number;
  unpostedLiveOverstayAmount: number;
  unpostedExclusiveTax: number;
  totalUnpostedAmount: number;
  unpostedBookedNightsCount: number;
  unpostedOverstayNightsCount: number;
}

/**
 * Pure, read-only guard helper used before checkout finalization and cash/bank refunds
 * to verify no accrued booked-night or overstay charges remain unposted to the ledger.
 */
export function getUnpostedDueStayCharges(params: {
  reservation: Reservation;
  hotel: Hotel | null | undefined;
  ledgerEntries: LedgerEntry[];
  now?: Date;
  isPreCheckout?: boolean;
}): UnpostedDueStayChargesResult {
  const { reservation, hotel, ledgerEntries, now = new Date(), isPreCheckout = false } = params;
  const zero: UnpostedDueStayChargesResult = {
    hasUnpostedCharges: false,
    unpostedRoomBase: 0,
    unpostedLiveOverstayAmount: 0,
    unpostedExclusiveTax: 0,
    totalUnpostedAmount: 0,
    unpostedBookedNightsCount: 0,
    unpostedOverstayNightsCount: 0,
  };

  if (!reservation || !hotel) return zero;
  if (reservation.status === 'no_show' || reservation.status === 'cancelled') return zero;

  let effectiveReservation = reservation;
  if (isPreCheckout) {
    const checkoutDateStr = format(now, 'yyyy-MM-dd');
    const isEarlyCheckout = Boolean(reservation.checkOut && checkoutDateStr < reservation.checkOut);
    if (isEarlyCheckout) {
      const earlyCheckoutNights = Math.max(
        1,
        differenceInDays(startOfDay(now), startOfDay(parseTimestampToDate(reservation.checkIn)))
      );
      effectiveReservation = {
        ...reservation,
        checkOut: checkoutDateStr,
        nights: earlyCheckoutNights,
        overstayNights: 0,
      };
    }
  }

  const effectiveHotel = withEffectiveReservationTaxes(hotel, effectiveReservation, ledgerEntries) || hotel;
  const display = computeReservationTaxAwareDisplay(effectiveReservation, effectiveHotel, ledgerEntries, {
    folioType: 'all',
    taxVisibilityField: 'showOnFolio',
    currentTime: now,
  });
  const s = display.summary;
  const allowOverstay = effectiveHotel.autoChargeOverstays !== false && effectiveReservation.autoNightDeduction !== false;
  const unpostedRoomBase = Number((s.unpostedRoomBase || 0).toFixed(2));
  const { exclusiveRoomTaxRatePct } = getActiveRoomExclusiveTaxes(effectiveHotel);

  let unpostedOverstayNightsCount = allowOverstay ? s.unpostedOverstayNights || 0 : 0;
  let unpostedLiveOverstayAmount = allowOverstay ? Number((s.unpostedLiveOverstayAmount || 0).toFixed(2)) : 0;
  let unpostedExclusiveTax = 0;

  if (effectiveReservation.status === 'checked_out') {
    if (
      allowOverstay &&
      s.liveStayDuration &&
      s.liveStayDuration.overstayNights > s.postedOverstayCount
    ) {
      const missingOverstayNights = s.liveStayDuration.overstayNights - s.postedOverstayCount;
      const overstayRate = BillingEngine.getOverstayNightlyRate(effectiveReservation, hotel, ledgerEntries);
      if (overstayRate > 0.01) {
        unpostedOverstayNightsCount = missingOverstayNights;
        unpostedLiveOverstayAmount = Number((missingOverstayNights * overstayRate).toFixed(2));
      }
    }
    const baseSum = unpostedRoomBase + unpostedLiveOverstayAmount;
    if (baseSum > 0.01) {
      unpostedExclusiveTax =
        s.unpostedRoomExclusiveTax > 0.01
          ? Number(s.unpostedRoomExclusiveTax.toFixed(2))
          : exclusiveRoomTaxRatePct > 0
            ? Number(((baseSum * exclusiveRoomTaxRatePct) / 100).toFixed(2))
            : 0;
    }
  } else {
    if (allowOverstay) {
      unpostedExclusiveTax = Number((s.unpostedRoomExclusiveTax || 0).toFixed(2));
    } else if (unpostedRoomBase > 0.01) {
      unpostedExclusiveTax =
        exclusiveRoomTaxRatePct > 0
          ? Number(((unpostedRoomBase * exclusiveRoomTaxRatePct) / 100).toFixed(2))
          : 0;
    }
  }

  const totalUnpostedAmount = Number(
    (unpostedRoomBase + unpostedLiveOverstayAmount + unpostedExclusiveTax).toFixed(2)
  );
  const unpostedBookedNightsCount = s.unpostedBookedStay?.unpostedNights?.length || 0;

  return {
    hasUnpostedCharges: totalUnpostedAmount > 0.01,
    unpostedRoomBase,
    unpostedLiveOverstayAmount,
    unpostedExclusiveTax,
    totalUnpostedAmount,
    unpostedBookedNightsCount,
    unpostedOverstayNightsCount,
  };
}

export interface MonthlySalesReportRow {
  Month: string;
  'Expected Room Rev': number;
  'Expected F & B': number;
  'Expected Other': number;
  Taxes: number;
  'Total Expected': number;
  'Actual Paid Collected': number;
  'Outstanding Balance': number;
}

const isRoomLedgerBucket = (entry: LedgerEntry): boolean => {
  const cat = getSafeStr(entry.category).toLowerCase().trim();
  const ct = getSafeStr(entry.chargeType).toLowerCase().trim();
  return (
    cat === 'room' ||
    ct === 'room_rate' ||
    ct === 'overstay' ||
    ct === 'stay_extension' ||
    ct === 'extension'
  );
};

const isActualPaymentEntryReadOnly = (entry: LedgerEntry): boolean => {
  if (!entry || entry.type !== 'credit') return false;
  const cat = getSafeStr(entry.category).toLowerCase().trim();
  const desc = getSafeStr(entry.description).toLowerCase();
  if (cat === 'payment' || cat === 'corporate_payment') return true;
  if (cat === 'city_ledger' && !desc.includes('transfer')) return true;
  return false;
};

const round2Monthly = (val: number): number => {
  const r = Number(val.toFixed(2));
  return Math.abs(r) < 0.005 ? 0 : r;
};

/**
 * Pure, read-only aggregator for the Monthly Sale Report in Reports.tsx.
 * Derives each reservation's figures from `computeReservationTaxAwareDisplay` so
 * Room, F&B, Other, Taxes, Total Expected, Actual Paid Collected, and Outstanding Balance
 * reflect live Tax Management settings (Exclusive / Inclusive / Inactive / Discounts reduce taxable base),
 * unposted nights, overstays, rate adjustments, discounts, reversals, and refunds consistently with the PMS.
 */
export function computeMonthlySalesReportRows(params: {
  reservations: Reservation[];
  hotel: Hotel | null | undefined;
  ledgerEntries: LedgerEntry[];
}): MonthlySalesReportRow[] {
  const { reservations = [], hotel, ledgerEntries = [] } = params;
  const safeHotel = (hotel || ({ id: '', name: '', taxes: [] } as unknown as Hotel)) as Hotel;
  const activeLedger = (ledgerEntries || []).filter(isValidPostedLedgerEntry);

  const resIdSet = new Set(reservations.map((r) => r.id).filter(Boolean));
  const ledgerByResId = new Map<string, LedgerEntry[]>();
  const unlinkedEntries: LedgerEntry[] = [];

  for (const entry of activeLedger) {
    if (entry.reservationId && resIdSet.has(entry.reservationId)) {
      const list = ledgerByResId.get(entry.reservationId);
      if (list) list.push(entry);
      else ledgerByResId.set(entry.reservationId, [entry]);
    } else {
      unlinkedEntries.push(entry);
    }
  }

  interface MonthBucket {
    roomRev: number;
    fbRev: number;
    otherRev: number;
    taxRev: number;
    totalExpected: number;
    paidCollected: number;
    outstanding: number;
  }

  const months = new Map<string, MonthBucket>();
  const getOrCreateBucket = (monthStr: string): MonthBucket => {
    let b = months.get(monthStr);
    if (!b) {
      b = {
        roomRev: 0,
        fbRev: 0,
        otherRev: 0,
        taxRev: 0,
        totalExpected: 0,
        paidCollected: 0,
        outstanding: 0,
      };
      months.set(monthStr, b);
    }
    return b;
  };

  // 1. Aggregate every reservation via computeReservationTaxAwareDisplay
  for (const res of reservations) {
    const resLedger = ledgerByResId.get(res.id) || [];
    const disp = computeReservationTaxAwareDisplay(res, safeHotel, resLedger, {
      taxVisibilityField: 'showOnFolio',
    });
    const s = disp.summary;

    if (
      s.isNoShowOrCancelledRes &&
      disp.netStayCharges <= 0.01 &&
      disp.netPaid <= 0.01 &&
      Math.abs(disp.balance) <= 0.01
    ) {
      continue;
    }

    const anchorTs = res.checkIn || (res as any).createdAt || resLedger[0]?.timestamp;
    const monthStr = safeFormatDate(anchorTs, 'yyyy-MM', '');
    if (!monthStr || monthStr === 'N/A') continue;

    // Exclude internal AR transfers when both sides sit on the same reservation ledger
    const transferDebitsAmt = s.chargeDebits
      .filter((e) => {
        const cat = getSafeStr(e.category).toLowerCase().trim();
        return cat === 'city_ledger' || cat === 'transfer';
      })
      .reduce((acc, e) => acc + (Number(e.amount) || 0), 0);
    const offsetTransfer = Math.min(transferDebitsAmt, disp.totalTransfers);

    const unmatchedExclusiveLedgerTax =
      disp.otherTaxAmount > 0.01 && disp.taxTotal < s.totalExclusiveTaxDebits - 0.01
        ? Math.max(0, s.totalExclusiveTaxDebits - disp.taxTotal)
        : 0;
    const resTaxes = round2Monthly(disp.taxTotal + unmatchedExclusiveLedgerTax);
    const resTotalExpected = Math.max(
      0,
      round2Monthly(disp.netStayCharges - disp.totalDiscounts - disp.totalReversals - offsetTransfer)
    );
    const legacyResPaidFallback =
      !s.hasPaymentInLedger && !s.useLedgerAsSingleSource && !s.isNoShowOrCancelledRes
        ? Number(res.paidAmount) || 0
        : 0;
    const resGrossPaid = s.totalPayments + legacyResPaidFallback;
    const resPaidCollected = Math.max(
      0,
      round2Monthly(resGrossPaid - disp.totalRefunds - disp.totalLinkedRoomAllocations)
    );
    const resOutstanding = Math.max(0, round2Monthly(disp.balance));

    const netDeptRevenueTarget = Math.max(0, round2Monthly(resTotalExpected - resTaxes));

    let rawRoom = 0;
    let rawFb = 0;
    let rawOther = 0;

    if (s.isNoShowOrCancelledRes) {
      for (const e of s.chargeDebits) {
        const cat = getSafeStr(e.category).toLowerCase().trim();
        if (cat === 'tax' || cat === 'refund' || cat === 'city_ledger' || cat === 'transfer') continue;
        const amt = Number(e.amount) || 0;
        if (isRoomLedgerBucket(e)) rawRoom += amt;
        else if (isFnbLedgerBucket(e)) rawFb += amt;
        else rawOther += amt;
      }
    } else {
      const postedRoomNonTax = s.debits
        .filter((e) => !isRateAdjustmentEntry(e) && isRoomLedgerBucket(e))
        .reduce((acc, e) => acc + (Number(e.amount) || 0), 0);

      const postedFnbNonTax = s.debits
        .filter((e) => !isRateAdjustmentEntry(e) && isFnbLedgerBucket(e))
        .reduce((acc, e) => acc + (Number(e.amount) || 0), 0);

      const postedOtherEntries = s.debits.filter((e) => {
        if (isRateAdjustmentEntry(e)) return false;
        const cat = getSafeStr(e.category).toLowerCase().trim();
        if (cat === 'tax' || cat === 'refund' || cat === 'transfer' || cat === 'city_ledger') {
          return false;
        }
        return !isRoomLedgerBucket(e) && !isFnbLedgerBucket(e);
      });
      const postedOtherNonTax = postedOtherEntries.reduce(
        (acc, e) => acc + (Number(e.amount) || 0),
        0
      );
      const postedOtherDescs = postedOtherEntries
        .map((e) => getSafeStr(e.description).toLowerCase().trim())
        .filter(Boolean);

      const isServiceInclDesc = (desc: string) =>
        desc.includes('inclusive') &&
        (desc.includes('service') ||
          desc.includes('laundry') ||
          postedOtherDescs.some((sd) => desc.includes(sd)));

      const postedFnbInclTax = s.debits
        .filter((e) => {
          if (getSafeStr(e.category).toLowerCase() !== 'tax') return false;
          const desc = getSafeStr(e.description).toLowerCase();
          return (
            desc.includes('inclusive') &&
            (desc.includes('restaurant') ||
              desc.includes('f & b') ||
              desc.includes('f&b') ||
              desc.includes('food'))
          );
        })
        .reduce((acc, e) => acc + (Number(e.amount) || 0), 0);

      const postedOtherInclTax = s.debits
        .filter((e) => {
          if (getSafeStr(e.category).toLowerCase() !== 'tax') return false;
          const desc = getSafeStr(e.description).toLowerCase();
          return isServiceInclDesc(desc);
        })
        .reduce((acc, e) => acc + (Number(e.amount) || 0), 0);

      const postedRoomInclTax = s.debits
        .filter((e) => {
          if (getSafeStr(e.category).toLowerCase() !== 'tax') return false;
          const desc = getSafeStr(e.description).toLowerCase();
          return (
            desc.includes('inclusive') &&
            !desc.includes('restaurant') &&
            !desc.includes('f & b') &&
            !desc.includes('f&b') &&
            !desc.includes('food') &&
            !isServiceInclDesc(desc)
          );
        })
        .reduce((acc, e) => acc + (Number(e.amount) || 0), 0);

      rawRoom = Math.max(
        0,
        postedRoomNonTax +
          postedRoomInclTax +
          s.unpostedRoomBase +
          s.unpostedLiveOverstayAmount +
          s.totalRateAdjustments
      );
      rawFb = Math.max(0, postedFnbNonTax - s.fnbEmbeddedExclusiveTax + postedFnbInclTax);
      rawOther = Math.max(0, postedOtherNonTax + postedOtherInclTax);

      // Zero-ledger reservation fallback: entire pre-tax + inclusive base is room revenue
      if (rawRoom + rawFb + rawOther <= 0.01 && netDeptRevenueTarget > 0.01) {
        rawRoom = netDeptRevenueTarget + disp.inclusiveTaxTotal;
      }

      const hasCheckedOutExclusiveOnlyLedger =
        res.status === 'checked_out' &&
        s.totalTaxDebits > 0.01 &&
        !s.debits.some(
          (e) =>
            getSafeStr(e.category).toLowerCase() === 'tax' &&
            e.type === 'debit' &&
            getSafeStr(e.description).toLowerCase().includes('inclusive')
        );

      // Subtract inclusive taxes from their respective departments so Room + F&B + Other + Taxes = Total Expected
      if (!hasCheckedOutExclusiveOnlyLedger) {
        for (const tax of s.taxBreakdown) {
          if (!tax.isInclusive || !(tax.amount > 0)) continue;
          const taxCat = getSafeStr(tax.category).toLowerCase().trim();
          if (taxCat === 'room') {
            rawRoom = Math.max(0, rawRoom - tax.amount);
          } else if (taxCat === 'restaurant' || taxCat === 'f & b' || taxCat === 'f&b' || taxCat === 'food') {
            rawFb = Math.max(0, rawFb - tax.amount);
          } else if (taxCat === 'service') {
            rawOther = Math.max(0, rawOther - tax.amount);
          } else {
            const totalGross = rawRoom + rawFb + rawOther;
            if (totalGross > 0.01) {
              const rShare = rawRoom / totalGross;
              const fShare = rawFb / totalGross;
              const oShare = rawOther / totalGross;
              rawRoom = Math.max(0, rawRoom - tax.amount * rShare);
              rawFb = Math.max(0, rawFb - tax.amount * fShare);
              rawOther = Math.max(0, rawOther - tax.amount * oShare);
            }
          }
        }
      }
    }

    // Reconcile departmental revenue sum to exact netDeptRevenueTarget (handles discounts, reversals & legacy overrides)
    const rawSum = rawRoom + rawFb + rawOther;
    let resRoomRev = 0;
    let resFbRev = 0;
    let resOtherRev = 0;

    if (netDeptRevenueTarget <= 0.005) {
      resRoomRev = 0;
      resFbRev = 0;
      resOtherRev = 0;
    } else if (rawSum > 0.01) {
      const scale = netDeptRevenueTarget / rawSum;
      resRoomRev = round2Monthly(rawRoom * scale);
      resFbRev = round2Monthly(rawFb * scale);
      resOtherRev = round2Monthly(netDeptRevenueTarget - resRoomRev - resFbRev);
      if (resOtherRev < 0) {
        resFbRev = Math.max(0, round2Monthly(resFbRev + resOtherRev));
        resOtherRev = Math.max(0, round2Monthly(netDeptRevenueTarget - resRoomRev - resFbRev));
      }
    } else {
      resRoomRev = netDeptRevenueTarget;
    }

    const bucket = getOrCreateBucket(monthStr);
    bucket.roomRev += resRoomRev;
    bucket.fbRev += resFbRev;
    bucket.otherRev += resOtherRev;
    bucket.taxRev += resTaxes;
    bucket.totalExpected += resTotalExpected;
    bucket.paidCollected += resPaidCollected;
    bucket.outstanding += resOutstanding;
  }

  // 2. Include any standalone/unlinked valid ledger entries (e.g. corporate direct charges or settlements without reservation match)
  const unlinkedByMonth = new Map<
    string,
    {
      roomRev: number;
      fbRev: number;
      otherRev: number;
      taxRev: number;
      discountsOrReversals: number;
      paidCredits: number;
      refundDebits: number;
    }
  >();

  for (const e of unlinkedEntries) {
    if (isRateAdjustmentEntry(e)) continue;
    const cat = getSafeStr(e.category).toLowerCase().trim();
    const desc = getSafeStr(e.description).toLowerCase();
    if (cat === 'transfer' || (cat === 'city_ledger' && desc.includes('transfer'))) {
      continue;
    }

    const monthStr = safeFormatDate(e.timestamp, 'yyyy-MM', '');
    if (!monthStr || monthStr === 'N/A') continue;

    let ub = unlinkedByMonth.get(monthStr);
    if (!ub) {
      ub = {
        roomRev: 0,
        fbRev: 0,
        otherRev: 0,
        taxRev: 0,
        discountsOrReversals: 0,
        paidCredits: 0,
        refundDebits: 0,
      };
      unlinkedByMonth.set(monthStr, ub);
    }

    const amt = Number(e.amount) || 0;
    if (e.type === 'debit') {
      if (cat === 'refund') {
        if (!isLinkedRoomCreditAllocationEntry(e)) {
          ub.refundDebits += amt;
        }
      } else if (cat === 'tax') {
        ub.taxRev += amt;
      } else if (isRoomLedgerBucket(e)) {
        ub.roomRev += amt;
      } else if (isFnbLedgerBucket(e)) {
        ub.fbRev += amt;
      } else {
        ub.otherRev += amt;
      }
    } else if (e.type === 'credit') {
      if (isActualPaymentEntryReadOnly(e)) {
        ub.paidCredits += amt;
      } else if (
        cat === 'discount' ||
        cat === 'reversal' ||
        desc.includes('discount') ||
        desc.includes('promo') ||
        desc.startsWith('reversal') ||
        desc.includes('reversal:')
      ) {
        ub.discountsOrReversals += amt;
      }
    }
  }

  for (const [monthStr, ub] of unlinkedByMonth.entries()) {
    const grossUnlinkedNonTax = ub.roomRev + ub.fbRev + ub.otherRev;
    const totalUnlinkedExpected = Math.max(
      0,
      round2Monthly(grossUnlinkedNonTax + ub.taxRev - ub.discountsOrReversals)
    );
    const netUnlinkedPaid = Math.max(0, round2Monthly(ub.paidCredits - ub.refundDebits));
    const netDeptTarget = Math.max(0, round2Monthly(totalUnlinkedExpected - ub.taxRev));

    let uRoom = 0;
    let uFb = 0;
    let uOther = 0;
    if (grossUnlinkedNonTax > 0.01 && netDeptTarget > 0.01) {
      const scale = netDeptTarget / grossUnlinkedNonTax;
      uRoom = round2Monthly(ub.roomRev * scale);
      uFb = round2Monthly(ub.fbRev * scale);
      uOther = Math.max(0, round2Monthly(netDeptTarget - uRoom - uFb));
    }

    const bucket = getOrCreateBucket(monthStr);
    bucket.roomRev += uRoom;
    bucket.fbRev += uFb;
    bucket.otherRev += uOther;
    bucket.taxRev += round2Monthly(ub.taxRev);
    bucket.totalExpected += totalUnlinkedExpected;
    bucket.paidCollected += netUnlinkedPaid;
    bucket.outstanding += Math.max(0, round2Monthly(totalUnlinkedExpected - netUnlinkedPaid));
  }

  return Array.from(months.entries())
    .sort((a, b) => b[0].localeCompare(a[0]))
    .map(([month, data]) => ({
      Month: month,
      'Expected Room Rev': round2Monthly(data.roomRev),
      'Expected F & B': round2Monthly(data.fbRev),
      'Expected Other': round2Monthly(data.otherRev),
      Taxes: round2Monthly(data.taxRev),
      'Total Expected': round2Monthly(data.totalExpected),
      'Actual Paid Collected': round2Monthly(data.paidCollected),
      'Outstanding Balance': round2Monthly(data.outstanding),
    }));
}



