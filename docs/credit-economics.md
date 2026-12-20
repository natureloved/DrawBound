# Credit Economics — Decision Record

Status as of 2026-12-20 (first recorded 2026-09-13). Items marked **DECIDED** are implemented and configurable; items marked **OPEN** need a product decision before any real-value launch. Nothing here is financial advice; DrawBound is a testnet demonstrator.

## 1. What a credit unit is worth — DECIDED

A credit unit is a fixed quantity of bitcoin: `CREDIT_UNIT_SATS` (default 10 sats per unit). The credit limit is `collateralSats / CREDIT_UNIT_SATS`.

- Consequence: health is sats-over-sats (collateral sats ÷ debt obligation sats), so **no price oracle is needed** and health only moves when debt or on-chain collateral changes.
- Consequence: the system is **BTC-denominated end to end** — a draw does not introduce USD volatility, but it also means the protocol does not model the market value of collateral at all.
- OPEN (if you ever want purchasing-power lending): a USD-pegged unit would require a price feed in the health computation and a redesign of `calculateCreditLimit`. Not recommended before a real oracle exists.

## 2. Who funds draws (the lender side) — PROPOSED, needs your sign-off

The recommended v0.3 stance is a **single-operator treasury**:

- Drawbound is the credit gate and the ledger of record (positions, receipts); it is **not** a pool. There is no lender matching, no shared liquidity.
- In fixture mode, drawn "credit" is bookkeeping only — nothing is transferred.
- In live mode today, the recorded draws are borrower self-transfers: the draw and change pay the borrower's own x-only key out of the borrower's unlocked VTXO while the locked VTXO stands as collateral. No lender funds move on a draw. Repay is the only leg that pays a distinct party (`LENDER_XONLY_PUBKEY`). Until a lender-funded draw is built and recorded, this is a proof-gated spend covenant over the borrower's own sats, not credit — do not describe it as lending. The operator-built Taurus transaction (signed txHex, pasted into the terminal) is also the only signing path; there is no browser signing yet.
- `ALLOWED_RECIPIENTS` is reserved for a future draw-destination allowlist (draws paying out to pre-approved addresses) and is intentionally not enforced yet.
- Principal recipients ARE enforced pre-broadcast: DRAW principal must pay the borrower x-only key, and REPAY principal must pay the lender/treasury key named by `LENDER_XONLY_PUBKEY` (never the borrower signer, never the vault Taproot output key). Live repayment fails closed until that key is configured, so debt cannot extinguish via repay-to-self.
- The draw ceiling is the tighter of the nominal credit limit and the post-draw health cap: at 5,000 sats collateral, 10 sats/unit and the 125% floor, max debt is 400 units, not the 500-unit credit limit (which would be 100% LTV).
- OPEN: multi-lender pooling, P2P matching, and on-chain loan notes are all out of scope for v0.3.

## 3. Interest and fees — DECIDED (zero) for v0.3

No interest accrues and no fees are charged by the protocol. Debt units are exactly what was drawn. A `rateBpsPerPeriod` knob can be added to `CreditPosition` later without breaking receipts; do not add it before deciding compounding periods and the accrual authority (protocol vs operator).

## 4. Liquidation policy — DECIDED (freeze-only), with a manual exit

The enforced policy today:

- Health below `MIN_HEALTH_BPS` **freezes new draws** (DENY receipts, state FROZEN).
- Repayment stays callable while frozen; unlock requires zero debt.
- There is **no forced/automated liquidation**. If collateral must be recovered, the operator exercises the Taurus unilateral-exit path themselves (`signUnilateralExitPsbtAsUser` / `signToLocalSelfExitPsbtAsUser` in `@tachibtc/taurus-vault-core`) — deliberately manual, because automating seizure is a custody decision, not a parameter.
- OPEN: under-collateralization at the *position* level (collateral shrink while debt is outstanding) currently surfaces only via live re-reads at gate time. A periodic re-health job (oracle pull per position on a schedule) would make freeze decisions proactive rather than draw-time. Cheap to add once an oracle is running (scripts/hat-oracle.ts).

## 5. What the gates actually bound

- `MAX_TEST_SATS` caps seeded collateral (testnet safety).
- `MAX_DRAWS_PER_POSITION` caps draw count per position (default 3).
- `MIN_HEALTH_BPS` is the covenant floor (default 12500 = 125%).
- Draw cap and health floor are per-position and enforced in `evaluateDraw`; the credit limit is enforced both at gate time and by position invariants (`debt ≤ creditLimit`).

## 6. Compliance, custody, mainnet — OUT OF SCOPE

Same posture as the threat model: no KYC/AML, no custody of user keys, no mainnet writes. Any real-value deployment needs legal review before touching `ALLOW_MAINNET`.
