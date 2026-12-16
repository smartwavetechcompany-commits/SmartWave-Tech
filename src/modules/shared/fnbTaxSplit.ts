import type { Hotel, LedgerEntry, Tax } from '../../types.ts';
import { isRateAdjustmentEntry } from './folioSummary.ts';

const getSafeStr = (val: any, fallback = ''): string => {
  if (typeof val === 'string') return val;
  if (val && typeof val === 'object') return String(val.name || val.text || val.description || fallback);
  return String(val || fallback);
};

const parseTsToMs = (ts: any): number => {
  if (!ts) return 0;
  if (ts instanceof Date) return Number.isNaN(ts.getTime()) ? 0 : ts.getTime();
  if (typeof ts.toDate === 'function') {
    try {
      const converted = ts.toDate();
      return converted instanceof Date && !Number.isNaN(converted.getTime()) ? converted.getTime() : 0;
    } catch {
      return 0;
    }
  }
  if (typeof ts === 'object' && typeof ts.seconds === 'number') {
    return ts.seconds * 1000;
  }
  if (typeof ts === 'number') {
    return Number.isFinite(ts) ? ts : 0;
  }
  if (typeof ts === 'string') {
    const trimmed = ts.trim();
    if (!trimmed) return 0;
    const ms = Date.parse(trimmed);
    return Number.isNaN(ms) ? 0 : ms;
  }
  return 0;
};

export const isFnbLedgerBucket = (entry: LedgerEntry): boolean => {
  const cat = getSafeStr(entry.category).toLowerCase().trim();
  return (
    cat === 'f & b' ||
    cat === 'f&b' ||
    cat === 'restaurant' ||
    cat === 'food' ||
    cat === 'drink' ||
    cat === 'bar' ||
    cat === 'beverage'
  );
};

export interface FnbDebitTaxSplitResult {
  grossAmount: number;
  preTaxAmount: number;
  embeddedExclusiveTax: number;
  carriesOwnExclusiveTax: boolean;
  embeddedTaxByRuleKey: Record<string, number>;
  unattributedEmbeddedTax: number;
}

export const getTaxRuleMatchKey = (t: Pick<Tax, 'id' | 'name'>): string =>
  t.id ? `id:${String(t.id)}` : `name:${getSafeStr(t.name).toLowerCase().trim()}`;

export const isFnbApplicableTaxRule = (t: Tax): boolean => {
  const cat = getSafeStr(t.category).toLowerCase().trim();
  return (
    cat === '' ||
    cat === 'all' ||
    cat === 'restaurant' ||
    cat === 'f & b' ||
    cat === 'f&b' ||
    cat === 'food'
  );
};

/**
 * Pure read-only resolver determining whether a posted F&B debit entry already carries its own
 * embedded POS exclusive tax (explicit via taxBreakdown/taxAmount/preTaxAmount or unsplit from POS
 * e.g. "Add More Items") vs requiring folio-level tax calculation.
 * Zero client-only imports so it runs identically in Node 22 ESM and Vite bundles.
 */
export function resolveFnbDebitTaxSplit(
  entry: LedgerEntry,
  hotel: Hotel | null | undefined,
  reconciledEntries?: LedgerEntry[],
  options?: { allowLiveTaxModeSync?: boolean }
): FnbDebitTaxSplitResult {
  const grossAmount = Number(entry?.amount) || 0;
  const zeroResult: FnbDebitTaxSplitResult = {
    grossAmount,
    preTaxAmount: grossAmount,
    embeddedExclusiveTax: 0,
    carriesOwnExclusiveTax: false,
    embeddedTaxByRuleKey: {},
    unattributedEmbeddedTax: 0,
  };

  if (!entry || entry.type !== 'debit' || isRateAdjustmentEntry(entry) || !isFnbLedgerBucket(entry)) {
    return zeroResult;
  }
  if (grossAmount <= 0.005) {
    return zeroResult;
  }

  const allowLiveTaxModeSync = options?.allowLiveTaxModeSync ?? true;
  const allTaxes = hotel?.taxes || [];

  // Check 1: If a separate category:'tax' ledger debit was posted alongside this F&B charge,
  // `entry.amount` is already the pre-tax base and ledger tax entries handle its tax.
  const eDesc = getSafeStr(entry.description).toLowerCase().trim();
  const eTime = entry.timestamp ? parseTsToMs(entry.timestamp) : NaN;
  if (reconciledEntries && reconciledEntries.length > 0 && eDesc) {
    const hasSeparateLedgerTax = reconciledEntries.some((t) => {
      if (t.type !== 'debit' || getSafeStr(t.category).toLowerCase() !== 'tax') return false;
      const tDesc = getSafeStr(t.description).toLowerCase();
      const forIdx = tDesc.lastIndexOf(' for ');
      if (forIdx === -1) return false;
      const parentDesc = tDesc.slice(forIdx + 5).trim();
      if (!parentDesc) return false;
      const exactMatch = parentDesc === eDesc;
      const fuzzyMatch = parentDesc.includes(eDesc) || eDesc.includes(parentDesc);
      if (!exactMatch && !fuzzyMatch) return false;

      if (entry.timestamp && t.timestamp) {
        if (entry.timestamp === t.timestamp) return true;
        const tTime = parseTsToMs(t.timestamp);
        if (!Number.isNaN(eTime) && !Number.isNaN(tTime)) {
          return Math.abs(eTime - tTime) < 5000;
        }
      }
      return exactMatch;
    });
    if (hasSeparateLedgerTax) {
      return zeroResult;
    }
  }

  const activeFnbExclusiveTaxes = allTaxes.filter(
    (t) =>
      getSafeStr(t.status).toLowerCase().trim() === 'active' &&
      (Number(t.percentage) || 0) > 0 &&
      !t.isInclusive &&
      isFnbApplicableTaxRule(t)
  );

  const allocateAcrossActiveFnbTaxes = (
    totalTaxToAllocate: number
  ): { byKey: Record<string, number>; unattributed: number } => {
    const byKey: Record<string, number> = {};
    if (totalTaxToAllocate <= 0.005) return { byKey, unattributed: 0 };
    if (activeFnbExclusiveTaxes.length === 0) {
      return { byKey, unattributed: Number(totalTaxToAllocate.toFixed(2)) };
    }
    const pctSum = activeFnbExclusiveTaxes.reduce((s, t) => s + (Number(t.percentage) || 0), 0);
    if (pctSum <= 0) {
      return { byKey, unattributed: Number(totalTaxToAllocate.toFixed(2)) };
    }
    let remaining = Number(totalTaxToAllocate.toFixed(2));
    activeFnbExclusiveTaxes.forEach((t, idx) => {
      const key = getTaxRuleMatchKey(t);
      const share =
        idx === activeFnbExclusiveTaxes.length - 1
          ? Number(remaining.toFixed(2))
          : Number(((totalTaxToAllocate * (Number(t.percentage) || 0)) / pctSum).toFixed(2));
      remaining = Number((remaining - share).toFixed(2));
      byKey[key] = Number(((byKey[key] || 0) + share).toFixed(2));
    });
    return { byKey, unattributed: 0 };
  };

  const entryTaxBreakdown = Array.isArray((entry as any).taxBreakdown)
    ? ((entry as any).taxBreakdown as Array<Record<string, any>>)
    : [];
  const totalOrderAmt = Number((entry as any).totalOrderAmount) || 0;
  const orderScale =
    totalOrderAmt > 0.01 && Math.abs(grossAmount - totalOrderAmt) > 0.05
      ? grossAmount / totalOrderAmt
      : 1;

  // Check 2A: Explicit taxBreakdown metadata (primary POS path from FandB.tsx)
  if (entryTaxBreakdown.length > 0) {
    const embeddedTaxByRuleKey: Record<string, number> = {};
    let unattributedEmbeddedTax = 0;
    let totalExcl = 0;

    for (const tb of entryTaxBreakdown) {
      if (tb?.isInclusive) continue;
      const rawAmt = Number(tb?.amount) || 0;
      if (rawAmt <= 0.005) continue;
      const scaledAmt = Number((rawAmt * orderScale).toFixed(2));
      const tbName = getSafeStr(tb?.name).toLowerCase().trim();
      const matchedRule = allTaxes.find(
        (t) =>
          (tb?.id && t.id && String(t.id) === String(tb.id)) ||
          (tbName && getSafeStr(t.name).toLowerCase().trim() === tbName)
      );

      if (matchedRule && allowLiveTaxModeSync && matchedRule.isInclusive) {
        continue;
      }

      if (
        matchedRule &&
        getSafeStr(matchedRule.status).toLowerCase().trim() === 'active' &&
        !matchedRule.isInclusive &&
        (Number(matchedRule.percentage) || 0) > 0
      ) {
        const key = getTaxRuleMatchKey(matchedRule);
        embeddedTaxByRuleKey[key] = Number(((embeddedTaxByRuleKey[key] || 0) + scaledAmt).toFixed(2));
        totalExcl += scaledAmt;
      } else {
        unattributedEmbeddedTax = Number((unattributedEmbeddedTax + scaledAmt).toFixed(2));
        totalExcl += scaledAmt;
      }
    }

    totalExcl = Math.min(grossAmount, Number(totalExcl.toFixed(2)));
    if (totalExcl > 0.005) {
      return {
        grossAmount,
        preTaxAmount: Math.max(0, Number((grossAmount - totalExcl).toFixed(2))),
        embeddedExclusiveTax: totalExcl,
        carriesOwnExclusiveTax: true,
        embeddedTaxByRuleKey,
        unattributedEmbeddedTax,
      };
    }
    return zeroResult;
  }

  // Check 2B: Explicit taxAmount metadata
  const explicitTaxAmt = Number((entry as any).taxAmount);
  if (Number.isFinite(explicitTaxAmt) && explicitTaxAmt > 0.005) {
    const scaledTax = Math.min(grossAmount, Number((explicitTaxAmt * orderScale).toFixed(2)));
    if (!allowLiveTaxModeSync || activeFnbExclusiveTaxes.length > 0) {
      const { byKey, unattributed } = allocateAcrossActiveFnbTaxes(scaledTax);
      return {
        grossAmount,
        preTaxAmount: Math.max(0, Number((grossAmount - scaledTax).toFixed(2))),
        embeddedExclusiveTax: scaledTax,
        carriesOwnExclusiveTax: true,
        embeddedTaxByRuleKey: byKey,
        unattributedEmbeddedTax: unattributed,
      };
    }
  }

  // Check 2C: Explicit preTaxAmount metadata (e.g. Charge-to-Room in FandB.tsx)
  const explicitPreTax = Number((entry as any).preTaxAmount);
  if (Number.isFinite(explicitPreTax) && explicitPreTax > 0.005) {
    const refTotal = totalOrderAmt > 0.01 ? totalOrderAmt : grossAmount;
    if (refTotal > explicitPreTax + 0.01) {
      const preTax = Math.min(
        grossAmount,
        Number((explicitPreTax * (grossAmount / refTotal)).toFixed(2))
      );
      const excl = Number((grossAmount - preTax).toFixed(2));
      if (excl > 0.005 && (!allowLiveTaxModeSync || activeFnbExclusiveTaxes.length > 0)) {
        const { byKey, unattributed } = allocateAcrossActiveFnbTaxes(excl);
        return {
          grossAmount,
          preTaxAmount: preTax,
          embeddedExclusiveTax: excl,
          carriesOwnExclusiveTax: true,
          embeddedTaxByRuleKey: byKey,
          unattributedEmbeddedTax: unattributed,
        };
      }
    }
    return zeroResult;
  }

  // Check 3: Unsplit POS F&B entry (e.g. "Add More Items" in FandB.tsx or POS Bill without metadata)
  const refLower = getSafeStr((entry as any).referenceId).toLowerCase();
  const isPosFnbEntry = Boolean(
    (entry as any).skipAutomaticTax === true ||
      (entry as any).billNumber ||
      (entry as any).outletName ||
      getSafeStr((entry as any).settlementSource).toLowerCase() === 'f&b outlet' ||
      (entry as any).totalOrderAmount !== undefined ||
      eDesc.includes('f & b order additional items') ||
      eDesc.includes('f&b order additional items') ||
      eDesc.includes('f&b charge') ||
      eDesc.includes('f & b charge') ||
      eDesc.includes('(bill #') ||
      refLower.includes('_add_')
  );

  if (isPosFnbEntry && activeFnbExclusiveTaxes.length > 0) {
    const pctSum = activeFnbExclusiveTaxes.reduce((s, t) => s + (Number(t.percentage) || 0), 0);
    if (pctSum > 0) {
      const preTax = Number((grossAmount / (1 + pctSum / 100)).toFixed(2));
      const excl = Math.max(0, Number((grossAmount - preTax).toFixed(2)));
      if (excl > 0.005) {
        const { byKey } = allocateAcrossActiveFnbTaxes(excl);
        return {
          grossAmount,
          preTaxAmount: preTax,
          embeddedExclusiveTax: excl,
          carriesOwnExclusiveTax: true,
          embeddedTaxByRuleKey: byKey,
          unattributedEmbeddedTax: 0,
        };
      }
    }
  }

  return zeroResult;
}
