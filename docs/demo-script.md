# 90-Second Demo Script

Fixture mode on signet. Start `corepack pnpm dev` and open the Vault Terminal (`/vault`).

The numbers below assume the fixture defaults: 5,000 sats modeled collateral,
`CREDIT_UNIT_SATS=10` (500-unit credit limit), `MIN_HEALTH_BPS=12500` (125%),
and `MAX_DRAWS_PER_POSITION=3`. The 125% floor caps drawable debt at 400
units, so a 301-unit draw after a 100-unit draw is refused by that ceiling
and the position stays usable. Do not demo three 100-unit draws as a health
breach: debt 300 is still 166% health, and the fourth draw is refused by
the draw cap.

1. **Connect** — click **Fresh Vault** for an isolated per-visitor position (or **Use Demo Vault**, also per-visitor in fixture mode), then **Connect Vault**. The browser generates an ephemeral Schnorr keypair; the server best-effort reads the vault's locked VTXOs from the signet daemon and, in fixture mode, falls back to the 5,000-sat modeled collateral when the vault holds none. It creates or restores the position and returns a session token. Note the connected vault, session public key, and the derived health attestation (650% cap at zero debt). If Fresh Vault fails, say so and retry; never silently substitute the shared demo vault.
2. **Issue dbSTRC** — leave the standard 90-day / 8% APR terms, leave the amount at 100 and **Authorize Draw**. The browser signs the canonical message and the gate allows it. Point to the green `ALLOW` receipt, the issued dbSTRC units, and the repayment schedule. Obligation is 100 at t=0 (interest has not yet reached 1 unit), health 500%.
3. **Refuse an over-ceiling draw without freezing** — request **301** more. Debt would become 401, past the 400-unit health ceiling, so the gate returns a red `DENY` and the position stays `ACTIVE`. A refused request does not freeze a healthy vault. Freeze happens only when outstanding debt is already below the 125% floor (for example after interest or a collateral drop): a later draw is then refused with `Loan health is below covenant threshold` and the position freezes. Repay remains available while frozen.
4. **Show replay safety** — the draw buttons sign a fresh nonce each time; a captured request replayed after the nonce advanced returns `409` (stale), and an exact in-flight duplicate returns the original receipt flagged idempotent.
5. **Repay all** — click **Repay All** to show repayment remains available while frozen; the position returns to `REPAID` / `AVAILABLE` at zero debt.
6. **Unlock** — click **Request Unlock** at zero debt to reach `EXITED` and the available recovery status.
7. **Inspect the network** — **Inspect Live Network** calls `/api/tachi/diagnostics` for a read-only signet snapshot (chain, validators, quorum).

For a scripted, click-free run of the same lifecycle (connect → draw → replay → stale-nonce → over-limit deny → repay → unlock → disconnect), use `corepack pnpm smoke` against a running instance.

Current rehearsal mode is `FIXTURE` on signet, and say so out loud in the demo. Live signet draws ARE recorded (2026-11-12/13 and 2026-11-30, see tachi-integration.md), and one live repay is recorded for 2026-12-21, paid to the distinct lender key. Those writes were operator-signed from the command line. No live unlock is recorded: the Tachi daemon rejects spending a locked VTXO with code 13 (`vtxo is locked for vault`). Do not present this fixture run as a live trace, and do not claim browser signing exists.
