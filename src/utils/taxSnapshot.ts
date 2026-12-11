import type {
  Hotel,
  LedgerEntry,
  Reservation,
  ReservationTaxSnapshot,
  Tax,
  TaxSnapshotRule,
} from '../types.ts';

export type { ReservationTaxSnapshot, TaxSnapshotRule };

export interface EffectiveReservationTaxResolution {
  taxes: Tax[];
  source: 'snapshot' | 'tax_details' | 'ledger_inferred' | 'legacy_unknown';
  taxModeLabel: 'exclusive' | 'inclusive' | 'mixed' | 'none' | 'legacy - tax mode unknown';
  isLegacyUnknown: boolean;
  snapshot: ReservationTaxSnapshot;
}

export interface ComputedStayTaxDetail {
  id: string;
  name: string;
  percentage: number;
  amount: number;
  isInclusive: boolean;
  category: Tax['category'];
}

export interface ComputedStayTaxResult {
  baseAmount: number;
  taxTotal: number;
  exclusiveTaxTotal: number;
  inclusiveTaxTotal: number;
  totalAmount: number;
  taxDetails: ComputedStayTaxDetail[];
}

import { round2 } from '../modules/shared/folioSummary.ts';

function roundMoney2(n: number): number {
  return round2(n);
}

function normalizeCategory(cat: any): Tax['category'] {
  const c = String(cat || 'all').toLowerCase().trim();
  if (c === 'room' || c === 'rooms') return 'room';
  if (c === 'restaurant' || c === 'f & b' || c === 'f&b') return 'restaurant';
  if (c === 'service') return 'service';
  return 'all';
}

export function normalizeTaxRule(t: Partial<Tax>, index = 0): TaxSnapshotRule {
  return {
    id: String(t.id || `tax_${index}_${String(t.name || 'tax').toLowerCase().replace(/[^a-z0-9]+/g, '_')}`),
    name: String(t.name || 'Tax').trim(),
    percentage: Number(t.percentage) || 0,
    isInclusive: Boolean(t.isInclusive),
    category: normalizeCategory(t.category),
    ...(t.taxType ? { taxType: t.taxType } : {}),
    showOnReceipt: t.showOnReceipt !== false,
    showOnFolio: t.showOnFolio !== false,
    discountReducesTaxableBase: t.discountReducesTaxableBase !== false,
    status: String(t.status || 'active').toLowerCase().trim() === 'active' ? 'active' : 'inactive',
  };
}

/**
 * Captures the exact tax rules in force at reservation creation/check-in time.
 * Stores active non-empty rules (or empty array if hotel had 0% / no active taxes)
 * so later edits to hotel Tax Management never alter this stay.
 */
export function buildReservationTaxSnapshot(
  hotelTaxes?: Tax[] | null,
  capturedAt: string = new Date().toISOString()
): ReservationTaxSnapshot {
  const normalized = Array.isArray(hotelTaxes)
    ? hotelTaxes
        .filter((t) => String(t?.status || '').toLowerCase().trim() === 'active')
        .map((t, i) => normalizeTaxRule(t, i))
    : [];
  return {
    capturedAt,
    source: 'hotel_config',
    taxes: normalized,
  };
}

/**
 * Shared stay tax calculation used by Normal Booking, Quick Check-In, and Rate Updates.
 * Preserves exact existing formula:
 * - Inclusive: base - base / (1 + pct / 100)
 * - Exclusive: base * (pct / 100)
 */
export function calculateStayTaxesFromRules(
  baseAmount: number,
  taxes: Array<Partial<Tax>> = []
): ComputedStayTaxResult {
  const safeBase = Math.max(0, Number(baseAmount) || 0);
  const activeStayTaxes = (taxes || []).filter((t) => {
    const status = String(t?.status || '').toLowerCase().trim();
    const category = String(t?.category || '').toLowerCase().trim();
    return status === 'active' && category !== 'restaurant' && (Number(t?.percentage) || 0) > 0;
  });

  let taxTotal = 0;
  let exclusiveTaxTotal = 0;
  let inclusiveTaxTotal = 0;

  const taxDetails: ComputedStayTaxDetail[] = activeStayTaxes.map((tax, idx) => {
    const pct = Number(tax.percentage) || 0;
    const isInclusive = Boolean(tax.isInclusive);
    const rawAmt = isInclusive
      ? safeBase - safeBase / (1 + pct / 100)
      : safeBase * (pct / 100);
    const amount = roundMoney2(rawAmt);
    taxTotal += amount;
    if (isInclusive) {
      inclusiveTaxTotal += amount;
    } else {
      exclusiveTaxTotal += amount;
    }
    return {
      id: String(tax.id || `tax_${idx}`),
      name: String(tax.name || 'Tax'),
      percentage: pct,
      amount,
      isInclusive,
      category: normalizeCategory(tax.category),
    };
  });

  return {
    baseAmount: roundMoney2(safeBase),
    taxTotal: roundMoney2(taxTotal),
    exclusiveTaxTotal: roundMoney2(exclusiveTaxTotal),
    inclusiveTaxTotal: roundMoney2(inclusiveTaxTotal),
    totalAmount: roundMoney2(safeBase + exclusiveTaxTotal),
    taxDetails,
  };
}

function summarizeMode(taxes: Tax[]): 'exclusive' | 'inclusive' | 'mixed' | 'none' {
  const active = taxes.filter((t) => String(t.status || '').toLowerCase() === 'active' && (Number(t.percentage) || 0) > 0);
  if (active.length === 0) return 'none';
  const hasIncl = active.some((t) => Boolean(t.isInclusive));
  const hasExcl = active.some((t) => !t.isInclusive);
  if (hasIncl && hasExcl) return 'mixed';
  return hasIncl ? 'inclusive' : 'exclusive';
}

function toFullTax(rule: TaxSnapshotRule): Tax {
  return {
    id: rule.id,
    name: rule.name,
    percentage: rule.percentage,
    isInclusive: rule.isInclusive,
    category: rule.category,
    ...(rule.taxType ? { taxType: rule.taxType } : {}),
    showOnReceipt: rule.showOnReceipt !== false,
    showOnFolio: rule.showOnFolio !== false,
    discountReducesTaxableBase: rule.discountReducesTaxableBase !== false,
    status: rule.status,
  };
}

/**
 * Resolves the authoritative tax rules governing a reservation using go-forward priority:
 * 1. Stored `reservation.taxSnapshot` (authoritative immutable config at creation)
 * 2. Stored `reservation.taxDetails` (for legacy bookings that recorded tax rules before taxSnapshot existed)
 * 3. Posted reservation ledger tax debits/metadata when `taxDetails` is absent or conflicts with live hotel config
 * 4. Read-only fallback to hotel taxes marked `legacy - tax mode unknown` (preserving backward compatibility)
 */
export function resolveEffectiveReservationTaxes(
  res: Reservation | null | undefined,
  hotel: Hotel | null | undefined,
  ledgerEntries: LedgerEntry[] = []
): EffectiveReservationTaxResolution {
  const liveHotelTaxes = Array.isArray(hotel?.taxes) ? hotel!.taxes! : [];
  const resId = res?.id;
  const resLedger = resId
    ? (ledgerEntries || []).filter(
        (e) => e && e.reservationId === resId && !(e as any).voided && String((e as any).status || '').toLowerCase() !== 'voided'
      )
    : [];

  // Priority 1: Authoritative immutable snapshot saved on reservation
  if (res?.taxSnapshot && Array.isArray(res.taxSnapshot.taxes)) {
    const resolved = res.taxSnapshot.taxes.map(toFullTax);
    return {
      taxes: resolved,
      source: 'snapshot',
      taxModeLabel: summarizeMode(resolved),
      isLegacyUnknown: res.taxSnapshot.source === 'legacy_unknown',
      snapshot: res.taxSnapshot,
    };
  }

  // Priority 2: Legacy reservation `taxDetails` saved at creation time
  const legacyDetails = Array.isArray(res?.taxDetails) ? res!.taxDetails! : [];
  if (legacyDetails.length > 0) {
    const reconstructed: Tax[] = legacyDetails.map((td: any, idx) => {
      const tdName = String(td?.name || 'Tax').trim();
      const matchedLive = liveHotelTaxes.find(
        (ht) =>
          (td?.id && ht.id === td.id) ||
          String(ht.name || '').trim().toLowerCase() === tdName.toLowerCase()
      );
      const pct = Number(td?.percentage) || 0;
      const isIncl = Boolean(td?.isInclusive);
      return {
        id: String(td?.id || matchedLive?.id || `legacy_td_${idx}_${tdName.toLowerCase().replace(/[^a-z0-9]+/g, '_')}`),
        name: tdName || matchedLive?.name || 'VAT',
        percentage: pct,
        isInclusive: isIncl,
        category: normalizeCategory(td?.category || matchedLive?.category || 'all'),
        taxType: matchedLive?.taxType,
        showOnReceipt: matchedLive?.showOnReceipt !== false,
        showOnFolio: matchedLive?.showOnFolio !== false,
        discountReducesTaxableBase: matchedLive?.discountReducesTaxableBase !== false,
        status: pct > 0 ? 'active' : 'inactive',
      } as Tax;
    });

    // Also preserve any restaurant-specific live rules (e.g. restaurant VAT) that don't clash with room taxDetails
    for (const ht of liveHotelTaxes) {
      const cat = String(ht.category || '').toLowerCase().trim();
      if (cat !== 'restaurant') continue;
      const alreadyHas = reconstructed.some(
        (r) => r.id === ht.id || r.name.toLowerCase() === String(ht.name || '').toLowerCase()
      );
      if (!alreadyHas) {
        reconstructed.push({ ...ht });
      }
    }

    return {
      taxes: reconstructed,
      source: 'tax_details',
      taxModeLabel: summarizeMode(reconstructed),
      isLegacyUnknown: false,
      snapshot: {
        capturedAt: res?.createdAt || new Date().toISOString(),
        source: 'legacy_inferred',
        taxes: reconstructed.map((t, i) => normalizeTaxRule(t, i)),
      },
    };
  }

  // Priority 3: Infer from posted ledger tax debits when reservation has no snapshot & no taxDetails
  const taxDebits = resLedger.filter(
    (e) =>
      e.type === 'debit' &&
      String(e.category || '').toLowerCase().trim() === 'tax' &&
      (Number(e.amount) || 0) > 0 &&
      !String(e.description || '').toLowerCase().includes('inclusive')
  );
  const inclusiveRoomDebits = resLedger.filter(
    (e) =>
      e.type === 'debit' &&
      String(e.category || '').toLowerCase().trim() === 'room' &&
      String((e as any).tax_mode || '').toLowerCase() === 'inclusive'
  );

  if (taxDebits.length > 0 || inclusiveRoomDebits.length > 0) {
    const inferred: Tax[] = [];
    const seenNames = new Set<string>();

    // Infer exclusive tax rules from posted tax debits
    for (let i = 0; i < taxDebits.length; i++) {
      const e = taxDebits[i];
      const desc = String(e.description || '').toLowerCase();
      const matchedLive = liveHotelTaxes.find(
        (ht) => ht.name && desc.includes(String(ht.name).toLowerCase())
      );
      const pctMatch = desc.match(/(\d+(?:\.\d+)?)\s*%/);
      const inferredPct = matchedLive?.percentage || (pctMatch ? Number(pctMatch[1]) : 7.5);
      const inferredName = matchedLive?.name || (desc.includes('lct') ? 'LCT' : 'VAT');
      const key = `${inferredName.toLowerCase()}_excl`;
      if (seenNames.has(key)) continue;
      seenNames.add(key);

      inferred.push({
        id: matchedLive?.id || `legacy_ledger_excl_${i}`,
        name: inferredName,
        percentage: inferredPct,
        isInclusive: false,
        category: normalizeCategory(matchedLive?.category || 'all'),
        taxType: matchedLive?.taxType,
        showOnReceipt: matchedLive?.showOnReceipt !== false,
        showOnFolio: matchedLive?.showOnFolio !== false,
        discountReducesTaxableBase: matchedLive?.discountReducesTaxableBase !== false,
        status: 'active',
      } as Tax);
    }

    // Infer inclusive rules if room debits explicitly recorded tax_mode: 'inclusive'
    if (inclusiveRoomDebits.length > 0) {
      const sample = inclusiveRoomDebits[0] as any;
      const pct = Number(sample.tax_rate) || liveHotelTaxes.find((t) => t.isInclusive)?.percentage || 7.5;
      const liveIncl = liveHotelTaxes.find((t) => t.isInclusive);
      const key = `${(liveIncl?.name || 'VAT').toLowerCase()}_incl`;
      if (!seenNames.has(key)) {
        seenNames.add(key);
        inferred.push({
          id: liveIncl?.id || 'legacy_ledger_incl',
          name: liveIncl?.name || 'VAT',
          percentage: pct,
          isInclusive: true,
          category: normalizeCategory(liveIncl?.category || 'all'),
          taxType: liveIncl?.taxType,
          showOnReceipt: liveIncl?.showOnReceipt !== false,
          showOnFolio: liveIncl?.showOnFolio !== false,
          discountReducesTaxableBase: liveIncl?.discountReducesTaxableBase !== false,
          status: 'active',
        } as Tax);
      }
    }

    // Preserve any restaurant-specific live rules (e.g. F&B Service Charge / Restaurant VAT)
    // that don't clash with room ledger-inferred rules
    for (const ht of liveHotelTaxes) {
      const cat = String(ht.category || '').toLowerCase().trim();
      if (cat !== 'restaurant') continue;
      const alreadyHas = inferred.some(
        (r) => r.id === ht.id || r.name.toLowerCase() === String(ht.name || '').toLowerCase()
      );
      if (!alreadyHas) {
        inferred.push({ ...ht });
      }
    }

    return {
      taxes: inferred,
      source: 'ledger_inferred',
      taxModeLabel: summarizeMode(inferred),
      isLegacyUnknown: false,
      snapshot: {
        capturedAt: res?.createdAt || new Date().toISOString(),
        source: 'legacy_inferred',
        taxes: inferred.map((t, i) => normalizeTaxRule(t, i)),
      },
    };
  }

  // Priority 4: Legacy unknown fallback (uses hotel taxes in-memory without fabricating ledger mutations)
  return {
    taxes: liveHotelTaxes,
    source: 'legacy_unknown',
    taxModeLabel: res?.id ? 'legacy - tax mode unknown' : summarizeMode(liveHotelTaxes),
    isLegacyUnknown: Boolean(res?.id),
    snapshot: {
      capturedAt: res?.createdAt || new Date().toISOString(),
      source: 'legacy_unknown',
      taxes: liveHotelTaxes.map((t, i) => normalizeTaxRule(t, i)),
    },
  };
}

/**
 * Convenience helper returning a virtual Hotel object whose `taxes` array reflects the
 * reservation's effective (snapshotted / reconstructed) taxes rather than mutated live hotel taxes.
 */
export function withEffectiveReservationTaxes(
  hotel: Hotel | null | undefined,
  res: Reservation | null | undefined,
  ledgerEntries: LedgerEntry[] = []
): Hotel | null {
  if (!hotel) return hotel ?? null;
  if (!res) return hotel;
  const resolved = resolveEffectiveReservationTaxes(res, hotel, ledgerEntries);
  return {
    ...hotel,
    taxes: resolved.taxes,
  };
}
