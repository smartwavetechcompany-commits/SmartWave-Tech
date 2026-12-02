import React, { useState, useEffect, useRef, useMemo } from 'react';
import { Reservation, Hotel, LedgerEntry, CorporateAccount, Tax } from '../types';
import { formatCurrency, cn } from '../utils';
import { format, addDays, parseISO, startOfDay, isAfter } from 'date-fns';
import { useAuth } from '../contexts/AuthContext';
import { Printer, Receipt, Calendar, User, Building2, MapPin, Phone, Mail } from 'lucide-react';
import { BillingEngine, calculateBilling, getReservationLiveBalance } from '../utils/billingEngine';
import { calculateReservationAccount, cleanLedgerDescription, calculateCorporateUnpostedStayBreakdown } from '../utils/financialUtils';
import { calculateStayDuration, parseTimestampToDate, safeFormatDate } from '../utils/dateUtils';
import { calculateBookedRoomTotal, getNightlyRateForStayIndex } from '../utils/rateSnapshot';
import { isPostedPenaltyLedgerEntry } from '../utils/policyUtils';
import { collection, doc, query, where, onSnapshot, limit } from 'firebase/firestore';
import { db } from '../firebase';
import { printDocument } from '../utils/printUtils';
import {
  computeReceiptUnpostedRoomBase,
  isRoomApplicableTax,
  shouldUseStoredReservationTax,
} from '../utils/receiptStayReconciliation';
import {
  computeFolioSummary,
  formatRoomChargeDisplayLabel,
  isRateAdjustmentEntry,
} from '../modules/shared/folioSummary';
import {
  extractRoomTransfersForReceipt,
  formatReceiptAccommodationLabel,
  isRoomTransferLedgerEntry,
  type RoomCatalogItem,
  type RoomTypeCatalogItem,
  type RoomTransferActivityLogItem,
} from '../utils/receiptRoomTransferPresentation';

const getSafeStr = (val: any, fallback: string = ''): string => {
  if (typeof val === 'string') return val;
  if (val && typeof val === 'object') return String(val.name || val.text || val.description || fallback);
  return String(val || fallback);
};

const formatReceiptDescription = (val: any, fallback: string = ''): string => {
  return getSafeStr(val, fallback)
    .replace(/\s*[\[(]\s*(?:inclusive|exclusive|incl\.?|excl\.?)\s*[\])]/gi, '')
    .replace(/\s{2,}/g, ' ')
    .trim();
};

export function processLedgerTaxes(
  entries: LedgerEntry[],
  taxes: Tax[] = [],
  showOnField: 'showOnReceipt' | 'showOnFolio'
): LedgerEntry[] {
  const result: LedgerEntry[] = [];
  const taxEntriesToMerge: { taxEntry: LedgerEntry; targetParentDesc: string }[] = [];

  const nonTaxEntries = entries
    .filter(e => String(e.category) !== 'tax' || e.type !== 'debit')
    .map(e => ({ ...e }));

  const taxDebits = entries.filter(e => String(e.category) === 'tax' && e.type === 'debit');
  const sortedTaxes = [...(taxes || [])].sort((a, b) => b.name.length - a.name.length);

  for (const taxEntry of taxDebits) {
    const taxDesc = getSafeStr(taxEntry.description).toLowerCase();
    const matchedTax = sortedTaxes.find(t => 
      taxDesc.includes((t.name || '').toLowerCase())
    );

    const isVisible = matchedTax ? (matchedTax[showOnField] !== false) : true;

    if (!isVisible) {
      let parentDesc = '';
      const forIndex = taxDesc.lastIndexOf(' for ');
      if (forIndex !== -1) {
        parentDesc = taxDesc.slice(forIndex + 5).trim();
      }

      taxEntriesToMerge.push({
        taxEntry,
        targetParentDesc: parentDesc.toLowerCase()
      });
    } else {
      result.push({ ...taxEntry });
    }
  }

  for (const { taxEntry, targetParentDesc } of taxEntriesToMerge) {
    let merged = false;
    
    const parent = nonTaxEntries.find(parentEntry => {
      if (parentEntry.type !== 'debit') return false;
      const pDesc = getSafeStr(parentEntry.description).toLowerCase();
      const descMatches = pDesc === targetParentDesc ||
                          targetParentDesc.includes(pDesc) ||
                          pDesc.includes(targetParentDesc);
      
      const timeMatches = parentEntry.timestamp === taxEntry.timestamp || 
                          Math.abs(parseTimestampToDate(parentEntry.timestamp).getTime() - parseTimestampToDate(taxEntry.timestamp).getTime()) < 5000;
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
 * Safeguard for receipt accuracy when a posted room or overstay debit was split to its
 * pre-tax net base (e.g. ₦73,016 from a ₦90,000 inclusive rate) but one or more of its
 * matching [Inclusive] tax ledger entries are missing from the ledger.
 * Pure read-only reconciliation for receipt totals/taxes; never mutates stored data or
 * alters business logic, and only triggers when the posted debit mathematically matches
 * the exact pre-tax split of its gross rate.
 */
export function reconcileMissingRoomInclusiveTaxes(
  entries: LedgerEntry[],
  hotel: Hotel | null | undefined,
  reservation?: Reservation,
  corporateReservations?: Reservation[]
): LedgerEntry[] {
  if (!entries || entries.length === 0 || !hotel?.taxes || hotel.taxes.length === 0) {
    return entries;
  }

  const activeRoomInclusiveTaxes = hotel.taxes.filter(t => {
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

  if (activeRoomInclusiveTaxes.length === 0) {
    return entries;
  }

  const taxFractionSum = activeRoomInclusiveTaxes.reduce(
    (sum, t) => sum + (t.percentage / (100 + t.percentage)),
    0
  );
  if (taxFractionSum <= 0 || taxFractionSum >= 1) {
    return entries;
  }

  const existingTaxDebits = entries.filter(
    e => e.type === 'debit' && getSafeStr(e.category).toLowerCase() === 'tax'
  );

  const synthesizedTaxes: LedgerEntry[] = [];

  for (const entry of entries) {
    if (entry.type !== 'debit') continue;
    const cat = getSafeStr(entry.category).toLowerCase();
    const isRoomCharge =
      cat === 'room' ||
      entry.chargeType === 'room_rate' ||
      entry.chargeType === 'overstay';
    if (!isRoomCharge || !(entry.amount > 0)) continue;

    const entryDesc = getSafeStr(entry.description).toLowerCase().trim();
    const entryTime = entry.timestamp ? parseTimestampToDate(entry.timestamp).getTime() : NaN;

    // Identify which active inclusive taxes are already present for this room debit
    const missingTaxes = activeRoomInclusiveTaxes.filter(tax => {
      const taxNameLower = (tax.name || '').toLowerCase().trim();
      const hasMatchingTax = existingTaxDebits.some(t => {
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

    // Resolve candidate gross nightly rates for this debit
    const matchedRes =
      reservation && (!entry.reservationId || entry.reservationId === reservation.id)
        ? reservation
        : corporateReservations?.find(r => r.id === entry.reservationId);

    const candidateGrossRates: number[] = [];
    const appliedRate = Number((entry as any).appliedNightlyRate || 0);
    if (appliedRate > 0) candidateGrossRates.push(appliedRate);

    if (matchedRes) {
      const engineRate = BillingEngine.getNightlyRate(matchedRes, hotel, entries);
      if (engineRate > 0 && !candidateGrossRates.includes(engineRate)) {
        candidateGrossRates.push(engineRate);
      }
      const snapshotRates = matchedRes.rateSnapshot?.nightlyRates || [];
      snapshotRates.forEach(sn => {
        if (sn.rate > 0 && !candidateGrossRates.includes(sn.rate)) {
          candidateGrossRates.push(sn.rate);
        }
      });
    }

    // Only recover missing inclusive taxes when entry.amount matches the pre-tax split of a valid gross rate
    const matchedGross = candidateGrossRates.find(gross => {
      if (gross <= entry.amount + 0.5) return false;
      const expectedPreTax = gross * (1 - taxFractionSum);
      const tolerance = Math.max(2, gross * 0.005);
      return Math.abs(entry.amount - expectedPreTax) <= tolerance;
    });

    if (!matchedGross) continue;

    for (const tax of missingTaxes) {
      const taxAmount = matchedGross - (matchedGross / (1 + tax.percentage / 100));
      synthesizedTaxes.push({
        id: `reconciled-tax-${entry.id || entryDesc}-${tax.id || tax.name}`,
        hotelId: entry.hotelId || hotel.id,
        guestId: entry.guestId || matchedRes?.guestId || '',
        reservationId: entry.reservationId || matchedRes?.id,
        corporateId: entry.corporateId,
        type: 'debit',
        category: 'tax',
        amount: taxAmount,
        description: `${tax.name} (${tax.percentage}%) [Inclusive] for ${getSafeStr(entry.description)}`,
        timestamp: entry.timestamp,
        postedBy: entry.postedBy || 'system'
      });
    }
  }

  return synthesizedTaxes.length > 0 ? [...entries, ...synthesizedTaxes] : entries;
}

interface ReceiptProps {
  hotel: Hotel;
  reservation?: Reservation;
  account?: CorporateAccount;
  type: 'restaurant' | 'comprehensive' | 'corporate';
  ledgerEntries?: LedgerEntry[];
  folioType?: 'guest' | 'company' | 'all';
  corporateReservations?: Reservation[];
}

export function ReceiptGenerator({ hotel, reservation: initialReservation, account, type, ledgerEntries = [], folioType = 'all', corporateReservations }: ReceiptProps) {
  const { currency, exchangeRate } = useAuth();
  const branding = hotel.branding || {};

  // Live reservation listener so receipt always reflects latest stay extensions, nights, and updated stay total
  const [liveReservation, setLiveReservation] = useState<Reservation | null>(null);
  useEffect(() => {
    setLiveReservation(null);
    if (!hotel?.id || !initialReservation?.id) return;
    const resDocRef = doc(db, 'hotels', hotel.id, 'reservations', initialReservation.id);
    const unsub = onSnapshot(resDocRef, (snap) => {
      if (snap.exists()) {
        setLiveReservation({ id: snap.id, ...snap.data() } as Reservation);
      }
    }, () => {});
    return () => unsub();
  }, [hotel?.id, initialReservation?.id]);

  const reservation = liveReservation || initialReservation;

  // Auto-fetch ledger entries if not passed
  const [fetchedLedger, setFetchedLedger] = useState<LedgerEntry[]>([]);
  const [fetchedCorpReservations, setFetchedCorpReservations] = useState<Reservation[]>([]);
  useEffect(() => {
    if (ledgerEntries && ledgerEntries.length > 0) return;
    if (!hotel?.id) return;

    if (reservation?.id) {
      const q = query(
        collection(db, 'hotels', hotel.id, 'ledger'),
        where('reservationId', '==', reservation.id),
        limit(1000)
      );
      const unsub = onSnapshot(q, (snap) => {
        const entries: LedgerEntry[] = [];
        snap.forEach((doc) => entries.push({ id: doc.id, ...doc.data() } as LedgerEntry));
        setFetchedLedger(entries);
      });
      return () => unsub();
    } else if (account?.id) {
      const q = query(
        collection(db, 'hotels', hotel.id, 'ledger'),
        where('corporateId', '==', account.id),
        limit(1000)
      );
      const unsub = onSnapshot(q, (snap) => {
        const entries: LedgerEntry[] = [];
        snap.forEach((doc) => entries.push({ id: doc.id, ...doc.data() } as LedgerEntry));
        setFetchedLedger(entries);
      });
      return () => unsub();
    }
  }, [hotel?.id, reservation?.id, account?.id, ledgerEntries]);

  useEffect(() => {
    if (type !== 'corporate' || !hotel?.id || !account?.id || corporateReservations) return;
    const q = query(
      collection(db, 'hotels', hotel.id, 'reservations'),
      where('corporateId', '==', account.id),
      limit(500)
    );
    const unsub = onSnapshot(q, (snap) => {
      const items: Reservation[] = [];
      snap.forEach((d) => items.push({ id: d.id, ...d.data() } as Reservation));
      setFetchedCorpReservations(items.filter(r => r.status === 'checked_in'));
    });
    return () => unsub();
  }, [type, hotel?.id, account?.id, corporateReservations]);

  const activeLedger = (ledgerEntries && ledgerEntries.length > 0) ? ledgerEntries : fetchedLedger;

  // Read-only room transfer metadata listeners (strictly presentation-only, never alters financial totals)
  const [transferActivityLogs, setTransferActivityLogs] = useState<RoomTransferActivityLogItem[]>([]);
  const [catalogRooms, setCatalogRooms] = useState<RoomCatalogItem[]>([]);
  const [catalogRoomTypes, setCatalogRoomTypes] = useState<RoomTypeCatalogItem[]>([]);
  const [catalogCorporateRates, setCatalogCorporateRates] = useState<any[]>([]);

  useEffect(() => {
    setTransferActivityLogs([]);
    if (type === 'restaurant' || !hotel?.id || !reservation?.id) return;
    const logsQuery = query(
      collection(db, 'hotels', hotel.id, 'activityLogs'),
      where('reservationId', '==', reservation.id),
      limit(100)
    );
    const unsub = onSnapshot(
      logsQuery,
      (snap) => {
        const items: RoomTransferActivityLogItem[] = [];
        snap.forEach((d) => {
          const data = d.data() as any;
          const act = String(data?.action || '').toUpperCase();
          if (act === 'ROOM_CHANGED' || act === 'ROOM_TRANSFER') {
            items.push({ id: d.id, ...data });
          }
        });
        setTransferActivityLogs(items);
      },
      () => {}
    );
    return () => unsub();
  }, [type, hotel?.id, reservation?.id]);

  const hasRoomTransferSignal =
    type !== 'restaurant' &&
    type !== 'corporate' &&
    Boolean(reservation?.id) &&
    (activeLedger.some(isRoomTransferLedgerEntry) || transferActivityLogs.length > 0);

  const shouldLoadCatalog =
    type !== 'restaurant' &&
    type !== 'corporate' &&
    Boolean(hotel?.id) &&
    (hasRoomTransferSignal || (reservation?.status === 'checked_in' && reservation?.autoNightDeduction !== false));

  useEffect(() => {
    if (!shouldLoadCatalog || !hotel?.id) {
      setCatalogRooms([]);
      setCatalogRoomTypes([]);
      setCatalogCorporateRates([]);
      return;
    }
    const unsubRooms = onSnapshot(
      collection(db, 'hotels', hotel.id, 'rooms'),
      (snap) => {
        const items: RoomCatalogItem[] = [];
        snap.forEach((d) => items.push({ id: d.id, ...(d.data() as any) }));
        setCatalogRooms(items);
      },
      () => {}
    );
    const unsubTypes = onSnapshot(
      collection(db, 'hotels', hotel.id, 'room_types'),
      (snap) => {
        const items: RoomTypeCatalogItem[] = [];
        snap.forEach((d) => items.push({ id: d.id, ...(d.data() as any) }));
        setCatalogRoomTypes(items);
      },
      () => {}
    );
    const unsubCorpRates = reservation?.corporateId
      ? onSnapshot(
          collection(db, 'hotels', hotel.id, 'corporate_rates'),
          (snap) => {
            const items: any[] = [];
            snap.forEach((d) => {
              const data = d.data() as any;
              if (!data.status || data.status === 'active') items.push({ id: d.id, ...data });
            });
            setCatalogCorporateRates(items);
          },
          () => {}
        )
      : () => {};
    return () => {
      unsubRooms();
      unsubTypes();
      unsubCorpRates();
    };
  }, [shouldLoadCatalog, hotel?.id, reservation?.corporateId]);

  const hotelWithCatalog = useMemo(() => {
    if (!hotel) return hotel;
    return {
      ...hotel,
      rooms: catalogRooms.length > 0 ? catalogRooms : (hotel as any).rooms,
      roomTypes: catalogRoomTypes.length > 0 ? catalogRoomTypes : (hotel as any).roomTypes,
      corporateRates: catalogCorporateRates.length > 0 ? catalogCorporateRates : (hotel as any).corporateRates,
    } as Hotel;
  }, [hotel, catalogRooms, catalogRoomTypes, catalogCorporateRates]);

  const activeCorpReservations = type === 'corporate'
    ? (corporateReservations || fetchedCorpReservations).filter(r => r.status === 'checked_in' && r.autoNightDeduction !== false)
    : [];

  // Filter entries based on folioType if reservation is corporate
  const filteredEntries = (reservation?.corporateId && folioType && folioType !== 'all')
    ? activeLedger.filter(e => {
        if (folioType === 'company') {
          return !!e.corporateId;
        }
        // Guest receipt: Include personal charges plus payments and credits applied to this reservation so payments received and balance due reflect settlements accurately
        return !e.corporateId || e.type === 'credit';
      })
    : activeLedger;

  // Recover any missing [Inclusive] tax entries for posted pre-tax room/overstay debits
  const reconciledEntries = type === 'restaurant'
    ? filteredEntries
    : reconcileMissingRoomInclusiveTaxes(filteredEntries, hotelWithCatalog, reservation, activeCorpReservations);

  // Merge hidden taxes into their parent entries based on active settings
  const processedEntries = processLedgerTaxes(reconciledEntries, hotel.taxes || [], 'showOnReceipt');
  
  const isNoShowOrCancelledRes = reservation?.status === 'no_show' || reservation?.status === 'cancelled';
  const folioSummary = computeFolioSummary(processedEntries, {
    currentRoomNumber: reservation?.roomNumber,
    reservationStatus: reservation?.status,
  });
  const useLedgerAsSingleSource = Boolean(
    type !== 'corporate' && type !== 'restaurant' && folioSummary.hasEntries
  );

  const debits = processedEntries.filter(e => e.type === 'debit');
  const chargeDebits = debits.filter(e => {
    if (getSafeStr(e.category).toLowerCase() === 'refund') return false;
    if (isNoShowOrCancelledRes) return isPostedPenaltyLedgerEntry(e, reservation?.status);
    return true;
  });
  const credits = processedEntries.filter(e => e.type === 'credit');
  const nonAdjustmentCredits = credits.filter(e => !isRateAdjustmentEntry(e));
  const rateAdjustmentItems = folioSummary.lineItems.filter(item => item.kind === 'rate_adjustment');
  const roomTransfers =
    type !== 'restaurant' && type !== 'corporate' && reservation
      ? extractRoomTransfersForReceipt({
          ledgerEntries: reconciledEntries,
          reservation,
          rooms: catalogRooms,
          roomTypes: catalogRoomTypes,
          activityLogs: transferActivityLogs,
        })
      : [];
  const nonTransferRateAdjustmentItems =
    roomTransfers.length > 0
      ? rateAdjustmentItems.filter(item => !isRoomTransferLedgerEntry(item.raw))
      : rateAdjustmentItems;
  
  const totalDebits = debits.reduce((acc, e) => acc + e.amount, 0);
  const totalChargeDebits = chargeDebits.reduce((acc, e) => acc + e.amount, 0);
  const totalCredits = credits.reduce((acc, e) => acc + e.amount, 0);
  
  const totalDiscounts = folioSummary.discounts;
  const totalTransfers = folioSummary.cityLedgerTransfers;
  const totalReversals = folioSummary.reversals;
  const totalPayments = folioSummary.paymentsReceived;
  const totalRateAdjustments = folioSummary.rateAdjustments;

  const isLinkedRoomCreditAllocation = (e: LedgerEntry) => {
    const desc = getSafeStr(e.description).toLowerCase();
    return desc.includes('linked room') || desc.includes('master credit applied');
  };
  const allRefundCategoryDebits = debits.filter(e => getSafeStr(e.category).toLowerCase() === 'refund');
  const linkedRoomAllocations = allRefundCategoryDebits.filter(isLinkedRoomCreditAllocation);
  const totalLinkedRoomAllocations = linkedRoomAllocations.reduce((acc, e) => acc + e.amount, 0);
  const refundDebits = allRefundCategoryDebits.filter(e => !isLinkedRoomCreditAllocation(e));
  const totalRefunds = refundDebits.reduce((acc, e) => acc + e.amount, 0);
  
  const totalTaxDebits = processedEntries.filter(e => getSafeStr(e.category) === 'tax' && e.type === 'debit').reduce((acc, e) => acc + e.amount, 0);
  let otherTaxAmount = 0;
  
  // Room charges check (exclude room-transfer rate adjustments so they live in the Adjustments section)
  const roomDebits = debits.filter(
    e =>
      !isRateAdjustmentEntry(e) &&
      (getSafeStr(e.category).toLowerCase() === 'room' || e.chargeType === 'room_rate')
  );
  const hasRoomChargeInLedger = roomDebits.length > 0;
  const postedNightsCount = roomDebits.length;

  let unpostedRoomBase = 0;
  if (reservation && type !== 'restaurant' && !isNoShowOrCancelledRes && !useLedgerAsSingleSource) {
    // Only project unposted base room charges when the reservation has NO posted ledger entries yet
    // (e.g. pre-check-in preview receipt). Never invent unposted lines by subtracting reservation totals
    // once ledger entries exist.
    const reconstructedEntries = BillingEngine.reconstructInclusiveTaxes(reconciledEntries);
    const reconstructedRoomDebits = reconstructedEntries.filter(
      e =>
        e.type === 'debit' &&
        !isRateAdjustmentEntry(e) &&
        (getSafeStr(e.category).toLowerCase() === 'room' || e.chargeType === 'room_rate' || e.chargeType === 'overstay')
    );
    const stayRecon = computeReceiptUnpostedRoomBase({
      reservation,
      hotel: hotelWithCatalog,
      reconciledEntries,
      roomDebits,
      reconstructedRoomDebits,
      folioType,
    });
    unpostedRoomBase = stayRecon.unpostedRoomBase;
  } else if (type === 'corporate' && activeCorpReservations.length > 0) {
    unpostedRoomBase = Number(
      activeCorpReservations
        .reduce((sum, corpRes) => {
          const corpResEntries = filteredEntries.filter(e => e.reservationId === corpRes.id);
          return sum + calculateCorporateUnpostedStayBreakdown(corpRes, hotelWithCatalog, corpResEntries).unpostedRoomBase;
        }, 0)
        .toFixed(2)
    );
  }

  // Read-only live overstay presentation when ledger entries exist (useLedgerAsSingleSource)
  // so unposted checked-in overstay nights past grace period appear on the official receipt
  // at the current room rate (if transferred) without ever double-counting posted overstay debits.
  const postedOverstayDebits = debits.filter(
    e =>
      !isRateAdjustmentEntry(e) &&
      (e.chargeType === 'overstay' || getSafeStr(e.description).toLowerCase().includes('overstay'))
  );
  const postedOverstayCount = postedOverstayDebits.length;
  const shouldIncludeUnpostedLiveOverstay = Boolean(
    useLedgerAsSingleSource &&
    reservation &&
    !isNoShowOrCancelledRes &&
    reservation.status === 'checked_in' &&
    reservation.autoNightDeduction !== false &&
    folioType !== 'company'
  );
  const liveStayDuration = reservation
    ? calculateStayDuration(
        reservation.checkIn,
        reservation.checkOut,
        reservation.overstayNights,
        reservation.status,
        { hotel: hotelWithCatalog, res: reservation }
      )
    : null;
  const unpostedOverstayNights =
    shouldIncludeUnpostedLiveOverstay && liveStayDuration
      ? Math.max(0, liveStayDuration.overstayNights - postedOverstayCount)
      : 0;
  const overstayNightlyRate =
    unpostedOverstayNights > 0 && reservation
      ? BillingEngine.getOverstayNightlyRate(reservation, hotelWithCatalog, reconciledEntries)
      : 0;
  const unpostedLiveOverstayAmount =
    unpostedOverstayNights > 0 && overstayNightlyRate > 0
      ? Number((unpostedOverstayNights * overstayNightlyRate).toFixed(2))
      : 0;

  // Subtotal represents gross charges of stay/service items BEFORE rate adjustments & exclusive taxes.
  const totalExclusiveTaxDebits = processedEntries
    .filter(e => getSafeStr(e.category) === 'tax' && e.type === 'debit' && !getSafeStr(e.description).toLowerCase().includes('inclusive'))
    .reduce((acc, e) => acc + e.amount, 0);

  const subtotal = useLedgerAsSingleSource
    ? Math.max(0, Number((folioSummary.grossTotal - folioSummary.exclusiveTaxes + unpostedLiveOverstayAmount).toFixed(2)))
    : Math.max(0, (totalChargeDebits - folioSummary.rateAdjustmentIncreases - totalExclusiveTaxDebits) + unpostedRoomBase);
  
  // Calculate Taxes
  const activeTaxes = (hotel.taxes || []).filter(t => {
    const status = (t.status || '').toLowerCase();
    const category = (t.category || '').toLowerCase();
    if (status !== 'active') return false;
    if (type === 'restaurant') {
      return category === 'restaurant' || category === 'all';
    }
    if (type === 'comprehensive' || type === 'corporate') {
      return true; // Show all taxes on comprehensive/corporate receipt
    }
    return category === 'all';
  });

  let taxTotal = 0;
  let exclusiveTaxTotal = 0;
  let unpostedOverstayExclusiveTax = 0;
  const taxBreakdown = activeTaxes.map(tax => {
    let amount = 0;

    // For No-Show / Cancelled reservations, do not project or inherit original stay taxes
    if (isNoShowOrCancelledRes) {
      return { ...tax, amount: 0 };
    }
    
    // If we have taxes in ledger, use them for accurate reporting
    if (totalTaxDebits > 0) {
      amount = processedEntries
        .filter(e => e.category === 'tax' && e.type === 'debit' && e.description.toLowerCase().includes(tax.name.toLowerCase()))
        .reduce((acc, e) => acc + e.amount, 0);

      // Include projected exclusive room tax on unposted stay/extension/overstay nights for both guest and corporate receipts
      const unpostedRoomTaxBase = unpostedRoomBase + unpostedLiveOverstayAmount;
      if ((type === 'corporate' || type === 'comprehensive') && unpostedRoomTaxBase > 0 && !tax.isInclusive) {
        if (isRoomApplicableTax(tax)) {
          const addedExcl = Number((unpostedRoomTaxBase * (tax.percentage / 100)).toFixed(2));
          amount += addedExcl;
          if (unpostedLiveOverstayAmount > 0) {
            unpostedOverstayExclusiveTax += Number((unpostedLiveOverstayAmount * (tax.percentage / 100)).toFixed(2));
          }
        }
      }

      if (amount > 0 && tax.isInclusive && unpostedLiveOverstayAmount > 0 && isRoomApplicableTax(tax)) {
        amount += Number((unpostedLiveOverstayAmount - (unpostedLiveOverstayAmount / (1 + (tax.percentage / 100)))).toFixed(2));
      }
      
      // If amount is 0 in ledger, it might be an inclusive tax that was only added to description
      if (amount === 0 && tax.isInclusive) {
        amount = subtotal - (subtotal / (1 + (tax.percentage / 100)));
      }
      
      taxTotal += amount;
      if (!tax.isInclusive) {
        exclusiveTaxTotal += amount;
      }
    } else {
      // Fallback to calculation if ledger has no tax debits (e.g. pending booking or pre-audit preview)
      // Only reuse reservation.taxDetails when it still aligns with the current stay subtotal (not stale post-extension)
      const storedTax = reservation?.taxDetails?.find(t => t.name === tax.name);
      if (
        storedTax &&
        shouldUseStoredReservationTax({
          reservation,
          tax,
          subtotal,
          storedTaxAmount: Number(storedTax.amount) || 0,
        })
      ) {
        const baseTaxAmount = storedTax.amount;
        const overstayCharge = reservation ? calculateReservationAccount(reservation, hotelWithCatalog, filteredEntries).totalOverstayCharges : 0;
        const overstayTaxAmount = tax.isInclusive
          ? overstayCharge - (overstayCharge / (1 + (tax.percentage / 100)))
          : overstayCharge * (tax.percentage / 100);
        amount = baseTaxAmount + overstayTaxAmount;
      } else {
        amount = tax.isInclusive 
          ? subtotal - (subtotal / (1 + (tax.percentage / 100)))
          : subtotal * (tax.percentage / 100);
      }
      
      taxTotal += amount;
      if (!tax.isInclusive) {
        exclusiveTaxTotal += amount;
        if (unpostedLiveOverstayAmount > 0 && isRoomApplicableTax(tax)) {
          unpostedOverstayExclusiveTax += Number((unpostedLiveOverstayAmount * (tax.percentage / 100)).toFixed(2));
        }
      }
    }
    return { ...tax, amount };
  });

  // Handle other taxes in ledger
  if (totalTaxDebits > 0 && !isNoShowOrCancelledRes) {
    const matchedExclusiveTaxTotal = taxBreakdown.filter(t => !t.isInclusive).reduce((acc, t) => acc + t.amount, 0);
    otherTaxAmount = totalExclusiveTaxDebits > matchedExclusiveTaxTotal ? totalExclusiveTaxDebits - matchedExclusiveTaxTotal : 0;
    if (otherTaxAmount > 0.01) {
      exclusiveTaxTotal += otherTaxAmount;
    }
  }

  let grandTotal = useLedgerAsSingleSource
    ? Number((folioSummary.grossTotal + folioSummary.rateAdjustments + unpostedLiveOverstayAmount + unpostedOverstayExclusiveTax).toFixed(2))
    : Number((subtotal + exclusiveTaxTotal + totalRateAdjustments).toFixed(2));
  if (
    !useLedgerAsSingleSource &&
    reservation &&
    type !== 'corporate' &&
    type !== 'restaurant' &&
    folioType !== 'company' &&
    !isNoShowOrCancelledRes &&
    (reservation.totalAmount || 0) > grandTotal + 0.01
  ) {
    grandTotal = Number((reservation.totalAmount || 0).toFixed(2));
  }

  const hasPaymentInLedger = activeLedger.some(e => e.category?.toLowerCase() === 'payment' && e.type === 'credit');
  const totalNonAdjustmentCredits =
    totalPayments + totalDiscounts + totalTransfers + totalReversals +
    (type === 'corporate' ? 0 : (hasPaymentInLedger || useLedgerAsSingleSource ? 0 : (reservation?.paidAmount || 0)));
  const netPaid = Math.max(0, totalNonAdjustmentCredits - totalRefunds - totalLinkedRoomAllocations);
  let balance = useLedgerAsSingleSource
    ? Number((folioSummary.balanceDue + unpostedLiveOverstayAmount + unpostedOverstayExclusiveTax).toFixed(2))
    : Number((grandTotal - netPaid).toFixed(2));

  // Authoritative fallback cross-check when ledger entries are not yet present
  if (!useLedgerAsSingleSource && reservation && type !== 'corporate' && type !== 'restaurant') {
    const liveBal = getReservationLiveBalance(reservation, hotelWithCatalog, activeLedger);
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

  const receiptContainerRef = useRef<HTMLDivElement>(null);

  const handlePrint = () => {
    const isDocket = type === 'restaurant';
    const guestOrAccountName = type === 'corporate' ? (account?.name || 'Corporate') : (reservation?.guestName || 'Guest');
    const docTitle = `${hotel.name || 'Hotel'} - ${isDocket ? 'Docket' : 'Official Receipt'} - ${guestOrAccountName}`;

    printDocument(receiptContainerRef.current, {
      title: docTitle,
      pageSize: isDocket ? '80mm auto' : 'A4 portrait',
      pageMargin: isDocket ? '0' : '8mm'
    });
  };

  return (
    <div 
      ref={receiptContainerRef}
      id="active-hotel-receipt"
      data-printable="true"
      className={cn(
        "bg-white text-zinc-900 mx-auto font-sans shadow-2xl border border-zinc-200 print:shadow-none print:border-0 print:m-0 box-border",
        (type === 'comprehensive' || type === 'corporate')
          ? "w-full max-w-[210mm] min-h-[297mm] print:min-h-0 print:w-full print:max-w-full pt-7 px-8 sm:px-10 pb-8 print:px-5 print:py-4 receipt-container"
          : "w-[80mm] p-4 print:p-2 docket-container"
      )}
    >
      {/* Hotel Header */}
      <div className="text-center border-b-2 border-zinc-900 pb-5 mb-5 print:pb-4 print:mb-4">
        {(branding.showLogoOnReceipt ?? true) && (
          branding.logoUrl ? (
            <img src={branding.logoUrl} alt={hotel.name} className="h-20 mx-auto mb-4 object-contain max-w-[240px]" referrerPolicy="no-referrer" />
          ) : (
            <div className="w-16 h-16 bg-zinc-100 text-zinc-900 rounded-full flex items-center justify-center mx-auto mb-4 font-black text-2xl border-2 border-zinc-900">
              {hotel.name.charAt(0)}
            </div>
          )
        )}
        <h1 className="text-2xl font-black uppercase tracking-tighter">{branding.organizationName || hotel.name}</h1>
        
        <div className="text-[10px] text-zinc-500 font-medium mt-1.5 space-y-1">
          {(branding.showAddressOnReceipt ?? true) && branding.address && (
            <p className="flex items-center justify-center gap-1"><MapPin size={10} /> {branding.address}</p>
          )}

          <div className="flex flex-wrap items-center justify-center gap-x-3 gap-y-0.5">
            {(branding.showPhoneOnReceipt ?? true) && branding.phone && (
              <p className="flex items-center gap-1"><Phone size={10} /> {branding.phone}</p>
            )}
            {(branding.showEmailOnReceipt ?? true) && branding.email && (
              <p className="flex items-center gap-1"><Mail size={10} /> {branding.email}</p>
            )}
            {(branding.showWebsiteOnReceipt ?? true) && (branding.website || hotel.website) && (
              <p className="text-emerald-700 font-bold">{branding.website || hotel.website}</p>
            )}
          </div>

          {/* Tax Identification (TIN) & CAC / Business Registration Number */}
          {((branding.showTinOnReceipt ?? true) && branding.tin || (branding.showCacOnReceipt ?? true) && branding.cac) && (
            <div className="flex flex-wrap items-center justify-center gap-x-4 gap-y-0.5 pt-0.5 text-zinc-600 font-mono text-[9px]">
              {(branding.showTinOnReceipt ?? true) && branding.tin && (
                <span className="bg-zinc-100 px-2 py-0.5 rounded border border-zinc-200">
                  <strong className="font-sans font-bold text-zinc-800">TIN:</strong> {branding.tin}
                </span>
              )}
              {(branding.showCacOnReceipt ?? true) && branding.cac && (
                <span className="bg-zinc-100 px-2 py-0.5 rounded border border-zinc-200">
                  <strong className="font-sans font-bold text-zinc-800">CAC / RC:</strong> {branding.cac}
                </span>
              )}
            </div>
          )}

          {/* Additional Custom Information Fields */}
          {branding.customInfo && branding.customInfo.filter(c => c.isEnabled && c.label && c.value).length > 0 && (
            <div className="flex flex-wrap items-center justify-center gap-x-3 gap-y-1 pt-1 text-zinc-600 text-[9px]">
              {branding.customInfo.filter(c => c.isEnabled && c.label && c.value).map((info, idx) => (
                <span key={`${info.id || 'custom-info'}-${idx}`} className="bg-zinc-50 px-2 py-0.5 rounded border border-zinc-200/80">
                  <span className="font-bold text-zinc-800">{info.label}:</span> {info.value}
                </span>
              ))}
            </div>
          )}
        </div>
      </div>

      {/* Receipt Info Grid */}
      <div className="grid grid-cols-2 gap-x-6 gap-y-4 mb-6 print:mb-4 text-sm">
        <div className="min-w-0">
          <p className="text-zinc-400 font-bold uppercase tracking-widest text-[9px] mb-1 flex items-center gap-1">
            <User size={10} /> {type === 'corporate' ? 'Account Details' : 'Guest Details'}
          </p>
          <p className="font-bold text-base break-words">{type === 'corporate' ? account?.name : reservation?.guestName}</p>
          <p className="text-zinc-500 text-xs break-all">{type === 'corporate' ? account?.email : reservation?.guestEmail}</p>
          {type === 'corporate' && account?.taxId && <p className="text-zinc-400 text-[10px] mt-0.5">Tax ID: {account.taxId}</p>}
        </div>
        <div className="text-right min-w-0">
          <p className="text-zinc-400 font-bold uppercase tracking-widest text-[9px] mb-1 flex items-center justify-end gap-1">
            <Receipt size={10} className="shrink-0" /> {branding.customReceiptTitle || (type === 'corporate' ? 'OFFICIAL CORPORATE RECEIPT' : (folioType === 'company' ? 'CORPORATE FOLIO STATEMENT' : (folioType === 'all' ? 'CONSOLIDATED GUEST FOLIO STATEMENT' : 'OFFICIAL GUEST RECEIPT')))}
          </p>
          <p className="font-bold text-base">#{type === 'corporate' ? (account?.id || '').slice(-8).toUpperCase() : (reservation?.id || '').slice(-8).toUpperCase()}</p>
          <p className="text-zinc-500 text-xs">{format(new Date(), 'MMMM dd, yyyy HH:mm')}</p>
        </div>
        
        {reservation ? (
          <>
            <div>
              <p className="text-zinc-400 font-bold uppercase tracking-widest text-[9px] mb-1 flex items-center gap-1">
                <Calendar size={10} /> Stay Details
              </p>
              <p className="font-bold text-sm">Room {reservation.roomNumber}</p>
              <p className="text-zinc-500 text-xs">
                {safeFormatDate(reservation.checkIn, 'MMM dd', 'N/A')} - {safeFormatDate(reservation.checkOut, 'MMM dd, yyyy', 'N/A')}
              </p>
            </div>
            <div className="text-right">
              <p className="text-zinc-400 font-bold uppercase tracking-widest text-[9px] mb-1">Status</p>
              <span className="px-2 py-0.5 bg-zinc-100 rounded text-[10px] font-bold uppercase">
                {reservation.status.replace('_', ' ')}
              </span>
            </div>
          </>
        ) : type === 'corporate' && account ? (
          <>
            <div>
              <p className="text-zinc-400 font-bold uppercase tracking-widest text-[9px] mb-1 flex items-center gap-1">
                <Building2 size={10} /> Contact Person
              </p>
              <p className="font-bold text-sm">{account.contactPerson}</p>
              <p className="text-zinc-500 text-xs">{account.phone}</p>
            </div>
            <div className="text-right">
              <p className="text-zinc-400 font-bold uppercase tracking-widest text-[9px] mb-1">Billing Cycle</p>
              <span className="px-2 py-0.5 bg-zinc-100 rounded text-[10px] font-bold uppercase">
                {account.billingCycle}
              </span>
            </div>
          </>
        ) : null}
      </div>

      <div className="border-t border-zinc-100 my-4 print:my-3" />

      {/* Charges Section */}
      <div className="mt-5 space-y-4 print:mt-4 print:space-y-3">
        <div className="flex justify-between gap-4 text-[10px] font-black text-zinc-400 uppercase tracking-widest border-b border-zinc-200 pb-2">
          <span>Charges / Description</span>
          <span className="text-right shrink-0">Amount</span>
        </div>
        
        {type === 'restaurant' ? (
          <div className="space-y-3">
            {ledgerEntries.filter(e => getSafeStr(e.category) === 'restaurant' && e.type === 'debit').map((e, idx) => (
              <div key={`${e.id || 'restaurant'}-${idx}`} className="flex justify-between items-start gap-4">
                <div className="flex-1 min-w-0">
                  <p className="text-sm font-bold">{formatReceiptDescription(e.description)}</p>
                  <p className="text-[10px] text-zinc-400">{safeFormatDate(e.timestamp, 'MMM dd, HH:mm')}</p>
                </div>
                <span className="font-bold text-sm text-right shrink-0 whitespace-nowrap">{formatCurrency(e.amount, currency, exchangeRate)}</span>
              </div>
            ))}
          </div>
        ) : (
          <div className="space-y-5 print:space-y-4">
            {/* 1. ACCOMMODATION & DAILY BASE RATES BREAKDOWN */}
            <div className="space-y-2.5">
              <div className="border-l-2 border-zinc-900 pl-2.5">
                <span className="text-[10px] uppercase font-black tracking-widest text-zinc-400">1. Accommodation & Nightly Rates</span>
              </div>
              <div className="pl-3 space-y-2.5">
                {(() => {
                  if (isNoShowOrCancelledRes) {
                    return (
                      <p className="text-xs text-zinc-500 italic pl-1">
                        No accommodation charges — reservation marked {reservation?.status === 'no_show' ? 'No-Show' : 'Cancelled'} (0 chargeable nights).
                      </p>
                    );
                  }
                  const postedRoomItems = debits.filter(
                    e => !isRateAdjustmentEntry(e) && (e.category?.toLowerCase() === 'room' || e.chargeType === 'room_rate' || e.chargeType === 'overstay')
                  );
                  const renderedNights: React.ReactNode[] = [];
                  
                  // Render already posted room charges from the ledger with current room & transfer history
                  postedRoomItems.forEach((e, index) => {
                    const displayLabel =
                      roomTransfers.length > 0
                        ? formatReceiptAccommodationLabel(e.description, reservation?.roomNumber, roomTransfers)
                        : formatRoomChargeDisplayLabel(e.description, reservation?.roomNumber);
                    renderedNights.push(
                      <div key={`${e.id || 'posted-room'}-${index}`} className="flex justify-between items-start gap-4 py-0.5">
                        <div className="flex-1 min-w-0">
                          <p className="text-sm font-bold">{displayLabel || formatReceiptDescription(e.description)}</p>
                          <p className="text-[10px] text-zinc-500 font-medium">Posted Charge • Room {reservation?.roomNumber || 'N/A'}</p>
                        </div>
                        <span className="font-bold text-sm text-right shrink-0 whitespace-nowrap">{formatCurrency(e.amount, currency, exchangeRate)}</span>
                      </div>
                    );
                  });

                  // Read-only unposted live overstay lines when ledger entries exist
                  if (useLedgerAsSingleSource && unpostedOverstayNights > 0 && overstayNightlyRate > 0 && reservation) {
                    const checkOutDate = parseTimestampToDate(reservation.checkOut);
                    for (let idx = 0; idx < unpostedOverstayNights; idx++) {
                      const overstayNightNumber = postedOverstayCount + idx + 1;
                      const nightDate = (checkOutDate && !isNaN(checkOutDate.getTime()) && checkOutDate.getTime() > 0)
                        ? addDays(checkOutDate, overstayNightNumber - 1)
                        : new Date();
                      const dateFormatted = safeFormatDate(nightDate, 'MMM dd, yyyy', 'Date N/A');
                      renderedNights.push(
                        <div key={`unposted-live-overstay-${overstayNightNumber}-${idx}`} className="flex justify-between items-start gap-4 py-0.5 text-zinc-700">
                          <div className="flex-1 min-w-0">
                            <p className="text-sm font-bold flex items-center gap-1.5 flex-wrap">
                              Overstay - Night of {dateFormatted} (Room {reservation.roomNumber || 'N/A'})
                              <span className="px-1.5 py-0.5 bg-amber-100 text-[8px] text-amber-800 font-bold uppercase rounded leading-none">Unposted</span>
                            </p>
                            <p className="text-[10px] text-zinc-500">Live overstay charge • Rate: {formatCurrency(overstayNightlyRate, currency, exchangeRate)} / night</p>
                          </div>
                          <span className="font-bold text-sm text-right shrink-0 whitespace-nowrap">{formatCurrency(overstayNightlyRate, currency, exchangeRate)}</span>
                        </div>
                      );
                    }
                  }

                  // Only generate projected room lines when NO ledger entries exist yet (e.g. pre-check-in booking preview).
                  // Never derive or invent "UNPOSTED" extension/adjustment lines by subtracting totals.
                  if (reservation && !useLedgerAsSingleSource && postedRoomItems.length === 0) {
                    const resAccount = calculateReservationAccount(reservation, hotelWithCatalog, filteredEntries);
                    const totalNights = resAccount.totalNights;
                    const bookedNightsCount = resAccount.bookingNights || reservation.nights || 1;
                    const nightlyRate = reservation.originalNightlyRate || reservation.nightlyRate || (reservation.nights ? reservation.totalAmount / reservation.nights : 0);
                    const overstayRateForProjected = BillingEngine.getOverstayNightlyRate(reservation, hotelWithCatalog, filteredEntries);
                    
                    if (totalNights > 0 && (nightlyRate > 0 || reservation.rateSnapshot)) {
                      for (let i = 0; i < totalNights; i++) {
                        const nightIndex = i;
                        const checkInDate = parseTimestampToDate(reservation.checkIn);
                        const nightDate = (checkInDate && !isNaN(checkInDate.getTime()) && checkInDate.getTime() > 0)
                          ? addDays(checkInDate, nightIndex)
                          : new Date();
                        const isOverstay = nightIndex >= bookedNightsCount;
                        const dateFormatted = safeFormatDate(nightDate, 'MMM dd, yyyy', 'Date N/A');
                        
                        const nightSnapshot = !isOverstay
                          ? getNightlyRateForStayIndex(reservation, nightIndex + 1, hotelWithCatalog, filteredEntries)
                          : null;
                        const rateForThisNight = isOverstay ? (overstayRateForProjected || nightlyRate) : (nightSnapshot?.rate ?? nightlyRate);

                        const title = isOverstay 
                          ? `Overstay - Night of ${dateFormatted} (Room ${reservation.roomNumber || 'N/A'})`
                          : nightSnapshot?.segment === 'extension'
                            ? `Projected Room Charge [Extension] (Night of ${dateFormatted})`
                            : `Projected Room Charge (Night of ${dateFormatted})`;
                        
                        if (rateForThisNight <= 0.01 && totalNights > 1 && i === totalNights - 1) {
                          continue;
                        }

                        renderedNights.push(
                          <div key={`projected-room-${nightIndex}-${i}`} className="flex justify-between items-start gap-4 py-0.5 text-zinc-600">
                            <div className="flex-1 min-w-0">
                              <p className="text-sm font-bold flex items-center gap-1.5 flex-wrap">
                                {title}
                                <span className="px-1.5 py-0.5 bg-zinc-100 text-[8px] text-zinc-500 font-bold uppercase rounded leading-none">Unposted</span>
                              </p>
                              <p className="text-[10px] text-zinc-400">Night {nightIndex + 1} of stay • Rate: {formatCurrency(rateForThisNight, currency, exchangeRate)} / night</p>
                            </div>
                            <span className="font-bold text-sm text-right shrink-0 whitespace-nowrap">{formatCurrency(rateForThisNight, currency, exchangeRate)}</span>
                          </div>
                        );
                      }
                    }
                  } else if (type === 'corporate' && activeCorpReservations.length > 0) {
                    activeCorpReservations.forEach((corpRes) => {
                      const corpResEntries = filteredEntries.filter(e => e.reservationId === corpRes.id);
                      const breakdown = calculateCorporateUnpostedStayBreakdown(corpRes, hotelWithCatalog, corpResEntries);
                      if (breakdown.unpostedRoomBase <= 0.01) return;

                      const unpostedNights = Math.max(0, breakdown.totalNights - breakdown.postedNightsCount);
                      const fallbackRate = corpRes.originalNightlyRate || corpRes.nightlyRate || (corpRes.nights ? (corpRes.totalAmount || 0) / corpRes.nights : 0);
                      const corpOverstayRate = BillingEngine.getOverstayNightlyRate(corpRes, hotelWithCatalog, corpResEntries);

                      if (unpostedNights > 0) {
                        for (let i = 0; i < unpostedNights; i++) {
                          const nightIndex = breakdown.postedNightsCount + i;
                          const checkInDate = parseTimestampToDate(corpRes.checkIn);
                          const nightDate = (checkInDate && !isNaN(checkInDate.getTime()) && checkInDate.getTime() > 0)
                            ? addDays(checkInDate, nightIndex)
                            : new Date();
                          const isOverstay = nightIndex >= breakdown.bookedNights;
                          const dateFormatted = safeFormatDate(nightDate, 'MMM dd, yyyy', 'Date N/A');
                          const nightSnapshot = !isOverstay
                            ? getNightlyRateForStayIndex(corpRes, nightIndex + 1, hotelWithCatalog, corpResEntries)
                            : null;
                          const rateForThisNight = isOverstay ? (corpOverstayRate || fallbackRate) : (nightSnapshot?.rate ?? fallbackRate);
                          if (rateForThisNight <= 0.01) continue;

                          const title = isOverstay
                            ? `Projected Overstay Charge: ${corpRes.guestName} • Room ${corpRes.roomNumber} (Night of ${dateFormatted})`
                            : nightSnapshot?.segment === 'extension'
                              ? `Projected Room Charge [Extension]: ${corpRes.guestName} • Room ${corpRes.roomNumber} (Night of ${dateFormatted})`
                              : `Projected Room Charge: ${corpRes.guestName} • Room ${corpRes.roomNumber} (Night of ${dateFormatted})`;

                          renderedNights.push(
                            <div key={`corp-projected-room-${corpRes.id}-${nightIndex}-${i}`} className="flex justify-between items-start gap-4 py-0.5 text-zinc-600">
                              <div className="flex-1 min-w-0">
                                <p className="text-sm font-bold flex items-center gap-1.5 flex-wrap">
                                  {title}
                                  <span className="px-1.5 py-0.5 bg-zinc-100 text-[8px] text-zinc-500 font-bold uppercase rounded leading-none">Unposted</span>
                                </p>
                                <p className="text-[10px] text-zinc-400">Night {nightIndex + 1} of stay • Rate: {formatCurrency(rateForThisNight, currency, exchangeRate)} / night</p>
                              </div>
                              <span className="font-bold text-sm text-right shrink-0 whitespace-nowrap">{formatCurrency(rateForThisNight, currency, exchangeRate)}</span>
                            </div>
                          );
                        }
                      } else {
                        renderedNights.push(
                          <div key={`corp-projected-bal-${corpRes.id}`} className="flex justify-between items-start gap-4 py-0.5 text-zinc-600">
                            <div className="flex-1 min-w-0">
                              <p className="text-sm font-bold flex items-center gap-1.5 flex-wrap">
                                Projected Room Stay Charge: {corpRes.guestName} • Room {corpRes.roomNumber}
                                <span className="px-1.5 py-0.5 bg-zinc-100 text-[8px] text-zinc-500 font-bold uppercase rounded leading-none">Unposted</span>
                              </p>
                              <p className="text-[10px] text-zinc-400">Active stay balance</p>
                            </div>
                            <span className="font-bold text-sm text-right shrink-0 whitespace-nowrap">{formatCurrency(breakdown.unpostedRoomBase, currency, exchangeRate)}</span>
                          </div>
                        );
                      }
                    });
                  }

                  if (renderedNights.length === 0) {
                    return <p className="text-xs text-zinc-400 italic pl-1">No accommodation charges recorded for this period.</p>;
                  }

                  return <div className="divide-y divide-zinc-100/60">{renderedNights}</div>;
                })()}
              </div>
            </div>

            {/* ROOM TRANSFER DETAILS (Informational, For reference only — rendered ONLY when a valid room transfer exists) */}
            {roomTransfers.length > 0 && (
              <div className="mt-4 p-3.5 rounded-xl bg-zinc-50 border border-zinc-200 break-inside-avoid page-break-inside-avoid">
                <div className="flex items-center justify-between gap-2 pb-2 mb-2.5 border-b border-zinc-200">
                  <span className="text-[10px] uppercase font-black tracking-widest text-zinc-700">
                    ROOM TRANSFER DETAILS
                  </span>
                  <span className="px-2 py-0.5 rounded bg-white border border-zinc-200 text-[9px] font-bold uppercase tracking-wider text-zinc-500">
                    For reference only
                  </span>
                </div>

                <div className="space-y-3">
                  {roomTransfers.map((xfer, idx) => (
                    <div
                      key={`${xfer.id}-${idx}`}
                      className={cn(
                        "break-inside-avoid page-break-inside-avoid space-y-1.5 text-xs",
                        idx > 0 && "pt-2.5 border-t border-zinc-200/80"
                      )}
                    >
                      {roomTransfers.length > 1 && (
                        <p className="text-[10px] font-extrabold uppercase tracking-wider text-zinc-500 mb-1">
                          Transfer {idx + 1} of {roomTransfers.length}
                        </p>
                      )}

                      <div className="flex justify-between items-baseline gap-4">
                        <span className="text-zinc-500 font-medium shrink-0">Original Room:</span>
                        <span className="font-bold text-zinc-900 text-right">
                          Room {xfer.originalRoomNumber}
                          {xfer.originalRoomName ? ` (${xfer.originalRoomName})` : ''}
                        </span>
                      </div>

                      {xfer.formerRoomRate !== undefined && (
                        <div className="flex justify-between items-baseline gap-4">
                          <span className="text-zinc-500 font-medium shrink-0">Former Room Rate:</span>
                          <span className="font-bold text-zinc-900 text-right whitespace-nowrap">
                            {formatCurrency(xfer.formerRoomRate, currency, exchangeRate)}
                          </span>
                        </div>
                      )}

                      <div className="flex justify-between items-baseline gap-4">
                        <span className="text-zinc-500 font-medium shrink-0">Transferred Room:</span>
                        <span className="font-bold text-zinc-900 text-right">
                          Room {xfer.transferredRoomNumber}
                          {xfer.transferredRoomName ? ` (${xfer.transferredRoomName})` : ''}
                        </span>
                      </div>

                      {xfer.newRoomRate !== undefined && (
                        <div className="flex justify-between items-baseline gap-4">
                          <span className="text-zinc-500 font-medium shrink-0">New Room Rate:</span>
                          <span className="font-bold text-zinc-900 text-right whitespace-nowrap">
                            {formatCurrency(xfer.newRoomRate, currency, exchangeRate)}
                          </span>
                        </div>
                      )}

                      {xfer.showAdjustmentLine && (
                        <div className="flex justify-between items-baseline gap-4 pt-1 border-t border-zinc-200/60">
                          <span className="text-zinc-600 font-semibold shrink-0">{xfer.adjustmentLabel}:</span>
                          <span className={cn(
                            "font-bold text-right whitespace-nowrap",
                            xfer.signedAdjustment < 0 ? "text-sky-700" : "text-amber-700"
                          )}>
                            {xfer.signedAdjustment > 0 ? '+' : ''}
                            {formatCurrency(xfer.signedAdjustment, currency, exchangeRate)}
                          </span>
                        </div>
                      )}

                      {xfer.timestamp && safeFormatDate(xfer.timestamp, 'MMM dd, yyyy, HH:mm', '') && (
                        <div className="flex justify-between items-baseline gap-4">
                          <span className="text-zinc-500 font-medium shrink-0">Transfer Date &amp; Time:</span>
                          <span className="font-medium text-zinc-700 text-right whitespace-nowrap">
                            {safeFormatDate(xfer.timestamp, 'MMM dd, yyyy, HH:mm', '')}
                          </span>
                        </div>
                      )}

                      {xfer.rateMismatchNote && (
                        <p className="text-[9px] text-amber-700 italic pt-0.5">
                          Note: {xfer.rateMismatchNote}
                        </p>
                      )}
                    </div>
                  ))}
                </div>
              </div>
            )}

            {/* 2. ADDITIONAL CHARGES & SERVICES BREAKDOWN */}
            <div className="space-y-3 mt-4">
              <div className="border-l-2 border-zinc-900 pl-2.5">
                <span className="text-[10px] uppercase font-black tracking-widest text-zinc-400">2. Additional Services & Incidentals</span>
              </div>
              <div className="pl-3 space-y-3">
                {(() => {
                  const incidentalDebits = debits.filter(e => {
                    if (isNoShowOrCancelledRes) {
                      return isPostedPenaltyLedgerEntry(e, reservation?.status);
                    }
                    const cat = getSafeStr(e.category).toLowerCase();
                    const desc = getSafeStr(e.description).toLowerCase();
                    return cat !== 'room' && cat !== 'tax' && cat !== 'refund' && e.chargeType !== 'room_rate' && e.chargeType !== 'overstay' && !desc.startsWith('reversal');
                  });
                  
                  if (incidentalDebits.length === 0) {
                    return (
                      <p className="text-xs text-zinc-400 italic pl-1">
                        {isNoShowOrCancelledRes
                          ? 'No policy penalty or fee posted for this reservation.'
                          : 'No additional services or incidental charges recorded.'}
                      </p>
                    );
                  }

                  return (
                    <div className="divide-y divide-zinc-100/60">
                      {incidentalDebits.map((e, index) => {
                        const cat = getSafeStr(e.category, 'OTHER').toUpperCase();
                        let deptBadge = cat;
                        if (cat === 'F & B' || cat === 'RESTAURANT' || cat === 'FOOD' || cat === 'DRINK') {
                          deptBadge = e.outletName || 'F&B';
                        } else if (cat === 'SERVICE') {
                          deptBadge = 'ROOM SERVICE';
                        } else if (cat === 'LAUNDRY') {
                          deptBadge = 'LAUNDRY';
                        }

                        return (
                          <div key={`${e.id || 'incidental'}-${index}`} className="flex justify-between items-start gap-4 py-1">
                            <div className="flex-1 min-w-0">
                              <p className="text-sm font-bold flex items-center gap-2 flex-wrap">
                                {formatReceiptDescription(e.description)}
                                {e.billNumber && (
                                  <span className="text-[9px] font-mono px-1.5 py-0.2 rounded bg-zinc-100 text-zinc-700 border border-zinc-200">
                                    Bill #{e.billNumber}
                                  </span>
                                )}
                              </p>
                              <p className="text-[10px] text-zinc-500 font-medium">
                                <span className="font-semibold text-zinc-700">{deptBadge}</span> • Posted {safeFormatDate(e.timestamp, 'MMM dd, HH:mm')}
                                {e.directPaidAmount && e.directPaidAmount > 0 ? ` • Outlet Paid: ${formatCurrency(e.directPaidAmount, currency, exchangeRate)}` : ''}
                              </p>
                            </div>
                            <span className="font-bold text-sm text-right shrink-0 whitespace-nowrap">{formatCurrency(e.amount, currency, exchangeRate)}</span>
                          </div>
                        );
                      })}
                    </div>
                  );
                })()}
              </div>
            </div>

            {/* 3. TAXES & LEVIES BREAKDOWN */}
            <div className="space-y-2.5 mt-4">
              <div className="border-l-2 border-zinc-900 pl-2.5">
                <span className="text-[10px] uppercase font-black tracking-widest text-zinc-400">3. Taxes & Hotel Levies</span>
              </div>
              <div className="pl-3 space-y-2.5">
                {(() => {
                  const items: React.ReactNode[] = [];
                  
                  taxBreakdown.filter(t => t.showOnReceipt).forEach((tax, index) => {
                    items.push(
                      <div key={`${tax.id || tax.name || 'tax'}-${index}`} className="flex justify-between items-start gap-4 py-1">
                        <div className="flex-1 min-w-0">
                          <p className="text-sm font-bold flex items-center gap-1.5 flex-wrap">
                            {tax.name} ({tax.percentage}%)
                          </p>
                        </div>
                        <span className="font-bold text-sm text-right shrink-0 whitespace-nowrap">{formatCurrency(tax.amount, currency, exchangeRate)}</span>
                      </div>
                    );
                  });

                  if (otherTaxAmount > 0.01) {
                    items.push(
                      <div key="other-tax" className="flex justify-between items-start gap-4 py-0.5">
                        <div className="flex-1 min-w-0">
                          <p className="text-sm font-bold">Other Posted / Transferred Taxes</p>
                          <p className="text-[10px] text-zinc-500">Additional taxes posted directly through guest folio</p>
                        </div>
                        <span className="font-bold text-sm text-right shrink-0 whitespace-nowrap">{formatCurrency(otherTaxAmount, currency, exchangeRate)}</span>
                      </div>
                    );
                  }

                  if (items.length === 0) {
                    return <p className="text-xs text-zinc-400 italic pl-1">No applicable taxes or service levies on this statement.</p>;
                  }

                  return <div className="divide-y divide-zinc-100/60">{items}</div>;
                })()}
              </div>
            </div>
            {/* 4. RATE ADJUSTMENTS (Non-room-transfer adjustments only; room transfers appear in ROOM TRANSFER DETAILS above) */}
            {nonTransferRateAdjustmentItems.length > 0 && (
              <div className="space-y-2.5 mt-4">
                <div className="border-l-2 border-sky-600 pl-2.5">
                  <span className="text-[10px] uppercase font-black tracking-widest text-sky-600">4. Adjustments</span>
                </div>
                <div className="pl-3 divide-y divide-zinc-100/60">
                  {nonTransferRateAdjustmentItems.map((item, index) => (
                    <div key={`${item.id || 'rate-adj'}-${index}`} className="flex justify-between items-start gap-4 py-1">
                      <div className="flex-1 min-w-0">
                        <p className="text-sm font-bold text-zinc-900">{item.displayDescription}</p>
                        <p className="text-[10px] text-zinc-500 font-medium">
                          <span className="font-semibold text-sky-700">
                            {item.isUpgradeAdjustment ? 'Room Upgrade Rate Adjustment' : 'Accommodation Rate Adjustment'}
                          </span>
                          {' • '}{safeFormatDate(item.timestamp, 'MMM dd, yyyy HH:mm')}
                          {item.referenceCode ? ` • Ref: ${item.referenceCode}` : ''}
                        </p>
                      </div>
                      <span className={cn(
                        "font-bold text-sm text-right shrink-0 whitespace-nowrap",
                        item.signedAmount < 0 ? "text-sky-700" : "text-amber-700"
                      )}>
                        {item.signedAmount > 0 ? '+' : ''}
                        {formatCurrency(item.signedAmount, currency, exchangeRate)}
                      </span>
                    </div>
                  ))}
                </div>
              </div>
            )}
          </div>
        )}
      </div>

      {/* Payments Section (Real Payments, Discounts & City Ledger Transfers ONLY — never room-transfer rate adjustments) */}
      {(type === 'comprehensive' || type === 'corporate') && (nonAdjustmentCredits.length > 0 || (type !== 'corporate' && reservation && !hasPaymentInLedger && !useLedgerAsSingleSource && reservation.paidAmount > 0)) && (
        <div className="space-y-3 mt-5 mb-6 print:mt-4 print:mb-4">
          <div className="flex justify-between gap-4 text-[10px] font-bold text-emerald-600 uppercase tracking-widest border-b border-emerald-100 pb-2">
            <span>Payments / Credits</span>
            <span className="text-right shrink-0">Amount</span>
          </div>
          
          <div className="space-y-2.5">
            {type !== 'corporate' && reservation && !hasPaymentInLedger && !useLedgerAsSingleSource && reservation.paidAmount > 0 && (
              <div className="flex justify-between items-start gap-4">
                <div className="flex-1 min-w-0">
                  <p className="text-sm font-bold text-emerald-600">Initial Payment</p>
                  <p className="text-[10px] text-zinc-400">Recorded at booking</p>
                </div>
                <span className="font-bold text-sm text-right text-emerald-600 shrink-0 whitespace-nowrap">-{formatCurrency(reservation.paidAmount, currency, exchangeRate)}</span>
              </div>
            )}
            {nonAdjustmentCredits.map((e, index) => {
              const cat = getSafeStr(e.category).toLowerCase();
              const desc = getSafeStr(e.description).toLowerCase();
              const isReversal = cat === 'reversal' || desc.startsWith('reversal') || desc.includes('reversal:');
              const isDiscount = cat === 'discount' || desc.includes('discount') || desc.includes('promo') || desc.includes('concession');
              const isTransfer = !isDiscount && !isReversal && (cat === 'transfer' || cat === 'city_ledger' || desc.includes('city ledger'));
              
              let typeLabel = "Payment Received";
              let textCol = "text-emerald-600";
              if (isReversal) {
                typeLabel = "Reversal";
                textCol = "text-amber-600";
              } else if (isDiscount) {
                typeLabel = "Discount";
                textCol = "text-emerald-600";
              } else if (isTransfer) {
                typeLabel = "City Ledger Transfer";
                textCol = "text-indigo-600";
              }

              return (
                <div key={`${e.id || 'credit'}-${index}`} className="flex justify-between items-start gap-4">
                  <div className="flex-1 min-w-0">
                    <p className={cn("text-sm font-bold", textCol)}>{cleanLedgerDescription(getSafeStr(e.description))}</p>
                    <p className="text-[10px] text-zinc-400">
                      <span className="font-medium text-zinc-600">{typeLabel}</span> • {safeFormatDate(e.timestamp, 'MMM dd, yyyy HH:mm')}
                      {(e as any).referenceCode ? ` • Ref: ${(e as any).referenceCode}` : ''}
                    </p>
                  </div>
                  <span className={cn("font-bold text-sm text-right shrink-0 whitespace-nowrap", textCol)}>
                    -{formatCurrency(e.amount, currency, exchangeRate)}
                  </span>
                </div>
              );
            })}
          </div>
        </div>
      )}

      {/* Linked-Room Credit Allocations Section (Internal Group Transfers, Distinct from Guest Refunds) */}
      {(type === 'comprehensive' || type === 'corporate') && linkedRoomAllocations.length > 0 && (
        <div className="space-y-4 mb-8">
          <div className="flex justify-between text-[10px] font-bold text-indigo-600 uppercase tracking-widest border-b border-indigo-100 pb-2">
            <span>Linked-Room Credit Allocations</span>
            <span className="text-right">Amount Applied</span>
          </div>

          <div className="space-y-3">
            {linkedRoomAllocations.map((e, index) => (
              <div key={`${e.id || 'linked-alloc'}-${index}`} className="flex justify-between items-start py-1 px-2.5 rounded-lg bg-indigo-50/70 border border-indigo-100">
                <div className="flex-1 pr-3">
                  <p className="text-sm font-bold text-indigo-800 flex items-center gap-2 flex-wrap">
                    <span>{cleanLedgerDescription(getSafeStr(e.description))}</span>
                    <span className="px-1.5 py-0.5 rounded bg-indigo-600 text-white text-[9px] font-black uppercase tracking-wider leading-none">
                      Room Transfer
                    </span>
                  </p>
                  <p className="text-[10px] text-zinc-600 mt-0.5">
                    <span className="font-semibold text-indigo-700">Internal Group Credit Allocation</span> • {safeFormatDate(e.timestamp, 'MMM dd, yyyy HH:mm')}
                  </p>
                </div>
                <span className="font-bold text-sm text-right text-indigo-700 whitespace-nowrap">
                  -{formatCurrency(e.amount, currency, exchangeRate)}
                </span>
              </div>
            ))}
          </div>
        </div>
      )}

      {/* Refunds Issued Section (Separate from Original Payments, Charges & Internal Room Transfers) */}
      {(type === 'comprehensive' || type === 'corporate') && refundDebits.length > 0 && (
        <div className="space-y-4 mb-8">
          <div className="flex justify-between text-[10px] font-bold text-rose-600 uppercase tracking-widest border-b border-rose-100 pb-2">
            <span>Refunds Issued</span>
            <span className="text-right">Amount Refunded</span>
          </div>

          <div className="space-y-3">
            {refundDebits.map((e, index) => {
              const rawMethod = e.paymentMethod || getSafeStr(e.description).match(/Refund\s*\(([^)]+)\)/i)?.[1] || 'cash';
              const refundMethodLabel = String(rawMethod).toUpperCase();
              const refundTimestamp = (e as any).refundDateTime || e.timestamp;
              const refundReason = (e as any).refundReason || cleanLedgerDescription(getSafeStr(e.description));
              const refCode = (e as any).referenceCode;

              return (
                <div key={`${e.id || 'refund'}-${index}`} className="flex justify-between items-start py-1 px-2.5 rounded-lg bg-rose-50/70 border border-rose-100">
                  <div className="flex-1 pr-3">
                    <p className="text-sm font-bold text-rose-700 flex items-center gap-2 flex-wrap">
                      <span>{refundReason}</span>
                      <span className="px-1.5 py-0.5 rounded bg-rose-600 text-white text-[9px] font-black uppercase tracking-wider leading-none">
                        {(e as any).refundStatus || 'Refunded'}
                      </span>
                    </p>
                    <p className="text-[10px] text-zinc-600 mt-0.5">
                      <span className="font-semibold text-rose-700">Refund via {refundMethodLabel}</span> • {safeFormatDate(refundTimestamp, 'MMM dd, yyyy HH:mm')}
                      {refCode ? ` • Ref: ${refCode}` : ''}
                    </p>
                  </div>
                  <span className="font-bold text-sm text-right text-rose-700 whitespace-nowrap">
                    -{formatCurrency(e.amount, currency, exchangeRate)}
                  </span>
                </div>
              );
            })}
          </div>
        </div>
      )}

      {/* Totals Section */}
      <div className="bg-zinc-50 p-4 rounded-xl space-y-2">
        <div className="flex justify-between items-center">
          <span className="text-[10px] font-bold text-zinc-500 uppercase tracking-widest">Subtotal</span>
          <span className="font-bold text-sm">{formatCurrency(subtotal, currency, exchangeRate)}</span>
        </div>

        {taxBreakdown.filter(t => t.showOnReceipt).map((tax, index) => (
          <div key={`${tax.id || tax.name || 'tax-summary'}-${index}`} className="flex justify-between items-center text-[10px]">
            <span className="text-zinc-500 uppercase tracking-widest font-bold">
              {tax.name} ({tax.percentage}%)
            </span>
            <span className="font-bold">{formatCurrency(tax.amount, currency, exchangeRate)}</span>
          </div>
        ))}

        {otherTaxAmount > 0.01 && (
          <div className="flex justify-between items-center text-[10px]">
            <span className="text-zinc-500 uppercase tracking-widest font-bold">
              Other Posted Taxes
            </span>
            <span className="font-bold">{formatCurrency(otherTaxAmount, currency, exchangeRate)}</span>
          </div>
        )}
        {totalRateAdjustments !== 0 && (
          <div className={cn(
            "flex justify-between items-center text-[10px]",
            totalRateAdjustments < 0 ? "text-sky-700" : "text-amber-700"
          )}>
            <span className="uppercase tracking-widest font-bold">
              {roomTransfers.length === 1 && roomTransfers[0].isMultiNight
                ? roomTransfers[0].adjustmentLabel
                : 'Room Rate Adjustment'}
            </span>
            <span className="font-bold">
              {totalRateAdjustments > 0 ? '+' : ''}
              {formatCurrency(totalRateAdjustments, currency, exchangeRate)}
            </span>
          </div>
        )}
        
        <div className="border-t border-zinc-200 pt-2 flex justify-between items-center">
          <span className="text-xs font-black uppercase tracking-tighter">
            {totalRateAdjustments !== 0 ? 'Net Total' : 'Grand Total'}
          </span>
          <span className="text-lg font-black">{formatCurrency(grandTotal, currency, exchangeRate)}</span>
        </div>
        
        {type !== 'restaurant' && (
          <>
            <div className="flex justify-between items-center text-emerald-600 text-[10px]">
              <span className="font-bold uppercase tracking-widest">Payments Received</span>
              <span className="font-bold">{formatCurrency(totalPayments, currency, exchangeRate)}</span>
            </div>
            {totalDiscounts > 0 && (
              <div className="flex justify-between items-center text-emerald-600 text-[10px]">
                <span className="font-bold uppercase tracking-widest">Discounts</span>
                <span className="font-bold">{formatCurrency(totalDiscounts, currency, exchangeRate)}</span>
              </div>
            )}
            {totalTransfers > 0 && (
              <div className="flex justify-between items-center text-indigo-600 text-[10px]">
                <span className="font-bold uppercase tracking-widest">City Ledger Transfers</span>
                <span className="font-bold">{formatCurrency(totalTransfers, currency, exchangeRate)}</span>
              </div>
            )}
            {totalReversals > 0 && (
              <div className="flex justify-between items-center text-amber-600 text-[10px]">
                <span className="font-bold uppercase tracking-widest">Reversals</span>
                <span className="font-bold">-{formatCurrency(totalReversals, currency, exchangeRate)}</span>
              </div>
            )}
            {totalLinkedRoomAllocations > 0 && (
              <div className="flex justify-between items-center text-indigo-600 text-[10px]">
                <span className="font-bold uppercase tracking-widest">Linked-Room Credit Applied</span>
                <span className="font-bold">-{formatCurrency(totalLinkedRoomAllocations, currency, exchangeRate)}</span>
              </div>
            )}
            {totalRefunds > 0 && (
              <>
                <div className="flex justify-between items-center text-rose-600 text-[10px]">
                  <span className="font-bold uppercase tracking-widest">Refunds Issued (Refunded)</span>
                  <span className="font-bold">-{formatCurrency(totalRefunds, currency, exchangeRate)}</span>
                </div>
                <div className="flex justify-between items-center text-zinc-800 text-[11px] pt-1 border-t border-zinc-200/70">
                  <span className="font-extrabold uppercase tracking-wider">Remaining Net Amount Paid</span>
                  <span className="font-black">{formatCurrency(Math.max(0, totalPayments - totalRefunds), currency, exchangeRate)}</span>
                </div>
              </>
            )}
            <div className="border-t border-zinc-200 pt-2 flex justify-between items-center">
              <span 
                className={cn(
                  "text-xs font-black uppercase tracking-tighter",
                  balance <= 0.005 ? "text-emerald-600" : "text-red-600 font-black"
                )}
                style={{ color: balance <= 0.005 ? '#059669' : '#dc2626' }}
              >
                {balance < -0.005
                  ? 'Credit Balance'
                  : balance <= 0.005
                    ? (isNoShowOrCancelledRes && grandTotal <= 0.005 ? 'No Penalty Applied (Settled)' : 'Settled / Balance Due')
                    : 'Balance Due'}
              </span>
              <span 
                className={cn(
                  "text-lg font-black",
                  balance <= 0.005 ? "text-emerald-600" : "text-red-600 font-black"
                )}
                style={{ color: balance <= 0.005 ? '#059669' : '#dc2626' }}
              >
                {formatCurrency(Math.abs(balance <= 0.005 && balance >= -0.005 ? 0 : balance), currency, exchangeRate)}
              </span>
            </div>
          </>
        )}
      </div>

      {/* Bank Details Section */}
      {(branding.showBankDetailsOnReceipt ?? true) && (() => {
        const activeBanks = (branding.bankAccounts && branding.bankAccounts.length > 0)
          ? branding.bankAccounts.filter(b => b.isEnabled && (b.bankName || b.accountNumber))
          : (branding.bankName || branding.accountNumber)
            ? [{ 
                id: 'default', 
                bankName: branding.bankName || '', 
                accountNumber: branding.accountNumber || '', 
                accountName: branding.organizationName || hotel.name || '', 
                isEnabled: true 
              }]
            : [];

        if (activeBanks.length === 0) return null;

        return (
          <div className="mt-5 p-3.5 border border-zinc-200 rounded-xl text-[9px] bg-zinc-50/70">
            <div className="flex justify-between items-center mb-2 pb-1.5 border-b border-zinc-200/60">
              <span className="text-zinc-600 font-bold uppercase tracking-widest text-[9px]">Official Bank Payment Accounts</span>
              <span className="text-[8px] font-semibold text-zinc-400">
                {activeBanks.length} account{activeBanks.length > 1 ? 's' : ''} on record
              </span>
            </div>
            
            <div className={cn(
              "grid gap-2.5",
              activeBanks.length > 1 ? "grid-cols-1 sm:grid-cols-2" : "grid-cols-1"
            )}>
              {activeBanks.map((bank, index) => (
                <div key={`${bank.id || 'bank'}-${index}`} className="p-2.5 rounded-lg bg-white border border-zinc-200/80 shadow-xs space-y-1">
                  <div className="flex justify-between items-center text-[10px]">
                    <span className="text-zinc-500 font-medium">Bank:</span>
                    <span className="font-bold text-zinc-900">{bank.bankName || 'N/A'}</span>
                  </div>
                  <div className="flex justify-between items-center text-[11px]">
                    <span className="text-zinc-500 font-medium">Account No:</span>
                    <span className="font-mono font-black text-emerald-850 tracking-wider">{bank.accountNumber || 'N/A'}</span>
                  </div>
                  {bank.accountName && (
                    <div className="flex justify-between items-center text-[8px] pt-0.5 border-t border-zinc-100">
                      <span className="text-zinc-400">Account Name:</span>
                      <span className="font-semibold text-zinc-700 truncate max-w-[150px]">{bank.accountName}</span>
                    </div>
                  )}
                  {bank.sortCode && (
                    <div className="flex justify-between items-center text-[8px]">
                      <span className="text-zinc-400">Sort Code:</span>
                      <span className="font-mono text-zinc-600">{bank.sortCode}</span>
                    </div>
                  )}
                </div>
              ))}
            </div>
          </div>
        );
      })()}

      {/* Footer */}
      <div className="mt-6 text-center">
        {(branding.showGreetingOnReceipt ?? true) && (
          <p className="text-xs font-bold mb-1 italic text-zinc-800">{branding.greeting || `Thank you for choosing ${hotel.name}!`}</p>
        )}
        {(branding.showFooterNotesOnReceipt ?? true) && (
          <p className="text-[9px] text-zinc-500 max-w-[340px] mx-auto leading-relaxed">
            {branding.footerNotes || 'We hope you enjoyed your stay. Please keep this receipt for your records.'}
          </p>
        )}
        <div className="mt-4 pt-4 border-t border-zinc-100 flex items-center justify-center gap-2 opacity-30 grayscale">
          <div className="w-3 h-3 bg-zinc-900 rounded-sm" />
          <span className="text-[7px] font-black uppercase tracking-widest">PMS Enterprise Certified</span>
        </div>
      </div>

      {/* Print Button (Hidden during print) */}
      <div className="mt-8 flex justify-center print:hidden">
        <button 
          onClick={handlePrint}
          className="bg-zinc-900 text-white px-8 py-3 rounded-xl text-sm font-bold hover:bg-zinc-800 transition-all active:scale-95 shadow-lg shadow-zinc-200 flex items-center gap-2"
        >
          <Printer size={18} />
          Print {type === 'restaurant' ? 'Docket' : 'Official Receipt'}
        </button>
      </div>
    </div>
  );
}
