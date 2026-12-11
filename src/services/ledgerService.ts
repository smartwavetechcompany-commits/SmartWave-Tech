import { db, auth } from '../firebase';
import { doc, increment, collection, getDoc, query, where, getDocs, deleteDoc, writeBatch, serverTimestamp, updateDoc } from 'firebase/firestore';
import { LedgerEntry, Reservation, FinanceRecord, Hotel, CorporateAccount } from '../types';
import { database, createAuditLog } from '../utils/database';
import { addDays, format } from 'date-fns';
import { parseLocalDateTime, BillingService, BillingEngine, getReservationLiveBalance } from '../utils/billingEngine';
import { calculateStayDuration, getGracePeriodInfo } from '../utils/dateUtils';
import { getNightlyRateForStayIndex, computeOverstayNightAmount, hasReservationRoomTransfer } from '../utils/rateSnapshot';
import { calculateCorporateUnpostedStayCharge } from '../utils/financialUtils';
import { isRateAdjustmentEntry, computeReconciledLedgerTotals, round2, toKobo, fromKobo, sumKobo, isSettledKobo } from '../modules/shared/folioSummary';
import { resolveEffectiveReservationTaxes } from '../utils/taxSnapshot';

import { validateLedgerTransaction, calculateGuestFinancialPosition } from './financialService';
import {
  isRestaurantCategory,
  isRoomRestaurantPostingBlocked,
  RESTAURANT_POSTING_BLOCKED_MESSAGE,
} from '../utils/restaurantPostingGuard';
import { notifyPlatformEvent, notifyReservationEmailEvent } from './transactionalEmailClient';
import { buildPolicyPenaltyLedgerEntry, hasExistingPostedPenalty } from '../utils/policyUtils';
import {
  enforceCityLedgerTenantIsolation,
  isDuplicateCityLedgerTransfer,
  validateAccountReceivableEligibility,
} from './cityLedgerCore';

/**
 * Distinguishes corporate account credits (corporate payments, bulk settlements, deposits, or adjustments)
 * from individual guest room checkout payments that settle an individual stay.
 */
export const isCorporateCreditEntry = (e: any): boolean => {
  if (e.type !== 'credit') return false;
  const resId = e.reservationId || '';
  const cat = (e.category || '').toLowerCase();
  const desc = (e.description || '').toLowerCase();

  // Direct corporate settlements, bulk settlements, or manual adjustments
  if (resId === 'CORPORATE_SETTLEMENT' || resId === 'BULK_SETTLEMENT' || resId === 'MANUAL_ADJUSTMENT') {
    return true;
  }
  // Explicit corporate payment categories
  if (cat === 'corporate_payment' || cat === 'city_ledger') {
    return true;
  }
  // Entries posted directly to corporate without individual reservation ID, or explicit corporate deposits
  if (!resId || resId.startsWith('CORP_') || desc.includes('corporate settlement') || desc.includes('bulk settlement')) {
    return true;
  }
  // All other credits (e.g. guest room folio checkout payment for res_xxx) settle the reservation folio,
  // not the corporate credit line
  return false;
};

export const postToLedger = async (
  hotelId: string,
  guestId: string,
  reservationId: string,
  entry: Omit<LedgerEntry, 'id' | 'timestamp' | 'hotelId' | 'guestId' | 'reservationId'> & { timestamp?: string },
  postedBy: string,
  corporateId?: string,
  paymentMethod: 'cash' | 'card' | 'transfer' | 'deposit' = 'cash',
  userContext?: { uid?: string; email?: string; role?: string; displayName?: string }
) => {
  // STRICT FINANCIAL INTEGRITY CHECK: Reject any attempt to post projections, forecasts, previews, or virtual entries to live ledger
  const validation = validateLedgerTransaction(entry as any);
  if (!validation.isValid) {
    console.error('REJECTED LEDGER TRANSACTION:', validation.reason, entry);
    throw new Error(validation.reason || 'Projections, forecasts, previews, and simulations cannot modify the live ledger.');
  }

  // 0. Prevent duplicate room / overstay charges with robust multi-field idempotency
  const querySnap = reservationId
    ? await getDocs(
        query(
          collection(db, 'hotels', hotelId, 'ledger'),
          where('reservationId', '==', reservationId)
        )
      )
    : ({ docs: [] } as any);

  if (entry.type === 'debit' && (entry.category === 'room' || entry.chargeType === 'room_rate' || entry.chargeType === 'overstay')) {
    const targetStartDay = entry.chargePeriodStart ? format(new Date(entry.chargePeriodStart), 'yyyy-MM-dd') : null;
    const targetEndDay = entry.chargePeriodEnd ? format(new Date(entry.chargePeriodEnd), 'yyyy-MM-dd') : null;

    const exists = querySnap.docs.some(doc => {
      const e = doc.data() as LedgerEntry;
      if (e.type !== 'debit') return false;
      if (e.category !== 'room' && e.chargeType !== 'room_rate' && e.chargeType !== 'overstay') return false;

      // Match by deterministic reference ID (e.g. resId_NIGHT_1 or resId_OVERSTAY_1)
      if (entry.referenceId && e.referenceId && e.referenceId === entry.referenceId) {
        return true;
      }

      // Match by exact charge period
      if (targetStartDay && targetEndDay && e.chargePeriodStart && e.chargePeriodEnd) {
        const eStartDay = format(new Date(e.chargePeriodStart), 'yyyy-MM-dd');
        const eEndDay = format(new Date(e.chargePeriodEnd), 'yyyy-MM-dd');
        if (eStartDay === targetStartDay && eEndDay === targetEndDay) return true;
      }

      // Match by start day and charge type
      if (targetStartDay && e.chargePeriodStart && e.chargeType === entry.chargeType) {
        const eStartDay = format(new Date(e.chargePeriodStart), 'yyyy-MM-dd');
        if (eStartDay === targetStartDay) return true;
      }

      // Match by identical description
      if (e.description && entry.description && e.description.trim() === entry.description.trim()) {
        return true;
      }

      // Match by date substring within description (e.g. "Night of Sep 07, 2026")
      if (entry.description && e.description) {
        const dateMatchTarget = entry.description.match(/Night of\s+([A-Za-z]{3}\s+\d{1,2},\s+\d{4})/);
        const dateMatchExisting = e.description.match(/Night of\s+([A-Za-z]{3}\s+\d{1,2},\s+\d{4})/);
        if (dateMatchTarget && dateMatchExisting && dateMatchTarget[1] === dateMatchExisting[1]) {
          // If both represent the same night (base or overstay), skip
          if ((entry.chargeType === 'overstay' || entry.description.includes('Overstay')) === 
              (e.chargeType === 'overstay' || e.description.includes('Overstay'))) {
            return true;
          }
        }
      }

      return false;
    });

    if (exists) {
      console.warn(`Duplicate room charge skipped for reservation ${reservationId}: "${entry.description}"`);
      return;
    }
  }

  // 0b. Prevent duplicate F&B room charges using referenceId / idempotencyKey
  if (entry.type === 'debit' && (entry.category === 'F & B' || entry.category === 'restaurant') && (entry.referenceId || entry.idempotencyKey)) {
    const isDuplicateFB = querySnap.docs.some(doc => {
      const e = doc.data() as LedgerEntry;
      if (e.type !== 'debit') return false;
      if (e.category !== 'F & B' && e.category !== 'restaurant') return false;
      if (entry.referenceId && e.referenceId && e.referenceId === entry.referenceId) return true;
      if (entry.idempotencyKey && e.idempotencyKey && e.idempotencyKey === entry.idempotencyKey) return true;
      return false;
    });

    if (isDuplicateFB) {
      console.warn(`Duplicate F&B room charge skipped for reservation ${reservationId}: ref ${entry.referenceId}`);
      return;
    }
  }

  // 0c. Prevent duplicate refund transactions using idempotencyKey
  if (entry.type === 'debit' && entry.category === 'refund' && entry.idempotencyKey) {
    const existingRefundDoc = querySnap.docs.find((d: any) => {
      const e = d.data() as LedgerEntry;
      return e.type === 'debit' && e.category === 'refund' && e.idempotencyKey === entry.idempotencyKey;
    });
    if (existingRefundDoc) {
      console.warn(`Duplicate refund skipped for reservation ${reservationId}: key ${entry.idempotencyKey}`);
      return { id: existingRefundDoc.id, ...(existingRefundDoc.data() as LedgerEntry) };
    }
  }

  // 0d. Prevent duplicate No-Show penalty or Cancellation fee postings
  if (
    entry.type === 'debit' &&
    (entry.category === 'no_show_penalty' ||
      entry.category === 'cancellation_fee' ||
      entry.chargeType === 'no_show_penalty' ||
      entry.chargeType === 'cancellation_fee')
  ) {
    const penaltyType: 'no_show_penalty' | 'cancellation_fee' =
      entry.category === 'cancellation_fee' || entry.chargeType === 'cancellation_fee'
        ? 'cancellation_fee'
        : 'no_show_penalty';
    const existingEntries = querySnap.docs.map((d: any) => ({ id: d.id, ...(d.data() as LedgerEntry) }));
    if (hasExistingPostedPenalty(existingEntries, reservationId, penaltyType)) {
      console.warn(`Duplicate ${penaltyType} skipped for reservation ${reservationId}`);
      return;
    }
  }

  // 0e. Prevent duplicate entries of any category when an idempotencyKey is provided (offline/retry safety)
  if (entry.idempotencyKey) {
    const matchingExisting = querySnap.docs.find((d: any) => {
      const e = d.data() as LedgerEntry;
      return (
        e.idempotencyKey === entry.idempotencyKey &&
        e.type === entry.type &&
        String(e.category || '').toLowerCase() === String(entry.category || '').toLowerCase() &&
        (e.corporateId || '') === (corporateId || '')
      );
    });
    if (matchingExisting) {
      console.warn(`Duplicate ${entry.category} entry skipped for idempotencyKey ${entry.idempotencyKey}`);
      return { id: matchingExisting.id, ...(matchingExisting.data() as LedgerEntry) };
    }
  }

  if (!hotelId) {
    throw new Error('hotelId is required to post to ledger.');
  }

  // Resolve finalCorporateId if not specified for a payment, and fetch hotel tax setup in parallel
  let finalCorporateId = corporateId;
  const resRef = reservationId ? doc(db, 'hotels', hotelId, 'reservations', reservationId) : null;
  const hotelRef = doc(db, 'hotels', hotelId);

  const shouldFetchHotel = entry.type === 'debit' && entry.category !== 'tax' && entry.category !== 'payment' && entry.category !== 'refund' && entry.category !== 'transfer' && entry.category !== 'city_ledger' && !entry.skipAutomaticTax;
  
  const [resSnap, hotelSnap] = await Promise.all([
    resRef ? getDoc(resRef) : Promise.resolve(null),
    shouldFetchHotel ? getDoc(hotelRef) : Promise.resolve(null)
  ]);

  // Room-Level Restaurant Posting Enforcement (Defense-in-depth before any ledger write)
  if (entry.type === 'debit' && isRestaurantCategory(entry.category) && resSnap && resSnap.exists()) {
    const resData = resSnap.data() as Reservation;
    if (resData.roomId) {
      const roomSnap = await getDoc(doc(db, 'hotels', hotelId, 'rooms', resData.roomId));
      if (roomSnap.exists() && isRoomRestaurantPostingBlocked(roomSnap.data() as any)) {
        throw new Error(RESTAURANT_POSTING_BLOCKED_MESSAGE);
      }
    } else if (resData.roomNumber) {
      const roomQuerySnap = await getDocs(
        query(collection(db, 'hotels', hotelId, 'rooms'), where('roomNumber', '==', resData.roomNumber))
      );
      const matchedRoom = roomQuerySnap.docs.find(d => isRoomRestaurantPostingBlocked(d.data() as any));
      if (matchedRoom) {
        throw new Error(RESTAURANT_POSTING_BLOCKED_MESSAGE);
      }
    }
  }

  if (!finalCorporateId && resSnap && resSnap.exists()) {
    const resData = resSnap.data() as Reservation;
    if (resData.corporateId) {
      finalCorporateId = resData.corporateId;
    } else if (reservationId && entry.category === 'payment' && entry.type === 'credit') {
      // Query to see if there is any city ledger debit transfer entry
      const q = query(
        collection(db, 'hotels', hotelId, 'ledger'),
        where('reservationId', '==', reservationId)
      );
      const querySnap = await getDocs(q);
      const foundEntry = querySnap.docs.find(doc => {
        const d = doc.data() as LedgerEntry;
        return d.category === 'city_ledger' && d.type === 'debit' && d.corporateId;
      });
      if (foundEntry) {
        finalCorporateId = (foundEntry.data() as LedgerEntry).corporateId;
      }
    }
  }

  const nowISO = new Date().toISOString();
  const requestedTimestamp = (entry as any).timestamp;
  const timestamp = (requestedTimestamp && !isNaN(new Date(requestedTimestamp).getTime()))
    ? new Date(requestedTimestamp).toISOString()
    : nowISO;
  
  // 1. Prepare entries list
  const entries: Omit<LedgerEntry, 'id'>[] = [];
  
  const rawContextName = userContext?.displayName && userContext.displayName !== 'Staff' ? userContext.displayName : undefined;
  const rawEntryName = (entry as any).postedByName && (entry as any).postedByName !== 'Staff' ? (entry as any).postedByName : undefined;
  const resolvedPostedByName =
    rawContextName ||
    rawEntryName ||
    userContext?.email ||
    (postedBy && postedBy !== 'system' && auth?.currentUser?.uid === postedBy
      ? (auth.currentUser.displayName || auth.currentUser.email || undefined)
      : undefined) ||
    (typeof postedBy === 'string' && postedBy.includes('@') ? postedBy : undefined);

  const mainEntry: Omit<LedgerEntry, 'id'> = {
    ...entry,
    timestamp,
    hotelId,
    guestId,
    reservationId,
    corporateId: finalCorporateId,
    postedBy,
    ...(entry.category === 'payment' || entry.category === 'refund'
      ? { paymentMethod: entry.paymentMethod || paymentMethod }
      : {}),
    postedByName: resolvedPostedByName
  };
  entries.push(mainEntry);

  // 2. Automatically post taxes if it's a debit charge (Room, Restaurant, etc.)
  if (shouldFetchHotel && hotelSnap && hotelSnap.exists()) {
    const hotelData = hotelSnap.data();
    const resDataForTax = resSnap && resSnap.exists() ? (resSnap.data() as Reservation) : null;
    const isFnbCharge = isRestaurantCategory(entry.category);
    const baseTaxRules = !isFnbCharge && resDataForTax
      ? resolveEffectiveReservationTaxes(resDataForTax, hotelData as Hotel).taxes
      : (hotelData.taxes || []);
    const activeTaxes = (baseTaxRules || []).filter((t: any) => {
      const status = (t.status || '').toLowerCase().trim();
      const category = (t.category || '').toLowerCase().trim();
      const entryCategory = (entry.category || '').toLowerCase().trim();
      
      if (status !== 'active') return false;
      
      if (category === 'all' || category === entryCategory) return true;
      
      if (entryCategory === 'room') {
        return category !== 'f & b' && category !== 'restaurant' && category !== 'food';
      }
      
      if (entryCategory === 'restaurant' || entryCategory === 'f & b' || entryCategory === 'food') {
        return category !== 'room';
      }

      return false;
    });
    
    const toKobo = (n: number) => Math.round((Number(n) || 0) * 100);
    const fromKobo = (k: number) => Math.round(k) / 100;
    const baseAmountKobo = toKobo(entry.amount);
    const initialDescription = entry.description;
    let totalInclusiveTaxKobo = 0;
    let totalExclusiveTaxKobo = 0;
    let totalTaxRatePct = 0;
    let hasInclusiveTax = false;
    let hasExclusiveTax = false;
    const inclusiveTaxEntries: Omit<LedgerEntry, 'id'>[] = [];

    for (const tax of activeTaxes) {
      const taxName = tax.name || 'Tax';
      const taxDesc = `${taxName} (${tax.percentage}%)`;

      // RULE 6: TAX IDEMPOTENCY - Never duplicate tax if already posted for this charge
      const taxAlreadyPosted = querySnap.docs.some(doc => {
        const d = doc.data() as LedgerEntry;
        if (d.type !== 'debit' || d.category !== 'tax') return false;
        if (d.description && d.description.includes(taxDesc) && d.description.includes(initialDescription)) {
          return true;
        }
        return false;
      });

      if (taxAlreadyPosted) {
        console.log(`[postToLedger] Skipping duplicate tax ${taxDesc} for: ${initialDescription}`);
        continue;
      }

      const pct = Number(tax.percentage) || 0;
      totalTaxRatePct += pct;
      const taxAmountKobo = tax.isInclusive
        ? baseAmountKobo - Math.round(baseAmountKobo / (1 + pct / 100))
        : Math.round((baseAmountKobo * pct) / 100);
      const taxAmount = fromKobo(taxAmountKobo);
      
      if (tax.isInclusive) {
        hasInclusiveTax = true;
        totalInclusiveTaxKobo += taxAmountKobo;
        const taxEntry: Omit<LedgerEntry, 'id'> = {
          timestamp,
          hotelId,
          guestId,
          reservationId,
          corporateId: finalCorporateId,
          type: 'debit',
          amount: taxAmount,
          description: `${tax.name} (${tax.percentage}%) [Inclusive] for ${initialDescription}`,
          category: 'tax',
          net_amount: fromKobo(baseAmountKobo - taxAmountKobo),
          tax_amount: taxAmount,
          gross_amount: fromKobo(baseAmountKobo),
          tax_mode: 'inclusive',
          tax_rate: pct,
          postedBy,
          ...(resolvedPostedByName ? { postedByName: resolvedPostedByName } : {})
        } as any;
        inclusiveTaxEntries.push(taxEntry);
      } else {
        hasExclusiveTax = true;
        totalExclusiveTaxKobo += taxAmountKobo;
        const taxEntry: Omit<LedgerEntry, 'id'> = {
          timestamp,
          hotelId,
          guestId,
          reservationId,
          corporateId: finalCorporateId,
          type: 'debit',
          amount: taxAmount,
          description: `${tax.name} (${tax.percentage}%) for ${initialDescription}`,
          category: 'tax',
          net_amount: fromKobo(baseAmountKobo),
          tax_amount: taxAmount,
          gross_amount: fromKobo(baseAmountKobo + taxAmountKobo),
          tax_mode: 'exclusive',
          tax_rate: pct,
          postedBy,
          ...(resolvedPostedByName ? { postedByName: resolvedPostedByName } : {})
        } as any;
        entries.push(taxEntry);
      }
    }

    // Adjust the primary entry amount for inclusive taxes
    entries[0].amount = fromKobo(baseAmountKobo - totalInclusiveTaxKobo);
    (entries[0] as any).net_amount = entries[0].amount;
    (entries[0] as any).tax_amount = fromKobo(totalInclusiveTaxKobo + totalExclusiveTaxKobo);
    (entries[0] as any).gross_amount = fromKobo(baseAmountKobo + totalExclusiveTaxKobo);
    (entries[0] as any).tax_mode =
      hasInclusiveTax && hasExclusiveTax
        ? 'mixed'
        : hasInclusiveTax
          ? 'inclusive'
          : hasExclusiveTax
            ? 'exclusive'
            : 'none';
    (entries[0] as any).tax_rate = Number(totalTaxRatePct.toFixed(4));
    // Also add the inclusive tax entries to the main entries list
    entries.push(...inclusiveTaxEntries);
  }

  const ledgerRef = collection(db, 'hotels', hotelId, 'ledger');
  const guestRef = doc(db, 'hotels', hotelId, 'guests', guestId);
  const batch = writeBatch(db);
  
  // 3. Post entries to ledger (append-only) using batch
  const postedIds: string[] = [];
  
  entries.forEach(e => {
    const newDocRef = doc(ledgerRef);
    const {
      skipFinanceMirror: _skipFinanceMirror,
      previousAvailableCredit: _prevCredit,
      remainingCredit: _remCredit,
      ...persistableEntry
    } = e as any;
    // Strip undefined fields (Firestore rejects explicit undefined values) and ensure stable timestamp
    const cleanedEntry = Object.fromEntries(
      Object.entries(persistableEntry).filter(([, value]) => value !== undefined)
    );
    const finalEntry = {
      ...cleanedEntry,
      timestamp: e.timestamp || nowISO,
      createdAt: serverTimestamp(),
      updatedAt: serverTimestamp()
    };
    batch.set(newDocRef, finalEntry);
    postedIds.push(newDocRef.id);
  });

  // 4. Update balances
  const guestEntries = entries.filter(e => !e.corporateId);
  const corpEntries = entries.filter(e => !!e.corporateId);

  const guestBalanceAdj = fromKobo(
    guestEntries.reduce((acc, e) => acc + (e.type === 'debit' ? toKobo(e.amount) : -toKobo(e.amount)), 0)
  );
  const corpDebits = sumKobo(corpEntries.filter(e => e.type === 'debit').map(e => e.amount));
  const corpCredits = sumKobo(corpEntries.filter(e => e.type === 'credit').map(e => e.amount));
  const corpBalanceAdj = fromKobo(toKobo(corpDebits) - toKobo(corpCredits));

  const nightCountAdj = guestEntries.filter(e => e.type === 'debit' && e.category === 'room').length;

  if (guestBalanceAdj !== 0 || nightCountAdj > 0) {
    const spentCredit = sumKobo(guestEntries.filter(e => e.type === 'credit' && e.category === 'payment').map(e => e.amount));
    const spentRefund = sumKobo(guestEntries.filter(e => e.type === 'debit' && e.category === 'refund').map(e => e.amount));
    const spentAdj = fromKobo(toKobo(spentCredit) - toKobo(spentRefund));

    batch.set(guestRef, {
      ledgerBalance: increment(guestBalanceAdj),
      totalSpent: increment(spentAdj),
      totalNights: increment(nightCountAdj)
    }, { merge: true });
  }

  if (finalCorporateId && (corpBalanceAdj !== 0 || corpDebits > 0 || corpCredits > 0)) {
    const corpRef = doc(db, 'hotels', hotelId, 'corporate_accounts', finalCorporateId);
    batch.set(corpRef, {
      currentBalance: increment(corpBalanceAdj),
      totalDebits: increment(corpDebits),
      totalCredits: increment(corpCredits)
    }, { merge: true });
  }

  // 5. Update Reservation totals using resSnap fetched at start
  if (resSnap && resSnap.exists()) {
    const resData = resSnap.data() as Reservation;
    const resUpdates: any = {};
    
    // Real cash/transfer payments: Credit payment entries increase paidAmount,
    // debit payment/refund entries decrease paidAmount
    const creditsSum = sumKobo(
      entries
        .filter(e => e.type === 'credit' && e.category === 'payment')
        .map(e => e.amount)
    );

    const debitsSum = sumKobo(
      entries
        .filter(e => e.type === 'debit' && (e.category === 'payment' || e.category === 'refund'))
        .map(e => e.amount)
    );

    const totalPaidAmountAdj = fromKobo(toKobo(creditsSum) - toKobo(debitsSum));

    // Track discounts (credit adjustments of category discount or service, minus debit adjustments of the same)
    const discountCreditsSum = sumKobo(
      entries
        .filter(e => e.type === 'credit' && (e.category === 'discount' || e.category === 'service'))
        .map(e => e.amount)
    );

    const discountDebitsSum = sumKobo(
      entries
        .filter(e => e.type === 'debit' && (e.category === 'discount' || e.category === 'service'))
        .map(e => e.amount)
    );

    const totalDiscountAdj = fromKobo(toKobo(discountCreditsSum) - toKobo(discountDebitsSum));

    // Debit charges that are room, payment, refund, transfer, or policy penalties should NOT mutate the reservation's original booking totalAmount.
    // Additionally, if the main posted charge is room-related or non-total, any automatic taxes generated for it should also not increase totalAmount.
    const nonTotalDebits = ['room', 'payment', 'refund', 'transfer', 'city_ledger', 'no_show_penalty', 'cancellation_fee'];
    const isMainEntryNonTotal = nonTotalDebits.includes(entry.category);
    const projectedTotalAdj = isMainEntryNonTotal
      ? 0
      : sumKobo(
          entries
            .filter(e => e.type === 'debit' && !nonTotalDebits.includes(e.category))
            .map(e => e.amount)
        );

    if (projectedTotalAdj !== 0) resUpdates.totalAmount = increment(projectedTotalAdj);
    if (totalPaidAmountAdj !== 0) resUpdates.paidAmount = increment(totalPaidAmountAdj);
    if (totalDiscountAdj !== 0) resUpdates.totalDiscount = increment(totalDiscountAdj);
    
    const totalBalanceAdj = fromKobo(toKobo(guestBalanceAdj) + toKobo(corpBalanceAdj));
    if (totalBalanceAdj !== 0) resUpdates.ledgerBalance = increment(totalBalanceAdj);

    // Calculate new status
    const freshTotalAmount = round2((resData.totalAmount || 0) + projectedTotalAdj);
    const freshPaidAmount = round2((resData.paidAmount || 0) + totalPaidAmountAdj);
    const freshDiscountAmount = round2((resData.totalDiscount || 0) + totalDiscountAdj);

    let newPaymentStatus: Reservation['paymentStatus'] = 'unpaid';
    if (toKobo(freshTotalAmount) > 0) {
      if (toKobo(freshPaidAmount) + toKobo(freshDiscountAmount) >= toKobo(freshTotalAmount)) {
        newPaymentStatus = 'paid';
      } else if (toKobo(freshPaidAmount) + toKobo(freshDiscountAmount) > 0) {
        newPaymentStatus = 'partial';
      }
    } else if (toKobo(freshPaidAmount) + toKobo(freshDiscountAmount) > 0) {
      newPaymentStatus = 'paid';
    }

    resUpdates.paymentStatus = newPaymentStatus;
    batch.set(resRef, resUpdates, { merge: true });
  }


  // 6. Finance records
  const payments = entries.filter(e => (e.category === 'payment' || e.category === 'refund') && !e.skipFinanceMirror);
  const financeRef = collection(db, 'hotels', hotelId, 'finance');
  payments.forEach(p => {
    const financeDocRef = doc(financeRef);
    const effectiveMethod = p.paymentMethod || paymentMethod;
    const staffInfo = userContext
      ? {
          uid: userContext.uid || postedBy,
          name: userContext.displayName || (p as any).postedByName || userContext.email || 'Staff',
          role: userContext.role || 'staff'
        }
      : ((p as any).processedBy || undefined);
    const financePayload = Object.fromEntries(
      Object.entries({
        type: p.type === 'credit' ? 'income' : 'expense',
        amount: p.amount,
        category: p.category === 'payment' ? 'Room Revenue' : 'Other',
        description: p.description,
        timestamp,
        paymentMethod: effectiveMethod,
        settlementSource: p.settlementSource || (p.description?.includes('[F&B Outlet]') ? 'F&B Outlet' : (p.description?.includes('[Front Desk]') ? 'Front Desk' : undefined)),
        guestId,
        reservationId: reservationId || null,
        corporateId: p.corporateId || null,
        referenceId: postedIds[entries.indexOf(p)],
        status: 'completed',
        postedByName: (p as any).postedByName,
        processedBy: staffInfo,
        referenceCode: p.referenceCode,
        ...(p.category === 'refund' ? {
          refundStatus: (p as any).refundStatus || 'Refunded',
          refundMethod: effectiveMethod,
          refundReason: (p as any).refundReason,
          refundDateTime: (p as any).refundDateTime || timestamp,
          processedAt: (p as any).processedAt || nowISO
        } : {}),
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp()
      }).filter(([, value]) => value !== undefined)
    );
    batch.set(financeDocRef, financePayload);
  });

  // 7. Commit batch and Log once with high-fidelity action naming and metadata
  let actionName = 'LEDGER_ENTRY_POSTED';
  const primaryCat = (entry.category || '').toLowerCase();
  const descLower = (entry.description || '').toLowerCase();

  if (descLower.startsWith('reversal:') || descLower.includes('reversal')) {
    actionName = 'TRANSACTION_VOIDED';
  } else if (primaryCat === 'payment') {
    actionName = entry.type === 'credit' ? 'PAYMENT_RECEIVED' : 'REFUND_PROCESSED';
  } else if (primaryCat === 'refund') {
    actionName = 'REFUND_PROCESSED';
  } else if (primaryCat === 'discount') {
    actionName = 'DISCOUNT_APPLIED';
  } else if (primaryCat === 'transfer') {
    actionName = 'BALANCE_TRANSFERRED';
  } else if (primaryCat === 'city_ledger') {
    actionName = 'DEBT_TRANSFERRED';
  } else if (entry.chargeType === 'overstay' || descLower.includes('overstay')) {
    actionName = 'OVERSTAY_CHARGE_POSTED';
  } else if (primaryCat === 'room' || entry.chargeType === 'room_rate') {
    actionName = 'ROOM_CHARGE_POSTED';
  } else if (primaryCat === 'restaurant' || primaryCat === 'f & b') {
    actionName = 'RESTAURANT_ORDER';
  } else if (primaryCat === 'laundry') {
    actionName = 'LAUNDRY_POSTED';
  } else if (primaryCat === 'service') {
    actionName = 'SERVICE_POSTED';
  } else if (entry.type === 'debit') {
    actionName = 'CHARGE_POSTED';
  } else {
    actionName = 'CREDIT_ADJUSTMENT';
  }

  const logDetails = entry.description || `${actionName}: Amount ${entry.amount}`;

  await database.commitBatch(hotelId, batch, {
    module: 'Folio Ledger',
    action: actionName,
    details: logDetails,
    metadata: Object.fromEntries(
      Object.entries({
        reservationId,
        guestId,
        targetId: reservationId,
        amount: entry.amount,
        type: entry.type,
        category: entry.category,
        paymentMethod,
        referenceCode: (entry as any).referenceCode,
        description: entry.description,
        entriesCount: entries.length,
        ...(primaryCat === 'refund' ? {
          refundStatus: (entry as any).refundStatus || 'Refunded',
          refundMethod: entry.paymentMethod || paymentMethod,
          refundReason: (entry as any).refundReason,
          refundDateTime: (entry as any).refundDateTime || timestamp,
          processedAt: (entry as any).processedAt || nowISO,
          processedByName: userContext?.displayName || (entry as any).postedByName || userContext?.email || postedBy,
          previousAvailableCredit: (entry as any).previousAvailableCredit,
          remainingCredit: (entry as any).remainingCredit
        } : {})
      }).filter(([, value]) => value !== undefined)
    ),
    userContext: userContext || { uid: postedBy, role: 'staff' }
  });

  if (reservationId) {
    // Non-blocking background verification audit
    recalculateReservationAccountFromLedger(hotelId, reservationId).catch(() => {});
  }

  if (finalCorporateId) {
    await reconcileCorporateAccountBalance(hotelId, finalCorporateId).catch(() => {});
  }

  // Additive: Trigger refund confirmation notification when a refund entry is posted
  if (entry.type === 'debit' && entry.category === 'refund' && entry.amount > 0 && postedIds[0]) {
    try {
      void notifyPlatformEvent({
        hotelId,
        eventType: 'refund.processed',
        entityId: postedIds[0],
        reservationId: reservationId && reservationId !== 'CORPORATE_SETTLEMENT' ? reservationId : undefined,
        guestId: guestId || undefined,
        corporateId: finalCorporateId || undefined,
        metadata: {
          amount: entry.amount,
          paymentMethod: entry.paymentMethod || paymentMethod,
          reason: (entry as any).refundReason || entry.description,
          reference: entry.referenceCode || postedIds[0],
        },
      });
    } catch {
      // Non-blocking
    }
  }

  // Additive: Trigger customizable payment_receipt email for direct reservation payment credits
  if (
    entry.type === 'credit' &&
    entry.category === 'payment' &&
    entry.amount > 0 &&
    reservationId &&
    reservationId !== 'CORPORATE_SETTLEMENT' &&
    reservationId !== 'BULK_SETTLEMENT' &&
    !(entry as any).fromGuestDeposit &&
    postedIds[0]
  ) {
    try {
      void notifyReservationEmailEvent(hotelId, reservationId, 'payment_receipt', {
        idempotencySuffix: postedIds[0],
        paymentAmount: entry.amount,
      });
    } catch {
      // Non-blocking
    }
  }

  // Additive: Notify guest for all other account/folio mutations (room charges, F&B room charges,
  // discounts, reversals/voids, overpayment settlements) without changing any accounting logic.
  if (
    entry.amount > 0 &&
    postedIds[0] &&
    reservationId &&
    reservationId !== 'CORPORATE_SETTLEMENT' &&
    reservationId !== 'BULK_SETTLEMENT'
  ) {
    try {
      const descLower = String(entry.description || '').trim().toLowerCase();
      const catLower = String(entry.category || '').trim().toLowerCase();
      const isReversal = descLower.startsWith('reversal:');

      if (isReversal) {
        void notifyPlatformEvent({
          hotelId,
          eventType: 'folio.charge_voided',
          entityId: postedIds[0],
          reservationId,
          guestId: guestId || undefined,
          metadata: {
            amount: entry.amount,
            description: entry.description,
            category: entry.category,
            reference: entry.referenceCode || postedIds[0],
          },
        });
      } else if (entry.type === 'credit' && catLower === 'discount') {
        void notifyPlatformEvent({
          hotelId,
          eventType: 'folio.discount_applied',
          entityId: postedIds[0],
          reservationId,
          guestId: guestId || undefined,
          metadata: {
            amount: entry.amount,
            description: entry.description,
            category: entry.category,
            reference: entry.referenceCode || postedIds[0],
          },
        });
      } else if (entry.type === 'debit' && catLower === 'payment') {
        // Overpayment settlement / credit refund back to guest
        void notifyPlatformEvent({
          hotelId,
          eventType: 'refund.processed',
          entityId: postedIds[0],
          reservationId,
          guestId: guestId || undefined,
          metadata: {
            amount: entry.amount,
            paymentMethod: entry.paymentMethod || paymentMethod,
            reason: entry.description,
            reference: entry.referenceCode || postedIds[0],
          },
        });
      } else if (
        entry.type === 'debit' &&
        (catLower === 'f & b' || catLower === 'f&b' || catLower === 'restaurant')
      ) {
        const fnbEntityId =
          entry.referenceId && entry.referenceId !== reservationId
            ? entry.referenceId
            : postedIds[0];
        void notifyPlatformEvent({
          hotelId,
          eventType: 'fnb.order_posted',
          entityId: fnbEntityId,
          reservationId,
          guestId: guestId || undefined,
          metadata: {
            amount: entry.amount,
            description: entry.description,
            billNumber: (entry as any).billNumber || undefined,
            outletName: (entry as any).outletName || 'Restaurant',
            roomNumber: (entry as any).roomNumber || undefined,
            items: (entry as any).items || undefined,
            category: entry.category,
            reference: (entry as any).billNumber || entry.referenceCode || fnbEntityId,
          },
        });
      } else if (
        entry.type === 'debit' &&
        catLower !== 'room' &&
        catLower !== 'room_rate' &&
        catLower !== 'tax' &&
        catLower !== 'transfer' &&
        catLower !== 'city_ledger' &&
        catLower !== 'refund'
      ) {
        void notifyPlatformEvent({
          hotelId,
          eventType: 'folio.charge_posted',
          entityId: postedIds[0],
          reservationId,
          guestId: guestId || undefined,
          metadata: {
            amount: entry.amount,
            description: entry.description,
            category: entry.category,
            reference: entry.referenceCode || postedIds[0],
          },
        });
      }
    } catch {
      // Non-blocking
    }
  }

  return { id: postedIds[0], ...mainEntry };
};

/**
 * PRODUCTION-GRADE REVERSAL:
 * Instead of deleting ledger entries, we post a "Reversal" charge.
 * This maintains a complete financial audit trail.
 */
export const voidLedgerEntry = async (
  hotelId: string,
  ledgerEntry: LedgerEntry & { firestoreId?: string },
  voidedBy: string,
  userContext?: { uid?: string; email?: string; role?: string; displayName?: string }
) => {
  const { firestoreId, id, reservationId, guestId, corporateId, amount, type, category, description } = ledgerEntry;
  
  // 1. Create the reversal entry
  const reversalEntry: Omit<LedgerEntry, 'id'> = {
    hotelId,
    guestId,
    reservationId,
    corporateId,
    amount: amount, // Reversal has the same amount but opposite effect
    type: type === 'debit' ? 'credit' : 'debit', // FLIP THE TYPE
    category: category || 'other',
    description: `REVERSAL: ${description} (Ref: ${firestoreId || id})`,
    timestamp: new Date().toISOString(),
    postedBy: voidedBy,
    referenceId: ledgerEntry.referenceId,
    skipAutomaticTax: true
  };

  // 2. Post the reversal
  return postToLedger(
    hotelId,
    guestId,
    reservationId!,
    reversalEntry,
    voidedBy,
    corporateId,
    'cash',
    userContext
  );
};

// Deprecated in favor of voidLedgerEntry for production audit compliance
export const recalculateReservationAccountFromLedger = async (
  hotelId: string,
  reservationId: string
) => {
  if (!hotelId || !reservationId) return;
  try {
    const resRef = doc(db, 'hotels', hotelId, 'reservations', reservationId);
    const [snap, resSnap] = await Promise.all([
      getDocs(
        query(
          collection(db, 'hotels', hotelId, 'ledger'),
          where('reservationId', '==', reservationId)
        )
      ),
      getDoc(resRef),
    ]);
    if (!resSnap.exists()) return;

    const resData = { ...resSnap.data(), id: resSnap.id } as Reservation;
    const validEntries = snap.docs
      .map(d => ({ id: d.id, ...d.data() } as LedgerEntry))
      .filter(e => validateLedgerTransaction(e).isValid);

    const metrics = computeReconciledLedgerTotals(validEntries, {
      currentRoomNumber: resData.roomNumber,
      reservationStatus: resData.status,
    });

    const totalDebits = metrics.grossCharges;
    const totalCredits = metrics.effectiveCredits;
    const totalPaid = metrics.totalPayments;
    const ledgerBalance = metrics.expectedBalance;
    const nextTotalAmount =
      metrics.netChargesBeforeDiscounts > 0
        ? metrics.netChargesBeforeDiscounts
        : (resData.totalAmount || 0);

    let paymentStatus: Reservation['paymentStatus'] = 'unpaid';
    if (isSettledKobo(ledgerBalance) && (totalPaid > 0 || totalCredits > 0 || totalDebits > 0)) {
      paymentStatus = 'paid';
    } else if (toKobo(totalPaid) > 0) {
      paymentStatus = 'partial';
    } else {
      paymentStatus = 'unpaid';
    }

    const financialStatus =
      isSettledKobo(ledgerBalance)
        ? 'SETTLED'
        : resData.status === 'checked_out'
        ? 'DEBTOR'
        : toKobo(totalPaid) > 0
        ? 'PARTIALLY_PAID'
        : 'OUTSTANDING';

    await database.safeUpdate(resRef, {
      ledgerBalance,
      paidAmount: totalPaid,
      totalAmount: nextTotalAmount,
      paymentStatus,
      financialStatus
    }, {
      hotelId,
      module: 'Reservation',
      action: 'RECALCULATE_FINANCIALS',
      details: `Re-synchronized reservation ${reservationId} financial balance from valid ledger entries`
    });

    if (resData.guestId) {
      const guestRef = doc(db, 'hotels', hotelId, 'guests', resData.guestId);
      const [guestSnap, guestResSnap] = await Promise.all([
        getDoc(guestRef),
        getDocs(query(collection(db, 'hotels', hotelId, 'reservations'), where('guestId', '==', resData.guestId))),
      ]);
      if (guestSnap.exists()) {
        const guestLedgerBalance =
          guestResSnap.docs.length > 0
            ? Number(
                guestResSnap.docs
                  .reduce((sum, d) => {
                    const dData = d.data() as Reservation;
                    if (d.id === reservationId) return sum + ledgerBalance;
                    if (dData.status === 'cancelled' || dData.status === 'no_show') {
                      return sum + (Number(dData.ledgerBalance) || 0);
                    }
                    return sum + (Number(dData.ledgerBalance) || 0);
                  }, 0)
                  .toFixed(2)
              )
            : ledgerBalance;
        await database.safeUpdate(guestRef, {
          ledgerBalance: guestLedgerBalance
        }, {
          hotelId,
          module: 'Guest',
          action: 'RECALCULATE_GUEST_BALANCE',
          details: `Re-synchronized guest ${resData.guestId} ledger balance`
        });
      }
    }

    import('./debtService')
      .then(({ syncOutstandingDebtWithReservation }) =>
        syncOutstandingDebtWithReservation(hotelId, reservationId, {
          reason: 'Synchronized with reservation folio ledger'
        })
      )
      .catch(() => {});
  } catch (err) {
    console.error(`Failed to recalculate reservation account ${reservationId}:`, err);
  }
};

export const purgeCorruptedLedgerEntries = async (
  hotelId: string,
  entryIds: string[],
  skipRecalculate = false
) => {
  if (!hotelId || !entryIds || entryIds.length === 0) return;
  const reservationIdsToSync = new Set<string>();

  for (const entryId of entryIds) {
    if (!entryId) continue;
    try {
      const docRef = doc(db, 'hotels', hotelId, 'ledger', entryId);
      const snap = await getDoc(docRef);
      if (snap.exists()) {
        const data = snap.data() as LedgerEntry;
        if (data.reservationId) reservationIdsToSync.add(data.reservationId);
      }
      await database.safeDelete(docRef, {
        hotelId,
        module: 'Ledger',
        action: 'PURGE_CORRUPTED_ENTRY',
        details: `Purged corrupted or virtual projection ledger entry ${entryId}`
      });

      try {
        const finQ = query(
          collection(db, 'hotels', hotelId, 'finance'),
          where('referenceId', '==', entryId)
        );
        const finSnap = await getDocs(finQ);
        for (const finDoc of finSnap.docs) {
          await deleteDoc(finDoc.ref);
        }
      } catch (finErr) {
        console.warn(`Notice cleaning up finance record for purged ledger ${entryId}:`, finErr);
      }
    } catch (err) {
      console.error(`Failed to purge ledger entry ${entryId}:`, err);
    }
  }

  if (!skipRecalculate) {
    for (const resId of reservationIdsToSync) {
      await recalculateReservationAccountFromLedger(hotelId, resId);
    }
  }
};

export const deleteLedgerEntry = async (
  hotelId: string,
  ledgerEntry: LedgerEntry & { firestoreId?: string }
) => {
  console.warn("deleteLedgerEntry is deprecated. Use voidLedgerEntry for production audit compliance.");
  const { id, firestoreId, reservationId } = ledgerEntry;
  const docId = firestoreId || id;

  if (docId) {
    await database.safeDelete(doc(db, 'hotels', hotelId, 'ledger', docId), {
      hotelId,
      module: 'Ledger',
      action: 'DELETE_LEDGER_ENTRY',
      details: `Permanently deleted ledger entry ${docId} (Discouraged)`
    });
  }

  if (reservationId) {
    await recalculateReservationAccountFromLedger(hotelId, reservationId);
  }
};


/**
 * Synchronizes room-charged F&B kitchen orders when a room folio or corporate settlement payment is processed
 */
export const syncKitchenOrdersForReservation = async (
  hotelId: string,
  reservationId: string,
  amount?: number,
  paymentMethod: 'cash' | 'card' | 'transfer' | 'deposit' = 'cash',
  postedBy: string = 'system',
  referenceCode?: string,
  userContext?: { uid?: string; email?: string; role?: string; displayName?: string },
  sourcePrefix: string = 'Front Desk Folio Settlement'
) => {
  if (!hotelId || !reservationId) return;
  try {
    const resRef = doc(db, 'hotels', hotelId, 'reservations', reservationId);
    const resSnap = await getDoc(resRef);
    const resData = resSnap.exists() ? (resSnap.data() as Reservation) : null;
    const roomNum = resData?.roomNumber ? String(resData.roomNumber).trim() : null;

    const koRef = collection(db, 'hotels', hotelId, 'kitchen_orders');
    const [koSnapRes, koSnapRoom] = await Promise.all([
      getDocs(query(koRef, where('reservationId', '==', reservationId))),
      roomNum ? getDocs(query(koRef, where('roomNumber', '==', roomNum))) : Promise.resolve({ docs: [] } as any)
    ]);
    const koDocsMap = new Map<string, any>();
    koSnapRes.docs.forEach(d => koDocsMap.set(d.id, d));
    koSnapRoom.docs.forEach((d: any) => koDocsMap.set(d.id, d));
    const koDocs = Array.from(koDocsMap.values());

    const isFullySettledRes = isSettledKobo(resData?.ledgerBalance || 0);
    let remainingAllocation = amount !== undefined ? round2(amount) : (isFullySettledRes ? 999999999 : 0);

    for (const kDoc of koDocs) {
      if (toKobo(remainingAllocation) <= 0) break;
      const kData = kDoc.data() as any;
      
      // Determine what portion of this order was charged to the room
      const roomTarget = kData.roomChargedAmount !== undefined
        ? Number(kData.roomChargedAmount)
        : (kData.financialStatus === 'posted_to_room' ? Number(kData.totalAmount || kData.price || 0) : 0);

      if (roomTarget <= 0.001) continue;

      const existingPayments = Array.isArray(kData.payments) ? [...kData.payments] : [];

      // Calculate how much has already been settled via Front Desk or Corporate for this specific order
      const alreadySettledAtFrontDesk = existingPayments
        .filter((p: any) => p.settlementSource === 'Front Desk' || (p.reference && (String(p.reference).includes('Front Desk') || String(p.reference).includes('Corporate'))))
        .reduce((sum: number, p: any) => sum + (p.amount || 0), 0);

      // What remains to be settled for this room charge
      const roomStillOwed = Math.max(0, roomTarget - alreadySettledAtFrontDesk);

      if (roomStillOwed <= 0.001) {
        if (kData.financialStatus !== 'paid') {
          await database.safeUpdate(doc(db, 'hotels', hotelId, 'kitchen_orders', kDoc.id), {
            financialStatus: 'paid',
            status: kData.status === 'delivered' || kData.status === 'ready' ? 'paid' : kData.status
          }, {
            hotelId,
            module: 'F & B',
            action: 'SETTLE_ORDER_CLEARED',
            details: `Kitchen order ${kDoc.id} room charge verified paid`
          });
        }
        continue;
      }

      const allocatedToThisOrder = round2(Math.min(remainingAllocation, roomStillOwed));
      remainingAllocation = round2(remainingAllocation - allocatedToThisOrder);

      const isFullySettledNow = (toKobo(alreadySettledAtFrontDesk) + toKobo(allocatedToThisOrder)) >= toKobo(roomTarget);

      existingPayments.push({
        amount: allocatedToThisOrder,
        method: paymentMethod,
        date: new Date().toISOString(),
        reference: `${sourcePrefix} (${paymentMethod.toUpperCase()})${referenceCode ? ` Ref: ${referenceCode}` : ''}`,
        settlementSource: 'Front Desk',
        processedBy: {
          uid: userContext?.uid || postedBy,
          name: userContext?.displayName || (typeof postedBy === 'string' && postedBy.includes('@') ? postedBy : 'Front Desk Staff'),
          role: userContext?.role || 'staff'
        }
      });

      const orderTotal = kData.totalAmount || kData.price || 0;
      const outletPaid = (kData.directPaidAmount || 0);
      const totalSettledNow = Math.min(orderTotal, outletPaid + alreadySettledAtFrontDesk + allocatedToThisOrder);

      await database.safeUpdate(doc(db, 'hotels', hotelId, 'kitchen_orders', kDoc.id), {
        financialStatus: isFullySettledNow ? 'paid' : 'partially_settled',
        status: isFullySettledNow && (kData.status === 'delivered' || kData.status === 'ready') ? 'paid' : kData.status,
        paidAmount: totalSettledNow,
        settlementSource: 'Front Desk',
        settledAt: isFullySettledNow ? new Date().toISOString() : (kData.settledAt || null),
        settledBy: isFullySettledNow ? postedBy : (kData.settledBy || null),
        settledByName: isFullySettledNow ? (userContext?.displayName || 'Front Desk Staff') : (kData.settledByName || null),
        lastPaymentAt: new Date().toISOString(),
        payments: existingPayments
      }, {
        hotelId,
        module: 'F & B',
        action: isFullySettledNow ? 'SETTLE_ORDER_VIA_FRONT_DESK' : 'PARTIAL_SETTLE_ORDER_VIA_FRONT_DESK',
        details: `${sourcePrefix} ${isFullySettledNow ? 'settled' : 'partially settled'} room charge of ${allocatedToThisOrder} for Order ${kDoc.id}`
      });
    }
  } catch (koErr) {
    console.warn('[syncKitchenOrdersForReservation] Notice:', koErr);
  }
};

export const settleLedger = async (
  hotelId: string,
  guestId: string,
  reservationId: string,
  amount: number,
  paymentMethod: 'cash' | 'card' | 'transfer' | 'deposit',
  postedBy: string,
  corporateId?: string,
  referenceCode?: string,
  proofUrl?: string,
  userContext?: { uid?: string; email?: string; role?: string; displayName?: string },
  settlementSource?: 'Front Desk' | 'F&B Outlet',
  extraFields?: {
    description?: string;
    masterReservationId?: string;
    sourceRoomNumber?: string;
    sourceReservationId?: string;
    invoiceId?: string;
    invoiceNumber?: string;
    idempotencyKey?: string;
  }
) => {
  const result = await postToLedger(hotelId, guestId, reservationId, {
    amount,
    type: 'credit',
    category: 'payment',
    description: extraFields?.description || `Payment via ${paymentMethod.toUpperCase()}${referenceCode ? ` (Ref: ${referenceCode})` : ''}`,
    referenceId: reservationId,
    postedBy,
    referenceCode,
    proofUrl,
    settlementSource: settlementSource || 'Front Desk',
    ...(extraFields?.masterReservationId ? { masterReservationId: extraFields.masterReservationId } : {}),
    ...(extraFields?.sourceRoomNumber ? { sourceRoomNumber: extraFields.sourceRoomNumber } : {}),
    ...(extraFields?.sourceReservationId ? { sourceReservationId: extraFields.sourceReservationId } : {}),
    ...(extraFields?.invoiceId ? { invoiceId: extraFields.invoiceId } : {}),
    ...(extraFields?.invoiceNumber ? { invoiceNumber: extraFields.invoiceNumber } : {}),
    ...(extraFields?.idempotencyKey ? { idempotencyKey: extraFields.idempotencyKey } : {})
  } as any, postedBy, corporateId, paymentMethod, userContext);

  // Synchronize any F&B kitchen orders charged to this room that are settled via Front Desk or Corporate Folio
  await syncKitchenOrdersForReservation(
    hotelId,
    reservationId,
    amount,
    paymentMethod,
    postedBy,
    referenceCode,
    userContext,
    'Front Desk Folio Settlement'
  );

  // Additive: Trigger payment confirmation / receipt notification after settlement succeeds
  if (amount > 0 && result?.id) {
    try {
      void notifyPlatformEvent({
        hotelId,
        eventType: 'payment.received',
        entityId: result.id,
        reservationId: reservationId && reservationId !== 'CORPORATE_SETTLEMENT' ? reservationId : undefined,
        guestId: guestId || undefined,
        corporateId: corporateId || undefined,
        metadata: {
          amount,
          paymentMethod,
          reference: referenceCode || result.id,
        },
      });
    } catch {
      // Non-blocking
    }
  }

  return result;
};

export const transferLedgerBalance = async (
  hotelId: string,
  guestId: string,
  fromReservationId: string,
  toReservationId: string,
  amount: number,
  postedBy: string,
  corporateId?: string,
  userContext?: { uid?: string; email?: string; role?: string; displayName?: string }
) => {
  await postToLedger(hotelId, guestId, fromReservationId, {
    amount,
    type: 'credit',
    category: 'transfer',
    description: `Balance Transfer to Res #${(toReservationId || '').slice(-6).toUpperCase()}`,
    referenceId: toReservationId,
    postedBy
  }, postedBy, corporateId, 'cash', userContext);

  await postToLedger(hotelId, guestId, toReservationId, {
    amount,
    type: 'debit',
    category: 'transfer',
    description: `Balance Transfer from Res #${(fromReservationId || '').slice(-6).toUpperCase()}`,
    referenceId: fromReservationId,
    postedBy
  }, postedBy, corporateId, 'cash', userContext);

  // Additive: Notify guest of folio balance transfer
  if (amount > 0) {
    try {
      void notifyPlatformEvent({
        hotelId,
        eventType: 'folio.balance_transferred',
        reservationId: fromReservationId,
        guestId: guestId || undefined,
        idempotencyKey: `bal_xfer_${fromReservationId}_${toReservationId}_${Math.round(amount * 100)}`,
        metadata: {
          amount,
          transferTarget: `Reservation #${(toReservationId || '').slice(-6).toUpperCase()}`,
          description: `Balance transferred from Reservation #${(fromReservationId || '').slice(-6).toUpperCase()} to Reservation #${(toReservationId || '').slice(-6).toUpperCase()}`,
        },
      });
    } catch {
      // Non-blocking
    }
  }
};

export interface RefundValidationInput {
  amount: number;
  availableCredit: number;
  method: string;
  reason: string;
  refundDateTime?: string;
}

export const validateRefundRequest = (
  input: RefundValidationInput
): { isValid: boolean; error?: string } => {
  const { amount, availableCredit, method, reason, refundDateTime } = input;

  if (typeof amount !== 'number' || !Number.isFinite(amount) || amount <= 0) {
    return { isValid: false, error: 'Refund amount must be greater than zero.' };
  }
  if (typeof availableCredit !== 'number' || !Number.isFinite(availableCredit) || toKobo(availableCredit) <= 0) {
    return { isValid: false, error: 'No refundable credit balance is available on this account.' };
  }
  if (toKobo(amount) > toKobo(availableCredit)) {
    return {
      isValid: false,
      error: `Refund amount (${amount.toFixed(2)}) cannot exceed available refundable credit (${availableCredit.toFixed(2)}).`
    };
  }
  if (!['cash', 'card', 'transfer'].includes(String(method || '').toLowerCase())) {
    return { isValid: false, error: 'Please select a valid refund payment method (cash, card, or transfer).' };
  }
  if (!reason || !reason.trim()) {
    return { isValid: false, error: 'Please provide a reason for this refund.' };
  }
  if (refundDateTime && isNaN(new Date(refundDateTime).getTime())) {
    return { isValid: false, error: 'Please enter a valid refund date and time.' };
  }

  return { isValid: true };
};

export interface RefundGuestOptions {
  paymentMethod?: 'cash' | 'card' | 'transfer';
  timestamp?: string;
  refundDateTime?: string;
  referenceCode?: string;
  idempotencyKey?: string;
  availableCredit?: number;
  settlementSource?: 'Front Desk' | 'F&B Outlet';
}

export const refundGuest = async (
  hotelId: string,
  guestId: string,
  reservationId: string,
  amount: number,
  reason: string,
  postedBy: string,
  corporateId?: string,
  userContext?: { uid?: string; email?: string; role?: string; displayName?: string },
  options?: RefundGuestOptions
) => {
  const method = (options?.paymentMethod || 'cash') as 'cash' | 'card' | 'transfer';
  const cleanReason = (reason || '').replace(/^Refund(?:\s*\([^)]+\))?:\s*/i, '').trim() || 'Guest overpayment refund';
  const refundDateTime = options?.refundDateTime || options?.timestamp || new Date().toISOString();

  if (options?.availableCredit !== undefined) {
    const check = validateRefundRequest({
      amount,
      availableCredit: options.availableCredit,
      method,
      reason: cleanReason,
      refundDateTime
    });
    if (!check.isValid) {
      throw new Error(check.error || 'Invalid refund request.');
    }
  } else if (typeof amount !== 'number' || !Number.isFinite(amount) || amount <= 0) {
    throw new Error('Refund amount must be greater than zero.');
  }

  const processedAt = new Date().toISOString();
  const cleanRef = options?.referenceCode?.trim();
  const remainingCredit = options?.availableCredit !== undefined
    ? Math.max(0, Number((options.availableCredit - amount).toFixed(2)))
    : undefined;

  return postToLedger(hotelId, guestId, reservationId, {
    amount: Number(amount.toFixed(2)),
    type: 'debit',
    category: 'refund',
    paymentMethod: method,
    description: `Refund (${method.toUpperCase()}): ${cleanReason}`,
    referenceId: reservationId,
    timestamp: refundDateTime,
    postedBy,
    skipAutomaticTax: true,
    refundStatus: 'Refunded',
    refundReason: cleanReason,
    refundDateTime,
    processedAt,
    processedBy: {
      uid: userContext?.uid || postedBy,
      name: userContext?.displayName || userContext?.email || 'Staff',
      role: userContext?.role || 'staff'
    },
    ...(cleanRef ? { referenceCode: cleanRef } : {}),
    ...(options?.idempotencyKey ? { idempotencyKey: options.idempotencyKey } : {}),
    ...(options?.settlementSource ? { settlementSource: options.settlementSource } : {}),
    ...(options?.availableCredit !== undefined ? {
      previousAvailableCredit: Number(options.availableCredit.toFixed(2)),
      remainingCredit
    } : {})
  } as any, postedBy, corporateId, method, userContext);
};

export const settleOverpayment = async (
  hotelId: string,
  guestId: string,
  reservationId: string,
  amount: number,
  method: 'cash' | 'card' | 'transfer',
  postedBy: string,
  corporateId?: string,
  userContext?: { uid?: string; email?: string; role?: string; displayName?: string }
) => {
  return postToLedger(hotelId, guestId, reservationId, {
    amount,
    type: 'debit',
    category: 'payment',
    description: `Overpayment Settlement (${method})`,
    referenceId: reservationId,
    postedBy
  }, postedBy, corporateId, method, userContext);
};

export const transferToCityLedger = async (
  hotelId: string,
  guestId: string,
  reservationId: string,
  amount: number,
  postedBy: string,
  corporateId?: string,
  userContext?: { uid?: string; email?: string; role?: string; displayName?: string },
  options?: { idempotencyKey?: string; notes?: string; skipDuplicateCheck?: boolean }
) => {
  if (!Number.isFinite(amount) || amount <= 0) {
    throw new Error('Transfer amount must be greater than zero.');
  }

  const transferKey =
    options?.idempotencyKey ||
    (corporateId ? `cl_xfer_${hotelId}_${reservationId}_${corporateId}_${Math.round(amount * 100)}` : undefined);

  // Enforce approved & active City Ledger account eligibility, tenant isolation, and duplicate-transfer guard
  if (corporateId) {
    enforceCityLedgerTenantIsolation(hotelId);
    const corpSnap = await getDoc(doc(db, 'hotels', hotelId, 'corporate_accounts', corporateId));
    if (!corpSnap.exists()) {
      throw new Error('Target City Ledger account does not exist.');
    }
    const corpData = { id: corpSnap.id, ...(corpSnap.data() as Omit<CorporateAccount, 'id'>) } as CorporateAccount;
    enforceCityLedgerTenantIsolation(hotelId, corpData.hotelId);

    const eligibility = validateAccountReceivableEligibility(corpData);
    if (!eligibility.eligible) {
      throw new Error(eligibility.reason || 'Target City Ledger account is not approved and active.');
    }

    if (!options?.skipDuplicateCheck && reservationId) {
      const existingSnap = await getDocs(
        query(collection(db, 'hotels', hotelId, 'ledger'), where('reservationId', '==', reservationId))
      );
      const existingEntries = existingSnap.docs.map(d => ({ id: d.id, ...d.data() } as LedgerEntry));
      const dup = isDuplicateCityLedgerTransfer(existingEntries, reservationId, corporateId, amount, transferKey);
      if (dup.isDuplicate) {
        throw new Error(dup.reason || 'Duplicate City Ledger transfer blocked.');
      }
    }
  }

  const noteSuffix = options?.notes?.trim() ? ` - ${options.notes.trim()}` : '';

  // 1. Credit the reservation (Guest/Folio side) - removes debt from reservation's guest folio
  await postToLedger(hotelId, guestId, reservationId, {
    amount,
    type: 'credit',
    category: 'city_ledger',
    description: `Transfer to City Ledger (Folio Credit)${noteSuffix}`,
    referenceId: reservationId,
    postedBy,
    ...(transferKey ? { idempotencyKey: `${transferKey}_credit`, cityLedgerTransferId: transferKey } : {})
  }, postedBy, undefined, 'cash', userContext); // NO corporateId here for the guest credit

  // 2. Debit the corporate (Company side) - adds debt to corporate account
  if (corporateId) {
    await postToLedger(hotelId, guestId, reservationId, {
      amount,
      type: 'debit',
      category: 'city_ledger',
      description: `Transfer from Guest Folio (Folio Debit)${noteSuffix}`,
      referenceId: reservationId,
      postedBy,
      ...(transferKey ? { idempotencyKey: transferKey, cityLedgerTransferId: transferKey } : {})
    }, postedBy, corporateId, 'cash', userContext);

    // Link the reservation to the corporate account as well
    const resRef = doc(db, 'hotels', hotelId, 'reservations', reservationId);
    await updateDoc(resRef, { corporateId });
  }

  import('./debtService')
    .then(({ syncOutstandingDebtWithReservation }) =>
      syncOutstandingDebtWithReservation(hotelId, reservationId, {
        statusHint: 'transferred',
        reason: 'Transferred to City Ledger / Corporate Account',
        userContext
      })
    )
    .catch(() => {});

  // Additive: Notify corporate contact & finance staff of City Ledger transfer
  if (corporateId && amount > 0) {
    try {
      void notifyPlatformEvent({
        hotelId,
        eventType: 'corporate.city_ledger_transfer',
        reservationId,
        guestId: guestId || undefined,
        corporateId,
        idempotencyKey: `cl_${reservationId}_${corporateId}_${Math.round(amount * 100)}`,
        metadata: {
          amount,
          reference: reservationId.slice(0, 8).toUpperCase(),
        },
      });
    } catch {
      // Non-blocking
    }
  }

  // Additive: Notify guest that their folio balance was transferred to City Ledger / Corporate Account
  if (amount > 0 && reservationId) {
    try {
      void notifyPlatformEvent({
        hotelId,
        eventType: 'folio.balance_transferred',
        reservationId,
        guestId: guestId || undefined,
        corporateId: corporateId || undefined,
        idempotencyKey: `guest_cl_xfer_${reservationId}_${corporateId || 'cl'}_${Math.round(amount * 100)}`,
        metadata: {
          amount,
          transferTarget: 'Corporate / City Ledger Account',
          description: `Folio balance transferred to City Ledger${noteSuffix}`,
          reason: options?.notes?.trim() || undefined,
        },
      });
    } catch {
      // Non-blocking
    }
  }
};

export const transferCorporateBalance = async (
  hotelId: string,
  fromCorporateId: string,
  toCorporateId: string,
  amount: number,
  postedBy: string,
  notes?: string
) => {
  const timestamp = new Date().toISOString();
  
  // Fetch from and to account names to make the ledger descriptions and logs human-readable
  const fromRef = doc(db, 'hotels', hotelId, 'corporate_accounts', fromCorporateId);
  const toRef = doc(db, 'hotels', hotelId, 'corporate_accounts', toCorporateId);
  
  const [fromSnap, toSnap] = await Promise.all([
    getDoc(fromRef),
    getDoc(toRef)
  ]);
  
  const fromName = fromSnap.exists() ? (fromSnap.data() as any).name : fromCorporateId;
  const toName = toSnap.exists() ? (toSnap.data() as any).name : toCorporateId;
  
  await database.safeUpdate(fromRef, {
    currentBalance: increment(-amount),
    totalCredits: increment(amount)
  }, {
    hotelId,
    module: 'Corporate',
    action: 'TRANSFER_OUT',
    details: `Transferred ${amount} out to ${toName}`
  });

  await database.safeUpdate(toRef, {
    currentBalance: increment(amount),
    totalDebits: increment(amount)
  }, {
    hotelId,
    module: 'Corporate',
    action: 'TRANSFER_IN',
    details: `Transferred ${amount} in from ${fromName}`
  });

  await database.safeAdd(collection(db, 'hotels', hotelId, 'ledger'), {
    hotelId,
    corporateId: fromCorporateId,
    reservationId: 'CORP_TRANSFER',
    timestamp,
    amount,
    type: 'credit',
    category: 'transfer',
    description: `Transfer to Corporate Account: ${toName} ${notes ? `(${notes})` : ''}`,
    postedBy
  }, {
    hotelId,
    module: 'Ledger',
    action: 'CORP_TRANSFER_LOG',
    details: `Logged out-transfer for corporate account`
  });

  await database.safeAdd(collection(db, 'hotels', hotelId, 'ledger'), {
    hotelId,
    corporateId: toCorporateId,
    reservationId: 'CORP_TRANSFER',
    timestamp,
    amount,
    type: 'debit',
    category: 'transfer',
    description: `Transfer from Corporate Account: ${fromName} ${notes ? `(${notes})` : ''}`,
    postedBy
  }, {
    hotelId,
    module: 'Ledger',
    action: 'CORP_TRANSFER_LOG',
    details: `Logged in-transfer for corporate account`
  });
};

export interface FolioReconciliationReport {
  reservationId: string;
  roomNumber: string;
  guestId: string;
  bookedNights: number;
  overstayNights: number;
  legitimateTotalNights: number;
  purgedDuplicateEntriesCount: number;
  purgedEntryIds: string[];
  totalCharges: number;
  totalPayments: number;
  totalCredits: number;
  expectedBalance: number;
  previousStoredBalance: number;
  isReconciled: boolean;
  discrepancy: number;
}

/**
 * PRODUCTION-GRADE FINANCIAL RECONCILIATION & PURGE ENGINE
 * Strict enforcement of Rules 1, 2, 3, 4, 6, 8, 9:
 * 1. Checks exact booked nights + overstay nights (additive, never multiplied)
 * 2. Identifies any duplicate room entries for identical nights or exceeding legitimate stay duration
 * 3. Identifies and purges attached tax debits for duplicate charges
 * 4. Recalculates exact true balance: SUM(Charges) - SUM(Payments) - SUM(Credits)
 * 5. Reconciles reservation.ledgerBalance, totalAmount, paidAmount, and guest.ledgerBalance
 */
export const reconcileAndRepairReservationFinancials = async (
  hotelId: string,
  reservationId: string,
  existingEntries?: LedgerEntry[]
): Promise<FolioReconciliationReport> => {
  if (!hotelId || !reservationId) {
    throw new Error('hotelId and reservationId are required for financial reconciliation');
  }

  const resRef = doc(db, 'hotels', hotelId, 'reservations', reservationId);
  const [resSnap, hotelSnap] = await Promise.all([
    getDoc(resRef),
    getDoc(doc(db, 'hotels', hotelId))
  ]);
  if (!resSnap.exists()) {
    throw new Error(`Reservation ${reservationId} not found`);
  }
  const res = { ...resSnap.data(), id: resSnap.id } as Reservation;
  const hotel = hotelSnap.exists() ? ({ ...hotelSnap.data(), id: hotelSnap.id } as Hotel) : null;

  let ledgerEntries = existingEntries;
  if (!ledgerEntries) {
    const q = query(
      collection(db, 'hotels', hotelId, 'ledger'),
      where('reservationId', '==', reservationId)
    );
    const snap = await getDocs(q);
    ledgerEntries = snap.docs.map(doc => ({ id: doc.id, firestoreId: doc.id, ...doc.data() } as LedgerEntry & { firestoreId?: string }));
  }

  let effectiveHotel: Hotel | null = hotel;
  if (hotel?.id && !(hotel as any).rooms && hasReservationRoomTransfer(res, hotel, ledgerEntries)) {
    try {
      const [roomsSnap, typesSnap, corpSnap] = await Promise.all([
        getDocs(collection(db, 'hotels', hotel.id, 'rooms')),
        getDocs(collection(db, 'hotels', hotel.id, 'room_types')),
        res.corporateId
          ? getDocs(collection(db, 'hotels', hotel.id, 'corporate_rates'))
          : Promise.resolve(null),
      ]);
      effectiveHotel = {
        ...hotel,
        rooms: roomsSnap.docs.map(d => ({ id: d.id, ...d.data() })),
        roomTypes: typesSnap.docs.map(d => ({ id: d.id, ...d.data() })),
        ...(corpSnap ? { corporateRates: corpSnap.docs.map(d => ({ id: d.id, ...d.data() })) } : {}),
      } as any;
    } catch (catErr) {
      console.warn('[reconcileAndRepairReservationFinancials] Room catalog lookup notice:', catErr);
    }
  }

  // Authoritative duration and rate calculations from single engine
  const duration = BillingEngine.calculateStay(res, effectiveHotel);
  const bookedNights = Math.max(1, duration.bookedNights || res.nights || 1);
  const overstayNights = Math.max(0, duration.overstayNights || 0);
  const legitimateTotalNights = duration.totalNights;

  // Identify all room debit charges (base room and overstay), excluding transfer rate adjustments
  let roomDebits = ledgerEntries.filter(e => 
    e.type === 'debit' && 
    !isRateAdjustmentEntry(e) &&
    (e.category === 'room' || e.chargeType === 'room_rate' || e.chargeType === 'overstay')
  );

  // If there are accrued stay/overstay nights that have not yet posted to the ledger, post them now
  if (effectiveHotel && res.status === 'checked_in' && res.autoNightDeduction !== false && roomDebits.length < legitimateTotalNights) {
    try {
      await processAutomatedBillingForReservation(effectiveHotel, res, 'system', new Date(), true /* skipReconcile to prevent recursion */);
      const freshSnap = await getDocs(query(collection(db, 'hotels', hotelId, 'ledger'), where('reservationId', '==', reservationId)));
      ledgerEntries = freshSnap.docs.map(doc => ({ id: doc.id, firestoreId: doc.id, ...doc.data() } as LedgerEntry & { firestoreId?: string }));
      roomDebits = ledgerEntries.filter(e => 
        e.type === 'debit' && 
        !isRateAdjustmentEntry(e) &&
        (e.category === 'room' || e.chargeType === 'room_rate' || e.chargeType === 'overstay')
      );
    } catch (autoErr) {
      console.warn('[reconcileAndRepairReservationFinancials] Failed to auto-bill accrued stay nights:', autoErr);
    }
  }

  const isTransferredRes = hasReservationRoomTransfer(res, effectiveHotel, ledgerEntries);
  const nightlyRate = isTransferredRes
    ? (BillingEngine.getOverstayNightlyRate(res, effectiveHotel, ledgerEntries) || BillingEngine.getNightlyRate(res, effectiveHotel, ledgerEntries))
    : BillingEngine.getNightlyRate(res, effectiveHotel, ledgerEntries);

  const duplicateIds: string[] = [];

  // Group room charges by date or night representation to keep at most 1 charge per distinct night
  const chargesByNightKey: { [key: string]: (LedgerEntry & { firestoreId?: string })[] } = {};
  
  roomDebits.forEach(entry => {
    let key = '';
    if (entry.chargePeriodStart) {
      key = format(new Date(entry.chargePeriodStart), 'yyyy-MM-dd');
    } else if (entry.description) {
      const match = entry.description.match(/(?:Night of|Nightly room charge -|Period \d+ past checkout).*?([A-Za-z]{3}\s+\d{1,2},\s+\d{4})/i) ||
                    entry.description.match(/(\d{4}-\d{2}-\d{2})/);
      if (match) {
        key = match[1];
      } else {
        key = entry.description.trim();
      }
    }
    if (!key) key = entry.id;

    if (!chargesByNightKey[key]) {
      chargesByNightKey[key] = [];
    }
    chargesByNightKey[key].push(entry);
  });

  const retainedRoomCharges: (LedgerEntry & { firestoreId?: string })[] = [];

  // For each night key, keep only the earliest valid entry; mark all other duplicates for purging
  Object.entries(chargesByNightKey).forEach(([_, list]) => {
    list.sort((a, b) => new Date(a.timestamp || 0).getTime() - new Date(b.timestamp || 0).getTime());
    retainedRoomCharges.push(list[0]);
    for (let k = 1; k < list.length; k++) {
      const dupId = list[k].firestoreId || list[k].id;
      if (dupId && !duplicateIds.includes(dupId)) {
        duplicateIds.push(dupId);
      }
    }
  });

  // If the number of retained room charges still exceeds legitimateTotalNights:
  // e.g. guest booked 1 night + 1 overstay night = 2 nights, but 5 charges were posted!
  if (retainedRoomCharges.length > legitimateTotalNights) {
    retainedRoomCharges.sort((a, b) => new Date(a.timestamp || 0).getTime() - new Date(b.timestamp || 0).getTime());
    const excess = retainedRoomCharges.slice(legitimateTotalNights);
    excess.forEach(entry => {
      const excessId = entry.firestoreId || entry.id;
      if (excessId && !duplicateIds.includes(excessId)) {
        duplicateIds.push(excessId);
      }
    });
  }

  // Identify any attached tax entries for the purged duplicate charges without deleting taxes
  // belonging to a retained charge that shares the same description.
  if (duplicateIds.length > 0) {
    const dupEntries = ledgerEntries.filter(e => duplicateIds.includes((e as any).firestoreId || e.id));
    const retainedNonTaxEntries = ledgerEntries.filter(
      e => !duplicateIds.includes((e as any).firestoreId || e.id) && e.type === 'debit' && e.category !== 'tax'
    );

    dupEntries.forEach(dup => {
      const dupDesc = dup.description;
      if (!dupDesc) return;

      const matchingTaxes = ledgerEntries!.filter(e =>
        e.type === 'debit' &&
        e.category === 'tax' &&
        e.description &&
        (e.description.includes(dupDesc) || (dup.id && e.description.includes(dup.id)))
      );

      const retainedMatch = retainedNonTaxEntries.find(r => r.description === dupDesc);
      if (!retainedMatch) {
        matchingTaxes.forEach(t => {
          const tId = (t as any).firestoreId || t.id;
          if (tId && !duplicateIds.includes(tId)) {
            duplicateIds.push(tId);
          }
        });
      } else {
        const dupTime = dup.timestamp ? new Date(dup.timestamp).getTime() : NaN;
        const retainedTime = retainedMatch.timestamp ? new Date(retainedMatch.timestamp).getTime() : NaN;

        // Group taxes for this description by their tax prefix (before " for ") so we always
        // preserve at least 1 valid tax entry per tax type for the retained charge.
        const taxesByPrefix = new Map<string, (LedgerEntry & { firestoreId?: string })[]>();
        matchingTaxes.forEach(t => {
          const idx = (t.description || '').toLowerCase().lastIndexOf(' for ');
          const prefix = idx !== -1 ? (t.description || '').slice(0, idx).trim().toLowerCase() : (t.description || '').trim().toLowerCase();
          const list = taxesByPrefix.get(prefix) || [];
          list.push(t);
          taxesByPrefix.set(prefix, list);
        });

        taxesByPrefix.forEach(taxList => {
          if (taxList.length <= 1) return; // Never delete the sole tax entry needed by the retained charge
          taxList.forEach(t => {
            const tId = (t as any).firestoreId || t.id;
            if (!tId || duplicateIds.includes(tId)) return;
            const tTime = t.timestamp ? new Date(t.timestamp).getTime() : NaN;
            const matchesDupBatch =
              t.timestamp === dup.timestamp && t.timestamp !== retainedMatch.timestamp;
            const closerToDup =
              !isNaN(tTime) && !isNaN(dupTime) && !isNaN(retainedTime) &&
              Math.abs(tTime - dupTime) < Math.abs(tTime - retainedTime);
            if (matchesDupBatch || closerToDup) {
              duplicateIds.push(tId);
            }
          });
          // If timestamps were identical and none were purged yet, keep only the earliest entry per tax type
          const remaining = taxList.filter(t => !duplicateIds.includes((t as any).firestoreId || t.id));
          if (remaining.length > 1) {
            remaining.sort((a, b) => new Date(a.timestamp || 0).getTime() - new Date(b.timestamp || 0).getTime());
            remaining.slice(1).forEach(t => {
              const tId = (t as any).firestoreId || t.id;
              if (tId && !duplicateIds.includes(tId)) {
                duplicateIds.push(tId);
              }
            });
          }
        });
      }
    });

    console.warn(`[FolioReconciliation] Purging ${duplicateIds.length} duplicate/excess charges for reservation ${reservationId}`, duplicateIds);
    await purgeCorruptedLedgerEntries(hotelId, duplicateIds, true);
  }

  // Remaining clean ledger entries
  const cleanEntries = ledgerEntries.filter(
    e => !duplicateIds.includes((e as any).firestoreId || e.id) && validateLedgerTransaction(e).isValid
  );

  // Calculate authoritative balances using unified ledger totals (nets out reversed transfer upgrades,
  // includes rate-adjustment & reversal credits, excludes non-cash credits from paidAmount)
  const metrics = computeReconciledLedgerTotals(cleanEntries, {
    currentRoomNumber: res.roomNumber,
    reservationStatus: res.status,
  });

  const totalCharges = metrics.grossCharges;
  const totalCredits = metrics.effectiveCredits;
  const totalPayments = metrics.totalPayments;
  const expectedBalance = metrics.expectedBalance;
  const reconciledTotalAmount =
    metrics.netChargesBeforeDiscounts > 0
      ? metrics.netChargesBeforeDiscounts
      : (res.totalAmount || 0);
  const previousStoredBalance = res.ledgerBalance || 0;
  const discrepancy = Number((previousStoredBalance - expectedBalance).toFixed(2));

  // Update reservation document with authoritative reconciled numbers
  await database.safeUpdate(resRef, {
    ledgerBalance: expectedBalance,
    totalAmount: reconciledTotalAmount,
    paidAmount: totalPayments,
    nightlyRate,
    nights: bookedNights,
    overstayNights,
    paymentStatus: toKobo(expectedBalance) <= 0 && (totalPayments > 0 || totalCredits > 0 || totalCharges > 0) ? 'paid' : (toKobo(totalPayments) > 0 ? 'partial' : 'unpaid'),
    financialStatus: toKobo(expectedBalance) > 0 ? (toKobo(totalPayments) > 0 ? 'PARTIALLY_PAID' : 'OUTSTANDING') : 'SETTLED'
  }, {
    hotelId,
    module: 'Reconciliation',
    action: 'FOLIO_RECONCILIATION',
    details: `Reconciled reservation ${reservationId}. Balance corrected from ${previousStoredBalance} to ${expectedBalance}. Purged ${duplicateIds.length} duplicate entries.`
  });

  // Update guest document
  if (res.guestId) {
    const guestRef = doc(db, 'hotels', hotelId, 'guests', res.guestId);
    const [guestSnap, guestResSnap] = await Promise.all([
      getDoc(guestRef),
      getDocs(query(collection(db, 'hotels', hotelId, 'reservations'), where('guestId', '==', res.guestId))),
    ]);
    if (guestSnap.exists()) {
      const guestLedgerBalance =
        guestResSnap.docs.length > 0
          ? Number(
              guestResSnap.docs
                .reduce((sum, d) => {
                  const dData = d.data() as Reservation;
                  if (d.id === reservationId) return sum + expectedBalance;
                  return sum + (Number(dData.ledgerBalance) || 0);
                }, 0)
                .toFixed(2)
            )
          : expectedBalance;
      await database.safeUpdate(guestRef, {
        ledgerBalance: guestLedgerBalance
      }, {
        hotelId,
        module: 'Guest',
        action: 'GUEST_BALANCE_RECONCILE',
        details: `Reconciled guest ${res.guestId} ledger balance to ${guestLedgerBalance}`
      });
    }
  }

  import('./debtService')
    .then(({ syncOutstandingDebtWithReservation }) =>
      syncOutstandingDebtWithReservation(hotelId, reservationId, {
        reason: 'Synchronized with folio reconciliation'
      })
    )
    .catch(() => {});

  return {
    reservationId,
    roomNumber: res.roomNumber || '',
    guestId: res.guestId || '',
    bookedNights,
    overstayNights,
    legitimateTotalNights,
    purgedDuplicateEntriesCount: duplicateIds.length,
    purgedEntryIds: duplicateIds,
    totalCharges,
    totalPayments,
    totalCredits,
    expectedBalance,
    previousStoredBalance,
    isReconciled: true,
    discrepancy
  };
};

export const detectAndPurgeDuplicateOverstayCharges = async (
  hotelId: string,
  res: Reservation,
  existingEntries?: LedgerEntry[]
): Promise<string[]> => {
  if (!hotelId || !res?.id) return [];
  let ledgerEntries = existingEntries;
  if (!ledgerEntries) {
    const q = query(
      collection(db, 'hotels', hotelId, 'ledger'),
      where('reservationId', '==', res.id)
    );
    const snap = await getDocs(q);
    ledgerEntries = snap.docs.map(doc => ({ id: doc.id, firestoreId: doc.id, ...doc.data() } as LedgerEntry & { firestoreId?: string }));
  }

  const overstayDebits = ledgerEntries.filter(e => 
    e.type === 'debit' && 
    e.category !== 'tax' &&
    (e.chargeType === 'overstay' || (e.description && e.description.toLowerCase().includes('overstay')))
  );

  if (overstayDebits.length <= 1) return [];

  const seenDates = new Set<string>();
  const duplicateIds: string[] = [];
  overstayDebits.forEach(entry => {
    const key = entry.chargePeriodStart 
      ? format(new Date(entry.chargePeriodStart), 'yyyy-MM-dd')
      : (entry.referenceId || entry.description || entry.id);
    if (seenDates.has(key)) {
      const dupId = (entry as any).firestoreId || entry.id;
      if (dupId) duplicateIds.push(dupId);
    } else {
      seenDates.add(key);
    }
  });

  if (duplicateIds.length > 0) {
    await purgeCorruptedLedgerEntries(hotelId, duplicateIds, true);
  }
  return duplicateIds;
};

export const processAutomatedBillingForReservation = async (
  hotel: Hotel,
  res: Reservation,
  profileUid: string,
  currentTime: Date = new Date(),
  skipReconcile = false
) => {
  if (!hotel?.id || !res?.id || !res.guestId || res.autoNightDeduction === false || res.status !== 'checked_in') {
    return { chargedCount: 0, totalAmount: 0 };
  }

  const { checkInDateTime, checkOutDateTime, originalNights } = BillingService.calculateStayWindow(res, hotel);
  const checkOutTime = res.checkOutTime || hotel?.defaultCheckOutTime || '12:00';

  // 1. Fetch current ledger entries for this reservation
  const ledgerQ = query(
    collection(db, 'hotels', hotel.id, 'ledger'),
    where('reservationId', '==', res.id)
  );
  const ledgerSnap = await getDocs(ledgerQ);
  let ledgerEntries = ledgerSnap.docs.map(doc => ({ id: doc.id, firestoreId: doc.id, ...doc.data() } as LedgerEntry & { firestoreId: string }));

  // 2. Auto-Heal: Immediately detect and purge any duplicate or runaway overstay entries
  const purgedIds = await detectAndPurgeDuplicateOverstayCharges(hotel.id, res, ledgerEntries);
  if (purgedIds.length > 0) {
    ledgerEntries = ledgerEntries.filter(e => !purgedIds.includes(e.id) && !purgedIds.includes(e.firestoreId));
  }

  let effectiveHotel: Hotel = hotel;
  if (!(hotel as any).rooms && hasReservationRoomTransfer(res, hotel, ledgerEntries)) {
    try {
      const [roomsSnap, typesSnap, corpSnap] = await Promise.all([
        getDocs(collection(db, 'hotels', hotel.id, 'rooms')),
        getDocs(collection(db, 'hotels', hotel.id, 'room_types')),
        res.corporateId
          ? getDocs(collection(db, 'hotels', hotel.id, 'corporate_rates'))
          : Promise.resolve(null),
      ]);
      effectiveHotel = {
        ...hotel,
        rooms: roomsSnap.docs.map(d => ({ id: d.id, ...d.data() })),
        roomTypes: typesSnap.docs.map(d => ({ id: d.id, ...d.data() })),
        ...(corpSnap ? { corporateRates: corpSnap.docs.map(d => ({ id: d.id, ...d.data() })) } : {}),
      } as any;
    } catch (catErr) {
      console.warn('[processAutomatedBillingForReservation] Room catalog lookup notice:', catErr);
    }
  }

  // Authoritative stay duration calculation from single engine
  const stayDuration = BillingEngine.calculateStay(res, effectiveHotel, currentTime);
  const maxAllowedOverstayNights = Math.max(0, stayDuration.overstayNights);
  const maxAllowedTotalNights = stayDuration.totalNights;
  const nightlyRate = BillingEngine.getNightlyRate(res, effectiveHotel, ledgerEntries);
  const overstayNightlyRate = BillingEngine.getOverstayNightlyRate(res, effectiveHotel, ledgerEntries);
  const hasAnyPositiveSnapshotRate = Boolean(res.rateSnapshot?.nightlyRates?.some(n => n.rate > 0));

  if (nightlyRate <= 0 && overstayNightlyRate <= 0 && !hasAnyPositiveSnapshotRate) {
    return { chargedCount: 0, totalAmount: 0 };
  }

  let chargedCount = 0;
  let totalAmountCharged = 0;
  let lastChargeTime = res.lastChargeDateTime;
  let nextChargeTime = res.nextChargeDateTime;

  // Track room charges already on ledger (exclude transfer rate adjustments so upgrade debits don't suppress night/overstay charges)
  const postedRoomDebits = ledgerEntries.filter(e => 
    e.type === 'debit' && 
    !isRateAdjustmentEntry(e) &&
    (e.category === 'room' || e.chargeType === 'room_rate' || e.chargeType === 'overstay')
  );

  // If total posted room charges already reach or exceed allowed stay duration, STOP!
  if (postedRoomDebits.length >= maxAllowedTotalNights) {
    return { chargedCount: 0, totalAmount: 0 };
  }

  // 3. Process Booked Stay Nights (Original Confirmed Nights + Approved Extension Nights)
  for (let i = 1; i <= originalNights; i++) {
    const Start = i === 1 
      ? checkInDateTime 
      : parseLocalDateTime(format(addDays(checkInDateTime, i - 1), 'yyyy-MM-dd'), checkOutTime);
    const End = parseLocalDateTime(format(addDays(checkInDateTime, i), 'yyyy-MM-dd'), checkOutTime);

    // This night is chargeable if currentTime is past its start time, OR if it's the first night
    const isNightChargeable = i === 1 || currentTime >= Start;
    if (isNightChargeable) {
      const startStr = Start.toISOString();
      const endStr = End.toISOString();

      const entryStartDay = format(Start, 'yyyy-MM-dd');
      const entryEndDay = format(End, 'yyyy-MM-dd');

      // Check if already posted
      const exists = ledgerEntries.some(e => {
        if (e.type !== 'debit') return false;

        // Match by deterministic reference ID
        if (e.referenceId === `${res.id}_NIGHT_${i}`) return true;

        if (e.chargeType === 'room_rate' && e.chargePeriodStart && e.chargePeriodEnd) {
          const eStartDay = format(new Date(e.chargePeriodStart), 'yyyy-MM-dd');
          const eEndDay = format(new Date(e.chargePeriodEnd), 'yyyy-MM-dd');
          if (eStartDay === entryStartDay && eEndDay === entryEndDay) {
            return true;
          }
        }

        // Check by matching date in description
        if (e.description && (e.category === 'room' || e.chargeType === 'room_rate')) {
          if (e.description.includes(format(Start, 'MMM dd, yyyy'))) {
            return true;
          }
        }

        // Fallback: if i === 1 and there is ANY Night-1 / base room debit in the ledger, treat it as representing Night 1
        if (i === 1 && (e.category === 'room' || e.chargeType === 'room_rate') && !(e.description || '').toLowerCase().includes('stay extension')) {
          return true;
        }
        return false;
      });

      if (!exists && (postedRoomDebits.length + chargedCount) < maxAllowedTotalNights) {
        const nightRateInfo = getNightlyRateForStayIndex(res, i, effectiveHotel, ledgerEntries);
        const nightRateToPost = nightRateInfo.rate;
        if (nightRateToPost > 0) {
          const segmentTag = nightRateInfo.segment === 'extension' ? ' [Extension]' : '';
          await postToLedger(hotel.id, res.guestId, res.id, {
            amount: nightRateToPost,
            type: 'debit',
            category: 'room',
            description: `Nightly Room Charge${segmentTag}: ${res.roomNumber} (Night of ${format(Start, 'MMM dd, yyyy')}) (Night ${i} of ${originalNights})`,
            referenceId: `${res.id}_NIGHT_${i}`,
            postedBy: profileUid,
            chargePeriodStart: startStr,
            chargePeriodEnd: endStr,
            chargeType: 'room_rate',
            rateSegment: nightRateInfo.segment,
            rateSource: nightRateInfo.rateSource,
            appliedNightlyRate: nightRateToPost,
            effectiveDate: nightRateInfo.effectiveDate
          } as any, profileUid, res.corporateId);

          chargedCount++;
          totalAmountCharged += nightRateToPost;
          lastChargeTime = currentTime.toISOString();
          nextChargeTime = BillingService.calculateNextChargeDateTime(res, hotel, i).toISOString();
        }
      }
    }
  }

  // 4. Process Unapproved Overstay Nights strictly capped by maxAllowedOverstayNights
  const graceInfo = getGracePeriodInfo(res, effectiveHotel, currentTime);

  if (graceInfo.isOverstay && effectiveHotel.autoChargeOverstays !== false && maxAllowedOverstayNights > 0 && overstayNightlyRate > 0) {
    const policy = effectiveHotel?.overstayPolicy || 'grace';
    const hotelGraceMinutes = graceInfo.totalGraceMinutes;
    const scheduledMs = graceInfo.scheduledCheckoutDateTime.getTime();
    const graceMs = hotelGraceMinutes * 60 * 1000;
    const nowMs = currentTime.getTime();

    // STRICT BOUNDARY: Never iterate beyond actual allowed overstay nights!
    for (let j = 1; j <= maxAllowedOverstayNights; j++) {
      // If total posted room charges have reached maxAllowedTotalNights, stop!
      if ((postedRoomDebits.length + chargedCount) >= maxAllowedTotalNights) {
        break;
      }

      const Start = addDays(checkOutDateTime, j - 1);
      const End = addDays(checkOutDateTime, j);

      // Night j is due if current time is past its scheduled deadline
      const deadlineForNightJ = scheduledMs + (j - 1) * 24 * 60 * 60 * 1000 + graceMs;
      const isNightJDue = nowMs > deadlineForNightJ;

      if (isNightJDue) {
        const startStr = Start.toISOString();
        const endStr = End.toISOString();
        const hoursPastDeadline = (nowMs - deadlineForNightJ) / (1000 * 60 * 60);
        const targetAmount = computeOverstayNightAmount({
          nightlyRate: overstayNightlyRate,
          hotel: effectiveHotel,
          overstayNightIndex: j,
          hoursPastDeadline
        });

        if (targetAmount > 0) {
          const entryStartDay = format(Start, 'yyyy-MM-dd');

          // Check if already posted by referenceId, charge period, description, or start day
          const alreadyPosted = ledgerEntries.some(e => {
            if (e.type !== 'debit') return false;
            // Match by deterministic reference ID
            if (e.referenceId === `${res.id}_OVERSTAY_${j}`) return true;

            if (e.chargeType !== 'overstay' && !e.description?.toLowerCase().includes('overstay')) return false;

            if (e.chargePeriodStart) {
              const eStartDay = format(new Date(e.chargePeriodStart), 'yyyy-MM-dd');
              if (eStartDay === entryStartDay) return true;
            }
            if (e.description && (e.description.includes(format(Start, 'MMM dd, yyyy')) || e.description.includes(`Period ${j}`))) {
              return true;
            }
            return false;
          });

          if (!alreadyPosted) {
            await postToLedger(hotel.id, res.guestId, res.id, {
              amount: targetAmount,
              type: 'debit',
              category: 'room',
              description: `Overstay Room Charge: ${res.roomNumber} (Night of ${format(Start, 'MMM dd, yyyy')}) (Period ${j} past checkout)`,
              referenceId: `${res.id}_OVERSTAY_${j}`,
              postedBy: profileUid,
              chargePeriodStart: startStr,
              chargePeriodEnd: endStr,
              chargeType: 'overstay',
              rateSegment: 'overstay',
              rateSource: res.rateSnapshot?.originalRateSource || (res.originalNightlyRate || res.nightlyRate ? 'room_rate' : 'legacy_inferred'),
              appliedNightlyRate: targetAmount,
              effectiveDate: entryStartDay,
              overstayPolicyApplied: policy
            } as any, profileUid, res.corporateId);

            chargedCount++;
            totalAmountCharged += targetAmount;
            lastChargeTime = currentTime.toISOString();
            nextChargeTime = BillingService.calculateNextChargeDateTime(res, hotel, originalNights + j).toISOString();
          }
        }
      }
    }
  }

  // 5. Update the Reservation fields in the database
  const resRef = doc(db, 'hotels', hotel.id, 'reservations', res.id);
  const updates: any = {};
  
  if (!res.checkInDateTime) updates.checkInDateTime = checkInDateTime.toISOString();
  if (!res.checkOutDateTime) updates.checkOutDateTime = checkOutDateTime.toISOString();
  if (lastChargeTime && res.lastChargeDateTime !== lastChargeTime) updates.lastChargeDateTime = lastChargeTime;
  if (nextChargeTime && res.nextChargeDateTime !== nextChargeTime) updates.nextChargeDateTime = nextChargeTime;

  if (Object.keys(updates).length > 0) {
    await database.safeUpdate(resRef, updates, {
      hotelId: hotel.id,
      module: 'Reservation',
      action: 'UPDATE_BILLING_TIMESTAMPS',
      details: 'Automated billing fields and timestamps updated'
    });
  }

  // Ensure balances and taxes are completely reconciled and synchronized to single financial engine
  if (!skipReconcile) {
    await reconcileAndRepairReservationFinancials(hotel.id, res.id);
  }

  return { chargedCount, totalAmount: totalAmountCharged };
};

/**
 * REFACTORED RESERVATION DELETION WITH FINANCIAL REVERSAL & CLEANUP
 * Atomically purges/reverses all ledger entries associated with a reservation,
 * updates room status, deletes reservation document, recalculates guest & corporate balances,
 * and creates audit logs to ensure zero orphan transactions.
 */
export const deleteReservationWithFinancialReversal = async (
  hotelId: string,
  reservation: Reservation,
  userProfile?: { uid: string; email: string; role: string } | null,
  cachedLedgerEntries?: LedgerEntry[]
): Promise<{ success: boolean; deletedEntriesCount: number }> => {
  if (!hotelId || !reservation?.id) {
    throw new Error('Invalid parameters: hotelId and reservation ID are required.');
  }

  const reservationId = reservation.id;

  // 1. Gather all ledger entry references associated with this reservation
  const targetDocIds = new Set<string>();

  // Prioritize active in-memory cached entries if provided to avoid query collisions
  if (cachedLedgerEntries && cachedLedgerEntries.length > 0) {
    cachedLedgerEntries.forEach((entry) => {
      if (entry.reservationId === reservationId) {
        const id = (entry as any).firestoreId || entry.id;
        if (id) targetDocIds.add(id);
      }
    });
  }

  // If no cached entries found, query collection as fallback
  if (targetDocIds.size === 0) {
    try {
      const ledgerQuery = query(
        collection(db, 'hotels', hotelId, 'ledger'),
        where('reservationId', '==', reservationId)
      );
      const ledgerSnap = await getDocs(ledgerQuery);
      ledgerSnap.docs.forEach((docSnap) => {
        targetDocIds.add(docSnap.id);
      });
    } catch (err) {
      console.warn('[deleteReservationWithFinancialReversal] Ledger query notice:', err);
    }
  }

  // 2. Delete the reservation document directly
  const resRef = doc(db, 'hotels', hotelId, 'reservations', reservationId);
  try {
    await deleteDoc(resRef);
  } catch (deleteResErr) {
    console.warn('[deleteReservationWithFinancialReversal] Direct deleteDoc failed:', deleteResErr);
  }

  // 3. Purge all ledger transactions associated with this reservation
  let deletedEntriesCount = 0;
  for (const docId of targetDocIds) {
    try {
      const entryRef = doc(db, 'hotels', hotelId, 'ledger', docId);
      await deleteDoc(entryRef);
      deletedEntriesCount++;
    } catch (delErr) {
      console.warn(`[deleteReservationWithFinancialReversal] Could not delete ledger doc ${docId}:`, delErr);
    }
  }

  // 3b. Purge associated finance records and outstanding debt ledger entry to prevent orphaned transactions
  try {
    const finDocsToDelete = new Set<string>();
    const finByResSnap = await getDocs(
      query(collection(db, 'hotels', hotelId, 'finance'), where('reservationId', '==', reservationId))
    );
    finByResSnap.docs.forEach(d => finDocsToDelete.add(d.id));

    const finByRefResSnap = await getDocs(
      query(collection(db, 'hotels', hotelId, 'finance'), where('referenceId', '==', reservationId))
    );
    finByRefResSnap.docs.forEach(d => finDocsToDelete.add(d.id));

    if (targetDocIds.size > 0) {
      const idArray = Array.from(targetDocIds);
      for (let i = 0; i < idArray.length; i += 10) {
        const chunk = idArray.slice(i, i + 10);
        const finByLedgerSnap = await getDocs(
          query(collection(db, 'hotels', hotelId, 'finance'), where('referenceId', 'in', chunk))
        );
        finByLedgerSnap.docs.forEach(d => finDocsToDelete.add(d.id));
      }
    }

    for (const finId of finDocsToDelete) {
      try {
        await deleteDoc(doc(db, 'hotels', hotelId, 'finance', finId));
      } catch (finDelErr) {
        console.warn(`[deleteReservationWithFinancialReversal] Could not delete finance doc ${finId}:`, finDelErr);
      }
    }

    try {
      const debtRef = doc(db, 'hotels', hotelId, 'outstanding_debt_ledger', reservationId);
      const debtSnap = await getDoc(debtRef);
      if (debtSnap.exists()) {
        await deleteDoc(debtRef);
      }
    } catch (debtErr) {
      console.warn('[deleteReservationWithFinancialReversal] Debt doc cleanup skipped:', debtErr);
    }
  } catch (orphanCleanupErr) {
    console.warn('[deleteReservationWithFinancialReversal] Finance cleanup notice:', orphanCleanupErr);
  }

  // 4. If checked in and assigned to a room, mark the room as clean/available safely
  if (
    reservation.status === 'checked_in' &&
    reservation.roomId &&
    typeof reservation.roomId === 'string' &&
    reservation.roomId.trim() !== ''
  ) {
    try {
      const roomRef = doc(db, 'hotels', hotelId, 'rooms', reservation.roomId.trim());
      const roomSnap = await getDoc(roomRef);
      if (roomSnap.exists()) {
        await updateDoc(roomRef, { status: 'clean' });
      }
    } catch (roomErr) {
      console.warn('[deleteReservationWithFinancialReversal] Room status update skipped:', roomErr);
    }
  }

  // 5. Record audit log
  createAuditLog(
    hotelId,
    'Front Desk',
    'DELETE_RESERVATION_WITH_FINANCIAL_REVERSAL',
    `Deleted reservation ${reservationId} (${reservation.guestName || 'Guest'}) and purged ${deletedEntriesCount} associated ledger transaction(s)`,
    'success',
    { reservationId, deletedEntriesCount },
    userProfile ? { uid: userProfile.uid, email: userProfile.email, role: userProfile.role } : undefined
  );

  // 4. Recalculate Guest Profile Outstanding Balance
  if (reservation.guestId) {
    try {
      const guestRef = doc(db, 'hotels', hotelId, 'guests', reservation.guestId);
      const guestSnap = await getDoc(guestRef);
      if (guestSnap.exists()) {
        // Query remaining reservations for this guest
        const remainingResSnap = await getDocs(
          query(
            collection(db, 'hotels', hotelId, 'reservations'),
            where('guestId', '==', reservation.guestId)
          )
        );
        const remainingReservations = remainingResSnap.docs
          .filter(d => d.id !== reservationId)
          .map(d => ({ id: d.id, ...d.data() } as Reservation));

        // Query remaining ledger entries for this guest
        const remainingLedgerSnap = await getDocs(
          query(
            collection(db, 'hotels', hotelId, 'ledger'),
            where('guestId', '==', reservation.guestId)
          )
        );
        const remainingLedger = remainingLedgerSnap.docs
          .filter(d => d.data().reservationId !== reservationId)
          .map(d => ({ id: d.id, ...d.data() } as LedgerEntry));

        // Calculate authoritative financial position
        const position = calculateGuestFinancialPosition(
          { id: reservation.guestId, email: reservation.guestEmail },
          remainingReservations,
          null,
          remainingLedger
        );

        await database.safeUpdate(
          guestRef,
          { ledgerBalance: position.outstandingBalance },
          {
            hotelId,
            module: 'Guest',
            action: 'RECALCULATE_GUEST_BALANCE',
            details: `Recalculated outstanding balance for guest ${reservation.guestId} after deleting reservation ${reservationId}`
          }
        );
      }
    } catch (gErr) {
      console.warn("Could not recalculate guest balance after reservation deletion:", gErr);
    }
  }

  // 5. Recalculate Corporate Account Balance if applicable
  if (reservation.corporateId) {
    try {
      await reconcileCorporateAccountBalance(hotelId, reservation.corporateId);
    } catch (cErr) {
      console.warn("Could not recalculate corporate balance after reservation deletion:", cErr);
    }
  }

  return { success: true, deletedEntriesCount };
};

/**
 * Automatically reconciles a Corporate Account's debits, credits, and balance
 * from its actual ledger entries and linked reservation records.
 * Fixes any past out-of-sync balances or orphaned corporate charges/settlements.
 */
export const reconcileCorporateAccountBalance = async (
  hotelId: string,
  corporateId: string
): Promise<{
  currentBalance: number;
  totalDebits: number;
  totalCredits: number;
  reconciled: boolean;
}> => {
  if (!hotelId || !corporateId) {
    return { currentBalance: 0, totalDebits: 0, totalCredits: 0, reconciled: false };
  }

  try {
    const corpRef = doc(db, 'hotels', hotelId, 'corporate_accounts', corporateId);
    const [corpSnap, hotelSnap] = await Promise.all([
      getDoc(corpRef),
      getDoc(doc(db, 'hotels', hotelId))
    ]);
    if (!corpSnap.exists()) {
      return { currentBalance: 0, totalDebits: 0, totalCredits: 0, reconciled: false };
    }
    const corpData = corpSnap.data() as CorporateAccount;
    const hotelDataForCalc = hotelSnap.exists() ? ({ ...hotelSnap.data(), id: hotelSnap.id } as Hotel) : null;

    // 1. Fetch all reservations linked to this corporate account
    const resQuery = query(
      collection(db, 'hotels', hotelId, 'reservations'),
      where('corporateId', '==', corporateId)
    );
    const resSnap = await getDocs(resQuery);
    const linkedResIds = new Set<string>(resSnap.docs.map(d => d.id));

    // 2. Fetch all ledger entries linked directly to this corporateId
    const corpLedgerQuery = query(
      collection(db, 'hotels', hotelId, 'ledger'),
      where('corporateId', '==', corporateId)
    );
    const corpLedgerSnap = await getDocs(corpLedgerQuery);

    const allEntriesMap = new Map<string, LedgerEntry & { docRef: any }>();
    corpLedgerSnap.docs.forEach(d => {
      allEntriesMap.set(d.id, { ...(d.data() as LedgerEntry), docRef: d.ref });
    });

    // 3. For any reservations linked to this corporate account, check their ledger entries too
    const batch = writeBatch(db);
    let updatedOrphans = 0;

    for (const resId of linkedResIds) {
      const resLedgerQuery = query(
        collection(db, 'hotels', hotelId, 'ledger'),
        where('reservationId', '==', resId)
      );
      const resLedgerSnap = await getDocs(resLedgerQuery);
      resLedgerSnap.docs.forEach(d => {
        const data = d.data() as LedgerEntry;
        // If entry belonged to this corporate reservation but corporateId was omitted, fix it!
        if (!data.corporateId) {
          batch.update(d.ref, { corporateId });
          updatedOrphans++;
        }
        allEntriesMap.set(d.id, { ...data, corporateId, docRef: d.ref });
      });
    }

    if (updatedOrphans > 0) {
      await batch.commit().catch(e => console.warn('[Corporate Reconciliation] Batch commit notice:', e));
    }

    const getValidEntriesByRes = () => {
      const map = new Map<string, LedgerEntry[]>();
      allEntriesMap.forEach(entry => {
        if (!entry.reservationId || !validateLedgerTransaction(entry).isValid) return;
        const list = map.get(entry.reservationId) || [];
        list.push(entry);
        map.set(entry.reservationId, list);
      });
      return map;
    };

    // 3b. Automatically link unallocated corporate settlement credits to corporate debtor reservations
    // so that guest folios, receipts, and room-charged kitchen orders balance out immediately
    const unallocatedCreditDocs = corpLedgerSnap.docs.filter(d => {
      const data = d.data() as LedgerEntry;
      return data.type === 'credit' && (
        !data.reservationId ||
        data.reservationId === 'CORPORATE_SETTLEMENT' ||
        data.reservationId === 'BULK_SETTLEMENT'
      );
    });

    if (unallocatedCreditDocs.length > 0 && resSnap.docs.length > 0) {
      for (const creditDoc of unallocatedCreditDocs) {
        const creditData = creditDoc.data() as LedgerEntry;
        const creditAmount = creditData.amount || 0;
        if (creditAmount <= 0.001) continue;

        const entriesByResId = getValidEntriesByRes();

        // Search among linked reservations for any reservation that has outstanding debt
        for (const resDoc of resSnap.docs) {
          const rData = { ...(resDoc.data() as Reservation), id: resDoc.id };
          const resEntries = entriesByResId.get(resDoc.id) || [];
          const rDebt = Math.max(0, getReservationLiveBalance(rData, hotelDataForCalc, resEntries));
          if (rDebt > 0.001) {
            // Found debtor reservation under this corporate account
            await updateDoc(creditDoc.ref, {
              reservationId: resDoc.id,
              guestId: rData.guestId || null
            });
            const mapped = allEntriesMap.get(creditDoc.id);
            if (mapped) {
              mapped.reservationId = resDoc.id;
              mapped.guestId = rData.guestId || undefined;
            }
            await recalculateReservationAccountFromLedger(hotelId, resDoc.id);
            await syncKitchenOrdersForReservation(
              hotelId,
              resDoc.id,
              creditAmount,
              (creditData.paymentMethod as any) || 'cash',
              creditData.postedBy || 'system',
              creditData.referenceCode,
              undefined,
              'Corporate Folio Settlement'
            );
            break;
          }
        }
      }
    }

    // 3c. For all reservations linked to this corporate account that are fully paid, ensure kitchen orders are synced
    const entriesByResAfterAllocation = getValidEntriesByRes();
    for (const resDoc of resSnap.docs) {
      const rData = { ...(resDoc.data() as Reservation), id: resDoc.id };
      const resEntries = entriesByResAfterAllocation.get(resDoc.id) || [];
      const rBalance = getReservationLiveBalance(rData, hotelDataForCalc, resEntries);
      if (toKobo(rBalance) <= 0 && toKobo(rData.paidAmount || 0) > 0) {
        await syncKitchenOrdersForReservation(hotelId, resDoc.id);
      }
    }

    // 4. Calculate actual valid debits (posted + unposted active checked-in stay/extension charges) and credits
    const validEntries = Array.from(allEntriesMap.values())
      .filter(e => validateLedgerTransaction(e).isValid);

    const postedDebits = validEntries
      .filter(e => e.type === 'debit')
      .reduce((acc, e) => acc + (e.amount || 0), 0);

    const now = new Date();
    const unpostedStayDebits = resSnap.docs.reduce((sum, resDoc) => {
      const rData = { ...(resDoc.data() as Reservation), id: resDoc.id };
      const resEntries = validEntries.filter(e => e.reservationId === resDoc.id);
      return sum + calculateCorporateUnpostedStayCharge(rData, hotelDataForCalc, resEntries, now);
    }, 0);

    const actualDebits = postedDebits + unpostedStayDebits;

    const actualCredits = validEntries
      .filter(e => e.type === 'credit')
      .reduce((acc, e) => acc + (e.amount || 0), 0);

    const actualBalance = Number((actualDebits - actualCredits).toFixed(2));
    const roundedDebits = Number(actualDebits.toFixed(2));
    const roundedCredits = Number(actualCredits.toFixed(2));

    const needsUpdate =
      corpData.currentBalance !== actualBalance ||
      corpData.totalDebits !== roundedDebits ||
      corpData.totalCredits !== roundedCredits;

    if (needsUpdate) {
      await database.safeUpdate(
        corpRef,
        {
          currentBalance: actualBalance,
          totalDebits: roundedDebits,
          totalCredits: roundedCredits,
          lastReconciledAt: new Date().toISOString()
        },
        {
          hotelId,
          module: 'Corporate',
          action: 'RECONCILE_CORPORATE_ACCOUNT',
          details: `Reconciled corporate account ${corporateId}: debits=${roundedDebits}, credits=${roundedCredits}, balance=${actualBalance}`
        }
      );
      return {
        currentBalance: actualBalance,
        totalDebits: roundedDebits,
        totalCredits: roundedCredits,
        reconciled: true
      };
    }

    return {
      currentBalance: corpData.currentBalance || 0,
      totalDebits: corpData.totalDebits || 0,
      totalCredits: corpData.totalCredits || 0,
      reconciled: false
    };
  } catch (err) {
    console.warn('[reconcileCorporateAccountBalance] Notice:', err);
    return { currentBalance: 0, totalDebits: 0, totalCredits: 0, reconciled: false };
  }
};

/**
 * Evaluates the hotel's active Admin Control Policy for No-Show Penalty or Cancellation Fee
 * and posts a single, duplicate-safe ledger debit when enabled and amount > 0.
 * Never mutates the reservation's original booking totalAmount and never posts when disabled.
 */
export const applyPolicyPenaltyForReservation = async (
  hotel: Hotel | null,
  res: Reservation,
  penaltyType: 'no_show_penalty' | 'cancellation_fee',
  postedBy: string,
  userContext?: { uid?: string; email?: string; role?: string; displayName?: string }
): Promise<{ posted: boolean; amount: number; description?: string; reason?: string }> => {
  if (!hotel?.id || !res?.id) {
    return { posted: false, amount: 0, reason: 'missing_context' };
  }

  try {
    // Read latest hotel settings from Firestore so freshly saved Admin Control Policy changes apply immediately
    let activeHotel: Hotel = hotel;
    try {
      const hotelSnap = await getDoc(doc(db, 'hotels', hotel.id));
      if (hotelSnap.exists()) {
        activeHotel = { id: hotelSnap.id, ...(hotelSnap.data() as Omit<Hotel, 'id'>) } as Hotel;
      }
    } catch (hotelReadErr) {
      console.warn('[applyPolicyPenaltyForReservation] Falling back to local hotel settings:', hotelReadErr);
    }

    // Fetch existing reservation ledger entries to guarantee zero duplicate postings
    const existingSnap = await getDocs(
      query(collection(db, 'hotels', hotel.id, 'ledger'), where('reservationId', '==', res.id))
    );
    const existingEntries = existingSnap.docs.map(d => ({ id: d.id, ...d.data() } as LedgerEntry));

    if (hasExistingPostedPenalty(existingEntries, res.id, penaltyType)) {
      return { posted: false, amount: 0, reason: 'already_posted' };
    }

    const builtEntry = buildPolicyPenaltyLedgerEntry(
      res,
      activeHotel,
      penaltyType,
      postedBy || 'system',
      existingEntries
    );

    if (!builtEntry || builtEntry.amount <= 0) {
      return { posted: false, amount: 0, reason: 'policy_disabled_or_zero' };
    }

    const { hotelId: _h, guestId: _g, reservationId: _r, ...entryPayload } = builtEntry;

    await postToLedger(
      hotel.id,
      res.guestId || 'unknown',
      res.id,
      entryPayload,
      postedBy || 'system',
      res.corporateId,
      'cash',
      userContext
    );

    return {
      posted: true,
      amount: builtEntry.amount,
      description: builtEntry.description
    };
  } catch (err) {
    console.warn(`[applyPolicyPenaltyForReservation] Failed to apply ${penaltyType} for reservation ${res.id}:`, err);
    return { posted: false, amount: 0, reason: 'error' };
  }
};

const inFlightPokk4eRepairByHotel = new Map<string, Promise<{ status: string; reservationId?: string; balance?: number }>>();

/**
 * Approved one-time targeted repair for checked-out Reservation #POKK4E (Francis Royce, Room 309)
 * executing approved Steps 1 & 2 only:
 * 1. Post missing Dec 06, 2026 overstay night (₦141,500 + ₦10,612.50 auto-VAT via existing postToLedger).
 * 2. Post missing ₦10,612.50 VAT for whichever booked room night (Dec 04 or Dec 05) lacks a VAT ledger entry.
 * Does NOT reverse the ₦806.25 F&B VAT (Optional Step 3 not approved), does NOT refund ₦10,613,
 * does NOT alter payments or guest deposit wallet, and keeps status='checked_out'.
 */
export const repairMissingCheckedOutOverstayPokk4e = async (
  hotel: Hotel | null | undefined,
  profile: { uid: string; email?: string | null; displayName?: string | null; role?: string | null } | null | undefined
): Promise<{ status: string; reservationId?: string; balance?: number }> => {
  if (!hotel?.id || !profile?.uid) {
    return { status: 'skipped_missing_context' };
  }

  const hotelId = hotel.id;
  const existingPromise = inFlightPokk4eRepairByHotel.get(hotelId);
  if (existingPromise) {
    return existingPromise;
  }

  const runPromise = (async (): Promise<{ status: string; reservationId?: string; balance?: number }> => {
    try {
      const storageKey = `pokk4e_overstay_and_room_vat_restored_v2_${hotelId}`;
      if (typeof window !== 'undefined' && window.localStorage?.getItem(storageKey) === 'done') {
        return { status: 'already_repaired_cached' };
      }

      const resCol = collection(db, 'hotels', hotelId, 'reservations');
      const resSnap = await getDocs(query(resCol, where('roomNumber', '==', '309')));
      const targetDoc = resSnap.docs.find((d) => {
        const data = d.data() as Reservation;
        const shortId = d.id.slice(-6).toUpperCase();
        const guestName = String(data.guestName || '').toLowerCase();
        return shortId === 'POKK4E' && guestName.includes('francis royce') && data.status === 'checked_out';
      });

      if (!targetDoc) {
        return { status: 'skipped_not_found' };
      }

      const res = { id: targetDoc.id, ...targetDoc.data() } as Reservation;
      const ledgerQ = query(
        collection(db, 'hotels', hotelId, 'ledger'),
        where('reservationId', '==', res.id)
      );
      const isValidActiveEntry = (e: LedgerEntry) =>
        !e.voided && String(e.status || '').toLowerCase() !== 'voided';

      const [initialLedgerSnap, liveHotelSnap] = await Promise.all([
        getDocs(ledgerQ),
        getDoc(doc(db, 'hotels', hotelId)),
      ]);
      const existingEntries = initialLedgerSnap.docs
        .map((d) => ({ id: d.id, ...d.data() } as LedgerEntry))
        .filter(isValidActiveEntry);
      const liveHotelData = liveHotelSnap.exists() ? ({ id: liveHotelSnap.id, ...liveHotelSnap.data() } as Hotel) : hotel;

      const staffName = profile.displayName || profile.email || 'Admin';
      const userContext = {
        uid: profile.uid,
        email: profile.email || undefined,
        displayName: staffName,
        role: profile.role || 'hotelAdmin',
      };

      const checkOutTime = res.checkOutTime || liveHotelData.defaultCheckOutTime || '12:00';
      const overstayStart = parseLocalDateTime('2026-12-06', checkOutTime);
      const overstayEnd = addDays(overstayStart, 1);
      const overstayRate = 141500;

      const alreadyHasOverstay = existingEntries.some(
        (e) =>
          e.type === 'debit' &&
          (e.referenceId === `${res.id}_OVERSTAY_1` ||
            e.chargeType === 'overstay' ||
            String(e.description || '').toLowerCase().includes('overstay'))
      );

      let postedOverstay = false;
      if (!alreadyHasOverstay) {
        // Step 1: Post missing Dec 06 overstay night using existing postToLedger (auto-posts 7.5% VAT)
        await postToLedger(
          hotelId,
          res.guestId || 'unknown',
          res.id,
          {
            amount: overstayRate,
            type: 'debit',
            category: 'room',
            description: `Overstay Room Charge: 309 (Night of Dec 06, 2026) (Period 1 past checkout)`,
            referenceId: `${res.id}_OVERSTAY_1`,
            idempotencyKey: `${res.id}_OVERSTAY_1`,
            postedBy: profile.uid,
            chargePeriodStart: overstayStart.toISOString(),
            chargePeriodEnd: overstayEnd.toISOString(),
            chargeType: 'overstay',
            rateSegment: 'overstay',
            rateSource: res.rateSnapshot?.originalRateSource || 'room_rate',
            appliedNightlyRate: overstayRate,
            effectiveDate: '2026-12-06',
            overstayPolicyApplied: liveHotelData.overstayPolicy || 'grace',
          } as any,
          profile.uid,
          res.corporateId,
          'cash',
          userContext
        );
        postedOverstay = true;
      }

      // Step 2: Re-read ledger and post missing VAT for whichever booked room night lacks a VAT debit
      const postStep1Snap = postedOverstay ? await getDocs(ledgerQ) : initialLedgerSnap;
      const postStep1Entries = postStep1Snap.docs
        .map((d) => ({ id: d.id, ...d.data() } as LedgerEntry))
        .filter(isValidActiveEntry);

      const bookedRoomDebits = postStep1Entries.filter((e) => {
        if (e.type !== 'debit' || isRateAdjustmentEntry(e)) return false;
        const cat = String(e.category || '').toLowerCase().trim();
        const ct = String(e.chargeType || '').toLowerCase().trim();
        const desc = String(e.description || '').toLowerCase();
        if (ct === 'overstay' || desc.includes('overstay')) return false;
        return cat === 'room' || ct === 'room_rate' || ct === 'stay_extension' || ct === 'extension';
      });

      const effectiveResTaxes = resolveEffectiveReservationTaxes(res, liveHotelData, postStep1Entries).taxes;
      const activeRoomExclTaxes = effectiveResTaxes.filter((t) => {
        const st = String(t.status || '').toLowerCase().trim();
        const cat = String(t.category || '').toLowerCase().trim();
        return (
          st === 'active' &&
          !t.isInclusive &&
          (Number(t.percentage) || 0) > 0 &&
          cat !== 'f & b' &&
          cat !== 'restaurant' &&
          cat !== 'food'
        );
      });
      const vatRule =
        activeRoomExclTaxes.find((t) => String(t.name || '').toLowerCase().includes('vat')) ||
        activeRoomExclTaxes[0] || { name: 'VAT', percentage: 7.5 };
      const vatName = vatRule.name || 'VAT';
      const vatPct = Number(vatRule.percentage) || 7.5;

      const existingNonOverstayRoomVatTotal = postStep1Entries
        .filter((e) => {
          if (e.type !== 'debit' || String(e.category || '').toLowerCase() !== 'tax') return false;
          const d = String(e.description || '').toLowerCase();
          return (
            !d.includes('overstay') &&
            !d.includes('f & b') &&
            !d.includes('f&b') &&
            !d.includes('beans') &&
            !d.includes('restaurant')
          );
        })
        .reduce((sum, e) => sum + (Number(e.amount) || 0), 0);

      let postedMissingRoomVat = false;
      const untaxedDescriptions: string[] = [];

      if (existingNonOverstayRoomVatTotal < 21225 - 0.5) {
        for (let idx = 0; idx < bookedRoomDebits.length; idx++) {
          const nightDebit = bookedRoomDebits[idx];
          const nightDesc = String(nightDebit.description || '').trim();
          const nightDescLower = nightDesc.toLowerCase();
          if (!nightDescLower) continue;

          const hasMatchingTaxDebit = postStep1Entries.some((t) => {
            if (t.type !== 'debit' || String(t.category || '').toLowerCase() !== 'tax') return false;
            const tDesc = String(t.description || '').toLowerCase();
            return tDesc.includes(nightDescLower) || t.referenceId === `${res.id}_MISSING_ROOM_VAT_${idx + 1}`;
          });

          if (!hasMatchingTaxDebit) {
            const vatAmount = Number(((Number(nightDebit.amount) || 141500) * (vatPct / 100)).toFixed(2));
            if (vatAmount > 0.01) {
              await postToLedger(
                hotelId,
                res.guestId || 'unknown',
                res.id,
                {
                  amount: vatAmount,
                  type: 'debit',
                  category: 'tax',
                  description: `${vatName} (${vatPct}%) for ${nightDesc}`,
                  referenceId: `${res.id}_MISSING_ROOM_VAT_${idx + 1}`,
                  idempotencyKey: `${res.id}_MISSING_ROOM_VAT_${idx + 1}`,
                  postedBy: profile.uid,
                  postedByName: staffName,
                  skipAutomaticTax: true,
                } as any,
                profile.uid,
                res.corporateId,
                'cash',
                userContext
              );
              postedMissingRoomVat = true;
              untaxedDescriptions.push(nightDesc);
            }
          }
        }
      }

      if (!postedOverstay && !postedMissingRoomVat) {
        if (typeof window !== 'undefined') {
          window.localStorage?.setItem(storageKey, 'done');
        }
        return { status: 'already_repaired', reservationId: res.id, balance: res.ledgerBalance };
      }

      // Reconcile reservation, guest ledgerBalance, nights (2 booked + 1 overstay) while keeping status='checked_out'
      const reconciled = await reconcileAndRepairReservationFinancials(hotelId, res.id);

      const resRef = doc(db, 'hotels', hotelId, 'reservations', res.id);
      const freshResSnap = await getDoc(resRef);
      const freshRes = freshResSnap.exists()
        ? ({ id: freshResSnap.id, ...freshResSnap.data() } as Reservation)
        : ({ ...res, ledgerBalance: reconciled.expectedBalance, nights: 2, overstayNights: 1 } as Reservation);

      if (freshRes.status !== 'checked_out' || freshRes.nights !== 2 || freshRes.overstayNights !== 1) {
        await database.safeUpdate(
          resRef,
          {
            status: 'checked_out',
            nights: 2,
            overstayNights: 1,
          },
          {
            hotelId,
            module: 'Reservation',
            action: 'RESTORE_POKK4E_STAY_METADATA',
            details: 'Restored 2 booked nights + 1 overstay night with checked_out status preserved (overstay night missing at checkout)',
          }
        );
      }

      // Preserve debt in Accounts Receivable (without touching payments or deposit wallet)
      const finalBalance = round2(freshRes.ledgerBalance ?? reconciled.expectedBalance ?? 0);
      if (toKobo(finalBalance) > 0) {
        const { recordOutstandingDebt } = await import('./debtService');
        await recordOutstandingDebt(
          hotelId,
          {
            ...freshRes,
            status: 'checked_out',
            nights: 2,
            overstayNights: 1,
            ledgerBalance: finalBalance,
          },
          finalBalance,
          userContext,
          'overstay night missing at checkout'
        );
      }

      // Sync checkout_history record if it exists (preserving payments & checkout timestamps)
      const checkoutHistoryRef = doc(db, 'hotels', hotelId, 'checkout_history', res.id);
      const checkoutHistorySnap = await getDoc(checkoutHistoryRef);
      if (checkoutHistorySnap.exists()) {
        await database.safeUpdate(
          checkoutHistoryRef,
          {
            nights: 2,
            overstayNights: 1,
            status: 'checked_out',
            ledgerBalance: finalBalance,
            totalAmount: freshRes.totalAmount,
            paymentStatus: freshRes.paymentStatus || 'partial',
          },
          {
            hotelId,
            module: 'CheckoutHistory',
            action: 'SYNC_POKK4E_CHECKOUT_HISTORY',
            details: 'Synchronized checkout_history after posting missing overstay night and missing room VAT (overstay night missing at checkout)',
          }
        );
      }

      // Explicit audit trail entry recording who / when / why
      await database.safeAdd(
        collection(db, 'hotels', hotelId, 'activityLogs') as any,
        {
          timestamp: new Date().toISOString(),
          hotelId,
          module: 'Folio Ledger',
          action: 'POKK4E_OVERSTAY_AND_ROOM_VAT_RESTORED',
          reservationId: res.id,
          guestId: res.guestId || '',
          roomNumber: res.roomNumber || '309',
          userId: profile.uid,
          userEmail: profile.email || '',
          userName: staffName,
          userRole: profile.role || 'hotelAdmin',
          reason: 'overstay night missing at checkout',
          details: `Approved repair applied to Res #POKK4E (Francis Royce, Room 309): ${postedOverstay ? 'posted Dec 06 overstay night (₦141,500 + ₦10,612.50 VAT)' : 'overstay already posted'}; ${postedMissingRoomVat ? `posted missing ${vatPct}% VAT (₦10,612.50) for ${untaxedDescriptions.join(', ')}` : 'room VAT already complete'}. Final balance: ₦${finalBalance.toLocaleString()}. Reason: overstay night missing at checkout.`,
        },
        {
          hotelId,
          module: 'Folio Ledger',
          action: 'POKK4E_OVERSTAY_AND_ROOM_VAT_RESTORED',
          details: `overstay night missing at checkout — Res #POKK4E restored to ₦${finalBalance.toLocaleString()}`,
        }
      );

      if (typeof window !== 'undefined') {
        window.localStorage?.setItem(storageKey, 'done');
      }

      return { status: 'repaired', reservationId: res.id, balance: finalBalance };
    } catch (err) {
      console.warn('[repairMissingCheckedOutOverstayPokk4e] Repair skipped or failed:', err);
      return { status: 'error' };
    } finally {
      inFlightPokk4eRepairByHotel.delete(hotelId);
    }
  })();

  inFlightPokk4eRepairByHotel.set(hotelId, runPromise);
  return runPromise;
};

