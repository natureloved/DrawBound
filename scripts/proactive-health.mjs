#!/usr/bin/env node
/**
 * Proactive health check for a deployed DrawBound (no tsx / dev deps needed,
 * so it also runs inside the production image):
 *
 *   HEALTH_CHECK_URL=https://your-host ADMIN_TOKEN=... EXPECT_LIVE=1 \
 *     node scripts/proactive-health.mjs
 *
 * Cron example: run every 5 minutes and alert on non-zero exit, with
 * HEALTH_CHECK_URL and EXPECT_LIVE=1 set in the cron environment.
 *
 * Fails (exit 1) when: /api/health is not ok, pending journals exist,
 * EXPECT_LIVE=1 but execution is not ready (including repay blockers), or
 * the admin pending view (when ADMIN_TOKEN is set) shows journals/receipts
 * awaiting reconciliation. Read-only: it never broadcasts or mutates.
 */
const base = (process.env.HEALTH_CHECK_URL || "http://127.0.0.1:3000").replace(/\/+$/, "");
const expectLive = process.env.EXPECT_LIVE === "1" || process.env.EXPECT_LIVE === "true";
const adminToken = process.env.ADMIN_TOKEN?.trim();

async function getJson(path, headers = {}) {
  const res = await fetch(`${base}${path}`, { headers, signal: AbortSignal.timeout(10_000) });
  const body = await res.json().catch(() => null);
  return { status: res.status, body };
}

const problems = [];
try {
  const health = await getJson("/api/health");
  if (health.status !== 200 || health.body?.status !== "ok") {
    problems.push(`health not ok: HTTP ${health.status} ${JSON.stringify(health.body)}`);
  } else {
    console.log(`mode=${health.body.mode} pendingJournals=${health.body.counts?.pendingJournals}`);
    if ((health.body.counts?.pendingJournals ?? 0) > 0) {
      problems.push(`${health.body.counts.pendingJournals} pending journal(s) awaiting reconciliation`);
    }
    if (expectLive) {
      if (health.body.mode !== "live") problems.push(`expected live mode, got ${health.body.mode}`);
      if (!health.body.live?.executionReady) {
        problems.push(`live execution not ready: ${(health.body.live?.blockedBy ?? []).join("; ")}`);
      }
      if ((health.body.live?.repayBlockedBy ?? []).length > 0) {
        problems.push(`live repay blocked: ${health.body.live.repayBlockedBy.join("; ")}`);
      }
    }
  }
  if (adminToken) {
    const pending = await getJson("/api/admin/pending", { "x-admin-token": adminToken });
    if (pending.status !== 200) {
      problems.push(`admin pending view failed: HTTP ${pending.status}`);
    } else if (pending.body.counts.journals > 0 || pending.body.counts.pendingReceipts > 0) {
      problems.push(
        `reconciliation backlog: ${pending.body.counts.journals} journal(s), ${pending.body.counts.pendingReceipts} pending receipt(s), ${pending.body.counts.frozenPositions} frozen position(s)`,
      );
    }
  }
} catch (error) {
  problems.push(`health check unreachable: ${error instanceof Error ? error.message : String(error)}`);
}

if (problems.length > 0) {
  for (const problem of problems) console.error(`[health-check] FAIL ${problem}`);
  process.exit(1);
}
console.log("[health-check] ok");
