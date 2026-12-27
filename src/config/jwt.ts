import {
  createLocalJWKSet,
  jwtVerify,
  type JSONWebKeySet,
  type JWTVerifyGetKey,
} from "jose";
import { getAuth, type AuthInstance } from "./auth.js";
import { env } from "./env.js";

/** The single JWS algorithm the JWT plugin is configured to sign with. */
export const JWT_ALGORITHM = "EdDSA" as const;

const JWKS_CACHE_TTL_MS = 5 * 60_000;

interface JwksCache {
  auth: AuthInstance;
  keySet: JWTVerifyGetKey;
  fetchedAt: number;
}

let cache: JwksCache | null = null;
let inflight: { auth: AuthInstance; promise: Promise<JwksCache> } | null = null;

async function fetchKeySet(auth: AuthInstance): Promise<JwksCache> {
  // The JWT plugin's endpoint types are not inferred through the plugin
  // array, so call the registered endpoint through a narrow cast.
  const api = auth.api as unknown as {
    getJwks: () => Promise<JSONWebKeySet>;
  };
  const jwks = await api.getJwks();
  if (!jwks || !Array.isArray(jwks.keys) || jwks.keys.length === 0) {
    throw new Error("JWT signing keys are not available.");
  }
  return {
    auth,
    keySet: createLocalJWKSet(jwks),
    fetchedAt: Date.now(),
  };
}

async function getKeySet(forceRefresh: boolean): Promise<JwksCache> {
  const auth = getAuth();
  if (
    !forceRefresh &&
    cache &&
    cache.auth === auth &&
    Date.now() - cache.fetchedAt < JWKS_CACHE_TTL_MS
  ) {
    return cache;
  }
  if (!forceRefresh && inflight && inflight.auth === auth) {
    return inflight.promise;
  }
  const promise = fetchKeySet(auth).then((next) => {
    cache = next;
    if (inflight?.promise === promise) inflight = null;
    return next;
  });
  inflight = { auth, promise };
  return promise;
}

export interface VerifiedAccessToken {
  userId: string;
  sessionId: string;
}

function isUnknownKeyError(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    (error as { code?: unknown }).code === "ERR_JWKS_NO_MATCHING_KEY"
  );
}

async function verifyWithKeySet(
  token: string,
  keySet: JWTVerifyGetKey,
): Promise<VerifiedAccessToken> {
  const { payload } = await jwtVerify(token, keySet, {
    issuer: env.jwtIssuer,
    audience: env.jwtAudience,
    algorithms: [JWT_ALGORITHM],
    clockTolerance: 5,
    requiredClaims: ["sub", "exp", "iat", "iss", "aud"],
  });
  const userId = typeof payload.sub === "string" ? payload.sub.trim() : "";
  const sessionId = typeof payload.sid === "string" ? payload.sid.trim() : "";
  if (!userId || !sessionId) {
    throw new Error("Access token is missing required claims.");
  }
  return { userId, sessionId };
}

/**
 * Verifies a Better Auth access JWT against the server's JWKS:
 * signature + algorithm allowlist (EdDSA), issuer, audience, exp/nbf and the
 * required sub/sid claims. Caches the key set and refreshes once on an
 * unknown `kid` so key rotation does not reject freshly issued tokens.
 * Throws on any verification failure; callers translate to 401.
 */
export async function verifyAccessToken(
  token: string,
): Promise<VerifiedAccessToken> {
  const first = await getKeySet(false);
  try {
    return await verifyWithKeySet(token, first.keySet);
  } catch (error) {
    if (!isUnknownKeyError(error)) throw error;
    const refreshed = await getKeySet(true);
    return verifyWithKeySet(token, refreshed.keySet);
  }
}
