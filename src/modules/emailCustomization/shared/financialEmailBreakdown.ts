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

function computeEmailExclusiveRoomTax(amount: number, hotel?: Record<string, any> | null): number {
  if (amount <= 0) return 0;
  const activeExclusiveRoomTaxes = Array.isArray(hotel?.taxes)
    ? hotel!.taxes.filter((t: any) => {
        const status = String(t?.status || "").toLowerCase().trim();
        const category = String(t?.category || "").toLowerCase().trim();
        return (
          status === "active" &&
          category !== "restaurant" &&
          category !== "f & b" &&
          category !== "food" &&
          t?.isInclusive === false
        );
      })
    : [];
  let exclusiveTaxTotal = 0;
  for (const tax of activeExclusiveRoomTaxes) {
    const pct = toFiniteNumber(tax?.percentage) ?? 0;
    if (pct > 0) {
      exclusiveTaxTotal += amount * (pct / 100);
    }
  }
  return round2(exclusiveTaxTotal);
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
): { bookedTotalWithExclTax: number; overstayTotalWithExclTax: number; totalWithExclTax: number; fallbackNightly: number } {
  const bookedNights = computeBookedNightsFromReservation(res);
  const snapshot = res.rateSnapshot && typeof res.rateSnapshot === "object" ? res.rateSnapshot : null;
  let roomTotal = 0;

  if (snapshot && Array.isArray(snapshot.nightlyRates) && snapshot.nightlyRates.length > 0) {
    const byIndex = new Map<number, number>();
    for (const rec of snapshot.nightlyRates) {
      const idx = toFiniteNumber(rec?.nightIndex);
      const rate = toFiniteNumber(rec?.rate);
      if (idx !== undefined && rate !== undefined && rate >= 0) {
        byIndex.set(Math.round(idx), rate);
      }
    }
    const fallbackRate =
      toFiniteNumber(snapshot.originalNightlyRate) ??
      toFiniteNumber(res.nightlyRate) ??
      toFiniteNumber(res.originalNightlyRate) ??
      0;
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
    toFiniteNumber(snapshot?.originalNightlyRate) ??
    toFiniteNumber(res.nightlyRate) ??
    toFiniteNumber(res.originalNightlyRate) ??
    toFiniteNumber(res.roomPrice) ??
    (bookedNights > 0 && roomTotal > 0 ? roomTotal / bookedNights : 0);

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
    bookedTotalWithExclTax,
    overstayTotalWithExclTax,
    totalWithExclTax: round2(bookedTotalWithExclTax + overstayTotalWithExclTax),
    fallbackNightly,
  };
}

/**
 * Computes accurate, read-only financial breakdown figures for outgoing emails
 * matching the authoritative PMS calculation (`calculateReservationAccount`).
 *
 * Strictly zero external/client imports so it runs identically in native Node 22 ESM (`node server.ts`),
 * Vite, and `tsx`.
 *
 * Example verified scenarios:
 * - Stay extension / postponement:
 *   Updated Total Stay Charges: 288,000, Paid from Guest Account: 35,900
 *   => netPayableAmount = 288,000, amountPaid = 35,900, remainingBalance = 252,100
 * - Discount settled:
 *   Original Room Charge: 100,000, Discount Granted: 20,000, Amount Paid: 80,000
 *   => netPayableAmount = 80,000, remainingBalance = 0, paymentStatus = "Fully Settled"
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

  // Authoritative full booked + extended stay room total from rateSnapshot (never understated
  // even when recalculateReservationAccountFromLedger overwrites reservation.totalAmount to posted debits)
  const stayParts =
    res && !isNoShowOrCancelled
      ? resolveBookedStayBreakdownWithExclusiveTax(res, input.hotel, entries, input.currentTime)
      : { bookedTotalWithExclTax: 0, overstayTotalWithExclTax: 0, totalWithExclTax: 0, fallbackNightly: 0 };
  const snapshotStayTotal = stayParts.totalWithExclTax;

  // 1. Authoritative single-source-of-truth ledger path via computeFolioSummary
  if (entries.length > 0) {
    const summary = computeFolioSummary(entries, {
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

    // ONLY for stay_extended events where newly added future nights are in rateSnapshot/override
    // and not yet posted to the ledger, include the strictly room-only unposted extension delta.
    // NEVER use reservation.totalAmount here (it already includes F&B and would double-count!).
    let unpostedExtensionDelta = 0;
    if (input.allowUnpostedStayExtensionProjection && !isNoShowOrCancelled) {
      const postedRoomAndTax = summary.roomCharges + summary.taxes;
      const roomSnapshotDelta =
        stayParts.bookedTotalWithExclTax > postedRoomAndTax + 0.01
          ? stayParts.bookedTotalWithExclTax - postedRoomAndTax
          : 0;
      const overrideDelta =
        overrideStayTotal !== undefined && overrideStayTotal > summary.netCharges + 0.01
          ? overrideStayTotal - summary.netCharges
          : 0;
      unpostedExtensionDelta = round2(Math.max(roomSnapshotDelta, overrideDelta));
    }

    // Read-only unposted live overstay charges for active checked-in reservations past grace period
    // (using post-transfer room rate if transferred, never double-counting already posted overstay debits).
    let unpostedLiveOverstayDelta = 0;
    if (!isNoShowOrCancelled && res && resStatus === "checked_in" && res.autoNightDeduction !== false) {
      const postedOverstayCount = entries.filter(
        (e) =>
          e.type === "debit" &&
          !isRateAdjustmentEntry(e) &&
          (e.chargeType === "overstay" || String(e.description || "").toLowerCase().includes("overstay"))
      ).length;
      const liveOverstayNights = computeEmailOverstayNights(res, input.hotel, input.currentTime);
      const unpostedOverstayNights = Math.max(0, liveOverstayNights - postedOverstayCount);
      if (unpostedOverstayNights > 0) {
        const overstayRate = resolveEmailOverstayNightlyRate(
          res,
          input.hotel,
          entries,
          stayParts.fallbackNightly
        );
        if (overstayRate > 0) {
          const baseOverstay = round2(unpostedOverstayNights * overstayRate);
          unpostedLiveOverstayDelta = round2(
            baseOverstay + computeEmailExclusiveRoomTax(baseOverstay, input.hotel)
          );
        }
      }
    }

    const originalAmount = round2(summary.grossTotal + unpostedExtensionDelta + unpostedLiveOverstayDelta);
    const rateAdjustments = Number(summary.rateAdjustments.toFixed(2));
    const explicitFallbackDiscount = toFiniteNumber(input.fallbackDiscountAmount);
    const extraFallbackDiscount =
      summary.discounts <= 0.01
        ? explicitFallbackDiscount !== undefined && explicitFallbackDiscount > 0
          ? round2(explicitFallbackDiscount)
          : res
            ? resolveReservationDiscount(res, originalAmount)
            : 0
        : 0;
    const discountAmount = round2(summary.discounts + extraFallbackDiscount);

    // Net charges = grossTotal + signed rateAdjustments - discounts (+ unposted extension/overstay deltas)
    const netPayableAmount = round2(
      Math.max(0, summary.netCharges + unpostedExtensionDelta + unpostedLiveOverstayDelta - extraFallbackDiscount)
    );
    const recordedNetPayments = summary.netPaymentsReceived;
    const amountPaid =
      triggerPayment !== undefined && triggerPayment > 0 && recordedNetPayments === 0
        ? round2(triggerPayment)
        : recordedNetPayments;

    // Exact ledger running balance (with optional unposted extension/overstay deltas & unposted discount)
    const signedBalance = Number(
      (
        summary.balanceDue +
        unpostedExtensionDelta +
        unpostedLiveOverstayDelta -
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

    return {
      originalAmount,
      discountAmount,
      rateAdjustments,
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
  const rawTotalBase = Math.max(
    toFiniteNumber(res?.totalAmount) ?? toFiniteNumber(input.fallbackOriginalAmount) ?? 0,
    snapshotStayTotal
  );
  const hasAnyTotalSource =
    toFiniteNumber(res?.totalAmount) !== undefined ||
    toFiniteNumber(input.fallbackOriginalAmount) !== undefined ||
    snapshotStayTotal > 0 ||
    (overrideStayTotal !== undefined && overrideStayTotal > 0);
  const rawTotal = hasAnyTotalSource
    ? overrideStayTotal !== undefined && overrideStayTotal > 0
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
    snapshotStayTotal <= (toFiniteNumber(res?.totalAmount) ?? 0) + 0.01 &&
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

  return {
    originalAmount,
    discountAmount,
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
    financialBreakdown.creditBalance && financialBreakdown.creditBalance > 0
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

  return {
    financialBreakdown,
    totalAmount,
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

