import { VaultTerminal } from "./vault-terminal";
import { readRuntimeLiveMode } from "@/lib/runtime-mode";

export default async function VaultPage() {
  const live = await readRuntimeLiveMode();
  return <VaultTerminal initialLive={live} />;
}
