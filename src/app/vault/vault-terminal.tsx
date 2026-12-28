"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import Link from "next/link";
import type { CreditPosition, DecisionReceipt } from "@/lib/domain/types";
import type { TachiReadOnlySnapshot } from "@/lib/tachi/read-only";
import { explorerTxUrl, txHashFromTransitionRef } from "@/lib/tachi/explorer";
import { AnimatePresence, motion, useReducedMotion } from "motion/react";
import { generateSessionKeypair, sessionKeypairFromPrivate, signCanonical } from "@/lib/wallet/canonical";
import { signTransitionRequest } from "@/lib/wallet/transition-builder";
import type { LiveSigningPublicConfig } from "@/lib/tachi/live-signing";
import {
  describeTaurusVaultError,
  getTachiProvider,
  isTaurusVaultInstalled,
  livePrincipalSats,
  signLiveLedgerTransfer,
  TAURUS_VAULT_STORE_URL,
} from "@/lib/wallet/taurus-vault";
import { LogoMark } from "@/components/logo-mark";
import { ProofSlider } from "@/components/proof-slider";
import {
  initialVaultInput,
  noticeAfterLivePreset,
  showConnectedFixtureDemoSwitch,
  VaultConnectPresets,
} from "./connect-presets";
import {
  DRAW_PRESET_UNITS,
  liveSignetDrawCapHelperText,
  liveSignetDrawOffer,
} from "@/lib/live-draw-cap";

/**
 * Vault terminal: self-custodial session flow.
 *
 * The browser generates an ephemeral Schnorr keypair on connect, registers the
 * public key with the server, and signs every draw/repay/unlock over the
 * canonical message DrawBound:v1:<positionId>:<vaultRef>:<action>:<amount>:<nonce>.
 * The private key never leaves this device. In LIVE mode, actions additionally
 * require a real Taurus-signed txHex: either from the Taurus Vault extension
 * or pasted into the Advanced box (the server refuses to broadcast anything
 * synthetic).
 */

/** Position as served, plus optional honesty fields newer APIs may add. */
type PositionView = CreditPosition & {
  collateralBasis?: "modeled" | "locked" | "live-chain-read" | string;
  modeledCollateralSats?: number;
  lockedSats?: number | null;
  creditUnitSats?: number;
  proofBasis?: string;
  principalUnits?: number;
  accruedInterestUnits?: number;
  totalDebtUnits?: number;
  issuedCreditUnits?: number;
  loanTerms?: { preset: string; interestRateBps: number; termDays: number; maturityAt: string; scheduleKind: string };
};

type CreditView = {
  ticker?: string;
  terms?: {
    preset: string;
    interestRateBps: number;
    termDays: number;
    scheduleKind: string;
    openedAt: string;
    maturityAt: string;
  } | null;
  serverTerms?: {
    preset: string;
    interestRateBps: number;
    termDays: number;
    scheduleKind: string;
  };
  schedule?: Array<{
    index: number;
    kind: string;
    dueAt: string;
    principalDueUnits: number;
    interestDueUnits: number;
    totalDueUnits: number;
    status: string;
  }>;
  reserves?: {
    collateralSats: number;
    issuedCreditUnits: number;
    principalUnits: number;
    accruedInterestUnits: number;
    outstandingObligationUnits: number;
    outstandingObligationSats: number;
    ltvBps: number;
    healthBps: number;
    reserveRatioBps: number;
    minHealthBps: number;
    liquidationHealthBps: number;
  };
  defaultTrigger?: string | null;
  recourse?: {
    trigger: string;
    claimUnits: number;
    penaltyUnits: number;
    settledUnits: number;
    status: string;
  } | null;
  timelock?: {
    csvBlocks: number;
    startedAt?: string;
    availableAt?: string;
    blocksRemaining?: number;
    status: string;
    path: string;
  };
  payoffUnits?: number;
};

type ApiResult = {
  position?: PositionView;
  credit?: CreditView | null;
  lockedSats?: number | null;
  liveReadOk?: boolean;
  proofBasis?: string;
  collateralBasis?: string;
  modeledCollateralSats?: number;
  creditUnitSats?: number;
  demo?: boolean;
  restored?: boolean;
  ownershipVerified?: boolean;
  receipt?: DecisionReceipt;
  decision?: "ALLOW" | "DENY";
  reason?: string;
  error?: string;
  detail?: string;
  idempotent?: boolean;
  /**
   * LIVE only: the daemon accepted the broadcast but had not reported it committed
   * within LIVE_CONFIRM_TIMEOUT_MS. No ledger state was written, and the position was
   * frozen. This hash is the transaction to reconcile, so the action must not be
   * retried (the server journals it and replays the denial instead).
   */
  pendingTxHash?: string;
  reconcile?: boolean;
};

/**
 * Mirror of ReadinessReport (src/lib/tachi/readiness.ts) as served by
 * /api/tachi/diagnostics. Declared locally rather than imported: that module reads
 * server env, and this file ships to the browser.
 */
type ReadinessView = {
  mode: "live" | "fixture";
  executionReady: boolean;
  blocking: string[];
  checks: { id: string; label: string; ok: boolean; blocking: boolean; detail: string }[];
};

interface StoredSession {
  vaultRef: string;
  positionId: string;
  sessionToken: string;
  publicKey: string;
  /** Non-secret connect metadata, kept so modeled-collateral labelling
   *  survives a refresh (the positions API does not repeat it). */
  lockedSats?: number | null;
  proofBasis?: string;
  collateralBasis?: string;
  modeledCollateralSats?: number;
  creditUnitSats?: number;
  demo?: boolean;
}

/**
 * The ephemeral signing key is kept ONLY in memory (this module's scope).
 *
 * It used to be persisted to localStorage alongside the bearer session token,
 * which meant any XSS on the page could exfiltrate both and sign transitions on
 * the user's behalf. A page reload now mints a new keypair and reconnects; that
 * is the intended self-custodial trade (the server's session dies anyway on a
 * restart, since sessions are in process memory).
 */
let inMemoryPrivateKey: string | null = null;

export function rememberSessionKey(privateKey: string): void {
  inMemoryPrivateKey = privateKey;
  try {
    window.sessionStorage.setItem(TAB_SESSION_KEY, privateKey);
  } catch {
    // sessionStorage may be unavailable; in-memory key still works for this load.
  }
}

export function currentSessionKey(): string | null {
  return inMemoryPrivateKey;
}

export function forgetSessionKey(): void {
  inMemoryPrivateKey = null;
  try {
    window.sessionStorage.removeItem(TAB_SESSION_KEY);
  } catch {
    // ignore
  }
}

function restoreTabSessionKey(): string | null {
  if (inMemoryPrivateKey) return inMemoryPrivateKey;
  try {
    const stored = window.sessionStorage.getItem(TAB_SESSION_KEY);
    if (stored && /^[0-9a-fA-F]{64}$/.test(stored)) {
      inMemoryPrivateKey = stored;
      return stored;
    }
  } catch {
    // ignore
  }
  return null;
}

const SESSION_KEY = "drawbound:session";
/** Tab-scoped restore key: survives reload, never written to localStorage. */
const TAB_SESSION_KEY = "drawbound:tab-session-key";
const SESSION_HEADER = "x-drawbound-session";
const DEMO_VAULT = "tb1p9kkv8c66zf8qsz9kd9nq2n3fxrytcrde8cae8qzu9ahwlfv92fyqa4mzx3";
/**
 * Opt-in "remember this session" (P1-10): the signing key + session handle
 * are encrypted with a passphrase-derived key (PBKDF2-SHA256, 210k rounds,
 * AES-GCM-256) and kept in sessionStorage only. It survives a reload in
 * this tab and is cleared when the tab closes. It is OFF by default, the
 * private key is never written to localStorage in plaintext, and a forgotten
 * passphrase means reconnecting (there is no recovery, by design).
 */
const ENCRYPTED_SESSION_KEY = "drawbound:session-encrypted:v1";
const REMEMBER_MIN_PASSPHRASE = 12;

const b64encode = (bytes: Uint8Array) => btoa(String.fromCharCode(...bytes));
const b64decode = (text: string) => Uint8Array.from(atob(text), (c) => c.charCodeAt(0));

async function deriveRememberKey(passphrase: string, salt: Uint8Array): Promise<CryptoKey> {
  const material = await crypto.subtle.importKey("raw", new TextEncoder().encode(passphrase), "PBKDF2", false, ["deriveKey"]);
  return crypto.subtle.deriveKey(
    { name: "PBKDF2", hash: "SHA-256", salt: salt as BufferSource, iterations: 210_000 },
    material,
    { name: "AES-GCM", length: 256 },
    false,
    ["encrypt", "decrypt"],
  );
}

async function encryptRememberedSession(passphrase: string, payload: { privateKey: string; session: StoredSession }): Promise<void> {
  if (!crypto?.subtle) throw new Error("WebCrypto is unavailable here (needs HTTPS or localhost); session was not remembered");
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const key = await deriveRememberKey(passphrase, salt);
  const ciphertext = await crypto.subtle.encrypt(
    { name: "AES-GCM", iv: iv as BufferSource },
    key,
    new TextEncoder().encode(JSON.stringify(payload)),
  );
  window.sessionStorage.setItem(
    ENCRYPTED_SESSION_KEY,
    JSON.stringify({ v: 1, salt: b64encode(salt), iv: b64encode(iv), ciphertext: b64encode(new Uint8Array(ciphertext)) }),
  );
}

async function decryptRememberedSession(passphrase: string): Promise<{ privateKey: string; session: StoredSession }> {
  const raw = window.sessionStorage.getItem(ENCRYPTED_SESSION_KEY);
  if (!raw) throw new Error("No remembered session in this tab");
  const blob = JSON.parse(raw) as { salt: string; iv: string; ciphertext: string };
  const key = await deriveRememberKey(passphrase, b64decode(blob.salt));
  // AES-GCM authentication: a wrong passphrase throws here, nothing is restored.
  const plaintext = await crypto.subtle.decrypt(
    { name: "AES-GCM", iv: b64decode(blob.iv) as BufferSource },
    key,
    b64decode(blob.ciphertext) as BufferSource,
  );
  return JSON.parse(new TextDecoder().decode(plaintext)) as { privateKey: string; session: StoredSession };
}

/**
 * Client mirror of maxDrawUnits() in src/lib/domain/covenant.ts (read-only
 * reference): the tighter of the nominal credit limit and the post-draw
 * health cap floor(collateralSats * 10000 / (minHealthBps * satsPerUnit)),
 * minus debt already drawn. At 5,000 sats / 10 sats-per-unit / 125% that is
 * 400 units, not the 500-unit nominal limit (N2).
 */
function maxDrawableUnits(position: PositionView, satsPerUnit: number): number {
  const { collateralSats, creditLimitUnits, debtUnits, minHealthBps } = position;
  if (!Number.isInteger(collateralSats) || collateralSats <= 0) return 0;
  if (!Number.isInteger(minHealthBps) || minHealthBps <= 0) return 0;
  if (!Number.isInteger(satsPerUnit) || satsPerUnit <= 0) return 0;
  const healthCap = Math.floor((collateralSats * 10000) / (minHealthBps * satsPerUnit));
  const nominal = creditLimitUnits || Math.floor(collateralSats / satsPerUnit);
  const obligation = Number.isInteger(position.totalDebtUnits) ? position.totalDebtUnits! : debtUnits;
  if (position.state === "DEFAULTED" || position.state === "LIQUIDATING" || position.state === "EXITED") return 0;
  return Math.max(0, Math.min(nominal, healthCap) - obligation);
}

const formatDate = (value?: string) =>
  value
    ? new Intl.DateTimeFormat("en", {
        month: "short",
        day: "2-digit",
        hour: "2-digit",
        minute: "2-digit",
        second: "2-digit",
      }).format(new Date(value))
    : "-";

const formatHealth = (bps?: number) => (bps == null ? "-" : `${(bps / 100).toFixed(2)}%`);

export function VaultTerminal({
  initialLive,
  liveVaultRef,
  allowAnySignetVault,
  liveSigning,
  initialNetwork,
  initialMaxTestSats,
}: {
  initialLive: boolean;
  liveVaultRef?: string;
  allowAnySignetVault?: boolean;
  liveSigning?: LiveSigningPublicConfig;
  initialNetwork?: string;
  initialMaxTestSats?: number;
}) {
  const [session, setSession] = useState<StoredSession | null>(null);
  const [position, setPosition] = useState<PositionView | null>(null);
  const [receipts, setReceipts] = useState<DecisionReceipt[]>([]);
  const [adapterMode, setAdapterMode] = useState(initialLive ? "live" : "fixture");
  const [network, setNetwork] = useState(initialNetwork ?? liveSigning?.network ?? "signet");
  const [maxTestSats, setMaxTestSats] = useState(initialMaxTestSats ?? 5000);
  const [amount, setAmount] = useState("100");
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<{ tone: "allow" | "deny" | "info"; text: string; txHash?: string } | null>(null);
  const [tachiSnapshot, setTachiSnapshot] = useState<TachiReadOnlySnapshot | null>(null);
  const [tachiReadiness, setTachiReadiness] = useState<ReadinessView | null>(null);
  const [tachiBusy, setTachiBusy] = useState(false);
  const [tachiError, setTachiError] = useState<string | null>(null);
  const [vaultInput, setVaultInput] = useState(() => initialVaultInput({ isLive: initialLive, liveVaultRef }));
  const [connecting, setConnecting] = useState(false);
  const [generatingVault, setGeneratingVault] = useState(false);
  const [connectError, setConnectError] = useState<string | null>(null);
  const [ownershipChallenge, setOwnershipChallenge] = useState<{ challenge: string; nonce: string; expiresAt: string } | null>(null);
  const [ownershipAddress, setOwnershipAddress] = useState("");
  const [ownershipSignature, setOwnershipSignature] = useState("");
  const [ownershipPublicKey, setOwnershipPublicKey] = useState("");
  const [repayAmount, setRepayAmount] = useState("");
  const [rememberOptIn, setRememberOptIn] = useState(false);
  const [rememberPassphrase, setRememberPassphrase] = useState("");
  const [hasEncryptedSession, setHasEncryptedSession] = useState(false);
  const [unlockPassphrase, setUnlockPassphrase] = useState("");
  const [unlocking, setUnlocking] = useState(false);
  const [ownershipVerified, setOwnershipVerified] = useState(false);
  const [customTxHex, setCustomTxHex] = useState("");
  const [taurusInstalled, setTaurusInstalled] = useState(false);
  const [signingWallet, setSigningWallet] = useState(false);
  const [refreshingProof, setRefreshingProof] = useState(false);
  const [copiedKey, setCopiedKey] = useState<string | null>(null);
  const [nowMs, setNowMs] = useState(0);
  const [credit, setCredit] = useState<CreditView | null>(null);
  const noticeRef = useRef<HTMLDivElement | null>(null);

  const isLive = adapterMode === "live";
  // Motion consent: spring-based feedback is replaced by instant state
  // changes when the OS asks for reduced motion.
  const reduced = useReducedMotion();

  // Keeps freshness checks honest without calling Date.now() during render.
  useEffect(() => {
    const timer = setInterval(() => setNowMs(Date.now()), 5000);
    return () => clearInterval(timer);
  }, []);

  useEffect(() => {
    if (!notice) return;
    noticeRef.current?.scrollIntoView({ behavior: reduced ? "auto" : "smooth", block: "nearest" });
  }, [notice, reduced]);

  useEffect(() => {
    const sync = () => setTaurusInstalled(isTaurusVaultInstalled());
    sync();
    window.addEventListener("tachi#initialized", sync);
    return () => window.removeEventListener("tachi#initialized", sync);
  }, []);

  const authHeaders = useCallback(
    (extra?: Record<string, string>): Record<string, string> => ({
      "content-type": "application/json",
      ...(session?.sessionToken ? { [SESSION_HEADER]: session.sessionToken } : {}),
      ...extra,
    }),
    [session],
  );

  // Latest session token in a ref so refresh stays referentially stable.
  // The restore-on-mount effect depends on refresh, and a session-dependent
  // refresh would re-run restore (and re-set session) in a loop.
  const sessionTokenRef = useRef<string | null>(null);
  useEffect(() => {
    sessionTokenRef.current = session?.sessionToken ?? null;
  }, [session]);

  // tokenOverride: a string forces that token (connect, before state settles;
  // the remembered-session path keeps nothing in localStorage for refresh to
  // find); null forces no token (disconnect); undefined = in-memory session,
  // then the localStorage handle.
  const refresh = useCallback(
    async (tokenOverride?: string | null) => {
      try {
        const headers: Record<string, string> = { "content-type": "application/json" };
        let token = tokenOverride;
        if (token === undefined) {
          token = sessionTokenRef.current;
          if (!token) {
            const storedRaw = window.localStorage.getItem(SESSION_KEY);
            const stored: StoredSession | null = storedRaw ? (JSON.parse(storedRaw) as StoredSession) : null;
            token = stored?.sessionToken ?? null;
          }
        }
        if (token) headers[SESSION_HEADER] = token;
        const [p, r] = await Promise.all([
          fetch("/api/positions", { headers, cache: "no-store" }),
          fetch("/api/receipts", { headers, cache: "no-store" }),
        ]);
        if (!p.ok || !r.ok) throw new Error(`positions ${p.status} / receipts ${r.status}`);
        const positionData = await p.json();
        const receiptData = await r.json();
        setPosition(positionData.position ?? null);
        setCredit(positionData.credit ?? null);
        setAdapterMode(String(positionData.adapterMode ?? "fixture").toLowerCase());
        setReceipts(receiptData.receipts ?? []);
        setNowMs(Date.now());
      } catch {
        // background sync failure is non-fatal; the next action surfaces errors
      }
    },
    [],
  );

  // Confirm runtime mode from the health endpoint so labels stay honest if
  // the server-rendered initial mode and the live process ever diverge.
  useEffect(() => {
    let cancelled = false;
    void fetch("/api/health", { cache: "no-store" })
      .then((response) => (response.ok ? response.json() : null))
      .then((payload: { mode?: string; network?: string; policy?: { maxTestSats?: number } } | null) => {
        if (cancelled || !payload) return;
        if (payload.mode === "live" || payload.mode === "fixture") {
          setAdapterMode(payload.mode);
        }
        if (typeof payload.network === "string" && payload.network.length > 0) {
          setNetwork(payload.network);
        }
        if (typeof payload.policy?.maxTestSats === "number" && Number.isInteger(payload.policy.maxTestSats) && payload.policy.maxTestSats > 0) {
          setMaxTestSats(payload.policy.maxTestSats);
        }
      })
      .catch(() => {
        // Keep the server-rendered mode if health is unreachable.
      });
    return () => {
      cancelled = true;
    };
  }, []);

  // Restore a stored session on mount and validate it server-side.
  useEffect(() => {
    let cancelled = false;
    const restore = async () => {
      restoreTabSessionKey();
      if (window.sessionStorage.getItem(ENCRYPTED_SESSION_KEY)) {
        // Opt-in remembered session: locked until the passphrase is entered.
        setHasEncryptedSession(true);
        await refresh();
        return;
      }
      const raw = window.localStorage.getItem(SESSION_KEY);
      if (!raw) {
        await refresh();
        return;
      }
      let stored: StoredSession | null = null;
      try {
        stored = JSON.parse(raw) as StoredSession;
      } catch {
        window.localStorage.removeItem(SESSION_KEY);
        await refresh();
        return;
      }
      try {
        const res = await fetch("/api/positions", {
          headers: { [SESSION_HEADER]: stored.sessionToken },
          cache: "no-store",
        });
        if (cancelled) return;
        if (res.status === 401) {
          // Server restarted or session expired: drop it and show the connect panel.
          window.localStorage.removeItem(SESSION_KEY);
          await refresh();
          return;
        }
        if (!res.ok) return;
        const data = await res.json();
        if (cancelled) return;
        if (!data.position) {
          window.localStorage.removeItem(SESSION_KEY);
          await refresh();
          return;
        }
        setSession(stored);
        setPosition(data.position);
        setCredit(data.credit ?? null);
        setAdapterMode(String(data.adapterMode ?? "fixture").toLowerCase());
        setNowMs(Date.now());
        // A restored session is unusable for signing: the private key lives only
        // in module memory and a reload clears it. Silently restoring the session
        // here is what made "Authorize Draw" do nothing at all. The click looked
        // accepted, then submitSigned bailed out on a missing key with no visible
        // cause. Drop the stale handle so the UI shows the connect panel and the
        // user reconnects (minting a fresh keypair) instead of clicking a dead
        // button.
        if (!currentSessionKey()) {
          window.localStorage.removeItem(SESSION_KEY);
          setSession(null);
          setPosition(null);
          setNotice({
            tone: "info",
            text: "Your signing key is not available in this tab. Reconnect with the same vault. This tab restores its key after a reload. A new tab can reconnect to a debt-free public live vault; an indebted vault needs the pinned restore key or a bound BIP-322 ownership proof.",
          });
          await refresh();
          return;
        }
        const receiptsRes = await fetch("/api/receipts", { headers: { [SESSION_HEADER]: stored.sessionToken }, cache: "no-store" });
        if (receiptsRes.ok) {
          const receiptData = await receiptsRes.json();
          if (!cancelled) setReceipts(receiptData.receipts ?? []);
        }
      } catch {
        if (!cancelled) await refresh();
      }
    };
    void restore();
    return () => {
      cancelled = true;
    };
  }, [refresh]);

  const run = useCallback(
    async (path: string, body?: Record<string, unknown>) => {
      setBusy(true);
      setNotice(null);
      try {
        const response = await fetch(path, {
          method: "POST",
          headers: authHeaders(),
          body: body ? JSON.stringify(body) : undefined,
        });
        const data = (await response.json()) as ApiResult;
        if (response.status === 401 || response.status === 403) {
          setNotice({
            tone: "deny",
            text: data.detail ?? data.error ?? "Session rejected; please reconnect your vault",
          });
          if (response.status === 401) {
            window.localStorage.removeItem(SESSION_KEY);
            forgetSessionKey();
            setSession(null);
          }
          return data;
        }
        if (data.position) setPosition(data.position);
        if (data.credit) setCredit(data.credit);
        if (data.receipt) {
          setReceipts((current) =>
            data.idempotent || current.some((r) => r.id === data.receipt!.id)
              ? current
              : [data.receipt!, ...current],
          );
        }
        if (data.decision) {
          const pending = data.pendingTxHash
            ? `. Broadcast is pending on ${data.pendingTxHash.slice(0, 12)}…; do not retry, wait for it to commit (the refusal is journaled against this nonce).`
            : "";
          // Tachi integration requirement 2: every transaction triggers an
          // in-app notification with a clickable link to the transaction on
          // the Tachi Explorer. The receipt's live transitionRef carries the
          // daemon hash; a pending broadcast carries it in pendingTxHash.
          // Fixture refs carry no real hash and parse to null, so there is no link.
          const txHash = txHashFromTransitionRef(data.receipt?.transitionRef) ?? data.pendingTxHash ?? undefined;
          setNotice({
            tone: data.decision === "ALLOW" ? "allow" : "deny",
            text: `${data.decision}${data.idempotent ? " (idempotent replay)" : ""}: ${data.receipt?.reason ?? data.reason ?? ""}${pending}`,
            ...(txHash ? { txHash } : {}),
          });
        } else if (data.error) {
          setNotice({ tone: "deny", text: data.detail ?? data.error });
        }
        return data;
      } catch {
        setNotice({ tone: "deny", text: "Request failed closed; no state transition applied" });
        return null;
      } finally {
        setBusy(false);
        setNowMs(Date.now());
      }
    },
    [authHeaders],
  );

  const connect = useCallback(
    async (
      ref: string,
      ownership?: {
        ownershipNonce: string;
        ownershipAddress: string;
        ownershipSignature: string;
        ownershipPublicKey?: string;
      },
    ) => {
      const vaultRef = ref.trim();
      if (!vaultRef) return;
      if (rememberOptIn && rememberPassphrase.length < REMEMBER_MIN_PASSPHRASE) {
        setConnectError(`Remember-passphrase must be at least ${REMEMBER_MIN_PASSPHRASE} characters, or untick "remember this session".`);
        return;
      }
      setConnecting(true);
      setConnectError(null);
      try {
        // Reuse the tab-scoped restore key after a reload so an indebted owner
        // can reconnect without a 403. A fresh visit still mints a new key.
        const restoredKey = restoreTabSessionKey();
        const keypair = restoredKey ? sessionKeypairFromPrivate(restoredKey) : generateSessionKeypair();
        const challengeRes = await fetch("/api/wallet/challenge", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ vaultRef, sessionPublicKey: keypair.publicKey }),
        });
        const challengeData = await challengeRes.json().catch(() => ({}));
        const possession = (challengeData as { possession?: { challenge: string; nonce: string } }).possession;
        if (!challengeRes.ok || !possession) {
          throw new Error("Could not obtain a session-key possession challenge; connect refused");
        }
        const response = await fetch("/api/wallet/connect", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            vaultRef,
            sessionPublicKey: keypair.publicKey,
            possessionNonce: possession.nonce,
            possessionSignature: signCanonical(possession.challenge, keypair.privateKey),
            ...(ownership ?? {}),
          }),
        });
        const data = await response.json().catch(() => ({}));
        if (!response.ok) throw new Error((data as ApiResult).detail ?? (data as ApiResult).error ?? "Wallet connection failed");
        const connectData = data as ApiResult;
        if (connectData.credit) setCredit(connectData.credit);
        const stored: StoredSession = {
          vaultRef,
          positionId: String(connectData.position?.id ?? ""),
          sessionToken: String((data as { sessionToken?: string }).sessionToken ?? ""),
          publicKey: keypair.publicKey,
          lockedSats: connectData.lockedSats ?? connectData.position?.lockedSats ?? null,
          proofBasis: connectData.proofBasis ?? connectData.position?.proofBasis,
          collateralBasis: connectData.collateralBasis ?? connectData.position?.collateralBasis,
          modeledCollateralSats: connectData.modeledCollateralSats ?? connectData.position?.modeledCollateralSats,
          creditUnitSats: connectData.creditUnitSats ?? connectData.position?.creditUnitSats,
          demo: connectData.demo ?? connectData.position?.demo,
        };
        if (!stored.sessionToken) throw new Error("Server did not return a session token");
        rememberSessionKey(keypair.privateKey);
        if (rememberOptIn) {
          // Opt-in only: key + handle encrypted under the passphrase in
          // sessionStorage; nothing secret touches localStorage.
          try {
            await encryptRememberedSession(rememberPassphrase, { privateKey: keypair.privateKey, session: stored });
            window.localStorage.removeItem(SESSION_KEY);
            setHasEncryptedSession(true);
          } catch (rememberError) {
            window.localStorage.setItem(SESSION_KEY, JSON.stringify(stored));
            setConnectError(
              rememberError instanceof Error ? rememberError.message : "Session could not be remembered; it will end on reload.",
            );
          }
          setRememberPassphrase("");
        } else {
          // Default: only the non-secret session handle is persisted; the
          // private key stays in memory (see rememberSessionKey).
          window.sessionStorage.removeItem(ENCRYPTED_SESSION_KEY);
          setHasEncryptedSession(false);
          window.localStorage.setItem(SESSION_KEY, JSON.stringify(stored));
        }
        setSession(stored);
        setOwnershipVerified(Boolean((data as { ownershipVerified?: boolean }).ownershipVerified));
        setOwnershipChallenge(null);
        setOwnershipSignature("");
        setNotice({
          tone: "allow",
          text: (data as { restored?: boolean }).restored
            ? `Session restored for vault · ownership: ${(data as { ownershipVerified?: boolean }).ownershipVerified ? "VERIFIED" : "unproven"}`
            : `Connected · ownership: ${(data as { ownershipVerified?: boolean }).ownershipVerified ? "VERIFIED (BIP-322)" : "unproven"} · locked on chain: ${connectData.lockedSats?.toLocaleString() ?? "n/a"} sats${connectData.position && connectData.lockedSats != null && connectData.position.collateralSats !== connectData.lockedSats ? ` · modeled collateral ${connectData.position.collateralSats.toLocaleString()} sats (fixture)` : ""}`,
        });
        await refresh(stored.sessionToken);
      } catch (error) {
        const message = error instanceof Error ? error.message : "Wallet connection failed";
        setConnectError(message);
        setNotice({ tone: "deny", text: message });
      } finally {
        setConnecting(false);
      }
    },
    [refresh, rememberOptIn, rememberPassphrase],
  );

  const handleFreshVault = useCallback(async () => {
    setGeneratingVault(true);
    setConnectError(null);
    try {
      const res = await fetch("/api/wallet/fresh-vault");
      if (res.ok) {
        const data = await res.json();
        if (typeof data.vaultRef === "string" && data.vaultRef) {
          setVaultInput(data.vaultRef);
          void connect(data.vaultRef);
          return;
        }
      }
      setConnectError("Fresh vault generation failed; no vault was substituted. Try again or paste a vault reference.");
      setNotice({ tone: "deny", text: "Fresh vault generation failed; the shared demo vault was not substituted." });
    } catch {
      setConnectError("Fresh vault generation failed; no vault was substituted. Try again or paste a vault reference.");
      setNotice({ tone: "deny", text: "Fresh vault generation failed; the shared demo vault was not substituted." });
    } finally {
      setGeneratingVault(false);
    }
  }, [connect]);

  const requestOwnershipChallenge = useCallback(async () => {
    const vaultRef = vaultInput.trim();
    if (!vaultRef) return;
    try {
      const response = await fetch("/api/wallet/challenge", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ vaultRef }),
      });
      const data = await response.json();
      if (!response.ok) throw new Error(data.detail ?? data.error ?? "Challenge request failed");
      setOwnershipChallenge(data);
      setNotice({ tone: "info", text: "Challenge issued. Sign it with the vault user key, then connect" });
    } catch (error) {
      setNotice({ tone: "deny", text: error instanceof Error ? error.message : "Challenge request failed" });
    }
  }, [vaultInput]);

  const disconnect = useCallback(async () => {
    try {
      await fetch("/api/wallet/disconnect", { method: "POST", headers: authHeaders() });
    } catch {
      // best effort revocation; local state is cleared regardless
    }
    window.localStorage.removeItem(SESSION_KEY);
    window.sessionStorage.removeItem(ENCRYPTED_SESSION_KEY);
    setHasEncryptedSession(false);
    setUnlockPassphrase("");
    forgetSessionKey();
    setSession(null);
    setOwnershipVerified(false);
    setPosition(null);
    setCredit(null);
    setReceipts([]);
    setNotice({ tone: "info", text: "Session disconnected; the position remains on record for this vault" });
    await refresh(null);
  }, [authHeaders, refresh]);

  const unlockRememberedSession = useCallback(async () => {
    setUnlocking(true);
    setConnectError(null);
    try {
      const { privateKey, session: stored } = await decryptRememberedSession(unlockPassphrase);
      const res = await fetch("/api/positions", {
        headers: { [SESSION_HEADER]: stored.sessionToken },
        cache: "no-store",
      });
      if (res.status === 401) {
        window.sessionStorage.removeItem(ENCRYPTED_SESSION_KEY);
        setHasEncryptedSession(false);
        throw new Error("Remembered session has expired on the server; reconnect your vault.");
      }
      if (!res.ok) throw new Error(`Could not validate remembered session (HTTP ${res.status})`);
      const data = await res.json();
      if (!data.position) throw new Error("Remembered session has no position on record; reconnect your vault.");
      rememberSessionKey(privateKey);
      setSession(stored);
      setPosition(data.position);
      setAdapterMode(String(data.adapterMode ?? "fixture").toLowerCase());
      setOwnershipVerified(Boolean(data.ownershipVerified));
      setUnlockPassphrase("");
      setNotice({ tone: "allow", text: "Remembered session unlocked for this tab." });
      const receiptsRes = await fetch("/api/receipts", { headers: { [SESSION_HEADER]: stored.sessionToken }, cache: "no-store" });
      if (receiptsRes.ok) setReceipts((await receiptsRes.json()).receipts ?? []);
    } catch (error) {
      // Chrome's AES-GCM OperationError carries an empty message, so match on
      // the error name too, and never set an empty (invisible) error.
      const raw = error instanceof Error ? `${error.name} ${error.message}`.trim() : "Unlock failed";
      setConnectError(
        /operation|decrypt|DataError/i.test(raw)
          ? "Wrong passphrase. The remembered session stays locked."
          : raw || "Unlock failed. The remembered session stays locked.",
      );
    } finally {
      setUnlocking(false);
    }
  }, [unlockPassphrase]);

  const forgetRememberedSession = useCallback(() => {
    window.sessionStorage.removeItem(ENCRYPTED_SESSION_KEY);
    setHasEncryptedSession(false);
    setUnlockPassphrase("");
    setNotice({ tone: "info", text: "Remembered session forgotten on this device." });
  }, []);

  /** Download receipts as JSON. receiptDigest is a SHA-256 of the decision
   *  record; receipts issued with a server secret also carry receiptMac
   *  (HMAC-SHA256 over the digest). The export states which applies. */
  const exportReceipts = useCallback(() => {
    const payload = {
      exportedAt: new Date().toISOString(),
      adapterMode,
      positionId: position?.id ?? session?.positionId ?? null,
      vaultRef: position?.vaultRef ?? session?.vaultRef ?? null,
      receiptDigestNote: receipts.some((r) => r.receiptMac)
        ? "receiptDigest is a SHA-256 digest of the decision record. receiptMac is an HMAC-SHA256 over that digest keyed by the server secret: it binds issuance and is verifiable only by the server, not a public signature, and does not make the receipt immutable."
        : "receiptDigest is an unsigned SHA-256 digest of the decision record; it is not a signature and does not make the receipt immutable.",
      receipts: receipts.map((r) => {
        const txHash = txHashFromTransitionRef(r.transitionRef);
        return { ...r, ...(txHash ? { explorerUrl: explorerTxUrl(txHash) } : {}) };
      }),
    };
    const url = URL.createObjectURL(new Blob([JSON.stringify(payload, null, 2)], { type: "application/json" }));
    const link = document.createElement("a");
    link.href = url;
    link.download = `drawbound-receipts-${(payload.positionId ?? "position").slice(0, 24)}.json`;
    link.click();
    URL.revokeObjectURL(url);
  }, [adapterMode, position, session, receipts]);

  const copyToClipboard = (text: string, key: string) => {
    void navigator.clipboard.writeText(text);
    setCopiedKey(key);
    setTimeout(() => setCopiedKey(null), 2000);
  };

  const checkTachi = async () => {
    setTachiBusy(true);
    setTachiError(null);
    try {
      const response = await fetch("/api/tachi/diagnostics", { headers: authHeaders(), cache: "no-store" });
      const data = (await response.json()) as TachiReadOnlySnapshot & { error?: string; detail?: string; readiness?: ReadinessView };
      if (!response.ok) throw new Error(data.detail ?? data.error ?? `Tachi read failed (HTTP ${response.status})`);
      // Unauthenticated callers get a redacted subset (no node/quorum detail);
      // keep the readiness checklist but do not render a snapshot we do not have.
      if (!data.node) {
        setTachiSnapshot(null);
        setTachiReadiness(data.readiness ?? null);
        return;
      }
      setTachiSnapshot(data);
      setTachiReadiness(data.readiness ?? null);
    } catch (error) {
      setTachiSnapshot(null);
      setTachiReadiness(null);
      // A bare "Failed to fetch" is the browser's message for a request that never
      // produced a response, which is exactly what a hung upstream read looks
      // like from out here. Name the likely cause so the user can act on it.
      const raw = error instanceof Error ? error.message : "Tachi read failed";
      const friendly = /failed to fetch|networkerror|load failed/i.test(raw)
        ? "Could not reach the Tachi daemon from this server. The node may be slow or unreachable. Retry, or check that the app's server can reach rpc-signet.tachibtc.com."
        : raw;
      setTachiError(friendly);
    } finally {
      setTachiBusy(false);
    }
  };

  const refreshLiveProof = useCallback(async () => {
    setRefreshingProof(true);
    try {
      await run("/api/proofs", { live: true });
      await refresh();
    } finally {
      setRefreshingProof(false);
    }
  }, [run, refresh]);

  /** Sign the canonical transition message with the session key and post the action. */
  const submitSigned = useCallback(
    async (path: string, action: "DRAW" | "REPAY" | "UNLOCK", actionAmount: number, txHexOverride?: string) => {
      if (!session || !position) {
        setNotice({ tone: "deny", text: "Connect your vault to authorize transitions" });
        return;
      }
      const nonce = position.nonce;
      const privateKey = currentSessionKey();
      if (!privateKey) {
        // Never a silent no-op: the button was clickable, so say why it refused
        // and what to do about it.
        window.localStorage.removeItem(SESSION_KEY);
        forgetSessionKey();
        setSession(null);
        setNotice({
          tone: "deny",
            text: "This tab's signing key is missing. Reconnect your vault to authorize the transition.",
        });
        return;
      }
      const signature = signTransitionRequest(privateKey, {
        positionId: position.id,
        vaultRef: position.vaultRef,
        action,
        amount: actionAmount,
        nonce,
      });
      const txHex = (txHexOverride ?? customTxHex).trim();
      await run(path, {
        amount: actionAmount,
        nonce,
        signature,
        ...(txHex ? { txHex } : {}),
      });
    },
    [session, position, customTxHex, run],
  );

  const signWithTaurusVault = useCallback(
    async (action: "DRAW" | "REPAY", actionAmount: number) => {
      if (!isLive) return;
      if (!liveSigning) {
        setNotice({ tone: "deny", text: "Live signing parameters are unavailable. Reload the page and retry." });
        return;
      }
      if (!getTachiProvider()) {
        setTaurusInstalled(false);
        setNotice({
          tone: "info",
          text: "Taurus Vault is not installed in this browser. Install the extension, then reload this page, or paste a signed txHex below.",
        });
        return;
      }
      setSigningWallet(true);
      setNotice({ tone: "info", text: "Review and confirm the payment in the Taurus Vault popup." });
      try {
        const signed = await signLiveLedgerTransfer({
          action,
          amountSats: livePrincipalSats(actionAmount, liveSigning.creditUnitSats),
          feeSats: liveSigning.feeSats,
          network: liveSigning.network,
          lenderXonlyPubkey: liveSigning.lenderXonlyPubkey,
        });
        setCustomTxHex(signed.txHex);
        await submitSigned(action === "DRAW" ? "/api/draw" : "/api/repay", action, actionAmount, signed.txHex);
      } catch (error) {
        const described = describeTaurusVaultError(error);
        setNotice({ tone: described.code === "USER_REJECTED" ? "info" : "deny", text: described.message });
      } finally {
        setSigningWallet(false);
      }
    },
    [isLive, liveSigning, submitSigned],
  );

  const handleDraw = () => {
    if (!position) return;
    const drawAmount = Number(amount);
    if (!Number.isInteger(drawAmount) || drawAmount <= 0) {
      setNotice({ tone: "deny", text: "Draw amount must be a positive whole number of units" });
      return;
    }
    const creditUnitSats = position.creditUnitSats ?? session?.creditUnitSats ?? liveSigning?.creditUnitSats ?? 10;
    const offer = liveSignetDrawOffer({
      healthMaxDrawable: maxDrawableUnits(position, creditUnitSats),
      amountUnits: drawAmount,
      live: isLive,
      network,
      maxTestSats,
      creditUnitSats,
    });
    if (offer.capUnits != null && drawAmount > offer.capUnits) {
      setNotice({
        tone: "deny",
        text: liveSignetDrawCapHelperText(offer.capUnits, maxTestSats, creditUnitSats),
      });
      return;
    }
    void submitSigned("/api/draw", "DRAW", drawAmount);
  };

  const handleRepay = () => {
    if (!position || !(position.totalDebtUnits ?? position.debtUnits)) return;
    void submitSigned("/api/repay", "REPAY", position.totalDebtUnits ?? position.debtUnits);
  };

  const handlePartialRepay = () => {
    if (!position || !(position.totalDebtUnits ?? position.debtUnits)) return;
    const value = Number(repayAmount);
    if (!Number.isInteger(value) || value <= 0) {
      setNotice({ tone: "deny", text: "Partial repay amount must be a positive whole number of units (repaying 0 is refused)." });
      return;
    }
    const payoff = position.totalDebtUnits ?? position.debtUnits;
    if (value > payoff) {
      setNotice({ tone: "deny", text: `Partial repay of ${value} units exceeds the ${payoff}-unit obligation; use Repay All.` });
      return;
    }
    void submitSigned("/api/repay", "REPAY", value);
  };

  const handleUnlock = () => {
    if (!position) return;
    void submitSigned("/api/unlock", "UNLOCK", 0);
  };

  const proof = position?.latestProof;
  const isFresh = proof && nowMs > 0 ? new Date(proof.expiresAt).getTime() > nowMs : false;
  const proofStatus =
    proof && proof.verification === "VERIFIED" && isFresh && proof.healthBps >= (position?.minHealthBps ?? 12500)
      ? "HEALTHY"
      : "BLOCKED";
  const amountUnits = Number(amount) || 0;
  // Sats per credit unit: API field when present, else the covenant default
  // (DEFAULT_COLLATERAL_SATS_PER_UNIT = 10 in covenant.ts).
  const satsPerUnit = position?.creditUnitSats ?? session?.creditUnitSats ?? liveSigning?.creditUnitSats ?? 10;
  const healthFloorPct = position ? position.minHealthBps / 100 : null;
  // N2: ceiling is max drawable at the health floor, not creditLimit - debt.
  // Live signet also caps each draw at floor(MAX_TEST_SATS / CREDIT_UNIT_SATS).
  const healthMaxDrawable = position ? maxDrawableUnits(position, satsPerUnit) : 0;
  const drawOffer = liveSignetDrawOffer({
    healthMaxDrawable,
    amountUnits,
    live: isLive,
    network,
    maxTestSats,
    creditUnitSats: satsPerUnit,
    presets: DRAW_PRESET_UNITS,
  });
  const maxDrawable = position ? drawOffer.maxDrawable : 0;
  const liveDrawCapUnits = drawOffer.capUnits;
  const pastProof = Boolean(position) && amountUnits > maxDrawable;
  const obligationUnits = position ? (position.totalDebtUnits ?? position.debtUnits) : 0;
  const healthAfterBps =
    position && obligationUnits + amountUnits > 0
      ? Math.round((position.collateralSats / ((obligationUnits + amountUnits) * satsPerUnit)) * 10000)
      : null;
  const sliderMaxUnits = position ? drawOffer.sliderMaxUnits : Math.max(amountUnits, 100);
  const drawPresets = drawOffer.presets;
  const liveDrawCapNote =
    liveDrawCapUnits != null ? liveSignetDrawCapHelperText(liveDrawCapUnits, maxTestSats, satsPerUnit) : null;
  // Modeled-collateral honesty (P1-5): prefer explicit API fields; otherwise
  // derive from fixture mode + locked-vs-collateral mismatch / demo flag.
  const lockedSatsKnown = position?.lockedSats ?? session?.lockedSats ?? null;
  const collateralBasis = position?.collateralBasis ?? session?.collateralBasis;
  const proofBasis = position?.proofBasis ?? session?.proofBasis;
  const modeledCollateralSats =
    position?.modeledCollateralSats ?? session?.modeledCollateralSats ?? position?.collateralSats ?? null;
  const isModeledCollateral = Boolean(
    position &&
      (collateralBasis === "modeled" ||
        proofBasis === "modeled-collateral" ||
        (!isLive &&
          (position.demo ||
            session?.demo ||
            (lockedSatsKnown != null && lockedSatsKnown !== position.collateralSats) ||
            proofBasis == null))),
  );
  const progress = useMemo(
    () => (position && position.creditLimitUnits > 0 ? Math.min(100, ((position.totalDebtUnits ?? position.debtUnits) / position.creditLimitUnits) * 100) : 0),
    [position],
  );

  return (
    <div className="min-h-screen bg-[var(--bg)] text-[var(--text)] pb-[env(safe-area-inset-bottom)]">
      {/* Ambient glows */}
      <div className="ambient-glow" style={{ width: "500px", height: "500px", background: "rgba(11,61,46,0.07)", top: "-180px", left: "-160px" }} />

      {/* Topbar */}
      <header className="fixed top-0 left-0 right-0 z-50 nav-blur pt-[env(safe-area-inset-top)] border-b border-[var(--border-soft)]">
        <div className="max-w-7xl mx-auto px-4 sm:px-6 lg:px-10 h-16 flex items-center justify-between gap-3">
          <Link href="/" className="flex items-center gap-2.5 shrink-0 group">
            <div className="vault-logo-glow">
              <LogoMark size={28} uid="Vault" />
            </div>
            <span className="text-lg font-bold tracking-tight hidden sm:inline">DrawBound</span>
            <span className="vault-badge">Vault terminal</span>
          </Link>

          <div className="flex items-center gap-2 sm:gap-3">
            <span className="inline-flex items-center gap-1.5 text-[11px] font-mono text-[var(--text-muted)] border border-[var(--border)] px-2.5 py-2 rounded-lg bg-[var(--surface)]">
              <span className="pulse-dot" />
              {isLive ? "LIVE · SIGNET" : "FIXTURE · SIMULATED"}
            </span>
            <button
              onClick={refreshLiveProof}
              disabled={refreshingProof || busy || !session}
              aria-label="Refresh loan-health proof"
              className="btn-ghost px-2.5 sm:px-3 py-2 rounded-lg text-xs font-mono min-w-[44px] text-center"
            >
              <span className="hidden sm:inline">{refreshingProof ? "Refreshing..." : "↻ Refresh proof"}</span>
              <span className="sm:hidden">{refreshingProof ? "…" : "↻"}</span>
            </button>
            <Link href="/" className="btn-ghost px-3 sm:px-3.5 py-2 rounded-lg text-xs font-mono whitespace-nowrap min-w-[44px] text-center">
              <span className="hidden sm:inline">← Back to Overview</span>
              <span className="sm:hidden">← Back</span>
            </Link>
          </div>
        </div>
      </header>

      {/* Main Terminal Shell */}
      <main className="pt-[calc(var(--safe-top)+5.5rem)] sm:pt-24 md:pt-28 pb-16 px-4 sm:px-6 lg:px-10 max-w-7xl mx-auto relative z-10">
        {/* Header Row */}
        <div className="flex flex-col md:flex-row md:items-end justify-between mb-6 md:mb-8 pb-6 border-b border-[var(--border-soft)] gap-4">
          <div>
            <div className="section-label mb-3">
              <span className="pulse-dot" />
              {adapterMode === "live" ? "Live Signet Vault Terminal" : "Fixture Rehearsal Terminal"}
            </div>
            <h1 className="headline text-[clamp(2.1rem,5vw,3.2rem)]">
              dbSTRC Credit <em>Terminal</em>
            </h1>
            <p className="text-sm text-[var(--text-muted)] font-light mt-2 max-w-xl">
              {isLive
                ? "Issue BTC-backed dbSTRC credit against a TAURUS vault. Live repay can be signed in the Taurus Vault extension. Taurus Vault 1.5.0 refuses self-transfers, so a live draw still needs a signed txHex pasted in the Advanced box when the extension refuses it. This is signet, and not an on-chain token mint."
                : "Lock BTC, issue dbSTRC credit units, accrue fixed-rate interest, repay, or follow the default and timelock path. Transitions are simulated and collateral may be modeled."}
            </p>
          </div>
          {session ? (
            <div className="md:text-right">
              <div className="text-[11px] font-mono uppercase tracking-wider text-[var(--text-dim)]">Session Identity</div>
              <div className="text-xs font-mono text-[var(--gold)] mt-0.5 break-all">
                {session.vaultRef.slice(0, 14)}…{session.vaultRef.slice(-8)}
              </div>
              <div className="text-[11px] font-mono text-[var(--text-dim)] mt-0.5">Schnorr session · key held on device</div>
            </div>
          ) : (
            <div className="md:text-right hidden sm:block">
              <div className="text-[11px] font-mono uppercase tracking-wider text-[var(--text-dim)]">Terminal Session</div>
              <div className="text-xs font-mono text-[var(--text-muted)] mt-0.5 flex items-center md:justify-end gap-1.5">
                <span className="w-1.5 h-1.5 rounded-full bg-[var(--gold)] inline-block opacity-75" />
                Ready to Connect
              </div>
              <div className="text-[11px] font-mono text-[var(--text-dim)] mt-0.5">Client-side ephemeral keypair</div>
            </div>
          )}
        </div>

        {/* Terminal Protocol Banner */}
        <div className="vault-banner mb-8">
          <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4">
            <div className="flex items-center gap-3">
              <div className="w-9 h-9 rounded-xl bg-[rgba(11,61,46,0.12)] border border-[rgba(11,61,46,0.25)] flex items-center justify-center shrink-0 text-base">
                ⚡
              </div>
              <div>
                <div className="text-xs font-mono font-medium text-[var(--gold)] flex items-center gap-2">
                  <span className="whitespace-normal">{isLive ? "PROOF-GATED CREDIT GATE · LIVE" : "FIXTURE REHEARSAL: SIMULATED TRANSITIONS"}</span>
                  <span className="text-[11px] px-1.5 py-0.5 rounded bg-[rgba(6,118,71,0.15)] text-[var(--proof)] border border-[rgba(6,118,71,0.3)]">
                    {isLive ? "LIVE" : "NO BROADCAST"}
                  </span>
                </div>
                <div className="text-[11px] text-[var(--text-muted)] font-mono mt-0.5">
                  {isLive
                    ? "Draws are checked against the latest loan-health proof before any broadcast."
                    : "Fixture mode: no transaction is broadcast and collateral may be modeled. See the position card for what is real."}
                </div>
              </div>
            </div>
            <div className="flex flex-wrap items-center gap-2 min-w-0">
              <span className="banner-chip accent">
                <span>MAX DRAWABLE:</span>
                <strong>{position ? `${maxDrawable.toLocaleString()} UNITS` : "-"}</strong>
              </span>
              <span className="banner-chip proof">
                <span>HEALTH:</span>
                <strong>{proof?.healthBps ? (proof.healthBps / 100).toFixed(1) + "%" : "-"}</strong>
              </span>
              <span className="banner-chip">
                <span>MAX LTV:</span>
                <strong>{position?.minHealthBps ? (1000000 / position.minHealthBps).toFixed(0) + "%" : "-"}</strong>
              </span>
              <span className="banner-chip">
                <span>CHAIN:</span>
                <strong>{tachiSnapshot ? tachiSnapshot.node.chainId : position ? "SIGNET" : "-"}</strong>
              </span>
            </div>
          </div>
        </div>

        {/* Notices */}
        <AnimatePresence mode="wait">
          {notice && (
            <motion.div
              key={notice.text}
              ref={noticeRef}
              initial={reduced ? { opacity: 0 } : { opacity: 0, y: -8 }}
              animate={{ opacity: 1, y: 0 }}
              exit={reduced ? { opacity: 0 } : { opacity: 0, y: -8 }}
              transition={reduced ? { duration: 0.15 } : { type: "spring", stiffness: 320, damping: 28 }}
              className={`scroll-mt-28 p-4 rounded-xl mb-6 flex items-start gap-3 text-sm font-mono border ${
                notice.tone === "allow"
                  ? "bg-[rgba(6,118,71,0.1)] border-[var(--proof)] text-[var(--proof-soft)]"
                  : notice.tone === "deny"
                    ? "bg-[rgba(226,109,105,0.1)] border-[var(--danger)] text-[var(--danger-soft)]"
                    : "bg-[var(--surface)] border-[var(--border)] text-[var(--text)]"
              }`}
              role="status"
            >
              <span aria-hidden="true">{notice.tone === "allow" ? "✓" : notice.tone === "deny" ? "✕" : "ℹ"}</span>
              <div className="min-w-0">
                <strong className="leading-relaxed block">{notice.text}</strong>
                {notice.txHash ? (
                  <a
                    href={explorerTxUrl(notice.txHash)}
                    target="_blank"
                    rel="noreferrer"
                    className="text-xs font-mono underline underline-offset-2 break-all"
                  >
                    Verify on Tachi Explorer ↗
                  </a>
                ) : null}
              </div>
            </motion.div>
          )}
        </AnimatePresence>

        {/* Row 1: Vault Connection Card & Collateral & Debt Position Card (Side-by-Side) */}
        <div className="grid grid-cols-1 md:grid-cols-2 gap-6 lg:gap-8 items-start mb-8">
          {/* Box 1: Taurus Vault Connection Card */}
          <div className="card p-5 sm:p-7 flex flex-col justify-between">
            <div>
              <div className="flex items-center justify-between mb-5 gap-2">
                <div className="text-xs font-mono uppercase tracking-widest text-[var(--text-dim)]">TAURUS VAULT / WALLET</div>
                <span className={`status-tag ${session ? "online" : "idle"}`}>{session ? "● CONNECTED" : "READY"}</span>
              </div>

              {session ? (
                <div className="space-y-4">
                  <div>
                    <div className="flex justify-between items-center text-xs text-[var(--text-muted)] mb-2 font-mono gap-2">
                      <span>Connected Taurus Vault</span>
                      <button
                        onClick={() => copyToClipboard(session.vaultRef, "vault")}
                        className="text-[var(--gold)] text-xs font-mono py-1 hover:underline"
                      >
                        {copiedKey === "vault" ? "Copied ✓" : "Copy Address"}
                      </button>
                    </div>
                    <code className="text-[11px] font-mono text-[var(--gold)] break-all block bg-[#faf7ef] p-3 rounded-lg border border-[var(--border)] leading-relaxed">
                      {session.vaultRef}
                    </code>
                  </div>
                  <div>
                    <div className="text-xs text-[var(--text-muted)] mb-2 font-mono">Session public key</div>
                    <code className="text-[11px] font-mono text-[var(--text-dim)] break-all block bg-[#faf7ef] p-3 rounded-lg border border-[var(--border-soft)]">
                      {session.publicKey}
                    </code>
                  </div>
                  <div className="flex items-center justify-between text-xs font-mono gap-2">
                    <span className="text-[var(--text-muted)]">Vault ownership (BIP-322)</span>
                    <strong className={ownershipVerified ? "text-[var(--proof)]" : "text-[var(--text-dim)]"}>
                      {ownershipVerified ? "✓ VERIFIED" : "unproven"}
                    </strong>
                  </div>
                  <button onClick={disconnect} className="btn-ghost w-full py-3 rounded-lg text-xs font-mono mt-2">
                    Disconnect Session
                  </button>
                  {showConnectedFixtureDemoSwitch(isLive) && (
                    <button
                      onClick={handleFreshVault}
                      disabled={generatingVault}
                      className="w-full py-2.5 rounded-lg text-xs font-mono mt-1.5 border border-[var(--border)] hover:border-[var(--gold)] text-[var(--gold)] bg-[rgba(11,61,46,0.05)] hover:bg-[rgba(11,61,46,0.12)] transition-colors"
                    >
                      {generatingVault ? "Generating..." : "⚡ Switch to Fresh Demo Vault"}
                    </button>
                  )}
                </div>
              ) : (
                <div className="space-y-4">
                  {hasEncryptedSession && (
                    <div className="p-4 rounded-xl border border-[var(--border)] bg-[#faf7ef] space-y-3">
                      <div className="text-xs font-mono text-[var(--text-muted)]">
                        Remembered session in this tab (encrypted). Enter its passphrase to restore signing after a reload.
                      </div>
                      <input
                        className="vault-input"
                        type="password"
                        value={unlockPassphrase}
                        onChange={(e) => setUnlockPassphrase(e.target.value)}
                        placeholder="Remember-passphrase"
                        autoComplete="current-password"
                        onKeyDown={(e) => {
                          if (e.key === "Enter" && unlockPassphrase) void unlockRememberedSession();
                        }}
                      />
                      <div className="flex flex-wrap gap-2">
                        <button
                          type="button"
                          onClick={() => void unlockRememberedSession()}
                          disabled={unlocking || !unlockPassphrase}
                          className="btn-primary px-4 py-2.5 rounded-lg text-xs font-mono font-semibold flex-1 min-w-[140px]"
                        >
                          {unlocking ? "Unlocking..." : "Unlock session"}
                        </button>
                        <button
                          type="button"
                          onClick={forgetRememberedSession}
                          className="btn-ghost px-4 py-2.5 rounded-lg text-xs font-mono flex-1 min-w-[140px]"
                        >
                          Forget it
                        </button>
                      </div>
                    </div>
                  )}
                  <div className="flex flex-wrap justify-between items-center gap-2">
                    <label className="block text-xs font-mono text-[var(--text-muted)]">Taurus Vault Reference (P2TR)</label>
                    <div className="flex items-center gap-2">
                      <VaultConnectPresets
                        isLive={isLive}
                        liveVaultRef={liveVaultRef}
                        generating={generatingVault}
                        connecting={connecting}
                        onFreshVault={() => {
                          void handleFreshVault();
                        }}
                        onDemoVault={() => {
                          setVaultInput(DEMO_VAULT);
                          void connect(DEMO_VAULT);
                        }}
                        onLoadLive={(preset) => {
                          setVaultInput(preset.vaultInput);
                          setConnectError(preset.connectError);
                          setNotice((current) => noticeAfterLivePreset(current));
                        }}
                      />
                    </div>
                  </div>
                  <input
                    className="vault-input"
                    value={vaultInput}
                    onChange={(e) => setVaultInput(e.target.value)}
                    placeholder={isLive ? liveVaultRef || "Signet P2TR vault address" : DEMO_VAULT}
                    inputMode="text"
                    autoCapitalize="off"
                    autoCorrect="off"
                    spellCheck={false}
                    onKeyDown={(e) => {
                      if (e.key === "Enter" && vaultInput.trim()) void connect(vaultInput);
                    }}
                  />
                  {isLive && allowAnySignetVault ? (
                    <p className="text-[11px] font-mono text-[var(--text-muted)] leading-relaxed">
                      Use the pre-filled signet vault, or paste your own signet tb1p... TAURUS vault address.
                    </p>
                  ) : null}
                  <button
                    onClick={() => {
                      const nonce = ownershipChallenge?.nonce ?? "";
                      const addr = ownershipAddress.trim();
                      const sig = ownershipSignature.trim();
                      const pub = ownershipPublicKey.trim();
                      if ((addr || sig || pub) && !(nonce && addr && sig)) {
                        setConnectError(
                          "Ownership proof is incomplete: request a challenge and fill address + signature (public key alone cannot be sent), or clear those fields.",
                        );
                        return;
                      }
                      void connect(
                        vaultInput,
                        nonce && addr && sig
                          ? {
                              ownershipNonce: nonce,
                              ownershipAddress: addr,
                              ownershipSignature: sig,
                              ...(pub ? { ownershipPublicKey: pub } : {}),
                            }
                          : undefined,
                      );
                    }}
                    disabled={connecting || !vaultInput.trim()}
                    className="btn-primary w-full py-3.5 rounded-lg text-xs font-mono font-semibold"
                  >
                    {connecting ? (adapterMode === "live" ? "Reading On-Chain VTXOs..." : "Connecting...") : "Connect Vault →"}
                  </button>
                  {connectError && <p className="text-xs font-mono text-[var(--danger)] break-words">{connectError}</p>}
                  <p className="text-[11px] font-mono text-[var(--text-dim)] leading-relaxed">
                    Connecting generates an ephemeral Schnorr keypair on this device. Every transition you authorize is signed with it;
                    the private key never leaves your browser. A reload in this tab restores the key from session storage; closing the tab ends it unless you opt in to the encrypted remember-session.
                  </p>
                  <div className="space-y-2">
                    <label className="flex min-h-[44px] items-center gap-2.5 text-xs font-mono text-[var(--text-muted)] cursor-pointer">
                      <input
                        type="checkbox"
                        checked={rememberOptIn}
                        onChange={(e) => setRememberOptIn(e.target.checked)}
                        className="mt-0.5 h-5 w-5 shrink-0 accent-[#0b3d2e]"
                      />
                      <span>
                        Remember this session in this tab (opt-in, encrypted). Survives reload; cleared when the tab closes.
                      </span>
                    </label>
                    {rememberOptIn && (
                      <>
                        <input
                          className="vault-input"
                          type="password"
                          value={rememberPassphrase}
                          onChange={(e) => setRememberPassphrase(e.target.value)}
                          placeholder={`Passphrase (min ${REMEMBER_MIN_PASSPHRASE} characters)`}
                          autoComplete="new-password"
                        />
                        <p className="text-[11px] font-mono text-[var(--danger)] leading-relaxed">
                          Warning: anyone with this device tab and the passphrase can sign as this session. The key is stored only
                          encrypted (passphrase-derived AES-GCM) in sessionStorage, never in plaintext. A forgotten passphrase
                          cannot be recovered; you would reconnect instead.
                        </p>
                      </>
                    )}
                  </div>

                  {/* Optional BIP-322 ownership proof */}
                  <div className="pt-4 border-t border-[var(--border-soft)] space-y-3">
                    <div className="flex justify-between items-center gap-2">
                      <span className="text-xs font-mono text-[var(--text-muted)]">
                        Ownership proof (BIP-322) <span className="text-[var(--text-dim)]">· optional</span>
                      </span>
                      <button
                        onClick={() => void requestOwnershipChallenge()}
                        disabled={!vaultInput.trim()}
                        className="text-[var(--gold)] text-xs font-mono border border-[var(--border)] px-2.5 py-1 rounded bg-[var(--surface-2)] disabled:opacity-40"
                      >
                        Request Challenge
                      </button>
                    </div>
                    {ownershipChallenge && (
                      <div>
                        <div className="flex justify-between items-center text-[11px] font-mono text-[var(--text-dim)] mb-1 gap-2">
                          <span>Sign this message with the vault user key:</span>
                          <button
                            onClick={() => copyToClipboard(ownershipChallenge.challenge, "challenge")}
                            className="text-[var(--gold)] py-1 hover:underline"
                          >
                            {copiedKey === "challenge" ? "Copied ✓" : "Copy"}
                          </button>
                        </div>
                        <code className="text-[11px] font-mono text-[var(--text)] break-all block bg-[#faf7ef] p-3 rounded-lg border border-[var(--border-soft)]">
                          {ownershipChallenge.challenge}
                        </code>
                      </div>
                    )}
                    <input
                      className="vault-input"
                      value={ownershipAddress}
                      onChange={(e) => setOwnershipAddress(e.target.value)}
                      placeholder="Ownership address (key-path P2TR)"
                      spellCheck={false}
                      autoCapitalize="off"
                      autoCorrect="off"
                    />
                    <textarea
                      className="vault-input min-h-[56px] resize-y"
                      value={ownershipSignature}
                      onChange={(e) => setOwnershipSignature(e.target.value)}
                      placeholder="BIP-322 signature (base64)"
                      spellCheck={false}
                    />
                    <input
                      className="vault-input"
                      value={ownershipPublicKey}
                      onChange={(e) => setOwnershipPublicKey(e.target.value)}
                      placeholder="Ownership public key (optional, compressed or x-only hex)"
                      spellCheck={false}
                      autoCapitalize="off"
                      autoCorrect="off"
                    />
                    <p className="text-[11px] font-mono text-[var(--text-dim)] leading-relaxed">
                      In live mode the public key lets the server bind your proof to this vault via the daemon&apos;s vault
                      record. That binding is what lets the owner restore an indebted position after a reload. It must derive
                      the ownership address above.
                    </p>
                  </div>
                </div>
              )}
            </div>
          </div>

          {/* Box 2: Collateral & Debt Position Card (Beside Taurus Vault Box) */}
          <div className="card p-5 sm:p-7 flex flex-col justify-between">
            <div>
              <div className="flex items-center justify-between mb-5 gap-2">
                <div className="text-xs font-mono uppercase tracking-widest text-[var(--text-dim)]">Collateral &amp; Debt Position</div>
                <span className={`status-tag ${session ? "healthy" : "idle"}`}>{session ? "● ACTIVE RECORD" : "IDLE"}</span>
              </div>
              <div className="grid grid-cols-2 gap-3 sm:gap-4 mb-5">
                <div className="metric-tile">
                  <div className="text-xs font-mono text-[var(--text-dim)]">
                    {isModeledCollateral ? "Modeled Collateral (fixture)" : "Locked Collateral"}
                  </div>
                  <div className="text-xl sm:text-2xl font-bold tracking-tight mt-1.5">
                    {position ? position.collateralSats.toLocaleString() : "-"}{" "}
                    <span className="text-xs font-mono text-[var(--text-muted)]">sats</span>
                  </div>
                  {position && isModeledCollateral && (
                    <div className="text-[11px] font-mono text-[var(--danger)] mt-1 leading-relaxed">
                      Modeled {modeledCollateralSats?.toLocaleString()} sats, not locked collateral. Locked on chain:{" "}
                      {lockedSatsKnown != null ? `${lockedSatsKnown.toLocaleString()} sats` : "unknown"}
                      {proofBasis ? ` · proof basis: ${proofBasis}` : ""}
                    </div>
                  )}
                  {position && !isModeledCollateral && lockedSatsKnown != null && (
                    <div className="text-[11px] font-mono text-[var(--text-dim)] mt-1">
                      Locked on chain: {lockedSatsKnown.toLocaleString()} sats
                      {proofBasis ? ` · proof basis: ${proofBasis}` : ""}
                    </div>
                  )}
                </div>
                <div className="metric-tile">
                  <div className="text-xs font-mono text-[var(--text-dim)]">dbSTRC obligation</div>
                  <div className="text-xl sm:text-2xl font-bold tracking-tight mt-1.5">
                    {position ? (position.totalDebtUnits ?? position.debtUnits) : "-"}{" "}
                    <span className="text-xs font-mono text-[var(--text-muted)]">units</span>
                  </div>
                  {position && (
                    <div className="text-[11px] font-mono text-[var(--text-dim)] mt-1">
                      principal {position.principalUnits ?? position.debtUnits} · interest {position.accruedInterestUnits ?? 0}
                    </div>
                  )}
                </div>
              </div>
              <div className="mb-6">
                <div className="flex justify-between text-xs font-mono text-[var(--text-muted)] mb-2">
                  <span>Credit Utilization</span>
                  <span className="text-[var(--text)] font-medium">{position ? `${progress.toFixed(0)}%` : "-"}</span>
                </div>
                <div className="progress-track">
                  <motion.div
                    className="progress-fill"
                    initial={{ width: 0 }}
                    animate={{ width: `${progress}%` }}
                    transition={reduced ? { duration: 0 } : { type: "spring", stiffness: 120, damping: 20 }}
                  />
                </div>
              </div>

              {/* Protocol Parameters Grid */}
              <div className="grid grid-cols-2 gap-3 p-4 bg-[#faf7ef] rounded-xl border border-[var(--border-soft)] mb-5">
                <div>
                  <div className="text-[11px] font-mono uppercase tracking-wider text-[var(--text-dim)]">Min Health Ratio</div>
                  <div className="text-xs font-mono font-medium text-[var(--proof)] mt-1">
                    {formatHealth(position?.minHealthBps)}
                  </div>
                </div>
                <div>
                  <div className="text-[11px] font-mono uppercase tracking-wider text-[var(--text-dim)]">Max LTV Ceiling</div>
                  <div className="text-xs font-mono font-medium text-[var(--gold)] mt-1">
                    {position?.minHealthBps ? (1000000 / position.minHealthBps).toFixed(0) + "%" : "-"}
                  </div>
                </div>
              </div>
            </div>

            <div className="flex flex-wrap justify-between items-center gap-x-4 gap-y-1 text-xs font-mono text-[var(--text-muted)] border-t border-[var(--border-soft)] pt-4 mt-auto">
              <span>
                Credit Cap:{" "}
                <strong className="text-[var(--text)]">
                  {position ? `${position.creditLimitUnits.toLocaleString()} units` : "-"}
                </strong>
              </span>
              <span>
                Max drawable{healthFloorPct ? ` at ${healthFloorPct}% health` : ""}:{" "}
                <strong className="text-[var(--text)]">{position ? `${maxDrawable.toLocaleString()} units` : "-"}</strong>
              </span>
              <span>
                Exit Status: <strong className="text-[var(--gold)]">{position?.exitStatus ?? "-"}</strong>
              </span>
            </div>
          </div>
        </div>

        {position && (
          <div className="grid grid-cols-1 lg:grid-cols-12 gap-6 lg:gap-8 items-start mb-8">
            <div className="lg:col-span-7 card p-5 sm:p-7">
              <div className="flex items-center justify-between mb-5 gap-2">
                <div className="text-xs font-mono uppercase tracking-widest text-[var(--text-dim)]">Proof of reserves &amp; loan health</div>
                <span className={`status-tag ${position.state === "DEFAULTED" || position.state === "LIQUIDATING" ? "blocked" : "healthy"}`}>
                  {position.state}
                </span>
              </div>
              <div className="grid grid-cols-2 sm:grid-cols-4 gap-3 mb-5">
                <div className="metric-tile">
                  <div className="text-[11px] font-mono text-[var(--text-dim)]">Issued dbSTRC</div>
                  <div className="text-lg font-bold mt-1">{credit?.reserves?.issuedCreditUnits ?? position.issuedCreditUnits ?? 0}</div>
                </div>
                <div className="metric-tile">
                  <div className="text-[11px] font-mono text-[var(--text-dim)]">Reserve ratio</div>
                  <div className="text-lg font-bold mt-1">{credit?.reserves ? `${(credit.reserves.reserveRatioBps / 100).toFixed(2)}%` : "-"}</div>
                </div>
                <div className="metric-tile">
                  <div className="text-[11px] font-mono text-[var(--text-dim)]">LTV</div>
                  <div className="text-lg font-bold mt-1">{credit?.reserves ? `${(credit.reserves.ltvBps / 100).toFixed(2)}%` : "-"}</div>
                </div>
                <div className="metric-tile">
                  <div className="text-[11px] font-mono text-[var(--text-dim)]">Health</div>
                  <div className="text-lg font-bold mt-1">{credit?.reserves ? `${(credit.reserves.healthBps / 100).toFixed(2)}%` : formatHealth(proof?.healthBps)}</div>
                </div>
              </div>
              <div className="grid grid-cols-2 gap-3 p-4 bg-[#faf7ef] rounded-xl border border-[var(--border-soft)] text-xs font-mono">
                <div>HAT/RIP proof: <strong>{proof?.source ?? "-"} · {proof?.verification ?? "-"}</strong></div>
                <div>Payoff: <strong>{credit?.payoffUnits ?? obligationUnits} dbSTRC</strong></div>
                <div>APR: <strong>{credit?.terms ? `${(credit.terms.interestRateBps / 100).toFixed(2)}%` : credit?.serverTerms ? `${(credit.serverTerms.interestRateBps / 100).toFixed(2)}% (server-set, locks on first draw)` : "server-set on first draw"}</strong></div>
                <div>Maturity: <strong>{credit?.terms ? formatDate(credit.terms.maturityAt) : "-"}</strong></div>
              </div>
              {(position.state === "DEFAULTED" || position.state === "LIQUIDATING" || credit?.recourse) && (
                <div className="mt-4 p-4 rounded-xl border border-[var(--danger)]/40 bg-[rgba(180,35,24,0.06)] text-xs font-mono leading-relaxed">
                  <div className="font-semibold text-[var(--danger)] mb-2">Default / TAURUS timelock recourse</div>
                  <div>Trigger: {credit?.recourse?.trigger ?? credit?.defaultTrigger ?? "-"} · claim {credit?.recourse?.claimUnits ?? "-"} units · penalty {credit?.recourse?.penaltyUnits ?? "-"} · settlement {credit?.recourse?.status ?? "-"}</div>
                  <div className="mt-1">CSV timelock: {credit?.timelock?.csvBlocks ?? 1008} blocks · {credit?.timelock?.status ?? "LOCKED"}{credit?.timelock?.blocksRemaining != null ? ` · ~${credit.timelock.blocksRemaining} blocks remaining` : ""}</div>
                  <p className="mt-2 text-[var(--text-muted)]">{credit?.timelock?.path}</p>
                </div>
              )}
            </div>
            <div className="lg:col-span-5 card p-5 sm:p-7">
              <div className="text-xs font-mono uppercase tracking-widest text-[var(--text-dim)] mb-4">Repayment schedule</div>
              {!credit?.schedule?.length ? (
                <p className="text-xs font-mono text-[var(--text-dim)]">Draw dbSTRC credit to lock terms and generate the schedule.</p>
              ) : (
                <div className="space-y-2 max-h-[280px] overflow-y-auto">
                  {credit.schedule.map((item) => (
                    <div key={item.index} className="flex justify-between gap-3 text-xs font-mono border-b border-[var(--border-soft)] pb-2">
                      <span>{item.kind} · {formatDate(item.dueAt)} · {item.status}</span>
                      <span>{item.principalDueUnits}p + {item.interestDueUnits}i = {item.totalDueUnits}</span>
                    </div>
                  ))}
                </div>
              )}
            </div>
          </div>
        )}

        {/* Row 2: Covenant Credit Gate & Decision Receipts */}
        <div className="grid grid-cols-1 lg:grid-cols-12 gap-6 lg:gap-8 items-start mb-8">
          {/* Box 3: Covenant Credit Gate (7 cols) */}
          <div className="lg:col-span-7 card p-5 sm:p-7">
            <div className="flex items-center justify-between mb-5 gap-2">
              <div className="text-xs font-mono uppercase tracking-widest text-[var(--text-dim)]">Covenant Credit Gate</div>
              <span
                className={`status-tag ${!position ? "idle" : proofStatus === "HEALTHY" ? "healthy" : "blocked"}`}
              >
                {!position
                  ? "○ NOT CONNECTED"
                  : proofStatus === "HEALTHY"
                    ? "✓ SATISFIED"
                    : position.state === "FROZEN"
                      ? "✕ FROZEN"
                      : "✕ BLOCKED"}
              </span>
            </div>

            <div className="grid md:grid-cols-2 gap-5 mb-6">
              <div>
                <div className="block text-xs font-mono text-[var(--text-muted)] mb-2">Loan terms (server-set)</div>
                <div className="vault-input mb-3" aria-label="Server-set loan terms">
                  {position?.loanTerms
                    ? `${position.loanTerms.termDays}-day · ${(position.loanTerms.interestRateBps / 100).toFixed(2)}% APR · ${position.loanTerms.scheduleKind.toLowerCase()} · matures ${formatDate(position.loanTerms.maturityAt)}`
                    : credit?.serverTerms
                      ? `${credit.serverTerms.termDays}-day · ${(credit.serverTerms.interestRateBps / 100).toFixed(2)}% APR · ${credit.serverTerms.scheduleKind.toLowerCase()} · locks on first draw`
                      : "Connect a vault to see the server-set terms"}
                </div>
                <label htmlFor="draw-amount" className="block text-xs font-mono text-[var(--text-muted)] mb-2">Issue dbSTRC (Credit Units)</label>
                <div className="amount-input">
                  <input
                    id="draw-amount"
                    aria-label="Draw amount in credit units"
                    inputMode="numeric"
                    value={amount}
                    disabled={!position}
                    onChange={(e) => setAmount(e.target.value.replace(/[^0-9]/g, ""))}
                    onKeyDown={(e) => {
                      if (e.key === "Enter" && session) handleDraw();
                    }}
                  />
                  <span>UNITS</span>
                </div>
                <div className="flex gap-2 mt-2.5">
                  {drawPresets.map((val) => (
                    <button key={val} onClick={() => setAmount(String(val))} disabled={!position} aria-label={`Draw ${val} credit units`} className="btn-ghost px-3 py-1.5 rounded-md text-xs font-mono flex-1">
                      {val}
                    </button>
                  ))}
                </div>
                <ProofSlider
                  value={position ? amountUnits : 0}
                  max={sliderMaxUnits}
                  step={10}
                  proofLimit={maxDrawable}
                  disabled={!position}
                  onChange={(v) => setAmount(String(v))}
                  ariaLabel="Draw amount slider in credit units"
                  readout={
                    position
                      ? `${(amountUnits * satsPerUnit).toLocaleString()} sats = ${amountUnits.toLocaleString()} units`
                      : "Connect a vault first"
                  }
                  healthPct={position && healthAfterBps ? healthAfterBps / 100 : null}
                  healthFloorPct={healthFloorPct}
                  minLabel="0"
                  limitLabel={
                    position
                      ? `Max drawable at ${healthFloorPct}% health: ${maxDrawable.toLocaleString()} units`
                      : "Max drawable: connect first"
                  }
                  maxLabel={position ? sliderMaxUnits.toLocaleString() : "-"}
                />
                <p className={`gate-msg${pastProof ? " bad" : ""}`} role="status">
                  {!position
                    ? "Connect a vault to see the max drawable at the health floor."
                    : pastProof
                      ? `Refused: ${(amountUnits * satsPerUnit).toLocaleString()} sats is past the max drawable of ${maxDrawable.toLocaleString()} units at ${healthFloorPct}% health.`
                      : `${(amountUnits * satsPerUnit).toLocaleString()} sats = ${amountUnits.toLocaleString()} units${healthAfterBps ? ` · health after draw ${formatHealth(healthAfterBps)}` : ""} · max drawable ${maxDrawable.toLocaleString()} units`}
                </p>
                {liveDrawCapNote ? (
                  <p className="gate-msg" role="note">
                    {liveDrawCapNote}
                  </p>
                ) : null}
              </div>

              <div className="space-y-2.5 sm:space-y-3 bg-[#faf7ef] p-4 rounded-xl border border-[var(--border-soft)] flex flex-col justify-center">
                <div className="flex justify-between items-center text-xs font-mono gap-2">
                  <span className="text-[var(--text-muted)]">Attested Health:</span>
                  <strong className="text-[var(--proof)]">{formatHealth(proof?.healthBps)}</strong>
                </div>
                <div className="flex justify-between items-center text-xs font-mono gap-2">
                  <span className="text-[var(--text-muted)]">Required Min:</span>
                  <strong className="text-[var(--text)]">{formatHealth(position?.minHealthBps)}</strong>
                </div>
                <div className="flex justify-between items-center text-xs font-mono gap-2">
                  <span className="text-[var(--text-muted)]">Proof Expires:</span>
                  <strong className={!isFresh ? "text-[var(--danger)]" : "text-[var(--text-dim)]"}>{formatDate(proof?.expiresAt)}</strong>
                </div>
                <div className="flex justify-between items-center text-xs font-mono gap-2">
                  <span className="text-[var(--text-muted)]">Proof Source:</span>
                  <strong className="text-[var(--text-dim)]">{proof?.source ?? "-"}</strong>
                </div>
              </div>
            </div>

            {/* LIVE draw helper: pasted txHex is primary while draws are self-funded */}
            {isLive ? (
              <div className="mb-5 p-4 bg-[#faf7ef] rounded-xl border border-[var(--border-soft)] space-y-3">
                <div className="flex flex-wrap justify-between items-center gap-2">
                  <span className="text-xs font-mono text-[var(--text-muted)]">
                    Taurus Vault signing {taurusInstalled ? "(extension detected)" : "(extension not detected)"}
                  </span>
                </div>
                <p className="text-[11px] font-mono text-[var(--text-dim)] leading-relaxed">
                  Pasting a signed txHex is the primary live draw path while draws are self-funded. Taurus Vault 1.5.0 refuses self-transfers to the signer&apos;s own key, so Sign with Taurus Vault stays on Draw as a secondary action. Desktop users can still sign a repayment in one click. DrawBound verifies every txHex before broadcasting it.
                  Draw principal is {(liveSigning?.creditUnitSats ?? satsPerUnit).toLocaleString()} sats per credit unit and pays the connected vault user key.
                  Repay principal pays the configured lender public key
                  {liveSigning?.lenderXonlyPubkey ? (
                    <>
                      {" "}
                      <code className="break-all text-[var(--gold)]">{liveSigning.lenderXonlyPubkey}</code>
                    </>
                  ) : (
                    " (not configured on this server)"
                  )}
                  .
                </p>
                {!taurusInstalled ? (
                  <p className="text-[11px] font-mono text-[var(--text-muted)] leading-relaxed">
                    Install{" "}
                    <a
                      href={TAURUS_VAULT_STORE_URL}
                      target="_blank"
                      rel="noreferrer"
                      className="text-[var(--gold)] underline underline-offset-2"
                    >
                      TAURUS Vault from the Chrome Web Store
                    </a>
                    , then reload this page. CLI and mobile users can still paste a signed txHex below.
                  </p>
                ) : null}
              </div>
            ) : null}

            {/* Advanced: pasted transaction for LIVE mode */}
            <div className="mb-5 p-4 bg-[#faf7ef] rounded-xl border border-[var(--border-soft)]">
              <div className="flex flex-wrap justify-between items-center mb-2 gap-2">
                <span className="text-xs font-mono text-[var(--text-muted)]">
                  Advanced · Taurus-signed txHex {isLive && <strong className="text-[var(--danger)]">(required in LIVE)</strong>}
                </span>
              </div>
              <textarea
                className="vault-input min-h-[64px] resize-y"
                value={customTxHex}
                onChange={(e) => setCustomTxHex(e.target.value.replace(/[^0-9a-fA-F]/g, ""))}
                placeholder={isLive ? "Paste the real signed transaction hex from the Taurus wallet" : "Optional in fixture mode"}
                spellCheck={false}
              />
            </div>

            <div className="space-y-3">
              <button
                onClick={handleDraw}
                disabled={busy || signingWallet || !session || !position || !amount || Number(amount) <= 0 || pastProof}
                className="btn-primary w-full py-4 rounded-lg text-xs font-mono text-center font-semibold"
              >
                {busy ? "Authorizing..." : pastProof ? "Draw past max drawable: refused" : isLive ? `Submit pasted txHex for ${(amountUnits * satsPerUnit).toLocaleString()} sats` : `Authorize draw of ${(amountUnits * satsPerUnit).toLocaleString()} sats →`}
              </button>
              {isLive ? (
                <button
                  type="button"
                  onClick={() => {
                    const drawAmount = Number(amount);
                    if (!Number.isInteger(drawAmount) || drawAmount <= 0) {
                      setNotice({ tone: "deny", text: "Draw amount must be a positive whole number of units" });
                      return;
                    }
                    void signWithTaurusVault("DRAW", drawAmount);
                  }}
                  disabled={busy || signingWallet || !session || !position || !amount || Number(amount) <= 0 || pastProof}
                  className="btn-ghost w-full py-4 rounded-lg text-xs font-mono text-center font-semibold"
                >
                  {signingWallet ? "Waiting for Taurus Vault..." : "Sign with Taurus Vault"}
                </button>
              ) : null}
              {/* A disabled button with no reason is indistinguishable from a
                  broken one. The user clicks, nothing happens, and there is
                  nothing to act on. State why, in words, right where they look. */}
              {!busy && (!session || !position) && (
                <p className="text-xs font-mono text-[var(--text-muted)] text-center">
                  {!session
                    ? "Connect your vault to authorize a draw."
                    : "Loading your position…"}
                </p>
              )}
              {!busy && session && position && (!amount || Number(amount) <= 0) && (
                <p className="text-xs font-mono text-[var(--text-muted)] text-center">
                  Enter a draw amount in credit units.
                </p>
              )}
              <div className="flex flex-col sm:flex-row sm:flex-wrap gap-3">
                <div className="amount-input w-full sm:flex-1 min-w-[180px]">
                  <input
                    aria-label="Partial repay amount in credit units"
                    inputMode="numeric"
                    value={repayAmount}
                    disabled={!obligationUnits}
                    onChange={(e) => setRepayAmount(e.target.value.replace(/[^0-9]/g, ""))}
                    placeholder="Partial repay"
                    onKeyDown={(e) => {
                      if (e.key === "Enter" && session) handlePartialRepay();
                    }}
                  />
                  <span>UNITS</span>
                </div>
                <button
                  onClick={handlePartialRepay}
                  disabled={busy || signingWallet || !session || !obligationUnits || !repayAmount}
                  className="btn-ghost py-3 px-4 rounded-lg text-xs font-mono text-center flex-1 min-w-[130px]"
                >
                  Repay amount
                </button>
                <button
                  onClick={handleRepay}
                  disabled={busy || signingWallet || !session || !obligationUnits}
                  className="btn-ghost py-3 px-4 rounded-lg text-xs font-mono text-center flex-1 min-w-[130px]"
                >
                  Repay All{obligationUnits ? ` (${obligationUnits})` : ""}
                </button>
              </div>
              {isLive ? (
                <div className="flex flex-col gap-3">
                  <button
                    type="button"
                    onClick={() => {
                      const value = Number(repayAmount);
                      if (!Number.isInteger(value) || value <= 0) {
                        setNotice({ tone: "deny", text: "Partial repay amount must be a positive whole number of units (repaying 0 is refused)." });
                        return;
                      }
                      void signWithTaurusVault("REPAY", value);
                    }}
                    disabled={busy || signingWallet || !session || !obligationUnits || !repayAmount}
                    className="btn-primary w-full py-3 px-4 rounded-lg text-xs font-mono text-center"
                  >
                    {signingWallet ? "Waiting for Taurus Vault..." : "Sign repay with Taurus Vault"}
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      if (!obligationUnits) return;
                      void signWithTaurusVault("REPAY", obligationUnits);
                    }}
                    disabled={busy || signingWallet || !session || !obligationUnits}
                    className="btn-primary w-full py-3 px-4 rounded-lg text-xs font-mono text-center"
                  >
                    {signingWallet ? "Waiting for Taurus Vault..." : "Sign repay all with Taurus Vault"}
                  </button>
                </div>
              ) : null}
              <div className="grid grid-cols-1 gap-3">
                <button
                  onClick={handleUnlock}
                  disabled={busy || !session || obligationUnits !== 0 || position?.state === "EXITED"}
                  className="btn-ghost py-3 rounded-lg text-xs font-mono text-center"
                >
                  Request Unlock
                </button>
              </div>
              {!session && (
                <p className="text-[11px] font-mono text-[var(--text-dim)] text-center">Connect a vault to enable signed transitions.</p>
              )}
            </div>
          </div>

          {/* Box 4: Decision Receipts (5 cols) */}
          <div className="lg:col-span-5 card p-5 sm:p-7">
            <div className="flex items-center justify-between mb-4 gap-2">
              <div className="text-xs font-mono uppercase tracking-widest text-[var(--text-dim)]">Decision Receipts</div>
              <span className="flex items-center gap-2">
                <span className="font-mono text-xs text-[var(--text-muted)] whitespace-nowrap">{receipts.length} events</span>
                <button
                  type="button"
                  onClick={exportReceipts}
                  disabled={receipts.length === 0}
                  className="btn-ghost px-2.5 py-1.5 rounded-md text-xs font-mono whitespace-nowrap disabled:opacity-40"
                >
                  Export JSON
                </button>
              </span>
            </div>

            {receipts.length === 0 ? (
              <div className="p-8 text-center text-xs font-mono text-[var(--text-dim)] border border-dashed border-[var(--border)] rounded-xl">
                No credit transitions yet. The next transition leaves a decision receipt here (SHA-256 digest, HMAC-bound
                when issued by a configured server: a record, not an immutable proof).
              </div>
            ) : (
              <div className="space-y-3 max-h-[380px] overflow-y-auto pr-1 -mr-1">
                {receipts.slice(0, 10).map((r, i) => {
                  // Tachi integration requirement 2: every receipt that
                  // carries a live transaction hash links to it on the
                  // Tachi Explorer. Fixture refs parse to null, so there is no link.
                  const txHash = txHashFromTransitionRef(r.transitionRef);
                  return (
                    <motion.div
                      key={r.id}
                      initial={reduced ? { opacity: 0 } : { opacity: 0, x: -12 }}
                      animate={{ opacity: 1, x: 0 }}
                      transition={reduced ? { duration: 0.15, delay: i * 0.02 } : { type: "spring", stiffness: 400, damping: 32, delay: i * 0.03 }}
                      className="audit-receipt-item"
                    >
                      <div className="min-w-0">
                        <span className="font-bold text-[var(--gold)] mr-2">{r.action}</span>
                        <span className={r.result === "ALLOW" ? "text-[var(--proof)]" : "text-[var(--danger)]"}>[{r.result}]</span>
                        <span className="text-[var(--text-dim)] ml-2 break-words">{r.reason}</span>
                        {txHash ? (
                          <a
                            href={explorerTxUrl(txHash)}
                            target="_blank"
                            rel="noreferrer"
                            className="block text-[11px] font-mono text-[var(--gold)] underline underline-offset-2 break-all mt-1"
                          >
                            ↗ Verify on Tachi Explorer
                          </a>
                        ) : null}
                      </div>
                      <time className="text-[var(--text-dim)] text-[11px] whitespace-nowrap shrink-0">{formatDate(r.createdAt)}</time>
                    </motion.div>
                  );
                })}
              </div>
            )}
            {receipts.length > 0 && (
              <p className="text-[11px] font-mono text-[var(--text-dim)] mt-3 leading-relaxed">
{receipts.some((r) => r.receiptMac)
                  ? "Receipt digests are SHA-256 hashes of the decision record, HMAC-bound by the server secret (verifiable only by the server). Exportable for audit, not a public signature or immutable."
                  : "Receipt digests are unsigned SHA-256 hashes of the decision record. Exportable for audit, not signed or immutable."}
              </p>
            )}
          </div>
        </div>

        {/* Row 3: Network Diagnostics Bar */}
        <div className="p-5 sm:p-6 card flex flex-col md:flex-row items-center justify-between gap-4">
          <div className="flex items-center gap-3 min-w-0">
            <span className="pulse-dot shrink-0" />
            <div className="font-mono text-xs text-[var(--text-muted)] flex items-center flex-wrap gap-x-2 gap-y-1">
              <span className="whitespace-nowrap font-medium text-[var(--text-muted)]">Tachi Node Diagnostics:</span>
              <strong className="text-[var(--text)]">
                {tachiSnapshot
                  ? `${tachiSnapshot.node.chainId} · ${tachiSnapshot.health.advertisedValidators} validators · Quorum ${tachiSnapshot.quorum.threshold}/${tachiSnapshot.quorum.validatorCount}`
                  : "Not inspected yet. No daemon read has run in this page"}
              </strong>
              {tachiReadiness && (
                <span
                  className={`whitespace-nowrap font-medium ${tachiReadiness.executionReady ? "text-[var(--proof)]" : "text-[var(--danger)]"}`}
                  title={
                    tachiReadiness.executionReady
                      ? "every blocking gate passes: a signed txHex would be broadcast"
                      : tachiReadiness.blocking.join("\n")
                  }
                >
                  {tachiReadiness.mode === "live"
                    ? tachiReadiness.executionReady
                      ? "LIVE ARMED"
                      : `LIVE BLOCKED: ${tachiReadiness.blocking[0] ?? "see /api/tachi/diagnostics"}`
                    : "LIVE DISARMED (fixture rehearsal)"}
                  {tachiReadiness.checks.filter((entry) => !entry.ok && entry.blocking).length > 1
                    ? ` · +${tachiReadiness.checks.filter((entry) => !entry.ok && entry.blocking).length - 1} more`
                    : ""}
                </span>
              )}
              {tachiError && <span className="text-[var(--danger)] ml-2">{tachiError}</span>}
            </div>
          </div>
          <button
            onClick={checkTachi}
            disabled={tachiBusy}
            className="btn-ghost px-4 py-2.5 rounded-lg text-xs font-mono whitespace-nowrap shrink-0 transition-colors w-full md:w-auto"
          >
            {tachiBusy ? "Checking Node..." : "Inspect Live Network"}
          </button>
        </div>
      </main>
    </div>
  );
}
