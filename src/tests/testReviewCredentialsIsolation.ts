import assert from 'node:assert/strict';
import {
  decryptTenantApiKey,
  encryptTenantApiKey,
  maskApiKey,
  validateApiKeyInput,
} from '../modules/morningFive/reviewCredentialsCrypto.ts';
import {
  deleteReviewCredentials,
  sanitizeReviewIntegrationConfig,
  saveReviewIntegration,
  syncReviewPlatformOfficial,
  testReviewIntegrationConnection,
  upsertManualReviewMetric,
  type ReviewIntegrationOpsStorage,
} from '../modules/morningFive/morningFiveServerService.ts';
import { resolveAuthoritativeTenantCheck } from '../modules/morningFive/morningFiveRoutes.ts';

interface TestResult {
  name: string;
  passed: boolean;
  error?: string;
}

const results: TestResult[] = [];

async function check(name: string, fn: () => Promise<void> | void) {
  try {
    await fn();
    results.push({ name, passed: true });
    console.log(`PASS: ${name}`);
  } catch (err: any) {
    const msg = err?.message || String(err);
    results.push({ name, passed: false, error: msg });
    console.error(`FAIL: ${name}\n  -> ${msg}`);
  }
}

function createMemoryTenantStorage(): {
  docs: Map<string, Record<string, any>>;
  fetchCalls: Array<{ url: string; apiKey: string | null; fieldMask: string | null }>;
  adapter: ReviewIntegrationOpsStorage;
} {
  const docs = new Map<string, Record<string, any>>();
  docs.set('hotels/hotel_alpha', { id: 'hotel_alpha', name: 'Hotel Alpha' });
  docs.set('hotels/hotel_beta', { id: 'hotel_beta', name: 'Hotel Beta' });

  const fetchCalls: Array<{ url: string; apiKey: string | null; fieldMask: string | null }> = [];

  const adapter: ReviewIntegrationOpsStorage = {
    readDoc: async (docPath) => {
      const val = docs.get(docPath);
      if (!val) return null;
      return { ...val, id: docPath.split('/').pop() || val.id || '' };
    },
    writeDoc: async (docPath, data) => {
      const clean: Record<string, any> = {};
      for (const [k, v] of Object.entries(data)) {
        if (v !== undefined) clean[k] = v;
      }
      docs.set(docPath, clean);
      return { ok: true };
    },
    deleteDocPath: async (docPath) => {
      docs.delete(docPath);
      return { ok: true };
    },
    fetchFn: (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const headers = new Headers(init?.headers || {});
      const apiKey = headers.get('X-Goog-Api-Key');
      const fieldMask = headers.get('X-Goog-FieldMask');
      fetchCalls.push({ url, apiKey, fieldMask });

      if (url.includes('ChIJ_ALPHA_PLACE_001') && apiKey === 'AIzaSyAlphaSecretKey1111111111') {
        return new Response(
          JSON.stringify({ id: 'ChIJ_ALPHA_PLACE_001', rating: 4.72, userRatingCount: 184 }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      if (url.includes('ChIJ_ALPHA_PLACE_001') && apiKey === 'AIzaSyAlphaRotatedKey222222222') {
        return new Response(
          JSON.stringify({ id: 'ChIJ_ALPHA_PLACE_001', rating: 4.81, userRatingCount: 190 }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      if (url.includes('ChIJ_BETA_PLACE_002') && apiKey === 'AIzaSyBetaSecretKey99999999999') {
        return new Response(
          JSON.stringify({ id: 'ChIJ_BETA_PLACE_002', rating: 4.25, userRatingCount: 62 }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      return new Response(
        JSON.stringify({ error: { message: 'API key or Place ID mismatch for tenant.' } }),
        { status: 403, headers: { 'Content-Type': 'application/json' } }
      );
    }) as typeof fetch,
  };

  return { docs, fetchCalls, adapter };
}

async function run() {
  // 1. Encryption at rest + AAD tenant binding + masking validation
  await check('RC-1: AES-256-GCM encryption binds ciphertext strictly to hotelId + platform and masks keys', () => {
    const keyAlpha = 'AIzaSyAlphaSecretKey1111111111';
    const envAlpha = encryptTenantApiKey({
      plaintextKey: keyAlpha,
      hotelId: 'hotel_alpha',
      platform: 'google',
      actor: 'admin@alpha.com',
    });

    assert.equal(envAlpha.alg, 'aes-256-gcm');
    assert.notEqual(envAlpha.ciphertext, keyAlpha);
    assert.equal(envAlpha.maskedApiKey, maskApiKey(keyAlpha));
    assert.equal(envAlpha.maskedApiKey.includes(keyAlpha), false);

    // Valid decrypt for hotel_alpha
    assert.equal(
      decryptTenantApiKey({ envelope: envAlpha, hotelId: 'hotel_alpha', platform: 'google' }),
      keyAlpha
    );

    // Cross-tenant decrypt fails
    assert.throws(() =>
      decryptTenantApiKey({ envelope: envAlpha, hotelId: 'hotel_beta', platform: 'google' })
    );

    // Tampered envelope hotelId still fails AES-GCM AAD tag check
    const tampered = { ...envAlpha, hotelId: 'hotel_beta' };
    assert.throws(() =>
      decryptTenantApiKey({ envelope: tampered, hotelId: 'hotel_beta', platform: 'google' })
    );

    // Rejects masked strings being submitted as raw API keys
    const maskedReject = validateApiKeyInput(envAlpha.maskedApiKey);
    assert.equal(maskedReject.ok, false);
  });

  // 2. Multi-tenant credential storage, isolation, and NO global GOOGLE_PLACES_API_KEY fallback
  await check('RC-2: Hotel A & Hotel B store independent encrypted keys and never use global GOOGLE_PLACES_API_KEY', async () => {
    const prevGlobal = process.env.GOOGLE_PLACES_API_KEY;
    process.env.GOOGLE_PLACES_API_KEY = 'AIzaSyGlobalForbiddenFallbackKey000';
    try {
      const { docs, fetchCalls, adapter } = createMemoryTenantStorage();

      // Hotel A saves credentials & syncs
      const syncA = await syncReviewPlatformOfficial(
        {
          hotelId: 'hotel_alpha',
          platform: 'google',
          placeOrPropertyIdOverride: 'ChIJ_ALPHA_PLACE_001',
          apiKeyOverride: 'AIzaSyAlphaSecretKey1111111111',
          actor: 'admin@alpha.com',
        },
        adapter
      );
      assert.equal(syncA.ok, true);
      assert.equal(syncA.metric?.ratingRaw, 4.72);
      assert.equal(syncA.metric?.reviewCount, 184);
      assert.equal(syncA.config?.hasApiKey, true);
      assert.equal(syncA.config?.maskedApiKey, 'AIza••••••••1111');
      assert.equal(JSON.stringify(syncA).includes('AIzaSyAlphaSecretKey1111111111'), false);

      // Hotel B saves different credentials & syncs
      const syncB = await syncReviewPlatformOfficial(
        {
          hotelId: 'hotel_beta',
          platform: 'google',
          placeOrPropertyIdOverride: 'ChIJ_BETA_PLACE_002',
          apiKeyOverride: 'AIzaSyBetaSecretKey99999999999',
          actor: 'admin@beta.com',
        },
        adapter
      );
      assert.equal(syncB.ok, true);
      assert.equal(syncB.metric?.ratingRaw, 4.25);
      assert.equal(syncB.metric?.reviewCount, 62);
      assert.equal(syncB.config?.maskedApiKey, 'AIza••••••••9999');

      // Verify Google Places API (New) requests used exact FieldMask and per-hotel keys
      assert.equal(fetchCalls.length, 2);
      assert.equal(fetchCalls[0].url, 'https://places.googleapis.com/v1/places/ChIJ_ALPHA_PLACE_001');
      assert.equal(fetchCalls[0].apiKey, 'AIzaSyAlphaSecretKey1111111111');
      assert.equal(fetchCalls[0].fieldMask, 'id,rating,userRatingCount');
      assert.equal(fetchCalls[1].url, 'https://places.googleapis.com/v1/places/ChIJ_BETA_PLACE_002');
      assert.equal(fetchCalls[1].apiKey, 'AIzaSyBetaSecretKey99999999999');
      assert.equal(fetchCalls[1].fieldMask, 'id,rating,userRatingCount');

      // Hotel with NO credentials MUST fail cleanly instead of falling back to process.env.GOOGLE_PLACES_API_KEY
      docs.set('hotels/hotel_gamma', { id: 'hotel_gamma', name: 'Hotel Gamma' });
      const syncGamma = await syncReviewPlatformOfficial(
        {
          hotelId: 'hotel_gamma',
          platform: 'google',
          placeOrPropertyIdOverride: 'ChIJ_ALPHA_PLACE_001',
          actor: 'admin@gamma.com',
        },
        adapter
      );
      assert.equal(syncGamma.ok, false);
      assert.equal(syncGamma.status, 400);

      // Ensure raw key never appears in public reviewIntegrations docs
      const pubAlpha = docs.get('hotels/hotel_alpha/reviewIntegrations/google');
      assert.ok(pubAlpha);
      assert.equal(JSON.stringify(pubAlpha).includes('AIzaSyAlphaSecretKey1111111111'), false);
      assert.equal(JSON.stringify(pubAlpha).includes('ciphertext'), false);
    } finally {
      if (prevGlobal === undefined) delete process.env.GOOGLE_PLACES_API_KEY;
      else process.env.GOOGLE_PLACES_API_KEY = prevGlobal;
    }
  });

  // 3. Test connection, replace key, Save ID Only preserving existing key, and credential removal isolation
  await check('RC-3: Test connection, key rotation, Save ID Only preservation, and deletion isolate Hotel A from Hotel B', async () => {
    const { docs, adapter } = createMemoryTenantStorage();

    // Setup Hotel A and Hotel B
    await saveReviewIntegration(
      {
        hotelId: 'hotel_alpha',
        platform: 'google',
        enabled: true,
        externalPropertyId: 'ChIJ_ALPHA_PLACE_001',
        apiKey: 'AIzaSyAlphaSecretKey1111111111',
        actor: 'admin@alpha.com',
      },
      adapter
    );
    await saveReviewIntegration(
      {
        hotelId: 'hotel_beta',
        platform: 'google',
        enabled: true,
        externalPropertyId: 'ChIJ_BETA_PLACE_002',
        apiKey: 'AIzaSyBetaSecretKey99999999999',
        actor: 'admin@beta.com',
      },
      adapter
    );

    // Save ID Only without re-entering key preserves encrypted key
    const saveIdOnly = await saveReviewIntegration(
      {
        hotelId: 'hotel_alpha',
        platform: 'google',
        enabled: true,
        externalPropertyId: 'ChIJ_ALPHA_PLACE_001',
        actor: 'admin@alpha.com',
      },
      adapter
    );
    assert.equal(saveIdOnly.ok, true);
    assert.equal(saveIdOnly.config?.hasApiKey, true);
    assert.equal(saveIdOnly.config?.maskedApiKey, 'AIza••••••••1111');

    // Test connection with saved key
    const testRes = await testReviewIntegrationConnection(
      {
        hotelId: 'hotel_alpha',
        platform: 'google',
        actor: 'admin@alpha.com',
      },
      adapter
    );
    assert.equal(testRes.ok, true);
    assert.equal(testRes.details?.rating, 4.72);

    // Replace key for Hotel A only
    const rotateRes = await syncReviewPlatformOfficial(
      {
        hotelId: 'hotel_alpha',
        platform: 'google',
        apiKeyOverride: 'AIzaSyAlphaRotatedKey222222222',
        actor: 'admin@alpha.com',
      },
      adapter
    );
    assert.equal(rotateRes.ok, true);
    assert.equal(rotateRes.metric?.ratingRaw, 4.81);
    assert.equal(rotateRes.config?.maskedApiKey, 'AIza••••••••2222');

    // Remove Hotel A credentials
    const delA = await deleteReviewCredentials(
      {
        hotelId: 'hotel_alpha',
        platform: 'google',
        actor: 'admin@alpha.com',
      },
      adapter
    );
    assert.equal(delA.ok, true);
    assert.equal(delA.config?.hasApiKey, false);
    assert.equal(delA.config?.maskedApiKey, undefined);
    assert.equal(docs.has('hotels/hotel_alpha/reviewIntegrationSecrets/google'), false);

    // Verify Hotel B still intact and syncable
    const syncB = await syncReviewPlatformOfficial(
      {
        hotelId: 'hotel_beta',
        platform: 'google',
        actor: 'admin@beta.com',
      },
      adapter
    );
    assert.equal(syncB.ok, true);
    assert.equal(syncB.metric?.ratingRaw, 4.25);
  });

  // 4. Backend route tenant enforcement & sanitizer
  await check('RC-4: Backend tenant guard rejects cross-hotel requests and mismatched body hotelId', () => {
    const hotelAAdmin = {
      uid: 'u_alpha',
      email: 'admin@alpha.com',
      profile: { role: 'hotelAdmin', hotelId: 'hotel_alpha', status: 'active' },
    };

    // Hotel A accessing Hotel A succeeds
    const okSelf = resolveAuthoritativeTenantCheck({
      caller: hotelAAdmin,
      requestedHotelId: 'hotel_alpha',
      bodyHotelId: 'hotel_alpha',
    });
    assert.equal(okSelf.ok, true);

    // Hotel A trying to configure Hotel B fails closed
    const denyCross = resolveAuthoritativeTenantCheck({
      caller: hotelAAdmin,
      requestedHotelId: 'hotel_beta',
    });
    assert.equal(denyCross.ok, false);
    if (!denyCross.ok) assert.equal(denyCross.status, 403);

    // Mismatched body hotelId vs URL hotelId rejected even for SuperAdmin (prevents credential mixing)
    const superAdmin = {
      uid: 'u_sa',
      email: 'admin@tyyltech.com',
      profile: { role: 'superAdmin', status: 'active' },
    };
    const denyMismatch = resolveAuthoritativeTenantCheck({
      caller: superAdmin,
      requestedHotelId: 'hotel_beta',
      bodyHotelId: 'hotel_alpha',
    });
    assert.equal(denyMismatch.ok, false);
    if (!denyMismatch.ok) assert.equal(denyMismatch.status, 403);

    // Sanitizer strips any unexpected secret fields from reviewIntegrations
    const sanitized = sanitizeReviewIntegrationConfig({
      id: 'google',
      hotelId: 'hotel_alpha',
      platform: 'google',
      enabled: true,
      hasApiKey: true,
      maskedApiKey: 'AIza••••••••1111',
      apiKey: 'SHOULD_BE_STRIPPED',
      ciphertext: 'SHOULD_BE_STRIPPED',
    });
    assert.ok(sanitized);
    assert.equal('apiKey' in (sanitized as any), false);
    assert.equal('ciphertext' in (sanitized as any), false);
  });

  // 5. Manual aggregate entry sanity check
  await check('RC-5: Manual Aggregate Entry function remains intact', async () => {
    assert.equal(typeof upsertManualReviewMetric, 'function');
  });

  const failed = results.filter((r) => !r.passed);
  console.log(`\nReview Credentials Isolation Summary: ${results.length - failed.length} passed, ${failed.length} failed.`);
  if (failed.length > 0) process.exit(1);
}

run().catch((err) => {
  console.error(err);
  process.exit(1);
});
