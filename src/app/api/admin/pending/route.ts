import { NextResponse } from "next/server";
import { getReceipts, listPositions, listTransitionJournals } from "@/lib/store";
import { configReadiness } from "@/lib/tachi/readiness";
import { guardRateLimit, hasAdminToken, forbidden, parsePageParams, withStorageErrorHandling } from "@/app/api/_lib/http";

export const dynamic = "force-dynamic";

/**
 * GET /api/admin/pending — operator view of everything awaiting
 * reconciliation: write-ahead transition journals (PREPARED / BROADCAST /
 * PENDING / RECONCILE_REQUIRED), receipts carrying a pending transition
 * ref, and frozen positions. Admin token required (x-admin-token); there
 * is no insecure-reset fallback for this read.
 */
async function getHandler(request: Request) {
  const limited = guardRateLimit(request);
  if (limited) return limited;
  if (!hasAdminToken(request)) {
    return forbidden("Valid x-admin-token required");
  }
  const page = parsePageParams(new URL(request.url));
  const [journals, receipts, positions] = await Promise.all([
    listTransitionJournals(),
    getReceipts(),
    listPositions(),
  ]);
  const pendingReceipts = receipts.filter(
    (r) => r.transitionRef?.includes(":pending:") || r.transitionRef?.includes(":reconcile:"),
  );
  const frozenPositions = positions
    .filter((p) => p.state === "FROZEN")
    .map((p) => ({ id: p.id, vaultRef: p.vaultRef, debtUnits: p.debtUnits, nonce: p.nonce, state: p.state }));
  const readiness = configReadiness();
  return NextResponse.json(
    {
      journals: journals.slice(page.offset, page.offset + page.limit),
      pendingReceipts: pendingReceipts.slice(page.offset, page.offset + page.limit),
      frozenPositions,
      counts: {
        journals: journals.length,
        pendingReceipts: pendingReceipts.length,
        frozenPositions: frozenPositions.length,
      },
      readiness: {
        mode: readiness.mode,
        executionReady: readiness.executionReady,
        blockedBy: readiness.blocking,
        repayBlockedBy: readiness.repayBlockedBy,
      },
    },
    { headers: { "cache-control": "no-store" } },
  );
}

export const GET = withStorageErrorHandling(getHandler);
