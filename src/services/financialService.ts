import { db } from '../firebase';
import { collection, getDocs, query, where } from 'firebase/firestore';
import { LedgerEntry, Guest, Reservation, Hotel, FinanceRecord } from '../types';
import { calculateStayDuration } from '../utils/dateUtils';
import { calculateReservationAccount } from '../utils/financialUtils';
import { isRateAdjustmentEntry, isValidPostedLedgerEntry, round2, toKobo } from '../modules/shared/folioSummary';

const fmtNaira2 = (val: number) =>
  round2(val).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });

export interface GuestAccountSummary {
  totalCharges: number;
  totalRoomCharges: number;
  totalOverstayCharges: number;
  totalServiceCharges: number;
  totalPayments: number;
  totalDiscounts: number;
  totalCredits: number;
  totalRefunds: number;
  totalTransfers: number;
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

export interface AccountValidationResult {
  isValid: boolean;
  violations: string[];
  summary: GuestAccountSummary;
  ledgerBalance: number;
  folioBalance: number;
  checkoutBalance: number;
  profileBalance: number;
}

/**
 * GLOBAL TRANSACTION VALIDATOR (MIDDLEWARE)
 * Rejects any transaction originating from 'projection', 'forecast', 'preview', or 'simulation' source modules
 * or marked as virtual/preview.
 */
export function validateLedgerTransaction(entry: Partial<LedgerEntry>): { isValid: boolean; reason?: string } {
  const source = ((entry as any).source || (entry as any).sourceModule || (entry as any).type_source || '').toString().toLowerCase();
  const isVirtual = (entry as any).isVirtual === true;

  const prohibitedSources = ['projection', 'forecast', 'preview', 'simulation'];
  
  if (prohibitedSources.includes(source)) {
    return {
      isValid: false,
      reason: `Transaction rejected: Source module '${source}' is prohibited from writing to the live ledger.`
    };
  }

  if (isVirtual) {
    return {
      isValid: false,
      reason: 'Transaction rejected: Virtual / projection entries cannot be posted to the live ledger.'
    };
  }

  // Reject illegal refund credit entries (A refund is ALWAYS a debit)
  const category = (entry.category || '').toString().toLowerCase();
  const type = entry.type;
  const description = (entry.description || '').toString().toLowerCase();

  if (type === 'credit' && category === 'refund') {
    return {
      isValid: false,
      reason: 'Transaction rejected: A refund cannot be a credit. Refunds are debits.'
    };
  }

  // Reject automated or corrupted adjustment entries
  if (
    description.includes('room charge refund') || 
    description.includes('early checkout adjustment') || 
    description.includes('projected room rate adjustment') || 
    description.includes('correction credit')
  ) {
    return {
      isValid: false,
      reason: 'Transaction rejected: Automated or projected adjustment entries are prohibited.'
    };
  }

  return { isValid: true };
}

/**
 * CENTRALIZED FINANCIAL SERVICE: Calculates Guest Financial Position
 * Derives all values purely from actual transactions stored in the ledger (or provided array),
 * removing any reliance on external forecast or projection calculations.
 */
export function calculateGuestFinancialPosition(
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

  const matchingResIds = new Set(matchingRes.map(r => r.id));

  // Filter valid real ledger entries for this guest (excluding virtual/projection entries)
  let validEntries: LedgerEntry[] = [];
  if (ledgerEntries) {
    validEntries = ledgerEntries.filter(e => {
      const isGuestMatch = (guestId && e.guestId === guestId) || 
                           (guestOrId && typeof guestOrId === 'object' && e.guestId === (guestOrId as Guest).id) ||
                           (Boolean(e.reservationId) && matchingResIds.has(e.reservationId!));
      const validator = validateLedgerTransaction(e);
      return isGuestMatch && validator.isValid && isValidPostedLedgerEntry(e);
    });
  }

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

  // Compute duration stats from actual/active chargeable stays only (never No-Show or Cancelled)
  matchingRes.forEach(res => {
    if (res.status === 'cancelled' || res.status === 'no_show') return;
    const duration = calculateStayDuration(res.checkIn, res.checkOut, res.overstayNights, res.status, { hotel, res });
    totalDays += duration.totalDays;
    totalNights += duration.totalNights;
    totalBookingNights += duration.bookingNights;
    totalOverstayNights += duration.overstayNights;
    totalActualStayedNights += duration.actualStayedNights;
    totalChargeableNights += duration.chargeableNights;
  });

  // Fallback for legacy guest object with stored totalNights if no matching reservations exist
  if (matchingRes.length === 0 && typeof guestOrId === 'object' && guestOrId !== null) {
    const storedNights = (guestOrId as any).totalNights || 0;
    if (storedNights > 0) {
      totalActualStayedNights = storedNights;
      totalChargeableNights = storedNights;
      totalBookingNights = storedNights;
      totalNights = storedNights;
      totalDays = storedNights;
    }
  }

  if (matchingRes.length > 0) {
    // 1. Authoritative calculation across reservations using unified reservation account engine
    matchingRes.forEach(res => {
      const resAccount = calculateReservationAccount(res, hotel, validEntries, options);
      totalCharges += resAccount.totalCharges;
      totalRoomCharges += resAccount.totalRoomCharges;
      totalOverstayCharges += resAccount.totalOverstayCharges;
      totalServiceCharges += resAccount.totalServiceCharges;
      totalPayments += resAccount.totalPayments;
      totalDiscounts += (resAccount.totalDiscounts || 0);
      totalCredits += (resAccount.totalCredits || (resAccount.totalPayments + (resAccount.totalDiscounts || 0) + (resAccount.totalTransfers || 0)));
      totalRefunds += resAccount.totalRefunds;
      totalTransfers += resAccount.totalTransfers;
    });

    // Handle any standalone entries not attached to matching reservations
    if (validEntries.length > 0) {
      const resIds = new Set(matchingRes.map(r => r.id));
      const unlinkedEntries = validEntries.filter(e => !e.reservationId || !resIds.has(e.reservationId));
      unlinkedEntries.forEach(e => {
        if (e.type === 'debit') {
          if (e.category === 'refund') {
            totalRefunds += e.amount;
          } else {
            let amt = e.amount;
            totalCharges += amt;
            if (e.category === 'room' || e.chargeType === 'room_rate') {
              totalRoomCharges += amt;
            } else if (e.chargeType === 'overstay') {
              totalOverstayCharges += amt;
            } else {
              totalServiceCharges += amt;
            }
          }
        } else if (e.type === 'credit') {
          const cat = (e.category || '').toLowerCase();
          const desc = (e.description || '').toLowerCase();
          const isDiscount = cat === 'discount' || desc.includes('discount') || desc.includes('promo');
          const isReversal = cat === 'reversal' || desc.startsWith('reversal') || desc.includes('reversal:');

          totalCredits += e.amount;

          if (isRateAdjustmentEntry(e) || isReversal) {
            // Rate adjustment / charge reversal reduces balance via totalCredits, never counted as cash payment or Total Spent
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
    }
  } else if (validEntries.length > 0) {
    // Authoritative calculation PURELY from posted ledger entries when no reservations exist
    validEntries.forEach(e => {
      if (e.type === 'debit') {
        if (e.category === 'refund') {
          totalRefunds += e.amount;
        } else {
          totalCharges += e.amount;
          if (e.category === 'room' || e.chargeType === 'room_rate') {
            totalRoomCharges += e.amount;
          } else if (e.chargeType === 'overstay') {
            totalOverstayCharges += e.amount;
          } else {
            totalServiceCharges += e.amount;
          }
        }
      } else if (e.type === 'credit') {
        const cat = (e.category || '').toLowerCase();
        const desc = (e.description || '').toLowerCase();
        const isDiscount = cat === 'discount' || desc.includes('discount') || desc.includes('promo');
        const isReversal = cat === 'reversal' || desc.startsWith('reversal') || desc.includes('reversal:');

        totalCredits += e.amount;

        if (isRateAdjustmentEntry(e) || isReversal) {
          // Rate adjustment / charge reversal reduces balance via totalCredits, never counted as cash payment or Total Spent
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
  } else {
    // Fallback for guest object with stored ledgerBalance
    const fallbackBal = typeof guestOrId === 'object' && guestOrId !== null ? (guestOrId.ledgerBalance || 0) : 0;
    if (fallbackBal > 0) totalCharges = fallbackBal;
    else if (fallbackBal < 0) {
      totalPayments = Math.abs(fallbackBal);
      totalCredits = Math.abs(fallbackBal);
    }
  }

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
  const outstandingBalance = round2(rawBalance);
  const netAmountDue = Math.max(0, outstandingBalance);
  const creditBalance = Math.max(0, -outstandingBalance);

  let accountStatus: GuestAccountSummary['accountStatus'] = 'ZERO_BALANCE';
  if (toKobo(outstandingBalance) > 0) {
    accountStatus = 'OUTSTANDING';
  } else if (toKobo(outstandingBalance) < 0) {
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

/**
 * MULTI-POINT CONSISTENCY CHECK (validateGuestAccount)
 * Ensures Ledger balance equals Folio, Checkout, and Profile balances.
 * Hard gate requirement before state-changing actions like check-out or settlement.
 */
export function validateGuestAccount(
  guestId: string,
  options: {
    reservations?: Reservation[];
    hotel?: Hotel | null;
    ledgerEntries?: LedgerEntry[];
    guestProfile?: Guest | null;
    folioBalance?: number;
    checkoutBalance?: number;
  } = {}
): AccountValidationResult {
  const {
    reservations = [],
    hotel = null,
    ledgerEntries = [],
    guestProfile = null,
    folioBalance,
    checkoutBalance
  } = options;

  // 1. Calculate authoritative ledger financial position
  const summary = calculateGuestFinancialPosition(guestProfile || guestId, reservations, hotel, ledgerEntries);
  const ledgerBalance = summary.outstandingBalance;

  // 2. Derive compare balances
  const profileBalance = guestProfile ? Number((guestProfile.ledgerBalance || 0).toFixed(2)) : ledgerBalance;
  const currentFolioBalance = folioBalance !== undefined ? Number(folioBalance.toFixed(2)) : ledgerBalance;
  const currentCheckoutBalance = checkoutBalance !== undefined ? Number(checkoutBalance.toFixed(2)) : ledgerBalance;

  const violations: string[] = [];

  // Check A: Multi-point Balance Consistency (Ledger == Folio == Checkout == Profile)
  if (Math.abs(toKobo(ledgerBalance) - toKobo(profileBalance)) > 0) {
    violations.push(`PROFILE DISCREPANCY: Stored Guest Profile balance (₦${fmtNaira2(profileBalance)}) does not match Ledger balance (₦${fmtNaira2(ledgerBalance)}).`);
  }

  if (folioBalance !== undefined && Math.abs(toKobo(ledgerBalance) - toKobo(currentFolioBalance)) > 0) {
    violations.push(`FOLIO DISCREPANCY: Folio view balance (₦${fmtNaira2(currentFolioBalance)}) does not match Ledger balance (₦${fmtNaira2(ledgerBalance)}).`);
  }

  if (checkoutBalance !== undefined && Math.abs(toKobo(ledgerBalance) - toKobo(currentCheckoutBalance)) > 0) {
    violations.push(`CHECKOUT DISCREPANCY: Checkout total balance (₦${fmtNaira2(currentCheckoutBalance)}) does not match Ledger balance (₦${fmtNaira2(ledgerBalance)}).`);
  }

  // Check B: Contradictory Financial States
  if (toKobo(summary.outstandingBalance) > 0 && summary.accountStatus === 'SETTLED') {
    violations.push(`CRITICAL: Guest owes ₦${fmtNaira2(summary.outstandingBalance)} but account is marked SETTLED.`);
  }

  if (toKobo(summary.creditBalance) > 0 && toKobo(summary.netAmountDue) > 0) {
    violations.push(`CRITICAL: Simultaneous Credit Balance (₦${fmtNaira2(summary.creditBalance)}) and Debt (₦${fmtNaira2(summary.netAmountDue)}).`);
  }

  // Check C: Unverified/Corrupted Ledger Entries (from prohibited projection/forecast sources)
  if (ledgerEntries && ledgerEntries.length > 0) {
    const corruptedCount = ledgerEntries.filter(e => !validateLedgerTransaction(e).isValid).length;
    if (corruptedCount > 0) {
      violations.push(`INVALID TRANSACTIONS DETECTED: ${corruptedCount} transaction(s) originate from projection/forecast sources.`);
    }
  }

  return {
    isValid: violations.length === 0,
    violations,
    summary,
    ledgerBalance,
    folioBalance: currentFolioBalance,
    checkoutBalance: currentCheckoutBalance,
    profileBalance
  };
}

/**
 * Async helper to fetch guest ledger entries directly from Firestore if not in state
 */
export async function fetchGuestLedgerEntries(hotelId: string, guestId: string): Promise<LedgerEntry[]> {
  if (!hotelId || !guestId) return [];
  try {
    const ledgerRef = collection(db, 'hotels', hotelId, 'ledger');
    const q = query(ledgerRef, where('guestId', '==', guestId));
    const snap = await getDocs(q);
    return snap.docs.map(doc => ({ id: doc.id, ...doc.data() } as LedgerEntry));
  } catch (err) {
    console.error('Failed to fetch guest ledger entries:', err);
    return [];
  }
}

const SPECIAL_RESERVATION_IDS = new Set([
  'CORPORATE_SETTLEMENT',
  'CORPORATE_CHARGE',
  'BULK_SETTLEMENT',
  'MANUAL_ADJUSTMENT',
  'CORP_TRANSFER'
]);

export function isSpecialNonReservationId(resId?: string | null): boolean {
  if (!resId) return false;
  return SPECIAL_RESERVATION_IDS.has(resId) || resId.startsWith('CORP_') || resId.startsWith('CORPORATE_');
}

/**
 * Filters out invalid/corrupted ledger entries and orphaned entries whose parent reservation was deleted.
 */
export function reconcileLedgerEntries(
  ledgerEntries: LedgerEntry[],
  reservations: Reservation[],
  reservationsLoaded = false
): LedgerEntry[] {
  const resIdSet = new Set(reservations.map(r => r.id).filter(Boolean));
  return ledgerEntries.filter(e => {
    if (!validateLedgerTransaction(e).isValid) return false;
    if (
      reservationsLoaded &&
      e.reservationId &&
      !isSpecialNonReservationId(e.reservationId) &&
      !resIdSet.has(e.reservationId)
    ) {
      return false;
    }
    return true;
  });
}

/**
 * Filters out orphaned ledger-originated finance records whose linked ledger entry or reservation was deleted/purged,
 * while preserving legitimate manual entries, PO payments, supplier payments, F&B revenue, and corporate settlements.
 */
export function reconcileFinanceRecords(
  records: FinanceRecord[],
  ledgerEntries: LedgerEntry[],
  reservations: Reservation[],
  options: { ledgerLoaded?: boolean; reservationsLoaded?: boolean } = {}
): FinanceRecord[] {
  const { ledgerLoaded = false, reservationsLoaded = false } = options;
  const resIdSet = new Set(reservations.map(r => r.id).filter(Boolean));
  const ledgerById = new Map<string, LedgerEntry>();
  ledgerEntries.forEach(le => {
    if (le.id) ledgerById.set(le.id, le);
  });

  const fbIncomeRecords = records.filter(
    r => r.type === 'income' && r.category === 'F & B Revenue'
  );

  const getRecordTimeMs = (rec: any): number => {
    const ts = rec?.timestamp || rec?.createdAt;
    if (!ts) return 0;
    if (typeof ts?.toDate === 'function') {
      try { return ts.toDate().getTime(); } catch { return 0; }
    }
    if (typeof ts?.seconds === 'number') return ts.seconds * 1000;
    const ms = new Date(ts).getTime();
    return Number.isNaN(ms) ? 0 : ms;
  };

  const extractFbBillTag = (desc?: string): string | null => {
    if (!desc) return null;
    const m = desc.match(/Bill\s*#(FB-[A-Za-z0-9-]+)/i);
    return m ? m[1].toUpperCase() : null;
  };

  return records.filter(r => {
    const recResId = (r as any).reservationId as string | undefined | null;
    if (
      reservationsLoaded &&
      recResId &&
      !isSpecialNonReservationId(recResId) &&
      !resIdSet.has(recResId)
    ) {
      return false;
    }

    const isLedgerOriginated = Boolean(
      r.referenceId &&
      ('guestId' in r || 'reservationId' in r) &&
      (r.category === 'Room Revenue' || r.category === 'Other') &&
      !(r.description || '').startsWith('PO Payment:')
    );

    if (isLedgerOriginated && r.referenceId) {
      const linkedLedger = ledgerById.get(r.referenceId);
      if (ledgerLoaded && !linkedLedger) {
        return false;
      }
      if (linkedLedger) {
        if (!validateLedgerTransaction(linkedLedger).isValid) {
          return false;
        }
        if (
          reservationsLoaded &&
          linkedLedger.reservationId &&
          !isSpecialNonReservationId(linkedLedger.reservationId) &&
          !resIdSet.has(linkedLedger.reservationId)
        ) {
          return false;
        }
      }

      // Deduplicate legacy duplicate pairs where F&B posted both an 'F & B Revenue' record
      // and a ledger-mirrored 'Room Revenue' ('F & B Direct Payment ...') record for the same payment.
      if (
        r.type === 'income' &&
        r.category === 'Room Revenue' &&
        (r.description || '').startsWith('F & B Direct Payment')
      ) {
        const rAmt = Number(r.amount) || 0;
        const rTs = getRecordTimeMs(r);
        const rBillTag = extractFbBillTag(r.description);

        const hasMatchingFbRecord = fbIncomeRecords.some(fb => {
          if (fb.id === r.id) return false;
          if (fb.referenceId && linkedLedger?.referenceId && linkedLedger.referenceId.startsWith(`${fb.referenceId}_`)) {
            return true;
          }
          const fbAmt = Number(fb.amount) || 0;
          if (Math.abs(fbAmt - rAmt) >= 0.01) return false;
          if (rBillTag) {
            const fbBillTag = extractFbBillTag(fb.description);
            if (fbBillTag && fbBillTag === rBillTag) return true;
          }
          const fbTs = getRecordTimeMs(fb);
          if (rTs && fbTs && Math.abs(rTs - fbTs) <= 120000) {
            return true;
          }
          return false;
        });

        if (hasMatchingFbRecord) {
          return false;
        }
      }
    }

    return true;
  });
}

/**
 * Returns true if a ledger entry represents an actual money payment collected
 * (individual folio payment, corporate settlement, or non-transfer city ledger payment).
 */
export function isActualPaymentLedgerEntry(e: LedgerEntry): boolean {
  if (e.type !== 'credit') return false;
  const cat = (e.category || '').toLowerCase();
  const desc = (e.description || '').toLowerCase();
  if (cat === 'payment' || cat === 'corporate_payment') return true;
  if (cat === 'city_ledger' && !desc.includes('transfer')) return true;
  return false;
}
