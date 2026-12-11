import { Guest, Reservation, Hotel, LedgerEntry } from '../types';
import { calculateGuestAccount, calculateReservationAccount, GuestAccountSummary } from './financialUtils';
import { round2, toKobo } from '../modules/shared/folioSummary';

const fmt2 = (val: number) =>
  round2(val).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });

export interface AuditMismatchReport {
  guestId: string;
  guestName: string;
  calculatedAccount: GuestAccountSummary;
  storedLedgerBalance?: number;
  hasMismatch: boolean;
  discrepancies: string[];
}

/**
 * Diagnostic utility to audit guest account balances across modules
 */
export function auditGuestAccount(
  guest: Guest,
  reservations: Reservation[],
  hotel: Hotel | null,
  ledgerEntries?: LedgerEntry[]
): AuditMismatchReport {
  const account = calculateGuestAccount(guest, reservations, hotel, ledgerEntries);
  const discrepancies: string[] = [];

  const storedBalance = guest.ledgerBalance || 0;
  if (Math.abs(toKobo(account.outstandingBalance) - toKobo(storedBalance)) > 0) {
    discrepancies.push(
      `Guest Card stored balance (₦${fmt2(storedBalance)}) does not match transaction engine calculated balance (₦${fmt2(account.outstandingBalance)})`
    );
  }

  // Audit reservations for this guest
  const matchingRes = reservations.filter(r => r.guestId === guest.id && r.status !== 'cancelled');
  matchingRes.forEach(r => {
    const resAcc = calculateReservationAccount(r, hotel, ledgerEntries);
    if (r.ledgerBalance !== undefined && Math.abs(toKobo(r.ledgerBalance) - toKobo(resAcc.outstandingBalance)) > 0) {
      discrepancies.push(
        `Reservation #${r.id.slice(-6).toUpperCase()} stored ledgerBalance (₦${fmt2(r.ledgerBalance || 0)}) does not match engine balance (₦${fmt2(resAcc.outstandingBalance)})`
      );
    }
  });

  const hasMismatch = discrepancies.length > 0;
  if (hasMismatch) {
    console.warn(`[Financial Audit Discrepancy Detected for Guest: ${guest.name} (${guest.id})]`, discrepancies);
  }

  return {
    guestId: guest.id,
    guestName: guest.name,
    calculatedAccount: account,
    storedLedgerBalance: storedBalance,
    hasMismatch,
    discrepancies
  };
}

/**
 * Diagnostic utility to audit all guests in the system
 */
export function auditAllGuestAccounts(
  guests: Guest[],
  reservations: Reservation[],
  hotel: Hotel | null,
  ledgerEntries?: LedgerEntry[]
): AuditMismatchReport[] {
  return guests.map(g => auditGuestAccount(g, reservations, hotel, ledgerEntries));
}
