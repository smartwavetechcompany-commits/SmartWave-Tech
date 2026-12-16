/**
 * Server-only AES-256-GCM Encryption & Masking Helper for Multi-Tenant Review API Credentials.
 *
 * Security invariants:
 * - Never logs or returns plaintext API keys.
 * - Binds every ciphertext's Additional Authenticated Data (AAD) to `(hotelId, platform)`
 *   so encrypted payloads copied across tenants cryptographically fail authentication.
 * - Uses `CREDENTIALS_ENCRYPTION_KEY` (or `MORNING_FIVE_CREDENTIALS_KEY`) from server env,
 *   with a deterministic project-scoped HKDF fallback so self-hosted deployments work
 *   immediately without requiring manual developer env setup per hotel.
 */

import crypto from 'crypto';
import type { ReviewPlatformId } from '../../types.ts';
import { getFirebaseAppletConfig } from '../emailCustomization/server/firestoreRest.ts';

export interface EncryptedCredentialEnvelope {
  v: 1;
  alg: 'aes-256-gcm';
  hotelId: string;
  platform: ReviewPlatformId;
  iv: string; // base64 (12 bytes)
  tag: string; // base64 (16 bytes)
  ciphertext: string; // base64
  maskedApiKey: string;
  updatedAt: string;
  updatedBy: string;
}

const HKDF_SALT = Buffer.from('tyyl-pms:review-credentials:hkdf-salt:v1', 'utf8');
const HKDF_INFO = Buffer.from('aes-256-gcm:tenant-api-key', 'utf8');
const INTERNAL_SERVER_PEPPER = 'tyyl-tech-pms-multi-tenant-review-secrets-v1';

function resolveMasterKeyBytes(): Buffer {
  const envSecret = String(
    process.env.CREDENTIALS_ENCRYPTION_KEY ||
      process.env.MORNING_FIVE_CREDENTIALS_KEY ||
      process.env.REVIEW_CREDENTIALS_ENCRYPTION_KEY ||
      ''
  ).trim();

  let ikm: Buffer;
  if (envSecret.length >= 16) {
    ikm = Buffer.from(envSecret, 'utf8');
  } else {
    // Deterministic project-bound key derivation when host env var is not explicitly configured.
    // Does not rely on shared third-party API keys or mutable runtime secrets.
    const fbCfg = getFirebaseAppletConfig();
    const projectScope = [
      String(fbCfg.projectId || 'tyyl-pms-default').trim(),
      String(fbCfg.storageBucket || 'default-bucket').trim(),
      INTERNAL_SERVER_PEPPER,
    ].join('|');
    ikm = Buffer.from(projectScope, 'utf8');
  }

  return Buffer.from(crypto.hkdfSync('sha256', ikm, HKDF_SALT, HKDF_INFO, 32));
}

function buildTenantAad(hotelId: string, platform: ReviewPlatformId): Buffer {
  return Buffer.from(`tyyl-pms:review-cred:v1:${hotelId}:${platform}`, 'utf8');
}

export function validateApiKeyInput(rawKey: unknown): { ok: boolean; value?: string; error?: string } {
  if (typeof rawKey !== 'string') {
    return { ok: false, error: 'Google Places API key must be a valid string.' };
  }
  const trimmed = rawKey.trim();
  if (!trimmed) {
    return { ok: false, error: 'Google Places API key is required.' };
  }
  if (trimmed.includes('•') || trimmed.includes('***')) {
    return { ok: false, error: 'Enter the full Google Places API key rather than a masked value.' };
  }
  if (/[\s\r\n\0]/.test(trimmed)) {
    return { ok: false, error: 'Google Places API key must not contain spaces or line breaks.' };
  }
  if (trimmed.length < 16 || trimmed.length > 256) {
    return { ok: false, error: 'Google Places API key length looks invalid.' };
  }
  return { ok: true, value: trimmed };
}

export function maskApiKey(plaintextKey: string): string {
  const trimmed = String(plaintextKey || '').trim();
  if (!trimmed) return '';
  if (trimmed.length >= 10) {
    return `${trimmed.slice(0, 4)}••••••••${trimmed.slice(-4)}`;
  }
  if (trimmed.length >= 6) {
    return `${trimmed.slice(0, 2)}••••${trimmed.slice(-2)}`;
  }
  return '••••••••';
}

export function encryptTenantApiKey(params: {
  plaintextKey: string;
  hotelId: string;
  platform: ReviewPlatformId;
  actor: string;
}): EncryptedCredentialEnvelope {
  const { plaintextKey, hotelId, platform, actor } = params;
  const validation = validateApiKeyInput(plaintextKey);
  if (!validation.ok || !validation.value) {
    throw new Error(validation.error || 'Invalid Google Places API key.');
  }
  if (!hotelId || !platform) {
    throw new Error('Both hotelId and platform are required to encrypt API credentials.');
  }

  const key = resolveMasterKeyBytes();
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  cipher.setAAD(buildTenantAad(hotelId, platform));

  const encrypted = Buffer.concat([cipher.update(validation.value, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();

  return {
    v: 1,
    alg: 'aes-256-gcm',
    hotelId,
    platform,
    iv: iv.toString('base64'),
    tag: tag.toString('base64'),
    ciphertext: encrypted.toString('base64'),
    maskedApiKey: maskApiKey(validation.value),
    updatedAt: new Date().toISOString(),
    updatedBy: actor,
  };
}

export function decryptTenantApiKey(params: {
  envelope: Partial<EncryptedCredentialEnvelope> | Record<string, any> | null | undefined;
  hotelId: string;
  platform: ReviewPlatformId;
}): string {
  const { envelope, hotelId, platform } = params;
  if (!envelope || typeof envelope !== 'object') {
    throw new Error('Encrypted credential envelope is missing.');
  }
  if (envelope.hotelId !== hotelId || envelope.platform !== platform) {
    throw new Error('Credential tenant mismatch.');
  }
  if (
    envelope.alg !== 'aes-256-gcm' ||
    typeof envelope.iv !== 'string' ||
    typeof envelope.tag !== 'string' ||
    typeof envelope.ciphertext !== 'string'
  ) {
    throw new Error('Invalid encrypted credential format.');
  }

  const key = resolveMasterKeyBytes();
  const iv = Buffer.from(envelope.iv, 'base64');
  const tag = Buffer.from(envelope.tag, 'base64');
  const ciphertext = Buffer.from(envelope.ciphertext, 'base64');

  const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv);
  decipher.setAAD(buildTenantAad(hotelId, platform));
  decipher.setAuthTag(tag);

  const decrypted = Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString('utf8');
  return decrypted;
}
