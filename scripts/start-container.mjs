#!/usr/bin/env node
/**
 * Container entrypoint.
 *
 * Default (ENABLE_EMBEDDED_ORACLE unset/false): run `node server.js` only, so
 * Docker Compose, Fly.io, and a plain `docker run` keep the previous process
 * model. Compose still starts the oracle as its own service.
 *
 * ENABLE_EMBEDDED_ORACLE=true: start the compiled HAT oracle on loopback,
 * wait until GET /health returns 200 (up to 15s), then start Next.js.
 * Render Free uses this path so one container hosts both processes.
 *
 * Next.js standalone honors PORT (Render sets it). This script never
 * hardcodes 3000.
 */
import { spawn } from "node:child_process";

const EMBEDDED = process.env.ENABLE_EMBEDDED_ORACLE === "true";
const ORACLE_HEALTH_TIMEOUT_MS = 15_000;
const ORACLE_HEALTH_POLL_MS = 200;

const children = new Set();
let shuttingDown = false;
let exitCode = 0;

function log(message) {
  console.log(`[start-container] ${message}`);
}

function logError(message) {
  console.error(`[start-container] ${message}`);
}

function spawnNode(args, extraEnv = {}) {
  const child = spawn("node", args, {
    stdio: "inherit",
    env: { ...process.env, ...extraEnv },
  });
  children.add(child);
  child.on("exit", () => {
    children.delete(child);
  });
  child.on("error", (error) => {
    logError(`failed to spawn node ${args.join(" ")}: ${error.message}`);
  });
  return child;
}

function killChildren(signal) {
  for (const child of children) {
    if (child.exitCode === null && child.signalCode === null) {
      child.kill(signal);
    }
  }
}

function requestShutdown(code, signal) {
  if (shuttingDown) return;
  shuttingDown = true;
  exitCode = code;
  killChildren(signal ?? "SIGTERM");
}

function waitForChildren() {
  if (children.size === 0) return Promise.resolve();
  return Promise.all(
    [...children].map(
      (child) =>
        new Promise((resolve) => {
          if (child.exitCode !== null || child.signalCode !== null) {
            resolve();
            return;
          }
          child.once("exit", () => resolve());
        }),
    ),
  );
}

async function finish(code) {
  await waitForChildren();
  process.exit(code);
}

function watchUnexpectedExit(child, name) {
  child.on("exit", (code, signal) => {
    if (shuttingDown) return;
    logError(
      `${name} exited unexpectedly (code=${code ?? "null"}, signal=${signal ?? "null"}); stopping container`,
    );
    requestShutdown(1);
    void finish(1);
  });
}

for (const signal of ["SIGTERM", "SIGINT"]) {
  process.on(signal, () => {
    log(`received ${signal}; forwarding to child processes`);
    requestShutdown(0, signal);
    void finish(0);
  });
}

async function waitForOracleHealth(port, oracle) {
  const url = `http://127.0.0.1:${port}/health`;
  const deadline = Date.now() + ORACLE_HEALTH_TIMEOUT_MS;
  let lastError = "no response";

  while (Date.now() < deadline) {
    if (oracle.exitCode !== null || oracle.signalCode !== null) {
      throw new Error(
        `oracle exited before becoming healthy (code=${oracle.exitCode ?? "null"}, signal=${oracle.signalCode ?? "null"})`,
      );
    }
    try {
      const response = await fetch(url, { signal: AbortSignal.timeout(1_000) });
      if (response.status === 200) {
        log(`oracle healthy at ${url}`);
        return;
      }
      lastError = `HTTP ${response.status}`;
    } catch (error) {
      lastError = error instanceof Error ? error.message : String(error);
    }
    await new Promise((resolve) => setTimeout(resolve, ORACLE_HEALTH_POLL_MS));
  }

  throw new Error(`oracle did not become healthy at ${url} within 15s (${lastError})`);
}

async function runServerOnly() {
  log("ENABLE_EMBEDDED_ORACLE is not true; starting Next.js only");
  const server = spawnNode(["server.js"]);
  server.on("exit", (code, signal) => {
    if (shuttingDown) return;
    if (signal) {
      process.exit(1);
      return;
    }
    process.exit(code ?? 1);
  });
}

async function runEmbedded() {
  const oraclePort = process.env.HAT_ORACLE_PORT || "3109";
  log(`starting embedded oracle on 127.0.0.1:${oraclePort}`);

  const oracle = spawnNode(["dist-oracle/scripts/hat-oracle.js"], {
    HAT_ORACLE_HOST: "127.0.0.1",
    HAT_ORACLE_PORT: oraclePort,
  });

  try {
    await waitForOracleHealth(oraclePort, oracle);
  } catch (error) {
    logError(error instanceof Error ? error.message : String(error));
    requestShutdown(1);
    await finish(1);
    return;
  }

  if (shuttingDown) {
    await finish(exitCode);
    return;
  }

  log("starting Next.js (server.js respects PORT)");
  const server = spawnNode(["server.js"]);
  watchUnexpectedExit(oracle, "oracle");
  watchUnexpectedExit(server, "Next.js");
}

if (EMBEDDED) {
  void runEmbedded();
} else {
  void runServerOnly();
}
