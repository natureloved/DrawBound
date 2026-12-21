import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it, beforeEach, afterEach, vi } from "vitest";
import { secp256k1 } from "@noble/curves/secp256k1.js";
import { randomBytes } from "@noble/hashes/utils.js";
import { Signer as Bip322Signer } from "bip322-js";

// Isolate persistence and stay in fixture mode before importing routes.
process.env.DATA_DIR = mkdtempSync(path.join(tmpdir(), "drawbound-oracle-"));
process.env.LIVE_TACHI_ENABLED = "false";
process.env.PROOF_MODE = "fixture";
delete process.env.HAT_ORACLE_URL;
delete process.env.HAT_ORACLE_AUTH_TOKEN;
delete process.env.REQUIRE_OWNERSHIP_PROOF;

import {
  buildSignedHealthAttestation,
  isOracleRequestAuthorized,
  parseDaemonChainId,
  parseVerifiedLockedSats,
} from "@/lib/proofs/oracle-service";
import { fetchLiveLoanHealthProof, OracleUnavailableError } from "@/lib/proofs/oracle-client";
import { validatePolicy } from "@/lib/config/env";
import {
  clearOwnershipChallenges,
  deriveOwnershipAddress,
  issueOwnershipChallenge,
  normalizeOwnershipPublicKey,
  ownershipAddressMatchesPublicKey,
  ownershipBoundToVault,
} from "@/lib/auth/ownership";
import { privateKeyToWif } from "@/lib/wallet/key-encoding";
import { generateSessionKeypair, signCanonical } from "@/lib/wallet/canonical";
import { issuePossessionChallenge } from "@/lib/auth/possession";
import { clearRateLimits } from "@/lib/security/rate-limit";
import { POST as connectPost } from "@/app/api/wallet/connect/route";

const TOKEN = "t".repeat(48);
const toHex = (bytes: Uint8Array) => Array.from(bytes).map((b) => b.toString(16).padStart(2, "0")).join("");

function makeOperator() {
  const priv = randomBytes(32);
  const pub = secp256k1.getPublicKey(priv, true);
  const address = deriveOwnershipAddress(pub, "testnet");
  return {
    priv,
    pub,
    pubHex: toHex(pub),
    address,
    wif: privateKeyToWif(Buffer.from(priv).toString("hex"), "testnet"),
  };
}

afterEach(() => {
  vi.unstubAllGlobals();
  delete process.env.HAT_ORACLE_URL;
  delete process.env.HAT_ORACLE_AUTH_TOKEN;
  delete process.env.REQUIRE_OWNERSHIP_PROOF;
  delete process.env.VAULT_OWNERSHIP_BINDINGS;
});

describe("reference oracle authentication", () => {
  it("accepts only the exact bearer token", () => {
    expect(isOracleRequestAuthorized(`Bearer ${TOKEN}`, TOKEN)).toBe(true);
    expect(isOracleRequestAuthorized(`Bearer ${"x".repeat(48)}`, TOKEN)).toBe(false);
    expect(isOracleRequestAuthorized(TOKEN, TOKEN)).toBe(false);
    expect(isOracleRequestAuthorized(null, TOKEN)).toBe(false);
    expect(isOracleRequestAuthorized(undefined, TOKEN)).toBe(false);
  });

  it("authorizes nobody when the configured token is missing or short", () => {
    expect(isOracleRequestAuthorized(`Bearer ${TOKEN}`, undefined)).toBe(false);
    expect(isOracleRequestAuthorized("Bearer short", "short")).toBe(false);
  });

  it("refuses an oracle URL without a token at boot policy, in any mode", () => {
    expect(() =>
      validatePolicy({ HAT_ORACLE_URL: "http://127.0.0.1:3109" } as unknown as NodeJS.ProcessEnv),
    ).toThrow(/HAT_ORACLE_AUTH_TOKEN/);
    expect(() =>
      validatePolicy({
        HAT_ORACLE_URL: "http://127.0.0.1:3109",
        HAT_ORACLE_AUTH_TOKEN: TOKEN,
      } as unknown as NodeJS.ProcessEnv),
    ).not.toThrow();
  });
});

describe("oracle signs only verified collateral", () => {
  const oracleKey = toHex(randomBytes(32));

  it("refuses zero, fractional, and modeled collateral at signing time", () => {
    const base = { vaultRef: "tb1pvault", positionId: "pos_1", network: "signet", debtUnits: 0 };
    expect(() => buildSignedHealthAttestation({ ...base, collateralSats: 0 }, { privateKeyHex: oracleKey })).toThrow(
      /verified positive collateral/,
    );
    expect(() => buildSignedHealthAttestation({ ...base, collateralSats: -5 }, { privateKeyHex: oracleKey })).toThrow(
      /verified positive collateral/,
    );
    expect(() => buildSignedHealthAttestation({ ...base, collateralSats: 5000.5 }, { privateKeyHex: oracleKey })).toThrow(
      /verified positive collateral/,
    );
    expect(() =>
      buildSignedHealthAttestation({ ...base, collateralSats: 5000, debtUnits: -1 }, { privateKeyHex: oracleKey }),
    ).toThrow(/debtUnits/);
    expect(() =>
      buildSignedHealthAttestation({ ...base, collateralSats: 5000, network: "bogus" }, { privateKeyHex: oracleKey }),
    ).toThrow(/network/);
  });

  it("parses only complete locked-VTXO reads", () => {
    expect(parseVerifiedLockedSats({ count: 2, vtxos: [{ amount: 1000 }, { amount_sat: "2500" }] })).toBe(3500);
    expect(parseVerifiedLockedSats({ count: 0, vtxos: [] })).toBe(0);
    // Spent and explicitly unlocked entries are not collateral.
    expect(
      parseVerifiedLockedSats({
        count: 3,
        vtxos: [{ amount: 1000 }, { amount: 9000, spent: true }, { amount: 9000, locked: false }],
      }),
    ).toBe(1000);
    expect(() => parseVerifiedLockedSats({ count: 1 })).toThrow(/no vtxos array/);
    expect(() => parseVerifiedLockedSats({ count: 2, vtxos: [{ amount: 1000 }] })).toThrow(/count disagrees/);
    expect(() => parseVerifiedLockedSats({ vtxos: [{ amount: 1.5 }] })).toThrow(/integer amount/);
    expect(() => parseVerifiedLockedSats({ vtxos: [{ note: "?" }] })).toThrow(/integer amount/);
    expect(() => parseVerifiedLockedSats(null)).toThrow(/not an object/);
  });

  it("extracts the daemon chain id from nodeInfo shapes", () => {
    expect(parseDaemonChainId({ chain_id: "tachi-signet-1" })).toBe("tachi-signet-1");
    expect(parseDaemonChainId({ result: { node_info: { chainId: "tachi-regtest-1" } } })).toBe("tachi-regtest-1");
    expect(parseDaemonChainId({})).toBe("");
    expect(parseDaemonChainId(null)).toBe("");
  });
});

describe("configured oracle failure is a denial, not a downgrade", () => {
  beforeEach(() => {
    process.env.HAT_ORACLE_URL = "http://127.0.0.1:3109";
    process.env.HAT_ORACLE_AUTH_TOKEN = TOKEN;
  });

  const request = { vaultRef: "tb1pvault", positionId: "pos_1", network: "signet", debtUnits: 0, collateralSats: 5000 };

  it("throws instead of self-attesting when the oracle refuses", async () => {
    const fetchMock = vi.fn(
      async (_url: string, _init?: RequestInit) => new Response(JSON.stringify({ error: "no" }), { status: 503 }),
    );
    vi.stubGlobal("fetch", fetchMock);
    await expect(fetchLiveLoanHealthProof(request)).rejects.toBeInstanceOf(OracleUnavailableError);
    // Exactly one call: no fallback chain read, no derived proof.
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const init = fetchMock.mock.calls[0][1] as RequestInit;
    expect((init.headers as Record<string, string>).Authorization).toBe(`Bearer ${TOKEN}`);
  });

  it("throws instead of self-attesting when the oracle is unreachable", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        throw new Error("ECONNREFUSED");
      }),
    );
    await expect(fetchLiveLoanHealthProof(request)).rejects.toThrow(/refusing to self-attest/);
  });

  it("throws on an unsigned or unbound attestation", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(
        async () =>
          new Response(
            JSON.stringify({
              positionId: "pos_other",
              network: "signet",
              collateralRef: "tb1pvault",
              covenantVersion: "drawbound-v1",
              healthBps: 65000,
              observedAt: new Date().toISOString(),
              expiresAt: new Date(Date.now() + 60_000).toISOString(),
              verification: "VERIFIED",
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          ),
      ),
    );
    await expect(fetchLiveLoanHealthProof(request)).rejects.toBeInstanceOf(OracleUnavailableError);
  });

  it("returns the signed attestation when the oracle answers correctly", async () => {
    const oracleKey = toHex(randomBytes(32));
    const signed = buildSignedHealthAttestation(
      { vaultRef: "tb1pvault", positionId: "pos_1", network: "signet", debtUnits: 100, collateralSats: 5000 },
      { privateKeyHex: oracleKey },
    );
    vi.stubGlobal(
      "fetch",
      vi.fn(
        async () =>
          new Response(JSON.stringify(signed), { status: 200, headers: { "content-type": "application/json" } }),
      ),
    );
    const proof = await fetchLiveLoanHealthProof({ ...request, debtUnits: 100 });
    expect(proof.source).toBe("oracle");
    expect(proof.signature).toBe(signed.signature);
    expect(proof.healthBps).toBe(50000);
  });
});

describe("ownership binding identifier forms", () => {
  it("normalizes compressed and x-only keys and proves address derivation", () => {
    const operator = makeOperator();
    const compressed = normalizeOwnershipPublicKey(operator.pubHex);
    expect(compressed?.compressedHex).toBe(operator.pubHex);
    expect(compressed?.xOnlyHex).toBe(operator.pubHex.slice(2));
    const xOnly = normalizeOwnershipPublicKey(operator.pubHex.slice(2));
    expect(xOnly?.xOnlyHex).toBe(operator.pubHex.slice(2));
    expect(ownershipAddressMatchesPublicKey(operator.address, compressed!, "testnet")).toBe(true);
    expect(ownershipAddressMatchesPublicKey(operator.address, xOnly!, "testnet")).toBe(true);
    const other = makeOperator();
    expect(ownershipAddressMatchesPublicKey(operator.address, normalizeOwnershipPublicKey(other.pubHex)!, "testnet")).toBe(false);
    expect(normalizeOwnershipPublicKey(operator.address)).toBeNull();
    expect(normalizeOwnershipPublicKey("zz")).toBeNull();
  });

  it("keys the daemon lookup by user public key hex, never by address", async () => {
    const operator = makeOperator();
    const seen: string[] = [];
    const bound = await ownershipBoundToVault({
      vaultRef: "tb1pvault",
      ownershipAddress: operator.address,
      ownershipPublicKey: normalizeOwnershipPublicKey(operator.pubHex)!,
      daemonLookup: async (userPublicKeyHex) => {
        seen.push(userPublicKeyHex);
        return ["tb1pvault"];
      },
    });
    expect(bound).toBe(true);
    expect(seen).toEqual([operator.pubHex]);

    // Without a presented key there is no daemon lookup at all.
    let called = false;
    const unbound = await ownershipBoundToVault({
      vaultRef: "tb1pvault",
      ownershipAddress: operator.address,
      daemonLookup: async () => {
        called = true;
        return ["tb1pvault"];
      },
    });
    expect(unbound).toBe(false);
    expect(called).toBe(false);
  });
});

describe("strict ownership is checked after binding, not after signature", () => {
  beforeEach(() => {
    clearOwnershipChallenges();
    clearRateLimits();
    process.env.REQUIRE_OWNERSHIP_PROOF = "true";
  });

  async function connectWithProof(vaultRef: string, operator: ReturnType<typeof makeOperator>) {
    const issued = issueOwnershipChallenge(vaultRef);
    const signature = Bip322Signer.sign(operator.wif, operator.address, issued.challenge);
    const kp = generateSessionKeypair();
    const possession = issuePossessionChallenge(vaultRef, kp.publicKey);
    const res = await connectPost(
      new Request("http://localhost/api/wallet/connect", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          vaultRef,
          sessionPublicKey: kp.publicKey,
          possessionNonce: possession.nonce,
          possessionSignature: signCanonical(possession.challenge, kp.privateKey),
          ownershipNonce: issued.nonce,
          ownershipAddress: operator.address,
          ownershipPublicKey: operator.pubHex,
          ownershipSignature: signature,
        }),
      }),
    );
    return { status: res.status, json: (await res.json()) as Record<string, unknown> };
  }

  it("refuses a valid signature from a key unbound to the vault", async () => {
    const vault = makeOperator();
    const unrelated = makeOperator();
    const res = await connectWithProof(vault.address, unrelated);
    expect(res.status).toBe(403);
    expect(JSON.stringify(res.json)).toMatch(/bound to this vault/);
  });

  it("accepts the same proof once the operator binding names it", async () => {
    const vault = makeOperator();
    const owner = makeOperator();
    process.env.VAULT_OWNERSHIP_BINDINGS = `${vault.address}=${owner.address}`;
    const res = await connectWithProof(vault.address, owner);
    expect(res.status).toBe(200);
    expect(res.json.ownershipVerified).toBe(true);
  });
});

describe("dependency and CI guards", () => {
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
  const read = (relative: string) => readFileSync(path.join(root, relative), "utf8");

  it("keeps patched dependency floors and the aggregator out of prod deps", () => {
    const pkg = JSON.parse(read("package.json")) as {
      dependencies: Record<string, string>;
      devDependencies: Record<string, string>;
    };
    const next = pkg.dependencies.next.split(".").map(Number);
    expect(next[0] > 16 || (next[0] === 16 && (next[1] > 4 || (next[1] === 4 && next[2] >= 1)))).toBe(true);
    expect(pkg.dependencies["bitcoinjs-lib"]).toBe("7.0.5");
    expect(pkg.dependencies["@tachibtc/taurus-wallet-aggregator"]).toBeUndefined();
    expect(pkg.devDependencies["@tachibtc/taurus-wallet-aggregator"]).toBeDefined();
    const workspace = read("pnpm-workspace.yaml");
    expect(workspace).toMatch(/bitcoinjs-lib: 7\.0\.5/);
    expect(workspace).toMatch(/axios: 1\.22\.0/);
  });

  it("runs a blocking dependency audit and an unmasked mobile audit in CI", () => {
    const ci = read(".github/workflows/ci.yml");
    expect(ci).toMatch(/dependency-audit:/);
    expect(ci).toMatch(/pnpm audit --prod/);
    const mobile = ci.slice(ci.indexOf("mobile-audit:"));
    expect(mobile).not.toMatch(/continue-on-error: true/);
    const dependabot = read(".github/dependabot.yml");
    expect(dependabot).toMatch(/package-ecosystem: npm/);
    expect(dependabot).toMatch(/package-ecosystem: github-actions/);
  });
});
