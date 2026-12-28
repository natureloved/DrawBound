# DrawBound

Live site: [https://drawbound.onrender.com](https://drawbound.onrender.com) (live on Tachi signet). Vault Terminal: [https://drawbound.onrender.com/vault](https://drawbound.onrender.com/vault).

DrawBound is a showcase for **Tachi OP_FREEDOM Bounty #5 (STRC — self-custodial, institutional-grade Bitcoin-backed digital credit)**. BTC locked in a TAURUS vault backs issued **dbSTRC** credit units on the DrawBound ledger. dbSTRC is a BTC-denominated ledger unit (`CREDIT_UNIT_SATS`, default 10 sats), not an on-chain token and not a wrapped asset.

End-to-end flow: deposit BTC → issue dbSTRC credit → accrue fixed-rate interest and track the repayment schedule → repay (partial or full) or handle default / TAURUS timelock recourse → unlock collateral.

Honest status (2026-12-23): the public deployment at [https://drawbound.onrender.com](https://drawbound.onrender.com) runs in **live mode** on Tachi signet. It is a single Render Docker web service, built from `main` and auto-deployed on each push. No persistent disk is attached, so SQLite data under `/app/.data` is lost on redeploy or restart. On the free plan the service also sleeps when idle, so a first visit can be slow. The HAT oracle is embedded in the same container (`ENABLE_EMBEDDED_ORACLE=true`), and `ALLOW_ANY_SIGNET_VAULT=true` lets any valid signet P2TR vault connect. See "Going live" in [docs/deployment.md](docs/deployment.md) for blockers B1-B7. Live signet draws, a collateral lock, and one live repay are recorded in [docs/tachi-integration.md](docs/tachi-integration.md). Those writes were **operator-signed from the command line**. The Vault Terminal can sign with the TAURUS Vault extension. Taurus Vault 1.5.0 refuses self-transfers, so a live draw still needs a signed txHex pasted in the Advanced box when the extension refuses it. The draw leg is a **borrower self-transfer** (no lender funds move). The recorded repay on 2026-12-21 paid the distinct lender key: [repay `2BBDAEAD…`](https://signet.tachibtcscan.com/tx/2BBDAEAD4E34D98581845E2C126B497332AD05605BA1C2FF835B6F92C63537F7). **No live unlock has been recorded.** The Tachi daemon rejects spending a locked VTXO with code 13 (`vtxo is locked for vault`). Signet only. Do not point this at mainnet.

## Quickstart

```bash
corepack pnpm install
corepack pnpm dev          # http://localhost:3000 — fixture mode on signet
```

The app is two pages:

| Route | What it is |
|---|---|
| `/` | Landing page — what the protocol claims, with links into the terminal |
| `/vault` | **Vault Terminal** — connect, issue dbSTRC, track interest/schedule/reserves, repay, default/timelock, unlock |

Every flow described below happens in `/vault`.

Verify everything:

```bash
corepack pnpm typecheck    # tsc --noEmit
corepack pnpm lint         # eslint (flat config)
corepack pnpm test         # unit + integration tests (vitest)
corepack pnpm audit:deps   # blocking dependency audit, prod tree (CI runs prod + full)
corepack pnpm build        # production build
corepack pnpm smoke        # HTTP end-to-end run against SMOKE_BASE (default http://127.0.0.1:3107)
```

## How a session works

1. **Connect** — the browser generates an ephemeral Schnorr keypair (`@noble/curves`, BIP-340). The private key never leaves the device; the public key is registered with `POST /api/wallet/connect` together with the vault ref and a possession proof: a signature over the single-use challenge from `POST /api/wallet/challenge`, so a public key alone can never be registered by someone else. The server reads the vault's real locked VTXOs from the Tachi signet daemon, creates (or **restores**, if previously connected) the position, and returns a session token.
2. **Act** — every draw/repay/unlock signs the canonical message

   ```
   DrawBound:v1:<positionId>:<vaultRef>:<action>:<amount>:<nonce>
   ```

   with the session key and presents the session token (`x-drawbound-session` header) plus the signature. The server verifies the signature, checks the nonce against position state (stale/replayed requests get `409`), evaluates the covenant, and records an independently hashed receipt.
3. **Replay safety** — the idempotency fingerprint is `positionId:action:amount:nonce`. A retried signed request returns the original receipt without re-executing; after success the nonce advances, so old signatures are permanently stale.

Honest scope of session auth: it authenticates the browser session that connected a vault — it does **not** by itself prove on-chain vault ownership. Ownership is enforced at the chain level in live mode, where the credit transition must be a real Taurus-signed transaction for that vault; an explicit BIP-322 **ownership proof** can additionally prove key control at connect time.

### Vault ownership proof (BIP-322, optional)

Connecting can prove control of the vault's user key:

1. Request a single-use challenge: `POST /api/wallet/challenge {vaultRef}` (or the **Request Challenge** button in the terminal).
2. Sign it with the vault user key (BIP-322 simple signature) and note the key's key-path P2TR **ownership address**.
3. Connect with `ownershipNonce`, `ownershipAddress`, `ownershipSignature`, and `ownershipPublicKey` (compressed or x-only hex of the same key). The server consumes the challenge (single-use; wrong-ref attempts don't burn it), verifies strictly — no loose BIP-137 — and proves the public key derives the ownership address. The key is required for the daemon binding lookup because the daemon indexes vaults by user key hex (`/tachi_listVaults?user=<pubkey>`), never by address.

Sessions carry `ownershipVerified: true` only when the proof is **bound** to the vault by `VAULT_OWNERSHIP_BINDINGS`, a pinned position record, or (live mode) the daemon vault record naming that key as `user_key`. With `REQUIRE_OWNERSHIP_PROOF=true`, connecting a P2TR vault address without a bound proof is refused — a valid signature from an unrelated key does not satisfy strict mode.

## Operator tooling

```bash
pnpm exec tsx scripts/operator-live.mts derive                  # vault P2TR + ownership address from your key (live signet quorum)
pnpm exec tsx scripts/operator-live.mts export-key              # mnemonic -> OPERATOR_PRIVATE_KEY (hex + WIF) for the step below
pnpm exec tsx scripts/operator-live.mts register <txid> [vout]  # register confirmed L1 funding UTXO on Tachi ledger (TxVaultOpen)
pnpm exec tsx scripts/operator-live.mts ownership <vaultRef>    # challenge -> signed connect body
pnpm exec tsx scripts/operator-live.mts status <vaultRef>       # locked-VTXO read
pnpm exec tsx scripts/operator-live.mts fund-help               # funding + live-write procedure
corepack pnpm live:onboard                     # sequenced driver: derive -> fund -> register -> check -> build (stops before the write)
corepack pnpm live:check                       # read-only preflight: every gate + a daemon probe (exit 1 when blocked)
corepack pnpm live:build -- <fundingTxid> <amountSats>   # build/verify a signed transition hex, never broadcast it
```

`derive` takes a mnemonic but `ownership` needs a 32-byte hex key, and the wallet
aggregator never exposes private keys — `export-key` is the bridge. Confirm its
`ownershipAddress` matches the one `derive` printed before connecting.

Reference oracle for strict proof mode (holds the signing key; DrawBound only ever sees the public key). It is an authenticated signing service: loopback-bound by default (`HAT_ORACLE_HOST`), bearer-token required on every attestation, and it signs only collateral it verified from a daemon locked-VTXO read on the expected chain — caller-supplied or modeled collateral is refused, and a failed read is a refusal, not a fallback. Once `HAT_ORACLE_URL` is configured, an oracle failure denies the gate; DrawBound never downgrades to self-attestation.

```bash
ORACLE_PRIVATE_KEY=$(openssl rand -hex 32) HAT_ORACLE_AUTH_TOKEN=$(openssl rand -hex 32) pnpm oracle
# then, with the SAME token: HAT_ORACLE_URL=http://127.0.0.1:3109 HAT_ORACLE_AUTH_TOKEN=<token> PROOF_RELAY_PUBLIC_KEYS=<oraclePubkey> corepack pnpm dev
```

## Modes

| Mode | Reads | Writes | Purpose |
|---|---|---|---|
| `FIXTURE` (default) | live signet reads (best-effort) | deterministic fixture transitions | rehearsal, demos, CI |
| `LIVE` | real locked-VTXO state, fail closed on a failed read | broadcasts operator-supplied signed `txHex`, then waits for daemon commit | funded signet/regtest validation |

`NATIVE` and `RELAY` remain reserved integration boundaries for verified official Tachi APIs; `RECORDED` (replay of a live trace) is not implemented.

### Live mode (writes are real and multiply gated)

```bash
LIVE_TACHI_ENABLED=true
KILL_SWITCH=false                # live writes are refused while the kill switch is engaged
TACHI_VAULT_REF=tb1p<your-funded-signet-taurus-vault>
ALLOWED_VAULT_REFS=tb1p<your-funded-signet-taurus-vault>
corepack pnpm live:check          # read-only; prints exactly what still blocks a broadcast
corepack pnpm dev
```

Safety gates — all fail closed:

- **Testnet only**: `TACHI_NETWORK` must be `signet`/`regtest`; mainnet is refused unless `ALLOW_MAINNET=true` + `LIVE_TACHI_ENABLED=true` + kill switch off.
- **Kill switch**: `KILL_SWITCH=true` (the default) blocks every live broadcast.
- **Vault allowlist**: only `ALLOWED_VAULT_REFS` entries can connect/read/transition in live mode.
- **Real transactions only**: the live adapter rejects the synthetic demo payload (tagged with the `dbdemo01` magic prefix) and any hex that is not a plausibly-sized serialized transaction. A live draw/repay/unlock without a real Taurus-signed `txHex` (paste it in the terminal's Advanced box) returns a `DENY` receipt.
- **Right chain, verified**: before any live decision the daemon must answer `/tachi_nodeInfo` with the chain id for `TACHI_NETWORK` (`tachi-signet-1` / `tachi-regtest-1`); a daemon that advertises nothing is refused, and only loopback hosts are exempt. Attestations are cached for `LIVE_ATTESTATION_TTL_MS`. `TACHI_VAULT_REF` / `ALLOWED_VAULT_REFS` must decode as bech32m witness-v1 addresses with the network's prefix — the same decoder backs the ownership-proof address check, so `tb1p…` garbage can't pass as "a taproot address".
- **No modeled collateral in live mode**: with `LIVE_REQUIRE_CHAIN_READ=true` (default) a failed or truncated locked-VTXO read refuses the transition instead of substituting fixture collateral.
- **Pre-broadcast decode + fee ceiling**: the hex is sent to `/tachi_txDecode` first; it must decode, must not exceed `LIVE_MAX_FEE_SATS`, and its outputs must cover the obligation this transition commits (`amount × CREDIT_UNIT_SATS`). `/tachi_txValidate` is deliberately not used — current daemons reject transactions they themselves committed, so its verdict is not evidence.
- **Commit is confirmed, not assumed**: after `POST /tachi_txBroadcastSync` (where `result.code != 0` means mempool rejection), the adapter polls `/tachi_tx?hash=` until `state == "committed"`. Only then is the ledger moved; a timeout leaves the position untouched and journals the pending tx hash.
- **Exposure cap applies to live too**: `MAX_TEST_SATS` bounds the obligation a live transition may commit, and it is enforced rather than bypassed by the real transaction.
- **Signed proofs (optional strict mode)**: set `PROOF_RELAY_PUBLIC_KEYS` to require every health proof to carry a valid BIP-340 signature from an allowlisted oracle key; unsigned server-derived attestations are then rejected. Configure `HAT_ORACLE_URL` to fetch such attestations.
- **Admin gate**: `POST /api/reset` requires `x-admin-token` matching `ADMIN_TOKEN`; with `ADMIN_TOKEN` unset the route is refused in every mode (fail closed), except when `ALLOW_INSECURE_RESET=true` is set for a local demo.

### Health attestations

- `source: "oracle"` — signed attestation from `HAT_ORACLE_URL` (when configured).
- `source: "derived"` — server-computed from real chain state: `healthBps = collateralSats / (debtUnits × CREDIT_UNIT_SATS) × 10000`, capped at 650%. Derived proofs are debt-aware: drawing reduces health, and the gate re-derives at decision time (no stale snapshots).
- `source: "fixture"` — deterministic rehearsal artifacts (healthy/unhealthy/stale/invalid), labeled as such, with no claim of proof security.

The draw gate (`evaluateDraw`) fails closed on: staleness, position/vault/network/covenant binding, minimum health, credit limit, draw caps, and nonce mismatch.

## API surface

All state-changing routes are rate-limited per session and per client IP and require a session.

| Route | Method | Auth | Purpose |
|---|---|---|---|
| `/api/wallet/challenge` | POST | — | issue single-use BIP-322 ownership and session-key possession challenges |
| `/api/wallet/connect` | POST | possession proof | register session pubkey (+ optional ownership proof), create/restore position |
| `/api/wallet/disconnect` | POST | session | revoke session |
| `/api/draw` · `/api/repay` · `/api/unlock` | POST | session + signature | covenant-gated transitions |
| `/api/proofs` | POST | session | refresh the position's health attestation |
| `/api/positions` | GET / POST | — / admin(live) | session-scoped position, public list; seed a fixture position |
| `/api/receipts` | GET | — | decision audit trail (session-scoped by default) |
| `/api/reset` | POST | admin | destructive demo reset |
| `/api/tachi/diagnostics` | GET | admin (full) | redacted status publicly; full snapshot, `?vault=`, and `?probe=1` require `x-admin-token` |
| `/api/health` | GET | — | liveness, mode, policy, counts, and the config-only live-gate summary |

A LIVE denial may also carry `pendingTxHash` + `reconcile: true`: the daemon accepted the
broadcast but had not reported it committed. The position stays untouched (frozen), the
refusal is journaled against that nonce, and retrying the signed request replays the
journal instead of broadcasting twice — reconcile with `scripts/operator-live.mts status`.

## Storage & deployment

Two interchangeable backends behind one `StorageBackend` interface, chosen with `DB_BACKEND`:

- `json` — atomic serialized JSON-file writes at `DATA_DIR/drawbound.json` for local fixture rehearsal; single instance, fails closed on corruption or write errors, and live mode refuses it at boot.
- `sqlite` (durable default: pinned in the Docker image and `fly.toml`, and selected automatically when `DATA_DIR` is declared in production or live mode is armed) — Node 24's built-in `node:sqlite` (zero dependencies), WAL journal, transactional, indexed receipts; auto-imports an existing JSON store on first open and archives it. A corrupt store fails closed on either backend and is never seeded over.

All writes are awaited before a decision is returned, write errors surface as failures rather than successful decisions, and every live broadcast is preceded by a durable write-ahead journal entry plus an atomic seen-transaction claim: a crash between broadcast and local commit freezes the position for reconciliation on the next load instead of allowing a second broadcast. The public Render deployment is ephemeral: no persistent disk is attached, so SQLite under `/app/.data` is lost on redeploy or restart. On the free plan the service also sleeps when idle. Positions, receipts, the write-ahead journal and seen-transaction claims can vanish. Run the Docker image or Fly with a volume (and `DB_BACKEND=sqlite`) for a durable demo. See [docs/deployment.md](docs/deployment.md) for Docker, CI, environment reference, and the production hardening checklist; [docs/credit-economics.md](docs/credit-economics.md) records the credit-model decisions (dbSTRC units, fixed APR/term, interest accrual, default and TAURUS timelock recourse).

### Render (single container)

The public site is [https://drawbound.onrender.com](https://drawbound.onrender.com), with the Vault Terminal at [https://drawbound.onrender.com/vault](https://drawbound.onrender.com/vault). `render.yaml` describes one Render Docker web service, built from `main` and auto-deployed on each push. The committed blueprint still names the free plan; the wording here is written so it stays true if the service later moves to a paid plan that still has no persistent disk. `ENABLE_EMBEDDED_ORACLE=true` makes `scripts/start-container.mjs` start the compiled oracle on `127.0.0.1:3109`, wait for `/health`, then start Next.js on Render's dynamic `PORT`. Docker Compose and Fly stay on the default path (`ENABLE_EMBEDDED_ORACLE` unset): Compose still runs the oracle as its own service, and Fly still runs the app against a mounted volume.

The running public service is in live mode on Tachi signet, with the embedded HAT oracle and `ALLOW_ANY_SIGNET_VAULT=true`. The committed `render.yaml` still pins fixture defaults, the kill switch on, and `ALLOW_ANY_SIGNET_VAULT=false`; the live dashboard environment is what currently arms live writes. Render generates `SESSION_SECRET`, `ADMIN_TOKEN`, and `HAT_ORACLE_AUTH_TOKEN` (44-character base64 values; `env.ts` requires 32+). No persistent disk is attached, so SQLite at `/app/.data` is ephemeral and a redeploy or restart wipes positions, receipts, the write-ahead journal and seen-tx claims. On the free plan the service also sleeps when idle, so a first visit can be slow. This host is not durable storage. Live writes against state that can vanish can strand debt records, so lasting live state still belongs on a durable-volume host (Fly, Railway, or Compose) per the going-live checklist in [docs/deployment.md](docs/deployment.md). Dashboard secrets (`ORACLE_PRIVATE_KEY`, `PROOF_RELAY_PUBLIC_KEYS`, `LENDER_XONLY_PUBKEY`, `TACHI_VAULT_REF`, `ALLOWED_VAULT_REFS`) stay in the Render dashboard and are never committed.

## Documentation

- [docs/deployment.md](docs/deployment.md) — configuration, Docker, CI, production checklist
- [docs/security-review.md](docs/security-review.md) — security findings from review and how each was fixed
- [docs/credit-economics.md](docs/credit-economics.md) — credit model decisions and open product questions
- [docs/tachi-integration.md](docs/tachi-integration.md) — SDK/Taurus integration record and live-write procedure
- [docs/threat-model.md](docs/threat-model.md) — trust assumptions and what the gates do (and do not) prove
- [docs/demo-script.md](docs/demo-script.md) — short demo flow
- [docs/spikes-2026-12-20.md](docs/spikes-2026-12-20.md) — browser-signing, locked-unlock and EVM feasibility spikes (read-only, no broadcast)

The TypeScript SDK (`@tachibtc/tachi-sdk-ts@0.2.1`) and Taurus packages (`@tachibtc/taurus-vault-core@0.3.4`, `@tachibtc/taurus-wallet-aggregator@0.4.5`) are pinned from public npm. Read-only inventory spikes: `corepack pnpm spike:tachi` / `spike:taurus`. Mainnet writes are disabled by default; never commit keys.
