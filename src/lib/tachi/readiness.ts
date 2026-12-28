/**
 * Live-execution readiness: why a real signet broadcast would be refused, before
 * anybody spends a nonce finding out.
 *
 * `configReadiness()` is synchronous and network-free, so it is safe on a hot path
 * (the health endpoint, the terminal's banner). `probeReadiness()` additionally
 * talks to the daemon and is what an operator runs before arming live writes.
 */
import { env } from "@/lib/config/env";
import { policy } from "@/lib/security/policy";
import { checkVaultRef, expectedChainId, attestDaemonNetwork, summarizeLockedVtxos, type DaemonAttestation } from "./signet";
import { createLiveChainClient, type LiveChainClient } from "./live-client";
import { canonicalVaultRef } from "@/lib/wallet/address";

export interface ReadinessCheck {
  id: string;
  label: string;
  ok: boolean;
  /** False for informational checks that do not block a broadcast. */
  blocking: boolean;
  detail: string;
  fix?: string;
}

export interface ReadinessReport {
  mode: "live" | "fixture";
  network: string;
  baseUrl: string;
  expectedChainId?: string;
  /** True when every blocking gate passes, i.e. a signed txHex would be broadcast. */
  executionReady: boolean;
  /** Human-readable list of what currently blocks live execution. */
  blocking: string[];
  /** Subset of blockers that specifically make live REPAY impossible. */
  repayBlockedBy: string[];
  checks: ReadinessCheck[];
  attestation?: DaemonAttestation;
  vault?: { address: string; lockedSats: number; lockedVtxoCount: number; funded: boolean };
}

function check(input: Omit<ReadinessCheck, "blocking"> & { blocking?: boolean }): ReadinessCheck {
  return { blocking: true, ...input };
}

/** Configuration gates only, no network calls. */
export function configReadiness(): ReadinessReport {
  const network = env.network();
  const checks: ReadinessCheck[] = [];

  checks.push(
    check({
      id: "live-enabled",
      label: "Live mode enabled",
      ok: env.liveEnabled(),
      detail: env.liveEnabled() ? "LIVE_TACHI_ENABLED / PROOF_MODE=live is on" : "running in fixture mode: transitions are simulated",
      fix: "set LIVE_TACHI_ENABLED=true (and PROOF_MODE=live)",
    }),
  );

  checks.push(
    check({
      id: "kill-switch",
      label: "Kill switch disarmed",
      ok: !env.killSwitch(),
      detail: env.killSwitch() ? "KILL_SWITCH=true blocks every broadcast" : "KILL_SWITCH=false; broadcasts are permitted",
      fix: "set KILL_SWITCH=false when you intend to broadcast",
    }),
  );

  const mainnet = network === "mainnet";
  checks.push(
    check({
      id: "network",
      label: "Testnet-only",
      ok: !mainnet || policy.mainnetAllowed,
      blocking: mainnet,
      detail: mainnet
        ? policy.mainnetAllowed
          ? "mainnet explicitly allowed"
          : "mainnet requires ALLOW_MAINNET=true alongside LIVE_TACHI_ENABLED and a disarmed kill switch"
        : `TACHI_NETWORK=${network}`,
      fix: mainnet && !policy.mainnetAllowed ? "point TACHI_NETWORK at signet or regtest for testing" : undefined,
    }),
  );

  const vaultRef = process.env.TACHI_VAULT_REF?.trim() ?? "";
  const vaultCheck = vaultRef ? checkVaultRef(vaultRef, network) : { ok: false, reason: "TACHI_VAULT_REF is not set" };
  checks.push(
    check({
      id: "vault-ref",
      label: "Operator vault configured",
      ok: vaultCheck.ok,
      detail: vaultCheck.ok ? `${vaultRef} is a valid ${network} P2TR address` : vaultCheck.reason,
      fix: "set TACHI_VAULT_REF to your funded TAURUS vault address",
    }),
  );

  const allowed = env.allowedVaultRefs();
  const unbound = allowed.filter((ref) => !checkVaultRef(ref, network).ok);
  const openSignetVaults = env.allowAnySignetVault() && network !== "mainnet";
  checks.push(
    check({
      id: "allowlist",
      label: "Vault allowlist",
      ok: openSignetVaults ? unbound.length === 0 : allowed.length > 0 && unbound.length === 0,
      detail: openSignetVaults
        ? unbound.length > 0
          ? `not valid for ${network}: ${unbound.join(", ")}`
          : network === "signet"
            ? "Open signet mode: any valid signet P2TR vault allowed"
            : `Open ${network} mode: any valid ${network} P2TR vault allowed`
        : allowed.length === 0
          ? "ALLOWED_VAULT_REFS is empty; live connect/read/transition would be unbounded"
          : unbound.length > 0
            ? `not valid for ${network}: ${unbound.join(", ")}`
            : `${allowed.length} vault(s) allowlisted`,
      fix: openSignetVaults
        ? unbound.length > 0
          ? "list only vault addresses valid for the configured network"
          : undefined
        : "list the vault addresses live mode may touch, comma-separated",
    }),
  );

  const live = env.liveEnabled();
  const hasOracle = Boolean(env.hatOracleUrl());
  const oracleAuthed = (env.oracleAuthToken()?.length ?? 0) >= 32;
  const hasKeys = env.proofRelayPublicKeys().length > 0;
  checks.push(
    check({
      id: "proof-anchor",
      label: "Health proof anchor",
      // Live requires all three: oracle URL, its auth token, and the relay
      // allowlist pinning the signer. Relay keys without an oracle are
      // blocking in ANY mode: strict verification then rejects every
      // server-derived proof and no vault can connect (N3).
      ok: hasOracle && oracleAuthed && (hasKeys || !live),
      blocking: live || (hasKeys && !hasOracle),
      detail:
        hasKeys && !hasOracle
          ? "PROOF_RELAY_PUBLIC_KEYS set without HAT_ORACLE_URL: strict proofs reject every server-derived proof, so connect always fails"
          : hasOracle && !oracleAuthed
            ? "HAT_ORACLE_URL set without a 32+ character HAT_ORACLE_AUTH_TOKEN"
            : hasOracle && oracleAuthed && !hasKeys
              ? live
                ? "oracle configured but PROOF_RELAY_PUBLIC_KEYS is empty: the signing key is not allowlist-pinned"
                : "authenticated oracle configured; relay keys not required outside live mode"
              : hasOracle && oracleAuthed && hasKeys
                ? "authenticated oracle configured and its signer must be allowlisted in PROOF_RELAY_PUBLIC_KEYS"
                : "health would be self-attested by this server",
      fix: "set HAT_ORACLE_URL, HAT_ORACLE_AUTH_TOKEN and PROOF_RELAY_PUBLIC_KEYS together (oracle x-only pubkey in the relay list)",
    }),
  );

  const lender = env.lenderXonlyPubkey();
  checks.push(
    check({
      id: "lender-key",
      label: "Lender key configured (repay)",
      ok: Boolean(lender),
      // Blocking for repay in live mode: without a named lender, live
      // repayment fails closed, so a drawn position could never be repaid.
      blocking: live,
      detail: lender
        ? "live REPAY principal must pay LENDER_XONLY_PUBKEY"
        : "LENDER_XONLY_PUBKEY is not set: live repay fails closed and drawn debt cannot be repaid",
      fix: "set LENDER_XONLY_PUBKEY to the treasury x-only key (never the borrower or vault output key)",
    }),
  );

  const sessionSecretOk = (env.sessionSecret()?.length ?? 0) >= 32;
  const adminTokenOk = (env.adminToken()?.length ?? 0) >= 16;
  checks.push(
    check({
      id: "secrets",
      label: "Server secrets configured",
      ok: sessionSecretOk && adminTokenOk,
      blocking: live,
      detail:
        sessionSecretOk && adminTokenOk
          ? "SESSION_SECRET and ADMIN_TOKEN are configured"
          : [
              sessionSecretOk ? null : "SESSION_SECRET missing or under 32 characters",
              adminTokenOk ? null : "ADMIN_TOKEN missing or under 16 characters (admin pending/reconcile view unavailable)",
            ]
              .filter(Boolean)
              .join("; "),
      fix: "generate unique values with openssl rand -hex 32; never reuse one secret for two roles",
    }),
  );

  const ownershipRequired = env.requireOwnershipProof();
  const bindings = Object.keys(env.vaultOwnershipBindings()).length;
  checks.push(
    check({
      id: "ownership",
      label: "Vault ownership enforcement",
      ok: ownershipRequired,
      // Not blocking: the pinned restore key and daemon binding still gate
      // debt restore. Reported so a public live deployment does not drift
      // into weaker ownership than the operator believes it has.
      blocking: false,
      detail: ownershipRequired
        ? `REQUIRE_OWNERSHIP_PROOF=true${bindings ? ` with ${bindings} operator binding(s)` : ""}`
        : "REQUIRE_OWNERSHIP_PROOF is off: debt restore relies on the pinned restore session key, bound ownership proofs, or an admin token",
      fix: "set REQUIRE_OWNERSHIP_PROOF=true (with VAULT_OWNERSHIP_BINDINGS or daemon bindings) for a public live deployment",
    }),
  );

  checks.push(
    check({
      id: "chain-read",
      label: "Live chain read required",
      ok: env.liveRequiresChainRead(),
      detail: env.liveRequiresChainRead()
        ? "a failed chain read refuses the decision instead of falling back to modeled collateral"
        : "LIVE_REQUIRE_CHAIN_READ=false lets a failed read fall back to modeled collateral",
      fix: "set LIVE_REQUIRE_CHAIN_READ=true",
    }),
  );

  checks.push(
    check({
      id: "attestation",
      label: "Daemon network attestation",
      ok: env.liveRequiresChainAttestation(),
      blocking: !env.liveRequiresChainAttestation(),
      detail: env.liveRequiresChainAttestation()
        ? `daemon must advertise chain id ${expectedChainId(network) ?? "(unset)"}`
        : "LIVE_REQUIRE_CHAIN_ATTESTATION=false: the daemon is never asked which chain it runs",
      fix: "set LIVE_REQUIRE_CHAIN_ATTESTATION=true (or TACHI_EXPECTED_CHAIN_ID for a private daemon)",
    }),
  );

  checks.push(
    check({
      id: "exposure-cap",
      label: "Exposure cap",
      ok: env.maxTestSats() > 0,
      blocking: false,
      detail: `a live draw may commit at most ${env.maxTestSats()} sats of obligation (amount × CREDIT_UNIT_SATS=${env.creditUnitSats()}); repay is limited to the debt owed`,
      fix: "raise MAX_TEST_SATS for a larger funded vault",
    }),
  );

  const blocking = checks.filter((entry) => entry.blocking && !entry.ok);
  return {
    mode: env.liveEnabled() ? "live" : "fixture",
    network,
    baseUrl: env.tachiBaseUrl() ?? `https://rpc-${network}.tachibtc.com`,
    expectedChainId: expectedChainId(network),
    executionReady: blocking.length === 0,
    blocking: blocking.map((entry) => `${entry.label}: ${entry.detail}`),
    repayBlockedBy: blocking
      .filter((entry) => entry.id === "lender-key")
      .map((entry) => `${entry.label}: ${entry.detail}`),
    checks,
  };
}

/**
 * Configuration gates plus a live daemon probe: chain id, and the vault's real
 * locked value. Never throws, a failure is reported as a failed check so an
 * operator can read the whole picture at once.
 */
export async function probeReadiness(options: { client?: LiveChainClient; vaultRef?: string } = {}): Promise<ReadinessReport> {
  const report = configReadiness();
  const client = options.client ?? createLiveChainClient({ baseUrl: report.baseUrl, timeoutMs: env.liveRequestTimeoutMs() });
  const checks = [...report.checks];

  let attestation: DaemonAttestation;
  try {
    attestation = await attestDaemonNetwork(client, {
      baseUrl: client.baseUrl,
      network: env.network(),
      disabled: !env.liveRequiresChainAttestation(),
    });
  } catch (error) {
    attestation = {
      baseUrl: client.baseUrl,
      expectedChainId: expectedChainId(env.network()),
      advertisedChainId: "",
      version: "",
      height: NaN,
      syncStatus: "",
      network: env.network(),
      ok: false,
      status: "unreachable",
      reason: error instanceof Error ? error.message : "attestation failed",
      observedAt: new Date().toISOString(),
    };
  }
  checks.push(
    check({
      id: "daemon-attested",
      label: "Daemon attested network",
      ok: attestation.ok,
      detail: attestation.reason,
      fix: "point TACHI_BASE_URL at a daemon for TACHI_NETWORK, or set TACHI_EXPECTED_CHAIN_ID",
    }),
  );

  const vaultRef = canonicalVaultRef(options.vaultRef ?? process.env.TACHI_VAULT_REF ?? "");
  if (vaultRef && attestation.ok) {
    try {
      const summary = summarizeLockedVtxos(await client.getLockedVtxos(vaultRef));
      checks.push(
        check({
          id: "vault-funded",
          label: "Vault holds locked value",
          ok: summary.complete && summary.sats > 0,
          detail: !summary.complete
            ? summary.reason
            : summary.sats > 0
              ? `${summary.count} locked VTXO(s), ${summary.sats} sats`
              : "the daemon reports no locked VTXOs for this vault; register the L1 funding outpoint first (docs/tachi-integration.md)",
          fix: "fund the vault on-chain and register it (scripts/operator-live.mts register)",
        }),
      );
      report.vault = { address: vaultRef, lockedSats: summary.sats, lockedVtxoCount: summary.count, funded: summary.complete && summary.sats > 0 };
    } catch (error) {
      checks.push(
        check({
          id: "vault-funded",
          label: "Vault holds locked value",
          ok: false,
          detail: error instanceof Error ? error.message : "locked-VTXO read failed",
          fix: "verify the daemon is reachable and the vault address is correct",
        }),
      );
    }
  }

  const oracleUrl = env.hatOracleUrl();
  if (oracleUrl) {
    let oracleOk = false;
    let oracleDetail = "oracle probe failed";
    try {
      const token = env.oracleAuthToken();
      const response = await fetch(`${oracleUrl}/health`, {
        headers: token ? { Authorization: `Bearer ${token}` } : undefined,
        signal: AbortSignal.timeout(3000),
      });
      oracleOk = response.ok;
      oracleDetail = oracleOk
        ? `oracle reachable at ${oracleUrl}`
        : `oracle at ${oracleUrl} returned HTTP ${response.status}`;
    } catch (error) {
      oracleOk = false;
      oracleDetail = `oracle at ${oracleUrl} is unreachable: ${error instanceof Error ? error.message : "request failed"}`;
    }
    checks.push(
      check({
        id: "oracle-reachable",
        label: "Oracle proof source reachable",
        ok: oracleOk,
        blocking: true,
        detail: oracleDetail,
        fix: "start the HAT oracle (pnpm oracle) with the same HAT_ORACLE_AUTH_TOKEN and confirm HAT_ORACLE_URL",
      }),
    );
  } else if (env.proofRelayPublicKeys().length > 0) {
    checks.push(
      check({
        id: "oracle-reachable",
        label: "Oracle proof source reachable",
        ok: false,
        blocking: true,
        detail: "PROOF_RELAY_PUBLIC_KEYS is set but HAT_ORACLE_URL is missing, so no oracle can sign proofs",
        fix: "set HAT_ORACLE_URL and run the oracle; do not set relay keys alone",
      }),
    );
  }

  const blocking = checks.filter((entry) => entry.blocking && !entry.ok);
  return {
    ...report,
    checks,
    attestation,
    executionReady: blocking.length === 0,
    blocking: blocking.map((entry) => `${entry.label}: ${entry.detail}`),
    repayBlockedBy: blocking
      .filter((entry) => entry.id === "lender-key")
      .map((entry) => `${entry.label}: ${entry.detail}`),
  };
}
