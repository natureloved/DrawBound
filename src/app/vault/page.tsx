import { VaultTerminal } from "./vault-terminal";
import { readVaultConnectConfig } from "@/lib/runtime-mode";

export default async function VaultPage() {
  const { live, liveVaultRef, allowAnySignetVault, liveSigning, network, maxTestSats } = await readVaultConnectConfig();
  return (
    <VaultTerminal
      initialLive={live}
      liveVaultRef={liveVaultRef}
      allowAnySignetVault={allowAnySignetVault}
      liveSigning={liveSigning}
      initialNetwork={network}
      initialMaxTestSats={maxTestSats}
    />
  );
}
