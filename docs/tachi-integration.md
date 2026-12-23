# Tachi Integration Record

Status: official TypeScript SDK `0.2.1` installed and read-only spike wired; Taurus packages identified at `taurus-vault-core@0.3.4` and `taurus-wallet-aggregator@0.4.5`; reads are live against public signet; writes broadcast operator-supplied signed transactions only. **Live writes executed on signet 2026-11-12/13 — see the recording table below** (first live credit transition committed 2026-11-13).

The supplied Tachi docs identify `@tachibtc/tachi-sdk-ts` and the public daemon URLs `https://rpc-regtest.tachibtc.com` and `https://rpc-signet.tachibtc.com`. The TypeScript client exposes `getHealth`, `getLiveValidators`, `getLockedVtxos`, `listVaults`, `bitcoinRPC`, and `broadcastTxSync`. The supplied docs also identify `@tachibtc/taurus-vault-core` and `@tachibtc/taurus-wallet-aggregator` for P2TR vault creation, deposit, VTXO PSBT construction, and signing.

The `tachibtc` GitHub organization currently exposes the public source repositories [`tachibtc/tachi-sdk-ts`](https://github.com/tachibtc/tachi-sdk-ts) and [`tachibtc/tachi-sdk-go`](https://github.com/tachibtc/tachi-sdk-go), while its Packages tab shows no npm packages. A lookup for `@tachibtc/tachi-sdk-ts` at `https://npm.pkg.github.com` returned 404 on 2026-09-02, but the package is published publicly on npm at `0.2.1`. The public TypeScript repository has these tags: `v0.1.0` (`8ca99e621eb6e5b240099ecd4e6ddd896796ad13`) and `v0.2.1` (`b18b5ebfc8a2716b9961885c5d56ed5dea40634f`). Its `v0.2.1` package metadata reports version `0.2.1`, entrypoint `dist/index.js`, and a TypeScript build script. The Taurus packages are also published publicly on npm at `@tachibtc/taurus-vault-core@0.3.4` and `@tachibtc/taurus-wallet-aggregator@0.4.5`. Do not enable live writes based on package availability alone; verify the exact vault and transaction APIs first.

To verify whether the public TypeScript repository has a publishable release, run this read-only check outside the sandbox and record the output before installing anything:

```bash
git ls-remote --tags https://github.com/tachibtc/tachi-sdk-ts.git
```

Only install a tagged release or an explicitly reviewed commit. Before using the Git tag, confirm that the tag contains the built `dist/` entrypoint or that the package defines a supported prepare/build lifecycle. Do not depend on the moving default branch in a production or live-funds path.

## Adapter boundary

- `FixtureTachiAdapter` emits TAURUS-shaped vault references and SatVM-shaped transition references for rehearsal (default mode).
- `LiveTachiAdapter` is the real integration: `getVaultState` reads locked VTXOs for a real vault via `TachiHttpClient.getLockedVtxos`; `submitCreditTransition` broadcasts a signed `txHex` via `TachiHttpClient.broadcastTxSync` and records the real transaction hash. It is selected by `getTachiAdapter()` when `LIVE_TACHI_ENABLED=true` or `PROOF_MODE=live`.
- The former `rpc-transport` / `cli-transport` / `sdk-transport` / `fixture-transport` stubs were removed 2026-12-20: nothing imported them (the live path is `LiveTachiAdapter` + `live-client`/`sdk-client`), and a fail-closed stub that no code can reach is dead weight, not a safety gate. `TACHI_RPC_URL` / `TACHI_CLI_PATH` went with them.
- `TachiHttpClient` remains available as a dependency-free HTTP boundary for diagnostics and fallback.
- `createTachiSdkClient` constructs the official `@tachibtc/tachi-sdk-ts@0.2.1` client from `TACHI_BASE_URL` or the selected documented network.
- `scripts/spike-tachi.ts` uses the official SDK for read-only health, live-validator, and Bitcoin RPC checks; `scripts/spike-taurus.ts` checks the Taurus vault derivation and Signet validator quorum.

## Transaction authenticity policy

Drawbound distinguishes three transaction classes:

1. **Synthetic demo payload** — `buildDemoTransition()` produces a rehearsal artifact tagged with the magic prefix `dbdemo01`. It is NOT a Bitcoin transaction. The fixture adapter ignores txHex entirely; `LiveTachiAdapter` rejects this payload with an explicit error, as it rejects any hex that is not a plausibly-sized (< 120 hex chars), even-length, valid-hex serialization.
2. **Operator-signed transaction** — the only thing live mode broadcasts: a real transaction built and signed offline with `@tachibtc/taurus-wallet-aggregator` against the operator's funded vault, pasted into the terminal's Advanced box (or supplied via API `txHex`).
3. **Session signature** — independent of the above, every action authenticates with a BIP-340 Schnorr signature by the browser session key over the canonical message:

   ```
   DrawBound:v1:<positionId>:<vaultRef>:<action>:<amount>:<nonce>
   ```

   verified server-side against the public key registered at `/api/wallet/connect`. This authenticates the session; it does not authorize chain-level value movement (see threat model).

## Live write path (operator responsibilities)

`LiveTachiAdapter` performs no key handling and creates no vault. The operator workflow is scripted in `scripts/operator-live.mts` (`derive` / `export-key` / `ownership` / `register` / `status` / `fund-help`).

### The two-deposit subtlety (critical)

Tachi strictly distinguishes:
1. **On-chain funding (L1)**: `depositToVault` spends Bitcoin from a P2WPKH wallet into the vault's P2TR address on Bitcoin (L1), creating a confirmed funding outpoint (`txid:vout`).
2. **Ledger registration (Tachi)**: a `TxVaultOpen` (via `registerVault`) or `TxDeposit` registers that confirmed UTXO on the Tachi ledger, allocating a spendable `vtxoId`.

> [!WARNING]
> A credit transfer or transition referencing an unregistered vault fails immediately with **`vtxo not found`**. The on-chain deposit puts satoshis into the script, but Tachi consensus nodes will not recognise spendable VTXOs until the vault is registered on-ledger.

### Step-by-step API Runbook (regtest first, then signet)

#### Phase A — Wallet + Vault derivation
Derive the vault P2TR address from the operator key using the live KDHT validator quorum:

```typescript
import { BitcoinCoreRpcClient, WalletAggregator, Keystore, getNetwork } from "@tachibtc/taurus-wallet-aggregator";
import { createVault, verifyVaultP2tr } from "@tachibtc/taurus-vault-core";

const rpc = new BitcoinCoreRpcClient({ url: "https://rpc-regtest.tachibtc.com/" });
const aggregator = WalletAggregator.fromMnemonic(MNEMONIC, { network: "regtest", rpc });
const userWallet = aggregator.addAccount({ addressType: "p2wpkh" });

const vault = await createVault({
  network: "regtest",
  userWallet,
  validators: { endpoint: "https://rpc-regtest.tachibtc.com/tachi_validators" },
  // csvBlocks: 1008,
});
verifyVaultP2tr(vault.p2tr); // throws on derivation mismatch
```
*`scripts/operator-live.mts derive` automates this step.* List the resulting `vaultP2tr` in `TACHI_VAULT_REF` and `ALLOWED_VAULT_REFS`.

#### Phase B — Fund (on-chain deposit)
```typescript
import { depositToVault } from "@tachibtc/taurus-vault-core";

await userWallet.sync();
const deposit = await depositToVault({
  vault,
  userWallet,
  rpc,
  amountSats: 100_000n,
  feeRateSatVb: 2,
});
// deposit.txid — on-chain funding outpoint
```

> [!IMPORTANT]
> **Funding source prerequisite**: `depositToVault` spends from the operator's SegWit P2WPKH wallet, so that address needs coins first:
> - **Regtest**: use the regtest faucet (`regtest.tachibtcscan.com` / Discord) or mine blocks directly to your address (`bitcoin-cli -regtest -generate`).
> - **Signet**: use a public signet faucet + the Tachi daemon RPC.

#### Phase C — Ledger registration (TxVaultOpen)
Register the confirmed L1 UTXO on the Tachi ledger so Tachi indexes the vault and mints spendable VTXO state:

```typescript
import { registerVault, type TaprootSigner } from "@tachibtc/taurus-vault-core";

// Keystore produces the required TaprootSigner with Schnorr capabilities:
const keystore = Keystore.fromMnemonic(MNEMONIC, "", getNetwork("regtest"), "p2wpkh", 0);
const node = keystore.signerFor(false, 0);
const userSigner: TaprootSigner = {
  publicKey: Buffer.from(node.publicKey),
  sign: (h) => Buffer.from(node.sign(h)),
  signSchnorr: (h) => Buffer.from(node.signSchnorr!(h)),
};

const reg = await registerVault({
  vault,
  // Outpoint requires internal byte order:
  outpoint: {
    fundingTxid: Buffer.from(deposit.txid, "hex").reverse(),
    fundingVout: 0,
  },
  userSigner,
  inputs, // ledger VTXOs paying the (typically 0) open fee
  outputs, // change VTXOs
  feeSats: 0n,
  broadcast: { url: `${DAEMON_URL}/tachi_txBroadcastSync` },
  confirm: { baseUrl: DAEMON_URL },
  name: "drawbound-collateral",
});
// reg.vaultIdHex — now discoverable on-chain and via discoverVaults({ ... })
```
*`scripts/operator-live.mts register` automates this step.*

#### Phase D — Credit transition
Now that the vault holds registered VTXOs, build and sign the VTXO PSBT transfer offline:

```typescript
import {
  buildVtxoPsbt,
  verifyVtxoPsbt,
  signVtxoPsbtAsUser,
  finalizeVtxoPsbt,
  buildTachiTxTransfer,
  signTachiTx,
  encodeTachiTx,
} from "@tachibtc/taurus-vault-core";

const built = buildVtxoPsbt({
  vault,
  inputs: [{ txid: deposit.txid, vout: 0, valueSats: 100_000n, scriptPubKey: vault.p2tr.output.toString("hex") }],
  outputs: [
    { address: receiverAddr, valueSats: 40_000n },
    // Change goes to the BORROWER's key address — never to vault.p2tr.address.
    // A vault-address output mints a VTXO owned by the address's Taproot output
    // key, which nobody holds: both live draws stranded their outputs this way
    // (1,000-sat draws + 7,990-sat change, all unrecoverable). The builder
    // derives the borrower address as payments.p2tr({ pubkey: vault.userKey.xOnly })
    // and refuses any vault-address output; see src/lib/tachi/draw-outputs.mts.
    { address: borrowerAddr, valueSats: 59_000n }, // change
  ],
  feeSats: 1_000n,
});

const verifyOptions = { maxFeeSats: 10_000n };
verifyVtxoPsbt(built.psbt, vault, verifyOptions);
await signVtxoPsbtAsUser(built.psbt, userSigner, vault, verifyOptions);
// Optional, cooperative path only: finalizeVtxoPsbt assembles the BIP-341 script-path
// witness from the user signature PLUS the M-of-N quorum cosignatures, which an offline
// builder does not hold. `scripts/build-transition.mts` attempts it under FINALIZE_PSBT=1
// and reports the outcome; the ledger spend itself is authorized by the TachiTx signature.
finalizeVtxoPsbt(built.psbt, vault, verifyOptions);

// The nonce is replay protection: read it from the daemon, never guess. Signing with a
// stale nonce is rejected, and guessing "0" re-signs the first transition of the account.
const nonce = await getAccountNonce(Buffer.from(vault.userKey.xOnly), { baseUrl: DAEMON_URL });

const draft = buildTachiTxTransfer({
  vault,
  inputs: built.inputs,
  outputs: built.outputs,
  feeSats: 1_000n,
  nonce,
  psbt: built.psbt,
});
// `chainId` is deliberately omitted: binding a signature to a chain id is the correct
// long-term answer to cross-network replay, but a stock daemon only accepts the plain
// sighash today and would reject a bound one (see the vendor's tachiTxSigHash notes).
const signed = await signTachiTx(draft, userSigner);
const txHex = Buffer.from(encodeTachiTx(signed)).toString("hex");
```

Build it without touching the network with `corepack pnpm live:build -- <fundingTxid> <amountSats>`
(`scripts/build-transition.mts`): it verifies the daemon's chain id, checks the derived vault against
`TACHI_VAULT_REF`, takes the fee from `/tachi_feeEstimate`, refuses to invent an input VTXO, refuses to
sign with a nonce it could not read, pays the draw amount and the change to the borrower's key address
(never a vault P2TR address — see `src/lib/tachi/draw-outputs.mts`), and only prints `txHex` after
`POST /tachi_txDecode` echoes back the nonce, fee, inputs and outputs it actually sees, with every
decoded output owner checked against the borrower key. If a broadcast's outcome is unknown, re-submit
the exact same `txHex` bytes — never rebuild or re-sign, which produces different bytes and a second
transaction (the daemon does not enforce transfer nonces; replay protection comes from spending the
input VTXOs).

Paste `txHex` into DrawBound's **Advanced** box in the Terminal UI (or supply it in `POST /api/{draw,repay,unlock}`). `LiveTachiAdapter.submitCreditTransition` then, in order:

1. refuses if `KILL_SWITCH=true` or the vault ref is not in `ALLOWED_VAULT_REFS`;
2. attests the daemon's chain id (`/tachi_nodeInfo`, cached for `LIVE_ATTESTATION_TTL_MS`) — a daemon that names no chain is refused unless it is on loopback;
3. requires a real locked-VTXO read for the vault (`LIVE_REQUIRE_CHAIN_READ`): a failed or truncated read denies instead of substituting modeled collateral;
4. sends the hex to `/tachi_txDecode` and checks the decoded fee against `LIVE_MAX_FEE_SATS` and the decoded outputs against the obligation this transition commits (`amount × CREDIT_UNIT_SATS`), bounded by `MAX_TEST_SATS`;
5. broadcasts to `POST /tachi_txBroadcastSync` — a non-zero `result.code` is a mempool rejection and is surfaced verbatim;
6. polls `/tachi_tx?hash=<txid>` until `state == "committed"`, up to `LIVE_CONFIRM_TIMEOUT_MS`.

The ledger is only written after step 6 succeeds. If confirmation times out the position is left untouched and the tx hash is journaled as `pendingTxHash` on the denial receipt, so the operator can reconcile with `scripts/operator-live.mts status <vaultRef>` rather than re-broadcast blind. `/tachi_txValidate` is not used anywhere in this path: current daemons report `valid: false` for transactions they have already committed, so its answer is not evidence.

Drawbound has not created a vault, funded collateral, or broadcast any transaction autonomously. Those steps remain strictly operator-controlled. Preflight both the gates and the daemon with `corepack pnpm live:check` (read-only; exits non-zero while anything blocking fails), and see `docs/deployment.md` for the runbook.

Run the read-only inventory with:

```bash
corepack pnpm spike:tachi
```

Set `TACHI_NETWORK=regtest` or `TACHI_BASE_URL` to target another documented daemon. Do not place API keys in source control or browser code.

## Recording requirement

Before any live write, record here: the exact official source URL, package/version, method or RPC name, network, vault reference, proof artifact shape, verifier key, and transaction reference. Mainnet is disabled by default.

| Field | Value |
|---|---|
| Live write executed | **Executed on signet 2026-11-12/13** (operator run per [docs/live-write-checklist.md](live-write-checklist.md)). Vault `tb1pdpfdr5uqdy6l3p3tut8czg22y7q4v64tw387kkxkfs34t6f6r66q6xv2cw`, network signet, chain `tachi-signet-1`, daemon `https://rpc-signet.tachibtc.com` v0.39.0. **Draw (first live credit transition):** `20C3AA5830525D3FA959EB7F6259C98C01BFC0296A5C09EEFC114605736C1EDC`, daemon `state == "committed"`, epoch 1717689, type `transfer`, code 0, 2026-11-13 ~08:06 UTC (09:06 WAT); position ACTIVE, nonce 1, debtUnits 100, drawCount 1; receipt `rcpt_00f623da-9d33-4ea6-92e0-4f2210e1a4c1` (ALLOW); L1 tip 330,643. **Lock:** `TxLockForVault` `afe0267bdbeec7d91a3577eca4fc544e131754b8b0a3bda764df27b4d96f5200`, daemon `state == "committed"`, epoch 1702551, type `lock`, code 0, 2026-11-12 ~10:26 UTC; input VTXO `8bdab9e7f74bf8e14f86bb4eb2f32a5f0cb8ea5ea9c37e26aaa7dc6821c7bcdf` (9,990 sats, now `locked=true`, unspent); L1 tip ~330,434. **Deposits (50,000 sats each, P2WPKH → vault P2TR):** `e04fd57244ac141eecdc6fd9e98d7d6c9575557a52698c28fadd407a221a2a56` (first) and `bb81fc5a36e5b9059f784be0609006aac6d0e6ab406cf005101822ec7e11e327` (second, 6 confirmations 2026-11-13 08:02 UTC). **Registrations (`TxVaultOpen`):** `562a1a227a40ddfa288c69527a5575956c7d8de9d96fdcec1e14ac4472d54fe0` (vaultId `775cd296f75357a392abd70f357eea345bf38479e805dbb858ce42f870d1cb1f`) and `d4c2f330f68f3ed97e39c850208dff46f73d0299f4c543265516fb48b8d8a6f9` (epoch 1717648, vaultId `af9480a75cd7bab4644552898024f84b7c0d645c9df9da0b056ad325691bcdc5`; vaultId is per-outpoint, so the second deposit is a second vault record under the same P2TR). The draw spent the second, unlocked VTXO (`727e73a4a4cd38a923801f166f0f5e82297cff37082c172a8fbe2cb2ebd75bd3`, 9,990 sats) while the locked VTXO stood as collateral; a transfer spending the locked VTXO was denied by the daemon on 2026-11-12 (mempool code 13, "vtxo is locked for vault") and froze the position, which the successful draw then revived to ACTIVE. |
| Chain binding | expected chain id `tachi-signet-1` (signet) / `tachi-regtest-1` (regtest), asserted from `/tachi_nodeInfo` before any read or write; vault refs decoded with a BIP-173/350 implementation instead of a prefix sniff |
| Daemon | `https://rpc-signet.tachibtc.com` (reads re-verified 2026-11-06: health ok, daemon version 0.39.0, chain `tachi-signet-1`, synced, height ~1,604,061, 7/7 validators, quorum 5/7; previous snapshot 2026-09-18: block 322642) |
| Broadcast method | `POST /tachi_txBroadcastSync` via `TachiHttpClient.broadcastTxSync` |
| Vault read method | `GET /tachi_vtxoLocked?vault=<p2tr>` via `getLockedVtxos` |

> **Note (2026-11-13):** the "Live write executed" row above is now filled in with the verified signet transactions from the operator run of 2026-11-12/13 (draw `20C3AA58…`, lock `afe0267b…`, deposits and registrations with hashes, daemon confirmations, epochs, and L1 heights). The 2026-10-16 commit-message claim of a real broadcast credit transition remains unverified separately: no transaction hash exists anywhere in this repo for it, and it must not be conflated with the verified 2026-11-12/13 transactions recorded here. The daemon snapshot in the table (2026-11-06: version 0.39.0, chain `tachi-signet-1`, synced, height ~1,604,061, 7/7 validators, quorum 5/7) predates the live writes; daemon height at the draw was ~1,702,555 (live:check) with ledger epoch 1717689.

### X-only-key draw fix — proof run 2026-11-30

Both live draws (13 Nov `20C3AA58…`, 20 Nov `b943e459…`) paid the draw and change outputs to the operator vault's P2TR address, so their outputs are owned by the address's Taproot output key — a key nobody holds — and are stranded (1,000-sat draws `d9a74543…`, `c3dea8f2…`; 7,990-sat change `fae093ac…`, `ef27747f…`). The fix, same as SatsLoom's x-only-key fix: the draw builder (`scripts/build-transition.mts`, rules in `src/lib/tachi/draw-outputs.mts`) pays the draw amount AND the change to the P2TR address derived from the vault's user key (`payments.p2tr({ pubkey: vault.userKey.xOnly })`), refuses any vault-address output, and checks the daemon decode's output owners against the borrower key before broadcast. Retries re-submit the exact same `txHex` bytes, never rebuild or re-sign (the daemon does not enforce transfer nonces; replay protection comes from spending the input VTXOs).

Proof run, signet 2026-11-30 (all verified on the daemon and, for the draw, on the Tachi Explorer):

- **Deposit:** 50,000 sats, P2WPKH → vault P2TR, tx `f906f650601cbfcda7f470b50ab74fb289f6a767093603b9450b40b64bae747c`, confirmed signet block 333175 (21:47 UTC; signet mined no block for ~30 minutes before it). Registration (`TxVaultOpen`) committed epoch 2012003, minting spendable VTXO `24502b425b56df11f2fbd178fd0b621253be64fee1169cbb2ee6d5e85e0ab649` (9,990 sats, owner = borrower key `4bd9735d…73db7`); the locked collateral VTXO `8bdab9e7…` (9,990 sats) was untouched.
- **Draw (third on this position):** transfer `AE759F6223B65B09B1AF3132247127326281D408E8AB34C55198FA7FC4BF92B1`, committed, code 0, epoch 2012088; 1,000 sats out / 7,990 change / 1,000 fee; both outputs owned by the borrower key `4bd9735d…73db7` (daemon decode and Explorer agree). App receipt `rcpt_242fe333-5c67-4d43-b3bc-940e108f1efb` (ALLOW); position ACTIVE, nonce 3, debtUnits 300, drawCount 3, health 333%.
- **Borrower spend (the loop closes):** borrower-key-signed transfer `C5A1765429963F8F0948F185CF7F89067C2E1C0445564B737510727F0981CE18`, committed, code 0, epoch 2012103, fee 1 sat, paying 999 sats to a fresh recipient key `14a25b03…`; input VTXO `035b29d3…` (the draw's 1,000-sat output) now spent=true; new VTXO `9d27a6ad0962081e4c87e29df6a3f39542c02a150d58690ba3dbec94cadd12a2` (999 sats, owner = recipient key, unspent). The borrower received spendable sats and spent them with their own key — no quorum, no CSV exit.
- **Second draw from the same deposit (ledger-level):** the app DENIED the second draw on its per-position draw cap (`MAX_DRAWS_PER_POSITION`, drawCount 3 — receipt `rcpt_977cad94-db29-4e6b-b44f-d59ffcd5fafc`, position FROZEN), so the app recorded nothing for it. The built transfer was broadcast directly via the daemon instead: `BDD675986195EEA38F4EBF212CBDAF20421786FF1AC445E6FED16DFCB9DD0D3A`, committed, code 0, epoch 2012119; input = the first draw's 7,990-sat change VTXO `92d947d5…` (now spent); outputs 1,000 sats (`e1bd354d…`) and 5,990 sats (`85b2be81…`), both owned by the borrower key, unspent. One 50,000-sat deposit funded two draws at the ledger level — the one-deposit-one-draw limit is gone. The remaining limit is the product's own per-position draw cap (3), not the ledger.

Note the fee asymmetry found during the run: the vault-core fee estimate recommends 1,000 sats (the draw builder's floor), while the daemon's actual minimum is 1 sat — every SatsLoom x-only transfer and the borrower spend above committed with a 1-sat fee. A 1,000-sat VTXO therefore cannot cover the builder's 1,000-sat fee; the borrower spend paid the proven 1-sat minimum.

### Render signet run 2026-12-21 (draw and repay)

Operator-signed from the command line through the Render deployment, not browser-signed. Read-only re-check on 2026-12-23 against `https://rpc-signet.tachibtc.com` (`/tachi_tx?hash=`, `/tachi_listVaults`, `/tachi_vtxoLocked`) and `https://signet.tachibtcscan.com`. Nothing was broadcast for this record. Earlier 2026-11-12/13 and 2026-11-30 records above are unchanged.

Vault `tb1pyyhphgm9dfq939399r3p6u0y3v44hcu58navckeumrrfrm7afg9sxpyn6k`, borrower key `f1293826868d3701b3c0be77273a8e960f12ba81f98193e0c35b5c950c03a6de`, lender key `d0755590ec7cb76213b1e50e4ffa2aca3da4419b000b64e08046c9fe3d851161`. Daemon listed this vault as open, name `drawbound-collateral`, vault id `55e75ae523cfd5fc2d91ad9e7b36efcdc3933f07f148153725fa8cb1160dc430`, funding outpoint `601ed939…d6db7c6:0`.

- **L1 funding:** [`601ed939b3f48ffabaf52322a85765e0dd3ecdc80de22cf614ed4ddfdd6db7c6`](https://mempool.space/signet/tx/601ed939b3f48ffabaf52322a85765e0dd3ecdc80de22cf614ed4ddfdd6db7c6) vout 0 pays 500,000 sats to the vault P2TR. Confirmed in signet block 336200 at 2026-12-21 18:23:59 UTC.
- **TxVaultOpen:** [`330ADAB6D65537C9F25E8A520ED2BB699DB52CE12973E54F7ED203BD694AFF1F`](https://signet.tachibtcscan.com/tx/330ADAB6D65537C9F25E8A520ED2BB699DB52CE12973E54F7ED203BD694AFF1F), daemon `state == "committed"`, code 0, epoch 2362327, type `vault_open`, 2026-12-21 20:06:56 UTC. Daemon reports input 100,000 sats and minted VTXO 99,990 sats to the borrower key. Those ledger amounts are not 1:1 with the 500,000-sat L1 deposit; the same pattern appears in the 2026-11-12/13 record, where 50,000-sat L1 deposits produced 9,990-sat VTXOs.
- **Split transfer:** [`D9F9065FE80C0072E51B1576794A5FFBFC4AE30A66B565CF6FE912B402B13E4F`](https://signet.tachibtcscan.com/tx/D9F9065FE80C0072E51B1576794A5FFBFC4AE30A66B565CF6FE912B402B13E4F), committed, code 0, epoch 2362340, type `transfer`, 2026-12-21 20:08:04 UTC. Spent the 99,990-sat registered VTXO from the L1 outpoint; outputs 50,000 sats and 49,980 sats, both to the borrower key.
- **TxLockForVault, 50,000 sats:** [`640D8F45FC7A337FBC09F7392C1A92A60FABE9FE6ED65C755D7FA953D53D373D`](https://signet.tachibtcscan.com/tx/640D8F45FC7A337FBC09F7392C1A92A60FABE9FE6ED65C755D7FA953D53D373D), committed, code 0, epoch 2362345, type `lock`, 2026-12-21 20:08:29 UTC. Locked VTXO `89cb32ca11708b64b67510ed5e736c4d531f2c860ec74012f6ca997d9e2e2054` (50,000 sats). On 2026-12-23 `/tachi_vtxoLocked` still reports that VTXO `locked: true`, `spent: false`.
- **Draw, 100 units / 1,000 sats:** [`AEC56A8E9639D3587871A2F0BB87FB01DCB0450D95FFF4B44D484F7FDAFE02BA`](https://signet.tachibtcscan.com/tx/AEC56A8E9639D3587871A2F0BB87FB01DCB0450D95FFF4B44D484F7FDAFE02BA), committed, code 0, epoch 2362353, type `transfer`, 2026-12-21 20:09:11 UTC. Spent the 49,980-sat unlocked VTXO; outputs 1,000 sats and 47,980 sats, both to the borrower key; fee 1,000 sats. This remains a borrower self-transfer.
- **Repay, 100 units / 1,000 sats:** [`2BBDAEAD4E34D98581845E2C126B497332AD05605BA1C2FF835B6F92C63537F7`](https://signet.tachibtcscan.com/tx/2BBDAEAD4E34D98581845E2C126B497332AD05605BA1C2FF835B6F92C63537F7), committed, code 0, epoch 2362366, type `transfer`, 2026-12-21 20:10:18 UTC. Spent the 47,980-sat change VTXO; 1,000 sats to the distinct lender key, 45,980 sats change to the borrower key; fee 1,000 sats. The operator recorded the position as REPAID with zero debt after this commit. This note re-verified the transfer on the daemon and explorer; it did not re-read the Render app store.
- **Live unlock:** still not done. The locked 50,000-sat VTXO remains locked and unspent. The Tachi daemon rejects spending a locked VTXO with code 13 (`vtxo is locked for vault`).
