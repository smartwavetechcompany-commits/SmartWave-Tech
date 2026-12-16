/**
 * Express API Routes for the Read-Only "Morning Five" Analytics Module.
 * Enforces:
 *  - Verified Firebase Auth (`requireAuth`)
 *  - Strict Hotel Tenant Isolation (`callerBelongsToHotel` / SuperAdmin)
 *  - Fail-closed Granular Permissions (`view_morning_five`, `view_financial_kpis`,
 *    `manage_expense_data`, `manage_review_integrations`)
 *  - Server-side Financial Redaction when caller lacks `view_financial_kpis`
 *  - Timing-safe `CRON_SECRET` validation on `/api/morning-five/cron/run`
 */

import crypto from 'crypto';
import type express from 'express';
import {
  BoundedRateLimiter,
  callerBelongsToHotel,
  callerCan,
  callerHasAnyPermission,
  isSafeIdentifier,
  isSuperAdminCaller,
  isValidEmailAddress,
  sanitizeErrorForClient,
  type VerifiedCaller,
} from '../../utils/serverSecurity.ts';
import type { Permission } from '../../utils/permissions.ts';
import { fsReadDoc } from '../emailCustomization/server/firestoreRest.ts';
import type { ReviewPlatformId } from '../../types.ts';
import type { MorningFivePeriodPreset } from './morningFiveTypes.ts';
import {
  deleteExpenseEntry,
  deleteReviewCredentials,
  getMorningFiveEmailConfig,
  getOrComputeMorningFiveSnapshot,
  importExpenseEntriesBatch,
  runMorningFiveNightlyCronSweep,
  sanitizeReviewIntegrationConfig,
  saveMorningFiveEmailConfig,
  saveReviewIntegration,
  sendMorningFiveTestEmail,
  syncReviewPlatformOfficial,
  testReviewIntegrationConnection,
  upsertCompetitorBenchmark,
  upsertExpenseEntry,
  upsertManualReviewMetric,
} from './morningFiveServerService.ts';

export interface MorningFiveRoutesDeps {
  requireAuth: (
    req: express.Request,
    res: express.Response
  ) => Promise<(VerifiedCaller & { idToken?: string }) | null>;
}

const kpiReadLimiter = new BoundedRateLimiter(3000);
const kpiWriteLimiter = new BoundedRateLimiter(3000);

async function resolveCallerCustomRoles(
  caller: VerifiedCaller & { idToken?: string },
  hotelId: string
): Promise<any[]> {
  if (Array.isArray(caller.customRoles) && caller.customRoles.length > 0) {
    return caller.customRoles;
  }
  const customRoleId =
    typeof caller.profile?.customRoleId === 'string' ? caller.profile.customRoleId.trim() : '';
  if (customRoleId && isSafeIdentifier(customRoleId) && caller.idToken) {
    try {
      const roleDoc = await fsReadDoc(`hotels/${hotelId}/customRoles/${customRoleId}`, caller.idToken);
      if (roleDoc) {
        return [{ id: customRoleId, ...roleDoc }];
      }
    } catch {
      return [];
    }
  }
  return [];
}

function timingSafeSecretMatch(provided: string, expected: string): boolean {
  const a = Buffer.from(provided, 'utf8');
  const b = Buffer.from(expected, 'utf8');
  if (a.length !== b.length || a.length === 0) return false;
  return crypto.timingSafeEqual(a, b);
}

const VALID_PRESETS = new Set<MorningFivePeriodPreset>(['yesterday', 'today', 'last7', 'mtd', 'custom']);
const VALID_PLATFORMS = new Set<ReviewPlatformId>(['google', 'booking_com', 'expedia', 'tripadvisor']);

export function resolveAuthoritativeTenantCheck(params: {
  caller: VerifiedCaller;
  requestedHotelId: string;
  bodyHotelId?: unknown;
}): { ok: boolean; hotelId?: string; status?: number; error?: string } {
  const { caller, requestedHotelId, bodyHotelId } = params;
  const hotelId = String(requestedHotelId || '').trim();
  if (!hotelId || !isSafeIdentifier(hotelId) || hotelId === 'system') {
    return { ok: false, status: 400, error: 'Valid hotelId is required.' };
  }

  if (typeof bodyHotelId === 'string' && bodyHotelId.trim() && bodyHotelId.trim() !== hotelId) {
    return {
      ok: false,
      status: 403,
      error: 'Forbidden: Payload hotelId does not match authenticated hotel context.',
    };
  }

  if (!isSuperAdminCaller(caller)) {
    const authTenantHotelId = String(caller.profile?.hotelId || caller.profile?.hotel_id || '').trim();
    if (
      !authTenantHotelId ||
      !isSafeIdentifier(authTenantHotelId) ||
      authTenantHotelId !== hotelId ||
      !callerBelongsToHotel(caller, authTenantHotelId)
    ) {
      return { ok: false, status: 403, error: 'Forbidden: Cross-tenant hotel access denied.' };
    }
    return { ok: true, hotelId: authTenantHotelId };
  }

  return { ok: true, hotelId };
}

export function mountMorningFiveRoutes(app: express.Express, deps: MorningFiveRoutesDeps): void {
  const { requireAuth } = deps;

  async function requireHotelMorningFiveAuth(
    req: express.Request,
    res: express.Response,
    requiredPermissions: Permission[]
  ): Promise<{
    caller: VerifiedCaller & { idToken?: string };
    hotelId: string;
    customRoles: any[];
    canViewFinancials: boolean;
    canManageExpenses: boolean;
    canManageReviews: boolean;
  } | null> {
    const caller = await requireAuth(req, res);
    if (!caller) return null;

    const tenantCheck = resolveAuthoritativeTenantCheck({
      caller,
      requestedHotelId: String(req.params.hotelId || ''),
      bodyHotelId: req.body?.hotelId ?? req.body?.expectedHotelId,
    });
    if (!tenantCheck.ok || !tenantCheck.hotelId) {
      res.status(tenantCheck.status || 403).json({ ok: false, error: tenantCheck.error || 'Forbidden.' });
      return null;
    }
    const hotelId = tenantCheck.hotelId;

    const customRoles = await resolveCallerCustomRoles(caller, hotelId);
    const hasRequired = callerHasAnyPermission(caller, requiredPermissions, hotelId, customRoles);
    if (!hasRequired) {
      res.status(403).json({
        ok: false,
        error: 'Forbidden: You do not have Morning Five analytics permission for this action.',
      });
      return null;
    }

    const canViewFinancials = callerCan(caller, 'view_financial_kpis', hotelId, customRoles);
    const canManageExpenses = callerCan(caller, 'manage_expense_data', hotelId, customRoles);
    const canManageReviews = callerCan(caller, 'manage_review_integrations', hotelId, customRoles);

    return {
      caller,
      hotelId,
      customRoles,
      canViewFinancials,
      canManageExpenses,
      canManageReviews,
    };
  }

  // 1. Read-only Morning Five KPI Snapshot (yesterday/today/last7/mtd/custom)
  app.get('/api/morning-five/:hotelId', async (req, res) => {
    try {
      const ctx = await requireHotelMorningFiveAuth(req, res, ['view_morning_five']);
      if (!ctx) return;

      const rate = kpiReadLimiter.check(`m5:read:${ctx.caller.uid}`, 90, 60_000);
      if (!rate.allowed) {
        return res.status(429).json({ ok: false, error: 'Rate limit exceeded. Please wait a moment.' });
      }

      const rawPreset = String(req.query.preset || 'yesterday').trim() as MorningFivePeriodPreset;
      const preset: MorningFivePeriodPreset = VALID_PRESETS.has(rawPreset) ? rawPreset : 'yesterday';
      const startDate =
        typeof req.query.startDate === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(req.query.startDate.trim())
          ? req.query.startDate.trim()
          : undefined;
      const endDate =
        typeof req.query.endDate === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(req.query.endDate.trim())
          ? req.query.endDate.trim()
          : undefined;

      const data = await getOrComputeMorningFiveSnapshot({
        hotelId: ctx.hotelId,
        preset,
        startDate,
        endDate,
        forceRecompute: false,
        actor: ctx.caller.email || ctx.caller.uid,
        bearerToken: ctx.caller.idToken,
        includeFinancials: ctx.canViewFinancials,
      });

      const emailConfig = ctx.canViewFinancials
        ? await getMorningFiveEmailConfig(ctx.hotelId, ctx.caller.idToken).catch(() => null)
        : null;

      return res.json({
        ok: true,
        permissions: {
          canViewFinancials: ctx.canViewFinancials,
          canManageExpenses: ctx.canManageExpenses,
          canManageReviews: ctx.canManageReviews,
        },
        snapshot: data.snapshot,
        expenseEntries: data.expenseEntries,
        reviewMetrics: data.reviewMetrics,
        reviewIntegrations: data.reviewIntegrations,
        competitorBenchmarks: data.competitorBenchmarks,
        emailConfig,
      });
    } catch (err) {
      return res
        .status(500)
        .json({ ok: false, error: sanitizeErrorForClient(err, 'Failed to load Morning Five analytics.') });
    }
  });

  // 2. Manual Snapshot Recompute (with actor/timestamp audit trail)
  app.post('/api/morning-five/:hotelId/recompute', async (req, res) => {
    try {
      const ctx = await requireHotelMorningFiveAuth(req, res, ['view_morning_five']);
      if (!ctx) return;

      if (!ctx.canViewFinancials) {
        return res.status(403).json({
          ok: false,
          error: 'Forbidden: Snapshot recomputation requires view_financial_kpis permission.',
        });
      }

      const rate = kpiWriteLimiter.check(`m5:recompute:${ctx.caller.uid}`, 15, 60_000);
      if (!rate.allowed) {
        return res.status(429).json({ ok: false, error: 'Too many recompute requests. Please wait.' });
      }

      const rawPreset = String(req.body?.preset || 'yesterday').trim() as MorningFivePeriodPreset;
      const preset: MorningFivePeriodPreset = VALID_PRESETS.has(rawPreset) ? rawPreset : 'yesterday';
      const startDate =
        typeof req.body?.startDate === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(req.body.startDate.trim())
          ? req.body.startDate.trim()
          : undefined;
      const endDate =
        typeof req.body?.endDate === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(req.body.endDate.trim())
          ? req.body.endDate.trim()
          : undefined;

      const data = await getOrComputeMorningFiveSnapshot({
        hotelId: ctx.hotelId,
        preset,
        startDate,
        endDate,
        forceRecompute: true,
        actor: ctx.caller.email || ctx.caller.uid,
        bearerToken: ctx.caller.idToken,
        includeFinancials: true,
      });

      return res.json({
        ok: true,
        snapshot: data.snapshot,
        expenseEntries: data.expenseEntries,
        reviewMetrics: data.reviewMetrics,
        reviewIntegrations: data.reviewIntegrations,
        competitorBenchmarks: data.competitorBenchmarks,
      });
    } catch (err) {
      return res
        .status(500)
        .json({ ok: false, error: sanitizeErrorForClient(err, 'Failed to recompute Morning Five snapshot.') });
    }
  });

  // 3. Operating Expense CRUD (MTD GOP %)
  app.post('/api/morning-five/:hotelId/expenses', async (req, res) => {
    try {
      const ctx = await requireHotelMorningFiveAuth(req, res, ['manage_expense_data']);
      if (!ctx) return;

      const result = await upsertExpenseEntry({
        hotelId: ctx.hotelId,
        entry: req.body || {},
        actor: ctx.caller.email || ctx.caller.uid,
        bearerToken: ctx.caller.idToken,
      });

      if (!result.ok) {
        return res.status(400).json({ ok: false, error: result.error || 'Invalid expense entry.' });
      }
      return res.json({ ok: true, entry: result.entry });
    } catch (err) {
      return res
        .status(500)
        .json({ ok: false, error: sanitizeErrorForClient(err, 'Failed to save expense entry.') });
    }
  });

  app.post('/api/morning-five/:hotelId/expenses/import', async (req, res) => {
    try {
      const ctx = await requireHotelMorningFiveAuth(req, res, ['manage_expense_data']);
      if (!ctx) return;

      const rows = Array.isArray(req.body?.rows) ? req.body.rows : [];
      const result = await importExpenseEntriesBatch({
        hotelId: ctx.hotelId,
        rows,
        actor: ctx.caller.email || ctx.caller.uid,
        bearerToken: ctx.caller.idToken,
      });

      if (!result.ok) {
        return res.status(400).json({ ok: false, ...result });
      }
      return res.json({ ok: true, importedCount: result.importedCount, errors: result.errors });
    } catch (err) {
      return res
        .status(500)
        .json({ ok: false, error: sanitizeErrorForClient(err, 'Failed to import expense entries.') });
    }
  });

  app.delete('/api/morning-five/:hotelId/expenses/:entryId', async (req, res) => {
    try {
      const ctx = await requireHotelMorningFiveAuth(req, res, ['manage_expense_data']);
      if (!ctx) return;

      const entryId = String(req.params.entryId || '').trim();
      const result = await deleteExpenseEntry({
        hotelId: ctx.hotelId,
        entryId,
        bearerToken: ctx.caller.idToken,
      });

      if (!result.ok) {
        return res.status(400).json({ ok: false, error: result.error || 'Failed to delete expense entry.' });
      }
      return res.json({ ok: true });
    } catch (err) {
      return res
        .status(500)
        .json({ ok: false, error: sanitizeErrorForClient(err, 'Failed to delete expense entry.') });
    }
  });

  // 4. Review Metrics & Official API Integrations (K4 — Zero scraping, aggregate scores only)
  app.post('/api/morning-five/:hotelId/reviews/manual', async (req, res) => {
    try {
      const ctx = await requireHotelMorningFiveAuth(req, res, ['manage_review_integrations']);
      if (!ctx) return;

      const platform = String(req.body?.platform || '').trim() as ReviewPlatformId;
      if (!VALID_PLATFORMS.has(platform)) {
        return res.status(400).json({ ok: false, error: 'Unsupported review platform.' });
      }

      const result = await upsertManualReviewMetric({
        hotelId: ctx.hotelId,
        platform,
        ratingRaw: Number(req.body?.ratingRaw),
        scaleMax: Number(req.body?.scaleMax) === 10 ? 10 : 5,
        reviewCount: Number(req.body?.reviewCount),
        previousRatingRaw:
          req.body?.previousRatingRaw !== undefined && req.body?.previousRatingRaw !== ''
            ? Number(req.body.previousRatingRaw)
            : undefined,
        actor: ctx.caller.email || ctx.caller.uid,
        bearerToken: ctx.caller.idToken,
      });

      if (!result.ok) {
        return res.status(400).json({ ok: false, error: result.error || 'Invalid review score.' });
      }
      return res.json({ ok: true, metric: result.metric });
    } catch (err) {
      return res
        .status(500)
        .json({ ok: false, error: sanitizeErrorForClient(err, 'Failed to save review score.') });
    }
  });

  app.post('/api/morning-five/:hotelId/reviews/integration', async (req, res) => {
    try {
      const ctx = await requireHotelMorningFiveAuth(req, res, ['manage_review_integrations']);
      if (!ctx) return;

      const rate = kpiWriteLimiter.check(`m5:revint:${ctx.caller.uid}`, 20, 60_000);
      if (!rate.allowed) {
        return res.status(429).json({ ok: false, error: 'Too many credential updates. Please wait.' });
      }

      const platform = String(req.body?.platform || '').trim() as ReviewPlatformId;
      if (!VALID_PLATFORMS.has(platform)) {
        return res.status(400).json({ ok: false, error: 'Unsupported review platform.' });
      }

      const result = await saveReviewIntegration({
        hotelId: ctx.hotelId,
        platform,
        enabled: Boolean(req.body?.enabled),
        externalPropertyId: req.body?.externalPropertyId,
        placeOrPropertyId: req.body?.placeOrPropertyId,
        apiKey: typeof req.body?.apiKey === 'string' ? req.body.apiKey : undefined,
        actor: ctx.caller.email || ctx.caller.uid,
        bearerToken: ctx.caller.idToken,
      });

      if (!result.ok) {
        return res
          .status(result.status || 400)
          .json({ ok: false, error: result.error || 'Failed to save integration config.' });
      }
      return res.json({ ok: true, config: sanitizeReviewIntegrationConfig(result.config) });
    } catch (err) {
      return res
        .status(500)
        .json({ ok: false, error: sanitizeErrorForClient(err, 'Failed to save review integration settings.') });
    }
  });

  app.post('/api/morning-five/:hotelId/reviews/test', async (req, res) => {
    try {
      const ctx = await requireHotelMorningFiveAuth(req, res, ['manage_review_integrations']);
      if (!ctx) return;

      const rate = kpiWriteLimiter.check(`m5:revtest:${ctx.caller.uid}`, 15, 60_000);
      if (!rate.allowed) {
        return res.status(429).json({ ok: false, error: 'Too many test requests. Please wait.' });
      }

      const platform = String(req.body?.platform || '').trim() as ReviewPlatformId;
      if (!VALID_PLATFORMS.has(platform)) {
        return res.status(400).json({ ok: false, error: 'Unsupported review platform.' });
      }

      const result = await testReviewIntegrationConnection({
        hotelId: ctx.hotelId,
        platform,
        placeOrPropertyIdOverride:
          typeof req.body?.externalPropertyId === 'string'
            ? req.body.externalPropertyId
            : typeof req.body?.placeOrPropertyId === 'string'
              ? req.body.placeOrPropertyId
              : undefined,
        apiKeyOverride: typeof req.body?.apiKey === 'string' ? req.body.apiKey : undefined,
        actor: ctx.caller.email || ctx.caller.uid,
        bearerToken: ctx.caller.idToken,
      });

      if (!result.ok) {
        return res
          .status(result.status || 400)
          .json({ ok: false, error: result.error || 'Connection test failed.' });
      }
      return res.json({ ok: true, details: result.details });
    } catch (err) {
      return res
        .status(500)
        .json({ ok: false, error: sanitizeErrorForClient(err, 'Failed to test API connection.') });
    }
  });

  app.post('/api/morning-five/:hotelId/reviews/sync', async (req, res) => {
    try {
      const ctx = await requireHotelMorningFiveAuth(req, res, ['manage_review_integrations']);
      if (!ctx) return;

      const rate = kpiWriteLimiter.check(`m5:reviewsync:${ctx.caller.uid}`, 10, 60_000);
      if (!rate.allowed) {
        return res.status(429).json({ ok: false, error: 'Too many sync requests. Please wait.' });
      }

      const platform = String(req.body?.platform || '').trim() as ReviewPlatformId;
      if (!VALID_PLATFORMS.has(platform)) {
        return res.status(400).json({ ok: false, error: 'Unsupported review platform.' });
      }

      const result = await syncReviewPlatformOfficial({
        hotelId: ctx.hotelId,
        platform,
        placeOrPropertyIdOverride:
          typeof req.body?.externalPropertyId === 'string'
            ? req.body.externalPropertyId
            : typeof req.body?.placeOrPropertyId === 'string'
              ? req.body.placeOrPropertyId
              : undefined,
        apiKeyOverride: typeof req.body?.apiKey === 'string' ? req.body.apiKey : undefined,
        actor: ctx.caller.email || ctx.caller.uid,
        bearerToken: ctx.caller.idToken,
      });

      if (!result.ok) {
        return res
          .status(result.status || 400)
          .json({ ok: false, error: result.error || 'Review sync failed.' });
      }
      return res.json({
        ok: true,
        metric: result.metric,
        config: sanitizeReviewIntegrationConfig(result.config),
      });
    } catch (err) {
      return res
        .status(500)
        .json({ ok: false, error: sanitizeErrorForClient(err, 'Failed to sync reviews from official API.') });
    }
  });

  app.delete('/api/morning-five/:hotelId/reviews/credentials/:platform', async (req, res) => {
    try {
      const ctx = await requireHotelMorningFiveAuth(req, res, ['manage_review_integrations']);
      if (!ctx) return;

      const platform = String(req.params.platform || '').trim() as ReviewPlatformId;
      if (!VALID_PLATFORMS.has(platform)) {
        return res.status(400).json({ ok: false, error: 'Unsupported review platform.' });
      }

      const result = await deleteReviewCredentials({
        hotelId: ctx.hotelId,
        platform,
        actor: ctx.caller.email || ctx.caller.uid,
        bearerToken: ctx.caller.idToken,
      });

      if (!result.ok) {
        return res
          .status(result.status || 400)
          .json({ ok: false, error: result.error || 'Failed to remove credentials.' });
      }
      return res.json({ ok: true, config: sanitizeReviewIntegrationConfig(result.config) });
    } catch (err) {
      return res
        .status(500)
        .json({ ok: false, error: sanitizeErrorForClient(err, 'Failed to remove stored API credentials.') });
    }
  });

  // 5. Competitor Benchmarks (MPI, ARI, RGI — optional)
  app.post('/api/morning-five/:hotelId/benchmarks', async (req, res) => {
    try {
      const ctx = await requireHotelMorningFiveAuth(req, res, [
        'manage_expense_data',
        'view_financial_kpis',
      ]);
      if (!ctx) return;

      const result = await upsertCompetitorBenchmark({
        hotelId: ctx.hotelId,
        periodDate: req.body?.periodDate,
        compSetName: req.body?.compSetName,
        compOccupancyPct: req.body?.compOccupancyPct,
        compAdr: req.body?.compAdr,
        compRevpar: req.body?.compRevpar,
        actor: ctx.caller.email || ctx.caller.uid,
        bearerToken: ctx.caller.idToken,
      });

      if (!result.ok) {
        return res.status(400).json({ ok: false, error: result.error || 'Invalid competitor benchmark.' });
      }
      return res.json({ ok: true, benchmark: result.benchmark });
    } catch (err) {
      return res
        .status(500)
        .json({ ok: false, error: sanitizeErrorForClient(err, 'Failed to save competitor benchmark.') });
    }
  });

  // 6. Optional Executive Morning Five Email Digest Config & Test Send (K5)
  app.post('/api/morning-five/:hotelId/email/config', async (req, res) => {
    try {
      const ctx = await requireHotelMorningFiveAuth(req, res, ['view_financial_kpis']);
      if (!ctx) return;

      const result = await saveMorningFiveEmailConfig({
        hotelId: ctx.hotelId,
        enabled: Boolean(req.body?.enabled),
        recipients: Array.isArray(req.body?.recipients) ? req.body.recipients : [],
        sendHourLocal: req.body?.sendHourLocal,
        actor: ctx.caller.email || ctx.caller.uid,
        bearerToken: ctx.caller.idToken,
      });

      if (!result.ok) {
        return res.status(400).json({ ok: false, error: result.error || 'Invalid email configuration.' });
      }
      return res.json({ ok: true, config: result.config });
    } catch (err) {
      return res
        .status(500)
        .json({ ok: false, error: sanitizeErrorForClient(err, 'Failed to save Morning Five email settings.') });
    }
  });

  app.post('/api/morning-five/:hotelId/email/send-test', async (req, res) => {
    try {
      const ctx = await requireHotelMorningFiveAuth(req, res, ['view_financial_kpis']);
      if (!ctx) return;

      const rate = kpiWriteLimiter.check(`m5:testemail:${ctx.caller.uid}`, 5, 60_000);
      if (!rate.allowed) {
        return res.status(429).json({ ok: false, error: 'Too many test email requests. Please wait.' });
      }

      const recipientEmail = String(req.body?.recipientEmail || ctx.caller.email || '').trim();
      if (!isValidEmailAddress(recipientEmail)) {
        return res.status(400).json({ ok: false, error: 'Valid recipient email is required.' });
      }

      const result = await sendMorningFiveTestEmail({
        hotelId: ctx.hotelId,
        recipientEmail,
        preset: VALID_PRESETS.has(req.body?.preset) ? req.body.preset : 'yesterday',
        bearerToken: ctx.caller.idToken,
      });

      if (!result.ok) {
        return res
          .status(result.status || 502)
          .json({ ok: false, error: result.error || 'Test email delivery failed.' });
      }
      return res.json({ ok: true });
    } catch (err) {
      return res
        .status(500)
        .json({ ok: false, error: sanitizeErrorForClient(err, 'Failed to send test Morning Five email.') });
    }
  });

  // 7. Scheduled Nightly Snapshot & Gated Executive Brief Cron Endpoint
  app.post('/api/morning-five/cron/run', async (req, res) => {
    try {
      const configuredSecret =
        typeof process.env.CRON_SECRET === 'string' ? process.env.CRON_SECRET.trim() : '';
      if (!configuredSecret) {
        return res.status(503).json({
          ok: false,
          error: 'Morning Five cron runner requires CRON_SECRET to be configured.',
        });
      }

      const authHeader = String(req.headers.authorization || '');
      const provided = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : '';
      if (!timingSafeSecretMatch(provided, configuredSecret)) {
        return res.status(401).json({ ok: false, error: 'Unauthorized cron request.' });
      }

      const dryRun = req.body?.dryRun === true;
      const hotelIds = Array.isArray(req.body?.hotelIds)
        ? req.body.hotelIds.filter((id: any) => typeof id === 'string' && isSafeIdentifier(id))
        : undefined;

      const summary = await runMorningFiveNightlyCronSweep({ dryRun, hotelIds });
      return res.json({ ok: true, ...summary });
    } catch (err) {
      return res
        .status(500)
        .json({ ok: false, error: sanitizeErrorForClient(err, 'Morning Five cron sweep failed.') });
    }
  });
}
