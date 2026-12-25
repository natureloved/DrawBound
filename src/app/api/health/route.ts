import { NextResponse } from "next/server";
import { isLiveMode } from "@/lib/tachi";
import { configReadiness } from "@/lib/tachi/readiness";
import { env } from "@/lib/config/env";
import { publicLiveSigningConfig } from "@/lib/tachi/live-signing";
import { countPositions, countTransitionJournals } from "@/lib/store";
import { sessionCount } from "@/lib/auth/sessions";

export const dynamic = "force-dynamic";

/** Liveness/readiness probe for orchestrators and uptime checks. */
export async function GET() {
  let positionCount: number;
  let pendingJournals: number;
  try {
    positionCount = await countPositions();
    pendingJournals = await countTransitionJournals();
  } catch (error) {
    // A corrupt or unwritable store is a failed readiness check, surfaced
    // explicitly instead of a healthy-looking response over lost state.
    console.error("[health] store unavailable:", error);
    return NextResponse.json(
      { status: "error", detail: error instanceof Error ? error.message : "store unavailable" },
      { status: 503, headers: { "cache-control": "no-store" } },
    );
  }
  return NextResponse.json(
    {
      status: "ok",
      version: "0.2.0",
      mode: isLiveMode() ? "live" : "fixture",
      network: env.network(),
      policy: {
        killSwitch: env.killSwitch(),
        mainnetAllowed: env.mainnetAllowed(),
        strictProofs: env.proofRelayPublicKeys().length > 0,
        maxTestSats: env.maxTestSats(),
      },
      // Live-execution readiness from configuration only (no daemon call): a probe
      // belongs on /api/tachi/diagnostics?probe=1, not on a liveness endpoint that
      // an orchestrator polls.
      live: (() => {
        const report = configReadiness();
        const signing = publicLiveSigningConfig();
        return {
          mode: report.mode,
          network: report.network,
          expectedChainId: report.expectedChainId,
          writesEnabled: isLiveMode() && !env.killSwitch(),
          executionReady: report.executionReady,
          blockedBy: report.blocking,
          repayBlockedBy: report.repayBlockedBy,
          ...(signing ? { signing } : {}),
        };
      })(),
      counts: {
        positions: positionCount,
        sessions: sessionCount(),
        pendingJournals,
      },
      // No uptimeSec: it was always 0 on serverless (each invocation is a
      // fresh process), and a permanently-zero health metric trains people to
      // ignore the endpoint. Uptime belongs to the host's own monitoring.
    },
    { headers: { "cache-control": "no-store" } },
  );
}
