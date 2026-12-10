/**
 * Dry-run by default audit & reversible repair-plan generator for legacy reservation tax snapshots.
 *
 * SAFETY:
 * - Dry-run by default. Never modifies, deletes, re-posts, or migrates Firestore records unless
 *   explicitly invoked with `--apply` (after written approval) or `--rollback <backup-file>`.
 * - Never touches ledger entries, payments, totals, or hotel Tax Management settings.
 * - Reservations with `source === "legacy_unknown"` are reported read-only and NEVER auto-guessed.
 *
 * Usage:
 *   npx tsx src/scripts/repairLegacyTaxSnapshots.ts [--hotel <hotelId>] [--input <export.json>] [--out <report.json>]
 *   npx tsx src/scripts/repairLegacyTaxSnapshots.ts --apply --hotel <hotelId> --id-token <token>
 *   npx tsx src/scripts/repairLegacyTaxSnapshots.ts --rollback <backup.json> --id-token <token>
 */
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  resolveEffectiveReservationTaxes,
  type ReservationTaxSnapshot,
} from '../utils/taxSnapshot.ts';
import {
  decodeFirestoreDocument,
  encodeFirestoreValue,
  getFirebaseAppletConfig,
} from '../modules/emailCustomization/server/firestoreRest.ts';
import type { Hotel, LedgerEntry, Reservation } from '../types.ts';

export type LegacyAuditClassification =
  | 'already_snapshotted'
  | 'backfill_from_tax_details'
  | 'backfill_from_ledger'
  | 'legacy_unknown_manual_review';

export interface LegacyTaxReservationFinding {
  hotelId: string;
  hotelName: string;
  reservationId: string;
  guestName: string;
  roomNumber: string;
  status: string;
  checkIn: string;
  checkOut: string;
  createdAt?: string;
  classification: LegacyAuditClassification;
  taxModeLabel: string;
  conflictingWithLiveTaxes: boolean;
  conflictReasons: string[];
  proposedTaxSnapshot: ReservationTaxSnapshot | null;
}

export interface LegacyTaxActivityFinding {
  hotelId: string;
  hotelName: string;
  action: string;
  timestamp?: string;
  staffName?: string;
  details?: string;
}

export interface LegacyTaxAuditReport {
  generatedAt: string;
  mode: 'dry_run' | 'apply' | 'rollback';
  summary: {
    hotelsScanned: number;
    reservationsScanned: number;
    alreadySnapshotted: number;
    eligibleBackfillFromTaxDetails: number;
    eligibleBackfillFromLedger: number;
    legacyUnknownManualReview: number;
    conflictingWithLiveTaxes: number;
    taxSettingActivityLogsFound: number;
  };
  taxActivityLogs: LegacyTaxActivityFinding[];
  findings: LegacyTaxReservationFinding[];
  proposedPatches: Array<{
    hotelId: string;
    reservationId: string;
    source: ReservationTaxSnapshot['source'];
    taxSnapshot: ReservationTaxSnapshot;
  }>;
}

function summarizeTaxList(taxes: Array<Record<string, any>>): string {
  const active = (taxes || []).filter(
    (t) => String(t?.status || 'active').toLowerCase().trim() === 'active' && (Number(t?.percentage) || 0) > 0
  );
  if (active.length === 0) return 'none (0%)';
  return active
    .map((t) => `${String(t.name || 'Tax')} ${Number(t.percentage) || 0}% [${t.isInclusive ? 'INCL' : 'EXCL'}]`)
    .sort()
    .join(', ');
}

function detectLiveTaxConflicts(
  effectiveTaxes: Array<Record<string, any>>,
  liveHotelTaxes: Array<Record<string, any>>
): string[] {
  const reasons: string[] = [];
  const activeEffective = (effectiveTaxes || []).filter(
    (t) => String(t?.status || 'active').toLowerCase().trim() === 'active' && (Number(t?.percentage) || 0) > 0
  );
  const activeLive = (liveHotelTaxes || []).filter(
    (t) => String(t?.status || 'active').toLowerCase().trim() === 'active' && (Number(t?.percentage) || 0) > 0
  );

  for (const eff of activeEffective) {
    const effName = String(eff.name || '').toLowerCase().trim();
    const matchedLive = activeLive.find(
      (lt) =>
        (eff.id && lt.id && String(eff.id) === String(lt.id)) ||
        (effName && String(lt.name || '').toLowerCase().trim() === effName)
    );
    if (!matchedLive) {
      reasons.push(
        `Rule "${eff.name} (${eff.percentage}% ${eff.isInclusive ? 'INCL' : 'EXCL'})" is missing or inactive in live hotel taxes`
      );
      continue;
    }
    if (Boolean(eff.isInclusive) !== Boolean(matchedLive.isInclusive)) {
      reasons.push(
        `Rule "${eff.name}" flipped mode: reservation=${eff.isInclusive ? 'INCL' : 'EXCL'} vs live=${matchedLive.isInclusive ? 'INCL' : 'EXCL'}`
      );
    }
    if (Math.abs((Number(eff.percentage) || 0) - (Number(matchedLive.percentage) || 0)) > 0.001) {
      reasons.push(
        `Rule "${eff.name}" changed rate: reservation=${eff.percentage}% vs live=${matchedLive.percentage}%`
      );
    }
  }

  for (const lt of activeLive) {
    const ltName = String(lt.name || '').toLowerCase().trim();
    const hasEff = activeEffective.some(
      (eff) =>
        (eff.id && lt.id && String(eff.id) === String(lt.id)) ||
        (ltName && String(eff.name || '').toLowerCase().trim() === ltName)
    );
    if (!hasEff && activeEffective.length > 0) {
      reasons.push(`Live tax "${lt.name} (${lt.percentage}%)" was added/activated after booking`);
    }
  }

  if (activeEffective.length === 0 && activeLive.length > 0) {
    reasons.push(`Booking had no active taxes (${summarizeTaxList(activeLive)} now active live)`);
  }

  return reasons;
}

export function analyzeLegacyTaxSnapshots(params: {
  hotels: Hotel[];
  reservations: Reservation[];
  ledgerEntries: LedgerEntry[];
  activityLogs?: Array<Record<string, any>>;
  hotelIdFilter?: string;
}): LegacyTaxAuditReport {
  const filterId = params.hotelIdFilter?.trim();
  const hotelsById = new Map<string, Hotel>();
  for (const h of params.hotels || []) {
    if (!h?.id) continue;
    if (filterId && h.id !== filterId) continue;
    hotelsById.set(h.id, h);
  }

  const ledgerByRes = new Map<string, LedgerEntry[]>();
  for (const entry of params.ledgerEntries || []) {
    if (!entry || !entry.reservationId) continue;
    if (filterId && entry.hotelId && entry.hotelId !== filterId) continue;
    const list = ledgerByRes.get(entry.reservationId) || [];
    list.push(entry);
    ledgerByRes.set(entry.reservationId, list);
  }

  const findings: LegacyTaxReservationFinding[] = [];
  const proposedPatches: LegacyTaxAuditReport['proposedPatches'] = [];
  let alreadySnapshotted = 0;
  let eligibleBackfillFromTaxDetails = 0;
  let eligibleBackfillFromLedger = 0;
  let legacyUnknownManualReview = 0;
  let conflictingWithLiveTaxes = 0;

  for (const res of params.reservations || []) {
    if (!res?.id) continue;
    if (filterId && res.hotelId !== filterId) continue;
    const hotel = hotelsById.get(res.hotelId) || ({ id: res.hotelId, name: res.hotelId, taxes: [] } as unknown as Hotel);
    const resLedger = ledgerByRes.get(res.id) || [];
    const resolution = resolveEffectiveReservationTaxes(res, hotel, resLedger);
    const liveTaxes = Array.isArray(hotel.taxes) ? hotel.taxes : [];

    let classification: LegacyAuditClassification;
    let proposedTaxSnapshot: ReservationTaxSnapshot | null = null;

    if (res.taxSnapshot && Array.isArray(res.taxSnapshot.taxes)) {
      classification = 'already_snapshotted';
      alreadySnapshotted++;
    } else if (resolution.source === 'tax_details') {
      classification = 'backfill_from_tax_details';
      eligibleBackfillFromTaxDetails++;
      proposedTaxSnapshot = resolution.snapshot;
    } else if (resolution.source === 'ledger_inferred') {
      classification = 'backfill_from_ledger';
      eligibleBackfillFromLedger++;
      proposedTaxSnapshot = resolution.snapshot;
    } else {
      classification = 'legacy_unknown_manual_review';
      legacyUnknownManualReview++;
    }

    const conflictReasons =
      classification === 'legacy_unknown_manual_review'
        ? []
        : detectLiveTaxConflicts(resolution.taxes as any[], liveTaxes as any[]);
    const hasConflict = conflictReasons.length > 0;
    if (hasConflict) conflictingWithLiveTaxes++;

    findings.push({
      hotelId: hotel.id || res.hotelId || 'unknown',
      hotelName: hotel.name || res.hotelId || 'Unknown Hotel',
      reservationId: res.id,
      guestName: String((res as any).guestName || res.guestId || 'Guest'),
      roomNumber: String(res.roomNumber || 'N/A'),
      status: String(res.status || 'unknown'),
      checkIn: String(res.checkIn || ''),
      checkOut: String(res.checkOut || ''),
      createdAt: res.createdAt,
      classification,
      taxModeLabel: resolution.taxModeLabel,
      conflictingWithLiveTaxes: hasConflict,
      conflictReasons,
      proposedTaxSnapshot,
    });

    if (proposedTaxSnapshot) {
      proposedPatches.push({
        hotelId: hotel.id || res.hotelId || 'unknown',
        reservationId: res.id,
        source: proposedTaxSnapshot.source,
        taxSnapshot: proposedTaxSnapshot,
      });
    }
  }

  const taxActivityLogs: LegacyTaxActivityFinding[] = [];
  const allLogs: Array<Record<string, any>> = [...(params.activityLogs || [])];
  for (const hotel of hotelsById.values()) {
    if (Array.isArray((hotel as any).activityLogs)) {
      for (const log of (hotel as any).activityLogs) {
        if (log && typeof log === 'object') {
          allLogs.push({ hotelId: hotel.id, ...log });
        }
      }
    }
  }
  for (const log of allLogs) {
    const act = String(log.action || '').toUpperCase();
    if (act !== 'RECALCULATE_RESERVATION_TAXES' && act !== 'UPDATE_TAX_SETTINGS') continue;
    const hId = String(log.hotelId || '');
    if (filterId && hId !== filterId) continue;
    const hotel = hotelsById.get(hId);
    taxActivityLogs.push({
      hotelId: hId || 'unknown',
      hotelName: hotel?.name || hId || 'Unknown Hotel',
      action: act,
      timestamp: typeof log.timestamp === 'string' ? log.timestamp : undefined,
      staffName: typeof log.staffName === 'string' ? log.staffName : undefined,
      details: typeof log.details === 'string' ? log.details : undefined,
    });
  }

  return {
    generatedAt: new Date().toISOString(),
    mode: 'dry_run',
    summary: {
      hotelsScanned: hotelsById.size,
      reservationsScanned: findings.length,
      alreadySnapshotted,
      eligibleBackfillFromTaxDetails,
      eligibleBackfillFromLedger,
      legacyUnknownManualReview,
      conflictingWithLiveTaxes,
      taxSettingActivityLogsFound: taxActivityLogs.length,
    },
    taxActivityLogs,
    findings,
    proposedPatches,
  };
}

function getArgValue(argv: string[], flag: string): string | undefined {
  const idx = argv.indexOf(flag);
  if (idx !== -1 && idx + 1 < argv.length) {
    return argv[idx + 1];
  }
  return undefined;
}

function getFirestoreBaseUrl(): string {
  const cfg = getFirebaseAppletConfig();
  if (!cfg.projectId) {
    throw new Error('Missing projectId in firebase-applet-config.json.');
  }
  const dbId =
    typeof cfg.firestoreDatabaseId === 'string' && cfg.firestoreDatabaseId.trim()
      ? cfg.firestoreDatabaseId.trim()
      : '(default)';
  return `https://firestore.googleapis.com/v1/projects/${cfg.projectId}/databases/${encodeURIComponent(dbId)}/documents`;
}

async function fetchCollectionPaged(
  collectionName: string,
  bearerToken?: string
): Promise<Array<Record<string, any>>> {
  const baseUrl = getFirestoreBaseUrl();
  const docs: Array<Record<string, any>> = [];
  let pageToken = '';
  do {
    const qs = new URLSearchParams({ pageSize: '300' });
    if (pageToken) qs.set('pageToken', pageToken);
    const headers: Record<string, string> = {};
    if (bearerToken) headers.Authorization = `Bearer ${bearerToken}`;
    const resp = await fetch(`${baseUrl}/${collectionName}?${qs.toString()}`, { headers });
    if (!resp.ok) {
      const text = await resp.text().catch(() => '');
      throw new Error(`Firestore list ${collectionName} failed (${resp.status}): ${text.slice(0, 180)}`);
    }
    const json = await resp.json();
    for (const rawDoc of json.documents || []) {
      docs.push(decodeFirestoreDocument(rawDoc));
    }
    pageToken = typeof json.nextPageToken === 'string' ? json.nextPageToken : '';
  } while (pageToken);
  return docs;
}

async function patchReservationTaxSnapshot(
  reservationId: string,
  taxSnapshot: ReservationTaxSnapshot | null,
  bearerToken?: string
): Promise<void> {
  const baseUrl = getFirestoreBaseUrl();
  const headers: Record<string, string> = { 'Content-Type': 'application/json' };
  if (bearerToken) headers.Authorization = `Bearer ${bearerToken}`;
  const url = `${baseUrl}/reservations/${encodeURIComponent(reservationId)}?updateMask.fieldPaths=taxSnapshot`;
  const resp = await fetch(url, {
    method: 'PATCH',
    headers,
    body: JSON.stringify({
      fields: {
        taxSnapshot: encodeFirestoreValue(taxSnapshot),
      },
    }),
  });
  if (!resp.ok) {
    const text = await resp.text().catch(() => '');
    throw new Error(`PATCH reservations/${reservationId} failed (${resp.status}): ${text.slice(0, 180)}`);
  }
}

async function runCli(): Promise<void> {
  const argv = process.argv.slice(2);
  const applyMode = argv.includes('--apply');
  const rollbackPath = getArgValue(argv, '--rollback');
  const inputPath = getArgValue(argv, '--input');
  const outPath = getArgValue(argv, '--out');
  const hotelFilter = getArgValue(argv, '--hotel');
  const bearerToken = getArgValue(argv, '--id-token') || process.env.FIREBASE_ID_TOKEN;

  if (rollbackPath) {
    const backupRaw = JSON.parse(fs.readFileSync(path.resolve(rollbackPath), 'utf8'));
    const entries = Array.isArray(backupRaw?.entries) ? backupRaw.entries : [];
    console.log(`[ROLLBACK] Restoring ${entries.length} reservation taxSnapshot fields from ${rollbackPath}...`);
    for (const item of entries) {
      await patchReservationTaxSnapshot(item.reservationId, item.previousTaxSnapshot ?? null, bearerToken);
    }
    console.log(`[ROLLBACK] Completed for ${entries.length} reservations.`);
    return;
  }

  let hotels: Hotel[] = [];
  let reservations: Reservation[] = [];
  let ledgerEntries: LedgerEntry[] = [];
  let activityLogs: Array<Record<string, any>> = [];

  if (inputPath) {
    const raw = JSON.parse(fs.readFileSync(path.resolve(inputPath), 'utf8'));
    hotels = Array.isArray(raw.hotels) ? raw.hotels : [];
    reservations = Array.isArray(raw.reservations) ? raw.reservations : [];
    ledgerEntries = Array.isArray(raw.ledgerEntries) ? raw.ledgerEntries : [];
    activityLogs = Array.isArray(raw.activityLogs) ? raw.activityLogs : [];
  } else {
    hotels = (await fetchCollectionPaged('hotels', bearerToken)) as Hotel[];
    reservations = (await fetchCollectionPaged('reservations', bearerToken)) as Reservation[];
    ledgerEntries = (await fetchCollectionPaged('ledgerEntries', bearerToken)) as LedgerEntry[];
    try {
      activityLogs = await fetchCollectionPaged('activityLogs', bearerToken);
    } catch {
      activityLogs = [];
    }
  }

  const report = analyzeLegacyTaxSnapshots({
    hotels,
    reservations,
    ledgerEntries,
    activityLogs,
    hotelIdFilter: hotelFilter,
  });
  report.mode = applyMode ? 'apply' : 'dry_run';

  console.log('=== Legacy Reservation Tax Snapshot Audit ===');
  console.log(`Mode: ${report.mode.toUpperCase()} (read-only unless --apply passed)`);
  console.log(JSON.stringify(report.summary, null, 2));

  const conflicts = report.findings.filter((f) => f.conflictingWithLiveTaxes);
  if (conflicts.length > 0) {
    console.log(`\nReservations with tax rules differing from current live hotel config (${conflicts.length}):`);
    for (const c of conflicts.slice(0, 50)) {
      console.log(
        ` - [${c.hotelId}] ${c.reservationId} (${c.guestName}, Rm ${c.roomNumber}, ${c.status}): ${c.classification} | ${c.conflictReasons.join('; ')}`
      );
    }
  }

  const unknowns = report.findings.filter((f) => f.classification === 'legacy_unknown_manual_review');
  if (unknowns.length > 0) {
    console.log(`\nLegacy-unknown reservations requiring manual review (${unknowns.length}):`);
    for (const u of unknowns.slice(0, 50)) {
      console.log(` - [${u.hotelId}] ${u.reservationId} (${u.guestName}, Rm ${u.roomNumber}, ${u.status})`);
    }
  }

  if (outPath) {
    fs.writeFileSync(path.resolve(outPath), JSON.stringify(report, null, 2));
    console.log(`\nAudit report written to ${outPath}`);
  }

  if (applyMode) {
    if (report.proposedPatches.length === 0) {
      console.log('\n[--apply] No reservations require taxSnapshot backfill.');
      return;
    }
    const backupFile = path.resolve(
      process.cwd(),
      `legacy-tax-snapshot-backup-${Date.now()}.json`
    );
    const backupPayload = {
      createdAt: new Date().toISOString(),
      entries: report.proposedPatches.map((p) => ({
        reservationId: p.reservationId,
        hotelId: p.hotelId,
        previousTaxSnapshot: null,
        appliedTaxSnapshot: p.taxSnapshot,
      })),
    };
    fs.writeFileSync(backupFile, JSON.stringify(backupPayload, null, 2));
    console.log(`\n[--apply] Reversible backup saved to ${backupFile}`);

    for (const patch of report.proposedPatches) {
      await patchReservationTaxSnapshot(patch.reservationId, patch.taxSnapshot, bearerToken);
    }
    console.log(`[--apply] Backfilled taxSnapshot on ${report.proposedPatches.length} reservations.`);
  } else {
    console.log('\nDry-run complete. Re-run with --apply only after reviewing this report.');
  }
}

const isDirectExecution =
  typeof process !== 'undefined' &&
  Array.isArray(process.argv) &&
  process.argv[1] &&
  import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;

if (isDirectExecution) {
  runCli().catch((err) => {
    console.error('[repairLegacyTaxSnapshots] Error:', err?.message || err);
    process.exit(1);
  });
}
