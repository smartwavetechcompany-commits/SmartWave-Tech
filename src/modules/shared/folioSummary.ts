/**
 * SINGLE SOURCE OF TRUTH — Pure Read-Only Folio, Receipt & Email Financial Summary
 *
 * ZERO external imports so this module executes identically in:
 *  - Native Node 22 ESM (`node server.ts` / `node server.js`)
 *  - `tsx` test runners
 *  - Vite / React browser bundles
 *
 * STRICT GUARANTEES:
 *  - Purely read-only: NEVER mutates ledger entries, reservations, or database records.
 *  - Derives every total and line item strictly from posted ledger entries (the exact
 *    source of truth behind the ledger running balance).
 *  - Never invents unposted lines by subtracting reservation totals.
 *  - Never double-counts ancillary/F&B charges.
 *  - Classifies Room Transfer price adjustments (both downgrade credits and upgrade debits)
 *    as RATE ADJUSTMENTS — never as cash payments, money transfers, "paid", or "total spent".
 */

export type FolioLineItemKind =
  | "room"
  | "extension"
  | "ancillary"
  | "tax"
  | "rate_adjustment"
  | "discount"
  | "payment"
  | "transfer"
  | "reversal"
  | "refund"
  | "linked_allocation";

export interface FolioSummaryLineItem {
  id: string;
  kind: FolioLineItemKind;
  type: "debit" | "credit";
  category: string;
  description: string;
  displayDescription: string;
  amount: number; // Always positive magnitude
  signedAmount: number; // Effect on charges/balance
  timestamp?: any;
  outletName?: string;
  billNumber?: string;
  referenceCode?: string;
  paymentMethod?: string;
  directPaidAmount?: number;
  isInclusiveTax?: boolean;
  isUpgradeAdjustment?: boolean;
  raw: Record<string, any>;
}

export interface FolioSummary {
  /** Posted accommodation charges (room nights + real posted stay extensions, excluding rate adjustments) */
  roomCharges: number;
  /** Posted F&B, restaurant, laundry, service, and other incidental charges */
  ancillaryCharges: number;
  /** Posted tax debits (exclusive + inclusive) */
  taxes: number;
  exclusiveTaxes: number;
  inclusiveTaxes: number;
  /** Gross charges before rate adjustments & discounts (= roomCharges + ancillaryCharges + taxes) */
  grossTotal: number;
  /**
   * Net signed rate adjustments from room transfers / rate corrections:
   * - Negative for transfer to a cheaper room (e.g. -19,700)
   * - Positive for transfer to a more expensive room / upgrade (e.g. +25,000)
   * - 0 when no price difference
   */
  rateAdjustments: number;
  /** Magnitude of credit rate adjustments (downgrades) */
  rateAdjustmentReductions: number;
  /** Magnitude of debit rate adjustments (upgrades) */
  rateAdjustmentIncreases: number;
  /** Posted discount / promotional concession credits */
  discounts: number;
  /** City ledger / corporate balance transfer credits (excludes room-transfer rate adjustments) */
  cityLedgerTransfers: number;
  /** Posted reversal credits */
  reversals: number;
  /** Net charges after rate adjustments and discounts (= grossTotal + rateAdjustments - discounts) */
  netCharges: number;
  /** Real money / deposit / card / bank payments received ONLY (excludes rate adjustments, discounts, transfers) */
  paymentsReceived: number;
  /** Refunds issued (excluding internal linked-room credit allocations) */
  refunds: number;
  /** Linked-room master credit allocations */
  linkedRoomAllocations: number;
  /** Net real payments retained (= max(0, paymentsReceived - refunds)) */
  netPaymentsReceived: number;
  /** Sum of all non-refund debits in the ledger (including positive upgrade adjustments) */
  rawLedgerDebits: number;
  /** Sum of all credits in the ledger (payments + rate adjustment credits + discounts + transfers + reversals) */
  rawLedgerCredits: number;
  /**
   * Signed ledger balance matching the chronological ledger running balance:
   *  - Positive = guest owes money
   *  - 0 = settled
   *  - Negative = credit balance (overpaid)
   */
  balanceDue: number;
  /** Non-negative amount currently owed (= max(0, balanceDue)) */
  amountOwed: number;
  /** Non-negative credit / overpayment balance (= max(0, -balanceDue)) */
  creditBalance: number;
  /** Structured line items derived purely from posted ledger entries */
  lineItems: FolioSummaryLineItem[];
  hasEntries: boolean;
}

export interface ComputeFolioSummaryOptions {
  /** Current room number on the reservation, used for display-only room transfer history labels */
  currentRoomNumber?: string | null;
  /** Reservation status (used to preserve existing no_show / cancelled penalty-only liability rule) */
  reservationStatus?: string | null;
}

export function roundHalfUp(n: number, decimals: number = 2): number {
  const num = Number(n);
  if (!Number.isFinite(num) || num === 0) return 0;
  const safeDecimals = Math.max(0, Math.min(8, Math.floor(Number(decimals) || 0)));
  const sign = num < 0 ? -1 : 1;
  const abs = Math.abs(num);
  if (abs < 1e-12) return 0;
  const str = abs.toString();
  let scaled: number;
  if (str.includes('e') || str.includes('E')) {
    const [coeff, expStr] = str.toLowerCase().split('e');
    scaled = Number(`${coeff}e${Number(expStr) + safeDecimals}`);
  } else {
    scaled = Number(`${str}e+${safeDecimals}`);
  }
  const factor = Math.pow(10, safeDecimals);
  const roundedInt = Math.round(scaled);
  return roundedInt === 0 ? 0 : (sign * roundedInt) / factor;
}

export function toKobo(n: number): number {
  const num = Number(n);
  if (!Number.isFinite(num) || num === 0) return 0;
  const sign = num < 0 ? -1 : 1;
  const abs = Math.abs(num);
  if (abs < 1e-12) return 0;
  const str = abs.toString();
  let scaled: number;
  if (str.includes('e') || str.includes('E')) {
    const [coeff, expStr] = str.toLowerCase().split('e');
    scaled = Number(`${coeff}e${Number(expStr) + 2}`);
  } else {
    scaled = Number(`${str}e+2`);
  }
  const kobo = Math.round(scaled);
  return kobo === 0 ? 0 : sign * kobo;
}

export function round2(n: number): number {
  const k = toKobo(n);
  return k === 0 ? 0 : k / 100;
}

export function fromKobo(k: number): number {
  const rounded = Math.round(Number(k) || 0);
  return rounded === 0 ? 0 : rounded / 100;
}

export function sumKobo(amounts: number[]): number {
  let total = 0;
  for (const amt of amounts) {
    total += toKobo(amt);
  }
  return fromKobo(total);
}

export function isSettledKobo(balance: number): boolean {
  return Math.abs(toKobo(balance)) === 0;
}

function toSafeStr(val: unknown, fallback = ""): string {
  if (typeof val === "string") return val;
  if (val && typeof val === "object") {
    const obj = val as Record<string, unknown>;
    return String(obj.name || obj.text || obj.description || fallback);
  }
  return val === null || val === undefined ? fallback : String(val);
}

const CURRENCY_SYMBOLS: Record<string, string> = {
  NGN: "₦",
  USD: "$",
  EUR: "€",
  GBP: "£",
  CAD: "CA$",
  AUD: "A$",
  ZAR: "R",
  KES: "KSh",
  GHS: "₵",
};

/**
 * Single shared PMS currency formatter used consistently across Folio, Booking Row,
 * Guest Profile, Official Receipt (PDF/print/on-screen), and all outgoing emails.
 *
 * Uses `₦` with thousands separators (e.g. `₦151,500`, `-₦19,700`, `₦81,800`).
 * Omits `.00` on whole numbers while preserving non-zero fractional kobo/cents.
 */
export function formatPMSCurrency(
  amount: number | undefined | null,
  currencyCode: string = "NGN",
  exchangeRate: number = 1500,
  options?: { convertFromBase?: boolean; forcePlusSign?: boolean }
): string {
  if (amount === undefined || amount === null || !Number.isFinite(Number(amount))) {
    return "";
  }
  const code = String(currencyCode || "NGN").trim().toUpperCase();
  const safeRate = Number.isFinite(exchangeRate) && exchangeRate > 0 ? exchangeRate : 1500;
  let value = Number(amount);
  if (options?.convertFromBase && code === "USD") {
    value = value / safeRate;
  }

  const roundedSigned = round2(value);
  const isNegative = roundedSigned < 0;
  const rounded = Math.abs(roundedSigned);

  const formattedNum = rounded.toLocaleString("en-US", {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  });

  const symbol = CURRENCY_SYMBOLS[code] || `${code} `;
  const sign = isNegative ? "-" : options?.forcePlusSign && rounded > 0 ? "+" : "";
  return `${sign}${symbol}${formattedNum}`;
}

/**
 * Matches existing ledger validity rules (pure read-only filter).
 */
export function isValidPostedLedgerEntry(entry: Record<string, any> | null | undefined): boolean {
  if (!entry || typeof entry !== "object") return false;
  if (entry.voided === true || String(entry.status || "").toLowerCase() === "voided") return false;
  if (entry.isVirtual === true) return false;

  const source = String(entry.source || entry.sourceModule || entry.type_source || "").toLowerCase();
  if (
    source === "projection" ||
    source === "forecast" ||
    source === "preview" ||
    source === "simulation"
  ) {
    return false;
  }

  const category = toSafeStr(entry.category).toLowerCase();
  const type = String(entry.type || "").toLowerCase();
  const description = toSafeStr(entry.description).toLowerCase();

  if (type === "credit" && category === "refund") return false;
  if (
    description.includes("room charge refund") ||
    description.includes("early checkout adjustment") ||
    description.includes("projected room rate adjustment") ||
    description.includes("correction credit")
  ) {
    return false;
  }

  return true;
}

/**
 * Display-level / derived classification helper:
 * Identifies whether a posted ledger entry is a RATE ADJUSTMENT (e.g. from a Room Transfer
 * to a cheaper or more expensive room) rather than a real cash/deposit payment or money transfer.
 *
 * Does NOT require renaming any stored `type` or `category` in Firestore.
 */
export function isRateAdjustmentEntry(tx: Record<string, any> | null | undefined): boolean {
  if (!tx || typeof tx !== "object") return false;
  const type = String(tx.type || "").toLowerCase();
  const cat = toSafeStr(tx.category).toLowerCase().trim();
  const desc = toSafeStr(tx.description).toLowerCase();

  // Real payments, discounts, reversals, refunds, and city_ledger settlements are never rate adjustments
  if (
    cat === "payment" ||
    cat === "corporate_payment" ||
    cat === "deposit" ||
    cat === "city_ledger" ||
    cat === "refund" ||
    cat === "discount" ||
    cat === "reversal" ||
    cat === "tax"
  ) {
    return false;
  }
  if (
    desc.includes("discount") ||
    desc.includes("promo") ||
    desc.includes("concession") ||
    desc.startsWith("reversal") ||
    desc.includes("reversal:")
  ) {
    return false;
  }

  // 1. Any credit posted under category 'room' (e.g. Room Transfer downgrade price adjustment)
  if (type === "credit" && cat === "room") {
    return true;
  }

  // 2. Any debit posted under category 'room' for a Room Transfer upgrade / explicit price adjustment
  if (
    type === "debit" &&
    cat === "room" &&
    (desc.includes("room transfer") ||
      desc.includes("price adj") ||
      desc.includes("rate adjustment"))
  ) {
    return true;
  }

  // 3. Explicit rate_adjustment category or room transfer credit with adjustment wording
  if (
    (cat === "rate_adjustment" || cat === "adjustment") &&
    (desc.includes("room transfer") || desc.includes("price adj") || desc.includes("rate adjustment"))
  ) {
    return true;
  }

  return false;
}

/**
 * Returns the signed financial impact of a rate adjustment entry on stay charges:
 * - Negative for downgrade credits (e.g. -19,700)
 * - Positive for upgrade debits (e.g. +25,000)
 */
export function getRateAdjustmentSignedAmount(tx: Record<string, any>): number {
  const amt = Math.abs(Number(tx?.amount) || 0);
  if (amt <= 0.005) return 0;
  return String(tx?.type || "").toLowerCase() === "credit" ? -amt : amt;
}

/**
 * Formats a clean, human-readable display label for a rate adjustment entry
 * without mutating the stored ledger description.
 *
 * Examples:
 * - Downgrade: "Rate Adjustment - Room Transfer 209 -> 103"
 * - Upgrade:   "Rate Adjustment (upgrade) - Room Transfer 209 -> 301"
 */
export function formatRateAdjustmentLabel(tx: Record<string, any>): string {
  const rawDesc = toSafeStr(tx?.description);
  const isUpgrade = String(tx?.type || "").toLowerCase() === "debit";
  const match = rawDesc.match(/from\s+(?:room\s+)?([a-zA-Z0-9-]+)\s+to\s+(?:room\s+)?([a-zA-Z0-9-]+)/i);

  if (match) {
    const fromRoom = match[1];
    const toRoom = match[2];
    return isUpgrade
      ? `Rate Adjustment (upgrade) - Room Transfer ${fromRoom} -> ${toRoom}`
      : `Rate Adjustment - Room Transfer ${fromRoom} -> ${toRoom}`;
  }

  return isUpgrade ? "Rate Adjustment (upgrade)" : "Rate Adjustment - Room Transfer";
}

/**
 * Formats a room charge line item description for display on receipts and emails so it reflects
 * the current room AND clearly shows original room transfer history, WITHOUT modifying stored
 * ledger descriptions.
 *
 * Example:
 *  Input:  "Room Charge: Room 209 (Night of Dec 01, 2026)", currentRoomNumber = "103"
 *  Output: "Room Charge (Night of Dec 01, 2026) - originally Room 209, transferred to Room 103"
 */
export function formatRoomChargeDisplayLabel(
  rawDescription: unknown,
  currentRoomNumber?: string | null
): string {
  const cleaned = toSafeStr(rawDescription)
    .replace(/\s*[\[(]\s*(?:inclusive|exclusive|incl\.?|excl\.?)\s*[\])]/gi, "")
    .replace(/\s{2,}/g, " ")
    .trim();

  const targetRoom = currentRoomNumber ? String(currentRoomNumber).trim() : "";
  if (!cleaned || !targetRoom) return cleaned;

  // Already formatted with transfer history
  if (/transferred to room/i.test(cleaned)) return cleaned;

  // Match "Room 209" (never matching generic prefixes like "Room Charge", "Room Service", "Room Transfer")
  const roomRefMatch = cleaned.match(
    /\bRoom\s+(?!(?:Charge|Charges|Service|Transfer|Stay|Rate|Tax|Fee|Night|Extension|Upgrade|Downgrade)\b)([a-zA-Z0-9-]+)\b/i
  );
  if (!roomRefMatch) return cleaned;

  const originalRoom = roomRefMatch[1].trim();
  if (!originalRoom || originalRoom.toLowerCase() === targetRoom.toLowerCase()) {
    return cleaned;
  }

  // Strip ": Room 209" or "- Room 209" or "Room 209" cleanly while preserving prefix ("Room Charge") and night details
  const escapedRoom = originalRoom.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const withoutOldRoom = cleaned
    .replace(new RegExp(`:\\s*Room\\s+${escapedRoom}\\b`, "i"), "")
    .replace(new RegExp(`\\s*[-–—]\\s*Room\\s+${escapedRoom}\\b`, "i"), "")
    .replace(new RegExp(`\\bRoom\\s+${escapedRoom}\\b\\s*`, "i"), "")
    .replace(/\s{2,}/g, " ")
    .trim();

  const baseText = withoutOldRoom || "Room Charge";
  return `${baseText} - originally Room ${originalRoom}, transferred to Room ${targetRoom}`;
}

function isPenaltyEntry(entry: Record<string, any>): boolean {
  const cat = toSafeStr(entry.category).toLowerCase();
  const chargeType = toSafeStr(entry.chargeType).toLowerCase();
  const desc = toSafeStr(entry.description).toLowerCase();
  if (cat === "no_show_penalty" || chargeType === "no_show_penalty") return true;
  if (cat === "cancellation_fee" || chargeType === "cancellation_fee") return true;
  if (cat === "penalty") return true;
  return (
    desc.includes("no-show penalty") ||
    desc.includes("no show penalty") ||
    desc.includes("cancellation fee") ||
    desc.includes("cancellation penalty")
  );
}

function isDiscountCredit(entry: Record<string, any>): boolean {
  const cat = toSafeStr(entry.category).toLowerCase();
  const desc = toSafeStr(entry.description).toLowerCase();
  return (
    cat === "discount" ||
    desc.includes("discount") ||
    desc.includes("promo") ||
    desc.includes("concession")
  );
}

function isReversalCredit(entry: Record<string, any>): boolean {
  const cat = toSafeStr(entry.category).toLowerCase();
  const desc = toSafeStr(entry.description).toLowerCase();
  return cat === "reversal" || desc.startsWith("reversal") || desc.includes("reversal:");
}

function isCityLedgerTransferCredit(entry: Record<string, any>): boolean {
  if (isRateAdjustmentEntry(entry)) return false;
  if (isDiscountCredit(entry) || isReversalCredit(entry)) return false;
  const cat = toSafeStr(entry.category).toLowerCase();
  const desc = toSafeStr(entry.description).toLowerCase();
  if (cat === "payment" || cat === "corporate_payment" || cat === "deposit") return false;
  return cat === "transfer" || cat === "city_ledger" || desc.includes("city ledger");
}

function isLinkedRoomCreditAllocation(entry: Record<string, any>): boolean {
  const desc = toSafeStr(entry.description).toLowerCase();
  return desc.includes("linked room") || desc.includes("master credit applied");
}

function isStayExtensionDebit(entry: Record<string, any>): boolean {
  const desc = toSafeStr(entry.description).toLowerCase();
  const chargeType = toSafeStr(entry.chargeType).toLowerCase();
  return (
    chargeType === "stay_extension" ||
    chargeType === "extension" ||
    desc.includes("stay extension") ||
    desc.includes("[extension]") ||
    desc.includes("extension night")
  );
}

/**
 * SINGLE SOURCE OF TRUTH: Computes all folio, receipt, booking row, guest profile, and email
 * summary totals purely from posted ledger entries.
 *
 * Guarantees `balanceDue` matches the exact chronological ledger running balance.
 */
export function computeFolioSummary(
  ledgerEntries: Array<Record<string, any>> = [],
  options: ComputeFolioSummaryOptions = {}
): FolioSummary {
  const currentRoomNumber = options.currentRoomNumber || undefined;
  const resStatus = String(options.reservationStatus || "").toLowerCase();
  const isNoShowOrCancelled = resStatus === "no_show" || resStatus === "cancelled";

  const validEntries = Array.isArray(ledgerEntries)
    ? ledgerEntries.filter(isValidPostedLedgerEntry)
    : [];

  let roomChargesKobo = 0;
  let ancillaryChargesKobo = 0;
  let taxesKobo = 0;
  let exclusiveTaxesKobo = 0;
  let inclusiveTaxesKobo = 0;
  let rateAdjustmentReductionsKobo = 0;
  let rateAdjustmentIncreasesKobo = 0;
  let discountsKobo = 0;
  let cityLedgerTransfersKobo = 0;
  let reversalsKobo = 0;
  let paymentsReceivedKobo = 0;
  let refundsKobo = 0;
  let linkedRoomAllocationsKobo = 0;
  let rawLedgerDebitsKobo = 0;
  let rawLedgerCreditsKobo = 0;

  const lineItems: FolioSummaryLineItem[] = [];

  for (let i = 0; i < validEntries.length; i++) {
    const e = validEntries[i];
    const amtKobo = toKobo(Number(e.amount));
    if (amtKobo <= 0) continue;
    const amt = fromKobo(amtKobo);

    const type = String(e.type || "").toLowerCase();
    const cat = toSafeStr(e.category).toLowerCase().trim();
    const desc = toSafeStr(e.description);
    const descLower = desc.toLowerCase();
    const chargeType = toSafeStr(e.chargeType).toLowerCase();
    const id = String(e.id || `entry-${i}`);

    if (type === "debit") {
      if (cat === "refund") {
        if (isLinkedRoomCreditAllocation(e)) {
          linkedRoomAllocationsKobo += amtKobo;
          lineItems.push({
            id,
            kind: "linked_allocation",
            type: "debit",
            category: cat,
            description: desc,
            displayDescription: desc,
            amount: amt,
            signedAmount: amt,
            timestamp: e.timestamp,
            referenceCode: e.referenceCode,
            raw: e,
          });
        } else {
          refundsKobo += amtKobo;
          lineItems.push({
            id,
            kind: "refund",
            type: "debit",
            category: cat,
            description: desc,
            displayDescription: desc,
            amount: amt,
            signedAmount: amt,
            timestamp: e.timestamp,
            referenceCode: e.referenceCode,
            paymentMethod: e.paymentMethod,
            raw: e,
          });
        }
        continue;
      }

      // Preserve No-Show / Cancelled liability rule: only explicitly posted penalties create charge debt
      if (isNoShowOrCancelled && !isPenaltyEntry(e)) {
        continue;
      }

      rawLedgerDebitsKobo += amtKobo;

      // Positive room-transfer upgrade adjustment (debit)
      if (isRateAdjustmentEntry(e)) {
        rateAdjustmentIncreasesKobo += amtKobo;
        lineItems.push({
          id,
          kind: "rate_adjustment",
          type: "debit",
          category: cat,
          description: desc,
          displayDescription: formatRateAdjustmentLabel(e),
          amount: amt,
          signedAmount: amt,
          timestamp: e.timestamp,
          referenceCode: e.referenceCode,
          isUpgradeAdjustment: true,
          raw: e,
        });
        continue;
      }

      if (cat === "tax") {
        const isInclusive = descLower.includes("inclusive");
        taxesKobo += amtKobo;
        if (isInclusive) inclusiveTaxesKobo += amtKobo;
        else exclusiveTaxesKobo += amtKobo;
        lineItems.push({
          id,
          kind: "tax",
          type: "debit",
          category: cat,
          description: desc,
          displayDescription: desc
            .replace(/\s*[\[(]\s*(?:inclusive|exclusive|incl\.?|excl\.?)\s*[\])]/gi, "")
            .replace(/\s{2,}/g, " ")
            .trim(),
          amount: amt,
          signedAmount: amt,
          timestamp: e.timestamp,
          isInclusiveTax: isInclusive,
          raw: e,
        });
        continue;
      }

      const isAncillaryCat =
        cat === "f & b" ||
        cat === "f&b" ||
        cat === "restaurant" ||
        cat === "food" ||
        cat === "drink" ||
        cat === "bar" ||
        cat === "laundry" ||
        cat === "spa" ||
        cat === "service" ||
        cat === "ancillary" ||
        cat === "minibar" ||
        cat === "other" ||
        cat === "penalty" ||
        cat === "no_show_penalty" ||
        cat === "cancellation_fee";

      const isRoomDebit =
        !isAncillaryCat &&
        (cat === "room" ||
          chargeType === "room_rate" ||
          chargeType === "overstay" ||
          chargeType === "stay_extension" ||
          chargeType === "extension");

      if (isRoomDebit) {
        roomChargesKobo += amtKobo;
        const isExt = isStayExtensionDebit(e);
        lineItems.push({
          id,
          kind: isExt ? "extension" : "room",
          type: "debit",
          category: cat,
          description: desc,
          displayDescription: formatRoomChargeDisplayLabel(desc, currentRoomNumber),
          amount: amt,
          signedAmount: amt,
          timestamp: e.timestamp,
          referenceCode: e.referenceCode,
          raw: e,
        });
      } else {
        ancillaryChargesKobo += amtKobo;
        lineItems.push({
          id,
          kind: "ancillary",
          type: "debit",
          category: cat,
          description: desc,
          displayDescription: desc
            .replace(/\s*[\[(]\s*(?:inclusive|exclusive|incl\.?|excl\.?)\s*[\])]/gi, "")
            .replace(/\s{2,}/g, " ")
            .trim(),
          amount: amt,
          signedAmount: amt,
          timestamp: e.timestamp,
          outletName: e.outletName,
          billNumber: e.billNumber,
          referenceCode: e.referenceCode,
          directPaidAmount: e.directPaidAmount,
          raw: e,
        });
      }
    } else if (type === "credit") {
      rawLedgerCreditsKobo += amtKobo;

      if (isRateAdjustmentEntry(e)) {
        rateAdjustmentReductionsKobo += amtKobo;
        lineItems.push({
          id,
          kind: "rate_adjustment",
          type: "credit",
          category: cat,
          description: desc,
          displayDescription: formatRateAdjustmentLabel(e),
          amount: amt,
          signedAmount: -amt,
          timestamp: e.timestamp,
          referenceCode: e.referenceCode,
          isUpgradeAdjustment: false,
          raw: e,
        });
      } else if (isDiscountCredit(e)) {
        discountsKobo += amtKobo;
        lineItems.push({
          id,
          kind: "discount",
          type: "credit",
          category: cat,
          description: desc,
          displayDescription: desc,
          amount: amt,
          signedAmount: -amt,
          timestamp: e.timestamp,
          referenceCode: e.referenceCode,
          raw: e,
        });
      } else if (isReversalCredit(e)) {
        reversalsKobo += amtKobo;
        lineItems.push({
          id,
          kind: "reversal",
          type: "credit",
          category: cat,
          description: desc,
          displayDescription: desc,
          amount: amt,
          signedAmount: -amt,
          timestamp: e.timestamp,
          referenceCode: e.referenceCode,
          raw: e,
        });
      } else if (isCityLedgerTransferCredit(e)) {
        cityLedgerTransfersKobo += amtKobo;
        lineItems.push({
          id,
          kind: "transfer",
          type: "credit",
          category: cat,
          description: desc,
          displayDescription: desc,
          amount: amt,
          signedAmount: -amt,
          timestamp: e.timestamp,
          referenceCode: e.referenceCode,
          raw: e,
        });
      } else if (cat === "tax") {
        const isInclusive = descLower.includes("inclusive");
        taxesKobo -= amtKobo;
        if (isInclusive) inclusiveTaxesKobo -= amtKobo;
        else exclusiveTaxesKobo -= amtKobo;
        lineItems.push({
          id,
          kind: "tax",
          type: "credit",
          category: cat,
          description: desc,
          displayDescription: desc
            .replace(/\s*[\[(]\s*(?:inclusive|exclusive|incl\.?|excl\.?)\s*[\])]/gi, "")
            .replace(/\s{2,}/g, " ")
            .trim(),
          amount: amt,
          signedAmount: -amt,
          timestamp: e.timestamp,
          isInclusiveTax: isInclusive,
          raw: e,
        });
      } else {
        // Real money / deposit / card / bank transfer-in payment received
        paymentsReceivedKobo += amtKobo;
        lineItems.push({
          id,
          kind: "payment",
          type: "credit",
          category: cat,
          description: desc,
          displayDescription: desc,
          amount: amt,
          signedAmount: -amt,
          timestamp: e.timestamp,
          referenceCode: e.referenceCode,
          paymentMethod: e.paymentMethod,
          raw: e,
        });
      }
    }
  }

  const roomCharges = fromKobo(roomChargesKobo);
  const ancillaryCharges = fromKobo(ancillaryChargesKobo);
  const taxes = fromKobo(taxesKobo);
  const exclusiveTaxes = fromKobo(exclusiveTaxesKobo);
  const inclusiveTaxes = fromKobo(inclusiveTaxesKobo);
  const rateAdjustmentReductions = fromKobo(rateAdjustmentReductionsKobo);
  const rateAdjustmentIncreases = fromKobo(rateAdjustmentIncreasesKobo);
  const discounts = fromKobo(discountsKobo);
  const cityLedgerTransfers = fromKobo(cityLedgerTransfersKobo);
  const reversals = fromKobo(reversalsKobo);
  const paymentsReceived = fromKobo(paymentsReceivedKobo);
  const refunds = fromKobo(refundsKobo);
  const linkedRoomAllocations = fromKobo(linkedRoomAllocationsKobo);
  const rawLedgerDebits = fromKobo(rawLedgerDebitsKobo);
  const rawLedgerCredits = fromKobo(rawLedgerCreditsKobo);

  const grossTotalKobo = roomChargesKobo + ancillaryChargesKobo + taxesKobo;
  const rateAdjustmentsKobo = rateAdjustmentIncreasesKobo - rateAdjustmentReductionsKobo;
  const netChargesKobo = grossTotalKobo + rateAdjustmentsKobo - discountsKobo;
  const grossTotal = fromKobo(grossTotalKobo);
  const rateAdjustments = fromKobo(rateAdjustmentsKobo);
  const netCharges = fromKobo(netChargesKobo);
  const netPaymentsReceived = fromKobo(Math.max(0, paymentsReceivedKobo - refundsKobo));

  // Exact ledger running balance:
  // (grossTotal + rateAdjustmentIncreases + refunds + linkedRoomAllocations)
  //   - (paymentsReceived + rateAdjustmentReductions + discounts + cityLedgerTransfers + reversals)
  // = netCharges - paymentsReceived + refunds + linkedRoomAllocations - cityLedgerTransfers - reversals
  const balanceDueKobo =
    rawLedgerDebitsKobo + refundsKobo + linkedRoomAllocationsKobo - rawLedgerCreditsKobo;
  const balanceDue = fromKobo(balanceDueKobo);
  const amountOwed = fromKobo(Math.max(0, balanceDueKobo));
  const creditBalance = fromKobo(Math.max(0, -balanceDueKobo));

  return {
    roomCharges,
    ancillaryCharges,
    taxes,
    exclusiveTaxes,
    inclusiveTaxes,
    grossTotal,
    rateAdjustments,
    rateAdjustmentReductions,
    rateAdjustmentIncreases,
    discounts,
    cityLedgerTransfers,
    reversals,
    netCharges,
    paymentsReceived,
    refunds,
    linkedRoomAllocations,
    netPaymentsReceived,
    rawLedgerDebits,
    rawLedgerCredits,
    balanceDue,
    amountOwed,
    creditBalance,
    lineItems,
    hasEntries: validEntries.length > 0,
  };
}

export interface ReconciledLedgerTotals {
  grossCharges: number;
  netChargesBeforeDiscounts: number;
  netCharges: number;
  reversedUpgradeAmount: number;
  effectiveCredits: number;
  totalPayments: number;
  totalRefunds: number;
  rateAdjustments: number;
  reversals: number;
  discounts: number;
  cityLedgerTransfers: number;
  expectedBalance: number;
}

/**
 * Pure single source of truth for persisted & reconciled reservation financial totals.
 * Nets out cancelled/reversed intermediate room-transfer upgrade debit/credit pairs,
 * includes rate-adjustment & reversal credits in balance due, and counts only real money
 * payments (never rate adjustments, reversals, discounts, or transfers) in totalPayments.
 */
export function computeReconciledLedgerTotals(
  ledgerEntries: Array<Record<string, any>> = [],
  options: ComputeFolioSummaryOptions = {}
): ReconciledLedgerTotals {
  const summary = computeFolioSummary(ledgerEntries, options);
  const reversedUpgradeAmount = round2(
    Math.min(summary.rateAdjustmentIncreases, summary.rateAdjustmentReductions)
  );
  const grossCharges = round2(
    Math.max(0, summary.grossTotal + Math.max(0, summary.rateAdjustments))
  );
  const netChargesBeforeDiscounts = round2(
    Math.max(0, summary.grossTotal + summary.rateAdjustments)
  );
  const effectiveCredits = round2(
    Math.max(0, summary.rawLedgerCredits - reversedUpgradeAmount)
  );
  const totalRefunds = round2(summary.refunds + summary.linkedRoomAllocations);
  const totalPayments = round2(Math.max(0, summary.paymentsReceived - totalRefunds));

  return {
    grossCharges,
    netChargesBeforeDiscounts,
    netCharges: summary.netCharges,
    reversedUpgradeAmount,
    effectiveCredits,
    totalPayments,
    totalRefunds,
    rateAdjustments: summary.rateAdjustments,
    reversals: summary.reversals,
    discounts: summary.discounts,
    cityLedgerTransfers: summary.cityLedgerTransfers,
    expectedBalance: summary.balanceDue,
  };
}

