import { LandingPage } from "@/components/landing-page";
import { readRuntimeLiveMode } from "@/lib/runtime-mode";

export default async function Home() {
  const live = await readRuntimeLiveMode();
  return <LandingPage live={live} />;
}
