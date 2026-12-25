import { describe, expect, it, vi } from "vitest";
import {
  connectTaurusVault,
  describeTaurusVaultError,
  getTachiProvider,
  livePrincipalSats,
  signLiveLedgerTransfer,
  TAURUS_VAULT_STORE_URL,
  type TachiProvider,
} from "@/lib/wallet/taurus-vault";
import { liveSigningFeeSats, publicLiveSigningConfig } from "@/lib/tachi/live-signing";

const BORROWER = "11".repeat(32);
const LENDER = "22".repeat(32);
const SIGNED_HEX = `02000000000101${"ab".repeat(80)}`;

function stubProvider(overrides: Partial<TachiProvider> = {}): TachiProvider {
  return {
    connect: vi.fn(async () => ({ accepted: true, origin: "http://localhost" })),
    getAccountInfo: vi.fn(async () => ({ xOnlyHex: BORROWER, network: "signet" })),
    signLedgerTransfer: vi.fn(async () => ({
      signedTachiTxHex: SIGNED_HEX,
      txHash: "aa".repeat(32),
      from: BORROWER,
      changeSats: "500",
    })),
    ...overrides,
  };
}

describe("Taurus Vault browser provider", () => {
  it("detects window.tachi only when signLedgerTransfer is present", () => {
    expect(getTachiProvider({} as Window)).toBeNull();
    expect(getTachiProvider({ tachi: { connect: async () => ({}) } } as unknown as Window)).toBeNull();
    const provider = stubProvider();
    expect(getTachiProvider({ tachi: provider } as unknown as Window)).toBe(provider);
  });

  it("computes DRAW and REPAY principal as units times CREDIT_UNIT_SATS", () => {
    expect(livePrincipalSats(100, 10)).toBe(1000);
    expect(livePrincipalSats(25, 10)).toBe(250);
  });

  it("signs a repay to the lender x-only key with string sat amounts", async () => {
    const provider = stubProvider();
    const signed = await signLiveLedgerTransfer({
      action: "REPAY",
      amountSats: 1000,
      feeSats: 1000,
      network: "signet",
      lenderXonlyPubkey: LENDER,
      provider,
    });
    expect(provider.connect).toHaveBeenCalledWith({ network: "signet", appName: "DrawBound" });
    expect(provider.signLedgerTransfer).toHaveBeenCalledWith({
      to: LENDER,
      amountSats: "1000",
      feeSats: "1000",
      memo: "DrawBound live repay",
    });
    expect(signed).toEqual({ txHex: SIGNED_HEX, from: BORROWER, to: LENDER });
  });

  it("requests a draw payment to the connected borrower x-only key", async () => {
    const provider = stubProvider();
    const signed = await signLiveLedgerTransfer({
      action: "DRAW",
      amountSats: 1000,
      feeSats: 1000,
      network: "signet",
      provider,
    });
    expect(provider.signLedgerTransfer).toHaveBeenCalledWith({
      to: BORROWER,
      amountSats: "1000",
      feeSats: "1000",
      memo: "DrawBound live draw",
    });
    expect(signed.to).toBe(BORROWER);
  });

  it("asks the user to install the extension when window.tachi is missing", async () => {
    await expect(connectTaurusVault({ network: "signet", provider: null })).rejects.toMatchObject({
      code: "NOT_INSTALLED",
      installUrl: TAURUS_VAULT_STORE_URL,
    });
  });

  it("maps a user cancel to a non-broadcasting cancelled state", () => {
    const cancelled = describeTaurusVaultError({ code: "USER_REJECTED", message: "user rejected the request" });
    expect(cancelled.code).toBe("USER_REJECTED");
    expect(cancelled.message).toMatch(/cancelled/i);
  });

  it("maps the extension self-pay refusal so DRAW can fall back to pasted txHex", () => {
    const refused = describeTaurusVaultError({
      code: "BAD_REQUEST",
      message: "tachi_signLedgerTransfer: cannot pay your own account",
    });
    expect(refused.code).toBe("SELF_PAY_REFUSED");
    expect(refused.message).toMatch(/paste a CLI-signed txHex/i);
  });
});

describe("public live signing config", () => {
  it("caps the extension fee and never includes secret material", () => {
    expect(liveSigningFeeSats(5000)).toBe(1000);
    expect(liveSigningFeeSats(500)).toBe(500);
    process.env.LIVE_TACHI_ENABLED = "true";
    process.env.PROOF_MODE = "live";
    process.env.LENDER_XONLY_PUBKEY = LENDER;
    process.env.SESSION_SECRET = "s".repeat(48);
    try {
      const config = publicLiveSigningConfig();
      expect(config?.lenderXonlyPubkey).toBe(LENDER);
      expect(JSON.stringify(config)).not.toMatch(/SESSION_SECRET|ssss/);
    } finally {
      delete process.env.LIVE_TACHI_ENABLED;
      delete process.env.PROOF_MODE;
      delete process.env.LENDER_XONLY_PUBKEY;
      delete process.env.SESSION_SECRET;
    }
  });
});
