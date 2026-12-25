import { VaultTerminal } from "./vault-terminal";
import { readVaultConnectConfig } from "@/lib/runtime-mode";

export default async function VaultPage() {
  const { live, liveVaultRef, allowAnySignetVault, liveSigning } = await readVaultConnectConfig();
  return (
    <VaultTerminal
      initialLive={live}
      liveVaultRef={liveVaultRef}
      allowAnySignetVault={allowAnySignetVault}
      liveSigning={liveSigning}
    />
  );
}
