# Deployment Guide

DrawBound ships as a single-instance Next.js application (standalone output) with a sqlite store on a mounted volume (JSON is a local-rehearsal backend only; live mode refuses it). This guide covers configuration, container deployment, CI, and the production hardening path.

## Requirements

- Node.js 20.9+ (developed on 24; `engines` in package.json; WebCrypto and `fetch` are used at runtime)
- pnpm via corepack (`corepack enable`)
- Outbound HTTPS to the Tachi daemon (`rpc-signet.tachibtc.com` by default) for live reads

## Environment reference

Every variable is validated at boot (`src/lib/config/env.ts`); a malformed value crashes startup with a readable error instead of misbehaving at request time. See `.env.example` for the canonical annotated list.

| Variable | Default | Notes |
|---|---|---|
| `APP_MODE` / `PROOF_MODE` | `fixture` | `PROOF_MODE=live` also enables live writes |
| `LIVE_TACHI_ENABLED` | `false` | master switch for the live adapter |
| `KILL_SWITCH` | `true` | while `true`, ALL live broadcasts are refused |
| `ALLOW_MAINNET` | `false` | mainnet needs this + live enabled + kill switch off |
| `TACHI_NETWORK` | `signet` | `signet` / `regtest` / `mainnet` |
| `TACHI_BASE_URL` | per-network | override daemon URL |
| `TACHI_VAULT_REF` | — | operator's funded vault (live mode) |
| `ALLOWED_VAULT_REFS` | — | comma-separated; enforced on connect/reads/writes in live mode unless `ALLOW_ANY_SIGNET_VAULT=true` |
| `ALLOW_ANY_SIGNET_VAULT` | `false` | opt-in on signet/regtest: any valid network P2TR vault may connect and transact. Boot refuses this on mainnet. `TACHI_VAULT_REF` stays required so the default preset vault is always configured. Other live gates (`checkVaultRef`, `MAX_TEST_SATS`, oracle proofs, lender key, kill switch, ownership) still apply. |
| `TACHI_EXPECTED_CHAIN_ID` | per-network | chain id the daemon must advertise (`tachi-signet-1` / `tachi-regtest-1`) |
| `LIVE_REQUIRE_CHAIN_ATTESTATION` | `true` | refuse live work when the daemon does not name the expected chain (loopback excepted) |
| `LIVE_REQUIRE_CHAIN_READ` | `true` | a failed/truncated locked-VTXO read denies instead of using modeled collateral |
| `LIVE_ATTESTATION_TTL_MS` | `60000` | how long a successful chain attestation is reused |
| `LIVE_REQUEST_TIMEOUT_MS` | `20000` | per-request daemon timeout |
| `LIVE_CONFIRM_TIMEOUT_MS` | `45000` | how long a broadcast is waited on before it is reported pending (tx hash journaled) |
| `LIVE_POLL_INTERVAL_MS` | `1500` | commit-poll cadence |
| `LIVE_MAX_FEE_SATS` | `5000` | a transaction whose decoded fee exceeds this is refused before broadcast |
| `HAT_ORACLE_URL` | — | external signed-attestation oracle (reference impl: `pnpm oracle`, loopback-bound by default); once set, oracle failure denies the gate, never downgrades to self-attestation |
| `HAT_ORACLE_AUTH_TOKEN` | — | shared bearer token for oracle requests; required (32+ chars) whenever `HAT_ORACLE_URL` is set, same value in the oracle process |
| `PROOF_RELAY_PUBLIC_KEYS` | — | x-only hex, comma-separated; non-empty = STRICT signed-proof mode (enforced on connect refresh AND every draw) |
| `REQUIRE_OWNERSHIP_PROOF` | `false` | refuse connecting P2TR vaults without a BIP-322 ownership proof bound to the vault (env binding, pinned record, or daemon record via `ownershipPublicKey`) |
| `MIN_HEALTH_BPS` | `12500` | covenant minimum (125%) |
| `DEFAULT_INTEREST_RATE_BPS` | `800` | operator-set fixed APR for every new loan; borrower-supplied rate/term/schedule/preset fields are ignored |
| `DEFAULT_TERM_DAYS` | `90` | operator-set maturity horizon for new loans |
| `DEFAULT_SCHEDULE_KIND` | `BULLET` | operator-set repayment schedule for new loans (`BULLET` or `INSTALLMENT`) |
| `LIQUIDATION_HEALTH_BPS` | `11000` | default/liquidation health trigger |
| `LIQUIDATION_PENALTY_BPS` | `500` | default penalty on outstanding principal |
| `TAURUS_CSV_BLOCKS` | `1008` | displayed TAURUS unilateral-exit CSV window |
| `CREDIT_UNIT_SATS` | `10` | collateral sats per credit unit |
| `LENDER_XONLY_PUBKEY` | — | lender/treasury x-only key that must receive live REPAY principal; unset means live repayment fails closed (repay-to-self cannot extinguish debt) |
| `MAX_TEST_SATS` | `5000` | collateral cap for seeded positions, and the ceiling on the obligation a live transition may commit |
| `MAX_DRAWS_PER_POSITION` | `3` | 0 disables the cap |
| `PROOF_MAX_AGE_SECONDS` | `300` | derived-attestation freshness window |
| `SESSION_TTL_MINUTES` | `720` | browser session lifetime |
| `ADMIN_TOKEN` | — | required for `/api/reset`; generate with `openssl rand -hex 32` |
| `RATE_LIMIT_MAX` / `RATE_LIMIT_WINDOW_MS` | `60` / `60000` | per-IP API budget |
| `DB_BACKEND` | `sqlite` when durable | `sqlite` (node:sqlite, durable, transactional; auto-imports an existing JSON store on first open) or `json` (single file, local fixture rehearsal; live mode refuses it). Unset defaults to sqlite when `DATA_DIR` is declared in production or live mode is armed; the Docker image and fly.toml pin sqlite |
| `DATA_DIR` | `.data` | store location (`drawbound.json` / `drawbound.db`); mount a volume |
| `DEBUG_TACHI` | — | `true` logs redacted broadcast attempts |

## Docker

```bash
docker build -t drawbound .
docker run --rm -p 3000:3000 \
  -v drawbound-data:/app/.data \
  -e KILL_SWITCH=true \
  -e ADMIN_TOKEN=$(openssl rand -hex 32) \
  drawbound
```

The image uses the Next.js standalone output and runs as a non-root user. `DATA_DIR` defaults to `/app/.data`; persist it or state resets on container recreation. Liveness/readiness: `GET /api/health`. The same image also ships the compiled HAT oracle (`node dist-oracle/scripts/hat-oracle.js`).

### App + oracle together (live signet)

Use Compose so SQLite sits on a volume and the oracle is reachable on the private network:

Compose secrets have no defaults and compose refuses to start without them. Generate each independently and supply them via the shell or a local uncommitted `.env` file (never commit real values):

```bash
export SESSION_SECRET=$(openssl rand -hex 32)
export ADMIN_TOKEN=$(openssl rand -hex 32)
export HAT_ORACLE_AUTH_TOKEN=$(openssl rand -hex 32)
export ORACLE_PRIVATE_KEY=$(openssl rand -hex 32)
docker compose up --build
```

`docker-compose.yml` mounts `drawbound-data` at `/app/.data`, starts the oracle with `HAT_ORACLE_HOST=0.0.0.0`, and points the app at `http://oracle:3109`, and publishes the app on `127.0.0.1:3000` only (put a TLS reverse proxy in front for anything wider). Fixture mode remains the default; arm live mode only after a funded vault, lender key, and oracle pubkey are set. See `.env.example` and the going-live checklist below.

## CI

`.github/workflows/ci.yml` runs on every push to `main`/`production-readiness` and every PR, with four blocking jobs:

- `verify` — typecheck, lint, tests, production build. The suite is hermetic: tests isolate `DATA_DIR` into temp directories and never touch the network (route tests drive handlers directly with a stubbed reader; the fixture adapter is the default).
- `dependency-audit` — `pnpm audit --prod --audit-level=moderate` and the full-tree audit. A moderate-or-higher advisory fails the job. This gate exists because Next 16.3.4 (critical advisories fixed in 16.4.1) and bitcoinjs-lib 7.0.1 (GHSA-8vv3-6qpc-gpw6) sat in the tree unnoticed.
- `mobile-audit` — real-browser mobile checks against a production server. Blocking; it previously carried `continue-on-error`, which masked every failure it found.
- `docker` — the image builds.

`.github/dependabot.yml` schedules weekly npm and GitHub Actions version-update PRs. Dependabot **security** updates are a separate repository setting and must be enabled by a repo admin (below).

### Branch protection (repo admin action, not in code)

CI only gates merges if `main` requires it. A repo admin must set, in GitHub **Settings → Branches → Branch protection rules** (or **Settings → Rules → Rulesets**) for `main`:

- Require a pull request before merging (at least 1 approval; dismiss stale approvals on new pushes).
- Require status checks to pass before merging, with these required checks: `Typecheck, lint, test, build`, `Dependency audit (blocking)`, `Mobile audit (real browser)`, `Docker image builds`. Require branches to be up to date before merging.
- Require conversation resolution before merging.
- Block force pushes and deletions.
- Do not allow bypassing the above for administrators, or limit bypass to named maintainers with a recorded reason.

And in **Settings → Code security and analysis**: enable Dependabot alerts, Dependabot security updates, and secret scanning with push protection. None of this can be set from the repo contents; until an admin applies it, `main` is unprotected and a red CI run does not stop a merge.

## Storage backends & single-instance constraint

Two backends behind one `StorageBackend` interface (`src/lib/db/storage.ts`, `src/lib/db/sqlite.ts`):

- `DB_BACKEND=json`: atomic JSON-file writes, single file, for local fixture rehearsal. Mutations are serialized with rollback on write error, the file is fsynced before rename, and a corrupt file fails closed untouched instead of being replaced with seed state. **Single process only** — do not run multiple instances against the same `DATA_DIR`.
- `DB_BACKEND=sqlite` (the durable default; pinned in the Docker image and fly.toml, auto-selected when `DATA_DIR` is declared in production or live mode is armed, and required in live mode): Node 24 built-in `node:sqlite` (zero dependencies), WAL journal, transactional writes, indexed receipts, and a one-time automatic import of an existing `drawbound.json` (archived as `.imported`). Still a local-file store: one process per `DATA_DIR`, no serverless.

Rate-limit buckets are in-memory and keyed per session and per client IP (Fly-Client-IP on Fly, where fly.toml also pins `TRUSTED_PROXY_HOPS=1`). Session tokens are stateless HMAC tokens; reset advances a session epoch persisted as `session-epoch.json` in `DATA_DIR`, revoking every pre-reset token across restarts. Live broadcasts are preceded by a durable write-ahead journal entry and an atomic seen-transaction claim; on load, an unresolved journal freezes its position for operator reconciliation (visible as `counts.pendingJournals` on `/api/health`) instead of allowing a re-broadcast. Collections are capped (positions, per-visitor demo positions pruned oldest-first, processed draws, proof archive, seen transactions) and receipt/position lists paginate with `?limit=&offset=`. For multi-instance deployments, front the app with a shared limiter and move sessions to signed cookies or Redis — route code does not change.

Serverless deployments remain unsupported (no durable local disk, ephemeral memory).

### The hosted demo is ephemeral: say so, and do not discover it live

The public site is https://drawbound.onrender.com, a single Render Docker
web service. It is built from `main` and auto-deploys on each push. The
running service is in live mode on Tachi signet, with the HAT oracle
embedded in the same container (`ENABLE_EMBEDDED_ORACLE=true`) and
`ALLOW_ANY_SIGNET_VAULT=true`.

No persistent disk is attached, so the SQLite store under `/app/.data` is
lost on redeploy or restart. On the free plan the service also sleeps
when idle, so a first visit can be slow. Consequences an operator or a
judge will hit in practice:

- A position created before a restart or redeploy can be gone afterwards,
  along with receipts, the write-ahead journal and seen-transaction claims.
- Session tokens are HMAC tokens, but the session epoch and position store
  live on that ephemeral disk, so a restart can invalidate local state and
  the browser reconnects.
- This is one container, so consecutive reads hit the same process while it
  is awake. After sleep or redeploy, `/api/health` can report
  `counts.positions: 0` even if a visitor still has a stale browser session.

For a durable demo, run the Docker image (or Fly, see `fly.toml`) with a
volume mounted at `DATA_DIR` and `DB_BACKEND=sqlite`; Postgres is the next
step beyond single-node file storage (reimplement `StorageBackend` once).

## Production hardening checklist

Before exposing DrawBound publicly:

0. **Session secret**: set a unique `SESSION_SECRET` (min 32 chars, `openssl rand -hex 32`) per deployment. Without it, production refuses every session operation (sign/verify throws) rather than signing tokens with a fallback constant — the site builds and serves public pages, but no vault can connect. Never derive it from `ADMIN_TOKEN`, and rotate it independently.
1. **Storage**: keep `DB_BACKEND=sqlite` on a mounted volume (the Docker/Fly default); add backups for the store (receipts are the audit trail). A corrupt store fails closed and `/api/health` returns 503 until it is repaired or restored; never delete it to get a clean boot over real debt. Postgres is the next step beyond single-node file storage (reimplement `StorageBackend` once).
2. **Ownership proofs**: enable `REQUIRE_OWNERSHIP_PROOF=true` so every connected P2TR vault comes with a BIP-322 proof bound to that vault. Configure the binding (`VAULT_OWNERSHIP_BINDINGS`, or live mode with `ownershipPublicKey` in the connect body for the daemon record); a signature from an unrelated key is refused. Derive the vault address and ownership address from the same key via `scripts/operator-live.mts derive`.
3. **Strict proofs**: run the reference oracle (`ORACLE_PRIVATE_KEY=... HAT_ORACLE_AUTH_TOKEN=... pnpm oracle`, loopback-bound), point `HAT_ORACLE_URL` at it with the same `HAT_ORACLE_AUTH_TOKEN`, put its x-only key in `PROOF_RELAY_PUBLIC_KEYS`, and rotate both secrets on a schedule. Draws then verify signed attestations instead of trusting server self-computation, and an oracle outage denies draws instead of downgrading them.4. **CSP**: move from `'unsafe-inline'` scripts to nonce-based CSP via middleware; self-host fonts with `next/font` to drop the Google origins.
5. **TLS/edge**: terminate TLS at a reverse proxy; HSTS is already sent. Put an edge rate limiter in front for multi-region traffic. If the proxy rewrites `X-Forwarded-For`, set `TRUSTED_PROXY_HOPS` to its hop count — otherwise the header is ignored and anonymous clients share one bucket (session holders still get per-session buckets).
6. **Observability**: structured logging sink, error tracking, and uptime alerts on `/api/health`; alert on `killSwitch` state changes.
7. **Live validation**: complete a funded disposable-signet write (see the live execution runbook below and the `docs/tachi-integration.md` recording requirement) before considering any broader launch. `corepack pnpm live:check` is the read-only preflight. The recording table in docs/tachi-integration.md IS filled for signet draws and the collateral lock (2026-11-12/13, plus the 2026-11-30 x-only proof run). One live repay is recorded for 2026-12-21, paid to the distinct lender key. No live unlock has been recorded. The Tachi daemon rejects spending a locked VTXO with code 13 (`vtxo is locked for vault`).
8. **Product economics**: the implemented model (dbSTRC units via `CREDIT_UNIT_SATS`, fixed APR/term, simple ACT/365 interest, default + TAURUS CSV recourse) is recorded in [docs/credit-economics.md](credit-economics.md).

## Live execution runbook

Live writes are real transactions on a real network. The gates are the product; do not
short-circuit them. Everything below is read-only until step 6, and no step is executed by
the server on its own initiative.

Steps 1-5 are sequenced by `corepack pnpm live:onboard` (add `--dry-run` to see the plan);
it never broadcasts a credit transition. Run them by hand if you prefer — they are here in
full, because a driver that hides the money steps is worse than no driver.

```bash
# 1. Keys and vault identity (never put a mnemonic in the repo or a browser bundle).
OPERATOR_MNEMONIC="..." pnpm exec tsx scripts/operator-live.mts derive
OPERATOR_MNEMONIC="..." pnpm exec tsx scripts/operator-live.mts export-key

# 2. Fund the derived P2TR vault on signet (any wallet), wait for ~6 confirmations, then
#    register the L1 outpoint as a ledger VTXO (this one step DOES broadcast, by design).
corepack pnpm exec tsx scripts/operator-live.mts register <fundingTxid> [vout]

# 3. Point the app at that vault and arm live mode.
export TACHI_NETWORK=signet
export TACHI_VAULT_REF=tb1p...            # must equal the derived address
export ALLOWED_VAULT_REFS=tb1p...         # live mode refuses any other vault
export LIVE_TACHI_ENABLED=true PROOF_MODE=live
export HAT_ORACLE_URL=... | PROOF_RELAY_PUBLIC_KEYS=...   # live needs an external anchor
export KILL_SWITCH=false                  # last thing you set, first thing you revert

# 4. Preflight. Read-only. Exits non-zero while any blocking gate fails.
corepack pnpm live:check

# 5. Build and verify a transition offline-ish. Never broadcasts; refuses to invent an
#    input VTXO or to sign with a nonce it could not read.
corepack pnpm live:build -- <fundingTxid> <amountSats>

# 6. Broadcast through the app: paste the reported txHex into the Terminal's Advanced box
#    and execute the action. DrawBound re-decodes it on the daemon, enforces the fee and
#    obligation caps, broadcasts, and only writes its ledger after the daemon reports the
#    transaction committed. Re-run live:check if a step was refused.
```

Notes that save an afternoon:

- `live:check` reports the app's own readiness model (`src/lib/tachi/readiness.ts`) — the
  health endpoint and the Terminal banner show the same thing, so there is no separate
  "operator truth" to drift from.
- `/tachi_txValidate` is not consulted anywhere: current daemons answer `valid: false` even
  for transactions they committed, so it cannot gate anything. `/tachi_txDecode` is the
  pre-broadcast check, and both the vendor docs and `src/lib/tachi/signet.ts` say so.
- A `pendingTxHash` on a denial means the transaction was accepted and simply had not
  committed within `LIVE_CONFIRM_TIMEOUT_MS`. Do not retry the action; check
  `scripts/operator-live.mts status <vaultRef>` and let it commit.
- Outbound HTTPS to the daemon is required (`curl -sS "$TACHI_BASE_URL/health"` is the
  one-liner); an unreachable daemon shows up as a failed `daemon-attested` check, not a
  fallback.

## Going live: public-site status and blockers B1-B7

Recorded 2026-12-20 from the external review of `c719a41`. At that time the
public site was a serverless deployment running current code in fixture
mode because of its environment, not its build. Each blocker below is hit
in this order; fixing only the first ones does not go live, it fails
differently. `APP_MODE` does not select the adapter at all: setting
`APP_MODE=live` alone changes nothing.

As of 2026-12-23 the public site is https://drawbound.onrender.com.
`/api/health` reports `mode: live`, `writesEnabled: true`,
`killSwitch: false`, and `executionReady: true` on signet.
`/api/tachi/diagnostics` reports open signet vault mode and a configured
operator vault. That does not close every historical blocker, and it does
not mean live unlock works: the Tachi daemon rejects spending a locked
VTXO with code 13 (`vtxo is locked for vault`). One live repay is
recorded for 2026-12-21, paid to the distinct lender key. No live unlock
has been recorded. The table below stays the 2026-12-20 record;
status notes after the table mark later hosting or runtime facts.

| # | Blocker | Effect if it is the only thing you fix |
|---|---|---|
| B1 | `LIVE_TACHI_ENABLED` is not `true` and `PROOF_MODE` is not `live` | Nothing: the fixture adapter keeps simulating transitions. Both switches are required. |
| B2 | `KILL_SWITCH` is `true` (or unset, which means `true`) | Live mode boots, but every broadcast is refused. Disarm it last, re-arm it after the run. |
| B3 | No complete proof anchor: live mode requires `HAT_ORACLE_URL` + `HAT_ORACLE_AUTH_TOKEN` **and** `PROOF_RELAY_PUBLIC_KEYS` together | **Live mode refuses to boot** if either half is missing. Flipping B1 alone takes the site down, not live. |
| B4 | Oracle configured but not actually running/signing, or relay keys that do not include its key | Boot config passes, but strict mode rejects every proof the oracle cannot sign for an allowlisted key, so **no vault can connect**. The oracle must be up and its key allowlisted before B1/B2 flip. |
| B5 | The configured operator vault holds no locked collateral (the then-configured public vault reported 0 locked sats / 0 VTXOs on 2026-12-20, and is also a demo-list ref) | Live connect is refused with 409. Fund a disposable signet vault, register the funding outpoint (`operator-live.mts register`), lock collateral, allowlist that vault. |
| B6 | `LENDER_XONLY_PUBKEY` is unset | Live **repay** fails closed (repay-to-self cannot extinguish debt). Draws/unlocks are unaffected, which makes this easy to miss until repayment day. |
| B7 | Serverless hosting with no durable disk (the public site at the 2026-12-20 review) | Positions, the write-ahead journal and seen-transaction claims live per container and can vanish or disagree between requests, breaking the crash-safety guarantee. Live writes belong on a single instance with a volume (Docker/Fly + `DB_BACKEND=sqlite`), or behind a Postgres `StorageBackend` that does not exist yet. |

Status notes (2026-12-23), without rewriting the 2026-12-20 table:

- B1, B2, B3, B4 and B6: Render `/api/health` and `/api/tachi/diagnostics`
  on 2026-12-23 reported live mode on, kill switch off, strict proofs, a
  configured proof anchor, and a configured lender key. Those runtime
  checks were passing on the public Render service that day. This is an
  observation of the running host, not a rewrite of the 2026-12-20 record.
- B5: the 2026-12-20 row is about the then-configured public vault. It
  stays as recorded. The current Render operator vault is configured and
  open signet mode is on; this note does not re-measure locked collateral
  on that vault.
- B7: the public site is no longer the 2026-12-20 serverless host. The
  current host is a single Render Docker container with no persistent
  disk attached, so SQLite under `/app/.data` is lost on redeploy or
  restart. On the free plan the service also sleeps when idle. The
  durability concern remains. Lasting live state still belongs on a single
  instance with a volume.

Related traps: `DB_BACKEND=json` makes live mode refuse to boot (B8 in the
review; not currently set anywhere public). `fly.toml` also ships fixture
defaults on purpose; see the comment there. The committed `render.yaml`
still pins fixture defaults as a safe blueprint, while the running Render
dashboard environment currently arms live mode. The full ordered procedure
is the live execution runbook below plus the oracle/lender setup in the
hardening checklist; verify with `corepack pnpm live:check` (read-only,
must pass every blocking check, including "Vault holds locked value")
before disarming the kill switch. Live mode today is **operator-signed**:
the borrower does not sign in the browser, and recorded live draws are
borrower self-transfers (no lender funds move). One live repay is recorded
for 2026-12-21, paid to the distinct lender key. No live unlock is
recorded. The Tachi daemon rejects spending a locked VTXO with code 13
(`vtxo is locked for vault`). See docs/spikes-2026-12-20.md for what would
change that.

## Smoke test

`corepack pnpm smoke` drives the full authenticated lifecycle over HTTP (connect → draw → idempotent replay → stale-nonce 409 → over-limit DENY → repay-from-frozen → unlock → disconnect-revokes). Point `SMOKE_BASE` at the target instance:

```bash
SMOKE_BASE=https://drawbound.example.com corepack pnpm smoke
```
