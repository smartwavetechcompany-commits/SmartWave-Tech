/**
 * Read-only financial breakdown helper strictly for email presentation & placeholders.
 *
 * IMPORTANT:
 * - Never mutates reservation, folio, payment, discount, or ledger records.
 * - Never modifies PMS financial business logic or billing calculations.
 * - Delegates ledger-backed calculations to the single source of truth `computeFolioSummary`
 *   so emails, receipts, folios, booking rows, and guest profiles always agree identically.
 */
import { computeFolioSummary, isRateAdjustmentEntry } from "../../shared/folioSummary.ts";
import { resolveEffectiveReservationTaxes } from "../../../utils/taxSnapshot.ts";

export type EmailPaymentStatusLabel =
  | "Fully Settled"
  | "Partially Paid"
  | "Unpaid"
  | "No Balance Due";

export interface EmailFinancialBreakdownInput {
  hotel?: Record<string, any> | null;
  reservation?: Record<string, any> | null;
  ledgerEntries?: Array<Record<string, any>>;
  /** Optional payment amount from the triggering transaction (e.g. payment_receipt / payment.received) */
  paymentAmount?: number;
  /** Optional explicit overrides when reservation is not loaded */
  fallbackOriginalAmount?: number;
  fallbackDiscountAmount?: number;
  fallbackAmountPaid?: number;
  fallbackOutstandingBalance?: number;
  /**
   * Optional authoritative updated stay total (e.g. `meta.newTotalAmount` right after a stay
   * extension or room transfer) so email remaining balance reflects the updated stay even if
   * future extension nights are not yet posted to the ledger or Firestore reads lag.
   */
  effectiveStayTotal?: number;
  /**
   * When true (stay extension / room transfer), do not clamp remainingBalance down to a stale
   * pre-extension `reservation.ledgerBalance` or pre-extension `paymentStatus === "paid"`.
   */
  ignoreStaleReservationBalance?: boolean;
  /**
   * Only true for `reservation.stay_extended` events where newly added future nights may not yet
   * be posted to the ledger. Never used for room transfers or regular ledger-backed emails.
   */
  allowUnpostedStayExtensionProjection?: boolean;
  /** Optional deterministic clock override for tests */
  currentTime?: Date;
}

export interface EmailFinancialBreakdown {
  originalAmount: number;
  discountAmount: number;
  /** Signed room-transfer rate adjustments (negative = downgrade credit, positive = upgrade debit) */
  rateAdjustments?: number;
  subtotalBeforeTax?: number;
  taxAmount?: number;
  exclusiveTaxTotal?: number;
  inclusiveTaxTotal?: number;
  taxLabel?: string;
  netPayableAmount: number;
  amountPaid: number;
  remainingBalance: number;
  /** Non-negative credit / overpayment balance when ledger balance is negative */
  creditBalance?: number;
  paymentStatus: EmailPaymentStatusLabel;
  hasFinancialData: boolean;
}

function toFiniteNumber(val: unknown): number | undefined {
  if (val === null || val === undefined || val === "") return undefined;
  const n = Number(val);
  return Number.isFinite(n) ? n : undefined;
}

function round2(n: number): number {
  return Number(Math.max(0, n).toFixed(2));
}

function resolveReservationDiscount(res: Record<string, any>, originalAmount: number): number {
  const explicitTotalDiscount = toFiniteNumber(res.totalDiscount);
  if (explicitTotalDiscount !== undefined && explicitTotalDiscount > 0) {
    return round2(explicitTotalDiscount);
  }
  const rawDiscountAmount = toFiniteNumber(res.discountAmount ?? res.discount);
  if (rawDiscountAmount !== undefined && rawDiscountAmount > 0) {
    if (String(res.discountType || "").toLowerCase() === "percentage") {
      return round2((originalAmount * Math.min(100, rawDiscountAmount)) / 100);
    }
    return round2(rawDiscountAmount);
  }
  return 0;
}

function isLedgerPenaltyEntry(entry: Record<string, any>): boolean {
  if (!entry || entry.type !== "debit") return false;
  const cat = String(entry.category || "").toLowerCase();
  const chargeType = String(entry.chargeType || "").toLowerCase();
  if (cat === "no_show_penalty" || chargeType === "no_show_penalty") return true;
  if (cat === "cancellation_fee" || chargeType === "cancellation_fee") return true;
  if (cat === "penalty") return true;
  const desc = String(entry.description || "").toLowerCase();
  return (
    desc.includes("no-show penalty") ||
    desc.includes("no show penalty") ||
    desc.includes("cancellation fee") ||
    desc.includes("cancellation penalty")
  );
}

/**
 * Pure zero-import calendar night difference helper (YYYY-MM-DD safe, timezone-neutral).
 */
function computeBookedNightsFromReservation(res: Record<string, any>): number {
  const ciRaw = typeof res.checkIn === "string" ? res.checkIn.split("T")[0] : "";
  const coRaw = typeof res.checkOut === "string" ? res.checkOut.split("T")[0] : "";
  if (ciRaw && coRaw) {
    const ciParts = ciRaw.split("-").map(Number);
    const coParts = coRaw.split("-").map(Number);
    if (
      ciParts.length === 3 &&
      coParts.length === 3 &&
      !ciParts.some(Number.isNaN) &&
      !coParts.some(Number.isNaN)
    ) {
      const ciUtc = Date.UTC(ciParts[0], ciParts[1] - 1, ciParts[2]);
      const coUtc = Date.UTC(coParts[0], coParts[1] - 1, coParts[2]);
      const diff = Math.round((coUtc - ciUtc) / 86_400_000);
      if (diff > 0) return diff;
    }
  }
  const explicitNights = toFiniteNumber(res.nights);
  if (explicitNights !== undefined && explicitNights > 0) {
    return Math.max(1, Math.round(explicitNights));
  }
  return 1;
}

function extractEmailDateYMD(val: unknown): { y: number; m: number; d: number } | null {
  if (!val) return null;
  if (typeof val === "string") {
    const clean = val.trim().split("T")[0];
    const parts = clean.split("-").map(Number);
    if (parts.length === 3 && !parts.some(Number.isNaN) && parts[0] > 1900) {
      return { y: parts[0], m: parts[1], d: parts[2] };
    }
    const parsed = new Date(val);
    if (!Number.isNaN(parsed.getTime())) {
      return { y: parsed.getFullYear(), m: parsed.getMonth() + 1, d: parsed.getDate() };
    }
    return null;
  }
  if (val instanceof Date) {
    if (Number.isNaN(val.getTime())) return null;
    return { y: val.getFullYear(), m: val.getMonth() + 1, d: val.getDate() };
  }
  if (typeof val === "object") {
    const obj = val as Record<string, any>;
    if (typeof obj.toDate === "function") {
      const dt = obj.toDate();
      if (dt instanceof Date && !Number.isNaN(dt.getTime())) {
        return { y: dt.getFullYear(), m: dt.getMonth() + 1, d: dt.getDate() };
      }
    }
    const sec = toFiniteNumber(obj.seconds ?? obj._seconds);
    if (sec !== undefined) {
      const dt = new Date(sec * 1000);
      return { y: dt.getFullYear(), m: dt.getMonth() + 1, d: dt.getDate() };
    }
  }
  return null;
}

function computeEmailOverstayNights(
  res: Record<string, any>,
  hotel?: Record<string, any> | null,
  currentTime?: Date
): number {
  if (!res || res.autoNightDeduction === false) return 0;
  const status = String(res.status || "").toLowerCase();
  const manualOverstay = Math.max(0, Math.round(toFiniteNumber(res.overstayNights) ?? 0));
  if (status === "checked_out") return manualOverstay;
  if (status !== "checked_in") return manualOverstay;
  if (!res.checkOut) return manualOverstay;

  const ymd = extractEmailDateYMD(res.checkOut);
  if (!ymd) return manualOverstay;

  const standardTime =
    res.checkOutTime ||
    hotel?.defaultCheckOutTime ||
    hotel?.settings?.checkout?.defaultTime ||
    "12:00";
  const effectiveBaseTime = res.approvedLateCheckoutTime || standardTime || "12:00";
  const [rawH, rawM] = String(effectiveBaseTime).split(":").map(Number);
  const baseHours = Number.isFinite(rawH) ? rawH : 12;
  const baseMins = Number.isFinite(rawM) ? rawM : 0;

  const scheduledCheckoutMs = new Date(ymd.y, ymd.m - 1, ymd.d, baseHours, baseMins, 0, 0).getTime();
  const hotelGraceRaw = hotel?.settings?.checkout?.gracePeriod;
  const hotelGraceMinutes =
    hotelGraceRaw !== undefined && hotelGraceRaw !== null
      ? Number(hotelGraceRaw)
      : hotel?.overstayGraceHours !== undefined && hotel?.overstayGraceHours !== null
        ? Number(hotel.overstayGraceHours) * 60
        : 120;
  const customGraceMinutes = Number(res.customGracePeriodMinutes || 0);
  const totalGraceMs = Math.max(0, hotelGraceMinutes + customGraceMinutes) * 60 * 1000;

  const nowMs = (currentTime instanceof Date ? currentTime : new Date()).getTime();
  if (nowMs <= scheduledCheckoutMs + totalGraceMs) {
    return manualOverstay;
  }

  let liveOverstay = 0;
  for (let k = 1; k <= 365; k++) {
    const deadlineMs = scheduledCheckoutMs + (k - 1) * 86_400_000 + totalGraceMs;
    if (nowMs > deadlineMs) {
      liveOverstay = k;
    } else {
      break;
    }
  }
  return Math.max(manualOverstay, Math.min(365, liveOverstay));
}

function isTransferLedgerRecordForEmail(
  entry: Record<string, any> | null | undefined,
  reservationId?: string
): boolean {
  if (!entry || typeof entry !== "object") return false;
  if (entry.voided === true || String(entry.status || "").toLowerCase() === "voided") return false;
  if (reservationId && entry.reservationId && entry.reservationId !== reservationId) return false;
  const cat = String(entry.category || "").toLowerCase().trim();
  const desc = String(entry.description || "").toLowerCase();
  if (
    desc.startsWith("reversal") ||
    desc.includes("reversal:") ||
    desc.includes("discount") ||
    desc.includes("promo") ||
    cat === "reversal" ||
    cat === "payment" ||
    cat === "discount" ||
    cat === "refund"
  ) {
    return false;
  }
  const isTransferText =
    desc.includes("room transfer") ||
    desc.includes("transferred from room") ||
    (/\bfrom\s+(?:room\s+)?[a-z0-9-]+\s+to\s+(?:room\s+)?[a-z0-9-]+\b/i.test(desc) &&
      (cat === "room" || cat === "rate_adjustment" || cat === "adjustment"));
  if (!isTransferText) return false;
  return cat === "room" || cat === "rate_adjustment" || cat === "adjustment" || desc.includes("room transfer");
}

function hasEmailRoomTransfer(
  res: Record<string, any>,
  hotel?: Record<string, any> | null,
  ledgerEntries?: Array<Record<string, any>>
): boolean {
  if (Array.isArray(ledgerEntries) && ledgerEntries.some((e) => isTransferLedgerRecordForEmail(e, res?.id))) {
    return true;
  }
  const logs = hotel?.activityLogs;
  if (Array.isArray(logs)) {
    return logs.some((log: any) => {
      if (!log) return false;
      if (log.reservationId && res?.id && log.reservationId !== res.id) return false;
      const act = String(log.action || "").toUpperCase();
      return act === "ROOM_CHANGED" || act === "ROOM_TRANSFER";
    });
  }
  return false;
}

function resolveEmailOverstayNightlyRate(
  res: Record<string, any>,
  hotel: Record<string, any> | null | undefined,
  ledgerEntries: Array<Record<string, any>> | undefined,
  fallbackRate: number
): number {
  if (!hasEmailRoomTransfer(res, hotel, ledgerEntries)) {
    return fallbackRate;
  }

  const rooms = Array.isArray(hotel?.rooms) ? hotel!.rooms : [];
  const roomTypes = Array.isArray(hotel?.roomTypes) ? hotel!.roomTypes : [];
  const corporateRates = Array.isArray(hotel?.corporateRates)
    ? hotel!.corporateRates
    : Array.isArray(hotel?.activeCorporateRates)
      ? hotel!.activeCorporateRates
      : [];

  const normalizedRoomNum = String(res.roomNumber || "").trim().toLowerCase();
  const currentRoom =
    (res.roomId ? rooms.find((r: any) => r?.id === res.roomId) : undefined) ||
    (normalizedRoomNum
      ? rooms.find((r: any) => String(r?.roomNumber || "").trim().toLowerCase() === normalizedRoomNum)
      : undefined);

  const normalizedRoomType = String(currentRoom?.type || "").trim().toLowerCase();
  const currentRoomType =
    (currentRoom?.roomTypeId ? roomTypes.find((rt: any) => rt?.id === currentRoom.roomTypeId) : undefined) ||
    (normalizedRoomType
      ? roomTypes.find((rt: any) => String(rt?.name || "").trim().toLowerCase() === normalizedRoomType)
      : undefined);

  if (res.corporateId && corporateRates.length > 0 && (currentRoom || currentRoomType)) {
    const activeCorpRate = corporateRates.find((r: any) => {
      if (r?.status && String(r.status).toLowerCase() !== "active") return false;
      if (r?.corporateId && r.corporateId !== res.corporateId) return false;
      const matchesById =
        Boolean(currentRoomType?.id && r?.roomTypeId === currentRoomType.id) ||
        Boolean(currentRoom?.roomTypeId && r?.roomTypeId === currentRoom.roomTypeId);
      const matchesByName =
        Boolean(
          currentRoomType?.name &&
            r?.roomType &&
            String(r.roomType).trim().toLowerCase() === String(currentRoomType.name).trim().toLowerCase()
        ) ||
        Boolean(
          normalizedRoomType &&
            r?.roomType &&
            String(r.roomType).trim().toLowerCase() === normalizedRoomType
        );
      return matchesById || matchesByName;
    });
    if (activeCorpRate && Number(activeCorpRate.rate) > 0) {
      return round2(Number(activeCorpRate.rate));
    }
  }

  if (currentRoomType?.basePrice !== undefined && Number(currentRoomType.basePrice) > 0) {
    return round2(Number(currentRoomType.basePrice));
  }
  if (currentRoom?.price !== undefined && Number(currentRoom.price) > 0) {
    return round2(Number(currentRoom.price));
  }
  return fallbackRate;
}

function isEmailRoomApplicableTax(tax: Record<string, any>): boolean {
  const category = String(tax?.category || "").toLowerCase().trim();
  return category !== "restaurant" && category !== "f & b" && category !== "food" && category !== "service";
}

function getEmailActiveTaxes(hotel?: Record<string, any> | null): Array<Record<string, any>> {
  return Array.isArray(hotel?.taxes)
    ? hotel!.taxes.filter((t: any) => {
        const status = String(t?.status || "").toLowerCase().trim();
        const pct = toFiniteNumber(t?.percentage) ?? 0;
        return status === "active" && pct > 0;
      })
    : [];
}

function computeEmailExclusiveRoomTax(amount: number, hotel?: Record<string, any> | null): number {
  if (amount <= 0) return 0;
  const activeExclusiveRoomTaxes = getEmailActiveTaxes(hotel).filter(
    (t) => isEmailRoomApplicableTax(t) && !t?.isInclusive
  );
  let exclusiveTaxTotal = 0;
  for (const tax of activeExclusiveRoomTaxes) {
    const pct = toFiniteNumber(tax?.percentage) ?? 0;
    if (pct > 0) {
      exclusiveTaxTotal += amount * (pct / 100);
    }
  }
  return round2(exclusiveTaxTotal);
}

function buildEmailTaxLabelFromRules(
  taxes: Array<Record<string, any>>,
  exclusiveTaxTotal: number,
  inclusiveTaxTotal: number
): string | undefined {
  if (exclusiveTaxTotal <= 0.005 && inclusiveTaxTotal <= 0.005) return undefined;
  const active = (taxes || []).filter((t) => {
    const status = String(t?.status || "active").toLowerCase().trim();
    const pct = toFiniteNumber(t?.percentage) ?? 0;
    return status === "active" && pct > 0;
  });
  const matching =
    exclusiveTaxTotal > 0.005 && inclusiveTaxTotal <= 0.005
      ? active.filter((t) => !t?.isInclusive)
      : inclusiveTaxTotal > 0.005 && exclusiveTaxTotal <= 0.005
        ? active.filter((t) => Boolean(t?.isInclusive))
        : active;
  const pool = matching.length > 0 ? matching : active;
  if (pool.length === 1) {
    const t = pool[0];
    const pct = toFiniteNumber(t?.percentage) ?? 0;
    const name = String(t?.name || "Tax").trim() || "Tax";
    return `${name} (${pct}%) ${t?.isInclusive ? "[Incl.]" : "[Excl.]"}`;
  }
  if (pool.length > 1) {
    const labels = pool.map((t) => {
      const pct = toFiniteNumber(t?.percentage) ?? 0;
      const name = String(t?.name || "Tax").trim() || "Tax";
      return `${name} (${pct}%)`;
    });
    const combined = labels.join(" + ");
    if (combined.length <= 56) {
      if (exclusiveTaxTotal > 0.005 && inclusiveTaxTotal <= 0.005) return `${combined} [Excl.]`;
      if (inclusiveTaxTotal > 0.005 && exclusiveTaxTotal <= 0.005) return `${combined} [Incl.]`;
      return combined;
    }
  }
  return inclusiveTaxTotal > 0.005 && exclusiveTaxTotal <= 0.005
    ? "Taxes & VAT [Incl.]"
    : "Taxes & VAT";
}

function isBookedRoomChargeForEmail(entry: Record<string, any>, reservationId?: string): boolean {
  if (!entry || entry.type !== "debit") return false;
  if (reservationId && entry.reservationId && entry.reservationId !== reservationId) return false;
  if (isRateAdjustmentEntry(entry)) return false;
  if (isTransferLedgerRecordForEmail(entry, reservationId)) return false;
  const desc = String(entry.description || "").toLowerCase();
  const cat = String(entry.category || "").toLowerCase().trim();
  const chargeType = String(entry.chargeType || "").toLowerCase().trim();
  if (chargeType === "overstay" || desc.includes("overstay")) return false;
  return (
    cat === "room" ||
    chargeType === "room_rate" ||
    chargeType === "stay_extension" ||
    chargeType === "extension"
  );
}

const EMAIL_MONTH_ABBR = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

function addDaysUtcYmd(ymd: { y: number; m: number; d: number }, offsetDays: number): { ymd: string; label: string } {
  const dt = new Date(Date.UTC(ymd.y, ymd.m - 1, ymd.d + offsetDays));
  const y = dt.getUTCFullYear();
  const m = dt.getUTCMonth() + 1;
  const d = dt.getUTCDate();
  const ymdStr = `${y}-${String(m).padStart(2, "0")}-${String(d).padStart(2, "0")}`;
  const label = `${EMAIL_MONTH_ABBR[m - 1]} ${String(d).padStart(2, "0")}, ${y}`;
  return { ymd: ymdStr, label };
}

function resolveSnapshotRatesMap(res: Record<string, any>): {
  byIndex: Map<number, number>;
  fallbackRate: number;
} {
  const snapshot = res.rateSnapshot && typeof res.rateSnapshot === "object" ? res.rateSnapshot : null;
  const byIndex = new Map<number, number>();
  if (snapshot && Array.isArray(snapshot.nightlyRates) && snapshot.nightlyRates.length > 0) {
    for (const rec of snapshot.nightlyRates) {
      const idx = toFiniteNumber(rec?.nightIndex);
      const rate = toFiniteNumber(rec?.rate);
      if (idx !== undefined && rate !== undefined && rate >= 0) {
        byIndex.set(Math.round(idx), rate);
      }
    }
  }
  const fallbackRate =
    toFiniteNumber(snapshot?.originalNightlyRate) ??
    toFiniteNumber(res.originalNightlyRate) ??
    toFiniteNumber(res.nightlyRate) ??
    toFiniteNumber(res.roomPrice) ??
    0;
  return { byIndex, fallbackRate };
}

/**
 * Pure zero-import equivalent of `reconcileMissingRoomInclusiveTaxes` so pre-tax split room debits
 * without matching [Inclusive] tax debits reconcile 1:1 with Official Receipt and Folio.
 */
function reconcileEmailMissingRoomInclusiveTaxes(
  entries: Array<Record<string, any>>,
  hotel?: Record<string, any> | null,
  res?: Record<string, any> | null
): Array<Record<string, any>> {
  const activeRoomInclTaxes = getEmailActiveTaxes(hotel).filter(
    (t) => Boolean(t?.isInclusive) && isEmailRoomApplicableTax(t)
  );
  if (entries.length === 0 || activeRoomInclTaxes.length === 0) {
    return entries;
  }

  const taxFractionSum = activeRoomInclTaxes.reduce((sum, t) => {
    const pct = toFiniteNumber(t?.percentage) ?? 0;
    return sum + pct / (100 + pct);
  }, 0);
  if (taxFractionSum <= 0 || taxFractionSum >= 1) {
    return entries;
  }

  const existingTaxDebits = entries.filter(
    (e) => e.type === "debit" && String(e.category || "").toLowerCase() === "tax"
  );
  const candidateRatesFromRes: number[] = [];
  if (res) {
    const pushRate = (val: unknown) => {
      const n = toFiniteNumber(val);
      if (n !== undefined && n > 0 && !candidateRatesFromRes.includes(n)) {
        candidateRatesFromRes.push(n);
      }
    };
    pushRate(res.nightlyRate);
    pushRate(res.originalNightlyRate);
    pushRate(res.roomPrice);
    if (Array.isArray(res.rateSnapshot?.nightlyRates)) {
      for (const sn of res.rateSnapshot.nightlyRates) {
        pushRate(sn?.rate);
      }
    }
  }

  const synthesized: Array<Record<string, any>> = [];
  for (const entry of entries) {
    if (entry.type !== "debit") continue;
    const cat = String(entry.category || "").toLowerCase();
    const ct = String(entry.chargeType || "").toLowerCase();
    const isRoomCharge = cat === "room" || ct === "room_rate" || ct === "overstay";
    const entryAmt = toFiniteNumber(entry.amount) ?? 0;
    if (!isRoomCharge || entryAmt <= 0) continue;

    const entryDesc = String(entry.description || "").toLowerCase().trim();
    const entryYmd = extractEmailDateYMD(entry.timestamp);

    const missingTaxes = activeRoomInclTaxes.filter((tax) => {
      const taxNameLower = String(tax.name || "").toLowerCase().trim();
      return !existingTaxDebits.some((t) => {
        const tDesc = String(t.description || "").toLowerCase();
        if (!tDesc.includes("inclusive")) return false;
        if (taxNameLower && !tDesc.includes(taxNameLower)) return false;
        const forIdx = tDesc.lastIndexOf(" for ");
        if (forIdx === -1) return false;
        const parentDesc = tDesc.slice(forIdx + 5).trim();
        const descMatches =
          parentDesc.length > 0 &&
          (entryDesc === parentDesc || parentDesc.includes(entryDesc) || entryDesc.includes(parentDesc));
        if (!descMatches) return false;
        if (entry.timestamp && t.timestamp && entry.timestamp === t.timestamp) return true;
        if (entryYmd && t.timestamp) {
          const tYmd = extractEmailDateYMD(t.timestamp);
          if (tYmd) {
            return entryYmd.y === tYmd.y && entryYmd.m === tYmd.m && entryYmd.d === tYmd.d;
          }
        }
        return true;
      });
    });
    if (missingTaxes.length === 0) continue;

    const candidates = [...candidateRatesFromRes];
    const applied = toFiniteNumber(entry.appliedNightlyRate);
    if (applied !== undefined && applied > 0 && !candidates.includes(applied)) {
      candidates.unshift(applied);
    }

    const matchedGross = candidates.find((gross) => {
      if (gross <= entryAmt + 0.5) return false;
      const expectedPreTax = gross * (1 - taxFractionSum);
      const tolerance = Math.max(2, gross * 0.005);
      return Math.abs(entryAmt - expectedPreTax) <= tolerance;
    });
    if (!matchedGross) continue;

    for (const tax of missingTaxes) {
      const pct = toFiniteNumber(tax.percentage) ?? 0;
      const taxAmount = matchedGross - matchedGross / (1 + pct / 100);
      synthesized.push({
        id: `reconciled-tax-${entry.id || entryDesc}-${tax.id || tax.name}`,
        hotelId: entry.hotelId || hotel?.id,
        guestId: entry.guestId || res?.guestId || "",
        reservationId: entry.reservationId || res?.id,
        corporateId: entry.corporateId,
        type: "debit",
        category: "tax",
        amount: taxAmount,
        description: `${tax.name} (${pct}%) [Inclusive] for ${String(entry.description || "")}`,
        timestamp: entry.timestamp,
        postedBy: entry.postedBy || "system",
      });
    }
  }

  return synthesized.length > 0 ? [...entries, ...synthesized] : entries;
}

/**
 * Pure zero-import resolver for unposted booked/extension nights when ledger entries exist.
 */
function computeEmailUnpostedBookedRoomBase(
  res: Record<string, any>,
  hotel: Record<string, any> | null | undefined,
  entries: Array<Record<string, any>>
): number {
  const status = String(res.status || "").toLowerCase();
  if (status === "no_show" || status === "cancelled") return 0;

  const postedBookedDebits = entries.filter((e) => isBookedRoomChargeForEmail(e, res.id));
  if (status === "checked_out" && postedBookedDebits.length > 0) return 0;
  if (status === "checked_in" && res.autoNightDeduction === false && postedBookedDebits.length > 0) {
    return 0;
  }

  const bookedNightsCount = computeBookedNightsFromReservation(res);
  const checkInYmd = extractEmailDateYMD(res.checkIn);
  const usedDebitIndices = new Set<number>();
  const matchedNightIndices = new Set<number>();

  for (let nightIndex = 1; nightIndex <= bookedNightsCount; nightIndex++) {
    const dayInfo = checkInYmd ? addDaysUtcYmd(checkInYmd, nightIndex - 1) : null;
    const nightRegex = new RegExp(`\\bnight\\s*${nightIndex}(?:\\s+of\\s+\\d+|\\b)`, "i");
    const matchIdx = postedBookedDebits.findIndex((debit, idx) => {
      if (usedDebitIndices.has(idx)) return false;
      if (res.id && debit.referenceId === `${res.id}_NIGHT_${nightIndex}`) return true;
      if (dayInfo && debit.chargePeriodStart) {
        const pYmd = extractEmailDateYMD(debit.chargePeriodStart);
        if (
          pYmd &&
          `${pYmd.y}-${String(pYmd.m).padStart(2, "0")}-${String(pYmd.d).padStart(2, "0")}` === dayInfo.ymd
        ) {
          return true;
        }
      }
      const desc = String(debit.description || "");
      if (dayInfo && desc.includes(dayInfo.label)) return true;
      if (nightRegex.test(desc)) return true;
      return false;
    });
    if (matchIdx !== -1) {
      usedDebitIndices.add(matchIdx);
      matchedNightIndices.add(nightIndex);
    }
  }

  for (let idx = 0; idx < postedBookedDebits.length; idx++) {
    if (usedDebitIndices.has(idx)) continue;
    for (let nightIndex = 1; nightIndex <= bookedNightsCount; nightIndex++) {
      if (!matchedNightIndices.has(nightIndex)) {
        matchedNightIndices.add(nightIndex);
        usedDebitIndices.add(idx);
        break;
      }
    }
  }

  const { byIndex, fallbackRate } = resolveSnapshotRatesMap(res);
  const hasTransfer = hasEmailRoomTransfer(res, hotel, entries);
  const totalAmountFallback =
    !hasTransfer && bookedNightsCount > 0 && (toFiniteNumber(res.totalAmount) ?? 0) > 0
      ? (toFiniteNumber(res.totalAmount) ?? 0) / bookedNightsCount
      : 0;
  const effectiveFallback =
    fallbackRate > 0
      ? fallbackRate
      : totalAmountFallback > 0
        ? totalAmountFallback
        : resolveEmailOverstayNightlyRate(res, hotel, entries, 0);

  let unpostedRoomBase = 0;
  for (let nightIndex = 1; nightIndex <= bookedNightsCount; nightIndex++) {
    if (matchedNightIndices.has(nightIndex)) continue;
    const rate = byIndex.has(nightIndex) ? byIndex.get(nightIndex)! : effectiveFallback;
    if (rate <= 0.01 && bookedNightsCount > 1 && nightIndex === bookedNightsCount) {
      continue;
    }
    unpostedRoomBase += rate;
  }

  return round2(unpostedRoomBase);
}

/**
 * Pure read-only resolver for a reservation's booked room stay total (including extensions)
 * and unposted overstay charges, returning separated and combined figures with exclusive room taxes.
 */
function resolveBookedStayBreakdownWithExclusiveTax(
  res: Record<string, any>,
  hotel?: Record<string, any> | null,
  ledgerEntries?: Array<Record<string, any>>,
  currentTime?: Date
): {
  roomOnlyTotal: number;
  bookedTotalWithExclTax: number;
  overstayTotalWithExclTax: number;
  totalWithExclTax: number;
  fallbackNightly: number;
} {
  const bookedNights = computeBookedNightsFromReservation(res);
  const { byIndex, fallbackRate } = resolveSnapshotRatesMap(res);
  let roomTotal = 0;

  if (byIndex.size > 0) {
    for (let i = 1; i <= bookedNights; i++) {
      roomTotal += byIndex.has(i) ? byIndex.get(i)! : fallbackRate;
    }
  } else {
    const explicitRate =
      toFiniteNumber(res.nightlyRate) ??
      toFiniteNumber(res.originalNightlyRate) ??
      toFiniteNumber(res.roomPrice);
    if (explicitRate !== undefined && explicitRate > 0) {
      roomTotal = explicitRate * bookedNights;
    }
  }

  const fallbackNightly =
    fallbackRate > 0
      ? fallbackRate
      : bookedNights > 0 && roomTotal > 0
        ? roomTotal / bookedNights
        : 0;

  const overstayNights = computeEmailOverstayNights(res, hotel, currentTime);
  let overstayGross = 0;
  if (overstayNights > 0) {
    const overstayRate = resolveEmailOverstayNightlyRate(res, hotel, ledgerEntries, fallbackNightly);
    if (overstayRate > 0) {
      overstayGross = round2(overstayNights * overstayRate);
    }
  }

  const bookedTotalWithExclTax =
    roomTotal > 0 ? round2(roomTotal + computeEmailExclusiveRoomTax(roomTotal, hotel)) : 0;
  const overstayTotalWithExclTax =
    overstayGross > 0 ? round2(overstayGross + computeEmailExclusiveRoomTax(overstayGross, hotel)) : 0;

  return {
    roomOnlyTotal: round2(roomTotal + overstayGross),
    bookedTotalWithExclTax,
    overstayTotalWithExclTax,
    totalWithExclTax: round2(bookedTotalWithExclTax + overstayTotalWithExclTax),
    fallbackNightly,
  };
}

function isEmailFnbBucket(entry: Record<string, any>): boolean {
  const cat = String(entry?.category || "").toLowerCase().trim();
  return (
    cat === "f & b" ||
    cat === "f&b" ||
    cat === "restaurant" ||
    cat === "food" ||
    cat === "drink" ||
    cat === "bar" ||
    cat === "beverage"
  );
}

function getEmailTaxRuleKey(t: Record<string, any>): string {
  return t?.id ? `id:${String(t.id)}` : `name:${String(t?.name || "").toLowerCase().trim()}`;
}

function isEmailFnbApplicableTaxRule(t: Record<string, any>): boolean {
  const cat = String(t?.category || "").toLowerCase().trim();
  return (
    cat === "" ||
    cat === "all" ||
    cat === "restaurant" ||
    cat === "f & b" ||
    cat === "f&b" ||
    cat === "food"
  );
}

function resolveEmailFnbDebitTaxSplit(
  entry: Record<string, any>,
  hotel: Record<string, any> | null | undefined,
  entries: Array<Record<string, any>>,
  allowLiveTaxModeSync: boolean
): {
  preTaxAmount: number;
  embeddedExclusiveTax: number;
  carriesOwnExclusiveTax: boolean;
  embeddedTaxByRuleKey: Record<string, number>;
} {
  const grossAmount = toFiniteNumber(entry?.amount) ?? 0;
  const zero = {
    preTaxAmount: grossAmount,
    embeddedExclusiveTax: 0,
    carriesOwnExclusiveTax: false,
    embeddedTaxByRuleKey: {} as Record<string, number>,
  };
  if (!entry || entry.type !== "debit" || isRateAdjustmentEntry(entry) || !isEmailFnbBucket(entry)) {
    return zero;
  }
  if (grossAmount <= 0.005) return zero;

  const eDesc = String(entry.description || "").toLowerCase().trim();
  const eTs = entry.timestamp ? new Date(entry.timestamp).getTime() : NaN;
  if (eDesc) {
    const hasSeparateLedgerTax = entries.some((t) => {
      if (t.type !== "debit" || String(t.category || "").toLowerCase() !== "tax") return false;
      const tDesc = String(t.description || "").toLowerCase();
      const forIdx = tDesc.lastIndexOf(" for ");
      if (forIdx === -1) return false;
      const parentDesc = tDesc.slice(forIdx + 5).trim();
      if (!parentDesc) return false;
      const exactMatch = parentDesc === eDesc;
      const fuzzyMatch = parentDesc.includes(eDesc) || eDesc.includes(parentDesc);
      if (!exactMatch && !fuzzyMatch) return false;
      if (entry.timestamp && t.timestamp) {
        if (entry.timestamp === t.timestamp) return true;
        const tTs = new Date(t.timestamp).getTime();
        if (!Number.isNaN(eTs) && !Number.isNaN(tTs)) {
          return Math.abs(eTs - tTs) < 5000;
        }
      }
      return exactMatch;
    });
    if (hasSeparateLedgerTax) return zero;
  }

  const allTaxes: Array<Record<string, any>> = Array.isArray(hotel?.taxes) ? hotel!.taxes : [];
  const activeFnbExclTaxes = allTaxes.filter(
    (t) =>
      String(t?.status || "").toLowerCase().trim() === "active" &&
      (toFiniteNumber(t?.percentage) ?? 0) > 0 &&
      !t?.isInclusive &&
      isEmailFnbApplicableTaxRule(t)
  );

  const allocate = (totalAmt: number): Record<string, number> => {
    const byKey: Record<string, number> = {};
    const pctSum = activeFnbExclTaxes.reduce((s, t) => s + (toFiniteNumber(t?.percentage) ?? 0), 0);
    if (pctSum <= 0 || activeFnbExclTaxes.length === 0) return byKey;
    let remaining = round2(totalAmt);
    activeFnbExclTaxes.forEach((t, idx) => {
      const k = getEmailTaxRuleKey(t);
      const share =
        idx === activeFnbExclTaxes.length - 1
          ? round2(remaining)
          : round2((totalAmt * (toFiniteNumber(t?.percentage) ?? 0)) / pctSum);
      remaining = Math.max(0, Number((remaining - share).toFixed(2)));
      byKey[k] = Number(((byKey[k] || 0) + share).toFixed(2));
    });
    return byKey;
  };

  const entryTaxBreakdown = Array.isArray(entry.taxBreakdown) ? entry.taxBreakdown : [];
  const totalOrderAmt = toFiniteNumber(entry.totalOrderAmount) ?? 0;
  const orderScale =
    totalOrderAmt > 0.01 && Math.abs(grossAmount - totalOrderAmt) > 0.05
      ? grossAmount / totalOrderAmt
      : 1;

  if (entryTaxBreakdown.length > 0) {
    const embeddedTaxByRuleKey: Record<string, number> = {};
    let totalExcl = 0;
    for (const tb of entryTaxBreakdown) {
      if (tb?.isInclusive) continue;
      const rawAmt = toFiniteNumber(tb?.amount) ?? 0;
      if (rawAmt <= 0.005) continue;
      const scaledAmt = round2(rawAmt * orderScale);
      const tbName = String(tb?.name || "").toLowerCase().trim();
      const matchedRule = allTaxes.find(
        (t) =>
          (tb?.id && t?.id && String(t.id) === String(tb.id)) ||
          (tbName && String(t?.name || "").toLowerCase().trim() === tbName)
      );
      if (matchedRule && allowLiveTaxModeSync && matchedRule.isInclusive) continue;
      if (
        matchedRule &&
        String(matchedRule.status || "").toLowerCase().trim() === "active" &&
        !matchedRule.isInclusive &&
        (toFiniteNumber(matchedRule.percentage) ?? 0) > 0
      ) {
        const k = getEmailTaxRuleKey(matchedRule);
        embeddedTaxByRuleKey[k] = Number(((embeddedTaxByRuleKey[k] || 0) + scaledAmt).toFixed(2));
      }
      totalExcl += scaledAmt;
    }
    totalExcl = Math.min(grossAmount, round2(totalExcl));
    if (totalExcl > 0.005) {
      return {
        preTaxAmount: Math.max(0, Number((grossAmount - totalExcl).toFixed(2))),
        embeddedExclusiveTax: totalExcl,
        carriesOwnExclusiveTax: true,
        embeddedTaxByRuleKey,
      };
    }
    return zero;
  }

  const explicitTaxAmt = toFiniteNumber(entry.taxAmount);
  if (explicitTaxAmt !== undefined && explicitTaxAmt > 0.005) {
    const scaledTax = Math.min(grossAmount, round2(explicitTaxAmt * orderScale));
    if (!allowLiveTaxModeSync || activeFnbExclTaxes.length > 0) {
      return {
        preTaxAmount: Math.max(0, Number((grossAmount - scaledTax).toFixed(2))),
        embeddedExclusiveTax: scaledTax,
        carriesOwnExclusiveTax: true,
        embeddedTaxByRuleKey: allocate(scaledTax),
      };
    }
  }

  const explicitPreTax = toFiniteNumber(entry.preTaxAmount);
  if (explicitPreTax !== undefined && explicitPreTax > 0.005) {
    const refTotal = totalOrderAmt > 0.01 ? totalOrderAmt : grossAmount;
    if (refTotal > explicitPreTax + 0.01) {
      const preTax = Math.min(grossAmount, round2(explicitPreTax * (grossAmount / refTotal)));
      const excl = Math.max(0, Number((grossAmount - preTax).toFixed(2)));
      if (excl > 0.005 && (!allowLiveTaxModeSync || activeFnbExclTaxes.length > 0)) {
        return {
          preTaxAmount: preTax,
          embeddedExclusiveTax: excl,
          carriesOwnExclusiveTax: true,
          embeddedTaxByRuleKey: allocate(excl),
        };
      }
    }
    return zero;
  }

  const refLower = String(entry.referenceId || "").toLowerCase();
  const isPosFnbEntry = Boolean(
    entry.skipAutomaticTax === true ||
      entry.billNumber ||
      entry.outletName ||
      String(entry.settlementSource || "").toLowerCase() === "f&b outlet" ||
      entry.totalOrderAmount !== undefined ||
      eDesc.includes("f & b order additional items") ||
      eDesc.includes("f&b order additional items") ||
      eDesc.includes("f&b charge") ||
      eDesc.includes("f & b charge") ||
      eDesc.includes("(bill #") ||
      refLower.includes("_add_")
  );

  if (isPosFnbEntry && activeFnbExclTaxes.length > 0) {
    const pctSum = activeFnbExclTaxes.reduce((s, t) => s + (toFiniteNumber(t?.percentage) ?? 0), 0);
    if (pctSum > 0) {
      const preTax = round2(grossAmount / (1 + pctSum / 100));
      const excl = Math.max(0, Number((grossAmount - preTax).toFixed(2)));
      if (excl > 0.005) {
        return {
          preTaxAmount: preTax,
          embeddedExclusiveTax: excl,
          carriesOwnExclusiveTax: true,
          embeddedTaxByRuleKey: allocate(excl),
        };
      }
    }
  }

  return zero;
}

/**
 * Computes accurate, read-only financial breakdown figures for outgoing emails
 * matching the authoritative PMS calculation and Receipt/Folio/FrontDesk tax-aware display.
 *
 * Strictly zero external/client imports so it runs identically in native Node 22 ESM (`node server.ts`),
 * Vite, and `tsx`.
 */
export function computeEmailFinancialBreakdown(
  input: EmailFinancialBreakdownInput
): EmailFinancialBreakdown {
  const res = input.reservation && typeof input.reservation === "object" ? input.reservation : null;
  const resStatus = String(res?.status || "").toLowerCase();
  const entries = Array.isArray(input.ledgerEntries)
    ? input.ledgerEntries.filter((e) => e && e.voided !== true && e.status !== "voided")
    : [];
  const overrideStayTotal = toFiniteNumber(input.effectiveStayTotal);
  const triggerPayment = toFiniteNumber(input.paymentAmount);
  const isNoShowOrCancelled = resStatus === "no_show" || resStatus === "cancelled";
  const isCheckedOutRes = resStatus === "checked_out";
  const taxResolution = res
    ? resolveEffectiveReservationTaxes(res as any, input.hotel as any, entries as any)
    : null;
  const effectiveHotel: Record<string, any> | null | undefined =
    taxResolution && input.hotel ? { ...input.hotel, taxes: taxResolution.taxes } : input.hotel;
  const allowLiveTaxModeSync =
    !isCheckedOutRes &&
    !isNoShowOrCancelled &&
    (!taxResolution || taxResolution.source === "legacy_unknown");
  const activeTaxes = getEmailActiveTaxes(effectiveHotel);

  const stayParts =
    res && !isNoShowOrCancelled
      ? resolveBookedStayBreakdownWithExclusiveTax(res, effectiveHotel, entries, input.currentTime)
      : {
          roomOnlyTotal: 0,
          bookedTotalWithExclTax: 0,
          overstayTotalWithExclTax: 0,
          totalWithExclTax: 0,
          fallbackNightly: 0,
        };
  const snapshotStayTotal = stayParts.totalWithExclTax;

  // 1. Authoritative single-source-of-truth ledger path via computeFolioSummary
  if (entries.length > 0) {
    const reconciledEntries = reconcileEmailMissingRoomInclusiveTaxes(entries, effectiveHotel, res);
    const summary = computeFolioSummary(reconciledEntries, {
      currentRoomNumber: res?.roomNumber ? String(res.roomNumber) : undefined,
      reservationStatus: resStatus || undefined,
    });

    // Preserve No-Show / Cancelled classification: only posted penalties create liability
    if (isNoShowOrCancelled && summary.grossTotal <= 0.01) {
      const resTotal = toFiniteNumber(res?.totalAmount) ?? 0;
      const baseStayTotal = Math.max(resTotal, snapshotStayTotal);
      return {
        originalAmount: round2(baseStayTotal > 0 ? baseStayTotal : summary.grossTotal),
        discountAmount: summary.discounts,
        rateAdjustments: 0,
        netPayableAmount: 0,
        amountPaid: summary.netPaymentsReceived,
        remainingBalance: 0,
        creditBalance: summary.creditBalance,
        paymentStatus: "No Balance Due",
        hasFinancialData:
          baseStayTotal > 0 || summary.grossTotal > 0 || summary.netPaymentsReceived > 0,
      };
    }

    // Read-only unposted booked/extension room nights (excluding transfers & overstays, never double-counting)
    let unpostedBookedRoomBase =
      res && !isNoShowOrCancelled ? computeEmailUnpostedBookedRoomBase(res, effectiveHotel, reconciledEntries) : 0;

    if (
      unpostedBookedRoomBase <= 0.01 &&
      input.allowUnpostedStayExtensionProjection &&
      !isNoShowOrCancelled &&
      overrideStayTotal !== undefined
    ) {
      const postedRoomAndTax = summary.roomCharges + summary.taxes;
      const overrideDelta =
        overrideStayTotal > summary.netCharges + 0.01 ? overrideStayTotal - summary.netCharges : 0;
      const roomSnapshotDelta =
        stayParts.bookedTotalWithExclTax > postedRoomAndTax + 0.01
          ? stayParts.bookedTotalWithExclTax - postedRoomAndTax
          : 0;
      unpostedBookedRoomBase = round2(Math.max(overrideDelta, roomSnapshotDelta));
    }

    // Read-only unposted live overstay charges (base before exclusive tax)
    let unpostedOverstayBase = 0;
    if (!isNoShowOrCancelled && res && resStatus === "checked_in" && res.autoNightDeduction !== false) {
      const postedOverstayCount = reconciledEntries.filter(
        (e) =>
          e.type === "debit" &&
          !isRateAdjustmentEntry(e) &&
          (e.chargeType === "overstay" || String(e.description || "").toLowerCase().includes("overstay"))
      ).length;
      const liveOverstayNights = computeEmailOverstayNights(res, effectiveHotel, input.currentTime);
      const unpostedOverstayNights = Math.max(0, liveOverstayNights - postedOverstayCount);
      if (unpostedOverstayNights > 0) {
        const overstayRate = resolveEmailOverstayNightlyRate(
          res,
          effectiveHotel,
          reconciledEntries,
          stayParts.fallbackNightly
        );
        if (overstayRate > 0) {
          unpostedOverstayBase = round2(unpostedOverstayNights * overstayRate);
        }
      }
    }

    // Live tax mode sync for active legacy stays (mirrors computeReceiptFinancialSummary 1:1)
    let staleExclusiveTaxDebits = 0;
    const allHotelTaxes = Array.isArray(effectiveHotel?.taxes) ? effectiveHotel!.taxes : [];
    if (allowLiveTaxModeSync && allHotelTaxes.length > 0) {
      const sortedTaxes = [...allHotelTaxes].sort(
        (a: any, b: any) => String(b.name || "").length - String(a.name || "").length
      );
      for (const e of reconciledEntries) {
        if (e.type !== "debit" || String(e.category || "").toLowerCase() !== "tax") continue;
        const desc = String(e.description || "").toLowerCase();
        if (desc.includes("inclusive")) continue;
        const matched = sortedTaxes.find((t: any) => desc.includes(String(t.name || "").toLowerCase()));
        const noLongerExclusive =
          matched &&
          (String(matched.status || "").toLowerCase().trim() !== "active" ||
            (toFiniteNumber(matched.percentage) ?? 0) <= 0 ||
            Boolean(matched.isInclusive));
        if (noLongerExclusive) {
          staleExclusiveTaxDebits += toFiniteNumber(e.amount) ?? 0;
        }
      }
      staleExclusiveTaxDebits = round2(staleExclusiveTaxDebits);
    }

    const embeddedFnbTaxByRuleKey: Record<string, number> = {};
    let totalFnbEmbeddedExclTax = 0;
    let totalFnbSelfTaxedPreTaxBase = 0;
    if (!isNoShowOrCancelled) {
      for (const e of reconciledEntries) {
        const split = resolveEmailFnbDebitTaxSplit(
          e,
          effectiveHotel,
          reconciledEntries,
          allowLiveTaxModeSync
        );
        if (!split.carriesOwnExclusiveTax) continue;
        totalFnbEmbeddedExclTax += split.embeddedExclusiveTax;
        totalFnbSelfTaxedPreTaxBase += split.preTaxAmount;
        for (const [k, v] of Object.entries(split.embeddedTaxByRuleKey)) {
          embeddedFnbTaxByRuleKey[k] = Number(((embeddedFnbTaxByRuleKey[k] || 0) + v).toFixed(2));
        }
      }
      totalFnbEmbeddedExclTax = round2(totalFnbEmbeddedExclTax);
      totalFnbSelfTaxedPreTaxBase = round2(totalFnbSelfTaxedPreTaxBase);
    }

    const unpostedRoomTaxBase = round2(unpostedBookedRoomBase + unpostedOverstayBase);
    const subtotalBeforeExclusiveTax = Math.max(
      0,
      round2(summary.grossTotal - summary.exclusiveTaxes - totalFnbEmbeddedExclTax + unpostedRoomTaxBase)
    );

    const postedRoomInclusiveTax = reconciledEntries
      .filter((e) => {
        if (e.type !== "debit" || String(e.category || "").toLowerCase() !== "tax") return false;
        const desc = String(e.description || "").toLowerCase();
        return (
          desc.includes("inclusive") &&
          !desc.includes("restaurant") &&
          !desc.includes("f & b") &&
          !desc.includes("f&b") &&
          !desc.includes("food") &&
          !desc.includes("service") &&
          !desc.includes("laundry")
        );
      })
      .reduce((acc, e) => acc + (toFiniteNumber(e.amount) ?? 0), 0);
    const roomOnlySubtotal = Math.max(
      0,
      round2(summary.roomCharges + postedRoomInclusiveTax + unpostedRoomTaxBase)
    );

    const postedFnbNonTaxSum = reconciledEntries
      .filter((e) => e.type === "debit" && !isRateAdjustmentEntry(e) && isEmailFnbBucket(e))
      .reduce((acc, e) => acc + (toFiniteNumber(e.amount) ?? 0), 0);
    const postedFnbInclusiveTax = reconciledEntries
      .filter((e) => {
        if (e.type !== "debit" || String(e.category || "").toLowerCase() !== "tax") return false;
        const desc = String(e.description || "").toLowerCase();
        return (
          desc.includes("inclusive") &&
          (desc.includes("restaurant") || desc.includes("f & b") || desc.includes("f&b") || desc.includes("food"))
        );
      })
      .reduce((acc, e) => acc + (toFiniteNumber(e.amount) ?? 0), 0);
    const fbSubtotal = Math.max(
      0,
      round2(postedFnbNonTaxSum - totalFnbEmbeddedExclTax + postedFnbInclusiveTax)
    );
    const serviceOnlySubtotal = Math.max(
      0,
      round2(subtotalBeforeExclusiveTax - roomOnlySubtotal - fbSubtotal)
    );

    const explicitFallbackDiscount = toFiniteNumber(input.fallbackDiscountAmount);
    const estimatedGrossBeforeDiscount = round2(
      summary.grossTotal + unpostedRoomTaxBase - staleExclusiveTaxDebits
    );
    const extraFallbackDiscount =
      summary.discounts <= 0.01
        ? explicitFallbackDiscount !== undefined && explicitFallbackDiscount > 0
          ? round2(explicitFallbackDiscount)
          : res
            ? resolveReservationDiscount(res, estimatedGrossBeforeDiscount)
            : 0
        : 0;
    const discountAmount = round2(summary.discounts + extraFallbackDiscount);
    const discountRatio =
      subtotalBeforeExclusiveTax > 0
        ? Math.max(0, (subtotalBeforeExclusiveTax - discountAmount) / subtotalBeforeExclusiveTax)
        : 0;

    let additionalExclusiveTax = 0;
    for (const tax of activeTaxes) {
      if (tax.isInclusive) continue;
      const pct = toFiniteNumber(tax.percentage) ?? 0;
      if (pct <= 0) continue;
      const taxNameLower = String(tax.name || "").toLowerCase();
      const taxCat = String(tax.category || "").toLowerCase().trim();
      const taxRuleKey = getEmailTaxRuleKey(tax);
      const embeddedFnbTaxForThisTax = round2(embeddedFnbTaxByRuleKey[taxRuleKey] || 0);
      const fnbPreTaxToExclude = totalFnbSelfTaxedPreTaxBase;
      const rawApplicableSubtotal =
        taxCat === "room"
          ? roomOnlySubtotal
          : taxCat === "restaurant" || taxCat === "f & b" || taxCat === "f&b" || taxCat === "food"
            ? Math.max(0, round2(fbSubtotal - fnbPreTaxToExclude))
            : taxCat === "service"
              ? serviceOnlySubtotal
              : Math.max(0, round2(subtotalBeforeExclusiveTax - fnbPreTaxToExclude));
      const isActiveStay = !isCheckedOutRes && !isNoShowOrCancelled;
      const reducesTaxableBase =
        isActiveStay &&
        discountAmount > 0.01 &&
        tax.discountReducesTaxableBase !== false;
      const nonPreTaxedDiscountRatio =
        rawApplicableSubtotal > 0 && fnbPreTaxToExclude > 0 && (taxCat === "all" || !taxCat)
          ? Math.max(0, (rawApplicableSubtotal - discountAmount) / rawApplicableSubtotal)
          : discountRatio;
      const applicableSubtotal = reducesTaxableBase
        ? taxCat === "all" || !taxCat
          ? Math.max(0, round2(rawApplicableSubtotal - discountAmount))
          : Math.max(0, round2(rawApplicableSubtotal * nonPreTaxedDiscountRatio))
        : rawApplicableSubtotal;

      const matchingExclusiveTaxDebits = reconciledEntries.filter(
        (e) =>
          e.type === "debit" &&
          String(e.category || "").toLowerCase() === "tax" &&
          !String(e.description || "").toLowerCase().includes("inclusive") &&
          taxNameLower.length > 0 &&
          (String(e.description || "").toLowerCase().includes(taxNameLower) ||
            String(e.chargeType || "").toLowerCase().includes(taxNameLower))
      );
      const matchingExclusiveTaxCredits = reconciledEntries.filter(
        (e) =>
          e.type === "credit" &&
          String(e.category || "").toLowerCase() === "tax" &&
          !String(e.description || "").toLowerCase().includes("inclusive") &&
          taxNameLower.length > 0 &&
          (String(e.description || "").toLowerCase().includes(taxNameLower) ||
            String(e.chargeType || "").toLowerCase().includes(taxNameLower))
      );
      const rateAdjustmentExclusiveTaxPosted = Number(
        (
          matchingExclusiveTaxDebits
            .filter((e) => String(e.description || "").toLowerCase().includes("room transfer"))
            .reduce((acc, e) => acc + (toFiniteNumber(e.amount) ?? 0), 0) -
          matchingExclusiveTaxCredits
            .filter((e) => String(e.description || "").toLowerCase().includes("room transfer"))
            .reduce((acc, e) => acc + (toFiniteNumber(e.amount) ?? 0), 0)
        ).toFixed(2)
      );

      const hasRateChangeInLedger =
        allowLiveTaxModeSync &&
        matchingExclusiveTaxDebits.some(
          (e) => !String(e.description || "").includes(`(${pct}%)`)
        );

      const postedMatchingSum = Math.max(
        0,
        round2(
          matchingExclusiveTaxDebits.reduce(
            (acc, e) => acc + (toFiniteNumber(e.amount) ?? 0),
            0
          ) -
            matchingExclusiveTaxCredits.reduce(
              (acc, e) => acc + (toFiniteNumber(e.amount) ?? 0),
              0
            )
        )
      );
      const nonPreTaxedTargetExcl = round2(applicableSubtotal * (pct / 100));
      const targetExcl = Math.max(
        0,
        round2(nonPreTaxedTargetExcl + embeddedFnbTaxForThisTax + rateAdjustmentExclusiveTaxPosted)
      );
      const alreadyInGrossForTax = round2(postedMatchingSum + embeddedFnbTaxForThisTax);

      if (allowLiveTaxModeSync && matchingExclusiveTaxDebits.length === 0) {
        if (applicableSubtotal > 0.01) {
          additionalExclusiveTax += nonPreTaxedTargetExcl;
        }
      } else if (
        isActiveStay &&
        matchingExclusiveTaxDebits.length > 0 &&
        (reducesTaxableBase || hasRateChangeInLedger || targetExcl > alreadyInGrossForTax + 0.05)
      ) {
        additionalExclusiveTax += Number((targetExcl - alreadyInGrossForTax).toFixed(2));
      } else if (unpostedRoomTaxBase > 0 && isEmailRoomApplicableTax(tax)) {
        additionalExclusiveTax += round2(unpostedRoomTaxBase * (pct / 100));
      }
    }
    additionalExclusiveTax = round2(additionalExclusiveTax);

    const netProjectionDelta = Number(
      (unpostedRoomTaxBase + additionalExclusiveTax - staleExclusiveTaxDebits).toFixed(2)
    );

    const originalAmount = round2(summary.grossTotal + netProjectionDelta);
    const rateAdjustments = Number(summary.rateAdjustments.toFixed(2));

    const netPayableAmount = round2(
      Math.max(0, summary.netCharges + netProjectionDelta - extraFallbackDiscount)
    );
    const recordedNetPayments = summary.netPaymentsReceived;
    const amountPaid =
      triggerPayment !== undefined && triggerPayment > 0 && recordedNetPayments === 0
        ? round2(triggerPayment)
        : recordedNetPayments;

    const signedBalance = Number(
      (
        summary.balanceDue +
        netProjectionDelta -
        extraFallbackDiscount -
        (recordedNetPayments === 0 && triggerPayment !== undefined && triggerPayment > 0
          ? triggerPayment
          : 0)
      ).toFixed(2)
    );
    const remainingBalance = signedBalance > 0.01 ? round2(signedBalance) : 0;
    const creditBalance = signedBalance < -0.01 ? round2(Math.abs(signedBalance)) : 0;

    const paymentStatus: EmailPaymentStatusLabel =
      netPayableAmount <= 0.01
        ? "No Balance Due"
        : remainingBalance <= 0.01
          ? "Fully Settled"
          : amountPaid > 0.01
            ? "Partially Paid"
            : "Unpaid";

    const exclusiveTaxTotal = round2(
      Math.max(
        0,
        summary.exclusiveTaxes + totalFnbEmbeddedExclTax + additionalExclusiveTax - staleExclusiveTaxDebits
      )
    );
    let inclusiveTaxTotal = 0;
    if (summary.inclusiveTaxes > 0.005) {
      let unpostedRoomInclusiveTax = 0;
      if (unpostedRoomTaxBase > 0.01) {
        for (const tax of activeTaxes) {
          if (!tax.isInclusive || !isEmailRoomApplicableTax(tax)) continue;
          const pct = toFiniteNumber(tax.percentage) ?? 0;
          if (pct > 0) {
            unpostedRoomInclusiveTax += round2(
              unpostedRoomTaxBase - unpostedRoomTaxBase / (1 + pct / 100)
            );
          }
        }
        unpostedRoomInclusiveTax = round2(unpostedRoomInclusiveTax);
      }
      inclusiveTaxTotal = round2(Math.max(0, summary.inclusiveTaxes + unpostedRoomInclusiveTax));
    } else {
      let computedInclusiveTax = 0;
      for (const tax of activeTaxes) {
        if (!tax.isInclusive) continue;
        const pct = toFiniteNumber(tax.percentage) ?? 0;
        if (pct <= 0) continue;
        const taxCat = String(tax.category || "").toLowerCase().trim();
        const rawBase =
          taxCat === "room"
            ? roomOnlySubtotal
            : taxCat === "restaurant" || taxCat === "f & b" || taxCat === "f&b" || taxCat === "food"
              ? fbSubtotal
              : taxCat === "service"
                ? serviceOnlySubtotal
                : subtotalBeforeExclusiveTax;
        const inclusiveRoomAdj = isEmailRoomApplicableTax(tax) ? summary.rateAdjustments : 0;
        const rawInclApplicable = Math.max(0, round2(rawBase + inclusiveRoomAdj));
        const reducesTaxableBase =
          allowLiveTaxModeSync &&
          discountAmount > 0.01 &&
          tax.discountReducesTaxableBase !== false;
        const inclDiscountRatio =
          rawInclApplicable > 0
            ? Math.max(0, (rawInclApplicable - discountAmount) / rawInclApplicable)
            : 0;
        const inclApplicable = reducesTaxableBase
          ? taxCat === "all" || !taxCat
            ? Math.max(0, round2(rawInclApplicable - discountAmount))
            : Math.max(0, round2(rawInclApplicable * inclDiscountRatio))
          : rawInclApplicable;
        if (inclApplicable > 0.005) {
          computedInclusiveTax += round2(inclApplicable - inclApplicable / (1 + pct / 100));
        }
      }
      inclusiveTaxTotal = round2(computedInclusiveTax);
    }
    const taxAmount = round2(exclusiveTaxTotal + inclusiveTaxTotal);
    const subtotalBeforeTax =
      taxAmount > 0.005
        ? round2(Math.max(0, subtotalBeforeExclusiveTax - inclusiveTaxTotal))
        : undefined;
    const taxLabel = buildEmailTaxLabelFromRules(activeTaxes, exclusiveTaxTotal, inclusiveTaxTotal);

    return {
      originalAmount,
      discountAmount,
      rateAdjustments,
      ...(taxAmount > 0.005
        ? {
            subtotalBeforeTax,
            taxAmount,
            exclusiveTaxTotal,
            inclusiveTaxTotal,
            taxLabel,
          }
        : {}),
      netPayableAmount,
      amountPaid,
      remainingBalance,
      creditBalance,
      paymentStatus,
      hasFinancialData:
        originalAmount > 0 ||
        netPayableAmount > 0 ||
        amountPaid > 0 ||
        discountAmount > 0 ||
        Math.abs(rateAdjustments) > 0,
    };
  }

  // 2. Reservation-record path (no ledger entries loaded yet)
  const resTotalRaw = toFiniteNumber(res?.totalAmount);
  const hasStoredTaxInclusivityConflict = Boolean(
    allowLiveTaxModeSync &&
      res &&
      ((Array.isArray(res.taxDetails) &&
        res.taxDetails.some((st: any) => {
          const stName = String(st?.name || "").toLowerCase().trim();
          const matchedActive = activeTaxes.find(
            (t) => String(t?.name || "").toLowerCase().trim() === stName
          );
          if (matchedActive) {
            return Boolean(st?.isInclusive) !== Boolean(matchedActive.isInclusive);
          }
          return !st?.isInclusive;
        })) ||
        (() => {
          if (resTotalRaw === undefined || stayParts.roomOnlyTotal <= 0) return false;
          if (resTotalRaw <= stayParts.roomOnlyTotal + 0.5) return false;
          const activeInclPct = activeTaxes
            .filter((t) => Boolean(t.isInclusive))
            .reduce((s, t) => s + (toFiniteNumber(t.percentage) ?? 0), 0);
          if (activeInclPct <= 0) return false;
          const expectedOldExcl = stayParts.roomOnlyTotal * (1 + activeInclPct / 100);
          return Math.abs(resTotalRaw - expectedOldExcl) <= Math.max(2, resTotalRaw * 0.005);
        })())
  );

  const hasTransfer = res ? hasEmailRoomTransfer(res, input.hotel, entries) : false;

  const rawTotalBase =
    snapshotStayTotal > 0 && (hasStoredTaxInclusivityConflict || hasTransfer)
      ? snapshotStayTotal
      : Math.max(
          resTotalRaw ?? toFiniteNumber(input.fallbackOriginalAmount) ?? 0,
          snapshotStayTotal
        );

  const hasAnyTotalSource =
    resTotalRaw !== undefined ||
    toFiniteNumber(input.fallbackOriginalAmount) !== undefined ||
    snapshotStayTotal > 0 ||
    (overrideStayTotal !== undefined && overrideStayTotal > 0);
  const rawTotal = hasAnyTotalSource
    ? overrideStayTotal !== undefined &&
      overrideStayTotal > 0 &&
      !hasStoredTaxInclusivityConflict
      ? Math.max(rawTotalBase, overrideStayTotal)
      : rawTotalBase
    : undefined;
  const rawPaid = toFiniteNumber(res?.paidAmount) ?? toFiniteNumber(input.fallbackAmountPaid);

  if (rawTotal === undefined && rawPaid === undefined && triggerPayment === undefined) {
    const fbBal = toFiniteNumber(input.fallbackOutstandingBalance);
    return {
      originalAmount: 0,
      discountAmount: round2(input.fallbackDiscountAmount || 0),
      netPayableAmount: 0,
      amountPaid: 0,
      remainingBalance: fbBal !== undefined ? round2(Math.max(0, fbBal)) : 0,
      paymentStatus: fbBal !== undefined && fbBal > 0.01 ? "Partially Paid" : "No Balance Due",
      hasFinancialData: fbBal !== undefined,
    };
  }

  const originalAmount = round2(Math.max(0, rawTotal ?? 0));
  const explicitFallbackDiscount = toFiniteNumber(input.fallbackDiscountAmount);
  const discountAmount =
    explicitFallbackDiscount !== undefined && explicitFallbackDiscount > 0
      ? round2(explicitFallbackDiscount)
      : res
        ? resolveReservationDiscount(res, originalAmount)
        : 0;

  // Preserve No-Show / Cancelled classification: unpaid booking total is NOT guest debt unless penalty posted
  const postedPenalty =
    toFiniteNumber(res?.postedPenaltyAmount) ??
    toFiniteNumber(res?.penaltyAmount) ??
    0;
  if (isNoShowOrCancelled && postedPenalty <= 0.01) {
    const paidVal = round2(Math.max(0, rawPaid ?? 0));
    return {
      originalAmount,
      discountAmount,
      netPayableAmount: 0,
      amountPaid: paidVal,
      remainingBalance: 0,
      paymentStatus: "No Balance Due",
      hasFinancialData: originalAmount > 0 || paidVal > 0,
    };
  }

  const effectiveGross = isNoShowOrCancelled ? round2(postedPenalty) : originalAmount;
  const netPayableAmount = round2(Math.max(0, effectiveGross - discountAmount));

  const recordedPaid = round2(Math.max(0, rawPaid ?? 0));
  const amountPaid =
    triggerPayment !== undefined && triggerPayment > 0 && recordedPaid === 0
      ? round2(triggerPayment)
      : recordedPaid;

  let remainingBalance = round2(Math.max(0, netPayableAmount - amountPaid));

  // Only respect pre-settled ledgerBalance when NOT extending/transferring a stay and snapshot doesn't exceed res.totalAmount
  const ledgerBalance = toFiniteNumber(res?.ledgerBalance);
  if (
    !input.ignoreStaleReservationBalance &&
    !hasStoredTaxInclusivityConflict &&
    snapshotStayTotal <= (resTotalRaw ?? 0) + 0.01 &&
    ledgerBalance !== undefined &&
    ledgerBalance >= 0 &&
    ledgerBalance < remainingBalance &&
    (res?.paymentStatus === "paid" || res?.paymentStatus === "settled" || ledgerBalance <= 0.01)
  ) {
    remainingBalance = round2(Math.max(0, ledgerBalance));
  }

  if (remainingBalance <= 0.01) {
    remainingBalance = 0;
  }

  const paymentStatus: EmailPaymentStatusLabel =
    netPayableAmount <= 0.01 && originalAmount <= 0.01
      ? "No Balance Due"
      : remainingBalance <= 0.01
        ? "Fully Settled"
        : amountPaid > 0.01
          ? "Partially Paid"
          : "Unpaid";

  // Compute read-only tax breakdown for reservation-only path from effective snapshot rules
  const resRoomActiveTaxes = activeTaxes.filter((t) => isEmailRoomApplicableTax(t));
  const exclRoomTaxes = resRoomActiveTaxes.filter((t) => !t?.isInclusive);
  const inclRoomTaxes = resRoomActiveTaxes.filter((t) => Boolean(t?.isInclusive));
  let resExclTaxTotal = 0;
  let resInclTaxTotal = 0;
  if (!isNoShowOrCancelled && originalAmount > 0.01 && resRoomActiveTaxes.length > 0) {
    const roomBase = stayParts.roomOnlyTotal > 0 ? stayParts.roomOnlyTotal : 0;
    if (exclRoomTaxes.length > 0) {
      if (roomBase > 0) {
        resExclTaxTotal = computeEmailExclusiveRoomTax(roomBase, effectiveHotel);
      } else {
        const exclPct = exclRoomTaxes.reduce((s, t) => s + (toFiniteNumber(t?.percentage) ?? 0), 0);
        if (exclPct > 0) {
          resExclTaxTotal = round2(originalAmount - originalAmount / (1 + exclPct / 100));
        }
      }
    }
    if (inclRoomTaxes.length > 0) {
      const inclBase = roomBase > 0 ? roomBase : Math.max(0, originalAmount - resExclTaxTotal);
      for (const t of inclRoomTaxes) {
        const pct = toFiniteNumber(t?.percentage) ?? 0;
        if (pct > 0) {
          resInclTaxTotal += round2(inclBase - inclBase / (1 + pct / 100));
        }
      }
      resInclTaxTotal = round2(resInclTaxTotal);
    }
  }
  const resTaxAmount = round2(resExclTaxTotal + resInclTaxTotal);
  const resSubtotalBeforeTax =
    resTaxAmount > 0.005
      ? round2(Math.max(0, originalAmount - resExclTaxTotal - resInclTaxTotal))
      : undefined;
  const resTaxLabel = buildEmailTaxLabelFromRules(resRoomActiveTaxes, resExclTaxTotal, resInclTaxTotal);

  return {
    originalAmount,
    discountAmount,
    ...(resTaxAmount > 0.005
      ? {
          subtotalBeforeTax: resSubtotalBeforeTax,
          taxAmount: resTaxAmount,
          exclusiveTaxTotal: resExclTaxTotal,
          inclusiveTaxTotal: resInclTaxTotal,
          taxLabel: resTaxLabel,
        }
      : {}),
    netPayableAmount,
    amountPaid,
    remainingBalance,
    paymentStatus,
    hasFinancialData: originalAmount > 0 || amountPaid > 0 || discountAmount > 0,
  };
}

const PAYMENT_TRIGGER_EVENTS = new Set<string>([
  "payment.received",
  "receipt.sent",
  "invoice.issued",
]);

const TRANSACTION_AMOUNT_EVENTS = new Set<string>([
  "fnb.order_posted",
  "fnb.order_voided",
  "folio.charge_posted",
  "folio.charge_voided",
  "folio.discount_applied",
  "folio.balance_transferred",
  "corporate.city_ledger_transfer",
  "corporate.payment_settled",
  "system.daily_revenue_deficit",
  "system.operational_alert",
]);

export interface NotificationEventFinancialResolution {
  financialBreakdown: EmailFinancialBreakdown;
  totalAmount?: number;
  subtotalAmount?: number;
  taxAmount?: number;
  taxLabel?: string;
  chargeAmount?: number;
  originalAmount?: number;
  discountAmount?: number;
  rateAdjustments?: number;
  amountPaid?: number;
  balanceDue?: number;
  creditBalance?: number;
  paymentStatus?: string;
  depositAmount?: number;
  depositBalance?: number;
  refundAmount?: number;
}

/**
 * Pure, read-only resolver for email render-context financial amounts across all platform events.
 *
 * Prevents two critical inaccuracies:
 * 1. Non-payment events (F&B charge, folio charge, void, discount, balance transfer, stay extension,
 *    room transfer) NEVER pass `meta.amount` as `paymentAmount` into `computeEmailFinancialBreakdown`.
 * 2. Transaction-scoped events (e.g. posting a ₦20,000 F&B order on a ₦239,100 stay) strictly bind
 *    both `chargeAmount` ({{charge_amount}}) and `totalAmount` ({{total_amount}}) to the exact
 *    transaction amount (₦20,000), NEVER overwriting it with the cumulative stay total (₦239,100).
 */
export function resolveNotificationEventFinancials(params: {
  eventType: string;
  hotel?: Record<string, any> | null;
  reservation?: Record<string, any> | null;
  ledgerEntries?: Array<Record<string, any>>;
  meta?: Record<string, any> | null;
  corporateCurrentBalance?: number | null;
}): NotificationEventFinancialResolution {
  const { eventType, hotel, reservation, ledgerEntries, corporateCurrentBalance } = params;
  const meta = params.meta && typeof params.meta === "object" ? params.meta : {};

  const metaAmount = toFiniteNumber(meta.amount);
  const metaOutstanding = toFiniteNumber(meta.outstandingBalance);
  const metaDiscount = toFiniteNumber(meta.discountAmount);
  const metaDepositBalanceAfter = toFiniteNumber(meta.depositBalanceAfter);
  const metaAdditionalCharge = toFiniteNumber(meta.additionalCharge);
  const metaNewTotalAmount = toFiniteNumber(meta.newTotalAmount);
  const metaPriceDifference = toFiniteNumber(meta.priceDifference);
  const corpBalance = toFiniteNumber(corporateCurrentBalance);

  const isPaymentEvent = PAYMENT_TRIGGER_EVENTS.has(eventType);
  const isTransactionEvent = TRANSACTION_AMOUNT_EVENTS.has(eventType);
  const isCorporateEvent = eventType.startsWith("corporate.");
  const isStayExtendedEvent = eventType === "reservation.stay_extended";
  const isRoomTransferredEvent = eventType === "reservation.room_transferred";
  const isStayTotalMutationEvent = isStayExtendedEvent || isRoomTransferredEvent;
  const hasPostedLedgerEntries = Array.isArray(ledgerEntries) && ledgerEntries.length > 0;
  // For room transfers with posted ledger entries, computeFolioSummary is authoritative;
  // never override it with stale meta.newTotalAmount.
  const effectiveStayTotalOverride =
    (isStayExtendedEvent || (isRoomTransferredEvent && !hasPostedLedgerEntries)) &&
    metaNewTotalAmount !== undefined &&
    metaNewTotalAmount > 0
      ? metaNewTotalAmount
      : undefined;

  const financialBreakdown = computeEmailFinancialBreakdown({
    hotel,
    reservation,
    ledgerEntries,
    paymentAmount: isPaymentEvent ? metaAmount : undefined,
    fallbackOutstandingBalance: metaOutstanding,
    fallbackDiscountAmount: metaDiscount,
    effectiveStayTotal: effectiveStayTotalOverride,
    ignoreStaleReservationBalance: isStayTotalMutationEvent,
    allowUnpostedStayExtensionProjection: isStayExtendedEvent,
  });

  // Base reservation/folio figures
  const originalAmount =
    financialBreakdown.originalAmount > 0 ? financialBreakdown.originalAmount : undefined;
  let discountAmount =
    financialBreakdown.discountAmount > 0 ? financialBreakdown.discountAmount : undefined;
  const rateAdjustments = financialBreakdown.rateAdjustments || 0;
  let amountPaid: number | undefined =
    financialBreakdown.amountPaid > 0 ? financialBreakdown.amountPaid : undefined;
  let balanceDue: number | undefined =
    isCorporateEvent && corpBalance !== undefined
      ? round2(Math.max(0, corpBalance))
      : reservation || metaOutstanding !== undefined || hasPostedLedgerEntries
        ? financialBreakdown.remainingBalance
        : undefined;
  const creditBalance: number | undefined =
    isCorporateEvent && corpBalance !== undefined
      ? corpBalance < -0.005
        ? round2(Math.abs(corpBalance))
        : undefined
      : financialBreakdown.creditBalance && financialBreakdown.creditBalance > 0
        ? financialBreakdown.creditBalance
        : undefined;
  let paymentStatus: string | undefined = financialBreakdown.hasFinancialData
    ? financialBreakdown.paymentStatus
    : undefined;

  let chargeAmount: number | undefined;
  let totalAmount: number | undefined;
  let depositAmount: number | undefined;
  let depositBalance: number | undefined =
    metaDepositBalanceAfter !== undefined ? round2(Math.max(0, metaDepositBalanceAfter)) : undefined;
  let refundAmount: number | undefined;

  if (eventType === "refund.processed") {
    refundAmount = metaAmount !== undefined ? round2(Math.max(0, metaAmount)) : undefined;
    chargeAmount = refundAmount;
    totalAmount = refundAmount;
    balanceDue = undefined;
    paymentStatus = "Refund Processed";
  } else if (eventType === "deposit.received") {
    depositAmount = metaAmount !== undefined ? round2(Math.max(0, metaAmount)) : undefined;
    chargeAmount = depositAmount;
    totalAmount = depositAmount;
  } else if (isTransactionEvent) {
    // Strictly bind transaction amount to the posted/voided/discounted/transferred figure (e.g. 20,000),
    // never to the cumulative reservation total (e.g. 239,100).
    const txVal = metaAmount !== undefined ? round2(Math.max(0, metaAmount)) : undefined;
    chargeAmount = txVal;
    totalAmount = txVal;

    if (eventType === "folio.discount_applied" && txVal !== undefined) {
      discountAmount = txVal;
    }
    if (eventType === "corporate.payment_settled" && txVal !== undefined) {
      amountPaid = txVal;
    }
  } else if (isStayExtendedEvent) {
    chargeAmount =
      metaAdditionalCharge !== undefined ? round2(Math.max(0, metaAdditionalCharge)) : undefined;
    totalAmount =
      financialBreakdown.netPayableAmount > 0
        ? financialBreakdown.netPayableAmount
        : metaNewTotalAmount !== undefined
          ? round2(Math.max(0, metaNewTotalAmount))
          : undefined;
  } else if (isRoomTransferredEvent) {
    chargeAmount =
      metaPriceDifference !== undefined ? round2(Math.abs(metaPriceDifference)) : undefined;
    // Always use authoritative netCharges (gross + signed rate adjustment - discounts)
    totalAmount =
      financialBreakdown.hasFinancialData
        ? financialBreakdown.netPayableAmount
        : metaNewTotalAmount !== undefined
          ? round2(Math.max(0, metaNewTotalAmount))
          : undefined;
    // Always populate Amount Paid (even when 0) so Room Transfer email shows exact real payments received
    amountPaid = financialBreakdown.amountPaid;
  } else if (eventType === "payment.received" || eventType === "receipt.sent") {
    chargeAmount = metaAmount !== undefined ? round2(Math.max(0, metaAmount)) : undefined;
    amountPaid =
      metaAmount !== undefined
        ? round2(Math.max(0, metaAmount))
        : financialBreakdown.amountPaid > 0
          ? financialBreakdown.amountPaid
          : undefined;
    totalAmount =
      financialBreakdown.netPayableAmount > 0
        ? financialBreakdown.netPayableAmount
        : chargeAmount;
  } else {
    chargeAmount = metaAmount !== undefined ? round2(Math.max(0, metaAmount)) : undefined;
    totalAmount =
      financialBreakdown.netPayableAmount > 0
        ? financialBreakdown.netPayableAmount
        : chargeAmount;
  }

  const includeStayTaxBreakdown =
    !isTransactionEvent &&
    eventType !== "refund.processed" &&
    eventType !== "deposit.received" &&
    Boolean(financialBreakdown.taxAmount && financialBreakdown.taxAmount > 0.005);

  return {
    financialBreakdown,
    totalAmount,
    ...(includeStayTaxBreakdown
      ? {
          subtotalAmount: financialBreakdown.subtotalBeforeTax,
          taxAmount: financialBreakdown.taxAmount,
          taxLabel: financialBreakdown.taxLabel,
        }
      : {}),
    chargeAmount,
    originalAmount,
    discountAmount,
    rateAdjustments,
    amountPaid,
    balanceDue,
    creditBalance,
    paymentStatus,
    depositAmount,
    depositBalance,
    refundAmount,
  };
}

