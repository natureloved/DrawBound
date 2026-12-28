# syntax=docker/dockerfile:1

# ── Build stage ───────────────────────────────────────────────────────────────
FROM node:24-alpine AS builder
WORKDIR /app
RUN corepack enable

COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
RUN pnpm install --frozen-lockfile

COPY . .
ENV NEXT_TELEMETRY_DISABLED=1
RUN pnpm build
# Compile the reference HAT oracle to plain JS. tsx is a devDependency, so
# `pnpm oracle` cannot run in the runner image; the compiled bundle can:
#   docker run --rm -e ORACLE_PRIVATE_KEY=... -e HAT_ORACLE_AUTH_TOKEN=... \
#     -e HAT_ORACLE_HOST=0.0.0.0 -p 3109:3109 <image> node dist-oracle/scripts/hat-oracle.js
RUN pnpm build:oracle
# Next standalone bundles app imports, so the compiled oracle cannot resolve
# its CJS requires from the traced tree. Dereference the pnpm links and keep
# the real packages for the runner.
RUN mkdir -p /oracle-runtime/node_modules/@noble \
 && cp -aL node_modules/@noble/curves /oracle-runtime/node_modules/@noble/curves \
 && cp -aL node_modules/@noble/hashes /oracle-runtime/node_modules/@noble/hashes \
 && cp -aL node_modules/zod /oracle-runtime/node_modules/zod

# ── Runtime stage ─────────────────────────────────────────────────────────────
FROM node:24-alpine AS runner
WORKDIR /app
ENV NODE_ENV=production
ENV NEXT_TELEMETRY_DISABLED=1
ENV PORT=3000
ENV HOSTNAME=0.0.0.0
ENV DATA_DIR=/app/.data
ENV DB_BACKEND=sqlite

RUN addgroup -S nodejs -g 1001 && adduser -S nextjs -u 1001 -G nodejs
RUN apk add --no-cache su-exec

COPY --from=builder /app/public ./public
COPY --from=builder --chown=nextjs:nodejs /app/.next/standalone ./
COPY --from=builder --chown=nextjs:nodejs /app/.next/static ./.next/static
# Oracle bundle + proactive health check. The compiled oracle require()s
# @noble/curves, @noble/hashes, and zod; those packages are copied below
# because Next standalone does not leave them resolvable for plain node.
COPY --from=builder --chown=nextjs:nodejs /app/dist-oracle ./dist-oracle
COPY --from=builder --chown=nextjs:nodejs /oracle-runtime/node_modules/@noble ./node_modules/@noble
COPY --from=builder --chown=nextjs:nodejs /oracle-runtime/node_modules/zod ./node_modules/zod
COPY --from=builder --chown=nextjs:nodejs /app/scripts/proactive-health.mjs ./scripts/proactive-health.mjs
COPY --from=builder --chown=nextjs:nodejs /app/scripts/start-container.mjs ./scripts/start-container.mjs

# Render mounts a persistent disk at /app/.data. That mount is root-owned
# at runtime, so the container starts as root, chowns the disk, then drops
# privileges to nextjs with su-exec before the app starts. mkdir keeps
# local docker runs writable when no volume is attached.
RUN mkdir -p /app/.data && chown nextjs:nodejs /app/.data

VOLUME ["/app/.data"]
EXPOSE 3000

HEALTHCHECK --interval=30s --timeout=5s --start-period=15s --retries=3 \
  CMD wget -qO- "http://127.0.0.1:${PORT:-3000}/api/health" >/dev/null 2>&1 || exit 1

# Default path (ENABLE_EMBEDDED_ORACLE unset) still runs Next.js only.
# Render sets ENABLE_EMBEDDED_ORACLE=true so the same image also hosts the oracle.
CMD ["sh", "-c", "chown -R nextjs:nodejs /app/.data && exec su-exec nextjs:nodejs node scripts/start-container.mjs"]
