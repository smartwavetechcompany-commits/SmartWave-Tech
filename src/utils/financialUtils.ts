import { Reservation, Hotel, LedgerEntry, Guest } from '../types';
import { BillingEngine } from './billingEngine';
import { calculateStayDuration } from './dateUtils';
import { calculateBookedRoomTotal } from './rateSnapshot';
import { isPostedPenaltyLedgerEntry } from './policyUtils';
import {
  computeFolioSummary,
  isRateAdjustmentEntry,
  isValidPostedLedgerEntry,
} from '../modules/shared/folioSummary';
import { withEffectiveReservationTaxes } from './taxSnapshot';

export interface GuestAccountSummary {
  totalCharges: number;
  totalRoomCharges: number;
  totalOverstayCharges: number;
  totalServiceCharges: number;
  totalPayments: number; // Actual payments received from guest (cash, card, bank, etc.)
  totalDiscounts: number; // Discounts / promotional concessions granted
  totalCredits: number; // Total credits reducing debt (payments + discounts + transfers + rate adjustments)
  totalRefunds: number;
  totalTransfers: number;
  totalRateAdjustments?: number; // Signed room-transfer rate adjustments (negative = downgrade credit, positive = upgrade debit)
  netCharges?: number; // Net charges after rate adjustments and discounts
  outstandingBalance: number; // Positive = guest owes money (Debt), 0 = settled, Negative = credit balance (Overpaid)
  netAmountDue: number; // Always non-negative amount owed or 0 if paid/credit
  creditBalance: number; // Always non-negative overpayment/credit or 0
  accountStatus: 'OUTSTANDING' | 'SETTLED' | 'OVERPAID' | 'ZERO_BALANCE';
  totalDays: number;
  totalNights: number;
  bookingNights: number;
  overstayNights: number;
  actualStayedNights: number;
  chargeableNights: number;
  totalSpent: number; // Actual money paid by the guest (Payments Received minus Refunds)
  revenueGenerated: number; // All charges posted to the guest (Room + Services + Taxes + Overstay)
}

/**
 * Single Source of Truth for calculating Reservation Account Summary
 * Reads directly from actual ledger entries when available.
 * NEVER creates correction credits, balancing entries, or projected negative credits.
 */
export function calculateReservationAccount(
  res: Reservation,
  hotel: Hotel | null,
  ledgerEntries?: LedgerEntry[],
  options?: { currentTime?: Date }
): GuestAccountSummary {
  const currentTime = options?.currentTime || new Date();

  // Filter ledger entries specifically for this reservation (excluding voided/deleted/virtual entries)
  const resLedger = ledgerEntries
    ? ledgerEntries.filter(e => e.reservationId === res.id && isValidPostedLedgerEntry(e))
    : undefined;

  // Authoritative financial classification for No-Show & Cancelled reservations:
  // - Never count booked/stayed/chargeable nights (guest did not stay).
  // - Never automatically turn unpaid booking totals or pre-posted room charges into guest debt.
  // - Only explicitly posted No-Show penalties or Cancellation fees create financial liability.
  // - Preserve all actual payments, deposits, discounts, transfers, and refunds from existing ledger records.
  if (res.status === 'no_show' || res.status === 'cancelled') {
    let totalCharges = 0;
    let totalServiceCharges = 0;
    let totalPayments = 0;
    let totalDiscounts = 0;
    let totalCredits = 0;
    let totalRefunds = 0;
    let totalTransfers = 0;

    if (resLedger && resLedger.length > 0) {
      resLedger.forEach(e => {
        if (e.type === 'debit') {
          const cat = (e.category || '').toLowerCase();
          if (cat === 'refund') {
            totalRefunds += e.amount;
          } else if (isPostedPenaltyLedgerEntry(e, res.status)) {
            totalCharges += e.amount;
            totalServiceCharges += e.amount;
          }
        } else if (e.type === 'credit') {
          const cat = (e.category || '').toLowerCase();
          const desc = (e.description || '').toLowerCase();
          const isDiscount = cat === 'discount' || desc.includes('discount') || desc.includes('promo');
          const isReversal = cat === 'reversal' || desc.startsWith('reversal') || desc.includes('reversal:');

          totalCredits += e.amount;

          if (isRateAdjustmentEntry(e) || isReversal) {
            // Rate adjustment / charge reversal reduces debt via totalCredits, never counted as cash payment or Total Spent
          } else if (cat === 'payment' && !isDiscount) {
            totalPayments += e.amount;
          } else if (isDiscount) {
            totalDiscounts += e.amount;
          } else if (cat === 'transfer' || cat === 'city_ledger') {
            totalTransfers += e.amount;
          } else {
            totalPayments += e.amount;
          }
        }
      });
    } else if (!ledgerEntries && (res.paidAmount || 0) > 0) {
      // Only when caller did not supply ledger entries, preserve recorded payments without inventing debt
      totalPayments = res.paidAmount || 0;
      totalCredits = totalPayments;
    }

    totalCharges = Number(totalCharges.toFixed(2));
    totalServiceCharges = Number(totalServiceCharges.toFixed(2));
    totalPayments = Number(totalPayments.toFixed(2));
    totalDiscounts = Number(totalDiscounts.toFixed(2));
    totalCredits = Number(totalCredits.toFixed(2));
    totalRefunds = Number(totalRefunds.toFixed(2));
    totalTransfers = Number(totalTransfers.toFixed(2));

    const netCredits = Math.max(0, totalCredits - totalRefunds);
    const rawBalance = totalCharges - netCredits;
    const outstandingBalance = Number(rawBalance.toFixed(2));
    const netAmountDue = Math.max(0, outstandingBalance);
    const creditBalance = Math.max(0, -outstandingBalance);

    let accountStatus: GuestAccountSummary['accountStatus'] = 'ZERO_BALANCE';
    if (outstandingBalance > 0.01) {
      accountStatus = 'OUTSTANDING';
    } else if (outstandingBalance < -0.01) {
      accountStatus = 'OVERPAID';
    } else {
      accountStatus = 'SETTLED';
    }

    return {
      totalCharges,
      totalRoomCharges: 0,
      totalOverstayCharges: 0,
      totalServiceCharges,
      totalPayments,
      totalDiscounts,
      totalCredits,
      totalRefunds,
      totalTransfers,
      outstandingBalance,
      netAmountDue,
      creditBalance,
      accountStatus,
      totalDays: 0,
      totalNights: 0,
      bookingNights: 0,
      overstayNights: 0,
      actualStayedNights: 0,
      chargeableNights: 0,
      totalSpent: Number(Math.max(0, totalPayments - totalRefunds).toFixed(2)),
      revenueGenerated: totalCharges
    };
  }

  const effectiveHotel = withEffectiveReservationTaxes(hotel, res, resLedger) || hotel;
  const duration = calculateStayDuration(res.checkIn, res.checkOut, res.overstayNights, res.status, { hotel: effectiveHotel, res, currentTime });
  const totalNights = duration.totalNights;
  const totalDays = duration.totalDays;

  let totalCharges = 0;
  let totalRoomCharges = 0;
  let totalOverstayCharges = 0;
  let totalServiceCharges = 0;
  let totalPayments = 0; // Actual payments received
  let totalDiscounts = 0; // Applied discounts / concessions
  let totalCredits = 0; // All credit entries reducing charges
  let totalRefunds = 0;
  let totalTransfers = 0;
  let totalRateAdjustments = 0;
  let rateAdjustmentReductions = 0;

  if (resLedger && resLedger.length > 0) {
    const ledgerSummary = computeFolioSummary(resLedger, {
      currentRoomNumber: res.roomNumber,
      reservationStatus: res.status,
    });
    const reversedTransferUpgrade = Number(
      Math.min(ledgerSummary.rateAdjustmentIncreases, ledgerSummary.rateAdjustmentReductions).toFixed(2)
    );
    totalRateAdjustments = ledgerSummary.rateAdjustments;
    rateAdjustmentReductions = Math.max(
      0,
      Number((ledgerSummary.rateAdjustmentReductions - reversedTransferUpgrade).toFixed(2))
    );
    const overstayNightly = BillingEngine.getOverstayNightlyRate(res, effectiveHotel, ledgerEntries);
    const maxLegitimateGrossRoom = calculateBookedRoomTotal(
      res,
      Math.max(1, duration.bookedNights || res.nights || 1),
      effectiveHotel,
      ledgerEntries
    ) + (Math.max(0, duration.overstayNights || 0) * overstayNightly);

    // Separate debits by category and charge type
    const refundDebits: LedgerEntry[] = [];
    const roomDebits: LedgerEntry[] = [];
    const taxDebits: LedgerEntry[] = [];
    const taxCredits: LedgerEntry[] = [];
    const ancillaryDebits: LedgerEntry[] = [];

    resLedger.forEach(e => {
      if (e.type === 'debit') {
        const cat = (e.category || '').toLowerCase();
        const desc = (e.description || '').toLowerCase();
        const chargeType = (e.chargeType || '').toLowerCase();

        const isAncillary = 
          cat === 'f & b' || 
          cat === 'restaurant' || 
          cat === 'food' || 
          cat === 'bar' || 
          cat === 'laundry' || 
          cat === 'spa' || 
          cat === 'service' || 
          cat === 'ancillary' ||
          desc.includes('f & b') ||
          desc.includes('f&b') ||
          desc.includes('food') ||
          desc.includes('beans') ||
          desc.includes('rice') ||
          desc.includes('restaurant') ||
          desc.includes('kitchen');

        if (cat === 'refund') {
          refundDebits.push(e);
        } else if (isRateAdjustmentEntry(e)) {
          // Room-transfer upgrade debit is excluded from postedRoomSum (prevents suppressing unposted overstay) and ancillarySum;
          // still counted in ledgerDebitsSum to preserve existing debits/gross accounting.
        } else if (isAncillary) {
          ancillaryDebits.push(e);
        } else if (
          cat === 'room' || 
          chargeType === 'room_rate' || 
          chargeType === 'overstay' || 
          desc.includes('overstay') || 
          (desc.includes('room charge') && !desc.includes('food') && !desc.includes('f & b') && !desc.includes('beans') && !desc.includes('rice'))
        ) {
          roomDebits.push(e);
        } else if (cat === 'tax') {
          taxDebits.push(e);
        } else {
          ancillaryDebits.push(e);
        }
      } else if (e.type === 'credit') {
        const cat = (e.category || '').toLowerCase();
        const desc = (e.description || '').toLowerCase();
        const isDiscount = cat === 'discount' || desc.includes('discount') || desc.includes('promo');
        const isReversal = cat === 'reversal' || desc.startsWith('reversal') || desc.includes('reversal:');

        if (cat === 'tax') {
          taxCredits.push(e);
        } else {
          totalCredits += e.amount;

          if (isRateAdjustmentEntry(e) || isReversal) {
            // Rate adjustment / charge reversal reduces balance via totalCredits
            // but is NOT cash/payment and NOT a money transfer.
          } else if (cat === 'payment' && !isDiscount) {
            totalPayments += e.amount;
          } else if (isDiscount) {
            totalDiscounts += e.amount;
          } else if (cat === 'transfer' || cat === 'city_ledger') {
            totalTransfers += e.amount;
          } else {
            totalPayments += e.amount;
          }
        }
      }
    });

    totalRefunds = refundDebits.reduce((sum, e) => sum + e.amount, 0);
    const postedRoomSum = roomDebits.reduce((sum, e) => sum + e.amount, 0);

    // Identify active inclusive and exclusive taxes from reservation snapshot / effective hotel settings
    const activeTaxes = (effectiveHotel?.taxes || []).filter(t => (t.status || '').toLowerCase() === 'active');
    const activeInclusiveTaxes = activeTaxes.filter(t => t.isInclusive);
    const hasActiveExclusiveTaxes = activeTaxes.some(t => !t.isInclusive);

    // Filter ancillary debits: exclude any errant tax add-on entries
    // Retain legitimate food/ancillary charges
    const cleanAncillaryDebits = ancillaryDebits.filter(e => {
      const desc = (e.description || '').toLowerCase();
      const isErrant = desc.includes('errant') || desc.includes('tax add-on') || desc.includes('elimination');
      return !isErrant;
    });

    let ancillarySum = cleanAncillaryDebits.reduce((sum, e) => sum + e.amount, 0);

    let inclusiveTaxDebitsSum = 0;
    let exclusiveTaxDebitsSum = 0;

    taxDebits.forEach(t => {
      const desc = (t.description || '').toLowerCase();
      const isErrant = desc.includes('errant') || desc.includes('tax add-on') || desc.includes('elimination');
      if (isErrant) {
        // Suppress errant tax add-on under tax-inclusive configuration
        return;
      }

      const isInclusive = !hasActiveExclusiveTaxes || desc.includes('[inclusive]') || 
        activeInclusiveTaxes.some(tax => desc.includes((tax.name || '').toLowerCase()));
      if (isInclusive) {
        inclusiveTaxDebitsSum += t.amount;
      } else {
        exclusiveTaxDebitsSum += t.amount;
      }
    });

    taxCredits.forEach(t => {
      const desc = (t.description || '').toLowerCase();
      const isInclusive = !hasActiveExclusiveTaxes || desc.includes('[inclusive]') ||
        activeInclusiveTaxes.some(tax => desc.includes((tax.name || '').toLowerCase()));
      if (isInclusive) {
        inclusiveTaxDebitsSum -= t.amount;
      } else {
        exclusiveTaxDebitsSum -= t.amount;
      }
    });

    // In tax-inclusive setups, accommodation and overstay rates are gross and tax-inclusive.
    // Never add exclusive tax debits or adjustments to the guest debt.
    if (!hasActiveExclusiveTaxes) {
      exclusiveTaxDebitsSum = 0;
    } else {
      exclusiveTaxDebitsSum = Math.max(0, Number(exclusiveTaxDebitsSum.toFixed(2)));
    }

    // Authoritative calculation of room revenue and overstay:
    const bookedNights = Math.max(1, duration.bookedNights || res.nights || 1);
    const overstayNights = Math.max(0, duration.overstayNights || 0);
    const baseRoom = calculateBookedRoomTotal(res, bookedNights, effectiveHotel, ledgerEntries);
    const overstayAmount = (res.status === 'checked_in' && res.autoNightDeduction !== false && overstayNights > 0)
      ? overstayNights * overstayNightly
      : (overstayNights > 0 ? overstayNights * overstayNightly : 0);

    let unpostedStayCharges = 0;
    if (res.status === 'checked_in' && res.autoNightDeduction !== false) {
      const totalRoomStayRequired = baseRoom + overstayAmount;
      if (totalRoomStayRequired > postedRoomSum) {
        unpostedStayCharges = Number((totalRoomStayRequired - postedRoomSum).toFixed(2));
      }
    }

    let unpostedExclusiveTax = 0;
    if (unpostedStayCharges > 0 && hasActiveExclusiveTaxes) {
      const activeExclusiveRoomTaxes = activeTaxes.filter(t => {
        if (t.isInclusive) return false;
        const cat = (t.category || '').toLowerCase().trim();
        return cat !== 'restaurant' && cat !== 'f & b' && cat !== 'food' && cat !== 'service';
      });
      activeExclusiveRoomTaxes.forEach(t => {
        unpostedExclusiveTax += unpostedStayCharges * ((Number(t.percentage) || 0) / 100);
      });
      unpostedExclusiveTax = Number(unpostedExclusiveTax.toFixed(2));
    }

    totalOverstayCharges = overstayAmount;
    totalRoomCharges = baseRoom + overstayAmount;
    totalServiceCharges = ancillarySum + exclusiveTaxDebitsSum + unpostedExclusiveTax;
    totalCharges = totalRoomCharges + totalServiceCharges;

    if (reversedTransferUpgrade > 0) {
      totalCredits = Math.max(0, Number((totalCredits - reversedTransferUpgrade).toFixed(2)));
    }

    // Synchronize with authoritative ledger debits sum (excluding reversed intermediate transfer upgrades & tax credit adjustments)
    const rawLedgerDebitsSum = resLedger.filter(e => e.type === 'debit' && e.category !== 'refund').reduce((sum, e) => sum + e.amount, 0);
    const totalTaxCreditsSum = taxCredits.reduce((sum, e) => sum + e.amount, 0);
    const ledgerDebitsSum = Math.max(0, Number((rawLedgerDebitsSum - reversedTransferUpgrade - totalTaxCreditsSum).toFixed(2)));
    if (ledgerDebitsSum > 0) {
      totalCharges = Math.max(totalCharges, ledgerDebitsSum + unpostedStayCharges + unpostedExclusiveTax);
    }

    // If reservation has a recorded discount on its document that is not reflected in ledger credits:
    const hasDiscountInLedger = resLedger.some(e => e.type === 'credit' && (e.category === 'discount' || (e.description || '').toLowerCase().includes('discount')));
    const unpostedDiscount = !hasDiscountInLedger ? Math.max(0, res.totalDiscount || res.discountAmount || 0) : 0;
    if (unpostedDiscount > 0) {
      totalDiscounts += unpostedDiscount;
      totalCredits += unpostedDiscount;
    }

    // Handle unposted base room charge ONLY if no room debits have been posted at all yet (e.g. before night audit or initial posting)
    const roomDebitsPosted = roomDebits.length > 0;
    if (!roomDebitsPosted && res.status === 'checked_in' && totalCharges === 0) {
      const unpostedRoom = baseRoom + overstayAmount;
      totalCharges += unpostedRoom + unpostedExclusiveTax;
      totalRoomCharges += unpostedRoom;
    }
  } else {
    // Fallback: If no ledger entries exist yet, compute from reservation rate breakdown
    const overstayNightly = BillingEngine.getOverstayNightlyRate(res, effectiveHotel);
    const bookedNightsFallback = duration.bookedNights > 0 ? duration.bookedNights : (res.nights || 1);
    const baseRoom = calculateBookedRoomTotal(res, bookedNightsFallback, effectiveHotel);
    const overstayAmount = (res.autoNightDeduction !== false && duration.overstayNights > 0) 
      ? overstayNightly * duration.overstayNights 
      : 0;
    let overstayExclusiveTax = 0;
    if (overstayAmount > 0 && effectiveHotel?.taxes?.length) {
      effectiveHotel.taxes.filter(t => {
        const st = (t.status || '').toLowerCase().trim();
        const cat = (t.category || '').toLowerCase().trim();
        return st === 'active' && !t.isInclusive && cat !== 'restaurant' && cat !== 'f & b' && cat !== 'food' && cat !== 'service';
      }).forEach(t => {
        overstayExclusiveTax += overstayAmount * ((Number(t.percentage) || 0) / 100);
      });
      overstayExclusiveTax = Number(overstayExclusiveTax.toFixed(2));
    }
    totalOverstayCharges = overstayAmount;
    totalRoomCharges = baseRoom + overstayAmount;
    totalCharges = (res.totalAmount && res.totalAmount > 0 && duration.overstayNights === 0) 
      ? res.totalAmount 
      : ((res.totalAmount && res.totalAmount > 0) ? res.totalAmount + overstayAmount + overstayExclusiveTax : totalRoomCharges + overstayExclusiveTax);
    totalServiceCharges = overstayExclusiveTax;
    
    // Explicitly track legitimate credits: direct payments received vs discounts granted
    const discountCredits = Math.max(0, res.totalDiscount || res.discountAmount || 0);
    const directPayments = res.paidAmount || 0;
    totalDiscounts = discountCredits;
    totalPayments = directPayments;
    totalCredits = directPayments + discountCredits;

    // If reservation already has an authoritative ledgerBalance recorded, ensure totalCharges matches to prevent flashing
    if (res.ledgerBalance !== undefined && Math.abs(res.ledgerBalance) > 0.01) {
      const stableTotal = directPayments + discountCredits + res.ledgerBalance;
      if (stableTotal > totalCharges) {
        totalCharges = stableTotal;
      }
    }

    if (res.paymentStatus === 'paid') {
      totalCredits = Math.max(totalCharges, directPayments + discountCredits);
      totalPayments = Math.max(0, totalCredits - discountCredits);
    }
  }

  // Round all values to 2 decimal places to prevent float precision drift
  totalCharges = Number(totalCharges.toFixed(2));
  totalRoomCharges = Number(totalRoomCharges.toFixed(2));
  totalOverstayCharges = Number(totalOverstayCharges.toFixed(2));
  totalServiceCharges = Number(totalServiceCharges.toFixed(2));
  totalPayments = Number(totalPayments.toFixed(2));
  totalDiscounts = Number(totalDiscounts.toFixed(2));
  totalCredits = Number(totalCredits.toFixed(2));
  totalRefunds = Number(totalRefunds.toFixed(2));
  totalTransfers = Number(totalTransfers.toFixed(2));

  // Outstanding balance: Total Charges - Net Credits (Payments + Discounts + Transfers minus Refunds)
  const netCredits = Math.max(0, totalCredits - totalRefunds);
  const rawBalance = totalCharges - netCredits;
  const outstandingBalance = Number(rawBalance.toFixed(2));
  const netAmountDue = Math.max(0, outstandingBalance);
  const creditBalance = Math.max(0, -outstandingBalance);

  let accountStatus: GuestAccountSummary['accountStatus'] = 'ZERO_BALANCE';
  if (outstandingBalance > 0.01) {
    accountStatus = 'OUTSTANDING';
  } else if (outstandingBalance < -0.01) {
    accountStatus = 'OVERPAID';
  } else {
    accountStatus = 'SETTLED';
  }

  const netCharges = Number((totalCharges - rateAdjustmentReductions - totalDiscounts).toFixed(2));

  return {
    totalCharges,
    totalRoomCharges,
    totalOverstayCharges,
    totalServiceCharges,
    totalPayments,
    totalDiscounts,
    totalCredits,
    totalRefunds,
    totalTransfers,
    totalRateAdjustments: Number(totalRateAdjustments.toFixed(2)),
    netCharges,
    outstandingBalance,
    netAmountDue,
    creditBalance,
    accountStatus,
    totalDays,
    totalNights: duration.actualStayedNights || duration.chargeableNights || totalNights,
    bookingNights: duration.bookingNights,
    overstayNights: duration.overstayNights,
    actualStayedNights: duration.actualStayedNights,
    chargeableNights: duration.chargeableNights,
    totalSpent: Number(Math.max(0, totalPayments - totalRefunds).toFixed(2)),
    revenueGenerated: Number(totalCharges.toFixed(2))
  };
}

export interface CorporateUnpostedStayBreakdown {
  unpostedRoomBase: number;
  unpostedExclusiveTax: number;
  totalUnpostedCharge: number;
  postedNightsCount: number;
  bookedNights: number;
  overstayNights: number;
  totalNights: number;
}

/**
 * Calculates unposted room stay/extension/overstay charges (plus any active exclusive room taxes)
 * for an active checked-in corporate reservation whose nightly charges have not yet posted to ledger.
 */
export function calculateCorporateUnpostedStayBreakdown(
  res: Reservation,
  hotel: Hotel | null,
  resEntries: LedgerEntry[] = [],
  currentTime: Date = new Date()
): CorporateUnpostedStayBreakdown {
  if (!res || res.status !== 'checked_in' || res.autoNightDeduction === false) {
    return {
      unpostedRoomBase: 0,
      unpostedExclusiveTax: 0,
      totalUnpostedCharge: 0,
      postedNightsCount: 0,
      bookedNights: res?.nights || 0,
      overstayNights: res?.overstayNights || 0,
      totalNights: res?.nights || 0,
    };
  }

  const validResEntries = (resEntries || []).filter(e => {
    const src = ((e as any).source || (e as any).sourceModule || (e as any).type_source || '').toString().toLowerCase();
    return (e as any).isVirtual !== true && !['projection', 'forecast', 'preview', 'simulation'].includes(src);
  });

  const effectiveHotel = withEffectiveReservationTaxes(hotel, res, validResEntries) || hotel;
  const duration = calculateStayDuration(res.checkIn, res.checkOut, res.overstayNights, res.status, {
    hotel: effectiveHotel,
    res,
    currentTime,
  });
  const bookedNights = Math.max(1, duration.bookedNights || res.nights || 1);
  const overstayNights = Math.max(0, duration.overstayNights || 0);
  const totalNights = bookedNights + overstayNights;

  const reconstructed = BillingEngine.reconstructInclusiveTaxes(validResEntries);
  const postedRoomDebits = reconstructed.filter(
    e =>
      e.type === 'debit' &&
      !isRateAdjustmentEntry(e) &&
      (e.category === 'room' ||
        e.chargeType === 'room_rate' ||
        e.chargeType === 'overstay' ||
        (e.description || '').toLowerCase().includes('overstay'))
  );
  const postedRoomGross = postedRoomDebits.reduce((sum, e) => sum + (e.amount || 0), 0);
  const postedNightsCount = postedRoomDebits.length;

  const overstayNightly = BillingEngine.getOverstayNightlyRate(res, effectiveHotel, validResEntries);
  const expectedRoomGross =
    calculateBookedRoomTotal(res, bookedNights, effectiveHotel, validResEntries) + overstayNights * overstayNightly;

  const unpostedRoomBase = Math.max(0, Number((expectedRoomGross - postedRoomGross).toFixed(2)));

  let unpostedExclusiveTax = 0;
  if (unpostedRoomBase > 0 && effectiveHotel?.taxes?.length) {
    const activeExclusiveRoomTaxes = effectiveHotel.taxes.filter(t => {
      const status = (t.status || '').toLowerCase().trim();
      const category = (t.category || '').toLowerCase().trim();
      if (status !== 'active' || t.isInclusive) return false;
      return category !== 'restaurant' && category !== 'f & b' && category !== 'food';
    });
    activeExclusiveRoomTaxes.forEach(t => {
      unpostedExclusiveTax += unpostedRoomBase * (t.percentage / 100);
    });
  }
  unpostedExclusiveTax = Number(unpostedExclusiveTax.toFixed(2));
  const totalUnpostedCharge = Number((unpostedRoomBase + unpostedExclusiveTax).toFixed(2));

  return {
    unpostedRoomBase,
    unpostedExclusiveTax,
    totalUnpostedCharge,
    postedNightsCount,
    bookedNights,
    overstayNights,
    totalNights,
  };
}

export function calculateCorporateUnpostedStayCharge(
  res: Reservation,
  hotel: Hotel | null,
  resEntries: LedgerEntry[] = [],
  currentTime: Date = new Date()
): number {
  return calculateCorporateUnpostedStayBreakdown(res, hotel, resEntries, currentTime).totalUnpostedCharge;
}

/**
 * Single Source of Truth for calculating Guest Account Summary across all reservations and ledger history
 */
export function calculateGuestAccount(
  guestOrId: Guest | string | { id?: string; email?: string; ledgerBalance?: number } | null | undefined,
  reservations: Reservation[] = [],
  hotel: Hotel | null = null,
  ledgerEntries?: LedgerEntry[],
  options?: { currentTime?: Date }
): GuestAccountSummary {
  if (!guestOrId) {
    return {
      totalCharges: 0,
      totalRoomCharges: 0,
      totalOverstayCharges: 0,
      totalServiceCharges: 0,
      totalPayments: 0,
      totalDiscounts: 0,
      totalCredits: 0,
      totalRefunds: 0,
      totalTransfers: 0,
      outstandingBalance: 0,
      netAmountDue: 0,
      creditBalance: 0,
      accountStatus: 'ZERO_BALANCE',
      totalDays: 0,
      totalNights: 0,
      bookingNights: 0,
      overstayNights: 0,
      actualStayedNights: 0,
      chargeableNights: 0,
      totalSpent: 0,
      revenueGenerated: 0
    };
  }

  const guestId = typeof guestOrId === 'string' ? guestOrId : guestOrId.id;
  const guestEmail = typeof guestOrId === 'object' && guestOrId !== null ? guestOrId.email : undefined;

  const matchingRes = reservations.filter(r => {
    if (guestId && r.guestId === guestId) return true;
    if (guestEmail && r.guestEmail && r.guestEmail.toLowerCase().trim() === guestEmail.toLowerCase().trim()) return true;
    return false;
  });

  if (matchingRes.length > 0) {
    let totalCharges = 0;
    let totalRoomCharges = 0;
    let totalOverstayCharges = 0;
    let totalServiceCharges = 0;
    let totalPayments = 0;
    let totalDiscounts = 0;
    let totalCredits = 0;
    let totalRefunds = 0;
    let totalTransfers = 0;
    let totalDays = 0;
    let totalNights = 0;
    let totalBookingNights = 0;
    let totalOverstayNights = 0;
    let totalActualStayedNights = 0;
    let totalChargeableNights = 0;

    matchingRes.forEach(res => {
      const acc = calculateReservationAccount(res, hotel, ledgerEntries, options);
      totalCharges += acc.totalCharges;
      totalRoomCharges += acc.totalRoomCharges;
      totalOverstayCharges += acc.totalOverstayCharges;
      totalServiceCharges += acc.totalServiceCharges;
      totalPayments += acc.totalPayments;
      totalDiscounts += acc.totalDiscounts;
      totalCredits += acc.totalCredits;
      totalRefunds += acc.totalRefunds;
      totalTransfers += acc.totalTransfers;
      totalDays += acc.totalDays;
      totalNights += acc.totalNights;
      totalBookingNights += acc.bookingNights || 0;
      totalOverstayNights += acc.overstayNights || 0;
      totalActualStayedNights += acc.actualStayedNights || 0;
      totalChargeableNights += acc.chargeableNights || 0;
    });

    totalCharges = Number(totalCharges.toFixed(2));
    totalRoomCharges = Number(totalRoomCharges.toFixed(2));
    totalOverstayCharges = Number(totalOverstayCharges.toFixed(2));
    totalServiceCharges = Number(totalServiceCharges.toFixed(2));
    totalPayments = Number(totalPayments.toFixed(2));
    totalDiscounts = Number(totalDiscounts.toFixed(2));
    totalCredits = Number(totalCredits.toFixed(2));
    totalRefunds = Number(totalRefunds.toFixed(2));
    totalTransfers = Number(totalTransfers.toFixed(2));

    const netCredits = Math.max(0, totalCredits - totalRefunds);
    const rawBalance = totalCharges - netCredits;
    const outstandingBalance = Number(rawBalance.toFixed(2));
    const netAmountDue = Math.max(0, outstandingBalance);
    const creditBalance = Math.max(0, -outstandingBalance);

    let accountStatus: GuestAccountSummary['accountStatus'] = 'ZERO_BALANCE';
    if (outstandingBalance > 0.01) {
      accountStatus = 'OUTSTANDING';
    } else if (outstandingBalance < -0.01) {
      accountStatus = 'OVERPAID';
    } else {
      accountStatus = 'SETTLED';
    }

    return {
      totalCharges,
      totalRoomCharges,
      totalOverstayCharges,
      totalServiceCharges,
      totalPayments,
      totalDiscounts,
      totalCredits,
      totalRefunds,
      totalTransfers,
      outstandingBalance,
      netAmountDue,
      creditBalance,
      accountStatus,
      totalDays,
      totalNights: totalActualStayedNights || totalChargeableNights || totalNights,
      bookingNights: totalBookingNights,
      overstayNights: totalOverstayNights,
      actualStayedNights: totalActualStayedNights,
      chargeableNights: totalChargeableNights,
      totalSpent: Number(Math.max(0, totalPayments - totalRefunds).toFixed(2)),
      revenueGenerated: Number(totalCharges.toFixed(2))
    };
  }

  // If no matching reservations found, calculate directly from ledger entries if provided
  if (ledgerEntries && guestId) {
    const guestEntries = ledgerEntries.filter(e => e.guestId === guestId && isValidPostedLedgerEntry(e));
    if (guestEntries.length > 0) {
      let debits = 0;
      let credits = 0;
      let directPayments = 0;
      let discounts = 0;
      let roomCharges = 0;
      let overstayCharges = 0;
      let serviceCharges = 0;
      let refunds = 0;
      let transfers = 0;

      guestEntries.forEach(e => {
        if (e.type === 'debit') {
          debits += e.amount;
          if (e.category === 'room' || e.chargeType === 'room_rate') roomCharges += e.amount;
          else if (e.chargeType === 'overstay') overstayCharges += e.amount;
          else if (e.category === 'refund') refunds += e.amount;
          else serviceCharges += e.amount;
        } else if (e.type === 'credit') {
          credits += e.amount;
          const cat = (e.category || '').toLowerCase();
          const desc = (e.description || '').toLowerCase();
          const isReversal = cat === 'reversal' || desc.startsWith('reversal') || desc.includes('reversal:');
          if (isRateAdjustmentEntry(e) || isReversal) {
            // Rate adjustment / charge reversal reduces debt via credits, never counted as cash payment or transfer
          } else if (cat === 'discount' || desc.includes('discount') || desc.includes('promo')) {
            discounts += e.amount;
          } else if (cat === 'payment') {
            directPayments += e.amount;
          } else if (cat === 'transfer') {
            transfers += e.amount;
          } else {
            directPayments += e.amount;
          }
        }
      });

      debits = Number(debits.toFixed(2));
      credits = Number(credits.toFixed(2));
      directPayments = Number(directPayments.toFixed(2));
      discounts = Number(discounts.toFixed(2));
      const netCredits = Math.max(0, credits - refunds);
      const rawBal = debits - netCredits;
      const outstandingBalance = Number(rawBal.toFixed(2));
      const netAmountDue = Math.max(0, outstandingBalance);
      const creditBalance = Math.max(0, -outstandingBalance);

      let accountStatus: GuestAccountSummary['accountStatus'] = 'ZERO_BALANCE';
      if (outstandingBalance > 0.01) accountStatus = 'OUTSTANDING';
      else if (outstandingBalance < -0.01) accountStatus = 'OVERPAID';
      else accountStatus = 'SETTLED';

      return {
        totalCharges: debits,
        totalRoomCharges: roomCharges,
        totalOverstayCharges: overstayCharges,
        totalServiceCharges: serviceCharges,
        totalPayments: directPayments,
        totalDiscounts: discounts,
        totalCredits: credits,
        totalRefunds: refunds,
        totalTransfers: transfers,
        outstandingBalance,
        netAmountDue,
        creditBalance,
        accountStatus,
        totalDays: 0,
        totalNights: 0,
        bookingNights: 0,
        overstayNights: 0,
        actualStayedNights: 0,
        chargeableNights: 0,
        totalSpent: Number(Math.max(0, directPayments - refunds).toFixed(2)),
        revenueGenerated: Number(debits.toFixed(2))
      };
    }
  }

  // Fallback for static guest balance if no active reservations or ledger available
  const fallbackBal = typeof guestOrId === 'object' && guestOrId !== null ? Number((guestOrId.ledgerBalance || 0).toFixed(2)) : 0;
  const netAmountDue = Math.max(0, fallbackBal);
  const creditBalance = Math.max(0, -fallbackBal);
  let accountStatus: GuestAccountSummary['accountStatus'] = 'ZERO_BALANCE';
  if (fallbackBal > 0.01) accountStatus = 'OUTSTANDING';
  else if (fallbackBal < -0.01) accountStatus = 'OVERPAID';
  else accountStatus = 'SETTLED';

  return {
    totalCharges: fallbackBal > 0 ? fallbackBal : 0,
    totalRoomCharges: fallbackBal > 0 ? fallbackBal : 0,
    totalOverstayCharges: 0,
    totalServiceCharges: 0,
    totalPayments: fallbackBal < 0 ? Math.abs(fallbackBal) : 0,
    totalDiscounts: 0,
    totalCredits: fallbackBal < 0 ? Math.abs(fallbackBal) : 0,
    totalRefunds: 0,
    totalTransfers: 0,
    outstandingBalance: fallbackBal,
    netAmountDue,
    creditBalance,
    accountStatus,
    totalDays: 0,
    totalNights: 0,
    bookingNights: 0,
    overstayNights: 0,
    actualStayedNights: 0,
    chargeableNights: 0,
    totalSpent: fallbackBal < 0 ? Math.abs(fallbackBal) : 0,
    revenueGenerated: fallbackBal > 0 ? fallbackBal : 0
  };
}

/**
 * FINANCIAL INTEGRITY VALIDATOR
 * Audits guest and reservation state to prevent contradictory financial realities.
 * Flags impossible states:
 * - OUTSTANDING + ACCOUNT SETTLED
 * - OVERPAID + MONEY OWED
 * - CREDIT BALANCE + DEBT BALANCE
 * - SETTLED + CHECKOUT SHOWING DEBT
 */
export {
  calculateGuestFinancialPosition,
  validateGuestAccount,
  validateLedgerTransaction
} from '../services/financialService';

/**
 * Sanitizes and cleans up ledger/receipt transaction descriptions to eliminate
 * redundant or duplicated labels (e.g. 'Promo Discount [CODE] (Name): Promo Code [CODE]: Name').
 */
export function cleanLedgerDescription(description: any): string {
  if (!description) return '';
  const str = (typeof description === 'string' 
    ? description 
    : (description && typeof description === 'object' ? (description.name || description.text || description.description || JSON.stringify(description)) : String(description))).trim();

  // Pattern 1: Promo discount duplication:
  // e.g. "Promo Discount [CODE] (NAME): Promo Code [CODE]: NAME"
  // or "Promo Discount [CODE] (NAME): Promo Code [CODE]"
  // or "Promo Discount [CODE]: Promo Code [CODE]: NAME"
  const promoPattern = /^Promo Discount\s*\[([^\]]+)\](?:\s*\(([^)]+)\))?:\s*(?:Promo Code|Promo Discount)\s*\[\1\](?::\s*(.*))?$/i;
  const match = str.match(promoPattern);
  if (match) {
    const code = match[1]?.trim();
    const nameInParens = match[2]?.trim();
    const nameInSuffix = match[3]?.trim();
    
    let promoName = nameInSuffix || nameInParens || '';
    if (nameInSuffix && nameInParens && nameInSuffix.toLowerCase() === nameInParens.toLowerCase()) {
      promoName = nameInParens;
    }

    const hasCustomNote = Boolean(nameInSuffix && nameInParens && nameInSuffix.toLowerCase() !== nameInParens.toLowerCase());
    
    if (hasCustomNote) {
      return `Promo Discount [${code}] (${nameInParens}): ${nameInSuffix}`;
    }
    return promoName ? `Promo Discount [${code}]: ${promoName}` : `Promo Discount [${code}]`;
  }

  // Pattern 2: Duplicated text separated by colon: "X: X"
  const colonIndex = str.indexOf(': ');
  if (colonIndex !== -1) {
    const left = str.slice(0, colonIndex).trim();
    const right = str.slice(colonIndex + 2).trim();
    if (left.toLowerCase() === right.toLowerCase()) {
      return left;
    }
  }

  return str;
}

