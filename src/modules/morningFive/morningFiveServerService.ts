/**
 * Authoritative Server-Side Service for "The Morning Five" KPI Analytics (K1–K6).
 *
 * Enforces:
 * - Strictly READ-ONLY against PMS transactional collections (`reservations`, `ledger`, `rooms`, `room_blockings`, `room_types`)
 * - Immutable closed-day snapshot caching under `hotels/{hotelId}/kpiSnapshots/{businessDate}`
 * - Server-side financial redaction (`redactSnapshotFinancials`) when caller lacks `view_financial_kpis`
 * - Official API-only review connectors:
 *   - Google Places API (New) uses per-hotel AES-256-GCM encrypted API keys stored under
 *     `hotels/{hotelId}/reviewIntegrationSecrets/google` (zero global GOOGLE_PLACES_API_KEY fallback,
 *     zero plaintext key exposure to browser/client Firestore listeners)
 *   - TripAdvisor Content API v1 (optional server env secret)
 *   - Zero scraping, zero guest PII; stores aggregate rating & userRatingCount only
 * - USALI operating expense CRUD & CSV import (`hotels/{hotelId}/expenseEntries`)
 * - Competitor set benchmark management (`hotels/{hotelId}/competitorBenchmarks`)
 * - Gated executive Morning Five email digest (`MORNING_FIVE_EMAIL_ENABLED` defaults to false; zero guest PII)
 */

import crypto from 'crypto';
import type {
  CompetitorBenchmark,
  Hotel,
  LedgerEntry,
  MorningFiveExpenseEntry,
  OooHistoryEntry,
  Reservation,
  ReviewIntegrationConfig,
  ReviewPlatformId,
  ReviewPlatformMetric,
  Room,
  RoomBlocking,
  RoomType,
  UsaliExpenseGroup,
} from '../../types.ts';
import {
  decodeFirestoreDocument,
  fsDeleteDoc,
  fsReadDoc,
  fsSetDoc,
  getFirebaseAppletConfig,
} from '../emailCustomization/server/firestoreRest.ts';
import { sendEmail } from '../../services/emailService.ts';
import { escapeHtml, isSafeIdentifier, isValidEmailAddress } from '../../utils/serverSecurity.ts';
import {
  computeMorningFiveSnapshot,
  normalizeDateStr,
  resolveCurrentBusinessDate,
  resolveMorningFiveDateWindow,
  roundHalfUp,
  shiftDateStr,
} from './morningFiveEngine.ts';
import type {
  MorningFiveEmailDigestConfig,
  MorningFivePeriodPreset,
  MorningFiveSnapshot,
} from './morningFiveTypes.ts';
import {
  decryptTenantApiKey,
  encryptTenantApiKey,
  validateApiKeyInput,
} from './reviewCredentialsCrypto.ts';

const REVIEW_PLATFORM_LABELS: Record<ReviewPlatformId, string> = {
  google: 'Google',
  booking_com: 'Booking.com',
  expedia: 'Expedia',
  tripadvisor: 'TripAdvisor',
};

export interface ReviewIntegrationOpsStorage {
  readDoc: (docPath: string, bearerToken?: string) => Promise<(Record<string, any> & { id: string }) | null>;
  writeDoc: (docPath: string, data: Record<string, any>, bearerToken?: string) => Promise<{ ok: boolean; error?: string }>;
  deleteDocPath: (docPath: string, bearerToken?: string) => Promise<{ ok: boolean; error?: string }>;
  fetchFn?: typeof fetch;
}

export function sanitizeReviewIntegrationConfig(
  raw: Record<string, any> | null | undefined
): ReviewIntegrationConfig | null {
  if (!raw || typeof raw !== 'object') return null;
  const platform = String(raw.platform || raw.id || '').trim() as ReviewPlatformId;
  if (!REVIEW_PLATFORM_LABELS[platform]) return null;
  const hasApiKey = Boolean(raw.hasApiKey && raw.maskedApiKey);
  return {
    id: String(raw.id || platform),
    hotelId: String(raw.hotelId || ''),
    platform,
    platformLabel: String(raw.platformLabel || REVIEW_PLATFORM_LABELS[platform]),
    enabled: Boolean(raw.enabled),
    externalPropertyId:
      typeof raw.externalPropertyId === 'string' && raw.externalPropertyId.trim()
        ? raw.externalPropertyId.trim()
        : typeof raw.placeOrPropertyId === 'string' && raw.placeOrPropertyId.trim()
          ? raw.placeOrPropertyId.trim()
          : undefined,
    hasApiKey,
    maskedApiKey:
      hasApiKey && typeof raw.maskedApiKey === 'string' && raw.maskedApiKey.trim()
        ? raw.maskedApiKey.trim()
        : undefined,
    syncStatus: raw.syncStatus || 'not_configured',
    lastSyncError: typeof raw.lastSyncError === 'string' ? raw.lastSyncError : undefined,
    lastSyncedAt: typeof raw.lastSyncedAt === 'string' ? raw.lastSyncedAt : undefined,
    lastTestedAt: typeof raw.lastTestedAt === 'string' ? raw.lastTestedAt : undefined,
    updatedAt: typeof raw.updatedAt === 'string' ? raw.updatedAt : '',
    updatedBy: typeof raw.updatedBy === 'string' ? raw.updatedBy : undefined,
  };
}

let cachedAdminDb: any | null | undefined = undefined;

async function getOptionalAdminFirestore(): Promise<any | null> {
  if (cachedAdminDb !== undefined) return cachedAdminDb;
  try {
    const { getApps: getAdminApps } = await import('firebase-admin/app');
    const apps = getAdminApps();
    if (apps.length > 0) {
      const { getFirestore: getAdminFirestore } = await import('firebase-admin/firestore');
      cachedAdminDb = getAdminFirestore(apps[0]);
      return cachedAdminDb;
    }
    return null;
  } catch {
    cachedAdminDb = null;
    return null;
  }
}

function getFirestoreBaseUrl(): string {
  const cfg = getFirebaseAppletConfig();
  const projectId = cfg.projectId;
  if (!projectId) {
    throw new Error('Firebase projectId is missing in firebase-applet-config.json.');
  }
  const databaseId =
    typeof cfg.firestoreDatabaseId === 'string' && cfg.firestoreDatabaseId.trim()
      ? cfg.firestoreDatabaseId.trim()
      : '(default)';
  return `https://firestore.googleapis.com/v1/projects/${projectId}/databases/${encodeURIComponent(databaseId)}/documents`;
}

function stripUndefinedDeep<T>(obj: T): T {
  if (obj === null || obj === undefined || typeof obj !== 'object') return obj;
  if (Array.isArray(obj)) return obj.map(stripUndefinedDeep) as unknown as T;
  const out: Record<string, any> = {};
  for (const [k, v] of Object.entries(obj as Record<string, any>)) {
    if (v !== undefined) out[k] = stripUndefinedDeep(v);
  }
  return out as T;
}

async function listCollectionPaginated(
  collectionPath: string,
  bearerToken?: string,
  maxDocs = 4000
): Promise<Array<Record<string, any> & { id: string }>> {
  const adminDb = await getOptionalAdminFirestore();
  if (adminDb) {
    const snap = await adminDb.collection(collectionPath).limit(maxDocs).get();
    return snap.docs.map((d: any) => ({ ...(d.data() || {}), id: d.id }));
  }

  const base = getFirestoreBaseUrl();
  const headers: Record<string, string> = {};
  if (bearerToken) headers.Authorization = `Bearer ${bearerToken}`;

  const all: Array<Record<string, any> & { id: string }> = [];
  let pageToken = '';

  while (all.length < maxDocs) {
    const qs = new URLSearchParams({ pageSize: '300' });
    if (pageToken) qs.set('pageToken', pageToken);
    const resp = await fetch(`${base}/${collectionPath}?${qs.toString()}`, { headers });
    if (resp.status === 404) break;
    if (!resp.ok) {
      const text = await resp.text().catch(() => '');
      throw new Error(`Firestore list failed (${resp.status}) for ${collectionPath}: ${text.slice(0, 140)}`);
    }
    const json = (await resp.json()) as { documents?: any[]; nextPageToken?: string };
    const docs = Array.isArray(json?.documents) ? json.documents : [];
    for (const d of docs) {
      const decoded = decodeFirestoreDocument(d);
      const id = typeof d?.name === 'string' ? d.name.split('/').pop() || decoded.id || '' : decoded.id || '';
      all.push({ ...decoded, id });
    }
    if (!json?.nextPageToken || docs.length === 0) break;
    pageToken = json.nextPageToken;
  }

  return all;
}

async function readDoc(
  docPath: string,
  bearerToken?: string
): Promise<(Record<string, any> & { id: string }) | null> {
  const adminDb = await getOptionalAdminFirestore();
  if (adminDb) {
    const snap = await adminDb.doc(docPath).get();
    if (!snap.exists) return null;
    return { ...(snap.data() || {}), id: snap.id };
  }
  const data = await fsReadDoc(docPath, bearerToken);
  if (!data) return null;
  return { ...data, id: docPath.split('/').pop() || data.id || '' };
}

async function writeDoc(
  docPath: string,
  data: Record<string, any>,
  bearerToken?: string
): Promise<{ ok: boolean; error?: string }> {
  const clean = stripUndefinedDeep(data);
  const adminDb = await getOptionalAdminFirestore();
  if (adminDb) {
    await adminDb.doc(docPath).set(clean);
    return { ok: true };
  }
  const res = await fsSetDoc(docPath, clean, bearerToken);
  return { ok: res.ok, error: res.error };
}

async function deleteDocPath(
  docPath: string,
  bearerToken?: string
): Promise<{ ok: boolean; error?: string }> {
  const adminDb = await getOptionalAdminFirestore();
  if (adminDb) {
    await adminDb.doc(docPath).delete();
    return { ok: true };
  }
  const res = await fsDeleteDoc(docPath, bearerToken);
  return { ok: res.ok, error: res.error };
}

/**
 * Redacts all monetary & profitability fields server-side when caller does not hold `view_financial_kpis`.
 * Preserves non-financial operational KPIs (01 Occupancy % and 05 Review Score + Comp Set MPI).
 */
export function redactSnapshotFinancials(snapshot: MorningFiveSnapshot): MorningFiveSnapshot {
  return {
    ...snapshot,
    financialsRedacted: true,
    current: {
      ...snapshot.current,
      netRoomRevenue: null,
      netFnbRevenue: null,
      netOtherRevenue: null,
      netTotalRevenue: null,
      adr: null,
      revpar: null,
    },
    vsPrevious: {
      ...snapshot.vsPrevious,
      adrDeltaPct: null,
      revparDeltaPct: null,
      gopPctDelta: null,
    },
    vsYoy: {
      ...snapshot.vsYoy,
      adrDeltaPct: null,
      revparDeltaPct: null,
      gopPctDelta: null,
    },
    gopMtd: {
      ...snapshot.gopMtd,
      mtdTotalNetRevenue: null,
      departmentalExpenses: null,
      undistributedExpenses: null,
      totalOperatingExpenses: null,
      excludedBelowGopExpenses: null,
      gopAmount: null,
      gopPct: null,
    },
    channelAdr: [],
    benchmarks: {
      ...snapshot.benchmarks,
      compAdr: null,
      compRevpar: null,
      ari: null,
      rgi: null,
    },
    dataQuality: {
      ...snapshot.dataQuality,
      ledgerRoomNetRevenue: 0,
      accruedNightRoomNetRevenue: 0,
      reconciliationDiff: 0,
    },
    sparkline30d: snapshot.sparkline30d.map((pt) => ({
      ...pt,
      adr: null,
      revpar: null,
    })),
  };
}

export async function loadHotelMorningFiveDatasets(
  hotelId: string,
  bearerToken?: string
): Promise<{
  hotel: Hotel;
  rooms: Room[];
  reservations: Reservation[];
  ledgerEntries: LedgerEntry[];
  roomBlockings: RoomBlocking[];
  oooHistory: OooHistoryEntry[];
  expenseEntries: MorningFiveExpenseEntry[];
  reviewMetrics: ReviewPlatformMetric[];
  reviewIntegrations: ReviewIntegrationConfig[];
  competitorBenchmarks: CompetitorBenchmark[];
}> {
  const [
    hotelDoc,
    roomsRaw,
    roomTypesRaw,
    reservationsRaw,
    ledgerRaw,
    blockingsRaw,
    oooRaw,
    expensesRaw,
    reviewsRaw,
    integrationsRaw,
    benchmarksRaw,
  ] = await Promise.all([
    readDoc(`hotels/${hotelId}`, bearerToken),
    listCollectionPaginated(`hotels/${hotelId}/rooms`, bearerToken, 1000),
    listCollectionPaginated(`hotels/${hotelId}/room_types`, bearerToken, 200).catch(() => []),
    listCollectionPaginated(`hotels/${hotelId}/reservations`, bearerToken, 5000),
    listCollectionPaginated(`hotels/${hotelId}/ledger`, bearerToken, 8000),
    listCollectionPaginated(`hotels/${hotelId}/room_blockings`, bearerToken, 1000).catch(() => []),
    listCollectionPaginated(`hotels/${hotelId}/oooHistory`, bearerToken, 3000).catch(() => []),
    listCollectionPaginated(`hotels/${hotelId}/expenseEntries`, bearerToken, 3000).catch(() => []),
    listCollectionPaginated(`hotels/${hotelId}/reviewMetrics`, bearerToken, 50).catch(() => []),
    listCollectionPaginated(`hotels/${hotelId}/reviewIntegrations`, bearerToken, 50).catch(() => []),
    listCollectionPaginated(`hotels/${hotelId}/competitorBenchmarks`, bearerToken, 500).catch(() => []),
  ]);

  if (!hotelDoc) {
    throw new Error(`Hotel ${hotelId} not found.`);
  }

  const rooms = roomsRaw as unknown as Room[];
  const hotel = {
    ...(hotelDoc as unknown as Hotel),
    id: hotelId,
    rooms,
    roomTypes: roomTypesRaw as unknown as RoomType[],
  } as Hotel & { rooms: Room[]; roomTypes: RoomType[] };

  return {
    hotel,
    rooms,
    reservations: reservationsRaw as unknown as Reservation[],
    ledgerEntries: ledgerRaw as unknown as LedgerEntry[],
    roomBlockings: blockingsRaw as unknown as RoomBlocking[],
    oooHistory: oooRaw as unknown as OooHistoryEntry[],
    expenseEntries: expensesRaw as unknown as MorningFiveExpenseEntry[],
    reviewMetrics: reviewsRaw as unknown as ReviewPlatformMetric[],
    reviewIntegrations: (integrationsRaw || [])
      .map((item) => sanitizeReviewIntegrationConfig(item))
      .filter((cfg): cfg is ReviewIntegrationConfig => cfg !== null),
    competitorBenchmarks: benchmarksRaw as unknown as CompetitorBenchmark[],
  };
}

export async function getOrComputeMorningFiveSnapshot(params: {
  hotelId: string;
  preset: MorningFivePeriodPreset;
  startDate?: string;
  endDate?: string;
  forceRecompute?: boolean;
  actor?: string;
  bearerToken?: string;
  includeFinancials: boolean;
  now?: Date;
}): Promise<{
  snapshot: MorningFiveSnapshot;
  expenseEntries: MorningFiveExpenseEntry[];
  reviewMetrics: ReviewPlatformMetric[];
  reviewIntegrations: ReviewIntegrationConfig[];
  competitorBenchmarks: CompetitorBenchmark[];
}> {
  const {
    hotelId,
    preset,
    startDate,
    endDate,
    forceRecompute = false,
    actor = 'system',
    bearerToken,
    includeFinancials,
    now = new Date(),
  } = params;

  const datasets = await loadHotelMorningFiveDatasets(hotelId, bearerToken);
  const window = resolveMorningFiveDateWindow(preset, datasets.hotel, startDate, endDate, now);
  const isClosedYesterday = preset === 'yesterday' && !window.isLivePartial;
  const cachedDocPath = `hotels/${hotelId}/kpiSnapshots/${window.endDate}`;

  let snapshot: MorningFiveSnapshot | null = null;

  if (isClosedYesterday && !forceRecompute) {
    const cached = await readDoc(cachedDocPath, bearerToken).catch(() => null);
    if (
      cached &&
      cached.window?.startDate === window.startDate &&
      cached.window?.endDate === window.endDate &&
      cached.current
    ) {
      snapshot = cached as unknown as MorningFiveSnapshot;
    }
  }

  if (!snapshot) {
    snapshot = computeMorningFiveSnapshot({
      hotel: datasets.hotel,
      rooms: datasets.rooms,
      reservations: datasets.reservations,
      ledgerEntries: datasets.ledgerEntries,
      roomBlockings: datasets.roomBlockings,
      oooHistory: datasets.oooHistory,
      expenseEntries: datasets.expenseEntries,
      reviewMetrics: datasets.reviewMetrics,
      reviewIntegrations: datasets.reviewIntegrations,
      competitorBenchmarks: datasets.competitorBenchmarks,
      preset,
      startDate,
      endDate,
      now,
      actor,
    });

    if (isClosedYesterday) {
      await writeDoc(
        cachedDocPath,
        {
          ...snapshot,
          snapshotDate: window.endDate,
          recomputedFromManualTrigger: forceRecompute,
          recomputedBy: actor,
          recomputedAt: new Date().toISOString(),
        },
        bearerToken
      ).catch(() => {});
    }
  }

  const finalSnapshot = includeFinancials ? snapshot : redactSnapshotFinancials(snapshot);

  return {
    snapshot: finalSnapshot,
    expenseEntries: includeFinancials ? datasets.expenseEntries : [],
    reviewMetrics: datasets.reviewMetrics,
    reviewIntegrations: datasets.reviewIntegrations,
    competitorBenchmarks: includeFinancials
      ? datasets.competitorBenchmarks
      : datasets.competitorBenchmarks.map((b) => ({ ...b, compAdr: 0, compRevpar: 0 })),
  };
}

export async function upsertExpenseEntry(params: {
  hotelId: string;
  entry: Partial<MorningFiveExpenseEntry> & { id?: string };
  actor: string;
  bearerToken?: string;
}): Promise<{ ok: boolean; entry?: MorningFiveExpenseEntry; error?: string }> {
  const { hotelId, entry, actor, bearerToken } = params;
  const dateStr = normalizeDateStr(entry.date);
  if (!dateStr) {
    return { ok: false, error: 'Valid expense date (YYYY-MM-DD) is required.' };
  }

  const usaliGroup: UsaliExpenseGroup =
    entry.usaliGroup === 'departmental' ? 'departmental' : 'undistributed';
  const category = String(entry.category || '').trim().slice(0, 80);
  if (!category) {
    return { ok: false, error: 'Expense category is required.' };
  }

  const amountNum = Number(entry.amount);
  if (!Number.isFinite(amountNum) || amountNum < 0) {
    return { ok: false, error: 'Expense amount must be a non-negative number.' };
  }

  const nowIso = new Date().toISOString();
  const id =
    entry.id && isSafeIdentifier(entry.id)
      ? entry.id
      : `exp_${dateStr}_${crypto.randomBytes(4).toString('hex')}`;

  const docData: MorningFiveExpenseEntry = {
    id,
    hotelId,
    month: dateStr.slice(0, 7),
    date: dateStr,
    category,
    usaliGroup,
    department: entry.department ? String(entry.department).trim().slice(0, 80) : undefined,
    amount: roundHalfUp(amountNum, 2),
    description: String(entry.description || '').trim().slice(0, 240),
    excludedFromGop: Boolean(entry.excludedFromGop),
    source: entry.source === 'csv_import' ? 'csv_import' : 'manual',
    createdBy: entry.createdBy || actor,
    createdAt: entry.createdAt || nowIso,
    updatedAt: nowIso,
  };

  const wr = await writeDoc(`hotels/${hotelId}/expenseEntries/${id}`, docData, bearerToken);
  if (!wr.ok) {
    return { ok: false, error: wr.error || 'Failed to persist expense entry.' };
  }
  return { ok: true, entry: docData };
}

export async function importExpenseEntriesBatch(params: {
  hotelId: string;
  rows: Array<Partial<MorningFiveExpenseEntry>>;
  actor: string;
  bearerToken?: string;
}): Promise<{ ok: boolean; importedCount: number; errors: string[] }> {
  const { hotelId, rows, actor, bearerToken } = params;
  if (!Array.isArray(rows) || rows.length === 0) {
    return { ok: false, importedCount: 0, errors: ['No expense rows provided for import.'] };
  }
  if (rows.length > 500) {
    return { ok: false, importedCount: 0, errors: ['CSV import batch exceeds 500 rows limit.'] };
  }

  let importedCount = 0;
  const errors: string[] = [];

  for (let i = 0; i < rows.length; i++) {
    const row = rows[i];
    const res = await upsertExpenseEntry({
      hotelId,
      entry: { ...row, source: 'csv_import' },
      actor,
      bearerToken,
    });
    if (res.ok) importedCount += 1;
    else errors.push(`Row ${i + 1}: ${res.error || 'Invalid row'}`);
  }

  return { ok: importedCount > 0, importedCount, errors };
}

export async function deleteExpenseEntry(params: {
  hotelId: string;
  entryId: string;
  bearerToken?: string;
}): Promise<{ ok: boolean; error?: string }> {
  const { hotelId, entryId, bearerToken } = params;
  if (!isSafeIdentifier(entryId)) {
    return { ok: false, error: 'Invalid expense entry identifier.' };
  }
  return deleteDocPath(`hotels/${hotelId}/expenseEntries/${entryId}`, bearerToken);
}

export async function upsertManualReviewMetric(params: {
  hotelId: string;
  platform: ReviewPlatformId;
  ratingRaw: number;
  scaleMax: 5 | 10;
  reviewCount: number;
  previousRatingRaw?: number;
  actor: string;
  bearerToken?: string;
}): Promise<{ ok: boolean; metric?: ReviewPlatformMetric; error?: string }> {
  const { hotelId, platform, ratingRaw, scaleMax, reviewCount, previousRatingRaw, actor, bearerToken } = params;
  if (!REVIEW_PLATFORM_LABELS[platform]) {
    return { ok: false, error: 'Unsupported review platform.' };
  }
  const scale: 5 | 10 = scaleMax === 10 ? 10 : 5;
  const rating = Number(ratingRaw);
  const count = Math.floor(Number(reviewCount) || 0);
  if (!Number.isFinite(rating) || rating < 0 || rating > scale) {
    return { ok: false, error: `Rating must be between 0 and ${scale}.` };
  }
  if (!Number.isFinite(count) || count < 0) {
    return { ok: false, error: 'Review count must be non-negative.' };
  }

  const prevMetric = await readDoc(`hotels/${hotelId}/reviewMetrics/${platform}`, bearerToken).catch(
    () => null
  );
  const prevVal =
    typeof previousRatingRaw === 'number' && Number.isFinite(previousRatingRaw)
      ? roundHalfUp(previousRatingRaw, 2)
      : typeof prevMetric?.ratingRaw === 'number'
        ? roundHalfUp(prevMetric.ratingRaw, 2)
        : undefined;

  const nowIso = new Date().toISOString();
  const metric: ReviewPlatformMetric = {
    id: platform,
    hotelId,
    platform,
    platformLabel: REVIEW_PLATFORM_LABELS[platform],
    ratingRaw: roundHalfUp(rating, 2),
    scaleMax: scale,
    reviewCount: count,
    previousRatingRaw: prevVal,
    sourceType: 'manual',
    lastSyncedAt: nowIso,
    updatedBy: actor,
  };

  const wr = await writeDoc(`hotels/${hotelId}/reviewMetrics/${platform}`, metric, bearerToken);
  if (!wr.ok) return { ok: false, error: wr.error || 'Failed to store manual review score.' };
  return { ok: true, metric };
}

function resolveIntegrationStorage(storageOverride?: ReviewIntegrationOpsStorage) {
  return {
    readDoc: storageOverride?.readDoc || readDoc,
    writeDoc: storageOverride?.writeDoc || writeDoc,
    deleteDocPath: storageOverride?.deleteDocPath || deleteDocPath,
    fetchFn: storageOverride?.fetchFn || globalThis.fetch,
  };
}

function validatePlaceOrPropertyId(
  platform: ReviewPlatformId,
  rawId: string
): { ok: boolean; value?: string; error?: string } {
  const cleanId = String(rawId || '').trim().slice(0, 180);
  if (!cleanId) {
    return {
      ok: false,
      error:
        platform === 'google'
          ? 'Google Place ID is required.'
          : `${REVIEW_PLATFORM_LABELS[platform]} Place / Property ID is required.`,
    };
  }
  if (platform === 'google') {
    if (!/^[A-Za-z0-9_-]{6,180}$/.test(cleanId)) {
      return { ok: false, error: 'Invalid Google Place ID format.' };
    }
    return { ok: true, value: cleanId };
  }
  if (platform === 'tripadvisor') {
    if (!/^\d{2,20}$/.test(cleanId)) {
      return { ok: false, error: 'Invalid TripAdvisor Location ID (expected numeric ID).' };
    }
    return { ok: true, value: cleanId };
  }
  if (!/^[A-Za-z0-9_.\-/:]+$/.test(cleanId)) {
    return { ok: false, error: 'Place or Property ID contains invalid characters.' };
  }
  return { ok: true, value: cleanId };
}

async function fetchGooglePlacesAggregate(params: {
  placeId: string;
  apiKey: string;
  fetchFn: typeof fetch;
}): Promise<{
  ok: boolean;
  placeId?: string;
  rating?: number;
  reviewCount?: number;
  status?: number;
  error?: string;
}> {
  const { placeId, apiKey, fetchFn } = params;
  const idCheck = validatePlaceOrPropertyId('google', placeId);
  if (!idCheck.ok || !idCheck.value) {
    return { ok: false, status: 400, error: idCheck.error || 'Invalid Google Place ID.' };
  }

  let resp: Response;
  try {
    resp = await fetchFn(`https://places.googleapis.com/v1/places/${encodeURIComponent(idCheck.value)}`, {
      method: 'GET',
      headers: {
        'X-Goog-Api-Key': apiKey,
        'X-Goog-FieldMask': 'id,rating,userRatingCount',
      },
    });
  } catch {
    return {
      ok: false,
      status: 502,
      error: 'Unable to reach Google Places API (New). Verify server internet access and try again.',
    };
  }

  if (!resp.ok) {
    const errBody = (await resp.json().catch(() => null)) as {
      error?: { message?: string; status?: string };
    } | null;
    const rawMsg =
      typeof errBody?.error?.message === 'string'
        ? errBody.error.message.split(apiKey).join('[REDACTED]').slice(0, 180)
        : '';
    return {
      ok: false,
      status: resp.status === 400 || resp.status === 403 || resp.status === 404 ? 400 : 502,
      error: rawMsg
        ? `Google Places API (New) rejected request (${resp.status}): ${rawMsg}`
        : `Google Places API (New) returned status ${resp.status}. Verify this hotel's Place ID, API key, and Places API (New) billing/quota.`,
    };
  }

  const json = (await resp.json().catch(() => null)) as {
    id?: string;
    rating?: number;
    userRatingCount?: number;
  } | null;
  const rating = Number(json?.rating);
  const count = Math.floor(Number(json?.userRatingCount ?? 0));
  if (!Number.isFinite(rating) || rating < 0 || rating > 5) {
    return {
      ok: false,
      status: 502,
      error: 'Google Places API (New) response did not include a valid aggregate rating.',
    };
  }

  return {
    ok: true,
    placeId: typeof json?.id === 'string' && json.id.trim() ? json.id.trim() : idCheck.value,
    rating: roundHalfUp(rating, 2),
    reviewCount: Math.max(0, Number.isFinite(count) ? count : 0),
  };
}

export async function saveReviewIntegration(
  params: {
    hotelId: string;
    platform: ReviewPlatformId;
    enabled: boolean;
    externalPropertyId?: string;
    placeOrPropertyId?: string;
    apiKey?: string;
    actor: string;
    bearerToken?: string;
  },
  storageOverride?: ReviewIntegrationOpsStorage
): Promise<{ ok: boolean; config?: ReviewIntegrationConfig; status?: number; error?: string }> {
  const { hotelId, platform, enabled, externalPropertyId, placeOrPropertyId, apiKey, actor, bearerToken } =
    params;
  if (!REVIEW_PLATFORM_LABELS[platform]) {
    return { ok: false, status: 400, error: 'Unsupported review platform.' };
  }
  if (!isSafeIdentifier(hotelId) || hotelId === 'system') {
    return { ok: false, status: 400, error: 'Valid hotelId is required.' };
  }

  const io = resolveIntegrationStorage(storageOverride);
  const hotelDoc = await io.readDoc(`hotels/${hotelId}`, bearerToken).catch(() => null);
  if (!hotelDoc) {
    return { ok: false, status: 404, error: 'Hotel not found.' };
  }

  const rawId = String(externalPropertyId || placeOrPropertyId || '').trim().slice(0, 180);
  if (rawId) {
    const idCheck = validatePlaceOrPropertyId(platform, rawId);
    if (!idCheck.ok) {
      return { ok: false, status: 400, error: idCheck.error };
    }
  }

  const existingCfgRaw = await io.readDoc(`hotels/${hotelId}/reviewIntegrations/${platform}`, bearerToken).catch(() => null);
  const existingCfg = sanitizeReviewIntegrationConfig(existingCfgRaw);
  const existingSecret = await io.readDoc(`hotels/${hotelId}/reviewIntegrationSecrets/${platform}`, bearerToken).catch(() => null);

  let hasApiKey = Boolean(existingSecret?.ciphertext && existingCfg?.maskedApiKey);
  let maskedApiKey = hasApiKey ? existingCfg?.maskedApiKey : undefined;

  const trimmedNewKey = typeof apiKey === 'string' ? apiKey.trim() : '';
  if (trimmedNewKey) {
    const keyValidation = validateApiKeyInput(trimmedNewKey);
    if (!keyValidation.ok || !keyValidation.value) {
      return { ok: false, status: 400, error: keyValidation.error || 'Invalid Google Places API key.' };
    }

    const envelope = encryptTenantApiKey({
      plaintextKey: keyValidation.value,
      hotelId,
      platform,
      actor,
    });
    const secretWrite = await io.writeDoc(
      `hotels/${hotelId}/reviewIntegrationSecrets/${platform}`,
      envelope,
      bearerToken
    );
    if (!secretWrite.ok) {
      return { ok: false, status: 500, error: secretWrite.error || 'Failed to store encrypted API credentials.' };
    }
    hasApiKey = true;
    maskedApiKey = envelope.maskedApiKey;
  }

  const nowIso = new Date().toISOString();
  const cfg: ReviewIntegrationConfig = {
    id: platform,
    hotelId,
    platform,
    platformLabel: REVIEW_PLATFORM_LABELS[platform],
    enabled: Boolean(enabled && (rawId || hasApiKey)),
    externalPropertyId: rawId || undefined,
    hasApiKey,
    maskedApiKey,
    syncStatus: rawId
      ? existingCfg?.syncStatus === 'ok'
        ? 'ok'
        : 'idle'
      : 'not_configured',
    lastSyncedAt: existingCfg?.lastSyncedAt,
    lastTestedAt: existingCfg?.lastTestedAt,
    updatedAt: nowIso,
    updatedBy: actor,
  };

  const wr = await io.writeDoc(`hotels/${hotelId}/reviewIntegrations/${platform}`, cfg, bearerToken);
  if (!wr.ok) return { ok: false, status: 500, error: wr.error || 'Failed to save review integration settings.' };
  const safeCfg = sanitizeReviewIntegrationConfig(cfg) || cfg;
  return { ok: true, config: safeCfg };
}

export async function testReviewIntegrationConnection(
  params: {
    hotelId: string;
    platform: ReviewPlatformId;
    placeOrPropertyIdOverride?: string;
    apiKeyOverride?: string;
    actor: string;
    bearerToken?: string;
  },
  storageOverride?: ReviewIntegrationOpsStorage
): Promise<{
  ok: boolean;
  status?: number;
  error?: string;
  details?: {
    platform: ReviewPlatformId;
    placeId: string;
    rating: number;
    reviewCount: number;
    testedAt: string;
  };
}> {
  const { hotelId, platform, placeOrPropertyIdOverride, apiKeyOverride, actor, bearerToken } = params;
  if (!REVIEW_PLATFORM_LABELS[platform]) {
    return { ok: false, status: 400, error: 'Unsupported review platform.' };
  }
  if (!isSafeIdentifier(hotelId) || hotelId === 'system') {
    return { ok: false, status: 400, error: 'Valid hotelId is required.' };
  }

  const io = resolveIntegrationStorage(storageOverride);
  const hotelDoc = await io.readDoc(`hotels/${hotelId}`, bearerToken).catch(() => null);
  if (!hotelDoc) {
    return { ok: false, status: 404, error: 'Hotel not found.' };
  }

  if (platform !== 'google') {
    return {
      ok: false,
      status: 501,
      error: `Connection testing is currently supported for Google Places API (New).`,
    };
  }

  const existingCfgRaw = await io.readDoc(`hotels/${hotelId}/reviewIntegrations/${platform}`, bearerToken).catch(() => null);
  const existingCfg = sanitizeReviewIntegrationConfig(existingCfgRaw);
  const targetId = String(placeOrPropertyIdOverride || existingCfg?.externalPropertyId || '').trim();
  const idCheck = validatePlaceOrPropertyId('google', targetId);
  if (!idCheck.ok || !idCheck.value) {
    return { ok: false, status: 400, error: idCheck.error || 'Invalid Google Place ID.' };
  }

  let effectiveApiKey = '';
  const trimmedKeyOverride = typeof apiKeyOverride === 'string' ? apiKeyOverride.trim() : '';
  if (trimmedKeyOverride) {
    const keyValidation = validateApiKeyInput(trimmedKeyOverride);
    if (!keyValidation.ok || !keyValidation.value) {
      return { ok: false, status: 400, error: keyValidation.error || 'Invalid Google Places API key.' };
    }
    effectiveApiKey = keyValidation.value;
  } else {
    const secretDoc = await io.readDoc(`hotels/${hotelId}/reviewIntegrationSecrets/google`, bearerToken).catch(() => null);
    if (!secretDoc) {
      return {
        ok: false,
        status: 400,
        error: 'Google Places API key is not configured for this hotel yet. Please enter your API key.',
      };
    }
    try {
      effectiveApiKey = decryptTenantApiKey({ envelope: secretDoc, hotelId, platform: 'google' });
    } catch {
      return {
        ok: false,
        status: 403,
        error: 'Stored API credentials could not be verified for this hotel. Please re-enter and save your API key.',
      };
    }
  }

  const apiRes = await fetchGooglePlacesAggregate({
    placeId: idCheck.value,
    apiKey: effectiveApiKey,
    fetchFn: io.fetchFn,
  });
  if (!apiRes.ok) {
    return { ok: false, status: apiRes.status || 502, error: apiRes.error || 'Connection test failed.' };
  }

  const testedAt = new Date().toISOString();
  if (existingCfg) {
    await io.writeDoc(
      `hotels/${hotelId}/reviewIntegrations/google`,
      {
        ...existingCfg,
        lastTestedAt: testedAt,
        lastSyncError: undefined,
        updatedAt: testedAt,
        updatedBy: actor,
      },
      bearerToken
    ).catch(() => {});
  }

  return {
    ok: true,
    details: {
      platform: 'google',
      placeId: apiRes.placeId || idCheck.value,
      rating: Number(apiRes.rating ?? 0),
      reviewCount: Number(apiRes.reviewCount ?? 0),
      testedAt,
    },
  };
}

export async function deleteReviewCredentials(
  params: {
    hotelId: string;
    platform: ReviewPlatformId;
    actor: string;
    bearerToken?: string;
  },
  storageOverride?: ReviewIntegrationOpsStorage
): Promise<{ ok: boolean; config?: ReviewIntegrationConfig; status?: number; error?: string }> {
  const { hotelId, platform, actor, bearerToken } = params;
  if (!REVIEW_PLATFORM_LABELS[platform]) {
    return { ok: false, status: 400, error: 'Unsupported review platform.' };
  }
  if (!isSafeIdentifier(hotelId) || hotelId === 'system') {
    return { ok: false, status: 400, error: 'Valid hotelId is required.' };
  }

  const io = resolveIntegrationStorage(storageOverride);
  const hotelDoc = await io.readDoc(`hotels/${hotelId}`, bearerToken).catch(() => null);
  if (!hotelDoc) {
    return { ok: false, status: 404, error: 'Hotel not found.' };
  }

  const delSecret = await io.deleteDocPath(
    `hotels/${hotelId}/reviewIntegrationSecrets/${platform}`,
    bearerToken
  );
  if (!delSecret.ok) {
    return { ok: false, status: 500, error: delSecret.error || 'Failed to delete stored credentials.' };
  }

  const existingCfgRaw = await io.readDoc(`hotels/${hotelId}/reviewIntegrations/${platform}`, bearerToken).catch(() => null);
  const existingCfg = sanitizeReviewIntegrationConfig(existingCfgRaw);
  const nowIso = new Date().toISOString();

  const updatedCfg: ReviewIntegrationConfig = {
    id: platform,
    hotelId,
    platform,
    platformLabel: REVIEW_PLATFORM_LABELS[platform],
    enabled: false,
    externalPropertyId: existingCfg?.externalPropertyId,
    hasApiKey: false,
    maskedApiKey: undefined,
    syncStatus: 'not_configured',
    lastSyncedAt: existingCfg?.lastSyncedAt,
    lastTestedAt: existingCfg?.lastTestedAt,
    updatedAt: nowIso,
    updatedBy: actor,
  };

  const wr = await io.writeDoc(`hotels/${hotelId}/reviewIntegrations/${platform}`, updatedCfg, bearerToken);
  if (!wr.ok) {
    return { ok: false, status: 500, error: wr.error || 'Failed to update integration status.' };
  }

  return { ok: true, config: sanitizeReviewIntegrationConfig(updatedCfg) || updatedCfg };
}

/**
 * Official API-only Review Connector (K4):
 * - Zero web scraping
 * - Google Places API (New) uses per-hotel AES-256-GCM encrypted API credentials ONLY (never a shared global env key)
 * - Stores aggregate rating and review count ONLY (zero guest PII or review text)
 */
export async function syncReviewPlatformOfficial(
  params: {
    hotelId: string;
    platform: ReviewPlatformId;
    placeOrPropertyIdOverride?: string;
    apiKeyOverride?: string;
    actor: string;
    bearerToken?: string;
  },
  storageOverride?: ReviewIntegrationOpsStorage
): Promise<{
  ok: boolean;
  metric?: ReviewPlatformMetric;
  config?: ReviewIntegrationConfig;
  status?: number;
  error?: string;
}> {
  const { hotelId, platform, placeOrPropertyIdOverride, apiKeyOverride, actor, bearerToken } = params;
  if (!REVIEW_PLATFORM_LABELS[platform]) {
    return { ok: false, status: 400, error: 'Unsupported review platform.' };
  }
  if (!isSafeIdentifier(hotelId) || hotelId === 'system') {
    return { ok: false, status: 400, error: 'Valid hotelId is required.' };
  }

  const io = resolveIntegrationStorage(storageOverride);
  const hotelDoc = await io.readDoc(`hotels/${hotelId}`, bearerToken).catch(() => null);
  if (!hotelDoc) {
    return { ok: false, status: 404, error: 'Hotel not found.' };
  }

  const existingCfgRaw = await io.readDoc(`hotels/${hotelId}/reviewIntegrations/${platform}`, bearerToken).catch(() => null);
  const existingCfg = sanitizeReviewIntegrationConfig(existingCfgRaw);
  const existingMetric = await io.readDoc(`hotels/${hotelId}/reviewMetrics/${platform}`, bearerToken).catch(() => null);
  const targetId = String(
    placeOrPropertyIdOverride || existingCfg?.externalPropertyId || existingCfgRaw?.placeOrPropertyId || ''
  ).trim();

  if (!targetId) {
    return {
      ok: false,
      status: 400,
      error: `Please enter the ${REVIEW_PLATFORM_LABELS[platform]} Place / Property ID first.`,
    };
  }

  const nowIso = new Date().toISOString();

  if (platform === 'google') {
    const idCheck = validatePlaceOrPropertyId('google', targetId);
    if (!idCheck.ok || !idCheck.value) {
      return { ok: false, status: 400, error: idCheck.error || 'Invalid Google Place ID.' };
    }

    let effectiveApiKey = '';
    let hasNewKey = false;
    const trimmedKeyOverride = typeof apiKeyOverride === 'string' ? apiKeyOverride.trim() : '';

    if (trimmedKeyOverride) {
      const keyValidation = validateApiKeyInput(trimmedKeyOverride);
      if (!keyValidation.ok || !keyValidation.value) {
        return { ok: false, status: 400, error: keyValidation.error || 'Invalid Google Places API key.' };
      }
      effectiveApiKey = keyValidation.value;
      hasNewKey = true;
    } else {
      const secretDoc = await io.readDoc(`hotels/${hotelId}/reviewIntegrationSecrets/google`, bearerToken).catch(() => null);
      if (!secretDoc) {
        return {
          ok: false,
          status: 400,
          error:
            'Google Places API key is not configured for this hotel. Please enter your hotel API key and Place ID to sync.',
        };
      }
      try {
        effectiveApiKey = decryptTenantApiKey({ envelope: secretDoc, hotelId, platform: 'google' });
      } catch {
        return {
          ok: false,
          status: 403,
          error: 'Stored Google Places credentials failed tenant verification. Please re-enter your API key.',
        };
      }
    }

    const apiRes = await fetchGooglePlacesAggregate({
      placeId: idCheck.value,
      apiKey: effectiveApiKey,
      fetchFn: io.fetchFn,
    });

    if (!apiRes.ok) {
      const errMsg = apiRes.error || 'Google Places API sync failed.';
      if (existingCfg) {
        await io.writeDoc(
          `hotels/${hotelId}/reviewIntegrations/google`,
          {
            ...existingCfg,
            syncStatus: 'error',
            lastSyncError: errMsg,
            updatedAt: nowIso,
            updatedBy: actor,
          },
          bearerToken
        ).catch(() => {});
      }
      return { ok: false, status: apiRes.status || 502, error: errMsg };
    }

    let hasApiKey = Boolean(existingCfg?.hasApiKey);
    let maskedApiKey = existingCfg?.maskedApiKey;

    if (hasNewKey) {
      const envelope = encryptTenantApiKey({
        plaintextKey: effectiveApiKey,
        hotelId,
        platform: 'google',
        actor,
      });
      const secretWr = await io.writeDoc(
        `hotels/${hotelId}/reviewIntegrationSecrets/google`,
        envelope,
        bearerToken
      );
      if (!secretWr.ok) {
        return { ok: false, status: 500, error: secretWr.error || 'Failed to persist encrypted API credentials.' };
      }
      hasApiKey = true;
      maskedApiKey = envelope.maskedApiKey;
    }

    const metric: ReviewPlatformMetric = {
      id: 'google',
      hotelId,
      platform: 'google',
      platformLabel: 'Google',
      ratingRaw: Number(apiRes.rating ?? 0),
      scaleMax: 5,
      reviewCount: Number(apiRes.reviewCount ?? 0),
      previousRatingRaw:
        typeof existingMetric?.ratingRaw === 'number' ? roundHalfUp(existingMetric.ratingRaw, 2) : undefined,
      sourceType: 'api',
      lastSyncedAt: nowIso,
      updatedBy: actor,
    };

    const cfg: ReviewIntegrationConfig = {
      id: 'google',
      hotelId,
      platform: 'google',
      platformLabel: 'Google',
      enabled: true,
      externalPropertyId: idCheck.value,
      hasApiKey,
      maskedApiKey,
      syncStatus: 'ok',
      lastSyncedAt: nowIso,
      lastTestedAt: existingCfg?.lastTestedAt || nowIso,
      updatedAt: nowIso,
      updatedBy: actor,
    };

    const metricWr = await io.writeDoc(`hotels/${hotelId}/reviewMetrics/google`, metric, bearerToken);
    if (!metricWr.ok) {
      return { ok: false, status: 500, error: metricWr.error || 'Failed to save synced review metric.' };
    }
    const cfgWr = await io.writeDoc(`hotels/${hotelId}/reviewIntegrations/google`, cfg, bearerToken);
    if (!cfgWr.ok) {
      return { ok: false, status: 500, error: cfgWr.error || 'Failed to save integration status.' };
    }

    return { ok: true, metric, config: sanitizeReviewIntegrationConfig(cfg) || cfg };
  }

  if (platform === 'tripadvisor') {
    const apiKey = String(process.env.TRIPADVISOR_API_KEY || '').trim();
    if (!apiKey) {
      return {
        ok: false,
        status: 501,
        error:
          'TripAdvisor Content API is not configured on the server (set TRIPADVISOR_API_KEY in server environment, or enter scores manually).',
      };
    }
    if (!/^\d{2,20}$/.test(targetId)) {
      return { ok: false, status: 400, error: 'Invalid TripAdvisor Location ID (expected numeric ID).' };
    }

    const resp = await io.fetchFn(
      `https://api.content.tripadvisor.com/api/v1/location/${encodeURIComponent(targetId)}/details?key=${encodeURIComponent(apiKey)}&language=en`,
      { method: 'GET', headers: { accept: 'application/json' } }
    );
    if (!resp.ok) {
      return {
        ok: false,
        status: 502,
        error: `TripAdvisor API returned status ${resp.status}.`,
      };
    }
    const json = (await resp.json()) as { rating?: string | number; num_reviews?: string | number };
    const rating = Number(json?.rating);
    const count = Math.floor(Number(json?.num_reviews || 0));
    if (!Number.isFinite(rating) || rating < 0 || rating > 5) {
      return { ok: false, status: 502, error: 'TripAdvisor API response did not contain a valid aggregate rating.' };
    }

    const metric: ReviewPlatformMetric = {
      id: 'tripadvisor',
      hotelId,
      platform: 'tripadvisor',
      platformLabel: 'TripAdvisor',
      ratingRaw: roundHalfUp(rating, 2),
      scaleMax: 5,
      reviewCount: Math.max(0, count),
      previousRatingRaw:
        typeof existingMetric?.ratingRaw === 'number' ? roundHalfUp(existingMetric.ratingRaw, 2) : undefined,
      sourceType: 'api',
      lastSyncedAt: nowIso,
      updatedBy: actor,
    };
    await io.writeDoc(`hotels/${hotelId}/reviewMetrics/tripadvisor`, metric, bearerToken);
    const cfg: ReviewIntegrationConfig = {
      id: 'tripadvisor',
      hotelId,
      platform: 'tripadvisor',
      platformLabel: 'TripAdvisor',
      enabled: true,
      externalPropertyId: targetId,
      syncStatus: 'ok',
      lastSyncedAt: nowIso,
      updatedAt: nowIso,
      updatedBy: actor,
    };
    await io.writeDoc(`hotels/${hotelId}/reviewIntegrations/tripadvisor`, cfg, bearerToken);
    return { ok: true, metric, config: sanitizeReviewIntegrationConfig(cfg) || cfg };
  }

  return {
    ok: false,
    status: 501,
    error: `${REVIEW_PLATFORM_LABELS[platform]} requires official connectivity partner credentials (not yet connected in server env). Please enter the aggregate score manually.`,
  };
}

export async function upsertCompetitorBenchmark(params: {
  hotelId: string;
  periodDate: string;
  compSetName?: string;
  compOccupancyPct?: number | null;
  compAdr?: number | null;
  compRevpar?: number | null;
  actor: string;
  bearerToken?: string;
}): Promise<{ ok: boolean; benchmark?: CompetitorBenchmark; error?: string }> {
  const { hotelId, periodDate, compSetName, compOccupancyPct, compAdr, compRevpar, actor, bearerToken } =
    params;
  const cleanPeriod = String(periodDate || '').trim();
  if (!/^\d{4}-\d{2}(-\d{2})?$/.test(cleanPeriod)) {
    return { ok: false, error: 'Period date must be YYYY-MM-DD or YYYY-MM.' };
  }

  const occ = Number(compOccupancyPct);
  const adr = Number(compAdr);
  const revpar = Number(compRevpar);
  if (!Number.isFinite(occ) || occ < 0 || occ > 100) {
    return { ok: false, error: 'Comp set occupancy % must be between 0 and 100.' };
  }
  if (!Number.isFinite(adr) || adr < 0) {
    return { ok: false, error: 'Comp set ADR must be non-negative.' };
  }
  if (!Number.isFinite(revpar) || revpar < 0) {
    return { ok: false, error: 'Comp set RevPAR must be non-negative.' };
  }

  const benchmark: CompetitorBenchmark = {
    id: cleanPeriod,
    hotelId,
    periodDate: cleanPeriod,
    compSetName: String(compSetName || 'Local Comp Set').trim().slice(0, 120),
    compOccupancyPct: roundHalfUp(occ, 1),
    compAdr: roundHalfUp(adr, 2),
    compRevpar: roundHalfUp(revpar, 2),
    updatedAt: new Date().toISOString(),
    updatedBy: actor,
  };

  const wr = await writeDoc(`hotels/${hotelId}/competitorBenchmarks/${cleanPeriod}`, benchmark, bearerToken);
  if (!wr.ok) return { ok: false, error: wr.error || 'Failed to save competitor benchmark.' };
  return { ok: true, benchmark };
}

export async function getMorningFiveEmailConfig(
  hotelId: string,
  bearerToken?: string
): Promise<MorningFiveEmailDigestConfig | null> {
  const doc = await readDoc(`hotels/${hotelId}/morningFiveEmailConfig/default`, bearerToken);
  if (!doc) return null;
  return doc as unknown as MorningFiveEmailDigestConfig;
}

export async function saveMorningFiveEmailConfig(params: {
  hotelId: string;
  enabled: boolean;
  recipients: string[];
  sendHourLocal?: number;
  actor: string;
  bearerToken?: string;
}): Promise<{ ok: boolean; config?: MorningFiveEmailDigestConfig; error?: string }> {
  const { hotelId, enabled, recipients, sendHourLocal = 7, actor, bearerToken } = params;
  const cleanRecipients = Array.from(
    new Set(
      (recipients || [])
        .map((e) => String(e || '').trim())
        .filter((e) => isValidEmailAddress(e))
    )
  ).slice(0, 20);

  if (enabled && cleanRecipients.length === 0) {
    return { ok: false, error: 'Add at least one valid executive recipient email address.' };
  }

  const hour = Math.min(23, Math.max(0, Math.floor(Number(sendHourLocal ?? 7))));
  const existing = await getMorningFiveEmailConfig(hotelId, bearerToken).catch(() => null);

  const cfg: MorningFiveEmailDigestConfig = {
    id: 'default',
    hotelId,
    enabled: Boolean(enabled),
    recipients: cleanRecipients,
    sendHourLocal: hour,
    lastSentBusinessDate: existing?.lastSentBusinessDate,
    lastSentAt: existing?.lastSentAt,
    updatedAt: new Date().toISOString(),
    updatedBy: actor,
  };

  const wr = await writeDoc(`hotels/${hotelId}/morningFiveEmailConfig/default`, cfg, bearerToken);
  if (!wr.ok) return { ok: false, error: wr.error || 'Failed to save Morning Five email settings.' };
  return { ok: true, config: cfg };
}

function buildMorningFiveDigestEmailBody(hotel: Hotel, snap: MorningFiveSnapshot): {
  subject: string;
  html: string;
  text: string;
} {
  const hotelName = String(hotel.name || 'Hotel Property');
  const currency = hotel.defaultCurrency === 'USD' ? 'USD' : 'NGN';
  const symbol = currency === 'USD' ? '$' : 'NGN ';
  const fmtMoney = (v: number | null) =>
    v === null
      ? '-'
      : `${symbol}${v.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

  const occ = snap.current.occupancyPct !== null ? `${snap.current.occupancyPct.toFixed(1)}%` : '-';
  const adr = fmtMoney(snap.current.adr);
  const revpar = fmtMoney(snap.current.revpar);
  const gop =
    snap.gopMtd.hasExpenseData && snap.gopMtd.gopPct !== null
      ? `${snap.gopMtd.gopPct.toFixed(1)}%`
      : 'Needs expense data';
  const revScore =
    snap.reviews.hasReviewData && snap.reviews.weightedScoreOutOf5 !== null
      ? `${snap.reviews.weightedScoreOutOf5.toFixed(2)} / 5 (${snap.reviews.totalReviews} reviews)`
      : '-';

  const subject = `The Morning Five — ${hotelName} (${snap.window.label})`;

  // Strictly aggregate executive KPIs — ZERO guest PII
  const html = `
  <div style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif; max-width: 620px; margin: 0 auto; background: #09090b; color: #f4f4f5; padding: 24px; border-radius: 12px; border: 1px solid #27272a;">
    <h2 style="margin: 0 0 4px 0; color: #f4f4f5; font-size: 20px;">The Morning Five — ${escapeHtml(hotelName)}</h2>
    <p style="margin: 0 0 20px 0; color: #a1a1aa; font-size: 13px;">${escapeHtml(snap.window.label)} · ${escapeHtml(snap.window.timezone)}</p>
    <table style="width: 100%; border-collapse: collapse; font-size: 14px;">
      <tr style="border-bottom: 1px solid #27272a;">
        <td style="padding: 10px 6px; color: #a1a1aa;">01 · Occupancy %</td>
        <td style="padding: 10px 6px; text-align: right; font-weight: 700; color: #fafafa;">${escapeHtml(occ)} <span style="color:#71717a;font-weight:400;">(${snap.current.roomsSold}/${snap.current.roomsAvailable})</span></td>
      </tr>
      <tr style="border-bottom: 1px solid #27272a;">
        <td style="padding: 10px 6px; color: #a1a1aa;">02 · ADR</td>
        <td style="padding: 10px 6px; text-align: right; font-weight: 700; color: #fafafa;">${escapeHtml(adr)}</td>
      </tr>
      <tr style="border-bottom: 1px solid #27272a;">
        <td style="padding: 10px 6px; color: #a1a1aa;">03 · RevPAR</td>
        <td style="padding: 10px 6px; text-align: right; font-weight: 700; color: #34d399;">${escapeHtml(revpar)}</td>
      </tr>
      <tr style="border-bottom: 1px solid #27272a;">
        <td style="padding: 10px 6px; color: #a1a1aa;">04 · GOP % (MTD)</td>
        <td style="padding: 10px 6px; text-align: right; font-weight: 700; color: #fafafa;">${escapeHtml(gop)}</td>
      </tr>
      <tr>
        <td style="padding: 10px 6px; color: #a1a1aa;">05 · Review Score</td>
        <td style="padding: 10px 6px; text-align: right; font-weight: 700; color: #fbbf24;">${escapeHtml(revScore)}</td>
      </tr>
    </table>
    <p style="margin: 20px 0 0 0; font-size: 11px; color: #71717a;">Read-only daily executive summary. No guest personal details included.</p>
  </div>`;

  const text = [
    `The Morning Five — ${hotelName} (${snap.window.label})`,
    `01 Occupancy %: ${occ} (${snap.current.roomsSold}/${snap.current.roomsAvailable})`,
    `02 ADR: ${adr}`,
    `03 RevPAR: ${revpar}`,
    `04 GOP % (MTD): ${gop}`,
    `05 Review Score: ${revScore}`,
  ].join('\n');

  return { subject, html, text };
}

export async function sendMorningFiveTestEmail(params: {
  hotelId: string;
  recipientEmail: string;
  preset?: MorningFivePeriodPreset;
  bearerToken?: string;
}): Promise<{ ok: boolean; error?: string }> {
  if (String(process.env.MORNING_FIVE_EMAIL_ENABLED || 'false').toLowerCase() !== 'true') {
    return {
      ok: false,
      error: 'Morning Five Executive Email is disabled on server (set MORNING_FIVE_EMAIL_ENABLED=true to enable).',
    };
  }
  if (!isValidEmailAddress(params.recipientEmail)) {
    return { ok: false, error: 'Valid recipient email address is required.' };
  }

  const datasets = await loadHotelMorningFiveDatasets(params.hotelId, params.bearerToken);
  const { snapshot } = await getOrComputeMorningFiveSnapshot({
    hotelId: params.hotelId,
    preset: params.preset || 'yesterday',
    bearerToken: params.bearerToken,
    includeFinancials: true,
    forceRecompute: false,
  });

  const { subject, html, text } = buildMorningFiveDigestEmailBody(datasets.hotel, snapshot);
  const res = await sendEmail({
    to: params.recipientEmail,
    subject,
    html,
    text,
    fromName: `${datasets.hotel.name || 'Hotel'} Executive Brief`,
  });

  return res.success ? { ok: true } : { ok: false, error: res.error || 'Email send failed.' };
}

export async function runMorningFiveNightlyCronSweep(params: {
  dryRun?: boolean;
  hotelIds?: string[];
}): Promise<{
  processedHotels: number;
  snapshotsGenerated: number;
  emailsSent: number;
  dryRun: boolean;
}> {
  const dryRun = Boolean(params.dryRun);
  const hotels = await listCollectionPaginated('hotels', undefined, 500).catch(() => []);
  const targetHotels =
    Array.isArray(params.hotelIds) && params.hotelIds.length > 0
      ? hotels.filter((h) => params.hotelIds!.includes(h.id))
      : hotels;

  const emailFeatureEnabled =
    String(process.env.MORNING_FIVE_EMAIL_ENABLED || 'false').toLowerCase() === 'true';

  let snapshotsGenerated = 0;
  let emailsSent = 0;

  for (const h of targetHotels) {
    try {
      const { businessDate } = resolveCurrentBusinessDate(h as Partial<Hotel>);
      const yest = shiftDateStr(businessDate, -1);

      const res = await getOrComputeMorningFiveSnapshot({
        hotelId: h.id,
        preset: 'yesterday',
        forceRecompute: false,
        actor: 'nightly_cron',
        includeFinancials: true,
      });
      snapshotsGenerated += 1;

      if (emailFeatureEnabled && !dryRun) {
        const emailCfg = await getMorningFiveEmailConfig(h.id).catch(() => null);
        if (
          emailCfg &&
          emailCfg.enabled &&
          emailCfg.recipients.length > 0 &&
          emailCfg.lastSentBusinessDate !== yest
        ) {
          const { subject, html, text } = buildMorningFiveDigestEmailBody(
            h as unknown as Hotel,
            res.snapshot
          );
          const sent = await sendEmail({
            to: emailCfg.recipients,
            subject,
            html,
            text,
            fromName: `${h.name || 'Hotel'} Executive Brief`,
          });
          if (sent.success) {
            emailsSent += emailCfg.recipients.length;
            await writeDoc(`hotels/${h.id}/morningFiveEmailConfig/default`, {
              ...emailCfg,
              lastSentBusinessDate: yest,
              lastSentAt: new Date().toISOString(),
            }).catch(() => {});
          }
        }
      }
    } catch {
      // Keep cron sweep resilient per hotel
    }
  }

  return {
    processedHotels: targetHotels.length,
    snapshotsGenerated,
    emailsSent,
    dryRun,
  };
}
