# Multi-stage build for the RemoteBridge Relay Server (@remotebridge/server).
# Build from the monorepo root: docker build -f apps/server/Dockerfile .

FROM node:22-bookworm-slim AS base
RUN corepack enable
WORKDIR /app

# ---- deps: install only what @remotebridge/server needs (incl. shared) ----
FROM base AS deps
# build-essential/python3 let better-sqlite3 fall back to source compilation
# if no prebuilt binary matches this image's platform/ABI.
RUN apt-get update \
    && apt-get install -y --no-install-recommends python3 make g++ \
    && rm -rf /var/lib/apt/lists/*

COPY pnpm-lock.yaml pnpm-workspace.yaml package.json ./
COPY packages/shared/package.json packages/shared/package.json
COPY apps/server/package.json apps/server/package.json
COPY apps/web/package.json apps/web/package.json
COPY apps/desktop/package.json apps/desktop/package.json
# `--filter ...` only installs production deps of workspace packages it pulls in,
# so @remotebridge/shared would lack typescript/@types/node and fail `tsc` in the
# builder stage. `--prod=false` keeps shared's devDependencies so it can compile.
RUN pnpm install --frozen-lockfile --filter @remotebridge/server... \
    --filter @remotebridge/shared --prod=false

# ---- builder: compile shared, then server ----
FROM deps AS builder
# tsconfig.base.json is extended by every workspace tsconfig; without it `tsc`
# fails with TS5083 and none of the base compilerOptions (notably
# types: ["node"]) apply, so process/Buffer look undeclared.
COPY tsconfig.base.json tsconfig.base.json
COPY packages/shared packages/shared
COPY apps/server apps/server
RUN pnpm --filter @remotebridge/shared build \
    && pnpm --filter @remotebridge/server build

# ---- prod-deps: production-only dependency tree for the runner image ----
# The builder installs devDependencies (typescript, eslint, vitest, ...) to compile;
# installing the runtime tree separately keeps those out of the shipped image.
FROM base AS prod-deps
RUN apt-get update \
    && apt-get install -y --no-install-recommends python3 make g++ \
    && rm -rf /var/lib/apt/lists/*
COPY pnpm-lock.yaml pnpm-workspace.yaml package.json ./
COPY packages/shared/package.json packages/shared/package.json
COPY apps/server/package.json apps/server/package.json
COPY apps/web/package.json apps/web/package.json
COPY apps/desktop/package.json apps/desktop/package.json
RUN pnpm install --frozen-lockfile --prod --filter @remotebridge/server...

# ---- runner: minimal runtime image ----
FROM base AS runner
ENV NODE_ENV=production
ENV RB_DATA_DIR=/data

# 创建非 root 运行用户，减小容器被攻破时的爆炸半径
RUN addgroup --system --gid 1001 relaygroup \
    && adduser --system --uid 1001 --ingroup relaygroup relayuser \
    && mkdir -p /data \
    && chown relayuser:relaygroup /data

# 仅拷贝生产依赖树与编译产物（dist），不携带 devDependencies 与源码
COPY --from=prod-deps --chown=relayuser:relaygroup /app /app
COPY --from=builder --chown=relayuser:relaygroup /app/packages/shared/dist /app/packages/shared/dist
COPY --from=builder --chown=relayuser:relaygroup /app/apps/server/dist /app/apps/server/dist
WORKDIR /app/apps/server

VOLUME ["/data"]
EXPOSE 3001

USER relayuser
CMD ["node", "dist/index.js"]
