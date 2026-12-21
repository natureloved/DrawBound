# Credit Economics — Decision Record

Status as of 2026-12-21. Items marked **DECIDED** are implemented and configurable. Nothing here is financial advice; DrawBound is a Tachi signet demonstrator for OP_FREEDOM Bounty #5 (STRC).

## 1. What a credit unit is worth — DECIDED

A credit unit is a fixed quantity of bitcoin: `CREDIT_UNIT_SATS` (default 10 sats per unit). Drawn units are tracked as **dbSTRC** ledger credit backed by BTC locked in a TAURUS vault. The credit limit is `collateralSats / CREDIT_UNIT_SATS`.

- Health is sats-over-sats: collateral sats ÷ (principal + accrued interest) obligation sats. No price oracle is required.
- dbSTRC is **not** an on-chain token. Tachi has no asset-issuance primitive in this integration; issuance is ledger accounting plus, in live mode, a Taurus-signed transfer.
- OPEN: a USD-pegged unit would need a price feed. Not recommended before a real oracle exists.

## 2. Who funds draws (the lender side) — PROPOSED

The v0.3 stance remains a **single-operator treasury**:

- DrawBound is the credit gate and the ledger of record. It is not a pool.
- In fixture mode, issued dbSTRC is bookkeeping only.
- In live mode today, recorded draws are borrower self-transfers. Repay is the only leg that pays `LENDER_XONLY_PUBKEY`. Until a lender-funded draw is built and recorded, live mode is a proof-gated spend covenant, and live signing is operator-supplied `txHex`.
- Principal recipients ARE enforced pre-broadcast: DRAW pays the borrower x-only key; REPAY pays the lender key.

## 3. Interest and fees — DECIDED (fixed APR, simple, ACT/365)

Each position locks programmable terms on the first ALLOW draw:

- Fixed APR (`interestRateBps`, default 800 = 8.00%)
- Fixed term / maturity (`termDays`, default 90)
- Schedule kind: `BULLET` or `INSTALLMENT`
- Presets: `short` (30d / 5%), `standard` (90d / 8%), `installment` (180d / 12%)

Interest is simple, Actual/365, floored to whole dbSTRC units:

`pending = floor(principalUnits × rateBps × elapsedMs / (10000 × 365 days))`

The ledger separates `principalUnits`, `accruedInterestUnits`, and `totalDebtUnits`. Health, remaining borrow capacity, and payoff all use `totalDebtUnits`. Repayment is interest-first. No protocol fee is charged beyond the liquidation penalty on default.

## 4. Default, liquidation penalty, and TAURUS timelock — DECIDED

Default triggers (deterministic):

- maturity reached with unpaid `totalDebtUnits`, or
- loan health below `LIQUIDATION_HEALTH_BPS` (default 11000 = 110%), which sits below the 125% draw-freeze floor.

On trigger the position enters `DEFAULTED`. After the TAURUS CSV window (`TAURUS_CSV_BLOCKS`, default 1008) it enters `LIQUIDATING` if still unpaid. Draws are refused. Repayment stays open and can cure the loan; a full payoff waives the penalty and marks lender recourse `SETTLED`.

Liquidation penalty: `floor(principalUnits × LIQUIDATION_PENALTY_BPS / 10000)` (default 5%), added to the recourse claim.

The UI and API expose the 1008-block CSV unilateral-exit window. DrawBound does **not** hold vault keys and cannot seize collateral. The unilateral exit is the vault owner's TAURUS path after the timelock; lender recourse is a ledger claim.

`EXITED` remains strictly terminal.

## 5. What the gates actually bound

- `MAX_TEST_SATS` caps seeded collateral and live obligation.
- `MAX_DRAWS_PER_POSITION` caps draw count (default 3).
- `MIN_HEALTH_BPS` is the draw floor (default 12500).
- The draw ceiling is the tighter of the nominal credit limit and the post-draw health cap, minus **total** obligation including accrued interest. At 5,000 sats / 10 sats-per-unit / 125% that is 400 units, not 500.

## 6. Compliance, custody, mainnet — OUT OF SCOPE

No KYC/AML, no custody of user keys, no mainnet writes. Any real-value deployment needs legal review before touching `ALLOW_MAINNET`.
