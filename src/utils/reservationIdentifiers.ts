export interface ReservationIdentifierLike {
  id?: string | null;
  confirmationNumber?: string | null;
  bookingReference?: string | null;
  bookingRef?: string | null;
  confirmationCode?: string | null;
  reservationNumber?: string | null;
  receiptNumber?: string | null;
  corporateReference?: string | null;
  folioNumber?: string | null;
}

const PREFIX_PATTERN = /^(?:CONF|RES|FOL|REF|BOOKING)[\s#:-]*/i;

/**
 * Returns the confirmation number using the exact existing PMS display convention:
 * stored explicit code if present, otherwise first 8 characters of reservation ID uppercase.
 * Does NOT alter how confirmation numbers are generated or persisted.
 */
export function getConfirmationNumber(res?: ReservationIdentifierLike | null): string {
  if (!res) return '';
  const explicit =
    res.confirmationNumber ||
    res.bookingReference ||
    res.bookingRef ||
    res.confirmationCode ||
    res.reservationNumber;
  if (explicit && String(explicit).trim()) {
    return String(explicit).trim().toUpperCase();
  }
  const id = String(res.id || '').trim();
  return id ? id.slice(0, 8).toUpperCase() : '';
}

/**
 * Returns the Official Guest Receipt number (`#<last8>` uppercase) matching ReceiptGenerator.
 */
export function getReceiptNumber(res?: ReservationIdentifierLike | null): string {
  if (!res) return '';
  if (res.receiptNumber && String(res.receiptNumber).trim()) {
    const raw = String(res.receiptNumber).trim().toUpperCase();
    return raw.startsWith('#') ? raw : `#${raw}`;
  }
  const id = String(res.id || '').trim();
  return id ? `#${id.slice(-8).toUpperCase()}` : '';
}

/**
 * Returns the short folio/reservation suffix (`<last6>` uppercase) matching GuestFolio & Debt Ledger.
 */
export function getShortReservationCode(res?: ReservationIdentifierLike | null): string {
  if (!res) return '';
  const id = String(res.id || '').trim();
  return id ? id.slice(-6).toUpperCase() : '';
}

/**
 * Normalizes a reservation identifier query by stripping display prefixes
 * (#, Res #, FOL-, CONF-, spaces, hyphens) and uppercasing.
 */
export function normalizeIdentifierQuery(raw: string): string {
  if (!raw || typeof raw !== 'string') return '';
  let cleaned = raw.trim().toUpperCase();
  cleaned = cleaned.replace(/^#+/, '').trim();
  // Strip repeated prefixes like "Res #", "CONF-", "FOL-"
  for (let i = 0; i < 2; i++) {
    cleaned = cleaned.replace(PREFIX_PATTERN, '').replace(/^#+/, '').trim();
  }
  return cleaned.replace(/[\s\-]+/g, '');
}

/**
 * Folds visually ambiguous zero ('0') and letter 'O' in serif email fonts
 * (e.g., 370TJAIo / 370TJAIO vs 370TJAI0) without corrupting normal text searches.
 */
function foldVisualAmbiguity(token: string): string {
  return token.replace(/0/g, 'O');
}

function collectNormalizedCandidates(res: ReservationIdentifierLike): string[] {
  const rawValues: Array<string | null | undefined> = [
    res.id,
    res.id ? String(res.id).slice(0, 8) : undefined,
    res.id ? String(res.id).slice(-8) : undefined,
    res.id ? String(res.id).slice(-6) : undefined,
    res.confirmationNumber,
    res.bookingReference,
    res.bookingRef,
    res.confirmationCode,
    res.reservationNumber,
    res.receiptNumber,
    res.corporateReference,
    res.folioNumber,
  ];

  const seen = new Set<string>();
  for (const val of rawValues) {
    if (!val) continue;
    const norm = normalizeIdentifierQuery(String(val));
    if (norm) seen.add(norm);
  }
  return Array.from(seen);
}

/**
 * Read-only identifier matcher supporting full reservation IDs, confirmation numbers
 * (first 8 chars), official receipt numbers (#last8), short reservation codes (Res #last6, FOL-last6),
 * corporate references, and explicit stored confirmation/booking fields.
 * Rejects non-contiguous false positives caused by subsequence fuzzy matching.
 */
export function matchesReservationIdentifier(
  res: ReservationIdentifierLike | null | undefined,
  rawQuery: string | null | undefined
): boolean {
  if (!res || !rawQuery) return false;
  const normQuery = normalizeIdentifierQuery(String(rawQuery));
  if (normQuery.length < 3) return false;

  const candidates = collectNormalizedCandidates(res);
  if (candidates.length === 0) return false;

  const foldedQuery = normQuery.length >= 6 ? foldVisualAmbiguity(normQuery) : '';

  for (const candidate of candidates) {
    if (candidate === normQuery) return true;
    if (normQuery.length >= 4 && candidate.includes(normQuery)) return true;
    if (foldedQuery) {
      const foldedCandidate = foldVisualAmbiguity(candidate);
      if (foldedCandidate === foldedQuery || foldedCandidate.includes(foldedQuery)) {
        return true;
      }
    }
  }

  return false;
}
