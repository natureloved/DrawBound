"use client";

export const LIVE_VAULT_PRESET_LABEL = "Load Live Signet Vault";
export const FRESH_DEMO_LABEL = "⚡ Fresh Demo Vault";
export const OWN_POSITION_DEMO_LABEL = "Demo (your own position)";

/**
 * Vault reference shown in the connect field on first paint.
 *
 * Live mode with a configured public address fills an empty field so Connect
 * Vault can be used immediately. A value the visitor already typed is kept.
 * Fixture mode stays empty so the demo buttons remain the way in.
 */
export function initialVaultInput(options: {
  isLive: boolean;
  liveVaultRef?: string;
  current?: string;
}): string {
  const current = options.current ?? "";
  if (current.trim()) return current;
  if (options.isLive && options.liveVaultRef) return options.liveVaultRef;
  return "";
}

/** Load Live Signet Vault writes the public address and clears the error. */
export function liveVaultPreset(liveVaultRef: string): { vaultInput: string; connectError: null } {
  return { vaultInput: liveVaultRef, connectError: null };
}

/** Drop a prior connect refusal. Allow and info notices stay. */
export function noticeAfterLivePreset<T extends { tone: string }>(notice: T | null): T | null {
  if (notice?.tone === "deny") return null;
  return notice;
}

/** The connected-session fresh-demo action names a vault live mode will refuse. */
export function showConnectedFixtureDemoSwitch(isLive: boolean): boolean {
  return !isLive;
}

export function VaultConnectPresets({
  isLive,
  liveVaultRef,
  generating,
  connecting,
  onFreshVault,
  onDemoVault,
  onLoadLive,
}: {
  isLive: boolean;
  liveVaultRef?: string;
  generating: boolean;
  connecting: boolean;
  onFreshVault: () => void;
  onDemoVault: () => void;
  onLoadLive: (preset: { vaultInput: string; connectError: null }) => void;
}) {
  if (isLive) {
    if (!liveVaultRef) return null;
    const ref = liveVaultRef;
    return (
      <button
        type="button"
        onClick={() => onLoadLive(liveVaultPreset(ref))}
        disabled={connecting}
        className="text-[var(--gold)] text-xs font-mono border border-[var(--gold)]/40 hover:border-[var(--gold)] px-2.5 py-1.5 rounded bg-[rgba(11,61,46,0.08)] hover:bg-[rgba(11,61,46,0.18)] transition-all font-medium"
      >
        {LIVE_VAULT_PRESET_LABEL}
      </button>
    );
  }

  return (
    <>
      <button
        type="button"
        onClick={onFreshVault}
        disabled={generating || connecting}
        className="text-[var(--gold)] text-xs font-mono border border-[var(--gold)]/40 hover:border-[var(--gold)] px-2.5 py-1.5 rounded bg-[rgba(11,61,46,0.08)] hover:bg-[rgba(11,61,46,0.18)] transition-all font-medium"
        title="Generate a unique isolated P2TR demo vault for testing"
      >
        {generating ? "Generating..." : FRESH_DEMO_LABEL}
      </button>
      <button
        type="button"
        onClick={onDemoVault}
        disabled={connecting}
        className="text-[var(--text-muted)] hover:text-[var(--text)] text-xs font-mono border border-[var(--border)] px-2.5 py-1.5 rounded bg-[var(--surface-2)] hover:border-[var(--border-strong)] transition-colors"
      >
        {OWN_POSITION_DEMO_LABEL}
      </button>
    </>
  );
}
