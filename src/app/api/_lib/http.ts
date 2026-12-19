import { NextResponse } from "next/server";
import { createHash } from "node:crypto";
import { getSession, safeEqual, sessionTokenFromRequest, type Session } from "@/lib/auth/sessions";
import { clientIp, rateLimit } from "@/lib/security/rate-limit";
import { env } from "@/lib/config/env";

export { sessionTokenFromRequest };

/**
 * Shared guards for API routes. Every state-changing route runs the same
 * fail-closed pipeline: rate limit -> session -> (admin where applicable).
 */

/**
 * Per-identity rate limiting.
 *
 * The old guard keyed every caller to one shared bucket whenever no trusted
 * proxy was configured, so 60 requests from anyone exhausted the budget for
 * everyone. Now:
 * - a presented session token gets its own bucket (keyed by token hash, so
 *   the bearer value itself is never a map key in logs or dumps);
 * - a known client IP gets its own bucket as an abuse backstop, at a higher
 *   cap when a session bucket also applies, so shared NAT egress is not a
 *   single 60/min budget for a whole building;
 * - only anonymous callers with no trustworthy IP signal share a bucket,
 *   which is the local no-proxy deployment case. On Fly, Fly-Client-IP and
 *   TRUSTED_PROXY_HOPS=1 give every caller a real IP bucket.
 */
export function guardRateLimit(request: Request): NextResponse | null {
  const max = env.rateLimitMax();
  const ip = clientIp(request);
  const token = sessionTokenFromRequest(request);
  // Only a valid session earns a per-session bucket: rotating fake token
  // headers must not mint fresh buckets and defeat the anonymous limit.
  let validSession = false;
  if (token) {
    try {
      validSession = getSession(token) !== undefined;
    } catch {
      validSession = false;
    }
  }
  const checks: Array<{ key: string; max: number }> = [];
  if (token && validSession) {
    const fingerprint = createHash("sha256").update(token, "utf8").digest("hex").slice(0, 32);
    checks.push({ key: `session:${fingerprint}`, max });
    if (ip !== "client") checks.push({ key: `ip:${ip}`, max: max * 10 });
  } else {
    checks.push({ key: `ip:${ip}`, max });
  }
  for (const check of checks) {
    const result = rateLimit(check.key, { max: check.max });
    if (!result.allowed) {
      return NextResponse.json(
        { error: "Rate limit exceeded", retryAfterSec: result.retryAfterSec },
        { status: 429, headers: { "retry-after": String(result.retryAfterSec) } },
      );
    }
  }
  return null;
}

/** Parse ?limit=&offset= with the store caps applied. */
export function parsePageParams(url: URL): { limit: number; offset: number } {
  const rawLimit = Number(url.searchParams.get("limit"));
  const rawOffset = Number(url.searchParams.get("offset"));
  return {
    limit: Number.isInteger(rawLimit) && rawLimit > 0 ? Math.min(rawLimit, 500) : 100,
    offset: Number.isInteger(rawOffset) && rawOffset > 0 ? rawOffset : 0,
  };
}

/** Storage failures surface as 503, never as a successful decision. */
export function storageUnavailable(error: unknown): NextResponse {
  console.error("[api] storage unavailable:", error);
  return NextResponse.json(
    {
      error: "Storage unavailable",
      detail: error instanceof Error ? error.message : "the position store could not be read or written",
    },
    { status: 503, headers: { "cache-control": "no-store" } },
  );
}

export async function readJsonBody(request: Request): Promise<Record<string, unknown>> {
  const body = await request.json().catch(() => ({}));
  return body && typeof body === "object" && !Array.isArray(body) ? (body as Record<string, unknown>) : {};
}

/** Resolve the session for a request, or null (routes turn that into 401). */
export function resolveSession(request: Request, body?: Record<string, unknown>): Session | null {
  return getSession(sessionTokenFromRequest(request, body as { sessionToken?: unknown } | undefined)) ?? null;
}

export function unauthorized(detail: string): NextResponse {
  return NextResponse.json({ error: "Unauthorized", detail }, { status: 401 });
}

export function forbidden(detail: string): NextResponse {
  return NextResponse.json({ error: "Forbidden", detail }, { status: 403 });
}

export function badRequest(detail: string): NextResponse {
  return NextResponse.json({ error: "Bad request", detail }, { status: 400 });
}

/**
 * Nonce-freshness guard applied AFTER the idempotency lookup. A presented nonce
 * that is not the position's current nonce means a stale or replayed request;
 * it is rejected at the transport layer (409) without mutating covenant state.
 */
export function nonceConflict(presented: number, current: number): NextResponse | null {
  if (presented === current) return null;
  // Deliberately generic: echoing the position's current nonce would hand an
  // attacker the exact value needed to forge the next legitimate transition.
  return NextResponse.json(
    { error: "Stale or replayed request", detail: "The presented transition nonce is not current" },
    { status: 409 },
  );
}

/**
 * Admin gate for destructive/demo routes (reset, fixture position seeding).
 * - ADMIN_TOKEN set: header `x-admin-token` must match (constant-time).
 * - ADMIN_TOKEN unset: refused in every mode. A local/demo deployment may opt in
 *   with ALLOW_INSECURE_RESET=true, which is the only insecure escape hatch.
 */
export function requireAdmin(request: Request): NextResponse | null {
  const token = env.adminToken();
  const provided = request.headers.get("x-admin-token") ?? "";
  if (token) {
    if (!provided || !safeEqual(provided, token)) return forbidden("Valid x-admin-token required");
    return null;
  }
  // No token configured: destructive routes stay shut in every mode. A fixture
  // deployment may opt in with ALLOW_INSECURE_RESET=true (dev/demo convenience).
  if (!env.allowInsecureReset()) {
    return forbidden("Destructive routes require ADMIN_TOKEN (or ALLOW_INSECURE_RESET=true in a local demo)");
  }
  return null;
}

/** True when the request carries a valid admin token (used by connect restore). */
export function hasAdminToken(request: Request): boolean {
  const token = env.adminToken();
  const provided = request.headers.get("x-admin-token") ?? "";
  return Boolean(token && provided && safeEqual(provided, token));
}

/**
 * Wrap a route handler so store failures surface as 503 with the reason,
 * instead of an opaque 500 or, worse, a successful-looking decision.
 * Non-storage errors are rethrown unchanged.
 */
export function withStorageErrorHandling(
  handler: (request: Request) => Promise<NextResponse>,
): (request: Request) => Promise<NextResponse> {
  return async (request: Request) => {
    try {
      return await handler(request);
    } catch (error) {
      const message = error instanceof Error ? error.message : "";
      if (/corrupt|storage|sqlite|database|EACCES|ENOSPC|EROFS|ENOTDIR|EEXIST/i.test(message)) {
        return storageUnavailable(error);
      }
      throw error;
    }
  };
}
