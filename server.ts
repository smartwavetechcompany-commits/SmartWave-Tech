import express from "express";
import http from "http";
import { spawn } from "child_process";
import path from "path";
import { fileURLToPath } from "url";
import fs from "fs";
import dotenv from "dotenv";
import {
  escapeHtml,
  sanitizeEmailHeaderValue,
  isValidEmailAddress,
  isSafeIdentifier,
  isAllowedOrigin,
  resolveSafeAppOrigin,
  isSafeActionUrl,
  sanitizeErrorForClient,
  redactSensitiveUserFields,
  BoundedRateLimiter,
  type VerifiedCaller,
  isSuperAdminCaller,
  isAccountSuspendedOrPending,
  callerHasStaffManagement,
  callerIsHotelStaff,
  callerCan,
  callerHasAnyPermission,
} from "./src/utils/serverSecurity.ts";
import { formatPMSCurrency, round2, roundHalfUp, toKobo, fromKobo, sumKobo } from "./src/modules/shared/folioSummary.ts";
import { MODULE_PERMISSION_MAP } from "./src/utils/permissions.ts";
import { normalizePermissionList, normalizePermissionToken } from "./src/utils/rbacNavigation.ts";
import { resolveEffectiveReservationTaxes } from "./src/utils/taxSnapshot.ts";
import {
  sendEmailWithResend,
  isResendConfigured,
  getResendFromIdentity,
} from "./src/services/resendEmailService.ts";
import {
  sendEmail,
  validateEmailConfig,
  getAppUrl,
  buildBookingConfirmationEmail,
  buildBookingCancellationEmail,
  buildTrackingCodeRequestAlertEmail,
} from "./src/services/emailService.ts";
import {
  type MultiTenantEmailEventType,
  type EmailRecipientAudience,
  type EmailSummaryRow,
  resolveHotelBrandContext,
  resolvePlatformBrandContext,
  isHotelEmailEventEnabled,
  resolveHotelOperationalRecipients,
  resolvePlatformAdminRecipients,
  resolveTrackingCodeAlertRecipients,
  renderMultiTenantEmail,
  verifyResendWebhookSignature,
  recordEmailDeliveryLog,
  updateEmailDeliveryStatusFromWebhook,
  getTenantEmailLogs,
  sanitizeEmailList,
} from "./src/services/multiTenantEmailService.ts";
import { mountEmailCustomizationRoutes } from "./src/modules/emailCustomization/server/routes.ts";
import { sendHotelEmail } from "./src/modules/emailCustomization/server/dispatcher.ts";
import {
  registerHotelDailyOpsSessionToken,
  startDailyOpsBackgroundScheduler,
} from "./src/modules/emailCustomization/server/dailyOpsService.ts";
import { mountLoyaltyRoutes } from "./src/modules/loyalty/server/loyaltyRoutes.ts";
import { startLoyaltyExpiryBackgroundJob } from "./src/modules/loyalty/server/loyaltyServerService.ts";
import {
  renderLoyaltyTierBenefitsHtml,
  renderLoyaltyTierBenefitsText,
  resolveLoyaltyTierBenefitsForEmail,
} from "./src/modules/loyalty/shared/loyaltyPolicyCore.ts";
import {
  computeEmailFinancialBreakdown,
  resolveNotificationEventFinancials,
} from "./src/modules/emailCustomization/shared/financialEmailBreakdown.ts";
import {
  fsListCollection,
  fsQueryReservationLedger,
} from "./src/modules/emailCustomization/server/firestoreRest.ts";
import { resolveEffectiveTemplate } from "./src/modules/emailCustomization/server/resolver.ts";
import { renderHotelEmailServerSide } from "./src/modules/emailCustomization/server/renderer.ts";
import {
  isCustomizableEvent,
  normalizeHotelEmailEvent,
} from "./src/modules/emailCustomization/server/templateRegistry.ts";
import type { EmailRenderContext } from "./src/modules/emailCustomization/shared/types.ts";
import { mountMorningFiveRoutes } from "./src/modules/morningFive/morningFiveRoutes.ts";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

// Load server-only .env from repository root (never exposed to frontend)
dotenv.config({ path: path.join(__dirname, ".env") });
dotenv.config();

// Process-level resilience guards so transient network/API rejections or unexpected async errors
// never terminate the live Node.js worker and trigger reverse-proxy 503 Service Unavailable responses.
if (!(globalThis as any).__tyylServerProcessGuardsRegistered) {
  (globalThis as any).__tyylServerProcessGuardsRegistered = true;
  process.on("unhandledRejection", (reason) => {
    console.error("[SERVER] Unhandled promise rejection (kept alive):", reason);
  });
  process.on("uncaughtException", (err) => {
    console.error("[SERVER] Uncaught exception (kept alive):", err);
  });
}

async function startServer() {
  const app = express();
  const PORT = Number(process.env.PORT) || 3000;
  app.disable("x-powered-by");
  app.set("trust proxy", 1);

  // Security Headers Middleware (iFrame compatible for AI Studio preview)
  app.use((req, res, next) => {
    res.header("X-Content-Type-Options", "nosniff");
    res.header("X-XSS-Protection", "1; mode=block");
    res.header("Referrer-Policy", "strict-origin-when-cross-origin");
    res.header("Permissions-Policy", "camera=(), microphone=(), geolocation=(), payment=(), usb=()");
    res.header("X-DNS-Prefetch-Control", "off");
    res.header("Cross-Origin-Opener-Policy", "same-origin-allow-popups");
    const proto = String(req.headers["x-forwarded-proto"] || req.protocol || "").toLowerCase();
    if (proto === "https") {
      res.header("Strict-Transport-Security", "max-age=31536000; includeSubDomains");
    }
    next();
  });

  // Strict Origin-Validated CORS and Preflight Handling
  app.use((req, res, next) => {
    const origin = typeof req.headers.origin === "string" ? req.headers.origin : undefined;
    const reqHost = typeof req.headers.host === "string" ? req.headers.host : undefined;
    const originPermitted = isAllowedOrigin(origin, reqHost, process.env.APP_URL, process.env.ALLOWED_ORIGINS);

    if (origin && !originPermitted) {
      if (req.path.startsWith("/api/") || req.method === "OPTIONS") {
        return res.status(403).json({ error: "Cross-origin request blocked by security policy." });
      }
    }

    if (origin && originPermitted) {
      res.header("Access-Control-Allow-Origin", origin);
      res.header("Vary", "Origin");
      res.header("Access-Control-Allow-Credentials", "true");
    }
    res.header("Access-Control-Allow-Methods", "GET, POST, PUT, DELETE, OPTIONS, PATCH");
    res.header("Access-Control-Allow-Headers", "Origin, X-Requested-With, Content-Type, Accept, Authorization");
    if (req.method === "OPTIONS") {
      return res.sendStatus(204);
    }
    next();
  });

  // Allow up to 6mb JSON payloads strictly for the Email Customization Image Library upload route (2MB binary + base64 overhead)
  app.use("/api/email-customization/images", express.json({ limit: "6mb" }));

  app.use(
    express.json({
      limit: "2mb",
      verify: (req: any, _res, buf) => {
        if (typeof req.originalUrl === "string" && req.originalUrl.startsWith("/api/webhooks/resend")) {
          req.rawBody = buf.toString("utf8");
        }
      },
    })
  );

  // Bounded in-memory rate limiting for API routes (prevents brute force and memory exhaustion)
  const apiRateLimiter = new BoundedRateLimiter(5000);
  const userEmailRateLimiter = new BoundedRateLimiter(5000);
  const STRICT_AUTH_PATHS = new Set([
    "/auth/validate-token",
    "/auth/validate-reset-token",
    "/auth/activate-staff-user",
    "/auth/complete-password-reset",
    "/auth/send-account-activation-email",
    "/auth/send-password-reset-email",
    "/auth/resend-activation-link",
    "/admin/send-tracking-code",
    "/emails/send",
    "/emails/reservation-event",
    "/emails/tracking-code-request-alert",
    "/notifications/events",
  ]);
  app.use("/api/", (req, res, next) => {
    // Exempt health check
    if (req.path === "/health") return next();

    const forwarded = req.headers["x-forwarded-for"];
    const firstForwarded = Array.isArray(forwarded)
      ? forwarded[0]
      : typeof forwarded === "string"
        ? forwarded.split(",")[0].trim()
        : "";
    const clientIp = firstForwarded || req.socket.remoteAddress || "unknown_ip";
    const ipKey = `${clientIp}:${req.path}`;
    const windowMs = 60000; // 1 minute window
    const maxRequests = STRICT_AUTH_PATHS.has(req.path) ? 20 : 120;

    const result = apiRateLimiter.check(ipKey, maxRequests, windowMs);
    if (!result.allowed) {
      return res.status(429).json({
        error: "Too many requests. Please slow down.",
        retryAfterMs: result.retryAfterMs,
      });
    }
    next();
  });

  // Initialize Firebase for server validation and Admin SDK
  let db: any = null;
  let adminAuth: any = null;
  let firebaseConfig: any = null;

  try {
    const dirnameConfigPath = path.join(__dirname, 'firebase-applet-config.json');
    const cwdConfigPath = path.join(process.cwd(), 'firebase-applet-config.json');
    const configPath = fs.existsSync(dirnameConfigPath) ? dirnameConfigPath : cwdConfigPath;
    if (fs.existsSync(configPath)) {
      firebaseConfig = JSON.parse(fs.readFileSync(configPath, 'utf-8'));
      const { initializeApp: initClientApp, getApp: getClientApp, getApps: getClientApps } = await import('firebase/app');
      const { getFirestore } = await import('firebase/firestore');
      
      const firebaseApp = getClientApps().length === 0 ? initClientApp(firebaseConfig) : getClientApp();
      db = getFirestore(firebaseApp, firebaseConfig.firestoreDatabaseId);
      console.log("Server e-ledger and Firestore validator initialized.");

      // Initialize Firebase Admin SDK
      try {
        const { initializeApp: initAdminApp, getApps: getAdminApps, cert } = await import('firebase-admin/app');
        const { getAuth: getAdminAuth } = await import('firebase-admin/auth');

        let adminCredential;
        if (process.env.FIREBASE_SERVICE_ACCOUNT_KEY) {
          try {
            const rawKey = process.env.FIREBASE_SERVICE_ACCOUNT_KEY.trim();
            const parsedJson = rawKey.startsWith("{")
              ? rawKey
              : Buffer.from(rawKey, "base64").toString("utf8");
            const serviceAccount = JSON.parse(parsedJson);
            adminCredential = cert(serviceAccount);
          } catch (e) {
            console.warn("Could not parse FIREBASE_SERVICE_ACCOUNT_KEY JSON/base64:", e);
          }
        } else if (process.env.GOOGLE_APPLICATION_CREDENTIALS) {
          try {
            const credPath = process.env.GOOGLE_APPLICATION_CREDENTIALS.trim();
            if (credPath && fs.existsSync(credPath)) {
              const serviceAccount = JSON.parse(fs.readFileSync(credPath, "utf8"));
              adminCredential = cert(serviceAccount);
            }
          } catch (e) {
            console.warn("Could not load GOOGLE_APPLICATION_CREDENTIALS file:", e);
          }
        }

        if (adminCredential) {
          const adminApp = getAdminApps().length === 0
            ? initAdminApp({
                credential: adminCredential,
                projectId: firebaseConfig.projectId
              })
            : getAdminApps()[0];

          adminAuth = getAdminAuth(adminApp);
          console.log("Firebase Admin Auth initialized with Service Account credentials.");
        } else {
          adminAuth = null;
          console.log("Firebase Auth Admin: No service account key configured. Using direct Identity Toolkit REST API with project API key.");
        }
      } catch (adminErr) {
        console.warn("Firebase Admin Auth init notice:", adminErr);
      }
    }
  } catch (err) {
    console.error("Failed to initialize server-side Firebase app:", err);
  }

  // Helper: Decode Firestore REST document fields
  function decodeFirestoreValue(val: any): any {
    if (!val || typeof val !== "object") return undefined;
    if ("stringValue" in val) return val.stringValue;
    if ("booleanValue" in val) return val.booleanValue;
    if ("integerValue" in val) return Number(val.integerValue);
    if ("doubleValue" in val) return Number(val.doubleValue);
    if ("nullValue" in val) return null;
    if ("timestampValue" in val) return val.timestampValue;
    if ("arrayValue" in val) {
      const vals = val.arrayValue?.values;
      return Array.isArray(vals) ? vals.map(decodeFirestoreValue) : [];
    }
    if ("mapValue" in val) {
      const out: Record<string, any> = {};
      const fields = val.mapValue?.fields || {};
      for (const [k, v] of Object.entries(fields)) {
        out[k] = decodeFirestoreValue(v);
      }
      return out;
    }
    return undefined;
  }

  // Helper: Read a Firestore document via REST using caller's Bearer token
  async function fetchFirestoreDocViaRest(
    docPath: string,
    bearerToken?: string
  ): Promise<Record<string, any> | null> {
    if (!bearerToken || !firebaseConfig?.projectId) return null;
    try {
      const dbId = firebaseConfig.firestoreDatabaseId || "(default)";
      const restUrl = `https://firestore.googleapis.com/v1/projects/${firebaseConfig.projectId}/databases/${dbId}/documents/${docPath}`;
      const fsResp = await fetch(restUrl, {
        headers: { Authorization: `Bearer ${bearerToken}` },
      });
      if (!fsResp.ok) return null;
      const fsDoc = await fsResp.json();
      if (!fsDoc?.fields) return null;
      const out: Record<string, any> = {};
      for (const [k, v] of Object.entries(fsDoc.fields)) {
        out[k] = decodeFirestoreValue(v);
      }
      return out;
    } catch {
      return null;
    }
  }

  // Helper: Extract & verify Firebase ID token and fetch caller's Firestore profile
  async function verifyFirebaseTokenAndCaller(
    req: express.Request,
    allowBodyIdToken = false
  ): Promise<(VerifiedCaller & { idToken: string }) | null> {
    const authHeader = req.headers.authorization;
    let token: string | null = null;
    if (typeof authHeader === "string" && authHeader.startsWith("Bearer ")) {
      token = authHeader.slice(7).trim();
    } else if (allowBodyIdToken && typeof req.body?.idToken === "string" && req.body.idToken.trim()) {
      token = req.body.idToken.trim();
    }

    if (!token) return null;

    let uid: string | null = null;
    let email: string | null = null;

    if (adminAuth) {
      try {
        const decoded = await adminAuth.verifyIdToken(token);
        uid = decoded.uid;
        email = decoded.email || null;
      } catch (adminErr: any) {
        console.warn("[AUTH VERIFY] Admin SDK verifyIdToken notice:", adminErr?.message);
      }
    }

    if (!uid && firebaseConfig?.apiKey) {
      try {
        const resp = await fetch(`https://identitytoolkit.googleapis.com/v1/accounts:lookup?key=${firebaseConfig.apiKey}`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ idToken: token }),
        });
        const data = await resp.json();
        if (resp.ok && data?.users?.[0]) {
          uid = data.users[0].localId;
          email = data.users[0].email || null;
        }
      } catch (restErr) {
        console.warn("[AUTH VERIFY] Identity Toolkit lookup notice:", restErr);
      }
    }

    if (!uid) return null;

    let profile: Record<string, any> | null = null;

    // 1. Try Firestore REST API with caller's Bearer token (works even when rules tighten)
    if (firebaseConfig?.projectId) {
      try {
        const dbId = firebaseConfig.firestoreDatabaseId || "(default)";
        const restUrl = `https://firestore.googleapis.com/v1/projects/${firebaseConfig.projectId}/databases/${dbId}/documents/users/${encodeURIComponent(uid)}`;
        const fsResp = await fetch(restUrl, {
          headers: { Authorization: `Bearer ${token}` },
        });
        if (fsResp.ok) {
          const fsDoc = await fsResp.json();
          if (fsDoc?.fields) {
            profile = {};
            for (const [k, v] of Object.entries(fsDoc.fields)) {
              profile[k] = decodeFirestoreValue(v);
            }
          }
        }
      } catch {
        // Fall through to SDK lookup
      }
    }

    // 2. Fallback to Firestore SDK
    if (!profile && db) {
      try {
        const { doc, getDoc, collection, query, where, getDocs } = await import("firebase/firestore");
        const snap = await getDoc(doc(db, "users", uid));
        if (snap.exists()) {
          profile = snap.data();
        } else if (email) {
          const q = query(collection(db, "users"), where("email", "==", email.toLowerCase()));
          const qSnap = await getDocs(q);
          if (!qSnap.empty) {
            profile = qSnap.docs[0].data();
          }
        }
      } catch (dbErr) {
        console.warn("[AUTH VERIFY] Profile lookup notice:", dbErr);
      }
    }

    let customRoles: any[] = [];
    if (profile?.customRoleId) {
      const callerHotelId = String(profile.hotelId || profile.hotel_id || "").trim();
      const roleId = String(profile.customRoleId).trim();
      if (callerHotelId && roleId && isSafeIdentifier(callerHotelId) && isSafeIdentifier(roleId)) {
        if (firebaseConfig?.projectId) {
          try {
            const dbId = firebaseConfig.firestoreDatabaseId || "(default)";
            const crUrl = `https://firestore.googleapis.com/v1/projects/${firebaseConfig.projectId}/databases/${dbId}/documents/hotels/${encodeURIComponent(callerHotelId)}/customRoles/${encodeURIComponent(roleId)}`;
            const crResp = await fetch(crUrl, { headers: { Authorization: `Bearer ${token}` } });
            if (crResp.ok) {
              const crDoc = await crResp.json();
              if (crDoc?.fields) {
                const decodedRole: Record<string, any> = { id: roleId };
                for (const [k, v] of Object.entries(crDoc.fields)) {
                  decodedRole[k] = decodeFirestoreValue(v);
                }
                customRoles = [decodedRole];
              }
            }
          } catch {
            // Fall through to SDK lookup
          }
        }
        if (customRoles.length === 0 && db) {
          try {
            const { doc, getDoc } = await import("firebase/firestore");
            const crSnap = await getDoc(doc(db, "hotels", callerHotelId, "customRoles", roleId));
            if (crSnap.exists()) {
              customRoles = [{ id: crSnap.id, ...crSnap.data() }];
            }
          } catch (crErr) {
            console.warn("[AUTH VERIFY] Custom role lookup notice:", crErr);
          }
        }
      }
    }

    return { uid, email, profile, customRoles, idToken: token };
  }

  // Helper: Require authenticated, active caller on protected endpoints
  async function requireAuth(
    req: express.Request,
    res: express.Response
  ): Promise<(VerifiedCaller & { idToken: string }) | null> {
    const caller = await verifyFirebaseTokenAndCaller(req, false);
    if (!caller) {
      res.status(401).json({ error: "Authentication required. Valid Bearer token missing or expired." });
      return null;
    }
    if (caller.profile && isAccountSuspendedOrPending(caller.profile)) {
      res.status(403).json({ error: "Your account is suspended, locked, or pending activation." });
      return null;
    }
    // Keep the hotel's volatile Daily Operations Report scheduler session warm whenever an authorized hotel admin interacts with the server
    try {
      const role = String(caller.profile?.role || "").trim();
      const callerHotelId = String(caller.profile?.hotelId || caller.profile?.hotel_id || "").trim();
      if (
        callerHotelId &&
        callerHotelId !== "system" &&
        isSafeIdentifier(callerHotelId) &&
        (role === "hotelAdmin" || role === "superAdmin" || callerCan(caller, "manage_email_templates", callerHotelId))
      ) {
        registerHotelDailyOpsSessionToken(callerHotelId, caller.idToken);
      }
    } catch {
      // Non-blocking
    }
    return caller;
  }

  // API Route: Server-side transaction validation logic to ensure total charges, payments & tax calculations are idempotent & immutable
  app.post("/api/ledger/validate-and-post", async (req, res) => {
    const caller = await requireAuth(req, res);
    if (!caller) return;

    const { hotelId, guestId, reservationId, items, postedBy, postedByName, corporateId, idempotencyKey } = req.body;

    if (!hotelId || !guestId || !reservationId || !items || !Array.isArray(items) || items.length === 0 || !idempotencyKey) {
      return res.status(400).json({ error: "Missing required parameters or empty items list." });
    }

    if (!isSafeIdentifier(hotelId) || !isSafeIdentifier(guestId) || !isSafeIdentifier(reservationId)) {
      return res.status(400).json({ error: "Invalid identifier format." });
    }

    if (items.length > 200) {
      return res.status(400).json({ error: "Batch exceeds maximum allowed items (200)." });
    }

    if (!callerIsHotelStaff(caller, hotelId)) {
      return res.status(403).json({ error: "Forbidden: You are not authorized to post ledger entries for this hotel." });
    }

    const hasDebitItem = items.some((it: any) => String(it?.type || "debit").toLowerCase().trim() !== "credit");
    const hasCreditItem = items.some((it: any) => String(it?.type || "debit").toLowerCase().trim() === "credit");
    if (
      hasDebitItem &&
      !callerHasAnyPermission(
        caller,
        ["post_charges", "create_ledger_entries", "create_fb_orders", "edit_reservations", "check_out_guests"],
        hotelId
      )
    ) {
      return res.status(403).json({ error: "Forbidden: Missing permission to post charges to the ledger." });
    }
    if (
      hasCreditItem &&
      !callerHasAnyPermission(
        caller,
        [
          "receive_payments",
          "receive_payment",
          "process_payments",
          "post_charges",
          "approve_ledger_transactions",
          "reverse_transactions",
          "reverse_ledger_transactions",
          "create_ledger_entries",
        ],
        hotelId
      )
    ) {
      return res.status(403).json({ error: "Forbidden: Missing permission to record folio credits or payments." });
    }

    if (!db) {
      return res.status(500).json({ error: "Server-side database is currently unavailable." });
    }

    const effectivePostedBy = postedBy || caller.email || caller.uid;

    try {
      const { collection, doc, query, where, getDocs, getDoc, writeBatch, serverTimestamp, increment } = await import('firebase/firestore');
      
      // 1. Idempotency Check
      const ledgerRef = collection(db, 'hotels', hotelId, 'ledger');
      const dupQuery = query(ledgerRef, where('idempotencyKey', '==', String(idempotencyKey)));
      const dupSnap = await getDocs(dupQuery);
      
      if (!dupSnap.empty) {
        console.log(`Idempotent transaction block: ${idempotencyKey} has already been recorded.`);
        return res.json({ 
          success: true, 
          message: "Idempotency guaranteed. This batch was already processed.", 
          alreadyPosted: true 
        });
      }

      // 2. Fetch dependencies
      const hotelSnap = await getDoc(doc(db, 'hotels', hotelId));
      if (!hotelSnap.exists()) {
        return res.status(404).json({ error: "Hotel not found." });
      }
      const hotelData = hotelSnap.data();

      const resRef = doc(db, 'hotels', hotelId, 'reservations', reservationId);
      const resSnap = await getDoc(resRef);
      if (!resSnap.exists()) {
        return res.status(404).json({ error: "Reservation not found." });
      }
      const resData = resSnap.data();
      const finalCorporateId = corporateId || resData?.corporateId || null;

      let effectivePostedByName = typeof postedByName === 'string' && postedByName.trim() && postedByName.trim() !== 'Staff'
        ? postedByName.trim()
        : '';
      if (!effectivePostedByName) {
        try {
          const staffUidToLookup = typeof postedBy === 'string' && postedBy && postedBy !== 'system' ? postedBy : caller.uid;
          if (staffUidToLookup) {
            const staffSnap = await getDoc(doc(db, 'users', staffUidToLookup));
            if (staffSnap.exists()) {
              const sData = staffSnap.data();
              effectivePostedByName = sData?.displayName || sData?.name || sData?.email || '';
            }
          }
        } catch (_) {}
      }
      if (!effectivePostedByName) {
        effectivePostedByName = caller.email || (typeof effectivePostedBy === 'string' && effectivePostedBy.includes('@') ? effectivePostedBy : '');
      }

      // Check room-level restaurant posting restriction if any item is a restaurant/F&B debit
      const hasRestaurantDebit = items.some((it: any) => {
        const itType = (it?.type || 'debit').toLowerCase().trim();
        const itCat = (it?.category || '').toLowerCase().trim();
        return (
          itType === 'debit' &&
          (itCat === 'f & b' || itCat === 'f&b' || itCat === 'restaurant' || itCat === 'food' || itCat === 'bar' || itCat === 'room_service')
        );
      });

      if (hasRestaurantDebit) {
        let blocked = false;
        if (resData?.roomId) {
          const roomSnap = await getDoc(doc(db, 'hotels', hotelId, 'rooms', resData.roomId));
          if (roomSnap.exists()) {
            const roomData = roomSnap.data();
            blocked = Boolean(roomData?.restaurantPostingBlocked || roomData?.restaurantPostingRestriction?.isBlocked);
          }
        } else if (resData?.roomNumber) {
          const roomSnap = await getDocs(
            query(collection(db, 'hotels', hotelId, 'rooms'), where('roomNumber', '==', resData.roomNumber))
          );
          blocked = roomSnap.docs.some((d) => {
            const roomData = d.data();
            return Boolean(roomData?.restaurantPostingBlocked || roomData?.restaurantPostingRestriction?.isBlocked);
          });
        }
        if (blocked) {
          return res.status(403).json({ error: "Restaurant posting is blocked for this room. Please contact Front Desk." });
        }
      }

      // 3. Process, Calculate Taxes, & Validate inputs
      const batch = writeBatch(db);
      const timestamp = new Date().toISOString();
      const finalEntriesToPost: any[] = [];

      for (const item of items) {
        const { price = 0, quantity = 1, type = 'debit', category = 'other', description = '', discount = 0, discountType = 'fixed', skipAutomaticTax = false } = item;

        const numPrice = Number(price);
        const numQty = Number(quantity);
        const numDiscount = Number(discount);

        if (!Number.isFinite(numPrice) || !Number.isFinite(numQty) || !Number.isFinite(numDiscount)) {
          return res.status(400).json({ error: "Numeric price, quantity, and discount values are required." });
        }
        if (numPrice < 0 || numPrice > 1e9 || numQty < 1 || numQty > 10000) {
          return res.status(400).json({ error: "Price must be non-negative and quantity between 1 and 10,000." });
        }
        if (numDiscount < 0 || (discountType === 'percentage' && numDiscount > 100)) {
          return res.status(400).json({ error: "Invalid discount value." });
        }
        if (type !== 'debit' && type !== 'credit') {
          return res.status(400).json({ error: "Invalid ledger entry type." });
        }

        const baseAmount = numPrice * numQty;
        const amountAfterDiscountKobo = toKobo(
          discountType === 'fixed'
            ? Math.max(0, baseAmount - numDiscount)
            : Math.max(0, baseAmount * (1 - numDiscount / 100))
        );
        const amountAfterDiscount = fromKobo(amountAfterDiscountKobo);

        const mainEntry: Record<string, any> = {
          amount: amountAfterDiscount,
          type,
          category,
          description: description || `${type === 'debit' ? 'Charge' : 'Adjustment'}: ${category}`,
          referenceId: reservationId,
          postedBy: effectivePostedBy,
          ...(effectivePostedByName ? { postedByName: effectivePostedByName } : {}),
          quantity: numQty,
          price: numPrice,
          discount: numDiscount,
          discountType,
          skipAutomaticTax: Boolean(skipAutomaticTax),
          timestamp,
          hotelId,
          guestId,
          reservationId,
          corporateId: finalCorporateId,
          idempotencyKey,
          isImmutable: true
        };

        finalEntriesToPost.push(mainEntry);

        // Taxes calculations (server-side source of truth)
        if (
          type === 'debit' &&
          !skipAutomaticTax &&
          category !== 'tax' &&
          category !== 'payment' &&
          category !== 'refund' &&
          category !== 'transfer' &&
          category !== 'city_ledger'
        ) {
          const entryCat = (category || '').toLowerCase().trim();
          const isFnbEntry = entryCat === 'restaurant' || entryCat === 'f & b' || entryCat === 'food' || entryCat === 'bar' || entryCat === 'room_service';
          const taxRulesForEntry = !isFnbEntry && resData
            ? resolveEffectiveReservationTaxes(resData as any, hotelData as any).taxes
            : (hotelData.taxes || []);
          const activeTaxes = (taxRulesForEntry || []).filter((t: any) => {
            const status = (t.status || '').toLowerCase().trim();
            const taxCat = (t.category || '').toLowerCase().trim();
            
            if (status !== 'active') return false;
            if (taxCat === 'all' || taxCat === entryCat) return true;
            
            if (entryCat === 'room') {
              return taxCat !== 'f & b' && taxCat !== 'restaurant' && taxCat !== 'food';
            }
            if (entryCat === 'restaurant' || entryCat === 'f & b' || entryCat === 'food') {
              return taxCat !== 'room';
            }
            return false;
          });

          let totalInclusiveTaxKobo = 0;
          let totalExclusiveTaxKobo = 0;
          let totalTaxRatePct = 0;
          let hasIncl = false;
          let hasExcl = false;
          const inclusiveTaxEntries: any[] = [];

          for (const tax of activeTaxes) {
            const pct = Number(tax.percentage) || 0;
            totalTaxRatePct += pct;
            const taxAmountKobo = tax.isInclusive
              ? amountAfterDiscountKobo - roundHalfUp(amountAfterDiscountKobo / (1 + pct / 100), 0)
              : roundHalfUp((amountAfterDiscountKobo * pct) / 100, 0);
            const taxAmount = fromKobo(taxAmountKobo);

            const taxEntry = {
              timestamp,
              hotelId,
              guestId,
              reservationId,
              corporateId: finalCorporateId,
              type: 'debit',
              amount: taxAmount,
              description: `${tax.name} (${tax.percentage}%) ${tax.isInclusive ? '[Inclusive]' : ''} for ${mainEntry.description}`,
              category: 'tax',
              net_amount: (tax.isInclusive ? amountAfterDiscountKobo - taxAmountKobo : amountAfterDiscountKobo) / 100,
              tax_amount: taxAmount,
              gross_amount: (tax.isInclusive ? amountAfterDiscountKobo : amountAfterDiscountKobo + taxAmountKobo) / 100,
              tax_mode: tax.isInclusive ? 'inclusive' : 'exclusive',
              tax_rate: pct,
              postedBy: effectivePostedBy,
              ...(effectivePostedByName ? { postedByName: effectivePostedByName } : {}),
              idempotencyKey,
              isImmutable: true
            };

            if (tax.isInclusive) {
              hasIncl = true;
              totalInclusiveTaxKobo += taxAmountKobo;
              inclusiveTaxEntries.push(taxEntry);
            } else {
              hasExcl = true;
              totalExclusiveTaxKobo += taxAmountKobo;
              finalEntriesToPost.push(taxEntry);
            }
          }

          // Adjust main entry amount by subtracting inclusive tax
          mainEntry.amount = (amountAfterDiscountKobo - totalInclusiveTaxKobo) / 100;
          mainEntry.net_amount = mainEntry.amount;
          mainEntry.tax_amount = (totalInclusiveTaxKobo + totalExclusiveTaxKobo) / 100;
          mainEntry.gross_amount = (amountAfterDiscountKobo + totalExclusiveTaxKobo) / 100;
          mainEntry.tax_mode = hasIncl && hasExcl ? 'mixed' : hasIncl ? 'inclusive' : hasExcl ? 'exclusive' : 'none';
          mainEntry.tax_rate = Number(totalTaxRatePct.toFixed(4));
          finalEntriesToPost.push(...inclusiveTaxEntries);
        }
      }

      // 4. Update balances and write documents
      let guestBalanceAdjKobo = 0;
      let corpBalanceAdjKobo = 0;
      let roomDebitCount = 0;
      let totalPaidAdjKobo = 0;
      let projectedTotalAdjKobo = 0;

      const nonTotalDebits = ['room', 'payment', 'refund', 'transfer', 'city_ledger'];

      finalEntriesToPost.forEach(e => {
        const entryAmount = round2(e.amount);
        e.amount = entryAmount;
        const entryAmountKobo = toKobo(entryAmount);

        const newDocRef = doc(collection(db, 'hotels', hotelId, 'ledger'));
        batch.set(newDocRef, {
          ...e,
          amount: entryAmount,
          createdAt: serverTimestamp(),
          updatedAt: serverTimestamp()
        });

        const isCorp = !!e.corporateId;
        const changeKobo = e.type === 'debit' ? entryAmountKobo : -entryAmountKobo;

        if (isCorp) {
          corpBalanceAdjKobo += changeKobo;
        } else {
          guestBalanceAdjKobo += changeKobo;
          if (e.type === 'debit' && e.category === 'room') {
            roomDebitCount++;
          }
        }

        if (e.type === 'credit') {
          totalPaidAdjKobo += entryAmountKobo;
        } else if (e.type === 'debit' && e.category === 'refund') {
          totalPaidAdjKobo -= entryAmountKobo;
        }

        if (e.type === 'debit' && !nonTotalDebits.includes(e.category)) {
          projectedTotalAdjKobo += entryAmountKobo;
        }
      });

      const guestBalanceAdj = fromKobo(guestBalanceAdjKobo);
      const corpBalanceAdj = fromKobo(corpBalanceAdjKobo);
      const totalPaidAdj = fromKobo(totalPaidAdjKobo);
      const projectedTotalAdj = fromKobo(projectedTotalAdjKobo);

      // Update Guest balance
      const guestRef = doc(db, 'hotels', hotelId, 'guests', guestId);
      const spentCreditKobo = finalEntriesToPost
        .filter(e => !e.corporateId && e.type === 'credit' && e.category === 'payment')
        .reduce((acc, e) => acc + toKobo(e.amount), 0);
      const spentRefundKobo = finalEntriesToPost
        .filter(e => !e.corporateId && e.type === 'debit' && e.category === 'refund')
        .reduce((acc, e) => acc + toKobo(e.amount), 0);
      const spentAdj = fromKobo(spentCreditKobo - spentRefundKobo);

      if (guestBalanceAdjKobo !== 0 || roomDebitCount > 0) {
        batch.update(guestRef, {
          ledgerBalance: increment(guestBalanceAdj),
          totalSpent: increment(spentAdj),
          totalNights: increment(roomDebitCount)
        });
      }

      // Update Corporate balance
      const corpDebitsKobo = finalEntriesToPost
        .filter(e => e.corporateId && e.type === 'debit')
        .reduce((acc, e) => acc + toKobo(e.amount), 0);
      const corpCreditsKobo = finalEntriesToPost
        .filter(e => e.corporateId && e.type === 'credit')
        .reduce((acc, e) => acc + toKobo(e.amount), 0);

      if (finalCorporateId && (corpBalanceAdjKobo !== 0 || corpDebitsKobo > 0 || corpCreditsKobo > 0)) {
        const corpRef = doc(db, 'hotels', hotelId, 'corporate_accounts', finalCorporateId);
        batch.set(corpRef, {
          currentBalance: increment(corpBalanceAdj),
          totalDebits: increment(fromKobo(corpDebitsKobo)),
          totalCredits: increment(fromKobo(corpCreditsKobo))
        }, { merge: true });
      }

      // Update reservation total invoice and payment records
      const resUpdates: any = {};
      if (projectedTotalAdjKobo !== 0) resUpdates.totalAmount = increment(projectedTotalAdj);
      if (totalPaidAdjKobo !== 0) resUpdates.paidAmount = increment(totalPaidAdj);

      const totalBalanceAdjKobo = guestBalanceAdjKobo + corpBalanceAdjKobo;
      if (totalBalanceAdjKobo !== 0) resUpdates.ledgerBalance = increment(fromKobo(totalBalanceAdjKobo));

      const freshTotalAmountKobo = toKobo(resData.totalAmount || 0) + projectedTotalAdjKobo;
      const freshPaidAmountKobo = toKobo(resData.paidAmount || 0) + totalPaidAdjKobo;

      let newPaymentStatus = 'unpaid';
      if (freshTotalAmountKobo > 0) {
        if (freshPaidAmountKobo >= freshTotalAmountKobo) {
          newPaymentStatus = 'paid';
        } else if (freshPaidAmountKobo > 0) {
          newPaymentStatus = 'partial';
        }
      } else if (freshPaidAmountKobo > 0) {
        newPaymentStatus = 'paid';
      }
      resUpdates.paymentStatus = newPaymentStatus;

      batch.update(resRef, resUpdates);

      // Log financial records
      const payments = finalEntriesToPost.filter(e => (e.category === 'payment' || e.category === 'refund') && !e.corporateId);
      const financeRef = collection(db, 'hotels', hotelId, 'finance');
      payments.forEach(p => {
        const financeDocRef = doc(financeRef);
        batch.set(financeDocRef, {
          type: p.type === 'credit' ? 'income' : 'expense',
          amount: round2(p.amount),
          category: p.category === 'payment' ? 'Room Revenue' : 'Other',
          description: p.description,
          timestamp,
          paymentMethod: p.category === 'payment' ? 'transfer' : 'cash',
          guestId,
          referenceId: idempotencyKey,
          createdAt: serverTimestamp(),
          updatedAt: serverTimestamp()
        });
      });

      await batch.commit();

      return res.json({
        success: true,
        count: finalEntriesToPost.length,
        message: "E-Ledger verified, idempotent batch successfully locked & recorded."
      });

    } catch (err: any) {
      console.error("Transact validation post error:", err);
      return res.status(500).json({ error: sanitizeErrorForClient(err, "Failed validating database entries.") });
    }
  });

  // Cached Ethereal test account for fast, persistent email dispatch
  let cachedEtherealAccount: any = null;

  // Email Dispatch Helper (Primary: Resend API, Fallback: Production SMTP, then Ethereal Test)
  async function dispatchEmailMessage({
    to,
    subject,
    html,
    fromName,
    replyTo,
    idempotencyKey,
  }: {
    to: string;
    subject: string;
    html: string;
    fromName: string;
    replyTo?: string;
    idempotencyKey?: string;
  }): Promise<{
    emailDispatched: boolean;
    method: string;
    previewUrl: string | false;
    messageId?: string;
    deliveryState?: string;
    errorSummary?: string;
  }> {
    const safeFromName = sanitizeEmailHeaderValue(fromName, "Hotel Notifications");
    const safeSubject = sanitizeEmailHeaderValue(subject, "PMS Notification");
    let emailDispatched = false;
    let method = 'simulated';
    let previewUrl: string | false = false;
    let lastErrorSummary: string | undefined;

    const emailPromise: Promise<{
      emailDispatched: boolean;
      method: string;
      previewUrl: string | false;
      messageId?: string;
      deliveryState?: string;
      errorSummary?: string;
    }> = (async () => {
      // 1. Primary: Resend API (server-side only via process.env.RESEND_API_KEY)
      if (isResendConfigured()) {
        const resendResult = await sendEmailWithResend({
          to,
          subject: safeSubject,
          html,
          fromName: safeFromName,
          replyTo,
          idempotencyKey,
        });
        if (resendResult.emailDispatched) {
          emailDispatched = true;
          method = 'resend';
          return {
            emailDispatched: true,
            method: 'resend',
            previewUrl: false,
            messageId: resendResult.messageId,
            deliveryState: resendResult.deliveryState,
          };
        }
        lastErrorSummary = resendResult.error;
      }

      // 2. Fallback: Production SMTP if credentials provided
      if (process.env.SMTP_HOST && process.env.SMTP_USER && process.env.SMTP_PASS) {
        try {
          const nodemailer = await import('nodemailer');
          const transporter = nodemailer.createTransport({
            host: process.env.SMTP_HOST,
            port: Number(process.env.SMTP_PORT) || 587,
            secure: process.env.SMTP_SECURE === 'true',
            auth: {
              user: process.env.SMTP_USER,
              pass: process.env.SMTP_PASS,
            },
          });

          const info = await transporter.sendMail({
            from: `"${safeFromName}" <${process.env.SMTP_FROM || process.env.SMTP_USER}>`,
            to,
            subject: safeSubject,
            html,
          });

          if (info && info.messageId) {
            emailDispatched = true;
            method = 'smtp';
            console.log(`[EMAIL DISPATCHED via SMTP] To: ${to} | MessageId: ${info.messageId}`);
            return { emailDispatched, method, previewUrl };
          }
        } catch (smtpErr: any) {
          console.error("[SMTP ERROR] Failed to send via configured SMTP:", smtpErr?.message || smtpErr);
        }
      }

      // 2. Fallback to Nodemailer Ethereal test transport
      try {
        const nodemailer = await import('nodemailer');
        if (!cachedEtherealAccount) {
          cachedEtherealAccount = await nodemailer.createTestAccount();
          console.log(`[ETHEREAL] Initialized test mailbox: ${cachedEtherealAccount.user}`);
        }

        const testTransporter = nodemailer.createTransport({
          host: 'smtp.ethereal.email',
          port: 587,
          secure: false,
          auth: {
            user: cachedEtherealAccount.user,
            pass: cachedEtherealAccount.pass,
          },
        });

        const info = await testTransporter.sendMail({
          from: `"${safeFromName}" <no-reply@smartwave-pms.internal>`,
          to,
          subject: safeSubject,
          html,
        });

        if (info && info.messageId) {
          emailDispatched = true;
          method = 'ethereal_test';
          previewUrl = nodemailer.getTestMessageUrl(info);
          console.log(`[EMAIL DISPATCHED via Ethereal Test] To: ${to} | Preview: ${previewUrl}`);
        }
      } catch (etherealErr: any) {
        console.warn("[ETHEREAL NOTICE] Nodemailer test transport notice:", etherealErr?.message || etherealErr);
        method = 'simulated';
      }

      return {
        emailDispatched,
        method,
        previewUrl,
        deliveryState: emailDispatched ? 'accepted_by_provider' : 'failed',
        ...(lastErrorSummary ? { errorSummary: lastErrorSummary } : {}),
      };
    })();

    // Race with a 6000ms timeout so external network delays never block API responses or drop HTTP connections
    const timeoutPromise = new Promise<{
      emailDispatched: boolean;
      method: string;
      previewUrl: string | false;
      messageId?: string;
      deliveryState?: string;
      errorSummary?: string;
    }>((resolve) => {
      setTimeout(() => {
        resolve({ emailDispatched: false, method: 'queued', previewUrl: false, deliveryState: 'queued' });
      }, 6000);
    });

    return await Promise.race([emailPromise, timeoutPromise]);
  }

  // Helper: Render customized staff activation / password reset template when explicitly customized by hotel admin
  async function resolveCustomStaffAuthEmail(params: {
    hotelId: string;
    eventType: "staff_account_activation" | "staff_password_reset";
    hotelName: string;
    targetName: string;
    targetEmail: string;
    adminName: string;
    adminEmail: string;
    actionLink: string;
    expiryInfo?: string;
    note?: string;
    bearerToken?: string;
  }): Promise<{ subject: string; html: string; text: string; fromName?: string; replyTo?: string } | null> {
    try {
      const hotelDoc = await readFirestoreDocServerSide(
        `hotels/${params.hotelId}`,
        params.bearerToken
      ).catch(() => null);
      const resolved = await resolveEffectiveTemplate(
        params.hotelId,
        params.eventType,
        hotelDoc,
        undefined,
        params.bearerToken
      );
      if (resolved.usedDefaultLayout) {
        return null;
      }

      const appUrl = getAppUrl();
      const brand = resolveHotelBrandContext(params.hotelId, hotelDoc, appUrl);
      const renderCtx: EmailRenderContext = {
        hotelId: params.hotelId,
        hotelName: params.hotelName || brand.hotelName,
        hotelAddress: brand.address,
        hotelPhone: brand.phone,
        hotelEmail: brand.supportEmail || brand.replyTo || params.adminEmail,
        hotelWebsite: brand.website,
        hotelLogoUrl: brand.logoUrl,
        hotelPrimaryColor: brand.primaryColor,
        hotelSecondaryColor: brand.secondaryColor,
        hotelFooterNotes: brand.footerNotes,
        currencyCode: brand.currency || "NGN",
        appUrl,
        guestName: params.targetName || params.targetEmail,
        guestEmail: params.targetEmail,
        staffName: params.targetName || params.targetEmail,
        actionLink: params.actionLink,
        expiryDate: params.expiryInfo,
        reason: params.note,
      };

      const rendered = renderHotelEmailServerSide({
        variant: resolved.variant,
        context: renderCtx,
        settings: resolved.settings,
        language: resolved.language,
        usedDefaultLayout: false,
      });

      // Security guarantee: always preserve the single-use activation/reset link even if an admin omitted the CTA block
      let finalHtml = rendered.html;
      let finalText = rendered.text;
      if (params.actionLink && !finalHtml.includes(params.actionLink)) {
        const safeUrl = escapeHtml(params.actionLink);
        const fallbackBlock = `<div style="margin:20px auto;max-width:600px;padding:16px;background:#f4f4f5;border-radius:8px;text-align:center;font-family:Arial,sans-serif;font-size:13px;color:#18181b;"><p style="margin:0 0 10px 0;">Use this secure link to continue:</p><a href="${safeUrl}" style="display:inline-block;padding:10px 20px;background:#10b981;color:#ffffff;text-decoration:none;border-radius:6px;font-weight:700;">Continue Securely</a><p style="margin:10px 0 0 0;font-size:11px;word-break:break-all;color:#52525b;">${safeUrl}</p></div>`;
        finalHtml = finalHtml.includes("</body>")
          ? finalHtml.replace("</body>", `${fallbackBlock}</body>`)
          : `${finalHtml}${fallbackBlock}`;
      }
      if (params.actionLink && !finalText.includes(params.actionLink)) {
        finalText = `${finalText}\n\nSecure Link: ${params.actionLink}`;
      }

      return {
        subject: rendered.subject,
        html: finalHtml,
        text: finalText,
        fromName: rendered.fromName,
        replyTo: rendered.replyTo,
      };
    } catch (err) {
      console.warn(`[EMAIL CUSTOMIZATION] Fallback to default ${params.eventType} email:`, err);
      return null;
    }
  }

  // Helper: Build branded activation email HTML
  function buildActivationEmailHtml({
    hotelName,
    targetName,
    targetEmail,
    adminName,
    adminEmail,
    activationUrl,
    durationHours = '24 hours',
    formattedExpiry,
    note
  }: {
    hotelName: string;
    targetName: string;
    targetEmail: string;
    adminName: string;
    adminEmail: string;
    activationUrl: string;
    durationHours?: string;
    formattedExpiry?: string;
    note?: string;
  }) {
    const safeHotelName = escapeHtml(hotelName);
    const safeTargetName = escapeHtml(targetName || targetEmail);
    const safeAdminName = escapeHtml(adminName);
    const safeAdminEmail = escapeHtml(adminEmail);
    const safeActivationUrl = escapeHtml(activationUrl);
    const safeDurationHours = escapeHtml(durationHours);
    const safeFormattedExpiry = formattedExpiry ? escapeHtml(formattedExpiry) : '';
    const safeNote = note ? escapeHtml(note) : '';
    return `
      <!DOCTYPE html>
      <html>
      <head>
        <meta charset="utf-8">
        <meta name="viewport" content="width=device-width, initial-scale=1.0">
        <title>Activate Your Staff Account</title>
      </head>
      <body style="margin: 0; padding: 0; background-color: #09090b; font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif; color: #f4f4f5;">
        <table width="100%" cellpadding="0" cellspacing="0" style="background-color: #09090b; padding: 40px 20px;">
          <tr>
            <td align="center">
              <table width="600" cellpadding="0" cellspacing="0" style="background-color: #18181b; border: 1px solid #27272a; border-radius: 16px; overflow: hidden; box-shadow: 0 10px 25px rgba(0,0,0,0.5);">
                <!-- Header -->
                <tr>
                  <td style="padding: 32px 32px 24px; background: linear-gradient(135deg, #18181b 0%, #27272a 100%); border-bottom: 1px solid #27272a;">
                    <table width="100%">
                      <tr>
                        <td>
                          <div style="display: inline-block; padding: 8px 14px; background-color: rgba(16, 185, 129, 0.15); border: 1px solid rgba(16, 185, 129, 0.3); border-radius: 8px; color: #10b981; font-weight: bold; font-size: 12px; letter-spacing: 0.5px; text-transform: uppercase;">
                            Account Activation
                          </div>
                          <h1 style="margin: 16px 0 4px; font-size: 22px; font-weight: 700; color: #ffffff;">
                            Welcome to ${safeHotelName}
                          </h1>
                          <p style="margin: 0; font-size: 14px; color: #a1a1aa;">
                            Property Management System (PMS) Staff Onboarding
                          </p>
                        </td>
                      </tr>
                    </table>
                  </td>
                </tr>
                
                <!-- Body -->
                <tr>
                  <td style="padding: 32px;">
                    <p style="margin: 0 0 16px; font-size: 15px; line-height: 1.6; color: #e4e4e7;">
                      Hello <strong>${safeTargetName}</strong>,
                    </p>
                    <p style="margin: 0 0 20px; font-size: 14px; line-height: 1.6; color: #a1a1aa;">
                      Your Hotel Administrator <strong>${safeAdminName}</strong> (${safeAdminEmail}) has created your staff account for <strong>${safeHotelName}</strong>.
                    </p>

                    <div style="background-color: #27272a; border-left: 3px solid #10b981; padding: 14px 18px; border-radius: 6px; margin-bottom: 24px;">
                      <span style="font-size: 12px; font-weight: 700; color: #10b981; text-transform: uppercase;">Security Policy Note:</span>
                      <p style="margin: 6px 0 0; font-size: 13px; color: #d4d4d8; line-height: 1.5;">
                        Default passwords are not issued for security compliance. Before accessing the PMS, you must create your own personal password using this single-use activation link.
                      </p>
                    </div>

                    ${safeNote ? `
                      <div style="background-color: #27272a; border-left: 3px solid #3b82f6; padding: 12px 16px; border-radius: 6px; margin-bottom: 24px;">
                        <span style="font-size: 12px; font-weight: 600; color: #60a5fa; text-transform: uppercase;">Admin Note:</span>
                        <p style="margin: 4px 0 0; font-size: 13px; color: #d4d4d8; font-style: italic;">"${safeNote}"</p>
                      </div>
                    ` : ''}

                    <!-- Action Button -->
                    <table width="100%" cellpadding="0" cellspacing="0" style="margin: 28px 0;">
                      <tr>
                        <td align="center">
                          <a href="${safeActivationUrl}" style="display: inline-block; padding: 14px 36px; background-color: #10b981; color: #09090b; text-decoration: none; font-weight: 700; font-size: 15px; border-radius: 10px; box-shadow: 0 4px 14px rgba(16, 185, 129, 0.4);">
                            Activate Account & Set Password
                          </a>
                        </td>
                      </tr>
                    </table>

                    <!-- Security & Expiration Warning -->
                    <div style="background-color: rgba(245, 158, 11, 0.08); border: 1px solid rgba(245, 158, 11, 0.25); border-radius: 10px; padding: 16px; margin: 24px 0 16px;">
                      <table width="100%">
                        <tr>
                          <td width="24" valign="top" style="color: #f59e0b; font-size: 16px; padding-right: 10px;">⏳</td>
                          <td>
                            <p style="margin: 0; font-size: 13px; font-weight: 600; color: #fbbf24;">
                              Activation Link Expiration
                            </p>
                            <p style="margin: 4px 0 0; font-size: 12px; color: #fde68a; line-height: 1.5;">
                              This activation link is valid for <strong>${safeDurationHours}</strong>${safeFormattedExpiry ? ` (until <strong>${safeFormattedExpiry}</strong>)` : ''} and will automatically deactivate once used.
                            </p>
                          </td>
                        </tr>
                      </table>
                    </div>

                    <p style="margin: 24px 0 8px; font-size: 12px; color: #71717a;">
                      If the button above does not open, copy and paste this link into your browser:
                    </p>
                    <p style="margin: 0 0 24px; font-size: 12px; color: #10b981; word-break: break-all; background-color: #18181b; border: 1px solid #27272a; padding: 10px; border-radius: 6px;">
                      ${safeActivationUrl}
                    </p>
                    
                    <hr style="border: none; border-top: 1px solid #27272a; margin: 24px 0;">
                    
                    <p style="margin: 0; font-size: 12px; color: #71717a; line-height: 1.5;">
                      <strong>Security Notice:</strong> If you did not expect this invitation, please contact your hotel management team (${safeAdminEmail}).
                    </p>
                  </td>
                </tr>

                <!-- Footer -->
                <tr>
                  <td style="padding: 20px 32px; background-color: #121215; border-top: 1px solid #27272a; text-align: center;">
                    <p style="margin: 0; font-size: 11px; color: #71717a;">
                      © ${new Date().getFullYear()} ${safeHotelName} • Property Management System (PMS)
                    </p>
                  </td>
                </tr>
              </table>
            </td>
          </tr>
        </table>
      </body>
      </html>
    `;
  }

  // Bounded in-memory activation token registry for instant, resilient staff onboarding & password setup
  interface ActivationTokenEntry {
    email: string;
    name?: string;
    tempPass?: string;
    uid: string;
    hotelId: string;
    hotelName?: string;
    expiresAt: number;
  }
  const activeActivationTokens = new Map<string, ActivationTokenEntry>();
  const MAX_ACTIVE_ACTIVATION_TOKENS = 2000;

  function setBoundedActivationToken(tokenId: string, entry: ActivationTokenEntry) {
    const now = Date.now();
    if (activeActivationTokens.size >= MAX_ACTIVE_ACTIVATION_TOKENS) {
      for (const [k, v] of activeActivationTokens.entries()) {
        if (now > v.expiresAt) {
          activeActivationTokens.delete(k);
        }
      }
      while (activeActivationTokens.size >= MAX_ACTIVE_ACTIVATION_TOKENS) {
        const oldest = activeActivationTokens.keys().next().value;
        if (!oldest) break;
        activeActivationTokens.delete(oldest);
      }
    }
    activeActivationTokens.set(tokenId, entry);
  }

  // Helper: Look up user in Firebase Authentication by email
  async function lookupAuthUserByEmail(email: string): Promise<{ uid: string; email: string } | null> {
    const normalizedEmail = email.trim().toLowerCase();
    if (adminAuth) {
      try {
        const userRecord = await adminAuth.getUserByEmail(normalizedEmail);
        return { uid: userRecord.uid, email: userRecord.email || normalizedEmail };
      } catch (err: any) {
        if (err?.code !== 'auth/user-not-found') {
          console.warn('[FIREBASE AUTH ADMIN LOOKUP NOTICE]:', err?.message);
        }
      }
    }

    if (firebaseConfig?.apiKey) {
      try {
        const resp = await fetch(`https://identitytoolkit.googleapis.com/v1/accounts:lookup?key=${firebaseConfig.apiKey}`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ email: [normalizedEmail] })
        });
        const data = await resp.json();
        if (resp.ok && data?.users && data.users.length > 0) {
          return { uid: data.users[0].localId, email: data.users[0].email || normalizedEmail };
        }
      } catch (restErr) {
        console.warn('[FIREBASE AUTH REST LOOKUP NOTICE]:', restErr);
      }
    }
    return null;
  }

  // Helper: Create user in Firebase Authentication
  async function createStaffAuthUser(email: string, displayName?: string): Promise<{ uid: string; email: string; idToken?: string; tempPass?: string; isExisting?: boolean }> {
    const normalizedEmail = email.trim().toLowerCase();

    // 1. Try Firebase Admin SDK if configured with service account
    if (adminAuth) {
      try {
        const userRecord = await adminAuth.createUser({
          email: normalizedEmail,
          displayName: displayName || undefined,
          emailVerified: false,
        });
        console.log(`[FIREBASE AUTH ADMIN] User record created: ${userRecord.uid} (${normalizedEmail})`);
        return { uid: userRecord.uid, email: userRecord.email || normalizedEmail };
      } catch (adminErr: any) {
        if (adminErr?.code === 'auth/email-already-in-use') {
          const existing = await lookupAuthUserByEmail(normalizedEmail);
          if (existing) {
            console.log(`[FIREBASE AUTH ADMIN] User ${normalizedEmail} already exists in Auth with UID ${existing.uid}`);
            return { uid: existing.uid, email: existing.email, isExisting: true };
          }
          const err: any = new Error('The email address is already in use by another account in Firebase Authentication.');
          err.code = 'auth/email-already-in-use';
          throw err;
        }
        console.warn(`[FIREBASE AUTH ADMIN NOTICE] Admin SDK createUser had non-fatal error, falling back to REST:`, adminErr?.message);
      }
    }

    // 2. Identity Toolkit REST API Fallback
    if (!firebaseConfig?.apiKey) {
      throw new Error('Firebase configuration or API key is missing.');
    }

    const tempPass = 'Pms_' + Math.random().toString(36).substring(2, 10) + '!Z8#' + Math.random().toString(36).substring(2, 6);
    const resp = await fetch(`https://identitytoolkit.googleapis.com/v1/accounts:signUp?key=${firebaseConfig.apiKey}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        email: normalizedEmail,
        password: tempPass,
        returnSecureToken: true
      })
    });

    const data = await resp.json();
    if (!resp.ok) {
      if (data?.error?.message === 'EMAIL_EXISTS') {
        const existing = await lookupAuthUserByEmail(normalizedEmail);
        if (existing) {
          console.log(`[FIREBASE AUTH REST] User ${normalizedEmail} already exists in Auth with UID ${existing.uid}`);
          return { uid: existing.uid, email: existing.email, tempPass, isExisting: true };
        }
        const err: any = new Error('The email address is already in use by another account in Firebase Authentication.');
        err.code = 'auth/email-already-in-use';
        throw err;
      }
      throw new Error(data?.error?.message || 'Failed to create user in Firebase Authentication');
    }

    console.log(`[FIREBASE AUTH REST] User record created: ${data.localId} (${normalizedEmail})`);
    return { uid: data.localId, email: data.email || normalizedEmail, idToken: data.idToken, tempPass };
  }

  // Helper: Save user profile to Firestore using Bearer ID token or client SDK
  async function saveUserProfileToFirestore(
    uid: string,
    profileData: any,
    idToken?: string,
    isPartialUpdate = false
  ) {
    if (idToken && firebaseConfig?.projectId) {
      try {
        const dbId = firebaseConfig.firestoreDatabaseId || "(default)";
        const fields: Record<string, any> = {};
        const fieldPaths: string[] = [];
        for (const [key, val] of Object.entries(profileData)) {
          if (val === undefined) continue;
          fields[key] = encodeFirestoreValue(val);
          fieldPaths.push(key);
        }

        const maskQuery =
          (isPartialUpdate || fieldPaths.length > 0)
            ? `?${fieldPaths.map((p) => `updateMask.fieldPaths=${encodeURIComponent(p)}`).join("&")}`
            : "";
        const firestoreUrl = `https://firestore.googleapis.com/v1/projects/${firebaseConfig.projectId}/databases/${dbId}/documents/users/${encodeURIComponent(uid)}${maskQuery}`;

        const patchResp = await fetch(firestoreUrl, {
          method: 'PATCH',
          headers: {
            'Content-Type': 'application/json',
            'Authorization': `Bearer ${idToken}`
          },
          body: JSON.stringify({ fields })
        });

        if (patchResp.ok) {
          console.log(`[FIRESTORE REST WRITE] Successfully saved profile for user ${uid}`);
          return await patchResp.json();
        } else {
          console.warn("[FIRESTORE REST WRITE NOTICE]:", await patchResp.text());
        }
      } catch (restErr) {
        console.warn("[FIRESTORE REST WRITE ERROR]:", restErr);
      }
    }

    // Fallback: client SDK setDoc
    const { doc, setDoc } = await import('firebase/firestore');
    return await setDoc(doc(db, 'users', uid), profileData, { merge: true });
  }

  // Helper: Generate Firebase Password Reset / Activation Link
  async function generateStaffActivationLink(
    email: string, 
    baseUrl: string, 
    tokenId?: string, 
    tempPass?: string
  ): Promise<{ activationUrl: string; oobCode?: string; linkSource: 'firebase_admin' | 'firebase_oob' | 'direct_portal' }> {
    const normalizedEmail = email.trim().toLowerCase();
    const cleanBase = baseUrl ? baseUrl.replace(/\/$/, '') : 'http://localhost:3000';
    const continueUrl = `${cleanBase}/set-password?email=${encodeURIComponent(normalizedEmail)}${tokenId ? `&token=${tokenId}` : ''}${tempPass ? `&tp=${encodeURIComponent(tempPass)}` : ''}&mode=resetPassword`;
    const actionCodeSettings = {
      url: continueUrl,
      handleCodeInApp: true
    };

    // 1. Try Firebase Admin SDK generatePasswordResetLink if configured
    if (adminAuth) {
      try {
        const link = await adminAuth.generatePasswordResetLink(normalizedEmail, actionCodeSettings);
        console.log(`[FIREBASE AUTH ADMIN] Generated password reset link for: ${normalizedEmail}`);
        let oobCode: string | undefined;
        try {
          const parsed = new URL(link);
          oobCode = parsed.searchParams.get('oobCode') || undefined;
        } catch (e) {}
        return { activationUrl: link, oobCode, linkSource: 'firebase_admin' };
      } catch (adminErr: any) {
        console.warn(`[FIREBASE AUTH ADMIN NOTICE] generatePasswordResetLink notice:`, adminErr?.message);
      }
    }

    // 2. Identity Toolkit REST API sendOobCode (triggers official Firebase reset email)
    if (firebaseConfig?.apiKey) {
      try {
        await fetch(`https://identitytoolkit.googleapis.com/v1/accounts:sendOobCode?key=${firebaseConfig.apiKey}`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            requestType: 'PASSWORD_RESET',
            email: normalizedEmail,
            continueUrl
          })
        });
        console.log(`[FIREBASE AUTH REST] Dispatched official Firebase reset email to: ${normalizedEmail}`);
      } catch (oobErr) {
        console.warn('[FIREBASE AUTH REST] sendOobCode notice:', oobErr);
      }
    }

    // 3. Fallback direct in-app activation link with tokenId and temporary credentials
    const directUrl = `${cleanBase}/set-password?email=${encodeURIComponent(normalizedEmail)}${tokenId ? `&token=${tokenId}` : ''}${tempPass ? `&tp=${encodeURIComponent(tempPass)}` : ''}&mode=resetPassword`;
    return { activationUrl: directUrl, linkSource: 'direct_portal' };
  }

  // Health/status check for create-staff endpoint to avoid 405 Method Not Allowed on misdirected GET requests
  app.get("/api/auth/create-staff", (req, res) => {
    return res.status(200).json({ status: "ready", endpoint: "/api/auth/create-staff", allowedMethods: ["POST"] });
  });

  // API Route: Create Staff Account (Phase 1: Firebase Auth user + Staff Profile with firebase_uid + Activation link)
  app.post("/api/auth/create-staff", async (req, res) => {
    const caller = await requireAuth(req, res);
    if (!caller) return;

    const {
      hotelId,
      hotelName = "Hotel Property",
      email,
      fullName,
      phone,
      department = "General",
      employeeId,
      roleType = "base",
      baseRole = "frontDesk",
      customRoleId,
      roleLabel = "Front Desk",
      permissions = [],
      assignedModules = [],
      adminEmail = "Hotel Administrator",
      adminName = "Hotel Administrator",
      adminUid = "admin",
      baseUrl
    } = req.body;

    if (!hotelId || !email || !fullName) {
      return res.status(400).json({ error: "Missing required fields: hotelId, email, and fullName are mandatory." });
    }

    if (!isValidEmailAddress(email)) {
      return res.status(400).json({ error: "Invalid email address format." });
    }

    if (!isSafeIdentifier(hotelId)) {
      return res.status(400).json({ error: "Invalid hotelId identifier." });
    }

    if (!callerHasStaffManagement(caller, hotelId)) {
      return res.status(403).json({ error: "Forbidden: Staff management permission required for this hotel." });
    }

    if (req.body.assignedUserRole === 'superAdmin' && !isSuperAdminCaller(caller)) {
      return res.status(403).json({ error: "Forbidden: Only Super Administrators can assign the superAdmin role." });
    }

    if (!db) {
      return res.status(500).json({ error: "Database service is currently unavailable." });
    }

    const normalizedEmail = email.trim().toLowerCase();
    const effectiveAdminEmail = caller.email || adminEmail;
    const effectiveAdminUid = caller.uid || adminUid;
    const effectiveAdminName = caller.profile?.displayName || adminName || effectiveAdminEmail;
    const clientOrigin = resolveSafeAppOrigin(
      baseUrl,
      typeof req.headers.host === 'string' ? req.headers.host : undefined,
      typeof req.headers.origin === 'string' ? req.headers.origin : undefined,
      process.env.APP_URL,
      PORT,
      process.env.ALLOWED_ORIGINS
    );

    try {
      const { doc, getDoc, setDoc, collection, query, where, getDocs, addDoc, serverTimestamp } = await import('firebase/firestore');

      // 1. Create or link user in Firebase Authentication
      let authUser: { uid: string; email: string; idToken?: string; tempPass?: string; isExisting?: boolean };
      try {
        authUser = await createStaffAuthUser(normalizedEmail, fullName.trim());
      } catch (authErr: any) {
        if (authErr?.code === 'auth/email-already-in-use') {
          return res.status(409).json({
            error: `The email '${normalizedEmail}' is already registered in Firebase Authentication. Please use a different email or resend the password reset invitation.`,
            code: 'auth/email-already-in-use'
          });
        }
        throw authErr;
      }

      const firebase_uid = authUser.uid;

      // Multi-tenant check: ensure existing account does not belong to another hotel
      if (authUser.isExisting) {
        try {
          let exData: Record<string, any> | null = await fetchFirestoreDocViaRest(
            `users/${encodeURIComponent(firebase_uid)}`,
            caller.idToken
          );
          if (!exData) {
            const existingSnap = await getDoc(doc(db, 'users', firebase_uid));
            if (existingSnap.exists()) {
              exData = existingSnap.data();
            }
          }
          if (exData) {
            const exHotel = exData.hotelId || exData.hotel_id;
            if (exHotel && exHotel !== hotelId) {
              return res.status(409).json({
                error: `The email '${normalizedEmail}' is already associated with another hotel property (${exHotel}).`,
                code: 'auth/email-already-in-use-other-hotel'
              });
            }
          }
        } catch (exErr) {
          console.warn("[CREATE STAFF] Notice checking existing user document:", exErr);
        }
      }

      const callerRole = String(caller.profile?.role || '').trim();
      const callerCanAssignEmailModule =
        isSuperAdminCaller(caller) ||
        callerRole === 'hotelAdmin' ||
        callerRole === 'hotel_admin';
      const emailModulePerms = new Set(['view_email_templates', 'manage_email_templates']);

      let validatedCustomRoleId: string | undefined;
      if (roleType === 'custom' && customRoleId) {
        const trimmedCustomRoleId = String(customRoleId).trim();
        if (!isSafeIdentifier(trimmedCustomRoleId)) {
          return res.status(400).json({ error: "Invalid customRoleId." });
        }
        let roleData: Record<string, any> | null = await fetchFirestoreDocViaRest(
          `hotels/${encodeURIComponent(hotelId)}/customRoles/${encodeURIComponent(trimmedCustomRoleId)}`,
          caller.idToken
        );
        if (!roleData) {
          const roleSnap = await getDoc(doc(db, 'hotels', hotelId, 'customRoles', trimmedCustomRoleId));
          if (roleSnap.exists()) {
            roleData = roleSnap.data();
          }
        }
        if (!roleData) {
          return res.status(400).json({ error: "Invalid customRoleId for this hotel." });
        }
        const rolePerms = normalizePermissionList(roleData.permissions || []);
        if (!callerCanAssignEmailModule && rolePerms.some((p) => emailModulePerms.has(p))) {
          return res.status(403).json({
            error: "Forbidden: Only administrators can assign custom roles with email template permissions.",
          });
        }
        validatedCustomRoleId = trimmedCustomRoleId;
      }

      const tokenId = 'act_' + Math.random().toString(36).substring(2, 12) + '_' + Date.now();
      const now = new Date().toISOString();

      // Store in memory for instant, seamless staff password setup
      setBoundedActivationToken(tokenId, {
        email: normalizedEmail,
        name: fullName.trim(),
        tempPass: authUser.tempPass,
        uid: firebase_uid,
        hotelId,
        hotelName,
        expiresAt: Date.now() + 24 * 60 * 60 * 1000
      });

      // 2. Generate official Firebase activation / password reset link
      const linkResult = await generateStaffActivationLink(normalizedEmail, clientOrigin, tokenId, authUser.tempPass);
      const activationUrl = linkResult.activationUrl;

      // 3. Store activation token in passwordResetTokens for secure single-use validation & activation
      try {
        await setDoc(doc(db, 'passwordResetTokens', tokenId), {
          id: tokenId,
          tokenId,
          type: 'activation',
          targetUid: firebase_uid,
          targetEmail: normalizedEmail,
          targetName: fullName.trim(),
          hotelId,
          hotelName,
          tempPass: authUser.tempPass || null,
          isUsed: false,
          status: 'active',
          expiresAt: new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString(),
          createdAt: now,
          createdBy: adminEmail
        });
      } catch (tokenStoreErr) {
        console.warn("[CREATE STAFF] Notice storing passwordResetToken:", tokenStoreErr);
      }

      const assignedUserRole = req.body.assignedUserRole || (roleType === 'base' && baseRole === 'admin' ? 'hotelAdmin' : 'staff');
      const isHotelAdminRole = assignedUserRole === 'hotelAdmin';

      const normalizedInputPerms = normalizePermissionList(permissions);
      let sanitizedPermissions = isSuperAdminCaller(caller)
        ? normalizedInputPerms
        : normalizedInputPerms.filter((p) => p !== 'access_super_admin');
      if (!callerCanAssignEmailModule) {
        sanitizedPermissions = sanitizedPermissions.filter((p) => !emailModulePerms.has(p));
      }

      const sanitizedAssignedModules = Array.isArray(assignedModules)
        ? assignedModules.filter((m: any) => {
            if (m !== 'email_templates') return true;
            return sanitizedPermissions.some((p) => emailModulePerms.has(p));
          })
        : [];

      const resolvedAssignedModules = (sanitizedAssignedModules.length > 0)
        ? sanitizedAssignedModules
        : (sanitizedPermissions.length > 0
            ? Object.keys(MODULE_PERMISSION_MAP).filter(modId =>
                MODULE_PERMISSION_MAP[modId].some(p => sanitizedPermissions.includes(normalizePermissionToken(p)))
              )
            : (isHotelAdminRole ? Object.keys(MODULE_PERMISSION_MAP) : []));

      // 4. Save Staff Profile to application database explicitly linking firebase_uid
      const staffProfile = {
        uid: firebase_uid,
        firebase_uid: firebase_uid,
        email: normalizedEmail,
        hotelId,
        role: assignedUserRole,
        staffRole: roleType === 'base' ? baseRole : (isHotelAdminRole ? 'admin' : null),
        customRoleId: roleType === 'custom' ? (validatedCustomRoleId || null) : null,
        displayName: fullName.trim(),
        phoneNumber: phone?.trim() || null,
        department: typeof department === 'string' && department.trim() ? department.trim().slice(0, 100) : 'General',
        employeeId: employeeId?.trim() || null,
        status: 'pending_activation',
        isLocked: false,
        initialTempPass: authUser.tempPass || null,
        systemAuthSecret: authUser.tempPass || null,
        roles: isHotelAdminRole ? ['admin', 'hotelAdmin'] : (roleType === 'base' ? [baseRole] : [roleLabel]),
        permissions: sanitizedPermissions.length > 0 ? sanitizedPermissions : (isHotelAdminRole ? ['all'] : []),
        assignedModules: resolvedAssignedModules,
        activationLink: activationUrl,
        activationToken: tokenId,
        activationEmailSentAt: now,
        activationEmailSentBy: effectiveAdminEmail,
        createdAt: now,
        updatedAt: now
      };

      await saveUserProfileToFirestore(firebase_uid, staffProfile, caller.idToken || authUser.idToken);

      // If user has administrative role, ensure hotel document adminUIDs array contains their UID
      if (isHotelAdminRole) {
        try {
          const { arrayUnion, updateDoc: updateHotelDoc } = await import('firebase/firestore');
          await updateHotelDoc(doc(db, 'hotels', hotelId), {
            adminUIDs: arrayUnion(firebase_uid)
          });
        } catch (hotelUpdateErr) {
          console.warn("[CREATE ADMIN] Notice adding admin UID to hotel:", hotelUpdateErr);
        }
      }

      // 5. Dispatch branded activation email (respects customized staff_account_activation template if published)
      const customActivationEmail1 = await resolveCustomStaffAuthEmail({
        hotelId,
        eventType: "staff_account_activation",
        hotelName,
        targetName: fullName.trim(),
        targetEmail: normalizedEmail,
        adminName: effectiveAdminName,
        adminEmail: effectiveAdminEmail,
        actionLink: activationUrl,
        expiryInfo: "24 hours",
        bearerToken: caller.idToken,
      });

      const emailHtml =
        customActivationEmail1?.html ||
        buildActivationEmailHtml({
          hotelName,
          targetName: fullName.trim(),
          targetEmail: normalizedEmail,
          adminName: effectiveAdminName,
          adminEmail: effectiveAdminEmail,
          activationUrl,
          durationHours: '24 hours'
        });

      const emailResult = await dispatchEmailMessage({
        to: normalizedEmail,
        subject:
          customActivationEmail1?.subject ||
          (isHotelAdminRole
            ? `[ACTION REQUIRED] Activate your Administrator account - ${hotelName}`
            : `[ACTION REQUIRED] Activate your staff account - ${hotelName}`),
        html: emailHtml,
        fromName: customActivationEmail1?.fromName || `${hotelName} Administration`,
        replyTo:
          customActivationEmail1?.replyTo ||
          (isValidEmailAddress(effectiveAdminEmail) ? effectiveAdminEmail : undefined),
        idempotencyKey: `staff-activation:${tokenId}`,
      });

      // 6. Record Audit Log in Firestore
      try {
        await addDoc(collection(db, 'hotels', hotelId, 'auditLogs'), {
          action: isHotelAdminRole ? 'ADMIN_ACCOUNT_CREATED' : 'STAFF_ACCOUNT_CREATED',
          module: 'Staff Management',
          targetId: firebase_uid,
          targetEmail: normalizedEmail,
          targetName: fullName.trim(),
          performedBy: effectiveAdminEmail,
          performedByUid: effectiveAdminUid,
          details: `Created ${isHotelAdminRole ? 'administrator' : 'staff'} account for ${normalizedEmail} with role '${roleLabel}' in Firebase Auth (UID: ${firebase_uid}). Status set to Pending Activation.`,
          timestamp: serverTimestamp(),
          createdAt: now
        });
      } catch (logErr) {
        console.warn("Could not write audit log:", logErr);
      }

      return res.status(201).json({
        success: true,
        firebase_uid,
        user: redactSensitiveUserFields(staffProfile),
        activationLink: activationUrl,
        emailSent: emailResult.emailDispatched,
        previewUrl: emailResult.previewUrl || null,
        message: `Staff member created successfully in Firebase Auth with UID ${firebase_uid}. Account placed in Pending Activation.`
      });
    } catch (err: any) {
      console.error("[CREATE STAFF ERROR]:", err);
      res.setHeader('Content-Type', 'application/json');
      return res.status(500).json({ error: sanitizeErrorForClient(err, "Failed to create staff account.") });
    }
  });

  // API Route: Extend Grace Period for checked-in guest (Time-Sensitive Ad-Hoc Extension)
  app.post("/api/reservations/extend-grace-period", async (req, res) => {
    res.setHeader('Content-Type', 'application/json');
    const caller = await requireAuth(req, res);
    if (!caller) return;

    const {
      hotelId,
      reservationId,
      extensionMinutes = 60,
      reason = "Front Desk courtesy extension",
      staffUid = "staff",
      staffName = "Front Desk Staff"
    } = req.body;

    if (!hotelId || !reservationId) {
      return res.status(400).json({ error: "Missing required parameters: hotelId and reservationId are mandatory." });
    }

    if (!isSafeIdentifier(hotelId) || !isSafeIdentifier(reservationId)) {
      return res.status(400).json({ error: "Invalid identifier format." });
    }

    if (!callerIsHotelStaff(caller, hotelId)) {
      return res.status(403).json({ error: "Forbidden: You are not authorized to modify reservations for this hotel." });
    }
    if (
      !callerHasAnyPermission(
        caller,
        ["extend_stay", "edit_reservations", "check_out_guests", "override_checkout", "access_front_desk"],
        hotelId
      )
    ) {
      return res.status(403).json({ error: "Forbidden: Missing permission to extend checkout grace period." });
    }

    const effectiveStaffUid = caller.uid || staffUid;
    const effectiveStaffName = caller.profile?.displayName || caller.email || staffName;

    try {
      const { doc, getDoc, updateDoc, arrayUnion, addDoc, collection, serverTimestamp } = await import('firebase/firestore');

      const resRef = doc(db, 'hotels', hotelId, 'reservations', reservationId);
      const resSnap = await getDoc(resRef);
      if (!resSnap.exists()) {
        return res.status(404).json({ error: "Reservation not found in hotel records." });
      }
      const resData = resSnap.data();

      // Fetch hotel default checkout settings
      const hotelRef = doc(db, 'hotels', hotelId);
      const hotelSnap = await getDoc(hotelRef);
      const hotelData = hotelSnap.exists() ? hotelSnap.data() : {};

      const currentCustomMinutes = Number(resData.customGracePeriodMinutes || 0);
      const minutesToAdd = Math.min(1440, Math.max(15, Number(extensionMinutes) || 60));
      const newTotalCustomMinutes = currentCustomMinutes + minutesToAdd;

      const baseCheckoutTime = resData.approvedLateCheckoutTime || resData.checkOutTime || hotelData.defaultCheckOutTime || hotelData.settings?.checkout?.defaultTime || '12:00';
      const [h, m] = baseCheckoutTime.split(':').map(Number);
      const coutDate = resData.checkOut ? new Date(resData.checkOut) : new Date();
      const scheduledCheckoutDateTime = new Date(
        coutDate.getFullYear(),
        coutDate.getMonth(),
        coutDate.getDate(),
        isNaN(h) ? 12 : h,
        isNaN(m) ? 0 : m,
        0
      );

      const hotelGraceHours = hotelData.settings?.checkout?.gracePeriod !== undefined
        ? Number(hotelData.settings.checkout.gracePeriod) / 60
        : Number(hotelData.overstayGraceHours ?? 2);
      const hotelGraceMs = hotelGraceHours * 60 * 60 * 1000;

      const previousDeadlineMs = scheduledCheckoutDateTime.getTime() + hotelGraceMs + (currentCustomMinutes * 60 * 1000);
      const prospectiveDeadline = new Date(previousDeadlineMs + (minutesToAdd * 60 * 1000));
      const newEffectiveTimeStr = prospectiveDeadline.toTimeString().substring(0, 5);
      const nowIso = new Date().toISOString();

      const extensionRecord = {
        minutes: minutesToAdd,
        totalCustomMinutes: newTotalCustomMinutes,
        approvedBy: effectiveStaffName,
        approvedByUid: effectiveStaffUid,
        timestamp: nowIso,
        reason: String(reason).trim() || 'Front Desk courtesy extension',
        previousCheckoutDeadline: new Date(previousDeadlineMs).toISOString(),
        newEffectiveCheckoutTime: prospectiveDeadline.toISOString()
      };

      await updateDoc(resRef, {
        customGracePeriodMinutes: newTotalCustomMinutes,
        approvedLateCheckoutTime: newEffectiveTimeStr,
        effectiveCheckoutTime: prospectiveDeadline.toISOString(),
        gracePeriodApprovedBy: {
          uid: effectiveStaffUid,
          name: effectiveStaffName,
          timestamp: nowIso,
          reason: String(reason).trim() || 'Front Desk courtesy extension'
        },
        gracePeriodExtensionHistory: arrayUnion(extensionRecord)
      });

      // Write Audit Log and Activity Log
      try {
        const logData = {
          action: 'GRACE_PERIOD_EXTENDED',
          module: 'Reservations',
          reservationId,
          targetId: reservationId,
          performedBy: effectiveStaffName,
          performedByUid: effectiveStaffUid,
          details: `Extended grace period by +${minutesToAdd}m (Total custom: ${newTotalCustomMinutes}m) for Room ${resData.roomNumber || resData.roomId} (${resData.guestName}). New checkout deadline: ${newEffectiveTimeStr}. Reason: ${reason}`,
          timestamp: serverTimestamp(),
          createdAt: nowIso
        };
        await addDoc(collection(db, 'hotels', hotelId, 'auditLogs'), logData);
        await addDoc(collection(db, 'hotels', hotelId, 'activityLogs'), logData);
      } catch (logErr) {
        console.warn("[AUDIT LOG NOTICE]:", logErr);
      }

      // Additive: Send non-blocking late check-out / grace period extension email to the guest
      void (async () => {
        try {
          if (!validateEmailConfig().ok) return;
          let targetGuestEmail =
            typeof resData.guestEmail === "string" ? resData.guestEmail.trim() : "";
          if (!targetGuestEmail && typeof resData.guestId === "string" && isSafeIdentifier(resData.guestId)) {
            const gSnap = await getDoc(doc(db, "hotels", hotelId, "guests", resData.guestId));
            if (gSnap.exists() && typeof gSnap.data()?.email === "string") {
              targetGuestEmail = String(gSnap.data().email).trim();
            }
          }
          if (!isValidEmailAddress(targetGuestEmail)) return;
          const pref = isHotelEmailEventEnabled(hotelData, "reservation.stay_extended", "guest");
          if (!pref.enabled) return;

          const hotelBrand = resolveHotelBrandContext(hotelId, hotelData, getAppUrl());
          const guestName = String(resData.guestName || "Guest").trim() || "Guest";
          const graceRows: EmailSummaryRow[] = [
            { label: "Hotel", value: hotelBrand.hotelName },
            { label: "Guest", value: guestName },
            { label: "Booking Reference", value: reservationId.slice(0, 8).toUpperCase() },
            ...(resData.roomNumber ? [{ label: "Room", value: `Room ${String(resData.roomNumber)}` }] : []),
            { label: "Update Type", value: "Late Check-Out / Grace Period Approved" },
            { label: "Extension Granted", value: `+${minutesToAdd} minutes` },
            ...(resData.checkOut ? [{ label: "Check-Out Date", value: String(resData.checkOut) }] : []),
            { label: "New Check-Out Time", value: newEffectiveTimeStr },
            ...(String(reason || "").trim() ? [{ label: "Reason / Notes", value: String(reason).trim().slice(0, 200) }] : []),
          ];
          const renderedGrace = renderMultiTenantEmail("reservation.stay_extended", hotelBrand, {
            recipientName: guestName,
            title: "Late Check-Out Extension Approved",
            intro: `Your check-out time at ${hotelBrand.hotelName} has been extended. Please see your updated check-out schedule below.`,
            subjectOverride: `Late Check-Out Approved - ${hotelBrand.hotelName}`,
            rows: graceRows,
          });
          const graceKey = `grace:${hotelId}:${reservationId}:${newTotalCustomMinutes}`;
          await sendEmail({
            to: [targetGuestEmail],
            subject: renderedGrace.subject,
            html: renderedGrace.html,
            text: renderedGrace.text,
            fromName: renderedGrace.fromName,
            replyTo: renderedGrace.replyTo,
            idempotencyKey: graceKey,
            tags: [
              { name: "hotelId", value: hotelId },
              { name: "eventType", value: "reservation.stay_extended" },
              { name: "audience", value: "guest" },
              { name: "reservationId", value: reservationId },
            ],
          });
        } catch (emailErr) {
          console.warn("[GRACE PERIOD EMAIL NOTICE]:", emailErr);
        }
      })();

      return res.json({
        success: true,
        reservationId,
        customGracePeriodMinutes: newTotalCustomMinutes,
        effectiveCheckoutTime: prospectiveDeadline.toISOString(),
        approvedLateCheckoutTime: newEffectiveTimeStr,
        message: `Grace period extended by ${minutesToAdd} minutes. New checkout deadline is ${newEffectiveTimeStr}.`
      });
    } catch (err: any) {
      console.error("[EXTEND GRACE PERIOD ERROR]:", err);
      return res.status(500).json({ error: sanitizeErrorForClient(err, "Failed to extend grace period.") });
    }
  });

  // API Route: Resend Activation Link (Regenerate Firebase activation link and redispatch email)
  app.post("/api/auth/resend-activation-link", async (req, res) => {
    const caller = await requireAuth(req, res);
    if (!caller) return;

    const {
      hotelId,
      hotelName = "Hotel Property",
      targetUid,
      targetEmail,
      targetName,
      adminEmail = "Hotel Administrator",
      adminName = "Hotel Administrator",
      adminUid = "admin",
      baseUrl
    } = req.body;

    if (!hotelId || !targetEmail) {
      return res.status(400).json({ error: "Missing hotelId or targetEmail." });
    }

    if (!isSafeIdentifier(hotelId) || (targetUid && !isSafeIdentifier(targetUid)) || !isValidEmailAddress(targetEmail)) {
      return res.status(400).json({ error: "Invalid identifier or email format." });
    }

    if (!callerHasStaffManagement(caller, hotelId)) {
      return res.status(403).json({ error: "Forbidden: Staff management permission required." });
    }

    const normalizedEmail = targetEmail.trim().toLowerCase();
    const effectiveAdminEmail = caller.email || adminEmail;
    const effectiveAdminUid = caller.uid || adminUid;
    const effectiveAdminName = caller.profile?.displayName || adminName || effectiveAdminEmail;
    const clientOrigin = resolveSafeAppOrigin(
      baseUrl,
      typeof req.headers.host === 'string' ? req.headers.host : undefined,
      typeof req.headers.origin === 'string' ? req.headers.origin : undefined,
      process.env.APP_URL,
      PORT,
      process.env.ALLOWED_ORIGINS
    );

    try {
      let targetDocId = targetUid || null;
      let userDisplayName = targetName || null;

      // Try looking up UID if not supplied
      if (!targetDocId && adminAuth) {
        try {
          const userRecord = await adminAuth.getUserByEmail(normalizedEmail);
          targetDocId = userRecord.uid;
          if (!userDisplayName && userRecord.displayName) {
            userDisplayName = userRecord.displayName;
          }
        } catch (e) {}
      }

      if (!targetDocId && db) {
        try {
          const { collection, query, where, getDocs } = await import('firebase/firestore');
          const q = query(collection(db, 'users'), where('email', '==', normalizedEmail));
          const snap = await getDocs(q);
          if (!snap.empty) {
            targetDocId = snap.docs[0].id;
            const uData = snap.docs[0].data();
            if (!userDisplayName && uData.displayName) {
              userDisplayName = uData.displayName;
            }
          }
        } catch (e) {
          console.warn("[RESEND ACTIVATION] Notice during user lookup:", e);
        }
      }

      if (!targetDocId) {
        targetDocId = 'staff_' + normalizedEmail.replace(/[^a-zA-Z0-9]/g, '_');
      }

      // 2. Generate fresh Firebase password reset / activation link
      const tokenId = 'act_' + Math.random().toString(36).substring(2, 12) + '_' + Date.now();
      const linkResult = await generateStaffActivationLink(normalizedEmail, clientOrigin, tokenId);
      const activationUrl = linkResult.activationUrl;
      const now = new Date().toISOString();

      // Register in memory registry
      setBoundedActivationToken(tokenId, {
        email: normalizedEmail,
        name: userDisplayName || normalizedEmail,
        uid: targetDocId,
        hotelId,
        hotelName,
        expiresAt: Date.now() + 24 * 60 * 60 * 1000
      });

      // Try updating staff user document
      if (db && targetDocId) {
        try {
          const { updateDoc, doc } = await import('firebase/firestore');
          await updateDoc(doc(db, 'users', targetDocId), {
            activationLink: activationUrl,
            activationToken: tokenId,
            activationEmailSentAt: now,
            activationEmailSentBy: effectiveAdminEmail,
            updatedAt: now
          });
        } catch (uErr) {
          console.warn("[RESEND ACTIVATION] User doc update notice:", uErr);
        }
      }

      // 3. Dispatch activation email (respects customized staff_account_activation template if published)
      const customActivationEmail2 = await resolveCustomStaffAuthEmail({
        hotelId,
        eventType: "staff_account_activation",
        hotelName,
        targetName: userDisplayName || normalizedEmail,
        targetEmail: normalizedEmail,
        adminName: effectiveAdminName,
        adminEmail: effectiveAdminEmail,
        actionLink: activationUrl,
        expiryInfo: "24 hours",
        bearerToken: caller.idToken,
      });

      const emailHtml =
        customActivationEmail2?.html ||
        buildActivationEmailHtml({
          hotelName,
          targetName: userDisplayName || normalizedEmail,
          targetEmail: normalizedEmail,
          adminName: effectiveAdminName,
          adminEmail: effectiveAdminEmail,
          activationUrl,
          durationHours: '24 hours'
        });

      const emailResult = await dispatchEmailMessage({
        to: normalizedEmail,
        subject:
          customActivationEmail2?.subject ||
          `[ACTION REQUIRED] Activate your staff account - ${hotelName}`,
        html: emailHtml,
        fromName: customActivationEmail2?.fromName || `${hotelName} Administration`,
        replyTo:
          customActivationEmail2?.replyTo ||
          (isValidEmailAddress(effectiveAdminEmail) ? effectiveAdminEmail : undefined),
        idempotencyKey: `staff-resend:${tokenId}`,
      });

      // 4. Audit Log
      if (db) {
        try {
          const { collection, addDoc, serverTimestamp } = await import('firebase/firestore');
          await addDoc(collection(db, 'hotels', hotelId, 'auditLogs'), {
            action: 'ACTIVATION_EMAIL_RESENT',
            module: 'Staff Management',
            targetId: targetDocId,
            targetEmail: normalizedEmail,
            performedBy: effectiveAdminEmail,
            performedByUid: effectiveAdminUid,
            details: `Regenerated Firebase activation link and dispatched email to ${normalizedEmail}.`,
            timestamp: serverTimestamp(),
            createdAt: now
          });
        } catch (logErr) {}
      }

      return res.json({
        success: true,
        activationLink: activationUrl,
        emailSent: emailResult.emailDispatched,
        previewUrl: emailResult.previewUrl || null,
        message: `Fresh activation link generated and dispatched to ${normalizedEmail}.`
      });
    } catch (err: any) {
      console.error("[RESEND ACTIVATION ERROR]:", err);
      return res.status(500).json({ error: sanitizeErrorForClient(err, "Failed to resend activation link.") });
    }
  });

  // API Route: Validate Activation / Password Reset Token
  app.all("/api/auth/validate-token", async (req, res) => {
    const tokenId = (req.query.tokenId as string) || (req.body?.tokenId as string) || (req.query.token as string) || (req.body?.token as string);
    const email = (req.query.email as string) || (req.body?.email as string);

    if (!tokenId || !isSafeIdentifier(tokenId)) {
      return res.status(400).json({ valid: false, error: "Valid token ID is required." });
    }

    try {
      // 1. Check in-memory token registry (strict expiry enforcement)
      if (activeActivationTokens.has(tokenId)) {
        const mem = activeActivationTokens.get(tokenId)!;
        if (Date.now() > mem.expiresAt) {
          activeActivationTokens.delete(tokenId);
          return res.status(200).json({ valid: false, error: "This activation link has expired. Please request a new link." });
        }
        return res.status(200).json({
          valid: true,
          tokenData: {
            token: tokenId,
            tokenId,
            targetEmail: mem.email || email,
            targetUid: mem.uid,
            hotelId: mem.hotelId,
            status: 'active',
            type: 'activation',
            expiresAt: new Date(mem.expiresAt).toISOString()
          }
        });
      }

      // 2. Check Firestore tokens
      if (db) {
        const { doc, getDoc, updateDoc, collection, query, where, getDocs } = await import('firebase/firestore');

        // Check passwordResetTokens
        let snap = await getDoc(doc(db, 'passwordResetTokens', tokenId));
        let fromPasswordResetCol = snap.exists();
        if (!snap.exists()) {
          // Check activationTokens
          snap = await getDoc(doc(db, 'activationTokens', tokenId));
        }

        if (snap.exists()) {
          const data = snap.data();
          const tokenType: 'activation' | 'password_reset' =
            data.type || (fromPasswordResetCol ? 'password_reset' : 'activation');
          const linkKindLabel = tokenType === 'activation' ? 'activation' : 'password reset';

          if (data.status === 'revoked') {
            return res.status(200).json({ valid: false, error: `This ${linkKindLabel} link has been revoked by an administrator.` });
          }
          if (data.isUsed || data.status === 'used') {
            return res.status(200).json({ valid: false, error: `This ${linkKindLabel} link has already been used.` });
          }
          if (data.expiresAt) {
            const exp = new Date(data.expiresAt).getTime();
            if (!isNaN(exp) && Date.now() > exp) {
              const nowIso = new Date().toISOString();
              // Mark expired token and revert password_reset_pending user back to active
              if (tokenType === 'password_reset') {
                try {
                  await updateDoc(doc(db, 'passwordResetTokens', tokenId), {
                    status: 'expired',
                    updatedAt: nowIso
                  });
                } catch {}
                if (data.hotelId) {
                  try {
                    await updateDoc(doc(db, 'hotels', data.hotelId, 'passwordResetTokens', tokenId), {
                      status: 'expired',
                      updatedAt: nowIso
                    });
                  } catch {}
                }
                try {
                  let targetUidToRevert = data.targetUid || data.uid;
                  let userDocData: any = null;
                  if (targetUidToRevert) {
                    const uSnap = await getDoc(doc(db, 'users', targetUidToRevert));
                    if (uSnap.exists()) userDocData = uSnap.data();
                  } else if (data.targetEmail || data.email) {
                    const emailLookup = String(data.targetEmail || data.email).trim().toLowerCase();
                    const uq = query(collection(db, 'users'), where('email', '==', emailLookup));
                    const uqSnap = await getDocs(uq);
                    if (!uqSnap.empty) {
                      targetUidToRevert = uqSnap.docs[0].id;
                      userDocData = uqSnap.docs[0].data();
                    }
                  }
                  if (targetUidToRevert && userDocData?.status === 'password_reset_pending') {
                    // Only revert if this user has no newer unexpired active reset token
                    let hasNewerActiveToken = false;
                    if (data.hotelId && (data.targetEmail || data.email)) {
                      try {
                        const tq = query(
                          collection(db, 'hotels', data.hotelId, 'passwordResetTokens'),
                          where('targetEmail', '==', String(data.targetEmail || data.email).trim().toLowerCase())
                        );
                        const tqSnap = await getDocs(tq);
                        hasNewerActiveToken = tqSnap.docs.some((d) => {
                          if (d.id === tokenId) return false;
                          const td = d.data();
                          if (td.type === 'activation') return false;
                          if (td.isUsed || td.status === 'used' || td.status === 'revoked' || td.status === 'expired') return false;
                          const tExp = td.expiresAt ? new Date(td.expiresAt).getTime() : NaN;
                          return !isNaN(tExp) && tExp > Date.now();
                        });
                      } catch {}
                    }
                    if (!hasNewerActiveToken) {
                      await updateDoc(doc(db, 'users', targetUidToRevert), {
                        status: 'active',
                        passwordResetTokenId: null,
                        passwordResetExpiresAt: null,
                        updatedAt: nowIso
                      });
                    }
                  }
                } catch (revertErr) {
                  console.warn("[VALIDATE TOKEN] Expired status revert notice:", revertErr);
                }
                return res.status(200).json({
                  valid: false,
                  error: "This password reset link has expired. Your account status has returned to active so an administrator can issue a new reset link."
                });
              }
              return res.status(200).json({ valid: false, error: "This activation link has expired. Please request a new link." });
            }
          }
          return res.status(200).json({
            valid: true,
            tokenData: {
              id: tokenId,
              token: tokenId,
              tokenId,
              targetEmail: data.targetEmail || data.email || email,
              targetUid: data.targetUid || data.uid,
              targetName: data.targetName || '',
              hotelId: data.hotelId,
              hotelName: data.hotelName || '',
              isUsed: Boolean(data.isUsed),
              status: data.status || 'active',
              type: tokenType,
              createdAt: data.createdAt || '',
              expiresAt: data.expiresAt || new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString()
            }
          });
        }

        // Fallback: match exact stored activationToken on user document (never accept arbitrary unverified tokens)
        if (email && isValidEmailAddress(email)) {
          const q = query(collection(db, 'users'), where('email', '==', email.trim().toLowerCase()));
          const userSnap = await getDocs(q);
          if (!userSnap.empty) {
            const userData = userSnap.docs[0].data();
            if (userData.activationToken === tokenId || userData.activationTokenId === tokenId) {
              return res.status(200).json({
                valid: true,
                tokenData: {
                  id: tokenId,
                  token: tokenId,
                  tokenId,
                  targetEmail: userData.email,
                  targetUid: userSnap.docs[0].id,
                  hotelId: userData.hotelId,
                  status: 'active',
                  type: 'activation',
                  expiresAt: userData.activationLinkExpiresAt || new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString()
                }
              });
            }
          }
        }
      }

      return res.status(200).json({ valid: false, error: "Activation token not found or invalid." });
    } catch (e: any) {
      console.warn("[VALIDATE TOKEN] Check error:", e);
      return res.status(500).json({ valid: false, error: "Unable to validate activation token." });
    }
  });

  // API Route: Activate Staff User (Phase 2 completion: updates database status to 'active' & verified)
  app.post("/api/auth/activate-staff-user", async (req, res) => {
    const { email, firebase_uid, password, oobCode, tokenId, tp } = req.body;

    if (!email && !firebase_uid) {
      return res.status(400).json({ error: "Missing email or firebase_uid for activation." });
    }
    if (firebase_uid && !isSafeIdentifier(firebase_uid)) {
      return res.status(400).json({ error: "Invalid firebase_uid format." });
    }
    if (tokenId && !isSafeIdentifier(tokenId)) {
      return res.status(400).json({ error: "Invalid tokenId format." });
    }
    if (email && !isValidEmailAddress(email)) {
      return res.status(400).json({ error: "Invalid email format." });
    }

    if (!db) {
      return res.status(500).json({ error: "Database service is currently unavailable." });
    }

    const caller = await verifyFirebaseTokenAndCaller(req, false);

    try {
      const { doc, getDoc, updateDoc, collection, query, where, getDocs, addDoc, serverTimestamp } = await import('firebase/firestore');
      const now = new Date().toISOString();
      let targetDocId = firebase_uid;
      let userDocData: any = null;

      if (targetDocId) {
        try {
          const snap = await getDoc(doc(db, 'users', targetDocId));
          if (snap.exists()) {
            userDocData = snap.data();
          }
        } catch (e) {
          console.warn("Could not fetch user by doc ID:", e);
        }
      }

      if (!userDocData && email) {
        try {
          const q = query(collection(db, 'users'), where('email', '==', email.trim().toLowerCase()));
          const snap = await getDocs(q);
          if (!snap.empty) {
            targetDocId = snap.docs[0].id;
            userDocData = snap.docs[0].data();
          }
        } catch (e) {
          console.warn("Could not query user by email:", e);
        }
      }

      if (!targetDocId) {
        targetDocId = firebase_uid;
      }

      // 1. Resolve tempPass, UID, and verify authorization/proof
      let resolvedTempPass: string | null = null;
      let effectiveEmail = email ? email.trim().toLowerCase() : (userDocData?.email?.toLowerCase() || null);
      let hasValidProof = false;

      // Proof 1: Caller already verified Firebase ID token for target account
      if (caller && ((targetDocId && caller.uid === targetDocId) || (effectiveEmail && caller.email?.toLowerCase() === effectiveEmail))) {
        hasValidProof = true;
      }

      if (tokenId && activeActivationTokens.has(tokenId)) {
        const memToken = activeActivationTokens.get(tokenId)!;
        if (Date.now() <= memToken.expiresAt) {
          const emailMatches = !effectiveEmail || memToken.email?.toLowerCase() === effectiveEmail;
          const uidMatches = !targetDocId || memToken.uid === targetDocId;
          if (emailMatches && uidMatches) {
            hasValidProof = true;
          }
        }
        resolvedTempPass = memToken.tempPass || null;
        if (!targetDocId && memToken.uid) {
          targetDocId = memToken.uid;
        }
        if (!effectiveEmail && memToken.email) {
          effectiveEmail = memToken.email;
        }
      }

      if (tokenId && db) {
        try {
          let tokenSnap = await getDoc(doc(db, 'passwordResetTokens', tokenId));
          if (!tokenSnap.exists()) {
            tokenSnap = await getDoc(doc(db, 'activationTokens', tokenId));
          }
          if (tokenSnap.exists()) {
            const tokData = tokenSnap.data();
            const isRevoked = tokData.status === 'revoked';
            const isUsed = Boolean(tokData.isUsed) || tokData.status === 'used';
            const expiryMs = tokData.expiresAt ? new Date(tokData.expiresAt).getTime() : NaN;
            const isExpired = !isNaN(expiryMs) && Date.now() > expiryMs;
            const tokEmail = (tokData.targetEmail || tokData.email || '').toLowerCase();
            const tokUid = tokData.targetUid || tokData.uid;
            const matchesTarget = (!effectiveEmail || !tokEmail || tokEmail === effectiveEmail) && (!targetDocId || !tokUid || tokUid === targetDocId);

            if (!isRevoked && !isUsed && !isExpired && matchesTarget) {
              hasValidProof = true;
            }
            if (!resolvedTempPass && tokData.tempPass) {
              resolvedTempPass = tokData.tempPass;
            }
            if (!targetDocId && tokUid) {
              targetDocId = tokUid;
            }
            if (!effectiveEmail && tokEmail) {
              effectiveEmail = tokEmail;
            }
          }
        } catch (tokErr) {
          console.warn("[ACTIVATE] Could not read token for tempPass:", tokErr);
        }
      }

      if (!resolvedTempPass && tp && (userDocData?.initialTempPass === tp || userDocData?.temporaryPassword === tp || hasValidProof)) {
        resolvedTempPass = tp;
        if (userDocData?.status === 'pending_activation' && (userDocData?.initialTempPass === tp || userDocData?.temporaryPassword === tp)) {
          hasValidProof = true;
        }
      }
      if (!resolvedTempPass && userDocData?.initialTempPass) {
        resolvedTempPass = userDocData.initialTempPass;
      }
      if (!resolvedTempPass && userDocData?.temporaryPassword) {
        resolvedTempPass = userDocData.temporaryPassword;
      }

      // Proof 3/4: Verify oobCode or newly confirmed password against Firebase Auth
      let updatedUserToken: string | null = null;
      let oobResetAttempted = false;

      if (!hasValidProof && password && oobCode && firebaseConfig?.apiKey) {
        try {
          const resetRes = await fetch(`https://identitytoolkit.googleapis.com/v1/accounts:resetPassword?key=${firebaseConfig.apiKey}`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ oobCode, newPassword: password })
          });
          const resetData = await resetRes.json();
          if (resetRes.ok && (!effectiveEmail || !resetData?.email || resetData.email.toLowerCase() === effectiveEmail)) {
            hasValidProof = true;
            oobResetAttempted = true;
            if (resetData?.idToken) {
              updatedUserToken = resetData.idToken;
            }
          }
        } catch (resetErr) {
          console.warn("[FIREBASE AUTH REST] oobCode verification notice:", resetErr);
        }
      }

      if (!hasValidProof && password && effectiveEmail && firebaseConfig?.apiKey && (userDocData?.status === 'pending_activation' || userDocData?.status === 'password_reset_pending')) {
        try {
          const verifyPwRes = await fetch(`https://identitytoolkit.googleapis.com/v1/accounts:signInWithPassword?key=${firebaseConfig.apiKey}`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ email: effectiveEmail, password, returnSecureToken: true })
          });
          const verifyPwData = await verifyPwRes.json();
          if (verifyPwRes.ok && verifyPwData?.idToken) {
            hasValidProof = true;
            updatedUserToken = verifyPwData.idToken;
          }
        } catch {
          // Ignore network error
        }
      }

      if (!hasValidProof) {
        return res.status(401).json({ error: "Valid activation token, verification code, or authenticated session required." });
      }

      if (adminAuth && password && targetDocId) {
        try {
          await adminAuth.updateUser(targetDocId, {
            password: password,
            emailVerified: true
          });
          console.log(`[FIREBASE AUTH ADMIN] Updated password for user ${targetDocId}`);
        } catch (adminPwErr) {
          console.warn("[FIREBASE AUTH ADMIN] updateUser password notice:", adminPwErr);
        }
      } else if (!oobResetAttempted && password && oobCode && firebaseConfig?.apiKey) {
        // Update password via Identity Toolkit REST resetPassword with oobCode
        try {
          const resetRes = await fetch(`https://identitytoolkit.googleapis.com/v1/accounts:resetPassword?key=${firebaseConfig.apiKey}`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ oobCode, newPassword: password })
          });
          const resetData = await resetRes.json();
          if (resetData?.idToken) {
            updatedUserToken = resetData.idToken;
          }
          console.log(`[FIREBASE AUTH REST] Password reset via oobCode for user ${effectiveEmail || targetDocId}`);
        } catch (resetErr) {
          console.warn("[FIREBASE AUTH REST] resetPassword notice:", resetErr);
        }
      } else if (!updatedUserToken && password && effectiveEmail && resolvedTempPass && firebaseConfig?.apiKey) {
        // Update password via Identity Toolkit REST signInWithPassword + update
        try {
          const signInRes = await fetch(`https://identitytoolkit.googleapis.com/v1/accounts:signInWithPassword?key=${firebaseConfig.apiKey}`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ email: effectiveEmail, password: resolvedTempPass, returnSecureToken: true })
          });
          const signInData = await signInRes.json();
          if (signInData?.idToken) {
            const updateRes = await fetch(`https://identitytoolkit.googleapis.com/v1/accounts:update?key=${firebaseConfig.apiKey}`, {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ idToken: signInData.idToken, password: password, returnSecureToken: true })
            });
            const updateData = await updateRes.json();
            if (updateData?.idToken) {
              updatedUserToken = updateData.idToken;
            }
            console.log(`[FIREBASE AUTH REST] Updated password for user ${effectiveEmail}`);
          }
        } catch (restPwErr) {
          console.warn("[FIREBASE AUTH REST] Password update notice:", restPwErr);
        }
      }

      // Update user document to active & verified
      const updatePayload = {
        status: 'active',
        isVerified: true,
        emailVerified: true,
        temporaryPassword: null,
        initialPassword: null,
        initialTempPass: null,
        systemAuthSecret: password || userDocData?.systemAuthSecret || resolvedTempPass || null,
        forcePasswordChange: false,
        passwordChangedAt: now,
        passwordChangedBy: effectiveEmail || userDocData?.email || 'user',
        updatedAt: now
      };

      if (targetDocId) {
        try {
          await updateDoc(doc(db, 'users', targetDocId), updatePayload);
        } catch (updateErr) {
          console.warn("[ACTIVATE] updateDoc warning, attempting authenticated REST write:", updateErr);
          try {
            await saveUserProfileToFirestore(targetDocId, {
              ...(userDocData || {}),
              ...updatePayload
            }, updatedUserToken || undefined);
          } catch (restErr) {
            console.warn("[ACTIVATE] REST write notice:", restErr);
          }
        }

        // If user is a hotelAdmin, ensure their UID is recorded in the hotel's adminUIDs array
        if ((userDocData?.role === 'hotelAdmin' || userDocData?.role === 'admin') && userDocData?.hotelId && userDocData.hotelId !== 'system') {
          try {
            const { arrayUnion, updateDoc: updateHotelDoc } = await import('firebase/firestore');
            await updateHotelDoc(doc(db, 'hotels', userDocData.hotelId), {
              adminUIDs: arrayUnion(targetDocId)
            });
          } catch (adminUidErr) {
            console.warn("[ACTIVATE ADMIN] Notice appending admin UID to hotel:", adminUidErr);
          }
        }
      }

      // If tokenId was provided, mark it as used and clear from memory
      if (tokenId) {
        activeActivationTokens.delete(tokenId);
        await updateDoc(doc(db, 'passwordResetTokens', tokenId), {
          isUsed: true,
          status: 'used',
          usedAt: now,
          updatedAt: now
        }).catch(() => {});
      }

      // Record in audit log
      const hotelId = userDocData?.hotelId;
      if (hotelId && hotelId !== 'system') {
        try {
          await addDoc(collection(db, 'hotels', hotelId, 'auditLogs'), {
            action: (userDocData?.role === 'hotelAdmin' || userDocData?.role === 'admin') ? 'ADMIN_ACTIVATION_COMPLETED' : 'STAFF_ACTIVATION_COMPLETED',
            module: 'Staff Security',
            targetId: targetDocId,
            targetEmail: userDocData?.email || email,
            details: `User ${userDocData?.email || email} (UID: ${targetDocId}) activated their account and set their password. Account status transitioned from Pending Activation to Active.`,
            timestamp: serverTimestamp(),
            createdAt: now
          });
        } catch (logErr) {}
      }

      return res.json({
        success: true,
        firebase_uid: targetDocId,
        message: "Account successfully activated and verified. User is now Active."
      });
    } catch (err: any) {
      console.error("[ACTIVATE STAFF ERROR]:", err);
      return res.status(500).json({ error: sanitizeErrorForClient(err, "Failed to activate staff account.") });
    }
  });

  // API Route: Update Staff User Permissions & Modules in real-time
  app.post("/api/auth/update-user-permissions", async (req, res) => {
    const caller = await requireAuth(req, res);
    if (!caller) return;

    try {
      const {
        uid,
        email,
        hotelId,
        permissions = [],
        assignedModules = [],
        customRoleId,
        staffRole,
        department,
        adminEmail = "Administrator",
        adminUid = "admin"
      } = req.body;

      if (!uid || !hotelId || !isSafeIdentifier(uid) || !isSafeIdentifier(hotelId)) {
        return res.status(400).json({ error: "Valid uid and hotelId are required." });
      }

      if (!callerHasStaffManagement(caller, hotelId)) {
        return res.status(403).json({ error: "Forbidden: Staff management permission required." });
      }

      if (!db) {
        return res.status(500).json({ error: "Database connection not initialized." });
      }

      const { doc, getDoc, updateDoc, addDoc, collection, serverTimestamp } = await import('firebase/firestore');

      // Enforce multi-tenant target check: ensure target user belongs to caller's hotel (REST with caller Bearer token + SDK fallback)
      let targetData: Record<string, any> | null = null;
      if (firebaseConfig?.projectId && caller.idToken) {
        try {
          const dbId = firebaseConfig.firestoreDatabaseId || "(default)";
          const targetUrl = `https://firestore.googleapis.com/v1/projects/${firebaseConfig.projectId}/databases/${dbId}/documents/users/${encodeURIComponent(uid)}`;
          const targetResp = await fetch(targetUrl, {
            headers: { Authorization: `Bearer ${caller.idToken}` }
          });
          if (targetResp.ok) {
            const targetDoc = await targetResp.json();
            if (targetDoc?.fields) {
              targetData = {};
              for (const [k, v] of Object.entries(targetDoc.fields)) {
                targetData[k] = decodeFirestoreValue(v);
              }
            }
          }
        } catch {
          // Fall through to SDK lookup
        }
      }
      if (!targetData) {
        const targetSnap = await getDoc(doc(db, 'users', uid));
        if (targetSnap.exists()) {
          targetData = targetSnap.data();
        }
      }
      if (!targetData) {
        return res.status(404).json({ error: "Target user profile not found." });
      }

      const targetHotel = targetData.hotelId || targetData.hotel_id;
      if (!isSuperAdminCaller(caller) && targetHotel && targetHotel !== hotelId) {
        return res.status(403).json({ error: "Forbidden: Cross-tenant user modification is prohibited." });
      }
      if (targetData.role === 'superAdmin' && !isSuperAdminCaller(caller)) {
        return res.status(403).json({ error: "Forbidden: Cannot modify Super Administrator permissions." });
      }

      const callerRole = String(caller.profile?.role || '').trim();
      const callerCanAssignEmailModule =
        isSuperAdminCaller(caller) ||
        callerRole === 'hotelAdmin' ||
        callerRole === 'hotel_admin';

      const emailModulePerms = new Set(['view_email_templates', 'manage_email_templates']);

      let hasCustomRoleUpdate = false;
      let resolvedCustomRoleId: string | null = null;
      if (customRoleId !== undefined) {
        hasCustomRoleUpdate = true;
        if (customRoleId === null || String(customRoleId).trim() === '') {
          resolvedCustomRoleId = null;
        } else if (typeof customRoleId === 'string' && isSafeIdentifier(customRoleId.trim())) {
          const trimmedRoleId = customRoleId.trim();
          let roleData: Record<string, any> | null = await fetchFirestoreDocViaRest(
            `hotels/${encodeURIComponent(hotelId)}/customRoles/${encodeURIComponent(trimmedRoleId)}`,
            caller.idToken
          );
          if (!roleData) {
            const roleSnap = await getDoc(doc(db, 'hotels', hotelId, 'customRoles', trimmedRoleId));
            if (roleSnap.exists()) {
              roleData = roleSnap.data();
            }
          }
          if (!roleData) {
            return res.status(400).json({ error: "Invalid customRoleId for this hotel." });
          }
          const rolePerms = normalizePermissionList(roleData.permissions || []);
          if (!callerCanAssignEmailModule && rolePerms.some((p) => emailModulePerms.has(p))) {
            return res.status(403).json({ error: "Forbidden: Only administrators can assign custom roles with email template permissions." });
          }
          resolvedCustomRoleId = trimmedRoleId;
        } else {
          return res.status(400).json({ error: "Invalid customRoleId." });
        }
      }

      const allowedStaffRoles = new Set(['frontDesk', 'housekeeper', 'maintenance', 'accountant', 'manager', 'admin']);
      let validatedStaffRole: string | undefined;
      if (staffRole !== undefined && staffRole !== null && String(staffRole).trim() !== '') {
        const trimmedStaffRole = String(staffRole).trim();
        if (!allowedStaffRoles.has(trimmedStaffRole)) {
          return res.status(400).json({ error: "Invalid staffRole." });
        }
        if (trimmedStaffRole === 'admin' && !callerCanAssignEmailModule && targetData.role !== 'hotelAdmin') {
          return res.status(403).json({ error: "Forbidden: Only administrators can assign the admin staff role." });
        }
        validatedStaffRole = trimmedStaffRole;
      }

      let validatedDepartment: string | undefined;
      if (department !== undefined && department !== null) {
        if (typeof department !== 'string') {
          return res.status(400).json({ error: "Invalid department value." });
        }
        const trimmedDept = department.trim().slice(0, 100);
        if (trimmedDept) {
          validatedDepartment = trimmedDept;
        }
      }

      const rawPerms = normalizePermissionList(permissions);
      const existingTargetPerms = normalizePermissionList(targetData.permissions || []);
      const preservedEmailPerms = existingTargetPerms.filter((p) => emailModulePerms.has(p));

      let sanitizedPermissions = isSuperAdminCaller(caller)
        ? rawPerms
        : rawPerms.filter((p) => p !== 'access_super_admin');

      if (!callerCanAssignEmailModule) {
        // Non-admin staff cannot grant or revoke Email Templates permissions; preserve target's existing state
        sanitizedPermissions = Array.from(
          new Set([
            ...sanitizedPermissions.filter((p) => !emailModulePerms.has(p)),
            ...preservedEmailPerms,
          ])
        );
      }

      const sanitizedAssignedModules = Array.isArray(assignedModules)
        ? assignedModules.filter((m: any) => {
            if (m !== 'email_templates') return true;
            return sanitizedPermissions.some((p) => emailModulePerms.has(p));
          })
        : [];

      const resolvedAssignedModules = (sanitizedAssignedModules.length > 0)
        ? sanitizedAssignedModules
        : (sanitizedPermissions.length > 0
            ? Object.keys(MODULE_PERMISSION_MAP).filter(modId =>
                MODULE_PERMISSION_MAP[modId].some(p => sanitizedPermissions.includes(normalizePermissionToken(p)))
              )
            : []);

      const now = new Date().toISOString();
      const updateData: any = {
        permissions: sanitizedPermissions,
        assignedModules: resolvedAssignedModules,
        ...(hasCustomRoleUpdate ? { customRoleId: resolvedCustomRoleId } : {}),
        ...(validatedStaffRole ? { staffRole: validatedStaffRole } : {}),
        ...(validatedDepartment ? { department: validatedDepartment } : {}),
        updatedAt: now
      };

      // 1. Direct Firestore write (SDK primary, authenticated REST partial PATCH fallback)
      try {
        const userRef = doc(db, 'users', uid);
        await updateDoc(userRef, updateData);
      } catch (sdkErr) {
        console.warn("[UPDATE PERMS] SDK update warning, falling back to REST write:", sdkErr);
        await saveUserProfileToFirestore(uid, updateData, caller.idToken, true);
      }

      // 2. Audit log
      if (hotelId && hotelId !== 'system') {
        try {
          await addDoc(collection(db, 'hotels', hotelId, 'auditLogs'), {
            action: 'UPDATE_STAFF_PERMISSIONS',
            module: 'Staff Security',
            targetId: uid,
            targetEmail: email || targetData.email || null,
            performedBy: caller.email || adminEmail,
            performedByUid: caller.uid || adminUid,
            details: `Updated assigned modules (${(resolvedAssignedModules || []).join(', ')}) and permissions (${sanitizedPermissions.length} capabilities) for staff member ${email || uid}`,
            timestamp: serverTimestamp()
          });
        } catch (auditErr) {
          console.warn("[UPDATE PERMS] Audit log notice:", auditErr);
        }
      }

      console.log(`[UPDATE PERMS] Successfully updated modules & permissions for user ${uid} (${email || ''})`);
      return res.status(200).json({
        success: true,
        uid,
        permissionsCount: sanitizedPermissions.length,
        assignedModules: resolvedAssignedModules,
        ...(hasCustomRoleUpdate ? { customRoleId: resolvedCustomRoleId } : {}),
        ...(validatedStaffRole ? { staffRole: validatedStaffRole } : {}),
        ...(validatedDepartment ? { department: validatedDepartment } : {}),
      });
    } catch (err: any) {
      console.error("[UPDATE PERMS] Failed to update user permissions:", err);
      return res.status(500).json({ error: sanitizeErrorForClient(err, "Failed to update permissions.") });
    }
  });

  // API Route: Synchronize user password credential for server-side auth lifecycle management
  app.post("/api/auth/sync-user-password", async (req, res) => {
    const caller = await requireAuth(req, res);
    if (!caller) return;

    const { uid, email, password, previousPassword } = req.body;
    if ((!uid && !email) || !password) {
      return res.status(400).json({ error: "Missing uid/email or password." });
    }
    if (uid && !isSafeIdentifier(uid)) {
      return res.status(400).json({ error: "Invalid uid format." });
    }
    if (email && !isValidEmailAddress(email)) {
      return res.status(400).json({ error: "Invalid email format." });
    }

    if (!db) {
      return res.status(500).json({ error: "Database service unavailable." });
    }

    try {
      const { doc, getDoc, updateDoc, collection, query, where, getDocs } = await import('firebase/firestore');
      const now = new Date().toISOString();
      let targetDocId = uid;
      let targetData: any = null;
      const normalizedEmail = email ? email.trim().toLowerCase() : null;

      if (targetDocId) {
        const snap = await getDoc(doc(db, 'users', targetDocId));
        if (snap.exists()) {
          targetData = snap.data();
        }
      } else if (normalizedEmail) {
        const q = query(collection(db, 'users'), where('email', '==', normalizedEmail));
        const snap = await getDocs(q);
        if (!snap.empty) {
          targetDocId = snap.docs[0].id;
          targetData = snap.docs[0].data();
        }
      }

      const isSelf =
        (targetDocId && caller.uid === targetDocId) ||
        (normalizedEmail && caller.email?.toLowerCase() === normalizedEmail);
      const targetHotelId = targetData?.hotelId || targetData?.hotel_id;
      const isAuthorizedAdmin =
        isSuperAdminCaller(caller) ||
        (targetHotelId && callerHasStaffManagement(caller, targetHotelId) && targetData?.role !== 'superAdmin');

      if (!isSelf && !isAuthorizedAdmin) {
        return res.status(403).json({ error: "Forbidden: Not authorized to synchronize credentials for this user." });
      }

      // Update user doc in Firestore
      if (targetDocId) {
        await updateDoc(doc(db, 'users', targetDocId), {
          systemAuthSecret: password,
          updatedAt: now
        }).catch(() => {});
      }

      // If adminAuth is available, update in Firebase Auth
      if (adminAuth && targetDocId) {
        try {
          await adminAuth.updateUser(targetDocId, { password });
        } catch (e) {}
      } else if (normalizedEmail && previousPassword && firebaseConfig?.apiKey) {
        try {
          const sRes = await fetch(`https://identitytoolkit.googleapis.com/v1/accounts:signInWithPassword?key=${firebaseConfig.apiKey}`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ email: normalizedEmail, password: previousPassword, returnSecureToken: true })
          });
          const sData = await sRes.json();
          if (sData?.idToken) {
            await fetch(`https://identitytoolkit.googleapis.com/v1/accounts:update?key=${firebaseConfig.apiKey}`, {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ idToken: sData.idToken, password, returnSecureToken: true })
            });
          }
        } catch (e) {}
      }

      return res.json({ success: true, message: "Credential synchronized." });
    } catch (err: any) {
      console.error("[SYNC PASSWORD ERROR]:", err);
      return res.status(500).json({ error: sanitizeErrorForClient(err, "Failed to synchronize credentials.") });
    }
  });

  // API Route: Send Tracking Code & Admin Registration Invitation via Email
  app.post("/api/admin/send-tracking-code", async (req, res) => {
    res.setHeader('Content-Type', 'application/json');
    const caller = await requireAuth(req, res);
    if (!caller) return;

    if (!isSuperAdminCaller(caller)) {
      return res.status(403).json({ error: "Forbidden: Super Administrator privileges required." });
    }

    const {
      email,
      code,
      hotelName = "Hotel Property",
      plan = "Standard",
      duration = "1 month",
      price = 0,
      adminEmail = "Super Administrator",
      baseUrl
    } = req.body;

    if (!email || !code) {
      return res.status(400).json({ error: "Missing required fields: email and code are required." });
    }

    if (!isValidEmailAddress(email)) {
      return res.status(400).json({ error: "Invalid recipient email address." });
    }

    const normalizedEmail = email.trim().toLowerCase();
    const cleanCode = String(code).trim().toUpperCase();
    const clientOrigin = resolveSafeAppOrigin(
      baseUrl,
      typeof req.headers.host === 'string' ? req.headers.host : undefined,
      typeof req.headers.origin === 'string' ? req.headers.origin : undefined,
      process.env.APP_URL,
      PORT,
      process.env.ALLOWED_ORIGINS
    );
    const registrationUrl = `${clientOrigin.replace(/\/+$/, '')}/?trackingCode=${encodeURIComponent(cleanCode)}&email=${encodeURIComponent(normalizedEmail)}${hotelName ? `&hotelName=${encodeURIComponent(hotelName)}` : ''}&mode=register`;

    const safeCode = escapeHtml(cleanCode);
    const safePlan = escapeHtml(plan);
    const safeDuration = escapeHtml(duration);
    const safeRegistrationUrl = escapeHtml(registrationUrl);

    const htmlContent = `
<!DOCTYPE html>
<html>
<head>
  <meta charset="utf-8">
  <title>Your Hotel Property PMS Registration Code</title>
</head>
<body style="margin: 0; padding: 0; background-color: #09090b; font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif; color: #f4f4f5;">
  <table width="100%" border="0" cellspacing="0" cellpadding="0" style="background-color: #09090b; padding: 40px 20px;">
    <tr>
      <td align="center">
        <table width="600" border="0" cellspacing="0" cellpadding="0" style="background-color: #18181b; border: 1px solid #27272a; border-radius: 16px; overflow: hidden; box-shadow: 0 20px 25px -5px rgba(0, 0, 0, 0.5);">
          <tr>
            <td style="padding: 36px 40px; background: linear-gradient(135deg, #059669 0%, #047857 100%);">
              <h1 style="margin: 0 0 8px 0; color: #ffffff; font-size: 24px; font-weight: 800; letter-spacing: -0.025em;">Property Registration Invitation</h1>
              <p style="margin: 0; color: #d1fae5; font-size: 14px; font-weight: 500;">Hotel Administrator Onboarding</p>
            </td>
          </tr>
          <tr>
            <td style="padding: 40px;">
              <p style="margin: 0 0 20px 0; font-size: 16px; line-height: 24px; color: #e4e4e7;">
                Hello,
              </p>
              <p style="margin: 0 0 24px 0; font-size: 15px; line-height: 24px; color: #a1a1aa;">
                Your property registration access code has been generated. Use this code to register your hotel and activate your <strong>Master Hotel Administrator</strong> account on the Property Management System.
              </p>

              <div style="background-color: #09090b; border: 1px solid #27272a; border-radius: 12px; padding: 24px; text-align: center; margin-bottom: 28px;">
                <span style="display: block; font-size: 12px; font-weight: 700; text-transform: uppercase; letter-spacing: 0.1em; color: #10b981; margin-bottom: 8px;">Your Unique Registration Code</span>
                <span style="font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace; font-size: 32px; font-weight: 900; letter-spacing: 0.25em; color: #ffffff;">${safeCode}</span>
                <div style="margin-top: 12px; font-size: 13px; color: #71717a;">Plan: <strong style="color: #e4e4e7;">${safePlan}</strong> &bull; Duration: <strong style="color: #e4e4e7;">${safeDuration}</strong></div>
              </div>

              <div style="text-align: center; margin-bottom: 32px;">
                <a href="${safeRegistrationUrl}" style="display: inline-block; background-color: #10b981; color: #000000; text-decoration: none; font-size: 15px; font-weight: 700; padding: 14px 36px; border-radius: 10px;">
                  Register Hotel & Administrator Account &rarr;
                </a>
              </div>

              <div style="background-color: #27272a33; border: 1px solid #27272a; border-radius: 10px; padding: 20px; margin-bottom: 28px;">
                <h4 style="margin: 0 0 12px 0; font-size: 13px; font-weight: 700; text-transform: uppercase; letter-spacing: 0.05em; color: #e4e4e7;">Quick Registration Steps:</h4>
                <ol style="margin: 0; padding-left: 20px; font-size: 14px; line-height: 22px; color: #a1a1aa;">
                  <li style="margin-bottom: 6px;">Click the button above (your code and email will be pre-filled).</li>
                  <li style="margin-bottom: 6px;">Enter your property name and choose your Administrator password.</li>
                  <li>Sign in immediately with full master access to all property modules.</li>
                </ol>
              </div>

              <p style="margin: 0; font-size: 12px; line-height: 18px; color: #71717a; border-top: 1px solid #27272a; padding-top: 20px;">
                Direct Registration Link: <br />
                <a href="${safeRegistrationUrl}" style="color: #10b981; word-break: break-all;">${safeRegistrationUrl}</a>
              </p>
            </td>
          </tr>
          <tr>
            <td style="padding: 24px 40px; background-color: #121215; border-top: 1px solid #27272a; text-align: center;">
              <p style="margin: 0; font-size: 12px; color: #52525b;">Property Management System &bull; System Administration</p>
            </td>
          </tr>
        </table>
      </td>
    </tr>
  </table>
</body>
</html>
    `;

    try {
      const emailResult = await dispatchEmailMessage({
        to: normalizedEmail,
        subject: `[INVITATION] Hotel Registration & Administrator Setup - Code: ${cleanCode}`,
        html: htmlContent,
        fromName: "PMS System Administration",
        replyTo: isValidEmailAddress(caller.email || adminEmail) ? (caller.email || adminEmail) : undefined,
        idempotencyKey: `tracking-code:${cleanCode}:${normalizedEmail}`,
      });

      return res.status(200).json({
        success: true,
        code: cleanCode,
        registrationUrl,
        emailSent: emailResult.emailDispatched,
        previewUrl: emailResult.previewUrl || null,
        message: `Tracking code invitation dispatched to ${normalizedEmail}`
      });
    } catch (err: any) {
      console.error("[SEND TRACKING CODE ERROR]:", err);
      return res.status(500).json({ error: sanitizeErrorForClient(err, "Failed to dispatch tracking code email.") });
    }
  });

  // API Route: Verify ID Token & Fetch Permissions (Phase 3: Verify Token & Check Pending Activation)
  app.post("/api/auth/verify-token", async (req, res) => {
    const authHeader = req.headers.authorization;
    const token = req.body.idToken || (authHeader?.startsWith('Bearer ') ? authHeader.substring(7) : null);

    if (!token) {
      return res.status(400).json({ error: "Missing Firebase ID token." });
    }

    try {
      let uid: string | null = null;
      let email: string | null = null;

      // 1. Verify via Admin SDK
      if (adminAuth) {
        try {
          const decoded = await adminAuth.verifyIdToken(token);
          uid = decoded.uid;
          email = decoded.email || null;
        } catch (adminErr: any) {
          console.warn("[VERIFY TOKEN] Admin SDK verifyIdToken notice:", adminErr?.message);
        }
      }

      // 2. Fallback via Identity Toolkit REST
      if (!uid && firebaseConfig?.apiKey) {
        try {
          const resp = await fetch(`https://identitytoolkit.googleapis.com/v1/accounts:lookup?key=${firebaseConfig.apiKey}`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ idToken: token })
          });
          const data = await resp.json();
          if (resp.ok && data?.users?.[0]) {
            uid = data.users[0].localId;
            email = data.users[0].email;
          }
        } catch (restErr) {
          console.warn("[VERIFY TOKEN] REST lookup notice:", restErr);
        }
      }

      if (!uid) {
        return res.status(401).json({ error: "Invalid or expired Firebase ID token." });
      }

      // 3. Lookup user profile in database
      let profile: any = null;
      if (db) {
        const { doc, getDoc, collection, query, where, getDocs } = await import('firebase/firestore');
        const snap = await getDoc(doc(db, 'users', uid));
        if (snap.exists()) {
          profile = snap.data();
        } else if (email) {
          const q = query(collection(db, 'users'), where('email', '==', email.toLowerCase()));
          const qSnap = await getDocs(q);
          if (!qSnap.empty) {
            profile = qSnap.docs[0].data();
          }
        }
      }

      // 4. Strict enforcement of Pending Activation
      if (profile) {
        if (profile.status === 'pending_activation') {
          return res.status(403).json({
            error: "Your account is pending activation. Please use the activation link sent to your email to set your password before signing in.",
            status: "pending_activation"
          });
        }
        if (profile.status === 'suspended' || profile.status === 'disabled') {
          return res.status(403).json({
            error: "Your account has been suspended or deactivated. Please contact your Hotel Administrator.",
            status: "suspended"
          });
        }
      }

      return res.json({
        valid: true,
        uid,
        email,
        profile: profile ? redactSensitiveUserFields(profile) : null,
        role: profile?.role || 'staff',
        permissions: profile?.permissions || []
      });
    } catch (err: any) {
      console.error("[VERIFY TOKEN ERROR]:", err);
      return res.status(500).json({ error: sanitizeErrorForClient(err, "Failed to verify ID token.") });
    }
  });

  // API Route: Send Account Activation Email
  app.post("/api/auth/send-account-activation-email", async (req, res) => {
    const caller = await requireAuth(req, res);
    if (!caller) return;

    const {
      hotelId,
      hotelName = "Hotel Property",
      targetUid,
      targetEmail,
      targetName,
      activationToken,
      activationUrl,
      expiresAt,
      durationMinutes = 1440, // 24 hours default
      adminEmail = "Hotel Administrator",
      adminName = "Hotel Administrator",
      note
    } = req.body;

    if (!hotelId || !targetEmail || !activationToken || !activationUrl) {
      return res.status(400).json({ error: "Missing required fields for activation email." });
    }

    if (!isSafeIdentifier(hotelId) || !isValidEmailAddress(targetEmail)) {
      return res.status(400).json({ error: "Invalid hotelId or recipient email address." });
    }

    if (!callerHasStaffManagement(caller, hotelId)) {
      return res.status(403).json({ error: "Forbidden: Staff management permission required." });
    }

    if (
      !isSafeActionUrl(
        activationUrl,
        typeof req.headers.host === 'string' ? req.headers.host : undefined,
        process.env.APP_URL,
        process.env.ALLOWED_ORIGINS
      )
    ) {
      return res.status(400).json({ error: "Invalid or disallowed activation URL origin." });
    }

    try {
      const formattedExpiry = new Date(expiresAt).toLocaleString([], { 
        month: 'short', 
        day: 'numeric', 
        hour: '2-digit', 
        minute: '2-digit' 
      });
      const durationHours = durationMinutes >= 60 
        ? `${Math.round(durationMinutes / 60)} hour(s)` 
        : `${durationMinutes} minutes`;

      const effectiveAdminEmail = caller.email || adminEmail;
      const effectiveAdminName = caller.profile?.displayName || adminName || effectiveAdminEmail;
      const customActivationEmail3 = await resolveCustomStaffAuthEmail({
        hotelId,
        eventType: "staff_account_activation",
        hotelName,
        targetName: targetName || targetEmail,
        targetEmail,
        adminName: effectiveAdminName,
        adminEmail: effectiveAdminEmail,
        actionLink: activationUrl,
        expiryInfo: formattedExpiry ? `${durationHours} (until ${formattedExpiry})` : durationHours,
        note,
        bearerToken: caller.idToken,
      });

      const htmlContent =
        customActivationEmail3?.html ||
        buildActivationEmailHtml({
          hotelName,
          targetName: targetName || targetEmail,
          targetEmail,
          adminName: effectiveAdminName,
          adminEmail: effectiveAdminEmail,
          activationUrl,
          durationHours,
          formattedExpiry,
          note
        });

      const { emailDispatched, method, previewUrl, messageId, deliveryState, errorSummary } = await dispatchEmailMessage({
        to: targetEmail,
        subject:
          customActivationEmail3?.subject ||
          `[ACTION REQUIRED] Activate your staff account - ${hotelName}`,
        html: htmlContent,
        fromName: customActivationEmail3?.fromName || `${hotelName} Administration`,
        replyTo:
          customActivationEmail3?.replyTo ||
          (isValidEmailAddress(effectiveAdminEmail) ? effectiveAdminEmail : undefined),
        idempotencyKey: `account-activation:${activationToken}`,
      });

      // Record in Firestore outbox
      if (db) {
        try {
          const { collection, addDoc, serverTimestamp } = await import('firebase/firestore');
          await addDoc(collection(db, 'hotels', hotelId, 'emailNotifications'), {
            type: 'ACCOUNT_ACTIVATION',
            recipient: targetEmail,
            recipientName: targetName || targetEmail,
            subject: `[ACTION REQUIRED] Activate your staff account - ${hotelName}`,
            tokenId: activationToken,
            activationUrl,
            expiresAt,
            sentBy: effectiveAdminEmail,
            status: emailDispatched ? 'sent' : 'queued',
            deliveryMethod: method,
            deliveryState: deliveryState || (emailDispatched ? 'accepted_by_provider' : 'queued'),
            providerMessageId: messageId || null,
            ...(errorSummary ? { errorSummary } : {}),
            previewUrl: previewUrl || null,
            timestamp: serverTimestamp()
          });
        } catch (dbErr) {
          console.warn("Could not record activation email notification in Firestore:", dbErr);
        }
      }

      return res.json({
        success: true,
        emailSent: emailDispatched,
        deliveryMethod: method,
        previewUrl,
        activationUrl,
        expiresAt,
        message: `Account activation email processed for ${targetEmail}.`
      });
    } catch (err: any) {
      console.error("Account activation email dispatch error:", err);
      return res.status(500).json({ error: sanitizeErrorForClient(err, "Failed to dispatch activation email.") });
    }
  });

  // API Route: Send Password Reset Email & Generate Token (Server-side)
  app.post("/api/auth/send-password-reset-email", async (req, res) => {
    const caller = await requireAuth(req, res);
    if (!caller) return;

    const { 
      hotelId, 
      hotelName = "Hotel Property", 
      targetUid, 
      targetEmail, 
      targetName, 
      resetToken, 
      resetUrl, 
      expiresAt, 
      durationMinutes = 60, 
      adminEmail, 
      adminName, 
      note 
    } = req.body;

    if (!hotelId || !targetEmail || !resetToken || !resetUrl) {
      return res.status(400).json({ error: "Missing required fields for password reset email." });
    }

    if (!isSafeIdentifier(hotelId) || !isValidEmailAddress(targetEmail)) {
      return res.status(400).json({ error: "Invalid hotelId or recipient email address." });
    }

    if (!callerHasStaffManagement(caller, hotelId)) {
      return res.status(403).json({ error: "Forbidden: Staff management permission required." });
    }

    if (
      !isSafeActionUrl(
        resetUrl,
        typeof req.headers.host === 'string' ? req.headers.host : undefined,
        process.env.APP_URL,
        process.env.ALLOWED_ORIGINS
      )
    ) {
      return res.status(400).json({ error: "Invalid or disallowed password reset URL origin." });
    }

    try {
      // If Firebase Admin SDK is configured, embed a live Firebase oobCode into the reset link
      let effectiveResetUrl = resetUrl;
      if (adminAuth && targetEmail) {
        try {
          const generatedLink = await adminAuth.generatePasswordResetLink(targetEmail.trim().toLowerCase());
          const parsedGenerated = new URL(generatedLink);
          const embeddedOob = parsedGenerated.searchParams.get('oobCode');
          if (embeddedOob) {
            const parsedReset = new URL(effectiveResetUrl);
            if (!parsedReset.searchParams.get('oobCode')) {
              parsedReset.searchParams.set('oobCode', embeddedOob);
              effectiveResetUrl = parsedReset.toString();
            }
          }
        } catch (oobGenErr) {
          console.warn("[PASSWORD RESET EMAIL] Optional Admin oobCode embed notice:", oobGenErr);
        }
      }

      const formattedExpiry = new Date(expiresAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
      const durationHours = durationMinutes >= 60 ? `${Math.round(durationMinutes / 60)} hour(s)` : `${durationMinutes} minutes`;
      const effectiveAdminEmail = caller.email || adminEmail || "Hotel Administrator";
      const effectiveAdminName = caller.profile?.displayName || adminName || effectiveAdminEmail;

      const safeHotelName = escapeHtml(hotelName);
      const safeTargetName = escapeHtml(targetName || targetEmail);
      const safeTargetEmail = escapeHtml(targetEmail);
      const safeAdminLabel = escapeHtml(effectiveAdminName);
      const safeNote = note ? escapeHtml(note) : '';
      const safeResetUrl = escapeHtml(effectiveResetUrl);
      const safeDurationHours = escapeHtml(durationHours);
      const safeFormattedExpiry = escapeHtml(formattedExpiry);

      const htmlContent = `
        <!DOCTYPE html>
        <html>
        <head>
          <meta charset="utf-8">
          <meta name="viewport" content="width=device-width, initial-scale=1.0">
          <title>Staff Password Reset Request</title>
        </head>
        <body style="margin: 0; padding: 0; background-color: #09090b; font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif; color: #f4f4f5;">
          <table width="100%" cellpadding="0" cellspacing="0" style="background-color: #09090b; padding: 40px 20px;">
            <tr>
              <td align="center">
                <table width="600" cellpadding="0" cellspacing="0" style="background-color: #18181b; border: 1px solid #27272a; border-radius: 16px; overflow: hidden; box-shadow: 0 10px 25px rgba(0,0,0,0.5);">
                  <!-- Header -->
                  <tr>
                    <td style="padding: 32px 32px 24px; background: linear-gradient(135deg, #18181b 0%, #27272a 100%); border-bottom: 1px solid #27272a;">
                      <table width="100%">
                        <tr>
                          <td>
                            <div style="display: inline-block; padding: 8px 14px; background-color: rgba(16, 185, 129, 0.15); border: 1px solid rgba(16, 185, 129, 0.3); border-radius: 8px; color: #10b981; font-weight: bold; font-size: 12px; letter-spacing: 0.5px; text-transform: uppercase;">
                              Secure Staff Access
                            </div>
                            <h1 style="margin: 16px 0 4px; font-size: 22px; font-weight: 700; color: #ffffff;">
                              Password Reset Request
                            </h1>
                            <p style="margin: 0; font-size: 14px; color: #a1a1aa;">
                              ${safeHotelName} Property Management System
                            </p>
                          </td>
                        </tr>
                      </table>
                    </td>
                  </tr>
                  
                  <!-- Body -->
                  <tr>
                    <td style="padding: 32px;">
                      <p style="margin: 0 0 16px; font-size: 15px; line-height: 1.6; color: #e4e4e7;">
                        Hello <strong>${safeTargetName}</strong>,
                      </p>
                      <p style="margin: 0 0 20px; font-size: 14px; line-height: 1.6; color: #a1a1aa;">
                        Your Hotel Administrator <strong>${safeAdminLabel}</strong> has initiated a secure password reset for your staff account (<code>${safeTargetEmail}</code>).
                      </p>

                      ${safeNote ? `
                        <div style="background-color: #27272a; border-left: 3px solid #f59e0b; padding: 12px 16px; border-radius: 6px; margin-bottom: 24px;">
                          <span style="font-size: 12px; font-weight: 600; color: #fbbf24; text-transform: uppercase;">Admin Note:</span>
                          <p style="margin: 4px 0 0; font-size: 13px; color: #d4d4d8; font-style: italic;">"${safeNote}"</p>
                        </div>
                      ` : ''}

                      <!-- Action Button -->
                      <table width="100%" cellpadding="0" cellspacing="0" style="margin: 28px 0;">
                        <tr>
                          <td align="center">
                            <a href="${safeResetUrl}" style="display: inline-block; padding: 14px 32px; background-color: #10b981; color: #09090b; text-decoration: none; font-weight: 700; font-size: 15px; border-radius: 10px; box-shadow: 0 4px 14px rgba(16, 185, 129, 0.4);">
                              Create New Password
                            </a>
                          </td>
                        </tr>
                      </table>

                      <!-- Security & Expiration Warning -->
                      <div style="background-color: rgba(245, 158, 11, 0.08); border: 1px solid rgba(245, 158, 11, 0.25); border-radius: 10px; padding: 16px; margin: 24px 0 16px;">
                        <table width="100%">
                          <tr>
                            <td width="24" valign="top" style="color: #f59e0b; font-size: 16px; padding-right: 10px;">⏳</td>
                            <td>
                              <p style="margin: 0; font-size: 13px; font-weight: 600; color: #fbbf24;">
                                Time-Limited Single-Use Link
                              </p>
                              <p style="margin: 4px 0 0; font-size: 12px; color: #fde68a; line-height: 1.5;">
                                This link is valid for <strong>${safeDurationHours}</strong> (until <strong>${safeFormattedExpiry}</strong>) and will automatically deactivate once used.
                              </p>
                            </td>
                          </tr>
                        </table>
                      </div>

                      <p style="margin: 24px 0 8px; font-size: 12px; color: #71717a;">
                        If the button above does not open, copy and paste this link into your browser:
                      </p>
                      <p style="margin: 0 0 24px; font-size: 12px; color: #10b981; word-break: break-all; background-color: #18181b; border: 1px solid #27272a; padding: 10px; border-radius: 6px;">
                        ${safeResetUrl}
                      </p>
                      
                      <hr style="border: none; border-top: 1px solid #27272a; margin: 24px 0;">
                      
                      <p style="margin: 0; font-size: 12px; color: #71717a; line-height: 1.5;">
                        <strong>Security Advisory:</strong> If you did not request or expect this password reset, please contact your Hotel Management immediately. Do not share this link with anyone.
                      </p>
                    </td>
                  </tr>

                  <!-- Footer -->
                  <tr>
                    <td style="padding: 20px 32px; background-color: #121215; border-top: 1px solid #27272a; text-align: center;">
                      <p style="margin: 0; font-size: 11px; color: #71717a;">
                        © ${new Date().getFullYear()} ${safeHotelName} • Property Management System (PMS)
                      </p>
                    </td>
                  </tr>
                </table>
              </td>
            </tr>
          </table>
        </body>
        </html>
      `;

      const customResetEmail = await resolveCustomStaffAuthEmail({
        hotelId,
        eventType: "staff_password_reset",
        hotelName,
        targetName: targetName || targetEmail,
        targetEmail,
        adminName: effectiveAdminName,
        adminEmail: effectiveAdminEmail,
        actionLink: effectiveResetUrl,
        expiryInfo: `${durationHours} (until ${formattedExpiry})`,
        note,
        bearerToken: caller.idToken,
      });

      const { emailDispatched, method, previewUrl, messageId, deliveryState, errorSummary } = await dispatchEmailMessage({
        to: targetEmail,
        subject:
          customResetEmail?.subject ||
          `[ACTION REQUIRED] Password Reset for ${targetEmail} - ${hotelName}`,
        html: customResetEmail?.html || htmlContent,
        fromName: customResetEmail?.fromName || `${hotelName} Security`,
        replyTo:
          customResetEmail?.replyTo ||
          (isValidEmailAddress(effectiveAdminEmail) ? effectiveAdminEmail : undefined),
        idempotencyKey: `password-reset:${resetToken}`,
      });

      // Record in Firestore outbox / notification log for live PMS visibility
      if (db) {
        try {
          const { collection, addDoc, serverTimestamp } = await import('firebase/firestore');
          await addDoc(collection(db, 'hotels', hotelId, 'emailNotifications'), {
            type: 'PASSWORD_RESET',
            recipient: targetEmail,
            recipientName: targetName || targetEmail,
            subject: `Password Reset for ${targetEmail}`,
            tokenId: resetToken,
            resetUrl,
            expiresAt,
            sentBy: effectiveAdminEmail,
            status: emailDispatched ? 'sent' : 'queued',
            deliveryMethod: method,
            deliveryState: deliveryState || (emailDispatched ? 'accepted_by_provider' : 'queued'),
            providerMessageId: messageId || null,
            ...(errorSummary ? { errorSummary } : {}),
            previewUrl: previewUrl || null,
            timestamp: serverTimestamp()
          });
        } catch (dbErr) {
          console.warn("Could not record email notification in Firestore:", dbErr);
        }
      }

      return res.json({
        success: true,
        emailSent: emailDispatched,
        deliveryMethod: method,
        previewUrl,
        resetUrl,
        expiresAt,
        message: `Password reset link generated and email notification processed for ${targetEmail}.`
      });
    } catch (err: any) {
      console.error("Password reset email dispatch error:", err);
      return res.status(500).json({ error: sanitizeErrorForClient(err, "Failed to dispatch password reset email.") });
    }
  });

  // API Route: Validate Password Reset / Activation Token (Server-side)
  app.post("/api/auth/validate-reset-token", async (req, res) => {
    const { token } = req.body;
    if (!token || !isSafeIdentifier(token)) {
      return res.status(400).json({ valid: false, error: "Valid token is required." });
    }

    // Check active in-memory token registry first
    if (activeActivationTokens.has(token)) {
      const memToken = activeActivationTokens.get(token)!;
      if (Date.now() > memToken.expiresAt) {
        activeActivationTokens.delete(token);
        return res.json({ valid: false, error: "This link has expired. Please contact your Hotel Administrator for a new link.", errorCode: "EXPIRED" });
      }
      return res.json({
        valid: true,
        type: 'activation',
        targetEmail: memToken.email,
        targetName: memToken.name || memToken.email,
        targetUid: memToken.uid,
        hotelId: memToken.hotelId,
        hotelName: memToken.hotelName,
        expiresAt: new Date(memToken.expiresAt).toISOString()
      });
    }

    if (!db) {
      return res.status(500).json({ valid: false, error: "Database unavailable." });
    }

    try {
      const { doc, getDoc } = await import('firebase/firestore');
      const tokenSnap = await getDoc(doc(db, 'passwordResetTokens', token));

      if (!tokenSnap.exists()) {
        return res.json({ valid: false, error: "The provided security link was not found or has been removed.", errorCode: "NOT_FOUND" });
      }

      const data = tokenSnap.data();
      if (data.status === 'revoked') {
        return res.json({ valid: false, error: "This link was revoked by the Hotel Administrator.", errorCode: "REVOKED" });
      }
      if (data.isUsed || data.status === 'used') {
        return res.json({ valid: false, error: "This link has already been used and is no longer valid.", errorCode: "USED" });
      }

      const expiry = new Date(data.expiresAt).getTime();
      if (isNaN(expiry) || Date.now() > expiry) {
        return res.json({ valid: false, error: "This link has expired. Please contact your Hotel Administrator for a new link.", errorCode: "EXPIRED" });
      }

      return res.json({
        valid: true,
        type: data.type || 'password_reset',
        targetEmail: data.targetEmail,
        targetName: data.targetName,
        targetUid: data.targetUid,
        hotelId: data.hotelId,
        hotelName: data.hotelName,
        expiresAt: data.expiresAt
      });
    } catch (err: any) {
      console.error("Token validation error:", err);
      return res.status(500).json({ valid: false, error: sanitizeErrorForClient(err, "Failed to validate reset token.") });
    }
  });

  // API Route: Complete Password Reset and Sync User (Server-side)
  app.post("/api/auth/complete-password-reset", async (req, res) => {
    const { tokenId, hotelId, targetEmail, targetUid, newPassword, oobCode } = req.body;
    if (!tokenId || !isSafeIdentifier(tokenId)) {
      return res.status(400).json({ error: "Valid token ID is required." });
    }
    if (hotelId && !isSafeIdentifier(hotelId)) {
      return res.status(400).json({ error: "Invalid hotelId format." });
    }
    if (targetUid && !isSafeIdentifier(targetUid)) {
      return res.status(400).json({ error: "Invalid targetUid format." });
    }

    // Server-side password strength validation when setting a new password
    if (newPassword !== undefined) {
      if (
        typeof newPassword !== 'string' ||
        newPassword.length < 8 ||
        newPassword.length > 128 ||
        !/[A-Z]/.test(newPassword) ||
        !/[a-z]/.test(newPassword) ||
        !/[0-9]/.test(newPassword) ||
        !/[!@#$%^&*(),.?":{}|<>]/.test(newPassword)
      ) {
        return res.status(400).json({
          error: "Password must be 8-128 characters and include uppercase, lowercase, number, and special symbol."
        });
      }
    }

    if (!db) {
      return res.status(500).json({ error: "Database unavailable." });
    }

    const caller = await verifyFirebaseTokenAndCaller(req, false);

    try {
      const { doc, updateDoc, getDoc, collection, query, where, getDocs } = await import('firebase/firestore');
      const now = new Date().toISOString();

      // Verify token actually exists in Firestore
      let tokenSnap = await getDoc(doc(db, 'passwordResetTokens', tokenId));
      const fromPasswordResetCol = tokenSnap.exists();
      if (!tokenSnap.exists()) {
        tokenSnap = await getDoc(doc(db, 'activationTokens', tokenId));
      }
      if (!tokenSnap.exists()) {
        return res.status(404).json({ error: "Invalid or unknown reset token." });
      }

      const tokenData = tokenSnap.data();
      const tokenType: 'activation' | 'password_reset' =
        tokenData?.type || (fromPasswordResetCol ? 'password_reset' : 'activation');

      if (tokenData.status === 'revoked') {
        return res.status(403).json({ error: "This security token has been revoked." });
      }

      const boundTargetUidInitial = tokenData.targetUid || tokenData.uid || targetUid;
      const boundTargetEmail = (tokenData.targetEmail || tokenData.email || targetEmail || '').trim().toLowerCase();
      const boundHotelId = tokenData.hotelId || hotelId;

      const expMs = tokenData.expiresAt ? new Date(tokenData.expiresAt).getTime() : NaN;
      if (!isNaN(expMs) && Date.now() > expMs) {
        // Revert expired password_reset_pending account back to active
        if (tokenType === 'password_reset') {
          try {
            await updateDoc(doc(db, 'passwordResetTokens', tokenId), { status: 'expired', updatedAt: now });
          } catch {}
          if (boundHotelId) {
            try {
              await updateDoc(doc(db, 'hotels', boundHotelId, 'passwordResetTokens', tokenId), { status: 'expired', updatedAt: now });
            } catch {}
          }
          if (boundTargetUidInitial) {
            try {
              const uSnap = await getDoc(doc(db, 'users', boundTargetUidInitial));
              if (uSnap.exists() && uSnap.data()?.status === 'password_reset_pending') {
                await updateDoc(doc(db, 'users', boundTargetUidInitial), {
                  status: 'active',
                  passwordResetTokenId: null,
                  passwordResetExpiresAt: null,
                  updatedAt: now
                });
              }
            } catch {}
          }
        }
        return res.status(403).json({
          error: "This security token has expired. Your account status has been restored to active so an administrator can issue a new reset link."
        });
      }

      // Allow if token is unused, or if just marked used client-side within last 120 seconds, or caller owns targetUid
      const alreadyUsed = Boolean(tokenData.isUsed) || tokenData.status === 'used';
      if (alreadyUsed) {
        const usedAtMs = tokenData.usedAt ? new Date(tokenData.usedAt).getTime() : 0;
        const callerMatchesTarget = caller && caller.uid === (tokenData.targetUid || targetUid);
        if (!callerMatchesTarget && (!usedAtMs || Date.now() - usedAtMs > 120000)) {
          return res.status(403).json({ error: "This security token has already been consumed." });
        }
      }

      if (targetUid && boundTargetUidInitial && targetUid !== boundTargetUidInitial) {
        return res.status(403).json({ error: "Token does not match target user." });
      }
      if (targetEmail && boundTargetEmail && targetEmail.trim().toLowerCase() !== boundTargetEmail) {
        return res.status(403).json({ error: "Token does not match target email." });
      }

      // Load user document (by UID or fallback by email)
      let boundTargetUid = boundTargetUidInitial;
      let userDocData: any = null;
      if (boundTargetUid) {
        try {
          const uSnap = await getDoc(doc(db, 'users', boundTargetUid));
          if (uSnap.exists()) userDocData = uSnap.data();
        } catch {}
      }
      if (!userDocData && boundTargetEmail) {
        try {
          const uq = query(collection(db, 'users'), where('email', '==', boundTargetEmail));
          const uqSnap = await getDocs(uq);
          if (!uqSnap.empty) {
            boundTargetUid = uqSnap.docs[0].id;
            userDocData = uqSnap.docs[0].data();
          }
        } catch {}
      }

      // Authoritatively update the Firebase Auth password when newPassword is provided
      let passwordUpdatedInAuth = false;
      let updatedUserToken: string | null = null;
      let resolvedAuthUid: string | null = userDocData?.firebase_uid || boundTargetUid || null;

      if (newPassword) {
        // Method 1: Firebase Admin SDK (preferred authoritative server update)
        if (adminAuth) {
          try {
            let authUserRecord: any = null;
            if (resolvedAuthUid) {
              try {
                authUserRecord = await adminAuth.getUser(resolvedAuthUid);
              } catch {
                authUserRecord = null;
              }
            }
            if (!authUserRecord && boundTargetEmail) {
              try {
                authUserRecord = await adminAuth.getUserByEmail(boundTargetEmail);
              } catch {
                authUserRecord = null;
              }
            }
            if (authUserRecord) {
              resolvedAuthUid = authUserRecord.uid;
              await adminAuth.updateUser(authUserRecord.uid, {
                password: newPassword,
                emailVerified: true
              });
              passwordUpdatedInAuth = true;
              console.log(`[PASSWORD RESET ADMIN] Updated password for user ${authUserRecord.uid}`);
            } else if (boundTargetEmail) {
              const created = await adminAuth.createUser({
                uid: boundTargetUid || undefined,
                email: boundTargetEmail,
                password: newPassword,
                displayName: userDocData?.displayName || tokenData.targetName || undefined,
                emailVerified: true
              });
              resolvedAuthUid = created.uid;
              passwordUpdatedInAuth = true;
              console.log(`[PASSWORD RESET ADMIN] Created Auth user during reset for ${created.uid}`);
            }
          } catch (adminErr) {
            console.warn("[PASSWORD RESET ADMIN] Admin password update notice:", adminErr);
          }
        }

        // Method 2: Identity Toolkit REST with oobCode (if Admin SDK unavailable)
        if (!passwordUpdatedInAuth && oobCode && firebaseConfig?.apiKey) {
          try {
            const resetRes = await fetch(`https://identitytoolkit.googleapis.com/v1/accounts:resetPassword?key=${firebaseConfig.apiKey}`, {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ oobCode, newPassword })
            });
            const resetData = await resetRes.json();
            if (resetRes.ok) {
              passwordUpdatedInAuth = true;
              if (resetData?.idToken) updatedUserToken = resetData.idToken;
            }
          } catch (oobErr) {
            console.warn("[PASSWORD RESET REST] oobCode update notice:", oobErr);
          }
        }

        // Method 3: Identity Toolkit REST sign-in with stored previous secret + password update
        if (!passwordUpdatedInAuth && boundTargetEmail && firebaseConfig?.apiKey) {
          const candidateSecrets = [
            userDocData?.systemAuthSecret,
            userDocData?.initialTempPass,
            userDocData?.temporaryPassword,
            tokenData?.tempPass
          ].filter((s): s is string => typeof s === 'string' && s.length > 0);

          for (const candidate of candidateSecrets) {
            try {
              const signInRes = await fetch(`https://identitytoolkit.googleapis.com/v1/accounts:signInWithPassword?key=${firebaseConfig.apiKey}`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ email: boundTargetEmail, password: candidate, returnSecureToken: true })
              });
              const signInData = await signInRes.json();
              if (signInRes.ok && signInData?.idToken) {
                const updateRes = await fetch(`https://identitytoolkit.googleapis.com/v1/accounts:update?key=${firebaseConfig.apiKey}`, {
                  method: 'POST',
                  headers: { 'Content-Type': 'application/json' },
                  body: JSON.stringify({ idToken: signInData.idToken, password: newPassword, returnSecureToken: true })
                });
                const updateData = await updateRes.json();
                if (updateRes.ok) {
                  passwordUpdatedInAuth = true;
                  if (updateData?.idToken) updatedUserToken = updateData.idToken;
                  if (updateData?.localId) resolvedAuthUid = updateData.localId;
                  break;
                }
              }
            } catch {}
          }
        }

        // Method 3b: Authenticated self-reset via caller's Firebase ID token
        let requiresRecentLogin = false;
        const callerMatchesTarget = Boolean(
          caller &&
          ((boundTargetUid && caller.uid === boundTargetUid) ||
            (boundTargetEmail && caller.email?.toLowerCase() === boundTargetEmail))
        );
        if (!passwordUpdatedInAuth && callerMatchesTarget && caller?.idToken && firebaseConfig?.apiKey) {
          try {
            const selfUpdateRes = await fetch(`https://identitytoolkit.googleapis.com/v1/accounts:update?key=${firebaseConfig.apiKey}`, {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ idToken: caller.idToken, password: newPassword, returnSecureToken: true })
            });
            const selfUpdateData = await selfUpdateRes.json();
            if (selfUpdateRes.ok) {
              passwordUpdatedInAuth = true;
              if (selfUpdateData?.idToken) updatedUserToken = selfUpdateData.idToken;
              if (selfUpdateData?.localId) resolvedAuthUid = selfUpdateData.localId;
            } else if (selfUpdateData?.error?.message?.includes('CREDENTIAL_TOO_OLD_LOGIN_AGAIN')) {
              requiresRecentLogin = true;
            }
          } catch (selfErr) {
            console.warn("[PASSWORD RESET REST] Self idToken update notice:", selfErr);
          }
        }

        // Method 4: Verify if client-side updatePassword / confirmPasswordReset / createUser already applied newPassword
        if (!passwordUpdatedInAuth && boundTargetEmail && firebaseConfig?.apiKey) {
          try {
            const verifyRes = await fetch(`https://identitytoolkit.googleapis.com/v1/accounts:signInWithPassword?key=${firebaseConfig.apiKey}`, {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ email: boundTargetEmail, password: newPassword, returnSecureToken: true })
            });
            const verifyData = await verifyRes.json();
            if (verifyRes.ok && verifyData?.idToken) {
              passwordUpdatedInAuth = true;
              updatedUserToken = verifyData.idToken;
              if (verifyData?.localId) resolvedAuthUid = verifyData.localId;
            }
          } catch {}
        }

        // Method 5: Fallback to official Firebase Auth password reset verification email (never dead-end!)
        if (!passwordUpdatedInAuth) {
          let firebaseEmailSent = false;
          if (boundTargetEmail && firebaseConfig?.apiKey && req.body?.skipFirebaseEmail !== true) {
            try {
              const sendOobRes = await fetch(`https://identitytoolkit.googleapis.com/v1/accounts:sendOobCode?key=${firebaseConfig.apiKey}`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                  requestType: 'PASSWORD_RESET',
                  email: boundTargetEmail
                })
              });
              if (sendOobRes.ok) {
                firebaseEmailSent = true;
              }
            } catch (oobDispatchErr) {
              console.warn("[PASSWORD RESET REST] Official Firebase sendOobCode notice:", oobDispatchErr);
            }
          }

          return res.status(200).json({
            success: false,
            requiresFirebaseVerification: true,
            firebaseEmailSent,
            requiresRecentLogin,
            targetEmail: boundTargetEmail,
            message: firebaseEmailSent
              ? `A Firebase security verification email has been sent to ${boundTargetEmail}. Click that link to finish resetting your password, or paste the verification link/code below to apply your new password right here.`
              : `Please verify this password reset using the Firebase password reset email sent to ${boundTargetEmail}, or confirm your current password below.`
          });
        }
      }

      // Mark token as used in root collection(s)
      try {
        await updateDoc(doc(db, 'passwordResetTokens', tokenId), {
          isUsed: true,
          status: 'used',
          usedAt: tokenData.usedAt || now,
          updatedAt: now
        });
      } catch (e) {
        console.warn("Failed to mark root token as used:", e);
      }

      if (tokenType === 'activation') {
        try {
          await updateDoc(doc(db, 'activationTokens', tokenId), {
            isUsed: true,
            status: 'used',
            usedAt: tokenData.usedAt || now,
            updatedAt: now
          });
        } catch {}
      }

      // Mark token in hotel subcollection if hotelId is known
      if (boundHotelId) {
        try {
          await updateDoc(doc(db, 'hotels', boundHotelId, 'passwordResetTokens', tokenId), {
            isUsed: true,
            status: 'used',
            usedAt: tokenData.usedAt || now,
            updatedAt: now
          });
        } catch (e) {
          console.warn("Failed to mark hotel token as used:", e);
        }
      }

      // Update target user profile: status returns to 'active', clear temp passwords & reset expiry markers
      if (boundTargetUid) {
        const nextStatus =
          userDocData?.status === 'disabled' || userDocData?.status === 'suspended'
            ? userDocData.status
            : 'active';
        const userUpdatePayload: Record<string, any> = {
          status: nextStatus,
          isVerified: true,
          emailVerified: true,
          temporaryPassword: null,
          initialPassword: null,
          initialTempPass: null,
          passwordResetTokenId: null,
          passwordResetExpiresAt: null,
          forcePasswordChange: false,
          passwordChangedAt: now,
          passwordChangedBy: boundTargetEmail || 'user',
          updatedAt: now
        };
        if (newPassword) {
          userUpdatePayload.systemAuthSecret = newPassword;
        }
        if (resolvedAuthUid && resolvedAuthUid !== userDocData?.firebase_uid) {
          userUpdatePayload.firebase_uid = resolvedAuthUid;
        }
        try {
          await updateDoc(doc(db, 'users', boundTargetUid), userUpdatePayload);
        } catch (uErr) {
          console.warn("Failed to update user status via SDK, attempting REST write:", uErr);
          try {
            await saveUserProfileToFirestore(boundTargetUid, {
              ...(userDocData || {}),
              ...userUpdatePayload
            }, updatedUserToken || caller?.idToken || undefined);
          } catch (restErr) {
            console.warn("Failed to update user status via REST:", restErr);
          }
        }
      }

      return res.json({
        success: true,
        tokenType,
        message: "Password updated, security token marked as used, and account status updated to active."
      });
    } catch (err: any) {
      console.error("Error in complete-password-reset endpoint:", err);
      return res.status(500).json({ error: sanitizeErrorForClient(err, "Failed to complete password reset.") });
    }
  });

  // Helper: Delete User from Firebase Auth using Admin SDK or Direct Identity Toolkit REST
  async function deleteUserFromFirebaseAuth(
    uid: string,
    email: string,
    candidatePasswords: string[] = [],
    userToken?: string
  ): Promise<{ deleted: boolean; method: string; details?: string }> {
    const normalizedEmail = email.trim().toLowerCase();

    // Strategy 1: Firebase Admin SDK (if service account configured)
    if (adminAuth) {
      try {
        await adminAuth.deleteUser(uid);
        console.log(`[AUTH DELETE] Deleted user ${uid} via Firebase Admin SDK.`);
        return { deleted: true, method: 'admin_sdk' };
      } catch (adminErr: any) {
        if (adminErr?.code === 'auth/user-not-found') {
          try {
            const u = await adminAuth.getUserByEmail(normalizedEmail);
            await adminAuth.deleteUser(u.uid);
            return { deleted: true, method: 'admin_sdk_email' };
          } catch (e) {
            return { deleted: true, method: 'admin_sdk_already_deleted' };
          }
        }
        console.warn(`[AUTH DELETE NOTICE] Admin SDK notice:`, adminErr?.message);
      }
    }

    // Strategy 2: Directly delete if caller supplied a valid idToken
    if (userToken && firebaseConfig?.apiKey) {
      try {
        const delRes = await fetch(`https://identitytoolkit.googleapis.com/v1/accounts:delete?key=${firebaseConfig.apiKey}`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ idToken: userToken })
        });
        if (delRes.ok) {
          console.log(`[AUTH DELETE] Deleted user ${normalizedEmail} via caller idToken.`);
          return { deleted: true, method: 'caller_id_token' };
        }
      } catch (tokErr) {
        console.warn(`[AUTH DELETE NOTICE] idToken delete warning:`, tokErr);
      }
    }

    // Strategy 3: REST API signInWithPassword -> accounts:delete with candidate passwords
    if (firebaseConfig?.apiKey && candidatePasswords.length > 0) {
      const uniquePasswords = Array.from(new Set(candidatePasswords.filter(p => typeof p === 'string' && p.trim().length > 0)));
      for (const pwd of uniquePasswords) {
        try {
          const signRes = await fetch(`https://identitytoolkit.googleapis.com/v1/accounts:signInWithPassword?key=${firebaseConfig.apiKey}`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              email: normalizedEmail,
              password: pwd,
              returnSecureToken: true
            })
          });
          const signData = await signRes.json();
          if (signData?.idToken) {
            const delRes = await fetch(`https://identitytoolkit.googleapis.com/v1/accounts:delete?key=${firebaseConfig.apiKey}`, {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ idToken: signData.idToken })
            });
            if (delRes.ok) {
              console.log(`[AUTH DELETE] Successfully deleted user ${normalizedEmail} (${uid}) from Firebase Auth via REST API.`);
              return { deleted: true, method: 'rest_credentials_delete' };
            }
          } else if (signData?.error?.message === 'EMAIL_NOT_FOUND') {
            console.log(`[AUTH DELETE] User ${normalizedEmail} is already removed from Firebase Auth.`);
            return { deleted: true, method: 'already_deleted' };
          }
        } catch (passErr) {
          console.warn(`[AUTH DELETE NOTICE] Candidate password trial notice:`, passErr);
        }
      }
    }

    return { deleted: false, method: 'none', details: 'No valid credential or admin SDK available to remove from Firebase Auth' };
  }

  // Master User Deletion Handler (Deletes from Firebase Auth AND purges all Firestore records)
  const handleUserDeletion = async (req: express.Request, res: express.Response) => {
    const caller = await requireAuth(req, res);
    if (!caller) return;

    const { 
      hotelId, 
      staffUid, 
      staffEmail, 
      targetUid, 
      targetEmail, 
      adminUid, 
      adminEmail,
      userPassword,
      userToken
    } = req.body;

    const effectiveUid = staffUid || targetUid;
    const effectiveEmail = staffEmail || targetEmail;

    if (!effectiveUid && !effectiveEmail) {
      return res.status(400).json({ error: "Missing user identification: provide staffUid/targetUid or staffEmail/targetEmail" });
    }

    if (effectiveUid && !isSafeIdentifier(effectiveUid)) {
      return res.status(400).json({ error: "Invalid user identifier." });
    }
    if (hotelId && !isSafeIdentifier(hotelId)) {
      return res.status(400).json({ error: "Invalid hotelId format." });
    }
    if (effectiveEmail && !isValidEmailAddress(effectiveEmail)) {
      return res.status(400).json({ error: "Invalid email format." });
    }

    if (!db) {
      return res.status(500).json({ error: "Database unavailable" });
    }

    try {
      const { doc, getDoc, deleteDoc, collection, query, where, getDocs, addDoc, updateDoc, arrayRemove, serverTimestamp } = await import('firebase/firestore');
      const normalizedEmail = (effectiveEmail || '').trim().toLowerCase();
      let purgedRecordsCount = 0;
      let finalTargetUid = effectiveUid;

      // STEP 1: Fetch target user profile BEFORE deleting to authorize and harvest auth credentials
      let userDocData: any = null;
      if (finalTargetUid) {
        try {
          const userSnap = await getDoc(doc(db, 'users', finalTargetUid));
          if (userSnap.exists()) {
            userDocData = userSnap.data();
          }
        } catch (uGetErr) {
          console.warn("[DELETE USER] Fetch user doc warning:", uGetErr);
        }
      }

      if (!userDocData && normalizedEmail) {
        try {
          const uQuery = query(collection(db, 'users'), where('email', '==', normalizedEmail));
          const uSnap = await getDocs(uQuery);
          if (!uSnap.empty) {
            userDocData = uSnap.docs[0].data();
            if (!finalTargetUid) {
              finalTargetUid = uSnap.docs[0].id;
            }
          }
        } catch (uQErr) {
          console.warn("[DELETE USER] Query user by email warning:", uQErr);
        }
      }

      const effectiveHotelId = hotelId || userDocData?.hotelId || userDocData?.hotel_id;
      const isSuperAdmin = isSuperAdminCaller(caller);
      const isAuthorizedHotelAdmin =
        Boolean(effectiveHotelId) &&
        callerHasStaffManagement(caller, effectiveHotelId) &&
        userDocData?.role !== 'superAdmin' &&
        finalTargetUid !== caller.uid;

      if (!isSuperAdmin && !isAuthorizedHotelAdmin) {
        return res.status(403).json({ error: "Forbidden: You are not authorized to delete this user account." });
      }

      // STEP 2: Harvest candidate passwords for Firebase Auth deletion
      const candidatePasswords: string[] = [];
      if (userPassword) candidatePasswords.push(userPassword);
      if (userDocData?.systemAuthSecret) candidatePasswords.push(userDocData.systemAuthSecret);
      if (userDocData?.initialTempPass) candidatePasswords.push(userDocData.initialTempPass);
      if (userDocData?.temporaryPassword) candidatePasswords.push(userDocData.temporaryPassword);
      if (userDocData?.initialPassword) candidatePasswords.push(userDocData.initialPassword);

      // Check active in-memory tokens
      if (normalizedEmail) {
        for (const [_, memTok] of activeActivationTokens.entries()) {
          if (memTok.email?.toLowerCase() === normalizedEmail && memTok.tempPass) {
            candidatePasswords.push(memTok.tempPass);
          }
        }
      }

      // Query root passwordResetTokens for stored tempPass
      if (normalizedEmail) {
        try {
          const tQuery = query(collection(db, 'passwordResetTokens'), where('targetEmail', '==', normalizedEmail));
          const tSnap = await getDocs(tQuery);
          for (const d of tSnap.docs) {
            const data = d.data();
            if (data.tempPass) candidatePasswords.push(data.tempPass);
          }
        } catch (tErr) {
          console.warn("[DELETE USER] passwordResetTokens lookup warning:", tErr);
        }
      }

      // Query hotel passwordResetTokens if hotelId known
      if (effectiveHotelId && effectiveHotelId !== 'system' && normalizedEmail) {
        try {
          const htQuery = query(collection(db, 'hotels', effectiveHotelId, 'passwordResetTokens'), where('targetEmail', '==', normalizedEmail));
          const htSnap = await getDocs(htQuery);
          for (const d of htSnap.docs) {
            const data = d.data();
            if (data.tempPass) candidatePasswords.push(data.tempPass);
          }
        } catch (htErr) {
          console.warn("[DELETE USER] hotel passwordResetTokens lookup warning:", htErr);
        }
      }

      // STEP 3: DELETE FROM FIREBASE AUTH FIRST
      let authUserDeleted = false;
      let deletionMethod = 'none';

      if (finalTargetUid && normalizedEmail) {
        const authDelResult = await deleteUserFromFirebaseAuth(
          finalTargetUid,
          normalizedEmail,
          candidatePasswords,
          userToken
        );
        authUserDeleted = authDelResult.deleted;
        deletionMethod = authDelResult.method;
      }

      // STEP 4: PURGE FIRESTORE APPLICATION RECORDS
      // 1. Delete user profile doc from users/{finalTargetUid}
      if (finalTargetUid) {
        try {
          await deleteDoc(doc(db, 'users', finalTargetUid));
          purgedRecordsCount++;
        } catch (uErr) {
          console.warn(`[DELETE USER] users/${finalTargetUid} delete warning:`, uErr);
        }
      }

      // 2. Query users collection by email to clean up any duplicate or migration documents
      if (normalizedEmail) {
        try {
          const uQuery = query(collection(db, 'users'), where('email', '==', normalizedEmail));
          const uSnap = await getDocs(uQuery);
          for (const d of uSnap.docs) {
            if (d.id !== finalTargetUid) {
              await deleteDoc(doc(db, 'users', d.id)).catch(() => {});
              purgedRecordsCount++;
            }
          }
        } catch (uQErr) {
          console.warn("[DELETE USER] users query cleanup:", uQErr);
        }
      }

      // 3. Purge password reset / activation tokens
      if (normalizedEmail) {
        try {
          const tQuery = query(collection(db, 'passwordResetTokens'), where('targetEmail', '==', normalizedEmail));
          const tSnap = await getDocs(tQuery);
          for (const d of tSnap.docs) {
            await deleteDoc(doc(db, 'passwordResetTokens', d.id)).catch(() => {});
            purgedRecordsCount++;
          }
        } catch (tErr) {}

        if (effectiveHotelId && effectiveHotelId !== 'system') {
          try {
            const htQuery = query(collection(db, 'hotels', effectiveHotelId, 'passwordResetTokens'), where('targetEmail', '==', normalizedEmail));
            const htSnap = await getDocs(htQuery);
            for (const d of htSnap.docs) {
              await deleteDoc(doc(db, 'hotels', effectiveHotelId, 'passwordResetTokens', d.id)).catch(() => {});
              purgedRecordsCount++;
            }
          } catch (htErr) {}
        }
      }

      // 4. Purge active sessions
      if (effectiveHotelId && effectiveHotelId !== 'system' && normalizedEmail) {
        try {
          const sQuery = query(collection(db, 'hotels', effectiveHotelId, 'sessions'), where('userEmail', '==', normalizedEmail));
          const sSnap = await getDocs(sQuery);
          for (const d of sSnap.docs) {
            await deleteDoc(doc(db, 'hotels', effectiveHotelId, 'sessions', d.id)).catch(() => {});
            purgedRecordsCount++;
          }
        } catch (sErr) {}
      }

      // 5. Purge email notifications outbox records
      if (effectiveHotelId && effectiveHotelId !== 'system' && normalizedEmail) {
        try {
          const nQuery = query(collection(db, 'hotels', effectiveHotelId, 'emailNotifications'), where('recipient', '==', normalizedEmail));
          const nSnap = await getDocs(nQuery);
          for (const d of nSnap.docs) {
            await deleteDoc(doc(db, 'hotels', effectiveHotelId, 'emailNotifications', d.id)).catch(() => {});
            purgedRecordsCount++;
          }
        } catch (nErr) {}
      }

      // 6. Purge user settings
      if (finalTargetUid) {
        try {
          if (effectiveHotelId && effectiveHotelId !== 'system') {
            await deleteDoc(doc(db, 'hotels', effectiveHotelId, 'user_settings', finalTargetUid)).catch(() => {});
          }
          await deleteDoc(doc(db, 'user_settings', finalTargetUid)).catch(() => {});
        } catch (setErr) {}
      }

      // 7. If user had admin role on hotel, remove UID from hotel's adminUIDs array
      if (effectiveHotelId && effectiveHotelId !== 'system' && finalTargetUid) {
        try {
          await updateDoc(doc(db, 'hotels', effectiveHotelId), {
            adminUIDs: arrayRemove(finalTargetUid)
          }).catch(() => {});
        } catch (admRemErr) {}
      }

      // 8. Immutable Audit Trail record
      const auditPayload = {
        action: 'USER_DELETED',
        module: 'StaffManagement',
        targetId: finalTargetUid || 'unknown',
        targetEmail: normalizedEmail,
        performedBy: adminEmail || 'Administrator',
        performedByUid: adminUid || 'admin',
        details: `User ${normalizedEmail} (UID: ${finalTargetUid}) was deleted from the app and Firebase Authentication. All user records, tokens, active sessions, and settings were purged. Auth deletion status: ${authUserDeleted ? 'Success' : 'Notice'} (Method: ${deletionMethod}).`,
        purgedRecordsCount,
        authUserDeleted,
        deletionMethod,
        timestamp: serverTimestamp(),
        createdAt: new Date().toISOString()
      };

      if (effectiveHotelId && effectiveHotelId !== 'system') {
        await addDoc(collection(db, 'hotels', effectiveHotelId, 'auditLogs'), auditPayload).catch(() => {});
      } else {
        await addDoc(collection(db, 'activityLogs'), auditPayload).catch(() => {});
      }

      return res.json({
        success: true,
        message: `User ${normalizedEmail} and all associated records were successfully purged.`,
        purgedRecordsCount,
        authUserDeleted,
        deletionMethod
      });
    } catch (err: any) {
      console.error("User deletion error in endpoint:", err);
      return res.status(500).json({ error: sanitizeErrorForClient(err, "Failed to complete user deletion.") });
    }
  };

  // API Routes: Completely Delete User / Staff Account and Purge Associated Records
  app.post("/api/auth/delete-staff-user", handleUserDeletion);
  app.post("/api/auth/delete-user", handleUserDeletion);

  // API Route: Generic Server-Side Email Dispatch via Resend (emailService.ts)
  app.post("/api/emails/send", async (req, res) => {
    const caller = await requireAuth(req, res);
    if (!caller) return;

    const {
      recipient,
      to,
      subject,
      body,
      html,
      text,
      fromName,
      replyTo,
      idempotencyKey,
      hotelId,
    } = req.body || {};

    if (hotelId !== undefined && hotelId !== null && hotelId !== "") {
      if (!isSafeIdentifier(hotelId)) {
        return res.status(400).json({ error: "Invalid hotelId format." });
      }
      if (!isSuperAdminCaller(caller) && !callerIsHotelStaff(caller, hotelId)) {
        return res.status(403).json({ error: "Forbidden: You are not authorized to send emails for this hotel." });
      }
    } else if (!isSuperAdminCaller(caller)) {
      const callerHotelId = String(caller.profile?.hotelId || caller.profile?.hotel_id || "").trim();
      if (!callerHotelId || !callerIsHotelStaff(caller, callerHotelId)) {
        return res.status(403).json({ error: "Forbidden: Active hotel staff account required to dispatch emails." });
      }
    }

    const targetRecipient = to ?? recipient;
    if (!targetRecipient || (Array.isArray(targetRecipient) && targetRecipient.length === 0)) {
      return res.status(400).json({ error: "Recipient email address is required." });
    }

    if (typeof subject !== "string" || !subject.trim()) {
      return res.status(400).json({ error: "Email subject is required." });
    }

    const hasBodyContent =
      (typeof body === "string" && body.trim().length > 0) ||
      (typeof html === "string" && html.trim().length > 0) ||
      (typeof text === "string" && text.trim().length > 0);

    if (!hasBodyContent) {
      return res.status(400).json({ error: "Email body content (body, html, or text) is required." });
    }

    try {
      const result = await sendEmail({
        recipient: targetRecipient,
        subject,
        body,
        html,
        text,
        fromName: typeof fromName === "string" ? fromName : undefined,
        replyTo: typeof replyTo === "string" ? replyTo : undefined,
        idempotencyKey: typeof idempotencyKey === "string" ? idempotencyKey : undefined,
      });

      if (!result.success) {
        return res.status(result.statusCode || 502).json({
          success: false,
          deliveryState: result.deliveryState,
          provider: result.provider,
          error: result.error || "Failed to dispatch email.",
        });
      }

      return res.status(200).json({
        success: true,
        messageId: result.messageId,
        deliveryState: result.deliveryState,
        provider: result.provider,
      });
    } catch (err: any) {
      console.error("[API /api/emails/send] Unexpected error:", sanitizeErrorForClient(err, "Email dispatch failed."));
      return res.status(500).json({
        success: false,
        error: sanitizeErrorForClient(err, "Failed to dispatch email."),
      });
    }
  });

  // Helper: Encode JS values to Firestore REST API Value format (no Admin SDK / service account required)
  function encodeFirestoreValue(val: any): Record<string, any> {
    if (val === null || val === undefined) return { nullValue: null };
    if (val instanceof Date) return { stringValue: val.toISOString() };
    if (typeof val === "boolean") return { booleanValue: val };
    if (typeof val === "number") {
      return Number.isInteger(val) ? { integerValue: String(val) } : { doubleValue: val };
    }
    if (typeof val === "string") return { stringValue: val };
    if (Array.isArray(val)) {
      return {
        arrayValue: {
          values: val.filter((item) => item !== undefined).map((item) => encodeFirestoreValue(item)),
        },
      };
    }
    if (typeof val === "object") {
      const fields: Record<string, any> = {};
      for (const [k, v] of Object.entries(val)) {
        if (v !== undefined) {
          fields[k] = encodeFirestoreValue(v);
        }
      }
      return { mapValue: { fields } };
    }
    return { stringValue: String(val) };
  }

  // Helper: Read a Firestore document with metadata (updateTime for optimistic concurrency)
  async function readFirestoreDocWithMetaServerSide(
    docPath: string,
    bearerToken?: string
  ): Promise<{ data: Record<string, any>; updateTime?: string; name?: string } | null> {
    if (firebaseConfig?.projectId) {
      try {
        const dbId = firebaseConfig.firestoreDatabaseId || "(default)";
        const encodedPath = docPath
          .split("/")
          .filter(Boolean)
          .map((seg) => encodeURIComponent(seg))
          .join("/");
        const restUrl = `https://firestore.googleapis.com/v1/projects/${firebaseConfig.projectId}/databases/${dbId}/documents/${encodedPath}`;
        const headers: Record<string, string> = {};
        if (bearerToken) {
          headers.Authorization = `Bearer ${bearerToken}`;
        }
        const fsResp = await fetch(restUrl, { headers });
        if (fsResp.ok) {
          const fsDoc = await fsResp.json();
          if (fsDoc?.fields) {
            const decoded: Record<string, any> = {};
            for (const [k, v] of Object.entries(fsDoc.fields)) {
              decoded[k] = decodeFirestoreValue(v);
            }
            return {
              data: decoded,
              updateTime: typeof fsDoc.updateTime === "string" ? fsDoc.updateTime : undefined,
              name: typeof fsDoc.name === "string" ? fsDoc.name : undefined,
            };
          }
        }
      } catch {
        // Fall through to Firestore client SDK fallback
      }
    }

    if (db) {
      try {
        const segments = docPath.split("/").filter(Boolean);
        if (segments.length >= 2 && segments.length % 2 === 0) {
          const { doc, getDoc } = await import("firebase/firestore");
          const snap = await getDoc(doc(db, segments[0], ...segments.slice(1)));
          if (snap.exists()) {
            return { data: snap.data() as Record<string, any> };
          }
        }
      } catch {
        // Return null when inaccessible
      }
    }

    return null;
  }

  // Helper: Read a Firestore document server-side
  async function readFirestoreDocServerSide(
    docPath: string,
    bearerToken?: string
  ): Promise<Record<string, any> | null> {
    const res = await readFirestoreDocWithMetaServerSide(docPath, bearerToken);
    return res ? res.data : null;
  }

  // Helper: Conditional PATCH on Firestore document via authenticated REST API (optimistic concurrency via updateTime)
  async function patchFirestoreFieldsServerSide(
    docPath: string,
    nestedFields: Record<string, any>,
    fieldPaths: string[],
    bearerToken: string,
    expectedUpdateTime?: string
  ): Promise<{ ok: boolean; status: number; updateTime?: string }> {
    if (!firebaseConfig?.projectId || !bearerToken) {
      return { ok: false, status: 500 };
    }
    try {
      const dbId = firebaseConfig.firestoreDatabaseId || "(default)";
      const encodedPath = docPath
        .split("/")
        .filter(Boolean)
        .map((seg) => encodeURIComponent(seg))
        .join("/");
      const params = new URLSearchParams();
      for (const fp of fieldPaths) {
        params.append("updateMask.fieldPaths", fp);
      }
      if (expectedUpdateTime) {
        params.append("currentDocument.updateTime", expectedUpdateTime);
      }
      const restUrl = `https://firestore.googleapis.com/v1/projects/${firebaseConfig.projectId}/databases/${dbId}/documents/${encodedPath}?${params.toString()}`;
      const encodedFields: Record<string, any> = {};
      for (const [k, v] of Object.entries(nestedFields)) {
        if (v !== undefined) {
          encodedFields[k] = encodeFirestoreValue(v);
        }
      }
      const fsResp = await fetch(restUrl, {
        method: "PATCH",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${bearerToken}`,
        },
        body: JSON.stringify({ fields: encodedFields }),
      });
      if (!fsResp.ok) {
        return { ok: false, status: fsResp.status };
      }
      const out = await fsResp.json().catch(() => ({}));
      return {
        ok: true,
        status: fsResp.status,
        updateTime: typeof out?.updateTime === "string" ? out.updateTime : undefined,
      };
    } catch {
      return { ok: false, status: 500 };
    }
  }

  // Helper: Persist tenant-isolated email log document into hotels/{hotelId}/emailNotifications/{logId}
  async function persistTenantEmailLogToFirestore(
    hotelId: string,
    logId: string,
    payload: Record<string, any>,
    bearerToken?: string
  ): Promise<void> {
    if (!firebaseConfig?.projectId || !isSafeIdentifier(hotelId) || !isSafeIdentifier(logId)) {
      return;
    }
    try {
      const dbId = firebaseConfig.firestoreDatabaseId || "(default)";
      const collectionPath =
        hotelId === "SYSTEM"
          ? "systemLogs"
          : `hotels/${encodeURIComponent(hotelId)}/emailNotifications`;
      const restUrl = `https://firestore.googleapis.com/v1/projects/${firebaseConfig.projectId}/databases/${dbId}/documents/${collectionPath}?documentId=${encodeURIComponent(logId)}`;
      const headers: Record<string, string> = { "Content-Type": "application/json" };
      if (bearerToken) {
        headers.Authorization = `Bearer ${bearerToken}`;
      }
      const encodedFields: Record<string, any> = {};
      for (const [k, v] of Object.entries(payload)) {
        if (v !== undefined) {
          encodedFields[k] = encodeFirestoreValue(v);
        }
      }
      await fetch(restUrl, {
        method: "POST",
        headers,
        body: JSON.stringify({ fields: encodedFields }),
      }).catch(() => {});
    } catch {
      // Non-blocking audit log persistence
    }
  }

  // Helper: Query active staff/admins belonging strictly to a specific hotelId (strict tenant isolation)
  async function queryHotelStaffUsersServerSide(
    hotelId: string,
    bearerToken?: string
  ): Promise<Array<{ uid?: string; email?: string; role?: string; staffRole?: string; roles?: string[]; status?: string }>> {
    if (!firebaseConfig?.projectId || !isSafeIdentifier(hotelId)) return [];
    try {
      const dbId = firebaseConfig.firestoreDatabaseId || "(default)";
      const queryUrl = `https://firestore.googleapis.com/v1/projects/${firebaseConfig.projectId}/databases/${dbId}/documents:runQuery`;
      const headers: Record<string, string> = { "Content-Type": "application/json" };
      if (bearerToken) {
        headers.Authorization = `Bearer ${bearerToken}`;
      }
      const body = {
        structuredQuery: {
          from: [{ collectionId: "users" }],
          where: {
            fieldFilter: {
              field: { fieldPath: "hotelId" },
              op: "EQUAL",
              value: { stringValue: hotelId },
            },
          },
          limit: 100,
        },
      };
      const resp = await fetch(queryUrl, {
        method: "POST",
        headers,
        body: JSON.stringify(body),
      });
      if (!resp.ok) return [];
      const rows = await resp.json();
      if (!Array.isArray(rows)) return [];
      const results: Array<{ uid?: string; email?: string; role?: string; staffRole?: string; roles?: string[]; status?: string }> = [];
      for (const row of rows) {
        if (row?.document?.fields) {
          const decoded: Record<string, any> = {};
          for (const [k, v] of Object.entries(row.document.fields)) {
            decoded[k] = decodeFirestoreValue(v);
          }
          // Enforce strict tenant isolation in-code too
          if (String(decoded.hotelId || decoded.hotel_id || "") === hotelId) {
            results.push(decoded);
          }
        }
      }
      return results;
    } catch {
      return [];
    }
  }

  // Bounded in-memory deduplication & in-flight locks for transactional email events
  const sentTransactionalEventKeys = new Map<string, number>();
  const inFlightTransactionalKeys = new Set<string>();
  const TRANSACTIONAL_DEDUPE_TTL_MS = 24 * 60 * 60 * 1000;
  function hasRecentTransactionalEvent(eventKey: string): boolean {
    const existing = sentTransactionalEventKeys.get(eventKey);
    if (!existing) return false;
    if (Date.now() - existing >= TRANSACTIONAL_DEDUPE_TTL_MS) {
      sentTransactionalEventKeys.delete(eventKey);
      return false;
    }
    return true;
  }
  function markTransactionalEventSent(eventKey: string): void {
    if (sentTransactionalEventKeys.size >= 5000) {
      const oldestKey = sentTransactionalEventKeys.keys().next().value;
      if (oldestKey) sentTransactionalEventKeys.delete(oldestKey);
    }
    sentTransactionalEventKeys.set(eventKey, Date.now());
  }

  function formatMoneyForEmail(amount: unknown, currency = "NGN"): string {
    const num = Number(amount);
    if (!Number.isFinite(num)) return "";
    return formatPMSCurrency(num, currency);
  }

  // Shared handler for dedicated server-built reservation notifications (confirmation, checked_in, checked_out, cancelled, no_show)
  async function handleReservationNotification(
    req: express.Request,
    res: express.Response,
    reservationId: string,
    rawEvent: string,
    requestedHotelId?: string
  ) {
    const caller = await requireAuth(req, res);
    if (!caller) return;

    // Per-user rate limit (max 30 reservation notification dispatches per minute per user)
    const userLimit = userEmailRateLimiter.check(`res_notify:${caller.uid}`, 30, 60_000);
    if (!userLimit.allowed) {
      return res.status(429).json({
        error: "Too many email notification requests for this user. Please wait shortly.",
        retryAfterMs: userLimit.retryAfterMs,
      });
    }

    const callerHotelId =
      typeof caller.profile?.hotelId === "string" && caller.profile.hotelId.trim()
        ? caller.profile.hotelId.trim()
        : typeof caller.profile?.hotel_id === "string" && caller.profile.hotel_id.trim()
          ? caller.profile.hotel_id.trim()
          : "";
    const hotelId =
      typeof requestedHotelId === "string" && requestedHotelId.trim()
        ? requestedHotelId.trim()
        : callerHotelId;

    if (!isSafeIdentifier(hotelId) || !isSafeIdentifier(reservationId)) {
      return res.status(400).json({ error: "Valid hotelId and reservationId are required." });
    }

    const normalizedEventMap: Record<
      string,
      {
        canonical:
          | "confirmation"
          | "checked_in"
          | "checked_out"
          | "cancelled"
          | "no_show"
          | "booking_modified"
          | "payment_receipt"
          | "pre_arrival_reminder"
          | "post_stay_feedback_request";
        moduleEvent:
          | "booking_confirmation"
          | "checked_in"
          | "checked_out"
          | "booking_cancellation"
          | "no_show"
          | "booking_modified"
          | "payment_receipt"
          | "pre_arrival_reminder"
          | "post_stay_feedback_request";
      }
    > = {
      confirmation: { canonical: "confirmation", moduleEvent: "booking_confirmation" },
      booking_confirmation: { canonical: "confirmation", moduleEvent: "booking_confirmation" },
      checked_in: { canonical: "checked_in", moduleEvent: "checked_in" },
      checked_out: { canonical: "checked_out", moduleEvent: "checked_out" },
      cancelled: { canonical: "cancelled", moduleEvent: "booking_cancellation" },
      booking_cancellation: { canonical: "cancelled", moduleEvent: "booking_cancellation" },
      no_show: { canonical: "no_show", moduleEvent: "no_show" },
      booking_modified: { canonical: "booking_modified", moduleEvent: "booking_modified" },
      modified: { canonical: "booking_modified", moduleEvent: "booking_modified" },
      payment_receipt: { canonical: "payment_receipt", moduleEvent: "payment_receipt" },
      deposit_received: { canonical: "payment_receipt", moduleEvent: "payment_receipt" },
      pre_arrival_reminder: { canonical: "pre_arrival_reminder", moduleEvent: "pre_arrival_reminder" },
      post_stay_feedback_request: {
        canonical: "post_stay_feedback_request",
        moduleEvent: "post_stay_feedback_request",
      },
    };

    const eventSpec = normalizedEventMap[String(rawEvent || "").trim()];
    if (!eventSpec) {
      return res.status(400).json({
        error:
          "Unsupported reservation notification event. Expected confirmation, checked_in, checked_out, cancelled, no_show, booking_modified, payment_receipt, pre_arrival_reminder, or post_stay_feedback_request.",
      });
    }

    if (!isSuperAdminCaller(caller) && !callerIsHotelStaff(caller, hotelId)) {
      return res.status(403).json({
        error: "Forbidden: You are not authorized to trigger reservation emails for this hotel.",
      });
    }

    const configCheck = validateEmailConfig();
    if (!configCheck.ok) {
      return res.status(503).json({
        success: false,
        deliveryState: "unconfigured",
        error: configCheck.error,
      });
    }

    const rawSuffix =
      typeof req.body?.idempotencySuffix === "string"
        ? req.body.idempotencySuffix.replace(/[^a-zA-Z0-9_-]/g, "").slice(0, 48)
        : "";
    const paymentAmount =
      typeof req.body?.paymentAmount === "number" && Number.isFinite(req.body.paymentAmount)
        ? req.body.paymentAmount
        : undefined;

    const dedupeKey = `res-notify:${hotelId}:${reservationId}:${eventSpec.canonical}${rawSuffix ? `:${rawSuffix}` : ""}`;
    if (inFlightTransactionalKeys.has(dedupeKey) || hasRecentTransactionalEvent(dedupeKey)) {
      return res.status(200).json({
        success: true,
        skipped: true,
        reason: "Notification already dispatched or in progress for this reservation event.",
      });
    }

    inFlightTransactionalKeys.add(dedupeKey);
    try {
      const resMeta = await readFirestoreDocWithMetaServerSide(
        `hotels/${hotelId}/reservations/${reservationId}`,
        caller.idToken
      );

      if (!resMeta || !resMeta.data) {
        return res.status(404).json({ error: "Reservation not found." });
      }
      const reservation = resMeta.data;

      if (reservation.hotelId && String(reservation.hotelId) !== hotelId) {
        return res.status(403).json({
          error: "Forbidden: Reservation does not belong to the specified hotel.",
        });
      }

      // Preserve exact CURRENT reservation status transition guards
      const currentStatus = String(reservation.status || "").toLowerCase();
      if (
        eventSpec.canonical === "confirmation" &&
        (currentStatus === "cancelled" || currentStatus === "no_show")
      ) {
        return res.status(409).json({
          success: false,
          skipped: true,
          error: "Confirmation email cannot be sent for a cancelled or no-show reservation.",
        });
      }
      if (eventSpec.canonical === "checked_in" && currentStatus !== "checked_in") {
        return res.status(409).json({
          success: false,
          skipped: true,
          error: "Check-in email can only be sent when reservation status is checked_in.",
        });
      }
      if (eventSpec.canonical === "checked_out" && currentStatus !== "checked_out") {
        return res.status(409).json({
          success: false,
          skipped: true,
          error: "Check-out email can only be sent when reservation status is checked_out.",
        });
      }
      if (eventSpec.canonical === "cancelled" && currentStatus !== "cancelled") {
        return res.status(409).json({
          success: false,
          skipped: true,
          error: "Cancellation email can only be sent when reservation status is cancelled.",
        });
      }
      if (eventSpec.canonical === "no_show" && currentStatus !== "no_show") {
        return res.status(409).json({
          success: false,
          skipped: true,
          error: "No-show alert can only be sent when reservation status is no_show.",
        });
      }

      const staffUsers =
        eventSpec.moduleEvent === "no_show"
          ? await queryHotelStaffUsersServerSide(hotelId, caller.idToken)
          : undefined;

      // Delegate rendering, template resolution, default fallback, and dispatch to the Email Customization Module
      const dispatchRes = await sendHotelEmail(hotelId, eventSpec.moduleEvent, {
        reservationId,
        bearerToken: caller.idToken,
        idempotencySuffix: rawSuffix || undefined,
        paymentAmount,
        staffUsers,
        preloaded: {
          reservation,
          reservationUpdateTime: resMeta.updateTime,
        },
      });

      if (dispatchRes.skipped) {
        if (dispatchRes.deduplicated) {
          markTransactionalEventSent(dedupeKey);
        }
        return res.status(200).json({
          success: true,
          skipped: true,
          reason: dispatchRes.reason || "Email skipped.",
        });
      }

      if (!dispatchRes.ok) {
        return res.status(dispatchRes.statusCode || 502).json({
          success: false,
          deliveryState: dispatchRes.deliveryState || "failed",
          provider: dispatchRes.provider || "resend",
          error: dispatchRes.error || "Failed to dispatch reservation email.",
        });
      }

      markTransactionalEventSent(dedupeKey);
      return res.status(200).json({
        success: true,
        messageId: dispatchRes.messageId,
        logId: dispatchRes.logId,
        deliveryState: dispatchRes.deliveryState || "accepted_by_provider",
        provider: dispatchRes.provider || "resend",
      });
    } catch (err: any) {
      console.error(
        "[API /api/reservations/:id/notify] Error:",
        sanitizeErrorForClient(err, "Reservation email dispatch failed.")
      );
      return res.status(500).json({
        success: false,
        error: sanitizeErrorForClient(err, "Failed to process reservation email notification."),
      });
    } finally {
      inFlightTransactionalKeys.delete(dedupeKey);
    }
  }

  // API Route: Dedicated Authenticated Reservation Notification Endpoint
  app.post("/api/reservations/:id/notify", async (req, res) => {
    const reservationId = String(req.params.id || "").trim();
    const { event, eventType, hotelId } = req.body || {};
    return handleReservationNotification(
      req,
      res,
      reservationId,
      String(event || eventType || ""),
      typeof hotelId === "string" ? hotelId : undefined
    );
  });

  // Backward-compatible alias delegating to the same strict reservation notification handler
  app.post("/api/emails/reservation-event", async (req, res) => {
    const { hotelId, reservationId, eventType, event } = req.body || {};
    return handleReservationNotification(
      req,
      res,
      String(reservationId || "").trim(),
      String(event || eventType || ""),
      typeof hotelId === "string" ? hotelId : undefined
    );
  });

  // API Route: Unified Authenticated Multi-Tenant Module Event Notification Endpoint
  app.post("/api/notifications/events", async (req, res) => {
    const caller = await requireAuth(req, res);
    if (!caller) return;

    const userLimit = userEmailRateLimiter.check(`module_notify:${caller.uid}`, 40, 60_000);
    if (!userLimit.allowed) {
      return res.status(429).json({
        error: "Too many notification requests for this user. Please wait shortly.",
        retryAfterMs: userLimit.retryAfterMs,
      });
    }

    const {
      hotelId: rawHotelId,
      eventType,
      entityId,
      reservationId,
      guestId,
      corporateId,
      staffUid,
      idempotencyKey: clientIdemp,
      metadata: rawMetadata,
    } = req.body || {};

    const callerHotelId =
      typeof caller.profile?.hotelId === "string" && caller.profile.hotelId.trim()
        ? caller.profile.hotelId.trim()
        : typeof caller.profile?.hotel_id === "string" && caller.profile.hotel_id.trim()
          ? caller.profile.hotel_id.trim()
          : "";
    const hotelId =
      typeof rawHotelId === "string" && rawHotelId.trim() ? rawHotelId.trim() : callerHotelId;

    if (!isSafeIdentifier(hotelId)) {
      return res.status(400).json({ error: "Valid hotelId is required." });
    }

    const allowedModuleEvents = new Set<MultiTenantEmailEventType>([
      "reservation.room_transferred",
      "reservation.stay_extended",
      "payment.received",
      "deposit.received",
      "invoice.issued",
      "receipt.sent",
      "refund.processed",
      "folio.charge_posted",
      "folio.charge_voided",
      "folio.discount_applied",
      "folio.balance_transferred",
      "fnb.order_posted",
      "fnb.order_voided",
      "housekeeping.room_ready",
      "housekeeping.inspection_failed",
      "housekeeping.guest_request",
      "maintenance.issue_reported",
      "maintenance.issue_resolved",
      "guest.profile_created",
      "guest.blacklisted",
      "staff.account_status_changed",
      "hotel.registered",
      "corporate.account_created",
      "corporate.city_ledger_transfer",
      "corporate.payment_settled",
      "corporate.low_balance_alert",
      "subscription.renewed",
      "subscription.expiring_or_expired",
      "tracking_code.request_status_updated",
      "loyalty.account_activated",
      "loyalty.points_awarded",
      "loyalty.points_deducted",
      "loyalty.points_redeemed",
      "loyalty.tier_upgraded",
      "loyalty.points_expiring",
      "loyalty.points_expired",
      "system.daily_revenue_deficit",
      "system.operational_alert",
    ]);

    if (typeof eventType !== "string" || !allowedModuleEvents.has(eventType as MultiTenantEmailEventType)) {
      return res.status(400).json({ error: "Unsupported multi-tenant notification eventType." });
    }
    const typedEvent = eventType as MultiTenantEmailEventType;

    // Enforce strict tenant isolation
    if (!isSuperAdminCaller(caller) && !callerIsHotelStaff(caller, hotelId)) {
      return res.status(403).json({
        error: "Forbidden: You are not authorized to dispatch notifications for this hotel.",
      });
    }

    const configCheck = validateEmailConfig();
    if (!configCheck.ok) {
      return res.status(503).json({
        success: false,
        deliveryState: "unconfigured",
        error: configCheck.error,
      });
    }

    const safeEntityId = typeof entityId === "string" && isSafeIdentifier(entityId) ? entityId : "";
    const safeResId =
      typeof reservationId === "string" && isSafeIdentifier(reservationId) ? reservationId : "";
    const safeGuestId = typeof guestId === "string" && isSafeIdentifier(guestId) ? guestId : "";
    const safeCorpId =
      typeof corporateId === "string" && isSafeIdentifier(corporateId) ? corporateId : "";
    const safeStaffUid = typeof staffUid === "string" && isSafeIdentifier(staffUid) ? staffUid : "";
    const meta =
      rawMetadata && typeof rawMetadata === "object" && !Array.isArray(rawMetadata)
        ? (rawMetadata as Record<string, any>)
        : {};

    const cleanMetaStr = (key: string, maxLen = 140): string | undefined => {
      const v = meta[key];
      if (v === undefined || v === null) return undefined;
      const s = String(v).trim();
      return s ? s.slice(0, maxLen) : undefined;
    };

    const dedupeSuffix =
      typeof clientIdemp === "string" && clientIdemp.trim()
        ? clientIdemp.trim().slice(0, 80)
        : safeEntityId || safeResId || safeCorpId || safeStaffUid || safeGuestId || "general";
    const dedupeKey = `evt:${hotelId}:${typedEvent}:${dedupeSuffix}`;

    if (inFlightTransactionalKeys.has(dedupeKey) || hasRecentTransactionalEvent(dedupeKey)) {
      return res.status(200).json({
        success: true,
        skipped: true,
        reason: "Notification already dispatched for this event.",
      });
    }

    inFlightTransactionalKeys.add(dedupeKey);
    try {
      const [hotelDoc, systemSettings] = await Promise.all([
        readFirestoreDocServerSide(`hotels/${hotelId}`, caller.idToken),
        readFirestoreDocServerSide("system/settings"),
      ]);

      if (!hotelDoc && hotelId !== "SYSTEM") {
        return res.status(404).json({ error: "Hotel organization not found." });
      }

      const appUrl = getAppUrl();
      const hotelBrand = resolveHotelBrandContext(hotelId, hotelDoc, appUrl);
      const platformBrand = resolvePlatformBrandContext(systemSettings, appUrl);

      // Load optional authoritative tenant records server-side (strictly under hotels/{hotelId})
      const [reservationDoc, guestDoc, corporateDoc, staffDoc, reservationLedgerEntries] = await Promise.all([
        safeResId
          ? readFirestoreDocServerSide(`hotels/${hotelId}/reservations/${safeResId}`, caller.idToken)
          : Promise.resolve(null),
        safeGuestId
          ? readFirestoreDocServerSide(`hotels/${hotelId}/guests/${safeGuestId}`, caller.idToken)
          : Promise.resolve(null),
        safeCorpId
          ? readFirestoreDocServerSide(
              `hotels/${hotelId}/corporate_accounts/${safeCorpId}`,
              caller.idToken
            )
          : Promise.resolve(null),
        safeStaffUid
          ? readFirestoreDocServerSide(`users/${safeStaffUid}`, caller.idToken)
          : Promise.resolve(null),
        safeResId
          ? fsQueryReservationLedger(hotelId, safeResId, caller.idToken).catch(() => [])
          : Promise.resolve([]),
      ]);

      // Verify any fetched cross-collection staff record belongs to this exact hotel
      const verifiedStaffDoc =
        staffDoc && String(staffDoc.hotelId || staffDoc.hotel_id || "") === hotelId
          ? staffDoc
          : null;

      // Resolve authoritative guest email from reservation or guest profile
      let resolvedGuestEmail =
        (reservationDoc && typeof reservationDoc.guestEmail === "string"
          ? reservationDoc.guestEmail.trim()
          : "") ||
        (guestDoc && typeof guestDoc.email === "string" ? guestDoc.email.trim() : "");
      if (
        !resolvedGuestEmail &&
        reservationDoc &&
        typeof reservationDoc.guestId === "string" &&
        isSafeIdentifier(reservationDoc.guestId)
      ) {
        const linkedGuest = await readFirestoreDocServerSide(
          `hotels/${hotelId}/guests/${reservationDoc.guestId}`,
          caller.idToken
        );
        if (linkedGuest && typeof linkedGuest.email === "string") {
          resolvedGuestEmail = linkedGuest.email.trim();
        }
      }
      if (!isValidEmailAddress(resolvedGuestEmail)) resolvedGuestEmail = "";

      const resolvedGuestName =
        (reservationDoc && typeof reservationDoc.guestName === "string" && reservationDoc.guestName.trim()) ||
        (guestDoc && typeof guestDoc.name === "string" && guestDoc.name.trim()) ||
        cleanMetaStr("guestName") ||
        "Guest";

      const resolvedCorpEmail =
        corporateDoc && typeof corporateDoc.email === "string" && isValidEmailAddress(corporateDoc.email.trim())
          ? corporateDoc.email.trim()
          : "";

      const staffUsersCache: { loaded: boolean; list: any[] } = { loaded: false, list: [] };
      const getHotelStaff = async () => {
        if (!staffUsersCache.loaded) {
          staffUsersCache.list = await queryHotelStaffUsersServerSide(hotelId, caller.idToken);
          staffUsersCache.loaded = true;
        }
        return staffUsersCache.list;
      };

      type DispatchPlan = {
        audience: EmailRecipientAudience;
        recipients: string[];
        brand: typeof hotelBrand;
        recipientName?: string;
        rows: EmailSummaryRow[];
        extraHtml?: string;
        extraText?: string;
        note?: string;
        subjectOverride?: string;
        keySuffix: string;
      };

      const plans: DispatchPlan[] = [];
      const amtStr =
        meta.amount !== undefined ? formatMoneyForEmail(meta.amount, hotelBrand.currency) : undefined;
      const roomStr =
        (reservationDoc?.roomNumber ? `Room ${reservationDoc.roomNumber}` : undefined) ||
        (cleanMetaStr("roomNumber") ? `Room ${cleanMetaStr("roomNumber")}` : undefined);

      let enrichedHotelDocForFin = hotelDoc;
      if (
        reservationDoc?.status === "checked_in" &&
        reservationDoc?.autoNightDeduction !== false &&
        hotelDoc &&
        !Array.isArray((hotelDoc as any).rooms)
      ) {
        const [roomsList, roomTypesList, corpRatesList] = await Promise.all([
          fsListCollection(`hotels/${hotelId}/rooms`, caller.idToken, 300).catch(() => []),
          fsListCollection(`hotels/${hotelId}/room_types`, caller.idToken, 200).catch(() => []),
          reservationDoc.corporateId
            ? fsListCollection(`hotels/${hotelId}/corporate_rates`, caller.idToken, 200).catch(() => [])
            : Promise.resolve([]),
        ]);
        if (roomsList.length > 0 || roomTypesList.length > 0 || corpRatesList.length > 0) {
          enrichedHotelDocForFin = {
            ...hotelDoc,
            rooms: roomsList,
            roomTypes: roomTypesList,
            corporateRates: corpRatesList,
          };
        }
      }

      const resolvedFin = resolveNotificationEventFinancials({
        eventType: typedEvent,
        hotel: enrichedHotelDocForFin,
        reservation: reservationDoc,
        ledgerEntries: reservationLedgerEntries,
        meta,
        corporateCurrentBalance:
          corporateDoc?.currentBalance !== undefined && Number.isFinite(Number(corporateDoc.currentBalance))
            ? Number(corporateDoc.currentBalance)
            : null,
      });
      const financialBreakdown = resolvedFin.financialBreakdown;

      switch (typedEvent) {
        case "deposit.received": {
          const depositDateLabel = cleanMetaStr("transactionDate")
            ? new Date(cleanMetaStr("transactionDate")!).toLocaleString("en-US", {
                year: "numeric",
                month: "short",
                day: "numeric",
                hour: "2-digit",
                minute: "2-digit",
              })
            : new Date().toLocaleString("en-US", {
                year: "numeric",
                month: "short",
                day: "numeric",
                hour: "2-digit",
                minute: "2-digit",
              });
          const updatedBalanceStr =
            meta.depositBalanceAfter !== undefined
              ? formatMoneyForEmail(meta.depositBalanceAfter, hotelBrand.currency)
              : undefined;
          const rows: EmailSummaryRow[] = [
            { label: "Hotel", value: hotelBrand.hotelName },
            { label: "Guest", value: resolvedGuestName },
            ...(amtStr ? [{ label: "Deposit Amount", value: amtStr }] : []),
            { label: "Deposit Date", value: depositDateLabel },
            ...(cleanMetaStr("paymentMethod")
              ? [{ label: "Payment Method", value: cleanMetaStr("paymentMethod")!.toUpperCase() }]
              : []),
            ...(cleanMetaStr("reference")
              ? [{ label: "Deposit Reference", value: cleanMetaStr("reference")! }]
              : safeEntityId
                ? [{ label: "Deposit Reference", value: safeEntityId }]
                : []),
            ...(updatedBalanceStr
              ? [{ label: "Updated Deposit Balance", value: updatedBalanceStr }]
              : []),
          ];
          if (resolvedGuestEmail) {
            plans.push({
              audience: "guest",
              recipients: [resolvedGuestEmail],
              brand: hotelBrand,
              recipientName: resolvedGuestName,
              rows,
              keySuffix: "guest",
            });
          }
          break;
        }

        case "payment.received":
        case "receipt.sent":
        case "invoice.issued":
        case "refund.processed": {
          const isRefund = typedEvent === "refund.processed";
          const rows: EmailSummaryRow[] = [
            { label: "Hotel", value: hotelBrand.hotelName },
            { label: "Guest", value: resolvedGuestName },
            ...(safeResId ? [{ label: "Booking Reference", value: safeResId.slice(0, 8).toUpperCase() }] : []),
            ...(roomStr ? [{ label: "Room", value: roomStr }] : []),
            ...(!isRefund && resolvedFin.taxAmount && resolvedFin.taxAmount > 0.005
              ? [
                  ...(resolvedFin.subtotalAmount !== undefined
                    ? [
                        {
                          label: "Subtotal",
                          value: formatMoneyForEmail(resolvedFin.subtotalAmount, hotelBrand.currency),
                        },
                      ]
                    : []),
                  {
                    label: resolvedFin.taxLabel || "Taxes & VAT",
                    value: formatMoneyForEmail(resolvedFin.taxAmount, hotelBrand.currency),
                  },
                ]
              : []),
            ...(!isRefund && financialBreakdown.originalAmount > 0
              ? [
                  {
                    label: "Original Amount",
                    value: formatMoneyForEmail(financialBreakdown.originalAmount, hotelBrand.currency),
                  },
                ]
              : []),
            ...(!isRefund && financialBreakdown.discountAmount > 0
              ? [
                  {
                    label: "Discount Granted",
                    value: `-${formatMoneyForEmail(financialBreakdown.discountAmount, hotelBrand.currency)}`,
                  },
                ]
              : []),
            ...(amtStr
              ? [
                  {
                    label: isRefund ? "Refund Amount" : "Amount Paid",
                    value: amtStr,
                  },
                ]
              : !isRefund && financialBreakdown.amountPaid > 0
                ? [
                    {
                      label: "Amount Paid",
                      value: formatMoneyForEmail(financialBreakdown.amountPaid, hotelBrand.currency),
                    },
                  ]
                : []),
            ...(cleanMetaStr("outletName") ? [{ label: "Outlet / Source", value: cleanMetaStr("outletName")! }] : []),
            ...(cleanMetaStr("billNumber") ? [{ label: "Order / Bill #", value: cleanMetaStr("billNumber")! }] : []),
            ...(cleanMetaStr("items", 240) ? [{ label: "Items", value: cleanMetaStr("items", 240)! }] : []),
            ...(cleanMetaStr("paymentMethod")
              ? [{ label: "Method", value: cleanMetaStr("paymentMethod")!.toUpperCase() }]
              : []),
            ...(cleanMetaStr("reference") ? [{ label: "Reference", value: cleanMetaStr("reference")! }] : []),
            ...(cleanMetaStr("reason") ? [{ label: "Reason", value: cleanMetaStr("reason")! }] : []),
            ...(meta.depositBalanceAfter !== undefined && Number.isFinite(Number(meta.depositBalanceAfter))
              ? [
                  {
                    label: "Remaining Deposit Balance",
                    value: formatMoneyForEmail(meta.depositBalanceAfter, hotelBrand.currency),
                  },
                ]
              : []),
            ...(!isRefund && (reservationDoc || meta.outstandingBalance !== undefined)
              ? [
                  {
                    label: "Remaining Balance",
                    value: formatMoneyForEmail(financialBreakdown.remainingBalance, hotelBrand.currency),
                  },
                  {
                    label: "Payment Status",
                    value: financialBreakdown.paymentStatus,
                  },
                ]
              : []),
          ];

          if (resolvedGuestEmail) {
            plans.push({
              audience: "guest",
              recipients: [resolvedGuestEmail],
              brand: hotelBrand,
              recipientName: resolvedGuestName,
              rows,
              keySuffix: "guest",
            });
          } else if (typedEvent === "invoice.issued" && resolvedCorpEmail) {
            plans.push({
              audience: "corporate",
              recipients: [resolvedCorpEmail],
              brand: hotelBrand,
              recipientName: String(corporateDoc?.contactPerson || corporateDoc?.name || ""),
              rows,
              keySuffix: "corporate",
            });
          }

          if (typedEvent === "refund.processed") {
            const financeStaff = resolveHotelOperationalRecipients(
              hotelDoc,
              typedEvent,
              await getHotelStaff()
            );
            if (financeStaff.length > 0) {
              plans.push({
                audience: "hotel_staff",
                recipients: financeStaff,
                brand: hotelBrand,
                rows,
                note: "Operational finance copy for audit & reconciliation.",
                keySuffix: "staff",
              });
            }
          }
          break;
        }

        case "folio.charge_posted": {
          if (resolvedGuestEmail) {
            const chargeDateLabel = new Date().toLocaleString("en-US", {
              year: "numeric",
              month: "short",
              day: "numeric",
              hour: "2-digit",
              minute: "2-digit",
            });
            const categoryLabel = cleanMetaStr("category")
              ? cleanMetaStr("category")!
                  .replace(/_/g, " ")
                  .replace(/\b\w/g, (c) => c.toUpperCase())
              : undefined;
            const rows: EmailSummaryRow[] = [
              { label: "Hotel", value: hotelBrand.hotelName },
              { label: "Guest", value: resolvedGuestName },
              ...(safeResId ? [{ label: "Booking Reference", value: safeResId.slice(0, 8).toUpperCase() }] : []),
              ...(roomStr ? [{ label: "Room", value: roomStr }] : []),
              ...(categoryLabel ? [{ label: "Category", value: categoryLabel }] : []),
              ...(cleanMetaStr("description", 240)
                ? [{ label: "Item / Description", value: cleanMetaStr("description", 240)! }]
                : []),
              ...(amtStr ? [{ label: "Amount Charged", value: amtStr }] : []),
              { label: "Posted On", value: chargeDateLabel },
              ...(cleanMetaStr("reference") ? [{ label: "Reference", value: cleanMetaStr("reference")! }] : []),
              ...(reservationDoc
                ? [
                    {
                      label: "Updated Remaining Balance",
                      value: formatMoneyForEmail(financialBreakdown.remainingBalance, hotelBrand.currency),
                    },
                    {
                      label: "Account Status",
                      value: financialBreakdown.paymentStatus,
                    },
                  ]
                : []),
            ];
            plans.push({
              audience: "guest",
              recipients: [resolvedGuestEmail],
              brand: hotelBrand,
              recipientName: resolvedGuestName,
              rows,
              keySuffix: "guest",
            });
          }
          break;
        }

        case "folio.charge_voided": {
          if (resolvedGuestEmail) {
            const rows: EmailSummaryRow[] = [
              { label: "Hotel", value: hotelBrand.hotelName },
              { label: "Guest", value: resolvedGuestName },
              ...(safeResId ? [{ label: "Booking Reference", value: safeResId.slice(0, 8).toUpperCase() }] : []),
              ...(roomStr ? [{ label: "Room", value: roomStr }] : []),
              ...(cleanMetaStr("description", 240)
                ? [{ label: "Reversed Entry", value: cleanMetaStr("description", 240)! }]
                : []),
              ...(amtStr ? [{ label: "Reversed Amount", value: amtStr }] : []),
              ...(cleanMetaStr("reason", 200) ? [{ label: "Reason", value: cleanMetaStr("reason", 200)! }] : []),
              ...(reservationDoc
                ? [
                    {
                      label: "Updated Remaining Balance",
                      value: formatMoneyForEmail(financialBreakdown.remainingBalance, hotelBrand.currency),
                    },
                  ]
                : []),
            ];
            plans.push({
              audience: "guest",
              recipients: [resolvedGuestEmail],
              brand: hotelBrand,
              recipientName: resolvedGuestName,
              rows,
              keySuffix: "guest",
            });
          }
          break;
        }

        case "folio.discount_applied": {
          if (resolvedGuestEmail) {
            const rows: EmailSummaryRow[] = [
              { label: "Hotel", value: hotelBrand.hotelName },
              { label: "Guest", value: resolvedGuestName },
              ...(safeResId ? [{ label: "Booking Reference", value: safeResId.slice(0, 8).toUpperCase() }] : []),
              ...(roomStr ? [{ label: "Room", value: roomStr }] : []),
              ...(cleanMetaStr("description", 240)
                ? [{ label: "Discount / Credit", value: cleanMetaStr("description", 240)! }]
                : []),
              ...(amtStr ? [{ label: "Discount Amount", value: `-${amtStr}` }] : []),
              ...(reservationDoc
                ? [
                    {
                      label: "Updated Remaining Balance",
                      value: formatMoneyForEmail(financialBreakdown.remainingBalance, hotelBrand.currency),
                    },
                    {
                      label: "Account Status",
                      value: financialBreakdown.paymentStatus,
                    },
                  ]
                : []),
            ];
            plans.push({
              audience: "guest",
              recipients: [resolvedGuestEmail],
              brand: hotelBrand,
              recipientName: resolvedGuestName,
              rows,
              keySuffix: "guest",
            });
          }
          break;
        }

        case "folio.balance_transferred": {
          if (resolvedGuestEmail) {
            const rows: EmailSummaryRow[] = [
              { label: "Hotel", value: hotelBrand.hotelName },
              { label: "Guest", value: resolvedGuestName },
              ...(safeResId ? [{ label: "Booking Reference", value: safeResId.slice(0, 8).toUpperCase() }] : []),
              ...(roomStr ? [{ label: "Room", value: roomStr }] : []),
              ...(amtStr ? [{ label: "Amount Transferred", value: amtStr }] : []),
              ...(cleanMetaStr("transferTarget", 180)
                ? [{ label: "Transferred To", value: cleanMetaStr("transferTarget", 180)! }]
                : []),
              ...(cleanMetaStr("description", 240)
                ? [{ label: "Details", value: cleanMetaStr("description", 240)! }]
                : []),
              ...(cleanMetaStr("reason", 200) ? [{ label: "Notes", value: cleanMetaStr("reason", 200)! }] : []),
              ...(reservationDoc
                ? [
                    {
                      label: "Updated Remaining Balance",
                      value: formatMoneyForEmail(financialBreakdown.remainingBalance, hotelBrand.currency),
                    },
                  ]
                : []),
            ];
            plans.push({
              audience: "guest",
              recipients: [resolvedGuestEmail],
              brand: hotelBrand,
              recipientName: resolvedGuestName,
              rows,
              keySuffix: "guest",
            });
          }
          break;
        }

        case "reservation.room_transferred": {
          if (resolvedGuestEmail) {
            const prevRoom = cleanMetaStr("previousRoomNumber");
            const prevType = cleanMetaStr("previousRoomType");
            const newRoomNum = cleanMetaStr("roomNumber") || (reservationDoc?.roomNumber ? String(reservationDoc.roomNumber) : undefined);
            const newType = cleanMetaStr("newRoomType") || (reservationDoc?.roomType ? String(reservationDoc.roomType) : undefined);
            const rawPriceDiffNum =
              meta.priceDifference !== undefined && Number.isFinite(Number(meta.priceDifference))
                ? Number(meta.priceDifference)
                : 0;
            const effectiveRateAdj =
              resolvedFin.rateAdjustments && Math.abs(resolvedFin.rateAdjustments) > 0.005
                ? resolvedFin.rateAdjustments
                : rawPriceDiffNum;
            const updatedStayTotal =
              resolvedFin.totalAmount !== undefined
                ? resolvedFin.totalAmount
                : financialBreakdown.hasFinancialData
                  ? financialBreakdown.netPayableAmount
                  : undefined;
            const amountPaidVal =
              resolvedFin.amountPaid !== undefined
                ? resolvedFin.amountPaid
                : financialBreakdown.amountPaid;
            const remainingBalVal =
              resolvedFin.balanceDue ?? financialBreakdown.remainingBalance;

            const rows: EmailSummaryRow[] = [
              ...(safeResId ? [{ label: "Booking Reference", value: safeResId.slice(0, 8).toUpperCase() }] : []),
              { label: "Guest Name", value: resolvedGuestName },
              ...(prevRoom
                ? [{ label: "Previous Room", value: `Room ${prevRoom}${prevType ? ` (${prevType})` : ""}` }]
                : []),
              ...(newRoomNum
                ? [{ label: "New Room", value: `Room ${newRoomNum}${newType ? ` (${newType})` : ""}` }]
                : []),
              ...(reservationDoc?.checkIn ? [{ label: "Check-In", value: String(reservationDoc.checkIn) }] : []),
              ...(reservationDoc?.checkOut ? [{ label: "Check-Out", value: String(reservationDoc.checkOut) }] : []),
              ...(Math.abs(effectiveRateAdj) > 0.005
                ? [
                    {
                      label: "Rate Adjustment",
                      value: formatPMSCurrency(effectiveRateAdj, hotelBrand.currency, 1500, { forcePlusSign: true }),
                    },
                  ]
                : []),
              ...(updatedStayTotal !== undefined
                ? [{ label: "Updated Stay Total", value: formatMoneyForEmail(updatedStayTotal, hotelBrand.currency) }]
                : []),
              ...(reservationDoc || financialBreakdown.hasFinancialData
                ? [
                    {
                      label: "Amount Paid",
                      value: formatMoneyForEmail(amountPaidVal, hotelBrand.currency),
                    },
                    {
                      label: "Remaining Balance",
                      value: formatMoneyForEmail(remainingBalVal, hotelBrand.currency),
                    },
                  ]
                : []),
            ];
            plans.push({
              audience: "guest",
              recipients: [resolvedGuestEmail],
              brand: hotelBrand,
              recipientName: resolvedGuestName,
              rows,
              keySuffix: "guest",
            });
          }
          break;
        }

        case "reservation.stay_extended": {
          if (resolvedGuestEmail) {
            const prevCheckOut = cleanMetaStr("previousCheckOut");
            const nextCheckOut = cleanMetaStr("newCheckOut") || (reservationDoc?.checkOut ? String(reservationDoc.checkOut) : undefined);
            const extraNightsNum =
              meta.extraNights !== undefined && Number.isFinite(Number(meta.extraNights))
                ? Number(meta.extraNights)
                : undefined;
            const totalNightsNum =
              meta.totalNights !== undefined && Number.isFinite(Number(meta.totalNights))
                ? Number(meta.totalNights)
                : undefined;
            const extRateNum =
              meta.extensionNightlyRate !== undefined && Number.isFinite(Number(meta.extensionNightlyRate))
                ? Number(meta.extensionNightlyRate)
                : undefined;
            const addChargeNum =
              meta.additionalCharge !== undefined && Number.isFinite(Number(meta.additionalCharge))
                ? Number(meta.additionalCharge)
                : undefined;
            const updatedTotalNum =
              meta.newTotalAmount !== undefined && Number.isFinite(Number(meta.newTotalAmount))
                ? Number(meta.newTotalAmount)
                : undefined;

            const rows: EmailSummaryRow[] = [
              { label: "Hotel", value: hotelBrand.hotelName },
              { label: "Guest", value: resolvedGuestName },
              ...(safeResId ? [{ label: "Booking Reference", value: safeResId.slice(0, 8).toUpperCase() }] : []),
              ...(roomStr ? [{ label: "Room", value: roomStr }] : []),
              ...(reservationDoc?.checkIn ? [{ label: "Check-In Date", value: String(reservationDoc.checkIn) }] : []),
              ...(prevCheckOut ? [{ label: "Previous Check-Out", value: prevCheckOut }] : []),
              ...(nextCheckOut ? [{ label: "New Check-Out Date", value: nextCheckOut }] : []),
              ...(extraNightsNum !== undefined && extraNightsNum > 0
                ? [{ label: "Additional Nights", value: `+${extraNightsNum} night${extraNightsNum === 1 ? "" : "s"}` }]
                : []),
              ...(totalNightsNum !== undefined && totalNightsNum > 0
                ? [{ label: "Updated Total Nights", value: `${totalNightsNum} night${totalNightsNum === 1 ? "" : "s"}` }]
                : []),
              ...(extRateNum !== undefined && extRateNum > 0
                ? [{ label: "Extension Rate", value: `${formatMoneyForEmail(extRateNum, hotelBrand.currency)} / night` }]
                : []),
              ...(addChargeNum !== undefined && addChargeNum > 0
                ? [{ label: "Additional Charge", value: formatMoneyForEmail(addChargeNum, hotelBrand.currency) }]
                : []),
              ...((resolvedFin.totalAmount ?? updatedTotalNum) !== undefined
                ? [{ label: "Updated Stay Total", value: formatMoneyForEmail(resolvedFin.totalAmount ?? updatedTotalNum, hotelBrand.currency) }]
                : []),
              ...(financialBreakdown.amountPaid > 0
                ? [{ label: "Amount Paid", value: formatMoneyForEmail(financialBreakdown.amountPaid, hotelBrand.currency) }]
                : []),
              ...(reservationDoc
                ? [
                    {
                      label: "Remaining Balance",
                      value: formatMoneyForEmail(
                        resolvedFin.balanceDue ?? financialBreakdown.remainingBalance,
                        hotelBrand.currency
                      ),
                    },
                  ]
                : []),
            ];
            plans.push({
              audience: "guest",
              recipients: [resolvedGuestEmail],
              brand: hotelBrand,
              recipientName: resolvedGuestName,
              rows,
              keySuffix: "guest",
            });
          }
          break;
        }

        case "fnb.order_posted": {
          if (resolvedGuestEmail) {
            plans.push({
              audience: "guest",
              recipients: [resolvedGuestEmail],
              brand: hotelBrand,
              recipientName: resolvedGuestName,
              rows: [
                { label: "Hotel", value: hotelBrand.hotelName },
                { label: "Guest", value: resolvedGuestName },
                ...(safeResId ? [{ label: "Booking Reference", value: safeResId.slice(0, 8).toUpperCase() }] : []),
                ...(roomStr ? [{ label: "Room", value: roomStr }] : []),
                ...(cleanMetaStr("billNumber") ? [{ label: "Order / Bill #", value: cleanMetaStr("billNumber")! }] : []),
                ...(cleanMetaStr("items", 240)
                  ? [{ label: "Items", value: cleanMetaStr("items", 240)! }]
                  : cleanMetaStr("description", 240)
                    ? [{ label: "Description", value: cleanMetaStr("description", 240)! }]
                    : []),
                ...(amtStr ? [{ label: "Amount Posted", value: amtStr }] : []),
                ...(cleanMetaStr("outletName") ? [{ label: "Outlet", value: cleanMetaStr("outletName")! }] : []),
                ...(reservationDoc
                  ? [
                      {
                        label: "Updated Remaining Balance",
                        value: formatMoneyForEmail(financialBreakdown.remainingBalance, hotelBrand.currency),
                      },
                    ]
                  : []),
              ],
              keySuffix: "guest",
            });
          }
          break;
        }

        case "fnb.order_voided": {
          const voidRows: EmailSummaryRow[] = [
            ...(cleanMetaStr("billNumber") ? [{ label: "Order / Bill #", value: cleanMetaStr("billNumber")! }] : []),
            ...(roomStr ? [{ label: "Room", value: roomStr }] : []),
            ...(amtStr ? [{ label: "Voided Amount", value: amtStr }] : []),
            ...(cleanMetaStr("reason") ? [{ label: "Void Reason", value: cleanMetaStr("reason")! }] : []),
          ];
          const staffRecips = resolveHotelOperationalRecipients(
            hotelDoc,
            typedEvent,
            await getHotelStaff()
          );
          if (staffRecips.length > 0) {
            plans.push({
              audience: "hotel_staff",
              recipients: staffRecips,
              brand: hotelBrand,
              rows: [...voidRows, { label: "Actioned By", value: caller.email || caller.uid }],
              keySuffix: "staff",
            });
          }
          if (meta.notifyGuest === true && resolvedGuestEmail) {
            plans.push({
              audience: "guest",
              recipients: [resolvedGuestEmail],
              brand: hotelBrand,
              recipientName: resolvedGuestName,
              subjectOverride: `Restaurant Order Voided - ${hotelBrand.hotelName}`,
              rows: [
                { label: "Hotel", value: hotelBrand.hotelName },
                { label: "Guest", value: resolvedGuestName },
                ...voidRows,
              ],
              keySuffix: "guest",
            });
          }
          break;
        }

        case "housekeeping.room_ready":
        case "housekeeping.inspection_failed":
        case "housekeeping.guest_request": {
          const hkRecips = resolveHotelOperationalRecipients(
            hotelDoc,
            typedEvent,
            await getHotelStaff()
          );
          if (hkRecips.length > 0) {
            plans.push({
              audience: "hotel_staff",
              recipients: hkRecips,
              brand: hotelBrand,
              rows: [
                ...(roomStr ? [{ label: "Room", value: roomStr }] : []),
                ...(cleanMetaStr("item") ? [{ label: "Requested Item", value: cleanMetaStr("item")! }] : []),
                ...(cleanMetaStr("priority") ? [{ label: "Priority", value: cleanMetaStr("priority")!.toUpperCase() }] : []),
                ...(meta.score !== undefined ? [{ label: "Inspection Score", value: `${meta.score}%` }] : []),
                ...(cleanMetaStr("remarks") ? [{ label: "Notes / Remarks", value: cleanMetaStr("remarks")! }] : []),
                { label: "Updated By", value: caller.email || caller.uid },
              ],
              keySuffix: "staff",
            });
          }
          break;
        }

        case "maintenance.issue_reported":
        case "maintenance.issue_resolved": {
          const maintRecips = resolveHotelOperationalRecipients(
            hotelDoc,
            typedEvent,
            await getHotelStaff()
          );
          if (maintRecips.length > 0) {
            plans.push({
              audience: "hotel_staff",
              recipients: maintRecips,
              brand: hotelBrand,
              rows: [
                ...(roomStr ? [{ label: "Room / Location", value: roomStr }] : []),
                ...(cleanMetaStr("issue") ? [{ label: "Issue", value: cleanMetaStr("issue")! }] : []),
                ...(cleanMetaStr("priority") ? [{ label: "Priority", value: cleanMetaStr("priority")!.toUpperCase() }] : []),
                ...(cleanMetaStr("status") ? [{ label: "Status", value: cleanMetaStr("status")! }] : []),
                ...(cleanMetaStr("notes") ? [{ label: "Notes", value: cleanMetaStr("notes")! }] : []),
                { label: "Reported / Updated By", value: caller.email || caller.uid },
              ],
              keySuffix: "staff",
            });
          }
          break;
        }

        case "guest.profile_created": {
          if (resolvedGuestEmail) {
            plans.push({
              audience: "guest",
              recipients: [resolvedGuestEmail],
              brand: hotelBrand,
              recipientName: resolvedGuestName,
              rows: [
                { label: "Guest Name", value: resolvedGuestName },
                { label: "Hotel", value: hotelBrand.hotelName },
                ...(guestDoc?.phone ? [{ label: "Phone", value: String(guestDoc.phone) }] : []),
              ],
              keySuffix: "guest",
            });
          }
          break;
        }

        case "guest.blacklisted": {
          const deskRecips = resolveHotelOperationalRecipients(
            hotelDoc,
            typedEvent,
            await getHotelStaff()
          );
          if (deskRecips.length > 0) {
            plans.push({
              audience: "hotel_staff",
              recipients: deskRecips,
              brand: hotelBrand,
              rows: [
                { label: "Guest Name", value: resolvedGuestName },
                ...(cleanMetaStr("reason") ? [{ label: "Notes", value: cleanMetaStr("reason")! }] : []),
                { label: "Updated By", value: caller.email || caller.uid },
              ],
              keySuffix: "staff",
            });
          }
          break;
        }

        case "staff.account_status_changed": {
          const targetEmail =
            verifiedStaffDoc && typeof verifiedStaffDoc.email === "string" && isValidEmailAddress(verifiedStaffDoc.email.trim())
              ? verifiedStaffDoc.email.trim()
              : "";
          const rows: EmailSummaryRow[] = [
            { label: "Hotel", value: hotelBrand.hotelName },
            {
              label: "Staff Member",
              value: String(verifiedStaffDoc?.displayName || verifiedStaffDoc?.name || targetEmail || safeStaffUid),
            },
            { label: "New Status", value: cleanMetaStr("status") || String(verifiedStaffDoc?.status || "updated") },
            { label: "Updated By", value: caller.email || caller.uid },
          ];
          if (targetEmail) {
            plans.push({
              audience: "staff_member",
              recipients: [targetEmail],
              brand: hotelBrand,
              recipientName: String(verifiedStaffDoc?.displayName || verifiedStaffDoc?.name || ""),
              rows,
              keySuffix: "staff_member",
            });
          }
          break;
        }

        case "hotel.registered": {
          const rows: EmailSummaryRow[] = [
            { label: "Hotel Name", value: hotelBrand.hotelName },
            { label: "Hotel ID", value: hotelId },
            { label: "Plan", value: String(hotelDoc?.plan || cleanMetaStr("plan") || "standard").toUpperCase() },
            { label: "Admin Email", value: caller.email || "N/A" },
            ...(hotelDoc?.subscriptionExpiry
              ? [{ label: "Subscription Expiry", value: String(hotelDoc.subscriptionExpiry).slice(0, 10) }]
              : []),
          ];
          if (caller.email && isValidEmailAddress(caller.email)) {
            plans.push({
              audience: "hotel_staff",
              recipients: [caller.email],
              brand: hotelBrand,
              recipientName: String(caller.profile?.displayName || hotelBrand.hotelName),
              rows,
              keySuffix: "hotel_admin",
            });
          }
          const superAdmins = resolvePlatformAdminRecipients(systemSettings);
          if (superAdmins.length > 0) {
            plans.push({
              audience: "platform_superadmin",
              recipients: superAdmins,
              brand: platformBrand,
              subjectOverride: `[Platform Admin] New Hotel Registered - ${hotelBrand.hotelName}`,
              rows,
              keySuffix: "platform",
            });
          }
          break;
        }

        case "corporate.account_created":
        case "corporate.city_ledger_transfer":
        case "corporate.payment_settled":
        case "corporate.low_balance_alert": {
          const corpName = String(corporateDoc?.name || cleanMetaStr("corporateName") || "Corporate Account");
          const rows: EmailSummaryRow[] = [
            { label: "Hotel", value: hotelBrand.hotelName },
            { label: "Corporate Account", value: corpName },
            ...(safeResId ? [{ label: "Booking Reference", value: safeResId.slice(0, 8).toUpperCase() }] : []),
            ...(amtStr ? [{ label: "Amount", value: amtStr }] : []),
            ...(cleanMetaStr("paymentMethod")
              ? [{ label: "Payment Method", value: cleanMetaStr("paymentMethod")!.toUpperCase() }]
              : []),
            ...(cleanMetaStr("reference") ? [{ label: "Invoice / Reference", value: cleanMetaStr("reference")! }] : []),
            ...(corporateDoc?.currentBalance !== undefined
              ? [
                  {
                    label: "Current Balance",
                    value:
                      Number(corporateDoc.currentBalance) < -0.005
                        ? `${formatMoneyForEmail(Math.abs(Number(corporateDoc.currentBalance)), hotelBrand.currency)} (Credit)`
                        : formatMoneyForEmail(corporateDoc.currentBalance, hotelBrand.currency),
                  },
                ]
              : []),
          ];
          if (typedEvent !== "corporate.low_balance_alert" && resolvedCorpEmail) {
            plans.push({
              audience: "corporate",
              recipients: [resolvedCorpEmail],
              brand: hotelBrand,
              recipientName: String(corporateDoc?.contactPerson || corpName),
              rows,
              keySuffix: "corporate",
            });
          }
          const corpStaff = resolveHotelOperationalRecipients(
            hotelDoc,
            typedEvent,
            await getHotelStaff()
          );
          if (corpStaff.length > 0) {
            plans.push({
              audience: "hotel_staff",
              recipients: corpStaff,
              brand: hotelBrand,
              rows,
              keySuffix: "staff",
            });
          }
          break;
        }

        case "subscription.renewed":
        case "subscription.expiring_or_expired": {
          const rows: EmailSummaryRow[] = [
            { label: "Hotel", value: hotelBrand.hotelName },
            { label: "Hotel ID", value: hotelId },
            { label: "Plan", value: String(hotelDoc?.plan || cleanMetaStr("plan") || "standard").toUpperCase() },
            {
              label: "Subscription Status",
              value: String(hotelDoc?.subscriptionStatus || cleanMetaStr("status") || "active").toUpperCase(),
            },
            ...(hotelDoc?.subscriptionExpiry
              ? [{ label: "Expiry Date", value: String(hotelDoc.subscriptionExpiry).slice(0, 10) }]
              : []),
          ];
          const hotelAdmins = sanitizeEmailList([
            ...(caller.email ? [caller.email] : []),
            ...resolveHotelOperationalRecipients(hotelDoc, typedEvent, await getHotelStaff()),
          ]);
          if (hotelAdmins.length > 0) {
            plans.push({
              audience: "hotel_staff",
              recipients: hotelAdmins,
              brand: hotelBrand,
              rows,
              keySuffix: "hotel_admin",
            });
          }
          const superAdmins = resolvePlatformAdminRecipients(systemSettings);
          if (superAdmins.length > 0) {
            plans.push({
              audience: "platform_superadmin",
              recipients: superAdmins,
              brand: platformBrand,
              subjectOverride: `[Platform Admin] ${
                typedEvent === "subscription.renewed" ? "Subscription Renewed" : "Subscription Alert"
              } - ${hotelBrand.hotelName}`,
              rows,
              keySuffix: "platform",
            });
          }
          break;
        }

        case "loyalty.account_activated":
        case "loyalty.points_awarded":
        case "loyalty.points_deducted":
        case "loyalty.points_redeemed":
        case "loyalty.tier_upgraded":
        case "loyalty.points_expiring":
        case "loyalty.points_expired": {
          const tierSummary = resolveLoyaltyTierBenefitsForEmail(
            hotelDoc,
            cleanMetaStr("membershipLevel")
          );
          const rows: EmailSummaryRow[] = [
            { label: "Hotel", value: hotelBrand.hotelName },
            { label: "Guest", value: resolvedGuestName },
            ...(cleanMetaStr("transactionType")
              ? [{ label: "Transaction Type", value: cleanMetaStr("transactionType")! }]
              : []),
            ...(cleanMetaStr("pointsFormatted")
              ? [
                  {
                    label:
                      typedEvent === "loyalty.points_deducted"
                        ? "Points Adjusted"
                        : typedEvent === "loyalty.points_redeemed"
                          ? "Points Redeemed"
                          : typedEvent === "loyalty.points_expiring"
                            ? "Expiring Points"
                            : typedEvent === "loyalty.points_expired"
                              ? "Expired Points"
                              : "Points",
                    value: cleanMetaStr("pointsFormatted")!,
                  },
                ]
              : []),
            ...(cleanMetaStr("monetaryValueFormatted")
              ? [{ label: "Redemption Value", value: cleanMetaStr("monetaryValueFormatted")! }]
              : []),
            ...(cleanMetaStr("previousTier")
              ? [{ label: "Previous Level", value: cleanMetaStr("previousTier")! }]
              : []),
            ...(cleanMetaStr("membershipLevel")
              ? [{ label: "Membership Level", value: cleanMetaStr("membershipLevel")! }]
              : []),
            ...(tierSummary.currentTierBenefitsText
              ? [{ label: "Current Tier Benefits", value: tierSummary.currentTierBenefitsText }]
              : []),
            ...(cleanMetaStr("updatedBalanceFormatted")
              ? [{ label: "Available Points Balance", value: cleanMetaStr("updatedBalanceFormatted")! }]
              : []),
            ...(cleanMetaStr("transactionDate")
              ? [{ label: "Date", value: cleanMetaStr("transactionDate")! }]
              : []),
            ...(cleanMetaStr("expiryDate")
              ? [{ label: "Expiry Date", value: cleanMetaStr("expiryDate")! }]
              : []),
            ...(cleanMetaStr("reason", 240)
              ? [{ label: "Reason", value: cleanMetaStr("reason", 240)! }]
              : []),
          ];

          if (resolvedGuestEmail) {
            plans.push({
              audience: "guest",
              recipients: [resolvedGuestEmail],
              brand: hotelBrand,
              recipientName: resolvedGuestName,
              rows,
              extraHtml: renderLoyaltyTierBenefitsHtml(
                tierSummary.allTiers,
                hotelBrand.primaryColor
              ),
              extraText: renderLoyaltyTierBenefitsText(tierSummary.allTiers),
              keySuffix: "guest",
            });
          }
          break;
        }

        case "system.daily_revenue_deficit":
        case "system.operational_alert": {
          const rows: EmailSummaryRow[] = [
            { label: "Hotel", value: hotelBrand.hotelName },
            ...(cleanMetaStr("summary") ? [{ label: "Summary", value: cleanMetaStr("summary")! }] : []),
            ...(amtStr ? [{ label: "Amount", value: amtStr }] : []),
            ...(cleanMetaStr("details") ? [{ label: "Details", value: cleanMetaStr("details")! }] : []),
          ];
          const staffRecips = resolveHotelOperationalRecipients(
            hotelDoc,
            typedEvent,
            await getHotelStaff()
          );
          if (staffRecips.length > 0) {
            plans.push({
              audience: "hotel_staff",
              recipients: staffRecips,
              brand: hotelBrand,
              rows,
              keySuffix: "staff",
            });
          }
          break;
        }

        default:
          break;
      }

      if (plans.length === 0) {
        return res.status(200).json({
          success: true,
          skipped: true,
          reason: "No eligible recipient email address resolved for this event.",
        });
      }

      const dispatchResults: Array<{
        audience: EmailRecipientAudience;
        success: boolean;
        skipped?: boolean;
        messageId?: string;
        logId?: string;
        error?: string;
      }> = [];

      let anySucceeded = false;

      const guestLang =
        (typeof guestDoc?.language === "string" && guestDoc.language) ||
        (typeof reservationDoc?.guestLanguage === "string" && reservationDoc.guestLanguage) ||
        undefined;

      for (const plan of plans) {
        const pref =
          plan.audience === "platform_superadmin"
            ? { enabled: true }
            : isHotelEmailEventEnabled(hotelDoc, typedEvent, plan.audience);
        if (!pref.enabled) {
          dispatchResults.push({
            audience: plan.audience,
            success: true,
            skipped: true,
          });
          continue;
        }

        // Resolve customizable template from the unified Email Templates module for all hotel events
        let rendered: {
          subject: string;
          html: string;
          text: string;
          fromName: string;
          replyTo?: string;
        } | null = null;

        const rawMappedEvent =
          plan.audience === "platform_superadmin"
            ? null
            : typedEvent === "fnb.order_voided" && plan.audience === "guest"
              ? "folio_charge_voided"
              : normalizeHotelEmailEvent(typedEvent);
        let mappedEvent =
          rawMappedEvent && isCustomizableEvent(rawMappedEvent) ? rawMappedEvent : null;

        if (mappedEvent) {
          // For fully settled discounted payments, prefer discount_settlement_confirmation when explicitly customized
          if (
            typedEvent === "payment.received" &&
            plan.audience === "guest" &&
            financialBreakdown.discountAmount > 0 &&
            financialBreakdown.remainingBalance === 0
          ) {
            const discResolved = await resolveEffectiveTemplate(
              hotelId,
              "discount_settlement_confirmation",
              hotelDoc,
              guestLang,
              caller.idToken
            ).catch(() => null);
            if (discResolved && !discResolved.usedDefaultLayout) {
              mappedEvent = "discount_settlement_confirmation";
            }
          }

          const resolvedTpl = await resolveEffectiveTemplate(
            hotelId,
            mappedEvent,
            hotelDoc,
            plan.audience === "guest" ? guestLang : undefined,
            caller.idToken
          ).catch(() => null);

          if (resolvedTpl && !resolvedTpl.enabled) {
            dispatchResults.push({
              audience: plan.audience,
              success: true,
              skipped: true,
            });
            continue;
          }

          if (resolvedTpl) {
            const isInternalAudience =
              plan.audience === "hotel_staff" || plan.audience === "staff_member";
            const depositDateIso = cleanMetaStr("transactionDate") || new Date().toISOString();
            const depositDateFormatted = new Date(depositDateIso).toLocaleString("en-US", {
              year: "numeric",
              month: "short",
              day: "numeric",
              hour: "2-digit",
              minute: "2-digit",
            });

            const prevRoomNum = cleanMetaStr("previousRoomNumber");
            const prevRoomType = cleanMetaStr("previousRoomType");
            const newRoomNum =
              cleanMetaStr("roomNumber") ||
              (reservationDoc?.roomNumber ? String(reservationDoc.roomNumber) : undefined);
            const newRoomType =
              cleanMetaStr("newRoomType") ||
              (reservationDoc?.roomType ? String(reservationDoc.roomType) : undefined);
            const effectiveRoomName =
              typedEvent === "reservation.room_transferred" && newRoomNum
                ? `Room ${newRoomNum}${newRoomType ? ` (${newRoomType})` : ""}`
                : roomStr;

            const rawPriceDiff =
              meta.priceDifference !== undefined && Number.isFinite(Number(meta.priceDifference))
                ? Number(meta.priceDifference)
                : undefined;
            const effectiveRateAdjVal =
              resolvedFin.rateAdjustments && Math.abs(resolvedFin.rateAdjustments) > 0.005
                ? resolvedFin.rateAdjustments
                : rawPriceDiff;
            const formattedRateAdjustment =
              typedEvent === "reservation.room_transferred"
                ? effectiveRateAdjVal && Math.abs(effectiveRateAdjVal) > 0.005
                  ? formatPMSCurrency(effectiveRateAdjVal, plan.brand.currency || "NGN", 1500, { forcePlusSign: true })
                  : ""
                : undefined;

            const rawCategory = cleanMetaStr("category");
            const formattedCategory = rawCategory
              ? rawCategory.replace(/_/g, " ").replace(/\b\w/g, (c) => c.toUpperCase())
              : typedEvent.startsWith("fnb.")
                ? "F & B"
                : undefined;

            const renderCtx: EmailRenderContext = {
              hotelId,
              hotelName: plan.brand.hotelName,
              hotelAddress: plan.brand.address,
              hotelPhone: plan.brand.phone,
              hotelEmail: plan.brand.supportEmail || plan.brand.replyTo,
              hotelWebsite: plan.brand.website,
              hotelLogoUrl: plan.brand.logoUrl,
              hotelPrimaryColor: plan.brand.primaryColor,
              hotelSecondaryColor: plan.brand.secondaryColor,
              hotelFooterNotes: plan.brand.footerNotes,
              currencyCode: plan.brand.currency || "NGN",
              // Never pass PMS appUrl as a clickable link for guest or corporate audiences
              appUrl: isInternalAudience ? appUrl : "",
              guestName: plan.recipientName || resolvedGuestName,
              guestEmail: resolvedGuestEmail || undefined,
              bookingReference: safeResId ? safeResId.slice(0, 8).toUpperCase() : undefined,
              roomName: effectiveRoomName,
              roomType: newRoomType,
              roomNumber: newRoomNum,
              previousRoom: prevRoomNum
                ? `Room ${prevRoomNum}${prevRoomType ? ` (${prevRoomType})` : ""}`
                : undefined,
              checkInDate: reservationDoc?.checkIn ? String(reservationDoc.checkIn) : undefined,
              checkOutDate:
                cleanMetaStr("newCheckOut") ||
                (reservationDoc?.checkOut ? String(reservationDoc.checkOut) : undefined),
              previousCheckOut: cleanMetaStr("previousCheckOut"),
              nights:
                meta.totalNights !== undefined &&
                Number.isFinite(Number(meta.totalNights)) &&
                Number(meta.totalNights) > 0
                  ? Number(meta.totalNights)
                  : typeof reservationDoc?.nights === "number" && reservationDoc.nights > 0
                    ? reservationDoc.nights
                    : undefined,
              extraNights:
                meta.extraNights !== undefined &&
                Number.isFinite(Number(meta.extraNights)) &&
                Number(meta.extraNights) > 0
                  ? Number(meta.extraNights)
                  : undefined,
              rateAdjustment: formattedRateAdjustment,
              chargeAmount: resolvedFin.chargeAmount,
              itemDescription:
                cleanMetaStr("items", 240) || cleanMetaStr("description", 240),
              chargeCategory: formattedCategory,
              transferTarget:
                cleanMetaStr("transferTarget", 180) ||
                (typedEvent === "corporate.city_ledger_transfer"
                  ? String(corporateDoc?.name || cleanMetaStr("corporateName") || "") || undefined
                  : undefined),
              originalAmount: resolvedFin.originalAmount,
              discountAmount: resolvedFin.discountAmount,
              totalAmount: resolvedFin.totalAmount,
              subtotalAmount: resolvedFin.subtotalAmount,
              taxAmount: resolvedFin.taxAmount,
              taxLabel: resolvedFin.taxLabel,
              amountPaid: resolvedFin.amountPaid,
              balanceDue: resolvedFin.balanceDue,
              creditBalance: resolvedFin.creditBalance,
              isCorporateContext: typedEvent.startsWith("corporate."),
              paymentStatus: resolvedFin.paymentStatus,
              paymentMethod: cleanMetaStr("paymentMethod")?.toUpperCase(),
              transactionReference:
                cleanMetaStr("reference") ||
                cleanMetaStr("billNumber") ||
                (safeEntityId || undefined),
              transactionDate:
                typedEvent === "deposit.received"
                  ? depositDateFormatted
                  : cleanMetaStr("transactionDate") || depositDateFormatted,
              depositAmount: resolvedFin.depositAmount,
              depositBalance: resolvedFin.depositBalance,
              refundAmount: resolvedFin.refundAmount,
              loyaltyPointsFormatted: cleanMetaStr("pointsFormatted") || null,
              loyaltyPointsBalance: (() => {
                if (meta.updatedBalance !== undefined && Number.isFinite(Number(meta.updatedBalance))) {
                  return Number(meta.updatedBalance);
                }
                const formattedBal = cleanMetaStr("updatedBalanceFormatted");
                if (formattedBal) {
                  const parsed = Number(formattedBal.replace(/[^0-9.-]/g, ""));
                  if (Number.isFinite(parsed)) return parsed;
                }
                return null;
              })(),
              loyaltyTier: cleanMetaStr("membershipLevel") || null,
              previousTier: cleanMetaStr("previousTier") || null,
              ...(typedEvent.startsWith("loyalty.")
                ? (() => {
                    const tierSummary = resolveLoyaltyTierBenefitsForEmail(
                      hotelDoc,
                      cleanMetaStr("membershipLevel")
                    );
                    return {
                      loyaltyTierBenefits: tierSummary.currentTierBenefits,
                      loyaltyAllTiers: tierSummary.allTiers,
                    };
                  })()
                : {}),
              redemptionValueFormatted: cleanMetaStr("monetaryValueFormatted") || null,
              expiryDate: cleanMetaStr("expiryDate") || null,
              corporateName: String(corporateDoc?.name || cleanMetaStr("corporateName") || "") || undefined,
              outletName: cleanMetaStr("outletName"),
              billNumber: cleanMetaStr("billNumber"),
              issueSummary:
                cleanMetaStr("issue") ||
                cleanMetaStr("item") ||
                cleanMetaStr("summary", 240) ||
                cleanMetaStr("details", 240),
              priority: cleanMetaStr("priority")?.toUpperCase(),
              staffStatus:
                cleanMetaStr("status") || String(verifiedStaffDoc?.status || "") || undefined,
              staffName:
                String(verifiedStaffDoc?.displayName || verifiedStaffDoc?.name || "") || undefined,
              reason:
                cleanMetaStr("reason", 240) ||
                cleanMetaStr("remarks", 240) ||
                cleanMetaStr("notes", 240),
            };

            const out = renderHotelEmailServerSide({
              variant: resolvedTpl.variant,
              context: renderCtx,
              settings: resolvedTpl.settings,
              language: resolvedTpl.language,
              usedDefaultLayout: resolvedTpl.usedDefaultLayout,
            });
            rendered = {
              subject: plan.subjectOverride || out.subject,
              html: out.html,
              text: out.text,
              fromName: out.fromName,
              replyTo: out.replyTo,
            };
          }
        }

        if (!rendered) {
          const isInternalAudience =
            plan.audience === "platform_superadmin" ||
            plan.audience === "hotel_staff" ||
            plan.audience === "staff_member";
          rendered = renderMultiTenantEmail(typedEvent, plan.brand, {
            recipientName: plan.recipientName,
            rows: plan.rows,
            extraHtml: plan.extraHtml,
            extraText: plan.extraText,
            note: plan.note,
            subjectOverride: plan.subjectOverride,
            // Only include PMS portal URL for internal staff/superadmin audiences — never guest/corporate
            ...(isInternalAudience
              ? {
                  ctaLabel: plan.audience === "platform_superadmin" ? "Admin Portal" : "Hotel Portal",
                  ctaUrl: appUrl,
                }
              : {}),
          });
        }

        const logId = `em_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
        const nowIso = new Date().toISOString();
        const planKey = `${dedupeKey}:${plan.keySuffix}`;

        const result = await sendEmail({
          to: plan.recipients,
          subject: rendered.subject,
          html: rendered.html,
          text: rendered.text,
          fromName: rendered.fromName,
          replyTo: rendered.replyTo,
          idempotencyKey: planKey,
          tags: [
            { name: "hotelId", value: plan.brand.hotelId },
            { name: "eventType", value: typedEvent },
            { name: "audience", value: plan.audience },
            { name: "logId", value: logId },
            ...(safeResId ? [{ name: "reservationId", value: safeResId }] : []),
          ],
        });

        const logEntry = {
          logId,
          hotelId: plan.brand.hotelId,
          eventType: typedEvent,
          audience: plan.audience,
          recipients: plan.recipients,
          subject: rendered.subject,
          reservationId: safeResId || undefined,
          guestId: safeGuestId || undefined,
          corporateId: safeCorpId || undefined,
          entityId: safeEntityId || undefined,
          idempotencyKey: planKey,
          provider: "resend" as const,
          messageId: result.messageId,
          status: (result.success
            ? "accepted_by_provider"
            : result.deliveryState === "unconfigured"
              ? "unconfigured"
              : "failed") as "accepted_by_provider" | "unconfigured" | "failed",
          attempts: result.attempts,
          error: result.error,
          createdAt: nowIso,
          updatedAt: new Date().toISOString(),
        };
        recordEmailDeliveryLog(logEntry);
        void persistTenantEmailLogToFirestore(plan.brand.hotelId, logId, logEntry, caller.idToken);

        if (result.success) anySucceeded = true;
        dispatchResults.push({
          audience: plan.audience,
          success: result.success,
          messageId: result.messageId,
          logId,
          error: result.error,
        });
      }

      if (anySucceeded) {
        markTransactionalEventSent(dedupeKey);
      }

      const allFailed = dispatchResults.length > 0 && dispatchResults.every((r) => !r.success);
      return res.status(allFailed ? 502 : 200).json({
        success: !allFailed,
        dispatches: dispatchResults,
      });
    } catch (err: any) {
      console.error(
        "[API /api/notifications/events] Error:",
        sanitizeErrorForClient(err, "Module notification dispatch failed.")
      );
      return res.status(500).json({
        success: false,
        error: sanitizeErrorForClient(err, "Failed to process module notification."),
      });
    } finally {
      inFlightTransactionalKeys.delete(dedupeKey);
    }
  });

  // API Route: Dedicated Server-Built Admin Alert for New Tracking Code Requests (Platform + Hotel Renewal Routing)
  app.post("/api/emails/tracking-code-request-alert", async (req, res) => {
    const { requestId } = req.body || {};

    if (!isSafeIdentifier(requestId)) {
      return res.status(400).json({ error: "Valid requestId is required." });
    }

    const configCheck = validateEmailConfig();
    if (!configCheck.ok) {
      return res.status(503).json({
        success: false,
        deliveryState: "unconfigured",
        error: configCheck.error,
      });
    }

    const dedupeKey = `tracking-code-req:${requestId}`;
    if (inFlightTransactionalKeys.has(dedupeKey) || hasRecentTransactionalEvent(dedupeKey)) {
      return res.status(200).json({
        success: true,
        skipped: true,
        reason: "Admin alert already dispatched for this request.",
      });
    }

    inFlightTransactionalKeys.add(dedupeKey);
    try {
      const dispatchRes = await sendHotelEmail("SYSTEM", "tracking_code_request_alert", {
        requestId,
      });

      if (dispatchRes.skipped) {
        return res.status(200).json({
          success: true,
          skipped: true,
          reason: dispatchRes.reason || "Tracking code request alert skipped.",
        });
      }

      if (!dispatchRes.ok) {
        return res.status(dispatchRes.statusCode || 502).json({
          success: false,
          deliveryState: dispatchRes.deliveryState,
          provider: dispatchRes.provider,
          error: dispatchRes.error || "Failed to dispatch admin alert email.",
        });
      }

      markTransactionalEventSent(dedupeKey);
      return res.status(200).json({
        success: true,
        messageId: dispatchRes.messageId,
        logId: dispatchRes.logId,
        deliveryState: dispatchRes.deliveryState,
        provider: dispatchRes.provider,
      });
    } catch (err: any) {
      console.error(
        "[API /api/emails/tracking-code-request-alert] Error:",
        sanitizeErrorForClient(err, "Tracking code alert failed.")
      );
      return res.status(500).json({
        success: false,
        error: sanitizeErrorForClient(err, "Failed to process tracking code request alert."),
      });
    } finally {
      inFlightTransactionalKeys.delete(dedupeKey);
    }
  });

  // API Route: Resend Webhook Receiver for Real-Time Delivery Lifecycle Tracking
  app.post("/api/webhooks/resend", async (req: any, res) => {
    const webhookSecret = (process.env.RESEND_WEBHOOK_SECRET || "").trim();
    const rawBody =
      typeof req.rawBody === "string" ? req.rawBody : JSON.stringify(req.body || {});

    if (webhookSecret) {
      const sigCheck = verifyResendWebhookSignature(rawBody, req.headers, webhookSecret);
      if (!sigCheck.valid) {
        return res.status(401).json({ error: sigCheck.error || "Invalid webhook signature." });
      }
    }

    const eventType = typeof req.body?.type === "string" ? req.body.type.trim() : "";
    const data = req.body?.data && typeof req.body.data === "object" ? req.body.data : {};
    const messageId =
      typeof data.email_id === "string"
        ? data.email_id.trim()
        : typeof data.id === "string"
          ? data.id.trim()
          : "";

    if (!eventType || !messageId) {
      return res.status(400).json({ error: "Invalid Resend webhook payload." });
    }

    // Parse Resend tags (array of { name, value } or key-value map)
    const tagMap: Record<string, string> = {};
    if (Array.isArray(data.tags)) {
      for (const t of data.tags) {
        if (t && typeof t.name === "string" && typeof t.value === "string") {
          tagMap[t.name] = t.value;
        }
      }
    } else if (data.tags && typeof data.tags === "object") {
      for (const [k, v] of Object.entries(data.tags)) {
        if (typeof v === "string") tagMap[k] = v;
      }
    }

    const eventTimestamp =
      typeof req.body?.created_at === "string" ? req.body.created_at : new Date().toISOString();

    const updated = updateEmailDeliveryStatusFromWebhook({
      webhookType: eventType,
      messageId,
      tags: tagMap,
      eventTimestamp,
    });

    const tenantHotelId = updated?.hotelId || tagMap.hotelId;
    if (tenantHotelId && isSafeIdentifier(tenantHotelId)) {
      const whLogId = `wh_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
      void persistTenantEmailLogToFirestore(tenantHotelId, whLogId, {
        logId: updated?.logId || whLogId,
        recordType: "webhook_delivery_event",
        hotelId: tenantHotelId,
        messageId,
        webhookType: eventType,
        deliveryStatus: updated?.status || eventType,
        eventType: updated?.eventType || tagMap.eventType || "unknown",
        reservationId: updated?.reservationId || tagMap.reservationId,
        createdAt: eventTimestamp,
      });
    }

    return res.status(200).json({
      received: true,
      tracked: Boolean(updated),
      status: updated?.status || eventType,
    });
  });

  // API Route: Tenant-Isolated Email Delivery Logs Lookup
  app.get("/api/notifications/logs", async (req, res) => {
    const caller = await requireAuth(req, res);
    if (!caller) return;

    const requestedHotelId =
      typeof req.query.hotelId === "string" ? req.query.hotelId.trim() : "";
    const callerHotelId =
      typeof caller.profile?.hotelId === "string" && caller.profile.hotelId.trim()
        ? caller.profile.hotelId.trim()
        : typeof caller.profile?.hotel_id === "string" && caller.profile.hotel_id.trim()
          ? caller.profile.hotel_id.trim()
          : "";
    const targetHotelId = requestedHotelId || callerHotelId;

    if (!isSafeIdentifier(targetHotelId)) {
      return res.status(400).json({ error: "Valid hotelId is required." });
    }

    if (!isSuperAdminCaller(caller) && !callerIsHotelStaff(caller, targetHotelId)) {
      return res.status(403).json({
        error: "Forbidden: Cannot access email logs for another hotel.",
      });
    }

    if (
      !isSuperAdminCaller(caller) &&
      !callerHasAnyPermission(
        caller,
        ["view_activity_logs", "view_email_templates", "manage_email_templates", "edit_hotel_settings", "edit_settings"],
        targetHotelId
      )
    ) {
      return res.status(403).json({
        error: "Forbidden: Missing permission to view hotel email delivery logs.",
      });
    }

    const limitParam = Number(req.query.limit || 50);
    const logs = getTenantEmailLogs(
      targetHotelId,
      Number.isFinite(limitParam) ? limitParam : 50
    );
    return res.status(200).json({
      hotelId: targetHotelId,
      count: logs.length,
      logs,
    });
  });

  // API Route: Verify Email System Status (Diagnostic & Validation)
  app.get("/api/auth/verify-email-system", (req, res) => {
    const resendConfigured = isResendConfigured();
    const fromIdentity = getResendFromIdentity();
    const smtpConfigured = !!(process.env.SMTP_HOST && process.env.SMTP_USER && process.env.SMTP_PASS);
    res.json({
      status: "ready",
      resendConfigured,
      verifiedDomainSenderConfigured: fromIdentity.isCustomDomain,
      smtpConfigured,
      activeProvider: resendConfigured ? "resend" : smtpConfigured ? "smtp" : "ethereal_test",
      testTransportAvailable: true,
      emailServiceReady: true,
      timestamp: new Date().toISOString()
    });
  });

  // Mount Multi-Tenant Email Customization Module routes (Hotel Admin & SuperAdmin only)
  mountEmailCustomizationRoutes(app, {
    requireAuth,
    extractBearerToken: (req) => {
      const h = String(req.headers.authorization || "");
      return h.startsWith("Bearer ") ? h.slice(7).trim() : null;
    },
  });

  // Helper: Post-commit deduplicated loyalty email dispatch for server-authoritative redemption & expiry
  const dispatchServerLoyaltyNotification = async (params: {
    hotelId: string;
    eventType: "loyalty.points_redeemed" | "loyalty.points_expired";
    guestId: string;
    guestName: string;
    guestEmail: string;
    reservationId?: string;
    transaction: any;
    account: any;
    currency?: string;
  }): Promise<void> => {
    const dedupeKey = `evt:${params.hotelId}:${params.eventType}:${params.transaction?.idempotencyKey || params.transaction?.id || params.guestId}`;
    if (inFlightTransactionalKeys.has(dedupeKey) || hasRecentTransactionalEvent(dedupeKey)) {
      return;
    }
    const cfgCheck = validateEmailConfig();
    if (!cfgCheck.ok) return;

    inFlightTransactionalKeys.add(dedupeKey);
    try {
      const hotelDoc = await readFirestoreDocServerSide(`hotels/${params.hotelId}`);
      const eventCheck = isHotelEmailEventEnabled(hotelDoc, params.eventType, "guest");
      if (!eventCheck.enabled) return;

      const appUrl = (process.env.APP_URL || "http://localhost:3000").replace(/\/+$/, "");
      const brand = resolveHotelBrandContext(params.hotelId, hotelDoc, appUrl);
      const currency = params.currency || brand.currency || "NGN";
      const symbol = currency === "USD" ? "$" : "₦";
      const tx = params.transaction;
      const acc = params.account;
      const txDate = (() => {
        try {
          return new Date(tx.timestamp || new Date().toISOString()).toLocaleDateString("en-US", {
            year: "numeric",
            month: "short",
            day: "numeric",
          });
        } catch {
          return String(tx.timestamp || "");
        }
      })();

      const tierSummary = resolveLoyaltyTierBenefitsForEmail(
        hotelDoc,
        acc?.membershipLevelName || "Standard"
      );

      const rows: EmailSummaryRow[] = [
        { label: "Hotel", value: brand.hotelName },
        { label: "Guest", value: params.guestName },
        {
          label: "Transaction Type",
          value: params.eventType === "loyalty.points_redeemed" ? "Points Redemption" : "Points Expired",
        },
        {
          label: params.eventType === "loyalty.points_redeemed" ? "Points Redeemed" : "Expired Points",
          value: `-${Number(tx.points || 0).toLocaleString()} pts`,
        },
        ...(params.eventType === "loyalty.points_redeemed" && typeof tx.monetaryValue === "number"
          ? [{ label: "Redemption Value", value: `${symbol}${round2(Number(tx.monetaryValue)).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}` }]
          : []),
        { label: "Membership Level", value: String(acc?.membershipLevelName || "Standard") },
        ...(tierSummary.currentTierBenefitsText
          ? [{ label: "Current Tier Benefits", value: tierSummary.currentTierBenefitsText }]
          : []),
        {
          label: "Available Points Balance",
          value: `${Number(acc?.availablePoints || 0).toLocaleString()} pts`,
        },
        { label: "Date", value: txDate },
        ...(tx.reason ? [{ label: "Reason", value: String(tx.reason).slice(0, 240) }] : []),
      ];

      const rendered = renderMultiTenantEmail(params.eventType, brand, {
        recipientName: params.guestName,
        rows,
        extraHtml: renderLoyaltyTierBenefitsHtml(tierSummary.allTiers, brand.primaryColor),
        extraText: renderLoyaltyTierBenefitsText(tierSummary.allTiers),
      });

      const sendRes = await sendEmail({
        to: params.guestEmail,
        subject: rendered.subject,
        html: rendered.html,
        text: rendered.text,
        fromName: rendered.fromName,
        replyTo: rendered.replyTo,
      });

      if (sendRes.success) {
        markTransactionalEventSent(dedupeKey);
      }
    } finally {
      inFlightTransactionalKeys.delete(dedupeKey);
    }
  };

  // Mount Authoritative Server-Side Loyalty Controls (Redemption, Expiry, Cron Expiry Sweep)
  mountLoyaltyRoutes(app, {
    requireAuth,
    dispatchLoyaltyNotification: dispatchServerLoyaltyNotification,
  });

  // Mount Read-Only Morning Five Daily KPI Analytics & Executive Digest Routes
  mountMorningFiveRoutes(app, {
    requireAuth,
  });

  // API routes FIRST
  app.get("/api/health", (req, res) => {
    res.json({ status: "ok" });
  });

  // Ensure unmatched /api/* endpoints return JSON 404 instead of frontend HTML
  app.all("/api/*", (_req, res) => {
    res.status(404).json({ error: "API endpoint not found." });
  });

  const httpServer = http.createServer(app);

  // Resolve frontend production build directory reliably regardless of process.cwd()
  const candidateDistPaths = Array.from(
    new Set([path.join(__dirname, "dist"), path.join(process.cwd(), "dist")])
  );
  let distPath =
    candidateDistPaths.find((p) => fs.existsSync(path.join(p, "index.html"))) ||
    candidateDistPaths[0];
  let distIndexPath = path.join(distPath, "index.html");
  const refreshDistLocation = () => {
    const found = candidateDistPaths.find((p) => fs.existsSync(path.join(p, "index.html")));
    if (found) {
      distPath = found;
      distIndexPath = path.join(found, "index.html");
      return true;
    }
    return fs.existsSync(distIndexPath);
  };
  let hasDistBuild = refreshDistLocation();

  const isExplicitDevMode =
    process.env.NODE_ENV === "development" ||
    process.env.npm_lifecycle_event === "dev";

  // Use Vite middleware strictly in explicit development mode.
  // In hosted production environments (e.g., Hostinger), NEVER serve unbundled Vite dev middleware
  // (which triggers 180+ parallel module requests and hits host 503 concurrency limits).
  // Instead, serve static dist/ directly; if dist/index.html is missing on first deploy, trigger
  // a low-thread/low-memory production build (child process with automatic in-process fallback)
  // and switch seamlessly to static dist/ when ready.
  if (isExplicitDevMode) {
    const { createServer: createViteServer } = await import("vite");
    const isHmrDisabled = process.env.DISABLE_HMR === "true";
    const viteAllowedHosts = Array.from(
      new Set<string>([
        "tidehotels.de",
        ".tidehotels.de",
        ".run.app",
        ".vercel.app",
        ...[process.env.APP_URL, process.env.VITE_APP_URL]
          .filter((raw): raw is string => Boolean(raw && raw.trim()))
          .map((raw) => {
            try {
              return new URL(raw.startsWith("http") ? raw : `https://${raw}`).hostname;
            } catch {
              return "";
            }
          })
          .filter(Boolean),
        ...(process.env.ALLOWED_HOSTS || "")
          .split(",")
          .map((h) => h.trim())
          .filter(Boolean),
      ])
    );

    const vite = await createViteServer({
      root: __dirname,
      server: {
        middlewareMode: true,
        allowedHosts: viteAllowedHosts,
        hmr: isHmrDisabled ? false : { server: httpServer },
        ...(isHmrDisabled ? { ws: false } : {}),
      },
      appType: "spa",
    });

    app.use(vite.middlewares);
  } else {
    let buildInProgress = false;
    let lastBuildError: string | null = null;

    const getConstrainedBuildEnv = (): NodeJS.ProcessEnv => ({
      ...process.env,
      NODE_ENV: "production",
      GOMAXPROCS: process.env.GOMAXPROCS || "1",
      GOMEMLIMIT: process.env.GOMEMLIMIT || "256MiB",
      GOGC: process.env.GOGC || "50",
      RAYON_NUM_THREADS: process.env.RAYON_NUM_THREADS || "1",
      TOKIO_WORKER_THREADS: process.env.TOKIO_WORKER_THREADS || "1",
      UV_THREADPOOL_SIZE: process.env.UV_THREADPOOL_SIZE || "2",
      VIPS_CONCURRENCY: process.env.VIPS_CONCURRENCY || "1",
    });

    const runInProcessViteBuild = async (childErrSummary: string) => {
      try {
        console.warn(
          "[FRONTEND] Child build failed; attempting single-process low-thread Vite build fallback..."
        );
        const envCaps = getConstrainedBuildEnv();
        process.env.GOMAXPROCS = envCaps.GOMAXPROCS;
        process.env.GOMEMLIMIT = envCaps.GOMEMLIMIT;
        process.env.GOGC = envCaps.GOGC;
        process.env.RAYON_NUM_THREADS = envCaps.RAYON_NUM_THREADS;
        process.env.TOKIO_WORKER_THREADS = envCaps.TOKIO_WORKER_THREADS;
        process.env.UV_THREADPOOL_SIZE = envCaps.UV_THREADPOOL_SIZE;
        process.env.VIPS_CONCURRENCY = envCaps.VIPS_CONCURRENCY;

        const { build: viteBuild } = await import("vite");
        await viteBuild({
          root: __dirname,
          mode: "production",
          logLevel: "warn",
          build: {
            outDir: distPath,
            emptyOutDir: true,
            sourcemap: false,
            reportCompressedSize: false,
            rollupOptions: {
              maxParallelFileOps: 2,
            },
          },
        });
        hasDistBuild = refreshDistLocation();
        if (hasDistBuild) {
          console.log(`[FRONTEND] In-process production build completed successfully at ${distPath}`);
          lastBuildError = null;
        } else {
          lastBuildError = `Production build finished without generating dist/index.html. ${childErrSummary}`;
          console.error("[FRONTEND]", lastBuildError);
        }
      } catch (inProcErr: any) {
        const msg = String(inProcErr?.message || inProcErr || "Unknown error").slice(0, 260);
        lastBuildError = `${childErrSummary} | In-process fallback failed: ${msg}`.slice(0, 360);
        console.error("[FRONTEND] In-process production build fallback failed:", lastBuildError);
      } finally {
        buildInProgress = false;
      }
    };

    const triggerOneTimeProductionBuild = () => {
      if (buildInProgress || refreshDistLocation()) {
        hasDistBuild = refreshDistLocation();
        return;
      }
      const safeBuildScript = path.join(__dirname, "scripts", "build-safe.mjs");
      const viteCliPath = path.join(__dirname, "node_modules", "vite", "bin", "vite.js");
      if (!fs.existsSync(safeBuildScript) && !fs.existsSync(viteCliPath)) {
        lastBuildError =
          "Production dist/ bundle is missing and Vite CLI was not found. Please run `npm run build`.";
        console.error("[FRONTEND]", lastBuildError);
        return;
      }
      buildInProgress = true;
      lastBuildError = null;
      const buildArgs = fs.existsSync(safeBuildScript)
        ? ["--v8-pool-size=1", safeBuildScript]
        : ["--v8-pool-size=1", viteCliPath, "build", "--logLevel", "warn"];
      console.log(
        "[FRONTEND] Production dist/ bundle not found. Running low-thread `vite build` in background child process..."
      );
      const child = spawn(process.execPath, buildArgs, {
        cwd: __dirname,
        env: getConstrainedBuildEnv(),
        stdio: ["ignore", "pipe", "pipe"],
      });
      let stderrBuf = "";
      child.stderr?.on("data", (chunk) => {
        stderrBuf = (stderrBuf + chunk.toString()).slice(-1500);
      });
      child.on("close", (code) => {
        hasDistBuild = refreshDistLocation();
        if (code === 0 && hasDistBuild) {
          buildInProgress = false;
          console.log(`[FRONTEND] One-time production build completed successfully at ${distPath}`);
          lastBuildError = null;
        } else {
          const summary = `Production build exited with code ${code}. ${stderrBuf.trim().slice(0, 240)}`;
          console.error("[FRONTEND] Child production build failed:", summary);
          // Automatically attempt a zero-subprocess in-process build (handles strict LVE pids.max hosts)
          void runInProcessViteBuild(summary);
        }
      });
      child.on("error", (err) => {
        const summary = `Failed to spawn production build: ${err.message}`;
        console.error("[FRONTEND]", summary);
        void runInProcessViteBuild(summary);
      });
    };

    if (hasDistBuild) {
      console.log(`[FRONTEND] Serving production static build from ${distPath}`);
    } else {
      triggerOneTimeProductionBuild();
    }

    const STATIC_ASSET_EXT_RE =
      /\.(?:js|mjs|cjs|css|map|png|jpe?g|gif|webp|svg|ico|woff2?|ttf|eot|otf|json|webmanifest|txt|xml)$/i;

    // Serve content-hashed assets dynamically once dist/assets exists (immutable 1y cache, strict 404 if missing)
    const assetsMiddlewareCache = new Map<string, express.RequestHandler>();
    const rootMiddlewareCache = new Map<string, express.RequestHandler>();
    const getAssetsStaticMiddleware = (dir: string) => {
      let mw = assetsMiddlewareCache.get(dir);
      if (!mw) {
        mw = express.static(dir, { maxAge: "1y", immutable: true, fallthrough: false });
        assetsMiddlewareCache.set(dir, mw);
      }
      return mw;
    };
    const getRootStaticMiddleware = (dir: string) => {
      let mw = rootMiddlewareCache.get(dir);
      if (!mw) {
        mw = express.static(dir, { index: false, maxAge: "1h" });
        rootMiddlewareCache.set(dir, mw);
      }
      return mw;
    };

    app.use("/assets", (req, res, next) => {
      if (!hasDistBuild) {
        hasDistBuild = refreshDistLocation();
      }
      const distAssetsPath = path.join(distPath, "assets");
      if (!fs.existsSync(distAssetsPath)) {
        return res.status(404).type("text/plain").send("Asset not found");
      }
      getAssetsStaticMiddleware(distAssetsPath)(req, res, (err: any) => {
        if (err) {
          return res.status(404).type("text/plain").send("Asset not found");
        }
        next();
      });
    });

    // Serve remaining static files from dist without caching index.html
    app.use((req, res, next) => {
      if (req.path.startsWith("/api/")) {
        return next();
      }
      if (!hasDistBuild) {
        hasDistBuild = refreshDistLocation();
      }
      if (!fs.existsSync(distPath)) {
        return next();
      }
      return getRootStaticMiddleware(distPath)(req, res, next);
    });

    // Root route & SPA fallback: serve index.html with no-store so CDNs/browsers never reference stale bundle hashes
    app.get(["/", "*"], (req, res, next) => {
      if (req.path.startsWith("/api/")) {
        return next();
      }
      if (req.path.startsWith("/assets/") || STATIC_ASSET_EXT_RE.test(req.path)) {
        return res.status(404).type("text/plain").send("Not found");
      }

      if (!hasDistBuild) {
        hasDistBuild = refreshDistLocation();
      }

      res.setHeader("Cache-Control", "no-cache, no-store, must-revalidate");
      res.setHeader("Pragma", "no-cache");
      res.setHeader("Expires", "0");

      if (hasDistBuild && fs.existsSync(distIndexPath)) {
        return res.sendFile(distIndexPath);
      }

      const retryRequested = String(req.query?.retry_build || "") === "1";
      if (!buildInProgress && (!lastBuildError || retryRequested)) {
        lastBuildError = null;
        triggerOneTimeProductionBuild();
      }

      const safeErr = lastBuildError ? escapeHtml(lastBuildError) : "";
      const isBuilding = buildInProgress || !lastBuildError;
      return res.status(200).type("text/html").send(`<!doctype html>
<html lang="en" class="dark">
  <head>
    <meta charset="UTF-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1.0" />
    ${isBuilding ? '<meta http-equiv="refresh" content="4" />' : ""}
    <title>Tyyl Tech PMS</title>
    <style>
      html, body { margin: 0; min-height: 100vh; background: #09090b; color: #f4f4f5; font-family: Inter, system-ui, sans-serif; display: flex; align-items: center; justify-content: center; }
      .card { max-width: 420px; width: calc(100% - 32px); background: #18181b; border: 1px solid #27272a; border-radius: 16px; padding: 28px; text-align: center; box-shadow: 0 20px 50px rgba(0,0,0,0.5); }
      .spinner { width: 32px; height: 32px; border: 3px solid #27272a; border-top-color: #10b981; border-radius: 50%; margin: 0 auto 16px; animation: spin 0.9s linear infinite; }
      @keyframes spin { to { transform: rotate(360deg); } }
      h2 { margin: 0 0 8px; font-size: 18px; color: #fafafa; }
      p { margin: 0 0 18px; font-size: 13px; line-height: 1.5; color: #a1a1aa; }
      button { width: 100%; padding: 11px 16px; border: 0; border-radius: 10px; background: #10b981; color: #052e16; font-weight: 700; font-size: 14px; cursor: pointer; }
      .err { margin-top: 12px; padding: 10px; border-radius: 8px; background: #09090b; border: 1px solid #3f3f46; color: #f87171; font-size: 11px; text-align: left; word-break: break-word; }
    </style>
  </head>
  <body>
    <div class="card">
      ${isBuilding ? '<div class="spinner"></div>' : ""}
      <h2>${isBuilding ? "Starting Application..." : "Production Build Required"}</h2>
      <p>${isBuilding ? "Finalizing the production bundle on first startup. This page will open automatically in a few seconds." : "The production frontend bundle could not be built automatically on this server. Click Retry Build below, or run npm run build in your hosting panel."}</p>
      <button type="button" onclick="${isBuilding ? "window.location.reload()" : "window.location.href = window.location.pathname + '?retry_build=1'"}">${isBuilding ? "Refresh Now" : "Retry Build"}</button>
      ${safeErr ? `<div class="err">${safeErr}</div>` : ""}
    </div>
  </body>
</html>`);
    });
  }

  // Express global error middleware so malformed payloads or unexpected route throws return clean JSON/HTTP responses
  app.use((err: any, req: express.Request, res: express.Response, _next: express.NextFunction) => {
    console.error(`[SERVER] Express route error on ${req.method} ${req.path}:`, err?.message || err);
    if (res.headersSent) return;
    const status =
      typeof err?.status === "number" && err.status >= 400 && err.status < 600
        ? err.status
        : typeof err?.statusCode === "number" && err.statusCode >= 400 && err.statusCode < 600
          ? err.statusCode
          : 500;
    if (req.path.startsWith("/api/")) {
      return res.status(status).json({
        error: status < 500 ? sanitizeErrorForClient(err, "Invalid request.") : "Internal server error.",
      });
    }
    return res.status(status).type("text/plain").send(status < 500 ? "Bad request" : "Internal server error");
  });

  // Reverse-proxy compatible timeouts (LiteSpeed / Nginx / Cloud Run) to prevent half-closed keep-alive 503s
  httpServer.keepAliveTimeout = 65_000;
  httpServer.headersTimeout = 66_000;
  httpServer.requestTimeout = 120_000;

  httpServer.on("error", (err: NodeJS.ErrnoException) => {
    console.error("[SERVER] HTTP server error:", err?.message || err);
  });

  httpServer.listen(PORT, "0.0.0.0", () => {
    console.log(`Server running on http://localhost:${PORT}`);
    // Defer background schedulers briefly after HTTP bind so startup & reverse-proxy health checks respond instantly
    const schedulerBootTimer = setTimeout(() => {
      try {
        startDailyOpsBackgroundScheduler();
      } catch (schedErr) {
        console.error("[DAILY OPS SCHEDULER] Failed to initialize background scheduler (non-fatal):", schedErr);
      }
      try {
        startLoyaltyExpiryBackgroundJob(async (p) => {
          await dispatchServerLoyaltyNotification({
            hotelId: p.hotelId,
            eventType: "loyalty.points_expired",
            guestId: p.guestId,
            guestName: p.guestName,
            guestEmail: p.guestEmail,
            transaction: p.transaction,
            account: p.account,
          });
        });
      } catch (loyaltySchedErr) {
        console.error("[LOYALTY EXPIRY SCHEDULER] Failed to initialize background expiry job (non-fatal):", loyaltySchedErr);
      }
    }, 10_000);
    if (typeof (schedulerBootTimer as any).unref === "function") {
      (schedulerBootTimer as any).unref();
    }
  });

  const gracefulShutdown = (signal: string) => {
    console.log(`[SERVER] Received ${signal}; draining HTTP connections cleanly...`);
    httpServer.close(() => {
      process.exit(0);
    });
    const forceTimer = setTimeout(() => process.exit(0), 8_000);
    if (typeof (forceTimer as any).unref === "function") {
      (forceTimer as any).unref();
    }
  };
  process.once("SIGTERM", () => gracefulShutdown("SIGTERM"));
  process.once("SIGINT", () => gracefulShutdown("SIGINT"));
}

startServer().catch((err) => {
  console.error("[SERVER] Fatal startup error:", err);
  process.exit(1);
});
