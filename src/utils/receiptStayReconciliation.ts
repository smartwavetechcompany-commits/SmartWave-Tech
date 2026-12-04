import { addDays, format } from 'date-fns';
import type { Hotel, LedgerEntry, Reservation, Tax } from '../types';
import {
  calculateBookedRoomTotal,
  getNightlyRateForStayIndex,
  hasReservationRoomTransfer,
} from './rateSnapshot';
import { BillingEngine, getReservationLiveBalance } from './billingEngine';
import {
  calculateCorporateUnpostedStayBreakdown,
  calculateReservationAccount,
} from './financialUtils';
import { calculateStayDuration, parseTimestampToDate, safeFormatDate } from './dateUtils';
import { isPostedPenaltyLedgerEntry } from './policyUtils';
import { computeFolioSummary, isRateAdjustmentEntry, type FolioSummary } from '../modules/shared/folioSummary';

const getSafeStr = (val: any, fallback = ''): string => {
  if (typeof val === 'string') return val;
  if (val && typeof val === 'object') return String(val.name || val.text || val.description || fallback);
  return String(val || fallback);
};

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
}): ReceiptUnpostedBookedStayResult {
  const { reservation, hotel, reconciledEntries, folioType = 'all' } = params;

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
    { hotel, res: reservation }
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
      category !== 'food'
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
 * Checks whether a tax applies to room accommodation charges (excludes restaurant-only taxes).
 */
export function isRoomApplicableTax(tax: Tax): boolean {
  const taxCat = getSafeStr(tax.category).toLowerCase().trim();
  return taxCat !== 'restaurant' && taxCat !== 'f & b' && taxCat !== 'food';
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
  const nonAdjustmentCredits = credits.filter((e) => !isRateAdjustmentEntry(e));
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

  const totalTaxDebits = processedEntries
    .filter((e) => getSafeStr(e.category).toLowerCase() === 'tax' && e.type === 'debit')
    .reduce((acc, e) => acc + (Number(e.amount) || 0), 0);

  const totalExclusiveTaxDebits = processedEntries
    .filter(
      (e) =>
        getSafeStr(e.category).toLowerCase() === 'tax' &&
        e.type === 'debit' &&
        !getSafeStr(e.description).toLowerCase().includes('inclusive')
    )
    .reduce((acc, e) => acc + (Number(e.amount) || 0), 0);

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
        { hotel, res: reservation }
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

  const totalChargeDebits = chargeDebits.reduce((acc, e) => acc + (Number(e.amount) || 0), 0);

  const subtotal = useLedgerAsSingleSource
    ? Math.max(
        0,
        Number(
          (
            folioSummary.grossTotal -
            folioSummary.exclusiveTaxes +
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
            totalExclusiveTaxDebits +
            unpostedRoomBase +
            unpostedLiveOverstayAmount
          ).toFixed(2)
        )
      );

  const activeTaxes = (hotel.taxes || []).filter((t) => {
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

  let taxTotal = 0;
  let exclusiveTaxTotal = 0;
  let unpostedRoomExclusiveTax = 0;
  const unpostedRoomTaxBase = Number((unpostedRoomBase + unpostedLiveOverstayAmount).toFixed(2));

  const taxBreakdown: ReceiptTaxBreakdownItem[] = activeTaxes.map((tax) => {
    let amount = 0;

    if (isNoShowOrCancelledRes) {
      return { ...tax, amount: 0 };
    }

    const taxNameLower = getSafeStr(tax.name).toLowerCase();
    const pct = Number(tax.percentage) || 0;

    if (totalTaxDebits > 0) {
      amount = processedEntries
        .filter(
          (e) =>
            getSafeStr(e.category).toLowerCase() === 'tax' &&
            e.type === 'debit' &&
            getSafeStr(e.description).toLowerCase().includes(taxNameLower)
        )
        .reduce((acc, e) => acc + (Number(e.amount) || 0), 0);

      if (
        (type === 'corporate' || type === 'comprehensive') &&
        unpostedRoomTaxBase > 0 &&
        !tax.isInclusive &&
        isRoomApplicableTax(tax)
      ) {
        const addedExcl = Number((unpostedRoomTaxBase * (pct / 100)).toFixed(2));
        amount += addedExcl;
        unpostedRoomExclusiveTax += addedExcl;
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
        amount = Number((subtotal - subtotal / (1 + pct / 100)).toFixed(2));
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

      if (useLedgerAsSingleSource) {
        if (tax.isInclusive) {
          amount = Number((subtotal - subtotal / (1 + pct / 100)).toFixed(2));
        } else if (hasMergedHiddenTaxInLedger || folioSummary.grossTotal > 0.01) {
          // Posted charges in ledger had no visible exclusive tax debit (either hidden merged tax
          // or pre-tax posted charges); only compute exclusive tax on unposted booked/overstay nights
          if (unpostedRoomTaxBase > 0 && isRoomApplicableTax(tax)) {
            const addedExcl = Number((unpostedRoomTaxBase * (pct / 100)).toFixed(2));
            amount = addedExcl;
            unpostedRoomExclusiveTax += addedExcl;
          }
        } else {
          // Ledger only holds credits/payments (e.g. confirmed booking with advance deposit):
          // subtotal equals unposted room/overstay charges
          if (unpostedRoomTaxBase > 0 && isRoomApplicableTax(tax)) {
            const addedExcl = Number((unpostedRoomTaxBase * (pct / 100)).toFixed(2));
            amount = addedExcl;
            unpostedRoomExclusiveTax += addedExcl;
          }
        }
      } else {
        const storedTax = reservation?.taxDetails?.find((t) => t.name === tax.name);
        if (
          storedTax &&
          shouldUseStoredReservationTax({
            reservation,
            tax,
            subtotal,
            storedTaxAmount: Number(storedTax.amount) || 0,
          })
        ) {
          const baseTaxAmount = Number(storedTax.amount) || 0;
          const overstayCharge = reservation
            ? calculateReservationAccount(reservation, hotel, filteredEntries).totalOverstayCharges
            : 0;
          const overstayTaxAmount = tax.isInclusive
            ? overstayCharge - overstayCharge / (1 + pct / 100)
            : overstayCharge * (pct / 100);
          amount = Number((baseTaxAmount + overstayTaxAmount).toFixed(2));
        } else if (tax.isInclusive) {
          amount = Number((subtotal - subtotal / (1 + pct / 100)).toFixed(2));
        } else if (type === 'restaurant' || subtotal > unpostedRoomTaxBase + 0.01) {
          amount = Number((subtotal * (pct / 100)).toFixed(2));
        } else if (isRoomApplicableTax(tax)) {
          amount = Number((subtotal * (pct / 100)).toFixed(2));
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
  if (totalTaxDebits > 0 && !isNoShowOrCancelledRes) {
    const matchedExclusiveTaxTotal = taxBreakdown
      .filter((t) => !t.isInclusive)
      .reduce((acc, t) => acc + t.amount, 0);
    otherTaxAmount =
      totalExclusiveTaxDebits > matchedExclusiveTaxTotal
        ? Number((totalExclusiveTaxDebits - matchedExclusiveTaxTotal).toFixed(2))
        : 0;
    if (otherTaxAmount > 0.01) {
      exclusiveTaxTotal += otherTaxAmount;
    }
  }

  unpostedRoomExclusiveTax = Number(unpostedRoomExclusiveTax.toFixed(2));
  const unpostedChargesWithTax = Number(
    (unpostedRoomBase + unpostedLiveOverstayAmount + unpostedRoomExclusiveTax).toFixed(2)
  );

  let grandTotal = useLedgerAsSingleSource
    ? Number(
        (folioSummary.grossTotal + folioSummary.rateAdjustments + unpostedChargesWithTax).toFixed(2)
      )
    : Number((subtotal + exclusiveTaxTotal + totalRateAdjustments).toFixed(2));

  const hasTransfer =
    reservation ? hasReservationRoomTransfer(reservation, hotel, reconciledEntries) : false;

  if (
    !useLedgerAsSingleSource &&
    reservation &&
    type !== 'corporate' &&
    type !== 'restaurant' &&
    folioType !== 'company' &&
    !isNoShowOrCancelledRes &&
    !hasTransfer &&
    (reservation.totalAmount || 0) > grandTotal + 0.01
  ) {
    grandTotal = Number((reservation.totalAmount || 0).toFixed(2));
  }

  const hasPaymentInLedger = activeLedger.some(
    (e) =>
      !e.voided &&
      String(e.status || '').toLowerCase() !== 'voided' &&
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
    ? Number((folioSummary.balanceDue + unpostedChargesWithTax).toFixed(2))
    : Number((grandTotal - netPaid).toFixed(2));

  if (!useLedgerAsSingleSource && reservation && type !== 'corporate' && type !== 'restaurant') {
    const liveBal = getReservationLiveBalance(reservation, hotel, activeLedger);
    if (isNoShowOrCancelledRes) {
      grandTotal = Math.max(0, Number(totalChargeDebits.toFixed(2)));
      balance = Number((grandTotal - netPaid).toFixed(2));
    } else if (liveBal > balance + 0.01) {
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

