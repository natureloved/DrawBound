import { describe, expect, it } from "vitest";
import { FixtureTachiAdapter } from "@/lib/tachi/fixture-adapter";

describe("fixture adapter contract", () => {
  it("creates a TAURUS-style vault reference and transition receipts", async () => {
    const adapter = new FixtureTachiAdapter();
    await expect(adapter.createVault({ owner: "demo", collateralSats: 5000 })).resolves.toMatchObject({ vaultRef: expect.stringContaining("vault:taurus") });
    await expect(adapter.submitCreditTransition({ positionId: "p", action: "DRAW", amount: 100 })).resolves.toMatchObject({ transitionRef: expect.stringContaining("satvm:fixture") });
  });

});
