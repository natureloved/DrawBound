import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import {
  FRESH_DEMO_LABEL,
  initialVaultInput,
  LIVE_VAULT_PRESET_LABEL,
  liveVaultPreset,
  noticeAfterLivePreset,
  OWN_POSITION_DEMO_LABEL,
  showConnectedFixtureDemoSwitch,
  VaultConnectPresets,
} from "@/app/vault/connect-presets";
import { isPublicLiveShowcaseVault, publicLiveVaultRef } from "@/lib/public-live-vault";

const SIGNET = "tb1p9kkv8c66zf8qsz9kd9nq2n3fxrytcrde8cae8qzu9ahwlfv92fyqa4mzx3";
const OTHER_SIGNET = "tb1pg9pp730v2mjw6833kgvmkmn7l35whpyzaxsljzyn537cjyyn3j8qtw7lsv";
const MAINNET = "bc1p0xlxvlhemja6c4dqv22uapctqupfhlxm9h8z3k2e72q4k9hcz7vqzk5jj0";
const REGTEST = "bcrt1pqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqm3usuw";
const PRIVATE_KEY = "11".repeat(32);
const BEARER = "oracle-bearer-token-must-not-reach-the-browser-ever";

const env = (over: Record<string, string | undefined>): NodeJS.ProcessEnv => over as NodeJS.ProcessEnv;

function renderPresets(props: {
  isLive: boolean;
  liveVaultRef?: string;
  generating?: boolean;
  connecting?: boolean;
  onLoadLive?: (preset: { vaultInput: string; connectError: null }) => void;
}) {
  return renderToStaticMarkup(
    createElement(VaultConnectPresets, {
      isLive: props.isLive,
      liveVaultRef: props.liveVaultRef,
      generating: props.generating ?? false,
      connecting: props.connecting ?? false,
      onFreshVault: () => {},
      onDemoVault: () => {},
      onLoadLive: props.onLoadLive ?? (() => {}),
    }),
  );
}

describe("public live vault reference", () => {
  it("reads TACHI_VAULT_REF and canonicalizes a public P2TR address", () => {
    expect(publicLiveVaultRef(env({ TACHI_VAULT_REF: `  ${SIGNET.toUpperCase()}  `, ALLOWED_VAULT_REFS: OTHER_SIGNET }))).toBe(SIGNET);
  });

  it("falls back to the first ALLOWED_VAULT_REFS entry when TACHI_VAULT_REF is unset", () => {
    expect(publicLiveVaultRef(env({ ALLOWED_VAULT_REFS: ` , ${OTHER_SIGNET}, ${SIGNET}` }))).toBe(OTHER_SIGNET);
    expect(publicLiveVaultRef(env({ TACHI_VAULT_REF: "   ", ALLOWED_VAULT_REFS: SIGNET }))).toBe(SIGNET);
  });

  it("does not skip an invalid first allowlist entry", () => {
    expect(publicLiveVaultRef(env({ ALLOWED_VAULT_REFS: `${PRIVATE_KEY}, ${SIGNET}` }))).toBeUndefined();
  });

  it("does not fall back when TACHI_VAULT_REF is set to a non-address", () => {
    expect(publicLiveVaultRef(env({ TACHI_VAULT_REF: PRIVATE_KEY, ALLOWED_VAULT_REFS: SIGNET }))).toBeUndefined();
    expect(publicLiveVaultRef(env({ TACHI_VAULT_REF: "vault:taurus:signet:drawbound-demo", ALLOWED_VAULT_REFS: SIGNET }))).toBeUndefined();
  });

  it("returns nothing when both vault settings are empty", () => {
    expect(publicLiveVaultRef(env({}))).toBeUndefined();
    expect(publicLiveVaultRef(env({ TACHI_VAULT_REF: "", ALLOWED_VAULT_REFS: " , " }))).toBeUndefined();
  });

  it("keeps the address on the configured network", () => {
    expect(publicLiveVaultRef(env({ TACHI_VAULT_REF: MAINNET }))).toBeUndefined();
    expect(publicLiveVaultRef(env({ TACHI_NETWORK: "mainnet", TACHI_VAULT_REF: MAINNET }))).toBe(MAINNET);
    expect(publicLiveVaultRef(env({ TACHI_NETWORK: "regtest", TACHI_VAULT_REF: REGTEST }))).toBe(REGTEST);
    expect(publicLiveVaultRef(env({ TACHI_NETWORK: "mainnet", ALLOWED_VAULT_REFS: SIGNET }))).toBeUndefined();
  });

  it("recognizes only the published showcase address", () => {
    const source = env({ TACHI_VAULT_REF: SIGNET, ALLOWED_VAULT_REFS: OTHER_SIGNET });
    expect(isPublicLiveShowcaseVault(SIGNET, source)).toBe(true);
    expect(isPublicLiveShowcaseVault(SIGNET.toUpperCase(), source)).toBe(true);
    expect(isPublicLiveShowcaseVault(OTHER_SIGNET, source)).toBe(false);
  });

  it("never returns private keys or secret tokens", () => {
    const source = env({
      TACHI_VAULT_REF: SIGNET,
      ALLOWED_VAULT_REFS: OTHER_SIGNET,
      SESSION_SECRET: PRIVATE_KEY,
      ADMIN_TOKEN: BEARER,
      HAT_ORACLE_AUTH_TOKEN: BEARER,
      ORACLE_PRIVATE_KEY: PRIVATE_KEY,
    });
    const ref = publicLiveVaultRef(source);
    expect(ref).toBe(SIGNET);
    const serialized = JSON.stringify(ref);
    for (const secret of [PRIVATE_KEY, BEARER]) {
      expect(serialized.includes(secret)).toBe(false);
    }
  });
});

describe("vault connect presets", () => {
  it("pre-fills an empty live input and leaves a typed value alone", () => {
    expect(initialVaultInput({ isLive: true, liveVaultRef: SIGNET })).toBe(SIGNET);
    expect(initialVaultInput({ isLive: true, liveVaultRef: SIGNET, current: "" })).toBe(SIGNET);
    expect(initialVaultInput({ isLive: true, liveVaultRef: SIGNET, current: "  tb1p-typed  " })).toBe("  tb1p-typed  ");
    expect(initialVaultInput({ isLive: true })).toBe("");
  });

  it("leaves the fixture input empty even when a live address is configured", () => {
    expect(initialVaultInput({ isLive: false, liveVaultRef: SIGNET })).toBe("");
    expect(initialVaultInput({ isLive: false, liveVaultRef: SIGNET, current: "typed" })).toBe("typed");
  });

  it("loads the live address and clears the prior connect error", () => {
    const prior = "Vault is not in ALLOWED_VAULT_REFS; refusing connection";
    const next = liveVaultPreset(SIGNET);
    expect(next).toEqual({ vaultInput: SIGNET, connectError: null });
    expect(next.connectError).not.toBe(prior);
    const denial = { tone: "deny" as const, text: prior };
    expect(noticeAfterLivePreset(denial)).toBeNull();
    expect(noticeAfterLivePreset({ tone: "allow", text: "Connected" })).toEqual({ tone: "allow", text: "Connected" });
    expect(noticeAfterLivePreset(null)).toBeNull();
  });

  it("shows Load Live Signet Vault in live mode and hides the fixture demos", () => {
    const html = renderPresets({ isLive: true, liveVaultRef: SIGNET });
    expect(html).toContain(LIVE_VAULT_PRESET_LABEL);
    expect(html).not.toContain("Fresh Demo Vault");
    expect(html).not.toContain(OWN_POSITION_DEMO_LABEL);
    expect(renderPresets({ isLive: true })).toBe("");
  });

  it("keeps both fixture demo buttons when live mode is off", () => {
    const html = renderPresets({ isLive: false, liveVaultRef: SIGNET });
    expect(html).toContain(FRESH_DEMO_LABEL);
    expect(html).toContain(OWN_POSITION_DEMO_LABEL);
    expect(html).not.toContain(LIVE_VAULT_PRESET_LABEL);
    expect(renderPresets({ isLive: false, generating: true })).toContain("Generating...");
  });

  it("hides the connected fresh-demo switch in live mode", () => {
    expect(showConnectedFixtureDemoSwitch(true)).toBe(false);
    expect(showConnectedFixtureDemoSwitch(false)).toBe(true);
  });
});

describe("vault page runtime read", () => {
  it("reads the public vault address only after connection()", () => {
    const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
    const runtime = readFileSync(path.join(root, "src/lib/runtime-mode.ts"), "utf8");
    const fn = runtime.slice(runtime.indexOf("export async function readVaultConnectConfig"));
    const connectionAt = fn.indexOf("await connection()");
    const readAt = fn.indexOf("publicLiveVaultRef()");
    const openAt = fn.indexOf("allowAnySignetVault");
    expect(connectionAt).toBeGreaterThanOrEqual(0);
    expect(readAt).toBeGreaterThan(connectionAt);
    expect(openAt).toBeGreaterThan(connectionAt);

    const page = readFileSync(path.join(root, "src/app/vault/page.tsx"), "utf8");
    expect(page).toContain("readVaultConnectConfig");
    expect(page).toContain("liveVaultRef={liveVaultRef}");
    expect(page).toContain("allowAnySignetVault={allowAnySignetVault}");
    expect(page).toContain("liveSigning={liveSigning}");
    expect(page).toContain("initialMaxTestSats={maxTestSats}");
    expect(page).toContain("initialNetwork={network}");
    expect(page.includes("\u2014")).toBe(false);

    const terminal = readFileSync(path.join(root, "src/app/vault/vault-terminal.tsx"), "utf8");
    expect(terminal).toContain("Sign with Taurus Vault");
    expect(terminal).toContain("TAURUS_VAULT_STORE_URL");
    expect(terminal).toContain("Paste the real signed transaction hex from the Taurus wallet");
    expect(terminal.includes("\u2014")).toBe(false);
    expect(terminal).not.toMatch(/vercel\.app/i);
  });
});

describe("live Draw button hierarchy", () => {
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
  const terminal = readFileSync(path.join(root, "src/app/vault/vault-terminal.tsx"), "utf8");
  const drawControls = terminal.slice(
    terminal.indexOf("Taurus Vault signing"),
    terminal.indexOf('aria-label="Partial repay amount in credit units"'),
  );
  const repayControls = terminal.slice(terminal.indexOf('aria-label="Partial repay amount in credit units"'));
  const pasteButtonLabel = "Submit pasted txHex for";
  const taurusDrawButtonLabel = '{signingWallet ? "Waiting for Taurus Vault..." : "Sign with Taurus Vault"}';

  it("makes Submit pasted txHex the primary live Draw button", () => {
    const pasteAt = drawControls.indexOf(pasteButtonLabel);
    const taurusAt = drawControls.indexOf(taurusDrawButtonLabel);
    expect(pasteAt).toBeGreaterThanOrEqual(0);
    expect(taurusAt).toBeGreaterThan(pasteAt);

    const pasteButton = drawControls.slice(drawControls.lastIndexOf("<button", pasteAt), pasteAt);
    expect(pasteButton).toContain("btn-primary");
    expect(pasteButton).not.toContain("btn-ghost");
    expect(pasteButton).toContain("onClick={handleDraw}");
  });

  it("keeps Sign with Taurus Vault as the secondary live Draw button", () => {
    const taurusAt = drawControls.indexOf(taurusDrawButtonLabel);
    expect(taurusAt).toBeGreaterThanOrEqual(0);
    const taurusButton = drawControls.slice(drawControls.lastIndexOf("<button", taurusAt), taurusAt);
    expect(taurusButton).toContain("btn-ghost");
    expect(taurusButton).not.toContain("btn-primary");
    expect(taurusButton).toContain('signWithTaurusVault("DRAW"');
    expect(drawControls).toContain("Sign with Taurus Vault");
  });

  it("explains that pasted txHex is the primary live draw path while draws are self-funded", () => {
    expect(drawControls).toContain("Pasting a signed txHex is the primary live draw path while draws are self-funded");
    expect(drawControls).toContain("Taurus Vault 1.5.0 refuses self-transfers to the signer&apos;s own key");
    expect(drawControls.includes("\u2014")).toBe(false);
    expect(drawControls).not.toMatch(/vercel\.app/i);
  });

  it("leaves the live Repay Taurus buttons unchanged", () => {
    expect(repayControls).toContain("Sign repay with Taurus Vault");
    expect(repayControls).toContain("Sign repay all with Taurus Vault");
    expect(repayControls).toContain('className="btn-primary w-full py-3 px-4 rounded-lg text-xs font-mono text-center"');
    expect(repayControls).toContain('signWithTaurusVault("REPAY"');
    const repayPartialAt = repayControls.indexOf("Sign repay with Taurus Vault");
    const repayAllAt = repayControls.indexOf("Sign repay all with Taurus Vault");
    const repayPartialButton = repayControls.slice(repayControls.lastIndexOf("<button", repayPartialAt), repayPartialAt);
    const repayAllButton = repayControls.slice(repayControls.lastIndexOf("<button", repayAllAt), repayAllAt);
    expect(repayPartialButton).toContain("btn-primary");
    expect(repayAllButton).toContain("btn-primary");
  });
});

describe("source has no em dash", () => {
  it("keeps U+2014 out of src", () => {
    const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
    const offenders: string[] = [];
    const walk = (dir: string) => {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const absolute = path.join(dir, entry.name);
        if (entry.isDirectory()) {
          walk(absolute);
          continue;
        }
        if (!/\.(ts|tsx|js|jsx|mjs|css|json)$/.test(entry.name) || !statSync(absolute).isFile()) continue;
        if (readFileSync(absolute, "utf8").includes("\u2014")) offenders.push(path.relative(root, absolute));
      }
    };
    walk(root);
    expect(offenders).toEqual([]);
  });
});
