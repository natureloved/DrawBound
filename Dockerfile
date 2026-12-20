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

COPY --from=builder /app/public ./public
COPY --from=builder --chown=nextjs:nodejs /app/.next/standalone ./
COPY --from=builder --chown=nextjs:nodejs /app/.next/static ./.next/static
# Oracle bundle + proactive health check. Their runtime deps (@noble/curves,
# @noble/hashes, zod) are already traced into the standalone node_modules
# because the app imports the same packages/subpaths.
COPY --from=builder --chown=nextjs:nodejs /app/dist-oracle ./dist-oracle
COPY --from=builder --chown=nextjs:nodejs /app/scripts/proactive-health.mjs ./scripts/proactive-health.mjs

USER nextjs
VOLUME ["/app/.data"]
EXPOSE 3000

HEALTHCHECK --interval=30s --timeout=5s --start-period=15s --retries=3 \
  CMD wget -qO- http://127.0.0.1:3000/api/health >/dev/null 2>&1 || exit 1

CMD ["node", "server.js"]
