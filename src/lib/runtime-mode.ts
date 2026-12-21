import { connection } from "next/server";
import { isLiveMode } from "@/lib/tachi";

/**
 * Runtime adapter mode for UI copy.
 *
 * Pages must call this (or `connection()`) so Next.js does not bake fixture
 * labels into a static prerender at Docker build time, when live env is unset.
 */
export async function readRuntimeLiveMode(): Promise<boolean> {
  await connection();
  return isLiveMode();
}
