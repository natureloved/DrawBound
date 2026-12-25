/**
 * Browser client for the official TAURUS Vault extension (`window.tachi`).
 *
 * Shape confirmed against:
 * - Chrome Web Store TAURUS Vault 1.5.0 (`tachi-provider.js`, popup, background)
 * - `@tachibtc/tachi-mcp-server@0.10.0` approval page
 *
 * `signLedgerTransfer` signs only. DrawBound still broadcasts the returned hex.
 * `to` must be a 64-hex x-only pubkey. `amountSats` and `feeSats` are decimal
 * integer strings. Success returns `{ signedTachiTxHex, txHash, from, changeSats }`.
 * User cancel rejects with `{ code: "USER_REJECTED", message: "user rejected the request" }`.
 */

export const TAURUS_VAULT_STORE_URL =
  "https://chromewebstore.google.com/detail/taurus-vault/jelaccmjgipfegedpbdlgmmhikjhmnlo";

/** DRAW/REPAY principal in sats: credit units times CREDIT_UNIT_SATS. */
export function livePrincipalSats(amountUnits: number, creditUnitSats: number): number {
  return Math.abs(Math.trunc(amountUnits)) * creditUnitSats;
}

export type TachiNetwork = "signet" | "regtest";

export type TachiAccountInfo = {
  fingerprint?: string;
  accountPath?: string;
  accountXpub?: string;
  addressType?: string;
  network?: string;
  address?: string;
  publicKeyHex?: string;
  xOnlyHex: string;
  vaultAddress?: string;
};

export type SignLedgerTransferResult = {
  signedTachiTxHex: string;
  txHash?: string;
  from: string;
  changeSats?: string;
};

export type TachiProvider = {
  isTachi?: boolean;
  version?: string;
  connect: (params?: { network?: TachiNetwork; appName?: string }) => Promise<{ accepted?: boolean; origin?: string }>;
  getAccountInfo: () => Promise<TachiAccountInfo>;
  signLedgerTransfer: (params: {
    to: string;
    amountSats: string;
    feeSats: string;
    memo?: string;
  }) => Promise<SignLedgerTransferResult>;
};

export class TaurusVaultError extends Error {
  readonly code: string;
  readonly installUrl?: string;

  constructor(message: string, code: string, installUrl?: string) {
    super(message);
    this.name = "TaurusVaultError";
    this.code = code;
    this.installUrl = installUrl;
  }
}

type WindowWithTachi = Window & { tachi?: TachiProvider };

export function getTachiProvider(win: WindowWithTachi | undefined = typeof window === "undefined" ? undefined : window): TachiProvider | null {
  const provider = win?.tachi;
  if (!provider || typeof provider.signLedgerTransfer !== "function") return null;
  return provider;
}

export function isTaurusVaultInstalled(win?: WindowWithTachi): boolean {
  return getTachiProvider(win) !== null;
}

function errorCode(error: unknown): string {
  if (error && typeof error === "object" && "code" in error && typeof (error as { code: unknown }).code === "string") {
    return (error as { code: string }).code;
  }
  return "INTERNAL";
}

function errorMessage(error: unknown): string {
  if (error instanceof Error && error.message) return error.message;
  if (error && typeof error === "object" && "message" in error && typeof (error as { message: unknown }).message === "string") {
    return (error as { message: string }).message;
  }
  return String(error ?? "Taurus Vault request failed");
}

export function describeTaurusVaultError(error: unknown): TaurusVaultError {
  if (error instanceof TaurusVaultError) return error;
  const code = errorCode(error);
  const message = errorMessage(error);
  if (code === "USER_REJECTED" || /user rejected/i.test(message)) {
    return new TaurusVaultError("Taurus Vault request was cancelled. No transaction was signed.", "USER_REJECTED");
  }
  if (/cannot pay your own account/i.test(message)) {
    return new TaurusVaultError(
      "Taurus Vault refused this payment because live draws pay the borrower key. Paste a CLI-signed txHex in the Advanced box instead.",
      "SELF_PAY_REFUSED",
    );
  }
  if (code === "NOT_CONNECTED") {
    return new TaurusVaultError("Connect this site in Taurus Vault, then try signing again.", "NOT_CONNECTED");
  }
  if (code === "TIMEOUT") {
    return new TaurusVaultError("Taurus Vault did not answer in time. Open the extension and retry.", "TIMEOUT");
  }
  return new TaurusVaultError(message, code);
}

function requireXonly(value: string, label: string): string {
  const clean = value.trim().toLowerCase();
  if (!/^[0-9a-f]{64}$/.test(clean)) {
    throw new TaurusVaultError(`${label} must be a 64-hex x-only public key`, "BAD_REQUEST");
  }
  return clean;
}

function requirePositiveSats(value: number, label: string): string {
  if (!Number.isInteger(value) || value <= 0) {
    throw new TaurusVaultError(`${label} must be a positive whole number of sats`, "BAD_REQUEST");
  }
  return String(value);
}

export async function connectTaurusVault(options: {
  network: string;
  provider?: TachiProvider | null;
}): Promise<{ provider: TachiProvider; account: TachiAccountInfo }> {
  const provider = options.provider ?? getTachiProvider();
  if (!provider) {
    throw new TaurusVaultError(
      "Taurus Vault is not installed in this browser. Install the extension, then reload this page.",
      "NOT_INSTALLED",
      TAURUS_VAULT_STORE_URL,
    );
  }
  if (options.network !== "signet" && options.network !== "regtest") {
    throw new TaurusVaultError(
      "Taurus Vault signs signet and regtest only. This deployment is not on a network the extension supports.",
      "BAD_NETWORK",
    );
  }
  try {
    await provider.connect({ network: options.network, appName: "DrawBound" });
    const account = await provider.getAccountInfo();
    const xOnlyHex = requireXonly(account.xOnlyHex ?? "", "Taurus Vault account");
    if (account.network && account.network !== options.network) {
      throw new TaurusVaultError(
        `Taurus Vault is on ${account.network}, but this terminal is on ${options.network}. Switch the extension network and retry.`,
        "BAD_NETWORK",
      );
    }
    return { provider, account: { ...account, xOnlyHex } };
  } catch (error) {
    throw describeTaurusVaultError(error);
  }
}

/**
 * Ask the extension to sign a live DRAW or REPAY ledger transfer.
 *
 * DRAW pays the connected vault user key (the borrower x-only pubkey).
 * REPAY pays the configured lender x-only pubkey.
 */
export async function signLiveLedgerTransfer(input: {
  action: "DRAW" | "REPAY";
  amountSats: number;
  feeSats: number;
  network: string;
  lenderXonlyPubkey?: string | null;
  provider?: TachiProvider | null;
}): Promise<{ txHex: string; from: string; to: string }> {
  const { provider, account } = await connectTaurusVault({ network: input.network, provider: input.provider });
  const borrower = account.xOnlyHex;
  let to: string;
  if (input.action === "DRAW") {
    to = borrower;
  } else {
    if (!input.lenderXonlyPubkey) {
      throw new TaurusVaultError(
        "Live repay is not configured: the lender public key is missing on this server.",
        "LENDER_UNCONFIGURED",
      );
    }
    to = requireXonly(input.lenderXonlyPubkey, "Lender public key");
    if (to === borrower) {
      throw new TaurusVaultError(
        "The connected Taurus Vault account is the lender key. Repay must pay a different lender account.",
        "BAD_REQUEST",
      );
    }
  }

  try {
    const signed = await provider.signLedgerTransfer({
      to,
      amountSats: requirePositiveSats(input.amountSats, "amountSats"),
      feeSats: requirePositiveSats(input.feeSats, "feeSats"),
      memo: input.action === "DRAW" ? "DrawBound live draw" : "DrawBound live repay",
    });
    const txHex = typeof signed?.signedTachiTxHex === "string" ? signed.signedTachiTxHex.trim().toLowerCase() : "";
    if (!/^[0-9a-f]+$/.test(txHex) || txHex.length < 120 || txHex.length % 2 !== 0) {
      throw new TaurusVaultError("Taurus Vault did not return a signed transaction hex.", "BAD_RESPONSE");
    }
    const from = requireXonly(String(signed.from ?? ""), "Signed transaction signer");
    if (from !== borrower) {
      throw new TaurusVaultError(
        "The extension signed with a different account than the one connected to this page.",
        "ACCOUNT_MISMATCH",
      );
    }
    return { txHex, from, to };
  } catch (error) {
    throw describeTaurusVaultError(error);
  }
}
