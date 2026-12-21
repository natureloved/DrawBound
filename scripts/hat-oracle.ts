/**
 * Reference HAT/RIP oracle — a standalone signing service for strict proof mode.
 *
 * DrawBound (PROOF_RELAY_PUBLIC_KEYS set, HAT_ORACLE_URL pointing here) will
 * request attestations from this service; the oracle computes the debt-aware
 * health ratio from a REAL locked-VTXO read and signs the digest with its own
 * BIP-340 key. The private key lives only in this process.
 *
 * This is a signing oracle, so it is authenticated and loopback-bound by
 * default. It refuses to start without HAT_ORACLE_AUTH_TOKEN, refuses
 * attestation requests without that bearer token, refuses caller-supplied
 * (modeled) collateral, and refuses to sign when the daemon read fails, the
 * daemon names a different chain, or the vault holds no verified locked
 * sats. There is no offline fallback: unverified collateral is never signed.
 *
 * Run:  ORACLE_PRIVATE_KEY=$(openssl rand -hex 32) \
 *       HAT_ORACLE_AUTH_TOKEN=$(openssl rand -hex 32) pnpm oracle
 * Env:  ORACLE_PRIVATE_KEY   (required, 32-byte hex)
 *       HAT_ORACLE_AUTH_TOKEN (required, 32+ chars; same value in DrawBound)
 *       HAT_ORACLE_HOST      (default 127.0.0.1; non-loopback needs a TLS
 *                             reverse proxy in front — the token is a bearer
 *                             secret and must not cross a network in clear)
 *       HAT_ORACLE_PORT      (default 3109)
 *       TACHI_NETWORK        signet | regtest (default signet)
 *       TACHI_BASE_URL       daemon override
 *       TACHI_EXPECTED_CHAIN_ID  chain id the daemon must advertise
 *
 * API:  GET  /health -> { ok, oraclePubkey, network }
 *       POST /v1/attestations/health
 *         Authorization: Bearer <HAT_ORACLE_AUTH_TOKEN>
 *         { vaultRef, positionId, debtUnits?, network? }
 *         -> signed LoanHealthProof (verification VERIFIED, source oracle)
 *         collateralSats in the body is refused: collateral is read, not told.
 *         debtUnits is caller-asserted (debt is DrawBound server state the
 *         oracle cannot independently verify); the signed proof labels it
 *         debtBasis "caller-asserted" and binds it into the digest, and the
 *         app rejects proofs whose asserted debt differs from the position
 *         debt it asked about.
 */
import { createServer } from "node:http";
import {
  buildSignedHealthAttestation,
  isOracleRequestAuthorized,
  oraclePublicKey,
  parseDaemonChainId,
  parseVerifiedLockedSats,
} from "../src/lib/proofs/oracle-service";
import { env } from "../src/lib/config/env";

const HOST = process.env.HAT_ORACLE_HOST?.trim() || "127.0.0.1";
const PORT = Number(process.env.HAT_ORACLE_PORT || 3109);
const NETWORK = env.network();
const DAEMON_BASE = (process.env.TACHI_BASE_URL || `https://rpc-${NETWORK}.tachibtc.com`).replace(/\/$/, "");
const EXPECTED_CHAIN_ID =
  process.env.TACHI_EXPECTED_CHAIN_ID?.trim() ||
  (NETWORK === "signet" ? "tachi-signet-1" : NETWORK === "regtest" ? "tachi-regtest-1" : "");

const privateKey = process.env.ORACLE_PRIVATE_KEY?.trim();
if (!privateKey || !/^[0-9a-fA-F]{64}$/.test(privateKey.replace(/^0x/, ""))) {
  console.error("ORACLE_PRIVATE_KEY must be set to a 32-byte hex key (openssl rand -hex 32)");
  process.exit(1);
}

const authToken = process.env.HAT_ORACLE_AUTH_TOKEN?.trim();
if (!authToken || authToken.length < 32) {
  console.error(
    "HAT_ORACLE_AUTH_TOKEN must be set to 32+ characters (openssl rand -hex 32). " +
      "Refusing to run an unauthenticated signing oracle.",
  );
  process.exit(1);
}

if (!Number.isInteger(PORT) || PORT < 1 || PORT > 65535) {
  console.error("HAT_ORACLE_PORT must be a valid TCP port");
  process.exit(1);
}

const LOOPBACK_HOSTS = new Set(["127.0.0.1", "::1", "localhost"]);
if (!LOOPBACK_HOSTS.has(HOST)) {
  console.warn(
    `[oracle] WARNING: binding non-loopback host ${HOST}. The bearer token must only ` +
      "cross a network behind TLS (reverse proxy) or a private tunnel.",
  );
}

function daemonIsLoopback(): boolean {
  try {
    return LOOPBACK_HOSTS.has(new URL(DAEMON_BASE).hostname);
  } catch {
    return false;
  }
}

let chainAttestedUntil = 0;

/**
 * The daemon must name the chain this oracle signs for. A daemon on another
 * network returns locked VTXOs for a different ledger; signing those numbers
 * as signet health is a forgery with extra steps. Loopback daemons are the
 * one exception, mirroring the live read path: the operator runs that daemon.
 */
async function attestDaemonChain(): Promise<void> {
  if (daemonIsLoopback()) return;
  if (!EXPECTED_CHAIN_ID) {
    throw new Error(`no expected chain id for network ${NETWORK}; set TACHI_EXPECTED_CHAIN_ID`);
  }
  if (Date.now() < chainAttestedUntil) return;
  const response = await fetch(`${DAEMON_BASE}/tachi_nodeInfo`, {
    signal: AbortSignal.timeout(15_000),
  });
  if (!response.ok) throw new Error(`daemon nodeInfo returned HTTP ${response.status}`);
  const chainId = parseDaemonChainId(await response.json());
  if (!chainId) throw new Error("daemon did not advertise a chain id; refusing to sign its reads");
  if (chainId.toLowerCase() !== EXPECTED_CHAIN_ID.toLowerCase()) {
    throw new Error(`daemon chain ${chainId} does not match expected ${EXPECTED_CHAIN_ID}; refusing to sign`);
  }
  chainAttestedUntil = Date.now() + 60_000;
}

async function readVerifiedLockedSats(vaultRef: string): Promise<number> {
  await attestDaemonChain();
  const response = await fetch(`${DAEMON_BASE}/tachi_vtxoLocked?vault=${encodeURIComponent(vaultRef)}`, {
    signal: AbortSignal.timeout(15_000),
  });
  if (!response.ok) throw new Error(`daemon locked-VTXO read returned HTTP ${response.status}`);
  return parseVerifiedLockedSats(await response.json());
}

function json(res: import("node:http").ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store" });
  res.end(JSON.stringify(body));
}

const MAX_BODY_BYTES = 16_384;

const server = createServer((req, res) => {
  const url = new URL(req.url ?? "/", `http://127.0.0.1:${PORT}`);
  if (req.method === "GET" && url.pathname === "/health") {
    json(res, 200, { ok: true, oraclePubkey: oraclePublicKey(privateKey), network: NETWORK });
    return;
  }
  if (req.method === "POST" && url.pathname === "/v1/attestations/health") {
    if (!isOracleRequestAuthorized(req.headers.authorization, authToken)) {
      json(res, 401, { error: "unauthorized: valid HAT_ORACLE_AUTH_TOKEN bearer token required" });
      return;
    }
    let raw = "";
    let oversized = false;
    req.on("data", (chunk: Buffer) => {
      raw += chunk.toString("utf8");
      if (raw.length > MAX_BODY_BYTES) oversized = true;
    });
    req.on("end", async () => {
      try {
        if (oversized) {
          json(res, 413, { error: "request body too large" });
          return;
        }
        const body = JSON.parse(raw || "{}") as {
          vaultRef?: string;
          positionId?: string;
          debtUnits?: number;
          collateralSats?: number;
          network?: string;
        };
        if (!body.vaultRef || !body.positionId) {
          json(res, 400, { error: "vaultRef and positionId are required" });
          return;
        }
        if (body.collateralSats !== undefined) {
          json(res, 400, {
            error: "collateralSats is refused: collateral is read from the daemon, never supplied by the caller",
          });
          return;
        }
        if (body.network !== undefined && body.network !== NETWORK) {
          json(res, 400, { error: `oracle signs for ${NETWORK} only, not ${body.network}` });
          return;
        }
        const debtUnits = body.debtUnits ?? 0;
        if (!Number.isInteger(debtUnits) || debtUnits < 0) {
          json(res, 400, { error: "debtUnits must be a non-negative integer" });
          return;
        }
        let collateralSats: number;
        try {
          collateralSats = await readVerifiedLockedSats(body.vaultRef);
        } catch (error) {
          json(res, 503, {
            error: `verified collateral read failed; refusing to sign modeled collateral: ${
              error instanceof Error ? error.message : "daemon read failed"
            }`,
          });
          return;
        }
        if (collateralSats <= 0) {
          json(res, 409, { error: "vault holds no verified locked sats; refusing to sign health for empty collateral" });
          return;
        }
        const proof = buildSignedHealthAttestation(
          {
            vaultRef: body.vaultRef,
            positionId: body.positionId,
            network: NETWORK,
            debtUnits,
            collateralSats,
          },
          { privateKeyHex: privateKey },
        );
        json(res, 200, proof);
      } catch (error) {
        json(res, 500, { error: error instanceof Error ? error.message : "attestation failed" });
      }
    });
    return;
  }
  json(res, 404, { error: "not found" });
});

server.listen(PORT, HOST, () => {
  console.log(`Reference HAT oracle listening on http://${HOST}:${PORT}`);
  console.log(`  oracle pubkey: ${oraclePublicKey(privateKey)}`);
  console.log(`  network: ${NETWORK} (daemon ${DAEMON_BASE})`);
  console.log(
    "Point DrawBound at it with: HAT_ORACLE_URL=http://127.0.0.1:" +
      PORT +
      " HAT_ORACLE_AUTH_TOKEN=<same token> PROOF_RELAY_PUBLIC_KEYS=<pubkey>",
  );
});
